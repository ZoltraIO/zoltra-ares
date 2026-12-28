import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { runWorkerTick } from '../../apps/api/hosted-worker-core.js';
import { disposableLab, invoice } from '../../apps/api/synthetic.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { DefenderTurns } from '../../packages/p06/turns.js';
import {
  COLLECTOR_NOTICES, ConnectorSourceFailureAck, ConnectorSourceReadAck, SOURCE_FAILURE_REASONS,
} from '../../packages/contracts/v1.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-freshness-test-session-secret-at-least-thirty-two-bytes';
const BILLING_TOKEN = 'hosted-freshness-billing-token';
const ERP_TOKEN = 'hosted-freshness-native-erp-token';
const TICKETING_TOKEN = 'hosted-freshness-native-ticketing-token';
const OTHER_BILLING_TOKEN = 'hosted-freshness-other-billing-token';
const OTHER_MAIL_TOKEN = 'hosted-freshness-other-mail-token';
const OTHER_LAB = 'other-lab';
const PRIVATE_PATH = '/private/fictional/copperline/erp-credential-do-not-share';
const SENSITIVE_MESSAGE = 'Authorization: Bearer sk-live-fictional-secret-token';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;

type FreshnessEntry = {
  source: string; collected: boolean;
  state: 'fresh' | 'stale' | 'unknown' | 'unavailable';
  source_read_at: string | null; stale: boolean;
  last_event_at: string | null; last_attempt_at: string | null; last_error: string | null;
  last_failure_at: string | null; last_failure_reason: string | null;
  collector_notices: string[];
};
type WorkerFreshness = { last_run_at: string | null; last_result: 'ok' | 'error' | null };
type FreshnessBody = {
  source_freshness: {
    checked_at: string; stale_after_seconds: number;
    worker: WorkerFreshness; sources: FreshnessEntry[];
  };
};
type AckBody = Record<string, unknown> & { error?: string };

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

async function search(hosted: Hosted, cookie: string, query = ''): Promise<FreshnessBody> {
  const response = await hosted.inject({
    method: 'GET', url: `/api/v1/search${query ? `?${query}` : ''}`, headers: { cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<FreshnessBody>();
}

async function bearer(
  hosted: Hosted, method: 'GET' | 'POST', path: string, token: string | null, payload?: unknown,
) {
  const response = await hosted.inject({
    method, url: path,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  return { response, body: response.json<AckBody>() };
}

async function reportRead(hosted: Hosted, token: string, payload: Record<string, unknown> = { v: '1.0' }) {
  const { response, body } = await bearer(hosted, 'POST', '/api/v1/lab/source-reads', token, payload);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(Value.Check(ConnectorSourceReadAck, body), response.body);
  return body as unknown as { v: string; source: string; read_at: string };
}

async function reportFailure(hosted: Hosted, token: string | null, payload: unknown) {
  return bearer(hosted, 'POST', '/api/v1/lab/source-failures', token, payload);
}

function sourceOf(body: FreshnessBody, source: string): FreshnessEntry {
  const matches = body.source_freshness.sources.filter((entry) => entry.source === source);
  assert.equal(matches.length, 1, `exactly one freshness entry for ${source}`);
  return matches[0]!;
}

let observationSeq = 0;
async function insertObservation(pool: Pool, lab: string, source: string, invoiceId: string, receivedAt: string) {
  observationSeq += 1;
  const ref = `91000000-0000-4000-8000-${String(observationSeq).padStart(12, '0')}`;
  const nativeId = `freshness-${source}-${observationSeq}`;
  const record = {
    v: '1.0',
    subject: { org_id: 'org-a', source, native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: receivedAt,
    actor: 'fixture', actor_kind: 'human',
    operation: 'invoice.dispute.recorded', result: 'recorded',
    facts: { invoice_number: invoiceId, currency: 'USD' },
  };
  await pool.query(`
    INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record, received_at)
    VALUES ($1,$2,'org-a',$3,$4,$5,$6::jsonb,$7::timestamptz)`,
  [lab, ref, source, nativeId, invoiceId, JSON.stringify(record), receivedAt]);
  return ref;
}

const NO_FACTS = {
  last_event_at: null, last_attempt_at: null, last_error: null,
  last_failure_at: null, last_failure_reason: null, collector_notices: [],
};

test('P16D source freshness provenance: quiet success, failed attempts, missing records, worker runs and lab isolation', async () => {
  await disposableLab(async (_store, pool) => {
    let fixedNow: number | null = null;
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: false,
      nowMs: () => fixedNow ?? Date.now(),
      connectorToken: BILLING_TOKEN,
      nativeConnectors: [
        { token: ERP_TOKEN, orgId: 'org-a', source: 'erp' },
        { token: TICKETING_TOKEN, orgId: 'org-a', source: 'ticketing' },
      ],
    });
    try {
      await pool.query(`
        INSERT INTO connector_scopes (lab_id, connector_id, org_id, source) VALUES
          ($1,'hosted-lab','org-a','billing'),
          ($1,'hosted-native','org-a','erp'),
          ($1,'hosted-native','org-a','ticketing'),
          ($2,'hosted-lab','org-a','billing'),
          ($2,'hosted-native','org-a','mail')
        ON CONFLICT DO NOTHING`, [HOSTED_LAB, OTHER_LAB]);
      const cookie = await signIn(hosted, provider, {
        subject: 'zoltra-freshness-primary', email: 'fresh.primary@zoltra.test', email_verified: true,
        givenName: 'Fresh', familyName: 'Primary',
      });

      // Missing records stay unknown and null: no source read, failed attempt,
      // observation arrival or worker tick has been stored yet.
      const initial = await search(hosted, cookie, 'q=NO-SUCH-FRESHNESS-XYZ');
      assert.deepEqual(initial.source_freshness.worker, { last_run_at: null, last_result: null });
      assert.deepEqual(initial.source_freshness.sources.map((entry) => entry.source), ['billing', 'erp', 'ticketing']);
      for (const source of ['billing', 'erp', 'ticketing']) {
        assert.deepEqual(sourceOf(initial, source), {
          source, collected: true, state: 'unknown', source_read_at: null, stale: false, ...NO_FACTS,
        });
      }
      const ghost = await search(hosted, cookie, 'source=ghost-fresh');
      assert.deepEqual(sourceOf(ghost, 'ghost-fresh'), {
        source: 'ghost-fresh', collected: false, state: 'unavailable', source_read_at: null, stale: false,
        ...NO_FACTS,
      });

      // The hosted worker records its latest tick for this lab only. A completed
      // tick with a batch error stores "error"; a thrown tick stores "error" and
      // still rejects; a later successful tick stores "ok"; an older late tick
      // never replaces a newer stored result.
      const turns = new DefenderTurns({ pool });
      const realBatches = new DefenderBatches({ pool, turns, labId: HOSTED_LAB });
      const T_IDLE = '2026-12-26T15:00:00.000Z';
      const T_BATCH_ERROR = '2026-12-26T15:01:00.000Z';
      const T_THROWN = '2026-12-26T15:02:00.000Z';
      const T_OK = '2026-12-26T15:03:00.000Z';
      const T_OLDER = '2026-12-26T15:02:30.000Z';
      const idle = await runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches: realBatches, now: () => T_IDLE,
      });
      assert.equal(idle.at, T_IDLE);
      assert.equal(idle.batch_errors.length, 0);
      const afterIdle = await search(hosted, cookie);
      assert.deepEqual(afterIdle.source_freshness.worker, { last_run_at: T_IDLE, last_result: 'ok' });

      const upload = await bearer(hosted, 'POST', '/api/v1/lab/observations', BILLING_TOKEN, {
        v: '1.0', cursor: 1, record: invoice('org-a', 4321),
      });
      assert.equal(upload.response.statusCode, 200, upload.response.body);
      const billingEventAt = String((upload.body.observation as { received_at: string }).received_at);
      assert.ok(Number.isFinite(Date.parse(billingEventAt)));

      // Item arrival is exposed as last_event_at only: it never makes billing a
      // successfully polled source and never invents an attempt or an error.
      const billingArrived = await search(hosted, cookie, 'source=billing');
      assert.deepEqual(sourceOf(billingArrived, 'billing'), {
        source: 'billing', collected: true, state: 'unknown', source_read_at: null, stale: false,
        last_event_at: billingEventAt, last_attempt_at: null, last_error: null,
        last_failure_at: null, last_failure_reason: null, collector_notices: [],
      });

      const failingBatches = {
        dispatch: async () => { throw new Error('batch_dispatch_failed'); },
      } as unknown as DefenderBatches;
      const batchError = await runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches: failingBatches, now: () => T_BATCH_ERROR,
      });
      assert.deepEqual(batchError.batch_errors, [{ source: 'billing', error: 'batch_dispatch_failed' }]);
      const afterBatchError = await search(hosted, cookie);
      assert.deepEqual(afterBatchError.source_freshness.worker, {
        last_run_at: T_BATCH_ERROR, last_result: 'error',
      });

      const okBatches = {
        dispatch: async () => ({ batch_id: null }),
      } as unknown as DefenderBatches;
      await assert.rejects(runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches: okBatches, now: () => T_THROWN,
        enqueueDueRechecks: async () => { throw new Error('recheck_enqueue_failed'); },
      }), /recheck_enqueue_failed/);
      const afterThrown = await search(hosted, cookie);
      assert.deepEqual(afterThrown.source_freshness.worker, { last_run_at: T_THROWN, last_result: 'error' });

      const recovered = await runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches: okBatches, now: () => T_OK,
        enqueueDueRechecks: async () => 0,
      });
      assert.equal(recovered.at, T_OK);
      assert.equal(recovered.batch_errors.length, 0);
      const afterRecovered = await search(hosted, cookie);
      assert.deepEqual(afterRecovered.source_freshness.worker, { last_run_at: T_OK, last_result: 'ok' });

      await assert.rejects(runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches: okBatches, now: () => T_OLDER,
        enqueueDueRechecks: async () => { throw new Error('late_older_tick_failed'); },
      }), /late_older_tick_failed/);
      const afterOlder = await search(hosted, cookie);
      assert.deepEqual(afterOlder.source_freshness.worker, { last_run_at: T_OK, last_result: 'ok' });

      // Failed source attempts are rejected unless the connector token is valid
      // and the body is the closed safe reason-code contract. Raw collector
      // errors, private paths and sensitive messages never cross the wire.
      const noAuth = await reportFailure(hosted, null, { v: '1.0', reason: 'source_unreachable' });
      assert.equal(noAuth.response.statusCode, 401, noAuth.response.body);
      assert.deepEqual(noAuth.body, { error: 'connector_auth' });
      const badAuth = await reportFailure(hosted, 'wrong-token', { v: '1.0', reason: 'source_unreachable' });
      assert.equal(badAuth.response.statusCode, 401, badAuth.response.body);
      assert.deepEqual(badAuth.body, { error: 'connector_auth' });
      for (const payload of [
        {},
        { v: '1.0' },
        { v: '1.0', error: 'erp_connection_refused' },
        { v: '1.0', reason: '' },
        { v: '1.0', reason: '   ' },
        { v: '1.0', reason: 'erp_connection_refused' },
        { v: '1.0', reason: 'source_unreachable ' },
        { v: '1.0', reason: 'SOURCE_UNREACHABLE' },
        { v: '1.0', reason: `ENOENT: no such file or directory, open '${PRIVATE_PATH}'` },
        { v: '1.0', reason: SENSITIVE_MESSAGE },
        { v: '1.0', reason: 'line\nbreak' },
        { v: '1.0', reason: 'nul\u0000byte' },
        { v: '1.0', reason: 'bell\u0007byte' },
        { v: '1.0', reason: 'esc\u001b[31mred' },
        { v: '1.0', reason: 'del\u007fbyte' },
        { v: '1.0', reason: 'c1\u0085byte' },
        { v: '1.0', reason: 'line\u2028sep' },
        { v: '1.0', reason: 'x'.repeat(161) },
        { v: '1.0', reason: 'source_unreachable', source: 'erp', attempted_at: '2026-01-01T00:00:00.000Z' },
      ]) {
        const invalid = await reportFailure(hosted, ERP_TOKEN, payload);
        assert.equal(invalid.response.statusCode, 422, `${JSON.stringify(payload)} -> ${invalid.response.body}`);
        assert.equal(invalid.response.headers['cache-control'], 'no-store');
        assert.deepEqual(invalid.body, { error: 'invalid_source_failure' });
        assert.equal(invalid.response.body.includes(PRIVATE_PATH), false);
        assert.equal(invalid.response.body.includes('sk-live-fictional'), false);
      }
      const noFailuresYet = await pool.query(
        'SELECT 1 FROM hosted_source_failures WHERE lab_id=$1', [HOSTED_LAB]);
      assert.equal(noFailuresYet.rowCount, 0, 'rejected failure reports write nothing');

      // Failed attempt before any successful read: source stays unknown with no
      // source_read_at, while last_attempt_at and last_error show the safe code.
      const erpFailure = await reportFailure(hosted, ERP_TOKEN, {
        v: '1.0', reason: 'source_unreachable',
      });
      assert.equal(erpFailure.response.statusCode, 200, erpFailure.response.body);
      assert.equal(erpFailure.response.headers['cache-control'], 'no-store');
      assert.ok(Value.Check(ConnectorSourceFailureAck, erpFailure.body), erpFailure.response.body);
      assert.equal(erpFailure.body.v, '1.0');
      assert.equal(erpFailure.body.source, 'erp');
      const firstAttemptedAt = String(erpFailure.body.attempted_at);
      assert.match(firstAttemptedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const erpFailed = await search(hosted, cookie, 'source=erp');
      assert.deepEqual(sourceOf(erpFailed, 'erp'), {
        source: 'erp', collected: true, state: 'unknown', source_read_at: null, stale: false,
        last_event_at: null, last_attempt_at: firstAttemptedAt, last_error: 'source_unreachable',
        last_failure_at: firstAttemptedAt, last_failure_reason: 'source_unreachable', collector_notices: [],
      });
      const erpReadsAfterFailure = await pool.query(
        'SELECT 1 FROM hosted_source_reads WHERE lab_id=$1 AND source=$2', [HOSTED_LAB, 'erp']);
      assert.equal(erpReadsAfterFailure.rowCount, 0, 'a failed attempt is never stored as a successful read');

      // A newer failed attempt replaces the stored error and attempt time while
      // the source remains unknown.
      const erpFailureAgain = await reportFailure(hosted, ERP_TOKEN, { v: '1.0', reason: 'source_timeout' });
      assert.equal(erpFailureAgain.response.statusCode, 200, erpFailureAgain.response.body);
      assert.ok(Value.Check(ConnectorSourceFailureAck, erpFailureAgain.body));
      assert.equal(erpFailureAgain.body.source, 'erp');
      const secondAttemptedAt = String(erpFailureAgain.body.attempted_at);
      assert.ok(Date.parse(secondAttemptedAt) >= Date.parse(firstAttemptedAt));
      const erpStillFailed = await search(hosted, cookie, 'source=erp');
      assert.deepEqual(sourceOf(erpStillFailed, 'erp'), {
        source: 'erp', collected: true, state: 'unknown', source_read_at: null, stale: false,
        last_event_at: null, last_attempt_at: secondAttemptedAt, last_error: 'source_timeout',
        last_failure_at: secondAttemptedAt, last_failure_reason: 'source_timeout', collector_notices: [],
      });

      // A later successful read confirms the quiet source (no events) and clears
      // the older failed attempt's error. last_attempt_at moves to the read time.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const erpRead = await reportRead(hosted, ERP_TOKEN);
      assert.equal(erpRead.source, 'erp');
      const erpQuiet = await search(hosted, cookie, 'source=erp');
      assert.deepEqual(sourceOf(erpQuiet, 'erp'), {
        source: 'erp', collected: true, state: 'fresh', source_read_at: erpRead.read_at, stale: false,
        last_event_at: null, last_attempt_at: erpRead.read_at, last_error: null,
        last_failure_at: secondAttemptedAt, last_failure_reason: 'source_timeout', collector_notices: [],
      });

      // A failure after the successful read updates last_attempt_at and
      // last_error but never changes source_read_at or freshness/staleness.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const erpAfterRead = await reportFailure(hosted, ERP_TOKEN, {
        v: '1.0', reason: 'source_read_failed',
      });
      assert.equal(erpAfterRead.response.statusCode, 200, erpAfterRead.response.body);
      assert.ok(Value.Check(ConnectorSourceFailureAck, erpAfterRead.body));
      const afterReadAttemptedAt = String(erpAfterRead.body.attempted_at);
      assert.ok(Date.parse(afterReadAttemptedAt) > Date.parse(erpRead.read_at));
      const erpFailedAfterRead = await search(hosted, cookie, 'source=erp');
      assert.deepEqual(sourceOf(erpFailedAfterRead, 'erp'), {
        source: 'erp', collected: true, state: 'fresh', source_read_at: erpRead.read_at, stale: false,
        last_event_at: null, last_attempt_at: afterReadAttemptedAt, last_error: 'source_read_failed',
        last_failure_at: afterReadAttemptedAt, last_failure_reason: 'source_read_failed', collector_notices: [],
      });
      const rawSearch = await hosted.inject({
        method: 'GET', url: '/api/v1/search?source=erp', headers: { cookie },
      });
      assert.equal(rawSearch.statusCode, 200, rawSearch.body);
      assert.equal(rawSearch.body.includes(PRIVATE_PATH), false);
      assert.equal(rawSearch.body.includes('sk-live-fictional'), false);
      assert.equal(rawSearch.body.includes('ENOENT'), false);
      fixedNow = Date.parse(erpRead.read_at) + 901_000;
      try {
        const erpStale = await search(hosted, cookie, 'source=erp');
        assert.equal(erpStale.source_freshness.checked_at, new Date(fixedNow).toISOString());
        assert.deepEqual(sourceOf(erpStale, 'erp'), {
          source: 'erp', collected: true, state: 'stale', source_read_at: erpRead.read_at, stale: true,
          last_event_at: null, last_attempt_at: afterReadAttemptedAt, last_error: 'source_read_failed',
          last_failure_at: afterReadAttemptedAt, last_failure_reason: 'source_read_failed', collector_notices: [],
        });
      } finally {
        fixedNow = null;
      }

      // A quiet source can be distinguished from an item arriving: a ticketing
      // arrival without a read is last_event_at only; after a successful empty
      // read the same arrival stays separate from the poll time. A defender
      // cursor update is not an attempt either.
      const ticketingEventAt = '2026-12-20T12:34:56.789Z';
      await insertObservation(pool, HOSTED_LAB, 'ticketing', 'FTICKET-1', ticketingEventAt);
      const ticketingArrived = await search(hosted, cookie, 'source=ticketing');
      assert.deepEqual(sourceOf(ticketingArrived, 'ticketing'), {
        source: 'ticketing', collected: true, state: 'unknown', source_read_at: null, stale: false,
        last_event_at: ticketingEventAt, last_attempt_at: null, last_error: null,
        last_failure_at: null, last_failure_reason: null, collector_notices: [],
      });
      const ticketingRead = await reportRead(hosted, TICKETING_TOKEN);
      assert.equal(ticketingRead.source, 'ticketing');
      await pool.query(`
        INSERT INTO p06_source_cursors (lab_id, source, cursor_seq, updated_at)
        VALUES ($1,'ticketing',1,$2::timestamptz)`, [HOSTED_LAB, '2026-12-26T23:59:59.000Z']);
      const ticketingPolled = await search(hosted, cookie, 'source=ticketing');
      assert.deepEqual(sourceOf(ticketingPolled, 'ticketing'), {
        source: 'ticketing', collected: true, state: 'fresh', source_read_at: ticketingRead.read_at, stale: false,
        last_event_at: ticketingEventAt, last_attempt_at: ticketingRead.read_at, last_error: null,
        last_failure_at: null, last_failure_reason: null, collector_notices: [],
      });

      // Isolated second lab: its own app, tokens and worker store its own
      // facts, and none of them leak into the primary lab's freshness.
      const OTHER_TICK = '2026-12-26T16:00:00.000Z';
      const otherProvider = new FixtureAuthKitProvider();
      const otherHosted = await createHostedApp({
        pool, provider: otherProvider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
        labId: OTHER_LAB, seed: false, migrations: false,
        connectorToken: OTHER_BILLING_TOKEN,
        nativeConnectors: [{ token: OTHER_MAIL_TOKEN, orgId: 'org-a', source: 'mail' }],
      });
      try {
        const otherCookie = await signIn(otherHosted, otherProvider, {
          subject: 'zoltra-freshness-other', email: 'fresh.other@zoltra.test', email_verified: true,
          givenName: 'Fresh', familyName: 'Other',
        });
        const otherInitial = await search(otherHosted, otherCookie, 'q=NO-SUCH-OTHER-XYZ');
        assert.deepEqual(otherInitial.source_freshness.worker, { last_run_at: null, last_result: null });
        assert.deepEqual(otherInitial.source_freshness.sources.map((entry) => entry.source), ['billing', 'mail']);
        assert.deepEqual(sourceOf(otherInitial, 'mail'), {
          source: 'mail', collected: true, state: 'unknown', source_read_at: null, stale: false, ...NO_FACTS,
        });

        // The other lab's worker run is stored under its own lab only.
        const otherTurns = new DefenderTurns({ pool });
        const otherBatches = new DefenderBatches({ pool, turns: otherTurns, labId: OTHER_LAB });
        await runWorkerTick({
          pool, labId: OTHER_LAB, turns: otherTurns, batches: otherBatches, now: () => OTHER_TICK,
        });
        assert.deepEqual((await search(otherHosted, otherCookie)).source_freshness.worker, {
          last_run_at: OTHER_TICK, last_result: 'ok',
        });
        assert.deepEqual((await search(hosted, cookie)).source_freshness.worker, {
          last_run_at: T_OK, last_result: 'ok',
        });

        const otherBillingRead = await reportRead(otherHosted, OTHER_BILLING_TOKEN);
        assert.equal(otherBillingRead.source, 'billing');
        const otherMailEventAt = '2026-12-21T08:00:00.000Z';
        await insertObservation(pool, OTHER_LAB, 'mail', 'FMAIL-1', otherMailEventAt);
        const otherMailFailure = await reportFailure(otherHosted, OTHER_MAIL_TOKEN, {
          v: '1.0', reason: 'source_unreachable',
        });
        assert.equal(otherMailFailure.response.statusCode, 200, otherMailFailure.response.body);
        assert.ok(Value.Check(ConnectorSourceFailureAck, otherMailFailure.body));
        const otherMailAttemptedAt = String(otherMailFailure.body.attempted_at);

        const otherFreshness = await search(otherHosted, otherCookie);
        assert.deepEqual(sourceOf(otherFreshness, 'billing'), {
          source: 'billing', collected: true, state: 'fresh',
          source_read_at: otherBillingRead.read_at, stale: false,
          last_event_at: null, last_attempt_at: otherBillingRead.read_at, last_error: null,
          last_failure_at: null, last_failure_reason: null, collector_notices: [],
        });
        assert.deepEqual(sourceOf(otherFreshness, 'mail'), {
          source: 'mail', collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: otherMailEventAt, last_attempt_at: otherMailAttemptedAt,
          last_error: 'source_unreachable',
          last_failure_at: otherMailAttemptedAt, last_failure_reason: 'source_unreachable', collector_notices: [],
        });

        // Primary lab sees neither the other lab's source nor its facts.
        const primaryAfterOther = await search(hosted, cookie, 'q=NO-SUCH-FRESHNESS-XYZ');
        assert.equal(primaryAfterOther.source_freshness.sources.some((entry) => entry.source === 'mail'), false);
        const primaryMail = await search(hosted, cookie, 'source=mail');
        assert.deepEqual(sourceOf(primaryMail, 'mail'), {
          source: 'mail', collected: false, state: 'unavailable', source_read_at: null, stale: false, ...NO_FACTS,
        });
        // Primary billing still has only its arrival, not the other lab's read.
        assert.deepEqual(sourceOf(primaryAfterOther, 'billing'), {
          source: 'billing', collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: billingEventAt, last_attempt_at: null, last_error: null,
          last_failure_at: null, last_failure_reason: null, collector_notices: [],
        });
        // Primary erp still carries only its own store rows.
        assert.deepEqual(sourceOf(primaryAfterOther, 'erp'), {
          source: 'erp', collected: true, state: 'fresh', source_read_at: erpRead.read_at, stale: false,
          last_event_at: null, last_attempt_at: afterReadAttemptedAt, last_error: 'source_read_failed',
          last_failure_at: afterReadAttemptedAt, last_failure_reason: 'source_read_failed', collector_notices: [],
        });
      } finally {
        await otherHosted.close();
      }

      const storedFailures = (await pool.query<{ lab_id: string; source: string; reason: string }>(
        'SELECT lab_id, source, reason FROM hosted_source_failures ORDER BY lab_id, source')).rows;
      assert.deepEqual(storedFailures, [
        { lab_id: HOSTED_LAB, source: 'erp', reason: 'source_read_failed' },
        { lab_id: OTHER_LAB, source: 'mail', reason: 'source_unreachable' },
      ]);
      for (const row of storedFailures) {
        assert.ok((SOURCE_FAILURE_REASONS as readonly string[]).includes(row.reason), row.reason);
      }
      assert.equal(JSON.stringify(storedFailures).includes(PRIVATE_PATH), false);
      assert.equal(JSON.stringify(storedFailures).includes('sk-live-fictional'), false);
      // Storage itself refuses raw collector text even if a future path bypasses the route.
      await assert.rejects(pool.query(
        `INSERT INTO hosted_source_failures (lab_id, source, attempted_at, reason)
         VALUES ($1, 'erp', clock_timestamp(), $2)`,
        [HOSTED_LAB, `ENOENT: no such file or directory, open '${PRIVATE_PATH}'`]),
      /check constraint/i);
      assert.deepEqual((await pool.query<{ lab_id: string; source: string }>(
        'SELECT lab_id, source FROM hosted_source_reads ORDER BY lab_id, source')).rows,
      [
        { lab_id: HOSTED_LAB, source: 'erp' },
        { lab_id: HOSTED_LAB, source: 'ticketing' },
        { lab_id: OTHER_LAB, source: 'billing' },
      ]);
      assert.deepEqual((await pool.query<{ lab_id: string; last_result: string; last_run_at: Date }>(
        'SELECT lab_id, last_result, last_run_at FROM hosted_worker_runs ORDER BY lab_id')).rows
        .map((row) => ({ lab_id: row.lab_id, last_result: row.last_result, last_run_at: row.last_run_at.toISOString() })),
      [
        { lab_id: HOSTED_LAB, last_result: 'ok', last_run_at: T_OK },
        { lab_id: OTHER_LAB, last_result: 'ok', last_run_at: OTHER_TICK },
      ]);
    } finally {
      await hosted.close();
    }
  });
});

test('P16D collector notices persist with confirmed reads, validate, normalize and stay lab-local', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: false, connectorToken: BILLING_TOKEN,
      nativeConnectors: [{ token: ERP_TOKEN, orgId: 'org-a', source: 'erp' }],
    });
    try {
      await pool.query(`
        INSERT INTO connector_scopes (lab_id, connector_id, org_id, source) VALUES
          ($1,'hosted-lab','org-a','billing'),
          ($1,'hosted-native','org-a','erp'),
          ($2,'hosted-lab','org-a','billing')
        ON CONFLICT DO NOTHING`, [HOSTED_LAB, OTHER_LAB]);
      const cookie = await signIn(hosted, provider, {
        subject: 'zoltra-notices-primary', email: 'notices.primary@zoltra.test', email_verified: true,
        givenName: 'Notice', familyName: 'Primary',
      });

      // Only the closed collector notice enum, unique, at most 20 entries and
      // an array shape are accepted. Rejected reports store nothing.
      for (const payload of [
        {},
        { v: '1.0', acknowledged: ['not_a_collector_notice'] },
        { v: '1.0', acknowledged: ['erp_current_snapshot_only', 'erp_current_snapshot_only'] },
        { v: '1.0', acknowledged: COLLECTOR_NOTICES.slice(0, 21) },
        { v: '1.0', acknowledged: 'erp_current_snapshot_only' },
        { v: '1.0', acknowledged: [42] },
        { v: '1.0', acknowledged: ['erp_current_snapshot_only'], source: 'erp' },
      ]) {
        const invalid = await bearer(hosted, 'POST', '/api/v1/lab/source-reads', ERP_TOKEN, payload);
        assert.equal(invalid.response.statusCode, 422, `${JSON.stringify(payload)} -> ${invalid.response.body}`);
        assert.equal(invalid.response.headers['cache-control'], 'no-store');
        assert.deepEqual(invalid.body, { error: 'invalid_source_read' });
      }
      const noneStored = await pool.query(
        'SELECT 1 FROM hosted_source_reads WHERE lab_id=$1', [HOSTED_LAB]);
      assert.equal(noneStored.rowCount, 0, 'rejected read reports write nothing');

      const first = await reportRead(hosted, ERP_TOKEN, {
        v: '1.0',
        acknowledged: ['erp_current_snapshot_only', 'agent_action_prior_revision_history_unavailable'],
      });
      assert.deepEqual(first, { v: '1.0', source: 'erp', read_at: first.read_at });
      assert.deepEqual(sourceOf(await search(hosted, cookie, 'source=erp'), 'erp').collector_notices, [
        'erp_current_snapshot_only', 'agent_action_prior_revision_history_unavailable',
      ]);
      assert.deepEqual((await pool.query<{ notices: unknown }>(
        'SELECT notices FROM hosted_source_reads WHERE lab_id=$1 AND source=$2',
        [HOSTED_LAB, 'erp'])).rows[0]!.notices, [
        'erp_current_snapshot_only', 'agent_action_prior_revision_history_unavailable',
      ]);

      // A newer confirmed read replaces the stored notices; a read with no
      // notices clears them so a quiet source shows an empty notice list.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const second = await reportRead(hosted, ERP_TOKEN, {
        v: '1.0', acknowledged: ['erp_current_snapshot_only'],
      });
      assert.ok(Date.parse(second.read_at) > Date.parse(first.read_at));
      assert.deepEqual(sourceOf(await search(hosted, cookie, 'source=erp'), 'erp').collector_notices,
        ['erp_current_snapshot_only']);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const cleared = await reportRead(hosted, ERP_TOKEN);
      assert.ok(Date.parse(cleared.read_at) > Date.parse(second.read_at));
      assert.deepEqual(sourceOf(await search(hosted, cookie, 'source=erp'), 'erp').collector_notices, []);

      // An older report never replaces newer stored notices or read time.
      const future = '2099-01-01T00:00:00.000Z';
      await pool.query(`
        UPDATE hosted_source_reads SET read_at=$3::timestamptz, notices=$4::jsonb
        WHERE lab_id=$1 AND source=$2`,
      [HOSTED_LAB, 'erp', future, JSON.stringify(['mail_current_mailbox_only'])]);
      await reportRead(hosted, ERP_TOKEN, { v: '1.0', acknowledged: ['erp_current_snapshot_only'] });
      const kept = (await pool.query<{ read_at: Date; notices: unknown }>(
        'SELECT read_at, notices FROM hosted_source_reads WHERE lab_id=$1 AND source=$2',
        [HOSTED_LAB, 'erp'])).rows[0]!;
      assert.equal(kept.read_at.toISOString(), future);
      assert.deepEqual(kept.notices, ['mail_current_mailbox_only']);
      const guarded = sourceOf(await search(hosted, cookie, 'source=erp'), 'erp');
      assert.equal(guarded.source_read_at, future);
      assert.deepEqual(guarded.collector_notices, ['mail_current_mailbox_only']);

      // Stored JSONB is re-normalized on read: unknown codes drop, duplicates
      // collapse and order is preserved, so storage cannot widen the contract.
      await pool.query(`
        UPDATE hosted_source_reads SET read_at=clock_timestamp(), notices=$3::jsonb
        WHERE lab_id=$1 AND source=$2`,
      [HOSTED_LAB, 'erp', JSON.stringify([
        'not_a_collector_notice', 'mail_current_mailbox_only', 'mail_current_mailbox_only',
        'erp_current_snapshot_only',
      ])]);
      assert.deepEqual(sourceOf(await search(hosted, cookie, 'source=erp'), 'erp').collector_notices,
        ['mail_current_mailbox_only', 'erp_current_snapshot_only']);

      // Another lab's read notices never appear in this lab's freshness.
      const otherProvider = new FixtureAuthKitProvider();
      const otherHosted = await createHostedApp({
        pool, provider: otherProvider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
        labId: OTHER_LAB, seed: false, migrations: false, connectorToken: OTHER_BILLING_TOKEN,
      });
      try {
        const otherCookie = await signIn(otherHosted, otherProvider, {
          subject: 'zoltra-notices-other', email: 'notices.other@zoltra.test', email_verified: true,
          givenName: 'Notice', familyName: 'Other',
        });
        await reportRead(otherHosted, OTHER_BILLING_TOKEN, {
          v: '1.0', acknowledged: ['agent_action_prior_revision_history_unavailable'],
        });
        assert.deepEqual(
          sourceOf(await search(otherHosted, otherCookie, 'source=billing'), 'billing').collector_notices,
          ['agent_action_prior_revision_history_unavailable']);
        assert.deepEqual(
          sourceOf(await search(hosted, cookie, 'source=billing'), 'billing').collector_notices, []);
        assert.deepEqual(
          sourceOf(await search(hosted, cookie, 'source=erp'), 'erp').collector_notices,
          ['mail_current_mailbox_only', 'erp_current_snapshot_only']);
      } finally {
        await otherHosted.close();
      }
    } finally {
      await hosted.close();
    }
  });
});
