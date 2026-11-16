/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import { httpServerMock, loggingSystemMock } from '@kbn/core/server/mocks';
import type { PluginScopedManagedWorkflowsApi } from '@kbn/workflows/server/types';
import type { AiIndexItem, AiIndexSource } from '../../common/http_api/ai_indices';
import {
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_ID_ATTRIBUTE,
  SOURCE_TYPE_BINDING,
  sourceUri,
} from '../../common/source_dreaming';
import type { AiIndexService } from '../ai_indices/service';
import { softDeleteKi } from '../ai_indices/ki_write';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import type { DreamingWorkflowsApi } from '../dreaming/schedule';
import { sourceTypeItemId } from './kis';
import { createSourceDreamingScheduleService, sourceIdOf } from './schedule';

jest.mock('../ai_indices/ki_write', () => ({
  ...jest.requireActual('../ai_indices/ki_write'),
  softDeleteKi: jest.fn(),
}));

/** Two AI indices, possibly in different spaces, on one backing index with one source query. */
const BACKING_INDEX = 'shared-knowledge';
const SOURCE: AiIndexSource = { type: 'esql', value: 'FROM customers' };

const aiIndex = (id: string, overrides: Partial<AiIndexItem> = {}): AiIndexItem => ({
  id,
  managed: false,
  dest: { type: 'index', value: BACKING_INDEX },
  automations: [],
  sources: [SOURCE],
  traces: [],
  date_created: '2026-11-01T00:00:00.000Z',
  date_modified: '2026-11-01T00:00:00.000Z',
  dreaming: { enabled: true, entities: { nodes: [{ type: 'customer' }] } },
  ...overrides,
});

/** The type-level item a source of an AI index writes, as applySourceChanges writes it. */
const typeItemOf = (aiIndexId: string, spaceId: string): DreamedKi => {
  const sourceId = sourceIdOf(aiIndexId, spaceId, SOURCE);
  return {
    id: sourceTypeItemId('customer', sourceId),
    type: 'entity.customer',
    title: 'customer',
    attributes: {
      [SOURCE_ID_ATTRIBUTE]: sourceId,
      [SOURCE_BINDING_ATTRIBUTE]: SOURCE_TYPE_BINDING,
    },
    references: [{ uri: sourceUri(sourceId), relation: 'derived_from' }],
  } as DreamedKi;
};

/** A backing index that answers findSourceKis' search from the items it holds. */
const createBackingIndex = (items: DreamedKi[]) => {
  const search = jest.fn(
    async ({ query }: { query: { bool: { filter: Array<{ term: Record<string, string> }> } } }) => {
      const uri = query.bool.filter[0].term['references.uri'];
      const hits = items
        .filter(({ references }) => (references ?? []).some((reference) => reference.uri === uri))
        .map((item) => ({
          sort: [item.id],
          inner_hits: { latest: { hits: { hits: [{ _source: item }] } } },
        }));
      return { hits: { hits } };
    }
  );
  return { search } as unknown as ElasticsearchClient;
};

const deletedIds = () => jest.mocked(softDeleteKi).mock.calls.map(([, { kiId }]) => kiId);

describe('source dreaming on AI indices that share a backing index and a source query', () => {
  const request = httpServerMock.createKibanaRequest();

  const createService = (esClient: ElasticsearchClient) =>
    createSourceDreamingScheduleService({
      logger: loggingSystemMock.createLogger(),
      getManagedWorkflowsClient: async () =>
        ({
          install: jest.fn(),
          uninstall: jest.fn(),
        } as unknown as PluginScopedManagedWorkflowsApi),
      getWorkflowsManagement: async () =>
        ({
          updateWorkflow: jest.fn(),
          cancelAllActiveWorkflowExecutions: jest.fn(),
        } as unknown as DreamingWorkflowsApi),
      getAiIndexService: () =>
        ({
          addAutomation: jest.fn(),
          removeAutomation: jest.fn(),
        } as unknown as AiIndexService),
      getScopedEsClient: async () => esClient,
    });

  beforeEach(() => {
    jest.mocked(softDeleteKi).mockReset();
    jest.mocked(softDeleteKi).mockImplementation(async (_, { kiId }) => ({
      id: kiId,
      deletedRelationshipIds: [],
    }));
  });

  it.each([
    ['two AI indices in one space', ['support', 'default'], ['sales', 'default']],
    ['AI indices with one id in two spaces', ['support', 'default'], ['support', 'marketing']],
  ] as const)(
    'gives %s their own items, and removing the source from one deletes only its items',
    async (_, [removedId, removedSpace], [keptId, keptSpace]) => {
      const removedItem = typeItemOf(removedId, removedSpace);
      const keptItem = typeItemOf(keptId, keptSpace);
      expect(removedItem.id).not.toBe(keptItem.id);

      await createService(createBackingIndex([removedItem, keptItem])).reconcile({
        aiIndex: aiIndex(removedId, { sources: [] }),
        previous: aiIndex(removedId),
        spaceId: removedSpace,
        request,
      });

      expect(deletedIds()).toEqual([removedItem.id]);
    }
  );

  it('deletes only its own items when an AI index on a shared backing index is deleted', async () => {
    const removedItem = typeItemOf('support', 'default');
    const keptItem = typeItemOf('sales', 'default');

    await createService(createBackingIndex([removedItem, keptItem])).remove({
      previous: aiIndex('support'),
      spaceId: 'default',
      request,
    });

    expect(deletedIds()).toEqual([removedItem.id]);
  });
});
