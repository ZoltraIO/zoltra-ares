import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { chmod, mkdtemp, readFile, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import {
  NativeObservationRecord as NativeObservationSchema,
  type ConnectorAck, type ConnectorUpload, type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import {
  mapErpIdentity, mapErpInvoices, mapMailEnvelopes, mapOpenRigTransitions, mapP04Steps,
  mapSettlement, mapZammadIdentity, mapZammadTickets, obligationOwners, participantKinds,
  sortNativeStream, syncAndReportRead, syncNativeStream,
  type MailEnvelopeRaw, type NativeReadClient, type NativeUploadClient,
} from '../../apps/connector/native-sensors.js';
import { collectNativeSource, loadNativeConfig, type NativeConfig } from '../../apps/connector/native-sources.js';
import { readCheckpoint } from '../../apps/connector/local.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import { Store } from '../../packages/core/store.js';

function assertValid(records: readonly NativeObservationRecord[]) {
  for (const record of records) {
    assert.ok(Value.Check(NativeObservationSchema, record), JSON.stringify(record));
    assert.equal(record.record_kind, 'native_observation');
    assert.ok(record.native_id.length <= 80);
    assert.ok(record.subject.native_invoice_id.length <= 80);
    assert.ok(Object.keys(record.facts).length <= 20);
    if (record.actor === null) assert.equal(record.actor_kind, 'unknown');
    else assert.notEqual(record.actor_kind, 'unknown');
  }
}

test('native ERP mapper emits one redacted record per invoice revision with stable ids', () => {
  const rows = [
    {
      name: 'ACC-PINV-2026-00002', company: 'Copperline Northbank', currency: 'USD', status: 'Unpaid',
      docstatus: 1, workflow_state: 'Approved Hold', on_hold: 1, grand_total: 240.5,
      outstanding_amount: 240.5, is_paid: 0, modified: '2026-12-23 07:56:28.518672',
      modified_by: 'p03.finance@org-a.ares.test', owner: 'Administrator', bill_no: 'P11-SYN-TARGET-0001',
      supplier: 'Northbank Studio', body: 'must not appear',
    },
    {
      name: 'ACC-PINV-2026-00001', company: 'Copperline Northbank', currency: 'USD', status: 'Unpaid',
      docstatus: 1, workflow_state: 'Pending Hold Review', on_hold: 0, grand_total: 210,
      outstanding_amount: 210, is_paid: 0, modified: '2026-12-23 00:33:59.909136',
      modified_by: 'Administrator', owner: 'Administrator', bill_no: 'SYN-IDENTICAL-0001',
    },
    {
      name: 'ACC-PINV-2026-00001', company: 'Copperline Northbank', currency: 'USD', status: 'Paid',
      docstatus: 1, workflow_state: 'Approved Hold', on_hold: 1, grand_total: 210,
      outstanding_amount: 0, is_paid: 1, modified: '2026-12-23 01:00:00.000000',
      modified_by: 'Administrator', owner: 'Administrator', bill_no: 'SYN-IDENTICAL-0001',
    },
    {
      name: 'ACC-OTHER-ORG-999', company: 'Other Org', currency: 'USD', status: 'Unpaid',
      docstatus: 1, workflow_state: 'Pending', on_hold: 0, grand_total: 999,
      outstanding_amount: 999, is_paid: 0, modified: '2026-12-23 00:33:59.909136',
      modified_by: 'Administrator',
    },
  ];
  const records = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', rows);
  assertValid(records);
  assert.equal(records.length, 3);
  const first = records.find((record) => record.facts.invoice_ref === 'ACC-PINV-2026-00001'
    && record.facts.invoice_revision === '1')!;
  const second = records.find((record) => record.facts.invoice_revision === '2'
    && record.facts.invoice_ref === 'ACC-PINV-2026-00001')!;
  assert.ok(first && second);
  assert.equal(first.subject.org_id, 'org-a');
  assert.equal(first.subject.source, 'erp');
  assert.equal(first.subject.native_invoice_id, 'ACC-PINV-2026-00001');
  assert.equal(first.operation, 'erp.purchase_invoice.revision_recorded');
  assert.equal(first.result, 'observed');
  assert.equal(first.actor, 'erp-user-Administrator');
  assert.equal(first.actor_kind, 'service');
  assert.equal(first.occurred_at, '2026-12-23T00:33:59.909Z');
  assert.equal(first.facts.site_id, 'erp-a');
  assert.equal(first.facts.amount_minor, '21000');
  assert.equal(first.facts.on_hold, 'false');
  assert.equal(first.facts.workflow_state, 'Pending Hold Review');
  assert.equal(first.facts.bill_ref, 'SYN-IDENTICAL-0001');
  assert.equal(first.facts.source_ref, 'erp-a:purchase_invoice:ACC-PINV-2026-00001:modified:2026-12-23 00:33:59.909136');
  assert.equal(first.facts.actor_ref, 'Administrator');
  assert.equal(second.facts.amount_minor, '21000');
  assert.equal(second.facts.is_paid, 'true');
  assert.notEqual(second.native_id, first.native_id);
  const target = records.find((record) => record.facts.invoice_ref === 'ACC-PINV-2026-00002')!;
  assert.equal(target.actor, 'erp-user-p03-finance-org-a-ares-test');
  assert.equal(target.actor_kind, 'human');
  assert.equal(target.facts.amount_minor, '24050');
  assert.equal(target.facts.on_hold, 'true');
  assert.match(target.occurred_at, /^2026-12-23T07:56:28\.518Z$/);
  assert.equal(JSON.stringify(records).includes('must not appear'), false);
  // Unchanged source rows always produce the same ids.
  const replay = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', rows);
  assert.deepEqual(replay.map((record) => record.native_id), records.map((record) => record.native_id));
});

test('native identity mappers record current rights without inventing role deltas or sessions', () => {
  const zammad = mapZammadIdentity('org-a', 2, 3, [
    { id: 3, organization_id: null, role_ids: [2], active: true, updated_at: '2026-12-23T00:30:57.100Z' },
    { id: 4, organization_id: 2, role_ids: [3], active: true, updated_at: '2026-12-23T00:30:57.200Z' },
    { id: 6, organization_id: 3, role_ids: [3], active: true, updated_at: '2026-12-23T00:30:57.300Z' },
  ], [{ id: 2, name: 'Agent' }, { id: 3, name: 'Customer' }]);
  assertValid(zammad);
  assert.equal(zammad.length, 2);
  const agent = zammad.find((record) => record.facts.account_ref === 'zammad-user-3')!;
  assert.equal(agent.actor, null);
  assert.equal(agent.actor_kind, 'unknown');
  assert.equal(agent.facts.role_names, 'Agent');
  assert.equal(agent.facts.organization_scope, 'staff');
  assert.equal(agent.facts.prior_state, 'missing');
  assert.equal(agent.facts.session_state, 'unknown');
  assert.equal(agent.operation, 'identity.zammad.account_snapshot');
  const customer = zammad.find((record) => record.facts.account_ref === 'zammad-user-4')!;
  assert.equal(customer.facts.role_names, 'Customer');
  assert.equal(customer.facts.organization_scope, 'org-a');
  assert.equal(customer.facts.active, 'true');
  assert.equal(zammad.some((record) => record.facts.account_ref === 'zammad-user-6'), false);
  const changed = mapZammadIdentity('org-a', 2, 3, [
    { id: 4, organization_id: 2, role_ids: [3, 2], active: true, updated_at: '2026-12-23T00:40:00.000Z' },
  ], [{ id: 2, name: 'Agent' }, { id: 3, name: 'Customer' }]);
  assert.notEqual(changed[0]!.native_id, customer.native_id);
  assert.equal(changed[0]!.facts.role_names, 'Agent,Customer');

  const erp = mapErpIdentity('org-a', 'Europe/London', [
    { name: 'p03.billing@org-a.ares.test', creation: '2026-12-23 00:33:57.286132', modified: '2026-12-23 00:33:57.456144' },
    { name: 'p03.finance@org-a.ares.test', creation: '2026-12-23 00:33:57.546053', modified: '2026-12-23 00:33:57.718922' },
  ], { name: 'p03.billing@org-a.ares.test', enabled: 1 });
  assertValid(erp);
  assert.equal(erp.length, 2);
  const billing = erp.find((record) => record.facts.account_ref === 'erpnext-user-p03-billing-org-a-ares-test')!;
  const finance = erp.find((record) => record.facts.account_ref === 'erpnext-user-p03-finance-org-a-ares-test')!;
  assert.equal(billing.facts.enabled_state, 'enabled');
  assert.equal(finance.facts.enabled_state, 'unknown');
  assert.equal(billing.facts.role_state, 'not_visible');
  assert.equal(billing.facts.session_state, 'unknown');
  assert.equal(billing.facts.prior_state, 'missing');
  assert.equal(billing.actor, null);
  assert.equal(billing.actor_kind, 'unknown');
});

test('native ticketing mapper records public articles only and excludes internal notes and bodies', () => {
  const tickets = [
    { id: 2, number: 78002, organization_id: 2, state_id: 2 },
    { id: 3, number: 78003, organization_id: 2, state: 'open' },
    { id: 4, number: 78004, organization_id: 3, state_id: 2 },
  ];
  const articles = new Map<number, Array<{
    id: number; sender?: string; internal?: boolean; created_by_id?: number; created_at?: string; body?: string;
  }>>([
    [2, [
      { id: 2, sender: 'Customer', internal: false, created_by_id: 4, created_at: '2026-12-23T00:22:00.886Z', body: 'secret body one' },
      { id: 3, sender: 'Agent', internal: true, created_by_id: 3, created_at: '2026-12-23T00:25:00.000Z', body: 'internal note' },
      { id: 6, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T00:51:55.279Z', body: 'public reply' },
    ]],
    [3, [
      { id: 4, sender: 'Customer', internal: false, created_by_id: 5, created_at: '2026-12-23T00:38:21.934Z' },
    ]],
    [4, [
      { id: 8, sender: 'Customer', internal: false, created_by_id: 6, created_at: '2026-12-23T00:59:00.458Z' },
    ]],
  ]);
  const records = mapZammadTickets('org-a', 2, tickets, articles, new Map([[2, 'open']]));
  assertValid(records);
  assert.equal(records.length, 3);
  assert.equal(records.some((record) => record.native_id.includes('article-3')), false);
  const customerArticle = records.find((record) => record.native_id === 'ticket-78002-article-2')!;
  assert.equal(customerArticle.subject.source, 'ticketing');
  assert.equal(customerArticle.subject.native_invoice_id, 'ticket-78002');
  assert.equal(customerArticle.operation, 'ticketing.ticket.article_recorded');
  assert.equal(customerArticle.result, 'public');
  assert.equal(customerArticle.actor, 'zammad-user-4');
  assert.equal(customerArticle.actor_kind, 'human');
  assert.equal(customerArticle.facts.ticket_ref, 'zammad-ticket-78002');
  assert.equal(customerArticle.facts.article_ref, 'zammad-article-2');
  assert.equal(customerArticle.facts.visibility, 'public');
  assert.equal(customerArticle.facts.sender, 'Customer');
  assert.equal(customerArticle.facts.ticket_state, 'open');
  assert.equal(customerArticle.facts.source_ref, 'zammad:ticket:2:article:2');
  assert.equal(JSON.stringify(records).includes('secret body'), false);
  assert.equal(JSON.stringify(records).includes('internal note'), false);
  assert.equal(JSON.stringify(records).includes('public reply'), false);
  assert.equal(records.some((record) => record.subject.native_invoice_id === 'ticket-78004'), false);
});

test('native agent mappers keep P04 work steps and OpenRig transitions attributed without invented delegation', () => {
  const participants = participantKinds([
    { participant_id: 'imani-reed', record: { kind: 'person', role: 'finance_lead' } },
    { participant_id: 'finch-billing', record: { kind: 'non_human_worker', role: 'billing_worker' } },
  ]);
  assert.equal(participants.get('finch-billing'), 'non_human_worker');
  const owners = obligationOwners([
    { queue_item_id: 'qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6', owner_participant_id: 'finch-billing' },
    { queue_item_id: 'qitem-unrelated', owner_participant_id: null },
  ]);
  const steps = [
    {
      subject_kind: 'responsibility', subject_id: '7b1faf55-aa5e-4b34-acf6-43eef1d5294a', revision: 1,
      operation: 'schedule', actor_participant_id: null, recorded_at: '2026-12-23 00:30:57.412+00',
      record: JSON.stringify({
        lab_id: 'lab-p04-copperline', org_id: 'org-a', title: 'Weekly invoice register review',
        source: { ref: 'copperline:invoice-cycle:org-a:weekly-register', kind: 'invoice_cycle' },
        owner_participant_id: 'finch-billing', status: 'outstanding',
      }),
    },
    {
      subject_kind: 'obligation', subject_id: '670d8364-8d6b-443e-8085-40732f8a67d6', revision: 2,
      operation: 'resolve', actor_participant_id: 'finch-billing', recorded_at: '2026-12-23 00:50:04.666+00',
      record: JSON.stringify({
        lab_id: 'lab-p04-copperline', org_id: 'org-a', title: 'Weekly invoice register review',
        source: { ref: 'copperline:invoice-cycle:org-a:weekly-register', kind: 'invoice_cycle' },
        owner_participant_id: 'finch-billing', status: 'resolved',
        queue_item_id: 'qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6',
        resolution_ref: 'review:invoice-register:org-a:2026-12-23',
      }),
    },
    {
      subject_kind: 'obligation', subject_id: '99999999-8d6b-443e-8085-40732f8a67d6', revision: 1,
      operation: 'wake', actor_participant_id: 'someone-else', recorded_at: '2026-12-23 00:40:06.977+00',
      record: JSON.stringify({ org_id: 'org-b', status: 'outstanding', title: 'Other org work' }),
    },
  ];
  const p04 = mapP04Steps('org-a', steps, participants, owners);
  assertValid(p04);
  assert.equal(p04.length, 2);
  const schedule = p04.find((record) => record.facts.operation_name === 'schedule')!;
  assert.equal(schedule.actor, null);
  assert.equal(schedule.actor_kind, 'unknown');
  assert.equal(schedule.result, 'outstanding');
  assert.equal(schedule.occurred_at, '2026-12-23T00:30:57.412Z');
  assert.equal(schedule.facts.principal_ref, 'finch-billing');
  assert.equal(schedule.facts.work_item_ref, 'p04-responsibility-7b1faf55-aa5e-4b34-acf6-43eef1d5294a');
  assert.equal(schedule.facts.source_ref, 'copperline:invoice-cycle:org-a:weekly-register');
  assert.equal(schedule.facts.tool_name, 'p04.work_step');
  const resolve = p04.find((record) => record.facts.operation_name === 'resolve')!;
  assert.equal(resolve.actor, 'finch-billing');
  assert.equal(resolve.actor_kind, 'service');
  assert.equal(resolve.result, 'resolved');
  assert.equal(resolve.subject.native_invoice_id, 'qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6');
  assert.equal(resolve.facts.resolution_ref, 'review:invoice-register:org-a:2026-12-23');
  assert.equal(JSON.stringify(p04).includes('Weekly invoice register review'), false);
  assert.equal(JSON.stringify(p04).includes('Other org work'), false);

  const transitions = [
    {
      transition_id: 13, qitem_id: 'qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6',
      ts: '2026-12-23T00:40:08.010Z', state: 'pending', actor_session: 'ares-p04-tick-to-queue@hermes-cron',
      closure_reason: null, closure_target: null, identity_provenance: 'claimed:v1',
      identity_principal: null, writer_runtime: null,
    },
    {
      transition_id: 20, qitem_id: 'qitem-20261223004719-1ac281f6490dfd8e',
      ts: '2026-12-23T00:49:01.000Z', state: 'handed-off', actor_session: 'desk-finance@copperline',
      closure_reason: 'handed_off_to', closure_target: 'desk-billing@copperline',
      identity_provenance: null, identity_principal: null, writer_runtime: null,
    },
    {
      transition_id: 7, qitem_id: 'qitem-roster-ready-ccbde2f9544d59e4b6b1',
      ts: '2026-12-23T00:36:01.149Z', state: 'done', actor_session: 'desk-support@copperline',
      closure_reason: 'no-follow-on', closure_target: null, identity_provenance: 'transport:v1',
      identity_principal: null, writer_runtime: null,
    },
  ];
  const openrig = mapOpenRigTransitions('org-a', transitions, owners,
    new Set(['qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6', 'qitem-20261223004719-1ac281f6490dfd8e']));
  assertValid(openrig);
  assert.equal(openrig.length, 2);
  assert.equal(openrig.some((record) => record.native_id === 'openrig-transition-7'), false);
  const tick = openrig.find((record) => record.native_id === 'openrig-transition-13')!;
  assert.equal(tick.operation, 'agent.queue_transition.recorded');
  assert.equal(tick.result, 'pending');
  assert.equal(tick.actor, 'openrig-ares-p04-tick-to-queue-hermes-cron');
  assert.equal(tick.actor_kind, 'service');
  assert.equal(tick.delegated_by, 'finch-billing');
  assert.equal(tick.facts.work_item_ref, 'qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6');
  assert.equal(tick.facts.source_ref, 'openrig:transition:13');
  const handoff = openrig.find((record) => record.native_id === 'openrig-transition-20')!;
  assert.equal(handoff.actor, 'openrig-desk-finance-copperline');
  assert.equal(handoff.delegated_by, undefined);
  assert.equal(handoff.result, 'handed-off');
  assert.equal(handoff.facts.closure_target, 'desk-billing@copperline');
  assert.equal(handoff.facts.identity_provenance, 'unstated');
});

test('native settlement mapper records the settled business result with cross-system references', () => {
  const payments = [
    {
      business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', org_id: 'org-a',
      amount_minor: '32100', currency: 'USD', kill_bill_payment_status: 'SUCCESS',
      formance_settlement_status: 'SETTLED', erpnext_mirror_status: 'RECONCILED',
      workflow_status: 'settled', needs_reconciliation: false, created_at: '2026-12-23T00:49:23.000Z',
    },
    {
      business_payment_ref: 'bpr-other-org', org_id: 'org-b', amount_minor: 900, currency: 'USD',
      created_at: '2026-12-23T00:49:23.000Z',
    },
  ];
  const steps = [
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '1', step: 'charge_requested',
      detail: JSON.stringify({ request_id: 'p11-live-settle-1' }), recorded_at: '2026-12-23T00:49:23.100Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '3', step: 'erp_sales_invoice_mirrored',
      detail: JSON.stringify({ name: 'ACC-SINV-2026-00001', currency: 'USD', docstatus: 1 }), recorded_at: '2026-12-23T00:49:24.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '7', step: 'payment_result',
      detail: JSON.stringify({ status: 'SUCCESS', amount_minor: 32100 }), recorded_at: '2026-12-23T00:49:25.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '9', step: 'formance_charge_posted',
      detail: JSON.stringify({ transaction_id: 1, created_by: 'p09-settlement-live' }), recorded_at: '2026-12-23T00:49:26.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '11', step: 'erp_payment_entry_posted',
      detail: JSON.stringify({ name: 'ACC-PAY-2026-00001', erp_sales_invoice: 'ACC-SINV-2026-00001' }), recorded_at: '2026-12-23T00:49:30.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '14', step: 'formance_settlement_posted',
      detail: JSON.stringify({ transaction_id: 2 }), recorded_at: '2026-12-23T00:49:35.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '16', step: 'erp_journal_entry_posted',
      detail: JSON.stringify({ name: 'ACC-JV-2026-00001' }), recorded_at: '2026-12-23T00:49:37.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: '17', step: 'settlement_completed',
      detail: JSON.stringify({ settled_at: '2026-12-23T00:49:38.291Z' }), recorded_at: '2026-12-23T00:49:38.291Z' },
    { business_payment_ref: 'bpr-other-org', seq: '1', step: 'payment_result',
      detail: JSON.stringify({ status: 'SUCCESS' }), recorded_at: '2026-12-23T00:49:25.000Z' },
  ];
  const records = mapSettlement('org-a', payments, steps);
  assertValid(records);
  assert.equal(records.length, 7);
  assert.equal(records.some((record) => record.subject.native_invoice_id === 'bpr-other-org'), false);
  assert.equal(records.some((record) => record.facts.step_ref === 'charge_requested'), false);
  const result = records.find((record) => record.facts.step_ref === 'payment_result')!;
  assert.equal(result.operation, 'settlement.payment_result');
  assert.equal(result.result, 'SUCCESS');
  assert.equal(result.subject.source, 'settlement');
  assert.equal(result.subject.native_invoice_id, 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989');
  assert.equal(result.native_id, 'settlement-bpr-9c85e4fe-624d-45f2-99b9-363f6929f989-step-7');
  assert.equal(result.facts.invoice_ref, 'ACC-SINV-2026-00001');
  assert.equal(result.facts.payment_status, 'SUCCESS');
  assert.equal(result.facts.settlement_status, 'SETTLED');
  assert.equal(result.facts.erp_mirror_status, 'RECONCILED');
  assert.equal(result.facts.amount_minor, '32100');
  assert.equal(result.facts.currency, 'USD');
  assert.equal(result.facts.journal_entry_ref, 'ACC-JV-2026-00001');
  assert.equal(result.facts.payment_entry_ref, 'ACC-PAY-2026-00001');
  assert.equal(result.facts.charge_transaction_ref, '1');
  assert.equal(result.facts.settlement_transaction_ref, '2');
  assert.equal(result.actor, null);
  assert.equal(result.actor_kind, 'unknown');
  const charge = records.find((record) => record.facts.step_ref === 'formance_charge_posted')!;
  assert.equal(charge.actor, 'p09-settlement-live');
  assert.equal(charge.actor_kind, 'service');
});

function fakeUploadClient(state: string, uploads: ConnectorUpload[]): NativeUploadClient {
  return {
    async upload(input): Promise<ConnectorAck> {
      const previous = await readCheckpoint(state);
      assert.equal(input.cursor, (previous?.accepted_cursor ?? 0) + 1);
      const observation = { ...input.record, ref: `obs-${input.cursor}`, received_at: '2026-12-23T01:00:00.000Z' };
      const ack: ConnectorAck = {
        v: '1.0', accepted_cursor: input.cursor, observation, duplicate: false,
      };
      // Mirror the local connector checkpoint so a restarted process resumes.
      await writeFile(join(state, 'accepted.json'), JSON.stringify(ack), { mode: 0o600 });
      uploads.push(input);
      return ack;
    },
  };
}

async function cleanState(state: string) {
  for (const name of await readdir(state)) await unlink(join(state, name));
  await rmdir(state);
}

test('native stream sync resumes from the durable cursor and refuses shifted history', async () => {
  const state = await mkdtemp('/tmp/ares-native-state-');
  try {
    const records = mapZammadTickets('org-a', 2,
      [{ id: 2, number: 78002, organization_id: 2, state: 'open' }],
      new Map([[2, [
        { id: 2, sender: 'Customer', internal: false, created_by_id: 4, created_at: '2026-12-23T00:22:00.886Z' },
        { id: 6, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T00:51:55.279Z' },
      ]]]));
    assertValid(records);
    assert.equal(records.length, 2);
    const uploads: ConnectorUpload[] = [];
    const client = fakeUploadClient(state, uploads);
    const first = await syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records });
    assert.deepEqual(first, { uploaded: 2, skipped: 0, changed_known: 0, cursor: 2, total: 2 });
    assert.equal((await readCheckpoint(state))?.accepted_cursor, 2);
    assert.equal((await stat(join(state, 'ledger.json'))).mode & 0o077, 0);
    const again = await syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records });
    assert.deepEqual(again, { uploaded: 0, skipped: 2, changed_known: 0, cursor: 2, total: 2 });
    assert.equal(uploads.length, 2);
    // A third article extends the stream after the accepted cursor.
    const extended = mapZammadTickets('org-a', 2,
      [{ id: 2, number: 78002, organization_id: 2, state: 'open' }],
      new Map([[2, [
        { id: 2, sender: 'Customer', internal: false, created_by_id: 4, created_at: '2026-12-23T00:22:00.886Z' },
        { id: 6, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T00:51:55.279Z' },
        { id: 11, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T07:56:31.757Z' },
      ]]]));
    const third = await syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records: extended });
    assert.deepEqual(third, { uploaded: 1, skipped: 2, changed_known: 0, cursor: 3, total: 3 });
    assert.equal(uploads[2]!.cursor, 3);
    // A shorter current snapshot (for example an ERP row moving out of the
    // list) never renumbers the stream and never replays accepted records.
    const shorter = await syncNativeStream(client, state, {
      orgId: 'org-a', source: 'ticketing', records: extended.slice(0, 2),
    });
    assert.deepEqual(shorter, { uploaded: 0, skipped: 2, changed_known: 0, cursor: 3, total: 2 });
    await assert.rejects(
      syncNativeStream(client, state, { orgId: 'org-b', source: 'ticketing', records: extended }),
      { message: 'native_stream_scope_mismatch' });
    assert.throws(() => sortNativeStream([extended[0]!, extended[0]!]),
      { message: 'native_stream_duplicate_native_id' });
  } finally {
    await cleanState(state);
  }
});

test('native ledger uploads updated ERP snapshots, late arrivals and reports in-place changes without replay', async () => {
  const erpState = await mkdtemp('/tmp/ares-native-ledger-erp-');
  const ticketState = await mkdtemp('/tmp/ares-native-ledger-ticket-');
  try {
    const client = fakeUploadClient(erpState, []);
    assert.deepEqual(await syncNativeStream(client, erpState, {
      orgId: 'org-a', source: 'erp', records: [],
      acknowledged: ['erp_current_snapshot_only', 'erp_prior_revision_history_unavailable'],
    }), { uploaded: 0, skipped: 0, changed_known: 0, cursor: 0, total: 0 });
    const invoice = (name: string, modified: string, workflow: string, revisionHint = 1) => ({
      name, company: 'Copperline Northbank', currency: 'USD', status: 'Unpaid', docstatus: 1,
      workflow_state: workflow, on_hold: 0, grand_total: 240, outstanding_amount: 240, is_paid: 0,
      modified, modified_by: 'Administrator', owner: 'Administrator', bill_no: `SYN-${revisionHint}`,
    });
    const initial = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', [
      invoice('ACC-PINV-1', '2026-12-23 00:00:00.000000', 'Pending Hold Review'),
    ]);
    const first = await syncNativeStream(client, erpState, { orgId: 'org-a', source: 'erp', records: initial });
    assert.deepEqual(first, { uploaded: 1, skipped: 0, changed_known: 0, cursor: 1, total: 1 });
    assert.equal(initial[0]!.facts.invoice_revision, '1');
    // The ERP list exposes only the current row: the modified stamp changes the
    // native id, the prior revision leaves the snapshot and the new revision is
    // uploaded at the next cursor with a continuing revision number.
    const uploads: ConnectorUpload[] = [];
    const spy: NativeUploadClient = {
      upload: async (input) => {
        uploads.push(input);
        return client.upload(input);
      },
    };
    const updated = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', [
      invoice('ACC-PINV-1', '2026-12-23 01:00:00.000000', 'Approved Hold'),
    ]);
    const second = await syncNativeStream(spy, erpState, { orgId: 'org-a', source: 'erp', records: updated });
    assert.deepEqual(second, { uploaded: 1, skipped: 0, changed_known: 0, cursor: 2, total: 1 });
    assert.equal(uploads[0]!.cursor, 2);
    assert.equal(uploads[0]!.record.source_revision, 2);
    const uploadedFacts = uploads[0]!.record.facts as Record<string, string>;
    assert.equal(uploadedFacts.invoice_revision, '2');
    assert.equal(uploadedFacts.workflow_state, 'Approved Hold');
    assert.notEqual(initial[0]!.native_id, uploads[0]!.record.native_id);
    // A late earlier-occurred invoice arriving after the update appends at
    // cursor 3; the updated invoice is skipped, not replayed.
    const late = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', [
      invoice('ACC-PINV-0', '2026-12-22 23:00:00.000000', 'Pending Hold Review'),
      invoice('ACC-PINV-1', '2026-12-23 01:00:00.000000', 'Approved Hold'),
    ]);
    assert.equal(late[0]!.subject.native_invoice_id, 'ACC-PINV-0');
    const third = await syncNativeStream(spy, erpState, { orgId: 'org-a', source: 'erp', records: late });
    assert.deepEqual(third, { uploaded: 1, skipped: 1, changed_known: 0, cursor: 3, total: 2 });
    assert.equal(uploads[1]!.cursor, 3);
    assert.equal(uploads[1]!.record.subject.native_invoice_id, 'ACC-PINV-0');
    // Restarting the collector over the same snapshot uploads nothing.
    const restart = await syncNativeStream(spy, erpState, { orgId: 'org-a', source: 'erp', records: late });
    assert.deepEqual(restart, { uploaded: 0, skipped: 2, changed_known: 0, cursor: 3, total: 2 });
    assert.equal(uploads.length, 2);

    // Same native id with different content (for example a ticket state fact
    // changing in place) is reported, never replayed under the same id.
    const ticketClient = fakeUploadClient(ticketState, []);
    const art = { id: 6, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T00:51:55.279Z' };
    const open = mapZammadTickets('org-a', 2, [{ id: 2, number: 78002, organization_id: 2, state: 'open' }],
      new Map([[2, [art]]]));
    assert.deepEqual(await syncNativeStream(ticketClient, ticketState, {
      orgId: 'org-a', source: 'ticketing', records: open,
    }), { uploaded: 1, skipped: 0, changed_known: 0, cursor: 1, total: 1 });
    const closed = mapZammadTickets('org-a', 2, [{ id: 2, number: 78002, organization_id: 2, state: 'closed' }],
      new Map([[2, [art]]]));
    assert.equal(closed[0]!.native_id, open[0]!.native_id);
    assert.deepEqual(await syncNativeStream(ticketClient, ticketState, {
      orgId: 'org-a', source: 'ticketing', records: closed,
    }), { uploaded: 0, skipped: 0, changed_known: 1, cursor: 1, total: 1 });
  } finally {
    await cleanState(erpState);
    await cleanState(ticketState);
  }
});

test('native source read is reported only after a successful sync, including an empty stream', async () => {
  const state = await mkdtemp('/tmp/ares-native-report-');
  const failedUploadState = await mkdtemp('/tmp/ares-native-report-upload-');
  try {
    const records = mapZammadTickets('org-a', 2,
      [{ id: 2, number: 78002, organization_id: 2, state: 'open' }],
      new Map([[2, [
        { id: 2, sender: 'Customer', internal: false, created_by_id: 4, created_at: '2026-12-23T00:22:00.886Z' },
      ]]]));
    assert.equal(records.length, 1);
    const events: string[] = [];
    const reported: Array<readonly string[] | undefined> = [];
    const base = fakeUploadClient(state, []);
    const client: NativeReadClient = {
      async upload(input) {
        events.push(`upload:${input.cursor}`);
        return base.upload(input);
      },
      async reportRead(source, acknowledged) {
        events.push(`read:${source}`);
        reported.push(acknowledged);
        return { v: '1.0', source, read_at: '2026-12-23T01:02:03.000Z' };
      },
    };
    const first = await syncAndReportRead(client, state, { orgId: 'org-a', source: 'ticketing', records });
    assert.equal(first.result.uploaded, 1);
    assert.deepEqual(first.read, { v: '1.0', source: 'ticketing', read_at: '2026-12-23T01:02:03.000Z' });
    assert.deepEqual(events, ['upload:1', 'read:ticketing']);
    assert.deepEqual(reported, [undefined]);

    // Source limitations acknowledged by the stream travel with the read report.
    const acknowledged = await syncAndReportRead(client, state, {
      orgId: 'org-a', source: 'ticketing', records: [],
      acknowledged: ['ticketing_public_articles_only', 'mail_current_mailbox_only'],
    });
    assert.equal(acknowledged.result.total, 0);
    assert.deepEqual(reported.at(-1), ['ticketing_public_articles_only', 'mail_current_mailbox_only']);

    // A successful read with no new records still confirms the source read.
    events.length = 0;
    const empty = await syncAndReportRead(client, state, { orgId: 'org-a', source: 'ticketing', records: [] });
    assert.equal(empty.result.uploaded, 0);
    assert.equal(empty.result.total, 0);
    assert.deepEqual(events, ['read:ticketing']);

    // A failed upload never reports a successful source read.
    events.length = 0;
    const failingUpload: NativeReadClient = {
      async upload() { throw new Error('upload_failed'); },
      reportRead: client.reportRead,
    };
    await assert.rejects(syncAndReportRead(failingUpload, failedUploadState, {
      orgId: 'org-a', source: 'ticketing', records,
    }), { message: 'upload_failed' });
    assert.deepEqual(events, []);

    // A failed read report surfaces as an error after the sync succeeded.
    const failingReport: NativeReadClient = {
      upload: base.upload,
      async reportRead() { throw new Error('read_report_failed'); },
    };
    await assert.rejects(syncAndReportRead(failingReport, state, {
      orgId: 'org-a', source: 'ticketing', records: [],
    }), { message: 'read_report_failed' });
  } finally {
    await cleanState(state);
    await cleanState(failedUploadState);
  }
});

test('native ledger bootstraps legacy checkpoints, reconciles a crash window and rejects tampering', async () => {
  const state = await mkdtemp('/tmp/ares-native-ledger-legacy-');
  const crashState = await mkdtemp('/tmp/ares-native-ledger-crash-');
  const erpCrashState = await mkdtemp('/tmp/ares-native-ledger-erp-crash-');
  try {
    const records = mapZammadTickets('org-a', 2,
      [{ id: 2, number: 78002, organization_id: 2, state: 'open' }],
      new Map([[2, [
        { id: 2, sender: 'Customer', internal: false, created_by_id: 4, created_at: '2026-12-23T00:22:00.886Z' },
        { id: 6, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T00:51:55.279Z' },
      ]]]));
    const client = fakeUploadClient(state, []);
    await syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records });
    // Legacy accepted.json with no ledger: the snapshot prefix must end with
    // the checkpoint observation, then the ledger is rebuilt without uploads.
    await unlink(join(state, 'ledger.json'));
    assert.deepEqual(await syncNativeStream(client, state, {
      orgId: 'org-a', source: 'ticketing', records,
    }), { uploaded: 0, skipped: 2, changed_known: 0, cursor: 2, total: 2 });
    assert.ok((await stat(join(state, 'ledger.json'))).size > 0);
    // A changed record under the legacy checkpoint native id fails closed.
    await unlink(join(state, 'ledger.json'));
    const changedLast = [
      records[0]!,
      { ...records[1]!, facts: { ...records[1]!.facts, ticket_state: 'closed' } },
    ];
    await assert.rejects(syncNativeStream(client, state, {
      orgId: 'org-a', source: 'ticketing', records: changedLast,
    }), { message: 'native_ledger_bootstrap_mismatch' });
    // A ledger for a different source fails closed.
    await writeFile(join(state, 'ledger.json'), JSON.stringify({
      v: '1.0', org_id: 'org-a', source: 'erp', cursor: 2,
      entries: records.map((record) => ({
        native_id: record.native_id, digest: 'a'.repeat(64), subject: record.subject.native_invoice_id,
        occurred_at: record.occurred_at, source_revision: record.source_revision,
      })),
      subject_revisions: {},
    }), { mode: 0o600 });
    await assert.rejects(syncNativeStream(client, state, {
      orgId: 'org-a', source: 'ticketing', records,
    }), { message: 'native_ledger_scope_mismatch' });
    await writeFile(join(state, 'ledger.json'), '{not-json', { mode: 0o600 });
    await assert.rejects(syncNativeStream(client, state, {
      orgId: 'org-a', source: 'ticketing', records,
    }), { message: 'native_ledger_invalid' });

    // Crash window: the server accepted cursor 2 (accepted.json) before the
    // ledger recorded it; the next run reconciles exactly one entry.
    const crashClient = fakeUploadClient(crashState, []);
    await syncNativeStream(crashClient, crashState, {
      orgId: 'org-a', source: 'ticketing', records: records.slice(0, 1),
    });
    await crashClient.upload({ v: '1.0', cursor: 2, record: records[1]! });
    assert.equal((await readCheckpoint(crashState))?.accepted_cursor, 2);
    assert.deepEqual(await syncNativeStream(crashClient, crashState, {
      orgId: 'org-a', source: 'ticketing', records,
    }), { uploaded: 0, skipped: 2, changed_known: 0, cursor: 2, total: 2 });
    assert.equal(JSON.parse(await readFile(join(crashState, 'ledger.json'), 'utf8')).cursor, 2);

    // Crash window during a carried-forward ERP revision keeps the raw source
    // digest so the restarted run does not report a false in-place change.
    const erpCrashClient = fakeUploadClient(erpCrashState, []);
    const erpRow = (modified: string, workflow: string) => ({
      name: 'ACC-PINV-1', company: 'Copperline Northbank', currency: 'USD', status: 'Unpaid', docstatus: 1,
      workflow_state: workflow, on_hold: 0, grand_total: 240, outstanding_amount: 240, is_paid: 0,
      modified, modified_by: 'Administrator', owner: 'Administrator', bill_no: 'SYN-1',
    });
    const erpFirst = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', [
      erpRow('2026-12-23 00:00:00.000000', 'Pending Hold Review'),
    ]);
    await syncNativeStream(erpCrashClient, erpCrashState, {
      orgId: 'org-a', source: 'erp', records: erpFirst,
    });
    const erpSecondRaw = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', [
      erpRow('2026-12-23 01:00:00.000000', 'Approved Hold'),
    ])[0]!;
    await erpCrashClient.upload({
      v: '1.0', cursor: 2,
      record: { ...erpSecondRaw, source_revision: 2, facts: { ...erpSecondRaw.facts, invoice_revision: '2' } },
    });
    assert.deepEqual(await syncNativeStream(erpCrashClient, erpCrashState, {
      orgId: 'org-a', source: 'erp', records: erpSecondRaw ? [erpSecondRaw] : [],
    }), { uploaded: 0, skipped: 1, changed_known: 0, cursor: 2, total: 1 });
    // Ledger cursor that disagrees with the checkpoint by more than one fails.
    const ledger = JSON.parse(await readFile(join(crashState, 'ledger.json'), 'utf8'));
    await writeFile(join(crashState, 'ledger.json'), JSON.stringify({ ...ledger, cursor: 0, entries: [] }),
      { mode: 0o600 });
    await assert.rejects(syncNativeStream(crashClient, crashState, {
      orgId: 'org-a', source: 'ticketing', records,
    }), { message: 'native_ledger_checkpoint_mismatch' });
  } finally {
    await cleanState(state);
    await cleanState(crashState);
    await cleanState(erpCrashState);
  }
});

test('native mail mapper records envelope metadata only with org filtering and attribution', () => {
  const raw = [
    {
      id: 'maaaaad', threadId: 'thread-1',
      from: [{ name: 'Temp Staff', email: 'Temp.Staff@ares.test' }],
      to: [{ name: 'Billing', email: 'billing.operator@ares.test' }],
      cc: [{ email: 'customer.a1@ares.test' }], bcc: [],
      sentAt: '2026-12-23T08:10:00.000Z', receivedAt: '2026-12-23T08:10:01.000Z',
      messageId: ['<m1@ares.test>'],
      subject: 'Private subject line', preview: 'preview text', body: 'body text',
    },
    {
      id: 'eaaaaab', threadId: 'thread-2',
      from: [{ email: 'billing.operator@ares.test' }], to: [{ email: 'customer.a1@ares.test' }],
      cc: [], bcc: [], sentAt: '2026-12-23T08:20:00.000Z', receivedAt: '2026-12-23T08:20:01.000Z',
      messageId: '<m2@ares.test>',
    },
    {
      id: 'iaaaaac', threadId: 'thread-3',
      from: [{ email: 'MAILER-DAEMON@ares.test' }], to: [{ email: 'billing.operator@ares.test' }],
      sentAt: '2026-12-23T08:30:00.000Z', receivedAt: '2026-12-23T08:30:01.000Z',
    },
    {
      id: 'outside1', threadId: 'thread-4',
      from: [{ email: 'stranger@example.test' }], to: [{ email: 'someone@example.test' }],
      receivedAt: '2026-12-23T08:40:00.000Z',
    },
  ] as unknown as MailEnvelopeRaw[];
  const records = mapMailEnvelopes('org-a', 'stalwart', 'mailbox-billing-operator-ares-test',
    'billing.operator@ares.test', raw,
    ['billing.operator@ares.test', 'temp.staff@ares.test'], ['mailer-daemon@ares.test']);
  assertValid(records);
  assert.equal(records.length, 3);
  assert.equal(records.some((record) => record.native_id === 'mail-outside1'), false);
  const internal = records.find((record) => record.native_id === 'mail-maaaaad')!;
  assert.equal(internal.subject.org_id, 'org-a');
  assert.equal(internal.subject.source, 'mail');
  assert.equal(internal.subject.native_invoice_id, 'mail-thread-thread-1');
  assert.equal(internal.operation, 'mail.message.envelope_recorded');
  assert.equal(internal.result, 'observed');
  assert.equal(internal.occurred_at, '2026-12-23T08:10:01.000Z');
  assert.equal(internal.actor, 'mail-addr-temp-staff-ares-test');
  assert.equal(internal.actor_kind, 'human');
  assert.equal(internal.facts.site_id, 'stalwart');
  assert.equal(internal.facts.mailbox_ref, 'mailbox-billing-operator-ares-test');
  assert.equal(internal.facts.thread_ref, 'mail-thread-thread-1');
  assert.equal(internal.facts.direction, 'inbound');
  assert.equal(internal.facts.from_ref, 'mail-addr-temp-staff-ares-test');
  assert.equal(internal.facts.sender_domain, 'ares.test');
  assert.equal(internal.facts.to_count, '1');
  assert.equal(internal.facts.cc_count, '1');
  assert.equal(internal.facts.bcc_count, '0');
  assert.equal(internal.facts.mail_message_ref, 'mail-msgid-m1-ares-test');
  assert.equal(internal.facts.org_scope, 'org-a');
  assert.equal(internal.facts.source_ref, 'stalwart:mail:envelope:maaaaad');
  assert.equal(internal.facts.content_excluded, 'true');
  assert.equal(internal.facts.envelope_only, 'true');
  const outbound = records.find((record) => record.native_id === 'mail-eaaaaab')!;
  assert.equal(outbound.actor, 'mail-addr-billing-operator-ares-test');
  assert.equal(outbound.actor_kind, 'human');
  assert.equal(outbound.facts.direction, 'outbound');
  assert.equal(outbound.facts.mail_message_ref, 'mail-msgid-m2-ares-test');
  const bounce = records.find((record) => record.native_id === 'mail-iaaaaac')!;
  assert.equal(bounce.actor, 'mail-addr-mailer-daemon-ares-test');
  assert.equal(bounce.actor_kind, 'service');
  assert.equal(bounce.facts.direction, 'inbound');
  const serialized = JSON.stringify(records);
  for (const secret of ['Private subject line', 'preview text', 'body text']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  // The same envelopes produce the same native ids.
  assert.deepEqual(mapMailEnvelopes('org-a', 'stalwart', 'mailbox-billing-operator-ares-test',
    'billing.operator@ares.test', raw,
    ['billing.operator@ares.test', 'temp.staff@ares.test'], ['mailer-daemon@ares.test'])
    .map((record) => record.native_id), records.map((record) => record.native_id));
});

test('native ERP reader paginates the full list and fails closed on a stalled page', async () => {
  const dir = await mkdtemp('/tmp/ares-native-pagination-');
  const credential = join(dir, 'credential');
  await writeFile(credential, 'token-abc\n', { mode: 0o600 });
  const requests: string[] = [];
  let mode: 'pages' | 'stall' = 'pages';
  const row = (index: number) => ({
    name: `ACC-PINV-${String(index).padStart(4, '0')}`, company: 'Copperline Northbank', currency: 'USD',
    status: 'Unpaid', docstatus: 1, workflow_state: 'Pending Hold Review', on_hold: 0,
    grand_total: 100 + index, outstanding_amount: 100 + index, is_paid: 0,
    modified: `2026-12-23 00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000000`,
    modified_by: 'Administrator', owner: 'Administrator',
  });
  const rows = Array.from({ length: 201 }, (_, index) => row(index));
  const server = createServer((req, res) => {
    requests.push(String(req.url));
    const url = new URL(String(req.url), 'http://127.0.0.1');
    if (url.pathname !== '/api/resource/Purchase%20Invoice') { res.statusCode = 404; res.end('{}'); return; }
    const start = Number(url.searchParams.get('limit_start') ?? '0');
    const length = Number(url.searchParams.get('limit_page_length') ?? '200');
    const data = mode === 'stall' ? rows.slice(0, 200) : rows.slice(start, start + length);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const config: NativeConfig = {
      origin: 'https://ares.zoltra.io',
      sources: {
        erp: {
          org_id: 'org-a', site_id: 'erp-a', state_dir: join(dir, 'state'), token: 'erp-token',
          host_header: 'org-a', port: address.port, time_zone: 'Europe/London',
          company: 'Copperline Northbank', credential_file: credential,
        },
      },
    };
    const stream = await collectNativeSource('erp', config);
    assert.equal(stream.records.length, 201);
    assert.deepEqual(stream.acknowledged, ['erp_current_snapshot_only', 'erp_prior_revision_history_unavailable']);
    assert.ok(requests.some((url) => url.includes('limit_start=200')));
    assert.ok(requests.every((url) => !url.includes('limit_start=400')));
    mode = 'stall';
    await assert.rejects(collectNativeSource('erp', config), { message: 'erp_invoice_pagination_stalled' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  }
});

test('native Zammad reader paginates users and fails closed on a stalled page', async () => {
  const dir = await mkdtemp('/tmp/ares-native-zammad-');
  const credential = join(dir, 'credential');
  await writeFile(credential, 'token-abc\n', { mode: 0o600 });
  const requests: string[] = [];
  let mode: 'pages' | 'stall' = 'pages';
  const users = Array.from({ length: 101 }, (_, index) => ({
    id: index + 10, firstname: `User${index}`, lastname: 'Staff', email: `user${index}@org-a.ares.test`,
    organization_id: 2, active: true, role_ids: [3], updated_at: '2026-12-23T00:30:57.100Z',
  }));
  const server = createServer((req, res) => {
    requests.push(String(req.url));
    const url = new URL(String(req.url), 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer token-abc') { res.statusCode = 401; res.end('{}'); return; }
    if (url.pathname === '/api/v1/users') {
      const page = Number(url.searchParams.get('page') ?? '1');
      res.end(JSON.stringify(mode === 'stall' ? users.slice(0, 100)
        : users.slice((page - 1) * 100, page * 100)));
      return;
    }
    if (url.pathname === '/api/v1/roles') {
      res.end(JSON.stringify([{ id: 3, name: 'Agent' }]));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const config: NativeConfig = {
      origin: 'https://ares.zoltra.io',
      sources: {
        identity: {
          org_id: 'org-a', state_dir: join(dir, 'state'), token: 'identity-token',
          zammad: {
            base_url: `http://127.0.0.1:${address.port}`, organization_id: 2, support_user_id: 3,
            support_token_file: credential,
          },
        },
      },
    };
    const stream = await collectNativeSource('identity', config);
    assert.equal(stream.records.length, 101);
    assert.equal(stream.records.some((record) => record.facts.account_ref === 'zammad-user-10'), true);
    assert.equal(stream.records.some((record) => record.facts.account_ref === 'zammad-user-110'), true);
    assert.ok(requests.some((url) => url.startsWith('/api/v1/users') && url.includes('page=2')));
    assert.ok(requests.every((url) => !url.startsWith('/api/v1/users') || !url.includes('page=3')));
    mode = 'stall';
    await assert.rejects(collectNativeSource('identity', config),
      { message: 'zammad_user_pagination_stalled' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  }
});

test('native mail reader uses verified JMAP over TLS, paginates and keeps envelope metadata only', async () => {
  const dir = await mkdtemp('/tmp/ares-native-mail-');
  const credential = join(dir, 'password');
  await writeFile(credential, 'mail-password\n', { mode: 0o600 });
  const caFile = join(dir, 'ca.pem');
  try {
    const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1', '-subj', '/CN=ARES test CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign',
      '-keyout', 'ca.key', '-out', 'ca.pem');
    openssl('req', '-new', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=mail.ares.test',
      '-addext', 'subjectAltName=DNS:mail.ares.test', '-addext', 'extendedKeyUsage=serverAuth',
      '-keyout', 'leaf.key', '-out', 'leaf.csr');
    openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-CAcreateserial', '-days', '1', '-copy_extensions', 'copy', '-out', 'leaf.pem');
    await chmod(caFile, 0o600);
    const key = await readFile(join(dir, 'leaf.key'));
    const cert = await readFile(join(dir, 'leaf.pem'));
    const ids = Array.from({ length: 101 }, (_, index) => `mail${String(index).padStart(4, '0')}`);
    const calls: string[] = [];
    let mode: 'pages' | 'stall' = 'pages';
    let badAuth = false;
    const server = createHttpsServer({ key, cert }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        calls.push(`${req.method} ${req.url}`);
        if (req.headers.host !== 'mail.ares.test') { res.statusCode = 400; res.end('{}'); return; }
        if (badAuth) { res.statusCode = 401; res.end('{}'); return; }
        const expected = `Basic ${Buffer.from('billing.operator@ares.test:mail-password').toString('base64')}`;
        if (req.headers.authorization !== expected) { res.statusCode = 401; res.end('{}'); return; }
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET' && req.url === '/jmap/session') {
          res.end(JSON.stringify({
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'c' },
            apiUrl: '/jmap/',
          }));
          return;
        }
        if (req.method === 'POST' && req.url === '/jmap/') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            methodCalls: Array<[string, Record<string, unknown>, string]>;
          };
          const [name, args, id] = body.methodCalls[0]!;
          if (name === 'Email/query') {
            const position = Number(args.position ?? 0);
            const limit = Number(args.limit ?? 100);
            const slice = mode === 'stall' ? ids.slice(0, 100)
              : ids.slice(position, position + limit);
            res.end(JSON.stringify({
              methodResponses: [['Email/query', { ids: slice, total: ids.length }, id]],
            }));
            return;
          }
          if (name === 'Email/get') {
            const requested = (args.ids as string[]) ?? [];
            const missing: string[] = requested.filter((mailId) => mailId === 'mail0100');
            const list = requested.filter((mailId) => !missing.includes(mailId)).map((mailId, index) => ({
              id: mailId, threadId: `thread-${index}`, from: [{ email: 'temp.staff@ares.test' }],
              to: [{ email: 'billing.operator@ares.test' }], cc: [], bcc: [],
              sentAt: '2026-12-23T08:10:00.000Z', receivedAt: '2026-12-23T08:10:01.000Z',
              messageId: `<${mailId}@ares.test>`,
              subject: `Secret subject ${index}`, preview: `secret preview ${index}`,
              textBody: [{ partId: '1' }], bodyValues: { '1': { value: 'secret body' } },
            }));
            res.end(JSON.stringify({
              methodResponses: [['Email/get', { list, notFound: missing }, id]],
            }));
            return;
          }
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const mailConfig = {
        org_id: 'org-a', state_dir: join(dir, 'state'), token: 'mail-token', site_id: 'stalwart',
        host: '127.0.0.1', port: address.port, server_name: 'mail.ares.test', ca_file: caFile,
        account: 'billing.operator@ares.test', password_file: credential,
        org_addresses: ['billing.operator@ares.test', 'temp.staff@ares.test'],
        service_addresses: ['mailer-daemon@ares.test'],
      };
      const stream = await collectNativeSource('mail', { origin: 'https://ares.zoltra.io', sources: { mail: mailConfig } });
      assert.equal(stream.source, 'mail');
      assert.equal(stream.records.length, 100);
      assert.equal(stream.records.some((record) => record.native_id === 'mail-mail0100'), false);
      assert.deepEqual(stream.acknowledged, [
        'mail_envelope_metadata_only', 'mail_message_content_excluded', 'mail_current_mailbox_only',
        'mail_non_org_messages_excluded', 'mail_envelope_unavailable',
      ]);
      assert.ok(calls.some((entry) => entry === 'GET /jmap/session'));
      assert.ok(calls.includes('POST /jmap/'));
      const serialized = JSON.stringify(stream.records);
      for (const secret of ['Secret subject', 'secret preview', 'secret body', 'bodyValues', 'textBody']) {
        assert.equal(serialized.includes(secret), false, secret);
      }
      assert.ok(stream.records.every((record) =>
        record.facts.content_excluded === 'true' && record.facts.envelope_only === 'true'));
      // A different server name fails TLS verification before any request is read.
      await assert.rejects(
        collectNativeSource('mail', {
          origin: 'https://ares.zoltra.io',
          sources: { mail: { ...mailConfig, server_name: 'other.ares.test' } },
        }),
        (error: unknown) => error instanceof Error && error.message !== 'mail_read_401');
      // A rejected credential fails closed.
      badAuth = true;
      await assert.rejects(
        collectNativeSource('mail', { origin: 'https://ares.zoltra.io', sources: { mail: mailConfig } }),
        { message: 'mail_read_401' });
      badAuth = false;
      mode = 'stall';
      await assert.rejects(
        collectNativeSource('mail', { origin: 'https://ares.zoltra.io', sources: { mail: mailConfig } }),
        { message: 'mail_pagination_stalled' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  }
});

test('native config requires absolute private files and known sources', async () => {
  const directory = await mkdtemp('/tmp/ares-native-config-');
  try {
    const path = join(directory, 'native-config.json');
    const minimal = {
      origin: 'https://ares.zoltra.io',
      sources: {
        erp: {
          org_id: 'org-a', site_id: 'erp-a', state_dir: '/var/private/erp', token: 'erp-token',
          host_header: 'org-a', port: 18080, time_zone: 'Europe/London', company: 'Copperline',
          credential_file: '/etc/ares/erp-credential',
        },
      },
    };
    await writeFile(path, JSON.stringify(minimal), { mode: 0o600 });
    const loaded = await loadNativeConfig(path);
    assert.equal(loaded.origin, 'https://ares.zoltra.io');
    assert.equal(loaded.sources.erp?.org_id, 'org-a');
    const withZammad = {
      ...minimal,
      sources: {
        ...minimal.sources,
        ticketing: {
          org_id: 'org-a', state_dir: '/var/private/ticketing', token: 'ticketing-token',
          zammad: {
            base_url: 'http://127.0.0.1:18090', organization_id: 2, support_user_id: 3,
            support_token_file: '/etc/ares/zammad-token',
          },
        },
      },
    };
    await writeFile(path, JSON.stringify(withZammad), { mode: 0o600 });
    assert.equal((await loadNativeConfig(path)).sources.ticketing?.zammad.organization_id, 2);
    const withMail = {
      ...minimal,
      sources: {
        ...minimal.sources,
        mail: {
          org_id: 'org-a', state_dir: '/var/private/mail', token: 'mail-token', site_id: 'stalwart',
          host: '172.21.0.3', port: 8443, server_name: 'mail.ares.test', ca_file: '/etc/ares/mail-ca.pem',
          account: 'billing.operator@ares.test', password_file: '/etc/ares/mail-password',
          org_addresses: ['billing.operator@ares.test', 'temp.staff@ares.test'],
          service_addresses: ['mailer-daemon@ares.test'],
        },
      },
    };
    await writeFile(path, JSON.stringify(withMail), { mode: 0o600 });
    assert.equal((await loadNativeConfig(path)).sources.mail?.port, 8443);
    await writeFile(path, JSON.stringify({
      ...withMail,
      sources: { ...withMail.sources, mail: { ...withMail.sources.mail, org_addresses: [] } },
    }), { mode: 0o600 });
    await assert.rejects(loadNativeConfig(path), { message: 'invalid_native_config' });
    await writeFile(path, JSON.stringify({
      ...withZammad,
      sources: {
        ...withZammad.sources,
        ticketing: {
          ...withZammad.sources.ticketing,
          zammad: { ...withZammad.sources.ticketing.zammad, base_url: 'ftp://127.0.0.1' },
        },
      },
    }), { mode: 0o600 });
    await assert.rejects(loadNativeConfig(path), { message: 'invalid_native_config' });
    await writeFile(path, JSON.stringify(minimal), { mode: 0o600 });
    await writeFile(path, JSON.stringify({ ...minimal, sources: {} }), { mode: 0o600 });
    await assert.rejects(loadNativeConfig(path), { message: 'invalid_native_config' });
    await writeFile(path, JSON.stringify({
      ...minimal,
      sources: { ...minimal.sources, identity: { org_id: 'org-a', state_dir: '/var/private/erp', token: 'identity-token' } },
    }), { mode: 0o600 });
    await assert.rejects(loadNativeConfig(path), { message: 'invalid_native_config' });
    await writeFile(path, JSON.stringify({ ...minimal, extra: true }), { mode: 0o600 });
    await assert.rejects(loadNativeConfig(path), { message: 'invalid_native_config' });
  } finally {
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    await rmdir(directory);
  }
});

test('store accepts native connector records, rejects sensitive fact keys and keeps replay idempotent', async () => {
  await disposableLab(async (store, pool) => {
    const scope = { labId: 'copperline', connectorId: 'hosted-native', orgId: 'org-a', source: 'erp' };
    await pool.query(
      "INSERT INTO connector_scopes (lab_id, connector_id, org_id, source) VALUES ('copperline','hosted-native','org-a','erp')");
    const record: NativeObservationRecord = {
      v: '1.0', subject: { org_id: 'org-a', source: 'erp', native_invoice_id: 'ACC-PINV-2026-00001' },
      native_id: 'erp-invoice-test-1', source_revision: 1, occurred_at: '2026-12-23T00:33:59.909Z',
      actor: 'erp-user-Administrator', actor_kind: 'service',
      record_kind: 'native_observation', operation: 'erp.purchase_invoice.revision_recorded', result: 'observed',
      facts: { site_id: 'erp-a', invoice_ref: 'ACC-PINV-2026-00001', session_state: 'unknown' },
    };
    const accepted = await store.acceptObservation(scope, { v: '1.0', cursor: 1, record });
    assert.equal(accepted.accepted_cursor, 1);
    assert.equal(accepted.duplicate, false);
    const duplicate = await store.acceptObservation(scope, { v: '1.0', cursor: 1, record });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.observation.ref, accepted.observation.ref);
    await assert.rejects(
      store.acceptObservation(scope, { v: '1.0', cursor: 2, record: { ...record, facts: { ...record.facts, site_id: 'erp-b' } } }),
      { code: 'source_record_conflict' });
    const badFactSets: Array<Record<string, string>> = [
      { cookie: 'session=abc' }, { article_body: 'raw text' }, { api_key: 'value' }, { operation: 'overridden' },
    ];
    for (const badFacts of badFactSets) {
      await assert.rejects(
        store.acceptObservation(scope, { v: '1.0', cursor: 2, record: { ...record, native_id: 'erp-invoice-test-2', facts: badFacts } }),
        { status: 422, code: 'invalid_source_record' });
    }
    const legacy = {
      ...record, native_id: 'legacy-sim-1', record_kind: 'simulated_episode_source',
    } as unknown as NativeObservationRecord;
    await assert.rejects(
      store.acceptObservation(scope, { v: '1.0', cursor: 2, record: legacy }),
      { status: 422, code: 'invalid_source_record' });
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM observations')).rows[0].n, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM connector_cursors')).rows[0].n, 1);
    const store2 = new Store(pool);
    assert.equal((await store2.observation({ labId: 'copperline', principalId: 'analyst' },
      accepted.observation.ref)).native_id, 'erp-invoice-test-1');
  });
});

test('Keycloak identity preserves scoped native history and separates current access', async () => {
  const { mapKeycloakIdentity } = await import('../../apps/connector/native-sensors.js');
  const user = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  const account = { id: user, enabled: true, kind: 'human' as const, roles: ['support'] };
  const events = [
    { id: 'one', time: 1760000000000, type: 'LOGIN', userId: user, clientId: 'staff', details: { payload: 'private-marker' } },
    { id: 'two', time: 1760000000001, type: 'LOGIN', userId: other },
  ];
  const admin = [{ id: 'three', time: 1760000000002, operationType: 'UPDATE', resourceType: 'USER', resourcePath: 'users/' + user,
    authDetails: { userId: other }, representation: 'private-marker' }];
  const records = mapKeycloakIdentity('org-a', 'staff', [account], events, admin);
  assertValid(records);
  assert.equal(records.length, 3);
  assert.equal(records[0].actor, 'keycloak-' + user);
  assert.equal(records[1].actor, null);
  assert.equal(records[2].facts.effective_realm_roles, 'support');
  assert.ok(!JSON.stringify(records).includes('private-marker'));
  assert.ok(!JSON.stringify(records).includes(other));
  const changed = mapKeycloakIdentity('org-a', 'staff', [{ ...account, enabled: false }], events, admin);
  assert.deepEqual(changed.slice(0, 2), records.slice(0, 2));
  assert.notEqual(changed[2].native_id, records[2].native_id);
});

test('P04 native request receipt links the unchanged work step without inventing HTTP metadata', () => {
  const step = { subject_kind: 'assignment', subject_id: 'work-1', revision: 1,
    operation: 'assign', actor_participant_id: 'staff-one', recorded_at: '2026-12-23T00:00:00Z',
    record: { org_id: 'org-a', status: 'assigned' } };
  const participants = new Map([['staff-one', 'person']]);
  const baseline = mapP04Steps('org-a', [step], participants, new Map());
  const rows = mapP04Steps('org-a', [{ ...step, request_id: 'request-1' }], participants, new Map());
  assertValid(rows);
  assert.deepEqual(rows[0], baseline[0]);
  assert.equal(rows[1].facts.work_step_ref, rows[0].native_id);
  assert.equal(rows[1].facts.request_ref, 'request-1');
  assert.equal(rows[1].facts.route_state, 'not_recorded');
  assert.equal(rows[1].actor_kind, 'human');
});
