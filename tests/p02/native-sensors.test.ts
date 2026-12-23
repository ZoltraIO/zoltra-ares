import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import {
  NativeObservationRecord as NativeObservationSchema,
  type ConnectorAck, type ConnectorUpload, type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import {
  mapErpIdentity, mapErpInvoices, mapOpenRigTransitions, mapP04Steps, mapSettlement,
  mapZammadIdentity, mapZammadTickets, obligationOwners, participantKinds, sortNativeStream,
  syncNativeStream, type NativeUploadClient,
} from '../../apps/connector/native-sensors.js';
import { loadNativeConfig } from '../../apps/connector/native-sources.js';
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
    const client: NativeUploadClient = {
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
    const first = await syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records });
    assert.deepEqual(first, { uploaded: 2, cursor: 2, total: 2 });
    assert.equal((await readCheckpoint(state))?.accepted_cursor, 2);
    const again = await syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records });
    assert.deepEqual(again, { uploaded: 0, cursor: 2, total: 2 });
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
    assert.deepEqual(third, { uploaded: 1, cursor: 3, total: 3 });
    assert.equal(uploads[2]!.cursor, 3);
    // If the source history no longer carries the accepted last record, stop instead of renumbering.
    await assert.rejects(
      syncNativeStream(client, state, { orgId: 'org-a', source: 'ticketing', records: extended.slice(0, 2) }),
      { message: 'native_stream_history_changed' });
    await assert.rejects(
      syncNativeStream(client, state, { orgId: 'org-b', source: 'ticketing', records: extended }),
      { message: 'native_stream_scope_mismatch' });
    assert.throws(() => sortNativeStream([extended[0]!, extended[0]!]),
      { message: 'native_stream_duplicate_native_id' });
  } finally {
    for (const name of await readdir(state)) await unlink(join(state, name));
    await rmdir(state);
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
