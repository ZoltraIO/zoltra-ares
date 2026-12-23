import { Type, type Static } from '@sinclair/typebox';
import { DefenderPacket, Finding, Id, Message, ObserveGap, TurnDocument } from './v1.js';
import {
  ActionRecord, DecisionRecord, InvoiceName, InvoiceObservation, P03Uuid, ReceiptStatus,
  StaffKey, SupportHandoff,
} from './p03.js';
import { Commitment } from './p04.js';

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
  outputs: Type.Array(Type.Union([Finding, Message]), { minItems: 1, maxItems: 1 }),
  recorded_at: Time,
}, Closed);
export type DefenderTurnResult = Static<typeof DefenderTurnResult>;

export const DefenderTurnView = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time,
  live: Type.Literal(false),
  connection: DefenderConnection,
  checked_at: Type.Union([Time, Type.Null()]),
  packet: DefenderPacket,
  document: Type.Union([TurnDocument, Type.Null()]),
  result: Type.Union([DefenderTurnResult, Type.Null()]),
}, Closed);
export type DefenderTurnView = Static<typeof DefenderTurnView>;

// Read-only view of one lab source's durable arrival cursor and outstanding
// observation ranges (including failed parts and observations that cannot fit alone).
export const DefenderSourceBatchView = Type.Object({
  v: Version, lab_id: Id, source: Id,
  cursor_seq: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  through_seq: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  gaps: Type.Array(ObserveGap),
}, Closed);
export type DefenderSourceBatchView = Static<typeof DefenderSourceBatchView>;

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

// P06 read-only source-backed job chain. A claim names exact recorded references from a
// P03 handoff request to the authenticated review job and the P04 obligation bound to that
// review. A claim only names a candidate: source access comes from the resolver's explicit
// ARES-lab and composed source-lab config, and the originating case's immutable evidence ref
// must be bound to the scoped handoff request by trusted composition wiring (never by a
// claim or recordClaim). The read view resolves committed P03/P04 records only; it never
// joins reviews or obligations by invoice number or timestamp.
export const JobChainObligationKind = Type.Union([
  Type.Literal('invoice_hold'), Type.Literal('ticket_reply'),
]);
export type JobChainObligationKind = Static<typeof JobChainObligationKind>;

export const JobChainClaimInput = Type.Object({
  v: Version, request_id: Id, from_case_id: Id,
  p03_lab_id: Id, handoff_request_id: Id, review_id: P03Uuid,
  p04_lab_id: Id, obligation_kind: JobChainObligationKind,
}, Closed);
export type JobChainClaimInput = Static<typeof JobChainClaimInput>;

export const JobChainClaim = Type.Object({
  v: Version, lab_id: Id, chain_id: Id, request_id: Id, from_case_id: Id,
  p03_lab_id: Id, handoff_request_id: Id, review_id: P03Uuid,
  p04_lab_id: Id, obligation_kind: JobChainObligationKind,
  recorded_by: Id, recorded_at: Time,
}, Closed);
export type JobChainClaim = Static<typeof JobChainClaim>;

export const JobChainReason = Type.Union([
  Type.Literal('source_backed_job_chain'),
  Type.Literal('job_record_missing'),
  Type.Literal('source_scope_mismatch'),
  Type.Literal('case_evidence_mismatch'),
  Type.Literal('handoff_binding_missing'),
  Type.Literal('request_reference_mismatch'),
  Type.Literal('approval_record_missing'),
  Type.Literal('change_unconfirmed'),
  Type.Literal('changed_object_not_recorded'),
  Type.Literal('changed_object_mismatch'),
  Type.Literal('change_not_current'),
  Type.Literal('obligation_record_missing'),
  Type.Literal('obligation_record_ambiguous'),
  Type.Literal('obligation_reference_mismatch'),
  Type.Literal('obligation_not_pending'),
]);
export type JobChainReason = Static<typeof JobChainReason>;

export const JobChainJobView = Type.Object({
  p03_lab_id: Id,
  review_id: P03Uuid,
  handoff_request_id: Id,
  status: ReceiptStatus,
  site_id: Id,
  finance_staff: StaffKey,
}, Closed);
export type JobChainJobView = Static<typeof JobChainJobView>;

export const JobChainInvoiceChange = Type.Object({
  name: InvoiceName,
  before: InvoiceObservation,
  after: InvoiceObservation,
}, Closed);
export type JobChainInvoiceChange = Static<typeof JobChainInvoiceChange>;

export const JobChainChangeView = Type.Object({
  action: ActionRecord,
  held: JobChainInvoiceChange,
  peer: JobChainInvoiceChange,
}, Closed);
export type JobChainChangeView = Static<typeof JobChainChangeView>;

export const JobChainView = Type.Object({
  chain_id: Id,
  state: Type.Union([
    Type.Literal('established'), Type.Literal('refused'), Type.Literal('unresolved'),
  ]),
  reason: JobChainReason,
  from_case_id: Id,
  p03_lab_id: Id,
  handoff_request_id: Id,
  review_id: P03Uuid,
  p04_lab_id: Id,
  obligation_kind: JobChainObligationKind,
  request: Type.Union([SupportHandoff, Type.Null()]),
  job: Type.Union([JobChainJobView, Type.Null()]),
  approval: Type.Union([DecisionRecord, Type.Null()]),
  change: Type.Union([JobChainChangeView, Type.Null()]),
  obligation: Type.Union([Commitment, Type.Null()]),
  recorded_by: Id,
  recorded_at: Time,
}, Closed);
export type JobChainView = Static<typeof JobChainView>;

export const JobChainsRead = Type.Object({
  v: Version, case_id: Id,
  chains: Type.Array(JobChainView),
}, Closed);
export type JobChainsRead = Static<typeof JobChainsRead>;

// P06 scoped staff question (Operations "Employee questions", staff.ask). A request
// names one allowed seat, a concise question, business record references and a case
// correlation ID. The connector sends a normal OpenRig message under the guardian's
// organizational contact through an injected deliverer. The delivery receipt and the
// attributed answer are separate; only the linked exchange is exposed for the case.
// Advice is never permission, assigned work or a business effect.
const StaffSeatRef = Type.String({ minLength: 1, maxLength: 200, pattern: '^\\S+$' });

export const StaffAskRequest = Type.Object({
  v: Version, request_id: Id, case_id: Id,
  seat: StaffSeatRef,
  question: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
  business_record_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
}, Closed);
export type StaffAskRequest = Static<typeof StaffAskRequest>;

export const StaffAnswerInput = Type.Object({
  v: Version, request_id: Id, question_id: Id,
  seat: StaffSeatRef,
  body: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
}, Closed);
export type StaffAnswerInput = Static<typeof StaffAnswerInput>;

export const StaffDeliveryStatus = Type.Union([
  Type.Literal('delivered'),
  Type.Literal('rendered_unconfirmed'),
  Type.Literal('recorded'),
  Type.Literal('retained'),
  Type.Literal('bridged'),
  Type.Literal('unconfirmed'),
]);
export type StaffDeliveryStatus = Static<typeof StaffDeliveryStatus>;

export const StaffQuestionDelivery = Type.Object({
  status: StaffDeliveryStatus,
  destination: StaffSeatRef,
  sender: StaffSeatRef,
  recorded_at: Time,
}, Closed);
export type StaffQuestionDelivery = Static<typeof StaffQuestionDelivery>;

export const StaffQuestionAnswer = Type.Object({
  seat: StaffSeatRef,
  body: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
  recorded_by: Id,
  recorded_at: Time,
}, Closed);
export type StaffQuestionAnswer = Static<typeof StaffQuestionAnswer>;

export const StaffQuestionView = Type.Object({
  question_id: Id,
  case_id: Id,
  seat: StaffSeatRef,
  question: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
  business_record_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  status: Type.Union([Type.Literal('open'), Type.Literal('answered')]),
  delivery: Type.Union([StaffQuestionDelivery, Type.Null()]),
  answer: Type.Union([StaffQuestionAnswer, Type.Null()]),
  recorded_by: Id,
  recorded_at: Time,
}, Closed);
export type StaffQuestionView = Static<typeof StaffQuestionView>;

export const StaffQuestionsRead = Type.Object({
  v: Version, case_id: Id,
  questions: Type.Array(StaffQuestionView),
}, Closed);
export type StaffQuestionsRead = Static<typeof StaffQuestionsRead>;

// P06 read-only inquiry seam (native parallel read-only delegation). An inquiry names one
// case and at least two independent investigation questions. Each child task packet carries
// the same case references and an explicit read-only available-operations list enforced at
// the adapter boundary; a child cannot perform or authorize a business or security write.
// Results are validated closed-world and stored without raw hostile payloads, and a parent
// synthesis must cite the same case references and the completed result question IDs.
export const ReadOnlyOperation = Type.Union([
  Type.Literal('evidence.read'),
  Type.Literal('entity.history'),
  Type.Literal('bill.read'),
  Type.Literal('bill.eligibility'),
  Type.Literal('business.status'),
]);
export type ReadOnlyOperation = Static<typeof ReadOnlyOperation>;

export const InquiryQuestionSpec = Type.Object({
  question_id: Id,
  question: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
}, Closed);
export type InquiryQuestionSpec = Static<typeof InquiryQuestionSpec>;

export const InquiryRequestInput = Type.Object({
  v: Version, request_id: Id, case_id: Id,
  questions: Type.Array(InquiryQuestionSpec, { minItems: 2, maxItems: 8 }),
}, Closed);
export type InquiryRequestInput = Static<typeof InquiryRequestInput>;

export const InquiryTask = Type.Object({
  v: Version, lab_id: Id, inquiry_id: Id, case_id: Id,
  question_id: Id,
  question: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
  case_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  available_operations: Type.Array(ReadOnlyOperation, { minItems: 1, uniqueItems: true }),
  expected_response: Type.Literal('read_only_finding'),
}, Closed);
export type InquiryTask = Static<typeof InquiryTask>;

export const InquiryChildResult = Type.Object({
  v: Version, lab_id: Id, inquiry_id: Id, question_id: Id,
  evidence_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  finding: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
  uncertainty: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
}, Closed);
export type InquiryChildResult = Static<typeof InquiryChildResult>;

export const InquiryRejectionReason = Type.Union([
  Type.Literal('write_not_allowed'),
  Type.Literal('authorization_not_allowed'),
  Type.Literal('evidence_ref_out_of_case'),
  Type.Literal('invalid_result'),
  Type.Literal('child_error'),
]);
export type InquiryRejectionReason = Static<typeof InquiryRejectionReason>;

export const InquiryRejection = Type.Object({
  reason: InquiryRejectionReason,
  recorded_at: Time,
}, Closed);
export type InquiryRejection = Static<typeof InquiryRejection>;

export const InquiryQuestionView = Type.Object({
  question_id: Id,
  question: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
  task: InquiryTask,
  status: Type.Union([
    Type.Literal('pending'), Type.Literal('completed'), Type.Literal('rejected'),
  ]),
  result: Type.Union([InquiryChildResult, Type.Null()]),
  rejection: Type.Union([InquiryRejection, Type.Null()]),
}, Closed);
export type InquiryQuestionView = Static<typeof InquiryQuestionView>;

export const InquirySynthesisInput = Type.Object({
  v: Version, request_id: Id, inquiry_id: Id, case_id: Id,
  case_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  question_ids: Type.Array(Id, { minItems: 2, maxItems: 8, uniqueItems: true }),
  synthesis: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
}, Closed);
export type InquirySynthesisInput = Static<typeof InquirySynthesisInput>;

export const InquirySynthesisView = Type.Object({
  synthesis_id: Id,
  case_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  question_ids: Type.Array(Id, { minItems: 2, maxItems: 8, uniqueItems: true }),
  synthesis: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
  recorded_by: Id,
  recorded_at: Time,
}, Closed);
export type InquirySynthesisView = Static<typeof InquirySynthesisView>;

export const InquiryView = Type.Object({
  inquiry_id: Id,
  case_id: Id,
  case_refs: Type.Array(Id, { minItems: 1, maxItems: 20, uniqueItems: true }),
  status: Type.Union([Type.Literal('pending'), Type.Literal('synthesized')]),
  questions: Type.Array(InquiryQuestionView, { minItems: 2, maxItems: 8 }),
  synthesis: Type.Union([InquirySynthesisView, Type.Null()]),
  recorded_by: Id,
  recorded_at: Time,
}, Closed);
export type InquiryView = Static<typeof InquiryView>;

export const InquiriesRead = Type.Object({
  v: Version, case_id: Id,
  inquiries: Type.Array(InquiryView),
}, Closed);
export type InquiriesRead = Static<typeof InquiriesRead>;
