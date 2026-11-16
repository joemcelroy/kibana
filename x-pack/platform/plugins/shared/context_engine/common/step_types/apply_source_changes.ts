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
import {
  rejectedSchema,
  sourceIdSchema,
  validatedEntityBindingSchema,
  validatedRelationshipBindingSchema,
} from './source_dreaming';

export const APPLY_SOURCE_CHANGES_STEP_ID = 'context-engine.applySourceChanges' as const;

export const applySourceChangesInputSchema = lazySchema(() =>
  z.object({
    ai_index_id: aiIndexIdSchema,
    source_id: sourceIdSchema,
    source_index: z.string().max(1024).describe('The index pattern the source reads'),
    entities: z
      .array(validatedEntityBindingSchema)
      .describe('The entity bindings validateSourceBindings kept'),
    relationships: z
      .array(validatedRelationshipBindingSchema)
      .describe('The relationship bindings validateSourceBindings kept'),
  })
);

export const applySourceChangesOutputSchema = lazySchema(() =>
  z.object({
    created: z.number(),
    updated: z.number(),
    deleted: z.number(),
    unchanged: z.number(),
    skipped: rejectedSchema,
  })
);

export type ApplySourceChangesOutput = z.infer<typeof applySourceChangesOutputSchema>;

export const applySourceChangesStepCommonDefinition: CommonStepDefinition<
  typeof applySourceChangesInputSchema,
  typeof applySourceChangesOutputSchema
> = {
  id: APPLY_SOURCE_CHANGES_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.applySourceChanges.label', {
    defaultMessage: 'Apply source changes',
  }),
  description: i18n.translate(
    'xpack.contextEngine.workflows.steps.applySourceChanges.description',
    {
      defaultMessage:
        'Write the entity and relationship types bound in a source of an AI index as knowledge items.',
    }
  ),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: applySourceChangesInputSchema,
  outputSchema: applySourceChangesOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.applySourceChanges.documentation.details',
      {
        defaultMessage:
          'Writes one entity item (entity.TYPE) per bound entity type and one memory.relationship item ' +
          'per bound relationship type, each citing the source with a derived_from source:// ' +
          'reference and carrying its access patterns. Deletes the items the source wrote ' +
          'before that are no longer bound. Leaves alone an item with restricted permissions, ' +
          'and writes nothing when an item already holds what it would write.',
      }
    ),
  },
};
