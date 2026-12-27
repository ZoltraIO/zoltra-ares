import { Type, type Static } from '@sinclair/typebox';
import { Id, NativeObservationRecord } from './v1.js';
import { CatalogObjectId, Framework, FrameworkMappingView, ObservedField } from './p07.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });
const Reason = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const NonBlank = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const Operation = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$' });
const ActorKind = Type.Union([Type.Literal('human'), Type.Literal('service'), Type.Literal('unknown')]);

// ---------- P19 predicate reconciliation ----------

export const ReconciliationClassification = Type.Union([
  Type.Literal('source_absent'),
  Type.Literal('missing_field'),
  Type.Literal('incompatible_predicate'),
  Type.Literal('disconnected_consumer'),
]);
export type ReconciliationClassification = Static<typeof ReconciliationClassification>;

export const DeployedOperation = Type.Object({
  source: Id,
  operation: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  mode: Type.Union([Type.Literal('exact'), Type.Literal('prefix')]),
}, Closed);
export type DeployedOperation = Static<typeof DeployedOperation>;

export const ReconciliationMatchField = Type.Object({
  field: Id,
  value: Reason,
}, Closed);

export const ReconciliationGap = Type.Object({
  kind: Type.Union([
    Type.Literal('source'), Type.Literal('operation'), Type.Literal('field'),
    Type.Literal('predicate_semantics'), Type.Literal('consumer'),
  ]),
  name: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
}, Closed);
export type ReconciliationGap = Static<typeof ReconciliationGap>;

export const P19ReconciliationRow = Type.Object({
  behavior_id: Id,
  framework: Framework,
  technique_id: CatalogObjectId,
  tactic_id: CatalogObjectId,
  source: Id,
  match: Type.Array(ReconciliationMatchField, { minItems: 1, maxItems: 10 }),
  classification: ReconciliationClassification,
  deployed_source_present: Type.Boolean(),
  deployed_operations: Type.Array(DeployedOperation, { maxItems: 20 }),
  gaps: Type.Array(ReconciliationGap, { minItems: 1, maxItems: 10 }),
  detail: Reason,
}, Closed);
export type P19ReconciliationRow = Static<typeof P19ReconciliationRow>;

export const P19ReconciliationCounts = Type.Object({
  source_absent: Type.Integer({ minimum: 0 }),
  missing_field: Type.Integer({ minimum: 0 }),
  incompatible_predicate: Type.Integer({ minimum: 0 }),
  disconnected_consumer: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
}, Closed);

export const P19ReconciliationRead = Type.Object({
  v: Version,
  counts: P19ReconciliationCounts,
  rows: Type.Array(P19ReconciliationRow, { minItems: 19, maxItems: 19 }),
}, Closed);
export type P19ReconciliationRead = Static<typeof P19ReconciliationRead>;

// ---------- P19 signals: work trace, settlement integrity, delegated scope ----------

export const P19SignalKind = Type.Union([
  Type.Literal('work_trace_missing_link'),
  Type.Literal('settlement_integrity_anomaly'),
  Type.Literal('out_of_assignment_operation'),
]);
export type P19SignalKind = Static<typeof P19SignalKind>;

export const P19SignalClassification = Type.Union([
  Type.Literal('trace_incomplete'),
  Type.Literal('operational_integrity'),
  Type.Literal('out_of_assignment_policy_denied_prevented'),
  Type.Literal('out_of_assignment_tool_failure'),
  Type.Literal('out_of_assignment_allowed_unexpected_with_effect'),
  Type.Literal('out_of_assignment_pending'),
]);
export type P19SignalClassification = Static<typeof P19SignalClassification>;

export const P19EvidenceBasis = Type.Union([
  Type.Literal('normal_ingress'),
  Type.Literal('controlled_example'),
]);
export type P19EvidenceBasis = Static<typeof P19EvidenceBasis>;

export const P19SignalFinding = Type.Object({
  finding_id: Id,
  kind: P19SignalKind,
  classification: P19SignalClassification,
  title: Reason,
  summary: Reason,
  org_id: Id,
  occurred_at: Time,
  primary_observation_ref: Id,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 10, uniqueItems: true }),
  source_refs: Type.Array(NonBlank, { minItems: 1, maxItems: 10, uniqueItems: true }),
  actor: Type.Union([Id, Type.Null()]),
  actor_kind: ActorKind,
  rule_reason: Reason,
  work_item_ref: Type.Optional(Id),
  request_ref: Type.Optional(Id),
  work_step_ref: Type.Optional(Id),
  payment_ref: Type.Optional(Id),
  invoice_ref: Type.Optional(Id),
  agent_ref: Type.Optional(Id),
  assignment_ref: Type.Optional(Id),
  tool_name: Type.Optional(NonBlank),
  assignment_status: Type.Optional(Id),
  effect_ref: Type.Optional(Id),
  linked_case_ids: Type.Array(Id, { maxItems: 20, uniqueItems: true }),
  reported: Type.Boolean(),
  evidence_basis: P19EvidenceBasis,
}, Closed);
export type P19SignalFinding = Static<typeof P19SignalFinding>;

export const P19QueueTransitionView = Type.Object({
  ref: Id,
  source_ref: NonBlank,
  org_id: Id,
  work_item_ref: Id,
  queue_state: Id,
  occurred_at: Time,
  actor: Type.Union([Id, Type.Null()]),
  actor_kind: ActorKind,
}, Closed);
export type P19QueueTransitionView = Static<typeof P19QueueTransitionView>;

export const P19SettlementStepView = Type.Object({
  ref: Id,
  source_ref: NonBlank,
  seq: Type.Integer({ minimum: 0 }),
  operation: Operation,
  step_ref: Id,
  occurred_at: Time,
  payment_status: Id,
  settlement_status: Id,
  workflow_status: Id,
  erp_mirror_status: Id,
  needs_reconciliation: Id,
  invoice_ref: Type.Optional(Id),
}, Closed);
export type P19SettlementStepView = Static<typeof P19SettlementStepView>;

export const P19SettlementSequenceView = Type.Object({
  org_id: Id,
  payment_ref: Id,
  invoice_ref: Type.Optional(Id),
  anomaly: Type.Boolean(),
  steps: Type.Array(P19SettlementStepView, { minItems: 1, maxItems: 100 }),
}, Closed);
export type P19SettlementSequenceView = Static<typeof P19SettlementSequenceView>;

export const P19UnknownScopeView = Type.Object({
  ref: Id,
  source_ref: NonBlank,
  org_id: Id,
  agent_ref: Type.Optional(Id),
  tool_name: NonBlank,
  occurred_at: Time,
  detail: Reason,
}, Closed);
export type P19UnknownScopeView = Static<typeof P19UnknownScopeView>;

export const P19SignalStatus = Type.Union([
  Type.Literal('observed_and_reported'),
  Type.Literal('detected_unreported'),
  Type.Literal('detectable_not_observed'),
  Type.Literal('unavailable'),
]);
export type P19SignalStatus = Static<typeof P19SignalStatus>;

export const P19SignalAvailability = Type.Object({
  kind: P19SignalKind,
  status: P19SignalStatus,
  required_source: Type.Union([Id, Type.Null()]),
  required_operations: Type.Array(NonBlank, { maxItems: 10 }),
  required_fields: Type.Array(Id, { maxItems: 20, uniqueItems: true }),
  discovered_normal_findings: Type.Integer({ minimum: 0 }),
  reported_normal_findings: Type.Integer({ minimum: 0 }),
  controlled_example_findings: Type.Integer({ minimum: 0 }),
  unknown_scope_records: Type.Integer({ minimum: 0 }),
  detail: Reason,
}, Closed);
export type P19SignalAvailability = Static<typeof P19SignalAvailability>;

export const P19ObservationScope = Type.Object({
  normal_ingress_records: Type.Integer({ minimum: 0 }),
  controlled_example_records_excluded: Type.Integer({ minimum: 0 }),
  fixture_or_replay_records_excluded: Type.Integer({ minimum: 0 }),
}, Closed);
export type P19ObservationScope = Static<typeof P19ObservationScope>;

export const P19SignalCounts = Type.Object({
  discovered_normal_findings: Type.Integer({ minimum: 0 }),
  reported_normal_findings: Type.Integer({ minimum: 0 }),
  controlled_example_findings: Type.Integer({ minimum: 0 }),
  unknown_scope_records: Type.Integer({ minimum: 0 }),
}, Closed);

export const P19SignalsRead = Type.Object({
  v: Version,
  lab_id: Id,
  evidence_basis: Type.Literal('lab_ingress_observations'),
  framework_coverage_note: Reason,
  observation_scope: P19ObservationScope,
  counts: P19SignalCounts,
  signals: Type.Array(P19SignalAvailability, { minItems: 3, maxItems: 3 }),
  findings: Type.Array(P19SignalFinding, { maxItems: 100 }),
  controlled_example_findings: Type.Array(P19SignalFinding, { maxItems: 100 }),
  queue_transitions: Type.Array(P19QueueTransitionView, { maxItems: 100 }),
  settlement_sequences: Type.Array(P19SettlementSequenceView, { maxItems: 100 }),
  unknown_scope: Type.Array(P19UnknownScopeView, { maxItems: 100 }),
}, Closed);
export type P19SignalsRead = Static<typeof P19SignalsRead>;

// ---------- P19 controlled defensive examples ----------

export const P19ControlledExampleInput = Type.Object({
  v: Version,
  request_id: Id,
  record: NativeObservationRecord,
}, Closed);
export type P19ControlledExampleInput = Static<typeof P19ControlledExampleInput>;

export const P19ControlledExampleAck = Type.Object({
  v: Version,
  observation_ref: Id,
  duplicate: Type.Boolean(),
  excluded_from_coverage_counts: Type.Literal(true),
}, Closed);
export type P19ControlledExampleAck = Static<typeof P19ControlledExampleAck>;

// ---------- P19B: common investigation sequence lifecycle ----------

export const P19SequenceKind = Type.Union([
  Type.Literal('work_trace'),
  Type.Literal('settlement'),
  Type.Literal('delegated_effect'),
  Type.Literal('out_of_assignment_read'),
  Type.Literal('capability_probe'),
]);
export type P19SequenceKind = Static<typeof P19SequenceKind>;

export const P19SequenceState = Type.Union([
  Type.Literal('correlated'),
  Type.Literal('split'),
  Type.Literal('withdrawn'),
]);
export type P19SequenceState = Static<typeof P19SequenceState>;

export const P19SequenceCompleteness = Type.Union([
  Type.Literal('complete'),
  Type.Literal('incomplete'),
  Type.Literal('not_applicable'),
]);
export type P19SequenceCompleteness = Static<typeof P19SequenceCompleteness>;

export const P19SequenceRole = Type.Union([
  Type.Literal('work_step'),
  Type.Literal('product_request'),
  Type.Literal('queue_transition'),
  Type.Literal('settlement_step'),
  Type.Literal('assignment'),
  Type.Literal('tool_decision'),
  Type.Literal('erp_effect'),
]);
export type P19SequenceRole = Static<typeof P19SequenceRole>;

export const P19SequenceCertainty = Type.Union([
  Type.Literal('known'),
  Type.Literal('inferred'),
  Type.Literal('uncertain'),
]);
export type P19SequenceCertainty = Static<typeof P19SequenceCertainty>;

export const P19SequenceContributor = Type.Object({
  order: Type.Integer({ minimum: 1, maximum: 200 }),
  observation_ref: Id,
  native_id: Id,
  source: Id,
  source_ref: NonBlank,
  operation: Operation,
  result: Type.String({ minLength: 1, maxLength: 80, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$' }),
  source_revision: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  occurred_at: Time,
  received_at: Time,
  actor: Type.Union([Id, Type.Null()]),
  actor_kind: ActorKind,
  org_id: Id,
  role: P19SequenceRole,
  certainty: P19SequenceCertainty,
  certainty_basis: Reason,
  late_arrival: Type.Boolean(),
  key_fields: Type.Array(ObservedField, { maxItems: 12 }),
}, Closed);
export type P19SequenceContributor = Static<typeof P19SequenceContributor>;

export const P19SequenceIdentity = Type.Object({
  work_item_ref: Type.Optional(Id),
  request_ref: Type.Optional(Id),
  payment_ref: Type.Optional(Id),
  agent_ref: Type.Optional(Id),
  assignment_ref: Type.Optional(Id),
  invoice_ref: Type.Optional(Id),
  target_ref: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' })),
}, Closed);
export type P19SequenceIdentity = Static<typeof P19SequenceIdentity>;

export const P19SequenceContradiction = Type.Object({
  reason: Id,
  detail: Reason,
  observation_refs: Type.Array(Id, { minItems: 1, maxItems: 10, uniqueItems: true }),
}, Closed);
export type P19SequenceContradiction = Static<typeof P19SequenceContradiction>;

export const P19SequenceMappingStatus = Type.Union([
  Type.Literal('resolved'),
  Type.Literal('unresolved'),
  Type.Literal('not_applicable'),
]);
export type P19SequenceMappingStatus = Static<typeof P19SequenceMappingStatus>;

// Recorded qualification of a saved sequence revision. `reported` only says an
// evidence ref is linked to a case; `qualification` records whether that
// revision actually met the qualifying coverage predicate when it was saved
// (after any same-transaction case attachment). Legacy rows saved before this
// fact existed keep `unknown` and are never rewritten.
export const P19SequenceQualification = Type.Union([
  Type.Literal('qualified'),
  Type.Literal('unqualified'),
  Type.Literal('unknown'),
]);
export type P19SequenceQualification = Static<typeof P19SequenceQualification>;

// A decisive reversal is revision provenance, never a positive match and never
// an attached detection. `link_state` and per-case `link_state` say explicitly
// whether the reversing record is on the same linked case, withheld by the
// correlated-only attach boundary, blocked by the 20-ref case cap, or missing
// because the linked case row is gone.
export const P19ReversalLinkState = Type.Union([
  Type.Literal('on_case'),
  Type.Literal('not_attached'),
  Type.Literal('case_evidence_capped'),
  Type.Literal('case_missing'),
  Type.Literal('no_linked_case'),
]);
export type P19ReversalLinkState = Static<typeof P19ReversalLinkState>;

export const P19ReversalCaseLink = Type.Object({
  case_id: Id,
  link_state: P19ReversalLinkState,
  case_refs_count: Type.Integer({ minimum: 0, maximum: 200 }),
  missing_refs: Type.Array(Id, { maxItems: 20 }),
}, Closed);
export type P19ReversalCaseLink = Static<typeof P19ReversalCaseLink>;

export const P19SequenceReversalProvenance = Type.Object({
  reason: Id,
  detail: Reason,
  effect_ref: Id,
  reversal_ref: Id,
  reversal_occurred_at: Time,
  reversal_received_at: Time,
  reversal_late_arrival: Type.Boolean(),
  link_state: P19ReversalLinkState,
  case_links: Type.Array(P19ReversalCaseLink, { maxItems: 20 }),
}, Closed);
export type P19SequenceReversalProvenance = Static<typeof P19SequenceReversalProvenance>;

export const P19SequenceView = Type.Object({
  sequence_id: Id,
  kind: P19SequenceKind,
  org_id: Id,
  title: Reason,
  summary: Reason,
  state: P19SequenceState,
  completeness: P19SequenceCompleteness,
  classification: Id,
  identity: P19SequenceIdentity,
  observed_order: Type.Array(P19SequenceContributor, { minItems: 1, maxItems: 100 }),
  known: Type.Array(Reason, { maxItems: 10 }),
  inferred: Type.Array(Reason, { maxItems: 10 }),
  uncertain: Type.Array(Reason, { maxItems: 10 }),
  contradictions: Type.Array(P19SequenceContradiction, { maxItems: 10 }),
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  source_refs: Type.Array(NonBlank, { minItems: 1, maxItems: 20, uniqueItems: true }),
  linked_case_ids: Type.Array(Id, { maxItems: 20, uniqueItems: true }),
  reported: Type.Boolean(),
  mappings: Type.Array(FrameworkMappingView, { maxItems: 2 }),
  mapping_status: P19SequenceMappingStatus,
  rule_id: Id,
  rule_revision: Id,
  revision: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  pending_sync: Type.Boolean(),
  reversal_provenance: Type.Optional(P19SequenceReversalProvenance),
}, Closed);
export type P19SequenceView = Static<typeof P19SequenceView>;

export const P19SequenceRevisionView = Type.Object({
  ...P19SequenceView.properties,
  recorded_by: Id,
  recorded_at: Time,
  sync_reason: Reason,
  qualification: P19SequenceQualification,
}, Closed);
export type P19SequenceRevisionView = Static<typeof P19SequenceRevisionView>;

export const P19SequenceCounts = Type.Object({
  sequences: Type.Integer({ minimum: 0 }),
  correlated: Type.Integer({ minimum: 0 }),
  split: Type.Integer({ minimum: 0 }),
  withdrawn: Type.Integer({ minimum: 0 }),
  mapped: Type.Integer({ minimum: 0 }),
  reported: Type.Integer({ minimum: 0 }),
}, Closed);
export type P19SequenceCounts = Static<typeof P19SequenceCounts>;

const Cursor = Type.String({ minLength: 1, maxLength: 512, pattern: '^[A-Za-z0-9_-]+$' });

// Scoped lookup and continuation for the read-only sequence view. `case_id`
// filters to sequences linked to that same-lab case by evidence ref before any
// page limit is applied; `limit` stays a decimal string (1..100) because query
// values are strings; `cursor` is the opaque `next_cursor` of a prior page.
export const P19SequencesQuery = Type.Object({
  case_id: Type.Optional(Id),
  limit: Type.Optional(Type.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
  cursor: Type.Optional(Cursor),
}, Closed);
export type P19SequencesQuery = Static<typeof P19SequencesQuery>;

export const P19SequencesPage = Type.Object({
  case_id: Type.Union([Id, Type.Null()]),
  limit: Type.Integer({ minimum: 1, maximum: 100 }),
  returned: Type.Integer({ minimum: 0, maximum: 100 }),
  total: Type.Integer({ minimum: 0 }),
  truncated: Type.Boolean(),
  next_cursor: Type.Union([Cursor, Type.Null()]),
}, Closed);
export type P19SequencesPage = Static<typeof P19SequencesPage>;

export const P19SequencesHistoryPage = Type.Object({
  returned: Type.Integer({ minimum: 0, maximum: 200 }),
  total: Type.Integer({ minimum: 0 }),
  truncated: Type.Boolean(),
}, Closed);
export type P19SequencesHistoryPage = Static<typeof P19SequencesHistoryPage>;

export const P19SequencesRead = Type.Object({
  v: Version,
  lab_id: Id,
  evidence_basis: Type.Literal('lab_ingress_observations'),
  framework_coverage_note: Reason,
  observation_scope: P19ObservationScope,
  counts: P19SequenceCounts,
  sequences: Type.Array(P19SequenceView, { maxItems: 100 }),
  history: Type.Array(P19SequenceRevisionView, { maxItems: 200 }),
  page: P19SequencesPage,
  history_page: P19SequencesHistoryPage,
}, Closed);
export type P19SequencesRead = Static<typeof P19SequencesRead>;

export const P19SequenceSyncInput = Type.Object({ v: Version }, Closed);
export type P19SequenceSyncInput = Static<typeof P19SequenceSyncInput>;

export const P19SequenceRevisionAck = Type.Object({
  sequence_id: Id,
  revision: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  state: P19SequenceState,
  classification: Id,
}, Closed);
export type P19SequenceRevisionAck = Static<typeof P19SequenceRevisionAck>;

export const P19SequenceAttachment = Type.Object({
  sequence_id: Id,
  case_id: Id,
  evidence_ref: Id,
  case_revision: Type.Integer({ minimum: 1, maximum: 2147483647 }),
}, Closed);
export type P19SequenceAttachment = Static<typeof P19SequenceAttachment>;

export const P19SequenceUpdatedCase = Type.Object({
  case_id: Id,
  revision: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  attached_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
}, Closed);
export type P19SequenceUpdatedCase = Static<typeof P19SequenceUpdatedCase>;

export const P19SequenceSyncAck = Type.Object({
  v: Version,
  lab_id: Id,
  evaluated_sequences: Type.Integer({ minimum: 0 }),
  created_revisions: Type.Integer({ minimum: 0 }),
  unchanged_sequences: Type.Integer({ minimum: 0 }),
  sequence_revisions: Type.Array(P19SequenceRevisionAck, { maxItems: 100 }),
  attached_evidence: Type.Array(P19SequenceAttachment, { maxItems: 200 }),
  cases_updated: Type.Array(P19SequenceUpdatedCase, { maxItems: 50 }),
}, Closed);
export type P19SequenceSyncAck = Static<typeof P19SequenceSyncAck>;
