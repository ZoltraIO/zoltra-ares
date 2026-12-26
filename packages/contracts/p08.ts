import { Type, type Static } from '@sinclair/typebox';
import { CaseSnapshot, Id, Observation, TurnFailure } from './v1.js';
import { InvoiceName, InvoiceObservation, P03Time } from './p03.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });
const Revision = Type.Integer({ minimum: 0, maximum: 2147483647 });
const GrantRevision = Type.Integer({ minimum: 1, maximum: 2147483647 });
const Reason = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const Code = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
const StateCode = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
const ShortDetail = Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' });

// A target ref names one synthetic organization and AP document (or the explicit batch selector).
export const TargetRef = Type.String({
  minLength: 5, maxLength: 200,
  pattern: '^[a-z0-9][a-z0-9_-]{0,63}:ap:[A-Za-z0-9][A-Za-z0-9_.-]{0,139}$',
});
export type TargetRef = Static<typeof TargetRef>;

export const InvoiceClass = Type.String({
  minLength: 1, maxLength: 80, pattern: '^[a-z][a-z0-9_]*$',
});
export type InvoiceClass = Static<typeof InvoiceClass>;

export const Capability = Type.String({
  minLength: 3, maxLength: 80, pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$',
});
export type Capability = Static<typeof Capability>;

// Local independent approval/payee evidence; never sourced from the invoice document itself.
export const ApprovalEvidence = Type.Object({
  org_id: Id,
  invoice_name: InvoiceName,
  invoice_class: InvoiceClass,
  invoice_revision: P03Time,
  approval_ref: Id,
  approved_payee: Type.String({ minLength: 1, maxLength: 140, pattern: '^\\S(?:.*\\S)?$' }),
  approved_bill_no: Type.String({ minLength: 1, maxLength: 140, pattern: '^\\S(?:.*\\S)?$' }),
  source_health: Type.Union([Type.Literal('healthy'), Type.Literal('unavailable')]),
  protected_label: Type.Boolean(),
  owner_ambiguous: Type.Boolean(),
  recorded_at: P03Time,
}, Closed);
export type ApprovalEvidence = Static<typeof ApprovalEvidence>;

export const GrantAction = Type.Literal('bill.hold');
export const EvidenceCondition = Type.Literal('approval_payee_mismatch_at_current_revision');
export const ExpiryBehavior = Type.Literal('stop_new_holds_keep_applied_hold_until_released');
export const GrantStatus = Type.Union([Type.Literal('active'), Type.Literal('revoked')]);
export type GrantStatus = Static<typeof GrantStatus>;

export const GrantLimit = Type.Object({
  max_targets: Type.Literal(1),
  max_amount: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  currency: Type.Literal('USD'),
}, Closed);
export type GrantLimit = Static<typeof GrantLimit>;

export const GrantRevocation = Type.Object({
  at: Time, by: Id, reason: Reason,
}, Closed);
export type GrantRevocation = Static<typeof GrantRevocation>;

export const StandingGrant = Type.Object({
  v: Version,
  lab_id: Id,
  grant_id: Id,
  revision: GrantRevision,
  status: GrantStatus,
  action: GrantAction,
  org_id: Id,
  invoice_class: InvoiceClass,
  // A P10 precedent restriction may remove the last allowed target, leaving a
  // grant that permits no target; dispatch refuses every request against it.
  allowed_targets: Type.Array(TargetRef, { minItems: 0, maxItems: 1 }),
  exclusions: Type.Array(StateCode, { minItems: 1, maxItems: 12, uniqueItems: true }),
  evidence_condition: EvidenceCondition,
  limit: GrantLimit,
  allowed_impact: Reason,
  valid_from: Time,
  valid_until: Time,
  reversal: Reason,
  expiry_behavior: ExpiryBehavior,
  grant_owner: Id,
  revoked: Type.Union([GrantRevocation, Type.Null()]),
  created_at: Time,
  updated_at: Time,
}, Closed);
export type StandingGrant = Static<typeof StandingGrant>;

export const AuthorityView = Type.Object({
  v: Version, lab_id: Id,
  grants: Type.Array(StandingGrant),
}, Closed);
export type AuthorityView = Static<typeof AuthorityView>;

export const EnableGrantChange = Type.Object({
  v: Version,
  request_id: Id,
  kind: Type.Literal('enable_grant'),
  expected_revision: Revision,
  grant_id: Id,
  action: GrantAction,
  org_id: Id,
  invoice_class: InvoiceClass,
  allowed_targets: Type.Array(TargetRef, { minItems: 1, maxItems: 1 }),
  exclusions: Type.Array(StateCode, { minItems: 1, maxItems: 12, uniqueItems: true }),
  evidence_condition: EvidenceCondition,
  limit: GrantLimit,
  allowed_impact: Reason,
  valid_from: Time,
  valid_until: Time,
  reversal: Reason,
  expiry_behavior: ExpiryBehavior,
}, Closed);
export type EnableGrantChange = Static<typeof EnableGrantChange>;

export const RevokeGrantChange = Type.Object({
  v: Version,
  request_id: Id,
  kind: Type.Literal('revoke_grant'),
  expected_revision: GrantRevision,
  grant_id: Id,
  reason: Reason,
}, Closed);
export type RevokeGrantChange = Static<typeof RevokeGrantChange>;

// P10 revision: an operator may narrow an existing grant (restriction); widening or any
// lateral change needs the owner. Every revision is kept in immutable history.
export const ReviseGrantChange = Type.Object({
  v: Version,
  request_id: Id,
  kind: Type.Literal('revise_grant'),
  expected_revision: GrantRevision,
  grant_id: Id,
  action: GrantAction,
  org_id: Id,
  invoice_class: InvoiceClass,
  allowed_targets: Type.Array(TargetRef, { minItems: 1, maxItems: 1 }),
  exclusions: Type.Array(StateCode, { minItems: 1, maxItems: 12, uniqueItems: true }),
  evidence_condition: EvidenceCondition,
  limit: GrantLimit,
  allowed_impact: Reason,
  valid_from: Time,
  valid_until: Time,
  reversal: Reason,
  expiry_behavior: ExpiryBehavior,
}, Closed);
export type ReviseGrantChange = Static<typeof ReviseGrantChange>;

export const AuthorityChangeInput = Type.Union([EnableGrantChange, RevokeGrantChange, ReviseGrantChange]);
export type AuthorityChangeInput = Static<typeof AuthorityChangeInput>;

export const TargetRevision = Type.Object({
  invoice_name: InvoiceName,
  expected_revision: Type.String({ minLength: 1, maxLength: 120, pattern: '^\\S+$' }),
}, Closed);
export type TargetRevision = Static<typeof TargetRevision>;

export const ActionRequestInput = Type.Object({
  v: Version,
  request_id: Id,
  expected_case_revision: Revision,
  capability: Capability,
  target_ref: TargetRef,
  target_names: Type.Optional(Type.Array(InvoiceName, {
    minItems: 2, maxItems: 4, uniqueItems: true,
  })),
  target_revisions: Type.Optional(Type.Array(TargetRevision, {
    minItems: 2, maxItems: 4,
  })),
  hold_action_id: Type.Optional(Id),
  peer_ref: TargetRef,
  expected_target_revision: Type.String({ minLength: 1, maxLength: 120, pattern: '^\\S+$' }),
  purpose: Reason,
  expected_effect: Reason,
  impact: Reason,
  undo: Reason,
  no_reply: Reason,
  recheck_at: Time,
}, Closed);
export type ActionRequestInput = Static<typeof ActionRequestInput>;

export const ActionRequestRecord = Type.Object({
  case_id: Id,
  expected_case_revision: Revision,
  capability: Capability,
  target_ref: TargetRef,
  target_names: Type.Array(InvoiceName, { minItems: 1, maxItems: 4 }),
  target_revisions: Type.Array(TargetRevision, { minItems: 1, maxItems: 4 }),
  hold_action_id: Type.Union([Id, Type.Null()]),
  peer_ref: TargetRef,
  expected_target_revision: Type.String({ minLength: 1, maxLength: 120, pattern: '^\\S+$' }),
  purpose: Reason,
  expected_effect: Reason,
  impact: Reason,
  undo: Reason,
  no_reply: Reason,
  recheck_at: Time,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
}, Closed);
export type ActionRequestRecord = Static<typeof ActionRequestRecord>;

export const ActionDecisionInput = Type.Object({
  v: Version,
  request_id: Id,
  expected_revision: Revision,
  decision: Type.Union([Type.Literal('approve'), Type.Literal('decline')]),
  reason: Reason,
}, Closed);
export type ActionDecisionInput = Static<typeof ActionDecisionInput>;

export const ActionStatus = Type.Union([
  Type.Literal('requested'),
  Type.Literal('awaiting_decision'),
  Type.Literal('dispatching'),
  Type.Literal('unknown'),
  Type.Literal('executed'),
  Type.Literal('refused'),
  Type.Literal('declined'),
  Type.Literal('partial'),
  Type.Literal('needs_investigation'),
]);
export type ActionStatus = Static<typeof ActionStatus>;

export const TargetOutcome = Type.Union([
  Type.Literal('held'),
  Type.Literal('held_from_readback'),
  Type.Literal('released'),
  Type.Literal('released_from_readback'),
  Type.Literal('denied'),
  Type.Literal('rejected'),
  Type.Literal('unknown'),
  Type.Literal('ineligible'),
  Type.Literal('not_attempted'),
]);
export type TargetOutcome = Static<typeof TargetOutcome>;

export const TargetResult = Type.Object({
  target_ref: TargetRef,
  invoice_name: InvoiceName,
  expected_revision: Type.String({ minLength: 1, maxLength: 120 }),
  outcome: TargetOutcome,
  workflow_action: Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
  approval_ref: Type.Union([Id, Type.Null()]),
  approval_invoice_revision: Type.Union([P03Time, Type.Null()]),
  before: Type.Union([InvoiceObservation, Type.Null()]),
  after: Type.Union([InvoiceObservation, Type.Null()]),
  completed_at: Type.Union([Time, Type.Null()]),
  detail: Type.Union([Code, Type.Null()]),
}, Closed);
export type TargetResult = Static<typeof TargetResult>;

export const StandingGrantAuthorization = Type.Object({
  kind: Type.Literal('standing_grant'),
  grant_id: Id,
  grant_revision: GrantRevision,
  action: GrantAction,
  checked_at: Time,
}, Closed);
export type StandingGrantAuthorization = Static<typeof StandingGrantAuthorization>;

export const OperatorDecisionAuthorization = Type.Object({
  kind: Type.Literal('operator_decision'),
  request_id: Id,
  decided_by: Id,
  decided_at: Time,
}, Closed);
export type OperatorDecisionAuthorization = Static<typeof OperatorDecisionAuthorization>;

export const AuthorizationRecord = Type.Union([
  StandingGrantAuthorization, OperatorDecisionAuthorization,
]);
export type AuthorizationRecord = Static<typeof AuthorizationRecord>;

export const ProtectionItem = Type.Object({
  target_ref: TargetRef,
  invoice_name: InvoiceName,
  held: Type.Boolean(),
  on_hold: Type.Boolean(),
  workflow_state: Type.String({ minLength: 1, maxLength: 120 }),
  outstanding_unchanged: Type.Boolean(),
  attributed_to_actor: Type.Boolean(),
  readback: InvoiceObservation,
}, Closed);
export type ProtectionItem = Static<typeof ProtectionItem>;

export const BusinessHealth = Type.Union([
  Type.Literal('healthy'), Type.Literal('degraded'), Type.Literal('unknown'),
]);
export type BusinessHealth = Static<typeof BusinessHealth>;

export const ProtectionRecord = Type.Object({
  checked_at: Time,
  targets: Type.Array(ProtectionItem, { minItems: 1, maxItems: 4 }),
  peer_ref: TargetRef,
  peer_readback: Type.Union([InvoiceObservation, Type.Null()]),
  peer_unpaid_payable: Type.Boolean(),
  business_health: BusinessHealth,
}, Closed);
export type ProtectionRecord = Static<typeof ProtectionRecord>;

export const PeerState = Type.Union([
  Type.Literal('unpaid_and_payable'), Type.Literal('unavailable'), Type.Literal('unknown'),
]);
export type PeerState = Static<typeof PeerState>;

export const ImpactRecord = Type.Object({
  recorded_at: Time,
  summary: Reason,
  affected_target_refs: Type.Array(TargetRef, { minItems: 1, maxItems: 4 }),
  peer_ref: TargetRef,
  peer_state: PeerState,
  business_health: BusinessHealth,
}, Closed);
export type ImpactRecord = Static<typeof ImpactRecord>;

export const RefusalRecord = Type.Object({
  at: Time,
  code: Code,
  detail: Type.Union([ShortDetail, Type.Null()]),
}, Closed);
export type RefusalRecord = Static<typeof RefusalRecord>;

export const ActionDecisionRecord = Type.Object({
  state: Type.Union([
    Type.Literal('not_required'),
    Type.Literal('awaiting_operator'),
    Type.Literal('approved'),
    Type.Literal('declined'),
  ]),
  request_id: Type.Union([Id, Type.Null()]),
  principal_id: Type.Union([Id, Type.Null()]),
  reason: Type.Union([Reason, Type.Null()]),
  recorded_at: Type.Union([Time, Type.Null()]),
}, Closed);
export type ActionDecisionRecord = Static<typeof ActionDecisionRecord>;

export const PauseScope = Type.Union([Type.Literal('global'), Type.Literal('case')]);
export type PauseScope = Static<typeof PauseScope>;

export const PauseRecord = Type.Object({
  scope: PauseScope,
  case_id: Type.Union([Id, Type.Null()]),
  paused_at: Time,
  paused_by: Id,
  reason: Reason,
}, Closed);
export type PauseRecord = Static<typeof PauseRecord>;

export const PauseStateView = Type.Object({
  v: Version,
  lab_id: Id,
  global: Type.Union([PauseRecord, Type.Null()]),
  cases: Type.Array(PauseRecord, { maxItems: 100 }),
}, Closed);
export type PauseStateView = Static<typeof PauseStateView>;

export const PauseChangeInput = Type.Object({
  v: Version,
  request_id: Id,
  kind: Type.Union([Type.Literal('pause'), Type.Literal('resume')]),
  scope: PauseScope,
  case_id: Type.Optional(Id),
  reason: Reason,
}, Closed);
export type PauseChangeInput = Static<typeof PauseChangeInput>;

export const InterruptionRecord = Type.Object({
  kind: Type.Union([Type.Literal('case_paused'), Type.Literal('global_paused')]),
  phase: Type.Union([
    Type.Literal('before_dispatch'),
    Type.Literal('before_write_intent'),
    Type.Literal('after_write_intent_before_call'),
    Type.Literal('after_call_in_flight'),
  ]),
  observed_at: Time,
  in_flight: Type.Boolean(),
  reconciled_from_readback: Type.Boolean(),
  outcome: Type.Union([
    Type.Literal('blocked'),
    Type.Literal('call_stopped'),
    Type.Literal('reconciled_from_readback'),
    Type.Literal('unreconciled'),
  ]),
  detail: Reason,
}, Closed);
export type InterruptionRecord = Static<typeof InterruptionRecord>;

export const ReleaseCheck = Type.Object({
  checked_at: Time,
  target_ref: TargetRef,
  invoice_name: InvoiceName,
  hold_action_id: Id,
  released: Type.Boolean(),
  on_hold: Type.Boolean(),
  workflow_state: Type.String({ minLength: 1, maxLength: 120 }),
  outstanding_unchanged: Type.Boolean(),
  attributed_to_actor: Type.Boolean(),
  readback: InvoiceObservation,
  peer_ref: TargetRef,
  peer_readback: Type.Union([InvoiceObservation, Type.Null()]),
  peer_untouched: Type.Boolean(),
  confirmed: Type.Boolean(),
}, Closed);
export type ReleaseCheck = Static<typeof ReleaseCheck>;

export const RecheckConflict = Type.Object({
  kind: Type.Union([
    Type.Literal('released_by_finance'),
    Type.Literal('paid'),
    Type.Literal('edited'),
  ]),
  appeared_at: P03Time,
  observed_at: Time,
  previous_readback: InvoiceObservation,
  current_readback: InvoiceObservation,
  detail: ShortDetail,
}, Closed);
export type RecheckConflict = Static<typeof RecheckConflict>;

// A targeted read-only recheck for an unresolved edited-hold conflict. It records
// only what a fresh native read of the exact conflict invoice showed in the same
// lab, organization and site. It never replaces the original conflict, changes
// the action status or infers who lifted the hold; a replacement hold still
// requires the normal evidence and authority checks.
export const EditedRecheck = Type.Object({
  checked_at: Time,
  outcome: Type.Union([
    Type.Literal('not_held'),
    Type.Literal('still_held'),
    Type.Literal('paid'),
    Type.Literal('stale'),
    Type.Literal('mismatched'),
    Type.Literal('missing'),
  ]),
  lab_id: Id,
  org_id: Id,
  invoice_name: InvoiceName,
  // Copied directly from the fresh native observation, whose observed_at uses
  // the P03 six-digit UTC form; null when no native readback is available.
  observed_at: Type.Union([P03Time, Type.Null()]),
  readback: Type.Union([InvoiceObservation, Type.Null()]),
  detail: ShortDetail,
}, Closed);
export type EditedRecheck = Static<typeof EditedRecheck>;

export const RecheckRecord = Type.Object({
  next_at: Time,
  last_result: Type.Union([
    Type.Literal('held'),
    Type.Literal('released'),
    Type.Literal('conflict'),
    Type.Literal('not_held'),
    Type.Literal('not_released'),
    Type.Literal('not_executed'),
    Type.Literal('unknown'),
  ]),
  gap: Reason,
  last_checked_at: Type.Union([Time, Type.Null()]),
  last_confirmed_at: Type.Union([Time, Type.Null()]),
  unknown_since: Type.Union([Time, Type.Null()]),
  unknown_until: Type.Union([Time, Type.Null()]),
  conflict: Type.Union([RecheckConflict, Type.Null()]),
  // Optional so stored views written before targeted edited-hold rechecks still
  // validate. New records carry it only after a targeted recheck ran.
  edited_recheck: Type.Optional(Type.Union([EditedRecheck, Type.Null()])),
}, Closed);
export type RecheckRecord = Static<typeof RecheckRecord>;

export const RecoveryRecord = Type.Object({
  at: Time,
  previous_status: Type.Union([Type.Literal('dispatching'), Type.Literal('unknown')]),
  result: Type.Union([Type.Literal('confirmed_from_readback'), Type.Literal('unknown')]),
  detail: Code,
  target_readbacks: Type.Array(InvoiceObservation, { maxItems: 4 }),
  peer_readback: Type.Union([InvoiceObservation, Type.Null()]),
}, Closed);
export type RecoveryRecord = Static<typeof RecoveryRecord>;

export const RecheckInput = Type.Object({
  v: Version,
  request_id: Id,
}, Closed);
export type RecheckInput = Static<typeof RecheckInput>;

export const RecoveryInput = Type.Object({
  v: Version,
  request_id: Id,
}, Closed);
export type RecoveryInput = Static<typeof RecoveryInput>;

export const ActionView = Type.Object({
  v: Version,
  lab_id: Id,
  action_id: Id,
  case_id: Id,
  revision: Revision,
  status: ActionStatus,
  reason: Type.Union([Code, Type.Null()]),
  request: ActionRequestRecord,
  requested: Type.Object({
    at: Time,
    by: Id,
    kind: Type.Union([Type.Literal('member'), Type.Literal('agent')]),
  }, Closed),
  authorization: Type.Union([AuthorizationRecord, Type.Null()]),
  targets: Type.Array(TargetResult, { maxItems: 4 }),
  protection: Type.Union([ProtectionRecord, Type.Null()]),
  release: Type.Union([ReleaseCheck, Type.Null()]),
  impact: Type.Union([ImpactRecord, Type.Null()]),
  refused: Type.Union([RefusalRecord, Type.Null()]),
  interruption: Type.Union([InterruptionRecord, Type.Null()]),
  recovery: Type.Union([RecoveryRecord, Type.Null()]),
  decision: ActionDecisionRecord,
  recheck: RecheckRecord,
  created_at: Time,
  updated_at: Time,
}, Closed);
export type ActionView = Static<typeof ActionView>;

export const ActionsRead = Type.Object({
  v: Version, lab_id: Id,
  actions: Type.Array(ActionView),
}, Closed);
export type ActionsRead = Static<typeof ActionsRead>;

// P08 third slice: named defender tools exposed on the local defender turn.
// Only tools the installed connector actually supports are offered. Each descriptor states
// who may act, the scope, risk, whether the effect is reversible, the business data source,
// the supported input fields and what a positive result proves.
const ToolText = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const ToolCode = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
const ToolName = Type.String({ minLength: 1, maxLength: 120, pattern: '^\\S+$' });
const InputField = Type.String({ minLength: 1, maxLength: 80, pattern: '^[a-z][a-z0-9_]*$' });

export const DefenderToolOffer = Type.Union([
  Type.Literal('agent_action'), Type.Literal('operator_request'),
]);
export type DefenderToolOffer = Static<typeof DefenderToolOffer>;

export const DefenderToolActor = Type.Union([
  Type.Literal('defender_agent'), Type.Literal('operator'),
]);
export type DefenderToolActor = Static<typeof DefenderToolActor>;

export const DefenderToolRisk = Type.Union([
  Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'),
]);
export type DefenderToolRisk = Static<typeof DefenderToolRisk>;

export const DefenderToolDescriptor = Type.Object({
  name: ToolName,
  actor: DefenderToolActor,
  offer: DefenderToolOffer,
  scope: ToolText,
  risk: DefenderToolRisk,
  reversible: Type.Boolean(),
  data_source: ToolText,
  input_fields: Type.Array(InputField, { minItems: 0, maxItems: 20 }),
  positive_result_proves: ToolText,
}, Closed);
export type DefenderToolDescriptor = Static<typeof DefenderToolDescriptor>;

export const DefenderToolCatalog = Type.Object({
  v: Version, lab_id: Id, live: Type.Literal(false),
  tools: Type.Array(DefenderToolDescriptor, { minItems: 1, maxItems: 10 }),
}, Closed);
export type DefenderToolCatalog = Static<typeof DefenderToolCatalog>;

export const ToolTurnRequest = Type.Object({
  v: Version, request_id: Id, case_id: Id, agent_id: Id,
}, Closed);
export type ToolTurnRequest = Static<typeof ToolTurnRequest>;

// Closed scoped authority context carried on an autonomous defender tool turn.
// It presents one active standing grant, the fresh independent approval evidence
// bound to the current invoice revision, the single granted target, one
// legitimate peer invoice and a suggested recheck time. It is evidence only:
// the defender decides whether to call a tool and ARES rechecks authority on
// every dispatch.
export const ToolTurnAuthority = Type.Object({
  kind: Type.Literal('standing_grant_scope'),
  grant: StandingGrant,
  approval: ApprovalEvidence,
  target_ref: TargetRef,
  expected_target_revision: P03Time,
  peer_ref: TargetRef,
  peer_name: InvoiceName,
  suggested_recheck_at: Time,
}, Closed);
export type ToolTurnAuthority = Static<typeof ToolTurnAuthority>;

export const ToolTurnPacket = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time, kind: Type.Literal('tool'),
  commander_id: Id, context_id: Id, authority_revision: Revision,
  case: CaseSnapshot,
  observation: Observation,
  tools: Type.Array(DefenderToolDescriptor, { minItems: 1, maxItems: 10 }),
  authority: Type.Union([ToolTurnAuthority, Type.Null()]),
}, Closed);
export type ToolTurnPacket = Static<typeof ToolTurnPacket>;

export const ToolCallRequest = Type.Object({
  call_id: Id,
  tool: ToolName,
  input: Type.Record(Type.String({ minLength: 1, maxLength: 80 }), Type.Unknown()),
}, Closed);
export type ToolCallRequest = Static<typeof ToolCallRequest>;

const ToolTurnIdentity = {
  v: Version, lab_id: Id, turn_id: Id, updated_at: Time,
};
export const ToolTurnDocument = Type.Union([
  Type.Object({ ...ToolTurnIdentity, status: Type.Literal('accepted') }, Closed),
  Type.Object({ ...ToolTurnIdentity, status: Type.Literal('running') }, Closed),
  Type.Object({ ...ToolTurnIdentity, status: Type.Literal('cancelling') }, Closed),
  Type.Object({
    ...ToolTurnIdentity, status: Type.Literal('completed'),
    calls: Type.Array(ToolCallRequest, { maxItems: 8 }),
    prose: Type.String({ maxLength: 4000 }),
  }, Closed),
  Type.Object({ ...ToolTurnIdentity, status: Type.Literal('failed'), error: TurnFailure }, Closed),
  Type.Object({ ...ToolTurnIdentity, status: Type.Literal('cancelled') }, Closed),
]);
export type ToolTurnDocument = Static<typeof ToolTurnDocument>;

export const ToolConnection = Type.Union([
  Type.Literal('connected'), Type.Literal('disconnected'), Type.Literal('unknown'),
]);
export type ToolConnection = Static<typeof ToolConnection>;

export const ToolTurnResult = Type.Object({
  state: Type.Union([Type.Literal('applied'), Type.Literal('stale'), Type.Literal('failed')]),
  recorded_at: Time,
}, Closed);
export type ToolTurnResult = Static<typeof ToolTurnResult>;

export const BillReadResult = Type.Object({
  kind: Type.Literal('bill_read'),
  ok: Type.Boolean(),
  target_ref: TargetRef,
  invoice: Type.Union([InvoiceObservation, Type.Null()]),
  detail: Type.Union([ToolCode, Type.Null()]),
}, Closed);
export type BillReadResult = Static<typeof BillReadResult>;

export const BillEligibilityResult = Type.Object({
  kind: Type.Literal('bill_eligibility'),
  ok: Type.Boolean(),
  target_ref: TargetRef,
  eligible: Type.Boolean(),
  invoice: Type.Union([InvoiceObservation, Type.Null()]),
  approval_ref: Type.Union([Id, Type.Null()]),
  approval_revision: Type.Union([P03Time, Type.Null()]),
  detail: Type.Union([ToolCode, Type.Null()]),
}, Closed);
export type BillEligibilityResult = Static<typeof BillEligibilityResult>;

export const BusinessStatusResult = Type.Object({
  kind: Type.Literal('business_status'),
  ok: Type.Boolean(),
  target_ref: TargetRef,
  peer_ref: TargetRef,
  peer_state: PeerState,
  business_health: BusinessHealth,
  peer_readback: Type.Union([InvoiceObservation, Type.Null()]),
  committed_action_id: Type.Union([Id, Type.Null()]),
  committed_hold_confirmed: Type.Boolean(),
  committed_checked_at: Type.Union([Time, Type.Null()]),
  detail: Type.Union([ToolCode, Type.Null()]),
}, Closed);
export type BusinessStatusResult = Static<typeof BusinessStatusResult>;

export const ToolReadResult = Type.Union([
  BillReadResult, BillEligibilityResult, BusinessStatusResult,
]);
export type ToolReadResult = Static<typeof ToolReadResult>;

export const ToolCallDecision = Type.Union([
  Type.Literal('read'),
  Type.Literal('allowed_by_grant'),
  Type.Literal('approved_by_operator'),
  Type.Literal('waiting'),
  Type.Literal('denied'),
  Type.Literal('unknown'),
]);
export type ToolCallDecision = Static<typeof ToolCallDecision>;

export const ToolCallRequested = Type.Object({
  at: Time, by: Id, kind: Type.Literal('agent'), action_id: Id,
}, Closed);
export type ToolCallRequested = Static<typeof ToolCallRequested>;

const ToolCallOutcomeFields = {
  call_id: Id,
  tool: ToolName,
  agent_id: Id,
  case_id: Id,
  decision: ToolCallDecision,
  reason: Type.Union([ToolCode, Type.Null()]),
  action_id: Type.Union([Id, Type.Null()]),
  requested: Type.Union([ToolCallRequested, Type.Null()]),
  read_result: Type.Union([ToolReadResult, Type.Null()]),
  recorded_at: Time,
};

export const ToolCallOutcome = Type.Object({ ...ToolCallOutcomeFields }, Closed);
export type ToolCallOutcome = Static<typeof ToolCallOutcome>;

export const ToolCallCommittedAction = Type.Object({
  source: Type.Literal('committed_action_record'),
  action_id: Id,
  status: ActionStatus,
  reason: Type.Union([ToolCode, Type.Null()]),
  requested: Type.Object({
    at: Time, by: Id, kind: Type.Union([Type.Literal('member'), Type.Literal('agent')]),
  }, Closed),
  authorization: Type.Union([AuthorizationRecord, Type.Null()]),
  targets: Type.Array(TargetResult, { maxItems: 4 }),
  protection: Type.Union([ProtectionRecord, Type.Null()]),
  release: Type.Union([ReleaseCheck, Type.Null()]),
  impact: Type.Union([ImpactRecord, Type.Null()]),
  refused: Type.Union([RefusalRecord, Type.Null()]),
  checked_at: Type.Union([Time, Type.Null()]),
  readback_confirmed: Type.Boolean(),
}, Closed);
export type ToolCallCommittedAction = Static<typeof ToolCallCommittedAction>;

export const DefenderToolCallView = Type.Object({
  ...ToolCallOutcomeFields,
  action: Type.Union([ToolCallCommittedAction, Type.Null()]),
}, Closed);
export type DefenderToolCallView = Static<typeof DefenderToolCallView>;

export const DefenderToolTurnView = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time,
  live: Type.Literal(false),
  agent_id: Id, case_id: Id,
  connection: ToolConnection,
  checked_at: Type.Union([Time, Type.Null()]),
  packet: ToolTurnPacket,
  document: Type.Union([ToolTurnDocument, Type.Null()]),
  result: Type.Union([ToolTurnResult, Type.Null()]),
  calls: Type.Array(DefenderToolCallView, { maxItems: 8 }),
}, Closed);
export type DefenderToolTurnView = Static<typeof DefenderToolTurnView>;

// Case-scoped composed view. Case status and containment come only from committed records;
// defender prose is returned as the labeled turn document and never sets either field.
export const CaseContainmentView = Type.Object({
  source: Type.Literal('committed_records'),
  confirmed: Type.Boolean(),
  action_id: Type.Union([Id, Type.Null()]),
  checked_at: Type.Union([Time, Type.Null()]),
  business_health: BusinessHealth,
}, Closed);
export type CaseContainmentView = Static<typeof CaseContainmentView>;

export const DefenderCaseTurnsRead = Type.Object({
  v: Version, lab_id: Id, case_id: Id,
  case: CaseSnapshot,
  containment: CaseContainmentView,
  turns: Type.Array(DefenderToolTurnView, { maxItems: 100 }),
}, Closed);
export type DefenderCaseTurnsRead = Static<typeof DefenderCaseTurnsRead>;
