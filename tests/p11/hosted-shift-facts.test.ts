import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB, HostedApprovals } from '../../apps/api/hosted.js';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import {
  AuthorityView, PauseStateView, StandingGrant,
  type PauseStateView as PauseView, type StandingGrant as Grant,
} from '../../packages/contracts/p08.js';
import type { SourceRecord } from '../../packages/contracts/v1.js';
import {
  type FindingInput, type FindingView,
} from '../../packages/contracts/p10.js';
import { BoundedActions, type GrantEffectiveState } from '../../packages/p08/actions.js';
import { baseConfig, staffConfig, STAFF } from '../p03/fixture.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-shift-facts-test-session-secret-at-least-thirty-two-bytes';
const EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
];
const FINANCE_ID = 'p16.finance@org-a.ares.test';
const BILLING_ID = 'p16.billing@org-a.ares.test';
const TOOL_CONFIG = baseConfig({
  labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
  erpBaseUrl: 'http://127.0.0.1:18080', siteId: 'org-a', company: 'Org A Customer Books',
  timeZone: 'UTC',
  staff: [
    staffConfig({ staff: STAFF.supportA, role: 'support', zammad_user_id: 7, zammad_login: 'support.agent@ares.test' }),
    staffConfig({ staff: STAFF.financeA, role: 'finance', erp_account: { site_id: 'org-a', erp_user_id: FINANCE_ID } }),
    staffConfig({ staff: STAFF.billingA, role: 'billing', erp_account: { site_id: 'org-a', erp_user_id: BILLING_ID } }),
  ],
  overrides: { workflow: {
    site_id: 'org-a', state_field: 'workflow_state', hold_field: 'on_hold',
    eligible_state: 'Pending Hold Review', held_state: 'Approved Hold',
    action: 'Approve Hold', release_action: 'Release Hold',
    allowed_role: 'P03 Finance', allow_self_approval: false,
    expected_post_docstatus: 1, payable_statuses: ['Unpaid', 'Overdue', 'Partly Paid'],
  } },
});

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;
type EffectiveGrant = Grant & { effective_state: GrantEffectiveState; effective_until: string | null };
type HostedAuthority = {
  v: string; lab_id: string; checked_at: string; grants: EffectiveGrant[]; pauses: PauseView;
};
type SeverityFields = { assessed_severity: string | null; finding_id: string | null };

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

async function meOf(hosted: Hosted, cookie: string) {
  const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ principal_id: string; role: string; display_name: string }>();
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

function findingInput(
  requestId: string, severity: FindingInput['severity'], evidenceRef: string,
  overrides: Partial<FindingInput> = {},
): FindingInput {
  return {
    v: '1.0', request_id: requestId,
    subject: 'Changed supplier payee on the disputed invoice',
    observed_behavior: 'Approval evidence names a different payee than the current invoice record.',
    severity,
    why: 'Paying the changed payee could divert a supplier payment.',
    contrary_evidence: ['Finance confirmed the supplier change request is still under review.'],
    uncertainty: 'The invoice may legitimately change after approval.',
    evidence_refs: [evidenceRef],
    ...overrides,
  };
}

async function insertFindingRow(
  pool: Pool,
  args: {
    labId: string; findingId: string; caseId: string; principalId: string; requestId: string;
    correctsFindingId?: string | null; severity: string; recordedAt: string;
    template: Record<string, unknown>;
  },
) {
  const body = {
    ...args.template,
    finding_id: args.findingId,
    lab_id: args.labId,
    case_id: args.caseId,
    severity: args.severity,
    authored_by: args.principalId,
    recorded_at: args.recordedAt,
    corrects_finding_id: args.correctsFindingId ?? null,
    correction_ids: [],
  };
  await pool.query(`
    INSERT INTO p10_findings(
      lab_id, finding_id, case_id, principal_id, request_id, corrects_finding_id,
      request, body, recorded_at)
    VALUES ($1,$2,$3::uuid,$4,$5,$6,'{}'::jsonb,$7::jsonb,$8)`, [
    args.labId, args.findingId, args.caseId, args.principalId, args.requestId,
    args.correctsFindingId ?? null, JSON.stringify(body), args.recordedAt,
  ]);
}

test('P16 shift facts: queue, shift and obligations carry the highest standing assessed severity and finding id per case', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-26T10:00:00.000Z');
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true, nowMs: () => clock,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-op', email: 'opal.shiftfacts@zoltra.test', email_verified: true,
        givenName: 'Opal', familyName: 'Shiftfacts',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-viewer', email: 'vic.shiftfacts@zoltra.test', email_verified: true,
        givenName: 'Vic', familyName: 'Viewer',
      });
      const opMe = await meOf(hosted, op);
      const viewerMe = await meOf(hosted, viewer);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {},
        payload: payload as Record<string, unknown>,
      });
      const openCase = async (nativeId: string, invoice: string, requestId: string) => {
        const obs = await store.ingest(connector, disputeRecord(nativeId, invoice));
        const opened = await post('/api/v1/cases', op, {
          v: '1.0', request_id: requestId, evidence_ref: obs.ref,
        });
        assert.equal(opened.statusCode, 201, opened.body);
        return { obs, caseId: opened.json<{ case_id: string }>().case_id };
      };
      const writeFinding = async (caseId: string, evidenceRef: string, input: FindingInput) => {
        const response = await post(`/api/v1/cases/${caseId}/findings`, op, input);
        assert.equal(response.statusCode, 200, response.body);
        return response.json<FindingView>();
      };

      // Ranking: higher recorded severity wins regardless of recording order.
      const ranked = await openCase('shift-rank-1', 'INV-SHIFT-RANK', 'shift-open-rank');
      const rankInfo = await writeFinding(ranked.caseId, ranked.obs.ref,
        findingInput('rank-info', 'informational', ranked.obs.ref));
      const rankHigh = await writeFinding(ranked.caseId, ranked.obs.ref,
        findingInput('rank-high', 'high', ranked.obs.ref));
      await writeFinding(ranked.caseId, ranked.obs.ref,
        findingInput('rank-medium', 'medium', ranked.obs.ref));
      assert.notEqual(rankInfo.finding_id, rankHigh.finding_id);

      // Correction chain A <- B <- C: only C stands; another standing finding
      // on the same case still competes by severity.
      const corrected = await openCase('shift-corr-1', 'INV-SHIFT-CORR', 'shift-open-corr');
      const corrA = await writeFinding(corrected.caseId, corrected.obs.ref,
        findingInput('corr-a', 'critical', corrected.obs.ref));
      clock += 1000;
      const corrBResponse = await post(`/api/v1/findings/${corrA.finding_id}/corrections`, op, {
        ...findingInput('corr-b', 'low', corrected.obs.ref),
        subject: 'Correction: the approval record is still under Finance review',
      });
      assert.equal(corrBResponse.statusCode, 200, corrBResponse.body);
      const corrB = corrBResponse.json<FindingView>();
      assert.equal(corrB.corrects_finding_id, corrA.finding_id);
      clock += 1000;
      const corrCResponse = await post(`/api/v1/findings/${corrB.finding_id}/corrections`, op, {
        ...findingInput('corr-c', 'medium', corrected.obs.ref),
        subject: 'Correction: revised reviewed exposure remains medium',
      });
      assert.equal(corrCResponse.statusCode, 200, corrCResponse.body);
      const corrC = corrCResponse.json<FindingView>();
      assert.equal(corrC.corrects_finding_id, corrB.finding_id);
      const corrOther = await writeFinding(corrected.caseId, corrected.obs.ref,
        findingInput('corr-other', 'critical', corrected.obs.ref, {
          subject: 'Independent standing finding on the same case',
        }));

      // Deterministic ties among standing findings: oldest recorded_at wins,
      // then finding_id ascending. Rows are inserted directly because stored
      // findings are immutable and the writer clock cannot create exact ties.
      const tied = await openCase('shift-tie-1', 'INV-SHIFT-TIE', 'shift-open-tie');
      const aged = await openCase('shift-age-1', 'INV-SHIFT-AGE', 'shift-open-age');
      const { rows: [templateRow] } = await pool.query<{ body: Record<string, unknown> }>(
        'SELECT body FROM p10_findings WHERE lab_id=$1 AND finding_id=$2',
        [HOSTED_LAB, rankHigh.finding_id]);
      assert.ok(templateRow);
      const template = templateRow.body;
      await insertFindingRow(pool, {
        labId: HOSTED_LAB, findingId: 'fnd-tie-b', caseId: tied.caseId,
        principalId: opMe.principal_id, requestId: 'tie-insert-b', severity: 'medium',
        recordedAt: '2026-12-26T09:00:00.000Z', template,
      });
      await insertFindingRow(pool, {
        labId: HOSTED_LAB, findingId: 'fnd-tie-a', caseId: tied.caseId,
        principalId: opMe.principal_id, requestId: 'tie-insert-a', severity: 'medium',
        recordedAt: '2026-12-26T09:00:00.000Z', template,
      });
      await insertFindingRow(pool, {
        labId: HOSTED_LAB, findingId: 'fnd-age-a', caseId: aged.caseId,
        principalId: opMe.principal_id, requestId: 'age-insert-a', severity: 'low',
        recordedAt: '2026-12-26T09:05:00.000Z', template,
      });
      await insertFindingRow(pool, {
        labId: HOSTED_LAB, findingId: 'fnd-age-z', caseId: aged.caseId,
        principalId: opMe.principal_id, requestId: 'age-insert-z', severity: 'low',
        recordedAt: '2026-12-26T08:00:00.000Z', template,
      });

      // Same-invoice cases stay distinct: no severity or id crosses between them.
      const sameObsA = await store.ingest(connector, disputeRecord('shift-same-1', 'INV-SHIFT-SAME'));
      const openSameA = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'shift-open-same-a', evidence_ref: sameObsA.ref,
      });
      assert.equal(openSameA.statusCode, 201, openSameA.body);
      const sameA = openSameA.json<{ case_id: string }>().case_id;
      const sameObsB = await store.ingest(connector, disputeRecord('shift-same-2', 'INV-SHIFT-SAME'));
      const openSameB = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'shift-open-same-b', evidence_ref: sameObsB.ref,
      });
      assert.equal(openSameB.statusCode, 201, openSameB.body);
      const sameB = openSameB.json<{ case_id: string }>().case_id;
      const sameFindingA = await writeFinding(sameA, sameObsA.ref,
        findingInput('same-a', 'critical', sameObsA.ref));
      const sameFindingB = await writeFinding(sameB, sameObsB.ref,
        findingInput('same-b', 'informational', sameObsB.ref));

      // A case with no finding stays explicitly unassessed.
      const unassessed = await openCase('shift-none-1', 'INV-SHIFT-NONE', 'shift-open-none');

      // Another lab's finding (even one naming this lab's finding as corrected)
      // never changes this lab's standing set.
      const otherObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' },
        disputeRecord('shift-other-1', 'INV-SHIFT-OTHER'));
      const otherCase = randomUUID();
      await pool.query(`
        INSERT INTO cases(lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner)
        VALUES ('other-lab', $1::uuid, 'org-a', 'billing', 'INV-SHIFT-OTHER', $2::uuid, 'outsider')`,
      [otherCase, otherObs.ref]);
      await insertFindingRow(pool, {
        labId: 'other-lab', findingId: 'fnd-other-critical', caseId: otherCase,
        principalId: 'outsider', requestId: 'other-insert-1', severity: 'critical',
        recordedAt: '2026-12-26T07:00:00.000Z', template, correctsFindingId: rankHigh.finding_id,
      });

      const expected = new Map<string, SeverityFields>([
        [ranked.caseId, { assessed_severity: 'high', finding_id: rankHigh.finding_id }],
        [corrected.caseId, { assessed_severity: 'critical', finding_id: corrOther.finding_id }],
        [tied.caseId, { assessed_severity: 'medium', finding_id: 'fnd-tie-a' }],
        [aged.caseId, { assessed_severity: 'low', finding_id: 'fnd-age-z' }],
        [sameA, { assessed_severity: 'critical', finding_id: sameFindingA.finding_id }],
        [sameB, { assessed_severity: 'informational', finding_id: sameFindingB.finding_id }],
        [unassessed.caseId, { assessed_severity: null, finding_id: null }],
      ]);
      assert.notEqual(sameA, sameB);
      assert.notEqual(sameFindingA.finding_id, sameFindingB.finding_id);

      // Anonymous list reads stay refused; a read-only viewer may list.
      for (const url of ['/api/v1/queue', '/api/v1/shift', '/api/v1/obligations']) {
        const denied = await get(url);
        assert.equal(denied.statusCode, 401, `${url} ${denied.body}`);
        assert.equal(denied.headers['cache-control'], 'no-store');
        assert.deepEqual(denied.json(), { error: 'no_session' });
      }

      const queueResponse = await get('/api/v1/queue', viewer);
      assert.equal(queueResponse.statusCode, 200, queueResponse.body);
      assert.equal(queueResponse.headers['cache-control'], 'no-store');
      const queueItems = queueResponse.json<{
        items: Array<{ case_id: string; scope: { native_invoice_id: string } } & SeverityFields>;
      }>().items;
      const queueById = new Map(queueItems.map((item) => [item.case_id, item]));
      assert.equal(queueById.has(otherCase), false);
      for (const [caseId, fields] of expected) {
        const item = queueById.get(caseId);
        assert.ok(item, `queue missing case ${caseId}`);
        assert.ok(Object.hasOwn(item, 'assessed_severity'));
        assert.ok(Object.hasOwn(item, 'finding_id'));
        assert.equal(item.assessed_severity, fields.assessed_severity, `queue severity ${caseId}`);
        assert.equal(item.finding_id, fields.finding_id, `queue finding ${caseId}`);
      }
      assert.equal(queueById.get(sameA)?.scope.native_invoice_id, 'INV-SHIFT-SAME');
      assert.equal(queueById.get(sameB)?.scope.native_invoice_id, 'INV-SHIFT-SAME');

      const shiftResponse = await get('/api/v1/shift', viewer);
      assert.equal(shiftResponse.statusCode, 200, shiftResponse.body);
      assert.equal(shiftResponse.headers['cache-control'], 'no-store');
      const shiftBody = shiftResponse.json<{
        cases: Array<{ case_id: string } & SeverityFields>;
        obligations: Array<{ case_id: string } & SeverityFields>;
      }>();
      const shiftCases = new Map(shiftBody.cases.map((item) => [item.case_id, item]));
      const shiftObligations = new Map(shiftBody.obligations.map((item) => [item.case_id, item]));
      for (const [caseId, fields] of expected) {
        const shiftCase = shiftCases.get(caseId);
        assert.ok(shiftCase, `shift missing case ${caseId}`);
        assert.equal(shiftCase.assessed_severity, fields.assessed_severity);
        assert.equal(shiftCase.finding_id, fields.finding_id);
        const shiftObligation = shiftObligations.get(caseId);
        assert.ok(shiftObligation, `shift missing obligation ${caseId}`);
        assert.equal(shiftObligation.assessed_severity, fields.assessed_severity);
        assert.equal(shiftObligation.finding_id, fields.finding_id);
      }

      const obligationResponse = await get('/api/v1/obligations', viewer);
      assert.equal(obligationResponse.statusCode, 200, obligationResponse.body);
      assert.equal(obligationResponse.headers['cache-control'], 'no-store');
      const obligations = obligationResponse.json<{
        obligations: Array<{ case_id: string } & SeverityFields>;
      }>().obligations;
      const obligationsById = new Map(obligations.map((item) => [item.case_id, item]));
      for (const [caseId, fields] of expected) {
        const obligation = obligationsById.get(caseId);
        assert.ok(obligation, `obligations missing case ${caseId}`);
        assert.equal(obligation.assessed_severity, fields.assessed_severity);
        assert.equal(obligation.finding_id, fields.finding_id);
      }

      const filtered = await get(`/api/v1/obligations?case_id=${sameB}`, viewer);
      assert.equal(filtered.statusCode, 200, filtered.body);
      const filteredBody = filtered.json<{
        obligations: Array<{ case_id: string } & SeverityFields>;
      }>();
      assert.equal(filteredBody.obligations.length, 1);
      assert.equal(filteredBody.obligations[0]?.case_id, sameB);
      assert.equal(filteredBody.obligations[0]?.assessed_severity, 'informational');
      assert.equal(filteredBody.obligations[0]?.finding_id, sameFindingB.finding_id);
    } finally {
      await hosted.close();
    }
  });
});

test('P16 shift facts: malformed or missing finding severity fails list reads with 500 no-store instead of unassessed', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-bad', email: 'bo.shiftfacts@zoltra.test', email_verified: true,
        givenName: 'Bo', familyName: 'Badseverity',
      });
      const opMe = await meOf(hosted, op);
      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: { cookie }, payload: payload as Record<string, unknown>,
      });
      const openedA = await store.ingest(connector, disputeRecord('shift-bad-1', 'INV-SHIFT-BAD-A'));
      const openA = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'shift-open-bad-a', evidence_ref: openedA.ref,
      });
      assert.equal(openA.statusCode, 201, openA.body);
      const badA = openA.json<{ case_id: string }>().case_id;
      const openedB = await store.ingest(connector, disputeRecord('shift-bad-2', 'INV-SHIFT-BAD-B'));
      const openB = await post('/api/v1/cases', op, {
        v: '1.0', request_id: 'shift-open-bad-b', evidence_ref: openedB.ref,
      });
      assert.equal(openB.statusCode, 201, openB.body);
      const badB = openB.json<{ case_id: string }>().case_id;

      // Before corrupt rows exist, the case reads as unassessed (200 null).
      const baseline = await get('/api/v1/queue', op);
      assert.equal(baseline.statusCode, 200, baseline.body);
      const baselineItem = baseline.json<{ items: Array<{ case_id: string } & SeverityFields> }>()
        .items.find((item) => item.case_id === badA);
      assert.deepEqual(baselineItem && {
        assessed_severity: baselineItem.assessed_severity, finding_id: baselineItem.finding_id,
      }, { assessed_severity: null, finding_id: null });

      await pool.query(`
        INSERT INTO p10_findings(
          lab_id, finding_id, case_id, principal_id, request_id, corrects_finding_id,
          request, body, recorded_at)
        VALUES
          ($1, 'fnd-bad-enum', $2::uuid, $3, 'bad-enum', NULL, '{}'::jsonb,
           '{"severity":"urgent"}'::jsonb, '2026-12-26T10:00:00.000Z'),
          ($1, 'fnd-bad-missing', $4::uuid, $3, 'bad-missing', NULL, '{}'::jsonb,
           '{}'::jsonb, '2026-12-26T10:00:00.000Z')`,
      [HOSTED_LAB, badA, opMe.principal_id, badB]);

      for (const url of ['/api/v1/queue', '/api/v1/shift', '/api/v1/obligations']) {
        const response = await get(url, op);
        assert.equal(response.statusCode, 500, `${url} ${response.body}`);
        assert.equal(response.headers['cache-control'], 'no-store', url);
        assert.deepEqual(response.json(), { error: 'hosted_operation_failed' });
      }
    } finally {
      await hosted.close();
    }
  });
});

test('P16 shift facts: an unreadable findings store fails list reads with 500 no-store instead of reporting unassessed', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-missing', email: 'mo.shiftfacts@zoltra.test', email_verified: true,
        givenName: 'Mo', familyName: 'Missingstore',
      });
      const get = (url: string) => hosted.inject({ method: 'GET', url, headers: { cookie: op } });
      const obs = await store.ingest(connector, disputeRecord('shift-fail-1', 'INV-SHIFT-FAIL'));
      const opened = await hosted.inject({
        method: 'POST', url: '/api/v1/cases', headers: { cookie: op },
        payload: { v: '1.0', request_id: 'shift-open-fail', evidence_ref: obs.ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const ok = await get('/api/v1/queue');
      assert.equal(ok.statusCode, 200, ok.body);

      await pool.query('ALTER TABLE p10_findings RENAME TO p10_findings_unavailable');
      for (const url of ['/api/v1/queue', '/api/v1/shift', '/api/v1/obligations']) {
        const response = await get(url);
        assert.equal(response.statusCode, 500, `${url} ${response.body}`);
        assert.equal(response.headers['cache-control'], 'no-store', url);
        assert.deepEqual(response.json(), { error: 'hosted_operation_failed' });
      }
    } finally {
      await hosted.close();
    }
  });
});

test('P16 shift facts: hosted authority reports server-clock effective grant state and pauses while the manual contract stays unchanged', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    let clock = Date.parse('2026-12-26T12:00:00.000Z');
    const iso = (ms: number) => new Date(ms).toISOString();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
      p03Config: TOOL_CONFIG, nowMs: () => clock,
    });
    try {
      const owner = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-owner', email: 'owen.shiftfacts@zoltra.test', email_verified: true,
        givenName: 'Owen', familyName: 'Owner',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-auth-viewer', email: 'vera.shiftfacts@zoltra.test', email_verified: true,
        givenName: 'Vera', familyName: 'Viewer',
      });
      const ownerMe = await meOf(hosted, owner);
      const viewerMe = await meOf(hosted, viewer);
      await pool.query("UPDATE memberships SET role='owner' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, ownerMe.principal_id]);
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {},
        payload: payload as Record<string, unknown>,
      });
      const authorityOf = async (cookie?: string) => {
        const response = await get('/api/v1/authority', cookie);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.headers['cache-control'], 'no-store');
        const body = response.json<HostedAuthority>();
        assert.equal(body.v, '1.0');
        assert.equal(body.lab_id, HOSTED_LAB);
        assert.equal(body.checked_at, iso(clock));
        assert.ok(Value.Check(PauseStateView, body.pauses),
          `pause view: ${JSON.stringify(body.pauses)}`);
        for (const grant of body.grants) {
          const { effective_state: _state, effective_until: _until, ...legacy } = grant;
          assert.ok(Value.Check(StandingGrant, legacy),
            `legacy grant contract: ${JSON.stringify(legacy)}`);
        }
        return body;
      };
      const statesOf = (body: HostedAuthority) => new Map(body.grants.map((grant) => [
        grant.grant_id, { effective_state: grant.effective_state, effective_until: grant.effective_until },
      ]));
      const enableGrant = async (grantId: string, overrides: Record<string, unknown> = {}) => {
        const response = await post('/api/v1/authority/changes', owner, {
          v: '1.0', request_id: `enable-${grantId}`, kind: 'enable_grant', expected_revision: 0,
          grant_id: grantId, action: 'bill.hold', org_id: 'org-a',
          invoice_class: 'supplier_invoice', allowed_targets: ['org-a:ap:PI-AUTH-0001'],
          exclusions: EXCLUSIONS,
          evidence_condition: 'approval_payee_mismatch_at_current_revision',
          limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
          allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
          valid_from: iso(clock - 3600_000), valid_until: iso(clock + 2 * 3600_000),
          reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
          expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
          ...overrides,
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<Grant>();
      };

      const anonymous = await get('/api/v1/authority');
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });

      const empty = await authorityOf(viewer);
      assert.deepEqual(empty.grants, []);
      assert.deepEqual(empty.pauses, { v: '1.0', lab_id: HOSTED_LAB, global: null, cases: [] });

      const expiredAt = '2026-12-26T14:00:00.000Z';
      const eligibleGrant = await enableGrant('grant-eligible', {
        valid_from: '2026-12-26T11:00:00.000Z', valid_until: expiredAt,
      });
      assert.equal(eligibleGrant.status, 'active');
      const eligibleRead = await authorityOf(viewer);
      assert.deepEqual(statesOf(eligibleRead), new Map([
        ['grant-eligible', { effective_state: 'eligible', effective_until: expiredAt }],
      ]));
      const eligibleView = eligibleRead.grants[0]!;
      assert.equal(eligibleView.status, 'active');
      assert.equal(eligibleView.valid_until, expiredAt);
      assert.equal(eligibleView.effective_until, eligibleView.valid_until);

      // The manual /api/v1/authority contract keeps its closed legacy shape.
      const manualActions = new BoundedActions({
        pool, config: TOOL_CONFIG, now: () => iso(clock),
        credentials: { zammadToken: () => undefined, erpToken: () => undefined },
        approvals: new HostedApprovals(pool, HOSTED_LAB),
      });
      const manual = manualApi(
        store, { labId: HOSTED_LAB, principalId: viewerMe.principal_id },
        undefined, undefined, undefined, undefined, manualActions);
      try {
        const manualResponse = await manual.inject({ method: 'GET', url: '/api/v1/authority' });
        assert.equal(manualResponse.statusCode, 200, manualResponse.body);
        const manualBody = manualResponse.json<unknown>();
        assert.ok(Value.Check(AuthorityView, manualBody));
        assert.deepEqual(Object.keys(manualBody as object).sort(), ['grants', 'lab_id', 'v']);
        const manualGrant = (manualBody as { grants: Array<Record<string, unknown>> }).grants
          .find((grant) => grant.grant_id === 'grant-eligible');
        assert.ok(manualGrant);
        const { effective_state: _state, effective_until: _until, ...hostedLegacy } = eligibleView;
        assert.deepEqual(manualGrant, hostedLegacy);
        assert.equal(Object.hasOwn(manualGrant, 'effective_state'), false);
        assert.equal(Object.hasOwn(manualGrant, 'effective_until'), false);
      } finally {
        await manual.close();
      }

      // An open tab's next read recomputes expiry from the server clock: the
      // stored status stays active while effective_state turns expired.
      clock = Date.parse(expiredAt) + 1000;
      const futureFromAt = clock + 3600_000;
      const futureUntilAt = clock + 2 * 3600_000;
      await enableGrant('grant-future', {
        valid_from: iso(futureFromAt), valid_until: iso(futureUntilAt),
      });
      const expiredRead = await authorityOf(viewer);
      const expiredGrant = expiredRead.grants.find((grant) => grant.grant_id === 'grant-eligible')!;
      assert.equal(expiredGrant.status, 'active');
      assert.equal(expiredGrant.effective_state, 'expired');
      assert.equal(expiredGrant.effective_until, null);
      assert.equal(expiredRead.grants.find((grant) => grant.grant_id === 'grant-future')
        ?.effective_state, 'not_yet_valid');
      assert.equal(expiredRead.grants.find((grant) => grant.grant_id === 'grant-future')
        ?.effective_until, null);

      clock = Date.parse('2026-12-26T15:30:00.000Z');
      assert.ok(clock > futureFromAt && clock < futureUntilAt);
      await enableGrant('grant-revoked');
      const revokedResponse = await post('/api/v1/authority/changes', owner, {
        v: '1.0', request_id: 'revoke-grant-revoked-1', kind: 'revoke_grant',
        expected_revision: 1, grant_id: 'grant-revoked',
        reason: 'Owner revoked the standing grant in the focused authority test.',
      });
      assert.equal(revokedResponse.statusCode, 200, revokedResponse.body);

      await enableGrant('grant-scope', { allowed_targets: ['org-a:ap:PI-SCOPE-0001'] });
      const precedentResponse = await post('/api/v1/precedents', owner, {
        v: '1.0', request_id: 'precedent-scope-1',
        instruction: 'Remove the only allowed target so this grant permits no target.',
        org_id: 'org-a', identities: ['vendor:changed-payee'], operation: 'bill.hold',
        exception: 'No autonomous hold is authorized while the grant names no target.',
        valid_from: iso(clock - 3600_000), valid_until: iso(clock + 2 * 3600_000),
        affected_cases: [],
        restriction: {
          grant_id: 'grant-scope', remove_targets: ['org-a:ap:PI-SCOPE-0001'],
        },
      });
      assert.equal(precedentResponse.statusCode, 200, precedentResponse.body);

      const mixedRead = await authorityOf(viewer);
      assert.deepEqual(mixedRead.grants.map((grant) => grant.grant_id),
        ['grant-eligible', 'grant-future', 'grant-revoked', 'grant-scope']);
      assert.deepEqual(statesOf(mixedRead), new Map([
        ['grant-eligible', { effective_state: 'expired', effective_until: null }],
        ['grant-future', { effective_state: 'eligible', effective_until: iso(futureUntilAt) }],
        ['grant-revoked', { effective_state: 'revoked', effective_until: null }],
        ['grant-scope', { effective_state: 'scope_restricted', effective_until: null }],
      ]));
      const scopedGrant = mixedRead.grants.find((grant) => grant.grant_id === 'grant-scope')!;
      assert.deepEqual(scopedGrant.allowed_targets, []);
      assert.equal(scopedGrant.revision, 2);
      assert.equal(scopedGrant.status, 'active');
      assert.equal(mixedRead.grants.find((grant) => grant.grant_id === 'grant-revoked')?.status, 'revoked');

      // Global pause blocks every grant first (even expired/revoked ones, as
      // dispatch checks the pause before grant authority); a case pause is
      // listed for its own case and does not mark every grant paused.
      const pauseCaseObs = await store.ingest(connector, disputeRecord('shift-pause-1', 'INV-SHIFT-PAUSE'));
      const openPauseCase = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'shift-open-pause', evidence_ref: pauseCaseObs.ref,
      });
      assert.equal(openPauseCase.statusCode, 201, openPauseCase.body);
      const pauseCaseId = openPauseCase.json<{ case_id: string }>().case_id;

      const globalPauseResponse = await post('/api/v1/pauses', owner, {
        v: '1.0', request_id: 'pause-global-1', kind: 'pause', scope: 'global',
        reason: 'Owner paused autonomous writes lab-wide for review.',
      });
      assert.equal(globalPauseResponse.statusCode, 200, globalPauseResponse.body);
      const globalPauseBody = globalPauseResponse.json<PauseView>();
      assert.ok(Value.Check(PauseStateView, globalPauseBody));
      assert.equal(globalPauseBody.global?.scope, 'global');
      assert.equal(globalPauseBody.global?.case_id, null);
      assert.equal(globalPauseBody.global?.paused_by, ownerMe.principal_id);
      assert.equal(globalPauseBody.global?.paused_at, iso(clock));
      assert.deepEqual(globalPauseBody.cases, []);

      const casePauseResponse = await post('/api/v1/pauses', owner, {
        v: '1.0', request_id: 'pause-case-1', kind: 'pause', scope: 'case',
        case_id: pauseCaseId, reason: 'Owner also paused this case while reviewing it.',
      });
      assert.equal(casePauseResponse.statusCode, 200, casePauseResponse.body);
      const casePauseBody = casePauseResponse.json<PauseView>();
      assert.ok(Value.Check(PauseStateView, casePauseBody));
      assert.equal(casePauseBody.global?.scope, 'global');
      assert.deepEqual(casePauseBody.cases.map((item) => ({
        scope: item.scope, case_id: item.case_id, paused_by: item.paused_by,
        paused_at: item.paused_at, reason: item.reason,
      })), [{
        scope: 'case', case_id: pauseCaseId, paused_by: ownerMe.principal_id,
        paused_at: iso(clock), reason: 'Owner also paused this case while reviewing it.',
      }]);

      const pausedRead = await authorityOf(viewer);
      assert.deepEqual(statesOf(pausedRead), new Map([
        ['grant-eligible', { effective_state: 'paused', effective_until: null }],
        ['grant-future', { effective_state: 'paused', effective_until: null }],
        ['grant-revoked', { effective_state: 'paused', effective_until: null }],
        ['grant-scope', { effective_state: 'paused', effective_until: null }],
      ]));
      assert.deepEqual(pausedRead.pauses, casePauseBody);

      const resumeGlobal = await post('/api/v1/pauses', owner, {
        v: '1.0', request_id: 'resume-global-1', kind: 'resume', scope: 'global',
        reason: 'Owner resumed lab-wide writes after review.',
      });
      assert.equal(resumeGlobal.statusCode, 200, resumeGlobal.body);
      assert.equal(resumeGlobal.json<PauseView>().global, null);
      const afterGlobalResume = await authorityOf(viewer);
      assert.equal(afterGlobalResume.pauses.global, null);
      assert.deepEqual(afterGlobalResume.pauses.cases, casePauseBody.cases);
      assert.deepEqual(statesOf(afterGlobalResume), new Map([
        ['grant-eligible', { effective_state: 'expired', effective_until: null }],
        ['grant-future', { effective_state: 'eligible', effective_until: iso(futureUntilAt) }],
        ['grant-revoked', { effective_state: 'revoked', effective_until: null }],
        ['grant-scope', { effective_state: 'scope_restricted', effective_until: null }],
      ]));

      const resumeCase = await post('/api/v1/pauses', owner, {
        v: '1.0', request_id: 'resume-case-1', kind: 'resume', scope: 'case',
        case_id: pauseCaseId, reason: 'Owner resumed this case after review.',
      });
      assert.equal(resumeCase.statusCode, 200, resumeCase.body);
      assert.deepEqual(resumeCase.json<PauseView>().cases, []);
      const finalRead = await authorityOf(viewer);
      assert.deepEqual(finalRead.pauses, { v: '1.0', lab_id: HOSTED_LAB, global: null, cases: [] });
      assert.deepEqual(statesOf(finalRead), statesOf(mixedRead));

      // Repeated authority reads never created grants, changes or pauses.
      const { rows: [counts] } = await pool.query<{ grants: number; changes: number }>(`
        SELECT (SELECT count(*)::int FROM p08_authority_grants WHERE lab_id=$1) AS grants,
               (SELECT count(*)::int FROM p08_authority_changes WHERE lab_id=$1) AS changes`,
      [HOSTED_LAB]);
      assert.deepEqual(counts, { grants: 4, changes: 6 });
    } finally {
      await hosted.close();
    }
  });
});

test('P16 shift facts: hosted authority keeps the manual 503 when bounded actions are unavailable', async () => {
  await disposableLab(async (_store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-shiftfacts-noactions', email: 'no.actions@zoltra.test', email_verified: true,
        givenName: 'No', familyName: 'Actions',
      });
      const response = await hosted.inject({
        method: 'GET', url: '/api/v1/authority', headers: { cookie: op },
      });
      assert.equal(response.statusCode, 503, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(response.json(), { error: 'bounded_actions_unavailable' });
    } finally {
      await hosted.close();
    }
  });
});
