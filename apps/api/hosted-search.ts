// Hosted scoped search query helpers and route.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { collectorNotices, type CollectorNotice } from '../../packages/contracts/v1.js';
import type { AnalystRecordCitation } from './hosted-analyst-facts.js';
import type { HostedAppOptions } from './hosted-constants.js';
import { fallbackMemberLabel } from './hosted-labels.js';
import { caseView, type CaseRow, type ObservationCaseLinkRows } from './hosted-read-models.js';
import { observeRow, simulatedSourceRecord, type ObserveJoinRow } from './hosted-records.js';
import type { SessionActor } from './identity-route.js';

// ---------- P16B scoped search over everything stored ----------
// Filters run in SQL before the page limit. Every response is scoped to the
// authenticated lab and pinned at a database timestamp, so later arrivals do
// not move or repeat a paged result. Items 5-8 of SERVER-REQUEST.md stay open.
const SEARCH_PAGE_SIZE = 50;
const SEARCH_COUNT_CAP = 1000;
const SEARCH_MAX_BUCKETS = 366;
const SEARCH_TIME_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const SEARCH_BUCKET_MINUTES = [1, 5, 15, 30, 60, 180, 360, 720, 1440, 10080, 43200, 129600, 525600];
const SEARCH_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_FIELD_SQL: Record<string, (alias: string) => string> = {
  org: (alias) => `${alias}.org_id`,
  source: (alias) => `${alias}.source`,
  item: (alias) => `${alias}.native_invoice_id`,
  native_id: (alias) => `${alias}.native_id`,
  ref: (alias) => `${alias}.ref::text`,
  operation: (alias) => `${alias}.record->>'operation'`,
  actor: (alias) => `${alias}.record->>'actor'`,
  actor_kind: (alias) => `${alias}.record->>'actor_kind'`,
  result: (alias) => `${alias}.record->>'result'`,
  acting_as: (alias) => `${alias}.record->>'acting_as'`,
  delegated_by: (alias) => `${alias}.record->>'delegated_by'`,
  record_kind: (alias) => `${alias}.record->>'record_kind'`,
  source_revision: (alias) => `${alias}.record->>'source_revision'`,
  occurred_at: (alias) => `${alias}.record->>'occurred_at'`,
  received_at: (alias) => `to_char(${alias}.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  v: (alias) => `${alias}.record->>'v'`,
};

class SearchInputError extends Error {
  constructor(readonly status: number, readonly code: string, readonly field?: string) {
    super(code);
  }
}

type SearchFilter = { field: string; value: string };
type SearchBy = 'received' | 'occurred';
type SearchScope = {
  q: string; org: string; source: string; item: string;
  only: SearchFilter[]; not: SearchFilter[];
  by: SearchBy; from: string | null; to: string | null; last: number | null;
};

type SearchCursor = {
  v: 1; lab: string; scope: string; pinned_at: string; from_at: string | null; t: string | null; ref: string;
};

type SearchObservationRow = ObserveJoinRow & { cursor_time: string | null };
type SearchTotal = { count: number; exact: boolean };
type SearchBucket = { from: string; to: string; count: number };
type SearchBuckets = { by: SearchBy; step_minutes: number; observations: SearchBucket[]; cases: SearchBucket[] };

function calendarInstant(parts: { y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number }): Date | null {
  if (parts.y < 1970 || parts.y > 9999) return null;
  const date = new Date(Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s, parts.ms));
  if (!Number.isFinite(date.valueOf())) return null;
  if (date.getUTCFullYear() !== parts.y || date.getUTCMonth() !== parts.mo - 1 || date.getUTCDate() !== parts.d ||
      date.getUTCHours() !== parts.h || date.getUTCMinutes() !== parts.mi || date.getUTCSeconds() !== parts.s ||
      date.getUTCMilliseconds() !== parts.ms) return null;
  return date;
}

function parseClientInstant(raw: string, field: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(raw.trim());
  if (!match) throw new SearchInputError(422, 'invalid_filter', field);
  const fraction = match[7] ?? '';
  const date = calendarInstant({
    y: Number(match[1]), mo: Number(match[2]), d: Number(match[3]),
    h: Number(match[4]), mi: Number(match[5]), s: Number(match[6]),
    ms: Number(fraction ? fraction.padEnd(3, '0') : '0'),
  });
  if (!date) throw new SearchInputError(422, 'invalid_filter', field);
  return date.toISOString();
}

function instantFloorMs(raw: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(raw);
  if (!match) throw new Error('invalid_instant');
  const whole = Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6]));
  return whole + Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
}

function instantHasSubMs(raw: string): boolean {
  const match = /\.(\d{4,6})Z$/.exec(raw);
  return match !== null && /[1-9]/.test(match[1]!);
}

function validDbInstant(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(raw);
  if (!match) return false;
  return calendarInstant({
    y: Number(match[1]), mo: Number(match[2]), d: Number(match[3]),
    h: Number(match[4]), mi: Number(match[5]), s: Number(match[6]), ms: 0,
  }) !== null;
}

function readScalar(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new SearchInputError(422, 'invalid_filter', key);
  return value;
}

function normalizeSearchField(rawField: string, listKey: 'only' | 'not'): string {
  if (!rawField || rawField.length > 80) throw new SearchInputError(422, 'invalid_filter', listKey);
  const field = rawField === 'org_id' ? 'org' : rawField === 'native_invoice_id' ? 'item' : rawField;
  if (field.startsWith('fact.')) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(field.slice(5))) throw new SearchInputError(422, 'invalid_filter', listKey);
    return field;
  }
  if (!Object.prototype.hasOwnProperty.call(SEARCH_FIELD_SQL, field)) {
    throw new SearchInputError(422, 'invalid_filter', listKey);
  }
  return field;
}

function parseFilterList(value: unknown, listKey: 'only' | 'not'): SearchFilter[] {
  if (value === undefined) return [];
  const entries = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
  if (!entries || entries.length > 50 || entries.some((entry) => typeof entry !== 'string')) {
    throw new SearchInputError(422, 'invalid_filter', listKey);
  }
  const filters: SearchFilter[] = [];
  for (const entry of entries as string[]) {
    if (entry.length > 512) throw new SearchInputError(422, 'invalid_filter', listKey);
    const at = entry.indexOf(':');
    if (at <= 0) throw new SearchInputError(422, 'invalid_filter', listKey);
    const field = normalizeSearchField(entry.slice(0, at), listKey);
    const filterValue = entry.slice(at + 1);
    if (filterValue.length > 200) throw new SearchInputError(422, 'invalid_filter', listKey);
    filters.push({ field, value: filterValue });
  }
  return filters;
}

function parseSearchScope(raw: Record<string, unknown>): SearchScope {
  const qRaw = readScalar(raw, 'q');
  const q = qRaw === undefined ? '' : qRaw.trim();
  if (q.length > 256) throw new SearchInputError(422, 'invalid_filter', 'q');
  const orgDirect = readScalar(raw, 'org');
  const orgLegacy = readScalar(raw, 'org_id');
  if (orgDirect !== undefined && orgLegacy !== undefined && orgDirect.trim() !== orgLegacy.trim()) {
    throw new SearchInputError(422, 'invalid_filter', 'org');
  }
  const org = (orgDirect ?? orgLegacy ?? '').trim();
  if (org.length > 200) throw new SearchInputError(422, 'invalid_filter', 'org');
  const sourceRaw = readScalar(raw, 'source');
  const source = sourceRaw === undefined ? '' : sourceRaw.trim();
  if (source.length > 200) throw new SearchInputError(422, 'invalid_filter', 'source');
  const itemDirect = readScalar(raw, 'item');
  const itemLegacy = readScalar(raw, 'native_invoice_id');
  if (itemDirect !== undefined && itemLegacy !== undefined && itemDirect.trim() !== itemLegacy.trim()) {
    throw new SearchInputError(422, 'invalid_filter', 'item');
  }
  const item = (itemDirect ?? itemLegacy ?? '').trim();
  if (item.length > 200) throw new SearchInputError(422, 'invalid_filter', 'item');
  const byRaw = readScalar(raw, 'by');
  const by = byRaw === undefined ? 'received' : byRaw.trim();
  if (by !== 'received' && by !== 'occurred') throw new SearchInputError(422, 'invalid_filter', 'by');
  const fromRaw = readScalar(raw, 'from');
  const toRaw = readScalar(raw, 'to');
  const from = fromRaw === undefined || fromRaw.trim() === '' ? null : parseClientInstant(fromRaw, 'from');
  const to = toRaw === undefined || toRaw.trim() === '' ? null : parseClientInstant(toRaw, 'to');
  const lastRaw = readScalar(raw, 'last');
  let last: number | null = null;
  if (lastRaw !== undefined && lastRaw.trim() !== '') {
    const text = lastRaw.trim();
    if (!/^\d{1,7}$/.test(text)) throw new SearchInputError(422, 'invalid_filter', 'last');
    const minutes = Number(text);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 5256000) {
      throw new SearchInputError(422, 'invalid_filter', 'last');
    }
    last = minutes;
  }
  if (last !== null && (from !== null || to !== null)) throw new SearchInputError(422, 'invalid_filter', 'last');
  return {
    q, org, source, item,
    only: parseFilterList(raw.only, 'only'),
    not: parseFilterList(raw.not, 'not'),
    by, from, to, last,
  };
}

function parseBucketParam(raw: Record<string, unknown>): number | null {
  const value = readScalar(raw, 'bucket');
  if (value === undefined || value.trim() === '') return null;
  const text = value.trim();
  if (!/^\d{1,7}$/.test(text)) throw new SearchInputError(422, 'invalid_filter', 'bucket');
  const minutes = Number(text);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 5256000) {
    throw new SearchInputError(422, 'invalid_filter', 'bucket');
  }
  return minutes;
}

function parseCursorRaw(raw: Record<string, unknown>): string | null {
  const value = raw.cursor;
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value) throw new SearchInputError(400, 'invalid_cursor');
  return value;
}

function parsePinRaw(raw: Record<string, unknown>): string | null {
  const value = readScalar(raw, 'pin');
  if (value === undefined || value.trim() === '') return null;
  const text = value.trim();
  if (!validDbInstant(text)) throw new SearchInputError(422, 'invalid_filter', 'pin');
  return text;
}

function canonicalFilters(filters: SearchFilter[]): Array<[string, string]> {
  const seen = new Set<string>();
  const entries: Array<[string, string]> = [];
  for (const { field, value } of filters) {
    const key = `${field}\u0000${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push([field, value]);
  }
  return entries.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1));
}

function searchScopeHash(scope: SearchScope): string {
  const canonical = { ...scope, only: canonicalFilters(scope.only), not: canonicalFilters(scope.not) };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url').slice(0, 32);
}

type SearchSourceState = 'fresh' | 'stale' | 'unknown' | 'unavailable';
type SearchWorkerResult = 'ok' | 'error';
type SearchSourceFreshnessEntry = {
  source: string; collected: boolean; state: SearchSourceState;
  source_read_at: string | null; stale: boolean;
  last_event_at: string | null; last_attempt_at: string | null; last_error: string | null;
  last_failure_at: string | null; last_failure_reason: string | null;
  collector_notices: CollectorNotice[];
};
export type SearchDefenderCitation = {
  source: 'zoltra'; defender_id: string; defender_label: 'Lab defender';
  turn_id: string; output_id: string | null; recorded_at: string | null;
};
export type SearchAnalystCitation = AnalystRecordCitation & { authored_by_label: string };
export type SearchCitation = SearchDefenderCitation | SearchAnalystCitation;
export type SearchRawCitation = SearchDefenderCitation | AnalystRecordCitation;
export type SearchCaseLink = {
  case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
  scope: { org_id: string; source: string; native_invoice_id: string };
  evidence_refs: string[]; outstanding_action_ids: string[]; opened_at: string;
  owner_display_name: string; simulated: boolean | null;
};
export type SearchLinkedCase = SearchCaseLink & { citations: SearchCitation[] };
export type SearchObservationCaseLinks = {
  ref: string; opened_from: SearchCaseLink[]; cited_by: SearchLinkedCase[];
};
type SearchWorkerFreshness = {
  last_run_at: string | null; last_result: SearchWorkerResult | null;
};
type SearchSourceFreshness = {
  checked_at: string; stale_after_seconds: number;
  worker: SearchWorkerFreshness; sources: SearchSourceFreshnessEntry[];
};

// Source freshness for the signed-in lab. state/stale keep the existing policy
// and are based only on the last confirmed successful source read
// (POST /api/v1/lab/source-reads after the source stream syncs, including an
// empty stream). Defender completion (p06_source_cursors.updated_at) and
// observation arrival are not source-read proof. Additive facts stay separate:
// last_event_at is the newest stored observation arrival for the source;
// last_attempt_at is the newest stored successful read or reported failed
// connector attempt, and last_error is only the closed safe reason code from
// that failed attempt when it is newer than the last successful read.
// last_failure_at and last_failure_reason always carry the source's latest
// stored failure row (time and closed safe reason code) even after a later
// successful read clears last_error, so a recovered source's latest outage
// remains visible; both are null when no failure row is stored for this lab and
// source. collector_notices carries the bounded notices persisted with the last
// confirmed read (normalized to the closed enum), so a quiet source whose
// collector log was partial or unavailable stays distinct from genuine no
// activity; it is an empty list when no notices were stored. worker carries the
// stored hosted worker tick record (last_run_at / last_result), or nulls when
// none is stored. Missing records stay null rather than being inferred. Sources named
// only by the request are kept so an empty result can be told apart from a
// source the lab does not collect.
async function searchSourceFreshness(
  pool: Pool, labId: string, scope: SearchScope, nowIso: string, staleAfterSeconds: number,
): Promise<SearchSourceFreshness> {
  const cursors = await pool.query<{ source: string }>(
    'SELECT source FROM p06_source_cursors WHERE lab_id=$1', [labId]);
  const scopes = await pool.query<{ source: string }>(
    'SELECT DISTINCT source FROM connector_scopes WHERE lab_id=$1', [labId]);
  const observed = await pool.query<{ source: string; last_event_at: Date }>(
    'SELECT source, MAX(received_at) AS last_event_at FROM observations WHERE lab_id=$1 GROUP BY source',
    [labId]);
  const reads = await pool.query<{
    source: string; read_at: Date | null; last_attempt_at: Date | null; last_error: string | null;
    last_failure_at: Date | null; last_failure_reason: string | null; notices: unknown;
  }>(`
    SELECT COALESCE(r.source, f.source) AS source,
           r.read_at,
           r.notices,
           CASE
             WHEN r.read_at IS NULL THEN f.attempted_at
             WHEN f.attempted_at IS NULL THEN r.read_at
             ELSE GREATEST(r.read_at, f.attempted_at)
           END AS last_attempt_at,
           CASE
             WHEN f.attempted_at IS NOT NULL AND (r.read_at IS NULL OR f.attempted_at > r.read_at)
             THEN f.reason ELSE NULL
           END AS last_error,
           f.attempted_at AS last_failure_at,
           f.reason AS last_failure_reason
    FROM (SELECT source, read_at, notices FROM hosted_source_reads WHERE lab_id=$1) r
    FULL OUTER JOIN (SELECT source, attempted_at, reason FROM hosted_source_failures WHERE lab_id=$1) f
      ON r.source = f.source`, [labId]);
  const workerRow = (await pool.query<{ last_run_at: Date; last_result: SearchWorkerResult }>(
    'SELECT last_run_at, last_result FROM hosted_worker_runs WHERE lab_id=$1', [labId])).rows[0];
  const worker: SearchWorkerFreshness = workerRow
    ? { last_run_at: workerRow.last_run_at.toISOString(), last_result: workerRow.last_result }
    : { last_run_at: null, last_result: null };
  const confirmed = new Map(reads.rows.map((row) => [row.source, row]));
  const events = new Map(observed.rows.map((row) => [row.source, row.last_event_at]));
  const known = new Set<string>();
  for (const row of cursors.rows) known.add(row.source);
  for (const row of scopes.rows) known.add(row.source);
  for (const row of observed.rows) known.add(row.source);
  for (const row of reads.rows) known.add(row.source);
  const requested = new Set<string>();
  if (scope.source) requested.add(scope.source);
  for (const filter of [...scope.only, ...scope.not]) {
    if (filter.field === 'source' && filter.value) requested.add(filter.value);
  }
  const sources = [...new Set<string>([...known, ...requested])]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((source): SearchSourceFreshnessEntry => {
      if (!known.has(source)) {
        return {
          source, collected: false, state: 'unavailable', source_read_at: null, stale: false,
          last_event_at: null, last_attempt_at: null, last_error: null,
          last_failure_at: null, last_failure_reason: null, collector_notices: [],
        };
      }
      const read = confirmed.get(source);
      const readAt = read?.read_at ?? null;
      const lastEventAt = events.get(source)?.toISOString() ?? null;
      const lastAttemptAt = read?.last_attempt_at?.toISOString() ?? null;
      const lastError = read?.last_error ?? null;
      const lastFailureAt = read?.last_failure_at?.toISOString() ?? null;
      const lastFailureReason = read?.last_failure_reason ?? null;
      const notices = collectorNotices(read?.notices);
      if (!readAt) {
        return {
          source, collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: lastEventAt, last_attempt_at: lastAttemptAt, last_error: lastError,
          last_failure_at: lastFailureAt, last_failure_reason: lastFailureReason,
          collector_notices: notices,
        };
      }
      const sourceReadAt = readAt.toISOString();
      const stale = Date.parse(nowIso) - Date.parse(sourceReadAt) > staleAfterSeconds * 1000;
      return {
        source, collected: true, state: stale ? 'stale' : 'fresh',
        source_read_at: sourceReadAt, stale,
        last_event_at: lastEventAt, last_attempt_at: lastAttemptAt, last_error: lastError,
        last_failure_at: lastFailureAt, last_failure_reason: lastFailureReason,
        collector_notices: notices,
      };
    });
  return { checked_at: nowIso, stale_after_seconds: staleAfterSeconds, worker, sources };
}

const SEARCH_CURSOR_PREFIX = 'v1';
const SEARCH_CURSOR_DOMAIN = 'ares-search-cursor-v1';

function searchCursorMac(secret: string, body: string): Buffer {
  return createHmac('sha256', secret).update(`${SEARCH_CURSOR_DOMAIN}.${body}`).digest();
}

function encodeSearchCursor(cursor: SearchCursor, secret: string): string {
  const body = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  return `${SEARCH_CURSOR_PREFIX}.${body}.${searchCursorMac(secret, body).toString('base64url')}`;
}

function decodeSearchCursor(value: string, secret: string): SearchCursor | null {
  if (!value || value.length > 1000) return null;
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== SEARCH_CURSOR_PREFIX) return null;
  const body = parts[1]!;
  const supplied = parts[2]!;
  if (!body || !supplied || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(supplied)) return null;
  const expected = searchCursorMac(secret, body);
  let actual: Buffer;
  try { actual = Buffer.from(supplied, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<SearchCursor>;
    if (parsed.v !== 1 || typeof parsed.lab !== 'string' || !parsed.lab || parsed.lab.length > 200 ||
        typeof parsed.scope !== 'string' || !parsed.scope || parsed.scope.length > 128 ||
        typeof parsed.pinned_at !== 'string' || !validDbInstant(parsed.pinned_at) ||
        (parsed.from_at !== null && (typeof parsed.from_at !== 'string' || !validDbInstant(parsed.from_at))) ||
        (parsed.t !== null && (typeof parsed.t !== 'string' || !validDbInstant(parsed.t))) ||
        typeof parsed.ref !== 'string' || !SEARCH_UUID.test(parsed.ref)) return null;
    return parsed as SearchCursor;
  } catch { return null; }
}

class SqlParams {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function searchLike(q: string): string {
  return `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function searchTimeSql(alias: string, by: SearchBy): string {
  return by === 'occurred' ? `(${alias}.record->>'occurred_at')::timestamptz` : `${alias}.received_at`;
}

function searchFieldSql(field: string, alias: string): string {
  if (field.startsWith('fact.')) return `${alias}.record->'facts'->>'${field.slice(5)}'`;
  return SEARCH_FIELD_SQL[field]!(alias);
}

function groupedFilterSql(alias: string, filters: SearchFilter[], params: SqlParams, negate: boolean): string[] {
  const grouped = new Map<string, string[]>();
  for (const { field, value } of filters) {
    const values = grouped.get(field) ?? [];
    if (!values.includes(value)) values.push(value);
    grouped.set(field, values);
  }
  return [...grouped].map(([field, values]) => {
    const match = `COALESCE(${searchFieldSql(field, alias)}, '') = ANY(${params.add(values)}::text[])`;
    return negate ? `NOT (${match})` : match;
  });
}

type SearchWhereOptions = {
  pinnedAt?: string; newerThan?: string;
  fromAt: string | null; toAt: string | null;
  caseAlias?: string;
};

function searchWhere(
  alias: string, lab: string, scope: SearchScope, params: SqlParams, options: SearchWhereOptions,
): string[] {
  const where: string[] = [`${alias}.lab_id = ${params.add(lab)}`];
  if (options.pinnedAt !== undefined) {
    where.push(`${alias}.received_at <= ${params.add(options.pinnedAt)}::timestamptz`);
  }
  if (options.newerThan !== undefined) {
    where.push(`${alias}.received_at > ${params.add(options.newerThan)}::timestamptz`);
  }
  if (scope.q) {
    const like = params.add(searchLike(scope.q));
    const clauses = [
      `${alias}.native_id ILIKE ${like}`,
      `${alias}.native_invoice_id ILIKE ${like}`,
      `${alias}.record::text ILIKE ${like}`,
    ];
    if (options.caseAlias) {
      const exact = params.add(scope.q);
      clauses.push(`${options.caseAlias}.case_id::text = ${exact}`);
      clauses.push(`${options.caseAlias}.case_id::text ILIKE ${like}`);
    }
    where.push(`(${clauses.join(' OR ')})`);
  }
  if (scope.org) where.push(`${alias}.org_id = ${params.add(scope.org)}`);
  if (scope.source) where.push(`${alias}.source = ${params.add(scope.source)}`);
  if (scope.item) where.push(`${alias}.native_invoice_id = ${params.add(scope.item)}`);
  const time = searchTimeSql(alias, scope.by);
  if (options.fromAt !== null) where.push(`${time} >= ${params.add(options.fromAt)}::timestamptz`);
  if (options.toAt !== null) where.push(`${time} < ${params.add(options.toAt)}::timestamptz`);
  if (scope.only.length) where.push(...groupedFilterSql(alias, scope.only, params, false));
  if (scope.not.length) where.push(...groupedFilterSql(alias, scope.not, params, true));
  return where;
}

// One row per matching case for search lists, totals, bounds and buckets.
// A case's evidence is its immutable original evidence_ref plus every exact
// record attached to it in this lab's case_changes audit trail. Filters,
// time window and pinned/newer scope apply to one observation row at a time.
// For pinned case queries, attached evidence is eligible only when the attach
// audit row was recorded at or before pinnedAt, matching the observation
// boundary so a later attachment cannot change pinned case results, totals or
// bars. Newer case counts omit that attachment cutoff to keep the established
// arrival-based newer-observation contract. The representative matching
// observation is the latest chosen time (tie: ref DESC), so a case matching
// several evidence records still counts once.
function searchCaseFromSql(
  timeSql: string, where: string[], params: SqlParams, attachmentBefore?: string,
): string {
  const attachBound = attachmentBefore === undefined
    ? ''
    : ` AND h.recorded_at <= ${params.add(attachmentBefore)}::timestamptz`;
  return `FROM cases c
    JOIN LATERAL (
      SELECT o.ref, o.received_at, o.record
      FROM (
        SELECT c.evidence_ref AS ref
        UNION
        SELECT CASE
                 WHEN h.change->'input'->>'evidence_ref'
                      ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN (h.change->'input'->>'evidence_ref')::uuid
               END AS ref
        FROM case_changes h
        WHERE h.lab_id = c.lab_id AND h.case_id = c.case_id
          AND h.change->'input'->>'kind' = 'attach'${attachBound}
      ) evidence
      JOIN observations o ON o.lab_id = c.lab_id AND o.ref = evidence.ref
      WHERE ${where.join(' AND ')}
      ORDER BY ${timeSql} DESC NULLS LAST, o.ref::text DESC
      LIMIT 1
    ) o ON true`;
}

function searchCursorWhere(alias: string, by: SearchBy, cursor: SearchCursor, params: SqlParams): string {
  const time = searchTimeSql(alias, by);
  if (cursor.t === null) return `(${time} IS NULL AND ${alias}.ref::text < ${params.add(cursor.ref)})`;
  const t = params.add(cursor.t);
  const ref = params.add(cursor.ref);
  return `(${time} < ${t}::timestamptz OR (${time} = ${t}::timestamptz AND ${alias}.ref::text < ${ref}) OR ${time} IS NULL)`;
}

async function resolveSearchPinned(
  pool: Pool, scope: SearchScope, pin: string | null,
): Promise<{ pinnedAt: string; windowFrom: string | null }> {
  const seconds = scope.last === null ? null : scope.last * 60;
  if (pin === null) {
    const { rows: [row] } = await pool.query<{ pinned_at: string; window_from: string | null }>(`
      SELECT to_char(t AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS pinned_at,
             CASE WHEN $1::double precision IS NULL THEN NULL
                  ELSE to_char((t - make_interval(secs => $1::double precision)) AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) END AS window_from
      FROM (SELECT clock_timestamp() AS t) pinned`, [seconds]);
    return { pinnedAt: row!.pinned_at, windowFrom: row!.window_from };
  }
  const { rows: [row] } = await pool.query<{ pinned_at: string; window_from: string | null }>(`
    SELECT to_char($1::timestamptz AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS pinned_at,
           CASE WHEN $2::double precision IS NULL THEN NULL
                ELSE to_char(($1::timestamptz - make_interval(secs => $2::double precision)) AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) END AS window_from`,
  [pin, seconds]);
  return { pinnedAt: row!.pinned_at, windowFrom: row!.window_from };
}

async function resolveSearchRollingWindow(
  pool: Pool, last: number, by: SearchBy,
): Promise<{ fromAt: string; toAt: string | null }> {
  const seconds = last * 60;
  const { rows: [row] } = await pool.query<{ now_at: string; window_from: string }>(`
    SELECT to_char(t AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS now_at,
           to_char((t - make_interval(secs => $1::double precision)) AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS window_from
    FROM (SELECT clock_timestamp() AS t) rolling`, [seconds]);
  return { fromAt: row!.window_from, toAt: by === 'occurred' ? row!.now_at : null };
}

async function cappedCount(pool: Pool, fromSql: string, where: string[], params: SqlParams): Promise<SearchTotal> {
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: [row] } = await pool.query<{ n: string }>(`
    SELECT count(*)::text AS n FROM (
      SELECT 1 ${fromSql} ${filter} LIMIT ${SEARCH_COUNT_CAP + 1}
    ) counted`, params.values);
  const count = Number(row?.n ?? 0);
  if (!Number.isFinite(count)) throw new Error('search_count_failed');
  return count > SEARCH_COUNT_CAP ? { count: SEARCH_COUNT_CAP, exact: false } : { count, exact: true };
}

async function searchBounds(
  pool: Pool, fromSql: string, timeSql: string, where: string[], params: SqlParams,
): Promise<{ low: number | null; high: number | null }> {
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: [row] } = await pool.query<{ low: string | null; high: string | null }>(`
    SELECT floor(extract(epoch from min(${timeSql})) * 1000)::bigint::text AS low,
           floor(extract(epoch from max(${timeSql})) * 1000)::bigint::text AS high
    ${fromSql} ${filter}`, params.values);
  return {
    low: row?.low === null || row?.low === undefined ? null : Number(row.low),
    high: row?.high === null || row?.high === undefined ? null : Number(row.high),
  };
}

async function searchBucketCounts(
  pool: Pool, fromSql: string, timeSql: string, where: string[], params: SqlParams, stepMs: number,
): Promise<Array<{ index: number; count: number }>> {
  const step = params.add(stepMs);
  const filters = [...where, `${timeSql} IS NOT NULL`].join(' AND ');
  const { rows } = await pool.query<{ idx: string; n: string }>(`
    SELECT floor(extract(epoch from ${timeSql}) * 1000 / ${step}::numeric)::bigint::text AS idx,
           count(*)::text AS n
    ${fromSql}
    WHERE ${filters}
    GROUP BY 1`, params.values);
  return rows.map((row) => ({ index: Number(row.idx), count: Number(row.n) }));
}

function chooseBucketMinutes(lowMs: number, highMs: number, requested: number | null): number {
  if (requested !== null) return requested;
  const minuteMs = 60_000;
  const found = SEARCH_BUCKET_MINUTES.find((minutes) =>
    Math.floor(highMs / (minutes * minuteMs)) - Math.floor(lowMs / (minutes * minuteMs)) < 30);
  if (found) return found;
  return Math.max(1, Math.ceil((highMs - lowMs + 1) / 29 / minuteMs));
}

function fillBuckets(
  buckets: SearchBucket[], firstIndex: number, rows: Array<{ index: number; count: number }>,
) {
  for (const row of rows) {
    const target = buckets[row.index - firstIndex];
    if (target) target.count = row.count;
  }
}

export type HostedSearchDeps = {
  options: HostedAppOptions;
  requireActor: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionActor | null>;
  hostedNow: () => string;
  freshness: { stale_after_seconds: number };
  observationCaseLinkRows: (lab: string, refs: string[]) => Promise<Map<string, ObservationCaseLinkRows>>;
  labelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, string>>;
};

export function registerHostedSearchRoute(app: FastifyInstance, deps: HostedSearchDeps) {
  const { options, requireActor, hostedNow, freshness, observationCaseLinkRows, labelsFor } = deps;

  app.get('/api/v1/search', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    try {
      const rawQuery = req.query as Record<string, unknown>;
      const scope = parseSearchScope(rawQuery);
      const scopeHash = searchScopeHash(scope);
      const bucketParam = parseBucketParam(rawQuery);
      const cursorRaw = parseCursorRaw(rawQuery);
      let pinRaw = parsePinRaw(rawQuery);
      let cursor: SearchCursor | null = null;
      if (cursorRaw !== null) {
        cursor = decodeSearchCursor(cursorRaw, options.sessionSecret);
        if (!cursor || cursor.lab !== actor.labId) throw new SearchInputError(400, 'invalid_cursor');
        if (cursor.scope !== scopeHash) throw new SearchInputError(400, 'cursor_scope_mismatch');
        if ((scope.last !== null) !== (cursor.from_at !== null)) throw new SearchInputError(400, 'invalid_cursor');
        if (pinRaw !== null && pinRaw !== cursor.pinned_at) throw new SearchInputError(400, 'invalid_cursor');
        pinRaw = cursor.pinned_at;
      }
      let pinnedAt: string;
      let fromAt: string | null;
      if (cursor) {
        pinnedAt = cursor.pinned_at;
        fromAt = scope.last !== null ? cursor.from_at : scope.from;
      } else {
        const resolved = await resolveSearchPinned(options.pool, scope, pinRaw);
        pinnedAt = resolved.pinnedAt;
        fromAt = scope.last !== null ? resolved.windowFrom : scope.from;
      }
      if (scope.last !== null && fromAt === null) throw new SearchInputError(400, 'invalid_cursor');
      const toAt = scope.last !== null ? (scope.by === 'occurred' ? pinnedAt : null) : scope.to;
      const newerWindow = scope.last === null
        ? { fromAt, toAt }
        : await resolveSearchRollingWindow(options.pool, scope.last, scope.by);
      const timeSql = searchTimeSql('o', scope.by);

      const listParams = new SqlParams();
      const listWhere = searchWhere('o', actor.labId, scope, listParams, { pinnedAt, fromAt, toAt });
      if (cursor) listWhere.push(searchCursorWhere('o', scope.by, cursor, listParams));
      const { rows: listRows } = await options.pool.query<SearchObservationRow>(`
        SELECT o.ref::text AS ref, o.record, o.received_at, o.org_id, o.source, o.native_invoice_id,
               to_char(${timeSql} AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS cursor_time
        FROM observations o
        WHERE ${listWhere.join(' AND ')}
        ORDER BY ${timeSql} DESC NULLS LAST, o.ref::text DESC
        LIMIT ${SEARCH_PAGE_SIZE + 1}`, listParams.values);
      const hasMore = listRows.length > SEARCH_PAGE_SIZE;
      const pageRows = hasMore ? listRows.slice(0, SEARCH_PAGE_SIZE) : listRows;
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && lastRow
        ? encodeSearchCursor({
            v: 1, lab: actor.labId, scope: scopeHash, pinned_at: pinnedAt,
            from_at: scope.last !== null ? fromAt : null,
            t: lastRow.cursor_time, ref: lastRow.ref,
          }, options.sessionSecret)
        : null;

      const totalParams = new SqlParams();
      const totalWhere = searchWhere('o', actor.labId, scope, totalParams, { pinnedAt, fromAt, toAt });
      const totalsObservations = await cappedCount(options.pool, 'FROM observations o', totalWhere, totalParams);

      const newerParams = new SqlParams();
      const newerWhere = searchWhere('o', actor.labId, scope, newerParams, {
        newerThan: pinnedAt, fromAt: newerWindow.fromAt, toAt: newerWindow.toAt,
      });
      const newerObservations = await cappedCount(options.pool, 'FROM observations o', newerWhere, newerParams);

      const caseListParams = new SqlParams();
      const caseListWhere = searchWhere('o', actor.labId, scope, caseListParams, {
        pinnedAt, fromAt, toAt, caseAlias: 'c',
      });
      const caseListFrom = searchCaseFromSql(timeSql, caseListWhere, caseListParams, pinnedAt);
      const { rows: caseListRows } = await options.pool.query<CaseRow>(`
        SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
               c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
               src.record AS source_record,
               COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                         FROM case_changes h
                         WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                           AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
               COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                         WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
        ${caseListFrom}
        LEFT JOIN observations src ON src.lab_id=c.lab_id AND src.ref=c.evidence_ref
        ORDER BY ${timeSql} DESC NULLS LAST, o.ref::text DESC, c.case_id::text DESC
        LIMIT ${SEARCH_PAGE_SIZE}`, caseListParams.values);

      const caseTotalParams = new SqlParams();
      const caseTotalWhere = searchWhere('o', actor.labId, scope, caseTotalParams, {
        pinnedAt, fromAt, toAt, caseAlias: 'c',
      });
      const caseTotalFrom = searchCaseFromSql(timeSql, caseTotalWhere, caseTotalParams, pinnedAt);
      const totalsCases = await cappedCount(options.pool, caseTotalFrom, [], caseTotalParams);

      const caseNewerParams = new SqlParams();
      const caseNewerWhere = searchWhere('o', actor.labId, scope, caseNewerParams, {
        newerThan: pinnedAt, fromAt: newerWindow.fromAt, toAt: newerWindow.toAt, caseAlias: 'c',
      });
      const caseNewerFrom = searchCaseFromSql(timeSql, caseNewerWhere, caseNewerParams);
      const newerCases = await cappedCount(options.pool, caseNewerFrom, [], caseNewerParams);

      let buckets: SearchBuckets | null = null;
      if (totalsObservations.count > 0 || totalsCases.count > 0) {
        const spans: Array<{ low: number | null; high: number | null }> = [];
        if (totalsObservations.count > 0) {
          const boundsParams = new SqlParams();
          const boundsWhere = searchWhere('o', actor.labId, scope, boundsParams, { pinnedAt, fromAt, toAt });
          spans.push(await searchBounds(options.pool, 'FROM observations o', timeSql, boundsWhere, boundsParams));
        }
        if (totalsCases.count > 0) {
          const boundsParams = new SqlParams();
          const boundsWhere = searchWhere('o', actor.labId, scope, boundsParams, {
            pinnedAt, fromAt, toAt, caseAlias: 'c',
          });
          const boundsFrom = searchCaseFromSql(timeSql, boundsWhere, boundsParams, pinnedAt);
          spans.push(await searchBounds(options.pool, boundsFrom, timeSql, [], boundsParams));
        }
        let dataLow: number | null = null;
        let dataHigh: number | null = null;
        for (const span of spans) {
          if (span.low !== null) dataLow = dataLow === null ? span.low : Math.min(dataLow, span.low);
          if (span.high !== null) dataHigh = dataHigh === null ? span.high : Math.max(dataHigh, span.high);
        }
        const lowMs = fromAt !== null ? instantFloorMs(fromAt) : dataLow;
        const highMs = toAt !== null
          ? instantFloorMs(toAt) - (instantHasSubMs(toAt) ? 0 : 1)
          : dataHigh;
        if (lowMs !== null && highMs !== null && Number.isFinite(lowMs) && Number.isFinite(highMs) && highMs >= lowMs) {
          const stepMinutes = chooseBucketMinutes(lowMs, highMs, bucketParam);
          const stepMs = stepMinutes * 60_000;
          const firstIndex = Math.floor(lowMs / stepMs);
          const lastIndex = Math.floor(highMs / stepMs);
          const sliceCount = lastIndex - firstIndex + 1;
          if (sliceCount > SEARCH_MAX_BUCKETS) {
            if (bucketParam !== null) throw new SearchInputError(422, 'invalid_filter', 'bucket');
            throw new Error('search_bucket_overflow');
          }
          if (sliceCount > 0) {
            const build = () => Array.from({ length: sliceCount }, (_, index) => ({
              from: new Date((firstIndex + index) * stepMs).toISOString(),
              to: new Date((firstIndex + index + 1) * stepMs).toISOString(),
              count: 0,
            }));
            const observationBuckets = build();
            const caseBuckets = build();
            if (totalsObservations.count > 0) {
              const bucketParams = new SqlParams();
              const bucketWhere = searchWhere('o', actor.labId, scope, bucketParams, { pinnedAt, fromAt, toAt });
              const rows = await searchBucketCounts(
                options.pool, 'FROM observations o', timeSql, bucketWhere, bucketParams, stepMs);
              fillBuckets(observationBuckets, firstIndex, rows);
            }
            if (totalsCases.count > 0) {
              const bucketParams = new SqlParams();
              const bucketWhere = searchWhere('o', actor.labId, scope, bucketParams, {
                pinnedAt, fromAt, toAt, caseAlias: 'c',
              });
              const bucketFrom = searchCaseFromSql(timeSql, bucketWhere, bucketParams, pinnedAt);
              const rows = await searchBucketCounts(
                options.pool, bucketFrom, timeSql, [], bucketParams, stepMs);
              fillBuckets(caseBuckets, firstIndex, rows);
            }
            buckets = {
              by: scope.by, step_minutes: stepMinutes,
              observations: observationBuckets, cases: caseBuckets,
            };
          }
        }
      }

      const sourceFreshness = await searchSourceFreshness(
        options.pool, actor.labId, scope, hostedNow(), freshness.stale_after_seconds);
      const observationLinks = await observationCaseLinkRows(
        actor.labId, pageRows.map((row) => row.ref));
      const labelOwners = [...new Set([
        ...caseListRows.map((row) => row.owner),
        ...[...observationLinks.values()].flatMap((entry) => [
          ...entry.opened_from.map((row) => row.owner),
          ...entry.cited_by.flatMap((citedEntry) => [
            citedEntry.row.owner,
            ...citedEntry.citations.flatMap((citation) =>
              citation.source === 'analyst' ? [citation.authored_by] : []),
          ]),
        ]),
      ])];
      const allLabels = await labelsFor(actor.labId, labelOwners);
      const labels: Record<string, string> = {};
      for (const row of caseListRows) {
        labels[row.owner] = allLabels[row.owner] ?? fallbackMemberLabel(row.owner);
      }
      const linkView = (row: CaseRow): SearchCaseLink => ({
        ...caseView(row),
        owner_display_name: allLabels[row.owner] ?? fallbackMemberLabel(row.owner),
        simulated: simulatedSourceRecord(row.source_record),
      });
      const citedView = (entry: {
        row: CaseRow; citations: SearchRawCitation[];
      }): SearchLinkedCase => ({
        ...linkView(entry.row),
        citations: entry.citations.map((citation): SearchCitation => citation.source === 'analyst'
          ? {
              ...citation,
              authored_by_label: allLabels[citation.authored_by]
                ?? fallbackMemberLabel(citation.authored_by),
            }
          : citation),
      });
      const observationCaseLinks: SearchObservationCaseLinks[] = pageRows.map((row) => {
        const entry = observationLinks.get(row.ref);
        return {
          ref: row.ref,
          opened_from: (entry?.opened_from ?? []).map(linkView),
          cited_by: (entry?.cited_by ?? []).map(citedView),
        };
      });
      return reply.header('Cache-Control', 'no-store').send({
        v: '1.0', lab_id: actor.labId,
        query: { q: scope.q, org_id: scope.org, source: scope.source, native_invoice_id: scope.item },
        filters: {
          q: scope.q, org: scope.org, source: scope.source, item: scope.item,
          only: canonicalFilters(scope.only).map(([field, value]) => `${field}:${value}`),
          not: canonicalFilters(scope.not).map(([field, value]) => `${field}:${value}`),
          by: scope.by, from: scope.from, to: scope.to, last: scope.last,
        },
        pinned_at: pinnedAt, window: { from: fromAt, to: toAt },
        page_size: SEARCH_PAGE_SIZE, next_cursor: nextCursor,
        source_freshness: sourceFreshness,
        totals: {
          observations: totalsObservations, cases: totalsCases,
          newer: newerObservations, newer_cases: newerCases,
        },
        count_cap: SEARCH_COUNT_CAP, buckets,
        observations: pageRows.map((row) => observeRow(row)),
        cases: caseListRows.map((row) => linkView(row)),
        observation_case_links: observationCaseLinks,
        highlights: pageRows.slice(0, 5).map((row) => ({ kind: 'observation', id: row.ref, label: row.native_invoice_id })),
        labels,
      });
    } catch (error) {
      if (error instanceof SearchInputError) {
        const body: Record<string, string> = { error: error.code };
        if (error.field) body.field = error.field;
        return reply.code(error.status).header('Cache-Control', 'no-store').send(body);
      }
      return reply.code(500).header('Cache-Control', 'no-store').send({ error: 'search_unavailable' });
    }
  });

}
