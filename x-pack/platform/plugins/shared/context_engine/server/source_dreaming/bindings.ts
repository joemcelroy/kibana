/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import type { FieldValue } from '@elastic/elasticsearch/lib/api/types';
import {
  MAX_ACCESS_PATTERN_ESQL_LENGTH,
  MAX_DREAMING_ACCESS_PATTERNS,
} from '../../common/dreaming';
import {
  SOURCE_RELATIONSHIP_MIN_CONTAINMENT,
  SOURCE_RELATIONSHIP_MIN_VALUE_LENGTH,
  SOURCE_RELATIONSHIP_SAMPLE,
} from '../../common/source_dreaming';
import type { AccessPattern } from '../../common/step_types/apply_dream_changes';
import type {
  SourceBindings,
  SourceColumnProfile,
  SourceProfile,
  ValidatedEntityBinding,
  ValidatedRelationshipBinding,
} from '../../common/step_types/source_dreaming';
import type { VerifyEsql } from '../dreaming/access_patterns';
import {
  escapeColumn,
  esqlLiteral,
  isKeyType,
  SOURCE_QUERY_TIMEOUT_MS,
  type ProfileValue,
} from './profile';
import { sourceTag } from './kis';

export interface Rejected {
  item: string;
  reason: string;
}

export interface ValidatedBindings {
  entities: ValidatedEntityBinding[];
  relationships: ValidatedRelationshipBinding[];
  rejected: Rejected[];
  droppedAccessPatterns: number;
}

export interface ValidateBindingsContext {
  esClient: ElasticsearchClient;
  sourceId: string;
  sourceQuery: string;
  profile: SourceProfile;
  entityTypes: ReadonlyArray<{ type: string; attributes?: string[] }>;
  relationshipTypes: ReadonlyArray<{ type: string }>;
  verifyEsql: VerifyEsql;
  abortSignal?: AbortSignal;
}

/** Commands appended to a source query: on their own line when the query may hold a comment. */
export const appendCommands = (sourceQuery: string, commands: readonly string[]): string => {
  const base = sourceQuery.trim();
  const separator = /\n|\/\/|\/\*/.test(base) ? '\n| ' : ' | ';
  return [base, ...commands].join(separator);
};

const PARAM_NAME = /^[a-z_][a-z0-9_]*$/;

/** A named ES|QL parameter for a type or attribute name. */
export const paramName = (name: string): string =>
  PARAM_NAME.test(name) ? name : `p_${name.replace(/[^a-z0-9_]/g, '_')}`;

/** Labels a pattern with its source, so patterns from several sources on one item stay apart. */
export const questionType = (label: string, sourceId: string): string =>
  `${label} ${sourceTag(sourceId)}`;

interface PatternDraft {
  label: string;
  commands: string[];
  example: string[];
  returns: string;
}

const sampleValueOf = (column: SourceColumnProfile | undefined): ProfileValue | undefined =>
  column?.values?.[0] ?? column?.top_values?.[0];

const toPattern = (
  sourceQuery: string,
  sourceId: string,
  { label, commands, example, returns }: PatternDraft
): AccessPattern | undefined => {
  const pattern = {
    question_type: questionType(label, sourceId),
    esql_template: appendCommands(sourceQuery, commands),
    esql_example: appendCommands(sourceQuery, example),
    returns,
  };
  return pattern.esql_template.length <= MAX_ACCESS_PATTERN_ESQL_LENGTH &&
    pattern.esql_example.length <= MAX_ACCESS_PATTERN_ESQL_LENGTH
    ? pattern
    : undefined;
};

/** Keeps the patterns whose example runs; the first must, or none are kept. */
const verified = async (
  patterns: ReadonlyArray<AccessPattern | undefined>,
  verifyEsql: VerifyEsql
): Promise<{ kept: AccessPattern[]; dropped: number; firstFailed: boolean }> => {
  const results = await Promise.all(
    patterns.map((pattern) => (pattern ? verifyEsql(pattern.esql_example) : false))
  );
  const kept = patterns.filter((pattern, index): pattern is AccessPattern =>
    Boolean(pattern && results[index])
  );
  return { kept, dropped: patterns.length - kept.length, firstFailed: !results[0] };
};

/** The access patterns of an entity type bound in a source, before they are run. */
export const entityPatternDrafts = (
  binding: Omit<ValidatedEntityBinding, 'access_patterns'>,
  columns: ReadonlyMap<string, SourceColumnProfile>
): PatternDraft[] | string => {
  const { type, key_field: keyField, name_field: nameField, attributes } = binding;
  const key = escapeColumn(keyField);
  const keySample = sampleValueOf(columns.get(keyField));
  if (keySample === undefined) {
    return `key field '${keyField}' has no sample value to test a lookup with`;
  }
  const param = paramName(type);
  const drafts: PatternDraft[] = [
    {
      label: `${type} by ${keyField}`,
      commands: [`WHERE ${key} == ?${param}`, 'LIMIT 10'],
      example: [`WHERE ${key} == ${esqlLiteral(keySample)}`, 'LIMIT 10'],
      returns: `The ${type} rows with the given ${keyField}.`,
    },
  ];
  const nameSample = nameField ? sampleValueOf(columns.get(nameField)) : undefined;
  if (nameField && nameSample !== undefined) {
    drafts.push({
      label: `${type} by ${nameField}`,
      commands: [`WHERE ${escapeColumn(nameField)} == ?name`, 'LIMIT 10'],
      example: [`WHERE ${escapeColumn(nameField)} == ${esqlLiteral(nameSample)}`, 'LIMIT 10'],
      returns: `The ${type} rows with the given ${nameField}.`,
    });
  }
  const kept = [keyField, ...(nameField ? [nameField] : [])];
  for (const { attribute, field } of attributes) {
    const column = columns.get(field);
    const sample = column?.values?.[0];
    if (sample === undefined) {
      // Only an attribute with few values is worth a filter and a count.
      continue;
    }
    const keep = `KEEP ${[...kept, field].map(escapeColumn).join(', ')}`;
    drafts.push(
      {
        label: `${type} by ${attribute}`,
        commands: [`WHERE ${escapeColumn(field)} == ?${paramName(attribute)}`, keep, 'LIMIT 20'],
        example: [`WHERE ${escapeColumn(field)} == ${esqlLiteral(sample)}`, keep, 'LIMIT 20'],
        returns: `The ${type} rows with the given ${attribute}.`,
      },
      {
        label: `count ${type} by ${attribute}`,
        commands: [
          `STATS count = COUNT_DISTINCT(${key}) BY ${escapeColumn(field)}`,
          'SORT count DESC',
          'LIMIT 20',
        ],
        example: [
          `STATS count = COUNT_DISTINCT(${key}) BY ${escapeColumn(field)}`,
          'SORT count DESC',
          'LIMIT 20',
        ],
        returns: `How many ${type} have each ${attribute}.`,
      }
    );
  }
  return drafts.slice(0, MAX_DREAMING_ACCESS_PATTERNS);
};

const runEsql = async (
  { esClient, abortSignal }: Pick<ValidateBindingsContext, 'esClient' | 'abortSignal'>,
  query: string
): Promise<{ columns: Array<{ name: string }>; values: FieldValue[][] }> =>
  (await esClient.esql.query(
    { query },
    { signal: abortSignal, requestTimeout: SOURCE_QUERY_TIMEOUT_MS }
  )) as unknown as { columns: Array<{ name: string }>; values: FieldValue[][] };

const isSampleValue = (value: unknown): value is ProfileValue =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * The share of up to {@link SOURCE_RELATIONSHIP_SAMPLE} distinct values of `field` that are values
 * of `keyField`, or a reason the relationship cannot be measured.
 */
export const measureContainment = async (
  context: Pick<ValidateBindingsContext, 'esClient' | 'abortSignal' | 'sourceQuery'>,
  field: string,
  keyField: string
): Promise<{ containment: number; sample: ProfileValue } | string> => {
  const { sourceQuery } = context;
  const sampled = await runEsql(
    context,
    appendCommands(sourceQuery, [
      `WHERE ${escapeColumn(field)} IS NOT NULL`,
      `STATS BY ${escapeColumn(field)}`,
      `LIMIT ${SOURCE_RELATIONSHIP_SAMPLE}`,
    ])
  );
  const values = sampled.values.map(([value]) => value).filter(isSampleValue);
  if (values.length === 0) {
    return `field '${field}' has no values to test`;
  }
  if (values.every((value) => String(value).length < SOURCE_RELATIONSHIP_MIN_VALUE_LENGTH)) {
    return `every sampled value of '${field}' is shorter than ${SOURCE_RELATIONSHIP_MIN_VALUE_LENGTH} characters`;
  }
  if (field === keyField) {
    return { containment: 1, sample: values[0] };
  }
  const found = await runEsql(
    context,
    appendCommands(sourceQuery, [
      `WHERE ${escapeColumn(keyField)} IN (${values.map(esqlLiteral).join(', ')})`,
      `STATS found = COUNT_DISTINCT(${escapeColumn(keyField)})`,
    ])
  );
  const count = Number(found.values[0]?.[0] ?? 0) || 0;
  return { containment: Math.min(1, count / values.length), sample: values[0] };
};

const parseBindings = (bindings: unknown): SourceBindings => {
  const value = (bindings ?? {}) as Partial<SourceBindings>;
  return {
    entities: Array.isArray(value.entities) ? value.entities : [],
    relationships: Array.isArray(value.relationships) ? value.relationships : [],
  };
};

/**
 * Keeps the bindings a model proposed for a source only where the types are configured, the
 * fields exist, and the queries built on them run.
 */
export const validateSourceBindings = async (
  bindings: unknown,
  context: ValidateBindingsContext
): Promise<ValidatedBindings> => {
  const { sourceId, sourceQuery, profile, entityTypes, relationshipTypes, verifyEsql } = context;
  const { entities, relationships } = parseBindings(bindings);
  const columns = new Map(profile.columns.map((column) => [column.name, column]));
  const configured = new Map(
    entityTypes.map(({ type, attributes }) => [type, new Set(attributes ?? [])])
  );
  const rejected: Rejected[] = [];
  let droppedAccessPatterns = 0;

  const validatedEntities: ValidatedEntityBinding[] = [];
  for (const entity of entities) {
    const item = `entity ${entity.type}`;
    const attributes = configured.get(entity.type);
    if (!attributes) {
      rejected.push({ item, reason: `entity type '${entity.type}' is not configured` });
      continue;
    }
    if (validatedEntities.some(({ type }) => type === entity.type)) {
      rejected.push({ item, reason: 'is bound twice' });
      continue;
    }
    const keyColumn = columns.get(entity.key_field);
    if (!keyColumn) {
      rejected.push({ item, reason: `key field '${entity.key_field}' is not in the source` });
      continue;
    }
    if (!isKeyType(keyColumn.type)) {
      rejected.push({
        item,
        reason: `key field '${entity.key_field}' is a ${keyColumn.type} column, not a keyword, integer, long or ip one`,
      });
      continue;
    }
    let nameField: string | undefined = entity.name_field || undefined;
    if (nameField && !columns.has(nameField)) {
      rejected.push({
        item: `${item} name`,
        reason: `name field '${nameField}' is not in the source`,
      });
      nameField = undefined;
    }
    if (nameField === entity.key_field) {
      nameField = undefined;
    }
    const boundAttributes: ValidatedEntityBinding['attributes'] = [];
    for (const { attribute, field } of entity.attributes ?? []) {
      const attributeItem = `${item} attribute ${attribute}`;
      if (!attributes.has(attribute)) {
        rejected.push({
          item: attributeItem,
          reason: `attribute '${attribute}' is not configured for entity type '${entity.type}'`,
        });
      } else if (!columns.has(field)) {
        rejected.push({ item: attributeItem, reason: `field '${field}' is not in the source` });
      } else if (boundAttributes.some((bound) => bound.attribute === attribute)) {
        rejected.push({ item: attributeItem, reason: 'is bound twice' });
      } else {
        boundAttributes.push({ attribute, field });
      }
    }
    const binding = {
      type: entity.type,
      key_field: entity.key_field,
      ...(nameField !== undefined && { name_field: nameField }),
      attributes: boundAttributes,
    };
    const drafts = entityPatternDrafts(binding, columns);
    if (typeof drafts === 'string') {
      rejected.push({ item, reason: drafts });
      continue;
    }
    const { kept, dropped, firstFailed } = await verified(
      drafts.map((draft) => toPattern(sourceQuery, sourceId, draft)),
      verifyEsql
    );
    droppedAccessPatterns += dropped;
    if (firstFailed) {
      rejected.push({ item, reason: `the lookup by '${entity.key_field}' does not run` });
      continue;
    }
    validatedEntities.push({ ...binding, access_patterns: kept });
  }

  const relationshipTypeNames = new Set(relationshipTypes.map(({ type }) => type));
  const boundByType = new Map(validatedEntities.map((entity) => [entity.type, entity]));
  const validatedRelationships: ValidatedRelationshipBinding[] = [];
  for (const relationship of relationships) {
    const { type, from, to, from_field: fromField, to_field: toField } = relationship;
    const item = `relationship ${from} ${type} ${to}`;
    const fromBinding = boundByType.get(from);
    const toBinding = boundByType.get(to);
    if (!relationshipTypeNames.has(type)) {
      rejected.push({ item, reason: `relationship type '${type}' is not configured` });
      continue;
    }
    if (!fromBinding || !toBinding) {
      rejected.push({
        item,
        reason: `entity type '${fromBinding ? to : from}' is not bound in this source`,
      });
      continue;
    }
    const missing = [fromField, toField].find((field) => !columns.has(field));
    if (missing !== undefined) {
      rejected.push({ item, reason: `field '${missing}' is not in the source` });
      continue;
    }
    if (fromField === toField) {
      rejected.push({ item, reason: 'links a field to itself' });
      continue;
    }
    if (
      validatedRelationships.some(
        (bound) => bound.type === type && bound.from === from && bound.to === to
      )
    ) {
      rejected.push({ item, reason: 'is bound twice' });
      continue;
    }
    // The field that is not its end's key must hold that end's keys.
    const [field, keyField] =
      fromField === fromBinding.key_field
        ? [toField, toBinding.key_field]
        : toField === toBinding.key_field
        ? [fromField, fromBinding.key_field]
        : [undefined, undefined];
    if (field === undefined || keyField === undefined) {
      rejected.push({
        item,
        reason: `neither '${fromField}' nor '${toField}' is the key field of its entity type`,
      });
      continue;
    }
    const measured = await measureContainment(context, field, keyField);
    if (typeof measured === 'string') {
      rejected.push({ item, reason: measured });
      continue;
    }
    if (measured.containment < SOURCE_RELATIONSHIP_MIN_CONTAINMENT) {
      rejected.push({
        item,
        reason: `only ${Math.round(
          measured.containment * 100
        )}% of sampled '${field}' values are '${keyField}' values`,
      });
      continue;
    }
    const keep = `KEEP ${[fromField, toField].map(escapeColumn).join(', ')}`;
    const fromSample =
      field === fromField ? measured.sample : sampleValueOf(columns.get(fromField));
    const toSample = field === toField ? measured.sample : sampleValueOf(columns.get(toField));
    const drafts: PatternDraft[] = [];
    if (fromSample !== undefined) {
      drafts.push({
        label: `${to} a ${from} ${type}`,
        commands: [`WHERE ${escapeColumn(fromField)} == ?${paramName(from)}`, keep, 'LIMIT 20'],
        example: [
          `WHERE ${escapeColumn(fromField)} == ${esqlLiteral(fromSample)}`,
          keep,
          'LIMIT 20',
        ],
        returns: `The ${to} keys a given ${from} ${type.replace(/_/g, ' ')}.`,
      });
    }
    if (toSample !== undefined) {
      drafts.push({
        label: `${from} that ${type} a ${to}`,
        commands: [`WHERE ${escapeColumn(toField)} == ?${paramName(to)}`, keep, 'LIMIT 20'],
        example: [`WHERE ${escapeColumn(toField)} == ${esqlLiteral(toSample)}`, keep, 'LIMIT 20'],
        returns: `The ${from} keys that ${type.replace(/_/g, ' ')} a given ${to}.`,
      });
    }
    const { kept, dropped } = await verified(
      drafts.map((draft) => toPattern(sourceQuery, sourceId, draft)),
      verifyEsql
    );
    droppedAccessPatterns += dropped;
    if (kept.length === 0) {
      rejected.push({ item, reason: 'none of its queries run' });
      continue;
    }
    validatedRelationships.push({
      type,
      from,
      to,
      from_field: fromField,
      to_field: toField,
      containment: measured.containment,
      access_patterns: kept,
    });
  }

  return {
    entities: validatedEntities,
    relationships: validatedRelationships,
    rejected,
    droppedAccessPatterns,
  };
};
