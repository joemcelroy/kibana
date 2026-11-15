/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { z, lazySchema } from '@kbn/zod/v4';
import { StepCategory } from '@kbn/workflows';
import type { CommonStepDefinition } from '@kbn/workflows-extensions/common';
import { i18n } from '@kbn/i18n';
import {
  instructionsSchema,
  sourceEntityTypesSchema,
  sourceProfileSchema,
  sourceQuerySchema,
  sourceRelationshipTypesSchema,
} from './source_dreaming';

export const PROFILE_SOURCE_STEP_ID = 'context-engine.profileSource' as const;

export const profileSourceInputSchema = lazySchema(() =>
  z.object({
    source_query: sourceQuerySchema,
    entity_types: sourceEntityTypesSchema.describe('The entity types to bind'),
    relationship_types: sourceRelationshipTypesSchema
      .optional()
      .describe('The relationship types to bind'),
    instructions: instructionsSchema.describe('The dreaming instructions of the AI index'),
  })
);

export const profileSourceOutputSchema = lazySchema(() =>
  z.object({
    profile: sourceProfileSchema,
    mapping_hash: z
      .string()
      .describe('A hash of the columns and their types: it changes when the source does'),
    config_hash: z
      .string()
      .describe(
        'A hash of the entity, attribute and relationship types and the instructions: it changes when the dreaming config does'
      ),
  })
);

export type ProfileSourceOutput = z.infer<typeof profileSourceOutputSchema>;

export const profileSourceStepCommonDefinition: CommonStepDefinition<
  typeof profileSourceInputSchema,
  typeof profileSourceOutputSchema
> = {
  id: PROFILE_SOURCE_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.profileSource.label', {
    defaultMessage: 'Profile source',
  }),
  description: i18n.translate('xpack.contextEngine.workflows.steps.profileSource.description', {
    defaultMessage: 'Describe the columns of an ES|QL source of an AI index, without a model.',
  }),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: profileSourceInputSchema,
  outputSchema: profileSourceOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.profileSource.documentation.details',
      {
        defaultMessage:
          'Runs the source query as the workflow user with a few aggregations: how many rows it ' +
          'returns and, for each keyword, integer, long and ip column, how many rows have a ' +
          'value, how many distinct values it holds and whether it is unique. Lists every value ' +
          'of a column with few distinct values and the most common values of the others, ' +
          'leaving out long strings. Returns a hash of the columns and a hash of the dreaming ' +
          'config, so a run can skip binding when neither changed.',
      }
    ),
  },
};
