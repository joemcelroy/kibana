/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import { ExecutionError } from '@kbn/workflows/server';
import { isResponseError } from '@kbn/es-errors';
import {
  profileSourceStepCommonDefinition,
  type ProfileSourceOutput,
} from '../../common/step_types/profile_source';
import { configHashOf, profileSource } from '../source_dreaming/profile';
import { formatEsError } from '../utils/format_es_error';
import type { DreamingKiStepDependencies } from './helpers';
import { assertDreamingAvailable } from './helpers';

export const getProfileSourceStepDefinition = ({
  isDreamingAvailable,
}: Pick<DreamingKiStepDependencies, 'isDreamingAvailable'>) =>
  createServerStepDefinition({
    ...profileSourceStepCommonDefinition,
    handler: async (context) => {
      const { spaceId } = context.contextManager.getContext().workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      const {
        source_query: query,
        entity_types: entityTypes,
        relationship_types: relationshipTypes,
        instructions,
      } = context.input;
      try {
        const { profile, mappingHash } = await profileSource({
          esClient: context.contextManager.getScopedEsClient(),
          query,
          abortSignal: context.abortSignal,
        });
        const output: ProfileSourceOutput = {
          profile,
          mapping_hash: mappingHash,
          config_hash: configHashOf({ entityTypes, relationshipTypes, instructions }),
        };
        return { output };
      } catch (error) {
        if (isResponseError(error) && error.statusCode === 400) {
          throw new ExecutionError({
            type: 'ValidationError',
            message: `The source query does not run: ${formatEsError(error)}`,
          });
        }
        throw error;
      }
    },
  });
