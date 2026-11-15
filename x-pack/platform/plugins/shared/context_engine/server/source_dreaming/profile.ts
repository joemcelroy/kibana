/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { EcsFlat } from '@elastic/ecs';
import type { ElasticsearchClient } from '@kbn/core/server';
import type { FieldValue } from '@elastic/elasticsearch/lib/api/types';
import { getIndexPatternFromESQLQuery } from '@kbn/esql-utils';
import {
  MAX_SOURCE_LISTED_VALUES,
  MAX_SOURCE_PROFILE_COLUMNS,
  MAX_SOURCE_PROFILE_VALUE_LENGTH,
  SOURCE_PROFILE_SAMPLE_ROWS,
  SOURCE_TOP_VALUES,
  SOURCE_UNIQUE_RATIO,
} from '../../common/source_dreaming';
import type {
  SourceColumnProfile,
  SourceProfile,
} from '../../common/step_types/source_dreaming';
import { shortHash } from '../dreaming/ids';

/**
 * Bumped when the bind prompt or the validation rules change, so every source binds again once.
 */
export const SOURCE_BIND_VERSION = '1';

/** How long one profiling query may run. */
export const SOURCE_QUERY_TIMEOUT_MS = 30_000;

/** ES|QL types whose distinct values a profile counts: the ones a key can have. */
const KEY_TYPES: ReadonlySet<string> = new Set([
  'keyword',
  'integer',
  'long',
  'unsigned_long',
  'ip',
]);

export type ProfileValue = string | number | boolean;

export interface SourceColumn {
  name: string;
  type: string;
}

/** A column name as ES|QL reads it: in backticks, with backticks doubled. */
export const escapeColumn = (name: string): string => `\`${name.replace(/`/g, '``')}\``;

/** An ES|QL literal of a value. */
export const esqlLiteral = (value: ProfileValue): string =>
  typeof value === 'string' ? JSON.stringify(value) : String(value);

/** The index pattern in the `FROM` of a source query. */
export const sourceIndexOf = (query: string): string => getIndexPatternFromESQLQuery(query);

/** Whether a column can hold the key of an entity. */
export const isKeyType = (type: string): boolean => KEY_TYPES.has(type);

export const mappingHashOf = (columns: readonly SourceColumn[]): string =>
  shortHash(...columns.map(({ name, type }) => `${name}:${type}`).sort());

export interface SourceDreamingTypes {
  entityTypes: ReadonlyArray<{ type: string; description?: string; attributes?: string[] }>;
  relationshipTypes?: ReadonlyArray<{ type: string; description?: string }>;
  instructions?: string;
}

export const configHashOf = ({
  entityTypes,
  relationshipTypes = [],
  instructions = '',
}: SourceDreamingTypes): string =>
  shortHash(
    SOURCE_BIND_VERSION,
    JSON.stringify(
      entityTypes.map(({ type, description, attributes }) => [
        type,
        description ?? '',
        attributes ?? [],
      ])
    ),
    JSON.stringify(relationshipTypes.map(({ type, description }) => [type, description ?? ''])),
    instructions
  );

const isProfileValue = (value: unknown): value is ProfileValue =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const shortEnough = (value: ProfileValue): boolean =>
  typeof value !== 'string' || value.length <= MAX_SOURCE_PROFILE_VALUE_LENGTH;

const flatten = (value: FieldValue | FieldValue[] | undefined): ProfileValue[] =>
  (Array.isArray(value) ? value : [value]).filter(isProfileValue);

const ecsDescriptionOf = (name: string): string | undefined =>
  (EcsFlat as Record<string, { short?: string } | undefined>)[name]?.short;

/** The most common values of a column in the sampled rows, most common first. */
export const topValuesOf = (rows: ReadonlyArray<FieldValue[]>, column: number): ProfileValue[] => {
  const counts = new Map<ProfileValue, number>();
  for (const row of rows) {
    for (const value of flatten(row[column])) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([value]) => value)
    .filter(shortEnough)
    .slice(0, SOURCE_TOP_VALUES);
};

interface EsqlResponse {
  columns: Array<{ name: string; type: string }>;
  values: FieldValue[][];
}

const runQuery = async (
  esClient: ElasticsearchClient,
  query: string,
  abortSignal?: AbortSignal
): Promise<EsqlResponse> =>
  (await esClient.esql.query(
    { query },
    { signal: abortSignal, requestTimeout: SOURCE_QUERY_TIMEOUT_MS }
  )) as unknown as EsqlResponse;

const valuesByName = ({ columns, values }: EsqlResponse): Map<string, FieldValue> => {
  const [row = []] = values;
  return new Map(columns.map(({ name }, index) => [name, row[index]]));
};

const asNumber = (value: FieldValue | undefined): number =>
  typeof value === 'number' ? value : Number(value ?? 0) || 0;

/**
 * Profiles the result of a source query without a model: its columns, how many rows it returns,
 * and for the columns a key can be in, how many distinct values they hold and which.
 */
export const profileSource = async ({
  esClient,
  query,
  abortSignal,
}: {
  esClient: ElasticsearchClient;
  query: string;
  abortSignal?: AbortSignal;
}): Promise<{ profile: SourceProfile; mappingHash: string }> => {
  const sample = await runQuery(
    esClient,
    `${query}\n| LIMIT ${SOURCE_PROFILE_SAMPLE_ROWS}`,
    abortSignal
  );
  const allColumns = sample.columns.map(({ name, type }) => ({ name, type }));
  const columns = allColumns.slice(0, MAX_SOURCE_PROFILE_COLUMNS);
  const mappingHash = mappingHashOf(allColumns);
  const sourceIndex = sourceIndexOf(query);

  if (columns.length === 0) {
    return { profile: { source_index: sourceIndex, doc_count: 0, columns: [] }, mappingHash };
  }

  const keyColumns = columns.flatMap((column, index) => (isKeyType(column.type) ? [index] : []));
  const stats = valuesByName(
    await runQuery(
      esClient,
      [
        query,
        `| STATS ${[
          '`__rows` = COUNT(*)',
          ...columns.map(({ name }, index) => `\`__n${index}\` = COUNT(${escapeColumn(name)})`),
          ...keyColumns.map(
            (index) => `\`__d${index}\` = COUNT_DISTINCT(${escapeColumn(columns[index].name)})`
          ),
        ].join(', ')}`,
      ].join('\n'),
      abortSignal
    )
  );
  const docCount = asNumber(stats.get('__rows'));
  const distinctOf = (index: number) => asNumber(stats.get(`__d${index}`));

  const listed = keyColumns.filter((index) => {
    const distinct = distinctOf(index);
    return distinct > 0 && distinct <= MAX_SOURCE_LISTED_VALUES;
  });
  const listedValues =
    listed.length > 0
      ? valuesByName(
          await runQuery(
            esClient,
            [
              query,
              `| STATS ${listed
                .map((index) => `\`__v${index}\` = VALUES(${escapeColumn(columns[index].name)})`)
                .join(', ')}`,
            ].join('\n'),
            abortSignal
          )
        )
      : new Map<string, FieldValue>();

  const profiled = columns.flatMap(({ name, type }, index): SourceColumnProfile[] => {
    const nonEmpty = asNumber(stats.get(`__n${index}`));
    if (nonEmpty === 0) {
      return [];
    }
    const description = ecsDescriptionOf(name);
    const base: SourceColumnProfile = {
      name,
      type,
      ...(description !== undefined && { description }),
      non_empty: nonEmpty,
    };
    if (!isKeyType(type)) {
      return [{ ...base, top_values: topValuesOf(sample.values, index) }];
    }
    const distinct = distinctOf(index);
    const values = listed.includes(index)
      ? flatten(listedValues.get(`__v${index}`)).filter(shortEnough)
      : undefined;
    return [
      {
        ...base,
        distinct,
        unique: distinct / nonEmpty >= SOURCE_UNIQUE_RATIO,
        ...(values !== undefined
          ? { values }
          : { top_values: topValuesOf(sample.values, index) }),
      },
    ];
  });

  return {
    profile: { source_index: sourceIndex, doc_count: docCount, columns: profiled },
    mappingHash,
  };
};
