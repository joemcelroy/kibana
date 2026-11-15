/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import {
  applySourceChangesStepCommonDefinition,
  type ApplySourceChangesOutput,
} from '../../common/step_types/apply_source_changes';
import { applySourceChanges } from '../source_dreaming/apply';
import type { DreamingKiStepDependencies } from './helpers';
import {
  assertDreamingAvailable,
  assertKiWritePrivilege,
  assertWritableDest,
  kiWriterFromContext,
  resolveAiIndex,
} from './helpers';

export const getApplySourceChangesStepDefinition = ({
  getAiIndexService,
  isDreamingAvailable,
  checkWritePrivilege,
  logger,
}: Pick<
  DreamingKiStepDependencies,
  'getAiIndexService' | 'isDreamingAvailable' | 'checkWritePrivilege' | 'logger'
>) =>
  createServerStepDefinition({
    ...applySourceChangesStepCommonDefinition,
    handler: async (context) => {
      const request = context.contextManager.getFakeRequest();
      const stepContext = context.contextManager.getContext();
      const { spaceId } = stepContext.workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      await assertKiWritePrivilege(checkWritePrivilege, request, spaceId);

      const {
        ai_index_id: aiIndexId,
        source_id: sourceId,
        source_index: sourceIndex,
        entities,
        relationships,
      } = context.input;
      const { dest } = await resolveAiIndex(getAiIndexService, aiIndexId, spaceId);
      assertWritableDest(aiIndexId, dest);

      const result = await applySourceChanges(
        {
          esClient: context.contextManager.getScopedEsClient(),
          aiIndexId,
          dest,
          writer: kiWriterFromContext(stepContext),
          spaceId,
          abortSignal: context.abortSignal,
        },
        { sourceId, sourceIndex, entities, relationships }
      );
      logger.debug(
        `Source '${sourceId}' in AI index '${aiIndexId}' created ${result.created}, updated ${result.updated} and deleted ${result.deleted} items; ${result.unchanged} unchanged, ${result.skipped.length} skipped`
      );
      const output: ApplySourceChangesOutput = result;
      return { output };
    },
  });
