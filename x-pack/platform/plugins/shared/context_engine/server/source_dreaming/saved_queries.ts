/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SavedObjectsClientContract } from '@kbn/core/server';
import { getIndexPatternFromESQLQuery } from '@kbn/esql-utils';
import { MAX_ACCESS_PATTERN_ESQL_LENGTH } from '../../common/dreaming';
import { shortHash } from '../dreaming/ids';
import { escapeColumn } from './profile';

/** Saved object types whose ES|QL a source's facts can come from. */
export const QUERY_SAVED_OBJECT_TYPES = ['search', 'lens', 'dashboard'] as const;

/** Saved objects read per run, at most. */
const MAX_SAVED_OBJECTS = 500;
/** Candidates offered to the match call, at most. */
export const MAX_QUERY_CANDIDATES = 50;

/** An ES|QL query a saved object holds over the source's index: a candidate fact. */
export interface QueryCandidate {
  /** `<saved object type>:<saved object id>`, and `#<n>` for the n-th query in it. */
  id: string;
  title: string;
  saved_object: string;
  query: string;
}

interface FoundQuery {
  query: string;
  title?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The ES|QL queries anywhere in a saved object's attributes: every `{ esql: '...' }` (saved
 * searches and their tabs, ES|QL Lens, and by-value panels of dashboards), including inside the
 * JSON strings older objects keep their state in.
 */
export const esqlQueriesIn = (value: unknown, title?: string, depth = 0): FoundQuery[] => {
  if (depth > 12) {
    return [];
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return esqlQueriesIn(JSON.parse(trimmed), title, depth + 1);
      } catch {
        return [];
      }
    }
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => esqlQueriesIn(item, title, depth + 1));
  }
  if (!isRecord(value)) {
    return [];
  }
  const ownTitle = typeof value.title === 'string' && value.title ? value.title : title;
  const own =
    typeof value.esql === 'string' && value.esql.trim()
      ? [{ query: value.esql.trim(), title: ownTitle }]
      : [];
  return [
    ...own,
    ...Object.entries(value)
      .filter(([key]) => key !== 'esql' && (key.endsWith('JSON') || typeof value[key] === 'object'))
      .flatMap(([, child]) => esqlQueriesIn(child, ownTitle, depth + 1)),
  ];
};

const LENS_OPERATIONS: Readonly<Record<string, string>> = {
  count: 'COUNT',
  sum: 'SUM',
  average: 'AVG',
  min: 'MIN',
  max: 'MAX',
  median: 'MEDIAN',
  unique_count: 'COUNT_DISTINCT',
};

/**
 * The ES|QL of a Lens metric that translates trivially: a form-based metric with one metric column,
 * no buckets, no query and no filters. Undefined for anything else.
 */
export const lensMetricQuery = (
  attributes: Record<string, unknown>,
  indexTitleOf: (layerId: string) => string | undefined
): string | undefined => {
  if (attributes.visualizationType !== 'lnsMetric' || !isRecord(attributes.state)) {
    return undefined;
  }
  const { state } = attributes;
  const query = isRecord(state.query) ? state.query.query : undefined;
  const filters = Array.isArray(state.filters) ? state.filters : [];
  if ((typeof query === 'string' && query.trim()) || filters.length > 0) {
    return undefined;
  }
  const datasources = isRecord(state.datasourceStates) ? state.datasourceStates : {};
  const formBased = isRecord(datasources.formBased) ? datasources.formBased : undefined;
  const layers = formBased && isRecord(formBased.layers) ? Object.entries(formBased.layers) : [];
  if (layers.length !== 1) {
    return undefined;
  }
  const [layerId, layer] = layers[0];
  const columns = isRecord(layer) && isRecord(layer.columns) ? Object.values(layer.columns) : [];
  if (columns.length !== 1 || !isRecord(columns[0])) {
    return undefined;
  }
  const [column] = columns;
  const operation = LENS_OPERATIONS[String(column.operationType)];
  const index = indexTitleOf(layerId);
  if (!operation || !index || column.filter || column.timeShift) {
    return undefined;
  }
  const field =
    column.operationType === 'count' || typeof column.sourceField !== 'string'
      ? undefined
      : column.sourceField;
  if (column.operationType !== 'count' && !field) {
    return undefined;
  }
  const argument = field && field !== '___records___' ? escapeColumn(field) : '*';
  return `FROM ${index} | STATS value = ${operation}(${argument})`;
};

const globToRegExp = (pattern: string): RegExp =>
  new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`
  );

/** Whether two index patterns (comma-separated, with wildcards) can name a common index. */
export const indexPatternsOverlap = (a: string, b: string): boolean => {
  const split = (pattern: string) =>
    pattern
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part && !part.startsWith('-'));
  return split(a).some((left) =>
    split(b).some(
      (right) => left === right || globToRegExp(left).test(right) || globToRegExp(right).test(left)
    )
  );
};

interface SavedObjectLike {
  id: string;
  type: string;
  attributes: unknown;
  references?: Array<{ type: string; id: string; name: string }>;
}

/**
 * The ES|QL queries saved searches, Lens visualizations and dashboards hold over the source's
 * index, and Lens metrics that translate to ES|QL trivially. No model call.
 */
export const collectSourceQueries = async ({
  savedObjectsClient,
  spaceId,
  sourceIndex,
}: {
  savedObjectsClient: SavedObjectsClientContract;
  spaceId: string;
  sourceIndex: string;
}): Promise<QueryCandidate[]> => {
  const { saved_objects: savedObjects } = await savedObjectsClient.find<Record<string, unknown>>({
    type: [...QUERY_SAVED_OBJECT_TYPES],
    perPage: MAX_SAVED_OBJECTS,
    namespaces: [spaceId],
  });

  const dataViewIds = [
    ...new Set(
      savedObjects.flatMap(({ type, references = [] }) =>
        type === 'lens'
          ? references.filter((ref) => ref.type === 'index-pattern').map(({ id }) => id)
          : []
      )
    ),
  ];
  const dataViewTitles = new Map<string, string>();
  if (dataViewIds.length > 0) {
    const { saved_objects: dataViews } = await savedObjectsClient.bulkGet<{ title?: string }>(
      dataViewIds.map((id) => ({ type: 'index-pattern', id }))
    );
    for (const dataView of dataViews) {
      const title = 'error' in dataView ? undefined : dataView.attributes?.title;
      if (title) {
        dataViewTitles.set(dataView.id, title);
      }
    }
  }

  const candidates: QueryCandidate[] = [];
  const seen = new Set<string>();
  for (const savedObject of savedObjects as SavedObjectLike[]) {
    const attributes = isRecord(savedObject.attributes) ? savedObject.attributes : {};
    const title = typeof attributes.title === 'string' ? attributes.title : savedObject.id;
    const found = esqlQueriesIn(attributes, title);
    if (savedObject.type === 'lens') {
      const metric = lensMetricQuery(attributes, (layerId) => {
        const reference = (savedObject.references ?? []).find(
          ({ type, name }) => type === 'index-pattern' && name.endsWith(layerId)
        );
        return reference ? dataViewTitles.get(reference.id) : undefined;
      });
      if (metric) {
        found.push({ query: metric, title });
      }
    }
    found.forEach(({ query, title: queryTitle }, index) => {
      if (query.length > MAX_ACCESS_PATTERN_ESQL_LENGTH || seen.has(query)) {
        return;
      }
      let from: string;
      try {
        from = getIndexPatternFromESQLQuery(query);
      } catch {
        return;
      }
      if (!from || !indexPatternsOverlap(from, sourceIndex)) {
        return;
      }
      seen.add(query);
      const savedObjectRef = `${savedObject.type}:${savedObject.id}`;
      candidates.push({
        id: found.length > 1 ? `${savedObjectRef}#${index}` : savedObjectRef,
        title: queryTitle && queryTitle !== title ? `${title}: ${queryTitle}` : queryTitle ?? title,
        saved_object: savedObjectRef,
        query,
      });
    });
  }
  return candidates.sort((a, b) => a.id.localeCompare(b.id)).slice(0, MAX_QUERY_CANDIDATES);
};

/** A hash of the candidates and the fact types: matching runs again only when it changes. */
export const candidatesHashOf = (
  candidates: readonly QueryCandidate[],
  factTypes: ReadonlyArray<{ type: string; description?: string }>
): string =>
  shortHash(
    JSON.stringify(factTypes.map(({ type, description }) => [type, description ?? ''])),
    ...candidates.map(({ id, title, query }) => `${id}\u0001${title}\u0001${query}`)
  );
