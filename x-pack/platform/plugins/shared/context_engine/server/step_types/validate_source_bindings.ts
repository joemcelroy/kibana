/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import {
  validateSourceBindingsStepCommonDefinition,
  type ValidateSourceBindingsOutput,
} from '../../common/step_types/validate_source_bindings';
import { createVerifyEsql, type VerifyEsql } from '../dreaming/access_patterns';
import { validateSourceBindings } from '../source_dreaming/bindings';
import type { DreamingKiStepDependencies } from './helpers';
import { assertDreamingAvailable } from './helpers';

export const getValidateSourceBindingsStepDefinition = ({
  isDreamingAvailable,
  logger,
  createVerifier = createVerifyEsql,
}: Pick<DreamingKiStepDependencies, 'isDreamingAvailable' | 'logger'> & {
  /** Replaced in tests. */
  createVerifier?: typeof createVerifyEsql;
}) =>
  createServerStepDefinition({
    ...validateSourceBindingsStepCommonDefinition,
    handler: async (context) => {
      const { spaceId } = context.contextManager.getContext().workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      const esClient = context.contextManager.getScopedEsClient();
      const verifyEsql: VerifyEsql = createVerifier({
        esClient,
        logger,
        abortSignal: context.abortSignal,
      });
      const {
        source_id: sourceId,
        source_query: sourceQuery,
        profile,
        entity_types: entityTypes,
        relationship_types: relationshipTypes = [],
        bindings,
      } = context.input;
      const validated = await validateSourceBindings(bindings, {
        esClient,
        sourceId,
        sourceQuery,
        profile,
        entityTypes,
        relationshipTypes,
        verifyEsql,
        abortSignal: context.abortSignal,
      });
      logger.debug(
        `Source '${sourceId}' bound ${validated.entities.length} entity types and ${validated.relationships.length} relationship types; rejected ${validated.rejected.length} and dropped ${validated.droppedAccessPatterns} access patterns`
      );
      const output: ValidateSourceBindingsOutput = {
        entities: validated.entities,
        relationships: validated.relationships,
        rejected: validated.rejected,
        dropped_access_patterns: validated.droppedAccessPatterns,
      };
      return { output };
    },
  });
