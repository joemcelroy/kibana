/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import { ENTITY_TYPE_PREFIX } from '../../common/dreaming';
import type { AiIndexDest } from '../../common/http_api/ai_indices';
import {
  isSourceTypeItem,
  SOURCE_KEY_VALUES_ATTRIBUTE,
  SOURCE_NAMES_ATTRIBUTE,
} from '../../common/source_dreaming';
import { isKiDeleted } from '../ai_indices/ki_revision';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import { preferredHolder, stringsOf } from './kis';

/** The lookup key of an entity type and a source key. */
export const typedKey = (type: string, key: string): string => `${type}\u0000${key}`;

/**
 * The ids of the instances sources hold for each `(type, key or name)`, by {@link typedKey}: an
 * entity whose name is a key or a name a source holds lands on that source's instance, whatever its
 * id (an instance a source created from a key alone keeps its key-based id once named).
 */
const findInstancesByKey = async ({
  esClient,
  dest,
  wanted,
  abortSignal,
}: {
  esClient: ElasticsearchClient;
  dest: AiIndexDest;
  wanted: ReadonlyArray<{ type: string; key: string }>;
  abortSignal?: AbortSignal;
}): Promise<Map<string, DreamedKi>> => {
  const found = new Map<string, DreamedKi>();
  if (wanted.length === 0) {
    return new Map();
  }
  const keys = new Set(wanted.map(({ key }) => key));
  const wantedKeys = new Set(wanted.map(({ type, key }) => typedKey(type, key)));
  let response;
  try {
    response = await esClient.search<DreamedKi>(
      {
        index: dest.value,
        ignore_unavailable: true,
        size: Math.min(wanted.length * 2, 1000),
        collapse: {
          field: 'id',
          inner_hits: { name: 'latest', size: 1, sort: [{ updated_at: 'desc' }] },
        },
        _source: false,
        query: {
          bool: {
            filter: [
              {
                terms: {
                  type: [...new Set(wanted.map(({ type }) => `${ENTITY_TYPE_PREFIX}${type}`))],
                },
              },
              {
                bool: {
                  should: [
                    { terms: { [`attributes.${SOURCE_KEY_VALUES_ATTRIBUTE}`]: [...keys] } },
                    { terms: { [`attributes.${SOURCE_NAMES_ATTRIBUTE}`]: [...keys] } },
                  ],
                  minimum_should_match: 1,
                },
              },
            ],
          },
        },
      },
      { signal: abortSignal }
    );
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) {
      return new Map();
    }
    throw error;
  }
  for (const hit of response.hits.hits) {
    const latest = hit.inner_hits?.latest?.hits.hits[0]?._source as DreamedKi | undefined;
    if (!latest?.id || isKiDeleted(latest) || isSourceTypeItem(latest)) {
      continue;
    }
    const type = latest.type.slice(ENTITY_TYPE_PREFIX.length);
    // A key a source holds, or a name it holds: "C-1042" and "Acme Corp" both find Acme Corp (C-1042).
    for (const key of new Set([
      ...stringsOf(latest.attributes?.[SOURCE_KEY_VALUES_ATTRIBUTE]),
      ...stringsOf(latest.attributes?.[SOURCE_NAMES_ATTRIBUTE]),
    ])) {
      const lookup = typedKey(type, key);
      if (wantedKeys.has(lookup)) {
        const held = found.get(lookup);
        found.set(lookup, held ? preferredHolder(key, held, latest) : latest);
      }
    }
  }
  return found;
};

/** The ids of the instances sources hold for each `(type, key or name)`, by {@link typedKey}. */
export const findInstanceIdsByKey = async (
  params: Parameters<typeof findInstancesByKey>[0]
): Promise<Map<string, string>> =>
  new Map([...(await findInstancesByKey(params))].map(([lookup, ki]) => [lookup, ki.id]));

/** Words of a title that look like keys: three characters or more, with a digit, such as `C-1031`. */
export const keyLikeWords = (title: string): string[] =>
  title
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((word) => word.length >= 3 && /\d/.test(word));

/** An instance a new entity lands on: its id, and its title, which the entity keeps. */
export interface MatchedInstance {
  id: string;
  title: string;
}

/**
 * The instance each new entity lands on, by `typedKey(type, title)`: one whose key or name is the
 * whole title, else one whose key is a word of it ("Customer C-1031" finds C-1031).
 */
export const findInstancesForEntities = async ({
  esClient,
  dest,
  entities,
  abortSignal,
}: {
  esClient: ElasticsearchClient;
  dest: AiIndexDest;
  entities: ReadonlyArray<{ type: string; title: string }>;
  abortSignal?: AbortSignal;
}): Promise<Map<string, MatchedInstance>> => {
  const candidatesOf = ({ title }: { title: string }) => [title, ...keyLikeWords(title)];
  const found = await findInstancesByKey({
    esClient,
    dest,
    wanted: entities.flatMap((entity) =>
      candidatesOf(entity).map((key) => ({ type: entity.type, key }))
    ),
    abortSignal,
  });
  const matched = new Map<string, MatchedInstance>();
  for (const entity of entities) {
    const ki = candidatesOf(entity)
      .map((key) => found.get(typedKey(entity.type, key)))
      .find(Boolean);
    if (ki) {
      matched.set(typedKey(entity.type, entity.title), { id: ki.id, title: ki.title });
    }
  }
  return matched;
};
