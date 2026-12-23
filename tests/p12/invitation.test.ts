// P12 Part B1: invitation flow through the P11 fixture identity provider.
// First Zoltra signup lands on Shift, binds to a local analyst with operator
// membership, opens a case, and losing that membership blocks the next write.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { manualApi } from '../../apps/api/manual.js';
import {
  FixtureAuthKitProvider, createIdentityRoute, type SessionActor,
} from '../../apps/api/identity-route.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import {
  P12_INVITE_INVOICE, P12_LAB, P12_ORG, P12_REDIRECT_URI, disputeRecord, gitBranch, gitRevision, gitTree,
} from '../../apps/p12/common.js';

function setCookies(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieHeader(response: { headers: Record<string, unknown> }): string {
  return setCookies(response)
    .map((line) => line.split(';')[0]!)
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

function cookieValue(response: { headers: Record<string, unknown> }, name: string): string | null {
  for (const line of setCookies(response)) {
    const pair = line.split(';')[0]!;
    const index = pair.indexOf('=');
    if (index !== -1 && pair.slice(0, index) === name) return pair.slice(index + 1);
  }
  return null;
}

test('P12 invitation: new Zoltra signup lands on Shift, binds a local analyst, and revocation blocks the next write', async (t) => {
  const revision = gitRevision();
  const receiptPath = process.env.ARES_P12_INVITATION_RECEIPT ?? '';
  let receipt: Record<string, unknown> | undefined;
  try {
    await disposableLab(async (store, pool) => {
      const nowMs = () => Date.parse('2026-12-22T19:00:00.000Z');
      const provider = new FixtureAuthKitProvider({ nowMs });
      const route = createIdentityRoute({
        pool, provider, labId: P12_LAB, redirectUri: P12_REDIRECT_URI, nowMs,
      });
      const membershipRows = async (principalId: string) =>
        (await pool.query<{ role: string; revoked_at: Date | null }>(
          'SELECT role, revoked_at FROM memberships WHERE lab_id=$1 AND principal_id=$2',
          [P12_LAB, principalId])).rows;
      const activeMemberships = async (principalId: string) =>
        (await membershipRows(principalId)).filter((row) => row.revoked_at === null);
      const newUser = {
        subject: 'zoltra-p12-invite-0001', email: 'invited.analyst@zoltra.test',
        email_verified: true, name: 'Invited Analyst',
      };

      let client: ReturnType<typeof manualApi> | undefined;
      try {
        // 1. New Zoltra signup through the fixture provider's authorization code flow.
        const start = await route.inject({ method: 'GET', url: '/auth/start' });
        assert.equal(start.statusCode, 302, start.body);
        assert.match(String(start.headers.location), /^https:\/\/auth\.ares\.test\/authorize\?/);
        const state = cookieValue(start, 'ares_auth_state');
        assert.ok(state);
        assert.equal(cookieValue(start, 'ares_session'), null);
        const code = provider.issueCode(newUser, P12_REDIRECT_URI);
        const callback = await route.inject({
          method: 'GET',
          url: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
          headers: { cookie: cookieHeader(start) },
        });
        assert.equal(callback.statusCode, 303, callback.body);
        assert.equal(callback.headers.location, '/shift');
        assert.equal(callback.body, '');
        const cookies = setCookies(callback);
        const sessionLine = cookies.find((line) => line.startsWith('ares_session='));
        assert.ok(sessionLine, 'session cookie is set');
        assert.match(sessionLine, /HttpOnly/);
        assert.match(sessionLine, /Secure/);
        assert.match(sessionLine, /SameSite=Lax/);
        assert.match(sessionLine, /Path=\//);
        assert.ok(cookies.some((line) => line.startsWith('ares_auth_state=;') && /Max-Age=0/.test(line)));
        const session = cookieValue(callback, 'ares_session');
        assert.ok(session && session.length >= 40);

        // 2. Bound local analyst identity and operator membership in the assigned lab.
        const identity = (await route.identities()).find((item) => item.subject === newUser.subject);
        assert.ok(identity);
        assert.equal(identity.labId, P12_LAB);
        assert.equal(identity.email, newUser.email);
        assert.match(identity.principalId, /^analyst-[0-9a-f]{16}$/);
        const beforeRevoke = await activeMemberships(identity.principalId);
        assert.deepEqual(beforeRevoke.map((row) => row.role), ['operator']);
        assert.equal((await membershipRows(identity.principalId)).length, 1);
        const sessionProfile = await route.inject({
          method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${session}` },
        });
        assert.equal(sessionProfile.statusCode, 200);
        assert.deepEqual(sessionProfile.json(), {
          v: '1.0', lab_id: P12_LAB, principal_id: identity.principalId, role: 'operator',
        });
        const actor = await route.resolveActor(`ares_session=${session}`);
        assert.deepEqual(actor, {
          labId: P12_LAB, principalId: identity.principalId, role: 'operator',
        } satisfies SessionActor);

        // 3. First write: the invited analyst opens a case from a synthetic source record.
        const observation = await store.ingest({ labId: P12_LAB, connectorId: 'stub' },
          disputeRecord(P12_INVITE_INVOICE, 'p12-invite-seed', 28000, '2026-12-22T18:00:00.000Z'));
        client = manualApi(store, { labId: actor!.labId, principalId: actor!.principalId });
        const opened = await client.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p12-invite-open', evidence_ref: observation.ref },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const snapshot = opened.json();
        assert.equal(snapshot.owner, identity.principalId);
        assert.equal(snapshot.status, 'open');
        assert.equal(snapshot.revision, 0);
        const readBack = await client.inject(`/api/v1/cases/${snapshot.case_id}`);
        assert.equal(readBack.statusCode, 200, readBack.body);
        assert.equal(readBack.json().case.owner, identity.principalId);

        // 4. Revoking that lab membership keeps the row for attribution, ends the live session,
        // and leaves no active membership.
        await route.revokeLocalMembership(identity.principalId);
        assert.deepEqual(await activeMemberships(identity.principalId), []);
        const revokedRows = await membershipRows(identity.principalId);
        assert.equal(revokedRows.length, 1);
        assert.equal(revokedRows[0]!.role, 'operator');
        assert.ok(revokedRows[0]!.revoked_at, 'membership row is retained and marked revoked');
        const liveSession = await route.inject({
          method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${session}` },
        });
        assert.equal(liveSession.statusCode, 401);
        assert.deepEqual(liveSession.json(), { error: 'no_session' });
        assert.equal(await route.resolveActor(`ares_session=${session}`), null);

        // 5. The next write is blocked, both on the open case and for a new case.
        const resolveAttempt = await client.inject({
          method: 'POST', url: `/api/v1/cases/${snapshot.case_id}/changes`,
          payload: {
            v: '1.0', request_id: 'p12-invite-resolve-after-revoke',
            kind: 'resolve', expected_revision: snapshot.revision,
            disposition: 'routine_dispute',
            reason: 'Recorded billing dispute; no change to payment or approval was observed.',
          },
        });
        assert.equal(resolveAttempt.statusCode, 403, resolveAttempt.body);
        assert.deepEqual(resolveAttempt.json(), { error: 'membership_required' });
        const secondObservation = await store.ingest({ labId: P12_LAB, connectorId: 'stub' },
          disputeRecord(P12_INVITE_INVOICE, 'p12-invite-second', 28100, '2026-12-22T18:01:00.000Z'));
        const openAttempt = await client.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p12-invite-open-after-revoke', evidence_ref: secondObservation.ref },
        });
        assert.equal(openAttempt.statusCode, 403, openAttempt.body);
        assert.deepEqual(openAttempt.json(), { error: 'membership_required' });
        const meAttempt = await client.inject('/api/v1/me');
        assert.equal(meAttempt.statusCode, 403);
        assert.deepEqual(meAttempt.json(), { error: 'membership_required' });

        // 6. Repeat login never restores access or duplicates the bound analyst.
        const restart = await route.inject({ method: 'GET', url: '/auth/start' });
        const state2 = cookieValue(restart, 'ares_auth_state');
        assert.ok(state2);
        const code2 = provider.issueCode(newUser, P12_REDIRECT_URI);
        const again = await route.inject({
          method: 'GET',
          url: `/auth/callback?code=${encodeURIComponent(code2)}&state=${encodeURIComponent(state2)}`,
          headers: { cookie: cookieHeader(restart) },
        });
        assert.equal(again.statusCode, 403, again.body);
        assert.deepEqual(again.json(), { error: 'identity_revoked' });
        assert.equal(cookieValue(again, 'ares_session'), null);
        assert.equal((await activeMemberships(identity.principalId)).length, 0);
        assert.equal((await membershipRows(identity.principalId)).length, 1);
        assert.equal((await route.identities()).filter((item) => item.subject === newUser.subject).length, 1);

        // Case row opened before revocation is preserved unchanged.
        const caseRow = (await pool.query<{ owner: string; status: string; revision: number }>(
          'SELECT owner, status, revision FROM cases WHERE lab_id=$1 AND case_id::text=$2',
          [P12_LAB, snapshot.case_id])).rows[0];
        assert.deepEqual(caseRow, { owner: identity.principalId, status: 'open', revision: 0 });

        receipt = {
          v: '1.0', kind: 'p12_invitation', status: 'PASS',
          git_revision: revision, git_tree: gitTree(), git_branch: gitBranch(),
          generated_at: new Date().toISOString(),
          synthetic_only: true, hosted_inference_used: false,
          flow: {
            signup: {
              subject: newUser.subject, principal_id: identity.principalId,
              lab_id: identity.labId, role: 'operator', location: '/shift',
              session_cookie_flags: { http_only: true, secure: true, same_site: 'Lax', path: '/' },
            },
            membership_before_revoke: beforeRevoke,
            first_write: {
              case_id: snapshot.case_id, revision: snapshot.revision,
              owner: snapshot.owner, status: snapshot.status, http_status: 201,
            },
            revocation: {
              principal_id: identity.principalId, active_memberships_after: 0,
              membership_row_retained: true, row_role: 'operator',
              row_marked_revoked: true,
            },
            blocked_next_write: {
              resolve_existing_case: { status: 403, error: 'membership_required' },
              open_new_case: { status: 403, error: 'membership_required' },
              me: { status: 403, error: 'membership_required' },
            },
            live_session_after_revoke: { session_status: 401, error: 'no_session', resolve_actor: null },
            repeat_login_after_revoke: {
              status: 403, error: 'identity_revoked', session_cookie_set: false,
              identities_for_subject: 1, active_memberships_after: 0,
            },
          },
          not_run: [
            { gate: 'Gate G', status: 'NOT RUN',
              reason: 'Hosted inference permission and the agents.md client smoke are Kail-only and not part of this local fixture signup proof.' },
            { gate: 'hosted deploy', status: 'NOT RUN',
              reason: 'Deploying ARES and the WorkOS AuthKit route needs Gate G and Kail publish authorization; this proof runs against a local fixture provider and a scratch PostgreSQL cluster.' },
            { gate: 'publish', status: 'NOT RUN',
              reason: 'Pushing the branch or publishing artifacts to a remote is not authorized in this pass.' },
          ],
        };
        t.diagnostic(`invitation ok principal=${identity.principalId} case=${snapshot.case_id}`);
      } finally {
        if (client) await client.close();
        await route.close();
      }
    });
  } finally {
    if (receiptPath) {
      assert.ok(receipt, 'invitation receipt was produced');
      writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    }
  }
});
