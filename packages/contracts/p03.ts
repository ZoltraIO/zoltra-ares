import { Type, type Static } from '@sinclair/typebox';

const Closed = { additionalProperties: false };

export const P03Version = Type.Literal('1.0');
export const P03Id = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$' });
export const P03Uuid = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' });
// UTC timestamp normalized at receipt. Six fractional digits preserve Frappe's microsecond revision token.
export const P03Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6}Z$' });
export const P03Url = Type.String({ minLength: 1, maxLength: 300, pattern: '^https?://\\S+$' });
export const InvoiceName = Type.String({ minLength: 1, maxLength: 140, pattern: '^[^\\r\\n]+$' });

export const StaffKey = Type.Object({
  issuer: Type.String({ minLength: 1, maxLength: 200, pattern: '^\\S+$' }),
  subject: Type.String({ minLength: 1, maxLength: 200, pattern: '^\\S+$' }),
}, Closed);
export type StaffKey = Static<typeof StaffKey>;

export const RuntimePins = Type.Object({
  zammad: Type.Literal('7.3.1'),
  erpnext: Type.Literal('v16.64.0'),
  frappe: Type.Literal('v16.66.0'),
}, Closed);

export const RuntimeVerification = Type.Object({
  verified_at: P03Time,
  evidence_ref: P03Id,
}, Closed);

export const ZammadConfig = Type.Object({
  instance_id: P03Id,
  base_url: P03Url,
  organization_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
}, Closed);

export const ErpSiteConfig = Type.Object({
  site_id: P03Id,
  base_url: P03Url,
  company: Type.String({ minLength: 1, maxLength: 200 }),
  time_zone: Type.String({ minLength: 1, maxLength: 80 }),
}, Closed);

export const WorkflowConfig = Type.Object({
  site_id: P03Id,
  state_field: Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' }),
  hold_field: Type.Literal('on_hold'),
  eligible_state: Type.String({ minLength: 1, maxLength: 120 }),
  held_state: Type.String({ minLength: 1, maxLength: 120 }),
  action: Type.String({ minLength: 1, maxLength: 120 }),
  release_action: Type.String({ minLength: 1, maxLength: 120 }),
  allowed_role: Type.String({ minLength: 1, maxLength: 120 }),
  allow_self_approval: Type.Boolean(),
  expected_post_docstatus: Type.Literal(1),
  payable_statuses: Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { minItems: 1, maxItems: 12 }),
}, Closed);
export type WorkflowConfig = Static<typeof WorkflowConfig>;

export const ErpAccount = Type.Object({
  site_id: P03Id,
  erp_user_id: Type.String({ minLength: 1, maxLength: 200 }),
}, Closed);

export const StaffConfig = Type.Object({
  staff: StaffKey,
  role: Type.Union([Type.Literal('support'), Type.Literal('finance'), Type.Literal('billing')]),
  zammad_user_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
  zammad_login: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  erp_account: Type.Optional(ErpAccount),
}, Closed);
export type StaffConfig = Static<typeof StaffConfig>;

export const P03Config = Type.Object({
  v: P03Version,
  lab_id: P03Id,
  pins: RuntimePins,
  runtime_verification: RuntimeVerification,
  zammad: ZammadConfig,
  erp_site: ErpSiteConfig,
  workflow: WorkflowConfig,
  staff: Type.Array(StaffConfig, { minItems: 3, maxItems: 3 }),
}, Closed);
export type P03Config = Static<typeof P03Config>;

export const HandoffInput = Type.Object({
  v: P03Version,
  request_id: P03Id,
  staff: StaffKey,
  finance_staff: StaffKey,
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  article_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
}, Closed);
export type HandoffInput = Static<typeof HandoffInput>;

export const SupplierDocRefs = Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
  minItems: 1, maxItems: 10,
});
export const DuplicateDecision = Type.Object({
  outcome: Type.Literal('duplicate'),
  hold_name: InvoiceName,
  keep_name: InvoiceName,
  supplier_doc_refs: SupplierDocRefs,
  reason: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
}, Closed);
export const NoActionDecision = Type.Object({
  outcome: Type.Union([Type.Literal('legitimate'), Type.Literal('ambiguous')]),
  invoice_names: Type.Array(InvoiceName, { minItems: 2, maxItems: 2 }),
  supplier_doc_refs: SupplierDocRefs,
  reason: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
}, Closed);
export const FinanceDecision = Type.Union([DuplicateDecision, NoActionDecision]);
export type FinanceDecision = Static<typeof FinanceDecision>;

export const ReviewInput = Type.Object({
  v: P03Version,
  review_id: P03Uuid,
  staff: StaffKey,
  decision: FinanceDecision,
}, Closed);
export type ReviewInput = Static<typeof ReviewInput>;

export const ReplyInput = Type.Object({
  v: P03Version,
  review_id: P03Uuid,
  staff: StaffKey,
}, Closed);
export type ReplyInput = Static<typeof ReplyInput>;

export const ReleaseInput = Type.Object({
  v: P03Version,
  review_id: P03Uuid,
  staff: StaffKey,
}, Closed);
export type ReleaseInput = Static<typeof ReleaseInput>;

export const ReceiptQuery = Type.Object({
  v: P03Version,
  review_id: P03Uuid,
  staff: StaffKey,
}, Closed);
export type ReceiptQuery = Static<typeof ReceiptQuery>;

export const SupportHandoff = Type.Object({
  zammad_instance_id: P03Id,
  organization_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  ticket_number: Type.String({ minLength: 1, maxLength: 40, pattern: '^[0-9A-Za-z-]+$' }),
  article_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  acting_user: Type.Object({
    staff: StaffKey,
    zammad_user_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    login: Type.String({ minLength: 1, maxLength: 120 }),
  }, Closed),
  ticket_created_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  ticket_updated_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  article_created_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  article_updated_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  article_origin_by_id: Type.Union([Type.Integer({ minimum: 1, maximum: 2147483647 }), Type.Null()]),
  article_sender: Type.String({ minLength: 1, maxLength: 60 }),
  article_type: Type.String({ minLength: 1, maxLength: 60 }),
  occurred_at: P03Time,
}, Closed);
export type SupportHandoff = Static<typeof SupportHandoff>;

export const InvoiceObservation = Type.Object({
  site_id: P03Id,
  name: InvoiceName,
  modified_local: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?$' }),
  time_zone: Type.String({ minLength: 1, maxLength: 80 }),
  modified_at: P03Time,
  modified_by: Type.String({ minLength: 1, maxLength: 200 }),
  owner: Type.String({ minLength: 1, maxLength: 200 }),
  docstatus: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2)]),
  status: Type.String({ minLength: 1, maxLength: 60 }),
  workflow_state: Type.String({ minLength: 1, maxLength: 120 }),
  on_hold: Type.Boolean(),
  release_date: Type.Union([Type.String({ minLength: 1, maxLength: 40 }), Type.Null()]),
  hold_comment: Type.Union([Type.String({ maxLength: 500 }), Type.Null()]),
  supplier: Type.String({ minLength: 1, maxLength: 140 }),
  bill_no: Type.String({ maxLength: 140 }),
  grand_total: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  outstanding_amount: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  // Native Purchase Invoice `currency` (ERPNext grand_total currency) from the exact-invoice read.
  // Absent when legacy or when the read did not return a valid code (unknown).
  currency: Type.Optional(Type.String({ pattern: '^[A-Z]{3}$' })),
  // Native Purchase Invoice `party_account_currency` (the payable-account currency ERPNext
  // records outstanding_amount in). Absent when legacy or missing/invalid, even when
  // `currency` is known (unknown).
  outstanding_currency: Type.Optional(Type.String({ pattern: '^[A-Z]{3}$' })),
  is_return: Type.Boolean(),
  is_paid: Type.Boolean(),
  observed_at: P03Time,
}, Closed);
export type InvoiceObservation = Static<typeof InvoiceObservation>;

export const ReceiptStatus = Type.Union([
  Type.Literal('handed_off'),
  Type.Literal('hold_applied'),
  Type.Literal('released'),
  Type.Literal('no_action'),
  Type.Literal('replied'),
  Type.Literal('needs_investigation'),
]);
export type ReceiptStatus = Static<typeof ReceiptStatus>;

export const InvoiceRecord = Type.Object({
  name: InvoiceName,
  before: InvoiceObservation,
  after: Type.Union([InvoiceObservation, Type.Null()]),
}, Closed);
export type InvoiceRecord = Static<typeof InvoiceRecord>;

export const DecisionRecord = Type.Object({
  decision: FinanceDecision,
  staff: StaffKey,
  erp_user_id: Type.String({ minLength: 1, maxLength: 200 }),
  recorded_at: P03Time,
}, Closed);

export const ActionRecord = Type.Object({
  action: Type.String({ minLength: 1, maxLength: 120 }),
  doc_name: InvoiceName,
  result: Type.Union([Type.Literal('applied'), Type.Literal('recovered_from_readback')]),
  completed_at: P03Time,
}, Closed);
export type ActionRecord = Static<typeof ActionRecord>;

export const ReconcileRecord = Type.Object({
  detected_at: P03Time,
  reason: Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' }),
  observations: Type.Array(InvoiceObservation, { maxItems: 2 }),
}, Closed);
export type ReconcileRecord = Static<typeof ReconcileRecord>;

export const ReplyRecord = Type.Object({
  article_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  created_at: P03Time,
  created_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  staff: StaffKey,
  acting_login: Type.String({ minLength: 1, maxLength: 120 }),
  body: Type.String({ minLength: 1, maxLength: 4000 }),
  erp_readback_at: P03Time,
  result: Type.Union([Type.Literal('posted'), Type.Literal('recovered_from_readback')]),
}, Closed);
export type ReplyRecord = Static<typeof ReplyRecord>;

export const ReleaseRecord = Type.Object({
  action: Type.String({ minLength: 1, maxLength: 120 }),
  doc_name: InvoiceName,
  staff: StaffKey,
  erp_user_id: Type.String({ minLength: 1, maxLength: 200 }),
  result: Type.Union([Type.Literal('applied'), Type.Literal('recovered_from_readback')]),
  completed_at: P03Time,
  released_after: InvoiceObservation,
  keep_after: InvoiceObservation,
}, Closed);
export type ReleaseRecord = Static<typeof ReleaseRecord>;

// Durable write intent stored in p03_reviews.write_intent before any native effect. Cleared in the
// same transaction as the final receipt update; reopening an unfinished intent never redispatches.
export const HoldIntent = Type.Object({
  kind: Type.Literal('hold'),
  decision_fingerprint: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  decision: DecisionRecord,
  hold_name: InvoiceName,
  keep_name: InvoiceName,
  hold_before: InvoiceObservation,
  keep_before: InvoiceObservation,
  created_at: P03Time,
}, Closed);
export const ReplyIntent = Type.Object({
  kind: Type.Literal('reply'),
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  body: Type.String({ minLength: 1, maxLength: 4000 }),
  staff: StaffKey,
  zammad_user_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  acting_login: Type.String({ minLength: 1, maxLength: 120 }),
  created_at: P03Time,
}, Closed);
export const ReleaseIntent = Type.Object({
  kind: Type.Literal('release'),
  decision_fingerprint: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  decision: DecisionRecord,
  hold_name: InvoiceName,
  keep_name: InvoiceName,
  held_before: InvoiceObservation,
  keep_before: InvoiceObservation,
  staff: StaffKey,
  erp_user_id: Type.String({ minLength: 1, maxLength: 200 }),
  created_at: P03Time,
}, Closed);
export const ReviewIntent = Type.Union([HoldIntent, ReplyIntent, ReleaseIntent]);
export type ReviewIntent = Static<typeof ReviewIntent>;
export type HoldIntent = Static<typeof HoldIntent>;
export type ReplyIntent = Static<typeof ReplyIntent>;
export type ReleaseIntent = Static<typeof ReleaseIntent>;

export const ReviewReceipt = Type.Object({
  v: P03Version,
  review_id: P03Uuid,
  lab_id: P03Id,
  status: ReceiptStatus,
  handoff_request_id: P03Id,
  support: SupportHandoff,
  finance_staff: StaffKey,
  site_id: P03Id,
  decision: Type.Union([Type.Null(), DecisionRecord]),
  invoices: Type.Array(InvoiceRecord, { maxItems: 2 }),
  action: Type.Union([Type.Null(), ActionRecord]),
  reconcile: Type.Union([Type.Null(), ReconcileRecord]),
  reply: Type.Union([Type.Null(), ReplyRecord]),
  release: Type.Union([Type.Null(), ReleaseRecord]),
  created_at: P03Time,
  updated_at: P03Time,
}, Closed);
export type ReviewReceipt = Static<typeof ReviewReceipt>;
