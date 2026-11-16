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
  MAX_DREAMING_FACT_TYPES,
  MAX_DREAMING_TYPE_DESCRIPTION_LENGTH,
  MAX_DREAMING_TYPE_LENGTH,
} from '../dreaming';

export const COLLECT_SOURCE_QUERIES_STEP_ID = 'context-engine.collectSourceQueries' as const;

export const sourceFactTypesSchema = lazySchema(() =>
  z
    .array(
      z.object({
        type: z.string().min(1).max(MAX_DREAMING_TYPE_LENGTH),
        description: z.string().max(MAX_DREAMING_TYPE_DESCRIPTION_LENGTH).optional(),
      })
    )
    .max(MAX_DREAMING_FACT_TYPES)
);

export const queryCandidateSchema = lazySchema(() =>
  z.object({
    id: z.string().max(1024),
    title: z.string().max(2048),
    saved_object: z.string().max(1024),
    query: z.string().max(8192),
  })
);

export const collectSourceQueriesInputSchema = lazySchema(() =>
  z.object({
    source_index: z.string().max(1024).describe('The index pattern the source reads'),
    fact_types: sourceFactTypesSchema.describe('The fact types of the dreaming config'),
    last_candidates_hash: z
      .string()
      .max(64)
      .optional()
      .describe('The candidates hash of the last successful run'),
    force: z.boolean().optional().describe('Match again even when nothing changed'),
  })
);

export const collectSourceQueriesOutputSchema = lazySchema(() =>
  z.object({
    candidates: z.array(queryCandidateSchema),
    candidates_hash: z.string(),
    match: z
      .boolean()
      .describe('Whether the candidates or the fact types changed, so they are matched again'),
  })
);

export type CollectSourceQueriesOutput = z.infer<typeof collectSourceQueriesOutputSchema>;

export const collectSourceQueriesStepCommonDefinition: CommonStepDefinition<
  typeof collectSourceQueriesInputSchema,
  typeof collectSourceQueriesOutputSchema
> = {
  id: COLLECT_SOURCE_QUERIES_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.collectSourceQueries.label', {
    defaultMessage: 'Collect source queries',
  }),
  description: i18n.translate(
    'xpack.contextEngine.workflows.steps.collectSourceQueries.description',
    {
      defaultMessage:
        'Collect the ES|QL that saved searches, Lens visualizations and dashboards hold over the index of a source.',
    }
  ),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: collectSourceQueriesInputSchema,
  outputSchema: collectSourceQueriesOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.collectSourceQueries.documentation.details',
      {
        defaultMessage:
          'Reads the saved searches, Lens visualizations and dashboards of the space, keeps the ' +
          'ES|QL queries whose FROM overlaps the source index (and Lens metrics that translate to ' +
          'ES|QL trivially), and returns them with a hash. match is true only when the hash ' +
          'differs from the last run, so the match call runs only when something changed. ' +
          'Makes no model call.',
      }
    ),
  },
};
