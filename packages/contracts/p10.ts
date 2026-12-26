import { Type, type Static } from '@sinclair/typebox';
import { CaseSnapshot, Id } from './v1.js';
import { CatalogObjectId, Framework, Release } from './p07.js';
import {
  ActionStatus, Capability, PauseRecord, PauseStateView, StandingGrant, TargetRef,
} from './p08.js';
import { WorkflowStatus } from './p09.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });
const Revision = Type.Integer({ minimum: 0, maximum: 2147483647 });
const PositiveRevision = Type.Integer({ minimum: 1, maximum: 2147483647 });
const Reason = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const Text = (max: number) => Type.String({ minLength: 1, maxLength: max, pattern: '\\S' });
const Code = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
const StateCode = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
const CaseStatus = Type.Union([Type.Literal('open'), Type.Literal('resolved')]);

// ---------- Live takeover ----------

export const TakeoverInput = Type.Object({
  v: Version, request_id: Id, expected_revision: Revision,
  kind: Type.Literal('takeover'), reason: Reason,
}, Closed);
export type TakeoverInput = Static<typeof TakeoverInput>;

export const TakeoverRecord = Type.Object({
  takeover_id: Id, case_id: Id, taken_over_by: Id, recorded_at: Time,
  previous_owner: Id, case_revision: Revision, reason: Reason,
}, Closed);
export type TakeoverRecord = Static<typeof TakeoverRecord>;

export const TakeoverView = Type.Object({
  v: Version, lab_id: Id,
  case: CaseSnapshot, pause: PauseRecord, takeover: TakeoverRecord,
}, Closed);
export type TakeoverView = Static<typeof TakeoverView>;

// ---------- Grant revision history ----------

export const GrantChangeKind = Type.Union([
  Type.Literal('created'), Type.Literal('revised'),
  Type.Literal('revoked'), Type.Literal('restored'),
]);
export type GrantChangeKind = Static<typeof GrantChangeKind>;

export const GrantRevisionView = Type.Object({
  revision: PositiveRevision, change_kind: GrantChangeKind, author: Id,
  recorded_at: Time, grant: StandingGrant,
}, Closed);
export type GrantRevisionView = Static<typeof GrantRevisionView>;

export const GrantHistoryRead = Type.Object({
  v: Version, lab_id: Id, grant_id: Id,
  revisions: Type.Array(GrantRevisionView, { maxItems: 200 }),
}, Closed);
export type GrantHistoryRead = Static<typeof GrantHistoryRead>;

// ---------- Precedent ("save context") ----------

const Identity = Type.String({ minLength: 1, maxLength: 140, pattern: '^\\S+$' });
const Operation = Capability;
// A restriction may only ask for changes the dispatch path enforces against the
// real grant: removing allowed targets, lowering limit.max_amount, moving
// valid_from later or valid_until earlier. `exclusions_add` is accepted by the
// schema so the service can refuse it explicitly with restriction_not_enforceable
// instead of silently recording authority that dispatch ignores.
const PrecedentRestriction = Type.Object({
  grant_id: Id,
  remove_targets: Type.Optional(Type.Array(TargetRef, { minItems: 1, maxItems: 1, uniqueItems: true })),
  max_amount: Type.Optional(Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  valid_from: Type.Optional(Time),
  valid_until: Type.Optional(Time),
  exclusions_add: Type.Optional(Type.Array(StateCode, { minItems: 1, maxItems: 12, uniqueItems: true })),
}, Closed);
export type PrecedentRestriction = Static<typeof PrecedentRestriction>;

const PrecedentFields = {
  instruction: Text(400),
  org_id: Id,
  identities: Type.Array(Identity, { maxItems: 12, uniqueItems: true }),
  operation: Operation,
  exception: Text(400),
  valid_from: Time,
  valid_until: Time,
  affected_cases: Type.Array(Id, { maxItems: 50, uniqueItems: true }),
  restriction: Type.Optional(PrecedentRestriction),
};

export const PrecedentPreviewInput = Type.Object({ v: Version, ...PrecedentFields }, Closed);
export type PrecedentPreviewInput = Static<typeof PrecedentPreviewInput>;

export const PrecedentInput = Type.Object({ v: Version, request_id: Id, ...PrecedentFields }, Closed);
export type PrecedentInput = Static<typeof PrecedentInput>;

export const PrecedentRevisionInput = Type.Object({
  v: Version, request_id: Id, expected_revision: PositiveRevision, ...PrecedentFields,
}, Closed);
export type PrecedentRevisionInput = Static<typeof PrecedentRevisionInput>;

export const PrecedentRevokeInput = Type.Object({
  v: Version, request_id: Id, expected_revision: PositiveRevision, reason: Reason,
}, Closed);
export type PrecedentRevokeInput = Static<typeof PrecedentRevokeInput>;

export const PrecedentRestrictionApplied = Type.Object({
  grant_id: Id, from_revision: PositiveRevision, to_revision: PositiveRevision,
}, Closed);
export type PrecedentRestrictionApplied = Static<typeof PrecedentRestrictionApplied>;

export const PrecedentRevocation = Type.Object({
  at: Time, by: Id, reason: Reason,
}, Closed);
export type PrecedentRevocation = Static<typeof PrecedentRevocation>;

export const PrecedentView = Type.Object({
  v: Version, lab_id: Id, precedent_id: Id, revision: PositiveRevision,
  status: Type.Union([Type.Literal('active'), Type.Literal('revoked')]),
  instruction: Text(400), org_id: Id,
  identities: Type.Array(Identity, { maxItems: 12, uniqueItems: true }),
  operation: Operation, exception: Text(400),
  valid_from: Time, valid_until: Time,
  affected_cases: Type.Array(Id, { maxItems: 50, uniqueItems: true }),
  author: Id, created_at: Time, updated_at: Time,
  revoked: Type.Union([PrecedentRevocation, Type.Null()]),
  restrictions_applied: Type.Array(PrecedentRestrictionApplied, { maxItems: 10 }),
  authority_grants_rights: Type.Literal(false),
}, Closed);
export type PrecedentView = Static<typeof PrecedentView>;

export const PrecedentsRead = Type.Object({
  v: Version, lab_id: Id,
  precedents: Type.Array(PrecedentView, { maxItems: 100 }),
}, Closed);
export type PrecedentsRead = Static<typeof PrecedentsRead>;

export const PrecedentRevisionView = Type.Object({
  revision: PositiveRevision, status: Type.Union([Type.Literal('active'), Type.Literal('revoked')]),
  change_kind: Type.Union([Type.Literal('created'), Type.Literal('edited'), Type.Literal('revoked')]),
  author: Id, recorded_at: Time,
  instruction: Text(400), org_id: Id,
  identities: Type.Array(Identity, { maxItems: 12, uniqueItems: true }),
  operation: Operation, exception: Text(400),
  valid_from: Time, valid_until: Time,
  affected_cases: Type.Array(Id, { maxItems: 50, uniqueItems: true }),
  revoked: Type.Union([PrecedentRevocation, Type.Null()]),
  restrictions_applied: Type.Array(PrecedentRestrictionApplied, { maxItems: 10 }),
}, Closed);
export type PrecedentRevisionView = Static<typeof PrecedentRevisionView>;

export const PrecedentHistoryRead = Type.Object({
  v: Version, lab_id: Id, precedent_id: Id,
  revisions: Type.Array(PrecedentRevisionView, { maxItems: 200 }),
}, Closed);
export type PrecedentHistoryRead = Static<typeof PrecedentHistoryRead>;

export const PrecedentCaseSummary = Type.Object({
  case_id: Id, revision: Revision, owner: Id, status: CaseStatus,
  org_id: Id, native_invoice_id: Id,
}, Closed);
export type PrecedentCaseSummary = Static<typeof PrecedentCaseSummary>;

export const PrecedentAuthorityEffect = Type.Object({
  kind: Type.Union([Type.Literal('narrow_grant'), Type.Literal('none')]),
  grant_id: Type.Union([Id, Type.Null()]),
  from_revision: Type.Union([PositiveRevision, Type.Null()]),
  to_revision_preview: Type.Union([PositiveRevision, Type.Null()]),
  targets_removed: Type.Array(TargetRef, { maxItems: 1, uniqueItems: true }),
  max_amount: Type.Union([Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()]),
  valid_from: Type.Union([Time, Type.Null()]),
  valid_until: Type.Union([Time, Type.Null()]),
  narrows_only: Type.Boolean(),
  grants_rights: Type.Literal(false),
  summary: Text(400),
}, Closed);
export type PrecedentAuthorityEffect = Static<typeof PrecedentAuthorityEffect>;

export const PrecedentPreview = Type.Object({
  v: Version, lab_id: Id,
  matching_cases: Type.Array(PrecedentCaseSummary, { maxItems: 100 }),
  authority_effect: PrecedentAuthorityEffect,
  expectation_grants_rights: Type.Literal(false),
}, Closed);
export type PrecedentPreview = Static<typeof PrecedentPreview>;

export const PrecedentCheckInput = Type.Object({
  v: Version, case_id: Id, operation: Operation,
  identities: Type.Array(Identity, { maxItems: 12, uniqueItems: true }),
}, Closed);
export type PrecedentCheckInput = Static<typeof PrecedentCheckInput>;

export const PrecedentMatch = Type.Object({
  precedent_id: Id, revision: PositiveRevision,
  instruction: Text(400), exception: Text(400), matched_reason: Code,
}, Closed);
export type PrecedentMatch = Static<typeof PrecedentMatch>;

export const PrecedentInvalidation = Type.Object({
  precedent_id: Id, revision: PositiveRevision,
  instruction: Text(400), reason: Code, detail: Text(400),
  changed_facts: Type.Array(Code, { maxItems: 8 }),
}, Closed);
export type PrecedentInvalidation = Static<typeof PrecedentInvalidation>;

export const PrecedentMatchView = Type.Object({
  v: Version, lab_id: Id, case_id: Id, operation: Operation,
  matched: Type.Array(PrecedentMatch, { maxItems: 100 }),
  invalidated: Type.Array(PrecedentInvalidation, { maxItems: 100 }),
  grants_rights: Type.Literal(false),
}, Closed);
export type PrecedentMatchView = Static<typeof PrecedentMatchView>;

// ---------- Findings ----------

export const FindingSeverity = Type.Union([
  Type.Literal('informational'), Type.Literal('low'), Type.Literal('medium'),
  Type.Literal('high'), Type.Literal('critical'),
]);
export type FindingSeverity = Static<typeof FindingSeverity>;

// Optional §16C elevation facts recorded on the same immutable finding. Each
// field is supplied explicitly by the author; an omitted field stays unrecorded
// (an open gap) and is never inferred from prose, evidence, the case or the
// author. Existing findings and closed legacy FindingInput clients omit them.
export const FindingTimeWindow = Type.Object({
  start: Time,
  // Null means the end was not recorded when the window was written.
  end: Type.Union([Time, Type.Null()]),
}, Closed);
export type FindingTimeWindow = Static<typeof FindingTimeWindow>;

export const FindingMapping = Type.Object({
  framework: Framework, release: Release,
  technique_id: CatalogObjectId, tactic_id: CatalogObjectId,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 5, uniqueItems: true }),
  why: Reason,
}, Closed);
export type FindingMapping = Static<typeof FindingMapping>;

export const FindingAffectedParty = Type.Object({
  name: Text(200),
  kind: Type.Optional(Text(80)),
  detail: Type.Optional(Text(400)),
}, Closed);
export type FindingAffectedParty = Static<typeof FindingAffectedParty>;

export const FindingResponse = Type.Object({
  summary: Text(1000),
  action_ids: Type.Array(Id, { maxItems: 20, uniqueItems: true }),
}, Closed);
export type FindingResponse = Static<typeof FindingResponse>;

export const FindingObligation = Type.Object({
  summary: Text(400),
  owner_principal_id: Type.Union([Id, Type.Null()]),
  due_at: Type.Union([Time, Type.Null()]),
}, Closed);
export type FindingObligation = Static<typeof FindingObligation>;

const FindingElevationFields = {
  impact: Type.Optional(Text(1000)),
  time_window: Type.Optional(FindingTimeWindow),
  supported_mappings: Type.Optional(Type.Array(FindingMapping, { maxItems: 8 })),
  affected_parties: Type.Optional(Type.Array(FindingAffectedParty, { maxItems: 20 })),
  response: Type.Optional(FindingResponse),
  remaining_obligations: Type.Optional(Type.Array(FindingObligation, { maxItems: 10 })),
  owner_principal_id: Type.Optional(Id),
};

export const FindingInput = Type.Object({
  v: Version, request_id: Id,
  subject: Text(300), observed_behavior: Text(1000), severity: FindingSeverity,
  why: Text(1000), contrary_evidence: Type.Array(Text(500), { maxItems: 10 }),
  uncertainty: Text(600),
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  ...FindingElevationFields,
}, Closed);
export type FindingInput = Static<typeof FindingInput>;

const FindingV1Prefix = {
  v: Version, lab_id: Id, finding_id: Id, case_id: Id,
  subject: Text(300), observed_behavior: Text(1000), severity: FindingSeverity,
  why: Text(1000), contrary_evidence: Type.Array(Text(500), { maxItems: 10 }),
  uncertainty: Text(600),
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
};
const FindingV1Suffix = {
  authored_by: Id, recorded_at: Time,
  corrects_finding_id: Type.Union([Id, Type.Null()]),
  correction_ids: Type.Array(Id, { maxItems: 100 }),
};

// Original closed Finding shape kept by existing manual v1 reads. Elevation
// facts stay on FindingView and the stored record; manual reads project to
// this shape so old exact-key clients can read mixed legacy/elevated histories.
export const FindingV1View = Type.Object({ ...FindingV1Prefix, ...FindingV1Suffix }, Closed);
export type FindingV1View = Static<typeof FindingV1View>;

export const FindingView = Type.Object({
  ...FindingV1Prefix,
  ...FindingElevationFields,
  ...FindingV1Suffix,
}, Closed);
export type FindingView = Static<typeof FindingView>;

export const FindingsRead = Type.Object({
  v: Version, lab_id: Id, case_id: Id,
  findings: Type.Array(FindingView, { maxItems: 100 }),
}, Closed);
export type FindingsRead = Static<typeof FindingsRead>;

export const FindingsReadV1 = Type.Object({
  v: Version, lab_id: Id, case_id: Id,
  findings: Type.Array(FindingV1View, { maxItems: 100 }),
}, Closed);
export type FindingsReadV1 = Static<typeof FindingsReadV1>;

// ---------- Shared chat ----------

export const ChatMessageInput = Type.Object({
  v: Version, request_id: Id, case_id: Id,
  body: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  object_ref: Type.Optional(Id),
}, Closed);
export type ChatMessageInput = Static<typeof ChatMessageInput>;

export const ChatMessageView = Type.Object({
  v: Version, lab_id: Id, message_id: Id, case_id: Id, thread_case_id: Id,
  author_id: Id, body: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  object_ref: Type.Union([Id, Type.Null()]),
  kind: Type.Literal('message'),
  can_approve: Type.Literal(false),
  created_at: Time,
}, Closed);
export type ChatMessageView = Static<typeof ChatMessageView>;

export const ConversationQuery = Type.Object({
  case_id: Id,
  object_ref: Type.Optional(Id),
}, Closed);
export type ConversationQuery = Static<typeof ConversationQuery>;

export const ConversationRead = Type.Object({
  v: Version, lab_id: Id, case_id: Id, principal_id: Id,
  messages: Type.Array(ChatMessageView, { maxItems: 200 }),
  draft: Type.Union([Type.Object({
    object_ref: Id, draft_revision: PositiveRevision, base_revision: Revision,
    body: Type.Record(Type.String({ minLength: 1, maxLength: 60 }),
      Type.Union([Type.String({ maxLength: 4000 }), Type.Number(), Type.Boolean(), Type.Null()])),
    updated_at: Time, object_changed: Type.Boolean(),
  }, Closed), Type.Null()]),
  scope_change_is_explicit: Type.Literal(true),
}, Closed);
export type ConversationRead = Static<typeof ConversationRead>;

// ---------- Drafts (decision reason, finding, chat) ----------

export const DraftObjectKind = Type.Union([
  Type.Literal('action_decision'), Type.Literal('finding'), Type.Literal('chat'),
]);
export type DraftObjectKind = Static<typeof DraftObjectKind>;

export const DraftBody = Type.Record(
  Type.String({ minLength: 1, maxLength: 60 }),
  Type.Union([Type.String({ maxLength: 4000 }), Type.Number(), Type.Boolean(), Type.Null()]),
);
export type DraftBody = Static<typeof DraftBody>;

export const DraftInput = Type.Object({
  v: Version, request_id: Id, case_id: Id,
  object_kind: DraftObjectKind, object_ref: Id,
  expected_draft_revision: Revision,
  base_revision: Revision,
  body: DraftBody,
}, Closed);
export type DraftInput = Static<typeof DraftInput>;

export const DraftView = Type.Object({
  v: Version, lab_id: Id, case_id: Id, object_kind: DraftObjectKind, object_ref: Id,
  draft_revision: PositiveRevision, base_revision: Revision,
  body: DraftBody, updated_by: Id, updated_at: Time,
  object_changed: Type.Boolean(),
  current_object_revision: Type.Union([Revision, Type.Null()]),
}, Closed);
export type DraftView = Static<typeof DraftView>;

export const DraftsQuery = Type.Object({
  case_id: Type.Optional(Id),
  object_kind: Type.Optional(DraftObjectKind),
  object_ref: Type.Optional(Id),
}, Closed);
export type DraftsQuery = Static<typeof DraftsQuery>;

export const DraftsRead = Type.Object({
  v: Version, lab_id: Id,
  drafts: Type.Array(DraftView, { maxItems: 100 }),
}, Closed);
export type DraftsRead = Static<typeof DraftsRead>;

// ---------- Shift handoff ----------

export const HandoffOpenCase = Type.Object({
  case_id: Id, revision: Revision, owner: Id, status: CaseStatus,
  org_id: Id, native_invoice_id: Id, opened_at: Time,
}, Closed);
export type HandoffOpenCase = Static<typeof HandoffOpenCase>;

export const HandoffWaitingDecision = Type.Object({
  action_id: Id, case_id: Id, capability: Capability,
  status: Type.Literal('awaiting_decision'),
  revision: PositiveRevision, requested_at: Time, requested_by: Id,
}, Closed);
export type HandoffWaitingDecision = Static<typeof HandoffWaitingDecision>;

export const HandoffReconciliation = Type.Object({
  business_payment_ref: Id, case_id: Type.Union([Id, Type.Null()]), org_id: Id,
  amount_minor: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  currency: Type.Literal('USD'),
  workflow_status: WorkflowStatus,
  reconciliation_reason: Type.Union([Text(120), Type.Null()]),
  updated_at: Time,
}, Closed);
export type HandoffReconciliation = Static<typeof HandoffReconciliation>;

export const HandoffNextCheck = Type.Object({
  case_id: Id,
  summary: Text(400),
  owner_principal_id: Id,
  due_at: Time,
}, Closed);
export type HandoffNextCheck = Static<typeof HandoffNextCheck>;

const HandoffNextChecks = Type.Optional(
  Type.Array(HandoffNextCheck, { maxItems: 20 }),
);

// Optional structured brief for one open case in the same handoff snapshot.
// The analyst's text fields are stored exactly as supplied; last_effect and
// last_effect_at are both recorded or both null, and decision_ids/source_refs
// must name records linked to that exact case in the same lab.
export const HandoffBrief = Type.Object({
  case_id: Id,
  question: Text(400),
  last_effect: Type.Union([Text(1000), Type.Null()]),
  last_effect_at: Type.Union([Time, Type.Null()]),
  risk: Text(1000),
  unknowns: Text(1000),
  decision_ids: Type.Array(Id, { maxItems: 20 }),
  recommendation: Text(1000),
  source_refs: Type.Array(Id, { maxItems: 20 }),
}, Closed);
export type HandoffBrief = Static<typeof HandoffBrief>;

const HandoffBriefs = Type.Optional(
  Type.Array(HandoffBrief, { maxItems: 100 }),
);

export const HandoffInput = Type.Object({
  v: Version, request_id: Id, receiver_principal_id: Id,
  notes: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  next_checks: HandoffNextChecks,
  brief: HandoffBriefs,
}, Closed);
export type HandoffInput = Static<typeof HandoffInput>;

export const HandoffAckInput = Type.Object({
  v: Version, request_id: Id,
}, Closed);
export type HandoffAckInput = Static<typeof HandoffAckInput>;

export const HandoffAcknowledgement = Type.Object({
  acknowledged_by: Id, acknowledged_at: Time,
}, Closed);
export type HandoffAcknowledgement = Static<typeof HandoffAcknowledgement>;

const HandoffV1Fields = {
  v: Version, lab_id: Id, handoff_id: Id,
  created_by: Id, receiver_principal_id: Id, created_at: Time,
  open_cases: Type.Array(HandoffOpenCase, { maxItems: 100 }),
  waiting_decisions: Type.Array(HandoffWaitingDecision, { maxItems: 100 }),
  pauses: PauseStateView,
  active_grants: Type.Array(StandingGrant, { maxItems: 100 }),
  unresolved_reconciliations: Type.Array(HandoffReconciliation, { maxItems: 100 }),
  notes: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  acknowledged: Type.Boolean(),
  acknowledgement: Type.Union([HandoffAcknowledgement, Type.Null()]),
};

// Original closed handoff shape kept by existing manual v1 reads. Structured
// next-check and per-case brief facts stay on HandoffView and the stored record;
// manual v1 routes project handoffs so old exact-key clients can read mixed
// histories.
export const HandoffV1View = Type.Object(HandoffV1Fields, Closed);
export type HandoffV1View = Static<typeof HandoffV1View>;

export const HandoffView = Type.Object({
  ...HandoffV1Fields,
  next_checks: HandoffNextChecks,
  brief: HandoffBriefs,
}, Closed);
export type HandoffView = Static<typeof HandoffView>;

export const HandoffsRead = Type.Object({
  v: Version, lab_id: Id,
  handoffs: Type.Array(HandoffView, { maxItems: 100 }),
}, Closed);
export type HandoffsRead = Static<typeof HandoffsRead>;

export const HandoffsReadV1 = Type.Object({
  v: Version, lab_id: Id,
  handoffs: Type.Array(HandoffV1View, { maxItems: 100 }),
}, Closed);
export type HandoffsReadV1 = Static<typeof HandoffsReadV1>;

// Case-history linkage for a handoff whose stored next check names this exact
// case. Snapshot open_cases membership, notes and other cases' checks never
// create a link. Creator, receiver, acknowledgement and the recorded check stay
// separate facts; the receiver is never assumed to own the next check.
export const CaseHandoffNextCheck = Type.Object({
  handoff_id: Id,
  created_by: Id,
  receiver_principal_id: Id,
  created_at: Time,
  acknowledged: Type.Boolean(),
  acknowledgement: Type.Union([HandoffAcknowledgement, Type.Null()]),
  next_check: HandoffNextCheck,
}, Closed);
export type CaseHandoffNextCheck = Static<typeof CaseHandoffNextCheck>;

export const CaseHandoffNextChecksRead = Type.Object({
  v: Version, lab_id: Id, case_id: Id,
  handoff_next_checks: Type.Array(CaseHandoffNextCheck, { maxItems: 100 }),
}, Closed);
export type CaseHandoffNextChecksRead = Static<typeof CaseHandoffNextChecksRead>;

// ---------- Stale and sustained ----------

export const FreshnessConfig = Type.Object({
  v: Version,
  stale_after_seconds: Type.Integer({ minimum: 1, maximum: 86400 }),
  sustained_after_seconds: Type.Integer({ minimum: 1, maximum: 604800 }),
}, Closed);
export type FreshnessConfig = Static<typeof FreshnessConfig>;

export const IncidentBasis = Type.Union([
  Type.Literal('recurring_scope'), Type.Literal('active_past_threshold'),
]);
export type IncidentBasis = Static<typeof IncidentBasis>;

export const IncidentState = Type.Object({
  sustained: Type.Boolean(),
  recurring: Type.Boolean(),
  active_past_threshold: Type.Boolean(),
  active_since: Type.Union([Time, Type.Null()]),
  sustained_after_seconds: Type.Integer({ minimum: 1, maximum: 604800 }),
  basis: Type.Array(IncidentBasis, { maxItems: 2 }),
}, Closed);
export type IncidentState = Static<typeof IncidentState>;

export const DefenderConnection = Type.Union([
  Type.Literal('connected'), Type.Literal('disconnected'),
  Type.Literal('unknown'), Type.Literal('manual'),
]);
export type DefenderConnection = Static<typeof DefenderConnection>;

export const CaseStateView = Type.Object({
  v: Version, lab_id: Id, case_id: Id,
  case_status: CaseStatus, case_revision: Revision,
  checked_at: Time,
  stale: Type.Boolean(),
  stale_after_seconds: Type.Integer({ minimum: 1, maximum: 86400 }),
  source_read_at: Type.Union([Time, Type.Null()]),
  incident: IncidentState,
  defender_down: Type.Boolean(),
  defender_connection: DefenderConnection,
  defender_checked_at: Type.Union([Time, Type.Null()]),
  local_pause: Type.Union([PauseRecord, Type.Null()]),
  global_pause: Type.Union([PauseRecord, Type.Null()]),
  worker_waiting_on_decision: Type.Boolean(),
  waiting_action_ids: Type.Array(Id, { maxItems: 100 }),
}, Closed);
export type CaseStateView = Static<typeof CaseStateView>;

export const ActionStateView = Type.Object({
  v: Version, lab_id: Id, action_id: Id, case_id: Id,
  action_status: ActionStatus, action_revision: PositiveRevision,
  checked_at: Time,
  stale: Type.Boolean(),
  stale_after_seconds: Type.Integer({ minimum: 1, maximum: 86400 }),
  source_read_at: Type.Union([Time, Type.Null()]),
  local_pause: Type.Union([PauseRecord, Type.Null()]),
  global_pause: Type.Union([PauseRecord, Type.Null()]),
}, Closed);
export type ActionStateView = Static<typeof ActionStateView>;
