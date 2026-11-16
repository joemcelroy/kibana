/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { DreamedKi } from '../dreaming/dreamed_ki';
import { removeSourceKis, type SourceKiContext } from './kis';
import {
  findByKeyValues,
  upsertInstance,
  writeRelationshipInstance,
  type InstanceRow,
} from './instances';

/**
 * Source dreaming for a Google Drive connector source. Drive content is not synced to an index, so
 * its items carry no ES|QL: files, folders and people come from file metadata, and are read in
 * place through the connector.
 */

export const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
export const DRIVE_SPREADSHEET_MIME_TYPE = 'application/vnd.google-apps.spreadsheet';

/** What Drive metadata holds, which the mapping call assigns configured entity types to. */
export const DRIVE_KINDS = ['document', 'spreadsheet', 'folder', 'person'] as const;
export type DriveKind = (typeof DRIVE_KINDS)[number];

/** The links Drive metadata records, which the mapping call assigns relationship types to. */
export const DRIVE_LINKS = ['owner', 'last_modifier', 'parent'] as const;
export type DriveLink = (typeof DRIVE_LINKS)[number];

/** Which configured type each Drive kind and link maps to. */
export interface DriveMapping {
  entities: Partial<Record<DriveKind, string>>;
  relationships: Partial<Record<DriveLink, string>>;
}

const isKind = (value: unknown): value is DriveKind => DRIVE_KINDS.includes(value as DriveKind);
const isLink = (value: unknown): value is DriveLink => DRIVE_LINKS.includes(value as DriveLink);

/** The mapping the model returned, keeping only kinds, links and types that exist. */
export const driveMappingOf = (
  content: unknown,
  entityTypes: ReadonlySet<string>,
  relationshipTypes: ReadonlySet<string>
): DriveMapping => {
  const record = (typeof content === 'object' && content !== null ? content : {}) as {
    entities?: unknown;
    relationships?: unknown;
  };
  const mapping: DriveMapping = { entities: {}, relationships: {} };
  for (const item of Array.isArray(record.entities) ? record.entities : []) {
    const { kind, type } = (item ?? {}) as { kind?: unknown; type?: unknown };
    if (isKind(kind) && typeof type === 'string' && entityTypes.has(type)) {
      mapping.entities[kind] = type;
    }
  }
  for (const item of Array.isArray(record.relationships) ? record.relationships : []) {
    const { link, type } = (item ?? {}) as { link?: unknown; type?: unknown };
    if (isLink(link) && typeof type === 'string' && relationshipTypes.has(type)) {
      mapping.relationships[link] = type;
    }
  }
  return mapping;
};

/** The mapping as the workflow outputs keep it between runs: `entity:<kind>=<type>`, `relationship:<link>=<type>`. */
export const encodeDriveMapping = ({ entities, relationships }: DriveMapping): string[] => [
  ...Object.entries(entities).map(([kind, type]) => `entity:${kind}=${type}`),
  ...Object.entries(relationships).map(([link, type]) => `relationship:${link}=${type}`),
];

export const decodeDriveMapping = (
  value: unknown,
  entityTypes: ReadonlySet<string>,
  relationshipTypes: ReadonlySet<string>
): DriveMapping => {
  const entities: unknown[] = [];
  const relationships: unknown[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    const match =
      typeof item === 'string' ? item.match(/^(entity|relationship):([a-z_]+)=(.+)$/) : null;
    if (match?.[1] === 'entity') {
      entities.push({ kind: match[2], type: match[3] });
    } else if (match?.[1] === 'relationship') {
      relationships.push({ link: match[2], type: match[3] });
    }
  }
  return driveMappingOf({ entities, relationships }, entityTypes, relationshipTypes);
};

/** The Drive query of a run: changed files since the cursor, oldest first; every file at first. */
export const driveQuery = (cursor: string | undefined): string =>
  cursor ? `modifiedTime >= '${cursor.replace(/'/g, '')}'` : 'trashed = false';

/** A file as `getFileMetadata` returns it. */
export interface DriveFile {
  id: string;
  name?: string;
  mimeType?: string;
  modifiedTime?: string;
  webViewLink?: string;
  trashed?: boolean;
  parents?: string[];
  owners?: DrivePerson[];
  lastModifyingUser?: DrivePerson;
}

export interface DrivePerson {
  displayName?: string;
  emailAddress?: string;
}

const kindOf = ({ mimeType }: DriveFile): DriveKind =>
  mimeType === DRIVE_FOLDER_MIME_TYPE
    ? 'folder'
    : mimeType === DRIVE_SPREADSHEET_MIME_TYPE
    ? 'spreadsheet'
    : 'document';

const fileTypeOf = (mapping: DriveMapping, file: DriveFile): string | undefined => {
  const kind = kindOf(file);
  return mapping.entities[kind] ?? (kind === 'spreadsheet' ? mapping.entities.document : undefined);
};

/** How an agent reads a file in place: Drive content is not in an index, so no ES|QL. */
const readInPlace = (connectorId: string, file: DriveFile, type: string): string =>
  [
    `${file.name ?? file.id}: a ${type.replace(/_/g, ' ')} in Google Drive${
      file.mimeType ? ` (${file.mimeType})` : ''
    }${file.modifiedTime ? `, modified ${file.modifiedTime}` : ''}.`,
    ...(file.webViewLink ? [`Link: ${file.webViewLink}`] : []),
    `Read it in place: connector ${connectorId}, google_drive.downloadFile with fileId ${file.id}${
      kindOf(file) === 'spreadsheet' ? ' and responseType "text" (exports as CSV)' : ''
    }${kindOf(file) === 'folder' ? '; list it with google_drive.listFiles' : ''}.`,
  ].join('\n');

export interface ApplyDriveChangesResult {
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  relationships: number;
  skipped: Array<{ item: string; reason: string }>;
  /** The latest modifiedTime this run saw; the next run reads files changed since. */
  cursor: string;
}

/**
 * Writes the files, folders and people of a batch of changed Drive files as entity instances, and
 * their owner, last modifier and parent folder as relationships, through the same instance
 * writer as ES|QL sources: entity-based ids, shared with memories and other sources. A trashed
 * file loses this source's parts, and its item is deleted when the source was its only origin.
 */
export const applyDriveChanges = async (
  context: SourceKiContext,
  {
    sourceId,
    connectorId,
    files,
    mapping,
    lastCursor,
  }: {
    sourceId: string;
    connectorId: string;
    files: readonly DriveFile[];
    mapping: DriveMapping;
    lastCursor?: string;
  }
): Promise<ApplyDriveChangesResult> => {
  const result: ApplyDriveChangesResult = {
    created: 0,
    updated: 0,
    unchanged: 0,
    deleted: 0,
    relationships: 0,
    skipped: [],
    cursor: lastCursor ?? '',
  };
  const sourceIndex = `Google Drive (connector ${connectorId})`;
  const takenNames = new Map<string, string>();
  /** Instance ids this run, by `<type>\0<key>`. */
  const written = new Map<string, string>();

  const upsert = async (
    type: string,
    row: InstanceRow,
    extras: { title?: string; base?: string }
  ) => {
    const lookup = `${type}\u0000${row.key}`;
    if (written.has(lookup)) {
      return written.get(lookup);
    }
    const [matched] = (await findByKeyValues(context, type, [row.key])).values();
    const { id, status } = await upsertInstance(
      context,
      { sourceId, sourceIndex, binding: { type }, row, ...extras },
      matched,
      takenNames
    );
    if (status === 'skipped') {
      result.skipped.push({
        item: `entity ${type} ${row.key}`,
        reason: `item '${id}' was left alone`,
      });
      return undefined;
    }
    result[status] += 1;
    written.set(lookup, id);
    return id;
  };

  const personType = mapping.entities.person;
  const personId = async (person: DrivePerson | undefined) =>
    personType && person?.emailAddress
      ? upsert(
          personType,
          {
            key: person.emailAddress,
            keyValue: person.emailAddress,
            ...(person.displayName && { name: person.displayName }),
            attributes: {},
          },
          {}
        )
      : undefined;

  // Folders first, so files can link to the folders of the same batch.
  const ordered = [...files].sort(
    (a, b) => Number(kindOf(b) === 'folder') - Number(kindOf(a) === 'folder')
  );
  const fileIds = new Map<string, string>();
  for (const file of ordered) {
    if (file.modifiedTime && file.modifiedTime > result.cursor) {
      result.cursor = file.modifiedTime;
    }
    const type = fileTypeOf(mapping, file);
    if (!type) {
      continue;
    }
    if (file.trashed) {
      const [current] = (await findByKeyValues(context, type, [file.id])).values();
      if (current) {
        const removed = await removeSourceKis({ ...context, sourceId }, [current as DreamedKi]);
        result.deleted += removed.deleted;
        result.updated += removed.updated;
        result.skipped.push(...removed.skipped);
      }
      continue;
    }
    const id = await upsert(
      type,
      { key: file.id, keyValue: file.id, ...(file.name && { name: file.name }), attributes: {} },
      { title: file.name ?? file.id, base: readInPlace(connectorId, file, type) }
    );
    if (id) {
      fileIds.set(file.id, id);
    }
  }

  const link = async (
    linkType: DriveLink,
    from: { type: string; id: string },
    to?: { type: string; id: string }
  ) => {
    const relation = mapping.relationships[linkType];
    if (!relation || !to || from.id === to.id) {
      return;
    }
    const { status } = await writeRelationshipInstance(
      context,
      sourceId,
      { type: relation, from: from.type, to: to.type },
      from.id,
      to.id
    );
    if (status === 'created' || status === 'updated') {
      result.relationships += 1;
    }
  };

  const folderType = mapping.entities.folder;
  for (const file of files) {
    const type = fileTypeOf(mapping, file);
    const id = fileIds.get(file.id);
    if (!type || !id) {
      continue;
    }
    const from = { type, id };
    for (const owner of file.owners ?? []) {
      const ownerId = await personId(owner);
      await link(
        'owner',
        from,
        ownerId && personType ? { type: personType, id: ownerId } : undefined
      );
    }
    const modifierId = await personId(file.lastModifyingUser);
    await link(
      'last_modifier',
      from,
      modifierId && personType ? { type: personType, id: modifierId } : undefined
    );
    if (folderType) {
      for (const parent of file.parents ?? []) {
        const folderId =
          fileIds.get(parent) ??
          (await findByKeyValues(context, folderType, [parent])).get(parent)?.id;
        await link('parent', from, folderId ? { type: folderType, id: folderId } : undefined);
      }
    }
  }

  if ((written.size > 0 || result.relationships > 0) && context.dest.type !== 'data_stream') {
    await context.esClient.indices.refresh(
      { index: context.dest.value, ignore_unavailable: true },
      { signal: context.abortSignal }
    );
  }
  return result;
};
