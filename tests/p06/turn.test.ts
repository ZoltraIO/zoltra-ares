import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import { DefenderStatus, DefenderTurnView } from '../../packages/contracts/p06.js';
import {
  CaseRead, type CaseSnapshot, type Observation, type SourceRecord, type TurnDocument,
} from '../../packages/contracts/v1.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { DefenderTurns, type DefenderAdapter } from '../../packages/p06/turns.js';

type Client = ReturnType<typeof manualApi>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function record(id: string, org = 'org-a', amount = 18200): SourceRecord {
  return {
    ...invoice(org, amount),
    native_id: `ticket-${id}`,
    subject: { org_id: org, source: 'billing', native_invoice_id: id },
    facts: { invoice_number: id, amount_minor: amount, currency: 'USD' },
  };
}

function clock(start = '2026-12-22T05:00:00.000Z') {
  let next = Date.parse(start);
  return () => new Date(next++).toISOString();
}

async function waitForLockWait(pool: pg.Pool): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows: [row] } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname=current_database() AND wait_event_type='Lock' AND pid <> pg_backend_pid()`);
    if (row.n > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for cancellation to block on the turn row lock');
}

test('P06 local synthetic observation turn: persistence, retry, rejection, stale result and outage', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 },
        { version: 10 }, { version: 11 }, { version: 18 }, { version: 19 }, { version: 20 }, { version: 21 },
        { version: 22 }, { version: 23 }, { version: 24 }, { version: 25 }]);

    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1], turns?: DefenderTurns) => {
      const client = manualApi(store, actor, turns);
      clients.push(client);
      return client;
    };
    const fixture = new ExampleDefender('copperline');
    let persistedBeforeCall = false;
    let receiptBeforeCall = false;
    const probe: DefenderAdapter = {
      async handle(method, lab, turn, body) {
        if (method === 'PUT') {
          const seen = await pool.query(
            'SELECT 1 FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2', [lab, turn]);
          persistedBeforeCall = seen.rowCount === 1;
          const receipt = await pool.query(
            'SELECT 1 FROM p06_defender_turn_requests WHERE lab_id=$1 AND turn_id=$2', [lab, turn]);
          receiptBeforeCall = receipt.rowCount === 1;
        }
        return fixture.handle(method, lab, turn, body);
      },
    };
    const turns = new DefenderTurns({ pool, adapter: probe, now: clock() });
    const api = open(operator, turns);
    const reader = open(viewer, turns);
    const outsider = open({ labId: 'other-lab', principalId: 'outsider' }, turns);
    const noMembership = open({ labId: 'copperline', principalId: 'outsider' }, turns);
    const manual = open(operator);
    const manualNoMember = open({ labId: 'copperline', principalId: 'outsider' });

    try {
      await t.test('persists immutable identity and packet before adapter call; identical retry, changed body and wrong lab', async () => {
        const a = await store.ingest(connector, record('INV-0042'));
        const opened = await call<DefenderTurnView>(api, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-0042', evidence_ref: a.ref },
        }, 202);
        assert.ok(Value.Check(DefenderTurnView, opened));
        assert.equal(persistedBeforeCall, true);
        assert.equal(receiptBeforeCall, true);
        assert.equal(opened.lab_id, 'copperline');
        assert.match(opened.turn_id, /^turn-[0-9a-f-]{36}$/);
        assert.equal(opened.packet.turn_id, opened.turn_id);
        assert.equal(opened.packet.lab_id, 'copperline');
        assert.equal(opened.packet.created_at, opened.created_at);
        assert.deepEqual(opened.packet.observations, [a]);
        assert.equal(opened.live, false);
        assert.equal(opened.connection, 'connected');
        assert.equal(opened.document?.status, 'accepted');
        assert.equal(opened.document?.lab_id, 'copperline');
        assert.equal(opened.document?.turn_id, opened.turn_id);
        assert.equal(opened.result, null);

        const stored = await pool.query<{ packet: unknown }>(
          'SELECT packet FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', opened.turn_id]);
        assert.equal(stored.rowCount, 1);
        assert.deepEqual(stored.rows[0].packet, opened.packet);
        await assert.rejects(pool.query(
          'UPDATE p06_defender_turns SET packet=$1 WHERE lab_id=$2 AND turn_id=$3',
          [JSON.stringify({ ...opened.packet, context_id: 'tampered-context' }), 'copperline', opened.turn_id]),
        /immutable/);
        await assert.rejects(pool.query(
          'UPDATE p06_defender_turns SET turn_id=$1 WHERE lab_id=$2 AND turn_id=$3',
          ['turn-tampered', 'copperline', opened.turn_id]), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', opened.turn_id]), /immutable/);
        assert.deepEqual((await pool.query<{ packet: unknown }>(
          'SELECT packet FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', opened.turn_id])).rows[0].packet, opened.packet);

        const retry = fixture.handle('PUT', 'copperline', opened.turn_id, opened.packet);
        assert.equal(retry.status, 200);
        assert.deepEqual(retry.body, opened.document);
        const same = await call<DefenderTurnView>(reader, `/api/v1/defender/turns/${opened.turn_id}`, 200);
        assert.deepEqual(same.document, opened.document);
        assert.deepEqual(same.packet, opened.packet);
        assert.equal(same.turn_id, opened.turn_id);

        const changed = fixture.handle('PUT', 'copperline', opened.turn_id,
          { ...opened.packet, context_id: 'different-context' });
        assert.equal(changed.status, 409);
        assert.equal(fixture.handle('PUT', 'other-lab', opened.turn_id, opened.packet).status, 403);
        assert.equal(fixture.handle('GET', 'other-lab', opened.turn_id).status, 403);
        assert.equal((await api.inject(`/api/v1/defender/turns/${opened.turn_id}`)).statusCode, 200);
        assert.equal((await outsider.inject(`/api/v1/defender/turns/${opened.turn_id}`)).statusCode, 404);
        assert.equal((await noMembership.inject(`/api/v1/defender/turns/${opened.turn_id}`)).statusCode, 403);
        assert.equal((await noMembership.inject('/api/v1/defender/status')).statusCode, 403);
        assert.equal((await manualNoMember.inject('/api/v1/defender/status')).statusCode, 403);
        assert.equal((await reader.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-viewer', evidence_ref: a.ref },
        })).statusCode, 403);
        assert.equal((await api.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-extra', evidence_ref: a.ref, turn_id: 'client-chosen' },
        })).statusCode, 422);
        assert.equal((await api.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', evidence_ref: a.ref },
        })).statusCode, 422);
        assert.equal((await outsider.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-outsider', evidence_ref: a.ref },
        })).statusCode, 404);
        assert.equal((await api.inject('/api/v1/defender/turns/turn-unseen')).statusCode, 404);

        const status = await call<DefenderStatus>(api, '/api/v1/defender/status', 200);
        assert.ok(Value.Check(DefenderStatus, status));
        assert.equal(status.mode, 'fixture');
        assert.equal(status.live, false);
        assert.equal(status.connection, 'connected');
        assert.ok(status.checked_at !== null);
        const manualStatus = await call<DefenderStatus>(manual, '/api/v1/defender/status', 200);
        assert.deepEqual(manualStatus, {
          v: '1.0', lab_id: 'copperline', mode: 'manual', live: false,
          connection: 'disconnected', checked_at: null,
        });
        assert.equal((await manual.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-manual-off', evidence_ref: a.ref },
        })).statusCode, 503);
        assert.equal((await manual.inject(`/api/v1/defender/turns/${opened.turn_id}`)).statusCode, 503);
        assert.equal((await manual.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${opened.turn_id}`,
        })).statusCode, 503);
      });

      await t.test('completed finding is applied once as read-only attribution; stale result stays stale and changes no case', async () => {
        const eligibleObs = await store.ingest(connector, record('INV-0101'));
        const openedCase = await call<CaseSnapshot>(api, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-open-eligible', evidence_ref: eligibleObs.ref },
        }, 201);
        const turn = await call<DefenderTurnView>(api, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-0101', evidence_ref: eligibleObs.ref },
        }, 202);
        assert.deepEqual(turn.packet.cases, [openedCase]);
        fixture.complete(turn.turn_id);
        const completed = await call<DefenderTurnView>(api, `/api/v1/defender/turns/${turn.turn_id}`, 200);
        assert.ok(Value.Check(DefenderTurnView, completed));
        assert.equal(completed.document?.status, 'completed');
        assert.equal(completed.result?.state, 'applied');
        const completedOutput = completed.result?.outputs[0];
        assert.equal(completedOutput?.type, 'finding');
        if (!completedOutput || completedOutput.type !== 'finding') assert.fail();
        assert.deepEqual(completedOutput.evidence_refs, [eligibleObs.ref]);
        assert.deepEqual(completedOutput.subject, eligibleObs.subject);
        const eligibleChanges = await pool.query(
          'SELECT revision FROM case_changes WHERE case_id=$1 ORDER BY revision', [openedCase.case_id]);
        assert.deepEqual(eligibleChanges.rows, [{ revision: 0 }]);
        const eligibleRead = await call<CaseRead>(reader, `/api/v1/cases/${openedCase.case_id}`, 200);
        assert.deepEqual(eligibleRead.case, openedCase);
        assert.deepEqual(eligibleRead.changes.map((entry) => entry.revision), [0]);
        assert.equal(eligibleRead.case.outstanding_action_ids.length, 0);
        const repeated = await call<DefenderTurnView>(api, `/api/v1/defender/turns/${turn.turn_id}`, 200);
        assert.deepEqual(repeated.result, completed.result);
        assert.deepEqual(repeated.document, completed.document);
        assert.equal((await pool.query('SELECT revision FROM case_changes WHERE case_id=$1',
          [openedCase.case_id])).rowCount, 1);
        assert.deepEqual(await store.observation({ labId: 'copperline', principalId: 'viewer' }, eligibleObs.ref),
          eligibleObs);

        const staleObs = await store.ingest(connector, record('INV-0102'));
        const staleCase = await call<CaseSnapshot>(api, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-open-stale', evidence_ref: staleObs.ref },
        }, 201);
        const staleTurn = await call<DefenderTurnView>(api, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-0102', evidence_ref: staleObs.ref },
        }, 202);
        assert.deepEqual(staleTurn.packet.cases, [staleCase]);
        fixture.complete(staleTurn.turn_id);
        const resolved = await call<CaseSnapshot>(api, {
          method: 'POST', url: `/api/v1/cases/${staleCase.case_id}/changes`,
          payload: { v: '1.0', request_id: 'p06-resolve-stale', kind: 'resolve',
            expected_revision: 0, disposition: 'routine_dispute',
            reason: 'The billing desk recorded a routine dispute.' },
        }, 200);
        assert.equal(resolved.status, 'resolved');
        assert.equal(resolved.revision, 1);
        const stale = await call<DefenderTurnView>(api, `/api/v1/defender/turns/${staleTurn.turn_id}`, 200);
        assert.ok(Value.Check(DefenderTurnView, stale));
        assert.equal(stale.document?.status, 'completed');
        assert.equal(stale.result?.state, 'stale');
        assert.equal(stale.result?.outputs.length, 1);
        assert.equal(stale.result?.outputs[0].type, 'finding');
        const staleRead = await call<CaseRead>(reader, `/api/v1/cases/${staleCase.case_id}`, 200);
        assert.deepEqual(staleRead.case, resolved);
        assert.deepEqual(staleRead.changes.map((entry) => entry.revision), [0, 1]);
        assert.equal(staleRead.case.outstanding_action_ids.length, 0);
        assert.equal((await pool.query('SELECT revision FROM case_changes WHERE case_id=$1',
          [staleCase.case_id])).rowCount, 2);
        assert.deepEqual(await store.observation({ labId: 'copperline', principalId: 'viewer' }, staleObs.ref),
          staleObs);
        const repeatedStale = await call<DefenderTurnView>(api, `/api/v1/defender/turns/${staleTurn.turn_id}`, 200);
        assert.deepEqual(repeatedStale.result, stale.result);
        assert.equal((await pool.query('SELECT revision FROM case_changes WHERE case_id=$1',
          [staleCase.case_id])).rowCount, 2);
      });

      await t.test('malformed output with an executable field or out-of-scope reference is rejected', async () => {
        const tamperedDefender = new ExampleDefender('copperline');
        let mode: 'none' | 'extra' | 'ref' = 'none';
        const tamperedAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            const reply = tamperedDefender.handle(method, lab, turn, body);
            if (method === 'GET' && mode !== 'none' && reply.body && typeof reply.body === 'object') {
              const document = reply.body as { status?: string; outputs?: Record<string, unknown>[] };
              if (document.status === 'completed' && document.outputs) {
                const outputs = document.outputs.map((output) => mode === 'extra'
                  ? { ...output, action: 'bill.hold' }
                  : { ...output, evidence_refs: ['out-of-scope-ref'] });
                return { status: 200, body: { ...document, outputs } };
              }
            }
            return reply;
          },
        };
        const tamperedTurns = new DefenderTurns({ pool, adapter: tamperedAdapter, now: clock('2026-12-22T05:10:00.000Z') });
        const tamperedApi = open(operator, tamperedTurns);
        for (const [id, nextMode] of [['INV-0201', 'extra'], ['INV-0202', 'ref']] as const) {
          const obs = await store.ingest(connector, record(id));
          const openedCase = await call<CaseSnapshot>(tamperedApi, {
            method: 'POST', url: '/api/v1/cases',
            payload: { v: '1.0', request_id: `p06-${id}`, evidence_ref: obs.ref },
          }, 201);
          const turn = await call<DefenderTurnView>(tamperedApi, {
            method: 'POST', url: '/api/v1/defender/turns',
            payload: { v: '1.0', request_id: `p06-turn-${id}`, evidence_ref: obs.ref },
          }, 202);
          tamperedDefender.complete(turn.turn_id);
          mode = nextMode;
          const rejected = await call<DefenderTurnView>(tamperedApi,
            `/api/v1/defender/turns/${turn.turn_id}`, 200);
          assert.ok(Value.Check(DefenderTurnView, rejected));
          assert.equal(rejected.connection, 'unknown');
          assert.equal(rejected.document?.status, 'accepted');
          assert.equal(rejected.result, null);
          const status = await call<DefenderStatus>(tamperedApi, '/api/v1/defender/status', 200);
          assert.equal(status.connection, 'unknown');
          const read = await call<CaseRead>(reader, `/api/v1/cases/${openedCase.case_id}`, 200);
          assert.deepEqual(read.case, openedCase);
          assert.deepEqual(read.changes.map((entry) => entry.revision), [0]);
          mode = 'none';
        }
      });

      await t.test('lost first reply is retried with the same untouched identity after reading by ID', async () => {
        const lostDefender = new ExampleDefender('copperline');
        let puts = 0;
        const seen: unknown[] = [];
        const lostAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            if (method === 'PUT') {
              puts += 1;
              seen.push(body);
              if (puts === 1) throw new Error('reply lost before delivery');
            }
            return lostDefender.handle(method, lab, turn, body);
          },
        };
        const lostTurns = new DefenderTurns({ pool, adapter: lostAdapter, now: clock('2026-12-22T05:20:00.000Z') });
        const lostApi = open(operator, lostTurns);
        const obs = await store.ingest(connector, record('INV-0301'));
        const opened = await call<DefenderTurnView>(lostApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-0301', evidence_ref: obs.ref },
        }, 202);
        assert.equal(opened.connection, 'disconnected');
        assert.equal(opened.document, null);
        assert.equal(opened.result, null);
        const recovered = await call<DefenderTurnView>(lostApi,
          `/api/v1/defender/turns/${opened.turn_id}`, 200);
        assert.equal(recovered.turn_id, opened.turn_id);
        assert.deepEqual(recovered.packet, opened.packet);
        assert.equal(recovered.connection, 'connected');
        assert.equal(recovered.document?.status, 'accepted');
        assert.equal(puts, 2);
        assert.deepEqual(seen[0], opened.packet);
        assert.deepEqual(seen[1], opened.packet);
        const settled = await call<DefenderTurnView>(lostApi,
          `/api/v1/defender/turns/${opened.turn_id}`, 200);
        assert.deepEqual(settled.document, recovered.document);
      });

      await t.test('accepted turn whose first reply is lost is read back by ID without a second PUT', async () => {
        const acceptedDefender = new ExampleDefender('copperline');
        let puts = 0;
        const acceptedAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            const reply = acceptedDefender.handle(method, lab, turn, body);
            if (method === 'PUT') {
              puts += 1;
              if (puts === 1) throw new Error('reply lost after acceptance');
            }
            return reply;
          },
        };
        const acceptedTurns = new DefenderTurns({ pool, adapter: acceptedAdapter, now: clock('2026-12-22T05:30:00.000Z') });
        const acceptedApi = open(operator, acceptedTurns);
        const obs = await store.ingest(connector, record('INV-0302'));
        const opened = await call<DefenderTurnView>(acceptedApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-0302', evidence_ref: obs.ref },
        }, 202);
        assert.equal(opened.connection, 'disconnected');
        assert.equal(opened.document, null);
        assert.equal(puts, 1);
        const recovered = await call<DefenderTurnView>(acceptedApi,
          `/api/v1/defender/turns/${opened.turn_id}`, 200);
        assert.equal(recovered.turn_id, opened.turn_id);
        assert.deepEqual(recovered.packet, opened.packet);
        assert.equal(recovered.connection, 'connected');
        assert.equal(recovered.document?.status, 'accepted');
        assert.equal(recovered.document?.lab_id, 'copperline');
        assert.equal(recovered.document?.turn_id, opened.turn_id);
        assert.equal(puts, 1);
      });

      await t.test('unavailable defender reports disconnected/unknown and manual case work stays usable', async () => {
        const offline: DefenderAdapter = {
          handle() { throw new Error('defender offline'); },
        };
        const downTurns = new DefenderTurns({ pool, adapter: offline, now: clock('2026-12-22T06:00:00.000Z') });
        const downApi = open(operator, downTurns);
        const obs = await store.ingest(connector, record('INV-0401'));
        const openedCase = await call<CaseSnapshot>(downApi, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-down-open', evidence_ref: obs.ref },
        }, 201);
        const turn = await call<DefenderTurnView>(downApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-0401', evidence_ref: obs.ref },
        }, 202);
        assert.equal(turn.connection, 'disconnected');
        assert.equal(turn.document, null);
        assert.equal(turn.result, null);
        assert.ok(Value.Check(DefenderTurnView, turn));
        const polled = await call<DefenderTurnView>(downApi, `/api/v1/defender/turns/${turn.turn_id}`, 200);
        assert.equal(polled.connection, 'disconnected');
        assert.equal(polled.document, null);
        assert.deepEqual(polled.packet, turn.packet);
        const status = await call<DefenderStatus>(downApi, '/api/v1/defender/status', 200);
        assert.ok(Value.Check(DefenderStatus, status));
        assert.equal(status.mode, 'fixture');
        assert.equal(status.live, false);
        assert.equal(status.connection, 'disconnected');
        assert.ok(status.checked_at !== null);

        const readOpen = await call<CaseRead>(reader, `/api/v1/cases/${openedCase.case_id}`, 200);
        assert.deepEqual(readOpen.case, openedCase);
        const resolved = await call<CaseSnapshot>(downApi, {
          method: 'POST', url: `/api/v1/cases/${openedCase.case_id}/changes`,
          payload: { v: '1.0', request_id: 'p06-down-resolve', kind: 'resolve',
            expected_revision: 0, disposition: 'routine_dispute',
            reason: 'The analyst can still record a disposition without the defender.' },
        }, 200);
        assert.equal(resolved.status, 'resolved');
        assert.equal(resolved.revision, 1);
        const evidence = await call<Observation>(downApi, `/api/v1/observations/${obs.ref}`, 200);
        assert.deepEqual(evidence, obs);
        const downCase = await call<CaseRead>(reader, `/api/v1/cases/${openedCase.case_id}`, 200);
        assert.deepEqual(downCase.case, resolved);
        assert.deepEqual(downCase.changes.map((entry) => entry.revision), [0, 1]);

        const manualTurns = new DefenderTurns({ pool, now: clock('2026-12-22T06:10:00.000Z') });
        const manualApiWithTurns = open(operator, manualTurns);
        const manualStatus = await call<DefenderStatus>(manualApiWithTurns, '/api/v1/defender/status', 200);
        assert.deepEqual(manualStatus, {
          v: '1.0', lab_id: 'copperline', mode: 'manual', live: false,
          connection: 'disconnected', checked_at: null,
        });
        const manualTurn = await call<DefenderTurnView>(manualApiWithTurns, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-turn-manual', evidence_ref: obs.ref },
        }, 202);
        assert.equal(manualTurn.connection, 'disconnected');
        assert.equal(manualTurn.document, null);
        assert.deepEqual(manualTurn.packet.observations, [obs]);
        const persisted = await call<DefenderTurnView>(manualApiWithTurns,
          `/api/v1/defender/turns/${manualTurn.turn_id}`, 200);
        assert.deepEqual(persisted.packet, manualTurn.packet);
        assert.equal(persisted.document, null);
      });

      await t.test('stable request ID returns the same turn across lost caller reply and reopen; changed input is rejected', async () => {
        const idDefender = new ExampleDefender('copperline');
        let puts = 0;
        const idAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            if (method === 'PUT') puts += 1;
            return idDefender.handle(method, lab, turn, body);
          },
        };
        const idTurns = new DefenderTurns({ pool, adapter: idAdapter, now: clock('2026-12-22T07:00:00.000Z') });
        const idApi = open(operator, idTurns);
        const obsA = await store.ingest(connector, record('INV-0501'));
        const obsB = await store.ingest(connector, record('INV-0502'));
        const payload = { v: '1.0', request_id: 'p06-turn-req-stable', evidence_ref: obsA.ref };
        const first = await call<DefenderTurnView>(idApi, {
          method: 'POST', url: '/api/v1/defender/turns', payload,
        }, 202);
        assert.equal(first.connection, 'connected');
        assert.equal(first.document?.status, 'accepted');
        assert.equal(puts, 1);

        // Caller loses the first response and retries the same request.
        const retried = await call<DefenderTurnView>(idApi, {
          method: 'POST', url: '/api/v1/defender/turns', payload,
        }, 202);
        assert.equal(retried.turn_id, first.turn_id);
        assert.deepEqual(retried.packet, first.packet);
        assert.deepEqual(retried.document, first.document);
        assert.equal(puts, 1);
        assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', first.turn_id])).rowCount, 1);

        // A reopened service on a fresh database connection still returns the original turn.
        const reopenedPool = new pg.Pool({ ...pool.options });
        try {
          const reopenedTurns = new DefenderTurns({
            pool: reopenedPool, adapter: idAdapter, now: clock('2026-12-22T07:05:00.000Z'),
          });
          const reopenedApi = open(operator, reopenedTurns);
          const reopened = await call<DefenderTurnView>(reopenedApi, {
            method: 'POST', url: '/api/v1/defender/turns', payload,
          }, 202);
          assert.equal(reopened.turn_id, first.turn_id);
          assert.deepEqual(reopened.packet, first.packet);
          assert.deepEqual(reopened.document, first.document);
          assert.equal(puts, 1);
        } finally {
          await reopenedPool.end();
        }

        // Changed input under the same request ID is rejected without another adapter call.
        const changed = await idApi.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { ...payload, evidence_ref: obsB.ref },
        });
        assert.equal(changed.statusCode, 409, changed.body);
        assert.deepEqual(changed.json(), { error: 'request_conflict' });
        assert.equal(puts, 1);
        assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', first.turn_id])).rowCount, 1);

        // Request IDs are scoped to the actor.
        const owner = open({ labId: 'copperline', principalId: 'admin' }, idTurns);
        const otherActor = await call<DefenderTurnView>(owner, {
          method: 'POST', url: '/api/v1/defender/turns', payload,
        }, 202);
        assert.notEqual(otherActor.turn_id, first.turn_id);
        assert.equal(puts, 2);

        // Receipt rows are immutable.
        await assert.rejects(pool.query(
          `UPDATE p06_defender_turn_requests SET request='{}'::jsonb
           WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`,
          ['copperline', 'analyst', 'p06-turn-req-stable']), /immutable/);
        await assert.rejects(pool.query(
          `DELETE FROM p06_defender_turn_requests
           WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3`,
          ['copperline', 'analyst', 'p06-turn-req-stable']), /immutable/);
      });

      await t.test('viewer reads stored turn without adapter calls; operator recovery resubmits the same persisted turn', async () => {
        const recoveryDefender = new ExampleDefender('copperline');
        let gets = 0;
        let puts = 0;
        const seenPutBodies: unknown[] = [];
        const recoveryAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            if (method === 'GET') gets += 1;
            if (method === 'PUT') {
              puts += 1;
              seenPutBodies.push(body);
              if (puts === 1) throw new Error('reply lost before acceptance');
            }
            return recoveryDefender.handle(method, lab, turn, body);
          },
        };
        const recoveryTurns = new DefenderTurns({
          pool, adapter: recoveryAdapter, now: clock('2026-12-22T07:20:00.000Z'),
        });
        const recoveryApi = open(operator, recoveryTurns);
        const recoveryReader = open(viewer, recoveryTurns);
        const obs = await store.ingest(connector, record('INV-0601'));
        const payload = { v: '1.0', request_id: 'p06-turn-recovery', evidence_ref: obs.ref };
        const opened = await call<DefenderTurnView>(recoveryApi, {
          method: 'POST', url: '/api/v1/defender/turns', payload,
        }, 202);
        assert.equal(opened.connection, 'disconnected');
        assert.equal(opened.document, null);
        assert.equal(puts, 1);

        const snapshot = async () => (await pool.query(
          `SELECT connection,checked_at,document,result FROM p06_defender_turns
           WHERE lab_id=$1 AND turn_id=$2`, ['copperline', opened.turn_id])).rows[0];
        const beforeViewer = await snapshot();

        // Viewer inspection is read-only: no adapter GET, no recovery PUT, no stored-state change.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const viewed = await call<DefenderTurnView>(recoveryReader,
            `/api/v1/defender/turns/${opened.turn_id}`, 200);
          assert.equal(viewed.turn_id, opened.turn_id);
          assert.deepEqual(viewed.packet, opened.packet);
          assert.equal(viewed.connection, 'disconnected');
          assert.equal(viewed.document, null);
          assert.equal(viewed.result, null);
          assert.equal(gets, 0);
          assert.equal(puts, 1);
          assert.deepEqual(await snapshot(), beforeViewer);
        }

        // Retrying create returns the same stored turn without a second adapter create.
        const retriedCreate = await call<DefenderTurnView>(recoveryApi, {
          method: 'POST', url: '/api/v1/defender/turns', payload,
        }, 202);
        assert.equal(retriedCreate.turn_id, opened.turn_id);
        assert.deepEqual(retriedCreate.packet, opened.packet);
        assert.equal(retriedCreate.connection, 'disconnected');
        assert.equal(puts, 1);

        // Operator poll reads by ID, gets 404, then resubmits the same persisted packet.
        const recovered = await call<DefenderTurnView>(recoveryApi,
          `/api/v1/defender/turns/${opened.turn_id}`, 200);
        assert.equal(recovered.turn_id, opened.turn_id);
        assert.deepEqual(recovered.packet, opened.packet);
        assert.equal(recovered.connection, 'connected');
        assert.equal(recovered.document?.status, 'accepted');
        assert.equal(recovered.document?.turn_id, opened.turn_id);
        assert.equal(gets, 1);
        assert.equal(puts, 2);
        assert.deepEqual(seenPutBodies, [opened.packet, opened.packet]);

        // Viewer read after recovery stays read-only and returns the stored accepted turn.
        const viewedAfter = await call<DefenderTurnView>(recoveryReader,
          `/api/v1/defender/turns/${opened.turn_id}`, 200);
        assert.deepEqual(viewedAfter.document, recovered.document);
        assert.equal(gets, 1);
        assert.equal(puts, 2);
      });

      await t.test('pending cancellation returns cancelling then terminal status on the same turn; viewer and wrong lab cannot cancel', async () => {
        const pendingDefender = new ExampleDefender('copperline');
        let pending = true;
        let deleteCalls = 0;
        let getCalls = 0;
        let cancelling: TurnDocument | null = null;
        let intentVisibleAtDelete = true;
        const pendingClock = clock('2026-12-22T08:00:00.000Z');
        const pendingAdapter: DefenderAdapter = {
          async handle(method, lab, turn, body) {
            if (method === 'DELETE') {
              deleteCalls += 1;
              // At adapter entry a second PostgreSQL connection must see committed cancellation intent.
              const second = await pool.connect();
              try {
                const seen = await second.query<{ cancel_requested: boolean }>(
                  'SELECT cancel_requested FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
                  [lab, turn]);
                if (seen.rows[0]?.cancel_requested !== true) intentVisibleAtDelete = false;
              } finally {
                second.release();
              }
              const current = pendingDefender.handle('GET', lab, turn);
              if (current.status !== 200) return current;
              const document = current.body as TurnDocument;
              if (document.status === 'accepted') {
                if (pending) {
                  cancelling = { ...document, status: 'cancelling', updated_at: pendingClock() };
                  return { status: 202, body: cancelling };
                }
                return pendingDefender.handle('DELETE', lab, turn);
              }
              return current;
            }
            if (method === 'GET') {
              getCalls += 1;
              if (cancelling) {
                if (pending) return { status: 200, body: cancelling };
                pendingDefender.handle('DELETE', lab, turn);
                cancelling = null;
                return pendingDefender.handle('GET', lab, turn);
              }
            }
            return pendingDefender.handle(method, lab, turn, body);
          },
        };
        const pendingTurns = new DefenderTurns({
          pool, adapter: pendingAdapter, now: clock('2026-12-22T08:10:00.000Z'),
        });
        const pendingApi = open(operator, pendingTurns);
        const pendingOwner = open({ labId: 'copperline', principalId: 'admin' }, pendingTurns);
        const pendingReader = open(viewer, pendingTurns);
        const pendingOutsider = open({ labId: 'other-lab', principalId: 'outsider' }, pendingTurns);
        const pendingNoMember = open({ labId: 'copperline', principalId: 'outsider' }, pendingTurns);
        const obs = await store.ingest(connector, record('INV-0701'));
        const openedCase = await call<CaseSnapshot>(pendingApi, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-cancel-open', evidence_ref: obs.ref },
        }, 201);
        const turn = await call<DefenderTurnView>(pendingApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-cancel-pending', evidence_ref: obs.ref },
        }, 202);
        assert.equal(turn.document?.status, 'accepted');
        assert.deepEqual(turn.packet.cases, [openedCase]);
        const snapshot = async () => (await pool.query(
          `SELECT document,result,connection,cancel_requested FROM p06_defender_turns
           WHERE lab_id=$1 AND turn_id=$2`, ['copperline', turn.turn_id])).rows[0];
        const before = await snapshot();
        assert.equal(before.cancel_requested, false);
        const turnCount = async () => (await pool.query(
          'SELECT count(*)::int AS n FROM p06_defender_turns WHERE lab_id=$1', ['copperline'])).rows[0].n;
        const countBefore = await turnCount();

        for (const client of [pendingReader, pendingNoMember]) {
          const denied = await client.inject({
            method: 'DELETE', url: `/api/v1/defender/turns/${turn.turn_id}`,
          });
          assert.equal(denied.statusCode, 403, denied.body);
        }
        const wrongLab = await pendingOutsider.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${turn.turn_id}`,
        });
        assert.equal(wrongLab.statusCode, 404, wrongLab.body);
        const unseen = await pendingApi.inject({
          method: 'DELETE', url: '/api/v1/defender/turns/turn-unseen',
        });
        assert.equal(unseen.statusCode, 404, unseen.body);
        assert.equal(deleteCalls, 0);
        assert.deepEqual(await snapshot(), before);

        const pendingCancel = await call<DefenderTurnView>(pendingApi, {
          method: 'DELETE', url: `/api/v1/defender/turns/${turn.turn_id}`,
        }, 202);
        assert.ok(Value.Check(DefenderTurnView, pendingCancel));
        assert.equal(pendingCancel.turn_id, turn.turn_id);
        assert.deepEqual(pendingCancel.packet, turn.packet);
        assert.equal(pendingCancel.document?.status, 'cancelling');
        assert.equal(pendingCancel.result, null);
        assert.equal(pendingCancel.connection, 'connected');
        assert.equal(deleteCalls, 1);
        assert.equal(intentVisibleAtDelete, true);
        assert.equal((await snapshot()).cancel_requested, true);

        const repeatedPending = await call<DefenderTurnView>(pendingOwner, {
          method: 'DELETE', url: `/api/v1/defender/turns/${turn.turn_id}`,
        }, 202);
        assert.equal(repeatedPending.turn_id, turn.turn_id);
        assert.equal(repeatedPending.document?.status, 'cancelling');
        assert.equal(deleteCalls, 2);

        const viewed = await call<DefenderTurnView>(pendingReader,
          `/api/v1/defender/turns/${turn.turn_id}`, 200);
        assert.equal(viewed.document?.status, 'cancelling');
        assert.equal(getCalls, 0);
        assert.equal(deleteCalls, 2);

        pending = false;
        const finished = await call<DefenderTurnView>(pendingApi,
          `/api/v1/defender/turns/${turn.turn_id}`, 200);
        assert.ok(Value.Check(DefenderTurnView, finished));
        assert.equal(finished.turn_id, turn.turn_id);
        assert.equal(finished.document?.status, 'cancelled');
        assert.equal(finished.result, null);
        assert.equal(getCalls, 1);

        const repeatedTerminal = await call<DefenderTurnView>(pendingOwner, {
          method: 'DELETE', url: `/api/v1/defender/turns/${turn.turn_id}`,
        }, 200);
        assert.equal(repeatedTerminal.turn_id, turn.turn_id);
        assert.equal(repeatedTerminal.document?.status, 'cancelled');
        assert.equal(deleteCalls, 2);
        assert.equal(await turnCount(), countBefore);
        const unchangedCase = await call<CaseRead>(pendingReader,
          `/api/v1/cases/${openedCase.case_id}`, 200);
        assert.deepEqual(unchangedCase.case, openedCase);
        assert.deepEqual(unchangedCase.changes.map((entry) => entry.revision), [0]);
        assert.deepEqual(await store.observation({ labId: 'copperline', principalId: 'viewer' }, obs.ref), obs);
        const resolved = await call<CaseSnapshot>(pendingApi, {
          method: 'POST', url: `/api/v1/cases/${openedCase.case_id}/changes`,
          payload: { v: '1.0', request_id: 'p06-cancel-resolve', kind: 'resolve',
            expected_revision: 0, disposition: 'routine_dispute',
            reason: 'The analyst can still resolve the case after cancelling the read-only turn.' },
        }, 200);
        assert.equal(resolved.status, 'resolved');
        assert.equal(resolved.revision, 1);
        const resolvedRead = await call<CaseRead>(pendingReader, `/api/v1/cases/${openedCase.case_id}`, 200);
        assert.deepEqual(resolvedRead.case, resolved);
        assert.deepEqual(resolvedRead.changes.map((entry) => entry.revision), [0, 1]);
      });

      await t.test('cancellation preserves completed turns and history; lost reply reuses the turn and cancelled recovery is not resubmitted', async () => {
        const cancelDefender = new ExampleDefender('copperline');
        let puts = 0;
        let deletes = 0;
        let gets = 0;
        let loseDeleteReply = false;
        let loseCreateReply = false;
        const cancelAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            if (method === 'PUT') {
              puts += 1;
              if (loseCreateReply) throw new Error('create reply lost before delivery');
              return cancelDefender.handle(method, lab, turn, body);
            }
            if (method === 'DELETE') {
              deletes += 1;
              const reply = cancelDefender.handle(method, lab, turn, body);
              if (loseDeleteReply) throw new Error('cancel reply lost after delivery');
              return reply;
            }
            if (method === 'GET') gets += 1;
            return cancelDefender.handle(method, lab, turn, body);
          },
        };
        const cancelTurns = new DefenderTurns({
          pool, adapter: cancelAdapter, now: clock('2026-12-22T09:00:00.000Z'),
        });
        const cancelApi = open(operator, cancelTurns);
        const cancelOwner = open({ labId: 'copperline', principalId: 'admin' }, cancelTurns);
        const cancelReader = open(viewer, cancelTurns);

        const doneObs = await store.ingest(connector, record('INV-0801'));
        const doneCase = await call<CaseSnapshot>(cancelApi, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-cancel-done-open', evidence_ref: doneObs.ref },
        }, 201);
        const doneTurn = await call<DefenderTurnView>(cancelApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-cancel-done-turn', evidence_ref: doneObs.ref },
        }, 202);
        assert.equal(puts, 1);
        cancelDefender.complete(doneTurn.turn_id);
        const completed = await call<DefenderTurnView>(cancelApi,
          `/api/v1/defender/turns/${doneTurn.turn_id}`, 200);
        assert.equal(completed.document?.status, 'completed');
        assert.equal(completed.result?.state, 'applied');
        const caseAfterCompletion = await call<CaseRead>(cancelReader,
          `/api/v1/cases/${doneCase.case_id}`, 200);
        assert.deepEqual(caseAfterCompletion.case, doneCase);
        assert.deepEqual(caseAfterCompletion.changes.map((entry) => entry.revision), [0]);

        const completedDelete = await call<DefenderTurnView>(cancelOwner, {
          method: 'DELETE', url: `/api/v1/defender/turns/${doneTurn.turn_id}`,
        }, 200);
        assert.equal(completedDelete.turn_id, doneTurn.turn_id);
        assert.deepEqual(completedDelete.document, completed.document);
        assert.deepEqual(completedDelete.result, completed.result);
        assert.equal(deletes, 0);
        const repeatedCompleted = await call<DefenderTurnView>(cancelOwner, {
          method: 'DELETE', url: `/api/v1/defender/turns/${doneTurn.turn_id}`,
        }, 200);
        assert.deepEqual(repeatedCompleted.document, completed.document);
        assert.equal(deletes, 0);
        const completedCaseRead = await call<CaseRead>(cancelReader,
          `/api/v1/cases/${doneCase.case_id}`, 200);
        assert.deepEqual(completedCaseRead.case, doneCase);
        assert.deepEqual(completedCaseRead.changes.map((entry) => entry.revision), [0]);
        assert.deepEqual(await store.observation({ labId: 'copperline', principalId: 'viewer' }, doneObs.ref),
          doneObs);

        const lostObs = await store.ingest(connector, record('INV-0802'));
        const lostCase = await call<CaseSnapshot>(cancelApi, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-cancel-lost-open', evidence_ref: lostObs.ref },
        }, 201);
        const lostTurn = await call<DefenderTurnView>(cancelApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-cancel-lost-turn', evidence_ref: lostObs.ref },
        }, 202);
        assert.equal(lostTurn.document?.status, 'accepted');
        assert.equal(puts, 2);
        loseDeleteReply = true;
        const lostCancel = await cancelApi.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${lostTurn.turn_id}`,
        });
        assert.equal(lostCancel.statusCode, 503, lostCancel.body);
        assert.deepEqual(lostCancel.json(), { error: 'cancellation_unconfirmed' });
        assert.equal(deletes, 1);
        const lostRow = await pool.query<{
          cancel_requested: boolean; document: TurnDocument | null; connection: string;
        }>(
          'SELECT cancel_requested,document,connection FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', lostTurn.turn_id]);
        assert.equal(lostRow.rows[0].cancel_requested, true);
        assert.equal(lostRow.rows[0].document?.status, 'accepted');
        assert.equal(lostRow.rows[0].connection, 'disconnected');
        loseDeleteReply = false;
        const retriedCancel = await call<DefenderTurnView>(cancelApi, {
          method: 'DELETE', url: `/api/v1/defender/turns/${lostTurn.turn_id}`,
        }, 200);
        assert.equal(retriedCancel.turn_id, lostTurn.turn_id);
        assert.equal(retriedCancel.document?.status, 'cancelled');
        assert.equal(retriedCancel.connection, 'connected');
        assert.equal(deletes, 2);
        assert.equal(puts, 2);
        assert.equal((await pool.query(
          'SELECT count(*)::int AS n FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', lostTurn.turn_id])).rows[0].n, 1);
        const lostCaseRead = await call<CaseRead>(cancelReader,
          `/api/v1/cases/${lostCase.case_id}`, 200);
        assert.deepEqual(lostCaseRead.case, lostCase);
        assert.deepEqual(lostCaseRead.changes.map((entry) => entry.revision), [0]);
        assert.deepEqual(await store.observation({ labId: 'copperline', principalId: 'viewer' }, lostObs.ref),
          lostObs);

        const deadObs = await store.ingest(connector, record('INV-0803'));
        loseCreateReply = true;
        const deadTurn = await call<DefenderTurnView>(cancelApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-cancel-dead-turn', evidence_ref: deadObs.ref },
        }, 202);
        assert.equal(deadTurn.connection, 'disconnected');
        assert.equal(deadTurn.document, null);
        loseCreateReply = false;
        assert.equal(puts, 3);
        const getsBeforeDead = gets;
        const deadCancel = await cancelOwner.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${deadTurn.turn_id}`,
        });
        assert.equal(deadCancel.statusCode, 503, deadCancel.body);
        assert.deepEqual(deadCancel.json(), { error: 'cancellation_unconfirmed' });
        assert.equal(deletes, 3);
        const deadRow = await pool.query<{ cancel_requested: boolean; document: unknown }>(
          'SELECT cancel_requested,document FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', deadTurn.turn_id]);
        assert.equal(deadRow.rows[0].cancel_requested, true);
        assert.equal(deadRow.rows[0].document, null);
        const deadPoll = await call<DefenderTurnView>(cancelApi,
          `/api/v1/defender/turns/${deadTurn.turn_id}`, 200);
        assert.equal(deadPoll.turn_id, deadTurn.turn_id);
        assert.equal(deadPoll.document, null);
        assert.equal(gets, getsBeforeDead + 1);
        assert.equal(puts, 3);
        const deadPollAgain = await call<DefenderTurnView>(cancelApi,
          `/api/v1/defender/turns/${deadTurn.turn_id}`, 200);
        assert.equal(deadPollAgain.document, null);
        assert.equal(gets, getsBeforeDead + 2);
        assert.equal(puts, 3);
        const deadReplay = await call<DefenderTurnView>(cancelApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-cancel-dead-turn', evidence_ref: deadObs.ref },
        }, 202);
        assert.equal(deadReplay.turn_id, deadTurn.turn_id);
        assert.equal(deadReplay.document, null);
        assert.equal(puts, 3);
        const deadCancelAgain = await cancelOwner.inject({
          method: 'DELETE', url: `/api/v1/defender/turns/${deadTurn.turn_id}`,
        });
        assert.equal(deadCancelAgain.statusCode, 503, deadCancelAgain.body);
        assert.deepEqual(deadCancelAgain.json(), { error: 'cancellation_unconfirmed' });
        assert.equal(deletes, 4);
        assert.equal(puts, 3);
        const deadAfterRetry = await call<DefenderTurnView>(cancelApi,
          `/api/v1/defender/turns/${deadTurn.turn_id}`, 200);
        assert.equal(deadAfterRetry.turn_id, deadTurn.turn_id);
        assert.equal(deadAfterRetry.document, null);
        assert.equal(gets, getsBeforeDead + 3);
        assert.equal(puts, 3);

        const resolvedDone = await call<CaseSnapshot>(cancelApi, {
          method: 'POST', url: `/api/v1/cases/${doneCase.case_id}/changes`,
          payload: { v: '1.0', request_id: 'p06-cancel-done-resolve', kind: 'resolve',
            expected_revision: 0, disposition: 'routine_dispute',
            reason: 'Manual case work stays available after cancellation and outage.' },
        }, 200);
        assert.equal(resolvedDone.status, 'resolved');
        assert.equal(resolvedDone.revision, 1);
        const resolvedDoneRead = await call<CaseRead>(cancelReader,
          `/api/v1/cases/${doneCase.case_id}`, 200);
        assert.deepEqual(resolvedDoneRead.case, resolvedDone);
        assert.deepEqual(resolvedDoneRead.changes.map((entry) => entry.revision), [0, 1]);
      });

      await t.test('cancellation is ordered against pending initial/recovery dispatch and addresses a dispatch it loses to', async () => {
        // Cancellation wins the row lock before an initial dispatch can acquire it.
        const initialDefender = new ExampleDefender('copperline');
        let initialPuts = 0;
        let initialDeletes = 0;
        let initialGets = 0;
        const initialAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            if (method === 'PUT') initialPuts += 1;
            if (method === 'DELETE') initialDeletes += 1;
            if (method === 'GET') initialGets += 1;
            return initialDefender.handle(method, lab, turn, body);
          },
        };
        let connects = 0;
        let dispatchRequestedResolve!: () => void;
        const dispatchRequested = new Promise<void>((resolve) => { dispatchRequestedResolve = resolve; });
        let releaseDispatchResolve!: () => void;
        const releaseDispatch = new Promise<void>((resolve) => { releaseDispatchResolve = resolve; });
        const gatedPool = new Proxy(pool, {
          get(target, prop) {
            if (prop === 'connect') {
              return async () => {
                connects += 1;
                if (connects === 2) {
                  dispatchRequestedResolve();
                  await releaseDispatch;
                }
                return target.connect();
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) as pg.Pool;
        const initialTurns = new DefenderTurns({
          pool: gatedPool, adapter: initialAdapter, now: clock('2026-12-22T10:00:00.000Z'),
        });
        const initialApi = open(operator, initialTurns);
        const initialObs = await store.ingest(connector, record('INV-0901'));
        const creating = initialApi.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-order-initial', evidence_ref: initialObs.ref },
        });
        try {
          await dispatchRequested;
          const row = await pool.query<{ turn_id: string }>(
            `SELECT turn_id FROM p06_defender_turns
             WHERE lab_id=$1 AND packet->'observations'->0->>'ref'=$2`,
            ['copperline', initialObs.ref]);
          assert.equal(row.rowCount, 1);
          const initialTurnId = row.rows[0].turn_id;
          const won = await initialApi.inject({
            method: 'DELETE', url: `/api/v1/defender/turns/${initialTurnId}`,
          });
          assert.equal(won.statusCode, 503, won.body);
          assert.deepEqual(won.json(), { error: 'cancellation_unconfirmed' });
          assert.equal(initialDeletes, 1);
          assert.equal(initialPuts, 0);
          releaseDispatchResolve();
          const created = await creating;
          assert.equal(created.statusCode, 202, created.body);
          const createdView = created.json<DefenderTurnView>();
          assert.ok(Value.Check(DefenderTurnView, createdView));
          assert.equal(createdView.turn_id, initialTurnId);
          assert.equal(createdView.document, null);
          assert.equal(initialPuts, 0);
          const stored = await pool.query<{ cancel_requested: boolean; document: unknown }>(
            'SELECT cancel_requested,document FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
            ['copperline', initialTurnId]);
          assert.equal(stored.rows[0].cancel_requested, true);
          assert.equal(stored.rows[0].document, null);
          const blocked = await call<DefenderTurnView>(initialApi,
            `/api/v1/defender/turns/${initialTurnId}`, 200);
          assert.equal(blocked.turn_id, initialTurnId);
          assert.equal(blocked.document, null);
          assert.equal(initialGets, 1);
          assert.equal(initialPuts, 0);
        } finally {
          releaseDispatchResolve();
          await creating.catch(() => undefined);
        }

        // Cancellation wins while a recovery GET is in flight and its 404 PUT is still pending.
        const recoveryDefender = new ExampleDefender('copperline');
        let recoveryPuts = 0;
        let recoveryDeletes = 0;
        let recoveryGets = 0;
        let loseFirstPut = true;
        let getStartedResolve!: () => void;
        const getStarted = new Promise<void>((resolve) => { getStartedResolve = resolve; });
        let releaseGetResolve!: () => void;
        const releaseGet = new Promise<void>((resolve) => { releaseGetResolve = resolve; });
        const recoveryAdapter: DefenderAdapter = {
          async handle(method, lab, turn, body) {
            if (method === 'PUT') {
              recoveryPuts += 1;
              if (loseFirstPut) {
                loseFirstPut = false;
                throw new Error('initial create reply lost before acceptance');
              }
            }
            if (method === 'DELETE') recoveryDeletes += 1;
            if (method === 'GET') {
              recoveryGets += 1;
              if (recoveryGets === 1) {
                getStartedResolve();
                await releaseGet;
              }
            }
            return recoveryDefender.handle(method, lab, turn, body);
          },
        };
        const recoveryTurns = new DefenderTurns({
          pool, adapter: recoveryAdapter, now: clock('2026-12-22T10:10:00.000Z'),
        });
        const recoveryApi = open(operator, recoveryTurns);
        const recoveryObs = await store.ingest(connector, record('INV-0902'));
        const recoveryTurn = await call<DefenderTurnView>(recoveryApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-order-recovery', evidence_ref: recoveryObs.ref },
        }, 202);
        assert.equal(recoveryTurn.document, null);
        assert.equal(recoveryPuts, 1);
        const polling = recoveryApi.inject(`/api/v1/defender/turns/${recoveryTurn.turn_id}`);
        try {
          await getStarted;
          const cancel = await recoveryApi.inject({
            method: 'DELETE', url: `/api/v1/defender/turns/${recoveryTurn.turn_id}`,
          });
          assert.equal(cancel.statusCode, 503, cancel.body);
          assert.deepEqual(cancel.json(), { error: 'cancellation_unconfirmed' });
          assert.equal(recoveryDeletes, 1);
          releaseGetResolve();
          const polled = await polling;
          assert.equal(polled.statusCode, 200, polled.body);
          const polledView = polled.json<DefenderTurnView>();
          assert.equal(polledView.turn_id, recoveryTurn.turn_id);
          assert.equal(polledView.document, null);
          assert.equal(recoveryPuts, 1);
          assert.equal(recoveryGets, 1);
          const stored = await pool.query<{ cancel_requested: boolean; document: unknown }>(
            'SELECT cancel_requested,document FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
            ['copperline', recoveryTurn.turn_id]);
          assert.equal(stored.rows[0].cancel_requested, true);
          assert.equal(stored.rows[0].document, null);
        } finally {
          releaseGetResolve();
          await polling.catch(() => undefined);
        }

        // Dispatch wins the row lock: cancellation waits and deletes the created turn, not an absent one.
        const winnerDefender = new ExampleDefender('copperline');
        const order: string[] = [];
        let putStartedResolve!: () => void;
        const putStarted = new Promise<void>((resolve) => { putStartedResolve = resolve; });
        let releasePutResolve!: () => void;
        const releasePut = new Promise<void>((resolve) => { releasePutResolve = resolve; });
        const winnerAdapter: DefenderAdapter = {
          async handle(method, lab, turn, body) {
            order.push(method);
            if (method === 'PUT') {
              putStartedResolve();
              await releasePut;
            }
            return winnerDefender.handle(method, lab, turn, body);
          },
        };
        const winnerTurns = new DefenderTurns({
          pool, adapter: winnerAdapter, now: clock('2026-12-22T10:20:00.000Z'),
        });
        const winnerApi = open(operator, winnerTurns);
        const winnerOwner = open({ labId: 'copperline', principalId: 'admin' }, winnerTurns);
        const winnerObs = await store.ingest(connector, record('INV-0903'));
        const winnerCreating = winnerApi.inject({
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-order-winner', evidence_ref: winnerObs.ref },
        });
        let winnerCancelling: ReturnType<Client['inject']> | undefined;
        try {
          await putStarted;
          const row = await pool.query<{ turn_id: string }>(
            `SELECT turn_id FROM p06_defender_turns
             WHERE lab_id=$1 AND packet->'observations'->0->>'ref'=$2`,
            ['copperline', winnerObs.ref]);
          assert.equal(row.rowCount, 1);
          const winnerTurnId = row.rows[0].turn_id;
          winnerCancelling = winnerOwner.inject({
            method: 'DELETE', url: `/api/v1/defender/turns/${winnerTurnId}`,
          });
          await waitForLockWait(pool);
          assert.deepEqual(order, ['PUT']);
          releasePutResolve();
          const created = await winnerCreating;
          assert.equal(created.statusCode, 202, created.body);
          const createdView = created.json<DefenderTurnView>();
          assert.ok(Value.Check(DefenderTurnView, createdView));
          assert.equal(createdView.turn_id, winnerTurnId);
          const cancelled = await winnerCancelling;
          assert.equal(cancelled.statusCode, 200, cancelled.body);
          const cancelledView = cancelled.json<DefenderTurnView>();
          assert.equal(cancelledView.turn_id, winnerTurnId);
          assert.equal(cancelledView.document?.status, 'cancelled');
          assert.equal(cancelledView.connection, 'connected');
          assert.deepEqual(order, ['PUT', 'DELETE']);
        } finally {
          releasePutResolve();
          await winnerCreating.catch(() => undefined);
          await winnerCancelling?.catch(() => undefined);
        }
      });

      await t.test('unconfirmed cancellation keeps intent and last known state; same-turn retry confirms terminal', async () => {
        const unconfirmedDefender = new ExampleDefender('copperline');
        let puts = 0;
        let deletes = 0;
        let deleteMode: 'normal' | 'lose' | 'throw' | 'empty_202' | 'accepted_200' | 'invalid_202' | 'terminal_202' | 'cancelling_202' = 'normal';
        const unconfirmedAdapter: DefenderAdapter = {
          handle(method, lab, turn, body) {
            if (method === 'PUT') {
              puts += 1;
              return unconfirmedDefender.handle(method, lab, turn, body);
            }
            if (method === 'DELETE') {
              deletes += 1;
              if (deleteMode === 'lose') {
                unconfirmedDefender.handle('DELETE', lab, turn, body);
                throw new Error('cancel reply lost after delivery');
              }
              if (deleteMode === 'throw') throw new Error('repeat cancel reply lost after intent');
              if (deleteMode === 'empty_202') return { status: 202 };
              if (deleteMode === 'accepted_200') {
                const current = unconfirmedDefender.handle('GET', lab, turn);
                return { status: 200, body: current.body };
              }
              if (deleteMode === 'terminal_202') {
                const current = unconfirmedDefender.handle('GET', lab, turn);
                return { status: 202, body: { ...(current.body as TurnDocument), status: 'cancelled' } };
              }
              if (deleteMode === 'invalid_202') {
                const current = unconfirmedDefender.handle('GET', lab, turn);
                return {
                  status: 202,
                  body: { ...(current.body as TurnDocument), status: 'cancelling', turn_id: 'turn-other' },
                };
              }
              if (deleteMode === 'cancelling_202') {
                const current = unconfirmedDefender.handle('GET', lab, turn);
                return {
                  status: 202,
                  body: { ...(current.body as TurnDocument), status: 'cancelling' },
                };
              }
              return unconfirmedDefender.handle('DELETE', lab, turn, body);
            }
            return unconfirmedDefender.handle(method, lab, turn, body);
          },
        };
        const unconfirmedTurns = new DefenderTurns({
          pool, adapter: unconfirmedAdapter, now: clock('2026-12-22T11:00:00.000Z'),
        });
        const unconfirmedApi = open(operator, unconfirmedTurns);
        const unconfirmedOwner = open({ labId: 'copperline', principalId: 'admin' }, unconfirmedTurns);
        const unconfirmedReader = open(viewer, unconfirmedTurns);
        const obs = await store.ingest(connector, record('INV-1001'));
        const openedCase = await call<CaseSnapshot>(unconfirmedApi, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'p06-unconfirmed-open', evidence_ref: obs.ref },
        }, 201);
        const first = await call<DefenderTurnView>(unconfirmedApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-unconfirmed-first', evidence_ref: obs.ref },
        }, 202);
        assert.equal(first.document?.status, 'accepted');
        assert.equal(puts, 1);
        const rowState = async (turnId: string) => (await pool.query<{
          document: TurnDocument | null; connection: string; cancel_requested: boolean;
        }>(
          `SELECT document,connection,cancel_requested FROM p06_defender_turns
           WHERE lab_id=$1 AND turn_id=$2`, ['copperline', turnId])).rows[0];
        const unconfirmed = async (
          client: Client, turnId: string, mode: typeof deleteMode,
          expected: { connection: string; puts: number; document?: TurnDocument['status'] },
        ) => {
          deleteMode = mode;
          const response = await client.inject({
            method: 'DELETE', url: `/api/v1/defender/turns/${turnId}`,
          });
          assert.equal(response.statusCode, 503, response.body);
          assert.deepEqual(response.json(), { error: 'cancellation_unconfirmed' });
          const row = await rowState(turnId);
          assert.equal(row.cancel_requested, true);
          assert.equal(row.document?.status, expected.document ?? 'accepted');
          assert.equal(row.connection, expected.connection);
          assert.equal(puts, expected.puts);
        };

        await unconfirmed(unconfirmedApi, first.turn_id, 'lose', { connection: 'disconnected', puts: 1 });
        assert.equal(deletes, 1);
        const lastKnown = await call<DefenderTurnView>(unconfirmedReader,
          `/api/v1/defender/turns/${first.turn_id}`, 200);
        assert.equal(lastKnown.turn_id, first.turn_id);
        assert.equal(lastKnown.document?.status, 'accepted');
        assert.equal(lastKnown.connection, 'disconnected');
        assert.equal(puts, 1);
        deleteMode = 'normal';
        const confirmed = await call<DefenderTurnView>(unconfirmedApi, {
          method: 'DELETE', url: `/api/v1/defender/turns/${first.turn_id}`,
        }, 200);
        assert.equal(confirmed.turn_id, first.turn_id);
        assert.equal(confirmed.document?.status, 'cancelled');
        assert.equal(confirmed.connection, 'connected');
        assert.equal(deletes, 2);
        assert.equal(puts, 1);
        const readAfter = await call<CaseRead>(unconfirmedReader,
          `/api/v1/cases/${openedCase.case_id}`, 200);
        assert.deepEqual(readAfter.case, openedCase);
        assert.deepEqual(readAfter.changes.map((entry) => entry.revision), [0]);
        assert.deepEqual(await store.observation({ labId: 'copperline', principalId: 'viewer' }, obs.ref), obs);

        const secondObs = await store.ingest(connector, record('INV-1002'));
        const second = await call<DefenderTurnView>(unconfirmedApi, {
          method: 'POST', url: '/api/v1/defender/turns',
          payload: { v: '1.0', request_id: 'p06-unconfirmed-second', evidence_ref: secondObs.ref },
        }, 202);
        assert.equal(second.document?.status, 'accepted');
        assert.equal(puts, 2);
        await unconfirmed(unconfirmedOwner, second.turn_id, 'empty_202',
          { connection: 'unknown', puts: 2 });
        assert.equal(deletes, 3);
        await unconfirmed(unconfirmedOwner, second.turn_id, 'accepted_200',
          { connection: 'unknown', puts: 2 });
        assert.equal(deletes, 4);
        await unconfirmed(unconfirmedOwner, second.turn_id, 'invalid_202',
          { connection: 'unknown', puts: 2 });
        assert.equal(deletes, 5);
        await unconfirmed(unconfirmedOwner, second.turn_id, 'terminal_202',
          { connection: 'unknown', puts: 2 });
        const unchanged = await call<DefenderTurnView>(unconfirmedReader,
          { method: 'GET', url: `/api/v1/defender/turns/${second.turn_id}` }, 200);
        assert.deepEqual(unchanged.document, second.document);
        deleteMode = 'cancelling_202';
        const pendingRepeat = await call<DefenderTurnView>(unconfirmedOwner, {
          method: 'DELETE', url: `/api/v1/defender/turns/${second.turn_id}`,
        }, 202);
        assert.equal(pendingRepeat.turn_id, second.turn_id);
        assert.equal(pendingRepeat.document?.status, 'cancelling');
        assert.equal(pendingRepeat.connection, 'connected');
        assert.equal(deletes, 7);
        await unconfirmed(unconfirmedOwner, second.turn_id, 'throw',
          { connection: 'disconnected', puts: 2, document: 'cancelling' });
        assert.equal(deletes, 8);
        deleteMode = 'normal';
        const retried = await call<DefenderTurnView>(unconfirmedOwner, {
          method: 'DELETE', url: `/api/v1/defender/turns/${second.turn_id}`,
        }, 200);
        assert.equal(retried.turn_id, second.turn_id);
        assert.equal(retried.document?.status, 'cancelled');
        assert.equal(retried.connection, 'connected');
        assert.equal(deletes, 9);
        assert.equal(puts, 2);
        for (const turnId of [first.turn_id, second.turn_id]) {
          assert.equal((await pool.query(
            'SELECT count(*)::int AS n FROM p06_defender_turns WHERE lab_id=$1 AND turn_id=$2',
            ['copperline', turnId])).rows[0].n, 1);
        }
        const manualAfter = await call<DefenderTurnView>(unconfirmedReader,
          `/api/v1/defender/turns/${second.turn_id}`, 200);
        assert.equal(manualAfter.turn_id, second.turn_id);
        assert.equal(manualAfter.document?.status, 'cancelled');
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
