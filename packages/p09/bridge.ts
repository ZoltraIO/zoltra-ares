import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { Rejection, type Member } from '../core/store.js';
import { isUtc } from '../contracts/v1.js';
import {
  CaseBillingRead, ChargeInput, ChargeView, P09Config, SettlementWorkerResult, SettlementWorkerRun,
  type AttemptScenario, type ChargeInput as ChargeInputType, type ChargeView as ChargeViewType,
  type CaseBillingRead as CaseBillingReadType, type PaymentStatus, type SettlementStatus,
  type MirrorStatus, type WorkflowStatus, type JobStatus, type P09Ids, type PaymentStepView,
  type SettlementJobView, type SettlementWorkerResult as SettlementWorkerResultType,
  type SettlementWorkerRun as SettlementWorkerRunType,
} from '../contracts/p09.js';
import { P09AdapterFailure, ReconcileStop } from './errors.js';
import { FormanceClient, type FormancePostTransactionBody, type FormanceTransaction } from './formance.js';
import { OperatorErpClient } from './erpnext.js';
import {
  KillBillClient, type KillBillAccount, type KillBillInvoice, type KillBillPayment, type KillBillTransaction,
} from './kill-bill.js';

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ASSET = 'USD/2';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function iso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) throw new Error('invalid_timestamp');
  return date.toISOString();
}

function toDecimal(amountMinor: number): number {
  return Number((amountMinor / 100).toFixed(2));
}

function toCents(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return Number.NaN;
  return Math.round(amount * 100);
}

function parseConfig(raw: unknown): P09Config {
  if (!Value.Check(P09Config, raw)) throw new Error('invalid_config');
  return raw;
}

async function transaction<T>(pool: Pool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      discard = true;
      throw new AggregateError([error, rollbackError], 'P09 transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

type PaymentRow = {
  lab_id: string;
  business_payment_ref: string;
  org_id: string;
  kill_bill_invoice_id: string;
  case_id: string | null;
  amount_minor: string | number;
  currency: string;
  kill_bill_payment_status: PaymentStatus;
  formance_settlement_status: SettlementStatus;
  erpnext_mirror_status: MirrorStatus;
  workflow_status: WorkflowStatus;
  needs_reconciliation: boolean;
  reconciliation_reason: string | null;
  settle_at: Date;
  created_at: Date;
  updated_at: Date;
};

type JobRow = {
  business_payment_ref: string;
  settle_at: Date;
  status: JobStatus;
  paused_reason: string | null;
  settled_at: Date | null;
};

type PaymentPatch = {
  kill_bill_payment_status?: PaymentStatus;
  formance_settlement_status?: SettlementStatus;
  erpnext_mirror_status?: MirrorStatus;
  workflow_status?: WorkflowStatus;
  needs_reconciliation?: boolean;
  reconciliation_reason?: string | null;
};

type StopPatch = {
  kb?: PaymentStatus;
  formance?: SettlementStatus;
  erp?: MirrorStatus;
};

type StopDetail = {
  component?: 'kill_bill' | 'formance' | 'erpnext' | 'correlation';
  patch?: StopPatch;
  [key: string]: unknown;
};

type DriveInput = {
  org_id: string;
  kill_bill_invoice_id: string;
  amount_minor: number;
  currency: 'USD';
  settle_at: string;
  case_id?: string;
  attempt_scenario?: AttemptScenario;
};

type LineageItem = { payment: KillBillPayment; tx: KillBillTransaction };

function lineageFrom(payments: KillBillPayment[], txKey: string): LineageItem[] {
  const matching: LineageItem[] = [];
  for (const payment of payments) {
    for (const tx of payment.transactions) {
      if (tx.transactionExternalKey === txKey && tx.transactionType === 'PURCHASE') {
        matching.push({ payment, tx });
      }
    }
  }
  return matching;
}

function statusFromLineage(matching: LineageItem[]): PaymentStatus {
  const statuses = matching.map((item) => item.tx.status);
  if (statuses.includes('SUCCESS')) return 'SUCCESS';
  if (statuses.includes('PENDING')) return 'PENDING';
  if (statuses.includes('UNKNOWN')) return 'UNKNOWN';
  const last = matching[matching.length - 1]?.tx.status;
  if (last === 'PAYMENT_FAILURE' || last === 'PLUGIN_FAILURE') return last;
  return 'UNKNOWN';
}

// Payment-path bridge for the Copperline operator flow on a local loopback lab.
// It records mappings and durable step receipts only; it is not a ledger or a payment processor.
export class PaymentBridge {
  private readonly config: P09Config;
  private readonly killBill: KillBillClient;
  private readonly formance: FormanceClient;
  private readonly erp: OperatorErpClient;

  constructor(private readonly options: { pool: Pool; config: unknown; now?: () => string }) {
    this.config = parseConfig(options.config);
    this.killBill = new KillBillClient(this.config.kill_bill);
    this.formance = new FormanceClient({
      base_url: this.config.formance.base_url,
      token: this.config.formance.token,
      ledger: this.config.formance.ledger,
    });
    this.erp = new OperatorErpClient({
      base_url: this.config.erpnext.base_url,
      credential: this.config.erpnext.credential,
    });
  }

  private get pool(): Pool { return this.options.pool; }

  private now(): string {
    const at = this.options.now ? this.options.now() : new Date().toISOString();
    if (!isUtc(at)) throw new Error('invalid_clock');
    return at;
  }

  private async tx<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, run);
  }

  private async role(db: PoolClient, actor: Member, write = false): Promise<'viewer' | 'operator' | 'owner'> {
    if (actor.labId !== this.config.lab_id) throw new Rejection(403, 'membership_required');
    const { rows: [membership] } = await db.query<{ role: 'viewer' | 'operator' | 'owner' }>(
      'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL FOR SHARE',
      [actor.labId, actor.principalId],
    );
    if (!membership || (write && membership.role === 'viewer')) {
      throw new Rejection(403, 'membership_required');
    }
    return membership.role;
  }

  private async paymentRow(db: PoolClient, ref: string, lock = false): Promise<PaymentRow | undefined> {
    const { rows: [row] } = await db.query<PaymentRow>(`
      SELECT lab_id, business_payment_ref, org_id, kill_bill_invoice_id, case_id::text AS case_id,
             amount_minor, currency, kill_bill_payment_status, formance_settlement_status,
             erpnext_mirror_status, workflow_status, needs_reconciliation, reconciliation_reason,
             settle_at, created_at, updated_at
      FROM p09_payments
      WHERE lab_id=$1 AND business_payment_ref=$2${lock ? ' FOR UPDATE' : ''}`,
    [this.config.lab_id, ref]);
    return row;
  }

  private async jobRow(db: PoolClient, ref: string, lock = false): Promise<JobRow | undefined> {
    const { rows: [row] } = await db.query<JobRow>(`
      SELECT business_payment_ref, settle_at, status, paused_reason, settled_at
      FROM p09_settlement_jobs
      WHERE lab_id=$1 AND business_payment_ref=$2${lock ? ' FOR UPDATE' : ''}`,
    [this.config.lab_id, ref]);
    return row;
  }

  private async updatePayment(db: PoolClient, ref: string, patch: PaymentPatch, at: string): Promise<void> {
    const entries: Array<[string, unknown]> = [];
    const assign = (column: string, value: unknown) => {
      if (value !== undefined) entries.push([column, value]);
    };
    assign('kill_bill_payment_status', patch.kill_bill_payment_status);
    assign('formance_settlement_status', patch.formance_settlement_status);
    assign('erpnext_mirror_status', patch.erpnext_mirror_status);
    assign('workflow_status', patch.workflow_status);
    assign('needs_reconciliation', patch.needs_reconciliation);
    assign('reconciliation_reason', patch.reconciliation_reason);
    const values: unknown[] = [this.config.lab_id, ref];
    const sets: string[] = [];
    for (const [column, value] of entries) {
      values.push(value);
      sets.push(`${column}=$${values.length}`);
    }
    values.push(at);
    sets.push(`updated_at=$${values.length}::timestamptz`);
    await db.query(
      `UPDATE p09_payments SET ${sets.join(', ')} WHERE lab_id=$1 AND business_payment_ref=$2`,
      values,
    );
  }

  private async recordStep(
    db: PoolClient, ref: string, step: string, detail: Record<string, unknown>, at: string,
  ): Promise<void> {
    await db.query(`
      INSERT INTO p09_payment_steps(lab_id, business_payment_ref, step, detail, recorded_at)
      VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)`,
    [this.config.lab_id, ref, step, JSON.stringify(detail), at]);
  }

  private async addLink(db: PoolClient, ref: string, kind: string, value: string, at: string): Promise<void> {
    await db.query(`
      INSERT INTO p09_payment_links(lab_id, business_payment_ref, kind, value, recorded_at)
      VALUES ($1, $2, $3, $4, $5::timestamptz)
      ON CONFLICT (lab_id, business_payment_ref, kind, value) DO NOTHING`,
    [this.config.lab_id, ref, kind, value, at]);
  }

  private async latestLink(db: PoolClient, ref: string, kind: string): Promise<string | null> {
    const { rows: [row] } = await db.query<{ value: string }>(`
      SELECT value FROM p09_payment_links
      WHERE lab_id=$1 AND business_payment_ref=$2 AND kind=$3
      ORDER BY seq DESC LIMIT 1`,
    [this.config.lab_id, ref, kind]);
    return row?.value ?? null;
  }

  private async linkValue(ref: string, kind: string): Promise<string | null> {
    return this.tx(async (db) => this.latestLink(db, ref, kind));
  }

  private async requireLink(ref: string, kind: string): Promise<string> {
    const value = await this.linkValue(ref, kind);
    if (!value) throw new ReconcileStop('correlation_missing', { component: 'correlation', step: 'link_read', kind });
    return value;
  }

  private adapterStop(
    component: 'kill_bill' | 'formance' | 'erpnext',
    error: unknown,
    extra: { patch?: StopPatch; step?: string; reason?: string } = {},
  ): ReconcileStop {
    const kind = error instanceof P09AdapterFailure ? error.kind : 'invalid';
    const detail: StopDetail = {
      component, step: extra.step ?? null, failure: kind,
    };
    if (error instanceof P09AdapterFailure && error.status !== undefined) detail.status = error.status;
    if (extra.patch) detail.patch = extra.patch;
    return new ReconcileStop(extra.reason ?? `${component}_${kind}`, detail);
  }

  private async buildView(db: PoolClient, ref: string): Promise<ChargeView> {
    const row = await this.paymentRow(db, ref);
    if (!row) throw new Rejection(404, 'charge_not_found');
    const { rows: linkRows } = await db.query<{ kind: string; value: string }>(`
      SELECT DISTINCT ON (kind) kind, value FROM p09_payment_links
      WHERE lab_id=$1 AND business_payment_ref=$2
      ORDER BY kind, seq DESC`,
    [this.config.lab_id, ref]);
    const latest = new Map(linkRows.map((link) => [link.kind, link.value]));
    const { rows: stepRows } = await db.query<{
      step: string; detail: Record<string, unknown>; recorded_at: Date;
    }>(`
      SELECT step, detail, recorded_at FROM p09_payment_steps
      WHERE lab_id=$1 AND business_payment_ref=$2
      ORDER BY seq LIMIT 100`,
    [this.config.lab_id, ref]);
    const job = await this.jobRow(db, ref);
    const status = {
      kill_bill_payment: row.kill_bill_payment_status,
      formance_settlement: row.formance_settlement_status,
      erpnext_mirror: row.erpnext_mirror_status,
    };
    const ids: P09Ids = {
      kill_bill_account_id: latest.get('kill_bill_account') ?? null,
      kill_bill_account_external_key: latest.get('kill_bill_account_external_key') ?? row.org_id,
      kill_bill_invoice_id: latest.get('kill_bill_invoice') ?? row.kill_bill_invoice_id,
      kill_bill_payment_id: latest.get('kill_bill_payment') ?? null,
      kill_bill_transaction_id: latest.get('kill_bill_transaction') ?? null,
      kill_bill_transaction_external_key: latest.get('kill_bill_transaction_external_key') ?? null,
      kill_bill_created_by: latest.get('kill_bill_created_by') ?? null,
      erp_sales_invoice: latest.get('erp_sales_invoice') ?? null,
      erp_payment_entry: latest.get('erp_payment_entry') ?? null,
      erp_journal_entry: latest.get('erp_journal_entry') ?? null,
      formance_ledger: latest.get('formance_ledger') ?? this.config.formance.ledger,
      formance_charge_transaction_id: latest.get('formance_charge_txid') ?? null,
      formance_charge_reference: `${ref}:charge`,
      formance_settlement_transaction_id: latest.get('formance_settlement_txid') ?? null,
      formance_settlement_reference: `${ref}:settlement`,
    };
    const settlementJob: SettlementJobView | null = job ? {
      status: job.status,
      settle_at: iso(job.settle_at),
      paused_reason: job.paused_reason,
      settled_at: job.settled_at ? iso(job.settled_at) : null,
    } : null;
    const steps: PaymentStepView[] = stepRows.map((step) => ({
      step: step.step, recorded_at: iso(step.recorded_at), detail: step.detail,
    }));
    const view: ChargeView = {
      v: '1.0',
      business_payment_ref: ref,
      org_id: row.org_id,
      case_id: row.case_id,
      amount_minor: Number(row.amount_minor),
      currency: 'USD',
      status,
      status_line: `${status.kill_bill_payment} / ${status.formance_settlement} / ${status.erpnext_mirror}`,
      workflow_status: row.workflow_status,
      needs_reconciliation: row.needs_reconciliation,
      reconciliation_reason: row.reconciliation_reason,
      settle_at: iso(row.settle_at),
      settlement_job: settlementJob,
      ids,
      steps,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    };
    if (!Value.Check(ChargeView, view)) throw new Error('invalid_charge_view');
    return view;
  }

  private async viewForRef(ref: string): Promise<ChargeView> {
    return this.tx(async (db) => this.buildView(db, ref));
  }

  async getCharge(actor: Member, ref: string): Promise<ChargeView> {
    if (typeof ref !== 'string' || !ID_PATTERN.test(ref)) throw new Rejection(422, 'invalid_charge_ref');
    return this.tx(async (db) => {
      await this.role(db, actor);
      return this.buildView(db, ref);
    });
  }

  async caseBilling(actor: Member, caseId: string): Promise<CaseBillingRead> {
    if (typeof caseId !== 'string' || !UUID_PATTERN.test(caseId)) throw new Rejection(422, 'invalid_case_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows: [caseRow] } = await db.query<{ org_id: string }>(
        'SELECT org_id FROM cases WHERE lab_id=$1 AND case_id::text=$2',
        [this.config.lab_id, caseId],
      );
      if (!caseRow) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<{ business_payment_ref: string }>(`
        SELECT business_payment_ref FROM p09_payments
        WHERE lab_id=$1 AND case_id::text=$2
        ORDER BY created_at, business_payment_ref LIMIT 100`,
      [this.config.lab_id, caseId]);
      const charges: ChargeViewType[] = [];
      for (const row of rows) charges.push(await this.buildView(db, row.business_payment_ref));
      const view: CaseBillingReadType = {
        v: '1.0', case_id: caseId, org_id: caseRow.org_id, charges,
      };
      if (!Value.Check(CaseBillingRead, view)) throw new Error('invalid_case_billing');
      return view;
    });
  }

  async createCharge(actor: Member, input: ChargeInputType): Promise<ChargeView> {
    if (!Value.Check(ChargeInput, input)) throw new Rejection(422, 'invalid_contract');
    const at = this.now();
    const record = JSON.stringify(input);
    const priorRequest = async (read: PoolClient | Pool) => {
      const { rows: [prior] } = await read.query<{
        business_payment_ref: string; matches: boolean;
      }>(`
        SELECT business_payment_ref, request = $4::jsonb AS matches
        FROM p09_charge_requests
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`,
      [this.config.lab_id, actor.principalId, input.request_id, record]);
      return prior;
    };
    let started: { replay: boolean; ref: string };
    try {
      started = await this.tx(async (db) => {
        await this.role(db, actor, true);
        if (input.org_id !== this.config.org_id) throw new Rejection(422, 'org_scope_mismatch');
        const prior = await priorRequest(db);
        if (prior) {
          if (!prior.matches) throw new Rejection(409, 'request_conflict');
          return { replay: true as const, ref: prior.business_payment_ref };
        }
        if (!TIME_PATTERN.test(input.settle_at) || !isUtc(input.settle_at)) {
          throw new Rejection(422, 'invalid_contract');
        }
        if (Date.parse(input.settle_at) <= Date.parse(at)) {
          throw new Rejection(422, 'settle_at_not_future');
        }
        if (input.case_id) {
          const { rows: [caseRow] } = await db.query<{ org_id: string }>(
            'SELECT org_id FROM cases WHERE lab_id=$1 AND case_id::text=$2',
            [this.config.lab_id, input.case_id],
          );
          if (!caseRow) throw new Rejection(404, 'case_not_found');
          if (caseRow.org_id !== input.org_id) throw new Rejection(422, 'case_scope_mismatch');
        }
        const { rowCount: invoiceTaken } = await db.query(
          'SELECT 1 FROM p09_payments WHERE lab_id=$1 AND kill_bill_invoice_id=$2',
          [this.config.lab_id, input.kill_bill_invoice_id],
        );
        if (invoiceTaken) throw new Rejection(409, 'charge_exists_for_invoice');
        const ref = `bpr-${randomUUID()}`;
        await db.query(`
          INSERT INTO p09_payments(lab_id, business_payment_ref, org_id, kill_bill_invoice_id, case_id,
            amount_minor, currency, settle_at, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,$8::timestamptz,$9::timestamptz,$9::timestamptz)`,
        [this.config.lab_id, ref, input.org_id, input.kill_bill_invoice_id, input.case_id ?? null,
          input.amount_minor, input.currency, input.settle_at, at]);
        await db.query(`
          INSERT INTO p09_charge_requests(lab_id, principal_id, request_id, business_payment_ref, request, recorded_at)
          VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
        [this.config.lab_id, actor.principalId, input.request_id, ref, record, at]);
        await this.recordStep(db, ref, 'charge_requested', {
          request_id: input.request_id, org_id: input.org_id,
          kill_bill_invoice_id: input.kill_bill_invoice_id,
          amount_minor: input.amount_minor, currency: input.currency,
          settle_at: input.settle_at, case_id: input.case_id ?? null,
          attempt_scenario: input.attempt_scenario ?? 'normal',
        }, at);
        return { replay: false as const, ref };
      });
    } catch (error) {
      if (!isRecord(error) || (error as { code?: unknown }).code !== '23505') throw error;
      const prior = await priorRequest(this.pool);
      if (!prior) throw new Rejection(409, 'charge_exists_for_invoice');
      if (!prior.matches) throw new Rejection(409, 'request_conflict');
      started = { replay: true, ref: prior.business_payment_ref };
    }
    if (started.replay) return this.getCharge(actor, started.ref);
    await this.resumeCharge(started.ref, input, true);
    return this.getCharge(actor, started.ref);
  }

  async refreshCharge(actor: Member, ref: string): Promise<ChargeView> {
    if (typeof ref !== 'string' || !ID_PATTERN.test(ref)) throw new Rejection(422, 'invalid_charge_ref');
    const pre = await this.tx(async (db) => {
      await this.role(db, actor, true);
      const row = await this.paymentRow(db, ref);
      if (!row) throw new Rejection(404, 'charge_not_found');
      let complete = false;
      if (row.kill_bill_payment_status === 'SUCCESS' &&
          row.formance_settlement_status === 'PENDING_SETTLEMENT' &&
          row.erpnext_mirror_status === 'OPEN' &&
          row.workflow_status === 'succeeded') {
        const paymentEntry = await this.latestLink(db, ref, 'erp_payment_entry');
        const job = await this.jobRow(db, ref);
        complete = paymentEntry !== null && job != null && job.status === 'scheduled';
      }
      return {
        needsReconciliation: row.needs_reconciliation,
        workflow: row.workflow_status,
        kb: row.kill_bill_payment_status,
        complete,
        input: {
          org_id: row.org_id,
          kill_bill_invoice_id: row.kill_bill_invoice_id,
          amount_minor: Number(row.amount_minor),
          currency: 'USD' as const,
          settle_at: iso(row.settle_at),
          ...(row.case_id ? { case_id: row.case_id } : {}),
        },
      };
    });
    if (pre.needsReconciliation) throw new Rejection(409, 'reconciliation_required');
    if (pre.workflow === 'settled' || pre.complete) return this.getCharge(actor, ref);
    if (pre.kb === 'PAYMENT_FAILURE' || pre.kb === 'PLUGIN_FAILURE') return this.getCharge(actor, ref);
    await this.resumeCharge(ref, pre.input, false);
    return this.getCharge(actor, ref);
  }

  private async reconcile(ref: string, stop: ReconcileStop): Promise<void> {
    const at = this.now();
    const detail = stop.detail as StopDetail;
    const reason = stop.reason.slice(0, 120);
    await this.tx(async (db) => {
      const row = await this.paymentRow(db, ref, true);
      if (!row) throw new Error('charge_missing');
      if (row.needs_reconciliation) return;
      const patch: PaymentPatch = {
        needs_reconciliation: true,
        reconciliation_reason: reason,
        workflow_status: 'needs_reconciliation',
      };
      if (detail.patch?.kb) patch.kill_bill_payment_status = detail.patch.kb;
      if (detail.patch?.formance) patch.formance_settlement_status = detail.patch.formance;
      if (detail.patch?.erp) patch.erpnext_mirror_status = detail.patch.erp;
      await this.updatePayment(db, ref, patch, at);
      const paused = await db.query(`
        UPDATE p09_settlement_jobs SET status='paused', paused_reason=$3, updated_at=$4::timestamptz
        WHERE lab_id=$1 AND business_payment_ref=$2 AND status IN ('scheduled','settling')`,
      [this.config.lab_id, ref, reason, at]);
      const recorded: Record<string, unknown> = { ...detail };
      delete recorded.patch;
      await db.query(`
        INSERT INTO p09_reconciliations(lab_id, business_payment_ref, reconciliation_id, reason, detail, recorded_at)
        VALUES ($1,$2,$3::uuid,$4,$5::jsonb,$6::timestamptz)`,
      [this.config.lab_id, ref, randomUUID(), reason, JSON.stringify({
        ...recorded, job_paused: (paused.rowCount ?? 0) > 0, workflow_status: 'needs_reconciliation',
      }), at]);
      await this.recordStep(db, ref, 'needs_reconciliation', { reason, ...detail }, at);
    });
  }

  private async resumeCharge(ref: string, input: DriveInput, allowAttempt: boolean): Promise<void> {
    try {
      const account = await this.ensureKillBillAccount(ref, input);
      const salesInvoice = await this.ensureSalesInvoiceMirror(ref, input, account);
      const current = await this.tx(async (db) => this.paymentRow(db, ref));
      if (!current) throw new Error('charge_missing');
      if (current.needs_reconciliation) return;
      if (current.kill_bill_payment_status !== 'SUCCESS') {
        const resolved = await this.resolvePayment(ref, input, account, allowAttempt, current.kill_bill_payment_status);
        if (resolved !== 'SUCCESS') return;
      }
      const accountId = await this.requireLink(ref, 'kill_bill_account');
      const killBillPaymentId = await this.requireLink(ref, 'kill_bill_payment');
      const killBillTransactionId = await this.requireLink(ref, 'kill_bill_transaction');
      const txKey = await this.requireLink(ref, 'kill_bill_transaction_external_key');
      const chargeTx = await this.postFormanceCharge(ref, input, {
        accountId, killBillPaymentId, killBillTransactionId, txKey,
      });
      await this.postPaymentEntry(ref, input, salesInvoice, {
        killBillPaymentId, killBillTransactionId, chargeTransactionId: String(chargeTx.id),
      });
      await this.scheduleSettlement(ref, input);
    } catch (error) {
      if (error instanceof ReconcileStop) {
        await this.reconcile(ref, error);
        return;
      }
      if (error instanceof P09AdapterFailure) {
        await this.reconcile(ref, this.adapterStop('kill_bill', error));
        return;
      }
      throw error;
    }
  }

  private verifyAccount(account: KillBillAccount, input: DriveInput): void {
    if (account.externalKey !== input.org_id) {
      throw new ReconcileStop('kill_bill_account_external_key_mismatch', {
        component: 'kill_bill', step: 'account_readback',
        expected_external_key: input.org_id, actual_external_key: account.externalKey,
      });
    }
    if (account.currency !== input.currency) {
      throw new ReconcileStop('kill_bill_account_currency_mismatch', {
        component: 'kill_bill', step: 'account_readback',
        expected_currency: input.currency, actual_currency: account.currency,
      });
    }
  }

  private async ensureKillBillAccount(ref: string, input: DriveInput): Promise<KillBillAccount> {
    const existingId = await this.linkValue(ref, 'kill_bill_account');
    if (existingId) {
      let account: KillBillAccount;
      try {
        account = await this.killBill.getAccount(existingId);
      } catch (error) {
        throw this.adapterStop('kill_bill', error, { step: 'account_read' });
      }
      this.verifyAccount(account, input);
      await this.tx(async (db) => {
        await this.addLink(db, ref, 'kill_bill_account_external_key', account.externalKey, this.now());
      });
      return account;
    }
    let account: KillBillAccount | null = null;
    let createdId: string | null = null;
    let created = false;
    try {
      account = await this.killBill.getAccountByExternalKey(input.org_id);
    } catch (error) {
      throw this.adapterStop('kill_bill', error, { step: 'account_lookup' });
    }
    if (!account) {
      try {
        const result = await this.killBill.createAccount({
          name: input.org_id, externalKey: input.org_id, currency: input.currency, timeZone: 'UTC',
        });
        createdId = result.accountId;
        created = true;
      } catch (error) {
        if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
          // Never create a second account because a create reply was lost; resolve by the stable external key.
          try {
            account = await this.killBill.getAccountByExternalKey(input.org_id);
          } catch (readError) {
            throw this.adapterStop('kill_bill', readError, { step: 'account_readback', reason: 'kill_bill_account_unknown' });
          }
          if (!account) {
            throw new ReconcileStop('kill_bill_account_unknown', {
              component: 'kill_bill', step: 'account_create',
            });
          }
        } else {
          throw this.adapterStop('kill_bill', error, { step: 'account_create' });
        }
      }
      if (!account) {
        try {
          account = await this.killBill.getAccountByExternalKey(input.org_id);
        } catch (error) {
          throw this.adapterStop('kill_bill', error, { step: 'account_readback', reason: 'kill_bill_account_unknown' });
        }
        if (!account) {
          throw new ReconcileStop('kill_bill_account_unconfirmed', {
            component: 'kill_bill', step: 'account_create',
          });
        }
        if (created && createdId !== account.accountId) {
          throw new ReconcileStop('kill_bill_account_mismatch', {
            component: 'kill_bill', step: 'account_create',
            created_account_id: createdId, readback_account_id: account.accountId,
          });
        }
      }
    }
    this.verifyAccount(account, input);
    const accountId = account.accountId;
    const externalKey = account.externalKey;
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'kill_bill_account', accountId, at);
      await this.addLink(db, ref, 'kill_bill_account_external_key', externalKey, at);
      await this.addLink(db, ref, 'kill_bill_invoice', input.kill_bill_invoice_id, at);
      await this.recordStep(db, ref, 'kill_bill_account_ready', {
        kill_bill_account_id: accountId, external_key: externalKey, created,
      }, at);
    });
    return account;
  }

  private async readSalesInvoice(
    ref: string, input: DriveInput, account: KillBillAccount,
  ): Promise<KillBillInvoice> {
    let invoice: KillBillInvoice;
    try {
      invoice = await this.killBill.getInvoice(input.kill_bill_invoice_id);
    } catch (error) {
      throw this.adapterStop('kill_bill', error, { step: 'invoice_read' });
    }
    if (invoice.accountId !== account.accountId) {
      throw new ReconcileStop('kill_bill_invoice_account_mismatch', {
        component: 'kill_bill', step: 'invoice_read',
        kill_bill_invoice_id: input.kill_bill_invoice_id, account_id: account.accountId,
      });
    }
    if (invoice.currency !== input.currency) {
      throw new ReconcileStop('kill_bill_invoice_currency_mismatch', {
        component: 'kill_bill', step: 'invoice_read',
        expected_currency: input.currency, actual_currency: invoice.currency,
      });
    }
    if (Math.round(invoice.amount * 100) !== input.amount_minor) {
      throw new ReconcileStop('kill_bill_invoice_amount_mismatch', {
        component: 'kill_bill', step: 'invoice_read',
        invoice_amount_minor: Math.round(invoice.amount * 100), amount_minor: input.amount_minor,
      });
    }
    if (invoice.status !== 'COMMITTED') {
      throw new ReconcileStop('kill_bill_invoice_not_payable', {
        component: 'kill_bill', step: 'invoice_read', status: invoice.status,
      });
    }
    return invoice;
  }

  private verifySalesInvoice(doc: Record<string, unknown>, ref: string, input: DriveInput, name: string): void {
    const fail = (field: string, detail: Record<string, unknown> = {}) => new ReconcileStop(
      'erpnext_sales_invoice_mismatch', {
        component: 'erpnext', step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
        name, field, ...detail,
      });
    if (doc.name !== name) throw fail('name');
    if (Number(doc.docstatus) !== 1) throw fail('docstatus', { actual: doc.docstatus ?? null });
    if (doc.po_no !== ref) throw fail('po_no', { actual: doc.po_no ?? null });
    if (doc.company !== this.config.erpnext.company) throw fail('company', { actual: doc.company ?? null });
    if (doc.customer !== this.config.erpnext.customer) throw fail('customer', { actual: doc.customer ?? null });
    if (doc.currency !== input.currency) throw fail('currency', { actual: doc.currency ?? null });
    if (toCents(doc.grand_total) !== input.amount_minor) {
      throw fail('grand_total', { actual_minor: toCents(doc.grand_total), expected_minor: input.amount_minor });
    }
  }

  private async ensureSalesInvoiceMirror(
    ref: string, input: DriveInput, account: KillBillAccount,
  ): Promise<string> {
    await this.readSalesInvoice(ref, input, account);
    const linkedName = await this.linkValue(ref, 'erp_sales_invoice');
    let name = linkedName ?? '';
    let doc: Record<string, unknown> | null = null;
    let needsRecord = false;
    if (linkedName) {
      try {
        doc = await this.erp.getDoc('Sales Invoice', linkedName);
      } catch (error) {
        throw this.adapterStop('erpnext', error, {
          step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
        });
      }
      if (!doc) {
        throw new ReconcileStop('erpnext_sales_invoice_missing', {
          component: 'erpnext', step: 'sales_invoice_readback',
          patch: { erp: 'NEEDS_RECONCILIATION' }, name: linkedName,
        });
      }
    } else {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await this.erp.findDocs('Sales Invoice', [['po_no', '=', ref]], ['name']);
      } catch (error) {
        throw this.adapterStop('erpnext', error, {
          step: 'sales_invoice_lookup', patch: { erp: 'NEEDS_RECONCILIATION' },
        });
      }
      if (rows.length > 1) {
        throw new ReconcileStop('erpnext_sales_invoice_duplicate', {
          component: 'erpnext', step: 'sales_invoice_lookup',
          patch: { erp: 'NEEDS_RECONCILIATION' }, count: rows.length,
        });
      }
      if (rows.length === 1) {
        const foundName = rows[0]?.name;
        if (typeof foundName !== 'string' || foundName.length === 0 || foundName.length > 140) {
          throw new ReconcileStop('erpnext_sales_invoice_invalid', {
            component: 'erpnext', step: 'sales_invoice_lookup',
            patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        name = foundName;
        try {
          doc = await this.erp.getDoc('Sales Invoice', name);
        } catch (error) {
          throw this.adapterStop('erpnext', error, {
            step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        if (!doc) {
          throw new ReconcileStop('erpnext_sales_invoice_missing', {
            component: 'erpnext', step: 'sales_invoice_readback',
            patch: { erp: 'NEEDS_RECONCILIATION' }, name,
          });
        }
        needsRecord = true;
        await this.tx(async (db) => {
          const at = this.now();
          await this.addLink(db, ref, 'erp_sales_invoice', name, at);
          await this.recordStep(db, ref, 'erp_sales_invoice_recovered', {
            name, source: 'readback_by_external_reference',
          }, at);
        });
      } else {
        const at = this.now();
        const postingDate = at.slice(0, 10);
        const amount = toDecimal(input.amount_minor);
        const invoiceDoc: Record<string, unknown> = {
          doctype: 'Sales Invoice',
          customer: this.config.erpnext.customer,
          company: this.config.erpnext.company,
          cost_center: this.config.erpnext.cost_center,
          posting_date: postingDate,
          due_date: postingDate,
          currency: input.currency,
          po_no: ref,
          po_date: postingDate,
          title: `Copperline subscription charge ${ref}`,
          remarks: `business_payment_ref=${ref}; org_id=${input.org_id}; kill_bill_invoice_id=${input.kill_bill_invoice_id}`,
          items: [{
            item_code: this.config.erpnext.item_code,
            item_name: `Copperline subscription ${input.org_id}`,
            qty: 1,
            uom: this.config.erpnext.uom,
            stock_uom: this.config.erpnext.uom,
            conversion_factor: 1,
            rate: amount,
            amount,
            income_account: this.config.erpnext.accounts.income,
            cost_center: this.config.erpnext.cost_center,
          }],
        };
        let inserted: Record<string, unknown> | null = null;
        try {
          inserted = await this.erp.insertDoc(invoiceDoc);
        } catch (error) {
          if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
            let foundRows: Array<Record<string, unknown>>;
            try {
              foundRows = await this.erp.findDocs('Sales Invoice', [['po_no', '=', ref]], ['name']);
            } catch (readError) {
              throw this.adapterStop('erpnext', readError, {
                step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
                reason: 'erpnext_sales_invoice_unknown',
              });
            }
            if (foundRows.length === 0) {
              throw new ReconcileStop('erpnext_sales_invoice_unknown', {
                component: 'erpnext', step: 'sales_invoice_insert',
                patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            if (foundRows.length > 1) {
              throw new ReconcileStop('erpnext_sales_invoice_duplicate', {
                component: 'erpnext', step: 'sales_invoice_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' }, count: foundRows.length,
              });
            }
            const foundName = foundRows[0]?.name;
            if (typeof foundName !== 'string' || foundName.length === 0) {
              throw new ReconcileStop('erpnext_sales_invoice_invalid', {
                component: 'erpnext', step: 'sales_invoice_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            name = foundName;
            try {
              doc = await this.erp.getDoc('Sales Invoice', name);
            } catch (readError) {
              throw this.adapterStop('erpnext', readError, {
                step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            if (!doc) {
              throw new ReconcileStop('erpnext_sales_invoice_missing', {
                component: 'erpnext', step: 'sales_invoice_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' }, name,
              });
            }
            needsRecord = true;
            await this.tx(async (db) => {
              const t = this.now();
              await this.addLink(db, ref, 'erp_sales_invoice', name, t);
              await this.recordStep(db, ref, 'erp_sales_invoice_recovered', {
                name, source: 'readback_by_external_reference',
              }, t);
            });
          } else {
            throw this.adapterStop('erpnext', error, {
              step: 'sales_invoice_insert', patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
        }
        if (inserted) {
          const insertedName = inserted.name;
          if (typeof insertedName !== 'string' || insertedName.length === 0 || insertedName.length > 140) {
            throw new ReconcileStop('erpnext_sales_invoice_invalid', {
              component: 'erpnext', step: 'sales_invoice_insert',
              patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
          name = insertedName;
          doc = inserted;
          needsRecord = true;
          await this.tx(async (db) => {
            const t = this.now();
            await this.addLink(db, ref, 'erp_sales_invoice', name, t);
            await this.recordStep(db, ref, 'erp_sales_invoice_inserted', { name }, t);
          });
        }
      }
    }
    if (!doc) {
      throw new ReconcileStop('erpnext_sales_invoice_missing', {
        component: 'erpnext', step: 'sales_invoice_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name,
      });
    }
    if (Number(doc.docstatus) === 0) {
      try {
        const submitted = await this.erp.submitDoc(doc);
        doc = submitted;
        needsRecord = true;
      } catch (error) {
        if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
          let fresh: Record<string, unknown> | null;
          try {
            fresh = await this.erp.getDoc('Sales Invoice', name);
          } catch (readError) {
            throw this.adapterStop('erpnext', readError, {
              step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
          if (!fresh) {
            throw new ReconcileStop('erpnext_sales_invoice_missing', {
              component: 'erpnext', step: 'sales_invoice_readback',
              patch: { erp: 'NEEDS_RECONCILIATION' }, name,
            });
          }
          if (Number(fresh.docstatus) === 1) {
            doc = fresh;
            needsRecord = true;
          } else {
            throw new ReconcileStop('erpnext_sales_invoice_submit_unknown', {
              component: 'erpnext', step: 'sales_invoice_submit',
              patch: { erp: 'NEEDS_RECONCILIATION' }, name,
            });
          }
        } else {
          throw this.adapterStop('erpnext', error, {
            step: 'sales_invoice_submit', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
      }
    }
    let fresh: Record<string, unknown> | null;
    try {
      fresh = await this.erp.getDoc('Sales Invoice', name);
    } catch (error) {
      throw this.adapterStop('erpnext', error, {
        step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
      });
    }
    if (!fresh) {
      throw new ReconcileStop('erpnext_sales_invoice_missing', {
        component: 'erpnext', step: 'sales_invoice_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name,
      });
    }
    this.verifySalesInvoice(fresh, ref, input, name);
    const finalName = name;
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'erp_sales_invoice', finalName, at);
      const row = await this.paymentRow(db, ref, true);
      if (row && row.erpnext_mirror_status === 'NOT_MIRRORED') {
        await this.updatePayment(db, ref, { erpnext_mirror_status: 'OPEN' }, at);
      }
      if (!linkedName) {
        await this.recordStep(db, ref, 'kill_bill_invoice_verified', {
          kill_bill_invoice_id: input.kill_bill_invoice_id,
          amount_minor: input.amount_minor, currency: input.currency, status: 'COMMITTED',
        }, at);
      }
      if (needsRecord) {
        await this.recordStep(db, ref, 'erp_sales_invoice_mirrored', {
          name: finalName, docstatus: 1, grand_total_minor: input.amount_minor, currency: input.currency,
        }, at);
      }
    });
    return name;
  }

  // Payment Test 8.0.1 getAction('purchasePayment', properties) matches a property whose KEY is a
  // TestingStates.Actions enum name and whose VALUE is empty, "*" or the exact plugin method name
  // ("purchasePayment"). There is no TEST_MODE or BEATRIX property in 8.0.1; unknown keys and
  // non-matching values are ignored and the plugin returns PROCESSED. Default is no property.
  private pluginProperties(scenario: AttemptScenario): Array<[string, string]> {
    switch (scenario) {
      case 'normal':
        return [];
      case 'error':
        return [['ACTION_RETURN_PLUGIN_STATUS_ERROR', 'purchasePayment']];
      case 'canceled':
        return [['ACTION_RETURN_PLUGIN_STATUS_CANCELED', 'purchasePayment']];
      case 'pending':
        return [['ACTION_RETURN_PLUGIN_STATUS_PENDING', 'purchasePayment']];
    }
  }

  private async finalizeLineage(
    ref: string, input: DriveInput, account: KillBillAccount, matching: LineageItem[], txKey: string,
  ): Promise<PaymentStatus> {
    for (const item of matching) {
      if (item.payment.accountId !== account.accountId) {
        throw new ReconcileStop('kill_bill_payment_account_mismatch', {
          component: 'kill_bill', step: 'payment_readback',
          patch: { kb: 'UNKNOWN' }, payment_id: item.tx.paymentId,
        });
      }
      if (item.tx.currency !== input.currency) {
        throw new ReconcileStop('kill_bill_payment_currency_mismatch', {
          component: 'kill_bill', step: 'payment_readback',
          patch: { kb: 'UNKNOWN' }, transaction_id: item.tx.transactionId,
        });
      }
      if (Math.round(item.tx.amount * 100) !== input.amount_minor) {
        throw new ReconcileStop('kill_bill_payment_amount_mismatch', {
          component: 'kill_bill', step: 'payment_readback', patch: { kb: 'UNKNOWN' },
          transaction_id: item.tx.transactionId,
          transaction_amount_minor: Math.round(item.tx.amount * 100),
          amount_minor: input.amount_minor,
        });
      }
    }
    const status = statusFromLineage(matching);
    const chosen = status === 'SUCCESS'
      ? matching.find((item) => item.tx.status === 'SUCCESS')!
      : matching[matching.length - 1]!;
    const paymentId = chosen.tx.paymentId;
    const transactionId = chosen.tx.transactionId;
    await this.tx(async (db) => {
      const row = await this.paymentRow(db, ref, true);
      if (!row) throw new Error('charge_missing');
      if (row.needs_reconciliation) return;
      const previousPayment = await this.latestLink(db, ref, 'kill_bill_payment');
      const previousTransaction = await this.latestLink(db, ref, 'kill_bill_transaction');
      const at = this.now();
      await this.addLink(db, ref, 'kill_bill_payment', paymentId, at);
      await this.addLink(db, ref, 'kill_bill_transaction', transactionId, at);
      await this.addLink(db, ref, 'kill_bill_transaction_external_key', txKey, at);
      const changed = row.kill_bill_payment_status !== status ||
        previousPayment !== paymentId || previousTransaction !== transactionId;
      const workflow: WorkflowStatus = status === 'SUCCESS' ? 'succeeded'
        : status === 'PENDING' ? 'pending'
          : status === 'UNKNOWN' ? 'unresolved' : 'failed';
      await this.updatePayment(db, ref, {
        kill_bill_payment_status: status, workflow_status: workflow,
      }, at);
      if (changed) {
        await this.recordStep(db, ref, 'payment_result', {
          status,
          kill_bill_payment_id: paymentId,
          kill_bill_transaction_id: transactionId,
          transaction_external_key: txKey,
          raw_statuses: matching.map((item) => item.tx.status),
          amount_minor: input.amount_minor,
          currency: input.currency,
        }, at);
      }
    });
    return status;
  }

  private async readBackPayment(accountId: string, paymentId: string | null): Promise<KillBillPayment[]> {
    if (paymentId) {
      try {
        const payment = await this.killBill.getPayment(paymentId);
        if (payment.accountId !== accountId) {
          throw new ReconcileStop('kill_bill_payment_account_mismatch', {
            component: 'kill_bill', step: 'payment_readback', patch: { kb: 'UNKNOWN' },
            payment_id: paymentId, account_id: accountId,
          });
        }
        return [payment];
      } catch (error) {
        if (error instanceof ReconcileStop) throw error;
        if (error instanceof P09AdapterFailure && (error.kind === 'not_found' || error.kind === 'unknown')) {
          return await this.killBill.listAccountPayments(accountId);
        }
        throw error;
      }
    }
    return await this.killBill.listAccountPayments(accountId);
  }

  private async resolvePayment(
    ref: string, input: DriveInput, account: KillBillAccount, allowAttempt: boolean,
    currentStatus: PaymentStatus,
  ): Promise<PaymentStatus> {
    const txKey = `${ref}:attempt`;
    let payments: KillBillPayment[];
    try {
      payments = await this.killBill.listAccountPayments(account.accountId);
    } catch (error) {
      throw this.adapterStop('kill_bill', error, { step: allowAttempt ? 'payment_readback' : 'lineage_refresh' });
    }
    let matching = lineageFrom(payments, txKey);
    if (matching.length > 0) {
      return this.finalizeLineage(ref, input, account, matching, txKey);
    }
    if (!allowAttempt || currentStatus !== 'NOT_STARTED') {
      return currentStatus;
    }
    // A fresh attempt: persist the correlation key and actor before the native call.
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'kill_bill_transaction_external_key', txKey, at);
      await this.addLink(db, ref, 'kill_bill_created_by', this.config.kill_bill.created_by, at);
      await this.recordStep(db, ref, 'payment_attempting', {
        transaction_external_key: txKey,
        amount_minor: input.amount_minor,
        currency: input.currency,
        created_by: this.config.kill_bill.created_by,
        scenario: input.attempt_scenario ?? 'normal',
      }, at);
    });
    let targetPaymentId: string | null = null;
    try {
      const triggered = await this.killBill.triggerPayment(
        account.accountId,
        {
          transactionType: 'PURCHASE',
          amount: toDecimal(input.amount_minor),
          currency: input.currency,
          transactionExternalKey: txKey,
        },
        this.pluginProperties(input.attempt_scenario ?? 'normal'),
        this.config.kill_bill.created_by,
      );
      targetPaymentId = triggered.paymentId;
    } catch (error) {
      if (!(error instanceof P09AdapterFailure)) throw error;
      // API timeout/unknown or error: reconcile the known lineage before deciding anything;
      // never blindly issue a second charge.
      let after: KillBillPayment[];
      try {
        after = await this.killBill.listAccountPayments(account.accountId);
      } catch (readError) {
        throw this.adapterStop('kill_bill', readError, {
          step: 'payment_readback', patch: { kb: 'UNKNOWN' }, reason: 'kill_bill_payment_unknown',
        });
      }
      const recovered = lineageFrom(after, txKey);
      if (recovered.length > 0) {
        return this.finalizeLineage(ref, input, account, recovered, txKey);
      }
      const ambiguous = error.kind === 'unknown';
      throw new ReconcileStop(
        ambiguous ? 'kill_bill_payment_unknown' : `kill_bill_${error.kind}`,
        {
          component: 'kill_bill', step: 'payment_attempt', failure: error.kind,
          ...(ambiguous ? { patch: { kb: 'UNKNOWN' as PaymentStatus } } : {}),
        },
      );
    }
    let readBack: KillBillPayment[];
    try {
      readBack = await this.readBackPayment(account.accountId, targetPaymentId);
    } catch (error) {
      if (error instanceof ReconcileStop) throw error;
      throw this.adapterStop('kill_bill', error, {
        step: 'payment_readback', patch: { kb: 'UNKNOWN' }, reason: 'kill_bill_readback_unavailable',
      });
    }
    matching = lineageFrom(readBack, txKey);
    if (matching.length === 0) {
      let fallback: KillBillPayment[];
      try {
        fallback = await this.killBill.listAccountPayments(account.accountId);
      } catch (error) {
        throw this.adapterStop('kill_bill', error, {
          step: 'payment_readback', patch: { kb: 'UNKNOWN' }, reason: 'kill_bill_readback_unavailable',
        });
      }
      matching = lineageFrom(fallback, txKey);
    }
    if (matching.length === 0) {
      throw new ReconcileStop('kill_bill_payment_not_found', {
        component: 'kill_bill', step: 'payment_readback',
        patch: { kb: 'UNKNOWN' }, payment_id: targetPaymentId,
      });
    }
    return this.finalizeLineage(ref, input, account, matching, txKey);
  }

  private assertFormanceTransaction(
    tx: FormanceTransaction,
    expected: {
      reference: string; source: string; destination: string; amount: number;
      label: 'charge' | 'settlement'; metadata: Record<string, string>;
    },
  ): void {
    const fail = (field: string, detail: Record<string, unknown> = {}) => new ReconcileStop(
      `formance_${expected.label}_mismatch`, {
        component: 'formance', step: `formance_${expected.label}_readback`,
        patch: { formance: 'NEEDS_RECONCILIATION' }, field,
        transaction_id: String(tx.id), ...detail,
      });
    if (tx.reference !== expected.reference) {
      throw fail('reference', { expected: expected.reference, actual: tx.reference });
    }
    if (tx.reverted) throw fail('reverted', { actual: true });
    if (tx.postings.length !== 1) throw fail('postings', { count: tx.postings.length });
    const posting = tx.postings[0]!;
    if (posting.source !== expected.source) {
      throw fail('source', { expected: expected.source, actual: posting.source });
    }
    if (posting.destination !== expected.destination) {
      throw fail('destination', { expected: expected.destination, actual: posting.destination });
    }
    if (posting.asset !== ASSET) throw fail('asset', { expected: ASSET, actual: posting.asset });
    if (posting.amount !== expected.amount) {
      throw fail('amount', { expected: expected.amount, actual: posting.amount });
    }
    for (const [key, value] of Object.entries(expected.metadata)) {
      if (tx.metadata[key] !== value) {
        throw fail(`metadata_${key}`, { expected: value, actual: tx.metadata[key] ?? null });
      }
    }
  }

  private async recordFormanceCharge(
    ref: string, tx: FormanceTransaction,
    mode: 'posted' | 'recovered' | null, idempotencyHit = false,
  ): Promise<void> {
    const id = String(tx.id);
    await this.tx(async (db) => {
      const existing = await this.latestLink(db, ref, 'formance_charge_txid');
      if (existing && existing !== id) {
        throw new ReconcileStop('formance_charge_duplicate', {
          component: 'formance', step: 'formance_charge_readback',
          patch: { formance: 'NEEDS_RECONCILIATION' },
          recorded_transaction_id: existing, observed_transaction_id: id,
        });
      }
      const at = this.now();
      await this.addLink(db, ref, 'formance_charge_txid', id, at);
      const row = await this.paymentRow(db, ref, true);
      if (row && row.formance_settlement_status === 'NONE') {
        await this.updatePayment(db, ref, { formance_settlement_status: 'PENDING_SETTLEMENT' }, at);
      }
      if (mode && !existing) {
        await this.recordStep(db, ref,
          mode === 'posted' ? 'formance_charge_posted' : 'formance_charge_recovered', {
            transaction_id: id, reference: tx.reference,
            postings: tx.postings, asset: ASSET,
            amount_minor: tx.postings[0]?.amount ?? null,
            idempotency_hit: idempotencyHit,
          }, at);
      }
    });
  }

  private async postFormanceCharge(
    ref: string, input: DriveInput,
    ids: { accountId: string; killBillPaymentId: string; killBillTransactionId: string; txKey: string },
  ): Promise<FormanceTransaction> {
    const reference = `${ref}:charge`;
    const idempotencyKey = `${ref}:charge`;
    const source = `external:${input.org_id}`;
    const destination = 'processor:clearing';
    const metadata: Record<string, string> = {
      business_payment_ref: ref,
      org_id: input.org_id,
      kill_bill_account_id: ids.accountId,
      kill_bill_invoice_id: input.kill_bill_invoice_id,
      kill_bill_payment_id: ids.killBillPaymentId,
      kill_bill_transaction_id: ids.killBillTransactionId,
      kill_bill_transaction_external_key: ids.txKey,
      kind: 'charge',
    };
    const expected = {
      reference, source, destination, amount: input.amount_minor, label: 'charge' as const, metadata,
    };
    const existingId = await this.linkValue(ref, 'formance_charge_txid');
    if (existingId) {
      let tx: FormanceTransaction;
      try {
        tx = await this.formance.getTransaction(existingId);
      } catch (error) {
        throw this.adapterStop('formance', error, {
          step: 'formance_charge_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
        });
      }
      this.assertFormanceTransaction(tx, expected);
      await this.recordFormanceCharge(ref, tx, null);
      return tx;
    }
    const existingIntent = await this.linkValue(ref, 'formance_charge_request');
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'formance_ledger', this.config.formance.ledger, at);
      await this.addLink(db, ref, 'formance_charge_request', idempotencyKey, at);
      if (!existingIntent) {
        await this.recordStep(db, ref, 'formance_charge_intent', {
          ledger: this.config.formance.ledger, reference, idempotency_key: idempotencyKey,
          source, destination, amount_minor: input.amount_minor, asset: ASSET,
        }, at);
      }
    });
    let found: FormanceTransaction[];
    try {
      found = await this.formance.listTransactionsByReference(reference);
    } catch (error) {
      throw this.adapterStop('formance', error, {
        step: 'formance_charge_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
      });
    }
    if (found.length > 1) {
      throw new ReconcileStop('formance_charge_duplicate', {
        component: 'formance', step: 'formance_charge_readback',
        patch: { formance: 'NEEDS_RECONCILIATION' }, count: found.length,
      });
    }
    if (found.length === 1) {
      const tx = found[0]!;
      this.assertFormanceTransaction(tx, expected);
      await this.recordFormanceCharge(ref, tx, 'recovered');
      return tx;
    }
    // external:<org_id> is an outside-world source account: Ledger v2.4.12 requires
    // `force: true` to let it go negative (settlements keep balance checks enabled).
    const body: FormancePostTransactionBody = {
      postings: [{ source, destination, amount: input.amount_minor, asset: ASSET }],
      reference, metadata, force: true,
    };
    let tx: FormanceTransaction | null = null;
    let idempotencyHit = false;
    try {
      const response = await this.formance.createTransaction({ idempotencyKey, body });
      tx = response.transaction;
      idempotencyHit = response.idempotencyHit;
    } catch (error) {
      if (!(error instanceof P09AdapterFailure)) throw error;
      // Lost/ambiguous reply: read Ledger v2 back by the exact reference BEFORE any retry.
      let after: FormanceTransaction[];
      try {
        after = await this.formance.listTransactionsByReference(reference);
      } catch (readError) {
        throw this.adapterStop('formance', readError, {
          step: 'formance_charge_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
        });
      }
      if (after.length > 1) {
        throw new ReconcileStop('formance_charge_duplicate', {
          component: 'formance', step: 'formance_charge_readback',
          patch: { formance: 'NEEDS_RECONCILIATION' }, count: after.length,
        });
      }
      if (after.length === 1) {
        const foundTx = after[0]!;
        this.assertFormanceTransaction(foundTx, expected);
        await this.recordFormanceCharge(ref, foundTx, 'recovered');
        return foundTx;
      }
      if (error.kind !== 'unknown') {
        throw new ReconcileStop(`formance_charge_${error.kind}`, {
          component: 'formance', step: 'formance_charge',
          patch: { formance: 'NEEDS_RECONCILIATION' }, failure: error.kind,
        });
      }
      // Readback confirmed the transaction is absent. Reuse the same key and exact same body once.
      try {
        const response = await this.formance.createTransaction({ idempotencyKey, body });
        tx = response.transaction;
        idempotencyHit = response.idempotencyHit;
      } catch (retryError) {
        if (!(retryError instanceof P09AdapterFailure)) throw retryError;
        let again: FormanceTransaction[];
        try {
          again = await this.formance.listTransactionsByReference(reference);
        } catch (readError) {
          throw this.adapterStop('formance', readError, {
            step: 'formance_charge_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
          });
        }
        if (again.length === 1) {
          const foundTx = again[0]!;
          this.assertFormanceTransaction(foundTx, expected);
          await this.recordFormanceCharge(ref, foundTx, 'recovered');
          return foundTx;
        }
        if (again.length > 1) {
          throw new ReconcileStop('formance_charge_duplicate', {
            component: 'formance', step: 'formance_charge_readback',
            patch: { formance: 'NEEDS_RECONCILIATION' }, count: again.length,
          });
        }
        throw new ReconcileStop(`formance_charge_${retryError.kind}`, {
          component: 'formance', step: 'formance_charge',
          patch: { formance: 'NEEDS_RECONCILIATION' }, failure: retryError.kind,
        });
      }
    }
    if (!tx) throw new Error('unreachable');
    this.assertFormanceTransaction(tx, expected);
    await this.recordFormanceCharge(ref, tx, 'posted', idempotencyHit);
    return tx;
  }

  private verifyPaymentEntry(
    doc: Record<string, unknown>, ref: string, input: DriveInput, salesInvoiceName: string, name: string,
  ): void {
    const fail = (field: string, detail: Record<string, unknown> = {}) => new ReconcileStop(
      'erpnext_payment_entry_mismatch', {
        component: 'erpnext', step: 'payment_entry_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name, field, ...detail,
      });
    if (doc.name !== name) throw fail('name');
    if (Number(doc.docstatus) !== 1) throw fail('docstatus', { actual: doc.docstatus ?? null });
    if (doc.reference_no !== ref) throw fail('reference_no', { actual: doc.reference_no ?? null });
    if (doc.payment_type !== 'Receive') throw fail('payment_type', { actual: doc.payment_type ?? null });
    if (doc.company !== this.config.erpnext.company) throw fail('company', { actual: doc.company ?? null });
    if (doc.party_type !== 'Customer') throw fail('party_type', { actual: doc.party_type ?? null });
    if (doc.party !== this.config.erpnext.customer) throw fail('party', { actual: doc.party ?? null });
    if (doc.paid_from !== this.config.erpnext.accounts.receivable) {
      throw fail('paid_from', { actual: doc.paid_from ?? null });
    }
    if (doc.paid_to !== this.config.erpnext.accounts.clearing) {
      throw fail('paid_to', { actual: doc.paid_to ?? null });
    }
    if (toCents(doc.paid_amount) !== input.amount_minor) {
      throw fail('paid_amount', { actual_minor: toCents(doc.paid_amount), expected_minor: input.amount_minor });
    }
    if (toCents(doc.received_amount) !== input.amount_minor) {
      throw fail('received_amount', { actual_minor: toCents(doc.received_amount), expected_minor: input.amount_minor });
    }
    const references = doc.references;
    if (!Array.isArray(references) || references.length !== 1) {
      throw fail('references', { count: Array.isArray(references) ? references.length : null });
    }
    const reference = references[0] as Record<string, unknown> | undefined;
    if (!isRecord(reference)) throw fail('references');
    if (reference.reference_doctype !== 'Sales Invoice') {
      throw fail('reference_doctype', { actual: reference.reference_doctype ?? null });
    }
    if (reference.reference_name !== salesInvoiceName) {
      throw fail('reference_name', { actual: reference.reference_name ?? null });
    }
    if (toCents(reference.allocated_amount) !== input.amount_minor) {
      throw fail('allocated_amount', {
        actual_minor: toCents(reference.allocated_amount), expected_minor: input.amount_minor,
      });
    }
  }

  private async postPaymentEntry(
    ref: string, input: DriveInput, salesInvoiceName: string,
    ids: { killBillPaymentId: string; killBillTransactionId: string; chargeTransactionId: string },
  ): Promise<string> {
    const linkedName = await this.linkValue(ref, 'erp_payment_entry');
    let name = linkedName ?? '';
    let doc: Record<string, unknown> | null = null;
    let insertedNow = false;
    if (linkedName) {
      try {
        doc = await this.erp.getDoc('Payment Entry', linkedName);
      } catch (error) {
        throw this.adapterStop('erpnext', error, {
          step: 'payment_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
        });
      }
      if (!doc) {
        throw new ReconcileStop('erpnext_payment_entry_missing', {
          component: 'erpnext', step: 'payment_entry_readback',
          patch: { erp: 'NEEDS_RECONCILIATION' }, name: linkedName,
        });
      }
    } else {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await this.erp.findDocs('Payment Entry', [['reference_no', '=', ref]], ['name']);
      } catch (error) {
        throw this.adapterStop('erpnext', error, {
          step: 'payment_entry_lookup', patch: { erp: 'NEEDS_RECONCILIATION' },
        });
      }
      if (rows.length > 1) {
        throw new ReconcileStop('erpnext_payment_entry_duplicate', {
          component: 'erpnext', step: 'payment_entry_lookup',
          patch: { erp: 'NEEDS_RECONCILIATION' }, count: rows.length,
        });
      }
      if (rows.length === 1) {
        const foundName = rows[0]?.name;
        if (typeof foundName !== 'string' || foundName.length === 0 || foundName.length > 140) {
          throw new ReconcileStop('erpnext_payment_entry_invalid', {
            component: 'erpnext', step: 'payment_entry_lookup',
            patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        name = foundName;
        try {
          doc = await this.erp.getDoc('Payment Entry', name);
        } catch (error) {
          throw this.adapterStop('erpnext', error, {
            step: 'payment_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        if (!doc) {
          throw new ReconcileStop('erpnext_payment_entry_missing', {
            component: 'erpnext', step: 'payment_entry_readback',
            patch: { erp: 'NEEDS_RECONCILIATION' }, name,
          });
        }
        await this.tx(async (db) => {
          const at = this.now();
          await this.addLink(db, ref, 'erp_payment_entry', name, at);
          await this.recordStep(db, ref, 'erp_payment_entry_recovered', {
            name, source: 'readback_by_external_reference',
          }, at);
        });
      } else {
        let invoice: Record<string, unknown> | null;
        try {
          invoice = await this.erp.getDoc('Sales Invoice', salesInvoiceName);
        } catch (error) {
          throw this.adapterStop('erpnext', error, {
            step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        if (!invoice) {
          throw new ReconcileStop('erpnext_sales_invoice_missing', {
            component: 'erpnext', step: 'payment_entry_precheck',
            patch: { erp: 'NEEDS_RECONCILIATION' }, name: salesInvoiceName,
          });
        }
        if (toCents(invoice.outstanding_amount) !== input.amount_minor) {
          throw new ReconcileStop('erpnext_sales_invoice_not_open', {
            component: 'erpnext', step: 'payment_entry_precheck',
            patch: { erp: 'NEEDS_RECONCILIATION' }, name: salesInvoiceName,
            outstanding_minor: toCents(invoice.outstanding_amount), expected_minor: input.amount_minor,
          });
        }
        const at = this.now();
        const postingDate = at.slice(0, 10);
        const amount = toDecimal(input.amount_minor);
        const paymentDoc: Record<string, unknown> = {
          doctype: 'Payment Entry',
          payment_type: 'Receive',
          company: this.config.erpnext.company,
          cost_center: this.config.erpnext.cost_center,
          posting_date: postingDate,
          party_type: 'Customer',
          party: this.config.erpnext.customer,
          paid_from: this.config.erpnext.accounts.receivable,
          paid_to: this.config.erpnext.accounts.clearing,
          paid_amount: amount,
          received_amount: amount,
          source_exchange_rate: 1,
          target_exchange_rate: 1,
          reference_no: ref,
          reference_date: postingDate,
          title: `Copperline charge ${ref}`,
          remarks: `business_payment_ref=${ref}; org_id=${input.org_id}; `
            + `kill_bill_invoice_id=${input.kill_bill_invoice_id}; kill_bill_payment_id=${ids.killBillPaymentId}; `
            + `kill_bill_transaction_id=${ids.killBillTransactionId}; formance_charge_transaction_id=${ids.chargeTransactionId}; `
            + `erp_sales_invoice=${salesInvoiceName}`,
          references: [{
            reference_doctype: 'Sales Invoice',
            reference_name: salesInvoiceName,
            total_amount: amount,
            outstanding_amount: amount,
            allocated_amount: amount,
          }],
        };
        let inserted: Record<string, unknown> | null = null;
        try {
          inserted = await this.erp.insertDoc(paymentDoc);
        } catch (error) {
          if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
            let foundRows: Array<Record<string, unknown>>;
            try {
              foundRows = await this.erp.findDocs('Payment Entry', [['reference_no', '=', ref]], ['name']);
            } catch (readError) {
              throw this.adapterStop('erpnext', readError, {
                step: 'payment_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
                reason: 'erpnext_payment_entry_unknown',
              });
            }
            if (foundRows.length === 0) {
              throw new ReconcileStop('erpnext_payment_entry_unknown', {
                component: 'erpnext', step: 'payment_entry_insert',
                patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            if (foundRows.length > 1) {
              throw new ReconcileStop('erpnext_payment_entry_duplicate', {
                component: 'erpnext', step: 'payment_entry_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' }, count: foundRows.length,
              });
            }
            const foundName = foundRows[0]?.name;
            if (typeof foundName !== 'string' || foundName.length === 0 || foundName.length > 140) {
              throw new ReconcileStop('erpnext_payment_entry_invalid', {
                component: 'erpnext', step: 'payment_entry_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            name = foundName;
            try {
              doc = await this.erp.getDoc('Payment Entry', name);
            } catch (readError) {
              throw this.adapterStop('erpnext', readError, {
                step: 'payment_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            if (!doc) {
              throw new ReconcileStop('erpnext_payment_entry_missing', {
                component: 'erpnext', step: 'payment_entry_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' }, name,
              });
            }
            await this.tx(async (db) => {
              const t = this.now();
              await this.addLink(db, ref, 'erp_payment_entry', name, t);
              await this.recordStep(db, ref, 'erp_payment_entry_recovered', {
                name, source: 'readback_by_external_reference',
              }, t);
            });
          } else {
            throw this.adapterStop('erpnext', error, {
              step: 'payment_entry_insert', patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
        }
        if (inserted) {
          const insertedName = inserted.name;
          if (typeof insertedName !== 'string' || insertedName.length === 0 || insertedName.length > 140) {
            throw new ReconcileStop('erpnext_payment_entry_invalid', {
              component: 'erpnext', step: 'payment_entry_insert',
              patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
          name = insertedName;
          doc = inserted;
          insertedNow = true;
          await this.tx(async (db) => {
            const t = this.now();
            await this.addLink(db, ref, 'erp_payment_entry', name, t);
            await this.recordStep(db, ref, 'erp_payment_entry_inserted', { name }, t);
          });
        }
      }
    }
    if (!doc) {
      throw new ReconcileStop('erpnext_payment_entry_missing', {
        component: 'erpnext', step: 'payment_entry_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name,
      });
    }
    let submittedNow = false;
    if (Number(doc.docstatus) === 0) {
      try {
        const submitted = await this.erp.submitDoc(doc);
        doc = submitted;
        submittedNow = true;
      } catch (error) {
        if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
          let fresh: Record<string, unknown> | null;
          try {
            fresh = await this.erp.getDoc('Payment Entry', name);
          } catch (readError) {
            throw this.adapterStop('erpnext', readError, {
              step: 'payment_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
          if (!fresh) {
            throw new ReconcileStop('erpnext_payment_entry_missing', {
              component: 'erpnext', step: 'payment_entry_readback',
              patch: { erp: 'NEEDS_RECONCILIATION' }, name,
            });
          }
          if (Number(fresh.docstatus) === 1) {
            doc = fresh;
            submittedNow = true;
          } else {
            throw new ReconcileStop('erpnext_payment_entry_submit_unknown', {
              component: 'erpnext', step: 'payment_entry_submit',
              patch: { erp: 'NEEDS_RECONCILIATION' }, name,
            });
          }
        } else {
          throw this.adapterStop('erpnext', error, {
            step: 'payment_entry_submit', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
      }
    }
    let fresh: Record<string, unknown> | null;
    try {
      fresh = await this.erp.getDoc('Payment Entry', name);
    } catch (error) {
      throw this.adapterStop('erpnext', error, {
        step: 'payment_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
      });
    }
    if (!fresh) {
      throw new ReconcileStop('erpnext_payment_entry_missing', {
        component: 'erpnext', step: 'payment_entry_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name,
      });
    }
    this.verifyPaymentEntry(fresh, ref, input, salesInvoiceName, name);
    await this.verifySalesInvoiceApplied(salesInvoiceName, input);
    const finalName = name;
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'erp_payment_entry', finalName, at);
      if (insertedNow || submittedNow) {
        await this.recordStep(db, ref, 'erp_payment_entry_posted', {
          name: finalName, docstatus: 1, paid_amount_minor: input.amount_minor,
          paid_to: this.config.erpnext.accounts.clearing,
          erp_sales_invoice: salesInvoiceName,
        }, at);
      }
    });
    return name;
  }

  // The one Receive Payment Entry must apply the full amount to the one mirrored Sales Invoice.
  private async verifySalesInvoiceApplied(salesInvoiceName: string, input: DriveInput): Promise<void> {
    let invoice: Record<string, unknown> | null;
    try {
      invoice = await this.erp.getDoc('Sales Invoice', salesInvoiceName);
    } catch (error) {
      throw this.adapterStop('erpnext', error, {
        step: 'sales_invoice_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
      });
    }
    const fail = (field: string, detail: Record<string, unknown> = {}) => new ReconcileStop(
      'erpnext_sales_invoice_not_applied', {
        component: 'erpnext', step: 'sales_invoice_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name: salesInvoiceName, field, ...detail,
      });
    if (!invoice) throw fail('missing');
    if (toCents(invoice.outstanding_amount) !== 0) {
      throw fail('outstanding_amount', { actual_minor: toCents(invoice.outstanding_amount) });
    }
    // ERPNext v16.64.0 leaves Sales Invoice.paid_amount at 0 for non-POS invoices.
    // The applied Payment Entry clears outstanding_amount and sets status to Paid.
    if (Number(invoice.docstatus) !== 1) {
      throw fail('docstatus', { actual: invoice.docstatus ?? null });
    }
    if (invoice.status !== 'Paid') {
      throw fail('status', { actual: invoice.status ?? null });
    }
  }

  private async scheduleSettlement(ref: string, input: DriveInput): Promise<void> {
    await this.tx(async (db) => {
      const at = this.now();
      const inserted = await db.query(`
        INSERT INTO p09_settlement_jobs(lab_id, business_payment_ref, settle_at, status, created_at, updated_at)
        VALUES ($1,$2,$3::timestamptz,'scheduled',$4::timestamptz,$4::timestamptz)
        ON CONFLICT (lab_id, business_payment_ref) DO NOTHING`,
      [this.config.lab_id, ref, input.settle_at, at]);
      if ((inserted.rowCount ?? 0) > 0) {
        await this.recordStep(db, ref, 'settlement_scheduled', {
          settle_at: input.settle_at, amount_minor: input.amount_minor, currency: input.currency,
        }, at);
      }
      await this.updatePayment(db, ref, {
        kill_bill_payment_status: 'SUCCESS',
        formance_settlement_status: 'PENDING_SETTLEMENT',
        erpnext_mirror_status: 'OPEN',
        workflow_status: 'succeeded',
      }, at);
    });
  }

  private async recordFormanceSettlement(
    ref: string, tx: FormanceTransaction,
    mode: 'posted' | 'recovered' | null, idempotencyHit = false,
  ): Promise<void> {
    const id = String(tx.id);
    await this.tx(async (db) => {
      const existing = await this.latestLink(db, ref, 'formance_settlement_txid');
      if (existing && existing !== id) {
        throw new ReconcileStop('formance_settlement_duplicate', {
          component: 'formance', step: 'formance_settlement_readback',
          patch: { formance: 'NEEDS_RECONCILIATION' },
          recorded_transaction_id: existing, observed_transaction_id: id,
        });
      }
      const at = this.now();
      await this.addLink(db, ref, 'formance_settlement_txid', id, at);
      const row = await this.paymentRow(db, ref, true);
      if (row && row.formance_settlement_status !== 'SETTLED') {
        await this.updatePayment(db, ref, { formance_settlement_status: 'SETTLED' }, at);
      }
      if (mode && !existing) {
        await this.recordStep(db, ref,
          mode === 'posted' ? 'formance_settlement_posted' : 'formance_settlement_recovered', {
            transaction_id: id, reference: tx.reference,
            postings: tx.postings, asset: ASSET,
            amount_minor: tx.postings[0]?.amount ?? null,
            idempotency_hit: idempotencyHit,
          }, at);
      }
    });
  }

  private async postFormanceSettlement(
    ref: string, row: PaymentRow,
    ids: {
      accountId: string; paymentId: string; transactionId: string; txKey: string; chargeTxId: string;
    },
  ): Promise<FormanceTransaction> {
    const amountMinor = Number(row.amount_minor);
    const reference = `${ref}:settlement`;
    const idempotencyKey = `${ref}:settlement`;
    const source = 'processor:clearing';
    const destination = 'copperline:bank';
    const metadata: Record<string, string> = {
      business_payment_ref: ref,
      org_id: row.org_id,
      kill_bill_account_id: ids.accountId,
      kill_bill_invoice_id: row.kill_bill_invoice_id,
      kill_bill_payment_id: ids.paymentId,
      kill_bill_transaction_id: ids.transactionId,
      kill_bill_transaction_external_key: ids.txKey,
      formance_charge_transaction_id: ids.chargeTxId,
      kind: 'settlement',
    };
    const expected = {
      reference, source, destination, amount: amountMinor, label: 'settlement' as const, metadata,
    };
    const existingId = await this.linkValue(ref, 'formance_settlement_txid');
    if (existingId) {
      let tx: FormanceTransaction;
      try {
        tx = await this.formance.getTransaction(existingId);
      } catch (error) {
        throw this.adapterStop('formance', error, {
          step: 'formance_settlement_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
        });
      }
      this.assertFormanceTransaction(tx, expected);
      await this.recordFormanceSettlement(ref, tx, null);
      return tx;
    }
    const existingIntent = await this.linkValue(ref, 'formance_settlement_request');
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'formance_ledger', this.config.formance.ledger, at);
      await this.addLink(db, ref, 'formance_settlement_request', idempotencyKey, at);
      if (!existingIntent) {
        await this.recordStep(db, ref, 'formance_settlement_intent', {
          ledger: this.config.formance.ledger, reference, idempotency_key: idempotencyKey,
          source, destination, amount_minor: amountMinor, asset: ASSET,
        }, at);
      }
    });
    let found: FormanceTransaction[];
    try {
      found = await this.formance.listTransactionsByReference(reference);
    } catch (error) {
      throw this.adapterStop('formance', error, {
        step: 'formance_settlement_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
      });
    }
    if (found.length > 1) {
      throw new ReconcileStop('formance_settlement_duplicate', {
        component: 'formance', step: 'formance_settlement_readback',
        patch: { formance: 'NEEDS_RECONCILIATION' }, count: found.length,
      });
    }
    if (found.length === 1) {
      const tx = found[0]!;
      this.assertFormanceTransaction(tx, expected);
      await this.recordFormanceSettlement(ref, tx, 'recovered');
      return tx;
    }
    const body: FormancePostTransactionBody = {
      postings: [{ source, destination, amount: amountMinor, asset: ASSET }],
      reference, metadata,
    };
    let tx: FormanceTransaction | null = null;
    let idempotencyHit = false;
    try {
      const response = await this.formance.createTransaction({ idempotencyKey, body });
      tx = response.transaction;
      idempotencyHit = response.idempotencyHit;
    } catch (error) {
      if (!(error instanceof P09AdapterFailure)) throw error;
      let after: FormanceTransaction[];
      try {
        after = await this.formance.listTransactionsByReference(reference);
      } catch (readError) {
        throw this.adapterStop('formance', readError, {
          step: 'formance_settlement_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
        });
      }
      if (after.length > 1) {
        throw new ReconcileStop('formance_settlement_duplicate', {
          component: 'formance', step: 'formance_settlement_readback',
          patch: { formance: 'NEEDS_RECONCILIATION' }, count: after.length,
        });
      }
      if (after.length === 1) {
        const foundTx = after[0]!;
        this.assertFormanceTransaction(foundTx, expected);
        await this.recordFormanceSettlement(ref, foundTx, 'recovered');
        return foundTx;
      }
      if (error.kind !== 'unknown') {
        throw new ReconcileStop(`formance_settlement_${error.kind}`, {
          component: 'formance', step: 'formance_settlement',
          patch: { formance: 'NEEDS_RECONCILIATION' }, failure: error.kind,
        });
      }
      try {
        const response = await this.formance.createTransaction({ idempotencyKey, body });
        tx = response.transaction;
        idempotencyHit = response.idempotencyHit;
      } catch (retryError) {
        if (!(retryError instanceof P09AdapterFailure)) throw retryError;
        let again: FormanceTransaction[];
        try {
          again = await this.formance.listTransactionsByReference(reference);
        } catch (readError) {
          throw this.adapterStop('formance', readError, {
            step: 'formance_settlement_readback', patch: { formance: 'NEEDS_RECONCILIATION' },
          });
        }
        if (again.length === 1) {
          const foundTx = again[0]!;
          this.assertFormanceTransaction(foundTx, expected);
          await this.recordFormanceSettlement(ref, foundTx, 'recovered');
          return foundTx;
        }
        if (again.length > 1) {
          throw new ReconcileStop('formance_settlement_duplicate', {
            component: 'formance', step: 'formance_settlement_readback',
            patch: { formance: 'NEEDS_RECONCILIATION' }, count: again.length,
          });
        }
        throw new ReconcileStop(`formance_settlement_${retryError.kind}`, {
          component: 'formance', step: 'formance_settlement',
          patch: { formance: 'NEEDS_RECONCILIATION' }, failure: retryError.kind,
        });
      }
    }
    if (!tx) throw new Error('unreachable');
    this.assertFormanceTransaction(tx, expected);
    await this.recordFormanceSettlement(ref, tx, 'posted', idempotencyHit);
    return tx;
  }

  private verifyJournalEntry(
    doc: Record<string, unknown>, ref: string, amountMinor: number, name: string,
  ): void {
    const fail = (field: string, detail: Record<string, unknown> = {}) => new ReconcileStop(
      'erpnext_journal_entry_mismatch', {
        component: 'erpnext', step: 'journal_entry_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name, field, ...detail,
      });
    if (doc.name !== name) throw fail('name');
    if (Number(doc.docstatus) !== 1) throw fail('docstatus', { actual: doc.docstatus ?? null });
    if (doc.cheque_no !== ref) throw fail('cheque_no', { actual: doc.cheque_no ?? null });
    if (doc.voucher_type !== 'Journal Entry') throw fail('voucher_type', { actual: doc.voucher_type ?? null });
    if (doc.company !== this.config.erpnext.company) throw fail('company', { actual: doc.company ?? null });
    if (toCents(doc.total_debit) !== amountMinor) {
      throw fail('total_debit', { actual_minor: toCents(doc.total_debit), expected_minor: amountMinor });
    }
    if (toCents(doc.total_credit) !== amountMinor) {
      throw fail('total_credit', { actual_minor: toCents(doc.total_credit), expected_minor: amountMinor });
    }
    const accounts = doc.accounts;
    if (!Array.isArray(accounts) || accounts.length !== 2) {
      throw fail('accounts', { count: Array.isArray(accounts) ? accounts.length : null });
    }
    const rows = accounts.filter(isRecord);
    if (rows.length !== 2) throw fail('accounts');
    const bank = rows.find((entry) => entry.account === this.config.erpnext.accounts.bank);
    const clearing = rows.find((entry) => entry.account === this.config.erpnext.accounts.clearing);
    if (!bank) throw fail('bank_account');
    if (toCents(bank.debit) !== amountMinor || toCents(bank.credit ?? 0) !== 0) {
      throw fail('bank_amount', { debit_minor: toCents(bank.debit), credit_minor: toCents(bank.credit ?? 0) });
    }
    if (!clearing) throw fail('clearing_account');
    if (toCents(clearing.credit) !== amountMinor || toCents(clearing.debit ?? 0) !== 0) {
      throw fail('clearing_amount', {
        debit_minor: toCents(clearing.debit ?? 0), credit_minor: toCents(clearing.credit),
      });
    }
  }

  private async postJournalEntry(
    ref: string, row: PaymentRow,
    ids: {
      paymentId: string; transactionId: string; txKey: string;
      chargeTxId: string; settlementTxId: string;
      salesInvoiceName: string; paymentEntryName: string;
    },
  ): Promise<string> {
    const amountMinor = Number(row.amount_minor);
    const linkedName = await this.linkValue(ref, 'erp_journal_entry');
    let name = linkedName ?? '';
    let doc: Record<string, unknown> | null = null;
    let insertedNow = false;
    if (linkedName) {
      try {
        doc = await this.erp.getDoc('Journal Entry', linkedName);
      } catch (error) {
        throw this.adapterStop('erpnext', error, {
          step: 'journal_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
        });
      }
      if (!doc) {
        throw new ReconcileStop('erpnext_journal_entry_missing', {
          component: 'erpnext', step: 'journal_entry_readback',
          patch: { erp: 'NEEDS_RECONCILIATION' }, name: linkedName,
        });
      }
    } else {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await this.erp.findDocs('Journal Entry', [['cheque_no', '=', ref]], ['name']);
      } catch (error) {
        throw this.adapterStop('erpnext', error, {
          step: 'journal_entry_lookup', patch: { erp: 'NEEDS_RECONCILIATION' },
        });
      }
      if (rows.length > 1) {
        throw new ReconcileStop('erpnext_journal_entry_duplicate', {
          component: 'erpnext', step: 'journal_entry_lookup',
          patch: { erp: 'NEEDS_RECONCILIATION' }, count: rows.length,
        });
      }
      if (rows.length === 1) {
        const foundName = rows[0]?.name;
        if (typeof foundName !== 'string' || foundName.length === 0 || foundName.length > 140) {
          throw new ReconcileStop('erpnext_journal_entry_invalid', {
            component: 'erpnext', step: 'journal_entry_lookup',
            patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        name = foundName;
        try {
          doc = await this.erp.getDoc('Journal Entry', name);
        } catch (error) {
          throw this.adapterStop('erpnext', error, {
            step: 'journal_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
        if (!doc) {
          throw new ReconcileStop('erpnext_journal_entry_missing', {
            component: 'erpnext', step: 'journal_entry_readback',
            patch: { erp: 'NEEDS_RECONCILIATION' }, name,
          });
        }
        await this.tx(async (db) => {
          const at = this.now();
          await this.addLink(db, ref, 'erp_journal_entry', name, at);
          await this.recordStep(db, ref, 'erp_journal_entry_recovered', {
            name, source: 'readback_by_external_reference',
          }, at);
        });
      } else {
        const at = this.now();
        const postingDate = at.slice(0, 10);
        const amount = toDecimal(amountMinor);
        const entryDoc: Record<string, unknown> = {
          doctype: 'Journal Entry',
          voucher_type: 'Journal Entry',
          company: this.config.erpnext.company,
          posting_date: postingDate,
          cheque_no: ref,
          cheque_date: postingDate,
          title: `Copperline settlement ${ref}`,
          remark: `Copperline settlement ${ref}: Dr Synthetic Bank, Cr Processor Clearing`,
          user_remark: `business_payment_ref=${ref}; org_id=${row.org_id}; `
            + `kill_bill_payment_id=${ids.paymentId}; kill_bill_transaction_id=${ids.transactionId}; `
            + `kill_bill_transaction_external_key=${ids.txKey}; `
            + `formance_charge_transaction_id=${ids.chargeTxId}; `
            + `formance_settlement_transaction_id=${ids.settlementTxId}; `
            + `erp_sales_invoice=${ids.salesInvoiceName}; erp_payment_entry=${ids.paymentEntryName}`,
          // ERPNext v16.64.0 JournalEntry.validate recomputes debit/credit from
          // debit_in_account_currency * exchange_rate (set_amounts_in_company_currency)
          // before validate_debit_credit_amount. Sending only debit/credit collapses each
          // row to zero ("Row 1: Both Debit and Credit values cannot be zero").
          accounts: [
            {
              account: this.config.erpnext.accounts.bank,
              debit_in_account_currency: amount,
              credit_in_account_currency: 0,
              exchange_rate: 1,
              debit: amount,
              credit: 0,
              cost_center: this.config.erpnext.cost_center,
            },
            {
              account: this.config.erpnext.accounts.clearing,
              debit_in_account_currency: 0,
              credit_in_account_currency: amount,
              exchange_rate: 1,
              debit: 0,
              credit: amount,
              cost_center: this.config.erpnext.cost_center,
            },
          ],
        };
        let inserted: Record<string, unknown> | null = null;
        try {
          inserted = await this.erp.insertDoc(entryDoc);
        } catch (error) {
          if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
            let foundRows: Array<Record<string, unknown>>;
            try {
              foundRows = await this.erp.findDocs('Journal Entry', [['cheque_no', '=', ref]], ['name']);
            } catch (readError) {
              throw this.adapterStop('erpnext', readError, {
                step: 'journal_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
                reason: 'erpnext_journal_entry_unknown',
              });
            }
            if (foundRows.length === 0) {
              throw new ReconcileStop('erpnext_journal_entry_unknown', {
                component: 'erpnext', step: 'journal_entry_insert',
                patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            if (foundRows.length > 1) {
              throw new ReconcileStop('erpnext_journal_entry_duplicate', {
                component: 'erpnext', step: 'journal_entry_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' }, count: foundRows.length,
              });
            }
            const foundName = foundRows[0]?.name;
            if (typeof foundName !== 'string' || foundName.length === 0 || foundName.length > 140) {
              throw new ReconcileStop('erpnext_journal_entry_invalid', {
                component: 'erpnext', step: 'journal_entry_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            name = foundName;
            try {
              doc = await this.erp.getDoc('Journal Entry', name);
            } catch (readError) {
              throw this.adapterStop('erpnext', readError, {
                step: 'journal_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
              });
            }
            if (!doc) {
              throw new ReconcileStop('erpnext_journal_entry_missing', {
                component: 'erpnext', step: 'journal_entry_readback',
                patch: { erp: 'NEEDS_RECONCILIATION' }, name,
              });
            }
            await this.tx(async (db) => {
              const t = this.now();
              await this.addLink(db, ref, 'erp_journal_entry', name, t);
              await this.recordStep(db, ref, 'erp_journal_entry_recovered', {
                name, source: 'readback_by_external_reference',
              }, t);
            });
          } else {
            throw this.adapterStop('erpnext', error, {
              step: 'journal_entry_insert', patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
        }
        if (inserted) {
          const insertedName = inserted.name;
          if (typeof insertedName !== 'string' || insertedName.length === 0 || insertedName.length > 140) {
            throw new ReconcileStop('erpnext_journal_entry_invalid', {
              component: 'erpnext', step: 'journal_entry_insert',
              patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
          name = insertedName;
          doc = inserted;
          insertedNow = true;
          await this.tx(async (db) => {
            const t = this.now();
            await this.addLink(db, ref, 'erp_journal_entry', name, t);
            await this.recordStep(db, ref, 'erp_journal_entry_inserted', { name }, t);
          });
        }
      }
    }
    if (!doc) {
      throw new ReconcileStop('erpnext_journal_entry_missing', {
        component: 'erpnext', step: 'journal_entry_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name,
      });
    }
    let submittedNow = false;
    if (Number(doc.docstatus) === 0) {
      try {
        const submitted = await this.erp.submitDoc(doc);
        doc = submitted;
        submittedNow = true;
      } catch (error) {
        if (error instanceof P09AdapterFailure && error.kind === 'unknown') {
          let fresh: Record<string, unknown> | null;
          try {
            fresh = await this.erp.getDoc('Journal Entry', name);
          } catch (readError) {
            throw this.adapterStop('erpnext', readError, {
              step: 'journal_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
            });
          }
          if (!fresh) {
            throw new ReconcileStop('erpnext_journal_entry_missing', {
              component: 'erpnext', step: 'journal_entry_readback',
              patch: { erp: 'NEEDS_RECONCILIATION' }, name,
            });
          }
          if (Number(fresh.docstatus) === 1) {
            doc = fresh;
            submittedNow = true;
          } else {
            throw new ReconcileStop('erpnext_journal_entry_submit_unknown', {
              component: 'erpnext', step: 'journal_entry_submit',
              patch: { erp: 'NEEDS_RECONCILIATION' }, name,
            });
          }
        } else {
          throw this.adapterStop('erpnext', error, {
            step: 'journal_entry_submit', patch: { erp: 'NEEDS_RECONCILIATION' },
          });
        }
      }
    }
    let fresh: Record<string, unknown> | null;
    try {
      fresh = await this.erp.getDoc('Journal Entry', name);
    } catch (error) {
      throw this.adapterStop('erpnext', error, {
        step: 'journal_entry_readback', patch: { erp: 'NEEDS_RECONCILIATION' },
      });
    }
    if (!fresh) {
      throw new ReconcileStop('erpnext_journal_entry_missing', {
        component: 'erpnext', step: 'journal_entry_readback',
        patch: { erp: 'NEEDS_RECONCILIATION' }, name,
      });
    }
    this.verifyJournalEntry(fresh, ref, amountMinor, name);
    const finalName = name;
    await this.tx(async (db) => {
      const at = this.now();
      await this.addLink(db, ref, 'erp_journal_entry', finalName, at);
      if (insertedNow || submittedNow) {
        await this.recordStep(db, ref, 'erp_journal_entry_posted', {
          name: finalName, docstatus: 1, total_debit_minor: amountMinor,
          debit_account: this.config.erpnext.accounts.bank,
          credit_account: this.config.erpnext.accounts.clearing,
          formance_settlement_transaction_id: ids.settlementTxId,
        }, at);
      }
    });
    return name;
  }

  private async runRecord(
    ref: string, outcome: 'settled' | 'needs_reconciliation',
  ): Promise<SettlementWorkerRun> {
    const view = await this.viewForRef(ref);
    const run: SettlementWorkerRun = {
      business_payment_ref: ref,
      outcome,
      status_line: view.status_line,
      formance_transaction_id: view.ids.formance_settlement_transaction_id,
      erp_journal_entry: view.ids.erp_journal_entry,
    };
    if (!Value.Check(SettlementWorkerRun, run)) throw new Error('invalid_worker_run');
    return run;
  }

  private async settleOne(ref: string, checkedAt: string): Promise<SettlementWorkerRun | null> {
    const state = await this.tx(async (db) => {
      const job = await this.jobRow(db, ref, true);
      const row = await this.paymentRow(db, ref);
      return { job, row };
    });
    if (!state.job || !state.row) return null;
    const { job, row } = state;
    if (job.status === 'paused' || job.status === 'settled') return null;
    if (Date.parse(iso(job.settle_at)) > Date.parse(checkedAt)) return null;
    if (row.needs_reconciliation) return null;
    // A restarted worker may find the job already claimed (settling) and the settlement posting recorded.
    const resumable = row.formance_settlement_status === 'PENDING_SETTLEMENT' ||
      row.formance_settlement_status === 'SETTLED';
    if (row.kill_bill_payment_status !== 'SUCCESS' ||
        !resumable ||
        row.erpnext_mirror_status !== 'OPEN' ||
        row.workflow_status !== 'succeeded') {
      await this.reconcile(ref, new ReconcileStop('settlement_job_state_mismatch', {
        component: 'correlation', step: 'settlement_job',
        job_status: job.status, workflow_status: row.workflow_status,
        formance_settlement_status: row.formance_settlement_status,
      }));
      return this.runRecord(ref, 'needs_reconciliation');
    }
    await this.tx(async (db) => {
      await db.query(`
        UPDATE p09_settlement_jobs SET status='settling', updated_at=$3::timestamptz
        WHERE lab_id=$1 AND business_payment_ref=$2 AND status IN ('scheduled','settling')`,
      [this.config.lab_id, ref, this.now()]);
    });
    try {
      const accountId = await this.requireLink(ref, 'kill_bill_account');
      const paymentId = await this.requireLink(ref, 'kill_bill_payment');
      const transactionId = await this.requireLink(ref, 'kill_bill_transaction');
      const txKey = await this.requireLink(ref, 'kill_bill_transaction_external_key');
      const chargeTxId = await this.requireLink(ref, 'formance_charge_txid');
      let sourcePayment: KillBillPayment;
      try {
        sourcePayment = await this.killBill.getPayment(paymentId);
      } catch (error) {
        throw this.adapterStop('kill_bill', error, { step: 'settlement_source_read' });
      }
      if (sourcePayment.accountId !== accountId) {
        throw new ReconcileStop('kill_bill_source_account_mismatch', {
          component: 'kill_bill', step: 'settlement_source_read',
          expected_account_id: accountId, actual_account_id: sourcePayment.accountId,
        });
      }
      const sourceTx = sourcePayment.transactions.find((tx) => tx.transactionId === transactionId)
        ?? sourcePayment.transactions.find((tx) => tx.transactionExternalKey === txKey);
      if (!sourceTx) {
        throw new ReconcileStop('kill_bill_source_transaction_missing', {
          component: 'kill_bill', step: 'settlement_source_read',
          kill_bill_payment_id: paymentId, kill_bill_transaction_id: transactionId,
        });
      }
      if (sourceTx.status !== 'SUCCESS') {
        throw new ReconcileStop('kill_bill_source_not_success', {
          component: 'kill_bill', step: 'settlement_source_read', status: sourceTx.status,
        });
      }
      if (sourceTx.currency !== row.currency || toCents(sourceTx.amount) !== Number(row.amount_minor)) {
        throw new ReconcileStop('kill_bill_source_amount_mismatch', {
          component: 'kill_bill', step: 'settlement_source_read',
          expected_minor: Number(row.amount_minor), actual_minor: toCents(sourceTx.amount),
        });
      }
      const settlementTx = await this.postFormanceSettlement(ref, row, {
        accountId, paymentId, transactionId, txKey, chargeTxId,
      });
      const salesInvoiceName = await this.requireLink(ref, 'erp_sales_invoice');
      const paymentEntryName = await this.requireLink(ref, 'erp_payment_entry');
      const jeName = await this.postJournalEntry(ref, row, {
        paymentId, transactionId, txKey, chargeTxId,
        settlementTxId: String(settlementTx.id),
        salesInvoiceName, paymentEntryName,
      });
      await this.tx(async (db) => {
        const at = this.now();
        const currentJob = await this.jobRow(db, ref, true);
        if (!currentJob) throw new Error('job_missing');
        await this.updatePayment(db, ref, {
          formance_settlement_status: 'SETTLED',
          erpnext_mirror_status: 'RECONCILED',
          workflow_status: 'settled',
        }, at);
        if (currentJob.status !== 'settled') {
          await db.query(`
            UPDATE p09_settlement_jobs
            SET status='settled', settled_at=$3::timestamptz, updated_at=$3::timestamptz, paused_reason=NULL
            WHERE lab_id=$1 AND business_payment_ref=$2`,
          [this.config.lab_id, ref, at]);
        }
        await this.recordStep(db, ref, 'settlement_completed', {
          formance_settlement_transaction_id: String(settlementTx.id),
          erp_journal_entry: jeName,
          settled_at: at,
        }, at);
      });
      return this.runRecord(ref, 'settled');
    } catch (error) {
      if (error instanceof ReconcileStop) {
        await this.reconcile(ref, error);
        return this.runRecord(ref, 'needs_reconciliation');
      }
      if (error instanceof P09AdapterFailure) {
        await this.reconcile(ref, this.adapterStop('kill_bill', error));
        return this.runRecord(ref, 'needs_reconciliation');
      }
      throw error;
    }
  }

  private async processDueSettlement(ref: string, checkedAt: string): Promise<SettlementWorkerRun | null> {
    const lockDb = await this.pool.connect();
    try {
      const lockKey = `${this.config.lab_id}:${ref}`;
      const { rows: [lock] } = await lockDb.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 7130042009)) AS locked',
        [lockKey],
      );
      if (!lock?.locked) return null;
      try {
        return await this.settleOne(ref, checkedAt);
      } finally {
        await lockDb.query(
          'SELECT pg_advisory_unlock(hashtextextended($1, 7130042009))',
          [lockKey],
        ).catch(() => undefined);
      }
    } finally {
      lockDb.release();
    }
  }

  // One bounded pass over due settlement jobs in the bound lab. Not a daemon.
  async settleDue(options: { limit?: number } = {}): Promise<SettlementWorkerResult> {
    const checkedAt = this.now();
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const { rows } = await this.pool.query<{ business_payment_ref: string }>(`
      SELECT business_payment_ref FROM p09_settlement_jobs
      WHERE lab_id=$1 AND status IN ('scheduled','settling') AND settle_at <= $2::timestamptz
      ORDER BY settle_at, business_payment_ref LIMIT $3`,
    [this.config.lab_id, checkedAt, limit]);
    const due = rows.length;
    const runs: SettlementWorkerRun[] = [];
    for (const row of rows) {
      const run = await this.processDueSettlement(row.business_payment_ref, checkedAt);
      if (run) runs.push(run);
    }
    const result: SettlementWorkerResultType = {
      v: '1.0', lab_id: this.config.lab_id, checked_at: checkedAt,
      due, processed: runs.length, runs,
    };
    if (!Value.Check(SettlementWorkerResult, result)) throw new Error('invalid_worker_result');
    return result;
  }
}

// Callable by function or by test: one bounded pass over due settlement jobs in the bound lab.
export async function runSettlementWorker(
  bridge: PaymentBridge, options: { limit?: number } = {},
): Promise<SettlementWorkerResultType> {
  return bridge.settleDue(options);
}
