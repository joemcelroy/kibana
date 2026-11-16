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
    without_access_patterns: z
      .array(z.string())
      .max(500)
      .describe(
        'Items this source contributes to that had no access-pattern slot left for it: other sources filled them'
      ),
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
          "Writes this source's parts on one entity.<type> item per bound entity type and one " +
          'memory.relationship item per bound relationship type and pair of entity types. The ' +
          'items are shared by every source that binds the same types: each source owns its ' +
          'source.<source id>.* attributes, its derived_from source:// reference, its section of ' +
          'the content and its tagged access patterns, and the access-pattern slots are shared ' +
          "(each source's key lookup first). Takes the source's parts off the items it no " +
          'longer binds, deleting an item no source is left on. Leaves alone an item with ' +
          'restricted permissions, and writes nothing when an item already holds what it would write.',
      }
    ),
  },
};
