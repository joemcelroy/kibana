/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ExecutionError } from '@kbn/workflows/server';
import type { AiIndexService } from '../ai_indices/service';
import { mergeKiDoc } from '../ai_indices/ki_revision';
import { relationshipId, relationshipKey } from '../dreaming/ids';
import { sourceTypeItemId } from '../source_dreaming/kis';
import type {
  ValidatedEntityBinding,
  ValidatedRelationshipBinding,
} from '../../common/step_types/source_dreaming';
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

const lookup: ValidatedEntityBinding['access_patterns'][number] = {
  question_type: `employee by employee_id [source ${SOURCE_ID}]`,
  esql_template: 'FROM employees | WHERE `employee_id` == ?employee | LIMIT 10',
  esql_example: 'FROM employees | WHERE `employee_id` == "E-100" | LIMIT 10',
  returns: 'The employee rows with the given employee_id.',
};

const employee: ValidatedEntityBinding = {
  type: 'employee',
  key_field: 'employee_id',
  name_field: 'full_name',
  attributes: [{ attribute: 'department', field: 'department' }],
  access_patterns: [lookup],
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
  indices: { refresh: jest.fn(async () => ({})) },
});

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
    { entities = [employee], relationships = [reportsTo] } = {}
  ) => {
    const esClient = createEsClient(stored);
    const output = outputOf(
      await definition().handler(
        createMockStepContext({
          input: {
            ai_index_id: 'support',
            source_id: SOURCE_ID,
            source_index: 'employees',
            entities,
            relationships,
          },
          esClient,
        })
      )
    );
    return { output, esClient };
  };

  const employeeId = sourceTypeItemId('employee', SOURCE_ID);
  const relationshipKiId = relationshipId(relationshipKey(employeeId, 'reports_to', employeeId));

  it('writes a type-level entity item with the access patterns, citing the source', async () => {
    const stored: Record<string, Doc> = {};
    const { output } = await apply(stored);

    expect(output).toEqual({ created: 2, updated: 0, deleted: 0, unchanged: 0, skipped: [] });
    expect(employeeId).toBe(`entity-employee--type-${SOURCE_ID}`);
    expect(stored[employeeId]).toEqual(
      expect.objectContaining({
        id: employeeId,
        type: 'entity.employee',
        title: 'employee in employees',
        attributes: {
          'source.id': SOURCE_ID,
          'source.index': 'employees',
          'source.key_field': 'employee_id',
          'source.name_field': 'full_name',
          'source.attribute_fields': ['department=department'],
          'source.binding': 'type',
          access_patterns: [JSON.stringify(lookup)],
          esql: [lookup.esql_example],
        },
        references: [{ uri: `source://${SOURCE_ID}`, relation: 'derived_from' }],
        governance: expect.objectContaining({ lifecycle: { status: 'active' } }),
      })
    );
    expect(stored[employeeId]).not.toHaveProperty('permissions');
    expect(String(stored[employeeId].content)).toContain('- department: department');
    expect(String(stored[employeeId].content)).toContain('## Access patterns');
  });

  it('writes a type-level relationship between the two type-level items', async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored);

    expect(stored[relationshipKiId]).toEqual(
      expect.objectContaining({
        type: 'memory.relationship',
        attributes: expect.objectContaining({
          'relationship.relation': 'reports_to',
          'memory.key': `${employeeId}|reports_to|${employeeId}`,
          'source.containment': 0.95,
          'source.from_type': 'employee',
          'source.to_type': 'employee',
          'source.from_field': 'employee_id',
          'source.to_field': 'manager_id',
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

    expect(output).toEqual({ created: 0, updated: 0, deleted: 0, unchanged: 2, skipped: [] });
    expect(esClient.index).not.toHaveBeenCalled();
  });

  it('deletes the items of types the source no longer binds', async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored);
    const { output } = await apply(stored, { entities: [], relationships: [] });

    expect(output.deleted).toBe(2);
    expect(stored[employeeId].governance?.lifecycle?.status).toBe('deleted');
    expect(stored[relationshipKiId].governance?.lifecycle?.status).toBe('deleted');
  });

  it("keeps an item another source or a memory also cites, and takes off this source's parts", async () => {
    const stored: Record<string, Doc> = {};
    await apply(stored, { relationships: [] });
    stored[employeeId] = {
      ...stored[employeeId],
      attributes: { ...stored[employeeId].attributes, tier: 'gold' },
      references: [
        ...(stored[employeeId].references ?? []),
        { uri: 'ki://memory-1', relation: 'derived_from' },
      ],
    };

    const { output } = await apply(stored, { entities: [], relationships: [] });

    expect(output).toMatchObject({ deleted: 0, updated: 1 });
    expect(stored[employeeId]).toEqual(
      expect.objectContaining({
        attributes: { tier: 'gold' },
        references: [{ uri: 'ki://memory-1', relation: 'derived_from' }],
        governance: expect.objectContaining({ lifecycle: { status: 'active' } }),
      })
    );
  });

  it('leaves alone the items of other sources', async () => {
    const otherId = sourceTypeItemId('employee', OTHER_SOURCE_ID);
    const stored: Record<string, Doc> = {
      [otherId]: {
        id: otherId,
        type: 'entity.employee',
        title: 'employee in staff',
        references: [{ uri: `source://${OTHER_SOURCE_ID}`, relation: 'derived_from' }],
      },
    };

    await apply(stored, { entities: [], relationships: [] });

    expect(stored[otherId].governance).toBeUndefined();
  });

  it('leaves alone an item with restricted permissions, and reports it', async () => {
    const stored: Record<string, Doc> = {
      [employeeId]: {
        id: employeeId,
        type: 'entity.employee',
        title: 'Private',
        permissions: { kibana: { privileges: [{ space: 'default', name: ['u1'], count: 1 }] } },
      },
    };

    const { output } = await apply(stored, { relationships: [] });

    expect(output.skipped).toEqual([
      { item: 'entity employee', reason: `item '${employeeId}' has restricted permissions` },
    ]);
    expect(stored[employeeId].title).toBe('Private');
  });

  it('keeps the title of an item it did not create', async () => {
    const stored: Record<string, Doc> = {
      [employeeId]: { id: employeeId, type: 'entity.employee', title: 'Staff directory' },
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
