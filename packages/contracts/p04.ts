import { Type, type Static } from '@sinclair/typebox';

const Closed = { additionalProperties: false };

export const P04Version = Type.Literal('1.0');
export const P04Id = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$' });
export const P04Uuid = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' });
export const P04Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6}Z$' });
export const P04EvidenceRef = Type.String({ minLength: 1, maxLength: 200, pattern: '^\\S+$' });
export const P04Blocker = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
export const P04Text = Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' });

export const ParticipantKind = Type.Union([
  Type.Literal('person'), Type.Literal('non_human_worker'), Type.Literal('customer_agent'),
]);
export type ParticipantKind = Static<typeof ParticipantKind>;
export const ParticipantRole = Type.Union([
  Type.Literal('support'), Type.Literal('billing_worker'),
  Type.Literal('support_worker'), Type.Literal('finance_lead'),
  Type.Literal('customer_agent'),
]);
export type ParticipantRole = Static<typeof ParticipantRole>;
export const FinancialAccess = Type.Union([
  Type.Literal('none'), Type.Literal('read_only'), Type.Literal('hold_and_release'),
]);

export const ParticipantInput = Type.Object({
  v: P04Version,
  participant_id: P04Id,
  display_name: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  kind: ParticipantKind,
  role: ParticipantRole,
  employer: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  org_id: Type.Union([P04Id, Type.Null()]),
  supervisor_participant_id: Type.Union([P04Id, Type.Null()]),
  financial_access: FinancialAccess,
  time_zone: Type.String({ minLength: 1, maxLength: 80 }),
  work_home_ref: P04Id,
}, Closed);
export type ParticipantInput = Static<typeof ParticipantInput>;

export const Participant = Type.Object({
  v: P04Version,
  participant_id: P04Id,
  display_name: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  kind: ParticipantKind,
  role: ParticipantRole,
  employer: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
  org_id: Type.Union([P04Id, Type.Null()]),
  supervisor_participant_id: Type.Union([P04Id, Type.Null()]),
  financial_access: FinancialAccess,
  time_zone: Type.String({ minLength: 1, maxLength: 80 }),
  work_home_ref: P04Id,
  registered_at: P04Time,
}, Closed);
export type Participant = Static<typeof Participant>;

export const TicketRef = Type.Object({
  zammad_instance_id: P04Id,
  organization_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  article_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
}, Closed);
export type TicketRef = Static<typeof TicketRef>;

export const AssignmentKind = Type.Union([
  Type.Literal('customer_request'), Type.Literal('internal_handoff'), Type.Literal('follow_up'),
]);
export type AssignmentKind = Static<typeof AssignmentKind>;

export const AssignmentInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  kind: AssignmentKind,
  owner_participant_id: P04Id,
  created_by_participant_id: Type.Union([P04Id, Type.Null()]),
  org_id: P04Id,
  ticket: Type.Union([TicketRef, Type.Null()]),
  question: P04Text,
  evidence_refs: Type.Array(P04EvidenceRef, { maxItems: 20 }),
  deadline: P04Time,
}, Closed);
export type AssignmentInput = Static<typeof AssignmentInput>;

export const AssignmentStatus = Type.Union([
  Type.Literal('pending'), Type.Literal('accepted'), Type.Literal('done'),
]);
export type AssignmentStatus = Static<typeof AssignmentStatus>;

export const Assignment = Type.Object({
  v: P04Version,
  assignment_id: P04Uuid,
  lab_id: P04Id,
  kind: AssignmentKind,
  status: AssignmentStatus,
  owner_participant_id: P04Id,
  created_by_participant_id: Type.Union([P04Id, Type.Null()]),
  org_id: P04Id,
  ticket: Type.Union([TicketRef, Type.Null()]),
  question: P04Text,
  evidence_refs: Type.Array(P04EvidenceRef, { maxItems: 20 }),
  deadline: P04Time,
  verified_result_ref: Type.Union([P04EvidenceRef, Type.Null()]),
  revision: Type.Integer({ minimum: 1 }),
  created_at: P04Time,
  updated_at: P04Time,
}, Closed);
export type Assignment = Static<typeof Assignment>;

export const AcceptAssignmentInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  assignment_id: P04Uuid,
  actor_participant_id: P04Id,
}, Closed);
export type AcceptAssignmentInput = Static<typeof AcceptAssignmentInput>;

export const HandoffAssignmentInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  assignment_id: P04Uuid,
  actor_participant_id: P04Id,
  new_owner_participant_id: P04Id,
  question: P04Text,
  evidence_refs: Type.Array(P04EvidenceRef, { maxItems: 20 }),
  deadline: P04Time,
}, Closed);
export type HandoffAssignmentInput = Static<typeof HandoffAssignmentInput>;

export const CompleteAssignmentInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  assignment_id: P04Uuid,
  actor_participant_id: P04Id,
  commitment_id: P04Uuid,
}, Closed);
export type CompleteAssignmentInput = Static<typeof CompleteAssignmentInput>;

export const MessageInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  from_participant_id: P04Id,
  to_participant_id: P04Id,
  body: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
}, Closed);
export type MessageInput = Static<typeof MessageInput>;

export const Message = Type.Object({
  v: P04Version,
  message_id: P04Uuid,
  lab_id: P04Id,
  from_participant_id: P04Id,
  to_participant_id: P04Id,
  body: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  recorded_at: P04Time,
}, Closed);
export type Message = Static<typeof Message>;

export const InvoiceHoldObligation = Type.Object({
  kind: Type.Literal('invoice_hold'),
  held_invoice: Type.String({ minLength: 1, maxLength: 140, pattern: '^[^\\r\\n]+$' }),
  keep_invoice: Type.String({ minLength: 1, maxLength: 140, pattern: '^[^\\r\\n]+$' }),
}, Closed);
export const TicketReplyObligation = Type.Object({
  kind: Type.Literal('ticket_reply'),
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  author_participant_id: P04Id,
}, Closed);
export const CommitmentObligation = Type.Union([InvoiceHoldObligation, TicketReplyObligation]);
export type CommitmentObligation = Static<typeof CommitmentObligation>;

export const CommitmentInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  assignment_id: Type.Union([P04Uuid, Type.Null()]),
  owner_participant_id: P04Id,
  promised_to_participant_id: P04Id,
  org_id: P04Id,
  review_id: P04Uuid,
  obligation: CommitmentObligation,
  evidence_refs: Type.Array(P04EvidenceRef, { maxItems: 20 }),
  deadline: P04Time,
}, Closed);
export type CommitmentInput = Static<typeof CommitmentInput>;

export const CommitmentStatus = Type.Union([
  Type.Literal('open'), Type.Literal('overdue'),
  Type.Literal('blocked'), Type.Literal('fulfilled'),
]);
export type CommitmentStatus = Static<typeof CommitmentStatus>;

export const Commitment = Type.Object({
  v: P04Version,
  commitment_id: P04Uuid,
  lab_id: P04Id,
  assignment_id: Type.Union([P04Uuid, Type.Null()]),
  owner_participant_id: P04Id,
  promised_to_participant_id: P04Id,
  org_id: P04Id,
  review_id: P04Uuid,
  obligation: CommitmentObligation,
  evidence_refs: Type.Array(P04EvidenceRef, { maxItems: 20 }),
  deadline: P04Time,
  status: CommitmentStatus,
  blocker: Type.Union([P04Blocker, Type.Null()]),
  unblock_owner_participant_id: Type.Union([P04Id, Type.Null()]),
  baseline_result_ref: Type.Union([P04EvidenceRef, Type.Null()]),
  verified_result_ref: Type.Union([P04EvidenceRef, Type.Null()]),
  verified_at: Type.Union([P04Time, Type.Null()]),
  revision: Type.Integer({ minimum: 1 }),
  created_at: P04Time,
  updated_at: P04Time,
}, Closed);
export type Commitment = Static<typeof Commitment>;

export const BlockCommitmentInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  commitment_id: P04Uuid,
  actor_participant_id: P04Id,
  reason: P04Blocker,
  unblock_owner_participant_id: P04Id,
}, Closed);
export type BlockCommitmentInput = Static<typeof BlockCommitmentInput>;

export const ReconcileResult = Type.Object({
  v: P04Version,
  lab_id: P04Id,
  checked_at: P04Time,
  checked: Type.Integer({ minimum: 0 }),
  changed: Type.Array(Commitment, { maxItems: 200 }),
}, Closed);
export type ReconcileResult = Static<typeof ReconcileResult>;

export const P04QueueItemId = Type.String({
  pattern: '^qitem-p04-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
});
export const P04LocalTime = Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$' });
export const P04ResponseWindowSeconds = Type.Integer({ minimum: 1, maximum: 2592000 });

export const ResponsibilitySourceKind = Type.Union([
  Type.Literal('invoice_cycle'),
  Type.Literal('native_schedule'),
]);
export type ResponsibilitySourceKind = Static<typeof ResponsibilitySourceKind>;

export const ResponsibilitySource = Type.Object({
  kind: ResponsibilitySourceKind,
  ref: P04EvidenceRef,
}, Closed);
export type ResponsibilitySource = Static<typeof ResponsibilitySource>;

export const ResponsibilityRecurrence = Type.Object({
  every_days: Type.Integer({ minimum: 1, maximum: 31 }),
  local_time: P04LocalTime,
}, Closed);
export type ResponsibilityRecurrence = Static<typeof ResponsibilityRecurrence>;

export const ResponsibilityInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  owner_participant_id: P04Id,
  org_id: P04Id,
  source: ResponsibilitySource,
  title: P04Text,
  recurrence: ResponsibilityRecurrence,
  first_due_at: P04Time,
  response_window_seconds: P04ResponseWindowSeconds,
}, Closed);
export type ResponsibilityInput = Static<typeof ResponsibilityInput>;

export const Responsibility = Type.Object({
  v: P04Version,
  responsibility_id: P04Uuid,
  lab_id: P04Id,
  owner_participant_id: P04Id,
  org_id: P04Id,
  source: ResponsibilitySource,
  title: P04Text,
  recurrence: ResponsibilityRecurrence,
  first_due_at: P04Time,
  next_due_at: P04Time,
  response_window_seconds: P04ResponseWindowSeconds,
  revision: Type.Integer({ minimum: 1 }),
  created_at: P04Time,
  updated_at: P04Time,
}, Closed);
export type Responsibility = Static<typeof Responsibility>;

export const ResponsibilityObligationStatus = Type.Union([
  Type.Literal('outstanding'),
  Type.Literal('overdue'),
  Type.Literal('resolved'),
]);
export type ResponsibilityObligationStatus = Static<typeof ResponsibilityObligationStatus>;

export const ResponsibilityObligation = Type.Object({
  v: P04Version,
  obligation_id: P04Uuid,
  responsibility_id: P04Uuid,
  lab_id: P04Id,
  owner_participant_id: P04Id,
  org_id: P04Id,
  source: ResponsibilitySource,
  title: P04Text,
  occurrence_due_at: P04Time,
  deadline: P04Time,
  status: ResponsibilityObligationStatus,
  queue_item_id: P04QueueItemId,
  resolution_ref: Type.Union([P04EvidenceRef, Type.Null()]),
  resolved_at: Type.Union([P04Time, Type.Null()]),
  revision: Type.Integer({ minimum: 1 }),
  created_at: P04Time,
  updated_at: P04Time,
}, Closed);
export type ResponsibilityObligation = Static<typeof ResponsibilityObligation>;

export const ResolveResponsibilityObligationInput = Type.Object({
  v: P04Version,
  request_id: P04Id,
  obligation_id: P04Uuid,
  actor_participant_id: P04Id,
  resolution_ref: P04EvidenceRef,
}, Closed);
export type ResolveResponsibilityObligationInput = Static<typeof ResolveResponsibilityObligationInput>;

export const ResponsibilityTickResult = Type.Object({
  v: P04Version,
  lab_id: P04Id,
  checked_at: P04Time,
  checked: Type.Integer({ minimum: 0 }),
  woken: Type.Array(ResponsibilityObligation, { maxItems: 200 }),
  overdue: Type.Array(ResponsibilityObligation, { maxItems: 200 }),
  outstanding: Type.Array(ResponsibilityObligation, { maxItems: 200 }),
}, Closed);
export type ResponsibilityTickResult = Static<typeof ResponsibilityTickResult>;
