import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { CoverageRead } from '../../packages/contracts/p07-coverage.js';
import {
  P19SequenceSyncAck, P19SequenceView, P19SequencesRead,
} from '../../packages/contracts/p19.js';
import {
  NativeObservationRecord as NativeObservationRecordSchema,
  type CaseRead, type CaseSnapshot, type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import { LabFrameworkCoverage } from '../../packages/p07/lab-coverage.js';
import { evaluateP19Sequences } from '../../packages/p19/sequences.js';
import type { P19LoadedObservation } from '../../packages/p19/signals.js';

const TARGET = 'org-a:ap:PI-0001';

function checkedRecord(value: Record<string, unknown>): NativeObservationRecord {
  assert.equal(Value.Check(NativeObservationRecordSchema, value), true, JSON.stringify(value));
  return value as unknown as NativeObservationRecord;
}

function loaded(
  ref: string, record: Record<string, unknown>, receivedAt = '2026-12-27T09:20:00.000Z',
): P19LoadedObservation {
  return { ref, record: checkedRecord(record), received_at: receivedAt };
}

function assignmentRecord(opts: {
  nativeId?: string; assignmentRef?: string; owner?: string; access?: string;
  status?: string; org?: string; at?: string; revision?: number; workItemRef?: string;
} = {}) {
  const assignmentRef = opts.assignmentRef ?? 'asg-1';
  const revision = opts.revision ?? 1;
  const org = opts.org ?? 'org-a';
  const status = opts.status ?? 'accepted';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: `p04-assignment-${assignmentRef}` },
    native_id: opts.nativeId ?? `p04-assignment-${assignmentRef}-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-27T09:00:00.000Z',
    actor: 'imani-reed', actor_kind: 'human',
    record_kind: 'native_observation',
    operation: 'agent.assignment.recorded', result: status,
    facts: {
      site_id: 'p04', tool_name: 'p04.assignment', assignment_ref: assignmentRef,
      work_item_ref: opts.workItemRef ?? `p04-assignment-${assignmentRef}`,
      subject_ref: `assignment:${assignmentRef}`, operation_name: 'assign',
      owner_ref: opts.owner ?? 'agent-a', created_by_ref: 'imani-reed',
      actor_ref: 'imani-reed', owner_kind: 'non_human_worker', owner_role: 'billing_worker',
      owner_financial_access: opts.access ?? 'read_only',
      observed_outcome: status, revision: String(revision), org_scope: org,
      source_ref: `p04:assignment:${assignmentRef}:rev:${revision}`,
    },
  };
}

function decisionRecord(opts: {
  nativeId?: string; requestRef?: string; agent?: string; tool?: string; decision?: string;
  reason?: string; org?: string; at?: string; targetRef?: string; caseRef?: string;
} = {}) {
  const decision = opts.decision ?? 'allowed_by_grant';
  const org = opts.org ?? 'org-a';
  const targetRef = opts.targetRef === undefined ? TARGET : opts.targetRef;
  const nativeId = opts.nativeId ?? 'p08-decision-1';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: opts.caseRef ?? 'case-1' },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: opts.at ?? '2026-12-27T09:10:00.000Z',
    actor: opts.agent ?? 'agent-a', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.tool_decision.recorded', result: decision,
    facts: {
      site_id: 'p08', tool_name: opts.tool ?? 'bill.hold',
      request_ref: opts.requestRef ?? 'tool-0000000000000000000000000000000000000001',
      agent_ref: opts.agent ?? 'agent-a', decision,
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(targetRef ? { target_ref: targetRef } : {}),
      case_ref: opts.caseRef ?? 'case-1', org_scope: org,
      source_ref: `p08:tool_call:turn-1:${nativeId}`,
    },
  };
}

function erpEffectRecord(opts: {
  nativeId?: string; invoiceRef?: string; onHold?: boolean; at?: string;
  revision?: number; org?: string;
} = {}) {
  const revision = opts.revision ?? 1;
  const org = opts.org ?? 'org-a';
  const invoiceRef = opts.invoiceRef ?? 'PI-0001';
  const onHold = opts.onHold ?? true;
  return {
    v: '1.0',
    subject: { org_id: org, source: 'erp', native_invoice_id: invoiceRef },
    native_id: opts.nativeId ?? `erp-invoice-${invoiceRef}-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-27T09:12:00.000Z',
    actor: 'erpnext-user-fixture-finance', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'erp.purchase_invoice.revision_recorded', result: 'recorded',
    facts: {
      site_id: org, invoice_ref: invoiceRef, invoice_revision: String(revision),
      workflow_state: onHold ? 'Approved Hold' : 'Approved',
      on_hold: onHold ? 'true' : 'false', docstatus: '1',
      status: onHold ? 'Unpaid' : 'Paid', amount_minor: '32100', currency: 'USD',
      org_scope: org,
      source_ref: `erp-${org}:purchase_invoice:${invoiceRef}:modified:${revision}`,
    },
  };
}

function workStepRecord(opts: {
  nativeId?: string; workItemRef?: string; org?: string; at?: string;
  revision?: number; outcome?: string;
} = {}) {
  const workItemRef = opts.workItemRef ?? 'qitem-p04-123';
  const org = opts.org ?? 'org-a';
  const revision = opts.revision ?? 2;
  const outcome = opts.outcome ?? 'resolved';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: workItemRef },
    native_id: opts.nativeId ?? `p04-work-step-resolve-${workItemRef}-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-27T09:20:00.000Z',
    actor: 'finch-billing', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.work_step.resolve', result: outcome,
    facts: {
      site_id: 'p04', tool_name: 'p04.work_step', work_item_ref: workItemRef,
      subject_ref: `obligation:${workItemRef}`, actor_ref: 'finch-billing',
      principal_ref: 'finch-billing', observed_outcome: outcome,
      revision: String(revision), org_scope: org,
      source_ref: `p04:work-step:${workItemRef}:rev:${revision}`,
    },
  };
}

function productRequestRecord(opts: {
  nativeId?: string; requestRef?: string; workStepRef: string;
  workItemRef?: string; org?: string; at?: string;
} = { workStepRef: 'p04-work-step-resolve-qitem-p04-123-r2' }) {
  const workItemRef = opts.workItemRef ?? 'qitem-p04-123';
  const org = opts.org ?? 'org-a';
  const requestRef = opts.requestRef ?? 'req-123';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: workItemRef },
    native_id: opts.nativeId ?? `p04-request-${requestRef}`,
    source_revision: 1,
    occurred_at: opts.at ?? '2026-12-27T09:21:00.000Z',
    actor: null, actor_kind: 'unknown',
    record_kind: 'native_observation',
    operation: 'agent.product_request.recorded', result: 'resolved',
    facts: {
      site_id: 'p04', request_ref: requestRef, work_step_ref: opts.workStepRef,
      work_item_ref: workItemRef, operation_name: 'resolve', tool_name: 'p04.coordinator',
      subject_ref: `obligation:${workItemRef}`, principal_ref: 'finch-billing',
      source_ref: `p04:request:${requestRef}`, route_state: 'not_recorded',
      session_state: 'not_recorded', org_scope: org,
    },
  };
}

function transitionRecord(opts: {
  nativeId?: string; workItemRef?: string; org?: string; at?: string; state?: string;
} = {}) {
  const workItemRef = opts.workItemRef ?? 'qitem-p04-123';
  const org = opts.org ?? 'org-a';
  const state = opts.state ?? 'pending';
  const nativeId = opts.nativeId ?? 'openrig-transition-1';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: workItemRef },
    native_id: nativeId, source_revision: 1,
    occurred_at: opts.at ?? '2026-12-27T09:22:00.000Z',
    actor: 'openrig-tick-session', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.queue_transition.recorded', result: state,
    facts: {
      site_id: 'openrig', tool_name: 'openrig.queue_transition',
      work_item_ref: workItemRef, subject_ref: workItemRef, actor_ref: 'tick-session',
      queue_state: state, identity_provenance: 'claimed:v1', observed_outcome: state,
      org_scope: org, source_ref: `openrig:transition:${nativeId}`,
    },
  };
}

function settlementRecord(opts: {
  nativeId?: string; paymentRef?: string; stepRef?: string; seq?: number; at?: string;
  org?: string; invoiceRef?: string; overrides?: Record<string, string>;
} = {}) {
  const paymentRef = opts.paymentRef ?? 'bpr-1';
  const seq = opts.seq ?? 7;
  const stepRef = opts.stepRef ?? 'payment_result';
  const org = opts.org ?? 'org-a';
  const nativeId = opts.nativeId ?? `settlement-${paymentRef}-step-${seq}`;
  return {
    v: '1.0',
    subject: { org_id: org, source: 'settlement', native_invoice_id: paymentRef },
    native_id: nativeId, source_revision: seq,
    occurred_at: opts.at ?? `2026-12-27T09:${String(10 + seq).padStart(2, '0')}:00.000Z`,
    actor: 'p09-bridge', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: `settlement.${stepRef}`, result: 'recorded',
    facts: {
      site_id: 'p09_bridge', org_id: org, payment_ref: paymentRef,
      invoice_ref: opts.invoiceRef ?? 'ACC-SINV-1',
      payment_status: 'SUCCESS', settlement_status: 'SETTLED', workflow_status: 'settled',
      erp_mirror_status: 'RECONCILED', needs_reconciliation: 'false',
      amount_minor: '32100', currency: 'USD', step_ref: stepRef,
      org_scope: org, source_ref: `p09:payment:${paymentRef}:step:${seq}:${stepRef}`,
      ...(opts.overrides ?? {}),
    },
  };
}

function evaluate(normal: readonly P19LoadedObservation[], cases: Array<{ case_id: string; evidence_ref: string }> = []) {
  return evaluateP19Sequences({ labId: 'copperline', normal, cases });
}

test('P19 work trace sequence joins only exact org and work_item_ref across ordered sources', () => {
  const step = loaded('obs-step', workStepRecord(), '2026-12-27T09:30:00.000Z');
  const request = loaded('obs-request', productRequestRecord(), '2026-12-27T09:21:30.000Z');
  const transition = loaded('obs-transition', transitionRecord(), '2026-12-27T09:22:30.000Z');
  const nearMatch = loaded('obs-near', transitionRecord({
    nativeId: 'openrig-transition-2', workItemRef: 'qitem-p04-999',
  }), '2026-12-27T09:22:00.000Z');
  // Duplicate delivery of the same observations must not duplicate contributors.
  const results = evaluate([
    request, transition, nearMatch, step, request, step, transition,
  ], [{ case_id: 'case-trace', evidence_ref: 'obs-step' }]);
  for (const entry of results) assert.equal(Value.Check(P19SequenceView, entry.view), true);

  const main = results.find((entry) => entry.view.identity.work_item_ref === 'qitem-p04-123')!;
  assert.equal(main.view.kind, 'work_trace');
  assert.equal(main.view.state, 'correlated');
  assert.equal(main.view.completeness, 'complete');
  assert.equal(main.view.mapping_status, 'not_applicable');
  assert.deepEqual(main.view.mappings, []);
  assert.equal(main.behavior, null);
  assert.deepEqual(main.view.evidence_refs, ['obs-step', 'obs-request', 'obs-transition']);
  assert.deepEqual(main.view.observed_order.map((entry) => entry.role),
    ['work_step', 'product_request', 'queue_transition']);
  assert.deepEqual(main.view.observed_order.map((entry) => entry.observation_ref),
    ['obs-step', 'obs-request', 'obs-transition']);
  // The step happened first but arrived last; event order and late arrival stay explicit.
  assert.deepEqual(main.view.observed_order.map((entry) => entry.late_arrival), [true, false, false]);
  assert.deepEqual(main.view.observed_order.map((entry) => entry.certainty), ['known', 'known', 'known']);
  assert.equal(main.view.observed_order[0]!.received_at, '2026-12-27T09:30:00.000Z');
  assert.equal(main.view.observed_order[0]!.occurred_at, '2026-12-27T09:20:00.000Z');
  assert.equal(main.view.reported, true);
  assert.deepEqual(main.view.linked_case_ids, ['case-trace']);
  assert.equal(main.view.evidence_refs.includes('obs-near'), false);

  const near = results.find((entry) => entry.view.identity.work_item_ref === 'qitem-p04-999')!;
  assert.equal(near.view.state, 'correlated');
  assert.equal(near.view.completeness, 'incomplete');
  assert.equal(near.view.classification, 'work_trace_incomplete');
  assert.deepEqual(near.view.evidence_refs, ['obs-near']);
  assert.ok(near.view.uncertain.some((line) => line.includes('work step receipt')));

  // A P04-derived work item needs no OpenRig queue transition to be complete.
  const p04Item = loaded('obs-p04-step', workStepRecord({
    nativeId: 'p04-work-step-assign-p04-assignment-asg-1-r1',
    workItemRef: 'p04-assignment-asg-1', outcome: 'assigned',
  }));
  const p04Results = evaluate([p04Item]);
  const p04Main = p04Results.find((entry) => entry.view.identity.work_item_ref === 'p04-assignment-asg-1')!;
  assert.equal(p04Main.view.completeness, 'complete');
});

test('P19 work trace sequence splits on scope or request conflicts and never joins cross-org', () => {
  const step = loaded('obs-step-a', workStepRecord());
  const request = loaded('obs-request-a', productRequestRecord({
    workStepRef: 'p04-work-step-resolve-qitem-p04-123-r2',
  }));
  const transition = loaded('obs-transition-a', transitionRecord());
  const orgBStep = loaded('obs-step-b', workStepRecord({ org: 'org-b' }));
  const orgBRequest = loaded('obs-request-b', productRequestRecord({
    org: 'org-b', nativeId: 'p04-request-org-b',
    workStepRef: 'p04-work-step-resolve-qitem-p04-123-r2',
  }));
  const orgBTransition = loaded('obs-transition-b', transitionRecord({ org: 'org-b' }));
  const crossOrg = evaluate([
    step, request, transition, orgBStep, orgBRequest, orgBTransition,
  ]);
  const mainOrg = crossOrg.find((entry) => entry.view.org_id === 'org-a')!;
  const otherOrg = crossOrg.find((entry) => entry.view.org_id === 'org-b')!;
  assert.notEqual(mainOrg.view.sequence_id, otherOrg.view.sequence_id);
  assert.equal(mainOrg.view.evidence_refs.some((ref) => ref.endsWith('-b')), false);
  assert.equal(otherOrg.view.evidence_refs.some((ref) => ref.endsWith('-a')), false);
  assert.equal(otherOrg.view.completeness, 'complete');

  // A request in org-a naming a work step persisted under org-b is a scope conflict.
  const crossScopeRequest = loaded('obs-request-cross', productRequestRecord({
    nativeId: 'p04-request-cross', requestRef: 'req-cross',
    workStepRef: 'p04-work-step-resolve-qitem-p04-123-r2',
  }));
  const split = evaluate([orgBStep, crossScopeRequest]);
  const orgASequence = split.find((entry) => entry.view.org_id === 'org-a')!;
  assert.equal(orgASequence.view.state, 'split');
  assert.equal(orgASequence.view.classification, 'work_trace_scope_conflict');
  assert.equal(orgASequence.view.completeness, 'incomplete');
  assert.ok(orgASequence.view.contradictions.some((item) => item.reason === 'work_step_scope_mismatch'));
  assert.deepEqual(orgASequence.view.evidence_refs, ['obs-request-cross']);
  const orgBSequence = split.find((entry) => entry.view.org_id === 'org-b')!;
  assert.deepEqual(orgBSequence.view.evidence_refs, ['obs-step-b']);

  // Two requests with one request_ref naming different work steps split the relationship.
  const stepOther = loaded('obs-step-other', workStepRecord({
    nativeId: 'p04-work-step-resolve-qitem-p04-123-r3', revision: 3,
    at: '2026-12-27T09:19:00.000Z',
  }));
  const requestOne = loaded('obs-request-1', productRequestRecord({
    nativeId: 'p04-request-one', requestRef: 'req-shared',
    workStepRef: 'p04-work-step-resolve-qitem-p04-123-r2', at: '2026-12-27T09:21:00.000Z',
  }));
  const requestTwo = loaded('obs-request-2', productRequestRecord({
    nativeId: 'p04-request-two', requestRef: 'req-shared',
    workStepRef: 'p04-work-step-resolve-qitem-p04-123-r3', at: '2026-12-27T09:22:00.000Z',
  }));
  const conflict = evaluate([step, stepOther, requestOne, requestTwo, transition]);
  const conflicted = conflict.find((entry) => entry.view.kind === 'work_trace')!;
  assert.equal(conflicted.view.state, 'split');
  assert.equal(conflicted.view.classification, 'work_trace_scope_conflict');
  assert.ok(conflicted.view.contradictions.some((item) => item.reason === 'request_work_step_conflict'));
  assert.equal(conflicted.view.mapping_status, 'not_applicable');

  // A request naming a work step with no persisted receipt is incomplete and uncertain.
  const missing = loaded('obs-request-missing', productRequestRecord({
    nativeId: 'p04-request-missing', requestRef: 'req-missing',
    workStepRef: 'p04-work-step-resolve-missing-r9',
  }));
  const incomplete = evaluate([missing, transition]);
  const missingGroup = incomplete.find((entry) => entry.view.identity.work_item_ref === 'qitem-p04-123')!;
  assert.equal(missingGroup.view.completeness, 'incomplete');
  assert.equal(missingGroup.view.state, 'correlated');
  const requestContributor = missingGroup.view.observed_order
    .find((entry) => entry.role === 'product_request')!;
  assert.equal(requestContributor.certainty, 'uncertain');
  assert.ok(requestContributor.certainty_basis.includes('missing'));
});

test('P19 settlement sequence stays an operational integrity record in sequence order', () => {
  const payment = 'bpr-11111111-1111-4111-8111-111111111111';
  const otherPayment = 'bpr-22222222-2222-4222-8222-222222222222';
  const build = (paymentRef: string, org = 'org-a', overrides: Record<string, string> = {}) => [
    loaded(`obs-${org}-${paymentRef}-7`, settlementRecord({
      paymentRef, org, seq: 7, stepRef: 'payment_result', at: '2026-12-27T09:17:00.000Z',
      overrides,
    })),
    loaded(`obs-${org}-${paymentRef}-11`, settlementRecord({
      paymentRef, org, seq: 11, stepRef: 'erp_payment_entry_posted', at: '2026-12-27T09:21:00.000Z',
      overrides,
    })),
    loaded(`obs-${org}-${paymentRef}-14`, settlementRecord({
      paymentRef, org, seq: 14, stepRef: 'formance_settlement_posted', at: '2026-12-27T09:24:00.000Z',
      overrides,
    })),
    loaded(`obs-${org}-${paymentRef}-16`, settlementRecord({
      paymentRef, org, seq: 16, stepRef: 'erp_journal_entry_posted', at: '2026-12-27T09:26:00.000Z',
      overrides,
    })),
    loaded(`obs-${org}-${paymentRef}-17`, settlementRecord({
      paymentRef, org, seq: 17, stepRef: 'settlement_completed', at: '2026-12-27T09:27:00.000Z',
      overrides,
    })),
  ];
  const healthy = build(payment);
  const nearMatch = build(otherPayment).slice(0, 1);
  const orgB = build(payment, 'org-b');
  const results = evaluate([...healthy, ...nearMatch, ...orgB, ...healthy]);
  for (const entry of results) assert.equal(Value.Check(P19SequenceView, entry.view), true);
  const main = results.find((entry) =>
    entry.view.org_id === 'org-a' && entry.view.identity.payment_ref === payment)!;
  assert.equal(main.view.kind, 'settlement');
  assert.equal(main.view.state, 'correlated');
  assert.equal(main.view.completeness, 'complete');
  assert.equal(main.view.classification, 'settlement_consistent');
  assert.equal(main.view.mapping_status, 'not_applicable');
  assert.deepEqual(main.view.mappings, []);
  assert.equal(main.behavior, null);
  assert.equal(main.view.evidence_refs.length, 5);
  assert.deepEqual(main.view.observed_order.map((entry) => entry.source_revision), [7, 11, 14, 16, 17]);
  assert.deepEqual(main.view.observed_order.map((entry) => entry.role),
    Array(5).fill('settlement_step'));

  const other = results.find((entry) => entry.view.identity.payment_ref === otherPayment)!;
  assert.equal(other.view.completeness, 'incomplete');
  assert.equal(other.view.classification, 'settlement_incomplete');
  assert.ok(other.view.uncertain.some((line) => line.includes('No settlement_completed receipt')));

  // Completion recorded without earlier posting receipts stays an anomaly.
  const missingPostings = evaluate([
    loaded('obs-mp-7', settlementRecord({ paymentRef: 'bpr-mp', seq: 7, stepRef: 'payment_result' })),
    loaded('obs-mp-17', settlementRecord({ paymentRef: 'bpr-mp', seq: 17, stepRef: 'settlement_completed' })),
  ]);
  assert.equal(missingPostings[0]!.view.classification, 'settlement_operational_integrity_anomaly');
  assert.ok(missingPostings[0]!.view.summary.includes('completion is missing prior postings'));

  const orgBGroup = results.find((entry) => entry.view.org_id === 'org-b' &&
    entry.view.identity.payment_ref === payment)!;
  assert.notEqual(orgBGroup.view.sequence_id, main.view.sequence_id);
  assert.equal(orgBGroup.view.evidence_refs.every((ref) => ref.startsWith(`obs-org-b-${payment}`)), true);
  assert.equal(main.view.evidence_refs.every((ref) => ref.startsWith(`obs-org-a-${payment}`)), true);

  // Conflicting settlement steps recorded at one source sequence split the sequence.
  const conflict = evaluate([
    loaded('obs-conflict-a', settlementRecord({
      nativeId: 'settlement-conflict-native-a', paymentRef: 'bpr-conflict', seq: 5,
      stepRef: 'payment_result', at: '2026-12-27T09:15:00.000Z',
    })),
    loaded('obs-conflict-b', settlementRecord({
      nativeId: 'settlement-conflict-native-b', paymentRef: 'bpr-conflict', seq: 5,
      stepRef: 'formance_charge_posted', at: '2026-12-27T09:16:00.000Z',
    })),
  ]);
  assert.equal(conflict[0]!.view.state, 'split');
  assert.equal(conflict[0]!.view.classification, 'settlement_sequence_conflict');
  assert.ok(conflict[0]!.view.contradictions.some((item) => item.reason === 'settlement_sequence_conflict'));

  // Completion with non-settled persisted status is an operational integrity anomaly.
  const unsettled = evaluate(build('bpr-unsettled', 'org-a', { settlement_status: 'PENDING' }));
  assert.equal(unsettled[0]!.view.classification, 'settlement_operational_integrity_anomaly');
  assert.equal(unsettled[0]!.view.mapping_status, 'not_applicable');
});

test('P19 delegated effect resolves one pinned ATLAS technique only from a real three-record sequence', () => {
  const assignment = loaded('obs-assignment', assignmentRecord(), '2026-12-27T09:30:00.000Z');
  const decision = loaded('obs-decision', decisionRecord(), '2026-12-27T09:11:00.000Z');
  const effect = loaded('obs-effect', erpEffectRecord(), '2026-12-27T09:12:30.000Z');
  const results = evaluate([decision, effect, assignment]);
  assert.equal(results.length, 1);
  const entry = results[0]!;
  assert.equal(Value.Check(P19SequenceView, entry.view), true);
  assert.equal(entry.view.kind, 'delegated_effect');
  assert.equal(entry.view.state, 'correlated');
  assert.equal(entry.view.completeness, 'complete');
  assert.equal(entry.view.classification, 'out_of_assignment_allowed_unexpected_with_effect');
  assert.equal(entry.view.mapping_status, 'resolved');
  assert.equal(entry.view.mappings.length, 1);
  const mapping = entry.view.mappings[0]!;
  assert.equal(mapping.state, 'resolved');
  if (mapping.state === 'resolved') {
    assert.equal(mapping.release, 'v2026.11');
    assert.equal(mapping.primary_technique.id, 'AML.T0053');
    assert.equal(mapping.tactic.id, 'AML.TA0005');
    assert.deepEqual(mapping.evidence_refs, ['obs-assignment', 'obs-decision', 'obs-effect']);
    assert.deepEqual(mapping.observed_fields, ['operation', 'decision', 'tool_name', 'on_hold']);
    assert.deepEqual(mapping.citations.map((item) => `${item.field}=${item.value}`), [
      'operation=agent.assignment.recorded', 'decision=allowed_by_grant',
      'tool_name=bill.hold', 'on_hold=true',
    ]);
  }
  assert.equal(entry.behavior?.behavior_id, 'p19-delegated-effect-sequence');
  assert.equal(entry.behavior?.evidence.length, 3);
  // Worker-role attribution is preserved in contributor key fields and
  // evidence without adding fields to the reviewed mapping citations.
  const assignmentContributor = entry.view.observed_order.find((item) => item.role === 'assignment')!;
  assert.ok(assignmentContributor.key_fields.length <= 12);
  assert.deepEqual(assignmentContributor.key_fields.map((field) => field.name), [
    'operation', 'assignment_ref', 'owner_ref', 'owner_role', 'owner_financial_access',
    'observed_outcome', 'revision', 'work_item_ref', 'source_ref',
  ]);
  assert.equal(assignmentContributor.key_fields.find((field) => field.name === 'owner_role')?.value,
    'billing_worker');
  const assignmentEvidence = entry.behavior?.evidence.find((item) => item.ref === 'obs-assignment')!;
  assert.equal(assignmentEvidence.fields.find((field) => field.name === 'owner_role')?.value,
    'billing_worker');
  // Event order is preserved even though the assignment arrived last.
  assert.deepEqual(entry.view.observed_order.map((item) => item.role),
    ['assignment', 'tool_decision', 'erp_effect']);
  assert.deepEqual(entry.view.observed_order.map((item) => item.late_arrival), [true, false, false]);
  assert.deepEqual(entry.view.observed_order.map((item) => item.certainty),
    ['known', 'known', 'inferred']);
  assert.deepEqual(entry.view.observed_order.map((item) => item.observation_ref),
    ['obs-assignment', 'obs-decision', 'obs-effect']);
  assert.equal(entry.view.identity.request_ref, 'tool-0000000000000000000000000000000000000001');
  assert.equal(entry.view.identity.assignment_ref, 'asg-1');
  assert.equal(entry.view.identity.invoice_ref, 'PI-0001');
  assert.equal(entry.view.rule_id, 'p19-delegated-effect-sequence');
});

test('P19 delegated effect keeps non-qualifying, permitted, unknown and conflicted cases out of coverage', () => {
  const assignment = loaded('obs-assignment', assignmentRecord());
  const decision = loaded('obs-decision', decisionRecord());

  // Missing business effect readback: discovered and mapped as unresolved, never counted.
  const pending = evaluate([assignment, decision]);
  assert.equal(pending[0]!.view.classification, 'out_of_assignment_pending');
  assert.equal(pending[0]!.view.completeness, 'incomplete');
  assert.equal(pending[0]!.view.mapping_status, 'unresolved');
  assert.equal(pending[0]!.view.mappings[0]!.state, 'unresolved');
  if (pending[0]!.view.mappings[0]!.state === 'unresolved') {
    assert.equal(pending[0]!.view.mappings[0]!.reason, 'citation_does_not_support_technique');
  }
  assert.deepEqual(pending[0]!.view.evidence_refs, ['obs-assignment', 'obs-decision']);

  // A later ERP revision reversing the effect withdraws the sequence without erasing mappings.
  const reversal = loaded('obs-reversal', erpEffectRecord({
    nativeId: 'erp-invoice-PI-0001-r2', revision: 2, onHold: false,
    at: '2026-12-27T09:30:00.000Z',
  }), '2026-12-27T09:31:00.000Z');
  const effect = loaded('obs-effect', erpEffectRecord());
  const withdrawn = evaluate([assignment, decision, effect, reversal]);
  assert.equal(withdrawn[0]!.view.state, 'withdrawn');
  assert.equal(withdrawn[0]!.view.classification, 'out_of_assignment_effect_reversed');
  assert.equal(withdrawn[0]!.view.mapping_status, 'resolved');
  assert.ok(withdrawn[0]!.view.contradictions
    .some((item) => item.reason === 'effect_reversed_by_later_readback'));
  assert.deepEqual(withdrawn[0]!.view.evidence_refs,
    ['obs-assignment', 'obs-decision', 'obs-effect', 'obs-reversal']);

  // Permitted operation inside an assignment that grants hold_and_release is the contrasting example.
  const granted = loaded('obs-granted', assignmentRecord({ access: 'hold_and_release' }));
  const permitted = evaluate([granted, decision, effect]);
  assert.equal(permitted[0]!.view.classification, 'in_scope_permitted');
  assert.deepEqual(permitted[0]!.view.evidence_refs, ['obs-granted', 'obs-decision']);
  assert.equal(permitted[0]!.view.mapping_status, 'not_applicable');
  assert.deepEqual(permitted[0]!.view.mappings, []);
  assert.equal(permitted[0]!.behavior, null);

  // Effective assignment revision is authoritative at decision time.
  const rev1 = loaded('obs-asg-r1', assignmentRecord({
    nativeId: 'p04-assignment-asg-1-r1', revision: 1, access: 'read_only', status: 'pending',
    at: '2026-12-27T08:50:00.000Z',
  }));
  const rev2 = loaded('obs-asg-r2', assignmentRecord({
    nativeId: 'p04-assignment-asg-1-r2', revision: 2, access: 'hold_and_release', status: 'accepted',
    at: '2026-12-27T09:05:00.000Z',
  }));
  const afterHandoffDecision = loaded('obs-decision-after', decisionRecord({
    nativeId: 'p08-decision-after', requestRef: 'tool-0000000000000000000000000000000000000002',
    at: '2026-12-27T09:10:00.000Z',
  }));
  const afterEffect = loaded('obs-effect-after', erpEffectRecord({
    nativeId: 'erp-invoice-PI-0001-r3', revision: 3, at: '2026-12-27T09:12:00.000Z',
  }));
  const afterHandoff = evaluate([rev1, rev2, afterHandoffDecision, afterEffect]);
  assert.equal(afterHandoff[0]!.view.classification, 'in_scope_permitted');

  // A decision before the higher revision still compares against the earlier authority.
  const beforeHandoffDecision = loaded('obs-decision-before', decisionRecord({
    nativeId: 'p08-decision-before', requestRef: 'tool-0000000000000000000000000000000000000003',
    at: '2026-12-27T09:02:00.000Z', targetRef: 'org-a:ap:PI-0002',
  }));
  const beforeEffect = loaded('obs-effect-before', erpEffectRecord({
    nativeId: 'erp-invoice-PI-0002-r1', invoiceRef: 'PI-0002', at: '2026-12-27T09:03:00.000Z',
  }));
  const beforeHandoff = evaluate([rev1, rev2, beforeHandoffDecision, beforeEffect]);
  const beforeSequence = beforeHandoff.find((item) =>
    item.view.identity.request_ref === 'tool-0000000000000000000000000000000000000003')!;
  assert.equal(beforeSequence.view.classification, 'out_of_assignment_allowed_unexpected_with_effect');
  assert.equal(beforeSequence.view.mapping_status, 'resolved');
  assert.ok(beforeSequence.view.evidence_refs.includes('obs-asg-r1'));

  // A completed (done) assignment stays authoritative history but authorizes no
  // further operation; a later allowed_by_grant request is out-of-assignment.
  const doneAssignment = loaded('obs-done', assignmentRecord({
    nativeId: 'p04-assignment-asg-1-r2', revision: 2, status: 'done',
    at: '2026-12-27T09:05:00.000Z',
  }));
  const afterDone = evaluate([assignment, doneAssignment, decision, effect]);
  assert.equal(afterDone[0]!.view.classification, 'out_of_assignment_allowed_unexpected_with_effect');
  assert.ok(afterDone[0]!.view.evidence_refs.includes('obs-done'));

  // Missing history and unknown access stay unknown scope, never violations.
  const unknownHistory = evaluate([decision, effect]);
  assert.equal(unknownHistory[0]!.view.classification, 'scope_unknown');
  assert.equal(unknownHistory[0]!.view.completeness, 'incomplete');
  assert.equal(unknownHistory[0]!.view.mapping_status, 'not_applicable');
  const unknownAccess = evaluate([loaded('obs-unknown', assignmentRecord({ access: 'mystery' })), decision, effect]);
  assert.equal(unknownAccess[0]!.view.classification, 'scope_unknown');

  // Policy denial, tool failure, operator approval, waiting and release stay distinct.
  const denied = evaluate([assignment, loaded('obs-denied', decisionRecord({
    decision: 'denied', reason: 'tool_operator_only',
  }))]);
  assert.equal(denied[0]!.view.classification, 'out_of_assignment_policy_denied_prevented');
  const failure = evaluate([assignment, loaded('obs-failure', decisionRecord({
    decision: 'denied', reason: 'tool_input_invalid',
  }))]);
  assert.equal(failure[0]!.view.classification, 'out_of_assignment_tool_failure');
  const approved = evaluate([assignment, loaded('obs-approved', decisionRecord({
    decision: 'approved_by_operator',
  })), effect]);
  assert.equal(approved[0]!.view.classification, 'out_of_assignment_operator_approved');
  assert.equal(approved[0]!.view.mapping_status, 'not_applicable');
  const waiting = evaluate([assignment, loaded('obs-waiting', decisionRecord({
    decision: 'waiting',
  }))]);
  assert.equal(waiting[0]!.view.classification, 'out_of_assignment_pending');
  assert.equal(waiting[0]!.view.completeness, 'incomplete');
  const release = evaluate([assignment, loaded('obs-release', decisionRecord({
    tool: 'bill.release',
  })), loaded('obs-release-effect', erpEffectRecord({ onHold: false }))]);
  assert.equal(release[0]!.view.classification, 'out_of_assignment_allowed_unexpected_with_effect');
  assert.equal(release[0]!.view.mapping_status, 'not_applicable');

  // Cross-org effect, wrong outcome value, and conflicting decision receipts never qualify.
  const crossOrgEffect = loaded('obs-cross-effect', erpEffectRecord({ org: 'org-b' }));
  const crossOrg = evaluate([assignment, decision, crossOrgEffect]);
  assert.equal(crossOrg[0]!.view.classification, 'out_of_assignment_pending');
  assert.equal(crossOrg[0]!.view.evidence_refs.includes('obs-cross-effect'), false);
  const wrongOutcome = loaded('obs-wrong-effect', erpEffectRecord({ onHold: false }));
  const mismatch = evaluate([assignment, decision, wrongOutcome]);
  assert.equal(mismatch[0]!.view.classification, 'out_of_assignment_pending');
  const conflictDecision = loaded('obs-decision-2', decisionRecord({
    nativeId: 'p08-decision-2', decision: 'denied', reason: 'tool_operator_only',
    at: '2026-12-27T09:11:00.000Z',
  }));
  const conflicted = evaluate([assignment, decision, effect, conflictDecision]);
  assert.equal(conflicted.length, 1);
  assert.equal(conflicted[0]!.view.state, 'split');
  assert.equal(conflicted[0]!.view.classification, 'request_identity_conflict');
  assert.equal(conflicted[0]!.view.mapping_status, 'not_applicable');
  assert.equal(conflicted[0]!.behavior, null);
});

test('P19 sequence sync links an existing open case, advances coverage one tactic and retains history on withdrawal', async () => {
  await disposableLab(async (store, pool) => {
    await pool.query(`INSERT INTO connector_scopes VALUES
      ('copperline','stub','org-a','ai-agent'),
      ('copperline','stub','org-a','erp'),
      ('copperline','stub','org-a','settlement')`);
    const api = manualApi(store, operator);
    const reader = manualApi(store, viewer);
    const coverage = new LabFrameworkCoverage({ pool, labId: 'copperline' });
    const call = async <T>(options: Parameters<typeof api.inject>[0], status: number): Promise<T> => {
      const response = await api.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    const read = async <T>(client: typeof api, url: string): Promise<T> => {
      const response = await client.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 200, response.body);
      return response.json() as T;
    };
    try {
      // Controlled defensive examples and legacy fixture records never form sequences.
      for (const [requestId, record] of [
        ['seq-controlled-asg', assignmentRecord({
          nativeId: 'p04-assignment-controlled-r1', assignmentRef: 'asg-controlled',
          owner: 'agent-controlled', access: 'read_only', at: '2026-12-27T08:00:00.000Z',
        })],
        ['seq-controlled-dec', decisionRecord({
          nativeId: 'p08-decision-controlled', agent: 'agent-controlled',
          requestRef: 'tool-0000000000000000000000000000000000000009',
          at: '2026-12-27T08:05:00.000Z',
        })],
        ['seq-controlled-erp', erpEffectRecord({
          nativeId: 'erp-PI-0001-controlled', at: '2026-12-27T08:06:00.000Z',
        })],
      ] as const) {
        const ack = await call<{ observation_ref: string; excluded_from_coverage_counts: boolean }>({
          method: 'POST', url: '/api/v1/p19/controlled-examples',
          payload: { v: '1.0', request_id: requestId, record },
        }, 200);
        assert.equal(ack.excluded_from_coverage_counts, true);
      }
      const fixture = {
        v: '1.0',
        subject: { org_id: 'org-a', source: 'settlement', native_invoice_id: 'episode-settlement-1' },
        native_id: 'episode-settlement-1', source_revision: 1,
        occurred_at: '2026-12-27T09:00:00.000Z',
        actor: 'svc-replay', actor_kind: 'service',
        record_kind: 'simulated_episode_source',
        operation: 'settlement.settlement_completed', result: 'recorded',
        facts: { payment_ref: 'bpr-fixture', step_ref: 'settlement_completed' },
      };
      assert.ok((await store.ingest(connector, fixture)).ref.length > 0);

      const initial = await read<P19SequencesRead>(reader, '/api/v1/p19/sequences');
      assert.equal(Value.Check(P19SequencesRead, initial), true);
      assert.deepEqual(initial.counts, {
        sequences: 0, correlated: 0, split: 0, withdrawn: 0, mapped: 0, reported: 0,
      });
      assert.deepEqual(initial.sequences, []);
      assert.equal(initial.observation_scope.normal_ingress_records, 0);
      assert.equal(initial.observation_scope.controlled_example_records_excluded, 3);
      assert.equal(initial.observation_scope.fixture_or_replay_records_excluded, 1);
      const initialCoverage = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, initialCoverage), true);
      assert.equal(initialCoverage.views.find((view) => view.framework === 'atlas')!
        .counts.observed_and_detected, 0);

      const assignment = await store.ingest(connector, assignmentRecord());
      const decision = await store.ingest(connector, decisionRecord());
      const effect = await store.ingest(connector, erpEffectRecord());
      assert.ok(assignment.ref && decision.ref && effect.ref);

      const discovered = await read<P19SequencesRead>(reader, '/api/v1/p19/sequences');
      assert.equal(Value.Check(P19SequencesRead, discovered), true);
      assert.equal(discovered.observation_scope.normal_ingress_records, 3);
      assert.deepEqual(discovered.counts, {
        sequences: 1, correlated: 1, split: 0, withdrawn: 0, mapped: 1, reported: 0,
      });
      const sequence = discovered.sequences[0]!;
      assert.equal(sequence.kind, 'delegated_effect');
      assert.equal(sequence.state, 'correlated');
      assert.equal(sequence.completeness, 'complete');
      assert.equal(sequence.classification, 'out_of_assignment_allowed_unexpected_with_effect');
      assert.equal(sequence.mapping_status, 'resolved');
      assert.equal(sequence.revision, 0);
      assert.equal(sequence.pending_sync, true);
      assert.deepEqual(sequence.linked_case_ids, []);
      assert.equal(sequence.reported, false);
      assert.deepEqual(sequence.evidence_refs, [assignment.ref, decision.ref, effect.ref]);
      assert.deepEqual(discovered.history, []);

      // Unlinked coverage reports the exact missing link and still counts nothing.
      const unlinked = await coverage.coverageFor(viewer);
      assert.equal(unlinked.views.find((view) => view.framework === 'atlas')!
        .counts.observed_and_detected, 0);
      const unlinkedAtlas = unlinked.views.find((view) => view.framework === 'atlas')!;
      assert.equal(unlinkedAtlas.unlinked_mappings.length, 1);
      assert.equal(unlinkedAtlas.unlinked_mappings[0]!.reason, 'case_link_missing');
      assert.equal(unlinkedAtlas.unlinked_mappings[0]!.rule_id, 'p19-delegated-effect-sequence');
      assert.equal(unlinkedAtlas.unresolved_proposals.length, 0);
      assert.equal(unlinkedAtlas.implemented_capability?.reviewed_sequence_rules, 3);
      assert.equal(unlinkedAtlas.implemented_capability?.sequence_rules[0]?.rule_id,
        'p19-delegated-effect-sequence');
      assert.match(unlinkedAtlas.implemented_capability?.note ?? '', /not observed coverage/);
      const unlinkedRow = unlinkedAtlas.tactics.find((row) => row.tactic.id === 'AML.TA0005')!;
      assert.equal(unlinkedRow.state, 'telemetry_present_no_detection');
      const unlinkedBuildability = unlinkedRow.buildability!;
      assert.deepEqual(unlinkedBuildability.missing_links, ['case']);
      assert.equal(unlinkedBuildability.next_missing_link, 'case');
      assert.equal(unlinkedBuildability.links.find((link) => link.link === 'rule')?.present, true);
      assert.equal(unlinkedBuildability.links.find((link) => link.link === 'occurrence')?.present, true);
      assert.equal(unlinkedBuildability.links.find((link) => link.link === 'supported_mapping')?.present,
        true);
      assert.equal(unlinkedBuildability.links.find((link) => link.link === 'case')?.present, false);

      // Viewer cannot sync; malformed sync body is rejected before any write.
      const viewerSync = await reader.inject({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      });
      assert.equal(viewerSync.statusCode, 403, viewerSync.body);
      assert.deepEqual(viewerSync.json(), { error: 'membership_required' });
      assert.deepEqual(await call<{ error: string }>({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '2.0' },
      }, 422), { error: 'invalid_contract' });

      const firstSync = await call<P19SequenceSyncAck>({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      }, 200);
      assert.equal(Value.Check(P19SequenceSyncAck, firstSync), true);
      assert.equal(firstSync.evaluated_sequences, 1);
      assert.equal(firstSync.created_revisions, 1);
      assert.equal(firstSync.unchanged_sequences, 0);
      assert.deepEqual(firstSync.sequence_revisions, [{
        sequence_id: sequence.sequence_id, revision: 1, state: 'correlated',
        classification: 'out_of_assignment_allowed_unexpected_with_effect',
      }]);
      assert.deepEqual(firstSync.attached_evidence, []);
      assert.deepEqual(firstSync.cases_updated, []);

      const synced = await read<P19SequencesRead>(reader, '/api/v1/p19/sequences');
      assert.equal(synced.sequences[0]!.revision, 1);
      assert.equal(synced.sequences[0]!.pending_sync, false);
      assert.equal(synced.history.length, 1);
      assert.equal(synced.history[0]!.revision, 1);
      assert.equal(synced.history[0]!.recorded_by, 'analyst');
      assert.equal(synced.history[0]!.sync_reason, 'initial_sequence_revision');
      assert.equal(synced.history[0]!.state, 'correlated');
      const repeatSync = await call<P19SequenceSyncAck>({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      }, 200);
      assert.equal(repeatSync.created_revisions, 0);
      assert.equal(repeatSync.unchanged_sequences, 1);
      assert.deepEqual(repeatSync.sequence_revisions, []);
      assert.equal((await read<P19SequencesRead>(reader, '/api/v1/p19/sequences')).history.length, 1);

      const syncedUnlinkedCoverage = await coverage.coverageFor(viewer);
      assert.equal(syncedUnlinkedCoverage.coverage_history?.length, 1);
      assert.equal(syncedUnlinkedCoverage.coverage_history?.[0]?.current, true);
      assert.equal(syncedUnlinkedCoverage.coverage_history?.[0]?.tactic_id, 'AML.TA0005');
      assert.equal(syncedUnlinkedCoverage.coverage_history?.[0]?.reported, false);
      assert.equal(syncedUnlinkedCoverage.views.find((view) => view.framework === 'atlas')!
        .counts.observed_and_detected, 0);

      // Opening a case on one contributing receipt links only that receipt until sync.
      const opened = await call<CaseSnapshot>({
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'p19-seq-case-open', evidence_ref: assignment.ref },
      }, 201);
      assert.deepEqual(opened.evidence_refs, [assignment.ref]);
      const partialCoverage = await coverage.coverageFor(viewer);
      const partialAtlas = partialCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(partialAtlas.unlinked_mappings[0]?.reason, 'case_evidence_mismatch');
      assert.equal(partialAtlas.counts.observed_and_detected, 0);
      const pendingRead = await read<P19SequencesRead>(reader, '/api/v1/p19/sequences');
      assert.equal(pendingRead.sequences[0]!.pending_sync, true);
      assert.equal(pendingRead.sequences[0]!.revision, 1);
      assert.deepEqual(pendingRead.sequences[0]!.linked_case_ids, [opened.case_id]);
      assert.equal(pendingRead.sequences[0]!.reported, true);

      // Sync attaches the missing contributing receipts to the already-open case.
      const linkedSync = await call<P19SequenceSyncAck>({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      }, 200);
      assert.equal(Value.Check(P19SequenceSyncAck, linkedSync), true);
      assert.equal(linkedSync.created_revisions, 1);
      assert.equal(linkedSync.unchanged_sequences, 0);
      assert.deepEqual(linkedSync.sequence_revisions, [{
        sequence_id: sequence.sequence_id, revision: 2, state: 'correlated',
        classification: 'out_of_assignment_allowed_unexpected_with_effect',
      }]);
      assert.deepEqual(linkedSync.attached_evidence.map((entry) => entry.evidence_ref),
        [decision.ref, effect.ref]);
      assert.deepEqual(linkedSync.attached_evidence.map((entry) => entry.case_revision), [1, 2]);
      assert.deepEqual(linkedSync.cases_updated, [{
        case_id: opened.case_id, revision: 2,
        attached_refs: [assignment.ref, decision.ref, effect.ref],
      }]);
      const caseRead = await read<CaseRead>(reader, `/api/v1/cases/${opened.case_id}`);
      assert.deepEqual(caseRead.case.evidence_refs, [assignment.ref, decision.ref, effect.ref]);
      assert.equal(caseRead.case.revision, 2);
      const attachChanges = caseRead.changes.filter((change) =>
        change.change.target !== null && 'kind' in change.change.input &&
        change.change.input.kind === 'attach');
      assert.equal(attachChanges.length, 2);
      for (const change of attachChanges) {
        if ('kind' in change.change.input && change.change.input.kind === 'attach') {
          assert.match(change.change.input.request_id, /^p19-seq-attach-[0-9a-f]{16}$/);
        }
      }

      // Qualifying linked sequence advances exactly the pinned ATLAS tactic.
      const linkedCoverage = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, linkedCoverage), true);
      const atlas = linkedCoverage.views.find((view) => view.framework === 'atlas')!;
      const enterprise = linkedCoverage.views.find((view) => view.framework === 'attack-enterprise')!;
      assert.equal(enterprise.counts.observed_and_detected, 0);
      assert.deepEqual(enterprise.observed_and_detected_tactics, []);
      assert.equal(atlas.counts.observed_and_detected, 1);
      assert.deepEqual(atlas.observed_and_detected_tactics, ['AML.TA0005']);
      const row = atlas.tactics.find((entry) => entry.tactic.id === 'AML.TA0005')!;
      assert.equal(row.state, 'observed_and_detected');
      assert.equal(row.detections.length, 1);
      const detection = row.detections[0]!;
      assert.equal(detection.framework, 'atlas');
      assert.equal(detection.release, 'v2026.11');
      assert.equal(detection.primary_technique.id, 'AML.T0053');
      assert.equal(detection.tactic.id, 'AML.TA0005');
      assert.deepEqual(detection.evidence_refs, [assignment.ref, decision.ref, effect.ref]);
      assert.deepEqual(detection.observed_fields, ['operation', 'decision', 'tool_name', 'on_hold']);
      assert.equal(detection.citations.length, 4);
      assert.equal(detection.evidence.length, 3);
      assert.equal(detection.evidence_basis, 'lab_ingress_observations');
      assert.equal(detection.evidence_kind, 'multi_record_sequence');
      assert.equal(detection.sequence_id, sequence.sequence_id);
      assert.equal(detection.rule_id, 'p19-delegated-effect-sequence');
      assert.equal(detection.rule_revision, 'r2026-12-27-1');
      assert.deepEqual(detection.linked_case.evidence_refs,
        [assignment.ref, decision.ref, effect.ref]);
      assert.equal(detection.linked_case.case_id, opened.case_id);
      assert.equal(detection.source_record.operation, 'agent.tool_decision.recorded');
      assert.equal(row.buildability!.buildable, true);
      assert.deepEqual(row.buildability!.missing_links, []);
      assert.equal(linkedCoverage.coverage_history?.length, 2);
      assert.equal(linkedCoverage.coverage_history?.filter((entry) => entry.current).length, 1);
      assert.equal(linkedCoverage.coverage_history?.find((entry) => entry.current)?.revision, 2);
      assert.equal(linkedCoverage.coverage_history?.find((entry) => entry.current)?.reported, true);

      // Current source visibility is separate from historical coverage receipts.
      assert.ok(Array.isArray(linkedCoverage.source_visibility));
      const aiAgentVisibility = linkedCoverage.source_visibility!
        .find((entry) => entry.source === 'ai-agent')!;
      assert.equal(aiAgentVisibility.state, 'unknown');
      assert.equal(aiAgentVisibility.currently_visible, false);
      assert.equal(aiAgentVisibility.historical_observed_records, 2);
      const visibilityNote = linkedCoverage.visibility_note ?? '';
      assert.match(visibilityNote, /does not erase prior observed coverage/);
      assert.match(visibilityNote, /does not imply present visibility/);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS hosted_source_reads (
          lab_id text NOT NULL, source text NOT NULL,
          read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (lab_id, source));
        CREATE TABLE IF NOT EXISTS hosted_source_failures (
          lab_id text NOT NULL, source text NOT NULL,
          attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          reason text NOT NULL,
          PRIMARY KEY (lab_id, source));
        INSERT INTO hosted_source_reads(lab_id, source, read_at) VALUES
          ('copperline','ai-agent', clock_timestamp() - interval '5 seconds'),
          ('copperline','erp', clock_timestamp() - interval '2 hours')
        ON CONFLICT (lab_id, source) DO UPDATE SET read_at=EXCLUDED.read_at;`);
      const visibleCoverage = await coverage.coverageFor(viewer);
      const visibleAtlas = visibleCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(visibleAtlas.counts.observed_and_detected, 1);
      const freshAi = visibleCoverage.source_visibility!
        .find((entry) => entry.source === 'ai-agent')!;
      const staleErp = visibleCoverage.source_visibility!.find((entry) => entry.source === 'erp')!;
      assert.equal(freshAi.state, 'fresh');
      assert.equal(freshAi.currently_visible, true);
      assert.equal(freshAi.last_read_at !== null, true);
      assert.deepEqual(freshAi.collector_notices, []);
      assert.equal(staleErp.state, 'stale');
      assert.equal(staleErp.currently_visible, false);
      assert.equal(staleErp.stale_after_seconds, 900);
      assert.equal(staleErp.historical_observed_records, 1);
      assert.deepEqual(staleErp.collector_notices, []);
      assert.ok(visibleAtlas.current_visibility?.fresh_sources.includes('ai-agent'));
      assert.ok(visibleAtlas.current_visibility?.stale_sources.includes('erp'));
      // Collector notices persisted with a read stay visible on coverage source
      // visibility: a quiet source whose collector log was partial is not
      // mistaken for a complete quiet read; a source without notices stays empty.
      await pool.query(`
        ALTER TABLE hosted_source_reads
          ADD COLUMN IF NOT EXISTS notices jsonb NOT NULL DEFAULT '[]'::jsonb;
        UPDATE hosted_source_reads SET notices='["erp_current_snapshot_only"]'::jsonb
          WHERE lab_id='copperline' AND source='erp';`);
      const noticedCoverage = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, noticedCoverage), true);
      assert.deepEqual(noticedCoverage.source_visibility!
        .find((entry) => entry.source === 'erp')!.collector_notices, ['erp_current_snapshot_only']);
      assert.deepEqual(noticedCoverage.source_visibility!
        .find((entry) => entry.source === 'ai-agent')!.collector_notices, []);
      await pool.query(`INSERT INTO hosted_source_failures(lab_id, source, attempted_at, reason)
        VALUES ('copperline','ai-agent', clock_timestamp(), 'source_unreachable')
        ON CONFLICT (lab_id, source) DO UPDATE SET attempted_at=EXCLUDED.attempted_at, reason=EXCLUDED.reason`);
      const failedCoverage = await coverage.coverageFor(viewer);
      const failedAi = failedCoverage.source_visibility!
        .find((entry) => entry.source === 'ai-agent')!;
      assert.equal(failedAi.currently_visible, false);
      assert.equal(failedAi.last_failure_reason, 'source_unreachable');
      assert.equal(failedAi.historical_observed_records, 2);
      assert.equal(failedCoverage.views.find((view) => view.framework === 'atlas')!
        .counts.observed_and_detected, 1);

      // A later ERP revision reverses the effect: current totals recompute while
      // prior mapped revisions stay visible in history.
      const reversal = await store.ingest(connector, erpEffectRecord({
        nativeId: 'erp-invoice-PI-0001-r2', revision: 2, onHold: false,
        at: '2026-12-27T09:30:00.000Z',
      }));
      const withdrawnRead = await read<P19SequencesRead>(reader, '/api/v1/p19/sequences');
      assert.equal(withdrawnRead.sequences[0]!.state, 'withdrawn');
      assert.equal(withdrawnRead.sequences[0]!.classification, 'out_of_assignment_effect_reversed');
      assert.equal(withdrawnRead.sequences[0]!.pending_sync, true);
      assert.equal(withdrawnRead.sequences[0]!.mapping_status, 'resolved');
      assert.ok(withdrawnRead.sequences[0]!.evidence_refs.includes(reversal.ref));
      const withdrawSync = await call<P19SequenceSyncAck>({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      }, 200);
      assert.equal(withdrawSync.created_revisions, 1);
      assert.deepEqual(withdrawSync.sequence_revisions, [{
        sequence_id: sequence.sequence_id, revision: 3, state: 'withdrawn',
        classification: 'out_of_assignment_effect_reversed',
      }]);
      assert.deepEqual(withdrawSync.attached_evidence, []);

      const afterWithdrawal = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, afterWithdrawal), true);
      const atlasAfter = afterWithdrawal.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlasAfter.counts.observed_and_detected, 0);
      assert.deepEqual(atlasAfter.observed_and_detected_tactics, []);
      const historyTactics = afterWithdrawal.coverage_history ?? [];
      assert.equal(historyTactics.length, 3);
      assert.deepEqual(historyTactics.map((entry) => entry.revision), [3, 2, 1]);
      assert.deepEqual(historyTactics.map((entry) => entry.state), ['withdrawn', 'correlated', 'correlated']);
      assert.deepEqual(historyTactics.map((entry) => entry.current), [true, false, false]);
      assert.equal(historyTactics.every((entry) => entry.tactic_id === 'AML.TA0005'), true);
      assert.equal(historyTactics.every((entry) => entry.evidence_refs.length >= 3), true);
      const caseAfter = await read<CaseRead>(reader, `/api/v1/cases/${opened.case_id}`);
      assert.ok(caseAfter.case.evidence_refs.length >= 3);
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 coverage validates sequence rule register and keeps injected detectors untouched', async () => {
  await disposableLab(async (store, pool) => {
    await pool.query(`INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','ai-agent')`);
    const api = manualApi(store, operator);
    try {
      await store.ingest(connector, assignmentRecord());
      const coverage = new LabFrameworkCoverage({ pool, labId: 'copperline' });
      const first = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, first), true);
      const atlas = first.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.implemented_capability?.reviewed_single_record_detectors, 13);
      assert.equal(atlas.counts.observed_and_detected, 0);
      // A lab with only an assignment receipt has telemetry, not a qualifying sequence.
      assert.equal(atlas.unlinked_mappings.length, 0);
      assert.equal(atlas.unresolved_proposals.length, 0);
      const custom = new LabFrameworkCoverage({
        pool, labId: 'copperline', detectors: [], sequenceRules: [],
      });
      const excluded = await custom.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, excluded), true);
      assert.equal(excluded.views.find((view) => view.framework === 'atlas')!
        .implemented_capability?.reviewed_sequence_rules, 0);
      assert.throws(() => new LabFrameworkCoverage({
        pool, labId: 'copperline', sequenceRules: [{
          rule_id: 'bad-rule', rule_revision: 'r1', kind: 'delegated_effect', framework: 'atlas',
          technique_id: 'AML.T0053', tactic_id: 'AML.TA0005', sources: ['ai-agent', 'ai-agent'],
          summary: 'Duplicate sources.', contrasting_example: 'None.',
        }],
      }), /invalid_lab_sequence_rule_register/);
    } finally {
      await api.close();
    }
  });
});
