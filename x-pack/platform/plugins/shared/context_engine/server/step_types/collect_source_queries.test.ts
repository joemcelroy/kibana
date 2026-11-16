/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SavedObjectsClientContract } from '@kbn/core/server';
import { getCollectSourceQueriesStepDefinition } from './collect_source_queries';
import { createMockStepContext, outputOf } from './test_utils';

const savedObjects = [
  {
    id: 's-1',
    type: 'search',
    attributes: {
      title: 'Open cases',
      kibanaSavedObjectMeta: {
        searchSourceJSON: '{"query":{"esql":"FROM cases | STATS COUNT(*)"}}',
      },
    },
  },
];

describe('getCollectSourceQueriesStepDefinition', () => {
  const savedObjectsClient = {
    find: jest.fn(async () => ({ saved_objects: savedObjects })),
    bulkGet: jest.fn(async () => ({ saved_objects: [] })),
  };
  const definition = getCollectSourceQueriesStepDefinition({
    isDreamingAvailable: async () => true,
    getSavedObjectsClient: async () => savedObjectsClient as unknown as SavedObjectsClientContract,
  });
  const collect = async (input: Record<string, unknown>) =>
    outputOf(
      await definition.handler(
        createMockStepContext({
          input: { source_index: 'cases', fact_types: [{ type: 'metric' }], ...input },
          esClient: {},
        })
      )
    );

  beforeEach(() => savedObjectsClient.find.mockClear());

  it('asks to match only when the candidates or fact types changed, or the run is forced', async () => {
    const first = await collect({});
    expect(first.candidates).toHaveLength(1);
    expect(first.match).toBe(true);

    expect((await collect({ last_candidates_hash: first.candidates_hash })).match).toBe(false);
    expect(
      (await collect({ last_candidates_hash: first.candidates_hash, force: true })).match
    ).toBe(true);
    expect(
      (
        await collect({
          last_candidates_hash: first.candidates_hash,
          fact_types: [{ type: 'metric', description: 'A number the team tracks.' }],
        })
      ).match
    ).toBe(true);
  });

  it('reads no saved objects, and asks for no match, without fact types', async () => {
    const output = await collect({ fact_types: [] });

    expect(output).toMatchObject({ candidates: [], match: false });
    expect(savedObjectsClient.find).not.toHaveBeenCalled();
  });
});
