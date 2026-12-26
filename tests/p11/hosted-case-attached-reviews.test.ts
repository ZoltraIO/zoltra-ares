// P16C T3 hosted attached-record review readback on an isolated synthetic lab.
// These tests use the real hosted app and its real signed-in routes over a
// disposable socket-only PostgreSQL cluster. Direct stored-row inserts are used
// only for legacy or stored mixed-turn shapes that current closed writers cannot
// produce (Finding.evidence_refs max 1 and TurnDocument completed outputs max 1);
// real writes, attaches, defender turns and polls are exercised through routes.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import {
  ObservePacket, type Observation, type SourceRecord,
} from '../../packages/contracts/v1.js';
import { DefenderTurnView } from '../../packages/contracts/p06.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-case-attached-reviews-test-session-secret-at-least-thirty-two-bytes';
const DEFENDER_TOKEN = 'focused-attached-reviews-defender-token-value';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;

type ObserveTurn = {
  turn_id: string; commander_id: string; defender_label: string; created_at: string | null;
  kind: string; batch: unknown; status: string | null; connection: string;
  checked_at: string | null; outputs: Array<Record<string, unknown>>;
  error: Record<string, unknown> | null; result: Record<string, unknown> | null;
};
type ObserveTurnsRead = { v: string; lab_id: string; case_id: string; turns: ObserveTurn[] };

const RESPONSE_KEYS = ['case_id', 'lab_id', 'turns', 'v'];
const TURN_KEYS = [
  'batch', 'checked_at', 'commander_id', 'connection', 'created_at', 'defender_label',
  'error', 'kind', 'outputs', 'result', 'status', 'turn_id',
];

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

async function meOf(hosted: Hosted, cookie: string) {
  const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ principal_id: string; role: string; display_name: string }>();
}

function disputeRecord(
  nativeId: string, invoiceId: string, invoiceNumber = invoiceId,
): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: '2026-12-20T08:00:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceNumber, amount_minor: 18200, currency: 'USD' },
  };
}

function getObserveTurns(hosted: Hosted, caseId: string, cookie?: string) {
  return hosted.inject({
    method: 'GET',
    url: `/api/v1/cases/${encodeURIComponent(caseId)}/observe-turns`,
    headers: cookie ? { cookie } : {},
  });
}

function assertTurnShape(turn: ObserveTurn) {
  assert.deepEqual(Object.keys(turn).sort(), TURN_KEYS);
}

function completedOutputs(view: DefenderTurnView): unknown[] {
  assert.equal(view.document?.status, 'completed');
  assert.ok(view.document && view.document.status === 'completed');
  return view.document.outputs;
}

function assertObserveOrder(turns: ObserveTurn[]) {
  for (let index = 1; index < turns.length; index += 1) {
    const previous = turns[index - 1]!;
    const current = turns[index]!;
    const before = String(previous.created_at ?? '') > String(current.created_at ?? '')
      || (previous.created_at === current.created_at && previous.turn_id > current.turn_id);
    assert.ok(before, `${previous.turn_id} (${previous.created_at}) must sort before ${current.turn_id} (${current.created_at})`);
  }
}

type DefenderCall = { method: string; path: string; authorized: boolean };

// Loopback HTTP wrapper around the public contract example; no external network.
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

function findingOutput(
  outputId: string, refs: string[], subject: Record<string, unknown>,
): Record<string, unknown> {
  return {
    output_id: outputId, type: 'finding', evidence_refs: refs, subject,
    observed_behavior: 'Stored fixture behavior', severity: 'informational',
    why: 'Stored fixture reason grounded in the cited record.',
    contrary_evidence: [], uncertainty: 'Stored fixture uncertainty.', mappings: [],
  };
}

function messageOutput(outputId: string, refs: string[]): Record<string, unknown> {
  return {
    output_id: outputId, type: 'message', thread_id: 'stored-thread',
    message_id: 'stored-message', answer: 'Stored fixture message output.', evidence_refs: refs,
  };
}

async function seedTurn(pool: Pool, input: {
  labId: string; turnId: string; createdAt: string;
  observations: Observation[];
  document: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
}) {
  const packet = {
    v: '1.0', lab_id: input.labId, turn_id: input.turnId, created_at: input.createdAt,
    kind: 'observe', commander_id: 'lab-defender', context_id: 'copperline-lab',
    authority_revision: 0,
    batch: { batch_id: 'batch-attached-reviews-seed', part: 1, parts: 1, first_seq: 1, last_seq: 1, through_seq: 1 },
    cases: [], observations: input.observations, inputs: [], precedents: [], grants: [],
    capabilities: [], gaps: [],
  };
  assert.ok(Value.Check(ObservePacket, packet), `seeded observe packet is invalid: ${input.turnId}`);
  await pool.query(`
    INSERT INTO p06_defender_turns(lab_id,turn_id,packet,document,result,connection,checked_at)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,'connected',$6)`, [
    input.labId, input.turnId, JSON.stringify(packet),
    input.document === null ? null : JSON.stringify(input.document),
    input.result === null ? null : JSON.stringify(input.result),
    input.createdAt,
  ]);
}

test('P16C hosted attached reviews: a completed defender review of a later attached record appears once and opener reads stay unchanged', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
    });
    try {
      const operatorUser: VerifiedZoltraUser = {
        subject: 'zoltra-attached-reviews-operator-1', email: 'opal.attachedreviews@zoltra.test',
        email_verified: true, givenName: 'Opal', familyName: 'Operator',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-attached-reviews-viewer-2', email: 'vera.attachedreviews@zoltra.test',
        email_verified: true, givenName: 'Vera', familyName: 'Viewer',
      };
      const operator = await signIn(hosted, provider, operatorUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const operatorMe = await meOf(hosted, operator);
      const viewerMe = await meOf(hosted, viewer);
      assert.equal(operatorMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {},
        payload: payload as Record<string, unknown>,
      });
      const del = (url: string, cookie: string) => hosted.inject({
        method: 'DELETE', url, headers: { cookie },
      });

      const opening = await store.ingest(connector, disputeRecord('attached-reviews-open-1', 'INV-T3-OPEN'));
      const added = await store.ingest(connector, disputeRecord('attached-reviews-added-1', 'INV-T3-ADDED'));
      const addedSecond = await store.ingest(connector, disputeRecord('attached-reviews-added-2', 'INV-T3-ADDED-2'));
      // Unlinked peer on the added record's invoice; same subject as `added`, different ref.
      const peer = await store.ingest(connector, disputeRecord('attached-reviews-peer-1', 'INV-T3-ADDED'));
      // Same-invoice lookalike: different subject, matching displayed invoice number.
      const lookalike = await store.ingest(
        connector, disputeRecord('attached-reviews-lookalike-1', 'INV-T3-LOOK-1', 'INV-T3-ADDED'));

      const createTurn = async (evidenceRef: string, requestId: string) => {
        const response = await post('/api/v1/defender/turns', operator, {
          v: '1.0', request_id: requestId, evidence_ref: evidenceRef,
        });
        assert.equal(response.statusCode, 202, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'accepted');
        assert.equal(view.result, null);
        return view.turn_id;
      };
      const completeTurn = async (turnId: string) => {
        fake.complete(turnId);
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/defender/turns/${encodeURIComponent(turnId)}`,
          headers: { cookie: operator },
        });
        assert.equal(response.statusCode, 200, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'completed');
        assert.equal(view.result?.state, 'applied');
        return view;
      };
      const cancelTurn = async (turnId: string) => {
        const response = await del(`/api/v1/defender/turns/${encodeURIComponent(turnId)}`, operator);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json<DefenderTurnView>().document?.status, 'cancelled');
      };

      // Existing completed reviews for records that are not attached yet. These
      // turns exist before the case opens and their packets observe only the
      // record itself (no case snapshot).
      const addedTurnId = await createTurn(added.ref, 'attached-reviews-turn-added');
      const addedView = await completeTurn(addedTurnId);
      const lookalikeTurnId = await createTurn(lookalike.ref, 'attached-reviews-turn-lookalike');
      await completeTurn(lookalikeTurnId);
      const peerTurnId = await createTurn(peer.ref, 'attached-reviews-turn-peer');
      await completeTurn(peerTurnId);

      const opened = await post('/api/v1/cases', operator, {
        v: '1.0', request_id: 'attached-reviews-open', evidence_ref: opening.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      // Opening-record turns and statuses created through the real routes after
      // the case opens but before any attachment.
      const openerCompletedId = await createTurn(opening.ref, 'attached-reviews-turn-opener');
      const openerCompletedView = await completeTurn(openerCompletedId);
      const openerPendingId = await createTurn(opening.ref, 'attached-reviews-turn-opener-pending');
      const openerCancelledId = await createTurn(opening.ref, 'attached-reviews-turn-opener-cancelled');
      await cancelTurn(openerCancelledId);

      // A pending and a cancelled turn that observe the future attached record.
      const addedPendingId = await createTurn(added.ref, 'attached-reviews-turn-added-pending');
      const addedCancelledId = await createTurn(added.ref, 'attached-reviews-turn-added-cancelled');
      await cancelTurn(addedCancelledId);

      const excludedIds = [
        addedTurnId, lookalikeTurnId, peerTurnId, addedPendingId, addedCancelledId,
      ];

      const beforeResponse = await getObserveTurns(hosted, caseId, operator);
      assert.equal(beforeResponse.statusCode, 200, beforeResponse.body);
      assert.equal(beforeResponse.headers['cache-control'], 'no-store');
      const before = beforeResponse.json<ObserveTurnsRead>();
      assert.deepEqual(Object.keys(before).sort(), RESPONSE_KEYS);
      assert.equal(before.v, '1.0');
      assert.equal(before.lab_id, HOSTED_LAB);
      assert.equal(before.case_id, caseId);
      const beforeIds = before.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(beforeIds).size, beforeIds.length);
      assert.deepEqual([...beforeIds].sort(),
        [openerCompletedId, openerPendingId, openerCancelledId].sort());
      for (const excludedId of excludedIds) {
        assert.equal(beforeIds.includes(excludedId), false, `pre-attach leak ${excludedId}`);
        assert.equal(beforeResponse.body.includes(excludedId), false, `pre-attach body leak ${excludedId}`);
      }
      for (const turn of before.turns) assertTurnShape(turn);
      assertObserveOrder(before.turns);

      const openerCompletedRow = before.turns.find((turn) => turn.turn_id === openerCompletedId)!;
      assert.equal(openerCompletedRow.status, 'completed');
      assert.deepEqual(openerCompletedRow.outputs, completedOutputs(openerCompletedView));
      assert.deepEqual(openerCompletedRow.result, openerCompletedView.result);
      const openerPendingRow = before.turns.find((turn) => turn.turn_id === openerPendingId)!;
      assert.equal(openerPendingRow.status, 'accepted');
      assert.deepEqual(openerPendingRow.outputs, []);
      assert.equal(openerPendingRow.result, null);
      assert.equal(openerPendingRow.error, null);
      const openerCancelledRow = before.turns.find((turn) => turn.turn_id === openerCancelledId)!;
      assert.equal(openerCancelledRow.status, 'cancelled');
      assert.deepEqual(openerCancelledRow.outputs, []);
      assert.equal(openerCancelledRow.result, null);
      const openerSnapshot = before.turns.slice();

      const viewerBefore = await getObserveTurns(hosted, caseId, viewer);
      assert.equal(viewerBefore.statusCode, 200, viewerBefore.body);
      assert.deepEqual(viewerBefore.json(), before);
      const anonymous = await getObserveTurns(hosted, caseId);
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });
      const missing = await getObserveTurns(hosted, 'case-attached-reviews-missing', operator);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.deepEqual(missing.json(), { error: 'case_not_found' });

      // Attach the reviewed record through the real case change route after the
      // case is already open.
      const attachOne = await post(`/api/v1/cases/${caseId}/changes`, operator, {
        v: '1.0', request_id: 'attached-reviews-attach-1', expected_revision: 0,
        kind: 'attach', evidence_ref: added.ref, note: 'Reviewed record attached after opening.',
      });
      assert.equal(attachOne.statusCode, 200, attachOne.body);
      const snapshotOne = attachOne.json<{ revision: number; evidence_refs: string[] }>();
      assert.equal(snapshotOne.revision, 1);
      assert.deepEqual(snapshotOne.evidence_refs, [opening.ref, added.ref]);

      const afterOneOwner = await getObserveTurns(hosted, caseId, operator);
      assert.equal(afterOneOwner.statusCode, 200, afterOneOwner.body);
      assert.equal(afterOneOwner.headers['cache-control'], 'no-store');
      const afterOne = afterOneOwner.json<ObserveTurnsRead>();
      const afterOneViewer = await getObserveTurns(hosted, caseId, viewer);
      assert.equal(afterOneViewer.statusCode, 200, afterOneViewer.body);
      assert.deepEqual(afterOneViewer.json(), afterOne);
      assert.deepEqual(Object.keys(afterOne).sort(), RESPONSE_KEYS);
      const afterOneIds = afterOne.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(afterOneIds).size, afterOneIds.length);
      assert.deepEqual([...afterOneIds].sort(),
        [openerCompletedId, openerPendingId, openerCancelledId, addedTurnId].sort());
      for (const excludedId of [lookalikeTurnId, peerTurnId, addedPendingId, addedCancelledId]) {
        assert.equal(afterOneIds.includes(excludedId), false, `post-attach leak ${excludedId}`);
        assert.equal(afterOneOwner.body.includes(excludedId), false, `post-attach body leak ${excludedId}`);
      }
      for (const turn of afterOne.turns) assertTurnShape(turn);
      assertObserveOrder(afterOne.turns);
      for (const prior of openerSnapshot) {
        const current = afterOne.turns.find((turn) => turn.turn_id === prior.turn_id);
        assert.deepEqual(current, prior, `opener turn changed after attach: ${prior.turn_id}`);
      }
      const addedRow = afterOne.turns.find((turn) => turn.turn_id === addedTurnId)!;
      assert.equal(afterOne.turns.filter((turn) => turn.turn_id === addedTurnId).length, 1);
      assert.equal(addedRow.status, 'completed');
      assert.equal(addedRow.kind, 'observe');
      assert.equal(addedRow.connection, 'connected');
      assert.equal(addedRow.defender_label, 'Lab defender');
      assert.equal(addedRow.commander_id, 'lab-defender');
      assert.equal(addedRow.error, null);
      assert.deepEqual(addedRow.outputs, completedOutputs(addedView));
      assert.deepEqual(addedRow.result, addedView.result);
      const addedOutput = addedRow.outputs[0] as { type: string; evidence_refs: string[]; subject: Record<string, unknown> };
      assert.equal(addedOutput.type, 'finding');
      assert.deepEqual(addedOutput.evidence_refs, [added.ref]);
      assert.deepEqual(addedOutput.subject, added.subject);
      const { rows: [storedAdded] } = await pool.query<{
        packet: { created_at: string }; document: Record<string, unknown>;
        result: Record<string, unknown>; checked_at: Date | null;
      }>(`SELECT packet, document, result, checked_at FROM p06_defender_turns
          WHERE lab_id=$1 AND turn_id=$2`, [HOSTED_LAB, addedTurnId]);
      assert.deepEqual(addedRow.outputs, storedAdded!.document.outputs);
      assert.deepEqual(addedRow.result, storedAdded!.result);
      assert.equal(addedRow.created_at, storedAdded!.packet.created_at);
      assert.equal(addedRow.checked_at, storedAdded!.checked_at?.toISOString() ?? null);

      // A second record attached later gets a review recorded after the attach.
      const attachTwo = await post(`/api/v1/cases/${caseId}/changes`, operator, {
        v: '1.0', request_id: 'attached-reviews-attach-2', expected_revision: 1,
        kind: 'attach', evidence_ref: addedSecond.ref,
      });
      assert.equal(attachTwo.statusCode, 200, attachTwo.body);
      const snapshotTwo = attachTwo.json<{ revision: number; evidence_refs: string[] }>();
      assert.equal(snapshotTwo.revision, 2);
      assert.deepEqual(snapshotTwo.evidence_refs, [opening.ref, added.ref, addedSecond.ref]);
      const addedSecondTurnId = await createTurn(addedSecond.ref, 'attached-reviews-turn-added-second');
      const addedSecondView = await completeTurn(addedSecondTurnId);

      const afterTwoResponse = await getObserveTurns(hosted, caseId, operator);
      assert.equal(afterTwoResponse.statusCode, 200, afterTwoResponse.body);
      const afterTwo = afterTwoResponse.json<ObserveTurnsRead>();
      const afterTwoIds = afterTwo.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(afterTwoIds).size, afterTwoIds.length);
      assert.deepEqual([...afterTwoIds].sort(),
        [openerCompletedId, openerPendingId, openerCancelledId, addedTurnId, addedSecondTurnId].sort());
      for (const excludedId of [lookalikeTurnId, peerTurnId, addedPendingId, addedCancelledId]) {
        assert.equal(afterTwoIds.includes(excludedId), false, `second-attach leak ${excludedId}`);
        assert.equal(afterTwoResponse.body.includes(excludedId), false, `second-attach body leak ${excludedId}`);
      }
      for (const turn of afterTwo.turns) assertTurnShape(turn);
      assertObserveOrder(afterTwo.turns);
      for (const prior of openerSnapshot) {
        assert.deepEqual(afterTwo.turns.find((turn) => turn.turn_id === prior.turn_id), prior,
          `opener turn changed after second attach: ${prior.turn_id}`);
      }
      const addedAfter = afterTwo.turns.find((turn) => turn.turn_id === addedTurnId);
      const afterOneRow = afterOne.turns.find((turn) => turn.turn_id === addedTurnId);
      assert.deepEqual(addedAfter, afterOneRow);
      const addedSecondRow = afterTwo.turns.find((turn) => turn.turn_id === addedSecondTurnId)!;
      assert.equal(afterTwo.turns.filter((turn) => turn.turn_id === addedSecondTurnId).length, 1);
      assert.equal(addedSecondRow.status, 'completed');
      const addedSecondOutput = addedSecondRow.outputs[0] as { evidence_refs: string[] };
      assert.deepEqual(addedSecondOutput.evidence_refs, [addedSecond.ref]);
      assert.deepEqual(addedSecondRow.outputs, completedOutputs(addedSecondView));
      assert.deepEqual(addedSecondRow.result, addedSecondView.result);
      const viewerAfterTwo = await getObserveTurns(hosted, caseId, viewer);
      assert.equal(viewerAfterTwo.statusCode, 200, viewerAfterTwo.body);
      assert.deepEqual(viewerAfterTwo.json(), afterTwo);
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P16C hosted attached reviews: opening-record statuses and subject matches stay unchanged with no attachments', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-attached-status-operator-1', email: 'opal.status@zoltra.test',
        email_verified: true, givenName: 'Opal', familyName: 'Status',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-attached-status-viewer-2', email: 'vera.status@zoltra.test',
        email_verified: true,
      });
      const operatorMe = await meOf(hosted, operator);
      const viewerMe = await meOf(hosted, viewer);
      assert.equal(operatorMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const post = (url: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie: operator },
        payload: payload as Record<string, unknown>,
      });

      const opening = await store.ingest(connector, disputeRecord('attached-status-open-1', 'INV-T3-STATUS-OPEN'));
      const sameSubject = await store.ingest(connector, disputeRecord('attached-status-peer-1', 'INV-T3-STATUS-OPEN'));
      const otherInvoice = await store.ingest(connector, disputeRecord('attached-status-other-1', 'INV-T3-STATUS-OTHER'));

      const opened = await post('/api/v1/cases', {
        v: '1.0', request_id: 'attached-status-open', evidence_ref: opening.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      const createTurn = async (evidenceRef: string, requestId: string) => {
        const response = await post('/api/v1/defender/turns', {
          v: '1.0', request_id: requestId, evidence_ref: evidenceRef,
        });
        assert.equal(response.statusCode, 202, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        return view.turn_id;
      };
      const completeTurn = async (turnId: string) => {
        fake.complete(turnId);
        const response = await hosted.inject({
          method: 'GET', url: `/api/v1/defender/turns/${encodeURIComponent(turnId)}`,
          headers: { cookie: operator },
        });
        assert.equal(response.statusCode, 200, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'completed');
        assert.equal(view.result?.state, 'applied');
        return view;
      };

      const completedId = await createTurn(opening.ref, 'attached-status-turn-completed');
      const completedView = await completeTurn(completedId);
      const acceptedId = await createTurn(opening.ref, 'attached-status-turn-accepted');
      const cancelledId = await createTurn(opening.ref, 'attached-status-turn-cancelled');
      const cancelledResponse = await hosted.inject({
        method: 'DELETE', url: `/api/v1/defender/turns/${encodeURIComponent(cancelledId)}`,
        headers: { cookie: operator },
      });
      assert.equal(cancelledResponse.statusCode, 200, cancelledResponse.body);
      assert.equal(cancelledResponse.json<DefenderTurnView>().document?.status, 'cancelled');
      const failedId = await createTurn(opening.ref, 'attached-status-turn-failed');
      const failure = {
        code: 'defender_unavailable', retryable: true,
        summary: 'Fixture defender could not complete the stored review.',
      };
      await pool.query(`UPDATE p06_defender_turns SET document=$3::jsonb, result=NULL
        WHERE lab_id=$1 AND turn_id=$2`, [HOSTED_LAB, failedId, JSON.stringify({
        v: '1.0', lab_id: HOSTED_LAB, turn_id: failedId,
        updated_at: '2026-12-25T12:00:00.000Z', status: 'failed', error: failure,
      })]);
      // Existing opening-record subject match: same org/source/native_invoice_id
      // as the opening record, different stored observation ref.
      const subjectMatchedId = await createTurn(sameSubject.ref, 'attached-status-turn-subject');
      const subjectMatchedView = await completeTurn(subjectMatchedId);
      const otherCompletedId = await createTurn(otherInvoice.ref, 'attached-status-turn-other');
      await completeTurn(otherCompletedId);

      const caseRead = await hosted.inject({
        method: 'GET', url: `/api/v1/cases/${caseId}`, headers: { cookie: operator },
      });
      assert.equal(caseRead.statusCode, 200, caseRead.body);
      assert.deepEqual(caseRead.json<{ case: { evidence_refs: string[] } }>().case.evidence_refs, [opening.ref]);

      const response = await getObserveTurns(hosted, caseId, operator);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      const body = response.json<ObserveTurnsRead>();
      assert.deepEqual(Object.keys(body).sort(), RESPONSE_KEYS);
      const ids = body.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual([...ids].sort(),
        [completedId, acceptedId, cancelledId, failedId, subjectMatchedId].sort());
      assert.equal(ids.includes(otherCompletedId), false);
      assert.equal(response.body.includes(otherCompletedId), false);
      for (const turn of body.turns) assertTurnShape(turn);
      assertObserveOrder(body.turns);

      const completedRow = body.turns.find((turn) => turn.turn_id === completedId)!;
      assert.equal(completedRow.status, 'completed');
      assert.deepEqual(completedRow.outputs, completedOutputs(completedView));
      assert.deepEqual(completedRow.result, completedView.result);
      const acceptedRow = body.turns.find((turn) => turn.turn_id === acceptedId)!;
      assert.equal(acceptedRow.status, 'accepted');
      assert.deepEqual(acceptedRow.outputs, []);
      assert.equal(acceptedRow.result, null);
      assert.equal(acceptedRow.error, null);
      const cancelledRow = body.turns.find((turn) => turn.turn_id === cancelledId)!;
      assert.equal(cancelledRow.status, 'cancelled');
      assert.deepEqual(cancelledRow.outputs, []);
      assert.equal(cancelledRow.result, null);
      const failedRow = body.turns.find((turn) => turn.turn_id === failedId)!;
      assert.equal(failedRow.status, 'failed');
      assert.deepEqual(failedRow.outputs, []);
      assert.equal(failedRow.result, null);
      assert.deepEqual(failedRow.error, failure);
      const subjectRow = body.turns.find((turn) => turn.turn_id === subjectMatchedId)!;
      assert.equal(subjectRow.status, 'completed');
      assert.deepEqual(subjectRow.outputs, completedOutputs(subjectMatchedView));
      assert.deepEqual(subjectRow.result, subjectMatchedView.result);
      assert.equal(subjectRow.outputs.length, 1);
      assert.deepEqual((subjectRow.outputs[0] as { evidence_refs: string[] }).evidence_refs, [sameSubject.ref]);

      const viewerRead = await getObserveTurns(hosted, caseId, viewer);
      assert.equal(viewerRead.statusCode, 200, viewerRead.body);
      assert.deepEqual(viewerRead.json(), body);
      const anonymous = await getObserveTurns(hosted, caseId);
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });
      const missing = await getObserveTurns(hosted, 'case-attached-status-missing', operator);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.deepEqual(missing.json(), { error: 'case_not_found' });
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P16C hosted attached reviews: stored mixed turns keep only attached citations, multiple matches yield one result, and other cases or labs never leak', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: true,
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-attached-mixed-operator-1', email: 'opal.mixed@zoltra.test',
        email_verified: true, givenName: 'Opal', familyName: 'Mixed',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-attached-mixed-viewer-2', email: 'vera.mixed@zoltra.test',
        email_verified: true,
      });
      const viewerMe = await meOf(hosted, viewer);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {},
        payload: payload as Record<string, unknown>,
      });

      const opening = await store.ingest(connector, disputeRecord('attached-mixed-open-1', 'INV-T3-MIX-OPEN'));
      const attachedA = await store.ingest(connector, disputeRecord('attached-mixed-a-1', 'INV-T3-MIX-A'));
      const attachedB = await store.ingest(connector, disputeRecord('attached-mixed-b-1', 'INV-T3-MIX-B'));
      const peer = await store.ingest(connector, disputeRecord('attached-mixed-peer-1', 'INV-T3-MIX-PEER'));
      const lookalike = await store.ingest(
        connector, disputeRecord('attached-mixed-lookalike-1', 'INV-T3-MIX-LOOK', 'INV-T3-MIX-A'));
      const case2Opening = await store.ingest(connector, disputeRecord('attached-mixed-case2-1', 'INV-T3-MIX-CASE2'));

      const opened = await post('/api/v1/cases', operator, {
        v: '1.0', request_id: 'attached-mixed-open', evidence_ref: opening.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;
      const attachA = await post(`/api/v1/cases/${caseId}/changes`, operator, {
        v: '1.0', request_id: 'attached-mixed-attach-a', expected_revision: 0,
        kind: 'attach', evidence_ref: attachedA.ref,
      });
      assert.equal(attachA.statusCode, 200, attachA.body);
      assert.equal(attachA.json<{ revision: number }>().revision, 1);
      const attachB = await post(`/api/v1/cases/${caseId}/changes`, operator, {
        v: '1.0', request_id: 'attached-mixed-attach-b', expected_revision: 1,
        kind: 'attach', evidence_ref: attachedB.ref,
      });
      assert.equal(attachB.statusCode, 200, attachB.body);
      const snapshotB = attachB.json<{ revision: number; evidence_refs: string[] }>();
      assert.equal(snapshotB.revision, 2);
      assert.deepEqual(snapshotB.evidence_refs, [opening.ref, attachedA.ref, attachedB.ref]);

      const openedCase2 = await post('/api/v1/cases', operator, {
        v: '1.0', request_id: 'attached-mixed-open-case2', evidence_ref: case2Opening.ref,
      });
      assert.equal(openedCase2.statusCode, 201, openedCase2.body);
      const case2Id = openedCase2.json<{ case_id: string }>().case_id;

      // Stored mixed review turn: completed document and result carry findings
      // citing both attached records plus outputs about unrelated records and a
      // message output citing an attached ref. Only finding outputs citing
      // attached refs may be returned.
      const mixedOutputs = [
        findingOutput('mixed-finding-a', [attachedA.ref], attachedA.subject),
        messageOutput('mixed-message-a', [attachedA.ref]),
        findingOutput('mixed-finding-both', [attachedA.ref, attachedB.ref], attachedA.subject),
        findingOutput('mixed-finding-peer', [peer.ref], peer.subject),
        findingOutput('mixed-finding-lookalike', [lookalike.ref], lookalike.subject),
      ];
      const mixedKept = [mixedOutputs[0]!, mixedOutputs[2]!];
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-mixed-both',
        createdAt: '2026-12-25T10:00:00.000Z',
        observations: [attachedA, attachedB],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-mixed-both',
          updated_at: '2026-12-25T10:01:00.000Z', status: 'completed', outputs: mixedOutputs,
        },
        result: { state: 'stale', outputs: mixedOutputs, recorded_at: '2026-12-25T10:05:00.000Z' },
      });
      const multiRefFinding = findingOutput('multi-ref-finding', [attachedA.ref, attachedB.ref], attachedA.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-multi-ref',
        createdAt: '2026-12-25T10:10:00.000Z',
        observations: [attachedA, attachedB],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-multi-ref',
          updated_at: '2026-12-25T10:11:00.000Z', status: 'completed', outputs: [multiRefFinding],
        },
        result: { state: 'applied', outputs: [multiRefFinding], recorded_at: '2026-12-25T10:15:00.000Z' },
      });
      // A packet observing an attached ref with a completed finding that cites
      // only an unrelated peer is not a completed review of the attached ref.
      const peerOnlyOutput = findingOutput('peer-only-finding', [peer.ref], peer.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-packet-ref-peer',
        createdAt: '2026-12-25T10:20:00.000Z',
        observations: [attachedA, peer],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-packet-ref-peer',
          updated_at: '2026-12-25T10:21:00.000Z', status: 'completed', outputs: [peerOnlyOutput],
        },
        result: { state: 'applied', outputs: [peerOnlyOutput], recorded_at: '2026-12-25T10:25:00.000Z' },
      });
      // A same-invoice lookalike record that was never attached is not a match.
      const lookalikeOutput = findingOutput('lookalike-finding', [lookalike.ref], lookalike.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-lookalike',
        createdAt: '2026-12-25T10:30:00.000Z',
        observations: [lookalike],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-lookalike',
          updated_at: '2026-12-25T10:31:00.000Z', status: 'completed', outputs: [lookalikeOutput],
        },
        result: { state: 'applied', outputs: [lookalikeOutput], recorded_at: '2026-12-25T10:35:00.000Z' },
      });
      // Completed observe document whose only output is a message citing an
      // attached ref is not a finding review.
      const messageOnly = messageOutput('message-only-output', [attachedA.ref]);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-message-only',
        createdAt: '2026-12-25T10:40:00.000Z',
        observations: [attachedA],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-message-only',
          updated_at: '2026-12-25T10:41:00.000Z', status: 'completed', outputs: [messageOnly],
        },
        result: { state: 'applied', outputs: [messageOnly], recorded_at: '2026-12-25T10:45:00.000Z' },
      });
      // Accepted turn observing an attached ref has no completed review yet.
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-accepted-attached',
        createdAt: '2026-12-25T10:50:00.000Z',
        observations: [attachedA],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-accepted-attached',
          updated_at: '2026-12-25T10:50:00.000Z', status: 'accepted',
        },
        result: null,
      });
      // Completed document citing an attached ref with no stored result row.
      const noResultOutput = findingOutput('no-result-finding', [attachedA.ref], attachedA.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-no-result',
        createdAt: '2026-12-25T11:00:00.000Z',
        observations: [attachedA],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-no-result',
          updated_at: '2026-12-25T11:00:00.000Z', status: 'completed', outputs: [noResultOutput],
        },
        result: null,
      });
      // Same created_at tie-break pair: ordered by turn_id descending.
      const orderAOutput = findingOutput('order-a-finding', [attachedB.ref], attachedB.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-order-a',
        createdAt: '2026-12-25T11:00:00.000Z',
        observations: [attachedB],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-order-a',
          updated_at: '2026-12-25T11:00:00.000Z', status: 'completed', outputs: [orderAOutput],
        },
        result: { state: 'applied', outputs: [orderAOutput], recorded_at: '2026-12-25T11:01:00.000Z' },
      });
      const orderBOutput = findingOutput('order-b-finding', [attachedB.ref], attachedB.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-order-b',
        createdAt: '2026-12-25T11:00:00.000Z',
        observations: [attachedB],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-order-b',
          updated_at: '2026-12-25T11:00:00.000Z', status: 'completed', outputs: [orderBOutput],
        },
        result: { state: 'applied', outputs: [orderBOutput], recorded_at: '2026-12-25T11:01:00.000Z' },
      });
      // Opener-matched stored mixed turn keeps its stored outputs and result
      // unchanged (existing opening-record behavior).
      const openerOutputs = [
        findingOutput('opener-finding', [opening.ref], opening.subject),
        findingOutput('opener-peer-finding', [peer.ref], peer.subject),
        messageOutput('opener-message', [opening.ref]),
      ];
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-opener-mixed',
        createdAt: '2026-12-25T09:00:00.000Z',
        observations: [opening],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-opener-mixed',
          updated_at: '2026-12-25T09:01:00.000Z', status: 'completed', outputs: openerOutputs,
        },
        result: { state: 'applied', outputs: openerOutputs, recorded_at: '2026-12-25T09:05:00.000Z' },
      });
      // An unrelated same-lab peer review and another case's opener review stay
      // out of this case.
      const unlinkedOutput = findingOutput('unlinked-peer-finding', [peer.ref], peer.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-unlinked-peer',
        createdAt: '2026-12-25T08:30:00.000Z',
        observations: [peer],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-unlinked-peer',
          updated_at: '2026-12-25T08:31:00.000Z', status: 'completed', outputs: [unlinkedOutput],
        },
        result: { state: 'applied', outputs: [unlinkedOutput], recorded_at: '2026-12-25T08:32:00.000Z' },
      });
      const case2Output = findingOutput('case2-finding', [case2Opening.ref], case2Opening.subject);
      await seedTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-seed-case2-opener',
        createdAt: '2026-12-25T08:00:00.000Z',
        observations: [case2Opening],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-seed-case2-opener',
          updated_at: '2026-12-25T08:01:00.000Z', status: 'completed', outputs: [case2Output],
        },
        result: { state: 'applied', outputs: [case2Output], recorded_at: '2026-12-25T08:02:00.000Z' },
      });

      // Another lab with its own case and turns, including a foreign turn whose
      // completed finding cites the exact same attached-ref text as this lab.
      const otherLabObservation = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' },
        disputeRecord('attached-mixed-foreign-1', 'INV-T3-OTHER'));
      const otherLabCase = await store.changeCase(
        { labId: 'other-lab', principalId: 'outsider' },
        { v: '1.0', request_id: 'attached-mixed-foreign-open', evidence_ref: otherLabObservation.ref });
      const foreignOpenerOutput = findingOutput(
        'foreign-opener-finding', [otherLabObservation.ref], otherLabObservation.subject);
      await seedTurn(pool, {
        labId: 'other-lab', turnId: 'turn-seed-foreign-opener',
        createdAt: '2026-12-25T07:00:00.000Z',
        observations: [otherLabObservation],
        document: {
          v: '1.0', lab_id: 'other-lab', turn_id: 'turn-seed-foreign-opener',
          updated_at: '2026-12-25T07:01:00.000Z', status: 'completed', outputs: [foreignOpenerOutput],
        },
        result: { state: 'applied', outputs: [foreignOpenerOutput], recorded_at: '2026-12-25T07:02:00.000Z' },
      });
      const foreignAttachedOutput = findingOutput('foreign-attached-finding', [attachedA.ref], attachedA.subject);
      await seedTurn(pool, {
        labId: 'other-lab', turnId: 'turn-seed-foreign-cites-attached',
        createdAt: '2026-12-25T07:30:00.000Z',
        observations: [otherLabObservation],
        document: {
          v: '1.0', lab_id: 'other-lab', turn_id: 'turn-seed-foreign-cites-attached',
          updated_at: '2026-12-25T07:31:00.000Z', status: 'completed', outputs: [foreignAttachedOutput],
        },
        result: { state: 'applied', outputs: [foreignAttachedOutput], recorded_at: '2026-12-25T07:32:00.000Z' },
      });
      const { rows: foreignStored } = await pool.query<{ turn_id: string }>(
        "SELECT turn_id FROM p06_defender_turns WHERE lab_id='other-lab' ORDER BY turn_id");
      assert.deepEqual(foreignStored.map((row) => row.turn_id),
        ['turn-seed-foreign-cites-attached', 'turn-seed-foreign-opener']);

      const response = await getObserveTurns(hosted, caseId, operator);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      const body = response.json<ObserveTurnsRead>();
      assert.deepEqual(Object.keys(body).sort(), RESPONSE_KEYS);
      assert.equal(body.lab_id, HOSTED_LAB);
      assert.equal(body.case_id, caseId);
      const ids = body.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual(ids, [
        'turn-seed-order-b', 'turn-seed-order-a', 'turn-seed-no-result',
        'turn-seed-multi-ref', 'turn-seed-mixed-both', 'turn-seed-opener-mixed',
      ]);
      for (const turn of body.turns) assertTurnShape(turn);
      assertObserveOrder(body.turns);
      for (const absent of [
        'turn-seed-packet-ref-peer', 'turn-seed-lookalike', 'turn-seed-message-only',
        'turn-seed-accepted-attached', 'turn-seed-unlinked-peer', 'turn-seed-case2-opener',
        'turn-seed-foreign-opener', 'turn-seed-foreign-cites-attached',
      ]) {
        assert.equal(ids.includes(absent), false, `unrelated match ${absent}`);
        assert.equal(response.body.includes(absent), false, `unrelated body match ${absent}`);
      }
      for (const droppedOutput of [
        'mixed-message-a', 'mixed-finding-peer', 'mixed-finding-lookalike',
        'peer-only-finding', 'lookalike-finding', 'message-only-output',
      ]) {
        assert.equal(response.body.includes(droppedOutput), false, `unrelated output ${droppedOutput}`);
      }

      const mixedRow = body.turns.find((turn) => turn.turn_id === 'turn-seed-mixed-both')!;
      assert.equal(body.turns.filter((turn) => turn.turn_id === 'turn-seed-mixed-both').length, 1);
      assert.equal(mixedRow.status, 'completed');
      assert.deepEqual(mixedRow.outputs, mixedKept);
      assert.deepEqual(Object.keys(mixedRow.result ?? {}).sort(), ['outputs', 'recorded_at', 'state']);
      assert.deepEqual(mixedRow.result, {
        state: 'stale', outputs: mixedKept, recorded_at: '2026-12-25T10:05:00.000Z',
      });
      const multiRefRow = body.turns.find((turn) => turn.turn_id === 'turn-seed-multi-ref')!;
      assert.equal(body.turns.filter((turn) => turn.turn_id === 'turn-seed-multi-ref').length, 1);
      assert.deepEqual(multiRefRow.outputs, [multiRefFinding]);
      assert.deepEqual(multiRefRow.result, {
        state: 'applied', outputs: [multiRefFinding], recorded_at: '2026-12-25T10:15:00.000Z',
      });
      const noResultRow = body.turns.find((turn) => turn.turn_id === 'turn-seed-no-result')!;
      assert.deepEqual(noResultRow.outputs, [noResultOutput]);
      assert.equal(noResultRow.result, null);
      const orderARow = body.turns.find((turn) => turn.turn_id === 'turn-seed-order-a')!;
      const orderBRow = body.turns.find((turn) => turn.turn_id === 'turn-seed-order-b')!;
      assert.deepEqual(orderARow.outputs, [orderAOutput]);
      assert.deepEqual(orderBRow.outputs, [orderBOutput]);
      const openerRow = body.turns.find((turn) => turn.turn_id === 'turn-seed-opener-mixed')!;
      assert.deepEqual(openerRow.outputs, openerOutputs);
      assert.deepEqual(openerRow.result, {
        state: 'applied', outputs: openerOutputs, recorded_at: '2026-12-25T09:05:00.000Z',
      });
      assert.equal(openerRow.outputs.length, 3);

      const viewerRead = await getObserveTurns(hosted, caseId, viewer);
      assert.equal(viewerRead.statusCode, 200, viewerRead.body);
      assert.deepEqual(viewerRead.json(), body);

      // Another same-lab case without these attachments never shows this case's
      // attached reviews.
      const case2Response = await getObserveTurns(hosted, case2Id, operator);
      assert.equal(case2Response.statusCode, 200, case2Response.body);
      const case2Body = case2Response.json<ObserveTurnsRead>();
      assert.deepEqual(case2Body.turns.map((turn) => turn.turn_id), ['turn-seed-case2-opener']);
      assert.deepEqual(case2Body.turns[0]?.outputs, [case2Output]);

      // Another lab's case is refused and leaks no foreign turn, record or principal.
      for (const cookie of [operator, viewer]) {
        const foreignCase = await getObserveTurns(hosted, otherLabCase.case_id, cookie);
        assert.equal(foreignCase.statusCode, 404, foreignCase.body);
        assert.equal(foreignCase.headers['cache-control'], 'no-store');
        assert.deepEqual(foreignCase.json(), { error: 'case_not_found' });
        for (const forbidden of [
          'turn-seed-foreign-opener', 'turn-seed-foreign-cites-attached',
          otherLabObservation.ref, 'INV-T3-OTHER', 'outsider',
        ]) {
          assert.equal(foreignCase.body.includes(forbidden), false, `foreign case leak ${forbidden}`);
        }
      }
      const anonymousForeign = await getObserveTurns(hosted, otherLabCase.case_id);
      assert.equal(anonymousForeign.statusCode, 401, anonymousForeign.body);
      assert.equal(anonymousForeign.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymousForeign.json(), { error: 'no_session' });
    } finally {
      await hosted.close();
    }
  });
});
