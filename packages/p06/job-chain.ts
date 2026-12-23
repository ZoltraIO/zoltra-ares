import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import type { Static } from '@sinclair/typebox';
import { isUtc, SourceRecord as SourceRecordSchema, type SourceRecord } from '../contracts/v1.js';
import {
  JobChainClaimInput, type JobChainChangeView, type JobChainClaim, type JobChainJobView,
  type JobChainReason, type JobChainView, type JobChainsRead,
} from '../contracts/p06.js';
import {
  DecisionRecord as DecisionRecordSchema, ReviewReceipt as ReviewReceiptSchema,
  type ActionRecord, type InvoiceObservation, type ReviewReceipt, type StaffKey, type SupportHandoff,
} from '../contracts/p03.js';
import { Commitment as CommitmentSchema, type Commitment } from '../contracts/p04.js';
import { Rejection, type Member } from '../core/store.js';

type DecisionRecord = Static<typeof DecisionRecordSchema>;

type ClaimRow = {
  chain_id: string;
  request_id: string;
  from_case_id: string;
  recorded_by: string;
  claim: JobChainClaimInput;
  recorded_at: Date;
};

type StoredReviewRow = {
  review_id: string;
  handoff_request_id: string;
  status: string;
  receipt: unknown;
};

type StoredCommitmentRow = { record: unknown; status: string };

type CaseEvidenceRow = {
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string; record: unknown;
};

type CaseEvidence = {
  subject: SourceRecord['subject']; evidenceRef: string;
};

// Trusted composition binding: the fixture or composition that knows both the originating
// immutable evidence ref and the scoped P03 handoff request supplies this narrow join.
// It is not part of SourceRecord and cannot be supplied by a claim or recordClaim.
export type JobChainEvidenceHandoff = {
  aresLabId: string;
  evidenceRef: string;
  p03LabId: string;
  handoffRequestId: string;
};

type ResolvedFields = Pick<JobChainView,
  'request' | 'job' | 'approval' | 'change' | 'obligation'>;

function sameStaff(a: StaffKey, b: StaffKey): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

function sameSubject(a: SourceRecord['subject'], b: SourceRecord['subject']): boolean {
  return a.org_id === b.org_id && a.source === b.source && a.native_invoice_id === b.native_invoice_id;
}

// Mirrors P03's own content comparison: observed_at is the read clock, not invoice content.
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

export class JobChains {
  // This service is bound to one explicit ARES lab as well as its composed source labs
  // (P04Coordinator's P04-to-P03 wiring): one composed P04 lab and the P03 lab expected for
  // each org. A claim can name a candidate but cannot grant access or bind a handoff request.
  constructor(private readonly options: {
    pool: Pool;
    aresLabId: string;
    labId: string;
    p03LabIdsByOrg: Record<string, string>;
    evidenceHandoffs?: readonly JobChainEvidenceHandoff[];
    now?: () => string;
  }) {}

  private get pool(): Pool { return this.options.pool; }
  private now(): string {
    return this.options.now ? this.options.now() : new Date().toISOString();
  }

  private boundAresLab(actor: Member): string {
    if (!this.options.aresLabId || actor.labId !== this.options.aresLabId)
      throw new Rejection(404, 'case_not_found');
    return this.options.aresLabId;
  }

  private expectedP03Lab(orgId: string): string | null {
    const labId = this.options.p03LabIdsByOrg?.[orgId];
    return typeof labId === 'string' && labId.length > 0 ? labId : null;
  }

  private inComposedScope(claim: JobChainClaimInput): boolean {
    if (claim.p04_lab_id !== this.options.labId) return false;
    return Object.entries(this.options.p03LabIdsByOrg ?? {}).some(
      ([, labId]) => labId === claim.p03_lab_id);
  }

  private handoffBinding(aresLabId: string, evidenceRef: string): JobChainEvidenceHandoff | null {
    const matches = (this.options.evidenceHandoffs ?? []).filter(
      (entry) => entry.aresLabId === aresLabId && entry.evidenceRef === evidenceRef);
    if (matches.length > 1) throw new Error('Evidence handoff binding is ambiguous');
    return matches[0] ?? null;
  }

  private async tx<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); }
      catch (rollbackError) {
        discard = true;
        throw new AggregateError([error, rollbackError], 'P06 job chain transaction and rollback failed');
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  private async role(db: PoolClient, actor: Member, write = false) {
    const { rows: [membership] } = await db.query<{ role: 'viewer' | 'operator' | 'owner' }>(
      'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL FOR SHARE',
      [actor.labId, actor.principalId],
    );
    if (!membership || (write && membership.role === 'viewer'))
      throw new Rejection(403, 'membership_required');
    return membership.role;
  }

  private claimView(labId: string, row: ClaimRow): JobChainClaim {
    const input = row.claim;
    return {
      v: '1.0', lab_id: labId, chain_id: row.chain_id, request_id: input.request_id,
      from_case_id: input.from_case_id, p03_lab_id: input.p03_lab_id,
      handoff_request_id: input.handoff_request_id, review_id: input.review_id,
      p04_lab_id: input.p04_lab_id, obligation_kind: input.obligation_kind,
      recorded_by: row.recorded_by, recorded_at: row.recorded_at.toISOString(),
    };
  }

  // In-process local provenance intake only; the public contract is the read-only job chain view.
  async recordClaim(actor: Member, input: unknown): Promise<JobChainClaim> {
    if (!Value.Check(JobChainClaimInput, input))
      throw new Rejection(422, 'invalid_job_chain_claim');
    const rawTime = this.now();
    if (!isUtc(rawTime)) throw new Error('Invalid job chain recorded_at');
    const recordedAt = new Date(rawTime).toISOString();
    return this.tx(async (db) => {
      const labId = this.boundAresLab(actor);
      await this.role(db, actor, true);
      // Serialize request receipts for this lab, matching the case and turn request conventions.
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<ClaimRow & { matches: boolean }>(`
        SELECT chain_id,request_id,from_case_id::text AS from_case_id,recorded_by,claim,recorded_at,
               claim=$4::jsonb AS matches
        FROM p06_job_chain_claims
        WHERE lab_id=$1 AND recorded_by=$2 AND request_id=$3`,
      [labId, actor.principalId, input.request_id, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return this.claimView(labId, prior);
      }

      const fromCase = await db.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [labId, input.from_case_id]);
      if (!fromCase.rowCount) throw new Rejection(404, 'case_not_found');
      const chainId = `chain-${randomUUID()}`;
      await db.query(`
        INSERT INTO p06_job_chain_claims(
          lab_id,chain_id,request_id,from_case_id,recorded_by,claim,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        labId, chainId, input.request_id, input.from_case_id,
        actor.principalId, record, recordedAt,
      ]);
      return this.claimView(labId, {
        chain_id: chainId, request_id: input.request_id, from_case_id: input.from_case_id,
        recorded_by: actor.principalId, claim: input, recorded_at: new Date(recordedAt),
      });
    });
  }

  async chainsForCase(actor: Member, caseId: string): Promise<JobChainsRead> {
    return this.tx(async (db) => {
      const labId = this.boundAresLab(actor);
      await this.role(db, actor, false);
      const current = await db.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [labId, caseId]);
      if (!current.rowCount) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<ClaimRow>(`
        SELECT chain_id,request_id,from_case_id::text AS from_case_id,recorded_by,claim,recorded_at
        FROM p06_job_chain_claims
        WHERE lab_id=$1 AND from_case_id::text=$2
        ORDER BY recorded_at, chain_id`, [labId, caseId]);
      const chains: JobChainView[] = [];
      for (const row of rows) {
        if (!Value.Check(JobChainClaimInput, row.claim))
          throw new Error('Stored job chain claim is invalid');
        chains.push(await this.resolve(db, labId, row));
      }
      return { v: '1.0', case_id: caseId, chains };
    });
  }

  // The originating case's immutable evidence: its exact subject triple joined to its
  // observation record and its immutable evidence ref. Never facts.invoice_number, display
  // names or timestamps.
  private async caseSubject(
    db: PoolClient, labId: string, caseId: string,
  ): Promise<CaseEvidence> {
    const { rows: [row] } = await db.query<CaseEvidenceRow>(`
      SELECT c.org_id, c.source, c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             o.record
      FROM cases c
      JOIN observations o
        ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
       AND o.org_id=c.org_id AND o.source=c.source AND o.native_invoice_id=c.native_invoice_id
      WHERE c.lab_id=$1 AND c.case_id::text=$2`, [labId, caseId]);
    if (!row) throw new Error('Case job chain evidence is missing');
    if (!Value.Check(SourceRecordSchema, row.record))
      throw new Error('Stored case evidence record is invalid');
    const subject = {
      org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id,
    };
    if (!sameSubject(row.record.subject, subject))
      throw new Error('Stored case evidence does not match its case scope');
    return { subject, evidenceRef: row.evidence_ref };
  }

  private caseMatchesDecisionObject(
    subject: SourceRecord['subject'], decision: ReviewReceipt['decision'],
  ): boolean {
    if (!decision) return false;
    return decision.decision.outcome === 'duplicate'
      ? decision.decision.hold_name === subject.native_invoice_id
      : decision.decision.invoice_names.includes(subject.native_invoice_id);
  }

  private async resolve(db: PoolClient, labId: string, row: ClaimRow): Promise<JobChainView> {
    const claim = row.claim;
    const base = {
      chain_id: row.chain_id,
      from_case_id: row.from_case_id,
      p03_lab_id: claim.p03_lab_id,
      handoff_request_id: claim.handoff_request_id,
      review_id: claim.review_id,
      p04_lab_id: claim.p04_lab_id,
      obligation_kind: claim.obligation_kind,
      recorded_by: row.recorded_by,
      recorded_at: row.recorded_at.toISOString(),
    };
    const view = (
      state: JobChainView['state'], reason: JobChainReason, resolved?: Partial<ResolvedFields>,
    ): JobChainView => ({
      ...base,
      request: resolved?.request ?? null,
      job: resolved?.job ?? null,
      approval: resolved?.approval ?? null,
      change: resolved?.change ?? null,
      obligation: resolved?.obligation ?? null,
      state, reason,
    });

    // Source access comes only from the explicit ARES-lab and composed source-lab config;
    // a claim only names a candidate.
    if (!this.inComposedScope(claim)) return view('refused', 'source_scope_mismatch');
    const evidence = await this.caseSubject(db, labId, row.from_case_id);
    const { subject } = evidence;
    const expectedLab = this.expectedP03Lab(subject.org_id);
    if (expectedLab !== claim.p03_lab_id)
      return view('refused', 'source_scope_mismatch');

    // The handoff request is joined to the originating immutable evidence ref by trusted
    // composition wiring, independent of the operator claim. An absent binding stays
    // unresolved without source fields and reads no P03/P04 source row.
    const binding = this.handoffBinding(labId, evidence.evidenceRef);
    if (!binding) return view('unresolved', 'handoff_binding_missing');
    if (binding.p03LabId !== expectedLab)
      return view('refused', 'source_scope_mismatch');
    if (binding.handoffRequestId !== claim.handoff_request_id)
      return view('refused', 'request_reference_mismatch');

    const { rows: [reviewRow] } = await db.query<StoredReviewRow>(`
      SELECT review_id::text AS review_id, handoff_request_id, status, receipt
      FROM p03_reviews
      WHERE lab_id=$1 AND review_id=$2`, [claim.p03_lab_id, claim.review_id]);
    if (!reviewRow) return view('unresolved', 'job_record_missing');
    if (!Value.Check(ReviewReceiptSchema, reviewRow.receipt))
      throw new Error('Stored P03 review receipt is invalid');
    const receipt = reviewRow.receipt as ReviewReceipt;
    if (receipt.review_id !== claim.review_id || receipt.lab_id !== claim.p03_lab_id ||
      reviewRow.handoff_request_id !== receipt.handoff_request_id ||
      reviewRow.status !== receipt.status) {
      throw new Error('Stored P03 review record does not match its receipt');
    }

    // The request must belong to the composed org scope of the originating case.
    if (receipt.site_id !== subject.org_id)
      return view('refused', 'case_evidence_mismatch');
    // The request and job join only through the exact trusted handoff request reference.
    if (receipt.handoff_request_id !== binding.handoffRequestId ||
      receipt.handoff_request_id !== claim.handoff_request_id)
      return view('refused', 'request_reference_mismatch');

    const request: SupportHandoff = receipt.support;
    const job: JobChainJobView = {
      p03_lab_id: claim.p03_lab_id, review_id: receipt.review_id,
      handoff_request_id: receipt.handoff_request_id, status: receipt.status,
      site_id: receipt.site_id, finance_staff: receipt.finance_staff,
    };
    if (receipt.status === 'handed_off') {
      return view('unresolved', 'approval_record_missing', { request, job });
    }
    if (receipt.status === 'needs_investigation') {
      if (receipt.decision && !this.caseMatchesDecisionObject(subject, receipt.decision))
        return view('refused', 'case_evidence_mismatch');
      return view('unresolved', 'change_unconfirmed', { request, job });
    }
    if (receipt.status === 'no_action') {
      if (!this.caseMatchesDecisionObject(subject, receipt.decision))
        return view('refused', 'case_evidence_mismatch');
      return view('refused', 'changed_object_not_recorded', { request, job });
    }
    if (receipt.status === 'released') {
      if (!this.caseMatchesDecisionObject(subject, receipt.decision))
        return view('refused', 'case_evidence_mismatch');
      return view('refused', 'change_not_current', { request, job });
    }
    // A receipt replied after release still retains the release record; the hold is not current.
    if (receipt.release !== null) {
      if (!this.caseMatchesDecisionObject(subject, receipt.decision))
        return view('refused', 'case_evidence_mismatch');
      return view('refused', 'change_not_current', { request, job });
    }

    const decisionRecord = receipt.decision;
    const action: ActionRecord | null = receipt.action;
    if (!decisionRecord || !action)
      return view('refused', 'changed_object_not_recorded', { request, job });
    const decision = decisionRecord.decision;
    if (decision.outcome !== 'duplicate') {
      if (!this.caseMatchesDecisionObject(subject, receipt.decision))
        return view('refused', 'case_evidence_mismatch');
      return view('refused', 'changed_object_not_recorded', { request, job });
    }
    // The changed object is the held invoice at the request's site, bound to the case's
    // immutable subject invoice id (never facts.invoice_number or a timestamp).
    if (subject.native_invoice_id !== decision.hold_name)
      return view('refused', 'case_evidence_mismatch');

    if (!sameStaff(decisionRecord.staff, receipt.finance_staff) ||
      action.doc_name !== decision.hold_name || receipt.invoices.length !== 2 ||
      receipt.invoices.some((entry, index) =>
        receipt.invoices.findIndex((other) => other.name === entry.name) !== index)) {
      return view('refused', 'changed_object_mismatch', { request, job });
    }
    const held = receipt.invoices.find((entry) => entry.name === decision.hold_name);
    const peer = receipt.invoices.find((entry) => entry.name === decision.keep_name);
    if (!held || !peer || held === peer) {
      return view('refused', 'changed_object_mismatch', { request, job });
    }
    const heldAfter = held.after;
    const peerAfter = peer.after;
    if (!heldAfter || !peerAfter ||
      held.before.name !== decision.hold_name || heldAfter.name !== decision.hold_name ||
      peer.before.name !== decision.keep_name || peerAfter.name !== decision.keep_name ||
      held.before.site_id !== receipt.site_id || heldAfter.site_id !== receipt.site_id ||
      peer.before.site_id !== receipt.site_id || peerAfter.site_id !== receipt.site_id ||
      held.before.on_hold || !heldAfter.on_hold ||
      sameInvoiceContent(held.before, heldAfter) ||
      !sameInvoiceContent(peer.before, peerAfter)) {
      return view('refused', 'changed_object_mismatch', { request, job });
    }
    const approval: DecisionRecord = decisionRecord;
    const change: JobChainChangeView = {
      action,
      held: { name: held.name, before: held.before, after: heldAfter },
      peer: { name: peer.name, before: peer.before, after: peerAfter },
    };
    const partial: ResolvedFields = { request, job, approval, change, obligation: null };

    // The obligation joins only through its recorded review_id and obligation kind.
    const { rows: commitmentRows } = await db.query<StoredCommitmentRow>(`
      SELECT record, status FROM p04_commitments
      WHERE lab_id=$1 AND record->>'review_id'=$2
      ORDER BY commitment_id`, [claim.p04_lab_id, claim.review_id]);
    const matching: Commitment[] = [];
    for (const commitmentRow of commitmentRows) {
      if (!Value.Check(CommitmentSchema, commitmentRow.record))
        throw new Error('Stored P04 commitment record is invalid');
      const commitment = commitmentRow.record;
      if (commitment.lab_id !== claim.p04_lab_id ||
        commitment.review_id !== claim.review_id ||
        commitmentRow.status !== commitment.status) {
        throw new Error('Stored P04 commitment record does not match its row');
      }
      if (commitment.obligation.kind === claim.obligation_kind) matching.push(commitment);
    }
    if (matching.length === 0)
      return view('unresolved', 'obligation_record_missing', partial);
    if (matching.length > 1)
      return view('unresolved', 'obligation_record_ambiguous', partial);
    const commitment = matching[0];
    const inScope = commitment.org_id === receipt.site_id &&
      (commitment.obligation.kind === 'invoice_hold'
        ? commitment.obligation.held_invoice === decision.hold_name &&
          commitment.obligation.keep_invoice === decision.keep_name
        : commitment.obligation.ticket_id === receipt.support.ticket_id);
    if (!inScope) return view('refused', 'obligation_reference_mismatch', partial);
    if (commitment.status === 'fulfilled')
      return view('refused', 'obligation_not_pending', partial);
    return {
      ...base, state: 'established', reason: 'source_backed_job_chain',
      request, job, approval, change, obligation: commitment,
    };
  }
}
