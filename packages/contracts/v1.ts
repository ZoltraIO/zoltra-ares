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
export const SourceRecord = Type.Object({
  v: Version, subject: Subject, native_id: Id, source_revision: Revision,
  occurred_at: Time, actor: Type.Union([Id, Type.Null()]),
  actor_kind: Type.Union([Type.Literal('human'), Type.Literal('service'), Type.Literal('unknown')]),
  operation: Type.Literal('invoice.dispute.recorded'), result: Type.Literal('recorded'),
  facts: Type.Object({
    invoice_number: Id, amount_minor: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    currency: Type.String({ pattern: '^[A-Z]{3}$' }),
  }, Closed),
}, Closed);
export const Observation = Type.Object({
  ...SourceRecord.properties, ref: Id, received_at: Time,
}, Closed);
// Local observation-only connector slice: one record per contiguous source sequence.
export const ConnectorUpload = Type.Object({
  v: Version, cursor: Type.Integer({ minimum: 1, maximum: 2147483647 }), record: SourceRecord,
}, Closed);
export const ConnectorAck = Type.Object({
  v: Version, accepted_cursor: ConnectorUpload.properties.cursor, observation: Observation,
  duplicate: Type.Boolean(),
}, Closed);
export const ConnectorPoll = Type.Object({ v: Version }, Closed);
export const ConnectorIdle = Type.Object({ v: Version, work: Type.Null() }, Closed);
export type ConnectorUpload = Static<typeof ConnectorUpload>;
export type ConnectorAck = Static<typeof ConnectorAck>;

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
export const ResolveCase = Type.Object({
  v: Version, request_id: Id, expected_revision: Revision, kind: Type.Literal('resolve'),
  disposition: Type.Literal('routine_dispute'), reason: Reason,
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
]);
const Empty = Type.Array(Id, { maxItems: 0 });
export const ObservePacket = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time, kind: Type.Literal('observe'),
  commander_id: Id, context_id: Id, authority_revision: Type.Literal(0),
  batch: Type.Object({
    batch_id: Id, part: Type.Literal(1), parts: Type.Literal(1),
    first_seq: Type.Literal(1), last_seq: Type.Literal(1), through_seq: Type.Literal(1),
  }, Closed),
  cases: Type.Array(CaseSnapshot, { maxItems: 20 }),
  observations: Type.Array(Observation, { minItems: 1, maxItems: 1 }),
  inputs: Empty, precedents: Empty, grants: Empty, capabilities: Empty, gaps: Empty,
}, Closed);
export const Finding = Type.Object({
  output_id: Id, type: Type.Literal('finding'), evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 1 }),
  subject: Subject, observed_behavior: Reason, severity: Type.Literal('informational'),
  why: Reason, contrary_evidence: Empty, uncertainty: Reason, mappings: Empty,
}, Closed);
const TurnIdentity = {
  v: Version, lab_id: Id, turn_id: Id, updated_at: Time,
};
export const TurnDocument = Type.Union([
  Type.Object({ ...TurnIdentity, status: Type.Literal('accepted') }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('cancelling') }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('completed'),
    outputs: Type.Array(Finding, { minItems: 1, maxItems: 1 }) }, Closed),
  Type.Object({ ...TurnIdentity, status: Type.Literal('cancelled') }, Closed),
]);

export type SourceRecord = Static<typeof SourceRecord>;
export type Observation = Static<typeof Observation>;
export type EvidenceQuery = Static<typeof EvidenceQuery>;
export type Subject = Static<typeof Subject>;
export type CaseSnapshot = Static<typeof CaseSnapshot>;
export type OpenCase = Static<typeof OpenCase>;
export type ResolveCase = Static<typeof ResolveCase>;
export type CaseRead = Static<typeof CaseRead>;
export type CaseRevisionConflict = Static<typeof CaseRevisionConflict>;
export type ObservePacket = Static<typeof ObservePacket>;
export type TurnDocument = Static<typeof TurnDocument>;
