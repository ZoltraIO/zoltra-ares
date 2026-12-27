import type { QueryResultRow } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  ReviewReceipt as ReviewReceiptSchema,
  type InvoiceObservation, type ReviewReceipt, type StaffKey,
} from '../contracts/p03.js';
import type { Commitment } from '../contracts/p04.js';
import { P04Error } from './errors.js';

export type BoundResult =
  | {
    kind: 'invoice_hold';
    result_ref: string;
    held_invoice: string;
    keep_invoice: string;
    held_after: InvoiceObservation;
    keep_after: InvoiceObservation;
  }
  | {
    kind: 'ticket_reply';
    result_ref: string;
    ticket_id: number;
    article_id: number;
    created_by_id: number;
    body: string;
    staff: StaffKey;
    author_participant_id: string;
  };

type Queryable = {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string, values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
};

function sameStaff(a: StaffKey, b: StaffKey): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

export function parseReviewReceipt(
  expectedLabId: string, reviewId: string, rows: Array<{ receipt: unknown }>,
): ReviewReceipt | null {
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new P04Error(409, 'review_ambiguous');
  const receipt = rows[0].receipt;
  if (!Value.Check(ReviewReceiptSchema, receipt)) {
    throw new P04Error(500, 'invalid_review_receipt');
  }
  const typed = receipt as ReviewReceipt;
  if (typed.review_id !== reviewId || typed.lab_id !== expectedLabId) {
    throw new P04Error(500, 'invalid_review_receipt');
  }
  return typed;
}

export async function loadReviewReceipt(
  db: Queryable, expectedLabId: string, reviewId: string,
): Promise<ReviewReceipt | null> {
  const { rows } = await db.query<{ receipt: unknown }>(
    'SELECT receipt FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
    [expectedLabId, reviewId],
  );
  return parseReviewReceipt(expectedLabId, reviewId, rows);
}

// An attributable P03 result is only the native effect recorded on the bound review for
// this obligation: matching hold action/invoice observations or the exact Support reply record.
export function boundResult(
  receipt: ReviewReceipt, obligation: Commitment['obligation'],
): BoundResult | null {
  if (obligation.kind === 'ticket_reply') {
    if (receipt.support.ticket_id !== obligation.ticket_id) return null;
    const reply = receipt.reply;
    if (!reply || !sameStaff(reply.staff, receipt.support.acting_user.staff)) return null;
    return {
      kind: 'ticket_reply',
      result_ref: `p03:${receipt.review_id}:reply:${reply.article_id}`,
      ticket_id: receipt.support.ticket_id,
      article_id: reply.article_id,
      created_by_id: reply.created_by_id,
      body: reply.body,
      staff: reply.staff,
      author_participant_id: obligation.author_participant_id,
    };
  }
  const decision = receipt.decision?.decision;
  if (!decision || decision.outcome !== 'duplicate') return null;
  if (decision.hold_name !== obligation.held_invoice ||
    decision.keep_name !== obligation.keep_invoice) return null;
  const action = receipt.action;
  if (!action || action.doc_name !== obligation.held_invoice) return null;
  if (receipt.invoices.length !== 2) return null;
  const held = receipt.invoices.find((entry) => entry.name === obligation.held_invoice);
  const keep = receipt.invoices.find((entry) => entry.name === obligation.keep_invoice);
  if (!held || !keep || held === keep) return null;
  if (!held.after || !keep.after) return null;
  if (held.after.name !== obligation.held_invoice || keep.after.name !== obligation.keep_invoice) {
    return null;
  }
  return {
    kind: 'invoice_hold',
    result_ref: `p03:${receipt.review_id}:hold:${action.completed_at}`,
    held_invoice: obligation.held_invoice,
    keep_invoice: obligation.keep_invoice,
    held_after: held.after,
    keep_after: keep.after,
  };
}
