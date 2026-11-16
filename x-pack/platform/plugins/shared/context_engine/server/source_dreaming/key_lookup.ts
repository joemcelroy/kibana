/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import { ENTITY_TYPE_PREFIX } from '../../common/dreaming';
import type { AiIndexDest } from '../../common/http_api/ai_indices';
import { isSourceTypeItem, SOURCE_KEY_VALUES_ATTRIBUTE } from '../../common/source_dreaming';
import { isKiDeleted } from '../ai_indices/ki_revision';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import { stringsOf } from './kis';

/** The lookup key of an entity type and a source key. */
export const typedKey = (type: string, key: string): string => `${type}\u0000${key}`;

/**
 * The ids of the instances a source holds for each `(type, key)`, by {@link typedKey}: an entity
 * whose name is a key a source holds lands on that source's instance.
 */
export const findInstanceIdsByKey = async ({
  esClient,
  dest,
  wanted,
  abortSignal,
}: {
  esClient: ElasticsearchClient;
  dest: AiIndexDest;
  wanted: ReadonlyArray<{ type: string; key: string }>;
  abortSignal?: AbortSignal;
}): Promise<Map<string, string>> => {
  const found = new Map<string, string>();
  if (wanted.length === 0) {
    return found;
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
              { terms: { [`attributes.${SOURCE_KEY_VALUES_ATTRIBUTE}`]: [...keys] } },
            ],
          },
        },
      },
      { signal: abortSignal }
    );
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) {
      return found;
    }
    throw error;
  }
  for (const hit of response.hits.hits) {
    const latest = hit.inner_hits?.latest?.hits.hits[0]?._source as DreamedKi | undefined;
    if (!latest?.id || isKiDeleted(latest) || isSourceTypeItem(latest)) {
      continue;
    }
    const type = latest.type.slice(ENTITY_TYPE_PREFIX.length);
    for (const key of stringsOf(latest.attributes?.[SOURCE_KEY_VALUES_ATTRIBUTE])) {
      const lookup = typedKey(type, key);
      if (wantedKeys.has(lookup) && !found.has(lookup)) {
        found.set(lookup, latest.id);
      }
    }
  }
  return found;
};
