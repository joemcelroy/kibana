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

/** The prefix of the attributes a source owns on an item: `source.<sourceId>.<name>`. */
export const SOURCE_ATTRIBUTE_PREFIX = 'source.';

/** What a source records about itself on an item it contributes to. */
export type SourceAttributeName = 'index' | 'key_field' | 'name_field' | 'containment';

/** The attribute one source owns on an item, namespaced by the source id. */
export const sourceAttribute = (sourceId: string, name: SourceAttributeName): string =>
  `${SOURCE_ATTRIBUTE_PREFIX}${sourceId}.${name}`;

/** Whether an attribute key is one a source owns. */
export const isAttributeOfSource = (key: string, sourceId: string): boolean =>
  key.startsWith(`${SOURCE_ATTRIBUTE_PREFIX}${sourceId}.`);

/**
 * `type` on an item that describes a whole entity type or relationship type, shared by every
 * source that binds it, as opposed to an instance. Memory dreaming leaves these items alone.
 */
export const SOURCE_BINDING_ATTRIBUTE = 'source.binding';
export const SOURCE_TYPE_BINDING = 'type';

/** The prefix of the `derived_from` reference an item cites its source with. */
export const SOURCE_URI_PREFIX = 'source://';

/** The URI of a source, as items derived from it cite it. */
export const sourceUri = (sourceId: string): string => `${SOURCE_URI_PREFIX}${sourceId}`;

/** The id of the source a URI names, or undefined for another URI. */
export const sourceIdFromUri = (uri: string): string | undefined =>
  uri.startsWith(SOURCE_URI_PREFIX) ? uri.slice(SOURCE_URI_PREFIX.length) : undefined;

/** Whether a stored item describes a type rather than one instance. */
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
