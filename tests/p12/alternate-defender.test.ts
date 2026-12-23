// P12 alternate-defender contract check on an isolated synthetic lab.
// A separate plain-Node process (examples/alternate-defender/server.mjs) with
// no ARES or Zoltra imports implements the public HTTP turn contract. The real
// hosted app, durable worker tick services and HttpDefenderAdapter talk to it
// over loopback HTTP against scratch PostgreSQL only. No production provider,
// hosted deployment or Zoltra code is contacted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_CONNECTOR_ID, HOSTED_LAB } from '../../apps/api/hosted.js';
import { HttpDefenderAdapter } from '../../apps/api/defender-http.js';
import { runWorkerTick } from '../../apps/api/hosted-worker-core.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { DefenderTurns } from '../../packages/p06/turns.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'alternate-defender-test-session-secret-at-least-thirty-two-bytes';
const CONNECTOR_TOKEN = 'alternate-defender-hosted-connector-token';
const DEFENDER_DELAY_MS = 600;
const SERVER_SCRIPT = fileURLToPath(new URL('../../../examples/alternate-defender/server.mjs', import.meta.url));

type DefenderLine = {
  event: 'turn';
  method: string;
  lab: string;
  turn: string;
  status: number;
  document_status: string | null;
};

function sleep(ms: number) {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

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

async function startAlternateDefender(token: string, lab: string) {
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ARES_ALT_DEFENDER_TOKEN: token,
      ARES_ALT_DEFENDER_LAB: lab,
      ARES_ALT_DEFENDER_PORT: '0',
      ARES_ALT_DEFENDER_DELAY_MS: String(DEFENDER_DELAY_MS),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: DefenderLine[] = [];
  let stderrBuffer = '';
  let stdoutBuffer = '';
  const ready = new Promise<{ status: string; origin: string; lab: string | null; delay_ms: number }>(
    (resolve, reject) => {
      const onData = (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf8');
        const newline = stdoutBuffer.indexOf('\n');
        if (newline < 0) return;
        child.stdout.off('data', onData);
        try { resolve(JSON.parse(stdoutBuffer.slice(0, newline))); }
        catch (error) { reject(error); }
      };
      child.stdout.on('data', onData);
      child.once('exit', (code) => reject(new Error(`alternate_defender_exited:${String(code)}`)));
    },
  );
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuffer += chunk.toString('utf8');
    const parts = stderrBuffer.split('\n');
    stderrBuffer = parts.pop() ?? '';
    for (const line of parts) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as DefenderLine;
        if (parsed.event === 'turn') lines.push(parsed);
      } catch { /* keep raw failure lines out of the request log */ }
    }
  });
  const readyLine = await ready;
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  return {
    pid: child.pid,
    ready: readyLine,
    lines,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    },
  };
}

async function waitForLine(lines: DefenderLine[], predicate: (line: DefenderLine) => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = lines.find(predicate);
    if (found) return found;
    await sleep(10);
  }
  throw new Error('defender_request_line_missing');
}

test('P12 alternate defender: separate non-Zoltra process completes accepted, poll and applied result on an isolated lab', async () => {
  const defenderToken = randomBytes(24).toString('hex');
  const alt = await startAlternateDefender(defenderToken, HOSTED_LAB);
  try {
    await disposableLab(async (_store, pool) => {
      const provider = new FixtureAuthKitProvider();
      // Seed disabled so the lab starts empty: the only committed arrival is
      // the synthetic observation ingested below.
      const hosted = await createHostedApp({
        pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
        seed: false,
        defender: { origin: alt.ready.origin, token: defenderToken },
        connectorToken: CONNECTOR_TOKEN,
      });
      await pool.query('INSERT INTO labs (id) VALUES ($1) ON CONFLICT DO NOTHING', [HOSTED_LAB]);
      await pool.query(
        `INSERT INTO connector_scopes (lab_id, connector_id, org_id, source)
         VALUES ($1,$2,'org-a','billing') ON CONFLICT DO NOTHING`,
        [HOSTED_LAB, HOSTED_CONNECTOR_ID]);
      const adapter = new HttpDefenderAdapter({ origin: alt.ready.origin, token: defenderToken });
      const turns = new DefenderTurns({
        pool, adapter, commanderId: 'lab-defender', contextId: 'copperline-lab',
      });
      const batches = new DefenderBatches({
        pool, turns, labId: HOSTED_LAB, commanderId: 'lab-defender', contextId: 'copperline-lab',
      });
      try {
        const operator = await signIn(hosted, provider, {
          subject: 'zoltra-altdef-operator', email: 'altdef.operator@zoltra.test', email_verified: true,
        });
        const fresh = record('ticket-altdef-0001', 'PI-ALTDEF-0001', 51500, '2026-12-23T13:00:00.000Z');
        const ingest = await hosted.inject({
          method: 'POST', url: '/api/v1/lab/observations',
          headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` },
          payload: { v: '1.0', cursor: 1, record: fresh },
        });
        assert.equal(ingest.statusCode, 200, ingest.body);
        const observation = ingest.json<{ observation: { ref: string; subject: Record<string, string> } }>().observation;
        const ref = observation.ref;

        // First worker tick batches the committed arrival and sends PUT. The
        // alternate process accepts before its processing delay elapses.
        const first = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
        assert.equal(first.batches_dispatched, 1);
        assert.equal(first.batch_errors.length, 0);
        const { rows: [part] } = await pool.query<{ turn_id: string; observation_refs: string[] }>(
          'SELECT turn_id, observation_refs FROM p06_batch_parts WHERE lab_id=$1 ORDER BY part', [HOSTED_LAB]);
        assert.ok(part?.observation_refs.includes(ref));
        const turnId = part.turn_id;

        const storedAccepted = await pool.query<{
          document: { status: string }; result: unknown; connection: string;
        }>('SELECT document, result, connection FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
        [HOSTED_LAB, turnId]);
        assert.equal(storedAccepted.rows[0]?.document.status, 'accepted');
        assert.equal(storedAccepted.rows[0]?.result, null);
        assert.equal(storedAccepted.rows[0]?.connection, 'connected');
        const acceptedPut = await waitForLine(alt.lines, (line) => line.method === 'PUT' &&
          line.turn === turnId && line.status === 202 && line.document_status === 'accepted');

        // Direct HTTP poll before the delay reports accepted; after the delay
        // the same turn id reports completed with one closed-world Finding.
        const pollUrl = `${alt.ready.origin}/v1/labs/${HOSTED_LAB}/turns/${turnId}`;
        const beforeReady = await fetch(pollUrl, { headers: { authorization: `Bearer ${defenderToken}` } });
        assert.equal(beforeReady.status, 200);
        const beforeBody = await beforeReady.json() as { status: string; turn_id: string };
        assert.equal(beforeBody.status, 'accepted');
        assert.equal(beforeBody.turn_id, turnId);
        await sleep(DEFENDER_DELAY_MS + 150);
        const afterReady = await fetch(pollUrl, { headers: { authorization: `Bearer ${defenderToken}` } });
        assert.equal(afterReady.status, 200);
        const completedBody = await afterReady.json() as {
          status: string; lab_id: string; turn_id: string;
          outputs: Array<{
            type: string; evidence_refs: string[]; subject: Record<string, string>;
            observed_behavior: string; why: string; severity: string;
          }>;
        };
        assert.equal(completedBody.status, 'completed');
        assert.equal(completedBody.lab_id, HOSTED_LAB);
        assert.equal(completedBody.turn_id, turnId);
        assert.equal(completedBody.outputs.length, 1);
        assert.equal(completedBody.outputs[0]?.type, 'finding');
        assert.deepEqual(completedBody.outputs[0]?.evidence_refs, [ref]);
        assert.deepEqual(completedBody.outputs[0]?.subject, observation.subject);
        assert.equal(completedBody.outputs[0]?.severity, 'informational');
        await waitForLine(alt.lines, (line) => line.method === 'GET' && line.turn === turnId &&
          line.status === 200 && line.document_status === 'accepted');
        await waitForLine(alt.lines, (line) => line.method === 'GET' && line.turn === turnId &&
          line.status === 200 && line.document_status === 'completed');

        // The worker's next tick polls the completed turn, validates it, and
        // stores the applied result once and advances the source cursor.
        const second = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
        assert.equal(second.turns[0]?.turn_id, turnId);
        assert.equal(second.turns[0]?.outcome, 'advanced');
        assert.equal(second.turns[0]?.status, 'completed');
        const { rows: [stored] } = await pool.query<{
          document: { status: string };
          result: { state: string; outputs: Array<{ type: string; evidence_refs: string[]; observed_behavior: string }> };
          connection: string;
        }>('SELECT document, result, connection FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
        [HOSTED_LAB, turnId]);
        assert.equal(stored.document.status, 'completed');
        assert.equal(stored.result.state, 'applied');
        assert.equal(stored.result.outputs[0]?.type, 'finding');
        assert.deepEqual(stored.result.outputs[0]?.evidence_refs, [ref]);
        assert.equal(stored.connection, 'connected');
        const { rows: [cursor] } = await pool.query<{ cursor_seq: string }>(
          `SELECT cursor_seq::text AS cursor_seq FROM p06_source_cursors WHERE lab_id=$1 AND source='billing'`,
          [HOSTED_LAB]);
        assert.ok(Number(cursor?.cursor_seq) >= 1);

        // The applied result attributed to the generic lab defender reaches
        // Shift and the case observe-turn view.
        const shift = await hosted.inject({ method: 'GET', url: '/api/v1/shift', headers: { cookie: operator } });
        assert.equal(shift.statusCode, 200, shift.body);
        const shiftBody = shift.json<{
          defender: {
            status: { connection: string; mode: string };
            results: Array<{ turn_id: string; defender_label: string; evidence_refs: string[];
              outputs: Array<{ type: string; observed_behavior: string; why: string }> }>;
          };
        }>();
        assert.equal(shiftBody.defender.status.connection, 'connected');
        const shiftResult = shiftBody.defender.results.find((entry) => entry.turn_id === turnId);
        assert.ok(shiftResult, 'alternate defender result visible on Shift');
        assert.equal(shiftResult!.defender_label, 'Lab defender');
        assert.deepEqual(shiftResult!.evidence_refs, [ref]);
        assert.equal(shiftResult!.outputs[0]?.observed_behavior, completedBody.outputs[0]?.observed_behavior);
        const opened = await hosted.inject({
          method: 'POST', url: '/api/v1/cases', headers: { cookie: operator },
          payload: { v: '1.0', request_id: 'altdef-case-open', evidence_ref: ref },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const caseId = opened.json<{ case_id: string }>().case_id;
        const caseTurns = await hosted.inject({
          method: 'GET', url: `/api/v1/cases/${encodeURIComponent(caseId)}/observe-turns`,
          headers: { cookie: operator },
        });
        assert.equal(caseTurns.statusCode, 200, caseTurns.body);
        const observeTurns = caseTurns.json<{
          turns: Array<{ turn_id: string; status: string; result: { state: string; outputs: Array<{ type: string }> } | null }>;
        }>().turns;
        assert.equal(observeTurns.length, 1);
        assert.equal(observeTurns[0]?.status, 'completed');
        assert.equal(observeTurns[0]?.result?.state, 'applied');
        assert.equal(observeTurns[0]?.result?.outputs[0]?.type, 'finding');

        // The same process also answers a read-only message turn with a
        // closed-world Message scoped to the thread and cited observation.
        const posted = await hosted.inject({
          method: 'POST', url: '/api/v1/conversations/messages', headers: { cookie: operator },
          payload: {
            v: '1.0', request_id: 'altdef-chat-1', case_id: caseId,
            body: 'What does the packet record show about this invoice?', object_ref: caseId,
          },
        });
        assert.equal(posted.statusCode, 200, posted.body);
        const { rows: [messageTurn] } = await pool.query<{ turn_id: string }>(
          `SELECT turn_id FROM p06_defender_turns WHERE lab_id=$1 AND packet->>'kind'='message'`,
          [HOSTED_LAB]);
        assert.ok(messageTurn);
        const third = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
        assert.equal(third.turns.find((entry) => entry.turn_id === messageTurn.turn_id)?.status, 'accepted');
        await sleep(DEFENDER_DELAY_MS + 150);
        const fourth = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
        assert.equal(fourth.turns.find((entry) => entry.turn_id === messageTurn.turn_id)?.status, 'completed');
        assert.equal(fourth.message_replies, 1);
        const conversation = await hosted.inject({
          method: 'GET',
          url: `/api/v1/conversations?case_id=${encodeURIComponent(caseId)}&object_ref=${encodeURIComponent(caseId)}`,
          headers: { cookie: operator },
        });
        assert.equal(conversation.statusCode, 200, conversation.body);
        const messages = conversation.json<{
          messages: Array<{ author_id: string; body: string; can_approve: boolean }>;
        }>().messages;
        assert.equal(messages.length, 2);
        assert.equal(messages[1]?.author_id, 'lab-defender');
        assert.equal(messages[1]?.can_approve, false);
        assert.ok(messages[1]?.body.includes('Alternate defender example'));
        assert.ok(messages[1]?.body.includes(ref));

        // DELETE on an accepted turn stores cancellation and returns it.
        const manualTurn = await hosted.inject({
          method: 'POST', url: '/api/v1/defender/turns', headers: { cookie: operator },
          payload: { v: '1.0', request_id: 'altdef-cancel-1', evidence_ref: ref },
        });
        assert.equal(manualTurn.statusCode, 202, manualTurn.body);
        const manualView = manualTurn.json<{ turn_id: string; document: { status: string } }>();
        assert.equal(manualView.document.status, 'accepted');
        const cancelled = await hosted.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${encodeURIComponent(manualView.turn_id)}`,
          headers: { cookie: operator },
        });
        assert.equal(cancelled.statusCode, 200, cancelled.body);
        assert.equal(cancelled.json<{ document: { status: string } }>().document.status, 'cancelled');
        await waitForLine(alt.lines, (line) => line.method === 'DELETE' && line.turn === manualView.turn_id &&
          line.status === 200 && line.document_status === 'cancelled');

        const receiptPath = process.env.ARES_ALT_DEFENDER_RECEIPT;
        if (receiptPath) {
          const requestLog = alt.lines.filter((line) => line.lab === HOSTED_LAB);
          writeFileSync(receiptPath, JSON.stringify({
            v: '1.0',
            gate: 'P12 alternate-defender contract check',
            scope: 'Isolated synthetic lab: scratch socket-only PostgreSQL, fixture identity provider, loopback HTTP. No production provider changes, no hosted deployment changes, no Zoltra code or private shortcut.',
            process: {
              entry: 'examples/alternate-defender/server.mjs',
              pid: alt.pid, origin: alt.ready.origin, lab: HOSTED_LAB,
              delay_ms: DEFENDER_DELAY_MS, imports_ares_or_zoltra: false,
              token_length: defenderToken.length,
            },
            accepted: {
              turn_id: turnId, observation_ref: ref,
              put_http_status: acceptedPut.status, put_document_status: acceptedPut.document_status,
              stored_document_status: storedAccepted.rows[0]?.document.status,
              stored_result: storedAccepted.rows[0]?.result,
              connection: storedAccepted.rows[0]?.connection,
            },
            poll: {
              before_ready: { http_status: beforeReady.status, document_status: beforeBody.status },
              after_ready: {
                http_status: afterReady.status, document_status: completedBody.status,
                output_type: completedBody.outputs[0]?.type,
                evidence_refs: completedBody.outputs[0]?.evidence_refs,
                subject_matches_observation: JSON.stringify(completedBody.outputs[0]?.subject) === JSON.stringify(observation.subject),
              },
            },
            result: {
              worker_tick: { outcome: second.turns[0]?.outcome, status: second.turns[0]?.status },
              document_status: stored.document.status,
              result_state: stored.result.state,
              result_output_type: stored.result.outputs[0]?.type,
              result_evidence_refs: stored.result.outputs[0]?.evidence_refs,
              source_cursor: Number(cursor?.cursor_seq ?? 0),
              shift_defender_connection: shiftBody.defender.status.connection,
              shift_result_visible: Boolean(shiftResult),
              shift_result_evidence_refs: shiftResult?.evidence_refs,
              case_observe_turn_status: observeTurns[0]?.status,
              case_observe_turn_result_state: observeTurns[0]?.result?.state,
            },
            message_turn: {
              turn_id: messageTurn.turn_id,
              accepted_status: third.turns.find((entry) => entry.turn_id === messageTurn.turn_id)?.status,
              completed_status: fourth.turns.find((entry) => entry.turn_id === messageTurn.turn_id)?.status,
              message_replies: fourth.message_replies,
              reply_author: messages[1]?.author_id, reply_can_approve: messages[1]?.can_approve,
            },
            cancel_turn: {
              turn_id: manualView.turn_id,
              accepted_status: manualView.document.status,
              delete_http_status: cancelled.statusCode,
              cancelled_document_status: 'cancelled',
            },
            requests: requestLog,
            manual_path: {
              reused_accepted_proof: 'artifacts/ares-v1/p11-persistent-lab/evidence/receipts/fresh-clone-p12.json',
              note: 'Clean self-host manual walkthrough with no account, hosted inference, model call or defender, and hosted defender_mode manual proving an analyst works without a defender. Reused, not rerun.',
            },
            limits: [
              'Deterministic example defender: read-only Finding and Message outputs only, no model inference, investigation or action/tool turns.',
              'Loopback HTTP on this isolated lab only; hosted production deployment and its private defender were not changed.',
              'Scratch PostgreSQL and fixture identity only; no real credentials, provider APIs, email or external network were used.',
            ],
          }, null, 2) + '\n', { mode: 0o600 });
        }
      } finally {
        await hosted.close();
      }
    });
  } finally {
    await alt.stop();
  }
});
