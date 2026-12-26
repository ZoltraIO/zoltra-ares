// Durable hosted worker step. All coordination state lives in Postgres: new
// committed observation arrivals are batched by DefenderBatches and every
// persisted nonterminal defender turn is advanced by DefenderTurns. When P03/P08
// configuration is present the worker also advances autonomous defender tool
// turns inside active standing-grant scope and queues due independent rechecks.
// A restart repeats the same tick over the same rows, so no in-process state is
// needed.
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import type { DefenderBatches } from '../../packages/p06/batches.js';
import type { DefenderTurns } from '../../packages/p06/turns.js';
import { recordInquiryChildResult } from '../../packages/p06/inquiries.js';
import type { InquiryTask } from '../../packages/contracts/p06.js';
import { ChatMessageView } from '../../packages/contracts/p10.js';
import { isUtc, Message, type MessagePacket } from '../../packages/contracts/v1.js';
import {
  ApprovalEvidence, StandingGrant, ToolTurnAuthority,
} from '../../packages/contracts/p08.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import { parseTargetRef } from '../../packages/p08/actions.js';
import type { ToolTurns } from '../../packages/p08/tool-turns.js';
import { Rejection } from '../../packages/core/store.js';

export const AUTONOMOUS_TOOL_AGENT_ID = 'lab-defender';
const AUTONOMOUS_RECHECK_DELAY_MS = 30 * 60 * 1000;
const GRANT_VALIDITY_MARGIN_MS = 60 * 1000;

export type WorkerTurnReport = {
  turn_id: string;
  outcome: 'advanced' | 'error';
  status: string | null;
  error?: string;
};

export type WorkerTickReport = {
  lab_id: string;
  at: string;
  sources: string[];
  batches_dispatched: number;
  batch_errors: Array<{ source: string; error: string }>;
  turns: WorkerTurnReport[];
  message_replies: number;
  inquiry_results: number;
  tool_turns_created: number;
  tool_turns: WorkerTurnReport[];
  rechecks_enqueued: number;
};

export type WorkerTickOptions = {
  pool: Pool;
  labId: string;
  turns: DefenderTurns;
  batches: DefenderBatches;
  now?: () => string;
  maxTurns?: number;
  // Optional P08 tool-turn work (requires P03/P08 site config and approval source).
  toolTurns?: ToolTurns;
  approvals?: ApprovalSource;
  enqueueDueRechecks?: () => Promise<number>;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : 'worker_step_failed';
}

type WorkerRunResult = 'ok' | 'error';

function workerTickResult(report: WorkerTickReport): WorkerRunResult {
  return report.batch_errors.length > 0 ||
    report.turns.some((turn) => turn.outcome === 'error') ||
    report.tool_turns.some((turn) => turn.outcome === 'error') ? 'error' : 'ok';
}

// Store only the latest hosted worker tick per lab. The timestamp and outcome
// are recorded from the tick itself (or its thrown error); no in-process state
// survives a restart, and missing rows stay unknown in search freshness.
async function recordWorkerRun(
  pool: Pool, labId: string, at: string, result: WorkerRunResult,
): Promise<void> {
  await pool.query(`
    INSERT INTO hosted_worker_runs (lab_id, last_run_at, last_result)
    VALUES ($1, $2::timestamptz, $3)
    ON CONFLICT (lab_id) DO UPDATE
      SET last_result = CASE WHEN EXCLUDED.last_run_at >= hosted_worker_runs.last_run_at
                             THEN EXCLUDED.last_result ELSE hosted_worker_runs.last_result END,
          last_run_at = GREATEST(hosted_worker_runs.last_run_at, EXCLUDED.last_run_at)`,
  [labId, at, result]);
}

// Sources with committed arrivals that no batch part has claimed yet. Sources
// whose arrivals are already in parts are left to turn polling and gap views.
export async function sourcesAwaitingBatch(pool: Pool, labId: string): Promise<string[]> {
  const { rows } = await pool.query<{ source: string }>(`
    SELECT DISTINCT a.source
    FROM p06_observation_arrivals a
    WHERE a.lab_id=$1 AND NOT EXISTS (
      SELECT 1 FROM p06_batch_part_observations o
      WHERE o.lab_id=a.lab_id AND o.ref=a.ref
    )
    ORDER BY a.source`, [labId]);
  return rows.map((row) => row.source);
}

// Persisted turns that are not terminal yet: never accepted (document null),
// or accepted/running/cancelling, or cancellation requested before terminal.
export async function turnsAwaitingWork(pool: Pool, labId: string, limit = 32): Promise<string[]> {
  const { rows } = await pool.query<{ turn_id: string }>(`
    SELECT turn_id FROM p06_defender_turns
    WHERE lab_id=$1 AND (
      document IS NULL
      OR document->>'status' IN ('accepted', 'running', 'cancelling')
      OR (cancel_requested = true AND COALESCE(document->>'status', '') NOT IN ('cancelled', 'failed', 'completed'))
    )
    ORDER BY packet->>'created_at', turn_id
    LIMIT $2`, [labId, limit]);
  return rows.map((row) => row.turn_id);
}

export async function runWorkerTick(options: WorkerTickOptions): Promise<WorkerTickReport> {
  const now = options.now ?? (() => new Date().toISOString());
  const at = now();
  const report: WorkerTickReport = {
    lab_id: options.labId, at, sources: [], batches_dispatched: 0,
    batch_errors: [], turns: [], message_replies: 0, inquiry_results: 0,
    tool_turns_created: 0, tool_turns: [], rechecks_enqueued: 0,
  };
  try {
    for (const source of await sourcesAwaitingBatch(options.pool, options.labId)) {
      report.sources.push(source);
      try {
        const dispatch = await options.batches.dispatch(source);
        if (dispatch.batch_id) report.batches_dispatched += 1;
      } catch (error) {
        report.batch_errors.push({ source, error: messageOf(error) });
      }
    }
    const limit = options.maxTurns ?? 32;
    for (const turnId of await turnsAwaitingWork(options.pool, options.labId, limit)) {
      try {
        await options.turns.processStoredTurn(options.labId, turnId);
      } catch (error) {
        const { rows: [row] } = await options.pool.query<{ status: string | null }>(
          `SELECT document->>'status' AS status FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2`,
          [options.labId, turnId]).catch(() => ({ rows: [] as Array<{ status: string | null }> }));
        report.turns.push({
          turn_id: turnId, outcome: 'error', status: row?.status ?? null, error: messageOf(error),
        });
        continue;
      }
      const { rows: [row] } = await options.pool.query<{ status: string | null }>(
        `SELECT document->>'status' AS status FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2`,
        [options.labId, turnId]);
      report.turns.push({ turn_id: turnId, outcome: 'advanced', status: row?.status ?? null });
    }
    report.message_replies = await applyMessageReplies(options.pool, options.labId);
    report.inquiry_results = await applyInquiryMessageTurns(options.pool, options.labId);
    if (options.toolTurns) {
      if (options.approvals) {
        const created = await ensureAutonomousToolTurns({
          pool: options.pool, labId: options.labId, toolTurns: options.toolTurns,
          approvals: options.approvals, ...(options.now ? { now: options.now } : {}),
        });
        for (const item of created) {
          if (item.outcome === 'created') report.tool_turns_created += 1;
          else {
            report.tool_turns.push({
              turn_id: item.turn_id, outcome: 'error', status: null,
              ...(item.error ? { error: item.error } : {}),
            });
          }
        }
      }
      for (const turnId of await toolTurnsAwaitingWork(options.pool, options.labId, limit)) {
        try {
          await options.toolTurns.processStoredTurn(options.labId, turnId);
        } catch (error) {
          const { rows: [row] } = await options.pool.query<{ status: string | null }>(
            `SELECT document->>'status' AS status FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2`,
            [options.labId, turnId]).catch(() => ({ rows: [] as Array<{ status: string | null }> }));
          report.tool_turns.push({
            turn_id: turnId, outcome: 'error', status: row?.status ?? null, error: messageOf(error),
          });
          continue;
        }
        const { rows: [row] } = await options.pool.query<{ status: string | null }>(
          `SELECT document->>'status' AS status FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2`,
          [options.labId, turnId]);
        report.tool_turns.push({ turn_id: turnId, outcome: 'advanced', status: row?.status ?? null });
      }
    }
    if (options.enqueueDueRechecks) report.rechecks_enqueued = await options.enqueueDueRechecks();
    await recordWorkerRun(options.pool, options.labId, at, workerTickResult(report));
    return report;
  } catch (error) {
    await recordWorkerRun(options.pool, options.labId, at, 'error').catch(() => undefined);
    throw error;
  }
}

// Persisted P08 tool turns that still need worker attention: never accepted,
// mid-flight, or completed-and-applied with calls not yet recorded.
export async function toolTurnsAwaitingWork(pool: Pool, labId: string, limit = 32): Promise<string[]> {
  const { rows } = await pool.query<{ turn_id: string }>(`
    SELECT t.turn_id FROM p08_tool_turns t
    WHERE t.lab_id=$1 AND (
      t.document IS NULL
      OR t.document->>'status' IN ('accepted', 'running', 'cancelling')
      OR (t.document->>'status' = 'completed' AND t.result->>'state' = 'applied' AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(t.document->'calls') call
        WHERE NOT EXISTS (
          SELECT 1 FROM p08_tool_calls c
          WHERE c.lab_id=t.lab_id AND c.turn_id=t.turn_id AND c.call_id = call->>'call_id'
        )
      ))
    )
    ORDER BY t.packet->>'created_at', t.turn_id
    LIMIT $2`, [labId, limit]);
  return rows.map((row) => row.turn_id);
}

export type AutonomousToolTurnReport = {
  turn_id: string;
  outcome: 'created' | 'error';
  error?: string;
};

// Autonomous defender tool turn creation. The worker, not a member, selects
// open cases that fall inside one active standing grant's single allowed target
// with fresh independent approval evidence and no live or confirmed hold. One
// deterministic turn id per (lab, grant revision, approval ref and revision)
// means repeated ticks never mint duplicates; the defender decides whether any
// tool is called and ARES rechecks authority on dispatch.
export async function ensureAutonomousToolTurns(options: {
  pool: Pool; labId: string; toolTurns: ToolTurns; approvals: ApprovalSource; now?: () => string;
}): Promise<AutonomousToolTurnReport[]> {
  const at = (options.now ?? (() => new Date().toISOString()))();
  const atMs = Date.parse(at);
  if (!isUtc(at) || !Number.isFinite(atMs)) throw new Error('invalid_clock');
  const { rows: grantRows } = await options.pool.query<{
    grant_id: string; revision: number; status: string; grant_body: unknown;
  }>(`SELECT grant_id, revision, status, grant_body FROM p08_authority_grants
      WHERE lab_id=$1 AND status='active'
      ORDER BY updated_at DESC, grant_id DESC`, [options.labId]);
  const reports: AutonomousToolTurnReport[] = [];
  const seenTargets = new Set<string>();
  for (const row of grantRows) {
    if (!Value.Check(StandingGrant, row.grant_body)) continue;
    const grant = row.grant_body;
    if (grant.lab_id !== options.labId || grant.revision !== row.revision ||
        row.status !== 'active' || grant.status !== 'active' || grant.revoked !== null ||
        grant.action !== 'bill.hold' || grant.allowed_targets.length !== 1) continue;
    const targetRef = grant.allowed_targets[0]!;
    if (seenTargets.has(targetRef)) continue;
    const target = parseTargetRef(targetRef);
    if (!target || target.org !== grant.org_id || target.name === 'batch') continue;
    const validFrom = Date.parse(grant.valid_from);
    const validUntil = Date.parse(grant.valid_until);
    if (!Number.isFinite(validFrom) || !Number.isFinite(validUntil) ||
        atMs < validFrom || atMs >= validUntil) continue;
    const recheckMs = Math.min(atMs + AUTONOMOUS_RECHECK_DELAY_MS, validUntil - GRANT_VALIDITY_MARGIN_MS);
    if (!Number.isFinite(recheckMs) || recheckMs <= atMs) continue;
    seenTargets.add(targetRef);
    // Skip a target that already has a live request, a confirmed hold that was
    // not released, or an unresolved hold investigation. A hold released by
    // Finance after a lapse does not block a fresh evidence-bound attempt.
    const { rows: [busy] } = await options.pool.query(`
      SELECT 1 FROM p08_actions h
      WHERE h.lab_id=$1 AND h.capability='bill.hold' AND h.target_ref=$2
        AND (h.status IN ('requested', 'dispatching', 'awaiting_decision')
          OR (h.status IN ('executed', 'partial') AND NOT EXISTS (
            SELECT 1 FROM p08_actions r
            WHERE r.lab_id=h.lab_id AND r.capability='bill.release' AND r.status='executed'
              AND r.target_ref=h.target_ref
              AND r.view->'request'->>'hold_action_id' = h.action_id))
          OR (h.status='needs_investigation'
            AND COALESCE(h.view->>'reason', '') NOT IN ('released_by_finance')))
      LIMIT 1`, [options.labId, targetRef]);
    if (busy) continue;
    const { rows: [caseRow] } = await options.pool.query<{ case_id: string }>(`
      SELECT case_id::text AS case_id FROM cases
      WHERE lab_id=$1 AND status='open' AND org_id=$2 AND native_invoice_id=$3
      ORDER BY case_id LIMIT 1`, [options.labId, target.org, target.name]);
    if (!caseRow) continue;
    let approval: ApprovalEvidence;
    try {
      const raw = await options.approvals.read({ org_id: target.org, invoice_name: target.name });
      if (!raw || !Value.Check(ApprovalEvidence, raw)) continue;
      approval = raw;
    } catch {
      continue;
    }
    if (approval.org_id !== target.org || approval.invoice_name !== target.name ||
        approval.invoice_class !== grant.invoice_class ||
        approval.source_health !== 'healthy' || approval.protected_label ||
        approval.owner_ambiguous) continue;
    const { rows: peerRows } = await options.pool.query<{ peer_ref: string | null }>(`
      SELECT view->'request'->>'peer_ref' AS peer_ref FROM p08_actions
      WHERE lab_id=$1 AND capability='bill.hold' AND target_ref=$2
      ORDER BY created_at DESC, action_id DESC LIMIT 10`, [options.labId, targetRef]);
    let peerName: string | null = null;
    for (const peerRow of peerRows) {
      const peer = peerRow.peer_ref ? parseTargetRef(peerRow.peer_ref) : null;
      if (peer && peer.org === target.org && peer.name !== target.name && peer.name !== 'batch') {
        peerName = peer.name;
        break;
      }
    }
    if (!peerName) continue;
    const authority: ToolTurnAuthority = {
      kind: 'standing_grant_scope', grant, approval,
      target_ref: targetRef,
      expected_target_revision: approval.invoice_revision,
      peer_ref: `${target.org}:ap:${peerName}`,
      peer_name: peerName,
      suggested_recheck_at: new Date(recheckMs).toISOString(),
    };
    if (!Value.Check(ToolTurnAuthority, authority)) continue;
    const turnId = `tt-${createHash('sha256').update(
      `${options.labId}\0${grant.grant_id}\0${grant.revision}\0${approval.approval_ref}\0${approval.invoice_revision}`,
    ).digest('hex').slice(0, 40)}`;
    try {
      const ensured = await options.toolTurns.ensureAutonomousTurn({
        labId: options.labId, caseId: caseRow.case_id, agentId: AUTONOMOUS_TOOL_AGENT_ID,
        turnId, authority,
      });
      if (ensured.created) reports.push({ turn_id: ensured.turnId, outcome: 'created' });
    } catch (error) {
      if (error instanceof Rejection && (error.code === 'case_not_open' || error.code === 'case_not_found')) continue;
      reports.push({ turn_id: turnId, outcome: 'error', error: messageOf(error) });
    }
  }
  return reports;
}

// Persist completed chat message turns into the analyst's private P10 thread.
// Only turns whose conversation thread is the case id (chat) and whose result
// was durably applied are written; the defender output is revalidated against
// the packet identity and ChatMessageView. A deterministic message id and
// request id make repeated ticks idempotent; no write or approval authority is
// carried by the reply.
export async function applyMessageReplies(pool: Pool, labId: string): Promise<number> {
  const { rows } = await pool.query<{
    turn_id: string;
    packet: MessagePacket;
    result: { state?: string; recorded_at?: string; outputs?: unknown[] } | null;
  }>(`
    SELECT t.turn_id, t.packet, t.result
    FROM p06_defender_turns t
    WHERE t.lab_id=$1 AND t.packet->>'kind'='message'
      AND t.result IS NOT NULL AND t.result->>'state'='applied'
      AND t.packet->'conversation'->>'thread_id' = t.packet->>'context_id'
      AND NOT EXISTS (
        SELECT 1 FROM p10_chat_messages m
        WHERE m.lab_id=t.lab_id AND m.request->>'turn_id'=t.turn_id
      )
    ORDER BY t.result->>'recorded_at', t.turn_id LIMIT 32`, [labId]);
  let applied = 0;
  for (const row of rows) {
    const conversation = row.packet.conversation;
    const caseId = row.packet.cases?.[0]?.case_id;
    if (!conversation || !caseId || conversation.thread_id !== row.packet.context_id ||
        caseId !== conversation.thread_id) continue;
    const output = Array.isArray(row.result?.outputs) ? row.result.outputs[0] : undefined;
    if (!output || typeof output !== 'object' || !Value.Check(Message, output)) continue;
    if (output.thread_id !== conversation.thread_id || output.message_id !== conversation.message_id) continue;
    const recordedAt = typeof row.result?.recorded_at === 'string' && isUtc(row.result.recorded_at)
      ? row.result.recorded_at : new Date().toISOString();
    const citations = `\n\nCited records: ${output.evidence_refs.join(', ')}`;
    const room = Math.max(1, 2000 - [...citations].length);
    const body = `${[...output.answer].slice(0, room).join('')}${citations}`;
    const messageId = `msg-${row.turn_id}`;
    const view = {
      v: '1.0' as const, lab_id: labId, message_id: messageId, case_id: caseId,
      thread_case_id: conversation.thread_id, author_id: 'lab-defender', body,
      object_ref: conversation.object_ref, kind: 'message' as const, can_approve: false as const,
      created_at: recordedAt,
    };
    if (!Value.Check(ChatMessageView, view)) continue;
    const request = JSON.stringify({
      kind: 'defender_reply', turn_id: row.turn_id,
      thread_id: conversation.thread_id, message_id: conversation.message_id,
    });
    const { rowCount } = await pool.query(`
      INSERT INTO p10_chat_messages(
        lab_id,message_id,case_id,principal_id,request_id,request,body,recorded_at)
      VALUES ($1,$2,$3::uuid,$4,$5,$6::jsonb,$7::jsonb,$8::timestamptz)
      ON CONFLICT (lab_id, message_id) DO NOTHING`, [
      labId, messageId, caseId, conversation.analyst_id,
      `req-${row.turn_id}`, request, JSON.stringify(view), recordedAt,
    ]);
    if (rowCount) applied += 1;
  }
  return applied;
}

// Apply completed deferred inquiry child turns to pending inquiry questions.
// Each answer is validated through the same closed-world inquiry classifier
// (evidence refs within the task's case refs, no write or authorization keys).
// Failed, cancelled or stale turns record an explicit child_error rejection.
export async function applyInquiryMessageTurns(pool: Pool, labId: string): Promise<number> {
  const { rows } = await pool.query<{
    inquiry_id: string; question_id: string; task: InquiryTask;
    turn_id: string | null;
    document: { status?: string } | null;
    result: { state?: string; outputs?: unknown[] } | null;
  }>(`
    SELECT q.inquiry_id, q.question_id, q.task, t.turn_id, t.document, t.result
    FROM p06_inquiry_questions q
    LEFT JOIN LATERAL (
      SELECT t.turn_id, t.document, t.result
      FROM p06_defender_turns t
      WHERE t.lab_id=q.lab_id AND t.packet->>'kind'='message'
        AND t.packet->'conversation'->>'thread_id'=q.inquiry_id
        AND t.packet->'conversation'->>'message_id'=q.question_id
      ORDER BY t.packet->>'created_at', t.turn_id LIMIT 1
    ) t ON true
    WHERE q.lab_id=$1
      AND NOT EXISTS (
        SELECT 1 FROM p06_inquiry_question_results r
        WHERE r.lab_id=q.lab_id AND r.inquiry_id=q.inquiry_id AND r.question_id=q.question_id
      )
    ORDER BY q.recorded_at, q.inquiry_id, q.ordinal LIMIT 64`, [labId]);
  let recorded = 0;
  for (const row of rows) {
    if (!row.turn_id) continue;
    let raw: unknown = null;
    let forced: 'child_error' | undefined;
    if (row.result?.state === 'applied' && row.document?.status === 'completed') {
      const output = Array.isArray(row.result.outputs) ? row.result.outputs[0] : undefined;
      const candidate = output && typeof output === 'object' ? output as {
        type?: unknown; answer?: unknown; evidence_refs?: unknown;
        thread_id?: unknown; message_id?: unknown;
      } : null;
      if (candidate && candidate.type === 'message' && typeof candidate.answer === 'string' &&
          Array.isArray(candidate.evidence_refs) &&
          candidate.thread_id === row.inquiry_id && candidate.message_id === row.question_id) {
        raw = {
          v: '1.0', lab_id: labId, inquiry_id: row.inquiry_id, question_id: row.question_id,
          evidence_refs: candidate.evidence_refs, finding: candidate.answer,
          uncertainty: 'Defender read-only answer from the scoped case evidence packet; no write, approval or authority was available.',
        };
      } else {
        forced = 'child_error';
      }
    } else if (row.document?.status === 'failed' || row.document?.status === 'cancelled' ||
        (row.document?.status === 'completed' && row.result && row.result.state !== 'applied')) {
      forced = 'child_error';
    } else {
      continue;
    }
    const outcome = await recordInquiryChildResult(pool, labId, row.inquiry_id, row.question_id, raw, forced);
    if (outcome === 'recorded') recorded += 1;
  }
  return recorded;
}
