// Builds the anonymous frozen explorer bundle from one synthetic case scenario.
// Live identifiers are replaced with stable explorer-only aliases at export.
// The result is an allowlisted, read-only snapshot with no live IDs, no live
// query path and no model output.
import type { P11Scenario } from '../api/scenario.js';
import { isInvoiceObservation } from '../../packages/contracts/v1.js';
import type { InvoiceObservation } from '../../packages/contracts/p03.js';
import type { ActionView } from '../../packages/contracts/p08.js';

export const EXPLORER_BUNDLE_VERSION = '1.0';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export type ExplorerInvoiceState = {
  name: string;
  bill_no: string;
  supplier: string;
  workflow_state: string;
  on_hold: boolean;
  outstanding_amount: number;
  grand_total: number;
  status: string;
  modified_at: string;
  modified_by: string;
  observed_at: string;
};

export type ExplorerAction = {
  alias: string;
  capability: string;
  target_ref: string;
  peer_ref: string;
  hold_action: string | null;
  purpose: string;
  expected_effect: string;
  impact: string;
  undo: string;
  no_reply: string;
  recheck_at: string;
  requested_at: string;
  requested_by: string;
  waiting: {
    status: string;
    reason: string | null;
    decision_state: string;
    decision_gap: string;
  };
  decided: {
    status: string;
    decision_state: string;
    decided_by: string | null;
    decided_at: string | null;
    reason: string | null;
    authorization: string | null;
    outcome: string | null;
    workflow_action: string | null;
    approval_ref: string | null;
    detail: string | null;
    before: ExplorerInvoiceState | null;
    after: ExplorerInvoiceState | null;
    release: {
      released: boolean;
      on_hold: boolean;
      workflow_state: string;
      outstanding_unchanged: boolean;
      confirmed: boolean;
      peer_ref: string;
      peer_untouched: boolean;
      peer_on_hold: boolean | null;
      checked_at: string;
    } | null;
  };
};

export type ExplorerBundle = {
  v: typeof EXPLORER_BUNDLE_VERSION;
  frozen: {
    kind: 'approved_frozen_case';
    label: string;
    exported_at: string;
    exported_date: string;
    read_only: true;
    notice: string;
  };
  case: {
    alias: string;
    lab: string;
    org: string;
    invoice: string;
    status: string;
    owner: string;
    opened_at: string;
    revision: number;
    evidence_ref: string;
    observed: string;
    why_related: string;
    what_changed: string;
    business_impact: string;
    human_decision: string;
  };
  evidence: {
    ref: string;
    operation: string;
    result: string;
    occurred_at: string;
    received_at: string;
    actor: string;
    actor_kind: string;
    native_record: string;
    source_revision: number;
    org: string;
    source: string;
    invoice: string;
    amount_minor: number;
    currency: string;
    gap: string;
  };
  finding: {
    alias: string;
    subject: string;
    observed_behavior: string;
    severity: string;
    why: string;
    contrary_evidence: string[];
    uncertainty: string;
    evidence_refs: string[];
    authored_by: string;
    recorded_at: string;
  };
  actions: ExplorerAction[];
  handoff: {
    alias: string;
    created_by: string;
    receiver: string;
    created_at: string;
    notes: string;
    acknowledged: boolean;
    acknowledged_by: string | null;
    acknowledged_at: string | null;
    open_cases: number;
    waiting_decisions: number;
  };
  outcome: {
    native_on_hold: boolean;
    workflow_state: string;
    peer_untouched: boolean;
    native_applies: number;
    standing_grants: number;
    actions_recorded: number;
  };
  limits: string[];
};

export function exportedDateLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error('invalid export time');
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

export function buildAliasMap(scenario: P11Scenario): {
  aliases: Map<string, string>;
  liveTokens: string[];
} {
  const liveJson = JSON.stringify(scenario);
  const aliases = new Map<string, string>();
  let nextRef = 1;
  for (const match of liveJson.matchAll(UUID_PATTERN)) {
    const token = match[0].toLowerCase();
    if (!aliases.has(token)) aliases.set(token, `ref-${String(nextRef++).padStart(3, '0')}`);
  }
  const explicit: Array<[string, string]> = [
    [scenario.actors.operator.labId, 'lab-explorer'],
    [scenario.actors.operator.principalId, 'operator-1'],
    [scenario.actors.owner.principalId, 'owner-1'],
    ['viewer', 'viewer-1'],
    ['org-a', 'org-north'],
    ['org-b', 'org-south'],
    ['billing-clerk', 'source-actor-1'],
    ['fixture-finance', 'erp-finance-actor'],
    ['fixture-billing-reader', 'erp-billing-actor'],
    ['fixture-support', 'support-actor'],
    ['fixture-maker', 'fixture-author'],
    ['fixture-zammad', 'support-system'],
    [String(scenario.observation.native_id), 'source-record-1'],
    [`approval-${'PI-WIDE-0001'}`, 'approval-record-1'],
    ['ticket-PI-WIDE-0001', 'source-record-1'],
    ['p11-open', 'request-open'],
    ['p11-finding', 'request-finding'],
    ['p11-hold', 'request-hold'],
    ['p11-hold-approve', 'request-hold-decision'],
    ['p11-release', 'request-release'],
    ['p11-release-approve', 'request-release-decision'],
    ['p11-handoff', 'request-handoff'],
    ['p11-handoff-ack', 'request-handoff-ack'],
  ];
  for (const [live, alias] of explicit) {
    if (live && !aliases.has(live)) aliases.set(live, alias);
  }
  return { aliases, liveTokens: [...aliases.keys()] };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function aliasizeString(
  value: string, aliases: Map<string, string>, ordered: Array<[string, string]>,
): string {
  let out = value;
  for (const [live, alias] of ordered) {
    if (live.length === 36 && UUID_PATTERN.test(live)) {
      UUID_PATTERN.lastIndex = 0;
      out = out.replace(new RegExp(escapeRegExp(live), 'gi'), alias);
    } else {
      out = out.replace(
        new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(live)}(?![A-Za-z0-9_-])`, 'g'), alias);
    }
  }
  UUID_PATTERN.lastIndex = 0;
  return out;
}

export function aliasize<T>(value: T, aliases: Map<string, string>): T {
  // Longest live tokens first so a prefix never partially rewrites a longer ID.
  const ordered = [...aliases.entries()].sort((a, b) => b[0].length - a[0].length);
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return aliasizeString(item, aliases, ordered);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).map(([key, val]) => [key, walk(val)]));
    }
    return item;
  };
  return walk(value) as T;
}

function invoiceState(
  invoice: InvoiceObservation | null, aliases: Map<string, string>,
): ExplorerInvoiceState | null {
  if (!invoice) return null;
  return {
    name: aliasize(invoice.name, aliases),
    bill_no: aliasize(invoice.bill_no, aliases),
    supplier: aliasize(invoice.supplier, aliases),
    workflow_state: invoice.workflow_state,
    on_hold: invoice.on_hold,
    outstanding_amount: invoice.outstanding_amount,
    grand_total: invoice.grand_total,
    status: invoice.status,
    modified_at: invoice.modified_at,
    modified_by: aliasize(invoice.modified_by, aliases),
    observed_at: invoice.observed_at,
  };
}

function actionEntry(
  requested: ActionView, decided: ActionView, aliases: Map<string, string>,
): ExplorerAction {
  const target = decided.targets[0] ?? requested.targets[0] ?? null;
  const release = decided.release;
  return {
    alias: aliasize(decided.action_id, aliases),
    capability: requested.request.capability,
    target_ref: aliasize(requested.request.target_ref, aliases),
    peer_ref: aliasize(requested.request.peer_ref, aliases),
    hold_action: requested.request.hold_action_id
      ? aliasize(requested.request.hold_action_id, aliases) : null,
    purpose: aliasize(requested.request.purpose, aliases),
    expected_effect: aliasize(requested.request.expected_effect, aliases),
    impact: aliasize(requested.request.impact, aliases),
    undo: aliasize(requested.request.undo, aliases),
    no_reply: aliasize(requested.request.no_reply, aliases),
    recheck_at: requested.request.recheck_at,
    requested_at: requested.requested.at,
    requested_by: aliasize(requested.requested.by, aliases),
    waiting: {
      status: requested.status,
      reason: aliasize(requested.reason, aliases),
      decision_state: requested.decision.state,
      decision_gap: requested.recheck.gap,
    },
    decided: {
      status: decided.status,
      decision_state: decided.decision.state,
      decided_by: decided.decision.principal_id
        ? aliasize(decided.decision.principal_id, aliases) : null,
      decided_at: decided.decision.recorded_at,
      reason: aliasize(decided.decision.reason, aliases),
      authorization: decided.authorization?.kind ?? null,
      outcome: target?.outcome ?? null,
      workflow_action: target?.workflow_action ?? null,
      approval_ref: target?.approval_ref ? aliasize(target.approval_ref, aliases) : null,
      detail: target?.detail ? aliasize(target.detail, aliases) : null,
      before: invoiceState(target?.before ?? null, aliases),
      after: invoiceState(target?.after ?? null, aliases),
      release: release ? {
        released: release.released,
        on_hold: release.on_hold,
        workflow_state: release.workflow_state,
        outstanding_unchanged: release.outstanding_unchanged,
        confirmed: release.confirmed,
        peer_ref: aliasize(release.peer_ref, aliases),
        peer_untouched: release.peer_untouched,
        peer_on_hold: release.peer_readback ? release.peer_readback.on_hold : null,
        checked_at: release.checked_at,
      } : null,
    },
  };
}

export function buildExplorerBundle(
  scenario: P11Scenario, exportedAt: string,
): ExplorerBundle {
  if (Number.isNaN(Date.parse(exportedAt))) throw new Error('invalid export time');
  const { aliases, liveTokens } = buildAliasMap(scenario);
  const post = <T>(value: T): T => aliasize(value, aliases);
  const hold = actionEntry(scenario.holdRequested, scenario.holdDecided, aliases);
  const release = actionEntry(scenario.releaseRequested, scenario.releaseDecided, aliases);
  const observation = scenario.observation;
  if (!isInvoiceObservation(observation)) throw new Error('explorer scenario needs an invoice observation');
  const caseRead = scenario.final.caseRead;
  const evidenceRef = post(scenario.caseOpened.evidence_refs[0] ?? scenario.observation.ref);
  const openedAt = caseRead.changes[0]?.recorded_at ?? scenario.observation.received_at;

  const bundle: ExplorerBundle = {
    v: EXPLORER_BUNDLE_VERSION,
    frozen: {
      kind: 'approved_frozen_case',
      label: 'Approved frozen, redacted case',
      exported_at: exportedAt,
      exported_date: exportedDateLabel(exportedAt),
      read_only: true,
      notice: 'Frozen snapshot. No live query, account, writes or model calls.',
    },
    case: {
      alias: post(scenario.caseOpened.case_id),
      lab: post(scenario.actors.operator.labId),
      org: post(observation.subject.org_id),
      invoice: observation.subject.native_invoice_id,
      status: caseRead.case.status,
      owner: post(caseRead.case.owner),
      opened_at: openedAt,
      revision: caseRead.case.revision,
      evidence_ref: evidenceRef,
      observed: `A billing clerk recorded a dispute on supplier invoice ${observation.subject.native_invoice_id}.`,
      why_related: `The billed amount and invoice number match the same invoice record in ${post(observation.subject.org_id)}.`,
      what_changed: 'The approval on file names a different payee from the current invoice record.',
      business_impact: 'The invoice was paused before a payment run without moving money or changing any other invoice.',
      human_decision: 'A lab owner approved one narrow hold, then approved its release after review. No standing grant covered either step.',
    },
    evidence: {
      ref: evidenceRef,
      operation: observation.operation,
      result: observation.result,
      occurred_at: observation.occurred_at,
      received_at: observation.received_at,
      actor: post(observation.actor ?? 'unknown'),
      actor_kind: observation.actor_kind,
      native_record: post(observation.native_id),
      source_revision: observation.source_revision,
      org: post(observation.subject.org_id),
      source: observation.subject.source,
      invoice: observation.subject.native_invoice_id,
      amount_minor: observation.facts.amount_minor,
      currency: observation.facts.currency,
      gap: 'The source record does not show whether the payee change was confirmed with the supplier.',
    },
    finding: {
      alias: post(scenario.finding.finding_id),
      subject: post(scenario.finding.subject),
      observed_behavior: post(scenario.finding.observed_behavior),
      severity: scenario.finding.severity,
      why: post(scenario.finding.why),
      contrary_evidence: post(scenario.finding.contrary_evidence),
      uncertainty: post(scenario.finding.uncertainty),
      evidence_refs: post(scenario.finding.evidence_refs),
      authored_by: post(scenario.finding.authored_by),
      recorded_at: scenario.finding.recorded_at,
    },
    actions: [hold, release],
    handoff: {
      alias: post(scenario.handoff.handoff_id),
      created_by: post(scenario.handoff.created_by),
      receiver: post(scenario.handoff.receiver_principal_id),
      created_at: scenario.handoff.created_at,
      notes: post(scenario.handoff.notes),
      acknowledged: scenario.handoffAcknowledged.acknowledged,
      acknowledged_by: scenario.handoffAcknowledged.acknowledgement
        ? post(scenario.handoffAcknowledged.acknowledgement.acknowledged_by) : null,
      acknowledged_at: scenario.handoffAcknowledged.acknowledgement
        ? scenario.handoffAcknowledged.acknowledgement.acknowledged_at : null,
      open_cases: scenario.handoff.open_cases.length,
      waiting_decisions: scenario.handoff.waiting_decisions.length,
    },
    outcome: {
      native_on_hold: scenario.final.nativeInvoice.on_hold,
      workflow_state: scenario.final.nativeInvoice.workflow_state,
      peer_untouched: scenario.final.peerUnchanged,
      native_applies: scenario.final.erpApplyAttempts,
      standing_grants: scenario.final.grants.length,
      actions_recorded: scenario.final.actions.length,
    },
    limits: [
      'Synthetic fixture only. No real ERP, no real money and no live defender.',
      'Redacted at export. Every live identifier is replaced with a stable explorer alias.',
      'Frozen snapshot. It cannot read the live lab, write data or call a model.',
    ],
  };

  assertExplorerBundleClean(bundle, liveTokens);
  return bundle;
}

export function assertExplorerBundleClean(bundle: ExplorerBundle, liveTokens: string[]): void {
  const json = JSON.stringify(bundle);
  const problems: string[] = [];
  if (UUID_PATTERN.test(json)) problems.push('a UUID-shaped identifier remains');
  UUID_PATTERN.lastIndex = 0;
  if (/\bbpr-[A-Za-z0-9]/i.test(json)) problems.push('a billing charge reference remains');
  if (/\bgrants?\b/i.test(json) && /grant-[a-z0-9]/i.test(json)) problems.push('a grant identifier remains');
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/.test(json)) problems.push('an email address remains');
  if (/\bhttps?:\/\//i.test(json)) problems.push('a URL remains');
  if (/\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|test|example|local)\b/i.test(json)) {
    problems.push('a hostname remains');
  }
  for (const token of liveTokens) {
    if (!token || token.length < 3) continue;
    const regex = token.length === 36
      ? new RegExp(escapeRegExp(token), 'i')
      : new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'i');
    if (regex.test(json)) problems.push(`live token remains: ${token}`);
  }
  for (const forbidden of ['analyst', 'admin', 'viewer', 'copperline', 'org-a', 'billing-clerk',
    'fixture-finance', 'fixture-billing-reader', 'fixture-support', 'fixture-maker', 'ticket-', 'approval-PI-']) {
    const regex = forbidden.endsWith('-')
      ? new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(forbidden)}`, 'i')
      : new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(forbidden)}(?![A-Za-z0-9_-])`, 'i');
    if (regex.test(json)) problems.push(`live token remains: ${forbidden}`);
  }
  if (problems.length) {
    throw new Error(`explorer bundle is not clean: ${[...new Set(problems)].join('; ')}`);
  }
}

export function serializeBundleJson(bundle: ExplorerBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

export function serializeBundleScript(bundle: ExplorerBundle): string {
  return `// Generated by npm run explorer:export. Do not edit by hand.\nwindow.ARES_EXPLORER_SNAPSHOT = ${JSON.stringify(bundle, null, 2)};\n`;
}
