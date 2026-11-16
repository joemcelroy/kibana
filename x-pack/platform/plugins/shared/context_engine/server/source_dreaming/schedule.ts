/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient, KibanaRequest, Logger } from '@kbn/core/server';
import pRetry from 'p-retry';
import {
  CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID,
  CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID,
} from '@kbn/workflows/managed';
import type {
  ContextEngineSourceDreamingDriveWorkflowTemplateValues,
  ContextEngineSourceDreamingWorkflowTemplateValues,
} from '@kbn/workflows/managed';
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

/** The id of a source: a hash of its type and value. */
export const sourceIdOf = ({ type, value }: AiIndexSource): string => shortHash(type, value);

/** The managed workflow id suffix of one source of an AI index. */
export const sourceWorkflowIdSuffixFor = (
  aiIndexId: string,
  spaceId: string,
  sourceId: string
): string => `${managedWorkflowIdSuffixFor(aiIndexId, spaceId)}-${sourceId}`;

/** The connector type whose sources source dreaming reads. */
export const GOOGLE_DRIVE_CONNECTOR_TYPE = '.google_drive';

/** The managed workflow definition of a source: one for ES|QL, one for Google Drive. */
type SourceDreamingDefinitionId =
  | typeof CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID
  | typeof CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID;

export const definitionIdFor = ({
  type,
}: Pick<AiIndexSource, 'type'>): SourceDreamingDefinitionId =>
  type === 'esql'
    ? CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID
    : CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID;

/** The id of the source dreaming workflow of one source of an AI index. */
export const sourceDreamingWorkflowIdFor = (
  aiIndexId: string,
  spaceId: string,
  sourceId: string,
  definitionId: string = CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID
): string => `${definitionId}-${sourceWorkflowIdSuffixFor(aiIndexId, spaceId, sourceId)}`;

/**
 * The sources of an AI index that source dreaming reads, by id: its ES|QL sources and its connector
 * sources (only Google Drive ones get a workflow), when the config has an entity type to bind or a
 * fact type to match saved queries to.
 */
export const dreamedSourcesOf = (aiIndex: AiIndexItem | undefined): Map<string, AiIndexSource> => {
  if (!aiIndex?.dreaming || !shouldDream(aiIndex)) {
    return new Map();
  }
  const { entities, facts } = dreamingTypesOf(aiIndex.dreaming);
  if (entities.length === 0 && facts.length === 0) {
    return new Map();
  }
  return new Map(
    aiIndex.sources
      .filter(({ type }) => type === 'esql' || (type === 'connector' && entities.length > 0))
      .map((source) => [sourceIdOf(source), source])
  );
};

/** The source dreaming workflow template values for one source of an AI index. */
export const sourceDreamingTemplateValuesFor = (
  aiIndex: AiIndexItem,
  source: AiIndexSource,
  spaceId: string
): ContextEngineSourceDreamingWorkflowTemplateValues &
  Omit<ContextEngineSourceDreamingDriveWorkflowTemplateValues, 'sourceType'> => {
  if (!aiIndex.dreaming) {
    throw new Error(`AI index '${aiIndex.id}' has no dreaming config`);
  }
  return {
    ...dreamingTemplateValuesFor(aiIndex, aiIndex.dreaming, spaceId),
    sourceId: sourceIdOf(source),
    sourceType: source.type as 'esql',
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
  getConnectorTypeId,
}: {
  logger: Logger;
  getManagedWorkflowsClient: () => Promise<PluginScopedManagedWorkflowsApi>;
  /** Resolves to `undefined` without workflows management. */
  getWorkflowsManagement: () => Promise<DreamingWorkflowsApi | undefined>;
  getAiIndexService: () => AiIndexService;
  /** An Elasticsearch client acting as the user who saved the AI index. */
  getScopedEsClient: (request: KibanaRequest) => Promise<ElasticsearchClient>;
  /** The type of a connector, or `undefined` when there is none with that id. */
  getConnectorTypeId: (request: KibanaRequest, connectorId: string) => Promise<string | undefined>;
}): SourceDreamingScheduleService => {
  const log = logger.get('source_dreaming_schedule');

  const uninstall = async (
    aiIndexId: string,
    spaceId: string,
    sourceId: string,
    request: KibanaRequest,
    definitionId: SourceDreamingDefinitionId
  ) => {
    const client = await getManagedWorkflowsClient();
    const run = () =>
      client.uninstall(definitionId, {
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
        sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId, definitionId),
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

  const automationFor = (
    aiIndexId: string,
    spaceId: string,
    sourceId: string,
    definitionId: string
  ) =>
    ({
      type: 'workflow',
      value: sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId, definitionId),
    } as const);

  /** Uninstalls a source's workflow, detaches it, and removes the items it wrote. */
  const removeSource = async (
    aiIndex: AiIndexItem,
    source: AiIndexSource,
    spaceId: string,
    request: KibanaRequest,
    { detach }: { detach: boolean }
  ) => {
    const { id: aiIndexId } = aiIndex;
    const sourceId = sourceIdOf(source);
    const definitionId = definitionIdFor(source);
    // Uninstalling a workflow that was never installed is a no-op.
    await uninstall(aiIndexId, spaceId, sourceId, request, definitionId);
    if (detach && !aiIndex.managed) {
      await getAiIndexService().removeAutomation(
        aiIndexId,
        spaceId,
        automationFor(aiIndexId, spaceId, sourceId, definitionId)
      );
    }
    const workflowId = sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId, definitionId);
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
      const dreamed = dreamedSourcesOf(aiIndex);
      const wanted = new Map<string, AiIndexSource>();
      for (const [sourceId, source] of dreamed) {
        if (
          source.type === 'esql' ||
          (await getConnectorTypeId(request, source.value)) === GOOGLE_DRIVE_CONNECTOR_TYPE
        ) {
          wanted.set(sourceId, source);
        }
      }
      for (const source of previous?.sources ?? []) {
        if (!wanted.has(sourceIdOf(source))) {
          await removeSource(previous ?? aiIndex, source, spaceId, request, { detach: true });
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
        const definitionId = definitionIdFor(source);
        await client.install(definitionId, {
          spaceId,
          workflowIdSuffix: sourceWorkflowIdSuffixFor(aiIndexId, spaceId, sourceId),
          values: sourceDreamingTemplateValuesFor(aiIndex, source, spaceId),
        });
        await workflowsManagement.updateWorkflow(
          sourceDreamingWorkflowIdFor(aiIndexId, spaceId, sourceId, definitionId),
          { enabled: true },
          spaceId,
          request
        );
        if (!aiIndex.managed) {
          await getAiIndexService().addAutomation(
            aiIndexId,
            spaceId,
            automationFor(aiIndexId, spaceId, sourceId, definitionId)
          );
        }
        log.info(
          `Installed source dreaming for ${source.type} source '${sourceId}' of AI index '${aiIndexId}' in space '${spaceId}', running as the user who saved its config`
        );
      }
    },

    async remove({ previous, spaceId, request }) {
      for (const source of previous.sources) {
        await removeSource(previous, source, spaceId, request, { detach: false });
      }
    },
  };
};
