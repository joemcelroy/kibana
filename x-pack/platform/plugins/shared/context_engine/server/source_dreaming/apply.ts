/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  ENTITY_TYPE_PREFIX,
  RELATIONSHIP_KEY_ATTRIBUTE,
  RELATIONSHIP_KI_TYPE,
  RELATIONSHIP_RELATION_ATTRIBUTE,
} from '../../common/dreaming';
import {
  SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE,
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_CONTAINMENT_ATTRIBUTE,
  SOURCE_FROM_FIELD_ATTRIBUTE,
  SOURCE_FROM_TYPE_ATTRIBUTE,
  SOURCE_TO_FIELD_ATTRIBUTE,
  SOURCE_TO_TYPE_ATTRIBUTE,
  SOURCE_ID_ATTRIBUTE,
  SOURCE_INDEX_ATTRIBUTE,
  SOURCE_KEY_FIELD_ATTRIBUTE,
  SOURCE_NAME_FIELD_ATTRIBUTE,
  SOURCE_TYPE_BINDING,
  isSourceTypeItem,
  sourceUri,
} from '../../common/source_dreaming';
import type {
  ValidatedEntityBinding,
  ValidatedRelationshipBinding,
} from '../../common/step_types/source_dreaming';
import type { AccessPattern } from '../../common/step_types/apply_dream_changes';
import {
  accessPatternAttributes,
  renderContent,
  withoutAccessPatternAttributes,
} from '../dreaming/access_patterns';
import { addReferences } from '../dreaming/apply';
import type { DreamedKi, DreamedKiAttributes, DreamedKiReference } from '../dreaming/dreamed_ki';
import { kiUri, relationshipId, relationshipKey } from '../dreaming/ids';
import {
  findSourceKis,
  removeSourceKis,
  SOURCE_OWNED_ATTRIBUTES,
  sourceTypeItemId,
  writeSourceKi,
  type SourceKiContext,
  type SourceKiDocument,
} from './kis';

export interface ApplySourceChangesParams {
  sourceId: string;
  sourceIndex: string;
  entities: readonly ValidatedEntityBinding[];
  relationships: readonly ValidatedRelationshipBinding[];
}

export interface ApplySourceChangesResult {
  created: number;
  updated: number;
  deleted: number;
  unchanged: number;
  skipped: Array<{ item: string; reason: string }>;
}

interface Planned {
  id: string;
  item: string;
  build: (current: DreamedKi | undefined) => SourceKiDocument;
}

const spaced = (name: string): string => name.replace(/_/g, ' ');

/** Attributes the source owns, written over the stored ones it does not own. */
const mergedAttributes = (
  current: DreamedKi | undefined,
  owned: DreamedKiAttributes,
  patterns: readonly AccessPattern[]
): DreamedKiAttributes => ({
  ...Object.fromEntries(
    Object.entries(withoutAccessPatternAttributes(current?.attributes)).filter(
      ([key]) => !SOURCE_OWNED_ATTRIBUTES.includes(key)
    )
  ),
  ...owned,
  ...accessPatternAttributes(patterns),
});

const entityContent = (
  { type, key_field: keyField, name_field: nameField, attributes }: ValidatedEntityBinding,
  sourceIndex: string
): string =>
  [
    `Entity type ${type} as source ${sourceIndex} holds it: one row per ${spaced(type)} record.`,
    `Key field: ${keyField}.`,
    ...(nameField ? [`Name field: ${nameField}.`] : []),
    ...(attributes.length > 0
      ? [
          'Attribute fields:',
          ...attributes.map(({ attribute, field }) => `- ${attribute}: ${field}`),
        ]
      : []),
  ].join('\n');

const planEntity = (
  { sourceId, sourceIndex }: ApplySourceChangesParams,
  binding: ValidatedEntityBinding
): Planned => {
  const id = sourceTypeItemId(binding.type, sourceId);
  return {
    id,
    item: `entity ${binding.type}`,
    build: (current) => ({
      type: `${ENTITY_TYPE_PREFIX}${binding.type}`,
      title: current?.title ?? `${binding.type} in ${sourceIndex}`,
      description: `Where ${spaced(binding.type)} data is in ${sourceIndex}, keyed by ${
        binding.key_field
      }.`,
      content: renderContent(entityContent(binding, sourceIndex), binding.access_patterns),
      attributes: mergedAttributes(
        current,
        {
          [SOURCE_ID_ATTRIBUTE]: sourceId,
          [SOURCE_INDEX_ATTRIBUTE]: sourceIndex,
          [SOURCE_KEY_FIELD_ATTRIBUTE]: binding.key_field,
          ...(binding.name_field && { [SOURCE_NAME_FIELD_ATTRIBUTE]: binding.name_field }),
          ...(binding.attributes.length > 0 && {
            [SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE]: binding.attributes.map(
              ({ attribute, field }) => `${attribute}=${field}`
            ),
          }),
          [SOURCE_BINDING_ATTRIBUTE]: SOURCE_TYPE_BINDING,
        },
        binding.access_patterns
      ),
      references: addReferences(current?.references, [
        { uri: sourceUri(sourceId), relation: 'derived_from' },
      ]),
    }),
  };
};

const planRelationship = (
  { sourceId, sourceIndex }: ApplySourceChangesParams,
  binding: ValidatedRelationshipBinding
): Planned => {
  const fromId = sourceTypeItemId(binding.from, sourceId);
  const toId = sourceTypeItemId(binding.to, sourceId);
  const key = relationshipKey(fromId, binding.type, toId);
  const title = `${binding.from} ${spaced(binding.type)} ${binding.to} in ${sourceIndex}`;
  const references: DreamedKiReference[] = [
    { uri: kiUri(fromId), relation: 'relates_to', description: 'from' },
    { uri: kiUri(toId), relation: 'relates_to', description: 'to' },
    { uri: sourceUri(sourceId), relation: 'derived_from' },
  ];
  return {
    id: relationshipId(key),
    item: `relationship ${binding.from} ${binding.type} ${binding.to}`,
    build: (current) => ({
      type: RELATIONSHIP_KI_TYPE,
      title: current?.title ?? title,
      description: `Each ${binding.from} row's ${binding.from_field} and ${
        binding.to_field
      } link a ${binding.from} to the ${binding.to} it ${spaced(binding.type)}.`,
      content: renderContent(
        `${title}.\nJoin: ${binding.from_field} (${binding.from}) to ${binding.to_field} (${
          binding.to
        }); ${Math.round(binding.containment * 100)}% of sampled values matched.`,
        binding.access_patterns
      ),
      attributes: mergedAttributes(
        current,
        {
          [RELATIONSHIP_RELATION_ATTRIBUTE]: binding.type,
          [RELATIONSHIP_KEY_ATTRIBUTE]: key,
          [SOURCE_ID_ATTRIBUTE]: sourceId,
          [SOURCE_INDEX_ATTRIBUTE]: sourceIndex,
          [SOURCE_CONTAINMENT_ATTRIBUTE]: binding.containment,
          [SOURCE_FROM_TYPE_ATTRIBUTE]: binding.from,
          [SOURCE_TO_TYPE_ATTRIBUTE]: binding.to,
          [SOURCE_FROM_FIELD_ATTRIBUTE]: binding.from_field,
          [SOURCE_TO_FIELD_ATTRIBUTE]: binding.to_field,
          [SOURCE_BINDING_ATTRIBUTE]: SOURCE_TYPE_BINDING,
        },
        binding.access_patterns
      ),
      references: addReferences(current?.references, references),
    }),
  };
};

/**
 * Writes the type-level items a source's bindings describe, and removes the ones it wrote before
 * that are no longer bound.
 */
export const applySourceChanges = async (
  context: SourceKiContext,
  params: ApplySourceChangesParams
): Promise<ApplySourceChangesResult> => {
  const result: ApplySourceChangesResult = {
    created: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    skipped: [],
  };
  const planned = [
    ...params.entities.map((binding) => planEntity(params, binding)),
    ...params.relationships.map((binding) => planRelationship(params, binding)),
  ];
  // Only the type-level items: the instances are materializeSourceEntities' to keep or remove.
  const before = (
    await findSourceKis({
      esClient: context.esClient,
      dest: context.dest,
      sourceId: params.sourceId,
      abortSignal: context.abortSignal,
    })
  ).filter(isSourceTypeItem);

  const kept = new Set<string>();
  for (const { id, item, build } of planned) {
    const written = await writeSourceKi(context, id, build);
    if (written === 'skipped') {
      result.skipped.push({ item, reason: `item '${id}' has restricted permissions` });
      continue;
    }
    kept.add(id);
    result[written] += 1;
  }

  const removed = await removeSourceKis(
    { ...context, sourceId: params.sourceId, keep: kept },
    before
  );
  result.deleted += removed.deleted;
  result.updated += removed.updated;
  result.skipped.push(...removed.skipped);
  return result;
};
