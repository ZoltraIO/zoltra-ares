import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import {
  CaseRead, ResolveCase, type CaseSnapshot as CaseSnapshotView, type SourceRecord,
} from '../../packages/contracts/v1.js';
import {
  FindingInput, FindingView, FindingsRead, type FindingView as ContractFinding,
  type FindingsRead as ContractFindingsRead,
} from '../../packages/contracts/p10.js';
import { Intervene } from '../../packages/p10/intervene.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-case-disposition-test-session-secret-at-least-thirty-two-bytes';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;
type HostedFinding = ContractFinding & { authored_by_label: string; owner_label?: string };
type HostedFindingsRead = ContractFindingsRead & {
  labels: Record<string, string>;
  findings: HostedFinding[];
};
type HostedCaseRead = {
  v: string;
  case: CaseSnapshotView & { owner: string };
  changes: Array<{
    revision: number; principal_id: string; principal_label: string;
    recorded_at: string; change: { target: string | null; input: Record<string, unknown> };
  }>;
  labels: Record<string, string>;
  owner_display_name: string;
};
type ObligationEntry = {
  obligation_id: string; case_id: string; case_status: string; case_revision: number;
  owner: string; owner_display_name: string; org_id: string; source: string;
  native_invoice_id: string; observation: { ref: string } | null;
};
type ManualClient = {
  readCase(caseId: string): Promise<{ ok: true; value: unknown } | { ok: false; kind: string }>;
  findings(caseId: string): Promise<
    { ok: true; value: { findings: Array<Record<string, unknown>> } }
    | { ok: false; kind: string }
  >;
};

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

function disputeRecord(nativeId: string, invoiceId: string): SourceRecord {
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

function contractFinding(finding: HostedFinding): ContractFinding {
  const { authored_by_label: _label, owner_label: _ownerLabel, ...contract } = finding;
  return contract;
}

test('P16C hosted case disposition: elevated case resolves truthfully; prior findings and open obligations stay visible', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const opUser: VerifiedZoltraUser = {
        subject: 'zoltra-disposition-1', email: 'dana.disposition@zoltra.test', email_verified: true,
        givenName: 'Dana', familyName: 'Disposition',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-disposition-2', email: 'viv.disposition@zoltra.test', email_verified: true,
        givenName: 'Viv', familyName: 'Viewer',
      };
      const op = await signIn(hosted, provider, opUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const opMe = await meOf(op);
      const viewerMe = await meOf(viewer);
      assert.equal(opMe.role, 'operator');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      // Fictional elevated case: one observation, one incident Finding with
      // recorded obligations and an accountable owner.
      const obs = await store.ingest(connector, disputeRecord('disposition-a-1', 'INV-DISP-A'));
      const opened = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'disposition-open-a', evidence_ref: obs.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<CaseSnapshotView>().case_id;

      const findingInput: FindingInput = {
        v: '1.0', request_id: 'disposition-finding-1',
        subject: 'Changed supplier payee on INV-DISP-A',
        observed_behavior: 'Approval evidence names a different payee than the current invoice record.',
        severity: 'high',
        why: 'Paying the changed payee could divert a supplier payment.',
        contrary_evidence: ['Finance has not yet confirmed whether the supplier requested the change.'],
        uncertainty: 'The invoice may have been legitimately updated after approval.',
        evidence_refs: [obs.ref],
        impact: 'One supplier payment could be misdirected during Finance review.',
        time_window: { start: '2026-12-20T08:00:00.000Z', end: null },
        supported_mappings: [{
          framework: 'attack-enterprise', release: 'v20.1',
          technique_id: 'T1565', tactic_id: 'TA0040',
          evidence_refs: [obs.ref],
          why: 'The case evidence shows a payee change made after approval.',
        }],
        affected_parties: [{ name: 'Copperline Org A', kind: 'organization' }],
        response: { summary: 'Analyst recorded the response without claiming execution.', action_ids: [] },
        remaining_obligations: [{
          summary: 'Finance confirms whether the payee change request was approved.',
          owner_principal_id: opMe.principal_id,
          due_at: '2026-12-22T06:00:00.000Z',
        }],
        owner_principal_id: opMe.principal_id,
      };
      const findingResponse = await post(`/api/v1/cases/${caseId}/findings`, op, findingInput);
      assert.equal(findingResponse.statusCode, 200, findingResponse.body);
      const finding = findingResponse.json<HostedFinding>();
      assert.ok(Value.Check(FindingView, contractFinding(finding)));
      assert.deepEqual(finding.remaining_obligations, findingInput.remaining_obligations);

      // Before resolution the case obligation exists as open.
      const openObligation = await get(`/api/v1/obligations?case_id=${caseId}`, viewer);
      assert.equal(openObligation.statusCode, 200, openObligation.body);
      assert.equal(openObligation.headers['cache-control'], 'no-store');
      const openEntry = openObligation.json<{ obligations: ObligationEntry[] }>().obligations
        .find((entry) => entry.case_id === caseId);
      assert.ok(openEntry);
      assert.equal(openEntry.case_status, 'open');
      assert.equal(openEntry.case_revision, 0);
      assert.equal(openEntry.observation?.ref, obs.ref);
      assert.equal(openEntry.native_invoice_id, 'INV-DISP-A');

      // A truthful non-routine disposition is written through the hosted
      // generic route (real session actor + manual route + store).
      const resolveBody = {
        v: '1.0', request_id: 'disposition-resolve-a', expected_revision: 0, kind: 'resolve',
        disposition: 'confirmed_incident',
        reason: 'Investigation confirmed the approved payee change was not authorized by the supplier.',
      };
      const anonymousResolve = await post(`/api/v1/cases/${caseId}/changes`, null, resolveBody);
      assert.equal(anonymousResolve.statusCode, 401, anonymousResolve.body);
      assert.deepEqual(anonymousResolve.json(), { error: 'no_session' });
      const viewerResolve = await post(`/api/v1/cases/${caseId}/changes`, viewer, resolveBody);
      assert.equal(viewerResolve.statusCode, 403, viewerResolve.body);
      assert.deepEqual(viewerResolve.json(), { error: 'membership_required' });
      const invalidResolve = await post(`/api/v1/cases/${caseId}/changes`, op, {
        ...resolveBody, request_id: 'disposition-invalid-a', disposition: 'escalated',
      });
      assert.equal(invalidResolve.statusCode, 422, invalidResolve.body);
      assert.deepEqual(invalidResolve.json(), { error: 'invalid_contract' });

      const resolved = await post(`/api/v1/cases/${caseId}/changes`, op, resolveBody);
      assert.equal(resolved.statusCode, 200, resolved.body);
      const snapshot = resolved.json<CaseSnapshotView>();
      assert.equal(snapshot.status, 'resolved');
      assert.equal(snapshot.revision, 1);
      assert.deepEqual(snapshot.evidence_refs, [obs.ref]);

      // Matching replay returns the same snapshot; changed content conflicts.
      const replay = await post(`/api/v1/cases/${caseId}/changes`, op, resolveBody);
      assert.equal(replay.statusCode, 200, replay.body);
      assert.deepEqual(replay.json(), snapshot);
      const conflict = await post(`/api/v1/cases/${caseId}/changes`, op, {
        ...resolveBody, disposition: 'benign',
      });
      assert.equal(conflict.statusCode, 409, conflict.body);
      assert.deepEqual(conflict.json(), { error: 'request_conflict' });
      const stale = await post(`/api/v1/cases/${caseId}/changes`, op, {
        ...resolveBody, request_id: 'disposition-stale-a', expected_revision: 0,
      });
      assert.equal(stale.statusCode, 409, stale.body);
      assert.deepEqual(stale.json(), { error: 'case_revision_conflict', current: snapshot });

      // Stored history keeps the exact resolve input once, in the existing
      // immutable case_changes row.
      const stored = await pool.query<{
        revision: number; change: { target: string | null; input: ResolveCase };
      }>(`
        SELECT revision, change FROM case_changes
        WHERE lab_id=$1 AND case_id=$2::uuid ORDER BY revision`, [HOSTED_LAB, caseId]);
      assert.deepEqual(stored.rows.map((row) => row.revision), [0, 1]);
      assert.deepEqual(stored.rows[1]?.change, { target: caseId, input: resolveBody });
      assert.ok(Value.Check(ResolveCase, stored.rows[1]?.change.input));

      // Hosted case read keeps the labels and the complete resolve change.
      const caseRead = await get(`/api/v1/cases/${caseId}`, viewer);
      assert.equal(caseRead.statusCode, 200, caseRead.body);
      assert.equal(caseRead.headers['cache-control'], 'no-store');
      const hostedCase = caseRead.json<HostedCaseRead>();
      assert.equal(hostedCase.case.status, 'resolved');
      assert.equal(hostedCase.case.revision, 1);
      assert.equal(hostedCase.owner_display_name, 'Dana D');
      assert.equal(hostedCase.changes.length, 2);
      assert.equal(hostedCase.changes[1]?.principal_id, opMe.principal_id);
      assert.equal(hostedCase.changes[1]?.principal_label, 'Dana D');
      assert.deepEqual(hostedCase.changes[1]?.change, { target: caseId, input: resolveBody });
      const contractRead = {
        v: hostedCase.v, case: hostedCase.case,
        changes: hostedCase.changes.map(({ revision, principal_id, recorded_at, change }) => ({
          revision, principal_id, recorded_at, change,
        })),
      };
      assert.ok(Value.Check(CaseRead, contractRead),
        `hosted case contract: ${JSON.stringify(contractRead)}`);
      assert.equal(caseRead.body.includes('dana.disposition@zoltra.test'), false);
      assert.equal(caseRead.body.includes('zoltra-disposition-1'), false);

      // Prior Finding keeps every elevation field and its open obligation after
      // resolution on the hosted read path.
      const findingsRead = await get(`/api/v1/cases/${caseId}/findings`, viewer);
      assert.equal(findingsRead.statusCode, 200, findingsRead.body);
      const hostedFindings = findingsRead.json<HostedFindingsRead>();
      const findingsContract = {
        v: hostedFindings.v, lab_id: hostedFindings.lab_id, case_id: hostedFindings.case_id,
        findings: hostedFindings.findings.map(contractFinding),
      };
      assert.ok(Value.Check(FindingsRead, findingsContract),
        `findings contract: ${JSON.stringify(findingsContract)}`);
      const readFinding = hostedFindings.findings.find((item) => item.finding_id === finding.finding_id);
      assert.ok(readFinding);
      assert.deepEqual(readFinding, finding);
      assert.deepEqual(readFinding.remaining_obligations, findingInput.remaining_obligations);
      assert.equal(readFinding.owner_principal_id, opMe.principal_id);
      assert.equal(readFinding.owner_label, 'Dana D');
      assert.equal(readFinding.authored_by_label, 'Dana D');

      // The case obligation stays discoverable after resolution and still
      // reports the resolved status, current revision and observation.
      const resolvedObligation = await get(`/api/v1/obligations?case_id=${caseId}`, viewer);
      assert.equal(resolvedObligation.statusCode, 200, resolvedObligation.body);
      const resolvedEntry = resolvedObligation.json<{ obligations: ObligationEntry[] }>().obligations
        .find((entry) => entry.case_id === caseId);
      assert.ok(resolvedEntry);
      assert.equal(resolvedEntry.obligation_id, `obl-${caseId}`);
      assert.equal(resolvedEntry.case_status, 'resolved');
      assert.equal(resolvedEntry.case_revision, 1);
      assert.equal(resolvedEntry.owner, opMe.principal_id);
      assert.equal(resolvedEntry.owner_display_name, 'Dana D');
      assert.equal(resolvedEntry.observation?.ref, obs.ref);

      const queue = await get('/api/v1/queue?view=resolved', viewer);
      assert.equal(queue.statusCode, 200, queue.body);
      const queueItems = queue.json<{ items: Array<{ case_id: string; status: string; revision: number }> }>().items;
      const queued = queueItems.find((item) => item.case_id === caseId);
      assert.ok(queued);
      assert.equal(queued.status, 'resolved');
      assert.equal(queued.revision, 1);

      const changes = await get('/api/v1/changes', viewer);
      assert.equal(changes.statusCode, 200, changes.body);
      const changeRows = changes.json<{ changes: Array<{
        case_id: string; revision: number; change: { target: string; input: Record<string, unknown> };
      }> }>().changes;
      const resolveChange = changeRows.find((row) => row.case_id === caseId && row.revision === 1);
      assert.ok(resolveChange);
      assert.deepEqual(resolveChange.change, { target: caseId, input: resolveBody });

      const shift = await get('/api/v1/shift', viewer);
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftBody = shift.json<{
        cases: Array<{ case_id: string; status: string }>;
        recent_changes: Array<{ case_id: string; revision: number; change: { input: Record<string, unknown> } }>;
        obligations: ObligationEntry[];
      }>();
      assert.equal(shiftBody.cases.find((item) => item.case_id === caseId)?.status, 'resolved');
      assert.equal(
        shiftBody.recent_changes.find((item) => item.case_id === caseId && item.revision === 1)
          ?.change.input.disposition,
        'confirmed_incident',
      );
      assert.equal(
        shiftBody.obligations.find((item) => item.case_id === caseId)?.case_status,
        'resolved',
      );

      // Legacy routine_dispute writer stays accepted through the same hosted route.
      const legacyObs = await store.ingest(connector, disputeRecord('disposition-b-1', 'INV-DISP-B'));
      const legacyOpened = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'disposition-open-b', evidence_ref: legacyObs.ref,
      });
      assert.equal(legacyOpened.statusCode, 201, legacyOpened.body);
      const legacyCaseId = legacyOpened.json<CaseSnapshotView>().case_id;
      const legacyBody = {
        v: '1.0', request_id: 'disposition-resolve-b', expected_revision: 0, kind: 'resolve',
        disposition: 'routine_dispute', reason: 'The billing desk recorded a routine dispute.',
      };
      const legacyResolved = await post(`/api/v1/cases/${legacyCaseId}/changes`, op, legacyBody);
      assert.equal(legacyResolved.statusCode, 200, legacyResolved.body);
      const legacyRead = await get(`/api/v1/cases/${legacyCaseId}`, viewer);
      assert.equal(legacyRead.statusCode, 200, legacyRead.body);
      const legacyCase = legacyRead.json<HostedCaseRead>();
      assert.deepEqual(legacyCase.changes[1]?.change, { target: legacyCaseId, input: legacyBody });

      // Manual client decoder, exercised against the real manual API on the
      // same scratch lab: routine_dispute and non-routine resolutions read back
      // exactly as recorded with every prior case revision; elevated findings
      // stay readable through their projected v1 shape; unknown recorded values
      // remain rejected rather than shown as data.
      const manual = manualApi(
        store, { labId: HOSTED_LAB, principalId: viewerMe.principal_id },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, new Intervene({ pool }),
      );
      try {
        const manualRead = await manual.inject({ method: 'GET', url: `/api/v1/cases/${caseId}` });
        assert.equal(manualRead.statusCode, 200, manualRead.body);
        const manualBody = manualRead.json<unknown>();
        assert.deepEqual(Object.keys(manualBody as Record<string, unknown>).sort(), ['case', 'changes', 'v']);
        assert.ok(Value.Check(CaseRead, manualBody),
          `manual case contract: ${JSON.stringify(manualBody)}`);
        const legacyRawRead = await manual.inject({ method: 'GET', url: `/api/v1/cases/${legacyCaseId}` });
        assert.equal(legacyRawRead.statusCode, 200, legacyRawRead.body);
        const legacyRawBody = legacyRawRead.json<unknown>();
        assert.ok(Value.Check(CaseRead, legacyRawBody),
          `manual legacy case contract: ${JSON.stringify(legacyRawBody)}`);

        const manualClientSource = readFileSync(
          new URL('../../../apps/web/manual-client.js', import.meta.url), 'utf8');
        const fetchStub = async (path: string, init?: Record<string, unknown>) => {
          const reply = await manual.inject({
            method: init?.method === 'POST' ? 'POST' : 'GET',
            url: path,
            headers: (init?.headers as Record<string, string> | undefined) ?? {},
            ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
          });
          return { status: reply.statusCode, json: async () => reply.json<unknown>() };
        };
        const createManualClient = (fetchImpl: (path: string, init?: Record<string, unknown>) => Promise<unknown>) =>
          (runInNewContext(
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
        const client = createManualClient(fetchStub);
        assert.ok(client);

        const legacyManualRead = await client.readCase(legacyCaseId);
        if (!legacyManualRead.ok) {
          assert.fail(`manual client rejected routine_dispute history: ${legacyManualRead.kind}`);
        }
        const legacyClientView = JSON.parse(JSON.stringify(legacyManualRead.value)) as {
          case: { status: string }; changes: Array<{ revision: number; change: { input: Record<string, unknown> } }>;
        };
        assert.deepEqual(legacyClientView, legacyRawBody as typeof legacyClientView);
        assert.equal(legacyClientView.case.status, 'resolved');
        assert.deepEqual(legacyClientView.changes.map((item) => item.revision), [0, 1]);
        assert.equal(legacyClientView.changes[1]?.change.input.disposition, 'routine_dispute');
        assert.deepEqual(legacyClientView.changes[1]?.change.input, legacyBody);

        const nonRoutineManualRead = await client.readCase(caseId);
        if (!nonRoutineManualRead.ok) {
          assert.fail(`manual client rejected confirmed_incident history: ${nonRoutineManualRead.kind}`);
        }
        const clientView = JSON.parse(JSON.stringify(nonRoutineManualRead.value)) as {
          case: { status: string; revision: number };
          changes: Array<{
            revision: number; principal_id: string; recorded_at: string;
            change: { target: string | null; input: Record<string, unknown> };
          }>;
        };
        assert.deepEqual(clientView, manualBody as typeof clientView);
        assert.equal(clientView.case.status, 'resolved');
        assert.equal(clientView.case.revision, 1);
        assert.deepEqual(clientView.changes.map((item) => item.revision), [0, 1]);
        assert.deepEqual(clientView.changes[1]?.change, { target: caseId, input: resolveBody });
        assert.equal(clientView.changes[1]?.change.input.disposition, 'confirmed_incident');
        assert.equal(clientView.changes[1]?.change.input.reason, resolveBody.reason);

        // Unknown stored values stay rejected rather than shown as data.
        const tamperedClient = createManualClient(async (path: string, init?: Record<string, unknown>) => {
          const reply = await fetchStub(path, init);
          if (path === `/api/v1/cases/${caseId}`) {
            const data = JSON.parse(JSON.stringify(manualBody)) as {
              changes: Array<{ change: { input: Record<string, unknown> } }>;
            };
            data.changes[1]!.change.input.disposition = 'escalated';
            return { status: reply.status, json: async () => data };
          }
          return reply;
        });
        assert.ok(tamperedClient);
        const tamperedRead = await tamperedClient.readCase(caseId);
        assert.equal(tamperedRead.ok, false, 'unknown recorded disposition must not be shown as data');
        if (!tamperedRead.ok) assert.equal(tamperedRead.kind, 'unavailable');

        const manualFindings = await client.findings(caseId);
        if (!manualFindings.ok) {
          assert.fail(`manual client could not read projected findings: ${manualFindings.kind}`);
        }
        assert.equal(manualFindings.value.findings.length, 1);
        const manualFinding = manualFindings.value.findings[0]!;
        assert.equal(manualFinding.finding_id, finding.finding_id);
        assert.equal(Object.keys(manualFinding).length, 15);
        for (const key of [
          'impact', 'time_window', 'supported_mappings', 'affected_parties',
          'response', 'remaining_obligations', 'owner_principal_id',
        ]) {
          assert.equal(Object.hasOwn(manualFinding, key), false, key);
        }
      } finally {
        await manual.close();
      }
    } finally {
      await hosted.close();
    }
  });
});
