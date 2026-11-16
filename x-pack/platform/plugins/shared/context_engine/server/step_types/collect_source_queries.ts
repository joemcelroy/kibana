/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { KibanaRequest, SavedObjectsClientContract } from '@kbn/core/server';
import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import {
  collectSourceQueriesStepCommonDefinition,
  type CollectSourceQueriesOutput,
} from '../../common/step_types/collect_source_queries';
import { candidatesHashOf, collectSourceQueries } from '../source_dreaming/saved_queries';
import type { DreamingKiStepDependencies } from './helpers';
import { assertDreamingAvailable } from './helpers';

export interface SourceQueriesStepDependencies {
  /** A saved objects client acting as the workflow's user. */
  getSavedObjectsClient: (request: KibanaRequest) => Promise<SavedObjectsClientContract>;
}

export const getCollectSourceQueriesStepDefinition = ({
  isDreamingAvailable,
  getSavedObjectsClient,
}: Pick<DreamingKiStepDependencies, 'isDreamingAvailable'> & SourceQueriesStepDependencies) =>
  createServerStepDefinition({
    ...collectSourceQueriesStepCommonDefinition,
    handler: async (context) => {
      const { spaceId } = context.contextManager.getContext().workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      const {
        source_index: sourceIndex,
        fact_types: factTypes,
        last_candidates_hash: lastHash,
        force,
      } = context.input;

      const candidates =
        factTypes.length === 0
          ? []
          : await collectSourceQueries({
              savedObjectsClient: await getSavedObjectsClient(
                context.contextManager.getFakeRequest()
              ),
              spaceId,
              sourceIndex,
            });
      const candidatesHash = candidatesHashOf(candidates, factTypes);
      const output: CollectSourceQueriesOutput = {
        candidates,
        candidates_hash: candidatesHash,
        match: candidates.length > 0 && (force === true || lastHash !== candidatesHash),
      };
      return { output };
    },
  });
