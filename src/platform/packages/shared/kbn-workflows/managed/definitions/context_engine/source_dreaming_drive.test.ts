/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { parse } from 'yaml';
import type { ContextEngineSourceDreamingDriveWorkflowTemplateValues } from '.';
import { CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW } from '.';
import { createWorkflowLiquidEngine } from '../../../common/utils/create_workflow_liquid_engine/create_workflow_liquid_engine';

interface Step {
  name: string;
  type: string;
  condition?: string;
  'connector-id'?: string;
  steps?: Step[];
  with?: Record<string, unknown>;
}

const values: ContextEngineSourceDreamingDriveWorkflowTemplateValues = {
  aiIndexId: 'support-cases',
  instanceKey: 'support-cases-0123456789abcdef',
  memoriesIndex: 'ai-index-idx-support-cases',
  intervalMinutes: 90,
  connectorId: 'my-llm',
  instructions: 'Owners are "account managers".',
  factTypes: [],
  entityTypes: [{ type: 'person' }, { type: 'document' }],
  relationshipTypes: [{ type: 'owns' }],
  sourceId: 'fedcba9876543210',
  sourceType: 'connector',
  sourceValue: 'drive-connector-1',
};

const workflow = parse(CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW.yamlTemplate(values));
const steps: Step[] = workflow.steps;

const findStep = (candidates: Step[], name: string): Step | undefined =>
  candidates
    .map((step) => (step.name === name ? step : findStep(step.steps ?? [], name)))
    .find(Boolean);

const getStep = (name: string): Step => {
  const step = findStep(steps, name);
  if (!step) {
    throw new Error(`No step named '${name}'`);
  }
  return step;
};

const collect = (candidates: Step[], type: string): Step[] =>
  candidates.flatMap((step) => [
    ...(step.type === type ? [step] : []),
    ...collect(step.steps ?? [], type),
  ]);

const engine = createWorkflowLiquidEngine();
const evaluate = (expression: unknown, scope: Record<string, unknown>) =>
  engine.evalValueSync(String(expression).trim().slice(3, -2).trim(), scope);

describe('CONTEXT_ENGINE_SOURCE_DREAMING_DRIVE_WORKFLOW', () => {
  it('reads the Drive connector of the source, and maps with the LLM connector', () => {
    expect(workflow.consts).toEqual({
      ai_index_id: 'support-cases',
      source_id: 'fedcba9876543210',
      drive_connector_id: 'drive-connector-1',
      connector_id: 'my-llm',
      instructions: values.instructions,
      entity_types: values.entityTypes,
      relationship_types: values.relationshipTypes,
    });
    expect(getStep('search')).toMatchObject({
      type: 'google_drive.searchFiles',
      'connector-id': '{{ consts.drive_connector_id }}',
      with: { query: '{{ steps.prepare.output.query }}', orderBy: 'modifiedTime' },
    });
    expect(getStep('metadata')).toMatchObject({
      type: 'google_drive.getFileMetadata',
      'connector-id': '{{ consts.drive_connector_id }}',
    });
  });

  it('shares the queue of the other source workflows of its AI index', () => {
    expect(workflow.settings.concurrency).toEqual({
      key: 'context-engine-source-dreaming-support-cases-0123456789abcdef',
      strategy: 'queue',
      max: 1,
    });
  });

  it('makes its only model call when the config changed, and counts it', () => {
    expect(collect(steps, 'ai.prompt').map(({ name }) => name)).toEqual(['map']);
    const mapping = getStep('mapping');
    expect(evaluate(mapping.condition, { steps: { prepare: { output: { map: false } } } })).toBe(
      false
    );
    expect(evaluate(mapping.condition, { steps: { prepare: { output: { map: true } } } })).toBe(
      true
    );

    const output = getStep('output_result').with ?? {};
    const tally = getStep('tally').with;
    expect(evaluate(output.llm_calls, { variables: { ...tally } })).toBe(0);
    expect(
      evaluate(output.llm_calls, { variables: { ...tally, ...getStep('counted').with } })
    ).toBe(1);
  });

  it('asks for metadata of the changed files only, by id', () => {
    const files = [{ id: 'f-1' }, { id: 'f-2' }];
    expect(
      evaluate(getStep('changed_files').condition, { steps: { search: { output: { files: [] } } } })
    ).toBe(false);
    expect(
      evaluate(getStep('metadata').with?.fileIds, { steps: { search: { output: { files } } } })
    ).toEqual(['f-1', 'f-2']);
  });

  it('keeps the config hash, mapping and cursor for the next run', () => {
    const output = getStep('output_result').with ?? {};

    expect(getStep('prepare').with).toMatchObject({
      last_config_hash: '{{ steps.last_output.output.context.output.config_hash }}',
      last_cursor: '{{ steps.last_output.output.context.output.cursor }}',
    });
    expect(getStep('apply').with).toMatchObject({
      mapping: '${{ steps.map.output.content }}',
      previous_mapping: '${{ steps.last_output.output.context.output.mapping }}',
      files: '${{ steps.metadata.output.files }}',
    });
    expect(output).toMatchObject({
      config_hash: '{{ steps.prepare.output.config_hash }}',
      mapping: '${{ steps.apply.output.mapping }}',
      cursor: '{{ steps.apply.output.cursor }}',
    });
    expect(workflow.outputs.map(({ name }: { name: string }) => name)).toEqual(
      expect.arrayContaining(['config_hash', 'mapping', 'cursor', 'llm_calls'])
    );
  });
});
