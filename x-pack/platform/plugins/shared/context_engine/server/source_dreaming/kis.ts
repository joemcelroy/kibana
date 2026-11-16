/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import { isResponseError } from '@kbn/es-errors';
import pMap from 'p-map';
import pRetry from 'p-retry';
import type { AiIndexDest } from '../../common/http_api/ai_indices';
import { RELATIONSHIP_KI_TYPE } from '../../common/dreaming';
import {
  isInstanceAttributeOf,
  isSourceNameAttribute,
  SOURCE_NAMES_ATTRIBUTE,
  keyOfSourceKey,
  SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE,
  SOURCE_FROM_FIELD_ATTRIBUTE,
  SOURCE_FROM_TYPE_ATTRIBUTE,
  SOURCE_KEY_VALUES_ATTRIBUTE,
  SOURCE_KEYS_ATTRIBUTE,
  SOURCE_TO_FIELD_ATTRIBUTE,
  SOURCE_TO_TYPE_ATTRIBUTE,
  SOURCE_SAVED_OBJECT_ATTRIBUTE,
  SOURCE_VALUE_ATTRIBUTE,
  SOURCE_VALUE_SINCE_ATTRIBUTE,
  sourceInstanceAttribute,
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_CONTAINMENT_ATTRIBUTE,
  SOURCE_ID_ATTRIBUTE,
  SOURCE_INDEX_ATTRIBUTE,
  SOURCE_KEY_FIELD_ATTRIBUTE,
  SOURCE_NAME_FIELD_ATTRIBUTE,
  SOURCE_URI_PREFIX,
  sourceUri,
} from '../../common/source_dreaming';
import { KiConflictError, KiNotFoundError } from '../ai_indices/errors';
import {
  findKiRevision,
  isKiDeleted,
  putKiRevision,
  type KiRevision,
  type KiWriter,
  type StoredKi,
} from '../ai_indices/ki_revision';
import { softDeleteKi } from '../ai_indices/ki_write';
import {
  accessPatternAttributes,
  accessPatternsOf,
  baseContent,
  renderContent,
  withoutAccessPatternAttributes,
} from '../dreaming/access_patterns';
import type { DreamedKi, DreamedKiAttributes } from '../dreaming/dreamed_ki';
import { typeItemId } from '../dreaming/ids';
import { isVisibleInSpace } from '../dreaming/permissions';

const PAGE_SIZE = 500;

/** Writes one source run makes at a time: KI writes wait on the translog, not on each other. */
export const SOURCE_WRITE_CONCURRENCY = 8;

/** Makes the writes of a run searchable at once, instead of waiting for a refresh per write. */
export const refreshDest = async (
  esClient: ElasticsearchClient,
  dest: AiIndexDest,
  abortSignal?: AbortSignal
): Promise<void> => {
  await esClient.indices.refresh(
    { index: dest.value, ignore_unavailable: true },
    { signal: abortSignal }
  );
};
const WRITE_CONFLICT_RETRIES = 3;

/** The id of the item that describes an entity type as one source holds it. */
export const sourceTypeItemId = (type: string, sourceId: string): string =>
  typeItemId(type, sourceId);

/** Attributes a source owns on an item it writes; the rest are left as they are. */
export const SOURCE_OWNED_ATTRIBUTES: readonly string[] = [
  SOURCE_ID_ATTRIBUTE,
  SOURCE_INDEX_ATTRIBUTE,
  SOURCE_KEY_FIELD_ATTRIBUTE,
  SOURCE_NAME_FIELD_ATTRIBUTE,
  SOURCE_CONTAINMENT_ATTRIBUTE,
  SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE,
  SOURCE_FROM_TYPE_ATTRIBUTE,
  SOURCE_TO_TYPE_ATTRIBUTE,
  SOURCE_FROM_FIELD_ATTRIBUTE,
  SOURCE_TO_FIELD_ATTRIBUTE,
  SOURCE_SAVED_OBJECT_ATTRIBUTE,
  SOURCE_VALUE_ATTRIBUTE,
  SOURCE_VALUE_SINCE_ATTRIBUTE,
  SOURCE_BINDING_ATTRIBUTE,
];

/** A multi-valued attribute as strings, whether stored as one value or several. */
export const stringsOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).map(String);

/** The instance attributes for a set of `<sourceId>:<key>` values: those and their bare keys. */
export const keyAttributes = (sourceKeys: readonly string[]): DreamedKiAttributes =>
  sourceKeys.length > 0
    ? {
        [SOURCE_KEYS_ATTRIBUTE]: [...new Set(sourceKeys)].sort(),
        [SOURCE_KEY_VALUES_ATTRIBUTE]: [...new Set(sourceKeys.map(keyOfSourceKey))].sort(),
      }
    : {};

/**
 * Which of two instances holding one key a source writes to, so every source picks the same one:
 * a named instance before one titled with the bare key, then the smaller id.
 */
export const preferredHolder = (key: string, a: DreamedKi, b: DreamedKi): DreamedKi => {
  const bare = (ki: DreamedKi) => (ki.title === key ? 1 : 0);
  if (bare(a) !== bare(b)) {
    return bare(a) < bare(b) ? a : b;
  }
  return a.id <= b.id ? a : b;
};

/** The `source.names` of an instance: the names its sources hold, from their `source.<id>.name`. */
export const namesAttribute = (attributes: DreamedKiAttributes): DreamedKiAttributes => {
  const names = [
    ...new Set(
      Object.entries(attributes)
        .filter(([key]) => isSourceNameAttribute(key))
        .flatMap(([, value]) => stringsOf(value))
    ),
  ].sort();
  return names.length > 0 ? { [SOURCE_NAMES_ATTRIBUTE]: names } : {};
};

/** The config attributes a source wrote on an instance, from its `source.<sourceId>.attributes`. */
export const ownedAttributesOf = (ki: DreamedKi | undefined, sourceId: string): string[] =>
  stringsOf(ki?.attributes?.[sourceInstanceAttribute(sourceId, 'attributes')]);

const hasRestrictedPermissions = (ki: DreamedKi): boolean =>
  (ki.permissions?.kibana?.privileges ?? []).length > 0;

/** Whether an item cites anything besides this source: memories, or other sources. */
const citesOthers = (ki: DreamedKi, sourceId: string): boolean =>
  (ki.references ?? []).some(
    ({ uri, relation }) => relation === 'derived_from' && uri !== sourceUri(sourceId)
  );

const isNotFound = (error: unknown): boolean => isResponseError(error) && error.statusCode === 404;

/** The items, not deleted, that cite a source. */
export const findSourceKis = async ({
  esClient,
  dest,
  sourceId,
  abortSignal,
}: {
  esClient: ElasticsearchClient;
  dest: AiIndexDest;
  sourceId: string;
  abortSignal?: AbortSignal;
}): Promise<DreamedKi[]> => {
  const found: DreamedKi[] = [];
  let after: string | undefined;
  do {
    let response;
    try {
      response = await esClient.search<DreamedKi>(
        {
          index: dest.value,
          ignore_unavailable: true,
          size: PAGE_SIZE,
          sort: [{ id: 'asc' }],
          collapse: {
            field: 'id',
            inner_hits: { name: 'latest', size: 1, sort: [{ updated_at: 'desc' }] },
          },
          _source: false,
          ...(after !== undefined && { search_after: [after] }),
          query: { bool: { filter: [{ term: { 'references.uri': sourceUri(sourceId) } }] } },
        },
        { signal: abortSignal }
      );
    } catch (error) {
      if (isNotFound(error)) {
        return found;
      }
      throw error;
    }
    const { hits } = response.hits;
    for (const hit of hits) {
      const latest = hit.inner_hits?.latest?.hits.hits[0]?._source as DreamedKi | undefined;
      // The latest revision may no longer cite the source.
      if (
        latest?.id !== undefined &&
        !isKiDeleted(latest) &&
        (latest.references ?? []).some(({ uri }) => uri === sourceUri(sourceId))
      ) {
        found.push(latest);
      }
    }
    const last = hits.at(-1)?.sort?.[0];
    after = hits.length === PAGE_SIZE && typeof last === 'string' ? last : undefined;
  } while (after !== undefined);
  return found;
};

export interface SourceKiContext {
  esClient: ElasticsearchClient;
  aiIndexId: string;
  dest: AiIndexDest;
  writer: KiWriter;
  /** The space the run is in: items it cannot see there are left alone. */
  spaceId: string;
  abortSignal?: AbortSignal;
}

/** What a source writes on an item. */
export type SourceKiDocument = Pick<DreamedKi, 'type' | 'title'> &
  Partial<Pick<DreamedKi, 'description' | 'content' | 'attributes' | 'references'>>;

export type SourceWriteResult = 'created' | 'updated' | 'unchanged' | 'skipped';

export interface SourceWriteOptions {
  /** Waits for the write to be searchable; off for bulk instance writes, refreshed once after. */
  refresh?: boolean;
  /** Whether the source may write onto the current item; `skipped` when not. */
  accepts?: (current: DreamedKi) => boolean;
}

const activeSource = (revision: KiRevision | undefined): DreamedKi | undefined => {
  const source = revision?.source as DreamedKi | undefined;
  return source && !isKiDeleted(source) ? source : undefined;
};

/** The parts of an item a write compares, to skip writes that would change nothing. */
const comparable = ({ type, title, description, content, attributes, references }: DreamedKi) =>
  JSON.stringify([
    type,
    title,
    description,
    content,
    Object.entries(attributes ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    references ?? [],
  ]);

/**
 * Writes an item a source derives, merging into what is stored: the build sees the current item.
 * Leaves alone an item hidden from the space or with restricted permissions.
 */
export const writeSourceKi = async (
  { esClient, aiIndexId, dest, writer, spaceId, abortSignal }: SourceKiContext,
  kiId: string,
  build: (current: DreamedKi | undefined) => SourceKiDocument,
  { refresh = true, accepts }: SourceWriteOptions = {}
): Promise<SourceWriteResult> =>
  pRetry(
    async () => {
      const revision = await findKiRevision({
        esClient,
        aiIndexId,
        dest,
        kiId,
        includeSource: true,
        abortSignal,
      });
      const current = activeSource(revision);
      if (
        current &&
        (!isVisibleInSpace(current.permissions, spaceId) ||
          hasRestrictedPermissions(current) ||
          (accepts !== undefined && !accepts(current)))
      ) {
        return 'skipped' as const;
      }
      const document: DreamedKi = { ...build(current), id: kiId };
      if (current && comparable(current) === comparable({ ...current, ...document })) {
        return 'unchanged' as const;
      }
      const now = new Date().toISOString();
      await putKiRevision({
        esClient,
        aiIndexId,
        dest,
        kiId,
        document: {
          ...current,
          ...document,
          '@timestamp': now,
          updated_at: now,
          governance: {
            provenance: {
              created_by: current?.governance?.provenance?.created_by ?? writer,
              updated_by: writer,
            },
            lifecycle: { status: 'active' },
          },
        } satisfies StoredKi,
        existing: dest.type === 'data_stream' ? undefined : revision,
        failIfExists: revision === undefined,
        refresh,
        abortSignal,
      });
      return current ? ('updated' as const) : ('created' as const);
    },
    {
      retries: WRITE_CONFLICT_RETRIES,
      onFailedAttempt: (error) => {
        if (!(error instanceof KiConflictError)) {
          throw error;
        }
      },
    }
  );

/** The tag ending the `question_type` of an access pattern a source wrote. */
export const sourceTag = (sourceId: string): string => `[source ${sourceId}]`;

/**
 * An item without what a source wrote on it: its attributes, access patterns and reference, and on
 * an instance its key, its `source.<sourceId>.*` attributes and the config attributes it filled.
 */
export const withoutSource = (ki: DreamedKi, sourceId: string): DreamedKi => {
  const patterns = accessPatternsOf(ki).filter(
    ({ question_type: label }) => !label.endsWith(sourceTag(sourceId))
  );
  const owned = new Set(ownedAttributesOf(ki, sourceId));
  const otherKeys = stringsOf(ki.attributes?.[SOURCE_KEYS_ATTRIBUTE]).filter(
    (value) => !value.startsWith(`${sourceId}:`)
  );
  const references = (ki.references ?? []).filter(({ uri }) => uri !== sourceUri(sourceId));
  const sourcesLeft = references.some(({ uri }) => uri.startsWith(SOURCE_URI_PREFIX));
  const attributes: DreamedKiAttributes = Object.fromEntries(
    Object.entries(withoutAccessPatternAttributes(ki.attributes)).filter(
      ([key]) =>
        !SOURCE_OWNED_ATTRIBUTES.includes(key) &&
        !isInstanceAttributeOf(key, sourceId) &&
        !owned.has(key) &&
        key !== SOURCE_KEYS_ATTRIBUTE &&
        key !== SOURCE_KEY_VALUES_ATTRIBUTE &&
        key !== SOURCE_NAMES_ATTRIBUTE
    )
  );
  const binding = ki.attributes?.[SOURCE_BINDING_ATTRIBUTE];
  const content = renderContent(baseContent(ki.content), patterns);
  return {
    ...ki,
    ...(content !== undefined && { content }),
    attributes: {
      ...attributes,
      ...keyAttributes(otherKeys),
      ...namesAttribute(attributes),
      ...(sourcesLeft && binding !== undefined && { [SOURCE_BINDING_ATTRIBUTE]: binding }),
      ...accessPatternAttributes(patterns),
    },
    references,
  };
};

export interface RemoveSourceKisResult {
  deleted: number;
  updated: number;
  skipped: Array<{ item: string; reason: string }>;
}

/**
 * Removes what a source wrote, except the items in `keep`: deletes an item only the source
 * cites, and takes the source's parts off an item that also cites memories or other sources.
 */
export const removeSourceKis = async (
  context: SourceKiContext & { sourceId: string; keep?: ReadonlySet<string> },
  kis?: readonly DreamedKi[]
): Promise<RemoveSourceKisResult> => {
  const { esClient, aiIndexId, dest, writer, spaceId, sourceId, keep, abortSignal } = context;
  const result: RemoveSourceKisResult = { deleted: 0, updated: 0, skipped: [] };
  const cited = kis ?? (await findSourceKis({ esClient, dest, sourceId, abortSignal }));
  const removeOne = async (ki: DreamedKi) => {
    if (keep?.has(ki.id)) {
      return;
    }
    if (!isVisibleInSpace(ki.permissions, spaceId) || hasRestrictedPermissions(ki)) {
      result.skipped.push({ item: ki.id, reason: 'it has restricted permissions' });
      return;
    }
    if (citesOthers(ki, sourceId)) {
      const written = await writeSourceKi(
        context,
        ki.id,
        (current) => withoutSource(current ?? ki, sourceId),
        { refresh: false }
      );
      if (written === 'updated') {
        result.updated += 1;
      }
      return;
    }
    try {
      // Deleting an entity also deletes the relationships linking it, which this removal may be
      // deleting at the same time: on a conflict, read it again (a deleted item is left alone).
      await pRetry(
        () =>
          softDeleteKi(esClient, {
            aiIndexId,
            dest,
            kiId: ki.id,
            writer,
            deleteLinkedRelationships: true,
            refresh: false,
            abortSignal,
          }),
        {
          retries: WRITE_CONFLICT_RETRIES,
          // Long enough for a refresh to make the conflicting write visible.
          minTimeout: 500,
          onFailedAttempt: (error) => {
            if (!(error instanceof KiConflictError)) {
              throw error;
            }
          },
        }
      );
      result.deleted += 1;
    } catch (error) {
      if (!(error instanceof KiNotFoundError)) {
        throw error;
      }
    }
  };

  // Each removal waits for no refresh. Relationships go first, then a refresh, then the items they
  // link: deleting an item deletes the relationships linking it, which would otherwise race the
  // removal of those same relationships (reads go through search, which is not real-time).
  const isRelationship = ({ type }: DreamedKi) => type === RELATIONSHIP_KI_TYPE;
  const relationshipsFirst = [
    cited.filter(isRelationship),
    cited.filter((ki) => !isRelationship(ki)),
  ];
  for (const [index, batch] of relationshipsFirst.entries()) {
    if (index > 0 && batch.length > 0 && result.deleted + result.updated > 0) {
      await refreshDest(esClient, dest, abortSignal);
    }
    await pMap(batch, removeOne, { concurrency: SOURCE_WRITE_CONCURRENCY });
  }
  if (result.deleted + result.updated > 0) {
    await refreshDest(esClient, dest, abortSignal);
  }
  return result;
};
