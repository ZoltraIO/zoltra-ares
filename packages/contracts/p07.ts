import { Type, type Static } from '@sinclair/typebox';
import { Id } from './v1.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Reason = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const Url = Type.String({ minLength: 1, maxLength: 400, pattern: '^https://\\S+$' });
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });
const Sha256 = Type.String({ pattern: '^[0-9a-f]{64}$' });
const Commit = Type.String({ pattern: '^[0-9a-f]{40}$' });
export const Release = Type.String({ minLength: 2, maxLength: 24, pattern: '^v[0-9][0-9A-Za-z.]*$' });
// MITRE external IDs carry a dot (T1114.003, AML.T0051); STIX ids and UUIDs use
// letters, digits and hyphens. One bounded identifier keeps all of them explicit.
export const CatalogObjectId = Type.String({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' });

export const Framework = Type.Union([
  Type.Literal('attack-enterprise'),
  Type.Literal('atlas'),
]);
export type Framework = Static<typeof Framework>;

export const MappingUnresolvedReason = Type.Union([
  Type.Literal('catalog_release_mismatch'),
  Type.Literal('technique_not_in_pinned_catalog'),
  Type.Literal('tactic_not_in_pinned_catalog'),
  Type.Literal('tactic_technique_mismatch'),
  Type.Literal('evidence_ref_missing'),
  Type.Literal('citation_proposal_mismatch'),
  Type.Literal('observed_field_missing'),
  Type.Literal('cited_value_mismatch'),
  Type.Literal('citation_support_rule_missing'),
  Type.Literal('citation_does_not_support_technique'),
]);
export type MappingUnresolvedReason = Static<typeof MappingUnresolvedReason>;

// One pinned catalog release. The release, source URL/hash, license and notice
// travel with every read so a later catalog update cannot relabel old evidence.
export const CatalogPinView = Type.Object({
  framework: Framework, name: Reason, release: Release, format: Reason,
  source_url: Url, source_bytes: Type.Integer({ minimum: 1 }),
  source_sha256: Sha256, release_url: Url, pin_commit: Commit,
  license_url: Url, notice: Reason,
  tactic_count: Type.Integer({ minimum: 1 }), technique_count: Type.Integer({ minimum: 1 }),
  collection_id: CatalogObjectId, collection_version: Reason,
}, Closed);
export type CatalogPinView = Static<typeof CatalogPinView>;

export const ObservedField = Type.Object({
  name: Id,
  value: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
}, Closed);
export type ObservedField = Static<typeof ObservedField>;

export const ObservedEvidence = Type.Object({
  ref: Id, source: Id, occurred_at: Time,
  fields: Type.Array(ObservedField, { minItems: 1, maxItems: 20 }),
}, Closed);
export type ObservedEvidence = Static<typeof ObservedEvidence>;

// One exact citation to one observed field value. The resolver verifies each
// citation against the cited evidence item and a reviewed local support rule.
export const ObservedCitation = Type.Object({
  evidence_ref: Id, field: Id,
  value: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
}, Closed);
export type ObservedCitation = Static<typeof ObservedCitation>;

// A local mapping proposal for one observed behavior. The resolver never trusts
// the proposal: it checks the pinned catalog, technique/tactic relation, exact
// citations and the reviewed local support rule before marking it resolved.
export const MappingProposal = Type.Object({
  framework: Framework, release: Release,
  technique_id: CatalogObjectId, tactic_id: CatalogObjectId,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 5, uniqueItems: true }),
  observed_fields: Type.Array(Id, { minItems: 1, maxItems: 10, uniqueItems: true }),
  citations: Type.Array(ObservedCitation, { minItems: 1, maxItems: 10 }),
  why: Reason,
}, Closed);
export type MappingProposal = Static<typeof MappingProposal>;

export const ObservedBehaviorFixture = Type.Object({
  behavior_id: Id, summary: Reason,
  evidence: Type.Array(ObservedEvidence, { minItems: 1, maxItems: 5 }),
  // Zero proposals means no framework mapping was proposed; unsupported
  // proposals stay in this list and resolve as `unresolved`.
  proposals: Type.Array(MappingProposal, { minItems: 0, maxItems: 2 }),
}, Closed);
export type ObservedBehaviorFixture = Static<typeof ObservedBehaviorFixture>;

export const MappingObjectRef = Type.Object({
  id: CatalogObjectId, name: Reason,
  catalog_object_id: CatalogObjectId, citation_url: Url,
}, Closed);
export type MappingObjectRef = Static<typeof MappingObjectRef>;

export const ResolvedFrameworkMapping = Type.Object({
  state: Type.Literal('resolved'),
  framework: Framework, release: Release,
  primary_technique: MappingObjectRef, tactic: MappingObjectRef,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 5, uniqueItems: true }),
  observed_fields: Type.Array(Id, { minItems: 1, maxItems: 10, uniqueItems: true }),
  citations: Type.Array(ObservedCitation, { minItems: 1, maxItems: 10 }),
  why: Reason,
}, Closed);
export type ResolvedFrameworkMapping = Static<typeof ResolvedFrameworkMapping>;

export const UnresolvedFrameworkMapping = Type.Object({
  state: Type.Literal('unresolved'),
  framework: Framework, release: Release,
  reason: MappingUnresolvedReason,
  proposed_technique_id: CatalogObjectId, proposed_tactic_id: CatalogObjectId,
  evidence_refs: Type.Array(Id, { maxItems: 5, uniqueItems: true }),
  observed_fields: Type.Array(Id, { maxItems: 10, uniqueItems: true }),
  citations: Type.Array(ObservedCitation, { maxItems: 10 }),
}, Closed);
export type UnresolvedFrameworkMapping = Static<typeof UnresolvedFrameworkMapping>;

export const FrameworkMappingView = Type.Union([
  ResolvedFrameworkMapping, UnresolvedFrameworkMapping,
]);
export type FrameworkMappingView = Static<typeof FrameworkMappingView>;

// Read-only view for one observed behavior: the pinned catalog releases and one
// mapping per framework (resolved with object IDs and evidence, or unresolved).
export const BehaviorMappingRead = Type.Object({
  v: Version, lab_id: Id, behavior_id: Id, summary: Reason,
  evidence: Type.Array(ObservedEvidence, { minItems: 1, maxItems: 5 }),
  catalogs: Type.Array(CatalogPinView, { minItems: 2, maxItems: 2 }),
  mappings: Type.Array(FrameworkMappingView, { minItems: 0, maxItems: 2 }),
}, Closed);
export type BehaviorMappingRead = Static<typeof BehaviorMappingRead>;
