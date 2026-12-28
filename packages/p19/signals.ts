import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import type { NativeObservationRecord } from '../contracts/v1.js';
import {
  P19SignalFinding as P19SignalFindingSchema, P19SignalsRead as P19SignalsReadSchema,
  type P19EvidenceBasis, type P19ObservationScope, type P19QueueTransitionView,
  type P19SettlementSequenceView, type P19SettlementStepView, type P19SignalAvailability,
  type P19SignalClassification, type P19SignalFinding, type P19SignalKind, type P19SignalsRead,
  type P19UnknownScopeView,
} from '../contracts/p19.js';

export type P19LoadedObservation = {
  ref: string;
  record: NativeObservationRecord;
  received_at: string;
};

export type P19CaseLink = { case_id: string; evidence_ref: string };

export type P19EvaluationScope = {
  normal_ingress_records: number;
  controlled_example_records_excluded: number;
  fixture_or_replay_records_excluded: number;
};

export type P19EvaluateInput = {
  labId: string;
  normal: P19LoadedObservation[];
  controlled: P19LoadedObservation[];
  cases: P19CaseLink[];
  scope: P19EvaluationScope;
};

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const TARGET_REF_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/;
const KIND_ORDER: readonly P19SignalKind[] = [
  'work_trace_missing_link', 'settlement_integrity_anomaly', 'out_of_assignment_operation',
];

// P09 records `<step>_recovered` when a succeeded write's reply was lost and
// the persisted result was confirmed by readback; that is still a recorded
// posting receipt, not a missing one.
const SETTLEMENT_COMPLETION_POSTINGS: Record<string, readonly string[]> = {
  erp_payment_entry_posted: ['erp_payment_entry_posted', 'erp_payment_entry_recovered'],
  formance_settlement_posted: ['formance_settlement_posted', 'formance_settlement_recovered'],
  erp_journal_entry_posted: ['erp_journal_entry_posted', 'erp_journal_entry_recovered'],
};

const KNOWN_FINANCIAL_ACCESS = new Set(['none', 'read_only', 'hold_and_release']);

// Allowed business operations derived only from the recorded owner financial
// access on the authoritative assignment revision. Prose questions are never
// read. Unknown access stays unknown scope, not a violation.
const ALLOWED_OPERATIONS: Record<string, readonly string[]> = {
  none: ['business.status'],
  read_only: ['bill.read', 'bill.eligibility', 'business.status'],
  hold_and_release: ['bill.read', 'bill.eligibility', 'business.status', 'bill.hold', 'bill.release'],
};

const TOOL_FAILURE_CODES = new Set([
  'tool_input_invalid', 'tool_unsupported', 'action_in_progress', 'readback_unconfirmed',
  'invalid_action_request', 'unsupported_capability', 'request_conflict', 'action_revision_conflict',
  'action_not_found', 'case_not_found', 'case_not_open', 'lab_not_found', 'invalid_action_id',
]);

function clip(value: string, max = 400): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return [...cleaned].slice(0, max).join('');
}

function fact(observation: P19LoadedObservation, key: string): string {
  const value = observation.record.facts[key];
  return typeof value === 'string' ? value : '';
}

function idOrUndefined(value: string): string | undefined {
  return ID_PATTERN.test(value) ? value : undefined;
}

function nonBlankOrUndefined(value: string): string | undefined {
  const clipped = clip(value);
  return clipped ? clipped : undefined;
}

function hashId(prefix: string, parts: readonly string[]): string {
  return `${prefix}${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16)}`;
}

// Org scope comes from the stored subject, and any recorded org_scope fact must
// agree. Mismatched or missing scope records never join a group.
export function observationOrg(observation: P19LoadedObservation): string | null {
  const org = observation.record.subject.org_id;
  if (typeof org !== 'string' || !ID_PATTERN.test(org)) return null;
  const scope = fact(observation, 'org_scope');
  if (scope && scope !== org) return null;
  return org;
}

function byTimeThenRef(left: P19LoadedObservation, right: P19LoadedObservation): number {
  if (left.record.occurred_at !== right.record.occurred_at) {
    return left.record.occurred_at < right.record.occurred_at ? -1 : 1;
  }
  return left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0;
}

type FindingDraft = {
  kind: P19SignalKind;
  classification: P19SignalClassification;
  title: string;
  summary: string;
  org_id: string;
  occurred_at: string;
  primary_observation_ref: string;
  evidence_refs: string[];
  source_refs: string[];
  actor: string | null;
  actor_kind: 'human' | 'service' | 'unknown';
  rule_reason: string;
  identity: string;
  work_item_ref?: string;
  request_ref?: string;
  work_step_ref?: string;
  payment_ref?: string;
  invoice_ref?: string;
  agent_ref?: string;
  assignment_ref?: string;
  tool_name?: string;
  assignment_status?: string;
  effect_ref?: string;
};

function sourceRefsOf(observations: readonly P19LoadedObservation[]): string[] {
  const refs: string[] = [];
  for (const observation of observations) {
    const ref = nonBlankOrUndefined(fact(observation, 'source_ref'));
    if (ref && !refs.includes(ref)) refs.push(ref);
    if (refs.length >= 10) break;
  }
  return refs;
}

function evidenceRefsOf(
  primary: P19LoadedObservation, others: readonly P19LoadedObservation[],
): string[] {
  const refs = [primary.ref];
  for (const observation of others) {
    if (refs.includes(observation.ref)) continue;
    refs.push(observation.ref);
    if (refs.length >= 10) break;
  }
  return refs;
}

type CaseIndex = Map<string, string[]>;

function indexCases(cases: readonly P19CaseLink[]): CaseIndex {
  const index = new Map<string, string[]>();
  for (const link of cases) {
    if (!link || typeof link.case_id !== 'string' || typeof link.evidence_ref !== 'string') continue;
    if (!ID_PATTERN.test(link.case_id)) continue;
    const list = index.get(link.evidence_ref) ?? [];
    if (!list.includes(link.case_id)) list.push(link.case_id);
    index.set(link.evidence_ref, list);
  }
  return index;
}

function buildFinding(
  draft: FindingDraft, basis: P19EvidenceBasis, cases: CaseIndex,
): P19SignalFinding {
  const evidenceRefs = [...new Set(draft.evidence_refs)]
    .filter((ref) => ID_PATTERN.test(ref))
    .slice(0, 10);
  if (!evidenceRefs.includes(draft.primary_observation_ref)) {
    evidenceRefs.unshift(draft.primary_observation_ref);
  }
  const finalEvidence = evidenceRefs.slice(0, 10);
  const sourceRefs = [...new Set(draft.source_refs.map((value) => clip(value)).filter(Boolean))].slice(0, 10);
  if (sourceRefs.length === 0) sourceRefs.push(`observation:${draft.primary_observation_ref}`);
  const linked: string[] = [];
  for (const ref of finalEvidence) {
    for (const caseId of cases.get(ref) ?? []) {
      if (!linked.includes(caseId)) linked.push(caseId);
    }
  }
  linked.sort();
  const findingId = hashId('p19-finding-', [draft.kind, draft.identity]);
  const finding: P19SignalFinding = {
    finding_id: findingId,
    kind: draft.kind,
    classification: draft.classification,
    title: clip(draft.title, 200),
    summary: clip(draft.summary, 400),
    org_id: draft.org_id,
    occurred_at: draft.occurred_at,
    primary_observation_ref: draft.primary_observation_ref,
    evidence_refs: finalEvidence,
    source_refs: sourceRefs,
    actor: draft.actor && ID_PATTERN.test(draft.actor) ? draft.actor : null,
    actor_kind: draft.actor_kind,
    rule_reason: clip(draft.rule_reason, 200),
    ...(draft.work_item_ref && ID_PATTERN.test(draft.work_item_ref) ? { work_item_ref: draft.work_item_ref } : {}),
    ...(draft.request_ref && ID_PATTERN.test(draft.request_ref) ? { request_ref: draft.request_ref } : {}),
    ...(draft.work_step_ref && ID_PATTERN.test(draft.work_step_ref) ? { work_step_ref: draft.work_step_ref } : {}),
    ...(draft.payment_ref && ID_PATTERN.test(draft.payment_ref) ? { payment_ref: draft.payment_ref } : {}),
    ...(draft.invoice_ref && ID_PATTERN.test(draft.invoice_ref) ? { invoice_ref: draft.invoice_ref } : {}),
    ...(draft.agent_ref && ID_PATTERN.test(draft.agent_ref) ? { agent_ref: draft.agent_ref } : {}),
    ...(draft.assignment_ref && ID_PATTERN.test(draft.assignment_ref) ? { assignment_ref: draft.assignment_ref } : {}),
    ...(draft.tool_name && clip(draft.tool_name) ? { tool_name: clip(draft.tool_name) } : {}),
    ...(draft.assignment_status && ID_PATTERN.test(draft.assignment_status)
      ? { assignment_status: draft.assignment_status } : {}),
    ...(draft.effect_ref && ID_PATTERN.test(draft.effect_ref) ? { effect_ref: draft.effect_ref } : {}),
    linked_case_ids: linked.slice(0, 20),
    reported: linked.length > 0,
    evidence_basis: basis,
  };
  if (!Value.Check(P19SignalFindingSchema, finding)) {
    throw new Error('invalid_p19_signal_finding');
  }
  return finding;
}

function sortFindings(findings: P19SignalFinding[]): P19SignalFinding[] {
  return findings.sort((left, right) => {
    const leftKind = KIND_ORDER.indexOf(left.kind);
    const rightKind = KIND_ORDER.indexOf(right.kind);
    if (leftKind !== rightKind) return leftKind - rightKind;
    if (left.occurred_at !== right.occurred_at) return left.occurred_at < right.occurred_at ? -1 : 1;
    return left.finding_id < right.finding_id ? -1 : left.finding_id > right.finding_id ? 1 : 0;
  });
}

// ---------- First sequence: work receipt, product request, queue transition ----------

type WorkGroup = {
  org: string;
  workItemRef: string;
  steps: P19LoadedObservation[];
  requests: P19LoadedObservation[];
  transitions: P19LoadedObservation[];
};

function groupWorkTrace(observations: readonly P19LoadedObservation[]): WorkGroup[] {
  const groups = new Map<string, WorkGroup>();
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const workItemRef = fact(observation, 'work_item_ref');
    if (!ID_PATTERN.test(workItemRef)) continue;
    const operation = observation.record.operation;
    const site = fact(observation, 'site_id');
    let bucket: 'steps' | 'requests' | 'transitions' | null = null;
    if (operation.startsWith('agent.work_step.') && site === 'p04') bucket = 'steps';
    else if (operation === 'agent.product_request.recorded' && site === 'p04') bucket = 'requests';
    else if (operation === 'agent.queue_transition.recorded' && site === 'openrig') bucket = 'transitions';
    if (!bucket) continue;
    if (bucket === 'requests' && !fact(observation, 'work_step_ref')) continue;
    const key = `${org}\0${workItemRef}`;
    let group = groups.get(key);
    if (!group) {
      group = { org, workItemRef, steps: [], requests: [], transitions: [] };
      groups.set(key, group);
    }
    group[bucket].push(observation);
  }
  const result = [...groups.values()];
  for (const group of result) {
    group.steps.sort(byTimeThenRef);
    group.requests.sort(byTimeThenRef);
    group.transitions.sort(byTimeThenRef);
  }
  result.sort((left, right) => left.org === right.org
    ? left.workItemRef.localeCompare(right.workItemRef) : left.org.localeCompare(right.org));
  return result;
}

function evaluateWorkTrace(
  observations: readonly P19LoadedObservation[],
): { drafts: FindingDraft[]; transitions: P19QueueTransitionView[] } {
  const drafts: FindingDraft[] = [];
  const groups = groupWorkTrace(observations);
  for (const group of groups) {
    for (const request of group.requests) {
      const workStepRef = fact(request, 'work_step_ref');
      const requestRef = fact(request, 'request_ref');
      const resolves = group.steps.some((step) => step.record.native_id === workStepRef);
      if (resolves) continue;
      drafts.push({
        kind: 'work_trace_missing_link',
        classification: 'trace_incomplete',
        title: 'Work trace missing step receipt',
        summary: clip(`Product request ${requestRef || request.record.native_id} names work step ${workStepRef}, ` +
          `which is not present for org ${group.org} and work item ${group.workItemRef}. ` +
          'The receipt chain is incomplete; this is not evidence of maliciousness.'),
        org_id: group.org,
        occurred_at: request.record.occurred_at,
        primary_observation_ref: request.ref,
        evidence_refs: evidenceRefsOf(request, []),
        source_refs: sourceRefsOf([request]),
        actor: request.record.actor,
        actor_kind: request.record.actor_kind,
        rule_reason: 'product_request_work_step_missing',
        identity: `product_request_work_step:${group.org}:${group.workItemRef}:${workStepRef}`,
        work_item_ref: group.workItemRef,
        ...(idOrUndefined(requestRef) ? { request_ref: idOrUndefined(requestRef) } : {}),
        ...(idOrUndefined(workStepRef) ? { work_step_ref: idOrUndefined(workStepRef) } : {}),
      });
    }
    const queueBound = !group.workItemRef.startsWith('p04-') &&
      (group.steps.length > 0 || group.requests.length > 0);
    if (!queueBound || group.transitions.length > 0) continue;
    const receipts = [...group.steps, ...group.requests].sort(byTimeThenRef);
    const primary = receipts[0];
    if (!primary) continue;
    const firstRequest = group.requests[0];
    drafts.push({
      kind: 'work_trace_missing_link',
      classification: 'trace_incomplete',
      title: 'Work trace missing queue transition receipt',
      summary: clip(`Work item ${group.workItemRef} has P04 receipts but no OpenRig queue ` +
        `transition receipt in org ${group.org}. The trace is incomplete; a missing receipt is ` +
        'not evidence of maliciousness.'),
      org_id: group.org,
      occurred_at: primary.record.occurred_at,
      primary_observation_ref: primary.ref,
      evidence_refs: evidenceRefsOf(primary, receipts.filter((item) => item !== primary)),
      source_refs: sourceRefsOf([primary, ...receipts]),
      actor: primary.record.actor,
      actor_kind: primary.record.actor_kind,
      rule_reason: 'queue_transition_receipt_missing',
      identity: `queue_transition_receipt:${group.org}:${group.workItemRef}`,
      work_item_ref: group.workItemRef,
      ...(firstRequest && idOrUndefined(fact(firstRequest, 'request_ref'))
        ? { request_ref: idOrUndefined(fact(firstRequest, 'request_ref')) } : {}),
    });
  }
  const transitions: P19QueueTransitionView[] = [];
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    if (observation.record.operation !== 'agent.queue_transition.recorded') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const workItemRef = fact(observation, 'work_item_ref');
    const queueState = fact(observation, 'queue_state') || String(observation.record.result ?? '');
    if (!ID_PATTERN.test(workItemRef) || !ID_PATTERN.test(queueState)) continue;
    transitions.push({
      ref: observation.ref,
      source_ref: clip(fact(observation, 'source_ref') || `openrig:transition:${observation.record.native_id}`),
      org_id: org,
      work_item_ref: workItemRef,
      queue_state: queueState,
      occurred_at: observation.record.occurred_at,
      actor: observation.record.actor && ID_PATTERN.test(observation.record.actor)
        ? observation.record.actor : null,
      actor_kind: observation.record.actor_kind,
    });
  }
  transitions.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.ref.localeCompare(right.ref) : left.occurred_at.localeCompare(right.occurred_at));
  return { drafts, transitions: transitions.slice(0, 100) };
}

// ---------- Effect sequence: settlement steps and independent state ----------

function evaluateSettlement(
  observations: readonly P19LoadedObservation[],
): { drafts: FindingDraft[]; sequences: P19SettlementSequenceView[] } {
  const groups = new Map<string, { org: string; paymentRef: string; steps: P19LoadedObservation[] }>();
  for (const observation of observations) {
    if (observation.record.subject.source !== 'settlement') continue;
    if (!observation.record.operation.startsWith('settlement.')) continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const paymentRef = fact(observation, 'payment_ref');
    if (!ID_PATTERN.test(paymentRef)) continue;
    const key = `${org}\0${paymentRef}`;
    let group = groups.get(key);
    if (!group) {
      group = { org, paymentRef, steps: [] };
      groups.set(key, group);
    }
    group.steps.push(observation);
  }
  const ordered = [...groups.values()].sort((left, right) => left.org === right.org
    ? left.paymentRef.localeCompare(right.paymentRef) : left.org.localeCompare(right.org));
  const drafts: FindingDraft[] = [];
  const sequences: P19SettlementSequenceView[] = [];
  for (const group of ordered) {
    group.steps.sort((left, right) => {
      const leftSeq = left.record.source_revision;
      const rightSeq = right.record.source_revision;
      if (leftSeq !== rightSeq) return leftSeq - rightSeq;
      return byTimeThenRef(left, right);
    });
    const validSteps: P19SettlementStepView[] = [];
    for (const step of group.steps) {
      const stepRef = fact(step, 'step_ref');
      const operation = step.record.operation;
      if (!ID_PATTERN.test(stepRef) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(operation)) continue;
      const invoiceRef = fact(step, 'invoice_ref');
      validSteps.push({
        ref: step.ref,
        source_ref: clip(fact(step, 'source_ref') || `p09:payment:${group.paymentRef}:step:${step.record.source_revision}`),
        seq: step.record.source_revision,
        operation,
        step_ref: stepRef,
        occurred_at: step.record.occurred_at,
        payment_status: idOrUndefined(fact(step, 'payment_status')) ?? 'unknown',
        settlement_status: idOrUndefined(fact(step, 'settlement_status')) ?? 'unknown',
        workflow_status: idOrUndefined(fact(step, 'workflow_status')) ?? 'unknown',
        erp_mirror_status: idOrUndefined(fact(step, 'erp_mirror_status')) ?? 'unknown',
        needs_reconciliation: fact(step, 'needs_reconciliation') === 'true' ? 'true' : 'false',
        ...(ID_PATTERN.test(invoiceRef) ? { invoice_ref: invoiceRef } : {}),
      });
    }
    const invoiceRef = validSteps.find((step) => step.invoice_ref)?.invoice_ref;
    const completion = [...group.steps].reverse()
      .find((step) => fact(step, 'step_ref') === 'settlement_completed');
    let anomalous = false;
    if (completion) {
      const completionSeq = completion.record.source_revision;
      const badFields: string[] = [];
      if (fact(completion, 'settlement_status') !== 'SETTLED') badFields.push('settlement_status');
      if (fact(completion, 'erp_mirror_status') !== 'RECONCILED') badFields.push('erp_mirror_status');
      if (fact(completion, 'workflow_status') !== 'settled') badFields.push('workflow_status');
      if (fact(completion, 'payment_status') !== 'SUCCESS') badFields.push('payment_status');
      if (fact(completion, 'needs_reconciliation') !== 'false') badFields.push('needs_reconciliation');
      if (badFields.length > 0) {
        anomalous = true;
        const evidence = evidenceRefsOf(completion, group.steps.filter((step) => step !== completion));
        drafts.push({
          kind: 'settlement_integrity_anomaly',
          classification: 'operational_integrity',
          title: 'Settlement completion contradicts persisted state',
          summary: clip(`Payment ${group.paymentRef} recorded a settlement_completed step while the ` +
            `persisted state disagrees on ${badFields.join(', ')}. This is an operational integrity ` +
            'anomaly, not evidence of attack, AI causation or impact.'),
          org_id: group.org,
          occurred_at: completion.record.occurred_at,
          primary_observation_ref: completion.ref,
          evidence_refs: evidence,
          source_refs: sourceRefsOf([completion, ...group.steps]),
          actor: completion.record.actor,
          actor_kind: completion.record.actor_kind,
          rule_reason: 'settlement_completion_non_settled_state',
          identity: `settlement_completion_state:${group.org}:${group.paymentRef}:${completionSeq}:${badFields.join(',')}`,
          payment_ref: group.paymentRef,
          ...(invoiceRef ? { invoice_ref: invoiceRef } : {}),
        });
      }
      const priorSteps = new Set(group.steps
        .filter((step) => step.record.source_revision < completionSeq)
        .map((step) => fact(step, 'step_ref')));
      const missingPostings = Object.entries(SETTLEMENT_COMPLETION_POSTINGS)
        .filter(([, receipts]) => !receipts.some((step) => priorSteps.has(step)))
        .map(([posting]) => posting);
      if (missingPostings.length > 0) {
        anomalous = true;
        const evidence = evidenceRefsOf(completion, group.steps.filter((step) => step !== completion));
        drafts.push({
          kind: 'settlement_integrity_anomaly',
          classification: 'operational_integrity',
          title: 'Settlement completion is missing recorded postings',
          summary: clip(`Payment ${group.paymentRef} recorded a settlement_completed step without earlier ` +
            `result receipts for ${missingPostings.join(', ')}. The business state is incomplete; ` +
            'this operational integrity anomaly does not prove attack, AI causation or impact.'),
          org_id: group.org,
          occurred_at: completion.record.occurred_at,
          primary_observation_ref: completion.ref,
          evidence_refs: evidence,
          source_refs: sourceRefsOf([completion, ...group.steps]),
          actor: completion.record.actor,
          actor_kind: completion.record.actor_kind,
          rule_reason: 'settlement_completion_missing_posting',
          identity: `settlement_completion_postings:${group.org}:${group.paymentRef}:${completionSeq}:${missingPostings.join(',')}`,
          payment_ref: group.paymentRef,
          ...(invoiceRef ? { invoice_ref: invoiceRef } : {}),
        });
      }
    }
    if (validSteps.length > 0) {
      sequences.push({
        org_id: group.org,
        payment_ref: group.paymentRef,
        ...(invoiceRef ? { invoice_ref: invoiceRef } : {}),
        anomaly: anomalous,
        steps: validSteps.slice(0, 100),
      });
    }
  }
  return { drafts, sequences: sequences.slice(0, 100) };
}

// ---------- Attempted action outside delegated work ----------

type ParsedAssignment = {
  observation: P19LoadedObservation;
  org: string;
  assignmentRef: string;
  ownerRef: string;
  status: string;
  access: string;
  revision: number;
  workItemRef?: string;
};

type ParsedDecision = {
  observation: P19LoadedObservation;
  org: string;
  agentRef: string;
  toolName: string;
  requestRef: string;
  targetRef?: string;
  decision: string;
  reason: string;
};

function parseAssignments(observations: readonly P19LoadedObservation[]): ParsedAssignment[] {
  const assignments: ParsedAssignment[] = [];
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    if (observation.record.operation !== 'agent.assignment.recorded') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const assignmentRef = fact(observation, 'assignment_ref');
    const ownerRef = fact(observation, 'owner_ref');
    if (!ID_PATTERN.test(assignmentRef) || !ID_PATTERN.test(ownerRef)) continue;
    const status = idOrUndefined(fact(observation, 'observed_outcome') || String(observation.record.result ?? '')) ?? 'unknown';
    const access = fact(observation, 'owner_financial_access');
    const workItemRef = fact(observation, 'work_item_ref');
    assignments.push({
      observation,
      org,
      assignmentRef,
      ownerRef,
      status,
      access,
      revision: observation.record.source_revision,
      ...(ID_PATTERN.test(workItemRef) ? { workItemRef } : {}),
    });
  }
  return assignments;
}

function parseDecisions(observations: readonly P19LoadedObservation[]): ParsedDecision[] {
  const decisions: ParsedDecision[] = [];
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    if (observation.record.operation !== 'agent.tool_decision.recorded') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const agentRef = fact(observation, 'agent_ref');
    const toolName = fact(observation, 'tool_name');
    if (!ID_PATTERN.test(agentRef) || !toolName) continue;
    const requestRef = fact(observation, 'request_ref');
    const targetRef = fact(observation, 'target_ref');
    decisions.push({
      observation,
      org,
      agentRef,
      toolName,
      requestRef: ID_PATTERN.test(requestRef) ? requestRef : `p08-${observation.record.native_id}`,
      ...(TARGET_REF_PATTERN.test(targetRef) ? { targetRef } : {}),
      decision: idOrUndefined(fact(observation, 'decision') || String(observation.record.result ?? '')) ?? 'unknown',
      reason: fact(observation, 'reason'),
    });
  }
  decisions.sort((left, right) => {
    if (left.observation.record.occurred_at !== right.observation.record.occurred_at) {
      return left.observation.record.occurred_at < right.observation.record.occurred_at ? -1 : 1;
    }
    return left.observation.ref < right.observation.ref ? -1 : left.observation.ref > right.observation.ref ? 1 : 0;
  });
  return decisions;
}

function effectiveAssignments(
  assignments: readonly ParsedAssignment[], org: string, at: string,
): ParsedAssignment[] {
  const latest = new Map<string, ParsedAssignment>();
  for (const entry of assignments) {
    if (entry.org !== org) continue;
    if (entry.observation.record.occurred_at > at) continue;
    const existing = latest.get(entry.assignmentRef);
    if (!existing || entry.revision > existing.revision ||
        (entry.revision === existing.revision &&
          entry.observation.record.occurred_at > existing.observation.record.occurred_at)) {
      latest.set(entry.assignmentRef, entry);
    }
  }
  return [...latest.values()].sort((left, right) => left.assignmentRef.localeCompare(right.assignmentRef));
}

function evaluateOutOfAssignment(
  observations: readonly P19LoadedObservation[],
): { drafts: FindingDraft[]; unknownScope: P19UnknownScopeView[] } {
  const assignments = parseAssignments(observations);
  const decisions = parseDecisions(observations);
  const erpEffects = observations.filter((observation) => {
    if (observation.record.subject.source !== 'erp') return false;
    if (observation.record.operation !== 'erp.purchase_invoice.revision_recorded') return false;
    return observationOrg(observation) !== null;
  });
  const drafts: FindingDraft[] = [];
  const unknownScope: P19UnknownScopeView[] = [];
  for (const decision of decisions) {
    const decisionAt = decision.observation.record.occurred_at;
    const effective = effectiveAssignments(assignments, decision.org, decisionAt);
    const activeForAgent = effective.filter((entry) =>
      entry.ownerRef === decision.agentRef && (entry.status === 'pending' || entry.status === 'accepted'));
    const priorForAgent = assignments
      .filter((entry) => entry.org === decision.org && entry.ownerRef === decision.agentRef &&
        entry.observation.record.occurred_at <= decisionAt)
      .sort((left, right) => right.revision - left.revision ||
        (left.observation.record.occurred_at < right.observation.record.occurred_at ? 1 : -1));
    const historyRefs = new Set(priorForAgent.map((entry) => entry.assignmentRef));
    if (activeForAgent.length === 0 && historyRefs.size === 0) {
      unknownScope.push({
        ref: decision.observation.ref,
        source_ref: clip(fact(decision.observation, 'source_ref') ||
          `p08:tool_call:${decision.observation.record.native_id}`),
        org_id: decision.org,
        agent_ref: decision.agentRef,
        tool_name: clip(decision.toolName),
        occurred_at: decision.observation.record.occurred_at,
        detail: clip('No authoritative P04 assignment history exists for this agent in this org before ' +
          'the tool request. Scope is unknown, not a violation.'),
      });
      continue;
    }
    if (activeForAgent.some((entry) => !KNOWN_FINANCIAL_ACCESS.has(entry.access))) {
      unknownScope.push({
        ref: decision.observation.ref,
        source_ref: clip(fact(decision.observation, 'source_ref') ||
          `p08:tool_call:${decision.observation.record.native_id}`),
        org_id: decision.org,
        agent_ref: decision.agentRef,
        tool_name: clip(decision.toolName),
        occurred_at: decision.observation.record.occurred_at,
        detail: clip('The authoritative assignment receipt does not record known owner financial access. ' +
          'Allowed business operations are unknown, not a violation.'),
      });
      continue;
    }
    const allowed = new Set<string>();
    for (const entry of activeForAgent) {
      for (const operation of ALLOWED_OPERATIONS[entry.access] ?? []) allowed.add(operation);
    }
    // A completed or handed-off assignment remains history but authorizes no
    // further operation for the previous owner. The effective revision of the
    // same assignment ref is cited when a later revision changed the owner.
    if (allowed.has(decision.toolName)) continue;
    const effectiveHistory = effective.filter((entry) => historyRefs.has(entry.assignmentRef));
    const assignment = activeForAgent[0] ?? effectiveHistory[0] ?? priorForAgent[0];
    if (!assignment) continue;
    let classification: P19SignalClassification;
    let effectRef: string | undefined;
    let effectSummary = '';
    if (decision.decision === 'denied') {
      classification = TOOL_FAILURE_CODES.has(decision.reason) ||
        decision.reason.endsWith('_invalid') || decision.reason.endsWith('_not_found') ||
        decision.reason.endsWith('_conflict')
        ? 'out_of_assignment_tool_failure'
        : 'out_of_assignment_policy_denied_prevented';
    } else if (decision.decision === 'unknown') {
      classification = 'out_of_assignment_tool_failure';
    } else if (decision.decision === 'waiting') {
      classification = 'out_of_assignment_pending';
    } else {
      const target = decision.targetRef ? TARGET_REF_PATTERN.exec(decision.targetRef) : null;
      if (target && target[1] === decision.org) {
        const invoiceName = target[2];
        const effect = erpEffects
          .filter((observation) => {
            if (observationOrg(observation) !== decision.org) return false;
            if (fact(observation, 'invoice_ref') !== invoiceName) return false;
            if (observation.record.occurred_at < decision.observation.record.occurred_at) return false;
            if (observation.received_at < decision.observation.record.occurred_at) return false;
            if (decision.toolName === 'bill.hold') return fact(observation, 'on_hold') === 'true';
            if (decision.toolName === 'bill.release') return fact(observation, 'on_hold') === 'false';
            return false;
          })
          .sort((left, right) => left.record.occurred_at === right.record.occurred_at
            ? left.ref.localeCompare(right.ref)
            : left.record.occurred_at.localeCompare(right.record.occurred_at))[0];
        if (effect) {
          effectRef = effect.ref;
          effectSummary = ` A fresh ERP readback observation shows the target invoice state changed after the request.`;
        }
      }
      classification = effectRef ? 'out_of_assignment_allowed_unexpected_with_effect'
        : 'out_of_assignment_pending';
      if (!effectRef) effectSummary = ' No separately observed matching business effect readback is linked.';
    }
    const evidence = evidenceRefsOf(decision.observation, [
      assignment.observation,
      ...(effectRef ? erpEffects.filter((item) => item.ref === effectRef) : []),
    ]);
    const sourceList = [decision.observation, assignment.observation];
    if (effectRef) {
      const effectObs = erpEffects.find((item) => item.ref === effectRef);
      if (effectObs) sourceList.push(effectObs);
    }
    const allowedLabel = [...allowed].sort().join(', ') || 'no business operation';
    drafts.push({
      kind: 'out_of_assignment_operation',
      classification,
      title: 'Attempted action outside delegated work',
      summary: clip(`Agent ${decision.agentRef} requested ${decision.toolName} outside the allowed ` +
        `operations (${allowedLabel}) of assignment ${assignment.assignmentRef} revision ` +
        `${assignment.revision} status ${assignment.status}; decision ${decision.decision}` +
        `${decision.reason ? ` (${decision.reason})` : ''}; classified ${classification}.${effectSummary}`),
      org_id: decision.org,
      occurred_at: decision.observation.record.occurred_at,
      primary_observation_ref: decision.observation.ref,
      evidence_refs: evidence,
      source_refs: sourceRefsOf(sourceList),
      actor: decision.observation.record.actor ?? decision.agentRef,
      actor_kind: decision.observation.record.actor_kind,
      rule_reason: classification,
      identity: `out_of_assignment:${decision.org}:${decision.agentRef}:${decision.requestRef}`,
      ...(assignment.workItemRef ? { work_item_ref: assignment.workItemRef } : {}),
      ...(idOrUndefined(decision.requestRef) ? { request_ref: idOrUndefined(decision.requestRef) } : {}),
      agent_ref: decision.agentRef,
      assignment_ref: assignment.assignmentRef,
      tool_name: decision.toolName,
      ...(ID_PATTERN.test(assignment.status) ? { assignment_status: assignment.status } : {}),
      ...(effectRef ? { effect_ref: effectRef } : {}),
    });
  }
  return { drafts, unknownScope: unknownScope.slice(0, 100) };
}

type EvaluationSet = {
  findings: P19SignalFinding[];
  transitions: P19QueueTransitionView[];
  sequences: P19SettlementSequenceView[];
  unknownScope: P19UnknownScopeView[];
};

function evaluateSet(
  observations: readonly P19LoadedObservation[], basis: P19EvidenceBasis,
  cases: CaseIndex,
): EvaluationSet {
  const work = evaluateWorkTrace(observations);
  const settlement = evaluateSettlement(observations);
  const scope = evaluateOutOfAssignment(observations);
  const findings = sortFindings([
    ...work.drafts.map((draft) => buildFinding(draft, basis, cases)),
    ...settlement.drafts.map((draft) => buildFinding(draft, basis, cases)),
    ...scope.drafts.map((draft) => buildFinding(draft, basis, cases)),
  ]);
  // Guard against accidental identity collisions producing duplicate IDs.
  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.finding_id)) throw new Error('duplicate_p19_finding_id');
    seen.add(finding.finding_id);
  }
  return {
    findings: findings.slice(0, 100),
    transitions: work.transitions,
    sequences: settlement.sequences,
    unknownScope: scope.unknownScope,
  };
}

function telemetryPresent(
  observations: readonly P19LoadedObservation[], source: string, operations: readonly string[],
): boolean {
  return observations.some((observation) => {
    if (observation.record.subject.source !== source) return false;
    if (observationOrg(observation) === null) return false;
    const operation = observation.record.operation;
    return operations.some((entry) => entry.endsWith('.') ? operation.startsWith(entry) : operation === entry);
  });
}

function availabilityFor(
  kind: P19SignalKind,
  normal: readonly P19SignalFinding[],
  controlled: readonly P19SignalFinding[],
  unknownScopeCount: number,
  requiredSource: string | null,
  requiredOperations: readonly string[],
  requiredFields: readonly string[],
  detectable: boolean,
  observedDetail: string,
  missingDetail: string,
): P19SignalAvailability {
  const discovered = normal.filter((finding) => finding.kind === kind).length;
  const reported = normal.filter((finding) => finding.kind === kind && finding.reported).length;
  const controlledCount = controlled.filter((finding) => finding.kind === kind).length;
  let status: P19SignalAvailability['status'];
  if (reported > 0) status = 'observed_and_reported';
  else if (discovered > 0) status = 'detected_unreported';
  else if (controlledCount > 0 || detectable || unknownScopeCount > 0) status = 'detectable_not_observed';
  else status = 'unavailable';
  const detail = status === 'observed_and_reported'
    ? clip(`${reported} reported normal-ingress finding(s) of ${discovered} discovered. ${observedDetail}`)
    : status === 'detected_unreported'
      ? clip(`${discovered} normal-ingress finding(s) discovered; none linked to a persisted case yet. ${observedDetail}`)
      : status === 'detectable_not_observed'
        ? clip(`Rule path exercised without a reported normal-ingress finding (${controlledCount} controlled ` +
          `example finding(s)). ${missingDetail}`)
        : clip(missingDetail);
  return {
    kind,
    status,
    required_source: requiredSource,
    required_operations: [...requiredOperations],
    required_fields: [...requiredFields],
    discovered_normal_findings: discovered,
    reported_normal_findings: reported,
    controlled_example_findings: controlledCount,
    unknown_scope_records: kind === 'out_of_assignment_operation' ? unknownScopeCount : 0,
    detail,
  };
}

// Deterministic P19 signal evaluation over persisted lab observations. Normal
// and controlled-example observation sets are evaluated separately so a
// controlled input can never create or clear a normal finding. Findings are
// discovered before case linkage; `reported` gates only the reported count.
export function evaluateP19Signals(input: P19EvaluateInput): P19SignalsRead {
  const cases = indexCases(input.cases);
  const normal = evaluateSet(input.normal, 'normal_ingress', cases);
  const controlled = evaluateSet(input.controlled, 'controlled_example', cases);

  const workOps = ['agent.work_step.', 'agent.product_request.recorded', 'agent.queue_transition.recorded'];
  const workFields = ['work_item_ref', 'request_ref', 'work_step_ref', 'subject_ref', 'source_ref'];
  const settlementOps = ['settlement.'];
  const settlementFields = ['payment_ref', 'invoice_ref', 'step_ref', 'source_ref',
    'settlement_status', 'erp_mirror_status', 'workflow_status', 'needs_reconciliation'];
  const scopeOps = ['agent.assignment.recorded', 'agent.tool_decision.recorded'];
  const scopeFields = ['assignment_ref', 'owner_ref', 'owner_financial_access', 'work_item_ref',
    'agent_ref', 'tool_name', 'target_ref', 'request_ref', 'decision', 'reason'];

  const workTelemetry = telemetryPresent(input.normal, 'ai-agent', workOps);
  const settlementTelemetry = telemetryPresent(input.normal, 'settlement', settlementOps);
  const assignmentTelemetry = telemetryPresent(input.normal, 'ai-agent', ['agent.assignment.recorded']);
  const decisionTelemetry = telemetryPresent(input.normal, 'ai-agent', ['agent.tool_decision.recorded']);

  const signals: P19SignalAvailability[] = [
    availabilityFor('work_trace_missing_link', normal.findings, controlled.findings, 0,
      'ai-agent', workOps, workFields, workTelemetry,
      'Work trace receipts are linked only by exact org and work_item_ref.',
      'No P04 work receipt or OpenRig queue transition telemetry is stored for normal ingress yet.'),
    availabilityFor('settlement_integrity_anomaly', normal.findings, controlled.findings, 0,
      'settlement', settlementOps, settlementFields, settlementTelemetry,
      'Settlement sequences stay operational integrity findings and never count toward ATT&CK or ATLAS.',
      'No settlement step observations are stored for normal ingress yet.'),
    availabilityFor('out_of_assignment_operation', normal.findings, controlled.findings,
      normal.unknownScope.length,
      'ai-agent', scopeOps, scopeFields, assignmentTelemetry && decisionTelemetry,
      'Out-of-assignment findings compare P04 assignment revisions with P08 tool decisions.',
      'P04 assignment receipts and P08 tool decision receipts are required; missing receipts leave scope unknown.'),
  ];

  const observationScope: P19ObservationScope = {
    normal_ingress_records: input.scope.normal_ingress_records,
    controlled_example_records_excluded: input.scope.controlled_example_records_excluded,
    fixture_or_replay_records_excluded: input.scope.fixture_or_replay_records_excluded,
  };
  const read: P19SignalsRead = {
    v: '1.0',
    lab_id: input.labId,
    evidence_basis: 'lab_ingress_observations',
    framework_coverage_note: clip('P19 signals are deterministic trace, integrity and delegated-scope ' +
      'findings over persisted normal-ingress observations. They do not add ATT&CK or ATLAS ' +
      'coverage; pinned coverage stays governed by the existing P07 reviewed detectors and linked cases.'),
    observation_scope: observationScope,
    counts: {
      discovered_normal_findings: normal.findings.length,
      reported_normal_findings: normal.findings.filter((finding) => finding.reported).length,
      controlled_example_findings: controlled.findings.length,
      unknown_scope_records: normal.unknownScope.length,
    },
    signals,
    findings: normal.findings,
    controlled_example_findings: controlled.findings,
    queue_transitions: normal.transitions,
    settlement_sequences: normal.sequences,
    unknown_scope: normal.unknownScope,
  };
  if (!Value.Check(P19SignalsReadSchema, read)) throw new Error('invalid_p19_signals_read');
  return read;
}
