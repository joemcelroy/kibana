/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { parse } from 'yaml';
import {
  CONTEXT_ENGINE_DREAMING_WORKFLOW,
  CONTEXT_ENGINE_RELATIONSHIPS_WORKFLOW,
  CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW,
} from '@kbn/workflows/managed';
import { isDreamingAutomation, OCCURRENCES_ATTRIBUTE } from '../../common/dreaming';
import type { AiIndexItem } from '../../common/http_api/ai_indices';
import {
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_INSTANCE_BINDING,
  SOURCE_TYPE_BINDING,
} from '../../common/source_dreaming';
import {
  APPLY_SOURCE_CHANGES_STEP_ID,
  applySourceChangesInputSchema,
} from '../../common/step_types/apply_source_changes';
import { GET_DREAMING_STATUS_STEP_ID } from '../../common/step_types/get_dreaming_status';
import {
  APPLY_SOURCE_FACTS_STEP_ID,
  applySourceFactsInputSchema,
} from '../../common/step_types/apply_source_facts';
import {
  COLLECT_SOURCE_QUERIES_STEP_ID,
  collectSourceQueriesInputSchema,
} from '../../common/step_types/collect_source_queries';
import {
  MATERIALIZE_SOURCE_ENTITIES_STEP_ID,
  materializeSourceEntitiesInputSchema,
} from '../../common/step_types/materialize_source_entities';
import {
  PROFILE_SOURCE_STEP_ID,
  profileSourceInputSchema,
  profileSourceOutputSchema,
} from '../../common/step_types/profile_source';
import { sourceBindingsSchema } from '../../common/step_types/source_dreaming';
import {
  VALIDATE_SOURCE_BINDINGS_STEP_ID,
  validateSourceBindingsInputSchema,
} from '../../common/step_types/validate_source_bindings';
import {
  sourceDreamingTemplateValuesFor,
  sourceDreamingWorkflowIdFor,
  sourceIdOf,
} from './schedule';

interface Step {
  name: string;
  type: string;
  steps?: Step[];
  with?: Record<string, unknown> & {
    query?: { bool?: { must_not?: unknown[] } };
    schema?: unknown;
  };
}

const SPACE = 'team-a';
const SOURCE = { type: 'esql', value: 'FROM customers | WHERE status == "active"' } as const;

const aiIndex: AiIndexItem = {
  id: 'support',
  managed: false,
  dest: { type: 'index', value: 'ai-index-idx-support' },
  automations: [],
  sources: [SOURCE],
  traces: [],
  date_created: '2026-11-01T00:00:00.000Z',
  date_modified: '2026-11-01T00:00:00.000Z',
  dreaming: {
    enabled: true,
    entities: { nodes: [{ type: 'customer', attributes: ['tier'] }] },
    relationships: [{ type: 'refers' }],
  },
};

const stepsOf = (yaml: string): Step[] => parse(yaml).steps;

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

const allSteps = (steps: Step[]): Step[] =>
  steps.flatMap((step) => [step, ...allSteps(step.steps ?? [])]);

const values = sourceDreamingTemplateValuesFor(aiIndex, SOURCE, SPACE);
const workflow = parse(CONTEXT_ENGINE_SOURCE_DREAMING_WORKFLOW.yamlTemplate(values));
const steps: Step[] = workflow.steps;

describe('the source dreaming workflow', () => {
  it('is rendered with the source and the AI index dreaming config', () => {
    expect(workflow.consts).toEqual({
      ai_index_id: 'support',
      source_id: sourceIdOf(SOURCE),
      source_query: SOURCE.value,
      connector_id: '',
      instructions: '',
      entity_types: [{ type: 'customer', attributes: ['tier'] }],
      relationship_types: [{ type: 'refers' }],
      fact_types: [],
    });
  });

  it('runs only the Context Engine steps this plugin registers', () => {
    const contextEngineSteps = allSteps(steps)
      .map(({ type }) => type)
      .filter((type) => type.startsWith('context-engine.'));

    expect(new Set(contextEngineSteps)).toEqual(
      new Set([
        GET_DREAMING_STATUS_STEP_ID,
        PROFILE_SOURCE_STEP_ID,
        VALIDATE_SOURCE_BINDINGS_STEP_ID,
        APPLY_SOURCE_CHANGES_STEP_ID,
        MATERIALIZE_SOURCE_ENTITIES_STEP_ID,
        COLLECT_SOURCE_QUERIES_STEP_ID,
        APPLY_SOURCE_FACTS_STEP_ID,
      ])
    );
  });

  it.each([
    ['profile', profileSourceInputSchema],
    ['validate', validateSourceBindingsInputSchema],
    ['apply', applySourceChangesInputSchema],
    ['materialize', materializeSourceEntitiesInputSchema],
    ['collect', collectSourceQueriesInputSchema],
    ['facts', applySourceFactsInputSchema],
  ] as const)('passes the %s step exactly the inputs its schema takes', (name, schema) => {
    expect(Object.keys(getStep(steps, name).with ?? {}).sort()).toEqual(
      Object.keys(schema.shape).sort()
    );
  });

  it('compares the hashes profileSource returns', () => {
    expect(Object.keys(profileSourceOutputSchema.shape)).toEqual(
      expect.arrayContaining(['mapping_hash', 'config_hash'])
    );
  });

  it('asks the bind model for what validateSourceBindings reads', () => {
    const schema = getStep(steps, 'bind').with?.schema as {
      properties: {
        entities: { items: { properties: Record<string, unknown> } };
        relationships: { items: { properties: Record<string, unknown> } };
      };
    };
    const bindings = sourceBindingsSchema.shape;

    expect(Object.keys(schema.properties.entities.items.properties).sort()).toEqual(
      Object.keys(bindings.entities.unwrap().element.shape).sort()
    );
    expect(Object.keys(schema.properties.relationships.items.properties).sort()).toEqual(
      Object.keys(bindings.relationships.unwrap().element.shape).sort()
    );
  });

  it('is attached as a dreaming automation', () => {
    expect(
      isDreamingAutomation({
        type: 'workflow',
        value: sourceDreamingWorkflowIdFor('support', SPACE, sourceIdOf(SOURCE)),
      })
    ).toBe(true);
  });
});

describe.each([
  ['dreaming', CONTEXT_ENGINE_DREAMING_WORKFLOW, ['read_existing']],
  [
    'relationships',
    CONTEXT_ENGINE_RELATIONSHIPS_WORKFLOW,
    ['read_items', 'read_entities', 'read_relationships'],
  ],
] as const)('the %s workflow', (_, definition, reads) => {
  const dreamingSteps = stepsOf(
    definition.yamlTemplate({
      ...values,
      factTypes: [],
    })
  );

  it.each(reads)("leaves the sources' type-level items out of %s", (name) => {
    expect(getStep(dreamingSteps, name).with?.query?.bool?.must_not).toContainEqual({
      term: { [`attributes.${SOURCE_BINDING_ATTRIBUTE}`]: SOURCE_TYPE_BINDING },
    });
  });

  it.each(reads)("leaves out of %s the sources' instances no memory touched", (name) => {
    expect(getStep(dreamingSteps, name).with?.query?.bool?.must_not).toContainEqual({
      bool: {
        filter: [{ term: { [`attributes.${SOURCE_BINDING_ATTRIBUTE}`]: SOURCE_INSTANCE_BINDING } }],
        must_not: [{ exists: { field: `attributes.${OCCURRENCES_ATTRIBUTE}` } }],
      },
    });
  });
});
