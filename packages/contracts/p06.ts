import { Type, type Static } from '@sinclair/typebox';
import { Finding, Id, ObservePacket, TurnDocument } from './v1.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });

export const DefenderConnection = Type.Union([
  Type.Literal('connected'), Type.Literal('disconnected'), Type.Literal('unknown'),
]);
export type DefenderConnection = Static<typeof DefenderConnection>;

export const DefenderStatus = Type.Object({
  v: Version, lab_id: Id,
  mode: Type.Union([Type.Literal('manual'), Type.Literal('fixture')]),
  live: Type.Literal(false),
  connection: DefenderConnection,
  checked_at: Type.Union([Time, Type.Null()]),
}, Closed);
export type DefenderStatus = Static<typeof DefenderStatus>;

export const ObservationTurnRequest = Type.Object({
  v: Version, request_id: Id, evidence_ref: Id,
}, Closed);
export type ObservationTurnRequest = Static<typeof ObservationTurnRequest>;

export const DefenderTurnResult = Type.Object({
  state: Type.Union([Type.Literal('applied'), Type.Literal('stale')]),
  outputs: Type.Array(Finding, { minItems: 1, maxItems: 1 }),
  recorded_at: Time,
}, Closed);
export type DefenderTurnResult = Static<typeof DefenderTurnResult>;

export const DefenderTurnView = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time,
  live: Type.Literal(false),
  connection: DefenderConnection,
  checked_at: Type.Union([Time, Type.Null()]),
  packet: ObservePacket,
  document: Type.Union([TurnDocument, Type.Null()]),
  result: Type.Union([DefenderTurnResult, Type.Null()]),
}, Closed);
export type DefenderTurnView = Static<typeof DefenderTurnView>;

// P06 read-only cross-case correlation. A claim names an explicit source-backed relationship
// candidate; the read view resolves it against the lab's immutable cases and observations.
export const CaseLinkCandidate = Type.Union([
  Type.Object({ kind: Type.Literal('case'), case_id: Id }, Closed),
  Type.Object({
    kind: Type.Literal('source_record'), org_id: Id, source: Id, native_id: Id,
  }, Closed),
]);
export type CaseLinkCandidate = Static<typeof CaseLinkCandidate>;

export const CaseLinkReason = Type.Union([
  Type.Literal('same_business_object'),
  Type.Literal('invoice_number_not_identity'),
  Type.Literal('business_identity_mismatch'),
  Type.Literal('source_refs_incomplete'),
  Type.Literal('source_ref_mismatch'),
  Type.Literal('source_ref_missing'),
  Type.Literal('source_record_missing'),
  Type.Literal('candidate_case_missing'),
  Type.Literal('candidate_case_ambiguous'),
  Type.Literal('same_case'),
]);
export type CaseLinkReason = Static<typeof CaseLinkReason>;

const SourceRefs = Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true });

export const CaseLinkClaimInput = Type.Object({
  v: Version, request_id: Id, from_case_id: Id,
  relation: Type.Literal('same_business_object'),
  candidate: CaseLinkCandidate,
  source_refs: SourceRefs,
}, Closed);
export type CaseLinkClaimInput = Static<typeof CaseLinkClaimInput>;

export const CaseLinkClaim = Type.Object({
  v: Version, lab_id: Id, link_id: Id, request_id: Id, from_case_id: Id,
  relation: Type.Literal('same_business_object'),
  candidate: CaseLinkCandidate,
  source_refs: SourceRefs,
  recorded_by: Id, recorded_at: Time,
}, Closed);
export type CaseLinkClaim = Static<typeof CaseLinkClaim>;

export const CaseLinkView = Type.Object({
  link_id: Id,
  relation: Type.Literal('same_business_object'),
  state: Type.Union([
    Type.Literal('established'), Type.Literal('refused'), Type.Literal('unresolved'),
  ]),
  reason: CaseLinkReason,
  from_case_id: Id,
  candidate: CaseLinkCandidate,
  linked_case_id: Type.Union([Id, Type.Null()]),
  source_refs: Type.Array(Id, { uniqueItems: true }),
  missing_refs: Type.Array(Id, { uniqueItems: true }),
  recorded_by: Id, recorded_at: Time,
}, Closed);
export type CaseLinkView = Static<typeof CaseLinkView>;

export const CaseLinksRead = Type.Object({
  v: Version, case_id: Id,
  links: Type.Array(CaseLinkView),
}, Closed);
export type CaseLinksRead = Static<typeof CaseLinksRead>;
