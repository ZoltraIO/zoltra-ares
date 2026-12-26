import { Type, type Static } from '@sinclair/typebox';
import { Id } from './v1.js';
import { InvoiceName, InvoiceObservation, P03Time } from './p03.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });
const Code = Type.String({ minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*$' });
const Detail = Type.Union([Code, Type.Null()]);
const TargetRef = Type.String({
  minLength: 5, maxLength: 200,
  pattern: '^[a-z0-9][a-z0-9_-]{0,63}:ap:[A-Za-z0-9][A-Za-z0-9_.-]{0,139}$',
});

// A typed work item claimed by the Copperline lab connector. ARES keeps
// approval and dispatch authority; the connector can only perform the named
// native read, message or single authorized workflow transition.
export const InvoiceHoldWork = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.hold'),
  action_id: Id, case_id: Id, org_id: Id,
  target_ref: TargetRef, invoice_name: InvoiceName, expected_revision: P03Time,
  peer_ref: TargetRef, peer_name: InvoiceName,
  approval_ref: Id, approval_revision: P03Time, request_id: Id,
}, Closed);
export const InvoiceRecheckWork = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.recheck'),
  action_id: Id, org_id: Id,
  invoice_name: InvoiceName, peer_ref: TargetRef, peer_name: InvoiceName,
  expected_state: Type.Literal('held'),
}, Closed);
// Targeted read-only recheck for an unresolved edited-hold conflict. It names
// only the exact conflict invoice and never carries a peer, so the connector
// reads that one invoice and sends no native write. Ordinary invoice.recheck
// keeps the peer requirement.
export const InvoiceEditedRecheckWork = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.edited_recheck'),
  action_id: Id, org_id: Id,
  invoice_name: InvoiceName,
}, Closed);
export const TicketReplyWork = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('ticket.reply'),
  action_id: Id, case_id: Id, org_id: Id, ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  body: Type.String({ minLength: 1, maxLength: 1200, pattern: '\\S' }),
}, Closed);
export const ConnectorWork = Type.Union([
  InvoiceHoldWork, InvoiceRecheckWork, InvoiceEditedRecheckWork, TicketReplyWork,
]);
export type ConnectorWork = Static<typeof ConnectorWork>;
export type InvoiceHoldWork = Static<typeof InvoiceHoldWork>;
export type InvoiceRecheckWork = Static<typeof InvoiceRecheckWork>;
export type InvoiceEditedRecheckWork = Static<typeof InvoiceEditedRecheckWork>;
export type TicketReplyWork = Static<typeof TicketReplyWork>;

export const ConnectorWorkResponse = Type.Object({
  v: Version, work: Type.Union([ConnectorWork, Type.Null()]),
}, Closed);
export type ConnectorWorkResponse = Static<typeof ConnectorWorkResponse>;

export const WorkBeginInput = Type.Object({ v: Version, attempt_id: Id }, Closed);
export type WorkBeginInput = Static<typeof WorkBeginInput>;

export const WorkBeginResponse = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, authorized: Type.Boolean(),
  checked_at: Time, reason: Detail,
}, Closed);
export type WorkBeginResponse = Static<typeof WorkBeginResponse>;

export const HoldReceipt = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.hold'),
  outcome: Type.Union([Type.Literal('applied'), Type.Literal('refused'), Type.Literal('unknown')]),
  detail: Detail,
  // Null only when the observed ERP identity could not be established; an
  // unavailable identity is never replaced with the expected account.
  erp_user_id: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]),
  before: Type.Union([InvoiceObservation, Type.Null()]),
  after: Type.Union([InvoiceObservation, Type.Null()]),
  peer_before: Type.Union([InvoiceObservation, Type.Null()]),
  peer_after: Type.Union([InvoiceObservation, Type.Null()]),
  workflow_action: Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
  finished_at: Time,
}, Closed);
export type HoldReceipt = Static<typeof HoldReceipt>;

export const RecheckReceipt = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.recheck'),
  outcome: Type.Union([Type.Literal('checked'), Type.Literal('unavailable')]),
  detail: Detail,
  // Null when the read-only billing identity could not be established; an
  // unavailable identity never counts as independent confirmation.
  reader_user_id: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]),
  invoice: Type.Union([InvoiceObservation, Type.Null()]),
  peer: Type.Union([InvoiceObservation, Type.Null()]),
  finished_at: Time,
}, Closed);
export type RecheckReceipt = Static<typeof RecheckReceipt>;

export const EditedRecheckReceipt = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.edited_recheck'),
  outcome: Type.Union([Type.Literal('checked'), Type.Literal('unavailable')]),
  detail: Detail,
  // Null when the read-only billing identity could not be established; an
  // unavailable identity never counts as an independent confirmation.
  reader_user_id: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()]),
  // Only the targeted conflict invoice is read; there is no peer readback.
  invoice: Type.Union([InvoiceObservation, Type.Null()]),
  finished_at: Time,
}, Closed);
export type EditedRecheckReceipt = Static<typeof EditedRecheckReceipt>;

export const ReplyReceipt = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('ticket.reply'),
  outcome: Type.Union([Type.Literal('replied'), Type.Literal('refused'), Type.Literal('unknown')]),
  detail: Detail,
  acted_by: Type.Union([Type.Object({
    zammad_user_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    login: Type.String({ minLength: 1, maxLength: 120 }),
  }, Closed), Type.Null()]),
  ticket_id: Type.Union([Type.Integer({ minimum: 1, maximum: 2147483647 }), Type.Null()]),
  reply_article: Type.Union([Type.Object({
    id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    internal: Type.Boolean(),
    sender: Type.String({ minLength: 1, maxLength: 60 }),
    author_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    created_at: Time,
    body: Type.String({ minLength: 1, maxLength: 1200 }),
  }, Closed), Type.Null()]),
  finished_at: Time,
}, Closed);
export type ReplyReceipt = Static<typeof ReplyReceipt>;

export const ConnectorReceipt = Type.Union([
  HoldReceipt, RecheckReceipt, EditedRecheckReceipt, ReplyReceipt,
]);
export type ConnectorReceipt = Static<typeof ConnectorReceipt>;

// Durable per-work intent written by the Copperline lab connector before any
// native write. A restarted connector reconciles from native readback instead
// of blindly replaying a write when an intent exists without a receipt.
export const HoldWorkIntent = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.hold'),
  target_ref: TargetRef, invoice_name: InvoiceName, peer_ref: TargetRef, peer_name: InvoiceName,
  expected_revision: P03Time, approval_ref: Id, started_at: Time,
  before: InvoiceObservation, peer_before: InvoiceObservation,
}, Closed);
export type HoldWorkIntent = Static<typeof HoldWorkIntent>;
export const RecheckWorkIntent = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.recheck'),
  invoice_name: InvoiceName, peer_name: InvoiceName, started_at: Time,
}, Closed);
export type RecheckWorkIntent = Static<typeof RecheckWorkIntent>;
export const EditedRecheckWorkIntent = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('invoice.edited_recheck'),
  invoice_name: InvoiceName, started_at: Time,
}, Closed);
export type EditedRecheckWorkIntent = Static<typeof EditedRecheckWorkIntent>;
export const ReplyWorkIntent = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, kind: Type.Literal('ticket.reply'),
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  body: Type.String({ minLength: 1, maxLength: 1200, pattern: '\\S' }),
  started_at: Time,
  // Matching replies already present before this intent. Only a matching
  // article outside this set can be the result of this specific work item.
  // Absent on older intents, which are therefore never resolved as replied.
  preexisting_article_ids: Type.Optional(Type.Array(
    Type.Integer({ minimum: 1, maximum: 2147483647 }), { maxItems: 200, uniqueItems: true },
  )),
}, Closed);
export type ReplyWorkIntent = Static<typeof ReplyWorkIntent>;
export const WorkIntent = Type.Union([
  HoldWorkIntent, RecheckWorkIntent, EditedRecheckWorkIntent, ReplyWorkIntent,
]);
export type WorkIntent = Static<typeof WorkIntent>;

export const WorkReceiptAck = Type.Object({
  v: Version, work_id: Id, attempt_id: Id, completed: Type.Boolean(), duplicate: Type.Boolean(),
}, Closed);
export type WorkReceiptAck = Static<typeof WorkReceiptAck>;
