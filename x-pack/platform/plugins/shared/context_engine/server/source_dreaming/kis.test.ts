/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import { KiConflictError } from '../ai_indices/errors';
import { softDeleteKi } from '../ai_indices/ki_write';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import { removeSourceKis } from './kis';

jest.mock('../ai_indices/ki_write', () => ({
  ...jest.requireActual('../ai_indices/ki_write'),
  softDeleteKi: jest.fn(),
}));

const SOURCE_ID = '0123456789abcdef';

const itemOf = (id: string): DreamedKi =>
  ({
    id,
    type: 'entity.order',
    title: id,
    attributes: { 'source.binding': 'instance' },
    references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
  } as DreamedKi);

describe('removeSourceKis', () => {
  const esClient = { indices: { refresh: jest.fn() } } as unknown as ElasticsearchClient;
  const context = {
    esClient,
    aiIndexId: 'shop',
    dest: { type: 'index' as const, value: 'ai-index-idx-shop' },
    writer: { uri: 'workflow://w', metadata: {} },
    spaceId: 'default',
    sourceId: SOURCE_ID,
  };

  beforeEach(() => {
    jest.mocked(softDeleteKi).mockReset();
    jest.mocked(esClient.indices.refresh).mockReset();
  });

  it('retries an item another removal modified at the same time, and removes every item', async () => {
    jest
      .mocked(softDeleteKi)
      .mockRejectedValueOnce(new KiConflictError('shop', 'relationship-1'))
      .mockResolvedValue({ id: 'x', deletedRelationshipIds: [] });

    const result = await removeSourceKis(context, [
      itemOf('relationship-1'),
      itemOf('entity-order--o-1'),
    ]);

    expect(result).toEqual({ deleted: 2, updated: 0, skipped: [] });
    expect(softDeleteKi).toHaveBeenCalledTimes(3);
    expect(esClient.indices.refresh).toHaveBeenCalledTimes(1);
  });

  it('removes relationships before the items they link, with a refresh between', async () => {
    jest.mocked(softDeleteKi).mockResolvedValue({ id: 'x', deletedRelationshipIds: [] });
    const order: string[] = [];
    jest.mocked(softDeleteKi).mockImplementation(async (_, { kiId }) => {
      order.push(kiId);
      return { id: kiId, deletedRelationshipIds: [] };
    });
    jest.mocked(esClient.indices.refresh).mockImplementation(async () => {
      order.push('refresh');
      return {} as never;
    });
    const relationship = { ...itemOf('relationship-1'), type: 'memory.relationship' } as DreamedKi;

    await removeSourceKis(context, [itemOf('entity-order--o-1'), relationship]);

    expect(order).toEqual(['relationship-1', 'refresh', 'entity-order--o-1', 'refresh']);
  });
});
