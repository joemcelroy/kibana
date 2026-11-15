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
  rejectedSchema,
  sourceEntityTypesSchema,
  sourceIdSchema,
  sourceProfileSchema,
  sourceQuerySchema,
  sourceRelationshipTypesSchema,
  validatedEntityBindingSchema,
  validatedRelationshipBindingSchema,
} from './source_dreaming';

export const VALIDATE_SOURCE_BINDINGS_STEP_ID = 'context-engine.validateSourceBindings' as const;

export const validateSourceBindingsInputSchema = lazySchema(() =>
  z.object({
    source_id: sourceIdSchema,
    source_query: sourceQuerySchema,
    profile: sourceProfileSchema.describe('The profile profileSource returned'),
    entity_types: sourceEntityTypesSchema.describe('The configured entity types'),
    relationship_types: sourceRelationshipTypesSchema
      .optional()
      .describe('The configured relationship types'),
    bindings: z
      .unknown()
      .describe(
        'What the bind model returned: entities, each a type with its key_field, name_field and attribute fields, and relationships, each a type with the from and to entity types and fields'
      ),
  })
);

export const validateSourceBindingsOutputSchema = lazySchema(() =>
  z.object({
    entities: z.array(validatedEntityBindingSchema),
    relationships: z.array(validatedRelationshipBindingSchema),
    rejected: rejectedSchema,
    dropped_access_patterns: z.number().describe('Access patterns left out because they failed'),
  })
);

export type ValidateSourceBindingsOutput = z.infer<typeof validateSourceBindingsOutputSchema>;

export const validateSourceBindingsStepCommonDefinition: CommonStepDefinition<
  typeof validateSourceBindingsInputSchema,
  typeof validateSourceBindingsOutputSchema
> = {
  id: VALIDATE_SOURCE_BINDINGS_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.validateSourceBindings.label', {
    defaultMessage: 'Validate source bindings',
  }),
  description: i18n.translate(
    'xpack.contextEngine.workflows.steps.validateSourceBindings.description',
    {
      defaultMessage:
        'Keep the source fields a model bound to dreaming types only where they exist and their queries run.',
    }
  ),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: validateSourceBindingsInputSchema,
  outputSchema: validateSourceBindingsOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.validateSourceBindings.documentation.details',
      {
        defaultMessage:
          'Rejects a binding to a type the dreaming config does not declare, an attribute its ' +
          'entity type does not list, or a field the profile does not have. Builds the access ' +
          'patterns of each entity binding (a lookup by key, then by name, then filters and ' +
          'counts by its listed fields) on the source query, and keeps only those whose example ' +
          'passes the ES|QL syntax and runtime verifiers; a binding whose key lookup fails is ' +
          'rejected. Keeps a relationship only when at least 90% of up to 20 sampled values of ' +
          'its field are keys of its target, and not when every sampled value is shorter than ' +
          'three characters.',
      }
    ),
  },
};
