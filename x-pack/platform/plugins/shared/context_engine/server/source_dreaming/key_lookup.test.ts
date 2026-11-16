/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import {
  findInstanceIdsByKey,
  findInstancesForEntities,
  keyLikeWords,
  typedKey,
} from './key_lookup';

const dest = { type: 'index' as const, value: 'ai-index-idx-shop' };

const hit = (source: Record<string, unknown>) => ({
  inner_hits: { latest: { hits: { hits: [{ _source: source }] } } },
});

describe('findInstanceIdsByKey', () => {
  it('finds an instance by a key or a name a source holds, whatever its id', async () => {
    const search = jest.fn().mockResolvedValue({
      hits: {
        hits: [
          // Created from a key first, by a source without names, and named later.
          hit({
            id: 'entity-customer--c-1029',
            type: 'entity.customer',
            title: 'Monarch Labs (C-1029)',
            attributes: {
              'source.key_values': ['C-1029'],
              'source.names': ['Monarch Labs'],
              'source.binding': 'instance',
            },
          }),
          hit({
            id: 'entity-customer--type-abc',
            type: 'entity.customer',
            title: 'customer in customers',
            attributes: { 'source.key_values': ['C-1029'], 'source.binding': 'type' },
          }),
        ],
      },
    });

    const found = await findInstanceIdsByKey({
      esClient: { search } as unknown as ElasticsearchClient,
      dest,
      wanted: [
        { type: 'customer', key: 'Monarch Labs' },
        { type: 'customer', key: 'C-1029' },
        { type: 'customer', key: 'Unknown Ltd' },
      ],
    });

    expect(found).toEqual(
      new Map([
        [typedKey('customer', 'Monarch Labs'), 'entity-customer--c-1029'],
        [typedKey('customer', 'C-1029'), 'entity-customer--c-1029'],
      ])
    );
    expect(JSON.stringify(search.mock.calls[0][0].query)).toContain('attributes.source.names');
  });

  it('makes no search without new entities to look up', async () => {
    const search = jest.fn();
    expect(
      await findInstanceIdsByKey({
        esClient: { search } as unknown as ElasticsearchClient,
        dest,
        wanted: [],
      })
    ).toEqual(new Map());
    expect(search).not.toHaveBeenCalled();
  });

  it('finds the instance a title names by a key word, keeping the instance title', async () => {
    const search = jest.fn().mockResolvedValue({
      hits: {
        hits: [
          hit({
            id: 'entity-customer--c-1031',
            type: 'entity.customer',
            title: 'Tyrell Group (C-1031)',
            attributes: { 'source.key_values': ['C-1031'], 'source.binding': 'instance' },
          }),
        ],
      },
    });

    const found = await findInstancesForEntities({
      esClient: { search } as unknown as ElasticsearchClient,
      dest,
      entities: [
        { type: 'customer', title: 'Customer C-1031' },
        { type: 'customer', title: 'Customer 2026 review' },
      ],
    });

    expect(found).toEqual(
      new Map([
        [
          typedKey('customer', 'Customer C-1031'),
          { id: 'entity-customer--c-1031', title: 'Tyrell Group (C-1031)' },
        ],
      ])
    );
    expect(keyLikeWords('Customer (C-1031), with ID 42 and order #O-50007.')).toEqual([
      'C-1031',
      'O-50007',
    ]);
  });
});
