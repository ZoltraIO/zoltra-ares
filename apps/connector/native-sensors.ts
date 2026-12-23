// Native lab sensor records: the narrow SourceRecord form for actual recorded
// operations from deployed lab systems (ERP, identity, ticketing, agent work
// receipts and settlement). Every mapper whitelists redacted fields only: raw
// bodies, cookies, credentials and free-text notes never enter a fact. Each
// record carries a stable source reference, explicit attribution (actor null
// only with actor_kind unknown) and bounded string facts. Ordering is append
// only so the per-source connector cursor stays durable across runs.
import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import {
  NativeObservationRecord as NativeObservationSchema, isUtc,
  type ConnectorAck, type ConnectorUpload, type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import { readCheckpoint } from './local.js';

export type NativeUploadClient = { upload(input: ConnectorUpload): Promise<ConnectorAck> };
export type NativeStream = { orgId: string; source: string; records: NativeObservationRecord[] };

function digest(parts: readonly (string | number)[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 10);
}

function clip(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`native_source_invalid_${what}`);
  return value.trim();
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown, what: string): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) throw new Error(`native_source_invalid_${what}`);
  return numeric;
}

function integerValue(value: unknown, what: string): number {
  const numeric = numberValue(value, what);
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > 2147483647) {
    throw new Error(`native_source_invalid_${what}`);
  }
  return numeric;
}

function minorUnits(value: unknown, what: string): number {
  const numeric = numberValue(value, what);
  const minor = Math.round(numeric * 100);
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error(`native_source_invalid_${what}`);
  return minor;
}

function exactMinor(value: unknown, what: string): number {
  const numeric = numberValue(value, what);
  if (!Number.isSafeInteger(numeric) || numeric < 0) throw new Error(`native_source_invalid_${what}`);
  return numeric;
}

function boolString(value: unknown, what: string): 'true' | 'false' {
  if (value === true || value === 1 || value === '1' || value === 'true') return 'true';
  if (value === false || value === 0 || value === '0' || value === 'false' || value == null) return 'false';
  throw new Error(`native_source_invalid_${what}`);
}

function utcFrom(value: unknown): string {
  const date = value instanceof Date ? value : new Date(typeof value === 'string' ? value : '');
  if (Number.isNaN(date.getTime())) throw new Error('native_source_invalid_time');
  return date.toISOString();
}

function erpUtc(modified: string, timeZone: string): string {
  return utcFrom(naiveLocalToUtc(modified, timeZone));
}

// Bounded identifier: only [A-Za-z0-9_-], starts alphanumeric, at most 80 chars.
function makeId(prefix: string, raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
  const combined = `${prefix}${cleaned}`.slice(0, 80).replace(/[-_]+$/g, '');
  if (!combined) throw new Error('native_source_invalid_id');
  return /^[A-Za-z0-9]/.test(combined) ? combined : `x-${combined}`.slice(0, 80);
}

function facts(entries: Record<string, string | undefined>): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    const clipped = clip(value, 400);
    if (!clipped) continue;
    if (/(body|cookie|password|secret|token|credential|authorization|api_?key|otp)/i.test(key)) {
      throw new Error('native_sensor_forbidden_fact_key');
    }
    output[key] = clipped;
  }
  return output;
}

function record(input: NativeObservationRecord): NativeObservationRecord {
  if (!Value.Check(NativeObservationSchema, input) || !isUtc(input.occurred_at)) {
    throw new Error('native_record_invalid');
  }
  return input;
}

export type ErpInvoiceRaw = {
  name: string;
  company?: unknown;
  currency?: unknown;
  status?: unknown;
  docstatus?: unknown;
  workflow_state?: unknown;
  on_hold?: unknown;
  grand_total?: unknown;
  outstanding_amount?: unknown;
  is_paid?: unknown;
  modified: string;
  modified_by?: unknown;
  owner?: unknown;
  bill_no?: unknown;
  supplier?: unknown;
};

// One observation per Purchase Invoice revision, keyed by the ERP record's
// `modified` stamp. Prior revisions stay distinct records.
export function mapErpInvoices(
  orgId: string, siteId: string, timeZone: string, company: string,
  rows: readonly ErpInvoiceRaw[],
): NativeObservationRecord[] {
  const unique = new Map<string, ErpInvoiceRaw>();
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    if (typeof row.company === 'string' && row.company !== company) continue;
    if (typeof row.name !== 'string' || !row.name.trim() || typeof row.modified !== 'string') continue;
    unique.set(`${row.name}\0${row.modified}`, row);
  }
  const revisions = new Map<string, number>();
  const records: NativeObservationRecord[] = [];
  const ordered = [...unique.values()].sort((left, right) =>
    left.modified === right.modified ? left.name.localeCompare(right.name) : left.modified.localeCompare(right.modified));
  for (const row of ordered) {
    const name = text(row.name, 'erp_invoice_name');
    const revision = (revisions.get(name) ?? 0) + 1;
    revisions.set(name, revision);
    const modified = text(row.modified, 'erp_modified');
    const workflowState = text(row.workflow_state, 'erp_workflow_state');
    const currency = text(row.currency, 'erp_currency');
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error('native_source_invalid_erp_currency');
    const actorRef = optionalText(row.modified_by);
    const actor = actorRef ? makeId('erp-user-', actorRef) : null;
    const actorKind = !actorRef ? 'unknown' : actorRef === 'Administrator' || actorRef === 'Guest' ? 'service' : 'human';
    const sourceRef = `${siteId}:purchase_invoice:${name}:modified:${modified}`;
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'erp', native_invoice_id: makeId('', name) },
      native_id: makeId('erp-invoice-', `${name}-${digest([modified])}`),
      source_revision: revision,
      occurred_at: erpUtc(modified, timeZone),
      actor,
      actor_kind: actorKind,
      record_kind: 'native_observation',
      operation: 'erp.purchase_invoice.revision_recorded',
      result: 'observed',
      facts: facts({
        site_id: siteId,
        invoice_ref: name,
        invoice_revision: String(revision),
        workflow_state: workflowState,
        on_hold: boolString(row.on_hold, 'erp_on_hold'),
        docstatus: String(integerValue(row.docstatus, 'erp_docstatus')),
        status: text(row.status, 'erp_status'),
        amount_minor: String(minorUnits(row.grand_total, 'erp_grand_total')),
        currency,
        outstanding_amount_minor: String(minorUnits(row.outstanding_amount, 'erp_outstanding_amount')),
        is_paid: boolString(row.is_paid, 'erp_is_paid'),
        source_ref: sourceRef,
        actor_ref: actorRef ?? 'unknown',
        bill_ref: optionalText(row.bill_no),
      }),
    }));
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

export type ZammadRoleRaw = { id: number; name?: unknown };
export type ZammadUserRaw = {
  id: number;
  organization_id?: number | null;
  role_ids?: number[];
  active?: boolean;
  updated_at?: string;
  created_at?: string;
};

// Current-rights snapshot for site-local Zammad accounts (org accounts plus
// the support staff seat). No login/admin event stream or prior state is
// exposed by the deployed API, so prior_state stays missing and no role delta
// or session revocation is invented.
export function mapZammadIdentity(
  orgId: string, orgNumber: number, supportUserId: number,
  users: readonly ZammadUserRaw[], roles: readonly ZammadRoleRaw[],
): NativeObservationRecord[] {
  const roleNames = new Map<number, string>();
  for (const role of roles) {
    const name = optionalText(role.name);
    if (Number.isInteger(role.id) && name) roleNames.set(role.id, name);
  }
  const records: NativeObservationRecord[] = [];
  for (const user of users) {
    if (!Number.isInteger(user.id) || user.id < 1) continue;
    const inOrg = user.organization_id === orgNumber;
    if (!inOrg && user.id !== supportUserId) continue;
    const updatedAt = utcFrom(user.updated_at ?? user.created_at);
    const roleList = [...new Set((user.role_ids ?? []).map((id) => roleNames.get(id) ?? `role-${id}`))].sort();
    const rolesJoined = roleList.length ? roleList.join(',') : 'none';
    const active = user.active === true ? 'true' : 'false';
    const scope = inOrg ? orgId : 'staff';
    const accountRef = `zammad-user-${user.id}`;
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'identity', native_invoice_id: makeId('zammad-account-', String(user.id)) },
      native_id: makeId('identity-zammad-', `${user.id}-${digest([rolesJoined, active, scope, updatedAt])}`),
      source_revision: 1,
      occurred_at: updatedAt,
      actor: null,
      actor_kind: 'unknown',
      record_kind: 'native_observation',
      operation: 'identity.zammad.account_snapshot',
      result: 'observed',
      facts: facts({
        site_id: 'zammad',
        account_ref: accountRef,
        role_names: rolesJoined,
        active,
        organization_scope: scope,
        prior_state: 'missing',
        session_state: 'unknown',
        source_ref: `zammad:account:${user.id}:updated:${updatedAt}`,
      }),
    }));
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

export type ErpUserRaw = { name: string; creation?: string; modified?: string };
export type ErpSelfUserRaw = { name: string; enabled?: unknown };

// ERPNext site-local accounts listed through the supported API. Role and
// override tables are permission-restricted, so role state stays not visible
// and enabled state is recorded only for the account whose self read succeeds.
export function mapErpIdentity(
  orgId: string, timeZone: string, users: readonly ErpUserRaw[], self?: ErpSelfUserRaw,
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  const seen = new Set<string>();
  for (const user of users) {
    const name = optionalText(user.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const modified = optionalText(user.modified) ?? optionalText(user.creation);
    if (!modified) continue;
    const occurredAt = erpUtc(modified, timeZone);
    const enabledState = self && self.name === name
      ? (self.enabled === true || self.enabled === 1 ? 'enabled' : 'disabled') : 'unknown';
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'identity', native_invoice_id: makeId('erpnext-account-', name) },
      native_id: makeId('identity-erpnext-', `${name}-${digest([modified, enabledState])}`),
      source_revision: 1,
      occurred_at: occurredAt,
      actor: null,
      actor_kind: 'unknown',
      record_kind: 'native_observation',
      operation: 'identity.erpnext.account_snapshot',
      result: 'observed',
      facts: facts({
        site_id: 'erpnext',
        account_ref: makeId('erpnext-user-', name),
        enabled_state: enabledState,
        role_state: 'not_visible',
        session_state: 'unknown',
        prior_state: 'missing',
        organization_scope: orgId,
        source_ref: `erpnext:account:${name}:modified:${modified}`,
      }),
    }));
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

export type ZammadTicketRaw = {
  id: number;
  number?: number | string;
  organization_id?: number | null;
  state_id?: number;
  state?: string | { name?: unknown };
};
export type ZammadArticleRaw = {
  id: number;
  sender?: unknown;
  internal?: boolean;
  created_by_id?: number;
  created_at?: string;
};

// Public ticket articles for the org's tickets. Internal notes and every raw
// title/body are excluded; a support reply is only a recorded reply, never a
// payment or approval record.
export function mapZammadTickets(
  orgId: string, orgNumber: number,
  tickets: readonly ZammadTicketRaw[], articlesByTicket: ReadonlyMap<number, readonly ZammadArticleRaw[]>,
  stateNames: ReadonlyMap<number, string> = new Map(),
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  for (const ticket of [...tickets].sort((left, right) => left.id - right.id)) {
    if (!Number.isInteger(ticket.id) || ticket.id < 1 || ticket.organization_id !== orgNumber) continue;
    const ticketKey = String(ticket.number ?? ticket.id).replace(/[^A-Za-z0-9_-]+/g, '-');
    if (!ticketKey) continue;
    const expandedState = typeof ticket.state === 'object' && ticket.state !== null
      ? optionalText(ticket.state.name) : optionalText(ticket.state);
    const stateName = expandedState ?? (ticket.state_id !== undefined ? stateNames.get(ticket.state_id) : undefined)
      ?? 'unknown';
    const articles = [...(articlesByTicket.get(ticket.id) ?? [])].sort((left, right) => left.id - right.id);
    let revision = 0;
    for (const article of articles) {
      if (!Number.isInteger(article.id) || article.id < 1) continue;
      if (article.internal === true) continue;
      const sender = text(article.sender, 'zammad_article_sender');
      if (!Number.isInteger(article.created_by_id) || (article.created_by_id ?? 0) < 1) continue;
      const occurredAt = utcFrom(article.created_at);
      revision += 1;
      const authorRef = makeId('zammad-user-', String(article.created_by_id));
      records.push(record({
        v: '1.0',
        subject: { org_id: orgId, source: 'ticketing', native_invoice_id: makeId('ticket-', ticketKey) },
        native_id: makeId(`ticket-${ticketKey}-article-`, String(article.id)),
        source_revision: revision,
        occurred_at: occurredAt,
        actor: authorRef,
        actor_kind: 'human',
        record_kind: 'native_observation',
        operation: 'ticketing.ticket.article_recorded',
        result: 'public',
        facts: facts({
          site_id: 'zammad',
          ticket_ref: makeId('zammad-ticket-', ticketKey),
          article_ref: makeId('zammad-article-', String(article.id)),
          visibility: 'public',
          sender,
          author_ref: authorRef,
          ticket_state: stateName,
          org_scope: orgId,
          source_ref: `zammad:ticket:${ticket.id}:article:${article.id}`,
        }),
      }));
    }
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

export type P04ParticipantRaw = { participant_id: string; record?: unknown };
export type P04StepRaw = {
  subject_kind: string;
  subject_id: string;
  revision: number | string;
  operation: string;
  actor_participant_id?: string | null;
  recorded_at: string | Date;
  record?: unknown;
};

export type P04ObligationRaw = {
  queue_item_id?: string | null;
  owner_participant_id?: string | null;
};

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { throw new Error('native_source_invalid_json'); }
    throw new Error('native_source_invalid_json');
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error('native_source_invalid_json');
}

export function participantKinds(participants: readonly P04ParticipantRaw[]): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const participant of participants) {
    if (!participant || typeof participant.participant_id !== 'string') continue;
    try {
      const parsed = parseObject(participant.record);
      if (typeof parsed.kind === 'string') kinds.set(participant.participant_id, parsed.kind);
    } catch { /* participant kind stays unknown */ }
  }
  return kinds;
}

export function obligationOwners(obligations: readonly P04ObligationRaw[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const obligation of obligations) {
    const queue = optionalText(obligation.queue_item_id);
    const owner = optionalText(obligation.owner_participant_id);
    if (queue && owner) owners.set(queue, owner);
  }
  return owners;
}

// P04 recorded work steps (schedule/wake/resolve). The record's stable source
// ref, queue item, revision and resolution ref are carried; task titles and
// other prose are excluded.
export function mapP04Steps(
  orgId: string, steps: readonly P04StepRaw[], participants: ReadonlyMap<string, string>,
  owners: ReadonlyMap<string, string>,
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const rec = parseObject(step.record);
    const recordOrg = optionalText(rec.org_id);
    if (recordOrg && recordOrg !== orgId) continue;
    const subjectKind = text(step.subject_kind, 'p04_subject_kind');
    const subjectId = text(step.subject_id, 'p04_subject_id');
    const revision = integerValue(step.revision, 'p04_revision');
    const stepOperation = text(step.operation, 'p04_operation');
    const queueRef = optionalText(rec.queue_item_id);
    const actorRef = optionalText(step.actor_participant_id);
    const ownerRef = (queueRef ? owners.get(queueRef) : undefined) ?? optionalText(rec.owner_participant_id);
    const source = rec.source && typeof rec.source === 'object' && !Array.isArray(rec.source)
      ? rec.source as Record<string, unknown> : undefined;
    const sourceRef = optionalText(source?.ref);
    const status = optionalText(rec.status) ?? 'recorded';
    const actor = actorRef ? makeId('', actorRef).replace(/[-_]+$/g, '') : null;
    const kind = actorRef ? participants.get(actorRef) : undefined;
    const actorKind = !actorRef ? 'unknown' : kind === 'person' ? 'human' : 'service';
    const workItemRef = queueRef ?? makeId('p04-', `${subjectKind}-${subjectId}`);
    records.push(record({
      v: '1.0',
      subject: {
        org_id: orgId, source: 'ai-agent',
        native_invoice_id: queueRef ? makeId('', queueRef) : makeId('p04-', `${subjectKind}-${subjectId}`),
      },
      native_id: makeId('p04-work-step-', `${stepOperation}-${subjectId}-r${revision}`),
      source_revision: revision,
      occurred_at: utcFrom(step.recorded_at),
      actor,
      actor_kind: actorKind,
      record_kind: 'native_observation',
      operation: `agent.work_step.${makeId('', stepOperation)}`,
      result: makeId('', status),
      facts: facts({
        site_id: 'p04',
        tool_name: 'p04.work_step',
        work_item_ref: workItemRef,
        subject_ref: `${subjectKind}:${subjectId}`,
        operation_name: stepOperation,
        actor_ref: actorRef ?? 'unknown',
        principal_ref: ownerRef,
        observed_outcome: status,
        revision: String(revision),
        org_scope: optionalText(rec.org_id) ?? orgId,
        source_ref: sourceRef ?? `p04:${subjectKind}:${subjectId}`,
        resolution_ref: optionalText(rec.resolution_ref),
      }),
    }));
  }
  return records;
}

export type OpenRigTransitionRaw = {
  transition_id: number | string;
  qitem_id: string;
  ts: string | Date;
  state: string;
  actor_session: string;
  closure_reason?: string | null;
  closure_target?: string | null;
  identity_provenance?: string | null;
  identity_principal?: string | null;
  writer_runtime?: string | null;
};

// OpenRig queue transition receipts. Each transition names the machine actor
// session and observed state. When the queue item maps to a P04 obligation
// owner, that accountable principal is kept in delegated_by; the actor is
// never inferred from a bare service login.
export function mapOpenRigTransitions(
  orgId: string, transitions: readonly OpenRigTransitionRaw[], owners: ReadonlyMap<string, string>,
  eligibleQitems?: ReadonlySet<string>,
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  const ordered = [...transitions].sort((left, right) =>
    integerValue(left.transition_id, 'openrig_transition_id') - integerValue(right.transition_id, 'openrig_transition_id'));
  for (const transition of ordered) {
    const transitionId = integerValue(transition.transition_id, 'openrig_transition_id');
    const qitemId = text(transition.qitem_id, 'openrig_qitem_id');
    // The OpenRig queue also carries rig-level notices. When the caller supplies
    // the set of org-business work items (P04/zammad origins or a known owner),
    // other queue items stay out of org evidence.
    if (eligibleQitems && !eligibleQitems.has(qitemId)) continue;
    const state = text(transition.state, 'openrig_state');
    const actorSession = text(transition.actor_session, 'openrig_actor_session');
    const owner = owners.get(qitemId);
    const delegatedBy = owner ? makeId('', owner).replace(/[-_]+$/g, '') : undefined;
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'ai-agent', native_invoice_id: makeId('', qitemId) },
      native_id: `openrig-transition-${transitionId}`,
      source_revision: transitionId,
      occurred_at: utcFrom(transition.ts),
      actor: makeId('openrig-', actorSession),
      actor_kind: 'service',
      ...(delegatedBy ? { delegated_by: delegatedBy } : {}),
      record_kind: 'native_observation',
      operation: 'agent.queue_transition.recorded',
      result: makeId('', state),
      facts: facts({
        site_id: 'openrig',
        tool_name: 'openrig.queue_transition',
        work_item_ref: qitemId,
        subject_ref: qitemId,
        actor_ref: actorSession,
        queue_state: state,
        identity_provenance: optionalText(transition.identity_provenance) ?? 'unstated',
        observed_outcome: state,
        org_scope: orgId,
        source_ref: `openrig:transition:${transitionId}`,
        closure_reason: optionalText(transition.closure_reason),
        closure_target: optionalText(transition.closure_target),
        writer_runtime: optionalText(transition.writer_runtime),
      }),
    }));
  }
  return records;
}

export type SettlementPaymentRaw = {
  business_payment_ref: string;
  org_id: string;
  amount_minor: number | string;
  currency: string;
  kill_bill_payment_status?: string | null;
  formance_settlement_status?: string | null;
  erpnext_mirror_status?: string | null;
  workflow_status?: string | null;
  needs_reconciliation?: boolean | string | null;
  created_at: string | Date;
};
export type SettlementStepRaw = {
  business_payment_ref: string;
  seq: number | string;
  step: string;
  detail?: unknown;
  recorded_at: string | Date;
};

export const SETTLEMENT_RESULT_STEPS = [
  'erp_sales_invoice_mirrored', 'payment_result', 'formance_charge_posted',
  'erp_payment_entry_posted', 'formance_settlement_posted',
  'erp_journal_entry_posted', 'settlement_completed',
] as const;

// Settlement bridge receipts for the org's payments: the business result
// (invoice mirror, payment result, ledger postings, ERP journal and settlement
// completion) with each payment's current cross-system statuses.
export function mapSettlement(
  orgId: string, payments: readonly SettlementPaymentRaw[], steps: readonly SettlementStepRaw[],
): NativeObservationRecord[] {
  const paymentsById = new Map<string, SettlementPaymentRaw>();
  for (const payment of payments) {
    if (!payment || typeof payment !== 'object') continue;
    if (typeof payment.business_payment_ref !== 'string' || payment.org_id !== orgId) continue;
    paymentsById.set(payment.business_payment_ref, payment);
  }
  const stepsByPayment = new Map<string, SettlementStepRaw[]>();
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.business_payment_ref !== 'string') continue;
    if (!paymentsById.has(step.business_payment_ref)) continue;
    const list = stepsByPayment.get(step.business_payment_ref) ?? [];
    list.push(step);
    stepsByPayment.set(step.business_payment_ref, list);
  }
  const records: NativeObservationRecord[] = [];
  const orderedPayments = [...paymentsById.values()].sort((left, right) => {
    const leftTime = utcFrom(left.created_at);
    const rightTime = utcFrom(right.created_at);
    return leftTime === rightTime
      ? left.business_payment_ref.localeCompare(right.business_payment_ref)
      : leftTime.localeCompare(rightTime);
  });
  for (const payment of orderedPayments) {
    const paymentRef = payment.business_payment_ref;
    const allSteps = (stepsByPayment.get(paymentRef) ?? [])
      .map((step) => ({ ...step, parsed: parseObject(step.detail ?? {}) }))
      .sort((left, right) => integerValue(left.seq, 'settlement_seq') - integerValue(right.seq, 'settlement_seq'));
    const mirrored = allSteps.find((step) => step.step === 'erp_sales_invoice_mirrored');
    const paymentEntry = allSteps.find((step) => step.step === 'erp_payment_entry_posted');
    const journalEntry = allSteps.find((step) => step.step === 'erp_journal_entry_posted');
    const charge = allSteps.find((step) => step.step === 'formance_charge_posted');
    const settlement = allSteps.find((step) => step.step === 'formance_settlement_posted');
    const paymentResult = allSteps.find((step) => step.step === 'payment_result');
    const invoiceRef = optionalText(mirrored?.parsed.name) ?? optionalText(paymentEntry?.parsed.erp_sales_invoice);
    const journalEntryRef = optionalText(journalEntry?.parsed.name);
    const paymentEntryRef = optionalText(paymentEntry?.parsed.name);
    const chargeTransactionRef = charge?.parsed.transaction_id !== undefined
      ? String(charge.parsed.transaction_id) : undefined;
    const settlementTransactionRef = settlement?.parsed.transaction_id !== undefined
      ? String(settlement.parsed.transaction_id) : undefined;
    const paymentResultValue = optionalText(paymentResult?.parsed.status);
    const amountMinor = exactMinor(payment.amount_minor, 'settlement_amount_minor');
    const currency = text(payment.currency, 'settlement_currency');
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error('native_source_invalid_settlement_currency');
    for (const step of allSteps) {
      if (!(SETTLEMENT_RESULT_STEPS as readonly string[]).includes(step.step)) continue;
      const seq = integerValue(step.seq, 'settlement_seq');
      const createdBy = optionalText(step.parsed.created_by);
      const actor = createdBy ? makeId('', createdBy) : null;
      const result = step.step === 'payment_result' && paymentResultValue
        ? makeId('', paymentResultValue) : 'recorded';
      records.push(record({
        v: '1.0',
        subject: { org_id: orgId, source: 'settlement', native_invoice_id: makeId('', paymentRef) },
        native_id: makeId('settlement-', `${paymentRef}-step-${seq}`),
        source_revision: seq,
        occurred_at: utcFrom(step.recorded_at),
        actor,
        actor_kind: actor ? 'service' : 'unknown',
        record_kind: 'native_observation',
        operation: `settlement.${makeId('', step.step)}`,
        result,
        facts: facts({
          site_id: 'p09_bridge',
          org_id: orgId,
          payment_ref: paymentRef,
          invoice_ref: invoiceRef,
          payment_status: optionalText(payment.kill_bill_payment_status) ?? 'unknown',
          settlement_status: optionalText(payment.formance_settlement_status) ?? 'unknown',
          workflow_status: optionalText(payment.workflow_status) ?? 'unknown',
          erp_mirror_status: optionalText(payment.erpnext_mirror_status) ?? 'unknown',
          needs_reconciliation: boolString(payment.needs_reconciliation, 'settlement_needs_reconciliation'),
          amount_minor: String(amountMinor),
          currency,
          step_ref: step.step,
          payment_result: paymentResultValue,
          payment_entry_ref: paymentEntryRef,
          journal_entry_ref: journalEntryRef,
          charge_transaction_ref: chargeTransactionRef,
          settlement_transaction_ref: settlementTransactionRef,
          org_scope: orgId,
          source_ref: `p09:payment:${paymentRef}:step:${seq}:${step.step}`,
        }),
      }));
    }
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

export function sortNativeStream(records: NativeObservationRecord[]): NativeObservationRecord[] {
  const seen = new Set<string>();
  for (const item of records) {
    const key = `${item.subject.org_id}\0${item.subject.source}\0${item.native_id}`;
    if (seen.has(key)) throw new Error('native_stream_duplicate_native_id');
    seen.add(key);
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

// Upload only records beyond the durable per-source cursor. The stored source
// history must stay append-only: if the record at the last accepted cursor no
// longer matches the source snapshot, stop rather than renumber the stream.
export async function syncNativeStream(
  client: NativeUploadClient, stateDirectory: string, stream: NativeStream,
): Promise<{ uploaded: number; cursor: number; total: number }> {
  sortNativeStream(stream.records);
  for (const item of stream.records) {
    if (item.subject.org_id !== stream.orgId || item.subject.source !== stream.source) {
      throw new Error('native_stream_scope_mismatch');
    }
  }
  const checkpoint = await readCheckpoint(stateDirectory);
  const previous = checkpoint?.accepted_cursor ?? 0;
  if (previous > 0) {
    const last = stream.records[previous - 1];
    if (!last || !checkpoint || last.native_id !== checkpoint.observation.native_id) {
      throw new Error('native_stream_history_changed');
    }
  }
  let cursor = previous;
  for (let index = previous; index < stream.records.length; index += 1) {
    const ack = await client.upload({ v: '1.0', cursor: index + 1, record: stream.records[index]! });
    if (ack.accepted_cursor !== index + 1) throw new Error('native_stream_ack_mismatch');
    cursor = ack.accepted_cursor;
  }
  return { uploaded: cursor - previous, cursor, total: stream.records.length };
}
