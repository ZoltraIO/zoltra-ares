import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  CaseDecisionConflict, CaseRead, CaseRevisionConflict, CaseSnapshot,
  type CaseSnapshot as CaseSnapshotView, type SourceRecord,
} from '../../packages/contracts/v1.js';

function record(nativeId: string, invoiceId: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: '2026-12-20T08:00:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: 18200, currency: 'USD' },
  };
}

type ManualClient = {
  isDecision(value: unknown): boolean;
  readCase(caseId: string): Promise<{ ok: true; value: unknown } | { ok: false; kind: string }>;
  newDecision(expectedRevision: number, disposition: string, reason: string): Record<string, unknown>;
  decide(caseId: string, input: Record<string, unknown>): Promise<
    { kind: 'recorded'; snapshot: CaseSnapshotView }
    | { kind: 'stale'; current: CaseSnapshotView }
    | { kind: 'reused' }
    | { kind: 'refused'; status: number }
    | { kind: 'unknown' }
  >;
};

test('P16C case disposition: truthful closed values resolve elevated cases while legacy routine disputes stay compatible', async () => {
  await disposableLab(async (store, pool) => {
    const analyst = manualApi(store, operator);
    const reader = manualApi(store, viewer);
    const labOwner = manualApi(store, { labId: 'copperline', principalId: 'admin' });
    const outsider = manualApi(store, { labId: 'other-lab', principalId: 'outsider' });
    try {
      const open = async (requestId: string, observationRef: string) => {
        const response = await analyst.inject({
          method: 'POST', url: '/api/v1/cases',
          payload: { v: '1.0', request_id: requestId, evidence_ref: observationRef },
        });
        assert.equal(response.statusCode, 201, response.body);
        return response.json<CaseSnapshotView>();
      };
      const resolve = (caseId: string, body: Record<string, unknown>, client = analyst) => client.inject({
        method: 'POST', url: `/api/v1/cases/${caseId}/changes`, payload: body,
      });
      const readCase = async (caseId: string) => {
        const response = await reader.inject({ method: 'GET', url: `/api/v1/cases/${caseId}` });
        assert.equal(response.statusCode, 200, response.body);
        const body = response.json<{
          v: string; case: CaseSnapshotView;
          changes: Array<{ revision: number; principal_id: string; recorded_at: string; change: { target: string | null; input: Record<string, unknown> } }>;
        }>();
        assert.deepEqual(Object.keys(body).sort(), ['case', 'changes', 'v']);
        for (const item of body.changes) {
          assert.deepEqual(Object.keys(item).sort(), ['change', 'principal_id', 'recorded_at', 'revision']);
          assert.deepEqual(Object.keys(item.change).sort(), ['input', 'target']);
        }
        const contractView = {
          v: body.v, case: body.case,
          changes: body.changes.map(({ revision, principal_id, recorded_at, change }) => ({
            revision, principal_id, recorded_at, change,
          })),
        };
        assert.ok(Value.Check(CaseRead, contractView), `case read contract: ${JSON.stringify(contractView)}`);
        return { body, contractView };
      };
      const storedRows = async (caseId: string) => (await pool.query<{
        revision: number; change: { target: string | null; input: Record<string, unknown> }; snapshot: CaseSnapshotView;
      }>(`
        SELECT revision, change, snapshot FROM case_changes
        WHERE lab_id='copperline' AND case_id=$1::uuid ORDER BY revision`, [caseId])).rows;
      const nonRoutineCases: Array<{ caseId: string; disposition: string; reason: string }> = [];

      // --- Legacy routine_dispute writer, validation, replay and refusal ---
      const obsA = await store.ingest(connector, record('disp-a', 'INV-DISP-A'));
      const caseA = await open('disp-open-a', obsA.ref);
      const resolveUrl = `/api/v1/cases/${caseA.case_id}/changes`;
      const base = {
        v: '1.0', expected_revision: 0, kind: 'resolve',
        reason: 'The billing desk recorded a routine dispute.',
      };
      for (const [requestId, overrides] of [
        ['disp-bad-unknown', { disposition: 'escalated' }],
        ['disp-bad-empty', { disposition: '' }],
        ['disp-bad-space', { disposition: 'routine_dispute ' }],
        ['disp-bad-type', { disposition: 1 }],
        ['disp-bad-missing', {}],
        ['disp-bad-extra', { disposition: 'confirmed_incident', note: 'extra' }],
        ['disp-bad-reason', { disposition: 'confirmed_incident', reason: '   ' }],
      ] as const) {
        const payload: Record<string, unknown> = { ...base, request_id: requestId, ...overrides };
        if (!('disposition' in overrides)) delete payload.disposition;
        const rejected = await resolve(caseA.case_id, payload);
        assert.equal(rejected.statusCode, 422, `${requestId}: ${rejected.body}`);
        assert.deepEqual(rejected.json(), { error: 'invalid_contract' });
      }
      assert.equal((await readCase(caseA.case_id)).body.case.revision, 0);
      assert.deepEqual((await storedRows(caseA.case_id)).map((row) => row.revision), [0]);

      const legacyBody = { ...base, request_id: 'disp-resolve-legacy-a', disposition: 'routine_dispute' };
      for (const [client, status, error] of [
        [outsider, 404, 'case_not_found'],
        [reader, 403, 'membership_required'],
        [labOwner, 403, 'case_owner_required'],
      ] as const) {
        const denied = await resolve(caseA.case_id, { ...legacyBody, request_id: `denied-${error}` }, client);
        assert.equal(denied.statusCode, status, denied.body);
        assert.deepEqual(denied.json(), { error });
      }
      assert.equal((await readCase(caseA.case_id)).body.case.revision, 0);

      const stale = await resolve(caseA.case_id, { ...legacyBody, request_id: 'disp-stale-a', expected_revision: 1 });
      assert.equal(stale.statusCode, 409, stale.body);
      assert.ok(Value.Check(CaseRevisionConflict, stale.json()));
      assert.deepEqual(stale.json(), { error: 'case_revision_conflict', current: caseA });

      const legacyResolved = await resolve(caseA.case_id, legacyBody);
      assert.equal(legacyResolved.statusCode, 200, legacyResolved.body);
      const resolvedA = legacyResolved.json<CaseSnapshotView>();
      assert.equal(resolvedA.status, 'resolved');
      assert.equal(resolvedA.revision, 1);
      assert.deepEqual((await resolve(caseA.case_id, legacyBody)).json(), resolvedA);
      for (const [requestId, overrides] of [
        ['disp-conflict-disposition', { disposition: 'benign' }],
      ] as const) {
        const conflict = await resolve(caseA.case_id, { ...legacyBody, ...overrides });
        assert.equal(conflict.statusCode, 409, conflict.body);
        assert.ok(Value.Check(CaseDecisionConflict, conflict.json()));
        assert.deepEqual(conflict.json(), { error: 'request_conflict' });
      }
      const sameIdChangedReason = await resolve(caseA.case_id, { ...legacyBody, reason: 'Changed note.' });
      assert.equal(sameIdChangedReason.statusCode, 409, sameIdChangedReason.body);
      assert.deepEqual(sameIdChangedReason.json(), { error: 'request_conflict' });
      const legacyRead = await readCase(caseA.case_id);
      assert.deepEqual(legacyRead.body.case, resolvedA);
      assert.deepEqual(legacyRead.body.changes.map((row) => row.revision), [0, 1]);
      assert.equal(legacyRead.body.changes[1]?.principal_id, 'analyst');
      assert.deepEqual(legacyRead.body.changes[1]?.change, { target: caseA.case_id, input: legacyBody });
      const legacyRows = await storedRows(caseA.case_id);
      assert.equal(legacyRows.length, 2);
      assert.deepEqual(legacyRows[1]?.change, { target: caseA.case_id, input: legacyBody });
      assert.deepEqual(legacyRows[1]?.snapshot, resolvedA);

      // --- Closed truthful dispositions, including after an attach revision ---
      const obsC = await store.ingest(connector, record('disp-c', 'INV-DISP-C'));
      const obsC2 = await store.ingest(connector, record('disp-c2', 'INV-DISP-C2'));
      const caseC = await open('disp-open-c', obsC.ref);
      const attached = await labOwner.inject({
        method: 'POST', url: `/api/v1/cases/${caseC.case_id}/changes`,
        payload: {
          v: '1.0', request_id: 'disp-attach-c', expected_revision: 0, kind: 'attach',
          evidence_ref: obsC2.ref, note: 'Second supplier record for the same review.',
        },
      });
      assert.equal(attached.statusCode, 200, attached.body);
      assert.equal(attached.json<CaseSnapshotView>().revision, 1);
      assert.deepEqual(attached.json<CaseSnapshotView>().evidence_refs, [obsC.ref, obsC2.ref]);

      const incidentBody = {
        v: '1.0', request_id: 'disp-resolve-incident-c', expected_revision: 1, kind: 'resolve',
        disposition: 'confirmed_incident',
        reason: 'Investigation confirmed the approved payee change was not authorized by the supplier.',
      };
      const incident = await resolve(caseC.case_id, incidentBody);
      assert.equal(incident.statusCode, 200, incident.body);
      const resolvedC = incident.json<CaseSnapshotView>();
      assert.equal(resolvedC.status, 'resolved');
      assert.equal(resolvedC.revision, 2);
      assert.deepEqual(resolvedC.evidence_refs, [obsC.ref, obsC2.ref]);
      const readC = await readCase(caseC.case_id);
      assert.deepEqual(readC.body.changes.map((row) => row.revision), [0, 1, 2]);
      assert.equal(readC.body.changes[1]?.change.input.kind, 'attach');
      assert.deepEqual(readC.body.changes[2]?.change, { target: caseC.case_id, input: incidentBody });
      assert.deepEqual((await storedRows(caseC.case_id))[2]?.change, { target: caseC.case_id, input: incidentBody });
      const replayC = await resolve(caseC.case_id, incidentBody);
      assert.equal(replayC.statusCode, 200, replayC.body);
      assert.deepEqual(replayC.json(), resolvedC);
      const conflictC = await resolve(caseC.case_id, { ...incidentBody, disposition: 'benign' });
      assert.equal(conflictC.statusCode, 409, conflictC.body);
      assert.deepEqual(conflictC.json(), { error: 'request_conflict' });
      nonRoutineCases.push({
        caseId: caseC.case_id, disposition: incidentBody.disposition, reason: incidentBody.reason,
      });

      for (const [disposition, invoiceId, nativeId] of [
        ['benign', 'INV-DISP-BENIGN', 'disp-benign'],
        ['inconclusive', 'INV-DISP-UNCLEAR', 'disp-unclear'],
      ] as const) {
        const observation = await store.ingest(connector, record(nativeId, invoiceId));
        const opened = await open(`disp-open-${disposition}`, observation.ref);
        const body = {
          v: '1.0', request_id: `disp-resolve-${disposition}`, expected_revision: 0, kind: 'resolve',
          disposition, reason: `Closed with ${disposition} disposition after reviewing the evidence.`,
        };
        const resolved = await resolve(opened.case_id, body);
        assert.equal(resolved.statusCode, 200, resolved.body);
        const snapshot = resolved.json<CaseSnapshotView>();
        assert.equal(snapshot.status, 'resolved');
        const read = await readCase(opened.case_id);
        assert.deepEqual(read.body.changes[1]?.change, { target: opened.case_id, input: body });
        assert.equal(
          (read.body.changes[1]?.change.input as { disposition?: unknown }).disposition,
          disposition,
        );
        assert.deepEqual((await storedRows(opened.case_id))[1]?.change, { target: opened.case_id, input: body });
        nonRoutineCases.push({ caseId: opened.case_id, disposition, reason: body.reason });
      }

      // --- Manual client decoder reads every recorded disposition and keeps the full history ---
      const obsB = await store.ingest(connector, record('disp-b', 'INV-DISP-B'));
      const caseB = await open('disp-open-b', obsB.ref);
      const manualClientSource = readFileSync(
        new URL('../../../apps/web/manual-client.js', import.meta.url), 'utf8');
      const createClient = (fetchImpl: (path: string, init?: Record<string, unknown>) => Promise<unknown>) => (runInNewContext(
        `${manualClientSource}\n;createManualClient`,
        {
          document: {
            head: {
              querySelectorAll: (selector: string) => selector === 'meta[name="ares-test-profile"]'
                ? [{ content: 'p05b-manual' }] : [],
            },
          },
          location: { origin: 'http://ares.p05b.test' },
          fetch: fetchImpl,
          URLSearchParams,
          crypto: globalThis.crypto,
        },
      ) as () => ManualClient | null)();
      const fetchStub = async (path: string, init?: Record<string, unknown>) => {
        const reply = await analyst.inject({
          method: init?.method === 'POST' ? 'POST' : 'GET',
          url: path,
          headers: (init?.headers as Record<string, string> | undefined) ?? {},
          ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
        });
        return { status: reply.statusCode, json: async () => reply.json<unknown>() };
      };
      const client = createClient(fetchStub);
      assert.ok(client);
      const before = await client.readCase(caseB.case_id);
      if (!before.ok) assert.fail(`manual client could not read the open case: ${before.kind}`);
      const decision = client.newDecision(0, 'routine_dispute', 'Manual client recorded a routine dispute.');
      for (const missing of ['', 'escalated', undefined as unknown as string]) {
        assert.throws(() => client.newDecision(0, missing, 'No disposition was chosen.'), /four dispositions/);
      }
      const written = await client.decide(caseB.case_id, decision);
      if (written.kind !== 'recorded') assert.fail(`manual client resolve failed: ${written.kind}`);
      assert.equal(written.snapshot.status, 'resolved');
      assert.equal(written.snapshot.revision, 1);
      const after = await client.readCase(caseB.case_id);
      if (!after.ok) assert.fail(`manual client could not re-read the resolved case: ${after.kind}`);
      const legacyClientBody = await readCase(caseB.case_id);
      const decisionValues = JSON.parse(JSON.stringify(decision)) as Record<string, unknown>;
      assert.deepEqual(legacyClientBody.body.changes[1]?.change.input, decisionValues);
      assert.deepEqual((await storedRows(caseB.case_id))[1]?.change, { target: caseB.case_id, input: decisionValues });

      // Every recorded disposition, including non-routine resolutions after
      // earlier revisions, reads back exactly as stored through the real route
      // and the manual client decoder. Nothing is relabeled or omitted.
      for (const recorded of [
        { caseId: caseB.case_id, disposition: 'routine_dispute', reason: String(decisionValues.reason) },
        ...nonRoutineCases,
      ]) {
        const raw = await readCase(recorded.caseId);
        const clientRead = await client.readCase(recorded.caseId);
        if (!clientRead.ok) {
          assert.fail(`manual client rejected ${recorded.disposition} history: ${clientRead.kind}`);
        }
        const clientView = JSON.parse(JSON.stringify(clientRead.value)) as typeof raw.body;
        assert.deepEqual(clientView, raw.body);
        assert.equal(clientView.case.status, 'resolved');
        assert.deepEqual(clientView.changes.map((item) => item.revision), raw.body.changes.map((item) => item.revision));
        const last = clientView.changes[clientView.changes.length - 1]?.change.input;
        assert.equal(last?.disposition, recorded.disposition);
        assert.equal(last?.reason, recorded.reason);
      }

      // Unknown and non-exact disposition values stay rejected by the closed decoder.
      for (const value of ['escalated', 'confirmed', 'BENIGN', 'routine_dispute ', '', null, 1]) {
        assert.equal(client.isDecision({ ...decisionValues, disposition: value }), false, `disposition ${String(value)}`);
      }
      for (const disposition of ['routine_dispute', 'benign', 'confirmed_incident', 'inconclusive']) {
        assert.equal(client.isDecision({ ...decisionValues, disposition }), true, `disposition ${disposition}`);
      }
      const tamperedClient = createClient(async (path: string, init?: Record<string, unknown>) => {
        const reply = await fetchStub(path, init);
        if (path === `/api/v1/cases/${caseC.case_id}`) {
          const data = await reply.json() as typeof readC.body;
          data.changes[2]!.change.input.disposition = 'escalated';
          return { status: reply.status, json: async () => data };
        }
        return reply;
      });
      assert.ok(tamperedClient);
      const tamperedRead = await tamperedClient.readCase(caseC.case_id);
      assert.equal(tamperedRead.ok, false, 'unknown recorded disposition must not be shown as data');
      if (!tamperedRead.ok) assert.equal(tamperedRead.kind, 'unavailable');
    } finally {
      await Promise.all([analyst.close(), reader.close(), labOwner.close(), outsider.close()]);
    }
  });
});
