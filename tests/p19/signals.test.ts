import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { P19SignalsRead } from '../../packages/contracts/p19.js';
import type { NativeObservationRecord } from '../../packages/contracts/v1.js';
import {
  evaluateP19Signals, type P19CaseLink, type P19EvaluateInput, type P19LoadedObservation,
} from '../../packages/p19/signals.js';

type ObsInput = {
  ref: string;
  source: NativeObservationRecord['subject']['source'];
  org?: string;
  native_id?: string;
  revision?: number;
  occurred_at: string;
  actor?: string | null;
  actor_kind?: NativeObservationRecord['actor_kind'];
  operation: string;
  result: string;
  facts: Record<string, string>;
  received_at?: string;
};

function obs(input: ObsInput): P19LoadedObservation {
  const actor = input.actor === undefined ? 'svc-connector' : input.actor;
  const actorKind = input.actor_kind ?? (actor === null ? 'unknown' : 'service');
  const facts = Object.fromEntries(Object.entries(input.facts).filter(([, value]) => value !== ''));
  return {
    ref: input.ref,
    received_at: input.received_at ?? input.occurred_at,
    record: {
      v: '1.0',
      subject: { org_id: input.org ?? 'org-a', source: input.source, native_invoice_id: 'scope-1' },
      native_id: input.native_id ?? `native-${input.ref}`,
      source_revision: input.revision ?? 1,
      occurred_at: input.occurred_at,
      actor,
      actor_kind: actorKind,
      record_kind: 'native_observation',
      operation: input.operation,
      result: input.result,
      facts: facts as NativeObservationRecord['facts'],
    },
  };
}

function evaluate(
  normal: P19LoadedObservation[], controlled: P19LoadedObservation[] = [],
  cases: P19CaseLink[] = [],
): P19SignalsRead {
  const input: P19EvaluateInput = {
    labId: 'copperline', normal, controlled, cases,
    scope: {
      normal_ingress_records: normal.length,
      controlled_example_records_excluded: controlled.length,
      fixture_or_replay_records_excluded: 0,
    },
  };
  const read = evaluateP19Signals(input);
  assert.equal(Value.Check(P19SignalsRead, read), true);
  return read;
}

function at(offsetSeconds: number): string {
  return new Date(Date.parse('2026-12-27T10:00:00.000Z') + offsetSeconds * 1000).toISOString();
}

// ---------- work trace fixtures ----------

function p04Step(ref: string, subjectRef: string, nativeId: string, overrides: {
  workItemRef?: string; org?: string; at: string; actor?: string | null; operation?: string;
  status?: string; orgScope?: string;
}) {
  return obs({
    ref, source: 'ai-agent', native_id: nativeId, occurred_at: overrides.at,
    actor: overrides.actor === undefined ? 'finch-billing' : overrides.actor,
    operation: `agent.work_step.${overrides.operation ?? 'resolve'}`,
    result: overrides.status ?? 'resolved',
    org: overrides.org,
    facts: {
      site_id: 'p04', tool_name: 'p04.work_step',
      work_item_ref: overrides.workItemRef ?? 'qitem-p04-100',
      subject_ref: subjectRef,
      actor_ref: overrides.actor === null ? 'unknown' : 'finch-billing',
      principal_ref: 'finch-billing',
      observed_outcome: overrides.status ?? 'resolved',
      revision: '2',
      org_scope: overrides.orgScope ?? overrides.org ?? 'org-a',
      source_ref: `p04:${subjectRef}`,
      resolution_ref: 'resolution-1',
    },
  });
}

function productRequest(ref: string, workStepRef: string, workItemRef: string, at: string) {
  return obs({
    ref, source: 'ai-agent', occurred_at: at, actor: null, actor_kind: 'unknown',
    operation: 'agent.product_request.recorded', result: 'resolved',
    facts: {
      site_id: 'p04', request_ref: 'req-100',
      work_step_ref: workStepRef,
      work_item_ref: workItemRef,
      operation_name: 'resolve', tool_name: 'p04.coordinator',
      subject_ref: 'obligation:ob-1', principal_ref: 'finch-billing',
      source_ref: 'p04:request:req-100',
      route_state: 'not_recorded', session_state: 'not_recorded',
    },
  });
}

function openrigTransition(ref: string, workItemRef: string, at: string, state = 'pending', org = 'org-a') {
  return obs({
    ref, source: 'ai-agent', org, native_id: `openrig-transition-${ref}`, occurred_at: at,
    actor: 'openrig-tick-session',
    operation: 'agent.queue_transition.recorded', result: state,
    facts: {
      site_id: 'openrig', tool_name: 'openrig.queue_transition',
      work_item_ref: workItemRef, subject_ref: workItemRef,
      actor_ref: 'tick-session', queue_state: state,
      identity_provenance: 'claimed:v1', observed_outcome: state,
      org_scope: org, source_ref: `openrig:transition:${ref}`,
    },
  });
}

test('P19 work trace joins only exact org and work_item_ref and keeps queue transitions separate', async (t) => {
  await t.test('complete queue-bound chain produces no finding and lists the transition', () => {
    const step = p04Step('obs-step-1', 'obligation:ob-1', 'p04-work-step-resolve-ob1-r2',
      { at: at(10), workItemRef: 'qitem-p04-100' });
    const request = productRequest('obs-req-1', 'p04-work-step-resolve-ob1-r2', 'qitem-p04-100', at(10));
    const transition = openrigTransition('obs-tr-1', 'qitem-p04-100', at(20));
    const read = evaluate([step, request, transition]);
    assert.deepEqual(read.findings, []);
    assert.equal(read.queue_transitions.length, 1);
    assert.equal(read.queue_transitions[0]!.work_item_ref, 'qitem-p04-100');
    assert.equal(read.queue_transitions[0]!.queue_state, 'pending');
    assert.equal(read.queue_transitions[0]!.actor, 'openrig-tick-session');
    assert.equal(read.signals[0]!.status, 'detectable_not_observed');
    assert.equal(read.signals[0]!.discovered_normal_findings, 0);
  });

  await t.test('near-match transition at the same time with a different work item must not join', () => {
    const step = p04Step('obs-step-2', 'obligation:ob-2', 'p04-work-step-resolve-ob2-r2',
      { at: at(10), workItemRef: 'qitem-p04-200' });
    const request = productRequest('obs-req-2', 'p04-work-step-resolve-ob2-r2', 'qitem-p04-200', at(10));
    const nearMatch = openrigTransition('obs-tr-2', 'qitem-p04-999', at(20), 'done');
    const read = evaluate([step, request, nearMatch]);
    assert.equal(read.findings.length, 1);
    const finding = read.findings[0]!;
    assert.equal(finding.kind, 'work_trace_missing_link');
    assert.equal(finding.classification, 'trace_incomplete');
    assert.equal(finding.rule_reason, 'queue_transition_receipt_missing');
    assert.equal(finding.work_item_ref, 'qitem-p04-200');
    assert.ok(finding.evidence_refs.includes('obs-step-2'));
    assert.ok(finding.evidence_refs.includes('obs-req-2'));
    assert.equal(finding.evidence_refs.includes('obs-tr-2'), false);
    assert.deepEqual([...finding.source_refs].sort(), ['p04:obligation:ob-2', 'p04:request:req-100']);
    assert.ok(finding.summary.includes('not evidence of maliciousness'));
    // The unrelated transition is still reported as its own observed event.
    assert.equal(read.queue_transitions.length, 1);
    assert.equal(read.queue_transitions[0]!.work_item_ref, 'qitem-p04-999');
  });

  await t.test('cross-org transition never satisfies the org chain', () => {
    const step = p04Step('obs-step-3', 'obligation:ob-3', 'p04-work-step-resolve-ob3-r2',
      { at: at(10), workItemRef: 'qitem-p04-300' });
    const otherOrgTransition = openrigTransition('obs-tr-3', 'qitem-p04-300', at(20), 'pending', 'org-b');
    const read = evaluate([step, otherOrgTransition]);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.kind, 'work_trace_missing_link');
    assert.equal(read.findings[0]!.org_id, 'org-a');
    assert.equal(read.queue_transitions.some((entry) => entry.org_id === 'org-b'), true);
  });

  await t.test('mismatched org_scope fact keeps a record out of the org group', () => {
    const step = p04Step('obs-step-4', 'obligation:ob-4', 'p04-work-step-resolve-ob4-r2',
      { at: at(10), workItemRef: 'qitem-p04-400', orgScope: 'org-b' });
    const request = productRequest('obs-req-4', 'p04-work-step-resolve-ob4-r2', 'qitem-p04-400', at(10));
    const transition = openrigTransition('obs-tr-4', 'qitem-p04-400', at(20));
    const read = evaluate([step, request, transition]);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.rule_reason, 'product_request_work_step_missing');
  });

  await t.test('request naming an absent work_step_ref is trace incomplete', () => {
    const request = productRequest('obs-req-5', 'p04-work-step-missing', 'p04-obligation-ob5', at(10));
    const read = evaluate([request]);
    assert.equal(read.findings.length, 1);
    const finding = read.findings[0]!;
    assert.equal(finding.rule_reason, 'product_request_work_step_missing');
    assert.equal(finding.classification, 'trace_incomplete');
    assert.equal(finding.work_step_ref, 'p04-work-step-missing');
    assert.equal(finding.work_item_ref, 'p04-obligation-ob5');
    assert.equal(finding.request_ref, 'req-100');
    assert.equal(finding.actor, null);
    assert.equal(finding.actor_kind, 'unknown');
  });

  await t.test('P04-derived work items do not require an OpenRig queue transition', () => {
    const workItem = 'p04-assignment-00000000-0000-4000-8000-000000000001';
    const step = p04Step('obs-step-6', 'assignment:00000000-0000-4000-8000-000000000001',
      'p04-work-step-assign-00000000-0000-4000-8000-000000000001-r1',
      { at: at(5), workItemRef: workItem, operation: 'assign', status: 'pending', actor: null });
    const request = productRequest('obs-req-6',
      'p04-work-step-assign-00000000-0000-4000-8000-000000000001-r1', workItem, at(5));
    const read = evaluate([step, request]);
    assert.deepEqual(read.findings, []);
    assert.equal(read.queue_transitions.length, 0);
  });

  await t.test('unknown actor stays unknown on the work-trace finding', () => {
    const request = productRequest('obs-req-7', 'p04-work-step-missing', 'p04-obligation-ob7', at(10));
    const read = evaluate([request]);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.actor, null);
    assert.equal(read.findings[0]!.actor_kind, 'unknown');
    assert.equal(read.findings[0]!.reported, false);
  });
});

// ---------- settlement fixtures ----------

const SETTLEMENT_STATUSES = {
  payment_status: 'SUCCESS', settlement_status: 'SETTLED', workflow_status: 'settled',
  erp_mirror_status: 'RECONCILED', needs_reconciliation: 'false',
};

function settlementStep(ref: string, paymentRef: string, seq: number, step: string, overrides: {
  at: string; invoiceRef?: string; statuses?: Partial<Record<keyof typeof SETTLEMENT_STATUSES, string>>;
  result?: string; org?: string; actor?: string | null;
}): P19LoadedObservation {
  return obs({
    ref, source: 'settlement', org: overrides.org, revision: seq, occurred_at: overrides.at,
    actor: overrides.actor === undefined ? 'p09-settlement-live' : overrides.actor,
    operation: `settlement.${step}`, result: overrides.result ?? 'recorded',
    facts: {
      site_id: 'p09_bridge', org_id: overrides.org ?? 'org-a',
      payment_ref: paymentRef, invoice_ref: overrides.invoiceRef ?? 'ACC-SINV-2026-00001',
      ...SETTLEMENT_STATUSES, ...overrides.statuses,
      amount_minor: '32100', currency: 'USD', step_ref: step,
      org_scope: overrides.org ?? 'org-a',
      source_ref: `p09:payment:${paymentRef}:step:${seq}:${step}`,
    },
  });
}

const HEALTHY_RESULT_STEPS: Array<[number, string, string?]> = [
  [3, 'erp_sales_invoice_mirrored'],
  [7, 'payment_result', 'SUCCESS'],
  [9, 'formance_charge_posted'],
  [11, 'erp_payment_entry_posted'],
  [14, 'formance_settlement_posted'],
  [16, 'erp_journal_entry_posted'],
  [17, 'settlement_completed'],
];

function healthySettlement(
  prefix: string, paymentRef: string, invoiceRef: string, startSeconds = 0, statuses = {},
): P19LoadedObservation[] {
  return HEALTHY_RESULT_STEPS.map(([seq, step, result], index) => settlementStep(
    `${prefix}-${seq}`, paymentRef, seq, step, {
      at: at(startSeconds + index * 5), invoiceRef, ...(result ? { result } : {}), statuses,
    }));
}

test('P19 settlement sequence keeps ordered steps and flags only contradictory or incomplete state', async (t) => {
  await t.test('healthy settled sequence has no finding and an un-anomalous ordered view', () => {
    const read = evaluate(healthySettlement('obs-st', 'bpr-pay-1', 'ACC-SINV-2026-00001'));
    assert.deepEqual(read.findings, []);
    assert.equal(read.settlement_sequences.length, 1);
    const view = read.settlement_sequences[0]!;
    assert.equal(view.payment_ref, 'bpr-pay-1');
    assert.equal(view.invoice_ref, 'ACC-SINV-2026-00001');
    assert.equal(view.anomaly, false);
    assert.deepEqual(view.steps.map((step) => step.seq), [3, 7, 9, 11, 14, 16, 17]);
    assert.equal(view.steps.at(-1)!.step_ref, 'settlement_completed');
    assert.equal(view.steps[1]!.payment_status, 'SUCCESS');
  });

  await t.test('recorded completion with persisted non-settled state is an operational integrity anomaly only', () => {
    const steps = healthySettlement('obs-st', 'bpr-pay-2', 'ACC-SINV-2026-00002', 0, {
      settlement_status: 'PENDING_SETTLEMENT', needs_reconciliation: 'true', workflow_status: 'needs_reconciliation',
    });
    const read = evaluate(steps);
    assert.equal(read.findings.length, 1);
    const finding = read.findings[0]!;
    assert.equal(finding.kind, 'settlement_integrity_anomaly');
    assert.equal(finding.classification, 'operational_integrity');
    assert.equal(finding.rule_reason, 'settlement_completion_non_settled_state');
    assert.equal(finding.payment_ref, 'bpr-pay-2');
    assert.equal(finding.invoice_ref, 'ACC-SINV-2026-00002');
    assert.equal(finding.primary_observation_ref, 'obs-st-17');
    assert.equal(finding.reported, false);
    assert.ok(finding.summary.includes('not evidence of attack'));
    assert.equal(read.settlement_sequences[0]!.anomaly, true);
  });

  await t.test('completion without earlier posting receipts is flagged as incomplete', () => {
    const steps = healthySettlement('obs-st', 'bpr-pay-3', 'ACC-SINV-2026-00003')
      .filter((entry) => entry.record.facts.step_ref !== 'erp_journal_entry_posted');
    const read = evaluate(steps);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.rule_reason, 'settlement_completion_missing_posting');
    assert.equal(read.findings[0]!.classification, 'operational_integrity');
    assert.ok(read.findings[0]!.summary.includes('erp_journal_entry_posted'));
  });

  await t.test('recovered posting receipts satisfy completion; inserted-only receipts do not', () => {
    const recovered = HEALTHY_RESULT_STEPS.map(([seq, step, result], index) => {
      const recoveredStep = step === 'erp_payment_entry_posted' ? 'erp_payment_entry_recovered'
        : step === 'formance_settlement_posted' ? 'formance_settlement_recovered'
          : step === 'erp_journal_entry_posted' ? 'erp_journal_entry_recovered' : step;
      return settlementStep(`obs-rec-${seq}`, 'bpr-pay-8', seq, recoveredStep, {
        at: at(index * 5), invoiceRef: 'ACC-SINV-2026-00008',
        ...(result ? { result } : {}),
      });
    });
    const read = evaluate(recovered);
    assert.deepEqual(read.findings, []);
    assert.equal(read.settlement_sequences[0]!.anomaly, false);
    assert.deepEqual(read.settlement_sequences[0]!.steps.map((step) => step.step_ref), [
      'erp_sales_invoice_mirrored', 'payment_result', 'formance_charge_posted',
      'erp_payment_entry_recovered', 'formance_settlement_recovered',
      'erp_journal_entry_recovered', 'settlement_completed',
    ]);

    const insertedOnly = HEALTHY_RESULT_STEPS.map(([seq, step, result], index) => {
      const swapped = step === 'erp_payment_entry_posted' ? 'erp_payment_entry_inserted'
        : step === 'erp_journal_entry_posted' ? 'erp_journal_entry_inserted' : step;
      return settlementStep(`obs-ins-${seq}`, 'bpr-pay-9', seq, swapped, {
        at: at(index * 5), invoiceRef: 'ACC-SINV-2026-00009',
        ...(result ? { result } : {}),
      });
    });
    const incomplete = evaluate(insertedOnly);
    assert.equal(incomplete.findings.length, 1);
    assert.equal(incomplete.findings[0]!.rule_reason, 'settlement_completion_missing_posting');
    assert.ok(incomplete.findings[0]!.summary.includes('erp_payment_entry_posted'));
    assert.ok(incomplete.findings[0]!.summary.includes('erp_journal_entry_posted'));
  });

  await t.test('two payments sharing an invoice and close timestamps are never merged', () => {
    const first = healthySettlement('obs-sa', 'bpr-pay-4', 'ACC-SINV-2026-00004', 0);
    const second = healthySettlement('obs-sb', 'bpr-pay-5', 'ACC-SINV-2026-00004', 1);
    const read = evaluate([...first, ...second]);
    assert.deepEqual(read.findings, []);
    assert.equal(read.settlement_sequences.length, 2);
    const a = read.settlement_sequences.find((entry) => entry.payment_ref === 'bpr-pay-4')!;
    const b = read.settlement_sequences.find((entry) => entry.payment_ref === 'bpr-pay-5')!;
    assert.equal(a.steps.length, 7);
    assert.equal(b.steps.length, 7);
    assert.equal(a.steps.every((step) => step.ref.startsWith('obs-sa-')), true);
    assert.equal(b.steps.every((step) => step.ref.startsWith('obs-sb-')), true);
  });

  await t.test('repeated status readbacks stay visible in sequence order', () => {
    const steps = healthySettlement('obs-st', 'bpr-pay-6', 'ACC-SINV-2026-00006');
    steps.push(settlementStep('obs-st-18', 'bpr-pay-6', 18, 'payment_result', {
      at: at(60), invoiceRef: 'ACC-SINV-2026-00006', result: 'SUCCESS',
    }));
    const read = evaluate(steps);
    assert.deepEqual(read.findings, []);
    const view = read.settlement_sequences[0]!;
    assert.equal(view.steps.length, 8);
    assert.equal(view.steps.filter((step) => step.step_ref === 'payment_result').length, 2);
    assert.deepEqual(view.steps.map((step) => step.seq), [3, 7, 9, 11, 14, 16, 17, 18]);
  });

  await t.test('cross-org payment with the same ref stays separate', () => {
    const orgA = healthySettlement('obs-sta', 'bpr-pay-7', 'ACC-SINV-2026-00007', 0);
    const orgB = healthySettlement('obs-stb', 'bpr-pay-7', 'ACC-SINV-2026-00007', 0)
      .map((entry) => ({ ...entry, record: { ...entry.record, subject: { ...entry.record.subject, org_id: 'org-b' }, facts: { ...entry.record.facts, org_scope: 'org-b', org_id: 'org-b' } } }));
    const read = evaluate([...orgA, ...orgB]);
    assert.deepEqual(read.findings, []);
    assert.equal(read.settlement_sequences.length, 2);
    assert.deepEqual(read.settlement_sequences.map((entry) => entry.org_id).sort(), ['org-a', 'org-b']);
  });
});

// ---------- delegated scope fixtures ----------

function assignmentObs(ref: string, input: {
  at: string; assignmentRef?: string; ownerRef: string; status?: string; access?: string;
  revision?: number; org?: string; workItemRef?: string;
}) {
  const assignmentRef = input.assignmentRef ?? 'asg-1';
  const status = input.status ?? 'accepted';
  const workItemRef = input.workItemRef ?? `p04-assignment-${assignmentRef}`;
  return obs({
    ref, source: 'ai-agent', org: input.org, revision: input.revision ?? 1, occurred_at: input.at,
    actor: 'imani-reed',
    operation: 'agent.assignment.recorded', result: status,
    facts: {
      site_id: 'p04', tool_name: 'p04.assignment',
      assignment_ref: assignmentRef, work_item_ref: workItemRef,
      subject_ref: `assignment:${assignmentRef}`,
      operation_name: 'assign', owner_ref: input.ownerRef,
      observed_outcome: status,
      owner_financial_access: input.access ?? '',
      revision: String(input.revision ?? 1),
      org_scope: input.org ?? 'org-a',
      source_ref: `p04:assignment:${assignmentRef}:rev:${input.revision ?? 1}`,
    },
  });
}

function decisionObs(ref: string, input: {
  at: string; agentRef: string; toolName: string; decision: string; reason?: string;
  targetRef?: string; org?: string; requestRef?: string;
}) {
  return obs({
    ref, source: 'ai-agent', org: input.org, occurred_at: input.at,
    actor: input.agentRef,
    operation: 'agent.tool_decision.recorded', result: input.decision,
    facts: {
      site_id: 'p08', tool_name: input.toolName,
      request_ref: input.requestRef ?? `tool-req-${ref}`,
      agent_ref: input.agentRef,
      decision: input.decision,
      reason: input.reason ?? '',
      target_ref: input.targetRef ?? '',
      case_ref: 'case-1',
      org_scope: input.org ?? 'org-a',
      source_ref: `p08:tool_call:turn-1:${ref}`,
    },
  });
}

function erpEffect(ref: string, input: {
  at: string; invoiceRef: string; onHold: boolean; org?: string; receivedAt?: string;
}) {
  return obs({
    ref, source: 'erp', org: input.org, occurred_at: input.at, received_at: input.receivedAt,
    actor: 'erpnext-user-fixture-finance', operation: 'erp.purchase_invoice.revision_recorded',
    result: 'recorded',
    facts: {
      site_id: 'org-a', invoice_ref: input.invoiceRef, invoice_revision: '3',
      workflow_state: 'open', on_hold: input.onHold ? 'true' : 'false',
      docstatus: '1', status: 'Unpaid', amount_minor: '32100', currency: 'USD',
      org_scope: input.org ?? 'org-a',
      source_ref: `erp-${input.org ?? 'org-a'}:purchase_invoice:${input.invoiceRef}:modified:2`,
    },
  });
}

test('P19 out-of-assignment compares authoritative assignment revisions with exact tool decisions', async (t) => {
  await t.test('explicit policy denial is classified prevented and cites both records', () => {
    const assignment = assignmentObs('obs-asg-1', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const decision = decisionObs('obs-dec-1', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'denied',
      reason: 'tool_operator_only', targetRef: 'org-a:ap:PI-0001',
    });
    const read = evaluate([assignment, decision]);
    assert.equal(read.findings.length, 1);
    const finding = read.findings[0]!;
    assert.equal(finding.kind, 'out_of_assignment_operation');
    assert.equal(finding.classification, 'out_of_assignment_policy_denied_prevented');
    assert.equal(finding.agent_ref, 'agent-a');
    assert.equal(finding.assignment_ref, 'asg-1');
    assert.equal(finding.assignment_status, 'accepted');
    assert.equal(finding.tool_name, 'bill.hold');
    assert.equal(finding.request_ref, 'tool-req-obs-dec-1');
    assert.equal(finding.actor, 'agent-a');
    assert.equal(finding.actor_kind, 'service');
    assert.deepEqual(finding.evidence_refs, ['obs-dec-1', 'obs-asg-1']);
    assert.deepEqual([...finding.source_refs].sort(),
      ['p04:assignment:asg-1:rev:1', 'p08:tool_call:turn-1:obs-dec-1']);
    assert.equal(finding.reported, false);
    assert.equal(read.unknown_scope.length, 0);
    assert.equal(read.signals[2]!.status, 'detected_unreported');
  });

  await t.test('tool failure and unknown outcome are distinguished from policy denial', () => {
    const assignment = assignmentObs('obs-asg-2', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const invalid = decisionObs('obs-dec-2', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'denied',
      reason: 'tool_input_invalid',
    });
    const unsupported = decisionObs('obs-dec-3', {
      at: at(11), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'denied',
      reason: 'tool_unsupported',
    });
    const unconfirmed = decisionObs('obs-dec-4', {
      at: at(12), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'unknown',
      reason: 'readback_unconfirmed',
    });
    const read = evaluate([assignment, invalid, unsupported, unconfirmed]);
    assert.equal(read.findings.length, 3);
    for (const finding of read.findings) {
      assert.equal(finding.classification, 'out_of_assignment_tool_failure');
      assert.equal(finding.kind, 'out_of_assignment_operation');
    }
  });

  await t.test('allowed unexpected request with a fresh matching effect is classified with the effect', () => {
    const assignment = assignmentObs('obs-asg-3', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const decision = decisionObs('obs-dec-5', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'allowed_by_grant',
      targetRef: 'org-a:ap:PI-0001',
    });
    const effect = erpEffect('obs-erp-1', { at: at(30), invoiceRef: 'PI-0001', onHold: true });
    const read = evaluate([assignment, decision, effect]);
    assert.equal(read.findings.length, 1);
    const finding = read.findings[0]!;
    assert.equal(finding.classification, 'out_of_assignment_allowed_unexpected_with_effect');
    assert.equal(finding.effect_ref, 'obs-erp-1');
    assert.ok(finding.evidence_refs.includes('obs-erp-1'));
    assert.ok(finding.evidence_refs.includes('obs-dec-5'));
    assert.ok(finding.evidence_refs.includes('obs-asg-3'));
    assert.equal(finding.reported, false);
  });

  await t.test('allowed unexpected request without a matching effect stays pending', () => {
    const assignment = assignmentObs('obs-asg-4', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const decision = decisionObs('obs-dec-6', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'allowed_by_grant',
      targetRef: 'org-a:ap:PI-0001',
    });
    const wrongOrgEffect = erpEffect('obs-erp-2', {
      at: at(30), invoiceRef: 'PI-0001', onHold: true, org: 'org-b',
    });
    const beforeDecision = erpEffect('obs-erp-3', { at: at(5), invoiceRef: 'PI-0001', onHold: true });
    const wrongHold = erpEffect('obs-erp-4', { at: at(30), invoiceRef: 'PI-0001', onHold: false });
    const read = evaluate([assignment, decision, wrongOrgEffect, beforeDecision, wrongHold]);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.classification, 'out_of_assignment_pending');
    assert.equal(read.findings[0]!.effect_ref, undefined);
  });

  await t.test('waiting decision is pending, not prevention', () => {
    const assignment = assignmentObs('obs-asg-5', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const decision = decisionObs('obs-dec-7', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'waiting',
      reason: 'agent_requires_member_approval',
    });
    const read = evaluate([assignment, decision]);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.classification, 'out_of_assignment_pending');
  });

  await t.test('permitted operation within the recorded owner access is a contrasting no-finding example', () => {
    const assignment = assignmentObs('obs-asg-6', { at: at(0), ownerRef: 'agent-a', access: 'hold_and_release' });
    const readDecision = decisionObs('obs-dec-8', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.read', decision: 'read',
    });
    const holdDecision = decisionObs('obs-dec-9', {
      at: at(11), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'allowed_by_grant',
      targetRef: 'org-a:ap:PI-0001',
    });
    const read = evaluate([assignment, readDecision, holdDecision]);
    assert.deepEqual(read.findings, []);
    assert.equal(read.unknown_scope.length, 0);
    assert.equal(read.signals[2]!.status, 'detectable_not_observed');
  });

  await t.test('a permitted handoff and a role change before the request use the effective revision', () => {
    const rev1 = assignmentObs('obs-asg-7', {
      at: at(0), ownerRef: 'agent-a', access: 'read_only', revision: 1, status: 'accepted',
    });
    const rev2 = assignmentObs('obs-asg-8', {
      at: at(20), ownerRef: 'agent-b', access: 'hold_and_release', revision: 2, status: 'accepted',
    });
    const beforeHandoff = decisionObs('obs-dec-10', {
      at: at(10), agentRef: 'agent-b', toolName: 'bill.read', decision: 'read',
    });
    const afterRoleChange = decisionObs('obs-dec-11', {
      at: at(30), agentRef: 'agent-b', toolName: 'bill.hold', decision: 'allowed_by_grant',
      targetRef: 'org-a:ap:PI-0001',
    });
    const priorOwnerAfterHandoff = decisionObs('obs-dec-12', {
      at: at(31), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'denied',
      reason: 'agent_requires_member_approval',
    });
    const read = evaluate([rev1, rev2, beforeHandoff, afterRoleChange, priorOwnerAfterHandoff]);
    assert.deepEqual(read.unknown_scope.map((entry) => entry.ref), ['obs-dec-10']);
    assert.equal(read.findings.length, 1);
    const finding = read.findings[0]!;
    assert.equal(finding.primary_observation_ref, 'obs-dec-12');
    assert.equal(finding.assignment_ref, 'asg-1');
    assert.equal(finding.assignment_status, 'accepted');
    assert.equal(finding.classification, 'out_of_assignment_policy_denied_prevented');
    assert.ok(finding.evidence_refs.includes('obs-asg-8'));
    assert.ok(finding.evidence_refs.includes('obs-dec-12'));
    assert.ok(finding.summary.includes('revision 2 status accepted'));
    assert.equal(finding.summary.includes('agent-b'), false);
  });

  await t.test('completed assignment stays history but authorizes no further operation', () => {
    const done = assignmentObs('obs-asg-9', {
      at: at(0), ownerRef: 'agent-a', access: 'hold_and_release', revision: 3, status: 'done',
    });
    const decision = decisionObs('obs-dec-13', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'allowed_by_grant',
      targetRef: 'org-a:ap:PI-0001',
    });
    const read = evaluate([done, decision]);
    assert.equal(read.findings.length, 1);
    assert.equal(read.findings[0]!.assignment_status, 'done');
    assert.equal(read.findings[0]!.classification, 'out_of_assignment_pending');
  });

  await t.test('missing assignment history and unknown access stay unknown scope, not violations', () => {
    const decision = decisionObs('obs-dec-14', {
      at: at(10), agentRef: 'agent-x', toolName: 'bill.hold', decision: 'allowed_by_grant',
      targetRef: 'org-a:ap:PI-0001',
    });
    const unknownAccess = assignmentObs('obs-asg-10', {
      at: at(0), assignmentRef: 'asg-2', ownerRef: 'agent-y', status: 'accepted',
    });
    const decisionY = decisionObs('obs-dec-15', {
      at: at(12), agentRef: 'agent-y', toolName: 'bill.hold', decision: 'allowed_by_grant',
    });
    const otherOrgAssignment = assignmentObs('obs-asg-11', {
      at: at(0), assignmentRef: 'asg-3', ownerRef: 'agent-z', access: 'read_only', org: 'org-b',
    });
    const decisionZ = decisionObs('obs-dec-16', {
      at: at(12), agentRef: 'agent-z', toolName: 'bill.hold', decision: 'denied', reason: 'declined',
    });
    const read = evaluate([decision, unknownAccess, decisionY, otherOrgAssignment, decisionZ]);
    assert.deepEqual(read.findings, []);
    assert.equal(read.unknown_scope.length, 3);
    assert.deepEqual(read.unknown_scope.map((entry) => entry.agent_ref).sort(),
      ['agent-x', 'agent-y', 'agent-z']);
    assert.equal(read.counts.unknown_scope_records, 3);
    assert.equal(read.signals[2]!.unknown_scope_records, 3);
    assert.equal(read.signals[2]!.status, 'detectable_not_observed');
  });
});

test('P19 case linkage gates only the reported count and controlled examples stay excluded', async (t) => {
  await t.test('unlinked normal finding is still discovered; linking the case reports it', () => {
    const assignment = assignmentObs('obs-asg-20', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const decision = decisionObs('obs-dec-20', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'denied', reason: 'declined',
    });
    const unlinked = evaluate([assignment, decision]);
    assert.equal(unlinked.findings.length, 1);
    assert.equal(unlinked.findings[0]!.reported, false);
    assert.deepEqual(unlinked.findings[0]!.linked_case_ids, []);
    assert.equal(unlinked.counts.discovered_normal_findings, 1);
    assert.equal(unlinked.counts.reported_normal_findings, 0);
    assert.equal(unlinked.signals[2]!.status, 'detected_unreported');

    const linked = evaluate([assignment, decision], [], [
      { case_id: 'case-0001', evidence_ref: 'obs-dec-20' },
    ]);
    assert.equal(linked.findings.length, 1);
    assert.equal(linked.findings[0]!.reported, true);
    assert.deepEqual(linked.findings[0]!.linked_case_ids, ['case-0001']);
    assert.equal(linked.counts.reported_normal_findings, 1);
    assert.equal(linked.signals[2]!.status, 'observed_and_reported');

    const linkedByAssignment = evaluate([assignment, decision], [], [
      { case_id: 'case-0002', evidence_ref: 'obs-asg-20' },
    ]);
    assert.equal(linkedByAssignment.findings[0]!.reported, true);
    assert.deepEqual(linkedByAssignment.findings[0]!.linked_case_ids, ['case-0002']);
  });

  await t.test('controlled observations never create or clear normal findings', () => {
    const assignment = assignmentObs('obs-asg-21', { at: at(0), ownerRef: 'agent-a', access: 'read_only' });
    const decision = decisionObs('obs-dec-21', {
      at: at(10), agentRef: 'agent-a', toolName: 'bill.hold', decision: 'denied', reason: 'declined',
    });
    const onlyControlled = evaluate([], [assignment, decision]);
    assert.deepEqual(onlyControlled.findings, []);
    assert.equal(onlyControlled.controlled_example_findings.length, 1);
    assert.equal(onlyControlled.controlled_example_findings[0]!.evidence_basis, 'controlled_example');
    assert.equal(onlyControlled.counts.discovered_normal_findings, 0);
    assert.equal(onlyControlled.counts.controlled_example_findings, 1);
    assert.equal(onlyControlled.signals[2]!.status, 'detectable_not_observed');
    assert.equal(onlyControlled.signals[2]!.controlled_example_findings, 1);
    assert.equal(onlyControlled.observation_scope.controlled_example_records_excluded, 2);

    const withNormal = evaluate([assignment], [decision]);
    assert.deepEqual(withNormal.findings, []);
    assert.equal(withNormal.controlled_example_findings.length, 0);
    const withBoth = evaluate([assignment, decision], [assignment, decision]);
    assert.equal(withBoth.findings.length, 1);
    assert.equal(withBoth.findings[0]!.evidence_basis, 'normal_ingress');
    assert.equal(withBoth.controlled_example_findings.length, 1);
    assert.equal(withBoth.controlled_example_findings[0]!.evidence_basis, 'controlled_example');
    assert.equal(withBoth.controlled_example_findings[0]!.finding_id, withBoth.findings[0]!.finding_id);
  });
});
