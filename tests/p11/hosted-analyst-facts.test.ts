import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import type { FindingInput, FindingView } from '../../packages/contracts/p10.js';
import type { CaseDisposition, SourceRecord } from '../../packages/contracts/v1.js';
import { baseConfig, staffConfig, STAFF } from '../p03/fixture.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-analyst-facts-test-session-secret-at-least-thirty-two-bytes';
const CONNECTOR_TOKEN = 'hosted-analyst-facts-connector-token-value';
const REVISION = '2026-12-22T10:00:00.000000Z';
const INVOICE = 'PI-AF-0001';
const PEER = 'PI-AF-PEER-0001';
const FINANCE_ID = 'p03.finance@org-a.ares.test';
const BILLING_ID = 'p03.billing@org-a.ares.test';
const SUPPORT_ID = 7;
const SUPPORT_LOGIN = 'support.agent@ares.test';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;

type AnalystFindingFact = {
  finding_id: string; subject: string; severity: string; uncertainty: string;
  authored_by: string; authored_by_label: string; recorded_at: string;
};
type ClosureFact = {
  disposition: CaseDisposition; reason: string; actor: string; actor_label: string;
  recorded_at: string;
};
type AnalystFactsFields = {
  analyst_findings: AnalystFindingFact[];
  closure: ClosureFact | null;
};
type AnalystCitation = {
  source: 'analyst'; case_id: string; finding_id: string; subject: string;
  severity: string; uncertainty: string; authored_by: string; authored_by_label: string;
  recorded_at: string; standing: boolean;
};
type DefenderCitation = {
  source: 'zoltra'; defender_id: string; defender_label: string;
  turn_id: string; output_id: string | null; recorded_at: string | null;
};
type Citation = AnalystCitation | DefenderCitation;
type LinkedCase = {
  case_id: string; revision: number; owner: string; status: string;
  scope: { org_id: string; source: string; native_invoice_id: string };
  evidence_refs: string[]; outstanding_action_ids: string[]; opened_at: string;
  owner_display_name: string; simulated: boolean | null; citations: Citation[];
};
type ObservationLink = {
  ref: string; opened_from: Array<Record<string, unknown>>; cited_by: LinkedCase[];
};
type SearchBody = {
  observations: Array<{ ref: string }>;
  cases: Array<Record<string, unknown>>;
  observation_case_links: ObservationLink[];
  labels: Record<string, string>;
};

const pendingDecisionConfig = baseConfig({
  labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
  erpBaseUrl: 'http://127.0.0.1:18080', siteId: 'org-a', company: 'Org A Customer Books',
  timeZone: 'UTC',
  staff: [
    staffConfig({ staff: STAFF.supportA, role: 'support', zammad_user_id: SUPPORT_ID, zammad_login: SUPPORT_LOGIN }),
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

function setCookies(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieFor(response: { headers: Record<string, unknown> }, name: string): string | null {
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

function recordFor(nativeId: string, invoiceId: string, source: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source, native_invoice_id: invoiceId },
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

function refFor(group: string, n: number): string {
  return `${group}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

async function insertObservation(
  pool: Pool, lab: string, ref: string, record: SourceRecord, receivedAt: string,
) {
  await pool.query(`
    INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record, received_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
  [lab, ref, record.subject.org_id, record.subject.source, record.native_id,
    record.subject.native_invoice_id, JSON.stringify(record), receivedAt]);
}

async function openCase(hosted: Hosted, cookie: string, ref: string, requestId: string): Promise<string> {
  const response = await hosted.inject({
    method: 'POST', url: '/api/v1/cases', headers: { cookie },
    payload: { v: '1.0', request_id: requestId, evidence_ref: ref },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json<{ case_id: string }>().case_id;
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

async function writeFinding(
  hosted: Hosted, cookie: string, caseId: string, input: FindingInput,
): Promise<FindingView> {
  const response = await hosted.inject({
    method: 'POST', url: `/api/v1/cases/${caseId}/findings`, headers: { cookie }, payload: input,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<FindingView>();
}

async function seedSharedTurn(pool: Pool, input: {
  labId?: string; turnId: string; createdAt: string;
  outputs: unknown[]; observations?: unknown[];
}) {
  const labId = input.labId ?? HOSTED_LAB;
  const packet = {
    v: '1.0', lab_id: labId, turn_id: input.turnId, created_at: input.createdAt,
    commander_id: 'lab-defender', context_id: 'analyst-facts-lab', authority_revision: 0,
    kind: 'observe', cases: [], observations: input.observations ?? [], inputs: [],
    precedents: [], grants: [], capabilities: [], gaps: [],
    batch: { batch_id: 'batch-analyst-facts', part: 1, parts: 1, first_seq: 1, last_seq: 1, through_seq: 1 },
  };
  const result = { state: 'applied', outputs: input.outputs, recorded_at: input.createdAt };
  await pool.query(`
    INSERT INTO p06_defender_turns(lab_id,turn_id,packet,result,connection,checked_at)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,'connected',$5)`,
  [labId, input.turnId, JSON.stringify(packet), JSON.stringify(result), input.createdAt]);
}

async function searchBody(hosted: Hosted, cookie: string, params: Record<string, string>): Promise<SearchBody> {
  const query = new URLSearchParams(params).toString();
  const response = await hosted.inject({
    method: 'GET', url: `/api/v1/search?${query}`, headers: { cookie },
  });
  assert.equal(response.statusCode, 200, `${query} -> ${response.statusCode} ${response.body}`);
  assert.equal(response.headers['cache-control'], 'no-store');
  return response.json<SearchBody>();
}

function linkOf(body: SearchBody, ref: string): ObservationLink {
  const found = body.observation_case_links.filter((entry) => entry.ref === ref);
  assert.equal(found.length, 1, `one link for ${ref}`);
  return found[0]!;
}

function analystFactsFields(entry: AnalystFactsFields) {
  return { analyst_findings: entry.analyst_findings, closure: entry.closure };
}

test('P16 hosted analyst facts: Hunt cites shared analyst findings exactly alongside Zoltra with attribution and dedupe', async () => {
  await disposableLab(async (_store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: false,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-hunt-op', email: 'nora.hunt@zoltra.test', email_verified: true,
        givenName: 'Nora', familyName: 'Facts',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-hunt-viewer', email: 'vera.hunt@zoltra.test', email_verified: true,
        givenName: 'Vera', familyName: 'Viewer',
      });
      const opMe = await meOf(hosted, op);
      const viewerMe = await meOf(hosted, viewer);
      assert.equal(opMe.display_name, 'Nora F');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const mixRef = refFor('e6100000', 1);
      const mixOtherRef = refFor('e6100000', 2);
      const erpRef = refFor('e6100000', 3);
      const erpOpenRef = refFor('e6100000', 4);
      const analystOnlyRef = refFor('e6100000', 5);
      const unrelatedRef = refFor('e6100000', 6);
      const foreignRef = refFor('e6200000', 1);
      const records: Array<[string, string, string, string]> = [
        [mixRef, 'af-mix-1', 'INV-MIX-1', 'billing'],
        [mixOtherRef, 'af-mix-2', 'INV-MIX-1', 'billing'],
        [erpRef, 'af-erp-1', 'INV-ERP-1', 'erp'],
        [erpOpenRef, 'af-erp-2', 'INV-ERP-1', 'billing'],
        [analystOnlyRef, 'af-ana-1', 'INV-ANA-1', 'billing'],
        [unrelatedRef, 'af-unrel-1', 'INV-MIX-10', 'billing'],
      ];
      for (const [index, [ref, nativeId, invoiceId, source]] of records.entries()) {
        await insertObservation(pool, HOSTED_LAB, ref!, recordFor(nativeId!, invoiceId!, source!),
          `2026-12-18T10:${String(index).padStart(2, '0')}:00.000Z`);
      }
      const mixCase = await openCase(hosted, op, mixRef, 'af-open-mix');
      const erpCase = await openCase(hosted, op, erpOpenRef, 'af-open-erp');
      const analystCase = await openCase(hosted, op, analystOnlyRef, 'af-open-analyst');

      const mixA = await writeFinding(hosted, op, mixCase, findingInput(
        'af-find-mix-a', 'high', mixRef, {
          subject: 'Mix analyst finding A', uncertainty: 'First analyst uncertainty',
        }));
      const mixB = await writeFinding(hosted, op, mixCase, findingInput(
        'af-find-mix-b', 'medium', mixRef, {
          subject: 'Mix analyst finding B', uncertainty: 'Second analyst uncertainty',
        }));
      const analystOnly = await writeFinding(hosted, op, analystCase, findingInput(
        'af-find-analyst', 'low', analystOnlyRef, {
          subject: 'Analyst-only finding', uncertainty: 'Only analyst uncertainty',
        }));
      const analystCorrectionResponse = await hosted.inject({
        method: 'POST', url: `/api/v1/findings/${analystOnly.finding_id}/corrections`,
        headers: { cookie: op },
        payload: findingInput('af-correct-analyst', 'low', analystOnlyRef, {
          subject: 'Corrected analyst-only finding', uncertainty: 'Corrected analyst uncertainty',
        }),
      });
      assert.equal(analystCorrectionResponse.statusCode, 200, analystCorrectionResponse.body);
      const analystCorrection = analystCorrectionResponse.json<FindingView>();
      assert.equal(analystCorrection.corrects_finding_id, analystOnly.finding_id);
      const erpFinding = await writeFinding(hosted, op, erpCase, findingInput(
        'af-find-erp', 'high', erpRef, {
          subject: 'ERP record finding', uncertainty: 'ERP citation uncertainty',
        }));

      await seedSharedTurn(pool, {
        turnId: 'turn-af-mix', createdAt: '2026-12-19T01:00:00.000Z',
        outputs: [{
          output_id: 'out-af-mix', type: 'finding', evidence_refs: [mixRef],
          subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-MIX-1' },
          observed_behavior: 'Stored defender behavior', severity: 'informational',
          why: 'Stored defender reason.', contrary_evidence: [],
          uncertainty: 'Stored defender uncertainty.', mappings: [],
        }],
      });

      // Private drafts and chat never become citations, even when their text
      // names an observation ref, an invoice and a finding-like marker.
      await pool.query(`
        INSERT INTO p10_drafts(
          lab_id, principal_id, case_id, object_kind, object_ref, draft_revision,
          base_revision, body, updated_by, updated_at)
        VALUES ($1,$2,$3::uuid,'finding','af-draft',1,0,$4::jsonb,$2,clock_timestamp())`,
      [HOSTED_LAB, opMe.principal_id, analystCase, JSON.stringify({
        subject: 'af-private-draft-marker', evidence_refs: [unrelatedRef],
        notes: 'Private draft naming an invoice must never become a citation.',
      })]);
      await pool.query(`
        INSERT INTO p10_chat_messages(
          lab_id, message_id, case_id, principal_id, request_id, request, body, recorded_at)
        VALUES ($1,'af-chat-msg',$2::uuid,$3,'af-chat-req','{}'::jsonb,$4::jsonb,clock_timestamp())`,
      [HOSTED_LAB, analystCase, opMe.principal_id, JSON.stringify({
        text: 'af-private-chat-marker', evidence_refs: [unrelatedRef],
      })]);

      // Another lab's case and analyst finding citing the same exact ref string
      // and invoice never appear in this lab's Hunt links.
      const foreignRecord = recordFor('af-foreign-1', 'INV-MIX-1', 'billing');
      await insertObservation(pool, 'other-lab', foreignRef, foreignRecord, '2026-12-18T11:00:00.000Z');
      const foreignCase = randomUUID();
      await pool.query(`
        INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
        VALUES ('other-lab',$1,'org-a','billing','INV-MIX-1',$2,'outsider',0,'open')`,
      [foreignCase, foreignRef]);
      await pool.query(`
        INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
        VALUES ('other-lab','outsider','af-foreign-case',$1,0,'{}'::jsonb,'{}'::jsonb,'2026-12-25T00:00:00.000Z')`,
      [foreignCase]);
      const { rows: [templateRow] } = await pool.query<{ body: Record<string, unknown> }>(
        'SELECT body FROM p10_findings WHERE lab_id=$1 AND finding_id=$2',
        [HOSTED_LAB, mixA.finding_id]);
      assert.ok(templateRow);
      const foreignBody = {
        ...templateRow.body,
        lab_id: 'other-lab', finding_id: 'fnd-af-foreign', case_id: foreignCase,
        authored_by: 'outsider', recorded_at: '2026-12-26T09:00:00.000Z',
        subject: 'Foreign analyst finding', evidence_refs: [mixRef, foreignRef],
        corrects_finding_id: null, correction_ids: [],
      };
      await pool.query(`
        INSERT INTO p10_findings(
          lab_id, finding_id, case_id, principal_id, request_id, corrects_finding_id,
          request, body, recorded_at)
        VALUES ('other-lab','fnd-af-foreign',$1::uuid,'outsider','af-foreign-finding',NULL,'{}'::jsonb,$2::jsonb,'2026-12-26T09:00:00.000Z')`,
      [foreignCase, JSON.stringify(foreignBody)]);

      // Mixed analyst and Zoltra citations: one case entry, both attributions,
      // exact opening and exact refs, no same-invoice inference, no foreign case.
      const mixed = await searchBody(hosted, op, { source: 'billing', item: 'INV-MIX-1' });
      assert.deepEqual(mixed.observations.map((entry) => entry.ref), [mixOtherRef, mixRef]);
      const mixLink = linkOf(mixed, mixRef);
      assert.deepEqual(mixLink.opened_from.map((entry) => entry.case_id), [mixCase]);
      assert.equal(Object.hasOwn(mixLink.opened_from[0]!, 'citations'), false,
        'opened_from keeps the plain linked case shape');
      assert.deepEqual(mixLink.cited_by.map((entry) => entry.case_id), [mixCase],
        'analyst and Zoltra citations dedupe into one case entry');
      const mixCitations = mixLink.cited_by[0]!.citations;
      assert.equal(mixCitations.length, 3, JSON.stringify(mixCitations));
      assert.deepEqual(mixCitations[0], {
        source: 'zoltra', defender_id: 'lab-defender', defender_label: 'Lab defender',
        turn_id: 'turn-af-mix', output_id: 'out-af-mix',
        recorded_at: '2026-12-19T01:00:00.000Z',
      });
      const analystCitations = mixCitations.slice(1) as AnalystCitation[];
      assert.ok(analystCitations.every((entry) => entry.source === 'analyst'));
      assert.deepEqual(new Set(analystCitations.map((entry) => entry.finding_id)),
        new Set([mixA.finding_id, mixB.finding_id]));
      for (const citation of analystCitations) {
        assert.equal(citation.case_id, mixCase);
        assert.equal(citation.authored_by, opMe.principal_id);
        assert.equal(citation.authored_by_label, 'Nora F');
        assert.equal(citation.standing, true);
        assert.ok(['Mix analyst finding A', 'Mix analyst finding B'].includes(citation.subject));
        assert.ok(['high', 'medium'].includes(citation.severity));
        assert.ok(citation.uncertainty.length > 0);
        assert.match(citation.recorded_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      }
      assert.deepEqual(linkOf(mixed, mixOtherRef).cited_by, [],
        'a same-invoice observation that no finding cites stays unlinked');
      assert.equal(mixed.labels[opMe.principal_id], 'Nora F');
      assert.equal(JSON.stringify(mixed).includes(foreignCase), false);
      assert.equal(JSON.stringify(mixed).includes('af-private-draft-marker'), false);
      assert.equal(JSON.stringify(mixed).includes('af-private-chat-marker'), false);
      assert.equal(Object.hasOwn(mixed.cases[0]!, 'citations'), false,
        'top-level cases keep the existing shape');

      // Analyst-only citation on an observation that opened the same case.
      const analystOnlyBody = await searchBody(hosted, op, { source: 'billing', item: 'INV-ANA-1' });
      assert.deepEqual(analystOnlyBody.observations.map((entry) => entry.ref), [analystOnlyRef]);
      const analystOnlyLink = linkOf(analystOnlyBody, analystOnlyRef);
      assert.deepEqual(analystOnlyLink.opened_from.map((entry) => entry.case_id), [analystCase]);
      assert.deepEqual(analystOnlyLink.cited_by.map((entry) => entry.case_id), [analystCase]);
      const analystOnlyCitations = analystOnlyLink.cited_by[0]!.citations as AnalystCitation[];
      assert.equal(analystOnlyCitations.length, 2);
      const analystCitationsByFinding = new Map(
        analystOnlyCitations.map((entry) => [entry.finding_id, entry]));
      assert.deepEqual(analystCitationsByFinding.get(analystOnly.finding_id), {
        source: 'analyst', case_id: analystCase, finding_id: analystOnly.finding_id,
        subject: 'Analyst-only finding', severity: 'low',
        uncertainty: 'Only analyst uncertainty', authored_by: opMe.principal_id,
        authored_by_label: 'Nora F', recorded_at: analystOnly.recorded_at, standing: false,
      });
      assert.deepEqual(analystCitationsByFinding.get(analystCorrection.finding_id), {
        source: 'analyst', case_id: analystCase, finding_id: analystCorrection.finding_id,
        subject: 'Corrected analyst-only finding', severity: 'low',
        uncertainty: 'Corrected analyst uncertainty', authored_by: opMe.principal_id,
        authored_by_label: 'Nora F', recorded_at: analystCorrection.recorded_at, standing: true,
      });

      // ERP record cited only by an analyst finding on a billing case: the ERP
      // search lists no case rows and no top-level labels, while the link still
      // resolves the citation author's label.
      const erpBody = await searchBody(hosted, op, { source: 'erp', item: 'INV-ERP-1' });
      assert.deepEqual(erpBody.observations.map((entry) => entry.ref), [erpRef]);
      assert.deepEqual(erpBody.cases, []);
      assert.deepEqual(erpBody.labels, {});
      const erpLink = linkOf(erpBody, erpRef);
      assert.deepEqual(erpLink.opened_from, []);
      assert.deepEqual(erpLink.cited_by.map((entry) => entry.case_id), [erpCase]);
      assert.deepEqual(erpLink.cited_by[0]!.citations, [{
        source: 'analyst', case_id: erpCase, finding_id: erpFinding.finding_id,
        subject: 'ERP record finding', severity: 'high',
        uncertainty: 'ERP citation uncertainty', authored_by: opMe.principal_id,
        authored_by_label: 'Nora F', recorded_at: erpFinding.recorded_at, standing: true,
      }]);

      // Lookalike invoice and private drafts/chat never cite anything.
      const unrelatedBody = await searchBody(hosted, op, { source: 'billing', item: 'INV-MIX-10' });
      assert.deepEqual(unrelatedBody.observations.map((entry) => entry.ref), [unrelatedRef]);
      assert.deepEqual(linkOf(unrelatedBody, unrelatedRef), {
        ref: unrelatedRef, opened_from: [], cited_by: [],
      });

      const viewerSearch = await hosted.inject({
        method: 'GET', url: '/api/v1/search?source=billing&item=INV-MIX-1',
        headers: { cookie: viewer },
      });
      assert.equal(viewerSearch.statusCode, 200, viewerSearch.body);
      assert.equal(viewerSearch.headers['cache-control'], 'no-store');
      assert.deepEqual(
        linkOf(viewerSearch.json<SearchBody>(), mixRef).cited_by.map((entry) => entry.case_id),
        [mixCase]);
      const anonymousSearch = await hosted.inject({
        method: 'GET', url: '/api/v1/search?source=billing&item=INV-MIX-1',
      });
      assert.equal(anonymousSearch.statusCode, 401, anonymousSearch.body);
      assert.equal(anonymousSearch.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymousSearch.json(), { error: 'no_session' });
    } finally {
      await hosted.close();
    }
  });
});

test('P16 hosted analyst facts: shift, queue and obligations carry standing findings, labels and stored closure; reopened cases keep findings without current closure', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: false,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-lists-op', email: 'nora.lists@zoltra.test', email_verified: true,
        givenName: 'Nora', familyName: 'Facts',
      });
      const mate = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-lists-mate', email: 'mina.lists@zoltra.test', email_verified: true,
        givenName: 'Mina', familyName: 'Mate',
      });
      const viewer = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-lists-viewer', email: 'vera.lists@zoltra.test', email_verified: true,
        givenName: 'Vera', familyName: 'Viewer',
      });
      const opMe = await meOf(hosted, op);
      const mateMe = await meOf(hosted, mate);
      const viewerMe = await meOf(hosted, viewer);
      assert.equal(opMe.display_name, 'Nora F');
      assert.equal(mateMe.display_name, 'Mina M');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);
      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const openFromStore = async (nativeId: string, invoice: string, requestId: string) => {
        const obs = await store.ingest(connector, recordFor(nativeId, invoice, 'billing'));
        const caseId = await openCase(hosted, op, obs.ref, requestId);
        return { obs, caseId };
      };

      const empty = await openFromStore('af-list-empty', 'INV-AF-EMPTY', 'af-list-open-empty');
      const findings = await openFromStore('af-list-findings', 'INV-AF-FIND', 'af-list-open-findings');
      const original = await writeFinding(hosted, op, findings.caseId, findingInput(
        'af-list-f1', 'low', findings.obs.ref, {
          subject: 'Original finding subject', uncertainty: 'Original uncertainty',
        }));
      const correctedResponse = await hosted.inject({
        method: 'POST', url: `/api/v1/findings/${original.finding_id}/corrections`,
        headers: { cookie: op },
        payload: findingInput('af-list-f1-corr', 'medium', findings.obs.ref, {
          subject: 'Corrected standing subject', uncertainty: 'Corrected uncertainty',
        }),
      });
      assert.equal(correctedResponse.statusCode, 200, correctedResponse.body);
      const corrected = correctedResponse.json<FindingView>();
      assert.equal(corrected.corrects_finding_id, original.finding_id);
      const independent = await writeFinding(hosted, mate, findings.caseId, findingInput(
        'af-list-f2', 'high', findings.obs.ref, {
          subject: 'Independent high finding', uncertainty: 'Independent uncertainty',
        }));

      const resolved = await openFromStore('af-list-resolved', 'INV-AF-RES', 'af-list-open-resolved');
      const keptFinding = await writeFinding(hosted, op, resolved.caseId, findingInput(
        'af-list-res', 'high', resolved.obs.ref, {
          subject: 'Finding kept at closure', uncertainty: 'Closure uncertainty',
        }));
      const resolveInput = {
        v: '1.0', request_id: 'af-list-resolve', expected_revision: 0, kind: 'resolve',
        disposition: 'confirmed_incident',
        reason: 'Analyst confirmed the diverted supplier payee after Finance review.',
      };
      const resolvedResponse = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${resolved.caseId}/changes`,
        headers: { cookie: op }, payload: resolveInput,
      });
      assert.equal(resolvedResponse.statusCode, 200, resolvedResponse.body);
      const { rows: [resolveRow] } = await pool.query<{ recorded_at: Date }>(`
        SELECT recorded_at FROM case_changes
        WHERE lab_id=$1 AND case_id=$2 AND revision=1`, [HOSTED_LAB, resolved.caseId]);
      assert.ok(resolveRow);
      const expectedClosure: ClosureFact = {
        disposition: 'confirmed_incident', reason: resolveInput.reason,
        actor: opMe.principal_id, actor_label: 'Nora F',
        recorded_at: resolveRow.recorded_at.toISOString(),
      };

      // Anonymous reads stay refused; a viewer may read the new facts.
      for (const url of ['/api/v1/queue', '/api/v1/shift', '/api/v1/obligations']) {
        const denied = await get(url);
        assert.equal(denied.statusCode, 401, `${url} ${denied.body}`);
        assert.equal(denied.headers['cache-control'], 'no-store');
        assert.deepEqual(denied.json(), { error: 'no_session' });
      }

      const resolvedQueue = await get('/api/v1/queue?view=resolved', viewer);
      assert.equal(resolvedQueue.statusCode, 200, resolvedQueue.body);
      assert.equal(resolvedQueue.headers['cache-control'], 'no-store');
      const resolvedQueueBody = resolvedQueue.json<{
        items: Array<{ case_id: string; status: string } & AnalystFactsFields>;
        labels: Record<string, string>;
      }>();
      const resolvedItem = resolvedQueueBody.items.find((item) => item.case_id === resolved.caseId);
      assert.ok(resolvedItem);
      assert.equal(resolvedItem.status, 'resolved');
      assert.deepEqual(resolvedItem.closure, expectedClosure);
      assert.deepEqual(resolvedItem.analyst_findings, [{
        finding_id: keptFinding.finding_id,
        subject: 'Finding kept at closure',
        severity: 'high',
        uncertainty: 'Closure uncertainty',
        authored_by: opMe.principal_id,
        authored_by_label: 'Nora F',
        recorded_at: keptFinding.recorded_at,
      }]);
      assert.equal(resolvedQueueBody.labels[opMe.principal_id], 'Nora F');

      const openQueue = await get('/api/v1/queue', viewer);
      assert.equal(openQueue.statusCode, 200, openQueue.body);
      const openQueueBody = openQueue.json<{
        items: Array<{ case_id: string } & AnalystFactsFields>;
        labels: Record<string, string>;
      }>();
      const openIds = openQueueBody.items.map((item) => item.case_id);
      assert.equal(openIds.includes(resolved.caseId), false);
      assert.equal(openIds.includes(empty.caseId), true);
      assert.equal(openIds.includes(findings.caseId), true);
      const emptyItem = openQueueBody.items.find((item) => item.case_id === empty.caseId)!;
      assert.deepEqual(analystFactsFields(emptyItem), { analyst_findings: [], closure: null });
      const findingsItem = openQueueBody.items.find((item) => item.case_id === findings.caseId)!;
      assert.equal(findingsItem.closure, null);
      const expectedOpenFindings: AnalystFindingFact[] = [{
        finding_id: corrected.finding_id,
        subject: 'Corrected standing subject',
        severity: 'medium',
        uncertainty: 'Corrected uncertainty',
        authored_by: opMe.principal_id,
        authored_by_label: 'Nora F',
        recorded_at: corrected.recorded_at,
      }, {
        finding_id: independent.finding_id,
        subject: 'Independent high finding',
        severity: 'high',
        uncertainty: 'Independent uncertainty',
        authored_by: mateMe.principal_id,
        authored_by_label: 'Mina M',
        recorded_at: independent.recorded_at,
      }].sort((a, b) => a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1
        : a.finding_id < b.finding_id ? -1 : a.finding_id > b.finding_id ? 1 : 0);
      assert.deepEqual(findingsItem.analyst_findings, expectedOpenFindings);
      assert.equal(findingsItem.analyst_findings.some((entry) => entry.finding_id === original.finding_id),
        false, 'a corrected finding is superseded, not a standing fact');
      assert.equal(openQueueBody.labels[opMe.principal_id], 'Nora F');
      assert.equal(openQueueBody.labels[mateMe.principal_id], 'Mina M');

      const shift = await get('/api/v1/shift', viewer);
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftBody = shift.json<{
        cases: Array<{ case_id: string; status: string } & AnalystFactsFields>;
        obligations: Array<{ case_id: string; case_status: string } & AnalystFactsFields>;
        labels: Record<string, string>;
      }>();
      const shiftCases = new Map(shiftBody.cases.map((item) => [item.case_id, item]));
      const shiftObligations = new Map(shiftBody.obligations.map((item) => [item.case_id, item]));
      assert.deepEqual(analystFactsFields(shiftCases.get(empty.caseId)!),
        { analyst_findings: [], closure: null });
      assert.deepEqual(analystFactsFields(shiftObligations.get(empty.caseId)!),
        { analyst_findings: [], closure: null });
      assert.deepEqual(shiftCases.get(findings.caseId)!.analyst_findings, expectedOpenFindings);
      assert.deepEqual(shiftObligations.get(findings.caseId)!.analyst_findings, expectedOpenFindings);
      assert.equal(shiftCases.get(findings.caseId)!.closure, null);
      assert.equal(shiftObligations.get(findings.caseId)!.closure, null);
      assert.equal(shiftCases.get(resolved.caseId)!.status, 'resolved');
      assert.deepEqual(shiftCases.get(resolved.caseId)!.closure, expectedClosure);
      assert.deepEqual(shiftObligations.get(resolved.caseId)!.closure, expectedClosure);
      assert.deepEqual(shiftObligations.get(resolved.caseId)!.analyst_findings,
        resolvedItem.analyst_findings);
      assert.equal(shiftBody.labels[opMe.principal_id], 'Nora F');
      assert.equal(shiftBody.labels[mateMe.principal_id], 'Mina M');

      const obligations = await get(`/api/v1/obligations?case_id=${resolved.caseId}`, viewer);
      assert.equal(obligations.statusCode, 200, obligations.body);
      assert.equal(obligations.headers['cache-control'], 'no-store');
      const [resolvedObligation] = obligations.json<{
        obligations: Array<{ case_id: string } & AnalystFactsFields>;
      }>().obligations;
      assert.ok(resolvedObligation);
      assert.deepEqual(resolvedObligation.closure, expectedClosure);
      assert.deepEqual(resolvedObligation.analyst_findings, resolvedItem.analyst_findings);

      // No reopen route exists in the current contract. Simulate a reopened
      // case's stored read state (open status, raised revision, prior changes
      // and findings retained) and verify closure is not reported as current.
      await pool.query(
        "UPDATE cases SET status='open', revision=revision+1 WHERE lab_id=$1 AND case_id=$2",
        [HOSTED_LAB, resolved.caseId]);
      const reopenedQueue = await get('/api/v1/queue', viewer);
      assert.equal(reopenedQueue.statusCode, 200, reopenedQueue.body);
      const reopenedItem = reopenedQueue.json<{
        items: Array<{ case_id: string; status: string } & AnalystFactsFields>;
      }>().items.find((item) => item.case_id === resolved.caseId);
      assert.ok(reopenedItem);
      assert.equal(reopenedItem.status, 'open');
      assert.equal(reopenedItem.closure, null);
      assert.deepEqual(reopenedItem.analyst_findings, resolvedItem.analyst_findings,
        'reopening preserves prior findings');
      const resolvedAgain = await get('/api/v1/queue?view=resolved', viewer);
      assert.equal(resolvedAgain.statusCode, 200, resolvedAgain.body);
      assert.equal(resolvedAgain.json<{ items: Array<{ case_id: string }> }>().items
        .some((item) => item.case_id === resolved.caseId), false);
      const reopenedShift = await get('/api/v1/shift', viewer);
      assert.equal(reopenedShift.statusCode, 200, reopenedShift.body);
      const reopenedShiftBody = reopenedShift.json<{
        cases: Array<{ case_id: string; status: string } & AnalystFactsFields>;
        obligations: Array<{ case_id: string } & AnalystFactsFields>;
      }>();
      const reopenedCase = reopenedShiftBody.cases.find((item) => item.case_id === resolved.caseId)!;
      assert.equal(reopenedCase.status, 'open');
      assert.equal(reopenedCase.closure, null);
      assert.deepEqual(reopenedCase.analyst_findings, resolvedItem.analyst_findings);
      const reopenedObligation = reopenedShiftBody.obligations
        .find((item) => item.case_id === resolved.caseId)!;
      assert.equal(reopenedObligation.closure, null);
      assert.deepEqual(reopenedObligation.analyst_findings, resolvedItem.analyst_findings);

      // A resolved case with a malformed stored resolve change fails closed
      // instead of presenting an invented or partial closure.
      const bad = await openFromStore('af-list-bad', 'INV-AF-BAD', 'af-list-open-bad');
      const badRequest = 'af-list-bad-resolve';
      await pool.query(
        "UPDATE cases SET status='resolved', revision=1 WHERE lab_id=$1 AND case_id=$2",
        [HOSTED_LAB, bad.caseId]);
      await pool.query(`
        INSERT INTO case_changes(lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
        VALUES ($1,$2,$3,$4,1,$5::jsonb,'{}'::jsonb,clock_timestamp())`,
      [HOSTED_LAB, opMe.principal_id, badRequest, bad.caseId, JSON.stringify({
        target: bad.caseId,
        input: {
          v: '1.0', request_id: badRequest, expected_revision: 0, kind: 'resolve',
          disposition: 'escalated', reason: 'Not a contract disposition.',
        },
      })]);
      for (const url of ['/api/v1/queue?view=resolved', '/api/v1/shift', '/api/v1/obligations']) {
        const response = await get(url, viewer);
        assert.equal(response.statusCode, 500, `${url} ${response.body}`);
        assert.equal(response.headers['cache-control'], 'no-store', url);
        assert.deepEqual(response.json(), { error: 'hosted_operation_failed' });
      }
    } finally {
      await hosted.close();
    }
  });
});

test('P16 hosted analyst facts: a finding beside a pending decision stays separate from decision and action status', async () => {
  await disposableLab(async (_store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, connectorToken: CONNECTOR_TOKEN, p03Config: pendingDecisionConfig,
    });
    try {
      const requester = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-pending', email: 'rae.pending@zoltra.test', email_verified: true,
        givenName: 'Rae', familyName: 'Requester',
      });
      const requesterMe = await meOf(hosted, requester);
      assert.equal(requesterMe.display_name, 'Rae R');
      const upload = await hosted.inject({
        method: 'POST', url: '/api/v1/lab/observations',
        headers: { authorization: `Bearer ${CONNECTOR_TOKEN}` },
        payload: {
          v: '1.0', cursor: 1,
          record: recordFor('ticket-777', INVOICE, 'billing'),
        },
      });
      assert.equal(upload.statusCode, 200, upload.body);
      const ref = upload.json<{ observation: { ref: string } }>().observation.ref;
      const caseId = await openCase(hosted, requester, ref, 'af-pending-open');

      const before = await writeFinding(hosted, requester, caseId, findingInput(
        'af-pending-f1', 'medium', ref, {
          subject: 'Finding recorded before the request', uncertainty: 'Decision uncertainty',
        }));

      const approvalEvidence = {
        org_id: 'org-a', invoice_name: INVOICE, invoice_class: 'supplier_invoice',
        invoice_revision: REVISION, approval_ref: 'approval-af-0001',
        approved_payee: 'Changed Payee LLC', approved_bill_no: 'SUP-AF-0001',
        source_health: 'healthy', protected_label: false, owner_ambiguous: false,
        recorded_at: REVISION,
      };
      const approval = await hosted.inject({
        method: 'POST', url: '/api/v1/approvals', headers: { cookie: requester },
        payload: {
          v: '1.0', approval: approvalEvidence,
          decision: {
            kind: 'attest_source_readback',
            reason: 'Operator read the approval source and confirmed the changed payee.',
            source_ref: 'approval-source:approval-af-0001@2026-12-22T10:00:00.000000Z',
          },
        },
      });
      assert.equal(approval.statusCode, 201, approval.body);

      const requested = await hosted.inject({
        method: 'POST', url: `/api/v1/cases/${caseId}/requests`, headers: { cookie: requester },
        payload: {
          v: '1.0', request_id: 'af-pending-request', expected_case_revision: 0,
          capability: 'bill.hold', target_ref: `org-a:ap:${INVOICE}`, peer_ref: `org-a:ap:${PEER}`,
          expected_target_revision: REVISION,
          purpose: 'Customer dispute and approval evidence differ from the current invoice record.',
          expected_effect: `Exclude only ${INVOICE} from the next eligible payment run.`,
          impact: 'One supplier payment may be delayed while Finance reviews; legitimate peer stays payable.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Customer receives a factual status reply after the hold is confirmed.',
          recheck_at: '2026-12-22T11:00:00.000Z',
        },
      });
      assert.equal(requested.statusCode, 200, requested.body);
      const requestView = requested.json<{ action_id: string; status: string }>();
      assert.equal(requestView.status, 'awaiting_decision');

      const obligationBefore = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${caseId}`, headers: { cookie: requester },
      });
      assert.equal(obligationBefore.statusCode, 200, obligationBefore.body);
      const entryBefore = obligationBefore.json<{
        obligations: Array<Record<string, any> & AnalystFactsFields>;
      }>().obligations[0]!;
      assert.equal(entryBefore.closure, null);
      assert.deepEqual(entryBefore.analyst_findings.map((item) => item.finding_id), [before.finding_id]);
      assert.equal(entryBefore.case_status, 'open');
      assert.equal(entryBefore.primary_action_id, requestView.action_id);
      assert.equal(entryBefore.decision.state, 'awaiting_operator');
      assert.deepEqual(entryBefore.actions.map((action: Record<string, unknown>) => [
        action.action_id, action.status,
      ]), [[requestView.action_id, 'awaiting_decision']]);
      const decisionSnapshot = JSON.stringify(entryBefore.decision);
      const actionsSnapshot = JSON.stringify(entryBefore.actions);

      const after = await writeFinding(hosted, requester, caseId, findingInput(
        'af-pending-f2', 'high', ref, {
          subject: 'Finding recorded beside the pending decision',
          uncertainty: 'Still waiting on Finance approval.',
        }));

      const obligationAfter = await hosted.inject({
        method: 'GET', url: `/api/v1/obligations?case_id=${caseId}`, headers: { cookie: requester },
      });
      assert.equal(obligationAfter.statusCode, 200, obligationAfter.body);
      const entryAfter = obligationAfter.json<{
        obligations: Array<Record<string, any> & AnalystFactsFields>;
      }>().obligations[0]!;
      assert.deepEqual(entryAfter.analyst_findings.map((item) => item.finding_id),
        [before.finding_id, after.finding_id]);
      assert.equal(entryAfter.analyst_findings[0]!.subject, 'Finding recorded before the request');
      assert.equal(entryAfter.analyst_findings[0]!.authored_by_label, 'Rae R');
      assert.equal(entryAfter.analyst_findings[0]!.uncertainty, 'Decision uncertainty');
      assert.equal(entryAfter.closure, null);
      assert.equal(entryAfter.case_status, 'open');
      assert.equal(entryAfter.primary_action_id, requestView.action_id);
      assert.equal(JSON.stringify(entryAfter.decision), decisionSnapshot,
        'recording a finding never changes the pending decision');
      assert.equal(JSON.stringify(entryAfter.actions), actionsSnapshot,
        'recording a finding never changes action status or creates an action');

      const queue = await hosted.inject({
        method: 'GET', url: '/api/v1/queue', headers: { cookie: requester },
      });
      assert.equal(queue.statusCode, 200, queue.body);
      const queueItem = queue.json<{
        items: Array<{ case_id: string; outstanding_action_ids: string[] } & AnalystFactsFields>;
      }>().items.find((item) => item.case_id === caseId)!;
      assert.ok(queueItem);
      assert.deepEqual(queueItem.analyst_findings.map((item) => item.finding_id),
        [before.finding_id, after.finding_id]);
      assert.equal(queueItem.closure, null);
      assert.deepEqual(queueItem.outstanding_action_ids, []);

      const shift = await hosted.inject({
        method: 'GET', url: '/api/v1/shift', headers: { cookie: requester },
      });
      assert.equal(shift.statusCode, 200, shift.body);
      const shiftBody = shift.json<{
        cases: Array<{ case_id: string } & AnalystFactsFields>;
        obligations: Array<{ case_id: string; primary_action_id: string | null; actions: unknown[] } & AnalystFactsFields>;
      }>();
      const shiftCase = shiftBody.cases.find((item) => item.case_id === caseId)!;
      assert.deepEqual(shiftCase.analyst_findings.map((item) => item.finding_id),
        [before.finding_id, after.finding_id]);
      assert.equal(shiftCase.closure, null);
      const shiftObligation = shiftBody.obligations.find((item) => item.case_id === caseId)!;
      assert.equal(shiftObligation.primary_action_id, requestView.action_id);
      assert.equal(shiftObligation.actions.length, 1);
      assert.deepEqual(shiftObligation.analyst_findings.map((item) => item.finding_id),
        [before.finding_id, after.finding_id]);
    } finally {
      await hosted.close();
    }
  });
});

test('P16 hosted analyst facts: a malformed stored finding fails list reads with 500 no-store', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI,
      labId: HOSTED_LAB, seed: false,
    });
    try {
      const op = await signIn(hosted, provider, {
        subject: 'zoltra-analystfacts-malformed', email: 'mara.malformed@zoltra.test',
        email_verified: true, givenName: 'Mara', familyName: 'Malformed',
      });
      const opMe = await meOf(hosted, op);
      const obs = await store.ingest(connector, recordFor('af-malformed-1', 'INV-AF-MAL', 'billing'));
      const caseId = await openCase(hosted, op, obs.ref, 'af-malformed-open');
      const valid = await writeFinding(hosted, op, caseId, findingInput(
        'af-malformed-valid', 'low', obs.ref, {
          subject: 'Template finding', uncertainty: 'Template uncertainty',
        }));
      const baseline = await hosted.inject({
        method: 'GET', url: '/api/v1/queue', headers: { cookie: op },
      });
      assert.equal(baseline.statusCode, 200, baseline.body);
      const { rows: [template] } = await pool.query<{ body: Record<string, unknown> }>(
        'SELECT body FROM p10_findings WHERE lab_id=$1 AND finding_id=$2',
        [HOSTED_LAB, valid.finding_id]);
      assert.ok(template);
      const malformedBody = {
        ...template.body,
        finding_id: 'fnd-af-malformed', authored_by: opMe.principal_id,
        recorded_at: '2026-12-27T10:00:00.000Z', severity: 'urgent',
        corrects_finding_id: null, correction_ids: [],
      };
      await pool.query(`
        INSERT INTO p10_findings(
          lab_id, finding_id, case_id, principal_id, request_id, corrects_finding_id,
          request, body, recorded_at)
        VALUES ($1,'fnd-af-malformed',$2::uuid,$3,'af-malformed-finding',NULL,'{}'::jsonb,$4::jsonb,
          '2026-12-27T10:00:00.000Z')`,
      [HOSTED_LAB, caseId, opMe.principal_id, JSON.stringify(malformedBody)]);
      for (const url of ['/api/v1/queue', '/api/v1/shift', '/api/v1/obligations']) {
        const response = await hosted.inject({ method: 'GET', url, headers: { cookie: op } });
        assert.equal(response.statusCode, 500, `${url} ${response.body}`);
        assert.equal(response.headers['cache-control'], 'no-store', url);
        assert.deepEqual(response.json(), { error: 'hosted_operation_failed' });
      }
    } finally {
      await hosted.close();
    }
  });
});
