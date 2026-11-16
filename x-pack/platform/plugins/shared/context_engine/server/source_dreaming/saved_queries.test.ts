/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SavedObjectsClientContract } from '@kbn/core/server';
import {
  candidatesHashOf,
  collectSourceQueries,
  esqlQueriesIn,
  indexPatternsOverlap,
  lensMetricQuery,
} from './saved_queries';

const metricLens = (overrides: Record<string, unknown> = {}) => ({
  title: 'Open cases',
  visualizationType: 'lnsMetric',
  state: {
    query: { query: '', language: 'kuery' },
    filters: [],
    datasourceStates: {
      formBased: {
        layers: {
          'layer-1': {
            columns: { c1: { operationType: 'count', sourceField: '___records___' } },
          },
        },
      },
    },
    ...overrides,
  },
});

describe('esqlQueriesIn', () => {
  it('finds ES|QL in saved searches, Discover tabs, Lens state and dashboard panels', () => {
    expect(
      esqlQueriesIn({
        title: 'Search',
        kibanaSavedObjectMeta: { searchSourceJSON: '{"query":{"esql":"FROM cases | LIMIT 10"}}' },
        tabs: [
          {
            attributes: {
              kibanaSavedObjectMeta: {
                searchSourceJSON: '{"query":{"esql":"FROM cases | STATS COUNT(*)"}}',
              },
            },
          },
        ],
        panelsJSON: JSON.stringify([
          {
            title: 'Panel',
            embeddableConfig: {
              attributes: { state: { query: { esql: 'FROM orders | STATS SUM(total)' } } },
            },
          },
        ]),
      })
    ).toEqual([
      { query: 'FROM cases | LIMIT 10', title: 'Search' },
      { query: 'FROM cases | STATS COUNT(*)', title: 'Search' },
      { query: 'FROM orders | STATS SUM(total)', title: 'Panel' },
    ]);
  });
});

describe('lensMetricQuery', () => {
  const titleOf = (layerId: string) => (layerId === 'layer-1' ? 'cases' : undefined);

  it('translates a form-based metric with one column, no query and no filters', () => {
    expect(lensMetricQuery(metricLens(), titleOf)).toBe('FROM cases | STATS value = COUNT(*)');
    expect(
      lensMetricQuery(
        metricLens({
          datasourceStates: {
            formBased: {
              layers: {
                'layer-1': { columns: { c1: { operationType: 'sum', sourceField: 'total' } } },
              },
            },
          },
        }),
        titleOf
      )
    ).toBe('FROM cases | STATS value = SUM(`total`)');
  });

  it('leaves out anything that does not translate trivially', () => {
    expect(
      lensMetricQuery(metricLens({ query: { query: 'status:open', language: 'kuery' } }), titleOf)
    ).toBeUndefined();
    expect(lensMetricQuery(metricLens({ filters: [{ meta: {} }] }), titleOf)).toBeUndefined();
    expect(
      lensMetricQuery({ ...metricLens(), visualizationType: 'lnsXY' }, titleOf)
    ).toBeUndefined();
    expect(
      lensMetricQuery(
        metricLens({
          datasourceStates: {
            formBased: {
              layers: {
                'layer-1': { columns: { c1: { operationType: 'percentile', sourceField: 'x' } } },
              },
            },
          },
        }),
        titleOf
      )
    ).toBeUndefined();
    expect(lensMetricQuery(metricLens(), () => undefined)).toBeUndefined();
  });
});

describe('indexPatternsOverlap', () => {
  it('matches equal names, wildcards either way, and comma lists', () => {
    expect(indexPatternsOverlap('cases', 'cases')).toBe(true);
    expect(indexPatternsOverlap('cases-*', 'cases-2026')).toBe(true);
    expect(indexPatternsOverlap('cases-2026', 'cases-*')).toBe(true);
    expect(indexPatternsOverlap('orders, cases', 'cases')).toBe(true);
    expect(indexPatternsOverlap('orders', 'cases')).toBe(false);
  });
});

describe('collectSourceQueries', () => {
  const savedObjectsClient = {
    find: jest.fn().mockResolvedValue({
      saved_objects: [
        {
          id: 's-1',
          type: 'search',
          attributes: {
            title: 'Open cases',
            kibanaSavedObjectMeta: {
              searchSourceJSON:
                '{"query":{"esql":"FROM cases | WHERE status == \\"open\\" | STATS COUNT(*)"}}',
            },
          },
        },
        {
          id: 's-2',
          type: 'search',
          attributes: {
            title: 'Orders',
            kibanaSavedObjectMeta: {
              searchSourceJSON: '{"query":{"esql":"FROM orders | LIMIT 5"}}',
            },
          },
        },
        {
          id: 'l-1',
          type: 'lens',
          attributes: metricLens(),
          references: [
            { type: 'index-pattern', id: 'dv-1', name: 'indexpattern-datasource-layer-layer-1' },
          ],
        },
      ],
    }),
    bulkGet: jest.fn().mockResolvedValue({
      saved_objects: [{ id: 'dv-1', type: 'index-pattern', attributes: { title: 'cases' } }],
    }),
  };

  it('keeps the queries over the source index, from the space, with no model call', async () => {
    const candidates = await collectSourceQueries({
      savedObjectsClient: savedObjectsClient as unknown as SavedObjectsClientContract,
      spaceId: 'team-a',
      sourceIndex: 'cases',
    });

    expect(savedObjectsClient.find).toHaveBeenCalledWith(
      expect.objectContaining({ type: ['search', 'lens', 'dashboard'], namespaces: ['team-a'] })
    );
    expect(candidates).toEqual([
      {
        id: 'lens:l-1',
        title: 'Open cases',
        saved_object: 'lens:l-1',
        query: 'FROM cases | STATS value = COUNT(*)',
      },
      {
        id: 'search:s-1',
        title: 'Open cases',
        saved_object: 'search:s-1',
        query: 'FROM cases | WHERE status == "open" | STATS COUNT(*)',
      },
    ]);
  });

  it('hashes the candidates with the fact types, so matching runs again when either changes', async () => {
    const candidates = await collectSourceQueries({
      savedObjectsClient: savedObjectsClient as unknown as SavedObjectsClientContract,
      spaceId: 'team-a',
      sourceIndex: 'cases',
    });
    const hash = candidatesHashOf(candidates, [{ type: 'metric' }]);

    expect(candidatesHashOf([...candidates], [{ type: 'metric' }])).toBe(hash);
    expect(candidatesHashOf(candidates.slice(1), [{ type: 'metric' }])).not.toBe(hash);
    expect(candidatesHashOf(candidates, [{ type: 'kpi' }])).not.toBe(hash);
  });
});
