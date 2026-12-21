import type { InvoiceObservation } from '../contracts/p03.js';
import { FrappeClient } from '../p03/frappe.js';
import { ZammadClient } from '../p03/zammad.js';
import type { P03Config } from '../contracts/p03.js';
import type { P04SourceReader, P04VerifyResult } from './coordinator.js';
import { P04Error } from './errors.js';

export type P04NativeOrg = {
  config: P03Config;
  supportParticipantId: string;
  supportToken: string;
  billingToken: string;
};

type InvoiceField = Exclude<keyof InvoiceObservation, 'observed_at'>;

const INVOICE_FIELDS: readonly InvoiceField[] = [
  'site_id', 'name', 'modified_local', 'time_zone', 'modified_at', 'modified_by',
  'owner', 'docstatus', 'status', 'workflow_state', 'on_hold', 'release_date',
  'hold_comment', 'supplier', 'bill_no', 'grand_total', 'outstanding_amount',
  'is_return', 'is_paid',
];

function sameInvoiceContent(a: InvoiceObservation, b: InvoiceObservation): boolean {
  return INVOICE_FIELDS.every((field) => a[field] === b[field]);
}

// Native readback boundary for P04: observes the real Zammad and ERPNext records through the
// existing P03 HTTP clients, using the configured read-support and read-billing credentials.
// It never writes business state and never substitutes fixture data for a native read.
export function createP04NativeReader(orgs: P04NativeOrg[]): P04SourceReader {
  const byOrg = new Map<string, P04NativeOrg>();
  for (const org of orgs) {
    const orgId = org.config.erp_site.site_id;
    if (byOrg.has(orgId)) throw new P04Error(422, 'duplicate_native_reader_org');
    byOrg.set(orgId, org);
  }

  return {
    async verifyInvoiceHold({
      org_id, held_invoice, keep_invoice, held_after, keep_after,
    }): Promise<P04VerifyResult> {
      const org = byOrg.get(org_id);
      if (!org) return { verified: false, detail: 'unknown_org' };
      if (held_after.site_id !== org_id || keep_after.site_id !== org_id ||
        held_after.name !== held_invoice || keep_after.name !== keep_invoice) {
        return { verified: false, detail: 'result_scope_mismatch' };
      }
      const frappe = new FrappeClient(org.config.erp_site.base_url);
      const context = { site: org.config.erp_site, workflow: org.config.workflow };
      let held: InvoiceObservation;
      let keep: InvoiceObservation;
      try {
        held = await frappe.purchaseInvoice(org.billingToken, held_invoice, context);
        keep = await frappe.purchaseInvoice(org.billingToken, keep_invoice, context);
      } catch {
        return { verified: false, detail: 'invoice_readback_unavailable' };
      }
      if (!sameInvoiceContent(held, held_after)) {
        return { verified: false, detail: 'held_readback_mismatch' };
      }
      if (!sameInvoiceContent(keep, keep_after)) {
        return { verified: false, detail: 'keep_readback_mismatch' };
      }
      const workflow = org.config.workflow;
      const heldOk = held.workflow_state === workflow.held_state && held.on_hold &&
        held.docstatus === 1 && !held.is_return && !held.is_paid &&
        held.outstanding_amount > 0;
      const keepOk = keep.workflow_state !== workflow.held_state && !keep.on_hold &&
        keep.docstatus === 1 && !keep.is_return && !keep.is_paid &&
        keep.outstanding_amount > 0 && workflow.payable_statuses.includes(keep.status);
      if (!heldOk || !keepOk) {
        return { verified: false, detail: 'books_not_matching_hold_result' };
      }
      return { verified: true, detail: 'readback_confirmed' };
    },

    async verifyTicketReply({
      org_id, ticket_id, article_id, created_by_id, body, staff, author_participant_id,
    }): Promise<P04VerifyResult> {
      const org = byOrg.get(org_id);
      if (!org) return { verified: false, detail: 'unknown_org' };
      if (author_participant_id !== org.supportParticipantId) {
        return { verified: false, detail: 'unknown_author' };
      }
      const support = org.config.staff.find((entry) => entry.role === 'support');
      if (!support || support.zammad_user_id === undefined || support.zammad_login === undefined) {
        return { verified: false, detail: 'support_staff_unconfigured' };
      }
      if (staff.issuer !== support.staff.issuer || staff.subject !== support.staff.subject) {
        return { verified: false, detail: 'author_staff_mismatch' };
      }
      const zammad = new ZammadClient(org.config.zammad.base_url);
      try {
        const me = await zammad.me(org.supportToken);
        if (me.id !== support.zammad_user_id || me.login !== support.zammad_login) {
          return { verified: false, detail: 'author_staff_mismatch' };
        }
      } catch {
        return { verified: false, detail: 'ticket_unavailable' };
      }
      let ticket;
      try {
        ticket = await zammad.ticket(org.supportToken, ticket_id);
      } catch {
        return { verified: false, detail: 'ticket_unavailable' };
      }
      if (ticket.organization_id !== org.config.zammad.organization_id) {
        return { verified: false, detail: 'ticket_org_mismatch' };
      }
      if (ticket.id !== ticket_id) return { verified: false, detail: 'ticket_mismatch' };
      let article;
      try {
        article = await zammad.article(org.supportToken, article_id);
      } catch {
        return { verified: false, detail: 'article_unavailable' };
      }
      if (article.id !== article_id || article.ticket_id !== ticket_id) {
        return { verified: false, detail: 'article_scope_mismatch' };
      }
      if (article.created_by_id !== created_by_id ||
        article.created_by_id !== support.zammad_user_id) {
        return { verified: false, detail: 'reply_actor_mismatch' };
      }
      if (article.sender !== 'Agent' || article.type !== 'note' || article.internal !== false) {
        return { verified: false, detail: 'reply_not_customer_visible_support_note' };
      }
      if (typeof article.body !== 'string' || article.body !== body) {
        return { verified: false, detail: 'reply_body_mismatch' };
      }
      return { verified: true, detail: 'reply_confirmed' };
    },
  };
}
