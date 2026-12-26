import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB, HOSTED_NATIVE_CONNECTOR_ID } from '../../apps/api/hosted.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import { ActionView } from '../../packages/contracts/p08.js';
import { baseConfig, staffConfig, STAFF } from '../p03/fixture.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-obligation-test-session-secret-at-least-thirty-two-bytes';
const CONNECTOR_TOKEN = 'focused-obligation-connector-token-value';
const REVISION = '2026-12-22T10:00:00.000000Z';
const HELD_REVISION = '2026-12-22T10:05:00.000000Z';
const INVOICE = 'PI-OBL-0001';
const PEER = 'PI-OBL-PEER-0001';
const FINANCE_ID = 'p03.finance@org-a.ares.test';
const BILLING_ID = 'p03.billing@org-a.ares.test';
const SUPPORT_ID = 7;
const SUPPORT_LOGIN = 'support.agent@ares.test';
const REPLY_BODY = `We have placed a temporary hold on invoice ${INVOICE} while our team reviews your dispute. No payment will be released while the review is open. We will follow up once the review is complete.`;

function setCookies(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieFor(response: { headers: Record<string, unknown> }, name: string): string | null {
  for (const header of setCookies(response)) {
    const first = header.split(';')[0] ?? '';
    const index = first.indexOf('=');
    if (index > 0 && first.slice(0, index).trim() === name) return `${name}=${first.slice(index + 1).trim()}`;
  }
  return null;
}

async function signIn(
  hosted: Awaited<ReturnType<typeof createHostedApp>>,
  provider: FixtureAuthKitProvider,
  user: VerifiedZoltraUser,
): Promise<string> {
  const started = await hosted.inject({ method: 'GET', url: '/auth/start?return_to=/shift' });
  const state = new URL(String(started.headers.location)).searchParams.get('state');
  const stateCookie = cookieFor(started, 'ares_auth_state');
  assert.ok(state && stateCookie);
  const code = provider.issueCode(user, REDIRECT_URI);
  const callback = await hosted.inject({
    method: 'GET',
    url: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    headers: { cookie: stateCookie },
  });
  assert.equal(callback.statusCode, 303, callback.body);
  const session = cookieFor(callback, 'ares_session');
  assert.ok(session);
  return session;
}

function record(nativeId: string, invoice: string, amountMinor: number, occurredAt: string) {
  return {
    v: '1.0' as const,
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoice },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: occurredAt,
    actor: 'billing-clerk',
    actor_kind: 'human' as const,
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoice, amount_minor: amountMinor, currency: 'USD' },
  };
}

function observation(name: string, overrides: Record<string, unknown> = {}) {
  return {
    site_id: 'org-a', name,
    modified_local: '2026-12-22 10:00:00.000000', time_zone: 'UTC',
    modified_at: REVISION, modified_by: 'Administrator', owner: 'Administrator',
    docstatus: 1 as const, status: 'Unpaid', workflow_state: 'Pending Hold Review',
    on_hold: false, release_date: null, hold_comment: null,
    supplier: 'Org A Synthetic Vendor', bill_no: 'SUP-OBL-0001',
    grand_total: 240, outstanding_amount: 240, is_return: false, is_paid: false,
    observed_at: REVISION,
    ...overrides,
  };
}

function heldObservation(name: string, overrides: Record<string, unknown> = {}) {
  return observation(name, {
    modified_local: '2026-12-22 10:05:00.000000', modified_at: HELD_REVISION,
    modified_by: FINANCE_ID, workflow_state: 'Approved Hold', on_hold: true,
    observed_at: HELD_REVISION,
    ...overrides,
  });
}

const peerBase = () => observation(PEER, { bill_no: 'SUP-OBL-0002', grand_total: 410, outstanding_amount: 410 });

const config = baseConfig({
  labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
  erpBaseUrl: 'http://127.0.0.1:18080', siteId: 'org-a', company: 'Org A Customer Books',
  timeZone: 'UTC',
  staff: [
    staffConfig({ staff: STAFF.supportA, role: 'support', zammad_user_id: SUPPORT_ID, zammad_login: SUPPORT_LOGIN }),
    staffConfig({ staff: STAFF.financeA, role: 'finance', erp_account: { site_id: 'org-a', erp_user_id: FINANCE_ID } }),
    staffConfig({ staff: STAFF.billingA, role: 'billing', erp_account: { site_id: 'org-a', erp_user_id: BILLING_ID } }),
  ],
  overrides: { workflow: {
    site_id: 'org-a', state_field: 'workflow_state', hold_field: 'on_hold',
    eligible_state: 'Pending Hold Review', held_state: 'Approved Hold',
    action: 'Approve Hold', release_action: 'Release Hold',
    allowed_role: 'P03 Finance', allow_self_approval: false,
    expected_post_docstatus: 1, payable_statuses: ['Unpaid', 'Overdue', 'Partly Paid'],
  } },
});

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;

async function prepareApprovedHold(hosted: Hosted, provider: FixtureAuthKitProvider) {
  const connectorHeaders = { authorization: `Bearer ${CONNECTOR_TOKEN}` };
  const requester = await signIn(hosted, provider, {
    subject: 'zoltra-obligation-requester', email: 'obligation.requester@zoltra.test', email_verified: true,
  });
  const approver = await signIn(hosted, provider, {
    subject: 'zoltra-obligation-approver', email: 'obligation.approver@zoltra.test', email_verified: true,
  });
  const approverMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: approver } });
  const approverId = approverMe.json<{ principal_id: string }>().principal_id;
  const requesterMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: requester } });
  const requesterId = requesterMe.json<{ principal_id: string }>().principal_id;

  const upload = { v: '1.0', cursor: 1, record: record('ticket-777', INVOICE, 24000, '2026-12-22T09:50:00.000Z') };
  const uploaded = await hosted.inject({
    method: 'POST', url: '/api/v1/lab/observations', headers: connectorHeaders, payload: upload,
  });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const ref = uploaded.json<{ observation: { ref: string } }>().observation.ref;
  const opened = await hosted.inject({
    method: 'POST', url: '/api/v1/cases', headers: { cookie: requester },
    payload: { v: '1.0', request_id: 'obligation-open', evidence_ref: ref },
  });
  assert.equal(opened.statusCode, 201, opened.body);
  const caseBody = opened.json<{ case_id: string; revision: number }>();
  const caseId = caseBody.case_id;

  const evidence = {
    org_id: 'org-a', invoice_name: INVOICE, invoice_class: 'supplier_invoice',
    invoice_revision: REVISION, approval_ref: 'approval-obl-0001',
    approved_payee: 'Changed Payee LLC', approved_bill_no: 'SUP-OBL-0001',
    source_health: 'healthy', protected_label: false, owner_ambiguous: false,
    recorded_at: REVISION,
  };
  const badApproval = await hosted.inject({
    method: 'POST', url: '/api/v1/approvals', headers: { cookie: requester }, payload: { v: '1.0' },
  });
  assert.equal(badApproval.statusCode, 422);
  const undecidedApproval = await hosted.inject({
    method: 'POST', url: '/api/v1/approvals', headers: { cookie: requester },
    payload: { v: '1.0', approval: evidence },
  });
  assert.equal(undecidedApproval.statusCode, 422);
  const recorded = await hosted.inject({
    method: 'POST', url: '/api/v1/approvals', headers: { cookie: requester },
    payload: {
      v: '1.0', approval: evidence,
      decision: {
        kind: 'attest_source_readback',
        reason: 'Operator read the independent approval source and confirmed the changed payee at this revision.',
        source_ref: 'approval-source:approval-obl-0001@2026-12-22T10:00:00.000000Z',
      },
    },
  });
  assert.equal(recorded.statusCode, 201, recorded.body);
  const recordedBody = recorded.json<{ decision: { decided_by: string; decided_role: string } }>();
  assert.equal(recordedBody.decision.decided_by, requesterId);
  assert.equal(recordedBody.decision.decided_role, 'operator');
  const listed = await hosted.inject({ method: 'GET', url: '/api/v1/approvals', headers: { cookie: requester } });
  assert.equal(listed.statusCode, 200);
  const listedApprovals = listed.json<{ approvals: Array<{ decision: { decided_by: string } | null }> }>().approvals;
  assert.equal(listedApprovals.length, 1);
  assert.equal(listedApprovals[0]?.decision?.decided_by, requesterId);

  const requested = await hosted.inject({
    method: 'POST', url: `/api/v1/cases/${encodeURIComponent(caseId)}/requests`,
    headers: { cookie: requester },
    payload: {
      v: '1.0', request_id: 'obligation-hold-request', expected_case_revision: caseBody.revision,
      capability: 'bill.hold', target_ref: `org-a:ap:${INVOICE}`, peer_ref: `org-a:ap:${PEER}`,
      expected_target_revision: REVISION,
      purpose: 'Customer dispute and approval evidence differ from the current invoice record.',
      expected_effect: `Exclude only ${INVOICE} from the next eligible payment run.`,
      impact: 'One supplier payment may be delayed while Finance reviews; legitimate peer stays payable.',
      undo: 'Finance review and release under its own authorized identity.',
      no_reply: 'Customer receives a factual status reply after the hold is confirmed.',
      recheck_at: '2026-12-22T11:00:00.000Z',
    },
  });
  assert.equal(requested.statusCode, 200, requested.body);
  const requestView = requested.json<{
    action_id: string; revision: number; status: string; requested: { by: string };
  }>();
  assert.equal(requestView.status, 'awaiting_decision');
  assert.equal(requestView.requested.by, requesterId);
  const selfApprove = await hosted.inject({
    method: 'POST', url: `/api/v1/actions/${encodeURIComponent(requestView.action_id)}/decisions`,
    headers: { cookie: requester },
    payload: {
      v: '1.0', request_id: 'obligation-self-approve', expected_revision: requestView.revision,
      decision: 'approve', reason: 'Trying to approve my own request.',
    },
  });
  assert.equal(selfApprove.statusCode, 403, selfApprove.body);
  const approved = await hosted.inject({
    method: 'POST', url: `/api/v1/actions/${encodeURIComponent(requestView.action_id)}/decisions`,
    headers: { cookie: approver },
    payload: {
      v: '1.0', request_id: 'obligation-approve', expected_revision: requestView.revision,
      decision: 'approve', reason: 'Approved second review; native execution belongs to the lab connector.',
    },
  });
  assert.equal(approved.statusCode, 200, approved.body);
  const approvedView = approved.json<{
    status: string; reason: string | null; targets: Array<{ outcome: string }>;
  }>();
  assert.equal(approvedView.status, 'dispatching');
  assert.equal(approvedView.reason, 'effect_queued');
  assert.equal(approvedView.targets[0]?.outcome, 'not_attempted');
  assert.notEqual(requestView.requested.by, approverId);

  return {
    connectorHeaders, requester, approver, caseId, caseRevision: caseBody.revision,
    actionId: requestView.action_id, requesterId,
  };
}

async function setupApprovedHold(hosted: Hosted, provider: FixtureAuthKitProvider) {
  const ctx = await prepareApprovedHold(hosted, provider);
  const { connectorHeaders } = ctx;
  const claimed = await hosted.inject({
    method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  const holdWork = claimed.json<{ work: {
    work_id: string; attempt_id: string; kind: string; action_id: string;
    invoice_name: string; expected_revision: string; approval_ref: string; peer_name: string;
  } }>().work;
  assert.equal(holdWork.kind, 'invoice.hold');
  assert.equal(holdWork.invoice_name, INVOICE);
  assert.equal(holdWork.expected_revision, REVISION);
  assert.equal(holdWork.approval_ref, 'approval-obl-0001');
  assert.equal(holdWork.peer_name, PEER);

  const reclaimed = await hosted.inject({
    method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
  });
  assert.equal(reclaimed.json<{ work: { work_id: string } }>().work.work_id, holdWork.work_id);
  const begun = await hosted.inject({
    method: 'POST', url: `/api/v1/lab/work/${holdWork.work_id}/begin`, headers: connectorHeaders,
    payload: { v: '1.0', attempt_id: holdWork.attempt_id },
  });
  assert.equal(begun.statusCode, 200, begun.body);
  assert.equal(begun.json<{ authorized: boolean }>().authorized, true);

  return { ...ctx, holdWork };
}

function holdReceiptFor(work: { work_id: string; attempt_id: string }, overrides: Record<string, unknown> = {}) {
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.hold',
    outcome: 'applied', detail: null, erp_user_id: FINANCE_ID,
    before: observation(INVOICE), after: heldObservation(INVOICE),
    peer_before: peerBase(), peer_after: peerBase(),
    workflow_action: 'Approve Hold', finished_at: '2026-12-22T10:06:00.000Z',
    ...overrides,
  };
}

test('P11 hosted obligation: approval, connector-delivered hold, independent recheck and attributed reply', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const ctx = await setupApprovedHold(hosted, provider);
      const { connectorHeaders, requester, caseId, actionId, holdWork } = ctx;

      const badAttempt = await hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${holdWork.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: 'att-wrong' },
      });
      assert.equal(badAttempt.statusCode, 409);
      const badReceipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: { v: '1.0', work_id: holdWork.work_id, attempt_id: holdWork.attempt_id, kind: 'invoice.hold' },
      });
      assert.equal(badReceipt.statusCode, 422);
      const wrongWorkId = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor({ work_id: 'work-someone-else', attempt_id: holdWork.attempt_id }),
      });
      assert.equal(wrongWorkId.statusCode, 409);
      const wrongAttempt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor({ work_id: holdWork.work_id, attempt_id: 'att-wrong' }),
      });
      assert.equal(wrongAttempt.statusCode, 409);

      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);
      assert.deepEqual(held.json(), {
        v: '1.0', work_id: holdWork.work_id, attempt_id: holdWork.attempt_id,
        completed: true, duplicate: false,
      });
      const duplicate = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(duplicate.statusCode, 200, duplicate.body);
      assert.equal(duplicate.json<{ duplicate: boolean }>().duplicate, true);
      const conflict = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork, { detail: 'changed_after_completion' }),
      });
      assert.equal(conflict.statusCode, 409);

      const action = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(action.statusCode, 200, action.body);
      const actionView = action.json<{
        status: string; targets: Array<{ outcome: string; workflow_action: string | null }>;
        protection: { business_health: string; peer_unpaid_payable: boolean } | null;
        impact: { peer_state: string } | null;
      }>();
      assert.equal(actionView.status, 'executed');
      assert.equal(actionView.targets[0]?.outcome, 'held');
      assert.equal(actionView.targets[0]?.workflow_action, 'Approve Hold');
      assert.equal(actionView.protection?.business_health, 'healthy');
      assert.equal(actionView.protection?.peer_unpaid_payable, true);
      assert.equal(actionView.impact?.peer_state, 'unpaid_and_payable');

      // The customer reply is queued only after the independent recheck
      // confirms; both follow-up items complete in order.
      const claimNext = async () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const works: Array<Record<string, unknown>> = [];
      for (;;) {
        const claimed = await claimNext();
        assert.equal(claimed.statusCode, 200, claimed.body);
        const work = claimed.json<{ work: Record<string, unknown> | null }>().work;
        if (!work) break;
        works.push(work);
        const begin = await hosted.inject({
          method: 'POST', url: `/api/v1/lab/work/${String(work.work_id)}/begin`, headers: connectorHeaders,
          payload: { v: '1.0', attempt_id: String(work.attempt_id) },
        });
        assert.equal(begin.json<{ authorized: boolean }>().authorized, true);
        if (work.kind === 'invoice.recheck') {
          const receipt = {
            v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.recheck',
            outcome: 'checked', detail: null, reader_user_id: BILLING_ID,
            invoice: heldObservation(INVOICE), peer: peerBase(),
            finished_at: '2026-12-22T10:07:00.000Z',
          };
          const saved = await hosted.inject({
            method: 'PUT', url: `/api/v1/lab/work/${String(work.work_id)}/receipt`,
            headers: connectorHeaders, payload: receipt,
          });
          assert.equal(saved.statusCode, 200, saved.body);
        } else if (work.kind === 'ticket.reply') {
          assert.equal(work.ticket_id, 777);
          assert.equal(work.body, REPLY_BODY);
          const receipt = {
            v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
            outcome: 'replied', detail: null,
            acted_by: { zammad_user_id: SUPPORT_ID, login: SUPPORT_LOGIN },
            ticket_id: 777,
            reply_article: {
              id: 9001, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
              created_at: '2026-12-22T10:08:00.000Z', body: REPLY_BODY,
            },
            finished_at: '2026-12-22T10:08:00.000Z',
          };
          const saved = await hosted.inject({
            method: 'PUT', url: `/api/v1/lab/work/${String(work.work_id)}/receipt`,
            headers: connectorHeaders, payload: receipt,
          });
          assert.equal(saved.statusCode, 200, saved.body);
        } else {
          assert.fail(`unexpected follow-up work kind ${String(work.kind)}`);
        }
      }
      assert.deepEqual(works.map((work) => work.kind).sort(), ['invoice.recheck', 'ticket.reply']);

      const obligations = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      assert.equal(obligations.statusCode, 200, obligations.body);
      const obligation = obligations.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.equal(obligation.effect.status, 'executed');
      assert.equal(obligation.effect.target_outcome, 'held');
      assert.equal(obligation.effect.workflow_action, 'Approve Hold');
      assert.equal(obligation.effect.erp_user_id, FINANCE_ID);
      assert.equal(obligation.decision.state, 'approved');
      assert.equal(obligation.peer.unpaid_payable, true);
      assert.equal(obligation.peer.after.name, PEER);
      assert.equal(obligation.recheck.recorded.last_result, 'held');
      assert.equal(obligation.recheck.independent.confirmed, true);
      assert.equal(obligation.recheck.independent.reader_user_id, BILLING_ID);
      assert.equal(obligation.response.verified, true);
      assert.equal(obligation.response.ticket_id, 777);
      assert.equal(obligation.response.reply_article.internal, false);
      assert.equal(obligation.response.acted_by.login, SUPPORT_LOGIN);
      assert.equal(obligation.work_items.length, 3);

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: requester } });
      assert.equal(shift.statusCode, 200, shift.body);
      assert.equal(shift.json<{ obligations: unknown[] }>().obligations.length, 1);
      const script = await hosted.inject({ method: 'GET', url: '/console.js' });
      assert.equal(script.statusCode, 200);
      assert.equal(script.body.includes('obligationSection'), true);
      assert.equal(script.body.includes('Request invoice hold'), true);
      assert.equal(script.body.includes('Approve once'), true);
      assert.equal(script.body.includes('Decline with reason'), true);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted obligation: failed independent recheck queues no success reply and denies a forced reply', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);
      const claimed = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const recheckWork = claimed.json<{ work: {
        work_id: string; attempt_id: string; kind: string;
      } | null }>().work;
      assert.equal(recheckWork?.kind, 'invoice.recheck');
      const begun = await hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${String(recheckWork!.work_id)}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: String(recheckWork!.attempt_id) },
      });
      assert.equal(begun.json<{ authorized: boolean }>().authorized, true);
      // The independent billing reader does not see the hold: the invoice
      // readback is unchanged instead of held.
      const failedRecheck = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${String(recheckWork!.work_id)}/receipt`,
        headers: connectorHeaders,
        payload: {
          v: '1.0', work_id: recheckWork!.work_id, attempt_id: recheckWork!.attempt_id,
          kind: 'invoice.recheck', outcome: 'checked', detail: null, reader_user_id: BILLING_ID,
          invoice: observation(INVOICE), peer: peerBase(),
          finished_at: '2026-12-22T10:07:00.000Z',
        },
      });
      assert.equal(failedRecheck.statusCode, 200, failedRecheck.body);

      const action = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(action.json<{ status: string; recheck: { last_result: string } }>().status, 'executed');
      assert.equal(action.json<{ recheck: { last_result: string } }>().recheck.last_result, 'unknown');

      const empty = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      assert.deepEqual(empty.json(), { v: '1.0', work: null });

      const before = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      const beforeObligation = before.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.equal(beforeObligation.recheck.recorded.last_result, 'unknown');
      assert.equal(beforeObligation.recheck.independent.confirmed, false);
      assert.equal(beforeObligation.response.status, null);
      assert.equal(beforeObligation.response.outcome, null);
      assert.equal(beforeObligation.response.verified, false);

      // Even a forced queued reply must not be authorized after a failed recheck.
      await pool.query(`
        INSERT INTO hosted_connector_work(
          work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload)
        VALUES ($1,$2,'ticket.reply',$3,$4::uuid,$5,'queued',$6::jsonb)`, [
        'work-forced-reply', HOSTED_LAB, actionId, caseId, 'att-forced-reply',
        JSON.stringify({
          v: '1.0', work_id: 'work-forced-reply', attempt_id: 'att-forced-reply', kind: 'ticket.reply',
          action_id: actionId, case_id: caseId, org_id: 'org-a', ticket_id: 777, body: REPLY_BODY,
        }),
      ]);
      const forcedClaim = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const forcedWork = forcedClaim.json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(forcedWork.kind, 'ticket.reply');
      const forcedBegin = await hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${forcedWork.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: forcedWork.attempt_id },
      });
      assert.equal(forcedBegin.statusCode, 200, forcedBegin.body);
      assert.equal(forcedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(forcedBegin.json<{ reason: string }>().reason, 'authority_changed');
      const { rows: [refusedReply] } = await pool.query<{
        status: string; begun_at: Date | null; receipt: unknown;
      }>(`SELECT status, begun_at, receipt FROM hosted_connector_work
          WHERE lab_id=$1 AND work_id='work-forced-reply'`, [HOSTED_LAB]);
      assert.equal(refusedReply?.status, 'refused');
      assert.equal(refusedReply?.begun_at, null);
      assert.equal(refusedReply?.receipt, null);
      const repeatedBegin = await hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${forcedWork.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: forcedWork.attempt_id },
      });
      assert.equal(repeatedBegin.statusCode, 200, repeatedBegin.body);
      assert.equal(repeatedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(repeatedBegin.json<{ reason: string }>().reason, 'work_refused');
      const refusedReceipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${forcedWork.work_id}/receipt`, headers: connectorHeaders,
        payload: replyReceiptFor(forcedWork),
      });
      assert.equal(refusedReceipt.statusCode, 409, refusedReceipt.body);
      assert.deepEqual(refusedReceipt.json(), { error: 'work_not_begun' });
      const afterRefusal = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      assert.deepEqual(afterRefusal.json(), { v: '1.0', work: null });
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted connector work: refused unbegun work is terminal without stranding the next job, while begun work keeps recovery', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const { connectorHeaders, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const workRow = async (workId: string) => {
        const { rows: [row] } = await pool.query<{
          status: string; begun_at: Date | null; completed_at: Date | null; receipt: unknown;
        }>(`SELECT status, begun_at, completed_at, receipt FROM hosted_connector_work
            WHERE lab_id=$1 AND work_id=$2`, [HOSTED_LAB, workId]);
        return row;
      };

      // A denied re-begin on work that already began keeps its begun state so
      // the stored receipt or intent recovery path stays available.
      await pool.query(
        "UPDATE p08_actions SET status='refused' WHERE lab_id=$1 AND action_id=$2", [HOSTED_LAB, actionId]);
      const deniedRebegin = await begin(holdWork);
      assert.equal(deniedRebegin.statusCode, 200, deniedRebegin.body);
      assert.equal(deniedRebegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(deniedRebegin.json<{ reason: string }>().reason, 'authority_changed');
      const begunRow = await workRow(holdWork.work_id);
      assert.equal(begunRow?.status, 'begun');
      assert.ok(begunRow?.begun_at);
      assert.equal((await claim()).json<{ work: { work_id: string } }>().work.work_id, holdWork.work_id);
      await pool.query(
        "UPDATE p08_actions SET status='dispatching' WHERE lab_id=$1 AND action_id=$2", [HOSTED_LAB, actionId]);
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);
      assert.equal(held.json<{ completed: boolean }>().completed, true);
      assert.equal(held.json<{ duplicate: boolean }>().duplicate, false);

      // The completed hold queued the immediate independent recheck. A forced
      // refused item ahead of it must not strand the queue after begin denial.
      await pool.query(`
        INSERT INTO hosted_connector_work(
          work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload, created_at)
        VALUES ($1,$2,'ticket.reply',$3,$4::uuid,$5,'queued',$6::jsonb,'2020-01-01T00:00:00Z')`, [
        'work-refused-before-next', HOSTED_LAB, actionId, caseId, 'att-refused-before-next',
        JSON.stringify({
          v: '1.0', work_id: 'work-refused-before-next', attempt_id: 'att-refused-before-next',
          kind: 'ticket.reply', action_id: actionId, case_id: caseId, org_id: 'org-a',
          ticket_id: 777, body: REPLY_BODY,
        }),
      ]);
      const refusedWork = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(refusedWork.work_id, 'work-refused-before-next');
      const refusedBegin = await begin(refusedWork);
      assert.equal(refusedBegin.statusCode, 200, refusedBegin.body);
      assert.equal(refusedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(refusedBegin.json<{ reason: string }>().reason, 'authority_changed');
      const refusedRow = await workRow('work-refused-before-next');
      assert.equal(refusedRow?.status, 'refused');
      assert.equal(refusedRow?.begun_at, null);
      assert.equal(refusedRow?.receipt, null);
      const refusedReceipt = await hosted.inject({
        method: 'PUT', url: '/api/v1/lab/work/work-refused-before-next/receipt', headers: connectorHeaders,
        payload: replyReceiptFor(refusedWork),
      });
      assert.equal(refusedReceipt.statusCode, 409, refusedReceipt.body);
      assert.deepEqual(refusedReceipt.json(), { error: 'work_not_begun' });
      const nextWork = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(nextWork.kind, 'invoice.recheck');
      assert.notEqual(nextWork.work_id, 'work-refused-before-next');
      assert.equal((await begin(nextWork)).json<{ authorized: boolean }>().authorized, true);
      assert.equal((await workRow(nextWork.work_id))?.status, 'begun');
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted reply: refusal before begin is replaced once after a fresh confirmation and never duplicated', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:00.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders, payload: receipt,
      });
      const replyWorks = async () => {
        const { rows } = await pool.query<{
          work_id: string; status: string; attempt_id: string; begun_at: Date | null;
          receipt: unknown; payload: Record<string, any>;
        }>(`SELECT work_id, status, attempt_id, begun_at, receipt, payload FROM hosted_connector_work
            WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'
            ORDER BY created_at, work_id`, [HOSTED_LAB, actionId]);
        return rows;
      };
      const obligation = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
          headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      };

      clock = Date.parse('2026-12-22T10:06:15.000Z');
      assert.equal((await submit(holdWork, holdReceiptFor(holdWork))).statusCode, 200);
      const firstRecheck = (await claim()).json<{ work: { work_id: string; attempt_id: string } }>().work;
      assert.equal((await begin(firstRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:30.000Z');
      assert.equal((await submit(firstRecheck, recheckReceiptFor(firstRecheck))).statusCode, 200);
      const initial = await replyWorks();
      assert.equal(initial.length, 1);
      assert.equal(initial[0]?.work_id, `work-reply-${actionId}`);
      assert.equal(initial[0]?.status, 'queued');
      const firstAttempt = initial[0]!.attempt_id;
      assert.equal(initial[0]?.payload.body, REPLY_BODY);
      const queuedObligation = await obligation();
      assert.deepEqual(queuedObligation.replies.map((item: any) => [item.work_id, item.status, item.verified]), [
        [`work-reply-${actionId}`, 'queued', false],
      ]);

      // The delayed connector arrives past the check deadline: a newer due
      // recheck is queued before the older queued reply is claimed, so begin
      // refuses the reply before it began with no ticket call and no receipt.
      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const delayedReply = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(delayedReply.kind, 'ticket.reply');
      assert.equal(delayedReply.work_id, `work-reply-${actionId}`);
      const refused = await begin(delayedReply);
      assert.equal(refused.statusCode, 200, refused.body);
      assert.equal(refused.json<{ authorized: boolean }>().authorized, false);
      assert.equal(refused.json<{ reason: string }>().reason, 'authority_changed');
      const afterRefusal = await replyWorks();
      assert.equal(afterRefusal.length, 1);
      assert.equal(afterRefusal[0]?.status, 'refused');
      assert.equal(afterRefusal[0]?.attempt_id, firstAttempt);
      assert.equal(afterRefusal[0]?.begun_at, null);
      assert.equal(afterRefusal[0]?.receipt, null);
      const refusedObligation = await obligation();
      assert.equal(refusedObligation.replies[0].status, 'refused');
      assert.equal(refusedObligation.replies[0].outcome, null);
      assert.equal(refusedObligation.replies[0].verified, false);
      assert.equal(refusedObligation.response.work_id, `work-reply-${actionId}`);
      assert.equal(refusedObligation.response.status, 'refused');
      assert.equal(refusedObligation.response.verified, false);

      // The newer check completes and confirms; one new attempt is queued and
      // the refused item keeps its identity and history.
      const newerRecheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(newerRecheck.kind, 'invoice.recheck');
      assert.notEqual(newerRecheck.work_id, firstRecheck.work_id);
      assert.match(newerRecheck.work_id, /^work-recheck-[0-9a-f]{24}$/);
      assert.equal((await begin(newerRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:10.000Z');
      const newerReceipt = recheckReceiptFor(newerRecheck, { finished_at: '2026-12-22T11:00:10.000Z' });
      assert.equal((await submit(newerRecheck, newerReceipt)).statusCode, 200);
      const afterRecovery = await replyWorks();
      assert.equal(afterRecovery.length, 2);
      assert.deepEqual(afterRecovery.map((item) => [item.work_id, item.status]), [
        [`work-reply-${actionId}`, 'refused'],
        [`work-reply-${actionId}-r2`, 'queued'],
      ]);
      assert.equal(afterRecovery[0]?.attempt_id, firstAttempt);
      assert.equal(afterRecovery[0]?.begun_at, null);
      assert.equal(afterRecovery[0]?.receipt, null);
      assert.notEqual(afterRecovery[1]?.attempt_id, firstAttempt);
      assert.equal(afterRecovery[1]?.payload.ticket_id, 777);
      assert.equal(afterRecovery[1]?.payload.case_id, caseId);
      assert.equal(afterRecovery[1]?.payload.body, REPLY_BODY);

      // An idempotent duplicate confirmation queues nothing new.
      const duplicate = await submit(newerRecheck, newerReceipt);
      assert.equal(duplicate.statusCode, 200, duplicate.body);
      assert.equal(duplicate.json<{ duplicate: boolean }>().duplicate, true);
      assert.equal((await replyWorks()).length, 2);

      // The new attempt begins under the fresh confirmation and sends once.
      const retry = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(retry.work_id, `work-reply-${actionId}-r2`);
      assert.equal((await begin(retry)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:20.000Z');
      const retryReceipt = replyReceiptFor(retry, {
        reply_article: {
          id: 9002, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
          created_at: '2026-12-22T11:00:20.000Z', body: REPLY_BODY,
        },
        finished_at: '2026-12-22T11:00:20.000Z',
      });
      const sent = await submit(retry, retryReceipt);
      assert.equal(sent.statusCode, 200, sent.body);
      assert.equal(sent.json<{ completed: boolean }>().completed, true);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });

      const sentObligation = await obligation();
      assert.deepEqual(sentObligation.replies.map((item: any) => [
        item.work_id, item.status, item.outcome, item.verified,
      ]), [
        [`work-reply-${actionId}`, 'refused', null, false],
        [`work-reply-${actionId}-r2`, 'completed', 'replied', true],
      ]);
      assert.equal(sentObligation.replies[1].reply_article.body, REPLY_BODY);
      assert.equal(sentObligation.replies[1].acted_by.label, 'Support agent');
      // The legacy response field keeps the first reply work item's fields.
      assert.equal(sentObligation.response.work_id, `work-reply-${actionId}`);
      assert.equal(sentObligation.response.status, 'refused');
      assert.equal(sentObligation.response.outcome, null);
      assert.equal(sentObligation.response.verified, false);

      // Later due checks confirm again but never duplicate or retry the sent reply.
      clock = Date.parse('2026-12-22T11:31:00.000Z');
      const laterRecheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(laterRecheck.kind, 'invoice.recheck');
      assert.equal((await begin(laterRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:31:05.000Z');
      assert.equal((await submit(laterRecheck, recheckReceiptFor(laterRecheck, {
        finished_at: '2026-12-22T11:31:05.000Z',
      }))).statusCode, 200);
      assert.equal((await replyWorks()).length, 2);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted reply: a recovered attempt still rechecks the ticket and keeps each unbegun refusal', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:00.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders, payload: receipt,
      });
      const replyWorks = async () => {
        const { rows } = await pool.query<{
          work_id: string; status: string; attempt_id: string; begun_at: Date | null; receipt: unknown;
        }>(`SELECT work_id, status, attempt_id, begun_at, receipt FROM hosted_connector_work
            WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'
            ORDER BY created_at, work_id`, [HOSTED_LAB, actionId]);
        return rows;
      };

      clock = Date.parse('2026-12-22T10:06:15.000Z');
      assert.equal((await submit(holdWork, holdReceiptFor(holdWork))).statusCode, 200);
      const firstRecheck = (await claim()).json<{ work: { work_id: string; attempt_id: string } }>().work;
      assert.equal((await begin(firstRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:30.000Z');
      assert.equal((await submit(firstRecheck, recheckReceiptFor(firstRecheck))).statusCode, 200);

      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const delayedReply = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(delayedReply.work_id, `work-reply-${actionId}`);
      assert.equal((await begin(delayedReply)).json<{ authorized: boolean }>().authorized, false);
      const newerRecheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(newerRecheck.kind, 'invoice.recheck');
      assert.equal((await begin(newerRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:10.000Z');
      assert.equal((await submit(newerRecheck, recheckReceiptFor(newerRecheck, {
        finished_at: '2026-12-22T11:00:10.000Z',
      }))).statusCode, 200);
      const firstTwo = await replyWorks();
      assert.deepEqual(firstTwo.map((item) => [item.work_id, item.status]), [
        [`work-reply-${actionId}`, 'refused'],
        [`work-reply-${actionId}-r2`, 'queued'],
      ]);

      // The case's ticket changes before the retry begins: begin refuses the
      // new attempt too, leaving the action authority itself intact.
      await pool.query(`
        UPDATE observations SET native_id='ticket-778'
        WHERE lab_id=$1 AND ref=(SELECT evidence_ref FROM cases WHERE lab_id=$1 AND case_id=$2::uuid)`,
      [HOSTED_LAB, caseId]);
      const ticketMismatch = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(ticketMismatch.work_id, `work-reply-${actionId}-r2`);
      const denied = await begin(ticketMismatch);
      assert.equal(denied.json<{ authorized: boolean }>().authorized, false);
      assert.equal(denied.json<{ reason: string }>().reason, 'authority_changed');
      const action = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(action.json<{ status: string }>().status, 'executed');
      assert.deepEqual((await replyWorks()).map((item) => [
        item.work_id, item.status, item.attempt_id === firstTwo[0]?.attempt_id, item.begun_at, item.receipt,
      ]), [
        [`work-reply-${actionId}`, 'refused', true, null, null],
        [`work-reply-${actionId}-r2`, 'refused', false, null, null],
      ]);

      // Restoring the case ticket and completing another fresh confirmation
      // queues a third attempt while both unbegun refusals stay in history.
      await pool.query(`
        UPDATE observations SET native_id='ticket-777'
        WHERE lab_id=$1 AND ref=(SELECT evidence_ref FROM cases WHERE lab_id=$1 AND case_id=$2::uuid)`,
      [HOSTED_LAB, caseId]);
      clock = Date.parse('2026-12-22T11:31:00.000Z');
      const thirdRecheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(thirdRecheck.kind, 'invoice.recheck');
      assert.equal((await begin(thirdRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:31:05.000Z');
      assert.equal((await submit(thirdRecheck, recheckReceiptFor(thirdRecheck, {
        finished_at: '2026-12-22T11:31:05.000Z',
      }))).statusCode, 200);
      const three = await replyWorks();
      assert.deepEqual(three.map((item) => [item.work_id, item.status]), [
        [`work-reply-${actionId}`, 'refused'],
        [`work-reply-${actionId}-r2`, 'refused'],
        [`work-reply-${actionId}-r3`, 'queued'],
      ]);
      assert.equal(three[0]?.attempt_id, firstTwo[0]?.attempt_id);
      assert.equal(three[1]?.attempt_id, firstTwo[1]?.attempt_id);
      assert.notEqual(three[2]?.attempt_id, firstTwo[1]?.attempt_id);

      const retry = (await claim()).json<{
        work: { work_id: string; expected_attempt?: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(retry.work_id, `work-reply-${actionId}-r3`);
      assert.equal((await begin(retry)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:31:10.000Z');
      assert.equal((await submit(retry, replyReceiptFor(retry, {
        reply_article: {
          id: 9003, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
          created_at: '2026-12-22T11:31:10.000Z', body: REPLY_BODY,
        },
        finished_at: '2026-12-22T11:31:10.000Z',
      }))).statusCode, 200);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      const obligationResponse = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      const obligation = obligationResponse.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.deepEqual(obligation.replies.map((item: any) => [
        item.work_id, item.status, item.outcome, item.verified,
      ]), [
        [`work-reply-${actionId}`, 'refused', null, false],
        [`work-reply-${actionId}-r2`, 'refused', null, false],
        [`work-reply-${actionId}-r3`, 'completed', 'replied', true],
      ]);
      assert.equal(obligation.response.work_id, `work-reply-${actionId}`);
      assert.equal(obligation.response.verified, false);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted reply: a failed recheck queues no retry while a later fresh confirmation does', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:00.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders, payload: receipt,
      });
      const replyWorks = async () => {
        const { rows } = await pool.query<{ work_id: string; status: string }>(`
          SELECT work_id, status FROM hosted_connector_work
          WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'
          ORDER BY created_at, work_id`, [HOSTED_LAB, actionId]);
        return rows;
      };

      clock = Date.parse('2026-12-22T10:06:15.000Z');
      assert.equal((await submit(holdWork, holdReceiptFor(holdWork))).statusCode, 200);
      const firstRecheck = (await claim()).json<{ work: { work_id: string; attempt_id: string } }>().work;
      assert.equal((await begin(firstRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:30.000Z');
      assert.equal((await submit(firstRecheck, recheckReceiptFor(firstRecheck))).statusCode, 200);

      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const delayedReply = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(delayedReply.work_id, `work-reply-${actionId}`);
      assert.equal((await begin(delayedReply)).json<{ authorized: boolean }>().authorized, false);
      const newerRecheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal((await begin(newerRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:10.000Z');
      const failed = await submit(newerRecheck, recheckReceiptFor(newerRecheck, {
        outcome: 'unavailable', detail: 'read_failed', invoice: null, peer: null,
        finished_at: '2026-12-22T11:00:10.000Z',
      }));
      assert.equal(failed.statusCode, 200, failed.body);
      assert.deepEqual((await replyWorks()).map((item) => [item.work_id, item.status]), [
        [`work-reply-${actionId}`, 'refused'],
      ]);
      const action = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      const failedView = action.json<{ status: string; recheck: { last_result: string } }>();
      assert.equal(failedView.status, 'executed');
      assert.equal(failedView.recheck.last_result, 'unknown');
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });

      // A later fresh confirmation queues one new attempt and it completes.
      clock = Date.parse('2026-12-22T11:31:00.000Z');
      const laterRecheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(laterRecheck.kind, 'invoice.recheck');
      assert.equal((await begin(laterRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:31:05.000Z');
      assert.equal((await submit(laterRecheck, recheckReceiptFor(laterRecheck, {
        finished_at: '2026-12-22T11:31:05.000Z',
      }))).statusCode, 200);
      assert.deepEqual((await replyWorks()).map((item) => [item.work_id, item.status]), [
        [`work-reply-${actionId}`, 'refused'],
        [`work-reply-${actionId}-r2`, 'queued'],
      ]);
      const retry = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal((await begin(retry)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:31:10.000Z');
      assert.equal((await submit(retry, replyReceiptFor(retry, {
        reply_article: {
          id: 9004, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
          created_at: '2026-12-22T11:31:10.000Z', body: REPLY_BODY,
        },
        finished_at: '2026-12-22T11:31:10.000Z',
      }))).statusCode, 200);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      const obligationResponse = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      const obligation = obligationResponse.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.deepEqual(obligation.replies.map((item: any) => [
        item.work_id, item.status, item.outcome, item.verified,
      ]), [
        [`work-reply-${actionId}`, 'refused', null, false],
        [`work-reply-${actionId}-r2`, 'completed', 'replied', true],
      ]);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted reply: uncertain and post-begin refused receipts are never retried', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:00.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders, payload: receipt,
      });
      const replyWorks = async () => {
        const { rows } = await pool.query<{ work_id: string; status: string; receipt: any }>(`
          SELECT work_id, status, receipt FROM hosted_connector_work
          WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'
          ORDER BY created_at, work_id`, [HOSTED_LAB, actionId]);
        return rows;
      };
      const obligation = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
          headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      };

      clock = Date.parse('2026-12-22T10:06:15.000Z');
      assert.equal((await submit(holdWork, holdReceiptFor(holdWork))).statusCode, 200);
      const firstRecheck = (await claim()).json<{ work: { work_id: string; attempt_id: string } }>().work;
      assert.equal((await begin(firstRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:30.000Z');
      assert.equal((await submit(firstRecheck, recheckReceiptFor(firstRecheck))).statusCode, 200);
      const reply = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(reply.kind, 'ticket.reply');
      assert.equal((await begin(reply)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:40.000Z');
      assert.equal((await submit(reply, replyReceiptFor(reply, {
        outcome: 'unknown', detail: 'reply_result_unknown', reply_article: null,
        finished_at: '2026-12-22T10:06:40.000Z',
      }))).statusCode, 200);
      const uncertain = await obligation();
      assert.equal(uncertain.replies[0].status, 'completed');
      assert.equal(uncertain.replies[0].outcome, 'unknown');
      assert.equal(uncertain.replies[0].verified, false);
      assert.equal(uncertain.response.outcome, 'unknown');
      assert.equal(uncertain.response.verified, false);

      // Two later fresh confirmations never retry an uncertain reply.
      for (const [start, finish] of [
        ['2026-12-22T11:00:05.000Z', '2026-12-22T11:00:10.000Z'],
        ['2026-12-22T11:31:00.000Z', '2026-12-22T11:31:05.000Z'],
      ] as const) {
        clock = Date.parse(start);
        const recheck = (await claim()).json<{
          work: { work_id: string; attempt_id: string; kind: string };
        }>().work;
        assert.equal(recheck.kind, 'invoice.recheck');
        assert.equal((await begin(recheck)).json<{ authorized: boolean }>().authorized, true);
        clock = Date.parse(finish);
        assert.equal((await submit(recheck, recheckReceiptFor(recheck, {
          finished_at: finish,
        }))).statusCode, 200);
        const rows = await replyWorks();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.work_id, `work-reply-${actionId}`);
        assert.equal(rows[0]?.status, 'completed');
        assert.equal(rows[0]?.receipt?.outcome, 'unknown');
        assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      }
    } finally {
      await hosted.close();
    }
  });

  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:00.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders, payload: receipt,
      });
      const replyWorks = async () => {
        const { rows } = await pool.query<{ work_id: string; status: string; receipt: any }>(`
          SELECT work_id, status, receipt FROM hosted_connector_work
          WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'
          ORDER BY created_at, work_id`, [HOSTED_LAB, actionId]);
        return rows;
      };

      clock = Date.parse('2026-12-22T10:06:15.000Z');
      assert.equal((await submit(holdWork, holdReceiptFor(holdWork))).statusCode, 200);
      const firstRecheck = (await claim()).json<{ work: { work_id: string; attempt_id: string } }>().work;
      assert.equal((await begin(firstRecheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:30.000Z');
      assert.equal((await submit(firstRecheck, recheckReceiptFor(firstRecheck))).statusCode, 200);
      const reply = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(reply.kind, 'ticket.reply');
      assert.equal((await begin(reply)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T10:06:40.000Z');
      assert.equal((await submit(reply, replyReceiptFor(reply, {
        outcome: 'refused', detail: 'actor_mismatch', acted_by: null, reply_article: null,
        finished_at: '2026-12-22T10:06:40.000Z',
      }))).statusCode, 200);
      const obligationResponse = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      const obligation = obligationResponse.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.equal(obligation.replies[0].status, 'completed');
      assert.equal(obligation.replies[0].outcome, 'refused');
      assert.equal(obligation.replies[0].detail, 'actor_mismatch');
      assert.equal(obligation.replies[0].verified, false);

      // A later fresh confirmation never retries a reply that already began,
      // even when the connector receipt reports refusal rather than reply.
      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const recheck = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(recheck.kind, 'invoice.recheck');
      assert.equal((await begin(recheck)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:10.000Z');
      assert.equal((await submit(recheck, recheckReceiptFor(recheck, {
        finished_at: '2026-12-22T11:00:10.000Z',
      }))).statusCode, 200);
      const rows = await replyWorks();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.work_id, `work-reply-${actionId}`);
      assert.equal(rows[0]?.status, 'completed');
      assert.equal(rows[0]?.receipt?.outcome, 'refused');
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
    } finally {
      await hosted.close();
    }
  });
});

async function recordApprovalForTest(
  hosted: Hosted, cookie: string, approvalRef: string, overrides: Record<string, unknown> = {},
) {
  const approval = {
    org_id: 'org-a', invoice_name: INVOICE, invoice_class: 'supplier_invoice',
    invoice_revision: REVISION, approval_ref: approvalRef,
    approved_payee: approvalRef === 'approval-obl-0001' ? 'Changed Payee LLC' : 'Revised Payee LLC',
    approved_bill_no: 'SUP-OBL-0001',
    source_health: 'healthy', protected_label: false, owner_ambiguous: false,
    recorded_at: REVISION,
    ...overrides,
  };
  return hosted.inject({
    method: 'POST', url: '/api/v1/approvals', headers: { cookie },
    payload: {
      v: '1.0', approval,
      decision: {
        kind: 'attest_source_readback',
        reason: 'Operator reread the independent approval source before any hold ran.',
        source_ref: `approval-source:${approvalRef}@${String(approval.invoice_revision)}`,
      },
    },
  });
}

test('P11 hosted connector work: approval change before begin refuses the unbegun hold action and allows a fresh request', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const ctx = await prepareApprovedHold(hosted, provider);
      const { connectorHeaders, requester, approver, caseId, caseRevision, actionId } = ctx;
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const actionView = async (id: string) => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/actions/${encodeURIComponent(id)}`, headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{
          status: string; reason: string | null; refused: { code: string } | null;
          targets: Array<{ outcome: string }>;
        }>();
      };
      const workRow = async (workId: string) => {
        const { rows: [row] } = await pool.query<{
          status: string; begun_at: Date | null; completed_at: Date | null; receipt: unknown;
        }>(`SELECT status, begun_at, completed_at, receipt FROM hosted_connector_work
            WHERE lab_id=$1 AND work_id=$2`, [HOSTED_LAB, workId]);
        return row;
      };

      const claimed = await claim();
      const holdWork = claimed.json<{
        work: { work_id: string; attempt_id: string; kind: string; action_id: string; approval_ref: string };
      }>().work;
      assert.equal(holdWork.kind, 'invoice.hold');
      assert.equal(holdWork.action_id, actionId);
      assert.equal(holdWork.approval_ref, 'approval-obl-0001');

      // Approval evidence changes through the real approval route after the hold
      // was approved and queued, but before connector begin.
      const changed = await recordApprovalForTest(hosted, requester, 'approval-obl-0002');
      assert.equal(changed.statusCode, 201, changed.body);
      const refusedBegin = await begin(holdWork);
      assert.equal(refusedBegin.statusCode, 200, refusedBegin.body);
      assert.equal(refusedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(refusedBegin.json<{ reason: string }>().reason, 'authority_changed');

      const refusedRow = await workRow(holdWork.work_id);
      assert.equal(refusedRow?.status, 'refused');
      assert.equal(refusedRow?.begun_at, null);
      assert.equal(refusedRow?.completed_at, null);
      assert.equal(refusedRow?.receipt, null);
      const refusedAction = await actionView(actionId);
      assert.equal(refusedAction.status, 'refused');
      assert.equal(refusedAction.reason, 'authority_changed');
      assert.equal(refusedAction.refused?.code, 'authority_changed');
      assert.equal(refusedAction.targets[0]?.outcome, 'not_attempted');
      const { rows: [intentRow] } = await pool.query<{ write_intent: unknown }>(
        'SELECT write_intent FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [HOSTED_LAB, actionId]);
      assert.equal(intentRow?.write_intent, null);

      const repeatedBegin = await begin(holdWork);
      assert.equal(repeatedBegin.statusCode, 200, repeatedBegin.body);
      assert.equal(repeatedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(repeatedBegin.json<{ reason: string }>().reason, 'work_refused');
      const refusedReceipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(refusedReceipt.statusCode, 409, refusedReceipt.body);
      assert.deepEqual(refusedReceipt.json(), { error: 'work_not_begun' });

      // A fresh request is no longer blocked by the refused action, and still
      // needs the other operator's approval before connector work is queued.
      const freshRequest = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${encodeURIComponent(caseId)}/requests`,
        headers: { cookie: requester },
        payload: {
          v: '1.0', request_id: 'obligation-approval-change-fresh',
          expected_case_revision: caseRevision,
          capability: 'bill.hold', target_ref: `org-a:ap:${INVOICE}`, peer_ref: `org-a:ap:${PEER}`,
          expected_target_revision: REVISION,
          purpose: 'Customer dispute and approval evidence differ from the current invoice record.',
          expected_effect: `Exclude only ${INVOICE} from the next eligible payment run.`,
          impact: 'One supplier payment may be delayed while Finance reviews; legitimate peer stays payable.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Customer receives a factual status reply after the hold is confirmed.',
          recheck_at: '2026-12-22T11:00:00.000Z',
        },
      });
      assert.equal(freshRequest.statusCode, 200, freshRequest.body);
      const freshView = freshRequest.json<{ action_id: string; revision: number; status: string }>();
      assert.equal(freshView.status, 'awaiting_decision');
      const selfApprove = await hosted.inject({
        method: 'POST', url: `/api/v1/actions/${encodeURIComponent(freshView.action_id)}/decisions`,
        headers: { cookie: requester },
        payload: {
          v: '1.0', request_id: 'obligation-approval-change-self',
          expected_revision: freshView.revision, decision: 'approve',
          reason: 'Trying to approve my own request.',
        },
      });
      assert.equal(selfApprove.statusCode, 403, selfApprove.body);
      const freshApprove = await hosted.inject({
        method: 'POST', url: `/api/v1/actions/${encodeURIComponent(freshView.action_id)}/decisions`,
        headers: { cookie: approver },
        payload: {
          v: '1.0', request_id: 'obligation-approval-change-approve',
          expected_revision: freshView.revision, decision: 'approve',
          reason: 'Approved second review against the changed approval evidence.',
        },
      });
      assert.equal(freshApprove.statusCode, 200, freshApprove.body);
      assert.equal(freshApprove.json<{ status: string }>().status, 'dispatching');
      assert.equal(freshApprove.json<{ reason: string }>().reason, 'effect_queued');

      const freshClaimed = await claim();
      const freshWork = freshClaimed.json<{
        work: { work_id: string; attempt_id: string; kind: string; action_id: string; approval_ref: string };
      }>().work;
      assert.equal(freshWork.kind, 'invoice.hold');
      assert.equal(freshWork.action_id, freshView.action_id);
      assert.equal(freshWork.approval_ref, 'approval-obl-0002');
      const freshBegin = await begin(freshWork);
      assert.equal(freshBegin.statusCode, 200, freshBegin.body);
      assert.equal(freshBegin.json<{ authorized: boolean }>().authorized, true);
      const freshReceipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${freshWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(freshWork),
      });
      assert.equal(freshReceipt.statusCode, 200, freshReceipt.body);
      assert.equal((await actionView(freshView.action_id)).status, 'executed');
      assert.equal((await actionView(actionId)).status, 'refused');
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted connector work: a refused duplicate hold keeps a valid sibling action and completes the sibling', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId } = await prepareApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const actionView = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{
          status: string; reason: string | null; refused: unknown;
          targets: Array<{ outcome: string }>;
        }>();
      };

      const { rows: [legalQueued] } = await pool.query<{ work_id: string; status: string }>(
        `SELECT work_id, status FROM hosted_connector_work
         WHERE lab_id=$1 AND action_id=$2 AND kind='invoice.hold'`, [HOSTED_LAB, actionId]);
      assert.equal(legalQueued?.status, 'queued');
      const forcedPayload = {
        v: '1.0', work_id: 'work-forced-sibling-bad', attempt_id: 'att-forced-sibling-bad',
        kind: 'invoice.hold', action_id: actionId, case_id: caseId, org_id: 'org-a',
        target_ref: `org-a:ap:${INVOICE}`, invoice_name: INVOICE, expected_revision: REVISION,
        peer_ref: `org-a:ap:${PEER}`, peer_name: PEER,
        approval_ref: 'approval-wrong-0000', approval_revision: REVISION,
        request_id: 'obligation-hold-request',
      };
      await pool.query(`
        INSERT INTO hosted_connector_work(
          work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload, created_at)
        VALUES ($1,$2,'invoice.hold',$3,$4::uuid,$5,'queued',$6::jsonb,'2020-01-01T00:00:00Z')`, [
        forcedPayload.work_id, HOSTED_LAB, actionId, caseId, forcedPayload.attempt_id,
        JSON.stringify(forcedPayload),
      ]);

      const forced = (await claim()).json<{ work: { work_id: string; attempt_id: string } }>().work;
      assert.equal(forced.work_id, forcedPayload.work_id);
      const forcedBegin = await begin(forced);
      assert.equal(forcedBegin.statusCode, 200, forcedBegin.body);
      assert.equal(forcedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(forcedBegin.json<{ reason: string }>().reason, 'authority_changed');
      const { rows: [forcedRow] } = await pool.query<{ status: string; begun_at: Date | null }>(
        `SELECT status, begun_at FROM hosted_connector_work WHERE lab_id=$1 AND work_id=$2`,
        [HOSTED_LAB, forcedPayload.work_id]);
      assert.equal(forcedRow?.status, 'refused');
      assert.equal(forcedRow?.begun_at, null);

      // The valid sibling work item still owns the action, so the action stays
      // dispatching/effect_queued with its write intent intact.
      const stillDispatching = await actionView();
      assert.equal(stillDispatching.status, 'dispatching');
      assert.equal(stillDispatching.reason, 'effect_queued');
      assert.equal(stillDispatching.refused, null);
      assert.equal(stillDispatching.targets[0]?.outcome, 'not_attempted');
      const { rows: [intentRow] } = await pool.query<{ write_intent: unknown }>(
        'SELECT write_intent FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [HOSTED_LAB, actionId]);
      assert.notEqual(intentRow?.write_intent, null);

      const sibling = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(sibling.work_id, legalQueued!.work_id);
      assert.equal(sibling.kind, 'invoice.hold');
      const siblingBegin = await begin(sibling);
      assert.equal(siblingBegin.statusCode, 200, siblingBegin.body);
      assert.equal(siblingBegin.json<{ authorized: boolean }>().authorized, true);
      const siblingReceipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${sibling.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(sibling),
      });
      assert.equal(siblingReceipt.statusCode, 200, siblingReceipt.body);
      const completed = await actionView();
      assert.equal(completed.status, 'executed');
      assert.equal(completed.targets[0]?.outcome, 'held');
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted connector work: approval change after begin leaves begun hold recovery intact', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const { connectorHeaders, requester, actionId } = await prepareApprovedHold(hosted, provider);
      const claim = () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });

      const claimed = await claim();
      const holdWork = claimed.json<{ work: { work_id: string; attempt_id: string } }>().work;
      const begun = await begin(holdWork);
      assert.equal(begun.statusCode, 200, begun.body);
      assert.equal(begun.json<{ authorized: boolean }>().authorized, true);

      const changed = await recordApprovalForTest(hosted, requester, 'approval-obl-0002');
      assert.equal(changed.statusCode, 201, changed.body);
      const deniedRebegin = await begin(holdWork);
      assert.equal(deniedRebegin.statusCode, 200, deniedRebegin.body);
      assert.equal(deniedRebegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(deniedRebegin.json<{ reason: string }>().reason, 'authority_changed');

      // Already-begun work keeps its begun row, action and write intent so its
      // receipt recovery path remains available.
      const { rows: [begunRow] } = await pool.query<{ status: string; begun_at: Date | null; receipt: unknown }>(
        `SELECT status, begun_at, receipt FROM hosted_connector_work WHERE lab_id=$1 AND work_id=$2`,
        [HOSTED_LAB, holdWork.work_id]);
      assert.equal(begunRow?.status, 'begun');
      assert.ok(begunRow?.begun_at);
      assert.equal(begunRow?.receipt, null);
      const actionAfterDenial = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      const deniedView = actionAfterDenial.json<{ status: string; reason: string; refused: unknown }>();
      assert.equal(deniedView.status, 'dispatching');
      assert.equal(deniedView.reason, 'effect_queued');
      assert.equal(deniedView.refused, null);
      const { rows: [intentRow] } = await pool.query<{ write_intent: unknown }>(
        'SELECT write_intent FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [HOSTED_LAB, actionId]);
      assert.notEqual(intentRow?.write_intent, null);
      assert.equal((await claim()).json<{ work: { work_id: string } }>().work.work_id, holdWork.work_id);

      // Re-attesting the original evidence through the real route lets the
      // already-begun work recover and complete its stored receipt.
      const restored = await recordApprovalForTest(hosted, requester, 'approval-obl-0001');
      assert.equal(restored.statusCode, 201, restored.body);
      const receipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(receipt.statusCode, 200, receipt.body);
      assert.equal(receipt.json<{ completed: boolean }>().completed, true);
      const actionAfterReceipt = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(actionAfterReceipt.json<{ status: string }>().status, 'executed');
    } finally {
      await hosted.close();
    }
  });
});

const RELEASED_REVISION = '2026-12-22T10:55:00.000000Z';

function releasedObservation(name: string, overrides: Record<string, unknown> = {}) {
  return observation(name, {
    modified_local: '2026-12-22 10:55:00.000000', modified_at: RELEASED_REVISION,
    modified_by: FINANCE_ID, workflow_state: 'Pending Hold Review', on_hold: false,
    observed_at: RELEASED_REVISION,
    ...overrides,
  });
}

function recheckReceiptFor(
  work: { work_id: string; attempt_id: string },
  overrides: Record<string, unknown> = {},
) {
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.recheck',
    outcome: 'checked', detail: null, reader_user_id: BILLING_ID,
    invoice: heldObservation(INVOICE), peer: peerBase(),
    finished_at: '2026-12-22T10:06:30.000Z',
    ...overrides,
  };
}

function editedRecheckReceiptFor(
  work: { work_id: string; attempt_id: string },
  overrides: Record<string, unknown> = {},
) {
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.edited_recheck',
    outcome: 'checked', detail: null, reader_user_id: BILLING_ID,
    invoice: heldObservation(INVOICE),
    finished_at: '2026-12-22T10:06:30.000Z',
    ...overrides,
  };
}

function replyReceiptFor(
  work: { work_id: string; attempt_id: string },
  overrides: Record<string, unknown> = {},
) {
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
    outcome: 'replied', detail: null,
    acted_by: { zammad_user_id: SUPPORT_ID, login: SUPPORT_LOGIN },
    ticket_id: 777,
    reply_article: {
      id: 9001, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
      created_at: '2026-12-22T10:06:40.000Z', body: REPLY_BODY,
    },
    finished_at: '2026-12-22T10:06:40.000Z',
    ...overrides,
  };
}

test('P11 hosted recheck: due scheduled recheck advances the deadline, a later lapse is recorded honestly and re-entry duplicates nothing', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:30.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);

      const claim = async () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = async (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = async (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders,
        payload: receipt,
      });

      const initial = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(initial.kind, 'invoice.recheck');
      assert.equal((await begin(initial)).json<{ authorized: boolean }>().authorized, true);
      const confirmed = await submit(initial, recheckReceiptFor(initial));
      assert.equal(confirmed.statusCode, 200, confirmed.body);

      const reply = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(reply.kind, 'ticket.reply');
      assert.equal((await begin(reply)).json<{ authorized: boolean }>().authorized, true);
      assert.equal((await submit(reply, replyReceiptFor(reply))).statusCode, 200);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });

      const before = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      const beforeView = before.json<{
        status: string; revision: number;
        recheck: { next_at: string; last_result: string; last_confirmed_at: string };
      }>();
      assert.equal(beforeView.status, 'executed');
      assert.equal(beforeView.recheck.last_result, 'held');
      assert.equal(beforeView.recheck.next_at, '2026-12-22T11:00:00.000Z');
      assert.equal(beforeView.recheck.last_confirmed_at, '2026-12-22T10:06:30.000Z');

      // Time passes the stored recheck deadline. The next connector claim
      // queues one deterministic scheduled recheck and claims it.
      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const due = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string; invoice_name: string; peer_name: string } }>().work;
      assert.equal(due.kind, 'invoice.recheck');
      assert.match(due.work_id, /^work-recheck-[0-9a-f]{24}$/);
      assert.equal(due.invoice_name, INVOICE);
      assert.equal(due.peer_name, PEER);
      assert.equal((await begin(due)).json<{ authorized: boolean }>().authorized, true);

      clock = Date.parse('2026-12-22T11:00:10.000Z');
      const releasedReceipt = recheckReceiptFor(due, {
        invoice: releasedObservation(INVOICE),
        finished_at: '2026-12-22T11:00:10.000Z',
      });
      const lapsed = await submit(due, releasedReceipt);
      assert.equal(lapsed.statusCode, 200, lapsed.body);
      assert.equal(lapsed.json<{ duplicate: boolean }>().duplicate, false);

      const after = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      const afterView = after.json<{
        status: string; reason: string; revision: number;
        recheck: {
          next_at: string; last_result: string; last_confirmed_at: string;
          conflict: { kind: string; appeared_at: string; observed_at: string } | null;
        };
      }>();
      assert.equal(afterView.status, 'needs_investigation');
      assert.equal(afterView.reason, 'released_by_finance');
      assert.equal(afterView.recheck.last_result, 'conflict');
      assert.equal(afterView.recheck.conflict?.kind, 'released_by_finance');
      assert.equal(afterView.recheck.conflict?.appeared_at, RELEASED_REVISION);
      assert.equal(afterView.recheck.conflict?.observed_at, '2026-12-22T11:00:10.000Z');
      assert.equal(afterView.recheck.last_confirmed_at, '2026-12-22T10:06:30.000Z');
      assert.equal(afterView.recheck.next_at, '2026-12-22T11:30:10.000Z');

      const notifications = await pool.query<{
        kind: string; action_id: string; payload: { reason: string; trigger: string; previous_status: string; status: string };
      }>('SELECT kind, action_id, payload FROM p08_owner_notifications WHERE lab_id=$1 AND action_id=$2',
      [HOSTED_LAB, actionId]);
      assert.equal(notifications.rowCount, 1);
      assert.equal(notifications.rows[0]?.kind, 'protection_lapsed');
      assert.equal(notifications.rows[0]?.payload.trigger, 'due');
      assert.equal(notifications.rows[0]?.payload.reason, 'released_by_finance');
      assert.equal(notifications.rows[0]?.payload.previous_status, 'executed');
      assert.equal(notifications.rows[0]?.payload.status, 'needs_investigation');
      const runs = await pool.query<{ trigger: string; notification_id: string | null }>(
        'SELECT trigger, notification_id::text AS notification_id FROM p08_recheck_runs WHERE lab_id=$1 AND action_id=$2',
        [HOSTED_LAB, actionId]);
      assert.equal(runs.rowCount, 1);
      assert.equal(runs.rows[0]?.trigger, 'due');
      assert.ok(runs.rows[0]?.notification_id);

      // No new write and no second customer reply are queued after the lapse.
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      const replyWorks = await pool.query(
        "SELECT 1 FROM hosted_connector_work WHERE lab_id=$1 AND action_id=$2 AND kind='ticket.reply'",
        [HOSTED_LAB, actionId]);
      assert.equal(replyWorks.rowCount, 1);

      // Re-entry of the same receipt is a duplicate and never repeats a side effect.
      const replay = await submit(due, releasedReceipt);
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json<{ duplicate: boolean }>().duplicate, true);
      const afterReplay = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(afterReplay.json<{ revision: number }>().revision, afterView.revision);
      const counts = await pool.query<{ notifications: string; runs: string }>(`
        SELECT (SELECT count(*)::text FROM p08_owner_notifications WHERE lab_id=$1 AND action_id=$2) AS notifications,
               (SELECT count(*)::text FROM p08_recheck_runs WHERE lab_id=$1 AND action_id=$2) AS runs`,
      [HOSTED_LAB, actionId]);
      assert.deepEqual(counts.rows[0], { notifications: '1', runs: '1' });

      const obligations = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      assert.equal(obligations.statusCode, 200, obligations.body);
      const obligation = obligations.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.equal(obligation.effect.status, 'needs_investigation');
      assert.equal(obligation.effect.reason, 'released_by_finance');
      assert.equal(obligation.recheck.recorded.last_result, 'conflict');
      assert.equal(obligation.recheck.recorded.conflict.kind, 'released_by_finance');
      assert.equal(obligation.recheck.independent.confirmed, false);
      assert.equal(obligation.recheck.independent.invoice.on_hold, false);
      assert.equal(obligation.recheck.runs.length, 1);
      assert.equal(obligation.recheck.runs[0].trigger, 'due');
      assert.equal(obligation.owner_notifications.length, 1);
      assert.equal(obligation.owner_notifications[0].kind, 'protection_lapsed');
      assert.equal(obligation.response.verified, true);
    } finally {
      await hosted.close();
    }
  });
});

test('P16C T1 check history: each scheduled hold check returns its recorded time and outcome, and unrecorded results stay unknown', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:30.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);

      const claim = async () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = async (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = async (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders,
        payload: receipt,
      });

      // The initial independent confirmation happens before the stored recheck
      // deadline, so it records no scheduled run. Complete the reply it queues
      // so the next claim is a due scheduled check.
      const initial = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(initial.kind, 'invoice.recheck');
      assert.equal((await begin(initial)).json<{ authorized: boolean }>().authorized, true);
      assert.equal((await submit(initial, recheckReceiptFor(initial))).statusCode, 200);
      const reply = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(reply.kind, 'ticket.reply');
      assert.equal((await begin(reply)).json<{ authorized: boolean }>().authorized, true);
      assert.equal((await submit(reply, replyReceiptFor(reply))).statusCode, 200);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      const initialRuns = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p08_recheck_runs WHERE lab_id=$1 AND action_id=$2',
        [HOSTED_LAB, actionId]);
      assert.equal(initialRuns.rows[0]?.n, 0);

      // First scheduled check at 11:00:10 confirms the hold is still in place.
      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const firstDue = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(firstDue.kind, 'invoice.recheck');
      assert.match(firstDue.work_id, /^work-recheck-[0-9a-f]{24}$/);
      assert.equal((await begin(firstDue)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:10.000Z');
      const firstSaved = await submit(firstDue, recheckReceiptFor(firstDue, {
        finished_at: '2026-12-22T11:00:10.000Z',
      }));
      assert.equal(firstSaved.statusCode, 200, firstSaved.body);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });

      // Second scheduled check at 11:30:20 finds Finance released the invoice at
      // 11:25; protection stopped being confirmed at that check.
      clock = Date.parse('2026-12-22T11:30:15.000Z');
      const secondDue = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(secondDue.kind, 'invoice.recheck');
      assert.notEqual(secondDue.work_id, firstDue.work_id);
      assert.equal((await begin(secondDue)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:30:20.000Z');
      const released = releasedObservation(INVOICE, {
        modified_local: '2026-12-22 11:25:00.000000',
        modified_at: '2026-12-22T11:25:00.000000Z',
        observed_at: '2026-12-22T11:25:00.000000Z',
      });
      const secondSaved = await submit(secondDue, recheckReceiptFor(secondDue, {
        invoice: released, finished_at: '2026-12-22T11:30:20.000Z',
      }));
      assert.equal(secondSaved.statusCode, 200, secondSaved.body);

      const storedRuns = await pool.query<{
        run_id: string; action_id: string; trigger: string; notification_id: string | null;
        recorded_at: Date; result: { recheck: { last_result: string; last_checked_at: string } };
      }>(`
        SELECT run_id, action_id, trigger, notification_id::text AS notification_id, recorded_at, result
        FROM p08_recheck_runs WHERE lab_id=$1 AND action_id=$2 ORDER BY recorded_at, run_id`,
      [HOSTED_LAB, actionId]);
      assert.equal(storedRuns.rowCount, 2);
      assert.equal(storedRuns.rows[0]?.result.recheck.last_result, 'held');
      assert.equal(storedRuns.rows[1]?.result.recheck.last_result, 'conflict');

      type CheckRun = {
        run_id: string; action_id: string; trigger: string; notification_id: string | null;
        recorded_at: string; checked_at: string | null; outcome: string | null;
      };
      const getObligation = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
          headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      };

      const obligation = await getObligation();
      assert.equal(obligation.case_id, caseId);
      assert.equal(obligation.primary_action_id, actionId);
      assert.equal(obligation.recheck.recorded.last_result, 'conflict');
      assert.equal(obligation.recheck.recorded.conflict.observed_at, '2026-12-22T11:30:20.000Z');
      const expectedRuns: CheckRun[] = [
        {
          run_id: storedRuns.rows[0]!.run_id, action_id: actionId, trigger: 'due', notification_id: null,
          recorded_at: '2026-12-22T11:00:10.000Z',
          checked_at: '2026-12-22T11:00:10.000Z', outcome: 'held',
        },
        {
          run_id: storedRuns.rows[1]!.run_id, action_id: actionId, trigger: 'due',
          notification_id: storedRuns.rows[1]!.notification_id,
          recorded_at: '2026-12-22T11:30:20.000Z',
          checked_at: '2026-12-22T11:30:20.000Z', outcome: 'conflict',
        },
      ];
      assert.deepEqual(obligation.recheck.runs, expectedRuns);
      assert.equal(JSON.stringify(obligation.recheck.runs).includes('"result"'), false);

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: requester } });
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftObligation = shift.json<{ obligations: Array<Record<string, any>> }>()
        .obligations.find((item) => item.case_id === caseId)!;
      assert.deepEqual(shiftObligation.recheck.runs, expectedRuns);

      // A stored run with no recorded outcome/time, and a stored view that is
      // bound to a different case, both keep those facts null rather than
      // guessing. Raw stored result JSON stays out of the read.
      const genuine = storedRuns.rows[0]!.result as Record<string, unknown>;
      await pool.query(`
        INSERT INTO p08_recheck_runs(lab_id, run_id, action_id, trigger, result, notification_id, recorded_at)
        VALUES ($1, 'run-unrecorded-check', $2, 'grant_expired', $3::jsonb, NULL, '2026-12-22T11:45:00.000Z'),
               ($1, 'run-foreign-case-result', $2, 'due', $4::jsonb, NULL, '2026-12-22T11:50:00.000Z')`, [
        HOSTED_LAB, actionId,
        JSON.stringify({ v: '1.0', lab_id: HOSTED_LAB, case_id: caseId, action_id: actionId }),
        JSON.stringify({ ...genuine, case_id: randomUUID() }),
      ]);
      const withUnknown = await getObligation();
      assert.equal(withUnknown.recheck.runs.length, 4);
      assert.deepEqual(withUnknown.recheck.runs.slice(0, 2), expectedRuns);
      assert.deepEqual(withUnknown.recheck.runs.slice(2), [
        {
          run_id: 'run-unrecorded-check', action_id: actionId, trigger: 'grant_expired',
          notification_id: null, recorded_at: '2026-12-22T11:45:00.000Z',
          checked_at: null, outcome: null,
        },
        {
          run_id: 'run-foreign-case-result', action_id: actionId, trigger: 'due',
          notification_id: null, recorded_at: '2026-12-22T11:50:00.000Z',
          checked_at: null, outcome: null,
        },
      ]);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted recheck: an unavailable independent reader stays unknown and never confirms or invents a lapse', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const clock = Date.parse('2026-12-22T10:06:30.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);
      const claimed = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const work = claimed.json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(work.kind, 'invoice.recheck');
      const begun = await hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      assert.equal(begun.json<{ authorized: boolean }>().authorized, true);
      const receipt = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders,
        payload: {
          v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.recheck',
          outcome: 'unavailable', detail: 'reader_unavailable', reader_user_id: null,
          invoice: null, peer: null, finished_at: '2026-12-22T10:06:31.000Z',
        },
      });
      assert.equal(receipt.statusCode, 200, receipt.body);

      const action = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      const view = action.json<{
        status: string; recheck: { last_result: string; last_confirmed_at: string | null; conflict: unknown };
      }>();
      assert.equal(view.status, 'executed');
      assert.equal(view.recheck.last_result, 'unknown');
      // The completed hold readback stays the last confirmed state; the
      // unavailable independent reader neither confirms nor contradicts it.
      assert.equal(view.recheck.last_confirmed_at, '2026-12-22T10:06:30.000Z');
      assert.equal(view.recheck.conflict, null);
      const notifications = await pool.query(
        'SELECT 1 FROM p08_owner_notifications WHERE lab_id=$1 AND action_id=$2', [HOSTED_LAB, actionId]);
      assert.equal(notifications.rowCount, 0);
      // No reply is queued from an unavailable readback.
      assert.deepEqual((await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      })).json(), { v: '1.0', work: null });
      const obligations = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      const obligation = obligations.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.equal(obligation.recheck.independent.confirmed, false);
      assert.equal(obligation.recheck.independent.outcome, 'unavailable');
      assert.equal(obligation.recheck.independent.reader_user_id, null);
      assert.equal(obligation.response.verified, false);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted obligation: a hold receipt attributed to the wrong native actor is refused', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    try {
      const { connectorHeaders, requester, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const receipt = holdReceiptFor(holdWork, { erp_user_id: 'unapproved-erp-user' });
      const saved = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: receipt,
      });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(saved.json<{ completed: boolean }>().completed, true);
      const action = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(action.json<{ status: string; reason: string }>().status, 'refused');
      assert.equal(action.json<{ reason: string }>().reason, 'actor_mismatch');
      // No follow-up work is queued when the effect is refused.
      const poll = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      assert.deepEqual(poll.json(), { v: '1.0', work: null });
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted case facts: payment links come only from a recorded lab case link and unknown stays distinct', async () => {
  await disposableLab(async (store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    type PaymentInsert = {
      org_id: string; kill_bill_invoice_id: string; case_id: string | null;
      amount_minor: number; currency: string;
      kill_bill_payment_status: string; formance_settlement_status: string; erpnext_mirror_status: string;
      workflow_status: string; needs_reconciliation: boolean; reconciliation_reason: string | null;
      settle_at: string; created_at: string; updated_at: string;
    };
    const paymentValues = (overrides: Partial<PaymentInsert> = {}): PaymentInsert => ({
      org_id: 'org-a', kill_bill_invoice_id: '11111111-1111-4111-8111-111111111111',
      case_id: null, amount_minor: 24000, currency: 'USD',
      kill_bill_payment_status: 'NOT_STARTED', formance_settlement_status: 'NONE',
      erpnext_mirror_status: 'NOT_MIRRORED', workflow_status: 'created',
      needs_reconciliation: false, reconciliation_reason: null,
      settle_at: '2026-12-23T10:00:00.000Z',
      created_at: '2026-12-22T10:00:00.000Z', updated_at: '2026-12-22T10:00:00.000Z',
      ...overrides,
    });
    const insertPayment = async (labId: string, ref: string, values: PaymentInsert) => {
      const keys = Object.keys(values) as Array<keyof PaymentInsert>;
      await pool.query(`
        INSERT INTO p09_payments(lab_id, business_payment_ref, ${keys.join(', ')})
        VALUES ($1, $2, ${keys.map((_, index) => `$${index + 3}`).join(', ')})`,
      [labId, ref, ...keys.map((key) => values[key])]);
    };
    try {
      const { requester, caseId } = await setupApprovedHold(hosted, provider);
      const obligationFor = async (targetCaseId: string) => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(targetCaseId)}`,
          headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        const obligations = response.json<{ obligations: Array<Record<string, any>> }>().obligations;
        assert.equal(obligations.length, 1);
        return obligations[0]!;
      };

      // No payment row is an explicit unlinked fact, and the placeholder reply
      // stays separate from the reply list.
      const initial = await obligationFor(caseId);
      assert.deepEqual(initial.payment, { state: 'unlinked', reason: null, links: [] });
      assert.deepEqual(initial.replies, []);
      assert.deepEqual(initial.response, {
        work_id: null, status: null, attempt_id: null, ticket_id: null, outcome: null,
        detail: null, acted_by: null, reply_article: null, body: null, verified: false,
        finished_at: null,
      });

      // A case opened from a settlement observation is not linked by its source.
      const settlementRecord = {
        v: '1.0' as const,
        subject: { org_id: 'org-a', source: 'settlement', native_invoice_id: INVOICE },
        native_id: 'settlement-obl-0001', source_revision: 1,
        occurred_at: '2026-12-22T10:00:00.000Z',
        actor: 'settlement-worker', actor_kind: 'service' as const,
        record_kind: 'native_observation' as const,
        operation: 'settlement.observed', result: 'recorded',
        facts: { invoice_number: INVOICE },
      };
      const settlementObs = await store.ingest(
        { labId: HOSTED_LAB, connectorId: HOSTED_NATIVE_CONNECTOR_ID }, settlementRecord);
      const settlementOpen = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: requester },
        payload: { v: '1.0', request_id: 'obligation-open-settlement', evidence_ref: settlementObs.ref },
      });
      assert.equal(settlementOpen.statusCode, 201, settlementOpen.body);
      const settlementCaseId = settlementOpen.json<{ case_id: string }>().case_id;
      assert.deepEqual((await obligationFor(settlementCaseId)).payment,
        { state: 'unlinked', reason: null, links: [] });

      // An unlinked payment row, and another lab's row for a case with the same
      // UUID, never attach to either case.
      await insertPayment(HOSTED_LAB, 'bpr-unlinked-0001', paymentValues({
        kill_bill_invoice_id: '20000000-0000-4000-8000-000000000001',
      }));
      const otherRef = randomUUID();
      await pool.query(`
        INSERT INTO observations(lab_id, ref, org_id, source, native_id, native_invoice_id, record)
        VALUES ('other-lab', $1::uuid, 'org-a', 'billing', 'other-lab-native-1', $2, $3::jsonb)`, [
        otherRef, INVOICE, JSON.stringify(record('other-lab-native-1', INVOICE, 24000, REVISION)),
      ]);
      await pool.query(`
        INSERT INTO cases(lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner)
        VALUES ('other-lab', $1::uuid, 'org-a', 'billing', $2, $3::uuid, 'outsider')`, [
        settlementCaseId, INVOICE, otherRef,
      ]);
      await insertPayment('other-lab', 'bpr-otherlab-0001', paymentValues({
        kill_bill_invoice_id: '20000000-0000-4000-8000-000000000002',
        case_id: settlementCaseId, amount_minor: 9900,
      }));
      assert.deepEqual((await obligationFor(settlementCaseId)).payment,
        { state: 'unlinked', reason: null, links: [] });
      assert.deepEqual((await obligationFor(caseId)).payment,
        { state: 'unlinked', reason: null, links: [] });

      // Two recorded links for this case return in recording order, with the
      // exact stored facts.
      await insertPayment(HOSTED_LAB, 'bpr-link-b', paymentValues({
        kill_bill_invoice_id: '30000000-0000-4000-8000-000000000002',
        case_id: caseId, amount_minor: 24000,
        kill_bill_payment_status: 'SUCCESS', formance_settlement_status: 'SETTLED',
        erpnext_mirror_status: 'RECONCILED', workflow_status: 'settled',
        needs_reconciliation: false, reconciliation_reason: null,
        settle_at: '2026-12-23T10:00:00.000Z',
        created_at: '2026-12-22T10:20:00.000Z', updated_at: '2026-12-22T10:21:00.000Z',
      }));
      await insertPayment(HOSTED_LAB, 'bpr-link-a', paymentValues({
        kill_bill_invoice_id: '30000000-0000-4000-8000-000000000001',
        case_id: caseId, amount_minor: 12000,
        kill_bill_payment_status: 'PENDING', formance_settlement_status: 'PENDING_SETTLEMENT',
        erpnext_mirror_status: 'OPEN', workflow_status: 'pending',
        needs_reconciliation: true, reconciliation_reason: 'settlement_pending',
        settle_at: '2026-12-23T09:00:00.000Z',
        created_at: '2026-12-22T10:10:00.000Z', updated_at: '2026-12-22T10:11:00.000Z',
      }));
      const linked = await obligationFor(caseId);
      assert.deepEqual(linked.payment, {
        state: 'linked', reason: null,
        links: [
          {
            business_payment_ref: 'bpr-link-a', org_id: 'org-a',
            kill_bill_invoice_id: '30000000-0000-4000-8000-000000000001',
            amount_minor: 12000, currency: 'USD',
            kill_bill_payment_status: 'PENDING', formance_settlement_status: 'PENDING_SETTLEMENT',
            erpnext_mirror_status: 'OPEN', workflow_status: 'pending',
            needs_reconciliation: true, reconciliation_reason: 'settlement_pending',
            settle_at: '2026-12-23T09:00:00.000Z',
            created_at: '2026-12-22T10:10:00.000Z', updated_at: '2026-12-22T10:11:00.000Z',
          },
          {
            business_payment_ref: 'bpr-link-b', org_id: 'org-a',
            kill_bill_invoice_id: '30000000-0000-4000-8000-000000000002',
            amount_minor: 24000, currency: 'USD',
            kill_bill_payment_status: 'SUCCESS', formance_settlement_status: 'SETTLED',
            erpnext_mirror_status: 'RECONCILED', workflow_status: 'settled',
            needs_reconciliation: false, reconciliation_reason: null,
            settle_at: '2026-12-23T10:00:00.000Z',
            created_at: '2026-12-22T10:20:00.000Z', updated_at: '2026-12-22T10:21:00.000Z',
          },
        ],
      });
      const settlementUnlinked = await obligationFor(settlementCaseId);
      assert.deepEqual(settlementUnlinked.payment, { state: 'unlinked', reason: null, links: [] });

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: requester } });
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftObligations = shift.json<{ obligations: Array<Record<string, any>> }>().obligations;
      assert.deepEqual(shiftObligations.find((item) => item.case_id === caseId)?.payment, linked.payment);
      assert.deepEqual(shiftObligations.find((item) => item.case_id === settlementCaseId)?.payment,
        settlementUnlinked.payment);

      // An absent or unreadable payment store is unknown, never "not linked".
      await pool.query('ALTER TABLE p09_payments RENAME TO p09_payments_hidden_item8');
      try {
        assert.deepEqual((await obligationFor(caseId)).payment,
          { state: 'unknown', reason: 'payment_store_unavailable', links: [] });
        assert.deepEqual((await obligationFor(settlementCaseId)).payment,
          { state: 'unknown', reason: 'payment_store_unavailable', links: [] });
      } finally {
        await pool.query('ALTER TABLE p09_payments_hidden_item8 RENAME TO p09_payments');
      }
      assert.deepEqual((await obligationFor(caseId)).payment, linked.payment);
      assert.deepEqual((await obligationFor(settlementCaseId)).payment,
        { state: 'unlinked', reason: null, links: [] });

      // Reading obligations does not change the recorded payments or work.
      const counts = await pool.query<{ payments: string }>(
        'SELECT count(*)::text AS payments FROM p09_payments WHERE lab_id=$1', [HOSTED_LAB]);
      assert.equal(counts.rows[0]?.payments, '3');
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted case facts: every ticket reply keeps its own body, receipt and verification', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
    });
    const secondBody = `The review is still open on invoice ${INVOICE}. No payment will be released while the review is open.`;
    const queuedBody = `A further status update on invoice ${INVOICE} while the review continues.`;
    const misboundQueuedBody = 'A queued update whose receipt names a different attempt.';
    const misboundNativeBody = 'Native article text from another attempt that must stay hidden.';
    const wrongTicketQueuedBody = 'A queued update whose receipt names a different ticket.';
    const wrongTicketNativeBody = 'Native article text from another ticket that must stay hidden.';
    try {
      const { requester, caseId, actionId } = await setupApprovedHold(hosted, provider);
      type ReplyWorkStatus = 'queued' | 'completed';
      const insertReplyWork = async (
        workId: string, attemptId: string, createdAt: string,
        status: ReplyWorkStatus, body: string, receipt: Record<string, unknown> | null,
      ) => {
        await pool.query(`
          INSERT INTO hosted_connector_work(
            work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload, receipt,
            created_at, completed_at, updated_at)
          VALUES ($1,$2,'ticket.reply',$3,$4::uuid,$5,$6,$7::jsonb,$8::jsonb,$9::timestamptz,$10::timestamptz,$11::timestamptz)`, [
          workId, HOSTED_LAB, actionId, caseId, attemptId, status,
          JSON.stringify({
            v: '1.0', work_id: workId, attempt_id: attemptId, kind: 'ticket.reply',
            action_id: actionId, case_id: caseId, org_id: 'org-a', ticket_id: 777, body,
          }),
          receipt === null ? null : JSON.stringify(receipt),
          createdAt, status === 'completed' ? createdAt : null, createdAt,
        ]);
      };
      const firstReceipt = replyReceiptFor({ work_id: 'work-reply-first', attempt_id: 'att-reply-first' });
      const secondReceipt = replyReceiptFor(
        { work_id: 'work-reply-second', attempt_id: 'att-reply-second' },
        {
          reply_article: {
            id: 9002, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
            created_at: '2026-12-22T10:09:05.000Z', body: secondBody,
          },
          finished_at: '2026-12-22T10:09:05.000Z',
        });
      const misboundReceipt = replyReceiptFor(
        { work_id: 'work-reply-misbound', attempt_id: 'att-reply-other' },
        {
          reply_article: {
            id: 9003, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
            created_at: '2026-12-22T10:10:05.000Z', body: misboundNativeBody,
          },
          finished_at: '2026-12-22T10:10:05.000Z',
        });
      const mismatchReceipt = replyReceiptFor(
        { work_id: 'work-reply-mismatch', attempt_id: 'att-reply-mismatch' },
        {
          ticket_id: 778,
          reply_article: {
            id: 9004, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
            created_at: '2026-12-22T10:12:05.000Z', body: wrongTicketNativeBody,
          },
          finished_at: '2026-12-22T10:12:05.000Z',
        });
      // Insert out of order; the projection lists replies by recording time.
      await insertReplyWork('work-reply-mismatch', 'att-reply-mismatch', '2026-12-22T10:12:00.000Z',
        'completed', wrongTicketQueuedBody, mismatchReceipt);
      await insertReplyWork('work-reply-misbound', 'att-reply-misbound', '2026-12-22T10:11:00.000Z',
        'completed', misboundQueuedBody, misboundReceipt);
      await insertReplyWork('work-reply-first', 'att-reply-first', '2026-12-22T10:06:40.000Z',
        'completed', REPLY_BODY, firstReceipt);
      await insertReplyWork('work-reply-queued', 'att-reply-queued', '2026-12-22T10:10:00.000Z',
        'queued', queuedBody, null);
      await insertReplyWork('work-reply-second', 'att-reply-second', '2026-12-22T10:09:00.000Z',
        'completed', secondBody, secondReceipt);

      const response = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      assert.equal(response.statusCode, 200, response.body);
      const obligation = response.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.deepEqual(obligation.response, {
        work_id: 'work-reply-first', status: 'completed', attempt_id: 'att-reply-first',
        ticket_id: 777, outcome: 'replied', detail: null,
        acted_by: { zammad_user_id: SUPPORT_ID, login: SUPPORT_LOGIN },
        reply_article: {
          id: 9001, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
          created_at: '2026-12-22T10:06:40.000Z', body: REPLY_BODY,
        },
        body: REPLY_BODY, verified: true, finished_at: '2026-12-22T10:06:40.000Z',
      });
      assert.equal(obligation.replies.length, 5);
      assert.deepEqual(obligation.replies.map((item: any) => item.work_id), [
        'work-reply-first', 'work-reply-second', 'work-reply-queued',
        'work-reply-misbound', 'work-reply-mismatch',
      ]);
      assert.deepEqual(obligation.replies.map((item: any) => item.action_id),
        [actionId, actionId, actionId, actionId, actionId]);
      assert.deepEqual(obligation.replies.map((item: any) => item.verified),
        [true, true, false, false, false]);
      assert.deepEqual(obligation.replies.map((item: any) => item.body),
        [REPLY_BODY, secondBody, queuedBody, misboundQueuedBody, wrongTicketQueuedBody]);
      assert.deepEqual(obligation.replies[0], {
        action_id: actionId, work_id: 'work-reply-first', status: 'completed',
        attempt_id: 'att-reply-first', ticket_id: 777, outcome: 'replied', detail: null,
        acted_by: { role: 'support', label: 'Support agent' },
        reply_article: {
          id: 9001, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
          created_at: '2026-12-22T10:06:40.000Z', body: REPLY_BODY,
        },
        body: REPLY_BODY, verified: true, finished_at: '2026-12-22T10:06:40.000Z',
      });
      assert.deepEqual(obligation.replies[1], {
        action_id: actionId, work_id: 'work-reply-second', status: 'completed',
        attempt_id: 'att-reply-second', ticket_id: 777, outcome: 'replied', detail: null,
        acted_by: { role: 'support', label: 'Support agent' },
        reply_article: {
          id: 9002, internal: false, sender: 'Agent', author_id: SUPPORT_ID,
          created_at: '2026-12-22T10:09:05.000Z', body: secondBody,
        },
        body: secondBody, verified: true, finished_at: '2026-12-22T10:09:05.000Z',
      });
      assert.deepEqual(obligation.replies[2], {
        action_id: actionId, work_id: 'work-reply-queued', status: 'queued',
        attempt_id: 'att-reply-queued', ticket_id: 777, outcome: null, detail: null,
        acted_by: null, reply_article: null, body: queuedBody, verified: false, finished_at: null,
      });
      // A receipt bound to another attempt keeps only the queued work visible.
      assert.deepEqual(obligation.replies[3], {
        action_id: actionId, work_id: 'work-reply-misbound', status: 'completed',
        attempt_id: 'att-reply-misbound', ticket_id: 777, outcome: null, detail: null,
        acted_by: null, reply_article: null, body: misboundQueuedBody, verified: false, finished_at: null,
      });
      // A receipt naming another ticket keeps only the queued work visible.
      assert.deepEqual(obligation.replies[4], {
        action_id: actionId, work_id: 'work-reply-mismatch', status: 'completed',
        attempt_id: 'att-reply-mismatch', ticket_id: 777, outcome: null, detail: null,
        acted_by: null, reply_article: null, body: wrongTicketQueuedBody, verified: false, finished_at: null,
      });
      const repliesJson = JSON.stringify(obligation.replies);
      assert.equal(repliesJson.includes(SUPPORT_LOGIN), false);
      assert.equal(repliesJson.includes('login'), false);
      assert.equal(repliesJson.includes('zammad_user_id'), false);
      assert.equal(repliesJson.includes(misboundNativeBody), false);
      assert.equal(repliesJson.includes(wrongTicketNativeBody), false);

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: requester } });
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftObligation = shift.json<{ obligations: Array<Record<string, any>> }>()
        .obligations.find((item) => item.case_id === caseId);
      assert.deepEqual(shiftObligation?.replies, obligation.replies);
      assert.deepEqual(shiftObligation?.response, obligation.response);
      assert.equal(JSON.stringify(shiftObligation?.replies).includes(SUPPORT_LOGIN), false);
      const counts = await pool.query<{ works: string }>(
        'SELECT count(*)::text AS works FROM hosted_connector_work WHERE lab_id=$1', [HOSTED_LAB]);
      assert.equal(counts.rows[0]?.works, '6');
    } finally {
      await hosted.close();
    }
  });
});

type ManualActionsResult =
  | { ok: true; value: { actions: Array<Record<string, any>> } }
  | { ok: false; kind: string };
type ManualClient = {
  actions(caseId: string): Promise<ManualActionsResult>;
  caseTurns(caseId: string): Promise<{ ok: boolean; kind?: string }>;
};

async function manualReaderFor(hosted: Hosted, cookie: string): Promise<ManualClient> {
  const source = readFileSync(new URL('../../../apps/web/manual-client.js', import.meta.url), 'utf8');
  const fetchStub = async (path: string, init?: Record<string, unknown>) => {
    const reply = await hosted.inject({
      method: init?.method === 'POST' ? 'POST' : 'GET',
      url: path,
      headers: { cookie },
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    });
    return { status: reply.statusCode, json: async () => reply.json<unknown>() };
  };
  const createManualClient = runInNewContext(
    `${source}\n;createManualClient`,
    {
      document: {
        head: {
          querySelectorAll: (selector: string) => selector === 'meta[name="ares-test-profile"]'
            ? [{ content: 'p05b-manual' }] : [],
        },
      },
      location: { origin: 'http://ares.p05b.test' },
      fetch: fetchStub,
      URLSearchParams,
      crypto: globalThis.crypto,
    },
  ) as () => ManualClient | null;
  const manual = createManualClient();
  assert.ok(manual);
  return manual;
}

test('P11 hosted obligation: recorded invoice and payable-account currencies ride hosted reads while strict manual reads stay 20-key', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:30.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      const malformed = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork, {
          before: observation(INVOICE, { outstanding_currency: 'eur' }),
          after: heldObservation(INVOICE, { outstanding_currency: 'eur' }),
        }),
      });
      assert.equal(malformed.statusCode, 422, malformed.body);

      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork, {
          before: observation(INVOICE, { currency: 'EUR', outstanding_currency: 'USD' }),
          after: heldObservation(INVOICE, { currency: 'EUR', outstanding_currency: 'USD' }),
          peer_before: peerBase(),
          peer_after: peerBase(),
        }),
      });
      assert.equal(held.statusCode, 200, held.body);

      const obligationFor = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
          headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      };

      const afterHold = await obligationFor();
      // The primary invoice records EUR for its total and USD for the payable
      // account; the outstanding balance carries only its payable-account code.
      assert.equal(afterHold.effect.invoice_before.currency, 'EUR');
      assert.equal(afterHold.effect.invoice_before.outstanding_currency, 'USD');
      assert.equal(afterHold.effect.invoice_before.grand_total, 240);
      assert.equal(afterHold.effect.invoice_before.outstanding_amount, 240);
      assert.equal(afterHold.effect.invoice_after.currency, 'EUR');
      assert.equal(afterHold.effect.invoice_after.outstanding_currency, 'USD');
      assert.equal(afterHold.effect.invoice_after.on_hold, true);
      assert.equal(afterHold.effect.invoice_after.grand_total, 240);
      // The peer invoice readback recorded neither currency even though the case
      // facts say USD; both stay unknown rather than borrowing another value.
      for (const peerReadback of [afterHold.peer.before, afterHold.peer.after]) {
        assert.equal(Object.hasOwn(peerReadback, 'currency'), false);
        assert.equal(Object.hasOwn(peerReadback, 'outstanding_currency'), false);
        assert.equal(Object.keys(peerReadback).length, 20);
        assert.equal(peerReadback.name, PEER);
        assert.equal(peerReadback.grand_total, 410);
      }
      assert.equal(afterHold.actions[0].targets[0].before.currency, 'EUR');
      assert.equal(afterHold.actions[0].targets[0].before.outstanding_currency, 'USD');
      assert.equal(afterHold.actions[0].targets[0].after.currency, 'EUR');
      assert.equal(afterHold.actions[0].targets[0].after.outstanding_currency, 'USD');
      assert.equal(afterHold.effect.protection.targets[0].readback.currency, 'EUR');
      assert.equal(afterHold.effect.protection.targets[0].readback.outstanding_currency, 'USD');
      assert.equal(Object.hasOwn(afterHold.effect.protection.peer_readback, 'currency'), false);
      assert.equal(
        Object.hasOwn(afterHold.effect.protection.peer_readback, 'outstanding_currency'), false);
      assert.equal(afterHold.recheck.recorded.conflict, null);
      assert.equal(afterHold.recheck.independent, null);

      // Strict manual v1 action reads project the recorded currencies out at the boundary.
      const listed = await hosted.inject({
        method: 'GET', url: '/api/v1/actions', headers: { cookie: requester },
      });
      assert.equal(listed.statusCode, 200, listed.body);
      const listedAction = listed.json<{ actions: Array<Record<string, any>> }>()
        .actions.find((item) => item.action_id === actionId)!;
      assert.ok(Value.Check(ActionView, listedAction));
      const listedTarget = listedAction.targets[0]!;
      assert.ok(listedTarget.before && listedTarget.after);
      assert.equal(Object.hasOwn(listedTarget.before, 'currency'), false);
      assert.equal(Object.hasOwn(listedTarget.before, 'outstanding_currency'), false);
      assert.equal(Object.hasOwn(listedTarget.after, 'currency'), false);
      assert.equal(Object.hasOwn(listedTarget.after, 'outstanding_currency'), false);
      assert.equal(Object.keys(listedTarget.after).length, 20);
      assert.equal(listedTarget.after.grand_total, 240);
      const manual = await manualReaderFor(hosted, requester);
      const manualActions = await manual.actions(caseId);
      if (!manualActions.ok) assert.fail(`manual actions reader rejected currency history: ${manualActions.kind}`);
      assert.equal(manualActions.value.actions.length, 1);
      assert.equal(Object.hasOwn(manualActions.value.actions[0]!.targets[0].before, 'currency'), false);
      assert.equal(
        Object.hasOwn(manualActions.value.actions[0]!.targets[0].before, 'outstanding_currency'), false);
      const turns = await manual.caseTurns(caseId);
      if (!turns.ok) assert.fail(`manual case turns reader rejected the case: ${turns.kind}`);

      // Independent recheck readback carries recorded currency on the invoice
      // and keeps the unrecorded peer unknown.
      const claim = async () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = async (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = async (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders, payload: receipt,
      });
      const recheckWork = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(recheckWork.kind, 'invoice.recheck');
      assert.equal((await begin(recheckWork)).json<{ authorized: boolean }>().authorized, true);
      const confirmed = await submit(recheckWork, recheckReceiptFor(recheckWork, {
        invoice: heldObservation(INVOICE, { currency: 'EUR', outstanding_currency: 'USD' }),
        peer: peerBase(),
      }));
      assert.equal(confirmed.statusCode, 200, confirmed.body);

      const afterRecheck = await obligationFor();
      assert.equal(afterRecheck.recheck.independent.invoice.currency, 'EUR');
      assert.equal(afterRecheck.recheck.independent.invoice.outstanding_currency, 'USD');
      assert.equal(afterRecheck.recheck.independent.invoice.outstanding_amount, 240);
      assert.equal(Object.hasOwn(afterRecheck.recheck.independent.peer, 'currency'), false);
      assert.equal(Object.hasOwn(afterRecheck.recheck.independent.peer, 'outstanding_currency'), false);
      assert.equal(afterRecheck.recheck.recorded.last_result, 'held');

      const replyWork = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(replyWork.kind, 'ticket.reply');
      assert.equal((await begin(replyWork)).json<{ authorized: boolean }>().authorized, true);
      const replyDone = await submit(replyWork, replyReceiptFor(replyWork));
      assert.equal(replyDone.statusCode, 200, replyDone.body);

      // A later lapse records a conflict whose readbacks keep the recorded currency.
      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const due = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(due.kind, 'invoice.recheck');
      assert.equal((await begin(due)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T11:00:10.000Z');
      const lapsed = await submit(due, recheckReceiptFor(due, {
        invoice: releasedObservation(INVOICE, { currency: 'EUR', outstanding_currency: 'USD' }),
        peer: peerBase(),
        finished_at: '2026-12-22T11:00:10.000Z',
      }));
      assert.equal(lapsed.statusCode, 200, lapsed.body);

      const afterLapse = await obligationFor();
      const conflict = afterLapse.recheck.recorded.conflict;
      assert.equal(conflict.kind, 'released_by_finance');
      assert.equal(conflict.previous_readback.currency, 'EUR');
      assert.equal(conflict.previous_readback.outstanding_currency, 'USD');
      assert.equal(conflict.current_readback.currency, 'EUR');
      assert.equal(conflict.current_readback.outstanding_currency, 'USD');
      assert.equal(conflict.previous_readback.grand_total, 240);
      assert.equal(conflict.current_readback.outstanding_amount, 240);
      assert.equal(afterLapse.recheck.independent.invoice.currency, 'EUR');
      assert.equal(afterLapse.recheck.independent.invoice.outstanding_currency, 'USD');

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: requester } });
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftObligation = shift.json<{ obligations: Array<Record<string, any>> }>()
        .obligations.find((item) => item.case_id === caseId)!;
      assert.equal(shiftObligation.effect.invoice_after.currency, 'EUR');
      assert.equal(shiftObligation.effect.invoice_after.outstanding_currency, 'USD');
      assert.equal(Object.hasOwn(shiftObligation.peer.after, 'currency'), false);
      assert.equal(Object.hasOwn(shiftObligation.peer.after, 'outstanding_currency'), false);

      const lapsedAction = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(lapsedAction.statusCode, 200, lapsedAction.body);
      const lapsedView = lapsedAction.json<Record<string, any>>();
      assert.ok(Value.Check(ActionView, lapsedView));
      assert.equal(lapsedView.recheck.last_result, 'conflict');
      const lapsedConflict = lapsedView.recheck.conflict;
      assert.ok(lapsedConflict);
      assert.equal(Object.hasOwn(lapsedConflict.current_readback, 'currency'), false);
      assert.equal(Object.hasOwn(lapsedConflict.current_readback, 'outstanding_currency'), false);
      assert.equal(Object.keys(lapsedConflict.current_readback).length, 20);
      const manualAfterLapse = await manual.actions(caseId);
      if (!manualAfterLapse.ok) assert.fail(`manual actions reader rejected conflict history: ${manualAfterLapse.kind}`);
      assert.equal(
        Object.hasOwn(manualAfterLapse.value.actions[0]!.recheck.conflict.current_readback, 'currency'), false);
      assert.equal(
        Object.hasOwn(
          manualAfterLapse.value.actions[0]!.recheck.conflict.current_readback, 'outstanding_currency'),
        false);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted obligation: missing payable-account currency stays unknown even with invoice currency and old receipts never borrow peer, case or payment currency', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const clock = Date.parse('2026-12-22T10:06:30.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, caseId, actionId, holdWork } = await setupApprovedHold(hosted, provider);
      await pool.query(`
        INSERT INTO p09_payments(lab_id, business_payment_ref, org_id, kill_bill_invoice_id, case_id,
          amount_minor, currency, kill_bill_payment_status, formance_settlement_status, erpnext_mirror_status,
          workflow_status, needs_reconciliation, reconciliation_reason, settle_at, created_at, updated_at)
        VALUES ($1, 'pay-currency-proof', 'org-a', $2, $3::uuid, 24000, 'USD',
          'NOT_STARTED', 'NONE', 'NOT_MIRRORED', 'created', false, NULL,
          '2026-12-23T10:00:00.000Z', '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z')`,
      [HOSTED_LAB, randomUUID(), caseId]);
      const peerWithCurrency = () => observation(PEER, {
        bill_no: 'SUP-OBL-0002', grand_total: 410, outstanding_amount: 410,
        currency: 'EUR', outstanding_currency: 'GBP',
      });
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork, {
          before: observation(INVOICE, { currency: 'EUR' }),
          after: heldObservation(INVOICE, { currency: 'EUR' }),
          peer_before: peerWithCurrency(),
          peer_after: peerWithCurrency(),
        }),
      });
      assert.equal(held.statusCode, 200, held.body);

      const obligationFor = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
          headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      };
      const afterHold = await obligationFor();
      // The invoice currency is recorded for the total, but the missing
      // payable-account currency leaves the outstanding balance currency unknown.
      assert.equal(afterHold.effect.invoice_before.currency, 'EUR');
      assert.equal(Object.hasOwn(afterHold.effect.invoice_before, 'outstanding_currency'), false);
      assert.equal(Object.keys(afterHold.effect.invoice_before).length, 21);
      assert.equal(afterHold.effect.invoice_before.grand_total, 240);
      assert.equal(afterHold.effect.invoice_after.currency, 'EUR');
      assert.equal(Object.hasOwn(afterHold.effect.invoice_after, 'outstanding_currency'), false);
      assert.equal(Object.keys(afterHold.effect.invoice_after).length, 21);
      assert.equal(afterHold.effect.invoice_after.on_hold, true);
      assert.equal(afterHold.actions[0].targets[0].before.currency, 'EUR');
      assert.equal(Object.hasOwn(afterHold.actions[0].targets[0].before, 'outstanding_currency'), false);
      assert.equal(Object.hasOwn(afterHold.actions[0].targets[0].after, 'outstanding_currency'), false);
      assert.equal(afterHold.effect.protection.targets[0].readback.currency, 'EUR');
      assert.equal(
        Object.hasOwn(afterHold.effect.protection.targets[0].readback, 'outstanding_currency'), false);
      assert.equal(Object.keys(afterHold.effect.protection.targets[0].readback).length, 21);
      // The peer's own recorded invoice and payable-account currencies stay on
      // the peer readback only.
      assert.equal(afterHold.effect.protection.peer_readback.currency, 'EUR');
      assert.equal(afterHold.effect.protection.peer_readback.outstanding_currency, 'GBP');
      assert.equal(afterHold.peer.before.currency, 'EUR');
      assert.equal(afterHold.peer.before.outstanding_currency, 'GBP');
      assert.equal(afterHold.peer.after.currency, 'EUR');
      assert.equal(afterHold.peer.after.outstanding_currency, 'GBP');
      // The case facts and the linked payment row say USD; neither fills the invoice.
      assert.equal(afterHold.observation.record.facts.currency, 'USD');
      assert.equal(afterHold.payment.state, 'linked');
      assert.equal(afterHold.payment.links[0].currency, 'USD');

      const actionRead = await hosted.inject({
        method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
      });
      assert.equal(actionRead.statusCode, 200, actionRead.body);
      const actionView = actionRead.json<Record<string, any>>();
      assert.ok(Value.Check(ActionView, actionView));
      const legacyTarget = actionView.targets[0]!;
      assert.ok(legacyTarget.before && legacyTarget.after);
      assert.equal(Object.keys(legacyTarget.before).length, 20);
      assert.equal(Object.keys(legacyTarget.after).length, 20);
      assert.equal(Object.hasOwn(legacyTarget.before, 'currency'), false);
      assert.equal(Object.hasOwn(legacyTarget.before, 'outstanding_currency'), false);
      assert.equal(Object.hasOwn(legacyTarget.after, 'currency'), false);
      assert.equal(Object.hasOwn(legacyTarget.after, 'outstanding_currency'), false);
      const manual = await manualReaderFor(hosted, requester);
      const manualActions = await manual.actions(caseId);
      if (!manualActions.ok) assert.fail(`manual actions reader rejected legacy history: ${manualActions.kind}`);
      assert.equal(manualActions.value.actions.length, 1);

      const claim = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const recheckWork = claim.json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(recheckWork.kind, 'invoice.recheck');
      const begun = await hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${recheckWork.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: recheckWork.attempt_id },
      });
      assert.equal(begun.json<{ authorized: boolean }>().authorized, true);
      const confirmed = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${recheckWork.work_id}/receipt`, headers: connectorHeaders,
        payload: recheckReceiptFor(recheckWork, { peer: peerWithCurrency() }),
      });
      assert.equal(confirmed.statusCode, 200, confirmed.body);

      const afterRecheck = await obligationFor();
      assert.equal(Object.hasOwn(afterRecheck.recheck.independent.invoice, 'currency'), false);
      assert.equal(Object.hasOwn(afterRecheck.recheck.independent.invoice, 'outstanding_currency'), false);
      assert.equal(Object.keys(afterRecheck.recheck.independent.invoice).length, 20);
      assert.equal(afterRecheck.recheck.independent.invoice.outstanding_amount, 240);
      assert.equal(afterRecheck.recheck.independent.peer.currency, 'EUR');
      assert.equal(afterRecheck.recheck.independent.peer.outstanding_currency, 'GBP');
      assert.equal(afterRecheck.recheck.recorded.last_result, 'held');
      assert.equal(afterRecheck.recheck.recorded.conflict, null);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted edited-hold targeted recheck: fresh kept receipts clear only the exact invoice while blocked receipts stay blocking and replacement keeps normal checks', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-22T10:06:30.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: config,
      nowMs: () => clock,
    });
    try {
      const { connectorHeaders, requester, approver, caseId, actionId, holdWork } =
        await setupApprovedHold(hosted, provider);
      const held = await hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${holdWork.work_id}/receipt`, headers: connectorHeaders,
        payload: holdReceiptFor(holdWork),
      });
      assert.equal(held.statusCode, 200, held.body);

      const claim = async () => hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim', headers: connectorHeaders, payload: { v: '1.0' },
      });
      const begin = async (work: { work_id: string; attempt_id: string }) => hosted.inject({
        method: 'POST', url: `/api/v1/lab/work/${work.work_id}/begin`, headers: connectorHeaders,
        payload: { v: '1.0', attempt_id: work.attempt_id },
      });
      const submit = async (work: { work_id: string }, receipt: Record<string, unknown>) => hosted.inject({
        method: 'PUT', url: `/api/v1/lab/work/${work.work_id}/receipt`, headers: connectorHeaders,
        payload: receipt,
      });
      const action = async () => {
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/actions/${encodeURIComponent(actionId)}`, headers: { cookie: requester },
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{
          status: string; reason: string; revision: number;
          recheck: {
            next_at: string; last_result: string; last_checked_at: string | null;
            last_confirmed_at: string | null;
            conflict: {
              kind: string; appeared_at: string; observed_at: string;
              current_readback: { name: string; bill_no: string };
            } | null;
            edited_recheck?: {
              checked_at: string; outcome: string; lab_id: string; org_id: string;
              invoice_name: string; observed_at: string | null;
              readback: { name: string; on_hold: boolean; site_id: string } | null;
              detail: string;
            };
          };
        }>();
      };
      const workCount = async (where = 'true', params: unknown[] = []) =>
        (await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM hosted_connector_work WHERE lab_id=$1 AND ${where}`,
          [HOSTED_LAB, ...params])).rows[0]?.n ?? -1;

      const EDIT_REVISION = '2026-12-22T10:05:30.000000Z';
      const FRESH_REVISION = '2026-12-22T13:31:00.000000Z';
      const editedObservation = (overrides: Record<string, unknown> = {}) => observation(INVOICE, {
        modified_local: '2026-12-22 10:05:30.000000', modified_at: EDIT_REVISION,
        modified_by: FINANCE_ID, workflow_state: 'Approved Hold', on_hold: true,
        bill_no: 'SUP-OBL-EDITED', observed_at: EDIT_REVISION,
        ...overrides,
      });

      // The immediate billing-reader recheck sees the invoice edited while still held.
      const initialWork = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string; invoice_name: string; peer_name: string };
      }>().work;
      assert.equal(initialWork.kind, 'invoice.recheck');
      assert.equal(initialWork.invoice_name, INVOICE);
      assert.equal(initialWork.peer_name, PEER);
      assert.equal((await begin(initialWork)).json<{ authorized: boolean }>().authorized, true);
      const editedReceipt = recheckReceiptFor(initialWork, {
        invoice: editedObservation(), finished_at: '2026-12-22T10:06:25.000Z',
      });
      const submitted = await submit(initialWork, editedReceipt);
      assert.equal(submitted.statusCode, 200, submitted.body);
      const initialView = await action();
      assert.equal(initialView.status, 'needs_investigation');
      assert.equal(initialView.reason, 'edited');
      assert.equal(initialView.recheck.last_result, 'conflict');
      assert.equal(initialView.recheck.conflict?.kind, 'edited');
      assert.equal(initialView.recheck.conflict?.appeared_at, EDIT_REVISION);
      assert.equal(initialView.recheck.conflict?.observed_at, '2026-12-22T10:06:30.000Z');
      assert.equal(initialView.recheck.next_at, '2026-12-22T11:00:00.000Z');
      assert.equal(initialView.recheck.last_checked_at, '2026-12-22T10:06:30.000Z');
      assert.equal(initialView.recheck.last_confirmed_at, '2026-12-22T10:06:30.000Z');
      assert.equal(initialView.recheck.edited_recheck, undefined);
      const originalConflict = structuredClone(initialView.recheck.conflict);
      assert.equal(await workCount(), 2);
      assert.equal(await workCount("kind='ticket.reply'"), 0);

      // An ordinary two-invoice recheck is not authorized for the edited conflict.
      await pool.query(`
        INSERT INTO hosted_connector_work(
          work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload, created_at)
        VALUES ($1,$2,'invoice.recheck',$3,null,$4,'queued',$5::jsonb,'2026-12-22T10:05:00Z')`, [
        'work-forced-ordinary-edited', HOSTED_LAB, actionId, 'att-forced-ordinary-edited',
        JSON.stringify({
          v: '1.0', work_id: 'work-forced-ordinary-edited', attempt_id: 'att-forced-ordinary-edited',
          kind: 'invoice.recheck', action_id: actionId, org_id: 'org-a',
          invoice_name: INVOICE, peer_ref: `org-a:ap:${PEER}`, peer_name: PEER,
          expected_state: 'held',
        }),
      ]);
      const forcedOrdinary = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string };
      }>().work;
      assert.equal(forcedOrdinary.work_id, 'work-forced-ordinary-edited');
      const forcedOrdinaryBegin = await begin(forcedOrdinary);
      assert.equal(forcedOrdinaryBegin.statusCode, 200, forcedOrdinaryBegin.body);
      assert.equal(forcedOrdinaryBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(forcedOrdinaryBegin.json<{ reason: string }>().reason, 'authority_changed');
      const { rows: [forcedOrdinaryRow] } = await pool.query<{ status: string; begun_at: Date | null }>(
        `SELECT status, begun_at FROM hosted_connector_work
         WHERE lab_id=$1 AND work_id='work-forced-ordinary-edited'`, [HOSTED_LAB]);
      assert.equal(forcedOrdinaryRow?.status, 'refused');
      assert.equal(forcedOrdinaryRow?.begun_at, null);

      // Due targeted pass: only the exact conflict invoice is queued for the connector.
      clock = Date.parse('2026-12-22T11:00:05.000Z');
      const due1 = (await claim()).json<{
        work: {
          work_id: string; attempt_id: string; kind: string; invoice_name: string;
          peer_name?: string; peer_ref?: string;
        };
      }>().work;
      assert.equal(due1.kind, 'invoice.edited_recheck');
      assert.match(due1.work_id, /^work-edited-recheck-[0-9a-f]{24}$/);
      assert.equal(due1.invoice_name, INVOICE);
      assert.equal(due1.peer_name, undefined);
      assert.equal('peer_ref' in due1, false);
      assert.equal((await begin(due1)).json<{ authorized: boolean }>().authorized, true);
      // An ordinary recheck receipt cannot complete targeted edited-recheck work.
      const wrongKind = await submit(due1, recheckReceiptFor(due1, {
        invoice: editedObservation(), finished_at: '2026-12-22T11:00:10.000Z',
      }));
      assert.equal(wrongKind.statusCode, 422, wrongKind.body);
      assert.deepEqual(wrongKind.json(), { error: 'invalid_work_receipt' });

      clock = Date.parse('2026-12-22T11:00:10.000Z');
      const stillReceipt = editedRecheckReceiptFor(due1, {
        invoice: editedObservation({
          modified_local: '2026-12-22 11:00:05.000000', modified_at: '2026-12-22T11:00:05.000000Z',
          observed_at: '2026-12-22T11:00:05.000000Z',
        }),
        finished_at: '2026-12-22T11:00:10.000Z',
      });
      assert.equal((await submit(due1, stillReceipt)).statusCode, 200);
      const afterStill = await action();
      assert.equal(afterStill.recheck.edited_recheck?.outcome, 'still_held');
      assert.equal(afterStill.recheck.edited_recheck?.checked_at, '2026-12-22T11:00:10.000Z');
      assert.deepEqual(afterStill.recheck.conflict, originalConflict);
      assert.equal(afterStill.recheck.next_at, '2026-12-22T11:30:10.000Z');
      assert.equal(afterStill.recheck.last_result, 'conflict');
      assert.equal(afterStill.recheck.last_checked_at, '2026-12-22T10:06:30.000Z');

      // A replacement request stays blocked while the unresolved conflict has a blocked result.
      const { rows: [caseRow] } = await pool.query<{ revision: number }>(
        'SELECT revision FROM cases WHERE lab_id=$1 AND case_id=$2::uuid', [HOSTED_LAB, caseId]);
      const caseRevision = caseRow!.revision;
      const holdRequestPayload = (requestId: string, expectedRevision: string) => ({
        v: '1.0', request_id: requestId, expected_case_revision: caseRevision,
        capability: 'bill.hold', target_ref: `org-a:ap:${INVOICE}`, peer_ref: `org-a:ap:${PEER}`,
        expected_target_revision: expectedRevision,
        purpose: 'Customer dispute and approval evidence differ from the current invoice record.',
        expected_effect: `Exclude only ${INVOICE} from the next eligible payment run.`,
        impact: 'One supplier payment may be delayed while Finance reviews; legitimate peer stays payable.',
        undo: 'Finance review and release under its own authorized identity.',
        no_reply: 'Customer receives a factual status reply after the hold is confirmed.',
        recheck_at: '2026-12-22T15:00:00.000Z',
      });
      const blockedReplacement = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${encodeURIComponent(caseId)}/requests`,
        headers: { cookie: requester },
        payload: holdRequestPayload('obligation-edit-repl-blocked', FRESH_REVISION),
      });
      assert.equal(blockedReplacement.statusCode, 409, blockedReplacement.body);
      assert.deepEqual(blockedReplacement.json(), { error: 'hold_already_exists' });

      // Stale, paid, mismatched and missing receipts all keep blocking without new notifications.
      const submitNext = async (
        advanceTo: string, at: string, receiptFor: (work: { work_id: string; attempt_id: string }) => Record<string, unknown>,
      ) => {
        clock = Date.parse(advanceTo);
        const work = (await claim()).json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
        assert.equal(work.kind, 'invoice.edited_recheck');
        assert.equal((await begin(work)).json<{ authorized: boolean }>().authorized, true);
        clock = Date.parse(at);
        const response = await submit(work, receiptFor(work));
        assert.equal(response.statusCode, 200, response.body);
        return work;
      };
      await submitNext('2026-12-22T11:30:15.000Z', '2026-12-22T11:30:20.000Z', (work) => editedRecheckReceiptFor(work, {
        invoice: releasedObservation(INVOICE, { observed_at: '2026-12-22T10:06:00.000000Z' }),
        finished_at: '2026-12-22T11:30:20.000Z',
      }));
      assert.equal((await action()).recheck.edited_recheck?.outcome, 'stale');

      await submitNext('2026-12-22T12:00:25.000Z', '2026-12-22T12:00:30.000Z', (work) => editedRecheckReceiptFor(work, {
        invoice: releasedObservation(INVOICE, {
          is_paid: true, status: 'Paid', outstanding_amount: 0,
          modified_local: '2026-12-22 12:00:30.000000', modified_at: '2026-12-22T12:00:30.000000Z',
          observed_at: '2026-12-22T12:00:30.000000Z',
        }),
        finished_at: '2026-12-22T12:00:30.000Z',
      }));
      assert.equal((await action()).recheck.edited_recheck?.outcome, 'paid');

      await submitNext('2026-12-22T12:30:35.000Z', '2026-12-22T12:30:40.000Z', (work) => editedRecheckReceiptFor(work, {
        invoice: releasedObservation(INVOICE, {
          site_id: 'org-b',
          modified_local: '2026-12-22 12:30:40.000000', modified_at: '2026-12-22T12:30:40.000000Z',
          observed_at: '2026-12-22T12:30:40.000000Z',
        }),
        finished_at: '2026-12-22T12:30:40.000Z',
      }));
      assert.equal((await action()).recheck.edited_recheck?.outcome, 'mismatched');

      await submitNext('2026-12-22T13:00:45.000Z', '2026-12-22T13:00:50.000Z', (work) => editedRecheckReceiptFor(work, {
        outcome: 'unavailable', detail: 'erp_unavailable',
        reader_user_id: null, invoice: null,
        finished_at: '2026-12-22T13:00:50.000Z',
      }));
      const afterMissing = await action();
      assert.equal(afterMissing.recheck.edited_recheck?.outcome, 'missing');
      assert.equal(afterMissing.recheck.edited_recheck?.observed_at, null);
      assert.equal(afterMissing.recheck.edited_recheck?.readback, null);
      assert.equal(afterMissing.status, 'needs_investigation');
      assert.equal(afterMissing.reason, 'edited');
      const blockedMissing = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${encodeURIComponent(caseId)}/requests`,
        headers: { cookie: requester },
        payload: holdRequestPayload('obligation-edit-repl-blocked-missing', FRESH_REVISION),
      });
      assert.equal(blockedMissing.statusCode, 409, blockedMissing.body);
      assert.deepEqual(blockedMissing.json(), { error: 'hold_already_exists' });

      // A fresh released readback for the exact conflict invoice clears only this invoice.
      clock = Date.parse('2026-12-22T13:30:55.000Z');
      const dueClear = (await claim()).json<{
        work: { work_id: string; attempt_id: string; kind: string; peer_name?: string };
      }>().work;
      assert.equal(dueClear.kind, 'invoice.edited_recheck');
      assert.match(dueClear.work_id, /^work-edited-recheck-[0-9a-f]{24}$/);
      assert.equal(dueClear.peer_name, undefined);
      assert.equal((await begin(dueClear)).json<{ authorized: boolean }>().authorized, true);
      clock = Date.parse('2026-12-22T13:31:00.000Z');
      const clearReceipt = editedRecheckReceiptFor(dueClear, {
        invoice: releasedObservation(INVOICE, {
          modified_local: '2026-12-22 13:31:00.000000', modified_at: FRESH_REVISION,
          observed_at: FRESH_REVISION,
        }),
        finished_at: '2026-12-22T13:31:00.000Z',
      });
      const clearedResponse = await submit(dueClear, clearReceipt);
      assert.equal(clearedResponse.statusCode, 200, clearedResponse.body);
      assert.equal(clearedResponse.json<{ duplicate: boolean }>().duplicate, false);
      const clearedView = await action();
      assert.equal(clearedView.status, 'needs_investigation');
      assert.equal(clearedView.reason, 'edited');
      assert.equal(clearedView.recheck.last_result, 'conflict');
      assert.deepEqual(clearedView.recheck.conflict, originalConflict);
      assert.equal(clearedView.recheck.last_checked_at, '2026-12-22T10:06:30.000Z');
      assert.equal(clearedView.recheck.last_confirmed_at, '2026-12-22T10:06:30.000Z');
      assert.equal(clearedView.recheck.next_at, '2026-12-22T14:01:00.000Z');
      const clearedEdited = clearedView.recheck.edited_recheck;
      assert.ok(clearedEdited);
      assert.equal(clearedEdited.outcome, 'not_held');
      assert.equal(clearedEdited.checked_at, '2026-12-22T13:31:00.000Z');
      assert.equal(clearedEdited.lab_id, HOSTED_LAB);
      assert.equal(clearedEdited.org_id, 'org-a');
      assert.equal(clearedEdited.invoice_name, INVOICE);
      assert.equal(clearedEdited.observed_at, FRESH_REVISION);
      assert.equal(clearedEdited.readback?.name, INVOICE);
      assert.equal(clearedEdited.readback?.on_hold, false);
      assert.match(clearedEdited.detail, /normal approval evidence and authority checks/i);

      // The cleared edited conflict no longer queues targeted work and never confirms a hold.
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      const runs = await pool.query<{ trigger: string; notification_id: string | null }>(
        'SELECT trigger, notification_id::text AS notification_id FROM p08_recheck_runs WHERE lab_id=$1 AND action_id=$2 ORDER BY recorded_at, run_id',
        [HOSTED_LAB, actionId]);
      assert.equal(runs.rowCount, 6);
      assert.deepEqual(runs.rows.map((row) => row.trigger), Array(6).fill('due'));
      assert.deepEqual(runs.rows.map((row) => row.notification_id), Array(6).fill(null));
      const notifications = await pool.query<{ kind: string }>(
        'SELECT kind FROM p08_owner_notifications WHERE lab_id=$1 AND action_id=$2', [HOSTED_LAB, actionId]);
      assert.equal(notifications.rowCount, 1);
      assert.equal(notifications.rows[0]?.kind, 'protection_lapsed');
      assert.equal(await workCount("kind='ticket.reply'"), 0);
      assert.equal(await workCount(), 9);

      // Exact duplicate of the completed receipt is idempotent and adds no side effect.
      const duplicate = await submit(dueClear, clearReceipt);
      assert.equal(duplicate.statusCode, 200, duplicate.body);
      assert.equal(duplicate.json<{ duplicate: boolean }>().duplicate, true);
      assert.equal((await action()).revision, clearedView.revision);
      assert.equal(await workCount(), 9);

      const obligations = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: requester },
      });
      assert.equal(obligations.statusCode, 200, obligations.body);
      const obligation = obligations.json<{ obligations: Array<Record<string, any>> }>().obligations[0]!;
      assert.equal(obligation.effect.status, 'needs_investigation');
      assert.equal(obligation.effect.reason, 'edited');
      assert.equal(obligation.recheck.recorded.last_result, 'conflict');
      assert.equal(obligation.recheck.recorded.conflict.kind, 'edited');
      assert.equal(obligation.recheck.recorded.edited_recheck.outcome, 'not_held');
      assert.equal(obligation.recheck.recorded.edited_recheck.invoice_name, INVOICE);
      assert.equal(obligation.recheck.independent.confirmed, false);
      assert.equal(obligation.recheck.runs.length, 6);
      assert.equal(obligation.owner_notifications.length, 1);
      assert.equal(obligation.response.verified, false);

      // Even a forced targeted recheck work item for the cleared action is refused at begin.
      await pool.query(`
        INSERT INTO hosted_connector_work(
          work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload)
        VALUES ($1,$2,'invoice.edited_recheck',$3,null,$4,'queued',$5::jsonb)`, [
        'work-forced-cleared-recheck', HOSTED_LAB, actionId, 'att-forced-cleared-recheck',
        JSON.stringify({
          v: '1.0', work_id: 'work-forced-cleared-recheck', attempt_id: 'att-forced-cleared-recheck',
          kind: 'invoice.edited_recheck', action_id: actionId, org_id: 'org-a',
          invoice_name: INVOICE,
        }),
      ]);
      const forcedClaim = await claim();
      const forcedWork = forcedClaim.json<{ work: { work_id: string; attempt_id: string; kind: string } }>().work;
      assert.equal(forcedWork.work_id, 'work-forced-cleared-recheck');
      const forcedBegin = await begin(forcedWork);
      assert.equal(forcedBegin.statusCode, 200, forcedBegin.body);
      assert.equal(forcedBegin.json<{ authorized: boolean }>().authorized, false);
      assert.equal(forcedBegin.json<{ reason: string }>().reason, 'authority_changed');
      const { rows: [forcedClearedRow] } = await pool.query<{ status: string; begun_at: Date | null }>(
        `SELECT status, begun_at FROM hosted_connector_work
         WHERE lab_id=$1 AND work_id='work-forced-cleared-recheck'`, [HOSTED_LAB]);
      assert.equal(forcedClearedRow?.status, 'refused');
      assert.equal(forcedClearedRow?.begun_at, null);
      assert.deepEqual((await claim()).json(), { v: '1.0', work: null });
      const worksBeforeStale = await workCount();

      // Normal authority still applies: replacement waits for a different operator's approval.
      const staleApprovalRequest = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${encodeURIComponent(caseId)}/requests`,
        headers: { cookie: requester },
        payload: holdRequestPayload('obligation-edit-repl-stale', FRESH_REVISION),
      });
      assert.equal(staleApprovalRequest.statusCode, 200, staleApprovalRequest.body);
      const staleRequestView = staleApprovalRequest.json<{ action_id: string; revision: number; status: string }>();
      assert.equal(staleRequestView.status, 'awaiting_decision');
      const staleApprove = await hosted.inject({
        method: 'POST', url: `/api/v1/actions/${encodeURIComponent(staleRequestView.action_id)}/decisions`,
        headers: { cookie: approver },
        payload: {
          v: '1.0', request_id: 'obligation-edit-repl-stale-approve',
          expected_revision: staleRequestView.revision, decision: 'approve',
          reason: 'Approved second review; native execution belongs to the lab connector.',
        },
      });
      assert.equal(staleApprove.statusCode, 200, staleApprove.body);
      const staleApprovedView = staleApprove.json<{ status: string; reason: string }>();
      assert.equal(staleApprovedView.status, 'refused');
      assert.equal(staleApprovedView.reason, 'approval_revision_mismatch');
      assert.equal(await workCount(), worksBeforeStale);

      // Fresh approval evidence tied to the current released revision lets the replacement dispatch once.
      const freshEvidence = {
        org_id: 'org-a', invoice_name: INVOICE, invoice_class: 'supplier_invoice',
        invoice_revision: FRESH_REVISION, approval_ref: 'approval-obl-0002',
        approved_payee: 'Changed Payee LLC', approved_bill_no: 'SUP-OBL-EDITED',
        source_health: 'healthy', protected_label: false, owner_ambiguous: false,
        recorded_at: FRESH_REVISION,
      };
      const recordedApproval = await hosted.inject({
        method: 'POST', url: '/api/v1/approvals', headers: { cookie: requester },
        payload: {
          v: '1.0', approval: freshEvidence,
          decision: {
            kind: 'attest_source_readback',
            reason: 'Operator read the independent approval source and confirmed the changed payee at the released revision.',
            source_ref: `approval-source:approval-obl-0002@${FRESH_REVISION}`,
          },
        },
      });
      assert.equal(recordedApproval.statusCode, 201, recordedApproval.body);
      const freshRequest = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${encodeURIComponent(caseId)}/requests`,
        headers: { cookie: requester },
        payload: holdRequestPayload('obligation-edit-repl-fresh', FRESH_REVISION),
      });
      assert.equal(freshRequest.statusCode, 200, freshRequest.body);
      const freshRequestView = freshRequest.json<{ action_id: string; revision: number; status: string }>();
      assert.equal(freshRequestView.status, 'awaiting_decision');
      const freshApprove = await hosted.inject({
        method: 'POST', url: `/api/v1/actions/${encodeURIComponent(freshRequestView.action_id)}/decisions`,
        headers: { cookie: approver },
        payload: {
          v: '1.0', request_id: 'obligation-edit-repl-fresh-approve',
          expected_revision: freshRequestView.revision, decision: 'approve',
          reason: 'Approved second review; native execution belongs to the lab connector.',
        },
      });
      assert.equal(freshApprove.statusCode, 200, freshApprove.body);
      const freshApprovedView = freshApprove.json<{
        status: string; reason: string; targets: Array<{ outcome: string }>;
      }>();
      assert.equal(freshApprovedView.status, 'dispatching');
      assert.equal(freshApprovedView.reason, 'effect_queued');
      assert.equal(freshApprovedView.targets[0]?.outcome, 'not_attempted');
      const replacementWork = (await claim()).json<{
        work: {
          work_id: string; attempt_id: string; kind: string; invoice_name: string;
          expected_revision: string; approval_ref: string; peer_name: string;
        };
      }>().work;
      assert.equal(replacementWork.kind, 'invoice.hold');
      assert.equal(replacementWork.invoice_name, INVOICE);
      assert.equal(replacementWork.expected_revision, FRESH_REVISION);
      assert.equal(replacementWork.approval_ref, 'approval-obl-0002');
      assert.equal(replacementWork.peer_name, PEER);
      assert.equal((await begin(replacementWork)).json<{ authorized: boolean }>().authorized, true);
    } finally {
      await hosted.close();
    }
  });
});
