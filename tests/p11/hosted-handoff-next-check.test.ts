import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import type { SourceRecord } from '../../packages/contracts/v1.js';
import {
  HandoffView, HandoffsRead, type HandoffBrief, type HandoffInput,
} from '../../packages/contracts/p10.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-handoff-next-check-test-session-secret-at-least-thirty-two-bytes';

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

test('P16C hosted shift handoff: exact-case next-check owner and due time survive receiver readback', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const senderUser: VerifiedZoltraUser = {
        subject: 'zoltra-handoff-sender', email: 'opal.handoff@zoltra.test', email_verified: true,
        givenName: 'Opal', familyName: 'Sender',
      };
      const receiverUser: VerifiedZoltraUser = {
        subject: 'zoltra-handoff-receiver', email: 'dara.handoff@zoltra.test', email_verified: true,
        givenName: 'Dara', familyName: 'Receiver',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-handoff-viewer', email: 'vic.handoff@zoltra.test', email_verified: true,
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

      // Anonymous callers get no handoff route or handoff facts; a read-only
      // member may read handoffs but cannot acknowledge one.
      for (const [method, url, cookie] of [
        ['GET', '/api/v1/handoffs', undefined],
        ['GET', '/api/v1/handoffs/hnd-missing', undefined],
        ['POST', '/api/v1/handoffs/hnd-missing/acknowledgements', undefined],
        ['POST', '/api/v1/handoffs/hnd-missing/acknowledgements', viewer],
      ] as const) {
        const response = method === 'GET' ? await get(url, cookie)
          : await post(url, cookie ?? null, { v: '1.0', request_id: 'hosted-ack-denied' });
        const expected = cookie === undefined ? 401 : 403;
        assert.equal(response.statusCode, expected, `${method} ${url} ${response.body}`);
        assert.deepEqual(response.json(), {
          error: cookie === undefined ? 'no_session' : 'membership_required',
        });
      }

      const obsA = await store.ingest(connector, disputeRecord('handoff-a-1', 'INV-HANDOFF-A'));
      const obsB = await store.ingest(connector, disputeRecord('handoff-b-1', 'INV-HANDOFF-B'));
      const openedA = await post('/api/v1/cases', sender, {
        v: '1.0', request_id: 'hosted-handoff-open-a', evidence_ref: obsA.ref,
      });
      assert.equal(openedA.statusCode, 201, openedA.body);
      const caseA = openedA.json<{ case_id: string }>().case_id;
      const openedB = await post('/api/v1/cases', sender, {
        v: '1.0', request_id: 'hosted-handoff-open-b', evidence_ref: obsB.ref,
      });
      assert.equal(openedB.statusCode, 201, openedB.body);
      const caseB = openedB.json<{ case_id: string }>().case_id;

      const countHandoffs = async () => (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p10_handoffs WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;

      // A legacy handoff without next checks still stores and reads without the
      // new optional key, on the same list as the extended handoff.
      const legacyInput: HandoffInput = {
        v: '1.0', request_id: 'hosted-handoff-legacy',
        receiver_principal_id: receiverMe.principal_id,
        notes: 'Legacy handoff: watch the open invoice while the shift changes.',
      };
      const legacyResponse = await post('/api/v1/handoffs', sender, legacyInput);
      assert.equal(legacyResponse.statusCode, 200, legacyResponse.body);
      assert.equal(legacyResponse.headers['cache-control'], 'no-store');
      const legacy = legacyResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, legacy));
      assert.equal(Object.keys(legacy).length, 14);
      assert.equal(Object.hasOwn(legacy, 'next_checks'), false);

      const checks = [
        {
          case_id: caseA,
          summary: 'Confirm Finance received the supplier callback and check the hold readback.',
          owner_principal_id: receiverMe.principal_id,
          due_at: '2026-12-23T09:00:00.000Z',
        },
        {
          case_id: caseB,
          summary: 'Check the billing dispute queue for a second changed-payee invoice.',
          owner_principal_id: senderMe.principal_id,
          due_at: '2026-12-23T10:00:00.000Z',
        },
      ];
      const extendedInput: HandoffInput = {
        v: '1.0', request_id: 'hosted-handoff-next',
        receiver_principal_id: receiverMe.principal_id,
        notes: 'Night shift: finish both next checks before Finance closes.',
        next_checks: checks,
      };
      const createdResponse = await post('/api/v1/handoffs', sender, extendedInput);
      assert.equal(createdResponse.statusCode, 200, createdResponse.body);
      assert.equal(createdResponse.headers['cache-control'], 'no-store');
      const created = createdResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, created));
      assert.equal(Object.keys(created).length, 15);
      assert.deepEqual(created.next_checks, checks);
      assert.equal(created.created_by, senderMe.principal_id);
      assert.equal(created.receiver_principal_id, receiverMe.principal_id);
      assert.equal(created.acknowledged, false);
      assert.equal(created.open_cases.some((item) => item.case_id === caseA), true);
      assert.equal(created.open_cases.some((item) => item.case_id === caseB), true);
      assert.equal(createdResponse.body.includes('opal.handoff@zoltra.test'), false);
      assert.equal(createdResponse.body.includes('dara.handoff@zoltra.test'), false);
      assert.equal(createdResponse.body.includes('zoltra-handoff-sender'), false);
      assert.equal(await countHandoffs(), 2);

      const retried = await post('/api/v1/handoffs', sender, extendedInput);
      assert.equal(retried.statusCode, 200, retried.body);
      assert.deepEqual(retried.json(), created);
      const conflicted = await post('/api/v1/handoffs', sender, {
        ...extendedInput,
        next_checks: [{ ...checks[0], summary: 'Changed check under the same request id.' }],
      });
      assert.equal(conflicted.statusCode, 409, conflicted.body);
      assert.deepEqual(conflicted.json(), { error: 'request_conflict' });
      assert.equal(await countHandoffs(), 2);

      // The receiver reads the do-to check, its owner and due time back on the
      // list and single handoff routes; members supply the owner display name.
      const listResponse = await get('/api/v1/handoffs', receiver);
      assert.equal(listResponse.statusCode, 200, listResponse.body);
      assert.equal(listResponse.headers['cache-control'], 'no-store');
      const listed = listResponse.json<HandoffsRead>();
      assert.ok(Value.Check(HandoffsRead, listed));
      const listedExtended = listed.handoffs.find((item) => item.handoff_id === created.handoff_id);
      assert.deepEqual(listedExtended, created);
      const listedLegacy = listed.handoffs.find((item) => item.handoff_id === legacy.handoff_id);
      assert.deepEqual(listedLegacy, legacy);
      assert.equal(Object.hasOwn(listedLegacy!, 'next_checks'), false);

      const oneResponse = await get(`/api/v1/handoffs/${created.handoff_id}`, receiver);
      assert.equal(oneResponse.statusCode, 200, oneResponse.body);
      assert.equal(oneResponse.headers['cache-control'], 'no-store');
      assert.deepEqual(oneResponse.json<HandoffView>(), created);
      const viewerRead = await get(`/api/v1/handoffs/${created.handoff_id}`, viewer);
      assert.equal(viewerRead.statusCode, 200, viewerRead.body);
      assert.deepEqual(viewerRead.json<HandoffView>(), created);

      const membersResponse = await get('/api/v1/members', receiver);
      assert.equal(membersResponse.statusCode, 200, membersResponse.body);
      const members = membersResponse.json<{
        members: Array<{ principal_id: string; display_name: string; active: boolean }>;
      }>().members;
      assert.equal(members.find((member) => member.principal_id === receiverMe.principal_id)?.display_name,
        'Dara R');
      assert.equal(members.find((member) => member.principal_id === senderMe.principal_id)?.display_name,
        'Opal S');
      for (const check of created.next_checks ?? []) {
        assert.ok(members.some((member) => member.principal_id === check.owner_principal_id));
        assert.ok(created.open_cases.some((item) => item.case_id === check.case_id));
      }

      const missing = await get('/api/v1/handoffs/hnd-does-not-exist', receiver);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.deepEqual(missing.json(), { error: 'handoff_not_found' });
      const invalidId = await get('/api/v1/handoffs/-bad', receiver);
      assert.equal(invalidId.statusCode, 422, invalidId.body);
      assert.deepEqual(invalidId.json(), { error: 'invalid_contract' });

      // Only the named receiver may acknowledge. The acknowledgement response
      // and the later readback preserve the complete next-check snapshot.
      const wrongReceiver = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, sender,
        { v: '1.0', request_id: 'hosted-handoff-wrong-ack' });
      assert.equal(wrongReceiver.statusCode, 403, wrongReceiver.body);
      assert.deepEqual(wrongReceiver.json(), { error: 'receiver_required' });
      const ackInput = { v: '1.0', request_id: 'hosted-handoff-ack' };
      const ackedResponse = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, receiver, ackInput);
      assert.equal(ackedResponse.statusCode, 200, ackedResponse.body);
      assert.equal(ackedResponse.headers['cache-control'], 'no-store');
      const acked = ackedResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, acked));
      assert.equal(acked.acknowledged, true);
      assert.equal(acked.acknowledgement?.acknowledged_by, receiverMe.principal_id);
      assert.deepEqual(acked.next_checks, checks);
      assert.deepEqual(acked.open_cases, created.open_cases);
      const ackRetry = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, receiver, ackInput);
      assert.equal(ackRetry.statusCode, 200, ackRetry.body);
      assert.deepEqual(ackRetry.json(), acked);
      const secondAck = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, receiver,
        { v: '1.0', request_id: 'hosted-handoff-ack-2' });
      assert.equal(secondAck.statusCode, 409, secondAck.body);
      assert.deepEqual(secondAck.json(), { error: 'already_acknowledged' });
      const acknowledgedRead = await get(`/api/v1/handoffs/${created.handoff_id}`, receiver);
      assert.equal(acknowledgedRead.statusCode, 200, acknowledgedRead.body);
      assert.deepEqual(acknowledgedRead.json<HandoffView>(), acked);

      // Invalid next checks never write a handoff row. A case that later
      // resolves stays in the earlier immutable snapshot but cannot be named by
      // a new handoff.
      const beforeBad = await countHandoffs();
      const bad = (requestId: string, nextChecks: unknown) => ({
        v: '1.0', request_id: requestId, receiver_principal_id: receiverMe.principal_id,
        notes: 'Reject this handoff.', next_checks: nextChecks,
      });
      await pool.query(`
        INSERT INTO memberships(lab_id, principal_id, role, revoked_at)
        VALUES ($1, 'revoked-owner', 'operator', now())
        ON CONFLICT (lab_id, principal_id) DO NOTHING`, [HOSTED_LAB]);
      const badRequests: Array<[string, unknown, number, string]> = [
        ['hosted-next-unknown-case',
          [{ ...checks[0], case_id: randomUUID() }], 422, 'invalid_next_check_case'],
        ['hosted-next-duplicate',
          [checks[0], { ...checks[1], case_id: caseA }], 422, 'invalid_next_check'],
        ['hosted-next-bad-date',
          [{ ...checks[0], due_at: '2026-02-30T09:00:00.000Z' }], 422, 'invalid_next_check'],
        ['hosted-next-offset-date',
          [{ ...checks[0], due_at: '2026-12-23T09:00:00+00:00' }], 422, 'invalid_contract'],
        ['hosted-next-unknown-owner',
          [{ ...checks[0], owner_principal_id: 'ghost-owner' }], 422, 'invalid_owner'],
        ['hosted-next-revoked-owner',
          [{ ...checks[0], owner_principal_id: 'revoked-owner' }], 422, 'invalid_owner'],
        ['hosted-next-extra-key',
          [{ ...checks[0], extra: 'not allowed' }], 422, 'invalid_contract'],
      ];
      for (const [requestId, nextChecks, status, error] of badRequests) {
        const response = await post('/api/v1/handoffs', sender, bad(requestId, nextChecks));
        assert.equal(response.statusCode, status, `${requestId}: ${response.body}`);
        assert.deepEqual(response.json(), { error }, requestId);
      }
      await pool.query(
        "UPDATE cases SET status='resolved' WHERE lab_id=$1 AND case_id=$2::uuid",
        [HOSTED_LAB, caseB]);
      const snapshotAfterResolve = await get(`/api/v1/handoffs/${created.handoff_id}`, receiver);
      assert.equal(snapshotAfterResolve.statusCode, 200, snapshotAfterResolve.body);
      assert.equal(snapshotAfterResolve.json<HandoffView>().open_cases.some((item) => item.case_id === caseB), true);
      assert.deepEqual(snapshotAfterResolve.json<HandoffView>().next_checks, checks);
      const resolvedResponse = await post('/api/v1/handoffs', sender, bad('hosted-next-closed-case', [
        { ...checks[1], case_id: caseB },
      ]));
      assert.equal(resolvedResponse.statusCode, 422, resolvedResponse.body);
      assert.deepEqual(resolvedResponse.json(), { error: 'invalid_next_check_case' });
      assert.equal(await countHandoffs(), beforeBad);
    } finally {
      await hosted.close();
    }
  });
});

test('P16C hosted shift handoff brief: busy multi-case facts, exact sources, readback, replay and refusal', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const senderUser: VerifiedZoltraUser = {
        subject: 'zoltra-brief-sender', email: 'opal.brief@zoltra.test', email_verified: true,
        givenName: 'Opal', familyName: 'Sender',
      };
      const receiverUser: VerifiedZoltraUser = {
        subject: 'zoltra-brief-receiver', email: 'dara.brief@zoltra.test', email_verified: true,
        givenName: 'Dara', familyName: 'Receiver',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-brief-viewer', email: 'vic.brief@zoltra.test', email_verified: true,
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
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      const obsA = await store.ingest(connector, disputeRecord('brief-a-1', 'INV-BRIEF-A'));
      const obsB = await store.ingest(connector, disputeRecord('brief-b-1', 'INV-BRIEF-B'));
      const openedA = await post('/api/v1/cases', sender, {
        v: '1.0', request_id: 'hosted-brief-open-a', evidence_ref: obsA.ref,
      });
      assert.equal(openedA.statusCode, 201, openedA.body);
      const caseA = openedA.json<{ case_id: string }>().case_id;
      const openedB = await post('/api/v1/cases', sender, {
        v: '1.0', request_id: 'hosted-brief-open-b', evidence_ref: obsB.ref,
      });
      assert.equal(openedB.statusCode, 201, openedB.body);
      const caseB = openedB.json<{ case_id: string }>().case_id;

      const countHandoffs = async () => (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p10_handoffs WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;
      const notes = ('Busy shift note kept exactly. '.repeat(70)).slice(0, 2000);
      assert.equal(notes.length, 2000);
      const brief: HandoffBrief[] = [
        {
          case_id: caseA,
          question: '  Did Finance confirm the supplier callback, and who owns the hold readback?\nSecond line kept exactly.  ',
          last_effect: 'Hold recorded on INV-BRIEF-A at the last stored read; callback not yet confirmed.',
          last_effect_at: '2026-12-23T08:53:00.000Z',
          risk: 'Releasing the hold before Finance confirms the callback could pay a changed supplier payee.',
          unknowns: 'Callback receipt is not recorded; no independent invoice read exists after 08:53 UTC.',
          decision_ids: [],
          recommendation: 'Keep the hold, confirm the callback with Finance, then recheck the invoice readback.',
          source_refs: [obsA.ref],
        },
        {
          case_id: caseB,
          question: 'Should the second invoice stay paused while the payee check is open?',
          last_effect: null,
          last_effect_at: null,
          risk: 'A second invoice may share the changed payee and wait for the same decision.',
          unknowns: 'No effect has been recorded on this case yet.',
          decision_ids: [],
          recommendation: 'Check the billing dispute queue after the first decision is recorded.',
          source_refs: [obsB.ref],
        },
      ];
      const checks = [{
        case_id: caseA,
        summary: 'Confirm Finance received the supplier callback and check the hold readback.',
        owner_principal_id: receiverMe.principal_id,
        due_at: '2026-12-23T09:00:00.000Z',
      }];
      const input: HandoffInput = {
        v: '1.0', request_id: 'hosted-handoff-brief',
        receiver_principal_id: receiverMe.principal_id,
        notes, next_checks: checks, brief,
      };
      const createdResponse = await post('/api/v1/handoffs', sender, input);
      assert.equal(createdResponse.statusCode, 200, createdResponse.body);
      assert.equal(createdResponse.headers['cache-control'], 'no-store');
      const created = createdResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, created));
      assert.equal(Object.keys(created).length, 16);
      assert.deepEqual(created.brief, brief);
      assert.deepEqual(created.next_checks, checks);
      assert.equal(created.notes, notes);
      assert.equal(created.created_by, senderMe.principal_id);
      assert.equal(created.receiver_principal_id, receiverMe.principal_id);
      assert.equal(created.open_cases.some((item) => item.case_id === caseA), true);
      assert.equal(created.open_cases.some((item) => item.case_id === caseB), true);
      assert.equal(createdResponse.body.includes('opal.brief@zoltra.test'), false);
      assert.equal(createdResponse.body.includes('dara.brief@zoltra.test'), false);
      assert.equal(createdResponse.body.includes('zoltra-brief-sender'), false);
      assert.equal(await countHandoffs(), 1);

      const retried = await post('/api/v1/handoffs', sender, input);
      assert.equal(retried.statusCode, 200, retried.body);
      assert.deepEqual(retried.json(), created);
      const conflicted = await post('/api/v1/handoffs', sender, {
        ...input,
        brief: [{ ...brief[0], question: 'Edited question under the same request id.' }, brief[1]],
      });
      assert.equal(conflicted.statusCode, 409, conflicted.body);
      assert.deepEqual(conflicted.json(), { error: 'request_conflict' });
      assert.equal(await countHandoffs(), 1);

      const listResponse = await get('/api/v1/handoffs', receiver);
      assert.equal(listResponse.statusCode, 200, listResponse.body);
      assert.equal(listResponse.headers['cache-control'], 'no-store');
      const listed = listResponse.json<HandoffsRead>();
      assert.ok(Value.Check(HandoffsRead, listed));
      assert.deepEqual(
        listed.handoffs.find((item) => item.handoff_id === created.handoff_id), created);
      const oneResponse = await get(`/api/v1/handoffs/${created.handoff_id}`, receiver);
      assert.equal(oneResponse.statusCode, 200, oneResponse.body);
      assert.equal(oneResponse.headers['cache-control'], 'no-store');
      assert.deepEqual(oneResponse.json<HandoffView>(), created);
      const viewerRead = await get(`/api/v1/handoffs/${created.handoff_id}`, viewer);
      assert.equal(viewerRead.statusCode, 200, viewerRead.body);
      assert.deepEqual(viewerRead.json<HandoffView>(), created);
      const anonymousRead = await get('/api/v1/handoffs');
      assert.equal(anonymousRead.statusCode, 401, anonymousRead.body);
      assert.deepEqual(anonymousRead.json(), { error: 'no_session' });

      const viewerWrite = await post('/api/v1/handoffs', viewer, input);
      assert.equal(viewerWrite.statusCode, 403, viewerWrite.body);
      assert.deepEqual(viewerWrite.json(), { error: 'membership_required' });
      const viewerAck = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, viewer,
        { v: '1.0', request_id: 'hosted-brief-ack-viewer' });
      assert.equal(viewerAck.statusCode, 403, viewerAck.body);
      assert.deepEqual(viewerAck.json(), { error: 'membership_required' });
      const wrongReceiver = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, sender,
        { v: '1.0', request_id: 'hosted-brief-ack-wrong' });
      assert.equal(wrongReceiver.statusCode, 403, wrongReceiver.body);
      assert.deepEqual(wrongReceiver.json(), { error: 'receiver_required' });

      const beforeBad = await countHandoffs();
      const bad = (requestId: string, briefValue: unknown) => ({
        v: '1.0', request_id: requestId, receiver_principal_id: receiverMe.principal_id,
        notes: 'Reject this brief handoff.', brief: briefValue,
      });
      const badRequests: Array<[string, unknown, number, string]> = [
        ['hosted-brief-shape', 'not an array', 422, 'invalid_contract'],
        ['hosted-brief-extra-key', [{ ...brief[0], extra: 'not allowed' }], 422, 'invalid_contract'],
        ['hosted-brief-unknown-case',
          [{ ...brief[0], case_id: randomUUID(), source_refs: [] }], 422, 'invalid_brief_case'],
        ['hosted-brief-duplicate-case', [brief[0], { ...brief[1], case_id: caseA }],
          422, 'invalid_brief'],
        ['hosted-brief-other-case-source',
          [{ ...brief[0], source_refs: [obsB.ref] }], 422, 'invalid_brief_source'],
        ['hosted-brief-missing-source',
          [{ ...brief[0], source_refs: [randomUUID()] }], 422, 'invalid_brief_source'],
      ];
      for (const [requestId, briefValue, status, error] of badRequests) {
        const response = await post('/api/v1/handoffs', sender, bad(requestId, briefValue));
        assert.equal(response.statusCode, status, `${requestId}: ${response.body}`);
        assert.deepEqual(response.json(), { error }, requestId);
      }
      assert.equal(await countHandoffs(), beforeBad);

      const ackInput = { v: '1.0', request_id: 'hosted-brief-ack' };
      const ackedResponse = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, receiver, ackInput);
      assert.equal(ackedResponse.statusCode, 200, ackedResponse.body);
      assert.equal(ackedResponse.headers['cache-control'], 'no-store');
      const acked = ackedResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, acked));
      assert.equal(acked.acknowledged, true);
      assert.equal(acked.acknowledgement?.acknowledged_by, receiverMe.principal_id);
      assert.deepEqual(acked.brief, brief);
      assert.deepEqual(acked.next_checks, checks);
      assert.equal(acked.notes, notes);
      const ackRetry = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, receiver, ackInput);
      assert.equal(ackRetry.statusCode, 200, ackRetry.body);
      assert.deepEqual(ackRetry.json(), acked);
      const secondAck = await post(
        `/api/v1/handoffs/${created.handoff_id}/acknowledgements`, receiver,
        { v: '1.0', request_id: 'hosted-brief-ack-2' });
      assert.equal(secondAck.statusCode, 409, secondAck.body);
      assert.deepEqual(secondAck.json(), { error: 'already_acknowledged' });
      const viewerAckedRead = await get(`/api/v1/handoffs/${created.handoff_id}`, viewer);
      assert.equal(viewerAckedRead.statusCode, 200, viewerAckedRead.body);
      assert.deepEqual(viewerAckedRead.json<HandoffView>(), acked);
    } finally {
      await hosted.close();
    }
  });
});
