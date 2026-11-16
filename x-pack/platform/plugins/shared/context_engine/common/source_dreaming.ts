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
/**
 * `type` on an item that describes a whole entity type or relationship type in one source, as
 * opposed to an instance. Memory dreaming leaves these items alone.
 */
export const SOURCE_BINDING_ATTRIBUTE = 'source.binding';
export const SOURCE_TYPE_BINDING = 'type';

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
