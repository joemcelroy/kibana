/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import { isResponseError } from '@kbn/es-errors';
import pRetry from 'p-retry';
import type { AiIndexDest } from '../../common/http_api/ai_indices';
import { MAX_DREAMING_ACCESS_PATTERNS } from '../../common/dreaming';
import {
  isAttributeOfSource,
  isSourceTypeItem,
  sourceIdFromUri,
  sourceUri,
} from '../../common/source_dreaming';
import type { AccessPattern } from '../../common/step_types/apply_dream_changes';
import { KiConflictError } from '../ai_indices/errors';
import {
  findKiRevision,
  isKiDeleted,
  putKiRevision,
  type KiRevision,
  type KiWriter,
  type StoredKi,
} from '../ai_indices/ki_revision';
import {
  accessPatternAttributes,
  accessPatternsOf,
  baseContent,
  renderContent,
  withoutAccessPatternAttributes,
} from '../dreaming/access_patterns';
import { addReferences } from '../dreaming/apply';
import type { DreamedKi, DreamedKiAttributes, DreamedKiReference } from '../dreaming/dreamed_ki';
import { typeItemId } from '../dreaming/ids';
import { isVisibleInSpace } from '../dreaming/permissions';

const PAGE_SIZE = 500;
const WRITE_CONFLICT_RETRIES = 5;

/** The id of the item that describes an entity type, shared by every source that binds it. */
export const sourceTypeItemId = (type: string): string => typeItemId(type);

const hasRestrictedPermissions = (ki: DreamedKi): boolean =>
  (ki.permissions?.kibana?.privileges ?? []).length > 0;

const isNotFound = (error: unknown): boolean => isResponseError(error) && error.statusCode === 404;

/** The tag that ties an access pattern to the source it queries. */
export const sourceTag = (sourceId: string): string => `[source ${sourceId}]`;

const SOURCE_TAG_PATTERN = /\[source ([^\]]+)\]$/;

/** The source an access pattern queries, from the tag at the end of its `question_type`. */
export const patternSourceOf = ({ question_type: label }: AccessPattern): string | undefined =>
  label.match(SOURCE_TAG_PATTERN)?.[1];

/** The sources an item cites, in the order they first wrote to it. */
export const sourcesOf = (ki: DreamedKi | undefined): string[] =>
  (ki?.references ?? []).flatMap(({ uri, relation }) => {
    const sourceId = relation === 'derived_from' ? sourceIdFromUri(uri) : undefined;
    return sourceId !== undefined ? [sourceId] : [];
  });

const SECTION_PREFIX = '### Source ';

/** Content without access patterns, split into the shared intro and one section per source. */
const parseContent = (
  content: string | undefined
): { intro?: string; sections: Map<string, string> } => {
  const sections = new Map<string, string>();
  let intro: string | undefined;
  for (const part of (baseContent(content) ?? '').split(/\n\n(?=### Source )/)) {
    if (part.startsWith(SECTION_PREFIX)) {
      const [heading = '', ...body] = part.split('\n');
      sections.set(heading.slice(SECTION_PREFIX.length).trim(), body.join('\n'));
    } else if (part.length > 0) {
      intro = part;
    }
  }
  return { intro, sections };
};

const renderSections = (
  intro: string | undefined,
  order: readonly string[],
  sections: ReadonlyMap<string, string>,
  patterns: readonly AccessPattern[]
): string | undefined =>
  renderContent(
    [
      ...(intro ? [intro] : []),
      ...order.flatMap((sourceId) => {
        const body = sections.get(sourceId);
        return body !== undefined ? [`${SECTION_PREFIX}${sourceId}\n${body}`] : [];
      }),
    ].join('\n\n') || undefined,
    patterns
  );

/**
 * Shares the access-pattern slots of an item among its sources: each source's first pattern (its
 * key lookup) first, in source order, then the rest in source order. Returns the kept patterns,
 * grouped by source in source order, so each source's first kept pattern stays its first.
 */
export const allocatePatterns = (
  order: readonly string[],
  bySource: ReadonlyMap<string, readonly AccessPattern[]>
): AccessPattern[] => {
  const kept = new Map<string, AccessPattern[]>();
  let free = MAX_DREAMING_ACCESS_PATTERNS;
  for (const sourceId of order) {
    const [first] = bySource.get(sourceId) ?? [];
    if (first && free > 0) {
      kept.set(sourceId, [first]);
      free -= 1;
    }
  }
  for (const sourceId of order) {
    for (const pattern of (bySource.get(sourceId) ?? []).slice(1)) {
      if (free > 0 && kept.has(sourceId)) {
        kept.get(sourceId)?.push(pattern);
        free -= 1;
      }
    }
  }
  return order.flatMap((sourceId) => kept.get(sourceId) ?? []);
};

/** What a shared item carries whichever source writes it. */
export interface SharedItemParts {
  type: string;
  /** Set only when the item is created. */
  title: string;
  description: string;
  /** The content before the source sections. */
  intro: string;
  attributes: DreamedKiAttributes;
  references: DreamedKiReference[];
}

/** What one source contributes to a shared item. */
export interface SourceParts {
  /** Attributes under `source.<sourceId>.`. */
  attributes: DreamedKiAttributes;
  /** The body of the source's content section. */
  section: string;
  /** Tagged with the source; the first is its key lookup. */
  patterns: readonly AccessPattern[];
}

/** What a source writes on an item. */
export type SourceKiDocument = Pick<DreamedKi, 'type' | 'title'> &
  Partial<Pick<DreamedKi, 'description' | 'content' | 'attributes' | 'references'>>;

/**
 * An item with one source's parts replaced by `parts`, or taken off without them, leaving every
 * other source's parts and anything else on the item as they are.
 */
export const withSourceParts = (
  current: DreamedKi | undefined,
  sourceId: string,
  shared: SharedItemParts | undefined,
  parts: SourceParts | undefined
): { document: SourceKiDocument; patterns: AccessPattern[] } => {
  const others = sourcesOf(current).filter((id) => id !== sourceId);
  const position = sourcesOf(current).indexOf(sourceId);
  const order =
    parts === undefined
      ? others
      : position === -1
      ? [...others, sourceId]
      : [...others.slice(0, position), sourceId, ...others.slice(position)];

  const bySource = new Map<string, AccessPattern[]>();
  for (const pattern of accessPatternsOf(current)) {
    const patternSource = patternSourceOf(pattern);
    if (patternSource !== undefined && patternSource !== sourceId) {
      bySource.set(patternSource, [...(bySource.get(patternSource) ?? []), pattern]);
    }
  }
  if (parts) {
    bySource.set(sourceId, [...parts.patterns]);
  }
  const patterns = allocatePatterns(order, bySource);

  const parsed = parseContent(current?.content);
  const sections = new Map(parsed.sections);
  sections.delete(sourceId);
  if (parts) {
    sections.set(sourceId, parts.section);
  }

  const kept = Object.fromEntries(
    Object.entries(withoutAccessPatternAttributes(current?.attributes)).filter(
      ([key]) => !isAttributeOfSource(key, sourceId)
    )
  );
  // A source keeps its reference, and so its place in the source order, while it contributes.
  const references = parts
    ? current?.references ?? []
    : (current?.references ?? []).filter(({ uri }) => uri !== sourceUri(sourceId));

  return {
    patterns,
    document: {
      type: shared?.type ?? current?.type ?? '',
      title: current?.title ?? shared?.title ?? '',
      description: shared?.description ?? current?.description,
      content: renderSections(shared?.intro ?? parsed.intro, order, sections, patterns),
      attributes: {
        ...kept,
        ...shared?.attributes,
        ...parts?.attributes,
        ...accessPatternAttributes(patterns),
      },
      references: parts
        ? addReferences(references, [
            ...(shared?.references ?? []),
            { uri: sourceUri(sourceId), relation: 'derived_from' },
          ])
        : references,
    },
  };
};

/** An item without what a source wrote on it. */
export const withoutSource = (ki: DreamedKi, sourceId: string): SourceKiDocument =>
  withSourceParts(ki, sourceId, undefined, undefined).document;

/** Whether an item still cites anything: a source, a memory or another item it derives from. */
const citesAnything = ({ references }: SourceKiDocument): boolean =>
  (references ?? []).some(({ relation }) => relation === 'derived_from');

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

/**
 * - `restricted`: the item has restricted permissions, or is hidden from the space.
 * - `not_type_item`: the id is held by an item that does not describe a type, such as an
 *   entity memory dreaming wrote before type-level ids were reserved.
 */
export type SourceWriteResult =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'deleted'
  | 'restricted'
  | 'not_type_item';

const activeSource = (revision: KiRevision | undefined): DreamedKi | undefined => {
  const source = revision?.source as DreamedKi | undefined;
  return source && !isKiDeleted(source) ? source : undefined;
};

/** The parts of an item a write compares, to skip writes that would change nothing. */
const comparable = ({ type, title, description, content, attributes, references }: DreamedKi) =>
  JSON.stringify([type, title, description, content, attributes ?? {}, references ?? []]);

/**
 * Read-modify-writes a type-level item: `build` sees the current item and returns the item to
 * store, or `null` to delete it. Sources of one AI index can write one item at the same time, so
 * the write is conditional on the revision `build` saw (`if_seq_no`/`if_primary_term`, or
 * `op_type: create` for a new item), and a conflict reads the item again and builds again.
 * Leaves alone an item hidden from the space, with restricted permissions, or not a type item.
 */
export const writeSourceKi = async (
  { esClient, aiIndexId, dest, writer, spaceId, abortSignal }: SourceKiContext,
  kiId: string,
  build: (current: DreamedKi | undefined) => SourceKiDocument | null
): Promise<SourceWriteResult> =>
  pRetry(
    async (): Promise<SourceWriteResult> => {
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
        (!isVisibleInSpace(current.permissions, spaceId) || hasRestrictedPermissions(current))
      ) {
        return 'restricted';
      }
      if (current && !isSourceTypeItem(current)) {
        return 'not_type_item';
      }
      const built = build(current);
      if (built === null && !current) {
        return 'unchanged';
      }
      const document: DreamedKi | undefined = built ? { ...built, id: kiId } : undefined;
      if (current && document && comparable(current) === comparable({ ...current, ...document })) {
        return 'unchanged';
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
          id: kiId,
          '@timestamp': now,
          updated_at: now,
          governance: {
            provenance: {
              created_by: current?.governance?.provenance?.created_by ?? writer,
              updated_by: writer,
            },
            lifecycle: { status: document ? 'active' : 'deleted' },
          },
        } satisfies StoredKi,
        existing: dest.type === 'data_stream' ? undefined : revision,
        failIfExists: revision === undefined,
        refresh: true,
        abortSignal,
      });
      return !document ? 'deleted' : current ? 'updated' : 'created';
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

export interface RemoveSourceKisResult {
  deleted: number;
  updated: number;
  skipped: Array<{ item: string; reason: string }>;
}

export const skipReason = (result: 'restricted' | 'not_type_item'): string =>
  result === 'restricted'
    ? 'it has restricted permissions'
    : 'its id is held by an item that does not describe a type';

/**
 * Takes a source's parts off the items it contributes to, except the items in `keep`, and
 * deletes an item no source, memory or other item is left on.
 */
export const removeSourceKis = async (
  context: SourceKiContext & { sourceId: string; keep?: ReadonlySet<string> },
  kis?: readonly DreamedKi[]
): Promise<RemoveSourceKisResult> => {
  const { esClient, dest, sourceId, keep, abortSignal } = context;
  const result: RemoveSourceKisResult = { deleted: 0, updated: 0, skipped: [] };
  const cited = kis ?? (await findSourceKis({ esClient, dest, sourceId, abortSignal }));
  for (const ki of cited) {
    if (keep?.has(ki.id)) {
      continue;
    }
    const written = await writeSourceKi(context, ki.id, (current) => {
      if (!current) {
        return null;
      }
      const stripped = withoutSource(current, sourceId);
      return citesAnything(stripped) ? stripped : null;
    });
    if (written === 'deleted' || written === 'updated') {
      result[written] += 1;
    } else if (written === 'restricted' || written === 'not_type_item') {
      result.skipped.push({ item: ki.id, reason: skipReason(written) });
    }
  }
  return result;
};
