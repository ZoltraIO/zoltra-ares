import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { isInvoiceDisputeRecord, isUtc, type SourceRecord } from '../contracts/v1.js';
import {
  CaseLinkClaimInput, type CaseLinkClaim, type CaseLinkReason, type CaseLinkView, type CaseLinksRead,
} from '../contracts/p06.js';
import { Rejection, type Member } from '../core/store.js';

type ClaimRow = {
  link_id: string;
  request_id: string;
  from_case_id: string;
  candidate_case_id: string | null;
  recorded_by: string;
  claim: CaseLinkClaimInput;
  recorded_at: Date;
};

type ObservationRecordRow = { ref: string; record: SourceRecord };
type CaseEvidence = { caseId: string; evidenceRef: string; record: SourceRecord };
type Resolution = {
  state: CaseLinkView['state'];
  reason: CaseLinkReason;
  linkedCaseId: string | null;
  sourceRefs: string[];
  missingRefs: string[];
};

function sameSubject(a: SourceRecord['subject'], b: SourceRecord['subject']): boolean {
  return a.org_id === b.org_id && a.source === b.source && a.native_invoice_id === b.native_invoice_id;
}

function sameDisplayInvoiceNumber(a: SourceRecord, b: SourceRecord): boolean {
  return isInvoiceDisputeRecord(a) && isInvoiceDisputeRecord(b) &&
    a.facts.invoice_number === b.facts.invoice_number;
}

export class CaseLinks {
  constructor(private readonly options: { pool: Pool; now?: () => string }) {}

  private get pool(): Pool { return this.options.pool; }
  private now(): string {
    return this.options.now ? this.options.now() : new Date().toISOString();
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
        throw new AggregateError([error, rollbackError], 'P06 links transaction and rollback failed');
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

  private claimView(labId: string, row: ClaimRow): CaseLinkClaim {
    const input = row.claim;
    return {
      v: '1.0', lab_id: labId, link_id: row.link_id, request_id: input.request_id,
      from_case_id: input.from_case_id, relation: input.relation, candidate: input.candidate,
      source_refs: input.source_refs, recorded_by: row.recorded_by,
      recorded_at: row.recorded_at.toISOString(),
    };
  }

  // In-process local provenance intake only; the public contract is the read-only case link view.
  async recordClaim(actor: Member, input: unknown): Promise<CaseLinkClaim> {
    if (!Value.Check(CaseLinkClaimInput, input))
      throw new Rejection(422, 'invalid_case_link_claim');
    if (input.candidate.kind === 'case' && input.candidate.case_id === input.from_case_id)
      throw new Rejection(422, 'invalid_case_link_claim');
    const rawTime = this.now();
    if (!isUtc(rawTime)) throw new Error('Invalid case link recorded_at');
    const recordedAt = new Date(rawTime).toISOString();
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      // Serialize request receipts for this lab, matching the case and turn request conventions.
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<ClaimRow & { matches: boolean }>(`
        SELECT link_id,request_id,from_case_id::text AS from_case_id,
               candidate_case_id::text AS candidate_case_id,recorded_by,claim,recorded_at,
               claim=$4::jsonb AS matches
        FROM p06_case_link_claims
        WHERE lab_id=$1 AND recorded_by=$2 AND request_id=$3`,
      [actor.labId, actor.principalId, input.request_id, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return this.claimView(actor.labId, prior);
      }

      const fromCase = await db.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [actor.labId, input.from_case_id]);
      if (!fromCase.rowCount) throw new Rejection(404, 'case_not_found');
      let candidateCaseId: string | null = null;
      if (input.candidate.kind === 'case') {
        const { rows: [candidate] } = await db.query<{ case_id: string }>(`
          SELECT case_id::text AS case_id FROM cases
          WHERE lab_id=$1 AND case_id::text=$2`, [actor.labId, input.candidate.case_id]);
        if (!candidate) throw new Rejection(404, 'case_not_found');
        candidateCaseId = candidate.case_id;
      }
      const linkId = `link-${randomUUID()}`;
      await db.query(`
        INSERT INTO p06_case_link_claims(
          lab_id,link_id,request_id,from_case_id,candidate_case_id,recorded_by,claim,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
        actor.labId, linkId, input.request_id, input.from_case_id, candidateCaseId,
        actor.principalId, record, recordedAt,
      ]);
      return {
        v: '1.0', lab_id: actor.labId, link_id: linkId, request_id: input.request_id,
        from_case_id: input.from_case_id, relation: input.relation, candidate: input.candidate,
        source_refs: input.source_refs, recorded_by: actor.principalId, recorded_at: recordedAt,
      };
    });
  }

  async linksForCase(actor: Member, caseId: string): Promise<CaseLinksRead> {
    return this.tx(async (db) => {
      await this.role(db, actor, false);
      const current = await db.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [actor.labId, caseId]);
      if (!current.rowCount) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<ClaimRow>(`
        SELECT link_id,request_id,from_case_id::text AS from_case_id,
               candidate_case_id::text AS candidate_case_id,recorded_by,claim,recorded_at
        FROM p06_case_link_claims
        WHERE lab_id=$1 ORDER BY recorded_at, link_id`, [actor.labId]);
      const links: CaseLinkView[] = [];
      for (const row of rows) {
        if (!Value.Check(CaseLinkClaimInput, row.claim))
          throw new Error('Stored case link claim is invalid');
        const resolution = await this.resolve(db, actor.labId, row.claim);
        const fromThisCase = row.from_case_id === caseId;
        const reachesThisCase = resolution.state === 'established' &&
          (resolution.linkedCaseId === caseId || row.candidate_case_id === caseId);
        if (!fromThisCase && !reachesThisCase) continue;
        links.push({
          link_id: row.link_id, relation: row.claim.relation,
          state: resolution.state, reason: resolution.reason,
          from_case_id: row.from_case_id, candidate: row.claim.candidate,
          linked_case_id: fromThisCase ? resolution.linkedCaseId : row.from_case_id,
          source_refs: resolution.sourceRefs, missing_refs: resolution.missingRefs,
          recorded_by: row.recorded_by, recorded_at: row.recorded_at.toISOString(),
        });
      }
      return { v: '1.0', case_id: caseId, links };
    });
  }

  private async caseEvidence(db: PoolClient, labId: string, caseId: string): Promise<CaseEvidence | null> {
    const { rows: [row] } = await db.query<{
      case_id: string; evidence_ref: string; record: SourceRecord;
    }>(`
      SELECT c.case_id::text AS case_id, c.evidence_ref::text AS evidence_ref, o.record
      FROM cases c
      JOIN observations o ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
      WHERE c.lab_id=$1 AND c.case_id::text=$2`, [labId, caseId]);
    return row ? { caseId: row.case_id, evidenceRef: row.evidence_ref, record: row.record } : null;
  }

  private compare(
    from: CaseEvidence, candidate: CaseEvidence, claim: CaseLinkClaimInput,
    records: Map<string, SourceRecord>, resolvedRefs: string[],
  ): Resolution {
    const sourceRefs = claim.candidate.kind === 'source_record' && !resolvedRefs.includes(candidate.evidenceRef)
      ? [...resolvedRefs, candidate.evidenceRef]
      : resolvedRefs;
    if (from.caseId === candidate.caseId) {
      return { state: 'refused', reason: 'same_case', linkedCaseId: null, sourceRefs, missingRefs: [] };
    }
    if (!sameSubject(from.record.subject, candidate.record.subject)) {
      const sameDisplayNumber = sameDisplayInvoiceNumber(from.record, candidate.record);
      return {
        state: 'refused',
        reason: sameDisplayNumber ? 'invoice_number_not_identity' : 'business_identity_mismatch',
        linkedCaseId: null, sourceRefs, missingRefs: [],
      };
    }
    const required = claim.candidate.kind === 'case'
      ? [from.evidenceRef, candidate.evidenceRef]
      : [from.evidenceRef];
    if (required.some((ref) => !claim.source_refs.includes(ref))) {
      return {
        state: 'refused', reason: 'source_refs_incomplete', linkedCaseId: null,
        sourceRefs, missingRefs: [],
      };
    }
    if (resolvedRefs.some((ref) => !sameSubject(records.get(ref)!.subject, from.record.subject))) {
      return {
        state: 'refused', reason: 'source_ref_mismatch', linkedCaseId: null,
        sourceRefs, missingRefs: [],
      };
    }
    return {
      state: 'established', reason: 'same_business_object',
      linkedCaseId: candidate.caseId, sourceRefs, missingRefs: [],
    };
  }

  private async resolve(db: PoolClient, labId: string, claim: CaseLinkClaimInput): Promise<Resolution> {
    const declared = claim.source_refs;
    const { rows: observationRows } = await db.query<ObservationRecordRow>(`
      SELECT ref::text AS ref, record FROM observations
      WHERE lab_id=$1 AND ref::text = ANY($2::text[])`, [labId, declared]);
    const records = new Map(observationRows.map((row) => [row.ref, row.record]));
    const resolvedRefs = declared.filter((ref) => records.has(ref));
    const missingRefs = declared.filter((ref) => !records.has(ref));
    if (missingRefs.length) return {
      state: 'unresolved', reason: 'source_ref_missing', linkedCaseId: null,
      sourceRefs: resolvedRefs, missingRefs,
    };

    const from = await this.caseEvidence(db, labId, claim.from_case_id);
    if (!from) throw new Error('Case link source evidence is missing');

    if (claim.candidate.kind === 'case') {
      const candidate = await this.caseEvidence(db, labId, claim.candidate.case_id);
      if (!candidate) return {
        state: 'unresolved', reason: 'candidate_case_missing', linkedCaseId: null,
        sourceRefs: resolvedRefs, missingRefs: [],
      };
      return this.compare(from, candidate, claim, records, resolvedRefs);
    }

    const { rows: [candidateObservation] } = await db.query<ObservationRecordRow>(`
      SELECT ref::text AS ref, record FROM observations
      WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_id=$4`, [
      labId, claim.candidate.org_id, claim.candidate.source, claim.candidate.native_id,
    ]);
    if (!candidateObservation) return {
      state: 'unresolved', reason: 'source_record_missing', linkedCaseId: null,
      sourceRefs: resolvedRefs, missingRefs: [],
    };
    const { rows: candidateCases } = await db.query<{ case_id: string }>(`
      SELECT case_id::text AS case_id FROM cases
      WHERE lab_id=$1 AND evidence_ref=$2::uuid ORDER BY case_id`, [labId, candidateObservation.ref]);
    if (candidateCases.length === 0) return {
      state: 'unresolved', reason: 'candidate_case_missing', linkedCaseId: null,
      sourceRefs: resolvedRefs, missingRefs: [],
    };
    if (candidateCases.length > 1) return {
      state: 'unresolved', reason: 'candidate_case_ambiguous', linkedCaseId: null,
      sourceRefs: resolvedRefs, missingRefs: [],
    };
    const candidate: CaseEvidence = {
      caseId: candidateCases[0].case_id,
      evidenceRef: candidateObservation.ref,
      record: candidateObservation.record,
    };
    return this.compare(from, candidate, claim, records, resolvedRefs);
  }
}
