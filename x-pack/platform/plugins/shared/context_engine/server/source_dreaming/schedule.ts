/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient, KibanaRequest, Logger } from '@kbn/core/server';
import pRetry from 'p-retry';
import { CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID } from '@kbn/workflows/managed';
import type { ContextEngineSourceDreamingWorkflowTemplateValues } from '@kbn/workflows/managed';
import type { PluginScopedManagedWorkflowsApi } from '@kbn/workflows/server/types';
import { dreamingTypesOf } from '../../common/dreaming';
import type { AiIndexItem, AiIndexSource } from '../../common/http_api/ai_indices';
import type { AiIndexService } from '../ai_indices/service';
import {
  dreamingTemplateValuesFor,
  shouldDream,
  type DreamingWorkflowsApi,
} from '../dreaming/schedule';
import { shortHash } from '../dreaming/ids';
import { managedWorkflowIdSuffixFor } from '../utils/managed_workflow_suffix';
import { removeSourceKis } from './kis';

const CANCELLED_RUN_RETRIES = 5;
const CANCELLED_RUN_RETRY_MS = 1000;

const isRunInProgressError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('running executions');

/**
 * The id of one source of an AI index: a hash of the space, the AI index id, and the source's
 * type and value. AI index ids are unique only within a space, and AI indices in different spaces
 * or with different ids can share a backing index and a source query, so all four are in it: each
 * AI index then writes, and removes, only its own type-level items.
 */
export const sourceIdOf = (
  aiIndexId: string,
  spaceId: string,
  { type, value }: AiIndexSource
): string => shortHash(spaceId, aiIndexId, type, value);

/** The managed workflow id suffix of one source of an AI index. */
export const sourceWorkflowIdSuffixFor = (
  aiIndexId: string,
  spaceId: string,
  sourceId: string
): string => `${managedWorkflowIdSuffixFor(aiIndexId, spaceId)}-${sourceId}`;

/** The id of the source dreaming workflow of one source of an AI index. */
export const sourceDreamingWorkflowIdFor = (
  aiIndexId: string,
  spaceId: string,
  sourceId: string
): string =>
  `${CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID}-${sourceWorkflowIdSuffixFor(
    aiIndexId,
    spaceId,
    sourceId
  )}`;

/** The sources of an AI index that source dreaming binds: its ES|QL ones, by id. */
export const dreamedSourcesOf = (
  aiIndex: AiIndexItem | undefined,
  spaceId: string
): Map<string, AiIndexSource & { type: 'esql' }> => {
  if (!aiIndex?.dreaming || !shouldDream(aiIndex)) {
    return new Map();
  }
  if (dreamingTypesOf(aiIndex.dreaming).entities.length === 0) {
    return new Map();
  }
  return new Map(
    aiIndex.sources
      .filter((source): source is AiIndexSource & { type: 'esql' } => source.type === 'esql')
      .map((source) => [sourceIdOf(aiIndex.id, spaceId, source), source])
  );
};

/** The source dreaming workflow template values for one source of an AI index. */
export const sourceDreamingTemplateValuesFor = (
  aiIndex: AiIndexItem,
  source: AiIndexSource & { type: 'esql' },
  spaceId: string
): ContextEngineSourceDreamingWorkflowTemplateValues => {
  if (!aiIndex.dreaming) {
    throw new Error(`AI index '${aiIndex.id}' has no dreaming config`);
  }
  return {
    ...dreamingTemplateValuesFor(aiIndex, aiIndex.dreaming, spaceId),
    sourceId: sourceIdOf(aiIndex.id, spaceId, source),
    sourceType: 'esql',
    sourceValue: source.value,
  };
};

export interface SourceDreamingScheduleService {
  /**
   * Installs, enables and attaches a workflow for each ES|QL source of an AI index that dreams
   * with entity types, and removes the workflows, and the items they wrote, of every source the
   * previous version had that this one does not dream on.
   */
  reconcile(params: {
    aiIndex: AiIndexItem;
    previous?: AiIndexItem;
    spaceId: string;
    request: KibanaRequest;
  }): Promise<void>;
  /** Removes the workflows of every source of a deleted AI index, and the items they wrote. */
  remove(params: { previous: AiIndexItem; spaceId: string; request: KibanaRequest }): Promise<void>;
}

export const createSourceDreamingScheduleService = ({
  logger,
  getManagedWorkflowsClient,
  getWorkflowsManagement,
  getAiIndexService,
  getScopedEsClient,
}: {
  logger: Logger;
  getManagedWorkflowsClient: () => Promise<PluginScopedManagedWorkflowsApi>;
  /** Resolves to `undefined` without workflows management. */
  getWorkflowsManagement: () => Promise<DreamingWorkflowsApi | undefined>;
  getAiIndexService: () => AiIndexService;
  /** An Elasticsearch client acting as the user who saved the AI index. */
  getScopedEsClient: (request: KibanaRequest) => Promise<ElasticsearchClient>;
}): SourceDreamingScheduleService => {
  const log = logger.get('source_dreaming_schedule');

  const uninstall = async (
    aiIndexId: string,
    spaceId: string,
    sourceId: string,
    request: KibanaRequest
  ) => {
    const client = await getManagedWorkflowsClient();
    const run = () =>
      client.uninstall(CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID, {
        spaceId,
        workflowIdSuffix: sourceWorkflowIdSuffixFor(aiIndexId, spaceId, sourceId),
      });
    try {
      await run();
      return;
    } catch (error) {
      const workflowsManagement = await getWorkflowsManagement();
      if (!isRunInProgressError(error) || !workflowsManagement) {
        throw error;
      }
      await workflowsManagement.cancelAllActiveWorkflowExecutions(
        sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId),
        spaceId,
        request
      );
    }
    await pRetry(run, {
      retries: CANCELLED_RUN_RETRIES,
      minTimeout: CANCELLED_RUN_RETRY_MS,
      factor: 1,
      onFailedAttempt: (error) => {
        if (!isRunInProgressError(error)) {
          throw error;
        }
      },
    });
  };

  const automationFor = (aiIndexId: string, spaceId: string, sourceId: string) =>
    ({
      type: 'workflow',
      value: sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId),
    } as const);

  /** Uninstalls a source's workflow, detaches it, and removes the items it wrote. */
  const removeSource = async (
    aiIndex: AiIndexItem,
    sourceId: string,
    spaceId: string,
    request: KibanaRequest,
    { detach }: { detach: boolean }
  ) => {
    const { id: aiIndexId } = aiIndex;
    await uninstall(aiIndexId, spaceId, sourceId, request);
    if (detach && !aiIndex.managed) {
      await getAiIndexService().removeAutomation(
        aiIndexId,
        spaceId,
        automationFor(aiIndexId, spaceId, sourceId)
      );
    }
    const workflowId = sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId);
    const removed = await removeSourceKis({
      esClient: await getScopedEsClient(request),
      aiIndexId,
      dest: aiIndex.dest,
      writer: { uri: `workflow://${workflowId}`, metadata: { space_id: spaceId } },
      spaceId,
      sourceId,
    });
    log.debug(
      () =>
        `Removed source dreaming of source '${sourceId}' of AI index '${aiIndexId}' in space '${spaceId}': deleted ${removed.deleted} and updated ${removed.updated} items, left ${removed.skipped.length}`
    );
  };

  return {
    async reconcile({ aiIndex, previous, spaceId, request }) {
      const { id: aiIndexId } = aiIndex;
      const wanted = dreamedSourcesOf(aiIndex, spaceId);
      const before = new Map(
        (previous?.sources ?? [])
          .filter(({ type }) => type === 'esql')
          .map((source) => [sourceIdOf(aiIndexId, spaceId, source), source])
      );
      for (const sourceId of before.keys()) {
        if (!wanted.has(sourceId)) {
          await removeSource(previous ?? aiIndex, sourceId, spaceId, request, { detach: true });
        }
      }
      if (wanted.size === 0) {
        return;
      }

      const workflowsManagement = await getWorkflowsManagement();
      if (!workflowsManagement) {
        throw new Error(
          `Cannot schedule source dreaming for AI index '${aiIndexId}': the workflows management plugin is not available to enable the workflow, and installing it alone would leave it unscheduled.`
        );
      }
      const client = await getManagedWorkflowsClient();
      for (const [sourceId, source] of wanted) {
        await client.install(CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID, {
          spaceId,
          workflowIdSuffix: sourceWorkflowIdSuffixFor(aiIndexId, spaceId, sourceId),
          values: sourceDreamingTemplateValuesFor(aiIndex, source, spaceId),
        });
        await workflowsManagement.updateWorkflow(
          sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId),
          { enabled: true },
          spaceId,
          request
        );
        if (!aiIndex.managed) {
          await getAiIndexService().addAutomation(
            aiIndexId,
            spaceId,
            automationFor(aiIndexId, spaceId, sourceId)
          );
        }
        log.info(
          `Installed source dreaming for source '${sourceId}' of AI index '${aiIndexId}' in space '${spaceId}', running as the user who saved its config`
        );
      }
    },

    async remove({ previous, spaceId, request }) {
      for (const source of previous.sources) {
        if (source.type === 'esql') {
          await removeSource(previous, sourceIdOf(previous.id, spaceId, source), spaceId, request, {
            detach: false,
          });
        }
      }
    },
  };
};
