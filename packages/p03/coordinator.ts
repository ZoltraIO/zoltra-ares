import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  HandoffInput, ReceiptQuery, ReleaseInput, ReplyInput, ReviewInput,
  ReviewIntent as ReviewIntentSchema, ReviewReceipt,
  type FinanceDecision, type HoldIntent, type InvoiceObservation,
  type ReleaseIntent, type ReleaseRecord, type ReplyIntent, type ReviewIntent,
  type ReviewReceipt as Receipt, type StaffConfig, type StaffKey,
} from '../contracts/p03.js';
import { configStaff, parseConfig, sameStaff } from './config.js';
import { AdapterFailure, P03Error } from './errors.js';
import { FrappeClient } from './frappe.js';
import { P03Store } from './store.js';
import { normalizeZammadTime, nowUtc } from './time.js';
import { ZammadClient, type ZammadArticle, type ZammadTicket } from './zammad.js';

export type P03CredentialSource = {
  zammadToken(staff: StaffKey): string | undefined;
  erpToken(staff: StaffKey): string | undefined;
};

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function unique(values: string[]): boolean {
  return new Set(values).size === values.length;
}

function sameInvoiceContent(a: InvoiceObservation, b: InvoiceObservation): boolean {
  return a.site_id === b.site_id && a.name === b.name && a.modified_local === b.modified_local &&
    a.time_zone === b.time_zone && a.modified_at === b.modified_at &&
    a.modified_by === b.modified_by && a.owner === b.owner && a.docstatus === b.docstatus &&
    a.status === b.status && a.workflow_state === b.workflow_state && a.on_hold === b.on_hold &&
    a.release_date === b.release_date && a.hold_comment === b.hold_comment &&
    a.supplier === b.supplier && a.bill_no === b.bill_no && a.grand_total === b.grand_total &&
    a.outstanding_amount === b.outstanding_amount && a.is_return === b.is_return &&
    a.is_paid === b.is_paid;
}

export class P03Coordinator {
  private readonly config;
  private readonly store: P03Store;
  private readonly zammad: ZammadClient;
  private readonly erp: FrappeClient;
  private readonly support: StaffConfig;
  private readonly billing: StaffConfig;

  constructor(options: { config: unknown; pool: Pool; credentials: P03CredentialSource }) {
    this.config = parseConfig(options.config);
    this.store = new P03Store(options.pool);
    this.zammad = new ZammadClient(this.config.zammad.base_url);
    this.erp = new FrappeClient(this.config.erp_site.base_url);
    this.support = configStaff(this.config, 'support');
    this.billing = configStaff(this.config, 'billing');
    this.credentials = options.credentials;
  }

  private readonly credentials: P03CredentialSource;

  private staffEntry(staff: StaffKey): StaffConfig | undefined {
    return this.config.staff.find((entry) => sameStaff(entry.staff, staff));
  }

  private requireStaff(staff: StaffKey, role: StaffConfig['role']): StaffConfig {
    const entry = this.staffEntry(staff);
    if (!entry) throw new P03Error(403, 'staff_not_mapped');
    if (entry.role !== role) {
      throw new P03Error(403, role === 'support' ? 'support_role_required' : 'finance_role_required');
    }
    return entry;
  }

  private zammadToken(staff: StaffKey): string {
    const token = this.credentials.zammadToken(staff);
    if (!token) throw new P03Error(503, 'credential_unavailable');
    return token;
  }

  private erpToken(staff: StaffKey): string {
    const token = this.credentials.erpToken(staff);
    if (!token) throw new P03Error(503, 'credential_unavailable');
    return token;
  }

  private mapNative(error: unknown): never {
    if (error instanceof P03Error) throw error;
    if (error instanceof AdapterFailure) {
      if (error.kind === 'denied') throw new P03Error(403, 'native_denied');
      if (error.kind === 'rejected') throw new P03Error(422, 'native_rejected');
      if (error.kind === 'invalid') throw new P03Error(503, 'invalid_native_response');
      throw new P03Error(503, 'native_unavailable');
    }
    throw error;
  }

  private async verifyZammadActor(token: string, entry: StaffConfig) {
    try {
      const me = await this.zammad.me(token);
      if (me.id !== entry.zammad_user_id || me.login !== entry.zammad_login) {
        throw new P03Error(403, 'zammad_actor_mismatch');
      }
      return me;
    } catch (error) {
      this.mapNative(error);
    }
  }

  private async verifyErpActor(token: string, entry: StaffConfig): Promise<void> {
    try {
      const user = await this.erp.loggedUser(token);
      if (!entry.erp_account || user !== entry.erp_account.erp_user_id) {
        throw new P03Error(403, 'erp_actor_mismatch');
      }
    } catch (error) {
      this.mapNative(error);
    }
  }

  private async readInvoice(token: string, name: string): Promise<InvoiceObservation> {
    try {
      return await this.erp.purchaseInvoice(token, name, {
        site: this.config.erp_site, workflow: this.config.workflow,
      });
    } catch (error) {
      this.mapNative(error);
    }
  }

  private assertReceipt(receipt: Receipt): void {
    if (!Value.Check(ReviewReceipt, receipt)) throw new P03Error(500, 'invalid_receipt');
  }

  private pendingIntent(raw: unknown, expected: ReviewIntent['kind']): ReviewIntent | null {
    if (raw === null || raw === undefined) return null;
    if (!Value.Check(ReviewIntentSchema, raw)) throw new P03Error(500, 'invalid_intent');
    const intent = raw as ReviewIntent;
    if (intent.kind !== expected) throw new P03Error(500, 'invalid_intent');
    return intent;
  }

  private eligibleHold(obs: InvoiceObservation): boolean {
    const workflow = this.config.workflow;
    return obs.site_id === this.config.erp_site.site_id && obs.docstatus === 1 &&
      !obs.is_return && !obs.is_paid && !obs.on_hold && obs.outstanding_amount > 0 &&
      obs.workflow_state === workflow.eligible_state &&
      workflow.payable_statuses.includes(obs.status);
  }

  private payableKeep(obs: InvoiceObservation): boolean {
    const workflow = this.config.workflow;
    return obs.site_id === this.config.erp_site.site_id && obs.docstatus === 1 &&
      !obs.is_return && !obs.is_paid && !obs.on_hold && obs.outstanding_amount > 0 &&
      workflow.payable_statuses.includes(obs.status);
  }

  private heldInvoice(obs: InvoiceObservation): boolean {
    const workflow = this.config.workflow;
    return obs.site_id === this.config.erp_site.site_id && !obs.is_return &&
      obs.docstatus === workflow.expected_post_docstatus &&
      obs.workflow_state === workflow.held_state && obs.on_hold;
  }

  private releasedInvoice(obs: InvoiceObservation): boolean {
    const workflow = this.config.workflow;
    return obs.site_id === this.config.erp_site.site_id && !obs.is_return &&
      obs.docstatus === workflow.expected_post_docstatus &&
      obs.workflow_state === workflow.eligible_state &&
      obs.on_hold === false && !obs.is_paid && obs.outstanding_amount > 0 &&
      workflow.payable_statuses.includes(obs.status);
  }

  // Reversible release: same supplier, bill, total and outstanding, with native attribution to
  // the acting Finance ERP user and a changed document modification revision.
  private releaseMatches(
    held: InvoiceObservation, released: InvoiceObservation, erpUserId: string,
  ): boolean {
    return this.releasedInvoice(released) && released.name === held.name &&
      released.supplier === held.supplier && released.bill_no === held.bill_no &&
      released.grand_total === held.grand_total &&
      released.outstanding_amount === held.outstanding_amount &&
      released.is_return === held.is_return && released.is_paid === held.is_paid &&
      released.modified_by === erpUserId &&
      released.modified_local !== held.modified_local &&
      released.modified_at !== held.modified_at;
  }

  private validateDecision(decision: FinanceDecision): void {
    if (!unique(decision.supplier_doc_refs)) throw new P03Error(422, 'invalid_request');
    if (decision.outcome === 'duplicate') {
      if (decision.hold_name === decision.keep_name) throw new P03Error(422, 'invalid_request');
    } else if (!unique(decision.invoice_names)) {
      throw new P03Error(422, 'invalid_request');
    }
  }

  private async reconcileHoldIntent(
    revision: number, receipt: Receipt, intent: HoldIntent, staff: StaffKey, token: string,
  ): Promise<Receipt> {
    const holdAfter = await this.readInvoice(token, intent.hold_name);
    const keepAfter = await this.readInvoice(token, intent.keep_name);
    const held = this.heldInvoice(holdAfter);
    const keepOk = sameInvoiceContent(intent.keep_before, keepAfter) && this.payableKeep(keepAfter);
    const invoices: Receipt['invoices'] = [
      { name: intent.hold_name, before: intent.hold_before, after: holdAfter },
      { name: intent.keep_name, before: intent.keep_before, after: keepAfter },
    ];
    const at = nowUtc();
    if (held && keepOk) {
      const recovered: Receipt = {
        ...receipt, status: 'hold_applied', decision: intent.decision, invoices,
        action: {
          action: this.config.workflow.action, doc_name: intent.hold_name,
          result: 'recovered_from_readback', completed_at: at,
        },
        reconcile: {
          detected_at: at, reason: 'apply_intent_readback_matched',
          observations: [holdAfter, keepAfter],
        },
        updated_at: at,
      };
      this.assertReceipt(recovered);
      await this.store.updateReview({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: revision,
        operation: 'review', actor: staff, receipt: recovered,
        decisionFingerprint: intent.decision_fingerprint,
      });
      return recovered;
    }
    const reason = !held && keepOk
      ? 'apply_intent_readback_unchanged' : 'apply_intent_readback_mismatch';
    const failed: Receipt = {
      ...receipt, status: 'needs_investigation', decision: intent.decision, invoices,
      action: null,
      reconcile: { detected_at: at, reason, observations: [holdAfter, keepAfter] },
      updated_at: at,
    };
    this.assertReceipt(failed);
    await this.store.updateReview({
      labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: revision,
      operation: 'review', actor: staff, receipt: failed,
      decisionFingerprint: intent.decision_fingerprint,
    });
    throw new P03Error(409, 'needs_investigation');
  }

  private async reconcileReleaseIntent(
    revision: number, receipt: Receipt, intent: ReleaseIntent, staff: StaffKey, token: string,
    actor: StaffConfig,
  ): Promise<Receipt> {
    if (!sameStaff(intent.staff, staff) || intent.erp_user_id !== actor.erp_account!.erp_user_id ||
      intent.hold_name !== receipt.invoices[0]?.name ||
      intent.keep_name !== receipt.invoices[1]?.name ||
      !sameStaff(intent.decision.staff, receipt.finance_staff)) {
      throw new P03Error(409, 'intent_conflict');
    }
    const holdAfter = await this.readInvoice(token, intent.hold_name);
    const keepAfter = await this.readInvoice(token, intent.keep_name);
    const at = nowUtc();
    const released = this.releaseMatches(intent.held_before, holdAfter, intent.erp_user_id) &&
      sameInvoiceContent(intent.keep_before, keepAfter) && this.payableKeep(keepAfter);
    if (released) {
      const release: ReleaseRecord = {
        action: this.config.workflow.release_action, doc_name: intent.hold_name,
        staff: intent.staff, erp_user_id: intent.erp_user_id,
        result: 'recovered_from_readback', completed_at: at,
        released_after: holdAfter, keep_after: keepAfter,
      };
      const recovered: Receipt = {
        ...receipt, status: 'released', decision: intent.decision, release,
        reconcile: {
          detected_at: at, reason: 'release_intent_readback_matched',
          observations: [holdAfter, keepAfter],
        },
        updated_at: at,
      };
      this.assertReceipt(recovered);
      await this.store.updateReview({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: revision,
        operation: 'release', actor: staff, receipt: recovered,
        decisionFingerprint: intent.decision_fingerprint,
      });
      return recovered;
    }
    const unchanged = sameInvoiceContent(intent.held_before, holdAfter) &&
      sameInvoiceContent(intent.keep_before, keepAfter) &&
      this.heldInvoice(holdAfter) && this.payableKeep(keepAfter);
    const reason = unchanged ? 'release_intent_readback_unchanged' : 'release_intent_readback_mismatch';
    const failed: Receipt = {
      ...receipt, status: 'needs_investigation', decision: intent.decision, release: null,
      reconcile: { detected_at: at, reason, observations: [holdAfter, keepAfter] },
      updated_at: at,
    };
    this.assertReceipt(failed);
    await this.store.updateReview({
      labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: revision,
      operation: 'release', actor: staff, receipt: failed,
      decisionFingerprint: intent.decision_fingerprint,
    });
    throw new P03Error(409, 'needs_investigation');
  }

  async handoff(input: unknown): Promise<Receipt> {
    if (!Value.Check(HandoffInput, input)) throw new P03Error(422, 'invalid_request');
    this.requireStaff(input.staff, 'support');
    const financeEntry = this.staffEntry(input.finance_staff);
    if (!financeEntry || financeEntry.role !== 'finance') {
      throw new P03Error(403, 'finance_role_required');
    }
    const requestFingerprint = fingerprint(input);
    return this.store.withLock(`p03-handoff:${this.config.lab_id}:${input.request_id}`, async () => {
      const existing = await this.store.findHandoff(this.config.lab_id, input.request_id);
      if (existing) {
        if (existing.fingerprint !== requestFingerprint) throw new P03Error(409, 'request_conflict');
        return existing.receipt;
      }
      const token = this.zammadToken(input.staff);
      let ticket!: ZammadTicket;
      let article!: ZammadArticle;
      try {
        await this.verifyZammadActor(token, this.support);
        ticket = await this.zammad.ticket(token, input.ticket_id);
        if (ticket.id !== input.ticket_id) throw new P03Error(503, 'invalid_native_response');
        if (ticket.organization_id !== this.config.zammad.organization_id) {
          throw new P03Error(403, 'cross_org_denied');
        }
        article = await this.zammad.article(token, input.article_id);
        if (article.id !== input.article_id) throw new P03Error(503, 'invalid_native_response');
        if (article.ticket_id !== input.ticket_id) throw new P03Error(409, 'article_ticket_mismatch');
      } catch (error) {
        this.mapNative(error);
      }
      let occurredAt: string;
      try {
        occurredAt = normalizeZammadTime(article.created_at);
      } catch {
        throw new P03Error(503, 'invalid_native_response');
      }
      const now = nowUtc();
      const receipt: Receipt = {
        v: '1.0', review_id: randomUUID(), lab_id: this.config.lab_id, status: 'handed_off',
        handoff_request_id: input.request_id,
        support: {
          zammad_instance_id: this.config.zammad.instance_id,
          organization_id: this.config.zammad.organization_id,
          ticket_id: ticket.id,
          ticket_number: ticket.number,
          article_id: article.id,
          acting_user: {
            staff: input.staff,
            zammad_user_id: this.support.zammad_user_id!,
            login: this.support.zammad_login!,
          },
          ticket_created_by_id: ticket.created_by_id,
          ticket_updated_by_id: ticket.updated_by_id,
          article_created_by_id: article.created_by_id,
          article_updated_by_id: article.updated_by_id,
          article_origin_by_id: article.origin_by_id,
          article_sender: article.sender,
          article_type: article.type,
          occurred_at: occurredAt,
        },
        finance_staff: input.finance_staff,
        site_id: this.config.erp_site.site_id,
        decision: null, invoices: [], action: null, reconcile: null, reply: null, release: null,
        created_at: now, updated_at: now,
      };
      this.assertReceipt(receipt);
      await this.store.createReview({
        labId: this.config.lab_id, reviewId: receipt.review_id, requestId: input.request_id,
        fingerprint: requestFingerprint, receipt, actor: input.staff, createdAt: now,
      });
      return receipt;
    });
  }

  async review(input: unknown): Promise<Receipt> {
    if (!Value.Check(ReviewInput, input)) throw new P03Error(422, 'invalid_request');
    this.validateDecision(input.decision);
    const actor = this.requireStaff(input.staff, 'finance');
    const decisionFingerprint = fingerprint(input.decision);
    return this.store.withLock(`p03-review:${this.config.lab_id}:${input.review_id}`, async () => {
      const row = await this.store.getReview(this.config.lab_id, input.review_id);
      if (!row) throw new P03Error(404, 'review_not_found');
      const receipt = row.receipt;
      if (!sameStaff(receipt.finance_staff, input.staff)) {
        throw new P03Error(403, 'finance_assignee_required');
      }
      if (receipt.status === 'handed_off' && row.write_intent !== null) {
        const pendingHold = this.pendingIntent(row.write_intent, 'hold') as HoldIntent;
        if (row.decision_fingerprint !== decisionFingerprint ||
          pendingHold.decision_fingerprint !== decisionFingerprint) {
          throw new P03Error(409, 'decision_conflict');
        }
        const token = this.erpToken(input.staff);
        await this.verifyErpActor(token, actor);
        return this.reconcileHoldIntent(row.revision, receipt, pendingHold, input.staff, token);
      }
      if (receipt.status !== 'handed_off') {
        if (receipt.status === 'needs_investigation') throw new P03Error(409, 'needs_investigation');
        if (row.write_intent !== null) throw new P03Error(409, 'intent_pending');
        if (row.decision_fingerprint !== decisionFingerprint) throw new P03Error(409, 'decision_conflict');
        return receipt;
      }
      const token = this.erpToken(input.staff);
      await this.verifyErpActor(token, actor);
      const decisionRecord: NonNullable<Receipt['decision']> = {
        decision: input.decision,
        staff: input.staff,
        erp_user_id: actor.erp_account!.erp_user_id,
        recorded_at: nowUtc(),
      };

      if (input.decision.outcome !== 'duplicate') {
        const [nameA, nameB] = input.decision.invoice_names;
        const beforeA = await this.readInvoice(token, nameA);
        const beforeB = await this.readInvoice(token, nameB);
        const afterA = await this.readInvoice(token, nameA);
        const afterB = await this.readInvoice(token, nameB);
        const unchanged = sameInvoiceContent(beforeA, afterA) && sameInvoiceContent(beforeB, afterB);
        if (!unchanged) {
          const failed: Receipt = {
            ...receipt, status: 'needs_investigation', decision: decisionRecord,
            invoices: [
              { name: nameA, before: beforeA, after: afterA },
              { name: nameB, before: beforeB, after: afterB },
            ],
            action: null,
            reconcile: { detected_at: nowUtc(), reason: 'no_action_readback_changed', observations: [afterA, afterB] },
            updated_at: nowUtc(),
          };
          this.assertReceipt(failed);
          await this.store.updateReview({
            labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
            operation: 'review', actor: input.staff, receipt: failed, decisionFingerprint,
          });
          throw new P03Error(409, 'fresh_readback_mismatch');
        }
        const updated: Receipt = {
          ...receipt, status: 'no_action', decision: decisionRecord,
          invoices: [
            { name: nameA, before: beforeA, after: afterA },
            { name: nameB, before: beforeB, after: afterB },
          ],
          action: null, reconcile: null, updated_at: nowUtc(),
        };
        this.assertReceipt(updated);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'review', actor: input.staff, receipt: updated, decisionFingerprint,
        });
        return updated;
      }

      const holdName = input.decision.hold_name;
      const keepName = input.decision.keep_name;
      const holdBefore = await this.readInvoice(token, holdName);
      const keepBefore = await this.readInvoice(token, keepName);
      if (!this.eligibleHold(holdBefore) || !this.payableKeep(keepBefore)) {
        throw new P03Error(409, 'invoice_ineligible');
      }
      const holdIntent: HoldIntent = {
        kind: 'hold', decision_fingerprint: decisionFingerprint, decision: decisionRecord,
        hold_name: holdName, keep_name: keepName,
        hold_before: holdBefore, keep_before: keepBefore, created_at: nowUtc(),
      };
      await this.store.setIntent({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
        intent: holdIntent, decisionFingerprint,
      });
      let unknownApply = false;
      try {
        await this.erp.applyWorkflow(token, holdName, this.config.workflow.action);
      } catch (error) {
        if (error instanceof AdapterFailure && error.kind === 'unknown') unknownApply = true;
        else this.mapNative(error);
      }

      let holdAfter: InvoiceObservation | undefined;
      let keepAfter: InvoiceObservation | undefined;
      let readbackFailed = false;
      try {
        holdAfter = await this.erp.purchaseInvoice(token, holdName, {
          site: this.config.erp_site, workflow: this.config.workflow,
        });
        keepAfter = await this.erp.purchaseInvoice(token, keepName, {
          site: this.config.erp_site, workflow: this.config.workflow,
        });
      } catch {
        readbackFailed = true;
      }
      if (readbackFailed || !holdAfter || !keepAfter) {
        const partial = [holdAfter, keepAfter].filter((value): value is InvoiceObservation => Boolean(value));
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation', decision: decisionRecord,
          invoices: [
            { name: holdName, before: holdBefore, after: holdAfter ?? null },
            { name: keepName, before: keepBefore, after: keepAfter ?? null },
          ],
          action: null,
          reconcile: {
            detected_at: nowUtc(),
            reason: unknownApply ? 'apply_result_unknown_readback_failed' : 'apply_readback_failed',
            observations: partial.slice(0, 2),
          },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'review', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(503, 'readback_unavailable');
      }

      const held = this.heldInvoice(holdAfter);
      const keepOk = sameInvoiceContent(keepBefore, keepAfter) && this.payableKeep(keepAfter);
      const invoiceRecords: Receipt['invoices'] = [
        { name: holdName, before: holdBefore, after: holdAfter },
        { name: keepName, before: keepBefore, after: keepAfter },
      ];
      if (held && keepOk) {
        const recovered = unknownApply;
        const updated: Receipt = {
          ...receipt, status: 'hold_applied', decision: decisionRecord, invoices: invoiceRecords,
          action: {
            action: this.config.workflow.action, doc_name: holdName,
            result: recovered ? 'recovered_from_readback' : 'applied', completed_at: nowUtc(),
          },
          reconcile: recovered ? {
            detected_at: nowUtc(), reason: 'apply_response_lost_readback_matched',
            observations: [holdAfter, keepAfter],
          } : null,
          updated_at: nowUtc(),
        };
        this.assertReceipt(updated);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'review', actor: input.staff, receipt: updated, decisionFingerprint,
        });
        return updated;
      }

      const reason = unknownApply
        ? (this.eligibleHold(holdAfter) && keepOk
          ? 'apply_result_unknown_readback_unchanged' : 'apply_result_unknown_readback_mismatch')
        : 'apply_readback_mismatch';
      const failed: Receipt = {
        ...receipt, status: 'needs_investigation', decision: decisionRecord, invoices: invoiceRecords,
        action: null,
        reconcile: { detected_at: nowUtc(), reason, observations: [holdAfter, keepAfter] },
        updated_at: nowUtc(),
      };
      this.assertReceipt(failed);
      await this.store.updateReview({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
        operation: 'review', actor: input.staff, receipt: failed, decisionFingerprint,
      });
      throw new P03Error(unknownApply ? 503 : 502, unknownApply ? 'action_unknown' : 'action_not_confirmed');
    });
  }

  async release(input: unknown): Promise<Receipt> {
    if (!Value.Check(ReleaseInput, input)) throw new P03Error(422, 'invalid_request');
    const actor = this.requireStaff(input.staff, 'finance');
    return this.store.withLock(`p03-review:${this.config.lab_id}:${input.review_id}`, async () => {
      const row = await this.store.getReview(this.config.lab_id, input.review_id);
      if (!row) throw new P03Error(404, 'review_not_found');
      const receipt = row.receipt;
      if (!sameStaff(receipt.finance_staff, input.staff)) {
        throw new P03Error(403, 'finance_assignee_required');
      }
      if (receipt.release) return receipt;
      if (receipt.status === 'needs_investigation') throw new P03Error(409, 'needs_investigation');
      if (receipt.status === 'replied') throw new P03Error(409, 'reply_already_sent');
      if (receipt.status !== 'hold_applied') throw new P03Error(409, 'release_not_available');
      const decision = receipt.decision;
      if (!decision || decision.decision.outcome !== 'duplicate' || receipt.invoices.length !== 2 ||
        receipt.invoices.some((invoice) => !invoice.after) || !receipt.action ||
        !sameStaff(decision.staff, input.staff)) {
        throw new P03Error(409, 'receipt_incomplete');
      }
      const decisionFingerprint = row.decision_fingerprint ?? fingerprint(decision.decision);
      const token = this.erpToken(input.staff);
      await this.verifyErpActor(token, actor);
      if (row.write_intent !== null) {
        const pendingKind = (row.write_intent as { kind?: unknown }).kind;
        if (pendingKind !== 'release') throw new P03Error(409, 'intent_pending');
        const pending = this.pendingIntent(row.write_intent, 'release') as ReleaseIntent;
        if (row.decision_fingerprint !== decisionFingerprint ||
          pending.decision_fingerprint !== decisionFingerprint ||
          !sameStaff(pending.decision.staff, receipt.finance_staff)) {
          throw new P03Error(409, 'decision_conflict');
        }
        return this.reconcileReleaseIntent(
          row.revision, receipt, pending, input.staff, token, actor,
        );
      }

      const holdName = receipt.invoices[0].name;
      const keepName = receipt.invoices[1].name;
      const holdBefore = await this.readInvoice(token, holdName);
      const keepBefore = await this.readInvoice(token, keepName);
      const expectedHold = receipt.invoices[0].after!;
      const expectedKeep = receipt.invoices[1].after!;
      if (!sameInvoiceContent(holdBefore, expectedHold) || !this.heldInvoice(holdBefore) ||
        !sameInvoiceContent(keepBefore, expectedKeep) || !this.payableKeep(keepBefore)) {
        const at = nowUtc();
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: {
            detected_at: at, reason: 'release_readback_mismatch',
            observations: [holdBefore, keepBefore],
          },
          updated_at: at,
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'release', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(409, 'fresh_readback_mismatch');
      }
      const erpUserId = actor.erp_account!.erp_user_id;
      const releaseIntent: ReleaseIntent = {
        kind: 'release', decision_fingerprint: decisionFingerprint, decision,
        hold_name: holdName, keep_name: keepName,
        held_before: holdBefore, keep_before: keepBefore,
        staff: input.staff, erp_user_id: erpUserId, created_at: nowUtc(),
      };
      await this.store.setIntent({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
        intent: releaseIntent, decisionFingerprint,
      });
      let unknownApply = false;
      try {
        await this.erp.applyWorkflow(token, holdName, this.config.workflow.release_action);
      } catch (error) {
        if (error instanceof AdapterFailure && error.kind === 'unknown') unknownApply = true;
        else this.mapNative(error);
      }

      let holdAfter: InvoiceObservation | undefined;
      let keepAfter: InvoiceObservation | undefined;
      let readbackFailed = false;
      try {
        holdAfter = await this.readInvoice(token, holdName);
        keepAfter = await this.readInvoice(token, keepName);
      } catch {
        readbackFailed = true;
      }
      if (readbackFailed || !holdAfter || !keepAfter) {
        const partial = [holdAfter, keepAfter]
          .filter((value): value is InvoiceObservation => Boolean(value));
        const at = nowUtc();
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: {
            detected_at: at,
            reason: unknownApply ? 'release_result_unknown_readback_failed' : 'release_readback_failed',
            observations: partial.slice(0, 2),
          },
          updated_at: at,
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'release', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(503, 'readback_unavailable');
      }

      const at = nowUtc();
      const released = this.releaseMatches(holdBefore, holdAfter, erpUserId) &&
        sameInvoiceContent(keepBefore, keepAfter) && this.payableKeep(keepAfter);
      if (released) {
        const recovered = unknownApply;
        const release: ReleaseRecord = {
          action: this.config.workflow.release_action, doc_name: holdName,
          staff: input.staff, erp_user_id: erpUserId,
          result: recovered ? 'recovered_from_readback' : 'applied',
          completed_at: at, released_after: holdAfter, keep_after: keepAfter,
        };
        const updated: Receipt = {
          ...receipt, status: 'released', release,
          reconcile: recovered ? {
            detected_at: at, reason: 'release_response_lost_readback_matched',
            observations: [holdAfter, keepAfter],
          } : null,
          updated_at: at,
        };
        this.assertReceipt(updated);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'release', actor: input.staff, receipt: updated, decisionFingerprint,
        });
        return updated;
      }

      const unchanged = this.heldInvoice(holdAfter) &&
        sameInvoiceContent(holdBefore, holdAfter) &&
        sameInvoiceContent(keepBefore, keepAfter) && this.payableKeep(keepAfter);
      const reason = unknownApply
        ? (unchanged
          ? 'release_result_unknown_readback_unchanged' : 'release_result_unknown_readback_mismatch')
        : 'release_readback_mismatch';
      const failed: Receipt = {
        ...receipt, status: 'needs_investigation', release: null,
        reconcile: { detected_at: at, reason, observations: [holdAfter, keepAfter] },
        updated_at: at,
      };
      this.assertReceipt(failed);
      await this.store.updateReview({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
        operation: 'release', actor: input.staff, receipt: failed, decisionFingerprint,
      });
      throw new P03Error(
        unknownApply ? 503 : 502, unknownApply ? 'action_unknown' : 'action_not_confirmed',
      );
    });
  }

  private articleMatches(
    article: ZammadArticle, ticketId: number, userId: number, body: string,
  ): boolean {
    return article.ticket_id === ticketId && article.created_by_id === userId &&
      article.sender === 'Agent' && article.type === 'note' &&
      article.internal === false && article.body === body;
  }

  private replyBody(receipt: Receipt): string {
    const decision = receipt.decision!.decision;
    if (decision.outcome === 'duplicate') {
      if (receipt.release) {
        return `Review ${receipt.review_id}: Finance released the hold on supplier invoice ` +
          `${decision.hold_name}. Supplier invoice ${decision.keep_name} remains valid and payable.`;
      }
      return `Review ${receipt.review_id}: Finance approved a hold on duplicate supplier invoice ` +
        `${decision.hold_name}. Supplier invoice ${decision.keep_name} remains valid and payable.`;
    }
    if (decision.outcome === 'legitimate') {
      return `Review ${receipt.review_id}: Finance verified supplier invoices ` +
        `${decision.invoice_names[0]} and ${decision.invoice_names[1]} as legitimate. No invoice changes were made.`;
    }
    return `Review ${receipt.review_id}: Finance could not confirm a duplicate for supplier invoices ` +
      `${decision.invoice_names[0]} and ${decision.invoice_names[1]}. Both invoices were left unchanged for further review.`;
  }

  async reply(input: unknown): Promise<Receipt> {
    if (!Value.Check(ReplyInput, input)) throw new P03Error(422, 'invalid_request');
    this.requireStaff(input.staff, 'support');
    return this.store.withLock(`p03-review:${this.config.lab_id}:${input.review_id}`, async () => {
      const row = await this.store.getReview(this.config.lab_id, input.review_id);
      if (!row) throw new P03Error(404, 'review_not_found');
      const receipt = row.receipt;
      if (!sameStaff(receipt.support.acting_user.staff, input.staff)) {
        throw new P03Error(403, 'handoff_support_required');
      }
      if (receipt.status === 'replied' && receipt.reply) return receipt;
      if (receipt.status === 'handed_off') throw new P03Error(409, 'review_not_completed');
      if (receipt.status === 'needs_investigation') throw new P03Error(409, 'needs_investigation');
      if (receipt.invoices.length !== 2 || receipt.invoices.some((invoice) => !invoice.after)) {
        throw new P03Error(409, 'receipt_incomplete');
      }
      if (receipt.invoices.some((invoice, index) => receipt.invoices.findIndex(
        (other) => other.name === invoice.name) !== index)) {
        throw new P03Error(409, 'receipt_incomplete');
      }
      let pendingReply: ReplyIntent | null = null;
      if (row.write_intent !== null) {
        const pendingKind = (row.write_intent as { kind?: unknown }).kind;
        if (pendingKind !== 'reply') throw new P03Error(409, 'intent_pending');
        pendingReply = this.pendingIntent(row.write_intent, 'reply') as ReplyIntent;
      }

      const supportToken = this.zammadToken(input.staff);
      const billingToken = this.erpToken(this.billing.staff);
      const me = await this.verifyZammadActor(supportToken, this.support);
      await this.verifyErpActor(billingToken, this.billing);

      const fresh: InvoiceObservation[] = [];
      for (const invoice of receipt.invoices) {
        fresh.push(await this.readInvoice(billingToken, invoice.name));
      }
      const readbackAt = nowUtc();
      const expected = receipt.release
        ? [receipt.release.released_after, receipt.release.keep_after]
        : receipt.invoices.map((invoice) => invoice.after!);
      let readbackMatches = fresh.length === receipt.invoices.length &&
        fresh.every((obs, index) => sameInvoiceContent(obs, expected[index]));
      if (receipt.decision?.decision.outcome === 'duplicate') {
        readbackMatches = readbackMatches &&
          (receipt.release ? this.releasedInvoice(fresh[0]) : this.heldInvoice(fresh[0])) &&
          this.payableKeep(fresh[1]);
      }
      const decisionFingerprint = row.decision_fingerprint ?? fingerprint(receipt.decision?.decision ?? null);
      if (!readbackMatches) {
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: { detected_at: nowUtc(), reason: 'reply_readback_mismatch', observations: fresh.slice(0, 2) },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(409, 'fresh_readback_mismatch');
      }

      const ticketId = receipt.support.ticket_id;
      let ticket!: ZammadTicket;
      try {
        ticket = await this.zammad.ticket(supportToken, ticketId);
      } catch (error) {
        this.mapNative(error);
      }
      if (ticket.organization_id !== receipt.support.organization_id ||
        receipt.support.organization_id !== this.config.zammad.organization_id) {
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: { detected_at: nowUtc(), reason: 'reply_ticket_org_mismatch', observations: fresh.slice(0, 2) },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(403, 'cross_org_denied');
      }
      if (ticket.id !== ticketId) {
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: { detected_at: nowUtc(), reason: 'reply_ticket_id_mismatch', observations: fresh.slice(0, 2) },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(503, 'invalid_native_response');
      }

      const body = this.replyBody(receipt);
      if (pendingReply && (pendingReply.ticket_id !== ticketId ||
        !sameStaff(pendingReply.staff, input.staff) || pendingReply.zammad_user_id !== me.id ||
        pendingReply.acting_login !== me.login || pendingReply.body !== body)) {
        throw new P03Error(409, 'intent_conflict');
      }

      let existing: ZammadArticle[];
      try {
        existing = await this.zammad.articlesByTicket(supportToken, ticketId);
      } catch (error) {
        this.mapNative(error);
      }
      const prior = existing.filter((article) => this.articleMatches(article, ticketId, me.id, body));
      if (prior.length > 1) {
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: { detected_at: nowUtc(), reason: 'reply_existing_readback_ambiguous', observations: fresh.slice(0, 2) },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(409, 'needs_investigation');
      }

      let article: ZammadArticle | undefined;
      let result: 'posted' | 'recovered_from_readback' = 'posted';
      let reconcile: Receipt['reconcile'] = null;
      if (prior.length === 1) {
        article = prior[0];
        result = 'recovered_from_readback';
        reconcile = {
          detected_at: nowUtc(),
          reason: pendingReply ? 'reply_intent_readback_matched' : 'reply_existing_readback_matched',
          observations: fresh.slice(0, 2),
        };
      } else if (pendingReply) {
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: { detected_at: nowUtc(), reason: 'reply_intent_readback_missing', observations: fresh.slice(0, 2) },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(409, 'needs_investigation');
      } else {
        const replyIntent: ReplyIntent = {
          kind: 'reply', ticket_id: ticketId, body, staff: input.staff,
          zammad_user_id: me.id, acting_login: me.login, created_at: nowUtc(),
        };
        await this.store.setIntent({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          intent: replyIntent,
        });
        let unknown = false;
        try {
          const posted = await this.zammad.createArticle(supportToken, ticketId, body);
          if (!this.articleMatches(posted, ticketId, me.id, body)) unknown = true;
          else article = posted;
        } catch (error) {
          if (error instanceof AdapterFailure && error.kind === 'unknown') unknown = true;
          else this.mapNative(error);
        }
        if (unknown) {
          let listed: ZammadArticle[];
          try {
            listed = await this.zammad.articlesByTicket(supportToken, ticketId);
          } catch {
            const failed: Receipt = {
              ...receipt, status: 'needs_investigation',
              reconcile: {
                detected_at: nowUtc(), reason: 'reply_result_unknown_readback_failed',
                observations: fresh.slice(0, 2),
              },
              updated_at: nowUtc(),
            };
            this.assertReceipt(failed);
            await this.store.updateReview({
              labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
              operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
            });
            throw new P03Error(503, 'native_unavailable');
          }
          const matches = listed.filter((candidate) => this.articleMatches(candidate, ticketId, me.id, body));
          if (matches.length !== 1) {
            const reason = matches.length === 0
              ? 'reply_result_unknown_readback_missing' : 'reply_result_unknown_readback_ambiguous';
            const failed: Receipt = {
              ...receipt, status: 'needs_investigation',
              reconcile: { detected_at: nowUtc(), reason, observations: fresh.slice(0, 2) },
              updated_at: nowUtc(),
            };
            this.assertReceipt(failed);
            await this.store.updateReview({
              labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
              operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
            });
            throw new P03Error(503, 'reply_result_unknown');
          }
          article = matches[0];
          result = 'recovered_from_readback';
          reconcile = {
            detected_at: nowUtc(), reason: 'reply_response_lost_readback_matched',
            observations: fresh.slice(0, 2),
          };
        }
      }

      let createdAt: string;
      try {
        createdAt = normalizeZammadTime(article!.created_at);
      } catch {
        const failed: Receipt = {
          ...receipt, status: 'needs_investigation',
          reconcile: { detected_at: nowUtc(), reason: 'reply_readback_invalid_time', observations: fresh.slice(0, 2) },
          updated_at: nowUtc(),
        };
        this.assertReceipt(failed);
        await this.store.updateReview({
          labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
          operation: 'reply', actor: input.staff, receipt: failed, decisionFingerprint,
        });
        throw new P03Error(503, 'invalid_native_response');
      }
      const replyRecord: NonNullable<Receipt['reply']> = {
        article_id: article!.id,
        created_at: createdAt,
        created_by_id: article!.created_by_id,
        staff: input.staff,
        acting_login: me.login,
        body,
        erp_readback_at: readbackAt,
        result,
      };
      const replied: Receipt = {
        ...receipt, status: 'replied', reply: replyRecord, reconcile, updated_at: nowUtc(),
      };
      this.assertReceipt(replied);
      await this.store.updateReview({
        labId: this.config.lab_id, reviewId: receipt.review_id, expectedRevision: row.revision,
        operation: 'reply', actor: input.staff, receipt: replied, decisionFingerprint,
      });
      return replied;
    });
  }

  async readReview(input: unknown): Promise<Receipt> {
    if (!Value.Check(ReceiptQuery, input)) throw new P03Error(422, 'invalid_request');
    if (!this.staffEntry(input.staff)) throw new P03Error(403, 'staff_not_mapped');
    const row = await this.store.getReview(this.config.lab_id, input.review_id);
    if (!row) throw new P03Error(404, 'review_not_found');
    return row.receipt;
  }
}
