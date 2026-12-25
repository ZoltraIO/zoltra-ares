import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import {
  CaseDecisionConflict, CaseExistsConflict, CaseRead, CaseRevisionConflict, CaseSnapshot, Observation, SourceRecord,
  type CaseSnapshot as CaseSnapshotView,
} from '../../packages/contracts/v1.js';
import { TakeoverView, type TakeoverInput } from '../../packages/contracts/p10.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-case-attach-test-session-secret-at-least-thirty-two-bytes';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;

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

function disputeRecord(nativeId: string, invoiceId: string, occurredAt = '2026-12-20T08:00:00.000Z'): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: occurredAt,
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: 18200, currency: 'USD' },
  };
}

type HostedChange = {
  revision: number; principal_id: string; principal_label: string;
  recorded_at: string; change: { target: string | null; input: Record<string, unknown> };
};
type HostedCaseRead = {
  v: string; case: CaseSnapshotView; owner_display_name: string;
  labels: Record<string, string>; changes: HostedChange[];
};

type AttachBody = {
  v: '1.0'; request_id: string; expected_revision: number; kind: 'attach';
  evidence_ref: string; note?: string;
};

test('P16B hosted case attach: exact stored observation joins an open case with revision, request ID and audit', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const rinaUser: VerifiedZoltraUser = {
        subject: 'zoltra-attach-1', email: 'rina.attach@zoltra.test', email_verified: true,
        givenName: 'Rina', familyName: 'Kowalski',
      };
      const daraUser: VerifiedZoltraUser = {
        subject: 'zoltra-attach-2', email: 'dara.attach@zoltra.test', email_verified: true,
        givenName: 'Dara', familyName: 'Okafor',
      };
      const veraUser: VerifiedZoltraUser = {
        subject: 'zoltra-attach-3', email: 'vera.attach@zoltra.test', email_verified: true,
        givenName: 'Vera', familyName: 'Lane',
      };
      const rina = await signIn(hosted, provider, rinaUser);
      const dara = await signIn(hosted, provider, daraUser);
      const vera = await signIn(hosted, provider, veraUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const rinaMe = await meOf(rina);
      const daraMe = await meOf(dara);
      const veraMe = await meOf(vera);
      assert.equal(rinaMe.role, 'operator');
      assert.equal(daraMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, veraMe.principal_id]);
      await pool.query(`
        INSERT INTO identity_bindings (subject,email,principal_id,lab_id)
        VALUES ('zoltra-attach-owner','owner.attach@zoltra.test','admin',$1)`, [HOSTED_LAB]);
      const ownerCookie = await signIn(hosted, provider, {
        subject: 'zoltra-attach-owner', email: 'owner.attach@zoltra.test', email_verified: true,
        givenName: 'Owen', familyName: 'Owner',
      });
      const ownerMe = await meOf(ownerCookie);
      assert.equal(ownerMe.role, 'owner');

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });
      const readCase = async (cookie: string | undefined, caseId: string): Promise<HostedCaseRead> => {
        const response = await get(`/api/v1/cases/${caseId}`, cookie);
        assert.equal(response.statusCode, 200, response.body);
        const body = response.json<HostedCaseRead>();
        assert.ok(Value.Check(CaseSnapshot, body.case));
        const contractView = {
          v: body.v,
          case: body.case,
          changes: body.changes.map((change) => ({
            revision: change.revision, principal_id: change.principal_id,
            recorded_at: change.recorded_at, change: change.change,
          })),
        };
        assert.ok(Value.Check(CaseRead, contractView), `case read contract: ${JSON.stringify(contractView)}`);
        return body;
      };
      const attach = (cookie: string | null, caseId: string, payload: AttachBody) =>
        post(`/api/v1/cases/${caseId}/changes`, cookie, payload);

      // Fictional lab records: one original observation, two attach candidates,
      // one stale candidate, and one observation and case in another lab.
      const original = await store.ingest(connector, disputeRecord('attach-orig-1', 'INV-ATTACH-A'));
      const sameSubject = await store.ingest(connector, disputeRecord('attach-same-1', 'INV-ATTACH-A'));
      const otherSubject = await store.ingest(connector, disputeRecord('attach-other-1', 'INV-ATTACH-B'));
      const staleCandidate = await store.ingest(connector, disputeRecord('attach-stale-1', 'INV-ATTACH-A'));
      const otherLabObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' }, disputeRecord('other-lab-1', 'INV-OTHERLAB'));
      const otherLabCase = await store.changeCase(
        { labId: 'other-lab', principalId: 'outsider' },
        { v: '1.0', request_id: 'other-lab-open-1', evidence_ref: otherLabObs.ref });
      const missingRef = randomUUID();
      const closedCase = await store.changeCase(
        { labId: HOSTED_LAB, principalId: 'analyst' },
        { v: '1.0', request_id: 'attach-closed-open', evidence_ref: staleCandidate.ref });
      const closed = await store.changeCase(
        { labId: HOSTED_LAB, principalId: 'analyst' },
        {
          v: '1.0', request_id: 'attach-closed-resolve', expected_revision: 0, kind: 'resolve',
          disposition: 'routine_dispute', reason: 'Closed before any attachment.',
        }, closedCase.case_id);
      assert.equal(closed.status, 'resolved');

      const originalRaw = (await get(`/api/v1/observations/${original.ref}`, dara)).body;
      const sameRaw = (await get(`/api/v1/observations/${sameSubject.ref}`, dara)).body;
      assert.ok(Value.Check(Observation, JSON.parse(originalRaw)));
      assert.ok(Value.Check(Observation, JSON.parse(sameRaw)));

      const opened = await post('/api/v1/cases', rina, {
        v: '1.0', request_id: 'attach-open-1', evidence_ref: original.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const initial = opened.json<CaseSnapshotView>();
      assert.deepEqual(initial.evidence_refs, [original.ref]);
      assert.equal(initial.revision, 0);
      assert.equal(initial.owner, rinaMe.principal_id);
      assert.deepEqual(initial.scope, original.subject);
      const caseId = initial.case_id;

      const casesBefore = (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;
      const changesBefore = (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;

      const shiftBefore = await get('/api/v1/shift', rina);
      assert.equal(shiftBefore.statusCode, 200, shiftBefore.body);
      const shiftBeforeBody = shiftBefore.json<{
        unclaimed: Array<{ ref: string }>;
        cases: Array<{ case_id: string; evidence_refs: string[] }>;
      }>();
      assert.equal(shiftBeforeBody.unclaimed.some((item) => item.ref === sameSubject.ref), true);
      assert.deepEqual(shiftBeforeBody.cases.find((item) => item.case_id === caseId)?.evidence_refs, [original.ref]);

      // Rejected contract shapes and denied roles never advance the case or write an audit entry.
      for (const bad of [
        { v: '1.0', request_id: 'attach-bad-1', expected_revision: 0, kind: 'attach' },
        { v: '1.0', request_id: 'attach-bad-2', expected_revision: '0', kind: 'attach', evidence_ref: sameSubject.ref },
        { v: '1.0', request_id: 'attach-bad-3', expected_revision: 0, kind: 'link', evidence_ref: sameSubject.ref },
        { v: '1.0', request_id: 'attach-bad-4', expected_revision: 0, kind: 'attach', evidence_ref: sameSubject.ref, note: '   ' },
        { v: '1.0', request_id: 'attach-bad-5', expected_revision: 0, kind: 'attach', evidence_ref: sameSubject.ref, extra: true },
        { v: '1.0', request_id: 'attach-bad-6', expected_revision: 0, kind: 'attach', evidence_ref: 'not a ref!' },
      ]) {
        const rejected = await attach(dara, caseId, bad as AttachBody);
        assert.equal(rejected.statusCode, 422, `${JSON.stringify(bad)} -> ${rejected.statusCode} ${rejected.body}`);
        assert.deepEqual(rejected.json(), { error: 'invalid_contract' });
      }
      const anonymous = await attach(null, caseId, {
        v: '1.0', request_id: 'attach-anon-1', expected_revision: 0, kind: 'attach', evidence_ref: sameSubject.ref,
      });
      assert.equal(anonymous.statusCode, 401);
      assert.deepEqual(anonymous.json(), { error: 'no_session' });
      const viewerAttach = await attach(vera, caseId, {
        v: '1.0', request_id: 'attach-viewer-1', expected_revision: 0, kind: 'attach', evidence_ref: sameSubject.ref,
        note: 'Viewer cannot attach.',
      });
      assert.equal(viewerAttach.statusCode, 403);
      assert.deepEqual(viewerAttach.json(), { error: 'membership_required' });
      const viewerRead = await readCase(vera, caseId);
      assert.equal(viewerRead.case.revision, 0);

      // A non-owner operator attaches one exact stored observation. The case keeps
      // its original evidence and owner; the audit row carries the request ID.
      const attachOne: AttachBody = {
        v: '1.0', request_id: 'attach-1', expected_revision: 0, kind: 'attach',
        evidence_ref: sameSubject.ref, note: 'Same invoice, later billing ticket.',
      };
      const attachedOne = await attach(dara, caseId, attachOne);
      assert.equal(attachedOne.statusCode, 200, attachedOne.body);
      const snapshotOne = attachedOne.json<CaseSnapshotView>();
      assert.ok(Value.Check(CaseSnapshot, snapshotOne));
      assert.equal(snapshotOne.revision, 1);
      assert.equal(snapshotOne.owner, rinaMe.principal_id);
      assert.deepEqual(snapshotOne.evidence_refs, [original.ref, sameSubject.ref]);
      assert.deepEqual(snapshotOne.scope, original.subject);
      assert.deepEqual(snapshotOne.outstanding_action_ids, []);
      assert.equal(attachedOne.headers['cache-control'], 'no-store');

      // Replaying the same request ID and body returns the original receipt;
      // changing the body under that request ID is refused.
      const replay = await attach(dara, caseId, attachOne);
      assert.equal(replay.statusCode, 200, replay.body);
      assert.deepEqual(replay.json(), snapshotOne);
      const reused = await attach(dara, caseId, { ...attachOne, note: 'Changed note under same request ID.' });
      assert.equal(reused.statusCode, 409);
      assert.ok(Value.Check(CaseDecisionConflict, reused.json()));
      assert.deepEqual(reused.json(), { error: 'request_conflict' });

      // An owner lab member may also attach; the case owner does not change.
      const attachTwo: AttachBody = {
        v: '1.0', request_id: 'attach-2', expected_revision: 1, kind: 'attach',
        evidence_ref: otherSubject.ref,
      };
      const attachedTwo = await attach(ownerCookie, caseId, attachTwo);
      assert.equal(attachedTwo.statusCode, 200, attachedTwo.body);
      const snapshotTwo = attachedTwo.json<CaseSnapshotView>();
      assert.equal(snapshotTwo.revision, 2);
      assert.equal(snapshotTwo.owner, rinaMe.principal_id);
      assert.deepEqual(snapshotTwo.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);

      const readAfter = await readCase(vera, caseId);
      assert.equal(readAfter.case.revision, 2);
      assert.deepEqual(readAfter.case.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);
      assert.equal(readAfter.owner_display_name, 'Rina K');
      assert.equal(readAfter.changes.length, 3);
      assert.deepEqual(readAfter.changes.map((change) => change.revision), [0, 1, 2]);
      assert.deepEqual(readAfter.changes[1]?.change, { target: caseId, input: attachOne });
      assert.equal(readAfter.changes[1]?.principal_id, daraMe.principal_id);
      assert.equal(typeof readAfter.changes[1]?.principal_label, 'string');
      assert.notEqual(readAfter.changes[1]?.principal_label, daraMe.principal_id);
      assert.deepEqual(readAfter.changes[2]?.change, { target: caseId, input: attachTwo });
      assert.equal(readAfter.changes[2]?.principal_id, 'admin');

      const changesFeed = await get('/api/v1/changes', vera);
      assert.equal(changesFeed.statusCode, 200, changesFeed.body);
      const feed = changesFeed.json<{ changes: Array<{ case_id: string; revision: number; principal_label: string; change: { target: string | null; input: Record<string, unknown> } }> }>();
      const auditOne = feed.changes.find((row) => row.case_id === caseId && row.revision === 1);
      assert.ok(auditOne);
      assert.deepEqual(auditOne.change, { target: caseId, input: attachOne });
      assert.equal(typeof auditOne.principal_label, 'string');
      assert.notEqual(auditOne.principal_label, daraMe.principal_id);
      const auditTwo = feed.changes.find((row) => row.case_id === caseId && row.revision === 2);
      assert.ok(auditTwo);
      assert.deepEqual(auditTwo.change, { target: caseId, input: attachTwo });

      // Original observations are unchanged, no second case was created, and the
      // immutable cases.evidence_ref still points at the original observation.
      assert.equal((await get(`/api/v1/observations/${original.ref}`, vera)).body, originalRaw);
      assert.equal((await get(`/api/v1/observations/${sameSubject.ref}`, vera)).body, sameRaw);
      assert.equal((await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n, casesBefore);
      assert.equal((await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n, changesBefore + 2);
      const storedCase = (await pool.query<{ evidence_ref: string; revision: number; status: string }>(
        'SELECT evidence_ref::text AS evidence_ref, revision, status FROM cases WHERE lab_id=$1 AND case_id=$2::uuid',
        [HOSTED_LAB, caseId])).rows[0]!;
      assert.equal(storedCase.evidence_ref, original.ref);
      assert.equal(storedCase.revision, 2);
      assert.equal(storedCase.status, 'open');

      // An observation already attached through case_changes counts as having a
      // case: eligible opens are refused with that case's attached snapshot.
      const [openOne, openTwo] = await Promise.all([
        post('/api/v1/cases', rina, {
          v: '1.0', request_id: 'attach-open-attached-rina', evidence_ref: sameSubject.ref,
        }),
        post('/api/v1/cases', dara, {
          v: '1.0', request_id: 'attach-open-attached-dara', evidence_ref: sameSubject.ref,
        }),
      ]);
      for (const attempt of [openOne, openTwo]) {
        assert.equal(attempt.statusCode, 409, attempt.body);
        assert.equal(attempt.headers['cache-control'], 'no-store');
        assert.ok(Value.Check(CaseExistsConflict, attempt.json()));
        assert.deepEqual(attempt.json(), { error: 'case_exists_for_evidence', current: snapshotTwo });
      }
      const openAttachedLate = await post('/api/v1/cases', ownerCookie, {
        v: '1.0', request_id: 'attach-open-attached-owner', evidence_ref: otherSubject.ref,
      });
      assert.equal(openAttachedLate.statusCode, 409);
      assert.ok(Value.Check(CaseExistsConflict, openAttachedLate.json()));
      assert.deepEqual(openAttachedLate.json(), { error: 'case_exists_for_evidence', current: snapshotTwo });
      assert.equal((await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n, casesBefore);
      assert.equal((await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n, changesBefore + 2);
      for (const [principalId, requestId] of [
        [rinaMe.principal_id, 'attach-open-attached-rina'],
        [daraMe.principal_id, 'attach-open-attached-dara'],
        [ownerMe.principal_id, 'attach-open-attached-owner'],
      ] as const) {
        assert.equal((await pool.query(
          'SELECT 1 FROM case_changes WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3',
          [HOSTED_LAB, principalId, requestId])).rowCount, 0);
      }
      const replayAttachAfterOpen = await attach(dara, caseId, attachOne);
      assert.equal(replayAttachAfterOpen.statusCode, 200, replayAttachAfterOpen.body);
      assert.deepEqual(replayAttachAfterOpen.json(), snapshotOne);

      const shiftAfter = await get('/api/v1/shift', rina);
      assert.equal(shiftAfter.statusCode, 200, shiftAfter.body);
      const shiftAfterBody = shiftAfter.json<{
        unclaimed: Array<{ ref: string }>;
        cases: Array<{ case_id: string; evidence_refs: string[] }>;
        recent_changes: Array<{ case_id: string; revision: number; principal_label: string; change: { target: string | null; input: Record<string, unknown> } }>;
      }>();
      assert.equal(shiftAfterBody.unclaimed.some((item) => item.ref === sameSubject.ref), false);
      assert.equal(shiftAfterBody.unclaimed.some((item) => item.ref === otherSubject.ref), false);
      assert.deepEqual(
        shiftAfterBody.cases.find((item) => item.case_id === caseId)?.evidence_refs,
        [original.ref, sameSubject.ref, otherSubject.ref]);
      assert.ok(shiftAfterBody.recent_changes.some((row) =>
        row.case_id === caseId && row.revision === 2 && row.change.input?.['kind'] === 'attach'));

      const queue = await get('/api/v1/queue?view=open', dara);
      assert.equal(queue.statusCode, 200, queue.body);
      const queueItem = queue.json<{ items: Array<{ case_id: string; evidence_refs: string[] }> }>()
        .items.find((item) => item.case_id === caseId);
      assert.deepEqual(queueItem?.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);

      const entity = await get('/api/v1/entities/org-a%3Abilling%3AINV-ATTACH-A', dara);
      assert.equal(entity.statusCode, 200, entity.body);
      const entityCase = entity.json<{ cases: Array<{ case_id: string; evidence_refs: string[] }> }>()
        .cases.find((item) => item.case_id === caseId);
      assert.deepEqual(entityCase?.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);

      const search = await get('/api/v1/search?q=INV-ATTACH-A', dara);
      assert.equal(search.statusCode, 200, search.body);
      const searchCase = search.json<{ cases: Array<{ case_id: string; evidence_refs: string[] }> }>()
        .cases.find((item) => item.case_id === caseId);
      assert.deepEqual(searchCase?.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);

      // The attached record's own item finds the case it was added to even
      // though the case opened from a different record, and a query matching
      // several of its evidence records still lists the case once.
      const attachedSearch = await get('/api/v1/search?item=INV-ATTACH-B&by=occurred', dara);
      assert.equal(attachedSearch.statusCode, 200, attachedSearch.body);
      const attachedBody = attachedSearch.json<{
        observations: Array<{ ref: string }>;
        cases: Array<{ case_id: string; evidence_refs: string[] }>;
        totals: { observations: { count: number; exact: boolean }; cases: { count: number; exact: boolean } };
        buckets: null | { observations: Array<{ count: number }>; cases: Array<{ count: number }> };
      }>();
      assert.deepEqual(attachedBody.observations.map((item) => item.ref), [otherSubject.ref]);
      assert.deepEqual(attachedBody.cases.map((item) => item.case_id), [caseId]);
      assert.deepEqual(attachedBody.cases[0]?.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);
      assert.deepEqual(attachedBody.totals.observations, { count: 1, exact: true });
      assert.deepEqual(attachedBody.totals.cases, { count: 1, exact: true });
      assert.equal(attachedBody.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 1);
      assert.equal(attachedBody.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
      const allEvidence = search.json<{ cases: Array<{ case_id: string }> }>();
      assert.equal(allEvidence.cases.filter((item) => item.case_id === caseId).length, 1);

      // Stale revision returns the current snapshot including attached refs.
      const stale = await attach(dara, caseId, {
        v: '1.0', request_id: 'attach-stale-1', expected_revision: 1, kind: 'attach',
        evidence_ref: staleCandidate.ref,
      });
      assert.equal(stale.statusCode, 409, stale.body);
      assert.ok(Value.Check(CaseRevisionConflict, stale.json()));
      assert.deepEqual(stale.json(), { error: 'case_revision_conflict', current: snapshotTwo });

      // Duplicate original or already attached observations are refused.
      for (const duplicateRef of [original.ref, sameSubject.ref, otherSubject.ref]) {
        const duplicated = await attach(dara, caseId, {
          v: '1.0', request_id: `attach-dup-${duplicateRef}`, expected_revision: 2, kind: 'attach',
          evidence_ref: duplicateRef,
        });
        assert.equal(duplicated.statusCode, 409, duplicated.body);
        assert.ok(Value.Check(CaseDecisionConflict, duplicated.json()));
        assert.deepEqual(duplicated.json(), { error: 'evidence_already_attached' });
      }

      // Cross-lab records and cases are not reachable from this lab.
      const foreignObservation = await attach(dara, caseId, {
        v: '1.0', request_id: 'attach-foreign-obs', expected_revision: 2, kind: 'attach',
        evidence_ref: otherLabObs.ref,
      });
      assert.equal(foreignObservation.statusCode, 404);
      assert.deepEqual(foreignObservation.json(), { error: 'observation_not_found' });
      const foreignCase = await attach(dara, otherLabCase.case_id, {
        v: '1.0', request_id: 'attach-foreign-case', expected_revision: 0, kind: 'attach',
        evidence_ref: staleCandidate.ref,
      });
      assert.equal(foreignCase.statusCode, 404);
      assert.deepEqual(foreignCase.json(), { error: 'case_not_found' });
      const missingObservation = await attach(dara, caseId, {
        v: '1.0', request_id: 'attach-missing-obs', expected_revision: 2, kind: 'attach',
        evidence_ref: missingRef,
      });
      assert.equal(missingObservation.statusCode, 404);
      assert.deepEqual(missingObservation.json(), { error: 'observation_not_found' });
      assert.equal((await get(`/api/v1/cases/${otherLabCase.case_id}`, dara)).statusCode, 404);
      assert.equal((await get(`/api/v1/observations/${otherLabObs.ref}`, dara)).statusCode, 404);

      // Resolution is still owner-only and keeps attached refs in its snapshot
      // and audit row; attaching to the resolved case then conflicts.
      const nonOwnerResolve = await post(`/api/v1/cases/${caseId}/changes`, dara, {
        v: '1.0', request_id: 'attach-resolve-dara', expected_revision: 2, kind: 'resolve',
        disposition: 'routine_dispute', reason: 'Owner alone may resolve.',
      });
      assert.equal(nonOwnerResolve.statusCode, 403);
      assert.deepEqual(nonOwnerResolve.json(), { error: 'case_owner_required' });
      const resolved = await post(`/api/v1/cases/${caseId}/changes`, rina, {
        v: '1.0', request_id: 'attach-resolve-rina', expected_revision: 2, kind: 'resolve',
        disposition: 'routine_dispute', reason: 'The invoice dispute was handled offline.',
      });
      assert.equal(resolved.statusCode, 200, resolved.body);
      const resolvedSnapshot = resolved.json<CaseSnapshotView>();
      assert.equal(resolvedSnapshot.revision, 3);
      assert.equal(resolvedSnapshot.status, 'resolved');
      assert.deepEqual(resolvedSnapshot.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);
      const attachResolved = await attach(ownerCookie, caseId, {
        v: '1.0', request_id: 'attach-on-resolved', expected_revision: 3, kind: 'attach',
        evidence_ref: staleCandidate.ref,
      });
      assert.equal(attachResolved.statusCode, 409);
      assert.ok(Value.Check(CaseRevisionConflict, attachResolved.json()));
      assert.deepEqual(attachResolved.json(), { error: 'case_revision_conflict', current: resolvedSnapshot });
      const openResolvedAttached = await post('/api/v1/cases', dara, {
        v: '1.0', request_id: 'attach-open-after-resolve', evidence_ref: sameSubject.ref,
      });
      assert.equal(openResolvedAttached.statusCode, 409);
      assert.ok(Value.Check(CaseExistsConflict, openResolvedAttached.json()));
      assert.deepEqual(openResolvedAttached.json(), {
        error: 'case_exists_for_evidence', current: resolvedSnapshot,
      });
      const resolvedRead = await readCase(rina, caseId);
      assert.deepEqual(resolvedRead.case.evidence_refs, [original.ref, sameSubject.ref, otherSubject.ref]);

      // A closed case refuses attachment even at its current revision.
      const attachClosed = await attach(dara, closedCase.case_id, {
        v: '1.0', request_id: 'attach-closed-1', expected_revision: 1, kind: 'attach',
        evidence_ref: original.ref,
      });
      assert.equal(attachClosed.statusCode, 409);
      assert.ok(Value.Check(CaseRevisionConflict, attachClosed.json()));
      assert.equal((attachClosed.json<{ current: CaseSnapshotView }>().current).status, 'resolved');
      assert.deepEqual(attachClosed.json<{ current: CaseSnapshotView }>().current.evidence_refs, [staleCandidate.ref]);

      // Twenty refs is the contract ceiling: nineteen attachments plus the
      // original are accepted, the next distinct observation is refused, while
      // an already attached observation still reports evidence_already_attached.
      const capRecords = [];
      for (let index = 0; index < 21; index += 1) {
        capRecords.push(await store.ingest(connector, disputeRecord(`attach-cap-${index}`, 'INV-ATTACH-CAP')));
      }
      const capOpen = await post('/api/v1/cases', rina, {
        v: '1.0', request_id: 'attach-cap-open', evidence_ref: capRecords[0]!.ref,
      });
      assert.equal(capOpen.statusCode, 201, capOpen.body);
      const capCaseId = capOpen.json<CaseSnapshotView>().case_id;
      let capRevision = 0;
      for (let index = 1; index <= 19; index += 1) {
        const response = await attach(dara, capCaseId, {
          v: '1.0', request_id: `attach-cap-${index}`, expected_revision: capRevision, kind: 'attach',
          evidence_ref: capRecords[index]!.ref,
        });
        assert.equal(response.statusCode, 200, `cap attach ${index}: ${response.body}`);
        capRevision = response.json<CaseSnapshotView>().revision;
        assert.equal(capRevision, index);
      }
      const fullSnapshot = (await readCase(rina, capCaseId)).case;
      assert.equal(fullSnapshot.revision, 19);
      assert.equal(fullSnapshot.evidence_refs.length, 20);
      assert.deepEqual(fullSnapshot.evidence_refs, capRecords.slice(0, 20).map((observation) => observation.ref));

      const overLimit = await attach(dara, capCaseId, {
        v: '1.0', request_id: 'attach-cap-over', expected_revision: 19, kind: 'attach',
        evidence_ref: capRecords[20]!.ref,
      });
      assert.equal(overLimit.statusCode, 409, overLimit.body);
      assert.ok(Value.Check(CaseDecisionConflict, overLimit.json()));
      assert.deepEqual(overLimit.json(), { error: 'evidence_limit_reached' });
      const duplicateAtCap = await attach(dara, capCaseId, {
        v: '1.0', request_id: 'attach-cap-dup', expected_revision: 19, kind: 'attach',
        evidence_ref: capRecords[5]!.ref,
      });
      assert.equal(duplicateAtCap.statusCode, 409, duplicateAtCap.body);
      assert.ok(Value.Check(CaseDecisionConflict, duplicateAtCap.json()));
      assert.deepEqual(duplicateAtCap.json(), { error: 'evidence_already_attached' });
      const stillFull = await readCase(vera, capCaseId);
      assert.equal(stillFull.case.revision, 19);
      assert.equal(stillFull.case.evidence_refs.length, 20);
      assert.equal(stillFull.changes.length, 20);

      // P10 takeover preserves attached refs in its stale conflict, stored view
      // and audit history.
      const takeoverInput: TakeoverInput = {
        v: '1.0', request_id: 'attach-takeover-1', expected_revision: 19,
        kind: 'takeover', reason: 'Taking over the full case to verify attached evidence survives.',
      };
      const takeover = await post(`/api/v1/cases/${capCaseId}/takeover`, dara, takeoverInput);
      assert.equal(takeover.statusCode, 200, takeover.body);
      const takeoverView = takeover.json<{ v: string; lab_id: string; case: CaseSnapshotView }>();
      assert.ok(Value.Check(TakeoverView, takeoverView));
      assert.equal(takeoverView.case.owner, daraMe.principal_id);
      assert.equal(takeoverView.case.revision, 20);
      assert.deepEqual(takeoverView.case.evidence_refs, fullSnapshot.evidence_refs);

      const staleTakeover = await post(`/api/v1/cases/${capCaseId}/takeover`, ownerCookie, {
        ...takeoverInput, request_id: 'attach-takeover-stale', expected_revision: 19,
      });
      assert.equal(staleTakeover.statusCode, 409, staleTakeover.body);
      assert.ok(Value.Check(CaseRevisionConflict, staleTakeover.json()));
      assert.deepEqual(staleTakeover.json<{ current: CaseSnapshotView }>().current.evidence_refs,
        fullSnapshot.evidence_refs);
      const takeoverRead = await readCase(dara, capCaseId);
      assert.equal(takeoverRead.case.revision, 20);
      assert.deepEqual(takeoverRead.case.evidence_refs, fullSnapshot.evidence_refs);
      assert.deepEqual(takeoverRead.changes.map((change) => change.revision),
        Array.from({ length: 21 }, (_, index) => index));
      assert.equal(takeoverRead.changes[20]?.change.input?.['kind'], 'takeover');
      assert.equal(takeoverRead.changes[20]?.principal_id, daraMe.principal_id);

      // No case row or snapshot ever holds another lab's observation.
      const otherCase = await store.getCase(
        { labId: 'other-lab', principalId: 'outsider' }, otherLabCase.case_id);
      assert.deepEqual(otherCase.case.evidence_refs, [otherLabObs.ref]);
      assert.equal(otherCase.changes.length, 1);
    } finally {
      await hosted.close();
    }
  });
});
