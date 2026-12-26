import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import type { InvoiceObservation } from '../contracts/p03.js';
import {
  ActionDecisionInput,
  ActionRequestInput,
  ActionView,
  ApprovalEvidence,
  AuthorityChangeInput,
  EditedRecheck,
  PauseChangeInput,
  PauseRecord,
  PauseStateView,
  RecheckInput,
  RecoveryInput,
  StandingGrant,
  type ActionDecisionRecord,
  type ActionRequestRecord,
  type ActionStatus,
  type ActionView as View,
  type ActionsRead,
  type AuthorityView,
  type BillEligibilityResult,
  type BillReadResult,
  type BusinessStatusResult,
  type GrantStatus,
  type ImpactRecord,
  type InterruptionRecord,
  type PeerState,
  type ProtectionItem,
  type ProtectionRecord,
  type RecheckConflict,
  type RecheckRecord,
  type RecoveryRecord,
  type RefusalRecord,
  type ReleaseCheck,
  type StandingGrant as Grant,
  type TargetOutcome,
  type TargetResult,
  type TargetRevision,
} from '../contracts/p08.js';
import type { P03Config, WorkflowConfig } from '../contracts/p03.js';
import {
  EditedRecheckReceipt as EditedRecheckReceiptContract,
  HoldReceipt as HoldReceiptContract, RecheckReceipt as RecheckReceiptContract,
  type EditedRecheckReceipt, type HoldReceipt, type RecheckReceipt,
} from '../contracts/connector-work.js';
import { isUtc } from '../contracts/v1.js';
import type { CaseSnapshot } from '../contracts/v1.js';
import { Rejection, StaleDecision, type Member } from '../core/store.js';
import { configStaff, parseConfig } from '../p03/config.js';
import type { P03CredentialSource } from '../p03/coordinator.js';
import { AdapterFailure } from '../p03/errors.js';
import { FrappeClient } from '../p03/frappe.js';
import {
  eligibleHold, heldInvoice, payableKeep, releasedInvoice, releaseMatches, sameInvoiceContent,
} from '../p03/hold.js';
import type { ApprovalSource } from './approval.js';

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const TARGET_REF_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/;
const CODE_PATTERN = /^[a-z][a-z0-9_]*$/;
const REQUIRED_EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
] as const;

export type GrantEffectiveState =
  | 'eligible'
  | 'paused'
  | 'revoked'
  | 'not_yet_valid'
  | 'expired'
  | 'scope_restricted'
  | 'invalid';

export type EffectiveGrant = Grant & {
  effective_state: GrantEffectiveState;
  effective_until: string | null;
};

export type EffectiveAuthorityView = {
  v: '1.0';
  lab_id: string;
  checked_at: string;
  grants: EffectiveGrant[];
  pauses: PauseStateView;
};

// Server-clock eligibility for one standing grant, in the same order
// dispatchGrant and checkGrantDispatch refuse an action: active pause before
// grant authority, then revocation, unreadable clock, valid_from, valid_until
// and the grant-wide scope rule (bill.hold, one target, at least one allowed
// target; a P10 restriction may remove the last allowed target). A paused
// grant reports paused even when its window has ended because dispatch checks
// the pause first. effective_until is valid_until only while eligible.
export function effectiveGrantState(input: {
  status: GrantStatus;
  grant: Grant;
  at: string;
  globalPaused: boolean;
}): { effective_state: GrantEffectiveState; effective_until: string | null } {
  if (input.globalPaused) return { effective_state: 'paused', effective_until: null };
  const { grant } = input;
  if (input.status === 'revoked' || grant.status === 'revoked') {
    return { effective_state: 'revoked', effective_until: null };
  }
  const atMs = Date.parse(input.at);
  const fromMs = Date.parse(grant.valid_from);
  const untilMs = Date.parse(grant.valid_until);
  if (!Number.isFinite(atMs) || !Number.isFinite(fromMs) || !Number.isFinite(untilMs)) {
    return { effective_state: 'invalid', effective_until: null };
  }
  if (atMs < fromMs) return { effective_state: 'not_yet_valid', effective_until: null };
  if (atMs >= untilMs) return { effective_state: 'expired', effective_until: null };
  if (grant.action !== 'bill.hold' || grant.limit.max_targets !== 1 ||
      grant.allowed_targets.length === 0) {
    return { effective_state: 'scope_restricted', effective_until: null };
  }
  return { effective_state: 'eligible', effective_until: grant.valid_until };
}

type GrantRow = {
  grant_id: string; revision: number; status: GrantStatus; grant_body: Grant;
};

type ActionRow = {
  lab_id: string;
  action_id: string;
  case_id: string;
  request_id: string;
  capability: string;
  target_ref: string;
  expected_target_revision: string;
  status: ActionStatus;
  revision: number;
  view: View;
  write_intent: ActionWriteIntent | null;
  candidate_grant_id: string | null;
  candidate_grant_revision: number | null;
};

type ActionWriteIntent = {
  kind: 'hold' | 'release';
  grant_id?: string | null;
  grant_revision?: number | null;
  operator_request_id?: string | null;
  hold_action_id?: string | null;
  targets: Array<{
    target_ref: string;
    invoice_name: string;
    before: InvoiceObservation;
    approval_ref: string | null;
    approval_revision?: string | null;
  }>;
  peer_ref: string;
  peer_before: InvoiceObservation;
  created_at: string;
};

// Work queued from the hosted service for the Copperline lab connector. The
// connector claims one item, rechecks authority at begin and submits the
// original native outcome by its stable attempt ID.
export type ConnectorWorkInput =
  | {
    kind: 'invoice.hold'; work_id: string; attempt_id: string; lab_id: string;
    action_id: string; case_id: string; org_id: string;
    target_ref: string; invoice_name: string; expected_revision: string;
    peer_ref: string; peer_name: string;
    approval_ref: string; approval_revision: string; request_id: string;
  }
  | {
    kind: 'invoice.recheck'; work_id: string; attempt_id: string; lab_id: string;
    action_id: string; org_id: string;
    invoice_name: string; peer_ref: string; peer_name: string; expected_state: 'held';
  }
  | {
    kind: 'invoice.edited_recheck'; work_id: string; attempt_id: string; lab_id: string;
    action_id: string; org_id: string;
    invoice_name: string;
  }
  | {
    kind: 'ticket.reply'; work_id: string; attempt_id: string; lab_id: string;
    action_id: string; case_id: string; org_id: string; ticket_id: number; body: string;
  };

export type ConnectorDelivery = {
  enqueue(db: PoolClient, work: ConnectorWorkInput): Promise<void>;
};

export type AgentActor = { labId: string; agentId: string };

type RequesterIdentity = {
  labId: string;
  principalId: string;
  kind: 'member' | 'agent';
};

type RecheckExtra = Partial<Omit<RecheckRecord, 'next_at' | 'last_result' | 'gap'>>;

// The bounded single-run recheck worker schedules the next check after a clean readback.
const RECHECK_INTERVAL_MS = 30 * 60_000;

export type RecheckWorkerTrigger = 'due' | 'grant_expired' | 'due_and_grant_expired';

export type RecheckWorkerRun = {
  run_id: string;
  action_id: string;
  case_id: string;
  trigger: RecheckWorkerTrigger;
  notification_id: string | null;
  view: View;
};

export type RecheckWorkerOptions = { limit?: number };

export type RecheckWorkerResult = {
  v: '1.0';
  lab_id: string;
  checked_at: string;
  due: number;
  processed: number;
  runs: RecheckWorkerRun[];
};

function isConfirmedTarget(item: TargetResult): boolean {
  return item.after !== null &&
    (item.outcome === 'held' || item.outcome === 'held_from_readback' ||
      item.outcome === 'released' || item.outcome === 'released_from_readback');
}

function recheckRecord(
  nextAt: string, lastResult: RecheckRecord['last_result'], gap: string, extra: RecheckExtra = {},
): RecheckRecord {
  const record: RecheckRecord = {
    next_at: nextAt,
    last_result: lastResult,
    gap: gap.slice(0, 400),
    last_checked_at: extra.last_checked_at ?? null,
    last_confirmed_at: extra.last_confirmed_at ?? null,
    unknown_since: extra.unknown_since ?? null,
    unknown_until: extra.unknown_until ?? null,
    conflict: extra.conflict ?? null,
  };
  if (extra.edited_recheck !== undefined) record.edited_recheck = extra.edited_recheck;
  return record;
}

type CaseRow = {
  case_id: string;
  revision: number;
  owner: string;
  status: 'open' | 'resolved';
  org_id: string;
  source: string;
  native_invoice_id: string;
  evidence_ref: string;
};

type TargetCheckArgs = {
  invoice: InvoiceObservation;
  expectedRevision: string;
  approval: ApprovalEvidence;
  orgId: string;
  grant?: Grant;
  invoiceClass?: string;
};

type TargetCheckFailure = { code: string; detail: string | null };

type ApprovalRead = { approval: ApprovalEvidence } | { error: string };

export function parseTargetRef(ref: string): { org: string; name: string } | null {
  const match = TARGET_REF_PATTERN.exec(ref);
  if (!match) return null;
  return { org: match[1], name: match[2] };
}

export type EditedRecheckRead =
  | { ok: true; obs: InvoiceObservation }
  | { ok: false; code: string };

// Pure evaluator for a targeted read-only recheck of an unresolved edited-hold
// conflict. It compares a fresh native read of the exact conflict invoice with
// the stored original conflict. Missing, mismatched, stale, paid or still-held
// reads always block. A not_held result means only that this exact invoice no
// longer matches the held state in this lab, organization and site; it does not
// infer who lifted the hold, and a replacement hold still needs the normal
// evidence and authority checks.
export function evaluateEditedRecheck(input: {
  labId: string;
  orgId: string;
  invoiceName: string;
  workflow: WorkflowConfig;
  conflict: RecheckConflict;
  checkedAt: string;
  read: EditedRecheckRead;
}): EditedRecheck {
  const { labId, orgId, invoiceName, workflow, conflict, checkedAt, read } = input;
  const base = { checked_at: checkedAt, lab_id: labId, org_id: orgId, invoice_name: invoiceName };
  const result = (
    outcome: EditedRecheck['outcome'],
    observedAt: string | null,
    readback: InvoiceObservation | null,
    detail: string,
  ): EditedRecheck => ({
    ...base, outcome, observed_at: observedAt, readback, detail: detail.slice(0, 300),
  });
  if (!read.ok) {
    return result('missing', null, null,
      `Fresh native read of ${invoiceName} was unavailable (${read.code}); the hold release is not confirmed.`);
  }
  const obs = read.obs;
  const observedAt = obs.observed_at;
  if (obs.name !== invoiceName || obs.site_id !== workflow.site_id) {
    return result('mismatched', observedAt, obs,
      `Fresh native read returned ${obs.name} at ${obs.site_id}, not ${invoiceName} at ${workflow.site_id}; the hold release is not confirmed.`);
  }
  const obsObservedMs = Date.parse(obs.observed_at);
  const conflictObservedMs = Date.parse(conflict.observed_at);
  const obsModifiedMs = Date.parse(obs.modified_at);
  const conflictAppearedMs = Date.parse(conflict.appeared_at);
  const checkedMs = Date.parse(checkedAt);
  const timesValid = [obsObservedMs, conflictObservedMs, obsModifiedMs, conflictAppearedMs, checkedMs]
    .every(Number.isFinite);
  if (!timesValid || obsObservedMs <= conflictObservedMs ||
      obsModifiedMs < conflictAppearedMs || checkedMs <= conflictObservedMs) {
    return result('stale', observedAt, obs,
      `Fresh native read of ${invoiceName} is not newer than the stored conflict (observed ${obs.observed_at}, revised ${obs.modified_at}); the hold release is not confirmed.`);
  }
  if (obs.is_paid || obs.status.toLowerCase() === 'paid') {
    return result('paid', observedAt, obs,
      `Fresh native read shows ${invoiceName} is paid; a replacement hold is not allowed.`);
  }
  if (heldInvoice(workflow.site_id, workflow, obs) ||
      obs.on_hold === true || obs.workflow_state === workflow.held_state) {
    return result('still_held', observedAt, obs,
      `Fresh native read shows ${invoiceName} is still held (${obs.workflow_state}, on hold ${obs.on_hold}); a replacement hold is not allowed.`);
  }
  if (!eligibleHold(workflow.site_id, workflow, obs)) {
    return result('mismatched', observedAt, obs,
      `Fresh native read of ${invoiceName} is not an open payable invoice in the eligible workflow state (${obs.workflow_state}, document status ${obs.docstatus}, status ${obs.status}, outstanding ${obs.outstanding_amount}); a replacement hold is not allowed.`);
  }
  return result('not_held', observedAt, obs,
    `Fresh native read at ${obs.observed_at} found ${invoiceName} no longer held (${obs.workflow_state}); replacement still requires normal approval evidence and authority checks. No actor is inferred.`);
}

// True only when every dimension of `next` is equal to or narrower than `prior`, and at
// least one dimension is strictly narrower. Widening or any lateral change returns false
// and therefore requires the owner.
export function isStrictNarrowing(prior: Grant, next: Grant): boolean {
  if (prior.status !== 'active' || next.status !== 'active') return false;
  const sameFixed =
    next.action === prior.action && next.org_id === prior.org_id &&
    next.invoice_class === prior.invoice_class &&
    next.evidence_condition === prior.evidence_condition &&
    next.allowed_impact === prior.allowed_impact && next.reversal === prior.reversal &&
    next.expiry_behavior === prior.expiry_behavior &&
    next.limit.currency === prior.limit.currency &&
    next.limit.max_targets === prior.limit.max_targets;
  if (!sameFixed) return false;
  if (next.limit.max_amount > prior.limit.max_amount) return false;
  if (!next.allowed_targets.every((ref) => prior.allowed_targets.includes(ref))) return false;
  if (!prior.exclusions.every((code) => next.exclusions.includes(code))) return false;
  const nextFrom = Date.parse(next.valid_from);
  const nextUntil = Date.parse(next.valid_until);
  const priorFrom = Date.parse(prior.valid_from);
  const priorUntil = Date.parse(prior.valid_until);
  if (![nextFrom, nextUntil, priorFrom, priorUntil].every(Number.isFinite)) return false;
  if (nextFrom < priorFrom || nextUntil > priorUntil || nextFrom >= nextUntil) return false;
  return (
    next.limit.max_amount < prior.limit.max_amount ||
    next.allowed_targets.length < prior.allowed_targets.length ||
    next.exclusions.length > prior.exclusions.length ||
    nextFrom > priorFrom || nextUntil < priorUntil
  );
}

function snapshotOf(row: CaseRow): CaseSnapshot {
  return {
    case_id: row.case_id,
    revision: row.revision,
    owner: row.owner,
    status: row.status,
    scope: {
      org_id: row.org_id,
      source: row.source,
      native_invoice_id: row.native_invoice_id,
    },
    evidence_refs: [row.evidence_ref],
    outstanding_action_ids: [],
  };
}

type ApprovalPointer = { ref: string; revision: string };

function targetResult(
  targetRef: string,
  invoiceName: string,
  expectedRevision: string,
  outcome: TargetOutcome,
  before: InvoiceObservation | null,
  after: InvoiceObservation | null,
  detail: string | null,
  workflowAction: string | null = null,
  completedAt: string | null = null,
  approval: ApprovalPointer | null = null,
): TargetResult {
  return {
    target_ref: targetRef, invoice_name: invoiceName, expected_revision: expectedRevision,
    outcome, workflow_action: workflowAction,
    approval_ref: approval?.ref ?? null,
    approval_invoice_revision: approval?.revision ?? null,
    before, after, completed_at: completedAt, detail,
  };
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
      throw new AggregateError([error, rollbackError], 'P08 transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

export class BoundedActions {
  private readonly config: P03Config;
  private readonly finance: ReturnType<typeof configStaff>;
  private readonly frappe: FrappeClient;

  constructor(private readonly options: {
    pool: Pool;
    config: unknown;
    credentials: P03CredentialSource;
    approvals: ApprovalSource;
    now?: () => string;
    // Test seam only: called after the request receipt commits and before the dispatch gate reads authority again.
    beforeDispatch?: (action: View) => void | Promise<void>;
    // Test seams only: called after the dispatching write intent commits and just after the native call returns.
    afterWriteIntent?: (action: View) => void | Promise<void>;
    afterNativeCall?: (action: View) => void | Promise<void>;
    // Hosted lab connector delivery: approved holds queue typed work instead of
    // calling the native ERP from this process. Final outcomes arrive through
    // completeRemoteEffect and completeRemoteRecheck after native readback.
    connector?: ConnectorDelivery;
  }) {
    this.config = parseConfig(options.config);
    this.finance = configStaff(this.config, 'finance');
    this.frappe = new FrappeClient(this.config.erp_site.base_url);
  }

  private get pool(): Pool { return this.options.pool; }
  private get workflow(): WorkflowConfig { return this.config.workflow; }
  private get siteId(): string { return this.config.erp_site.site_id; }

  private now(): string {
    return this.options.now ? this.options.now() : new Date().toISOString();
  }

  private async tx<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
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

  private async activePause(
    db: PoolClient, labId: string, caseId: string,
  ): Promise<PauseRecord | null> {
    const { rows: [row] } = await db.query<{ state: unknown }>(`
      SELECT state FROM p08_pauses
      WHERE lab_id=$1 AND active=true AND
        ((scope='case' AND case_id=$2::uuid) OR scope='global')
      ORDER BY CASE WHEN scope='case' THEN 0 ELSE 1 END LIMIT 1`, [labId, caseId]);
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

  private pauseReason(pause: PauseRecord): 'case_paused' | 'global_paused' {
    return pause.scope === 'global' ? 'global_paused' : 'case_paused';
  }

  private interruptionFor(
    pause: PauseRecord, phase: InterruptionRecord['phase'], observedAt: string,
    inFlight: boolean, reconciled: boolean, outcome: InterruptionRecord['outcome'], detail: string,
  ): InterruptionRecord {
    return {
      kind: pause.scope === 'global' ? 'global_paused' : 'case_paused',
      phase, observed_at: observedAt, in_flight: inFlight,
      reconciled_from_readback: reconciled, outcome, detail,
    };
  }

  private async grantRow(
    db: PoolClient, labId: string, grantId: string, lock = false,
  ): Promise<GrantRow | undefined> {
    const { rows: [row] } = await db.query<GrantRow>(`
      SELECT grant_id,revision,status,grant_body FROM p08_authority_grants
      WHERE lab_id=$1 AND grant_id=$2${lock ? ' FOR UPDATE' : ''}`, [labId, grantId]);
    return row;
  }

  private async actionRow(
    db: PoolClient, labId: string, actionId: string, lock = false,
  ): Promise<ActionRow | undefined> {
    const { rows: [row] } = await db.query<ActionRow>(`
      SELECT lab_id,action_id,case_id::text AS case_id,request_id,capability,target_ref,
             expected_target_revision,status,revision,view,write_intent,
             candidate_grant_id,candidate_grant_revision
      FROM p08_actions WHERE lab_id=$1 AND action_id=$2${lock ? ' FOR UPDATE' : ''}`,
    [labId, actionId]);
    return row;
  }

  private nextView(row: ActionRow, patch: Partial<View>): View {
    const view: View = {
      ...row.view, ...patch, revision: row.revision + 1, updated_at: this.now(),
    };
    if (!Value.Check(ActionView, view)) throw new Error('invalid_action_view');
    return view;
  }

  private async saveLocked(
    db: PoolClient, row: ActionRow, view: View,
    writeIntent: ActionWriteIntent | null | undefined = undefined,
  ): Promise<View> {
    if (!Value.Check(ActionView, view)) throw new Error('invalid_action_view');
    const intent = writeIntent === undefined
      ? (row.write_intent ? JSON.stringify(row.write_intent) : null)
      : (writeIntent ? JSON.stringify(writeIntent) : null);
    const updated = await db.query(`
      UPDATE p08_actions SET status=$1, revision=$2, view=$3::jsonb,
             write_intent=$4::jsonb, updated_at=$5
      WHERE lab_id=$6 AND action_id=$7 AND revision=$8`, [
      view.status, view.revision, JSON.stringify(view), intent,
      view.updated_at, row.lab_id, row.action_id, row.revision,
    ]);
    if (!updated.rowCount) throw new Rejection(409, 'action_revision_conflict');
    return view;
  }

  private assertGrant(grant: unknown): Grant {
    if (!Value.Check(StandingGrant, grant)) throw new Error('invalid_standing_grant');
    const checked = grant as Grant;
    if (!isUtc(checked.valid_from) || !isUtc(checked.valid_until) ||
        Date.parse(checked.valid_from) >= Date.parse(checked.valid_until) ||
        !REQUIRED_EXCLUSIONS.every((code) => checked.exclusions.includes(code)) ||
        checked.allowed_targets.some((ref) => {
          const parsed = parseTargetRef(ref);
          return !parsed || parsed.org !== checked.org_id || parsed.name === 'batch';
        })) {
      throw new Rejection(422, 'invalid_authority_change');
    }
    return checked;
  }

  async authority(actor: Member): Promise<AuthorityView> {
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows } = await db.query<GrantRow>(`
        SELECT grant_id,revision,status,grant_body FROM p08_authority_grants
        WHERE lab_id=$1 ORDER BY grant_id`, [actor.labId]);
      const grants = rows.map((row) => this.assertGrant(row.grant_body));
      return { v: '1.0', lab_id: actor.labId, grants };
    });
  }

  // Read-only authority readback with server-clock eligibility. Grants, order
  // and legacy fields match authority(); effective_state follows the same
  // precedence dispatch applies before any action can execute (active global
  // pause, revocation, invalid clock, clock window, grant-wide scope) and
  // active pauses show the global/case records dispatch checks first.
  // effective_until is the server-clock end of the current window only while
  // the grant is eligible, null otherwise. Eligibility never means execution:
  // approval, target revision, predicate, credential and readback checks still
  // happen at dispatch. No grant, approval or action is created or changed.
  async effectiveAuthority(actor: Member): Promise<EffectiveAuthorityView> {
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows } = await db.query<GrantRow>(`
        SELECT grant_id,revision,status,grant_body FROM p08_authority_grants
        WHERE lab_id=$1 ORDER BY grant_id`, [actor.labId]);
      const pauses = await this.pauseStateView(db, actor.labId);
      const at = this.now();
      const grants = rows.map((row) => {
        const grant = this.assertGrant(row.grant_body);
        return {
          ...grant,
          ...effectiveGrantState({
            status: row.status, grant, at, globalPaused: pauses.global !== null,
          }),
        };
      });
      return { v: '1.0', lab_id: actor.labId, checked_at: at, grants, pauses };
    });
  }

  async changeAuthority(actor: Member, input: unknown): Promise<Grant> {
    if (!Value.Check(AuthorityChangeInput, input)) throw new Rejection(422, 'invalid_authority_change');
    const change = input;
    if (change.kind === 'enable_grant' || change.kind === 'revise_grant') {
      if (!isUtc(change.valid_from) || !isUtc(change.valid_until) ||
          Date.parse(change.valid_from) >= Date.parse(change.valid_until) ||
          !REQUIRED_EXCLUSIONS.every((code) => change.exclusions.includes(code))) {
        throw new Rejection(422, 'invalid_authority_change');
      }
      if (change.allowed_targets.some((ref) => {
        const parsed = parseTargetRef(ref);
        return !parsed || parsed.org !== change.org_id || parsed.name === 'batch';
      })) {
        throw new Rejection(422, 'invalid_authority_change');
      }
    }
    return this.tx(async (db) => {
      const membershipRole = await this.role(db, actor, true);
      if (change.kind === 'enable_grant' && membershipRole !== 'owner')
        throw new Rejection(403, 'owner_required');
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      await db.query("SELECT set_config('app.actor', $1, true)", [actor.principalId]);
      const record = JSON.stringify(change);
      const { rows: [prior] } = await db.query<{ matches: boolean; result: Grant }>(`
        SELECT request = $4::jsonb AS matches, result FROM p08_authority_changes
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, change.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return this.assertGrant(prior.result);
      }
      const existing = await this.grantRow(db, actor.labId, change.grant_id, true);
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      let grant: Grant;
      if (change.kind === 'revise_grant') {
        if (!existing) throw new Rejection(404, 'grant_not_found');
        if (change.expected_revision !== existing.revision)
          throw new Rejection(409, 'authority_revision_conflict');
        if (existing.status === 'revoked' || existing.grant_body.status === 'revoked')
          throw new Rejection(409, 'grant_not_active');
        const proposed = this.assertGrant({
          ...existing.grant_body,
          revision: existing.revision + 1,
          status: 'active',
          action: change.action,
          org_id: change.org_id,
          invoice_class: change.invoice_class,
          allowed_targets: [...change.allowed_targets],
          exclusions: [...change.exclusions],
          evidence_condition: change.evidence_condition,
          limit: { ...change.limit },
          allowed_impact: change.allowed_impact,
          valid_from: change.valid_from,
          valid_until: change.valid_until,
          reversal: change.reversal,
          expiry_behavior: change.expiry_behavior,
          revoked: null,
          updated_at: at,
        });
        if (membershipRole !== 'owner' && !isStrictNarrowing(existing.grant_body, proposed))
          throw new Rejection(403, 'owner_required');
        grant = proposed;
        await db.query(`
          UPDATE p08_authority_grants SET revision=$3, status=$4, grant_body=$5::jsonb, updated_at=$6
          WHERE lab_id=$1 AND grant_id=$2`, [
          actor.labId, grant.grant_id, grant.revision, grant.status,
          JSON.stringify(grant), grant.updated_at,
        ]);
      } else if (change.kind === 'enable_grant') {
        const expected = existing ? existing.revision : 0;
        if (change.expected_revision !== expected)
          throw new Rejection(409, 'authority_revision_conflict');
        const revision = existing ? existing.revision + 1 : 1;
        grant = this.assertGrant({
          v: '1.0', lab_id: actor.labId, grant_id: change.grant_id, revision,
          status: 'active', action: change.action, org_id: change.org_id,
          invoice_class: change.invoice_class, allowed_targets: [...change.allowed_targets],
          exclusions: [...change.exclusions], evidence_condition: change.evidence_condition,
          limit: { ...change.limit }, allowed_impact: change.allowed_impact,
          valid_from: change.valid_from, valid_until: change.valid_until,
          reversal: change.reversal, expiry_behavior: change.expiry_behavior,
          grant_owner: actor.principalId, revoked: null,
          created_at: existing ? existing.grant_body.created_at : at, updated_at: at,
        });
        await db.query(`
          INSERT INTO p08_authority_grants(lab_id,grant_id,revision,status,grant_body,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$6)
          ON CONFLICT (lab_id,grant_id) DO UPDATE SET
            revision=EXCLUDED.revision, status=EXCLUDED.status, grant_body=EXCLUDED.grant_body,
            updated_at=EXCLUDED.updated_at`, [
          actor.labId, grant.grant_id, grant.revision, grant.status,
          JSON.stringify(grant), grant.updated_at,
        ]);
      } else {
        if (!existing) throw new Rejection(404, 'grant_not_found');
        if (change.expected_revision !== existing.revision)
          throw new Rejection(409, 'authority_revision_conflict');
        if (existing.status === 'revoked' || existing.grant_body.status === 'revoked')
          throw new Rejection(409, 'grant_not_active');
        grant = this.assertGrant({
          ...existing.grant_body,
          revision: existing.revision + 1,
          status: 'revoked',
          revoked: { at, by: actor.principalId, reason: change.reason },
          updated_at: at,
        });
        await db.query(`
          UPDATE p08_authority_grants SET revision=$3, status=$4, grant_body=$5::jsonb, updated_at=$6
          WHERE lab_id=$1 AND grant_id=$2`, [
          actor.labId, grant.grant_id, grant.revision, grant.status,
          JSON.stringify(grant), grant.updated_at,
        ]);
      }
      await db.query(`
        INSERT INTO p08_authority_changes(lab_id,principal_id,request_id,grant_id,request,result,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        actor.labId, actor.principalId, change.request_id, grant.grant_id,
        record, JSON.stringify(grant), grant.updated_at,
      ]);
      return grant;
    });
  }

  async pauseState(actor: Member): Promise<PauseStateView> {
    return this.tx(async (db) => {
      await this.role(db, actor);
      return this.pauseStateView(db, actor.labId);
    });
  }

  async changePause(actor: Member, input: unknown): Promise<PauseStateView> {
    if (!Value.Check(PauseChangeInput, input) ||
        (input.scope === 'global' && input.case_id !== undefined) ||
        (input.scope === 'case' && (!input.case_id || !ID_PATTERN.test(input.case_id)))) {
      throw new Rejection(422, 'invalid_pause_change');
    }
    return this.tx(async (db) => {
      const membershipRole = await this.role(db, actor, true);
      if (input.kind === 'resume' && input.scope === 'global' && membershipRole !== 'owner')
        throw new Rejection(403, 'owner_required');
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<{ matches: boolean; result: unknown }>(`
        SELECT request = $4::jsonb AS matches, result FROM p08_pause_changes
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        if (!Value.Check(PauseStateView, prior.result)) throw new Error('invalid_pause_state');
        return prior.result;
      }
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const caseId = input.scope === 'case' ? input.case_id! : null;
      if (caseId) {
        const { rowCount } = await db.query(
          'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [actor.labId, caseId]);
        if (!rowCount) throw new Rejection(404, 'case_not_found');
      }
      const scopeKey = input.scope === 'global' ? 'global' : `case:${caseId}`;
      if (input.kind === 'pause') {
        const pause: PauseRecord = {
          scope: input.scope, case_id: caseId, paused_at: at,
          paused_by: actor.principalId, reason: input.reason,
        };
        if (!Value.Check(PauseRecord, pause)) throw new Rejection(422, 'invalid_pause_change');
        await db.query(`
          INSERT INTO p08_pauses(lab_id,scope_key,scope,case_id,active,state,updated_at)
          VALUES ($1,$2,$3,$4::uuid,true,$5::jsonb,$6)
          ON CONFLICT (lab_id,scope_key) DO UPDATE SET
            scope=EXCLUDED.scope, case_id=EXCLUDED.case_id, active=true,
            state=EXCLUDED.state, updated_at=EXCLUDED.updated_at`, [
          actor.labId, scopeKey, pause.scope, caseId, JSON.stringify(pause), at,
        ]);
      } else {
        await db.query(`
          UPDATE p08_pauses SET active=false, state=NULL, updated_at=$3
          WHERE lab_id=$1 AND scope_key=$2`, [actor.labId, scopeKey, at]);
      }
      const view = await this.pauseStateView(db, actor.labId);
      await db.query(`
        INSERT INTO p08_pause_changes(lab_id,principal_id,request_id,request,result,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6)`, [
        actor.labId, actor.principalId, input.request_id, record, JSON.stringify(view), at,
      ]);
      return view;
    });
  }

  async listActions(actor: Member): Promise<ActionsRead> {
    return this.tx(async (db) => {
      await this.role(db, actor);
      const { rows } = await db.query<{ view: View }>(`
        SELECT view FROM p08_actions WHERE lab_id=$1
        ORDER BY created_at, action_id LIMIT 100`, [actor.labId]);
      for (const row of rows) {
        if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      }
      return { v: '1.0', lab_id: actor.labId, actions: rows.map((row) => row.view) };
    });
  }

  async getAction(actor: Member, actionId: string): Promise<View> {
    if (typeof actionId !== 'string' || !ID_PATTERN.test(actionId))
      throw new Rejection(422, 'invalid_action_id');
    return this.tx(async (db) => {
      await this.role(db, actor);
      const row = await this.actionRow(db, actor.labId, actionId);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      return row.view;
    });
  }

  // P08 third slice: read-only defender tools. They never write and never mutate the case;
  // they read through the configured Finance identity and the injected approval source.
  private async toolToken(): Promise<{ ok: true; token: string; userId: string } | { ok: false; code: string }> {
    const token = this.options.credentials.erpToken(this.finance.staff);
    if (!token) return { ok: false, code: 'credential_unavailable' };
    const verified = await this.verifyFinance(token);
    if (!verified.ok) return verified;
    return { ok: true, token, userId: verified.userId };
  }

  async readBillTool(targetRef: string): Promise<BillReadResult> {
    const parsed = parseTargetRef(targetRef);
    if (!parsed) throw new Error('invalid_target_ref');
    const auth = await this.toolToken();
    if (!auth.ok) {
      return { kind: 'bill_read', ok: false, target_ref: targetRef, invoice: null, detail: auth.code };
    }
    const draft = await this.readInvoice(auth.token, parsed.name);
    if (!draft.ok) {
      return { kind: 'bill_read', ok: false, target_ref: targetRef, invoice: null, detail: draft.code };
    }
    return { kind: 'bill_read', ok: true, target_ref: targetRef, invoice: draft.obs, detail: null };
  }

  async readEligibilityTool(targetRef: string): Promise<BillEligibilityResult> {
    const parsed = parseTargetRef(targetRef);
    if (!parsed) throw new Error('invalid_target_ref');
    const auth = await this.toolToken();
    if (!auth.ok) {
      return {
        kind: 'bill_eligibility', ok: false, target_ref: targetRef, eligible: false, invoice: null,
        approval_ref: null, approval_revision: null, detail: auth.code,
      };
    }
    const draft = await this.readInvoice(auth.token, parsed.name);
    if (!draft.ok) {
      return {
        kind: 'bill_eligibility', ok: false, target_ref: targetRef, eligible: false, invoice: null,
        approval_ref: null, approval_revision: null, detail: draft.code,
      };
    }
    const approvalDraft = await this.readApproval(parsed.org, parsed.name);
    if ('error' in approvalDraft) {
      return {
        kind: 'bill_eligibility', ok: true, target_ref: targetRef, eligible: false, invoice: draft.obs,
        approval_ref: null, approval_revision: null, detail: approvalDraft.error,
      };
    }
    const approval = approvalDraft.approval;
    const failure = this.targetCheckFailure({
      invoice: draft.obs, expectedRevision: draft.obs.modified_at, approval, orgId: parsed.org,
    });
    return {
      kind: 'bill_eligibility', ok: true, target_ref: targetRef, eligible: failure === null,
      invoice: draft.obs, approval_ref: approval.approval_ref,
      approval_revision: approval.invoice_revision, detail: failure ? failure.code : null,
    };
  }

  async businessStatusTool(
    labId: string, caseId: string, targetRef: string, peerRef: string,
  ): Promise<BusinessStatusResult> {
    const target = parseTargetRef(targetRef);
    const peer = parseTargetRef(peerRef);
    if (!target || !peer) throw new Error('invalid_target_ref');
    const { rows } = await this.pool.query<{ view: View }>(`
      SELECT view FROM p08_actions
      WHERE lab_id=$1 AND case_id=$2::uuid AND capability='bill.hold' AND target_ref=$3
      ORDER BY updated_at DESC, action_id DESC`, [labId, caseId, targetRef]);
    const holdViews = rows.map((row) => {
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      return row.view;
    });
    const confirmedHold = holdViews.find((view) =>
      (view.status === 'executed' || view.status === 'partial') &&
      view.targets.some((item) => item.target_ref === targetRef &&
        (item.outcome === 'held' || item.outcome === 'held_from_readback')) &&
      view.protection?.targets.some((item) => item.target_ref === targetRef && item.held) === true);
    const confirmedTarget = confirmedHold?.targets.find((item) => item.target_ref === targetRef);
    const committedActionId = confirmedHold?.action_id ?? null;
    const committedHoldConfirmed = confirmedHold !== undefined;
    const committedCheckedAt = confirmedHold
      ? (confirmedHold.protection?.checked_at ?? confirmedTarget?.completed_at ?? null)
      : null;
    const auth = await this.toolToken();
    if (!auth.ok) {
      return {
        kind: 'business_status', ok: false, target_ref: targetRef, peer_ref: peerRef,
        peer_state: 'unknown', business_health: 'unknown', peer_readback: null,
        committed_action_id: committedActionId, committed_hold_confirmed: committedHoldConfirmed,
        committed_checked_at: committedCheckedAt, detail: auth.code,
      };
    }
    const peerDraft = await this.readInvoice(auth.token, peer.name);
    if (!peerDraft.ok) {
      return {
        kind: 'business_status', ok: false, target_ref: targetRef, peer_ref: peerRef,
        peer_state: 'unknown', business_health: 'unknown', peer_readback: null,
        committed_action_id: committedActionId, committed_hold_confirmed: committedHoldConfirmed,
        committed_checked_at: committedCheckedAt, detail: peerDraft.code,
      };
    }
    const peerState: PeerState = payableKeep(this.siteId, this.workflow, peerDraft.obs)
      ? 'unpaid_and_payable' : 'unavailable';
    const businessHealth = peerState !== 'unpaid_and_payable'
      ? 'degraded'
      : (committedHoldConfirmed || holdViews.length === 0 ? 'healthy' : 'degraded');
    return {
      kind: 'business_status', ok: true, target_ref: targetRef, peer_ref: peerRef,
      peer_state: peerState, business_health: businessHealth, peer_readback: peerDraft.obs,
      committed_action_id: committedActionId, committed_hold_confirmed: committedHoldConfirmed,
      committed_checked_at: committedCheckedAt, detail: null,
    };
  }

  async requestAction(actor: Member, caseId: string, input: unknown): Promise<View> {
    return this.createRequest({
      labId: actor.labId, principalId: actor.principalId, kind: 'member',
    }, caseId, input, true);
  }

  async requestAgentAction(agent: AgentActor, caseId: string, input: unknown): Promise<View> {
    if (typeof agent.agentId !== 'string' || !ID_PATTERN.test(agent.agentId)) {
      throw new Rejection(422, 'invalid_action_request');
    }
    return this.createRequest({
      labId: agent.labId, principalId: agent.agentId, kind: 'agent',
    }, caseId, input, false);
  }

  private async createRequest(
    requester: RequesterIdentity, caseId: string, input: unknown, requireMember: boolean,
  ): Promise<View> {
    if (typeof caseId !== 'string' || !ID_PATTERN.test(caseId) ||
        !Value.Check(ActionRequestInput, input) || !isUtc(input.recheck_at)) {
      throw new Rejection(422, 'invalid_action_request');
    }
    if (input.capability !== 'bill.hold' && input.capability !== 'bill.batch_hold' &&
        input.capability !== 'bill.release') {
      throw new Rejection(422, 'unsupported_capability');
    }
    const target = parseTargetRef(input.target_ref);
    const peer = parseTargetRef(input.peer_ref);
    if (!target || !peer || peer.org !== target.org || peer.name === 'batch') {
      throw new Rejection(422, 'invalid_action_request');
    }
    if (input.capability !== 'bill.release' && input.hold_action_id !== undefined) {
      throw new Rejection(422, 'invalid_action_request');
    }
    let invoiceNames: string[];
    let targetRevisions: TargetRevision[];
    if (input.capability === 'bill.hold') {
      if (input.target_names !== undefined || input.target_revisions !== undefined ||
          target.name === 'batch') {
        throw new Rejection(422, 'invalid_action_request');
      }
      invoiceNames = [target.name];
      targetRevisions = [{
        invoice_name: target.name, expected_revision: input.expected_target_revision,
      }];
    } else if (input.capability === 'bill.release') {
      if (input.target_names !== undefined || input.target_revisions !== undefined ||
          !input.hold_action_id || !ID_PATTERN.test(input.hold_action_id) ||
          target.name === 'batch' || peer.name === target.name) {
        throw new Rejection(422, 'invalid_action_request');
      }
      invoiceNames = [target.name];
      targetRevisions = [{
        invoice_name: target.name, expected_revision: input.expected_target_revision,
      }];
    } else {
      if (!input.target_names || !input.target_revisions || target.name !== 'batch') {
        throw new Rejection(422, 'invalid_action_request');
      }
      invoiceNames = [...input.target_names];
      if (input.target_revisions.length !== invoiceNames.length) {
        throw new Rejection(422, 'invalid_action_request');
      }
      const byName = new Map<string, string>();
      for (const revision of input.target_revisions) {
        if (byName.has(revision.invoice_name) || !invoiceNames.includes(revision.invoice_name)) {
          throw new Rejection(422, 'invalid_action_request');
        }
        byName.set(revision.invoice_name, revision.expected_revision);
      }
      if (invoiceNames.some((name) => !byName.has(name)) ||
          byName.get(invoiceNames[0]) !== input.expected_target_revision) {
        throw new Rejection(422, 'invalid_action_request');
      }
      targetRevisions = invoiceNames.map((name) => ({
        invoice_name: name, expected_revision: byName.get(name)!,
      }));
    }
    if (invoiceNames.includes(peer.name)) {
      throw new Rejection(422, 'invalid_action_request');
    }

    const created = await this.tx(async (db) => {
      if (requireMember) {
        await this.role(db, { labId: requester.labId, principalId: requester.principalId }, true);
      } else {
        const { rowCount } = await db.query('SELECT 1 FROM labs WHERE id=$1', [requester.labId]);
        if (!rowCount) throw new Rejection(404, 'lab_not_found');
        const { rowCount: memberRow } = await db.query(
          'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2',
          [requester.labId, requester.principalId]);
        if (memberRow) throw new Rejection(403, 'agent_is_member');
      }
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [requester.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<{
        action_id: string; case_id: string; matches: boolean; view: View;
      }>(`
        SELECT r.action_id, r.case_id::text AS case_id, r.request = $4::jsonb AS matches, a.view
        FROM p08_action_requests r
        JOIN p08_actions a ON a.lab_id=r.lab_id AND a.action_id=r.action_id
        WHERE r.lab_id=$1 AND r.principal_id=$2 AND r.request_id=$3`, [
        requester.labId, requester.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.case_id !== caseId)
          throw new Rejection(409, 'request_conflict');
        if (!Value.Check(ActionView, prior.view)) throw new Error('invalid_action_view');
        return { replay: true as const, view: prior.view };
      }
      const { rows: [caseRow] } = await db.query<CaseRow>(`
        SELECT case_id::text AS case_id,revision,owner,status,org_id,source,
               native_invoice_id,evidence_ref::text AS evidence_ref
        FROM cases WHERE lab_id=$1 AND case_id::text=$2`, [requester.labId, caseId]);
      if (!caseRow) throw new Rejection(404, 'case_not_found');
      if (caseRow.revision !== input.expected_case_revision)
        throw new StaleDecision(snapshotOf(caseRow));
      if (caseRow.status !== 'open') throw new Rejection(409, 'case_not_open');
      if (caseRow.org_id !== target!.org || !invoiceNames.includes(caseRow.native_invoice_id)) {
        throw new Rejection(422, 'case_scope_mismatch');
      }

      if (input.capability !== 'bill.release' &&
          await this.hasConflictingHold(db, requester.labId, target!.org, invoiceNames)) {
        throw new Rejection(409, 'hold_already_exists');
      }

      if (input.capability === 'bill.release') {
        const holdRow = await this.actionRow(db, requester.labId, input.hold_action_id!);
        const holdTarget = holdRow?.view.targets.find((item) =>
          item.target_ref === input.target_ref && item.invoice_name === target!.name &&
          (item.outcome === 'held' || item.outcome === 'held_from_readback'));
        if (!holdRow || holdRow.case_id !== caseId ||
            (holdRow.view.request.capability !== 'bill.hold' &&
              holdRow.view.request.capability !== 'bill.batch_hold') ||
            (holdRow.status !== 'executed' && holdRow.status !== 'partial') || !holdTarget) {
          throw new Rejection(409, 'hold_not_placed');
        }
        const { rows: releaseRows } = await db.query<{ view: View }>(`
          SELECT view FROM p08_actions WHERE lab_id=$1 AND capability='bill.release'`,
        [requester.labId]);
        for (const releaseRow of releaseRows) {
          if (!Value.Check(ActionView, releaseRow.view)) throw new Error('invalid_action_view');
          const releaseView = releaseRow.view;
          if (releaseView.status === 'executed' &&
              releaseView.request.hold_action_id === input.hold_action_id &&
              releaseView.targets.some((item) => item.target_ref === input.target_ref &&
                (item.outcome === 'released' || item.outcome === 'released_from_readback'))) {
            throw new Rejection(409, 'already_released');
          }
        }
      }

      const { rows: grantRows } = await db.query<GrantRow>(`
        SELECT grant_id,revision,status,grant_body FROM p08_authority_grants
        WHERE lab_id=$1 ORDER BY updated_at DESC, grant_id DESC`, [requester.labId]);
      const candidate = input.capability === 'bill.hold'
        ? grantRows.find((row) => row.grant_body.action === 'bill.hold' &&
            row.grant_body.org_id === target!.org &&
            row.grant_body.allowed_targets.includes(input.target_ref))
        : undefined;
      const grantRoute = candidate !== undefined;
      const actionId = `act-${randomUUID()}`;
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const storedRequest: ActionRequestRecord = {
        case_id: caseId,
        expected_case_revision: input.expected_case_revision,
        capability: input.capability,
        target_ref: input.target_ref,
        target_names: invoiceNames,
        target_revisions: targetRevisions,
        hold_action_id: input.hold_action_id ?? null,
        peer_ref: input.peer_ref,
        expected_target_revision: input.expected_target_revision,
        purpose: input.purpose,
        expected_effect: input.expected_effect,
        impact: input.impact,
        undo: input.undo,
        no_reply: input.no_reply,
        recheck_at: input.recheck_at,
        evidence_refs: [caseRow.evidence_ref],
      };
      const status: ActionStatus = grantRoute ? 'requested' : 'awaiting_decision';
      const reason = grantRoute
        ? null
        : (requester.kind === 'agent'
          ? 'agent_requires_member_approval'
          : (input.capability === 'bill.batch_hold'
            ? 'wider_scope_requires_operator'
            : (input.capability === 'bill.release' ? 'release_requires_operator' : 'outside_standing_grant')));
      const decision: ActionDecisionRecord = grantRoute
        ? { state: 'not_required', request_id: null, principal_id: null, reason: null, recorded_at: null }
        : { state: 'awaiting_operator', request_id: null, principal_id: null, reason: null, recorded_at: null };
      const recheck: RecheckRecord = grantRoute
        ? recheckRecord(input.recheck_at, 'not_executed', 'Dispatch authorization check pending.')
        : recheckRecord(
          input.recheck_at, 'not_executed',
          requester.kind === 'agent'
            ? 'Agent request outside a standing grant awaits a member decision; silence never grants permission and no action was sent.'
            : (input.capability === 'bill.batch_hold'
              ? 'Wider scope awaits an operator decision; silence never grants permission and no action was sent.'
              : (input.capability === 'bill.release'
                ? 'Release of a hold placed by this system awaits an operator decision; silence never grants permission and no release was sent.'
                : 'Outside any applicable standing grant, awaiting an operator decision; silence never grants permission.')),
        );
      const view: View = {
        v: '1.0', lab_id: requester.labId, action_id: actionId, case_id: caseId, revision: 1,
        status, reason, request: storedRequest,
        requested: { at, by: requester.principalId, kind: requester.kind },
        authorization: null, targets: [], protection: null, release: null, impact: null,
        refused: null, interruption: null, recovery: null, decision, recheck,
        created_at: at, updated_at: at,
      };
      if (!Value.Check(ActionView, view)) throw new Error('invalid_action_view');
      await db.query(`
        INSERT INTO p08_actions(
          lab_id,action_id,case_id,request_id,capability,target_ref,expected_target_revision,
          status,revision,view,write_intent,candidate_grant_id,candidate_grant_revision,created_at,updated_at)
        VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10::jsonb,NULL,$11,$12,$13,$13)`, [
        requester.labId, actionId, caseId, input.request_id, input.capability, input.target_ref,
        input.expected_target_revision, status, view.revision, JSON.stringify(view),
        candidate?.grant_id ?? null, candidate?.revision ?? null, at,
      ]);
      await db.query(`
        INSERT INTO p08_action_requests(
          lab_id,principal_id,request_id,action_id,case_id,request,requester_kind,recorded_at)
        VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,$8)`, [
        requester.labId, requester.principalId, input.request_id, actionId, caseId,
        record, requester.kind, at,
      ]);
      return { replay: false as const, view, dispatch: grantRoute };
    });
    if (created.replay) {
      if (!Value.Check(ActionView, created.view)) throw new Error('invalid_action_view');
      return created.view;
    }
    if (!created.dispatch) return created.view;
    if (this.options.beforeDispatch) await this.options.beforeDispatch(created.view);
    return this.dispatchGrant(requester.labId, created.view.action_id);
  }

  // One invoice may have only one pending, active or unresolved hold action in a lab and
  // organization, across cases and overlapping batch targets. The caller already holds the
  // lab row lock and has replayed exact retries before this check. Refused and declined
  // actions do not block; a confirmed release, a native recheck proving Finance released
  // the invoice after a hold, or a targeted read-only recheck proving the exact edited-hold
  // conflict invoice is no longer held in this lab, organization and site frees that exact
  // invoice for a fresh replacement request under the normal evidence and authority checks.
  private async hasConflictingHold(
    db: PoolClient, labId: string, org: string, invoiceNames: string[],
  ): Promise<boolean> {
    const { rows } = await db.query<{ status: ActionStatus; view: unknown }>(`
      SELECT status, view FROM p08_actions
      WHERE lab_id=$1 AND capability IN ('bill.hold','bill.batch_hold')
        AND split_part(target_ref, ':ap:', 1) = $2`, [labId, org]);
    const candidates: Array<{ view: View; names: string[] }> = [];
    for (const row of rows) {
      if (row.status === 'refused' || row.status === 'declined') continue;
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      const view = row.view;
      if (view.status === 'refused' || view.status === 'declined') continue;
      if (view.request.capability !== 'bill.hold' && view.request.capability !== 'bill.batch_hold') continue;
      const parsed = parseTargetRef(view.request.target_ref);
      if (!parsed || parsed.org !== org) continue;
      const names = view.request.target_names.filter((name) => invoiceNames.includes(name));
      if (names.length > 0) candidates.push({ view, names });
    }
    if (candidates.length === 0) return false;
    const releases: View[] = [];
    if (candidates.some(({ view }) =>
      view.status === 'executed' || view.status === 'partial' || view.status === 'needs_investigation')) {
      const { rows: releaseRows } = await db.query<{ view: unknown }>(`
        SELECT view FROM p08_actions
        WHERE lab_id=$1 AND capability='bill.release' AND status='executed'
        ORDER BY created_at, action_id`, [labId]);
      for (const row of releaseRows) {
        if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
        if (row.view.status === 'executed') releases.push(row.view);
      }
    }
    return candidates.some(({ view, names }) =>
      names.some((name) => !this.holdReleased(view, name, releases)));
  }

  // A recorded targeted edited-hold recheck frees only the exact conflict
  // invoice, and only while the latest result is a structurally valid not_held
  // observation that still evaluates to not_held for the same lab, organization,
  // invoice and original conflict. Any blocked latest result stays blocking.
  private editedRecheckCleared(view: View, invoiceName: string): boolean {
    if (view.status !== 'needs_investigation' || view.reason !== 'edited') return false;
    const conflict = view.recheck.conflict;
    const edited = view.recheck.edited_recheck;
    if (!conflict || conflict.kind !== 'edited' || conflict.current_readback.name !== invoiceName) {
      return false;
    }
    if (edited === undefined || edited === null || !Value.Check(EditedRecheck, edited)) return false;
    if (edited.outcome !== 'not_held' || edited.readback === null || edited.observed_at === null) {
      return false;
    }
    if (edited.lab_id !== view.lab_id || edited.invoice_name !== invoiceName) return false;
    const parsed = parseTargetRef(view.request.target_ref);
    if (!parsed || parsed.org !== edited.org_id) return false;
    if (!view.request.target_names.includes(invoiceName)) return false;
    const replayed = evaluateEditedRecheck({
      labId: view.lab_id, orgId: parsed.org, invoiceName,
      workflow: this.workflow, conflict, checkedAt: edited.checked_at,
      read: { ok: true, obs: edited.readback },
    });
    return replayed.outcome === 'not_held' &&
      replayed.observed_at === edited.observed_at &&
      replayed.checked_at === edited.checked_at;
  }

  // An unresolved edited-hold conflict is the only state a targeted read-only
  // recheck may act on: needs_investigation, reason edited, conflict kind edited.
  // The conflict invoice is the one named by the stored conflict readback; only
  // a requested target may clear, and peer-edited conflicts stay blocking.
  private editedConflictTarget(view: View): {
    orgId: string;
    invoiceName: string;
    isTarget: boolean;
    conflict: RecheckConflict;
  } | null {
    if (view.status !== 'needs_investigation' || view.reason !== 'edited') return null;
    const conflict = view.recheck.conflict;
    if (!conflict || conflict.kind !== 'edited') return null;
    const parsed = parseTargetRef(view.request.target_ref);
    if (!parsed) return null;
    const invoiceName = conflict.current_readback.name;
    return {
      orgId: parsed.org,
      invoiceName,
      isTarget: view.request.target_names.includes(invoiceName),
      conflict,
    };
  }

  // Targeted edited-hold rechecks keep the original conflict, last_result, gap,
  // check/confirmation times and uncertainty period; only next_at and the
  // targeted edited_recheck result change. Status and reason stay unchanged.
  private targetedRecheckRecord(view: View, edited: EditedRecheck, nextAt: string): RecheckRecord {
    const prior = view.recheck;
    return recheckRecord(nextAt, prior.last_result, prior.gap, {
      last_checked_at: prior.last_checked_at,
      last_confirmed_at: prior.last_confirmed_at,
      unknown_since: prior.unknown_since,
      unknown_until: prior.unknown_until,
      conflict: prior.conflict,
      edited_recheck: edited,
    });
  }

  private async readEditedInvoiceFresh(invoiceName: string): Promise<EditedRecheckRead> {
    const token = this.options.credentials.erpToken(this.finance.staff);
    if (!token) return { ok: false, code: 'credential_unavailable' };
    const verified = await this.verifyFinance(token);
    if (!verified.ok) return { ok: false, code: verified.code };
    const draft = await this.readInvoice(token, invoiceName);
    if (!draft.ok) return { ok: false, code: draft.code };
    return { ok: true, obs: draft.obs };
  }

  private holdReleased(view: View, invoiceName: string, releases: View[]): boolean {
    const conflict = view.recheck.conflict;
    if (view.status === 'needs_investigation' && view.reason === 'released_by_finance' &&
        conflict !== null && conflict.kind === 'released_by_finance' &&
        conflict.current_readback.name === invoiceName) {
      return true;
    }
    if (this.editedRecheckCleared(view, invoiceName)) return true;
    return releases.some((release) => {
      if (release.request.hold_action_id !== view.action_id ||
          release.release?.confirmed !== true) return false;
      const released = parseTargetRef(release.request.target_ref);
      if (!released || released.name !== invoiceName) return false;
      return release.targets.some((item) =>
        item.target_ref === release.request.target_ref && item.invoice_name === invoiceName &&
        (item.outcome === 'released' || item.outcome === 'released_from_readback'));
    });
  }

  private readInvoiceError(error: unknown): string {
    if (error instanceof AdapterFailure) {
      if (error.kind === 'denied') return 'native_denied';
      if (error.kind === 'rejected') return 'native_rejected';
      if (error.kind === 'invalid') return 'invalid_native_response';
      return 'native_unavailable';
    }
    return 'native_unavailable';
  }

  private async readInvoice(
    token: string, name: string,
  ): Promise<{ ok: true; obs: InvoiceObservation } | { ok: false; code: string }> {
    try {
      return {
        ok: true,
        obs: await this.frappe.purchaseInvoice(token, name, {
          site: this.config.erp_site, workflow: this.workflow,
        }),
      };
    } catch (error) {
      return { ok: false, code: this.readInvoiceError(error) };
    }
  }

  private async verifyFinance(
    token: string,
  ): Promise<{ ok: true; userId: string } | { ok: false; code: string }> {
    try {
      const user = await this.frappe.loggedUser(token);
      if (user !== this.finance.erp_account!.erp_user_id)
        return { ok: false, code: 'erp_actor_mismatch' };
      return { ok: true, userId: user };
    } catch (error) {
      return { ok: false, code: this.readInvoiceError(error) };
    }
  }

  private async readApproval(orgId: string, invoiceName: string): Promise<ApprovalRead> {
    let raw: unknown;
    try {
      raw = await this.options.approvals.read({ org_id: orgId, invoice_name: invoiceName });
    } catch {
      return { error: 'approval_source_unavailable' };
    }
    if (raw === null || raw === undefined) return { error: 'approval_evidence_missing' };
    if (!Value.Check(ApprovalEvidence, raw)) return { error: 'approval_evidence_invalid' };
    return { approval: raw };
  }

  private targetCheckFailure(args: TargetCheckArgs): TargetCheckFailure | null {
    const { invoice, expectedRevision, approval, orgId, grant, invoiceClass } = args;
    if (invoice.modified_at !== expectedRevision)
      return { code: 'target_revision_stale', detail: 'expected_target_revision_matches_no_current_invoice' };
    if (!eligibleHold(this.siteId, this.workflow, invoice))
      return { code: 'invoice_ineligible', detail: 'invoice_not_open_payable_eligible_or_already_held' };
    if (grant && invoice.outstanding_amount > grant.limit.max_amount)
      return { code: 'grant_limit_exceeded', detail: 'outstanding_amount_exceeds_grant_limit' };
    if (approval.source_health !== 'healthy') return { code: 'source_unhealthy', detail: null };
    if (approval.protected_label) return { code: 'protected_label', detail: null };
    if (approval.owner_ambiguous) return { code: 'ambiguous_owner', detail: null };
    if (approval.org_id !== orgId || approval.invoice_name !== invoice.name)
      return { code: 'approval_target_mismatch', detail: null };
    if (approval.invoice_revision !== invoice.modified_at)
      return { code: 'approval_revision_mismatch', detail: 'approval_evidence_not_tied_to_current_invoice_revision' };
    if (invoiceClass !== undefined && approval.invoice_class !== invoiceClass)
      return { code: 'approval_class_mismatch', detail: null };
    if (approval.approved_payee === invoice.supplier &&
        approval.approved_bill_no === invoice.bill_no)
      return { code: 'approval_mismatch_missing', detail: 'approval_and_payee_match_invoice' };
    return null;
  }

  private async grantRevisionBody(
    db: PoolClient, labId: string, grantId: string, revision: number,
  ): Promise<Grant | null> {
    const { rows: [row] } = await db.query<{ result: unknown }>(`
      SELECT result FROM p08_authority_changes
      WHERE lab_id=$1 AND grant_id=$2 AND (result->>'revision')::int=$3
      ORDER BY recorded_at DESC LIMIT 1`, [labId, grantId, revision]);
    if (!row) return null;
    return Value.Check(StandingGrant, row.result) ? row.result : null;
  }

  private async checkGrantDispatch(
    db: PoolClient, grantRow: GrantRow | undefined, row: ActionRow, at: string,
  ): Promise<{ ok: true; grant: Grant } | { ok: false; code: string }> {
    if (!grantRow) return { ok: false, code: 'grant_missing' };
    const grant = grantRow.grant_body;
    if (grantRow.status === 'revoked' || grant.status === 'revoked')
      return { ok: false, code: 'grant_revoked' };
    if (grantRow.revision !== row.candidate_grant_revision ||
        grant.revision !== row.candidate_grant_revision) {
      const candidateRevision = row.candidate_grant_revision;
      if (candidateRevision === null || grantRow.revision < candidateRevision ||
          grant.revision !== grantRow.revision) {
        return { ok: false, code: 'grant_stale' };
      }
      // A strict narrowing applies at the next dispatch: evaluate this pending
      // request against the narrowed current grant. Widening, revocation or a
      // lateral change keeps the refusal (the old request never inherits wider
      // authority).
      let previous = await this.grantRevisionBody(
        db, row.lab_id, grantRow.grant_id, candidateRevision);
      if (!previous || previous.status !== 'active') return { ok: false, code: 'grant_stale' };
      for (let revision = candidateRevision + 1; revision <= grantRow.revision; revision += 1) {
        const body = revision === grantRow.revision
          ? grant
          : await this.grantRevisionBody(db, row.lab_id, grantRow.grant_id, revision);
        if (!body || !isStrictNarrowing(previous, body)) {
          return { ok: false, code: 'grant_stale' };
        }
        previous = body;
      }
    }
    const atMs = Date.parse(at);
    const fromMs = Date.parse(grant.valid_from);
    const untilMs = Date.parse(grant.valid_until);
    if (!Number.isFinite(atMs) || !Number.isFinite(fromMs) || !Number.isFinite(untilMs))
      return { ok: false, code: 'grant_invalid' };
    if (atMs < fromMs) return { ok: false, code: 'grant_not_yet_valid' };
    if (atMs >= untilMs) return { ok: false, code: 'grant_expired' };
    if (grant.action !== 'bill.hold' || grant.limit.max_targets !== 1)
      return { ok: false, code: 'grant_scope_mismatch' };
    const request = row.view.request;
    const parsed = parseTargetRef(request.target_ref);
    if (request.capability !== 'bill.hold' || request.target_names.length !== 1 ||
        !parsed || parsed.org !== grant.org_id || !grant.allowed_targets.includes(request.target_ref))
      return { ok: false, code: 'grant_scope_mismatch' };
    return { ok: true, grant };
  }

  private buildRefusal(
    row: ActionRow, code: string, detail: string | null = null, targets: TargetResult[] = [],
    interruption: InterruptionRecord | null = null,
  ): View {
    const at = this.now();
    const anyHeld = targets.some((target) => target.outcome === 'held' || target.outcome === 'held_from_readback');
    const anyReleased = targets.some((target) => target.outcome === 'released' || target.outcome === 'released_from_readback');
    const gap = `Dispatch refused (${code}); no further native change was sent.`;
    const reason = CODE_PATTERN.test(code) ? code : 'dispatch_refused';
    const prior = row.view.recheck;
    return this.nextView(row, {
      status: anyHeld ? 'partial' : 'refused',
      reason,
      targets,
      protection: null,
      release: null,
      impact: null,
      refused: { at, code: reason, detail },
      interruption,
      recovery: null,
      recheck: recheckRecord(row.view.request.recheck_at, anyHeld ? 'held' : (anyReleased ? 'released' : 'not_executed'), gap, {
        last_checked_at: at,
        last_confirmed_at: prior.last_confirmed_at,
        unknown_since: prior.unknown_since,
        unknown_until: prior.unknown_since && prior.unknown_until === null ? at : prior.unknown_until,
        conflict: prior.conflict,
      }),
    });
  }

  private async refuseAction(
    labId: string, actionId: string, code: string, detail: string | null = null,
    targets: TargetResult[] = [],
  ): Promise<View> {
    return this.tx(async (db) => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.status !== 'requested' && row.status !== 'dispatching') return row.view;
      const view = this.buildRefusal(row, code, detail, targets);
      return this.saveLocked(db, row, view, row.status === 'requested' ? null : undefined);
    });
  }

  private async markWorkerLost(labId: string, actionId: string): Promise<void> {
    await this.tx(async (db) => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row || row.status !== 'dispatching') return;
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const prior = row.view.recheck;
      const view = this.nextView(row, {
        status: 'unknown',
        reason: 'worker_lost',
        refused: null,
        recheck: recheckRecord(row.view.request.recheck_at, 'unknown',
          'Write intent was saved and the worker was lost; state is unknown. Recovery rereads the native record and never makes a new attempt automatically.', {
            last_checked_at: null,
            last_confirmed_at: prior.last_confirmed_at,
            unknown_since: prior.unknown_since && prior.unknown_until === null
              ? prior.unknown_since : at,
            unknown_until: null,
            conflict: prior.conflict,
          }),
      });
      await this.saveLocked(db, row, view);
    });
  }

  private applyFailureKind(error: unknown): 'unknown' | 'denied' | 'rejected' {
    if (error instanceof AdapterFailure) {
      if (error.kind === 'denied') return 'denied';
      if (error.kind === 'rejected') return 'rejected';
    }
    return 'unknown';
  }

  private async dispatchGrant(labId: string, actionId: string): Promise<View> {
    const gate = await this.tx(async (db): Promise<
      { kind: 'done'; view: View } |
      { kind: 'proceed'; row: ActionRow; grant: Grant }
    > => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.status !== 'requested') return { kind: 'done', view: row.view };
      const pause = await this.activePause(db, labId, row.case_id);
      if (pause) {
        const at = this.now();
        const detail = `Paused at ${pause.paused_at} by ${pause.paused_by}; no autonomous write was sent.`;
        const saved = await this.saveLocked(db, row, this.buildRefusal(
          row, this.pauseReason(pause), detail, [],
          this.interruptionFor(pause, 'before_dispatch', at, false, false, 'blocked', detail),
        ), null);
        return { kind: 'done', view: saved };
      }
      const grantRow = row.candidate_grant_id
        ? await this.grantRow(db, labId, row.candidate_grant_id) : undefined;
      const check = await this.checkGrantDispatch(db, grantRow, row, this.now());
      if (!check.ok) {
        const saved = await this.saveLocked(db, row, this.buildRefusal(row, check.code), null);
        return { kind: 'done', view: saved };
      }
      return { kind: 'proceed', row, grant: check.grant };
    });
    if (gate.kind === 'done') return gate.view;
    const { row, grant } = gate;
    if (this.options.connector) return this.dispatchConnectorHold(labId, actionId, row, grant);
    const request = row.view.request;
    const target = parseTargetRef(request.target_ref)!;
    const peer = parseTargetRef(request.peer_ref)!;
    const targetName = request.target_names[0]!;
    const token = this.options.credentials.erpToken(this.finance.staff);
    if (!token) return this.refuseAction(labId, actionId, 'credential_unavailable');
    const verified = await this.verifyFinance(token);
    if (!verified.ok) return this.refuseAction(labId, actionId, verified.code);

    const targetDraft = await this.readInvoice(token, targetName);
    if (!targetDraft.ok) return this.refuseAction(labId, actionId, targetDraft.code);
    const targetBefore = targetDraft.obs;
    const approvalDraft = await this.readApproval(target.org, targetName);
    if ('error' in approvalDraft) {
      return this.refuseAction(labId, actionId, approvalDraft.error, null, [
        targetResult(request.target_ref, targetName, request.expected_target_revision,
          'ineligible', targetBefore, null, approvalDraft.error),
      ]);
    }
    const approval = approvalDraft.approval;
    const approvalPointer: ApprovalPointer = {
      ref: approval.approval_ref, revision: approval.invoice_revision,
    };
    const failure = this.targetCheckFailure({
      invoice: targetBefore,
      expectedRevision: request.expected_target_revision,
      approval,
      orgId: target.org,
      grant,
      invoiceClass: grant.invoice_class,
    });
    if (failure) {
      return this.refuseAction(labId, actionId, failure.code, failure.detail, [
        targetResult(request.target_ref, targetName, request.expected_target_revision,
          'ineligible', targetBefore, null, failure.code, null, null, approvalPointer),
      ]);
    }
    const peerDraft = await this.readInvoice(token, peer.name);
    if (!peerDraft.ok) return this.refuseAction(labId, actionId, peerDraft.code, 'peer_read_failed');
    const peerBefore = peerDraft.obs;
    if (!payableKeep(this.siteId, this.workflow, peerBefore)) {
      return this.refuseAction(labId, actionId, 'peer_unavailable', 'legitimate_peer_not_payable', [
        targetResult(request.target_ref, targetName, request.expected_target_revision,
          'ineligible', targetBefore, null, 'peer_unavailable', null, null, approvalPointer),
      ]);
    }

    const finalGate = await this.tx(async (db): Promise<
      { kind: 'done'; view: View } |
      { kind: 'prepared'; row: ActionRow; view: View; grant: Grant }
    > => {
      const row2 = await this.actionRow(db, labId, actionId, true);
      if (!row2) throw new Rejection(404, 'action_not_found');
      if (row2.status !== 'requested') return { kind: 'done', view: row2.view };
      const pause2 = await this.activePause(db, labId, row2.case_id);
      if (pause2) {
        const at = this.now();
        const detail = `Paused at ${pause2.paused_at} by ${pause2.paused_by}; no write intent was saved.`;
        return {
          kind: 'done',
          view: await this.saveLocked(db, row2, this.buildRefusal(
            row2, this.pauseReason(pause2), detail, [],
            this.interruptionFor(pause2, 'before_write_intent', at, false, false, 'blocked', detail),
          ), null),
        };
      }
      const grantRow2 = await this.grantRow(db, labId, row.candidate_grant_id!);
      const check2 = await this.checkGrantDispatch(db, grantRow2, row2, this.now());
      if (!check2.ok) {
        return {
          kind: 'done',
          view: await this.saveLocked(db, row2, this.buildRefusal(row2, check2.code), null),
        };
      }
      const activeGrant = check2.grant;
      if (targetBefore.outstanding_amount > activeGrant.limit.max_amount) {
        return {
          kind: 'done',
          view: await this.saveLocked(db, row2, this.buildRefusal(row2, 'grant_limit_exceeded'), null),
        };
      }
      if (approval.invoice_class !== activeGrant.invoice_class) {
        return {
          kind: 'done',
          view: await this.saveLocked(db, row2, this.buildRefusal(row2, 'approval_class_mismatch'), null),
        };
      }
      const at = this.now();
      const intent: ActionWriteIntent = {
        kind: 'hold', grant_id: activeGrant.grant_id, grant_revision: activeGrant.revision,
        targets: [{ target_ref: request.target_ref, invoice_name: targetName, before: targetBefore,
          approval_ref: approval.approval_ref, approval_revision: approval.invoice_revision }],
        peer_ref: request.peer_ref, peer_before: peerBefore, created_at: at,
      };
      const dispatching = this.nextView(row2, {
        status: 'dispatching', reason: null, refused: null,
        authorization: {
          kind: 'standing_grant', grant_id: activeGrant.grant_id,
          grant_revision: activeGrant.revision, action: activeGrant.action, checked_at: at,
        },
        targets: [targetResult(request.target_ref, targetName, request.expected_target_revision,
          'not_attempted', targetBefore, null, null, null, null, approvalPointer)],
        protection: null, impact: null,
      });
      const saved = await this.saveLocked(db, row2, dispatching, intent);
      return { kind: 'prepared', row: row2, view: saved, grant: activeGrant };
    });
    if (finalGate.kind === 'done') return finalGate.view;

    try {
      if (this.options.afterWriteIntent) await this.options.afterWriteIntent(finalGate.view);
      const preCall = await this.tx(async (db): Promise<
        { kind: 'done'; view: View } | { kind: 'proceed' }
      > => {
        const rowP = await this.actionRow(db, labId, actionId, true);
        if (!rowP) throw new Rejection(404, 'action_not_found');
        if (rowP.status !== 'dispatching') return { kind: 'done', view: rowP.view };
        const pause = await this.activePause(db, labId, rowP.case_id);
        if (!pause) return { kind: 'proceed' };
        const at = this.now();
        const detail = 'Pause landed after the write intent was saved; the native call was stopped before it was sent.';
        const view = this.buildRefusal(rowP, this.pauseReason(pause), detail, rowP.view.targets,
          this.interruptionFor(pause, 'after_write_intent_before_call', at, false, false, 'call_stopped', detail));
        return { kind: 'done', view: await this.saveLocked(db, rowP, view, null) };
      });
      if (preCall.kind === 'done') return preCall.view;

      let applyKind: 'ok' | 'unknown' | 'denied' | 'rejected' = 'ok';
      try {
        await this.frappe.applyWorkflow(token, targetName, this.workflow.action);
      } catch (error) {
        applyKind = this.applyFailureKind(error);
      }
      if (this.options.afterNativeCall) await this.options.afterNativeCall(finalGate.view);
      const afterDraft = await this.readInvoice(token, targetName);
      const peerAfterDraft = await this.readInvoice(token, peer.name);
      const targetAfter = afterDraft.ok ? afterDraft.obs : null;
      const peerAfter = peerAfterDraft.ok ? peerAfterDraft.obs : null;

      return await this.tx(async (db) => {
        const row3 = await this.actionRow(db, labId, actionId, true);
        if (!row3) throw new Rejection(404, 'action_not_found');
        if (row3.status !== 'dispatching') return row3.view;
        const at = this.now();
        const erpUserId = verified.userId;
        const priorRecheck = row3.view.recheck;
        const closeUnknownUntil = priorRecheck.unknown_since && priorRecheck.unknown_until === null
          ? at : priorRecheck.unknown_until;
        const openUnknownSince = priorRecheck.unknown_since && priorRecheck.unknown_until === null
          ? priorRecheck.unknown_since : at;
        const pauseAfter = await this.activePause(db, labId, row3.case_id);
        const interruption = pauseAfter ? this.interruptionFor(
          pauseAfter, 'after_call_in_flight', at, true, targetAfter !== null,
          targetAfter !== null ? 'reconciled_from_readback' : 'unreconciled',
          targetAfter !== null
            ? 'Pause was observed after the native call started; the action was already in flight and was reconciled from fresh native readback. No recall was claimed.'
            : 'Pause was observed after the native call started; the action was in flight and readback was unavailable. No recall was claimed.',
        ) : row3.view.interruption;
        let outcome: TargetOutcome = 'unknown';
        let detail: string | null = null;
        let workflowAction: string | null = null;
        let completedAt: string | null = null;
        let status: ActionStatus = 'needs_investigation';
        let reason: string | null = null;
        let refused: RefusalRecord | null = null;
        let protection: ProtectionRecord | null = null;
        let impact: ImpactRecord | null = null;
        let recheck: RecheckRecord = recheckRecord(request.recheck_at, 'unknown',
          'Readback did not confirm the expected state; do not infer success from dispatch.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: openUnknownSince, unknown_until: null, conflict: priorRecheck.conflict,
          });

        if (!targetAfter) {
          if (applyKind === 'denied' || applyKind === 'rejected') {
            outcome = applyKind;
            detail = applyKind === 'denied' ? 'native_denied' : 'native_rejected';
            status = 'refused';
            reason = detail;
            refused = { at, code: reason, detail: null };
            recheck = recheckRecord(request.recheck_at, 'not_executed',
              'Native workflow refused the action and readback was unavailable; no hold is claimed.', {
                last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
                unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
                conflict: priorRecheck.conflict,
              });
          } else {
            outcome = 'unknown';
            detail = applyKind === 'unknown' ? 'apply_result_unknown_readback_failed' : 'readback_unavailable';
            status = 'needs_investigation';
            reason = detail;
            recheck = recheckRecord(request.recheck_at, 'unknown',
              'Readback unavailable after dispatch; the state is unknown, not a failed change. Do not infer success from a command acknowledgement.', {
                last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
                unknown_since: openUnknownSince, unknown_until: null, conflict: priorRecheck.conflict,
              });
          }
        } else {
          const heldPred = heldInvoice(this.siteId, this.workflow, targetAfter);
          const outstandingUnchanged = targetAfter.outstanding_amount === targetBefore.outstanding_amount &&
            targetAfter.grand_total === targetBefore.grand_total &&
            targetAfter.supplier === targetBefore.supplier &&
            targetAfter.bill_no === targetBefore.bill_no;
          const attributed = targetAfter.modified_by === erpUserId &&
            targetAfter.modified_at !== targetBefore.modified_at &&
            targetAfter.modified_local !== targetBefore.modified_local;
          const confirmed = heldPred && outstandingUnchanged && attributed;
          const peerOk = peerAfter !== null && sameInvoiceContent(peerBefore, peerAfter) &&
            payableKeep(this.siteId, this.workflow, peerAfter);
          protection = {
            checked_at: at,
            targets: [{
              target_ref: request.target_ref, invoice_name: targetName,
              held: heldPred, on_hold: targetAfter.on_hold,
              workflow_state: targetAfter.workflow_state,
              outstanding_unchanged: outstandingUnchanged,
              attributed_to_actor: attributed, readback: targetAfter,
            }],
            peer_ref: request.peer_ref, peer_readback: peerAfter,
            peer_unpaid_payable: peerOk,
            business_health: (confirmed && peerOk) ? 'healthy' : 'unknown',
          };
          if (applyKind === 'denied' || applyKind === 'rejected') {
            if (confirmed) {
              outcome = 'held_from_readback';
              detail = applyKind === 'denied' ? 'native_denied_readback_held' : 'native_rejected_readback_held';
            } else {
              outcome = applyKind;
              detail = applyKind === 'denied' ? 'native_denied' : 'native_rejected';
              status = 'refused';
              reason = detail;
              refused = { at, code: detail, detail: null };
              recheck = recheckRecord(request.recheck_at, 'not_executed',
                'Native workflow refused the action and fresh readback showed no confirmed hold.', {
                  last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
                  unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
                  conflict: priorRecheck.conflict,
                });
            }
          }
          if (status !== 'refused') {
            if (confirmed && peerOk) {
              outcome = applyKind === 'ok' ? 'held' : 'held_from_readback';
              detail = applyKind === 'unknown' ? 'recovered_from_readback'
                : (applyKind === 'ok' ? null
                  : (applyKind === 'denied' ? 'native_denied_readback_held' : 'native_rejected_readback_held'));
              workflowAction = this.workflow.action;
              completedAt = at;
              status = 'executed';
              reason = null;
              refused = null;
              impact = {
                recorded_at: at, summary: request.impact,
                affected_target_refs: [request.target_ref],
                peer_ref: request.peer_ref, peer_state: 'unpaid_and_payable',
                business_health: 'healthy',
              };
              recheck = recheckRecord(request.recheck_at, 'held',
                'A bounded recheck worker may check the hold when due; an applied hold remains until Finance releases it even if the grant expires.', {
                  last_checked_at: at, last_confirmed_at: at,
                  unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
                  conflict: priorRecheck.conflict,
                });
            } else if (confirmed && !peerOk) {
              outcome = applyKind === 'ok' ? 'held' : 'held_from_readback';
              detail = peerAfter === null ? 'peer_readback_failed' : 'peer_not_payable';
              workflowAction = this.workflow.action;
              completedAt = at;
              status = 'needs_investigation';
              reason = detail;
              impact = {
                recorded_at: at, summary: request.impact,
                affected_target_refs: [request.target_ref],
                peer_ref: request.peer_ref,
                peer_state: peerAfter === null ? 'unknown' : 'unavailable',
                business_health: 'unknown',
              };
              recheck = recheckRecord(request.recheck_at, 'held',
                'Hold readback confirmed the target but the legitimate peer was not confirmed unpaid and payable; investigate.', {
                  last_checked_at: at, last_confirmed_at: at,
                  unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
                  conflict: priorRecheck.conflict,
                });
            } else {
              outcome = 'unknown';
              detail = applyKind === 'unknown' ? 'apply_result_unknown_readback_unchanged' : 'readback_mismatch';
              status = 'needs_investigation';
              reason = detail;
              recheck = recheckRecord(request.recheck_at, 'not_held',
                'Readback did not confirm the expected held state; no containment claim is recorded.', {
                  last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
                  unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
                  conflict: priorRecheck.conflict,
                });
            }
          }
        }
        const finalView = this.nextView(row3, {
          status, reason: reason && CODE_PATTERN.test(reason) ? reason : null,
          targets: [targetResult(request.target_ref, targetName, request.expected_target_revision,
            outcome, targetBefore, targetAfter, detail, workflowAction, completedAt, approvalPointer)],
          protection, impact, refused, interruption, recheck,
        });
        return this.saveLocked(db, row3, finalView, null);
      });
    } catch (error) {
      try {
        await this.markWorkerLost(labId, actionId);
      } catch (markerError) {
        throw new AggregateError([error, markerError],
          'dispatch failed after write intent and worker-lost state could not be recorded');
      }
      throw error;
    }
  }

  async decideAction(actor: Member, actionId: string, input: unknown): Promise<View> {
    if (typeof actionId !== 'string' || !ID_PATTERN.test(actionId) ||
        !Value.Check(ActionDecisionInput, input)) {
      throw new Rejection(422, 'invalid_action_decision');
    }
    const decided = await this.tx(async (db) => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<{ action_id: string; matches: boolean }>(`
        SELECT action_id, request = $4::jsonb AS matches FROM p08_action_decisions
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.action_id !== actionId)
          throw new Rejection(409, 'request_conflict');
        const priorRow = await this.actionRow(db, actor.labId, actionId);
        if (!priorRow) throw new Rejection(404, 'action_not_found');
        return { replay: true as const, view: priorRow.view };
      }
      const row = await this.actionRow(db, actor.labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.view.requested.kind === 'agent' && actor.principalId === row.view.requested.by)
        throw new Rejection(403, 'requester_cannot_decide');
      // A member may decline their own wider request, but may never approve it.
      if (row.view.requested.kind === 'member' && input.decision === 'approve' &&
          actor.principalId === row.view.requested.by)
        throw new Rejection(403, 'requester_cannot_approve');
      if (row.status !== 'awaiting_decision' || row.view.decision.state !== 'awaiting_operator')
        throw new Rejection(409, 'action_not_awaiting_decision');
      if (input.expected_revision !== row.revision)
        throw new Rejection(409, 'action_revision_conflict');
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      if (input.decision === 'decline') {
        const view = this.nextView(row, {
          status: 'declined',
          reason: 'operator_declined',
          decision: {
            state: 'declined', request_id: input.request_id, principal_id: actor.principalId,
            reason: input.reason, recorded_at: at,
          },
          recheck: recheckRecord(row.view.request.recheck_at, 'not_executed',
            'Operator declined the wider request; no action was sent.', {
              last_checked_at: at, last_confirmed_at: row.view.recheck.last_confirmed_at,
              unknown_since: row.view.recheck.unknown_since, unknown_until: row.view.recheck.unknown_until,
              conflict: row.view.recheck.conflict,
            }),
        });
        await this.saveLocked(db, row, view, null);
        await db.query(`
          INSERT INTO p08_action_decisions(lab_id,principal_id,request_id,action_id,request,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6)`, [
          actor.labId, actor.principalId, input.request_id, actionId, record, at,
        ]);
        return { replay: false as const, view, dispatch: false };
      }
      const view = this.nextView(row, {
        status: 'requested',
        reason: null,
        authorization: {
          kind: 'operator_decision', request_id: input.request_id,
          decided_by: actor.principalId, decided_at: at,
        },
        decision: {
          state: 'approved', request_id: input.request_id, principal_id: actor.principalId,
          reason: input.reason, recorded_at: at,
        },
        recheck: recheckRecord(row.view.request.recheck_at, 'not_executed',
          'Operator approved this scope once; fresh dispatch precheck is required before any native action.', {
            last_checked_at: at, last_confirmed_at: row.view.recheck.last_confirmed_at,
            unknown_since: row.view.recheck.unknown_since, unknown_until: row.view.recheck.unknown_until,
            conflict: row.view.recheck.conflict,
          }),
      });
      await this.saveLocked(db, row, view, null);
      await db.query(`
        INSERT INTO p08_action_decisions(lab_id,principal_id,request_id,action_id,request,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6)`, [
        actor.labId, actor.principalId, input.request_id, actionId, record, at,
      ]);
      return { replay: false as const, view, dispatch: true };
    });
    if (decided.replay) return decided.view;
    if (!decided.dispatch) return decided.view;
    return this.dispatchApproved(actor.labId, actionId);
  }

  private async dispatchApproved(labId: string, actionId: string): Promise<View> {
    const gate = await this.tx(async (db): Promise<
      { kind: 'done'; view: View } | { kind: 'proceed'; row: ActionRow }
    > => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.status !== 'requested') return { kind: 'done', view: row.view };
      if (!row.view.authorization || row.view.authorization.kind !== 'operator_decision') {
        const saved = await this.saveLocked(db, row, this.buildRefusal(row, 'authorization_missing'), null);
        return { kind: 'done', view: saved };
      }
      return { kind: 'proceed', row };
    });
    if (gate.kind === 'done') return gate.view;
    const { row } = gate;
    if (this.options.connector) return this.dispatchConnectorHold(labId, actionId, row);
    if (row.view.request.capability === 'bill.release')
      return this.dispatchReleaseApproved(labId, actionId, row);
    const request = row.view.request;
    const parsed = parseTargetRef(request.target_ref);
    if (!parsed) return this.refuseAction(labId, actionId, 'invalid_action_request');
    const org = parsed.org;
    const peer = parseTargetRef(request.peer_ref);
    if (!peer) return this.refuseAction(labId, actionId, 'invalid_action_request');
    const token = this.options.credentials.erpToken(this.finance.staff);
    if (!token) return this.refuseAction(labId, actionId, 'credential_unavailable');
    const verified = await this.verifyFinance(token);
    if (!verified.ok) return this.refuseAction(labId, actionId, verified.code);

    const expectedRevisions = new Map(
      request.target_revisions.map((item) => [item.invoice_name, item.expected_revision]),
    );
    const checkedTargets: Array<{
      name: string; ref: string; expectedRevision: string;
      before: InvoiceObservation; approvalRef: string; approvalRevision: string;
    }> = [];
    for (const name of request.target_names) {
      const ref = `${org}:ap:${name}`;
      const expectedRevision = expectedRevisions.get(name);
      if (!expectedRevision) return this.refuseAction(labId, actionId, 'invalid_action_request');
      const draft = await this.readInvoice(token, name);
      if (!draft.ok) return this.refuseAction(labId, actionId, draft.code);
      const approvalDraft = await this.readApproval(org, name);
      if ('error' in approvalDraft) {
        return this.refuseAction(labId, actionId, approvalDraft.error, null, [
          targetResult(ref, name, expectedRevision, 'ineligible', draft.obs, null, approvalDraft.error),
        ]);
      }
      const approvalPointer: ApprovalPointer = {
        ref: approvalDraft.approval.approval_ref,
        revision: approvalDraft.approval.invoice_revision,
      };
      const failure = this.targetCheckFailure({
        invoice: draft.obs, expectedRevision,
        approval: approvalDraft.approval, orgId: org,
      });
      if (failure) {
        return this.refuseAction(labId, actionId, failure.code, failure.detail, [
          targetResult(ref, name, expectedRevision, 'ineligible', draft.obs, null, failure.code,
            null, null, approvalPointer),
        ]);
      }
      checkedTargets.push({
        name, ref, expectedRevision, before: draft.obs,
        approvalRef: approvalDraft.approval.approval_ref,
        approvalRevision: approvalDraft.approval.invoice_revision,
      });
    }
    const peerDraft = await this.readInvoice(token, peer.name);
    if (!peerDraft.ok) return this.refuseAction(labId, actionId, peerDraft.code, 'peer_read_failed');
    const peerBefore = peerDraft.obs;
    if (request.target_names.includes(peer.name) ||
        !payableKeep(this.siteId, this.workflow, peerBefore)) {
      return this.refuseAction(labId, actionId, 'peer_unavailable');
    }
    const authorization = row.view.authorization;
    if (!authorization || authorization.kind !== 'operator_decision')
      return this.refuseAction(labId, actionId, 'authorization_missing');

    const prepared = await this.tx(async (db): Promise<
      { kind: 'done'; view: View } | { kind: 'prepared'; row: ActionRow; view: View }
    > => {
      const row2 = await this.actionRow(db, labId, actionId, true);
      if (!row2) throw new Rejection(404, 'action_not_found');
      if (row2.status !== 'requested') return { kind: 'done', view: row2.view };
      const at = this.now();
      const intent: ActionWriteIntent = {
        kind: 'hold', operator_request_id: authorization.request_id,
        targets: checkedTargets.map((target) => ({
          target_ref: target.ref, invoice_name: target.name,
          before: target.before, approval_ref: target.approvalRef,
          approval_revision: target.approvalRevision,
        })),
        peer_ref: request.peer_ref, peer_before: peerBefore, created_at: at,
      };
      const targets = checkedTargets.map((target) => targetResult(
        target.ref, target.name, target.expectedRevision, 'not_attempted', target.before, null, null,
        null, null, { ref: target.approvalRef, revision: target.approvalRevision },
      ));
      const view = this.nextView(row2, {
        status: 'dispatching', reason: null, refused: null,
        authorization, targets, protection: null, impact: null,
      });
      const saved = await this.saveLocked(db, row2, view, intent);
      return { kind: 'prepared', row: row2, view: saved };
    });
    if (prepared.kind === 'done') return prepared.view;

    try {
    type Applied = {
      name: string; ref: string; expectedRevision: string;
      before: InvoiceObservation; approvalRef: string; approvalRevision: string;
      attempted: boolean; applyKind: 'ok' | 'unknown' | 'denied' | 'rejected' | 'not_attempted';
      after: InvoiceObservation | null;
    };
    const applied: Applied[] = [];
    let stopped = false;
    for (const target of checkedTargets) {
      if (stopped) {
        applied.push({ ...target, attempted: false, applyKind: 'not_attempted', after: null });
        continue;
      }
      let applyKind: 'ok' | 'unknown' | 'denied' | 'rejected' = 'ok';
      try {
        await this.frappe.applyWorkflow(token, target.name, this.workflow.action);
      } catch (error) {
        applyKind = this.applyFailureKind(error);
      }
      const afterDraft = await this.readInvoice(token, target.name);
      applied.push({
        ...target, attempted: true, applyKind,
        after: afterDraft.ok ? afterDraft.obs : null,
      });
      if (applyKind !== 'ok') stopped = true;
    }
    const peerAfterDraft = applied.some((target) => target.attempted)
      ? await this.readInvoice(token, peer.name) : null;
    const peerAfter = peerAfterDraft?.ok ? peerAfterDraft.obs : null;

    return this.tx(async (db) => {
      const row3 = await this.actionRow(db, labId, actionId, true);
      if (!row3) throw new Rejection(404, 'action_not_found');
      if (row3.status !== 'dispatching') return row3.view;
      const at = this.now();
      const erpUserId = verified.userId;
      const peerOk = peerAfter !== null && sameInvoiceContent(peerBefore, peerAfter) &&
        payableKeep(this.siteId, this.workflow, peerAfter) &&
        !request.target_names.includes(peerAfter.name);
      const targetResults: TargetResult[] = [];
      const protectionItems: ProtectionItem[] = [];
      const heldRefs: string[] = [];
      let heldCount = 0;
      let unknownCount = 0;
      let deniedCount = 0;
      let rejectedCount = 0;
      for (const target of applied) {
        if (!target.attempted) {
          targetResults.push(targetResult(target.ref, target.name, target.expectedRevision,
            'not_attempted', target.before, null, null, null, null,
            { ref: target.approvalRef, revision: target.approvalRevision }));
          continue;
        }
        let outcome: TargetOutcome = 'unknown';
        let detail: string | null = null;
        let workflowAction: string | null = null;
        let completedAt: string | null = null;
        let confirmed = false;
        if (target.after) {
          const heldPred = heldInvoice(this.siteId, this.workflow, target.after);
          const outstandingUnchanged = target.after.outstanding_amount === target.before.outstanding_amount &&
            target.after.grand_total === target.before.grand_total &&
            target.after.supplier === target.before.supplier &&
            target.after.bill_no === target.before.bill_no;
          const attributed = target.after.modified_by === erpUserId &&
            target.after.modified_at !== target.before.modified_at &&
            target.after.modified_local !== target.before.modified_local;
          protectionItems.push({
            target_ref: target.ref, invoice_name: target.name,
            held: heldPred, on_hold: target.after.on_hold,
            workflow_state: target.after.workflow_state,
            outstanding_unchanged: outstandingUnchanged,
            attributed_to_actor: attributed, readback: target.after,
          });
          confirmed = heldPred && outstandingUnchanged && attributed;
        }
        if (target.applyKind === 'denied' || target.applyKind === 'rejected') {
          if (confirmed) {
            outcome = 'held_from_readback';
            detail = target.applyKind === 'denied' ? 'native_denied_readback_held' : 'native_rejected_readback_held';
            workflowAction = this.workflow.action;
            completedAt = at;
            heldCount += 1;
            heldRefs.push(target.ref);
          } else {
            outcome = target.applyKind;
            detail = target.applyKind === 'denied' ? 'native_denied' : 'native_rejected';
            if (target.applyKind === 'denied') deniedCount += 1; else rejectedCount += 1;
          }
        } else if (!target.after) {
          outcome = 'unknown';
          detail = target.applyKind === 'unknown' ? 'apply_result_unknown_readback_failed' : 'readback_unavailable';
          unknownCount += 1;
        } else if (confirmed) {
          outcome = target.applyKind === 'unknown' ? 'held_from_readback' : 'held';
          detail = target.applyKind === 'unknown' ? 'recovered_from_readback' : null;
          workflowAction = this.workflow.action;
          completedAt = at;
          heldCount += 1;
          heldRefs.push(target.ref);
        } else {
          outcome = 'unknown';
          detail = target.applyKind === 'unknown' ? 'apply_result_unknown_readback_unchanged' : 'readback_mismatch';
          unknownCount += 1;
        }
        targetResults.push(targetResult(target.ref, target.name, target.expectedRevision,
          outcome, target.before, target.after, detail, workflowAction, completedAt,
          { ref: target.approvalRef, revision: target.approvalRevision }));
      }
      const total = applied.length;
      const priorRecheck = row3.view.recheck;
      const closeUnknownUntil = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? at : priorRecheck.unknown_until;
      const openUnknownSince = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? priorRecheck.unknown_since : at;
      let status: ActionStatus;
      let reason: string | null = null;
      let refused: RefusalRecord | null = null;
      let recheck: RecheckRecord;
      if (heldCount === total && peerOk) {
        status = 'executed';
        recheck = recheckRecord(request.recheck_at, 'held',
          'A bounded recheck worker may check the hold when due; an applied hold remains until Finance releases it even if the grant expires.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (heldCount === total && !peerOk) {
        status = 'needs_investigation';
        reason = 'peer_not_payable';
        recheck = recheckRecord(request.recheck_at, 'held',
          'All approved targets confirmed held, but the legitimate peer was not confirmed unpaid and payable; investigate.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (heldCount > 0) {
        status = 'partial';
        reason = 'partial_effect';
        recheck = recheckRecord(request.recheck_at, 'held',
          'Some approved targets were held and others were not confirmed; record partial effect and investigate remaining targets.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (unknownCount > 0) {
        status = 'needs_investigation';
        reason = 'readback_not_confirmed';
        recheck = recheckRecord(request.recheck_at, 'unknown',
          'No target hold was confirmed; response or readback was uncertain. State is unknown, not a failed change; do not infer success from dispatch.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: openUnknownSince, unknown_until: null, conflict: priorRecheck.conflict,
          });
      } else if (deniedCount > 0 || rejectedCount > 0) {
        status = 'refused';
        reason = deniedCount > 0 ? 'native_denied' : 'native_rejected';
        refused = { at, code: reason, detail: null };
        recheck = recheckRecord(request.recheck_at, 'not_executed',
          'Native workflow refused or denied the approved action; no confirmed hold was applied.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else {
        status = 'refused';
        reason = 'no_effect';
        refused = { at, code: reason, detail: null };
        recheck = recheckRecord(request.recheck_at, 'not_executed',
          'No approved target was attempted.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      }
      const protection: ProtectionRecord | null = protectionItems.length > 0 ? {
        checked_at: at,
        targets: protectionItems,
        peer_ref: request.peer_ref,
        peer_readback: peerAfter,
        peer_unpaid_payable: peerOk,
        business_health: (heldCount === total && peerOk) ? 'healthy' : 'unknown',
      } : null;
      const impact: ImpactRecord | null = heldCount > 0 ? {
        recorded_at: at,
        summary: request.impact,
        affected_target_refs: heldRefs,
        peer_ref: request.peer_ref,
        peer_state: peerOk ? 'unpaid_and_payable' : (peerAfter === null ? 'unknown' : 'unavailable'),
        business_health: (heldCount === total && peerOk) ? 'healthy' : 'unknown',
      } : null;
      const finalView = this.nextView(row3, {
        status, reason: reason && CODE_PATTERN.test(reason) ? reason : null,
        targets: targetResults, protection, impact, refused, recheck,
      });
      return this.saveLocked(db, row3, finalView, null);
    });
    } catch (error) {
      try {
        await this.markWorkerLost(labId, actionId);
      } catch (markerError) {
        throw new AggregateError([error, markerError],
          'dispatch failed after write intent and worker-lost state could not be recorded');
      }
      throw error;
    }
  }

  // Hosted connector delivery: queue one typed native hold after the operator
  // approval (or active standing grant) and fresh independent approval evidence
  // check. Nothing is mutated here; the Copperline-side connector claims the
  // work and begins it only after rechecking authority, then submits the
  // original native outcome.
  private async dispatchConnectorHold(
    labId: string, actionId: string, gateRow: ActionRow, grant?: Grant,
  ): Promise<View> {
    const request = gateRow.view.request;
    if (request.capability !== 'bill.hold' || request.target_names.length !== 1)
      return this.refuseAction(labId, actionId, 'connector_scope_unavailable');
    const target = parseTargetRef(request.target_ref);
    const peer = parseTargetRef(request.peer_ref);
    if (!target || !peer) return this.refuseAction(labId, actionId, 'invalid_action_request');
    const targetName = request.target_names[0]!;
    const ref = `${target.org}:ap:${targetName}`;
    const approvalDraft = await this.readApproval(target.org, targetName);
    if ('error' in approvalDraft) {
      return this.refuseAction(labId, actionId, approvalDraft.error, null, [
        targetResult(ref, targetName, request.expected_target_revision, 'ineligible', null, null, approvalDraft.error),
      ]);
    }
    const approval = approvalDraft.approval;
    const approvalPointer: ApprovalPointer = {
      ref: approval.approval_ref, revision: approval.invoice_revision,
    };
    const failure = approval.source_health !== 'healthy' ? 'source_unhealthy'
      : approval.protected_label ? 'protected_label'
        : approval.owner_ambiguous ? 'ambiguous_owner'
          : (approval.org_id !== target.org || approval.invoice_name !== targetName) ? 'approval_target_mismatch'
            : approval.invoice_revision !== request.expected_target_revision ? 'approval_revision_mismatch'
              : (grant && approval.invoice_class !== grant.invoice_class) ? 'approval_class_mismatch'
                : null;
    if (failure) {
      return this.refuseAction(labId, actionId, failure, null, [
        targetResult(ref, targetName, request.expected_target_revision, 'ineligible', null, null, failure,
          null, null, approvalPointer),
      ]);
    }
    const authorization = grant
      ? {
        kind: 'standing_grant' as const,
        grant_id: grant.grant_id,
        grant_revision: grant.revision,
        action: grant.action,
        checked_at: this.now(),
      }
      : gateRow.view.authorization;
    if (!authorization || (authorization.kind !== 'operator_decision' && authorization.kind !== 'standing_grant'))
      return this.refuseAction(labId, actionId, 'authorization_missing');
    const prepared = await this.tx(async (db): Promise<{ kind: 'done'; view: View } | { kind: 'prepared'; view: View }> => {
      const row2 = await this.actionRow(db, labId, actionId, true);
      if (!row2) throw new Rejection(404, 'action_not_found');
      if (row2.status !== 'requested') return { kind: 'done', view: row2.view };
      if (grant) {
        const grantRow2 = await this.grantRow(db, labId, grant.grant_id);
        const recheck = await this.checkGrantDispatch(db, grantRow2, row2, this.now());
        if (!recheck.ok) {
          return { kind: 'done', view: await this.saveLocked(db, row2, this.buildRefusal(row2, recheck.code), null) };
        }
      }
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      // Connector mode has no native read at approval time; the native before
      // and peer readbacks arrive with the connector receipt. The placeholder
      // nulls stay inside the durable write intent until that receipt settles it.
      const intent: ActionWriteIntent = grant
        ? {
          kind: 'hold', grant_id: grant.grant_id, grant_revision: grant.revision,
          targets: [{
            target_ref: request.target_ref, invoice_name: targetName,
            before: null as unknown as InvoiceObservation,
            approval_ref: approval.approval_ref, approval_revision: approval.invoice_revision,
          }],
          peer_ref: request.peer_ref, peer_before: null as unknown as InvoiceObservation, created_at: at,
        }
        : {
          kind: 'hold', operator_request_id: authorization.kind === 'operator_decision' ? authorization.request_id : null,
          targets: [{
            target_ref: request.target_ref, invoice_name: targetName,
            before: null as unknown as InvoiceObservation,
            approval_ref: approval.approval_ref, approval_revision: approval.invoice_revision,
          }],
          peer_ref: request.peer_ref, peer_before: null as unknown as InvoiceObservation, created_at: at,
        };
      const prior = row2.view.recheck;
      const view = this.nextView(row2, {
        status: 'dispatching', reason: 'effect_queued', refused: null, authorization,
        targets: [targetResult(request.target_ref, targetName, request.expected_target_revision,
          'not_attempted', null, null, null, null, null, approvalPointer)],
        protection: null, impact: null,
        recheck: recheckRecord(request.recheck_at, 'not_executed',
          grant
            ? 'Existing standing grant authorized this scope without a per-event click; authorized work was queued for the lab connector and fresh native readback is required before any effect.'
            : 'Operator approved this scope once; authorized work was queued for the lab connector and fresh native readback is required before any effect.', {
            last_checked_at: at, last_confirmed_at: prior.last_confirmed_at,
            unknown_since: prior.unknown_since, unknown_until: prior.unknown_until, conflict: prior.conflict,
          }),
      });
      const saved = await this.saveLocked(db, row2, view, intent);
      await this.options.connector!.enqueue(db, {
        kind: 'invoice.hold', work_id: `work-${randomUUID()}`, attempt_id: `att-${randomUUID()}`,
        lab_id: labId, action_id: actionId, case_id: row2.case_id, org_id: target.org,
        target_ref: request.target_ref, invoice_name: targetName,
        expected_revision: request.expected_target_revision,
        peer_ref: request.peer_ref, peer_name: peer.name,
        approval_ref: approval.approval_ref, approval_revision: approval.invoice_revision,
        request_id: authorization.kind === 'operator_decision' ? authorization.request_id : actionId,
      });
      return { kind: 'prepared', view: saved };
    });
    return prepared.view;
  }

  // A queued connector-delivered hold can be refused when begin finds that its
  // approval evidence or authority changed before any native work began. In one
  // transaction, terminalize the still-claimed item and, when no other
  // queued/claimed/begun work item remains for this action, record the refusal
  // on the action itself so it no longer stays dispatching/effect_queued and
  // blocks a fresh request. A valid sibling work item, work already begun, or
  // an action that is not a queued hold leaves the action untouched.
  async refuseUnbegunConnectorHold(
    labId: string, actionId: string, workId: string,
  ): Promise<View | null> {
    return this.tx(async (db) => {
      const row = await this.actionRow(db, labId, actionId, true);
      const { rows: [work] } = await db.query<{ status: string }>(`
        SELECT status FROM hosted_connector_work
        WHERE lab_id=$1 AND work_id=$2 FOR UPDATE`, [labId, workId]);
      if (!work || work.status !== 'claimed') return null;
      if (row && !Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      let saved: View | null = null;
      if (row &&
          row.status === 'dispatching' && row.view.reason === 'effect_queued' &&
          row.view.request.capability === 'bill.hold') {
        const { rows: [sibling] } = await db.query<{ work_id: string }>(`
          SELECT work_id FROM hosted_connector_work
          WHERE lab_id=$1 AND action_id=$2 AND work_id<>$3
            AND status IN ('queued','claimed','begun')
          ORDER BY created_at, work_id LIMIT 1`, [labId, actionId, workId]);
        if (!sibling) {
          const view = this.buildRefusal(
            row, 'authority_changed',
            'Approval evidence changed before connector work began; no native hold was sent.',
            row.view.targets,
          );
          saved = await this.saveLocked(db, row, view, null);
        }
      }
      await db.query(`UPDATE hosted_connector_work SET status='refused',
        updated_at=clock_timestamp()
        WHERE lab_id=$1 AND work_id=$2 AND status='claimed'`, [labId, workId]);
      return saved;
    });
  }

  // Finalize a connector-delivered hold from the native before/after and peer
  // readback in the receipt. The hosted service only records an executed effect
  // when the independent native readback proves the hold, attribution and the
  // unaffected payable peer; otherwise the honest refusal or unknown is kept.
  async completeRemoteEffect(labId: string, actionId: string, receipt: HoldReceipt): Promise<View> {
    if (!Value.Check(HoldReceiptContract, receipt)) throw new Rejection(422, 'invalid_remote_receipt');
    return this.tx(async (db) => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.status !== 'dispatching') return row.view;
      const request = row.view.request;
      const parsed = parseTargetRef(request.target_ref);
      const peer = parseTargetRef(request.peer_ref);
      const targetName = request.target_names[0]!;
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const priorRecheck = row.view.recheck;
      const closeUnknownUntil = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? at : priorRecheck.unknown_until;
      if (request.capability !== 'bill.hold' || request.target_names.length !== 1 ||
          !parsed || !peer || parsed.name !== targetName) {
        const view = this.buildRefusal(row, 'invalid_action_request');
        return this.saveLocked(db, row, view, null);
      }
      const approvalDraft = await this.readApproval(parsed.org, targetName);
      const approval = 'approval' in approvalDraft ? approvalDraft.approval : null;
      const approvalPointer: ApprovalPointer | null = approval
        ? { ref: approval.approval_ref, revision: approval.invoice_revision } : null;
      const before = receipt.before;
      let checkFailure: string | null = 'error' in approvalDraft ? approvalDraft.error : null;
      if (!checkFailure && !approval) checkFailure = 'approval_evidence_missing';
      if (!checkFailure && approval && receipt.erp_user_id !== this.finance.erp_account?.erp_user_id) {
        checkFailure = 'actor_mismatch';
      }
      if (!checkFailure && approval) {
        if (row.write_intent?.targets[0]?.approval_ref &&
            row.write_intent.targets[0].approval_ref !== approval.approval_ref) {
          checkFailure = 'approval_target_mismatch';
        } else if (!before) {
          checkFailure = 'native_readback_unavailable';
        } else {
          let grantCheck: { grant: Grant; invoiceClass: string } | undefined;
          if (row.view.authorization?.kind === 'standing_grant' && row.candidate_grant_id) {
            const grantRow = await this.grantRow(db, labId, row.candidate_grant_id);
            if (grantRow) grantCheck = { grant: grantRow.grant_body, invoiceClass: grantRow.grant_body.invoice_class };
            else checkFailure = 'grant_missing';
          }
          if (!checkFailure) {
            const failure = this.targetCheckFailure({
              invoice: before, expectedRevision: request.expected_target_revision,
              approval, orgId: parsed.org,
              ...(grantCheck ? { grant: grantCheck.grant, invoiceClass: grantCheck.invoiceClass } : {}),
            });
            checkFailure = failure?.code ?? null;
          }
        }
      }
      const targetResults: TargetResult[] = [];
      if (checkFailure) {
        targetResults.push(targetResult(request.target_ref, targetName, request.expected_target_revision,
          'ineligible', before, receipt.after, checkFailure, null, null, approvalPointer));
        const view = this.nextView(row, {
          status: 'refused', reason: checkFailure,
          refused: { at, code: checkFailure, detail: null },
          targets: targetResults, protection: null, impact: null,
          recheck: recheckRecord(request.recheck_at, 'not_executed',
            'Fresh authority check before native execution refused the approved hold; no hold is claimed.', {
              last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
              unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
              conflict: priorRecheck.conflict,
            }),
        });
        return this.saveLocked(db, row, view, null);
      }
      const erpUserId = receipt.erp_user_id;
      const applyKind: 'ok' | 'unknown' | 'denied' | 'rejected' = receipt.outcome === 'applied' ? 'ok'
        : receipt.outcome === 'unknown' ? 'unknown'
          : receipt.detail === 'native_denied' ? 'denied' : 'rejected';
      const peerBefore = receipt.peer_before;
      const peerAfter = receipt.peer_after;
      const peerOk = peerBefore !== null && peerAfter !== null &&
        sameInvoiceContent(peerBefore, peerAfter) &&
        payableKeep(this.siteId, this.workflow, peerAfter) &&
        !request.target_names.includes(peerAfter.name);
      const after = receipt.after;
      let protection: ProtectionRecord | null = null;
      let outcome: TargetOutcome = 'unknown';
      let detail: string | null = null;
      let workflowAction: string | null = null;
      let completedAt: string | null = null;
      let heldCount = 0;
      let unknownCount = 0;
      let deniedCount = 0;
      let rejectedCount = 0;
      let protectionItem: ProtectionItem | null = null;
      let confirmed = false;
      const heldRefs: string[] = [];
      if (before && after) {
        const heldPred = heldInvoice(this.siteId, this.workflow, after);
        const outstandingUnchanged = after.outstanding_amount === before.outstanding_amount &&
          after.grand_total === before.grand_total &&
          after.supplier === before.supplier && after.bill_no === before.bill_no;
        const attributed = after.modified_by === erpUserId &&
          after.modified_at !== before.modified_at &&
          after.modified_local !== before.modified_local;
        protectionItem = {
          target_ref: request.target_ref, invoice_name: targetName,
          held: heldPred, on_hold: after.on_hold, workflow_state: after.workflow_state,
          outstanding_unchanged: outstandingUnchanged,
          attributed_to_actor: attributed, readback: after,
        };
        confirmed = heldPred && outstandingUnchanged && attributed;
      }
      if (protectionItem) {
        protection = {
          checked_at: at, targets: [protectionItem], peer_ref: request.peer_ref,
          peer_readback: peerAfter, peer_unpaid_payable: peerOk,
          business_health: (confirmed && peerOk) ? 'healthy' : 'unknown',
        };
      }
      if (applyKind === 'denied' || applyKind === 'rejected') {
        if (confirmed) {
          outcome = 'held_from_readback';
          detail = applyKind === 'denied' ? 'native_denied_readback_held' : 'native_rejected_readback_held';
          workflowAction = receipt.workflow_action ?? this.workflow.action;
          completedAt = at;
          heldCount = 1;
          heldRefs.push(request.target_ref);
        } else {
          outcome = applyKind;
          detail = applyKind === 'denied' ? 'native_denied' : 'native_rejected';
          if (applyKind === 'denied') deniedCount = 1; else rejectedCount = 1;
        }
      } else if (!after) {
        outcome = 'unknown';
        detail = receipt.detail ?? (applyKind === 'unknown' ? 'apply_result_unknown_readback_failed' : 'readback_unavailable');
        unknownCount = 1;
      } else if (confirmed) {
        outcome = applyKind === 'unknown' ? 'held_from_readback' : 'held';
        detail = applyKind === 'unknown' ? 'recovered_from_readback' : null;
        workflowAction = receipt.workflow_action ?? this.workflow.action;
        completedAt = at;
        heldCount = 1;
        heldRefs.push(request.target_ref);
      } else {
        outcome = 'unknown';
        detail = applyKind === 'unknown' ? 'apply_result_unknown_readback_unchanged' : 'readback_mismatch';
        unknownCount = 1;
      }
      targetResults.push(targetResult(request.target_ref, targetName, request.expected_target_revision,
        outcome, before, after, detail, workflowAction, completedAt, approvalPointer));
      let status: ActionStatus;
      let reason: string | null = null;
      let refused: RefusalRecord | null = null;
      let recheck: RecheckRecord;
      if (heldCount === 1 && peerOk) {
        status = 'executed';
        recheck = recheckRecord(request.recheck_at, 'held',
          'Native readback confirmed the hold; the customer reply is queued only after the separate billing-reader recheck confirms the hold and the unaffected peer. An applied hold remains until Finance releases it.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (heldCount === 1 && !peerOk) {
        status = 'needs_investigation';
        reason = 'peer_not_payable';
        recheck = recheckRecord(request.recheck_at, 'held',
          'Approved target confirmed held, but the legitimate peer was not confirmed unpaid and payable by native readback; investigate.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (unknownCount > 0) {
        status = 'needs_investigation';
        reason = 'readback_not_confirmed';
        recheck = recheckRecord(request.recheck_at, 'unknown',
          'No target hold was confirmed by native readback; state is unknown, not a failed change; do not infer success from dispatch.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since && priorRecheck.unknown_until === null
              ? priorRecheck.unknown_since : at,
            unknown_until: null, conflict: priorRecheck.conflict,
          });
      } else if (deniedCount > 0 || rejectedCount > 0) {
        status = 'refused';
        reason = deniedCount > 0 ? 'native_denied' : 'native_rejected';
        refused = { at, code: reason, detail: null };
        recheck = recheckRecord(request.recheck_at, 'not_executed',
          'Native workflow refused or denied the approved action; no confirmed hold was applied.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else {
        status = 'refused';
        reason = 'no_effect';
        refused = { at, code: reason, detail: null };
        recheck = recheckRecord(request.recheck_at, 'not_executed', 'No approved target was attempted.', {
          last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
          unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
          conflict: priorRecheck.conflict,
        });
      }
      const impact: ImpactRecord | null = heldCount > 0 ? {
        recorded_at: at, summary: request.impact, affected_target_refs: heldRefs,
        peer_ref: request.peer_ref,
        peer_state: peerOk ? 'unpaid_and_payable' : (peerAfter === null ? 'unknown' : 'unavailable'),
        business_health: (heldCount === 1 && peerOk) ? 'healthy' : 'unknown',
      } : null;
      const view = this.nextView(row, {
        status, reason: reason && CODE_PATTERN.test(reason) ? reason : null,
        targets: targetResults, protection, impact, refused, recheck,
      });
      const saved = await this.saveLocked(db, row, view, null);
      // Queue only the independent readback. The customer reply that promises a
      // temporary hold is queued by completeRemoteRecheck after that distinct
      // billing reader confirms the hold and the unaffected payable peer.
      if (status === 'executed' && this.options.connector) {
        await this.options.connector.enqueue(db, {
          kind: 'invoice.recheck', work_id: `work-${randomUUID()}`, attempt_id: `att-${randomUUID()}`,
          lab_id: labId, action_id: actionId, org_id: parsed.org,
          invoice_name: targetName, peer_ref: request.peer_ref, peer_name: peer.name,
          expected_state: 'held',
        });
      }
      return saved;
    });
  }

  // Record the independent native recheck readback performed by the connector's
  // read-only billing identity. It can confirm or question the hold; it never
  // mutates the native invoice or the original decision.
  async completeRemoteRecheck(labId: string, actionId: string, receipt: RecheckReceipt): Promise<View> {
    if (!Value.Check(RecheckReceiptContract, receipt)) throw new Rejection(422, 'invalid_remote_receipt');
    return this.tx(async (db) => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.status !== 'executed' && row.status !== 'partial' && row.status !== 'needs_investigation') return row.view;
      const request = row.view.request;
      const billing = configStaff(this.config, 'billing');
      const financeId = this.finance.erp_account?.erp_user_id;
      const targetName = request.target_names[0]!;
      const target = row.view.targets.find((item) => item.invoice_name === targetName);
      const protection = row.view.protection;
      const protectionTarget = protection?.targets.find((item) => item.invoice_name === targetName);
      const peer = parseTargetRef(request.peer_ref);
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const prior = row.view.recheck;
      // Targeted edited-hold conflicts are completed only by the distinct
      // invoice.edited_recheck receipt. An ordinary recheck receipt never
      // mutates an unresolved edited conflict; it returns the stored view.
      if (this.editedConflictTarget(row.view)) return row.view;
      const closeUnknownUntil = prior.unknown_since && prior.unknown_until === null ? at : prior.unknown_until;
      // A check at or after the stored deadline is the scheduled next-transition
      // check, so a clean readback advances the deadline by one interval.
      const due = Date.parse(at) >= Date.parse(request.recheck_at);
      const nextAt = due
        ? new Date(Date.parse(at) + RECHECK_INTERVAL_MS).toISOString() : request.recheck_at;
      const readerOk = receipt.outcome === 'checked' &&
        receipt.reader_user_id === billing.erp_account?.erp_user_id &&
        receipt.invoice !== null && receipt.peer !== null;
      // Confirmation comes from the validated action readback result as well as
      // the distinct billing-reader receipt; raw on_hold booleans are not enough.
      const readbackOk = target !== undefined &&
        (target.outcome === 'held' || target.outcome === 'held_from_readback') &&
        target.after !== null &&
        protectionTarget !== undefined &&
        protectionTarget.held && protectionTarget.attributed_to_actor &&
        protectionTarget.outstanding_unchanged &&
        protectionTarget.readback.modified_by === financeId &&
        heldInvoice(this.siteId, this.workflow, protectionTarget.readback);
      const invoiceOk = readerOk && readbackOk && target!.after !== null &&
        heldInvoice(this.siteId, this.workflow, receipt.invoice!) &&
        receipt.invoice!.name === targetName &&
        sameInvoiceContent(target!.after!, receipt.invoice!) &&
        sameInvoiceContent(protectionTarget!.readback, receipt.invoice!);
      const peerOk = readerOk && invoiceOk && receipt.peer !== null &&
        protection?.peer_readback != null &&
        protection.peer_unpaid_payable === true &&
        sameInvoiceContent(protection.peer_readback, receipt.peer) &&
        payableKeep(this.siteId, this.workflow, receipt.peer) &&
        peer !== null && receipt.peer.name === peer.name &&
        !request.target_names.includes(receipt.peer.name);
      const confirmed = readerOk && invoiceOk && peerOk;
      const recordDueRun = async (saved: View, notificationId: string | null): Promise<void> => {
        if (!due) return;
        await db.query(`
          INSERT INTO p08_recheck_runs(lab_id,run_id,action_id,trigger,result,notification_id,recorded_at)
          VALUES ($1,$2,$3,'due',$4::jsonb,$5,$6)`, [
          labId, randomUUID(), row.action_id, JSON.stringify(saved), notificationId, saved.updated_at,
        ]);
      };

      if (confirmed) {
        const view = this.nextView(row, {
          recheck: recheckRecord(nextAt, 'held',
            'Independent native readback by the lab billing reader confirmed the hold and the legitimate peer remained unpaid and payable.', {
              last_checked_at: at, last_confirmed_at: at,
              unknown_since: prior.unknown_since, unknown_until: closeUnknownUntil, conflict: prior.conflict,
            }),
        });
        const saved = await this.saveLocked(db, row, view);
        await recordDueRun(saved, null);
        if (this.options.connector && peer) {
          const { rows: [evidence] } = await db.query<{ native_id: string }>(`
            SELECT o.native_id FROM cases c
            JOIN observations o ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
            WHERE c.lab_id=$1 AND c.case_id=$2::uuid`, [labId, row.case_id]);
          const ticket = evidence ? /^ticket-(\d+)$/.exec(evidence.native_id) : null;
          if (ticket) {
            const ticketId = Number(ticket[1]);
            // One deterministic reply work item per action. A repeated or
            // redelivered confirmation never queues a second customer promise,
            // and an active, begun, completed or uncertain reply is never
            // duplicated or retried. Only reply attempts the server refused
            // before they began (terminal refused with no begun time and no
            // receipt) may be followed by one new attempt here, keeping the
            // refused history and using its own deterministic work id. The new
            // attempt is authorized again at begin against the fresh recheck
            // confirmation, action readback, ticket and organization.
            const { rows: replyWorks } = await db.query<{
              work_id: string; status: string; begun_at: Date | null; receipt: unknown;
            }>(`SELECT work_id, status, begun_at, receipt FROM hosted_connector_work
                WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'
                ORDER BY created_at, work_id`, [labId, actionId]);
            const unbegunRefusalOnly = replyWorks.length === 0 ||
              replyWorks.every((item) => item.status === 'refused' &&
                item.begun_at === null && item.receipt === null);
            if (unbegunRefusalOnly) {
              const workId = replyWorks.length === 0
                ? `work-reply-${actionId}`
                : `work-reply-${actionId}-r${replyWorks.length + 1}`;
              await this.options.connector.enqueue(db, {
                kind: 'ticket.reply', work_id: workId, attempt_id: `att-${randomUUID()}`,
                lab_id: labId, action_id: actionId, case_id: row.case_id, org_id: peer.org,
                ticket_id: ticketId,
                body: `We have placed a temporary hold on invoice ${targetName} while our team reviews your dispute. No payment will be released while the review is open. We will follow up once the review is complete.`,
              });
            }
          }
        }
        return saved;
      }

      // A later native change to the confirmed invoice or its peer is a
      // protection lapse: record the conflict and notify the owner. A readback
      // that cannot show a later revision stays unknown instead.
      if (readerOk && readbackOk && target!.after !== null && receipt.invoice !== null) {
        const baselineInvoice = target!.after!;
        const currentInvoice = receipt.invoice;
        let conflict: RecheckConflict | null = null;
        if (!invoiceOk) {
          const later = Date.parse(currentInvoice.modified_at) > Date.parse(baselineInvoice.modified_at);
          if (later) {
            const releasedByFinance = releasedInvoice(this.siteId, this.workflow, currentInvoice) &&
              currentInvoice.supplier === baselineInvoice.supplier &&
              currentInvoice.bill_no === baselineInvoice.bill_no &&
              currentInvoice.grand_total === baselineInvoice.grand_total &&
              currentInvoice.outstanding_amount === baselineInvoice.outstanding_amount &&
              currentInvoice.is_return === baselineInvoice.is_return &&
              currentInvoice.is_paid === baselineInvoice.is_paid &&
              currentInvoice.modified_at !== baselineInvoice.modified_at;
            const kind: RecheckConflict['kind'] = currentInvoice.is_paid ||
              currentInvoice.status.toLowerCase() === 'paid' ? 'paid'
              : releasedByFinance ? 'released_by_finance' : 'edited';
            conflict = {
              kind, appeared_at: currentInvoice.modified_at, observed_at: at,
              previous_readback: baselineInvoice, current_readback: currentInvoice,
              detail: (`Native invoice changed after confirmation (${kind}); previous revision ${baselineInvoice.modified_at}, current ${currentInvoice.modified_at} by ${currentInvoice.modified_by}.`).slice(0, 300),
            };
          }
        } else if (!peerOk && receipt.peer !== null && protection?.peer_readback != null &&
            Date.parse(receipt.peer.modified_at) > Date.parse(protection.peer_readback.modified_at)) {
          conflict = {
            kind: 'edited', appeared_at: receipt.peer.modified_at, observed_at: at,
            previous_readback: protection.peer_readback, current_readback: receipt.peer,
            detail: (`Legitimate peer invoice ${receipt.peer.name} changed natively after the hold; protection may have lapsed.`).slice(0, 300),
          };
        }
        if (conflict) {
          if (prior.last_result === 'conflict' && prior.conflict !== null) return row.view;
          const view = this.nextView(row, {
            status: 'needs_investigation', reason: conflict.kind,
            recheck: recheckRecord(nextAt, 'conflict',
              `Native contradiction (${conflict.kind}) appeared at ${conflict.appeared_at}, observed at ${at}; no new write was sent.`, {
                last_checked_at: at, last_confirmed_at: prior.last_confirmed_at,
                unknown_since: prior.unknown_since, unknown_until: closeUnknownUntil,
                conflict,
              }),
          });
          const saved = await this.saveLocked(db, row, view);
          const notificationId = randomUUID();
          const payload = {
            v: '1.0', kind: 'protection_lapsed', lab_id: labId, case_id: row.case_id,
            action_id: row.action_id, recipient_role: 'owner', trigger: 'due',
            capability: row.capability, target_ref: row.target_ref,
            previous_status: row.status, status: saved.status, reason: saved.reason,
            conflict, observed_at: at, recorded_at: saved.updated_at,
          };
          await db.query(`
            INSERT INTO p08_owner_notifications(
              lab_id,notification_id,case_id,action_id,kind,recipient_role,payload,recorded_at)
            VALUES ($1,$2::uuid,$3::uuid,$4,'protection_lapsed','owner',$5::jsonb,$6)`, [
            labId, notificationId, row.case_id, row.action_id, JSON.stringify(payload), saved.updated_at,
          ]);
          await recordDueRun(saved, notificationId);
          return saved;
        }
      }

      const view = this.nextView(row, {
        recheck: recheckRecord(nextAt, 'unknown',
          'Independent native recheck did not confirm the expected hold and payable peer; no customer reply is queued and the recorded effect stays unchanged.', {
            last_checked_at: at, last_confirmed_at: prior.last_confirmed_at,
            unknown_since: prior.unknown_since ?? at, unknown_until: null, conflict: prior.conflict,
          }),
      });
      const saved = await this.saveLocked(db, row, view);
      await recordDueRun(saved, null);
      return saved;
    });
  }

  // Record the targeted read-only recheck for an unresolved edited-hold
  // conflict performed by the connector's read-only billing identity. It reads
  // only the exact conflict invoice (never a peer), preserves the original
  // conflict, status, reason and history, never confirms a hold, queues no
  // customer reply or owner notification, and advances only next_at plus
  // edited_recheck.
  async completeRemoteEditedRecheck(
    labId: string, actionId: string, receipt: EditedRecheckReceipt,
  ): Promise<View> {
    if (!Value.Check(EditedRecheckReceiptContract, receipt)) {
      throw new Rejection(422, 'invalid_remote_receipt');
    }
    return this.tx(async (db) => {
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.status !== 'needs_investigation') return row.view;
      const edited = this.editedConflictTarget(row.view);
      if (!edited) return row.view;
      const request = row.view.request;
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const billingId = configStaff(this.config, 'billing').erp_account?.erp_user_id;
      const due = Date.parse(at) >= Date.parse(request.recheck_at);
      const nextAt = new Date(Date.parse(at) + RECHECK_INTERVAL_MS).toISOString();
      const readerOk = receipt.outcome === 'checked' &&
        receipt.reader_user_id === billingId &&
        receipt.invoice !== null;
      const read: EditedRecheckRead = readerOk
        ? { ok: true, obs: receipt.invoice! }
        : {
            ok: false,
            code: receipt.outcome !== 'checked'
              ? (receipt.detail ?? 'read_unavailable')
              : (receipt.reader_user_id !== billingId ? 'reader_mismatch' : 'invoice_missing'),
          };
      const evaluated: EditedRecheck = edited.isTarget
        ? evaluateEditedRecheck({
            labId, orgId: edited.orgId, invoiceName: edited.invoiceName,
            workflow: this.workflow, conflict: edited.conflict, checkedAt: at, read,
          })
        : {
            checked_at: at, outcome: 'mismatched', lab_id: row.view.lab_id,
            org_id: edited.orgId, invoice_name: edited.invoiceName,
            observed_at: null, readback: null,
            detail: `Conflict invoice ${edited.invoiceName} is not a held target of this action; a replacement hold is not allowed.`.slice(0, 300),
          };
      const view = this.nextView(row, {
        recheck: this.targetedRecheckRecord(row.view, evaluated, nextAt),
      });
      const saved = await this.saveLocked(db, row, view);
      if (due) {
        await db.query(`
          INSERT INTO p08_recheck_runs(lab_id,run_id,action_id,trigger,result,notification_id,recorded_at)
          VALUES ($1,$2,$3,'due',$4::jsonb,NULL,$5)`, [
          labId, randomUUID(), row.action_id, JSON.stringify(saved), saved.updated_at,
        ]);
      }
      return saved;
    });
  }

  private async dispatchReleaseApproved(
    labId: string, actionId: string, gateRow: ActionRow,
  ): Promise<View> {
    const request = gateRow.view.request;
    const holdActionId = request.hold_action_id;
    if (!holdActionId) return this.refuseAction(labId, actionId, 'invalid_action_request');
    const target = parseTargetRef(request.target_ref);
    const peer = parseTargetRef(request.peer_ref);
    if (!target || !peer) return this.refuseAction(labId, actionId, 'invalid_action_request');
    const targetName = request.target_names[0]!;
    const token = this.options.credentials.erpToken(this.finance.staff);
    if (!token) return this.refuseAction(labId, actionId, 'credential_unavailable');
    const verified = await this.verifyFinance(token);
    if (!verified.ok) return this.refuseAction(labId, actionId, verified.code);
    const erpUserId = verified.userId;

    const holdRow = await this.tx((db) => this.actionRow(db, labId, holdActionId));
    let holdTarget: TargetResult | undefined;
    if (holdRow) {
      if (!Value.Check(ActionView, holdRow.view)) throw new Error('invalid_action_view');
      holdTarget = holdRow.view.targets.find((item) =>
        item.target_ref === request.target_ref && item.invoice_name === targetName);
    }
    const holdIsOurs = holdRow !== undefined && holdRow.case_id === gateRow.case_id &&
      (holdRow.view.request.capability === 'bill.hold' ||
        holdRow.view.request.capability === 'bill.batch_hold') &&
      (holdRow.status === 'executed' || holdRow.status === 'partial') &&
      holdTarget !== undefined && holdTarget.after !== null &&
      (holdTarget.outcome === 'held' || holdTarget.outcome === 'held_from_readback') &&
      holdTarget.workflow_action === this.workflow.action &&
      holdTarget.after.modified_by === erpUserId &&
      heldInvoice(this.siteId, this.workflow, holdTarget.after);

    const heldDraft = await this.readInvoice(token, targetName);
    if (!heldDraft.ok) return this.refuseAction(labId, actionId, heldDraft.code);
    const heldBefore = heldDraft.obs;
    if (heldBefore.modified_at !== request.expected_target_revision) {
      return this.refuseAction(labId, actionId, 'target_revision_stale',
        'expected_target_revision_matches_no_current_invoice', [
          targetResult(request.target_ref, targetName, request.expected_target_revision,
            'ineligible', heldBefore, null, 'target_revision_stale'),
        ]);
    }
    if (!holdIsOurs || !holdTarget || !holdTarget.after) {
      return this.refuseAction(labId, actionId, 'hold_not_ours',
        'target_is_not_a_hold_this_system_placed', [
          targetResult(request.target_ref, targetName, request.expected_target_revision,
            'ineligible', heldBefore, null, 'hold_not_ours'),
        ]);
    }
    if (!heldInvoice(this.siteId, this.workflow, heldBefore)) {
      return this.refuseAction(labId, actionId, 'invoice_not_held',
        'target_is_not_currently_held', [
          targetResult(request.target_ref, targetName, request.expected_target_revision,
            'ineligible', heldBefore, null, 'invoice_not_held'),
        ]);
    }
    if (!sameInvoiceContent(holdTarget.after, heldBefore)) {
      return this.refuseAction(labId, actionId, 'hold_not_ours',
        'invoice_changed_since_this_system_placed_the_hold', [
          targetResult(request.target_ref, targetName, request.expected_target_revision,
            'ineligible', heldBefore, null, 'hold_not_ours'),
        ]);
    }
    const peerDraft = await this.readInvoice(token, peer.name);
    if (!peerDraft.ok) return this.refuseAction(labId, actionId, peerDraft.code, 'peer_read_failed');
    const peerBefore = peerDraft.obs;
    if (request.target_names.includes(peer.name) ||
        !payableKeep(this.siteId, this.workflow, peerBefore)) {
      return this.refuseAction(labId, actionId, 'peer_unavailable', 'legitimate_peer_not_payable', [
        targetResult(request.target_ref, targetName, request.expected_target_revision,
          'ineligible', heldBefore, null, 'peer_unavailable'),
      ]);
    }
    const authorization = gateRow.view.authorization;
    if (!authorization || authorization.kind !== 'operator_decision')
      return this.refuseAction(labId, actionId, 'authorization_missing');

    const prepared = await this.tx(async (db): Promise<
      { kind: 'done'; view: View } | { kind: 'prepared'; view: View }
    > => {
      const row2 = await this.actionRow(db, labId, actionId, true);
      if (!row2) throw new Rejection(404, 'action_not_found');
      if (row2.status !== 'requested') return { kind: 'done', view: row2.view };
      const at = this.now();
      const intent: ActionWriteIntent = {
        kind: 'release', operator_request_id: authorization.request_id,
        hold_action_id: holdActionId,
        targets: [{
          target_ref: request.target_ref, invoice_name: targetName,
          before: heldBefore, approval_ref: null,
        }],
        peer_ref: request.peer_ref, peer_before: peerBefore, created_at: at,
      };
      const view = this.nextView(row2, {
        status: 'dispatching', reason: null, refused: null,
        authorization,
        targets: [targetResult(request.target_ref, targetName, request.expected_target_revision,
          'not_attempted', heldBefore, null, null, null, null)],
        protection: null, release: null, impact: null, interruption: null, recovery: null,
      });
      const saved = await this.saveLocked(db, row2, view, intent);
      return { kind: 'prepared', view: saved };
    });
    if (prepared.kind === 'done') return prepared.view;

    try {
    if (this.options.afterWriteIntent) await this.options.afterWriteIntent(prepared.view);

    let applyKind: 'ok' | 'unknown' | 'denied' | 'rejected' = 'ok';
    try {
      await this.frappe.applyWorkflow(token, targetName, this.workflow.release_action);
    } catch (error) {
      applyKind = this.applyFailureKind(error);
    }
    if (this.options.afterNativeCall) await this.options.afterNativeCall(prepared.view);
    const afterDraft = await this.readInvoice(token, targetName);
    const peerAfterDraft = await this.readInvoice(token, peer.name);
    const targetAfter = afterDraft.ok ? afterDraft.obs : null;
    const peerAfter = peerAfterDraft.ok ? peerAfterDraft.obs : null;

    return await this.tx(async (db) => {
      const row3 = await this.actionRow(db, labId, actionId, true);
      if (!row3) throw new Rejection(404, 'action_not_found');
      if (row3.status !== 'dispatching') return row3.view;
      const at = this.now();
      const priorRecheck = row3.view.recheck;
      const closeUnknownUntil = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? at : priorRecheck.unknown_until;
      const openUnknownSince = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? priorRecheck.unknown_since : at;
      let outcome: TargetOutcome = 'unknown';
      let detail: string | null = null;
      let workflowAction: string | null = null;
      let completedAt: string | null = null;
      let status: ActionStatus = 'needs_investigation';
      let reason: string | null = null;
      let refused: RefusalRecord | null = null;
      let release: ReleaseCheck | null = null;
      let impact: ImpactRecord | null = null;
      let recheck: RecheckRecord = recheckRecord(request.recheck_at, 'unknown',
        'Readback did not confirm the expected release; do not infer success from dispatch.', {
          last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
          unknown_since: openUnknownSince, unknown_until: null, conflict: priorRecheck.conflict,
        });
      const outstandingUnchanged = targetAfter !== null &&
        targetAfter.supplier === heldBefore.supplier && targetAfter.bill_no === heldBefore.bill_no &&
        targetAfter.grand_total === heldBefore.grand_total &&
        targetAfter.outstanding_amount === heldBefore.outstanding_amount &&
        targetAfter.is_return === heldBefore.is_return && targetAfter.is_paid === heldBefore.is_paid;
      const releasedPred = targetAfter !== null &&
        releasedInvoice(this.siteId, this.workflow, targetAfter);
      const attributed = targetAfter !== null && targetAfter.modified_by === erpUserId &&
        targetAfter.modified_at !== heldBefore.modified_at &&
        targetAfter.modified_local !== heldBefore.modified_local;
      const targetConfirmed = targetAfter !== null &&
        releaseMatches(this.siteId, this.workflow, heldBefore, targetAfter, erpUserId);
      const peerUntouched = peerAfter !== null && sameInvoiceContent(peerBefore, peerAfter) &&
        payableKeep(this.siteId, this.workflow, peerAfter) &&
        !request.target_names.includes(peerAfter.name);
      if (targetAfter) {
        release = {
          checked_at: at, target_ref: request.target_ref, invoice_name: targetName,
          hold_action_id: holdActionId, released: releasedPred, on_hold: targetAfter.on_hold,
          workflow_state: targetAfter.workflow_state, outstanding_unchanged: outstandingUnchanged,
          attributed_to_actor: attributed, readback: targetAfter,
          peer_ref: request.peer_ref, peer_readback: peerAfter,
          peer_untouched: peerUntouched, confirmed: targetConfirmed && peerUntouched,
        };
      }
      if (!targetAfter) {
        if (applyKind === 'denied' || applyKind === 'rejected') {
          outcome = applyKind;
          detail = applyKind === 'denied' ? 'native_denied' : 'native_rejected';
          status = 'refused';
          reason = detail;
          refused = { at, code: reason, detail: null };
          recheck = recheckRecord(request.recheck_at, 'not_released',
            'Native workflow refused the release and readback was unavailable; no release is claimed.', {
              last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
              unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
              conflict: priorRecheck.conflict,
            });
        } else {
          outcome = 'unknown';
          detail = applyKind === 'unknown' ? 'apply_result_unknown_readback_failed' : 'readback_unavailable';
          status = 'needs_investigation';
          reason = detail;
          recheck = recheckRecord(request.recheck_at, 'unknown',
            'Readback unavailable after release dispatch; the state is unknown, not a failed change. Do not infer success from a command acknowledgement.', {
              last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
              unknown_since: openUnknownSince, unknown_until: null, conflict: priorRecheck.conflict,
            });
        }
      } else if (targetConfirmed && peerUntouched) {
        outcome = applyKind === 'ok' ? 'released' : 'released_from_readback';
        detail = applyKind === 'unknown' ? 'recovered_from_readback'
          : (applyKind === 'ok' ? null
            : (applyKind === 'denied' ? 'native_denied_readback_released' : 'native_rejected_readback_released'));
        workflowAction = this.workflow.release_action;
        completedAt = at;
        status = 'executed';
        reason = null;
        refused = null;
        impact = {
          recorded_at: at, summary: request.impact,
          affected_target_refs: [request.target_ref],
          peer_ref: request.peer_ref, peer_state: 'unpaid_and_payable',
          business_health: 'healthy',
        };
        recheck = recheckRecord(request.recheck_at, 'released',
          'Release confirmed only by independent native readback with the peer untouched; a bounded recheck worker may check it when due.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (targetConfirmed && !peerUntouched) {
        outcome = applyKind === 'ok' ? 'released' : 'released_from_readback';
        detail = peerAfter === null ? 'peer_readback_failed' : 'peer_not_payable';
        workflowAction = this.workflow.release_action;
        completedAt = at;
        status = 'needs_investigation';
        reason = detail;
        impact = {
          recorded_at: at, summary: request.impact,
          affected_target_refs: [request.target_ref],
          peer_ref: request.peer_ref,
          peer_state: peerAfter === null ? 'unknown' : 'unavailable',
          business_health: 'unknown',
        };
        recheck = recheckRecord(request.recheck_at, 'released',
          'Target release readback was confirmed but the legitimate peer was not confirmed untouched; investigate.', {
            last_checked_at: at, last_confirmed_at: at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else if (applyKind === 'denied' || applyKind === 'rejected') {
        outcome = applyKind;
        detail = applyKind === 'denied' ? 'native_denied' : 'native_rejected';
        status = 'refused';
        reason = detail;
        refused = { at, code: detail, detail: null };
        recheck = recheckRecord(request.recheck_at, 'not_released',
          'Native workflow refused the release and fresh readback did not confirm the invoice released.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      } else {
        outcome = 'unknown';
        detail = applyKind === 'unknown' ? 'apply_result_unknown_readback_unchanged' : 'readback_mismatch';
        status = 'needs_investigation';
        reason = detail;
        recheck = recheckRecord(request.recheck_at, 'not_released',
          'Readback did not confirm the invoice released from the hold this system placed; no release claim is recorded.', {
            last_checked_at: at, last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
            conflict: priorRecheck.conflict,
          });
      }
      const finalView = this.nextView(row3, {
        status, reason: reason && CODE_PATTERN.test(reason) ? reason : null,
        targets: [targetResult(request.target_ref, targetName, request.expected_target_revision,
          outcome, heldBefore, targetAfter, detail, workflowAction, completedAt)],
        protection: null, release, impact, refused, interruption: null, recovery: null, recheck,
      });
      return this.saveLocked(db, row3, finalView, null);
    });
    } catch (error) {
      try {
        await this.markWorkerLost(labId, actionId);
      } catch (markerError) {
        throw new AggregateError([error, markerError],
          'release dispatch failed after write intent and worker-lost state could not be recorded');
      }
      throw error;
    }
  }

  private async readRecheckFresh(view: View): Promise<{
    readFailure: string | null;
    fresh: Array<{ item: TargetResult; current: InvoiceObservation }>;
    peerFresh: InvoiceObservation | null;
  }> {
    const request = view.request;
    const token = this.options.credentials.erpToken(this.finance.staff);
    let readFailure: string | null = token ? null : 'credential_unavailable';
    if (token && !readFailure) {
      const verified = await this.verifyFinance(token);
      if (!verified.ok) readFailure = verified.code;
    }
    const fresh: Array<{ item: TargetResult; current: InvoiceObservation }> = [];
    let peerFresh: InvoiceObservation | null = null;
    if (!readFailure && token) {
      for (const item of view.targets) {
        if (!isConfirmedTarget(item)) continue;
        const draft = await this.readInvoice(token, item.invoice_name);
        if (!draft.ok) { readFailure = draft.code; break; }
        fresh.push({ item, current: draft.obs });
      }
      if (!readFailure) {
        const peerRef = parseTargetRef(request.peer_ref);
        if (!peerRef) readFailure = 'invalid_action_request';
        else {
          const peerDraft = await this.readInvoice(token, peerRef.name);
          if (!peerDraft.ok) readFailure = peerDraft.code;
          else peerFresh = peerDraft.obs;
        }
      }
    }
    return { readFailure, fresh, peerFresh };
  }

  // Shared by the member recheck route and the bounded single-run worker. It compares fresh native
  // readback with the confirmed baseline and never sends a native write.
  private buildRecheckResult(
    view: View, isHold: boolean, confirmedCount: number,
    read: {
      readFailure: string | null;
      fresh: Array<{ item: TargetResult; current: InvoiceObservation }>;
      peerFresh: InvoiceObservation | null;
    },
    at: string, nextAt: string,
  ): { status: ActionStatus; reason: string | null; recheck: RecheckRecord; conflict: RecheckConflict | null } {
    const request = view.request;
    const priorRecheck = view.recheck;
    const closeUnknownUntil = priorRecheck.unknown_since && priorRecheck.unknown_until === null
      ? at : priorRecheck.unknown_until;
    const openUnknownSince = priorRecheck.unknown_since && priorRecheck.unknown_until === null
      ? priorRecheck.unknown_since : at;
    const expectedResult: 'held' | 'released' = isHold ? 'held' : 'released';
    if (read.readFailure) {
      return {
        status: 'needs_investigation',
        reason: 'recheck_unknown',
        recheck: recheckRecord(nextAt, 'unknown',
          `Native recheck readback was unavailable (${read.readFailure}); current state is unknown, not a failed change. Uncertainty period preserved.`, {
            last_checked_at: at,
            last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: openUnknownSince,
            unknown_until: null,
            conflict: priorRecheck.conflict,
          }),
        conflict: null,
      };
    }
    let firstConflict: RecheckConflict | null = null;
    let allStill = read.fresh.length === confirmedCount;
    for (const entry of read.fresh) {
      const baseline = entry.item.after!;
      const current = entry.current;
      const still = sameInvoiceContent(baseline, current) &&
        (isHold
          ? heldInvoice(this.siteId, this.workflow, current)
          : releasedInvoice(this.siteId, this.workflow, current));
      if (still) continue;
      allStill = false;
      if (firstConflict) continue;
      let kind: RecheckConflict['kind'] = 'edited';
      if (current.is_paid || current.status.toLowerCase() === 'paid') kind = 'paid';
      else if (isHold && releasedInvoice(this.siteId, this.workflow, current) &&
        current.supplier === baseline.supplier && current.bill_no === baseline.bill_no &&
        current.grand_total === baseline.grand_total &&
        current.outstanding_amount === baseline.outstanding_amount &&
        current.is_return === baseline.is_return && current.is_paid === baseline.is_paid &&
        current.modified_at !== baseline.modified_at) {
        kind = 'released_by_finance';
      }
      const detail = (`Native invoice changed after confirmation (${kind}); previous revision ${baseline.modified_at}, current ${current.modified_at} by ${current.modified_by}.`).slice(0, 300);
      firstConflict = {
        kind, appeared_at: current.modified_at, observed_at: at,
        previous_readback: baseline, current_readback: current, detail,
      };
    }
    const peerRef = parseTargetRef(request.peer_ref);
    const peerExpected = view.release?.peer_readback ?? view.protection?.peer_readback ?? null;
    if (!firstConflict && allStill && read.peerFresh && peerRef) {
      const peerChanged = peerExpected === null
        ? !payableKeep(this.siteId, this.workflow, read.peerFresh)
        : (!sameInvoiceContent(peerExpected, read.peerFresh) ||
          !payableKeep(this.siteId, this.workflow, read.peerFresh));
      if (peerChanged) {
        const first = read.fresh[0]!;
        firstConflict = {
          kind: 'edited',
          appeared_at: read.peerFresh.modified_at,
          observed_at: at,
          previous_readback: peerExpected ?? first.item.after!,
          current_readback: read.peerFresh,
          detail: (`Legitimate peer invoice ${peerRef.name} changed natively after the hold; protection may have lapsed.`).slice(0, 300),
        };
        allStill = false;
      }
    }
    if (firstConflict) {
      return {
        status: 'needs_investigation',
        reason: firstConflict.kind,
        recheck: recheckRecord(nextAt, 'conflict',
          `Native contradiction (${firstConflict.kind}) appeared at ${firstConflict.appeared_at}, observed at ${at}; no new write was sent.`, {
            last_checked_at: at,
            last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: priorRecheck.unknown_since,
            unknown_until: closeUnknownUntil,
            conflict: firstConflict,
          }),
        conflict: firstConflict,
      };
    }
    return {
      status: view.reason === 'recheck_unknown' ? 'executed' : view.status,
      reason: view.reason === 'recheck_unknown' ? null : view.reason,
      recheck: recheckRecord(nextAt, expectedResult,
        isHold
          ? 'Recheck confirmed the hold is still in place; no new write was sent.'
          : 'Recheck confirmed the release is still in place; no new write was sent.', {
          last_checked_at: at,
          last_confirmed_at: at,
          unknown_since: priorRecheck.unknown_since,
          unknown_until: closeUnknownUntil,
          conflict: null,
        }),
      conflict: null,
    };
  }

  async recheckAction(actor: Member, actionId: string, input: unknown): Promise<View> {
    if (typeof actionId !== 'string' || !ID_PATTERN.test(actionId) ||
        !Value.Check(RecheckInput, input)) {
      throw new Rejection(422, 'invalid_recheck');
    }
    const prepared = await this.tx(async (db): Promise<
      | { replay: true; view: View }
      | {
          replay: false; mode: 'standard'; revision: number; view: View;
          isHold: boolean; confirmedCount: number;
        }
      | {
          replay: false; mode: 'edited'; revision: number; view: View;
          orgId: string; invoiceName: string; isTarget: boolean; conflict: RecheckConflict;
        }
    > => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<{ action_id: string; matches: boolean; result: unknown }>(`
        SELECT action_id, request = $4::jsonb AS matches, result FROM p08_action_rechecks
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.action_id !== actionId)
          throw new Rejection(409, 'request_conflict');
        if (!Value.Check(ActionView, prior.result)) throw new Error('invalid_action_view');
        return { replay: true, view: prior.result };
      }
      const row = await this.actionRow(db, actor.labId, actionId);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      const view = row.view;
      const confirmed = view.targets.filter((item) => item.after !== null &&
        (item.outcome === 'held' || item.outcome === 'held_from_readback' ||
          item.outcome === 'released' || item.outcome === 'released_from_readback'));
      const isHold = view.request.capability === 'bill.hold' ||
        view.request.capability === 'bill.batch_hold';
      if ((view.status !== 'executed' && view.status !== 'partial' &&
          view.status !== 'needs_investigation' && view.status !== 'unknown') ||
          confirmed.length === 0) {
        throw new Rejection(409, 'action_not_recheckable');
      }
      const edited = this.editedConflictTarget(view);
      if (edited) {
        return {
          replay: false, mode: 'edited', revision: row.revision, view,
          orgId: edited.orgId, invoiceName: edited.invoiceName,
          isTarget: edited.isTarget, conflict: edited.conflict,
        };
      }
      return {
        replay: false, mode: 'standard', revision: row.revision, view,
        isHold, confirmedCount: confirmed.length,
      };
    });
    if (prepared.replay) return prepared.view;

    const view = prepared.view;
    if (prepared.mode === 'edited') {
      // A targeted read-only recheck reads only the exact conflict invoice, and
      // only when that invoice is a requested target of this hold action. A
      // peer-edited conflict stays blocking without any native read.
      const read: EditedRecheckRead = prepared.isTarget
        ? await this.readEditedInvoiceFresh(prepared.invoiceName)
        : { ok: false, code: 'conflict_invoice_not_held_target' };
      const at = this.now();
      if (!isUtc(at)) throw new Error('invalid_clock');
      const evaluated: EditedRecheck = prepared.isTarget
        ? evaluateEditedRecheck({
            labId: view.lab_id, orgId: prepared.orgId, invoiceName: prepared.invoiceName,
            workflow: this.workflow, conflict: prepared.conflict, checkedAt: at, read,
          })
        : {
            checked_at: at, outcome: 'mismatched', lab_id: view.lab_id,
            org_id: prepared.orgId, invoice_name: prepared.invoiceName,
            observed_at: null, readback: null,
            detail: `Conflict invoice ${prepared.invoiceName} is not a held target of this action; a replacement hold is not allowed.`.slice(0, 300),
          };
      const nextAt = new Date(Date.parse(at) + RECHECK_INTERVAL_MS).toISOString();
      return this.tx(async (db) => {
        const row = await this.actionRow(db, actor.labId, actionId, true);
        if (!row) throw new Rejection(404, 'action_not_found');
        if (row.revision !== prepared.revision)
          throw new Rejection(409, 'action_revision_conflict');
        const saved = this.nextView(row, {
          recheck: this.targetedRecheckRecord(row.view, evaluated, nextAt),
        });
        await this.saveLocked(db, row, saved);
        await db.query(`
          INSERT INTO p08_action_rechecks(lab_id,principal_id,request_id,action_id,request,result,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
          actor.labId, actor.principalId, input.request_id, actionId, JSON.stringify(input),
          JSON.stringify(saved), saved.updated_at,
        ]);
        return saved;
      });
    }

    const read = await this.readRecheckFresh(view);
    const at = this.now();
    if (!isUtc(at)) throw new Error('invalid_clock');
    const evaluated = this.buildRecheckResult(
      view, prepared.isHold, prepared.confirmedCount, read, at, view.request.recheck_at,
    );

    return this.tx(async (db) => {
      const row = await this.actionRow(db, actor.labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (row.revision !== prepared.revision)
        throw new Rejection(409, 'action_revision_conflict');
      const saved = this.nextView(row, {
        status: evaluated.status,
        reason: evaluated.reason && CODE_PATTERN.test(evaluated.reason) ? evaluated.reason : null,
        recheck: evaluated.recheck,
      });
      await this.saveLocked(db, row, saved);
      await db.query(`
        INSERT INTO p08_action_rechecks(lab_id,principal_id,request_id,action_id,request,result,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        actor.labId, actor.principalId, input.request_id, actionId, JSON.stringify(input),
        JSON.stringify(saved), saved.updated_at,
      ]);
      return saved;
    });
  }

  // Bounded single-run recheck worker for executed/partial holds whose scheduled next check is due
  // or whose candidate grant has expired. It uses the same read/compare rules as recheckAction,
  // takes one row lock per action, never sends a native write, and records an immutable receipt
  // (plus an immutable owner notification on a conflict).
  async recheckDue(options: RecheckWorkerOptions = {}): Promise<RecheckWorkerResult> {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Rejection(422, 'invalid_recheck_options');
    }
    const labId = this.config.lab_id;
    const at = this.now();
    if (!isUtc(at)) throw new Error('invalid_clock');
    const { rows } = await this.pool.query<{
      action_id: string; case_id: string; status: string; next_at: string | null;
      last_checked_at: string | null; grant_valid_until: string | null;
      reason: string | null; conflict_kind: string | null; conflict_name: string | null;
      edited_outcome: string | null; target_names: unknown;
    }>(`
      SELECT a.action_id, a.case_id::text AS case_id, a.status,
             a.view->'recheck'->>'next_at' AS next_at,
             a.view->'recheck'->>'last_checked_at' AS last_checked_at,
             a.view->>'reason' AS reason,
             a.view->'recheck'->'conflict'->>'kind' AS conflict_kind,
             a.view->'recheck'->'conflict'->'current_readback'->>'name' AS conflict_name,
             a.view->'recheck'->'edited_recheck'->>'outcome' AS edited_outcome,
             a.view->'request'->'target_names' AS target_names,
             g.grant_body->>'valid_until' AS grant_valid_until
      FROM p08_actions a
      LEFT JOIN p08_authority_grants g
        ON g.lab_id=a.lab_id AND g.grant_id=a.candidate_grant_id
      WHERE a.lab_id=$1 AND a.capability IN ('bill.hold','bill.batch_hold')
        AND (a.status IN ('executed','partial')
          OR (a.status='needs_investigation' AND a.view->>'reason'='edited'
              AND a.view->'recheck'->'conflict'->>'kind'='edited'))
      ORDER BY a.created_at, a.action_id`, [labId]);
    const atMs = Date.parse(at);
    const due = rows.filter((row) => {
      if (row.status === 'needs_investigation') {
        // Targeted edited-hold rechecks run only for unresolved conflicts whose
        // conflict invoice is one of this action's requested targets. A cleared
        // result or a peer-edited conflict is never selected again.
        if (row.reason !== 'edited' || row.conflict_kind !== 'edited') return false;
        if (row.edited_outcome === 'not_held') return false;
        if (typeof row.conflict_name !== 'string' ||
            !Array.isArray(row.target_names) || !row.target_names.includes(row.conflict_name)) {
          return false;
        }
      } else if (row.status !== 'executed' && row.status !== 'partial') {
        return false;
      }
      const dueByClock = row.next_at !== null && isUtc(row.next_at) &&
        Date.parse(row.next_at) <= atMs;
      const grantUntil = row.grant_valid_until && isUtc(row.grant_valid_until)
        ? Date.parse(row.grant_valid_until) : NaN;
      const expiryUnchecked = Number.isFinite(grantUntil) && grantUntil <= atMs &&
        (row.last_checked_at === null || Date.parse(row.last_checked_at) < grantUntil);
      return dueByClock || expiryUnchecked;
    });
    const runs: RecheckWorkerRun[] = [];
    for (const candidate of due) {
      if (runs.length >= limit) break;
      const run = await this.processDueRecheck(labId, candidate.action_id, at);
      if (run) runs.push(run);
    }
    return { v: '1.0', lab_id: labId, checked_at: at, due: due.length, processed: runs.length, runs };
  }

  private async processDueRecheck(
    labId: string, actionId: string, at: string,
  ): Promise<RecheckWorkerRun | null> {
    return this.tx(async (db) => {
      // One row lock per action serializes concurrent workers. A worker that waited here sees the
      // updated row and skips it, so an immediate repeat run records nothing.
      const row = await this.actionRow(db, labId, actionId, true);
      if (!row) return null;
      if (row.capability !== 'bill.hold' && row.capability !== 'bill.batch_hold') return null;
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      const view = row.view;
      const edited = this.editedConflictTarget(view);
      if (row.status === 'needs_investigation') {
        // Only an unresolved edited conflict on a requested target is eligible;
        // a cleared result or a peer-edited conflict is never processed again.
        if (!edited || !edited.isTarget) return null;
        if (view.recheck.edited_recheck?.outcome === 'not_held') return null;
      } else if (row.status !== 'executed' && row.status !== 'partial') {
        return null;
      }
      const grantRow = row.candidate_grant_id
        ? await this.grantRow(db, labId, row.candidate_grant_id) : undefined;
      const atMs = Date.parse(at);
      const dueByClock = Date.parse(view.recheck.next_at) <= atMs;
      const grantUntil = grantRow ? Date.parse(grantRow.grant_body.valid_until) : NaN;
      const expiryUnchecked = Number.isFinite(grantUntil) && grantUntil <= atMs &&
        (view.recheck.last_checked_at === null || Date.parse(view.recheck.last_checked_at) < grantUntil);
      if (!dueByClock && !expiryUnchecked) return null;
      const trigger: RecheckWorkerTrigger = dueByClock && expiryUnchecked
        ? 'due_and_grant_expired' : (dueByClock ? 'due' : 'grant_expired');
      if (edited) {
        // Targeted read-only recheck for an unresolved edited-hold conflict: read
        // only the exact conflict invoice, keep the original conflict and
        // history, advance only next_at, record an immutable run receipt and
        // send no new owner notification.
        const read = await this.readEditedInvoiceFresh(edited.invoiceName);
        const nextAt = new Date(atMs + RECHECK_INTERVAL_MS).toISOString();
        const evaluated = evaluateEditedRecheck({
          labId, orgId: edited.orgId, invoiceName: edited.invoiceName,
          workflow: this.workflow, conflict: edited.conflict, checkedAt: at, read,
        });
        const saved = this.nextView(row, {
          recheck: this.targetedRecheckRecord(view, evaluated, nextAt),
        });
        await this.saveLocked(db, row, saved);
        const runId = randomUUID();
        await db.query(`
          INSERT INTO p08_recheck_runs(lab_id,run_id,action_id,trigger,result,notification_id,recorded_at)
          VALUES ($1,$2,$3,$4,$5::jsonb,NULL,$6)`, [
          labId, runId, row.action_id, trigger, JSON.stringify(saved), saved.updated_at,
        ]);
        return {
          run_id: runId, action_id: row.action_id, case_id: row.case_id, trigger,
          notification_id: null, view: saved,
        };
      }
      const confirmed = view.targets.filter(isConfirmedTarget);
      if (confirmed.length === 0) return null;
      const read = await this.readRecheckFresh(view);
      const nextAt = new Date(atMs + RECHECK_INTERVAL_MS).toISOString();
      const evaluated = this.buildRecheckResult(view, true, confirmed.length, read, at, nextAt);
      const saved = this.nextView(row, {
        status: evaluated.status,
        reason: evaluated.reason && CODE_PATTERN.test(evaluated.reason) ? evaluated.reason : null,
        recheck: evaluated.recheck,
      });
      await this.saveLocked(db, row, saved);
      let notificationId: string | null = null;
      if (evaluated.conflict) {
        notificationId = randomUUID();
        const payload = {
          v: '1.0', kind: 'protection_lapsed', lab_id: labId, case_id: row.case_id,
          action_id: row.action_id, recipient_role: 'owner', trigger,
          capability: row.capability, target_ref: row.target_ref,
          previous_status: row.status, status: saved.status, reason: saved.reason,
          conflict: evaluated.conflict, observed_at: at, recorded_at: saved.updated_at,
        };
        await db.query(`
          INSERT INTO p08_owner_notifications(
            lab_id,notification_id,case_id,action_id,kind,recipient_role,payload,recorded_at)
          VALUES ($1,$2::uuid,$3::uuid,$4,'protection_lapsed','owner',$5::jsonb,$6)`, [
          labId, notificationId, row.case_id, row.action_id, JSON.stringify(payload), saved.updated_at,
        ]);
      }
      const runId = randomUUID();
      await db.query(`
        INSERT INTO p08_recheck_runs(lab_id,run_id,action_id,trigger,result,notification_id,recorded_at)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)`, [
        labId, runId, row.action_id, trigger, JSON.stringify(saved), notificationId, saved.updated_at,
      ]);
      return {
        run_id: runId, action_id: row.action_id, case_id: row.case_id, trigger,
        notification_id: notificationId, view: saved,
      };
    });
  }

  async recoverAction(actor: Member, actionId: string, input: unknown): Promise<View> {
    if (typeof actionId !== 'string' || !ID_PATTERN.test(actionId) ||
        !Value.Check(RecoveryInput, input)) {
      throw new Rejection(422, 'invalid_recovery');
    }
    const opened = await this.tx(async (db): Promise<
      { kind: 'replay'; view: View } |
      {
        kind: 'ready'; previousStatus: 'dispatching' | 'unknown';
        intent: ActionWriteIntent | null; view: View;
      }
    > => {
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [actor.labId]);
      const record = JSON.stringify(input);
      const { rows: [prior] } = await db.query<{ action_id: string; matches: boolean; result: unknown }>(`
        SELECT action_id, request = $4::jsonb AS matches, result FROM p08_action_recoveries
        WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`, [
        actor.labId, actor.principalId, input.request_id, record,
      ]);
      if (prior) {
        if (!prior.matches || prior.action_id !== actionId)
          throw new Rejection(409, 'request_conflict');
        if (!Value.Check(ActionView, prior.result)) throw new Error('invalid_action_view');
        return { kind: 'replay', view: prior.result };
      }
      const row = await this.actionRow(db, actor.labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      if (row.status !== 'dispatching' && row.status !== 'unknown')
        throw new Rejection(409, 'action_not_recoverable');
      const previousStatus = row.status;
      let baseView = row.view;
      if (row.status === 'dispatching') {
        const at = this.now();
        if (!isUtc(at)) throw new Error('invalid_clock');
        const priorRecheck = row.view.recheck;
        const unknownView = this.nextView(row, {
          status: 'unknown',
          reason: 'worker_lost',
          refused: null,
          recheck: recheckRecord(row.view.request.recheck_at, 'unknown',
            'Write intent was saved and the worker was lost; state is unknown. Recovery rereads the native record and never makes a new attempt automatically.', {
              last_checked_at: null,
              last_confirmed_at: priorRecheck.last_confirmed_at,
              unknown_since: priorRecheck.unknown_since && priorRecheck.unknown_until === null
                ? priorRecheck.unknown_since : at,
              unknown_until: null,
              conflict: priorRecheck.conflict,
            }),
        });
        await this.saveLocked(db, row, unknownView);
        baseView = unknownView;
      }
      return { kind: 'ready', previousStatus, intent: row.write_intent, view: baseView };
    });
    if (opened.kind === 'replay') return opened.view;

    const previousStatus = opened.previousStatus;
    const intent = opened.intent;
    const view = opened.view;
    const request = view.request;
    const isRelease = request.capability === 'bill.release';
    const token = this.options.credentials.erpToken(this.finance.staff);
    let readFailure: string | null = null;
    let erpUserId = this.finance.erp_account!.erp_user_id;
    if (!intent) readFailure = 'write_intent_missing';
    else if (!token) readFailure = 'credential_unavailable';
    else {
      const verified = await this.verifyFinance(token);
      if (!verified.ok) readFailure = verified.code;
      else erpUserId = verified.userId;
    }
    const targetReadbacks: InvoiceObservation[] = [];
    let peerReadback: InvoiceObservation | null = null;
    const reads: Array<{ target: ActionWriteIntent['targets'][number]; after: InvoiceObservation }> = [];
    if (!readFailure && token && intent) {
      for (const target of intent.targets) {
        const draft = await this.readInvoice(token, target.invoice_name);
        if (!draft.ok) { readFailure = draft.code; break; }
        targetReadbacks.push(draft.obs);
        reads.push({ target, after: draft.obs });
      }
      if (!readFailure) {
        const peer = parseTargetRef(intent.peer_ref);
        if (!peer) readFailure = 'invalid_action_request';
        else {
          const peerDraft = await this.readInvoice(token, peer.name);
          if (!peerDraft.ok) readFailure = peerDraft.code;
          else peerReadback = peerDraft.obs;
        }
      }
    }

    return this.tx(async (db) => {
      const row = await this.actionRow(db, actor.labId, actionId, true);
      if (!row) throw new Rejection(404, 'action_not_found');
      if (!Value.Check(ActionView, row.view)) throw new Error('invalid_action_view');
      if (row.status !== 'unknown') return row.view;
      const currentAt = this.now();
      if (!isUtc(currentAt)) throw new Error('invalid_clock');
      const priorRecheck = row.view.recheck;
      const closeUnknownUntil = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? currentAt : priorRecheck.unknown_until;
      const openUnknownSince = priorRecheck.unknown_since && priorRecheck.unknown_until === null
        ? priorRecheck.unknown_since : currentAt;
      let status: ActionStatus = 'unknown';
      let reasonCode: string | null = 'recovery_unconfirmed';
      let finalTargets: TargetResult[] = [];
      let protection: ProtectionRecord | null = null;
      let release: ReleaseCheck | null = null;
      let impact: ImpactRecord | null = null;
      let result: RecoveryRecord['result'] = 'unknown';
      let detailCode = 'readback_unavailable';
      let clearIntent = false;
      let recheck: RecheckRecord;

      if (readFailure || !intent) {
        const failure = readFailure ?? 'write_intent_missing';
        detailCode = CODE_PATTERN.test(failure) ? failure : 'readback_unavailable';
        finalTargets = row.view.targets.map((item) => targetResult(
          item.target_ref, item.invoice_name, item.expected_revision, 'unknown',
          item.before, null, 'recovery_readback_unavailable', null, null,
          item.approval_ref && item.approval_invoice_revision
            ? { ref: item.approval_ref, revision: item.approval_invoice_revision } : null,
        ));
        recheck = recheckRecord(request.recheck_at, 'unknown',
          `Recovery could not reread the native record (${detailCode}); state remains unknown. No new attempt was made.`, {
            last_checked_at: currentAt,
            last_confirmed_at: priorRecheck.last_confirmed_at,
            unknown_since: openUnknownSince,
            unknown_until: null,
            conflict: priorRecheck.conflict,
          });
      } else {
        const matched = reads.map(({ target, after }) => {
          let ok = false;
          if (!isRelease) {
            const outstandingUnchanged = after.outstanding_amount === target.before.outstanding_amount &&
              after.grand_total === target.before.grand_total &&
              after.supplier === target.before.supplier && after.bill_no === target.before.bill_no;
            const attributed = after.modified_by === erpUserId &&
              after.modified_at !== target.before.modified_at &&
              after.modified_local !== target.before.modified_local;
            ok = heldInvoice(this.siteId, this.workflow, after) && outstandingUnchanged && attributed;
          } else {
            ok = releaseMatches(this.siteId, this.workflow, target.before, after, erpUserId);
          }
          return { target, after, confirmed: ok };
        });
        const peerRef = parseTargetRef(intent.peer_ref);
        const peerOk = peerReadback !== null && peerRef !== null &&
          sameInvoiceContent(intent.peer_before, peerReadback) &&
          payableKeep(this.siteId, this.workflow, peerReadback) &&
          !reads.some(({ target }) => target.invoice_name === peerReadback!.name);
        const confirmedCount = matched.filter((item) => item.confirmed).length;
        const allConfirmed = matched.length > 0 && confirmedCount === matched.length;
        const anyConfirmed = confirmedCount > 0;
        if (!isRelease && matched.length > 0) {
          const items: ProtectionItem[] = matched.map(({ target, after }) => ({
            target_ref: target.target_ref, invoice_name: target.invoice_name,
            held: heldInvoice(this.siteId, this.workflow, after), on_hold: after.on_hold,
            workflow_state: after.workflow_state,
            outstanding_unchanged: after.outstanding_amount === target.before.outstanding_amount &&
              after.grand_total === target.before.grand_total &&
              after.supplier === target.before.supplier && after.bill_no === target.before.bill_no,
            attributed_to_actor: after.modified_by === erpUserId &&
              after.modified_at !== target.before.modified_at &&
              after.modified_local !== target.before.modified_local,
            readback: after,
          }));
          protection = {
            checked_at: currentAt, targets: items, peer_ref: request.peer_ref,
            peer_readback: peerReadback, peer_unpaid_payable: peerOk,
            business_health: (allConfirmed && peerOk) ? 'healthy' : 'unknown',
          };
        }
        if (isRelease && matched.length > 0) {
          const holdActionId = intent.hold_action_id ?? request.hold_action_id;
          if (holdActionId) {
            const first = matched[0]!;
            const cur = first.after;
            const base = first.target.before;
            release = {
              checked_at: currentAt, target_ref: first.target.target_ref,
              invoice_name: first.target.invoice_name, hold_action_id: holdActionId,
              released: releasedInvoice(this.siteId, this.workflow, cur), on_hold: cur.on_hold,
              workflow_state: cur.workflow_state,
              outstanding_unchanged: cur.supplier === base.supplier && cur.bill_no === base.bill_no &&
                cur.grand_total === base.grand_total &&
                cur.outstanding_amount === base.outstanding_amount &&
                cur.is_return === base.is_return && cur.is_paid === base.is_paid,
              attributed_to_actor: cur.modified_by === erpUserId &&
                cur.modified_at !== base.modified_at && cur.modified_local !== base.modified_local,
              readback: cur, peer_ref: request.peer_ref, peer_readback: peerReadback,
              peer_untouched: peerOk, confirmed: first.confirmed && peerOk,
            };
          }
        }
        finalTargets = matched.map(({ target, after, confirmed }) => {
          const expectedRevision = row.view.targets.find((item) =>
            item.target_ref === target.target_ref)?.expected_revision ?? request.expected_target_revision;
          const approval = target.approval_ref && target.approval_revision
            ? { ref: target.approval_ref, revision: target.approval_revision } : null;
          return targetResult(
            target.target_ref, target.invoice_name, expectedRevision,
            confirmed
              ? (isRelease ? 'released_from_readback' : 'held_from_readback')
              : 'unknown',
            target.before, after,
            confirmed ? null
              : (isRelease ? 'release_intent_readback_unchanged' : 'hold_intent_readback_unchanged'),
            confirmed ? (isRelease ? this.workflow.release_action : this.workflow.action) : null,
            confirmed ? currentAt : null, approval,
          );
        });
        if (allConfirmed && peerOk) {
          status = 'executed';
          reasonCode = null;
          result = 'confirmed_from_readback';
          detailCode = isRelease ? 'release_intent_readback_matched' : 'hold_intent_readback_matched';
          clearIntent = true;
          impact = {
            recorded_at: currentAt, summary: request.impact,
            affected_target_refs: matched.map(({ target }) => target.target_ref),
            peer_ref: request.peer_ref, peer_state: 'unpaid_and_payable',
            business_health: 'healthy',
          };
          recheck = recheckRecord(request.recheck_at, isRelease ? 'released' : 'held',
            'Recovered from fresh native readback after a lost worker; no new native attempt was made.', {
              last_checked_at: currentAt, last_confirmed_at: currentAt,
              unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
              conflict: priorRecheck.conflict,
            });
        } else if (allConfirmed && !peerOk && !isRelease) {
          status = 'needs_investigation';
          reasonCode = peerReadback === null ? 'peer_readback_failed' : 'peer_not_payable';
          result = 'confirmed_from_readback';
          detailCode = 'hold_intent_readback_peer_not_payable';
          clearIntent = true;
          impact = {
            recorded_at: currentAt, summary: request.impact,
            affected_target_refs: matched.map(({ target }) => target.target_ref),
            peer_ref: request.peer_ref,
            peer_state: peerReadback === null ? 'unknown' : 'unavailable',
            business_health: 'unknown',
          };
          recheck = recheckRecord(request.recheck_at, 'held',
            'Recovery readback confirmed the hold target but the legitimate peer was not confirmed unpaid and payable; investigate. No new attempt was made.', {
              last_checked_at: currentAt, last_confirmed_at: currentAt,
              unknown_since: priorRecheck.unknown_since, unknown_until: closeUnknownUntil,
              conflict: priorRecheck.conflict,
            });
        } else if (anyConfirmed) {
          status = 'partial';
          reasonCode = 'partial_effect';
          result = 'unknown';
          detailCode = 'intent_readback_partial';
          clearIntent = true;
          impact = {
            recorded_at: currentAt, summary: request.impact,
            affected_target_refs: matched.filter((item) => item.confirmed).map(({ target }) => target.target_ref),
            peer_ref: request.peer_ref,
            peer_state: peerOk ? 'unpaid_and_payable' : (peerReadback === null ? 'unknown' : 'unavailable'),
            business_health: 'unknown',
          };
          recheck = recheckRecord(request.recheck_at, isRelease ? 'released' : 'held',
            'Recovery reread the native record and confirmed some but not all targets; record partial effect and investigate. No new attempt was made.', {
              last_checked_at: currentAt, last_confirmed_at: priorRecheck.last_confirmed_at,
              unknown_since: openUnknownSince, unknown_until: null,
              conflict: priorRecheck.conflict,
            });
        } else {
          status = 'unknown';
          reasonCode = 'recovery_unconfirmed';
          result = 'unknown';
          detailCode = isRelease ? 'release_intent_readback_unchanged' : 'hold_intent_readback_unchanged';
          recheck = recheckRecord(request.recheck_at, 'unknown',
            'Recovery reread the native record and did not confirm the write intent effect; state remains unknown and no new attempt was made.', {
              last_checked_at: currentAt, last_confirmed_at: priorRecheck.last_confirmed_at,
              unknown_since: openUnknownSince, unknown_until: null,
              conflict: priorRecheck.conflict,
            });
        }
      }

      const recovery: RecoveryRecord = {
        at: currentAt, previous_status: previousStatus, result,
        detail: CODE_PATTERN.test(detailCode) ? detailCode.slice(0, 120) : 'readback_unavailable',
        target_readbacks: targetReadbacks, peer_readback: peerReadback,
      };
      const finalView = this.nextView(row, {
        status, reason: reasonCode && CODE_PATTERN.test(reasonCode) ? reasonCode : null,
        targets: finalTargets, protection, release, impact, refused: null,
        interruption: row.view.interruption, recovery, recheck,
      });
      await this.saveLocked(db, row, finalView, clearIntent ? null : undefined);
      await db.query(`
        INSERT INTO p08_action_recoveries(lab_id,principal_id,request_id,action_id,request,result,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        actor.labId, actor.principalId, input.request_id, actionId, JSON.stringify(input),
        JSON.stringify(finalView), finalView.updated_at,
      ]);
      return finalView;
    });
  }
}

// Callable by function or by test: one bounded pass over due holds in the bound lab.
export async function runRecheckWorker(
  actions: BoundedActions, options: RecheckWorkerOptions = {},
): Promise<RecheckWorkerResult> {
  return actions.recheckDue(options);
}
