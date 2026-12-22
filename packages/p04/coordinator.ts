import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  AcceptAssignmentInput, Assignment, AssignmentInput, BlockCommitmentInput, Commitment,
  CommitmentInput, CompleteAssignmentInput, HandoffAssignmentInput, Message, MessageInput,
  P04EvidenceRef, Participant, ParticipantInput, ReconcileResult, Responsibility,
  ResponsibilityInput, ResponsibilityObligation, ResponsibilityTickResult,
  ResolveResponsibilityObligationInput,
} from '../contracts/p04.js';
import {
  ReviewReceipt as ReviewReceiptSchema,
  type InvoiceObservation, type ReviewReceipt, type StaffKey,
} from '../contracts/p03.js';
import { isP03Time, nowUtc, validTimeZone } from '../p03/time.js';
import { P04Error } from './errors.js';
import {
  addSecondsUtc, firstOccurrenceAfter, localOccurrenceMatches, nextLocalOccurrence,
} from './schedule.js';

export type P04VerifyResult = {
  verified: boolean;
  detail: string;
};

// Readback boundary into the owner applications. Implementations must use the existing
// loopback fixture APIs and may only observe; they cannot create a business result.
export type P04SourceReader = {
  verifyInvoiceHold(args: {
    org_id: string; held_invoice: string; keep_invoice: string;
    held_after: InvoiceObservation; keep_after: InvoiceObservation;
  }): Promise<P04VerifyResult>;
  verifyTicketReply(args: {
    org_id: string; ticket_id: number; article_id: number; created_by_id: number;
    body: string; staff: StaffKey; author_participant_id: string;
  }): Promise<P04VerifyResult>;
};

type BoundResult =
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

type P04Verification = {
  verified: boolean;
  evidence_ref: string | null;
  detail: string;
};

type Queryable = {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string, values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
};

type StepRecord = {
  operation: string;
  request_fingerprint: string;
  record: unknown;
};

type ReplayRecord = Assignment | Commitment | Responsibility | ResponsibilityObligation;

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

export class P04Coordinator {
  constructor(private readonly options: {
    pool: Pool; labId: string; reader: P04SourceReader;
    p03LabIdsByOrg: Record<string, string>; clock?: () => string;
  }) {}

  private get labId(): string {
    return this.options.labId;
  }

  private get pool(): Pool {
    return this.options.pool;
  }

  private get reader(): P04SourceReader {
    return this.options.reader;
  }

  private now(): string {
    return this.options.clock ? this.options.clock() : nowUtc();
  }

  private expectedP03Lab(orgId: string): string | null {
    const labId = this.options.p03LabIdsByOrg?.[orgId];
    return typeof labId === 'string' && labId.length > 0 ? labId : null;
  }

  private async tx<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`p04:${this.labId}`]);
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await db.query('ROLLBACK');
      } catch (rollbackError) {
        discard = true;
        throw new AggregateError([error, rollbackError], 'P04 transaction and rollback failed');
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  private validTime(value: string): void {
    if (!isP03Time(value)) throw new P04Error(422, 'invalid_time');
  }

  private async loadParticipant(db: Queryable, id: string): Promise<Participant | null> {
    const { rows: [row] } = await db.query<{ record: Participant }>(
      'SELECT record FROM p04_participants WHERE lab_id=$1 AND participant_id=$2',
      [this.labId, id],
    );
    return row?.record ?? null;
  }

  private async requireParticipant(db: Queryable, id: string): Promise<Participant> {
    const participant = await this.loadParticipant(db, id);
    if (!participant) throw new P04Error(404, 'participant_not_found');
    return participant;
  }

  private requireEmployee(participant: Participant): Participant {
    if (participant.kind === 'customer_agent' || participant.role === 'customer_agent') {
      throw new P04Error(403, 'employee_required');
    }
    return participant;
  }

  private async loadAssignment(db: Queryable, id: string): Promise<Assignment | null> {
    const { rows: [row] } = await db.query<{ record: Assignment }>(
      'SELECT record FROM p04_assignments WHERE lab_id=$1 AND assignment_id=$2',
      [this.labId, id],
    );
    return row?.record ?? null;
  }

  private async loadCommitment(db: Queryable, id: string): Promise<Commitment | null> {
    const { rows: [row] } = await db.query<{ record: Commitment }>(
      'SELECT record FROM p04_commitments WHERE lab_id=$1 AND commitment_id=$2',
      [this.labId, id],
    );
    return row?.record ?? null;
  }

  private async loadResponsibility(db: Queryable, id: string): Promise<Responsibility | null> {
    const { rows: [row] } = await db.query<{ record: Responsibility }>(
      'SELECT record FROM p04_responsibilities WHERE lab_id=$1 AND responsibility_id=$2',
      [this.labId, id],
    );
    return row?.record ?? null;
  }

  private async loadObligation(db: Queryable, id: string): Promise<ResponsibilityObligation | null> {
    const { rows: [row] } = await db.query<{ record: ResponsibilityObligation }>(
      'SELECT record FROM p04_responsibility_obligations WHERE lab_id=$1 AND obligation_id=$2',
      [this.labId, id],
    );
    return row?.record ?? null;
  }

  private sameStaff(a: StaffKey, b: StaffKey): boolean {
    return a.issuer === b.issuer && a.subject === b.subject;
  }

  private parseReviewReceipt(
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

  private async loadReviewReceipt(
    db: Queryable, expectedLabId: string, reviewId: string,
  ): Promise<ReviewReceipt | null> {
    const { rows } = await db.query<{ receipt: unknown }>(
      'SELECT receipt FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
      [expectedLabId, reviewId],
    );
    return this.parseReviewReceipt(expectedLabId, reviewId, rows);
  }

  // An attributable P03 result is only the native effect recorded on the bound review for
  // this obligation: matching hold action/invoice observations or the exact Support reply record.
  private boundResult(
    receipt: ReviewReceipt, obligation: Commitment['obligation'],
  ): BoundResult | null {
    if (obligation.kind === 'ticket_reply') {
      if (receipt.support.ticket_id !== obligation.ticket_id) return null;
      const reply = receipt.reply;
      if (!reply || !this.sameStaff(reply.staff, receipt.support.acting_user.staff)) return null;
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

  private async replay(
    db: Queryable, requestId: string, requestFingerprint: string, operation: string,
  ): Promise<ReplayRecord | null> {
    const { rows: [step] } = await db.query<StepRecord>(
      `SELECT operation, request_fingerprint, record FROM p04_work_steps
       WHERE lab_id=$1 AND request_id=$2`, [this.labId, requestId],
    );
    if (!step) return null;
    if (step.operation !== operation || step.request_fingerprint !== requestFingerprint) {
      throw new P04Error(409, 'request_conflict');
    }
    return step.record as ReplayRecord;
  }

  private validateParticipantShape(input: ParticipantInput): void {
    if (!validTimeZone(input.time_zone)) throw new P04Error(422, 'invalid_time_zone');
    if (input.role === 'support') {
      if (input.kind !== 'person' || input.financial_access !== 'none' ||
        input.org_id !== null || input.supervisor_participant_id !== null) {
        throw new P04Error(422, 'invalid_participant');
      }
      return;
    }
    if (input.role === 'finance_lead') {
      if (input.kind !== 'person' || input.financial_access !== 'hold_and_release' ||
        input.org_id !== null || input.supervisor_participant_id !== null) {
        throw new P04Error(422, 'invalid_participant');
      }
      return;
    }
    if (input.role === 'billing_worker') {
      if (input.kind !== 'non_human_worker' || input.financial_access !== 'read_only' ||
        input.org_id !== null || input.supervisor_participant_id === null) {
        throw new P04Error(422, 'invalid_participant');
      }
      return;
    }
    if (input.kind !== 'customer_agent' || input.financial_access !== 'none' ||
      input.org_id === null || input.supervisor_participant_id !== null) {
      throw new P04Error(422, 'invalid_participant');
    }
  }

  async registerParticipant(input: ParticipantInput): Promise<Participant> {
    if (!Value.Check(ParticipantInput, input)) throw new P04Error(422, 'invalid_input');
    this.validateParticipantShape(input);
    return this.tx(async (db) => {
      const existing = await this.loadParticipant(db, input.participant_id);
      if (existing) {
        const { registered_at: _registeredAt, ...base } = existing;
        if (canonical(base) !== canonical(input)) throw new P04Error(409, 'participant_conflict');
        return existing;
      }
      if (input.role === 'billing_worker') {
        const supervisor = input.supervisor_participant_id
          ? await this.loadParticipant(db, input.supervisor_participant_id) : null;
        if (!supervisor || supervisor.role !== 'finance_lead') {
          throw new P04Error(422, 'invalid_supervisor');
        }
      }
      const { rowCount: homeTaken } = await db.query(
        'SELECT 1 FROM p04_participants WHERE lab_id=$1 AND work_home_ref=$2',
        [this.labId, input.work_home_ref],
      );
      if (homeTaken) throw new P04Error(409, 'home_ref_conflict');
      const record: Participant = { ...input, registered_at: this.now() };
      if (!Value.Check(Participant, record)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `INSERT INTO p04_participants(lab_id, participant_id, work_home_ref, record, registered_at)
         VALUES ($1,$2,$3,$4::jsonb,$5)`,
        [this.labId, record.participant_id, record.work_home_ref, JSON.stringify(record), record.registered_at],
      );
      return record;
    });
  }

  async participants(actorParticipantId: string): Promise<Participant[]> {
    return this.tx(async (db) => {
      const actor = await this.requireParticipant(db, actorParticipantId);
      this.requireEmployee(actor);
      const { rows } = await db.query<{ record: Participant }>(
        'SELECT record FROM p04_participants WHERE lab_id=$1 ORDER BY participant_id', [this.labId],
      );
      return rows.map((row) => row.record);
    });
  }

  async participant(actorParticipantId: string, participantId: string): Promise<Participant> {
    return this.tx(async (db) => {
      const actor = await this.requireParticipant(db, actorParticipantId);
      if (actor.role === 'customer_agent' && actor.participant_id !== participantId) {
        throw new P04Error(403, 'employee_required');
      }
      return this.requireParticipant(db, participantId);
    });
  }

  async assign(input: AssignmentInput): Promise<Assignment> {
    if (!Value.Check(AssignmentInput, input)) throw new P04Error(422, 'invalid_input');
    this.validTime(input.deadline);
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'assign');
      if (prior) return prior as Assignment;
      const owner = this.requireEmployee(await this.requireParticipant(db, input.owner_participant_id));
      if (input.kind === 'customer_request') {
        if (input.created_by_participant_id !== null || input.ticket === null) {
          throw new P04Error(422, 'invalid_assignment');
        }
      } else {
        if (input.created_by_participant_id === null) throw new P04Error(422, 'invalid_assignment');
        const creator = this.requireEmployee(
          await this.requireParticipant(db, input.created_by_participant_id),
        );
        if (creator.participant_id === owner.participant_id) throw new P04Error(422, 'invalid_assignment');
      }
      const createdAt = this.now();
      const record: Assignment = {
        v: '1.0', assignment_id: randomUUID(), lab_id: this.labId, kind: input.kind,
        status: 'pending', owner_participant_id: owner.participant_id,
        created_by_participant_id: input.created_by_participant_id, org_id: input.org_id,
        ticket: input.ticket, question: input.question, evidence_refs: input.evidence_refs,
        deadline: input.deadline, verified_result_ref: null, revision: 1,
        created_at: createdAt, updated_at: createdAt,
      };
      if (!Value.Check(Assignment, record)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `INSERT INTO p04_assignments(
          lab_id, assignment_id, request_id, request_fingerprint, org_id, owner_participant_id,
          status, revision, record, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$10)`, [
          this.labId, record.assignment_id, input.request_id, requestFingerprint,
          record.org_id, record.owner_participant_id, record.status, record.revision,
          JSON.stringify(record), record.created_at,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'assignment',$2,1,'assign',$3,$4,$5,$6,$7::jsonb)`, [
          this.labId, record.assignment_id, record.created_by_participant_id,
          input.request_id, requestFingerprint, record.created_at, JSON.stringify(record),
        ],
      );
      return record;
    });
  }

  async message(input: MessageInput): Promise<Message> {
    if (!Value.Check(MessageInput, input)) throw new P04Error(422, 'invalid_input');
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const { rows: [existing] } = await db.query<{
        request_fingerprint: string; record: Message;
      }>(`SELECT request_fingerprint, record FROM p04_messages
          WHERE lab_id=$1 AND request_id=$2`, [this.labId, input.request_id]);
      if (existing) {
        if (existing.request_fingerprint !== requestFingerprint) {
          throw new P04Error(409, 'request_conflict');
        }
        return existing.record;
      }
      const from = this.requireEmployee(await this.requireParticipant(db, input.from_participant_id));
      const to = this.requireEmployee(await this.requireParticipant(db, input.to_participant_id));
      const record: Message = {
        v: '1.0', message_id: randomUUID(), lab_id: this.labId,
        from_participant_id: from.participant_id, to_participant_id: to.participant_id,
        body: input.body, recorded_at: this.now(),
      };
      if (!Value.Check(Message, record)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `INSERT INTO p04_messages(
          lab_id, message_id, request_id, request_fingerprint, from_participant_id,
          to_participant_id, record, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`, [
          this.labId, record.message_id, input.request_id, requestFingerprint,
          record.from_participant_id, record.to_participant_id, JSON.stringify(record),
          record.recorded_at,
        ],
      );
      return record;
    });
  }

  async accept(input: AcceptAssignmentInput): Promise<Assignment> {
    if (!Value.Check(AcceptAssignmentInput, input)) throw new P04Error(422, 'invalid_input');
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'accept');
      if (prior) return prior as Assignment;
      const actor = this.requireEmployee(await this.requireParticipant(db, input.actor_participant_id));
      const { rows: [row] } = await db.query<{ record: Assignment; revision: number; status: string }>(
        `SELECT record, revision, status FROM p04_assignments
         WHERE lab_id=$1 AND assignment_id=$2 FOR UPDATE`, [this.labId, input.assignment_id],
      );
      if (!row) throw new P04Error(404, 'assignment_not_found');
      const current = row.record;
      if (current.owner_participant_id !== actor.participant_id) {
        throw new P04Error(403, 'owner_required');
      }
      if (row.status === 'done') throw new P04Error(409, 'assignment_done');
      if (row.status === 'accepted') throw new P04Error(409, 'assignment_already_accepted');
      const updatedAt = this.now();
      const updated: Assignment = {
        ...current, status: 'accepted', revision: current.revision + 1, updated_at: updatedAt,
      };
      if (!Value.Check(Assignment, updated)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `UPDATE p04_assignments SET status=$1, revision=$2, record=$3::jsonb, updated_at=$4
         WHERE lab_id=$5 AND assignment_id=$6 AND revision=$7`, [
          updated.status, updated.revision, JSON.stringify(updated), updated.updated_at,
          this.labId, updated.assignment_id, current.revision,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'assignment',$2,$3,'accept',$4,$5,$6,$7,$8::jsonb)`, [
          this.labId, updated.assignment_id, updated.revision, actor.participant_id,
          input.request_id, requestFingerprint, updatedAt, JSON.stringify(updated),
        ],
      );
      return updated;
    });
  }

  async handoff(input: HandoffAssignmentInput): Promise<Assignment> {
    if (!Value.Check(HandoffAssignmentInput, input)) throw new P04Error(422, 'invalid_input');
    this.validTime(input.deadline);
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'handoff');
      if (prior) return prior as Assignment;
      const actor = this.requireEmployee(await this.requireParticipant(db, input.actor_participant_id));
      const newOwner = this.requireEmployee(
        await this.requireParticipant(db, input.new_owner_participant_id),
      );
      const { rows: [row] } = await db.query<{ record: Assignment; status: string }>(
        `SELECT record, status FROM p04_assignments
         WHERE lab_id=$1 AND assignment_id=$2 FOR UPDATE`, [this.labId, input.assignment_id],
      );
      if (!row) throw new P04Error(404, 'assignment_not_found');
      const current = row.record;
      if (current.owner_participant_id !== actor.participant_id) {
        throw new P04Error(403, 'owner_required');
      }
      if (row.status === 'done') throw new P04Error(409, 'assignment_done');
      if (newOwner.participant_id === actor.participant_id) {
        throw new P04Error(422, 'invalid_new_owner');
      }
      const updatedAt = this.now();
      const updated: Assignment = {
        ...current, owner_participant_id: newOwner.participant_id, question: input.question,
        evidence_refs: input.evidence_refs, deadline: input.deadline, status: 'pending',
        verified_result_ref: null, revision: current.revision + 1, updated_at: updatedAt,
      };
      if (!Value.Check(Assignment, updated)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `UPDATE p04_assignments SET owner_participant_id=$1, status=$2, revision=$3,
          record=$4::jsonb, updated_at=$5
         WHERE lab_id=$6 AND assignment_id=$7 AND revision=$8`, [
          updated.owner_participant_id, updated.status, updated.revision, JSON.stringify(updated),
          updated.updated_at, this.labId, updated.assignment_id, current.revision,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'assignment',$2,$3,'handoff',$4,$5,$6,$7,$8::jsonb)`, [
          this.labId, updated.assignment_id, updated.revision, actor.participant_id,
          input.request_id, requestFingerprint, updatedAt, JSON.stringify(updated),
        ],
      );
      return updated;
    });
  }

  async openCommitment(input: CommitmentInput): Promise<Commitment> {
    if (!Value.Check(CommitmentInput, input)) throw new P04Error(422, 'invalid_input');
    this.validTime(input.deadline);
    if (input.obligation.kind === 'invoice_hold' &&
      input.obligation.held_invoice === input.obligation.keep_invoice) {
      throw new P04Error(422, 'invalid_obligation');
    }
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'commit');
      if (prior) return prior as Commitment;
      const owner = this.requireEmployee(await this.requireParticipant(db, input.owner_participant_id));
      const promisedTo = await this.requireParticipant(db, input.promised_to_participant_id);
      if (promisedTo.role === 'customer_agent' && promisedTo.org_id !== input.org_id) {
        throw new P04Error(422, 'org_mismatch');
      }
      let assignment: Assignment | null = null;
      if (input.assignment_id !== null) {
        const { rows: [row] } = await db.query<{ record: Assignment; status: string }>(
          `SELECT record, status FROM p04_assignments
           WHERE lab_id=$1 AND assignment_id=$2 FOR UPDATE`,
          [this.labId, input.assignment_id],
        );
        if (!row) throw new P04Error(404, 'assignment_not_found');
        assignment = row.record;
        if (assignment.org_id !== input.org_id) {
          throw new P04Error(409, 'assignment_org_mismatch');
        }
        if (row.status === 'done') throw new P04Error(409, 'assignment_done');
        if (owner.participant_id !== assignment.owner_participant_id) {
          const delegatedToOwner = promisedTo.participant_id === assignment.owner_participant_id;
          const delegatedAuthority = input.obligation.kind === 'invoice_hold'
            ? owner.financial_access === 'hold_and_release'
            : owner.role === 'support';
          if (!delegatedToOwner || !delegatedAuthority) {
            throw new P04Error(403, 'assignment_delegation_required');
          }
        }
      }
      if (input.obligation.kind === 'ticket_reply') {
        const author = this.requireEmployee(
          await this.requireParticipant(db, input.obligation.author_participant_id),
        );
        if (author.role !== 'support') throw new P04Error(422, 'invalid_obligation');
      }
      const expectedLab = this.expectedP03Lab(input.org_id);
      if (!expectedLab) throw new P04Error(409, 'review_scope_mismatch');
      const receipt = await this.loadReviewReceipt(db, expectedLab, input.review_id);
      if (!receipt) throw new P04Error(404, 'review_not_found');
      if (receipt.site_id !== input.org_id) throw new P04Error(409, 'review_org_mismatch');
      if (assignment?.ticket && (
        receipt.support.zammad_instance_id !== assignment.ticket.zammad_instance_id ||
        receipt.support.organization_id !== assignment.ticket.organization_id ||
        receipt.support.ticket_id !== assignment.ticket.ticket_id
      )) {
        throw new P04Error(409, 'review_scope_mismatch');
      }
      if (input.obligation.kind === 'ticket_reply') {
        if (receipt.support.ticket_id !== input.obligation.ticket_id) {
          throw new P04Error(409, 'review_scope_mismatch');
        }
      } else if (receipt.decision && (
        receipt.decision.decision.outcome !== 'duplicate' ||
        receipt.decision.decision.hold_name !== input.obligation.held_invoice ||
        receipt.decision.decision.keep_name !== input.obligation.keep_invoice
      )) {
        throw new P04Error(409, 'review_scope_mismatch');
      }
      const baseline = this.boundResult(receipt, input.obligation);
      const createdAt = this.now();
      const record: Commitment = {
        v: '1.0', commitment_id: randomUUID(), lab_id: this.labId,
        assignment_id: input.assignment_id, owner_participant_id: owner.participant_id,
        promised_to_participant_id: promisedTo.participant_id, org_id: input.org_id,
        review_id: input.review_id,
        obligation: input.obligation, evidence_refs: input.evidence_refs, deadline: input.deadline,
        status: 'open', blocker: null, unblock_owner_participant_id: null,
        baseline_result_ref: baseline?.result_ref ?? null,
        verified_result_ref: null, verified_at: null, revision: 1,
        created_at: createdAt, updated_at: createdAt,
      };
      if (!Value.Check(Commitment, record)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `INSERT INTO p04_commitments(
          lab_id, commitment_id, request_id, request_fingerprint, assignment_id, org_id,
          owner_participant_id, promised_to_participant_id, status, revision, record,
          created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$12)`, [
          this.labId, record.commitment_id, input.request_id, requestFingerprint,
          record.assignment_id, record.org_id, record.owner_participant_id,
          record.promised_to_participant_id, record.status, record.revision,
          JSON.stringify(record), record.created_at,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'commitment',$2,1,'commit',$3,$4,$5,$6,$7::jsonb)`, [
          this.labId, record.commitment_id, record.owner_participant_id, input.request_id,
          requestFingerprint, record.created_at, JSON.stringify(record),
        ],
      );
      return record;
    });
  }

  async blockCommitment(input: BlockCommitmentInput): Promise<Commitment> {
    if (!Value.Check(BlockCommitmentInput, input)) throw new P04Error(422, 'invalid_input');
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'block');
      if (prior) return prior as Commitment;
      const actor = this.requireEmployee(await this.requireParticipant(db, input.actor_participant_id));
      const unblockOwner = this.requireEmployee(
        await this.requireParticipant(db, input.unblock_owner_participant_id),
      );
      const { rows: [row] } = await db.query<{ record: Commitment; status: string }>(
        `SELECT record, status FROM p04_commitments
         WHERE lab_id=$1 AND commitment_id=$2 FOR UPDATE`,
        [this.labId, input.commitment_id],
      );
      if (!row) throw new P04Error(404, 'commitment_not_found');
      const current = row.record;
      if (current.owner_participant_id !== actor.participant_id) {
        throw new P04Error(403, 'owner_required');
      }
      if (row.status === 'fulfilled') throw new P04Error(409, 'commitment_fulfilled');
      if (row.status === 'blocked') throw new P04Error(409, 'commitment_already_blocked');
      const updatedAt = this.now();
      const updated: Commitment = {
        ...current, status: 'blocked', blocker: input.reason,
        unblock_owner_participant_id: unblockOwner.participant_id,
        revision: current.revision + 1, updated_at: updatedAt,
      };
      if (!Value.Check(Commitment, updated)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `UPDATE p04_commitments SET status=$1, revision=$2, record=$3::jsonb, updated_at=$4
         WHERE lab_id=$5 AND commitment_id=$6 AND revision=$7`, [
          updated.status, updated.revision, JSON.stringify(updated), updated.updated_at,
          this.labId, updated.commitment_id, current.revision,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'commitment',$2,$3,'block',$4,$5,$6,$7,$8::jsonb)`, [
          this.labId, updated.commitment_id, updated.revision, actor.participant_id,
          input.request_id, requestFingerprint, updatedAt, JSON.stringify(updated),
        ],
      );
      return updated;
    });
  }

  async completeAssignment(input: CompleteAssignmentInput): Promise<Assignment> {
    if (!Value.Check(CompleteAssignmentInput, input)) throw new P04Error(422, 'invalid_input');
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'complete');
      if (prior) return prior as Assignment;
      const actor = this.requireEmployee(await this.requireParticipant(db, input.actor_participant_id));
      const { rows: [row] } = await db.query<{ record: Assignment; status: string }>(
        `SELECT record, status FROM p04_assignments
         WHERE lab_id=$1 AND assignment_id=$2 FOR UPDATE`,
        [this.labId, input.assignment_id],
      );
      if (!row) throw new P04Error(404, 'assignment_not_found');
      const current = row.record;
      if (current.owner_participant_id !== actor.participant_id) {
        throw new P04Error(403, 'owner_required');
      }
      if (row.status === 'done') throw new P04Error(409, 'assignment_done');
      if (row.status !== 'accepted') throw new P04Error(409, 'assignment_not_accepted');
      const { rows: [commitmentRow] } = await db.query<{ record: Commitment; status: string }>(
        `SELECT record, status FROM p04_commitments
         WHERE lab_id=$1 AND commitment_id=$2 FOR UPDATE`,
        [this.labId, input.commitment_id],
      );
      if (!commitmentRow) throw new P04Error(404, 'commitment_not_found');
      const commitment = commitmentRow.record;
      if (commitment.assignment_id !== current.assignment_id) {
        throw new P04Error(409, 'commitment_not_linked');
      }
      if (commitmentRow.status !== 'fulfilled' || commitment.verified_result_ref === null) {
        throw new P04Error(409, 'business_result_unverified');
      }
      const { rows: linked } = await db.query<{ status: string; record: Commitment }>(
        'SELECT status, record FROM p04_commitments WHERE lab_id=$1 AND assignment_id=$2',
        [this.labId, current.assignment_id],
      );
      if (linked.some((entry) =>
        entry.status !== 'fulfilled' || entry.record.verified_result_ref === null)) {
        throw new P04Error(409, 'business_result_unverified');
      }
      const updatedAt = this.now();
      const updated: Assignment = {
        ...current, status: 'done', verified_result_ref: commitment.verified_result_ref,
        revision: current.revision + 1, updated_at: updatedAt,
      };
      if (!Value.Check(Assignment, updated)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `UPDATE p04_assignments SET status=$1, revision=$2, record=$3::jsonb, updated_at=$4
         WHERE lab_id=$5 AND assignment_id=$6 AND revision=$7`, [
          updated.status, updated.revision, JSON.stringify(updated), updated.updated_at,
          this.labId, updated.assignment_id, current.revision,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'assignment',$2,$3,'complete',$4,$5,$6,$7,$8::jsonb)`, [
          this.labId, updated.assignment_id, updated.revision, actor.participant_id,
          input.request_id, requestFingerprint, updatedAt, JSON.stringify(updated),
        ],
      );
      return updated;
    });
  }

  private async verify(record: Commitment): Promise<P04Verification> {
    try {
      const expectedLab = this.expectedP03Lab(record.org_id);
      if (!expectedLab) {
        return { verified: false, evidence_ref: null, detail: 'review_scope_mismatch' };
      }
      const { rows } = await this.pool.query<{ receipt: unknown }>(
        'SELECT receipt FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
        [expectedLab, record.review_id],
      );
      const receipt = this.parseReviewReceipt(expectedLab, record.review_id, rows);
      if (!receipt) return { verified: false, evidence_ref: null, detail: 'review_unbound' };
      if (receipt.site_id !== record.org_id) {
        return { verified: false, evidence_ref: null, detail: 'review_scope_mismatch' };
      }
      const result = this.boundResult(receipt, record.obligation);
      if (!result) return { verified: false, evidence_ref: null, detail: 'bound_result_missing' };
      if (result.result_ref === record.baseline_result_ref) {
        return { verified: false, evidence_ref: null, detail: 'stale_result' };
      }
      const check = result.kind === 'invoice_hold'
        ? await this.reader.verifyInvoiceHold({
          org_id: record.org_id, held_invoice: result.held_invoice,
          keep_invoice: result.keep_invoice,
          held_after: result.held_after, keep_after: result.keep_after,
        })
        : await this.reader.verifyTicketReply({
          org_id: record.org_id, ticket_id: result.ticket_id, article_id: result.article_id,
          created_by_id: result.created_by_id, body: result.body, staff: result.staff,
          author_participant_id: result.author_participant_id,
        });
      if (!check.verified) return { verified: false, evidence_ref: null, detail: check.detail };
      return { verified: true, evidence_ref: result.result_ref, detail: check.detail };
    } catch {
      return { verified: false, evidence_ref: null, detail: 'readback_unavailable' };
    }
  }

  private async applyReconcile(args: {
    commitmentId: string; expectedRevision: number; operation: 'verify' | 'overdue';
    verifiedResultRef: string | null; checkedAt: string;
  }): Promise<Commitment | null> {
    return this.tx(async (db) => {
      const { rows: [row] } = await db.query<{ record: Commitment; revision: number; status: string }>(
        `SELECT record, revision, status FROM p04_commitments
         WHERE lab_id=$1 AND commitment_id=$2 FOR UPDATE`,
        [this.labId, args.commitmentId],
      );
      if (!row || row.revision !== args.expectedRevision) return null;
      const current = row.record;
      const updated: Commitment = args.operation === 'verify'
        ? {
          ...current, status: 'fulfilled', blocker: null, unblock_owner_participant_id: null,
          verified_result_ref: args.verifiedResultRef, verified_at: args.checkedAt,
          revision: current.revision + 1, updated_at: args.checkedAt,
        }
        : {
          ...current, status: 'overdue', blocker: 'deadline_missed',
          unblock_owner_participant_id: current.owner_participant_id,
          revision: current.revision + 1, updated_at: args.checkedAt,
        };
      if (!Value.Check(Commitment, updated)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `UPDATE p04_commitments SET status=$1, revision=$2, record=$3::jsonb, updated_at=$4
         WHERE lab_id=$5 AND commitment_id=$6 AND revision=$7`, [
          updated.status, updated.revision, JSON.stringify(updated), updated.updated_at,
          this.labId, updated.commitment_id, current.revision,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'commitment',$2,$3,$4,NULL,NULL,NULL,$5,$6::jsonb)`, [
          this.labId, updated.commitment_id, updated.revision, args.operation,
          args.checkedAt, JSON.stringify(updated),
        ],
      );
      return updated;
    });
  }

  async reconcile(): Promise<ReconcileResult> {
    const checkedAt = this.now();
    const checkedMs = Date.parse(checkedAt);
    const { rows } = await this.pool.query<{
      commitment_id: string; revision: number; status: Commitment['status']; record: Commitment;
    }>(`SELECT commitment_id, revision, status, record FROM p04_commitments
        WHERE lab_id=$1 AND status IN ('open','overdue') ORDER BY created_at, commitment_id`,
    [this.labId]);
    const changed: Commitment[] = [];
    for (const row of rows) {
      const record = row.record;
      const verification = await this.verify(record);
      let operation: 'verify' | 'overdue' | null = null;
      let verifiedResultRef: string | null = null;
      if (verification.verified) {
        if (!verification.evidence_ref ||
          !Value.Check(P04EvidenceRef, verification.evidence_ref)) {
          operation = null;
        } else {
          operation = 'verify';
          verifiedResultRef = verification.evidence_ref;
        }
      } else if (row.status === 'open' && Date.parse(record.deadline) <= checkedMs) {
        operation = 'overdue';
      }
      if (!operation) continue;
      const updated = await this.applyReconcile({
        commitmentId: row.commitment_id, expectedRevision: row.revision,
        operation, verifiedResultRef, checkedAt,
      });
      if (updated) changed.push(updated);
    }
    return {
      v: '1.0', lab_id: this.labId, checked_at: checkedAt,
      checked: rows.length, changed,
    };
  }

  async readAssignment(actorParticipantId: string, assignmentId: string): Promise<Assignment> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const assignment = await this.loadAssignment(db, assignmentId);
      if (!assignment) throw new P04Error(404, 'assignment_not_found');
      return assignment;
    });
  }

  async readCommitment(actorParticipantId: string, commitmentId: string): Promise<Commitment> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const commitment = await this.loadCommitment(db, commitmentId);
      if (!commitment) throw new P04Error(404, 'commitment_not_found');
      return commitment;
    });
  }

  async listAssignments(actorParticipantId: string, orgId?: string): Promise<Assignment[]> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const { rows } = orgId === undefined
        ? await db.query<{ record: Assignment }>(
          `SELECT record FROM p04_assignments WHERE lab_id=$1
           ORDER BY created_at, assignment_id`, [this.labId],
        )
        : await db.query<{ record: Assignment }>(
          `SELECT record FROM p04_assignments WHERE lab_id=$1 AND org_id=$2
           ORDER BY created_at, assignment_id`, [this.labId, orgId],
        );
      return rows.map((row) => row.record);
    });
  }

  async listCommitments(actorParticipantId: string, orgId?: string): Promise<Commitment[]> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const { rows } = orgId === undefined
        ? await db.query<{ record: Commitment }>(
          `SELECT record FROM p04_commitments WHERE lab_id=$1
           ORDER BY created_at, commitment_id`, [this.labId],
        )
        : await db.query<{ record: Commitment }>(
          `SELECT record FROM p04_commitments WHERE lab_id=$1 AND org_id=$2
           ORDER BY created_at, commitment_id`, [this.labId, orgId],
        );
      return rows.map((row) => row.record);
    });
  }

  private responsibilityDefinition(record: Responsibility) {
    return {
      owner_participant_id: record.owner_participant_id,
      org_id: record.org_id,
      source: record.source,
      title: record.title,
      recurrence: record.recurrence,
      first_due_at: record.first_due_at,
      response_window_seconds: record.response_window_seconds,
    };
  }

  async scheduleResponsibility(input: ResponsibilityInput): Promise<Responsibility> {
    if (!Value.Check(ResponsibilityInput, input)) throw new P04Error(422, 'invalid_input');
    this.validTime(input.first_due_at);
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'schedule');
      if (prior) {
        return await this.loadResponsibility(db, (prior as Responsibility).responsibility_id)
          ?? prior as Responsibility;
      }
      const owner = this.requireEmployee(await this.requireParticipant(db, input.owner_participant_id));
      if (!localOccurrenceMatches(input.first_due_at, input.recurrence, owner.time_zone)) {
        throw new P04Error(422, 'invalid_due_time');
      }
      const { rows: [existing] } = await db.query<{ record: Responsibility }>(
        `SELECT record FROM p04_responsibilities
         WHERE lab_id=$1 AND source_kind=$2 AND source_ref=$3`,
        [this.labId, input.source.kind, input.source.ref],
      );
      if (existing) {
        const wanted = {
          owner_participant_id: input.owner_participant_id,
          org_id: input.org_id,
          source: input.source,
          title: input.title,
          recurrence: input.recurrence,
          first_due_at: input.first_due_at,
          response_window_seconds: input.response_window_seconds,
        };
        if (canonical(this.responsibilityDefinition(existing.record)) !== canonical(wanted)) {
          throw new P04Error(409, 'responsibility_conflict');
        }
        return existing.record;
      }
      const createdAt = this.now();
      const record: Responsibility = {
        v: '1.0', responsibility_id: randomUUID(), lab_id: this.labId,
        owner_participant_id: owner.participant_id, org_id: input.org_id,
        source: input.source, title: input.title, recurrence: input.recurrence,
        first_due_at: input.first_due_at, next_due_at: input.first_due_at,
        response_window_seconds: input.response_window_seconds,
        revision: 1, created_at: createdAt, updated_at: createdAt,
      };
      if (!Value.Check(Responsibility, record)) throw new P04Error(500, 'invalid_record');
      await db.query(
        `INSERT INTO p04_responsibilities(
          lab_id, responsibility_id, request_id, request_fingerprint, owner_participant_id,
          org_id, source_kind, source_ref, next_due_at, revision, record, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$12)`, [
          this.labId, record.responsibility_id, input.request_id, requestFingerprint,
          record.owner_participant_id, record.org_id, record.source.kind, record.source.ref,
          record.next_due_at, record.revision, JSON.stringify(record), record.created_at,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'responsibility',$2,1,'schedule',NULL,$3,$4,$5,$6::jsonb)`, [
          this.labId, record.responsibility_id, input.request_id, requestFingerprint,
          record.created_at, JSON.stringify(record),
        ],
      );
      return record;
    });
  }

  async tickResponsibilities(): Promise<ResponsibilityTickResult> {
    const checkedAt = this.now();
    const checkedMs = Date.parse(checkedAt);
    return this.tx(async (db) => {
      const { rows } = await db.query<{ record: Responsibility }>(
        `SELECT record FROM p04_responsibilities WHERE lab_id=$1
         ORDER BY created_at, responsibility_id FOR UPDATE`, [this.labId],
      );
      const woken: ResponsibilityObligation[] = [];
      const overdue: ResponsibilityObligation[] = [];
      const outstanding: ResponsibilityObligation[] = [];
      for (const row of rows) {
        const responsibility = row.record;
        const { rows: [activeRow] } = await db.query<{ record: ResponsibilityObligation }>(
          `SELECT record FROM p04_responsibility_obligations
           WHERE lab_id=$1 AND responsibility_id=$2 AND status IN ('outstanding','overdue')
           ORDER BY occurrence_due_at, obligation_id LIMIT 1 FOR UPDATE`,
          [this.labId, responsibility.responsibility_id],
        );
        if (activeRow) {
          let active = activeRow.record;
          if (active.status === 'outstanding' && Date.parse(active.deadline) <= checkedMs) {
            const updated: ResponsibilityObligation = {
              ...active, status: 'overdue', revision: active.revision + 1, updated_at: checkedAt,
            };
            if (!Value.Check(ResponsibilityObligation, updated)) {
              throw new P04Error(500, 'invalid_record');
            }
            await db.query(
              `UPDATE p04_responsibility_obligations
               SET status=$1, revision=$2, record=$3::jsonb, updated_at=$4
               WHERE lab_id=$5 AND obligation_id=$6 AND revision=$7`, [
                updated.status, updated.revision, JSON.stringify(updated), updated.updated_at,
                this.labId, updated.obligation_id, active.revision,
              ],
            );
            await db.query(
              `INSERT INTO p04_work_steps(
                lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
                request_id, request_fingerprint, recorded_at, record)
               VALUES ($1,'obligation',$2,$3,'overdue',NULL,NULL,NULL,$4,$5::jsonb)`, [
                this.labId, updated.obligation_id, updated.revision, checkedAt,
                JSON.stringify(updated),
              ],
            );
            overdue.push(updated);
            active = updated;
          }
          outstanding.push(active);
          continue;
        }
        if (Date.parse(responsibility.next_due_at) > checkedMs) continue;
        const owner = await this.requireParticipant(db, responsibility.owner_participant_id);
        let nextDueAt: string;
        try {
          nextDueAt = nextLocalOccurrence(
            responsibility.next_due_at, responsibility.recurrence, owner.time_zone,
          );
        } catch {
          throw new P04Error(422, 'invalid_local_occurrence');
        }
        const occurrenceDueAt = responsibility.next_due_at;
        const deadline = addSecondsUtc(occurrenceDueAt, responsibility.response_window_seconds);
        const obligationId = randomUUID();
        const obligation: ResponsibilityObligation = {
          v: '1.0', obligation_id: obligationId,
          responsibility_id: responsibility.responsibility_id, lab_id: this.labId,
          owner_participant_id: responsibility.owner_participant_id,
          org_id: responsibility.org_id, source: responsibility.source,
          title: responsibility.title, occurrence_due_at: occurrenceDueAt, deadline,
          status: checkedMs >= Date.parse(deadline) ? 'overdue' : 'outstanding',
          queue_item_id: `qitem-p04-${obligationId}`,
          resolution_ref: null, resolved_at: null, revision: 1,
          created_at: checkedAt, updated_at: checkedAt,
        };
        if (!Value.Check(ResponsibilityObligation, obligation)) {
          throw new P04Error(500, 'invalid_record');
        }
        await db.query(
          `INSERT INTO p04_responsibility_obligations(
            lab_id, obligation_id, responsibility_id, occurrence_due_at, owner_participant_id,
            org_id, status, queue_item_id, revision, record, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$11)`, [
            this.labId, obligation.obligation_id, obligation.responsibility_id,
            obligation.occurrence_due_at, obligation.owner_participant_id, obligation.org_id,
            obligation.status, obligation.queue_item_id, obligation.revision,
            JSON.stringify(obligation), obligation.created_at,
          ],
        );
        await db.query(
          `INSERT INTO p04_work_steps(
            lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
            request_id, request_fingerprint, recorded_at, record)
           VALUES ($1,'obligation',$2,1,'wake',NULL,NULL,NULL,$3,$4::jsonb)`, [
            this.labId, obligation.obligation_id, checkedAt, JSON.stringify(obligation),
          ],
        );
        const updatedResponsibility: Responsibility = {
          ...responsibility, next_due_at: nextDueAt,
          revision: responsibility.revision + 1, updated_at: checkedAt,
        };
        if (!Value.Check(Responsibility, updatedResponsibility)) {
          throw new P04Error(500, 'invalid_record');
        }
        await db.query(
          `UPDATE p04_responsibilities
           SET next_due_at=$1, revision=$2, record=$3::jsonb, updated_at=$4
           WHERE lab_id=$5 AND responsibility_id=$6 AND revision=$7`, [
            updatedResponsibility.next_due_at, updatedResponsibility.revision,
            JSON.stringify(updatedResponsibility), updatedResponsibility.updated_at,
            this.labId, updatedResponsibility.responsibility_id, responsibility.revision,
          ],
        );
        await db.query(
          `INSERT INTO p04_work_steps(
            lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
            request_id, request_fingerprint, recorded_at, record)
           VALUES ($1,'responsibility',$2,$3,'wake',NULL,NULL,NULL,$4,$5::jsonb)`, [
            this.labId, updatedResponsibility.responsibility_id,
            updatedResponsibility.revision, checkedAt, JSON.stringify(updatedResponsibility),
          ],
        );
        woken.push(obligation);
        outstanding.push(obligation);
      }
      return {
        v: '1.0', lab_id: this.labId, checked_at: checkedAt, checked: rows.length,
        woken, overdue, outstanding,
      };
    });
  }

  async resolveResponsibilityObligation(
    input: ResolveResponsibilityObligationInput,
  ): Promise<ResponsibilityObligation> {
    if (!Value.Check(ResolveResponsibilityObligationInput, input)) {
      throw new P04Error(422, 'invalid_input');
    }
    const requestFingerprint = fingerprint(input);
    return this.tx(async (db) => {
      const prior = await this.replay(db, input.request_id, requestFingerprint, 'resolve');
      if (prior) return prior as ResponsibilityObligation;
      const actor = this.requireEmployee(await this.requireParticipant(db, input.actor_participant_id));
      const { rows: [row] } = await db.query<{
        record: ResponsibilityObligation; revision: number; status: string;
      }>(
        `SELECT record, revision, status FROM p04_responsibility_obligations
         WHERE lab_id=$1 AND obligation_id=$2 FOR UPDATE`, [this.labId, input.obligation_id],
      );
      if (!row) throw new P04Error(404, 'obligation_not_found');
      const current = row.record;
      if (current.owner_participant_id !== actor.participant_id) {
        throw new P04Error(403, 'owner_required');
      }
      if (row.status === 'resolved' || current.status === 'resolved') {
        throw new P04Error(409, 'obligation_resolved');
      }
      const resolvedAt = this.now();
      const updated: ResponsibilityObligation = {
        ...current, status: 'resolved', resolution_ref: input.resolution_ref,
        resolved_at: resolvedAt, revision: current.revision + 1, updated_at: resolvedAt,
      };
      if (!Value.Check(ResponsibilityObligation, updated)) {
        throw new P04Error(500, 'invalid_record');
      }
      await db.query(
        `UPDATE p04_responsibility_obligations
         SET status=$1, revision=$2, record=$3::jsonb, updated_at=$4
         WHERE lab_id=$5 AND obligation_id=$6 AND revision=$7`, [
          updated.status, updated.revision, JSON.stringify(updated), updated.updated_at,
          this.labId, updated.obligation_id, current.revision,
        ],
      );
      await db.query(
        `INSERT INTO p04_work_steps(
          lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
          request_id, request_fingerprint, recorded_at, record)
         VALUES ($1,'obligation',$2,$3,'resolve',$4,$5,$6,$7,$8::jsonb)`, [
          this.labId, updated.obligation_id, updated.revision, actor.participant_id,
          input.request_id, requestFingerprint, resolvedAt, JSON.stringify(updated),
        ],
      );
      const responsibility = await this.loadResponsibility(db, current.responsibility_id);
      if (!responsibility) throw new P04Error(404, 'responsibility_not_found');
      const owner = await this.requireParticipant(db, responsibility.owner_participant_id);
      let nextDueAt: string;
      try {
        nextDueAt = firstOccurrenceAfter(
          responsibility.next_due_at, responsibility.recurrence, owner.time_zone, resolvedAt,
        );
      } catch {
        throw new P04Error(422, 'invalid_local_occurrence');
      }
      if (nextDueAt !== responsibility.next_due_at) {
        const advanced: Responsibility = {
          ...responsibility, next_due_at: nextDueAt,
          revision: responsibility.revision + 1, updated_at: resolvedAt,
        };
        if (!Value.Check(Responsibility, advanced)) {
          throw new P04Error(500, 'invalid_record');
        }
        await db.query(
          `UPDATE p04_responsibilities
           SET next_due_at=$1, revision=$2, record=$3::jsonb, updated_at=$4
           WHERE lab_id=$5 AND responsibility_id=$6 AND revision=$7`, [
            advanced.next_due_at, advanced.revision, JSON.stringify(advanced),
            advanced.updated_at, this.labId, advanced.responsibility_id, responsibility.revision,
          ],
        );
        await db.query(
          `INSERT INTO p04_work_steps(
            lab_id, subject_kind, subject_id, revision, operation, actor_participant_id,
            request_id, request_fingerprint, recorded_at, record)
           VALUES ($1,'responsibility',$2,$3,'resolve',NULL,NULL,NULL,$4,$5::jsonb)`, [
            this.labId, advanced.responsibility_id, advanced.revision, resolvedAt,
            JSON.stringify(advanced),
          ],
        );
      }
      return updated;
    });
  }

  async readResponsibility(
    actorParticipantId: string, responsibilityId: string,
  ): Promise<Responsibility> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const responsibility = await this.loadResponsibility(db, responsibilityId);
      if (!responsibility) throw new P04Error(404, 'responsibility_not_found');
      return responsibility;
    });
  }

  async listResponsibilities(actorParticipantId: string): Promise<Responsibility[]> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const { rows } = await db.query<{ record: Responsibility }>(
        `SELECT record FROM p04_responsibilities WHERE lab_id=$1
         ORDER BY created_at, responsibility_id`, [this.labId],
      );
      return rows.map((row) => row.record);
    });
  }

  async readResponsibilityObligation(
    actorParticipantId: string, obligationId: string,
  ): Promise<ResponsibilityObligation> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const obligation = await this.loadObligation(db, obligationId);
      if (!obligation) throw new P04Error(404, 'obligation_not_found');
      return obligation;
    });
  }

  async listResponsibilityObligations(
    actorParticipantId: string, responsibilityId?: string,
  ): Promise<ResponsibilityObligation[]> {
    return this.tx(async (db) => {
      this.requireEmployee(await this.requireParticipant(db, actorParticipantId));
      const { rows } = responsibilityId === undefined
        ? await db.query<{ record: ResponsibilityObligation }>(
          `SELECT record FROM p04_responsibility_obligations WHERE lab_id=$1
           ORDER BY created_at, obligation_id`, [this.labId],
        )
        : await db.query<{ record: ResponsibilityObligation }>(
          `SELECT record FROM p04_responsibility_obligations
           WHERE lab_id=$1 AND responsibility_id=$2
           ORDER BY created_at, obligation_id`, [this.labId, responsibilityId],
        );
      return rows.map((row) => row.record);
    });
  }
}
