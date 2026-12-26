// P16 gap #2 hosted active defender work on an isolated synthetic lab.
// Real hosted routes, real signed-in sessions and a disposable socket-only
// PostgreSQL cluster are used for turns, attaches, inquiries and reads.
// Direct stored-row inserts are used only for states the closed local example
// defender does not emit (running, cancelling, failed, and message turns used
// to prove private chat exclusion), malformed stored shapes, and other-lab
// rows.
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
  MessagePacket, ObservePacket, type CaseSnapshot, type Observation, type SourceRecord,
} from '../../packages/contracts/v1.js';
import { DefenderTurnView, InquiryView } from '../../packages/contracts/p06.js';
import { recordInquiryChildResult } from '../../packages/p06/inquiries.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-active-work-test-session-secret-at-least-thirty-two-bytes';
const DEFENDER_TOKEN = 'focused-active-work-defender-token-value';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;

type ActiveTurn = {
  turn_id: string; kind: 'observe' | 'message'; case_id: string | null; case_ids: string[];
  evidence_refs: string[]; state: 'pending' | 'accepted' | 'running' | 'cancelling' | 'failed';
  started_at: string; last_update: string; checked_at: string | null;
  connection: 'connected' | 'disconnected' | 'unknown'; cancel_requested: boolean;
  error_code: string | null;
};
type ActiveInquiry = {
  inquiry_id: string; case_id: string; evidence_refs: string[]; state: 'pending';
  started_at: string; last_update: string; error_code: string | null;
  questions_pending: number; questions_total: number;
};
type ActiveRead = { v: string; lab_id: string; turns: ActiveTurn[]; inquiries: ActiveInquiry[] };

const ACTIVE_RESPONSE_KEYS = ['inquiries', 'lab_id', 'turns', 'v'];
const ACTIVE_TURN_KEYS = [
  'cancel_requested', 'case_id', 'case_ids', 'checked_at', 'connection', 'error_code',
  'evidence_refs', 'kind', 'last_update', 'started_at', 'state', 'turn_id',
];
const ACTIVE_INQUIRY_KEYS = [
  'case_id', 'error_code', 'evidence_refs', 'inquiry_id', 'last_update',
  'questions_pending', 'questions_total', 'started_at', 'state',
];

type ObserveTurn = {
  turn_id: string; commander_id: string; defender_label: string; created_at: string | null;
  kind: string; batch: unknown; status: string | null; connection: string;
  checked_at: string | null; outputs: Array<Record<string, unknown>>;
  error: Record<string, unknown> | null; result: Record<string, unknown> | null;
};
type ObserveTurnsRead = { v: string; lab_id: string; case_id: string; turns: ObserveTurn[] };
const OBSERVE_RESPONSE_KEYS = ['case_id', 'lab_id', 'turns', 'v'];
const OBSERVE_TURN_KEYS = [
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

async function signIn(hosted: Hosted, provider: FixtureAuthKitProvider, user: VerifiedZoltraUser): Promise<string> {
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

function disputeRecord(nativeId: string, invoiceId: string, invoiceNumber = invoiceId): SourceRecord {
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

function getActive(hosted: Hosted, cookie?: string) {
  return hosted.inject({
    method: 'GET', url: '/api/v1/defender/active', headers: cookie ? { cookie } : {},
  });
}

function getObserveTurns(hosted: Hosted, caseId: string, cookie?: string) {
  return hosted.inject({
    method: 'GET',
    url: `/api/v1/cases/${encodeURIComponent(caseId)}/observe-turns`,
    headers: cookie ? { cookie } : {},
  });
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

function maxIso(values: string[]): string {
  let best = values[0]!;
  for (const value of values) if (Date.parse(value) > Date.parse(best)) best = value;
  return best;
}

async function storedTurn(pool: Pool, turnId: string, labId = HOSTED_LAB) {
  const { rows: [row] } = await pool.query<{
    packet: { created_at: string; kind: string }; document: Record<string, unknown> | null;
    connection: string; checked_at: Date | null; cancel_requested: boolean;
  }>(`SELECT packet, document, connection, checked_at, cancel_requested
      FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2`, [labId, turnId]);
  assert.ok(row, `stored turn ${turnId}`);
  return row;
}

async function seedObserveTurn(pool: Pool, input: {
  labId: string; turnId: string; createdAt: string; observations: Observation[];
  cases?: CaseSnapshot[]; document: Record<string, unknown> | null;
  result?: Record<string, unknown> | null; connection?: 'connected' | 'disconnected' | 'unknown';
  checkedAt?: string | null; cancelRequested?: boolean;
}) {
  const packet = {
    v: '1.0', lab_id: input.labId, turn_id: input.turnId, created_at: input.createdAt,
    kind: 'observe', commander_id: 'lab-defender', context_id: 'copperline-lab',
    authority_revision: 0,
    batch: { batch_id: 'batch-active-work-seed', part: 1, parts: 1, first_seq: 1, last_seq: 1, through_seq: 1 },
    cases: input.cases ?? [], observations: input.observations,
    inputs: [], precedents: [], grants: [], capabilities: [], gaps: [],
  };
  assert.ok(Value.Check(ObservePacket, packet), `seeded observe packet is invalid: ${input.turnId}`);
  await pool.query(`
    INSERT INTO p06_defender_turns(lab_id,turn_id,packet,document,result,connection,checked_at,cancel_requested)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8)`, [
    input.labId, input.turnId, JSON.stringify(packet),
    input.document === null ? null : JSON.stringify(input.document),
    input.result == null ? null : JSON.stringify(input.result),
    input.connection ?? 'connected',
    input.checkedAt === undefined ? input.createdAt : input.checkedAt,
    input.cancelRequested ?? false,
  ]);
}

async function seedMessageTurn(pool: Pool, input: {
  labId: string; turnId: string; createdAt: string; observations: Observation[];
  document: Record<string, unknown>;
  checkedAt?: string;
}) {
  const packet = {
    v: '1.0', lab_id: input.labId, turn_id: input.turnId, created_at: input.createdAt,
    kind: 'message', commander_id: 'lab-defender', context_id: 'copperline-lab',
    authority_revision: 0,
    cases: [], observations: input.observations,
    inputs: [], precedents: [], grants: [], capabilities: [], gaps: [],
    conversation: {
      thread_id: 'thread-active-work-seed', analyst_id: 'analyst',
      message_id: 'message-active-work-seed', text: 'Seeded stored message turn.', object_ref: null,
    },
  };
  assert.ok(Value.Check(MessagePacket, packet), `seeded message packet is invalid: ${input.turnId}`);
  await pool.query(`
    INSERT INTO p06_defender_turns(lab_id,turn_id,packet,document,result,connection,checked_at)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,NULL,'connected',$5)`, [
    input.labId, input.turnId, JSON.stringify(packet), JSON.stringify(input.document),
    input.checkedAt ?? input.createdAt,
  ]);
}

async function seedInquiry(pool: Pool, input: {
  labId: string; inquiryId: string; caseId: string; caseRefs: unknown;
  recordedBy: string; recordedAt: string;
  questions?: Array<{
    questionId: string; ordinal: number; recordedAt: string;
    result?: {
      status: 'completed' | 'rejected'; result?: Record<string, unknown>;
      rejectionReason?: string; recordedAt: string;
    };
  }>;
  synthesis?: { synthesisId: string; questionIds: string[]; recordedAt: string } | null;
}) {
  await pool.query(`
    INSERT INTO p06_inquiries(lab_id,inquiry_id,request_id,case_id,case_refs,request,recorded_by,recorded_at)
    VALUES ($1,$2,$3,$4::uuid,$5::jsonb,$6::jsonb,$7,$8)`, [
    input.labId, input.inquiryId, `req-${input.inquiryId}`, input.caseId,
    JSON.stringify(input.caseRefs),
    JSON.stringify({ v: '1.0', request_id: `req-${input.inquiryId}`, case_id: input.caseId }),
    input.recordedBy, input.recordedAt,
  ]);
  for (const question of input.questions ?? []) {
    const task = {
      v: '1.0', lab_id: input.labId, inquiry_id: input.inquiryId, case_id: input.caseId,
      question_id: question.questionId, question: `Seeded question ${question.questionId}`,
      case_refs: Array.isArray(input.caseRefs) && input.caseRefs.length
        ? input.caseRefs : ['seed-placeholder'],
      available_operations: ['evidence.read'], expected_response: 'read_only_finding',
    };
    await pool.query(`
      INSERT INTO p06_inquiry_questions(lab_id,inquiry_id,ordinal,question_id,question,task,recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`, [
      input.labId, input.inquiryId, question.ordinal, question.questionId,
      `Seeded question ${question.questionId}`, JSON.stringify(task), question.recordedAt,
    ]);
    if (!question.result) continue;
    const result = question.result;
    await pool.query(`
      INSERT INTO p06_inquiry_question_results(
        lab_id,inquiry_id,question_id,status,result,rejection_reason,recorded_at)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)`, [
      input.labId, input.inquiryId, question.questionId, result.status,
      result.status === 'completed' ? JSON.stringify(result.result ?? {}) : null,
      result.status === 'rejected' ? (result.rejectionReason ?? null) : null,
      result.recordedAt,
    ]);
  }
  if (input.synthesis) {
    await pool.query(`
      INSERT INTO p06_inquiry_syntheses(
        lab_id,inquiry_id,synthesis_id,request_id,case_id,case_refs,question_ids,synthesis,input,recorded_by,recorded_at)
      VALUES ($1,$2,$3,$4,$5::uuid,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10,$11)`, [
      input.labId, input.inquiryId, input.synthesis.synthesisId, `req-${input.synthesis.synthesisId}`,
      input.caseId, JSON.stringify(input.caseRefs), JSON.stringify(input.synthesis.questionIds),
      'Seeded synthesis.', JSON.stringify({}), input.recordedBy, input.synthesis.recordedAt,
    ]);
  }
}

async function setStoredTurnState(pool: Pool, input: {
  turnId: string; document: Record<string, unknown>; checkedAt: string;
  connection?: 'connected' | 'disconnected' | 'unknown'; cancelRequested?: boolean;
}) {
  await pool.query(`UPDATE p06_defender_turns
    SET document=$3::jsonb, checked_at=$4, connection=$5, cancel_requested=$6
    WHERE lab_id=$1 AND turn_id=$2`, [
    HOSTED_LAB, input.turnId, JSON.stringify(input.document), input.checkedAt,
    input.connection ?? 'connected', input.cancelRequested ?? false,
  ]);
}

function assertActiveTurnShape(turn: ActiveTurn) {
  assert.deepEqual(Object.keys(turn).sort(), ACTIVE_TURN_KEYS);
}

function assertActiveInquiryShape(inquiry: ActiveInquiry) {
  assert.deepEqual(Object.keys(inquiry).sort(), ACTIVE_INQUIRY_KEYS);
}

function assertObserveTurnShape(turn: ObserveTurn) {
  assert.deepEqual(Object.keys(turn).sort(), OBSERVE_TURN_KEYS);
}

function assertNewestFirst(items: Array<{ started_at: string; id: string }>, label: string) {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1]!;
    const current = items[index]!;
    const before = Date.parse(previous.started_at) > Date.parse(current.started_at)
      || (Date.parse(previous.started_at) === Date.parse(current.started_at) && previous.id > current.id);
    assert.ok(before, `${label}: ${previous.id} (${previous.started_at}) must sort before ${current.id} (${current.started_at})`);
  }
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

test('P16 hosted active work: an empty lab is 200 empty while unreadable sources are 500, never an empty list', async () => {
  await disposableLab(async (_store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: true,
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-active-empty-operator-1', email: 'ava.empty@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Empty',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-active-empty-viewer-2', email: 'vera.empty@zoltra.test',
        email_verified: true,
      });
      const viewerMe = await meOf(hosted, viewer);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const ownerEmpty = await getActive(hosted, operator);
      assert.equal(ownerEmpty.statusCode, 200, ownerEmpty.body);
      assert.equal(ownerEmpty.headers['cache-control'], 'no-store');
      assert.deepEqual(Object.keys(ownerEmpty.json()).sort(), ACTIVE_RESPONSE_KEYS);
      assert.deepEqual(ownerEmpty.json(), { v: '1.0', lab_id: HOSTED_LAB, turns: [], inquiries: [] });
      const viewerEmpty = await getActive(hosted, viewer);
      assert.equal(viewerEmpty.statusCode, 200, viewerEmpty.body);
      assert.equal(viewerEmpty.headers['cache-control'], 'no-store');
      assert.deepEqual(viewerEmpty.json(), ownerEmpty.json());

      const anonymous = await getActive(hosted);
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });

      // An unreadable turn source fails the whole read; it never reads as empty.
      await pool.query('ALTER TABLE p06_defender_turns RENAME TO p06_defender_turns_unavailable');
      const noTurns = await getActive(hosted, operator);
      await pool.query('ALTER TABLE p06_defender_turns_unavailable RENAME TO p06_defender_turns');
      assert.equal(noTurns.statusCode, 500, noTurns.body);
      assert.equal(noTurns.headers['cache-control'], 'no-store');
      assert.deepEqual(noTurns.json(), { error: 'hosted_operation_failed' });

      await pool.query('ALTER TABLE p06_inquiries RENAME TO p06_inquiries_unavailable');
      const noInquiries = await getActive(hosted, operator);
      await pool.query('ALTER TABLE p06_inquiries_unavailable RENAME TO p06_inquiries');
      assert.equal(noInquiries.statusCode, 500, noInquiries.body);
      assert.equal(noInquiries.headers['cache-control'], 'no-store');
      assert.deepEqual(noInquiries.json(), { error: 'hosted_operation_failed' });

      await pool.query('ALTER TABLE p06_inquiry_syntheses RENAME TO p06_inquiry_syntheses_unavailable');
      const noSyntheses = await getActive(hosted, operator);
      await pool.query('ALTER TABLE p06_inquiry_syntheses_unavailable RENAME TO p06_inquiry_syntheses');
      assert.equal(noSyntheses.statusCode, 500, noSyntheses.body);
      assert.equal(noSyntheses.headers['cache-control'], 'no-store');
      assert.deepEqual(noSyntheses.json(), { error: 'hosted_operation_failed' });

      const restored = await getActive(hosted, operator);
      assert.equal(restored.statusCode, 200, restored.body);
      assert.deepEqual(restored.json(), { v: '1.0', lab_id: HOSTED_LAB, turns: [], inquiries: [] });
    } finally {
      await hosted.close();
    }
  });
});

test('P16 hosted active work: malformed stored turns, packets and inquiries fail the whole read 500', async () => {
  // Malformed failed document, repaired in place, then a malformed packet.
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: true,
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-active-bad-turn-1', email: 'ava.badturn@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Bad',
      });
      const obs = await store.ingest(connector, disputeRecord('active-malformed-turn-1', 'INV-AW-BAD-TURN'));
      await seedObserveTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-active-malformed-doc',
        createdAt: '2026-12-25T12:00:00.000Z', observations: [obs],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-malformed-doc',
          updated_at: '2026-12-25T12:01:00.000Z', status: 'failed',
        },
      });
      const malformedDocument = await getActive(hosted, operator);
      assert.equal(malformedDocument.statusCode, 500, malformedDocument.body);
      assert.equal(malformedDocument.headers['cache-control'], 'no-store');
      assert.deepEqual(malformedDocument.json(), { error: 'hosted_operation_failed' });
      assert.equal(malformedDocument.body.includes('turn-active-malformed-doc'), false);
      assert.equal(malformedDocument.body.includes('"turns"'), false);

      // The document column is mutable; the same malformed row repaired reads
      // honestly as a failed turn with its recorded error code.
      const failure = { code: 'defender_unavailable', retryable: true, summary: 'Fixture failure.' };
      await setStoredTurnState(pool, {
        turnId: 'turn-active-malformed-doc', checkedAt: '2026-12-25T12:02:00.000Z',
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-malformed-doc',
          updated_at: '2026-12-25T12:02:00.000Z', status: 'failed', error: failure,
        },
      });
      const repaired = await getActive(hosted, operator);
      assert.equal(repaired.statusCode, 200, repaired.body);
      const repairedBody = repaired.json<ActiveRead>();
      assert.equal(repairedBody.turns.length, 1);
      const repairedTurn = repairedBody.turns[0]!;
      assertActiveTurnShape(repairedTurn);
      assert.equal(repairedTurn.turn_id, 'turn-active-malformed-doc');
      assert.equal(repairedTurn.state, 'failed');
      assert.equal(repairedTurn.error_code, 'defender_unavailable');
      assert.deepEqual(repairedTurn.evidence_refs, [obs.ref]);

      // A malformed stored message turn is never selected: it cannot fail the
      // shared read and never appears in it. A malformed observe packet is
      // selected and fails the whole read.
      await pool.query(`INSERT INTO p06_defender_turns(lab_id,turn_id,packet,document,connection)
        VALUES ($1,$2,$3::jsonb,NULL,'connected')`, [
        HOSTED_LAB, 'turn-active-bad-message-packet',
        JSON.stringify({
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-bad-message-packet', kind: 'message',
        }),
      ]);
      const withBadMessage = await getActive(hosted, operator);
      assert.equal(withBadMessage.statusCode, 200, withBadMessage.body);
      assert.equal(withBadMessage.body.includes('turn-active-bad-message-packet'), false);
      await pool.query(`INSERT INTO p06_defender_turns(lab_id,turn_id,packet,document,connection)
        VALUES ($1,$2,$3::jsonb,NULL,'connected')`, [
        HOSTED_LAB, 'turn-active-bad-packet',
        JSON.stringify({
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-bad-packet', kind: 'observe',
        }),
      ]);
      const malformedPacket = await getActive(hosted, operator);
      assert.equal(malformedPacket.statusCode, 500, malformedPacket.body);
      assert.equal(malformedPacket.headers['cache-control'], 'no-store');
      assert.deepEqual(malformedPacket.json(), { error: 'hosted_operation_failed' });
      assert.equal(malformedPacket.body.includes('turn-active-bad-packet'), false);
    } finally {
      await hosted.close();
    }
  });

  // Malformed inquiry case_refs.
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: true,
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-active-bad-refs-1', email: 'ava.badrefs@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Refs',
      });
      const obs = await store.ingest(connector, disputeRecord('active-malformed-refs-1', 'INV-AW-BAD-REFS'));
      const opened = await store.changeCase(
        { labId: HOSTED_LAB, principalId: 'analyst' },
        { v: '1.0', request_id: 'active-malformed-refs-open', evidence_ref: obs.ref });
      await seedInquiry(pool, {
        labId: HOSTED_LAB, inquiryId: 'inquiry-active-malformed-refs',
        caseId: opened.case_id, caseRefs: [], recordedBy: 'analyst',
        recordedAt: '2026-12-25T12:10:00.000Z', questions: [],
      });
      const malformedRefs = await getActive(hosted, operator);
      assert.equal(malformedRefs.statusCode, 500, malformedRefs.body);
      assert.equal(malformedRefs.headers['cache-control'], 'no-store');
      assert.deepEqual(malformedRefs.json(), { error: 'hosted_operation_failed' });
      assert.equal(malformedRefs.body.includes('inquiry-active-malformed-refs'), false);
    } finally {
      await hosted.close();
    }
  });

  // Malformed rejected-question reason.
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: true,
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-active-bad-reason-1', email: 'ava.badreason@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Reason',
      });
      const obs = await store.ingest(connector, disputeRecord('active-malformed-reason-1', 'INV-AW-BAD-REASON'));
      const opened = await store.changeCase(
        { labId: HOSTED_LAB, principalId: 'analyst' },
        { v: '1.0', request_id: 'active-malformed-reason-open', evidence_ref: obs.ref });
      await seedInquiry(pool, {
        labId: HOSTED_LAB, inquiryId: 'inquiry-active-malformed-reason',
        caseId: opened.case_id, caseRefs: [obs.ref], recordedBy: 'analyst',
        recordedAt: '2026-12-25T12:20:00.000Z',
        questions: [{
          questionId: 'bad-q-1', ordinal: 0, recordedAt: '2026-12-25T12:20:00.000Z',
          result: {
            status: 'rejected', rejectionReason: 'not_a_contract_reason',
            recordedAt: '2026-12-25T12:21:00.000Z',
          },
        }],
      });
      const malformedReason = await getActive(hosted, operator);
      assert.equal(malformedReason.statusCode, 500, malformedReason.body);
      assert.equal(malformedReason.headers['cache-control'], 'no-store');
      assert.deepEqual(malformedReason.json(), { error: 'hosted_operation_failed' });
      assert.equal(malformedReason.body.includes('inquiry-active-malformed-reason'), false);
    } finally {
      await hosted.close();
    }
  });
});

test('P16 hosted active work: real turns and open inquiries are listed with exact state, links and times; finished work, chat state and foreign labs stay out', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-active-main-operator-1', email: 'ava.active@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Active',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-active-main-viewer-2', email: 'vera.active@zoltra.test',
        email_verified: true,
      });
      const operatorMe = await meOf(hosted, operator);
      const viewerMe = await meOf(hosted, viewer);
      assert.equal(operatorMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const post = (url: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie: operator }, payload: payload as Record<string, unknown>,
      });
      const get = (url: string) => hosted.inject({ method: 'GET', url, headers: { cookie: operator } });
      const del = (url: string) => hosted.inject({ method: 'DELETE', url, headers: { cookie: operator } });

      const opening = await store.ingest(connector, disputeRecord('active-open-1', 'INV-AW-OPEN'));
      const attached = await store.ingest(connector, disputeRecord('active-att-1', 'INV-AW-ATT'));
      const opening2 = await store.ingest(connector, disputeRecord('active-open-2', 'INV-AW-OPEN2'));
      const lookalike = await store.ingest(connector, disputeRecord('active-look-1', 'INV-AW-OPEN'));

      const opened1 = await post('/api/v1/cases', {
        v: '1.0', request_id: 'active-open-case-1', evidence_ref: opening.ref,
      });
      assert.equal(opened1.statusCode, 201, opened1.body);
      const case1 = opened1.json<{ case_id: string }>().case_id;
      const opened2 = await post('/api/v1/cases', {
        v: '1.0', request_id: 'active-open-case-2', evidence_ref: opening2.ref,
      });
      assert.equal(opened2.statusCode, 201, opened2.body);
      const case2 = opened2.json<{ case_id: string }>().case_id;

      const createTurn = async (evidenceRef: string, requestId: string) => {
        const response = await post('/api/v1/defender/turns', {
          v: '1.0', request_id: requestId, evidence_ref: evidenceRef,
        });
        assert.equal(response.statusCode, 202, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'accepted');
        return view;
      };
      const completeTurn = async (turnId: string) => {
        fake.complete(turnId);
        const response = await get(`/api/v1/defender/turns/${encodeURIComponent(turnId)}`);
        assert.equal(response.statusCode, 200, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'completed');
        return view;
      };
      const cancelTurn = async (turnId: string) => {
        const response = await del(`/api/v1/defender/turns/${encodeURIComponent(turnId)}`);
        assert.equal(response.statusCode, 200, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'cancelled');
        return view;
      };

      const completedView = await createTurn(opening.ref, 'active-turn-completed');
      const completedTurnId = completedView.turn_id;
      await completeTurn(completedTurnId);

      const acceptedView = await createTurn(opening.ref, 'active-turn-accepted');
      const acceptedTurnId = acceptedView.turn_id;

      const cancelledView = await createTurn(opening.ref, 'active-turn-cancelled');
      const cancelledTurnId = cancelledView.turn_id;
      await cancelTurn(cancelledTurnId);

      const runningView = await createTurn(attached.ref, 'active-turn-running');
      const runningTurnId = runningView.turn_id;
      const runningUpdatedAt = new Date(Date.now() + 20000).toISOString();
      await setStoredTurnState(pool, {
        turnId: runningTurnId, checkedAt: runningUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: runningTurnId,
          updated_at: runningUpdatedAt, status: 'running',
        },
      });

      const failedView = await createTurn(attached.ref, 'active-turn-failed');
      const failedTurnId = failedView.turn_id;
      const failedUpdatedAt = new Date(Date.now() + 30000).toISOString();
      const failure = { code: 'defender_unavailable', retryable: true, summary: 'Fixture defender stopped responding.' };
      await setStoredTurnState(pool, {
        turnId: failedTurnId, checkedAt: failedUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: failedTurnId,
          updated_at: failedUpdatedAt, status: 'failed', error: failure,
        },
      });

      const cancellingView = await createTurn(attached.ref, 'active-turn-cancelling');
      const cancellingTurnId = cancellingView.turn_id;
      const cancellingUpdatedAt = new Date(Date.now() + 40000).toISOString();
      await setStoredTurnState(pool, {
        turnId: cancellingTurnId, checkedAt: cancellingUpdatedAt, cancelRequested: true,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: cancellingTurnId,
          updated_at: cancellingUpdatedAt, status: 'cancelling',
        },
      });

      const lookalikeView = await createTurn(lookalike.ref, 'active-turn-lookalike');
      const lookalikeTurnId = lookalikeView.turn_id;
      const case2TurnView = await createTurn(opening2.ref, 'active-turn-case2');
      const case2TurnId = case2TurnView.turn_id;

      // The attached record joins case 1 only through the real attach change;
      // turns recorded before the attach must link through that exact stored ref.
      const attachOne = await post(`/api/v1/cases/${case1}/changes`, {
        v: '1.0', request_id: 'active-attach-1', expected_revision: 0,
        kind: 'attach', evidence_ref: attached.ref,
      });
      assert.equal(attachOne.statusCode, 200, attachOne.body);

      // Deferred inquiry child: creates stored message turns awaiting a worker.
      const inquiryOne = await post(`/api/v1/cases/${case1}/inquiries`, {
        v: '1.0', request_id: 'active-inquiry-1', case_id: case1,
        questions: [
          { question_id: 'aq-1', question: 'What does the stored record show first?' },
          { question_id: 'aq-2', question: 'What does the stored record leave open second?' },
        ],
      });
      assert.equal(inquiryOne.statusCode, 200, inquiryOne.body);
      const inquiryOneView = inquiryOne.json<InquiryView>();
      assert.ok(Value.Check(InquiryView, inquiryOneView), inquiryOne.body);
      assert.equal(inquiryOneView.status, 'pending');
      assert.deepEqual(inquiryOneView.questions.map((question) => question.status), ['pending', 'pending']);

      const recordedOne = await recordInquiryChildResult(
        pool, HOSTED_LAB, inquiryOneView.inquiry_id, 'aq-1', {
          v: '1.0', lab_id: HOSTED_LAB, inquiry_id: inquiryOneView.inquiry_id,
          question_id: 'aq-1', evidence_refs: [opening.ref],
          finding: 'Stored fixture finding for the first question.',
          uncertainty: 'Stored fixture uncertainty.',
        });
      assert.equal(recordedOne, 'recorded');
      const recordedTwo = await recordInquiryChildResult(
        pool, HOSTED_LAB, inquiryOneView.inquiry_id, 'aq-2', null, 'child_error');
      assert.equal(recordedTwo, 'recorded');

      const inquiryTwo = await post(`/api/v1/cases/${case2}/inquiries`, {
        v: '1.0', request_id: 'active-inquiry-2', case_id: case2,
        questions: [
          { question_id: 'bq-1', question: 'What does the second stored record show first?' },
          { question_id: 'bq-2', question: 'What does the second stored record leave open second?' },
        ],
      });
      assert.equal(inquiryTwo.statusCode, 200, inquiryTwo.body);
      const inquiryTwoView = inquiryTwo.json<InquiryView>();
      assert.ok(Value.Check(InquiryView, inquiryTwoView), inquiryTwo.body);
      await recordInquiryChildResult(pool, HOSTED_LAB, inquiryTwoView.inquiry_id, 'bq-1', {
        v: '1.0', lab_id: HOSTED_LAB, inquiry_id: inquiryTwoView.inquiry_id,
        question_id: 'bq-1', evidence_refs: [opening2.ref],
        finding: 'Stored fixture finding for the second inquiry first question.',
        uncertainty: 'Stored fixture uncertainty.',
      });
      await recordInquiryChildResult(pool, HOSTED_LAB, inquiryTwoView.inquiry_id, 'bq-2', {
        v: '1.0', lab_id: HOSTED_LAB, inquiry_id: inquiryTwoView.inquiry_id,
        question_id: 'bq-2', evidence_refs: [opening2.ref],
        finding: 'Stored fixture finding for the second inquiry second question.',
        uncertainty: 'Stored fixture uncertainty.',
      });
      const synthesized = await post(`/api/v1/inquiries/${encodeURIComponent(inquiryTwoView.inquiry_id)}/synthesis`, {
        v: '1.0', request_id: 'active-synthesis-2', inquiry_id: inquiryTwoView.inquiry_id,
        case_id: case2, case_refs: [opening2.ref], question_ids: ['bq-1', 'bq-2'],
        synthesis: 'Stored synthesis from both answers.',
      });
      assert.equal(synthesized.statusCode, 200, synthesized.body);

      const { rows: messageTurnRows } = await pool.query<{
        turn_id: string; message_id: string; text: string;
      }>(`SELECT turn_id, packet->'conversation'->>'message_id' AS message_id,
                 packet->'conversation'->>'text' AS text
          FROM p06_defender_turns
          WHERE lab_id=$1 AND packet->>'kind'='message'
          ORDER BY turn_id`, [HOSTED_LAB]);
      assert.equal(messageTurnRows.length, 4);

      // A stored pending observe turn that observed an attached ref links to
      // the case through the attach change and has no defender document yet.
      await seedObserveTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-active-pending-attached',
        createdAt: '2026-12-25T04:00:00.000Z', observations: [attached],
        document: null, checkedAt: null, connection: 'unknown',
      });

      // A stored multi-observation turn links every exact cited case (and a
      // repeated observation ref appears once in evidence_refs).
      await seedObserveTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-active-multi-case',
        createdAt: '2026-12-25T03:00:00.000Z',
        observations: [opening, opening2, opening],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-multi-case',
          updated_at: '2026-12-25T03:01:00.000Z', status: 'running',
        },
        checkedAt: '2026-12-25T03:01:00.000Z',
      });

      // A stored packet carrying this lab's case snapshot links that case even
      // when the observed ref belongs to no case opened on it.
      const snapshotOnly = await store.ingest(
        connector, disputeRecord('active-snap-1', 'INV-AW-SNAP'));
      await seedObserveTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-active-snapshot-link',
        createdAt: '2026-12-25T03:05:00.000Z', observations: [snapshotOnly],
        cases: [{
          case_id: case1, revision: 1, owner: operatorMe.principal_id, status: 'open',
          scope: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-AW-OPEN' },
          evidence_refs: [opening.ref, attached.ref], outstanding_action_ids: [],
        }],
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-snapshot-link',
          updated_at: '2026-12-25T03:06:00.000Z', status: 'running',
        },
        checkedAt: '2026-12-25T03:06:00.000Z',
      });

      // Another lab's active turn and open inquiry must never appear here.
      const foreignObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' },
        disputeRecord('active-foreign-1', 'INV-AW-FOREIGN'));
      const foreignCase = await store.changeCase(
        { labId: 'other-lab', principalId: 'outsider' },
        { v: '1.0', request_id: 'active-foreign-open', evidence_ref: foreignObs.ref });
      await seedObserveTurn(pool, {
        labId: 'other-lab', turnId: 'turn-active-foreign-running',
        createdAt: '2026-12-25T06:00:00.000Z', observations: [foreignObs],
        document: {
          v: '1.0', lab_id: 'other-lab', turn_id: 'turn-active-foreign-running',
          updated_at: '2026-12-25T06:01:00.000Z', status: 'running',
        },
      });
      await seedInquiry(pool, {
        labId: 'other-lab', inquiryId: 'inquiry-active-foreign-open',
        caseId: foreignCase.case_id, caseRefs: [foreignObs.ref],
        recordedBy: 'outsider', recordedAt: '2026-12-25T06:02:00.000Z', questions: [],
      });

      const ownerResponse = await getActive(hosted, operator);
      assert.equal(ownerResponse.statusCode, 200, ownerResponse.body);
      assert.equal(ownerResponse.headers['cache-control'], 'no-store');
      const active = ownerResponse.json<ActiveRead>();
      assert.deepEqual(Object.keys(active).sort(), ACTIVE_RESPONSE_KEYS);
      assert.equal(active.v, '1.0');
      assert.equal(active.lab_id, HOSTED_LAB);

      const activeTurnIds = active.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(activeTurnIds).size, activeTurnIds.length);
      const expectedTurnIds = [
        acceptedTurnId, runningTurnId, failedTurnId, cancellingTurnId,
        lookalikeTurnId, case2TurnId,
        'turn-active-pending-attached', 'turn-active-multi-case', 'turn-active-snapshot-link',
      ].sort();
      assert.deepEqual([...activeTurnIds].sort(), expectedTurnIds);
      for (const turn of active.turns) {
        assertActiveTurnShape(turn);
        assert.equal(turn.kind, 'observe');
      }
      assertNewestFirst(active.turns.map((turn) => ({ started_at: turn.started_at, id: turn.turn_id })), 'turns');

      // Chat message turns (here the deferred inquiry children) are private and
      // never appear in the shared active list or leak their metadata.
      for (const row of messageTurnRows) {
        assert.equal(activeTurnIds.includes(row.turn_id), false, `active chat turn leak ${row.turn_id}`);
        for (const value of [row.turn_id, row.message_id, row.text]) {
          assert.equal(ownerResponse.body.includes(value), false, `active chat leak ${value}`);
        }
      }
      assert.equal(ownerResponse.body.includes('"kind":"message"'), false);

      for (const absent of [
        completedTurnId, cancelledTurnId, 'turn-active-foreign-running',
        inquiryTwoView.inquiry_id, 'inquiry-active-foreign-open',
      ]) {
        assert.equal(ownerResponse.body.includes(absent), false, `active body leak ${absent}`);
      }
      for (const absent of [foreignObs.ref, foreignCase.case_id]) {
        assert.equal(ownerResponse.body.includes(absent), false, `foreign leak ${absent}`);
      }

      const acceptedItem = active.turns.find((turn) => turn.turn_id === acceptedTurnId)!;
      const acceptedStored = await storedTurn(pool, acceptedTurnId);
      const acceptedDocument = acceptedStored.document as { updated_at: string; status: string };
      assert.equal(acceptedItem.kind, 'observe');
      assert.equal(acceptedItem.state, 'accepted');
      assert.equal(acceptedItem.case_id, case1);
      assert.deepEqual(acceptedItem.case_ids, [case1]);
      assert.deepEqual(acceptedItem.evidence_refs, [opening.ref]);
      assert.equal(acceptedItem.started_at, acceptedStored.packet.created_at);
      assert.equal(acceptedItem.checked_at, acceptedStored.checked_at!.toISOString());
      assert.equal(acceptedItem.connection, acceptedStored.connection);
      assert.equal(acceptedItem.cancel_requested, false);
      assert.equal(acceptedItem.error_code, null);
      assert.equal(acceptedItem.last_update, maxIso([
        acceptedStored.packet.created_at, acceptedDocument.updated_at,
        acceptedStored.checked_at!.toISOString(),
      ]));

      const runningItem = active.turns.find((turn) => turn.turn_id === runningTurnId)!;
      const runningStored = await storedTurn(pool, runningTurnId);
      assert.equal(runningItem.state, 'running');
      assert.equal(runningItem.case_id, case1);
      assert.deepEqual(runningItem.case_ids, [case1]);
      assert.deepEqual(runningItem.evidence_refs, [attached.ref]);
      assert.equal(runningItem.error_code, null);
      assert.equal(runningItem.started_at, runningStored.packet.created_at);
      assert.equal(runningItem.last_update, runningUpdatedAt);
      assert.equal(runningItem.checked_at, runningUpdatedAt);

      const failedItem = active.turns.find((turn) => turn.turn_id === failedTurnId)!;
      assert.equal(failedItem.state, 'failed');
      assert.equal(failedItem.error_code, failure.code);
      assert.equal(failedItem.case_id, case1);
      assert.deepEqual(failedItem.case_ids, [case1]);
      assert.deepEqual(failedItem.evidence_refs, [attached.ref]);
      assert.equal(failedItem.last_update, failedUpdatedAt);

      const cancellingItem = active.turns.find((turn) => turn.turn_id === cancellingTurnId)!;
      assert.equal(cancellingItem.state, 'cancelling');
      assert.equal(cancellingItem.cancel_requested, true);
      assert.equal(cancellingItem.error_code, null);
      assert.equal(cancellingItem.case_id, case1);
      assert.equal(cancellingItem.last_update, cancellingUpdatedAt);

      const lookalikeItem = active.turns.find((turn) => turn.turn_id === lookalikeTurnId)!;
      assert.equal(lookalikeItem.case_id, null);
      assert.deepEqual(lookalikeItem.case_ids, []);
      assert.deepEqual(lookalikeItem.evidence_refs, [lookalike.ref]);

      const case2TurnItem = active.turns.find((turn) => turn.turn_id === case2TurnId)!;
      assert.equal(case2TurnItem.case_id, case2);
      assert.deepEqual(case2TurnItem.case_ids, [case2]);
      assert.deepEqual(case2TurnItem.evidence_refs, [opening2.ref]);

      const pendingAttachedItem = active.turns.find((turn) => turn.turn_id === 'turn-active-pending-attached')!;
      assert.equal(pendingAttachedItem.kind, 'observe');
      assert.equal(pendingAttachedItem.state, 'pending');
      assert.equal(pendingAttachedItem.case_id, case1);
      assert.deepEqual(pendingAttachedItem.case_ids, [case1]);
      assert.deepEqual(pendingAttachedItem.evidence_refs, [attached.ref]);
      assert.equal(pendingAttachedItem.started_at, '2026-12-25T04:00:00.000Z');
      assert.equal(pendingAttachedItem.last_update, '2026-12-25T04:00:00.000Z');
      assert.equal(pendingAttachedItem.checked_at, null);
      assert.equal(pendingAttachedItem.connection, 'unknown');
      assert.equal(pendingAttachedItem.cancel_requested, false);
      assert.equal(pendingAttachedItem.error_code, null);

      const multiCaseItem = active.turns.find((turn) => turn.turn_id === 'turn-active-multi-case')!;
      assert.equal(multiCaseItem.state, 'running');
      assert.equal(multiCaseItem.case_id, null);
      assert.deepEqual(multiCaseItem.case_ids, [case1, case2].sort());
      assert.deepEqual(multiCaseItem.evidence_refs, [opening.ref, opening2.ref]);
      assert.equal(multiCaseItem.last_update, '2026-12-25T03:01:00.000Z');
      assert.equal(multiCaseItem.error_code, null);

      const snapshotLinkItem = active.turns.find((turn) => turn.turn_id === 'turn-active-snapshot-link')!;
      assert.equal(snapshotLinkItem.state, 'running');
      assert.equal(snapshotLinkItem.case_id, case1);
      assert.deepEqual(snapshotLinkItem.case_ids, [case1]);
      assert.deepEqual(snapshotLinkItem.evidence_refs, [snapshotOnly.ref]);
      assert.equal(snapshotLinkItem.last_update, '2026-12-25T03:06:00.000Z');

      // Only the open inquiry is listed; the synthesized one is excluded.
      assert.equal(active.inquiries.length, 1);
      const inquiryItem = active.inquiries[0]!;
      assertActiveInquiryShape(inquiryItem);
      assert.equal(inquiryItem.inquiry_id, inquiryOneView.inquiry_id);
      assert.equal(inquiryItem.case_id, case1);
      assert.deepEqual(inquiryItem.evidence_refs, [opening.ref]);
      assert.equal(inquiryItem.state, 'pending');
      assert.equal(inquiryItem.started_at, inquiryOneView.recorded_at);
      assert.equal(inquiryItem.error_code, 'child_error');
      assert.equal(inquiryItem.questions_pending, 0);
      assert.equal(inquiryItem.questions_total, 2);

      const { rows: [inquiryStored] } = await pool.query<{ recorded_at: Date }>(
        'SELECT recorded_at FROM p06_inquiries WHERE lab_id=$1 AND inquiry_id=$2',
        [HOSTED_LAB, inquiryOneView.inquiry_id]);
      const { rows: questionStored } = await pool.query<{ recorded_at: Date }>(
        'SELECT recorded_at FROM p06_inquiry_questions WHERE lab_id=$1 AND inquiry_id=$2',
        [HOSTED_LAB, inquiryOneView.inquiry_id]);
      const { rows: resultStored } = await pool.query<{ recorded_at: Date; rejection_reason: string | null }>(
        'SELECT recorded_at, rejection_reason FROM p06_inquiry_question_results WHERE lab_id=$1 AND inquiry_id=$2',
        [HOSTED_LAB, inquiryOneView.inquiry_id]);
      assert.equal(resultStored.length, 2);
      assert.deepEqual(resultStored.map((row) => row.rejection_reason).sort(), ['child_error', null]);
      assert.equal(inquiryItem.last_update, maxIso([
        inquiryStored!.recorded_at.toISOString(),
        ...questionStored.map((row) => row.recorded_at.toISOString()),
        ...resultStored.map((row) => row.recorded_at.toISOString()),
      ]));

      const viewerResponse = await getActive(hosted, viewer);
      assert.equal(viewerResponse.statusCode, 200, viewerResponse.body);
      assert.equal(viewerResponse.headers['cache-control'], 'no-store');
      assert.deepEqual(viewerResponse.json(), active);
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P16 hosted active work: observe-turns lists running, cancelling and failed reviews of attached records with the active state; accepted and cancelled attached turns stay excluded', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-active-observe-operator-1', email: 'ava.observe@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Observe',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-active-observe-viewer-2', email: 'vera.observe@zoltra.test',
        email_verified: true,
      });
      const viewerMe = await meOf(hosted, viewer);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const post = (url: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie: operator }, payload: payload as Record<string, unknown>,
      });
      const get = (url: string) => hosted.inject({ method: 'GET', url, headers: { cookie: operator } });

      const opening = await store.ingest(connector, disputeRecord('active-observe-open-1', 'INV-AW-O-OPEN'));
      const added = await store.ingest(connector, disputeRecord('active-observe-added-1', 'INV-AW-O-ADDED'));
      const lookalike = await store.ingest(connector, disputeRecord('active-observe-look-1', 'INV-AW-O-ADDED'));
      const second = await store.ingest(connector, disputeRecord('active-observe-second-1', 'INV-AW-O-SECOND'));

      const opened = await post('/api/v1/cases', {
        v: '1.0', request_id: 'active-observe-open-case', evidence_ref: opening.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;
      const openedSecond = await post('/api/v1/cases', {
        v: '1.0', request_id: 'active-observe-open-second', evidence_ref: second.ref,
      });
      assert.equal(openedSecond.statusCode, 201, openedSecond.body);
      const secondCaseId = openedSecond.json<{ case_id: string }>().case_id;

      const attach = await post(`/api/v1/cases/${caseId}/changes`, {
        v: '1.0', request_id: 'active-observe-attach', expected_revision: 0,
        kind: 'attach', evidence_ref: added.ref,
      });
      assert.equal(attach.statusCode, 200, attach.body);
      assert.equal(attach.json<{ revision: number }>().revision, 1);

      const createTurn = async (evidenceRef: string, requestId: string) => {
        const response = await post('/api/v1/defender/turns', {
          v: '1.0', request_id: requestId, evidence_ref: evidenceRef,
        });
        assert.equal(response.statusCode, 202, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'accepted');
        return view;
      };
      const completeTurn = async (turnId: string) => {
        fake.complete(turnId);
        const response = await get(`/api/v1/defender/turns/${encodeURIComponent(turnId)}`);
        assert.equal(response.statusCode, 200, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'completed');
        return view;
      };
      const cancelTurn = async (turnId: string) => {
        const response = await hosted.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${encodeURIComponent(turnId)}`,
          headers: { cookie: operator },
        });
        assert.equal(response.statusCode, 200, response.body);
        const view = response.json<DefenderTurnView>();
        assert.ok(Value.Check(DefenderTurnView, view), response.body);
        assert.equal(view.document?.status, 'cancelled');
      };

      const openerView = await createTurn(opening.ref, 'active-observe-turn-opener');
      const openerTurnId = openerView.turn_id;
      const openerDone = await completeTurn(openerTurnId);

      const addedDoneView = await createTurn(added.ref, 'active-observe-turn-added-completed');
      const addedDoneId = addedDoneView.turn_id;
      const addedDone = await completeTurn(addedDoneId);

      const runningView = await createTurn(added.ref, 'active-observe-turn-added-running');
      const runningId = runningView.turn_id;
      const runningUpdatedAt = new Date(Date.now() + 20000).toISOString();
      await setStoredTurnState(pool, {
        turnId: runningId, checkedAt: runningUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: runningId,
          updated_at: runningUpdatedAt, status: 'running',
        },
      });

      const cancellingView = await createTurn(added.ref, 'active-observe-turn-added-cancelling');
      const cancellingId = cancellingView.turn_id;
      const cancellingUpdatedAt = new Date(Date.now() + 30000).toISOString();
      await setStoredTurnState(pool, {
        turnId: cancellingId, checkedAt: cancellingUpdatedAt, cancelRequested: true,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: cancellingId,
          updated_at: cancellingUpdatedAt, status: 'cancelling',
        },
      });

      const failedView = await createTurn(added.ref, 'active-observe-turn-added-failed');
      const failedId = failedView.turn_id;
      const failedUpdatedAt = new Date(Date.now() + 40000).toISOString();
      const failure = { code: 'defender_unavailable', retryable: true, summary: 'Fixture failed review.' };
      await setStoredTurnState(pool, {
        turnId: failedId, checkedAt: failedUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: failedId,
          updated_at: failedUpdatedAt, status: 'failed', error: failure,
        },
      });

      const acceptedView = await createTurn(added.ref, 'active-observe-turn-added-accepted');
      const acceptedId = acceptedView.turn_id;
      const cancelledView = await createTurn(added.ref, 'active-observe-turn-added-cancelled');
      const cancelledId = cancelledView.turn_id;
      await cancelTurn(cancelledId);

      const lookalikeView = await createTurn(lookalike.ref, 'active-observe-turn-lookalike');
      const lookalikeId = lookalikeView.turn_id;
      const lookalikeUpdatedAt = new Date(Date.now() + 50000).toISOString();
      await setStoredTurnState(pool, {
        turnId: lookalikeId, checkedAt: lookalikeUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: lookalikeId,
          updated_at: lookalikeUpdatedAt, status: 'running',
        },
      });

      const secondView = await createTurn(second.ref, 'active-observe-turn-second');
      const secondId = secondView.turn_id;
      const secondUpdatedAt = new Date(Date.now() + 60000).toISOString();
      await setStoredTurnState(pool, {
        turnId: secondId, checkedAt: secondUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: secondId,
          updated_at: secondUpdatedAt, status: 'running',
        },
      });

      const messageUpdatedAt = new Date(Date.now() + 70000).toISOString();
      await seedMessageTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-active-observe-message-running',
        createdAt: '2026-12-25T07:00:00.000Z', observations: [added],
        checkedAt: messageUpdatedAt,
        document: {
          v: '1.0', lab_id: HOSTED_LAB, turn_id: 'turn-active-observe-message-running',
          updated_at: messageUpdatedAt, status: 'running',
        },
      });

      // A pending observe turn (no defender document yet) that observed the
      // attached ref is not listed on observe-turns; the active list reports it.
      await seedObserveTurn(pool, {
        labId: HOSTED_LAB, turnId: 'turn-active-observe-pending-attached',
        createdAt: '2026-12-25T05:00:00.000Z', observations: [added],
        document: null, checkedAt: null, connection: 'unknown',
      });

      const response = await getObserveTurns(hosted, caseId, operator);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      const body = response.json<ObserveTurnsRead>();
      assert.deepEqual(Object.keys(body).sort(), OBSERVE_RESPONSE_KEYS);
      assert.equal(body.v, '1.0');
      assert.equal(body.lab_id, HOSTED_LAB);
      assert.equal(body.case_id, caseId);
      const ids = body.turns.map((turn) => turn.turn_id);
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual([...ids].sort(),
        [openerTurnId, addedDoneId, runningId, cancellingId, failedId].sort());
      for (const turn of body.turns) assertObserveTurnShape(turn);
      assertObserveOrder(body.turns);
      for (const absent of [
        acceptedId, cancelledId, lookalikeId, secondId, 'turn-active-observe-message-running',
        'turn-active-observe-pending-attached',
      ]) {
        assert.equal(ids.includes(absent), false, `observe leak ${absent}`);
        assert.equal(response.body.includes(absent), false, `observe body leak ${absent}`);
        assert.notEqual(secondCaseId, caseId);
      }
      for (const value of [
        'thread-active-work-seed', 'message-active-work-seed',
        'Seeded stored message turn.', '"kind":"message"',
      ]) {
        assert.equal(response.body.includes(value), false, `observe chat leak ${value}`);
      }

      const openerRow = body.turns.find((turn) => turn.turn_id === openerTurnId)!;
      assert.equal(openerRow.status, 'completed');
      assert.deepEqual(openerRow.outputs, (openerDone.document as { outputs: unknown[] }).outputs);
      assert.deepEqual(openerRow.result, openerDone.result);

      const addedDoneRow = body.turns.find((turn) => turn.turn_id === addedDoneId)!;
      assert.equal(addedDoneRow.status, 'completed');
      assert.deepEqual(addedDoneRow.outputs, (addedDone.document as { outputs: unknown[] }).outputs);
      assert.deepEqual(addedDoneRow.result, addedDone.result);
      assert.deepEqual(
        (addedDoneRow.outputs[0] as { evidence_refs: string[] }).evidence_refs, [added.ref]);

      const runningRow = body.turns.find((turn) => turn.turn_id === runningId)!;
      const runningStored = await storedTurn(pool, runningId);
      assert.equal(runningRow.status, 'running');
      assert.equal(runningRow.connection, runningStored.connection);
      assert.equal(runningRow.checked_at, runningStored.checked_at!.toISOString());
      assert.equal(runningRow.created_at, runningStored.packet.created_at);
      assert.deepEqual(runningRow.outputs, []);
      assert.equal(runningRow.result, null);
      assert.equal(runningRow.error, null);

      const cancellingRow = body.turns.find((turn) => turn.turn_id === cancellingId)!;
      assert.equal(cancellingRow.status, 'cancelling');
      assert.deepEqual(cancellingRow.outputs, []);
      assert.equal(cancellingRow.result, null);
      assert.equal(cancellingRow.error, null);

      const failedRow = body.turns.find((turn) => turn.turn_id === failedId)!;
      assert.equal(failedRow.status, 'failed');
      assert.deepEqual(failedRow.outputs, []);
      assert.equal(failedRow.result, null);
      assert.deepEqual(failedRow.error, failure);

      // The lab-wide active list reports the same state for these attached refs.
      const activeResponse = await getActive(hosted, operator);
      assert.equal(activeResponse.statusCode, 200, activeResponse.body);
      const active = activeResponse.json<ActiveRead>();
      for (const [turnId, observeRow] of [
        [runningId, runningRow], [cancellingId, cancellingRow], [failedId, failedRow],
      ] as Array<[string, ObserveTurn]>) {
        const activeTurn = active.turns.find((turn) => turn.turn_id === turnId)!;
        assert.equal(activeTurn.state, observeRow.status);
        assert.equal(activeTurn.error_code, observeRow.error ? String(observeRow.error.code) : null);
        assert.equal(activeTurn.case_id, caseId);
        assert.deepEqual(activeTurn.case_ids, [caseId]);
        assert.deepEqual(activeTurn.evidence_refs, [added.ref]);
        assert.equal(activeTurn.started_at, observeRow.created_at);
        assert.equal(activeTurn.checked_at, observeRow.checked_at);
      }
      const activePending = active.turns.find((turn) => turn.turn_id === 'turn-active-observe-pending-attached')!;
      assert.equal(activePending.kind, 'observe');
      assert.equal(activePending.state, 'pending');
      assert.equal(activePending.case_id, caseId);
      assert.deepEqual(activePending.case_ids, [caseId]);
      assert.deepEqual(activePending.evidence_refs, [added.ref]);
      assert.equal(activePending.started_at, '2026-12-25T05:00:00.000Z');
      assert.equal(activePending.last_update, '2026-12-25T05:00:00.000Z');
      assert.equal(activePending.checked_at, null);
      assert.equal(activePending.connection, 'unknown');
      assert.equal(activePending.cancel_requested, false);
      assert.equal(activePending.error_code, null);

      const activeAccepted = active.turns.find((turn) => turn.turn_id === acceptedId)!;
      assert.equal(activeAccepted.state, 'accepted');
      assert.equal(active.turns.some((turn) => turn.turn_id === cancelledId), false);
      assert.equal(active.turns.some((turn) => turn.turn_id === addedDoneId), false);
      // Message turns are private chat work and stay out of the shared list.
      for (const turn of active.turns) assert.equal(turn.kind, 'observe');
      assert.equal(active.turns.some((turn) => turn.turn_id === 'turn-active-observe-message-running'), false);
      for (const value of [
        'turn-active-observe-message-running', 'thread-active-work-seed',
        'message-active-work-seed', 'Seeded stored message turn.', '"kind":"message"',
      ]) {
        assert.equal(activeResponse.body.includes(value), false, `active chat leak ${value}`);
      }

      const viewerObserve = await getObserveTurns(hosted, caseId, viewer);
      assert.equal(viewerObserve.statusCode, 200, viewerObserve.body);
      assert.deepEqual(viewerObserve.json(), body);
      const viewerActive = await getActive(hosted, viewer);
      assert.equal(viewerActive.statusCode, 200, viewerActive.body);
      assert.deepEqual(viewerActive.json(), active);

      const anonymousObserve = await getObserveTurns(hosted, caseId);
      assert.equal(anonymousObserve.statusCode, 401, anonymousObserve.body);
      assert.equal(anonymousObserve.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymousObserve.json(), { error: 'no_session' });
      const anonymousActive = await getActive(hosted);
      assert.equal(anonymousActive.statusCode, 401, anonymousActive.body);
      assert.equal(anonymousActive.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymousActive.json(), { error: 'no_session' });
      const missing = await getObserveTurns(hosted, 'case-active-observe-missing', operator);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.deepEqual(missing.json(), { error: 'case_not_found' });
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P16 hosted active work: a real private chat on a selected record stays out of the shared active list for every member while shared reviews and open inquiries remain visible', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
    });
    try {
      const analyst = await signIn(hosted, provider, {
        subject: 'zoltra-active-private-analyst-1', email: 'ava.private@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Private',
      });
      const otherMember = await signIn(hosted, provider, {
        subject: 'zoltra-active-private-member-2', email: 'blake.private@zoltra.test',
        email_verified: true, givenName: 'Blake', familyName: 'Private',
      });
      const analystMe = await meOf(hosted, analyst);
      const otherMe = await meOf(hosted, otherMember);
      assert.equal(analystMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, otherMe.principal_id]);
      const postAs = (cookie: string, url: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie }, payload: payload as Record<string, unknown>,
      });

      const selected = await store.ingest(connector, disputeRecord('active-private-1', 'INV-AW-PRIV'));
      const opened = await postAs(analyst, '/api/v1/cases', {
        v: '1.0', request_id: 'active-private-open', evidence_ref: selected.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      // Shared review work on the same selected record, accepted and awaiting a worker.
      const sharedTurn = await postAs(analyst, '/api/v1/defender/turns', {
        v: '1.0', request_id: 'active-private-shared-review', evidence_ref: selected.ref,
      });
      assert.equal(sharedTurn.statusCode, 202, sharedTurn.body);
      const sharedView = sharedTurn.json<DefenderTurnView>();
      assert.ok(Value.Check(DefenderTurnView, sharedView), sharedTurn.body);
      assert.equal(sharedView.document?.status, 'accepted');

      // An open inquiry on the same case; its deferred child also creates
      // private message turns that must stay out of the shared turn list.
      const inquiry = await postAs(analyst, `/api/v1/cases/${caseId}/inquiries`, {
        v: '1.0', request_id: 'active-private-inquiry', case_id: caseId,
        questions: [
          { question_id: 'pq-1', question: 'What does the stored record show first?' },
          { question_id: 'pq-2', question: 'What does the stored record leave open second?' },
        ],
      });
      assert.equal(inquiry.statusCode, 200, inquiry.body);
      const inquiryView = inquiry.json<InquiryView>();
      assert.ok(Value.Check(InquiryView, inquiryView), inquiry.body);
      assert.equal(inquiryView.status, 'pending');
      assert.deepEqual(inquiryView.questions.map((question) => question.status), ['pending', 'pending']);

      // The analyst's real private chat about the selected record. Its stored
      // message turn is pending, has no defender document, and observes the
      // selected ref and case, but belongs only to the analyst's private thread.
      const chatText = 'Private colleague question about the selected invoice INV-AW-PRIV.';
      const chat = await postAs(analyst, '/api/v1/conversations/messages', {
        v: '1.0', request_id: 'active-private-chat-1', case_id: caseId,
        body: chatText, object_ref: selected.ref,
      });
      assert.equal(chat.statusCode, 200, chat.body);
      const chatMessage = chat.json<{
        message_id: string; case_id: string; thread_case_id: string; object_ref: string;
      }>();
      assert.equal(chatMessage.case_id, caseId);
      assert.equal(chatMessage.thread_case_id, caseId);
      assert.equal(chatMessage.object_ref, selected.ref);

      const { rows: chatTurns } = await pool.query<{
        turn_id: string; kind: string; document_missing: boolean; refs: string[];
        message_id: string; analyst_id: string; text: string;
      }>(`
        SELECT turn_id, packet->>'kind' AS kind, (document IS NULL) AS document_missing,
               ARRAY(SELECT o->>'ref' FROM jsonb_array_elements(packet->'observations') AS o) AS refs,
               packet->'conversation'->>'message_id' AS message_id,
               packet->'conversation'->>'analyst_id' AS analyst_id,
               packet->'conversation'->>'text' AS text
        FROM p06_defender_turns
        WHERE lab_id=$1 AND packet->'conversation'->>'message_id'=$2`,
      [HOSTED_LAB, chatMessage.message_id]);
      assert.equal(chatTurns.length, 1);
      const privateChatTurn = chatTurns[0]!;
      assert.equal(privateChatTurn.kind, 'message');
      assert.equal(privateChatTurn.document_missing, true);
      assert.deepEqual(privateChatTurn.refs, [selected.ref]);
      assert.equal(privateChatTurn.message_id, chatMessage.message_id);
      assert.equal(privateChatTurn.analyst_id, analystMe.principal_id);
      assert.equal(privateChatTurn.text, chatText);

      // The other lab member sees the shared accepted review and the open
      // inquiry, but no chat turn and no chat-identifying metadata or text.
      const otherActive = await getActive(hosted, otherMember);
      assert.equal(otherActive.statusCode, 200, otherActive.body);
      assert.equal(otherActive.headers['cache-control'], 'no-store');
      const shared = otherActive.json<ActiveRead>();
      assert.deepEqual(Object.keys(shared).sort(), ACTIVE_RESPONSE_KEYS);
      assert.equal(shared.v, '1.0');
      assert.equal(shared.lab_id, HOSTED_LAB);
      assert.equal(shared.turns.length, 1);
      const sharedItem = shared.turns[0]!;
      assertActiveTurnShape(sharedItem);
      assert.equal(sharedItem.turn_id, sharedView.turn_id);
      assert.equal(sharedItem.kind, 'observe');
      assert.equal(sharedItem.state, 'accepted');
      assert.equal(sharedItem.case_id, caseId);
      assert.deepEqual(sharedItem.case_ids, [caseId]);
      assert.deepEqual(sharedItem.evidence_refs, [selected.ref]);
      assert.equal(shared.inquiries.length, 1);
      const openInquiry = shared.inquiries[0]!;
      assertActiveInquiryShape(openInquiry);
      assert.equal(openInquiry.inquiry_id, inquiryView.inquiry_id);
      assert.equal(openInquiry.case_id, caseId);
      assert.deepEqual(openInquiry.evidence_refs, [selected.ref]);
      assert.equal(openInquiry.state, 'pending');
      assert.equal(openInquiry.questions_pending, 2);
      assert.equal(openInquiry.questions_total, 2);
      for (const secret of [
        privateChatTurn.turn_id, privateChatTurn.message_id, privateChatTurn.analyst_id,
        chatText, 'pq-1', 'pq-2', '"kind":"message"', '"message_id"', '"thread_id"', '"analyst_id"',
      ]) {
        assert.equal(otherActive.body.includes(secret), false, `shared active chat leak ${secret}`);
      }
      for (const turn of shared.turns) assert.equal(turn.kind, 'observe');

      // The chat author's own lab-wide active read is the same shared list:
      // private chat turns never appear there either, even for their author.
      const analystActive = await getActive(hosted, analyst);
      assert.equal(analystActive.statusCode, 200, analystActive.body);
      assert.deepEqual(analystActive.json(), shared);
      assert.equal(analystActive.body.includes(privateChatTurn.turn_id), false);
      assert.equal(analystActive.body.includes(privateChatTurn.message_id), false);
      assert.equal(analystActive.body.includes(chatText), false);

      // The private thread itself stays private to its author as before.
      const otherConversation = await hosted.inject({
        method: 'GET',
        url: `/api/v1/conversations?case_id=${encodeURIComponent(caseId)}`,
        headers: { cookie: otherMember },
      });
      assert.equal(otherConversation.statusCode, 200, otherConversation.body);
      assert.deepEqual(otherConversation.json<{ messages: unknown[] }>().messages, []);
      assert.equal(otherConversation.body.includes(chatText), false);
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});
