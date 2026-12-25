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

async function setupApprovedHold(hosted: Hosted, provider: FixtureAuthKitProvider) {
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

  return { connectorHeaders, requester, approver, caseId, actionId: requestView.action_id, holdWork };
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
