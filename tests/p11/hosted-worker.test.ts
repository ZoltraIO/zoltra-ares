import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import {
  createHostedApp, enqueueHostedDueRechecks, HOSTED_LAB, HostedApprovals,
  hostedConnectorDelivery,
} from '../../apps/api/hosted.js';
import { HttpDefenderAdapter, parseDefenderOrigin } from '../../apps/api/defender-http.js';
import { runWorkerTick, sourcesAwaitingBatch, turnsAwaitingWork } from '../../apps/api/hosted-worker-core.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import { FixtureToolDefender } from '../../packages/p08/fixture.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { DefenderTurns } from '../../packages/p06/turns.js';
import { baseConfig, staffConfig, STAFF } from '../p03/fixture.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-worker-test-session-secret-at-least-thirty-two-bytes';
const DEFENDER_TOKEN = 'focused-private-defender-token-value';
const CONNECTOR_TOKEN = 'focused-hosted-connector-token-value';
const FINANCE_ID = 'p03.finance@org-a.ares.test';
const BILLING_ID = 'p03.billing@org-a.ares.test';
const TOOL_CONFIG = baseConfig({
  labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
  erpBaseUrl: 'http://127.0.0.1:18080', siteId: 'org-a', company: 'Org A Customer Books',
  timeZone: 'UTC',
  staff: [
    staffConfig({ staff: STAFF.supportA, role: 'support', zammad_user_id: 7, zammad_login: 'support.agent@ares.test' }),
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

function record(nativeId: string, invoice: string, amount: number, occurredAt: string) {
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
    facts: { invoice_number: invoice, amount_minor: amount, currency: 'USD' },
  };
}

type DefenderCall = { method: string; path: string; authorized: boolean };

// Loopback HTTP wrapper around the public contract example. It exercises the
// real server-side HTTP adapter and worker ticks without any external network.
async function startFakeDefender(lab: string) {
  const example = new ExampleDefender(lab);
  const calls: DefenderCall[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const authorized = req.headers.authorization === `Bearer ${DEFENDER_TOKEN}`;
    calls.push({ method: req.method ?? '', path: url.pathname, authorized });
    if (!authorized) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"defender_auth_required"}');
      return;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    let body: unknown;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    if (parts.length === 5 && parts[0] === 'v1' && parts[1] === 'labs' && parts[3] === 'turns') {
      const reply = example.handle(req.method as 'PUT' | 'GET' | 'DELETE', parts[2]!, parts[4]!, body);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 1;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    complete: (turnId: string) => example.complete(turnId),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('P11 hosted worker: connector ingest wakes the durable worker and the defender result reaches Shift', async (t) => {
  await disposableLab(async (_store, pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
      connectorToken: CONNECTOR_TOKEN,
    });
    const adapter = new HttpDefenderAdapter({ origin: fake.origin, token: DEFENDER_TOKEN });
    const turns = new DefenderTurns({ pool, adapter });
    const batches = new DefenderBatches({ pool, turns, labId: HOSTED_LAB });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-worker-operator', email: 'worker.operator@zoltra.test', email_verified: true,
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-worker-viewer', email: 'worker.viewer@zoltra.test', email_verified: true,
      });
      const viewerMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: viewer } });
      const viewerId = viewerMe.json<{ principal_id: string }>().principal_id;

      // Connector ingest requires its own bearer token; a session cookie alone
      // and a wrong token are refused.
      const fresh = record('ticket-worker-0001', 'PI-WORKER-0001', 44100, '2026-12-22T10:15:00.000Z');
      const upload = { v: '1.0', cursor: 1, record: fresh };
      const noToken = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations', headers: { cookie: operator }, payload: upload,
      });
      assert.equal(noToken.statusCode, 401);
      assert.deepEqual(noToken.json(), { error: 'connector_auth' });
      const wrongToken = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: 'Bearer not-the-connector-token' }, payload: upload,
      });
      assert.equal(wrongToken.statusCode, 401);
      const invalid = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` }, payload: { v: '1.0' },
      });
      assert.equal(invalid.statusCode, 422);
      const poll = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/work/claim',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` }, payload: { v: '1.0' },
      });
      assert.equal(poll.statusCode, 200, poll.body);
      assert.deepEqual(poll.json(), { v: '1.0', work: null });

      // A viewer session cannot invoke the worker or ingest paths, and the
      // observer role cannot reach connector ingest with a cookie.
      const ingest = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` }, payload: upload,
      });
      assert.equal(ingest.statusCode, 200, ingest.body);
      const ref = ingest.json<{ observation: { ref: string } }>().observation.ref;
      const replay = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` }, payload: upload,
      });
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json<{ duplicate: boolean }>().duplicate, true);

      assert.deepEqual(await sourcesAwaitingBatch(pool, HOSTED_LAB), ['billing']);
      assert.ok((await turnsAwaitingWork(pool, HOSTED_LAB)).length === 0);

      // First tick batches committed arrivals in arrival order and dispatches
      // the persisted observe turn through the real HTTP adapter.
      const first = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(first.batches_dispatched, 1);
      assert.equal(first.batch_errors.length, 0);
      assert.deepEqual(await sourcesAwaitingBatch(pool, HOSTED_LAB), []);
      const { rows: [part] } = await pool.query<{ turn_id: string; observation_refs: string[] }>(
        `SELECT turn_id, observation_refs FROM p06_batch_parts WHERE lab_id=$1 ORDER BY part`, [HOSTED_LAB]);
      assert.ok(part);
      assert.equal(part.observation_refs.includes(ref), true);
      assert.ok(fake.calls.some((call) => call.method === 'PUT' && call.authorized && call.path.endsWith(`/${part.turn_id}`)));

      // The defender answers on a later poll; the result is applied once and the
      // attributed result reaches Shift and the case view.
      let pending = await turnsAwaitingWork(pool, HOSTED_LAB);
      assert.deepEqual(pending, [part.turn_id]);
      fake.complete(part.turn_id);
      const second = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(second.turns[0]?.outcome, 'advanced');
      assert.equal(second.turns[0]?.status, 'completed');
      assert.deepEqual(await turnsAwaitingWork(pool, HOSTED_LAB), []);
      const { rows: [cursor] } = await pool.query<{ cursor_seq: string }>(
        `SELECT cursor_seq::text AS cursor_seq FROM p06_source_cursors WHERE lab_id=$1 AND source='billing'`, [HOSTED_LAB]);
      assert.ok(Number(cursor?.cursor_seq) >= 1);

      // A repeat tick is idle (no duplicate dispatch or side effect).
      const repeat = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(repeat.batches_dispatched, 0);
      assert.equal(repeat.turns.length, 0);

      const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: operator } });
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftBody = shift.json<{
        defender: {
          status: { connection: string; mode: string };
          results: Array<{ turn_id: string; defender_label: string; evidence_refs: string[]; outputs: Array<{ observed_behavior: string; why: string }> }>;
        };
      }>();
      assert.equal(shiftBody.defender.status.connection, 'connected');
      assert.ok(shiftBody.defender.results.length >= 1);
      const result = shiftBody.defender.results.find((entry) => entry.turn_id === part.turn_id);
      assert.ok(result, 'defender result for the completed turn');
      assert.equal(result!.defender_label, 'Lab defender');
      assert.equal(result!.outputs[0]?.observed_behavior, 'Invoice dispute recorded');
      assert.ok(result!.evidence_refs.length >= 1);
      assert.ok(result!.evidence_refs.every((cited) => part.observation_refs.includes(cited)));

      // Case view and defender observe turns are backed by the same persisted turn.
      const opened = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: operator },
        payload: { v: '1.0', request_id: 'worker-case-open', evidence_ref: ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;
      const caseTurns = await hosted.inject({
        method: 'GET', url: `/api/v1/cases/${encodeURIComponent(caseId)}/observe-turns`, headers: { cookie: operator },
      });
      assert.equal(caseTurns.statusCode, 200, caseTurns.body);
      const turnsBody = caseTurns.json<{
        turns: Array<{
          status: string | null;
          result: { state: string; outputs: Array<{ type: string }> } | null;
        }>;
      }>();
      assert.equal(turnsBody.turns.length, 1);
      const observed = turnsBody.turns[0]!;
      assert.equal(observed.status, 'completed');
      assert.equal(observed.result?.state, 'applied');
      assert.equal(observed.result?.outputs[0]?.type, 'finding');

      // A viewer may read the defender status but cannot request turns.
      await pool.query(`UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2`,
        [HOSTED_LAB, viewerId]);
      const viewerStatus = await hosted.inject({ method: 'GET', url: '/api/v1/defender/status', headers: { cookie: viewer } });
      assert.equal(viewerStatus.statusCode, 200);
      assert.equal(viewerStatus.json<{ connection: string }>().connection, 'connected');
      const viewerTurn = await hosted.inject({
        method: 'POST', url: '/api/v1/defender/turns', headers: { cookie: viewer },
        payload: { v: '1.0', request_id: 'viewer-turn-1', evidence_ref: ref },
      });
      assert.equal(viewerTurn.statusCode, 403);
      assert.equal((await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: viewer } }))
        .json<{ principal_id: string }>().principal_id, viewerId);
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P11 hosted defender message turns answer chat and inquiry questions without write or approval authority', async () => {
  await disposableLab(async (_store, pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
      connectorToken: CONNECTOR_TOKEN,
    });
    const adapter = new HttpDefenderAdapter({ origin: fake.origin, token: DEFENDER_TOKEN });
    const turns = new DefenderTurns({
      pool, adapter, commanderId: 'lab-defender', contextId: 'copperline-lab',
    });
    const batches = new DefenderBatches({
      pool, turns, labId: HOSTED_LAB, commanderId: 'lab-defender', contextId: 'copperline-lab',
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-msg-operator', email: 'msg.operator@zoltra.test', email_verified: true,
      });
      const ingest = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` },
        payload: {
          v: '1.0', cursor: 1,
          record: record('ticket-msg-0001', 'PI-MSG-0001', 52000, '2026-12-22T11:00:00.000Z'),
        },
      });
      assert.equal(ingest.statusCode, 200, ingest.body);
      const ref = ingest.json<{ observation: { ref: string } }>().observation.ref;
      const opened = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: operator },
        payload: { v: '1.0', request_id: 'msg-case-open', evidence_ref: ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      // The analyst message is stored once in the private thread and queued as a
      // durable message turn scoped to the case evidence only.
      const posted = await hosted.inject({
        method: 'POST', url: '/api/v1/conversations/messages', headers: { cookie: operator },
        payload: {
          v: '1.0', request_id: 'msg-chat-1', case_id: caseId,
          body: 'What does the recorded evidence show about this invoice?', object_ref: caseId,
        },
      });
      assert.equal(posted.statusCode, 200, posted.body);
      const chatMessage = posted.json<{ message_id: string; author_id: string; can_approve: boolean }>();
      assert.equal(chatMessage.can_approve, false);
      const { rows: [turnRow] } = await pool.query<{
        turn_id: string;
        packet: {
          kind: string; batch?: unknown;
          conversation: { thread_id: string; message_id: string; analyst_id: string; object_ref: string | null };
          observations: Array<{ ref: string }>;
        };
      }>(`SELECT turn_id, packet FROM p06_defender_turns
          WHERE lab_id=$1 AND packet->>'kind'='message'`, [HOSTED_LAB]);
      assert.ok(turnRow);
      assert.equal(turnRow.packet.conversation.thread_id, caseId);
      assert.equal(turnRow.packet.conversation.message_id, chatMessage.message_id);
      assert.equal(turnRow.packet.conversation.object_ref, caseId);
      assert.equal(turnRow.packet.batch, undefined);
      assert.deepEqual(turnRow.packet.observations.map((o) => o.ref), [ref]);

      // Worker dispatches the turn, polls until the defender completes it, then
      // writes the defender reply into the same private thread once.
      const tick1 = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(tick1.turns.find((t) => t.turn_id === turnRow.turn_id)?.status, 'accepted');
      assert.equal(tick1.message_replies, 0);
      fake.complete(turnRow.turn_id);
      const tick2 = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(tick2.turns.find((t) => t.turn_id === turnRow.turn_id)?.status, 'completed');
      assert.equal(tick2.message_replies, 1);
      const conversation = await hosted.inject({
        method: 'GET',
        url: `/api/v1/conversations?case_id=${encodeURIComponent(caseId)}&object_ref=${encodeURIComponent(caseId)}`,
        headers: { cookie: operator },
      });
      assert.equal(conversation.statusCode, 200, conversation.body);
      const messages = conversation.json<{
        messages: Array<{ author_id: string; body: string; can_approve: boolean; message_id: string }>;
      }>().messages;
      assert.equal(messages.length, 2);
      assert.equal(messages[0]!.author_id === 'lab-defender', false);
      assert.equal(messages[1]!.author_id, 'lab-defender');
      assert.equal(messages[1]!.can_approve, false);
      assert.ok(messages[1]!.body.includes('Fixture defender answer'));
      assert.ok(messages[1]!.body.includes(`Cited records: ${ref}`));
      const tick3 = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(tick3.message_replies, 0);

      // Inquiries with a configured defender queue message turns per question and
      // stay pending until the worker records the validated read-only answers.
      const inquiry = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${caseId}/inquiries`, headers: { cookie: operator },
        payload: {
          v: '1.0', request_id: 'msg-inquiry-1', case_id: caseId,
          questions: [
            { question_id: 'q-evidence', question: 'What does the evidence record show?' },
            { question_id: 'q-gap', question: 'What remains unknown from the record?' },
          ],
        },
      });
      assert.equal(inquiry.statusCode, 200, inquiry.body);
      const inquiryBody = inquiry.json<{
        inquiry_id: string; questions: Array<{ question_id: string; status: string }>;
      }>();
      assert.equal(inquiryBody.questions.every((q) => q.status === 'pending'), true);
      const { rows: inquiryTurns } = await pool.query<{ turn_id: string; question_id: string }>(`
        SELECT turn_id, packet->'conversation'->>'message_id' AS question_id
        FROM p06_defender_turns
        WHERE lab_id=$1 AND packet->'conversation'->>'thread_id'=$2
        ORDER BY question_id`, [HOSTED_LAB, inquiryBody.inquiry_id]);
      assert.deepEqual(inquiryTurns.map((row) => row.question_id), ['q-evidence', 'q-gap']);
      await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      for (const row of inquiryTurns) fake.complete(row.turn_id);
      const applied = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(applied.inquiry_results, 2);
      const listing = await hosted.inject({
        method: 'GET', url: `/api/v1/cases/${caseId}/inquiries`, headers: { cookie: operator },
      });
      assert.equal(listing.statusCode, 200, listing.body);
      const stored = listing.json<{
        inquiries: Array<{
          inquiry_id: string;
          questions: Array<{
            question_id: string; status: string;
            result: { finding: string; evidence_refs: string[] } | null;
          }>;
        }>;
      }>().inquiries.find((entry) => entry.inquiry_id === inquiryBody.inquiry_id);
      assert.ok(stored);
      assert.equal(stored!.questions.every((q) => q.status === 'completed'), true);
      assert.deepEqual(stored!.questions[0]!.result?.evidence_refs, [ref]);
      assert.ok(stored!.questions[0]!.result?.finding.includes('Fixture defender answer'));

      // A viewer cannot post a chat message or start an inquiry.
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-msg-viewer', email: 'msg.viewer@zoltra.test', email_verified: true,
      });
      const viewerMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: viewer } });
      const viewerId = viewerMe.json<{ principal_id: string }>().principal_id;
      await pool.query(`UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2`,
        [HOSTED_LAB, viewerId]);
      const viewerPost = await hosted.inject({
        method: 'POST', url: '/api/v1/conversations/messages', headers: { cookie: viewer },
        payload: { v: '1.0', request_id: 'msg-chat-viewer', case_id: caseId, body: 'Can a viewer post?', object_ref: caseId },
      });
      assert.equal(viewerPost.statusCode, 403);
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P11 hosted worker: autonomous defender tool turn under a standing grant drives a narrow hold without member initiation', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: TOOL_CONFIG,
    });
    try {
      const owner = await signIn(hosted, provider, {
        subject: 'zoltra-tool-owner', email: 'tool.owner@zoltra.test', email_verified: true,
      });
      const ownerMe = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: owner } });
      const ownerId = ownerMe.json<{ principal_id: string }>().principal_id;
      await pool.query(`UPDATE memberships SET role='owner' WHERE lab_id=$1 AND principal_id=$2`,
        [HOSTED_LAB, ownerId]);

      const uploaded = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` },
        payload: {
          v: '1.0', cursor: 1,
          record: record('ticket-toolw-0001', 'PI-TOOLW-0001', 31000, '2026-12-22T09:50:00.000Z'),
        },
      });
      assert.equal(uploaded.statusCode, 200, uploaded.body);
      const ref = uploaded.json<{ observation: { ref: string } }>().observation.ref;
      const opened = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: owner },
        payload: { v: '1.0', request_id: 'toolw-open', evidence_ref: ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      const nowMs = Date.now();
      const granted = await hosted.inject({
        method: 'POST', url: '/api/v1/authority/changes', headers: { cookie: owner },
        payload: {
          v: '1.0', request_id: 'toolw-grant-1', kind: 'enable_grant', expected_revision: 0,
          grant_id: 'grant-toolw-1', action: 'bill.hold', org_id: 'org-a',
          invoice_class: 'supplier_invoice', allowed_targets: ['org-a:ap:PI-TOOLW-0001'],
          exclusions: ['release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
            'autonomous_grant_change'],
          evidence_condition: 'approval_payee_mismatch_at_current_revision',
          limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
          allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
          valid_from: new Date(nowMs - 3600_000).toISOString(),
          valid_until: new Date(nowMs + 24 * 3600_000).toISOString(),
          reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
          expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
        },
      });
      assert.equal(granted.statusCode, 200, granted.body);

      const REV = '2026-12-22T10:00:00.000000Z';
      const recorded = await hosted.inject({
        method: 'POST', url: '/api/v1/approvals', headers: { cookie: owner },
        payload: {
          v: '1.0',
          approval: {
            org_id: 'org-a', invoice_name: 'PI-TOOLW-0001', invoice_class: 'supplier_invoice',
            invoice_revision: REV, approval_ref: 'approval-toolw-0001',
            approved_payee: 'Changed Payee LLC', approved_bill_no: 'SUP-TOOLW-0001',
            source_health: 'healthy', protected_label: false, owner_ambiguous: false,
            recorded_at: REV,
          },
          decision: {
            kind: 'attest_source_readback',
            reason: 'Operator read the independent approval source and confirmed the changed payee at this revision.',
            source_ref: `approval-source:approval-toolw-0001@${REV}`,
          },
        },
      });
      assert.equal(recorded.statusCode, 201, recorded.body);

      // A prior refused action records the legitimate peer for this target; it
      // does not block a fresh evidence-bound attempt.
      await pool.query(`
        INSERT INTO p08_actions(
          lab_id, action_id, case_id, request_id, capability, target_ref,
          expected_target_revision, status, revision, view, created_at, updated_at)
        VALUES ($1,'act-toolw-prior',$2::uuid,'toolw-prior','bill.hold','org-a:ap:PI-TOOLW-0001',
          $3,'refused',1,$4::jsonb,now(),now())`, [
        HOSTED_LAB, caseId, REV, JSON.stringify({ request: { peer_ref: 'org-a:ap:PI-TOOLW-0002' } }),
      ]);

      const fake = new FixtureToolDefender(HOSTED_LAB, (packet) => {
        const scope = packet.authority;
        assert.ok(scope && scope.kind === 'standing_grant_scope');
        return {
          calls: [{
            call_id: 'call-hold-1', tool: 'bill.hold',
            input: {
              target_ref: scope.target_ref, peer_ref: scope.peer_ref,
              expected_target_revision: scope.expected_target_revision,
              purpose: 'Approval and payee evidence differ from the current invoice record.',
              expected_effect: 'Exclude only this invoice from the next eligible payment run.',
              impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
              undo: 'Finance review and release under its own authorized identity.',
              no_reply: 'Do not broaden the hold or change any other invoice.',
              recheck_at: scope.suggested_recheck_at,
            },
          }],
          prose: 'The recorded dispute and approval mismatch support one narrow hold under the active standing grant.',
        };
      });
      const turns = new DefenderTurns({ pool });
      const batches = new DefenderBatches({ pool, turns, labId: HOSTED_LAB });
      const approvals = new HostedApprovals(pool, HOSTED_LAB);
      const actions = new BoundedActions({
        pool, config: TOOL_CONFIG, now: () => new Date().toISOString(),
        credentials: { zammadToken: () => undefined, erpToken: () => undefined },
        approvals, connector: hostedConnectorDelivery(HOSTED_LAB),
      });
      const toolTurns = new ToolTurns({
        pool, actions, adapter: fake, now: () => new Date().toISOString(),
      });

      // First tick: the worker, not a member, creates one deterministic tool
      // turn inside the grant scope and delivers the packet to the defender.
      const first = await runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches, toolTurns, approvals,
      });
      assert.equal(first.tool_turns_created, 1);
      const { rows: createdRows } = await pool.query<{
        turn_id: string; agent_id: string; packet: {
          kind: string; commander_id: string;
          authority: { kind: string; grant: { grant_id: string; revision: number }; approval: { approval_ref: string; invoice_revision: string } } | null;
          case: { case_id: string };
        };
      }>(
        `SELECT turn_id, agent_id, packet FROM p08_tool_turns WHERE lab_id=$1`, [HOSTED_LAB]);
      assert.equal(createdRows.length, 1);
      const created = createdRows[0]!;
      assert.match(created.turn_id, /^tt-[0-9a-f]{40}$/);
      assert.equal(created.agent_id, 'lab-defender');
      assert.equal(created.packet.kind, 'tool');
      assert.equal(created.packet.commander_id, 'lab-defender');
      assert.equal(created.packet.case.case_id, caseId);
      assert.equal(created.packet.authority?.kind, 'standing_grant_scope');
      assert.equal(created.packet.authority?.grant.grant_id, 'grant-toolw-1');
      assert.equal(created.packet.authority?.grant.revision, 1);
      assert.equal(created.packet.authority?.approval.approval_ref, 'approval-toolw-0001');
      assert.equal(created.packet.authority?.approval.invoice_revision, REV);
      const memberRequests = await pool.query(
        `SELECT 1 FROM p08_tool_turn_requests WHERE lab_id=$1`, [HOSTED_LAB]);
      assert.equal(memberRequests.rowCount, 0);
      const { rows: [acceptedTurn] } = await pool.query<{ document: { status: string } }>(
        `SELECT document FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2`,
        [HOSTED_LAB, created.turn_id]);
      assert.equal(acceptedTurn?.document.status, 'accepted');

      // Second tick: the defender completes the turn; ARES rechecks authority
      // and queues one narrow connector hold requested by the lab defender.
      const second = await runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches, toolTurns, approvals,
      });
      assert.equal(second.tool_turns_created, 0);
      assert.equal(second.tool_turns.find((item) => item.turn_id === created.turn_id)?.status, 'completed');
      const { rows: [completedTurn] } = await pool.query<{
        document: { status: string; calls: unknown[]; prose: string };
        result: { state: string } | null;
      }>(`SELECT document, result FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2`,
        [HOSTED_LAB, created.turn_id]);
      assert.equal(completedTurn?.document.status, 'completed');
      assert.equal(completedTurn?.document.calls.length, 1);
      assert.ok(completedTurn?.document.prose.includes('narrow hold'));
      assert.equal(completedTurn?.result?.state, 'applied');
      const { rows: callRows } = await pool.query<{
        call_id: string;
        outcome: { decision: string; reason: string | null; action_id: string | null; requested: { kind: string; by: string } };
      }>(`SELECT call_id, outcome FROM p08_tool_calls WHERE lab_id=$1 AND turn_id=$2`,
        [HOSTED_LAB, created.turn_id]);
      assert.equal(callRows.length, 1);
      assert.equal(callRows[0]?.call_id, 'call-hold-1');
      assert.equal(callRows[0]?.outcome.decision, 'allowed_by_grant');
      assert.equal(callRows[0]?.outcome.reason, 'effect_queued');
      assert.equal(callRows[0]?.outcome.requested.kind, 'agent');
      assert.equal(callRows[0]?.outcome.requested.by, 'lab-defender');
      const actionId = callRows[0]!.outcome.action_id!;
      const { rows: [actionRow] } = await pool.query<{
        status: string; reason: string | null;
        view: {
          requested: { by: string; kind: string };
          authorization: { kind: string; grant_id: string; grant_revision: number } | null;
        };
      }>(`SELECT status, view->>'reason' AS reason, view FROM p08_actions
          WHERE lab_id=$1 AND action_id=$2`, [HOSTED_LAB, actionId]);
      assert.equal(actionRow?.status, 'dispatching');
      assert.equal(actionRow?.reason, 'effect_queued');
      assert.equal(actionRow?.view.requested.by, 'lab-defender');
      assert.equal(actionRow?.view.requested.kind, 'agent');
      assert.equal(actionRow?.view.authorization?.kind, 'standing_grant');
      assert.equal(actionRow?.view.authorization?.grant_id, 'grant-toolw-1');
      assert.equal(actionRow?.view.authorization?.grant_revision, 1);
      const { rows: [actionRequest] } = await pool.query<{ requester_kind: string }>(
        `SELECT requester_kind FROM p08_action_requests WHERE lab_id=$1 AND action_id=$2`,
        [HOSTED_LAB, actionId]);
      assert.equal(actionRequest?.requester_kind, 'agent');
      const { rows: works } = await pool.query<{
        kind: string; status: string;
        payload: { target_ref: string; peer_ref: string; expected_revision: string; approval_ref: string; approval_revision: string };
      }>(`SELECT kind, status, payload FROM hosted_connector_work WHERE lab_id=$1`, [HOSTED_LAB]);
      assert.equal(works.length, 1);
      assert.equal(works[0]?.kind, 'invoice.hold');
      assert.equal(works[0]?.status, 'queued');
      assert.equal(works[0]?.payload.target_ref, 'org-a:ap:PI-TOOLW-0001');
      assert.equal(works[0]?.payload.peer_ref, 'org-a:ap:PI-TOOLW-0002');
      assert.equal(works[0]?.payload.expected_revision, REV);
      assert.equal(works[0]?.payload.approval_ref, 'approval-toolw-0001');
      assert.equal(works[0]?.payload.approval_revision, REV);

      // Repeated ticks create no second turn, action or queued work item.
      const third = await runWorkerTick({
        pool, labId: HOSTED_LAB, turns, batches, toolTurns, approvals,
        enqueueDueRechecks: () => enqueueHostedDueRechecks(pool, HOSTED_LAB),
      });
      assert.equal(third.tool_turns_created, 0);
      assert.deepEqual(third.tool_turns, []);
      assert.equal(third.rechecks_enqueued, 0);
      assert.equal((await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM p08_tool_turns WHERE lab_id=$1`, [HOSTED_LAB])).rows[0]?.n, 1);
      assert.equal((await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM p08_actions WHERE lab_id=$1`, [HOSTED_LAB])).rows[0]?.n, 2);
      assert.equal((await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM hosted_connector_work WHERE lab_id=$1`, [HOSTED_LAB])).rows[0]?.n, 1);
    } finally {
      await hosted.close();
    }
  });
});

test('HTTP defender adapter binds the configured origin and rejects malformed origins', () => {
  assert.equal(parseDefenderOrigin('https://defender.example/'), 'https://defender.example');
  assert.equal(parseDefenderOrigin('http://127.0.0.1:4010'), 'http://127.0.0.1:4010');
  assert.throws(() => parseDefenderOrigin('ftp://defender.example'), /invalid_defender_origin/);
  assert.throws(() => parseDefenderOrigin('https://user:pass@defender.example'), /invalid_defender_origin/);
  assert.throws(() => parseDefenderOrigin('https://defender.example/path'), /invalid_defender_origin/);
  assert.throws(() => new HttpDefenderAdapter({ origin: 'https://defender.example', token: 'short' }),
    /invalid_defender_token/);
});
