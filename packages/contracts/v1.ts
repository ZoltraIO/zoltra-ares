import { Type, type Static } from '@sinclair/typebox';

const Closed = { additionalProperties: false };
export const Id = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$' });
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });
export function isUtc(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}
const Revision = Type.Integer({ minimum: 0, maximum: 2147483647 });
const Reason = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
const Status = Type.Union([Type.Literal('open'), Type.Literal('resolved')]);

export const Subject = Type.Object({
  org_id: Id, source: Id, native_invoice_id: Id,
}, Closed);
const RecordBase = {
  v: Version, subject: Subject, native_id: Id, source_revision: Revision,
  occurred_at: Time, actor: Type.Union([Id, Type.Null()]),
  actor_kind: Type.Union([Type.Literal('human'), Type.Literal('service'), Type.Literal('unknown')]),
};
export const InvoiceDisputeRecord = Type.Object({
  ...RecordBase,
  operation: Type.Literal('invoice.dispute.recorded'), result: Type.Literal('recorded'),
  facts: Type.Object({
    invoice_number: Id, amount_minor: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    currency: Type.String({ pattern: '^[A-Z]{3}$' }),
  }, Closed),
}, Closed);
// Legacy controlled synthetic episode source record and local fixture record.
// The static episode replay that produced these records was removed; the shape
// stays readable so previously persisted records and local fixture-only P07
// coverage tests remain schema-valid. Normal lab ingress emits invoice-dispute
// records, and hosted qualifying coverage excludes these fixture/replay records.
export const SimulatedEpisodeRecord = Type.Object({
  ...RecordBase,
  record_kind: Type.Literal('simulated_episode_source'),
  operation: Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$' }),
  result: Type.String({ minLength: 1, maxLength: 80, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$' }),
  facts: Type.Record(Id, Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' })),
}, Closed);
const NativeFact = Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' });
// Narrow native lab observation form for actual recorded operations from
// deployed lab systems. It carries a stable source reference (subject plus
// native_id and a source_ref fact where the source supplies one), explicit
// attribution (actor is null only with actor_kind unknown), optional delegation
// (acting_as names the account or role exercised; delegated_by names the
// accountable principal or machine identity), and bounded string facts only.
// Collectors redact raw bodies, cookies and credentials before upload; the
// store also rejects reserved and sensitive fact keys.
export const NativeObservationRecord = Type.Object({
  ...RecordBase,
  record_kind: Type.Literal('native_observation'),
  operation: Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$' }),
  result: Type.String({ minLength: 1, maxLength: 80, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$' }),
  acting_as: Type.Optional(Type.Union([Id, Type.Null()])),
  delegated_by: Type.Optional(Type.Union([Id, Type.Null()])),
  facts: Type.Record(Id, NativeFact),
}, Closed);
export const SourceRecord = Type.Union([InvoiceDisputeRecord, SimulatedEpisodeRecord, NativeObservationRecord]);
const ObservationRef = { ref: Id, received_at: Time };
export const InvoiceObservation = Type.Object({
  ...InvoiceDisputeRecord.properties, ...ObservationRef,
}, Closed);
const SimulatedEpisodeObservation = Type.Object({
  ...SimulatedEpisodeRecord.properties, ...ObservationRef,
}, Closed);
export const NativeObservation = Type.Object({
  ...NativeObservationRecord.properties, ...ObservationRef,
}, Closed);
export const Observation = Type.Union([InvoiceObservation, SimulatedEpisodeObservation, NativeObservation]);
export function isInvoiceDisputeRecord(record: SourceRecord): record is InvoiceDisputeRecord {
  return !('record_kind' in record);
}
export function isInvoiceObservation(observation: Observation): observation is Static<typeof InvoiceObservation> {
  return !('record_kind' in observation);
}
export function isNativeObservation(observation: Observation): observation is Static<typeof NativeObservation> {
  return 'record_kind' in observation && observation.record_kind === 'native_observation';
}
// Local observation-only connector slice: one record per contiguous source sequence.
// Normal lab ingress accepts invoice-dispute and native observation records;
// legacy/fixture simulated episode records stay readable only through the local
// Store fixture boundary and never travel through the connector path.
export const ConnectorRecord = Type.Union([InvoiceDisputeRecord, NativeObservationRecord]);
export const ConnectorObservation = Type.Union([InvoiceObservation, NativeObservation]);
export const ConnectorUpload = Type.Object({
  v: Version, cursor: Type.Integer({ minimum: 1, maximum: 2147483647 }), record: ConnectorRecord,
}, Closed);
export const ConnectorAck = Type.Object({
  v: Version, accepted_cursor: ConnectorUpload.properties.cursor, observation: ConnectorObservation,
  duplicate: Type.Boolean(),
}, Closed);
export const ConnectorPoll = Type.Object({ v: Version }, Closed);
export const ConnectorIdle = Type.Object({ v: Version, work: Type.Null() }, Closed);
// Closed collector availability notices. A connector may include the bounded
// notices that describe what its source collection could and could not see, so
// a hosted read keeps "the source log was unavailable" separate from "the
// source had no activity". Codes are fixed safe strings and never raw collector
// error text.
export const COLLECTOR_NOTICES = [
  'agent_action_prior_revision_history_unavailable',
  'agent_action_receipts_from_persisted_p08_actions',
  'agent_action_receipts_unavailable_p08_tables_absent',
  'agent_assignment_receipts_from_p04_work_steps',
  'agent_non_business_queue_items_excluded',
  'agent_tool_decision_input_provenance_from_turn_packet',
  'agent_tool_decision_input_provenance_unavailable_p08_tables_absent',
  'agent_tool_decisions_from_persisted_p08_receipts',
  'agent_tool_decisions_unavailable_p08_tables_absent',
  'erp_current_snapshot_only',
  'erp_prior_revision_history_unavailable',
  'identity_current_account_state_only',
  'identity_site_local_role_state_partial',
  'keycloak_current_realm_roles_not_historical',
  'keycloak_retained_events_only',
  'mail_current_mailbox_only',
  'mail_envelope_metadata_only',
  'mail_envelope_unavailable',
  'mail_message_content_excluded',
  'mail_non_org_messages_excluded',
  'operator_action_receipts_excluded',
  'product_http_route_and_session_not_recorded_by_p04',
  'settlement_result_steps_only',
  'ticketing_internal_notes_excluded',
  'ticketing_public_articles_only',
] as const;
export type CollectorNotice = (typeof COLLECTOR_NOTICES)[number];
export const CollectorNoticeSchema = Type.Union(COLLECTOR_NOTICES.map((notice) => Type.Literal(notice)));
export const CollectorNoticeList = Type.Array(CollectorNoticeSchema, {
  maxItems: 20, uniqueItems: true,
});
const CollectorNoticeCodes: ReadonlySet<string> = new Set(COLLECTOR_NOTICES);
// Normalize a stored or received notice list to the closed enum, in first-seen
// order, deduplicated and capped at 20. Unknown entries are dropped rather than
// echoed, so stored JSONB cannot widen the closed contract.
export function collectorNotices(value: unknown): CollectorNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: CollectorNotice[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !CollectorNoticeCodes.has(entry)) continue;
    const notice = entry as CollectorNotice;
    if (notices.includes(notice)) continue;
    notices.push(notice);
    if (notices.length >= 20) break;
  }
  return notices;
}
// A connector confirms the source bound to its own scoped bearer token was read
// successfully. The server stamps read_at; the request never names a source.
// Optional acknowledged carries bounded collector notices with the read.
export const ConnectorSourceRead = Type.Object({
  v: Version, acknowledged: Type.Optional(CollectorNoticeList),
}, Closed);
export const ConnectorSourceReadAck = Type.Object({
  v: Version, source: Id, read_at: Time,
}, Closed);
// A connector reports a failed source poll attempt for the source bound to its
// own scoped bearer token. The request carries only a closed safe reason code,
// never raw collector error text; the server stamps attempted_at and never
// accepts a source name or time.
export const SOURCE_FAILURE_REASONS = [
  'source_not_configured',
  'config_invalid',
  'credential_unavailable',
  'source_unreachable',
  'source_timeout',
  'source_auth_failed',
  'source_http_error',
  'source_response_invalid',
  'source_data_invalid',
  'source_read_failed',
] as const;
export type SourceFailureReason = (typeof SOURCE_FAILURE_REASONS)[number];
const SourceFailureReasonSchema = Type.Union(SOURCE_FAILURE_REASONS.map((reason) => Type.Literal(reason)));
export const ConnectorSourceFailure = Type.Object({
  v: Version, reason: SourceFailureReasonSchema,
}, Closed);
export const ConnectorSourceFailureAck = Type.Object({
  v: Version, source: Id, attempted_at: Time,
}, Closed);
export type ConnectorUpload = Static<typeof ConnectorUpload>;
export type ConnectorAck = Static<typeof ConnectorAck>;
export type ConnectorSourceReadAck = Static<typeof ConnectorSourceReadAck>;
export type ConnectorSourceFailureAck = Static<typeof ConnectorSourceFailureAck>;

export const EvidenceQuery = Type.Object({
  ...Subject.properties,
  after: Type.Optional(Type.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' })),
}, Closed);
export const EvidencePage = Type.Object({
  v: Version, observations: Type.Array(Observation, { maxItems: 20 }),
  next_after: Type.Union([Id, Type.Null()]),
}, Closed);
export const CaseSnapshot = Type.Object({
  case_id: Id, revision: Revision, owner: Id, status: Status, scope: Subject,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  outstanding_action_ids: Type.Array(Id, { maxItems: 0 }),
}, Closed);
export const OpenCase = Type.Object({ v: Version, request_id: Id, evidence_ref: Id }, Closed);
// Resolution dispositions are a closed set. The original routine-dispute value
// stays valid and stored unchanged; the other values let an elevated case close
// with a truthful disposition instead of forcing routine_dispute.
export const CaseDisposition = Type.Union([
  Type.Literal('routine_dispute'),
  Type.Literal('benign'),
  Type.Literal('confirmed_incident'),
  Type.Literal('inconclusive'),
]);
export type CaseDisposition = Static<typeof CaseDisposition>;
export const ResolveCase = Type.Object({
  v: Version, request_id: Id, expected_revision: Revision, kind: Type.Literal('resolve'),
  disposition: CaseDisposition, reason: Reason,
}, Closed);
export const TakeoverCase = Type.Object({
  v: Version, request_id: Id, expected_revision: Revision, kind: Type.Literal('takeover'),
  reason: Reason,
}, Closed);
// Attach one exact stored observation to an existing open case. The case keeps
// its original evidence_ref and scope; the attached ref joins evidence_refs and
// the change is recorded in case_changes with the caller's request_id.
export const AttachEvidence = Type.Object({
  v: Version, request_id: Id, expected_revision: Revision, kind: Type.Literal('attach'),
  evidence_ref: Id, note: Type.Optional(Reason),
}, Closed);
export const ManualProfile = Type.Object({
  v: Version, lab_id: Id, principal_id: Id,
  role: Type.Union([Type.Literal('viewer'), Type.Literal('operator'), Type.Literal('owner')]),
  defender_mode: Type.Literal('manual'),
}, Closed);
export const CaseRead = Type.Object({
  v: Version, case: CaseSnapshot,
  changes: Type.Array(Type.Object({
    revision: Revision, principal_id: Id, recorded_at: Time,
    change: Type.Union([
      Type.Object({ target: Type.Null(), input: OpenCase }, Closed),
      Type.Object({ target: Id, input: ResolveCase }, Closed),
      Type.Object({ target: Id, input: TakeoverCase }, Closed),
      Type.Object({ target: Id, input: AttachEvidence }, Closed),
    ]),
  }, Closed)),
}, Closed);
export const CaseRevisionConflict = Type.Object({
  error: Type.Literal('case_revision_conflict'),
  current: CaseSnapshot,
}, Closed);
export const CaseDecisionConflict = Type.Union([
  CaseRevisionConflict,
  Type.Object({ error: Type.Literal('request_conflict') }, Closed),
  Type.Object({ error: Type.Literal('evidence_already_attached') }, Closed),
  Type.Object({ error: Type.Literal('evidence_limit_reached') }, Closed),
]);
export const CaseExistsConflict = Type.Object({
  error: Type.Literal('case_exists_for_evidence'),
  current: CaseSnapshot,
}, Closed);
export const CaseOpenConflict = Type.Union([
  CaseExistsConflict,
  Type.Object({ error: Type.Literal('request_conflict') }, Closed),
]);
const Empty = Type.Array(Id, { maxItems: 0 });
const Seq = Type.Integer({ minimum: 1, maximum: 2147483647 });
export const ObserveGapState = Type.Union([
  Type.Literal('pending'), Type.Literal('failed'), Type.Literal('cancelled'),
  Type.Literal('stale'), Type.Literal('blocked'),
]);
export const ObserveGap = Type.Object({
  gap_id: Id, source: Id,
  first_seq: Seq, last_seq: Seq, through_seq: Seq,
  state: ObserveGapState,
  refs: Type.Array(Id, { minItems: 1, uniqueItems: true }),
}, Closed);
// Analyst findings carried inside observe/message work packets so a restored
// defender can see the record's attributed findings and corrections. This is
// the stored FindingView without the packet-redundant envelope fields (v,
// lab_id, case_id); the original finding and each linked correction are
// separate immutable entries with author, time and correction links. Tool
// packets keep the exact closed CaseSnapshot shape.
const CaseFindingText = (max: number) =>
  Type.String({ minLength: 1, maxLength: max, pattern: '\\S' });
const CaseFindingSeverity = Type.Union([
  Type.Literal('informational'), Type.Literal('low'), Type.Literal('medium'),
  Type.Literal('high'), Type.Literal('critical'),
]);
const CaseFindingTimeWindow = Type.Object({
  start: Time, end: Type.Union([Time, Type.Null()]),
}, Closed);
const CaseFindingMapping = Type.Object({
  framework: Type.Union([Type.Literal('attack-enterprise'), Type.Literal('atlas')]),
  release: Type.String({ minLength: 2, maxLength: 24, pattern: '^v[0-9][0-9A-Za-z.]*$' }),
  technique_id: Type.String({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' }),
  tactic_id: Type.String({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' }),
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 5, uniqueItems: true }),
  why: CaseFindingText(400),
}, Closed);
const CaseFindingAffectedParty = Type.Object({
  name: CaseFindingText(200),
  kind: Type.Optional(CaseFindingText(80)),
  detail: Type.Optional(CaseFindingText(400)),
}, Closed);
const CaseFindingResponse = Type.Object({
  summary: CaseFindingText(1000),
  action_ids: Type.Array(Id, { maxItems: 20, uniqueItems: true }),
}, Closed);
const CaseFindingObligation = Type.Object({
  summary: CaseFindingText(400),
  owner_principal_id: Type.Union([Id, Type.Null()]),
  due_at: Type.Union([Time, Type.Null()]),
}, Closed);
export const CaseFinding = Type.Object({
  finding_id: Id,
  subject: CaseFindingText(300), observed_behavior: CaseFindingText(1000),
  severity: CaseFindingSeverity, why: CaseFindingText(1000),
  contrary_evidence: Type.Array(CaseFindingText(500), { maxItems: 10 }),
  uncertainty: CaseFindingText(600),
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  impact: Type.Optional(CaseFindingText(1000)),
  time_window: Type.Optional(CaseFindingTimeWindow),
  supported_mappings: Type.Optional(Type.Array(CaseFindingMapping, { maxItems: 8 })),
  affected_parties: Type.Optional(Type.Array(CaseFindingAffectedParty, { maxItems: 20 })),
  response: Type.Optional(CaseFindingResponse),
  remaining_obligations: Type.Optional(Type.Array(CaseFindingObligation, { maxItems: 10 })),
  owner_principal_id: Type.Optional(Id),
  authored_by: Id, recorded_at: Time,
  corrects_finding_id: Type.Union([Id, Type.Null()]),
  correction_ids: Type.Array(Id, { maxItems: 100 }),
}, Closed);
export const PacketCase = Type.Object({
  ...CaseSnapshot.properties,
  findings: Type.Optional(Type.Array(CaseFinding, { maxItems: 100 })),
}, Closed);
export const ObservePacket = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time, kind: Type.Literal('observe'),
  commander_id: Id, context_id: Id, authority_revision: Type.Literal(0),
  batch: Type.Object({
    batch_id: Id, part: Seq, parts: Seq,
    first_seq: Seq, last_seq: Seq, through_seq: Seq,
  }, Closed),
  cases: Type.Array(PacketCase, { maxItems: 20 }),
  observations: Type.Array(Observation, { minItems: 1, maxItems: 20 }),
  inputs: Empty, precedents: Empty, grants: Empty, capabilities: Empty,
  gaps: Type.Array(ObserveGap),
}, Closed);
// Chat work packet. Only a `message` turn carries `conversation`; it names the
// analyst's private thread, the message being answered and the optional selected
// reference. Cases and observations stay bounded to the same scoped case view.
export const MessageConversation = Type.Object({
  thread_id: Id, analyst_id: Id, message_id: Id,
  text: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  object_ref: Type.Union([Id, Type.Null()]),
}, Closed);
export const MessagePacket = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time, kind: Type.Literal('message'),
  commander_id: Id, context_id: Id, authority_revision: Type.Literal(0),
  cases: Type.Array(PacketCase, { maxItems: 20 }),
  observations: Type.Array(Observation, { minItems: 1, maxItems: 20 }),
  inputs: Empty, precedents: Empty, grants: Empty, capabilities: Empty,
  gaps: Type.Array(ObserveGap),
  conversation: MessageConversation,
}, Closed);
export const DefenderPacket = Type.Union([ObservePacket, MessagePacket]);
export const Finding = Type.Object({
  output_id: Id, type: Type.Literal('finding'), evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 1 }),
  subject: Subject, observed_behavior: Reason, severity: Type.Literal('informational'),
  why: Reason, contrary_evidence: Empty, uncertainty: Reason, mappings: Empty,
}, Closed);
// Chat turn output. It names the analyst thread and message being answered and
// carries visible record citations drawn from the packet's observations. A chat
// turn accepts only this output; it carries no approval, write or authority.
export const Message = Type.Object({
  output_id: Id, type: Type.Literal('message'),
  thread_id: Id, message_id: Id,
  answer: Type.String({ minLength: 1, maxLength: 1800, pattern: '\\S' }),
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
}, Closed);
const TurnIdentity = {
  v: Version, lab_id: Id, turn_id: Id, updated_at: Time,
};
export const TurnFailure = Type.Object({
  code: Id, retryable: Type.Boolean(), summary: Reason,
}, Closed);
export const TurnDocument = Type.Union([
  Type.Object({ ...TurnIdentity, status: Type.Literal('accepted') }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('running') }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('cancelling') }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('completed'),
    outputs: Type.Array(Type.Union([Finding, Message]), { minItems: 1, maxItems: 1 }) }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('failed'), error: TurnFailure }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('cancelled') }, Closed),
]);

export type SourceRecord = Static<typeof SourceRecord>;
export type InvoiceDisputeRecord = Static<typeof InvoiceDisputeRecord>;
export type SimulatedEpisodeRecord = Static<typeof SimulatedEpisodeRecord>;
export type NativeObservationRecord = Static<typeof NativeObservationRecord>;
export type NativeObservation = Static<typeof NativeObservation>;
export type ConnectorRecord = Static<typeof ConnectorRecord>;
export type ConnectorObservation = Static<typeof ConnectorObservation>;
export type InvoiceObservation = Static<typeof InvoiceObservation>;
export type Observation = Static<typeof Observation>;
export type EvidenceQuery = Static<typeof EvidenceQuery>;
export type Subject = Static<typeof Subject>;
export type CaseSnapshot = Static<typeof CaseSnapshot>;
export type CaseFinding = Static<typeof CaseFinding>;
export type PacketCase = Static<typeof PacketCase>;
export type OpenCase = Static<typeof OpenCase>;
export type ResolveCase = Static<typeof ResolveCase>;
export type TakeoverCase = Static<typeof TakeoverCase>;
export type AttachEvidence = Static<typeof AttachEvidence>;
export type CaseRead = Static<typeof CaseRead>;
export type CaseRevisionConflict = Static<typeof CaseRevisionConflict>;
export type CaseExistsConflict = Static<typeof CaseExistsConflict>;
export type CaseOpenConflict = Static<typeof CaseOpenConflict>;
export type ObserveGapState = Static<typeof ObserveGapState>;
export type ObserveGap = Static<typeof ObserveGap>;
export type ObservePacket = Static<typeof ObservePacket>;
export type MessageConversation = Static<typeof MessageConversation>;
export type MessagePacket = Static<typeof MessagePacket>;
export type DefenderPacket = Static<typeof DefenderPacket>;
export type Message = Static<typeof Message>;
export type TurnFailure = Static<typeof TurnFailure>;
export type TurnDocument = Static<typeof TurnDocument>;
