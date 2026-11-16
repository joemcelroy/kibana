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
  SOURCE_BINDING_ATTRIBUTE,
  SOURCE_TYPE_BINDING,
  sourceAttribute,
} from '../../common/source_dreaming';
import type {
  ValidatedEntityBinding,
  ValidatedRelationshipBinding,
} from '../../common/step_types/source_dreaming';
import type { DreamedKi } from '../dreaming/dreamed_ki';
import { kiUri, relationshipId, relationshipKey } from '../dreaming/ids';
import {
  findSourceKis,
  patternSourceOf,
  removeSourceKis,
  skipReason,
  sourceTypeItemId,
  withSourceParts,
  writeSourceKi,
  type SharedItemParts,
  type SourceKiContext,
  type SourceKiDocument,
  type SourceParts,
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
  /** Items this source contributes to that had no access-pattern slot left for it. */
  without_access_patterns: string[];
}

interface Planned {
  id: string;
  item: string;
  shared: SharedItemParts;
  parts: SourceParts;
}

const spaced = (name: string): string => name.replace(/_/g, ' ');

const planEntity = (
  { sourceId, sourceIndex }: ApplySourceChangesParams,
  {
    type,
    key_field: keyField,
    name_field: nameField,
    attributes,
    access_patterns: patterns,
  }: ValidatedEntityBinding
): Planned => ({
  id: sourceTypeItemId(type),
  item: `entity ${type}`,
  shared: {
    type: `${ENTITY_TYPE_PREFIX}${type}`,
    title: `Entity type ${type}`,
    description: `Where ${spaced(type)} records are held, and how to look them up.`,
    intro: `Entity type ${type}: the sources that hold its records, one row per ${spaced(
      type
    )}, and their fields.`,
    attributes: { [SOURCE_BINDING_ATTRIBUTE]: SOURCE_TYPE_BINDING },
    references: [],
  },
  parts: {
    attributes: {
      [sourceAttribute(sourceId, 'index')]: sourceIndex,
      [sourceAttribute(sourceId, 'key_field')]: keyField,
      ...(nameField && { [sourceAttribute(sourceId, 'name_field')]: nameField }),
    },
    section: [
      `Index: ${sourceIndex}`,
      `Key field: ${keyField}`,
      ...(nameField ? [`Name field: ${nameField}`] : []),
      ...(attributes.length > 0
        ? [
            'Attribute fields:',
            ...attributes.map(({ attribute, field }) => `- ${attribute}: ${field}`),
          ]
        : []),
    ].join('\n'),
    patterns,
  },
});

const planRelationship = (
  { sourceId, sourceIndex }: ApplySourceChangesParams,
  binding: ValidatedRelationshipBinding
): Planned => {
  const fromId = sourceTypeItemId(binding.from);
  const toId = sourceTypeItemId(binding.to);
  const key = relationshipKey(fromId, binding.type, toId);
  return {
    id: relationshipId(key),
    item: `relationship ${binding.from} ${binding.type} ${binding.to}`,
    shared: {
      type: RELATIONSHIP_KI_TYPE,
      title: `${binding.from} ${spaced(binding.type)} ${binding.to}`,
      description: `How a ${binding.from} links to the ${binding.to} it ${spaced(
        binding.type
      )}, in the sources that hold both.`,
      intro: `Relationship type ${binding.type} from entity type ${binding.from} to ${binding.to}.`,
      attributes: {
        [RELATIONSHIP_RELATION_ATTRIBUTE]: binding.type,
        [RELATIONSHIP_KEY_ATTRIBUTE]: key,
        [SOURCE_BINDING_ATTRIBUTE]: SOURCE_TYPE_BINDING,
      },
      references: [
        { uri: kiUri(fromId), relation: 'relates_to', description: 'from' },
        { uri: kiUri(toId), relation: 'relates_to', description: 'to' },
      ],
    },
    parts: {
      attributes: {
        [sourceAttribute(sourceId, 'index')]: sourceIndex,
        [sourceAttribute(sourceId, 'containment')]: binding.containment,
      },
      section: [
        `Index: ${sourceIndex}`,
        `Join: ${binding.from_field} (${binding.from}) to ${binding.to_field} (${
          binding.to
        }); ${Math.round(binding.containment * 100)}% of sampled values matched.`,
      ].join('\n'),
      patterns: binding.access_patterns,
    },
  };
};

/**
 * Writes this source's parts on the type-level items its bindings describe, shared with every
 * other source that binds the same types, and takes its parts off the items it no longer binds.
 * Other sources' parts on a shared item are left as they are.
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
    without_access_patterns: [],
  };
  const planned = [
    ...params.entities.map((binding) => planEntity(params, binding)),
    ...params.relationships.map((binding) => planRelationship(params, binding)),
  ];
  const before = await findSourceKis({
    esClient: context.esClient,
    dest: context.dest,
    sourceId: params.sourceId,
    abortSignal: context.abortSignal,
  });

  const kept = new Set<string>();
  for (const { id, item, shared, parts } of planned) {
    let hasSlot = true;
    const written = await writeSourceKi(
      context,
      id,
      (current: DreamedKi | undefined): SourceKiDocument => {
        const { document, patterns } = withSourceParts(current, params.sourceId, shared, parts);
        hasSlot = patterns.some((pattern) => patternSourceOf(pattern) === params.sourceId);
        return document;
      }
    );
    if (written === 'restricted' || written === 'not_type_item') {
      result.skipped.push({ item, reason: `item '${id}': ${skipReason(written)}` });
      continue;
    }
    kept.add(id);
    if (written !== 'deleted') {
      result[written] += 1;
    }
    if (!hasSlot) {
      result.without_access_patterns.push(item);
    }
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
