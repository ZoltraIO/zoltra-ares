import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  CaseBillingRead, ChargeView, SettlementWorkerResult,
  type ChargeInput, type ChargeView as ChargeViewType, type CaseBillingRead as CaseBillingReadType,
  type P09Config, type SettlementWorkerResult as SettlementWorkerResultType,
} from '../../packages/contracts/p09.js';
import type { CaseSnapshot, SourceRecord } from '../../packages/contracts/v1.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { PaymentBridge, runSettlementWorker } from '../../packages/p09/bridge.js';
import { P09AdapterFailure } from '../../packages/p09/errors.js';
import { FormanceClient } from '../../packages/p09/formance.js';
import { OperatorErpClient } from '../../packages/p09/erpnext.js';
import {
  ERP_CREDENTIAL, FORMANCE_TOKEN, KB_SETTINGS, KillBillFake, FormanceFake, OperatorErpFake,
} from './fixtures.js';

const LEDGER = 'copperline-platform-settlement';
const LEDGER_REF = (ref: string, kind: 'charge' | 'settlement') => `${ref}:${kind}`;

function configFor(kb: KillBillFake, formance: FormanceFake, erp: OperatorErpFake): P09Config {
  return {
    v: '1.0',
    lab_id: 'copperline',
    org_id: 'org-a',
    pins: {
      kill_bill: '0.24.22',
      payment_test_plugin: '8.0.1',
      formance_stack: 'v3.2.11',
      formance_ledger: 'v2.4.12',
      erpnext: 'v16.64.0',
      frappe: 'v16.66.0',
    },
    kill_bill: {
      base_url: kb.baseUrl,
      api_key: KB_SETTINGS.apiKey,
      api_secret: KB_SETTINGS.apiSecret,
      created_by: 'billing-integration-service',
    },
    formance: { base_url: formance.baseUrl, ledger: LEDGER, token: FORMANCE_TOKEN },
    erpnext: {
      base_url: erp.baseUrl,
      credential: ERP_CREDENTIAL,
      company: 'Copperline Labs',
      cost_center: 'Main - CL',
      customer: 'Copperline Synthetic Customer',
      item_code: 'COPPERLINE-SUB',
      uom: 'Nos',
      accounts: {
        receivable: 'Debtors - CL',
        clearing: 'Processor Clearing - CL',
        bank: 'Synthetic Bank - CL',
        income: 'Subscription Income - CL',
      },
    },
  };
}

function clock(start = '2026-12-22T09:00:00.000Z') {
  let next = Date.parse(start);
  return {
    now: () => new Date(next++).toISOString(),
    advanceTo(iso: string) { next = Date.parse(iso); },
  };
}

function chargeInput(
  requestId: string, invoiceId: string, overrides: Partial<ChargeInput> = {},
): ChargeInput {
  return {
    v: '1.0',
    request_id: requestId,
    org_id: 'org-a',
    kill_bill_invoice_id: invoiceId,
    amount_minor: 12000,
    currency: 'USD',
    settle_at: '2026-12-22T10:00:00.000Z',
    ...overrides,
  };
}

type Client = ReturnType<typeof manualApi>;

async function call<T>(
  client: Client, options: Parameters<Client['inject']>[0], status: number,
): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

test('P09 slice 1: payment-path bridge on loopback Kill Bill, Formance Ledger v2 and operator ERPNext', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP09(pool);
    await migrateP09(pool);
    const migrations = await pool.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version',
    );
    assert.deepEqual(migrations.rows.map((row) => row.version), [1, 2, 16, 20, 21, 22, 23]);

    const kb = new KillBillFake();
    const formance = new FormanceFake();
    const erp = new OperatorErpFake();
    await kb.start();
    await formance.start();
    await erp.start();

    const time = clock();
    const config = configFor(kb, formance, erp);
    const bridge = new PaymentBridge({ pool, config, now: time.now });
    const clientFor = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, undefined, undefined, bridge);
    const analyst = clientFor(operator);
    const owner = clientFor({ labId: 'copperline', principalId: 'admin' });
    const reader = clientFor(viewer);
    const outsider = clientFor({ labId: 'other-lab', principalId: 'outsider' });
    const nobody = clientFor({ labId: 'copperline', principalId: 'nobody' });
    const serviceLess = manualApi(store, operator);
    const clients = [analyst, owner, reader, outsider, nobody, serviceLess];

    const formanceClient = new FormanceClient({
      base_url: formance.baseUrl, token: FORMANCE_TOKEN, ledger: LEDGER,
    });
    const erpClient = new OperatorErpClient({ base_url: erp.baseUrl, credential: ERP_CREDENTIAL });

    let ticket = 0;
    const record = (nativeInvoiceId: string, org = 'org-a'): SourceRecord => ({
      v: '1.0',
      subject: { org_id: org, source: 'billing', native_invoice_id: nativeInvoiceId },
      native_id: `ticket-${++ticket}`,
      source_revision: 1,
      occurred_at: '2026-12-22T04:30:00.000Z',
      actor: 'billing-clerk',
      actor_kind: 'human',
      operation: 'invoice.dispute.recorded',
      result: 'recorded',
      facts: { invoice_number: nativeInvoiceId, amount_minor: 120000, currency: 'USD' },
    });
    const openCase = async (nativeInvoiceId: string, requestId: string, org = 'org-a'): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(nativeInvoiceId, org));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const futureSettle = (hours = 1) =>
      new Date(Date.parse(time.now()) + hours * 3600_000).toISOString();
    // Jobs not under settlement test are parked far in the future so another subtest's clock
    // advance never makes them due by accident.
    const parkedSettle = () =>
      new Date(Date.parse(time.now()) + 365 * 24 * 3600_000).toISOString();
    const stepsOf = (view: ChargeViewType) => view.steps.map((step) => step.step);
    const attemptsFor = (ref: string) =>
      kb.paymentAttempts.filter((attempt) => attempt.transactionExternalKey === `${ref}:attempt`);
    const postsFor = (reference: string) =>
      formance.postAttempts.filter((post) => post.reference === reference);
    const create = async (client: Client, input: ChargeInput): Promise<ChargeViewType> => {
      const view = await call<ChargeViewType>(client, {
        method: 'POST', url: '/api/v1/charges', payload: input,
      }, 200);
      assert.ok(Value.Check(ChargeView, view), JSON.stringify(view));
      return view;
    };
    const getCharge = async (client: Client, ref: string): Promise<ChargeViewType> => {
      const view = await call<ChargeViewType>(client, `/api/v1/charges/${ref}`, 200);
      assert.ok(Value.Check(ChargeView, view), JSON.stringify(view));
      return view;
    };
    const refresh = async (client: Client, ref: string): Promise<ChargeViewType> => {
      const view = await call<ChargeViewType>(client, {
        method: 'POST', url: `/api/v1/charges/${ref}/refreshes`,
      }, 200);
      assert.ok(Value.Check(ChargeView, view), JSON.stringify(view));
      return view;
    };
    const worker = () => new PaymentBridge({ pool, config, now: time.now });

    const state: { successRef?: string; successCaseId?: string; successView?: ChargeViewType } = {};

    try {
      await t.test('wiring, roles, validation, one BEATRIX success and the P08 case read surface', async () => {
        const seededInvoice = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const probe = chargeInput('probe-service-less', seededInvoice, { settle_at: parkedSettle() });
        assert.equal((await serviceLess.inject({
          method: 'POST', url: '/api/v1/charges', payload: probe,
        })).statusCode, 503);
        assert.equal((await serviceLess.inject({
          method: 'GET', url: '/api/v1/charges/bpr-00000000-0000-4000-8000-000000000000',
        })).statusCode, 503);
        assert.equal((await serviceLess.inject({
          method: 'POST', url: '/api/v1/charges/bpr-00000000-0000-4000-8000-000000000000/refreshes',
        })).statusCode, 503);
        assert.equal((await serviceLess.inject(
          '/api/v1/cases/00000000-0000-4000-8000-000000000000/billing',
        )).statusCode, 503);

        const viewerWrite = await reader.inject({
          method: 'POST', url: '/api/v1/charges', payload: probe,
        });
        assert.equal(viewerWrite.statusCode, 403);
        assert.deepEqual(viewerWrite.json(), { error: 'membership_required' });
        assert.equal((await nobody.inject(
          '/api/v1/charges/bpr-00000000-0000-4000-8000-000000000000',
        )).statusCode, 403);
        assert.equal((await outsider.inject(
          '/api/v1/charges/bpr-00000000-0000-4000-8000-000000000000',
        )).statusCode, 403);
        const missingCharge = await reader.inject(
          '/api/v1/charges/bpr-00000000-0000-4000-8000-000000000000',
        );
        assert.equal(missingCharge.statusCode, 404);
        assert.deepEqual(missingCharge.json(), { error: 'charge_not_found' });
        const badRef = await reader.inject('/api/v1/charges/bad%20ref!');
        assert.equal(badRef.statusCode, 422);
        assert.deepEqual(badRef.json(), { error: 'invalid_contract' });

        const pastSettle = await analyst.inject({
          method: 'POST', url: '/api/v1/charges',
          payload: chargeInput('probe-past', seededInvoice, { settle_at: '2026-12-22T08:00:00.000Z' }),
        });
        assert.equal(pastSettle.statusCode, 422);
        assert.deepEqual(pastSettle.json(), { error: 'settle_at_not_future' });
        const wrongOrg = await analyst.inject({
          method: 'POST', url: '/api/v1/charges',
          payload: chargeInput('probe-org', seededInvoice, { org_id: 'org-b', settle_at: parkedSettle() }),
        });
        assert.equal(wrongOrg.statusCode, 422);
        assert.deepEqual(wrongOrg.json(), { error: 'org_scope_mismatch' });
        const missingCase = await analyst.inject({
          method: 'POST', url: '/api/v1/charges',
          payload: chargeInput('probe-case', seededInvoice, {
            case_id: '00000000-0000-4000-8000-000000000000', settle_at: parkedSettle(),
          }),
        });
        assert.equal(missingCase.statusCode, 404);
        assert.deepEqual(missingCase.json(), { error: 'case_not_found' });
        const otherOrgCase = await openCase('INV-P09-ORG-B', 'open-p09-org-b', 'org-b');
        const wrongCase = await analyst.inject({
          method: 'POST', url: '/api/v1/charges',
          payload: chargeInput('probe-case-org', seededInvoice, {
            case_id: otherOrgCase.case_id, settle_at: parkedSettle(),
          }),
        });
        assert.equal(wrongCase.statusCode, 422);
        assert.deepEqual(wrongCase.json(), { error: 'case_scope_mismatch' });
        const malformed = await analyst.inject({
          method: 'POST', url: '/api/v1/charges', payload: { v: '1.0' },
        });
        assert.equal(malformed.statusCode, 422);
        assert.deepEqual(malformed.json(), { error: 'invalid_contract' });
        // Rejected requests never reached a native write.
        assert.equal(kb.paymentTriggerPosts, 0);
        assert.equal(formance.transactions.length, 0);
        assert.equal(erp.count('Sales Invoice'), 0);

        const caseA = await openCase('INV-P09-0001', 'open-p09-case-a');
        const invoiceId = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleAt = futureSettle();
        const input = chargeInput('p09-success-1', invoiceId, {
          case_id: caseA.case_id, settle_at: settleAt,
        });
        const view = await create(analyst, input);
        state.successRef = view.business_payment_ref;
        state.successCaseId = caseA.case_id;
        state.successView = view;

        assert.ok(view.business_payment_ref.startsWith('bpr-'));
        assert.equal(view.org_id, 'org-a');
        assert.equal(view.case_id, caseA.case_id);
        assert.equal(view.amount_minor, 12000);
        assert.equal(view.currency, 'USD');
        assert.deepEqual(view.status, {
          kill_bill_payment: 'SUCCESS',
          formance_settlement: 'PENDING_SETTLEMENT',
          erpnext_mirror: 'OPEN',
        });
        assert.equal(view.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(view.workflow_status, 'succeeded');
        assert.equal(view.needs_reconciliation, false);
        assert.equal(view.reconciliation_reason, null);
        assert.equal(view.settle_at, settleAt);
        assert.equal(view.settlement_job?.status, 'scheduled');
        assert.equal(view.settlement_job?.settle_at, settleAt);
        assert.equal(view.settlement_job?.settled_at, null);

        // Kill Bill: one account by externalKey, BEATRIX default with no plugin property,
        // lineage read back as SUCCESS, never the plugin configure endpoint.
        const account = kb.accountByExternalKey('org-a');
        assert.ok(account);
        assert.equal(view.ids.kill_bill_account_id, account.accountId);
        assert.equal(view.ids.kill_bill_account_external_key, 'org-a');
        assert.equal(view.ids.kill_bill_invoice_id, invoiceId);
        assert.ok(view.ids.kill_bill_payment_id);
        assert.ok(view.ids.kill_bill_transaction_id);
        assert.equal(view.ids.kill_bill_transaction_external_key, `${view.business_payment_ref}:attempt`);
        assert.equal(view.ids.kill_bill_created_by, 'billing-integration-service');
        assert.equal(kb.configureCalls, 0);
        assert.equal(kb.paymentTriggerPosts, 1);
        assert.equal(kb.accountCreatePosts, 1);
        const attempts = attemptsFor(view.business_payment_ref);
        assert.equal(attempts.length, 1);
        assert.deepEqual(attempts[0]?.pluginProperties, []);
        assert.equal(attempts[0]?.status, 'SUCCESS');
        const payments = kb.paymentsForAccount(account.accountId);
        assert.equal(payments.length, 1);
        assert.equal(payments[0]?.paymentId, view.ids.kill_bill_payment_id);
        assert.equal(payments[0]?.transactions[0]?.transactionId, view.ids.kill_bill_transaction_id);
        assert.equal(payments[0]?.transactions[0]?.status, 'SUCCESS');
        assert.equal(payments[0]?.transactions[0]?.transactionExternalKey, `${view.business_payment_ref}:attempt`);
        for (const recordedCall of kb.calls) {
          assert.ok(!recordedCall.path.includes('configure'));
        }

        // Formance Ledger v2: one charge posting from external:org-a to processor:clearing.
        assert.ok(formance.calls.every((entry) => entry.path.startsWith('/api/ledger/v2/')));
        const chargeRef = LEDGER_REF(view.business_payment_ref, 'charge');
        assert.equal(view.ids.formance_ledger, LEDGER);
        assert.equal(view.ids.formance_charge_reference, chargeRef);
        assert.equal(view.ids.formance_settlement_reference, LEDGER_REF(view.business_payment_ref, 'settlement'));
        assert.equal(view.ids.formance_settlement_transaction_id, null);
        assert.ok(view.ids.formance_charge_transaction_id);
        const chargeTransactions = formance.transactionsFor(chargeRef);
        assert.equal(chargeTransactions.length, 1);
        const chargeTx = chargeTransactions[0]!;
        assert.equal(String(chargeTx.id), view.ids.formance_charge_transaction_id);
        assert.deepEqual(chargeTx.postings, [{
          source: 'external:org-a', destination: 'processor:clearing', amount: 12000, asset: 'USD/2',
        }]);
        assert.equal(chargeTx.metadata.business_payment_ref, view.business_payment_ref);
        assert.equal(chargeTx.metadata.org_id, 'org-a');
        assert.equal(chargeTx.metadata.kill_bill_account_id, view.ids.kill_bill_account_id);
        assert.equal(chargeTx.metadata.kill_bill_invoice_id, invoiceId);
        assert.equal(chargeTx.metadata.kill_bill_payment_id, view.ids.kill_bill_payment_id);
        assert.equal(chargeTx.metadata.kill_bill_transaction_id, view.ids.kill_bill_transaction_id);
        assert.equal(chargeTx.metadata.kill_bill_transaction_external_key, view.ids.kill_bill_transaction_external_key);
        assert.equal(chargeTx.metadata.kind, 'charge');
        assert.deepEqual(postsFor(chargeRef).map((post) => post.outcome), ['posted']);
        assert.equal(postsFor(chargeRef)[0]?.idempotencyKey, chargeRef);
        // Ledger v2.4.12 balance check: the outside-world charge source requires force: true.
        const chargePostBody = JSON.parse(postsFor(chargeRef)[0]!.rawBody) as Record<string, unknown>;
        assert.equal(chargePostBody.force, true);
        await assert.rejects(
          () => formanceClient.createTransaction({
            idempotencyKey: 'p09-unforced-external-probe:charge',
            body: {
              postings: [{ source: 'external:org-a', destination: 'processor:clearing', amount: 1, asset: 'USD/2' }],
              reference: 'p09-unforced-external-probe:charge',
              metadata: { kind: 'charge' },
            },
          }),
          (error: unknown) => error instanceof P09AdapterFailure && error.kind === 'rejected' && error.status === 400,
        );
        assert.deepEqual(formance.volume('processor:clearing', 'USD/2'), { input: 12000, output: 0, balance: 12000 });
        assert.deepEqual(formance.volume('external:org-a', 'USD/2'), { input: 0, output: 12000, balance: -12000 });
        assert.deepEqual(formance.volume('copperline:bank', 'USD/2'), null);
        const ledgerTx = await formanceClient.getTransaction(view.ids.formance_charge_transaction_id!);
        assert.equal(ledgerTx.reference, chargeRef);
        assert.equal(ledgerTx.postings[0]?.amount, 12000);
        const clearingAccount = await formanceClient.getAccount('processor:clearing');
        assert.deepEqual(clearingAccount?.volumes['USD/2'], { input: 12000, output: 0, balance: 12000 });

        // Operator ERPNext: one submitted Sales Invoice mirror and one Receive Payment Entry.
        assert.ok(view.ids.erp_sales_invoice);
        assert.ok(view.ids.erp_payment_entry);
        assert.equal(view.ids.erp_journal_entry, null);
        const salesInvoices = erp.docsOf('Sales Invoice');
        assert.equal(salesInvoices.length, 1);
        const salesInvoice = salesInvoices[0]!;
        assert.equal(salesInvoice.name, view.ids.erp_sales_invoice);
        assert.equal(salesInvoice.docstatus, 1);
        assert.equal(salesInvoice.po_no, view.business_payment_ref);
        assert.equal(salesInvoice.grand_total, 120);
        assert.equal(salesInvoice.outstanding_amount, 0);
        // ERPNext v16.64.0 leaves paid_amount at 0 for non-POS invoices; the applied
        // Payment Entry clears outstanding_amount and sets status to Paid.
        assert.equal(salesInvoice.paid_amount, 0);
        assert.equal(salesInvoice.status, 'Paid');
        assert.equal(salesInvoice.company, 'Copperline Labs');
        assert.equal(salesInvoice.customer, 'Copperline Synthetic Customer');
        const paymentEntries = erp.docsOf('Payment Entry');
        assert.equal(paymentEntries.length, 1);
        const paymentEntry = paymentEntries[0]!;
        assert.equal(paymentEntry.name, view.ids.erp_payment_entry);
        assert.equal(paymentEntry.docstatus, 1);
        assert.equal(paymentEntry.payment_type, 'Receive');
        assert.equal(paymentEntry.reference_no, view.business_payment_ref);
        assert.equal(paymentEntry.paid_from, 'Debtors - CL');
        assert.equal(paymentEntry.paid_to, 'Processor Clearing - CL');
        assert.equal(paymentEntry.paid_amount, 120);
        assert.equal(paymentEntry.received_amount, 120);
        assert.equal(paymentEntry.party_type, 'Customer');
        assert.equal(paymentEntry.party, 'Copperline Synthetic Customer');
        assert.equal((paymentEntry.references as Array<Record<string, unknown>>).length, 1);
        assert.deepEqual((paymentEntry.references as Array<Record<string, unknown>>)[0], {
          reference_doctype: 'Sales Invoice',
          reference_name: view.ids.erp_sales_invoice,
          total_amount: 120,
          outstanding_amount: 120,
          allocated_amount: 120,
        });
        assert.equal(erp.count('Journal Entry'), 0);
        const erpReadback = await erpClient.getDoc('Payment Entry', view.ids.erp_payment_entry!);
        assert.equal(erpReadback?.docstatus, 1);
        assert.equal(erpReadback?.reference_no, view.business_payment_ref);

        // Durable steps record the flow.
        const stepNames = stepsOf(view);
        for (const expectedStep of [
          'charge_requested', 'kill_bill_account_ready', 'kill_bill_invoice_verified',
          'erp_sales_invoice_mirrored', 'payment_attempting', 'payment_result',
          'formance_charge_intent', 'formance_charge_posted', 'erp_payment_entry_posted',
          'settlement_scheduled',
        ]) {
          assert.ok(stepNames.includes(expectedStep), `missing step ${expectedStep}: ${stepNames.join(',')}`);
        }

        // Idempotent replay of the same request returns the stored view with no native calls.
        const triggersBefore = kb.paymentTriggerPosts;
        const formancePostsBefore = formance.postCount();
        const erpCallsBefore = erp.calls.length;
        const replayed = await create(analyst, input);
        assert.deepEqual(replayed, view);
        assert.equal(kb.paymentTriggerPosts, triggersBefore);
        assert.equal(formance.postCount(), formancePostsBefore);
        assert.equal(erp.calls.length, erpCallsBefore);
        const requestConflict = await analyst.inject({
          method: 'POST', url: '/api/v1/charges',
          payload: { ...input, amount_minor: 13000 },
        });
        assert.equal(requestConflict.statusCode, 409);
        assert.deepEqual(requestConflict.json(), { error: 'request_conflict' });
        const invoiceConflict = await analyst.inject({
          method: 'POST', url: '/api/v1/charges',
          payload: { ...input, request_id: 'p09-success-1-second-request' },
        });
        assert.equal(invoiceConflict.statusCode, 409);
        assert.deepEqual(invoiceConflict.json(), { error: 'charge_exists_for_invoice' });
        assert.equal(kb.paymentTriggerPosts, triggersBefore);

        // P08 link only: one read surface on the case shows the tuple and every ID.
        const readerCharge = await getCharge(reader, view.business_payment_ref);
        assert.deepEqual(readerCharge, view);
        const billing = await call<CaseBillingReadType>(
          analyst, `/api/v1/cases/${caseA.case_id}/billing`, 200,
        );
        assert.ok(Value.Check(CaseBillingRead, billing));
        assert.deepEqual(billing, {
          v: '1.0', case_id: caseA.case_id, org_id: 'org-a', charges: [view],
        });
        const readerBilling = await call<CaseBillingReadType>(
          reader, `/api/v1/cases/${caseA.case_id}/billing`, 200,
        );
        assert.deepEqual(readerBilling, billing);
        const outsiderBilling = await outsider.inject(`/api/v1/cases/${caseA.case_id}/billing`);
        assert.equal(outsiderBilling.statusCode, 403);
        const missingBilling = await reader.inject(
          '/api/v1/cases/00000000-0000-4000-8000-000000000000/billing',
        );
        assert.equal(missingBilling.statusCode, 404);
        assert.deepEqual(missingBilling.json(), { error: 'case_not_found' });
        const ownerCharge = await getCharge(owner, view.business_payment_ref);
        assert.equal(ownerCharge.workflow_status, 'succeeded');
      });

      await t.test('before due nothing moves; a restarted worker across due time settles exactly once', async () => {
        const ref = state.successRef!;
        const view = state.successView!;
        const chargeRef = LEDGER_REF(ref, 'charge');
        const settlementRef = LEDGER_REF(ref, 'settlement');

        const beforeDue = await runSettlementWorker(worker());
        assert.ok(Value.Check(SettlementWorkerResult, beforeDue));
        assert.equal(beforeDue.due, 0);
        assert.equal(beforeDue.processed, 0);
        assert.deepEqual(beforeDue.runs, []);
        assert.equal(formance.transactionsFor(settlementRef).length, 0);
        assert.deepEqual(formance.volume('processor:clearing', 'USD/2'), {
          input: 12000, output: 0, balance: 12000,
        });
        assert.equal(formance.volume('copperline:bank', 'USD/2'), null);
        assert.equal(erp.count('Journal Entry'), 0);
        const unchanged = await getCharge(analyst, ref);
        assert.equal(unchanged.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(unchanged.settlement_job?.status, 'scheduled');

        // Cross the due time with a brand-new bridge instance (worker restart).
        const settleAt = view.settle_at;
        time.advanceTo(new Date(Date.parse(settleAt) + 5000).toISOString());
        const restarted = worker();
        const result = await runSettlementWorker(restarted);
        assert.ok(Value.Check(SettlementWorkerResult, result));
        assert.equal(result.due, 1);
        assert.equal(result.processed, 1);
        assert.equal(result.runs.length, 1);
        assert.equal(result.runs[0]?.business_payment_ref, ref);
        assert.equal(result.runs[0]?.outcome, 'settled');
        assert.equal(result.runs[0]?.status_line, 'SUCCESS / SETTLED / RECONCILED');

        const settled = await getCharge(analyst, ref);
        assert.deepEqual(settled.status, {
          kill_bill_payment: 'SUCCESS',
          formance_settlement: 'SETTLED',
          erpnext_mirror: 'RECONCILED',
        });
        assert.equal(settled.status_line, 'SUCCESS / SETTLED / RECONCILED');
        assert.equal(settled.workflow_status, 'settled');
        assert.equal(settled.needs_reconciliation, false);
        assert.equal(settled.settlement_job?.status, 'settled');
        assert.equal(settled.settlement_job?.settled_at !== null, true);
        assert.equal(settled.ids.formance_settlement_reference, settlementRef);
        assert.ok(settled.ids.formance_settlement_transaction_id);
        assert.ok(settled.ids.erp_journal_entry);
        assert.equal(result.runs[0]?.formance_transaction_id, settled.ids.formance_settlement_transaction_id);
        assert.equal(result.runs[0]?.erp_journal_entry, settled.ids.erp_journal_entry);

        // Exactly one Formance settlement posting moving clearing -> bank.
        const settlementTransactions = formance.transactionsFor(settlementRef);
        assert.equal(settlementTransactions.length, 1);
        const settlementTx = settlementTransactions[0]!;
        assert.equal(String(settlementTx.id), settled.ids.formance_settlement_transaction_id);
        assert.deepEqual(settlementTx.postings, [{
          source: 'processor:clearing', destination: 'copperline:bank', amount: 12000, asset: 'USD/2',
        }]);
        assert.equal(settlementTx.metadata.business_payment_ref, ref);
        assert.equal(settlementTx.metadata.org_id, 'org-a');
        assert.equal(settlementTx.metadata.kill_bill_account_id, settled.ids.kill_bill_account_id);
        assert.equal(settlementTx.metadata.kill_bill_invoice_id, view.ids.kill_bill_invoice_id);
        assert.equal(settlementTx.metadata.kill_bill_payment_id, settled.ids.kill_bill_payment_id);
        assert.equal(settlementTx.metadata.kill_bill_transaction_id, settled.ids.kill_bill_transaction_id);
        assert.equal(settlementTx.metadata.kill_bill_transaction_external_key, settled.ids.kill_bill_transaction_external_key);
        assert.equal(settlementTx.metadata.formance_charge_transaction_id, settled.ids.formance_charge_transaction_id);
        assert.equal(settlementTx.metadata.kind, 'settlement');
        // Settlements keep Ledger v2.4.12 balance checks enabled (no force flag).
        assert.equal('force' in (JSON.parse(postsFor(settlementRef)[0]!.rawBody) as Record<string, unknown>), false);
        assert.deepEqual(formance.volume('processor:clearing', 'USD/2'), {
          input: 12000, output: 12000, balance: 0,
        });
        assert.deepEqual(formance.volume('copperline:bank', 'USD/2'), {
          input: 12000, output: 0, balance: 12000,
        });
        assert.equal(formance.transactionsFor(chargeRef).length, 1);
        assert.equal(erp.count('Payment Entry'), 1);

        // Exactly one linked operator Journal Entry: Dr Synthetic Bank, Cr Processor Clearing.
        const journalEntries = erp.docsOf('Journal Entry');
        assert.equal(journalEntries.length, 1);
        const journalEntry = journalEntries[0]!;
        assert.equal(journalEntry.name, settled.ids.erp_journal_entry);
        assert.equal(journalEntry.docstatus, 1);
        assert.equal(journalEntry.voucher_type, 'Journal Entry');
        assert.equal(journalEntry.cheque_no, ref);
        assert.equal(journalEntry.company, 'Copperline Labs');
        assert.equal(journalEntry.total_debit, 120);
        assert.equal(journalEntry.total_credit, 120);
        const jeAccounts = journalEntry.accounts as Array<Record<string, unknown>>;
        assert.equal(jeAccounts.length, 2);
        assert.deepEqual(jeAccounts[0], {
          account: 'Synthetic Bank - CL',
          debit_in_account_currency: 120, credit_in_account_currency: 0, exchange_rate: 1,
          debit: 120, credit: 0, cost_center: 'Main - CL',
        });
        assert.deepEqual(jeAccounts[1], {
          account: 'Processor Clearing - CL',
          debit_in_account_currency: 0, credit_in_account_currency: 120, exchange_rate: 1,
          debit: 0, credit: 120, cost_center: 'Main - CL',
        });
        const postedSteps = stepsOf(settled);
        assert.ok(postedSteps.includes('formance_settlement_posted'));
        assert.ok(postedSteps.includes('erp_journal_entry_posted'));
        assert.ok(postedSteps.includes('settlement_completed'));
        assert.equal(postedSteps.filter((step) => step === 'settlement_completed').length, 1);
        assert.equal(kb.paymentTriggerPosts, 1);

        // Independent readbacks in both downstream systems agree with the case view.
        const ledgerAccount = await formanceClient.getAccount('copperline:bank');
        assert.deepEqual(ledgerAccount?.volumes['USD/2'], { input: 12000, output: 0, balance: 12000 });
        const ledgerSettlement = await formanceClient.getTransaction(settled.ids.formance_settlement_transaction_id!);
        assert.equal(ledgerSettlement.reference, settlementRef);
        const erpReadback = await erpClient.getDoc('Journal Entry', settled.ids.erp_journal_entry!);
        assert.equal(erpReadback?.docstatus, 1);
        assert.equal(erpReadback?.total_debit, 120);

        // A second fresh worker pass and a replay add nothing.
        const triggerCount = kb.paymentTriggerPosts;
        const replay = await runSettlementWorker(worker());
        assert.equal(replay.due, 0);
        assert.equal(replay.processed, 0);
        assert.equal(formance.transactionsFor(settlementRef).length, 1);
        assert.equal(erp.count('Journal Entry'), 1);
        assert.equal(erp.count('Payment Entry'), 1);
        assert.equal(kb.paymentTriggerPosts, triggerCount);
        await assert.rejects(
          () => pool.query(
            `UPDATE p09_settlement_jobs SET status='scheduled' WHERE lab_id='copperline' AND business_payment_ref=$1`,
            [ref],
          ),
          /settled and immutable/,
        );
      });

      await t.test('worker crash resume and concurrent replay create nothing new', async () => {
        // (a) A worker claimed the job (settling) and died; a fresh worker finishes once.
        const invoiceA = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleA = futureSettle();
        const viewA = await create(analyst, chargeInput('p09-crash-claim', invoiceA, { settle_at: settleA }));
        const refA = viewA.business_payment_ref;
        await pool.query(
          `UPDATE p09_settlement_jobs SET status='settling', updated_at=clock_timestamp()
           WHERE lab_id='copperline' AND business_payment_ref=$1`,
          [refA],
        );
        time.advanceTo(new Date(Date.parse(settleA) + 5000).toISOString());
        const crashRun = await runSettlementWorker(worker());
        assert.equal(crashRun.due, 1);
        assert.equal(crashRun.processed, 1);
        assert.equal(crashRun.runs[0]?.outcome, 'settled');
        assert.equal(formance.transactionsFor(LEDGER_REF(refA, 'settlement')).length, 1);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refA).length, 1);
        const settledA = await getCharge(analyst, refA);
        assert.equal(settledA.status_line, 'SUCCESS / SETTLED / RECONCILED');

        // (b) A crash between the Formance settlement commit and the bridge link:
        // the fresh worker finds the existing posting by reference and posts no duplicate.
        const invoiceB = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleB = futureSettle();
        const viewB = await create(analyst, chargeInput('p09-crash-formance', invoiceB, { settle_at: settleB }));
        const refB = viewB.business_payment_ref;
        const settlementRefB = LEDGER_REF(refB, 'settlement');
        await formanceClient.createTransaction({
          idempotencyKey: settlementRefB,
          body: {
            postings: [{
              source: 'processor:clearing', destination: 'copperline:bank', amount: 12000, asset: 'USD/2',
            }],
            reference: settlementRefB,
            metadata: {
              business_payment_ref: refB,
              org_id: 'org-a',
              kill_bill_account_id: viewB.ids.kill_bill_account_id!,
              kill_bill_invoice_id: viewB.ids.kill_bill_invoice_id,
              kill_bill_payment_id: viewB.ids.kill_bill_payment_id!,
              kill_bill_transaction_id: viewB.ids.kill_bill_transaction_id!,
              kill_bill_transaction_external_key: viewB.ids.kill_bill_transaction_external_key!,
              formance_charge_transaction_id: viewB.ids.formance_charge_transaction_id!,
              kind: 'settlement',
            },
          },
        });
        await pool.query(
          `UPDATE p09_settlement_jobs SET status='settling', updated_at=clock_timestamp()
           WHERE lab_id='copperline' AND business_payment_ref=$1`,
          [refB],
        );
        time.advanceTo(new Date(Date.parse(settleB) + 5000).toISOString());
        const resumeRun = await runSettlementWorker(worker());
        assert.equal(resumeRun.due, 1);
        assert.equal(resumeRun.processed, 1);
        assert.equal(resumeRun.runs[0]?.outcome, 'settled');
        assert.equal(formance.transactionsFor(settlementRefB).length, 1);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refB).length, 1);
        const settledB = await getCharge(analyst, refB);
        assert.equal(settledB.status_line, 'SUCCESS / SETTLED / RECONCILED');
        assert.ok(stepsOf(settledB).includes('formance_settlement_recovered'));
        assert.ok(!stepsOf(settledB).includes('formance_settlement_posted'));

        // (c) The same due job replayed concurrently by two fresh workers settles once.
        const invoiceC = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleC = futureSettle();
        const viewC = await create(analyst, chargeInput('p09-concurrent-replay', invoiceC, { settle_at: settleC }));
        const refC = viewC.business_payment_ref;
        time.advanceTo(new Date(Date.parse(settleC) + 5000).toISOString());
        const [runOne, runTwo] = await Promise.all([
          runSettlementWorker(worker()),
          runSettlementWorker(worker()),
        ]);
        assert.ok(Value.Check(SettlementWorkerResult, runOne));
        assert.ok(Value.Check(SettlementWorkerResult, runTwo));
        assert.equal(runOne.processed + runTwo.processed, 1);
        assert.equal(formance.transactionsFor(LEDGER_REF(refC, 'settlement')).length, 1);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refC).length, 1);
        const settledC = await getCharge(analyst, refC);
        assert.equal(settledC.status_line, 'SUCCESS / SETTLED / RECONCILED');
      });

      await t.test('ERROR -> PAYMENT_FAILURE and CANCELED -> PLUGIN_FAILURE create no downstream movement', async () => {
        for (const [scenario, pluginProperty, expected] of [
          ['error', 'ACTION_RETURN_PLUGIN_STATUS_ERROR', 'PAYMENT_FAILURE'],
          ['canceled', 'ACTION_RETURN_PLUGIN_STATUS_CANCELED', 'PLUGIN_FAILURE'],
        ] as const) {
          const invoiceId = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
          const requestId = `p09-${scenario}`;
          const beforePe = erp.count('Payment Entry');
          const beforeJe = erp.count('Journal Entry');
          const beforeFormancePosts = formance.postCount();
          const view = await create(analyst, chargeInput(requestId, invoiceId, {
            attempt_scenario: scenario, settle_at: parkedSettle(),
          }));
          assert.deepEqual(view.status, {
            kill_bill_payment: expected,
            formance_settlement: 'NONE',
            erpnext_mirror: 'OPEN',
          }, `${scenario} tuple`);
          assert.equal(view.status_line, `${expected} / NONE / OPEN`);
          assert.equal(view.workflow_status, 'failed');
          assert.equal(view.needs_reconciliation, false);
          assert.equal(view.settlement_job, null);
          assert.ok(view.ids.kill_bill_payment_id);
          assert.ok(view.ids.kill_bill_transaction_id);
          assert.equal(view.ids.erp_payment_entry, null);
          assert.equal(view.ids.formance_charge_transaction_id, null);
          assert.ok(view.ids.erp_sales_invoice);
          const attempts = attemptsFor(view.business_payment_ref);
          assert.equal(attempts.length, 1);
          assert.deepEqual(attempts[0]?.pluginProperties, [`${pluginProperty}=purchasePayment`]);
          assert.equal(attempts[0]?.status, expected);
          const payment = kb.payments.get(view.ids.kill_bill_payment_id!);
          assert.equal(payment?.transactions[0]?.status, expected);

          assert.equal(formance.transactionsFor(LEDGER_REF(view.business_payment_ref, 'charge')).length, 0);
          assert.equal(formance.postCount(), beforeFormancePosts);
          assert.equal(erp.count('Payment Entry'), beforePe);
          assert.equal(erp.count('Journal Entry'), beforeJe);
          const salesInvoice = erp.docs.get('Sales Invoice')?.get(view.ids.erp_sales_invoice!);
          assert.equal(salesInvoice?.docstatus, 1);
          assert.equal(salesInvoice?.status, 'Unpaid');
          assert.equal(salesInvoice?.outstanding_amount, 120);
          const jobs = await pool.query(
            `SELECT 1 FROM p09_settlement_jobs WHERE lab_id='copperline' AND business_payment_ref=$1`,
            [view.business_payment_ref],
          );
          assert.equal(jobs.rowCount, 0);

          // A refresh never issues a second payment attempt and keeps the failure terminal.
          const triggersBefore = kb.paymentTriggerPosts;
          const refreshed = await refresh(analyst, view.business_payment_ref);
          assert.equal(kb.paymentTriggerPosts, triggersBefore);
          assert.equal(attemptsFor(view.business_payment_ref).length, 1);
          assert.deepEqual(refreshed.status, view.status);
          assert.equal(refreshed.workflow_status, 'failed');
          assert.equal(formance.transactionsFor(LEDGER_REF(view.business_payment_ref, 'charge')).length, 0);
        }
      });

      await t.test('PENDING stays unresolved, then a later authoritative SUCCESS moves it forward', async () => {
        const invoiceId = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const beforePe = erp.count('Payment Entry');
        const triggersBefore = kb.paymentTriggerPosts;
        const view = await create(analyst, chargeInput('p09-pending', invoiceId, {
          attempt_scenario: 'pending', settle_at: parkedSettle(),
        }));
        const ref = view.business_payment_ref;
        assert.deepEqual(view.status, {
          kill_bill_payment: 'PENDING', formance_settlement: 'NONE', erpnext_mirror: 'OPEN',
        });
        assert.equal(view.status_line, 'PENDING / NONE / OPEN');
        assert.equal(view.workflow_status, 'pending');
        assert.equal(view.needs_reconciliation, false);
        assert.equal(view.settlement_job, null);
        assert.ok(view.ids.kill_bill_payment_id);
        assert.equal(view.ids.erp_payment_entry, null);
        assert.equal(view.ids.formance_charge_transaction_id, null);
        assert.equal(formance.transactionsFor(LEDGER_REF(ref, 'charge')).length, 0);
        assert.equal(erp.count('Payment Entry'), beforePe);
        assert.deepEqual(attemptsFor(ref)[0]?.pluginProperties, [
          'ACTION_RETURN_PLUGIN_STATUS_PENDING=purchasePayment',
        ]);

        assert.equal(kb.paymentTriggerPosts, triggersBefore + 1);
        const stillPending = await refresh(analyst, ref);
        assert.deepEqual(stillPending.status, view.status);
        assert.equal(attemptsFor(ref).length, 1);
        assert.equal(kb.paymentTriggerPosts, triggersBefore + 1);
        assert.equal(formance.transactionsFor(LEDGER_REF(ref, 'charge')).length, 0);
        assert.equal(erp.count('Payment Entry'), beforePe);

        // The plugin/Janitor later resolves the same transaction to terminal SUCCESS.
        assert.equal(kb.setTransactionStatus(`${ref}:attempt`, 'SUCCESS'), 1);
        const resolved = await refresh(analyst, ref);
        assert.deepEqual(resolved.status, {
          kill_bill_payment: 'SUCCESS', formance_settlement: 'PENDING_SETTLEMENT', erpnext_mirror: 'OPEN',
        });
        assert.equal(resolved.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(resolved.workflow_status, 'succeeded');
        assert.equal(resolved.settlement_job?.status, 'scheduled');
        assert.equal(attemptsFor(ref).length, 1);
        assert.equal(kb.paymentTriggerPosts, triggersBefore + 1);
        assert.equal(formance.transactionsFor(LEDGER_REF(ref, 'charge')).length, 1);
        assert.equal(erp.count('Payment Entry'), beforePe + 1);
      });

      await t.test('timeout/unknown never retries a charge; a lost success reply is recovered by lineage readback', async () => {
        // Timeout before commit: no lineage exists -> needs_reconciliation, no retry, no downstream.
        const invoiceA = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const beforePe = erp.count('Payment Entry');
        const formancePostsBefore = formance.postCount();
        const triggersBeforeA = kb.paymentTriggerPosts;
        kb.timeoutBeforeCommitOnce = true;
        const viewA = await create(analyst, chargeInput('p09-timeout-before', invoiceA, {
          settle_at: parkedSettle(),
        }));
        const refA = viewA.business_payment_ref;
        assert.deepEqual(viewA.status, {
          kill_bill_payment: 'UNKNOWN', formance_settlement: 'NONE', erpnext_mirror: 'OPEN',
        });
        assert.equal(viewA.status_line, 'UNKNOWN / NONE / OPEN');
        assert.equal(viewA.workflow_status, 'needs_reconciliation');
        assert.equal(viewA.needs_reconciliation, true);
        assert.equal(viewA.reconciliation_reason, 'kill_bill_payment_unknown');
        assert.equal(viewA.settlement_job, null);
        assert.equal(viewA.ids.kill_bill_payment_id, null);
        assert.equal(viewA.ids.kill_bill_transaction_id, null);
        assert.equal(viewA.ids.kill_bill_transaction_external_key, `${refA}:attempt`);
        assert.equal(viewA.ids.erp_payment_entry, null);
        assert.equal(viewA.ids.formance_charge_transaction_id, null);
        assert.equal(attemptsFor(refA).length, 1);
        assert.equal(formance.transactionsFor(LEDGER_REF(refA, 'charge')).length, 0);
        assert.equal(formance.postCount(), formancePostsBefore);
        assert.equal(erp.count('Payment Entry'), beforePe);
        assert.equal(kb.setTransactionStatus(`${refA}:attempt`, 'SUCCESS'), 0);
        const replayRefused = await analyst.inject({
          method: 'POST', url: `/api/v1/charges/${refA}/refreshes`,
        });
        assert.equal(replayRefused.statusCode, 409);
        assert.deepEqual(replayRefused.json(), { error: 'reconciliation_required' });
        assert.equal(attemptsFor(refA).length, 1);
        assert.equal(kb.paymentTriggerPosts, triggersBeforeA + 1);
        assert.equal(formance.transactionsFor(LEDGER_REF(refA, 'charge')).length, 0);
        assert.equal(erp.count('Payment Entry'), beforePe);

        // Timeout after commit: the payment actually exists; lineage readback recovers it once.
        const invoiceB = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const formancePostsB = formance.postCount();
        const triggersBeforeB = kb.paymentTriggerPosts;
        kb.dropPaymentResponseAfterCommitOnce = true;
        const viewB = await create(analyst, chargeInput('p09-timeout-after', invoiceB, {
          settle_at: parkedSettle(),
        }));
        const refB = viewB.business_payment_ref;
        assert.deepEqual(viewB.status, {
          kill_bill_payment: 'SUCCESS', formance_settlement: 'PENDING_SETTLEMENT', erpnext_mirror: 'OPEN',
        });
        assert.equal(viewB.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(viewB.workflow_status, 'succeeded');
        assert.equal(viewB.needs_reconciliation, false);
        assert.equal(viewB.settlement_job?.status, 'scheduled');
        assert.equal(attemptsFor(refB).length, 1);
        assert.equal(kb.paymentTriggerPosts, triggersBeforeB + 1);
        const lineageB = kb.paymentsForAccount(kb.accountByExternalKey('org-a')!.accountId)
          .flatMap((payment) => payment.transactions)
          .filter((tx) => tx.transactionExternalKey === `${refB}:attempt`);
        assert.equal(lineageB.length, 1);
        assert.equal(viewB.ids.kill_bill_payment_id, lineageB[0]?.paymentId);
        assert.equal(viewB.ids.kill_bill_transaction_id, lineageB[0]?.transactionId);
        assert.equal(formance.transactionsFor(LEDGER_REF(refB, 'charge')).length, 1);
        assert.equal(formance.postCount(), formancePostsB + 1);
        assert.equal(erp.count('Payment Entry'), beforePe + 1);
      });

      await t.test('dropped replies after succeeded writes are recovered by reference, not duplicated', async () => {
        // Formance charge reply dropped after the transaction committed.
        const invoiceA = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const beforePe = erp.count('Payment Entry');
        formance.dropResponseAfterCommitOnce = true;
        const viewA = await create(analyst, chargeInput('p09-drop-formance-charge', invoiceA, {
          settle_at: parkedSettle(),
        }));
        const refA = viewA.business_payment_ref;
        const chargeRefA = LEDGER_REF(refA, 'charge');
        assert.equal(viewA.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(viewA.needs_reconciliation, false);
        assert.equal(viewA.ids.formance_charge_transaction_id, String(formance.transactionsFor(chargeRefA)[0]?.id));
        assert.equal(formance.transactionsFor(chargeRefA).length, 1);
        assert.deepEqual(postsFor(chargeRefA).map((post) => post.outcome), ['dropped_after_commit']);
        assert.ok(stepsOf(viewA).includes('formance_charge_recovered'));
        assert.ok(!stepsOf(viewA).includes('formance_charge_posted'));
        assert.equal(erp.count('Payment Entry'), beforePe + 1);

        // ERPNext Payment Entry insert reply dropped after the draft committed.
        const invoiceB = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const beforePeB = erp.count('Payment Entry');
        erp.dropInsertOnce = 'Payment Entry';
        const viewB = await create(analyst, chargeInput('p09-drop-erp-insert', invoiceB, {
          settle_at: parkedSettle(),
        }));
        const refB = viewB.business_payment_ref;
        assert.equal(viewB.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(viewB.needs_reconciliation, false);
        const entriesB = erp.docsOf('Payment Entry').filter((doc) => doc.reference_no === refB);
        assert.equal(entriesB.length, 1);
        assert.equal(entriesB[0]?.docstatus, 1);
        assert.equal(viewB.ids.erp_payment_entry, entriesB[0]?.name);
        assert.equal(erp.count('Payment Entry'), beforePeB + 1);
        assert.ok(stepsOf(viewB).includes('erp_payment_entry_recovered'));

        // Formance settlement reply dropped inside the worker after the posting committed.
        const invoiceC = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleC = futureSettle();
        const viewC = await create(analyst, chargeInput('p09-drop-formance-settle', invoiceC, { settle_at: settleC }));
        const refC = viewC.business_payment_ref;
        const settlementRefC = LEDGER_REF(refC, 'settlement');
        time.advanceTo(new Date(Date.parse(settleC) + 5000).toISOString());
        formance.dropResponseAfterCommitOnce = true;
        const run = await runSettlementWorker(worker());
        assert.equal(run.processed, 1);
        assert.equal(run.runs[0]?.outcome, 'settled');
        assert.equal(formance.transactionsFor(settlementRefC).length, 1);
        assert.deepEqual(postsFor(settlementRefC).map((post) => post.outcome), ['dropped_after_commit']);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refC).length, 1);
        const settledC = await getCharge(analyst, refC);
        assert.equal(settledC.status_line, 'SUCCESS / SETTLED / RECONCILED');
        assert.ok(stepsOf(settledC).includes('formance_settlement_recovered'));
        assert.ok(!stepsOf(settledC).includes('formance_settlement_posted'));

        // A transient Formance failure before commit is retried once with the same key and body.
        const invoiceD = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        formance.failPostBeforeCommitOnce = true;
        const viewD = await create(analyst, chargeInput('p09-formance-retry', invoiceD, {
          settle_at: parkedSettle(),
        }));
        const chargeRefD = LEDGER_REF(viewD.business_payment_ref, 'charge');
        assert.equal(viewD.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(formance.transactionsFor(chargeRefD).length, 1);
        const retryPosts = postsFor(chargeRefD);
        assert.deepEqual(retryPosts.map((post) => post.outcome), ['failed_before_commit', 'posted']);
        assert.equal(retryPosts[0]?.idempotencyKey, chargeRefD);
        assert.equal(retryPosts[1]?.idempotencyKey, chargeRefD);
        assert.equal(retryPosts[0]?.rawBody, retryPosts[1]?.rawBody);
      });

      await t.test('an unavailable destination or a mismatch reconciles, pauses the job and fabricates nothing', async () => {
        // (a) Formance unavailable during the charge: Kill Bill success is kept, no Payment Entry, no job.
        const invoiceA = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const beforePe = erp.count('Payment Entry');
        const triggersBefore = kb.paymentTriggerPosts;
        formance.down = true;
        const viewA = await create(analyst, chargeInput('p09-formance-down', invoiceA, {
          settle_at: parkedSettle(),
        }));
        const refA = viewA.business_payment_ref;
        formance.down = false;
        assert.deepEqual(viewA.status, {
          kill_bill_payment: 'SUCCESS', formance_settlement: 'NEEDS_RECONCILIATION', erpnext_mirror: 'OPEN',
        });
        assert.equal(viewA.status_line, 'SUCCESS / NEEDS_RECONCILIATION / OPEN');
        assert.equal(viewA.workflow_status, 'needs_reconciliation');
        assert.equal(viewA.needs_reconciliation, true);
        assert.equal(viewA.reconciliation_reason, 'formance_unknown');
        assert.equal(viewA.settlement_job, null);
        assert.equal(viewA.ids.erp_payment_entry, null);
        assert.equal(viewA.ids.formance_charge_transaction_id, null);
        assert.equal(attemptsFor(refA).length, 1);
        assert.equal(kb.paymentTriggerPosts, triggersBefore + 1);
        assert.equal(formance.transactionsFor(LEDGER_REF(refA, 'charge')).length, 0);
        assert.equal(erp.count('Payment Entry'), beforePe);
        assert.equal((await analyst.inject({
          method: 'POST', url: `/api/v1/charges/${refA}/refreshes`,
        })).statusCode, 409);

        // (b) Kill Bill unavailable at settlement due time: job paused, nothing posted downstream.
        const invoiceB = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleB = futureSettle();
        const viewB = await create(analyst, chargeInput('p09-kb-down-settle', invoiceB, { settle_at: settleB }));
        const refB = viewB.business_payment_ref;
        const triggersBeforeB = kb.paymentTriggerPosts;
        time.advanceTo(new Date(Date.parse(settleB) + 5000).toISOString());
        kb.down = true;
        const kbDownRun = await runSettlementWorker(worker());
        kb.down = false;
        assert.equal(kbDownRun.due, 1);
        assert.equal(kbDownRun.processed, 1);
        assert.equal(kbDownRun.runs[0]?.outcome, 'needs_reconciliation');
        const pausedB = await getCharge(analyst, refB);
        assert.deepEqual(pausedB.status, {
          kill_bill_payment: 'SUCCESS', formance_settlement: 'PENDING_SETTLEMENT', erpnext_mirror: 'OPEN',
        });
        assert.equal(pausedB.status_line, 'SUCCESS / PENDING_SETTLEMENT / OPEN');
        assert.equal(pausedB.workflow_status, 'needs_reconciliation');
        assert.equal(pausedB.needs_reconciliation, true);
        assert.equal(pausedB.reconciliation_reason, 'kill_bill_unknown');
        assert.equal(pausedB.settlement_job?.status, 'paused');
        assert.equal(pausedB.settlement_job?.paused_reason, 'kill_bill_unknown');
        assert.equal(pausedB.settlement_job?.settled_at, null);
        assert.equal(formance.transactionsFor(LEDGER_REF(refB, 'settlement')).length, 0);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refB).length, 0);
        assert.equal(kb.paymentTriggerPosts, triggersBeforeB);
        const afterPauseB = await runSettlementWorker(worker());
        assert.equal(afterPauseB.due, 0);
        assert.equal(afterPauseB.processed, 0);
        assert.equal(formance.transactionsFor(LEDGER_REF(refB, 'settlement')).length, 0);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refB).length, 0);
        assert.equal((await analyst.inject({
          method: 'POST', url: `/api/v1/charges/${refB}/refreshes`,
        })).statusCode, 409);

        // (c) ERPNext unavailable at settlement due time: Formance settlement is kept,
        // the job pauses, no Journal Entry is fabricated and no replay posts again.
        const invoiceC = kb.seedInvoice({ externalKey: 'org-a', amount: 120 });
        const settleC = futureSettle();
        const viewC = await create(analyst, chargeInput('p09-erp-down-settle', invoiceC, { settle_at: settleC }));
        const refC = viewC.business_payment_ref;
        const settlementRefC = LEDGER_REF(refC, 'settlement');
        const triggersBeforeC = kb.paymentTriggerPosts;
        time.advanceTo(new Date(Date.parse(settleC) + 5000).toISOString());
        erp.down = true;
        const erpDownRun = await runSettlementWorker(worker());
        erp.down = false;
        assert.equal(erpDownRun.due, 1);
        assert.equal(erpDownRun.processed, 1);
        assert.equal(erpDownRun.runs[0]?.outcome, 'needs_reconciliation');
        const pausedC = await getCharge(analyst, refC);
        assert.deepEqual(pausedC.status, {
          kill_bill_payment: 'SUCCESS', formance_settlement: 'SETTLED', erpnext_mirror: 'NEEDS_RECONCILIATION',
        });
        assert.equal(pausedC.status_line, 'SUCCESS / SETTLED / NEEDS_RECONCILIATION');
        assert.equal(pausedC.workflow_status, 'needs_reconciliation');
        assert.equal(pausedC.needs_reconciliation, true);
        assert.equal(pausedC.reconciliation_reason, 'erpnext_unknown');
        assert.equal(pausedC.settlement_job?.status, 'paused');
        assert.equal(pausedC.ids.erp_journal_entry, null);
        assert.equal(formance.transactionsFor(settlementRefC).length, 1);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refC).length, 0);
        assert.equal(kb.paymentTriggerPosts, triggersBeforeC);
        const afterPauseC = await runSettlementWorker(worker());
        assert.equal(afterPauseC.due, 0);
        assert.equal(afterPauseC.processed, 0);
        assert.equal(formance.transactionsFor(settlementRefC).length, 1);
        assert.equal(erp.docsOf('Journal Entry').filter((doc) => doc.cheque_no === refC).length, 0);
        assert.equal((await analyst.inject({
          method: 'POST', url: `/api/v1/charges/${refC}/refreshes`,
        })).statusCode, 409);

        // (d) Kill Bill readback mismatch stops before any payment attempt.
        const invoiceD = kb.seedInvoice({ externalKey: 'org-a', amount: 130 });
        const beforePeD = erp.count('Payment Entry');
        const triggersBeforeD = kb.paymentTriggerPosts;
        const formancePostsBeforeD = formance.postCount();
        const viewD = await create(analyst, chargeInput('p09-invoice-mismatch', invoiceD, {
          settle_at: parkedSettle(),
        }));
        assert.deepEqual(viewD.status, {
          kill_bill_payment: 'NOT_STARTED', formance_settlement: 'NONE', erpnext_mirror: 'NOT_MIRRORED',
        });
        assert.equal(viewD.workflow_status, 'needs_reconciliation');
        assert.equal(viewD.needs_reconciliation, true);
        assert.equal(viewD.reconciliation_reason, 'kill_bill_invoice_amount_mismatch');
        assert.equal(viewD.settlement_job, null);
        assert.equal(viewD.ids.kill_bill_payment_id, null);
        assert.equal(viewD.ids.erp_sales_invoice, null);
        assert.equal(viewD.ids.formance_charge_transaction_id, null);
        assert.equal(kb.paymentTriggerPosts, triggersBeforeD);
        assert.equal(formance.postCount(), formancePostsBeforeD);
        assert.equal(erp.count('Payment Entry'), beforePeD);

        const reconciliations = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p09_reconciliations WHERE lab_id='copperline'`,
        );
        assert.ok((reconciliations.rows[0]?.n ?? 0) >= 5);
      });

      await t.test('immutability triggers, pins and no Payment Test configure call', async () => {
        const ref = state.successRef!;
        await assert.rejects(
          () => pool.query(`DELETE FROM p09_payments WHERE lab_id='copperline' AND business_payment_ref=$1`, [ref]),
          /cannot be deleted/,
        );
        await assert.rejects(
          () => pool.query(
            `UPDATE p09_payments SET amount_minor=1 WHERE lab_id='copperline' AND business_payment_ref=$1`,
            [ref],
          ),
          /identity is immutable/,
        );
        await assert.rejects(
          () => pool.query(
            `UPDATE p09_payment_links SET value='x'
             WHERE lab_id='copperline' AND business_payment_ref=$1`,
            [ref],
          ),
          /link is immutable/,
        );
        await assert.rejects(
          () => pool.query(
            `UPDATE p09_payment_steps SET step='x'
             WHERE lab_id='copperline' AND business_payment_ref=$1`,
            [ref],
          ),
          /step receipt is immutable/,
        );
        await assert.rejects(
          () => pool.query(
            `UPDATE p09_settlement_jobs SET settle_at='2026-12-23T00:00:00.000Z'
             WHERE lab_id='copperline' AND business_payment_ref=$1`,
            [ref],
          ),
          /settled and immutable/,
        );
        await assert.rejects(
          () => pool.query(`DELETE FROM p09_charge_requests WHERE lab_id='copperline' AND request_id='p09-success-1'`),
          /receipt is immutable/,
        );
        await assert.rejects(
          () => pool.query(`DELETE FROM p09_reconciliations WHERE lab_id='copperline'`),
          /receipt is immutable/,
        );
        assert.equal(config.pins.kill_bill, '0.24.22');
        assert.equal(config.pins.payment_test_plugin, '8.0.1');
        assert.equal(config.pins.formance_stack, 'v3.2.11');
        assert.equal(config.pins.formance_ledger, 'v2.4.12');
        assert.equal(config.pins.erpnext, 'v16.64.0');
        assert.equal(config.pins.frappe, 'v16.66.0');
        assert.equal(kb.configureCalls, 0);
        assert.ok(formance.calls.every((entry) => entry.path.startsWith('/api/ledger/v2/')));
      });

      await t.test('Payment Test 8.0.1 per-request property matching regression', async () => {
        // Payment Test 8.0.1 getAction('purchasePayment', props) only honors a property whose KEY
        // is a TestingStates.Actions enum name and whose VALUE is empty, "*" or "purchasePayment".
        // Legacy TEST_MODE / "=true" properties are ignored and yield PROCESSED (SUCCESS).
        const accountId = randomUUID();
        kb.accounts.set(accountId, {
          accountId, externalKey: 'org-regression', currency: 'USD', name: 'org-regression',
        });
        const trigger = async (properties: string[]): Promise<string | undefined> => {
          const query = new URLSearchParams();
          for (const property of properties) {
            const index = property.indexOf('=');
            const key = index <= 0 ? property : property.slice(0, index);
            const value = index <= 0 ? '' : property.slice(index + 1);
            query.append('pluginProperty', `${key}=${value}`);
          }
          const response = await fetch(
            `${kb.baseUrl}/1.0/kb/accounts/${accountId}/payments?${query.toString()}`,
            {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Killbill-ApiKey': KB_SETTINGS.apiKey,
              'X-Killbill-ApiSecret': KB_SETTINGS.apiSecret,
              'X-Killbill-CreatedBy': 'regression-test',
            },
              body: JSON.stringify({
                amount: 12, currency: 'USD', transactionType: 'PURCHASE',
                transactionExternalKey: 'regression',
              }),
            },
          );
          assert.equal(response.status, 201);
          const paymentId = response.headers.get('location')?.split('/').pop();
          const payment = await (await fetch(`${kb.baseUrl}/1.0/kb/payments/${paymentId}`, {
            headers: {
              'X-Killbill-ApiKey': KB_SETTINGS.apiKey, 'X-Killbill-ApiSecret': KB_SETTINGS.apiSecret,
            },
          })).json() as { transactions: Array<{ status: string }> };
          return payment.transactions[0]?.status;
        };
        assert.equal(await trigger(['TEST_MODE=P09_SCENARIO', 'ACTION_RETURN_PLUGIN_STATUS_ERROR=true']), 'SUCCESS');
        assert.equal(await trigger(['ACTION_RETURN_PLUGIN_STATUS_ERROR=authorizePayment']), 'SUCCESS');
        assert.equal(await trigger(['ACTION_RETURN_PLUGIN_STATUS_ERROR=purchasePayment']), 'PAYMENT_FAILURE');
        assert.equal(await trigger(['ACTION_RETURN_PLUGIN_STATUS_CANCELED=*']), 'PLUGIN_FAILURE');
        assert.equal(await trigger(['ACTION_RETURN_PLUGIN_STATUS_PENDING=']), 'PENDING');
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await Promise.all([kb.close(), formance.close(), erp.close()]);
    }
  });
});
