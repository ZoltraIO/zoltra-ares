import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import { DefenderStatus, DefenderTurnView } from '../../packages/contracts/p06.js';
import {
  CaseRead, type CaseSnapshot, type Observation, type SourceRecord,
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

test('P06 local synthetic observation turn: persistence, retry, rejection, stale result and outage', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 6 }, { version: 7 }]);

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
        assert.deepEqual(completed.result?.outputs[0].evidence_refs, [eligibleObs.ref]);
        assert.deepEqual(completed.result?.outputs[0].subject, eligibleObs.subject);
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
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
