import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { CaseExistsConflict, CaseSnapshot } from '../../packages/contracts/v1.js';
import {
  FixtureAuthKitProvider, WorkOsAuthKitProvider, type VerifiedZoltraUser,
} from '../../apps/api/identity-route.js';
import {
  applyHostedMigrations, createHostedApp, HOSTED_CSP, HOSTED_LAB, workosLogoutTarget,
} from '../../apps/api/hosted.js';
import { disposableLab } from '../../apps/api/synthetic.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-test-session-secret-at-least-thirty-two-bytes';
const STATIC_DIR = new URL('../../../apps/explorer/', import.meta.url);
const WEB_HOSTED_DIR = new URL('../../../apps/web-hosted/', import.meta.url);

type Injected = Awaited<ReturnType<Awaited<ReturnType<typeof createHostedApp>>['inject']>>;

function setCookies(response: Injected): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieValue(response: Injected, name: string): string | null {
  for (const header of setCookies(response)) {
    const first = header.split(';')[0] ?? '';
    const index = first.indexOf('=');
    if (index > 0 && first.slice(0, index).trim() === name) return first.slice(index + 1).trim();
  }
  return null;
}

function cookieFor(response: Injected, name: string): string | null {
  const value = cookieValue(response, name);
  return value ? `${name}=${value}` : null;
}

async function signIn(
  hosted: Awaited<ReturnType<typeof createHostedApp>>,
  provider: FixtureAuthKitProvider,
  user: VerifiedZoltraUser,
): Promise<{ response: Injected; cookie: string }> {
  const started = await hosted.inject({ method: 'GET', url: '/auth/start?return_to=/shift' });
  assert.equal(started.statusCode, 302, started.body);
  const state = new URL(String(started.headers.location)).searchParams.get('state');
  assert.ok(state);
  const stateCookie = cookieFor(started, 'ares_auth_state');
  assert.ok(stateCookie);
  const code = provider.issueCode(user, REDIRECT_URI);
  const response = await hosted.inject({
    method: 'GET',
    url: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    headers: { cookie: stateCookie },
  });
  const session = response.statusCode === 303 ? cookieFor(response, 'ares_session') : null;
  return { response, cookie: session ?? '' };
}

async function claimFirstObservation(
  hosted: Awaited<ReturnType<typeof createHostedApp>>, cookie: string, requestId: string,
): Promise<{ caseId: string; observationRef: string }> {
  const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie } });
  assert.equal(shift.statusCode, 200, shift.body);
  const body = shift.json<{ unclaimed: Array<{ ref: string; native_invoice_id: string }> }>();
  const target = body.unclaimed.find((item) => item.native_invoice_id === 'PI-HOSTED-0001') ?? body.unclaimed[0];
  assert.ok(target);
  const opened = await hosted.inject({
    method: 'POST', url: '/api/v1/cases', headers: { cookie },
    payload: { v: '1.0', request_id: requestId, evidence_ref: target.ref },
  });
  assert.equal(opened.statusCode, 201, opened.body);
  return { caseId: opened.json<{ case_id: string }>().case_id, observationRef: target.ref };
}

test('P11 hosted console and API: real accounts, roles, labels and anonymous isolation', async (t) => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB,
    });
    try {
      await t.test('migrations 1 through 25 and core tables are present', async () => {
        const versions = (await pool.query<{ version: number }>(
          'SELECT version FROM schema_migrations ORDER BY version')).rows.map((row) => row.version);
        assert.deepEqual(versions, Array.from({ length: 25 }, (_, index) => index + 1));
        const tables = (await pool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema='public'`)).rows
          .map((row) => row.table_name);
        for (const table of ['hosted_profiles', 'hosted_views', 'identity_bindings', 'hosted_sessions', 'cases', 'observations']) {
          assert.ok(tables.includes(table), `missing ${table}`);
        }
      });

      await t.test('anonymous callers see only the frozen explorer and no hosted write or read', async () => {
        for (const [method, url] of [
          ['GET', '/api/v1/me'], ['GET', '/api/v1/shift'], ['GET', '/api/v1/queue'],
          ['GET', '/api/v1/search'], ['GET', '/api/v1/members'], ['GET', '/api/v1/views'],
          ['PATCH', '/api/v1/me'], ['POST', '/api/v1/cases'], ['POST', '/api/v1/views'],
          ['POST', '/api/v1/members/viewer/role'],
        ] as const) {
          const response = await hosted.inject({
            method, url, ...(method === 'GET' ? {} : { payload: { display_name: 'Nobody' } }),
          });
          assert.equal(response.statusCode, 401, `${method} ${url}`);
          assert.deepEqual(response.json(), { error: 'no_session' });
          assert.equal(response.headers['set-cookie'], undefined);
        }
        const page = await hosted.inject({ method: 'GET', url: '/shift' });
        assert.equal(page.statusCode, 200);
        assert.equal(page.headers['content-security-policy'], HOSTED_CSP);
        assert.equal(page.headers['set-cookie'], undefined);
        const html = page.body;
        assert.match(html, /src="console\.js"/);
        assert.match(html, /href="console\.css"/);
        assert.equal(html.includes('fixture.js'), false);
        assert.equal(html.includes('manual-client.js'), false);
        assert.equal(html.includes('PI-HOSTED'), false);
        assert.equal(html.includes('analyst'), false);
        // The page may load fonts only from this origin, and only these files exist.
        for (const font of ['hanken-grotesk', 'inter', 'jetbrains-mono']) {
          const file = await hosted.inject({ method: 'GET', url: `/fonts/${font}.woff2` });
          assert.equal(file.statusCode, 200, font);
          assert.equal(file.headers['content-type'], 'font/woff2');
          assert.equal(file.rawPayload.subarray(0, 4).toString('latin1'), 'wOF2');
        }
        for (const url of ['/fonts/OFL.txt', '/fonts/', '/fonts/..%2fconsole.js', '/fonts/other.woff2']) {
          assert.notEqual((await hosted.inject({ method: 'GET', url })).statusCode, 200, url);
        }
        const script = await hosted.inject({ method: 'GET', url: '/console.js' });
        assert.equal(script.statusCode, 200);
        assert.equal(String(script.headers['content-security-policy']), HOSTED_CSP);
        assert.equal(script.body.includes('createFixtureStore'), false);
        assert.equal(script.body.includes('ARES_FIXTURE'), false);
        assert.equal(script.body.includes("api('/api/v1/me')"), true);
        // Every function declared in the console script must have a unique
        // name; a duplicate declaration silently shadows the renderer.
        const declared = [...script.body.matchAll(/^(?:async )?function ([A-Za-z0-9_$]+)\(/gm)].map((m) => m[1]);
        assert.ok(declared.length > 20, 'console script functions not found');
        assert.equal(new Set(declared).size, declared.length,
          `duplicate console script function declaration: ${declared.join(',')}`);

        const explorer = await hosted.inject({ method: 'GET', url: '/explore' });
        assert.equal(explorer.statusCode, 200);
        assert.equal(explorer.headers['set-cookie'], undefined);
        assert.match(String(explorer.headers['content-security-policy']), /connect-src 'none'/);
        // Every file the explorer page loads is served here and copied into the hosted image.
        const image = await readFile(new URL('../../deploy/p11/Dockerfile.hosted', STATIC_DIR), 'utf8');
        const loaded = [...explorer.body.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)].map((match) => match[1]!);
        assert.deepEqual(loaded, ['styles.css', 'snapshot.js', 'app.js']);
        for (const file of loaded) {
          const asset = await hosted.inject({ method: 'GET', url: `/${file}` });
          assert.equal(asset.statusCode, 200, file);
          assert.equal(asset.body, await readFile(new URL(file, STATIC_DIR), 'utf8'), file);
          assert.equal(asset.headers['set-cookie'], undefined, file);
          assert.match(String(asset.headers['content-security-policy']), /connect-src 'none'/, file);
          assert.ok(image.includes(` apps/explorer/${file} `), `${file} in the hosted image`);
        }
        // Every core SQL migration must be copied into the hosted image too.
        const core = new URL('../../packages/core/', STATIC_DIR);
        const coreSql = (await readdir(core)).filter((name) => name.endsWith('.sql'));
        assert.ok(coreSql.includes('025-p06-defender-turn-findings.sql'));
        for (const file of coreSql) {
          assert.ok(image.includes(` packages/core/${file} `), `${file} in the hosted image`);
        }
        const showcase = await hosted.inject({ method: 'GET', url: '/showcase' });
        assert.equal(showcase.statusCode, 200);
        const committed = await readFile(new URL('snapshot.json', STATIC_DIR), 'utf8');
        assert.deepEqual(JSON.parse(showcase.body), JSON.parse(committed));
        assert.equal(showcase.headers['set-cookie'], undefined);
        assert.equal(showcase.body.includes('PI-HOSTED'), false);
        assert.equal(showcase.body.includes('analyst-'), false);
        assert.equal(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(showcase.body), false);
        assert.equal((await hosted.inject({
          method: 'POST', url: '/api/v1/lab/observations', payload: {},
        })).statusCode, 401);
        const missing = await hosted.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
        assert.equal(missing.statusCode, 401);

        // Read-only pages and the frozen bundle answer 405 (not 404) for
        // other methods, with Allow and the page CSP, and never a cookie.
        for (const [method, url] of [
          ['POST', '/explore'], ['PUT', '/explore'], ['DELETE', '/explore/'], ['POST', '/explore/'],
          ['POST', '/'], ['DELETE', '/shift'], ['POST', '/console.js'], ['POST', '/showcase'],
          ['POST', '/snapshot.js'],
        ] as const) {
          const denied = await hosted.inject({ method, url, payload: { x: 1 } });
          assert.equal(denied.statusCode, 405, `${method} ${url}`);
          assert.equal(denied.headers.allow, 'GET, HEAD', `${method} ${url} allow`);
          assert.equal(denied.headers['set-cookie'], undefined, `${method} ${url} cookie`);
          assert.ok(String(denied.headers['content-security-policy'] ?? '').includes("default-src 'self'"), `${method} ${url} csp`);
        }
      });

      await t.test('new Zoltra signup returns straight to Shift, binds one operator and survives a restart', async () => {
        const first: VerifiedZoltraUser = {
          subject: 'zoltra-h1-subject', email: 'rina.hosted@zoltra.test', email_verified: true,
          givenName: 'Rina', familyName: 'Kowalski',
        };
        const signed = await signIn(hosted, provider, first);
        assert.equal(signed.response.statusCode, 303, signed.response.body);
        assert.equal(signed.response.headers.location, '/shift');
        assert.ok(signed.cookie);
        const cookieHeaders = setCookies(signed.response);
        const sessionHeader = cookieHeaders.find((header) => header.startsWith('ares_session='));
        assert.ok(sessionHeader);
        assert.match(sessionHeader, /HttpOnly/);
        assert.match(sessionHeader, /Secure/);
        assert.match(sessionHeader, /SameSite=Lax/);
        assert.match(sessionHeader, /Path=\//);
        assert.equal(/Domain=/i.test(sessionHeader), false, 'session cookie stays host-only');
        assert.equal(new URL(String(signed.response.headers.location), 'https://ares.zoltra.io').pathname, '/shift');

        const me = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: signed.cookie } });
        assert.equal(me.statusCode, 200, me.body);
        const profile = me.json<{
          lab_id: string; principal_id: string; role: string; display_name: string; can_manage_membership: boolean; can_write: boolean;
        }>();
        assert.equal(profile.lab_id, 'copperline');
        assert.equal(profile.role, 'operator');
        assert.equal(profile.display_name, 'Rina K');
        assert.equal(profile.can_manage_membership, false);
        assert.equal(profile.can_write, true);
        assert.equal(me.body.includes('rina.hosted@zoltra.test'), false);
        assert.equal(me.body.includes('zoltra-h1-subject'), false);

        const claimed = await claimFirstObservation(hosted, signed.cookie, 'hosted-open-1');
        const caseRead = await hosted.inject({
          method: 'GET', url: `/api/v1/cases/${claimed.caseId}`, headers: { cookie: signed.cookie },
        });
        assert.equal(caseRead.statusCode, 200, caseRead.body);
        const readBody = caseRead.json<{
          case: { owner: string; status: string };
          owner_display_name: string;
          changes: Array<{ principal_id: string; principal_label: string }>;
        }>();
        assert.equal(readBody.case.owner, profile.principal_id);
        assert.equal(readBody.case.status, 'open');
        assert.equal(readBody.owner_display_name, 'Rina K');
        assert.equal(readBody.changes[0]?.principal_id, profile.principal_id);
        assert.equal(readBody.changes[0]?.principal_label, 'Rina K');

        // Session cookie is signed and validated against membership on every request.
        const tampered = signed.cookie.slice(0, -2) + (signed.cookie.endsWith('AA') ? 'BB' : 'AA');
        const denied = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: tampered } });
        assert.equal(denied.statusCode, 401);

        // A fresh app instance on the same database and secret accepts the cookie after restart.
        const restarted = await createHostedApp({
          pool, provider, sessionSecret: SESSION_SECRET,
          redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: false, migrations: false,
        });
        try {
          const afterRestart = await restarted.inject({
            method: 'GET', url: '/api/v1/me', headers: { cookie: signed.cookie },
          });
          assert.equal(afterRestart.statusCode, 200, afterRestart.body);
          assert.equal(afterRestart.json<{ principal_id: string }>().principal_id, profile.principal_id);
          const repeat = await signIn(restarted, provider, first);
          assert.equal(repeat.response.statusCode, 303);
          assert.equal(repeat.response.headers.location, '/shift');
          const meAgain = await restarted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: repeat.cookie } });
          assert.equal(meAgain.json<{ principal_id: string; role: string; display_name: string }>().principal_id, profile.principal_id);
          assert.equal(meAgain.json<{ role: string }>().role, 'operator');
          assert.equal(meAgain.json<{ display_name: string }>().display_name, 'Rina K');
          const shiftAgain = await restarted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: repeat.cookie } });
          assert.equal(shiftAgain.json<{ recent_changes: unknown[] }>().recent_changes.length >= 1, true);
        } finally {
          await restarted.close();
        }
      });
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted peers: rename, server-resolved labels, owner-only denial and viewer read-only', async (t) => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const rina: VerifiedZoltraUser = {
        subject: 'zoltra-peer-1', email: 'rina.peer@zoltra.test', email_verified: true,
        givenName: 'Rina', familyName: 'Kowalski',
      };
      const dara: VerifiedZoltraUser = {
        subject: 'zoltra-peer-2', email: 'dara.peer@zoltra.test', email_verified: true,
        givenName: 'Dara', familyName: 'Okafor',
      };
      const a = await signIn(hosted, provider, rina);
      const b = await signIn(hosted, provider, dara);
      assert.equal(a.response.statusCode, 303);
      assert.equal(b.response.statusCode, 303);
      const meA = (await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: a.cookie } })).json<{
        principal_id: string; display_name: string;
      }>();
      const meB = (await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: b.cookie } })).json<{
        principal_id: string; display_name: string;
      }>();
      assert.notEqual(meA.principal_id, meB.principal_id);
      assert.equal(meA.display_name, 'Rina K');
      assert.equal(meB.display_name, 'Dara O');

      const claimed = await claimFirstObservation(hosted, a.cookie, 'peer-open-1');

      const before = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: b.cookie } });
      assert.equal(before.statusCode, 200);
      const shiftBefore = before.json<{
        cases: Array<{ case_id: string; owner: string }>;
        labels: Record<string, string>;
        recent_changes: Array<{ principal_id: string; principal_label: string }>;
      }>();
      assert.equal(shiftBefore.labels[meA.principal_id], 'Rina K');
      assert.equal(shiftBefore.recent_changes[0]?.principal_label, 'Rina K');
      assert.equal(before.body.includes('rina.peer@zoltra.test'), false);
      assert.equal(before.body.includes('zoltra-peer-1'), false);

      const renamed = await hosted.inject({
        method: 'PATCH', url: '/api/v1/me', headers: { cookie: a.cookie },
        payload: { display_name: 'Rina Night' },
      });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal(renamed.json<{ display_name: string }>().display_name, 'Rina Night');

      const after = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: b.cookie } });
      const shiftAfter = after.json<{
        labels: Record<string, string>;
        recent_changes: Array<{ principal_id: string; principal_label: string }>;
      }>();
      assert.equal(shiftAfter.labels[meA.principal_id], 'Rina Night');
      assert.equal(shiftAfter.recent_changes[0]?.principal_label, 'Rina Night');
      const readAfter = await hosted.inject({
        method: 'GET', url: `/api/v1/cases/${claimed.caseId}`, headers: { cookie: b.cookie },
      });
      const caseAfter = readAfter.json<{
        case: { owner: string }; owner_display_name: string;
        changes: Array<{ principal_id: string; principal_label: string }>;
      }>();
      assert.equal(caseAfter.case.owner, meA.principal_id, 'rename does not reassign ownership');
      assert.equal(caseAfter.owner_display_name, 'Rina Night');
      assert.equal(caseAfter.changes[0]?.principal_id, meA.principal_id, 'rename does not rewrite audit actor');
      assert.equal(caseAfter.changes[0]?.principal_label, 'Rina Night');
      assert.equal(readAfter.body.includes('rina.peer@zoltra.test'), false);
      assert.equal(readAfter.body.includes('zoltra-peer-1'), false);

      for (const bad of [
        { display_name: 'rina.peer@zoltra.test' },
        { display_name: 'user_01HOSTEDIDENTITY' },
        { display_name: 'https://example.test/rina' },
        { display_name: '\u0000bad' },
        { display_name: '' },
        { display_name: 'Valid Name', role: 'owner' },
        { display_name: 'Valid Name', lab_id: 'other-lab' },
        { display_name: 'Valid Name', principal_id: 'admin' },
      ]) {
        const rejected = await hosted.inject({
          method: 'PATCH', url: '/api/v1/me', headers: { cookie: a.cookie }, payload: bad,
        });
        assert.equal(rejected.statusCode, 422, JSON.stringify(bad));
      }
      const stillRenamed = (await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: a.cookie } }))
        .json<{ display_name: string; display_name_override: string | null }>();
      assert.equal(stillRenamed.display_name, 'Rina Night');
      assert.equal(stillRenamed.display_name_override, 'Rina Night');

      const reset = await hosted.inject({
        method: 'PATCH', url: '/api/v1/me', headers: { cookie: a.cookie }, payload: { display_name: null },
      });
      assert.equal(reset.statusCode, 200, reset.body);
      assert.equal(reset.json<{ display_name: string; display_name_override: string | null }>().display_name, 'Rina K');
      assert.equal(reset.json<{ display_name_override: string | null }>().display_name_override, null);

      await t.test('operator cannot manage membership; owner can and viewer cannot write', async () => {
        const denied = await hosted.inject({
          method: 'POST', url: `/api/v1/members/${meB.principal_id}/role`,
          headers: { cookie: a.cookie }, payload: { role: 'viewer' },
        });
        assert.equal(denied.statusCode, 403);
        assert.deepEqual(denied.json(), { error: 'owner_required' });
        const members = await hosted.inject({ method: 'GET', url: '/api/v1/members', headers: { cookie: a.cookie } });
        assert.equal(members.statusCode, 200);
        const roster = members.json<{ members: Array<{ principal_id: string; role: string; display_name: string }> }>();
        assert.equal(roster.members.find((member) => member.principal_id === meB.principal_id)?.role, 'operator');
        assert.equal(roster.members.find((member) => member.principal_id === meB.principal_id)?.display_name, 'Dara O');

        // Bind the seeded owner to prove the owner-only path works and that role changes are local.
        await pool.query(`
          INSERT INTO identity_bindings (subject,email,principal_id,lab_id)
          VALUES ('zoltra-owner-subject','owner.hosted@zoltra.test','admin',$1)`, [HOSTED_LAB]);
        const ownerSignIn = await signIn(hosted, provider, {
          subject: 'zoltra-owner-subject', email: 'owner.hosted@zoltra.test', email_verified: true,
          givenName: 'Owen', familyName: 'Owner',
        });
        assert.equal(ownerSignIn.response.statusCode, 303, ownerSignIn.response.body);
        const ownerMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: ownerSignIn.cookie } });
        assert.equal(ownerMe.json<{ role: string; can_manage_membership: boolean }>().role, 'owner');
        assert.equal(ownerMe.json<{ can_manage_membership: boolean }>().can_manage_membership, true);
        const changed = await hosted.inject({
          method: 'POST', url: `/api/v1/members/${meB.principal_id}/role`,
          headers: { cookie: ownerSignIn.cookie }, payload: { role: 'viewer' },
        });
        assert.equal(changed.statusCode, 200, changed.body);
        assert.equal(changed.json<{ role: string }>().role, 'viewer');
        const viewerMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: b.cookie } });
        assert.equal(viewerMe.json<{ role: string; can_write: boolean }>().role, 'viewer');
        assert.equal(viewerMe.json<{ can_write: boolean }>().can_write, false);
        const viewerPatch = await hosted.inject({
          method: 'PATCH', url: '/api/v1/me', headers: { cookie: b.cookie }, payload: { display_name: 'Dara V' },
        });
        assert.equal(viewerPatch.statusCode, 403);
        const viewerWrite = await hosted.inject({
          method: 'POST', url: '/api/v1/cases', headers: { cookie: b.cookie },
          payload: { v: '1.0', request_id: 'viewer-open-1', evidence_ref: claimed.observationRef },
        });
        assert.equal(viewerWrite.statusCode, 403);
        const viewerRead = await hosted.inject({
          method: 'GET', url: `/api/v1/cases/${claimed.caseId}`, headers: { cookie: b.cookie },
        });
        assert.equal(viewerRead.statusCode, 200);
        const viewerRoleAttempt = await hosted.inject({
          method: 'POST', url: `/api/v1/members/${meA.principal_id}/role`,
          headers: { cookie: b.cookie }, payload: { role: 'owner' },
        });
        assert.equal(viewerRoleAttempt.statusCode, 403);
      });

      await t.test('personal saved views are member-scoped filter values', async () => {
        const created = await hosted.inject({
          method: 'POST', url: '/api/v1/views', headers: { cookie: a.cookie },
          payload: { name: 'My open billing', filters: { view: 'open', source: 'billing' } },
        });
        assert.equal(created.statusCode, 201, created.body);
        const viewId = created.json<{ view_id: string }>().view_id;
        const own = await hosted.inject({ method: 'GET', url: '/api/v1/views', headers: { cookie: a.cookie } });
        assert.equal(own.json<{ views: Array<{ view_id: string }> }>().views.some((view) => view.view_id === viewId), true);
        const other = await hosted.inject({ method: 'GET', url: '/api/v1/views', headers: { cookie: b.cookie } });
        assert.equal(other.json<{ views: Array<{ view_id: string }> }>().views.some((view) => view.view_id === viewId), false);
        const foreignDelete = await hosted.inject({
          method: 'DELETE', url: `/api/v1/views/${encodeURIComponent(viewId)}`, headers: { cookie: b.cookie },
        });
        assert.equal(foreignDelete.statusCode, 404);
        const removed = await hosted.inject({
          method: 'DELETE', url: `/api/v1/views/${encodeURIComponent(viewId)}`, headers: { cookie: a.cookie },
        });
        assert.equal(removed.statusCode, 200, removed.body);
      });

      await t.test('search, entity and handoff read from the same live lab with resolved labels', async () => {
        const search = await hosted.inject({
          method: 'GET', url: '/api/v1/search?q=PI-HOSTED-0001', headers: { cookie: b.cookie },
        });
        assert.equal(search.statusCode, 200, search.body);
        const result = search.json<{ observations: Array<{ native_invoice_id: string }>; cases: Array<{ case_id: string; owner_display_name: string }> }>();
        assert.equal(result.observations.some((item) => item.native_invoice_id === 'PI-HOSTED-0001'), true);
        const found = result.cases.find((item) => item.case_id === claimed.caseId);
        assert.ok(found);
        assert.equal(found.owner_display_name, 'Rina K');

        const entity = await hosted.inject({
          method: 'GET', url: '/api/v1/entities/org-a%3Abilling%3API-HOSTED-0001', headers: { cookie: b.cookie },
        });
        assert.equal(entity.statusCode, 200, entity.body);
        assert.equal(entity.body.includes('rina.peer@zoltra.test'), false);

        const handoff = await hosted.inject({
          method: 'POST', url: '/api/v1/handoffs', headers: { cookie: a.cookie },
          payload: { v: '1.0', request_id: 'peer-handoff-1', receiver_principal_id: meB.principal_id, notes: 'Watch the open hosted invoice.' },
        });
        assert.equal(handoff.statusCode, 200, handoff.body);
        const handoffs = await hosted.inject({ method: 'GET', url: '/api/v1/handoffs', headers: { cookie: b.cookie } });
        assert.equal(handoffs.statusCode, 200);
        assert.equal(handoffs.json<{ handoffs: unknown[] }>().handoffs.length >= 1, true);
      });
    } finally {
      await hosted.close();
    }
  });
});

test('P11 hosted case uniqueness: simultaneous eligible opens for the same stored record produce one case', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const rina = await signIn(hosted, provider, {
        subject: 'zoltra-unique-1', email: 'rina.unique@zoltra.test', email_verified: true,
        givenName: 'Rina', familyName: 'Unique',
      });
      const dara = await signIn(hosted, provider, {
        subject: 'zoltra-unique-2', email: 'dara.unique@zoltra.test', email_verified: true,
        givenName: 'Dara', familyName: 'Unique',
      });
      assert.equal(rina.response.statusCode, 303);
      assert.equal(dara.response.statusCode, 303);
      const rinaMe = (await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: rina.cookie } }))
        .json<{ principal_id: string; role: string; can_write: boolean }>();
      const daraMe = (await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: dara.cookie } }))
        .json<{ principal_id: string; role: string; can_write: boolean }>();
      assert.equal(rinaMe.role, 'operator');
      assert.equal(daraMe.role, 'operator');
      assert.equal(rinaMe.can_write, true);
      assert.equal(daraMe.can_write, true);
      assert.notEqual(rinaMe.principal_id, daraMe.principal_id);

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: rina.cookie } });
      assert.equal(shift.statusCode, 200, shift.body);
      const unclaimed = shift.json<{ unclaimed: Array<{ ref: string; native_invoice_id: string }> }>().unclaimed;
      const target = unclaimed.find((item) => item.native_invoice_id === 'PI-HOSTED-0002');
      const other = unclaimed.find((item) => item.native_invoice_id === 'PI-HOSTED-0001');
      assert.ok(target);
      assert.ok(other);
      const firstPayload = { v: '1.0', request_id: 'hosted-unique-rina', evidence_ref: target.ref };
      const secondPayload = { v: '1.0', request_id: 'hosted-unique-dara', evidence_ref: target.ref };
      const [first, second] = await Promise.all([
        hosted.inject({ method: 'POST', url: '/api/v1/cases', headers: { cookie: rina.cookie }, payload: firstPayload }),
        hosted.inject({ method: 'POST', url: '/api/v1/cases', headers: { cookie: dara.cookie }, payload: secondPayload }),
      ]);
      assert.deepEqual([first.statusCode, second.statusCode].sort(), [201, 409]);
      const winner = first.statusCode === 201 ? first : second;
      const loser = first.statusCode === 201 ? second : first;
      const winnerCookie = first.statusCode === 201 ? rina.cookie : dara.cookie;
      const loserCookie = first.statusCode === 201 ? dara.cookie : rina.cookie;
      const winnerPayload = first.statusCode === 201 ? firstPayload : secondPayload;
      const winnerMe = first.statusCode === 201 ? rinaMe : daraMe;
      assert.ok(Value.Check(CaseSnapshot, winner.json()));
      const created = winner.json<CaseSnapshot>();
      assert.equal(created.owner, winnerMe.principal_id);
      assert.deepEqual(created.evidence_refs, [target.ref]);
      assert.equal(winner.headers['cache-control'], 'no-store');
      assert.equal(loser.headers['cache-control'], 'no-store');
      assert.ok(Value.Check(CaseExistsConflict, loser.json()));
      assert.deepEqual(loser.json(), { error: 'case_exists_for_evidence', current: created });

      const caseRows = await pool.query<{ case_id: string; owner: string }>(
        `SELECT case_id::text AS case_id, owner FROM cases
         WHERE lab_id=$1 AND evidence_ref=$2::uuid`, [HOSTED_LAB, target.ref]);
      assert.deepEqual(caseRows.rows, [{ case_id: created.case_id, owner: winnerMe.principal_id }]);
      const changeRows = await pool.query<{ principal_id: string; request_id: string }>(
        `SELECT principal_id, request_id FROM case_changes
         WHERE lab_id=$1 AND case_id=$2::uuid`, [HOSTED_LAB, created.case_id]);
      assert.deepEqual(changeRows.rows, [{
        principal_id: winnerMe.principal_id, request_id: winnerPayload.request_id,
      }]);

      const loserRead = await hosted.inject({
        method: 'GET', url: `/api/v1/cases/${created.case_id}`, headers: { cookie: loserCookie },
      });
      assert.equal(loserRead.statusCode, 200, loserRead.body);
      const history = loserRead.json<{ case: CaseSnapshot; changes: Array<{ revision: number; principal_id: string }> }>();
      assert.deepEqual(history.case, created);
      assert.equal(history.changes.length, 1);
      assert.equal(history.changes[0]?.revision, 0);
      assert.equal(history.changes[0]?.principal_id, winnerMe.principal_id);

      const replay = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: winnerCookie }, payload: winnerPayload,
      });
      assert.equal(replay.statusCode, 201);
      assert.deepEqual(replay.json(), created);
      assert.equal((await pool.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND evidence_ref=$2::uuid', [HOSTED_LAB, target.ref])).rowCount, 1);
      assert.equal((await pool.query(
        'SELECT 1 FROM case_changes WHERE lab_id=$1 AND case_id=$2::uuid', [HOSTED_LAB, created.case_id])).rowCount, 1);

      const entity = await hosted.inject({
        method: 'GET', url: `/api/v1/entities/${encodeURIComponent('org-b:billing:PI-HOSTED-0002')}`,
        headers: { cookie: loserCookie },
      });
      assert.equal(entity.statusCode, 200, entity.body);
      assert.deepEqual(entity.json<{ cases: Array<{ case_id: string }> }>().cases.map((item) => item.case_id),
        [created.case_id]);

      const afterShift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: loserCookie } });
      assert.equal(afterShift.statusCode, 200);
      const stillUnclaimed = afterShift.json<{
        unclaimed: Array<{ native_invoice_id: string }>; cases: Array<{ case_id: string }>;
      }>();
      assert.equal(stillUnclaimed.unclaimed.some((item) => item.native_invoice_id === 'PI-HOSTED-0002'), false);
      assert.equal(stillUnclaimed.unclaimed.some((item) => item.native_invoice_id === 'PI-HOSTED-0001'), true);
      assert.equal(stillUnclaimed.cases.filter((item) => item.case_id === created.case_id).length, 1);

      const otherOpen = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: loserCookie },
        payload: { v: '1.0', request_id: 'hosted-unique-other', evidence_ref: other.ref },
      });
      assert.equal(otherOpen.statusCode, 201, otherOpen.body);
      const otherCase = otherOpen.json<CaseSnapshot>();
      assert.notEqual(otherCase.case_id, created.case_id);
      assert.deepEqual(otherCase.evidence_refs, [other.ref]);
    } finally {
      await hosted.close();
    }
  });
});

test('P11 explorer exporter only accepts the approved synthetic fixture', async () => {
  const { withP11Scenario } = await import('../../apps/api/scenario.js');
  const {
    APPROVED_EXPLORER_FIXTURE, assertApprovedExplorerScenario,
  } = await import('../../apps/explorer/export.js');
  assert.equal(APPROVED_EXPLORER_FIXTURE.invoice, 'PI-WIDE-0001');
  await withP11Scenario((scenario) => {
    assert.doesNotThrow(() => assertApprovedExplorerScenario(scenario));
    const changedActor = structuredClone(scenario);
    changedActor.actors.operator.principalId = 'someone-else';
    assert.throws(() => assertApprovedExplorerScenario(changedActor), /approved synthetic fixture: actors/);
    const changedInvoice = structuredClone(scenario);
    changedInvoice.observation = {
      ...changedInvoice.observation,
      subject: { ...changedInvoice.observation.subject, native_invoice_id: 'PI-OTHER-9999' },
    };
    assert.throws(() => assertApprovedExplorerScenario(changedInvoice), /approved synthetic fixture: observation subject/);
    const changedSteps = structuredClone(scenario);
    changedSteps.steps = changedSteps.steps.slice(0, -1);
    assert.throws(() => assertApprovedExplorerScenario(changedSteps), /approved synthetic fixture: scenario steps/);
    const changedOutcome = structuredClone(scenario);
    changedOutcome.final = { ...changedOutcome.final, peerUnchanged: false };
    assert.throws(() => assertApprovedExplorerScenario(changedOutcome), /approved synthetic fixture: action outcome/);
    return undefined;
  });
});

test('WorkOS AuthKit provider builds an authorize URL and exchanges a code without exposing tokens to the browser', async () => {
  const provider = new WorkOsAuthKitProvider({ clientId: 'client_test', clientSecret: 'secret_test' });
  const authorize = new URL(provider.authorize({ state: 'state-123', redirectUri: REDIRECT_URI }));
  assert.equal(authorize.origin + authorize.pathname, 'https://api.workos.com/user_management/authorize');
  assert.equal(authorize.searchParams.get('response_type'), 'code');
  assert.equal(authorize.searchParams.get('client_id'), 'client_test');
  assert.equal(authorize.searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.equal(authorize.searchParams.get('provider'), 'authkit');
  assert.equal(authorize.searchParams.get('state'), 'state-123');

  const originalFetch = globalThis.fetch;
  let captured: { url: string; body: unknown } | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    captured = { url, body: JSON.parse(String(init?.body)) };
    const payload = Buffer.from(JSON.stringify({ sid: 'session_abc' })).toString('base64url');
    return new Response(JSON.stringify({
      user: {
        id: 'user_01HOSTED', email: 'real.user@zoltra.test', email_verified: true,
        first_name: 'Real', last_name: 'User',
      },
      access_token: `header.${payload}.signature`,
      refresh_token: 'refresh_never_exposed',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const user = await provider.exchange({ code: 'auth-code-1', redirectUri: REDIRECT_URI });
    assert.equal(captured?.url, 'https://api.workos.com/user_management/authenticate');
    assert.deepEqual(captured?.body, {
      client_id: 'client_test', client_secret: 'secret_test',
      grant_type: 'authorization_code', code: 'auth-code-1',
    });
    assert.deepEqual(user, {
      subject: 'user_01HOSTED', email: 'real.user@zoltra.test', email_verified: true,
      name: 'Real User', givenName: 'Real', familyName: 'User', sessionId: 'session_abc',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Hosted assets are readable for the Docker image and the local smoke test.
  const html = await readFile(new URL('index.html', WEB_HOSTED_DIR), 'utf8');
  assert.match(html, /Content-Security-Policy/);
  assert.equal(html.includes('\u2014'), false, 'hosted page has no em dash');
  assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false, 'hosted page has no inline script');
  assert.equal(/style\s*=/i.test(html), false, 'hosted page has no inline style');
});

test('hosted sign-out returns to the hosted explorer after the WorkOS session ends', () => {
  assert.equal(workosLogoutTarget('https://ares.zoltra.io', null), 'https://ares.zoltra.io/explore');
  const target = new URL(workosLogoutTarget('https://ares.zoltra.io/', 'session_01HOSTED'));
  assert.equal(target.origin + target.pathname, 'https://api.workos.com/user_management/sessions/logout');
  assert.equal(target.searchParams.get('session_id'), 'session_01HOSTED');
  assert.equal(target.searchParams.get('return_to'), 'https://ares.zoltra.io/explore');
});

test('applyHostedMigrations is idempotent and reports the full migration list', async () => {
  await disposableLab(async (_store, pool) => {
    assert.deepEqual(await applyHostedMigrations(pool), Array.from({ length: 25 }, (_, index) => index + 1));
    assert.deepEqual(await applyHostedMigrations(pool), Array.from({ length: 25 }, (_, index) => index + 1));
  });
});
