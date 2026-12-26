import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import type { Static } from '@sinclair/typebox';
import { CaseSnapshot, isUtc } from '../contracts/v1.js';
import {
  ActionView, PauseRecord, PauseStateView, StandingGrant,
} from '../contracts/p08.js';
import {
  ActionStateView, CaseHandoffNextCheck, CaseHandoffNextChecksRead, CaseStateView,
  ChatMessageInput, ChatMessageView, ConversationQuery,
  ConversationRead, DraftBody, DraftInput, DraftsQuery, DraftsRead, DraftView, FindingInput,
  FindingView, FindingsRead, FreshnessConfig, GrantHistoryRead, HandoffAckInput, HandoffInput,
  HandoffOpenCase, HandoffReconciliation, HandoffView, HandoffWaitingDecision, HandoffsRead,
  PrecedentCheckInput, PrecedentHistoryRead, PrecedentInput, PrecedentMatchView, PrecedentPreview,
  PrecedentPreviewInput, PrecedentRevisionInput, PrecedentRevisionView, PrecedentRevokeInput,
  PrecedentView, PrecedentsRead, TakeoverInput, TakeoverRecord, TakeoverView,
  type PrecedentAuthorityEffect, type PrecedentCaseSummary, type PrecedentRestriction,
} from '../contracts/p10.js';
import { catalogMappingSupported } from '../p07/mappings.js';
import { Rejection, StaleDecision, type Member } from '../core/store.js';

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

type Grant = Static<typeof StandingGrant>;

// A precedent restriction may only narrow the grant in ways dispatch actually
// enforces: remove an allowed target, lower limit.max_amount, or move valid_from
// later / valid_until earlier. Anything else is refused before any write so the
// grant revision never claims authority that dispatch would ignore.
function narrowedGrant(prior: Grant, restriction: PrecedentRestriction, at: string): Grant {
  if (restriction.exclusions_add !== undefined) {
    throw new Rejection(422, 'restriction_not_enforceable');
  }
  let allowedTargets = [...prior.allowed_targets];
  if (restriction.remove_targets !== undefined) {
    for (const ref of restriction.remove_targets) {
      if (!allowedTargets.includes(ref)) throw new Rejection(422, 'restriction_not_enforceable');
    }
    const removed = new Set(restriction.remove_targets);
    allowedTargets = allowedTargets.filter((ref) => !removed.has(ref));
    if (allowedTargets.length === prior.allowed_targets.length) {
      throw new Rejection(422, 'restriction_not_enforceable');
    }
  }
  let maxAmount = prior.limit.max_amount;
  if (restriction.max_amount !== undefined) {
    if (!(restriction.max_amount < prior.limit.max_amount)) {
      throw new Rejection(422, 'restriction_not_enforceable');
    }
    maxAmount = restriction.max_amount;
  }
  let validFrom = prior.valid_from;
  if (restriction.valid_from !== undefined) {
    if (!isUtc(restriction.valid_from) ||
        Date.parse(restriction.valid_from) <= Date.parse(prior.valid_from)) {
      throw new Rejection(422, 'restriction_not_enforceable');
    }
    validFrom = restriction.valid_from;
  }
  let validUntil = prior.valid_until;
  if (restriction.valid_until !== undefined) {
    if (!isUtc(restriction.valid_until) ||
        Date.parse(restriction.valid_until) >= Date.parse(prior.valid_until)) {
      throw new Rejection(422, 'restriction_not_enforceable');
    }
    validUntil = restriction.valid_until;
  }
  if (Date.parse(validFrom) >= Date.parse(validUntil)) {
    throw new Rejection(422, 'restriction_not_enforceable');
  }
  const next: Grant = {
    ...prior, revision: prior.revision + 1, allowed_targets: allowedTargets,
    limit: { ...prior.limit, max_amount: maxAmount },
    valid_from: validFrom, valid_until: validUntil, revoked: null, updated_at: at,
  };
  if (!Value.Check(StandingGrant, next)) throw new Rejection(422, 'restriction_not_enforceable');
  return next;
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
      throw new AggregateError([error, rollbackError], 'P10 transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

export function loadFreshness(url: URL): FreshnessConfig {
  const raw: unknown = JSON.parse(readFileSync(url, 'utf8'));
  if (!Value.Check(FreshnessConfig, raw)) throw new Error('invalid_freshness_config');
  return raw;
}

type CaseRow = {
  case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string;
  opened_at: Date;
};

function caseSnapshot(row: CaseRow, attached: string[] = []): CaseSnapshot {
  const view: CaseSnapshot = {
    case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
    scope: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id },
    evidence_refs: [...new Set([row.evidence_ref, ...attached])], outstanding_action_ids: [],
  };
  if (!Value.Check(CaseSnapshot, view)) throw new Error('invalid_case_snapshot');
  return view;
}

type PrecedentBody = {
  instruction: string; org_id: string; identities: string[]; operation: string; exception: string;
  valid_from: string; valid_until: string; affected_cases: string[];
  author: string; created_at: string; updated_at: string;
  revoked: { at: string; by: string; reason: string } | null;
  restrictions_applied: Array<{ grant_id: string; from_revision: number; to_revision: number }>;
};

type PrecedentRow = {
  precedent_id: string; revision: number; status: 'active' | 'revoked';
  body: PrecedentBody; created_at: Date; updated_at: Date;
};

type PrecedentRevisionRow = {
  revision: number; status: 'active' | 'revoked'; body: PrecedentBody;
  change_kind: 'created' | 'edited' | 'revoked'; author: string; recorded_at: Date;
};

function precedentView(labId: string, row: PrecedentRow): PrecedentView {
  const body = row.body;
  const view: PrecedentView = {
    v: '1.0', lab_id: labId, precedent_id: row.precedent_id, revision: row.revision,
    status: row.status, instruction: body.instruction, org_id: body.org_id,
    identities: body.identities, operation: body.operation, exception: body.exception,
    valid_from: body.valid_from, valid_until: body.valid_until,
    affected_cases: body.affected_cases, author: body.author,
    created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
    revoked: body.revoked, restrictions_applied: body.restrictions_applied,
    authority_grants_rights: false,
  };
  if (!Value.Check(PrecedentView, view)) throw new Error('invalid_precedent_view');
  return view;
}

function precedentRevisionView(row: PrecedentRevisionRow): PrecedentRevisionView {
  const body = row.body;
  const view: PrecedentRevisionView = {
    revision: row.revision, status: row.status, change_kind: row.change_kind,
    author: row.author, recorded_at: row.recorded_at.toISOString(),
    instruction: body.instruction, org_id: body.org_id, identities: body.identities,
    operation: body.operation, exception: body.exception,
    valid_from: body.valid_from, valid_until: body.valid_until,
    affected_cases: body.affected_cases, revoked: body.revoked,
    restrictions_applied: body.restrictions_applied,
  };
  if (!Value.Check(PrecedentRevisionView, view)) throw new Error('invalid_precedent_revision_view');
  return view;
}

export type InterveneOptions = {
  pool: Pool;
  now?: () => string;
  freshnessPath?: URL;
};

export class Intervene {
  private readonly freshness: FreshnessConfig;

  constructor(private readonly options: InterveneOptions) {
    this.freshness = loadFreshness(
      options.freshnessPath ?? new URL('../../../config/p10-freshness.json', import.meta.url),
    );
  }

  private get pool(): Pool { return this.options.pool; }

  private now(): string {
    const at = this.options.now ? this.options.now() : new Date().toISOString();
    if (!isUtc(at)) throw new Error('invalid_clock');
    return at;
  }

  private tx<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, run);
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

  private async lockLab(db: PoolClient, labId: string): Promise<void> {
    await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [labId]);
  }

  private async caseFor(
    db: PoolClient, labId: string, caseId: string, lock = false,
  ): Promise<CaseRow | undefined> {
    const { rows: [row] } = await db.query<CaseRow>(`
      SELECT case_id::text AS case_id, revision, owner, status, org_id, source,
             native_invoice_id, evidence_ref::text AS evidence_ref, opened_at
      FROM cases WHERE lab_id=$1 AND case_id::text=$2${lock ? ' FOR UPDATE' : ''}`,
      [labId, caseId]);
    return row;
  }

  private async attachedRefs(db: PoolClient, labId: string, caseId: string): Promise<string[]> {
    const { rows } = await db.query<{ ref: string }>(`
      SELECT change->'input'->>'evidence_ref' AS ref
      FROM case_changes
      WHERE lab_id=$1 AND case_id=$2::uuid AND change->'input'->>'kind'='attach'
      ORDER BY revision`, [labId, caseId]);
    return rows.map((row) => row.ref);
  }

  private async pauseFor(
    db: PoolClient, labId: string, caseId: string | null, scope: 'case' | 'global',
  ): Promise<PauseRecord | null> {
    const { rows: [row] } = scope === 'case'
      ? await db.query<{ state: unknown }>(`
          SELECT state FROM p08_pauses
          WHERE lab_id=$1 AND active=true AND scope='case' AND case_id=$2::uuid LIMIT 1`,
        [labId, caseId])
      : await db.query<{ state: unknown }>(`
          SELECT state FROM p08_pauses
          WHERE lab_id=$1 AND active=true AND scope='global' LIMIT 1`, [labId]);
    if (!row || row.state === null) return null;
    if (!Value.Check(PauseRecord, row.state)) throw new Error('invalid_pause_state');
    return row.state;
  }

  private async pauseStateView(db: PoolClient, labId: string): Promise<PauseStateView> {
    const { rows } = await db.query<{ scope: 'global' | 'case'; state: unknown }>(`
      SELECT scope, state FROM p08_pauses
      WHERE lab_id=$1 AND active=true
      ORDER BY CASE WHEN scope='global' THEN 0 ELSE 1 END, updated_at, scope_key`, [labId]);
    let global: PauseRecord | null = null;
    const cases: PauseRecord[] = [];
    for (const row of rows) {
      if (row.state === null) continue;
      if (!Value.Check(PauseRecord, row.state)) throw new Error('invalid_pause_state');
      if (row.scope === 'global') global = row.state;
      else cases.push(row.state);
    }
    const view: PauseStateView = { v: '1.0', lab_id: labId, global, cases };
    if (!Value.Check(PauseStateView, view)) throw new Error('invalid_pause_state');
    return view;
  }

  private async sourceReadAt(
    db: PoolClient, labId: string, scope: { org_id: string; source: string; native_invoice_id: string },
  ): Promise<string | null> {
    const { rows: [row] } = await db.query<{ at: Date | null }>(`
      SELECT max(received_at) AS at FROM observations
      WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4`,
      [labId, scope.org_id, scope.source, scope.native_invoice_id]);
    return row?.at ? row.at.toISOString() : null;
  }

  private staleAt(sourceReadAt: string | null, nowIso: string): boolean {
    if (!sourceReadAt) return true;
    return Date.parse(nowIso) - Date.parse(sourceReadAt) > this.freshness.stale_after_seconds * 1000;
  }

  private async defenderState(db: PoolClient, labId: string): Promise<{
    connection: 'connected' | 'disconnected' | 'unknown' | 'manual';
    checked_at: string | null; down: boolean;
  }> {
    type Latest = { connection: 'connected' | 'disconnected' | 'unknown'; checked_at: Date | null };
    let latest: Latest | null = null;
    const exists = async (table: string) => {
      const { rows: [row] } = await db.query<{ reg: string | null }>(
        'SELECT to_regclass($1)::text AS reg', [table]);
      return row?.reg !== null && row?.reg !== undefined;
    };
    if (await exists('public.p06_defender_turns')) {
      const { rows: [row] } = await db.query<Latest>(`
        SELECT connection, checked_at FROM p06_defender_turns
        WHERE lab_id=$1 ORDER BY checked_at DESC NULLS LAST, turn_id DESC LIMIT 1`, [labId]);
      if (row) latest = row;
    }
    if (await exists('public.p08_tool_turns')) {
      const { rows: [row] } = await db.query<Latest>(`
        SELECT connection, checked_at FROM p08_tool_turns
        WHERE lab_id=$1 ORDER BY checked_at DESC NULLS LAST, turn_id DESC LIMIT 1`, [labId]);
      if (row && (!latest || (row.checked_at !== null &&
          (latest.checked_at === null || row.checked_at > latest.checked_at)))) latest = row;
    }
    if (!latest) return { connection: 'manual', checked_at: null, down: false };
    return {
      connection: latest.connection,
      checked_at: latest.checked_at ? latest.checked_at.toISOString() : null,
      down: latest.connection === 'disconnected',
    };
  }

  // ---------- Live takeover ----------

  async takeOver(actor: Member, caseId: string, input: unknown): Promise<TakeoverView> {
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId) ||
        !Value.Check(TakeoverInput, input)) {
      throw new Rejection(422, 'invalid_takeover');
    }
    const record = JSON.stringify(input);
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const { rows: [prior] } = await db.query<{
        case_id: string; matches: boolean; result: unknown;
      }>(`
        SELECT case_id::text AS case_id, request = $4::jsonb AS matches, result
        FROM p10_takeovers WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.case_id !== caseId) throw new Rejection(409, 'request_conflict');
        if (!Value.Check(TakeoverView, prior.result)) throw new Error('invalid_takeover_view');
        return prior.result;
      }
      const current = await this.caseFor(db, actor.labId, caseId, true);
      if (!current) throw new Rejection(404, 'case_not_found');
      const attached = await this.attachedRefs(db, actor.labId, caseId);
      if (current.revision !== input.expected_revision || current.status !== 'open')
        throw new StaleDecision(caseSnapshot(current, attached));
      const at = this.now();
      const revision = current.revision + 1;
      const { rows: [updated] } = await db.query<CaseRow>(`
        UPDATE cases SET owner=$3, revision=$4
        WHERE lab_id=$1 AND case_id=$2::uuid RETURNING
          case_id::text AS case_id, revision, owner, status, org_id, source,
          native_invoice_id, evidence_ref::text AS evidence_ref, opened_at`, [
        actor.labId, caseId, actor.principalId, revision,
      ]);
      if (!updated) throw new Rejection(404, 'case_not_found');
      const snapshot = caseSnapshot(updated, attached);
      const pause: PauseRecord = {
        scope: 'case', case_id: caseId, paused_at: at,
        paused_by: actor.principalId, reason: input.reason,
      };
      if (!Value.Check(PauseRecord, pause)) throw new Rejection(422, 'invalid_takeover');
      await db.query(`
        INSERT INTO p08_pauses(lab_id,scope_key,scope,case_id,active,state,updated_at)
        VALUES ($1,$2,'case',$3::uuid,true,$4::jsonb,$5)
        ON CONFLICT (lab_id,scope_key) DO UPDATE SET
          scope=EXCLUDED.scope, case_id=EXCLUDED.case_id, active=true,
          state=EXCLUDED.state, updated_at=EXCLUDED.updated_at`, [
        actor.labId, `case:${caseId}`, caseId, JSON.stringify(pause), at,
      ]);
      const takeover: TakeoverRecord = {
        takeover_id: `to-${randomUUID()}`, case_id: caseId, taken_over_by: actor.principalId,
        recorded_at: at, previous_owner: current.owner, case_revision: revision, reason: input.reason,
      };
      const view: TakeoverView = {
        v: '1.0', lab_id: actor.labId, case: snapshot, pause, takeover,
      };
      if (!Value.Check(TakeoverView, view)) throw new Error('invalid_takeover_view');
      await db.query(`
        INSERT INTO p10_takeovers(lab_id,takeover_id,case_id,principal_id,request_id,request,result,recorded_at)
        VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8)`, [
        actor.labId, takeover.takeover_id, caseId, actor.principalId, input.request_id,
        record, JSON.stringify(view), at,
      ]);
      await db.query(`
        INSERT INTO case_changes(lab_id,principal_id,request_id,case_id,revision,change,snapshot,recorded_at)
        VALUES ($1,$2,$3,$4::uuid,$5,$6,$7,$8)`, [
        actor.labId, actor.principalId, input.request_id, caseId, revision,
        JSON.stringify({ target: caseId, input }), JSON.stringify(snapshot), at,
      ]);
      return view;
    });
  }

  // ---------- Stale / sustained state ----------

  async caseState(actor: Member, caseId: string): Promise<CaseStateView> {
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId))
      throw new Rejection(422, 'invalid_case_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const row = await this.caseFor(db, actor.labId, caseId);
      if (!row) throw new Rejection(404, 'case_not_found');
      const nowIso = this.now();
      const sourceReadAt = await this.sourceReadAt(db, actor.labId, row);
      const stale = this.staleAt(sourceReadAt, nowIso);
      const { rows: [recurringRow] } = await db.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM cases
        WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4`, [
        actor.labId, row.org_id, row.source, row.native_invoice_id,
      ]);
      const recurring = (recurringRow?.count ?? 0) > 1;
      const { rows: [firstRow] } = await db.query<{ first_at: Date | null }>(`
        SELECT LEAST(
          $3::timestamptz,
          (SELECT min(created_at) FROM p08_actions WHERE lab_id=$1 AND case_id=$2::uuid),
          (SELECT min(recorded_at) FROM case_changes WHERE lab_id=$1 AND case_id=$2::uuid)
        ) AS first_at`, [actor.labId, caseId, row.opened_at]);
      const activeSince = firstRow?.first_at ? firstRow.first_at.toISOString() : null;
      const activePastThreshold = row.status === 'open' && activeSince !== null &&
        Date.parse(nowIso) - Date.parse(activeSince) > this.freshness.sustained_after_seconds * 1000;
      const basis: Array<'recurring_scope' | 'active_past_threshold'> = [];
      if (recurring) basis.push('recurring_scope');
      if (activePastThreshold) basis.push('active_past_threshold');
      const defender = await this.defenderState(db, actor.labId);
      const localPause = await this.pauseFor(db, actor.labId, caseId, 'case');
      const globalPause = await this.pauseFor(db, actor.labId, null, 'global');
      const { rows: waitingRows } = await db.query<{ action_id: string }>(`
        SELECT action_id FROM p08_actions
        WHERE lab_id=$1 AND case_id=$2::uuid AND status='awaiting_decision'
        ORDER BY created_at, action_id LIMIT 100`, [actor.labId, caseId]);
      const view: CaseStateView = {
        v: '1.0', lab_id: actor.labId, case_id: caseId,
        case_status: row.status, case_revision: row.revision, checked_at: nowIso,
        stale, stale_after_seconds: this.freshness.stale_after_seconds,
        source_read_at: sourceReadAt,
        incident: {
          sustained: recurring || activePastThreshold, recurring,
          active_past_threshold: activePastThreshold, active_since: activeSince,
          sustained_after_seconds: this.freshness.sustained_after_seconds, basis,
        },
        defender_down: defender.down, defender_connection: defender.connection,
        defender_checked_at: defender.checked_at,
        local_pause: localPause, global_pause: globalPause,
        worker_waiting_on_decision: waitingRows.length > 0,
        waiting_action_ids: waitingRows.map((item) => item.action_id),
      };
      if (!Value.Check(CaseStateView, view)) throw new Error('invalid_case_state_view');
      return view;
    });
  }

  async actionState(actor: Member, actionId: string): Promise<ActionStateView> {
    if (typeof actionId !== 'string' || !ID_PATTERN.test(actionId))
      throw new Rejection(422, 'invalid_action_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows: [action] } = await db.query<{
        action_id: string; case_id: string; status: string; revision: number;
      }>(`
        SELECT action_id, case_id::text AS case_id, status, revision
        FROM p08_actions WHERE lab_id=$1 AND action_id=$2`, [actor.labId, actionId]);
      if (!action) throw new Rejection(404, 'action_not_found');
      const row = await this.caseFor(db, actor.labId, action.case_id);
      if (!row) throw new Rejection(404, 'case_not_found');
      const nowIso = this.now();
      const sourceReadAt = await this.sourceReadAt(db, actor.labId, row);
      const view: ActionStateView = {
        v: '1.0', lab_id: actor.labId, action_id: actionId, case_id: action.case_id,
        action_status: action.status as ActionStateView['action_status'],
        action_revision: action.revision, checked_at: nowIso,
        stale: this.staleAt(sourceReadAt, nowIso),
        stale_after_seconds: this.freshness.stale_after_seconds,
        source_read_at: sourceReadAt,
        local_pause: await this.pauseFor(db, actor.labId, action.case_id, 'case'),
        global_pause: await this.pauseFor(db, actor.labId, null, 'global'),
      };
      if (!Value.Check(ActionStateView, view)) throw new Error('invalid_action_state_view');
      return view;
    });
  }

  // ---------- Grant revision history ----------

  async grantHistory(actor: Member, grantId: string): Promise<GrantHistoryRead> {
    if (typeof grantId !== 'string' || !ID_PATTERN.test(grantId))
      throw new Rejection(422, 'invalid_grant_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows } = await db.query<{
        revision: number; change_kind: string; author: string; recorded_at: Date; grant_body: unknown;
      }>(`
        SELECT revision, change_kind, author, recorded_at, grant_body
        FROM p10_grant_revisions WHERE lab_id=$1 AND grant_id=$2 ORDER BY revision`, [
        actor.labId, grantId,
      ]);
      if (!rows.length) throw new Rejection(404, 'grant_not_found');
      const revisions = rows.map((row) => {
        if (!Value.Check(StandingGrant, row.grant_body)) throw new Error('invalid_standing_grant');
        return {
          revision: row.revision,
          change_kind: row.change_kind as 'created' | 'revised' | 'revoked' | 'restored',
          author: row.author,
          recorded_at: row.recorded_at.toISOString(),
          grant: row.grant_body,
        };
      });
      const view: GrantHistoryRead = {
        v: '1.0', lab_id: actor.labId, grant_id: grantId, revisions,
      };
      if (!Value.Check(GrantHistoryRead, view)) throw new Error('invalid_grant_history');
      return view;
    });
  }

  // ---------- Precedents ----------

  private validatePrecedentFields(input: {
    valid_from: string; valid_until: string; org_id: string; affected_cases: string[];
    restriction?: PrecedentRestriction;
  }): void {
    if (!isUtc(input.valid_from) || !isUtc(input.valid_until) ||
        Date.parse(input.valid_from) >= Date.parse(input.valid_until)) {
      throw new Rejection(422, 'invalid_precedent');
    }
    if (input.restriction) {
      const restriction = input.restriction;
      if (!ID_PATTERN.test(restriction.grant_id) ||
          restriction.exclusions_add !== undefined ||
          (restriction.remove_targets === undefined && restriction.max_amount === undefined &&
            restriction.valid_from === undefined && restriction.valid_until === undefined)) {
        throw new Rejection(422, 'restriction_not_enforceable');
      }
    }
  }

  private async validateAffectedCases(
    db: PoolClient, labId: string, orgId: string, cases: string[],
  ): Promise<void> {
    if (!cases.length) return;
    if (cases.some((id) => !ID_PATTERN.test(id))) throw new Rejection(422, 'invalid_precedent');
    const { rows } = await db.query<{ case_id: string; org_id: string }>(`
      SELECT case_id::text AS case_id, org_id FROM cases
      WHERE lab_id=$1 AND case_id::text = ANY($2::text[])`, [labId, cases]);
    if (rows.length !== cases.length) throw new Rejection(422, 'invalid_affected_case');
    if (rows.some((row) => row.org_id !== orgId))
      throw new Rejection(422, 'affected_case_org_mismatch');
  }

  private async previewMatchingCases(
    db: PoolClient, labId: string, orgId: string, affectedCases: string[],
  ): Promise<PrecedentCaseSummary[]> {
    const { rows } = affectedCases.length
      ? await db.query<{
          case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
          org_id: string; native_invoice_id: string;
        }>(`
          SELECT case_id::text AS case_id, revision, owner, status, org_id, native_invoice_id
          FROM cases WHERE lab_id=$1 AND org_id=$2 AND case_id::text = ANY($3::text[])
          ORDER BY opened_at, case_id LIMIT 100`, [labId, orgId, affectedCases])
      : await db.query<{
          case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
          org_id: string; native_invoice_id: string;
        }>(`
          SELECT case_id::text AS case_id, revision, owner, status, org_id, native_invoice_id
          FROM cases WHERE lab_id=$1 AND org_id=$2
          ORDER BY opened_at, case_id LIMIT 100`, [labId, orgId]);
    return rows;
  }

  private async previewEffect(
    db: PoolClient, labId: string, restriction: PrecedentRestriction | undefined,
  ): Promise<PrecedentAuthorityEffect> {
    if (!restriction) {
      return {
        kind: 'none', grant_id: null, from_revision: null, to_revision_preview: null,
        targets_removed: [], max_amount: null, valid_from: null, valid_until: null,
        narrows_only: false, grants_rights: false,
        summary: 'Expectation only. It grants no authority and changes no grant.',
      };
    }
    if (restriction.exclusions_add !== undefined) {
      throw new Rejection(422, 'restriction_not_enforceable');
    }
    const { rows: [row] } = await db.query<{
      revision: number; status: string; grant_body: unknown;
    }>(`
      SELECT revision, status, grant_body FROM p08_authority_grants
      WHERE lab_id=$1 AND grant_id=$2`, [labId, restriction.grant_id]);
    if (!row || row.status === 'revoked' || !Value.Check(StandingGrant, row.grant_body) ||
        row.grant_body.status === 'revoked') {
      return {
        kind: 'none', grant_id: restriction.grant_id,
        from_revision: row ? row.revision : null, to_revision_preview: null,
        targets_removed: [], max_amount: null, valid_from: null, valid_until: null,
        narrows_only: false, grants_rights: false,
        summary: 'The named grant is missing or revoked, so no restriction can be applied; the expectation alone grants nothing.',
      };
    }
    const prior = row.grant_body;
    const next = narrowedGrant(prior, restriction, prior.updated_at);
    const targetsRemoved = prior.allowed_targets.filter((ref) => !next.allowed_targets.includes(ref));
    const summary = [
      `revision ${prior.revision} -> ${next.revision}`,
      `targets removed: ${targetsRemoved.length ? targetsRemoved.join(', ') : 'none'}`,
      `max_amount ${next.limit.max_amount} ${next.limit.currency}`,
      `window ${next.valid_from} to ${next.valid_until}`,
      'Grants no rights.',
    ].join('; ').slice(0, 400);
    return {
      kind: 'narrow_grant', grant_id: restriction.grant_id,
      from_revision: prior.revision, to_revision_preview: next.revision,
      targets_removed: targetsRemoved, max_amount: next.limit.max_amount,
      valid_from: next.valid_from, valid_until: next.valid_until,
      narrows_only: true, grants_rights: false, summary,
    };
  }

  async previewPrecedent(actor: Member, input: unknown): Promise<PrecedentPreview> {
    if (!Value.Check(PrecedentPreviewInput, input)) throw new Rejection(422, 'invalid_precedent');
    this.validatePrecedentFields(input);
    return this.tx(async (db) => {
      await this.role(db, actor);
      await this.validateAffectedCases(db, actor.labId, input.org_id, input.affected_cases);
      const matching = await this.previewMatchingCases(db, actor.labId, input.org_id, input.affected_cases);
      const effect = await this.previewEffect(db, actor.labId, input.restriction);
      const view: PrecedentPreview = {
        v: '1.0', lab_id: actor.labId, matching_cases: matching,
        authority_effect: effect, expectation_grants_rights: false,
      };
      if (!Value.Check(PrecedentPreview, view)) throw new Error('invalid_precedent_preview');
      return view;
    });
  }

  private async applyRestriction(
    db: PoolClient, actor: Member, at: string,
    restriction: PrecedentRestriction, precedentId: string,
  ): Promise<{ grant_id: string; from_revision: number; to_revision: number }> {
    const { rows: [row] } = await db.query<{
      grant_id: string; revision: number; status: string; grant_body: unknown;
    }>(`
      SELECT grant_id, revision, status, grant_body FROM p08_authority_grants
      WHERE lab_id=$1 AND grant_id=$2 FOR UPDATE`, [actor.labId, restriction.grant_id]);
    if (!row) throw new Rejection(404, 'grant_not_found');
    if (row.status === 'revoked') throw new Rejection(409, 'grant_not_active');
    if (!Value.Check(StandingGrant, row.grant_body)) throw new Error('invalid_standing_grant');
    const prior = row.grant_body;
    if (prior.status === 'revoked') throw new Rejection(409, 'grant_not_active');
    const next = narrowedGrant(prior, restriction, at);
    await db.query(`
      UPDATE p08_authority_grants SET revision=$3, status=$4, grant_body=$5::jsonb, updated_at=$6
      WHERE lab_id=$1 AND grant_id=$2`, [
      actor.labId, next.grant_id, next.revision, next.status, JSON.stringify(next), next.updated_at,
    ]);
    const requestId = `${precedentId}:restriction:${next.revision}`;
    const requestRecord = JSON.stringify({
      v: '1.0', request_id: requestId, kind: 'revise_grant', expected_revision: prior.revision,
      grant_id: next.grant_id, action: next.action, org_id: next.org_id,
      invoice_class: next.invoice_class, allowed_targets: next.allowed_targets,
      exclusions: next.exclusions, evidence_condition: next.evidence_condition, limit: next.limit,
      allowed_impact: next.allowed_impact, valid_from: next.valid_from, valid_until: next.valid_until,
      reversal: next.reversal, expiry_behavior: next.expiry_behavior,
      source: 'precedent_restriction', precedent_id: precedentId,
    });
    await db.query(`
      INSERT INTO p08_authority_changes(lab_id,principal_id,request_id,grant_id,request,result,recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
      actor.labId, actor.principalId, requestId, next.grant_id, requestRecord,
      JSON.stringify(next), at,
    ]);
    return { grant_id: next.grant_id, from_revision: prior.revision, to_revision: next.revision };
  }

  private async precedentReplay(
    db: PoolClient, actor: Member, requestId: string, record: string,
  ): Promise<PrecedentView | null> {
    const { rows: [prior] } = await db.query<{ matches: boolean; result: unknown }>(`
      SELECT request = $4::jsonb AS matches, result FROM p10_precedent_requests
      WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
      actor.labId, actor.principalId, requestId, record,
    ]);
    if (!prior) return null;
    if (!prior.matches) throw new Rejection(409, 'request_conflict');
    if (!Value.Check(PrecedentView, prior.result)) throw new Error('invalid_precedent_view');
    return prior.result;
  }

  private async savePrecedentTx(
    db: PoolClient, actor: Member, precedentId: string, requestId: string, record: string,
    view: PrecedentView, at: string,
  ): Promise<PrecedentView> {
    await db.query(`
      INSERT INTO p10_precedent_requests(lab_id,principal_id,request_id,precedent_id,request,result,recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
      actor.labId, actor.principalId, requestId, precedentId, record, JSON.stringify(view), at,
    ]);
    return view;
  }

  async createPrecedent(actor: Member, input: unknown): Promise<PrecedentView> {
    if (!Value.Check(PrecedentInput, input)) throw new Rejection(422, 'invalid_precedent');
    this.validatePrecedentFields(input);
    const record = JSON.stringify({ target: null, input });
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      await db.query("SELECT set_config('app.actor', $1, true)", [actor.principalId]);
      const replay = await this.precedentReplay(db, actor, input.request_id, record);
      if (replay) return replay;
      await this.validateAffectedCases(db, actor.labId, input.org_id, input.affected_cases);
      const at = this.now();
      const precedentId = `prec-${randomUUID()}`;
      const restrictions: PrecedentBody['restrictions_applied'] = [];
      if (input.restriction) {
        restrictions.push(await this.applyRestriction(db, actor, at, input.restriction, precedentId));
      }
      const body: PrecedentBody = {
        instruction: input.instruction, org_id: input.org_id, identities: [...input.identities],
        operation: input.operation, exception: input.exception,
        valid_from: input.valid_from, valid_until: input.valid_until,
        affected_cases: [...input.affected_cases], author: actor.principalId,
        created_at: at, updated_at: at, revoked: null, restrictions_applied: restrictions,
      };
      await this.insertPrecedent(db, actor, precedentId, body, at);
      const row: PrecedentRow = {
        precedent_id: precedentId, revision: 1, status: 'active', body,
        created_at: new Date(at), updated_at: new Date(at),
      };
      const view = precedentView(actor.labId, row);
      return this.savePrecedentTx(db, actor, precedentId, input.request_id, record, view, at);
    });
  }

  private async insertPrecedent(
    db: PoolClient, actor: Member, precedentId: string, body: PrecedentBody, at: string,
  ): Promise<void> {
    await db.query(`
      INSERT INTO p10_precedents(lab_id,precedent_id,revision,status,body,created_at,updated_at)
      VALUES ($1,$2,1,'active',$3::jsonb,$4,$4)`, [
      actor.labId, precedentId, JSON.stringify(body), at,
    ]);
    await db.query(`
      INSERT INTO p10_precedent_revisions(lab_id,precedent_id,revision,status,body,change_kind,author,recorded_at)
      VALUES ($1,$2,1,'active',$3::jsonb,'created',$4,$5)`, [
      actor.labId, precedentId, JSON.stringify(body), actor.principalId, at,
    ]);
  }

  private async precedentRow(
    db: PoolClient, labId: string, precedentId: string, lock = false,
  ): Promise<PrecedentRow | undefined> {
    const { rows: [row] } = await db.query<PrecedentRow>(`
      SELECT precedent_id, revision, status, body, created_at, updated_at
      FROM p10_precedents WHERE lab_id=$1 AND precedent_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [labId, precedentId]);
    return row;
  }

  async revisePrecedent(actor: Member, precedentId: string, input: unknown): Promise<PrecedentView> {
    if (typeof precedentId !== 'string' || !ID_PATTERN.test(precedentId) ||
        !Value.Check(PrecedentRevisionInput, input)) {
      throw new Rejection(422, 'invalid_precedent');
    }
    this.validatePrecedentFields(input);
    const record = JSON.stringify({ target: precedentId, input });
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      await db.query("SELECT set_config('app.actor', $1, true)", [actor.principalId]);
      const replay = await this.precedentReplay(db, actor, input.request_id, record);
      if (replay) return replay;
      const existing = await this.precedentRow(db, actor.labId, precedentId, true);
      if (!existing) throw new Rejection(404, 'precedent_not_found');
      if (existing.revision !== input.expected_revision)
        throw new Rejection(409, 'precedent_revision_conflict');
      if (existing.status === 'revoked') throw new Rejection(409, 'precedent_revoked');
      await this.validateAffectedCases(db, actor.labId, input.org_id, input.affected_cases);
      const at = this.now();
      const restrictions = [...existing.body.restrictions_applied];
      if (input.restriction) {
        restrictions.push(await this.applyRestriction(db, actor, at, input.restriction, precedentId));
      }
      const revision = existing.revision + 1;
      const body: PrecedentBody = {
        instruction: input.instruction, org_id: input.org_id, identities: [...input.identities],
        operation: input.operation, exception: input.exception,
        valid_from: input.valid_from, valid_until: input.valid_until,
        affected_cases: [...input.affected_cases], author: existing.body.author,
        created_at: existing.body.created_at, updated_at: at, revoked: null,
        restrictions_applied: restrictions,
      };
      await db.query(`
        UPDATE p10_precedents SET revision=$3, status='active', body=$4::jsonb, updated_at=$5
        WHERE lab_id=$1 AND precedent_id=$2`, [
        actor.labId, precedentId, revision, JSON.stringify(body), at,
      ]);
      await db.query(`
        INSERT INTO p10_precedent_revisions(lab_id,precedent_id,revision,status,body,change_kind,author,recorded_at)
        VALUES ($1,$2,$3,'active',$4::jsonb,'edited',$5,$6)`, [
        actor.labId, precedentId, revision, JSON.stringify(body), actor.principalId, at,
      ]);
      const view = precedentView(actor.labId, {
        precedent_id: precedentId, revision, status: 'active', body,
        created_at: existing.created_at, updated_at: new Date(at),
      });
      return this.savePrecedentTx(db, actor, precedentId, input.request_id, record, view, at);
    });
  }

  async revokePrecedent(actor: Member, precedentId: string, input: unknown): Promise<PrecedentView> {
    if (typeof precedentId !== 'string' || !ID_PATTERN.test(precedentId) ||
        !Value.Check(PrecedentRevokeInput, input)) {
      throw new Rejection(422, 'invalid_precedent_revoke');
    }
    const record = JSON.stringify({ target: precedentId, input });
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const replay = await this.precedentReplay(db, actor, input.request_id, record);
      if (replay) return replay;
      const existing = await this.precedentRow(db, actor.labId, precedentId, true);
      if (!existing) throw new Rejection(404, 'precedent_not_found');
      if (existing.revision !== input.expected_revision)
        throw new Rejection(409, 'precedent_revision_conflict');
      if (existing.status === 'revoked') throw new Rejection(409, 'precedent_revoked');
      const at = this.now();
      const revision = existing.revision + 1;
      const body: PrecedentBody = {
        ...existing.body,
        updated_at: at,
        revoked: { at, by: actor.principalId, reason: input.reason },
      };
      await db.query(`
        UPDATE p10_precedents SET revision=$3, status='revoked', body=$4::jsonb, updated_at=$5
        WHERE lab_id=$1 AND precedent_id=$2`, [
        actor.labId, precedentId, revision, JSON.stringify(body), at,
      ]);
      await db.query(`
        INSERT INTO p10_precedent_revisions(lab_id,precedent_id,revision,status,body,change_kind,author,recorded_at)
        VALUES ($1,$2,$3,'revoked',$4::jsonb,'revoked',$5,$6)`, [
        actor.labId, precedentId, revision, JSON.stringify(body), actor.principalId, at,
      ]);
      const view = precedentView(actor.labId, {
        precedent_id: precedentId, revision, status: 'revoked', body,
        created_at: existing.created_at, updated_at: new Date(at),
      });
      return this.savePrecedentTx(db, actor, precedentId, input.request_id, record, view, at);
    });
  }

  async listPrecedents(actor: Member): Promise<PrecedentsRead> {
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows } = await db.query<PrecedentRow>(`
        SELECT precedent_id, revision, status, body, created_at, updated_at
        FROM p10_precedents WHERE lab_id=$1 ORDER BY created_at, precedent_id LIMIT 100`,
        [actor.labId]);
      const view: PrecedentsRead = {
        v: '1.0', lab_id: actor.labId,
        precedents: rows.map((row) => precedentView(actor.labId, row)),
      };
      if (!Value.Check(PrecedentsRead, view)) throw new Error('invalid_precedents_read');
      return view;
    });
  }

  async precedentHistory(actor: Member, precedentId: string): Promise<PrecedentHistoryRead> {
    if (typeof precedentId !== 'string' || !ID_PATTERN.test(precedentId))
      throw new Rejection(422, 'invalid_precedent_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const existing = await this.precedentRow(db, actor.labId, precedentId);
      if (!existing) throw new Rejection(404, 'precedent_not_found');
      const { rows } = await db.query<PrecedentRevisionRow>(`
        SELECT revision, status, body, change_kind, author, recorded_at
        FROM p10_precedent_revisions WHERE lab_id=$1 AND precedent_id=$2
        ORDER BY revision`, [actor.labId, precedentId]);
      const view: PrecedentHistoryRead = {
        v: '1.0', lab_id: actor.labId, precedent_id: precedentId,
        revisions: rows.map(precedentRevisionView),
      };
      if (!Value.Check(PrecedentHistoryRead, view)) throw new Error('invalid_precedent_history');
      return view;
    });
  }

  async checkPrecedents(actor: Member, input: unknown): Promise<PrecedentMatchView> {
    if (!Value.Check(PrecedentCheckInput, input)) throw new Rejection(422, 'invalid_precedent_check');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const current = await this.caseFor(db, actor.labId, input.case_id);
      if (!current) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<PrecedentRow>(`
        SELECT precedent_id, revision, status, body, created_at, updated_at
        FROM p10_precedents
        WHERE lab_id=$1 AND body->>'org_id'=$2 AND body->>'operation'=$3
        ORDER BY created_at, precedent_id LIMIT 100`, [
        actor.labId, current.org_id, input.operation,
      ]);
      const nowMs = Date.parse(this.now());
      const wantIdentities = [...input.identities].sort();
      const matched: PrecedentMatchView['matched'] = [];
      const invalidated: PrecedentMatchView['invalidated'] = [];
      for (const row of rows) {
        const body = row.body;
        if (row.status === 'revoked' || body.revoked) {
          invalidated.push({
            precedent_id: row.precedent_id, revision: row.revision, instruction: body.instruction,
            reason: 'precedent_revoked',
            detail: body.revoked
              ? `Revoked by ${body.revoked.by} at ${body.revoked.at}: ${body.revoked.reason}`.slice(0, 400)
              : 'Revoked.',
            changed_facts: ['revocation'],
          });
          continue;
        }
        if (nowMs < Date.parse(body.valid_from)) {
          invalidated.push({
            precedent_id: row.precedent_id, revision: row.revision, instruction: body.instruction,
            reason: 'not_yet_valid',
            detail: `Changed fact: time. The precedent starts at ${body.valid_from}.`,
            changed_facts: ['time'],
          });
          continue;
        }
        if (nowMs >= Date.parse(body.valid_until)) {
          invalidated.push({
            precedent_id: row.precedent_id, revision: row.revision, instruction: body.instruction,
            reason: 'expired',
            detail: `Changed fact: time. The precedent ended at ${body.valid_until}.`,
            changed_facts: ['time'],
          });
          continue;
        }
        if (body.affected_cases.length && !body.affected_cases.includes(input.case_id)) {
          invalidated.push({
            precedent_id: row.precedent_id, revision: row.revision, instruction: body.instruction,
            reason: 'outside_affected_cases',
            detail: `Changed fact: scope. This case is outside the precedent's affected cases (${body.affected_cases.join(', ')}).`.slice(0, 400),
            changed_facts: ['scope'],
          });
          continue;
        }
        const have = [...body.identities].sort();
        if (have.length !== wantIdentities.length || have.some((item, index) => item !== wantIdentities[index])) {
          invalidated.push({
            precedent_id: row.precedent_id, revision: row.revision, instruction: body.instruction,
            reason: 'identity_changed',
            detail: `Changed fact: identity. Precedent identities [${have.join(', ')}], current [${wantIdentities.join(', ')}].`.slice(0, 400),
            changed_facts: ['identity'],
          });
          continue;
        }
        matched.push({
          precedent_id: row.precedent_id, revision: row.revision, instruction: body.instruction,
          exception: body.exception, matched_reason: 'same_scope_identity_operation_window',
        });
      }
      const view: PrecedentMatchView = {
        v: '1.0', lab_id: actor.labId, case_id: input.case_id, operation: input.operation,
        matched, invalidated, grants_rights: false,
      };
      if (!Value.Check(PrecedentMatchView, view)) throw new Error('invalid_precedent_match');
      return view;
    });
  }

  // ---------- Findings ----------

  private async validateEvidenceRefs(db: PoolClient, labId: string, refs: string[]): Promise<void> {
    const { rows } = await db.query<{ ref: string }>(`
      SELECT ref::text AS ref FROM observations
      WHERE lab_id=$1 AND ref::text = ANY($2::text[])`, [labId, refs]);
    if (rows.length !== new Set(refs).size) throw new Rejection(422, 'invalid_evidence_ref');
  }

  // Optional §16C elevation facts are validated against existing records the
  // author explicitly names: the pinned P07 catalogs, observations cited by the
  // finding, same-case p08_actions and active lab memberships. Validation never
  // fills an omitted field, changes an action or grants authority.
  private async validateElevation(
    db: PoolClient, labId: string, caseId: string, input: FindingInput,
  ): Promise<void> {
    if (input.time_window) {
      const { start, end } = input.time_window;
      if (!isUtc(start) || (end !== null && !isUtc(end)) ||
          (end !== null && Date.parse(end) < Date.parse(start))) {
        throw new Rejection(422, 'invalid_time_window');
      }
    }
    if (input.supported_mappings) {
      const cited = new Set(input.evidence_refs);
      for (const mapping of input.supported_mappings) {
        if (!catalogMappingSupported(
          mapping.framework, mapping.release, mapping.technique_id, mapping.tactic_id) ||
            !mapping.evidence_refs.every((ref) => cited.has(ref))) {
          throw new Rejection(422, 'invalid_mapping');
        }
      }
    }
    if (input.response && input.response.action_ids.length) {
      const ids = input.response.action_ids;
      const { rows } = await db.query<{ action_id: string }>(`
        SELECT action_id FROM p08_actions
        WHERE lab_id=$1 AND case_id=$2::uuid AND action_id = ANY($3::text[])`,
      [labId, caseId, ids]);
      if (rows.length !== new Set(ids).size) throw new Rejection(422, 'invalid_action_ref');
    }
    const ownerIds = new Set<string>();
    if (input.owner_principal_id !== undefined) ownerIds.add(input.owner_principal_id);
    for (const obligation of input.remaining_obligations ?? []) {
      if (obligation.due_at !== null && !isUtc(obligation.due_at)) {
        throw new Rejection(422, 'invalid_obligation');
      }
      if (obligation.owner_principal_id !== null) ownerIds.add(obligation.owner_principal_id);
    }
    if (ownerIds.size) {
      const ids = [...ownerIds];
      const { rows } = await db.query<{ principal_id: string }>(`
        SELECT principal_id FROM memberships
        WHERE lab_id=$1 AND principal_id = ANY($2::text[]) AND revoked_at IS NULL`,
      [labId, ids]);
      if (rows.length !== ids.length) throw new Rejection(422, 'invalid_owner');
    }
  }

  private findingView(row: {
    lab_id: string; finding_id: string; case_id: string; corrects_finding_id: string | null;
    body: FindingView; correction_ids: string[];
  }): FindingView {
    const view: FindingView = {
      ...row.body,
      v: '1.0', lab_id: row.lab_id, finding_id: row.finding_id, case_id: row.case_id,
      corrects_finding_id: row.corrects_finding_id,
      correction_ids: row.correction_ids,
    };
    if (!Value.Check(FindingView, view)) throw new Error('invalid_finding_view');
    return view;
  }

  private async correctionMap(db: PoolClient, labId: string, findingIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (!findingIds.length) return map;
    const { rows } = await db.query<{ finding_id: string; corrects_finding_id: string }>(`
      SELECT finding_id, corrects_finding_id FROM p10_findings
      WHERE lab_id=$1 AND corrects_finding_id = ANY($2::text[])
      ORDER BY recorded_at, finding_id`, [labId, findingIds]);
    for (const row of rows) {
      const list = map.get(row.corrects_finding_id) ?? [];
      list.push(row.finding_id);
      map.set(row.corrects_finding_id, list);
    }
    return map;
  }

  private async writeFinding(
    actor: Member, caseId: string, correctsFindingId: string | null, input: FindingInput,
  ): Promise<FindingView> {
    const record = JSON.stringify({ corrects_finding_id: correctsFindingId, input });
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const { rows: [prior] } = await db.query<{
        matches: boolean; case_id: string; corrects_finding_id: string | null; body: FindingView;
        finding_id: string;
      }>(`
        SELECT request = $4::jsonb AS matches, case_id::text AS case_id, corrects_finding_id,
               body, finding_id
        FROM p10_findings WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.case_id !== caseId ||
            prior.corrects_finding_id !== correctsFindingId) {
          throw new Rejection(409, 'request_conflict');
        }
        const corrections = await this.correctionMap(db, actor.labId, [prior.finding_id]);
        return this.findingView({
          lab_id: actor.labId, finding_id: prior.finding_id, case_id: prior.case_id,
          corrects_finding_id: prior.corrects_finding_id, body: prior.body,
          correction_ids: corrections.get(prior.finding_id) ?? [],
        });
      }
      const current = await this.caseFor(db, actor.labId, caseId);
      if (!current) throw new Rejection(404, 'case_not_found');
      await this.validateEvidenceRefs(db, actor.labId, input.evidence_refs);
      await this.validateElevation(db, actor.labId, caseId, input);
      const at = this.now();
      const findingId = `fnd-${randomUUID()}`;
      const body: FindingView = {
        v: '1.0', lab_id: actor.labId, finding_id: findingId, case_id: caseId,
        subject: input.subject, observed_behavior: input.observed_behavior, severity: input.severity,
        why: input.why, contrary_evidence: [...input.contrary_evidence],
        uncertainty: input.uncertainty, evidence_refs: [...input.evidence_refs],
        ...(input.impact !== undefined ? { impact: input.impact } : {}),
        ...(input.time_window !== undefined ? {
          time_window: { start: input.time_window.start, end: input.time_window.end },
        } : {}),
        ...(input.supported_mappings !== undefined ? {
          supported_mappings: input.supported_mappings.map((mapping) => ({
            framework: mapping.framework, release: mapping.release,
            technique_id: mapping.technique_id, tactic_id: mapping.tactic_id,
            evidence_refs: [...mapping.evidence_refs], why: mapping.why,
          })),
        } : {}),
        ...(input.affected_parties !== undefined ? {
          affected_parties: input.affected_parties.map((party) => ({
            name: party.name,
            ...(party.kind !== undefined ? { kind: party.kind } : {}),
            ...(party.detail !== undefined ? { detail: party.detail } : {}),
          })),
        } : {}),
        ...(input.response !== undefined ? {
          response: { summary: input.response.summary, action_ids: [...input.response.action_ids] },
        } : {}),
        ...(input.remaining_obligations !== undefined ? {
          remaining_obligations: input.remaining_obligations.map((obligation) => ({
            summary: obligation.summary, owner_principal_id: obligation.owner_principal_id,
            due_at: obligation.due_at,
          })),
        } : {}),
        ...(input.owner_principal_id !== undefined ? { owner_principal_id: input.owner_principal_id } : {}),
        authored_by: actor.principalId, recorded_at: at,
        corrects_finding_id: correctsFindingId, correction_ids: [],
      };
      if (!Value.Check(FindingView, body)) throw new Error('invalid_finding_view');
      await db.query(`
        INSERT INTO p10_findings(
          lab_id,finding_id,case_id,principal_id,request_id,corrects_finding_id,request,body,recorded_at)
        VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9)`, [
        actor.labId, findingId, caseId, actor.principalId, input.request_id, correctsFindingId,
        record, JSON.stringify(body), at,
      ]);
      return body;
    });
  }

  async createFinding(actor: Member, caseId: string, input: unknown): Promise<FindingView> {
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId) ||
        !Value.Check(FindingInput, input)) {
      throw new Rejection(422, 'invalid_finding');
    }
    return this.writeFinding(actor, caseId, null, input);
  }

  async correctFinding(actor: Member, findingId: string, input: unknown): Promise<FindingView> {
    if (typeof findingId !== 'string' || !ID_PATTERN.test(findingId) ||
        !Value.Check(FindingInput, input)) {
      throw new Rejection(422, 'invalid_finding_correction');
    }
    const caseId = await this.tx(async (db) => {
      await this.role(db, actor, true);
      const { rows: [original] } = await db.query<{ case_id: string }>(`
        SELECT case_id::text AS case_id FROM p10_findings
        WHERE lab_id=$1 AND finding_id=$2`, [actor.labId, findingId]);
      if (!original) throw new Rejection(404, 'finding_not_found');
      return original.case_id;
    });
    return this.writeFinding(actor, caseId, findingId, input);
  }

  async findingsForCase(actor: Member, caseId: string): Promise<FindingsRead> {
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId))
      throw new Rejection(422, 'invalid_case_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const current = await this.caseFor(db, actor.labId, caseId);
      if (!current) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<{
        finding_id: string; case_id: string; corrects_finding_id: string | null; body: FindingView;
      }>(`
        SELECT finding_id, case_id::text AS case_id, corrects_finding_id, body
        FROM p10_findings WHERE lab_id=$1 AND case_id=$2::uuid
        ORDER BY recorded_at, finding_id LIMIT 100`, [actor.labId, caseId]);
      const corrections = await this.correctionMap(
        db, actor.labId, rows.map((row) => row.finding_id));
      const findings = rows.map((row) => this.findingView({
        lab_id: actor.labId, finding_id: row.finding_id, case_id: row.case_id,
        corrects_finding_id: row.corrects_finding_id, body: row.body,
        correction_ids: corrections.get(row.finding_id) ?? [],
      }));
      const view: FindingsRead = { v: '1.0', lab_id: actor.labId, case_id: caseId, findings };
      if (!Value.Check(FindingsRead, view)) throw new Error('invalid_findings_read');
      return view;
    });
  }

  // ---------- Shared chat (private thread per analyst per case) ----------

  async conversation(actor: Member, query: unknown): Promise<ConversationRead> {
    if (!Value.Check(ConversationQuery, query)) throw new Rejection(422, 'invalid_conversation_query');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const current = await this.caseFor(db, actor.labId, query.case_id);
      if (!current) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<{ body: unknown }>(`
        SELECT body FROM p10_chat_messages
        WHERE lab_id=$1 AND principal_id=$2 AND case_id=$3::uuid
        ORDER BY recorded_at, message_id LIMIT 200`, [
        actor.labId, actor.principalId, query.case_id,
      ]);
      const messages = rows.map((row) => {
        if (!Value.Check(ChatMessageView, row.body)) throw new Error('invalid_chat_message');
        return row.body;
      });
      const { rows: drafts } = query.object_ref
        ? await db.query<{
            object_ref: string; draft_revision: number; base_revision: number;
            body: DraftBody; updated_at: Date;
          }>(`
            SELECT object_ref, draft_revision, base_revision, body, updated_at
            FROM p10_drafts
            WHERE lab_id=$1 AND principal_id=$2 AND case_id=$3::uuid
              AND object_kind='chat' AND object_ref=$4`, [
            actor.labId, actor.principalId, query.case_id, query.object_ref,
          ])
        : await db.query<{
            object_ref: string; draft_revision: number; base_revision: number;
            body: DraftBody; updated_at: Date;
          }>(`
            SELECT object_ref, draft_revision, base_revision, body, updated_at
            FROM p10_drafts
            WHERE lab_id=$1 AND principal_id=$2 AND case_id=$3::uuid AND object_kind='chat'
            ORDER BY updated_at DESC, object_ref DESC LIMIT 1`, [
            actor.labId, actor.principalId, query.case_id,
          ]);
      const draftRow = drafts[0];
      let draftBody: DraftBody | null = null;
      if (draftRow) {
        if (!Value.Check(DraftBody, draftRow.body)) throw new Error('invalid_draft_view');
        draftBody = draftRow.body;
      }
      const draft = draftRow && draftBody ? {
        object_ref: draftRow.object_ref, draft_revision: draftRow.draft_revision,
        base_revision: draftRow.base_revision, body: draftBody,
        updated_at: draftRow.updated_at.toISOString(),
        object_changed: draftRow.base_revision !== current.revision,
      } : null;
      const view: ConversationRead = {
        v: '1.0', lab_id: actor.labId, case_id: query.case_id,
        principal_id: actor.principalId, messages, draft, scope_change_is_explicit: true,
      };
      if (!Value.Check(ConversationRead, view)) throw new Error('invalid_conversation_read');
      return view;
    });
  }

  async postMessage(actor: Member, input: unknown): Promise<ChatMessageView> {
    if (!Value.Check(ChatMessageInput, input)) throw new Rejection(422, 'invalid_chat_message');
    const record = JSON.stringify(input);
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const { rows: [prior] } = await db.query<{
        matches: boolean; case_id: string; body: unknown;
      }>(`
        SELECT request = $4::jsonb AS matches, case_id::text AS case_id, body
        FROM p10_chat_messages WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.case_id !== input.case_id)
          throw new Rejection(409, 'request_conflict');
        if (!Value.Check(ChatMessageView, prior.body)) throw new Error('invalid_chat_message');
        return prior.body;
      }
      const current = await this.caseFor(db, actor.labId, input.case_id);
      if (!current) throw new Rejection(404, 'case_not_found');
      const at = this.now();
      const view: ChatMessageView = {
        v: '1.0', lab_id: actor.labId, message_id: `msg-${randomUUID()}`,
        case_id: input.case_id, thread_case_id: input.case_id, author_id: actor.principalId,
        body: input.body, object_ref: input.object_ref ?? null,
        kind: 'message', can_approve: false, created_at: at,
      };
      if (!Value.Check(ChatMessageView, view)) throw new Error('invalid_chat_message');
      await db.query(`
        INSERT INTO p10_chat_messages(lab_id,message_id,case_id,principal_id,request_id,request,body,recorded_at)
        VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8)`, [
        actor.labId, view.message_id, input.case_id, actor.principalId, input.request_id,
        record, JSON.stringify(view), at,
      ]);
      return view;
    });
  }

  // ---------- Drafts ----------

  private async objectRevision(
    db: PoolClient, labId: string, caseId: string, kind: string, objectRef: string,
  ): Promise<number> {
    const current = await this.caseFor(db, labId, caseId);
    if (!current) throw new Rejection(404, 'case_not_found');
    if (kind === 'action_decision') {
      const { rows: [action] } = await db.query<{ revision: number }>(`
        SELECT revision FROM p08_actions
        WHERE lab_id=$1 AND action_id=$2 AND case_id=$3::uuid`, [labId, objectRef, caseId]);
      if (!action) throw new Rejection(422, 'invalid_draft_object');
      return action.revision;
    }
    return current.revision;
  }

  private draftView(
    actor: Member, row: {
      case_id: string; object_kind: string; object_ref: string; draft_revision: number;
      base_revision: number; body: DraftBody; updated_by: string; updated_at: Date;
    }, currentObjectRevision: number | null,
  ): DraftView {
    const view: DraftView = {
      v: '1.0', lab_id: actor.labId, case_id: row.case_id,
      object_kind: row.object_kind as DraftView['object_kind'], object_ref: row.object_ref,
      draft_revision: row.draft_revision, base_revision: row.base_revision,
      body: row.body, updated_by: row.updated_by, updated_at: row.updated_at.toISOString(),
      object_changed: currentObjectRevision === null ? true : row.base_revision !== currentObjectRevision,
      current_object_revision: currentObjectRevision,
    };
    if (!Value.Check(DraftView, view)) throw new Error('invalid_draft_view');
    return view;
  }

  async saveDraft(actor: Member, input: unknown): Promise<DraftView> {
    if (!Value.Check(DraftInput, input) || !ID_PATTERN.test(input.case_id) ||
        !ID_PATTERN.test(input.object_ref)) {
      throw new Rejection(422, 'invalid_draft');
    }
    if (Object.keys(input.body).length > 30 || JSON.stringify(input.body).length > 8000) {
      throw new Rejection(422, 'invalid_draft');
    }
    const record = JSON.stringify(input);
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const { rows: [prior] } = await db.query<{ matches: boolean; result: unknown }>(`
        SELECT request = $4::jsonb AS matches, result FROM p10_draft_requests
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        if (!Value.Check(DraftView, prior.result)) throw new Error('invalid_draft_view');
        return prior.result;
      }
      const objectRevision = await this.objectRevision(
        db, actor.labId, input.case_id, input.object_kind, input.object_ref);
      const { rows: [existing] } = await db.query<{ draft_revision: number }>(`
        SELECT draft_revision FROM p10_drafts
        WHERE lab_id=$1 AND principal_id=$2 AND case_id=$3::uuid
          AND object_kind=$4 AND object_ref=$5 FOR UPDATE`, [
        actor.labId, actor.principalId, input.case_id, input.object_kind, input.object_ref,
      ]);
      const currentRevision = existing?.draft_revision ?? 0;
      if (input.expected_draft_revision !== currentRevision)
        throw new Rejection(409, 'draft_revision_conflict');
      const at = this.now();
      const nextRevision = currentRevision + 1;
      await db.query(`
        INSERT INTO p10_drafts(lab_id,principal_id,case_id,object_kind,object_ref,draft_revision,
          base_revision,body,updated_by,updated_at)
        VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8::jsonb,$9,$10)
        ON CONFLICT (lab_id,principal_id,case_id,object_kind,object_ref) DO UPDATE SET
          draft_revision=EXCLUDED.draft_revision, base_revision=EXCLUDED.base_revision,
          body=EXCLUDED.body, updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at`, [
        actor.labId, actor.principalId, input.case_id, input.object_kind, input.object_ref,
        nextRevision, input.base_revision, JSON.stringify(input.body), actor.principalId, at,
      ]);
      const view = this.draftView(actor, {
        case_id: input.case_id, object_kind: input.object_kind, object_ref: input.object_ref,
        draft_revision: nextRevision, base_revision: input.base_revision, body: input.body,
        updated_by: actor.principalId, updated_at: new Date(at),
      }, objectRevision);
      await db.query(`
        INSERT INTO p10_draft_requests(lab_id,principal_id,request_id,case_id,request,result,recorded_at)
        VALUES ($1,$2,$3,$4::uuid,$5,$6,$7)`, [
        actor.labId, actor.principalId, input.request_id, input.case_id, record,
        JSON.stringify(view), at,
      ]);
      return view;
    });
  }

  async listDrafts(actor: Member, query: unknown): Promise<DraftsRead> {
    if (!Value.Check(DraftsQuery, query)) throw new Rejection(422, 'invalid_drafts_query');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const filters: string[] = ['lab_id=$1', 'principal_id=$2'];
      const values: unknown[] = [actor.labId, actor.principalId];
      if (query.case_id) {
        values.push(query.case_id);
        filters.push(`case_id=$${values.length}::uuid`);
      }
      if (query.object_kind) {
        values.push(query.object_kind);
        filters.push(`object_kind=$${values.length}`);
      }
      if (query.object_ref) {
        values.push(query.object_ref);
        filters.push(`object_ref=$${values.length}`);
      }
      const { rows } = await db.query<{
        case_id: string; object_kind: string; object_ref: string; draft_revision: number;
        base_revision: number; body: DraftBody; updated_by: string; updated_at: Date;
      }>(`
        SELECT case_id::text AS case_id, object_kind, object_ref, draft_revision, base_revision,
               body, updated_by, updated_at
        FROM p10_drafts WHERE ${filters.join(' AND ')}
        ORDER BY case_id, object_kind, object_ref LIMIT 100`, values);
      const drafts: DraftView[] = [];
      for (const row of rows) {
        let currentObjectRevision: number | null = null;
        try {
          currentObjectRevision = await this.objectRevision(
            db, actor.labId, row.case_id, row.object_kind, row.object_ref);
        } catch (error) {
          if (!(error instanceof Rejection)) throw error;
        }
        drafts.push(this.draftView(actor, row, currentObjectRevision));
      }
      const view: DraftsRead = { v: '1.0', lab_id: actor.labId, drafts };
      if (!Value.Check(DraftsRead, view)) throw new Error('invalid_drafts_read');
      return view;
    });
  }

  // ---------- Shift handoff ----------

  private async handoffSnapshot(
    db: PoolClient, labId: string, notes: string,
  ): Promise<Omit<HandoffView, 'v' | 'lab_id' | 'handoff_id' | 'created_by' | 'receiver_principal_id' | 'created_at' | 'acknowledged' | 'acknowledgement' | 'next_checks' | 'brief'>> {
    const { rows: caseRows } = await db.query<{
      case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
      org_id: string; native_invoice_id: string; opened_at: Date;
    }>(`
      SELECT case_id::text AS case_id, revision, owner, status, org_id, native_invoice_id, opened_at
      FROM cases WHERE lab_id=$1 AND status='open'
      ORDER BY opened_at, case_id LIMIT 100`, [labId]);
    const openCases: HandoffOpenCase[] = caseRows.map((row) => {
      const item: HandoffOpenCase = {
        case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
        org_id: row.org_id, native_invoice_id: row.native_invoice_id,
        opened_at: row.opened_at.toISOString(),
      };
      if (!Value.Check(HandoffOpenCase, item)) throw new Error('invalid_handoff_case');
      return item;
    });
    const { rows: actionRows } = await db.query<{ view: unknown }>(`
      SELECT view FROM p08_actions
      WHERE lab_id=$1 AND status='awaiting_decision'
      ORDER BY created_at, action_id LIMIT 100`, [labId]);
    const waiting: HandoffWaitingDecision[] = actionRows.map((row) => {
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      const view = row.view;
      const item: HandoffWaitingDecision = {
        action_id: view.action_id, case_id: view.case_id,
        capability: view.request.capability, status: 'awaiting_decision',
        revision: view.revision, requested_at: view.requested.at,
        requested_by: view.requested.by,
      };
      if (!Value.Check(HandoffWaitingDecision, item)) throw new Error('invalid_handoff_waiting');
      return item;
    });
    const pauses = await this.pauseStateView(db, labId);
    const { rows: grantRows } = await db.query<{ grant_body: unknown }>(`
      SELECT grant_body FROM p08_authority_grants
      WHERE lab_id=$1 AND status='active' ORDER BY grant_id LIMIT 100`, [labId]);
    const activeGrants: StandingGrant[] = [];
    for (const row of grantRows) {
      if (!Value.Check(StandingGrant, row.grant_body)) throw new Error('invalid_standing_grant');
      if (row.grant_body.status === 'active') activeGrants.push(row.grant_body);
    }
    const reconciliations: HandoffReconciliation[] = [];
    const { rows: [p09] } = await db.query<{ reg: string | null }>(
      "SELECT to_regclass('public.p09_payments')::text AS reg");
    if (p09?.reg) {
      const { rows } = await db.query<{
        business_payment_ref: string; case_id: string | null; org_id: string;
        amount_minor: string; currency: 'USD'; workflow_status: HandoffReconciliation['workflow_status'];
        reconciliation_reason: string | null; updated_at: Date;
      }>(`
        SELECT business_payment_ref, case_id::text AS case_id, org_id, amount_minor::text AS amount_minor,
               currency, workflow_status, reconciliation_reason, updated_at
        FROM p09_payments WHERE lab_id=$1 AND needs_reconciliation=true
        ORDER BY business_payment_ref LIMIT 100`, [labId]);
      for (const row of rows) {
        const item: HandoffReconciliation = {
          business_payment_ref: row.business_payment_ref, case_id: row.case_id, org_id: row.org_id,
          amount_minor: Number(row.amount_minor), currency: row.currency,
          workflow_status: row.workflow_status,
          reconciliation_reason: row.reconciliation_reason, updated_at: row.updated_at.toISOString(),
        };
        if (!Value.Check(HandoffReconciliation, item)) throw new Error('invalid_handoff_reconciliation');
        reconciliations.push(item);
      }
    }
    return {
      open_cases: openCases, waiting_decisions: waiting, pauses,
      active_grants: activeGrants, unresolved_reconciliations: reconciliations, notes,
    };
  }

  // Optional handoff next-check facts name an exact open case from the same
  // immutable snapshot, one active lab member owner and a valid UTC due time.
  // Validation never fills an omitted field, invents a case or grants authority.
  private async validateNextChecks(
    db: PoolClient, labId: string, openCases: HandoffOpenCase[],
    nextChecks: HandoffInput['next_checks'],
  ): Promise<void> {
    if (!nextChecks?.length) return;
    const seen = new Set<string>();
    for (const check of nextChecks) {
      if (!isUtc(check.due_at) || seen.has(check.case_id)) {
        throw new Rejection(422, 'invalid_next_check');
      }
      seen.add(check.case_id);
    }
    const openCaseIds = new Set(openCases.map((item) => item.case_id));
    if (!nextChecks.every((check) => openCaseIds.has(check.case_id))) {
      throw new Rejection(422, 'invalid_next_check_case');
    }
    const ownerIds = [...new Set(nextChecks.map((check) => check.owner_principal_id))];
    const { rows: owners } = await db.query<{ principal_id: string }>(`
      SELECT principal_id FROM memberships
      WHERE lab_id=$1 AND principal_id = ANY($2::text[]) AND revoked_at IS NULL`,
    [labId, ownerIds]);
    if (owners.length !== ownerIds.length) throw new Rejection(422, 'invalid_owner');
  }

  // Optional per-case brief entries name an exact open case from the same
  // immutable snapshot, pending decisions from that snapshot for that exact
  // case, and stored lab observations linked to that exact case (opening
  // evidence, an attach change, or a recorded finding citing the ref). Analyst
  // text is stored exactly as supplied; validation never fills a missing field
  // or invents a link.
  private async validateBrief(
    db: PoolClient, labId: string, openCases: HandoffOpenCase[],
    waitingDecisions: HandoffWaitingDecision[], brief: HandoffInput['brief'],
  ): Promise<void> {
    if (!brief || brief.length === 0) return;
    const seenCases = new Set<string>();
    for (const entry of brief) {
      if (seenCases.has(entry.case_id)) throw new Rejection(422, 'invalid_brief');
      seenCases.add(entry.case_id);
      if ((entry.last_effect === null) !== (entry.last_effect_at === null)) {
        throw new Rejection(422, 'invalid_brief');
      }
      if (entry.last_effect_at !== null && !isUtc(entry.last_effect_at)) {
        throw new Rejection(422, 'invalid_brief');
      }
      if (new Set(entry.decision_ids).size !== entry.decision_ids.length ||
          new Set(entry.source_refs).size !== entry.source_refs.length) {
        throw new Rejection(422, 'invalid_brief');
      }
    }
    const openCaseIds = new Set(openCases.map((item) => item.case_id));
    if (!brief.every((entry) => openCaseIds.has(entry.case_id))) {
      throw new Rejection(422, 'invalid_brief_case');
    }
    const pendingByCase = new Map<string, Set<string>>();
    for (const decision of waitingDecisions) {
      const ids = pendingByCase.get(decision.case_id) ?? new Set<string>();
      ids.add(decision.action_id);
      pendingByCase.set(decision.case_id, ids);
    }
    for (const entry of brief) {
      const pending = pendingByCase.get(entry.case_id);
      if (!entry.decision_ids.every((id) => pending?.has(id))) {
        throw new Rejection(422, 'invalid_brief_decision');
      }
    }
    const caseIds: string[] = [];
    const refs: string[] = [];
    for (const entry of brief) {
      for (const ref of entry.source_refs) {
        caseIds.push(entry.case_id);
        refs.push(ref);
      }
    }
    if (refs.length) {
      const { rows } = await db.query<{ case_id: string; ref: string }>(`
        WITH wanted(case_id, ref) AS (
          SELECT * FROM unnest($2::text[], $3::text[]) AS item(case_id, ref)
        )
        SELECT DISTINCT w.case_id, w.ref
        FROM wanted w
        WHERE EXISTS (
          SELECT 1 FROM observations o WHERE o.lab_id=$1 AND o.ref::text = w.ref
        ) AND (
          EXISTS (
            SELECT 1 FROM cases c
            WHERE c.lab_id=$1 AND c.case_id::text = w.case_id
              AND c.evidence_ref::text = w.ref
          ) OR EXISTS (
            SELECT 1 FROM case_changes h
            WHERE h.lab_id=$1 AND h.case_id::text = w.case_id
              AND h.change->'input'->>'kind' = 'attach'
              AND h.change->'input'->>'evidence_ref' = w.ref
          ) OR EXISTS (
            SELECT 1 FROM p10_findings f
            WHERE f.lab_id=$1 AND f.case_id::text = w.case_id
              AND jsonb_typeof(f.body->'evidence_refs') = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(f.body->'evidence_refs') AS cited(ref)
                WHERE cited.ref = w.ref
              )
          )
        )`, [labId, caseIds, refs]);
      if (rows.length !== refs.length) throw new Rejection(422, 'invalid_brief_source');
    }
  }

  private buildHandoffView(
    base: HandoffView, ack: { principal_id: string; acknowledged_at: Date } | null,
  ): HandoffView {
    const view: HandoffView = {
      ...base,
      acknowledged: ack !== null,
      acknowledgement: ack ? {
        acknowledged_by: ack.principal_id, acknowledged_at: ack.acknowledged_at.toISOString(),
      } : null,
    };
    if (!Value.Check(HandoffView, view)) throw new Error('invalid_handoff_view');
    return view;
  }

  async createHandoff(actor: Member, input: unknown): Promise<HandoffView> {
    if (!Value.Check(HandoffInput, input)) throw new Rejection(422, 'invalid_handoff');
    const record = JSON.stringify(input);
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const { rows: [prior] } = await db.query<{
        matches: boolean; result: HandoffView;
      }>(`
        SELECT request = $4::jsonb AS matches, result FROM p10_handoffs
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        if (!Value.Check(HandoffView, prior.result)) throw new Error('invalid_handoff_view');
        const { rows: [ack] } = await db.query<{
          principal_id: string; acknowledged_at: Date;
        }>(`
          SELECT principal_id, acknowledged_at FROM p10_handoff_acks
          WHERE lab_id=$1 AND handoff_id=$2`, [actor.labId, prior.result.handoff_id]);
        return this.buildHandoffView(prior.result, ack ?? null);
      }
      const { rowCount } = await db.query(
        'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
        [actor.labId, input.receiver_principal_id]);
      if (!rowCount) throw new Rejection(422, 'invalid_receiver');
      const snapshot = await this.handoffSnapshot(db, actor.labId, input.notes);
      const nextChecks = input.next_checks;
      await this.validateNextChecks(
        db, actor.labId, snapshot.open_cases, nextChecks);
      const brief = input.brief;
      await this.validateBrief(
        db, actor.labId, snapshot.open_cases, snapshot.waiting_decisions, brief);
      const at = this.now();
      const handoffId = `hnd-${randomUUID()}`;
      const view: HandoffView = {
        v: '1.0', lab_id: actor.labId, handoff_id: handoffId,
        created_by: actor.principalId, receiver_principal_id: input.receiver_principal_id,
        created_at: at, ...snapshot,
        ...(nextChecks !== undefined ? {
          next_checks: nextChecks.map((check) => ({
            case_id: check.case_id, summary: check.summary,
            owner_principal_id: check.owner_principal_id, due_at: check.due_at,
          })),
        } : {}),
        ...(brief !== undefined ? {
          brief: brief.map((entry) => ({
            case_id: entry.case_id, question: entry.question,
            last_effect: entry.last_effect, last_effect_at: entry.last_effect_at,
            risk: entry.risk, unknowns: entry.unknowns,
            decision_ids: [...entry.decision_ids],
            recommendation: entry.recommendation,
            source_refs: [...entry.source_refs],
          })),
        } : {}),
        acknowledged: false, acknowledgement: null,
      };
      if (!Value.Check(HandoffView, view)) throw new Error('invalid_handoff_view');
      await db.query(`
        INSERT INTO p10_handoffs(lab_id,handoff_id,principal_id,request_id,receiver_principal_id,
          request,result,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
        actor.labId, handoffId, actor.principalId, input.request_id,
        input.receiver_principal_id, record, JSON.stringify(view), at,
      ]);
      return view;
    });
  }

  async getHandoff(actor: Member, handoffId: string): Promise<HandoffView> {
    if (typeof handoffId !== 'string' || !ID_PATTERN.test(handoffId))
      throw new Rejection(422, 'invalid_handoff_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows: [row] } = await db.query<{ result: HandoffView }>(`
        SELECT result FROM p10_handoffs WHERE lab_id=$1 AND handoff_id=$2`,
        [actor.labId, handoffId]);
      if (!row) throw new Rejection(404, 'handoff_not_found');
      if (!Value.Check(HandoffView, row.result)) throw new Error('invalid_handoff_view');
      const { rows: [ack] } = await db.query<{
        principal_id: string; acknowledged_at: Date;
      }>(`
        SELECT principal_id, acknowledged_at FROM p10_handoff_acks
        WHERE lab_id=$1 AND handoff_id=$2`, [actor.labId, handoffId]);
      return this.buildHandoffView(row.result, ack ?? null);
    });
  }

  async listHandoffs(actor: Member): Promise<HandoffsRead> {
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows } = await db.query<{
        handoff_id: string; result: HandoffView; acknowledged_by: string | null;
        acknowledged_at: Date | null;
      }>(`
        SELECT h.handoff_id, h.result, a.principal_id AS acknowledged_by, a.acknowledged_at
        FROM p10_handoffs h
        LEFT JOIN p10_handoff_acks a ON a.lab_id=h.lab_id AND a.handoff_id=h.handoff_id
        WHERE h.lab_id=$1 ORDER BY h.recorded_at DESC, h.handoff_id LIMIT 100`, [actor.labId]);
      const handoffs = rows.map((row) => {
        if (!Value.Check(HandoffView, row.result)) throw new Error('invalid_handoff_view');
        return this.buildHandoffView(row.result,
          row.acknowledged_by && row.acknowledged_at
            ? { principal_id: row.acknowledged_by, acknowledged_at: row.acknowledged_at }
            : null);
      });
      const view: HandoffsRead = { v: '1.0', lab_id: actor.labId, handoffs };
      if (!Value.Check(HandoffsRead, view)) throw new Error('invalid_handoffs_read');
      return view;
    });
  }

  // Read-side case linkage for handoffs whose recorded next_checks explicitly
  // name this exact case. Uses the same member read role as listHandoffs and
  // returns only the matched case's check with citation metadata; snapshot
  // membership, notes and other cases' checks never create a link.
  async handoffNextChecksForCase(
    actor: Member, caseId: string,
  ): Promise<CaseHandoffNextChecksRead> {
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId))
      throw new Rejection(422, 'invalid_case_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const current = await this.caseFor(db, actor.labId, caseId);
      if (!current) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<{
        handoff_id: string; result: HandoffView; acknowledged_by: string | null;
        acknowledged_at: Date | null;
      }>(`
        SELECT h.handoff_id, h.result, a.principal_id AS acknowledged_by, a.acknowledged_at
        FROM p10_handoffs h
        LEFT JOIN p10_handoff_acks a ON a.lab_id=h.lab_id AND a.handoff_id=h.handoff_id
        WHERE h.lab_id=$1 AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(h.result->'next_checks') = 'array'
                 THEN h.result->'next_checks' ELSE '[]'::jsonb END
          ) AS check_item
          WHERE check_item->>'case_id' = $2
        )
        ORDER BY h.recorded_at DESC, h.handoff_id LIMIT 100`, [actor.labId, caseId]);
      const handoff_next_checks: CaseHandoffNextCheck[] = [];
      for (const row of rows) {
        if (!Value.Check(HandoffView, row.result)) throw new Error('invalid_handoff_view');
        const handoff = this.buildHandoffView(row.result,
          row.acknowledged_by && row.acknowledged_at
            ? { principal_id: row.acknowledged_by, acknowledged_at: row.acknowledged_at }
            : null);
        const nextCheck = (handoff.next_checks ?? []).find((item) => item.case_id === caseId);
        if (!nextCheck) continue;
        const link: CaseHandoffNextCheck = {
          handoff_id: handoff.handoff_id,
          created_by: handoff.created_by,
          receiver_principal_id: handoff.receiver_principal_id,
          created_at: handoff.created_at,
          acknowledged: handoff.acknowledged,
          acknowledgement: handoff.acknowledgement,
          next_check: nextCheck,
        };
        if (!Value.Check(CaseHandoffNextCheck, link)) throw new Error('invalid_case_handoff_next_check');
        handoff_next_checks.push(link);
      }
      const view: CaseHandoffNextChecksRead = {
        v: '1.0', lab_id: actor.labId, case_id: caseId, handoff_next_checks,
      };
      if (!Value.Check(CaseHandoffNextChecksRead, view))
        throw new Error('invalid_case_handoff_next_checks_read');
      return view;
    });
  }

  async acknowledgeHandoff(actor: Member, handoffId: string, input: unknown): Promise<HandoffView> {
    if (typeof handoffId !== 'string' || !ID_PATTERN.test(handoffId) ||
        !Value.Check(HandoffAckInput, input)) {
      throw new Rejection(422, 'invalid_handoff_ack');
    }
    const record = JSON.stringify(input);
    return this.tx(async (db) => {
      await this.role(db, actor, true);
      await this.lockLab(db, actor.labId);
      const { rows: [row] } = await db.query<{
        result: HandoffView; receiver_principal_id: string;
      }>(`
        SELECT result, receiver_principal_id FROM p10_handoffs
        WHERE lab_id=$1 AND handoff_id=$2 FOR UPDATE`, [actor.labId, handoffId]);
      if (!row) throw new Rejection(404, 'handoff_not_found');
      if (!Value.Check(HandoffView, row.result)) throw new Error('invalid_handoff_view');
      if (row.receiver_principal_id !== actor.principalId)
        throw new Rejection(403, 'receiver_required');
      const { rows: [ack] } = await db.query<{
        principal_id: string; request_id: string; matches: boolean; acknowledged_at: Date;
      }>(`
        SELECT principal_id, request_id, acknowledged_at, request = $3::jsonb AS matches
        FROM p10_handoff_acks
        WHERE lab_id=$1 AND handoff_id=$2`, [actor.labId, handoffId, record]);
      if (ack) {
        if (ack.request_id === input.request_id && ack.matches &&
            ack.principal_id === actor.principalId) {
          return this.buildHandoffView(row.result, ack);
        }
        throw new Rejection(409, 'already_acknowledged');
      }
      const at = this.now();
      await db.query(`
        INSERT INTO p10_handoff_acks(lab_id,handoff_id,principal_id,request_id,request,acknowledged_at)
        VALUES ($1,$2,$3,$4,$5,$6)`, [
        actor.labId, handoffId, actor.principalId, input.request_id, record, at,
      ]);
      return this.buildHandoffView(row.result, {
        principal_id: actor.principalId, acknowledged_at: new Date(at),
      });
    });
  }
}
