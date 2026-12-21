import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Writable } from 'node:stream';
import { Value } from '@sinclair/typebox/value';
import {
  CaseDecisionConflict, CaseRead, CaseSnapshot, EvidencePage, ManualProfile, Observation,
  type ResolveCase,
} from '../../packages/contracts/v1.js';
import { withManualFixture } from './fixture.js';

const reason = 'The billing desk recorded a routine invoice dispute.';
const requestId = 'p05b-review-1';
const exactSearch = '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=INV-0042';
const invalid = { status: 422, body: { error: 'fixture_invalid_request' } };
const blocked = { status: 404, body: { error: 'fixture_route_not_allowed' } };

test('P05B: closed seam, exact evidence scope, and durable replay after a lost reply', async () => {
  await withManualFixture(async ({ dispatch, readPersistedCase }) => {
    const get = (path: string) => dispatch({ method: 'GET', path });
    const boot = await get('/__p05b/bootstrap');
    assert.equal(boot.status, 200);
    const { case_id } = boot.body as { case_id: string };
    assert.deepEqual(boot.body, { v: '1.0', profile: 'p05b-manual', case_id });
    const profile = await get('/api/v1/me');
    assert.equal(profile.status, 200);
    assert.ok(Value.Check(ManualProfile, profile.body));
    assert.deepEqual(profile.body, {
      v: '1.0', lab_id: 'copperline', principal_id: 'analyst', role: 'operator', defender_mode: 'manual',
    });

    const casePath = `/api/v1/cases/${case_id}`;
    const before = await get(casePath);
    assert.equal(before.status, 200);
    assert.ok(Value.Check(CaseRead, before.body));
    assert.equal(before.body.case.case_id, case_id);
    assert.equal(before.body.case.revision, 0);
    assert.equal(before.body.case.status, 'open');
    assert.deepEqual(before.body.changes.map((entry) => entry.revision), [0]);

    const [ref] = before.body.case.evidence_refs;
    const evidencePath = `/api/v1/observations/${ref}`;
    const observation = await get(evidencePath);
    assert.equal(observation.status, 200);
    assert.ok(Value.Check(Observation, observation.body));
    assert.equal(observation.body.ref, ref);
    assert.equal(observation.body.native_id, 'ticket-42');
    assert.equal(observation.body.source_revision, 1);
    assert.deepEqual(observation.body.subject, before.body.case.scope);

    const exact = await get(exactSearch);
    assert.equal(exact.status, 200);
    assert.ok(Value.Check(EvidencePage, exact.body));
    assert.deepEqual(exact.body, { v: '1.0', observations: [observation.body], next_after: null });
    for (const query of [
      exactSearch.replace('org-a', 'org-b'), exactSearch.replace('billing', 'support'),
      exactSearch.replace('INV-0042', 'INV-004'),
    ]) assert.deepEqual(await get(query), {
      status: 200, body: { v: '1.0', observations: [], next_after: null },
    });

    for (const path of [
      '/api/v1/shift', '/api/v1/cases', '/api/v1/cases/unseeded-case', '/api/v1/observations/unseeded-observation',
      'http://ares.p05b.test/api/v1/me', '/api/v1/me?principal_id=viewer', casePath + '/changes',
    ]) assert.deepEqual(await get(path), blocked);
    assert.deepEqual(await dispatch({ method: 'POST', path: casePath, body: {} }), blocked);
    assert.deepEqual(await dispatch({ method: 'POST', path: '/api/v1/cases', body: {} }), blocked);
    for (const path of [exactSearch + '&org_id=org-b', exactSearch + '&after=other', '/api/v1/evidence?org_id=org-a'])
      assert.deepEqual(await get(path), invalid);
    assert.deepEqual(await dispatch({ method: 'GET', path: casePath, labId: 'other-lab' }), invalid);
    assert.deepEqual(await dispatch({ method: 'GET', path: casePath, headers: { 'x-role': 'owner' } }), invalid);
    assert.deepEqual(await dispatch({ method: 'GET', path: casePath, body: {} }), invalid);

    const decision = (body: ResolveCase) => dispatch({ method: 'POST', path: casePath + '/changes', body });
    const input: ResolveCase = {
      v: '1.0', request_id: requestId, expected_revision: 0, kind: 'resolve',
      disposition: 'routine_dispute', reason,
    };
    assert.deepEqual(await decision({ ...input, principal_id: 'viewer' } as ResolveCase), invalid);
    assert.deepEqual(await readPersistedCase(), before);

    // Driver deliberately drops the permitted reply after the underlying write completes.
    await decision(input);
    const after = await readPersistedCase();
    assert.equal(after.status, 200);
    assert.ok(Value.Check(CaseRead, after.body));
    assert.deepEqual(after.body.case, { ...before.body.case, revision: 1, status: 'resolved' });
    assert.deepEqual(after.body.changes.map((entry) => entry.revision), [0, 1]);
    assert.deepEqual(after.body.changes[0], before.body.changes[0]);
    const receipt = after.body.changes[1];
    assert.deepEqual(receipt.change, { target: case_id, input });
    assert.equal(receipt.principal_id, 'analyst');
    assert.ok(receipt.recorded_at.endsWith('Z'));

    const replay = await decision(input);
    assert.equal(replay.status, 200);
    assert.ok(Value.Check(CaseSnapshot, replay.body));
    assert.deepEqual(replay.body, after.body.case);
    const stale = await decision({ ...input, request_id: 'p05b-fresh-intent' });
    assert.equal(stale.status, 409);
    assert.ok(Value.Check(CaseDecisionConflict, stale.body));
    assert.deepEqual(stale.body, { error: 'case_revision_conflict', current: after.body.case });
    assert.deepEqual(await decision({ ...input, reason: 'Different analyst note.' }), {
      status: 409, body: { error: 'request_conflict' },
    });
    assert.deepEqual(await readPersistedCase(), after);
    assert.deepEqual(await get(evidencePath), observation);
    assert.deepEqual(await get('/__p05b/bootstrap'), boot);
  });
});

async function withPipe(run: (input: Writable, next: () => Promise<unknown>,
  atEnd: () => Promise<boolean>) => Promise<void>) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./stdio.js', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  let diagnostic = '';
  child.stderr.on('data', (chunk) => { diagnostic += chunk; });
  const next = async (): Promise<unknown> => {
    const frame = await lines.next();
    assert.equal(frame.done, false, diagnostic);
    return JSON.parse(frame.value) as unknown;
  };
  try {
    assert.deepEqual(await next(), { event: 'ready' });
    await run(child.stdin, next, async () => (await lines.next()).done === true);
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end();
    assert.deepEqual(await closed, [0, null], diagnostic);
    output.close();
  }
  const socketDir = diagnostic.match(/socket (\/tmp\/ares-p01-[^/]+)\//)?.[1];
  assert.ok(socketDir, diagnostic);
  assert.equal(existsSync(socketDir), false);
}

const bootstrapFrame = JSON.stringify({ method: 'GET', path: '/__p05b/bootstrap' });

test('P05B: private stdio protocol starts ready, validates frames, and cleans up on EOF', async () => {
  await withPipe(async (input, next, atEnd) => {
    input.write('{\n');
    assert.deepEqual(await next(), invalid);
    input.write(bootstrapFrame + '\n');
    const reply = await next() as { status: number; body: { profile: string; case_id: string } };
    assert.equal(reply.status, 200);
    assert.equal(reply.body.profile, 'p05b-manual');
    assert.match(reply.body.case_id, /^[0-9a-f-]{36}$/);
    input.write(JSON.stringify({ method: 'GET', path: '/api/v1/me', principal_id: 'owner' }) + '\n');
    assert.deepEqual(await next(), invalid);
    input.end();
    assert.equal(await atEnd(), true);
  });
});

test('P05B: bounded UTF-8 frames recover after overflow; EOF does not dispatch an unterminated read', async () => {
  const cap = 4096;
  const padded = (text: string, bytes: number) =>
    Buffer.from(text + ' '.repeat(bytes - Buffer.byteLength(text)));
  const send = (input: Writable, part: Buffer | string) =>
    new Promise<void>((resolve, reject) => input.write(part, (error) => error ? reject(error) : resolve()));

  await withPipe(async (input, next, atEnd) => {
    // All bytes before LF count: exact CRLF boundary has 4095 bytes plus CR.
    await send(input, padded(bootstrapFrame, cap - 1));
    await send(input, '\r');
    await send(input, '\n');
    const boot = await next() as { status: number; body: { case_id: string } };
    assert.equal(boot.status, 200);
    const casePath = `/api/v1/cases/${boot.body.case_id}`;
    await send(input, padded(bootstrapFrame, cap));
    await send(input, '\r\n');
    assert.deepEqual(await next(), invalid);

    // Overflow discards a short remainder without swallowing the next record.
    await send(input, padded(bootstrapFrame, cap));
    await send(input, ' ');
    await send(input, ' \n' + bootstrapFrame + '\n');
    assert.deepEqual(await next(), invalid);
    assert.deepEqual(await next(), boot);

    // Put a permitted multibyte reason at the exact LF boundary, split inside é.
    const note = 'Café billing dispute.';
    const decision = JSON.stringify({ method: 'POST', path: casePath + '/changes', body: {
      v: '1.0', request_id: 'p05b-pipe-utf8', expected_revision: 0, kind: 'resolve',
      disposition: 'routine_dispute', reason: note,
    } });
    const frame = padded(decision, cap);
    const cut = frame.indexOf(Buffer.from('é')) + 1;
    assert.ok(cut > 1);
    await send(input, frame.subarray(0, cut));
    await send(input, frame.subarray(cut));
    await send(input, '\n');
    const reply = await next() as { status: number; body: unknown };
    assert.equal(reply.status, 200);
    assert.ok(Value.Check(CaseSnapshot, reply.body));
    assert.equal(reply.body.revision, 1);
    await send(input, JSON.stringify({ method: 'GET', path: casePath }) + '\n');
    const readback = await next() as { status: number; body: unknown };
    assert.equal(readback.status, 200);
    assert.ok(Value.Check(CaseRead, readback.body));
    assert.equal(readback.body.changes.length, 2);
    const receipt = readback.body.changes[1].change;
    assert.ok('reason' in receipt.input);
    assert.equal(receipt.input.reason, note);

    // The data is valid JSON, but without LF it must never reach dispatch.
    input.end(bootstrapFrame);
    assert.deepEqual(await next(), invalid);
    assert.equal(await atEnd(), true);
  });
});
