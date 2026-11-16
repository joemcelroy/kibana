/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import {
  materializeSourceEntitiesStepCommonDefinition,
  type MaterializeSourceEntitiesOutput,
} from '../../common/step_types/materialize_source_entities';
import { materializeSourceEntities } from '../source_dreaming/instances';
import type { DreamingKiStepDependencies } from './helpers';
import {
  assertDreamingAvailable,
  assertKiWritePrivilege,
  assertWritableDest,
  kiWriterFromContext,
  resolveAiIndex,
} from './helpers';

export const getMaterializeSourceEntitiesStepDefinition = ({
  getAiIndexService,
  isDreamingAvailable,
  checkWritePrivilege,
  logger,
}: Pick<
  DreamingKiStepDependencies,
  'getAiIndexService' | 'isDreamingAvailable' | 'checkWritePrivilege' | 'logger'
>) =>
  createServerStepDefinition({
    ...materializeSourceEntitiesStepCommonDefinition,
    handler: async (context) => {
      const request = context.contextManager.getFakeRequest();
      const stepContext = context.contextManager.getContext();
      const { spaceId } = stepContext.workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      await assertKiWritePrivilege(checkWritePrivilege, request, spaceId);

      const {
        ai_index_id: aiIndexId,
        source_id: sourceId,
        source_query: sourceQuery,
        source_index: sourceIndex,
      } = context.input;
      const { dest } = await resolveAiIndex(getAiIndexService, aiIndexId, spaceId);
      assertWritableDest(aiIndexId, dest);

      const result = await materializeSourceEntities(
        {
          esClient: context.contextManager.getScopedEsClient(),
          aiIndexId,
          dest,
          writer: kiWriterFromContext(stepContext),
          spaceId,
          abortSignal: context.abortSignal,
        },
        { sourceId, sourceQuery, sourceIndex }
      );
      logger.debug(
        `Source '${sourceId}' in AI index '${aiIndexId}' materialized: created ${result.created}, updated ${result.updated}, deleted ${result.deleted}, ${result.unchanged} unchanged, ${result.relationships} relationships, ${result.conflicts} attribute conflicts`
      );
      const output: MaterializeSourceEntitiesOutput = result;
      return { output };
    },
  });
