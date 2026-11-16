/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createServerStepDefinition } from '@kbn/workflows-extensions/server';
import {
  applyDriveChangesStepCommonDefinition,
  prepareDriveSourceStepCommonDefinition,
  type ApplyDriveChangesOutput,
  type PrepareDriveSourceOutput,
} from '../../common/step_types/drive_source';
import {
  applyDriveChanges,
  decodeDriveMapping,
  driveMappingOf,
  driveQuery,
  encodeDriveMapping,
  type DriveFile,
} from '../source_dreaming/drive';
import { configHashOf } from '../source_dreaming/profile';
import type { DreamingKiStepDependencies } from './helpers';
import {
  assertDreamingAvailable,
  assertKiWritePrivilege,
  assertWritableDest,
  kiWriterFromContext,
  resolveAiIndex,
} from './helpers';

export const getPrepareDriveSourceStepDefinition = ({
  isDreamingAvailable,
}: Pick<DreamingKiStepDependencies, 'isDreamingAvailable'>) =>
  createServerStepDefinition({
    ...prepareDriveSourceStepCommonDefinition,
    handler: async (context) => {
      const { spaceId } = context.contextManager.getContext().workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      const {
        entity_types: entityTypes,
        relationship_types: relationshipTypes,
        instructions,
        last_config_hash: lastHash,
        last_cursor: lastCursor,
        force,
      } = context.input;
      const configHash = configHashOf({ entityTypes, relationshipTypes, instructions });
      const output: PrepareDriveSourceOutput = {
        config_hash: configHash,
        map: entityTypes.length > 0 && (force === true || lastHash !== configHash),
        // A new mapping applies to every file, so a run that maps again reads them all.
        query: driveQuery(force === true || lastHash !== configHash ? undefined : lastCursor),
      };
      return { output };
    },
  });

export const getApplyDriveChangesStepDefinition = ({
  getAiIndexService,
  isDreamingAvailable,
  checkWritePrivilege,
}: Pick<
  DreamingKiStepDependencies,
  'getAiIndexService' | 'isDreamingAvailable' | 'checkWritePrivilege'
>) =>
  createServerStepDefinition({
    ...applyDriveChangesStepCommonDefinition,
    handler: async (context) => {
      const request = context.contextManager.getFakeRequest();
      const stepContext = context.contextManager.getContext();
      const { spaceId } = stepContext.workflow;
      await assertDreamingAvailable(isDreamingAvailable, spaceId);
      await assertKiWritePrivilege(checkWritePrivilege, request, spaceId);
      const {
        ai_index_id: aiIndexId,
        source_id: sourceId,
        drive_connector_id: connectorId,
        entity_types: entityTypes,
        relationship_types: relationshipTypes,
        mapped,
        mapping,
        previous_mapping: previousMapping,
        files,
        last_cursor: lastCursor,
      } = context.input;
      const { dest } = await resolveAiIndex(getAiIndexService, aiIndexId, spaceId);
      assertWritableDest(aiIndexId, dest);

      const entitySet = new Set(entityTypes.map(({ type }) => type));
      const relationshipSet = new Set(relationshipTypes.map(({ type }) => type));
      const resolved = mapped
        ? driveMappingOf(mapping, entitySet, relationshipSet)
        : decodeDriveMapping(previousMapping, entitySet, relationshipSet);
      const result = await applyDriveChanges(
        {
          esClient: context.contextManager.getScopedEsClient(),
          aiIndexId,
          dest,
          writer: kiWriterFromContext(stepContext),
          spaceId,
          abortSignal: context.abortSignal,
        },
        {
          sourceId,
          connectorId,
          files: (Array.isArray(files) ? files : []).filter(
            (file): file is DriveFile =>
              typeof file === 'object' &&
              file !== null &&
              typeof (file as DriveFile).id === 'string'
          ),
          mapping: resolved,
          lastCursor: lastCursor || undefined,
        }
      );
      const output: ApplyDriveChangesOutput = { ...result, mapping: encodeDriveMapping(resolved) };
      return { output };
    },
  });
