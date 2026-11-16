/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { WorkflowsExtensionsServerPluginSetup } from '@kbn/workflows-extensions/server';
import type {
  DreamingKiStepDependencies,
  DreamingStepDependencies,
  FeedbackAnalysisStepDependencies,
} from './helpers';
import type { VerifyKi } from './verify_ki';
import { getCreateKiStepDefinition } from './create_ki';
import { getUpdateKiStepDefinition } from './update_ki';
import { getDeleteKiStepDefinition } from './delete_ki';
import { getFeedbackContextStepDefinition } from './feedback_context';
import { getRecordImprovementsStepDefinition } from './record_improvements';
import { getApplyDreamChangesStepDefinition } from './apply_dream_changes';
import { getApplyDreamRelationshipsStepDefinition } from './apply_dream_relationships';
import { getDreamingStatusStepDefinition } from './get_dreaming_status';
import { getReadTraceTranscriptsStepDefinition } from './read_trace_transcripts';
import { getProfileSourceStepDefinition } from './profile_source';
import { getValidateSourceBindingsStepDefinition } from './validate_source_bindings';
import { getApplySourceChangesStepDefinition } from './apply_source_changes';
import { getMaterializeSourceEntitiesStepDefinition } from './materialize_source_entities';
import {
  getCollectSourceQueriesStepDefinition,
  type SourceQueriesStepDependencies,
} from './collect_source_queries';
import { getApplySourceFactsStepDefinition } from './apply_source_facts';
import {
  getApplyDriveChangesStepDefinition,
  getPrepareDriveSourceStepDefinition,
} from './drive_source';

/** Registers the KI, feedback analysis and dreaming workflow steps. */
export const registerStepDefinitions = ({
  workflowsExtensions,
  feedbackAnalysis,
  dreaming,
  verifyKi,
  sourceQueries,
  ...deps
}: DreamingKiStepDependencies & {
  sourceQueries: SourceQueriesStepDependencies;
  workflowsExtensions: WorkflowsExtensionsServerPluginSetup;
  feedbackAnalysis: FeedbackAnalysisStepDependencies;
  dreaming: DreamingStepDependencies;
  verifyKi: VerifyKi;
}): void => {
  workflowsExtensions.registerStepDefinition(getCreateKiStepDefinition({ ...deps, verifyKi }));
  workflowsExtensions.registerStepDefinition(getUpdateKiStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getDeleteKiStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getFeedbackContextStepDefinition(feedbackAnalysis));
  workflowsExtensions.registerStepDefinition(getRecordImprovementsStepDefinition(feedbackAnalysis));
  workflowsExtensions.registerStepDefinition(getDreamingStatusStepDefinition(dreaming));
  workflowsExtensions.registerStepDefinition(getReadTraceTranscriptsStepDefinition(dreaming));
  workflowsExtensions.registerStepDefinition(getApplyDreamChangesStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getApplyDreamRelationshipsStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getProfileSourceStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getValidateSourceBindingsStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getApplySourceChangesStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getMaterializeSourceEntitiesStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(
    getCollectSourceQueriesStepDefinition({ ...deps, ...sourceQueries })
  );
  workflowsExtensions.registerStepDefinition(getApplySourceFactsStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getPrepareDriveSourceStepDefinition(deps));
  workflowsExtensions.registerStepDefinition(getApplyDriveChangesStepDefinition(deps));
};
