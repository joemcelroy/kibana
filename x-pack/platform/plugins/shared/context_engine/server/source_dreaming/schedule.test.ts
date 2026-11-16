/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createHash } from 'crypto';
import type { ElasticsearchClient, KibanaRequest } from '@kbn/core/server';
import { httpServerMock, loggingSystemMock } from '@kbn/core/server/mocks';
import {
  CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID,
  CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID,
} from '@kbn/workflows/managed';
import type { PluginScopedManagedWorkflowsApi } from '@kbn/workflows/server/types';
import type { AiIndexItem, AiIndexSource } from '../../common/http_api/ai_indices';
import type { AiIndexService } from '../ai_indices/service';
import type { DreamingWorkflowsApi } from '../dreaming/schedule';
import { removeSourceKis } from './kis';
import {
  createSourceDreamingScheduleService,
  dreamedSourcesOf,
  sourceDreamingWorkflowIdFor,
  sourceIdOf,
} from './schedule';

jest.mock('./kis', () => ({
  removeSourceKis: jest.fn().mockResolvedValue({ deleted: 0, updated: 0, skipped: [] }),
}));

const SPACE = 'marketing';
const suffix = `support-${createHash('sha256').update(SPACE).digest('hex').slice(0, 16)}`;

const CUSTOMERS: AiIndexSource = { type: 'esql', value: 'FROM customers' };
const ORDERS: AiIndexSource = { type: 'esql', value: 'FROM orders' };
const DRIVE: AiIndexSource = { type: 'connector', value: 'google-drive-1' };
/** A connector source of a type source dreaming does not read. */
const SLACK: AiIndexSource = { type: 'connector', value: 'slack-1' };

const dreaming = {
  enabled: true,
  schedule: { interval: '6h' },
  entities: { nodes: [{ type: 'customer', attributes: ['tier'] }] },
};

const aiIndex = (overrides: Partial<AiIndexItem> = {}): AiIndexItem => ({
  id: 'support',
  managed: false,
  dest: { type: 'index', value: 'ai-index-idx-support' },
  automations: [],
  sources: [CUSTOMERS, ORDERS, DRIVE],
  traces: [],
  date_created: '2026-11-01T00:00:00.000Z',
  date_modified: '2026-11-01T00:00:00.000Z',
  dreaming,
  ...overrides,
});

describe('sourceIdOf', () => {
  it('is a stable hash of the source type and value', () => {
    expect(sourceIdOf(CUSTOMERS)).toMatch(/^[0-9a-f]{16}$/);
    expect(sourceIdOf(CUSTOMERS)).toBe(sourceIdOf({ ...CUSTOMERS }));
    expect(sourceIdOf(CUSTOMERS)).not.toBe(sourceIdOf(ORDERS));
  });
});

describe('dreamedSourcesOf', () => {
  it('reads the ES|QL and connector sources of an AI index that dreams with entity types', () => {
    expect([...dreamedSourcesOf(aiIndex()).values()]).toEqual([CUSTOMERS, ORDERS, DRIVE]);
  });

  it('reads nothing with dreaming off, or without an entity or fact type', () => {
    expect(dreamedSourcesOf(aiIndex({ dreaming: { ...dreaming, enabled: false } })).size).toBe(0);
    expect(dreamedSourcesOf(aiIndex({ dreaming: { enabled: true } })).size).toBe(0);
    expect(dreamedSourcesOf(undefined).size).toBe(0);
  });

  it('reads the ES|QL sources of an AI index with fact types only, to match saved queries', () => {
    expect(
      dreamedSourcesOf(aiIndex({ dreaming: { enabled: true, facts: [{ type: 'preference' }] } }))
        .size
    ).toBe(2);
  });
});

describe('createSourceDreamingScheduleService', () => {
  let client: jest.Mocked<Pick<PluginScopedManagedWorkflowsApi, 'install' | 'uninstall'>>;
  let workflowsManagement: {
    updateWorkflow: jest.Mock;
    cancelAllActiveWorkflowExecutions: jest.Mock;
  };
  let aiIndexService: jest.Mocked<Pick<AiIndexService, 'addAutomation' | 'removeAutomation'>>;
  let request: KibanaRequest;
  const esClient = {} as ElasticsearchClient;

  const createService = (management: typeof workflowsManagement | null = workflowsManagement) =>
    createSourceDreamingScheduleService({
      logger: loggingSystemMock.createLogger(),
      getManagedWorkflowsClient: async () => client as unknown as PluginScopedManagedWorkflowsApi,
      getWorkflowsManagement: async () =>
        (management ?? undefined) as unknown as DreamingWorkflowsApi | undefined,
      getAiIndexService: () => aiIndexService as unknown as AiIndexService,
      getScopedEsClient: async () => esClient,
      getConnectorTypeId: async (_, connectorId) =>
        connectorId === DRIVE.value ? '.google_drive' : undefined,
    });

  const suffixOf = (source: AiIndexSource) => `${suffix}-${sourceIdOf(source)}`;
  const workflowIdOf = (source: AiIndexSource) =>
    sourceDreamingWorkflowIdFor('support', SPACE, sourceIdOf(source));

  beforeEach(() => {
    jest.mocked(removeSourceKis).mockClear();
    client = {
      install: jest.fn().mockResolvedValue(undefined),
      uninstall: jest.fn().mockResolvedValue(undefined),
    };
    workflowsManagement = {
      updateWorkflow: jest.fn().mockResolvedValue(undefined),
      cancelAllActiveWorkflowExecutions: jest.fn().mockResolvedValue(undefined),
    };
    aiIndexService = {
      addAutomation: jest.fn().mockResolvedValue('attached'),
      removeAutomation: jest.fn().mockResolvedValue('removed'),
    };
    request = httpServerMock.createKibanaRequest();
  });

  it('names each workflow after its AI index, space and source', () => {
    expect(workflowIdOf(CUSTOMERS)).toBe(
      `${CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID}-${suffix}-${sourceIdOf(CUSTOMERS)}`
    );
  });

  it('installs, enables and attaches one workflow per ES|QL source and Google Drive source', async () => {
    await createService().reconcile({
      aiIndex: aiIndex({ sources: [CUSTOMERS, ORDERS, DRIVE, SLACK] }),
      spaceId: SPACE,
      request,
    });

    expect(client.install).toHaveBeenCalledTimes(3);
    expect(client.install).toHaveBeenCalledWith(CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID, {
      spaceId: SPACE,
      workflowIdSuffix: suffixOf(DRIVE),
      values: expect.objectContaining({
        sourceId: sourceIdOf(DRIVE),
        sourceType: 'connector',
        sourceValue: 'google-drive-1',
      }),
    });
    expect(aiIndexService.addAutomation).toHaveBeenCalledWith('support', SPACE, {
      type: 'workflow',
      value: sourceDreamingWorkflowIdFor(
        'support',
        SPACE,
        sourceIdOf(DRIVE),
        CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID
      ),
    });
    expect(client.install).toHaveBeenCalledWith(CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID, {
      spaceId: SPACE,
      workflowIdSuffix: suffixOf(CUSTOMERS),
      values: expect.objectContaining({
        aiIndexId: 'support',
        intervalMinutes: 360,
        sourceId: sourceIdOf(CUSTOMERS),
        sourceType: 'esql',
        sourceValue: 'FROM customers',
        entityTypes: [{ type: 'customer', attributes: ['tier'] }],
      }),
    });
    expect(workflowsManagement.updateWorkflow).toHaveBeenCalledWith(
      workflowIdOf(ORDERS),
      { enabled: true },
      SPACE,
      request
    );
    expect(aiIndexService.addAutomation).toHaveBeenCalledWith('support', SPACE, {
      type: 'workflow',
      value: workflowIdOf(CUSTOMERS),
    });
    expect(client.uninstall).not.toHaveBeenCalled();
  });

  it('does not attach workflows to a managed AI index', async () => {
    await createService().reconcile({
      aiIndex: aiIndex({ managed: true }),
      spaceId: SPACE,
      request,
    });

    expect(client.install).toHaveBeenCalledTimes(3);
    expect(aiIndexService.addAutomation).not.toHaveBeenCalled();
  });

  it('removes the workflow and the items of a source that was removed, and keeps the others', async () => {
    await createService().reconcile({
      aiIndex: aiIndex({ sources: [CUSTOMERS, DRIVE] }),
      previous: aiIndex(),
      spaceId: SPACE,
      request,
    });

    expect(client.uninstall).toHaveBeenCalledTimes(1);
    expect(client.uninstall).toHaveBeenCalledWith(CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW_ID, {
      spaceId: SPACE,
      workflowIdSuffix: suffixOf(ORDERS),
    });
    expect(aiIndexService.removeAutomation).toHaveBeenCalledWith('support', SPACE, {
      type: 'workflow',
      value: workflowIdOf(ORDERS),
    });
    expect(removeSourceKis).toHaveBeenCalledTimes(1);
    expect(removeSourceKis).toHaveBeenCalledWith(
      expect.objectContaining({
        esClient,
        aiIndexId: 'support',
        dest: { type: 'index', value: 'ai-index-idx-support' },
        spaceId: SPACE,
        sourceId: sourceIdOf(ORDERS),
      })
    );
    expect(client.install).toHaveBeenCalledTimes(2);
  });

  it('removes every source workflow and its items when dreaming is turned off', async () => {
    await createService().reconcile({
      aiIndex: aiIndex({ dreaming: { ...dreaming, enabled: false } }),
      previous: aiIndex(),
      spaceId: SPACE,
      request,
    });

    expect(client.uninstall).toHaveBeenCalledTimes(3);
    expect(removeSourceKis).toHaveBeenCalledTimes(3);
    expect(client.install).not.toHaveBeenCalled();
    expect(workflowsManagement.updateWorkflow).not.toHaveBeenCalled();
  });

  it('removes items from the dest the source wrote them to', async () => {
    await createService().reconcile({
      aiIndex: aiIndex({ sources: [], dest: { type: 'index', value: 'ai-index-idx-new' } }),
      previous: aiIndex(),
      spaceId: SPACE,
      request,
    });

    expect(removeSourceKis).toHaveBeenCalledWith(
      expect.objectContaining({ dest: { type: 'index', value: 'ai-index-idx-support' } })
    );
  });

  it('removes every source workflow and its items when the AI index is deleted', async () => {
    await createService().remove({ previous: aiIndex(), spaceId: SPACE, request });

    expect(client.uninstall).toHaveBeenCalledTimes(3);
    expect(client.uninstall).toHaveBeenCalledWith(
      CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW_ID,
      {
        spaceId: SPACE,
        workflowIdSuffix: suffixOf(DRIVE),
      }
    );
    expect(removeSourceKis).toHaveBeenCalledTimes(3);
    expect(aiIndexService.removeAutomation).not.toHaveBeenCalled();
  });

  it('cancels a running execution of a source workflow before uninstalling it', async () => {
    client.uninstall
      .mockRejectedValueOnce(new Error('Cannot uninstall: the workflow has running executions'))
      .mockResolvedValue(undefined);

    await createService().remove({
      previous: aiIndex({ sources: [CUSTOMERS] }),
      spaceId: SPACE,
      request,
    });

    expect(workflowsManagement.cancelAllActiveWorkflowExecutions).toHaveBeenCalledWith(
      workflowIdOf(CUSTOMERS),
      SPACE,
      request
    );
    expect(client.uninstall).toHaveBeenCalledTimes(2);
  });

  it('refuses to install a workflow it could not enable', async () => {
    await expect(
      createService(null).reconcile({
        aiIndex: aiIndex(),
        spaceId: SPACE,
        request,
      })
    ).rejects.toThrow(/workflows management plugin is not available/);
    expect(client.install).not.toHaveBeenCalled();
  });
});
