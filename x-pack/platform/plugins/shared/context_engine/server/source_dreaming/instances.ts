/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FieldValue } from '@elastic/elasticsearch/lib/api/types';
import pMap from 'p-map';
import {
  ENTITY_TYPE_PREFIX,
  MAX_DREAMING_ACCESS_PATTERNS,
  RELATIONSHIP_KEY_ATTRIBUTE,
  RELATIONSHIP_KI_TYPE,
  RELATIONSHIP_RELATION_ATTRIBUTE,
} from '../../common/dreaming';
import {
  isSourceTypeItem,
  MAX_SOURCE_INSTANCE_KEYS,
  MAX_SOURCE_LISTED_VALUES,
  MAX_SOURCE_RELATIONSHIP_INSTANCES,
  SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE,
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_FROM_FIELD_ATTRIBUTE,
  SOURCE_FROM_TYPE_ATTRIBUTE,
  SOURCE_INSTANCE_BINDING,
  SOURCE_KEY_FIELD_ATTRIBUTE,
  SOURCE_KEY_VALUES_ATTRIBUTE,
  SOURCE_KEYS_ATTRIBUTE,
  SOURCE_NAMES_ATTRIBUTE,
  SOURCE_NAME_FIELD_ATTRIBUTE,
  SOURCE_TO_FIELD_ATTRIBUTE,
  SOURCE_TO_TYPE_ATTRIBUTE,
  sourceInstanceAttribute,
  sourceKey,
  sourceUri,
} from '../../common/source_dreaming';
import type { AccessPattern } from '../../common/step_types/apply_dream_changes';
import { isKiDeleted } from '../ai_indices/ki_revision';
import {
  accessPatternAttributes,
  accessPatternsOf,
  baseContent,
  renderContent,
  withoutAccessPatternAttributes,
} from '../dreaming/access_patterns';
import { addReferences } from '../dreaming/apply';
import type { DreamedKi, DreamedKiAttributes } from '../dreaming/dreamed_ki';
import { entityId, kiUri, relationshipId, relationshipKey, shortHash } from '../dreaming/ids';
import { appendCommands, questionType } from './bindings';
import {
  findSourceKis,
  keyAttributes,
  namesAttribute,
  ownedAttributesOf,
  preferredHolder,
  removeSourceKis,
  SOURCE_WRITE_CONCURRENCY,
  sourceTag,
  stringsOf,
  writeSourceKi,
  type SourceKiContext,
  type SourceKiDocument,
  type SourceWriteResult,
} from './kis';
import { escapeColumn, esqlLiteral, SOURCE_QUERY_TIMEOUT_MS } from './profile';

const KEY_LOOKUP_CHUNK = 500;

/** An entity type a source binds, as its type-level item records it. */
export interface InstanceEntityBinding {
  type: string;
  keyField: string;
  nameField?: string;
  attributeFields: Array<{ attribute: string; field: string }>;
}

/** A relationship type a source binds, as its type-level item records it. */
export interface InstanceRelationshipBinding {
  type: string;
  from: string;
  to: string;
  fromField: string;
  toField: string;
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** The bindings a source's type-level items record, read back on every run. */
export const bindingsOf = (
  typeItems: readonly DreamedKi[]
): { entities: InstanceEntityBinding[]; relationships: InstanceRelationshipBinding[] } => {
  const entities: InstanceEntityBinding[] = [];
  const relationships: InstanceRelationshipBinding[] = [];
  for (const { type, attributes = {} } of typeItems) {
    if (type.startsWith(ENTITY_TYPE_PREFIX)) {
      const keyField = asString(attributes[SOURCE_KEY_FIELD_ATTRIBUTE]);
      if (keyField) {
        entities.push({
          type: type.slice(ENTITY_TYPE_PREFIX.length),
          keyField,
          nameField: asString(attributes[SOURCE_NAME_FIELD_ATTRIBUTE]),
          attributeFields: stringsOf(attributes[SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE]).flatMap(
            (pair) => {
              const index = pair.indexOf('=');
              return index > 0
                ? [{ attribute: pair.slice(0, index), field: pair.slice(index + 1) }]
                : [];
            }
          ),
        });
      }
    } else if (type === RELATIONSHIP_KI_TYPE) {
      const relation = asString(attributes[RELATIONSHIP_RELATION_ATTRIBUTE]);
      const from = asString(attributes[SOURCE_FROM_TYPE_ATTRIBUTE]);
      const to = asString(attributes[SOURCE_TO_TYPE_ATTRIBUTE]);
      const fromField = asString(attributes[SOURCE_FROM_FIELD_ATTRIBUTE]);
      const toField = asString(attributes[SOURCE_TO_FIELD_ATTRIBUTE]);
      if (relation && from && to && fromField && toField) {
        relationships.push({ type: relation, from, to, fromField, toField });
      }
    }
  }
  return { entities, relationships };
};

type Scalar = string | number | boolean;

const scalarOf = (value: FieldValue | FieldValue[] | undefined): Scalar | undefined => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' || typeof first === 'number' || typeof first === 'boolean'
    ? first
    : undefined;
};

interface EsqlResponse {
  columns: Array<{ name: string }>;
  values: FieldValue[][];
}

/** One row per distinct key, with the name and attribute fields' values. */
export interface InstanceRow {
  key: string;
  keyValue: Scalar;
  name?: string;
  attributes: Record<string, string>;
}

/**
 * The instances of a bound entity type: one row per distinct key, or `undefined` when the type has
 * more distinct keys than {@link MAX_SOURCE_INSTANCE_KEYS}.
 */
export const readInstances = async (
  context: SourceKiContext,
  sourceQuery: string,
  binding: InstanceEntityBinding
): Promise<InstanceRow[] | undefined> => {
  const fields = [
    ...(binding.nameField ? [{ name: '__name', field: binding.nameField }] : []),
    ...binding.attributeFields.map(({ field }, index) => ({ name: `__a${index}`, field })),
  ];
  const key = escapeColumn(binding.keyField);
  const query = appendCommands(sourceQuery, [
    `WHERE ${key} IS NOT NULL`,
    `STATS ${
      fields.length > 0
        ? `${fields
            .map(({ name, field }) => `\`${name}\` = VALUES(${escapeColumn(field)})`)
            .join(', ')} `
        : ''
    }BY ${key}`,
    `LIMIT ${MAX_SOURCE_INSTANCE_KEYS + 1}`,
  ]);
  const response = (await context.esClient.esql.query(
    { query },
    { signal: context.abortSignal, requestTimeout: SOURCE_QUERY_TIMEOUT_MS }
  )) as unknown as EsqlResponse;
  if (response.values.length > MAX_SOURCE_INSTANCE_KEYS) {
    return undefined;
  }
  const indexOf = new Map(response.columns.map(({ name }, index) => [name, index]));
  const keyIndex = indexOf.get(binding.keyField);
  return response.values.flatMap((row): InstanceRow[] => {
    const keyValue = keyIndex === undefined ? undefined : scalarOf(row[keyIndex]);
    if (keyValue === undefined) {
      return [];
    }
    const valueOf = (name: string) => {
      const index = indexOf.get(name);
      const value = index === undefined ? undefined : scalarOf(row[index]);
      return value === undefined ? undefined : String(value);
    };
    const attributes: Record<string, string> = {};
    binding.attributeFields.forEach(({ attribute }, index) => {
      const value = valueOf(`__a${index}`);
      if (value !== undefined) {
        attributes[attribute] = value;
      }
    });
    const name = valueOf('__name');
    return [
      {
        key: String(keyValue),
        keyValue,
        ...(name !== undefined && name.length > 0 && { name }),
        attributes,
      },
    ];
  });
};

/** An instance's title: `<name> (<key>)`, or the key alone without a name or when they are equal. */
export const instanceTitle = ({ key, name }: Pick<InstanceRow, 'key' | 'name'>): string =>
  name === undefined || name === key ? key : `${name} (${key})`;

/** The latest revisions of the instances of an entity type holding any of the given keys. */
export const findByKeyValues = async (
  context: SourceKiContext,
  type: string,
  keys: readonly string[]
): Promise<Map<string, DreamedKi>> => {
  const byKey = new Map<string, DreamedKi>();
  for (let start = 0; start < keys.length; start += KEY_LOOKUP_CHUNK) {
    const chunk = keys.slice(start, start + KEY_LOOKUP_CHUNK);
    let response;
    try {
      response = await context.esClient.search<DreamedKi>(
        {
          index: context.dest.value,
          ignore_unavailable: true,
          size: chunk.length * 2,
          collapse: {
            field: 'id',
            inner_hits: { name: 'latest', size: 1, sort: [{ updated_at: 'desc' }] },
          },
          _source: false,
          query: {
            bool: {
              filter: [
                { term: { type: `${ENTITY_TYPE_PREFIX}${type}` } },
                { terms: { [`attributes.${SOURCE_KEY_VALUES_ATTRIBUTE}`]: chunk } },
              ],
            },
          },
        },
        { signal: context.abortSignal }
      );
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        return byKey;
      }
      throw error;
    }
    for (const hit of response.hits.hits) {
      const latest = hit.inner_hits?.latest?.hits.hits[0]?._source as DreamedKi | undefined;
      if (!latest?.id || isKiDeleted(latest) || isSourceTypeItem(latest)) {
        continue;
      }
      for (const key of stringsOf(latest.attributes?.[SOURCE_KEY_VALUES_ATTRIBUTE])) {
        if (chunk.includes(key)) {
          const held = byKey.get(key);
          byKey.set(key, held ? preferredHolder(key, held, latest) : latest);
        }
      }
    }
  }
  return byKey;
};

/** The one access pattern a source writes on an instance: its row, by key. */
export const instancePattern = (
  sourceQuery: string,
  sourceId: string,
  binding: InstanceEntityBinding,
  row: InstanceRow
): AccessPattern => {
  const query = appendCommands(sourceQuery, [
    `WHERE ${escapeColumn(binding.keyField)} == ${esqlLiteral(row.keyValue)}`,
    'LIMIT 10',
  ]);
  return {
    question_type: questionType(`${binding.type} ${row.key}`, sourceId),
    esql_template: query,
    esql_example: query,
    returns: `The rows of ${binding.type} ${row.key}.`,
  };
};

export interface InstanceMerge {
  document: SourceKiDocument;
  /** Config attributes another source or a memory already holds with another value. */
  conflicts: number;
  /** Whether the item had no access-pattern slot left for this source. */
  noSlot: boolean;
}

/**
 * An instance with one source's parts written onto what is stored: its key, its config attributes
 * (where no other source or memory holds the attribute with another value), its access pattern
 * (when a slot is free) and its reference. Everything else stays as it is, and the title is set
 * only when the instance is created.
 */
/** One source's row of an entity, and how to write it. */
export interface InstanceWrite {
  sourceId: string;
  /** Where the source holds it, for the content of a new instance. */
  sourceIndex: string;
  binding: Pick<InstanceEntityBinding, 'type'>;
  row: InstanceRow;
  /** The access pattern that reads it; a source without ES|QL has none. */
  pattern?: AccessPattern;
  /** The title of a new instance; `<name> (<key>)` by default. */
  title?: string;
  /** The content of a new instance; a line naming the source by default. */
  base?: string;
}

export const mergeInstance = (
  current: DreamedKi | undefined,
  { sourceId, sourceIndex, binding, row, pattern, title: newTitle, base: newBase }: InstanceWrite
): InstanceMerge => {
  const stored = withoutAccessPatternAttributes(current?.attributes);
  const previouslyOwned = new Set(ownedAttributesOf(current, sourceId));
  const ownedByOthers = new Set(
    Object.keys(stored)
      .filter(
        (key) => /^source\.[^.]+\.attributes$/.test(key) && !key.startsWith(`source.${sourceId}.`)
      )
      .flatMap((key) => stringsOf(stored[key]))
  );

  const attributes: DreamedKiAttributes = Object.fromEntries(
    Object.entries(stored).filter(
      ([key]) =>
        !key.startsWith(`source.${sourceId}.`) &&
        key !== SOURCE_NAMES_ATTRIBUTE &&
        !(previouslyOwned.has(key) && !ownedByOthers.has(key))
    )
  );
  let conflicts = 0;
  const owned: string[] = [];
  for (const [attribute, value] of Object.entries(row.attributes)) {
    const held = attributes[attribute];
    if (held !== undefined && String(held) !== value) {
      conflicts += 1;
      continue;
    }
    attributes[attribute] = value;
    if (!ownedByOthers.has(attribute)) {
      owned.push(attribute);
    }
  }

  const otherKeys = stringsOf(stored[SOURCE_KEYS_ATTRIBUTE]).filter(
    (value) => !value.startsWith(`${sourceId}:`)
  );
  const storedPatterns = accessPatternsOf(current);
  const isOwn = ({ question_type: label }: AccessPattern) => label.endsWith(sourceTag(sourceId));
  const otherPatterns = storedPatterns.filter((existing) => !isOwn(existing));
  const ownIndex = storedPatterns.findIndex(isOwn);
  const noSlot = pattern !== undefined && otherPatterns.length >= MAX_DREAMING_ACCESS_PATTERNS;
  // The source's pattern keeps its place, so sources writing one instance in turn do not reorder
  // its patterns (and rewrite it) on every run.
  const patterns =
    !pattern || noSlot
      ? otherPatterns
      : ownIndex === -1
      ? [...otherPatterns, pattern]
      : [...otherPatterns.slice(0, ownIndex), pattern, ...otherPatterns.slice(ownIndex)];

  // A title that is only the key carries no identity: a source that knows the name sets it.
  const title =
    current?.title !== undefined && (current.title !== row.key || row.name === undefined)
      ? current.title
      : newTitle ?? instanceTitle(row);
  const base =
    baseContent(current?.content) ??
    newBase ??
    [
      `${title}: a ${binding.type.replace(/_/g, ' ')} held in ${sourceIndex}.`,
      ...Object.entries(row.attributes).map(([attribute, value]) => `- ${attribute}: ${value}`),
    ].join('\n');

  return {
    conflicts,
    noSlot,
    document: {
      type: `${ENTITY_TYPE_PREFIX}${binding.type}`,
      title,
      ...(current?.description !== undefined && { description: current.description }),
      content: renderContent(base, patterns),
      attributes: {
        ...attributes,
        ...keyAttributes([...otherKeys, sourceKey(sourceId, row.key)]),
        [sourceInstanceAttribute(sourceId, 'key')]: row.key,
        ...(row.name !== undefined && { [sourceInstanceAttribute(sourceId, 'name')]: row.name }),
        ...namesAttribute({
          ...attributes,
          ...(row.name !== undefined && { [sourceInstanceAttribute(sourceId, 'name')]: row.name }),
        }),
        ...(owned.length > 0 && { [sourceInstanceAttribute(sourceId, 'attributes')]: owned }),
        [SOURCE_BINDING_ATTRIBUTE]: SOURCE_INSTANCE_BINDING,
        ...accessPatternAttributes(patterns),
      },
      references: addReferences(current?.references, [
        { uri: sourceUri(sourceId), relation: 'derived_from' },
      ]),
    },
  };
};

/**
 * Writes one source's row of an entity onto its instance: the instance that already holds the key
 * (`matched`), else the one memory dreaming gives that name, else, when that one holds another key
 * of this source, one named after the name and the key.
 */
export const upsertInstance = async (
  context: SourceKiContext,
  write: InstanceWrite,
  matched: DreamedKi | undefined,
  /** Instance ids this run gave keys of this source, so a second key of a name gets its own. */
  takenNames: Map<string, string>
): Promise<{ id: string; status: SourceWriteResult; outcome?: InstanceMerge }> => {
  const { sourceId, binding, row } = write;
  const name = row.name ?? row.key;
  const byName = entityId(binding.type, name);
  const byNameAndKey = entityId(binding.type, `${name} ${row.key}`);
  let id = matched?.id ?? byName;
  if (!matched && takenNames.has(id) && takenNames.get(id) !== row.key) {
    id = byNameAndKey;
  }
  let outcome: InstanceMerge | undefined;
  const build = (current: DreamedKi | undefined) => {
    outcome = mergeInstance(current, write);
    return outcome.document;
  };
  let status = await writeSourceKi(context, id, build, {
    refresh: false,
    accepts: (current) =>
      !isSourceTypeItem(current) &&
      !stringsOf(current.attributes?.[SOURCE_KEYS_ATTRIBUTE]).some(
        (value) => value.startsWith(`${sourceId}:`) && value !== sourceKey(sourceId, row.key)
      ),
  });
  if (status === 'skipped' && !matched && id === byName) {
    id = byNameAndKey;
    status = await writeSourceKi(context, id, build, {
      refresh: false,
      accepts: (current) => !isSourceTypeItem(current),
    });
  }
  if (status !== 'skipped') {
    takenNames.set(id, row.key);
  }
  return { id, status, outcome };
};

/** Writes a relationship between two instances, merging into memory dreaming's of the same key. */
export const writeRelationshipInstance = async (
  context: SourceKiContext,
  sourceId: string,
  binding: Pick<InstanceRelationshipBinding, 'type' | 'from' | 'to'>,
  fromId: string,
  toId: string
): Promise<{ id: string; status: SourceWriteResult }> => {
  const key = relationshipKey(fromId, binding.type, toId);
  const id = relationshipId(key);
  const status = await writeSourceKi(
    context,
    id,
    (current) => ({
      type: RELATIONSHIP_KI_TYPE,
      title: current?.title ?? `${binding.from} ${binding.type.replace(/_/g, ' ')} ${binding.to}`,
      ...(current?.description !== undefined && { description: current.description }),
      ...(current?.content !== undefined && { content: current.content }),
      attributes: {
        ...current?.attributes,
        [RELATIONSHIP_RELATION_ATTRIBUTE]: binding.type,
        [RELATIONSHIP_KEY_ATTRIBUTE]: key,
        [SOURCE_BINDING_ATTRIBUTE]: SOURCE_INSTANCE_BINDING,
      },
      references: addReferences(current?.references, [
        { uri: kiUri(fromId), relation: 'relates_to', description: 'from' },
        { uri: kiUri(toId), relation: 'relates_to', description: 'to' },
        { uri: sourceUri(sourceId), relation: 'derived_from' },
      ]),
    }),
    { refresh: false, accepts: (current) => !isSourceTypeItem(current) }
  );
  return { id, status };
};

export interface MaterializeParams {
  sourceId: string;
  sourceQuery: string;
  sourceIndex: string;
}

export interface MaterializeResult {
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  relationships: number;
  conflicts: number;
  without_access_patterns: number;
  skipped: Array<{ item: string; reason: string }>;
  /**
   * A hash of the values of the bound attribute fields with few distinct values. When it changes
   * between runs, a bound attribute gained or lost a value, and the source binds again.
   */
  bound_values_hash: string;
}

/**
 * Writes an instance item per key of each entity type a source binds, and a relationship item per
 * pair of instances its bound relationship types join, then takes this source off the instances it
 * no longer holds. Instance ids are about the entity (`entityId(type, name)`, the id memory
 * dreaming gives it), and an instance a source or a memory already holds the key of is reused, so
 * sources and memories land on one item. No model call.
 */
export const materializeSourceEntities = async (
  context: SourceKiContext,
  { sourceId, sourceQuery, sourceIndex }: MaterializeParams
): Promise<MaterializeResult> => {
  const result: MaterializeResult = {
    created: 0,
    updated: 0,
    unchanged: 0,
    deleted: 0,
    relationships: 0,
    conflicts: 0,
    without_access_patterns: 0,
    skipped: [],
    bound_values_hash: '',
  };
  const cited = await findSourceKis({
    esClient: context.esClient,
    dest: context.dest,
    sourceId,
    abortSignal: context.abortSignal,
  });
  const { entities, relationships } = bindingsOf(cited.filter(isSourceTypeItem));

  const written = new Set<string>();
  const idsByKey = new Map<string, Map<string, string>>();
  const boundValues: string[] = [];

  for (const binding of entities) {
    const rows = await readInstances(context, sourceQuery, binding);
    if (!rows) {
      result.skipped.push({
        item: `entity ${binding.type}`,
        reason: `more than ${MAX_SOURCE_INSTANCE_KEYS} distinct keys: no instance items`,
      });
      continue;
    }
    binding.attributeFields.forEach(({ attribute, field }) => {
      const values = [...new Set(rows.flatMap(({ attributes }) => attributes[attribute] ?? []))];
      boundValues.push(
        `${binding.type}.${attribute}=${field}:${
          values.length > MAX_SOURCE_LISTED_VALUES ? '*' : values.sort().join('\u0001')
        }`
      );
    });

    const byKey = await findByKeyValues(
      context,
      binding.type,
      rows.map(({ key }) => key)
    );
    const ids = new Map<string, string>();
    const takenNames = new Map<string, string>();
    // Rows that share a name run in order (a second key of a name gets its own item); the rest
    // run in parallel.
    const byName = new Map<string, InstanceRow[]>();
    for (const row of rows) {
      const name = entityId(binding.type, row.name ?? row.key);
      byName.set(name, [...(byName.get(name) ?? []), row]);
    }
    await pMap(
      [...byName.values()],
      async (group) => {
        for (const row of group) {
          const { id, status, outcome } = await upsertInstance(
            context,
            {
              sourceId,
              sourceIndex,
              binding,
              row,
              pattern: instancePattern(sourceQuery, sourceId, binding, row),
            },
            byKey.get(row.key),
            takenNames
          );
          if (status === 'skipped') {
            result.skipped.push({
              item: `entity ${binding.type} ${row.key}`,
              reason: `item '${id}' has restricted permissions or belongs to another key`,
            });
            continue;
          }
          ids.set(row.key, id);
          written.add(id);
          result[status] += 1;
          result.conflicts += outcome?.conflicts ?? 0;
          result.without_access_patterns += outcome?.noSlot ? 1 : 0;
        }
      },
      { concurrency: SOURCE_WRITE_CONCURRENCY }
    );
    idsByKey.set(binding.type, ids);
  }

  for (const binding of relationships) {
    const fromIds = idsByKey.get(binding.from);
    const toIds = idsByKey.get(binding.to);
    if (!fromIds || !toIds) {
      continue;
    }
    const response = (await context.esClient.esql.query(
      {
        query: appendCommands(sourceQuery, [
          `WHERE ${escapeColumn(binding.fromField)} IS NOT NULL AND ${escapeColumn(
            binding.toField
          )} IS NOT NULL`,
          `STATS BY ${escapeColumn(binding.fromField)}, ${escapeColumn(binding.toField)}`,
          `LIMIT ${MAX_SOURCE_RELATIONSHIP_INSTANCES}`,
        ]),
      },
      { signal: context.abortSignal, requestTimeout: SOURCE_QUERY_TIMEOUT_MS }
    )) as unknown as EsqlResponse;
    const fromIndex = response.columns.findIndex(({ name }) => name === binding.fromField);
    const toIndex = response.columns.findIndex(({ name }) => name === binding.toField);
    await pMap(
      response.values,
      async (row) => {
        const fromId = fromIds.get(String(scalarOf(row[fromIndex])));
        const toId = toIds.get(String(scalarOf(row[toIndex])));
        if (!fromId || !toId || fromId === toId) {
          return;
        }
        const { id, status } = await writeRelationshipInstance(
          context,
          sourceId,
          binding,
          fromId,
          toId
        );
        if (status === 'skipped') {
          return;
        }
        written.add(id);
        result.relationships += status === 'unchanged' ? 0 : 1;
      },
      { concurrency: SOURCE_WRITE_CONCURRENCY }
    );
  }

  if (written.size > 0 && context.dest.type !== 'data_stream') {
    await context.esClient.indices.refresh(
      { index: context.dest.value, ignore_unavailable: true },
      { signal: context.abortSignal }
    );
  }

  // This source's instances and relationship instances it did not write this run; its type-level
  // items and facts are other steps' to keep or remove.
  const stale = cited.filter(
    (ki) =>
      ki.attributes?.[SOURCE_BINDING_ATTRIBUTE] === SOURCE_INSTANCE_BINDING && !written.has(ki.id)
  );
  if (stale.length > 0) {
    const removed = await removeSourceKis({ ...context, sourceId }, stale);
    result.deleted += removed.deleted;
    result.updated += removed.updated;
    result.skipped.push(...removed.skipped);
  }

  result.bound_values_hash = shortHash(...boundValues.sort());
  return result;
};
