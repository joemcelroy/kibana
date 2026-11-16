/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AiIndexService } from '../ai_indices/service';
import { mergeKiDoc } from '../ai_indices/ki_revision';
import { entityId, relationshipId, relationshipKey } from '../dreaming/ids';
import {
  DRIVE_FOLDER_MIME_TYPE,
  DRIVE_SPREADSHEET_MIME_TYPE,
  type DriveFile,
} from '../source_dreaming/drive';
import {
  getApplyDriveChangesStepDefinition,
  getPrepareDriveSourceStepDefinition,
} from './drive_source';
import { createMockStepContext, mockKiStepTelemetry, outputOf } from './test_utils';

const SOURCE_ID = 'fedcba9876543210';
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

/** An index-backed AI index held in memory. */
const createEsClient = (stored: Record<string, Doc>) => ({
  search: jest.fn(async ({ query }: { query: unknown }) => {
    const filters =
      (query as { bool?: { filter?: Array<Record<string, Record<string, unknown>>> } }).bool
        ?.filter ?? [];
    const conditions: Array<[string, unknown[]]> = filters.flatMap(({ term, terms }) => [
      ...Object.entries(term ?? {}).map(([field, value]): [string, unknown[]] => [field, [value]]),
      ...Object.entries(terms ?? {}).map(([field, list]): [string, unknown[]] => [
        field,
        list as unknown[],
      ]),
    ]);
    if (conditions.length > 0 && !conditions.some(([field]) => field === 'id')) {
      return {
        hits: {
          hits: Object.values(stored)
            .filter((doc) =>
              conditions.every(([field, wanted]) =>
                valuesAt(doc, field).some((value) => wanted.includes(value))
              )
            )
            .map((doc) => ({
              sort: [doc.id],
              inner_hits: { latest: { hits: { hits: [{ _source: doc }] } } },
            })),
        },
      };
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

const ada = { displayName: 'Ada Lovelace', emailAddress: 'ada@example.com' };
const folder: DriveFile = {
  id: 'folder-1',
  name: 'Plans',
  mimeType: DRIVE_FOLDER_MIME_TYPE,
  modifiedTime: '2026-11-01T00:00:00.000Z',
};
const plan: DriveFile = {
  id: 'file-1',
  name: 'Q3 plan',
  mimeType: 'application/vnd.google-apps.document',
  modifiedTime: '2026-11-02T00:00:00.000Z',
  webViewLink: 'https://docs.google.com/document/d/file-1',
  parents: ['folder-1'],
  owners: [ada],
  lastModifyingUser: ada,
};
const budget: DriveFile = {
  id: 'file-2',
  name: 'Budget',
  mimeType: DRIVE_SPREADSHEET_MIME_TYPE,
  modifiedTime: '2026-11-03T00:00:00.000Z',
  owners: [ada],
};

const entityTypes = [{ type: 'person' }, { type: 'document' }, { type: 'folder' }];
const relationshipTypes = [{ type: 'owns' }, { type: 'in_folder' }];
const modelMapping = {
  entities: [
    { kind: 'person', type: 'person' },
    { kind: 'document', type: 'document' },
    { kind: 'folder', type: 'folder' },
    { kind: 'spreadsheet', type: 'unconfigured' },
  ],
  relationships: [
    { link: 'owner', type: 'owns' },
    { link: 'parent', type: 'in_folder' },
  ],
};

describe('the Google Drive source steps', () => {
  const deps = {
    getAiIndexService: () =>
      ({
        get: jest.fn().mockResolvedValue({ id: 'support', dest, managed: false }),
      } as unknown as AiIndexService),
    isDreamingAvailable: async () => true,
    checkWritePrivilege: async () => true,
    ...mockKiStepTelemetry(),
  };
  const prepare = getPrepareDriveSourceStepDefinition(deps);
  const apply = getApplyDriveChangesStepDefinition(deps);

  const prepareWith = async (input: Record<string, unknown>) =>
    outputOf(
      await prepare.handler(
        createMockStepContext({
          input: { entity_types: entityTypes, relationship_types: relationshipTypes, ...input },
          esClient: {},
        })
      )
    );

  const applyWith = async (stored: Record<string, Doc>, input: Record<string, unknown>) =>
    outputOf(
      await apply.handler(
        createMockStepContext({
          input: {
            ai_index_id: 'support',
            source_id: SOURCE_ID,
            drive_connector_id: 'drive-1',
            entity_types: entityTypes,
            relationship_types: relationshipTypes,
            ...input,
          },
          esClient: createEsClient(stored),
        })
      )
    );

  it('maps only when the config changed, and reads only files changed since the cursor', async () => {
    const first = await prepareWith({});
    expect(first).toMatchObject({ map: true, query: 'trashed = false' });

    const same = await prepareWith({
      last_config_hash: first.config_hash,
      last_cursor: '2026-11-03T00:00:00.000Z',
    });
    expect(same).toEqual({
      config_hash: first.config_hash,
      map: false,
      query: "modifiedTime >= '2026-11-03T00:00:00.000Z'",
    });

    const forced = await prepareWith({
      last_config_hash: first.config_hash,
      last_cursor: '2026-11-03T00:00:00.000Z',
      force: true,
    });
    expect(forced).toMatchObject({ map: true, query: 'trashed = false' });
  });

  it('writes files, folders and people as instances read in place, and their links', async () => {
    const stored: Record<string, Doc> = {};
    const output = await applyWith(stored, {
      mapped: true,
      mapping: modelMapping,
      files: [plan, budget, folder],
    });

    const planId = entityId('document', 'Q3 plan');
    const adaId = entityId('person', 'Ada Lovelace');
    const folderId = entityId('folder', 'Plans');
    expect(output).toMatchObject({ created: 4, cursor: '2026-11-03T00:00:00.000Z' });
    expect(output.mapping).toEqual([
      'entity:person=person',
      'entity:document=document',
      'entity:folder=folder',
      'relationship:owner=owns',
      'relationship:parent=in_folder',
    ]);
    expect(stored[planId]).toEqual(
      expect.objectContaining({
        type: 'entity.document',
        title: 'Q3 plan',
        attributes: expect.objectContaining({
          'source.keys': [`${SOURCE_ID}:file-1`],
          'source.binding': 'instance',
        }),
      })
    );
    expect(stored[planId].attributes).not.toHaveProperty('esql');
    expect(String(stored[planId].content)).toContain(
      'Read it in place: connector drive-1, google_drive.downloadFile with fileId file-1'
    );
    expect(stored[entityId('document', 'Budget')].content).toContain('exports as CSV');
    expect(stored[adaId].title).toBe('Ada Lovelace (ada@example.com)');
    expect(stored[folderId].attributes?.['source.key_values']).toEqual(['folder-1']);
    expect(stored[relationshipId(relationshipKey(planId, 'owns', adaId))]).toBeDefined();
    expect(stored[relationshipId(relationshipKey(planId, 'in_folder', folderId))]).toBeDefined();
  });

  it('reuses the last mapping on runs that do not map, and keeps the cursor without changes', async () => {
    const stored: Record<string, Doc> = {};
    const first = await applyWith(stored, { mapped: true, mapping: modelMapping, files: [plan] });

    const again = await applyWith(stored, {
      mapped: false,
      previous_mapping: first.mapping,
      last_cursor: first.cursor,
    });
    expect(again).toMatchObject({
      created: 0,
      updated: 0,
      mapping: first.mapping,
      cursor: first.cursor,
    });
  });

  it('takes the source off a trashed file, deleting it when the source was its only origin', async () => {
    const stored: Record<string, Doc> = {};
    const first = await applyWith(stored, { mapped: true, mapping: modelMapping, files: [plan] });

    const output = await applyWith(stored, {
      mapped: false,
      previous_mapping: first.mapping,
      files: [{ ...plan, trashed: true, modifiedTime: '2026-11-05T00:00:00.000Z' }],
    });

    expect(output).toMatchObject({ deleted: 1, cursor: '2026-11-05T00:00:00.000Z' });
    expect(stored[entityId('document', 'Q3 plan')].governance?.lifecycle?.status).toBe('deleted');
  });
});
