import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { ExampleDefender, samplePacket } from '../../packages/contracts/fixture.js';
import { CaseDecisionConflict, CaseRevisionConflict, TurnDocument,
  type CaseSnapshot, type Observation } from '../../packages/contracts/v1.js';
import { migrate, Store } from '../../packages/core/store.js';

test('P01 disposable PostgreSQL vertical', async (t) => disposableLab(async (store, pool) => {
  const api = manualApi(store, operator);
  const reader = manualApi(store, viewer);
  const outsider = manualApi(store, { labId: 'other-lab', principalId: 'outsider' });
  const noMembership = manualApi(store, { labId: 'copperline', principalId: 'outsider' });
  const nonOwner = manualApi(store, { labId: 'copperline', principalId: 'admin' });
  try {
    const a = await store.ingest(connector, invoice('org-a', 18200));
    const b = await store.ingest(connector, invoice('org-b', 27600));
    const other = await store.ingest({ ...connector, labId: 'other-lab' }, invoice('org-a', 99500));
    const open = (ref: string, id: string) => ({
      method: 'POST' as const, url: '/api/v1/cases',
      payload: { v: '1.0', evidence_ref: ref, request_id: id },
    });

    await t.test('migration replay; immutable replay receipt and conflicting record refused', async () => {
      await migrate(pool);
      assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
        [{ version: 1 }, { version: 2 }, { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }]);
      assert.deepEqual(await store.ingest(connector, invoice('org-a', 18200)), a);
      await assert.rejects(store.ingest(connector, invoice('org-a', 18201)), { status: 409 });
      await assert.rejects(store.ingest(connector, invoice('org-c', 18200)), { status: 403 });
      await assert.rejects(store.ingest({ ...connector, connectorId: 'unassigned' }, invoice('org-a', 18200)),
        { status: 403 });
      await assert.rejects(store.ingest(connector, { ...invoice('org-a', 18200), lab_id: 'other-lab' }),
        { status: 422 });
      assert.equal((await pool.query('SELECT ref FROM observations')).rowCount, 3);
    });

    await t.test('same invoice in two organizations and a third record in another lab', async () => {
      assert.equal(new Set([a.ref, b.ref, other.ref]).size, 3);
      for (const expected of [a, b]) {
        const { org_id, source, native_invoice_id } = expected.subject;
        const resp = await reader.inject({ url: '/api/v1/evidence', query: { org_id, source, native_invoice_id } });
        assert.equal(resp.statusCode, 200);
        assert.deepEqual(resp.json().observations, [expected]);
      }
      assert.equal((await reader.inject(`/api/v1/observations/${other.ref}`)).statusCode, 404);
      assert.equal((await outsider.inject(`/api/v1/observations/${a.ref}`)).statusCode, 404);
      assert.equal((await noMembership.inject(`/api/v1/observations/${a.ref}`)).statusCode, 403);
    });

    await t.test('human decision is durable; replay, stale revision and tenant scope', async () => {
      assert.equal((await reader.inject(open(a.ref, 'reader-open'))).statusCode, 403);
      assert.equal((await outsider.inject(open(a.ref, 'outside-open'))).statusCode, 404);
      const invalid = open(a.ref, 'invalid-open');
      assert.equal((await api.inject({ ...invalid, payload: { ...invalid.payload, lab_id: 'other-lab' } })).statusCode, 422);
      assert.equal((await api.inject({ ...invalid, payload: { ...invalid.payload, v: '2.0' } })).statusCode, 422);
      const [first, duplicate] = await Promise.all([
        api.inject(open(a.ref, 'case-a')), api.inject(open(a.ref, 'case-a')),
      ]);
      assert.equal(first.statusCode, 201);
      assert.equal(duplicate.statusCode, 201);
      const caseA = first.json<CaseSnapshot>();
      assert.deepEqual(duplicate.json(), caseA);
      assert.equal((await api.inject(open(b.ref, 'case-a'))).statusCode, 409);
      const peer = await api.inject(open(b.ref, 'case-b'));
      assert.equal(peer.statusCode, 201);
      const caseB = peer.json<CaseSnapshot>();
      assert.notEqual(caseA.case_id, caseB.case_id);
      assert.deepEqual(caseA.scope, a.subject);
      assert.deepEqual(caseB.scope, b.subject);

      const url = `/api/v1/cases/${caseA.case_id}/changes`;
      const update = { method: 'POST' as const, url, payload: {
        v: '1.0', kind: 'resolve', request_id: 'resolve-a', expected_revision: 0,
        disposition: 'routine_dispute', reason: 'The billing desk recorded a routine dispute.',
      } };
      assert.equal((await api.inject({ ...update, payload: { ...update.payload, expected_revision: '0' } })).statusCode, 422);
      const mismatch = await api.inject({ ...update, payload: { ...update.payload, expected_revision: 1 } });
      assert.equal(mismatch.statusCode, 409);
      assert.ok(Value.Check(CaseRevisionConflict, mismatch.json()));
      assert.deepEqual(mismatch.json(), { error: 'case_revision_conflict', current: caseA });

      const caseUrl = `/api/v1/cases/${caseA.case_id}`;
      const read = async () => {
        const response = await reader.inject(caseUrl);
        assert.equal(response.statusCode, 200);
        const view = response.json<{ case: CaseSnapshot; changes: { revision: number }[] }>();
        assert.deepEqual(view.changes.map((row) => row.revision), view.case.status === 'open' ? [0] : [0, 1]);
        assert.equal(view.changes.at(-1)?.revision, view.case.revision);
        return view.case;
      };
      assert.deepEqual(await read(), caseA);
      const [resolved, ...overlappingReads] = await Promise.all([
        api.inject(update), ...Array.from({ length: 8 }, () => read()),
      ] as const);
      assert.equal(resolved.statusCode, 200);
      const caseResolved = resolved.json<CaseSnapshot>();
      assert.equal(caseResolved.status, 'resolved');
      assert.equal(caseResolved.revision, 1);
      for (const view of overlappingReads) assert.deepEqual(view, view.status === 'open' ? caseA : caseResolved);
      assert.deepEqual(await read(), caseResolved);
      assert.deepEqual((await api.inject(update)).json(), caseResolved);

      const stale = { ...update, payload: { ...update.payload, request_id: 'stale-a' } };
      for (const [client, status, error] of [
        [outsider, 404, 'case_not_found'], [reader, 403, 'membership_required'],
        [noMembership, 403, 'membership_required'], [nonOwner, 403, 'case_owner_required'],
      ] as const) {
        const denied = await client.inject(stale);
        assert.equal(denied.statusCode, status);
        assert.deepEqual(denied.json(), { error });
      }
      const conflict = await api.inject(stale);
      assert.equal(conflict.statusCode, 409);
      assert.ok(Value.Check(CaseRevisionConflict, conflict.json()));
      assert.deepEqual(conflict.json(), { error: 'case_revision_conflict', current: caseResolved });
      const reused = await api.inject({ ...update, payload: { ...update.payload, reason: 'Changed note.' } });
      assert.equal(reused.statusCode, 409);
      assert.ok(Value.Check(CaseDecisionConflict, reused.json()));
      assert.deepEqual(reused.json(), { error: 'request_conflict' });
      assert.equal((await outsider.inject(caseUrl)).statusCode, 404);
      const reopened = manualApi(new Store(pool), viewer);
      try {
        const readback = (await reopened.inject(`/api/v1/cases/${caseA.case_id}`)).json();
        assert.deepEqual(readback.case, resolved.json());
        assert.deepEqual(readback.changes.map((row: { revision: number }) => row.revision), [0, 1]);
        assert.equal(readback.changes[1].principal_id, 'analyst');
        assert.equal(readback.changes[1].change.input.reason, update.payload.reason);
        assert.deepEqual((await reopened.inject(`/api/v1/cases/${caseB.case_id}`)).json().case, caseB);
        assert.deepEqual((await reopened.inject(`/api/v1/observations/${b.ref}`)).json<Observation>(), b);
      } finally {
        await reopened.close();
      }
    });

    await t.test('neutral read-only fixture wire contract, retries and cancellation', () => {
      const neutral = new ExampleDefender('copperline');
      const packet = samplePacket('copperline', a);
      const { lab_id: lab, turn_id: id } = packet;
      assert.equal(neutral.handle('GET', lab, id).status, 404);
      assert.equal(neutral.handle('PUT', 'other-lab', id, packet).status, 403);
      assert.equal(neutral.handle('PUT', lab, 'wrong-id', packet).status, 422);
      assert.equal(neutral.handle('PUT', lab, id, { ...packet, v: '2.0' }).status, 422);
      assert.equal(neutral.handle('PUT', lab, id, { ...packet, capabilities: ['bill.hold'] }).status, 422);
      const accepted = neutral.handle('PUT', lab, id, packet);
      assert.equal(accepted.status, 202);
      assert.ok(Value.Check(TurnDocument, accepted.body));
      assert.deepEqual(neutral.handle('PUT', lab, id, packet), { ...accepted, status: 200 });
      assert.equal(neutral.handle('PUT', lab, id, { ...packet, context_id: 'different' }).status, 409);
      neutral.complete(id);
      const result = neutral.handle('GET', lab, id);
      assert.equal(result.status, 200);
      assert.ok(Value.Check(TurnDocument, result.body));
      assert.equal(result.body?.status, 'completed');
      if (result.body.status !== 'completed') assert.fail();
      const output = result.body.outputs[0];
      assert.equal(output?.type, 'finding');
      if (!output || output.type !== 'finding') assert.fail();
      assert.deepEqual(output.evidence_refs, [a.ref]);
      assert.deepEqual(output.subject, a.subject);
      assert.deepEqual(neutral.handle('DELETE', lab, id), result);
      const next = { ...packet, turn_id: 'cancel-example' };
      assert.equal(neutral.handle('PUT', lab, next.turn_id, next).status, 202);
      neutral.handle('DELETE', lab, next.turn_id);
      neutral.complete(next.turn_id);
      assert.equal(neutral.handle('GET', lab, next.turn_id).body?.status, 'cancelled');
    });

    await t.test('evidence pagination keeps its invoice boundary', async () => {
      for (let n = 0; n < 20; n++) {
        await store.ingest(connector, { ...invoice('org-a', 18200), native_id: `followup-${n}` });
      }
      const url = '/api/v1/evidence';
      const first = await reader.inject({ url, query: a.subject });
      assert.equal(first.statusCode, 200);
      const page = first.json();
      assert.equal(page.observations.length, 20);
      assert.equal(page.observations[0].ref, a.ref);
      const second = await reader.inject({ url, query: { ...a.subject, after: page.next_after } });
      assert.equal(second.statusCode, 200);
      assert.equal(second.json().observations.length, 1);
      assert.equal(second.json().next_after, null);
      assert.ok(page.observations.every((row: Observation) => row.ref !== second.json().observations[0].ref));
      assert.equal((await reader.inject({ url, query: { ...b.subject, after: page.next_after } })).statusCode, 404);
    });
  } finally {
    await Promise.all([api.close(), reader.close(), outsider.close(), noMembership.close(), nonOwner.close()]);
  }
}));
