import { Type, type Static } from '@sinclair/typebox';
import {
  CaseRead, CaseSnapshot, Id, Observation,
} from './v1.js';
import {
  CatalogPinView, Framework, MappingObjectRef, ObservedCitation, ObservedEvidence,
  ResolvedFrameworkMapping, UnresolvedFrameworkMapping,
} from './p07.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Reason = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const Release = Type.String({ minLength: 2, maxLength: 24, pattern: '^v[0-9][0-9A-Za-z.]*$' });
const CatalogObjectId = Type.String({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' });

// The four tactic states from the MITRE coverage view. Each row reports exactly
// one state; an unsupported mapping never fills a cell.
export const CoverageState = Type.Union([
  Type.Literal('observed_and_detected'),
  Type.Literal('telemetry_present_no_detection'),
  Type.Literal('not_observable_in_lab'),
  Type.Literal('no_evidence_yet'),
]);
export type CoverageState = Static<typeof CoverageState>;

// Explicit local lab facts supplied with the synthetic fixture. Telemetry and
// not-observable entries are declared, never inferred from a label or prose.
export const CoverageTelemetrySource = Type.Object({
  source: Id,
  fields: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
}, Closed);
export type CoverageTelemetrySource = Static<typeof CoverageTelemetrySource>;

export const TacticTelemetryFixture = Type.Object({
  framework: Framework,
  tactic_id: CatalogObjectId,
  sources: Type.Array(CoverageTelemetrySource, { minItems: 1, maxItems: 5 }),
}, Closed);
export type TacticTelemetryFixture = Static<typeof TacticTelemetryFixture>;

export const TacticNotObservableFixture = Type.Object({
  framework: Framework,
  tactic_id: CatalogObjectId,
  reason: Reason,
}, Closed);
export type TacticNotObservableFixture = Static<typeof TacticNotObservableFixture>;

// Local fixture link from one behavior to the persisted investigation case that
// must support any detection counted for coverage. The service verifies the case
// and its linked source record in PostgreSQL; a fixture link alone never counts.
export const CoverageCaseLinkFixture = Type.Object({
  behavior_id: Id,
  case_id: Id,
}, Closed);
export type CoverageCaseLinkFixture = Static<typeof CoverageCaseLinkFixture>;

export const CoverageFixture = Type.Object({
  telemetry: Type.Array(TacticTelemetryFixture, { minItems: 0, maxItems: 32 }),
  not_observable: Type.Array(TacticNotObservableFixture, { minItems: 0, maxItems: 32 }),
  case_links: Type.Array(CoverageCaseLinkFixture, { minItems: 0, maxItems: 32 }),
}, Closed);
export type CoverageFixture = Static<typeof CoverageFixture>;

// Evidence basis carried with coverage reads. `controlled_synthetic_fixture`
// is fixture-only coverage from the local in-process mapping fixture;
// `lab_ingress_observations` is qualifying coverage over normal persisted lab
// ingress observations linked to investigation cases. Neither is naturally
// observed production activity.
export const CoverageEvidenceBasis = Type.Union([
  Type.Literal('controlled_synthetic_fixture'),
  Type.Literal('lab_ingress_observations'),
]);
export type CoverageEvidenceBasis = Static<typeof CoverageEvidenceBasis>;

// Hosted qualifying reads report what normal ingress records were evaluated
// downstream and how many fixture or legacy static simulation replay records
// were excluded from qualifying counts.
export const CoverageObservationScope = Type.Object({
  normal_ingress_records: Type.Integer({ minimum: 0 }),
  fixture_records_excluded: Type.Integer({ minimum: 0 }),
  legacy_simulation_replay_records_excluded: Type.Integer({ minimum: 0 }),
}, Closed);
export type CoverageObservationScope = Static<typeof CoverageObservationScope>;

// One resolved detection that justifies an observed_and_detected tactic. It
// carries the pinned release, technique/tactic references, exact citations, the
// persisted source record and the persisted investigation case that links that
// record. It is controlled synthetic lab evidence, not naturally observed
// production activity.
export const CoverageDetection = Type.Object({
  behavior_id: Id,
  behavior_summary: Reason,
  framework: Framework,
  release: Release,
  primary_technique: MappingObjectRef,
  tactic: MappingObjectRef,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 5, uniqueItems: true }),
  observed_fields: Type.Array(Id, { minItems: 1, maxItems: 10, uniqueItems: true }),
  citations: Type.Array(ObservedCitation, { minItems: 1, maxItems: 10 }),
  evidence: Type.Array(ObservedEvidence, { minItems: 1, maxItems: 5 }),
  source_record: Observation,
  linked_case: CaseSnapshot,
  why: Reason,
  evidence_basis: CoverageEvidenceBasis,
}, Closed);
export type CoverageDetection = Static<typeof CoverageDetection>;

export const TacticCoverageView = Type.Object({
  tactic: MappingObjectRef,
  state: CoverageState,
  reason: Reason,
  telemetry_sources: Type.Array(CoverageTelemetrySource, { maxItems: 5 }),
  detections: Type.Array(CoverageDetection, { maxItems: 20 }),
}, Closed);
export type TacticCoverageView = Static<typeof TacticCoverageView>;

// Unsupported proposals stay visible and separate from the tactic state counts.
export const CoverageUnresolvedProposal = Type.Object({
  behavior_id: Id,
  mapping: UnresolvedFrameworkMapping,
}, Closed);
export type CoverageUnresolvedProposal = Static<typeof CoverageUnresolvedProposal>;

// A resolved mapping that lacks a verified persisted case and source-record
// link stays visible and separate from the tactic state counts.
export const CoverageUnlinkedReason = Type.Union([
  Type.Literal('case_link_missing'),
  Type.Literal('case_not_found'),
  Type.Literal('case_evidence_mismatch'),
  Type.Literal('source_record_mismatch'),
]);
export type CoverageUnlinkedReason = Static<typeof CoverageUnlinkedReason>;

export const CoverageUnlinkedMapping = Type.Object({
  behavior_id: Id,
  mapping: ResolvedFrameworkMapping,
  reason: CoverageUnlinkedReason,
}, Closed);
export type CoverageUnlinkedMapping = Static<typeof CoverageUnlinkedMapping>;

export const CoverageCounts = Type.Object({
  observed_and_detected: Type.Integer({ minimum: 0 }),
  telemetry_present_no_detection: Type.Integer({ minimum: 0 }),
  not_observable_in_lab: Type.Integer({ minimum: 0 }),
  no_evidence_yet: Type.Integer({ minimum: 0 }),
}, Closed);
export type CoverageCounts = Static<typeof CoverageCounts>;

export const FrameworkCoverageView = Type.Object({
  framework: Framework,
  catalog: CatalogPinView,
  tactic_count: Type.Integer({ minimum: 1, maximum: 16 }),
  minimum_target: Type.Union([Type.Integer({ minimum: 1, maximum: 100 }), Type.Null()]),
  target_note: Reason,
  counts: CoverageCounts,
  observed_and_detected_tactics: Type.Array(CatalogObjectId, { uniqueItems: true }),
  tactics: Type.Array(TacticCoverageView, { minItems: 1, maxItems: 16 }),
  unresolved_proposals: Type.Array(CoverageUnresolvedProposal, { maxItems: 40 }),
  unlinked_mappings: Type.Array(CoverageUnlinkedMapping, { maxItems: 40 }),
}, Closed);
export type FrameworkCoverageView = Static<typeof FrameworkCoverageView>;

// Read-only local coverage read: two separate framework views, each over the
// pinned catalog's full tactic set. There is no single coverage percentage.
export const CoverageRead = Type.Object({
  v: Version,
  lab_id: Id,
  evidence_basis: CoverageEvidenceBasis,
  observation_scope: Type.Optional(CoverageObservationScope),
  views: Type.Array(FrameworkCoverageView, { minItems: 2, maxItems: 2 }),
}, Closed);
export type CoverageRead = Static<typeof CoverageRead>;

// Query form of the coverage read: framework and technique are required
// together to fetch the verified cases behind one pinned-catalog technique.
export const CoverageTechniqueQuery = Type.Object({
  framework: Framework,
  technique: CatalogObjectId,
}, Closed);
export type CoverageTechniqueQuery = Static<typeof CoverageTechniqueQuery>;

export const CoverageQuery = Type.Union([
  Type.Object({}, Closed),
  CoverageTechniqueQuery,
]);
export type CoverageQuery = Static<typeof CoverageQuery>;

// Read-only answer for the technique query. Each entry in `cases` is the exact
// persisted CaseRead returned by GET /api/v1/cases/:id. Only verified linked
// detections contribute; unresolved, unlinked or unrelated mappings contribute
// no case. A technique outside the framework's pinned catalog has no reference
// and returns an empty case list.
export const CoverageTechniqueCasesRead = Type.Object({
  v: Version,
  lab_id: Id,
  evidence_basis: CoverageEvidenceBasis,
  framework: Framework,
  release: Release,
  technique: Type.Union([MappingObjectRef, Type.Null()]),
  cases: Type.Array(CaseRead, { maxItems: 40 }),
}, Closed);
export type CoverageTechniqueCasesRead = Static<typeof CoverageTechniqueCasesRead>;
