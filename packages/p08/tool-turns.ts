import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  ActionRequestInput, ActionView,
  DefenderCaseTurnsRead, DefenderToolCallView, DefenderToolCatalog, DefenderToolTurnView,
  ToolCallOutcome, ToolTurnAuthority, ToolTurnDocument, ToolTurnPacket, ToolTurnRequest,
  type ActionView as View,
  type CaseContainmentView,
  type DefenderToolDescriptor,
  type ToolCallCommittedAction,
  type ToolCallDecision,
  type ToolCallOutcome as Outcome,
  type ToolCallRequest,
  type ToolCallRequested,
  type ToolConnection,
  type ToolTurnResult,
} from '../contracts/p08.js';
import { isUtc, type CaseSnapshot, type Observation, type SourceRecord } from '../contracts/v1.js';
import { Rejection, type Member } from '../core/store.js';
import type { DefenderAdapter, DefenderReply } from '../p06/turns.js';
import { BoundedActions, parseTargetRef } from './actions.js';
import { AGENT_CALLABLE_TOOLS, defenderTool, toolDescriptor } from './tools.js';

const TURN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

type ObservationRow = { ref: string; record: SourceRecord; received_at: Date };
type CaseRow = {
  case_id: string; revision: number; owner: string; status: CaseSnapshot['status'];
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string;
};
type TurnRow = {
  lab_id: string; turn_id: string; case_id: string; agent_id: string;
  packet: ToolTurnPacket; document: ToolTurnDocument | null;
  result: ToolTurnResult | null; connection: ToolConnection; checked_at: Date | null;
};
type CallRow = { call_id: string; position: number; outcome: unknown };

function isTerminal(document: ToolTurnDocument): boolean {
  return document.status === 'completed' || document.status === 'cancelled' ||
    document.status === 'failed';
}

function observationOf(row: ObservationRow): Observation {
  return { ...row.record, ref: row.ref, received_at: row.received_at.toISOString() };
}

function snapshotOf(row: CaseRow): CaseSnapshot {
  return {
    case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
    scope: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id },
    evidence_refs: [row.evidence_ref], outstanding_action_ids: [],
  };
}

function validCode(value: string | null | undefined): string | null {
  return value && /^[a-z][a-z0-9_]*$/.test(value) ? value : null;
}

function isConfirmedHold(view: View): boolean {
  return (view.request.capability === 'bill.hold' || view.request.capability === 'bill.batch_hold') &&
    (view.status === 'executed' || view.status === 'partial') &&
    view.targets.some((target) => target.outcome === 'held' || target.outcome === 'held_from_readback') &&
    view.protection?.targets.some((target) => target.held) === true;
}

function isConfirmedRelease(view: View): boolean {
  return view.request.capability === 'bill.release' && view.status === 'executed' &&
    view.targets.some((target) =>
      target.outcome === 'released' || target.outcome === 'released_from_readback') &&
    view.release?.confirmed === true;
}

function committedActionOf(view: View): ToolCallCommittedAction {
  const target = view.targets.find((item) =>
    item.outcome === 'held' || item.outcome === 'held_from_readback' ||
    item.outcome === 'released' || item.outcome === 'released_from_readback');
  const checkedAt = view.request.capability === 'bill.release'
    ? (view.release?.checked_at ?? target?.completed_at ?? null)
    : (view.protection?.checked_at ?? target?.completed_at ?? null);
  return {
    source: 'committed_action_record',
    action_id: view.action_id,
    status: view.status,
    reason: validCode(view.reason),
    requested: view.requested,
    authorization: view.authorization,
    targets: view.targets,
    protection: view.protection,
    release: view.release,
    impact: view.impact,
    refused: view.refused,
    checked_at: checkedAt,
    readback_confirmed: view.request.capability === 'bill.release'
      ? isConfirmedRelease(view) : isConfirmedHold(view),
  };
}

// Deterministic caller-scoped request ID, so a retried tool call replays the same agent
// request instead of creating a second action row or a second native attempt.
function toolRequestId(turnId: string, callId: string): string {
  return `tool-${createHash('sha256').update(`${turnId}\0${callId}`).digest('hex').slice(0, 40)}`;
}

export class ToolTurns {
  constructor(private readonly options: {
    pool: Pool; actions: BoundedActions; adapter?: DefenderAdapter; now?: () => string;
  }) {}

  private get pool(): Pool { return this.options.pool; }
  private get adapter(): DefenderAdapter | undefined { return this.options.adapter; }
  private get actions(): BoundedActions { return this.options.actions; }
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
        throw new AggregateError([error, rollbackError], 'P08 tool turn transaction and rollback failed');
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

  private async row(
    db: PoolClient, labId: string, turnId: string, lock = false,
  ): Promise<TurnRow | undefined> {
    const { rows: [row] } = await db.query<TurnRow>(`
      SELECT lab_id,turn_id,case_id::text AS case_id,agent_id,packet,document,result,
             connection,checked_at
      FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2${lock ? ' FOR UPDATE' : ''}`,
    [labId, turnId]);
    return row;
  }

  private async callViews(db: PoolClient, row: TurnRow): Promise<DefenderToolCallView[]> {
    const { rows } = await db.query<CallRow>(`
      SELECT call_id,position,outcome FROM p08_tool_calls
      WHERE lab_id=$1 AND turn_id=$2 ORDER BY position`, [row.lab_id, row.turn_id]);
    const calls: DefenderToolCallView[] = [];
    for (const stored of rows) {
      if (!Value.Check(ToolCallOutcome, stored.outcome)) throw new Error('invalid_tool_call_outcome');
      const outcome = stored.outcome as Outcome;
      let action: ToolCallCommittedAction | null = null;
      if (outcome.action_id !== null) {
        const { rows: [actionRow] } = await db.query<{ view: View }>(`
          SELECT view FROM p08_actions WHERE lab_id=$1 AND action_id=$2`,
        [row.lab_id, outcome.action_id]);
        if (actionRow) {
          if (!Value.Check(ActionView, actionRow.view)) throw new Error('invalid_action_view');
          action = committedActionOf(actionRow.view);
        }
      }
      const view: DefenderToolCallView = { ...outcome, action };
      if (!Value.Check(DefenderToolCallView, view)) throw new Error('invalid_tool_call_view');
      calls.push(view);
    }
    return calls;
  }

  private async buildView(db: PoolClient, row: TurnRow): Promise<DefenderToolTurnView> {
    const calls = await this.callViews(db, row);
    const view: DefenderToolTurnView = {
      v: '1.0', lab_id: row.lab_id, turn_id: row.turn_id, created_at: row.packet.created_at,
      live: false, agent_id: row.agent_id, case_id: row.case_id,
      connection: row.connection,
      checked_at: row.checked_at ? row.checked_at.toISOString() : null,
      packet: row.packet, document: row.document ?? null, result: row.result ?? null, calls,
    };
    if (!Value.Check(DefenderToolTurnView, view)) throw new Error('invalid_tool_turn_view');
    return view;
  }

  private async readView(labId: string, turnId: string): Promise<DefenderToolTurnView> {
    return this.tx(async (db) => {
      const row = await this.row(db, labId, turnId);
      if (!row) throw new Rejection(404, 'turn_not_found');
      return this.buildView(db, row);
    });
  }

  async catalog(actor: Member): Promise<DefenderToolCatalog> {
    return this.tx(async (db) => {
      await this.role(db, actor, false);
      return defenderTool(actor.labId);
    });
  }

  private async markConnectionLocked(
    db: PoolClient, labId: string, turnId: string, connection: ToolConnection,
  ) {
    await db.query(`UPDATE p08_tool_turns SET connection=$3, checked_at=$4
      WHERE lab_id=$1 AND turn_id=$2`, [labId, turnId, connection, this.now()]);
  }

  private async markConnection(labId: string, turnId: string, connection: ToolConnection) {
    await this.tx(async (db) => {
      await this.markConnectionLocked(db, labId, turnId, connection);
    });
  }

  private validReply(reply: unknown): DefenderReply | null {
    if (!reply || typeof reply !== 'object') return null;
    const candidate = reply as { status?: unknown; body?: unknown };
    if (typeof candidate.status !== 'number' || !Number.isInteger(candidate.status)) return null;
    return { status: candidate.status, body: candidate.body };
  }

  private validDocument(
    labId: string, turnId: string, body: unknown,
  ): ToolTurnDocument | null {
    if (!Value.Check(ToolTurnDocument, body) || !isUtc(body.updated_at) ||
        body.lab_id !== labId || body.turn_id !== turnId) return null;
    if (body.status !== 'completed') return body;
    const seen = new Set<string>();
    for (const call of body.calls) {
      if (seen.has(call.call_id)) return null;
      seen.add(call.call_id);
    }
    return body;
  }

  private async stale(db: PoolClient, row: TurnRow): Promise<boolean> {
    const observation = row.packet.observation;
    const { rows: [currentObservation] } = await db.query<ObservationRow>(`
      SELECT ref,record,received_at FROM observations WHERE lab_id=$1 AND ref::text=$2`,
    [row.lab_id, observation.ref]);
    if (!currentObservation || !isDeepStrictEqual(observationOf(currentObservation), observation)) return true;
    const { rows: [currentCase] } = await db.query<CaseRow>(`
      SELECT case_id::text AS case_id,revision,owner,status,org_id,source,
             native_invoice_id,evidence_ref::text AS evidence_ref
      FROM cases WHERE lab_id=$1 AND case_id::text=$2`, [row.lab_id, row.packet.case.case_id]);
    if (!currentCase || !isDeepStrictEqual(snapshotOf(currentCase), row.packet.case)) return true;
    return false;
  }

  private async recordDocumentLocked(
    db: PoolClient, row: TurnRow, body: unknown,
  ): Promise<{ recorded: boolean; apply: boolean }> {
    const document = this.validDocument(row.lab_id, row.turn_id, body);
    if (!document) return { recorded: false, apply: false };
    if (row.document) {
      if (isTerminal(row.document)) {
        if (!isDeepStrictEqual(row.document, document)) return { recorded: false, apply: false };
      } else if (row.document.status === 'cancelling' && document.status === 'accepted') {
        return { recorded: false, apply: false };
      }
    }
    let result = row.result;
    let apply = false;
    if (document.status === 'completed' && result === null) {
      const state = await this.stale(db, row) ? 'stale' : 'applied';
      result = { state, recorded_at: this.now() };
      apply = state === 'applied';
    } else if (document.status === 'failed' && result === null) {
      result = { state: 'failed', recorded_at: this.now() };
    }
    await db.query(`
      UPDATE p08_tool_turns
      SET document=$3, result=$4, connection='connected', checked_at=$5
      WHERE lab_id=$1 AND turn_id=$2`, [
      row.lab_id, row.turn_id, JSON.stringify(document),
      result === null ? null : JSON.stringify(result), this.now(),
    ]);
    return { recorded: true, apply };
  }

  private async recordDocument(
    labId: string, turnId: string, body: unknown,
  ): Promise<{ recorded: boolean; apply: boolean }> {
    return this.tx(async (db) => {
      const row = await this.row(db, labId, turnId, true);
      if (!row) throw new Rejection(404, 'turn_not_found');
      return this.recordDocumentLocked(db, row, body);
    });
  }

  private async sendPutLocked(
    db: PoolClient, row: TurnRow,
  ): Promise<{ recorded: boolean; apply: boolean }> {
    let reply: unknown;
    try {
      reply = await this.adapter!.handle('PUT', row.lab_id, row.turn_id, row.packet);
    } catch {
      await this.markConnectionLocked(db, row.lab_id, row.turn_id, 'disconnected');
      return { recorded: false, apply: false };
    }
    const parsed = this.validReply(reply);
    if (parsed && (parsed.status === 202 || parsed.status === 200)) {
      const result = await this.recordDocumentLocked(db, row, parsed.body);
      if (!result.recorded) await this.markConnectionLocked(db, row.lab_id, row.turn_id, 'unknown');
      return result;
    }
    await this.markConnectionLocked(db, row.lab_id, row.turn_id, 'unknown');
    return { recorded: false, apply: false };
  }

  async createToolTurn(actor: Member, input: unknown): Promise<DefenderToolTurnView> {
    if (!Value.Check(ToolTurnRequest, input)) throw new Rejection(422, 'invalid_tool_turn_request');
    const created = await this.tx(async (db) => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const key = [actor.labId, actor.principalId, input.request_id];
      const { rows: [prior] } = await db.query<TurnRow & { matches: boolean }>(`
        SELECT t.lab_id,t.turn_id,t.case_id::text AS case_id,t.agent_id,t.packet,t.document,
               t.result,t.connection,t.checked_at,r.request = $4::jsonb AS matches
        FROM p08_tool_turn_requests r
        JOIN p08_tool_turns t ON t.lab_id=r.lab_id AND t.turn_id=r.turn_id
        WHERE r.lab_id=$1 AND r.principal_id=$2 AND r.request_id=$3`, [...key, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return { replay: true as const, view: await this.buildView(db, prior) };
      }
      const { rowCount: member } = await db.query(
        'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2',
        [actor.labId, input.agent_id]);
      if (member) throw new Rejection(403, 'agent_is_member');
      const { rows: [caseRow] } = await db.query<CaseRow>(`
        SELECT case_id::text AS case_id,revision,owner,status,org_id,source,
               native_invoice_id,evidence_ref::text AS evidence_ref
        FROM cases WHERE lab_id=$1 AND case_id::text=$2`, [actor.labId, input.case_id]);
      if (!caseRow) throw new Rejection(404, 'case_not_found');
      if (caseRow.status !== 'open') throw new Rejection(409, 'case_not_open');
      const { rows: [observationRow] } = await db.query<ObservationRow>(`
        SELECT ref,record,received_at FROM observations WHERE lab_id=$1 AND ref::text=$2`,
      [actor.labId, caseRow.evidence_ref]);
      if (!observationRow) throw new Rejection(404, 'observation_not_found');
      const observation = observationOf(observationRow);
      const turnId = `turn-${randomUUID()}`;
      const packet: ToolTurnPacket = {
        v: '1.0', lab_id: actor.labId, turn_id: turnId, created_at: this.now(),
        kind: 'tool', commander_id: input.agent_id, context_id: input.case_id,
        authority_revision: 0, case: snapshotOf(caseRow), observation,
        tools: defenderTool(actor.labId).tools, authority: null,
      };
      if (!Value.Check(ToolTurnPacket, packet) || !isUtc(packet.created_at))
        throw new Error('Generated tool turn packet is invalid');
      await db.query(`INSERT INTO p08_tool_turns(lab_id,turn_id,case_id,agent_id,packet)
        VALUES ($1,$2,$3::uuid,$4,$5)`, [
        actor.labId, turnId, input.case_id, input.agent_id, JSON.stringify(packet),
      ]);
      await db.query(`INSERT INTO p08_tool_turn_requests(lab_id,principal_id,request_id,turn_id,request)
        VALUES ($1,$2,$3,$4,$5)`, [...key, turnId, record]);
      return { replay: false as const, labId: actor.labId, turnId };
    });
    if (created.replay) return created.view;

    if (!this.adapter) {
      await this.markConnection(created.labId, created.turnId, 'disconnected');
      return this.readView(created.labId, created.turnId);
    }
    const sent = await this.tx(async (db) => {
      const row = await this.row(db, created.labId, created.turnId, true);
      if (!row) throw new Rejection(404, 'turn_not_found');
      if (row.document && isTerminal(row.document)) return { apply: false };
      return this.sendPutLocked(db, row);
    });
    if (sent.apply) await this.applyPendingCalls(created.labId, created.turnId);
    return this.readView(created.labId, created.turnId);
  }

  // System-driven autonomous tool turn. The caller (hosted worker) already
  // decided the scope key; this persists one immutable packet for that exact
  // deterministic turn id and refuses to mint a second turn for the same key.
  // No member is attributed: the agent must not be a member and the packet
  // carries only scoped evidence plus the closed authority context. The defender
  // decides whether to call any tool; ARES rechecks authority on dispatch.
  async ensureAutonomousTurn(input: {
    labId: string; caseId: string; agentId: string; turnId: string; authority: ToolTurnAuthority;
  }): Promise<{ created: boolean; turnId: string }> {
    if (typeof input.turnId !== 'string' || !TURN_ID_PATTERN.test(input.turnId) ||
        typeof input.agentId !== 'string' || !TURN_ID_PATTERN.test(input.agentId) ||
        typeof input.caseId !== 'string' || !TURN_ID_PATTERN.test(input.caseId) ||
        !Value.Check(ToolTurnAuthority, input.authority)) {
      throw new Rejection(422, 'invalid_tool_turn_request');
    }
    return this.tx(async (db) => {
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [input.labId]);
      const { rows: [existing] } = await db.query<{ turn_id: string }>(
        'SELECT turn_id FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2',
        [input.labId, input.turnId]);
      if (existing) return { created: false, turnId: existing.turn_id };
      const { rowCount: member } = await db.query(
        'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2',
        [input.labId, input.agentId]);
      if (member) throw new Rejection(403, 'agent_is_member');
      const { rows: [caseRow] } = await db.query<CaseRow>(`
        SELECT case_id::text AS case_id,revision,owner,status,org_id,source,
               native_invoice_id,evidence_ref::text AS evidence_ref
        FROM cases WHERE lab_id=$1 AND case_id::text=$2`, [input.labId, input.caseId]);
      if (!caseRow) throw new Rejection(404, 'case_not_found');
      if (caseRow.status !== 'open') throw new Rejection(409, 'case_not_open');
      const { rows: [observationRow] } = await db.query<ObservationRow>(`
        SELECT ref,record,received_at FROM observations WHERE lab_id=$1 AND ref::text=$2`,
      [input.labId, caseRow.evidence_ref]);
      if (!observationRow) throw new Rejection(404, 'observation_not_found');
      const observation = observationOf(observationRow);
      const scope = snapshotOf(caseRow).scope;
      const authority = input.authority;
      if (authority.target_ref !== `${scope.org_id}:ap:${scope.native_invoice_id}` ||
          authority.grant.org_id !== scope.org_id ||
          !authority.grant.allowed_targets.includes(authority.target_ref) ||
          authority.peer_ref !== `${scope.org_id}:ap:${authority.peer_name}` ||
          authority.approval.org_id !== scope.org_id ||
          authority.approval.invoice_name !== scope.native_invoice_id ||
          authority.expected_target_revision !== authority.approval.invoice_revision) {
        throw new Rejection(422, 'invalid_tool_turn_request');
      }
      const packet: ToolTurnPacket = {
        v: '1.0', lab_id: input.labId, turn_id: input.turnId, created_at: this.now(),
        kind: 'tool', commander_id: input.agentId, context_id: input.caseId,
        authority_revision: authority.grant.revision, case: snapshotOf(caseRow),
        observation, tools: defenderTool(input.labId).tools, authority,
      };
      if (!Value.Check(ToolTurnPacket, packet) || !isUtc(packet.created_at))
        throw new Error('Generated tool turn packet is invalid');
      const inserted = await db.query(`
        INSERT INTO p08_tool_turns(lab_id,turn_id,case_id,agent_id,packet)
        VALUES ($1,$2,$3::uuid,$4,$5)
        ON CONFLICT (lab_id, turn_id) DO NOTHING`, [
        input.labId, input.turnId, input.caseId, input.agentId, JSON.stringify(packet),
      ]);
      return { created: (inserted.rowCount ?? 0) > 0, turnId: input.turnId };
    });
  }

  // System-driven durable advance for one stored tool turn: deliver the
  // persisted packet once, record the defender document, and apply completed
  // calls exactly once. Safe to repeat after a crash or restart.
  async processStoredTurn(labId: string, turnId: string): Promise<void> {
    if (typeof turnId !== 'string' || !TURN_ID_PATTERN.test(turnId)) throw new Rejection(404, 'turn_not_found');
    const state = await this.tx(async (db) => {
      const row = await this.row(db, labId, turnId);
      if (!row) throw new Rejection(404, 'turn_not_found');
      if (row.document && isTerminal(row.document)) {
        const apply = row.document.status === 'completed' && row.result?.state === 'applied';
        return { kind: 'done' as const, apply };
      }
      return { kind: 'open' as const, row };
    });
    if (state.kind === 'done') {
      if (state.apply) await this.applyPendingCalls(labId, turnId);
      return;
    }
    const adapter = this.adapter;
    if (!adapter) {
      await this.markConnection(labId, turnId, 'disconnected');
      return;
    }
    let reply: unknown;
    try {
      reply = await adapter.handle('GET', labId, turnId);
    } catch {
      await this.markConnection(labId, turnId, 'disconnected');
      return;
    }
    const parsed = this.validReply(reply);
    if (parsed?.status === 200) {
      const recorded = await this.recordDocument(labId, turnId, parsed.body);
      if (!recorded.recorded) await this.markConnection(labId, turnId, 'unknown');
      if (recorded.apply) await this.applyPendingCalls(labId, turnId);
      return;
    }
    if (parsed?.status === 404 && state.row.document === null) {
      // First delivery: the stored packet was never accepted by the defender.
      const recovered = await this.tx(async (db) => {
        const latest = await this.row(db, labId, turnId, true);
        if (!latest || latest.document !== null) return { apply: false };
        return this.sendPutLocked(db, latest);
      });
      if (recovered.apply) await this.applyPendingCalls(labId, turnId);
      return;
    }
    await this.markConnection(labId, turnId, 'unknown');
  }

  async pollToolTurn(actor: Member, turnId: string): Promise<DefenderToolTurnView> {
    if (typeof turnId !== 'string' || !TURN_ID_PATTERN.test(turnId)) throw new Rejection(404, 'turn_not_found');
    const current = await this.tx(async (db) => {
      const role = await this.role(db, actor, false);
      const row = await this.row(db, actor.labId, turnId);
      if (!row) throw new Rejection(404, 'turn_not_found');
      return { row, role };
    });
    // Viewer inspection is read-only: return the stored turn without polling or applying calls.
    if (current.role === 'viewer') return this.buildViewFromCase(current.row);
    const row = current.row;
    if (row.document && isTerminal(row.document)) {
      await this.applyPendingCalls(actor.labId, turnId);
      return this.readView(actor.labId, turnId);
    }
    if (!this.adapter) {
      await this.markConnection(actor.labId, turnId, 'disconnected');
      return this.readView(actor.labId, turnId);
    }
    let reply: unknown;
    try {
      reply = await this.adapter.handle('GET', actor.labId, turnId);
    } catch {
      await this.markConnection(actor.labId, turnId, 'disconnected');
      return this.readView(actor.labId, turnId);
    }
    const parsed = this.validReply(reply);
    if (parsed?.status === 200) {
      const recorded = await this.recordDocument(actor.labId, turnId, parsed.body);
      if (!recorded.recorded) await this.markConnection(actor.labId, turnId, 'unknown');
      if (recorded.apply) await this.applyPendingCalls(actor.labId, turnId);
      return this.readView(actor.labId, turnId);
    }
    if (parsed?.status === 404 && row.document === null) {
      // Operator recovery: read by ID before resubmitting the same persisted packet.
      const recovered = await this.tx(async (db) => {
        const latest = await this.row(db, actor.labId, turnId, true);
        if (!latest || latest.document !== null) return { apply: false };
        return this.sendPutLocked(db, latest);
      });
      if (recovered.apply) await this.applyPendingCalls(actor.labId, turnId);
      return this.readView(actor.labId, turnId);
    }
    await this.markConnection(actor.labId, turnId, 'unknown');
    return this.readView(actor.labId, turnId);
  }

  private async buildViewFromCase(row: TurnRow): Promise<DefenderToolTurnView> {
    return this.tx(async (db) => this.buildView(db, row));
  }

  private async applyPendingCalls(labId: string, turnId: string): Promise<void> {
    const row = await this.tx(async (db) => {
      const current = await this.row(db, labId, turnId);
      if (!current) throw new Rejection(404, 'turn_not_found');
      return current;
    });
    if (!row.document || row.document.status !== 'completed' ||
        !row.result || row.result.state !== 'applied') return;
    const { rows } = await this.pool.query<{ call_id: string }>(`
      SELECT call_id FROM p08_tool_calls WHERE lab_id=$1 AND turn_id=$2`, [labId, turnId]);
    const done = new Set(rows.map((item) => item.call_id));
    const calls = row.document.calls;
    for (let position = 0; position < calls.length; position += 1) {
      const call = calls[position]!;
      if (done.has(call.call_id)) continue;
      const outcome = await this.executeCall(row, call);
      if (!Value.Check(ToolCallOutcome, outcome)) throw new Error('invalid_tool_call_outcome');
      await this.tx(async (db) => {
        await db.query(`
          INSERT INTO p08_tool_calls(lab_id,turn_id,call_id,position,outcome,recorded_at)
          VALUES ($1,$2,$3,$4,$5::jsonb,$6)
          ON CONFLICT (lab_id, turn_id, call_id) DO NOTHING`, [
          labId, turnId, call.call_id, position, JSON.stringify(outcome), outcome.recorded_at,
        ]);
      });
    }
  }

  private refuse(
    base: { call_id: string; tool: string; agent_id: string; case_id: string },
    reason: string, at: string,
  ): Outcome {
    return {
      ...base, decision: 'denied', reason: validCode(reason) ?? 'tool_denied',
      action_id: null, requested: null, read_result: null, recorded_at: at,
    };
  }

  private async executeCall(row: TurnRow, call: ToolCallRequest): Promise<Outcome> {
    const at = this.now();
    if (!isUtc(at)) throw new Error('invalid_clock');
    const base = {
      call_id: call.call_id, tool: call.tool, agent_id: row.agent_id, case_id: row.case_id,
    };
    if (call.tool === 'bill.release') return this.refuse(base, 'tool_operator_only', at);
    if (!(AGENT_CALLABLE_TOOLS as readonly string[]).includes(call.tool)) {
      return this.refuse(base, 'tool_unsupported', at);
    }
    const descriptor: DefenderToolDescriptor | undefined = toolDescriptor(call.tool);
    if (!descriptor || descriptor.offer !== 'agent_action' || descriptor.actor !== 'defender_agent') {
      return this.refuse(base, 'tool_unsupported', at);
    }
    const input = call.input;
    if (Object.keys(input).some((key) => !descriptor.input_fields.includes(key))) {
      return this.refuse(base, 'tool_input_invalid', at);
    }
    const required: Record<string, readonly string[]> = {
      'bill.read': ['target_ref'],
      'bill.eligibility': ['target_ref'],
      'bill.hold': [
        'target_ref', 'peer_ref', 'expected_target_revision', 'purpose', 'expected_effect',
        'impact', 'undo', 'no_reply', 'recheck_at',
      ],
      'business.status': ['target_ref', 'peer_ref'],
    };
    const fields = required[call.tool]!;
    for (const field of fields) {
      const value = input[field];
      if (typeof value !== 'string' || value.length === 0) {
        return this.refuse(base, 'tool_input_invalid', at);
      }
    }
    const targetRef = input.target_ref as string;
    const target = parseTargetRef(targetRef);
    const scope = row.packet.case.scope;
    if (!target || target.org !== scope.org_id || target.name !== scope.native_invoice_id) {
      return this.refuse(base, 'tool_out_of_scope', at);
    }
    let peerRef: string | null = null;
    if (fields.includes('peer_ref')) {
      peerRef = input.peer_ref as string;
      const peer = parseTargetRef(peerRef);
      if (!peer || peer.org !== scope.org_id || peer.name === target.name || peer.name === 'batch') {
        return this.refuse(base, 'tool_out_of_scope', at);
      }
    }
    if (call.tool === 'bill.read') {
      const readResult = await this.actions.readBillTool(targetRef);
      return {
        ...base, decision: readResult.ok ? 'read' : 'unknown',
        reason: readResult.detail ? validCode(readResult.detail) : null,
        action_id: null, requested: null, read_result: readResult, recorded_at: at,
      };
    }
    if (call.tool === 'bill.eligibility') {
      const result = await this.actions.readEligibilityTool(targetRef);
      return {
        ...base, decision: result.ok ? 'read' : 'unknown',
        reason: result.detail ? validCode(result.detail) : null,
        action_id: null, requested: null, read_result: result, recorded_at: at,
      };
    }
    if (call.tool === 'business.status') {
      const result = await this.actions.businessStatusTool(row.lab_id, row.case_id, targetRef, peerRef!);
      return {
        ...base, decision: result.ok ? 'read' : 'unknown',
        reason: result.detail ? validCode(result.detail) : null,
        action_id: null, requested: null, read_result: result, recorded_at: at,
      };
    }
    // bill.hold: the named tool maps to the existing non-member agent request path.
    const actionInput: ActionRequestInput = {
      v: '1.0', request_id: toolRequestId(row.turn_id, call.call_id),
      expected_case_revision: row.packet.case.revision,
      capability: 'bill.hold', target_ref: targetRef, peer_ref: peerRef!,
      expected_target_revision: input.expected_target_revision as string,
      purpose: input.purpose as string, expected_effect: input.expected_effect as string,
      impact: input.impact as string, undo: input.undo as string,
      no_reply: input.no_reply as string, recheck_at: input.recheck_at as string,
    };
    if (!Value.Check(ActionRequestInput, actionInput) || !isUtc(actionInput.recheck_at)) {
      return this.refuse(base, 'tool_input_invalid', at);
    }
    let actionView: View;
    try {
      actionView = await this.actions.requestAgentAction(
        { labId: row.lab_id, agentId: row.agent_id }, row.case_id, actionInput);
    } catch (error) {
      if (error instanceof Rejection) return this.refuse(base, error.code, at);
      throw error;
    }
    if (!Value.Check(ActionView, actionView)) throw new Error('invalid_action_view');
    const requested: ToolCallRequested = {
      at: actionView.requested.at, by: actionView.requested.by,
      kind: 'agent', action_id: actionView.action_id,
    };
    let decision: ToolCallDecision = 'unknown';
    let reason: string | null = null;
    if (actionView.status === 'awaiting_decision') {
      decision = 'waiting';
      reason = actionView.reason ?? 'agent_requires_member_approval';
    } else if (actionView.status === 'refused' || actionView.status === 'declined') {
      decision = 'denied';
      reason = actionView.reason ?? (actionView.status === 'declined' ? 'declined' : 'action_refused');
    } else if (actionView.authorization?.kind === 'standing_grant' &&
        (actionView.status === 'executed' || actionView.status === 'partial' ||
          actionView.status === 'dispatching')) {
      decision = 'allowed_by_grant';
      if (actionView.status === 'dispatching') reason = actionView.reason ?? 'effect_queued';
    } else if (actionView.authorization?.kind === 'operator_decision' &&
        (actionView.status === 'executed' || actionView.status === 'partial' ||
          actionView.status === 'dispatching')) {
      decision = 'approved_by_operator';
      if (actionView.status === 'dispatching') reason = actionView.reason ?? 'effect_queued';
    } else if (actionView.status === 'executed' || actionView.status === 'partial') {
      reason = 'readback_unconfirmed';
    } else {
      reason = actionView.reason ?? 'action_in_progress';
    }
    return {
      ...base, decision, reason: validCode(reason), action_id: actionView.action_id,
      requested, read_result: null, recorded_at: at,
    };
  }

  async caseTurns(actor: Member, caseId: string): Promise<DefenderCaseTurnsRead> {
    if (typeof caseId !== 'string' || !TURN_ID_PATTERN.test(caseId)) {
      throw new Rejection(404, 'case_not_found');
    }
    return this.tx(async (db) => {
      await this.role(db, actor, false);
      const { rows: [caseRow] } = await db.query<CaseRow>(`
        SELECT case_id::text AS case_id,revision,owner,status,org_id,source,
               native_invoice_id,evidence_ref::text AS evidence_ref
        FROM cases WHERE lab_id=$1 AND case_id::text=$2`, [actor.labId, caseId]);
      if (!caseRow) throw new Rejection(404, 'case_not_found');
      const { rows: turnRows } = await db.query<TurnRow>(`
        SELECT lab_id,turn_id,case_id::text AS case_id,agent_id,packet,document,result,
               connection,checked_at
        FROM p08_tool_turns
        WHERE lab_id=$1 AND case_id=$2::uuid
        ORDER BY packet->>'created_at' ASC, turn_id ASC LIMIT 100`, [actor.labId, caseId]);
      const turns: DefenderToolTurnView[] = [];
      for (const row of turnRows) turns.push(await this.buildView(db, row));

      const { rows: actionRows } = await db.query<{ view: View }>(`
        SELECT view FROM p08_actions
        WHERE lab_id=$1 AND case_id=$2::uuid ORDER BY created_at, action_id`, [actor.labId, caseId]);
      const actions = actionRows.map((row) => {
        if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
        return row.view;
      });
      let containment: CaseContainmentView = {
        source: 'committed_records', confirmed: false, action_id: null,
        checked_at: null, business_health: 'unknown',
      };
      for (let index = actions.length - 1; index >= 0; index -= 1) {
        const hold = actions[index]!;
        if (!isConfirmedHold(hold)) continue;
        const releasedLater = actions.some((candidate) =>
          isConfirmedRelease(candidate) && candidate.request.hold_action_id === hold.action_id &&
          candidate.created_at >= hold.created_at);
        if (releasedLater) continue;
        const holdTarget = hold.targets.find((target) =>
          target.outcome === 'held' || target.outcome === 'held_from_readback');
        containment = {
          source: 'committed_records', confirmed: true, action_id: hold.action_id,
          checked_at: hold.protection?.checked_at ?? holdTarget?.completed_at ?? null,
          business_health: hold.protection?.business_health ?? hold.impact?.business_health ?? 'unknown',
        };
        break;
      }
      const read: DefenderCaseTurnsRead = {
        v: '1.0', lab_id: actor.labId, case_id: caseRow.case_id,
        case: snapshotOf(caseRow), containment, turns,
      };
      if (!Value.Check(DefenderCaseTurnsRead, read)) throw new Error('invalid_case_turns_view');
      return read;
    });
  }
}
