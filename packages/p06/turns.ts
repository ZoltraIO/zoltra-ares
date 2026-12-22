import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { samplePacket } from '../contracts/fixture.js';
import {
  isUtc, ObservePacket, TurnDocument,
  type CaseSnapshot, type Observation, type SourceRecord,
} from '../contracts/v1.js';
import type {
  DefenderConnection, DefenderStatus, DefenderTurnResult, DefenderTurnView, ObservationTurnRequest,
} from '../contracts/p06.js';
import { Rejection, type Member } from '../core/store.js';

export type DefenderReply = { status: number; body?: unknown };
export type DefenderAdapter = {
  handle(method: 'PUT' | 'GET' | 'DELETE', lab: string, turn: string, body?: unknown):
    DefenderReply | Promise<DefenderReply>;
};

type ObservationRow = { ref: string; record: SourceRecord; received_at: Date };
type CaseRow = {
  case_id: string; revision: number; owner: string; status: CaseSnapshot['status'];
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string;
};
type TurnRow = {
  lab_id: string; turn_id: string; packet: ObservePacket; document: TurnDocument | null;
  result: DefenderTurnResult | null; connection: DefenderConnection; checked_at: Date | null;
};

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

export class DefenderTurns {
  constructor(private readonly options: {
    pool: Pool; adapter?: DefenderAdapter; now?: () => string;
  }) {}

  private get pool(): Pool { return this.options.pool; }
  private get adapter(): DefenderAdapter | undefined { return this.options.adapter; }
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
        throw new AggregateError([error, rollbackError], 'P06 transaction and rollback failed');
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  private async role(db: PoolClient, actor: Member, write = false) {
    const { rows: [membership] } = await db.query<{ role: 'viewer' | 'operator' | 'owner' }>(
      'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 FOR SHARE',
      [actor.labId, actor.principalId],
    );
    if (!membership || (write && membership.role === 'viewer'))
      throw new Rejection(403, 'membership_required');
    return membership.role;
  }

  private async row(db: PoolClient, labId: string, turnId: string, lock = false): Promise<TurnRow | undefined> {
    const { rows: [row] } = await db.query<TurnRow>(`
      SELECT lab_id,turn_id,packet,document,result,connection,checked_at
      FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2${lock ? ' FOR UPDATE' : ''}`,
    [labId, turnId]);
    return row;
  }

  private view(row: TurnRow): DefenderTurnView {
    return {
      v: '1.0', lab_id: row.lab_id, turn_id: row.turn_id, created_at: row.packet.created_at,
      live: false, connection: row.connection,
      checked_at: row.checked_at ? row.checked_at.toISOString() : null,
      packet: row.packet, document: row.document ?? null, result: row.result ?? null,
    };
  }

  private async readView(labId: string, turnId: string): Promise<DefenderTurnView> {
    return this.tx(async (db) => {
      const row = await this.row(db, labId, turnId);
      if (!row) throw new Rejection(404, 'turn_not_found');
      return this.view(row);
    });
  }

  private async markConnection(labId: string, turnId: string, connection: DefenderConnection) {
    await this.tx(async (db) => {
      await db.query(`UPDATE p06_defender_turns SET connection=$3, checked_at=$4
        WHERE lab_id=$1 AND turn_id=$2`, [labId, turnId, connection, this.now()]);
    });
  }

  private validReply(reply: unknown): DefenderReply | null {
    if (!reply || typeof reply !== 'object') return null;
    const candidate = reply as { status?: unknown; body?: unknown };
    if (typeof candidate.status !== 'number' || !Number.isInteger(candidate.status)) return null;
    return { status: candidate.status, body: candidate.body };
  }

  private validDocument(labId: string, turnId: string, packet: ObservePacket, body: unknown): TurnDocument | null {
    if (!Value.Check(TurnDocument, body) || !isUtc(body.updated_at) ||
        body.lab_id !== labId || body.turn_id !== turnId) return null;
    if (body.status !== 'completed') return body;
    const [observation] = packet.observations;
    for (const output of body.outputs) {
      if (output.evidence_refs.some((ref) => ref !== observation.ref)) return null;
      if (!isDeepStrictEqual(output.subject, observation.subject)) return null;
    }
    return body;
  }

  private async stale(db: PoolClient, row: TurnRow): Promise<boolean> {
    const [observation] = row.packet.observations;
    const { rows: [currentObservation] } = await db.query<ObservationRow>(`
      SELECT ref,record,received_at FROM observations WHERE lab_id=$1 AND ref::text=$2`,
    [row.lab_id, observation.ref]);
    if (!currentObservation || !isDeepStrictEqual(observationOf(currentObservation), observation)) return true;
    for (const view of row.packet.cases) {
      const { rows: [currentCase] } = await db.query<CaseRow>(`
        SELECT case_id,revision,owner,status,org_id,source,native_invoice_id,evidence_ref
        FROM cases WHERE lab_id=$1 AND case_id::text=$2`, [row.lab_id, view.case_id]);
      if (!currentCase || !isDeepStrictEqual(snapshotOf(currentCase), view)) return true;
    }
    return false;
  }

  private async recordDocument(labId: string, turnId: string, body: unknown): Promise<boolean> {
    return this.tx(async (db) => {
      const row = await this.row(db, labId, turnId, true);
      if (!row) throw new Rejection(404, 'turn_not_found');
      const document = this.validDocument(labId, turnId, row.packet, body);
      if (!document) return false;
      if (row.document && row.document.status !== 'accepted' &&
          !isDeepStrictEqual(row.document, document)) return false;
      let result = row.result;
      if (document.status === 'completed' && result === null) {
        const value: DefenderTurnResult = {
          state: await this.stale(db, row) ? 'stale' : 'applied',
          outputs: document.outputs,
          recorded_at: this.now(),
        };
        result = value;
      }
      await db.query(`
        UPDATE p06_defender_turns
        SET document=$3, result=$4, connection='connected', checked_at=$5
        WHERE lab_id=$1 AND turn_id=$2`,
      [labId, turnId, JSON.stringify(document), result === null ? null : JSON.stringify(result), this.now()]);
      return true;
    });
  }

  async status(actor: Member): Promise<DefenderStatus> {
    return this.tx(async (db) => {
      await this.role(db, actor, false);
      if (!this.adapter) {
        return { v: '1.0', lab_id: actor.labId, mode: 'manual', live: false,
          connection: 'disconnected', checked_at: null };
      }
      const { rows: [latest] } = await db.query<{ connection: DefenderConnection; checked_at: Date | null }>(`
        SELECT connection,checked_at FROM p06_defender_turns
        WHERE lab_id=$1 ORDER BY checked_at DESC NULLS FIRST, turn_id DESC LIMIT 1`, [actor.labId]);
      return {
        v: '1.0', lab_id: actor.labId, mode: 'fixture', live: false,
        connection: latest?.connection ?? 'unknown',
        checked_at: latest?.checked_at ? latest.checked_at.toISOString() : null,
      };
    });
  }

  async createObservationTurn(actor: Member, request: ObservationTurnRequest): Promise<DefenderTurnView> {
    const created = await this.tx(async (db) => {
      await this.role(db, actor, true);
      // Serialize manual request receipts for this lab, matching the case request convention.
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(request);
      const key = [actor.labId, actor.principalId, request.request_id];
      const { rows: [prior] } = await db.query<TurnRow & { matches: boolean }>(`
        SELECT t.lab_id,t.turn_id,t.packet,t.document,t.result,t.connection,t.checked_at,
               r.request = $4::jsonb AS matches
        FROM p06_defender_turn_requests r
        JOIN p06_defender_turns t ON t.lab_id=r.lab_id AND t.turn_id=r.turn_id
        WHERE r.lab_id=$1 AND r.principal_id=$2 AND r.request_id=$3`, [...key, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return { replay: true as const, view: this.view(prior) };
      }

      const { rows: [observationRow] } = await db.query<ObservationRow>(`
        SELECT ref,record,received_at FROM observations WHERE lab_id=$1 AND ref::text=$2`,
      [actor.labId, request.evidence_ref]);
      if (!observationRow) throw new Rejection(404, 'observation_not_found');
      const observation = observationOf(observationRow);
      const { rows: caseRows } = await db.query<CaseRow>(`
        SELECT case_id,revision,owner,status,org_id,source,native_invoice_id,evidence_ref
        FROM cases
        WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4
          AND evidence_ref=$5::uuid AND status='open'
        ORDER BY case_id`, [actor.labId, observation.subject.org_id, observation.subject.source,
        observation.subject.native_invoice_id, observation.ref]);
      const turnId = `turn-${randomUUID()}`;
      const packet: ObservePacket = {
        ...samplePacket(actor.labId, observation, caseRows.map(snapshotOf)),
        turn_id: turnId,
        created_at: this.now(),
      };
      if (!Value.Check(ObservePacket, packet) || !isUtc(packet.created_at))
        throw new Error('Generated observation packet is invalid');
      await db.query('INSERT INTO p06_defender_turns(lab_id,turn_id,packet) VALUES ($1,$2,$3)',
        [actor.labId, turnId, JSON.stringify(packet)]);
      await db.query(`INSERT INTO p06_defender_turn_requests(lab_id,principal_id,request_id,turn_id,request)
        VALUES ($1,$2,$3,$4,$5)`, [...key, turnId, record]);
      return { replay: false as const, labId: actor.labId, turnId, packet };
    });
    if (created.replay) return created.view;

    if (!this.adapter) {
      await this.markConnection(created.labId, created.turnId, 'disconnected');
      return this.readView(created.labId, created.turnId);
    }
    let reply: unknown;
    try {
      reply = await this.adapter.handle('PUT', created.labId, created.turnId, created.packet);
    } catch {
      await this.markConnection(created.labId, created.turnId, 'disconnected');
      return this.readView(created.labId, created.turnId);
    }
    const parsed = this.validReply(reply);
    if (parsed && (parsed.status === 202 || parsed.status === 200)) {
      if (!(await this.recordDocument(created.labId, created.turnId, parsed.body)))
        await this.markConnection(created.labId, created.turnId, 'unknown');
    } else {
      await this.markConnection(created.labId, created.turnId, 'unknown');
    }
    return this.readView(created.labId, created.turnId);
  }

  async pollTurn(actor: Member, turnId: string): Promise<DefenderTurnView> {
    const current = await this.tx(async (db) => {
      const role = await this.role(db, actor, false);
      const row = await this.row(db, actor.labId, turnId);
      if (!row) throw new Rejection(404, 'turn_not_found');
      return { row, role };
    });
    // Viewer inspection is read-only: return the stored turn without polling or resubmitting.
    if (current.role === 'viewer') return this.view(current.row);
    const row = current.row;
    if (row.document && (row.document.status === 'completed' || row.document.status === 'cancelled'))
      return this.view(row);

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
      if (!(await this.recordDocument(actor.labId, turnId, parsed.body)))
        await this.markConnection(actor.labId, turnId, 'unknown');
      return this.readView(actor.labId, turnId);
    }
    if (parsed?.status === 404 && row.document === null) {
      // Operator/owner recovery: read by ID before resubmitting the same persisted packet.
      try {
        reply = await this.adapter.handle('PUT', actor.labId, turnId, row.packet);
      } catch {
        await this.markConnection(actor.labId, turnId, 'disconnected');
        return this.readView(actor.labId, turnId);
      }
      const retry = this.validReply(reply);
      if (retry && (retry.status === 202 || retry.status === 200)) {
        if (!(await this.recordDocument(actor.labId, turnId, retry.body)))
          await this.markConnection(actor.labId, turnId, 'unknown');
      } else {
        await this.markConnection(actor.labId, turnId, 'unknown');
      }
      return this.readView(actor.labId, turnId);
    }
    await this.markConnection(actor.labId, turnId, 'unknown');
    return this.readView(actor.labId, turnId);
  }
}
