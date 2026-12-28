import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  isUtc, ObservePacket,
  type CaseFinding, type Observation, type ObserveGap, type PacketCase, type SourceRecord,
} from '../contracts/v1.js';
import type { DefenderSourceBatchView, DefenderTurnView } from '../contracts/p06.js';
import { Rejection, type Member } from '../core/store.js';
import type { DefenderTurns } from './turns.js';
import {
  caseSnapshotOf, loadCaseFindings, packetCaseOf, snapshotOf,
  type CaseFindingsSnapshot, type CaseSnapshotRow,
} from './packet-cases.js';

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const MAX_OBSERVATIONS_PER_TURN = 20;
const DEFAULT_MAX_PACKET_BYTES = 65536;
const COMMANDER_ID = 'example-defender';
const CONTEXT_ID = 'fixture-context';
const PROBE_BATCH_ID = 'batch-00000000-0000-0000-0000-000000000000';
const PROBE_TURN_ID = 'turn-00000000-0000-0000-0000-000000000000';

type ArrivalRow = { arrival_seq: number; ref: string; observation: Observation };
type ArrivalQueryRow = { arrival_seq: string; ref: string; record: SourceRecord; received_at: Date };
type OpenCaseRow = CaseSnapshotRow & { findings: CaseFinding[] };
type PartState = 'applied' | 'stale' | 'failed' | 'cancelled' | 'pending';
type GapState = PartState | 'blocked' | 'self';
type PreparedPart = {
  turnId: string; part: number; slice: ArrivalRow[]; packet: ObservePacket;
  snapshot: CaseFindingsSnapshot;
};

export type DefenderBatchPartDispatch = {
  turn_id: string; part: number; parts: number;
  first_seq: number; last_seq: number; through_seq: number;
  packet: ObservePacket; view: DefenderTurnView;
};

export type DefenderBatchDispatch = {
  v: '1.0'; lab_id: string; source: string;
  batch_id: string | null;
  cursor_seq: number; through_seq: number;
  parts: DefenderBatchPartDispatch[];
  gaps: ObserveGap[];
};

export type DefenderBatchesOptions = {
  pool: Pool; turns: DefenderTurns; labId: string;
  now?: () => string;
  maxObservationsPerTurn?: number;
  maxPacketBytes?: number;
  commanderId?: string;
  contextId?: string;
};

function observationOf(row: ArrivalQueryRow): Observation {
  return { ...row.record, ref: row.ref, received_at: row.received_at.toISOString() };
}

function partStateOf(document: unknown, result: unknown): PartState {
  const storedResult = result as { state?: unknown } | null;
  if (storedResult?.state === 'applied') return 'applied';
  if (storedResult?.state === 'stale') return 'stale';
  const storedDocument = document as { status?: unknown } | null;
  if (storedDocument?.status === 'failed') return 'failed';
  if (storedDocument?.status === 'cancelled') return 'cancelled';
  return 'pending';
}

function matchingCaseRows(rows: ArrivalRow[], cases: OpenCaseRow[]): OpenCaseRow[] {
  const matched = new Map<string, OpenCaseRow>();
  for (const row of rows) {
    for (const entry of cases) {
      if (entry.evidence_ref !== row.ref ||
          entry.org_id !== row.observation.subject.org_id ||
          entry.source !== row.observation.subject.source ||
          entry.native_invoice_id !== row.observation.subject.native_invoice_id) continue;
      if (!matched.has(entry.case_id)) matched.set(entry.case_id, entry);
    }
  }
  return [...matched.values()].sort((a, b) => a.case_id.localeCompare(b.case_id));
}

function matchingCases(
  rows: ArrivalRow[], cases: OpenCaseRow[], withFindings = false,
): PacketCase[] {
  return matchingCaseRows(rows, cases).map((entry) =>
    withFindings ? packetCaseOf(entry, entry.findings) : caseSnapshotOf(entry));
}

// Durable committed-arrival batching for one bound ARES lab. This is an in-process
// worker-shaped seam: dispatch() selects committed observations by lab arrival position,
// freezes an upper bound, splits only between observations, persists immutable part turns
// before adapter dispatch and advances the per-source contiguous cursor only when a
// part's result is durably applied. No background worker, listener or network client.
export class DefenderBatches {
  private readonly pool: Pool;
  private readonly turns: DefenderTurns;
  private readonly labId: string;
  private readonly maxObservationsPerTurn: number;
  private readonly maxPacketBytes: number;

  constructor(options: DefenderBatchesOptions) {
    if (typeof options.labId !== 'string' || !ID_PATTERN.test(options.labId))
      throw new Error('invalid_batch_config');
    const maxObservationsPerTurn = options.maxObservationsPerTurn ?? MAX_OBSERVATIONS_PER_TURN;
    const maxPacketBytes = options.maxPacketBytes ?? DEFAULT_MAX_PACKET_BYTES;
    if (!Number.isInteger(maxObservationsPerTurn) || maxObservationsPerTurn < 1 ||
        maxObservationsPerTurn > MAX_OBSERVATIONS_PER_TURN ||
        !Number.isInteger(maxPacketBytes) || maxPacketBytes < 1)
      throw new Error('invalid_batch_config');
    this.pool = options.pool;
    this.turns = options.turns;
    this.labId = options.labId;
    this.maxObservationsPerTurn = maxObservationsPerTurn;
    this.maxPacketBytes = maxPacketBytes;
    const commanderId = options.commanderId ?? COMMANDER_ID;
    const contextId = options.contextId ?? CONTEXT_ID;
    if (!ID_PATTERN.test(commanderId) || !ID_PATTERN.test(contextId))
      throw new Error('invalid_batch_config');
    this.commanderId = commanderId;
    this.contextId = contextId;
    this.now = options.now ? options.now : () => new Date().toISOString();
  }

  private readonly now: () => string;
  private readonly commanderId: string;
  private readonly contextId: string;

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
        throw new AggregateError([error, rollbackError], 'P06 batch transaction and rollback failed');
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  private async readCursor(db: PoolClient, source: string): Promise<number> {
    const { rows: [row] } = await db.query<{ cursor_seq: string }>(
      'SELECT cursor_seq::text AS cursor_seq FROM p06_source_cursors WHERE lab_id=$1 AND source=$2',
      [this.labId, source]);
    return row ? Number(row.cursor_seq) : 0;
  }

  private async readThroughSeq(db: PoolClient): Promise<number> {
    const { rows: [row] } = await db.query<{ through_seq: string }>(
      `SELECT COALESCE(MAX(arrival_seq),0)::text AS through_seq
       FROM p06_observation_arrivals WHERE lab_id=$1`, [this.labId]);
    return Number(row.through_seq);
  }

  private async readArrivals(db: PoolClient, source: string): Promise<ArrivalRow[]> {
    const { rows } = await db.query<ArrivalQueryRow>(`
      SELECT a.arrival_seq::text AS arrival_seq, a.ref::text AS ref, o.record, o.received_at
      FROM p06_observation_arrivals a
      JOIN observations o ON o.lab_id=a.lab_id AND o.ref=a.ref
      WHERE a.lab_id=$1 AND a.source=$2
      ORDER BY a.arrival_seq`, [this.labId, source]);
    return rows.map((row) => ({ arrival_seq: Number(row.arrival_seq), ref: row.ref, observation: observationOf(row) }));
  }

  private async readPartStates(db: PoolClient, source: string): Promise<Map<string, PartState>> {
    const { rows } = await db.query<{ ref: string; document: unknown; result: unknown }>(`
      SELECT o.ref::text AS ref, t.document, t.result
      FROM p06_batch_part_observations o
      JOIN p06_batch_parts p ON p.lab_id=o.lab_id AND p.turn_id=o.turn_id
      JOIN p06_defender_turns t ON t.lab_id=p.lab_id AND t.turn_id=p.turn_id
      WHERE o.lab_id=$1 AND p.source=$2 ORDER BY o.ref`, [this.labId, source]);
    return new Map(rows.map((row) => [row.ref, partStateOf(row.document, row.result)]));
  }

  private async readOpenCases(db: PoolClient): Promise<OpenCaseRow[]> {
    const { rows } = await db.query<CaseSnapshotRow>(`
      SELECT case_id::text AS case_id, revision, owner, status, org_id, source,
             native_invoice_id, evidence_ref::text AS evidence_ref
      FROM cases WHERE lab_id=$1 AND status='open' ORDER BY case_id`, [this.labId]);
    const findings = await loadCaseFindings(
      db, this.labId, rows.map((row) => row.case_id));
    return rows.map((row) => ({ ...row, findings: findings.get(row.case_id) ?? [] }));
  }

  private probePacket(rows: ArrivalRow[], cases: OpenCaseRow[], throughSeq: number, createdAt: string): ObservePacket {
    return {
      v: '1.0', lab_id: this.labId, turn_id: PROBE_TURN_ID, created_at: createdAt,
      kind: 'observe', commander_id: this.commanderId, context_id: this.contextId, authority_revision: 0,
      batch: {
        batch_id: PROBE_BATCH_ID, part: 1, parts: 1,
        first_seq: rows[0].arrival_seq, last_seq: rows[rows.length - 1].arrival_seq, through_seq: throughSeq,
      },
      cases: matchingCases(rows, cases, true),
      observations: rows.map((row) => row.observation),
      inputs: [], precedents: [], grants: [], capabilities: [], gaps: [],
    };
  }

  // Capacity is measured on the canonical empty-gap packet including case
  // findings (the effective packet later sent to the defender); explicit
  // gaps[] metadata is allowed beyond this payload bound and is never used to
  // drop evidence.
  private fits(rows: ArrivalRow[], cases: OpenCaseRow[], throughSeq: number, createdAt: string): boolean {
    if (rows.length === 0 || rows.length > this.maxObservationsPerTurn) return false;
    const packet = this.probePacket(rows, cases, throughSeq, createdAt);
    if (!Value.Check(ObservePacket, packet)) return false;
    return Buffer.byteLength(JSON.stringify(packet), 'utf8') <= this.maxPacketBytes;
  }

  private collectGaps(
    source: string, throughSeq: number, cursor: number, arrivals: ArrivalRow[],
    stateOfRef: (row: ArrivalRow) => GapState,
  ): ObserveGap[] {
    const gaps: ObserveGap[] = [];
    let current: { state: Exclude<PartState, 'applied'>; first: number; last: number; refs: string[] } | null = null;
    const flush = () => {
      if (!current) return;
      gaps.push({
        gap_id: `gap-${current.first}-${current.last}-${current.state}`,
        source,
        first_seq: current.first, last_seq: current.last, through_seq: throughSeq,
        state: current.state, refs: current.refs,
      });
      current = null;
    };
    for (const row of arrivals) {
      if (row.arrival_seq <= cursor || row.arrival_seq > throughSeq) continue;
      const resolved = stateOfRef(row);
      if (resolved === 'applied' || resolved === 'self') { flush(); continue; }
      if (resolved === 'blocked') {
        flush();
        gaps.push({
          gap_id: `gap-${row.arrival_seq}-${row.arrival_seq}-blocked`,
          source,
          first_seq: row.arrival_seq, last_seq: row.arrival_seq, through_seq: throughSeq,
          state: 'blocked', refs: [row.ref],
        });
        continue;
      }
      if (current && current.state === resolved) {
        current.last = row.arrival_seq;
        current.refs.push(row.ref);
      } else {
        flush();
        current = { state: resolved, first: row.arrival_seq, last: row.arrival_seq, refs: [row.ref] };
      }
    }
    flush();
    return gaps;
  }

  private async inspectTx(db: PoolClient, source: string): Promise<{ cursor_seq: number; through_seq: number; gaps: ObserveGap[] }> {
    const cursor = await this.readCursor(db, source);
    const throughSeq = await this.readThroughSeq(db);
    const arrivals = await this.readArrivals(db, source);
    const prior = await this.readPartStates(db, source);
    const cases = await this.readOpenCases(db);
    const createdAt = this.now();
    if (!isUtc(createdAt)) throw new Error('Invalid batch timestamp');
    const gaps = this.collectGaps(source, throughSeq, cursor, arrivals, (row) => {
      const priorState = prior.get(row.ref);
      if (priorState) return priorState;
      return this.fits([row], cases, throughSeq, createdAt) ? 'pending' : 'blocked';
    });
    return { cursor_seq: cursor, through_seq: throughSeq, gaps };
  }

  async view(actor: Member, source: string): Promise<DefenderSourceBatchView> {
    return this.tx(async (db) => {
      const { rows: [membership] } = await db.query<{ role: string }>(
        'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
        [this.labId, actor.principalId]);
      if (actor.labId !== this.labId || !membership) throw new Rejection(403, 'membership_required');
      if (!ID_PATTERN.test(source)) throw new Rejection(422, 'invalid_batch_scope');
      const info = await this.inspectTx(db, source);
      return { v: '1.0' as const, lab_id: this.labId, source, ...info };
    });
  }

  async dispatch(source: string): Promise<DefenderBatchDispatch> {
    if (!ID_PATTERN.test(source)) throw new Rejection(422, 'invalid_batch_scope');
    const prepared = await this.tx(async (db) => {
      const { rowCount } = await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [this.labId]);
      if (!rowCount) throw new Rejection(404, 'lab_not_found');
      const cursor = await this.readCursor(db, source);
      const throughSeq = await this.readThroughSeq(db);
      const arrivals = await this.readArrivals(db, source);
      const prior = await this.readPartStates(db, source);
      const cases = await this.readOpenCases(db);
      const createdAt = this.now();
      if (!isUtc(createdAt)) throw new Error('Invalid batch timestamp');
      const candidates = arrivals.filter((row) =>
        row.arrival_seq > cursor && row.arrival_seq <= throughSeq && !prior.has(row.ref));

      const queue: ArrivalRow[][] = [];
      for (let index = 0; index < candidates.length; index += this.maxObservationsPerTurn)
        queue.push(candidates.slice(index, index + this.maxObservationsPerTurn));
      const slices: ArrivalRow[][] = [];
      const blocked: ArrivalRow[] = [];
      while (queue.length) {
        const slice = queue.shift()!;
        if (this.fits(slice, cases, throughSeq, createdAt)) {
          slices.push(slice);
          continue;
        }
        if (slice.length === 1) {
          blocked.push(slice[0]);
          continue;
        }
        const middle = Math.ceil(slice.length / 2);
        queue.unshift(slice.slice(0, middle), slice.slice(middle));
      }
      if (slices.length === 0) return null;

      const batchId = `batch-${randomUUID()}`;
      const blockedRefs = new Set(blocked.map((row) => row.ref));
      const preparedParts: PreparedPart[] = [];
      for (let index = 0; index < slices.length; index++) {
        const slice = slices[index];
        const sliceRefs = new Set(slice.map((row) => row.ref));
        const gaps = this.collectGaps(source, throughSeq, cursor, arrivals, (row) => {
          if (sliceRefs.has(row.ref)) return 'self';
          const priorState = prior.get(row.ref);
          if (priorState) return priorState;
          if (blockedRefs.has(row.ref)) return 'blocked';
          return 'pending';
        });
        const part = index + 1;
        const turnId = `turn-${randomUUID()}`;
        const matchedRows = matchingCaseRows(slice, cases);
        const packet: ObservePacket = {
          v: '1.0', lab_id: this.labId, turn_id: turnId, created_at: createdAt,
          kind: 'observe', commander_id: this.commanderId, context_id: this.contextId, authority_revision: 0,
          batch: {
            batch_id: batchId, part, parts: slices.length,
            first_seq: slice[0].arrival_seq, last_seq: slice[slice.length - 1].arrival_seq, through_seq: throughSeq,
          },
          cases: matchedRows.map(caseSnapshotOf),
          observations: slice.map((row) => row.observation),
          inputs: [], precedents: [], grants: [], capabilities: [], gaps,
        };
        if (!Value.Check(ObservePacket, packet)) throw new Error('Generated batch packet is invalid');
        const snapshot = snapshotOf(new Map(
          matchedRows.map((entry) => [entry.case_id, entry.findings])));
        preparedParts.push({ turnId, part, slice, packet, snapshot });
      }

      await db.query(`
        INSERT INTO p06_batches(lab_id,batch_id,source,context_id,through_seq,parts,cursor_before,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,
      [this.labId, batchId, source, CONTEXT_ID, throughSeq, slices.length, cursor, createdAt]);
      for (const entry of preparedParts) {
        const { batch } = entry.packet;
        await db.query(`
          INSERT INTO p06_defender_turns(lab_id,turn_id,packet,case_findings)
          VALUES ($1,$2,$3,$4)`, [this.labId, entry.turnId,
          JSON.stringify(entry.packet), JSON.stringify(entry.snapshot)]);
        await db.query(`
          INSERT INTO p06_batch_parts(lab_id,turn_id,batch_id,part,parts,source,first_seq,last_seq,through_seq,observation_refs)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [this.labId, entry.turnId, batchId, entry.part, slices.length, source,
          batch.first_seq, batch.last_seq, batch.through_seq,
          JSON.stringify(entry.slice.map((row) => row.ref))]);
        for (const row of entry.slice) {
          await db.query(`
            INSERT INTO p06_batch_part_observations(lab_id,ref,turn_id,arrival_seq)
            VALUES ($1,$2,$3,$4)`, [this.labId, row.ref, entry.turnId, row.arrival_seq]);
        }
      }
      return { batchId, throughSeq, parts: preparedParts };
    });

    if (!prepared) {
      const info = await this.inspect(source);
      return {
        v: '1.0', lab_id: this.labId, source, batch_id: null, cursor_seq: info.cursor_seq,
        through_seq: info.through_seq, parts: [], gaps: info.gaps,
      };
    }

    const parts: DefenderBatchPartDispatch[] = [];
    for (const entry of prepared.parts) {
      await this.turns.dispatchStoredTurn(this.labId, entry.turnId);
      const view = await this.turns.readStoredTurn(this.labId, entry.turnId);
      parts.push({
        turn_id: entry.turnId, part: entry.part, parts: prepared.parts.length,
        first_seq: entry.packet.batch.first_seq, last_seq: entry.packet.batch.last_seq,
        through_seq: entry.packet.batch.through_seq, packet: view.packet as ObservePacket, view,
      });
    }
    const info = await this.inspect(source);
    return {
      v: '1.0', lab_id: this.labId, source, batch_id: prepared.batchId,
      cursor_seq: info.cursor_seq, through_seq: info.through_seq, parts, gaps: info.gaps,
    };
  }

  private async inspect(source: string): Promise<{ cursor_seq: number; through_seq: number; gaps: ObserveGap[] }> {
    return this.tx((db) => this.inspectTx(db, source));
  }
}
