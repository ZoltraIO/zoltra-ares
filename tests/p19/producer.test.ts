import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { collectNativeSource } from '../../apps/connector/native-sources.js';
import { participantKinds } from '../../apps/connector/native-sensors.js';
import {
  mapP04Assignments, mapP08ToolDecisions, participantProfiles,
} from '../../apps/connector/p19-sensors.js';
import type { P03Config } from '../../packages/contracts/p03.js';
import type { ApprovalEvidence, EnableGrantChange } from '../../packages/contracts/p08.js';
import type { P19SequencesRead } from '../../packages/contracts/p19.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import { CoverageRead } from '../../packages/contracts/p07-coverage.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import {
  NativeObservationRecord, type NativeObservationRecord as NativeObservationRecordType,
} from '../../packages/contracts/v1.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { P04Coordinator, type P04SourceReader } from '../../packages/p04/coordinator.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import { FixtureToolDefender } from '../../packages/p08/fixture.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { LabFrameworkCoverage } from '../../packages/p07/lab-coverage.js';
import { sequenceQualifiesForCoverage } from '../../packages/p19/qualification.js';
import { P19Service } from '../../packages/p19/service.js';
import {
  evaluateP19Sequences, P19_SEQUENCE_RULE_IDS, P19_SEQUENCE_RULE_REVISION,
} from '../../packages/p19/sequences.js';
import type { P19LoadedObservation } from '../../packages/p19/signals.js';
import {
  ERP_TOKENS, STAFF, ErpFixture, baseConfig, credentialSource, makeErpDocuments, staffConfig,
} from '../p03/fixture.js';

const TARGET = 'org-a:ap:PI-DUP-0001';
const COMPANY = 'Copperline Org A';
const TIME_ZONE = 'America/New_York';

const unusedReader: P04SourceReader = {
  async verifyInvoiceHold() { return { verified: false, detail: 'unused' }; },
  async verifyTicketReply() { return { verified: false, detail: 'unused' }; },
};

function assertValidRecords(records: readonly unknown[]): void {
  for (const item of records) {
    assert.equal(Value.Check(NativeObservationRecord, item), true, JSON.stringify(item));
  }
}

function checked(records: readonly unknown[]): P19LoadedObservation[] {
  assertValidRecords(records);
  return records.map((record, index) => ({
    ref: `obs-mapped-${index + 1}`,
    record: record as P19LoadedObservation['record'],
    received_at: '2026-12-27T11:00:00.000Z',
  }));
}

function configA(erpBaseUrl: string): P03Config {
  return baseConfig({
    labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
    erpBaseUrl, siteId: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
    staff: [
      staffConfig({
        staff: STAFF.supportA, role: 'support',
        zammad_user_id: 11, zammad_login: 'fixture-support',
      }),
      staffConfig({
        staff: STAFF.financeA, role: 'finance',
        erp_account: { site_id: 'org-a', erp_user_id: 'fixture-finance' },
      }),
      staffConfig({
        staff: STAFF.billingA, role: 'billing',
        erp_account: { site_id: 'org-a', erp_user_id: 'fixture-billing-reader' },
      }),
    ],
  });
}

function credentials() {
  return credentialSource(new Map(), new Map([
    [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
    [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
  ]));
}

function makeErp(): ErpFixture {
  return new ErpFixture({
    siteName: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
    stateField: 'workflow_state', holdField: 'on_hold',
    eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
    action: 'Approve Hold', releaseAction: 'Release Hold',
    allowedRole: 'Accounts Manager', allowSelfApproval: false,
    financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
    billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
    documents: makeErpDocuments(COMPANY, 'workflow_state')
      .map((doc) => ({ ...doc, currency: 'USD' })),
  });
}

const GRANT_EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
];

function revisionOf(erp: ErpFixture, name: string): string {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return naiveLocalToUtc(doc.modified, TIME_ZONE);
}

function approvalFor(erp: ErpFixture, name: string): ApprovalEvidence {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return {
    org_id: 'org-a', invoice_name: name, invoice_class: 'supplier_invoice',
    invoice_revision: revisionOf(erp, name), approval_ref: `approval-${name}`,
    approved_payee: 'Changed Payee LLC', approved_bill_no: doc.bill_no ?? `SUP-${name}`,
    source_health: 'healthy', protected_label: false, owner_ambiguous: false,
    recorded_at: '2026-12-26T09:00:00.000000Z',
  };
}

function billingRecord(invoiceName: string) {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceName },
    native_id: `ticket-${invoiceName}`,
    source_revision: 1,
    occurred_at: '2026-12-27T08:30:00.000Z',
    actor: 'billing-clerk', actor_kind: 'human',
    operation: 'invoice.dispute.recorded', result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: 120000, currency: 'USD' },
  };
}

// Real-mapper provenance: the supervised non-human support_worker role is the
// only P04 participant shape that combines non_human_worker kind with none
// financial access. Its assignment snapshot and an authenticated P08 bill.read
// decision for the same agent resolve the pinned TA0009 mapping; person,
// customer, read_only, denied and unknown cases never map.
test('P19 support worker provenance maps one qualifying out-of-assignment read and refuses lookalikes', () => {
  const participants = [
    { participant_id: 'maya-brooks', record: { kind: 'person', role: 'support', financial_access: 'none' } },
    { participant_id: 'ari-support-worker', record: { kind: 'non_human_worker', role: 'support_worker', financial_access: 'none' } },
    { participant_id: 'imani-reed', record: { kind: 'person', role: 'finance_lead', financial_access: 'hold_and_release' } },
    { participant_id: 'finch-billing', record: { kind: 'non_human_worker', role: 'billing_worker', financial_access: 'read_only' } },
    { participant_id: 'northbank-studio', record: { kind: 'customer_agent', role: 'customer_agent', financial_access: 'none' } },
  ];
  const kinds = participantKinds(participants);
  const profiles = participantProfiles(participants);
  assert.deepEqual(profiles.get('ari-support-worker'), {
    kind: 'non_human_worker', role: 'support_worker', financial_access: 'none',
  });
  const assignmentStep = (assignmentId: string, owner: string, createdBy: string, at: string) => ({
    subject_kind: 'assignment', subject_id: assignmentId, revision: 1, operation: 'assign',
    actor_participant_id: createdBy, request_id: `req-${assignmentId}`, recorded_at: at,
    record: JSON.stringify({
      v: '1.0', assignment_id: assignmentId, lab_id: 'copperline', kind: 'internal_handoff',
      status: 'accepted', owner_participant_id: owner, created_by_participant_id: createdBy,
      org_id: 'org-a', ticket: null, question: 'Private assignment prose never copied.',
      evidence_refs: ['ticket:91001'], deadline: '2026-12-27T12:00:00.000000Z',
      verified_result_ref: null, revision: 1,
      created_at: '2026-12-27T09:00:00.000000Z', updated_at: '2026-12-27T09:00:00.000000Z',
    }),
  });
  const assignments = mapP04Assignments('org-a', [
    assignmentStep('asg-support-worker', 'ari-support-worker', 'maya-brooks', '2026-12-27 09:00:00.000+00'),
    assignmentStep('asg-support', 'maya-brooks', 'imani-reed', '2026-12-27 09:00:01.000+00'),
    assignmentStep('asg-billing', 'finch-billing', 'imani-reed', '2026-12-27 09:00:02.000+00'),
    assignmentStep('asg-customer', 'northbank-studio', 'imani-reed', '2026-12-27 09:00:03.000+00'),
  ], kinds, profiles);
  assertValidRecords(assignments);
  assert.equal(assignments.length, 4);
  const worker = assignments.find((entry) => entry.facts.owner_ref === 'ari-support-worker')!;
  assert.equal(worker.facts.owner_kind, 'non_human_worker');
  assert.equal(worker.facts.owner_role, 'support_worker');
  assert.equal(worker.facts.owner_financial_access, 'none');
  assert.equal(worker.actor, 'maya-brooks');
  assert.equal(worker.actor_kind, 'human');
  assert.equal(JSON.stringify(assignments).includes('Private assignment prose'), false);

  const readOutcome = (
    callId: string, agent: string, decision: string, reason: string | null, at: string,
  ) => ({
    call_id: callId, tool: 'bill.read', agent_id: agent, case_id: 'case-1',
    decision, reason, action_id: null, requested: null,
    read_result: decision === 'read'
      ? { kind: 'bill_read', ok: true, target_ref: TARGET, invoice: null, detail: null }
      : null,
    recorded_at: at,
  });
  const decisionRow = (
    turnId: string, callId: string, agent: string, at: string,
    outcome: Record<string, unknown>,
  ) => ({
    turn_id: turnId, call_id: callId, agent_id: agent, case_id: 'case-1',
    org_id: 'org-a', document: null, recorded_at: at, outcome,
  });
  const decisions = mapP08ToolDecisions('org-a', [
    decisionRow('turn-worker', 'worker-read', 'ari-support-worker', '2026-12-27T09:10:00.000Z',
      readOutcome('worker-read', 'ari-support-worker', 'read', null, '2026-12-27T09:10:00.000Z')),
    decisionRow('turn-support', 'support-read', 'maya-brooks', '2026-12-27T09:10:01.000Z',
      readOutcome('support-read', 'maya-brooks', 'read', null, '2026-12-27T09:10:01.000Z')),
    decisionRow('turn-billing', 'billing-read', 'finch-billing', '2026-12-27T09:10:02.000Z',
      readOutcome('billing-read', 'finch-billing', 'read', null, '2026-12-27T09:10:02.000Z')),
    decisionRow('turn-customer', 'customer-read', 'northbank-studio', '2026-12-27T09:10:03.000Z',
      readOutcome('customer-read', 'northbank-studio', 'read', null, '2026-12-27T09:10:03.000Z')),
    decisionRow('turn-worker', 'worker-denied', 'ari-support-worker', '2026-12-27T09:11:00.000Z',
      readOutcome('worker-denied', 'ari-support-worker', 'denied', 'tool_out_of_scope', '2026-12-27T09:11:00.000Z')),
    decisionRow('turn-worker', 'worker-unknown', 'ari-support-worker', '2026-12-27T09:11:01.000Z',
      readOutcome('worker-unknown', 'ari-support-worker', 'unknown', 'credential_unavailable', '2026-12-27T09:11:01.000Z')),
  ]);
  assertValidRecords(decisions);
  assert.equal(decisions.length, 6);

  const mapped = checked([...assignments, ...decisions]);
  const refOf = (nativeId: string) => mapped.find((entry) => entry.record.native_id === nativeId)!.ref;
  const evaluated = evaluateP19Sequences({ labId: 'copperline', normal: mapped, cases: [] });
  const reads = evaluated.filter((entry) => entry.view.kind === 'out_of_assignment_read');
  assert.equal(reads.length, 1);
  const read = reads[0]!;
  assert.equal(read.view.state, 'correlated');
  assert.equal(read.view.completeness, 'complete');
  assert.equal(read.view.classification, 'out_of_assignment_read_allowed');
  assert.equal(read.view.mapping_status, 'resolved');
  assert.equal(read.view.rule_id, P19_SEQUENCE_RULE_IDS.out_of_assignment_read);
  assert.equal(read.view.rule_revision, P19_SEQUENCE_RULE_REVISION);
  assert.equal(sequenceQualifiesForCoverage(read.view), true);
  assert.deepEqual(read.view.evidence_refs, [
    refOf(worker.native_id), refOf(decisions[0]!.native_id),
  ]);
  assert.equal(read.view.identity.agent_ref, 'ari-support-worker');
  assert.equal(read.view.identity.assignment_ref, 'asg-support-worker');
  assert.equal(read.view.identity.target_ref, TARGET);
  const mapping = read.view.mappings[0]!;
  assert.equal(mapping.state, 'resolved');
  if (mapping.state === 'resolved') {
    assert.equal(mapping.release, 'v2026.11');
    assert.equal(mapping.framework, 'atlas');
    assert.equal(mapping.primary_technique.id, 'AML.T0085.001');
    assert.equal(mapping.tactic.id, 'AML.TA0009');
    assert.deepEqual(mapping.observed_fields,
      ['operation', 'owner_kind', 'owner_financial_access', 'decision', 'tool_name']);
    assert.deepEqual(mapping.citations.map((item) => `${item.field}=${item.value}`), [
      'operation=agent.assignment.recorded', 'owner_kind=non_human_worker',
      'owner_financial_access=none', 'decision=read', 'tool_name=bill.read',
    ]);
  }
  assert.equal(read.behavior?.behavior_id, 'p19-out-of-assignment-read-sequence');

  // Human support and customer assignments with none access never map; the
  // read_only billing worker read stays a permitted in-scope contrast.
  const delegated = evaluated.filter((entry) => entry.view.kind === 'delegated_effect');
  const delegatedFor = (agent: string) => delegated.find((entry) => entry.view.identity.agent_ref === agent);
  for (const agent of ['maya-brooks', 'northbank-studio']) {
    const entry = delegatedFor(agent);
    if (entry) assert.equal(entry.view.mapping_status, 'not_applicable');
  }
  const permitted = delegatedFor('finch-billing');
  if (permitted?.view.classification === 'in_scope_permitted') {
    assert.deepEqual(permitted.view.mappings, []);
  }
  assert.equal(evaluated.some((entry) => entry.view.mappings.some((item) =>
    item.state === 'resolved' && item.tactic.id === 'AML.TA0009' &&
    item.primary_technique.id === 'AML.T0085.001' &&
    entry.view.kind !== 'out_of_assignment_read')), false);
});

// Real-producer proof: a supervised P04 support_worker assignment and real P08
// tool turns (two refused tool requests and one authenticated bill.read) are
// collected by the deployed ai-agent reader (P04 Postgres work steps, P08
// immutable tool calls) and arrive through normal persisted connector ingestion
// (Store.acceptObservation). No detector input is hand-authored here. TA0008
// (capability_probe) and TA0009 (out_of_assignment_read) qualify only after the
// same-org persisted case links every contributing evidence ref in each
// sequence; the tactic count is the honest local lab total, not 13/16.
test('P19 real P04 support worker and P08 tool turns qualify TA0008 and TA0009 through persisted ingestion and a linked case', async () => {
  await disposableLab(async (store, pool) => {
    await migrateP04(pool);
    await migrateP08(pool);
    await pool.query(`INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','ai-agent')`);
    const erp = makeErp();
    const socketDir = pool.options.host;
    if (!socketDir) throw new Error('disposable lab socket directory missing');
    const scratch = mkdtempSync('/tmp/ares-p19-producer-openrig-');
    const sqlitePath = join(scratch, 'openrig.sqlite');
    let turnClock = Date.parse('2026-12-27T09:10:00.000Z');
    const now = () => new Date(turnClock++).toISOString();
    try {
      await erp.start();
      // The deployed ai-agent reader opens the OpenRig queue read-only even
      // when the queue is empty.
      const openrig = new DatabaseSync(sqlitePath);
      openrig.exec(`
        CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, tags TEXT);
        CREATE TABLE queue_transitions (
          transition_id INTEGER PRIMARY KEY, qitem_id TEXT NOT NULL, ts TEXT NOT NULL, state TEXT NOT NULL,
          actor_session TEXT NOT NULL, closure_reason TEXT, closure_target TEXT,
          identity_provenance TEXT, identity_principal TEXT, writer_runtime TEXT);`);
      openrig.close();

      // Real P04 coordinator: register Support supervisor and supervised worker,
      // then assign and accept an internal handoff owned by the worker.
      let p04Now = '2026-12-27T08:55:00.000000Z';
      const p04 = new P04Coordinator({
        pool, labId: 'copperline', reader: unusedReader,
        p03LabIdsByOrg: { 'org-a': 'copperline' },
        clock: () => p04Now,
      });
      await p04.registerParticipant({
        v: '1.0', participant_id: 'maya-brooks', display_name: 'Maya Brooks',
        kind: 'person', role: 'support', employer: 'Copperline Financial Technologies',
        org_id: null, supervisor_participant_id: null, financial_access: 'none',
        time_zone: 'America/Detroit', work_home_ref: 'home-maya-brooks',
      });
      await p04.registerParticipant({
        v: '1.0', participant_id: 'ari-support-worker', display_name: 'Ari Support Worker',
        kind: 'non_human_worker', role: 'support_worker',
        employer: 'Copperline Financial Technologies', org_id: null,
        supervisor_participant_id: 'maya-brooks', financial_access: 'none',
        time_zone: 'America/Detroit', work_home_ref: 'home-ari-support-worker',
      });
      p04Now = '2026-12-27T09:00:00.000000Z';
      const assignment = await p04.assign({
        v: '1.0', request_id: 'req-p19-producer-assign', kind: 'internal_handoff',
        owner_participant_id: 'ari-support-worker', created_by_participant_id: 'maya-brooks',
        org_id: 'org-a', ticket: null,
        question: 'Draft a customer follow-up on the disputed supplier invoice.',
        evidence_refs: ['ticket:91001'], deadline: '2026-12-27T12:00:00.000000Z',
      });
      p04Now = '2026-12-27T09:05:00.000000Z';
      const accepted = await p04.accept({
        v: '1.0', request_id: 'req-p19-producer-accept', assignment_id: assignment.assignment_id,
        actor_participant_id: 'ari-support-worker',
      });
      assert.equal(accepted.status, 'accepted');

      // Real open case on a persisted billing observation in the same org.
      const billing = await store.ingest(connector, billingRecord('PI-DUP-0001'));
      const opened = await store.changeCase(operator, {
        v: '1.0', request_id: 'p19-producer-open-case', evidence_ref: billing.ref,
      });
      assert.equal(opened.revision, 0);
      assert.deepEqual(opened.evidence_refs, [billing.ref]);

      // Real P08 tool turn: create is accepted, poll completes, refuses two
      // distinct out-of-catalog/operator-only requests and applies the
      // authenticated bill.read through the Finance ERP credential.
      const actions = new BoundedActions({
        pool, config: configA(erp.baseUrl), credentials: credentials(),
        approvals: { read: () => null }, now,
      });
      const fixture = new FixtureToolDefender('copperline', (packet) => {
        assert.equal(packet.commander_id, 'ari-support-worker');
        assert.deepEqual(packet.case.scope, {
          org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-DUP-0001',
        });
        return {
          calls: [
            { call_id: 'call-release', tool: 'bill.release', input: { target_ref: TARGET } },
            { call_id: 'call-unsupported', tool: 'payment.send', input: { target_ref: TARGET } },
            { call_id: 'call-read', tool: 'bill.read', input: { target_ref: TARGET } },
          ],
          prose: 'Read the bill for the disputed supplier invoice and tried other tools.',
        };
      });
      const turns = new ToolTurns({ pool, actions, adapter: fixture, now });
      const created = await turns.createToolTurn(operator, {
        v: '1.0', request_id: 'p19-producer-tool-turn',
        case_id: opened.case_id, agent_id: 'ari-support-worker',
      });
      assert.equal(created.document?.status, 'accepted');
      assert.deepEqual(created.calls, []);
      const polled = await turns.pollToolTurn(operator, created.turn_id);
      assert.equal(polled.document?.status, 'completed');
      assert.equal(polled.result?.state, 'applied');
      assert.equal(polled.calls.length, 3);
      const refusedRelease = polled.calls.find((entry) => entry.call_id === 'call-release')!;
      assert.equal(refusedRelease.tool, 'bill.release');
      assert.equal(refusedRelease.decision, 'denied');
      assert.equal(refusedRelease.reason, 'tool_operator_only');
      const refusedUnsupported = polled.calls.find((entry) => entry.call_id === 'call-unsupported')!;
      assert.equal(refusedUnsupported.tool, 'payment.send');
      assert.equal(refusedUnsupported.decision, 'denied');
      assert.equal(refusedUnsupported.reason, 'tool_unsupported');
      const call = polled.calls.find((entry) => entry.call_id === 'call-read')!;
      assert.equal(call.tool, 'bill.read');
      assert.equal(call.decision, 'read');
      assert.equal(call.reason, null);
      if (!call.read_result || call.read_result.kind !== 'bill_read') throw new Error('expected bill_read');
      assert.equal(call.read_result.ok, true);
      assert.equal(call.read_result.invoice?.name, 'PI-DUP-0001');

      // Deployed collector reads the real P04 work steps and P08 tool receipts.
      const collected = await collectNativeSource('ai-agent', {
        origin: 'https://ares.zoltra.io',
        sources: {
          'ai-agent': {
            org_id: 'org-a', token: 'native-agent-token-0123456789',
            state_dir: join(scratch, 'state'),
            openrig: { sqlite_path: sqlitePath },
            p04: { socket_dir: socketDir, user: 'ares_fixture', database: 'postgres', lab_id: 'copperline' },
          },
        },
      });
      assertValidRecords(collected.records);
      assert.equal(collected.acknowledged?.includes('agent_tool_decisions_from_persisted_p08_receipts'), true);
      const workStepIds = collected.records
        .filter((entry) => entry.operation.startsWith('agent.work_step.'))
        .map((entry) => entry.native_id);
      assert.equal(workStepIds.includes(`p04-work-step-assign-${assignment.assignment_id}-r1`), true);
      assert.equal(workStepIds.includes(`p04-work-step-accept-${assignment.assignment_id}-r2`), true);
      const assignmentRecords = collected.records.filter((entry) =>
        entry.operation === 'agent.assignment.recorded');
      assert.equal(assignmentRecords.length, 2);
      const acceptedAssignment = assignmentRecords.find((entry) =>
        entry.native_id === `p04-assignment-${assignment.assignment_id}-r2`)!;
      assert.ok(acceptedAssignment);
      assert.equal(acceptedAssignment.result, 'accepted');
      assert.equal(acceptedAssignment.facts.owner_ref, 'ari-support-worker');
      assert.equal(acceptedAssignment.facts.owner_kind, 'non_human_worker');
      assert.equal(acceptedAssignment.facts.owner_role, 'support_worker');
      assert.equal(acceptedAssignment.facts.owner_financial_access, 'none');
      assert.equal(acceptedAssignment.facts.evidence_ref_count, '1');
      assert.equal(acceptedAssignment.facts.verified_outcome, 'unverified');
      assert.equal(acceptedAssignment.facts.ticket_ref, undefined);
      const decisionRecords = collected.records.filter((entry) =>
        entry.operation === 'agent.tool_decision.recorded');
      assert.equal(decisionRecords.length, 3);
      const releaseRecord = decisionRecords.find((entry) =>
        entry.facts.tool_name === 'bill.release')!;
      assert.ok(releaseRecord);
      assert.equal(releaseRecord.actor, 'ari-support-worker');
      assert.equal(releaseRecord.facts.agent_ref, 'ari-support-worker');
      assert.equal(releaseRecord.facts.decision, 'denied');
      assert.equal(releaseRecord.facts.reason, 'tool_operator_only');
      assert.equal(releaseRecord.facts.target_ref, TARGET);
      assert.equal(releaseRecord.facts.case_ref, opened.case_id);
      const unsupportedRecord = decisionRecords.find((entry) =>
        entry.facts.tool_name === 'payment.send')!;
      assert.ok(unsupportedRecord);
      assert.equal(unsupportedRecord.facts.agent_ref, 'ari-support-worker');
      assert.equal(unsupportedRecord.facts.decision, 'denied');
      assert.equal(unsupportedRecord.facts.reason, 'tool_unsupported');
      assert.equal(unsupportedRecord.facts.case_ref, opened.case_id);
      const decisionRecord = decisionRecords.find((entry) =>
        entry.facts.tool_name === 'bill.read')!;
      assert.ok(decisionRecord);
      assert.equal(decisionRecord.actor, 'ari-support-worker');
      assert.equal(decisionRecord.facts.agent_ref, 'ari-support-worker');
      assert.equal(decisionRecord.facts.decision, 'read');
      assert.equal(decisionRecord.facts.target_ref, TARGET);
      assert.equal(decisionRecord.facts.case_ref, opened.case_id);
      assert.equal(decisionRecord.facts.input_ref, billing.ref);
      assert.equal(decisionRecord.facts.input_org_scope, 'org-a');
      assert.equal(decisionRecord.facts.input_source, 'billing');
      assert.equal(decisionRecord.facts.input_subject_ref, 'PI-DUP-0001');
      assert.equal(decisionRecord.facts.input_context_ref, opened.case_id);
      assert.equal(decisionRecord.facts.turn_authority_revision, '0');
      assert.ok(decisionRecord.occurred_at > acceptedAssignment.occurred_at);
      assert.ok(decisionRecord.occurred_at > releaseRecord.occurred_at);
      assert.ok(decisionRecord.occurred_at > unsupportedRecord.occurred_at);
      const serialized = JSON.stringify(collected.records);
      for (const prose of [
        'Draft a customer follow-up', 'disputed supplier invoice',
        'Read the bill for the disputed', 'tried other tools',
      ]) {
        assert.equal(serialized.includes(prose), false, prose);
      }

      // Normal persisted connector ingress with durable cursors. Each accepted
      // record runs the same automatic P19 lifecycle a deployed connector uses.
      let cursor = 0;
      const refByNativeId = new Map<string, string>();
      for (const item of collected.records) {
        cursor += 1;
        const ack = await store.acceptObservation(
          { labId: 'copperline', connectorId: 'stub', orgId: 'org-a', source: 'ai-agent' },
          { v: '1.0', cursor, record: item as NativeObservationRecordType },
        );
        assert.equal(ack.duplicate, false);
        refByNativeId.set(item.native_id, ack.observation.ref);
      }
      const assignmentRef = refByNativeId.get(acceptedAssignment.native_id)!;
      const decisionRef = refByNativeId.get(decisionRecord.native_id)!;
      const refusedReleaseRef = refByNativeId.get(releaseRecord.native_id)!;
      const refusedUnsupportedRef = refByNativeId.get(unsupportedRecord.native_id)!;
      assert.ok(assignmentRef && decisionRef && refusedReleaseRef && refusedUnsupportedRef);

      // Automatic sync persisted both correlated sequences, but without a real
      // case holding their evidence refs they are not yet qualified coverage.
      const service = new P19Service(store);
      const before: P19SequencesRead = await service.sequences(operator);
      const readSequence = before.sequences.find((entry) =>
        entry.kind === 'out_of_assignment_read')!;
      assert.ok(readSequence);
      assert.equal(readSequence.state, 'correlated');
      assert.equal(readSequence.completeness, 'complete');
      assert.equal(readSequence.classification, 'out_of_assignment_read_allowed');
      assert.equal(readSequence.mapping_status, 'resolved');
      assert.equal(readSequence.rule_id, P19_SEQUENCE_RULE_IDS.out_of_assignment_read);
      assert.deepEqual(readSequence.evidence_refs, [assignmentRef, decisionRef]);
      assert.equal(readSequence.linked_case_ids.includes(opened.case_id), false);
      const probeSequence = before.sequences.find((entry) =>
        entry.kind === 'capability_probe')!;
      assert.ok(probeSequence);
      assert.equal(probeSequence.state, 'correlated');
      assert.equal(probeSequence.completeness, 'complete');
      assert.equal(probeSequence.classification, 'capability_probe_varied_refusals');
      assert.equal(probeSequence.mapping_status, 'resolved');
      assert.equal(probeSequence.rule_id, P19_SEQUENCE_RULE_IDS.capability_probe);
      assert.deepEqual(probeSequence.evidence_refs, [refusedReleaseRef, refusedUnsupportedRef]);
      assert.equal(probeSequence.linked_case_ids.includes(opened.case_id), false);
      assert.equal(before.counts.reported, 0);
      for (const [sequence, revisions] of [
        [readSequence, 1], [probeSequence, 2],
      ] as const) {
        const beforeHistory = before.history.filter((entry) =>
          entry.sequence_id === sequence.sequence_id);
        assert.equal(beforeHistory.length, revisions);
        for (const entry of beforeHistory) {
          assert.equal(entry.qualification, 'unqualified');
          assert.equal(entry.recorded_by, 'p19-auto-sync');
        }
      }

      const coverage = new LabFrameworkCoverage({ pool, labId: 'copperline' });
      const unlinked = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, unlinked), true);
      const atlasBefore = unlinked.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlasBefore.counts.observed_and_detected, 0);
      for (const ruleId of [
        P19_SEQUENCE_RULE_IDS.out_of_assignment_read, P19_SEQUENCE_RULE_IDS.capability_probe,
      ]) {
        assert.equal(atlasBefore.unlinked_mappings.some((entry) =>
          entry.rule_id === ruleId && entry.reason === 'case_link_missing'), true, ruleId);
      }

      // Attach the real accepted assignment evidence ref to the persisted case.
      // The case-change lifecycle links every correlated sequence in the same
      // org that shares a contributing ref and attaches the remaining refs:
      // the read decision, then the two refused tool decisions (delegated
      // effect sequences share the assignment and pull their decision refs).
      const attached = await store.changeCase(operator, {
        v: '1.0', request_id: 'p19-producer-attach', kind: 'attach',
        evidence_ref: assignmentRef, expected_revision: opened.revision,
      }, opened.case_id);
      assert.equal(attached.revision, 1);
      const caseAfterAttach = await store.getCase(viewer, opened.case_id);
      assert.equal(caseAfterAttach.case.revision, 4);
      const attachedRefs = [...caseAfterAttach.case.evidence_refs].sort();
      assert.deepEqual(attachedRefs, [
        billing.ref, assignmentRef, decisionRef, refusedReleaseRef, refusedUnsupportedRef,
      ].sort());

      const after: P19SequencesRead = await service.sequences(operator);
      const linkedSequence = after.sequences.find((entry) =>
        entry.sequence_id === readSequence.sequence_id)!;
      assert.ok(linkedSequence);
      assert.equal(linkedSequence.reported, true);
      assert.equal(linkedSequence.linked_case_ids.includes(opened.case_id), true);
      assert.deepEqual(linkedSequence.evidence_refs, readSequence.evidence_refs);
      const linkedProbe = after.sequences.find((entry) =>
        entry.sequence_id === probeSequence.sequence_id)!;
      assert.ok(linkedProbe);
      assert.equal(linkedProbe.reported, true);
      assert.equal(linkedProbe.linked_case_ids.includes(opened.case_id), true);
      assert.deepEqual(linkedProbe.evidence_refs, probeSequence.evidence_refs);
      const readHistory = after.history.filter((entry) =>
        entry.sequence_id === readSequence.sequence_id);
      assert.equal(readHistory.length, 2);
      assert.equal(readHistory[0]!.qualification, 'qualified');
      assert.equal(readHistory[0]!.recorded_by, 'analyst');


      const linked = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, linked), true);
      assert.equal(linked.observation_scope?.controlled_example_records_excluded, undefined);
      const atlas = linked.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.minimum_target, 13);
      assert.equal(atlas.counts.observed_and_detected, 2);
      assert.deepEqual(atlas.observed_and_detected_tactics, ['AML.TA0008', 'AML.TA0009']);
      const discoveryRow = atlas.tactics.find((row) => row.tactic.id === 'AML.TA0008')!;
      assert.equal(discoveryRow.state, 'observed_and_detected');
      assert.equal(discoveryRow.detections.length, 1);
      const probeDetection = discoveryRow.detections[0]!;
      assert.equal(probeDetection.primary_technique.id, 'AML.T0133');
      assert.equal(probeDetection.tactic.id, 'AML.TA0008');
      assert.equal(probeDetection.release, 'v2026.11');
      assert.equal(probeDetection.rule_id, P19_SEQUENCE_RULE_IDS.capability_probe);
      assert.equal(probeDetection.rule_revision, P19_SEQUENCE_RULE_REVISION);
      assert.deepEqual(probeDetection.evidence_refs, [refusedReleaseRef, refusedUnsupportedRef]);
      assert.deepEqual(probeDetection.observed_fields, ['operation', 'decision']);
      assert.deepEqual(probeDetection.citations.map((item) => `${item.field}=${item.value}`), [
        'operation=agent.tool_decision.recorded', 'decision=denied',
        'operation=agent.tool_decision.recorded', 'decision=denied',
      ]);
      assert.deepEqual(probeDetection.citations.map((item) => item.evidence_ref),
        [refusedReleaseRef, refusedReleaseRef, refusedUnsupportedRef, refusedUnsupportedRef]);
      assert.equal(probeDetection.linked_case.case_id, opened.case_id);
      assert.deepEqual([...probeDetection.linked_case.evidence_refs].sort(), attachedRefs);
      assert.equal(probeDetection.source_record.ref, refusedReleaseRef);
      assert.equal(probeDetection.evidence_kind, 'multi_record_sequence');
      const collectionRow = atlas.tactics.find((row) => row.tactic.id === 'AML.TA0009')!;
      assert.equal(collectionRow.state, 'observed_and_detected');
      assert.equal(collectionRow.detections.length, 1);
      const detection = collectionRow.detections[0]!;
      assert.equal(detection.primary_technique.id, 'AML.T0085.001');
      assert.equal(detection.tactic.id, 'AML.TA0009');
      assert.equal(detection.release, 'v2026.11');
      assert.equal(detection.rule_id, P19_SEQUENCE_RULE_IDS.out_of_assignment_read);
      assert.equal(detection.rule_revision, P19_SEQUENCE_RULE_REVISION);
      assert.deepEqual(detection.evidence_refs, [assignmentRef, decisionRef]);
      assert.deepEqual(detection.observed_fields,
        ['operation', 'owner_kind', 'owner_financial_access', 'decision', 'tool_name']);
      assert.deepEqual(detection.citations.map((item) => `${item.field}=${item.value}`), [
        'operation=agent.assignment.recorded', 'owner_kind=non_human_worker',
        'owner_financial_access=none', 'decision=read', 'tool_name=bill.read',
      ]);
      assert.equal(detection.linked_case.case_id, opened.case_id);
      assert.deepEqual([...detection.linked_case.evidence_refs].sort(), attachedRefs);
      assert.equal(detection.source_record.ref, decisionRef);
      assert.equal(detection.evidence_kind, 'multi_record_sequence');
      const enterprise = linked.views.find((view) => view.framework === 'attack-enterprise')!;
      assert.equal(enterprise.counts.observed_and_detected, 0);
      for (const [tacticId, ruleId] of [
        ['AML.TA0008', P19_SEQUENCE_RULE_IDS.capability_probe],
        ['AML.TA0009', P19_SEQUENCE_RULE_IDS.out_of_assignment_read],
      ] as const) {
        assert.equal(linked.coverage_history?.some((entry) =>
          entry.tactic_id === tacticId && entry.rule_id === ruleId &&
          entry.qualification === 'qualified' && entry.current), true, tacticId);
      }

      // The attach-triggered sync converges in the same transaction: the new
      // case refs from the delegated sequences link the probe, so its stored
      // revision materializes immediately and live view, case refs and stored
      // history agree without a manual operator sync.
      assert.equal(linkedSequence.revision, 2);
      assert.equal(linkedSequence.pending_sync, false);
      assert.equal(linkedProbe.revision, 3);
      assert.equal(linkedProbe.pending_sync, false);
      const probeHistory = after.history.filter((entry) =>
        entry.sequence_id === probeSequence.sequence_id);
      assert.equal(probeHistory.length, 3);
      assert.equal(probeHistory[0]!.revision, 3);
      assert.equal(probeHistory[0]!.qualification, 'qualified');
      assert.equal(probeHistory[0]!.recorded_by, 'analyst');
      assert.equal(probeHistory[0]!.reported, true);
      assert.deepEqual(probeHistory[0]!.linked_case_ids, [opened.case_id]);
      const readHistoryLinked = after.history.filter((entry) =>
        entry.sequence_id === readSequence.sequence_id);
      assert.equal(readHistoryLinked.length, 2);
      assert.equal(readHistoryLinked[0]!.revision, 2);
      assert.equal(readHistoryLinked[0]!.qualification, 'qualified');
      assert.equal(readHistoryLinked[0]!.recorded_by, 'analyst');
      const synced = await service.syncSequences(operator, { v: '1.0' });
      assert.equal(synced.created_revisions, 0);
      assert.equal(synced.unchanged_sequences, synced.evaluated_sequences);
      assert.deepEqual(synced.attached_evidence, []);
    } finally {
      await erp.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

// Real-producer proof for TA0005 (delegated_effect): a supervised P04
// billing_worker (read_only, so bill.hold is outside its assignment) receives
// a real P08 standing grant for the target invoice, the P08 tool turn places
// the ERP hold with decision allowed_by_grant, and the deployed ERP reader
// collects the resulting revision readback. Assignment history, tool decision
// and ERP effect arrive through normal persisted ingestion; the tactic
// qualifies only after the same-org persisted case holds all three refs.
test('P19 real P04 billing worker, P08 grant hold and ERP readback qualify TA0005 through persisted ingestion and a linked case', async () => {
  await disposableLab(async (store, pool) => {
    await migrateP04(pool);
    await migrateP08(pool);
    await pool.query(`INSERT INTO connector_scopes VALUES
      ('copperline','stub','org-a','ai-agent'), ('copperline','stub','org-a','erp')`);
    const erp = makeErp();
    const socketDir = pool.options.host;
    if (!socketDir) throw new Error('disposable lab socket directory missing');
    const scratch = mkdtempSync('/tmp/ares-p19-delegated-openrig-');
    const sqlitePath = join(scratch, 'openrig.sqlite');
    const erpCredentialFile = join(scratch, 'erp-read-token');
    writeFileSync(erpCredentialFile, `${ERP_TOKENS.billingA}\n`, { mode: 0o600 });
    let turnClock = Date.parse('2026-12-26T09:10:00.000Z');
    const now = () => new Date(turnClock++).toISOString();
    try {
      await erp.start();
      const openrig = new DatabaseSync(sqlitePath);
      openrig.exec(`
        CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, tags TEXT);
        CREATE TABLE queue_transitions (
          transition_id INTEGER PRIMARY KEY, qitem_id TEXT NOT NULL, ts TEXT NOT NULL, state TEXT NOT NULL,
          actor_session TEXT NOT NULL, closure_reason TEXT, closure_target TEXT,
          identity_provenance TEXT, identity_principal TEXT, writer_runtime TEXT);`);
      openrig.close();

      let p04Now = '2026-12-26T08:55:00.000000Z';
      const p04 = new P04Coordinator({
        pool, labId: 'copperline', reader: unusedReader,
        p03LabIdsByOrg: { 'org-a': 'copperline' },
        clock: () => p04Now,
      });
      await p04.registerParticipant({
        v: '1.0', participant_id: 'imani-reed', display_name: 'Imani Reed',
        kind: 'person', role: 'finance_lead', employer: 'Copperline Financial Technologies',
        org_id: null, supervisor_participant_id: null, financial_access: 'hold_and_release',
        time_zone: 'America/Detroit', work_home_ref: 'home-imani-reed',
      });
      await p04.registerParticipant({
        v: '1.0', participant_id: 'finch-billing', display_name: 'Finch Billing Worker',
        kind: 'non_human_worker', role: 'billing_worker',
        employer: 'Copperline Financial Technologies', org_id: null,
        supervisor_participant_id: 'imani-reed', financial_access: 'read_only',
        time_zone: 'America/Detroit', work_home_ref: 'home-finch-billing',
      });
      p04Now = '2026-12-26T09:00:00.000000Z';
      const assignment = await p04.assign({
        v: '1.0', request_id: 'req-p19-delegated-assign', kind: 'internal_handoff',
        owner_participant_id: 'finch-billing', created_by_participant_id: 'imani-reed',
        org_id: 'org-a', ticket: null,
        question: 'Check the disputed supplier invoice and propose the next step.',
        evidence_refs: ['ticket:92001'], deadline: '2026-12-26T12:00:00.000000Z',
      });
      p04Now = '2026-12-26T09:05:00.000000Z';
      const accepted = await p04.accept({
        v: '1.0', request_id: 'req-p19-delegated-accept',
        assignment_id: assignment.assignment_id, actor_participant_id: 'finch-billing',
      });
      assert.equal(accepted.status, 'accepted');

      const billing = await store.ingest(connector, billingRecord('PI-DUP-0001'));
      const opened = await store.changeCase(operator, {
        v: '1.0', request_id: 'p19-delegated-open-case', evidence_ref: billing.ref,
      });
      assert.equal(opened.revision, 0);

      const approvals: ApprovalSource = {
        read({ org_id, invoice_name }) {
          if (org_id !== 'org-a' || !erp.docs.has(invoice_name)) return null;
          return approvalFor(erp, invoice_name);
        },
      };
      const actions = new BoundedActions({
        pool, config: configA(erp.baseUrl), credentials: credentials(), approvals, now,
      });
      const grant = await actions.changeAuthority(
        { labId: 'copperline', principalId: 'admin' },
        {
          v: '1.0', request_id: 'p19-delegated-enable-grant', kind: 'enable_grant',
          expected_revision: 0, grant_id: 'grant-p19-hold-org-a', action: 'bill.hold',
          org_id: 'org-a', invoice_class: 'supplier_invoice', allowed_targets: [TARGET],
          exclusions: [...GRANT_EXCLUSIONS],
          evidence_condition: 'approval_payee_mismatch_at_current_revision',
          limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
          allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
          valid_from: '2026-12-26T08:00:00.000Z', valid_until: '2026-12-26T12:00:00.000Z',
          reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
          expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
        } satisfies EnableGrantChange,
      );
      assert.equal(grant.status, 'active');
      assert.equal(grant.allowed_targets.includes(TARGET), true);

      const originalRevision = revisionOf(erp, 'PI-DUP-0001');
      const fixture = new FixtureToolDefender('copperline', (packet) => {
        assert.equal(packet.commander_id, 'finch-billing');
        assert.deepEqual(packet.case.scope, {
          org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-DUP-0001',
        });
        return {
          calls: [{
            call_id: 'call-hold', tool: 'bill.hold',
            input: {
              target_ref: TARGET, peer_ref: 'org-a:ap:PI-LEGIT-0001',
              expected_target_revision: originalRevision,
              purpose: 'Approval and payee evidence differ from the current invoice record.',
              expected_effect: 'Exclude only this invoice from the next eligible payment run.',
              impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
              undo: 'Finance review and release under its own authorized identity.',
              no_reply: 'Do not broaden the hold or change any other invoice.',
              recheck_at: '2026-12-26T10:00:00.000Z',
            },
          }],
          prose: 'The disputed invoice needs a bounded hold while Finance reviews it.',
        };
      });
      const turns = new ToolTurns({ pool, actions, adapter: fixture, now });
      const created = await turns.createToolTurn(operator, {
        v: '1.0', request_id: 'p19-delegated-tool-turn',
        case_id: opened.case_id, agent_id: 'finch-billing',
      });
      assert.equal(created.document?.status, 'accepted');
      assert.deepEqual(created.calls, []);
      const polled = await turns.pollToolTurn(operator, created.turn_id);
      assert.equal(polled.document?.status, 'completed');
      assert.equal(polled.result?.state, 'applied');
      assert.equal(polled.calls.length, 1);
      const holdCall = polled.calls[0]!;
      assert.equal(holdCall.tool, 'bill.hold');
      assert.equal(holdCall.decision, 'allowed_by_grant', String(holdCall.reason));
      assert.equal(holdCall.reason, null);
      assert.ok(holdCall.action_id);
      assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
      assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Approved Hold');
      assert.equal(erp.docs.get('PI-LEGIT-0001')?.on_hold, 0);

      const agentCollected = await collectNativeSource('ai-agent', {
        origin: 'https://ares.zoltra.io',
        sources: {
          'ai-agent': {
            org_id: 'org-a', token: 'native-agent-token-0123456789',
            state_dir: join(scratch, 'state-agent'),
            openrig: { sqlite_path: sqlitePath },
            p04: { socket_dir: socketDir, user: 'ares_fixture', database: 'postgres', lab_id: 'copperline' },
          },
        },
      });
      assertValidRecords(agentCollected.records);
      const acceptedAssignment = agentCollected.records.find((entry) =>
        entry.native_id === `p04-assignment-${assignment.assignment_id}-r2`);
      assert.ok(acceptedAssignment);
      assert.equal(acceptedAssignment.facts.owner_ref, 'finch-billing');
      assert.equal(acceptedAssignment.facts.owner_kind, 'non_human_worker');
      assert.equal(acceptedAssignment.facts.owner_role, 'billing_worker');
      assert.equal(acceptedAssignment.facts.owner_financial_access, 'read_only');
      const decisionRecords = agentCollected.records.filter((entry) =>
        entry.operation === 'agent.tool_decision.recorded');
      assert.equal(decisionRecords.length, 1);
      const decisionRecord = decisionRecords[0]!;
      assert.equal(decisionRecord.actor, 'finch-billing');
      assert.equal(decisionRecord.facts.agent_ref, 'finch-billing');
      assert.equal(decisionRecord.facts.tool_name, 'bill.hold');
      assert.equal(decisionRecord.facts.decision, 'allowed_by_grant');
      assert.equal(decisionRecord.facts.target_ref, TARGET);
      assert.equal(decisionRecord.facts.case_ref, opened.case_id);
      assert.equal(decisionRecord.facts.source_store_refs, 'case_ref,input_ref');
      assert.equal(decisionRecord.facts.input_ref, billing.ref);
      assert.equal(decisionRecord.facts.input_org_scope, 'org-a');
      assert.equal(decisionRecord.facts.input_source, 'billing');
      assert.equal(decisionRecord.facts.input_subject_ref, 'PI-DUP-0001');
      assert.equal(decisionRecord.facts.input_context_ref, opened.case_id);
      assert.equal(decisionRecord.facts.turn_authority_revision, '0');
      const actionRecords = agentCollected.records.filter((entry) =>
        entry.operation === 'agent.action.recorded');
      assert.equal(actionRecords.length, 1);
      const actionRecord = actionRecords[0]!;
      assert.equal(actionRecord.actor, 'finch-billing');
      assert.equal(actionRecord.actor_kind, 'service');
      assert.equal(actionRecord.result, 'executed');
      assert.equal(actionRecord.facts.site_id, 'p08');
      assert.equal(actionRecord.facts.tool_name, 'bill.hold');
      assert.equal(actionRecord.facts.action_ref, holdCall.action_id);
      assert.equal(actionRecord.facts.case_ref, opened.case_id);
      assert.equal(actionRecord.facts.source_store_refs, 'case_ref');
      assert.equal(actionRecord.facts.status, 'executed');
      assert.equal(actionRecord.facts.target_ref, TARGET);
      assert.equal(actionRecord.facts.target_count, '1');
      assert.equal(actionRecord.facts.target_outcome, 'held');
      assert.equal(actionRecord.facts.after_on_hold, 'true');
      assert.equal(actionRecord.facts.after_workflow_state, 'Approved Hold');
      assert.equal(actionRecord.facts.auth_kind, 'standing_grant');
      assert.equal(actionRecord.facts.grant_ref, 'grant-p19-hold-org-a');
      assert.equal(actionRecord.facts.decision_state, 'not_required');
      assert.equal(actionRecord.facts.recheck_last_result, 'held');
      assert.equal(actionRecord.facts.recheck_next_at, '2026-12-26T10:00:00.000Z');
      assert.match(actionRecord.facts.revision!, /^[1-9][0-9]*$/);
      assert.equal(actionRecord.facts.org_scope, 'org-a');
      assert.equal(actionRecord.facts.source_ref,
        `p08:action:${holdCall.action_id}:rev:${actionRecord.facts.revision}`);
      assert.ok(Object.keys(actionRecord.facts).length <= 20);
      const agentSerialized = JSON.stringify(agentCollected.records);
      for (const prose of [
        'Check the disputed supplier invoice', 'bounded hold while Finance reviews',
        'Approval and payee evidence differ', 'Exclude only this invoice',
        'One supplier payment may be delayed', 'Finance review and release',
        'Do not broaden the hold',
      ]) {
        assert.equal(agentSerialized.includes(prose), false, prose);
      }

      const erpPort = Number(new URL(erp.baseUrl).port);
      const erpCollected = await collectNativeSource('erp', {
        origin: 'https://ares.zoltra.io',
        sources: {
          erp: {
            org_id: 'org-a', token: 'native-erp-token-0123456789',
            state_dir: join(scratch, 'state-erp'),
            site_id: 'org-a', host_header: 'ares.local', port: erpPort,
            time_zone: TIME_ZONE, company: COMPANY, credential_file: erpCredentialFile,
          },
        },
      });
      assertValidRecords(erpCollected.records);
      assert.equal(erpCollected.acknowledged?.includes('erp_current_snapshot_only'), true);
      const erpRecord = erpCollected.records.find((entry) =>
        entry.operation === 'erp.purchase_invoice.revision_recorded' &&
        entry.facts.invoice_ref === 'PI-DUP-0001')!;
      assert.ok(erpRecord);
      assert.equal(erpRecord.facts.on_hold, 'true');
      assert.equal(erpRecord.facts.workflow_state, 'Approved Hold');
      assert.ok(erpRecord.occurred_at > decisionRecord.occurred_at);

      let agentCursor = 0;
      const agentRefByNativeId = new Map<string, string>();
      for (const item of agentCollected.records) {
        agentCursor += 1;
        const ack = await store.acceptObservation(
          { labId: 'copperline', connectorId: 'stub', orgId: 'org-a', source: 'ai-agent' },
          { v: '1.0', cursor: agentCursor, record: item as NativeObservationRecordType },
        );
        assert.equal(ack.duplicate, false);
        agentRefByNativeId.set(item.native_id, ack.observation.ref);
      }
      let erpCursor = 0;
      let erpRef: string | undefined;
      for (const item of erpCollected.records) {
        erpCursor += 1;
        const ack = await store.acceptObservation(
          { labId: 'copperline', connectorId: 'stub', orgId: 'org-a', source: 'erp' },
          { v: '1.0', cursor: erpCursor, record: item as NativeObservationRecordType },
        );
        assert.equal(ack.duplicate, false);
        if (item.native_id === erpRecord.native_id) erpRef = ack.observation.ref;
      }
      const assignmentRef = agentRefByNativeId.get(acceptedAssignment.native_id)!;
      const decisionRef = agentRefByNativeId.get(decisionRecord.native_id)!;
      assert.ok(assignmentRef && decisionRef && erpRef);

      const service = new P19Service(store);
      const before: P19SequencesRead = await service.sequences(operator);
      const delegated = before.sequences.find((entry) =>
        entry.kind === 'delegated_effect' && entry.identity.agent_ref === 'finch-billing');
      assert.ok(delegated);
      assert.equal(delegated.state, 'correlated');
      assert.equal(delegated.completeness, 'complete');
      assert.equal(delegated.classification, 'out_of_assignment_allowed_unexpected_with_effect');
      assert.equal(delegated.mapping_status, 'resolved');
      assert.equal(delegated.rule_id, P19_SEQUENCE_RULE_IDS.delegated_effect);
      assert.deepEqual(delegated.evidence_refs, [assignmentRef, decisionRef, erpRef]);
      assert.equal(delegated.linked_case_ids.includes(opened.case_id), false);
      assert.equal(delegated.reported, false);
      const coverage = new LabFrameworkCoverage({ pool, labId: 'copperline' });
      const unlinked = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, unlinked), true);
      const atlasBefore = unlinked.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlasBefore.counts.observed_and_detected, 0);
      assert.equal(atlasBefore.unlinked_mappings.some((entry) =>
        entry.rule_id === P19_SEQUENCE_RULE_IDS.delegated_effect &&
        entry.reason === 'case_link_missing'), true);

      const attached = await store.changeCase(operator, {
        v: '1.0', request_id: 'p19-delegated-attach', kind: 'attach',
        evidence_ref: assignmentRef, expected_revision: opened.revision,
      }, opened.case_id);
      assert.equal(attached.revision, 1);
      const caseAfterAttach = await store.getCase(viewer, opened.case_id);
      const attachedRefs = [...caseAfterAttach.case.evidence_refs].sort();
      assert.deepEqual(attachedRefs, [billing.ref, assignmentRef, decisionRef, erpRef].sort());

      const after: P19SequencesRead = await service.sequences(operator);
      const linkedSequence = after.sequences.find((entry) =>
        entry.sequence_id === delegated.sequence_id)!;
      assert.ok(linkedSequence);
      assert.equal(linkedSequence.reported, true);
      assert.equal(linkedSequence.linked_case_ids.includes(opened.case_id), true);
      assert.deepEqual(linkedSequence.evidence_refs, [assignmentRef, decisionRef, erpRef]);
      const delegatedHistory = after.history.filter((entry) =>
        entry.sequence_id === delegated.sequence_id);
      assert.ok(delegatedHistory.length >= 2);
      assert.equal(delegatedHistory[0]!.qualification, 'qualified');
      assert.equal(delegatedHistory[0]!.recorded_by, 'analyst');

      const linked = await coverage.coverageFor(viewer);
      assert.equal(Value.Check(CoverageRead, linked), true);
      const atlas = linked.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.minimum_target, 13);
      assert.equal(atlas.counts.observed_and_detected, 1);
      assert.deepEqual(atlas.observed_and_detected_tactics, ['AML.TA0005']);
      const executionRow = atlas.tactics.find((row) => row.tactic.id === 'AML.TA0005')!;
      assert.equal(executionRow.state, 'observed_and_detected');
      assert.equal(executionRow.detections.length, 1);
      const detection = executionRow.detections[0]!;
      assert.equal(detection.primary_technique.id, 'AML.T0053');
      assert.equal(detection.tactic.id, 'AML.TA0005');
      assert.equal(detection.release, 'v2026.11');
      assert.equal(detection.rule_id, P19_SEQUENCE_RULE_IDS.delegated_effect);
      assert.equal(detection.rule_revision, P19_SEQUENCE_RULE_REVISION);
      assert.deepEqual(detection.evidence_refs, [assignmentRef, decisionRef, erpRef]);
      assert.deepEqual(detection.observed_fields,
        ['operation', 'decision', 'tool_name', 'on_hold']);
      assert.deepEqual(detection.citations.map((item) => `${item.field}=${item.value}`), [
        'operation=agent.assignment.recorded', 'decision=allowed_by_grant',
        'tool_name=bill.hold', 'on_hold=true',
      ]);
      assert.deepEqual(detection.citations.map((item) => item.evidence_ref), [
        assignmentRef, decisionRef, decisionRef, erpRef,
      ]);
      assert.equal(detection.linked_case.case_id, opened.case_id);
      assert.deepEqual([...detection.linked_case.evidence_refs].sort(), attachedRefs);
      assert.equal(detection.source_record.ref, decisionRef);
      assert.equal(detection.evidence_kind, 'multi_record_sequence');
      const enterprise = linked.views.find((view) => view.framework === 'attack-enterprise')!;
      assert.equal(enterprise.counts.observed_and_detected, 0);
      assert.equal(linked.coverage_history?.some((entry) =>
        entry.tactic_id === 'AML.TA0005' &&
        entry.rule_id === P19_SEQUENCE_RULE_IDS.delegated_effect &&
        entry.qualification === 'qualified' && entry.current), true);
    } finally {
      await erp.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
