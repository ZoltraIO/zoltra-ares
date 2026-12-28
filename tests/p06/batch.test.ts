import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { ExampleDefender } from '../../packages/contracts/fixture.js';
import { DefenderSourceBatchView, DefenderTurnView } from '../../packages/contracts/p06.js';
import {
  EvidencePage, ObservePacket, Observation as ObservationSchema, SourceRecord, TurnDocument,
} from '../../packages/contracts/v1.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { DefenderTurns, type DefenderAdapter, type DefenderReply } from '../../packages/p06/turns.js';

type Client = ReturnType<typeof manualApi>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function record(id: string, source = 'billing', org = 'org-a'): SourceRecord {
  return {
    ...invoice(org, 18200),
    native_id: `native-${source}-${id}`,
    subject: { org_id: org, source, native_invoice_id: id },
    facts: { invoice_number: id, amount_minor: 18200, currency: 'USD' },
  };
}

function clock(start = '2026-12-22T09:00:00.000Z') {
  let next = Date.parse(start);
  return () => new Date(next++).toISOString();
}

async function arrivalRows(pool: pg.Pool) {
  const { rows } = await pool.query<{ seq: string; ref: string; source: string }>(`
    SELECT arrival_seq::text AS seq, ref::text AS ref, source
    FROM p06_observation_arrivals WHERE lab_id='copperline' ORDER BY arrival_seq`);
  return rows.map((row) => ({ seq: Number(row.seq), ref: row.ref, source: row.source }));
}

class ControlledDefender implements DefenderAdapter {
  readonly inner: ExampleDefender;
  readonly puts: { turn: string; body: unknown; part: number | null }[] = [];
  readonly gets: string[] = [];
  readonly deletes: string[] = [];
  readonly failGetTurns = new Set<string>();
  failFirstPutPart: number | null;

  constructor(private readonly now: () => string, failFirstPutPart: number | null = null) {
    this.inner = new ExampleDefender('copperline');
    this.failFirstPutPart = failFirstPutPart;
  }

  handle(method: 'PUT' | 'GET' | 'DELETE', lab: string, turn: string, body?: unknown): DefenderReply {
    if (method === 'PUT') {
      const packet = body as ObservePacket;
      const part = packet && typeof packet === 'object' && 'batch' in packet ? packet.batch.part : null;
      this.puts.push({ turn, body, part });
      if (part !== null && this.failFirstPutPart === part) {
        this.failFirstPutPart = null;
        throw new Error('simulated lost first PUT');
      }
      return this.inner.handle(method, lab, turn, body);
    }
    if (method === 'GET') {
      this.gets.push(turn);
      if (this.failGetTurns.has(turn)) {
        return {
          status: 200,
          body: {
            v: '1.0', lab_id: lab, turn_id: turn, updated_at: this.now(), status: 'failed',
            error: { code: 'defender_error', retryable: true, summary: 'Synthetic defender failure.' },
          },
        };
      }
      return this.inner.handle(method, lab, turn);
    }
    this.deletes.push(turn);
    return this.inner.handle(method, lab, turn);
  }

  complete(turn: string) {
    this.inner.complete(turn);
  }
}

test('P06 batched observe turns: committed arrival positions, per-source cursor, gaps, failure and blocked evidence', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual((await pool.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version')).rows.map((row) => row.version),
    [1, 2, 6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23, 24, 25]);
    await pool.query(`INSERT INTO connector_scopes VALUES
      ('copperline','stub','org-a','support'), ('copperline','stub','org-a','erp')`);

    const now = clock();
    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1], turns?: DefenderTurns, batches?: DefenderBatches) => {
      const client = manualApi(store, actor, turns, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, batches);
      clients.push(client);
      return client;
    };
    const outsider = { labId: 'other-lab', principalId: 'outsider' };
    const nonMember = { labId: 'copperline', principalId: 'outsider' };

    try {
      await t.test('assigns committed per-lab arrival positions and splits one batch only between observations', async (st) => {
        const b1 = await store.ingest(connector, record('INV-B1'));
        const s1 = await store.ingest(connector, record('INV-S1', 'support'));
        const b2 = await store.ingest(connector, record('INV-B2'));
        const s2 = await store.ingest(connector, record('INV-S2', 'support'));
        const b3 = await store.ingest(connector, record('INV-B3'));
        assert.deepEqual(await arrivalRows(pool), [
          { seq: 1, ref: b1.ref, source: 'billing' },
          { seq: 2, ref: s1.ref, source: 'support' },
          { seq: 3, ref: b2.ref, source: 'billing' },
          { seq: 4, ref: s2.ref, source: 'support' },
          { seq: 5, ref: b3.ref, source: 'billing' },
        ]);
        const duplicate = await store.ingest(connector, record('INV-B1'));
        assert.equal(duplicate.ref, b1.ref);
        await assert.rejects(store.ingest(connector, {
          ...record('INV-B1'), facts: { invoice_number: 'INV-B1', amount_minor: 999, currency: 'USD' },
        }), /source_record_conflict/);
        assert.equal((await arrivalRows(pool)).length, 5);

        const adapter1 = new ControlledDefender(now, 2);
        const turns1 = new DefenderTurns({ pool, adapter: adapter1, now });
        const batches1 = new DefenderBatches({
          pool, turns: turns1, labId: 'copperline', now,
          maxObservationsPerTurn: 2, maxPacketBytes: 100000,
        });
        const opApi1 = open(operator, turns1, batches1);
        const viewerApi1 = open(viewer, turns1, batches1);

        const dispatched = await batches1.dispatch('billing');
        assert.match(dispatched.batch_id ?? '', /^batch-[0-9a-f-]{36}$/);
        assert.equal(dispatched.through_seq, 5);
        assert.equal(dispatched.cursor_seq, 0);
        assert.equal(dispatched.parts.length, 2);
        const [part1, part2] = dispatched.parts;
        assert.equal(part1.part, 1);
        assert.equal(part1.parts, 2);
        assert.equal(part1.first_seq, 1);
        assert.equal(part1.last_seq, 3);
        assert.equal(part2.part, 2);
        assert.equal(part2.parts, 2);
        assert.equal(part2.first_seq, 5);
        assert.equal(part2.last_seq, 5);
        assert.notEqual(part1.turn_id, part2.turn_id);
        for (const part of dispatched.parts) {
          assert.ok(Value.Check(ObservePacket, part.packet));
          assert.equal(part.packet.turn_id, part.turn_id);
          assert.equal(part.packet.batch.batch_id, dispatched.batch_id);
          assert.equal(part.packet.batch.through_seq, 5);
          assert.equal(part.packet.context_id, part1.packet.context_id);
          assert.equal(part.packet.observations.length, part.part === 1 ? 2 : 1);
          assert.ok(part.packet.observations.every((observation, index, all) =>
            index === 0 || all[index - 1].received_at <= observation.received_at));
        }
        assert.deepEqual(part1.packet.observations.map((entry) => entry.ref), [b1.ref, b2.ref]);
        assert.deepEqual(part2.packet.observations.map((entry) => entry.ref), [b3.ref]);
        assert.deepEqual(part1.packet.gaps.map((gap) => ({
          first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
          state: gap.state, refs: gap.refs,
        })), [{ first_seq: 5, last_seq: 5, through_seq: 5, state: 'pending', refs: [b3.ref] }]);
        assert.deepEqual(part2.packet.gaps.map((gap) => ({
          first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
          state: gap.state, refs: gap.refs,
        })), [{ first_seq: 1, last_seq: 3, through_seq: 5, state: 'pending', refs: [b1.ref, b2.ref] }]);
        assert.equal(part1.view.connection, 'connected');
        assert.equal(part1.view.document?.status, 'accepted');
        assert.equal(part2.view.connection, 'disconnected');
        assert.equal(part2.view.document, null);
        assert.equal(part2.view.result, null);
        for (const entry of adapter1.puts) {
          assert.deepEqual(entry.body, entry.turn === part1.turn_id ? part1.packet : part2.packet);
        }
        assert.equal(part1.view.live, false);

        const storedTurns = await pool.query<{ turn_id: string; packet: ObservePacket }>(
          "SELECT turn_id, packet FROM p06_defender_turns WHERE lab_id='copperline' ORDER BY turn_id");
        assert.equal(storedTurns.rowCount, 2);
        assert.deepEqual(storedTurns.rows.map((row) => row.turn_id).sort(),
          [part1.turn_id, part2.turn_id].sort());
        assert.deepEqual(storedTurns.rows.find((row) => row.turn_id === part1.turn_id)?.packet, part1.packet);
        const batches = await pool.query<{ batch_id: string; parts: number; through_seq: string; cursor_before: string }>(
          "SELECT batch_id, parts, through_seq::text AS through_seq, cursor_before::text AS cursor_before FROM p06_batches");
        assert.deepEqual(batches.rows, [{
          batch_id: dispatched.batch_id, parts: 2, through_seq: '5', cursor_before: '0',
        }]);
        const partsRows = await pool.query<{ part: number; first_seq: string; last_seq: string; through_seq: string }>(
          "SELECT part, first_seq::text AS first_seq, last_seq::text AS last_seq, through_seq::text AS through_seq FROM p06_batch_parts ORDER BY part");
        assert.deepEqual(partsRows.rows, [
          { part: 1, first_seq: '1', last_seq: '3', through_seq: '5' },
          { part: 2, first_seq: '5', last_seq: '5', through_seq: '5' },
        ]);
        assert.equal((await pool.query('SELECT 1 FROM p06_batch_part_observations')).rowCount, 3);
        await assert.rejects(pool.query("UPDATE p06_batches SET source='support'"),
          /p06 batch record is immutable/);
        await assert.rejects(pool.query('UPDATE p06_batch_parts SET last_seq=last_seq+1'),
          /p06 batch part is immutable/);
        await assert.rejects(pool.query('DELETE FROM p06_batch_part_observations'),
          /p06 batch part observation is immutable/);
        await assert.rejects(pool.query('UPDATE p06_observation_arrivals SET arrival_seq=arrival_seq+1'),
          /p06 observation arrival position is immutable/);
        await assert.rejects(pool.query('UPDATE p06_defender_turns SET packet=$1 WHERE turn_id=$2',
          [JSON.stringify({ ...part1.packet, context_id: 'tampered-context' }), part1.turn_id]),
        /immutable/);
        assert.deepEqual((await pool.query<{ packet: ObservePacket }>(
          'SELECT packet FROM p06_defender_turns WHERE turn_id=$1', [part1.turn_id])).rows[0].packet, part1.packet);

        const secondDispatch = await batches1.dispatch('billing');
        assert.equal(secondDispatch.batch_id, null);
        assert.deepEqual(secondDispatch.parts, []);
        assert.equal(secondDispatch.cursor_seq, 0);
        assert.deepEqual(secondDispatch.gaps.map((gap) => gap.state), ['pending']);
        assert.equal((await pool.query('SELECT 1 FROM p06_batches')).rowCount, 1);
        assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount, 2);

        await st.test('read view exposes cursor, outstanding gap and original evidence without auto case work', async () => {
          const viewOp = await call<DefenderSourceBatchView>(opApi1, '/api/v1/defender/sources/billing', 200);
          assert.ok(Value.Check(DefenderSourceBatchView, viewOp));
          assert.equal(viewOp.cursor_seq, 0);
          assert.equal(viewOp.through_seq, 5);
          assert.deepEqual(viewOp.gaps.map((gap) => ({
            gap_id: gap.gap_id, source: gap.source, first_seq: gap.first_seq, last_seq: gap.last_seq,
            through_seq: gap.through_seq, state: gap.state, refs: gap.refs,
          })), [{
            gap_id: 'gap-1-5-pending', source: 'billing', first_seq: 1, last_seq: 5,
            through_seq: 5, state: 'pending', refs: [b1.ref, b2.ref, b3.ref],
          }]);
          const viewViewer = await call<DefenderSourceBatchView>(viewerApi1, '/api/v1/defender/sources/billing', 200);
          assert.deepEqual(viewViewer, viewOp);

          const unwired = open(operator, turns1);
          await call(unwired, '/api/v1/defender/sources/billing', 503);
          const foreign = open(outsider, turns1, batches1);
          await call(foreign, '/api/v1/defender/sources/billing', 403);
          const noMember = open(nonMember, turns1, batches1);
          await call(noMember, '/api/v1/defender/sources/billing', 403);
          await call(opApi1, '/api/v1/defender/sources/bad%20source', 422);
          for (const observation of [b1, b2, b3]) {
            const read = await call<unknown>(opApi1, `/api/v1/observations/${observation.ref}`, 200);
            assert.ok(Value.Check(ObservationSchema, read));
            assert.deepEqual(read, observation);
          }
          assert.equal((await pool.query('SELECT 1 FROM cases')).rowCount, 0);
          assert.equal((await pool.query('SELECT 1 FROM case_changes')).rowCount, 0);
          assert.equal((await pool.query('SELECT 1 FROM p06_source_cursors')).rowCount, 0);
        });

        await st.test('out-of-order completion waits; redelivery yields one complete range and no duplicate side effect', async () => {
          // Part 2's first PUT was lost. Reading by ID recovers the same persisted packet once.
          const recovered = await call<DefenderTurnView>(opApi1, `/api/v1/defender/turns/${part2.turn_id}`, 200);
          assert.equal(recovered.turn_id, part2.turn_id);
          assert.deepEqual(recovered.packet, part2.packet);
          assert.equal(recovered.connection, 'connected');
          assert.equal(recovered.document?.status, 'accepted');
          assert.equal(adapter1.puts.filter((entry) => entry.turn === part2.turn_id).length, 2);
          for (const entry of adapter1.puts.filter((candidate) => candidate.turn === part2.turn_id))
            assert.deepEqual(entry.body, part2.packet);
          assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount, 2);

          adapter1.complete(part2.turn_id);
          const completed2 = await call<DefenderTurnView>(opApi1, `/api/v1/defender/turns/${part2.turn_id}`, 200);
          assert.ok(Value.Check(DefenderTurnView, completed2));
          assert.equal(completed2.document?.status, 'completed');
          assert.equal(completed2.result?.state, 'applied');
          const output2 = completed2.result?.outputs[0];
          assert.equal(output2?.type, 'finding');
          if (!output2 || output2.type !== 'finding') assert.fail();
          assert.deepEqual(output2.evidence_refs, [b3.ref]);
          assert.deepEqual(output2.subject, b3.subject);
          // Part 1 is still outstanding, so the contiguous cursor cannot skip it.
          const waiting = await call<DefenderSourceBatchView>(opApi1, '/api/v1/defender/sources/billing', 200);
          assert.equal(waiting.cursor_seq, 0);
          assert.deepEqual(waiting.gaps.map((gap) => ({
            first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
            state: gap.state, refs: gap.refs,
          })), [{ first_seq: 1, last_seq: 3, through_seq: 5, state: 'pending', refs: [b1.ref, b2.ref] }]);

          adapter1.complete(part1.turn_id);
          const completed1 = await call<DefenderTurnView>(opApi1, `/api/v1/defender/turns/${part1.turn_id}`, 200);
          assert.equal(completed1.result?.state, 'applied');
          assert.deepEqual(completed1.result?.outputs[0].evidence_refs, [b1.ref]);
          const advanced = await call<DefenderSourceBatchView>(opApi1, '/api/v1/defender/sources/billing', 200);
          assert.equal(advanced.cursor_seq, 5);
          assert.equal(advanced.through_seq, 5);
          assert.deepEqual(advanced.gaps, []);
          const cursorRow = await pool.query<{ cursor_seq: string; updated_at: Date }>(
            "SELECT cursor_seq::text AS cursor_seq, updated_at FROM p06_source_cursors WHERE lab_id='copperline' AND source='billing'");
          assert.deepEqual(cursorRow.rows.map((row) => row.cursor_seq), ['5']);

          // Redelivery of one part: identical PUT returns the original accepted turn, and polling again
          // reuses the stored result. No new turn, cursor movement or side effect is created.
          const getsBefore = adapter1.gets.length;
          const replayPut = adapter1.inner.handle('PUT', 'copperline', part2.turn_id, part2.packet);
          assert.equal(replayPut.status, 200);
          assert.deepEqual(replayPut.body, completed2.document);
          const repeated = await call<DefenderTurnView>(opApi1, `/api/v1/defender/turns/${part2.turn_id}`, 200);
          assert.deepEqual(repeated.document, completed2.document);
          assert.deepEqual(repeated.result, completed2.result);
          assert.equal(adapter1.gets.length, getsBefore);
          const cursorAfter = await pool.query<{ cursor_seq: string; updated_at: Date }>(
            "SELECT cursor_seq::text AS cursor_seq, updated_at FROM p06_source_cursors WHERE lab_id='copperline' AND source='billing'");
          assert.deepEqual(cursorAfter.rows, cursorRow.rows);
          assert.equal((await pool.query('SELECT 1 FROM p06_batches')).rowCount, 1);
          assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount, 2);
          assert.equal((await pool.query('SELECT 1 FROM p06_batch_part_observations')).rowCount, 3);
          assert.equal((await pool.query('SELECT 1 FROM cases')).rowCount, 0);
          assert.equal((await pool.query('SELECT 1 FROM case_changes')).rowCount, 0);
          assert.equal((await pool.query('SELECT 1 FROM observations')).rowCount, 5);
          const afterComplete = await batches1.dispatch('billing');
          assert.equal(afterComplete.batch_id, null);
          assert.deepEqual(afterComplete.parts, []);
          assert.equal(afterComplete.cursor_seq, 5);
          assert.deepEqual(afterComplete.gaps, []);

          // The other source has its own cursor and its unassigned evidence is not batched by billing.
          const supportView = await call<DefenderSourceBatchView>(opApi1, '/api/v1/defender/sources/support', 200);
          assert.equal(supportView.cursor_seq, 0);
          assert.equal(supportView.through_seq, 5);
          assert.deepEqual(supportView.gaps.map((gap) => ({
            first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
            state: gap.state, refs: gap.refs,
          })), [{ first_seq: 2, last_seq: 4, through_seq: 5, state: 'pending', refs: [s1.ref, s2.ref] }]);
        });

        await st.test('failed part stays an explicit gap and blocks the contiguous cursor without resubmission', async () => {
          const b4 = await store.ingest(connector, record('INV-B4'));
          const b5 = await store.ingest(connector, record('INV-B5'));
          assert.deepEqual((await arrivalRows(pool)).slice(5).map((row) => row.seq), [6, 7]);
          const adapter2 = new ControlledDefender(now);
          const turns2 = new DefenderTurns({ pool, adapter: adapter2, now });
          const batches2 = new DefenderBatches({
            pool, turns: turns2, labId: 'copperline', now,
            maxObservationsPerTurn: 1, maxPacketBytes: 100000,
          });
          const opApi2 = open(operator, turns2, batches2);

          const failedBatch = await batches2.dispatch('billing');
          assert.equal(failedBatch.parts.length, 2);
          assert.equal(failedBatch.cursor_seq, 5);
          assert.equal(failedBatch.through_seq, 7);
          const [firstPart, secondPart] = failedBatch.parts;
          assert.equal(firstPart.first_seq, 6);
          assert.equal(firstPart.last_seq, 6);
          assert.equal(secondPart.first_seq, 7);
          assert.equal(secondPart.last_seq, 7);
          assert.deepEqual(firstPart.packet.gaps.map((gap) => gap.refs), [[b5.ref]]);
          assert.deepEqual(secondPart.packet.gaps.map((gap) => gap.refs), [[b4.ref]]);

          adapter2.complete(firstPart.turn_id);
          const firstDone = await call<DefenderTurnView>(opApi2, `/api/v1/defender/turns/${firstPart.turn_id}`, 200);
          assert.equal(firstDone.result?.state, 'applied');
          const afterFirst = await call<DefenderSourceBatchView>(opApi2, '/api/v1/defender/sources/billing', 200);
          assert.equal(afterFirst.cursor_seq, 6);
          assert.deepEqual(afterFirst.gaps.map((gap) => ({
            first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
            state: gap.state, refs: gap.refs,
          })), [{ first_seq: 7, last_seq: 7, through_seq: 7, state: 'pending', refs: [b5.ref] }]);

          adapter2.failGetTurns.add(secondPart.turn_id);
          const failedTurn = await call<DefenderTurnView>(opApi2, `/api/v1/defender/turns/${secondPart.turn_id}`, 200);
          assert.ok(Value.Check(DefenderTurnView, failedTurn));
          assert.equal(failedTurn.document?.status, 'failed');
          assert.equal(failedTurn.result, null);
          assert.equal(failedTurn.connection, 'connected');
          const getsAfterFailed = adapter2.gets.length;
          const repeatedFailed = await call<DefenderTurnView>(opApi2, `/api/v1/defender/turns/${secondPart.turn_id}`, 200);
          assert.deepEqual(repeatedFailed.document, failedTurn.document);
          assert.equal(adapter2.gets.length, getsAfterFailed);
          const cancelFailed = await call<DefenderTurnView>(opApi2,
            { method: 'DELETE', url: `/api/v1/defender/turns/${secondPart.turn_id}` }, 200);
          assert.deepEqual(cancelFailed.document, failedTurn.document);
          assert.equal(adapter2.deletes.length, 0);

          const failedView = await call<DefenderSourceBatchView>(opApi2, '/api/v1/defender/sources/billing', 200);
          assert.equal(failedView.cursor_seq, 6);
          assert.equal(failedView.through_seq, 7);
          assert.deepEqual(failedView.gaps.map((gap) => ({
            first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
            state: gap.state, refs: gap.refs,
          })), [{ first_seq: 7, last_seq: 7, through_seq: 7, state: 'failed', refs: [b5.ref] }]);
          const turnsBefore = (await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount;
          const batchesBefore = (await pool.query('SELECT 1 FROM p06_batches')).rowCount;
          const putsBefore = adapter2.puts.length;
          const retry = await batches2.dispatch('billing');
          assert.equal(retry.batch_id, null);
          assert.deepEqual(retry.parts, []);
          assert.equal(retry.cursor_seq, 6);
          assert.deepEqual(retry.gaps.map((gap) => gap.state), ['failed']);
          assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount, turnsBefore);
          assert.equal((await pool.query('SELECT 1 FROM p06_batches')).rowCount, batchesBefore);
          assert.equal(adapter2.puts.length, putsBefore);
          const storedPacket = await pool.query<{ packet: ObservePacket }>(
            'SELECT packet FROM p06_defender_turns WHERE turn_id=$1', [secondPart.turn_id]);
          assert.deepEqual(storedPacket.rows[0].packet, secondPart.packet);
          assert.ok(Value.Check(TurnDocument, {
            v: '1.0', lab_id: 'copperline', turn_id: secondPart.turn_id,
            updated_at: now(), status: 'running',
          }));

          // A separate source keeps its own cursor; cancelling one part exposes a cancelled gap.
          const supportBatch = await batches2.dispatch('support');
          assert.equal(supportBatch.cursor_seq, 0);
          assert.equal(supportBatch.through_seq, 7);
          assert.equal(supportBatch.parts.length, 2);
          assert.deepEqual(supportBatch.parts.map((part) => [part.first_seq, part.last_seq]),
            [[2, 2], [4, 4]]);
          const [supportPart1] = supportBatch.parts;
          assert.deepEqual(supportPart1.packet.gaps.map((gap) => ({ state: gap.state, refs: gap.refs })),
            [{ state: 'pending', refs: [s2.ref] }]);
          const cancelledPart = await call<DefenderTurnView>(opApi2,
            { method: 'DELETE', url: `/api/v1/defender/turns/${supportPart1.turn_id}` }, 200);
          assert.equal(cancelledPart.document?.status, 'cancelled');
          assert.equal(cancelledPart.result, null);
          assert.equal(adapter2.deletes.length, 1);
          const supportCancelledView = await call<DefenderSourceBatchView>(opApi2,
            '/api/v1/defender/sources/support', 200);
          assert.equal(supportCancelledView.cursor_seq, 0);
          assert.deepEqual(supportCancelledView.gaps.map((gap) => ({
            first_seq: gap.first_seq, last_seq: gap.last_seq, through_seq: gap.through_seq,
            state: gap.state, refs: gap.refs,
          })), [
            { first_seq: 2, last_seq: 2, through_seq: 7, state: 'cancelled', refs: [s1.ref] },
            { first_seq: 4, last_seq: 4, through_seq: 7, state: 'pending', refs: [s2.ref] },
          ]);
          const supportRetry = await batches2.dispatch('support');
          assert.equal(supportRetry.batch_id, null);
          assert.deepEqual(supportRetry.parts, []);
          assert.deepEqual(supportRetry.gaps.map((gap) => gap.state), ['cancelled', 'pending']);
        });

        await st.test('one observation that cannot fit alone is exposed as blocked evidence with no turn or cursor advance', async () => {
          assert.throws(() => new DefenderBatches({ pool, turns: turns1, labId: 'copperline', maxObservationsPerTurn: 0 }),
            /invalid_batch_config/);
          assert.throws(() => new DefenderBatches({ pool, turns: turns1, labId: 'copperline', maxObservationsPerTurn: 21 }),
            /invalid_batch_config/);
          assert.throws(() => new DefenderBatches({ pool, turns: turns1, labId: 'copperline', maxPacketBytes: 0 }),
            /invalid_batch_config/);
          assert.throws(() => new DefenderBatches({ pool, turns: turns1, labId: 'bad lab!' }),
            /invalid_batch_config/);

          const e1 = await store.ingest(connector, record('INV-E1', 'erp'));
          assert.equal((await arrivalRows(pool)).at(-1)?.seq, 8);
          const adapter3 = new ControlledDefender(now);
          const turns3 = new DefenderTurns({ pool, adapter: adapter3, now });
          const smallBatches = new DefenderBatches({
            pool, turns: turns3, labId: 'copperline', now, maxPacketBytes: 200,
          });
          const opApi3 = open(operator, turns3, smallBatches);
          const viewerApi3 = open(viewer, turns3, smallBatches);
          const turnsBefore = (await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount;
          const batchesBefore = (await pool.query('SELECT 1 FROM p06_batches')).rowCount;

          const blocked = await smallBatches.dispatch('erp');
          assert.equal(blocked.batch_id, null);
          assert.deepEqual(blocked.parts, []);
          assert.equal(blocked.cursor_seq, 0);
          assert.equal(blocked.through_seq, 8);
          assert.equal(blocked.gaps.length, 1);
          assert.deepEqual({
            gap_id: blocked.gaps[0].gap_id, source: blocked.gaps[0].source,
            first_seq: blocked.gaps[0].first_seq, last_seq: blocked.gaps[0].last_seq,
            through_seq: blocked.gaps[0].through_seq, state: blocked.gaps[0].state, refs: blocked.gaps[0].refs,
          }, {
            gap_id: 'gap-8-8-blocked', source: 'erp', first_seq: 8, last_seq: 8,
            through_seq: 8, state: 'blocked', refs: [e1.ref],
          });
          assert.equal((await pool.query('SELECT 1 FROM p06_defender_turns')).rowCount, turnsBefore);
          assert.equal((await pool.query('SELECT 1 FROM p06_batches')).rowCount, batchesBefore);
          const blockedView = await call<DefenderSourceBatchView>(viewerApi3, '/api/v1/defender/sources/erp', 200);
          assert.ok(Value.Check(DefenderSourceBatchView, blockedView));
          assert.equal(blockedView.cursor_seq, 0);
          assert.deepEqual(blockedView.gaps.map((gap) => gap.state), ['blocked']);
          assert.deepEqual(blockedView.gaps[0].refs, [e1.ref]);
          const original = await call<unknown>(opApi3, `/api/v1/observations/${e1.ref}`, 200);
          assert.ok(Value.Check(ObservationSchema, original));
          assert.deepEqual(original, e1);
          const evidence = await call<{ v: string; observations: { ref: string }[]; next_after: string | null }>(opApi3,
            `/api/v1/evidence?org_id=org-a&source=erp&native_invoice_id=INV-E1`, 200);
          assert.ok(Value.Check(EvidencePage, evidence));
          assert.deepEqual(evidence.observations.map((entry) => entry.ref), [e1.ref]);
          assert.equal((await pool.query('SELECT 1 FROM cases')).rowCount, 0);
          assert.equal((await pool.query('SELECT 1 FROM p06_source_cursors')).rowCount, 1);

          // A normal-capacity composition can still dispatch the untouched observation.
          const normalBatches = new DefenderBatches({
            pool, turns: turns3, labId: 'copperline', now, maxObservationsPerTurn: 2, maxPacketBytes: 100000,
          });
          const recovered = await normalBatches.dispatch('erp');
          assert.ok(recovered.batch_id !== null);
          assert.equal(recovered.parts.length, 1);
          assert.equal(recovered.parts[0].part, 1);
          assert.equal(recovered.parts[0].parts, 1);
          assert.equal(recovered.parts[0].first_seq, 8);
          assert.equal(recovered.parts[0].last_seq, 8);
          assert.equal(recovered.parts[0].through_seq, 8);
          assert.deepEqual(recovered.parts[0].packet.observations.map((entry) => entry.ref), [e1.ref]);
          assert.deepEqual(recovered.parts[0].packet.gaps, []);
          assert.equal(recovered.parts[0].view.connection, 'connected');
          adapter3.complete(recovered.parts[0].turn_id);
          const settled = await call<DefenderTurnView>(opApi3,
            `/api/v1/defender/turns/${recovered.parts[0].turn_id}`, 200);
          assert.equal(settled.result?.state, 'applied');
          const settledView = await call<DefenderSourceBatchView>(opApi3, '/api/v1/defender/sources/erp', 200);
          assert.equal(settledView.cursor_seq, 8);
          assert.equal(settledView.through_seq, 8);
          assert.deepEqual(settledView.gaps, []);
          assert.deepEqual(await call<unknown>(opApi3, `/api/v1/observations/${e1.ref}`, 200), e1);
          assert.equal((await pool.query('SELECT 1 FROM cases')).rowCount, 0);
        });
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});

test('P06 observation arrival migration backfills pre-existing committed rows deterministically', async () => {
  await disposableLab(async (store, pool) => {
    const first = await store.ingest(connector, record('INV-PRE-1'));
    const second = await store.ingest(connector, record('INV-PRE-2'));
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual(await arrivalRows(pool), [
      { seq: 1, ref: first.ref, source: 'billing' },
      { seq: 2, ref: second.ref, source: 'billing' },
    ]);
    const counters = await pool.query<{ last_seq: string }>(
      "SELECT last_seq::text AS last_seq FROM p06_lab_arrival_counters WHERE lab_id='copperline'");
    assert.deepEqual(counters.rows, [{ last_seq: '2' }]);
    const third = await store.ingest(connector, record('INV-PRE-3'));
    assert.deepEqual(await arrivalRows(pool), [
      { seq: 1, ref: first.ref, source: 'billing' },
      { seq: 2, ref: second.ref, source: 'billing' },
      { seq: 3, ref: third.ref, source: 'billing' },
    ]);
    assert.equal((await pool.query('SELECT 1 FROM p06_source_cursors')).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM p06_batches')).rowCount, 0);
  });
});
