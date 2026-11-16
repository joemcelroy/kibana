/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { parse } from 'yaml';
import type { ContextEngineSourceDreamingWorkflowTemplateValues } from '.';
import { CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW } from '.';
import { createWorkflowLiquidEngine } from '../../../common/utils/create_workflow_liquid_engine/create_workflow_liquid_engine';

interface Step {
  name: string;
  type: string;
  condition?: string;
  steps?: Step[];
  with?: Record<string, unknown>;
}

const values: ContextEngineSourceDreamingWorkflowTemplateValues = {
  aiIndexId: 'support-cases',
  instanceKey: 'support-cases-0123456789abcdef',
  memoriesIndex: 'ai-index-idx-support-cases',
  intervalMinutes: 90,
  connectorId: 'my-connector',
  instructions: 'Customers are "accounts".\nSkip __ENTITY_TYPES__ and {{ x }}.',
  factTypes: [{ type: 'preference' }],
  entityTypes: [
    { type: 'customer', description: 'A paying account.', attributes: ['tier'] },
    { type: 'region' },
  ],
  relationshipTypes: [{ type: 'located_in', description: 'A customer is in a region.' }],
  sourceId: 'fedcba9876543210',
  sourceType: 'esql',
  sourceValue: 'FROM customers | WHERE status == "active" // {{ not liquid }} __NAME__',
};

const render = (overrides: Partial<ContextEngineSourceDreamingWorkflowTemplateValues> = {}) =>
  parse(CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW.yamlTemplate({ ...values, ...overrides }));

const findStep = (candidates: Step[], name: string): Step | undefined =>
  candidates
    .map((step) => (step.name === name ? step : findStep(step.steps ?? [], name)))
    .find(Boolean);

const getStep = (steps: Step[], name: string): Step => {
  const step = findStep(steps, name);
  if (!step) {
    throw new Error(`No step named '${name}'`);
  }
  return step;
};

const collect = (steps: Step[], type: string): Step[] =>
  steps.flatMap((step) => [
    ...(step.type === type ? [step] : []),
    ...collect(step.steps ?? [], type),
  ]);

const engine = createWorkflowLiquidEngine();
const evaluate = (expression: unknown, scope: Record<string, unknown>) =>
  engine.evalValueSync(String(expression).trim().slice(3, -2).trim(), scope);

const profileOutput = { mapping_hash: 'm-1', config_hash: 'c-1' };
const lastOutput = (output: Record<string, unknown>) => ({
  output: { context: { output } },
});

describe('CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW', () => {
  it('writes the source and the dreaming config into the consts exactly as given', () => {
    expect(render().consts).toEqual({
      ai_index_id: 'support-cases',
      source_id: 'fedcba9876543210',
      source_query: values.sourceValue,
      connector_id: 'my-connector',
      instructions: values.instructions,
      entity_types: values.entityTypes,
      relationship_types: values.relationshipTypes,
      fact_types: values.factTypes,
    });
  });

  it('names the instance after its source, and queues it behind the other sources of its AI index', () => {
    const workflow = render();

    expect(workflow.name).toBe('Source dreaming: support-cases (fedcba9876543210)');
    expect(workflow.settings.concurrency).toEqual({
      key: 'context-engine-source-dreaming-support-cases-0123456789abcdef',
      strategy: 'queue',
      max: 1,
    });
    expect(render({ sourceId: '0000000000000000' }).settings.concurrency.key).toBe(
      workflow.settings.concurrency.key
    );
  });

  it('runs on the dreaming schedule and on demand, and starts disabled', () => {
    const workflow = render();

    expect(workflow.enabled).toBe(false);
    expect(workflow.triggers).toEqual([
      { type: 'scheduled', with: { every: '90m' } },
      expect.objectContaining({ type: 'manual' }),
    ]);
    expect(Object.keys(workflow.triggers[1].inputs.properties)).toEqual(['force']);
  });

  it('declares every output the next run reads back', () => {
    expect(render().outputs.map(({ name }: { name: string }) => name)).toEqual(
      expect.arrayContaining(['mapping_hash', 'config_hash', 'rebind', 'llm_calls'])
    );
  });

  it('profiles the source with the configured types, before deciding whether to bind', () => {
    const { steps } = render();
    const names = steps.map(({ name }: Step) => name);

    expect(getStep(steps, 'profile')).toEqual({
      name: 'profile',
      type: 'context-engine.profileSource',
      with: {
        source_query: '${{ consts.source_query }}',
        entity_types: '${{ consts.entity_types }}',
        relationship_types: '${{ consts.relationship_types }}',
        instructions: '${{ consts.instructions }}',
      },
    });
    expect(names.indexOf('profile')).toBeLessThan(names.indexOf('changed'));
  });

  it('makes its model calls only inside the changed and matching branches, and counts them', () => {
    const { steps } = render();
    const changed = getStep(steps, 'changed');
    const prompts = collect(steps, 'ai.prompt');

    expect(prompts.map(({ name }) => name)).toEqual(['bind', 'match_facts']);
    expect((getStep(steps, 'matching').steps ?? []).map(({ name }) => name)).toEqual([
      'match_facts',
      'counted_match',
    ]);
    expect(collect(steps, 'ai.agent')).toEqual([]);
    expect((changed.steps ?? []).map(({ name }) => name)).toEqual([
      'bind',
      'counted',
      'validate',
      'apply',
      'applied',
    ]);
    expect(getStep(steps, 'tally').with?.llm_calls).toBe(0);
    expect(getStep(steps, 'counted').with?.llm_calls).toBe(1);
  });

  describe('binding again', () => {
    const condition = getStep(render().steps, 'changed').condition;
    const changed = (last: Record<string, unknown> | undefined, inputs = {}) =>
      evaluate(condition, {
        inputs,
        consts: { entity_types: values.entityTypes },
        steps: {
          profile: { output: profileOutput },
          ...(last && { last_output: lastOutput(last) }),
        },
      });

    it('binds on the first run, with no last run to compare with', () => {
      expect(changed(undefined)).toBe(true);
    });

    it('skips binding when neither the columns nor the config changed', () => {
      expect(changed({ mapping_hash: 'm-1', config_hash: 'c-1', rebind: false })).toBe(false);
    });

    it('binds again when the source columns changed', () => {
      expect(changed({ mapping_hash: 'm-0', config_hash: 'c-1', rebind: false })).toBe(true);
    });

    it('binds again when the dreaming config changed', () => {
      expect(changed({ mapping_hash: 'm-1', config_hash: 'c-0', rebind: false })).toBe(true);
    });

    it('never binds without entity types: a fact-only config only matches saved queries', () => {
      const scope = (last: Record<string, unknown> | undefined, inputs = {}) => ({
        inputs,
        consts: { entity_types: [] },
        steps: {
          profile: { output: profileOutput },
          ...(last && { last_output: lastOutput(last) }),
        },
      });
      expect(evaluate(condition, scope(undefined))).toBe(false);
      expect(
        evaluate(condition, scope({ mapping_hash: 'm-0', rebind: true }, { force: true }))
      ).toBe(false);
    });

    it('binds again when the last run asked for it, or the run is forced', () => {
      expect(changed({ mapping_hash: 'm-1', config_hash: 'c-1', rebind: true })).toBe(true);
      expect(changed({ mapping_hash: 'm-1', config_hash: 'c-1' }, { force: true })).toBe(true);
    });
  });

  it('reads the last successful run output only when there is one', () => {
    const resume = getStep(render().steps, 'resume');

    expect(evaluate(resume.condition, { steps: { last_run: { output: {} } } })).toBe(false);
    expect(
      evaluate(resume.condition, {
        steps: { last_run: { output: { last_success: { execution_id: 'e-1' } } } },
      })
    ).toBe(true);
  });

  it('reports zero model calls for a run with no column, config or data change', () => {
    const { steps } = render();
    const output = getStep(steps, 'output_result').with ?? {};
    const scope = {
      inputs: {},
      consts: { entity_types: values.entityTypes },
      steps: {
        profile: { output: profileOutput },
        last_output: lastOutput({ mapping_hash: 'm-1', config_hash: 'c-1', rebind: false }),
      },
    };
    // The run takes the changed branch only when its condition holds; it does not here, so the
    // only write to llm_calls is the tally's 0.
    expect(evaluate(getStep(steps, 'changed').condition, scope)).toBe(false);
    const variables = { ...getStep(steps, 'tally').with };

    expect(evaluate(output.llm_calls, { ...scope, variables })).toBe(0);
    expect(output.mapping_hash).toBe('{{ steps.profile.output.mapping_hash }}');
    expect(output.config_hash).toBe('{{ steps.profile.output.config_hash }}');
    expect(
      evaluate(output.rebind, {
        ...scope,
        variables,
        steps: { ...scope.steps, materialize: { output: { bound_values_hash: 'v-1' } } },
      })
    ).toBe(false);
  });

  it('reports one model call for a run that binds, and two when it also matches', () => {
    const { steps } = render();
    const output = getStep(steps, 'output_result').with ?? {};
    const variables = { ...getStep(steps, 'tally').with, ...getStep(steps, 'counted').with };

    expect(evaluate(output.llm_calls, { variables })).toBe(1);
    const matched = {
      ...variables,
      llm_calls: evaluate(getStep(steps, 'counted_match').with?.llm_calls, { variables }),
    };
    expect(evaluate(output.llm_calls, { variables: matched })).toBe(2);
  });

  it('matches saved queries to fact types only when the collect step says they changed', () => {
    const { steps } = render();
    const matching = getStep(steps, 'matching');

    expect(getStep(steps, 'collect').with).toEqual({
      source_index: '{{ steps.profile.output.profile.source_index }}',
      fact_types: '${{ consts.fact_types }}',
      last_candidates_hash: '{{ steps.last_output.output.context.output.candidates_hash }}',
      force: '${{ inputs.force == true }}',
    });
    expect(evaluate(matching.condition, { steps: { collect: { output: { match: false } } } })).toBe(
      false
    );
    expect(evaluate(matching.condition, { steps: {} })).toBe(false);
    expect(evaluate(matching.condition, { steps: { collect: { output: { match: true } } } })).toBe(
      true
    );
  });

  it('writes facts every run, from this run matches or the last run ones, and keeps them', () => {
    const { steps } = render();
    const output = getStep(steps, 'output_result').with ?? {};

    expect(getStep(steps, 'facts').with).toEqual({
      ai_index_id: '{{ consts.ai_index_id }}',
      source_id: '${{ consts.source_id }}',
      fact_types: '${{ consts.fact_types }}',
      candidates: '${{ steps.collect.output.candidates }}',
      matched: '${{ steps.collect.output.match == true }}',
      matches: '${{ steps.match_facts.output.content }}',
      previous_matches: '${{ steps.last_output.output.context.output.fact_matches }}',
    });
    expect(output.fact_matches).toBe('${{ steps.facts.output.fact_matches }}');
    expect(output.candidates_hash).toBe('{{ steps.collect.output.candidates_hash }}');
  });

  it('materializes the instances on every run, after the bind branch, with no model call', () => {
    const { steps } = render();
    const names = steps.map(({ name }: Step) => name);

    expect(getStep(steps, 'materialize')).toEqual({
      name: 'materialize',
      type: 'context-engine.materializeSourceEntities',
      with: {
        ai_index_id: '{{ consts.ai_index_id }}',
        source_id: '${{ consts.source_id }}',
        source_query: '${{ consts.source_query }}',
        source_index: '{{ steps.profile.output.profile.source_index }}',
      },
    });
    expect(names.indexOf('changed')).toBeLessThan(names.indexOf('materialize'));
    expect(names.indexOf('materialize')).toBeLessThan(names.indexOf('output_result'));
  });

  describe('asking the next run to bind again', () => {
    const { steps } = render();
    const rebind = getStep(steps, 'output_result').with?.rebind;
    const tally = getStep(steps, 'tally').with;
    const counted = getStep(steps, 'counted').with;
    const asks = (
      last: Record<string, unknown> | undefined,
      current: string,
      variables: Record<string, unknown> = { ...tally }
    ) =>
      evaluate(rebind, {
        variables,
        steps: {
          materialize: { output: { bound_values_hash: current } },
          ...(last && { last_output: lastOutput(last) }),
        },
      });

    it('asks when a bound attribute gained or lost a value since the last run', () => {
      expect(asks({ bound_values_hash: 'v-1' }, 'v-2')).toBe(true);
    });

    it('does not ask when the values are the same, or there is no last run to compare with', () => {
      expect(asks({ bound_values_hash: 'v-1' }, 'v-1')).toBe(false);
      expect(asks(undefined, 'v-1')).toBe(false);
      expect(asks({}, 'v-1')).toBe(false);
    });

    it('does not ask after a run that just bound, whose bindings the values came from', () => {
      expect(asks({ bound_values_hash: 'v-1' }, 'v-2', { ...tally, ...counted })).toBe(false);
    });
  });

  it('validates what the model bound against the profile, then applies only what passed', () => {
    const { steps } = render();

    expect(getStep(steps, 'validate').with).toEqual({
      source_id: '${{ consts.source_id }}',
      source_query: '${{ consts.source_query }}',
      profile: '${{ steps.profile.output.profile }}',
      entity_types: '${{ consts.entity_types }}',
      relationship_types: '${{ consts.relationship_types }}',
      bindings: '${{ steps.bind.output.content }}',
    });
    expect(getStep(steps, 'apply').with).toEqual({
      ai_index_id: '{{ consts.ai_index_id }}',
      source_id: '${{ consts.source_id }}',
      source_index: '{{ steps.profile.output.profile.source_index }}',
      entities: '${{ steps.validate.output.entities }}',
      relationships: '${{ steps.validate.output.relationships }}',
    });
  });

  describe('the bind prompt', () => {
    const bind = getStep(render().steps, 'bind');
    const prompt = String(bind.with?.prompt);
    const rendered = (scope: Record<string, unknown>) => engine.parseAndRenderSync(prompt, scope);
    const consts = render().consts;
    const columns = [
      { name: 'account_id', type: 'keyword', distinct: 10, non_empty: 10, unique: true },
      { name: 'account_name', type: 'keyword', top_values: ['Acme'] },
    ];

    it('lists the configured types, instructions, source and profile', () => {
      const text = rendered({
        consts,
        steps: { profile: { output: { profile: { doc_count: 10, columns } } } },
      });

      expect(text).toContain('- customer: A paying account. (attributes: tier)');
      expect(text).toContain('- region');
      expect(text).toContain('- located_in: A customer is in a region.');
      expect(text).toContain(values.instructions);
      expect(text).toContain(values.sourceValue);
      expect(text).toContain('PROFILE (10 rows, one column per line):');
      expect(text).toContain(JSON.stringify(columns[0]));
    });

    it('asks for no relationships when none are configured', () => {
      const text = rendered({
        consts: { ...consts, relationship_types: [] },
        steps: { profile: { output: { profile: { doc_count: 0, columns: [] } } } },
      });

      expect(text).toContain('none: return no relationships.');
    });

    it('asks for each entity key, display name and attribute fields, and relationship fields', () => {
      const schema = bind.with?.schema as {
        properties: {
          entities: { items: { properties: Record<string, unknown>; required: string[] } };
          relationships: { items: { required: string[] } };
        };
      };

      expect(Object.keys(schema.properties.entities.items.properties)).toEqual([
        'type',
        'key_field',
        'name_field',
        'attributes',
      ]);
      expect(schema.properties.entities.items.required).toEqual(['type', 'key_field']);
      expect(schema.properties.relationships.items.required).toEqual([
        'type',
        'from',
        'to',
        'from_field',
        'to_field',
      ]);
    });
  });
});
