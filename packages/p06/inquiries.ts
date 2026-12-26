import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { isUtc } from '../contracts/v1.js';
import {
  InquiryChildResult, InquiryRequestInput, InquirySynthesisInput,
  type InquiriesRead, type InquiryQuestionView, type InquiryRejectionReason,
  type InquirySynthesisInput as InquirySynthesisInputType,
  type InquirySynthesisView, type InquiryTask, type InquiryView,
} from '../contracts/p06.js';
import { Rejection, type Member } from '../core/store.js';

// Read-only operations only. A child task never receives a write or assignment operation,
// and the adapter boundary rejects any reply that tries to carry one.
const READ_ONLY_OPERATIONS: InquiryTask['available_operations'] = [
  'evidence.read', 'entity.history', 'bill.read', 'bill.eligibility', 'business.status',
];

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

// Closed-world validation runs first; these key sets classify an otherwise invalid reply
// into an explicit refusal reason without storing the raw payload.
const AUTHORIZATION_KEYS = new Set([
  'authorized', 'authorize', 'authorization', 'permission', 'permissions', 'approval',
  'approvals', 'approve', 'approved', 'grant', 'grants', 'decision', 'capability',
  'capabilities', 'allowed', 'permit', 'policy', 'policy_change', 'role', 'roles',
]);
const WRITE_KEYS = new Set([
  'operation', 'operations', 'action', 'actions', 'write', 'writes', 'effect', 'effects',
  'business_effect', 'assignment', 'assignment_id', 'assign', 'queue', 'queue_item',
  'qitem', 'staff_ask', 'tool', 'tools', 'available_operations', 'execute', 'execution',
  'dispatch', 'hold', 'release', 'mutation', 'mutate', 'update', 'delete', 'create',
]);

type InquiryRow = {
  inquiry_id: string; case_id: string; case_refs: string[];
  recorded_by: string; recorded_at: Date;
};
type QuestionRow = {
  ordinal: number; question_id: string; question: string; task: InquiryTask;
  recorded_at: Date;
};
type ResultRow = {
  question_id: string; status: 'completed' | 'rejected';
  result: InquiryChildResult | null; rejection_reason: string | null;
  recorded_at: Date;
};
type SynthesisRow = {
  synthesis_id: string; case_refs: string[]; question_ids: string[];
  synthesis: string; input: InquirySynthesisInputType;
  recorded_by: string; recorded_at: Date;
};
type ChildOutcome =
  | { status: 'completed'; result: InquiryChildResult }
  | { status: 'rejected'; reason: InquiryRejectionReason };

export type InquiryChildContext = { analystId: string };
// Stored provenance for an accepted answer. Only the trusted server
// composition that produces the answer may declare it; it is never read from
// an answer payload, a turn commander_id or lab configuration.
export type InquiryAnswerSource = 'zoltra' | 'ares';
export type InquiryChildAdapter = {
  run(task: InquiryTask, context?: InquiryChildContext): Promise<unknown>;
  // Optional deferred child seam: submit persists child work (for example a
  // durable defender message turn) without answering inside the operator
  // request. Questions stay pending until a worker records each result.
  submit?: (task: InquiryTask, context: InquiryChildContext) => Promise<void>;
  // Optional producer declaration for answers returned by `run`. Accepted
  // results store it with the result row; an undeclared child leaves the
  // stored source null (unknown).
  answerSource?: InquiryAnswerSource;
};

export type InquiriesOptions = {
  pool: Pool;
  aresLabId: string;
  child: InquiryChildAdapter;
  now?: () => string;
};

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

export function classifyInquiryChildResult(task: InquiryTask, raw: unknown): ChildOutcome {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return { status: 'rejected', reason: 'invalid_result' };
  const keys = Object.keys(raw as Record<string, unknown>).map((key) => key.toLowerCase());
  if (keys.some((key) => AUTHORIZATION_KEYS.has(key)))
    return { status: 'rejected', reason: 'authorization_not_allowed' };
  if (keys.some((key) => WRITE_KEYS.has(key)))
    return { status: 'rejected', reason: 'write_not_allowed' };
  if (!Value.Check(InquiryChildResult, raw))
    return { status: 'rejected', reason: 'invalid_result' };
  if (raw.v !== task.v || raw.lab_id !== task.lab_id ||
    raw.inquiry_id !== task.inquiry_id || raw.question_id !== task.question_id)
    return { status: 'rejected', reason: 'invalid_result' };
  if (raw.evidence_refs.some((ref) => !task.case_refs.includes(ref)))
    return { status: 'rejected', reason: 'evidence_ref_out_of_case' };
  return { status: 'completed', result: raw };
}

// Worker composition step for a deferred inquiry child: validate one child
// answer against the immutable task packet and record it once without storing
// any raw hostile payload. A caller-supplied `child_error` records a failed or
// stale child attempt without an answer. Deferred defender turns carry no
// proven producer for the exact answer (the turn contract records only the
// configured commander_id), so accepted deferred results leave answer_source
// null (unknown) with no inference.
export async function recordInquiryChildResult(
  pool: Pool, labId: string, inquiryId: string, questionId: string, raw: unknown,
  forcedReason?: InquiryRejectionReason,
): Promise<'recorded' | 'exists'> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    const { rows: [question] } = await db.query<{ task: InquiryTask }>(`
      SELECT task FROM p06_inquiry_questions
      WHERE lab_id=$1 AND inquiry_id=$2 AND question_id=$3`, [labId, inquiryId, questionId]);
    if (!question) {
      await db.query('COMMIT');
      return 'exists';
    }
    const { rows: [prior] } = await db.query(`
      SELECT 1 FROM p06_inquiry_question_results
      WHERE lab_id=$1 AND inquiry_id=$2 AND question_id=$3`, [labId, inquiryId, questionId]);
    if (prior) {
      await db.query('COMMIT');
      return 'exists';
    }
    const outcome: ChildOutcome = forcedReason
      ? { status: 'rejected', reason: forcedReason }
      : classifyInquiryChildResult(question.task, raw);
    if (outcome.status === 'completed') {
      await db.query(`
        INSERT INTO p06_inquiry_question_results(
          lab_id,inquiry_id,question_id,status,result,rejection_reason)
        VALUES ($1,$2,$3,'completed',$4,NULL)
        ON CONFLICT (lab_id,inquiry_id,question_id) DO NOTHING`,
      [labId, inquiryId, questionId, JSON.stringify(outcome.result)]);
    } else {
      await db.query(`
        INSERT INTO p06_inquiry_question_results(
          lab_id,inquiry_id,question_id,status,result,rejection_reason)
        VALUES ($1,$2,$3,'rejected',NULL,$4)
        ON CONFLICT (lab_id,inquiry_id,question_id) DO NOTHING`,
      [labId, inquiryId, questionId, outcome.reason]);
    }
    await db.query('COMMIT');
    return 'recorded';
  } catch (error) {
    try { await db.query('ROLLBACK'); }
    catch (rollbackError) {
      discard = true;
      throw new AggregateError([error, rollbackError], 'P06 inquiry result transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

export class Inquiries {
  constructor(private readonly options: InquiriesOptions) {
    if (!options || typeof options !== 'object' ||
      typeof options.aresLabId !== 'string' || !ID_PATTERN.test(options.aresLabId) ||
      !options.child || typeof options.child.run !== 'function') {
      throw new Error('invalid_inquiry_config');
    }
    const source: unknown = options.child.answerSource;
    if (source !== undefined && source !== 'zoltra' && source !== 'ares') {
      throw new Error('invalid_inquiry_config');
    }
  }

  private get pool(): Pool { return this.options.pool; }
  private get child(): InquiryChildAdapter { return this.options.child; }

  private timestamp(): string {
    const raw = this.options.now ? this.options.now() : new Date().toISOString();
    if (!isUtc(raw)) throw new Error('Invalid inquiry recorded_at');
    return new Date(raw).toISOString();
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
        throw new AggregateError([error, rollbackError], 'P06 inquiries transaction and rollback failed');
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

  private synthesisView(row: SynthesisRow): InquirySynthesisView {
    return {
      synthesis_id: row.synthesis_id,
      case_refs: row.case_refs,
      question_ids: row.question_ids,
      synthesis: row.synthesis,
      recorded_by: row.recorded_by,
      recorded_at: row.recorded_at.toISOString(),
    };
  }

  private async view(db: PoolClient, labId: string, inquiryId: string): Promise<InquiryView> {
    const { rows: [inquiry] } = await db.query<InquiryRow>(`
      SELECT inquiry_id, case_id::text AS case_id, case_refs, recorded_by, recorded_at
      FROM p06_inquiries WHERE lab_id=$1 AND inquiry_id=$2`, [labId, inquiryId]);
    if (!inquiry) throw new Rejection(404, 'inquiry_not_found');
    const { rows: questions } = await db.query<QuestionRow>(`
      SELECT ordinal, question_id, question, task, recorded_at
      FROM p06_inquiry_questions
      WHERE lab_id=$1 AND inquiry_id=$2 ORDER BY ordinal`, [labId, inquiryId]);
    const { rows: results } = await db.query<ResultRow>(`
      SELECT question_id, status, result, rejection_reason, recorded_at
      FROM p06_inquiry_question_results
      WHERE lab_id=$1 AND inquiry_id=$2`, [labId, inquiryId]);
    const { rows: [synthesis] } = await db.query<SynthesisRow>(`
      SELECT synthesis_id, case_refs, question_ids, synthesis, input, recorded_by, recorded_at
      FROM p06_inquiry_syntheses WHERE lab_id=$1 AND inquiry_id=$2`, [labId, inquiryId]);
    const resultByQuestion = new Map(results.map((row) => [row.question_id, row]));
    const questionViews: InquiryQuestionView[] = questions.map((row) => {
      const result = resultByQuestion.get(row.question_id);
      if (!result) {
        return {
          question_id: row.question_id, question: row.question, task: row.task,
          status: 'pending', result: null, rejection: null,
        };
      }
      if (result.status === 'completed') {
        return {
          question_id: row.question_id, question: row.question, task: row.task,
          status: 'completed', result: result.result, rejection: null,
        };
      }
      return {
        question_id: row.question_id, question: row.question, task: row.task,
        status: 'rejected', result: null,
        rejection: {
          reason: result.rejection_reason as InquiryRejectionReason,
          recorded_at: result.recorded_at.toISOString(),
        },
      };
    });
    return {
      inquiry_id: inquiry.inquiry_id,
      case_id: inquiry.case_id,
      case_refs: inquiry.case_refs,
      status: synthesis ? 'synthesized' : 'pending',
      questions: questionViews,
      synthesis: synthesis ? this.synthesisView(synthesis) : null,
      recorded_by: inquiry.recorded_by,
      recorded_at: inquiry.recorded_at.toISOString(),
    };
  }

  // In-process inquiry intake only: commits the inquiry and read-only child task packets
  // before dispatching every question to the injected child adapter in parallel. A replay
  // returns the stored view without dispatching children again.
  async start(actor: Member, input: unknown): Promise<InquiryView> {
    if (!Value.Check(InquiryRequestInput, input))
      throw new Rejection(422, 'invalid_inquiry_request');
    const questionIds = input.questions.map((question) => question.question_id);
    if (new Set(questionIds).size !== questionIds.length)
      throw new Rejection(422, 'invalid_inquiry_request');
    const questionTexts = input.questions.map((question) => question.question.trim());
    if (new Set(questionTexts).size !== questionTexts.length)
      throw new Rejection(422, 'invalid_inquiry_request');
    const recordedAt = this.timestamp();
    const prepared = await this.tx(async (db) => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<{ inquiry_id: string; matches: boolean }>(`
        SELECT inquiry_id, request=$4::jsonb AS matches FROM p06_inquiries
        WHERE lab_id=$1 AND recorded_by=$2 AND request_id=$3`,
      [actor.labId, actor.principalId, input.request_id, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return { replay: true as const, view: await this.view(db, actor.labId, prior.inquiry_id) };
      }
      const { rows: [caseRow] } = await db.query<{ case_id: string; evidence_ref: string }>(`
        SELECT case_id::text AS case_id, evidence_ref::text AS evidence_ref FROM cases
        WHERE lab_id=$1 AND case_id::text=$2`, [actor.labId, input.case_id]);
      if (!caseRow) throw new Rejection(404, 'case_not_found');
      const caseRefs = [caseRow.evidence_ref];
      const inquiryId = `inquiry-${randomUUID()}`;
      await db.query(`
        INSERT INTO p06_inquiries(
          lab_id,inquiry_id,request_id,case_id,case_refs,request,recorded_by,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
        actor.labId, inquiryId, input.request_id, input.case_id,
        JSON.stringify(caseRefs), record, actor.principalId, recordedAt,
      ]);
      const tasks: InquiryTask[] = [];
      for (const [ordinal, spec] of input.questions.entries()) {
        const task: InquiryTask = {
          v: '1.0', lab_id: actor.labId, inquiry_id: inquiryId,
          case_id: input.case_id, question_id: spec.question_id, question: spec.question,
          case_refs: caseRefs,
          available_operations: [...READ_ONLY_OPERATIONS],
          expected_response: 'read_only_finding',
        };
        tasks.push(task);
        await db.query(`
          INSERT INTO p06_inquiry_questions(
            lab_id,inquiry_id,ordinal,question_id,question,task,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
          actor.labId, inquiryId, ordinal, spec.question_id, spec.question,
          JSON.stringify(task), recordedAt,
        ]);
      }
      return { replay: false as const, inquiryId, tasks };
    });
    if (prepared.replay) return prepared.view;

    const context: InquiryChildContext = { analystId: actor.principalId };
    if (this.child.submit) {
      const submit = this.child.submit.bind(this.child);
      const failed: Array<{ task: InquiryTask; reason: InquiryRejectionReason }> = [];
      await Promise.all(prepared.tasks.map(async (task) => {
        try {
          await submit(task, context);
        } catch {
          failed.push({ task, reason: 'child_error' });
        }
      }));
      if (failed.length) {
        await this.tx(async (db) => {
          await this.role(db, actor, true);
          for (const { task, reason } of failed) {
            await db.query(`
              INSERT INTO p06_inquiry_question_results(
                lab_id,inquiry_id,question_id,status,result,rejection_reason)
              VALUES ($1,$2,$3,'rejected',NULL,$4)
              ON CONFLICT (lab_id,inquiry_id,question_id) DO NOTHING`,
            [actor.labId, prepared.inquiryId, task.question_id, reason]);
          }
        });
      }
      return this.tx((db) => this.view(db, actor.labId, prepared.inquiryId));
    }

    const answerSource: InquiryAnswerSource | null =
      this.child.answerSource === 'zoltra' || this.child.answerSource === 'ares'
        ? this.child.answerSource : null;
    const outcomes = await Promise.all(prepared.tasks.map(async (task) => {
      try {
        return { task, outcome: classifyInquiryChildResult(task, await this.child.run(task, context)) };
      } catch {
        return {
          task, outcome: { status: 'rejected' as const, reason: 'child_error' as const },
        };
      }
    }));
    await this.tx(async (db) => {
      await this.role(db, actor, true);
      for (const { task, outcome } of outcomes) {
        if (outcome.status === 'completed') {
          await db.query(`
            INSERT INTO p06_inquiry_question_results(
              lab_id,inquiry_id,question_id,status,result,rejection_reason,answer_source)
            VALUES ($1,$2,$3,'completed',$4,NULL,$5)`, [
            actor.labId, prepared.inquiryId, task.question_id,
            JSON.stringify(outcome.result), answerSource,
          ]);
        } else {
          await db.query(`
            INSERT INTO p06_inquiry_question_results(
              lab_id,inquiry_id,question_id,status,result,rejection_reason)
            VALUES ($1,$2,$3,'rejected',NULL,$4)`, [
            actor.labId, prepared.inquiryId, task.question_id, outcome.reason,
          ]);
        }
      }
    });
    return this.tx((db) => this.view(db, actor.labId, prepared.inquiryId));
  }

  // In-process parent synthesis intake only: requires every question terminal, at least two
  // completed results, and the exact same case references plus completed question IDs.
  async recordSynthesis(actor: Member, input: unknown): Promise<InquirySynthesisView> {
    if (!Value.Check(InquirySynthesisInput, input))
      throw new Rejection(422, 'invalid_inquiry_synthesis');
    const recordedAt = this.timestamp();
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<SynthesisRow & { matches: boolean }>(`
        SELECT synthesis_id, case_refs, question_ids, synthesis, input, recorded_by, recorded_at,
               input=$4::jsonb AS matches
        FROM p06_inquiry_syntheses
        WHERE lab_id=$1 AND recorded_by=$2 AND request_id=$3`,
      [actor.labId, actor.principalId, input.request_id, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return this.synthesisView(prior);
      }
      const { rows: [inquiry] } = await db.query<InquiryRow>(`
        SELECT inquiry_id, case_id::text AS case_id, case_refs, recorded_by, recorded_at
        FROM p06_inquiries WHERE lab_id=$1 AND inquiry_id=$2`, [actor.labId, input.inquiry_id]);
      if (!inquiry) throw new Rejection(404, 'inquiry_not_found');
      if (inquiry.case_id !== input.case_id)
        throw new Rejection(422, 'inquiry_case_mismatch');
      if (!sameIdSet(inquiry.case_refs, input.case_refs))
        throw new Rejection(422, 'case_refs_mismatch');
      const existing = await db.query(
        'SELECT 1 FROM p06_inquiry_syntheses WHERE lab_id=$1 AND inquiry_id=$2',
        [actor.labId, inquiry.inquiry_id]);
      if (existing.rowCount) throw new Rejection(409, 'inquiry_already_synthesized');
      const { rows: questionRows } = await db.query<{ question_id: string }>(`
        SELECT question_id FROM p06_inquiry_questions
        WHERE lab_id=$1 AND inquiry_id=$2`, [actor.labId, inquiry.inquiry_id]);
      const { rows: resultRows } = await db.query<{ question_id: string; status: string }>(`
        SELECT question_id, status FROM p06_inquiry_question_results
        WHERE lab_id=$1 AND inquiry_id=$2`, [actor.labId, inquiry.inquiry_id]);
      const terminal = new Map(resultRows.map((row) => [row.question_id, row.status]));
      if (questionRows.some((row) => !terminal.has(row.question_id)))
        throw new Rejection(409, 'inquiry_still_pending');
      const completed = questionRows
        .filter((row) => terminal.get(row.question_id) === 'completed')
        .map((row) => row.question_id);
      if (completed.length < 2)
        throw new Rejection(409, 'insufficient_inquiry_results');
      if (!sameIdSet(completed, input.question_ids))
        throw new Rejection(422, 'question_refs_mismatch');
      const synthesisId = `synthesis-${randomUUID()}`;
      const { rows: [inserted] } = await db.query<SynthesisRow>(`
        INSERT INTO p06_inquiry_syntheses(
          lab_id,inquiry_id,synthesis_id,request_id,case_id,case_refs,question_ids,
          synthesis,input,recorded_by,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        RETURNING synthesis_id, case_refs, question_ids, synthesis, input, recorded_by, recorded_at`, [
        actor.labId, inquiry.inquiry_id, synthesisId, input.request_id, input.case_id,
        JSON.stringify(input.case_refs), JSON.stringify(input.question_ids),
        input.synthesis, record, actor.principalId, recordedAt,
      ]);
      return this.synthesisView(inserted);
    });
  }

  async inquiriesForCase(actor: Member, caseId: string): Promise<InquiriesRead> {
    return this.tx(async (db) => {
      await this.role(db, actor, false);
      const current = await db.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [actor.labId, caseId]);
      if (!current.rowCount) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<{ inquiry_id: string }>(`
        SELECT inquiry_id FROM p06_inquiries
        WHERE lab_id=$1 AND case_id::text=$2
        ORDER BY recorded_at, inquiry_id`, [actor.labId, caseId]);
      const inquiries: InquiryView[] = [];
      for (const row of rows) inquiries.push(await this.view(db, actor.labId, row.inquiry_id));
      return { v: '1.0', case_id: caseId, inquiries };
    });
  }
}
