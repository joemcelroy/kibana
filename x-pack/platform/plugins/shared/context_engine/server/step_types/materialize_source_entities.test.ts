/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiIndexService } from '../ai_indices/service';
import { mergeKiDoc } from '../ai_indices/ki_revision';
import { entityId, relationshipId, relationshipKey } from '../dreaming/ids';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import { mergeInstance } from '../source_dreaming/instances';
import { sourceTypeItemId } from '../source_dreaming/kis';
import { getMaterializeSourceEntitiesStepDefinition } from './materialize_source_entities';
import { createMockStepContext, mockKiStepTelemetry, outputOf } from './test_utils';

const SOURCE_ID = '0123456789abcdef';
const OTHER_SOURCE_ID = 'fedcba9876543210';
const QUERY = 'FROM employees';
const dest = { type: 'index' as const, value: 'ai-index-idx-support' };

type Doc = Record<string, unknown> & {
  id: string;
  type: string;
  title?: string;
  content?: string;
  references?: Array<{ uri: string; relation?: string; description?: string }>;
  attributes?: Record<string, unknown>;
  governance?: { lifecycle?: { status?: string } };
};

const employeeTypeItem: Doc = {
  id: sourceTypeItemId('employee', SOURCE_ID),
  type: 'entity.employee',
  title: 'employee in employees',
  attributes: {
    'source.id': SOURCE_ID,
    'source.index': 'employees',
    'source.key_field': 'employee_id',
    'source.name_field': 'full_name',
    'source.attribute_fields': ['department=dept'],
    'source.binding': 'type',
  },
  references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
};

const reportsToTypeItem: Doc = {
  id: 'relationship-type-item',
  type: 'memory.relationship',
  title: 'employee reports to employee in employees',
  attributes: {
    'relationship.relation': 'reports_to',
    'source.from_type': 'employee',
    'source.to_type': 'employee',
    'source.from_field': 'employee_id',
    'source.to_field': 'manager_id',
    'source.binding': 'type',
  },
  references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
};

interface Row {
  employee_id: string;
  full_name?: string;
  dept?: string;
  manager_id?: string;
}

const ROWS: Row[] = [
  { employee_id: 'E-1', full_name: 'Ada Lovelace', dept: 'Research' },
  { employee_id: 'E-2', full_name: 'Alan Turing', dept: 'Research', manager_id: 'E-1' },
  { employee_id: 'E-3', dept: 'Sales', manager_id: 'E-1' },
];

const filtersOf = (
  query: unknown
): Array<{ term?: Record<string, unknown>; terms?: Record<string, unknown[]> }> =>
  (query as { bool?: { filter?: Array<Record<string, Record<string, unknown>>> } }).bool?.filter ??
  [];

const valuesAt = (doc: Doc, field: string): unknown[] => {
  if (field === 'references.uri') {
    return (doc.references ?? []).map(({ uri }) => uri);
  }
  if (field.startsWith('attributes.')) {
    const value = doc.attributes?.[field.slice('attributes.'.length)];
    return Array.isArray(value) ? value : [value];
  }
  return [doc[field]];
};

/** An index-backed AI index held in memory, and a source answering the instance queries. */
const createEsClient = (stored: Record<string, Doc>, rows: Row[] = ROWS) => ({
  search: jest.fn(async ({ query }: { query: unknown }) => {
    const filters = filtersOf(query);
    const conditions: Array<[string, unknown[]]> = filters.flatMap(({ term, terms }) => [
      ...Object.entries(term ?? {}).map(([field, value]): [string, unknown[]] => [field, [value]]),
      ...Object.entries(terms ?? {}).map(([field, values]): [string, unknown[]] => [
        field,
        values as unknown[],
      ]),
    ]);
    if (conditions.length > 0 && !conditions.some(([field]) => field === 'id')) {
      const hits = Object.values(stored)
        .filter((doc) =>
          conditions.every(([field, wanted]) =>
            valuesAt(doc, field).some((value) => wanted.includes(value))
          )
        )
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
    query: jest.fn(async ({ query }: { query: string }) => {
      if (query.includes('STATS BY `employee_id`, `manager_id`')) {
        const pairs = rows.filter(({ manager_id: managerId }) => managerId);
        return {
          columns: [{ name: 'employee_id' }, { name: 'manager_id' }],
          values: pairs.map(({ employee_id: id, manager_id: managerId }) => [id, managerId]),
        };
      }
      if (query.includes('BY `employee_id`')) {
        return {
          columns: [{ name: '__name' }, { name: '__a0' }, { name: 'employee_id' }],
          values: rows.map(({ employee_id: id, full_name: name, dept }) => [
            name ?? null,
            dept ?? null,
            id,
          ]),
        };
      }
      throw new Error(`Unexpected query: ${query}`);
    }),
  },
});

const ada = entityId('employee', 'Ada Lovelace');
const alan = entityId('employee', 'Alan Turing');
const e3 = entityId('employee', 'E-3');

describe('getMaterializeSourceEntitiesStepDefinition', () => {
  const definition = getMaterializeSourceEntitiesStepDefinition({
    getAiIndexService: () =>
      ({
        get: jest.fn().mockResolvedValue({ id: 'support', dest, managed: false }),
      } as unknown as AiIndexService),
    isDreamingAvailable: async () => true,
    checkWritePrivilege: async () => true,
    ...mockKiStepTelemetry(),
  });

  const materialize = async (
    stored: Record<string, Doc>,
    esClient: ReturnType<typeof createEsClient> = createEsClient(stored)
  ) => {
    const output = outputOf(
      await definition.handler(
        createMockStepContext({
          input: {
            ai_index_id: 'support',
            source_id: SOURCE_ID,
            source_query: QUERY,
            source_index: 'employees',
          },
          esClient,
        })
      )
    );
    return { output, esClient };
  };

  const seeded = (): Record<string, Doc> => ({
    [employeeTypeItem.id]: structuredClone(employeeTypeItem),
  });

  it('writes one instance per key, with the id memory dreaming gives that name', async () => {
    const stored = seeded();
    const { output, esClient } = await materialize(stored);

    expect(output).toMatchObject({ created: 3, updated: 0, deleted: 0, conflicts: 0, skipped: [] });
    expect(stored[ada]).toEqual(
      expect.objectContaining({
        id: ada,
        type: 'entity.employee',
        title: 'Ada Lovelace (E-1)',
        attributes: expect.objectContaining({
          department: 'Research',
          'source.keys': [`${SOURCE_ID}:E-1`],
          'source.key_values': ['E-1'],
          [`source.${SOURCE_ID}.key`]: 'E-1',
          [`source.${SOURCE_ID}.attributes`]: ['department'],
          [`source.${SOURCE_ID}.name`]: 'Ada Lovelace',
          'source.names': ['Ada Lovelace'],
          'source.binding': 'instance',
          esql: ['FROM employees | WHERE `employee_id` == "E-1" | LIMIT 10'],
        }),
        references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
      })
    );
    expect(stored[e3].title).toBe('E-3');
    expect(stored[employeeTypeItem.id]).toEqual(employeeTypeItem);
    expect(esClient.indices.refresh).toHaveBeenCalledTimes(1);
  });

  it('writes nothing on a run where the source did not change', async () => {
    const stored = seeded();
    await materialize(stored);
    const { output, esClient } = await materialize(stored);

    expect(output).toMatchObject({ created: 0, updated: 0, unchanged: 3, deleted: 0 });
    expect(esClient.index).not.toHaveBeenCalled();
  });

  it('merges onto an entity memory dreaming wrote, leaving its memory parts alone', async () => {
    const stored = seeded();
    stored[ada] = {
      id: ada,
      type: 'entity.employee',
      title: 'Ada Lovelace',
      content: 'Ada leads the analytical engine work.',
      attributes: { department: 'Engineering', 'memory.number_of_occurrences': 4 },
      references: [{ uri: 'ki://memory-1', relation: 'derived_from' }],
    };

    const { output } = await materialize(stored);

    expect(output).toMatchObject({ updated: 1, conflicts: 1 });
    expect(stored[ada]).toEqual(
      expect.objectContaining({
        title: 'Ada Lovelace',
        attributes: expect.objectContaining({
          department: 'Engineering',
          'memory.number_of_occurrences': 4,
          [`source.${SOURCE_ID}.key`]: 'E-1',
        }),
        references: [
          { uri: 'ki://memory-1', relation: 'derived_from' },
          { uri: `source://${SOURCE_ID}`, relation: 'derived_from' },
        ],
      })
    );
    expect(stored[ada].attributes).not.toHaveProperty(`source.${SOURCE_ID}.attributes`);
    expect(String(stored[ada].content)).toMatch(/^Ada leads the analytical engine work\./);
  });

  it("keeps another source's pattern order, so an unchanged run does not rewrite a shared item", async () => {
    const stored = seeded();
    await materialize(stored);
    // Another source writes its part of the same instance after this source did.
    const otherPattern = {
      question_type: `employee E-1 [source ${OTHER_SOURCE_ID}]`,
      esql_template: 'FROM staff | WHERE `staff_no` == "E-1" | LIMIT 10',
      esql_example: 'FROM staff | WHERE `staff_no` == "E-1" | LIMIT 10',
      returns: 'The rows of employee E-1.',
    };
    stored[ada] = {
      ...stored[ada],
      ...mergeInstance(stored[ada] as unknown as DreamedKi, {
        sourceId: OTHER_SOURCE_ID,
        sourceIndex: 'staff',
        binding: { type: 'employee' },
        row: { key: 'E-1', keyValue: 'E-1', attributes: {} },
        pattern: otherPattern,
      }).document,
    } as Doc;
    const patternsBefore = stored[ada].attributes?.access_patterns;

    const { output, esClient } = await materialize(stored);

    expect(output.unchanged).toBe(3);
    expect(esClient.index).not.toHaveBeenCalled();
    expect(stored[ada].attributes?.access_patterns).toEqual(patternsBefore);
  });

  it('matches by key before name: another source holding the key keeps its item', async () => {
    const stored = seeded();
    const hr = entityId('employee', 'A. Lovelace');
    stored[hr] = {
      id: hr,
      type: 'entity.employee',
      title: 'A. Lovelace (E-1)',
      attributes: {
        'source.keys': [`${OTHER_SOURCE_ID}:E-1`],
        'source.key_values': ['E-1'],
        [`source.${OTHER_SOURCE_ID}.key`]: 'E-1',
        'source.binding': 'instance',
      },
      references: [{ uri: `source://${OTHER_SOURCE_ID}`, relation: 'derived_from' }],
    };

    await materialize(stored);

    expect(stored[ada]).toBeUndefined();
    expect(stored[hr].title).toBe('A. Lovelace (E-1)');
    expect(stored[hr].attributes?.['source.keys']).toEqual([
      `${SOURCE_ID}:E-1`,
      `${OTHER_SOURCE_ID}:E-1`,
    ]);
    expect(stored[hr].attributes?.esql).toHaveLength(1);
  });

  it('picks the same item as every other source when two hold one key: the named one', async () => {
    const stored = seeded();
    await materialize(stored);
    const before = structuredClone(stored[ada]);
    // Another source raced this one and wrote E-1 under its bare key.
    const bare = entityId('employee', 'E-1');
    // Listed first, so a lookup that took the first holder would move this source onto it.
    const raced: Record<string, Doc> = {
      [bare]: {
        id: bare,
        type: 'entity.employee',
        title: 'E-1',
        attributes: {
          'source.keys': [`${OTHER_SOURCE_ID}:E-1`],
          'source.key_values': ['E-1'],
          'source.binding': 'instance',
        },
        references: [{ uri: `source://${OTHER_SOURCE_ID}`, relation: 'derived_from' }],
      },
      ...stored,
    };

    const { output } = await materialize(raced);

    expect(output).toMatchObject({ deleted: 0, updated: 0, unchanged: 3 });
    expect(raced[ada]).toEqual(before);
    expect(raced[bare].attributes?.['source.keys']).toEqual([`${OTHER_SOURCE_ID}:E-1`]);
  });

  it('names an item another source titled with only its key', async () => {
    const stored = seeded();
    const bare = entityId('employee', 'E-1');
    stored[bare] = {
      id: bare,
      type: 'entity.employee',
      title: 'E-1',
      attributes: {
        'source.keys': [`${OTHER_SOURCE_ID}:E-1`],
        'source.key_values': ['E-1'],
        'source.binding': 'instance',
      },
      references: [{ uri: `source://${OTHER_SOURCE_ID}`, relation: 'derived_from' }],
    };

    await materialize(stored);

    expect(stored[bare].title).toBe('Ada Lovelace (E-1)');
    expect(stored[ada]).toBeUndefined();
  });

  it('gives a second key with the same name its own item', async () => {
    const stored = seeded();
    const rows = [
      { employee_id: 'E-1', full_name: 'Sam Smith' },
      { employee_id: 'E-9', full_name: 'Sam Smith' },
    ];

    await materialize(stored, createEsClient(stored, rows));

    const sam = entityId('employee', 'Sam Smith');
    const samE9 = entityId('employee', 'Sam Smith E-9');
    expect(stored[sam].attributes?.['source.key_values']).toEqual(['E-1']);
    expect(stored[samE9].title).toBe('Sam Smith (E-9)');
  });

  it('removes a key the source no longer holds: deletes a sole-source item, strips a shared one', async () => {
    const stored = seeded();
    await materialize(stored);
    stored[alan] = {
      ...stored[alan],
      references: [
        ...(stored[alan].references ?? []),
        { uri: 'ki://memory-2', relation: 'derived_from' },
      ],
    };

    const { output } = await materialize(stored, createEsClient(stored, ROWS.slice(0, 1)));

    expect(output).toMatchObject({ deleted: 1, updated: 1 });
    expect(stored[e3].governance?.lifecycle?.status).toBe('deleted');
    expect(stored[alan].governance?.lifecycle?.status).toBe('active');
    expect(stored[alan].references).toEqual([{ uri: 'ki://memory-2', relation: 'derived_from' }]);
    expect(Object.keys(stored[alan].attributes ?? {})).toEqual([]);
  });

  it('writes a relationship instance where both ends are instances', async () => {
    const stored = { ...seeded(), [reportsToTypeItem.id]: structuredClone(reportsToTypeItem) };

    const { output } = await materialize(stored);

    expect(output.relationships).toBe(2);
    const key = relationshipKey(alan, 'reports_to', ada);
    expect(stored[relationshipId(key)]).toEqual(
      expect.objectContaining({
        type: 'memory.relationship',
        attributes: expect.objectContaining({
          'relationship.relation': 'reports_to',
          'memory.key': key,
          'source.binding': 'instance',
        }),
        references: [
          { uri: `ki://${alan}`, relation: 'relates_to', description: 'from' },
          { uri: `ki://${ada}`, relation: 'relates_to', description: 'to' },
          { uri: `source://${SOURCE_ID}`, relation: 'derived_from' },
        ],
      })
    );
  });

  it('writes no instances of a type with more than 1,000 keys, and says so', async () => {
    const stored = seeded();
    const rows = Array.from({ length: 1001 }, (_, index) => ({ employee_id: `E-${index}` }));

    const { output } = await materialize(stored, createEsClient(stored, rows));

    expect(output.created).toBe(0);
    expect(output.skipped).toEqual([
      { item: 'entity employee', reason: 'more than 1000 distinct keys: no instance items' },
    ]);
  });

  it('changes the bound values hash only when a bound attribute gains or loses a value', async () => {
    const run = async (rows: Row[]) => {
      const stored = seeded();
      return (await materialize(stored, createEsClient(stored, rows))).output.bound_values_hash;
    };
    const base = await run(ROWS);

    expect(await run([...ROWS].reverse())).toBe(base);
    expect(await run([...ROWS, { employee_id: 'E-4', dept: 'Research' }])).toBe(base);
    expect(await run([...ROWS, { employee_id: 'E-4', dept: 'Legal' }])).not.toBe(base);
  });
});
