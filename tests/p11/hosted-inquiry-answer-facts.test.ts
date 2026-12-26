import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { HttpDefenderAdapter } from '../../apps/api/defender-http.js';
import { runWorkerTick } from '../../apps/api/hosted-worker-core.js';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import {
  InquiriesRead, InquiryView,
  type InquiryQuestionView, type InquirySynthesisView,
} from '../../packages/contracts/p06.js';
import type { SourceRecord } from '../../packages/contracts/v1.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { Inquiries } from '../../packages/p06/inquiries.js';
import { DefenderTurns } from '../../packages/p06/turns.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-inquiry-answer-facts-test-session-secret-at-least-thirty-two-bytes';
const DEFENDER_TOKEN = 'focused-answer-facts-defender-token-value';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;
type HostedLabelSource = 'profile' | 'fallback';
type HostedQuestion = InquiryQuestionView & {
  answer_recorded_at: string | null;
  answer_source: 'zoltra' | 'ares' | null;
};
type HostedSynthesis = InquirySynthesisView & {
  recorded_by_label: string; recorded_by_label_source: HostedLabelSource;
};
type HostedInquiry = Omit<InquiryView, 'questions' | 'synthesis'> & {
  recorded_by_label: string; recorded_by_label_source: HostedLabelSource;
  questions: HostedQuestion[];
  synthesis: HostedSynthesis | null;
};
type HostedInquiriesRead = Omit<InquiriesRead, 'inquiries'> & {
  labels: Record<string, string>;
  inquiries: HostedInquiry[];
};

const CLOSED_QUESTION_KEYS = ['question', 'question_id', 'rejection', 'result', 'status', 'task'];
const HOSTED_ANSWER_KEYS = ['answer_recorded_at', 'answer_source'];
const CLOSED_INQUIRY_KEYS = [
  'case_id', 'case_refs', 'inquiry_id', 'questions', 'recorded_at', 'recorded_by',
  'status', 'synthesis',
];
const HOSTED_AUTHOR_KEYS = ['recorded_by_label', 'recorded_by_label_source'];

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
    occurred_at: '2026-12-20T08:00:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: 18200, currency: 'USD' },
  };
}

function contractQuestion(question: HostedQuestion): InquiryQuestionView {
  const {
    answer_recorded_at: _answerRecordedAt, answer_source: _answerSource, ...contract
  } = question;
  return contract;
}

function contractInquiries(read: HostedInquiriesRead): InquiriesRead {
  return {
    v: read.v, case_id: read.case_id,
    inquiries: read.inquiries.map((inquiry) => {
      const {
        recorded_by_label: _inquiryLabel, recorded_by_label_source: _inquirySource,
        synthesis, questions, ...contract
      } = inquiry;
      const contractQuestions = questions.map(contractQuestion);
      if (!synthesis) return { ...contract, questions: contractQuestions, synthesis: null };
      const {
        recorded_by_label: _synthesisLabel, recorded_by_label_source: _synthesisSource,
        ...contractSynthesis
      } = synthesis;
      return { ...contract, questions: contractQuestions, synthesis: contractSynthesis };
    }),
  };
}

type DefenderCall = { method: string; path: string; authorized: boolean };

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

test('P16C hosted inquiry answer facts: a built-in ARES answer stores and returns its exact answer time and source; replay and manual v1 stay closed', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const ownerUser: VerifiedZoltraUser = {
        subject: 'zoltra-answer-facts-owner-1', email: 'owen.answerfacts@zoltra.test',
        email_verified: true, givenName: 'Owen', familyName: 'Owner',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-answer-facts-viewer-2', email: 'vera.answerfacts@zoltra.test',
        email_verified: true,
      };
      const owner = await signIn(hosted, provider, ownerUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const ownerMe = await meOf(owner);
      const viewerMe = await meOf(viewer);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      const obs = await store.ingest(connector, disputeRecord('answer-facts-sync-1', 'INV-AF-SYNC'));
      const opened = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'answer-facts-open-sync', evidence_ref: obs.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      const syncStart = {
        v: '1.0' as const, request_id: 'answer-facts-sync-start', case_id: caseId,
        questions: [
          { question_id: 'q-sync-a', question: 'What does the stored record show first?' },
          { question_id: 'q-sync-b', question: 'What does the stored record leave open second?' },
        ],
      };
      const started = await post(`/api/v1/cases/${caseId}/inquiries`, owner, syncStart);
      assert.equal(started.statusCode, 200, started.body);
      const created = started.json<InquiryView>();
      assert.ok(Value.Check(InquiryView, created));
      assert.equal(created.recorded_by, ownerMe.principal_id);
      assert.equal(created.status, 'pending');
      assert.equal(created.questions.every((question) => question.status === 'completed'), true);
      for (const question of created.questions) {
        assert.deepEqual(Object.keys(question).sort(), CLOSED_QUESTION_KEYS);
        assert.equal(Object.hasOwn(question, 'answer_recorded_at'), false);
        assert.equal(Object.hasOwn(question, 'answer_source'), false);
      }

      const resultRowsQuery = `SELECT question_id, status, recorded_at, answer_source
          FROM p06_inquiry_question_results
          WHERE lab_id=$1 AND inquiry_id=$2 ORDER BY question_id`;
      const { rows: resultRows } = await pool.query<{
        question_id: string; status: string; recorded_at: Date; answer_source: string | null;
      }>(resultRowsQuery, [HOSTED_LAB, created.inquiry_id]);
      assert.deepEqual(resultRows.map((row) => row.status), ['completed', 'completed']);
      assert.deepEqual(resultRows.map((row) => row.answer_source), ['ares', 'ares']);
      const storedTimes = new Map(
        resultRows.map((row) => [row.question_id, row.recorded_at.toISOString()]));
      for (const question of created.questions) assert.ok(storedTimes.has(question.question_id));

      const listedResponse = await get(`/api/v1/cases/${caseId}/inquiries`, viewer);
      assert.equal(listedResponse.statusCode, 200, listedResponse.body);
      assert.equal(listedResponse.headers['cache-control'], 'no-store');
      const listed = listedResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listed)), listedResponse.body);
      assert.deepEqual(Object.keys(listed).sort(), ['case_id', 'inquiries', 'labels', 'v']);
      assert.equal(listed.inquiries.length, 1);
      const inquiry = listed.inquiries[0]!;
      assert.deepEqual(Object.keys(inquiry).sort(),
        [...CLOSED_INQUIRY_KEYS, ...HOSTED_AUTHOR_KEYS].sort());
      assert.equal(inquiry.inquiry_id, created.inquiry_id);
      assert.equal(inquiry.recorded_by, ownerMe.principal_id);
      assert.equal(inquiry.recorded_by_label, 'Owen O');
      assert.equal(inquiry.recorded_by_label_source, 'profile');
      assert.equal(inquiry.synthesis, null);
      assert.deepEqual(inquiry.questions.map(contractQuestion), created.questions);
      for (const question of inquiry.questions) {
        assert.deepEqual(Object.keys(question).sort(),
          [...CLOSED_QUESTION_KEYS, ...HOSTED_ANSWER_KEYS].sort());
        assert.equal(question.answer_recorded_at, storedTimes.get(question.question_id));
        assert.equal(question.answer_source, 'ares');
      }
      assert.deepEqual(listed.labels, { [ownerMe.principal_id]: 'Owen O' });

      // Replaying the same inquiry request returns the stored closed view
      // without writing another result row or changing stored answer facts.
      const replayed = await post(`/api/v1/cases/${caseId}/inquiries`, owner, syncStart);
      assert.equal(replayed.statusCode, 200, replayed.body);
      assert.deepEqual(replayed.json(), created);
      const { rows: replayedRows } = await pool.query<{
        question_id: string; status: string; recorded_at: Date; answer_source: string | null;
      }>(resultRowsQuery, [HOSTED_LAB, created.inquiry_id]);
      assert.deepEqual(replayedRows, resultRows);
      const listedAgain = await get(`/api/v1/cases/${caseId}/inquiries`, viewer);
      assert.equal(listedAgain.statusCode, 200, listedAgain.body);
      assert.deepEqual(listedAgain.json(), listed);

      const anonymous = await get(`/api/v1/cases/${caseId}/inquiries`);
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });
      const malformed = await get(
        `/api/v1/cases/${encodeURIComponent('bad case id!')}/inquiries`, viewer);
      assert.equal(malformed.statusCode, 422, malformed.body);
      assert.deepEqual(malformed.json(), { error: 'invalid_contract' });
      const missing = await get('/api/v1/cases/case-missing-answer-facts/inquiries', viewer);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.deepEqual(missing.json(), { error: 'case_not_found' });

      // Manual v1 keeps the closed InquiriesRead shape and exact question keys.
      const manualInquiries = new Inquiries({
        pool, aresLabId: HOSTED_LAB,
        child: {
          async run(): Promise<never> {
            throw new Error('manual_read_must_not_execute_inquiry');
          },
        },
      });
      const manual = manualApi(
        store, { labId: HOSTED_LAB, principalId: viewerMe.principal_id },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, manualInquiries,
      );
      try {
        const manualResponse = await manual.inject({
          method: 'GET', url: `/api/v1/cases/${caseId}/inquiries`,
        });
        assert.equal(manualResponse.statusCode, 200, manualResponse.body);
        const manualBody = manualResponse.json<InquiriesRead>();
        assert.ok(Value.Check(InquiriesRead, manualBody), manualResponse.body);
        assert.deepEqual(Object.keys(manualBody).sort(), ['case_id', 'inquiries', 'v']);
        assert.equal(Object.hasOwn(manualBody, 'labels'), false);
        const manualInquiry = manualBody.inquiries[0]!;
        assert.deepEqual(Object.keys(manualInquiry).sort(), CLOSED_INQUIRY_KEYS);
        for (const question of manualInquiry.questions) {
          assert.deepEqual(Object.keys(question).sort(), CLOSED_QUESTION_KEYS);
          assert.equal(Object.hasOwn(question, 'answer_recorded_at'), false);
          assert.equal(Object.hasOwn(question, 'answer_source'), false);
        }
        assert.deepEqual(manualBody, contractInquiries(listed));
      } finally {
        await manual.close();
      }
    } finally {
      await hosted.close();
    }
  });
});

test('P16C hosted inquiry answer facts: a deferred defender answer records only its stored answer time; matching turns and configured defender leave source unknown', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const fake = await startFakeDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: fake.origin, token: DEFENDER_TOKEN },
    });
    try {
      const operatorUser: VerifiedZoltraUser = {
        subject: 'zoltra-answer-facts-worker-1', email: 'wren.answerfacts@zoltra.test',
        email_verified: true, givenName: 'Wren', familyName: 'Worker',
      };
      const operator = await signIn(hosted, provider, operatorUser);
      const me = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: operator } });
      assert.equal(me.statusCode, 200, me.body);
      const operatorMe = me.json<{ principal_id: string }>();
      const get = (url: string) => hosted.inject({ method: 'GET', url, headers: { cookie: operator } });
      const post = (url: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie: operator }, payload: payload as Record<string, unknown>,
      });

      const obs = await store.ingest(connector, disputeRecord('answer-facts-deferred-1', 'INV-AF-DEFERRED'));
      const opened = await post('/api/v1/cases', {
        v: '1.0', request_id: 'answer-facts-open-deferred', evidence_ref: obs.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;
      const inquiry = await post(`/api/v1/cases/${caseId}/inquiries`, {
        v: '1.0', request_id: 'answer-facts-deferred-start', case_id: caseId,
        questions: [
          { question_id: 'q-defer-a', question: 'What does the deferred answer report first?' },
          { question_id: 'q-defer-b', question: 'What does the deferred answer leave open second?' },
        ],
      });
      assert.equal(inquiry.statusCode, 200, inquiry.body);
      const created = inquiry.json<InquiryView>();
      assert.ok(Value.Check(InquiryView, created));
      assert.equal(created.questions.every((question) => question.status === 'pending'), true);
      for (const question of created.questions) {
        assert.deepEqual(Object.keys(question).sort(), CLOSED_QUESTION_KEYS);
        assert.equal(Object.hasOwn(question, 'answer_recorded_at'), false);
        assert.equal(Object.hasOwn(question, 'answer_source'), false);
      }

      const pendingResponse = await get(`/api/v1/cases/${caseId}/inquiries`);
      assert.equal(pendingResponse.statusCode, 200, pendingResponse.body);
      const pendingListing = pendingResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(pendingListing)));
      for (const question of pendingListing.inquiries[0]!.questions) {
        assert.deepEqual(Object.keys(question).sort(),
          [...CLOSED_QUESTION_KEYS, ...HOSTED_ANSWER_KEYS].sort());
        assert.equal(question.status, 'pending');
        assert.equal(question.result, null);
        assert.equal(question.answer_recorded_at, null);
        assert.equal(question.answer_source, null);
      }

      const { rows: turnRows } = await pool.query<{
        turn_id: string; question_id: string; commander_id: string;
      }>(`SELECT turn_id, packet->'conversation'->>'message_id' AS question_id,
                 packet->>'commander_id' AS commander_id
          FROM p06_defender_turns
          WHERE lab_id=$1 AND packet->>'kind'='message'
            AND packet->'conversation'->>'thread_id'=$2
          ORDER BY question_id`, [HOSTED_LAB, created.inquiry_id]);
      assert.deepEqual(turnRows.map((row) => row.question_id), ['q-defer-a', 'q-defer-b']);
      assert.equal(turnRows.every((row) => row.commander_id === 'lab-defender'), true);
      const turnsByQuestion = new Map(turnRows.map((row) => [row.question_id, row.turn_id]));
      const adapter = new HttpDefenderAdapter({ origin: fake.origin, token: DEFENDER_TOKEN });
      const turns = new DefenderTurns({
        pool, adapter, commanderId: 'lab-defender', contextId: 'copperline-lab',
      });
      const batches = new DefenderBatches({
        pool, turns, labId: HOSTED_LAB, commanderId: 'lab-defender', contextId: 'copperline-lab',
      });
      const inquiryTurnIds = new Set(turnsByQuestion.values());
      const dispatch = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(dispatch.inquiry_results, 0);
      const dispatchInquiryTurns = dispatch.turns.filter((turn) => inquiryTurnIds.has(turn.turn_id));
      assert.equal(dispatchInquiryTurns.length, 2, JSON.stringify({ dispatch, turnRows }));
      assert.equal(dispatchInquiryTurns.every((turn) => turn.status === 'accepted'), true,
        JSON.stringify(dispatch));
      for (const turnId of turnsByQuestion.values()) fake.complete(turnId);
      const applied = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      const appliedInquiryTurns = applied.turns.filter((turn) => inquiryTurnIds.has(turn.turn_id));
      assert.equal(appliedInquiryTurns.length, 2, JSON.stringify(applied));
      assert.equal(appliedInquiryTurns.every((turn) => turn.status === 'completed'), true,
        JSON.stringify(applied));
      assert.equal(applied.inquiry_results, 2, JSON.stringify(applied));

      const deferredRowsQuery = `SELECT question_id, status, recorded_at, answer_source
          FROM p06_inquiry_question_results
          WHERE lab_id=$1 AND inquiry_id=$2 ORDER BY question_id`;
      const { rows: resultRows } = await pool.query<{
        question_id: string; status: string; recorded_at: Date; answer_source: string | null;
      }>(deferredRowsQuery, [HOSTED_LAB, created.inquiry_id]);
      assert.deepEqual(resultRows.map((row) => row.status), ['completed', 'completed']);
      // The deferred defender turn contract records only the configured
      // commander_id and no proven producer for the exact answer, so the
      // stored writer leaves source unknown (null).
      assert.deepEqual(resultRows.map((row) => row.answer_source), [null, null]);
      const storedTimes = new Map(
        resultRows.map((row) => [row.question_id, row.recorded_at.toISOString()]));
      const { rows: turnResultRows } = await pool.query<{
        turn_id: string; result: { state: string; recorded_at?: string };
      }>(`SELECT turn_id, result FROM p06_defender_turns
          WHERE lab_id=$1 AND turn_id = ANY($2::text[])`, [HOSTED_LAB, [...turnsByQuestion.values()]]);
      assert.equal(turnResultRows.length, 2);
      for (const row of turnResultRows) {
        assert.equal(row.result.state, 'applied');
        assert.equal(typeof row.result.recorded_at, 'string');
      }

      const listedResponse = await get(`/api/v1/cases/${caseId}/inquiries`);
      assert.equal(listedResponse.statusCode, 200, listedResponse.body);
      assert.equal(listedResponse.headers['cache-control'], 'no-store');
      const listed = listedResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listed)), listedResponse.body);
      const listedInquiry = listed.inquiries[0]!;
      assert.equal(listedInquiry.inquiry_id, created.inquiry_id);
      assert.equal(listedInquiry.recorded_by, operatorMe.principal_id);
      assert.equal(listedInquiry.recorded_by_label, 'Wren W');
      assert.equal(listedInquiry.recorded_by_label_source, 'profile');
      for (const question of listedInquiry.questions) {
        assert.deepEqual(Object.keys(question).sort(),
          [...CLOSED_QUESTION_KEYS, ...HOSTED_ANSWER_KEYS].sort());
        assert.equal(question.status, 'completed');
        assert.ok(question.result);
        assert.ok(question.result.uncertainty.includes('Defender'));
        assert.equal(question.answer_recorded_at, storedTimes.get(question.question_id));
        assert.equal(question.answer_source, null);
      }

      // Repeating the worker tick records no second result and changes no
      // stored answer fact.
      const replayTick = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(replayTick.inquiry_results, 0, JSON.stringify(replayTick));
      const { rows: replayedRows } = await pool.query<{
        question_id: string; status: string; recorded_at: Date; answer_source: string | null;
      }>(deferredRowsQuery, [HOSTED_LAB, created.inquiry_id]);
      assert.deepEqual(replayedRows, resultRows);
      const listedAgain = await get(`/api/v1/cases/${caseId}/inquiries`);
      assert.equal(listedAgain.statusCode, 200, listedAgain.body);
      assert.deepEqual(listedAgain.json(), listed);
    } finally {
      await hosted.close();
      await fake.close();
    }
  });
});

test('P16C hosted inquiry answer facts: legacy, pending and rejected answers stay independently unknown and stored answer time or source never borrows another row, case or lab', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const ownerUser: VerifiedZoltraUser = {
        subject: 'zoltra-answer-facts-legacy-owner-1', email: 'lena.answerfacts@zoltra.test',
        email_verified: true, givenName: 'Lena', familyName: 'Legacy',
      };
      const owner = await signIn(hosted, provider, ownerUser);
      const get = (url: string) => hosted.inject({ method: 'GET', url, headers: { cookie: owner } });
      const post = (url: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie: owner }, payload: payload as Record<string, unknown>,
      });
      const obsA = await store.ingest(connector, disputeRecord('answer-facts-legacy-a-1', 'INV-AF-LEG-A'));
      const obsB = await store.ingest(connector, disputeRecord('answer-facts-legacy-b-1', 'INV-AF-LEG-B'));
      const openedA = await post('/api/v1/cases', {
        v: '1.0', request_id: 'answer-facts-open-legacy-a', evidence_ref: obsA.ref,
      });
      assert.equal(openedA.statusCode, 201, openedA.body);
      const caseA = openedA.json<{ case_id: string }>().case_id;
      const openedB = await post('/api/v1/cases', {
        v: '1.0', request_id: 'answer-facts-open-legacy-b', evidence_ref: obsB.ref,
      });
      assert.equal(openedB.statusCode, 201, openedB.body);
      const caseB = openedB.json<{ case_id: string }>().case_id;

      type LegacyQuestion = {
        questionId: string; question: string;
        result?: {
          finding: string; uncertainty: string; recordedAt: string;
          answerSource?: 'zoltra' | 'ares' | null;
        };
        rejection?: { reason: string; recordedAt: string };
      };
      const insertLegacy = async (input: {
        labId: string; caseId: string; caseRef: string;
        inquiryId: string; requestId: string; recordedBy: string; recordedAt: string;
        questionRecordedAt: string; questions: LegacyQuestion[];
        synthesis?: {
          synthesisId: string; requestId: string; questionIds: string[];
          text: string; recordedBy: string; recordedAt: string;
        };
      }) => {
        const request = {
          v: '1.0', request_id: input.requestId, case_id: input.caseId,
          questions: input.questions.map((question) => ({
            question_id: question.questionId, question: question.question,
          })),
        };
        await pool.query(`
          INSERT INTO p06_inquiries(
            lab_id,inquiry_id,request_id,case_id,case_refs,request,recorded_by,recorded_at)
          VALUES ($1,$2,$3,$4::uuid,$5::jsonb,$6::jsonb,$7,$8)`, [
          input.labId, input.inquiryId, input.requestId, input.caseId,
          JSON.stringify([input.caseRef]), JSON.stringify(request),
          input.recordedBy, input.recordedAt,
        ]);
        for (const [ordinal, question] of input.questions.entries()) {
          const task = {
            v: '1.0', lab_id: input.labId, inquiry_id: input.inquiryId, case_id: input.caseId,
            question_id: question.questionId, question: question.question,
            case_refs: [input.caseRef],
            available_operations: [
              'evidence.read', 'entity.history', 'bill.read', 'bill.eligibility', 'business.status',
            ],
            expected_response: 'read_only_finding',
          };
          await pool.query(`
            INSERT INTO p06_inquiry_questions(
              lab_id,inquiry_id,ordinal,question_id,question,task,recorded_at)
            VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`, [
            input.labId, input.inquiryId, ordinal, question.questionId, question.question,
            JSON.stringify(task), input.questionRecordedAt,
          ]);
          if (question.result) {
            const result = {
              v: '1.0', lab_id: input.labId, inquiry_id: input.inquiryId,
              question_id: question.questionId, evidence_refs: [input.caseRef],
              finding: question.result.finding, uncertainty: question.result.uncertainty,
            };
            await pool.query(`
              INSERT INTO p06_inquiry_question_results(
                lab_id,inquiry_id,question_id,status,result,rejection_reason,recorded_at,answer_source)
              VALUES ($1,$2,$3,'completed',$4::jsonb,NULL,$5,$6)`, [
              input.labId, input.inquiryId, question.questionId,
              JSON.stringify(result), question.result.recordedAt,
              question.result.answerSource ?? null,
            ]);
          } else if (question.rejection) {
            await pool.query(`
              INSERT INTO p06_inquiry_question_results(
                lab_id,inquiry_id,question_id,status,result,rejection_reason,recorded_at)
              VALUES ($1,$2,$3,'rejected',NULL,$4,$5)`, [
              input.labId, input.inquiryId, question.questionId,
              question.rejection.reason, question.rejection.recordedAt,
            ]);
          }
        }
        if (input.synthesis) {
          const synthesisInput = {
            v: '1.0', request_id: input.synthesis.requestId, inquiry_id: input.inquiryId,
            case_id: input.caseId, case_refs: [input.caseRef],
            question_ids: input.synthesis.questionIds, synthesis: input.synthesis.text,
          };
          await pool.query(`
            INSERT INTO p06_inquiry_syntheses(
              lab_id,inquiry_id,synthesis_id,request_id,case_id,case_refs,question_ids,
              synthesis,input,recorded_by,recorded_at)
            VALUES ($1,$2,$3,$4,$5::uuid,$6::jsonb,$7::jsonb,$8,$9::jsonb,$10,$11)`, [
            input.labId, input.inquiryId, input.synthesis.synthesisId,
            input.synthesis.requestId, input.caseId, JSON.stringify([input.caseRef]),
            JSON.stringify(input.synthesis.questionIds), input.synthesis.text,
            JSON.stringify(synthesisInput), input.synthesis.recordedBy, input.synthesis.recordedAt,
          ]);
        }
      };

      const legacyInquiryId = 'inquiry-answer-facts-legacy-1';
      const pendingInquiryId = 'inquiry-answer-facts-pending';
      const legacyCaseBInquiryId = 'inquiry-answer-facts-case-b';
      await insertLegacy({
        labId: HOSTED_LAB, caseId: caseA, caseRef: obsA.ref,
        inquiryId: legacyInquiryId, requestId: 'answer-facts-legacy-req-1',
        recordedBy: 'automated-worker', recordedAt: '2026-12-24T09:00:00.000Z',
        questionRecordedAt: '2026-12-24T09:00:01.000Z',
        questions: [
          {
            questionId: 'q-answer-a', question: 'What did the legacy answer record first?',
            result: {
              finding: 'Legacy fixture read-only answer mentioning Zoltra and ARES only to prove the source is not inferred from text.',
              uncertainty: 'Legacy fixture uncertainty; no producer recorded.',
              recordedAt: '2026-12-24T09:15:30.250Z',
            },
          },
          {
            questionId: 'q-answer-b', question: 'What did the legacy answer record second?',
            result: {
              finding: 'Second legacy fixture read-only answer from the stored record only.',
              uncertainty: 'Second legacy fixture uncertainty; no producer recorded.',
              recordedAt: '2026-12-24T09:17:45.500Z',
            },
          },
          {
            questionId: 'q-rejected', question: 'What did the rejected legacy child return?',
            rejection: { reason: 'child_error', recordedAt: '2026-12-24T09:16:00.000Z' },
          },
        ],
        synthesis: {
          synthesisId: 'synthesis-answer-facts-legacy-1',
          requestId: 'answer-facts-legacy-synth-1',
          questionIds: ['q-answer-a', 'q-answer-b'],
          text: 'Legacy fixture synthesis from the two completed answers; no action is authorized.',
          recordedBy: 'automated-worker', recordedAt: '2026-12-24T11:00:00.000Z',
        },
      });
      await insertLegacy({
        labId: HOSTED_LAB, caseId: caseA, caseRef: obsA.ref,
        inquiryId: pendingInquiryId, requestId: 'answer-facts-pending-req-1',
        recordedBy: 'automated-worker', recordedAt: '2026-12-24T10:00:00.000Z',
        questionRecordedAt: '2026-12-24T10:00:01.000Z',
        questions: [
          { questionId: 'q-pending-a', question: 'What does the pending question ask first?' },
          { questionId: 'q-pending-b', question: 'What does the pending question ask second?' },
        ],
      });
      // Case B carries controlled stored provenance values to prove the hosted
      // read maps only each row's own stored answer_source, never borrowing
      // case A's unknown rows or another lab.
      await insertLegacy({
        labId: HOSTED_LAB, caseId: caseB, caseRef: obsB.ref,
        inquiryId: legacyCaseBInquiryId, requestId: 'answer-facts-case-b-req-1',
        recordedBy: 'automated-worker', recordedAt: '2026-12-24T12:00:00.000Z',
        questionRecordedAt: '2026-12-24T12:00:01.000Z',
        questions: [
          {
            questionId: 'q-answer-a', question: 'What does the other case answer show first?',
            result: {
              finding: 'Other-case legacy answer for case B only.',
              uncertainty: 'Other-case legacy uncertainty.',
              recordedAt: '2026-12-24T12:30:00.000Z', answerSource: 'zoltra',
            },
          },
          {
            questionId: 'q-answer-b', question: 'What does the other case answer show second?',
            result: {
              finding: 'Second other-case legacy answer for case B only.',
              uncertainty: 'Second other-case legacy uncertainty.',
              recordedAt: '2026-12-24T12:31:00.000Z', answerSource: 'ares',
            },
          },
        ],
      });

      // A foreign lab holds the same inquiry and question ids with completed
      // results and different times; the hosted lab's pending questions must
      // stay unknown instead of borrowing those foreign rows.
      const otherLabObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' },
        disputeRecord('answer-facts-other-lab-1', 'INV-AF-OTHERLAB'));
      const otherLabCase = await store.changeCase(
        { labId: 'other-lab', principalId: 'outsider' },
        { v: '1.0', request_id: 'answer-facts-other-lab-open', evidence_ref: otherLabObs.ref });
      await insertLegacy({
        labId: 'other-lab', caseId: otherLabCase.case_id, caseRef: otherLabObs.ref,
        inquiryId: pendingInquiryId, requestId: 'answer-facts-other-lab-req-1',
        recordedBy: 'outsider', recordedAt: '2026-12-24T12:45:00.000Z',
        questionRecordedAt: '2026-12-24T12:45:01.000Z',
        questions: [
          {
            questionId: 'q-pending-a', question: 'What does the other lab pending question show first?',
            result: {
              finding: 'Foreign lab completed answer that must not leak.',
              uncertainty: 'Foreign lab uncertainty.',
              recordedAt: '2026-12-24T13:00:00.000Z', answerSource: 'zoltra',
            },
          },
          {
            questionId: 'q-pending-b', question: 'What does the other lab pending question show second?',
            result: {
              finding: 'Second foreign lab completed answer that must not leak.',
              uncertainty: 'Second foreign lab uncertainty.',
              recordedAt: '2026-12-24T13:01:00.000Z', answerSource: 'zoltra',
            },
          },
        ],
      });
      const { rows: foreignRows } = await pool.query<{
        question_id: string; recorded_at: Date; answer_source: string | null;
      }>(`
        SELECT question_id, recorded_at, answer_source FROM p06_inquiry_question_results
        WHERE lab_id='other-lab' AND inquiry_id=$1 ORDER BY question_id`, [pendingInquiryId]);
      assert.deepEqual(foreignRows.map((row) => row.recorded_at.toISOString()),
        ['2026-12-24T13:00:00.000Z', '2026-12-24T13:01:00.000Z']);
      assert.deepEqual(foreignRows.map((row) => row.answer_source), ['zoltra', 'zoltra']);

      const listedAResponse = await get(`/api/v1/cases/${caseA}/inquiries`);
      assert.equal(listedAResponse.statusCode, 200, listedAResponse.body);
      assert.equal(listedAResponse.headers['cache-control'], 'no-store');
      const listedA = listedAResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listedA)), listedAResponse.body);
      assert.equal(listedA.inquiries.length, 2);
      const legacy = listedA.inquiries.find((inquiry) => inquiry.inquiry_id === legacyInquiryId);
      assert.ok(legacy);
      assert.equal(legacy.recorded_at, '2026-12-24T09:00:00.000Z');
      assert.equal(legacy.recorded_by, 'automated-worker');
      assert.equal(legacy.recorded_by_label_source, 'fallback');
      assert.equal(legacy.status, 'synthesized');
      assert.ok(legacy.synthesis);
      assert.equal(legacy.synthesis.recorded_at, '2026-12-24T11:00:00.000Z');
      assert.equal(legacy.synthesis.recorded_by_label_source, 'fallback');
      assert.deepEqual(Object.keys(legacy.synthesis).sort(),
        [...['case_refs', 'question_ids', 'recorded_at', 'recorded_by', 'synthesis', 'synthesis_id'],
          ...HOSTED_AUTHOR_KEYS].sort());
      assert.equal(Object.hasOwn(legacy.synthesis, 'answer_recorded_at'), false);
      assert.equal(Object.hasOwn(legacy.synthesis, 'answer_source'), false);
      const answerA = legacy.questions.find((question) => question.question_id === 'q-answer-a')!;
      const answerB = legacy.questions.find((question) => question.question_id === 'q-answer-b')!;
      const rejected = legacy.questions.find((question) => question.question_id === 'q-rejected')!;
      assert.equal(answerA.status, 'completed');
      assert.equal(answerA.answer_recorded_at, '2026-12-24T09:15:30.250Z');
      assert.equal(answerA.answer_source, null);
      assert.notEqual(answerA.answer_recorded_at, legacy.recorded_at);
      assert.notEqual(answerA.answer_recorded_at, legacy.synthesis.recorded_at);
      assert.notEqual(answerA.answer_recorded_at, '2026-12-24T09:00:01.000Z');
      assert.equal(answerB.answer_recorded_at, '2026-12-24T09:17:45.500Z');
      assert.equal(answerB.answer_source, null);
      assert.equal(rejected.status, 'rejected');
      assert.equal(rejected.result, null);
      assert.equal(rejected.answer_recorded_at, null);
      assert.equal(rejected.answer_source, null);
      assert.deepEqual(rejected.rejection, {
        reason: 'child_error', recorded_at: '2026-12-24T09:16:00.000Z',
      });
      const pending = listedA.inquiries.find((inquiry) => inquiry.inquiry_id === pendingInquiryId);
      assert.ok(pending);
      assert.equal(pending.recorded_at, '2026-12-24T10:00:00.000Z');
      assert.equal(pending.synthesis, null);
      assert.deepEqual(pending.questions.map((question) => question.status), ['pending', 'pending']);
      for (const question of pending.questions) {
        assert.deepEqual(Object.keys(question).sort(),
          [...CLOSED_QUESTION_KEYS, ...HOSTED_ANSWER_KEYS].sort());
        assert.equal(question.result, null);
        assert.equal(question.answer_recorded_at, null);
        assert.equal(question.answer_source, null);
      }
      assert.equal(listedAResponse.body.includes('2026-12-24T13:00:00.000Z'), false);
      assert.equal(listedAResponse.body.includes('2026-12-24T13:01:00.000Z'), false);
      for (const forbidden of [
        ownerUser.email, ownerUser.subject,
        '2026-12-24T12:30:00.000Z', '2026-12-24T12:31:00.000Z',
      ]) {
        assert.equal(listedAResponse.body.includes(forbidden), false, forbidden);
      }

      const listedBResponse = await get(`/api/v1/cases/${caseB}/inquiries`);
      assert.equal(listedBResponse.statusCode, 200, listedBResponse.body);
      const listedB = listedBResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listedB)), listedBResponse.body);
      assert.equal(listedB.inquiries.length, 1);
      const caseBInquiry = listedB.inquiries[0]!;
      assert.equal(caseBInquiry.inquiry_id, legacyCaseBInquiryId);
      const caseBAnswerA = caseBInquiry.questions.find((question) => question.question_id === 'q-answer-a')!;
      const caseBAnswerB = caseBInquiry.questions.find((question) => question.question_id === 'q-answer-b')!;
      assert.equal(caseBAnswerA.answer_recorded_at, '2026-12-24T12:30:00.000Z');
      assert.equal(caseBAnswerB.answer_recorded_at, '2026-12-24T12:31:00.000Z');
      assert.equal(caseBAnswerA.answer_source, 'zoltra');
      assert.equal(caseBAnswerB.answer_source, 'ares');

      const isolated = await get(`/api/v1/cases/${otherLabCase.case_id}/inquiries`);
      assert.equal(isolated.statusCode, 404, isolated.body);
      assert.equal(isolated.headers['cache-control'], 'no-store');
      assert.deepEqual(isolated.json(), { error: 'case_not_found' });
      assert.equal(isolated.body.includes(pendingInquiryId), false);
      assert.equal(isolated.body.includes('2026-12-24T13:00:00.000Z'), false);
      assert.equal(isolated.body.includes('outsider'), false);
    } finally {
      await hosted.close();
    }
  });
});
