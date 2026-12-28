import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { HttpDefenderAdapter } from '../../apps/api/defender-http.js';
import { runWorkerTick } from '../../apps/api/hosted-worker-core.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import {
  CaseFinding as CaseFindingSchema, MessagePacket, ObservePacket,
  type CaseFinding, type CaseSnapshot as BaseCaseSnapshot, type PacketCase,
} from '../../packages/contracts/v1.js';
import {
  FindingInput, FindingsRead,
  type FindingView,
} from '../../packages/contracts/p10.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { DefenderTurns } from '../../packages/p06/turns.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-defender-findings-test-session-secret-thirty-two-bytes';
const DEFENDER_TOKEN = 'focused-defender-findings-token-value';
const CONNECTOR_TOKEN = 'focused-defender-findings-connector-token';

// Compile-time parity: a packet case finding is exactly FindingView without the
// packet-redundant envelope fields, and a packet case keeps the base snapshot.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type FindingParity = Equal<Omit<FindingView, 'v' | 'lab_id' | 'case_id'>, CaseFinding>;
type CaseParity = Equal<Omit<PacketCase, 'findings'>, BaseCaseSnapshot>;
const parity: [FindingParity, CaseParity] = [true, true];

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type HostedFinding = FindingView & { authored_by_label: string; owner_label?: string };
type HostedFindingsRead = FindingsRead & {
  labels: Record<string, string>; findings: HostedFinding[];
};

function contractFinding(finding: HostedFinding): FindingView {
  const { authored_by_label: _label, owner_label: _ownerLabel, ...contract } = finding;
  return contract;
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

// Loopback HTTP defender using the public ExampleDefender. It captures the exact
// authenticated PUT packets, so tests can assert what the defender was given.
async function startCaptureDefender(lab: string) {
  const example = new ExampleDefender(lab);
  const packets = new Map<string, unknown>();
  const calls: Array<{ method: string; turn: string; authorized: boolean; status: number }> = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);
    const authorized = req.headers.authorization === `Bearer ${DEFENDER_TOKEN}`;
    let body: unknown;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { body = undefined; }
    }
    let status = 404;
    let replyBody: unknown = { error: 'not_found' };
    if (!authorized) {
      status = 401; replyBody = { error: 'defender_auth_required' };
    } else if (parts.length === 5 && parts[0] === 'v1' && parts[1] === 'labs' &&
        parts[3] === 'turns') {
      const turn = parts[4]!;
      const reply = example.handle(
        req.method as 'PUT' | 'GET' | 'DELETE', parts[2]!, turn,
        req.method === 'PUT' ? body : undefined);
      status = reply.status;
      replyBody = reply.body;
      if (req.method === 'PUT' && status === 202) packets.set(turn, structuredClone(body));
    }
    calls.push({ method: req.method ?? '', turn: parts[4] ?? '', authorized, status });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(replyBody === undefined ? '' : JSON.stringify(replyBody));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 1;
  return {
    origin: `http://127.0.0.1:${port}`,
    packets,
    calls,
    complete: (turnId: string) => example.complete(turnId),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('P16C defender work packets carry immutable case findings and corrections without rewriting them', async () => {
  assert.deepEqual(parity, [true, true]);
  await disposableLab(async (_store, pool: Pool) => {
    const defender = await startCaptureDefender(HOSTED_LAB);
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      defender: { origin: defender.origin, token: DEFENDER_TOKEN },
      connectorToken: CONNECTOR_TOKEN,
    });
    const adapter = new HttpDefenderAdapter({ origin: defender.origin, token: DEFENDER_TOKEN });
    const turns = new DefenderTurns({
      pool, adapter, commanderId: 'lab-defender', contextId: 'copperline-lab',
    });
    const batches = new DefenderBatches({
      pool, turns, labId: HOSTED_LAB, commanderId: 'lab-defender', contextId: 'copperline-lab',
    });
    try {
      const operator = await signIn(hosted, provider, {
        subject: 'zoltra-packet-findings-op', email: 'packet.findings@zoltra.test',
        email_verified: true, givenName: 'Pia', familyName: 'Packet',
      });
      const me = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: operator } });
      assert.equal(me.statusCode, 200, me.body);
      const operatorId = me.json<{ principal_id: string }>().principal_id;

      const get = (url: string) => hosted.inject({ method: 'GET', url, headers: { cookie: operator } });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {},
        payload: payload as Record<string, unknown>,
      });

      const ingest = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` },
        payload: { v: '1.0', cursor: 1, record: record('packet-finding-0001', 'PI-PACKET-0001', 61000, '2026-12-22T12:00:00.000Z') },
      });
      assert.equal(ingest.statusCode, 200, ingest.body);
      const ref = ingest.json<{ observation: { ref: string } }>().observation.ref;
      const opened = await post('/api/v1/cases', operator, {
        v: '1.0', request_id: 'packet-finding-case-open', evidence_ref: ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      // Before any finding exists, the observe packet keeps the legacy seven-key
      // case snapshot with no empty findings field.
      const beforeFindings = await post('/api/v1/defender/turns', operator, {
        v: '1.0', request_id: 'packet-finding-turn-before', evidence_ref: ref,
      });
      assert.equal(beforeFindings.statusCode, 202, beforeFindings.body);
      const beforeView = beforeFindings.json<{
        turn_id: string; packet: { cases: Array<Record<string, unknown>> };
      }>();
      assert.deepEqual(Object.keys(beforeView.packet.cases[0]!).sort(),
        ['case_id', 'evidence_refs', 'outstanding_action_ids', 'owner', 'revision', 'scope', 'status']);
      assert.equal(Object.hasOwn(beforeView.packet.cases[0]!, 'findings'), false);
      const beforeStored = (await pool.query<{
        packet: { cases: Array<Record<string, unknown>> }; case_findings: Record<string, unknown>;
      }>('SELECT packet, case_findings FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
      [HOSTED_LAB, beforeView.turn_id])).rows[0]!;
      assert.deepEqual(Object.keys(beforeStored.packet.cases[0]!).sort(),
        ['case_id', 'evidence_refs', 'outstanding_action_ids', 'owner', 'revision', 'scope', 'status']);
      assert.deepEqual(beforeStored.case_findings, {});

      // Operator records an elevated finding, then a linked correction. The
      // original remains unchanged and the correction is separately attributed.
      const originalInput: FindingInput = {
        v: '1.0', request_id: 'packet-finding-original-1',
        subject: 'Supplier payee changed after approval on PI-PACKET-0001',
        observed_behavior: 'The invoice record names a different payee than the approval evidence.',
        severity: 'high',
        why: 'A changed payee could divert a supplier payment before Finance releases it.',
        contrary_evidence: ['A second approval record names the original payee.'],
        uncertainty: 'Finance may still be reviewing the supplier change request.',
        evidence_refs: [ref],
        impact: 'One supplier payment could be misdirected while Finance reviews it.',
        time_window: { start: '2026-12-22T12:00:00.000Z', end: null },
        affected_parties: [{ name: 'Northwind Supplies', kind: 'supplier' }],
        response: { summary: 'Analyst recorded a requested response without claiming execution.', action_ids: [] },
        remaining_obligations: [
          { summary: 'Finance confirms whether the payee change was approved.', owner_principal_id: operatorId, due_at: '2026-12-23T12:00:00.000Z' },
        ],
        owner_principal_id: operatorId,
      };
      const createdResponse = await post(`/api/v1/cases/${caseId}/findings`, operator, originalInput);
      assert.equal(createdResponse.statusCode, 200, createdResponse.body);
      const original = createdResponse.json<HostedFinding>();
      const correctionInput: FindingInput = {
        v: '1.0', request_id: 'packet-finding-correction-1',
        subject: 'Correction: payee change was approved before the payment run',
        observed_behavior: 'Correction: Finance approved the payee change on 2026-12-22 before the payment run.',
        severity: 'medium',
        why: 'The approval timing changes how urgently Finance must verify the change.',
        contrary_evidence: [],
        uncertainty: 'The payment run window is not recorded in this case evidence.',
        evidence_refs: [ref],
      };
      const correctedResponse = await post(
        `/api/v1/findings/${encodeURIComponent(original.finding_id)}/corrections`, operator, correctionInput);
      assert.equal(correctedResponse.statusCode, 200, correctedResponse.body);
      const correction = correctedResponse.json<HostedFinding>();

      const findingsResponse = await get(`/api/v1/cases/${caseId}/findings`);
      assert.equal(findingsResponse.statusCode, 200, findingsResponse.body);
      const baseline = findingsResponse.json<HostedFindingsRead>();
      assert.equal(baseline.findings.length, 2);
      assert.deepEqual(baseline.findings.map(contractFinding).map((finding) => finding.finding_id),
        [original.finding_id, correction.finding_id]);
      assert.deepEqual(baseline.findings[0]!.correction_ids, [correction.finding_id]);
      assert.equal(baseline.findings[0]!.observed_behavior, originalInput.observed_behavior);
      assert.equal(baseline.findings[1]!.corrects_finding_id, original.finding_id);
      const dbRows = async () => (await pool.query<{
        finding_id: string; case_id: string; principal_id: string; corrects_finding_id: string | null;
        body: unknown; recorded_at: Date;
      }>(`SELECT finding_id, case_id::text AS case_id, principal_id, corrects_finding_id, body, recorded_at
          FROM p10_findings WHERE lab_id=$1 AND case_id=$2::uuid
          ORDER BY recorded_at, finding_id`, [HOSTED_LAB, caseId]))
        .rows.map((row) => ({ ...row, recorded_at: row.recorded_at.toISOString() }));
      const baselineRows = await dbRows();
      assert.equal(baselineRows.length, 2);

      // The earlier packet's case snapshot has no findings; completed after the
      // correction exists, it is retained as stale and changes no finding.
      defender.complete(beforeView.turn_id);
      await turns.processStoredTurn(HOSTED_LAB, beforeView.turn_id);
      const staleTurn = await get(`/api/v1/defender/turns/${encodeURIComponent(beforeView.turn_id)}`);
      assert.equal(staleTurn.statusCode, 200, staleTurn.body);
      assert.equal(staleTurn.json<{ result: { state: string } }>().result.state, 'stale');
      assert.deepEqual(await dbRows(), baselineRows);

      // A fresh observe packet carries both immutable entries with attribution,
      // correction links, elevation fields and no envelope/display-label leakage.
      const afterFindings = await post('/api/v1/defender/turns', operator, {
        v: '1.0', request_id: 'packet-finding-turn-after', evidence_ref: ref,
      });
      assert.equal(afterFindings.statusCode, 202, afterFindings.body);
      const afterView = afterFindings.json<{
        turn_id: string; packet: { kind: string; cases: Array<{ findings?: CaseFinding[] }> };
      }>();
      const afterPacket = defender.packets.get(afterView.turn_id);
      assert.ok(afterPacket, 'defender received the fresh PUT packet');
      assert.equal(Value.Check(ObservePacket, afterPacket), true);
      assert.equal((afterPacket as { cases: Array<{ findings?: unknown[] }> }).cases[0]!.findings?.length, 2);
      const packetFindings = (afterPacket as { cases: Array<{ findings: CaseFinding[] }> }).cases[0]!.findings;
      assert.ok(packetFindings.every((finding) => Value.Check(CaseFindingSchema, finding)));
      const [packetOriginal, packetCorrection] = packetFindings;
      assert.ok(packetOriginal && packetCorrection);
      for (const entry of packetFindings) {
        assert.equal(Object.hasOwn(entry, 'v'), false);
        assert.equal(Object.hasOwn(entry, 'lab_id'), false);
        assert.equal(Object.hasOwn(entry, 'case_id'), false);
        assert.equal(Object.hasOwn(entry, 'authored_by_label'), false);
      }
      assert.equal(packetOriginal.finding_id, original.finding_id);
      assert.equal(packetOriginal.authored_by, operatorId);
      assert.equal(packetOriginal.recorded_at, original.recorded_at);
      assert.equal(packetOriginal.corrects_finding_id, null);
      assert.deepEqual(packetOriginal.correction_ids, [correction.finding_id]);
      assert.equal(packetOriginal.subject, original.subject);
      assert.equal(packetOriginal.observed_behavior, originalInput.observed_behavior);
      assert.equal(packetOriginal.severity, originalInput.severity);
      assert.equal(packetOriginal.why, originalInput.why);
      assert.deepEqual(packetOriginal.contrary_evidence, originalInput.contrary_evidence);
      assert.equal(packetOriginal.uncertainty, originalInput.uncertainty);
      assert.deepEqual(packetOriginal.evidence_refs, originalInput.evidence_refs);
      assert.equal(packetOriginal.impact, originalInput.impact);
      assert.deepEqual(packetOriginal.time_window, originalInput.time_window);
      assert.deepEqual(packetOriginal.affected_parties, originalInput.affected_parties);
      assert.deepEqual(packetOriginal.response, originalInput.response);
      assert.deepEqual(packetOriginal.remaining_obligations, originalInput.remaining_obligations);
      assert.equal(packetOriginal.owner_principal_id, operatorId);
      assert.equal(packetCorrection.finding_id, correction.finding_id);
      assert.equal(packetCorrection.corrects_finding_id, original.finding_id);
      assert.deepEqual(packetCorrection.correction_ids, []);
      assert.equal(packetCorrection.authored_by, operatorId);
      assert.equal(packetCorrection.recorded_at, correction.recorded_at);
      assert.equal(packetCorrection.observed_behavior, correctionInput.observed_behavior);
      assert.equal(packetCorrection.why, correctionInput.why);
      assert.equal(packetCorrection.severity, correctionInput.severity);

      // Storage keeps the closed legacy packet for old readers while the
      // per-case snapshot carries findings to the defender and new view.
      const afterStored = (await pool.query<{
        packet: { cases: Array<Record<string, unknown>> };
        case_findings: Record<string, CaseFinding[]>;
      }>('SELECT packet, case_findings FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
      [HOSTED_LAB, afterView.turn_id])).rows[0]!;
      assert.deepEqual(Object.keys(afterStored.packet.cases[0]!).sort(),
        ['case_id', 'evidence_refs', 'outstanding_action_ids', 'owner', 'revision', 'scope', 'status']);
      assert.equal(Object.hasOwn(afterStored.packet.cases[0]!, 'findings'), false);
      assert.deepEqual(afterStored.case_findings[caseId], packetFindings);
      const afterViewRead = await get(`/api/v1/defender/turns/${encodeURIComponent(afterView.turn_id)}`);
      assert.equal(afterViewRead.statusCode, 200, afterViewRead.body);
      assert.deepEqual(afterViewRead.json<{
        packet: { cases: Array<{ findings?: CaseFinding[] }> };
      }>().packet.cases[0]!.findings, packetFindings);

      // Completing the fresh turn applies it; the defender reply/read never
      // edits or rewrites the stored findings.
      defender.complete(afterView.turn_id);
      await turns.processStoredTurn(HOSTED_LAB, afterView.turn_id);
      const appliedTurn = await get(`/api/v1/defender/turns/${encodeURIComponent(afterView.turn_id)}`);
      assert.equal(appliedTurn.statusCode, 200, appliedTurn.body);
      assert.equal(appliedTurn.json<{ result: { state: string } }>().result.state, 'applied');
      assert.deepEqual(await dbRows(), baselineRows);
      assert.deepEqual((await get(`/api/v1/cases/${caseId}/findings`)).json(), baseline);

      // The batched observe path and the chat message path use the same case
      // finding projection: the worker dispatches both to the restored defender.
      const asked = await post('/api/v1/conversations/messages', operator, {
        v: '1.0', request_id: 'packet-finding-chat-1', case_id: caseId,
        body: 'What correction did the analyst record on this case?', object_ref: caseId,
      });
      assert.equal(asked.statusCode, 200, asked.body);
      const chat = asked.json<{ message_id: string }>();
      const tick1 = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(tick1.batch_errors.length, 0, JSON.stringify(tick1.batch_errors));
      assert.equal(tick1.batches_dispatched, 1);
      const { rows: packetTurns } = await pool.query<{ turn_id: string; kind: string }>(`
        SELECT turn_id, packet->>'kind' AS kind FROM p06_defender_turns
        WHERE lab_id=$1 AND turn_id NOT IN ($2,$3)
        ORDER BY packet->>'created_at', turn_id`,
      [HOSTED_LAB, beforeView.turn_id, afterView.turn_id]);
      const batchTurn = packetTurns.find((row) => row.kind === 'observe');
      const messageTurn = packetTurns.find((row) => row.kind === 'message');
      assert.ok(batchTurn && messageTurn, JSON.stringify(packetTurns));
      for (const turnId of [batchTurn!.turn_id, messageTurn!.turn_id]) {
        const packet = defender.packets.get(turnId) as
          | { kind: string; cases?: Array<{ findings?: CaseFinding[] }>; conversation?: { message_id?: string } }
          | undefined;
        assert.ok(packet, `defender received ${turnId}`);
        assert.equal(Value.Check(packet.kind === 'message' ? MessagePacket : ObservePacket, packet), true);
        const sent = packet.cases?.[0]?.findings;
        assert.equal(sent?.length, 2, `${packet.kind} packet carries findings`);
        assert.deepEqual(sent, packetFindings);
        const stored = (await pool.query<{
          packet: { cases: Array<Record<string, unknown>> };
          case_findings: Record<string, CaseFinding[]>;
        }>('SELECT packet, case_findings FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
        [HOSTED_LAB, turnId])).rows[0]!;
        assert.deepEqual(Object.keys(stored.packet.cases[0]!).sort(),
          ['case_id', 'evidence_refs', 'outstanding_action_ids', 'owner', 'revision', 'scope', 'status']);
        assert.equal(Object.hasOwn(stored.packet.cases[0]!, 'findings'), false);
        assert.deepEqual(stored.case_findings[caseId], packetFindings);
      }
      const messagePacket = defender.packets.get(messageTurn!.turn_id) as {
        conversation: { message_id: string };
      };
      assert.equal(messagePacket.conversation.message_id, chat.message_id);
      defender.complete(batchTurn!.turn_id);
      defender.complete(messageTurn!.turn_id);
      const tick2 = await runWorkerTick({ pool, labId: HOSTED_LAB, turns, batches });
      assert.equal(tick2.message_replies, 1);
      assert.equal(tick2.turns.some((turn) => turn.outcome === 'error'), false, JSON.stringify(tick2.turns));
      const conversations = await get(
        `/api/v1/conversations?case_id=${encodeURIComponent(caseId)}&object_ref=${encodeURIComponent(caseId)}`);
      assert.equal(conversations.statusCode, 200, conversations.body);
      const messages = conversations.json<{
        messages: Array<{ author_id: string; body: string }>;
      }>().messages;
      assert.equal(messages.some((message) => message.author_id === 'lab-defender' &&
        message.body.includes('Fixture defender answer')), true);
      assert.deepEqual(await dbRows(), baselineRows);
      assert.deepEqual((await get(`/api/v1/cases/${caseId}/findings`)).json(), baseline);

      // A pending turn created by old code has a legacy packet and a NULL
      // snapshot column. New code reconstructs the findings that existed at
      // packet.created_at: an unchanged turn with existing findings applies.
      const legacyPending = await post('/api/v1/defender/turns', operator, {
        v: '1.0', request_id: 'packet-finding-legacy-pending', evidence_ref: ref,
      });
      assert.equal(legacyPending.statusCode, 202, legacyPending.body);
      const legacyView = legacyPending.json<{ turn_id: string }>();
      await pool.query(
        'UPDATE p06_defender_turns SET case_findings=NULL WHERE lab_id=$1 AND turn_id=$2',
        [HOSTED_LAB, legacyView.turn_id]);
      defender.complete(legacyView.turn_id);
      await turns.processStoredTurn(HOSTED_LAB, legacyView.turn_id);
      const legacyRead = await get(`/api/v1/defender/turns/${encodeURIComponent(legacyView.turn_id)}`);
      assert.equal(legacyRead.statusCode, 200, legacyRead.body);
      const legacyResult = legacyRead.json<{
        result: { state: string };
        packet: { cases: Array<{ findings?: CaseFinding[] }> };
      }>();
      assert.equal(legacyResult.result.state, 'applied');
      assert.equal(legacyResult.packet.cases[0]!.findings?.length, 2);

      // A legacy packet created before those findings existed reconstructs an
      // empty snapshot and is marked stale once the findings are live.
      const oldClockTurns = new DefenderTurns({
        pool, now: () => '2026-12-22T00:00:00.000Z',
        commanderId: 'lab-defender', contextId: 'copperline-lab',
      });
      const legacyOld = await oldClockTurns.createObservationTurn(
        { labId: HOSTED_LAB, principalId: operatorId },
        { v: '1.0', request_id: 'packet-finding-legacy-old', evidence_ref: ref },
      );
      await pool.query(
        'UPDATE p06_defender_turns SET case_findings=NULL WHERE lab_id=$1 AND turn_id=$2',
        [HOSTED_LAB, legacyOld.turn_id]);
      await turns.dispatchStoredTurn(HOSTED_LAB, legacyOld.turn_id);
      const legacyOldPacket = defender.packets.get(legacyOld.turn_id) as
        { cases: Array<Record<string, unknown>> } | undefined;
      assert.ok(legacyOldPacket);
      assert.equal(Object.hasOwn(legacyOldPacket.cases[0]!, 'findings'), false);
      defender.complete(legacyOld.turn_id);
      await turns.processStoredTurn(HOSTED_LAB, legacyOld.turn_id);
      const legacyOldRead = await get(`/api/v1/defender/turns/${encodeURIComponent(legacyOld.turn_id)}`);
      assert.equal(legacyOldRead.statusCode, 200, legacyOldRead.body);
      assert.equal(legacyOldRead.json<{ result: { state: string } }>().result.state, 'stale');

      // Closed-world validation rejects unreviewed extra finding fields or a
      // missing attribution field instead of passing them through.
      const tampered = structuredClone(defender.packets.get(afterView.turn_id)) as {
        cases: Array<{ findings: Array<Record<string, unknown>> }>;
      };
      tampered.cases[0]!.findings[0]!.extra = 'not-a-contract-field';
      assert.equal(Value.Check(ObservePacket, tampered), false);
      const unattributed = structuredClone(defender.packets.get(afterView.turn_id)) as {
        cases: Array<{ findings: Array<Record<string, unknown>> }>;
      };
      delete unattributed.cases[0]!.findings[0]!.authored_by;
      assert.equal(Value.Check(ObservePacket, unattributed), false);

      // A genuine later correction invalidates a pending turn created before
      // it: the defender keeps the creation snapshot and the turn is stale.
      const pendingTurn = await post('/api/v1/defender/turns', operator, {
        v: '1.0', request_id: 'packet-finding-turn-pending', evidence_ref: ref,
      });
      assert.equal(pendingTurn.statusCode, 202, pendingTurn.body);
      const pendingView = pendingTurn.json<{
        turn_id: string; packet: { cases: Array<{ findings?: CaseFinding[] }> };
      }>();
      assert.equal(pendingView.packet.cases[0]!.findings?.length, 2);
      const pendingSent = defender.packets.get(pendingView.turn_id) as {
        cases: Array<{ findings?: CaseFinding[] }>;
      };
      assert.equal(pendingSent.cases[0]!.findings?.length, 2);
      const lateCorrection = await post(
        `/api/v1/findings/${encodeURIComponent(original.finding_id)}/corrections`, operator, {
          v: '1.0', request_id: 'packet-finding-correction-2',
          subject: 'Second correction: a later finding changes the pending turn',
          observed_behavior: 'A later correction was recorded after the pending turn was created.',
          severity: 'low',
          why: 'A later correction makes the earlier packet snapshot outdated.',
          contrary_evidence: [],
          uncertainty: 'The pending turn was not created with this later correction.',
          evidence_refs: [ref],
        });
      assert.equal(lateCorrection.statusCode, 200, lateCorrection.body);
      const late = lateCorrection.json<HostedFinding>();
      defender.complete(pendingView.turn_id);
      await turns.processStoredTurn(HOSTED_LAB, pendingView.turn_id);
      const pendingCompleted = await get(`/api/v1/defender/turns/${encodeURIComponent(pendingView.turn_id)}`);
      assert.equal(pendingCompleted.statusCode, 200, pendingCompleted.body);
      assert.equal(pendingCompleted.json<{ result: { state: string } }>().result.state, 'stale');
      assert.deepEqual((await get(`/api/v1/cases/${caseId}/findings`)).json<HostedFindingsRead>()
        .findings[0]!.correction_ids.slice().sort(), [correction.finding_id, late.finding_id].sort());
      const afterLateRows = await dbRows();
      assert.deepEqual(afterLateRows.map((row) => row.finding_id),
        [original.finding_id, correction.finding_id, late.finding_id]);
      // The earlier applied turn keeps the two-finding creation snapshot.
      const appliedView = await get(`/api/v1/defender/turns/${encodeURIComponent(afterView.turn_id)}`);
      assert.equal(appliedView.statusCode, 200, appliedView.body);
      assert.equal(appliedView.json<{
        packet: { cases: Array<{ findings?: CaseFinding[] }> };
      }>().packet.cases[0]!.findings?.length, 2);
    } finally {
      await hosted.close();
      await defender.close();
    }
  });
});
