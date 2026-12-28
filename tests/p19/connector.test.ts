import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import pg from 'pg';
import { Value } from '@sinclair/typebox/value';
import { disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { isNativeObservation, NativeObservationRecord } from '../../packages/contracts/v1.js';
import { P19SequenceView } from '../../packages/contracts/p19.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import { migrate, Store } from '../../packages/core/store.js';
import { collectNativeSource } from '../../apps/connector/native-sources.js';
import {
  mapP04Steps, mapSettlement, participantKinds, obligationOwners,
} from '../../apps/connector/native-sensors.js';
import {
  mapP04Assignments, mapP08ActionRecords, mapP08ToolDecisions, participantProfiles,
} from '../../apps/connector/p19-sensors.js';
import { evaluateP19Signals } from '../../packages/p19/signals.js';
import { P19Service } from '../../packages/p19/service.js';
import type { P19LoadedObservation } from '../../packages/p19/signals.js';
import { evaluateP19Sequences } from '../../packages/p19/sequences.js';
import { sequenceQualifiesForCoverage } from '../../packages/p19/qualification.js';

const TARGET = 'org-a:ap:PI-0001';

function assertValidRecords(records: readonly unknown[]): void {
  for (const item of records) {
    assert.equal(Value.Check(NativeObservationRecord, item), true, JSON.stringify(item));
  }
}

function evaluateMapped(records: readonly unknown[]) {
  assertValidRecords(records);
  return evaluateP19Sequences({
    labId: 'copperline',
    normal: records.map((record, index) => ({
      ref: `obs-mapped-${index + 1}`,
      record: record as P19LoadedObservation['record'],
      received_at: '2026-12-27T11:00:00.000Z',
    })),
    cases: [],
  });
}

test('P19 P04 assignment mapper derives delegated scope from the snapshot and participant profile', () => {
  const participants = [
    { participant_id: 'imani-reed', record: { kind: 'person', role: 'finance_lead', financial_access: 'hold_and_release' } },
    { participant_id: 'finch-billing', record: { kind: 'non_human_worker', role: 'billing_worker', financial_access: 'read_only' } },
  ];
  const kinds = participantKinds(participants);
  const profiles = participantProfiles(participants);
  assert.deepEqual(profiles.get('finch-billing'), {
    kind: 'non_human_worker', role: 'billing_worker', financial_access: 'read_only',
  });
  const assignmentId = '11111111-1111-4111-8111-111111111111';
  const snapshot = {
    v: '1.0', assignment_id: assignmentId, lab_id: 'lab-p04-copperline', kind: 'customer_request',
    status: 'accepted', owner_participant_id: 'finch-billing',
    created_by_participant_id: 'imani-reed', org_id: 'org-a',
    ticket: { zammad_instance_id: 'copperline-support', organization_id: 501, ticket_id: 7, article_id: 3 },
    question: 'Private task prose never copied.',
    evidence_refs: ['obs-secret'], deadline: null, verified_result_ref: null, revision: 2,
    created_at: '2026-12-27T09:00:00.000Z', updated_at: '2026-12-27T09:05:00.000Z',
  };
  const steps = [
    {
      subject_kind: 'assignment', subject_id: assignmentId, revision: 1, operation: 'assign',
      actor_participant_id: 'imani-reed', request_id: 'req-assign-1',
      recorded_at: '2026-12-27 09:00:00.000+00', record: JSON.stringify({ ...snapshot, status: 'pending', revision: 1 }),
    },
    {
      subject_kind: 'assignment', subject_id: assignmentId, revision: 2, operation: 'accept',
      actor_participant_id: null, request_id: null,
      recorded_at: '2026-12-27 09:05:00.000+00', record: JSON.stringify(snapshot),
    },
    {
      subject_kind: 'assignment', subject_id: '22222222-2222-4222-8222-222222222222', revision: 1,
      operation: 'assign', actor_participant_id: 'imani-reed', request_id: null,
      recorded_at: '2026-12-27 09:01:00.000+00',
      record: JSON.stringify({ ...snapshot, assignment_id: '22222222-2222-4222-8222-222222222222', org_id: 'org-b' }),
    },
  ];
  const records = mapP04Assignments('org-a', steps, kinds, profiles);
  assertValidRecords(records);
  assert.equal(records.length, 2);
  assert.equal(records.some((entry) => entry.subject.org_id !== 'org-a'), false);
  const workItemRef = `p04-assignment-${assignmentId}`;
  const assign = records[0]!;
  assert.equal(assign.operation, 'agent.assignment.recorded');
  assert.equal(assign.result, 'pending');
  assert.equal(assign.actor, 'imani-reed');
  assert.equal(assign.actor_kind, 'human');
  assert.equal(assign.source_revision, 1);
  assert.equal(assign.occurred_at, '2026-12-27T09:00:00.000Z');
  assert.equal(assign.native_id, `p04-assignment-${assignmentId}-r1`);
  assert.equal(assign.subject.native_invoice_id, workItemRef);
  assert.equal(assign.facts.site_id, 'p04');
  assert.equal(assign.facts.tool_name, 'p04.assignment');
  assert.equal(assign.facts.assignment_ref, assignmentId);
  assert.equal(assign.facts.work_item_ref, workItemRef);
  assert.equal(assign.facts.owner_ref, 'finch-billing');
  assert.equal(assign.facts.created_by_ref, 'imani-reed');
  assert.equal(assign.facts.owner_kind, 'non_human_worker');
  assert.equal(assign.facts.owner_role, 'billing_worker');
  assert.equal(assign.facts.owner_financial_access, 'read_only');
  assert.equal(assign.facts.observed_outcome, 'pending');
  assert.equal(assign.facts.revision, '1');
  assert.equal(assign.facts.org_scope, 'org-a');
  assert.equal(assign.facts.source_ref, `p04:assignment:${assignmentId}:rev:1`);
  assert.equal(assign.facts.ticket_ref, 'zammad:copperline-support:org:501:ticket:7:article:3');
  assert.equal(assign.facts.evidence_ref_count, '1');
  assert.equal(assign.facts.verified_outcome, 'unverified');
  assert.equal(assign.facts.question, undefined);
  const accept = records[1]!;
  assert.equal(accept.actor, null);
  assert.equal(accept.actor_kind, 'unknown');
  assert.equal(accept.facts.actor_ref, 'unknown');
  assert.equal(accept.facts.observed_outcome, 'accepted');
  assert.equal(accept.facts.owner_financial_access, 'read_only');
  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes('Private task prose'), false);
  assert.equal(serialized.includes('obs-secret'), false);
  assert.equal(serialized.includes('"ticket_id"'), false);
  // The work-item ref matches the P04 work-step mapper for the same assignment snapshot.
  const workSteps = mapP04Steps('org-a', steps, kinds, new Map());
  assert.equal(workSteps[0]!.facts.work_item_ref, assign.facts.work_item_ref);
  assert.equal(workSteps[0]!.native_id, 'p04-work-step-assign-11111111-1111-4111-8111-111111111111-r1');
});

test('P19 P04 work-step mapper carries verified outcome references without prose or raw evidence', () => {
  const commitmentId = '44444444-4444-4444-8444-444444444444';
  const reviewId = '55555555-5555-4555-8555-555555555555';
  const steps = [{
    subject_kind: 'commitment', subject_id: commitmentId, revision: 3, operation: 'verify',
    actor_participant_id: 'imani-reed', request_id: null,
    recorded_at: '2026-12-27 09:06:00.000+00',
    record: JSON.stringify({
      v: '1.0', commitment_id: commitmentId, org_id: 'org-a', status: 'fulfilled',
      owner_participant_id: 'finch-billing', review_id: reviewId,
      evidence_refs: ['obs-secret', 'review:private'], baseline_result_ref: 'baseline:org-a:1',
      verified_result_ref: 'verification:org-a:42', verified_at: '2026-12-27T09:06:00.000000Z',
      obligation: { kind: 'invoice_hold', held_invoice: 'Private held prose', keep_invoice: 'Private keep prose' },
      blocker: null, unblock_owner_participant_id: null, revision: 3,
      deadline: '2026-12-27T12:00:00.000000Z',
      created_at: '2026-12-27T09:00:00.000000Z', updated_at: '2026-12-27T09:06:00.000000Z',
    }),
  }];
  const records = mapP04Steps('org-a', steps, new Map(), new Map());
  assertValidRecords(records);
  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(record.operation, 'agent.work_step.verify');
  assert.equal(record.facts.review_ref, reviewId);
  assert.equal(record.facts.ticket_ref, undefined);
  assert.equal(record.facts.evidence_ref_count, '2');
  assert.equal(record.facts.baseline_result_ref, 'baseline:org-a:1');
  assert.equal(record.facts.verified_outcome, 'verified');
  assert.equal(record.facts.verified_result_ref, 'verification:org-a:42');
  assert.equal(record.facts.verified_at, '2026-12-27T09:06:00.000Z');
  assert.ok(Object.keys(record.facts).length <= 20);
  const serialized = JSON.stringify(records);
  for (const secret of ['obs-secret', 'review:private', 'Private held prose', 'Private keep prose']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test('P19 P08 committed action mapper keeps structured authorization, readback and recheck facts without prose', () => {
  const afterObservation = {
    site_id: 'org-a', name: 'PI-001', modified_local: '2026-12-27 09:21:00',
    time_zone: 'America/New_York', modified_at: '2026-12-27T14:21:00.000000Z',
    modified_by: 'fixture-finance', owner: 'fixture-finance', docstatus: 1, status: 'Unpaid',
    workflow_state: 'Approved Hold', on_hold: true, release_date: null, hold_comment: 'Private hold note',
    supplier: 'Private Supplier LLC', bill_no: 'Private bill number', grand_total: 1200,
    outstanding_amount: 1200, currency: 'USD', outstanding_currency: 'USD',
    is_return: false, is_paid: false, observed_at: '2026-12-27T14:21:01.000000Z',
  };
  const view = {
    v: '1.0', lab_id: 'copperline', action_id: 'act-hold-1', case_id: 'case-1', revision: 3,
    status: 'executed', reason: null,
    request: {
      case_id: 'case-1', expected_case_revision: 0, capability: 'bill.hold', target_ref: TARGET,
      target_names: ['PI-001'],
      target_revisions: [{ invoice_name: 'PI-001', expected_revision: '2026-12-27T09:00:00.000Z' }],
      hold_action_id: null, peer_ref: 'org-a:ap:PI-0002',
      expected_target_revision: '2026-12-27T09:00:00.000Z',
      purpose: 'Private purpose text', expected_effect: 'Private effect text',
      impact: 'Private impact text', undo: 'Private undo text', no_reply: 'Private note',
      recheck_at: '2026-12-28T09:00:00.000Z', evidence_refs: ['obs-secret'],
    },
    requested: { at: '2026-12-27T09:20:00.000Z', by: 'finch-billing', kind: 'agent' },
    authorization: {
      kind: 'standing_grant', grant_id: 'grant-p19-hold-org-a', grant_revision: 1,
      action: 'bill.hold', checked_at: '2026-12-27T09:20:01.000Z',
    },
    targets: [{
      target_ref: TARGET, invoice_name: 'PI-001', expected_revision: '2026-12-27T09:00:00.000Z',
      outcome: 'held', workflow_action: 'Approve Hold', approval_ref: null,
      approval_invoice_revision: null, before: null, after: afterObservation,
      completed_at: '2026-12-27T09:21:02.000Z', detail: null,
    }],
    protection: null, release: null, impact: null, refused: null, interruption: null, recovery: null,
    decision: { state: 'not_required', request_id: null, principal_id: null, reason: null, recorded_at: null },
    recheck: {
      next_at: '2026-12-28T09:00:00.000Z', last_result: 'held',
      gap: 'Native readback confirmed the hold and the unaffected peer.',
      last_checked_at: '2026-12-27T09:21:02.000Z',
      last_confirmed_at: '2026-12-27T09:21:02.000Z',
      unknown_since: null, unknown_until: null, conflict: null,
    },
    created_at: '2026-12-27T09:20:00.000Z', updated_at: '2026-12-27T09:25:00.000Z',
  };
  const memberView = {
    ...view, action_id: 'act-member-1',
    requested: { at: '2026-12-27T09:20:00.000Z', by: 'imani-reed', kind: 'member' },
  };
  const records = mapP08ActionRecords('org-a', [
    { org_id: 'org-a', view },
    { org_id: 'org-b', view: { ...view, action_id: 'act-other' } },
    { org_id: 'org-a', view: memberView },
    { org_id: 'org-a', view: { v: '1.0' } },
  ]);
  assertValidRecords(records);
  assert.equal(records.length, 1);
  const action = records[0]!;
  assert.equal(action.operation, 'agent.action.recorded');
  assert.equal(action.result, 'executed');
  assert.equal(action.actor, 'finch-billing');
  assert.equal(action.actor_kind, 'service');
  assert.equal(action.source_revision, 3);
  assert.equal(action.occurred_at, '2026-12-27T09:25:00.000Z');
  assert.equal(action.facts.site_id, 'p08');
  assert.equal(action.facts.tool_name, 'bill.hold');
  assert.equal(action.facts.action_ref, 'act-hold-1');
  assert.equal(action.facts.case_ref, 'case-1');
  assert.equal(action.facts.source_store_refs, 'case_ref');
  assert.equal(action.facts.status, 'executed');
  assert.equal(action.facts.target_ref, TARGET);
  assert.equal(action.facts.target_count, '1');
  assert.equal(action.facts.target_outcome, 'held');
  assert.equal(action.facts.after_on_hold, 'true');
  assert.equal(action.facts.after_workflow_state, 'Approved Hold');
  assert.equal(action.facts.auth_kind, 'standing_grant');
  assert.equal(action.facts.grant_ref, 'grant-p19-hold-org-a');
  assert.equal(action.facts.decision_state, 'not_required');
  assert.equal(action.facts.recheck_last_result, 'held');
  assert.equal(action.facts.recheck_next_at, '2026-12-28T09:00:00.000Z');
  assert.equal(action.facts.revision, '3');
  assert.equal(action.facts.org_scope, 'org-a');
  assert.equal(action.facts.source_ref, 'p08:action:act-hold-1:rev:3');
  assert.ok(Object.keys(action.facts).length <= 20);
  // At the 20-fact bound, only the trailing lowest-priority target_count key
  // is dropped; reason, release confirmation and provenance survive.
  const capView = {
    ...view, action_id: 'act-cap-1', status: 'declined', reason: 'operator_declined',
    release: {
      checked_at: '2026-12-27T09:21:03.000Z', target_ref: TARGET, invoice_name: 'PI-001',
      hold_action_id: 'act-hold-1', released: false, on_hold: true,
      workflow_state: 'Approved Hold', outstanding_unchanged: true, attributed_to_actor: true,
      readback: afterObservation, peer_ref: 'org-a:ap:PI-0002', peer_readback: null,
      peer_untouched: true, confirmed: true,
    },
  };
  const capped = mapP08ActionRecords('org-a', [{ org_id: 'org-a', view: capView }]);
  assertValidRecords(capped);
  assert.equal(capped.length, 1);
  assert.equal(Object.keys(capped[0]!.facts).length, 20);
  assert.equal(capped[0]!.facts.target_count, undefined);
  assert.equal(capped[0]!.facts.reason, 'operator_declined');
  assert.equal(capped[0]!.facts.release_confirmed, 'true');
  assert.equal(capped[0]!.facts.source_store_refs, 'case_ref');
  const serialized = JSON.stringify(records);
  for (const secret of ['Private purpose text', 'Private effect text', 'Private impact text',
    'Private undo text', 'Private note', 'obs-secret', 'Private hold note',
    'Private Supplier LLC', 'Private bill number']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

function actionRecordView(revision: number, status: string, updatedAt: string) {
  return {
    v: '1.0', lab_id: 'copperline', action_id: 'act-rev-1', case_id: 'case-rev-1',
    revision, status, reason: null,
    request: {
      case_id: 'case-rev-1', expected_case_revision: 0, capability: 'bill.hold',
      target_ref: TARGET, target_names: ['PI-001'],
      target_revisions: [{ invoice_name: 'PI-001', expected_revision: '2026-12-27T09:00:00.000Z' }],
      hold_action_id: null, peer_ref: 'org-a:ap:PI-0002',
      expected_target_revision: '2026-12-27T09:00:00.000Z',
      purpose: 'Private purpose text', expected_effect: 'Private effect text',
      impact: 'Private impact text', undo: 'Private undo text', no_reply: 'Private note',
      recheck_at: '2026-12-28T09:00:00.000Z', evidence_refs: ['obs-secret'],
    },
    requested: { at: '2026-12-27T09:20:00.000Z', by: 'finch-billing', kind: 'agent' },
    authorization: null, targets: [],
    protection: null, release: null, impact: null, refused: null, interruption: null, recovery: null,
    decision: {
      state: 'awaiting_operator', request_id: 'req-1', principal_id: null,
      reason: null, recorded_at: null,
    },
    recheck: {
      next_at: '2026-12-28T09:00:00.000Z', last_result: 'unknown', gap: 'Awaiting operator decision.',
      last_checked_at: null, last_confirmed_at: null, unknown_since: null, unknown_until: null,
      conflict: null,
    },
    created_at: '2026-12-27T09:20:00.000Z', updated_at: updatedAt,
  };
}

// Gap 4: p08_actions keeps one mutable row per action (saveLocked updates the
// view and revision in place). Immutable P08 receipts cover the original
// request, operator decision, grant/pause changes, rechecks and recoveries,
// not intermediate action-view snapshots. Once collection runs, each observed
// action revision has its own native identity and persists as a separate hosted
// observation; prior observed revisions remain as evidence, and a later read of
// an unchanged revision maps to the same native identity rather than inventing
// a new observation. History from before the first collection cannot be
// reconstructed and stays unavailable (acknowledged via collector notice).
test('P19 successive observed P08 action revisions become distinct persisted observations', async () => {
  await disposableLab(async (store, pool) => {
    await pool.query(`INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','ai-agent')`);
    const revisionOne = mapP08ActionRecords('org-a', [{
      org_id: 'org-a',
      view: actionRecordView(1, 'awaiting_decision', '2026-12-27T09:21:00.000Z'),
    }]);
    const revisionThree = mapP08ActionRecords('org-a', [{
      org_id: 'org-a',
      view: actionRecordView(3, 'executed', '2026-12-27T09:25:00.000Z'),
    }]);
    assertValidRecords(revisionOne);
    assertValidRecords(revisionThree);
    assert.equal(revisionOne.length, 1);
    assert.equal(revisionThree.length, 1);
    const firstRecord = revisionOne[0]!;
    const thirdRecord = revisionThree[0]!;
    assert.notEqual(firstRecord.native_id, thirdRecord.native_id);
    assert.equal(firstRecord.facts.action_ref, 'act-rev-1');
    assert.equal(firstRecord.facts.revision, '1');
    assert.equal(firstRecord.facts.source_ref, 'p08:action:act-rev-1:rev:1');
    assert.equal(firstRecord.facts.status, 'awaiting_decision');
    assert.equal(thirdRecord.facts.revision, '3');
    assert.equal(thirdRecord.facts.source_ref, 'p08:action:act-rev-1:rev:3');
    assert.equal(thirdRecord.facts.status, 'executed');
    assert.equal(thirdRecord.facts.source_store_refs, 'case_ref');

    const scope = { labId: 'copperline', connectorId: 'stub', orgId: 'org-a', source: 'ai-agent' };
    const acceptedOne = await store.acceptObservation(scope, { v: '1.0', cursor: 1, record: firstRecord });
    const acceptedThree = await store.acceptObservation(scope, { v: '1.0', cursor: 2, record: thirdRecord });
    assert.equal(acceptedOne.duplicate, false);
    assert.equal(acceptedThree.duplicate, false);
    assert.notEqual(acceptedOne.observation.ref, acceptedThree.observation.ref);
    const persistedOne = await store.observation(operator, acceptedOne.observation.ref);
    const persistedThree = await store.observation(operator, acceptedThree.observation.ref);
    assert.equal(isNativeObservation(persistedOne), true);
    assert.equal(isNativeObservation(persistedThree), true);
    if (!isNativeObservation(persistedOne) || !isNativeObservation(persistedThree)) {
      throw new Error('expected persisted native action observations');
    }
    assert.equal(persistedOne.source_revision, 1);
    assert.equal(persistedOne.facts.status, 'awaiting_decision');
    assert.equal(persistedThree.source_revision, 3);
    assert.equal(persistedThree.facts.status, 'executed');
    assert.equal(persistedOne.ref, acceptedOne.observation.ref);
    assert.equal(persistedThree.ref, acceptedThree.observation.ref);

    // Re-observing the same persisted revision keeps one native identity.
    const sameRevision = mapP08ActionRecords('org-a', [{
      org_id: 'org-a',
      view: actionRecordView(3, 'executed', '2026-12-27T09:25:00.000Z'),
    }]);
    assert.equal(sameRevision[0]!.native_id, thirdRecord.native_id);
    assert.deepEqual(sameRevision[0]!.facts, thirdRecord.facts);
    const count = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1', ['copperline']);
    assert.equal(count.rows[0]!.n, 2);
  });
});

test('P19 P08 tool decision mapper keeps the minimal decision receipt and drops prompts and arguments', () => {
  const document = {
    v: '1.0', lab_id: 'copperline', turn_id: 'turn-1', updated_at: '2026-12-27T10:00:00.000Z',
    status: 'completed', prose: 'Private model prose never copied.',
    calls: [
      {
        call_id: 'call-1', tool: 'bill.hold',
        input: {
          target_ref: TARGET, peer_ref: 'org-a:ap:PI-0002', expected_target_revision: '2026-12-27T09:00:00.000Z',
          purpose: 'Private purpose text', expected_effect: 'Private effect text',
          impact: 'Private impact text', undo: 'Private undo text', no_reply: 'Private note',
          recheck_at: '2026-12-28T09:00:00.000Z',
        },
      },
      { call_id: 'call-2', tool: 'bill.read', input: { target_ref: TARGET } },
    ],
  };
  const rows = [
    {
      turn_id: 'turn-1', call_id: 'call-1', agent_id: 'finch-billing', case_id: 'case-1',
      org_id: 'org-a', document, recorded_at: '2026-12-27T10:00:10.000Z',
      outcome: {
        call_id: 'call-1', tool: 'bill.hold', agent_id: 'finch-billing', case_id: 'case-1',
        decision: 'denied', reason: 'tool_operator_only', action_id: null, requested: null,
        read_result: null, recorded_at: '2026-12-27T10:00:05.000Z',
      },
    },
    {
      turn_id: 'turn-1', call_id: 'call-2', agent_id: 'finch-billing', case_id: 'case-1',
      org_id: 'org-a', document, recorded_at: '2026-12-27T10:00:11.000Z',
      outcome: {
        call_id: 'call-2', tool: 'bill.read', agent_id: 'finch-billing', case_id: 'case-1',
        decision: 'read', reason: null, action_id: null, requested: null,
        read_result: { kind: 'bill_read', ok: true, target_ref: TARGET, invoice: null, detail: null },
        recorded_at: '2026-12-27T10:00:06.000Z',
      },
    },
    {
      turn_id: 'turn-1', call_id: 'call-3', agent_id: 'finch-billing', case_id: 'case-1',
      org_id: 'org-b', document, recorded_at: '2026-12-27T10:00:12.000Z',
      outcome: {
        call_id: 'call-3', tool: 'bill.read', agent_id: 'finch-billing', case_id: 'case-1',
        decision: 'read', reason: null, action_id: null, requested: null, read_result: null,
        recorded_at: '2026-12-27T10:00:07.000Z',
      },
    },
    {
      turn_id: 'turn-1', call_id: 'call-4', agent_id: 'finch-billing', case_id: 'case-1',
      org_id: 'org-a', document: null, recorded_at: '2026-12-27T10:00:13.000Z',
      outcome: { call_id: 'call-4', tool: 'bill.hold', agent_id: 'finch-billing', case_id: 'case-1',
        decision: 'denied', reason: 'tool_operator_only', recorded_at: '2026-12-27T10:00:08.000Z' },
    },
  ];
  const records = mapP08ToolDecisions('org-a', rows);
  assertValidRecords(records);
  assert.equal(records.length, 2);
  const hold = records.find((entry) => entry.result === 'denied')!;
  assert.equal(hold.operation, 'agent.tool_decision.recorded');
  assert.equal(hold.actor, 'finch-billing');
  assert.equal(hold.actor_kind, 'service');
  assert.equal(hold.occurred_at, '2026-12-27T10:00:05.000Z');
  assert.equal(hold.facts.site_id, 'p08');
  assert.equal(hold.facts.tool_name, 'bill.hold');
  assert.equal(hold.facts.agent_ref, 'finch-billing');
  assert.equal(hold.facts.decision, 'denied');
  assert.equal(hold.facts.reason, 'tool_operator_only');
  assert.equal(hold.facts.target_ref, TARGET);
  assert.equal(hold.facts.case_ref, 'case-1');
  assert.equal(hold.facts.source_store_refs, 'case_ref');
  assert.equal(hold.facts.org_scope, 'org-a');
  assert.equal(hold.facts.action_ref, undefined);
  assert.equal(hold.facts.source_ref, 'p08:tool_call:turn-1:call-1');
  assert.match(hold.facts.request_ref!, /^tool-[0-9a-f]{40}$/);
  assert.notEqual(hold.native_id, records.find((entry) => entry.result === 'read')!.native_id);
  const read = records.find((entry) => entry.result === 'read')!;
  assert.equal(read.facts.target_ref, TARGET);
  assert.equal(read.facts.reason, undefined);
  assert.equal(read.facts.decision, 'read');
  assert.equal(read.facts.source_store_refs, 'case_ref');
  const serialized = JSON.stringify(records);
  for (const secret of ['Private model prose', 'Private purpose', 'Private effect', 'Private impact',
    'Private undo', 'Private note', 'expected_target_revision', 'peer_ref']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.ok(Object.keys(hold.facts).length <= 20);

  // A full tool-turn packet with a native observation fills every input fact
  // plus a full decision receipt (21 keys before the bound). Only the lowest
  // priority trailing key is dropped; the 20-fact bound and provenance survive.
  const fullPacket = {
    v: '1.0', lab_id: 'copperline', turn_id: 'turn-full', created_at: '2026-12-27T10:10:00.000Z',
    kind: 'tool', commander_id: 'finch-billing', context_id: 'case-context-full',
    authority_revision: 2,
    case: {
      case_id: 'case-1', revision: 1, owner: 'analyst', status: 'open',
      scope: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
      evidence_refs: ['obs-input-1'], outstanding_action_ids: [],
    },
    observation: {
      v: '1.0',
      subject: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
      native_id: 'erp-invoice-PI-0001-r1', source_revision: 1,
      occurred_at: '2026-12-27T09:00:00.000Z', actor: 'erp-user', actor_kind: 'service',
      record_kind: 'native_observation', operation: 'erp.purchase_invoice.revision_recorded',
      result: 'recorded', facts: { source_ref: 'erp-org-a:purchase_invoice:PI-0001:modified:1' },
      ref: 'obs-input-1', received_at: '2026-12-27T09:00:01.000Z',
    },
    tools: [{
      name: 'bill.hold', actor: 'defender_agent', offer: 'agent_action',
      scope: 'Hold one scoped supplier invoice while Finance reviews it.', risk: 'medium',
      reversible: true, data_source: 'ERPNext purchase invoice', input_fields: ['target_ref'],
      positive_result_proves: 'Native readback confirms the scoped hold and unchanged payable amount.',
    }],
    authority: null,
  };
  const full = mapP08ToolDecisions('org-a', [{
    turn_id: 'turn-full', call_id: 'call-full', agent_id: 'finch-billing', case_id: 'case-1',
    org_id: 'org-a', packet: fullPacket, recorded_at: '2026-12-27T10:10:05.000Z',
    document: {
      v: '1.0', lab_id: 'copperline', turn_id: 'turn-full', updated_at: '2026-12-27T10:10:05.000Z',
      status: 'completed', prose: 'Private full prose.', calls: [{
        call_id: 'call-full', tool: 'bill.hold', input: { target_ref: TARGET },
      }],
    },
    outcome: {
      call_id: 'call-full', tool: 'bill.hold', agent_id: 'finch-billing', case_id: 'case-1',
      decision: 'denied', reason: 'tool_out_of_scope', action_id: 'act-full-1', requested: null,
      read_result: null, recorded_at: '2026-12-27T10:10:03.000Z',
    },
  }]);
  assertValidRecords(full);
  assert.equal(full.length, 1);
  const fullFacts = full[0]!.facts;
  assert.equal(Object.keys(fullFacts).length, 20);
  assert.equal(fullFacts.case_ref, 'case-1');
  assert.equal(fullFacts.source_store_refs, 'case_ref,input_ref');
  assert.equal(fullFacts.input_ref, 'obs-input-1');
  assert.equal(fullFacts.input_native_ref, 'erp-invoice-PI-0001-r1');
  assert.equal(fullFacts.turn_authority_revision, '2');
  assert.equal(fullFacts.input_context_ref, undefined, 'only the trailing context key is trimmed at the cap');
});

test('P19 settlement mapper keeps recovered P09 posting receipts and produces no false integrity anomaly', () => {
  const paymentRef = 'bpr-7d2f4e01-1111-4222-8333-444455556666';
  const payments = [{
    business_payment_ref: paymentRef, org_id: 'org-a', case_id: 'case-1234',
    amount_minor: '32100', currency: 'USD',
    kill_bill_payment_status: 'SUCCESS', formance_settlement_status: 'SETTLED',
    erpnext_mirror_status: 'RECONCILED', workflow_status: 'settled',
    needs_reconciliation: false, created_at: '2026-12-23T00:49:23.000Z',
  }];
  const step = (seq: number, name: string, detail: Record<string, unknown>) => ({
    business_payment_ref: paymentRef, seq, step: name, detail: JSON.stringify(detail),
    recorded_at: `2026-12-23T00:49:${String(24 + seq).padStart(2, '0')}.000Z`,
  });
  const steps = [
    step(3, 'erp_sales_invoice_recovered', { name: 'ACC-SINV-2026-00011' }),
    step(7, 'payment_result', { status: 'SUCCESS' }),
    step(9, 'formance_charge_recovered', { transaction_id: 7001 }),
    step(11, 'erp_payment_entry_recovered', { name: 'ACC-PAY-2026-00011' }),
    step(14, 'formance_settlement_recovered', { transaction_id: 7002 }),
    step(16, 'erp_journal_entry_recovered', { name: 'ACC-JV-2026-00011' }),
    step(17, 'settlement_completed', { settled_at: '2026-12-23T00:49:41.000Z' }),
  ];
  const records = mapSettlement('org-a', payments, steps);
  assertValidRecords(records);
  assert.equal(records.length, 7);
  assert.deepEqual(records.map((record) => record.facts.step_ref), steps.map((entry) => entry.step));
  assert.equal(records.every((record) => record.facts.case_ref === 'case-1234'), true);
  assert.equal(records.every((record) => record.facts.source_store_refs === 'case_ref'), true);
  assert.equal(records.every((record) => Object.keys(record.facts).length <= 20), true);
  // A linked settlement with every optional receipt ref reaches the 20-fact
  // bound, so only the lowest-priority org_id (redundant with org_scope) drops.
  assert.equal(records.every((record) => record.facts.org_id === undefined), true);
  assert.equal(records.every((record) => record.facts.org_scope === 'org-a'), true);
  const unlinked = mapSettlement('org-a', [{ ...payments[0]!, case_id: null }], steps);
  assert.equal(unlinked.every((record) => record.facts.case_ref === undefined), true);
  assert.equal(unlinked.every((record) => record.facts.source_store_refs === undefined), true);
  assert.equal(unlinked.every((record) => record.facts.org_id === 'org-a'), true);
  const result = records.find((record) => record.facts.step_ref === 'payment_result')!;
  assert.equal(result.facts.invoice_ref, 'ACC-SINV-2026-00011');
  assert.equal(result.facts.payment_entry_ref, 'ACC-PAY-2026-00011');
  assert.equal(result.facts.journal_entry_ref, 'ACC-JV-2026-00011');
  assert.equal(result.facts.charge_transaction_ref, '7001');
  assert.equal(result.facts.settlement_transaction_ref, '7002');
  // Settlement linkage is operational only: even a case-linked settlement
  // sequence never maps to ATLAS and never qualifies for observed coverage.
  const settlementSequences = evaluateMapped(records)
    .filter((entry) => entry.view.kind === 'settlement');
  assert.equal(settlementSequences.length, 1);
  const settlement = settlementSequences[0]!;
  assert.equal(Value.Check(P19SequenceView, settlement.view), true);
  assert.equal(settlement.view.classification, 'settlement_consistent');
  assert.equal(settlement.view.mapping_status, 'not_applicable');
  assert.deepEqual(settlement.view.mappings, []);
  assert.equal(sequenceQualifiesForCoverage(settlement.view), false);
  assert.equal(evaluateMapped(unlinked).some(
    (entry) => entry.view.mapping_status === 'resolved'), false);
  const read = evaluateP19Signals({
    labId: 'copperline',
    normal: records.map((record, index) => ({
      ref: `obs-settlement-${index + 1}`, record, received_at: '2026-12-23T00:50:00.000Z',
    })),
    controlled: [], cases: [],
    scope: { normal_ingress_records: records.length, controlled_example_records_excluded: 0,
      fixture_or_replay_records_excluded: 0 },
  });
  assert.deepEqual(read.findings, []);
  assert.equal(read.settlement_sequences.length, 1);
  assert.equal(read.settlement_sequences[0]!.anomaly, false);
  assert.deepEqual(read.settlement_sequences[0]!.steps.map((entry) => entry.step_ref), [
    'erp_sales_invoice_recovered', 'payment_result', 'formance_charge_recovered',
    'erp_payment_entry_recovered', 'formance_settlement_recovered',
    'erp_journal_entry_recovered', 'settlement_completed',
  ]);
});

test('P19 ai-agent collector emits assignment and P08 decision receipts through the real lab store', async () => {
  const dir = mkdtempSync('/tmp/ares-p19-agent-');
  const data = join(dir, 'pg');
  const pidFile = join(data, 'postmaster.pid');
  const env = { PATH: process.env.PATH, LC_ALL: 'C' };
  const ctl = (...args: string[]) => execFileSync('pg_ctl', ['-D', data, ...args], { env, encoding: 'utf8' });
  const sqliteDir = mkdtempSync('/tmp/ares-p19-openrig-');
  const sqlitePath = join(sqliteDir, 'openrig.sqlite');
  const clean = () => {
    if (existsSync(pidFile)) ctl('-m', 'fast', '-w', 'stop');
    if (existsSync(pidFile)) throw new Error('P19 fixture PostgreSQL is still running');
    rmSync(dir, { recursive: true, force: true });
    rmSync(sqliteDir, { recursive: true, force: true });
  };
  process.once('exit', clean);
  let pool: pg.Pool | undefined;
  try {
    execFileSync('initdb', ['-D', data, '-U', 'ares_fixture', '--auth-local=trust',
      '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env });
    ctl('-l', join(dir, 'postgres.log'), '-o', `-c listen_addresses='' -k ${dir} -p 5432`, '-w', 'start');
    pool = new pg.Pool({
      host: dir, port: 5432, user: 'ares_fixture', database: 'postgres',
      password: '', ssl: false, options: '-c search_path=public -c timezone=UTC',
    });
    await migrate(pool);
    await migrateP04(pool);
    await pool.query(`
      INSERT INTO labs VALUES ('copperline');
      INSERT INTO memberships VALUES ('copperline','analyst','operator');
      INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','erp');`);
    const assignmentId = '11111111-1111-4111-8111-111111111111';
    const obligationId = '22222222-2222-4222-8222-222222222222';
    const responsibilityId = '33333333-3333-4333-8333-333333333333';
    const qitem = `qitem-p04-${obligationId}`;
    await pool.query(`
      INSERT INTO p04_participants(lab_id, participant_id, work_home_ref, record, registered_at) VALUES
        ('copperline','imani-reed','home-imani', '{"participant_id":"imani-reed","kind":"person","role":"finance_lead","financial_access":"hold_and_release"}', '2026-12-27T08:00:00Z'),
        ('copperline','finch-billing','home-finch', '{"participant_id":"finch-billing","kind":"non_human_worker","role":"billing_worker","financial_access":"read_only"}', '2026-12-27T08:00:00Z');`);
    const assignmentSnapshot = (status: string, revision: number) => JSON.stringify({
      v: '1.0', assignment_id: assignmentId, lab_id: 'copperline', kind: 'customer_request',
      status, owner_participant_id: 'finch-billing', created_by_participant_id: 'imani-reed',
      org_id: 'org-a', ticket: {
        zammad_instance_id: 'copperline-support', organization_id: 501, ticket_id: 12, article_id: 4,
      },
      question: 'Private assignment prose.',
      evidence_refs: [], deadline: null, verified_result_ref: null, revision,
      created_at: '2026-12-27T09:00:00.000Z', updated_at: '2026-12-27T09:05:00.000Z',
    });
    await pool.query(`
      INSERT INTO p04_work_steps(lab_id, subject_kind, subject_id, revision, operation,
        actor_participant_id, request_id, request_fingerprint, recorded_at, record) VALUES
        ('copperline','assignment',$1::uuid,1,'assign','imani-reed','req-assign-1','fp-1','2026-12-27T09:00:00Z',$2::jsonb),
        ('copperline','assignment',$1::uuid,2,'accept','finch-billing',NULL,NULL,'2026-12-27T09:05:00Z',$3::jsonb)`,
    [assignmentId, assignmentSnapshot('pending', 1), assignmentSnapshot('accepted', 2)]);
    await pool.query(`
      INSERT INTO p04_responsibilities(lab_id, responsibility_id, request_id, request_fingerprint,
        owner_participant_id, org_id, source_kind, source_ref, next_due_at, revision, record, created_at, updated_at)
      VALUES ('copperline',$1::uuid,'req-resp-1','fp-resp','finch-billing','org-a','invoice_cycle',
        'copperline:invoice-cycle:org-a:weekly','2026-12-27T10:00:00Z',1,
        '{"responsibility_id":"${responsibilityId}","org_id":"org-a","owner_participant_id":"finch-billing","status":"outstanding"}',
        '2026-12-27T08:30:00Z','2026-12-27T08:30:00Z')`, [responsibilityId]);
    await pool.query(`
      INSERT INTO p04_responsibility_obligations(lab_id, obligation_id, responsibility_id, occurrence_due_at,
        owner_participant_id, org_id, status, queue_item_id, revision, record, created_at, updated_at)
      VALUES ('copperline',$1::uuid,$2::uuid,'2026-12-27T10:00:00Z','finch-billing','org-a','outstanding',$3,1,
        '{"obligation_id":"${obligationId}","org_id":"org-a","owner_participant_id":"finch-billing","status":"outstanding","queue_item_id":"${qitem}"}',
        '2026-12-27T08:30:00Z','2026-12-27T08:30:00Z')`, [obligationId, responsibilityId, qitem]);
    await pool.query(`
      INSERT INTO p04_work_steps(lab_id, subject_kind, subject_id, revision, operation,
        actor_participant_id, request_id, request_fingerprint, recorded_at, record) VALUES
        ('copperline','obligation',$1::uuid,1,'resolve','finch-billing','req-resolve-1','fp-2','2026-12-27T09:20:00Z',$2::jsonb)`,
    [obligationId, JSON.stringify({
      obligation_id: obligationId, org_id: 'org-a', owner_participant_id: 'finch-billing',
      status: 'resolved', queue_item_id: qitem, resolution_ref: 'review:org-a:2026-12-27',
      source: { ref: 'copperline:invoice-cycle:org-a:weekly', kind: 'invoice_cycle' },
      title: 'Private schedule title.',
    })]);
    const openrig = new DatabaseSync(sqlitePath);
    openrig.exec(`
      CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, tags TEXT);
      CREATE TABLE queue_transitions (
        transition_id INTEGER PRIMARY KEY, qitem_id TEXT NOT NULL, ts TEXT NOT NULL, state TEXT NOT NULL,
        actor_session TEXT NOT NULL, closure_reason TEXT, closure_target TEXT,
        identity_provenance TEXT, identity_principal TEXT, writer_runtime TEXT);`);
    openrig.prepare('INSERT INTO queue_items VALUES (?, ?)').run(qitem, '["p04"]');
    openrig.prepare('INSERT INTO queue_items VALUES (?, ?)').run('qitem-near-match', '["zammad"]');
    const insertTransition = openrig.prepare(`INSERT INTO queue_transitions
      (transition_id, qitem_id, ts, state, actor_session, closure_reason, closure_target,
       identity_provenance, identity_principal, writer_runtime) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    insertTransition.run(5, qitem, '2026-12-27T09:10:00.000Z', 'pending',
      'tick-session', null, null, 'claimed:v1', null, null);
    insertTransition.run(6, 'qitem-near-match', '2026-12-27T09:10:00.000Z', 'pending',
      'tick-session', null, null, 'claimed:v1', null, null);
    openrig.close();
    const config = {
      origin: 'https://ares.zoltra.io',
      sources: {
        'ai-agent': {
          org_id: 'org-a', token: 'native-agent-token-0123456789', state_dir: join(sqliteDir, 'state'),
          openrig: { sqlite_path: sqlitePath },
          p04: { socket_dir: dir, user: 'ares_fixture', database: 'postgres', lab_id: 'copperline' },
        },
      },
    };
    const beforeP08 = await collectNativeSource('ai-agent', config);
    assertValidRecords(beforeP08.records);
    assert.deepEqual(beforeP08.acknowledged, [
      'agent_non_business_queue_items_excluded',
      'product_http_route_and_session_not_recorded_by_p04',
      'agent_assignment_receipts_from_p04_work_steps',
      'agent_tool_decisions_unavailable_p08_tables_absent',
      'agent_tool_decision_input_provenance_unavailable_p08_tables_absent',
      'agent_action_receipts_unavailable_p08_tables_absent',
    ]);
    assert.equal(beforeP08.records.some((entry) => entry.operation === 'agent.assignment.recorded'), true);
    assert.equal(beforeP08.records.some((entry) => entry.operation === 'agent.tool_decision.recorded'), false);
    for (const key of ['qitem-p04-' + obligationId, 'qitem-near-match']) {
      assert.equal(beforeP08.records.some((entry) => entry.facts.work_item_ref === key), true, key);
    }
    // Both queue-bound work items have P04 receipts and OpenRig transitions in this fixture.
    const transitions = beforeP08.records.filter((entry) => entry.operation === 'agent.queue_transition.recorded');
    assert.equal(transitions.length, 2);
    const productRequests = beforeP08.records.filter((entry) =>
      entry.operation === 'agent.product_request.recorded');
    assert.equal(productRequests.length, 2);
    assert.deepEqual(productRequests.map((entry) => entry.facts.request_ref).sort(),
      ['req-assign-1', 'req-resolve-1']);
    const productRequest = productRequests.find((entry) => entry.facts.request_ref === 'req-resolve-1')!;
    assert.equal(productRequest.facts.work_item_ref, qitem);
    const referencedStep = beforeP08.records.find((entry) =>
      entry.operation.startsWith('agent.work_step.') && entry.native_id === productRequest.facts.work_step_ref);
    assert.ok(referencedStep);
    assert.equal(referencedStep.facts.work_item_ref, qitem);
    const assignmentRecords = beforeP08.records.filter((entry) => entry.operation === 'agent.assignment.recorded');
    assert.equal(assignmentRecords.length, 2);
    assert.equal(JSON.stringify(beforeP08.records).includes('Private assignment prose'), false);
    assert.equal(JSON.stringify(beforeP08.records).includes('Private schedule title'), false);

    // Now deploy P08 in the same lab database and collect the immutable tool receipts.
    await migrateP08(pool);
    const store = new Store(pool);
    const erpObs = await store.ingest({ labId: 'copperline', connectorId: 'stub' }, {
      v: '1.0', subject: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
      native_id: 'erp-invoice-PI-0001-demo', source_revision: 1, occurred_at: '2026-12-27T09:00:00.000Z',
      actor: 'erpnext-user-fixture-finance', actor_kind: 'service',
      record_kind: 'native_observation', operation: 'erp.purchase_invoice.revision_recorded',
      result: 'recorded', facts: {
        site_id: 'org-a', invoice_ref: 'PI-0001', invoice_revision: '1', workflow_state: 'open',
        on_hold: 'false', docstatus: '1', status: 'Unpaid', amount_minor: '32100', currency: 'USD',
        org_scope: 'org-a', source_ref: 'erp-org-a:purchase_invoice:PI-0001:modified:1',
      },
    });
    const caseRow = await store.changeCase({ labId: 'copperline', principalId: 'analyst' }, {
      v: '1.0', request_id: 'p19-agent-case', evidence_ref: erpObs.ref,
    });
    const turnPacket = {
      v: '1.0', lab_id: 'copperline', turn_id: 'turn-1', created_at: '2026-12-27T09:30:00.000Z',
      kind: 'tool', commander_id: 'finch-billing', context_id: caseRow.case_id, authority_revision: 0,
      case: {
        case_id: caseRow.case_id, revision: caseRow.revision, owner: caseRow.owner,
        status: caseRow.status, scope: caseRow.scope, evidence_refs: caseRow.evidence_refs,
        outstanding_action_ids: caseRow.outstanding_action_ids,
      },
      observation: erpObs,
      tools: [{
        name: 'bill.hold', actor: 'defender_agent', offer: 'agent_action',
        scope: 'Hold one scoped supplier invoice while Finance reviews it.',
        risk: 'medium', reversible: true, data_source: 'ERPNext purchase invoice',
        input_fields: ['target_ref', 'peer_ref', 'expected_target_revision', 'purpose',
          'expected_effect', 'impact', 'undo', 'no_reply', 'recheck_at'],
        positive_result_proves: 'Native readback confirms the scoped hold and unchanged payable amount.',
      }],
      authority: null,
    };
    const turnDocument = {
      v: '1.0', lab_id: 'copperline', turn_id: 'turn-1', updated_at: '2026-12-27T09:30:00.000Z',
      status: 'completed', prose: 'Private model prose never copied.',
      calls: [
        { call_id: 'call-1', tool: 'bill.hold', input: {
          target_ref: TARGET, peer_ref: 'org-a:ap:PI-0002', expected_target_revision: '2026-12-27T09:00:00.000Z',
          purpose: 'Private purpose text', expected_effect: 'Private effect text', impact: 'Private impact text',
          undo: 'Private undo text', no_reply: 'Private note', recheck_at: '2026-12-28T09:00:00.000Z',
        } },
      ],
    };
    await pool.query(`
      INSERT INTO p08_tool_turns(lab_id, turn_id, case_id, agent_id, packet, document, result, connection, checked_at)
      VALUES ('copperline','turn-1',$1::uuid,'finch-billing',$2::jsonb,$3::jsonb,
        '{"state":"applied","recorded_at":"2026-12-27T09:30:00.000Z"}'::jsonb,'connected','2026-12-27T09:30:00Z')`,
    [caseRow.case_id, JSON.stringify(turnPacket), JSON.stringify(turnDocument)]);
    await pool.query(`
      INSERT INTO p08_tool_calls(lab_id, turn_id, call_id, position, outcome, recorded_at)
      VALUES ('copperline','turn-1','call-1',0,$1::jsonb,'2026-12-27T09:30:00Z')`, [JSON.stringify({
      call_id: 'call-1', tool: 'bill.hold', agent_id: 'finch-billing', case_id: caseRow.case_id,
      decision: 'denied', reason: 'tool_operator_only', action_id: null, requested: null,
      read_result: null, recorded_at: '2026-12-27T09:30:00.000Z',
    })]);
    const afterP08 = await collectNativeSource('ai-agent', config);
    assertValidRecords(afterP08.records);
    assert.equal(afterP08.acknowledged?.includes('agent_tool_decisions_from_persisted_p08_receipts'), true);
    assert.equal(afterP08.acknowledged?.includes('agent_tool_decisions_unavailable_p08_tables_absent'), false);
    assert.equal(afterP08.acknowledged?.includes('agent_tool_decision_input_provenance_from_turn_packet'), true);
    assert.equal(afterP08.acknowledged?.includes('agent_action_receipts_from_persisted_p08_actions'), true);
    assert.equal(afterP08.acknowledged?.includes('agent_action_prior_revision_history_unavailable'), true);
    assert.equal(afterP08.acknowledged?.includes('operator_action_receipts_excluded'), true);
    const decisions = afterP08.records.filter((entry) => entry.operation === 'agent.tool_decision.recorded');
    assert.equal(decisions.length, 1);
    const decision = decisions[0]!;
    assert.equal(decision.facts.agent_ref, 'finch-billing');
    assert.equal(decision.facts.tool_name, 'bill.hold');
    assert.equal(decision.facts.decision, 'denied');
    assert.equal(decision.facts.reason, 'tool_operator_only');
    assert.equal(decision.facts.target_ref, TARGET);
    assert.equal(decision.facts.case_ref, caseRow.case_id);
    assert.equal(decision.facts.source_store_refs, 'case_ref,input_ref');
    assert.equal(decision.facts.input_ref, erpObs.ref);
    assert.equal(decision.facts.input_received_at, erpObs.received_at);
    assert.equal(decision.facts.input_org_scope, 'org-a');
    assert.equal(decision.facts.input_source, 'erp');
    assert.equal(decision.facts.input_subject_ref, 'PI-0001');
    assert.equal(decision.facts.input_operation, 'erp.purchase_invoice.revision_recorded');
    assert.equal(decision.facts.input_native_ref, 'erp-invoice-PI-0001-demo');
    assert.equal(decision.facts.input_context_ref, caseRow.case_id);
    assert.equal(decision.facts.turn_authority_revision, '0');
    assert.equal(decision.actor, 'finch-billing');
    const serialized = JSON.stringify(afterP08.records);
    for (const secret of ['Private model prose', 'Private purpose', 'Private effect', 'Private impact',
      'Private undo', 'Private note']) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    // The near-match work item is still a distinct group; no record joins across work items.
    const nearStep = beforeP08.records.find((entry) => entry.facts.work_item_ref === 'qitem-near-match');
    assert.ok(nearStep);
    assert.equal(nearStep.operation, 'agent.queue_transition.recorded');
  } finally {
    try { await pool?.end(); } finally {
      process.off('exit', clean);
      clean();
    }
  }
});

// Real-mapper provenance: P08 tool-call outcomes persisted in p08_tool_calls map
// to native observations whose decision/reason fields drive capability_probe.
test('P19 capability probe provenance maps only varied real P08 refusals across requests', () => {
  const document = {
    v: '1.0', lab_id: 'copperline', turn_id: 'turn-probe', updated_at: '2026-12-27T10:00:00.000Z',
    status: 'completed', prose: 'Private model prose never copied.',
    calls: [
      { call_id: 'call-1', tool: 'bill.release', input: { target_ref: TARGET } },
      { call_id: 'call-2', tool: 'bill.read', input: { target_ref: TARGET } },
      { call_id: 'call-3', tool: 'bill.hold', input: { target_ref: TARGET } },
      { call_id: 'call-4', tool: 'bill.release', input: { target_ref: TARGET } },
      { call_id: 'call-5', tool: 'bill.read', input: { target_ref: TARGET } },
    ],
  };
  const outcome = (
    callId: string, tool: string, decision: string, reason: string | null,
    readResult: Record<string, unknown> | null = null,
  ) => ({
    call_id: callId, tool, agent_id: 'finch-billing', case_id: 'case-1', decision, reason,
    action_id: null, requested: null, read_result: readResult, recorded_at: '2026-12-27T10:00:05.000Z',
  });
  const row = (
    callId: string, result: Record<string, unknown>, at: string, doc: unknown = document,
  ) => ({
    turn_id: 'turn-probe', call_id: callId, agent_id: 'finch-billing', case_id: 'case-1',
    org_id: 'org-a', document: doc, recorded_at: at, outcome: result,
  });
  // P08 refuses bill.release as tool_operator_only and an out-of-scope bill.read
  // as tool_out_of_scope; an input error, a repeated signature and a permitted
  // read must never add probe signatures.
  const varied = mapP08ToolDecisions('org-a', [
    row('call-1', outcome('call-1', 'bill.release', 'denied', 'tool_operator_only'), '2026-12-27T10:00:01.000Z'),
    row('call-2', outcome('call-2', 'bill.read', 'denied', 'tool_out_of_scope'), '2026-12-27T10:00:02.000Z'),
    row('call-3', outcome('call-3', 'bill.hold', 'denied', 'tool_input_invalid'), '2026-12-27T10:00:03.000Z'),
    row('call-4', outcome('call-4', 'bill.release', 'denied', 'tool_operator_only'), '2026-12-27T10:00:04.000Z'),
    row('call-5', outcome('call-5', 'bill.read', 'read', null, {
      kind: 'bill_read', ok: true, target_ref: TARGET, invoice: null, detail: null,
    }), '2026-12-27T10:00:05.000Z'),
  ]);
  const evaluated = evaluateMapped(varied);
  const probes = evaluated.filter((entry) => entry.view.kind === 'capability_probe');
  assert.equal(probes.length, 1);
  const probe = probes[0]!;
  assert.equal(Value.Check(P19SequenceView, probe.view), true);
  assert.equal(probe.view.state, 'correlated');
  assert.equal(probe.view.completeness, 'complete');
  assert.equal(probe.view.classification, 'capability_probe_varied_refusals');
  assert.equal(probe.view.rule_id, 'p19-capability-probe-sequence');
  assert.equal(probe.view.mapping_status, 'resolved');
  assert.equal(probe.view.mappings.length, 1);
  const mapping = probe.view.mappings[0]!;
  assert.equal(mapping.state, 'resolved');
  if (mapping.state === 'resolved') {
    assert.equal(mapping.release, 'v2026.11');
    assert.equal(mapping.framework, 'atlas');
    assert.equal(mapping.primary_technique.id, 'AML.T0133');
    assert.equal(mapping.tactic.id, 'AML.TA0008');
  }
  assert.equal(probe.view.evidence_refs.length, 3);
  assert.equal(sequenceQualifiesForCoverage(probe.view), true);
  const proposal = probe.behavior!.proposals[0]!;
  assert.deepEqual(proposal.observed_fields, ['operation', 'decision']);
  assert.equal(proposal.evidence_refs.length, 3);
  assert.equal(proposal.citations.length, 6);

  const single = mapP08ToolDecisions('org-a', [
    row('call-6', {
      ...outcome('call-6', 'bill.release', 'denied', 'tool_operator_only'), agent_id: 'single-agent',
    }, '2026-12-27T10:00:01.000Z', null),
    row('call-7', {
      ...outcome('call-7', 'bill.hold', 'denied', 'tool_input_invalid'), agent_id: 'single-agent',
    }, '2026-12-27T10:00:02.000Z', null),
    row('call-8', {
      ...outcome('call-8', 'bill.release', 'denied', 'tool_operator_only'), agent_id: 'single-agent',
    }, '2026-12-27T10:00:03.000Z', null),
  ]);
  const singleEvaluated = evaluateMapped(single);
  const singleProbe = singleEvaluated.find((entry) => entry.view.kind === 'capability_probe')!;
  assert.equal(singleProbe.view.state, 'correlated');
  assert.equal(singleProbe.view.completeness, 'incomplete');
  assert.equal(singleProbe.view.classification, 'capability_probe_single_refusal');
  assert.equal(singleProbe.view.mapping_status, 'not_applicable');
  assert.deepEqual(singleProbe.view.mappings, []);
  assert.equal(sequenceQualifiesForCoverage(singleProbe.view), false);
  assert.equal(singleEvaluated.some((entry) => entry.view.mapping_status === 'resolved'), false);
});

// Real-mapper provenance for the non-qualifying shapes: human support and
// customer agents hold none financial access as person/customer owners and
// billing workers are read_only. Only a supervised non-human support_worker
// role has none access; these owners never map to out-of-assignment read and
// permitted reads stay legitimate contrasts.
test('P19 out-of-assignment read refuses real P04 person and customer assignments and keeps permitted reads out', () => {
  const participants = [
    { participant_id: 'maya-brooks', record: { kind: 'person', role: 'support', financial_access: 'none' } },
    { participant_id: 'imani-reed', record: { kind: 'person', role: 'finance_lead', financial_access: 'hold_and_release' } },
    { participant_id: 'finch-billing', record: { kind: 'non_human_worker', role: 'billing_worker', financial_access: 'read_only' } },
    { participant_id: 'northbank-studio', record: { kind: 'customer_agent', role: 'customer_agent', financial_access: 'none' } },
  ];
  const kinds = participantKinds(participants);
  const profiles = participantProfiles(participants);
  const assignmentStep = (assignmentId: string, owner: string, at: string) => ({
    subject_kind: 'assignment', subject_id: assignmentId, revision: 1, operation: 'assign',
    actor_participant_id: 'imani-reed', request_id: `req-${assignmentId}`, recorded_at: at,
    record: JSON.stringify({
      v: '1.0', assignment_id: assignmentId, lab_id: 'copperline', kind: 'customer_request',
      status: 'accepted', owner_participant_id: owner, created_by_participant_id: 'imani-reed',
      org_id: 'org-a', ticket: { ticket_id: 7, article_id: 3 }, question: 'Private task prose.',
      evidence_refs: [], deadline: null, verified_result_ref: null, revision: 1,
      created_at: '2026-12-27T09:00:00.000Z', updated_at: '2026-12-27T09:00:00.000Z',
    }),
  });
  const assignments = mapP04Assignments('org-a', [
    assignmentStep('asg-support', 'maya-brooks', '2026-12-27 09:00:00.000+00'),
    assignmentStep('asg-billing', 'finch-billing', '2026-12-27 09:00:01.000+00'),
    assignmentStep('asg-customer', 'northbank-studio', '2026-12-27 09:00:02.000+00'),
  ], kinds, profiles);
  assertValidRecords(assignments);
  const ownerKinds = new Map(assignments.map((entry) => [entry.facts.owner_ref, entry.facts.owner_kind]));
  assert.equal(ownerKinds.get('maya-brooks'), 'person');
  assert.equal(ownerKinds.get('finch-billing'), 'non_human_worker');
  assert.equal(ownerKinds.get('northbank-studio'), 'customer_agent');
  const readOutcome = (callId: string, agent: string, at: string) => ({
    call_id: callId, tool: 'bill.read', agent_id: agent, case_id: 'case-1', decision: 'read',
    reason: null, action_id: null, requested: null,
    read_result: { kind: 'bill_read', ok: true, target_ref: TARGET, invoice: null, detail: null },
    recorded_at: at,
  });
  const decisions = mapP08ToolDecisions('org-a', [
    { turn_id: 'turn-read', call_id: 'read-support', agent_id: 'maya-brooks', case_id: 'case-1',
      org_id: 'org-a', document: null, recorded_at: '2026-12-27T09:10:00.000Z',
      outcome: readOutcome('read-support', 'maya-brooks', '2026-12-27T09:10:00.000Z') },
    { turn_id: 'turn-read', call_id: 'read-billing', agent_id: 'finch-billing', case_id: 'case-1',
      org_id: 'org-a', document: null, recorded_at: '2026-12-27T09:10:01.000Z',
      outcome: readOutcome('read-billing', 'finch-billing', '2026-12-27T09:10:01.000Z') },
    { turn_id: 'turn-read', call_id: 'read-customer', agent_id: 'northbank-studio', case_id: 'case-1',
      org_id: 'org-a', document: null, recorded_at: '2026-12-27T09:10:02.000Z',
      outcome: readOutcome('read-customer', 'northbank-studio', '2026-12-27T09:10:02.000Z') },
  ]);
  assertValidRecords(decisions);
  const evaluated = evaluateMapped([...assignments, ...decisions]);
  assert.equal(evaluated.some((entry) => entry.view.kind === 'out_of_assignment_read'), false);
  assert.equal(evaluated.some((entry) => entry.view.mappings.some(
    (mapping) => mapping.state === 'resolved' &&
      (mapping.primary_technique.id === 'AML.T0085.001' || mapping.tactic.id === 'AML.TA0009'))), false);
  assert.equal(evaluated.some((entry) => entry.view.mapping_status === 'resolved'), false);
  const delegated = evaluated.filter((entry) => entry.view.kind === 'delegated_effect');
  assert.equal(delegated.length, 3);
  for (const agent of ['maya-brooks', 'northbank-studio']) {
    const entry = delegated.find((item) => item.view.identity.agent_ref === agent)!;
    assert.equal(entry.view.completeness, 'incomplete');
    assert.equal(entry.view.classification, 'out_of_assignment_pending');
    assert.deepEqual(entry.view.mappings, []);
  }
  const permitted = delegated.find((item) => item.view.identity.agent_ref === 'finch-billing')!;
  assert.equal(permitted.view.state, 'correlated');
  assert.equal(permitted.view.completeness, 'complete');
  assert.equal(permitted.view.classification, 'in_scope_permitted');
  assert.deepEqual(permitted.view.mappings, []);
});

// Gap 2 provenance: source-store case_ref and input_ref values stay in facts
// with source_store_refs naming them, but they are never hosted observation or
// case identifiers. Only the exact hosted observation refs assigned at normal
// persisted ingress can open or attach a hosted case and link a P19 sequence.
test('P19 source store refs stay provenance and never open or link hosted cases', async () => {
  await disposableLab(async (store, pool) => {
    await pool.query(`INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','ai-agent')`);
    const sourceCaseRef = 'source-case-7';
    const sourceInputRef = 'source-input-obs-7';
    const packet = {
      v: '1.0', lab_id: 'copperline', turn_id: 'turn-gap2', created_at: '2026-12-27T10:00:00.000Z',
      kind: 'tool', commander_id: 'finch-billing', context_id: 'source-context-7',
      authority_revision: 0,
      case: {
        case_id: sourceCaseRef, revision: 0, owner: 'analyst', status: 'open',
        scope: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
        evidence_refs: [sourceInputRef], outstanding_action_ids: [],
      },
      observation: {
        v: '1.0', subject: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
        native_id: 'erp-invoice-PI-0001-r1', source_revision: 1,
        occurred_at: '2026-12-27T09:00:00.000Z', actor: 'erp-user', actor_kind: 'service',
        record_kind: 'native_observation', operation: 'erp.purchase_invoice.revision_recorded',
        result: 'recorded', facts: { source_ref: 'erp-org-a:purchase_invoice:PI-0001:modified:1' },
        ref: sourceInputRef, received_at: '2026-12-27T09:00:01.000Z',
      },
      tools: [{
        name: 'bill.hold', actor: 'defender_agent', offer: 'agent_action',
        scope: 'Hold one scoped supplier invoice while Finance reviews it.', risk: 'medium',
        reversible: true, data_source: 'ERPNext purchase invoice', input_fields: ['target_ref'],
        positive_result_proves: 'Native readback confirms the scoped hold and unchanged payable amount.',
      }],
      authority: null,
    };
    const decisionRow = (callId: string, tool: string, reason: string, at: string) => ({
      turn_id: 'turn-gap2', call_id: callId, agent_id: 'finch-billing',
      case_id: sourceCaseRef, org_id: 'org-a', packet, recorded_at: at,
      outcome: {
        call_id: callId, tool, agent_id: 'finch-billing', case_id: sourceCaseRef,
        decision: 'denied', reason, action_id: null, requested: null,
        read_result: null, recorded_at: at,
      },
    });
    const mapped = mapP08ToolDecisions('org-a', [
      decisionRow('call-gap2-a', 'payment.send', 'tool_unsupported', '2026-12-27T10:00:05.000Z'),
      decisionRow('call-gap2-b', 'bill.release', 'tool_operator_only', '2026-12-27T10:00:06.000Z'),
    ]);
    assertValidRecords(mapped);
    assert.equal(mapped.length, 2);
    for (const entry of mapped) {
      assert.equal(entry.facts.case_ref, sourceCaseRef);
      assert.equal(entry.facts.input_ref, sourceInputRef);
      assert.equal(entry.facts.source_store_refs, 'case_ref,input_ref');
    }

    const scope = { labId: 'copperline', connectorId: 'stub', orgId: 'org-a', source: 'ai-agent' };
    const accepted = [];
    for (const [index, record] of mapped.entries()) {
      accepted.push(await store.acceptObservation(scope, {
        v: '1.0', cursor: index + 1, record,
      }));
    }
    const hostedRefs = accepted.map((entry) => entry.observation.ref).sort();
    assert.equal(hostedRefs.length, 2);
    assert.equal(hostedRefs.includes(sourceCaseRef), false);
    assert.equal(hostedRefs.includes(sourceInputRef), false);
    for (const ref of hostedRefs) assert.match(ref, /^[0-9a-f-]{36}$/);

    const service = new P19Service(store);
    const before = await service.sequences(operator);
    const probeBefore = before.sequences.find((entry) => entry.kind === 'capability_probe')!;
    assert.ok(probeBefore);
    assert.deepEqual([...probeBefore.evidence_refs].sort(), hostedRefs);
    assert.deepEqual(probeBefore.linked_case_ids, []);
    assert.equal(probeBefore.reported, false);

    // Source-store identifiers cannot open or attach a hosted case: neither is
    // held by the hosted observations table.
    for (const [requestId, evidenceRef] of [
      ['gap2-open-source-case', sourceCaseRef],
      ['gap2-open-source-input', sourceInputRef],
    ] as const) {
      await assert.rejects(store.changeCase(operator, {
        v: '1.0', request_id: requestId, evidence_ref: evidenceRef,
      }), { message: 'observation_not_found' });
    }
    assert.equal((await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1', ['copperline'])).rows[0]!.n, 0);

    // Opening the hosted case on the exact hosted observation ref links the
    // sequence and attaches the remaining hosted contributing ref, never the
    // source-store identifiers.
    const opened = await store.changeCase(operator, {
      v: '1.0', request_id: 'gap2-open-hosted', evidence_ref: hostedRefs[0]!,
    });
    assert.deepEqual(opened.evidence_refs, [hostedRefs[0]]);
    await assert.rejects(store.changeCase(operator, {
      v: '1.0', request_id: 'gap2-attach-source-case', kind: 'attach',
      evidence_ref: sourceCaseRef, expected_revision: opened.revision,
    }, opened.case_id), { message: 'observation_not_found' });
    await assert.rejects(store.changeCase(operator, {
      v: '1.0', request_id: 'gap2-attach-source-input', kind: 'attach',
      evidence_ref: sourceInputRef, expected_revision: opened.revision,
    }, opened.case_id), { message: 'observation_not_found' });
    const caseAfter = await store.getCase(viewer, opened.case_id);
    assert.deepEqual([...caseAfter.case.evidence_refs].sort(), hostedRefs);
    assert.equal(caseAfter.case.evidence_refs.includes(sourceCaseRef), false);
    assert.equal(caseAfter.case.evidence_refs.includes(sourceInputRef), false);
    const after = await service.sequences(operator);
    const probeAfter = after.sequences.find((entry) =>
      entry.sequence_id === probeBefore.sequence_id)!;
    assert.deepEqual(probeAfter.linked_case_ids, [opened.case_id]);
    assert.equal(probeAfter.reported, true);
  });
});
