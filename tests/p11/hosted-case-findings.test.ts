import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import { SourceRecord } from '../../packages/contracts/v1.js';
import {
  FindingInput, FindingView, FindingsRead, type FindingView as ContractFinding,
  type FindingsRead as ContractFindingsRead,
} from '../../packages/contracts/p10.js';
import { Intervene } from '../../packages/p10/intervene.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-case-findings-test-session-secret-at-least-thirty-two-bytes';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;
type HostedFinding = ContractFinding & { authored_by_label: string; owner_label?: string };
type HostedFindingsRead = ContractFindingsRead & {
  labels: Record<string, string>;
  findings: HostedFinding[];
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

test('P16C hosted case findings: operator records and reads an attributed evidence-backed finding on the same case', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const opUser: VerifiedZoltraUser = {
        subject: 'zoltra-finding-1', email: 'opal.finding@zoltra.test', email_verified: true,
        givenName: 'Opal', familyName: 'Finder',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-finding-2', email: 'vic.finding@zoltra.test', email_verified: true,
        givenName: 'Vic', familyName: 'Viewer',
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
      assert.equal(opMe.display_name, 'Opal F');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      // Fictional lab observations and two separate cases in the same lab.
      const obsA = await store.ingest(connector, disputeRecord('finding-a-1', 'INV-FIND-A'));
      const obsB = await store.ingest(connector, disputeRecord('finding-b-1', 'INV-FIND-B'));
      const openedA = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'finding-open-a', evidence_ref: obsA.ref,
      });
      assert.equal(openedA.statusCode, 201, openedA.body);
      const caseA = openedA.json<{ case_id: string }>().case_id;
      const openedB = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'finding-open-b', evidence_ref: obsB.ref,
      });
      assert.equal(openedB.statusCode, 201, openedB.body);
      const caseB = openedB.json<{ case_id: string }>().case_id;

      const input: FindingInput = {
        v: '1.0', request_id: 'finding-1',
        subject: 'Changed supplier payee on INV-FIND-A',
        observed_behavior: 'Approval evidence names a different payee than the current invoice record.',
        severity: 'high',
        why: 'Paying the changed payee could divert a supplier payment.',
        contrary_evidence: [
          'Finance confirmed the supplier change request is still under review.',
          'A second approval record names the original payee.',
        ],
        uncertainty: 'The invoice may be legitimately updated after the approval was recorded.',
        evidence_refs: [obsA.ref],
      };

      // Anonymous callers have no hosted finding route; a read-only member may
      // read but cannot author one.
      for (const [method, url, cookie] of [
        ['GET', `/api/v1/cases/${caseA}/findings`, undefined],
        ['POST', `/api/v1/cases/${caseA}/findings`, undefined],
        ['POST', `/api/v1/cases/${caseA}/findings`, viewer],
      ] as const) {
        const response = method === 'GET' ? await get(url, cookie)
          : await post(url, cookie ?? null, input);
        const expected = cookie === undefined ? 401 : 403;
        assert.equal(response.statusCode, expected, `${method} ${url} ${response.body}`);
        assert.deepEqual(response.json(), {
          error: cookie === undefined ? 'no_session' : 'membership_required',
        });
      }
      const emptyRead = await get(`/api/v1/cases/${caseA}/findings`, viewer);
      assert.equal(emptyRead.statusCode, 200, emptyRead.body);
      assert.equal(emptyRead.headers['cache-control'], 'no-store');
      assert.deepEqual(emptyRead.json(), {
        v: '1.0', lab_id: HOSTED_LAB, case_id: caseA, labels: {}, findings: [],
      });

      // A signed-in member asking for findings on a missing case keeps the
      // manual route's JSON error contract, media type and no-store header.
      const missingRead = await get('/api/v1/cases/case-missing-findings/findings', viewer);
      assert.equal(missingRead.statusCode, 404, missingRead.body);
      assert.match(String(missingRead.headers['content-type'] ?? ''), /^application\/json\b/i);
      assert.equal(missingRead.headers['cache-control'], 'no-store');
      assert.deepEqual(missingRead.json(), { error: 'case_not_found' });

      // Invalid finding shapes and unknown evidence refs never write a row.
      const extraField = await post(`/api/v1/cases/${caseA}/findings`, op, { ...input, extra: true });
      assert.equal(extraField.statusCode, 422, extraField.body);
      assert.deepEqual(extraField.json(), { error: 'invalid_contract' });
      const badEvidence = await post(`/api/v1/cases/${caseA}/findings`, op, {
        ...input, request_id: 'finding-bad-ref', evidence_refs: [randomUUID()],
      });
      assert.equal(badEvidence.statusCode, 422, badEvidence.body);
      assert.deepEqual(badEvidence.json(), { error: 'invalid_evidence_ref' });
      const findingsCount = async () => (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p10_findings WHERE lab_id=$1 AND case_id=$2::uuid',
        [HOSTED_LAB, caseA])).rows[0]!.n;
      assert.equal(await findingsCount(), 0);

      // Operator creates the finding through the hosted route; the stored and
      // returned contract fields keep the exact author, time and evidence.
      const createdResponse = await post(`/api/v1/cases/${caseA}/findings`, op, input);
      assert.equal(createdResponse.statusCode, 200, createdResponse.body);
      assert.equal(createdResponse.headers['cache-control'], 'no-store');
      const created = createdResponse.json<HostedFinding>();
      assert.ok(Value.Check(FindingView, contractFinding(created)),
        `finding contract: ${JSON.stringify(contractFinding(created))}`);
      assert.match(created.finding_id, /^fnd-/);
      assert.equal(created.v, '1.0');
      assert.equal(created.lab_id, HOSTED_LAB);
      assert.equal(created.case_id, caseA);
      assert.equal(created.subject, input.subject);
      assert.equal(created.observed_behavior, input.observed_behavior);
      assert.equal(created.severity, input.severity);
      assert.equal(created.why, input.why);
      assert.deepEqual(created.contrary_evidence, input.contrary_evidence);
      assert.equal(created.uncertainty, input.uncertainty);
      assert.deepEqual(created.evidence_refs, [obsA.ref]);
      assert.equal(created.authored_by, opMe.principal_id);
      assert.equal(new Date(created.recorded_at).toISOString(), created.recorded_at);
      assert.equal(created.corrects_finding_id, null);
      assert.deepEqual(created.correction_ids, []);
      assert.equal(created.authored_by_label, 'Opal F');
      assert.equal(createdResponse.body.includes('opal.finding@zoltra.test'), false);
      assert.equal(createdResponse.body.includes('zoltra-finding-1'), false);
      assert.equal(await findingsCount(), 1);

      // An identical retry returns the same stored finding without a second row;
      // changed content under the same request ID is a conflict.
      const retried = await post(`/api/v1/cases/${caseA}/findings`, op, input);
      assert.equal(retried.statusCode, 200, retried.body);
      assert.deepEqual(retried.json(), created);
      assert.equal(await findingsCount(), 1);
      const conflicted = await post(`/api/v1/cases/${caseA}/findings`, op, {
        ...input, severity: 'low',
      });
      assert.equal(conflicted.statusCode, 409, conflicted.body);
      assert.deepEqual(conflicted.json(), { error: 'request_conflict' });
      assert.equal(await findingsCount(), 1);

      // A read-only member reads the same case record back with the exact
      // contract values, plus the server-resolved author label.
      const readResponse = await get(`/api/v1/cases/${caseA}/findings`, viewer);
      assert.equal(readResponse.statusCode, 200, readResponse.body);
      assert.equal(readResponse.headers['cache-control'], 'no-store');
      const read = readResponse.json<HostedFindingsRead>();
      const readContract = {
        v: read.v, lab_id: read.lab_id, case_id: read.case_id,
        findings: read.findings.map(contractFinding),
      };
      assert.ok(Value.Check(FindingsRead, readContract),
        `findings contract: ${JSON.stringify(readContract)}`);
      assert.equal(read.findings.length, 1);
      assert.deepEqual(read.findings[0], created);
      assert.deepEqual(read.labels, { [opMe.principal_id]: 'Opal F' });
      assert.equal(readResponse.body.includes('opal.finding@zoltra.test'), false);
      assert.equal(readResponse.body.includes('zoltra-finding-1'), false);

      // The finding belongs only to its own case and does not revise the case
      // record or add a case change entry.
      const otherRead = await get(`/api/v1/cases/${caseB}/findings`, viewer);
      assert.equal(otherRead.statusCode, 200, otherRead.body);
      assert.deepEqual(otherRead.json(), {
        v: '1.0', lab_id: HOSTED_LAB, case_id: caseB, labels: {}, findings: [],
      });
      const caseRead = await get(`/api/v1/cases/${caseA}`, viewer);
      assert.equal(caseRead.statusCode, 200, caseRead.body);
      const caseBody = caseRead.json<{ case: { revision: number }; changes: unknown[] }>();
      assert.equal(caseBody.case.revision, 0);
      assert.equal(caseBody.changes.length, 1);

      // Renaming the author updates the resolved label only; attribution and
      // recording time stay as stored.
      const renamed = await hosted.inject({
        method: 'PATCH', url: '/api/v1/me', headers: { cookie: op },
        payload: { display_name: 'Opal Night' },
      });
      assert.equal(renamed.statusCode, 200, renamed.body);
      const renamedRead = await get(`/api/v1/cases/${caseA}/findings`, viewer);
      assert.equal(renamedRead.statusCode, 200, renamedRead.body);
      const afterRename = renamedRead.json<HostedFindingsRead>();
      assert.equal(afterRename.findings[0]?.finding_id, created.finding_id);
      assert.equal(afterRename.findings[0]?.authored_by, opMe.principal_id);
      assert.equal(afterRename.findings[0]?.recorded_at, created.recorded_at);
      assert.equal(afterRename.findings[0]?.authored_by_label, 'Opal Night');
      assert.equal(afterRename.labels[opMe.principal_id], 'Opal Night');
    } finally {
      await hosted.close();
    }
  });
});

test('P16C hosted finding elevation: explicit elevation facts stay on the same finding, gaps stay absent and labels stay display-only', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const opUser: VerifiedZoltraUser = {
        subject: 'zoltra-elevation-1', email: 'orla.elevation@zoltra.test', email_verified: true,
        givenName: 'Orla', familyName: 'Elevator',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-elevation-2', email: 'vera.elevation@zoltra.test', email_verified: true,
        givenName: 'Vera', familyName: 'Viewer',
      };
      const ownerUser: VerifiedZoltraUser = {
        subject: 'zoltra-elevation-3', email: 'owen.owner@zoltra.test', email_verified: true,
        givenName: 'Owen', familyName: 'Owner',
      };
      const op = await signIn(hosted, provider, opUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const owner = await signIn(hosted, provider, ownerUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const opMe = await meOf(op);
      const viewerMe = await meOf(viewer);
      const ownerMe = await meOf(owner);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      const obs = await store.ingest(connector, disputeRecord('elevation-a-1', 'INV-ELEV-A'));
      const opened = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'elevation-open-a', evidence_ref: obs.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;

      const legacyInput: FindingInput = {
        v: '1.0', request_id: 'elevation-legacy-1',
        subject: 'Changed supplier payee on INV-ELEV-A',
        observed_behavior: 'Approval evidence names a different payee than the invoice record.',
        severity: 'medium',
        why: 'Paying the changed payee could divert a supplier payment.',
        contrary_evidence: [],
        uncertainty: 'The invoice may be legitimately updated after approval.',
        evidence_refs: [obs.ref],
      };
      const legacyResponse = await post(`/api/v1/cases/${caseId}/findings`, op, legacyInput);
      assert.equal(legacyResponse.statusCode, 200, legacyResponse.body);
      const legacy = legacyResponse.json<HostedFinding>();
      assert.ok(Value.Check(FindingView, contractFinding(legacy)));
      for (const key of [
        'impact', 'time_window', 'supported_mappings', 'affected_parties',
        'response', 'remaining_obligations', 'owner_principal_id', 'owner_label',
      ]) {
        assert.equal(Object.hasOwn(legacy, key), false, key);
      }
      assert.equal(legacy.authored_by_label, 'Orla E');

      const elevationInput: FindingInput = {
        ...legacyInput,
        request_id: 'elevation-1',
        impact: 'One supplier payment could be misdirected during Finance review.',
        time_window: { start: '2026-12-20T08:00:00.000Z', end: null },
        supported_mappings: [{
          framework: 'attack-enterprise', release: 'v20.1',
          technique_id: 'T1565', tactic_id: 'TA0040',
          evidence_refs: [obs.ref],
          why: 'Finance readback shows the invoice amount was changed after approval.',
        }],
        affected_parties: [
          { name: 'Copperline Org A', kind: 'organization', detail: 'Invoice owner' },
          { name: 'Northwind Supplies', kind: 'supplier' },
        ],
        response: {
          summary: 'Analyst recorded the requested response without claiming execution.',
          action_ids: [],
        },
        remaining_obligations: [
          {
            summary: 'Finance confirms whether the payee change request was approved.',
            owner_principal_id: opMe.principal_id,
            due_at: '2026-12-22T06:00:00.000Z',
          },
          {
            summary: 'Owner and due time are not yet recorded.',
            owner_principal_id: null,
            due_at: null,
          },
        ],
        owner_principal_id: ownerMe.principal_id,
      };
      const createdResponse = await post(`/api/v1/cases/${caseId}/findings`, op, elevationInput);
      assert.equal(createdResponse.statusCode, 200, createdResponse.body);
      assert.equal(createdResponse.headers['cache-control'], 'no-store');
      const created = createdResponse.json<HostedFinding>();
      assert.ok(Value.Check(FindingView, contractFinding(created)),
        `finding contract: ${JSON.stringify(contractFinding(created))}`);
      assert.equal(created.impact, elevationInput.impact);
      assert.deepEqual(created.time_window, elevationInput.time_window);
      assert.deepEqual(created.supported_mappings, elevationInput.supported_mappings);
      assert.deepEqual(created.affected_parties, elevationInput.affected_parties);
      assert.deepEqual(created.response, elevationInput.response);
      assert.deepEqual(created.remaining_obligations, elevationInput.remaining_obligations);
      assert.equal(created.owner_principal_id, ownerMe.principal_id);
      assert.equal(created.owner_label, 'Owen O');
      assert.equal(created.authored_by, opMe.principal_id);
      assert.equal(created.authored_by_label, 'Orla E');
      assert.equal(createdResponse.body.includes('orla.elevation@zoltra.test'), false);
      assert.equal(createdResponse.body.includes('zoltra-elevation-1'), false);

      const findingsCount = async () => (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p10_findings WHERE lab_id=$1 AND case_id=$2::uuid',
        [HOSTED_LAB, caseId])).rows[0]!.n;
      assert.equal(await findingsCount(), 2);
      const retried = await post(`/api/v1/cases/${caseId}/findings`, op, elevationInput);
      assert.equal(retried.statusCode, 200, retried.body);
      assert.deepEqual(retried.json(), created);
      assert.equal(await findingsCount(), 2);

      const readResponse = await get(`/api/v1/cases/${caseId}/findings`, viewer);
      assert.equal(readResponse.statusCode, 200, readResponse.body);
      const read = readResponse.json<HostedFindingsRead>();
      const readContract = {
        v: read.v, lab_id: read.lab_id, case_id: read.case_id,
        findings: read.findings.map(contractFinding),
      };
      assert.ok(Value.Check(FindingsRead, readContract),
        `findings contract: ${JSON.stringify(readContract)}`);
      assert.equal(read.findings.length, 2);
      assert.deepEqual(read.findings.find((item) => item.finding_id === legacy.finding_id), legacy);
      assert.deepEqual(read.findings.find((item) => item.finding_id === created.finding_id), created);
      assert.deepEqual(read.labels, {
        [opMe.principal_id]: 'Orla E',
        [ownerMe.principal_id]: 'Owen O',
      });
      assert.equal(readResponse.body.includes('orla.elevation@zoltra.test'), false);
      assert.equal(readResponse.body.includes('zoltra-elevation-1'), false);

      // The same mixed case stays readable through the existing closed manual v1
      // reader while the hosted read above keeps every elevation field.
      const manual = manualApi(
        store, { labId: HOSTED_LAB, principalId: viewerMe.principal_id },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, new Intervene({ pool }),
      );
      try {
        const manualClientSource = readFileSync(
          new URL('../../../apps/web/manual-client.js', import.meta.url), 'utf8');
        const requested: string[] = [];
        const fetchStub = async (path: string, init?: Record<string, unknown>) => {
          requested.push(path);
          const reply = await manual.inject({
            method: init?.method === 'POST' ? 'POST' : 'GET',
            url: path,
            ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
          });
          return { status: reply.statusCode, json: async () => reply.json<unknown>() };
        };
        const createManualClient = runInNewContext(
          `${manualClientSource}\n;createManualClient`,
          {
            document: {
              head: {
                querySelectorAll: (selector: string) => selector === 'meta[name="ares-test-profile"]'
                  ? [{ content: 'p05b-manual' }] : [],
              },
            },
            location: { origin: 'http://ares.p05b.test' },
            fetch: fetchStub,
            URLSearchParams,
            crypto: globalThis.crypto,
          },
        ) as () => {
          findings(caseId: string): Promise<
            { ok: true; value: { findings: Array<{ finding_id: string }> } }
            | { ok: false; kind: string }
          >;
        } | null;
        const reader = createManualClient();
        assert.ok(reader);
        const manualRead = await reader.findings(caseId);
        if (!manualRead.ok) {
          assert.fail(`existing manual reader rejected the mixed case: ${manualRead.kind}`);
        }
        assert.deepEqual(requested, [`/api/v1/cases/${caseId}/findings`]);
        assert.deepEqual(
          manualRead.value.findings.map((item) => item.finding_id).sort(),
          [legacy.finding_id, created.finding_id].sort(),
        );
      } finally {
        await manual.close();
      }

      const caseRead = await get(`/api/v1/cases/${caseId}`, viewer);
      assert.equal(caseRead.statusCode, 200, caseRead.body);
      const caseBody = caseRead.json<{ case: { revision: number }; changes: unknown[] }>();
      assert.equal(caseBody.case.revision, 0);
      assert.equal(caseBody.changes.length, 1);

      const bad = (requestId: string, overrides: Record<string, unknown>) => ({
        ...elevationInput, request_id: requestId, ...overrides,
      });
      for (const [requestId, overrides, error] of [
        ['elevation-bad-window', {
          time_window: { start: '2026-12-20T09:00:00.000Z', end: '2026-12-20T08:00:00.000Z' },
        }, 'invalid_time_window'],
        ['elevation-bad-date', {
          time_window: { start: '2026-02-30T00:00:00.000Z', end: null },
        }, 'invalid_time_window'],
        ['elevation-bad-mapping', {
          supported_mappings: [{
            framework: 'attack-enterprise', release: 'v20.1',
            technique_id: 'T9999', tactic_id: 'TA0040',
            evidence_refs: [obs.ref], why: 'Unsupported technique.',
          }],
        }, 'invalid_mapping'],
        ['elevation-bad-action', {
          response: { summary: 'Unknown action.', action_ids: ['act-missing'] },
        }, 'invalid_action_ref'],
        ['elevation-bad-owner', { owner_principal_id: 'ghost' }, 'invalid_owner'],
        ['elevation-bad-extra', {
          affected_parties: [{ name: 'Copperline Org A', extra: true }],
        }, 'invalid_contract'],
      ] as const) {
        const response = await post(`/api/v1/cases/${caseId}/findings`, op, bad(requestId, overrides));
        assert.equal(response.statusCode, 422, `${requestId} ${response.body}`);
        assert.deepEqual(response.json(), { error });
      }
      const viewerWrite = await post(`/api/v1/cases/${caseId}/findings`, viewer,
        bad('elevation-viewer', {}));
      assert.equal(viewerWrite.statusCode, 403, viewerWrite.body);
      assert.deepEqual(viewerWrite.json(), { error: 'membership_required' });
      assert.equal(await findingsCount(), 2);
    } finally {
      await hosted.close();
    }
  });
});
