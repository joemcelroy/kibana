/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { FieldValue } from '@elastic/elasticsearch/lib/api/types';
import { FACT_TYPE_PREFIX } from '../../common/dreaming';
import {
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_FACT_BINDING,
  SOURCE_ID_ATTRIBUTE,
  SOURCE_SAVED_OBJECT_ATTRIBUTE,
  SOURCE_VALUE_ATTRIBUTE,
  SOURCE_VALUE_SINCE_ATTRIBUTE,
  sourceUri,
} from '../../common/source_dreaming';
import type { AccessPattern } from '../../common/step_types/apply_dream_changes';
import {
  accessPatternAttributes,
  renderContent,
  withoutAccessPatternAttributes,
  type VerifyEsql,
} from '../dreaming/access_patterns';
import { addReferences } from '../dreaming/apply';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import { shortHash } from '../dreaming/ids';
import { appendCommands, questionType } from './bindings';
import { findSourceKis, removeSourceKis, writeSourceKi, type SourceKiContext } from './kis';
import { SOURCE_QUERY_TIMEOUT_MS } from './profile';
import type { QueryCandidate } from './saved_queries';

const MAX_VALUE_LENGTH = 1000;

/** A candidate the match call assigned a fact type, with the statement the value answers. */
export interface FactMatch {
  candidate_id: string;
  fact_type: string;
  title: string;
}

/** Matches as the workflow outputs keep them between runs: `<candidate id>|<fact type>|<title>`. */
export const encodeMatch = ({ candidate_id: id, fact_type: type, title }: FactMatch): string =>
  `${id}|${type}|${title}`;

export const decodeMatch = (value: string): FactMatch | undefined => {
  const [id, type, ...title] = value.split('|');
  return id && type && title.length > 0
    ? { candidate_id: id, fact_type: type, title: title.join('|') }
    : undefined;
};

/** The KI id of a fact a source reads from a saved query. */
export const sourceFactId = (sourceId: string, candidateId: string, factType: string): string =>
  `fact-${shortHash('source', sourceId, candidateId, factType)}`;

/** The current value of a query: its only value, or its first row as `column=value` pairs. */
export const valueOf = ({
  columns,
  values,
}: {
  columns: Array<{ name: string }>;
  values: FieldValue[][];
}): string | undefined => {
  const [row] = values;
  if (!row) {
    return undefined;
  }
  const text =
    columns.length === 1
      ? JSON.stringify(row[0])
      : columns.map(({ name }, index) => `${name}=${JSON.stringify(row[index])}`).join(', ');
  return text.slice(0, MAX_VALUE_LENGTH);
};

export interface ApplySourceFactsResult {
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  skipped: Array<{ item: string; reason: string }>;
  /** The matches this run used, to reuse on runs that do not match again. */
  fact_matches: string[];
}

/**
 * Writes a `fact.<type>` item per matched saved query, holding the query as its access pattern and
 * the value it returns now, and removes the facts of queries no longer matched. Runs every run: the
 * value is read again without a model call; a query that no longer runs is left out.
 */
export const applySourceFacts = async (
  context: SourceKiContext,
  {
    sourceId,
    candidates,
    matches,
    factTypes,
    verifyEsql,
  }: {
    sourceId: string;
    candidates: readonly QueryCandidate[];
    matches: readonly FactMatch[];
    factTypes: ReadonlySet<string>;
    verifyEsql: VerifyEsql;
  }
): Promise<ApplySourceFactsResult> => {
  const result: ApplySourceFactsResult = {
    created: 0,
    updated: 0,
    unchanged: 0,
    deleted: 0,
    skipped: [],
    fact_matches: [],
  };
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const written = new Set<string>();

  for (const match of matches) {
    const candidate = byId.get(match.candidate_id);
    const item = `fact ${match.fact_type} from ${match.candidate_id}`;
    if (!candidate) {
      continue;
    }
    if (!factTypes.has(match.fact_type)) {
      result.skipped.push({ item, reason: `fact type '${match.fact_type}' is not configured` });
      continue;
    }
    result.fact_matches.push(encodeMatch(match));
    if (!(await verifyEsql(candidate.query))) {
      result.skipped.push({ item, reason: 'its query does not run' });
      continue;
    }
    const response = (await context.esClient.esql.query(
      { query: appendCommands(candidate.query, ['LIMIT 1']) },
      { signal: context.abortSignal, requestTimeout: SOURCE_QUERY_TIMEOUT_MS }
    )) as unknown as { columns: Array<{ name: string }>; values: FieldValue[][] };
    const value = valueOf(response) ?? 'no result';
    const pattern: AccessPattern = {
      question_type: questionType(match.title, sourceId),
      esql_template: candidate.query,
      esql_example: candidate.query,
      returns: `The current value of ${match.title}.`,
    };
    const id = sourceFactId(sourceId, candidate.id, match.fact_type);
    const status = await writeSourceKi(context, id, (current: DreamedKi | undefined) => {
      const unchangedValue = current?.attributes?.[SOURCE_VALUE_ATTRIBUTE] === value;
      const since =
        unchangedValue && typeof current?.attributes?.[SOURCE_VALUE_SINCE_ATTRIBUTE] === 'string'
          ? current.attributes[SOURCE_VALUE_SINCE_ATTRIBUTE]
          : new Date().toISOString();
      return {
        type: `${FACT_TYPE_PREFIX}${match.fact_type}`,
        title: current?.title ?? match.title,
        description: `${match.title}, read from the saved ${
          candidate.saved_object.split(':')[0]
        } '${candidate.title}'.`,
        content: renderContent(
          `${match.title}: ${value} (since ${since}).\nFrom ${candidate.title} (${candidate.saved_object}).`,
          [pattern]
        ),
        attributes: {
          ...withoutAccessPatternAttributes(current?.attributes),
          [SOURCE_ID_ATTRIBUTE]: sourceId,
          [SOURCE_SAVED_OBJECT_ATTRIBUTE]: candidate.saved_object,
          [SOURCE_VALUE_ATTRIBUTE]: value,
          [SOURCE_VALUE_SINCE_ATTRIBUTE]: since,
          [SOURCE_BINDING_ATTRIBUTE]: SOURCE_FACT_BINDING,
          ...accessPatternAttributes([pattern]),
        },
        references: addReferences(current?.references, [
          { uri: sourceUri(sourceId), relation: 'derived_from' },
        ]),
      };
    });
    if (status === 'skipped') {
      result.skipped.push({ item, reason: `item '${id}' has restricted permissions` });
      continue;
    }
    written.add(id);
    result[status] += 1;
  }

  const stale = (
    await findSourceKis({
      esClient: context.esClient,
      dest: context.dest,
      sourceId,
      abortSignal: context.abortSignal,
    })
  ).filter(
    (ki) => ki.attributes?.[SOURCE_BINDING_ATTRIBUTE] === SOURCE_FACT_BINDING && !written.has(ki.id)
  );
  if (stale.length > 0) {
    const removed = await removeSourceKis({ ...context, sourceId }, stale);
    result.deleted += removed.deleted;
    result.updated += removed.updated;
    result.skipped.push(...removed.skipped);
  }
  return result;
};
