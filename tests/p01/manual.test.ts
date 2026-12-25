import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { ExampleDefender, samplePacket } from '../../packages/contracts/fixture.js';
import { CaseDecisionConflict, CaseExistsConflict, CaseOpenConflict, CaseRead, CaseRevisionConflict, CaseSnapshot,
  TurnDocument, type Observation } from '../../packages/contracts/v1.js';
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
      const requestConflict = await api.inject(open(b.ref, 'case-a'));
      assert.equal(requestConflict.statusCode, 409);
      assert.ok(Value.Check(CaseOpenConflict, requestConflict.json()));
      assert.deepEqual(requestConflict.json(), { error: 'request_conflict' });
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

    await t.test('one case per stored record under simultaneous opens; replay and existing histories preserved', async () => {
      assert.equal((await outsider.inject(open(other.ref, 'other-lab-open'))).statusCode, 201);

      const resolvedCase = await pool.query<{ case_id: string }>(
        'SELECT case_id::text AS case_id FROM cases WHERE lab_id=$1 AND evidence_ref=$2::uuid',
        ['copperline', a.ref]);
      assert.equal(resolvedCase.rowCount, 1);
      const existingCaseUrl = `/api/v1/cases/${resolvedCase.rows[0].case_id}`;
      const before = (await reader.inject(existingCaseUrl)).json();
      assert.equal(before.case.status, 'resolved');
      const reopenResolved = await api.inject(open(a.ref, 'reopen-resolved-a'));
      assert.equal(reopenResolved.statusCode, 409);
      assert.ok(Value.Check(CaseExistsConflict, reopenResolved.json()));
      assert.deepEqual(reopenResolved.json(), { error: 'case_exists_for_evidence', current: before.case });
      assert.deepEqual((await reader.inject(existingCaseUrl)).json(), before);

      const raceRecord = (n: number) => ({
        ...invoice('org-a', 44000 + n),
        native_id: `race-record-${n}`,
        subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'RACE-0042' },
      });
      for (let n = 0; n < 4; n++) {
        const observation = await store.ingest(connector, raceRecord(n));
        const requestA = `race-analyst-${n}`;
        const requestB = `race-admin-${n}`;
        const [first, second] = await Promise.all([
          api.inject(open(observation.ref, requestA)),
          nonOwner.inject(open(observation.ref, requestB)),
        ]);
        assert.deepEqual([first.statusCode, second.statusCode].sort(), [201, 409]);
        const winner = first.statusCode === 201 ? first : second;
        const loser = first.statusCode === 201 ? second : first;
        const winnerApp = first.statusCode === 201 ? api : nonOwner;
        const otherApp = first.statusCode === 201 ? nonOwner : api;
        const winnerRequest = first.statusCode === 201 ? requestA : requestB;
        const winnerPrincipal = first.statusCode === 201 ? 'analyst' : 'admin';
        const loserPrincipal = first.statusCode === 201 ? 'admin' : 'analyst';
        const loserRequest = first.statusCode === 201 ? requestB : requestA;
        assert.ok(Value.Check(CaseSnapshot, winner.json()));
        const created = winner.json<CaseSnapshot>();
        assert.equal(created.owner, winnerPrincipal);
        assert.deepEqual(created.evidence_refs, [observation.ref]);
        assert.ok(Value.Check(CaseExistsConflict, loser.json()));
        assert.deepEqual(loser.json(), { error: 'case_exists_for_evidence', current: created });

        const caseRows = await pool.query<{ case_id: string; owner: string }>(
          'SELECT case_id::text AS case_id, owner FROM cases WHERE lab_id=$1 AND evidence_ref=$2::uuid',
          ['copperline', observation.ref]);
        assert.deepEqual(caseRows.rows, [{ case_id: created.case_id, owner: winnerPrincipal }]);
        const changes = await pool.query<{ principal_id: string; request_id: string }>(
          'SELECT principal_id, request_id FROM case_changes WHERE lab_id=$1 AND case_id=$2::uuid',
          ['copperline', created.case_id]);
        assert.deepEqual(changes.rows, [{ principal_id: winnerPrincipal, request_id: winnerRequest }]);
        const loserReceipt = await pool.query(
          'SELECT 1 FROM case_changes WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3',
          ['copperline', loserPrincipal, loserRequest]);
        assert.equal(loserReceipt.rowCount, 0);

        const replay = await winnerApp.inject(open(observation.ref, winnerRequest));
        assert.equal(replay.statusCode, 201);
        assert.deepEqual(replay.json(), created);
        const afterReplay = await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1 AND evidence_ref=$2::uuid',
          ['copperline', observation.ref]);
        assert.equal(afterReplay.rows[0].n, 1);

        const sequential = await otherApp.inject(open(observation.ref, `race-late-${n}`));
        assert.equal(sequential.statusCode, 409);
        assert.ok(Value.Check(CaseExistsConflict, sequential.json()));
        assert.deepEqual(sequential.json(), { error: 'case_exists_for_evidence', current: created });

        if (n === 0) {
          const resolveUrl = `/api/v1/cases/${created.case_id}/changes`;
          const resolved = await winnerApp.inject({
            method: 'POST', url: resolveUrl,
            payload: {
              v: '1.0', kind: 'resolve', request_id: `race-resolve-${n}`, expected_revision: 0,
              disposition: 'routine_dispute', reason: 'The billing desk recorded a routine dispute.',
            },
          });
          assert.equal(resolved.statusCode, 200);
          const closed = resolved.json<CaseSnapshot>();
          assert.equal(closed.status, 'resolved');
          assert.equal(closed.revision, 1);
          assert.deepEqual(closed.evidence_refs, [observation.ref]);
          const lateOpen = await otherApp.inject(open(observation.ref, `race-after-resolve-${n}`));
          assert.equal(lateOpen.statusCode, 409);
          assert.ok(Value.Check(CaseExistsConflict, lateOpen.json()));
          assert.deepEqual(lateOpen.json(), { error: 'case_exists_for_evidence', current: closed });
          const history = (await reader.inject(`/api/v1/cases/${created.case_id}`)).json();
          assert.deepEqual(history.case, closed);
          assert.deepEqual(history.changes.map((row: { revision: number }) => row.revision), [0, 1]);
          assert.equal(history.changes[0].principal_id, winnerPrincipal);
          assert.equal(history.changes[1].principal_id, winnerPrincipal);
          const replayAfterResolve = await winnerApp.inject(open(observation.ref, winnerRequest));
          assert.equal(replayAfterResolve.statusCode, 201);
          assert.deepEqual(replayAfterResolve.json(), created);
        }
      }
      assert.deepEqual((await reader.inject(existingCaseUrl)).json(), before);
    });

    await t.test('attach links an exact stored observation to an open case with revision, request ID and audit', async () => {
      const { rows: [caseB] } = await pool.query<{ case_id: string }>(
        `SELECT case_id::text AS case_id FROM cases WHERE lab_id='copperline' AND org_id='org-b'`);
      const { rows: [originalB] } = await pool.query<{ ref: string }>(
        `SELECT ref::text AS ref FROM observations WHERE lab_id='copperline' AND org_id='org-b' AND native_id='ticket-42'`);
      const { rows: [followup0] } = await pool.query<{ ref: string }>(
        `SELECT ref::text AS ref FROM observations WHERE lab_id='copperline' AND native_id='followup-0'`);
      const { rows: [followup1] } = await pool.query<{ ref: string }>(
        `SELECT ref::text AS ref FROM observations WHERE lab_id='copperline' AND native_id='followup-1'`);
      assert.ok(caseB && originalB && followup0 && followup1);
      const url = `/api/v1/cases/${caseB.case_id}/changes`;
      const admin = manualApi(store, { labId: 'copperline', principalId: 'admin' });
      try {
        const attachOne = {
          v: '1.0', request_id: 'attach-p01-1', expected_revision: 0, kind: 'attach',
          evidence_ref: followup0.ref, note: 'Second billing ticket for the same invoice.',
        };
        for (const [client, status, error] of [
          [reader, 403, 'membership_required'], [noMembership, 403, 'membership_required'],
          [outsider, 404, 'case_not_found'],
        ] as const) {
          const denied = await client.inject({ method: 'POST', url, payload: attachOne });
          assert.equal(denied.statusCode, status);
          assert.deepEqual(denied.json(), { error });
        }
        assert.equal((await api.inject({
          method: 'POST', url, payload: { ...attachOne, note: '   ' },
        })).statusCode, 422);
        assert.equal((await api.inject({
          method: 'POST', url, payload: { ...attachOne, expected_revision: '0' },
        })).statusCode, 422);
        const duplicateOriginal = await admin.inject({ method: 'POST', url, payload: {
          v: '1.0', request_id: 'attach-p01-orig', expected_revision: 0, kind: 'attach', evidence_ref: originalB.ref,
        } });
        assert.equal(duplicateOriginal.statusCode, 409);
        assert.deepEqual(duplicateOriginal.json(), { error: 'evidence_already_attached' });
        const missing = await admin.inject({ method: 'POST', url, payload: {
          v: '1.0', request_id: 'attach-p01-missing', expected_revision: 0, kind: 'attach',
          evidence_ref: '00000000-0000-4000-8000-000000000000',
        } });
        assert.equal(missing.statusCode, 404);
        assert.deepEqual(missing.json(), { error: 'observation_not_found' });

        const observationBefore = (await reader.inject(`/api/v1/observations/${followup0.ref}`)).body;
        const first = await admin.inject({ method: 'POST', url, payload: attachOne });
        assert.equal(first.statusCode, 200, first.body);
        const snapshotOne = first.json<CaseSnapshot>();
        assert.equal(snapshotOne.revision, 1);
        assert.equal(snapshotOne.owner, 'analyst');
        assert.deepEqual(snapshotOne.scope, b.subject);
        assert.deepEqual(snapshotOne.evidence_refs, [originalB.ref, followup0.ref]);
        assert.deepEqual((await admin.inject({ method: 'POST', url, payload: attachOne })).json(), snapshotOne);
        const conflict = await admin.inject({
          method: 'POST', url, payload: { ...attachOne, note: 'Changed note.' },
        });
        assert.equal(conflict.statusCode, 409);
        assert.deepEqual(conflict.json(), { error: 'request_conflict' });
        const stale = await admin.inject({ method: 'POST', url, payload: {
          v: '1.0', request_id: 'attach-p01-stale', expected_revision: 0, kind: 'attach', evidence_ref: followup1.ref,
        } });
        assert.equal(stale.statusCode, 409);
        assert.ok(Value.Check(CaseRevisionConflict, stale.json()));
        assert.deepEqual(stale.json(), { error: 'case_revision_conflict', current: snapshotOne });

        const read = await reader.inject(`/api/v1/cases/${caseB.case_id}`);
        assert.equal(read.statusCode, 200);
        assert.ok(Value.Check(CaseRead, read.json()));
        const view = read.json<{
          case: CaseSnapshot;
          changes: Array<{ revision: number; principal_id: string; change: { target: string | null; input: Record<string, unknown> } }>;
        }>();
        assert.deepEqual(view.case, snapshotOne);
        assert.deepEqual(view.changes.map((row) => row.revision), [0, 1]);
        assert.equal(view.changes[1]?.principal_id, 'admin');
        assert.deepEqual(view.changes[1]?.change, { target: caseB.case_id, input: attachOne });
        assert.equal((await reader.inject(`/api/v1/observations/${followup0.ref}`)).body, observationBefore);

        const second = await admin.inject({ method: 'POST', url, payload: {
          v: '1.0', request_id: 'attach-p01-2', expected_revision: 1, kind: 'attach', evidence_ref: followup1.ref,
        } });
        assert.equal(second.statusCode, 200, second.body);
        assert.deepEqual(second.json<CaseSnapshot>().evidence_refs, [originalB.ref, followup0.ref, followup1.ref]);
        const resolved = await api.inject({ method: 'POST', url, payload: {
          v: '1.0', request_id: 'attach-p01-resolve', expected_revision: 2, kind: 'resolve',
          disposition: 'routine_dispute', reason: 'Closed with all three linked records.',
        } });
        assert.equal(resolved.statusCode, 200, resolved.body);
        assert.equal(resolved.json<CaseSnapshot>().status, 'resolved');
        assert.deepEqual(resolved.json<CaseSnapshot>().evidence_refs, [originalB.ref, followup0.ref, followup1.ref]);
      } finally {
        await admin.close();
      }
    });

    await t.test('attached records count as existing cases for simultaneous and later opens', async () => {
      const admin = manualApi(store, { labId: 'copperline', principalId: 'admin' });
      try {
        const original = await store.ingest(connector, {
          ...invoice('org-a', 55000), native_id: 'attach-unique-orig-1',
          subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-ATTACH-UNIQUE-1' },
        });
        const attachedRef = await store.ingest(connector, {
          ...invoice('org-a', 55001), native_id: 'attach-unique-attached-1',
          subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-ATTACH-UNIQUE-1' },
        });
        const opened = await api.inject(open(original.ref, 'attach-unique-open'));
        assert.equal(opened.statusCode, 201, opened.body);
        const base = opened.json<CaseSnapshot>();
        const attachBody = {
          v: '1.0' as const, request_id: 'attach-unique-attach', expected_revision: 0,
          kind: 'attach' as const, evidence_ref: attachedRef.ref,
          note: 'Same invoice, attached for the duplicate check.',
        };
        const attachUrl = `/api/v1/cases/${base.case_id}/changes`;
        const attached = await admin.inject({ method: 'POST', url: attachUrl, payload: attachBody });
        assert.equal(attached.statusCode, 200, attached.body);
        const withAttached = attached.json<CaseSnapshot>();
        assert.deepEqual(withAttached.evidence_refs, [original.ref, attachedRef.ref]);
        assert.deepEqual((await admin.inject({
          method: 'POST', url: attachUrl, payload: attachBody,
        })).json(), withAttached);
        assert.deepEqual((await admin.inject({
          method: 'POST', url: attachUrl, payload: { ...attachBody, note: 'Changed note.' },
        })).json(), { error: 'request_conflict' });
        assert.deepEqual((await admin.inject({
          method: 'POST', url: attachUrl,
          payload: {
            ...attachBody, request_id: 'attach-unique-orig-dup', evidence_ref: original.ref,
            expected_revision: withAttached.revision,
          },
        })).json(), { error: 'evidence_already_attached' });
        assert.deepEqual((await admin.inject({
          method: 'POST', url: attachUrl,
          payload: {
            ...attachBody, request_id: 'attach-unique-attached-dup',
            expected_revision: withAttached.revision,
          },
        })).json(), { error: 'evidence_already_attached' });

        const count = async (table: 'cases' | 'case_changes') =>
          (await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM ${table} WHERE lab_id=$1`, ['copperline'])).rows[0]!.n;
        const casesBefore = await count('cases');
        const changesBefore = await count('case_changes');

        const [first, second] = await Promise.all([
          api.inject(open(attachedRef.ref, 'attach-unique-open-1')),
          admin.inject(open(attachedRef.ref, 'attach-unique-open-2')),
        ]);
        for (const response of [first, second]) {
          assert.equal(response.statusCode, 409, response.body);
          assert.ok(Value.Check(CaseExistsConflict, response.json()));
          assert.deepEqual(response.json(), { error: 'case_exists_for_evidence', current: withAttached });
        }
        const later = await api.inject(open(attachedRef.ref, 'attach-unique-open-late'));
        assert.equal(later.statusCode, 409);
        assert.deepEqual(later.json(), { error: 'case_exists_for_evidence', current: withAttached });
        assert.equal(await count('cases'), casesBefore);
        assert.equal(await count('case_changes'), changesBefore);
        assert.equal((await pool.query(
          'SELECT 1 FROM case_changes WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3',
          ['copperline', 'analyst', 'attach-unique-open-1'])).rowCount, 0);

        const resolved = await api.inject({
          method: 'POST', url: attachUrl, payload: {
            v: '1.0', request_id: 'attach-unique-resolve', expected_revision: 1, kind: 'resolve',
            disposition: 'routine_dispute', reason: 'Closed to check attach-aware uniqueness.',
          },
        });
        assert.equal(resolved.statusCode, 200, resolved.body);
        const closed = resolved.json<CaseSnapshot>();
        assert.equal(closed.status, 'resolved');
        assert.deepEqual(closed.evidence_refs, [original.ref, attachedRef.ref]);
        const afterResolve = await admin.inject(open(attachedRef.ref, 'attach-unique-open-after-resolve'));
        assert.equal(afterResolve.statusCode, 409);
        assert.ok(Value.Check(CaseExistsConflict, afterResolve.json()));
        assert.deepEqual(afterResolve.json(), { error: 'case_exists_for_evidence', current: closed });
        assert.deepEqual((await reader.inject(`/api/v1/cases/${base.case_id}`)).json().case, closed);
        assert.deepEqual((await admin.inject({
          method: 'POST', url: attachUrl, payload: attachBody,
        })).json(), withAttached);
      } finally {
        await admin.close();
      }
    });
  } finally {
    await Promise.all([api.close(), reader.close(), outsider.close(), noMembership.close(), nonOwner.close()]);
  }
}));
