import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { disposableLab } from '../../apps/api/synthetic.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-search-test-session-secret-at-least-thirty-two-bytes';
const CONNECTOR_TOKEN = 'hosted-search-connector-token';
const NATIVE_TOKENS = {
  erp: 'hosted-search-native-erp-token',
  ticketing: 'hosted-search-native-ticketing-token',
} as const;
const OTHER_CONNECTOR_TOKEN = 'hosted-search-other-connector-token';
const OTHER_MAIL_TOKEN = 'hosted-search-other-mail-token';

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

type SearchObservation = {
  ref: string; native_id: string; native_invoice_id: string;
  occurred_at: string; received_at: string;
  subject: { org_id: string; source: string; native_invoice_id: string };
};

type SearchCase = {
  case_id: string; revision: number; evidence_refs: string[]; owner: string; owner_display_name: string;
  status: string; scope: { org_id: string; source: string; native_invoice_id: string };
  opened_at: string; outstanding_action_ids: string[];
  simulated: boolean | null;
};

type SearchBucket = { from: string; to: string; count: number };

type SourceFreshnessEntry = {
  source: string; collected: boolean;
  state: 'fresh' | 'stale' | 'unknown' | 'unavailable';
  source_read_at: string | null; stale: boolean;
  last_event_at: string | null; last_attempt_at: string | null; last_error: string | null;
  last_failure_at: string | null; last_failure_reason: string | null;
  collector_notices: string[];
};
type WorkerFreshness = { last_run_at: string | null; last_result: 'ok' | 'error' | null };

type SourceReadAck = { v: string; source: string; read_at: string; error?: string };

function sourceEntry(
  entry: Pick<SourceFreshnessEntry, 'source' | 'collected' | 'state' | 'source_read_at' | 'stale'>
    & Partial<Pick<SourceFreshnessEntry,
      'last_event_at' | 'last_attempt_at' | 'last_error' | 'last_failure_at'
      | 'last_failure_reason' | 'collector_notices'>>,
): SourceFreshnessEntry {
  return {
    last_event_at: null, last_attempt_at: null, last_error: null,
    last_failure_at: null, last_failure_reason: null, collector_notices: [], ...entry,
  };
}

type SearchObservationCaseLink = {
  ref: string;
  opened_from: SearchCase[];
  cited_by: SearchCase[];
};

type SearchBody = {
  v: string; lab_id: string;
  query: { q: string; org_id: string; source: string; native_invoice_id: string };
  filters: {
    q: string; org: string; source: string; item: string;
    only: string[]; not: string[]; by: string;
    from: string | null; to: string | null; last: number | null;
  };
  pinned_at: string; window: { from: string | null; to: string | null };
  page_size: number; next_cursor: string | null;
  source_freshness: {
    checked_at: string; stale_after_seconds: number;
    worker: WorkerFreshness; sources: SourceFreshnessEntry[];
  };
  totals: {
    observations: { count: number; exact: boolean };
    cases: { count: number; exact: boolean };
    newer: { count: number; exact: boolean };
    newer_cases: { count: number; exact: boolean };
  };
  count_cap: number;
  buckets: null | { by: string; step_minutes: number; observations: SearchBucket[]; cases: SearchBucket[] };
  observations: SearchObservation[];
  cases: SearchCase[];
  observation_case_links: SearchObservationCaseLink[];
  highlights: Array<{ kind: string; id: string; label: string }>;
  labels: Record<string, string>;
  error?: string; field?: string;
};

type SearchParams = Record<string, string | string[] | undefined>;

async function requestSearch(hosted: Hosted, cookie: string, params: SearchParams) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const entry of value) query.append(key, entry);
    else query.set(key, value);
  }
  const text = query.toString();
  const response = await hosted.inject({
    method: 'GET', url: `/api/v1/search${text ? `?${text}` : ''}`, headers: { cookie },
  });
  return { response, body: response.json<SearchBody>() };
}

async function expectSearch(hosted: Hosted, cookie: string, params: SearchParams): Promise<SearchBody> {
  const { response, body } = await requestSearch(hosted, cookie, params);
  assert.equal(response.statusCode, 200, `${JSON.stringify(params)} -> ${response.statusCode} ${response.body}`);
  return body;
}

async function reportSourceRead(hosted: Hosted, token: string, payload: unknown = { v: '1.0' }) {
  const response = await hosted.inject({
    method: 'POST', url: '/api/v1/lab/source-reads',
    headers: { authorization: `Bearer ${token}` },
    payload: payload as Record<string, unknown>,
  });
  return { response, body: response.json<SourceReadAck>() };
}

function refs(body: SearchBody): string[] {
  return body.observations.map((observation) => observation.ref);
}

function sourceStatus(body: SearchBody, source: string): SourceFreshnessEntry {
  const matches = body.source_freshness.sources.filter((entry) => entry.source === source);
  assert.equal(matches.length, 1, `exactly one freshness entry for ${source}`);
  return matches[0]!;
}

function refFor(group: string, n: number): string {
  return `${group}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

function expectRefSet(body: SearchBody, expected: string[], label: string) {
  assert.deepEqual(sorted(refs(body)), sorted(expected), `${label}: refs`);
  assert.equal(body.totals.observations.count, expected.length, `${label}: total`);
  assert.equal(body.totals.observations.exact, true, `${label}: exact total`);
}

type FilterRowSpec = {
  n: number; org: string; source: string; nativeId: string; invoiceId: string;
  actor: string | null; actorKind: 'human' | 'service' | 'unknown';
  operation: string; result: string; occurredAt: string; receivedAt: string;
  facts: Record<string, string | number>;
  extra?: Record<string, unknown>;
};

function makeRecord(spec: FilterRowSpec) {
  return {
    v: '1.0',
    subject: { org_id: spec.org, source: spec.source, native_invoice_id: spec.invoiceId },
    native_id: spec.nativeId,
    source_revision: 1,
    occurred_at: spec.occurredAt,
    actor: spec.actor,
    actor_kind: spec.actorKind,
    operation: spec.operation,
    result: spec.result,
    facts: spec.facts,
    ...spec.extra,
  };
}

async function insertObservation(
  pool: Pool, lab: string, ref: string, spec: FilterRowSpec, receivedAt: string,
) {
  const record = makeRecord(spec);
  await pool.query(`
    INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record, received_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
  [lab, ref, spec.org, spec.source, spec.nativeId, spec.invoiceId, JSON.stringify(record), receivedAt]);
}

async function insertObservationWithRecord(
  pool: Pool, lab: string, ref: string, spec: FilterRowSpec, record: unknown, receivedAt: string,
) {
  await pool.query(`
    INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record, received_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
  [lab, ref, spec.org, spec.source, spec.nativeId, spec.invoiceId, JSON.stringify(record), receivedAt]);
}

async function insertLateObservation(
  pool: Pool, lab: string, ref: string, spec: FilterRowSpec,
) {
  const record = makeRecord(spec);
  await pool.query(`
    INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record, received_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,clock_timestamp())`,
  [lab, ref, spec.org, spec.source, spec.nativeId, spec.invoiceId, JSON.stringify(record)]);
}

async function insertCase(
  pool: Pool, lab: string, caseId: string, spec: FilterRowSpec, evidenceRef: string, requestId: string,
  changedAt: string,
) {
  await pool.query(`
    INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
    VALUES ($1,$2,$3,$4,$5,$6,'analyst',0,'open')`,
  [lab, caseId, spec.org, spec.source, spec.invoiceId, evidenceRef]);
  await pool.query(`
    INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
    VALUES ($1,'analyst',$2,$3,0,'{}'::jsonb,'{}'::jsonb,$4::timestamptz)`,
  [lab, requestId, caseId, changedAt]);
}

async function insertAttachChange(
  pool: Pool, lab: string, caseId: string, evidenceRef: string, revision: number,
  requestId: string, note?: string,
) {
  const input: Record<string, unknown> = {
    v: '1.0', request_id: requestId, expected_revision: revision - 1, kind: 'attach', evidence_ref: evidenceRef,
  };
  if (note !== undefined) input.note = note;
  await pool.query(`
    INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
    VALUES ($1,'analyst',$2,$3,$4,$5::jsonb,'{}'::jsonb,clock_timestamp())`,
  [lab, requestId, caseId, revision, JSON.stringify({ target: caseId, input })]);
}

async function dbInstant(pool: Pool, offset = '0 seconds'): Promise<string> {
  const { rows: [row] } = await pool.query<{ at: string }>(`
    SELECT to_char((clock_timestamp() + $1::interval) AT TIME ZONE 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`, [offset]);
  return row!.at;
}

async function insertCasedObservation(
  pool: Pool, lab: string, observationRef: string, caseId: string, spec: FilterRowSpec,
  receivedAt: string, requestId: string,
) {
  await insertObservation(pool, lab, observationRef, spec, receivedAt);
  await insertCase(pool, lab, caseId, spec, observationRef, requestId, '2026-12-25T00:00:00.000Z');
}

function sharedFinding(
  outputId: string, refs: string[], subject: Record<string, unknown>,
): Record<string, unknown> {
  return {
    output_id: outputId, type: 'finding', evidence_refs: refs, subject,
    observed_behavior: 'Stored fixture behavior', severity: 'informational',
    why: 'Stored fixture reason grounded in the cited record.',
    contrary_evidence: [], uncertainty: 'Stored fixture uncertainty.', mappings: [],
  };
}

async function seedSharedTurn(pool: Pool, input: {
  labId?: string; turnId: string; kind: 'observe' | 'message';
  createdAt: string; outputs: unknown[]; observations: unknown[];
}) {
  const labId = input.labId ?? HOSTED_LAB;
  const common = {
    v: '1.0', lab_id: labId, turn_id: input.turnId, created_at: input.createdAt,
    commander_id: 'lab-defender', context_id: 'links-lab', authority_revision: 0,
    cases: [], observations: input.observations, inputs: [], precedents: [], grants: [],
    capabilities: [], gaps: [],
  };
  const packet = input.kind === 'message'
    ? {
      ...common, kind: 'message',
      conversation: {
        thread_id: 'stored-private-thread', analyst_id: 'analyst',
        message_id: `stored-message-${input.turnId}`, text: 'Stored private analyst chat.',
        object_ref: null,
      },
    }
    : {
      ...common, kind: 'observe',
      batch: { batch_id: 'batch-links-seed', part: 1, parts: 1, first_seq: 1, last_seq: 1, through_seq: 1 },
    };
  const result = { state: 'applied', outputs: input.outputs, recorded_at: input.createdAt };
  await pool.query(`
    INSERT INTO p06_defender_turns(lab_id,turn_id,packet,result,connection,checked_at)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,'connected',$5)`,
  [labId, input.turnId, JSON.stringify(packet), JSON.stringify(result), input.createdAt]);
}

function linksByRef(body: SearchBody): Map<string, SearchObservationCaseLink> {
  assert.deepEqual(body.observation_case_links.map((entry) => entry.ref), refs(body),
    'observation_case_links has one entry per visible observation in the same order');
  return new Map(body.observation_case_links.map((entry) => [entry.ref, entry]));
}

function caseIdsOf(cases: SearchCase[]): string[] {
  return cases.map((item) => item.case_id);
}

function searchSpec(
  source: string, nativeId: string, invoiceId: string, occurredAt: string, receivedAt: string,
): FilterRowSpec {
  return {
    n: 1, org: 'org-roll', source, nativeId, invoiceId,
    actor: 'roll-actor', actorKind: 'human', operation: 'search.event', result: 'recorded',
    occurredAt, receivedAt, facts: { invoice_number: invoiceId, currency: 'USD' },
  };
}

function decodeCursor(cursor: string): { payload: Record<string, unknown>; mac: string } {
  const parts = cursor.split('.');
  assert.equal(parts.length, 3, 'cursor has three parts');
  assert.equal(parts[0], 'v1', 'cursor version prefix');
  const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  return { payload, mac: parts[2]! };
}

function encodeCursor(payload: Record<string, unknown>, mac?: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return mac === undefined ? body : `v1.${body}.${mac}`;
}

const FILTER_ROWS: FilterRowSpec[] = [
  {
    n: 1, org: 'org-f1', source: 'billing', nativeId: 'filter-1', invoiceId: 'FINV-1',
    actor: 'alice', actorKind: 'human', operation: 'invoice.dispute.recorded', result: 'recorded',
    occurredAt: '2026-12-14T08:00:00.000Z', receivedAt: '2026-12-15T10:00:00.000Z',
    facts: { invoice_number: 'FINV-1', currency: 'USD', batch: 'A' },
  },
  {
    n: 2, org: 'org-f1', source: 'billing', nativeId: 'filter-2', invoiceId: 'FINV-2',
    actor: 'bob', actorKind: 'human', operation: 'invoice.dispute.recorded', result: 'held',
    occurredAt: '2026-12-14T09:00:00.000Z', receivedAt: '2026-12-15T10:01:00.000Z',
    facts: { invoice_number: 'FINV-2', currency: 'USD', batch: 'A' },
  },
  {
    n: 3, org: 'org-f1', source: 'billing', nativeId: 'filter-3', invoiceId: 'FINV-3',
    actor: null, actorKind: 'unknown', operation: 'invoice.dispute.recorded', result: 'recorded',
    occurredAt: '2026-12-14T10:00:00.000Z', receivedAt: '2026-12-15T10:02:00.000Z',
    facts: { invoice_number: 'FINV-3', currency: 'USD', batch: 'B' },
  },
  {
    n: 4, org: 'org-f2', source: 'erp', nativeId: 'filter-4', invoiceId: 'FINV-4',
    actor: 'alice', actorKind: 'human', operation: 'invoice.dispute.recorded', result: 'recorded',
    occurredAt: '2026-12-14T11:00:00.000Z', receivedAt: '2026-12-15T10:03:00.000Z',
    facts: { invoice_number: 'FINV-4', currency: 'USD' },
  },
  {
    n: 5, org: 'org-f2', source: 'erp', nativeId: 'filter-5', invoiceId: 'FINV-5',
    actor: 'service-1', actorKind: 'service', operation: 'invoice.hold.requested', result: 'failed',
    occurredAt: '2026-12-14T12:00:00.000Z', receivedAt: '2026-12-15T10:04:00.000Z',
    facts: { invoice_number: 'FINV-5', currency: 'USD', batch: 'A' },
    extra: { acting_as: 'bot', delegated_by: 'ops' },
  },
  {
    n: 6, org: 'org-f1', source: 'erp', nativeId: 'filter-6', invoiceId: 'FINV-6',
    actor: 'bob', actorKind: 'human', operation: 'invoice.dispute.recorded', result: 'ignored',
    occurredAt: '2026-12-14T13:00:00.000Z', receivedAt: '2026-12-15T10:05:00.000Z',
    facts: { invoice_number: 'FINV-6', currency: 'USD', batch: 'B' },
  },
  {
    n: 7, org: 'org-f2', source: 'billing', nativeId: 'filter-7', invoiceId: 'FINV-7',
    actor: 'carol', actorKind: 'service', operation: 'payment.recorded', result: 'recorded',
    occurredAt: '2026-12-14T14:00:00.000Z', receivedAt: '2026-12-15T10:06:00.000Z',
    facts: { invoice_number: 'FINV-7', currency: 'EUR', batch: 'A' },
  },
  {
    n: 8, org: 'org-f1', source: 'billing', nativeId: 'filter-8', invoiceId: 'FINV-8',
    actor: null, actorKind: 'unknown', operation: 'invoice.dispute.recorded', result: 'recorded',
    occurredAt: '2026-12-14T15:00:00.000Z', receivedAt: '2026-12-15T10:07:00.000Z',
    facts: { invoice_number: 'FINV-8', currency: 'USD', batch: 'B' },
  },
];

function filterRef(n: number): string {
  return refFor('30000000', n);
}

function filterRefs(...ns: number[]): string[] {
  return ns.map(filterRef);
}

test('P16B hosted search: filters over everything stored, stable paging, honest totals and newer matches', async (t) => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    let fixedNow: number | null = null;
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: false,
      nowMs: () => fixedNow ?? Date.now(),
      connectorToken: CONNECTOR_TOKEN,
      nativeConnectors: [
        { token: NATIVE_TOKENS.erp, orgId: 'org-a', source: 'erp' },
        { token: NATIVE_TOKENS.ticketing, orgId: 'org-a', source: 'ticketing' },
      ],
    });
    try {
      const cookie = await signIn(hosted, provider, {
        subject: 'zoltra-search-1', email: 'rina.search@zoltra.test', email_verified: true,
        givenName: 'Rina', familyName: 'K',
      });

      // Filter dataset: eight records with varied fields, plus four matching cases.
      for (const spec of FILTER_ROWS) {
        await insertObservation(pool, HOSTED_LAB, filterRef(spec.n), spec, spec.receivedAt);
      }
      const caseRows = [1, 2, 5, 7];
      for (const n of caseRows) {
        const spec = FILTER_ROWS[n - 1]!;
        await insertCase(
          pool, HOSTED_LAB, refFor('60000000', n), spec, filterRef(n), `case-${n}`,
          `2026-12-16T00:00:0${n}.000Z`);
      }

      // Page dataset: 65 records; 60 share one received_at and the boundary splits them.
      const pageBase = Date.UTC(2026, 10, 1, 0, 0, 0);
      for (let n = 1; n <= 65; n += 1) {
        const spec: FilterRowSpec = {
          n, org: 'org-p', source: 'page', nativeId: `page-${n}`, invoiceId: `PAGE-${n}`,
          actor: 'page-bot', actorKind: 'service', operation: 'page.event', result: 'recorded',
          occurredAt: new Date(pageBase + n * 60_000).toISOString(),
          receivedAt: n <= 60 ? '2026-12-10T00:00:00.000000Z' : '2026-12-10T00:00:01.000000Z',
          facts: { invoice_number: `PAGE-${n}`, currency: 'USD' },
        };
        await insertObservation(pool, HOSTED_LAB, refFor('20000000', n), spec, spec.receivedAt);
      }

      // Recent dataset for the moving "last" window.
      const recentNow = Date.now();
      for (const [n, receivedAgo, occurredAgo] of [
        [1, 2 * 60_000, 3 * 60_000],
        [2, 2 * 60 * 60_000, 5 * 60 * 60_000],
      ] as const) {
        const spec: FilterRowSpec = {
          n, org: 'org-r', source: 'recent', nativeId: `recent-${n}`, invoiceId: `RINV-${n}`,
          actor: 'recent-actor', actorKind: 'human', operation: 'recent.event', result: 'recorded',
          occurredAt: new Date(recentNow - occurredAgo).toISOString(),
          receivedAt: new Date(recentNow - receivedAgo).toISOString(),
          facts: { invoice_number: `RINV-${n}`, currency: 'USD' },
        };
        await insertObservation(pool, HOSTED_LAB, refFor('70000000', n), spec, spec.receivedAt);
      }

      // Another lab's records must never surface in this lab's search or cursors.
      for (let n = 1; n <= 51; n += 1) {
        const foreignSpec: FilterRowSpec = {
          n, org: 'org-o', source: 'page', nativeId: `other-secret-${n}`, invoiceId: `SECRET-INV-${n}`,
          actor: 'other', actorKind: 'human', operation: 'secret.op', result: 'recorded',
          occurredAt: '2026-12-10T00:00:00.000Z',
          receivedAt: `2026-12-10T00:00:${String(n).padStart(2, '0')}.000000Z`,
          facts: { invoice_number: `SECRET-INV-${n}`, currency: 'USD' },
        };
        await insertObservation(pool, 'other-lab', refFor('80000000', n), foreignSpec, foreignSpec.receivedAt);
      }

      await t.test('filters apply before the page limit with OR within a field, AND across fields and missing values', async () => {
        const base = await expectSearch(hosted, cookie, { q: 'FINV' });
        assert.equal(base.observations.length, 8);
        assert.equal(base.totals.observations.exact, true);
        assert.equal(base.totals.cases.count, 4);
        assert.equal(base.totals.cases.exact, true);
        assert.equal(base.next_cursor, null);
        assert.equal(base.lab_id, HOSTED_LAB);
        assert.match(base.pinned_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
        assert.deepEqual(base.window, { from: null, to: null });
        assert.equal(base.cases.every((item) => typeof item.owner_display_name === 'string' && item.owner_display_name.length > 0), true);

        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['result:recorded', 'result:held'] }), filterRefs(1, 2, 3, 4, 7, 8), 'OR within result');
        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', only: ['result:recorded', 'result:held', 'source:billing'],
        }), filterRefs(1, 2, 3, 7, 8), 'AND with source');
        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', only: ['actor:alice', 'actor:bob', 'result:recorded'],
        }), filterRefs(1, 4), 'OR actor then AND result');

        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['actor:'] }), filterRefs(3, 8), 'missing actor matched');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['fact.batch:'] }), filterRefs(4), 'missing fact matched');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', not: ['actor:'] }), filterRefs(1, 2, 4, 5, 6, 7), 'not missing actor');
        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', not: ['result:recorded', 'result:ignored'],
        }), filterRefs(2, 5), 'not OR within field');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', not: ['fact.batch:A'] }), filterRefs(3, 4, 6, 8), 'not fact');
        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', only: ['fact.batch:A', 'fact.batch:B'],
        }), filterRefs(1, 2, 3, 5, 6, 7, 8), 'OR facts');

        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['operation:invoice.hold.requested'] }), filterRefs(5), 'operation');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['actor:bob'] }), filterRefs(2, 6), 'actor');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['actor_kind:service'] }), filterRefs(5, 7), 'actor kind');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['result:held'] }), filterRefs(2), 'result');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['native_id:filter-3'] }), filterRefs(3), 'record id');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['item:FINV-4'] }), filterRefs(4), 'item');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['org:org-f2'] }), filterRefs(4, 5, 7), 'org filter');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['source:erp'] }), filterRefs(4, 5, 6), 'source filter');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['fact.currency:EUR'] }), filterRefs(7), 'fact');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['acting_as:bot'] }), filterRefs(5), 'acting as');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', only: ['delegated_by:ops'] }), filterRefs(5), 'delegated by');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', org_id: 'org-f1', native_invoice_id: 'FINV-2' }), filterRefs(2), 'legacy aliases');

        expectRefSet(await expectSearch(hosted, cookie, { q: 'filter-3' }), filterRefs(3), 'q native id');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'invoice.hold.requested' }), filterRefs(5), 'q operation');

        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', from: '2026-12-15T10:02:00.000Z', to: '2026-12-15T10:05:00.000Z',
        }), filterRefs(3, 4, 5), 'received from inclusive to exclusive');
        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', from: '2026-12-15T10:02:00.000Z', to: '2026-12-15T10:02:00.000Z',
        }), [], 'received empty boundary window');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', from: '2026-12-15T10:02:00.000Z' }), filterRefs(3, 4, 5, 6, 7, 8), 'received from only');
        expectRefSet(await expectSearch(hosted, cookie, { q: 'FINV', to: '2026-12-15T10:02:00.000Z' }), filterRefs(1, 2), 'received to exclusive');

        const occurred = await expectSearch(hosted, cookie, {
          q: 'FINV', by: 'occurred', from: '2026-12-14T09:00:00.000Z', to: '2026-12-14T12:00:00.000Z',
        });
        assert.deepEqual(refs(occurred), filterRefs(4, 3, 2), 'ordered by chosen occurred time');
        assert.equal(occurred.filters.by, 'occurred');
        expectRefSet(await expectSearch(hosted, cookie, {
          q: 'FINV', by: 'occurred', to: '2026-12-14T09:00:00.000Z',
        }), filterRefs(1), 'occurred to exclusive');

        const lastHour = await expectSearch(hosted, cookie, { source: 'recent', last: '60' });
        expectRefSet(lastHour, [refFor('70000000', 1)], 'last 60 minutes received');
        assert.equal(lastHour.window.to, null);
        assert.notEqual(lastHour.window.from, null);
        expectRefSet(await expectSearch(hosted, cookie, { source: 'recent', last: '180' }), [refFor('70000000', 2), refFor('70000000', 1)], 'last 180 minutes received');
        const lastOccurred = await expectSearch(hosted, cookie, { source: 'recent', last: '60', by: 'occurred' });
        expectRefSet(lastOccurred, [refFor('70000000', 1)], 'last 60 minutes occurred');
        assert.equal(lastOccurred.window.to, lastOccurred.pinned_at);
        assert.ok(lastOccurred.buckets);
        assert.equal(
          lastOccurred.buckets.observations.reduce((sum, bucket) => sum + bucket.count, 0),
          lastOccurred.totals.observations.count,
          'occurred buckets cover rows under a microsecond pinned boundary');
      });

      await t.test('invalid filters, times, pins and buckets are rejected before reading records', async () => {
        const cases: Array<[SearchParams, string]> = [
          [{ q: 'FINV', only: ['unknown:x'] }, 'only'],
          [{ q: 'FINV', only: ['constructor:x'] }, 'only'],
          [{ q: 'FINV', only: ['__proto__:x'] }, 'only'],
          [{ q: 'FINV', not: ['toString:x'] }, 'not'],
          [{ q: 'FINV', not: ['missing-field'] }, 'not'],
          [{ q: 'FINV', from: 'not-a-time' }, 'from'],
          [{ q: 'FINV', to: '2026-02-30T10:00:00Z' }, 'to'],
          [{ q: 'FINV', by: 'other' }, 'by'],
          [{ q: 'FINV', last: '60', from: '2026-12-15T10:00:00.000Z' }, 'last'],
          [{ q: 'FINV', org: 'org-f1', org_id: 'org-f2' }, 'org'],
          [{ q: 'FINV', item: 'FINV-1', native_invoice_id: 'FINV-2' }, 'item'],
          [{ q: 'FINV', pin: 'not-a-pin' }, 'pin'],
          [{ q: 'FINV', pin: '2026-02-30T10:00:00.000000Z' }, 'pin'],
          [{ q: 'FINV', bucket: '0' }, 'bucket'],
          [{ q: 'FINV', only: Array.from({ length: 51 }, (_, index) => `actor:a${index}`) }, 'only'],
          [{ q: 'FINV', only: ['fact.bad key:x'] }, 'only'],
        ];
        for (const [params, field] of cases) {
          const { response, body } = await requestSearch(hosted, cookie, params);
          assert.equal(response.statusCode, 422, `${JSON.stringify(params)} -> ${response.statusCode} ${response.body}`);
          assert.deepEqual(body, { error: 'invalid_filter', field }, JSON.stringify(params));
          assert.equal(response.headers['cache-control'], 'no-store');
        }
      });

      await t.test('paging stays stable across timestamp ties and the chosen time', async () => {
        expectRefSet(await expectSearch(hosted, cookie, { source: 'page', only: ['native_id:page-5'] }),
          [refFor('20000000', 5)], 'field filter finds a record older than the newest 50');
        expectRefSet(await expectSearch(hosted, cookie, {
          source: 'page', by: 'occurred', from: '2026-11-01T00:04:30.000Z', to: '2026-11-01T00:06:00.000Z',
        }), [refFor('20000000', 5)], 'time filter finds a record older than the newest 50');

        const expectedReceived = [
          ...Array.from({ length: 5 }, (_, index) => 65 - index),
          ...Array.from({ length: 60 }, (_, index) => 60 - index),
        ].map((n) => refFor('20000000', n));
        const page1 = await expectSearch(hosted, cookie, { source: 'page' });
        assert.equal(page1.observations.length, 50);
        assert.equal(page1.totals.observations.count, 65);
        assert.equal(page1.totals.observations.exact, true);
        assert.deepEqual(refs(page1), expectedReceived.slice(0, 50));
        assert.ok(page1.next_cursor);
        assert.ok(page1.buckets);
        const page2 = await expectSearch(hosted, cookie, { source: 'page', cursor: page1.next_cursor });
        assert.deepEqual(refs(page2), expectedReceived.slice(50));
        assert.equal(page2.next_cursor, null);
        assert.equal(page2.totals.observations.count, 65);
        assert.equal(page2.pinned_at, page1.pinned_at);
        assert.deepEqual(page2.buckets, page1.buckets);
        const collected = [...refs(page1), ...refs(page2)];
        assert.equal(new Set(collected).size, 65, 'no repeated rows across pages');
        assert.deepEqual(collected, expectedReceived, 'no gaps or reordered rows');

        const expectedOccurred = Array.from({ length: 65 }, (_, index) => 65 - index)
          .map((n) => refFor('20000000', n));
        const occurred1 = await expectSearch(hosted, cookie, { source: 'page', by: 'occurred' });
        assert.deepEqual(refs(occurred1), expectedOccurred.slice(0, 50));
        assert.ok(occurred1.next_cursor);
        const occurred2 = await expectSearch(hosted, cookie, { source: 'page', by: 'occurred', cursor: occurred1.next_cursor });
        assert.deepEqual(refs(occurred2), expectedOccurred.slice(50));
        assert.equal(occurred2.next_cursor, null);
        assert.equal(occurred2.totals.observations.count, 65);

        const rePinned = await expectSearch(hosted, cookie, { source: 'page', pin: page1.pinned_at });
        assert.deepEqual(refs(rePinned), refs(page1));
        assert.equal(rePinned.next_cursor, page1.next_cursor);
        assert.equal(rePinned.pinned_at, page1.pinned_at);
        assert.deepEqual(rePinned.totals, page1.totals);

        const bucketPage = await expectSearch(hosted, cookie, { source: 'page', cursor: page1.next_cursor, bucket: '1' });
        assert.deepEqual(refs(bucketPage), refs(page2));
        assert.equal(bucketPage.buckets?.step_minutes, 1);
        const pinCursor = await expectSearch(hosted, cookie, {
          source: 'page', cursor: page1.next_cursor, pin: page1.pinned_at,
        });
        assert.deepEqual(refs(pinCursor), refs(page2));
      });

      await t.test('invalid, mismatched, tampered and cross-lab cursors are rejected', async () => {
        const page1 = await expectSearch(hosted, cookie, { source: 'page' });
        assert.ok(page1.next_cursor);
        const cursor = page1.next_cursor;
        const { payload, mac } = decodeCursor(cursor);

        for (const malformed of [
          '', 'not-json', 'bm90LWpzb24', encodeCursor(payload),
          `v1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.`,
        ]) {
          const { response, body } = await requestSearch(hosted, cookie, { source: 'page', cursor: malformed });
          assert.equal(response.statusCode, 400, `${JSON.stringify(malformed)} -> ${response.statusCode} ${response.body}`);
          assert.deepEqual(body, { error: 'invalid_cursor' });
        }
        const tamperedCases: Array<[Record<string, unknown>, string, string?]> = [
          [{ ...payload, lab: 'other-lab' }, 'invalid_cursor'],
          [{ ...payload, ref: 'not-a-uuid' }, 'invalid_cursor'],
          [{ ...payload, t: 'not-a-time' }, 'invalid_cursor'],
          [{ ...payload, t: '2000-01-01T00:00:00.000000Z' }, 'invalid_cursor'],
          [{ ...payload, v: 2 }, 'invalid_cursor'],
          [{ ...payload, scope: 'different' }, 'invalid_cursor'],
          [{ ...payload, t: '2000-01-01T00:00:00.000000Z' }, 'invalid_cursor', mac],
          [{ ...payload, pinned_at: '2000-01-01T00:00:00.000000Z' }, 'invalid_cursor', mac],
          [{ ...payload, from_at: '2000-01-01T00:00:00.000000Z' }, 'invalid_cursor', mac],
          [{ ...payload, ref: '20000000-0000-4000-8000-000000000001' }, 'invalid_cursor', mac],
          [{ ...payload, scope: 'different' }, 'invalid_cursor', mac],
        ];
        for (const [tampered, expected, originalMac] of tamperedCases) {
          const { response, body } = await requestSearch(hosted, cookie, {
            source: 'page', cursor: encodeCursor(tampered, originalMac),
          });
          assert.equal(response.statusCode, 400, `${JSON.stringify(tampered)} -> ${response.body}`);
          assert.deepEqual(body, { error: expected }, JSON.stringify(tampered));
        }

        const mismatches: Array<[SearchParams, string]> = [
          [{ source: 'page', q: 'page' }, 'cursor_scope_mismatch'],
          [{ source: 'page', only: ['result:recorded'] }, 'cursor_scope_mismatch'],
          [{ source: 'page', by: 'occurred' }, 'cursor_scope_mismatch'],
          [{ source: 'page', from: '2026-12-10T00:00:00.000Z' }, 'cursor_scope_mismatch'],
          [{ source: 'page', org: 'org-p' }, 'cursor_scope_mismatch'],
        ];
        for (const [filters, expected] of mismatches) {
          const { response, body } = await requestSearch(hosted, cookie, { ...filters, cursor });
          assert.equal(response.statusCode, 400, `${JSON.stringify(filters)} -> ${response.body}`);
          assert.deepEqual(body, { error: expected }, JSON.stringify(filters));
        }

        const pinMismatch = await requestSearch(hosted, cookie, {
          source: 'page', cursor, pin: '2026-12-10T00:00:00.000000Z',
        });
        assert.equal(pinMismatch.response.statusCode, 400, pinMismatch.response.body);
        assert.deepEqual(pinMismatch.body, { error: 'invalid_cursor' });

        const otherProvider = new FixtureAuthKitProvider();
        const otherHosted = await createHostedApp({
          pool, provider: otherProvider, sessionSecret: SESSION_SECRET,
          redirectUri: REDIRECT_URI, labId: 'other-lab', seed: false, migrations: false,
        });
        try {
          const otherCookie = await signIn(otherHosted, otherProvider, {
            subject: 'zoltra-search-other', email: 'other.search@zoltra.test', email_verified: true,
            givenName: 'Other', familyName: 'K',
          });
          const otherPage = await expectSearch(otherHosted, otherCookie, { source: 'page' });
          assert.ok(otherPage.next_cursor);
          const crossLab = await requestSearch(hosted, cookie, { source: 'page', cursor: otherPage.next_cursor });
          assert.equal(crossLab.response.statusCode, 400, crossLab.response.body);
          assert.deepEqual(crossLab.body, { error: 'invalid_cursor' });
        } finally {
          await otherHosted.close();
        }

        const foreign = await expectSearch(hosted, cookie, { q: 'SECRET-INV-1' });
        assert.deepEqual(refs(foreign), []);
        assert.deepEqual(foreign.cases, []);
        assert.equal(foreign.totals.observations.count, 0);
        assert.equal(foreign.totals.cases.count, 0);
        const labScoped = await expectSearch(hosted, cookie, { source: 'page' });
        assert.equal(labScoped.totals.observations.count, 65, 'foreign lab row is not counted');
      });

      await t.test('source freshness separates confirmed connector reads, stale, unknown and unavailable per lab', async () => {
        const now = Date.now();
        const p06At = new Date(now - 30_000).toISOString();
        const otherAt = new Date(now - 5_000).toISOString();
        await pool.query(`
          INSERT INTO connector_scopes (lab_id, connector_id, org_id, source) VALUES
            ($1,'stub','org-a','ledger'),
            ($1,'hosted-lab','org-a','billing'),
            ($1,'hosted-native','org-a','erp'),
            ($1,'hosted-native','org-a','ticketing'),
            ('other-lab','hosted-lab','org-a','billing'),
            ('other-lab','hosted-native','org-a','mail')
          ON CONFLICT DO NOTHING`, [HOSTED_LAB]);
        // Delayed defender completion timestamps must never be read as source reads.
        await pool.query(`
          INSERT INTO p06_source_cursors (lab_id, source, cursor_seq, updated_at) VALUES
            ($1,'billing',4,$2::timestamptz), ($1,'erp',7,$2::timestamptz),
            ($1,'ticketing',1,$2::timestamptz),
            ('other-lab','billing',2,$3::timestamptz), ('other-lab','other-only',1,$3::timestamptz)`,
        [HOSTED_LAB, p06At, otherAt]);
        const erpArrivalSpec: FilterRowSpec = {
          n: 1, org: 'org-f1', source: 'erp', nativeId: 'fresh-arrival-erp-1', invoiceId: 'FARR-1',
          actor: 'erp-sync', actorKind: 'service', operation: 'invoice.dispute.recorded', result: 'recorded',
          occurredAt: new Date(now - 30_000).toISOString(), receivedAt: new Date(now - 30_000).toISOString(),
          facts: { invoice_number: 'FARR-1', currency: 'USD' },
        };
        await insertObservation(
          pool, HOSTED_LAB, refFor('90000000', 1), erpArrivalSpec, erpArrivalSpec.receivedAt);
        await pool.query(`
          INSERT INTO hosted_source_reads (lab_id, source, read_at)
          VALUES ('other-lab','billing',$1::timestamptz)`, [otherAt]);

        // No connector read receipt yet: defender cursors and recent arrivals do not count.
        const billingLastEvent = '2026-12-15T10:07:00.000Z';
        const recentLastEvent = new Date(recentNow - 2 * 60_000).toISOString();
        const pageLastEvent = '2026-12-10T00:00:01.000Z';
        const emptyAll = await expectSearch(hosted, cookie, { q: 'NO-SUCH-ALL-XYZ' });
        assert.deepEqual(emptyAll.observations, []);
        assert.equal(emptyAll.source_freshness.stale_after_seconds, 900);
        assert.match(emptyAll.source_freshness.checked_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.deepEqual(emptyAll.source_freshness.worker, { last_run_at: null, last_result: null });
        assert.deepEqual(
          emptyAll.source_freshness.sources.map((entry) => entry.source),
          ['billing', 'erp', 'ledger', 'page', 'recent', 'ticketing'],
          'lab sources only, sorted, including configured and observed sources');
        for (const source of ['billing', 'erp', 'ledger', 'recent', 'ticketing']) {
          const lastEventAt = source === 'billing' ? billingLastEvent
            : source === 'erp' ? erpArrivalSpec.receivedAt
              : source === 'recent' ? recentLastEvent : null;
          assert.deepEqual(sourceStatus(emptyAll, source), sourceEntry({
            source, collected: true, state: 'unknown', source_read_at: null, stale: false,
            last_event_at: lastEventAt,
          }), `${source}: no confirmed read before the connector reports one`);
        }

        // A failed report is rejected and never advances freshness.
        const rejected = await reportSourceRead(hosted, 'wrong-token');
        assert.equal(rejected.response.statusCode, 401, rejected.response.body);
        assert.deepEqual(rejected.body, { error: 'connector_auth' });
        const badBody = await reportSourceRead(hosted, NATIVE_TOKENS.ticketing, {
          v: '1.0', source: 'erp', read_at: p06At,
        });
        assert.equal(badBody.response.statusCode, 422, badBody.response.body);
        assert.deepEqual(badBody.body, { error: 'invalid_source_read' });
        const stillUnknown = await expectSearch(hosted, cookie, { source: 'ticketing' });
        assert.deepEqual(stillUnknown.observations, []);
        assert.equal(sourceStatus(stillUnknown, 'ticketing').state, 'unknown');

        // A successful empty read from the connector path confirms freshness.
        const ticketRead = await reportSourceRead(hosted, NATIVE_TOKENS.ticketing);
        assert.equal(ticketRead.response.statusCode, 200, ticketRead.response.body);
        assert.equal(ticketRead.response.headers['cache-control'], 'no-store');
        assert.equal(ticketRead.body.v, '1.0');
        assert.equal(ticketRead.body.source, 'ticketing');
        assert.match(ticketRead.body.read_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        const ticketEmpty = await expectSearch(hosted, cookie, { source: 'ticketing', q: 'NO-SUCH-TICKETING-XYZ' });
        assert.deepEqual(ticketEmpty.observations, []);
        assert.deepEqual(ticketEmpty.cases, []);
        assert.deepEqual(ticketEmpty.totals.observations, { count: 0, exact: true });
        assert.deepEqual(ticketEmpty.totals.cases, { count: 0, exact: true });
        assert.equal(ticketEmpty.buckets, null);
        assert.equal(ticketEmpty.next_cursor, null);
        // Quiet success: the source was read successfully but has produced no events.
        assert.deepEqual(sourceStatus(ticketEmpty, 'ticketing'), sourceEntry({
          source: 'ticketing', collected: true, state: 'fresh',
          source_read_at: ticketRead.body.read_at, stale: false,
          last_attempt_at: ticketRead.body.read_at,
        }));
        const ticketRow = (await pool.query<{ read_at: Date }>(
          "SELECT read_at FROM hosted_source_reads WHERE lab_id=$1 AND source='ticketing'", [HOSTED_LAB])).rows[0];
        assert.equal(ticketRow?.read_at.toISOString(), ticketRead.body.read_at);

        // A failed or invalid report after a confirmed read leaves it unchanged.
        const failedLater = await reportSourceRead(hosted, 'wrong-token');
        assert.equal(failedLater.response.statusCode, 401, failedLater.response.body);
        const invalidLater = await reportSourceRead(hosted, NATIVE_TOKENS.ticketing, { v: '1.0', source: 'erp' });
        assert.equal(invalidLater.response.statusCode, 422, invalidLater.response.body);
        const ticketStill = await expectSearch(hosted, cookie, { source: 'ticketing' });
        assert.deepEqual(sourceStatus(ticketStill, 'ticketing'), sourceEntry({
          source: 'ticketing', collected: true, state: 'fresh',
          source_read_at: ticketRead.body.read_at, stale: false,
          last_attempt_at: ticketRead.body.read_at,
        }));

        // A later defender completion must not replace the connector read timestamp.
        const defenderLater = new Date(Date.now() + 60_000).toISOString();
        await pool.query(`
          UPDATE p06_source_cursors SET updated_at=$2::timestamptz, cursor_seq=cursor_seq+1
          WHERE lab_id=$1 AND source='ticketing'`, [HOSTED_LAB, defenderLater]);
        const ticketAfterDefender = await expectSearch(hosted, cookie, { source: 'ticketing' });
        assert.deepEqual(ticketAfterDefender.observations, []);
        assert.deepEqual(sourceStatus(ticketAfterDefender, 'ticketing'), sourceEntry({
          source: 'ticketing', collected: true, state: 'fresh',
          source_read_at: ticketRead.body.read_at, stale: false,
          last_attempt_at: ticketRead.body.read_at,
        }));

        // A source with stored records gets the same confirmed connector timestamp.
        const billingRead = await reportSourceRead(hosted, CONNECTOR_TOKEN);
        assert.equal(billingRead.response.statusCode, 200, billingRead.response.body);
        assert.equal(billingRead.body.source, 'billing');
        const billingFresh = await expectSearch(hosted, cookie, { source: 'billing', q: 'FINV-1' });
        assert.deepEqual(refs(billingFresh), filterRefs(1));
        assert.deepEqual(sourceStatus(billingFresh, 'billing'), sourceEntry({
          source: 'billing', collected: true, state: 'fresh',
          source_read_at: billingRead.body.read_at, stale: false,
          last_event_at: billingLastEvent, last_attempt_at: billingRead.body.read_at,
        }));
        const emptyFresh = await expectSearch(hosted, cookie, { source: 'billing', q: 'NO-SUCH-BILLING-XYZ' });
        assert.deepEqual(emptyFresh.observations, []);
        assert.deepEqual(emptyFresh.cases, []);
        assert.deepEqual(emptyFresh.totals.observations, { count: 0, exact: true });
        assert.deepEqual(emptyFresh.totals.cases, { count: 0, exact: true });
        assert.equal(emptyFresh.buckets, null);
        assert.equal(emptyFresh.next_cursor, null);
        assert.deepEqual(sourceStatus(emptyFresh, 'billing'), sourceStatus(billingFresh, 'billing'));

        // A recent observation arrival and defender cursor do not confirm erp.
        const erpRecent = await expectSearch(hosted, cookie, { source: 'erp', q: 'FARR-1' });
        assert.deepEqual(refs(erpRecent), [refFor('90000000', 1)]);
        assert.deepEqual(sourceStatus(erpRecent, 'erp'), sourceEntry({
          source: 'erp', collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: erpArrivalSpec.receivedAt,
        }));

        // Now report erp through its bound native token and observe the projection.
        const erpRead = await reportSourceRead(hosted, NATIVE_TOKENS.erp);
        assert.equal(erpRead.response.statusCode, 200, erpRead.response.body);
        assert.equal(erpRead.body.source, 'erp');
        const erpFresh = await expectSearch(hosted, cookie, { source: 'erp', q: 'FARR-1' });
        assert.deepEqual(sourceStatus(erpFresh, 'erp'), sourceEntry({
          source: 'erp', collected: true, state: 'fresh',
          source_read_at: erpRead.body.read_at, stale: false,
          last_event_at: erpArrivalSpec.receivedAt, last_attempt_at: erpRead.body.read_at,
        }));

        // Staleness is evaluated at request time from the confirmed read.
        const erpReadMs = Date.parse(erpRead.body.read_at);
        assert.ok(Number.isFinite(erpReadMs));
        fixedNow = erpReadMs + 901_000;
        try {
          const erpStale = await expectSearch(hosted, cookie, { source: 'erp', q: 'FARR-1' });
          assert.equal(erpStale.source_freshness.checked_at, new Date(fixedNow).toISOString());
          assert.deepEqual(sourceStatus(erpStale, 'erp'), sourceEntry({
            source: 'erp', collected: true, state: 'stale',
            source_read_at: erpRead.body.read_at, stale: true,
            last_event_at: erpArrivalSpec.receivedAt, last_attempt_at: erpRead.body.read_at,
          }));
        } finally {
          fixedNow = null;
        }

        // Configured source with no confirmed read yet: unknown, not stale or fresh.
        const ledgerEmpty = await expectSearch(hosted, cookie, { source: 'ledger', q: 'NO-SUCH-LEDGER-XYZ' });
        assert.deepEqual(ledgerEmpty.observations, []);
        assert.deepEqual(sourceStatus(ledgerEmpty, 'ledger'), sourceEntry({
          source: 'ledger', collected: true, state: 'unknown', source_read_at: null, stale: false,
        }));

        // Recent observations alone are not proof of a successful read.
        const recentEmpty = await expectSearch(hosted, cookie, { source: 'recent', q: 'NO-SUCH-RECENT-XYZ' });
        assert.deepEqual(recentEmpty.observations, []);
        assert.deepEqual(sourceStatus(recentEmpty, 'recent'), sourceEntry({
          source: 'recent', collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: recentLastEvent,
        }));

        // A source named by the request that the lab does not collect: unavailable.
        const ghost = await expectSearch(hosted, cookie, { source: 'ghost-source', q: 'anything' });
        assert.deepEqual(ghost.observations, []);
        assert.deepEqual(ghost.cases, []);
        assert.equal(ghost.buckets, null);
        assert.deepEqual(sourceStatus(ghost, 'ghost-source'), sourceEntry({
          source: 'ghost-source', collected: false, state: 'unavailable', source_read_at: null, stale: false,
        }));
        const onlyGhost = await expectSearch(hosted, cookie, { only: ['source:ghost-only'] });
        assert.equal(sourceStatus(onlyGhost, 'ghost-only').state, 'unavailable');
        const notGhost = await expectSearch(hosted, cookie, { not: ['source:ghost-not'] });
        assert.equal(sourceStatus(notGhost, 'ghost-not').state, 'unavailable');

        // Cursor pages keep the additive projection; freshness is not part of the cursor scope.
        const page1 = await expectSearch(hosted, cookie, { source: 'page' });
        assert.ok(page1.next_cursor);
        assert.deepEqual(sourceStatus(page1, 'page'), sourceEntry({
          source: 'page', collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: pageLastEvent,
        }));
        const page2 = await expectSearch(hosted, cookie, { source: 'page', cursor: page1.next_cursor });
        assert.equal(page2.pinned_at, page1.pinned_at);
        assert.deepEqual(sourceStatus(page2, 'page'), sourceStatus(page1, 'page'));
        assert.equal(page2.source_freshness.stale_after_seconds, 900);

        // Another lab's source reads stay in that lab.
        assert.equal(sourceStatus(billingFresh, 'billing').source_read_at === otherAt, false);
        const otherProvider = new FixtureAuthKitProvider();
        const otherHosted = await createHostedApp({
          pool, provider: otherProvider, sessionSecret: SESSION_SECRET,
          redirectUri: REDIRECT_URI, labId: 'other-lab', seed: false, migrations: false,
          connectorToken: OTHER_CONNECTOR_TOKEN,
          nativeConnectors: [{ token: OTHER_MAIL_TOKEN, orgId: 'org-a', source: 'mail' }],
        });
        try {
          const otherCookie = await signIn(otherHosted, otherProvider, {
            subject: 'zoltra-search-other-fresh', email: 'other.fresh@zoltra.test', email_verified: true,
            givenName: 'Other', familyName: 'F',
          });
          const otherMailRead = await reportSourceRead(otherHosted, OTHER_MAIL_TOKEN);
          assert.equal(otherMailRead.response.statusCode, 200, otherMailRead.response.body);
          assert.equal(otherMailRead.body.source, 'mail');
          const other = await expectSearch(otherHosted, otherCookie, {});
          assert.deepEqual(other.source_freshness.worker, { last_run_at: null, last_result: null });
          assert.equal(other.source_freshness.sources.some((entry) => entry.source === 'mail'), true);
          assert.equal(other.source_freshness.sources.some((entry) => entry.source === 'other-only'), true);
          assert.equal(other.source_freshness.sources.some((entry) => entry.source === 'ledger'), false);
          assert.equal(other.source_freshness.sources.some((entry) => entry.source === 'erp'), false);
          assert.equal(other.source_freshness.sources.some((entry) => entry.source === 'recent'), false);
          assert.equal(other.source_freshness.sources.some((entry) => entry.source === 'ticketing'), false);
          assert.deepEqual(sourceStatus(other, 'billing'), sourceEntry({
            source: 'billing', collected: true, state: 'fresh', source_read_at: otherAt, stale: false,
            last_attempt_at: otherAt,
          }));
          assert.deepEqual(sourceStatus(other, 'mail'), sourceEntry({
            source: 'mail', collected: true, state: 'fresh',
            source_read_at: otherMailRead.body.read_at, stale: false,
            last_attempt_at: otherMailRead.body.read_at,
          }));
          assert.deepEqual(sourceStatus(other, 'other-only'), sourceEntry({
            source: 'other-only', collected: true, state: 'unknown', source_read_at: null, stale: false,
          }));
          assert.equal(emptyAll.source_freshness.sources.some((entry) => entry.source === 'mail'), false);
          const ghostMail = await expectSearch(hosted, cookie, { source: 'mail', q: 'anything' });
          assert.deepEqual(sourceStatus(ghostMail, 'mail'), sourceEntry({
            source: 'mail', collected: false, state: 'unavailable', source_read_at: null, stale: false,
          }));
        } finally {
          await otherHosted.close();
        }
      });

      await t.test('a late arrival stays out of the pinned list and is counted as newer', async () => {
        const first = await expectSearch(hosted, cookie, { source: 'page' });
        assert.ok(first.next_cursor);
        assert.equal(first.totals.newer.count, 0);
        assert.equal(first.totals.newer_cases.count, 0);

        const lateSpec: FilterRowSpec = {
          n: 99, org: 'org-p', source: 'page', nativeId: 'page-late', invoiceId: 'PAGE-99',
          actor: 'page-bot', actorKind: 'service', operation: 'invoice.dispute.late', result: 'late',
          occurredAt: '2026-12-10T00:00:30.000Z', receivedAt: first.pinned_at,
          facts: { invoice_number: 'PAGE-99', currency: 'USD' },
        };
        const lateRef = refFor('40000000', 1);
        await insertLateObservation(pool, HOSTED_LAB, lateRef, lateSpec);
        await insertCase(
          pool, HOSTED_LAB, refFor('60000000', 99), lateSpec, lateRef, 'case-late', '2026-12-25T00:00:00.000Z');

        const page2 = await expectSearch(hosted, cookie, { source: 'page', cursor: first.next_cursor });
        assert.equal(page2.observations.length, 15);
        assert.equal(page2.observations.some((item) => item.ref === lateRef), false, 'late row is not in later page');
        assert.equal(page2.totals.observations.count, 65);
        assert.equal(page2.totals.observations.exact, true);
        assert.deepEqual(page2.totals.newer, { count: 1, exact: true });
        assert.equal(page2.totals.cases.count, 0);
        assert.equal(page2.totals.cases.exact, true);
        assert.deepEqual(page2.totals.newer_cases, { count: 1, exact: true });
        assert.equal(page2.pinned_at, first.pinned_at);
        assert.deepEqual(page2.buckets, first.buckets);
        assert.equal(page2.next_cursor, null);

        const pinnedAgain = await expectSearch(hosted, cookie, { source: 'page', pin: first.pinned_at });
        assert.deepEqual(refs(pinnedAgain), refs(first));
        assert.equal(pinnedAgain.observations.some((item) => item.ref === lateRef), false);
        assert.equal(pinnedAgain.totals.observations.count, 65);
        assert.deepEqual(pinnedAgain.totals.newer, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer_cases, { count: 1, exact: true });
        assert.equal(pinnedAgain.next_cursor, first.next_cursor);

        const fresh = await expectSearch(hosted, cookie, { source: 'page' });
        assert.notEqual(fresh.pinned_at, first.pinned_at);
        assert.equal(fresh.observations[0]?.ref, lateRef, 'new pinned search shows the late arrival first');
        assert.equal(fresh.totals.observations.count, 66);
        assert.equal(fresh.totals.cases.count, 1);
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });

        const recordedOnly = await expectSearch(hosted, cookie, { source: 'page', only: ['result:recorded'] });
        assert.equal(recordedOnly.totals.observations.count, 65);
        assert.deepEqual(recordedOnly.totals.newer, { count: 0, exact: true });
        assert.equal(recordedOnly.totals.cases.count, 0);
        const lateOnly = await expectSearch(hosted, cookie, { source: 'page', only: ['result:late'] });
        assert.deepEqual(refs(lateOnly), [lateRef]);
        assert.equal(lateOnly.totals.cases.count, 1);
      });

      await t.test('rolling "last" counts current-window matches for records and cases while pinned pages stay fixed', async () => {
        const seedBaseMs = Date.parse(await dbInstant(pool));
        const seededReceivedAt = new Date(seedBaseMs - 60_000).toISOString();
        const rollingObsRefs = Array.from({ length: 51 }, (_, index) => refFor('a1000000', index + 1));
        const rollingCaseIds = Array.from({ length: 51 }, (_, index) => refFor('b1000000', index + 1));
        for (let n = 1; n <= 51; n += 1) {
          const spec = searchSpec(
            'rolling', `rolling-${n}`, `ROLL-${n}`,
            new Date(seedBaseMs - n * 6 * 60_000).toISOString(), seededReceivedAt);
          await insertCasedObservation(
            pool, HOSTED_LAB, refFor('a1000000', n), refFor('b1000000', n), spec,
            seededReceivedAt, `rolling-pin-${n}`);
        }

        const first = await expectSearch(hosted, cookie, { source: 'rolling', by: 'occurred', last: '1440' });
        assert.equal(first.observations.length, 50);
        assert.deepEqual(refs(first), rollingObsRefs.slice(0, 50));
        assert.ok(first.next_cursor);
        assert.deepEqual(first.totals.observations, { count: 51, exact: true });
        assert.deepEqual(first.totals.cases, { count: 51, exact: true });
        assert.deepEqual(first.totals.newer, { count: 0, exact: true });
        assert.deepEqual(first.totals.newer_cases, { count: 0, exact: true });
        assert.equal(first.cases.length, 50);
        assert.deepEqual(first.cases.map((item) => item.case_id), rollingCaseIds.slice(0, 50));
        assert.ok(first.buckets);
        assert.equal(first.window.to, first.pinned_at);
        assert.ok(first.window.from);
        const firstBuckets = JSON.parse(JSON.stringify(first.buckets)) as typeof first.buckets;
        const firstCursor = first.next_cursor;

        const insertedAt = await dbInstant(pool);
        const insertedMs = Date.parse(insertedAt);
        const newRows = [
          {
            ref: refFor('a1100000', 1), caseId: refFor('b1100000', 1),
            spec: searchSpec('rolling', 'rolling-post-pin', 'ROLL-POST-PIN', insertedAt, insertedAt),
          },
          {
            ref: refFor('a1100000', 2), caseId: refFor('b1100000', 2),
            spec: searchSpec('rolling', 'rolling-late', 'ROLL-LATE',
              new Date(insertedMs - 2 * 60 * 60_000).toISOString(), insertedAt),
          },
          {
            ref: refFor('a1100000', 3), caseId: refFor('b1100000', 3),
            spec: searchSpec('rolling', 'rolling-older-than-window', 'ROLL-OLDER',
              new Date(insertedMs - 25 * 60 * 60_000).toISOString(), insertedAt),
          },
          {
            ref: refFor('a1100000', 4), caseId: refFor('b1100000', 4),
            spec: searchSpec('rolling-other', 'rolling-other-source', 'ROLL-OTHER',
              new Date(insertedMs - 30 * 60_000).toISOString(), insertedAt),
          },
          {
            ref: refFor('a1100000', 5), caseId: refFor('b1100000', 5),
            spec: searchSpec('rolling', 'rolling-future-occurred', 'ROLL-FUTURE',
              new Date(insertedMs + 60 * 60_000).toISOString(), insertedAt),
          },
        ];
        for (const [index, row] of newRows.entries()) {
          await insertCasedObservation(
            pool, HOSTED_LAB, row.ref, row.caseId, row.spec, insertedAt, `rolling-new-${index}`);
        }

        const pinnedAgain = await expectSearch(hosted, cookie, {
          source: 'rolling', by: 'occurred', last: '1440', pin: first.pinned_at,
        });
        assert.deepEqual(refs(pinnedAgain), refs(first));
        assert.deepEqual(pinnedAgain.cases.map((item) => item.case_id), first.cases.map((item) => item.case_id));
        assert.equal(pinnedAgain.pinned_at, first.pinned_at);
        assert.deepEqual(pinnedAgain.window, first.window);
        assert.equal(pinnedAgain.next_cursor, firstCursor);
        assert.deepEqual(pinnedAgain.totals.observations, { count: 51, exact: true });
        assert.deepEqual(pinnedAgain.totals.cases, { count: 51, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer, { count: 2, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer_cases, { count: 2, exact: true });
        assert.deepEqual(pinnedAgain.buckets, firstBuckets);
        assert.equal(pinnedAgain.observations.some((item) => newRows.some((row) => row.ref === item.ref)), false);

        const cursorPage = await expectSearch(hosted, cookie, {
          source: 'rolling', by: 'occurred', last: '1440', cursor: firstCursor,
        });
        assert.deepEqual(refs(cursorPage), rollingObsRefs.slice(50));
        assert.equal(cursorPage.next_cursor, null);
        assert.equal(cursorPage.pinned_at, first.pinned_at);
        assert.deepEqual(cursorPage.window, first.window);
        assert.deepEqual(cursorPage.totals.observations, { count: 51, exact: true });
        assert.deepEqual(cursorPage.totals.cases, { count: 51, exact: true });
        assert.deepEqual(cursorPage.totals.newer, { count: 2, exact: true });
        assert.deepEqual(cursorPage.totals.newer_cases, { count: 2, exact: true });
        assert.deepEqual(cursorPage.buckets, firstBuckets);
        assert.deepEqual(cursorPage.cases.map((item) => item.case_id), first.cases.map((item) => item.case_id));

        const fresh = await expectSearch(hosted, cookie, { source: 'rolling', by: 'occurred', last: '1440' });
        assert.notEqual(fresh.pinned_at, first.pinned_at);
        assert.equal(fresh.window.to, fresh.pinned_at);
        assert.equal(fresh.observations[0]?.ref, newRows[0]!.ref, 'fresh search lists the post-pin occurrence first');
        assert.equal(refs(fresh).includes(newRows[1]!.ref), true, 'fresh search includes the late arrival');
        assert.equal(
          refs(fresh).some((ref) => [newRows[2]!.ref, newRows[3]!.ref, newRows[4]!.ref].includes(ref)), false,
          'fresh search excludes outside-window, other-source and future-dated rows');
        assert.deepEqual(fresh.totals.observations, { count: 53, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 53, exact: true });
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });
        const freshCaseIds = fresh.cases.map((item) => item.case_id);
        assert.equal(freshCaseIds.includes(newRows[0]!.caseId), true);
        assert.equal(freshCaseIds.includes(newRows[1]!.caseId), true);
        assert.equal(
          freshCaseIds.some((id) => [newRows[2]!.caseId, newRows[3]!.caseId, newRows[4]!.caseId].includes(id)), false);
      });

      await t.test('a rolling "last" window moves with each request for occurred searches', async () => {
        const pinAt = await dbInstant(pool, '-2 hours');
        const pinMs = Date.parse(pinAt);
        const pinnedSpec = searchSpec('rollpin', 'rollpin-pinned', 'ROLLPIN-1',
          new Date(pinMs - 2 * 60 * 60_000).toISOString(),
          new Date(pinMs - 2.5 * 60 * 60_000).toISOString());
        await insertCasedObservation(pool, HOSTED_LAB, refFor('a2100000', 1), refFor('b2100000', 1),
          pinnedSpec, pinnedSpec.receivedAt, 'rollpin-pinned');
        const first = await expectSearch(hosted, cookie, {
          source: 'rollpin', by: 'occurred', last: '180', pin: pinAt,
        });
        assert.equal(first.pinned_at, pinAt);
        assert.deepEqual(refs(first), [refFor('a2100000', 1)]);
        assert.deepEqual(first.cases.map((item) => item.case_id), [refFor('b2100000', 1)]);
        assert.deepEqual(first.totals.observations, { count: 1, exact: true });
        assert.deepEqual(first.totals.cases, { count: 1, exact: true });
        assert.deepEqual(first.totals.newer, { count: 0, exact: true });
        assert.deepEqual(first.totals.newer_cases, { count: 0, exact: true });
        assert.equal(first.window.to, pinAt);
        assert.ok(first.buckets);
        const firstBuckets = JSON.parse(JSON.stringify(first.buckets)) as typeof first.buckets;

        const rows = [
          {
            suffix: 2,
            spec: searchSpec('rollpin', 'rollpin-late', 'ROLLPIN-LATE',
              new Date(pinMs - 30 * 60_000).toISOString(), new Date(pinMs + 60 * 60_000).toISOString()),
          },
          {
            suffix: 3,
            spec: searchSpec('rollpin', 'rollpin-post-1', 'ROLLPIN-POST1',
              new Date(pinMs + 90 * 60_000).toISOString(), new Date(pinMs + 90 * 60_000).toISOString()),
          },
          {
            suffix: 4,
            spec: searchSpec('rollpin', 'rollpin-post-2', 'ROLLPIN-POST2',
              new Date(pinMs + 110 * 60_000).toISOString(), new Date(pinMs + 115 * 60_000).toISOString()),
          },
          {
            suffix: 5,
            spec: searchSpec('rollpin', 'rollpin-old-window', 'ROLLPIN-OLD',
              new Date(pinMs - 150 * 60_000).toISOString(), new Date(pinMs + 30 * 60_000).toISOString()),
          },
          {
            suffix: 6,
            spec: searchSpec('rollpin-other', 'rollpin-other-source', 'ROLLPIN-OTHER',
              new Date(pinMs + 100 * 60_000).toISOString(), new Date(pinMs + 100 * 60_000).toISOString()),
          },
          {
            suffix: 7,
            spec: searchSpec('rollpin', 'rollpin-future', 'ROLLPIN-FUTURE',
              new Date(pinMs + 180 * 60_000).toISOString(), new Date(pinMs + 105 * 60_000).toISOString()),
          },
        ];
        for (const row of rows) {
          await insertCasedObservation(
            pool, HOSTED_LAB, refFor('a2200000', row.suffix), refFor('b2200000', row.suffix),
            row.spec, row.spec.receivedAt, `rollpin-${row.suffix}`);
        }

        const pinnedAgain = await expectSearch(hosted, cookie, {
          source: 'rollpin', by: 'occurred', last: '180', pin: pinAt,
        });
        assert.deepEqual(refs(pinnedAgain), refs(first));
        assert.deepEqual(pinnedAgain.cases.map((item) => item.case_id), [refFor('b2100000', 1)]);
        assert.equal(pinnedAgain.pinned_at, pinAt);
        assert.deepEqual(pinnedAgain.window, first.window);
        assert.deepEqual(pinnedAgain.totals.observations, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer, { count: 3, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer_cases, { count: 3, exact: true });
        assert.deepEqual(pinnedAgain.buckets, firstBuckets);

        const fresh = await expectSearch(hosted, cookie, { source: 'rollpin', by: 'occurred', last: '180' });
        assert.deepEqual(refs(fresh), [refFor('a2200000', 4), refFor('a2200000', 3), refFor('a2200000', 2)]);
        assert.deepEqual(fresh.cases.map((item) => item.case_id),
          [refFor('b2200000', 4), refFor('b2200000', 3), refFor('b2200000', 2)]);
        assert.deepEqual(fresh.totals.observations, { count: 3, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 3, exact: true });
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });
      });

      await t.test('rolling "last" on received time counts only arrivals inside the current window', async () => {
        const pinAt = await dbInstant(pool, '-2 hours');
        const pinMs = Date.parse(pinAt);
        const pinnedSpec = searchSpec('rollrecv', 'rollrecv-pinned', 'ROLLRECV-1',
          new Date(pinMs - 45 * 60_000).toISOString(), new Date(pinMs - 30 * 60_000).toISOString());
        await insertCasedObservation(pool, HOSTED_LAB, refFor('a3100000', 1), refFor('b3100000', 1),
          pinnedSpec, pinnedSpec.receivedAt, 'rollrecv-pinned');
        const first = await expectSearch(hosted, cookie, {
          source: 'rollrecv', by: 'received', last: '60', pin: pinAt,
        });
        assert.equal(first.pinned_at, pinAt);
        assert.deepEqual(refs(first), [refFor('a3100000', 1)]);
        assert.deepEqual(first.cases.map((item) => item.case_id), [refFor('b3100000', 1)]);
        assert.deepEqual(first.totals.observations, { count: 1, exact: true });
        assert.deepEqual(first.totals.cases, { count: 1, exact: true });
        assert.deepEqual(first.totals.newer, { count: 0, exact: true });
        assert.deepEqual(first.totals.newer_cases, { count: 0, exact: true });
        assert.equal(first.window.to, null);
        assert.ok(first.buckets);
        const firstBuckets = JSON.parse(JSON.stringify(first.buckets)) as typeof first.buckets;

        const recentSpec = searchSpec('rollrecv', 'rollrecv-recent', 'ROLLRECV-RECENT',
          new Date(pinMs + 90 * 60_000).toISOString(), new Date(pinMs + 90 * 60_000).toISOString());
        const oldSpec = searchSpec('rollrecv', 'rollrecv-old', 'ROLLRECV-OLD',
          new Date(pinMs + 30 * 60_000).toISOString(), new Date(pinMs + 30 * 60_000).toISOString());
        const otherSpec = searchSpec('rollrecv-other', 'rollrecv-other', 'ROLLRECV-OTHER',
          new Date(pinMs + 100 * 60_000).toISOString(), new Date(pinMs + 100 * 60_000).toISOString());
        await insertCasedObservation(pool, HOSTED_LAB, refFor('a3200000', 2), refFor('b3200000', 2),
          recentSpec, recentSpec.receivedAt, 'rollrecv-recent');
        await insertCasedObservation(pool, HOSTED_LAB, refFor('a3200000', 3), refFor('b3200000', 3),
          oldSpec, oldSpec.receivedAt, 'rollrecv-old');
        await insertCasedObservation(pool, HOSTED_LAB, refFor('a3200000', 4), refFor('b3200000', 4),
          otherSpec, otherSpec.receivedAt, 'rollrecv-other');

        const pinnedAgain = await expectSearch(hosted, cookie, {
          source: 'rollrecv', by: 'received', last: '60', pin: pinAt,
        });
        assert.deepEqual(refs(pinnedAgain), refs(first));
        assert.equal(pinnedAgain.pinned_at, pinAt);
        assert.deepEqual(pinnedAgain.window, first.window);
        assert.deepEqual(pinnedAgain.totals.observations, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer_cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.buckets, firstBuckets);

        const fresh = await expectSearch(hosted, cookie, { source: 'rollrecv', by: 'received', last: '60' });
        assert.deepEqual(refs(fresh), [refFor('a3200000', 2)]);
        assert.deepEqual(fresh.cases.map((item) => item.case_id), [refFor('b3200000', 2)]);
        assert.deepEqual(fresh.totals.observations, { count: 1, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 1, exact: true });
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });
      });

      await t.test('a fixed from/to range keeps its exact window for newer counts and pinned pages', async () => {
        const baseMs = Date.parse(await dbInstant(pool));
        const from = new Date(baseMs - 4 * 60 * 60_000).toISOString();
        const to = new Date(baseMs - 60 * 60_000).toISOString();
        const firstSpec = searchSpec('rollfixed', 'rollfixed-1', 'ROLLFIXED-1',
          new Date(baseMs - 3 * 60 * 60_000).toISOString(), new Date(baseMs - 3.5 * 60 * 60_000).toISOString());
        await insertCasedObservation(pool, HOSTED_LAB, refFor('a4100000', 1), refFor('b4100000', 1),
          firstSpec, firstSpec.receivedAt, 'rollfixed-1');
        const first = await expectSearch(hosted, cookie, { source: 'rollfixed', by: 'occurred', from, to });
        assert.deepEqual(refs(first), [refFor('a4100000', 1)]);
        assert.deepEqual(first.cases.map((item) => item.case_id), [refFor('b4100000', 1)]);
        assert.deepEqual(first.totals.observations, { count: 1, exact: true });
        assert.deepEqual(first.totals.cases, { count: 1, exact: true });
        assert.deepEqual(first.totals.newer, { count: 0, exact: true });
        assert.deepEqual(first.totals.newer_cases, { count: 0, exact: true });
        assert.deepEqual(first.window, { from, to });
        assert.ok(first.buckets);
        const firstBuckets = JSON.parse(JSON.stringify(first.buckets)) as typeof first.buckets;

        const receivedAt = await dbInstant(pool);
        const rows = [
          {
            suffix: 2,
            spec: searchSpec('rollfixed', 'rollfixed-in-range', 'ROLLFIXED-IN',
              new Date(baseMs - 2 * 60 * 60_000).toISOString(), receivedAt),
          },
          {
            suffix: 3,
            spec: searchSpec('rollfixed', 'rollfixed-after-to', 'ROLLFIXED-AFTER',
              new Date(baseMs - 30 * 60_000).toISOString(), receivedAt),
          },
          {
            suffix: 4,
            spec: searchSpec('rollfixed', 'rollfixed-before-from', 'ROLLFIXED-BEFORE',
              new Date(baseMs - 5 * 60 * 60_000).toISOString(), receivedAt),
          },
          {
            suffix: 5,
            spec: searchSpec('rollfixed-other', 'rollfixed-other-source', 'ROLLFIXED-OTHER',
              new Date(baseMs - 2.5 * 60 * 60_000).toISOString(), receivedAt),
          },
        ];
        for (const row of rows) {
          await insertCasedObservation(
            pool, HOSTED_LAB, refFor('a4200000', row.suffix), refFor('b4200000', row.suffix),
            row.spec, row.spec.receivedAt, `rollfixed-${row.suffix}`);
        }

        const pinnedAgain = await expectSearch(hosted, cookie, {
          source: 'rollfixed', by: 'occurred', from, to, pin: first.pinned_at,
        });
        assert.deepEqual(refs(pinnedAgain), refs(first));
        assert.deepEqual(pinnedAgain.cases.map((item) => item.case_id), [refFor('b4100000', 1)]);
        assert.equal(pinnedAgain.pinned_at, first.pinned_at);
        assert.deepEqual(pinnedAgain.window, { from, to });
        assert.deepEqual(pinnedAgain.totals.observations, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer_cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.buckets, firstBuckets);

        const fresh = await expectSearch(hosted, cookie, { source: 'rollfixed', by: 'occurred', from, to });
        assert.deepEqual(refs(fresh), [refFor('a4200000', 2), refFor('a4100000', 1)]);
        assert.deepEqual(fresh.cases.map((item) => item.case_id), [refFor('b4200000', 2), refFor('b4100000', 1)]);
        assert.deepEqual(fresh.totals.observations, { count: 2, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 2, exact: true });
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });
      });

      await t.test('totals cap honestly, buckets cover the whole scope and cases match the same filters', async () => {
        await pool.query(`
          INSERT INTO observations (lab_id, ref, org_id, source, native_id, native_invoice_id, record, received_at)
          SELECT $1,
                 ('50000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
                 'org-bulk', 'bulk',
                 'bulk-ticket-' || lpad(i::text, 4, '0'),
                 'BULK-INV-' || lpad(i::text, 4, '0'),
                 jsonb_build_object(
                   'v', '1.0',
                   'subject', jsonb_build_object('org_id','org-bulk','source','bulk','native_invoice_id','BULK-INV-' || lpad(i::text,4,'0')),
                   'native_id', 'bulk-ticket-' || lpad(i::text, 4, '0'),
                   'source_revision', 1,
                   'occurred_at', to_char(timestamp '2026-12-01 00:00:00' + make_interval(mins => i), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                   'actor', 'bulk-bot',
                   'actor_kind', 'service',
                   'operation', CASE WHEN i <= 2 THEN 'bulk.rare' ELSE 'bulk.recorded' END,
                   'result', 'recorded',
                   'facts', jsonb_build_object('invoice_number','BULK-INV-' || lpad(i::text,4,'0'),'amount_minor',i,'currency','USD')
                 ),
                 timestamptz '2026-12-01 00:00:00+00' + make_interval(secs => i)
          FROM generate_series(1, 1005) AS i`, [HOSTED_LAB]);

        const bulk = await expectSearch(hosted, cookie, { source: 'bulk' });
        assert.deepEqual(bulk.totals.observations, { count: 1000, exact: false });
        assert.equal(bulk.count_cap, 1000);
        assert.equal(bulk.observations.length, 50);
        assert.ok(bulk.next_cursor);
        assert.deepEqual(bulk.totals.cases, { count: 0, exact: true });
        assert.ok(bulk.buckets);
        const bulkBucketSum = bulk.buckets.observations.reduce((sum, bucket) => sum + bucket.count, 0);
        assert.equal(bulkBucketSum, 1005, 'bucket counts are not truncated by the total cap');
        assert.equal(bulk.buckets.cases.reduce((sum, bucket) => sum + bucket.count, 0), 0);
        assert.equal(bulk.buckets.observations.length <= 366, true);

        await pool.query(`
          INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
          SELECT $1, ref, org_id, source, native_invoice_id, ref, 'analyst', 0, 'open'
          FROM observations WHERE lab_id=$1 AND source='bulk' ORDER BY ref LIMIT 1001`, [HOSTED_LAB]);
        const bulkCases = await expectSearch(hosted, cookie, { source: 'bulk' });
        assert.deepEqual(bulkCases.totals.cases, { count: 1000, exact: false });
        assert.equal(bulkCases.cases.length, 50);
        assert.ok(bulkCases.buckets);
        assert.equal(
          bulkCases.buckets.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1001,
          'case bucket counts are not truncated by the total cap');
        assert.equal(bulkCases.buckets.by, 'received');
        assert.equal(bulkCases.cases.every((item) => item.owner_display_name.length > 0), true);

        const rare = await expectSearch(hosted, cookie, { source: 'bulk', only: ['operation:bulk.rare'] });
        assert.deepEqual(rare.totals.observations, { count: 2, exact: true });
        assert.deepEqual(rare.totals.cases, { count: 2, exact: true });
        assert.equal(rare.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 2);
        assert.equal(rare.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 2);
        assert.deepEqual(rare.cases.map((item) => item.evidence_refs[0]), [refFor('50000000', 2), refFor('50000000', 1)]);

        const fixed = await expectSearch(hosted, cookie, { q: 'FINV', bucket: '1' });
        assert.ok(fixed.buckets);
        assert.equal(fixed.buckets.by, 'received');
        assert.equal(fixed.buckets.step_minutes, 1);
        assert.equal(fixed.buckets.observations.length, 8);
        assert.deepEqual(fixed.buckets.observations.map((bucket) => bucket.count), [1, 1, 1, 1, 1, 1, 1, 1]);
        assert.equal(fixed.buckets.observations[0]?.from, '2026-12-15T10:00:00.000Z');
        assert.equal(fixed.buckets.observations[0]?.to, '2026-12-15T10:01:00.000Z');
        assert.equal(fixed.buckets.observations[7]?.from, '2026-12-15T10:07:00.000Z');
        assert.equal(fixed.buckets.observations[7]?.to, '2026-12-15T10:08:00.000Z');
        assert.deepEqual(fixed.buckets.cases.map((bucket) => bucket.count), [1, 1, 0, 0, 1, 0, 1, 0]);

        const occurredBuckets = await expectSearch(hosted, cookie, { q: 'FINV', by: 'occurred', bucket: '60' });
        assert.ok(occurredBuckets.buckets);
        assert.equal(occurredBuckets.buckets.by, 'occurred');
        assert.equal(occurredBuckets.buckets.step_minutes, 60);
        assert.equal(occurredBuckets.buckets.observations.length, 8);
        assert.equal(occurredBuckets.buckets.observations[0]?.from, '2026-12-14T08:00:00.000Z');
        assert.deepEqual(occurredBuckets.buckets.observations.map((bucket) => bucket.count), [1, 1, 1, 1, 1, 1, 1, 1]);
        assert.deepEqual(occurredBuckets.buckets.cases.map((bucket) => bucket.count), [1, 1, 0, 0, 1, 0, 1, 0]);

        const windowed = await expectSearch(hosted, cookie, {
          q: 'FINV', by: 'occurred', from: '2026-12-14T09:00:00.000Z', to: '2026-12-14T12:00:00.000Z', bucket: '60',
        });
        assert.ok(windowed.buckets);
        assert.equal(windowed.buckets.observations.length, 3);
        assert.equal(windowed.buckets.observations[0]?.from, '2026-12-14T09:00:00.000Z');
        assert.equal(windowed.buckets.observations[2]?.to, '2026-12-14T12:00:00.000Z');
        assert.deepEqual(windowed.buckets.observations.map((bucket) => bucket.count), [1, 1, 1]);
        assert.deepEqual(windowed.buckets.cases.map((bucket) => bucket.count), [1, 0, 0]);
        assert.deepEqual(windowed.totals.observations, { count: 3, exact: true });
        assert.deepEqual(windowed.totals.cases, { count: 1, exact: true });
        assert.deepEqual(windowed.cases.map((item) => item.case_id), [refFor('60000000', 2)]);

        const tooSmall = await requestSearch(hosted, cookie, {
          q: 'FINV', from: '1970-01-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z', bucket: '1',
        });
        assert.equal(tooSmall.response.statusCode, 422, tooSmall.response.body);
        assert.deepEqual(tooSmall.body, { error: 'invalid_filter', field: 'bucket' });

        const empty = await expectSearch(hosted, cookie, { q: 'NO-SUCH-RECORD-XYZ' });
        assert.deepEqual(empty.observations, []);
        assert.deepEqual(empty.cases, []);
        assert.deepEqual(empty.totals.observations, { count: 0, exact: true });
        assert.deepEqual(empty.totals.cases, { count: 0, exact: true });
        assert.deepEqual(empty.totals.newer, { count: 0, exact: true });
        assert.equal(empty.buckets, null);
        assert.equal(empty.next_cursor, null);

        const ticket = await expectSearch(hosted, cookie, { q: 'filter-5' });
        assert.deepEqual(refs(ticket), filterRefs(5));
        assert.deepEqual(ticket.cases.map((item) => item.case_id), [refFor('60000000', 5)]);
        assert.deepEqual(ticket.totals.cases, { count: 1, exact: true });

        const caseId = await expectSearch(hosted, cookie, { q: refFor('60000000', 1) });
        assert.deepEqual(refs(caseId), []);
        assert.deepEqual(caseId.cases.map((item) => item.case_id), [refFor('60000000', 1)]);

        const heldCases = await expectSearch(hosted, cookie, { q: 'FINV', only: ['result:held'] });
        assert.deepEqual(refs(heldCases), filterRefs(2));
        assert.deepEqual(heldCases.cases.map((item) => item.case_id), [refFor('60000000', 2)]);
        assert.deepEqual(heldCases.totals.cases, { count: 1, exact: true });
      });

      await t.test('a failed read is reported as search_unavailable and recovery works', async () => {
        const originalQuery = pool.query.bind(pool);
        let failed = false;
        (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (first: unknown, ...rest: unknown[]) => {
          const text = typeof first === 'string' ? first
            : typeof (first as { text?: unknown } | undefined)?.text === 'string' ? String((first as { text: string }).text) : '';
          if (/FROM observations|JOIN observations/.test(text)) {
            failed = true;
            return Promise.reject(new Error('fixture_read_failed'));
          }
          return (originalQuery as (...args: unknown[]) => unknown)(first, ...rest);
        };
        try {
          const { response, body } = await requestSearch(hosted, cookie, { q: 'FINV' });
          assert.equal(failed, true, 'the fixture failure was triggered by a search read');
          assert.equal(response.statusCode, 500, response.body);
          assert.deepEqual(body, { error: 'search_unavailable' });
          assert.equal(response.headers['cache-control'], 'no-store');
          assert.equal(/fixture_read_failed|stack/i.test(response.body), false, 'internal failure detail is not leaked');
        } finally {
          (pool as unknown as { query: unknown }).query = originalQuery;
        }
        const recovered = await expectSearch(hosted, cookie, { q: 'FINV' });
        assert.equal(recovered.totals.observations.count, 8);

        let freshnessFailed = false;
        (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (first: unknown, ...rest: unknown[]) => {
          const text = typeof first === 'string' ? first
            : typeof (first as { text?: unknown } | undefined)?.text === 'string' ? String((first as { text: string }).text) : '';
          if (/FROM hosted_source_reads/.test(text)) {
            freshnessFailed = true;
            return Promise.reject(new Error('fixture_freshness_failed'));
          }
          return (originalQuery as (...args: unknown[]) => unknown)(first, ...rest);
        };
        try {
          const { response, body } = await requestSearch(hosted, cookie, { q: 'FINV' });
          assert.equal(freshnessFailed, true, 'the fixture failure was triggered by the source freshness read');
          assert.equal(response.statusCode, 500, response.body);
          assert.deepEqual(body, { error: 'search_unavailable' });
          assert.equal(response.headers['cache-control'], 'no-store');
          assert.equal(/fixture_freshness_failed|stack/i.test(response.body), false, 'internal failure detail is not leaked');
        } finally {
          (pool as unknown as { query: unknown }).query = originalQuery;
        }
        const recoveredFreshness = await expectSearch(hosted, cookie, { q: 'FINV' });
        assert.equal(recoveredFreshness.totals.observations.count, 8);
        assert.equal(recoveredFreshness.source_freshness.sources.some((entry) => entry.source === 'billing'), true);
      });
    } finally {
      await hosted.close();
    }
  });
});

type EvidenceSpec = {
  org: string; source: string; nativeId: string; invoiceId: string; actor: string;
  operation: string; result: string; occurredAt: string; receivedAt: string;
  facts?: Record<string, string | number>;
};

function evidenceSpec(spec: EvidenceSpec): FilterRowSpec {
  return {
    n: 1, org: spec.org, source: spec.source, nativeId: spec.nativeId, invoiceId: spec.invoiceId,
    actor: spec.actor, actorKind: 'human', operation: spec.operation, result: spec.result,
    occurredAt: spec.occurredAt, receivedAt: spec.receivedAt,
    facts: spec.facts ?? { invoice_number: spec.invoiceId, currency: 'USD' },
  };
}

function provenanceSpec(
  source: string, org: string, n: number, invoiceId: string,
  occurredAt: string, receivedAt: string, recordKind?: string,
): FilterRowSpec {
  const spec: FilterRowSpec = {
    n, org, source, nativeId: `${source}-${n}`, invoiceId,
    actor: 'prov-actor', actorKind: 'human', operation: 'prov.event', result: 'recorded',
    occurredAt, receivedAt, facts: { invoice_number: invoiceId, currency: 'USD' },
  };
  return recordKind === undefined ? spec : { ...spec, extra: { record_kind: recordKind } };
}

test('P16B hosted search: attached evidence finds the case, counts once and keeps totals, bars and windows consistent', async (t) => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: false,
    });
    try {
      const cookie = await signIn(hosted, provider, {
        subject: 'zoltra-search-attach-1', email: 'rina.attach.search@zoltra.test', email_verified: true,
        givenName: 'Rina', familyName: 'K',
      });

      const attachCase = refFor('c1000000', 1);
      const multiCase = refFor('c2000000', 1);
      const foreignCase = refFor('c3000000', 1);
      const pinCase = refFor('c4000000', 1);
      const origARef = refFor('a1000000', 1);
      const attARef = refFor('a1000000', 2);
      const origBRef = refFor('a2000000', 1);
      const attB1Ref = refFor('a2000000', 2);
      const attB2Ref = refFor('a2000000', 3);
      const foreignRef = refFor('a3000000', 1);
      const pinOrigRef = refFor('a4000000', 1);
      const pinLateRef = refFor('a4000000', 2);
      const pinLate2Ref = refFor('a4000000', 3);

      const origA = evidenceSpec({
        org: 'org-attach', source: 'tickets', nativeId: 'evt-orig-a', invoiceId: 'ATT-INV-1',
        actor: 'alice', operation: 'invoice.dispute.recorded', result: 'recorded',
        occurredAt: '2026-12-10T08:00:00.000Z', receivedAt: '2026-12-11T08:00:00.000Z',
        facts: { invoice_number: 'ATT-INV-1', currency: 'USD', batch: 'A' },
      });
      const attA = evidenceSpec({
        org: 'org-attach', source: 'mail', nativeId: 'evt-7', invoiceId: 'ATT-INV-2',
        actor: 'bob', operation: 'invoice.reply.recorded', result: 'recorded',
        occurredAt: '2026-12-10T12:00:00.000Z', receivedAt: '2026-12-11T12:00:00.000Z',
        facts: { invoice_number: 'ATT-INV-2', currency: 'USD', batch: 'B' },
      });
      const origB = evidenceSpec({
        org: 'org-multi', source: 'tickets', nativeId: 'multi-1', invoiceId: 'MULTI-INV-1',
        actor: 'alice', operation: 'multi.open', result: 'held',
        occurredAt: '2026-12-09T08:00:00.000Z', receivedAt: '2026-12-11T09:00:00.000Z',
        facts: { batch: 'A' },
      });
      const attB1 = evidenceSpec({
        org: 'org-multi', source: 'mail', nativeId: 'multi-2', invoiceId: 'MULTI-INV-1',
        actor: 'alice', operation: 'multi.reply', result: 'recorded',
        occurredAt: '2026-12-10T15:00:00.000Z', receivedAt: '2026-12-11T15:00:00.000Z',
        facts: { batch: 'B' },
      });
      const attB2 = evidenceSpec({
        org: 'org-multi', source: 'mail', nativeId: 'multi-3', invoiceId: 'MULTI-INV-1',
        actor: 'bob', operation: 'multi.hold', result: 'held',
        occurredAt: '2026-12-10T16:00:00.000Z', receivedAt: '2026-12-11T16:00:00.000Z',
        facts: { batch: 'B' },
      });
      const foreignSpec = evidenceSpec({
        org: 'org-foreign', source: 'mail', nativeId: 'foreign-evt-1', invoiceId: 'FOREIGNVOICE-1',
        actor: 'mallory', operation: 'foreign.event', result: 'recorded',
        occurredAt: '2026-12-10T10:00:00.000Z', receivedAt: '2026-12-11T10:00:00.000Z',
      });
      const pinOrigSpec = evidenceSpec({
        org: 'org-pin', source: 'pinsrc', nativeId: 'pin-match-orig', invoiceId: 'PINVOICE-A',
        actor: 'pin-actor', operation: 'pin.event', result: 'recorded',
        occurredAt: '2026-12-10T09:00:00.000Z', receivedAt: '2026-12-11T09:00:00.000Z',
      });
      const pinLateSpec = evidenceSpec({
        org: 'org-pin', source: 'pinsrc', nativeId: 'pin-match-late', invoiceId: 'PINVOICE-B',
        actor: 'pin-actor', operation: 'pin.event', result: 'recorded',
        occurredAt: '2026-12-10T10:00:00.000Z', receivedAt: '2026-12-25T00:00:00.000Z',
      });
      const pinLate2Spec = evidenceSpec({
        org: 'org-pin', source: 'pinsrc', nativeId: 'pin-match-late-2', invoiceId: 'PINVOICE-C',
        actor: 'pin-actor', operation: 'pin.event', result: 'recorded',
        occurredAt: '2026-12-10T11:00:00.000Z', receivedAt: '2026-12-25T00:00:01.000Z',
      });

      await insertObservation(pool, HOSTED_LAB, origARef, origA, origA.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attARef, attA, attA.receivedAt);
      await insertObservation(pool, HOSTED_LAB, origBRef, origB, origB.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attB1Ref, attB1, attB1.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attB2Ref, attB2, attB2.receivedAt);
      await insertObservation(pool, HOSTED_LAB, pinOrigRef, pinOrigSpec, pinOrigSpec.receivedAt);
      await insertObservation(pool, 'other-lab', foreignRef, foreignSpec, foreignSpec.receivedAt);
      await insertCase(pool, HOSTED_LAB, attachCase, origA, origARef, 'case-attach-open', '2026-12-20T00:00:00.000Z');
      await insertAttachChange(pool, HOSTED_LAB, attachCase, attARef, 1, 'attach-a-1', 'Later reply.');
      await insertCase(pool, HOSTED_LAB, multiCase, origB, origBRef, 'case-multi-open', '2026-12-20T00:00:00.000Z');
      await insertAttachChange(pool, HOSTED_LAB, multiCase, attB1Ref, 1, 'attach-b-1');
      await insertAttachChange(pool, HOSTED_LAB, multiCase, attB2Ref, 2, 'attach-b-2');
      await insertCase(pool, HOSTED_LAB, pinCase, pinOrigSpec, pinOrigRef, 'case-pin-open', '2026-12-20T00:00:00.000Z');
      await pool.query(`
        INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
        VALUES ('other-lab',$1,$2,$3,$4,$5,'outsider',0,'open')`,
      [foreignCase, foreignSpec.org, foreignSpec.source, foreignSpec.invoiceId, foreignRef]);
      await pool.query(`
        INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
        VALUES ('other-lab','outsider','foreign-case-open',$1,0,'{}'::jsonb,'{}'::jsonb,clock_timestamp())`,
      [foreignCase]);
      // A foreign case audit row that names this lab's record must never pull
      // that case into our lab's search results.
      await pool.query(`
        INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
        VALUES ('other-lab','outsider','foreign-attach-our',$1,1,$2::jsonb,'{}'::jsonb,clock_timestamp())`,
      [foreignCase, JSON.stringify({
        target: foreignCase,
        input: {
          v: '1.0', request_id: 'foreign-attach-our', expected_revision: 0, kind: 'attach', evidence_ref: attARef,
        },
      })]);

      await t.test('a case is found through its attached evidence without changing original-record matches', async () => {
        const attachedOnly = await expectSearch(hosted, cookie, { q: 'evt-7', by: 'occurred', bucket: '60' });
        assert.deepEqual(refs(attachedOnly), [attARef]);
        assert.deepEqual(attachedOnly.cases.map((item) => item.case_id), [attachCase]);
        assert.deepEqual(attachedOnly.cases[0]?.evidence_refs, [origARef, attARef]);
        assert.equal(attachedOnly.cases[0]?.scope.native_invoice_id, 'ATT-INV-1');
        assert.deepEqual(attachedOnly.totals.observations, { count: 1, exact: true });
        assert.deepEqual(attachedOnly.totals.cases, { count: 1, exact: true });
        assert.ok(attachedOnly.buckets);
        assert.deepEqual(attachedOnly.buckets.observations.map((bucket) => bucket.count), [1]);
        assert.deepEqual(attachedOnly.buckets.cases.map((bucket) => bucket.count), [1]);
        assert.equal(attachedOnly.buckets.cases[0]?.from, '2026-12-10T12:00:00.000Z');
        assert.equal(attachedOnly.buckets.cases[0]?.to, '2026-12-10T13:00:00.000Z');

        const attachedItem = await expectSearch(hosted, cookie, { item: 'ATT-INV-2' });
        assert.deepEqual(refs(attachedItem), [attARef]);
        assert.deepEqual(attachedItem.cases.map((item) => item.case_id), [attachCase]);
        assert.deepEqual(attachedItem.totals.observations, { count: 1, exact: true });
        assert.deepEqual(attachedItem.totals.cases, { count: 1, exact: true });
        assert.equal(attachedItem.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);

        const originalOnly = await expectSearch(hosted, cookie, { q: 'evt-orig-a' });
        assert.deepEqual(refs(originalOnly), [origARef]);
        assert.deepEqual(originalOnly.cases.map((item) => item.case_id), [attachCase]);
        assert.deepEqual(originalOnly.totals.observations, { count: 1, exact: true });
        assert.deepEqual(originalOnly.totals.cases, { count: 1, exact: true });

        const attachedWindow = await expectSearch(hosted, cookie, {
          q: 'evt-7', by: 'occurred', from: '2026-12-10T11:00:00.000Z', to: '2026-12-10T13:00:00.000Z',
          bucket: '60',
        });
        assert.deepEqual(refs(attachedWindow), [attARef]);
        assert.deepEqual(attachedWindow.cases.map((item) => item.case_id), [attachCase]);
        assert.equal(attachedWindow.window.from, '2026-12-10T11:00:00.000Z');
        assert.equal(attachedWindow.window.to, '2026-12-10T13:00:00.000Z');
        assert.deepEqual(attachedWindow.totals.observations, { count: 1, exact: true });
        assert.deepEqual(attachedWindow.totals.cases, { count: 1, exact: true });
        assert.deepEqual(attachedWindow.buckets?.observations.map((bucket) => bucket.count), [0, 1]);
        assert.deepEqual(attachedWindow.buckets?.cases.map((bucket) => bucket.count), [0, 1]);

        const byCaseId = await expectSearch(hosted, cookie, { q: attachCase, by: 'occurred', bucket: '60' });
        assert.deepEqual(refs(byCaseId), []);
        assert.deepEqual(byCaseId.cases.map((item) => item.case_id), [attachCase]);
        assert.deepEqual(byCaseId.totals.cases, { count: 1, exact: true });
        assert.deepEqual(byCaseId.buckets?.cases.map((bucket) => bucket.from), ['2026-12-10T12:00:00.000Z']);
      });

      await t.test('a case matched through several evidence records is listed, counted and bucketed once', async () => {
        const multi = await expectSearch(hosted, cookie, { q: 'multi', by: 'received', bucket: '60' });
        assert.deepEqual(refs(multi), [attB2Ref, attB1Ref, origBRef]);
        assert.deepEqual(multi.cases.map((item) => item.case_id), [multiCase]);
        assert.deepEqual(multi.cases[0]?.evidence_refs, [origBRef, attB1Ref, attB2Ref]);
        assert.deepEqual(multi.totals.observations, { count: 3, exact: true });
        assert.deepEqual(multi.totals.cases, { count: 1, exact: true });
        assert.equal(multi.totals.newer_cases.count, 0);
        assert.ok(multi.buckets);
        assert.deepEqual(multi.buckets.observations.map((bucket) => bucket.count), [1, 0, 0, 0, 0, 0, 1, 1]);
        assert.deepEqual(multi.buckets.cases.map((bucket) => bucket.count), [0, 0, 0, 0, 0, 0, 0, 1]);
        assert.equal(multi.buckets.cases[7]?.from, '2026-12-11T16:00:00.000Z');
        assert.equal(multi.buckets.cases[7]?.to, '2026-12-11T17:00:00.000Z');

        const bothCases = await expectSearch(hosted, cookie, { q: 'INV-1', by: 'received', bucket: '60' });
        assert.deepEqual(refs(bothCases), [attB2Ref, attB1Ref, origBRef, origARef]);
        assert.deepEqual(bothCases.cases.map((item) => item.case_id), [multiCase, attachCase]);
        assert.deepEqual(bothCases.totals.observations, { count: 4, exact: true });
        assert.deepEqual(bothCases.totals.cases, { count: 2, exact: true });
        assert.ok(bothCases.buckets);
        assert.deepEqual(bothCases.buckets.observations.map((bucket) => bucket.count), [1, 1, 0, 0, 0, 0, 0, 1, 1]);
        assert.deepEqual(bothCases.buckets.cases.map((bucket) => bucket.count), [1, 0, 0, 0, 0, 0, 0, 0, 1]);

        const occurredMulti = await expectSearch(hosted, cookie, { q: 'multi', by: 'occurred', bucket: '60' });
        assert.deepEqual(occurredMulti.cases.map((item) => item.case_id), [multiCase]);
        assert.deepEqual(occurredMulti.totals.cases, { count: 1, exact: true });
        assert.equal(occurredMulti.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
        const caseSlice = occurredMulti.buckets?.cases.find((bucket) => bucket.count > 0);
        assert.ok(caseSlice);
        assert.equal(caseSlice.count, 1);
        assert.equal(caseSlice.from, '2026-12-10T16:00:00.000Z');
      });

      await t.test('filters apply to one evidence observation at a time before counting the case', async () => {
        const splitFilter = await expectSearch(hosted, cookie, {
          q: 'multi', only: ['actor:bob', 'result:recorded'],
        });
        assert.deepEqual(refs(splitFilter), []);
        assert.deepEqual(splitFilter.cases, []);
        assert.deepEqual(splitFilter.totals.observations, { count: 0, exact: true });
        assert.deepEqual(splitFilter.totals.cases, { count: 0, exact: true });
        assert.equal(splitFilter.buckets, null);

        const bobHeld = await expectSearch(hosted, cookie, {
          q: 'multi', only: ['actor:bob', 'result:held'], bucket: '60',
        });
        assert.deepEqual(refs(bobHeld), [attB2Ref]);
        assert.deepEqual(bobHeld.cases.map((item) => item.case_id), [multiCase]);
        assert.deepEqual(bobHeld.totals.observations, { count: 1, exact: true });
        assert.deepEqual(bobHeld.totals.cases, { count: 1, exact: true });
        assert.equal(bobHeld.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);

        const withoutBob = await expectSearch(hosted, cookie, {
          q: 'multi', not: ['actor:bob'], bucket: '60',
        });
        assert.deepEqual(refs(withoutBob), [attB1Ref, origBRef]);
        assert.deepEqual(withoutBob.cases.map((item) => item.case_id), [multiCase]);
        assert.deepEqual(withoutBob.totals.observations, { count: 2, exact: true });
        assert.deepEqual(withoutBob.totals.cases, { count: 1, exact: true });
        assert.deepEqual(withoutBob.buckets?.observations.map((bucket) => bucket.count), [1, 0, 0, 0, 0, 0, 1]);
        assert.deepEqual(withoutBob.buckets?.cases.map((bucket) => bucket.count), [0, 0, 0, 0, 0, 0, 1]);
      });

      await t.test('attached evidence and cases never cross labs', async () => {
        const foreignQuery = await expectSearch(hosted, cookie, { q: 'foreign-evt-1' });
        assert.deepEqual(refs(foreignQuery), []);
        assert.deepEqual(foreignQuery.cases, []);
        assert.deepEqual(foreignQuery.totals.observations, { count: 0, exact: true });
        assert.deepEqual(foreignQuery.totals.cases, { count: 0, exact: true });
        assert.equal(foreignQuery.buckets, null);

        const attachedVisible = await expectSearch(hosted, cookie, { q: 'evt-7', by: 'occurred' });
        assert.deepEqual(attachedVisible.cases.map((item) => item.case_id), [attachCase]);
        assert.deepEqual(attachedVisible.totals.cases, { count: 1, exact: true });
      });

      await t.test('pinned scope stays fixed while newer attached matches count the case once', async () => {
        const pinAt = await dbInstant(pool);
        const firstPin = await expectSearch(hosted, cookie, { source: 'pinsrc', pin: pinAt });
        assert.equal(firstPin.pinned_at, pinAt);
        assert.deepEqual(refs(firstPin), [pinOrigRef]);
        assert.deepEqual(firstPin.cases.map((item) => item.case_id), [pinCase]);
        assert.deepEqual(firstPin.totals.observations, { count: 1, exact: true });
        assert.deepEqual(firstPin.totals.cases, { count: 1, exact: true });
        assert.deepEqual(firstPin.totals.newer, { count: 0, exact: true });
        assert.deepEqual(firstPin.totals.newer_cases, { count: 0, exact: true });
        assert.ok(firstPin.buckets);

        await insertObservation(pool, HOSTED_LAB, pinLateRef, pinLateSpec, await dbInstant(pool));
        await insertAttachChange(pool, HOSTED_LAB, pinCase, pinLateRef, 1, 'attach-pin-1');
        await insertObservation(pool, HOSTED_LAB, pinLate2Ref, pinLate2Spec, await dbInstant(pool));
        await insertAttachChange(pool, HOSTED_LAB, pinCase, pinLate2Ref, 2, 'attach-pin-2');

        const pinnedAgain = await expectSearch(hosted, cookie, { source: 'pinsrc', pin: pinAt });
        assert.deepEqual(refs(pinnedAgain), [pinOrigRef]);
        assert.deepEqual(pinnedAgain.cases.map((item) => item.case_id), [pinCase]);
        assert.deepEqual(pinnedAgain.totals.observations, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer, { count: 2, exact: true });
        assert.deepEqual(pinnedAgain.totals.newer_cases, { count: 1, exact: true });
        assert.deepEqual(pinnedAgain.buckets, firstPin.buckets);

        const pinnedNewOnly = await expectSearch(hosted, cookie, {
          source: 'pinsrc', item: 'PINVOICE-B', pin: pinAt,
        });
        assert.deepEqual(refs(pinnedNewOnly), []);
        assert.deepEqual(pinnedNewOnly.cases, []);
        assert.deepEqual(pinnedNewOnly.totals.observations, { count: 0, exact: true });
        assert.deepEqual(pinnedNewOnly.totals.cases, { count: 0, exact: true });
        assert.deepEqual(pinnedNewOnly.totals.newer, { count: 1, exact: true });
        assert.deepEqual(pinnedNewOnly.totals.newer_cases, { count: 1, exact: true });
        assert.equal(pinnedNewOnly.buckets, null);

        const fresh = await expectSearch(hosted, cookie, { source: 'pinsrc' });
        assert.deepEqual(refs(fresh), [pinLate2Ref, pinLateRef, pinOrigRef]);
        assert.deepEqual(fresh.cases.map((item) => item.case_id), [pinCase]);
        assert.deepEqual(fresh.cases[0]?.evidence_refs, [pinOrigRef, pinLateRef, pinLate2Ref]);
        assert.deepEqual(fresh.totals.observations, { count: 3, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 1, exact: true });
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });
        assert.equal(fresh.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 3);
        assert.equal(fresh.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);

        const rolling = await expectSearch(hosted, cookie, { source: 'pinsrc', last: '60' });
        assert.deepEqual(refs(rolling), [pinLate2Ref, pinLateRef]);
        assert.deepEqual(rolling.cases.map((item) => item.case_id), [pinCase]);
        assert.deepEqual(rolling.totals.observations, { count: 2, exact: true });
        assert.deepEqual(rolling.totals.cases, { count: 1, exact: true });
        assert.deepEqual(rolling.totals.newer, { count: 0, exact: true });
        assert.deepEqual(rolling.totals.newer_cases, { count: 0, exact: true });
        assert.equal(rolling.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 2);
        assert.equal(rolling.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
      });

      await t.test('a post-pin attachment leaves the same pinned case results, totals and bars unchanged', async () => {
        const storedRef = refFor('a5000000', 1);
        const origRef = refFor('a5000000', 2);
        const storedSpec = evidenceSpec({
          org: 'org-stored-pin', source: 'storedpin', nativeId: 'stored-pin-target',
          invoiceId: 'STOREDPIN-INV-1', actor: 'stored-actor', operation: 'storedpin.event',
          result: 'recorded', occurredAt: '2026-12-10T09:00:00.000Z',
          receivedAt: '2026-12-11T09:00:00.000Z',
        });
        const origSpec = evidenceSpec({
          org: 'org-stored-pin', source: 'storedpin', nativeId: 'stored-pin-orig',
          invoiceId: 'STOREDPIN-ORIG-1', actor: 'stored-actor', operation: 'storedpin.open',
          result: 'recorded', occurredAt: '2026-12-10T08:00:00.000Z',
          receivedAt: '2026-12-11T08:00:00.000Z',
        });
        await insertObservation(pool, HOSTED_LAB, storedRef, storedSpec, storedSpec.receivedAt);
        await insertObservation(pool, HOSTED_LAB, origRef, origSpec, origSpec.receivedAt);

        // The matching observation is already stored, but no case cites it yet.
        const opened = await hosted.inject({
          method: 'POST', url: '/api/v1/cases', headers: { cookie },
          payload: { v: '1.0', request_id: 'stored-pin-open-1', evidence_ref: origRef },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const storedCaseId = opened.json<{ case_id: string }>().case_id;

        const baseline = await expectSearch(hosted, cookie, {
          item: 'STOREDPIN-INV-1', by: 'occurred', bucket: '60',
        });
        assert.deepEqual(refs(baseline), [storedRef]);
        assert.deepEqual(baseline.cases, []);
        assert.deepEqual(baseline.totals.observations, { count: 1, exact: true });
        assert.deepEqual(baseline.totals.cases, { count: 0, exact: true });
        assert.deepEqual(baseline.totals.newer, { count: 0, exact: true });
        assert.deepEqual(baseline.totals.newer_cases, { count: 0, exact: true });
        assert.equal(baseline.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 1);
        assert.equal(baseline.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 0);
        const pinnedAt = baseline.pinned_at;

        // The analyst attaches the stored record through the real change route
        // after the pin was taken.
        const attached = await hosted.inject({
          method: 'POST', url: `/api/v1/cases/${storedCaseId}/changes`, headers: { cookie },
          payload: {
            v: '1.0', request_id: 'stored-pin-attach-1', expected_revision: 0,
            kind: 'attach', evidence_ref: storedRef,
          },
        });
        assert.equal(attached.statusCode, 200, attached.body);
        assert.deepEqual(
          attached.json<{ evidence_refs: string[] }>().evidence_refs, [origRef, storedRef]);

        const pinnedAgain = await expectSearch(hosted, cookie, {
          item: 'STOREDPIN-INV-1', by: 'occurred', bucket: '60', pin: pinnedAt,
        });
        assert.equal(pinnedAgain.pinned_at, pinnedAt);
        assert.deepEqual(refs(pinnedAgain), [storedRef]);
        assert.deepEqual(pinnedAgain.cases, []);
        assert.deepEqual(pinnedAgain.totals, baseline.totals);
        assert.deepEqual(pinnedAgain.buckets, baseline.buckets);
        assert.deepEqual(pinnedAgain.window, baseline.window);

        const fresh = await expectSearch(hosted, cookie, {
          item: 'STOREDPIN-INV-1', by: 'occurred', bucket: '60',
        });
        assert.ok(fresh.pinned_at > pinnedAt);
        assert.deepEqual(refs(fresh), [storedRef]);
        assert.deepEqual(fresh.cases.map((item) => item.case_id), [storedCaseId]);
        assert.deepEqual(fresh.cases[0]?.evidence_refs, [origRef, storedRef]);
        assert.deepEqual(fresh.totals.observations, { count: 1, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 1, exact: true });
        assert.deepEqual(fresh.totals.newer, { count: 0, exact: true });
        assert.deepEqual(fresh.totals.newer_cases, { count: 0, exact: true });
        assert.equal(fresh.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 1);
        assert.equal(fresh.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
      });

      await t.test('a post-pin attachment does not move an already matched pinned case time bar', async () => {
        const earlyRef = refFor('a5000000', 3);
        const laterRef = refFor('a5000000', 4);
        const earlySpec = evidenceSpec({
          org: 'org-bucket-pin', source: 'bucketpin', nativeId: 'bucket-pin-early',
          invoiceId: 'BUCKETPIN-INV-1', actor: 'bucket-actor', operation: 'bucketpin.event',
          result: 'recorded', occurredAt: '2026-12-10T08:00:00.000Z',
          receivedAt: '2026-12-11T10:00:00.000Z',
        });
        const laterSpec = evidenceSpec({
          org: 'org-bucket-pin', source: 'bucketpin', nativeId: 'bucket-pin-later',
          invoiceId: 'BUCKETPIN-INV-1', actor: 'bucket-actor', operation: 'bucketpin.event',
          result: 'recorded', occurredAt: '2026-12-10T12:00:00.000Z',
          receivedAt: '2026-12-11T12:00:00.000Z',
        });
        await insertObservation(pool, HOSTED_LAB, earlyRef, earlySpec, earlySpec.receivedAt);
        await insertObservation(pool, HOSTED_LAB, laterRef, laterSpec, laterSpec.receivedAt);

        const opened = await hosted.inject({
          method: 'POST', url: '/api/v1/cases', headers: { cookie },
          payload: { v: '1.0', request_id: 'bucket-pin-open-1', evidence_ref: earlyRef },
        });
        assert.equal(opened.statusCode, 201, opened.body);
        const bucketCaseId = opened.json<{ case_id: string }>().case_id;

        const baseline = await expectSearch(hosted, cookie, {
          item: 'BUCKETPIN-INV-1', by: 'occurred', bucket: '60',
        });
        assert.deepEqual(refs(baseline), [laterRef, earlyRef]);
        assert.deepEqual(baseline.cases.map((item) => item.case_id), [bucketCaseId]);
        assert.deepEqual(baseline.totals.observations, { count: 2, exact: true });
        assert.deepEqual(baseline.totals.cases, { count: 1, exact: true });
        assert.equal(baseline.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 2);
        assert.equal(baseline.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
        assert.equal(
          baseline.buckets?.cases.find((bucket) => bucket.count > 0)?.from,
          '2026-12-10T08:00:00.000Z');
        const pinnedAt = baseline.pinned_at;

        const attached = await hosted.inject({
          method: 'POST', url: `/api/v1/cases/${bucketCaseId}/changes`, headers: { cookie },
          payload: {
            v: '1.0', request_id: 'bucket-pin-attach-1', expected_revision: 0,
            kind: 'attach', evidence_ref: laterRef,
          },
        });
        assert.equal(attached.statusCode, 200, attached.body);
        assert.deepEqual(
          attached.json<{ evidence_refs: string[] }>().evidence_refs, [earlyRef, laterRef]);

        const pinnedAgain = await expectSearch(hosted, cookie, {
          item: 'BUCKETPIN-INV-1', by: 'occurred', bucket: '60', pin: pinnedAt,
        });
        assert.deepEqual(refs(pinnedAgain), [laterRef, earlyRef]);
        assert.deepEqual(pinnedAgain.cases.map((item) => item.case_id), [bucketCaseId]);
        assert.deepEqual(pinnedAgain.totals, baseline.totals);
        assert.deepEqual(pinnedAgain.buckets, baseline.buckets);
        assert.equal(
          pinnedAgain.buckets?.cases.find((bucket) => bucket.count > 0)?.from,
          '2026-12-10T08:00:00.000Z');

        const fresh = await expectSearch(hosted, cookie, {
          item: 'BUCKETPIN-INV-1', by: 'occurred', bucket: '60',
        });
        assert.deepEqual(refs(fresh), [laterRef, earlyRef]);
        assert.deepEqual(fresh.cases.map((item) => item.case_id), [bucketCaseId]);
        assert.deepEqual(fresh.cases[0]?.evidence_refs, [earlyRef, laterRef]);
        assert.deepEqual(fresh.totals.observations, { count: 2, exact: true });
        assert.deepEqual(fresh.totals.cases, { count: 1, exact: true });
        assert.equal(fresh.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 2);
        assert.equal(fresh.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
        assert.equal(
          fresh.buckets?.cases.find((bucket) => bucket.count > 0)?.from,
          '2026-12-10T12:00:00.000Z');
      });
    } finally {
      await hosted.close();
    }
  });
});

test('P16B hosted search: case results classify original-evidence provenance (simulated, live, unknown), mixed pages and lab isolation', async (t) => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: false,
    });
    try {
      const cookie = await signIn(hosted, provider, {
        subject: 'zoltra-search-prov-1', email: 'rina.prov.search@zoltra.test', email_verified: true,
        givenName: 'Rina', familyName: 'K',
      });

      const liveCase = refFor('d1000000', 1);
      const liveRef = refFor('e1000000', 1);
      const simCase = refFor('d1000000', 2);
      const simRef = refFor('e1000000', 2);
      const unknownCase = refFor('d1000000', 3);
      const unknownRef = refFor('e1000000', 3);
      const nativeCase = refFor('d1000000', 4);
      const nativeRef = refFor('e1000000', 4);
      const attSimCase = refFor('d1000000', 5);
      const attSimOrigRef = refFor('e1000000', 5);
      const attSimAttachedRef = refFor('e1000000', 6);
      const attLiveCase = refFor('d1000000', 6);
      const attLiveOrigRef = refFor('e1000000', 7);
      const attLiveAttachedRef = refFor('e1000000', 8);
      const foreignCase = refFor('d2000000', 1);
      const foreignRef = refFor('e2000000', 1);

      const liveSpec = provenanceSpec('prov', 'org-prov', 1, 'PROV-LIVE-1',
        '2026-12-12T08:00:00.000Z', '2026-12-12T09:00:00.000Z');
      const simSpec = provenanceSpec('prov', 'org-prov', 2, 'PROV-SIM-1',
        '2026-12-12T08:05:00.000Z', '2026-12-12T09:05:00.000Z', 'simulated_episode_source');
      const unknownSpec = provenanceSpec('prov', 'org-prov', 3, 'PROV-UNKNOWN-1',
        '2026-12-12T08:10:00.000Z', '2026-12-12T09:10:00.000Z');
      const nativeSpec = provenanceSpec('prov', 'org-prov', 4, 'PROV-NATIVE-1',
        '2026-12-12T08:15:00.000Z', '2026-12-12T09:15:00.000Z', 'native_observation');
      const attSimOrigSpec = provenanceSpec('prov', 'org-prov', 5, 'PROV-LIVE-ATT-SIM-1',
        '2026-12-12T08:20:00.000Z', '2026-12-12T08:30:00.000Z');
      const attSimAttachedSpec = provenanceSpec('prov', 'org-prov', 6, 'PROV-ATTACHED-SIM-1',
        '2026-12-12T08:25:00.000Z', '2026-12-12T10:00:00.000Z', 'simulated_episode_source');
      const attLiveOrigSpec = provenanceSpec('prov', 'org-prov', 7, 'PROV-SIM-ATT-LIVE-1',
        '2026-12-12T08:30:00.000Z', '2026-12-12T08:40:00.000Z', 'simulated_episode_source');
      const attLiveAttachedSpec = provenanceSpec('prov', 'org-prov', 8, 'PROV-ATTACHED-LIVE-1',
        '2026-12-12T08:35:00.000Z', '2026-12-12T10:30:00.000Z');
      const foreignSpec = provenanceSpec('prov', 'org-foreign', 101, 'PROV-FOREIGN-SIM-1',
        '2026-12-12T08:00:00.000Z', '2026-12-12T09:00:00.000Z', 'simulated_episode_source');

      await insertObservation(pool, HOSTED_LAB, liveRef, liveSpec, liveSpec.receivedAt);
      await insertObservation(pool, HOSTED_LAB, simRef, simSpec, simSpec.receivedAt);
      await insertObservationWithRecord(pool, HOSTED_LAB, unknownRef, unknownSpec, null, unknownSpec.receivedAt);
      await insertObservation(pool, HOSTED_LAB, nativeRef, nativeSpec, nativeSpec.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attSimOrigRef, attSimOrigSpec, attSimOrigSpec.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attSimAttachedRef, attSimAttachedSpec, attSimAttachedSpec.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attLiveOrigRef, attLiveOrigSpec, attLiveOrigSpec.receivedAt);
      await insertObservation(pool, HOSTED_LAB, attLiveAttachedRef, attLiveAttachedSpec, attLiveAttachedSpec.receivedAt);
      await insertCase(pool, HOSTED_LAB, liveCase, liveSpec, liveRef, 'prov-case-live', '2026-12-25T00:00:01.000Z');
      await insertCase(pool, HOSTED_LAB, simCase, simSpec, simRef, 'prov-case-sim', '2026-12-25T00:00:02.000Z');
      await insertCase(pool, HOSTED_LAB, unknownCase, unknownSpec, unknownRef, 'prov-case-unknown', '2026-12-25T00:00:03.000Z');
      await insertCase(pool, HOSTED_LAB, nativeCase, nativeSpec, nativeRef, 'prov-case-native', '2026-12-25T00:00:04.000Z');
      await insertCase(pool, HOSTED_LAB, attSimCase, attSimOrigSpec, attSimOrigRef, 'prov-case-att-sim', '2026-12-25T00:00:05.000Z');
      await insertAttachChange(pool, HOSTED_LAB, attSimCase, attSimAttachedRef, 1, 'prov-attach-sim-1');
      await insertCase(pool, HOSTED_LAB, attLiveCase, attLiveOrigSpec, attLiveOrigRef, 'prov-case-att-live', '2026-12-25T00:00:06.000Z');
      await insertAttachChange(pool, HOSTED_LAB, attLiveCase, attLiveAttachedRef, 1, 'prov-attach-live-1');

      await insertObservation(pool, 'other-lab', foreignRef, foreignSpec, foreignSpec.receivedAt);
      await pool.query(`
        INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
        VALUES ('other-lab',$1,$2,$3,$4,$5,'outsider',0,'open')`,
      [foreignCase, foreignSpec.org, foreignSpec.source, foreignSpec.invoiceId, foreignRef]);
      await pool.query(`
        INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
        VALUES ('other-lab','outsider','foreign-prov-case-open',$1,0,'{}'::jsonb,'{}'::jsonb,clock_timestamp())`,
      [foreignCase]);

      await t.test('case results classify simulated, live and unknown from the immutable original evidence record only', async () => {
        const body = await expectSearch(hosted, cookie, { source: 'prov', bucket: '60' });
        assert.equal(body.lab_id, HOSTED_LAB);
        assert.deepEqual(body.totals.observations, { count: 8, exact: true });
        assert.deepEqual(body.totals.cases, { count: 6, exact: true });
        assert.deepEqual(body.totals.newer, { count: 0, exact: true });
        assert.deepEqual(body.totals.newer_cases, { count: 0, exact: true });
        assert.ok(body.buckets);
        assert.equal(body.buckets.observations.reduce((sum, bucket) => sum + bucket.count, 0), 8);
        assert.equal(body.buckets.cases.reduce((sum, bucket) => sum + bucket.count, 0), 6);

        const expected = new Map<string, boolean | null>([
          [liveCase, false], [simCase, true], [unknownCase, null], [nativeCase, false],
          [attSimCase, false], [attLiveCase, true],
        ]);
        assert.equal(body.cases.length, 6);
        assert.deepEqual(sorted(body.cases.map((item) => item.case_id)), sorted([...expected.keys()]));
        for (const item of body.cases) {
          assert.equal(Object.hasOwn(item, 'simulated'), true, `${item.case_id}: simulated field present`);
          assert.equal(item.simulated, expected.get(item.case_id), `${item.case_id}: provenance`);
          assert.equal(item.owner, 'analyst');
          assert.equal(typeof item.owner_display_name, 'string');
          assert.equal(item.owner_display_name.length > 0, true);
          assert.equal(item.revision, 0);
          assert.equal(item.status, 'open');
          assert.equal(typeof item.opened_at, 'string');
          assert.deepEqual(item.outstanding_action_ids, []);
          assert.equal(item.scope.org_id, 'org-prov');
          assert.equal(item.scope.source, 'prov');
          assert.equal(typeof body.labels[item.owner], 'string');
        }
        const byId = new Map(body.cases.map((item) => [item.case_id, item]));
        assert.equal(byId.get(liveCase)?.scope.native_invoice_id, 'PROV-LIVE-1');
        assert.deepEqual(byId.get(liveCase)?.evidence_refs, [liveRef]);
        assert.deepEqual(byId.get(attSimCase)?.evidence_refs, [attSimOrigRef, attSimAttachedRef]);
        assert.deepEqual(byId.get(attLiveCase)?.evidence_refs, [attLiveOrigRef, attLiveAttachedRef]);

        // The representative matching record for the live-origin case is its
        // newer simulated attachment, while the simulated-origin case's is its
        // newer live attachment; provenance still follows the original only.
        const listed = body.observations as Array<SearchObservation & { record_kind?: string }>;
        assert.equal(listed.find((item) => item.ref === attSimAttachedRef)?.record_kind, 'simulated_episode_source');
        assert.equal(listed.find((item) => item.ref === attLiveAttachedRef)?.record_kind, undefined);
        assert.equal(body.cases.some((item) => item.case_id === foreignCase), false, 'foreign lab case absent');

        const simulatedOnly = await expectSearch(hosted, cookie, {
          source: 'prov', only: ['record_kind:simulated_episode_source'],
        });
        assert.deepEqual(simulatedOnly.totals.observations, { count: 3, exact: true });
        assert.deepEqual(simulatedOnly.totals.cases, { count: 3, exact: true });
        assert.deepEqual(sorted(simulatedOnly.cases.map((item) => item.case_id)),
          sorted([simCase, attSimCase, attLiveCase]));
        const filteredStates = new Map(simulatedOnly.cases.map((item) => [item.case_id, item.simulated]));
        assert.equal(filteredStates.get(simCase), true);
        assert.equal(filteredStates.get(attSimCase), false, 'live origin stays live when matched by a simulated attachment');
        assert.equal(filteredStates.get(attLiveCase), true, 'simulated origin stays simulated when matched by its original');

        const otherProvider = new FixtureAuthKitProvider();
        const otherHosted = await createHostedApp({
          pool, provider: otherProvider, sessionSecret: SESSION_SECRET,
          redirectUri: REDIRECT_URI, labId: 'other-lab', seed: false, migrations: false,
        });
        try {
          const otherCookie = await signIn(otherHosted, otherProvider, {
            subject: 'zoltra-search-prov-other', email: 'other.prov.search@zoltra.test', email_verified: true,
            givenName: 'Other', familyName: 'K',
          });
          const otherBody = await expectSearch(otherHosted, otherCookie, { source: 'prov' });
          assert.equal(otherBody.lab_id, 'other-lab');
          assert.deepEqual(otherBody.cases.map((item) => item.case_id), [foreignCase]);
          assert.equal(otherBody.cases[0]?.simulated, true);
          assert.deepEqual(otherBody.cases[0]?.scope, {
            org_id: 'org-foreign', source: 'prov', native_invoice_id: 'PROV-FOREIGN-SIM-1',
          });
          assert.deepEqual(otherBody.totals.cases, { count: 1, exact: true });
          assert.deepEqual(otherBody.totals.observations, { count: 1, exact: true });
          assert.deepEqual(refs(otherBody), [foreignRef]);
        } finally {
          await otherHosted.close();
        }
        const foreignLookup = await expectSearch(hosted, cookie, { q: 'PROV-FOREIGN-SIM-1' });
        assert.deepEqual(foreignLookup.cases, []);
        assert.deepEqual(refs(foreignLookup), []);
      });

      await t.test('mixed simulated, live and unknown case results keep provenance across cursor pages with totals and buckets unchanged', async () => {
        const pageSource = 'provpage';
        const pageBase = Date.UTC(2026, 10, 1, 0, 0, 0);
        const expectedStates = new Map<string, boolean | null>();
        const caseNumbers = new Map<string, number>();
        for (let n = 1; n <= 55; n += 1) {
          const receivedAt = new Date(pageBase + n * 60_000).toISOString();
          const spec = provenanceSpec(pageSource, 'org-provpage', n, `PROVPAGE-${n}`, receivedAt, receivedAt);
          const ref = refFor('e3000000', n);
          const caseId = refFor('d3000000', n);
          const state = n % 3 === 1 ? 'sim' : n % 3 === 2 ? 'unknown' : 'live';
          if (state === 'sim') {
            await insertObservation(pool, HOSTED_LAB, ref,
              { ...spec, extra: { record_kind: 'simulated_episode_source' } }, receivedAt);
          } else if (state === 'unknown') {
            await insertObservationWithRecord(pool, HOSTED_LAB, ref, spec, null, receivedAt);
          } else {
            await insertObservation(pool, HOSTED_LAB, ref, spec, receivedAt);
          }
          await insertCase(pool, HOSTED_LAB, caseId, spec, ref, `provpage-case-${n}`, '2026-12-25T00:00:00.000Z');
          expectedStates.set(caseId, state === 'sim' ? true : state === 'live' ? false : null);
          caseNumbers.set(caseId, n);
        }

        const page1 = await expectSearch(hosted, cookie, { source: pageSource });
        assert.equal(page1.page_size, 50);
        assert.deepEqual(page1.totals.observations, { count: 55, exact: true });
        assert.deepEqual(page1.totals.cases, { count: 55, exact: true });
        assert.deepEqual(page1.totals.newer, { count: 0, exact: true });
        assert.deepEqual(page1.totals.newer_cases, { count: 0, exact: true });
        assert.ok(page1.next_cursor);
        assert.equal(page1.observations.length, 50);
        assert.equal(page1.cases.length, 50);
        assert.deepEqual(page1.cases.map((item) => item.case_id),
          Array.from({ length: 50 }, (_, index) => refFor('d3000000', 55 - index)));
        for (const item of page1.cases) {
          assert.equal(item.simulated, expectedStates.get(item.case_id), `${item.case_id}: page 1 provenance`);
          assert.equal(item.scope.native_invoice_id, `PROVPAGE-${caseNumbers.get(item.case_id)}`);
        }
        assert.deepEqual(sorted([...new Set(page1.cases.map((item) => String(item.simulated)))]),
          ['false', 'null', 'true']);
        assert.ok(page1.buckets);
        assert.equal(page1.buckets.observations.reduce((sum, bucket) => sum + bucket.count, 0), 55);
        assert.equal(page1.buckets.cases.reduce((sum, bucket) => sum + bucket.count, 0), 55);

        const page2 = await expectSearch(hosted, cookie, { source: pageSource, cursor: page1.next_cursor! });
        assert.equal(page2.next_cursor, null);
        assert.equal(page2.pinned_at, page1.pinned_at);
        assert.deepEqual(page2.totals, page1.totals);
        assert.deepEqual(page2.buckets, page1.buckets);
        assert.deepEqual(page2.window, page1.window);
        assert.equal(page2.observations.length, 5);
        assert.deepEqual(refs(page2), Array.from({ length: 5 }, (_, index) => refFor('e3000000', 5 - index)));
        // Existing contract: the cursor pages observations; the pinned case list
        // stays the same top 50 cases and their provenance stays unchanged.
        assert.equal(page2.cases.length, 50);
        assert.deepEqual(page2.cases, page1.cases);
        assert.deepEqual(sorted([...new Set(page2.cases.map((item) => String(item.simulated)))]),
          ['false', 'null', 'true']);

        const collectedObs = [...refs(page1), ...refs(page2)];
        assert.equal(new Set(collectedObs).size, 55, 'no repeated observations across pages');
        assert.deepEqual(collectedObs, Array.from({ length: 55 }, (_, index) => refFor('e3000000', 55 - index)),
          'no observation gaps or reordering');
        assert.deepEqual(page1.cases.map((item) => item.simulated),
          page1.cases.map((item) => expectedStates.get(item.case_id)), 'mixed provenance stays attached to each case');
        const page2Raw = page2.observations as Array<SearchObservation & { record_kind?: string }>;
        assert.equal(page2Raw.some((item) => item.record_kind === 'simulated_episode_source'), true);
        assert.equal(page2Raw.some((item) => item.record_kind !== 'simulated_episode_source'), true);

        const rePinned = await expectSearch(hosted, cookie, { source: pageSource, pin: page1.pinned_at });
        assert.deepEqual(rePinned.cases, page1.cases);
        assert.equal(rePinned.next_cursor, page1.next_cursor);
        assert.deepEqual(rePinned.totals, page1.totals);
      });
    } finally {
      await hosted.close();
    }
  });
});

test('P16 hosted search: observation case links separate opened_from and cited_by by exact shared finding citations, privacy, paging and lab isolation', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: false,
    });
    try {
      const cookie = await signIn(hosted, provider, {
        subject: 'zoltra-search-links-1', email: 'link.one@zoltra.test', email_verified: true,
        givenName: 'Link', familyName: 'One',
      });
      const viewerCookie = await signIn(hosted, provider, {
        subject: 'zoltra-search-links-viewer-2', email: 'link.viewer@zoltra.test', email_verified: true,
        givenName: 'Lin', familyName: 'Viewer',
      });
      const viewerMe = await hosted.inject({
        method: 'GET', url: '/api/v1/me', headers: { cookie: viewerCookie },
      });
      assert.equal(viewerMe.statusCode, 200, viewerMe.body);
      const viewerPrincipal = viewerMe.json<{ principal_id: string }>().principal_id;
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerPrincipal]);

      const linkSpec = (source: string, n: number, invoiceId: string, receivedAt: string): FilterRowSpec => ({
        n, org: 'org-links', source, nativeId: `links-${source}-${n}`, invoiceId,
        actor: 'link-actor', actorKind: 'human', operation: 'invoice.dispute.recorded',
        result: 'recorded', occurredAt: receivedAt, receivedAt,
        facts: { invoice_number: invoiceId, currency: 'USD' },
      });
      const specByRef = new Map<string, FilterRowSpec>(Object.entries({
        [refFor('e5100000', 1)]: linkSpec('billing', 1, 'INV-LINK-1', '2026-12-18T10:00:00.000Z'),
        [refFor('e5100000', 2)]: linkSpec('erp', 2, 'INV-LINK-1', '2026-12-18T10:01:00.000Z'),
        [refFor('e5100000', 3)]: linkSpec('billing', 3, 'INV-LINK-1', '2026-12-18T10:02:00.000Z'),
        [refFor('e5100000', 4)]: linkSpec('billing', 4, 'INV-LINK-2', '2026-12-18T10:03:00.000Z'),
        [refFor('e5100000', 5)]: linkSpec('erp', 5, 'INV-LINK-2', '2026-12-18T10:04:00.000Z'),
        [refFor('e5100000', 6)]: linkSpec('billing', 6, 'INV-LINK-3', '2026-12-18T10:05:00.000Z'),
        [refFor('e5100000', 7)]: linkSpec('billing', 7, 'INV-LINK-1', '2026-12-18T10:06:00.000Z'),
        [refFor('e5100000', 8)]: linkSpec('billing', 8, 'INV-LINK-1', '2026-12-18T10:07:00.000Z'),
        [refFor('e5100000', 9)]: linkSpec('billing', 9, 'INV-LINK-4', '2026-12-18T10:08:00.000Z'),
        [refFor('e5100000', 10)]: linkSpec('erp', 10, 'INV-LINK-4', '2026-12-18T10:09:00.000Z'),
        [refFor('e5100000', 11)]: linkSpec('billing', 11, 'INV-LINK-1', '2026-12-18T10:10:00.000Z'),
      }));
      const [
        refA, refErp, refInvoiceOnly, refOpenB, refCitedB, refPrefix,
        refSuper, refMessage, refAttachOpen, refAttached, refOpenA2,
      ] = [...specByRef.keys()];
      for (const [ref, spec] of specByRef) {
        await insertObservation(pool, HOSTED_LAB, ref!, spec, spec.receivedAt);
      }
      const caseA = refFor('d5100000', 1);
      const caseB = refFor('d5100000', 2);
      const caseAttach = refFor('d5100000', 3);
      const caseA2 = refFor('d5100000', 4);
      await insertCase(pool, HOSTED_LAB, caseA, specByRef.get(refA!)!, refA!, 'links-case-a',
        '2026-12-25T01:00:00.000Z');
      await insertCase(pool, HOSTED_LAB, caseB, specByRef.get(refOpenB!)!, refOpenB!, 'links-case-b',
        '2026-12-25T02:00:00.000Z');
      await insertCase(pool, HOSTED_LAB, caseAttach, specByRef.get(refAttachOpen!)!, refAttachOpen!,
        'links-case-attach', '2026-12-25T03:00:00.000Z');
      await insertAttachChange(pool, HOSTED_LAB, caseAttach, refAttached!, 1, 'links-attach-1');
      await insertCase(pool, HOSTED_LAB, caseA2, specByRef.get(refOpenA2!)!, refOpenA2!, 'links-case-a2',
        '2026-12-25T04:00:00.000Z');

      const observationFor = (ref: string) => ({
        ...makeRecord(specByRef.get(ref)!), ref, received_at: specByRef.get(ref)!.receivedAt,
      });

      // Shared observe findings: one per cited record (and a multi-ref finding).
      await seedSharedTurn(pool, {
        turnId: 'turn-links-erp', kind: 'observe', createdAt: '2026-12-19T01:00:00.000Z',
        outputs: [sharedFinding('out-links-erp', [refErp!], {
          org_id: 'org-links', source: 'erp', native_invoice_id: 'INV-LINK-1',
        })],
        observations: [observationFor(refErp!)],
      });
      await seedSharedTurn(pool, {
        turnId: 'turn-links-cite-a', kind: 'observe', createdAt: '2026-12-19T01:01:00.000Z',
        outputs: [sharedFinding('out-links-cite-a', [refA!], {
          org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-1',
        })],
        observations: [observationFor(refA!)],
      });
      await seedSharedTurn(pool, {
        turnId: 'turn-links-cite-b', kind: 'observe', createdAt: '2026-12-19T01:02:00.000Z',
        outputs: [sharedFinding('out-links-cite-b', [refOpenB!, refCitedB!], {
          org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-2',
        })],
        observations: [observationFor(refOpenB!), observationFor(refCitedB!)],
      });
      await seedSharedTurn(pool, {
        turnId: 'turn-links-attach', kind: 'observe', createdAt: '2026-12-19T01:03:00.000Z',
        outputs: [sharedFinding('out-links-attach', [refAttached!], {
          org_id: 'org-links', source: 'erp', native_invoice_id: 'INV-LINK-4',
        })],
        observations: [observationFor(refAttached!)],
      });
      // Prefix, superstring and non-finding/message citations never link.
      await seedSharedTurn(pool, {
        turnId: 'turn-links-prefix', kind: 'observe', createdAt: '2026-12-19T01:04:00.000Z',
        outputs: [sharedFinding('out-links-prefix', [refPrefix!.slice(0, -1)], {
          org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-1',
        })],
        observations: [observationFor(refPrefix!)],
      });
      await seedSharedTurn(pool, {
        turnId: 'turn-links-super', kind: 'observe', createdAt: '2026-12-19T01:05:00.000Z',
        outputs: [sharedFinding('out-links-super', [`${refSuper!}x`, refSuper!.slice(0, -1)], {
          org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-1',
        })],
        observations: [observationFor(refSuper!)],
      });
      await seedSharedTurn(pool, {
        turnId: 'turn-links-message-turn', kind: 'message', createdAt: '2026-12-19T01:06:00.000Z',
        outputs: [sharedFinding('out-links-message-turn', [refMessage!], {
          org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-1',
        })],
        observations: [observationFor(refMessage!)],
      });
      await seedSharedTurn(pool, {
        turnId: 'turn-links-message-output', kind: 'observe', createdAt: '2026-12-19T01:07:00.000Z',
        outputs: [{
          output_id: 'out-links-message-output', type: 'message', evidence_refs: [refMessage!],
          subject: { org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-1' },
          thread_id: 'stored-thread', message_id: 'stored-message', answer: 'Stored private answer.',
        }],
        observations: [observationFor(refMessage!)],
      });

      // Non-case citations and private chat never link; both lists stay empty.
      const privateOnly = await expectSearch(hosted, cookie, { item: 'INV-LINK-3' });
      assert.deepEqual(refs(privateOnly), [refPrefix]);
      const privateLinks = linksByRef(privateOnly).get(refPrefix!)!;
      assert.deepEqual(privateLinks, { ref: refPrefix, opened_from: [], cited_by: [] });
      const partialQueries = await expectSearch(hosted, cookie, { source: 'billing', item: 'INV-LINK-1' });
      const partialLinks = linksByRef(partialQueries);
      assert.deepEqual(partialLinks.get(refSuper!), { ref: refSuper, opened_from: [], cited_by: [] });
      assert.deepEqual(partialLinks.get(refMessage!), { ref: refMessage, opened_from: [], cited_by: [] });
      assert.deepEqual(partialLinks.get(refInvoiceOnly!), { ref: refInvoiceOnly, opened_from: [], cited_by: [] });

      // Billing record INV-LINK-1: caseA opened from refA and both caseA and
      // caseA2 (same recorded org and invoice) have shared findings citing refA;
      // caseA2 opened from its own record, which no finding cites.
      assert.deepEqual(refs(partialQueries), [refOpenA2, refMessage, refSuper, refInvoiceOnly, refA]);
      assert.deepEqual(caseIdsOf(partialQueries.cases), [caseA2, caseA],
        'existing cases[] keeps its search-time order while links order by opened_at, case_id');
      assert.deepEqual(caseIdsOf(partialLinks.get(refOpenA2!)!.opened_from), [caseA2]);
      assert.deepEqual(caseIdsOf(partialLinks.get(refOpenA2!)!.cited_by), []);
      assert.deepEqual(caseIdsOf(partialLinks.get(refA!)!.opened_from), [caseA]);
      assert.deepEqual(caseIdsOf(partialLinks.get(refA!)!.cited_by), [caseA, caseA2]);
      const linkedA = partialLinks.get(refA!)!;
      assert.equal(linkedA.cited_by[0]!.owner, 'analyst');
      assert.equal(typeof linkedA.cited_by[0]!.owner_display_name, 'string');
      assert.ok(linkedA.cited_by[0]!.owner_display_name.length > 0);
      assert.equal(linkedA.cited_by[0]!.revision, 0);
      assert.equal(linkedA.cited_by[0]!.status, 'open');
      assert.deepEqual(linkedA.cited_by[0]!.scope, {
        org_id: 'org-links', source: 'billing', native_invoice_id: 'INV-LINK-1',
      });
      assert.deepEqual(linkedA.cited_by[0]!.evidence_refs, [refA]);
      assert.deepEqual(linkedA.cited_by[0]!.outstanding_action_ids, []);
      assert.equal(linkedA.cited_by[0]!.opened_at, '2026-12-25T01:00:00.000Z');
      assert.equal(linkedA.cited_by[0]!.simulated, false);
      assert.ok(partialQueries.labels.analyst);

      // Gap-2 record: a newer ERP record on the same invoice was not opened
      // from, but shared findings attributed to both billing cases cite it
      // exactly. Links stay lab facts even though the ERP filter returns no cases.
      const erpRecord = await expectSearch(hosted, cookie, { source: 'erp', item: 'INV-LINK-1' });
      assert.deepEqual(refs(erpRecord), [refErp]);
      assert.deepEqual(erpRecord.cases, []);
      assert.deepEqual(erpRecord.labels, {});
      const erpLink = linksByRef(erpRecord).get(refErp!)!;
      assert.deepEqual(erpLink.opened_from, []);
      assert.deepEqual(caseIdsOf(erpLink.cited_by), [caseA, caseA2]);
      assert.equal(erpLink.cited_by[0]!.owner, 'analyst');
      assert.ok(erpLink.cited_by[0]!.owner_display_name.length > 0);
      assert.equal(erpLink.cited_by[0]!.simulated, false);

      // Multi-ref finding: both cited records are linked to caseB even when the
      // cited ERP record's search returns no case rows.
      const multi = await expectSearch(hosted, cookie, { item: 'INV-LINK-2' });
      assert.deepEqual(refs(multi), [refCitedB, refOpenB]);
      const multiLinks = linksByRef(multi);
      assert.deepEqual(multiLinks.get(refCitedB!), {
        ref: refCitedB, opened_from: [], cited_by: multiLinks.get(refOpenB!)!.cited_by,
      });
      assert.deepEqual(caseIdsOf(multiLinks.get(refCitedB!)!.cited_by), [caseB]);
      assert.deepEqual(caseIdsOf(multiLinks.get(refOpenB!)!.opened_from), [caseB]);
      assert.deepEqual(caseIdsOf(multiLinks.get(refOpenB!)!.cited_by), [caseB]);

      // Attached evidence is never an opening, but a shared finding citing the
      // attached record links it as cited by that case. The case still lists both
      // evidence refs in the existing search cases[] shape.
      const billingAttach = await expectSearch(hosted, cookie, { source: 'billing', item: 'INV-LINK-4' });
      assert.deepEqual(refs(billingAttach), [refAttachOpen]);
      assert.deepEqual(caseIdsOf(billingAttach.cases), [caseAttach]);
      assert.deepEqual(billingAttach.cases[0]!.evidence_refs, [refAttachOpen, refAttached]);
      const openAttachLink = linksByRef(billingAttach).get(refAttachOpen!)!;
      assert.deepEqual(caseIdsOf(openAttachLink.opened_from), [caseAttach]);
      assert.deepEqual(caseIdsOf(openAttachLink.cited_by), []);
      const erpAttach = await expectSearch(hosted, cookie, { source: 'erp', item: 'INV-LINK-4' });
      assert.deepEqual(refs(erpAttach), [refAttached]);
      assert.deepEqual(caseIdsOf(erpAttach.cases), [caseAttach]);
      const attachedLink = linksByRef(erpAttach).get(refAttached!)!;
      assert.deepEqual(attachedLink.opened_from, [], 'an attached record is not an opening');
      assert.deepEqual(caseIdsOf(attachedLink.cited_by), [caseAttach]);

      // No results: the additive field is an empty aligned list.
      const none = await expectSearch(hosted, cookie, { q: 'NO-SUCH-LINK-XYZ' });
      assert.deepEqual(none.observations, []);
      assert.deepEqual(none.cases, []);
      assert.deepEqual(none.observation_case_links, []);

      // Cross-lab isolation: another lab's case and shared finding on the same
      // org, invoice and even a primary ref never appear in this lab's links.
      const foreignRef = refFor('e5200000', 1);
      const foreignSpec = linkSpec('billing', 901, 'INV-LINK-1', '2026-12-18T11:00:00.000Z');
      await insertObservation(pool, 'other-lab', foreignRef, foreignSpec, foreignSpec.receivedAt);
      const foreignCase = refFor('d5200000', 1);
      await pool.query(`
        INSERT INTO cases (lab_id, case_id, org_id, source, native_invoice_id, evidence_ref, owner, revision, status)
        VALUES ('other-lab',$1,'org-links','billing','INV-LINK-1',$2,'outsider',0,'open')`,
      [foreignCase, foreignRef]);
      await pool.query(`
        INSERT INTO case_changes (lab_id, principal_id, request_id, case_id, revision, change, snapshot, recorded_at)
        VALUES ('other-lab','outsider','links-foreign-case',$1,0,'{}'::jsonb,'{}'::jsonb,'2026-12-25T00:00:00.000Z')`,
      [foreignCase]);
      await seedSharedTurn(pool, {
        labId: 'other-lab', turnId: 'turn-links-foreign', kind: 'observe',
        createdAt: '2026-12-19T02:00:00.000Z',
        outputs: [sharedFinding('out-links-foreign', [foreignRef, refErp!], {
          org_id: 'org-links', source: 'erp', native_invoice_id: 'INV-LINK-1',
        })],
        observations: [observationFor(refErp!)],
      });
      const primaryAgain = await expectSearch(hosted, cookie, { source: 'erp', item: 'INV-LINK-1' });
      assert.deepEqual(refs(primaryAgain), [refErp], 'foreign lab observation with the same invoice is absent');
      assert.deepEqual(caseIdsOf(linksByRef(primaryAgain).get(refErp!)!.cited_by), [caseA, caseA2],
        'foreign lab case on the same subject is not linked');
      const primaryBillingAgain = await expectSearch(hosted, cookie, { source: 'billing', item: 'INV-LINK-1' });
      assert.equal(primaryBillingAgain.totals.observations.count, 5);
      assert.equal(JSON.stringify(primaryBillingAgain).includes(foreignCase), false);
      assert.equal(JSON.stringify(primaryBillingAgain.observation_case_links).includes(foreignRef), false);

      const otherProvider = new FixtureAuthKitProvider();
      const otherHosted = await createHostedApp({
        pool, provider: otherProvider, sessionSecret: SESSION_SECRET,
        redirectUri: REDIRECT_URI, labId: 'other-lab', seed: false, migrations: false,
      });
      try {
        const otherCookie = await signIn(otherHosted, otherProvider, {
          subject: 'zoltra-search-links-other', email: 'link.other@zoltra.test', email_verified: true,
          givenName: 'Other', familyName: 'Lab',
        });
        const other = await expectSearch(otherHosted, otherCookie, { item: 'INV-LINK-1' });
        assert.deepEqual(refs(other), [foreignRef]);
        assert.deepEqual(caseIdsOf(other.cases), [foreignCase]);
        const otherLinks = linksByRef(other).get(foreignRef!)!;
        assert.deepEqual(caseIdsOf(otherLinks.opened_from), [foreignCase]);
        assert.deepEqual(caseIdsOf(otherLinks.cited_by), [foreignCase]);
        const otherErp = await expectSearch(otherHosted, otherCookie, { source: 'erp', item: 'INV-LINK-1' });
        assert.deepEqual(otherErp.observations, []);
        assert.deepEqual(otherErp.observation_case_links, []);
      } finally {
        await otherHosted.close();
      }

      // Viewer reads keep the additive links; anonymous requests stay 401.
      const viewerSearch = await hosted.inject({
        method: 'GET', url: '/api/v1/search?source=erp&item=INV-LINK-1',
        headers: { cookie: viewerCookie },
      });
      assert.equal(viewerSearch.statusCode, 200, viewerSearch.body);
      assert.equal(viewerSearch.headers['cache-control'], 'no-store');
      const viewerBody = viewerSearch.json<SearchBody>();
      assert.deepEqual(caseIdsOf(linksByRef(viewerBody).get(refErp!)!.cited_by), [caseA, caseA2]);
      const anonymous = await hosted.inject({ method: 'GET', url: '/api/v1/search?item=INV-LINK-1' });
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });

      // Mixed cursor pages: links are computed only for visible observations,
      // while pagination, totals, buckets, pins, ordering and cases stay intact.
      const pageRef = (n: number) => refFor('e5300000', n);
      const pageBase = Date.UTC(2026, 10, 1, 0, 0, 0);
      for (let n = 1; n <= 52; n += 1) {
        const spec = linkSpec('linkpage', 700 + n, 'LINKPAGE-1',
          new Date(pageBase + n * 60_000).toISOString());
        await insertObservation(pool, HOSTED_LAB, pageRef(n), spec, spec.receivedAt);
      }
      const pageCase = refFor('d5300000', 1);
      const pageCaseSpec = linkSpec('linkpage', 701, 'LINKPAGE-1',
        new Date(pageBase + 60_000).toISOString());
      await insertCase(pool, HOSTED_LAB, pageCase, pageCaseSpec, pageRef(1), 'links-page-case',
        '2026-12-25T05:00:00.000Z');
      await seedSharedTurn(pool, {
        turnId: 'turn-links-page', kind: 'observe', createdAt: '2026-12-19T03:00:00.000Z',
        outputs: [sharedFinding('out-links-page', [pageRef(1), pageRef(52)], {
          org_id: 'org-links', source: 'linkpage', native_invoice_id: 'LINKPAGE-1',
        })],
        observations: [],
      });
      const page1 = await expectSearch(hosted, cookie, { source: 'linkpage' });
      const page1Links = linksByRef(page1);
      assert.equal(page1.observations.length, 50);
      assert.deepEqual(refs(page1), Array.from({ length: 50 }, (_, index) => pageRef(52 - index)));
      assert.ok(page1.next_cursor);
      assert.deepEqual(page1.totals.observations, { count: 52, exact: true });
      assert.deepEqual(page1.totals.cases, { count: 1, exact: true });
      assert.equal(page1.buckets?.observations.reduce((sum, bucket) => sum + bucket.count, 0), 52);
      assert.equal(page1.buckets?.cases.reduce((sum, bucket) => sum + bucket.count, 0), 1);
      assert.deepEqual(caseIdsOf(page1.cases), [pageCase]);
      assert.deepEqual(caseIdsOf(page1Links.get(pageRef(52))!.opened_from), []);
      assert.deepEqual(caseIdsOf(page1Links.get(pageRef(52))!.cited_by), [pageCase]);
      assert.deepEqual(caseIdsOf(page1Links.get(pageRef(3))!.opened_from), []);
      assert.deepEqual(caseIdsOf(page1Links.get(pageRef(3))!.cited_by), []);
      assert.equal(page1Links.has(pageRef(1)), false, 'links cover only visible page observations');

      const page2 = await expectSearch(hosted, cookie, {
        source: 'linkpage', cursor: page1.next_cursor!,
      });
      const page2Links = linksByRef(page2);
      assert.equal(page2.next_cursor, null);
      assert.equal(page2.pinned_at, page1.pinned_at);
      assert.deepEqual(page2.totals, page1.totals);
      assert.deepEqual(page2.buckets, page1.buckets);
      assert.deepEqual(page2.window, page1.window);
      assert.deepEqual(refs(page2), [pageRef(2), pageRef(1)]);
      assert.deepEqual(page2.cases, page1.cases);
      assert.equal(page2Links.has(pageRef(52)), false);
      assert.deepEqual(page2Links.get(pageRef(2)), { ref: pageRef(2), opened_from: [], cited_by: [] });
      assert.deepEqual(caseIdsOf(page2Links.get(pageRef(1))!.opened_from), [pageCase]);
      assert.deepEqual(caseIdsOf(page2Links.get(pageRef(1))!.cited_by), [pageCase]);
      const collected = [...refs(page1), ...refs(page2)];
      assert.equal(new Set(collected).size, 52, 'no repeated observations across pages');
      assert.deepEqual(collected, Array.from({ length: 52 }, (_, index) => pageRef(52 - index)));
    } finally {
      await hosted.close();
    }
  });
});
