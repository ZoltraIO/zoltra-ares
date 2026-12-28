import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { isInvoiceObservation, isNativeObservation, isUtc, SourceRecord, type AttachEvidence, type ConnectorUpload, type ConnectorAck, type CaseRead, type CaseSnapshot, type EvidenceQuery, type Observation, type OpenCase,
  type ResolveCase } from '../contracts/v1.js';
import {
  p19AutoManaged, p19SequenceRelevantSource, runP19SequenceSync, P19_AUTO_SYNC_RECORDED_BY,
} from '../p19/lifecycle.js';

export class Rejection extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export class StaleDecision extends Rejection {
  constructor(readonly current: CaseSnapshot) { super(409, 'case_revision_conflict'); }
}

export class ExistingCase extends Rejection {
  constructor(readonly current: CaseSnapshot) { super(409, 'case_exists_for_evidence'); }
}

export type Member = { labId: string; principalId: string };
export type Connector = { labId: string; connectorId: string };

async function transaction<T>(pool: Pool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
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
      throw new AggregateError([error, rollbackError], 'Transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

export async function migrate(pool: Pool) {
  await transaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(7130042001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)');
    for (const [version, file] of [[1, '001-manual.sql'], [2, '002-connector.sql'], [20, '020-core-membership-revocation.sql'], [21, '021-core-identity-bindings.sql'], [22, '022-core-hosted-sessions.sql'], [23, '023-observation-provenance.sql']] as const) {
      if (!(await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version])).rowCount) {
        const sql = await readFile(new URL('../../../packages/core/' + file, import.meta.url), 'utf8');
        await db.query(sql);
        await db.query('INSERT INTO schema_migrations VALUES ($1)', [version]);
      }
    }
  });
}

type ObservationRow = { ref: string; record: SourceRecord; received_at: Date };
const observe = (row: ObservationRow): Observation =>
  ({ ...row.record, ref: row.ref, received_at: row.received_at.toISOString() });
type CaseRow = { case_id: string; revision: number; owner: string;
  status: CaseSnapshot['status']; org_id: string; source: string;
  native_invoice_id: string; evidence_ref: string };
type CaseHistoryRow = CaseRow & (
  { change_revision: null } |
  { change_revision: number; principal_id: string; change: CaseRead['changes'][number]['change']; recorded_at: Date }
);
const snapshot = (row: CaseRow, attached: string[] = []): CaseSnapshot => ({
  case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
  scope: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id },
  evidence_refs: [...new Set([row.evidence_ref, ...attached])], outstanding_action_ids: [],
});

export type ConnectorScope = Connector & { orgId: string; source: string };

function scopeKey(scope: ConnectorScope) {
  return [scope.labId, scope.connectorId, scope.orgId, scope.source];
}

async function connectorScope(db: PoolClient, scope: ConnectorScope, exclusive: boolean) {
  const allowed = await db.query(`SELECT 1 FROM connector_scopes WHERE
    lab_id=$1 AND connector_id=$2 AND org_id=$3 AND source=$4
    ${exclusive ? 'FOR UPDATE' : 'FOR SHARE'}`, scopeKey(scope));
  if (!allowed.rowCount) throw new Rejection(403, 'connector_scope');
}

export function validSource(input: unknown): asserts input is SourceRecord {
  if (!Value.Check(SourceRecord, input) || !isUtc(input.occurred_at) ||
    ((input.actor === null) !== (input.actor_kind === 'unknown'))) {
    throw new Rejection(422, 'invalid_source_record');
  }
  if ('record_kind' in input) {
    const keys = Object.keys(input.facts);
    if (keys.length > 20 || keys.some((key) => !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(key))) {
      throw new Rejection(422, 'invalid_source_record');
    }
    if (keys.some((key) => ['operation', 'result', 'actor', 'actor_kind', 'record_kind'].includes(key))) {
      throw new Rejection(422, 'invalid_source_record');
    }
    // Native observation facts are bounded, redacted observations only. Raw
    // message/article bodies, cookies and credentials never belong in facts.
    if (input.record_kind === 'native_observation' &&
        keys.some((key) => /(body|cookie|password|secret|token|credential|authorization|api_?key|otp)/i.test(key))) {
      throw new Rejection(422, 'invalid_source_record');
    }
  }
}

async function writeObservation(db: PoolClient, labId: string, input: SourceRecord) {
  const { org_id, source, native_invoice_id } = input.subject;
  const key = [labId, org_id, source, input.native_id];
  const inserted = await db.query<ObservationRow>(`
    INSERT INTO observations(lab_id,org_id,source,native_id,native_invoice_id,ref,record)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (lab_id,org_id,source,native_id) DO NOTHING
    RETURNING ref,record,received_at`, [...key, native_invoice_id, randomUUID(), input]);
  if (inserted.rows[0]) return { observation: observe(inserted.rows[0]), duplicate: false };
  const replay = await db.query<ObservationRow>(`SELECT ref,record,received_at FROM observations
    WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_id=$4 AND record=$5::jsonb`,
  [...key, JSON.stringify(input)]);
  if (!replay.rows[0]) throw new Rejection(409, 'source_record_conflict');
  return { observation: observe(replay.rows[0]), duplicate: true };
}

export class Store {
  constructor(private readonly pool: Pool) {}

  // The caller binds a connector identity out of band. The payload cannot grant scope.
  async ingest(identity: Connector, input: unknown): Promise<Observation> {
    validSource(input);
    const scope = { ...identity, orgId: input.subject.org_id, source: input.subject.source };
    return transaction(this.pool, async (db) => {
      await connectorScope(db, scope, false);
      return (await writeObservation(db, identity.labId, input)).observation;
    });
  }

  async acceptObservation(scope: ConnectorScope, { cursor, record }: ConnectorUpload): Promise<ConnectorAck> {
    validSource(record);
    if (record.subject.org_id !== scope.orgId || record.subject.source !== scope.source)
      throw new Rejection(403, 'connector_scope');
    if (!Number.isInteger(cursor) || cursor < 1 || cursor > 2147483647)
      throw new Rejection(422, 'invalid_cursor');
    return transaction(this.pool, async (db) => {
      await db.query('SET LOCAL synchronous_commit = on');
      // Serialize this stream, including the first upload before a cursor row exists.
      await connectorScope(db, scope, true);
      const key = scopeKey(scope);
      const { rows: [last] } = await db.query<{ cursor: number; ref: string }>(`
        SELECT cursor, ref FROM connector_cursors
        WHERE lab_id=$1 AND connector_id=$2 AND org_id=$3 AND source=$4`, key);
      const previous = last?.cursor ?? 0;
      if (cursor !== previous && cursor !== previous + 1)
        throw new Rejection(409, 'connector_cursor_conflict');

      const { observation, duplicate } = await writeObservation(db, scope.labId, record);
      if (!isInvoiceObservation(observation) && !isNativeObservation(observation))
        throw new Rejection(422, 'invalid_source_record');
      if (cursor === previous) {
        if (!duplicate || observation.ref !== last.ref)
          throw new Rejection(409, 'connector_cursor_conflict');
      } else {
        if (duplicate) throw new Rejection(409, 'connector_cursor_conflict');
        await db.query(`
          INSERT INTO connector_cursors(lab_id, connector_id, org_id, source, cursor, ref)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (lab_id, connector_id, org_id, source)
          DO UPDATE SET cursor=EXCLUDED.cursor, ref=EXCLUDED.ref`, [...key, cursor, observation.ref]);
      }
      // Normal connector ingress drives the sequence lifecycle synchronously in
      // the same transaction, so an accepted native record never needs a
      // manual sync driver. Replayed deliveries and sources outside the
      // sequence evaluator cannot change a sequence and are skipped.
      if (!duplicate && cursor !== previous && isNativeObservation(observation) &&
          p19SequenceRelevantSource(record.subject.source)) {
        await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [scope.labId]);
        await runP19SequenceSync(db, {
          labId: scope.labId,
          recordedBy: P19_AUTO_SYNC_RECORDED_BY,
          attach: { kind: 'case_owner' },
        });
      }
      return { v: '1.0', accepted_cursor: cursor, observation, duplicate };
    });
  }

  async checkConnector(scope: ConnectorScope): Promise<void> {
    await transaction(this.pool, (db) => connectorScope(db, scope, false));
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

  async me(actor: Member) {
    return transaction(this.pool, async (db) =>
      ({ v: '1.0', lab_id: actor.labId, principal_id: actor.principalId,
        role: await this.role(db, actor), defender_mode: 'manual' }));
  }

  // P19 read/write transaction runners. Store owns membership enforcement and
  // transaction boundaries; the P19 service owns its own queries.
  async p19Read<T>(actor: Member, run: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (db) => {
      await this.role(db, actor);
      return run(db);
    });
  }

  async p19Write<T>(actor: Member, run: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (db) => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      return run(db);
    });
  }

  async observation(actor: Member, ref: string) {
    return transaction(this.pool, async (db) => {
      await this.role(db, actor);
      const { rows: [row] } = await db.query<ObservationRow>(
        'SELECT ref,record,received_at FROM observations WHERE lab_id=$1 AND ref::text=$2',
        [actor.labId, ref]);
      if (!row) throw new Rejection(404, 'observation_not_found');
      return observe(row);
    });
  }

  async evidence(actor: Member, scope: EvidenceQuery) {
    return transaction(this.pool, async (db) => {
      await this.role(db, actor);
      const key = [actor.labId, scope.org_id, scope.source, scope.native_invoice_id];
      if (scope.after && !(await db.query(`SELECT 1 FROM observations
        WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4 AND ref=$5`,
      [...key, scope.after])).rowCount) throw new Rejection(404, 'evidence_cursor_not_found');
      const { rows } = await db.query<ObservationRow>(`
        SELECT ref,record,received_at FROM observations
        WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4
        AND ($5::uuid IS NULL OR (received_at,ref) > (
          SELECT received_at,ref FROM observations WHERE lab_id=$1 AND ref=$5::uuid))
        ORDER BY received_at,ref LIMIT 21`, [...key, scope.after ?? null]);
      return { v: '1.0', observations: rows.slice(0, 20).map(observe),
        next_after: rows.length > 20 ? rows[19].ref : null };
    });
  }

  async getCase(actor: Member, id: string): Promise<CaseRead> {
    return transaction<CaseRead>(this.pool, async (db) => {
      await this.role(db, actor);
      // One SELECT gives the case and its history the same PostgreSQL snapshot.
      const { rows } = await db.query<CaseHistoryRow>(`
        SELECT c.*, h.revision AS change_revision, h.principal_id, h.change, h.recorded_at
        FROM cases c
        LEFT JOIN case_changes h ON h.lab_id=c.lab_id AND h.case_id=c.case_id
        WHERE c.lab_id=$1 AND c.case_id::text=$2 ORDER BY h.revision`, [actor.labId, id]);
      if (!rows[0]) throw new Rejection(404, 'case_not_found');
      const changes: CaseRead['changes'] = rows.flatMap((row) => row.change_revision === null ? [] : [{
        revision: row.change_revision, principal_id: row.principal_id,
        change: row.change, recorded_at: row.recorded_at.toISOString(),
      }]);
      const attached = rows.flatMap((row) => {
        if (row.change_revision === null) return [];
        const input = row.change.input;
        return 'kind' in input && input.kind === 'attach' ? [input.evidence_ref] : [];
      });
      return { v: '1.0', case: snapshot(rows[0], attached), changes };
    });
  }

  // Attached evidence refs are derived from the append-only case_changes audit
  // rows, so the original cases.evidence_ref stays immutable and there is one
  // source of truth for both the current snapshot and its history.
  private async attachedRefs(db: PoolClient, labId: string, caseId: string): Promise<string[]> {
    const { rows } = await db.query<{ ref: string }>(`
      SELECT change->'input'->>'evidence_ref' AS ref
      FROM case_changes
      WHERE lab_id=$1 AND case_id=$2::uuid AND change->'input'->>'kind'='attach'
      ORDER BY revision`, [labId, caseId]);
    return rows.map((row) => row.ref);
  }

  async changeCase(actor: Member, body: OpenCase | ResolveCase | AttachEvidence, caseId?: string) {
    return transaction(this.pool, async (db) => {
      await this.role(db, actor, true);
      // Serialize mutation receipts for this lab, so concurrent replay sees a committed receipt.
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify({ target: caseId ?? null, input: body });
      const key = [actor.labId, actor.principalId, body.request_id];
      const { rows: [prior] } = await db.query<{ matches: boolean; snapshot: CaseSnapshot }>(
        `SELECT change=$4::jsonb AS matches,snapshot FROM case_changes
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [...key, record]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return prior.snapshot;
      }

      let row: CaseRow;
      let attached: string[] = [];
      if (!('kind' in body)) {
        // The lab row lock above serializes opens and attaches, so this sees
        // any committed case whose original evidence is this record or whose
        // audit trail already attached it.
        const { rows: [existing] } = await db.query<CaseRow>(
          `SELECT c.* FROM cases c
           WHERE c.lab_id=$1 AND (
             c.evidence_ref::text=$2 OR EXISTS (
               SELECT 1 FROM case_changes h
               WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                 AND h.change->'input'->>'kind'='attach'
                 AND h.change->'input'->>'evidence_ref'=$2
             )
           )
           ORDER BY c.case_id LIMIT 1`,
          [actor.labId, body.evidence_ref]);
        if (existing) throw new ExistingCase(snapshot(existing,
          await this.attachedRefs(db, actor.labId, existing.case_id)));
        const { rows: [created] } = await db.query<CaseRow>(`
          INSERT INTO cases(lab_id,case_id,org_id,source,native_invoice_id,evidence_ref,owner)
          SELECT lab_id,$3,org_id,source,native_invoice_id,ref,$4 FROM observations
          WHERE lab_id=$1 AND ref::text=$2 RETURNING *`,
        [actor.labId, body.evidence_ref, randomUUID(), actor.principalId]);
        if (!created) throw new Rejection(404, 'observation_not_found');
        row = created;
      } else if (body.kind === 'attach') {
        const { rows: [current] } = await db.query<CaseRow>(
          'SELECT * FROM cases WHERE lab_id=$1 AND case_id::text=$2 FOR UPDATE', [actor.labId, caseId]);
        if (!current) throw new Rejection(404, 'case_not_found');
        const observed = await db.query(
          'SELECT 1 FROM observations WHERE lab_id=$1 AND ref::text=$2', [actor.labId, body.evidence_ref]);
        if (!observed.rowCount) throw new Rejection(404, 'observation_not_found');
        attached = await this.attachedRefs(db, actor.labId, current.case_id);
        if (current.revision !== body.expected_revision || current.status !== 'open')
          throw new StaleDecision(snapshot(current, attached));
        if (current.evidence_ref === body.evidence_ref || attached.includes(body.evidence_ref))
          throw new Rejection(409, 'evidence_already_attached');
        if (1 + attached.length >= 20) throw new Rejection(409, 'evidence_limit_reached');
        const result = await db.query<CaseRow>(`UPDATE cases SET revision=revision+1
          WHERE lab_id=$1 AND case_id=$2 RETURNING *`, [actor.labId, current.case_id]);
        row = result.rows[0];
        attached = [...attached, body.evidence_ref];
      } else {
        const { rows: [current] } = await db.query<CaseRow>(
          'SELECT * FROM cases WHERE lab_id=$1 AND case_id::text=$2 FOR UPDATE', [actor.labId, caseId]);
        if (!current) throw new Rejection(404, 'case_not_found');
        if (current.owner !== actor.principalId) throw new Rejection(403, 'case_owner_required');
        attached = await this.attachedRefs(db, actor.labId, current.case_id);
        if (current.revision !== body.expected_revision || current.status !== 'open')
          throw new StaleDecision(snapshot(current, attached));
        const result = await db.query<CaseRow>(`UPDATE cases SET revision=revision+1,status='resolved'
          WHERE lab_id=$1 AND case_id=$2 RETURNING *`, [actor.labId, caseId]);
        row = result.rows[0];
      }
      const view = snapshot(row, attached);
      await db.query(`INSERT INTO case_changes(lab_id,principal_id,request_id,case_id,revision,change,snapshot)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [...key, row.case_id, row.revision, record, view]);
      // Labs fed by normal connector ingress keep their sequence revisions and
      // case linkages current automatically. Opening or attaching evidence can
      // link a correlated sequence; the lifecycle appends a revision and
      // attaches only missing contributing refs to the case just changed,
      // under the authenticated member who made the change. Resolves and
      // replay receipts never trigger writes.
      if ((!('kind' in body) || body.kind === 'attach') && await p19AutoManaged(db, actor.labId)) {
        await runP19SequenceSync(db, {
          labId: actor.labId,
          recordedBy: actor.principalId,
          attach: { kind: 'case', caseId: row.case_id, principal: actor },
        });
      }
      return view;
    });
  }
}
