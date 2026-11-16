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
import { aiIndexIdSchema } from './ki';
import { rejectedSchema, sourceIdSchema, sourceQuerySchema } from './source_dreaming';

export const MATERIALIZE_SOURCE_ENTITIES_STEP_ID =
  'context-engine.materializeSourceEntities' as const;

export const materializeSourceEntitiesInputSchema = lazySchema(() =>
  z.object({
    ai_index_id: aiIndexIdSchema,
    source_id: sourceIdSchema,
    source_query: sourceQuerySchema,
    source_index: z.string().max(1024).describe('The index pattern the source reads'),
  })
);

export const materializeSourceEntitiesOutputSchema = lazySchema(() =>
  z.object({
    created: z.number(),
    updated: z.number(),
    unchanged: z.number(),
    deleted: z.number(),
    relationships: z.number().describe('Relationship instances created or updated'),
    conflicts: z
      .number()
      .describe('Config attributes another source or a memory already held with another value'),
    without_access_patterns: z
      .number()
      .describe('Instances that had no access-pattern slot left for this source'),
    skipped: rejectedSchema,
    bound_values_hash: z
      .string()
      .describe(
        'A hash of the values of the bound attribute fields with few values; a change asks for a rebind'
      ),
  })
);

export type MaterializeSourceEntitiesOutput = z.infer<typeof materializeSourceEntitiesOutputSchema>;

export const materializeSourceEntitiesStepCommonDefinition: CommonStepDefinition<
  typeof materializeSourceEntitiesInputSchema,
  typeof materializeSourceEntitiesOutputSchema
> = {
  id: MATERIALIZE_SOURCE_ENTITIES_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.materializeSourceEntities.label', {
    defaultMessage: 'Materialize source entities',
  }),
  description: i18n.translate(
    'xpack.contextEngine.workflows.steps.materializeSourceEntities.description',
    {
      defaultMessage:
        'Write an entity item per key of each entity type bound in a source of an AI index, and a relationship item per pair the source joins.',
    }
  ),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: materializeSourceEntitiesInputSchema,
  outputSchema: materializeSourceEntitiesOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.materializeSourceEntities.documentation.details',
      {
        defaultMessage:
          'Reads the bindings from the source type-level items, then for each bound entity type ' +
          'with at most 1,000 distinct keys writes one entity item (entity.TYPE) per key, titled ' +
          '"NAME (KEY)". The id is the one memory dreaming gives an entity of that name, and ' +
          'an item that already holds the key is reused, so sources and memories share items. ' +
          'Writes only its source.SOURCE_ID.* attributes, source.keys, the config attributes no ' +
          'one else holds, one access pattern and the source reference, and sets the title only ' +
          'on create. Takes the source off the instances it no longer holds, deleting those only ' +
          'it cited. Makes no model call.',
      }
    ),
  },
};
