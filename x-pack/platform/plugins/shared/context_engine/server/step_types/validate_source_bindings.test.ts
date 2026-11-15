/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SourceProfile } from '../../common/step_types/source_dreaming';
import { getValidateSourceBindingsStepDefinition } from './validate_source_bindings';
import { createMockStepContext, mockKiStepTelemetry, outputOf } from './test_utils';

const SOURCE_ID = '0123456789abcdef';
const QUERY = 'FROM employees';

const profile: SourceProfile = {
  source_index: 'employees',
  doc_count: 100,
  columns: [
    {
      name: 'employee_id',
      type: 'keyword',
      distinct: 100,
      non_empty: 100,
      unique: true,
      top_values: ['E-100'],
    },
    {
      name: 'full_name',
      type: 'keyword',
      distinct: 98,
      non_empty: 100,
      unique: true,
      top_values: ['Ada Lovelace'],
    },
    {
      name: 'department',
      type: 'keyword',
      distinct: 4,
      non_empty: 100,
      unique: false,
      values: ['eng', 'ops'],
    },
    {
      name: 'manager_id',
      type: 'keyword',
      distinct: 12,
      non_empty: 90,
      unique: false,
      values: ['E-001', 'E-002'],
    },
    { name: 'office_code', type: 'keyword', distinct: 5, non_empty: 100, unique: false },
    { name: 'notes', type: 'text', non_empty: 20, top_values: ['n'] },
  ],
};

const entityTypes = [{ type: 'employee', attributes: ['department', 'title'] }, { type: 'office' }];
const relationshipTypes = [{ type: 'reports_to' }, { type: 'works_in' }];

const bindings = {
  entities: [
    {
      type: 'employee',
      key_field: 'employee_id',
      name_field: 'full_name',
      attributes: [
        { attribute: 'department', field: 'department' },
        { attribute: 'title', field: 'job_title' },
        { attribute: 'salary', field: 'notes' },
      ],
    },
    { type: 'office', key_field: 'office_code' },
    { type: 'project', key_field: 'employee_id' },
    { type: 'office', key_field: 'notes' },
  ],
  relationships: [
    {
      type: 'reports_to',
      from: 'employee',
      to: 'employee',
      from_field: 'employee_id',
      to_field: 'manager_id',
    },
    {
      type: 'works_in',
      from: 'employee',
      to: 'office',
      from_field: 'employee_id',
      to_field: 'office_code',
    },
    {
      type: 'owns',
      from: 'employee',
      to: 'office',
      from_field: 'employee_id',
      to_field: 'office_code',
    },
  ],
};

/** Answers the relationship sampling queries. */
const createEsClient = (found: Record<string, number> = {}) => ({
  esql: {
    query: jest.fn(async ({ query }: { query: string }) => {
      if (query.includes('STATS BY `manager_id`')) {
        return { columns: [{ name: 'manager_id' }], values: [['E-001'], ['E-002'], ['E-003']] };
      }
      if (query.includes('STATS BY `office_code`')) {
        return { columns: [{ name: 'office_code' }], values: [['A'], ['B']] };
      }
      if (query.includes('STATS found')) {
        return { columns: [{ name: 'found' }], values: [[found.manager_id ?? 3]] };
      }
      throw new Error(`Unexpected query: ${query}`);
    }),
  },
});

describe('getValidateSourceBindingsStepDefinition', () => {
  const run = async ({
    passes = () => true,
    found,
    input = {},
  }: {
    passes?: (query: string) => boolean;
    found?: Record<string, number>;
    input?: Record<string, unknown>;
  } = {}) => {
    const verifyEsql = jest.fn(async (query: string) => passes(query));
    const esClient = createEsClient(found);
    const definition = getValidateSourceBindingsStepDefinition({
      isDreamingAvailable: async () => true,
      logger: mockKiStepTelemetry().logger,
      createVerifier: () => verifyEsql,
    });
    const output = outputOf(
      await definition.handler(
        createMockStepContext({
          input: {
            source_id: SOURCE_ID,
            source_query: QUERY,
            profile,
            entity_types: entityTypes,
            relationship_types: relationshipTypes,
            bindings,
            ...input,
          },
          esClient,
        })
      )
    );
    return { output, verifyEsql, esClient };
  };

  it('keeps the bindings to configured types and existing fields, and says why it left the rest out', async () => {
    const { output } = await run();

    expect(output.entities.map(({ type }) => type)).toEqual(['employee']);
    expect(output.entities[0]).toMatchObject({
      key_field: 'employee_id',
      name_field: 'full_name',
      attributes: [{ attribute: 'department', field: 'department' }],
    });
    expect(output.rejected).toEqual(
      expect.arrayContaining([
        {
          item: 'entity employee attribute title',
          reason: "field 'job_title' is not in the source",
        },
        {
          item: 'entity employee attribute salary',
          reason: "attribute 'salary' is not configured for entity type 'employee'",
        },
        {
          item: 'entity office',
          reason: "key field 'office_code' has no sample value to test a lookup with",
        },
        { item: 'entity project', reason: "entity type 'project' is not configured" },
        {
          item: 'entity office',
          reason: "key field 'notes' is a text column, not a keyword, integer, long or ip one",
        },
        {
          item: 'relationship employee works_in office',
          reason: "entity type 'office' is not bound in this source",
        },
        {
          item: 'relationship employee owns office',
          reason: "relationship type 'owns' is not configured",
        },
      ])
    );
  });

  it('builds the access patterns on the source query: by key, by name, then filters and counts', async () => {
    const { output } = await run();
    const [employee] = output.entities;

    expect(employee.access_patterns.map(({ question_type: label }) => label)).toEqual([
      `employee by employee_id [source ${SOURCE_ID}]`,
      `employee by full_name [source ${SOURCE_ID}]`,
      `employee by department [source ${SOURCE_ID}]`,
      `count employee by department [source ${SOURCE_ID}]`,
    ]);
    expect(employee.access_patterns[0]).toEqual({
      question_type: `employee by employee_id [source ${SOURCE_ID}]`,
      esql_template: 'FROM employees | WHERE `employee_id` == ?employee | LIMIT 10',
      esql_example: 'FROM employees | WHERE `employee_id` == "E-100" | LIMIT 10',
      returns: 'The employee rows with the given employee_id.',
    });
  });

  it('stores only access patterns whose example passed the ES|QL verifier', async () => {
    const { output, verifyEsql } = await run({ passes: (query) => !query.includes('STATS count') });
    const stored = [
      ...output.entities.flatMap(({ access_patterns: patterns }) => patterns),
      ...output.relationships.flatMap(({ access_patterns: patterns }) => patterns),
    ];
    const verified = verifyEsql.mock.calls.map(([query]) => query);

    expect(stored.length).toBeGreaterThan(0);
    for (const { esql_example: example } of stored) {
      expect(verified).toContain(example);
      expect(example).not.toContain('STATS count');
    }
    expect(output.dropped_access_patterns).toBe(1);
  });

  it('rejects an entity type whose key lookup does not run', async () => {
    const { output } = await run({
      passes: (query) => !query.includes('`employee_id` == "E-100"'),
    });

    expect(output.entities).toEqual([]);
    expect(output.rejected).toContainEqual({
      item: 'entity employee',
      reason: "the lookup by 'employee_id' does not run",
    });
  });

  it('keeps a relationship whose sampled values are keys of its target, with its containment', async () => {
    const { output, esClient } = await run();

    expect(output.relationships).toEqual([
      expect.objectContaining({
        type: 'reports_to',
        from: 'employee',
        to: 'employee',
        from_field: 'employee_id',
        to_field: 'manager_id',
        containment: 1,
      }),
    ]);
    const queries = esClient.esql.query.mock.calls.map(([{ query }]) => query);
    expect(queries).toContain(
      'FROM employees | WHERE `manager_id` IS NOT NULL | STATS BY `manager_id` | LIMIT 20'
    );
    expect(queries).toContain(
      'FROM employees | WHERE `employee_id` IN ("E-001", "E-002", "E-003") | STATS found = COUNT_DISTINCT(`employee_id`)'
    );
  });

  it('drops a relationship when under 90% of the sampled values are keys of its target', async () => {
    const { output } = await run({ found: { manager_id: 2 } });

    expect(output.relationships).toEqual([]);
    expect(output.rejected).toContainEqual({
      item: 'relationship employee reports_to employee',
      reason: "only 67% of sampled 'manager_id' values are 'employee_id' values",
    });
  });

  it('drops a relationship when every sampled value is shorter than three characters', async () => {
    const { output } = await run({
      input: {
        entity_types: [{ type: 'employee' }, { type: 'office' }],
        bindings: {
          entities: [
            { type: 'employee', key_field: 'employee_id' },
            { type: 'office', key_field: 'department' },
          ],
          relationships: [
            {
              type: 'works_in',
              from: 'employee',
              to: 'office',
              from_field: 'employee_id',
              to_field: 'office_code',
            },
          ],
        },
      },
    });

    expect(output.relationships).toEqual([]);
    expect(output.rejected).toContainEqual({
      item: 'relationship employee works_in office',
      reason: "every sampled value of 'office_code' is shorter than 3 characters",
    });
  });

  it('accepts an empty answer', async () => {
    const { output, verifyEsql } = await run({
      input: { bindings: { entities: [], relationships: [] } },
    });

    expect(output).toEqual({
      entities: [],
      relationships: [],
      rejected: [],
      dropped_access_patterns: 0,
    });
    expect(verifyEsql).not.toHaveBeenCalled();
  });
});
