import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import {
  CaseLinkClaim, CaseLinksRead, type CaseLinkView,
} from '../../packages/contracts/p06.js';
import { CaseRead, type CaseSnapshot, type Observation } from '../../packages/contracts/v1.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { CaseLinks } from '../../packages/p06/links.js';

type Client = ReturnType<typeof manualApi>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function clock(start = '2026-12-22T12:00:00.000Z') {
  let next = Date.parse(start);
  return () => new Date(next++).toISOString();
}

test('P06 read-only cross-case links: sourced edge, refused older record and unresolved missing source', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 },
        { version: 10 }, { version: 11 }, { version: 18 }, { version: 19 }, { version: 20 }, { version: 21 },
        { version: 22 }, { version: 23 }, { version: 24 }, { version: 25 }]);
    // Known authorized source instance with no delivered record yet.
    const links = new CaseLinks({ pool, now: clock() });
    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1], withLinks = true) => {
      const client = manualApi(store, actor, undefined, withLinks ? links : undefined);
      clients.push(client);
      return client;
    };
    const api = open(operator);
    const reader = open(viewer);
    const outsider = open({ labId: 'other-lab', principalId: 'outsider' });
    const noMember = open({ labId: 'copperline', principalId: 'outsider' });
    const noLinksApi = open(operator, false);

    try {
      const obsA = await store.ingest(connector, invoice('org-a', 18200));
      const obsB = await store.ingest(connector, {
        ...invoice('org-a', 18200), native_id: 'ticket-43', occurred_at: '2026-12-19T09:05:00Z',
      });
      const obsOlder = await store.ingest(connector, {
        ...invoice('org-a', 27600),
        subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-0042-OLD' },
        native_id: 'ticket-older-job', occurred_at: '2026-12-18T09:00:00Z',
      });
      const openCase = async (evidence_ref: string, request_id: string) =>
        call<CaseSnapshot>(api, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id, evidence_ref },
        }, 201);
      const caseA = await openCase(obsA.ref, 'links-open-a');
      const caseB = await openCase(obsB.ref, 'links-open-b');
      const caseOlder = await openCase(obsOlder.ref, 'links-open-older');

      const caseARead = await call<CaseRead>(reader, `/api/v1/cases/${caseA.case_id}`, 200);
      const caseBRead = await call<CaseRead>(reader, `/api/v1/cases/${caseB.case_id}`, 200);
      const olderRead = await call<CaseRead>(reader, `/api/v1/cases/${caseOlder.case_id}`, 200);
      assert.deepEqual(caseARead.case, caseA);
      assert.deepEqual(caseBRead.case, caseB);
      assert.deepEqual(olderRead.case, caseOlder);
      assert.deepEqual(caseARead.changes.map((entry) => entry.revision), [0]);
      assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obsA.ref}`, 200), obsA);
      assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obsB.ref}`, 200), obsB);
      assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obsOlder.ref}`, 200), obsOlder);

      await t.test('local provenance intake validates, replays and keeps viewer/tenant boundaries', async () => {
        const input = {
          v: '1.0' as const, request_id: 'link-claim-sourced', from_case_id: caseA.case_id,
          relation: 'same_business_object' as const,
          candidate: { kind: 'case' as const, case_id: caseB.case_id },
          source_refs: [obsA.ref, obsB.ref],
        };
        const claim = await links.recordClaim(operator, input);
        assert.ok(Value.Check(CaseLinkClaim, claim));
        assert.match(claim.link_id, /^link-[0-9a-f-]{36}$/);
        assert.equal(claim.recorded_by, 'analyst');
        assert.equal(claim.recorded_at, '2026-12-22T12:00:00.000Z');
        assert.deepEqual(await links.recordClaim(operator, input), claim);
        await assert.rejects(links.recordClaim(operator, { ...input, source_refs: [obsA.ref] }),
          { status: 409, code: 'request_conflict' });
        await assert.rejects(links.recordClaim(viewer, input), { status: 403, code: 'membership_required' });
        await assert.rejects(links.recordClaim({ labId: 'copperline', principalId: 'outsider' }, input),
          { status: 403, code: 'membership_required' });
        await assert.rejects(links.recordClaim({ labId: 'other-lab', principalId: 'outsider' }, input),
          { status: 404, code: 'case_not_found' });
        await assert.rejects(links.recordClaim(operator, { ...input, request_id: 'link-invalid', extra: true }),
          { status: 422, code: 'invalid_case_link_claim' });
        await assert.rejects(links.recordClaim(operator, { ...input, request_id: 'link-self',
          candidate: { kind: 'case', case_id: caseA.case_id } }),
        { status: 422, code: 'invalid_case_link_claim' });
        await assert.rejects(links.recordClaim(operator, { ...input, request_id: 'link-missing-case',
          from_case_id: '00000000-0000-0000-0000-000000000000' }), { status: 404, code: 'case_not_found' });
        await links.recordClaim(operator, {
          v: '1.0', request_id: 'link-claim-older-job', from_case_id: caseA.case_id,
          relation: 'same_business_object',
          candidate: { kind: 'case', case_id: caseOlder.case_id },
          source_refs: [obsA.ref, obsOlder.ref],
        });
        await links.recordClaim(operator, {
          v: '1.0', request_id: 'link-claim-missing-source', from_case_id: caseA.case_id,
          relation: 'same_business_object',
          candidate: { kind: 'source_record', org_id: 'org-a', source: 'billing', native_id: 'ticket-77' },
          source_refs: [obsA.ref],
        });
        await links.recordClaim(operator, {
          v: '1.0', request_id: 'link-claim-missing-ref', from_case_id: caseA.case_id,
          relation: 'same_business_object',
          candidate: { kind: 'case', case_id: caseB.case_id },
          source_refs: [obsA.ref, 'obs-missing-ref'],
        });
        assert.equal((await pool.query('SELECT 1 FROM p06_case_link_claims WHERE lab_id=$1',
          ['copperline'])).rowCount, 4);
        await assert.rejects(pool.query(`UPDATE p06_case_link_claims SET claim='{}'::jsonb
          WHERE lab_id=$1 AND link_id=$2`, ['copperline', claim.link_id]), /immutable/);
        await assert.rejects(pool.query('DELETE FROM p06_case_link_claims WHERE lab_id=$1 AND link_id=$2',
          ['copperline', claim.link_id]), /immutable/);
      });

      await t.test('resolves a sourced edge across cases and keeps source refs inspectable both ways', async () => {
        const view = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseA.case_id}/links`, 200);
        assert.ok(Value.Check(CaseLinksRead, view));
        assert.equal(view.case_id, caseA.case_id);
        assert.equal(view.links.length, 4);
        const sourced = view.links.find((link) => link.reason === 'same_business_object');
        assert.ok(sourced);
        const expected: CaseLinkView = {
          link_id: sourced.link_id, relation: 'same_business_object', state: 'established',
          reason: 'same_business_object', from_case_id: caseA.case_id,
          candidate: { kind: 'case', case_id: caseB.case_id }, linked_case_id: caseB.case_id,
          source_refs: [obsA.ref, obsB.ref], missing_refs: [],
          recorded_by: 'analyst', recorded_at: '2026-12-22T12:00:00.000Z',
        };
        assert.deepEqual(sourced, expected);
        assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${sourced.source_refs[0]}`, 200), obsA);
        assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${sourced.source_refs[1]}`, 200), obsB);

        // The same join is visible from the linked case and returns to the original case unchanged.
        const reciprocal = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseB.case_id}/links`, 200);
        assert.ok(Value.Check(CaseLinksRead, reciprocal));
        assert.equal(reciprocal.links.length, 1);
        assert.deepEqual(reciprocal.links[0], {
          ...expected, candidate: { kind: 'case', case_id: caseB.case_id },
          linked_case_id: caseA.case_id,
        });
        const afterReturn = await call<CaseRead>(reader, `/api/v1/cases/${caseA.case_id}`, 200);
        assert.deepEqual(afterReturn, caseARead);
        const afterReturnB = await call<CaseRead>(reader, `/api/v1/cases/${caseB.case_id}`, 200);
        assert.deepEqual(afterReturnB, caseBRead);
      });

      await t.test('refuses the older record sharing only the invoice number and leaves the missing source unresolved', async () => {
        const view = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseA.case_id}/links`, 200);
        const refused = view.links.find((link) => link.reason === 'invoice_number_not_identity');
        assert.ok(refused);
        assert.equal(refused.state, 'refused');
        assert.equal(refused.linked_case_id, null);
        assert.deepEqual(refused.candidate, { kind: 'case', case_id: caseOlder.case_id });
        assert.deepEqual(refused.source_refs, [obsA.ref, obsOlder.ref]);
        assert.deepEqual(refused.missing_refs, []);
        assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obsOlder.ref}`, 200), obsOlder);

        const unresolved = view.links.find((link) => link.reason === 'source_record_missing');
        assert.ok(unresolved);
        assert.equal(unresolved.state, 'unresolved');
        assert.equal(unresolved.linked_case_id, null);
        assert.deepEqual(unresolved.candidate, {
          kind: 'source_record', org_id: 'org-a', source: 'billing', native_id: 'ticket-77',
        });
        assert.deepEqual(unresolved.source_refs, [obsA.ref]);
        assert.deepEqual(unresolved.missing_refs, []);
        assert.equal((await pool.query(
          `SELECT count(*)::int AS n FROM observations
           WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_id=$4`,
          ['copperline', 'org-a', 'billing', 'ticket-77'])).rows[0].n, 0);

        const missingRef = view.links.find((link) => link.reason === 'source_ref_missing');
        assert.ok(missingRef);
        assert.equal(missingRef.state, 'unresolved');
        assert.equal(missingRef.linked_case_id, null);
        assert.deepEqual(missingRef.source_refs, [obsA.ref]);
        assert.deepEqual(missingRef.missing_refs, ['obs-missing-ref']);

        // The refused older case and the missing sources are not joined back to the original case.
        const olderLinks = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseOlder.case_id}/links`, 200);
        assert.deepEqual(olderLinks, { v: '1.0', case_id: caseOlder.case_id, links: [] });
        const olderAfter = await call<CaseRead>(reader, `/api/v1/cases/${caseOlder.case_id}`, 200);
        assert.deepEqual(olderAfter, olderRead);
        assert.equal((await pool.query(
          `SELECT count(*)::int AS n FROM cases WHERE lab_id=$1 AND evidence_ref=$2::uuid`,
          ['copperline', obsA.ref])).rows[0].n, 1);
      });

      await t.test('read-only case link view checks membership, adds no HTTP mutation and changes no persisted record', async () => {
        const before = {
          cases: (await pool.query(`SELECT case_id::text AS case_id, revision, status, owner,
            evidence_ref::text AS evidence_ref FROM cases WHERE lab_id=$1 ORDER BY case_id`,
          ['copperline'])).rows,
          changes: (await pool.query(
            'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', ['copperline'])).rows[0].n,
          observations: (await pool.query(
            'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1', ['copperline'])).rows[0].n,
          claims: (await pool.query(
            'SELECT count(*)::int AS n FROM p06_case_link_claims WHERE lab_id=$1', ['copperline'])).rows[0].n,
        };
        for (const client of [api, reader]) {
          const view = await call<CaseLinksRead>(client, `/api/v1/cases/${caseA.case_id}/links`, 200);
          assert.ok(Value.Check(CaseLinksRead, view));
          assert.equal(view.links.length, 4);
        }
        assert.equal((await noMember.inject(`/api/v1/cases/${caseA.case_id}/links`)).statusCode, 403);
        assert.equal((await outsider.inject(`/api/v1/cases/${caseA.case_id}/links`)).statusCode, 404);
        assert.equal((await reader.inject('/api/v1/cases/case-unseen/links')).statusCode, 404);
        assert.equal((await reader.inject('/api/v1/cases/00000000-0000-0000-0000-000000000000/links')).statusCode, 404);
        const unavailable = await noLinksApi.inject(`/api/v1/cases/${caseA.case_id}/links`);
        assert.equal(unavailable.statusCode, 503, unavailable.body);
        assert.deepEqual(unavailable.json(), { error: 'links_unavailable' });
        for (const method of ['POST', 'PUT', 'DELETE'] as const) {
          const reply = await api.inject({ method, url: `/api/v1/cases/${caseA.case_id}/links`, payload: {} });
          assert.equal(reply.statusCode, 404, reply.body);
        }

        const after = {
          cases: (await pool.query(`SELECT case_id::text AS case_id, revision, status, owner,
            evidence_ref::text AS evidence_ref FROM cases WHERE lab_id=$1 ORDER BY case_id`,
          ['copperline'])).rows,
          changes: (await pool.query(
            'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', ['copperline'])).rows[0].n,
          observations: (await pool.query(
            'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1', ['copperline'])).rows[0].n,
          claims: (await pool.query(
            'SELECT count(*)::int AS n FROM p06_case_link_claims WHERE lab_id=$1', ['copperline'])).rows[0].n,
        };
        assert.deepEqual(after, before);
        assert.equal(after.changes, 3);
        assert.equal(after.observations, 3);
        assert.equal(after.claims, 4);
        assert.deepEqual(await call<CaseRead>(reader, `/api/v1/cases/${caseA.case_id}`, 200), caseARead);
        assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obsA.ref}`, 200), obsA);
      });

      await t.test('a stored unresolved source candidate resolves once its source record and case arrive', async () => {
        const obs77 = await store.ingest(connector, {
          ...invoice('org-a', 18200), native_id: 'ticket-77', occurred_at: '2026-12-20T09:00:00Z',
        });
        const case77 = await call<CaseSnapshot>(api, {
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: 'links-open-77', evidence_ref: obs77.ref },
        }, 201);
        const view = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseA.case_id}/links`, 200);
        const resolved = view.links.find((link) =>
          link.candidate.kind === 'source_record' && link.candidate.native_id === 'ticket-77');
        assert.ok(resolved);
        assert.equal(resolved.state, 'established');
        assert.equal(resolved.reason, 'same_business_object');
        assert.equal(resolved.linked_case_id, case77.case_id);
        assert.deepEqual(resolved.source_refs, [obsA.ref, obs77.ref]);
        assert.deepEqual(resolved.missing_refs, []);
        assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obs77.ref}`, 200), obs77);

        const reciprocal = await call<CaseLinksRead>(reader, `/api/v1/cases/${case77.case_id}/links`, 200);
        assert.equal(reciprocal.links.length, 1);
        assert.equal(reciprocal.links[0].linked_case_id, caseA.case_id);
        const original = await call<CaseRead>(reader, `/api/v1/cases/${caseA.case_id}`, 200);
        assert.deepEqual(original.case, caseA);
      });
      await t.test('source-record aliases cannot self-link and historical attribution survives offboarding', async () => {
        const recorder = { labId: 'copperline', principalId: 'link-recorder' };
        await pool.query("INSERT INTO memberships (lab_id, principal_id, role) VALUES ($1,$2,'operator')",
          [recorder.labId, recorder.principalId]);
        const input = {
          v: '1.0', request_id: 'link-alias-self', from_case_id: caseA.case_id,
          relation: 'same_business_object',
          candidate: { kind: 'source_record', org_id: obsA.subject.org_id, source: obsA.subject.source, native_id: obsA.native_id },
          source_refs: [obsA.ref],
        };
        const claim = await links.recordClaim(recorder, input);
        await pool.query('DELETE FROM memberships WHERE lab_id=$1 AND principal_id=$2',
          [recorder.labId, recorder.principalId]);
        await assert.rejects(links.recordClaim(recorder, input), { status: 403, code: 'membership_required' });
        const view = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseA.case_id}/links`, 200);
        const refused = view.links.find((link) => link.link_id === claim.link_id);
        assert.ok(refused);
        assert.equal(refused.state, 'refused');
        assert.equal(refused.reason, 'same_case');
        assert.equal(refused.linked_case_id, null);
        assert.equal(refused.recorded_by, recorder.principalId);
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
