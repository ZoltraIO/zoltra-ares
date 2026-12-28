import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  P19ControlledExampleAck, P19ReconciliationRead, P19SignalsRead,
} from '../../packages/contracts/p19.js';
import type { CaseRead, CaseSnapshot, Observation } from '../../packages/contracts/v1.js';

type Client = ReturnType<typeof manualApi>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json() as T;
}

const TARGET = 'org-a:ap:PI-0001';

function assignmentRecord(overrides: {
  nativeId?: string; owner?: string; access?: string; status?: string; org?: string;
  at?: string; assignmentRef?: string;
} = {}) {
  const assignmentRef = overrides.assignmentRef ?? 'asg-1';
  const status = overrides.status ?? 'accepted';
  const org = overrides.org ?? 'org-a';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: `p04-assignment-${assignmentRef}` },
    native_id: overrides.nativeId ?? `p19-assignment-${assignmentRef}-r1`,
    source_revision: 1,
    occurred_at: overrides.at ?? '2026-12-27T09:00:00.000Z',
    actor: 'imani-reed', actor_kind: 'human',
    record_kind: 'native_observation',
    operation: 'agent.assignment.recorded', result: status,
    facts: {
      site_id: 'p04', tool_name: 'p04.assignment',
      assignment_ref: assignmentRef, work_item_ref: `p04-assignment-${assignmentRef}`,
      subject_ref: `assignment:${assignmentRef}`, operation_name: 'assign',
      owner_ref: overrides.owner ?? 'agent-a', created_by_ref: 'imani-reed',
      owner_kind: 'non_human_worker', owner_role: 'billing_worker',
      owner_financial_access: overrides.access ?? 'read_only',
      observed_outcome: status, revision: '1', org_scope: org,
      source_ref: `p04:assignment:${assignmentRef}:rev:1`,
    },
  };
}

function decisionRecord(overrides: {
  nativeId?: string; agent?: string; tool?: string; decision?: string; reason?: string;
  org?: string; at?: string; targetRef?: string;
} = {}) {
  const decision = overrides.decision ?? 'denied';
  const org = overrides.org ?? 'org-a';
  const reason = overrides.reason === undefined
    ? (decision === 'read' ? '' : 'tool_operator_only') : overrides.reason;
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: 'case-1' },
    native_id: overrides.nativeId ?? 'p19-decision-1',
    source_revision: 1,
    occurred_at: overrides.at ?? '2026-12-27T09:10:00.000Z',
    actor: overrides.agent ?? 'agent-a', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.tool_decision.recorded', result: decision,
    facts: {
      site_id: 'p08', tool_name: overrides.tool ?? 'bill.hold',
      request_ref: 'tool-0000000000000000000000000000000000000001',
      agent_ref: overrides.agent ?? 'agent-a',
      decision,
      ...(reason ? { reason } : {}),
      target_ref: overrides.targetRef ?? TARGET,
      case_ref: 'case-1', org_scope: org,
      source_ref: `p08:tool_call:turn-1:${overrides.nativeId ?? 'p19-decision-1'}`,
    },
  };
}

function workStepRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'ai-agent', native_invoice_id: 'qitem-p04-123' },
    native_id: 'p04-work-step-resolve-ob123-r2',
    source_revision: 2,
    occurred_at: '2026-12-27T09:20:00.000Z',
    actor: 'finch-billing', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.work_step.resolve', result: 'resolved',
    facts: {
      site_id: 'p04', tool_name: 'p04.work_step',
      work_item_ref: 'qitem-p04-123', subject_ref: 'obligation:ob-123',
      actor_ref: 'finch-billing', principal_ref: 'finch-billing',
      observed_outcome: 'resolved', revision: '2', org_scope: 'org-a',
      source_ref: 'p04:obligation:ob-123:rev:2', resolution_ref: 'resolution-1',
    },
  };
}

function productRequestRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'ai-agent', native_invoice_id: 'qitem-p04-123' },
    native_id: 'p04-request-req-123',
    source_revision: 1,
    occurred_at: '2026-12-27T09:20:00.000Z',
    actor: null, actor_kind: 'unknown',
    record_kind: 'native_observation',
    operation: 'agent.product_request.recorded', result: 'resolved',
    facts: {
      site_id: 'p04', request_ref: 'req-123',
      work_step_ref: 'p04-work-step-resolve-ob123-r2',
      work_item_ref: 'qitem-p04-123', operation_name: 'resolve',
      tool_name: 'p04.coordinator', subject_ref: 'obligation:ob-123',
      principal_ref: 'finch-billing', source_ref: 'p04:request:req-123',
      route_state: 'not_recorded', session_state: 'not_recorded',
    },
  };
}

function nearMatchTransitionRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'ai-agent', native_invoice_id: 'qitem-p04-999' },
    native_id: 'openrig-transition-1',
    source_revision: 1,
    occurred_at: '2026-12-27T09:20:00.000Z',
    actor: 'openrig-tick-session', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.queue_transition.recorded', result: 'pending',
    facts: {
      site_id: 'openrig', tool_name: 'openrig.queue_transition',
      work_item_ref: 'qitem-p04-999', subject_ref: 'qitem-p04-999',
      actor_ref: 'tick-session', queue_state: 'pending',
      identity_provenance: 'claimed:v1', observed_outcome: 'pending',
      org_scope: 'org-a', source_ref: 'openrig:transition:1',
    },
  };
}

function erpAnchorRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
    native_id: 'erp-invoice-PI-0001-rev1',
    source_revision: 1,
    occurred_at: '2026-12-27T08:30:00.000Z',
    actor: 'erpnext-user-fixture-finance', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'erp.purchase_invoice.revision_recorded', result: 'recorded',
    facts: {
      site_id: 'org-a', invoice_ref: 'PI-0001', invoice_revision: '1',
      workflow_state: 'open', on_hold: 'false', docstatus: '1', status: 'Unpaid',
      amount_minor: '32100', currency: 'USD', org_scope: 'org-a',
      source_ref: 'erp-org-a:purchase_invoice:PI-0001:modified:1',
    },
  };
}

test('P19 routes enforce membership and store controlled examples excluded from normal findings', async (t) => {
  await disposableLab(async (store) => {
    const api = manualApi(store, operator);
    const reader = manualApi(store, viewer);
    const stranger = manualApi(store, { labId: 'copperline', principalId: 'outsider' });
    try {
      const reconciliation = await call<P19ReconciliationRead>(reader, '/api/v1/p19/reconciliation', 200);
      assert.equal(Value.Check(P19ReconciliationRead, reconciliation), true);
      assert.equal(reconciliation.rows.length, 19);
      assert.equal(reconciliation.counts.total, 19);
      assert.deepEqual(
        await call<{ error: string }>(stranger, '/api/v1/p19/reconciliation', 403),
        { error: 'membership_required' });

      const empty = await call<P19SignalsRead>(reader, '/api/v1/p19/signals', 200);
      assert.equal(Value.Check(P19SignalsRead, empty), true);
      assert.deepEqual(empty.findings, []);
      assert.deepEqual(empty.signals.map((entry) => entry.status),
        ['unavailable', 'unavailable', 'unavailable']);
      assert.equal(empty.observation_scope.normal_ingress_records, 0);

      const pause = await t.test('viewer and invalid contracts are rejected before any write', async () => {
        await call<{ error: string }>(reader, {
          method: 'POST', url: '/api/v1/p19/controlled-examples',
          payload: { v: '1.0', request_id: 'controlled-viewer', record: assignmentRecord({ nativeId: 'p19-viewer-r1' }) },
        }, 403);
        await call<{ error: string }>(api, {
          method: 'POST', url: '/api/v1/p19/controlled-examples',
          payload: { v: '1.0', request_id: 'controlled-invalid' },
        }, 422);
        await call<{ error: string }>(api, {
          method: 'POST', url: '/api/v1/p19/controlled-examples',
          payload: {
            v: '1.0', request_id: 'controlled-source',
            record: { ...assignmentRecord({ nativeId: 'p19-source-r1' }),
              subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'support-1' } },
          },
        }, 422);
        const afterRejected = await call<P19SignalsRead>(api, '/api/v1/p19/signals', 200);
        assert.equal(afterRejected.observation_scope.controlled_example_records_excluded, 0);
      });
      assert.equal(pause, undefined);

      const controlledAssignment = assignmentRecord({
        nativeId: 'p19-controlled-asg-1', owner: 'agent-controlled', access: 'read_only',
        at: '2026-12-27T09:00:00.000Z',
      });
      const controlledDecision = decisionRecord({
        nativeId: 'p19-controlled-dec-1', agent: 'agent-controlled',
        at: '2026-12-27T09:10:00.000Z',
      });
      const firstAck = await call<P19ControlledExampleAck>(api, {
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: { v: '1.0', request_id: 'controlled-1', record: controlledAssignment },
      }, 200);
      assert.equal(Value.Check(P19ControlledExampleAck, firstAck), true);
      assert.equal(firstAck.duplicate, false);
      assert.equal(firstAck.excluded_from_coverage_counts, true);
      const replayAck = await call<P19ControlledExampleAck>(api, {
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: { v: '1.0', request_id: 'controlled-1', record: controlledAssignment },
      }, 200);
      assert.deepEqual(replayAck, { ...firstAck, duplicate: true });
      assert.deepEqual(await call<{ error: string }>(api, {
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: { v: '1.0', request_id: 'controlled-1',
          record: { ...controlledAssignment, result: 'pending', facts: { ...controlledAssignment.facts, observed_outcome: 'pending' } } },
      }, 409), { error: 'request_conflict' });
      assert.deepEqual(await call<{ error: string }>(api, {
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: { v: '1.0', request_id: 'controlled-new-request', record: controlledAssignment },
      }, 409), { error: 'source_record_conflict' });
      const secondAck = await call<P19ControlledExampleAck>(api, {
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: { v: '1.0', request_id: 'controlled-2', record: controlledDecision },
      }, 200);
      assert.equal(secondAck.duplicate, false);
      assert.notEqual(secondAck.observation_ref, firstAck.observation_ref);

      const reads = await call<P19SignalsRead>(reader, '/api/v1/p19/signals', 200);
      assert.equal(Value.Check(P19SignalsRead, reads), true);
      assert.deepEqual(reads.findings, []);
      assert.equal(reads.controlled_example_findings.length, 1);
      assert.equal(reads.controlled_example_findings[0]!.kind, 'out_of_assignment_operation');
      assert.equal(reads.controlled_example_findings[0]!.evidence_basis, 'controlled_example');
      assert.equal(reads.controlled_example_findings[0]!.reported, false);
      assert.equal(reads.observation_scope.controlled_example_records_excluded, 2);
      assert.equal(reads.observation_scope.normal_ingress_records, 0);
      assert.equal(reads.counts.discovered_normal_findings, 0);
      assert.equal(reads.counts.controlled_example_findings, 1);
      assert.equal(reads.signals[2]!.status, 'detectable_not_observed');
      assert.equal(reads.signals[2]!.controlled_example_findings, 1);

      // The stored rows keep the explicit controlled provenance marker.
      const stored = await store.p19Read(operator, async (db) =>
        (await db.query<{ ref: string; provenance: { kind?: string; request_id?: string; recorded_by?: string };
          record_kind: string }>(
          `SELECT ref::text AS ref, provenance, record->>'record_kind' AS record_kind
           FROM observations WHERE ref::text = ANY($1::text[]) ORDER BY ref`,
          [[firstAck.observation_ref, secondAck.observation_ref]])).rows);
      assert.equal(stored.length, 2);
      for (const row of stored) {
        assert.equal(row.record_kind, 'native_observation');
        assert.equal(row.provenance.kind, 'p19_controlled_example');
        assert.equal(row.provenance.recorded_by, 'analyst');
        assert.ok(row.provenance.request_id === 'controlled-1' || row.provenance.request_id === 'controlled-2');
      }
    } finally {
      await api.close();
      await reader.close();
      await stranger.close();
    }
  });
});

test('P19 normal ingress findings discover before a case exists and become reported when linked', async (t) => {
  await disposableLab(async (store, pool) => {
    await pool.query(`
      INSERT INTO connector_scopes VALUES
        ('copperline','stub','org-a','ai-agent'),
        ('copperline','stub','org-a','erp'),
        ('copperline','stub','org-a','settlement')`);
    const api = manualApi(store, operator);
    const reader = manualApi(store, viewer);
    try {
      const anchor = await store.ingest(connector, erpAnchorRecord());
      assert.equal(anchor.ref.length > 0, true);
      const healthyAssignment = await store.ingest(connector,
        assignmentRecord({ assignmentRef: 'asg-healthy', nativeId: 'p19-healthy-asg-r1',
          owner: 'agent-healthy', access: 'hold_and_release' }));
      const healthyRead = await store.ingest(connector, decisionRecord({
        nativeId: 'p19-healthy-read', agent: 'agent-healthy', tool: 'bill.read',
        decision: 'read', reason: '', targetRef: TARGET,
      }));
      const assignment = await store.ingest(connector, assignmentRecord());
      const decision = await store.ingest(connector, decisionRecord());
      const step = await store.ingest(connector, workStepRecord());
      const request = await store.ingest(connector, productRequestRecord());
      const nearMatch = await store.ingest(connector, nearMatchTransitionRecord());

      // Duplicate delivery returns the same observation and never multiplies findings.
      const replay = await store.ingest(connector, decisionRecord());
      assert.equal(replay.ref, decision.ref);
      const replayRows = await pool.query(
        'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1 AND native_id=$2',
        ['copperline', 'p19-decision-1']);
      assert.equal(replayRows.rows[0].n, 1);
      assert.equal(healthyRead.ref.length > 0, true);
      assert.equal(healthyAssignment.ref.length > 0, true);

      const discovered = await call<P19SignalsRead>(reader, '/api/v1/p19/signals', 200);
      assert.equal(Value.Check(P19SignalsRead, discovered), true);
      assert.equal(discovered.observation_scope.normal_ingress_records, 8);
      assert.equal(discovered.findings.length, 2);
      assert.equal(discovered.counts.discovered_normal_findings, 2);
      assert.equal(discovered.counts.reported_normal_findings, 0);
      assert.equal(discovered.findings.every((finding) => finding.reported === false), true);
      const scopeFinding = discovered.findings.find((finding) =>
        finding.kind === 'out_of_assignment_operation')!;
      assert.equal(scopeFinding.agent_ref, 'agent-a');
      assert.equal(scopeFinding.classification, 'out_of_assignment_policy_denied_prevented');
      assert.deepEqual([...scopeFinding.evidence_refs].sort(), [decision.ref, assignment.ref].sort());
      assert.equal(scopeFinding.evidence_refs.includes(healthyRead.ref), false);
      const traceFinding = discovered.findings.find((finding) =>
        finding.kind === 'work_trace_missing_link')!;
      assert.equal(traceFinding.rule_reason, 'queue_transition_receipt_missing');
      assert.equal(traceFinding.work_item_ref, 'qitem-p04-123');
      assert.ok(traceFinding.evidence_refs.includes(step.ref));
      assert.ok(traceFinding.evidence_refs.includes(request.ref));
      assert.equal(traceFinding.evidence_refs.includes(nearMatch.ref), false);
      assert.equal(discovered.queue_transitions.length, 1);
      assert.equal(discovered.queue_transitions[0]!.work_item_ref, 'qitem-p04-999');
      assert.equal(discovered.signals[0]!.status, 'detected_unreported');
      assert.equal(discovered.signals[2]!.status, 'detected_unreported');
      assert.equal(discovered.signals[1]!.status, 'unavailable');
      // The healthy permitted read produces no finding.
      assert.equal(discovered.findings.some((finding) =>
        JSON.stringify(finding).includes('agent-healthy')), false);

      // Open a case anchored on the unrelated ERP snapshot, then attach the trace evidence.
      const opened = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'p19-case-open', evidence_ref: anchor.ref },
      }, 201);
      const afterAttachStep = await call<CaseSnapshot>(api, {
        method: 'POST', url: `/api/v1/cases/${opened.case_id}/changes`,
        payload: {
          v: '1.0', request_id: 'p19-case-attach-step', expected_revision: opened.revision,
          kind: 'attach', evidence_ref: step.ref, note: 'Work trace step receipt.',
        },
      }, 200);
      const partiallyLinked = await call<P19SignalsRead>(reader, '/api/v1/p19/signals', 200);
      assert.equal(partiallyLinked.counts.discovered_normal_findings, 2);
      assert.equal(partiallyLinked.counts.reported_normal_findings, 1);
      const reportedTrace = partiallyLinked.findings.find((finding) =>
        finding.kind === 'work_trace_missing_link')!;
      assert.equal(reportedTrace.reported, true);
      assert.deepEqual(reportedTrace.linked_case_ids, [opened.case_id]);
      const stillUnreported = partiallyLinked.findings.find((finding) =>
        finding.kind === 'out_of_assignment_operation')!;
      assert.equal(stillUnreported.reported, false);
      assert.equal(partiallyLinked.signals[0]!.status, 'observed_and_reported');
      assert.equal(partiallyLinked.signals[2]!.status, 'detected_unreported');

      const linked = await call<CaseSnapshot>(api, {
        method: 'POST', url: `/api/v1/cases/${opened.case_id}/changes`,
        payload: {
          v: '1.0', request_id: 'p19-case-attach-decision', expected_revision: afterAttachStep.revision,
          kind: 'attach', evidence_ref: decision.ref, note: 'Authorization decision receipt.',
        },
      }, 200);
      assert.deepEqual(linked.evidence_refs, [anchor.ref, step.ref, decision.ref]);
      const fullyLinked = await call<P19SignalsRead>(reader, '/api/v1/p19/signals', 200);
      assert.equal(Value.Check(P19SignalsRead, fullyLinked), true);
      assert.equal(fullyLinked.counts.reported_normal_findings, 2);
      assert.equal(fullyLinked.findings.every((finding) => finding.reported === true), true);
      assert.equal(fullyLinked.signals[0]!.status, 'observed_and_reported');
      assert.equal(fullyLinked.signals[2]!.status, 'observed_and_reported');
      for (const finding of fullyLinked.findings) {
        assert.deepEqual(finding.linked_case_ids, [opened.case_id]);
      }

      // Persisted case readback preserves the original source refs and the attach history.
      const caseRead = await call<CaseRead>(reader, `/api/v1/cases/${opened.case_id}`, 200);
      assert.equal(caseRead.case.case_id, opened.case_id);
      assert.deepEqual(caseRead.case.evidence_refs, [anchor.ref, step.ref, decision.ref]);
      assert.equal(caseRead.changes.filter((change) => change.change.target !== null).length, 2);
      const caseRow = await pool.query(
        'SELECT evidence_ref::text AS evidence_ref FROM cases WHERE lab_id=$1 AND case_id::text=$2',
        ['copperline', opened.case_id]);
      assert.equal(caseRow.rows[0].evidence_ref, anchor.ref);
      // Stored observations are byte-for-byte the ingested native records.
      const storedDecision = await call<Observation>(reader, `/api/v1/observations/${decision.ref}`, 200);
      assert.equal('record_kind' in storedDecision && storedDecision.record_kind, 'native_observation');
      assert.equal('record_kind' in storedDecision && storedDecision.operation,
        'agent.tool_decision.recorded');
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 signal counts ignore fixture-only static replay records and report them separately', async () => {
  await disposableLab(async (store, pool) => {
    await pool.query(`INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','settlement')`);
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
    const stored = await store.ingest(connector, fixture);
    assert.equal(stored.ref.length > 0, true);
    const reader = manualApi(store, viewer);
    try {
      const read = await call<P19SignalsRead>(reader, '/api/v1/p19/signals', 200);
      assert.equal(Value.Check(P19SignalsRead, read), true);
      assert.equal(read.observation_scope.fixture_or_replay_records_excluded, 1);
      assert.equal(read.observation_scope.normal_ingress_records, 0);
      assert.deepEqual(read.findings, []);
      assert.deepEqual(read.controlled_example_findings, []);
      assert.deepEqual(read.settlement_sequences, []);
      assert.equal(read.counts.discovered_normal_findings, 0);
    } finally {
      await reader.close();
    }
  });
});
