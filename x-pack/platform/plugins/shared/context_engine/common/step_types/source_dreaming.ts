/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { z, lazySchema } from '@kbn/zod/v4';
import { MAX_AI_INDEX_SOURCE_VALUE_LENGTH } from '../constants';
import {
  MAX_DREAMING_ACCESS_PATTERNS,
  MAX_DREAMING_ENTITY_ATTRIBUTES,
  MAX_DREAMING_ENTITY_TYPES,
  MAX_DREAMING_INSTRUCTIONS_LENGTH,
  MAX_DREAMING_RELATIONSHIP_TYPES,
  MAX_DREAMING_TYPE_DESCRIPTION_LENGTH,
  MAX_DREAMING_TYPE_LENGTH,
} from '../dreaming';
import { MAX_SOURCE_PROFILE_COLUMNS } from '../source_dreaming';
import { accessPatternSchema } from './apply_dream_changes';

/** Shared schemas of the source dreaming steps. */

const MAX_FIELD_LENGTH = 512;
const MAX_SOURCE_ID_LENGTH = 64;
const MAX_REJECTED = 500;

export const sourceIdSchema = lazySchema(() =>
  z.string().min(1).max(MAX_SOURCE_ID_LENGTH).describe('The id of the source')
);

export const sourceQuerySchema = lazySchema(() =>
  z.string().min(1).max(MAX_AI_INDEX_SOURCE_VALUE_LENGTH).describe('The ES|QL query of the source')
);

const typeNameSchema = lazySchema(() => z.string().min(1).max(MAX_DREAMING_TYPE_LENGTH));
const descriptionSchema = lazySchema(() =>
  z.string().max(MAX_DREAMING_TYPE_DESCRIPTION_LENGTH).optional()
);
const fieldSchema = lazySchema(() => z.string().min(1).max(MAX_FIELD_LENGTH));

/** The entity types of a dreaming config, as the workflow consts hold them. */
export const sourceEntityTypesSchema = lazySchema(() =>
  z
    .array(
      z.object({
        type: typeNameSchema,
        description: descriptionSchema,
        attributes: z.array(typeNameSchema).max(MAX_DREAMING_ENTITY_ATTRIBUTES).optional(),
      })
    )
    .max(MAX_DREAMING_ENTITY_TYPES)
);

/** The relationship types of a dreaming config, as the workflow consts hold them. */
export const sourceRelationshipTypesSchema = lazySchema(() =>
  z
    .array(z.object({ type: typeNameSchema, description: descriptionSchema }))
    .max(MAX_DREAMING_RELATIONSHIP_TYPES)
);

export const instructionsSchema = lazySchema(() =>
  z.string().max(MAX_DREAMING_INSTRUCTIONS_LENGTH).optional()
);

const profileValueSchema = lazySchema(() => z.union([z.string(), z.number(), z.boolean()]));

/** One column of a source, as profiled without a model. */
export const sourceColumnProfileSchema = lazySchema(() =>
  z.object({
    name: fieldSchema,
    type: z.string().max(64).describe('The ES|QL type of the column'),
    description: z.string().max(1024).optional().describe('The ECS description of the field'),
    non_empty: z.number().optional().describe('Rows with a value in this column'),
    distinct: z.number().optional().describe('Distinct values in this column'),
    unique: z
      .boolean()
      .optional()
      .describe('Whether almost every row with a value has its own value: a key candidate'),
    values: z
      .array(profileValueSchema)
      .optional()
      .describe('Every value, when the column has few distinct values'),
    top_values: z
      .array(profileValueSchema)
      .optional()
      .describe('The most common values in a sample of rows'),
  })
);

export type SourceColumnProfile = z.infer<typeof sourceColumnProfileSchema>;

export const sourceProfileSchema = lazySchema(() =>
  z.object({
    source_index: z.string().describe('The index pattern in the FROM of the source query'),
    doc_count: z.number().describe('Rows the source query returns'),
    columns: z.array(sourceColumnProfileSchema).max(MAX_SOURCE_PROFILE_COLUMNS),
  })
);

export type SourceProfile = z.infer<typeof sourceProfileSchema>;

/** What the bind model returns: which fields hold each configured entity and relationship type. */
export const sourceBindingsSchema = lazySchema(() =>
  z.object({
    entities: z
      .array(
        z.object({
          type: typeNameSchema,
          key_field: fieldSchema,
          name_field: z.string().max(MAX_FIELD_LENGTH).optional(),
          attributes: z
            .array(z.object({ attribute: typeNameSchema, field: fieldSchema }))
            .max(MAX_DREAMING_ENTITY_ATTRIBUTES)
            .optional(),
        })
      )
      .max(MAX_DREAMING_ENTITY_TYPES)
      .default([]),
    relationships: z
      .array(
        z.object({
          type: typeNameSchema,
          from: typeNameSchema,
          to: typeNameSchema,
          from_field: fieldSchema,
          to_field: fieldSchema,
        })
      )
      .max(MAX_DREAMING_RELATIONSHIP_TYPES)
      .default([]),
  })
);

export type SourceBindings = z.infer<typeof sourceBindingsSchema>;

const accessPatternsSchema = lazySchema(() =>
  z.array(accessPatternSchema).min(1).max(MAX_DREAMING_ACCESS_PATTERNS)
);

/** An entity type bound to a source, with access patterns that ran. */
export const validatedEntityBindingSchema = lazySchema(() =>
  z.object({
    type: typeNameSchema,
    key_field: fieldSchema,
    name_field: fieldSchema.optional(),
    attributes: z
      .array(z.object({ attribute: typeNameSchema, field: fieldSchema }))
      .max(MAX_DREAMING_ENTITY_ATTRIBUTES),
    access_patterns: accessPatternsSchema,
  })
);

export type ValidatedEntityBinding = z.infer<typeof validatedEntityBindingSchema>;

/** A relationship type bound to two fields of a source, with access patterns that ran. */
export const validatedRelationshipBindingSchema = lazySchema(() =>
  z.object({
    type: typeNameSchema,
    from: typeNameSchema,
    to: typeNameSchema,
    from_field: fieldSchema,
    to_field: fieldSchema,
    containment: z.number().min(0).max(1),
    access_patterns: accessPatternsSchema,
  })
);

export type ValidatedRelationshipBinding = z.infer<typeof validatedRelationshipBindingSchema>;

export const rejectedSchema = lazySchema(() =>
  z
    .array(z.object({ item: z.string(), reason: z.string() }))
    .max(MAX_REJECTED)
    .describe('What was left out, and why')
);
