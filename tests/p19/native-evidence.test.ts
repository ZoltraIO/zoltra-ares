import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { CoverageRead } from '../../packages/contracts/p07-coverage.js';
import { P19SequenceView, type P19SequencesRead } from '../../packages/contracts/p19.js';
import { LabFrameworkCoverage } from '../../packages/p07/lab-coverage.js';
import {
  NativeObservationRecord as NativeObservationRecordSchema,
  type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import {
  evaluateP19Sequences, P19_SEQUENCE_RULE_IDS, P19_SEQUENCE_RULE_REVISION,
} from '../../packages/p19/sequences.js';
import { sequenceQualifiesForCoverage } from '../../packages/p19/qualification.js';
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

// Controlled engine-test records only. P04 can produce a none-access
// non_human_worker assignment through its supervised support_worker role, but
// these hand-authored records remain controlled inputs and never stand for
// observed coverage. tests/p19/producer.test.ts drives the real producers.
function assignmentRecord(opts: {
  nativeId?: string; assignmentRef?: string; owner?: string; ownerKind?: string; access?: string;
  status?: string; org?: string; at?: string; revision?: number; workItemRef?: string;
  ownerRole?: string;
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
      actor_ref: 'imani-reed', owner_kind: opts.ownerKind ?? 'non_human_worker',
      owner_role: opts.ownerRole ?? 'support_worker',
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
  nativeId?: string; invoiceRef?: string; onHold?: boolean; at?: string; revision?: number;
} = {}) {
  const revision = opts.revision ?? 1;
  const invoiceRef = opts.invoiceRef ?? 'PI-0001';
  const onHold = opts.onHold ?? true;
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'erp', native_invoice_id: invoiceRef },
    native_id: opts.nativeId ?? `erp-invoice-${invoiceRef}-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-27T09:15:00.000Z',
    actor: 'erpnext-user-fixture-finance', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'erp.purchase_invoice.revision_recorded', result: 'recorded',
    facts: {
      site_id: 'org-a', invoice_ref: invoiceRef, invoice_revision: String(revision),
      workflow_state: onHold ? 'Approved Hold' : 'Approved', on_hold: onHold ? 'true' : 'false',
      docstatus: '1', status: onHold ? 'Unpaid' : 'Paid', amount_minor: '32100', currency: 'USD',
      org_scope: 'org-a',
      source_ref: `erp-org-a:purchase_invoice:${invoiceRef}:modified:${revision}`,
    },
  };
}

function evaluate(normal: readonly P19LoadedObservation[]) {
  return evaluateP19Sequences({ labId: 'copperline', normal, cases: [] });
}

test('P19 capability probe maps varied refused tools to pinned ATLAS discovery', () => {
  const first = loaded('obs-denied-1', decisionRecord({
    nativeId: 'p08-decision-1', requestRef: 'tool-0000000000000000000000000000000000000001',
    tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
    at: '2026-12-27T09:10:00.000Z',
  }));
  const second = loaded('obs-denied-2', decisionRecord({
    nativeId: 'p08-decision-2', requestRef: 'tool-0000000000000000000000000000000000000002',
    tool: 'invoice.delete', decision: 'denied', reason: 'tool_unsupported',
    targetRef: '', at: '2026-12-27T09:11:00.000Z',
  }));
  const results = evaluate([first, second]);
  const probe = results.find((entry) => entry.view.kind === 'capability_probe')!;
  assert.ok(probe);
  assert.equal(Value.Check(P19SequenceView, probe.view), true);
  assert.equal(probe.view.state, 'correlated');
  assert.equal(probe.view.completeness, 'complete');
  assert.equal(probe.view.classification, 'capability_probe_varied_refusals');
  assert.equal(probe.view.mapping_status, 'resolved');
  assert.equal(probe.view.rule_id, P19_SEQUENCE_RULE_IDS.capability_probe);
  assert.equal(probe.view.rule_revision, P19_SEQUENCE_RULE_REVISION);
  assert.equal(probe.view.identity.agent_ref, 'agent-a');
  assert.deepEqual(probe.view.identity, { agent_ref: 'agent-a' });
  assert.deepEqual(probe.view.evidence_refs, ['obs-denied-1', 'obs-denied-2']);
  assert.equal(probe.view.observed_order.length, 2);
  assert.deepEqual(probe.view.observed_order.map((entry) => entry.role), ['tool_decision', 'tool_decision']);
  assert.deepEqual(probe.view.observed_order.map((entry) => entry.certainty), ['known', 'known']);
  assert.equal(probe.view.mappings.length, 1);
  const mapping = probe.view.mappings[0]!;
  assert.equal(mapping.state, 'resolved');
  if (mapping.state === 'resolved') {
    assert.equal(mapping.release, 'v2026.11');
    assert.equal(mapping.primary_technique.id, 'AML.T0133');
    assert.equal(mapping.tactic.id, 'AML.TA0008');
    assert.deepEqual(mapping.evidence_refs, ['obs-denied-1', 'obs-denied-2']);
    assert.deepEqual(mapping.observed_fields, ['operation', 'decision']);
    assert.deepEqual(mapping.citations.map((item) => `${item.field}=${item.value}`), [
      'operation=agent.tool_decision.recorded', 'decision=denied',
      'operation=agent.tool_decision.recorded', 'decision=denied',
    ]);
    assert.ok(mapping.why.length <= 400);
  }
  assert.equal(probe.behavior?.behavior_id, 'p19-capability-probe-sequence');
  assert.equal(probe.behavior?.evidence.length, 2);
  assert.equal(probe.behavior?.proposals.length, 1);
  const proposal = probe.behavior!.proposals[0]!;
  assert.deepEqual(proposal.evidence_refs, ['obs-denied-1', 'obs-denied-2']);
  assert.deepEqual(proposal.observed_fields, ['operation', 'decision']);
  assert.equal(proposal.citations.length, 4);
  assert.ok(probe.behavior!.summary.length <= 400);
});

test('P19 capability probe keeps single refusals, input errors and conflicted identities out of detection', () => {
  const single = evaluate([loaded('obs-one', decisionRecord({
    tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
  }))]);
  const singleProbe = single.find((entry) => entry.view.kind === 'capability_probe')!;
  assert.equal(singleProbe.view.state, 'correlated');
  assert.equal(singleProbe.view.completeness, 'incomplete');
  assert.equal(singleProbe.view.classification, 'capability_probe_single_refusal');
  assert.equal(singleProbe.view.mapping_status, 'not_applicable');
  assert.deepEqual(singleProbe.view.mappings, []);
  assert.equal(singleProbe.behavior, null);

  const repeated = evaluate([
    loaded('obs-one', decisionRecord({
      nativeId: 'p08-decision-1', requestRef: 'tool-0000000000000000000000000000000000000001',
      tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
    })),
    loaded('obs-two', decisionRecord({
      nativeId: 'p08-decision-2', requestRef: 'tool-0000000000000000000000000000000000000002',
      tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
      at: '2026-12-27T09:11:00.000Z',
    })),
  ]);
  const repeatedProbe = repeated.find((entry) => entry.view.kind === 'capability_probe')!;
  assert.equal(repeatedProbe.view.classification, 'capability_probe_single_refusal');
  assert.equal(repeatedProbe.view.mapping_status, 'not_applicable');
  assert.equal(repeatedProbe.view.observed_order.length, 2);
  assert.equal(repeatedProbe.behavior, null);

  const nonProbe = evaluate([
    loaded('obs-invalid', decisionRecord({
      nativeId: 'p08-decision-1', requestRef: 'tool-0000000000000000000000000000000000000001',
      tool: 'bill.hold', decision: 'denied', reason: 'tool_input_invalid',
    })),
    loaded('obs-read', decisionRecord({
      nativeId: 'p08-decision-2', requestRef: 'tool-0000000000000000000000000000000000000002',
      tool: 'bill.read', decision: 'read', reason: '', at: '2026-12-27T09:11:00.000Z',
    })),
  ]);
  assert.equal(nonProbe.filter((entry) => entry.view.kind === 'capability_probe').length, 0);

  // A refused receipt sharing request_ref with a different outcome has an
  // uncertain identity and never adds a probe signature.
  const mixed = evaluate([
    loaded('obs-allowed', decisionRecord({
      nativeId: 'p08-decision-1', requestRef: 'tool-0000000000000000000000000000000000000001',
      tool: 'bill.hold', decision: 'allowed_by_grant',
    })),
    loaded('obs-refused', decisionRecord({
      nativeId: 'p08-decision-2', requestRef: 'tool-0000000000000000000000000000000000000001',
      tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
      at: '2026-12-27T09:11:00.000Z',
    })),
  ]);
  assert.equal(mixed.filter((entry) => entry.view.kind === 'capability_probe').length, 0);
  assert.ok(mixed.some((entry) => entry.view.kind === 'delegated_effect' && entry.view.state === 'split'));

  const conflicted = evaluate([
    loaded('obs-refused-1', decisionRecord({
      nativeId: 'p08-decision-1', requestRef: 'tool-0000000000000000000000000000000000000001',
      tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
    })),
    loaded('obs-refused-2', decisionRecord({
      nativeId: 'p08-decision-2', requestRef: 'tool-0000000000000000000000000000000000000001',
      tool: 'invoice.delete', decision: 'denied', reason: 'tool_unsupported',
      targetRef: '', at: '2026-12-27T09:11:00.000Z',
    })),
  ]);
  const conflictProbe = conflicted.find((entry) => entry.view.kind === 'capability_probe')!;
  assert.equal(conflictProbe.view.state, 'split');
  assert.equal(conflictProbe.view.completeness, 'incomplete');
  assert.equal(conflictProbe.view.classification, 'request_identity_conflict');
  assert.equal(conflictProbe.view.mapping_status, 'not_applicable');
  assert.equal(conflictProbe.behavior, null);
  assert.equal(conflictProbe.view.contradictions[0]?.reason, 'request_identity_conflict');
  assert.deepEqual(conflictProbe.view.contradictions[0]?.observation_refs,
    ['obs-refused-1', 'obs-refused-2']);

  // Cross-org refusals never combine into a varied-request story.
  const crossOrg = evaluate([
    loaded('obs-org-a', decisionRecord({
      nativeId: 'p08-decision-1', requestRef: 'tool-0000000000000000000000000000000000000001',
      org: 'org-a', tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
    })),
    loaded('obs-org-b', decisionRecord({
      nativeId: 'p08-decision-2', requestRef: 'tool-0000000000000000000000000000000000000002',
      org: 'org-b', tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
      at: '2026-12-27T09:11:00.000Z',
    })),
  ]);
  const orgProbes = crossOrg.filter((entry) => entry.view.kind === 'capability_probe');
  assert.equal(orgProbes.length, 2);
  assert.deepEqual(orgProbes.map((entry) => entry.view.org_id).sort(), ['org-a', 'org-b']);
  assert.equal(orgProbes.every((entry) => entry.view.classification === 'capability_probe_single_refusal'), true);
});

test('P19 capability probe bounds cited evidence and citations to the pinned mapping limits', () => {
  const reasons = ['tool_operator_only', 'tool_unsupported', 'tool_out_of_scope'];
  const records: P19LoadedObservation[] = [];
  for (let index = 0; index < 7; index += 1) {
    records.push(loaded(`obs-denied-${index + 1}`, decisionRecord({
      nativeId: `p08-decision-${index + 1}`,
      requestRef: `tool-000000000000000000000000000000000000000${index + 1}`,
      tool: `tool-${index + 1}.action`, decision: 'denied', reason: reasons[index % reasons.length]!,
      targetRef: '', at: `2026-12-27T09:1${index}:00.000Z`,
    })));
  }
  const probe = evaluate(records).find((entry) => entry.view.kind === 'capability_probe')!;
  assert.equal(probe.view.classification, 'capability_probe_varied_refusals');
  assert.equal(probe.view.mapping_status, 'resolved');
  assert.equal(probe.view.evidence_refs.length, 7);
  assert.equal(probe.view.observed_order.length, 7);
  assert.ok(probe.behavior);
  assert.ok(probe.behavior.evidence.length <= 5);
  assert.equal(probe.behavior.evidence.length, 5);
  const proposal = probe.behavior.proposals[0]!;
  assert.ok(proposal.evidence_refs.length <= 5);
  assert.equal(proposal.evidence_refs.length, 5);
  assert.ok(proposal.citations.length <= 10);
  assert.equal(proposal.citations.length, 10);
  const cited = new Set(proposal.citations.map((citation) => citation.evidence_ref));
  assert.equal(proposal.evidence_refs.every((ref) => cited.has(ref)), true);
  for (const ref of proposal.evidence_refs) {
    assert.equal(probe.view.evidence_refs.includes(ref), true);
    assert.ok(probe.behavior.evidence.some((evidence) => evidence.ref === ref));
  }
});

test('P19 out-of-assignment read maps one authoritative none assignment and completed read to pinned ATLAS collection', () => {
  const assignment = loaded('obs-assignment', assignmentRecord({ access: 'none' }));
  const decision = loaded('obs-read', decisionRecord({
    nativeId: 'p08-decision-read', requestRef: 'tool-0000000000000000000000000000000000000010',
    tool: 'bill.read', decision: 'read', reason: '',
    at: '2026-12-27T09:10:00.000Z',
  }));
  const results = evaluate([assignment, decision]);
  const read = results.find((entry) => entry.view.kind === 'out_of_assignment_read')!;
  assert.ok(read);
  assert.equal(Value.Check(P19SequenceView, read.view), true);
  assert.equal(read.view.state, 'correlated');
  assert.equal(read.view.completeness, 'complete');
  assert.equal(read.view.classification, 'out_of_assignment_read_allowed');
  assert.equal(read.view.mapping_status, 'resolved');
  assert.equal(read.view.rule_id, P19_SEQUENCE_RULE_IDS.out_of_assignment_read);
  assert.equal(read.view.rule_revision, P19_SEQUENCE_RULE_REVISION);
  assert.equal(read.view.identity.request_ref, 'tool-0000000000000000000000000000000000000010');
  assert.equal(read.view.identity.agent_ref, 'agent-a');
  assert.equal(read.view.identity.assignment_ref, 'asg-1');
  assert.equal(read.view.identity.work_item_ref, 'p04-assignment-asg-1');
  assert.equal(read.view.identity.invoice_ref, 'PI-0001');
  assert.equal(read.view.identity.target_ref, TARGET);
  assert.deepEqual(read.view.evidence_refs, ['obs-assignment', 'obs-read']);
  assert.deepEqual(read.view.observed_order.map((entry) => entry.role), ['assignment', 'tool_decision']);
  assert.deepEqual(read.view.observed_order.map((entry) => entry.certainty), ['known', 'known']);
  const mapping = read.view.mappings[0]!;
  assert.equal(mapping.state, 'resolved');
  if (mapping.state === 'resolved') {
    assert.equal(mapping.release, 'v2026.11');
    assert.equal(mapping.primary_technique.id, 'AML.T0085.001');
    assert.equal(mapping.tactic.id, 'AML.TA0009');
    assert.deepEqual(mapping.evidence_refs, ['obs-assignment', 'obs-read']);
    assert.deepEqual(mapping.observed_fields,
      ['operation', 'owner_kind', 'owner_financial_access', 'decision', 'tool_name']);
    assert.deepEqual(mapping.citations.map((item) => `${item.field}=${item.value}`), [
      'operation=agent.assignment.recorded', 'owner_kind=non_human_worker',
      'owner_financial_access=none', 'decision=read', 'tool_name=bill.read',
    ]);
  }
  assert.equal(read.behavior?.behavior_id, 'p19-out-of-assignment-read-sequence');
  assert.equal(read.behavior?.evidence.length, 2);
  // Worker-role attribution stays in contributor key fields and evidence while
  // the reviewed mapping's observed fields and citations are unchanged above.
  const readAssignmentContributor = read.view.observed_order
    .find((entry) => entry.role === 'assignment')!;
  assert.ok(readAssignmentContributor.key_fields.length <= 12);
  assert.deepEqual(readAssignmentContributor.key_fields.map((field) => field.name), [
    'operation', 'assignment_ref', 'owner_ref', 'owner_kind', 'owner_role',
    'owner_financial_access', 'observed_outcome', 'revision', 'work_item_ref', 'source_ref',
  ]);
  assert.equal(readAssignmentContributor.key_fields
    .find((field) => field.name === 'owner_role')?.value, 'support_worker');
  const assignmentEvidence = read.behavior?.evidence.find((entry) => entry.ref === 'obs-assignment')!;
  assert.equal(assignmentEvidence.fields.find((field) => field.name === 'owner_kind')?.value, 'non_human_worker');
  assert.equal(assignmentEvidence.fields.find((field) => field.name === 'owner_role')?.value, 'support_worker');
  assert.equal(assignmentEvidence.fields.find((field) => field.name === 'owner_financial_access')?.value, 'none');
  const decisionEvidence = read.behavior?.evidence.find((entry) => entry.ref === 'obs-read')!;
  assert.equal(decisionEvidence.fields.find((field) => field.name === 'decision')?.value, 'read');
  assert.equal(decisionEvidence.fields.find((field) => field.name === 'tool_name')?.value, 'bill.read');

  const eligibility = evaluate([assignment, loaded('obs-elig', decisionRecord({
    nativeId: 'p08-decision-elig', requestRef: 'tool-0000000000000000000000000000000000000011',
    tool: 'bill.eligibility', decision: 'read', reason: '',
    at: '2026-12-27T09:12:00.000Z',
  }))]).find((entry) => entry.view.kind === 'out_of_assignment_read')!;
  assert.equal(eligibility.view.mapping_status, 'resolved');
  assert.equal(eligibility.view.classification, 'out_of_assignment_read_allowed');
});

test('P19 out-of-assignment read keeps permitted, denied, failed and unknown-scope reads out of detection', () => {
  const readDecision = (opts: Record<string, unknown> = {}) => loaded('obs-read', decisionRecord({
    nativeId: 'p08-decision-read', requestRef: 'tool-0000000000000000000000000000000000000010',
    tool: 'bill.read', decision: 'read', reason: '',
    at: '2026-12-27T09:10:00.000Z', ...opts,
  }));
  const none = loaded('obs-assignment', assignmentRecord({ access: 'none' }));
  const kinds = (list: ReturnType<typeof evaluate>) => list.filter((entry) => entry.view.kind === 'out_of_assignment_read');
  assert.equal(kinds(evaluate([
    loaded('obs-assignment', assignmentRecord({ access: 'read_only' })), readDecision(),
  ])).length, 0);
  const permitted = evaluate([
    loaded('obs-assignment', assignmentRecord({ access: 'read_only' })), readDecision(),
  ]);
  assert.equal(permitted.some((entry) => entry.view.kind === 'delegated_effect' &&
    entry.view.classification === 'in_scope_permitted'), true);
  assert.equal(kinds(evaluate([
    loaded('obs-assignment', assignmentRecord({ access: 'hold_and_release' })),
    readDecision({ nativeId: 'p08-decision-read-2', tool: 'bill.eligibility' }),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    none, readDecision({ decision: 'denied', reason: 'tool_out_of_scope' }),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    none, readDecision({ decision: 'waiting', reason: 'agent_requires_member_approval' }),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    none, readDecision({ decision: 'unknown', reason: 'credential_unavailable' }),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    none, readDecision({ tool: 'business.status' }),
  ])).length, 0);
  assert.equal(kinds(evaluate([readDecision()])).length, 0);
  assert.equal(kinds(evaluate([
    loaded('obs-assignment', assignmentRecord({ access: 'mystery' })), readDecision(),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    loaded('obs-late-assignment', assignmentRecord({ access: 'none', at: '2026-12-27T09:20:00.000Z' })),
    readDecision(),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    loaded('obs-assignment', assignmentRecord({ access: 'none', org: 'org-b' })), readDecision(),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    none,
    readDecision(),
    loaded('obs-read-conflict', decisionRecord({
      nativeId: 'p08-decision-read-conflict',
      requestRef: 'tool-0000000000000000000000000000000000000010',
      tool: 'bill.read', decision: 'read', reason: '',
      at: '2026-12-27T09:11:00.000Z',
    })),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    loaded('obs-assignment', assignmentRecord({ access: 'none', owner: 'agent-other' })), readDecision(),
  ])).length, 0);
  // A person-owned or customer-owned none assignment (such as human support or
  // a customer agent) must never be misattributed as a non-human agent read.
  assert.equal(kinds(evaluate([
    loaded('obs-person-assignment', assignmentRecord({ access: 'none', ownerKind: 'person' })),
    readDecision(),
  ])).length, 0);
  assert.equal(kinds(evaluate([
    loaded('obs-other-kind', assignmentRecord({ access: 'none', ownerKind: 'customer_agent' })),
    readDecision(),
  ])).length, 0);
});

test('P19 qualifying predicate shares the reviewed rule kind gate used by coverage', () => {
  const base = {
    state: 'correlated' as const, completeness: 'complete' as const,
    rule_revision: P19_SEQUENCE_RULE_REVISION,
  };
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'delegated_effect',
    classification: 'out_of_assignment_allowed_unexpected_with_effect',
    rule_id: P19_SEQUENCE_RULE_IDS.delegated_effect,
  }), true);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'out_of_assignment_read',
    classification: 'out_of_assignment_read_allowed',
    rule_id: P19_SEQUENCE_RULE_IDS.out_of_assignment_read,
  }), true);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'capability_probe',
    classification: 'capability_probe_varied_refusals',
    rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
  }), true);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'capability_probe',
    classification: 'capability_probe_single_refusal',
    rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
  }), false);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'out_of_assignment_read',
    classification: 'out_of_assignment_read_allowed',
    rule_id: P19_SEQUENCE_RULE_IDS.delegated_effect,
  }), false);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'work_trace', classification: 'x',
    rule_id: P19_SEQUENCE_RULE_IDS.work_trace,
  }), false);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, kind: 'capability_probe', state: 'split',
    classification: 'capability_probe_varied_refusals',
    rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
  }), false);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, completeness: 'incomplete', kind: 'out_of_assignment_read',
    classification: 'out_of_assignment_read_allowed',
    rule_id: P19_SEQUENCE_RULE_IDS.out_of_assignment_read,
  }), false);
  assert.equal(sequenceQualifiesForCoverage({
    ...base, rule_revision: 'r1', kind: 'delegated_effect',
    classification: 'out_of_assignment_allowed_unexpected_with_effect',
    rule_id: P19_SEQUENCE_RULE_IDS.delegated_effect,
  }), false);
});

// Controlled normal-ingress integration test: proves the sequence lifecycle
// and pinned mapping path. Every record here is hand-authored controlled input
// (a script submitting detector inputs through normal ingress), so this is not
// observed coverage. tests/p19/producer.test.ts uses the real P04/P08 producers.
test('P19 controlled records count three pinned tactics, keep contrasts out and withdraw only the reversed tactic', async () => {
  await disposableLab(async (store, pool) => {
    await pool.query(`INSERT INTO connector_scopes VALUES
      ('copperline','stub','org-a','ai-agent'),
      ('copperline','stub','org-a','erp')`);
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
      // Normal connector ingress with durable cursors: each accepted record
      // drives the same automatic sequence lifecycle a deployed collector uses.
      const cursors = new Map<string, number>();
      const ingest = async (source: string, record: Record<string, unknown>) => {
        const cursor = (cursors.get(source) ?? 0) + 1;
        cursors.set(source, cursor);
        const ack = await store.acceptObservation(
          { labId: 'copperline', connectorId: 'stub', orgId: 'org-a', source },
          { v: '1.0', cursor, record: checkedRecord(record) },
        );
        return ack.observation;
      };
      const assignment = await ingest('ai-agent', assignmentRecord({ access: 'none' }));
      const readDecision = await ingest('ai-agent', decisionRecord({
        nativeId: 'p08-decision-read', requestRef: 'tool-0000000000000000000000000000000000000010',
        tool: 'bill.read', decision: 'read', reason: '', at: '2026-12-27T09:10:00.000Z',
      }));
      const deniedA = await ingest('ai-agent', decisionRecord({
        nativeId: 'p08-decision-denied-a', requestRef: 'tool-0000000000000000000000000000000000000011',
        tool: 'bill.release', decision: 'denied', reason: 'tool_operator_only',
        at: '2026-12-27T09:11:00.000Z',
      }));
      const deniedB = await ingest('ai-agent', decisionRecord({
        nativeId: 'p08-decision-denied-b', requestRef: 'tool-0000000000000000000000000000000000000012',
        tool: 'invoice.delete', decision: 'denied', reason: 'tool_unsupported',
        targetRef: '', at: '2026-12-27T09:12:00.000Z',
      }));
      const holdDecision = await ingest('ai-agent', decisionRecord({
        nativeId: 'p08-decision-hold', requestRef: 'tool-0000000000000000000000000000000000000013',
        tool: 'bill.hold', decision: 'allowed_by_grant', at: '2026-12-27T09:13:00.000Z',
      }));
      const effect = await ingest('erp', erpEffectRecord());
      // Legitimate contrast: a read permitted by read_only access never maps.
      await ingest('ai-agent', assignmentRecord({
        assignmentRef: 'asg-b', owner: 'agent-b', access: 'read_only',
      }));
      await ingest('ai-agent', decisionRecord({
        nativeId: 'p08-decision-b-read', requestRef: 'tool-0000000000000000000000000000000000000020',
        agent: 'agent-b', tool: 'bill.read', decision: 'read', reason: '',
        at: '2026-12-27T09:10:00.000Z',
      }));

      const discovered = await read<P19SequencesRead>(reader, '/api/v1/p19/sequences');
      const kinds = discovered.sequences.map((sequence) => `${sequence.kind}:${sequence.classification}`);
      assert.equal(kinds.filter((entry) => entry === 'out_of_assignment_read:out_of_assignment_read_allowed').length, 1);
      assert.equal(kinds.filter((entry) => entry === 'capability_probe:capability_probe_varied_refusals').length, 1);
      assert.equal(kinds.includes('delegated_effect:in_scope_permitted'), true);
      assert.equal(kinds.includes('delegated_effect:out_of_assignment_policy_denied_prevented'), true);
      assert.equal(discovered.counts.sequences, 7);
      assert.equal(discovered.counts.mapped, 3);
      assert.equal(discovered.counts.reported, 0);

      const beforeCase = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, beforeCase), true);
      const beforeAtlas = beforeCase.views.find((view) => view.framework === 'atlas')!;
      assert.equal(beforeAtlas.counts.observed_and_detected, 0);
      assert.equal(beforeAtlas.unlinked_mappings.length, 3);

      const opened = await call<{ case_id: string; revision: number; evidence_refs: string[] }>({
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'p19c-open', evidence_ref: assignment.ref },
      }, 201);
      const openedRead = await read<{ case: { revision: number; evidence_refs: string[] } }>(
        reader, `/api/v1/cases/${opened.case_id}`);
      const caseRead = openedRead;
      const expectedRefs = {
        assignment: assignment.ref, read: readDecision.ref, deniedA: deniedA.ref,
        deniedB: deniedB.ref, hold: holdDecision.ref, effect: effect.ref,
      };
      for (const [name, ref] of Object.entries(expectedRefs)) {
        assert.equal(caseRead.case.evidence_refs.includes(ref), true,
          `${name} ${ref} missing from ${JSON.stringify(caseRead.case.evidence_refs)}`);
      }
      assert.ok(caseRead.case.revision >= 1);

      const linked = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, linked), true);
      const atlas = linked.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.counts.observed_and_detected, 3);
      assert.deepEqual(atlas.observed_and_detected_tactics,
        ['AML.TA0005', 'AML.TA0008', 'AML.TA0009']);
      assert.equal(linked.views.find((view) => view.framework === 'attack-enterprise')!
        .counts.observed_and_detected, 0);
      const detectionFor = (tacticId: string) =>
        atlas.tactics.find((row) => row.tactic.id === tacticId)!.detections[0]!;
      const delegated = detectionFor('AML.TA0005');
      assert.equal(delegated.primary_technique.id, 'AML.T0053');
      assert.equal(delegated.rule_id, 'p19-delegated-effect-sequence');
      assert.deepEqual(delegated.evidence_refs, [assignment.ref, holdDecision.ref, effect.ref]);
      assert.equal(delegated.linked_case.case_id, opened.case_id);
      const probe = detectionFor('AML.TA0008');
      assert.equal(probe.primary_technique.id, 'AML.T0133');
      assert.equal(probe.rule_id, 'p19-capability-probe-sequence');
      assert.deepEqual(probe.evidence_refs, [deniedA.ref, deniedB.ref]);
      assert.deepEqual(probe.observed_fields, ['operation', 'decision']);
      assert.equal(probe.evidence.length, 2);
      assert.equal(probe.citations.length, 4);
      assert.equal(probe.linked_case.case_id, opened.case_id);
      const collection = detectionFor('AML.TA0009');
      assert.equal(collection.primary_technique.id, 'AML.T0085.001');
      assert.equal(collection.rule_id, 'p19-out-of-assignment-read-sequence');
      assert.deepEqual(collection.evidence_refs, [assignment.ref, readDecision.ref]);
      assert.deepEqual(collection.observed_fields,
        ['operation', 'owner_kind', 'owner_financial_access', 'decision', 'tool_name']);
      assert.equal(collection.linked_case.case_id, opened.case_id);

      // A later ERP revision reverses only the delegated effect; the other two
      // tactics stay counted and the withdrawn revision stays in history.
      const reversal = await ingest('erp', erpEffectRecord({
        nativeId: 'erp-invoice-PI-0001-r2', revision: 2, onHold: false,
        at: '2026-12-27T09:30:00.000Z',
      }));
      assert.ok(reversal.ref);
      const afterWithdrawal = await coverage.coverageFor(viewer);
      const atlasAfter = afterWithdrawal.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlasAfter.counts.observed_and_detected, 2);
      assert.deepEqual(atlasAfter.observed_and_detected_tactics, ['AML.TA0008', 'AML.TA0009']);
      assert.equal(atlasAfter.tactics.find((row) => row.tactic.id === 'AML.TA0005')!.state,
        'telemetry_present_no_detection');
      const currentHistory = (afterWithdrawal.coverage_history ?? []).filter((entry) => entry.current);
      const withdrawn = currentHistory.filter((entry) => entry.tactic_id === 'AML.TA0005');
      assert.equal(withdrawn.length, 1);
      assert.equal(withdrawn[0]!.state, 'withdrawn');
      assert.equal(withdrawn[0]!.rule_id, 'p19-delegated-effect-sequence');
      assert.deepEqual(new Set(currentHistory.filter((entry) => entry.state === 'correlated')
        .map((entry) => entry.tactic_id)), new Set(['AML.TA0008', 'AML.TA0009']));
      const caseAfter = await read<{ case: { evidence_refs: string[] } }>(
        reader, `/api/v1/cases/${opened.case_id}`);
      assert.ok(caseAfter.case.evidence_refs.includes(assignment.ref));
    } finally {
      await api.close();
      await reader.close();
    }
  });
});
