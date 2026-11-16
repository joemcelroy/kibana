/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiIndexService } from '../ai_indices/service';
import { mergeKiDoc } from '../ai_indices/ki_revision';
import { sourceFactId } from '../source_dreaming/facts';
import { getApplySourceFactsStepDefinition } from './apply_source_facts';
import { createMockStepContext, mockKiStepTelemetry, outputOf } from './test_utils';

jest.mock('../dreaming/access_patterns', () => ({
  ...jest.requireActual('../dreaming/access_patterns'),
  createVerifyEsql: () => async (query: string) => !query.includes('broken'),
}));

const SOURCE_ID = '0123456789abcdef';
const dest = { type: 'index' as const, value: 'ai-index-idx-support' };

type Doc = Record<string, unknown> & {
  id: string;
  type?: string;
  title?: string;
  content?: string;
  references?: Array<{ uri: string; relation?: string }>;
  attributes?: Record<string, unknown>;
  governance?: { lifecycle?: { status?: string } };
};

const openCases = {
  id: 'search:s-1',
  title: 'Open cases',
  saved_object: 'search:s-1',
  query: 'FROM cases | WHERE status == "open" | STATS open = COUNT(*)',
};
const broken = {
  id: 'search:s-2',
  title: 'Broken',
  saved_object: 'search:s-2',
  query: 'FROM cases | broken',
};
const match = { candidate_id: openCases.id, fact_type: 'metric', title: 'Open support cases' };

const createEsClient = (stored: Record<string, Doc>, value: { current: number }) => ({
  search: jest.fn(async ({ query }: { query: unknown }) => {
    const uri = JSON.stringify(query).match(/"references\.uri":"([^"]+)"/)?.[1];
    if (uri) {
      const hits = Object.values(stored)
        .filter((doc) => (doc.references ?? []).some((reference) => reference.uri === uri))
        .map((doc) => ({
          sort: [doc.id],
          inner_hits: { latest: { hits: { hits: [{ _source: doc }] } } },
        }));
      return { hits: { hits } };
    }
    const kiId = JSON.stringify(query).match(/"id":"([^"]+)"/)?.[1];
    const doc = kiId ? stored[kiId] : undefined;
    return {
      hits: {
        hits: doc
          ? [{ _index: dest.value, _id: kiId, _seq_no: 1, _primary_term: 1, _source: doc }]
          : [],
      },
    };
  }),
  index: jest.fn(async ({ id, document }: { id: string; document: Doc }) => {
    stored[id] = document;
    return { _id: id };
  }),
  update: jest.fn(async ({ id, doc }: { id: string; doc: Record<string, unknown> }) => {
    stored[id] = mergeKiDoc(stored[id], doc) as Doc;
    return { result: 'updated' };
  }),
  indices: { refresh: jest.fn(async () => ({})) },
  esql: {
    query: jest.fn(async () => ({ columns: [{ name: 'open' }], values: [[value.current]] })),
  },
});

describe('getApplySourceFactsStepDefinition', () => {
  const definition = getApplySourceFactsStepDefinition({
    getAiIndexService: () =>
      ({
        get: jest.fn().mockResolvedValue({ id: 'support', dest, managed: false }),
      } as unknown as AiIndexService),
    isDreamingAvailable: async () => true,
    checkWritePrivilege: async () => true,
    ...mockKiStepTelemetry(),
  });

  const run = async (
    stored: Record<string, Doc>,
    input: Record<string, unknown>,
    value = { current: 12 }
  ) => {
    const esClient = createEsClient(stored, value);
    const output = outputOf(
      await definition.handler(
        createMockStepContext({
          input: {
            ai_index_id: 'support',
            source_id: SOURCE_ID,
            fact_types: [{ type: 'metric' }],
            candidates: [openCases, broken],
            ...input,
          },
          esClient,
        })
      )
    );
    return { output, esClient };
  };

  const factId = sourceFactId(SOURCE_ID, openCases.id, 'metric');

  it('writes a fact per match, with the query and its current value', async () => {
    const stored: Record<string, Doc> = {};
    const { output } = await run(stored, { matched: true, matches: { matches: [match] } });

    expect(output).toMatchObject({
      created: 1,
      skipped: [],
      fact_matches: [`${openCases.id}|metric|Open support cases`],
    });
    expect(stored[factId]).toEqual(
      expect.objectContaining({
        type: 'fact.metric',
        title: 'Open support cases',
        attributes: expect.objectContaining({
          'source.id': SOURCE_ID,
          'source.saved_object': 'search:s-1',
          'source.value': '12',
          'source.binding': 'fact',
          esql: [openCases.query],
        }),
        references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
      })
    );
    expect(String(stored[factId].content)).toContain('Open support cases: 12');
  });

  it('reuses the last run matches without a model call, and refreshes the value', async () => {
    const stored: Record<string, Doc> = {};
    const first = await run(stored, { matched: true, matches: { matches: [match] } });
    const since = stored[factId].attributes?.['source.value_since'];

    const same = await run(stored, {
      matched: false,
      previous_matches: first.output.fact_matches,
    });
    expect(same.output).toMatchObject({ unchanged: 1, updated: 0 });
    expect(same.esClient.index).not.toHaveBeenCalled();

    jest.useFakeTimers({
      now: Date.parse('2026-12-01T00:00:00.000Z'),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout'],
    });
    const changed = await run(
      stored,
      { matched: false, previous_matches: first.output.fact_matches },
      { current: 15 }
    );
    expect(changed.output).toMatchObject({ updated: 1 });
    expect(stored[factId].attributes?.['source.value']).toBe('15');
    expect(stored[factId].attributes?.['source.value_since']).not.toBe(since);
    expect(stored[factId].attributes?.['source.value_since']).toBe('2026-12-01T00:00:00.000Z');
    jest.useRealTimers();
  });

  it('leaves out matches to unconfigured fact types and queries that do not run', async () => {
    const stored: Record<string, Doc> = {};
    const { output } = await run(stored, {
      matched: true,
      matches: [
        { candidate_id: openCases.id, fact_type: 'opinion', title: 'x' },
        { candidate_id: broken.id, fact_type: 'metric', title: 'Broken' },
      ],
    });

    expect(output.created).toBe(0);
    expect(output.skipped).toEqual([
      {
        item: `fact opinion from ${openCases.id}`,
        reason: "fact type 'opinion' is not configured",
      },
      { item: `fact metric from ${broken.id}`, reason: 'its query does not run' },
    ]);
  });

  it('removes the facts of queries no longer matched', async () => {
    const stored: Record<string, Doc> = {};
    await run(stored, { matched: true, matches: { matches: [match] } });
    const { output } = await run(stored, { matched: true, matches: { matches: [] } });

    expect(output.deleted).toBe(1);
    expect(stored[factId].governance?.lifecycle?.status).toBe('deleted');
  });
});
