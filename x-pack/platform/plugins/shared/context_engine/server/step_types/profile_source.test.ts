/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { errors } from '@elastic/elasticsearch';
import { ExecutionError } from '@kbn/workflows/server';
import { getProfileSourceStepDefinition } from './profile_source';
import { createMockStepContext, outputOf } from './test_utils';

const QUERY = 'FROM customers | WHERE status == "active"';
const LONG_NAME = 'A customer name far longer than thirty characters';

const columns = [
  { name: 'customer_id', type: 'keyword' },
  { name: 'customer_name', type: 'keyword' },
  { name: 'tier', type: 'keyword' },
  { name: 'notes', type: 'text' },
  { name: 'empty', type: 'keyword' },
];

const sampleRows = [
  ['C-1', 'Acme', 'gold', 'note a', null],
  ['C-2', 'Acme', 'silver', 'note b', null],
  ['C-3', LONG_NAME, 'gold', 'note c', null],
];

/** Answers the profile queries: the sample, the counts, then the listed values. */
const createEsClient = (sampleColumns = columns) => ({
  esql: {
    query: jest.fn(async ({ query }: { query: string }) => {
      if (query.includes('| LIMIT 500')) {
        return { columns: sampleColumns, values: sampleRows };
      }
      if (query.includes('COUNT_DISTINCT')) {
        return {
          columns: [
            { name: '__rows' },
            ...sampleColumns.map((_, index) => ({ name: `__n${index}` })),
            { name: '__d0' },
            { name: '__d1' },
            { name: '__d2' },
            { name: '__d4' },
          ],
          values: [[1000, 1000, 990, 1000, 400, 0, 1000, 600, 2, 0]],
        };
      }
      if (query.includes('VALUES(')) {
        return { columns: [{ name: '__v2' }], values: [[['gold', 'silver']]] };
      }
      throw new Error(`Unexpected query: ${query}`);
    }),
  },
});

const input = {
  source_query: QUERY,
  entity_types: [{ type: 'customer', attributes: ['tier'] }],
  relationship_types: [],
  instructions: '',
};

describe('getProfileSourceStepDefinition', () => {
  const definition = (available = true) =>
    getProfileSourceStepDefinition({ isDreamingAvailable: async () => available });

  it('profiles the source query without a model', async () => {
    const esClient = createEsClient();
    const output = outputOf(await definition().handler(createMockStepContext({ input, esClient })));

    expect(output.profile).toEqual({
      source_index: 'customers',
      doc_count: 1000,
      columns: [
        {
          name: 'customer_id',
          type: 'keyword',
          non_empty: 1000,
          distinct: 1000,
          unique: true,
          top_values: ['C-1', 'C-2', 'C-3'],
        },
        {
          name: 'customer_name',
          type: 'keyword',
          non_empty: 990,
          distinct: 600,
          unique: false,
          top_values: ['Acme'],
        },
        {
          name: 'tier',
          type: 'keyword',
          non_empty: 1000,
          distinct: 2,
          unique: false,
          values: ['gold', 'silver'],
        },
        { name: 'notes', type: 'text', non_empty: 400, top_values: ['note a', 'note b', 'note c'] },
      ],
    });
  });

  it('runs every query on the source query, as the workflow user, with a timeout', async () => {
    const esClient = createEsClient();
    await definition().handler(createMockStepContext({ input, esClient }));

    expect(esClient.esql.query).toHaveBeenCalledTimes(3);
    for (const [{ query }, options] of esClient.esql.query.mock.calls as unknown as Array<
      [{ query: string }, { requestTimeout: number }]
    >) {
      expect(query.startsWith(`${QUERY}\n| `)).toBe(true);
      expect(options.requestTimeout).toBeGreaterThan(0);
    }
  });

  it('returns hashes that change only with the columns, or with the config', async () => {
    const run = async (sampleColumns = columns, overrides = {}) =>
      outputOf(
        await definition().handler(
          createMockStepContext({
            input: { ...input, ...overrides },
            esClient: createEsClient(sampleColumns),
          })
        )
      );

    const first = await run();
    const again = await run();
    expect(again.mapping_hash).toBe(first.mapping_hash);
    expect(again.config_hash).toBe(first.config_hash);

    const retyped = await run(
      columns.map((column) => (column.name === 'tier' ? { ...column, type: 'long' } : column))
    );
    expect(retyped.mapping_hash).not.toBe(first.mapping_hash);
    expect(retyped.config_hash).toBe(first.config_hash);

    const reconfigured = await run(columns, {
      entity_types: [{ type: 'customer', attributes: ['tier', 'region'] }],
    });
    expect(reconfigured.mapping_hash).toBe(first.mapping_hash);
    expect(reconfigured.config_hash).not.toBe(first.config_hash);

    const instructed = await run(columns, { instructions: 'Accounts are customers.' });
    expect(instructed.config_hash).not.toBe(first.config_hash);
  });

  it('fails as a validation error when the source query does not run', async () => {
    const esClient = {
      esql: {
        query: jest.fn().mockRejectedValue(
          new errors.ResponseError({
            statusCode: 400,
            body: { error: { type: 'verification_exception', reason: 'Unknown column [x]' } },
            headers: {},
            warnings: [],
            meta: {} as never,
          })
        ),
      },
    };

    await expect(definition().handler(createMockStepContext({ input, esClient }))).rejects.toThrow(
      ExecutionError
    );
  });

  it('fails while dreaming is unavailable', async () => {
    const esClient = createEsClient();

    await expect(
      definition(false).handler(createMockStepContext({ input, esClient }))
    ).rejects.toThrow(/dreaming is disabled/);
    expect(esClient.esql.query).not.toHaveBeenCalled();
  });
});
