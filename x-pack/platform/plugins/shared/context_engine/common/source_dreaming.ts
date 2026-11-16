/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * Source dreaming binds the entity types of an AI index's dreaming config to the fields of its
 * data sources, and writes what it bound as knowledge items carrying ES|QL access patterns.
 */

/** The id of the source an item was bound from: a hash of the source type and value. */
export const SOURCE_ID_ATTRIBUTE = 'source.id';
/** The index pattern a source reads, from the `FROM` of its query. */
export const SOURCE_INDEX_ATTRIBUTE = 'source.index';
/** The source field holding the key of an entity type. */
export const SOURCE_KEY_FIELD_ATTRIBUTE = 'source.key_field';
/** The source field holding the display name of an entity type, when one is bound. */
export const SOURCE_NAME_FIELD_ATTRIBUTE = 'source.name_field';
/** The share of sampled values of a relationship's field found among its target's keys. */
export const SOURCE_CONTAINMENT_ATTRIBUTE = 'source.containment';
/** On an entity type item: `<attribute>=<field>` for each config attribute bound to a field. */
export const SOURCE_ATTRIBUTE_FIELDS_ATTRIBUTE = 'source.attribute_fields';
/** On a relationship type item: the entity types and fields it joins. */
export const SOURCE_FROM_TYPE_ATTRIBUTE = 'source.from_type';
export const SOURCE_TO_TYPE_ATTRIBUTE = 'source.to_type';
export const SOURCE_FROM_FIELD_ATTRIBUTE = 'source.from_field';
export const SOURCE_TO_FIELD_ATTRIBUTE = 'source.to_field';

/**
 * On an instance: `<sourceId>:<key>` for each source that holds it. One multi-valued attribute,
 * since `attributes` is `flattened` and cannot be queried by a key prefix.
 */
export const SOURCE_KEYS_ATTRIBUTE = 'source.keys';
/** On an instance: its keys without the source, so another source or a memory can match one. */
export const SOURCE_KEY_VALUES_ATTRIBUTE = 'source.key_values';

/** On an instance: the names its sources hold for it, so a memory naming it can find it. */
export const SOURCE_NAMES_ATTRIBUTE = 'source.names';

/** What one source owns on an instance it shares with other sources and with memories. */
export type SourceInstanceAttribute = 'key' | 'name' | 'attributes';

/** Whether an attribute key is a `source.<sourceId>.name`. */
export const isSourceNameAttribute = (key: string): boolean => /^source\.[^.]+\.name$/.test(key);

/** An attribute one source owns on an instance: `source.<sourceId>.<name>`. */
export const sourceInstanceAttribute = (sourceId: string, name: SourceInstanceAttribute): string =>
  `source.${sourceId}.${name}`;

/** Whether an attribute key is one a source owns on an instance. */
export const isInstanceAttributeOf = (key: string, sourceId: string): boolean =>
  key.startsWith(`source.${sourceId}.`);

/** `<sourceId>:<key>`, a value of {@link SOURCE_KEYS_ATTRIBUTE}. */
export const sourceKey = (sourceId: string, key: string): string => `${sourceId}:${key}`;

/** The key of a {@link SOURCE_KEYS_ATTRIBUTE} value, after its source id. */
export const keyOfSourceKey = (value: string): string => value.slice(value.indexOf(':') + 1);

/**
 * `type` on an item that describes a whole entity type or relationship type in one source, as
 * opposed to an instance. Memory dreaming leaves these items alone.
 */
export const SOURCE_BINDING_ATTRIBUTE = 'source.binding';
export const SOURCE_TYPE_BINDING = 'type';
/** `instance` on an item a source holds one row (key) of. */
export const SOURCE_INSTANCE_BINDING = 'instance';
/** `fact` on a fact a source reads from a saved query over its index. */
export const SOURCE_FACT_BINDING = 'fact';

/** On a source fact: the saved object its query comes from, `<type>:<id>`. */
export const SOURCE_SAVED_OBJECT_ATTRIBUTE = 'source.saved_object';
/** On a source fact: the value its query returned on the last run, and since when. */
export const SOURCE_VALUE_ATTRIBUTE = 'source.value';
export const SOURCE_VALUE_SINCE_ATTRIBUTE = 'source.value_since';

/** The prefix of the `derived_from` reference an item cites its source with. */
export const SOURCE_URI_PREFIX = 'source://';

/** The URI of a source, as items derived from it cite it. */
export const sourceUri = (sourceId: string): string => `${SOURCE_URI_PREFIX}${sourceId}`;

/** Whether a stored item describes a type in a source rather than one instance. */
export const isSourceTypeItem = (ki: { attributes?: Record<string, unknown> }): boolean =>
  ki.attributes?.[SOURCE_BINDING_ATTRIBUTE] === SOURCE_TYPE_BINDING;

/** Rows `profileSource` samples to find top values and to test relationships. */
export const SOURCE_PROFILE_SAMPLE_ROWS = 500;
/** Columns `profileSource` profiles; a wider source is profiled on its first columns. */
export const MAX_SOURCE_PROFILE_COLUMNS = 100;
/** A keyword column with at most this many distinct values has all of them listed. */
export const MAX_SOURCE_LISTED_VALUES = 25;
/** Top values listed for a column with more distinct values than that. */
export const SOURCE_TOP_VALUES = 5;
/** Values longer than this are left out of a profile. */
export const MAX_SOURCE_PROFILE_VALUE_LENGTH = 30;
/** A column whose distinct share of non-empty rows is at least this is unique. */
export const SOURCE_UNIQUE_RATIO = 0.95;
/** Distinct values sampled to test a relationship. */
export const SOURCE_RELATIONSHIP_SAMPLE = 20;
/** The share of sampled values a relationship's target must hold to be kept. */
export const SOURCE_RELATIONSHIP_MIN_CONTAINMENT = 0.9;
/** Sampled values all shorter than this cannot show a relationship. */
export const SOURCE_RELATIONSHIP_MIN_VALUE_LENGTH = 3;

/** A bound entity type with more distinct keys than this gets no instance items. */
export const MAX_SOURCE_INSTANCE_KEYS = 1000;
/** Relationship instances one source writes per relationship type, at most. */
export const MAX_SOURCE_RELATIONSHIP_INSTANCES = 5000;
