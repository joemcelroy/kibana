/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import {
  applySourceFactsStepCommonDefinition,
  factMatchSchema,
  type ApplySourceFactsOutput,
} from '../../common/step_types/apply_source_facts';
import { createVerifyEsql } from '../dreaming/access_patterns';
import { applySourceFacts, decodeMatch, type FactMatch } from '../source_dreaming/facts';
import type { DreamingKiStepDependencies } from './helpers';
import {
  assertDreamingAvailable,
  assertKiWritePrivilege,
  assertWritableDest,
  kiWriterFromContext,
  resolveAiIndex,
} from './helpers';

/** The matches the model returned, as `{ matches: [...] }` or the array itself. */
const modelMatches = (value: unknown): FactMatch[] => {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'object' &&
      value !== null &&
      Array.isArray((value as { matches?: unknown }).matches)
    ? (value as { matches: unknown[] }).matches
    : [];
  return list.flatMap((item) => {
    const parsed = factMatchSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
};

const storedMatches = (value: unknown): FactMatch[] =>
  (Array.isArray(value) ? value : []).flatMap((item) =>
    typeof item === 'string' ? decodeMatch(item) ?? [] : []
  );

export const getApplySourceFactsStepDefinition = ({
  getAiIndexService,
  isDreamingAvailable,
  checkWritePrivilege,
  logger,
}: Pick<
  DreamingKiStepDependencies,
  'getAiIndexService' | 'isDreamingAvailable' | 'checkWritePrivilege' | 'logger'
>) =>
  createServerStepDefinition({
    ...applySourceFactsStepCommonDefinition,
    handler: async (context) => {
      const request = context.contextManager.getFakeRequest();
      const stepContext = context.contextManager.getContext();
      const { spaceId } = stepContext.workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      await assertKiWritePrivilege(checkWritePrivilege, request, spaceId);

      const {
        ai_index_id: aiIndexId,
        source_id: sourceId,
        fact_types: factTypes,
        candidates,
        matched,
        matches,
        previous_matches: previousMatches,
      } = context.input;
      const { dest } = await resolveAiIndex(getAiIndexService, aiIndexId, spaceId);
      assertWritableDest(aiIndexId, dest);

      const esClient = context.contextManager.getScopedEsClient();
      const result = await applySourceFacts(
        {
          esClient,
          aiIndexId,
          dest,
          writer: kiWriterFromContext(stepContext),
          spaceId,
          abortSignal: context.abortSignal,
        },
        {
          sourceId,
          candidates,
          matches: matched ? modelMatches(matches) : storedMatches(previousMatches),
          factTypes: new Set(factTypes.map(({ type }) => type)),
          verifyEsql: createVerifyEsql({ esClient, logger, abortSignal: context.abortSignal }),
        }
      );
      logger.debug(
        `Source '${sourceId}' in AI index '${aiIndexId}' facts: created ${result.created}, updated ${result.updated}, deleted ${result.deleted}, ${result.unchanged} unchanged`
      );
      const output: ApplySourceFactsOutput = result;
      return { output };
    },
  });
