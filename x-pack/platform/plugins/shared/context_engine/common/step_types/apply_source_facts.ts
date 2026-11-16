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
import { queryCandidateSchema, sourceFactTypesSchema } from './collect_source_queries';
import { rejectedSchema, sourceIdSchema } from './source_dreaming';

export const APPLY_SOURCE_FACTS_STEP_ID = 'context-engine.applySourceFacts' as const;

export const factMatchSchema = lazySchema(() =>
  z.object({
    candidate_id: z.string().min(1).max(1024),
    fact_type: z.string().min(1).max(256),
    title: z.string().min(1).max(512),
  })
);

export const applySourceFactsInputSchema = lazySchema(() =>
  z.object({
    ai_index_id: aiIndexIdSchema,
    source_id: sourceIdSchema,
    fact_types: sourceFactTypesSchema,
    candidates: z.array(queryCandidateSchema),
    matched: z.boolean().optional().describe('Whether this run matched the candidates again'),
    matches: z
      .unknown()
      .optional()
      .describe('What the match call returned this run: { matches: [...] }, or its matches'),
    previous_matches: z
      .unknown()
      .optional()
      .describe('The fact_matches of the last successful run, reused when this run did not match'),
  })
);

export const applySourceFactsOutputSchema = lazySchema(() =>
  z.object({
    created: z.number(),
    updated: z.number(),
    unchanged: z.number(),
    deleted: z.number(),
    skipped: rejectedSchema,
    fact_matches: z
      .array(z.string())
      .describe('The matches used, as <candidate id>|<fact type>|<title>, for the next run'),
  })
);

export type ApplySourceFactsOutput = z.infer<typeof applySourceFactsOutputSchema>;

export const applySourceFactsStepCommonDefinition: CommonStepDefinition<
  typeof applySourceFactsInputSchema,
  typeof applySourceFactsOutputSchema
> = {
  id: APPLY_SOURCE_FACTS_STEP_ID,
  label: i18n.translate('xpack.contextEngine.workflows.steps.applySourceFacts.label', {
    defaultMessage: 'Apply source facts',
  }),
  description: i18n.translate('xpack.contextEngine.workflows.steps.applySourceFacts.description', {
    defaultMessage:
      'Write a fact item per saved query matched to a fact type, with the query and its current value.',
  }),
  category: StepCategory.Kibana,
  stability: 'tech_preview',
  inputSchema: applySourceFactsInputSchema,
  outputSchema: applySourceFactsOutputSchema,
  documentation: {
    details: i18n.translate(
      'xpack.contextEngine.workflows.steps.applySourceFacts.documentation.details',
      {
        defaultMessage:
          'Takes the matches of this run, or of the last run when this one did not match, and ' +
          'writes one fact item (fact.TYPE) per match: its query as the access pattern (run through ' +
          'the ES|QL verifiers) and the value it returns now. Removes the facts of queries no ' +
          'longer matched. Makes no model call.',
      }
    ),
  },
};
