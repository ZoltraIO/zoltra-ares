import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import type { SourceRecord } from '../../packages/contracts/v1.js';
import {
  CaseHandoffNextCheck, HandoffView, type HandoffInput, type HandoffNextCheck,
} from '../../packages/contracts/p10.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-case-handoff-links-test-session-secret-at-least-thirty-two-bytes';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;

function setCookies(response: Injected): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieFor(response: Injected, name: string): string | null {
  for (const header of setCookies(response)) {
    const first = header.split(';')[0] ?? '';
    const index = first.indexOf('=');
    if (index > 0 && first.slice(0, index).trim() === name) return `${name}=${first.slice(index + 1).trim()}`;
  }
  return null;
}

async function signIn(
  hosted: Hosted, provider: FixtureAuthKitProvider, user: VerifiedZoltraUser,
): Promise<string> {
  const started = await hosted.inject({ method: 'GET', url: '/auth/start?return_to=/shift' });
  assert.equal(started.statusCode, 302, started.body);
  const state = new URL(String(started.headers.location)).searchParams.get('state');
  assert.ok(state);
  const stateCookie = cookieFor(started, 'ares_auth_state');
  assert.ok(stateCookie);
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

function disputeRecord(nativeId: string, invoiceId: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: '2026-12-22T08:30:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: 26400, currency: 'USD' },
  };
}

type LabeledCaseHandoffNextCheck = CaseHandoffNextCheck & {
  created_by_label: string;
  receiver_label: string;
  next_check_owner_label: string;
};

type CaseHistoryBody = {
  v: string;
  case: { case_id: string; status: string };
  changes: Array<{ revision: number; principal_id: string; principal_label: string }>;
  labels: Record<string, string>;
  owner_display_name: string;
  handoff_next_checks: LabeledCaseHandoffNextCheck[];
};

function core(entry: LabeledCaseHandoffNextCheck): CaseHandoffNextCheck {
  return {
    handoff_id: entry.handoff_id,
    created_by: entry.created_by,
    receiver_principal_id: entry.receiver_principal_id,
    created_at: entry.created_at,
    acknowledged: entry.acknowledged,
    acknowledgement: entry.acknowledgement,
    next_check: entry.next_check,
  };
}

test('P16C hosted case history links only handoffs whose next check names that exact case', async () => {
  await disposableLab(async (store, pool: Pool) => {
    let clock = Date.parse('2026-12-25T15:00:00.000Z');
    const advance = (seconds: number) => {
      clock += seconds * 1000;
      return new Date(clock).toISOString();
    };
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
      nowMs: () => clock,
    });
    try {
      const senderUser: VerifiedZoltraUser = {
        subject: 'zoltra-link-sender', email: 'opal.link@zoltra.test', email_verified: true,
        givenName: 'Opal', familyName: 'Sender',
      };
      const receiverUser: VerifiedZoltraUser = {
        subject: 'zoltra-link-receiver', email: 'dara.link@zoltra.test', email_verified: true,
        givenName: 'Dara', familyName: 'Receiver',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-link-viewer', email: 'vic.link@zoltra.test', email_verified: true,
        givenName: 'Vic', familyName: 'Viewer',
      };
      const sender = await signIn(hosted, provider, senderUser);
      const receiver = await signIn(hosted, provider, receiverUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const senderMe = await meOf(sender);
      const receiverMe = await meOf(receiver);
      const viewerMe = await meOf(viewer);
      assert.equal(senderMe.role, 'operator');
      assert.equal(receiverMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      const openCase = async (suffix: string) => {
        const observation = await store.ingest(
          connector, disputeRecord(`link-${suffix}-1`, `INV-LINK-${suffix}`));
        const response = await post('/api/v1/cases', sender, {
          v: '1.0', request_id: `hosted-link-open-${suffix}`, evidence_ref: observation.ref,
        });
        assert.equal(response.statusCode, 201, response.body);
        return response.json<{ case_id: string }>().case_id;
      };
      const caseA = await openCase('A');
      const caseB = await openCase('B');
      const caseC = await openCase('C');
      const caseD = await openCase('D');

      const countHandoffs = async () => (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p10_handoffs WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;
      const createHandoff = async (input: HandoffInput) => {
        advance(2);
        const response = await post('/api/v1/handoffs', sender, input);
        assert.equal(response.statusCode, 200, response.body);
        const handoff = response.json<HandoffView>();
        assert.ok(Value.Check(HandoffView, handoff));
        return handoff;
      };

      // A legacy handoff and a handoff whose notes name case A are not links;
      // only the stored next_checks.case_id creates the case-history link.
      const beforeHandoffs = await countHandoffs();
      const legacy = await createHandoff({
        v: '1.0', request_id: 'hosted-link-legacy',
        receiver_principal_id: receiverMe.principal_id,
        notes: `Legacy note naming case ${caseA} and ${caseB} without a structured next check.`,
      });
      assert.equal(Object.hasOwn(legacy, 'next_checks'), false);
      assert.equal(legacy.open_cases.some((item) => item.case_id === caseA), true);

      const checkA1: HandoffNextCheck = {
        case_id: caseA,
        summary: 'Confirm Finance received the supplier callback and check the hold readback.',
        owner_principal_id: receiverMe.principal_id,
        due_at: '2026-12-26T09:00:00.000Z',
      };
      const checkB1: HandoffNextCheck = {
        case_id: caseB,
        summary: 'Check the billing dispute queue for a second changed-payee invoice.',
        owner_principal_id: senderMe.principal_id,
        due_at: '2026-12-26T10:00:00.000Z',
      };
      const h1 = await createHandoff({
        v: '1.0', request_id: 'hosted-link-h1',
        receiver_principal_id: receiverMe.principal_id,
        notes: `Shift handoff notes for case ${caseA} and case ${caseB}; these notes stay off the case read.`,
        next_checks: [checkA1, checkB1],
      });
      const checkA2: HandoffNextCheck = {
        case_id: caseA,
        summary: 'Call the supplier back and record whether the payee change was approved.',
        owner_principal_id: senderMe.principal_id,
        due_at: '2026-12-26T11:00:00.000Z',
      };
      const h2 = await createHandoff({
        v: '1.0', request_id: 'hosted-link-h2',
        receiver_principal_id: receiverMe.principal_id,
        notes: 'Follow up on the case A callback before the next shift.',
        next_checks: [checkA2],
      });
      const checkC1: HandoffNextCheck = {
        case_id: caseC,
        summary: 'Unrelated case C check that must not appear on another case.',
        owner_principal_id: receiverMe.principal_id,
        due_at: '2026-12-27T09:00:00.000Z',
      };
      const h3 = await createHandoff({
        v: '1.0', request_id: 'hosted-link-h3',
        receiver_principal_id: receiverMe.principal_id,
        notes: 'Case C only.',
        next_checks: [checkC1],
      });
      assert.equal(await countHandoffs(), beforeHandoffs + 4);

      const readCase = (caseId: string, cookie?: string) => get(`/api/v1/cases/${caseId}`, cookie);

      // Case A links both handoffs that name it and only its own recorded check
      // from the first handoff. The B check in the same handoff does not appear.
      const aResponse = await readCase(caseA, receiver);
      assert.equal(aResponse.statusCode, 200, aResponse.body);
      assert.equal(aResponse.headers['cache-control'], 'no-store');
      const aBody = aResponse.json<CaseHistoryBody>();
      assert.equal(aBody.case.case_id, caseA);
      const expectedA1: CaseHandoffNextCheck = {
        handoff_id: h1.handoff_id,
        created_by: senderMe.principal_id,
        receiver_principal_id: receiverMe.principal_id,
        created_at: h1.created_at,
        acknowledged: false,
        acknowledgement: null,
        next_check: checkA1,
      };
      const expectedA2: CaseHandoffNextCheck = {
        handoff_id: h2.handoff_id,
        created_by: senderMe.principal_id,
        receiver_principal_id: receiverMe.principal_id,
        created_at: h2.created_at,
        acknowledged: false,
        acknowledgement: null,
        next_check: checkA2,
      };
      assert.equal(aBody.handoff_next_checks.length, 2);
      const linkedEntryKeys = [
        'acknowledged', 'acknowledgement', 'created_at', 'created_by', 'created_by_label',
        'handoff_id', 'next_check', 'next_check_owner_label', 'receiver_label',
        'receiver_principal_id',
      ];
      for (const entry of aBody.handoff_next_checks) {
        assert.deepEqual(Object.keys(entry).sort(), linkedEntryKeys);
        assert.deepEqual(Object.keys(entry.next_check).sort(), [
          'case_id', 'due_at', 'owner_principal_id', 'summary',
        ]);
        assert.ok(Value.Check(CaseHandoffNextCheck, core(entry)));
      }
      assert.deepEqual(aBody.handoff_next_checks.map(core), [expectedA2, expectedA1]);
      assert.deepEqual(aBody.handoff_next_checks.map((entry) => ({
        created_by_label: entry.created_by_label,
        receiver_label: entry.receiver_label,
        next_check_owner_label: entry.next_check_owner_label,
      })), [
        { created_by_label: 'Opal S', receiver_label: 'Dara R', next_check_owner_label: 'Opal S' },
        { created_by_label: 'Opal S', receiver_label: 'Dara R', next_check_owner_label: 'Dara R' },
      ]);
      assert.equal(aBody.labels[senderMe.principal_id], 'Opal S');
      assert.equal(aBody.labels[receiverMe.principal_id], 'Dara R');
      assert.deepEqual(Object.keys(aBody.labels).sort(),
        [receiverMe.principal_id, senderMe.principal_id].sort());
      assert.equal(aBody.owner_display_name, 'Opal S');
      const aLinkedJson = JSON.stringify(aBody.handoff_next_checks);
      assert.equal(aLinkedJson.includes(checkB1.summary), false);
      assert.equal(aLinkedJson.includes(checkB1.due_at), false);
      assert.equal(aLinkedJson.includes(h3.handoff_id), false);
      assert.equal(aLinkedJson.includes(legacy.handoff_id), false);
      assert.equal(aResponse.body.includes(caseB), false);
      assert.equal(aResponse.body.includes('Legacy note naming case'), false);
      assert.equal(aResponse.body.includes('these notes stay off the case read'), false);
      assert.equal(aResponse.body.includes('opal.link@zoltra.test'), false);
      assert.equal(aResponse.body.includes('dara.link@zoltra.test'), false);
      assert.equal(aResponse.body.includes('zoltra-link-sender'), false);

      // Each other case sees only the check that names it. A case with no
      // matching check gets an empty list, never another case's check.
      const bBody = (await readCase(caseB, receiver)).json<CaseHistoryBody>();
      assert.deepEqual(bBody.handoff_next_checks.map(core), [{
        handoff_id: h1.handoff_id,
        created_by: senderMe.principal_id,
        receiver_principal_id: receiverMe.principal_id,
        created_at: h1.created_at,
        acknowledged: false,
        acknowledgement: null,
        next_check: checkB1,
      }]);
      assert.equal(bBody.handoff_next_checks[0]?.next_check_owner_label, 'Opal S');
      assert.equal(JSON.stringify(bBody.handoff_next_checks).includes(checkA1.summary), false);
      const cBody = (await readCase(caseC, receiver)).json<CaseHistoryBody>();
      assert.deepEqual(cBody.handoff_next_checks.map(core), [{
        handoff_id: h3.handoff_id,
        created_by: senderMe.principal_id,
        receiver_principal_id: receiverMe.principal_id,
        created_at: h3.created_at,
        acknowledged: false,
        acknowledgement: null,
        next_check: checkC1,
      }]);
      const dResponse = await readCase(caseD, receiver);
      assert.equal(dResponse.statusCode, 200, dResponse.body);
      assert.deepEqual(dResponse.json<CaseHistoryBody>().handoff_next_checks, []);

      // Existing access rules hold: a viewer member reads the linked checks,
      // anonymous callers stay 401 and a missing case stays 404 with no link
      // field or partial data.
      const viewerRead = await readCase(caseA, viewer);
      assert.equal(viewerRead.statusCode, 200, viewerRead.body);
      assert.deepEqual(viewerRead.json<CaseHistoryBody>().handoff_next_checks, aBody.handoff_next_checks);
      const anonymous = await readCase(caseA);
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.deepEqual(anonymous.json(), { error: 'no_session' });
      const missing = await readCase('11111111-1111-4111-8111-111111111111', receiver);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.deepEqual(missing.json(), { error: 'case_not_found' });

      // Acknowledgement updates only the current acknowledgement state on the
      // linked citation; recorded handoff time, check, owner and due are kept.
      const ackResponse = await post(
        `/api/v1/handoffs/${h1.handoff_id}/acknowledgements`, receiver,
        { v: '1.0', request_id: 'hosted-link-ack-h1' });
      assert.equal(ackResponse.statusCode, 200, ackResponse.body);
      const acked = ackResponse.json<HandoffView>();
      assert.equal(acked.acknowledged, true);
      assert.ok(acked.acknowledgement);
      const ackedBody = (await readCase(caseA, viewer)).json<CaseHistoryBody>();
      assert.deepEqual(ackedBody.handoff_next_checks.map(core), [expectedA2, {
        ...expectedA1,
        acknowledged: true,
        acknowledgement: acked.acknowledgement,
      }]);
      assert.deepEqual(ackedBody.handoff_next_checks[0], (await readCase(caseA, viewer))
        .json<CaseHistoryBody>().handoff_next_checks[0]);

      // Resolving the case through the real route keeps the recorded link on
      // the case history, and the closed case still cannot be named by a new
      // handoff next check.
      const resolved = await post(`/api/v1/cases/${caseA}/changes`, sender, {
        v: '1.0', request_id: 'hosted-link-resolve-a', expected_revision: 0, kind: 'resolve',
        disposition: 'routine_dispute', reason: 'The supplier callback was handled and closed.',
      });
      assert.equal(resolved.statusCode, 200, resolved.body);
      const resolvedRead = await readCase(caseA, receiver);
      assert.equal(resolvedRead.statusCode, 200, resolvedRead.body);
      const resolvedBody = resolvedRead.json<CaseHistoryBody>();
      assert.equal(resolvedBody.case.status, 'resolved');
      assert.deepEqual(resolvedBody.handoff_next_checks.map(core), [expectedA2, {
        ...expectedA1,
        acknowledged: true,
        acknowledgement: acked.acknowledgement,
      }]);
      assert.equal(resolvedBody.changes.some((change) => change.revision === 1), true);
      const handoffsBeforeRefusal = await countHandoffs();
      const refused = await post('/api/v1/handoffs', sender, {
        v: '1.0', request_id: 'hosted-link-closed-case',
        receiver_principal_id: receiverMe.principal_id,
        notes: 'A new handoff cannot name the resolved case.',
        next_checks: [{
          ...checkA2,
          summary: 'This check must be refused because case A is resolved.',
        }],
      } satisfies HandoffInput);
      assert.equal(refused.statusCode, 422, refused.body);
      assert.deepEqual(refused.json(), { error: 'invalid_next_check_case' });
      assert.equal(await countHandoffs(), handoffsBeforeRefusal);
    } finally {
      await hosted.close();
    }
  });
});
