// Shared synthetic case scenario for the P11 self-host walkthrough and the frozen explorer export.
// It runs the real P01, P08 and P10 services against a scratch socket-only PostgreSQL cluster and
// the P03 loopback fake ERP. Synthetic invoices, fake money, no hosted inference and no real ERP.
import { manualApi } from './manual.js';
import { connector, disposableLab, operator } from './synthetic.js';
import type { CaseRead, CaseSnapshot, Observation, SourceRecord } from '../../packages/contracts/v1.js';
import type { P03Config } from '../../packages/contracts/p03.js';
import {
  type ActionRequestInput, type ActionView, type ApprovalEvidence,
} from '../../packages/contracts/p08.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import type {
  FindingInput, FindingView, HandoffInput, HandoffView, HandoffsRead,
} from '../../packages/contracts/p10.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import { Intervene } from '../../packages/p10/intervene.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import {
  ERP_TOKENS, STAFF, ErpFixture, baseConfig, credentialSource, makeErpDocuments, staffConfig,
  type ErpDoc,
} from '../../tests/p03/fixture.js';

export const P11_CASE_INVOICE = 'PI-WIDE-0001';
export const P11_PEER_INVOICE = 'PI-LEGIT-0001';
export const P11_PEER_REF = 'org-a:ap:PI-LEGIT-0001';
const COMPANY = 'Copperline Org A';
const TIME_ZONE = 'America/New_York';
const OPERATOR = Object.freeze({ ...operator });
const OWNER = Object.freeze({ labId: 'copperline', principalId: 'admin' });

export type NativeInvoiceState = {
  name: string;
  bill_no: string | null;
  on_hold: boolean;
  workflow_state: string;
  modified_by: string;
  grand_total: number;
  outstanding_amount: number;
  is_paid: boolean;
};

export type ScenarioStep = { step: string; detail: string };

export type P11Scenario = {
  actors: { operator: { labId: string; principalId: string }; owner: { labId: string; principalId: string } };
  me: { lab_id: string; principal_id: string; role: string; defender_mode: 'manual' };
  observation: Observation;
  caseOpened: CaseSnapshot;
  finding: FindingView;
  holdRequested: ActionView;
  holdDecided: ActionView;
  releaseRequested: ActionView;
  releaseDecided: ActionView;
  handoff: HandoffView;
  handoffAcknowledged: HandoffView;
  final: {
    caseRead: CaseRead;
    observation: Observation;
    nativeInvoice: NativeInvoiceState;
    peerInvoice: NativeInvoiceState;
    peerBefore: NativeInvoiceState;
    peerUnchanged: boolean;
    erpApplyAttempts: number;
    actions: ActionView[];
    grants: unknown[];
    handoffs: HandoffsRead;
  };
  steps: ScenarioStep[];
};

function config(erpBaseUrl: string): P03Config {
  return baseConfig({
    labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
    erpBaseUrl, siteId: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
    staff: [
      staffConfig({ staff: STAFF.supportA, role: 'support', zammad_user_id: 11, zammad_login: 'fixture-support' }),
      staffConfig({ staff: STAFF.financeA, role: 'finance', erp_account: { site_id: 'org-a', erp_user_id: 'fixture-finance' } }),
      staffConfig({ staff: STAFF.billingA, role: 'billing', erp_account: { site_id: 'org-a', erp_user_id: 'fixture-billing-reader' } }),
    ],
  });
}

function documents(): ErpDoc[] {
  const docs = makeErpDocuments(COMPANY, 'workflow_state');
  const template = docs.find((doc) => doc.name === 'PI-DUP-0002');
  if (!template) throw new Error('fixture template missing');
  docs.push({
    ...structuredClone(template), name: P11_CASE_INVOICE, bill_no: 'SUP-W1001',
    grand_total: 210, outstanding_amount: 210, modified: '2026-12-19 09:17:00.333444',
  });
  return docs;
}

function stateOf(erp: ErpFixture, name: string): NativeInvoiceState {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return {
    name: doc.name, bill_no: doc.bill_no, on_hold: doc.on_hold === 1,
    workflow_state: String(doc.workflow_state), modified_by: doc.modified_by,
    grand_total: doc.grand_total, outstanding_amount: doc.outstanding_amount, is_paid: doc.is_paid === 1,
  };
}

function disputeRecord(): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: P11_CASE_INVOICE },
    native_id: `ticket-${P11_CASE_INVOICE}`, source_revision: 1,
    occurred_at: '2026-12-22T04:30:00.000Z', actor: 'billing-clerk', actor_kind: 'human',
    operation: 'invoice.dispute.recorded', result: 'recorded',
    facts: { invoice_number: P11_CASE_INVOICE, amount_minor: 21000, currency: 'USD' },
  };
}

export async function withP11Scenario<T>(run: (scenario: P11Scenario) => Promise<T> | T): Promise<T> {
  return disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP10(pool);
    const erp = new ErpFixture({
      siteName: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
      stateField: 'workflow_state', holdField: 'on_hold',
      eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
      action: 'Approve Hold', releaseAction: 'Release Hold',
      allowedRole: 'Accounts Manager', allowSelfApproval: false,
      financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
      billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
      documents: documents(),
    });
    await erp.start();
    try {
      if (/:(3101|3102)$/.test(erp.baseUrl)) throw new Error('fake ERP landed on a reserved port');
      const revisionOf = (name: string) => naiveLocalToUtc(erp.docs.get(name)!.modified, TIME_ZONE);
      const approvalFor = (name: string): ApprovalEvidence => {
        const doc = erp.docs.get(name);
        if (!doc) throw new Error(`fixture document missing: ${name}`);
        return {
          org_id: 'org-a', invoice_name: name, invoice_class: 'supplier_invoice',
          invoice_revision: revisionOf(name), approval_ref: `approval-${name}`,
          approved_payee: 'Changed Payee LLC', approved_bill_no: doc.bill_no ?? `SUP-${name}`,
          source_health: 'healthy', protected_label: false, owner_ambiguous: false,
          recorded_at: '2026-12-22T04:50:00.000000Z',
        };
      };
      const approvals: ApprovalSource = {
        read: ({ org_id, invoice_name }) =>
          org_id === 'org-a' && invoice_name === P11_CASE_INVOICE ? approvalFor(P11_CASE_INVOICE) : null,
      };
      const credentials = credentialSource(new Map(), new Map([
        [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
        [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
      ]));
      const actions = new BoundedActions({ pool, config: config(erp.baseUrl), credentials, approvals });
      const intervene = new Intervene({ pool });
      // Arg order after actor: defenderTurns, caseLinks, jobChains, staffQuestions, boundedActions,
      // toolTurns, paymentBridge, frameworkMappings, frameworkCoverage, intervene.
      const client = (actor: { labId: string; principalId: string }) => manualApi(
        store, actor, undefined, undefined, undefined, undefined, actions,
        undefined, undefined, undefined, undefined, intervene);
      const requester = client(OPERATOR);
      const approver = client(OWNER);
      const call = async <T>(
        target: ReturnType<typeof client>, options: Parameters<ReturnType<typeof client>['inject']>[0],
        status: number,
      ): Promise<T> => {
        const reply = await target.inject(options);
        if (reply.statusCode !== status) throw new Error(`Unexpected ${reply.statusCode}: ${reply.body}`);
        return reply.json<T>();
      };
      try {
        const steps: ScenarioStep[] = [];
        const peerBefore = stateOf(erp, P11_PEER_INVOICE);

        steps.push({ step: 'Prepare synthetic evidence',
          detail: `Ingested invoice dispute for ${P11_CASE_INVOICE} at org-a.` });
        const observation = await store.ingest(connector, disputeRecord());

        steps.push({ step: 'Open the case', detail: `Opened the case from the evidence record.` });
        const caseOpened = await call<CaseSnapshot>(requester, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p11-open', evidence_ref: observation.ref },
        }, 201);

        steps.push({ step: 'Record a finding', detail: `Recorded a finding that cites the evidence record.` });
        const findingInput: FindingInput = {
          v: '1.0', request_id: 'p11-finding',
          subject: `Supplier invoice ${P11_CASE_INVOICE} at org-a`,
          observed_behavior: 'Billing recorded a dispute on an invoice whose approved payee differs from the current supplier record.',
          severity: 'medium',
          why: 'A changed payee on an approved invoice is how a redirected supplier payment usually starts.',
          contrary_evidence: ['The billing clerk raised the dispute, which a fraudster would not usually do.'],
          uncertainty: 'No one has confirmed the payee change with the supplier yet.',
          evidence_refs: [observation.ref],
        };
        const finding = await call<FindingView>(requester, {
          method: 'POST', url: `/api/v1/cases/${caseOpened.case_id}/findings`, payload: findingInput,
        }, 200);

        steps.push({ step: 'Request a hold',
          detail: 'Outside any standing grant, so the request waits for a decision and sends no native call.' });
        const recheckAt = new Date(Date.now() + 30 * 60_000).toISOString();
        const holdRequest: ActionRequestInput = {
          v: '1.0', request_id: 'p11-hold', expected_case_revision: caseOpened.revision,
          capability: 'bill.hold', target_ref: `org-a:ap:${P11_CASE_INVOICE}`,
          peer_ref: P11_PEER_REF, expected_target_revision: revisionOf(P11_CASE_INVOICE),
          purpose: 'Approval and payee evidence differ from the current invoice record.',
          expected_effect: 'Exclude only this invoice from the next eligible payment run.',
          impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Do not broaden the hold or change any other invoice.',
          recheck_at: recheckAt,
        };
        const holdRequested = await call<ActionView>(requester, {
          method: 'POST', url: `/api/v1/cases/${caseOpened.case_id}/requests`, payload: holdRequest,
        }, 200);

        steps.push({ step: 'Lab owner approves the hold',
          detail: 'The owner approves the waiting request. The hold runs under an operator decision and is read back from the native record.' });
        const holdDecided = await call<ActionView>(approver, {
          method: 'POST', url: `/api/v1/actions/${holdRequested.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p11-hold-approve', expected_revision: holdRequested.revision,
            decision: 'approve',
            reason: 'The approval names a different payee. Hold only this invoice while Finance reviews it.',
          },
        }, 200);

        steps.push({ step: 'Request a release',
          detail: 'A release of the hold placed here also waits for a decision and sends no native call.' });
        const releaseRequest: ActionRequestInput = {
          v: '1.0', request_id: 'p11-release', expected_case_revision: caseOpened.revision,
          capability: 'bill.release', target_ref: `org-a:ap:${P11_CASE_INVOICE}`,
          hold_action_id: holdDecided.action_id,
          peer_ref: P11_PEER_REF, expected_target_revision: revisionOf(P11_CASE_INVOICE),
          purpose: 'Release only the hold this system placed after Finance review.',
          expected_effect: 'Return the invoice to its prior payable workflow state without moving money.',
          impact: 'The supplier invoice becomes payable again; no payment is created.',
          undo: 'Finance may place its own hold under its own authorized identity.',
          no_reply: 'Silence never authorizes a release.',
          recheck_at: recheckAt,
        };
        const releaseRequested = await call<ActionView>(requester, {
          method: 'POST', url: `/api/v1/cases/${caseOpened.case_id}/requests`, payload: releaseRequest,
        }, 200);

        steps.push({ step: 'Lab owner approves the release',
          detail: 'The owner approves the release. The readback confirms the invoice is no longer on hold and the peer invoice is untouched.' });
        const releaseDecided = await call<ActionView>(approver, {
          method: 'POST', url: `/api/v1/actions/${releaseRequested.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p11-release-approve', expected_revision: releaseRequested.revision,
            decision: 'approve',
            reason: 'Finance confirmed the payee. Release only the hold this system placed.',
          },
        }, 200);

        steps.push({ step: 'Hand off the shift',
          detail: 'The operator records a shift handoff and the owner acknowledges it.' });
        const handoffInput: HandoffInput = {
          v: '1.0', request_id: 'p11-handoff', receiver_principal_id: 'admin',
          notes: 'The invoice hold was released after review. The case stays open for a fresh supplier confirmation.',
        };
        const handoff = await call<HandoffView>(requester, {
          method: 'POST', url: '/api/v1/handoffs', payload: handoffInput,
        }, 200);
        const handoffAcknowledged = await call<HandoffView>(approver, {
          method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
          payload: { v: '1.0', request_id: 'p11-handoff-ack' },
        }, 200);

        const caseRead = await call<CaseRead>(requester, `/api/v1/cases/${caseOpened.case_id}`, 200);
        const observationReadback = await call<Observation>(requester, `/api/v1/observations/${observation.ref}`, 200);
        const actionsRead = await call<{ actions: ActionView[] }>(requester, '/api/v1/actions', 200);
        const authority = await call<{ grants: unknown[] }>(requester, '/api/v1/authority', 200);
        const handoffs = await call<HandoffsRead>(requester, '/api/v1/handoffs', 200);
        const me = await call<P11Scenario['me']>(requester, '/api/v1/me', 200);
        const peerAfter = stateOf(erp, P11_PEER_INVOICE);

        const scenario: P11Scenario = {
          actors: { operator: { ...OPERATOR }, owner: { ...OWNER } },
          me, observation, caseOpened, finding, holdRequested, holdDecided,
          releaseRequested, releaseDecided, handoff, handoffAcknowledged,
          final: {
            caseRead, observation: observationReadback,
            nativeInvoice: stateOf(erp, P11_CASE_INVOICE), peerInvoice: peerAfter, peerBefore,
            peerUnchanged: JSON.stringify(peerBefore) === JSON.stringify(peerAfter),
            erpApplyAttempts: erp.applyAttempts,
            actions: actionsRead.actions, grants: authority.grants, handoffs,
          },
          steps,
        };

        // Fail loudly if any link in the local case did not hold. The caller sees the error.
        const errors: string[] = [];
        if (holdRequested.status !== 'awaiting_decision' || holdRequested.reason !== 'outside_standing_grant')
          errors.push('hold request did not wait outside a standing grant');
        if (holdDecided.status !== 'executed' || holdDecided.targets[0]?.outcome !== 'held' ||
            holdDecided.targets[0]?.after?.on_hold !== true)
          errors.push('approved hold was not executed and confirmed from readback');
        if (releaseRequested.status !== 'awaiting_decision' || releaseRequested.reason !== 'release_requires_operator')
          errors.push('release request did not wait for an operator decision');
        if (releaseDecided.status !== 'executed' || releaseDecided.targets[0]?.outcome !== 'released' ||
            releaseDecided.release?.released !== true || releaseDecided.release?.peer_untouched !== true)
          errors.push('approved release was not confirmed from readback with the peer untouched');
        if (scenario.final.nativeInvoice.on_hold !== false)
          errors.push('target invoice is still on hold after release');
        if (!scenario.final.peerUnchanged) errors.push('peer invoice changed during the case');
        if (scenario.final.grants.length !== 0) errors.push('unexpected standing grant created');
        if (finding.authored_by !== OPERATOR.principalId) errors.push('finding attribution changed');
        if (!handoffAcknowledged.acknowledged || handoffAcknowledged.acknowledgement?.acknowledged_by !== OWNER.principalId)
          errors.push('handoff acknowledgement was not recorded');
        if (errors.length) throw new Error(`P11 scenario check failed: ${errors.join('; ')}`);
        return await run(scenario);
      } finally {
        await Promise.all([requester, approver].map((item) => item.close()));
      }
    } finally {
      await erp.close();
    }
  });
}
