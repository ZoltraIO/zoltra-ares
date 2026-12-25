import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import {
  createHostedApp, HOSTED_LAB, HOSTED_NATIVE_SCOPES,
} from '../../apps/api/hosted.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import {
  mapErpInvoices, mapMailEnvelopes, mapOpenRigTransitions, mapSettlement, mapZammadIdentity,
  mapZammadTickets,
} from '../../apps/connector/native-sensors.js';
import { CoverageRead } from '../../packages/contracts/p07-coverage.js';
import {
  CaseRead, CaseSnapshot, ConnectorAck, ConnectorSourceReadAck, Observation,
  type NativeObservationRecord,
} from '../../packages/contracts/v1.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-native-session-secret-at-least-thirty-two-bytes';
const WORK_TOKEN = 'hosted-native-work-token';
const TOKENS = {
  erp: 'native-erp-token-0123456789',
  identity: 'native-identity-token-0123456789',
  ticketing: 'native-ticketing-token-0123456789',
  'ai-agent': 'native-ai-agent-token-0123456789',
  settlement: 'native-settlement-token-0123456789',
  mail: 'native-mail-token-0123456789',
} as const;

const OPERATOR_USER: VerifiedZoltraUser = {
  subject: 'zoltra-hosted-native-operator', email: 'native.operator@zoltra.test', email_verified: true,
};

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;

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

async function signIn(hosted: Hosted, provider: FixtureAuthKitProvider, user: VerifiedZoltraUser): Promise<string> {
  const started = await hosted.inject({ method: 'GET', url: '/auth/start?return_to=/shift' });
  const state = new URL(String(started.headers.location)).searchParams.get('state');
  const stateCookie = cookieFor(started, 'ares_auth_state');
  assert.ok(state && stateCookie);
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

function nativeFixtures(): Record<keyof typeof TOKENS, NativeObservationRecord> {
  const erp = mapErpInvoices('org-a', 'erp-a', 'Europe/London', 'Copperline Northbank', [{
    name: 'ACC-PINV-2026-00002', company: 'Copperline Northbank', currency: 'USD', status: 'Unpaid',
    docstatus: 1, workflow_state: 'Approved Hold', on_hold: 1, grand_total: 240,
    outstanding_amount: 240, is_paid: 0, modified: '2026-12-23 07:56:28.518672',
    modified_by: 'p03.finance@org-a.ares.test', owner: 'Administrator', bill_no: 'P11-SYN-TARGET-0001',
  }])[0]!;
  const identity = mapZammadIdentity('org-a', 2, 3, [{
    id: 4, organization_id: 2, role_ids: [3], active: true, updated_at: '2026-12-23T00:22:00.000Z',
  }], [{ id: 3, name: 'Customer' }])[0]!;
  const ticketing = mapZammadTickets('org-a', 2,
    [{ id: 2, number: 78002, organization_id: 2, state: 'open' }],
    new Map([[2, [{ id: 6, sender: 'Agent', internal: false, created_by_id: 3, created_at: '2026-12-23T00:51:55.279Z' }]]]))[0]!;
  const agent = mapOpenRigTransitions('org-a', [{
    transition_id: 13, qitem_id: 'qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6',
    ts: '2026-12-23T00:40:08.010Z', state: 'pending', actor_session: 'ares-p04-tick-to-queue@hermes-cron',
    identity_provenance: 'claimed:v1',
  }], new Map([['qitem-p04-670d8364-8d6b-443e-8085-40732f8a67d6', 'finch-billing']]))[0]!;
  const settlement = mapSettlement('org-a', [{
    business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', org_id: 'org-a',
    amount_minor: 32100, currency: 'USD', kill_bill_payment_status: 'SUCCESS',
    formance_settlement_status: 'SETTLED', erpnext_mirror_status: 'RECONCILED',
    workflow_status: 'settled', needs_reconciliation: false, created_at: '2026-12-23T00:49:23.000Z',
  }], [
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: 3, step: 'erp_sales_invoice_mirrored',
      detail: JSON.stringify({ name: 'ACC-SINV-2026-00001' }), recorded_at: '2026-12-23T00:49:24.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: 7, step: 'payment_result',
      detail: JSON.stringify({ status: 'SUCCESS' }), recorded_at: '2026-12-23T00:49:25.000Z' },
    { business_payment_ref: 'bpr-9c85e4fe-624d-45f2-99b9-363f6929f989', seq: 16, step: 'erp_journal_entry_posted',
      detail: JSON.stringify({ name: 'ACC-JV-2026-00001' }), recorded_at: '2026-12-23T00:49:37.000Z' },
  ]).find((record) => record.facts.step_ref === 'erp_sales_invoice_mirrored')!;
  const mail = mapMailEnvelopes('org-a', 'stalwart', 'mailbox-billing-operator-ares-test',
    'billing.operator@ares.test', [{
      id: 'maaaaad', threadId: 't-envelope-1',
      from: [{ email: 'temp.staff@ares.test' }], to: [{ email: 'billing.operator@ares.test' }],
      sentAt: '2026-12-23T08:10:00.000Z', receivedAt: '2026-12-23T08:10:01.000Z',
      messageId: '<envelope-1@ares.test>',
    }], ['billing.operator@ares.test', 'temp.staff@ares.test'], ['mailer-daemon@ares.test'])[0]!;
  return { erp, identity, ticketing, 'ai-agent': agent, settlement, mail };
}

test('P11 hosted native ingress: scoped tokens upload native observations only and coverage shows verified telemetry without detections', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI, labId: HOSTED_LAB,
      connectorToken: WORK_TOKEN,
      nativeConnectors: (Object.keys(TOKENS) as Array<keyof typeof TOKENS>).map((source) => ({
        token: TOKENS[source], orgId: 'org-a', source,
      })),
    });
    const operatorCookie = await signIn(hosted, provider, OPERATOR_USER);
    try {
      const scopes = (await pool.query<{ connector_id: string; org_id: string; source: string }>(
        'SELECT connector_id, org_id, source FROM connector_scopes WHERE lab_id=$1 AND connector_id=$2 ORDER BY source',
        [HOSTED_LAB, 'hosted-native'])).rows;
      assert.deepEqual(scopes, HOSTED_NATIVE_SCOPES.map((scope) => ({
        connector_id: 'hosted-native', org_id: scope.org_id, source: scope.source,
      })).sort((left, right) => left.source.localeCompare(right.source)));

      // Startup fails closed on duplicate tokens, unknown scopes and malformed tokens.
      for (const [nativeConnectors, message] of [
        [[{ token: WORK_TOKEN, orgId: 'org-a', source: 'erp' }], 'duplicate_connector_token'],
        [[{ token: TOKENS.erp, orgId: 'org-a', source: 'erp' }, { token: TOKENS.erp, orgId: 'org-a', source: 'identity' }],
          'duplicate_connector_token'],
        [[{ token: TOKENS.erp, orgId: 'org-b', source: 'erp' }], 'invalid_native_connector'],
        [[{ token: TOKENS.erp, orgId: 'org-a', source: 'unknown' }], 'invalid_native_connector'],
        [[{ token: 'bad token', orgId: 'org-a', source: 'erp' }], 'invalid_native_connector'],
      ] as const) {
        await assert.rejects(createHostedApp({
          pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI, labId: HOSTED_LAB,
          connectorToken: WORK_TOKEN,
          nativeConnectors: [...nativeConnectors],
        }), { message });
      }

      const get = (url: string, cookie: string | null) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });
      const bearer = (url: string, token: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        payload: payload as Record<string, unknown>,
      });

      // Fresh lab: seeded invoice observations alone leave declared telemetry unverified.
      const beforeResponse = await get('/api/v1/coverage', operatorCookie);
      assert.equal(beforeResponse.statusCode, 200, beforeResponse.body);
      const before = beforeResponse.json<CoverageRead>();
      const beforeEnterprise = before.views.find((view) => view.framework === 'attack-enterprise')!;
      const beforeAtlas = before.views.find((view) => view.framework === 'atlas')!;
      assert.equal(beforeEnterprise.counts.telemetry_present_no_detection, 0);
      assert.equal(beforeEnterprise.counts.not_observable_in_lab, 6);
      assert.equal(beforeEnterprise.counts.no_evidence_yet, 9);
      assert.equal(beforeAtlas.counts.telemetry_present_no_detection, 0);
      assert.equal(beforeAtlas.counts.not_observable_in_lab, 3);
      assert.equal(beforeAtlas.counts.no_evidence_yet, 13);

      // Anonymous and bad-token requests are refused; native tokens cannot touch connector work.
      assert.equal((await bearer('/api/v1/lab/observations', null, { v: '1.0' })).statusCode, 401);
      assert.deepEqual((await bearer('/api/v1/lab/observations', 'wrong-token', { v: '1.0' })).json(),
        { error: 'connector_auth' });
      for (const [url, payload] of [
        ['/api/v1/lab/work/claim', { v: '1.0' }],
        ['/api/v1/lab/work/work-1/begin', { v: '1.0', attempt_id: 'attempt-1' }],
      ] as const) {
        const denied = await bearer(url, TOKENS.erp, payload);
        assert.equal(denied.statusCode, 403, url);
        assert.deepEqual(denied.json(), { error: 'connector_scope' });
      }
      const workClaim = await bearer('/api/v1/lab/work/claim', WORK_TOKEN, { v: '1.0' });
      assert.equal(workClaim.statusCode, 200, workClaim.body);

      // A connector confirms a successful source read with its own scoped token.
      // The server fixes lab and source from the token and stamps the time; the
      // request cannot name another source or supply a timestamp.
      assert.equal((await bearer('/api/v1/lab/source-reads', null, { v: '1.0' })).statusCode, 401);
      assert.deepEqual((await bearer('/api/v1/lab/source-reads', 'wrong-token', { v: '1.0' })).json(),
        { error: 'connector_auth' });
      const invalidSourceRead = await bearer('/api/v1/lab/source-reads', TOKENS.erp, {
        v: '1.0', source: 'mail', read_at: '2026-01-01T00:00:00.000Z',
      });
      assert.equal(invalidSourceRead.statusCode, 422, invalidSourceRead.body);
      assert.deepEqual(invalidSourceRead.json(), { error: 'invalid_source_read' });
      const erpReadResponse = await bearer('/api/v1/lab/source-reads', TOKENS.erp, { v: '1.0' });
      assert.equal(erpReadResponse.statusCode, 200, erpReadResponse.body);
      assert.equal(erpReadResponse.headers['cache-control'], 'no-store');
      const erpRead = erpReadResponse.json<ConnectorSourceReadAck>();
      assert.ok(Value.Check(ConnectorSourceReadAck, erpRead), erpReadResponse.body);
      assert.equal(erpRead.source, 'erp');
      assert.ok(Number.isFinite(Date.parse(erpRead.read_at)));
      const erpReadAgainResponse = await bearer('/api/v1/lab/source-reads', TOKENS.erp, { v: '1.0' });
      assert.equal(erpReadAgainResponse.statusCode, 200, erpReadAgainResponse.body);
      assert.ok(Date.parse(erpReadAgainResponse.json<ConnectorSourceReadAck>().read_at) >= Date.parse(erpRead.read_at));
      const billingReadResponse = await bearer('/api/v1/lab/source-reads', WORK_TOKEN, { v: '1.0' });
      assert.equal(billingReadResponse.statusCode, 200, billingReadResponse.body);
      assert.equal(billingReadResponse.json<ConnectorSourceReadAck>().source, 'billing');
      assert.deepEqual((await pool.query<{ lab_id: string; source: string }>(
        'SELECT lab_id, source FROM hosted_source_reads ORDER BY lab_id, source')).rows,
      [{ lab_id: HOSTED_LAB, source: 'billing' }, { lab_id: HOSTED_LAB, source: 'erp' }]);

      const fixtures = nativeFixtures();
      for (const [source, record] of Object.entries(fixtures) as Array<[keyof typeof TOKENS, NativeObservationRecord]>) {
        assert.equal(record.subject.source, source);
        assert.equal(record.subject.org_id, 'org-a');
        // A native token cannot write another source's or org's scope.
        const wrongScope = source === 'erp'
          ? { ...record, subject: { ...record.subject, org_id: 'org-b' } }
          : { ...record, subject: { ...record.subject, source: 'erp' } };
        const crossed = await bearer('/api/v1/lab/observations', TOKENS[source], { v: '1.0', cursor: 1, record: wrongScope });
        assert.equal(crossed.statusCode, 403, source);
        assert.deepEqual(crossed.json(), { error: 'connector_scope' });
      }

      // Schema and store checks fail closed on sensitive fact keys and legacy episode records.
      const erpRecord = fixtures.erp;
      const sensitive = await bearer('/api/v1/lab/observations', TOKENS.erp, {
        v: '1.0', cursor: 1, record: { ...erpRecord, facts: { ...erpRecord.facts, article_body: 'raw text' } },
      });
      assert.equal(sensitive.statusCode, 422);
      assert.deepEqual(sensitive.json(), { error: 'invalid_source_record' });
      const legacy = await bearer('/api/v1/lab/observations', TOKENS.erp, {
        v: '1.0', cursor: 1,
        record: { ...erpRecord, record_kind: 'simulated_episode_source' },
      });
      assert.equal(legacy.statusCode, 422);
      assert.deepEqual(legacy.json(), { error: 'invalid_connector_upload' });

      // Each source uploads its redacted native record at cursor 1; replay is idempotent.
      const accepted = new Map<keyof typeof TOKENS, ConnectorAck>();
      for (const source of ['erp', 'identity', 'ticketing', 'ai-agent', 'settlement', 'mail'] as const) {
        const upload = { v: '1.0', cursor: 1, record: fixtures[source] };
        const response = await bearer('/api/v1/lab/observations', TOKENS[source], upload);
        assert.equal(response.statusCode, 200, `${source}: ${response.body}`);
        const ack = response.json<ConnectorAck>();
        assert.ok(Value.Check(ConnectorAck, ack), `${source}: ${response.body}`);
        assert.equal(ack.accepted_cursor, 1);
        assert.equal(ack.duplicate, false);
        assert.ok('record_kind' in ack.observation && ack.observation.record_kind === 'native_observation');
        assert.equal(ack.observation.subject.source, source);
        assert.equal((ack.observation as NativeObservationRecord).native_id, fixtures[source].native_id);
        assert.ok(Value.Check(Observation, ack.observation));
        const replay = await bearer('/api/v1/lab/observations', TOKENS[source], upload);
        assert.equal(replay.statusCode, 200, `${source} replay: ${replay.body}`);
        const replayAck = replay.json<ConnectorAck>();
        assert.equal(replayAck.duplicate, true);
        assert.equal(replayAck.observation.ref, ack.observation.ref);
        accepted.set(source, ack);
      }
      // Cursor gaps and conflicting rewrites stay refused without advancing the stream.
      const gap = await bearer('/api/v1/lab/observations', TOKENS.erp, {
        v: '1.0', cursor: 3, record: { ...erpRecord, native_id: 'erp-invoice-other' },
      });
      assert.equal(gap.statusCode, 409);
      assert.deepEqual(gap.json(), { error: 'connector_cursor_conflict' });
      const conflict = await bearer('/api/v1/lab/observations', TOKENS.erp, {
        v: '1.0', cursor: 2, record: { ...erpRecord, facts: { ...erpRecord.facts, workflow_state: 'Released' } },
      });
      assert.equal(conflict.statusCode, 409);
      assert.deepEqual(conflict.json(), { error: 'source_record_conflict' });
      assert.deepEqual((await pool.query<{ cursor: number }>(
        "SELECT cursor FROM connector_cursors WHERE lab_id=$1 AND connector_id='hosted-native' AND source='erp'",
        [HOSTED_LAB])).rows, [{ cursor: 1 }]);

      // Shift exposes native observations with source attribution; an operator can claim one.
      const erpAck = accepted.get('erp')!;
      const shiftResponse = await get('/api/v1/shift', operatorCookie);
      assert.equal(shiftResponse.statusCode, 200, shiftResponse.body);
      const shift = shiftResponse.json<{
        unclaimed: Array<{ ref: string; org_id: string; source: string; native_invoice_id: string; native_id: string;
          record: NativeObservationRecord }>;
      }>();
      const nativeUnclaimed = shift.unclaimed.filter((item) => item.record.record_kind === 'native_observation');
      assert.equal(nativeUnclaimed.length, 6);
      const erpRow = nativeUnclaimed.find((item) => item.ref === erpAck.observation.ref)!;
      assert.equal(erpRow.org_id, 'org-a');
      assert.equal(erpRow.source, 'erp');
      assert.equal(erpRow.native_invoice_id, 'ACC-PINV-2026-00002');
      assert.equal(erpRow.record.operation, 'erp.purchase_invoice.revision_recorded');
      assert.equal(erpRow.record.actor, 'erp-user-p03-finance-org-a-ares-test');
      const ticketRow = nativeUnclaimed.find((item) => item.source === 'ticketing')!;
      assert.equal(ticketRow.native_invoice_id, 'ticket-78002');
      assert.equal(ticketRow.record.facts.ticket_ref, 'zammad-ticket-78002');

      const opened = await post('/api/v1/cases', operatorCookie, {
        v: '1.0', request_id: 'native-journey-erp-case', evidence_ref: erpAck.observation.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const openedCase = opened.json<CaseSnapshot>();
      assert.ok(Value.Check(CaseSnapshot, openedCase));
      assert.deepEqual(openedCase.scope, {
        org_id: 'org-a', source: 'erp', native_invoice_id: 'ACC-PINV-2026-00002',
      });
      assert.deepEqual(openedCase.evidence_refs, [erpAck.observation.ref]);
      const caseResponse = await get(`/api/v1/cases/${openedCase.case_id}`, operatorCookie);
      assert.equal(caseResponse.statusCode, 200, caseResponse.body);
      const caseRead = caseResponse.json<CaseRead & { owner_display_name: string; labels: Record<string, string> }>();
      assert.deepEqual(caseRead.case, openedCase);
      assert.equal(caseRead.changes.length, 1);
      assert.equal(caseRead.changes[0]!.change.target, null);
      assert.equal(caseRead.changes[0]!.principal_id, caseRead.case.owner);
      assert.ok(caseRead.owner_display_name.length > 0);
      const observationResponse = await get(`/api/v1/observations/${erpAck.observation.ref}`, operatorCookie);
      assert.equal(observationResponse.statusCode, 200, observationResponse.body);
      const storedObservation = observationResponse.json<Observation>();
      assert.ok(Value.Check(Observation, storedObservation));
      assert.ok('record_kind' in storedObservation && storedObservation.record_kind === 'native_observation');
      assert.deepEqual(storedObservation, erpAck.observation);
      const afterShift = (await get('/api/v1/shift', operatorCookie)).json<{ unclaimed: Array<{ ref: string }> }>();
      assert.equal(afterShift.unclaimed.some((item) => item.ref === erpAck.observation.ref), false);

      // Coverage now verifies telemetry-only rows from persisted native records,
      // keeps observed_and_detected at zero and leaves undeclared gaps open.
      const afterResponse = await get('/api/v1/coverage', operatorCookie);
      assert.equal(afterResponse.statusCode, 200, afterResponse.body);
      const after = afterResponse.json<CoverageRead>();
      assert.ok(Value.Check(CoverageRead, after), JSON.stringify(after));
      assert.deepEqual(after.observation_scope, {
        normal_ingress_records: 8, fixture_records_excluded: 0,
        legacy_simulation_replay_records_excluded: 0,
      });
      const enterprise = after.views.find((view) => view.framework === 'attack-enterprise')!;
      const atlas = after.views.find((view) => view.framework === 'atlas')!;
      assert.equal(enterprise.counts.observed_and_detected, 0);
      assert.equal(enterprise.counts.telemetry_present_no_detection, 2);
      assert.equal(enterprise.counts.not_observable_in_lab, 6);
      assert.equal(enterprise.counts.no_evidence_yet, 7);
      assert.equal(atlas.counts.observed_and_detected, 0);
      assert.equal(atlas.counts.telemetry_present_no_detection, 1);
      assert.equal(atlas.counts.not_observable_in_lab, 3);
      assert.equal(atlas.counts.no_evidence_yet, 12);
      assert.deepEqual(enterprise.observed_and_detected_tactics, []);
      assert.deepEqual(atlas.observed_and_detected_tactics, []);
      const row = (view: typeof enterprise, tacticId: string) =>
        view.tactics.find((entry) => entry.tactic.id === tacticId)!;
      const persistence = row(enterprise, 'TA0003');
      assert.equal(persistence.state, 'telemetry_present_no_detection');
      assert.deepEqual(persistence.telemetry_sources.map((entry) => entry.source), ['identity']);
      assert.equal(persistence.detections.length, 0);
      const impact = row(enterprise, 'TA0040');
      assert.equal(impact.state, 'telemetry_present_no_detection');
      assert.deepEqual(impact.telemetry_sources.map((entry) => entry.source), ['erp', 'settlement']);
      assert.equal(impact.detections.length, 0);
      const execution = row(atlas, 'AML.TA0005');
      assert.equal(execution.state, 'telemetry_present_no_detection');
      assert.deepEqual(execution.telemetry_sources.map((entry) => entry.source), ['ai-agent']);
      assert.equal(execution.detections.length, 0);
      // Role delta/elevation, collection and initial access stay honest gaps.
      assert.equal(row(enterprise, 'TA0004').state, 'no_evidence_yet');
      assert.equal(row(enterprise, 'TA0009').state, 'no_evidence_yet');
      assert.equal(row(enterprise, 'TA0001').state, 'not_observable_in_lab');
      assert.equal(row(atlas, 'AML.TA0000').state, 'no_evidence_yet');
      assert.equal(row(atlas, 'AML.TA0012').state, 'no_evidence_yet');
      for (const view of [enterprise, atlas]) {
        for (const tacticRow of view.tactics) {
          assert.equal(tacticRow.detections.length, 0, `${view.framework}:${tacticRow.tactic.id}`);
        }
      }
      const technique = await get(
        '/api/v1/coverage?framework=attack-enterprise&technique=T1565', operatorCookie);
      assert.equal(technique.statusCode, 200, technique.body);
      assert.deepEqual(technique.json<{ cases: unknown[] }>().cases, []);
    } finally {
      await hosted.close();
    }
  });
});
