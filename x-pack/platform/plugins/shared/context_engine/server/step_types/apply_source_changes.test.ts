/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { errors } from '@elastic/elasticsearch';
import { ExecutionError } from '@kbn/workflows/server';
import type { AiIndexService } from '../ai_indices/service';
import { mergeKiDoc } from '../ai_indices/ki_revision';
import { relationshipId, relationshipKey } from '../dreaming/ids';
import { sourceTypeItemId } from '../source_dreaming/kis';
import type {
  ValidatedEntityBinding,
  ValidatedRelationshipBinding,
} from '../../common/step_types/source_dreaming';
import type { AccessPattern } from '../../common/step_types/apply_dream_changes';
import { getApplySourceChangesStepDefinition } from './apply_source_changes';
import { createMockStepContext, mockKiStepTelemetry, outputOf } from './test_utils';

const SOURCE_ID = '0123456789abcdef';
const OTHER_SOURCE_ID = 'fedcba9876543210';
const dest = { type: 'index' as const, value: 'ai-index-idx-support' };

type Doc = Record<string, unknown> & {
  id: string;
  type?: string;
  references?: Array<{ uri: string; relation?: string }>;
  attributes?: Record<string, unknown>;
  governance?: { lifecycle?: { status?: string } };
};

const patternFor = (
  sourceId: string,
  field = 'employee_id',
  index = 'employees'
): AccessPattern => ({
  question_type: `employee by ${field} [source ${sourceId}]`,
  esql_template: `FROM ${index} | WHERE \`${field}\` == ?employee | LIMIT 10`,
  esql_example: `FROM ${index} | WHERE \`${field}\` == "E-100" | LIMIT 10`,
  returns: `The employee rows with the given ${field}.`,
});

const lookup = patternFor(SOURCE_ID);

const employee: ValidatedEntityBinding = {
  type: 'employee',
  key_field: 'employee_id',
  name_field: 'full_name',
  attributes: [{ attribute: 'department', field: 'department' }],
  access_patterns: [lookup],
};

/** The same entity type as another source holds it. */
const staffEmployee: ValidatedEntityBinding = {
  type: 'employee',
  key_field: 'staff_no',
  attributes: [{ attribute: 'department', field: 'dept' }],
  access_patterns: [patternFor(OTHER_SOURCE_ID, 'staff_no', 'staff')],
};

const reportsTo: ValidatedRelationshipBinding = {
  type: 'reports_to',
  from: 'employee',
  to: 'employee',
  from_field: 'employee_id',
  to_field: 'manager_id',
  containment: 0.95,
  access_patterns: [
    {
      question_type: `employee a employee reports_to [source ${SOURCE_ID}]`,
      esql_template:
        'FROM employees | WHERE `employee_id` == ?employee | KEEP `employee_id`, `manager_id` | LIMIT 20',
      esql_example:
        'FROM employees | WHERE `employee_id` == "E-100" | KEEP `employee_id`, `manager_id` | LIMIT 20',
      returns: 'The employee keys a given employee reports to.',
    },
  ],
};

const termsOf = (query: unknown): Array<[string, unknown]> =>
  (
    (query as { bool?: { filter?: Array<{ term?: Record<string, unknown> }> } }).bool?.filter ?? []
  ).flatMap(({ term }) => (term ? Object.entries(term) : []));

const matches = (doc: Doc, [field, value]: [string, unknown]): boolean =>
  field === 'references.uri'
    ? (doc.references ?? []).some(({ uri }) => uri === value)
    : doc[field] === value;

/** An index-backed AI index held in memory: id lookups, reference searches and writes. */
const createEsClient = (stored: Record<string, Doc>) => ({
  search: jest.fn(async ({ query }: { query: unknown }) => {
    const terms = termsOf(query);
    if (terms.some(([field]) => field === 'references.uri')) {
      const hits = Object.values(stored)
        .filter((doc) => terms.every((term) => matches(doc, term)))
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
});

const conflict = () =>
  new errors.ResponseError({
    statusCode: 409,
    body: { error: { type: 'version_conflict_engine_exception' } },
    headers: {},
    warnings: [],
    meta: {} as never,
  });

const NO_CHANGES = {
  created: 0,
  updated: 0,
  deleted: 0,
  unchanged: 0,
  skipped: [],
  without_access_patterns: [],
};

describe('getApplySourceChangesStepDefinition', () => {
  const definition = ({ writable = true }: { writable?: boolean } = {}) =>
    getApplySourceChangesStepDefinition({
      getAiIndexService: () =>
        ({
          get: jest.fn().mockResolvedValue({ id: 'support', dest, managed: false }),
        } as unknown as AiIndexService),
      isDreamingAvailable: async () => true,
      checkWritePrivilege: async () => writable,
      ...mockKiStepTelemetry(),
    });

  const apply = async (
    stored: Record<string, Doc>,
    {
      sourceId = SOURCE_ID,
      sourceIndex = 'employees',
      entities = [employee],
      relationships = [reportsTo],
      esClient = createEsClient(stored),
    }: {
      sourceId?: string;
      sourceIndex?: string;
      entities?: ValidatedEntityBinding[];
      relationships?: ValidatedRelationshipBinding[];
      esClient?: ReturnType<typeof createEsClient>;
    } = {}
  ) => {
    const output = outputOf(
      await definition().handler(
        createMockStepContext({
          input: {
            ai_index_id: 'support',
            source_id: sourceId,
            source_index: sourceIndex,
            entities,
            relationships,
          },
          esClient,
        })
      )
    );
    return { output, esClient };
  };

  const applyStaff = (stored: Record<string, Doc>, entities = [staffEmployee]) =>
    apply(stored, { sourceId: OTHER_SOURCE_ID, sourceIndex: 'staff', entities, relationships: [] });

  const employeeId = sourceTypeItemId('employee');
  const relationshipKiId = relationshipId(relationshipKey(employeeId, 'reports_to', employeeId));
  const sourceRefs = (doc: Doc) =>
    (doc.references ?? []).filter(({ uri }) => uri.startsWith('source://')).map(({ uri }) => uri);

  it('writes one type-level entity item per type, with ids about the entity, not the source', async () => {
    const stored: Record<string, Doc> = {};
    const { output } = await apply(stored);

    expect(output).toEqual({ ...NO_CHANGES, created: 2 });
    expect(employeeId).toBe('entity-employee--type');
    expect(stored[employeeId]).toEqual(
      expect.objectContaining({
        id: employeeId,
        type: 'entity.employee',
        title: 'Entity type employee',
        attributes: {
          [`source.${SOURCE_ID}.index`]: 'employees',
          [`source.${SOURCE_ID}.key_field`]: 'employee_id',
          [`source.${SOURCE_ID}.name_field`]: 'full_name',
          'source.binding': 'type',
          access_patterns: [JSON.stringify(lookup)],
          esql: [lookup.esql_example],
        },
        references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
        governance: expect.objectContaining({ lifecycle: { status: 'active' } }),
      })
    );
    expect(stored[employeeId]).not.toHaveProperty('permissions');
    expect(String(stored[employeeId].content)).toContain(`### Source ${SOURCE_ID}`);
    expect(String(stored[employeeId].content)).toContain('- department: department');
    expect(String(stored[employeeId].content)).toContain('## Access patterns');
  });

  it('writes one type-level relationship per type and pair of entity types', async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored);

    expect(stored[relationshipKiId]).toEqual(
      expect.objectContaining({
        type: 'memory.relationship',
        attributes: expect.objectContaining({
          'relationship.relation': 'reports_to',
          'memory.key': 'entity-employee--type|reports_to|entity-employee--type',
          [`source.${SOURCE_ID}.containment`]: 0.95,
          'source.binding': 'type',
          esql: [reportsTo.access_patterns[0].esql_example],
        }),
        references: [
          { uri: `ki://${employeeId}`, relation: 'relates_to', description: 'from' },
          { uri: `ki://${employeeId}`, relation: 'relates_to', description: 'to' },
          { uri: `source://${SOURCE_ID}`, relation: 'derived_from' },
        ],
      })
    );
  });

  it('writes nothing when the items already hold what it would write', async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored);
    const { output, esClient } = await apply(stored);

    expect(output).toEqual({ ...NO_CHANGES, unchanged: 2 });
    expect(esClient.index).not.toHaveBeenCalled();
  });

  it("gives two sources binding one entity type one item with both sources' parts", async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored, { relationships: [] });
    const { output } = await applyStaff(stored);

    expect(output).toEqual({ ...NO_CHANGES, updated: 1 });
    expect(Object.keys(stored)).toEqual([employeeId]);
    const item = stored[employeeId];
    expect(item.attributes).toEqual(
      expect.objectContaining({
        [`source.${SOURCE_ID}.key_field`]: 'employee_id',
        [`source.${OTHER_SOURCE_ID}.index`]: 'staff',
        [`source.${OTHER_SOURCE_ID}.key_field`]: 'staff_no',
        esql: [lookup.esql_example, staffEmployee.access_patterns[0].esql_example],
      })
    );
    expect(sourceRefs(item)).toEqual([`source://${SOURCE_ID}`, `source://${OTHER_SOURCE_ID}`]);
    expect(String(item.content)).toContain(`### Source ${SOURCE_ID}`);
    expect(String(item.content)).toContain(`### Source ${OTHER_SOURCE_ID}`);
    expect(String(item.content)).toContain('- department: dept');
  });

  it("re-running one source replaces only that source's parts", async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored, { relationships: [] });
    await applyStaff(stored);
    const staffBefore = {
      attributes: Object.entries(stored[employeeId].attributes ?? {}).filter(([key]) =>
        key.startsWith(`source.${OTHER_SOURCE_ID}.`)
      ),
      section: String(stored[employeeId].content).match(
        new RegExp(`### Source ${OTHER_SOURCE_ID}\\n[^#]*`)
      )?.[0],
    };

    await apply(stored, {
      relationships: [],
      entities: [{ ...employee, name_field: undefined, key_field: 'badge_id' }],
    });

    const item = stored[employeeId];
    expect(item.attributes?.[`source.${SOURCE_ID}.key_field`]).toBe('badge_id');
    expect(item.attributes).not.toHaveProperty(`source.${SOURCE_ID}.name_field`);
    expect(
      Object.entries(item.attributes ?? {}).filter(([key]) =>
        key.startsWith(`source.${OTHER_SOURCE_ID}.`)
      )
    ).toEqual(staffBefore.attributes);
    expect(String(item.content)).toContain(String(staffBefore.section));
    expect(sourceRefs(item)).toEqual([`source://${SOURCE_ID}`, `source://${OTHER_SOURCE_ID}`]);
    expect(item.attributes?.esql).toContain(staffEmployee.access_patterns[0].esql_example);
  });

  it('keeps a shared item when one source goes, and deletes it when the last goes', async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored, { relationships: [] });
    await applyStaff(stored);

    const first = await apply(stored, { entities: [], relationships: [] });
    expect(first.output).toEqual({ ...NO_CHANGES, updated: 1 });
    const item = stored[employeeId];
    expect(item.governance?.lifecycle?.status).toBe('active');
    expect(sourceRefs(item)).toEqual([`source://${OTHER_SOURCE_ID}`]);
    expect(
      Object.keys(item.attributes ?? {}).filter((key) => key.startsWith(`source.${SOURCE_ID}.`))
    ).toEqual([]);
    expect(String(item.content)).not.toContain(`### Source ${SOURCE_ID}`);
    expect(item.attributes?.esql).toEqual([staffEmployee.access_patterns[0].esql_example]);

    const last = await applyStaff(stored, []);
    expect(last.output).toEqual({ ...NO_CHANGES, deleted: 1 });
    expect(stored[employeeId].governance?.lifecycle?.status).toBe('deleted');
  });

  it('deletes the relationship when its only source stops binding it', async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored);
    const { output } = await apply(stored, { relationships: [] });

    expect(output).toEqual({ ...NO_CHANGES, unchanged: 1, deleted: 1 });
    expect(stored[relationshipKiId].governance?.lifecycle?.status).toBe('deleted');
  });

  it('shares the access-pattern slots: every key lookup first, then the rest in source order', async () => {
    const stored: Record<string, Doc> = {};
    const extra = ['full_name', 'department', 'title', 'location', 'grade'].map((field) =>
      patternFor(SOURCE_ID, field)
    );
    await apply(stored, {
      relationships: [],
      entities: [{ ...employee, access_patterns: [lookup, ...extra] }],
    });
    expect(stored[employeeId].attributes?.esql).toHaveLength(5);

    await applyStaff(stored);

    const examples = stored[employeeId].attributes?.esql as string[];
    expect(examples).toEqual([
      lookup.esql_example,
      ...extra.slice(0, 3).map(({ esql_example: example }) => example),
      staffEmployee.access_patterns[0].esql_example,
    ]);
  });

  it('reports a source that finds no access-pattern slot, and still writes its parts', async () => {
    const stored: Record<string, Doc> = {};
    const sources = ['a', 'b', 'c', 'd', 'e'].map((letter) => letter.repeat(16));
    for (const sourceId of sources) {
      await apply(stored, {
        sourceId,
        relationships: [],
        entities: [{ ...employee, access_patterns: [patternFor(sourceId)] }],
      });
    }

    const { output } = await applyStaff(stored);

    expect(output.without_access_patterns).toEqual(['entity employee']);
    expect(stored[employeeId].attributes?.[`source.${OTHER_SOURCE_ID}.key_field`]).toBe('staff_no');
    expect(sourceRefs(stored[employeeId])).toContain(`source://${OTHER_SOURCE_ID}`);
    expect(stored[employeeId].attributes?.esql).toHaveLength(5);
  });

  it("reads again and merges when another source wrote the item first, keeping both sources' parts", async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored, { relationships: [] });
    const esClient = createEsClient(stored);
    const index = esClient.index.getMockImplementation();
    esClient.index.mockImplementationOnce(async () => {
      // Another source's run writes between this run's read and its write.
      await applyStaff(stored);
      throw conflict();
    });
    esClient.index.mockImplementation(index);

    const { output } = await apply(stored, {
      relationships: [],
      entities: [{ ...employee, key_field: 'badge_id' }],
      esClient,
    });

    expect(output).toEqual({ ...NO_CHANGES, updated: 1 });
    expect(esClient.index).toHaveBeenCalledTimes(2);
    expect(stored[employeeId].attributes).toEqual(
      expect.objectContaining({
        [`source.${SOURCE_ID}.key_field`]: 'badge_id',
        [`source.${OTHER_SOURCE_ID}.key_field`]: 'staff_no',
      })
    );
  });

  it('leaves alone an item with restricted permissions, and reports it', async () => {
    const stored: Record<string, Doc> = {
      [employeeId]: {
        id: employeeId,
        type: 'entity.employee',
        title: 'Private',
        attributes: { 'source.binding': 'type' },
        permissions: { kibana: { privileges: [{ space: 'default', name: ['u1'], count: 1 }] } },
      },
    };

    const { output } = await apply(stored, { relationships: [] });

    expect(output.skipped).toEqual([
      { item: 'entity employee', reason: `item '${employeeId}': it has restricted permissions` },
    ]);
    expect(stored[employeeId].title).toBe('Private');
  });

  it('leaves alone an entity memory dreaming wrote under the id before it was reserved', async () => {
    const stored: Record<string, Doc> = {
      [employeeId]: {
        id: employeeId,
        type: 'entity.employee',
        title: 'Type',
        references: [{ uri: 'ki://memory-1', relation: 'derived_from' }],
      },
    };

    const { output } = await apply(stored, { relationships: [] });

    expect(output.skipped).toEqual([
      {
        item: 'entity employee',
        reason: `item '${employeeId}': its id is held by an item that does not describe a type`,
      },
    ]);
    expect(stored[employeeId].attributes).toBeUndefined();
  });

  it('keeps the title of a type-level item it did not create', async () => {
    const stored: Record<string, Doc> = {
      [employeeId]: {
        id: employeeId,
        type: 'entity.employee',
        title: 'Staff directory',
        attributes: { 'source.binding': 'type' },
      },
    };

    await apply(stored, { relationships: [] });

    expect(stored[employeeId].title).toBe('Staff directory');
  });

  it('fails without the Context Engine write privilege', async () => {
    await expect(
      definition({ writable: false }).handler(
        createMockStepContext({
          input: {
            ai_index_id: 'support',
            source_id: SOURCE_ID,
            source_index: 'employees',
            entities: [],
            relationships: [],
          },
          esClient: createEsClient({}),
        })
      )
    ).rejects.toThrow(ExecutionError);
  });
});
