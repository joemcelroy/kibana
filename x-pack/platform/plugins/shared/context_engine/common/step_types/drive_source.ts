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
  instructionsSchema,
  rejectedSchema,
  sourceEntityTypesSchema,
  sourceIdSchema,
  sourceRelationshipTypesSchema,
} from './source_dreaming';

export const PREPARE_DRIVE_SOURCE_STEP_ID = 'context-engine.prepareDriveSource' as const;
export const APPLY_DRIVE_CHANGES_STEP_ID = 'context-engine.applyDriveChanges' as const;

export const prepareDriveSourceInputSchema = lazySchema(() =>
  z.object({
    entity_types: sourceEntityTypesSchema,
    relationship_types: sourceRelationshipTypesSchema,
    instructions: instructionsSchema,
    last_config_hash: z.string().max(64).optional(),
    last_cursor: z.string().max(64).optional(),
    force: z.boolean().optional(),
  })
);

export const prepareDriveSourceOutputSchema = lazySchema(() =>
  z.object({
    config_hash: z.string(),
    map: z.boolean().describe('Whether the config changed, so Drive kinds are mapped again'),
    query: z.string().describe('The Drive query for the files changed since the last run'),
  })
);

export type PrepareDriveSourceOutput = z.infer<typeof prepareDriveSourceOutputSchema>;

export const prepareDriveSourceStepCommonDefinition: CommonStepDefinition<
  typeof prepareDriveSourceInputSchema,
  typeof prepareDriveSourceOutputSchema
> = {
  id: PREPARE_DRIVE_SOURCE_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.prepareDriveSource.label', {
    defaultMessage: 'Prepare Drive source',
  }),
  description: i18n.translate(
    'xpack.contextEngine.workflows.steps.prepareDriveSource.description',
    {
      defaultMessage:
        'Decide whether a Google Drive source maps its kinds to the dreaming config again, and which files changed.',
    }
  ),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: prepareDriveSourceInputSchema,
  outputSchema: prepareDriveSourceOutputSchema,
};

export const applyDriveChangesInputSchema = lazySchema(() =>
  z.object({
    ai_index_id: aiIndexIdSchema,
    source_id: sourceIdSchema,
    drive_connector_id: z.string().min(1).max(512),
    entity_types: sourceEntityTypesSchema,
    relationship_types: sourceRelationshipTypesSchema,
    mapped: z.boolean().optional(),
    mapping: z.unknown().optional().describe('What the mapping call returned this run'),
    previous_mapping: z.unknown().optional().describe('The mapping of the last successful run'),
    files: z.unknown().optional().describe('getFileMetadata files of the changed files'),
    last_cursor: z.string().max(64).optional(),
  })
);

export const applyDriveChangesOutputSchema = lazySchema(() =>
  z.object({
    created: z.number(),
    updated: z.number(),
    unchanged: z.number(),
    deleted: z.number(),
    relationships: z.number(),
    skipped: rejectedSchema,
    mapping: z.array(z.string()).describe('The mapping used, for the next run'),
    cursor: z.string().describe('The latest modifiedTime seen, for the next run'),
  })
);

export type ApplyDriveChangesOutput = z.infer<typeof applyDriveChangesOutputSchema>;

export const applyDriveChangesStepCommonDefinition: CommonStepDefinition<
  typeof applyDriveChangesInputSchema,
  typeof applyDriveChangesOutputSchema
> = {
  id: APPLY_DRIVE_CHANGES_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.applyDriveChanges.label', {
    defaultMessage: 'Apply Drive changes',
  }),
  description: i18n.translate('xpack.contextEngine.workflows.steps.applyDriveChanges.description', {
    defaultMessage:
      'Write the files, folders and people of changed Google Drive files as entities, with their owners, modifiers and folders as relationships.',
  }),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: applyDriveChangesInputSchema,
  outputSchema: applyDriveChangesOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.applyDriveChanges.documentation.details',
      {
        defaultMessage:
          'Uses the mapping of this run, or of the last run when this one did not map, to write ' +
          'each changed file, folder and person as an entity instance keyed by file id or email, ' +
          'with content that says how to read it in place through the connector (no ES|QL). ' +
          'Trashed files lose this source. Makes no model call.',
      }
    ),
  },
};
