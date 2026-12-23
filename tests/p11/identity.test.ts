import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { manualApi } from '../../apps/api/manual.js';
import {
  FixtureAuthKitProvider, createIdentityRoute, type SessionActor,
} from '../../apps/api/identity-route.js';
import {
  applyLegacyCoreSchema, connector, disposableLab, disposableRawCluster, invoice,
} from '../../apps/api/synthetic.js';
import { migrate, Store } from '../../packages/core/store.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';

function nativeInvoice(org: string, amount: number, nativeId: string) {
  return { ...invoice(org, amount), native_id: nativeId };
}

type Injected = Awaited<ReturnType<ReturnType<typeof createIdentityRoute>['inject']>>;

function setCookies(response: Injected): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieHeader(response: Injected): string {
  return setCookies(response)
    .map((line) => line.split(';')[0]!)
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

function cookieValue(response: Injected, name: string): string | null {
  for (const line of setCookies(response)) {
    const pair = line.split(';')[0]!;
    const index = pair.indexOf('=');
    if (index !== -1 && pair.slice(0, index) === name) return pair.slice(index + 1);
  }
  return null;
}

async function begin(
  route: ReturnType<typeof createIdentityRoute>, returnTo?: string,
): Promise<{ state: string; cookie: string }> {
  const suffix = returnTo === undefined ? '' : `?return_to=${encodeURIComponent(returnTo)}`;
  const response = await route.inject({ method: 'GET', url: `/auth/start${suffix}` });
  assert.equal(response.statusCode, 302, response.body);
  assert.match(String(response.headers.location), /^https:\/\/auth\.ares\.test\/authorize\?/);
  const state = cookieValue(response, 'ares_auth_state');
  assert.ok(state);
  assert.equal(cookieValue(response, 'ares_session'), null);
  return { state, cookie: cookieHeader(response) };
}

async function signIn(
  route: ReturnType<typeof createIdentityRoute>,
  provider: FixtureAuthKitProvider,
  user: { subject: string; email: string; email_verified: boolean; name?: string },
  options: { returnTo?: string; codeTtlMs?: number } = {},
) {
  const started = await begin(route, options.returnTo);
  const code = provider.issueCode(user, REDIRECT_URI, options.codeTtlMs);
  const response = await route.inject({
    method: 'GET',
    url: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(started.state)}`,
    headers: { cookie: started.cookie },
  });
  return { response, started, code };
}

test('handled identity route fixture: both Zoltra journeys, invalid callbacks, revocation, role and lab denial', async (t) => {
  await disposableLab(async (store, pool) => {
    let now = Date.parse('2026-12-22T19:00:00.000Z');
    const nowMs = () => now;
    const provider = new FixtureAuthKitProvider({ nowMs });
    const route = createIdentityRoute({
      pool, provider, labId: 'copperline', redirectUri: REDIRECT_URI, nowMs,
    });
    const actorClient = (actor: SessionActor) =>
      manualApi(store, { labId: actor.labId, principalId: actor.principalId });
    const membershipCount = async (principalId?: string) => {
      const { rows } = principalId
        ? await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
          ['copperline', principalId])
        : await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM memberships WHERE revoked_at IS NULL');
      return rows[0]!.n;
    };
    const newUser = {
      subject: 'zoltra-user-new-0001', email: 'new.analyst@zoltra.test',
      email_verified: true, name: 'New Analyst',
    };

    try {
      await t.test('new Zoltra account signs up and returns straight to Shift as a scoped local analyst', async () => {
        const before = await membershipCount();
        const { response } = await signIn(route, provider, newUser);
        assert.equal(response.statusCode, 303, response.body);
        assert.equal(response.headers.location, '/shift');
        assert.equal(response.body, '');
        const cookies = setCookies(response);
        const sessionLine = cookies.find((line) => line.startsWith('ares_session='));
        assert.ok(sessionLine, 'session cookie is set');
        assert.match(sessionLine, /HttpOnly/);
        assert.match(sessionLine, /Secure/);
        assert.match(sessionLine, /SameSite=Lax/);
        assert.match(sessionLine, /Path=\//);
        assert.ok(cookies.some((line) => line.startsWith('ares_auth_state=;') && /Max-Age=0/.test(line)));
        const session = cookieValue(response, 'ares_session');
        assert.ok(session && session.length >= 40);

        const identity = (await route.identities()).find((item) => item.subject === newUser.subject);
        assert.ok(identity);
        assert.equal(identity.labId, 'copperline');
        assert.equal(identity.email, newUser.email);
        assert.match(identity.principalId, /^analyst-[0-9a-f]{16}$/);
        assert.equal(await membershipCount(identity.principalId), 1);
        assert.equal(await membershipCount(), before + 1);

        const profile = await route.inject({ method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${session}` } });
        assert.equal(profile.statusCode, 200);
        assert.deepEqual(profile.json(), {
          v: '1.0', lab_id: 'copperline', principal_id: identity.principalId, role: 'operator',
        });
        const actor = await route.resolveActor(`ares_session=${session}`);
        assert.deepEqual(actor, { labId: 'copperline', principalId: identity.principalId, role: 'operator' });

        const client = actorClient(actor!);
        const me = await client.inject('/api/v1/me');
        assert.equal(me.statusCode, 200);
        assert.deepEqual(me.json(), {
          v: '1.0', lab_id: 'copperline', principal_id: identity.principalId,
          role: 'operator', defender_mode: 'manual',
        });
        const observation = await store.ingest(connector, invoice('org-a', 18200));
        const opened = await client.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'identity-new-open', evidence_ref: observation.ref },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const snapshot = opened.json();
        assert.equal(snapshot.owner, identity.principalId);
        await client.close();
      });

      await t.test('returning Zoltra account signs in without duplicating the analyst and keeps attribution', async () => {
        const identity = (await route.identities()).find((item) => item.subject === newUser.subject);
        assert.ok(identity);
        const membershipsBefore = await membershipCount();
        const { response } = await signIn(route, provider, { ...newUser, email: 'renamed.analyst@zoltra.test' });
        assert.equal(response.statusCode, 303);
        assert.equal(response.headers.location, '/shift');
        const session = cookieValue(response, 'ares_session');
        assert.ok(session);
        const actor = await route.resolveActor(`ares_session=${session}`);
        assert.deepEqual(actor, { labId: 'copperline', principalId: identity.principalId, role: 'operator' });
        assert.equal((await route.identities()).filter((item) => item.subject === newUser.subject).length, 1);
        assert.equal((await route.identities()).find((item) => item.subject === newUser.subject)?.email, 'renamed.analyst@zoltra.test');
        assert.equal(await membershipCount(identity.principalId), 1);
        assert.equal(await membershipCount(), membershipsBefore);

        // The case opened before this login still names the same analyst.
        const client = actorClient(actor!);
        const { rows: [caseRow] } = await pool.query<{ case_id: string; owner: string }>(
          `SELECT case_id::text AS case_id, owner FROM cases WHERE lab_id='copperline' AND owner=$1`,
          [identity.principalId]);
        assert.ok(caseRow);
        const read = await client.inject(`/api/v1/cases/${caseRow.case_id}`);
        assert.equal(read.statusCode, 200);
        const body = read.json();
        assert.equal(body.case.owner, identity.principalId);
        assert.equal(body.changes[0].principal_id, identity.principalId);
        await client.close();
      });

      await t.test('invalid callbacks never create a session, identity or membership', async () => {
        const identitiesBefore = (await route.identities()).length;
        const membershipsBefore = await membershipCount();
        const unknown = {
          subject: 'zoltra-user-invalid-0001', email: 'invalid@zoltra.test', email_verified: true,
        };
        const started = await begin(route);
        const rejected = async (response: Injected, status: number, error: string) => {
          assert.equal(response.statusCode, status, response.body);
          assert.deepEqual(response.json(), { error });
          assert.equal(cookieValue(response, 'ares_session'), null);
          assert.equal(response.headers.location, undefined);
        };

        const missingCode = await route.inject({
          method: 'GET', url: `/auth/callback?state=${encodeURIComponent(started.state)}`,
          headers: { cookie: started.cookie },
        });
        await rejected(missingCode, 400, 'invalid_callback');

        const wrongState = await route.inject({
          method: 'GET',
          url: `/auth/callback?code=${encodeURIComponent(provider.issueCode(unknown, REDIRECT_URI))}&state=wrong-state`,
          headers: { cookie: started.cookie },
        });
        await rejected(wrongState, 400, 'invalid_callback');

        const missingCookie = await route.inject({
          method: 'GET',
          url: `/auth/callback?code=${encodeURIComponent(provider.issueCode(unknown, REDIRECT_URI))}&state=${encodeURIComponent(started.state)}`,
        });
        await rejected(missingCookie, 400, 'invalid_callback');

        const providerError = await route.inject({
          method: 'GET',
          url: `/auth/callback?error=access_denied&state=${encodeURIComponent(started.state)}`,
          headers: { cookie: started.cookie },
        });
        await rejected(providerError, 400, 'invalid_callback');

        const expired = await signIn(route, provider, {
          subject: 'zoltra-user-expired-code', email: 'expired@zoltra.test', email_verified: true,
        }, { codeTtlMs: -1 });
        await rejected(expired.response, 401, 'invalid_callback');

        const unverified = await signIn(route, provider, {
          subject: 'zoltra-user-unverified', email: 'unverified@zoltra.test', email_verified: false,
        });
        await rejected(unverified.response, 403, 'email_unverified');

        assert.equal((await route.identities()).length, identitiesBefore);
        assert.equal(await membershipCount(), membershipsBefore);
        assert.equal((await route.inject({ method: 'GET', url: '/api/v1/session' })).statusCode, 401);

        // A code and state succeed once; neither can be replayed.
        const replayStart = await begin(route);
        const replayCode = provider.issueCode(unknown, REDIRECT_URI);
        const replayUrl = `/auth/callback?code=${encodeURIComponent(replayCode)}&state=${encodeURIComponent(replayStart.state)}`;
        const accepted = await route.inject({
          method: 'GET', url: replayUrl, headers: { cookie: replayStart.cookie },
        });
        assert.equal(accepted.statusCode, 303, accepted.body);
        await rejected(await route.inject({
          method: 'GET', url: replayUrl, headers: { cookie: replayStart.cookie },
        }), 400, 'invalid_callback');
        const freshStart = await begin(route);
        await rejected(await route.inject({
          method: 'GET',
          url: `/auth/callback?code=${encodeURIComponent(replayCode)}&state=${encodeURIComponent(freshStart.state)}`,
          headers: { cookie: freshStart.cookie },
        }), 401, 'invalid_callback');
        const replayed = (await route.identities()).filter((item) => item.subject === unknown.subject);
        assert.equal(replayed.length, 1);
        assert.ok(replayed[0]);
        assert.equal(await membershipCount(replayed[0].principalId), 1);
      });

      await t.test('deep link return is same-origin only and defaults to Shift', async () => {
        const deep = await signIn(route, provider, newUser, { returnTo: '/cases/abc?tab=evidence' });
        assert.equal(deep.response.statusCode, 303);
        assert.equal(deep.response.headers.location, '/cases/abc?tab=evidence');

        const defaults = [undefined, 'https://evil.example/take', '//evil.example/take', '/auth/start'];
        for (const returnTo of defaults) {
          const result = await signIn(route, provider, newUser, { returnTo });
          assert.equal(result.response.statusCode, 303, String(returnTo));
          assert.equal(result.response.headers.location, '/shift', String(returnTo));
        }
      });

      await t.test('local role stays authoritative and a viewer cannot write through a valid session', async () => {
        await route.seedLocalIdentity('zoltra-existing-viewer', 'viewer@zoltra.test', 'viewer');
        const result = await signIn(route, provider, {
          subject: 'zoltra-existing-viewer', email: 'viewer@zoltra.test', email_verified: true,
        });
        assert.equal(result.response.statusCode, 303);
        const session = cookieValue(result.response, 'ares_session');
        assert.ok(session);
        const actor = await route.resolveActor(`ares_session=${session}`);
        assert.deepEqual(actor, { labId: 'copperline', principalId: 'viewer', role: 'viewer' });
        const { rows: [viewerRow] } = await pool.query<{ role: string }>(
          `SELECT role FROM memberships WHERE lab_id='copperline' AND principal_id='viewer'`);
        assert.equal(viewerRow?.role, 'viewer');

        const observation = await store.ingest(connector, nativeInvoice('org-a', 18201, 'ticket-viewer-1'));
        const client = actorClient(actor!);
        assert.equal((await client.inject('/api/v1/me')).statusCode, 200);
        const write = await client.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'viewer-open', evidence_ref: observation.ref },
        });
        assert.equal(write.statusCode, 403, write.body);
        assert.deepEqual(write.json(), { error: 'membership_required' });
        await client.close();
      });

      await t.test('a session is bound to its lab; a foreign case is not readable', async () => {
        const outsider = manualApi(store, { labId: 'other-lab', principalId: 'outsider' });
        const foreignObservation = await store.ingest(
          { labId: 'other-lab', connectorId: 'stub' }, nativeInvoice('org-a', 18202, 'ticket-other-1'));
        const opened = await outsider.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'other-lab-open', evidence_ref: foreignObservation.ref },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const foreignCase = opened.json().case_id as string;
        await outsider.close();

        const { response } = await signIn(route, provider, newUser);
        const session = cookieValue(response, 'ares_session');
        const actor = await route.resolveActor(`ares_session=${session}`);
        assert.equal(actor?.labId, 'copperline');
        const client = actorClient(actor!);
        const denied = await client.inject(`/api/v1/cases/${foreignCase}`);
        assert.equal(denied.statusCode, 404);
        assert.deepEqual(denied.json(), { error: 'case_not_found' });
        await client.close();
      });

      await t.test('local revocation ends the live session, keeps attribution and never restores access', async () => {
        const revokedUser = {
          subject: 'zoltra-user-revoked-0001', email: 'revoked@zoltra.test', email_verified: true,
        };
        const first = await signIn(route, provider, revokedUser);
        assert.equal(first.response.statusCode, 303);
        const session = cookieValue(first.response, 'ares_session');
        assert.ok(session);
        const identity = (await route.identities()).find((item) => item.subject === revokedUser.subject);
        assert.ok(identity);
        assert.equal(await membershipCount(identity.principalId), 1);
        const actor = await route.resolveActor(`ares_session=${session}`);
        assert.ok(actor);

        // The member owns a real case before revocation; revoking must still work
        // and must not delete or reassign ownership or audit attribution.
        const ownedClient = actorClient(actor);
        const ownedObservation = await store.ingest(connector, nativeInvoice('org-a', 18203, 'ticket-revoked-1'));
        const opened = await ownedClient.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'identity-revoked-open', evidence_ref: ownedObservation.ref },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const ownedCaseId = opened.json().case_id as string;
        await ownedClient.close();

        await route.revokeLocalMembership(identity.principalId);
        assert.equal(await membershipCount(identity.principalId), 0);
        const { rows: [revokedRow] } = await pool.query<{ role: string; revoked_at: Date | null }>(
          `SELECT role, revoked_at FROM memberships WHERE lab_id='copperline' AND principal_id=$1`,
          [identity.principalId]);
        assert.equal(revokedRow?.role, 'operator');
        assert.ok(revokedRow?.revoked_at, 'membership row is kept and marked revoked');
        const live = await route.inject({
          method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${session}` },
        });
        assert.equal(live.statusCode, 401);
        assert.deepEqual(live.json(), { error: 'no_session' });
        assert.equal(await route.resolveActor(`ares_session=${session}`), null);

        // The next write is refused even with the previously resolved actor.
        const staleClient = actorClient(actor);
        const nextObservation = await store.ingest(connector, nativeInvoice('org-a', 18204, 'ticket-revoked-2'));
        const blockedWrite = await staleClient.inject({
          method: 'POST', url: `/api/v1/cases/${ownedCaseId}/changes`,
          payload: {
            v: '1.0', request_id: 'identity-revoked-write', kind: 'resolve',
            expected_revision: 0, disposition: 'routine_dispute',
            reason: 'Dispute recorded; revoking the membership must block this write.',
          },
        });
        assert.equal(blockedWrite.statusCode, 403, blockedWrite.body);
        assert.deepEqual(blockedWrite.json(), { error: 'membership_required' });
        const blockedOpen = await staleClient.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'identity-revoked-open-2', evidence_ref: nextObservation.ref },
        });
        assert.equal(blockedOpen.statusCode, 403, blockedOpen.body);
        assert.deepEqual(blockedOpen.json(), { error: 'membership_required' });
        await staleClient.close();

        const again = await signIn(route, provider, revokedUser);
        assert.equal(again.response.statusCode, 403);
        assert.deepEqual(again.response.json(), { error: 'identity_revoked' });
        assert.equal(cookieValue(again.response, 'ares_session'), null);
        assert.equal(await membershipCount(identity.principalId), 0);
        assert.equal((await route.identities()).filter((item) => item.subject === revokedUser.subject).length, 1);
        assert.equal(await route.resolveActor(`ares_session=${session}`), null);

        const { rows: [caseRow] } = await pool.query<{ owner: string; status: string; revision: number }>(
          'SELECT owner, status, revision FROM cases WHERE lab_id=$1 AND case_id::text=$2',
          ['copperline', ownedCaseId]);
        assert.deepEqual(caseRow, { owner: identity.principalId, status: 'open', revision: 0 });
      });

      await t.test('session expiry and sign-out end access', async () => {
        const result = await signIn(route, provider, newUser);
        const session = cookieValue(result.response, 'ares_session');
        assert.ok(session);
        const out = await route.inject({
          method: 'POST', url: '/auth/sign-out', headers: { cookie: `ares_session=${session}` },
        });
        assert.equal(out.statusCode, 303);
        assert.equal(out.headers.location, '/explore');
        assert.match(setCookies(out).join(';'), /ares_session=;.*Max-Age=0/);
        assert.equal(await route.resolveActor(`ares_session=${session}`), null);

        const fresh = await signIn(route, provider, newUser);
        const freshSession = cookieValue(fresh.response, 'ares_session');
        assert.ok(freshSession);
        assert.ok(await route.resolveActor(`ares_session=${freshSession}`));
        now += 28_800_000 + 1;
        assert.equal(await route.resolveActor(`ares_session=${freshSession}`), null);
        const expired = await route.inject({
          method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${freshSession}` },
        });
        assert.equal(expired.statusCode, 401);
      });
    } finally {
      await route.close();
    }
  });
});

test('a subject bound to another lab is refused before email update or session issuance', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const route = createIdentityRoute({
      pool, provider, labId: 'copperline', redirectUri: REDIRECT_URI,
      sessionSecret: 'focused-signed-session-secret-for-foreign-binding-test',
    });
    try {
      await pool.query(`
        INSERT INTO memberships (lab_id, principal_id, role) VALUES ('other-lab','foreign-analyst','operator');
        INSERT INTO identity_bindings (subject, email, principal_id, lab_id)
        VALUES ('zoltra-foreign-subject', 'old-foreign@zoltra.test', 'foreign-analyst', 'other-lab')`);
      const started = await begin(route);
      const code = provider.issueCode({
        subject: 'zoltra-foreign-subject', email: 'attempted-new@zoltra.test', email_verified: true,
      }, REDIRECT_URI);
      const response = await route.inject({
        method: 'GET',
        url: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(started.state)}`,
        headers: { cookie: started.cookie },
      });
      assert.equal(response.statusCode, 403, response.body);
      assert.deepEqual(response.json(), { error: 'identity_foreign_lab' });
      assert.equal(cookieValue(response, 'ares_session'), null);
      assert.equal(response.headers.location, undefined);
      const { rows: [binding] } = await pool.query<{ email: string; lab_id: string; principal_id: string }>(
        `SELECT email, lab_id, principal_id FROM identity_bindings WHERE subject='zoltra-foreign-subject'`);
      assert.deepEqual(binding, {
        email: 'old-foreign@zoltra.test', lab_id: 'other-lab', principal_id: 'foreign-analyst',
      });
      const { rows: members } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memberships WHERE lab_id='copperline'`);
      assert.equal(members[0]?.n, 3, 'no new copperline membership is created');
    } finally {
      await route.close();
    }
  });
});

test('core migrations 20, 21 and 22 upgrade a version-1 legacy database in place and keep membership revocation working', async () => {
  await disposableRawCluster(async (pool) => {
    await applyLegacyCoreSchema(pool, 1);
    const legacyColumn = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name='memberships' AND column_name='revoked_at'`);
    assert.equal(legacyColumn.rowCount, 0, 'old schema has no revoked_at before migrate');
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }]);

    const legacyRef = '11111111-1111-4111-8111-111111111111';
    const legacyCaseId = '22222222-2222-4222-8222-222222222222';
    const legacyRecord = invoice('org-a', 18200);
    await pool.query(`
      INSERT INTO labs VALUES ('copperline');
      INSERT INTO memberships (lab_id, principal_id, role) VALUES
        ('copperline','analyst','operator'), ('copperline','viewer','viewer'), ('copperline','admin','owner');
      INSERT INTO connector_scopes VALUES ('copperline','stub','org-a','billing');
    `);
    await pool.query(`
      INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record)
      VALUES ('copperline',$1,'org-a','billing',$2,'INV-0042',$3::jsonb)`,
    [legacyRef, legacyRecord.native_id, JSON.stringify(legacyRecord)]);
    await pool.query(`
      INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
      VALUES ('copperline',$1,'org-a','billing','INV-0042',$2,'analyst',0,'open')`,
    [legacyCaseId, legacyRef]);

    await migrate(pool);
    await migrate(pool);
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }]);
    const upgradedColumn = await pool.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_schema='public' AND table_name='memberships' AND column_name='revoked_at'`);
    assert.deepEqual(upgradedColumn.rows, [{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
    const bindingColumns = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema='public' AND table_name='identity_bindings' ORDER BY ordinal_position`);
    assert.deepEqual(bindingColumns.rows, [
      { column_name: 'subject', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'email', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'principal_id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'lab_id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'revoked_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]);
    const sessionColumns = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema='public' AND table_name='hosted_sessions' ORDER BY ordinal_position`);
    assert.deepEqual(sessionColumns.rows, [
      { column_name: 'session_key', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'lab_id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'principal_id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'provider_session_id', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'expires_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'revoked_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]);

    const analyst = { labId: 'copperline', principalId: 'analyst' };
    const store = new Store(pool);
    const api = manualApi(store, analyst);
    try {
      const me = await api.inject({ method: 'GET', url: '/api/v1/me' });
      assert.equal(me.statusCode, 200, me.body);
      assert.equal(me.json().role, 'operator');
      const existing = await api.inject({ method: 'GET', url: `/api/v1/cases/${legacyCaseId}` });
      assert.equal(existing.statusCode, 200, existing.body);
      assert.equal(existing.json().case.owner, 'analyst');
      const { rows: [memberRow] } = await pool.query<{ revoked_at: Date | null }>(
        `SELECT revoked_at FROM memberships WHERE lab_id='copperline' AND principal_id='analyst'`);
      assert.equal(memberRow?.revoked_at, null);

      const nextObservation = await store.ingest(connector, {
        ...invoice('org-a', 18201), native_id: 'ticket-upgrade-43',
      });
      const opened = await api.inject({
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'upgrade-20-open', evidence_ref: nextObservation.ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const openedCaseId = opened.json().case_id as string;

      await pool.query(
        `UPDATE memberships SET revoked_at = clock_timestamp() WHERE lab_id='copperline' AND principal_id='analyst'`);
      const blockedWrite = await api.inject({
        method: 'POST', url: `/api/v1/cases/${openedCaseId}/changes`,
        payload: {
          v: '1.0', request_id: 'upgrade-20-write', kind: 'resolve', expected_revision: 0,
          disposition: 'routine_dispute',
          reason: 'Revoked member must be refused after the in-place upgrade.',
        },
      });
      assert.equal(blockedWrite.statusCode, 403, blockedWrite.body);
      assert.deepEqual(blockedWrite.json(), { error: 'membership_required' });
      const blockedMe = await api.inject({ method: 'GET', url: '/api/v1/me' });
      assert.equal(blockedMe.statusCode, 403, blockedMe.body);
      assert.deepEqual(blockedMe.json(), { error: 'membership_required' });
      const { rows: [owned] } = await pool.query<{ owner: string }>(
        'SELECT owner FROM cases WHERE lab_id=$1 AND case_id::text=$2', ['copperline', openedCaseId]);
      assert.equal(owned?.owner, 'analyst');
    } finally {
      await api.close();
    }
  });
});

function expectedPrincipal(subject: string): string {
  return `analyst-${createHash('sha256').update(subject).digest('hex').slice(0, 16)}`;
}

test('identity bindings persist across restarts, keep revocations blocked and write new binding and membership atomically', async (t) => {
  await disposableLab(async (_store, pool) => {
    const nowMs = () => Date.parse('2026-12-22T20:00:00.000Z');
    const provider = new FixtureAuthKitProvider({ nowMs });
    const makeRoute = () => createIdentityRoute({
      pool, provider, labId: 'copperline', redirectUri: REDIRECT_URI, nowMs,
    });
    const bindingRows = async (subject: string) =>
      (await pool.query<{
        subject: string; email: string; principal_id: string; lab_id: string; revoked_at: Date | null;
      }>(
        'SELECT subject, email, principal_id, lab_id, revoked_at FROM identity_bindings WHERE subject=$1',
        [subject])).rows;
    const membershipRows = async (principalId: string) =>
      (await pool.query<{ role: string; revoked_at: Date | null }>(
        'SELECT role, revoked_at FROM memberships WHERE lab_id=$1 AND principal_id=$2',
        ['copperline', principalId])).rows;

    const user = {
      subject: 'zoltra-restart-user-0001', email: 'restart.analyst@zoltra.test', email_verified: true,
    };
    const route1 = makeRoute();
    let principalId: string;
    try {
      const first = await signIn(route1, provider, user);
      assert.equal(first.response.statusCode, 303, first.response.body);
      const identity = (await route1.identities()).find((item) => item.subject === user.subject);
      assert.ok(identity);
      principalId = identity.principalId;
      assert.equal(identity.labId, 'copperline');
      assert.equal(identity.createdAt, new Date(nowMs()).toISOString());
      assert.deepEqual(await bindingRows(user.subject), [{
        subject: user.subject, email: user.email, principal_id: principalId, lab_id: 'copperline', revoked_at: null,
      }]);
    } finally {
      await route1.close();
    }

    const route2 = makeRoute();
    try {
      const returning = await signIn(route2, provider, { ...user, email: 'restart.renamed@zoltra.test' });
      assert.equal(returning.response.statusCode, 303, returning.response.body);
      const session = cookieValue(returning.response, 'ares_session');
      assert.ok(session);
      const actor = await route2.resolveActor(`ares_session=${session}`);
      assert.deepEqual(actor, { labId: 'copperline', principalId, role: 'operator' });
      const identities = await route2.identities();
      assert.equal(identities.filter((item) => item.subject === user.subject).length, 1);
      assert.equal(identities.find((item) => item.subject === user.subject)?.email, 'restart.renamed@zoltra.test');
      assert.equal((await membershipRows(principalId)).length, 1);
      assert.equal((await bindingRows(user.subject)).length, 1, 'returning login updates the binding instead of adding one');

      await route2.revokeLocalMembership(principalId);
      const [revokedBinding] = await bindingRows(user.subject);
      assert.ok(revokedBinding?.revoked_at, 'revocation is stamped on the persisted binding');
    } finally {
      await route2.close();
    }

    const route3 = makeRoute();
    try {
      const blocked = await signIn(route3, provider, user);
      assert.equal(blocked.response.statusCode, 403, blocked.response.body);
      assert.deepEqual(blocked.response.json(), { error: 'identity_revoked' });
      assert.equal(cookieValue(blocked.response, 'ares_session'), null);
      assert.equal((await route3.identities()).filter((item) => item.subject === user.subject).length, 1);

      // A seeded subject is persisted and stays blocked after revocation and another restart.
      const seeded = await route3.seedLocalIdentity(
        'zoltra-seeded-admin', 'seeded.admin@zoltra.test', 'admin');
      assert.deepEqual(seeded, {
        subject: 'zoltra-seeded-admin', email: 'seeded.admin@zoltra.test', principalId: 'admin',
        labId: 'copperline', createdAt: new Date(nowMs()).toISOString(), revokedAt: null,
      });
      assert.equal((await bindingRows('zoltra-seeded-admin')).length, 1);
      const seededSignIn = await signIn(route3, provider, {
        subject: 'zoltra-seeded-admin', email: 'seeded.admin@zoltra.test', email_verified: true,
      });
      assert.equal(seededSignIn.response.statusCode, 303, seededSignIn.response.body);
      const seededSession = cookieValue(seededSignIn.response, 'ares_session');
      assert.ok(seededSession);
      assert.deepEqual(await route3.resolveActor(`ares_session=${seededSession}`),
        { labId: 'copperline', principalId: 'admin', role: 'owner' });
      await route3.revokeLocalMembership('admin');
    } finally {
      await route3.close();
    }

    const route4 = makeRoute();
    try {
      const seededBlocked = await signIn(route4, provider, {
        subject: 'zoltra-seeded-admin', email: 'seeded.admin@zoltra.test', email_verified: true,
      });
      assert.equal(seededBlocked.response.statusCode, 403, seededBlocked.response.body);
      assert.deepEqual(seededBlocked.response.json(), { error: 'identity_revoked' });
      assert.equal(cookieValue(seededBlocked.response, 'ares_session'), null);
      assert.equal((await route4.identities()).filter((item) => item.subject === 'zoltra-seeded-admin').length, 1);

      // A new binding and its membership are one transaction: a failed binding insert leaves no membership.
      const atomicUser = {
        subject: 'zoltra-atomic-0001', email: 'atomic.analyst@zoltra.test', email_verified: true,
      };
      const atomicPrincipal = expectedPrincipal(atomicUser.subject);
      await pool.query(`CREATE FUNCTION reject_identity_binding() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'forced identity binding failure'; END; $$ LANGUAGE plpgsql`);
      await pool.query(`CREATE TRIGGER reject_identity_binding_trigger BEFORE INSERT ON identity_bindings
        FOR EACH ROW WHEN (NEW.subject = 'zoltra-atomic-0001') EXECUTE FUNCTION reject_identity_binding()`);
      try {
        const failed = await signIn(route4, provider, atomicUser);
        assert.equal(failed.response.statusCode, 500);
        assert.equal(cookieValue(failed.response, 'ares_session'), null);
        assert.deepEqual(await membershipRows(atomicPrincipal), [],
          'membership insert rolled back with the failed binding');
        assert.deepEqual(await bindingRows(atomicUser.subject), []);
      } finally {
        await pool.query('DROP TRIGGER IF EXISTS reject_identity_binding_trigger ON identity_bindings');
        await pool.query('DROP FUNCTION IF EXISTS reject_identity_binding()');
      }
      const retried = await signIn(route4, provider, atomicUser);
      assert.equal(retried.response.statusCode, 303, retried.response.body);
      assert.equal((await membershipRows(atomicPrincipal)).length, 1);
      assert.equal((await bindingRows(atomicUser.subject)).length, 1);

      // Existing membership rows for a computed principal still block a second binding.
      const conflictUser = {
        subject: 'zoltra-conflict-0001', email: 'conflict@zoltra.test', email_verified: true,
      };
      const conflictPrincipal = expectedPrincipal(conflictUser.subject);
      await pool.query(
        `INSERT INTO memberships (lab_id, principal_id, role) VALUES ('copperline', $1, 'operator')`,
        [conflictPrincipal]);
      const conflict = await signIn(route4, provider, conflictUser);
      assert.equal(conflict.response.statusCode, 409, conflict.response.body);
      assert.deepEqual(conflict.response.json(), { error: 'principal_conflict' });
      assert.deepEqual(await bindingRows(conflictUser.subject), []);

      const revokedComputedUser = {
        subject: 'zoltra-revoked-computed-0001', email: 'revoked.computed@zoltra.test', email_verified: true,
      };
      const revokedComputedPrincipal = expectedPrincipal(revokedComputedUser.subject);
      await pool.query(
        `INSERT INTO memberships (lab_id, principal_id, role, revoked_at)
         VALUES ('copperline', $1, 'operator', $2)`,
        [revokedComputedPrincipal, new Date(nowMs()).toISOString()]);
      const revokedComputed = await signIn(route4, provider, revokedComputedUser);
      assert.equal(revokedComputed.response.statusCode, 403, revokedComputed.response.body);
      assert.deepEqual(revokedComputed.response.json(), { error: 'identity_revoked' });
      assert.deepEqual(await bindingRows(revokedComputedUser.subject), []);
    } finally {
      await route4.close();
    }
  });
});

test('signed hosted sessions are lab-bound and revoked server-side per session across a restart', async () => {
  await disposableLab(async (_store, pool) => {
    const now = Date.parse('2026-12-22T21:00:00.000Z');
    const nowMs = () => now;
    const secret = 'focused-signed-session-secret-at-least-thirty-two-bytes';
    const provider = new FixtureAuthKitProvider({ nowMs });
    const makeRoute = (labId = 'copperline') => createIdentityRoute({
      pool, provider, labId, redirectUri: REDIRECT_URI, nowMs, sessionSecret: secret,
    });
    const user = { subject: 'zoltra-signed-0001', email: 'signed.analyst@zoltra.test', email_verified: true };
    const route = makeRoute();
    let firstSession: string;
    let secondSession: string;
    try {
      const first = await signIn(route, provider, user);
      assert.equal(first.response.statusCode, 303, first.response.body);
      firstSession = cookieValue(first.response, 'ares_session')!;
      assert.ok(firstSession);
      const second = await signIn(route, provider, user);
      assert.equal(second.response.statusCode, 303, second.response.body);
      secondSession = cookieValue(second.response, 'ares_session')!;
      assert.ok(secondSession);
      assert.notEqual(firstSession, secondSession);
      assert.ok(await route.resolveActor(`ares_session=${firstSession}`));
      assert.ok(await route.resolveActor(`ares_session=${secondSession}`));
      const rows = await pool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM hosted_sessions WHERE lab_id=$1', ['copperline']);
      assert.equal(rows.rowCount, 2);
      assert.equal(rows.rows.every((row) => row.revoked_at === null), true);

      // Sign-out revokes only the specific session named by that cookie.
      const out = await route.inject({
        method: 'POST', url: '/auth/sign-out', headers: { cookie: `ares_session=${firstSession}` },
      });
      assert.equal(out.statusCode, 303);
      assert.equal(await route.resolveActor(`ares_session=${firstSession}`), null);
      assert.ok(await route.resolveActor(`ares_session=${secondSession}`));
    } finally {
      await route.close();
    }

    // A fresh route on the same database still refuses the replayed old cookie
    // while the separate valid session stays usable.
    const reopened = makeRoute();
    try {
      assert.equal(await reopened.resolveActor(`ares_session=${firstSession}`), null);
      const denied = await reopened.inject({
        method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${firstSession}` },
      });
      assert.equal(denied.statusCode, 401);
      assert.deepEqual(denied.json(), { error: 'no_session' });
      const stillValid = await reopened.resolveActor(`ares_session=${secondSession}`);
      assert.ok(stillValid);
      assert.match(stillValid!.principalId, /^analyst-[0-9a-f]{16}$/);
      const swapped = await reopened.inject({
        method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${secondSession}` },
      });
      assert.equal(swapped.statusCode, 200);

      const logout = await reopened.inject({
        method: 'GET', url: '/auth/logout', headers: { cookie: `ares_session=${secondSession}` },
      });
      assert.equal(logout.statusCode, 303);
      assert.equal(await reopened.resolveActor(`ares_session=${secondSession}`), null);

      // A session issued for another lab is not accepted by this lab's route.
      await pool.query(
        `INSERT INTO memberships (lab_id, principal_id, role) VALUES ('other-lab','other-analyst','operator')`);
      await pool.query(`
        INSERT INTO identity_bindings (subject, email, principal_id, lab_id)
        VALUES ('zoltra-other-signed', 'other.signed@zoltra.test', 'other-analyst', 'other-lab')`);
      const otherRoute = makeRoute('other-lab');
      try {
        const foreign = await signIn(otherRoute, provider, {
          subject: 'zoltra-other-signed', email: 'other.signed@zoltra.test', email_verified: true,
        });
        assert.equal(foreign.response.statusCode, 303, foreign.response.body);
        const foreignSession = cookieValue(foreign.response, 'ares_session')!;
        assert.ok(await otherRoute.resolveActor(`ares_session=${foreignSession}`));
        assert.equal(await reopened.resolveActor(`ares_session=${foreignSession}`), null);
        const deniedForeign = await reopened.inject({
          method: 'GET', url: '/api/v1/session', headers: { cookie: `ares_session=${foreignSession}` },
        });
        assert.equal(deniedForeign.statusCode, 401);
      } finally {
        await otherRoute.close();
      }

      // Membership revocation also stamps the member's live session rows.
      const third = await signIn(reopened, provider, user);
      assert.equal(third.response.statusCode, 303, third.response.body);
      const thirdSession = cookieValue(third.response, 'ares_session')!;
      const thirdActor = await reopened.resolveActor(`ares_session=${thirdSession}`);
      assert.ok(thirdActor);
      await reopened.revokeLocalMembership(thirdActor!.principalId);
      assert.equal(await reopened.resolveActor(`ares_session=${thirdSession}`), null);
      const { rows: [stamped] } = await pool.query<{ revoked_at: Date | null }>(
        `SELECT revoked_at FROM hosted_sessions WHERE lab_id='copperline' AND principal_id=$1`,
        [thirdActor!.principalId]);
      assert.ok(stamped?.revoked_at);
    } finally {
      await reopened.close();
    }
  });
});
