// Deployed native lab source readers. Each reader uses the source's supported
// read interface (ERPNext REST with its site token, Zammad REST with the
// support token, P04 Postgres and OpenRig's SQLite queue database read-only,
// and the P09 bridge Postgres read-only). Returned raw rows are normalized by
// the pure mappers in native-sensors.ts; no raw bodies or free text leave the
// source, and no credentials are logged or placed in observations.
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { checkServerIdentity } from 'node:tls';
import type { Static } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import pg from 'pg';
import { Id } from '../../packages/contracts/v1.js';
import {
  makeId, mapKeycloakIdentity, mapErpIdentity, mapErpInvoices, mapMailEnvelopes, mapOpenRigTransitions, mapP04Steps,
  mapSettlement, mapZammadIdentity, mapZammadTickets, obligationOwners, participantKinds, sortNativeStream,
  type KeycloakAccount, type ErpInvoiceRaw, type ErpSelfUserRaw, type ErpUserRaw, type MailEnvelopeRaw, type NativeStream,
  type OpenRigTransitionRaw, type P04ObligationRaw, type P04ParticipantRaw, type P04StepRaw,
  type SettlementPaymentRaw, type SettlementStepRaw, type ZammadArticleRaw, type ZammadRoleRaw,
  type ZammadTicketRaw, type ZammadUserRaw,
} from './native-sensors.js';
import {
  mapP04Assignments, mapP08ActionRecords, mapP08ToolDecisions, participantProfiles,
  type P08ActionRaw, type P08ToolCallRaw,
} from './p19-sensors.js';

const Closed = { additionalProperties: false };
const Token = Type.String({ minLength: 1, maxLength: 600, pattern: '^[A-Za-z0-9._~+/-]+=*$' });
const AbsPath = Type.String({ minLength: 1, maxLength: 500, pattern: '^/' });
const BaseUrl = Type.String({ minLength: 1, maxLength: 200, pattern: '^https?://[A-Za-z0-9._:-]+$' });
const Port = Type.Integer({ minimum: 1, maximum: 65535 });
const Text = Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' });
const Base = { org_id: Id, token: Token, state_dir: AbsPath };
const ZammadAccess = Type.Object({
  base_url: BaseUrl, organization_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  support_user_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  support_token_file: AbsPath,
}, Closed);
const ErpAccess = Type.Object({
  host_header: Text, port: Port, time_zone: Type.String({ minLength: 1, maxLength: 80 }),
  credential_file: AbsPath, self_account: Type.Optional(Text),
}, Closed);

const NativeConfigSchema = Type.Object({
  origin: Type.String({ minLength: 1, maxLength: 200 }),
  sources: Type.Object({
    erp: Type.Optional(Type.Object({
      ...Base, site_id: Id, host_header: Text, port: Port,
      time_zone: Type.String({ minLength: 1, maxLength: 80 }), company: Text,
      credential_file: AbsPath,
    }, Closed)),
    identity: Type.Optional(Type.Object({
      ...Base, zammad: Type.Optional(ZammadAccess), erp: Type.Optional(ErpAccess),
      keycloak: Type.Optional(Type.Object({
        port: Port, realm: Id, client_id: Id, secret_file: AbsPath, ca_file: AbsPath,
        accounts: Type.Array(Type.Object({
          id: Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' }),
          kind: Type.Union([Type.Literal('human'), Type.Literal('service')]),
        }, Closed), { minItems: 1, maxItems: 100 }),
      }, Closed)),
    }, Closed)),
    ticketing: Type.Optional(Type.Object({
      ...Base, zammad: ZammadAccess,
    }, Closed)),
    'ai-agent': Type.Optional(Type.Object({
      ...Base,
      openrig: Type.Object({ sqlite_path: AbsPath }, Closed),
      p04: Type.Object({
        socket_dir: AbsPath, user: Id, database: Id, lab_id: Id,
      }, Closed),
    }, Closed)),
    settlement: Type.Optional(Type.Object({
      ...Base,
      bridge: Type.Object({
        host: Text, port: Port, user: Id, database: Id, lab_id: Id, password_file: AbsPath,
      }, Closed),
    }, Closed)),
    mail: Type.Optional(Type.Object({
      ...Base, site_id: Id, host: Text, port: Port, server_name: Text, ca_file: AbsPath,
      account: Text, password_file: AbsPath,
      org_addresses: Type.Array(Text, { minItems: 1, maxItems: 20 }),
      service_addresses: Type.Optional(Type.Array(Text, { minItems: 1, maxItems: 20 })),
    }, Closed)),
  }, Closed),
}, Closed);

export type NativeConfig = Static<typeof NativeConfigSchema>;
type SourcesConfig = NativeConfig['sources'];
export type ErpSourceConfig = NonNullable<SourcesConfig['erp']>;
export type IdentitySourceConfig = NonNullable<SourcesConfig['identity']>;
export type TicketingSourceConfig = NonNullable<SourcesConfig['ticketing']>;
export type AiAgentSourceConfig = NonNullable<SourcesConfig['ai-agent']>;
export type SettlementSourceConfig = NonNullable<SourcesConfig['settlement']>;
export type MailSourceConfig = NonNullable<SourcesConfig['mail']>;
type ZammadAccessConfig = NonNullable<IdentitySourceConfig['zammad']>;
type ErpAccessConfig = NonNullable<IdentitySourceConfig['erp']>;

export const NATIVE_SOURCES = ['erp', 'identity', 'ticketing', 'ai-agent', 'settlement', 'mail'] as const;
export type NativeSourceName = (typeof NATIVE_SOURCES)[number];

export async function readPrivateFile(path: string): Promise<string> {
  if (!path.startsWith('/') || /[\u0000\r\n]/.test(path)) throw new Error('invalid_private_file');
  let fd: FileHandle;
  try {
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    // Never propagate OS errors: they carry the private path.
    throw new Error('private_file_unavailable');
  }
  try {
    let stat;
    try { stat = await fd.stat(); } catch { throw new Error('private_file_unavailable'); }
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
        stat.size < 1 || stat.size > 65536) throw new Error('invalid_private_file');
    try {
      return await fd.readFile().then((buffer) => buffer.toString('utf8'));
    } catch { throw new Error('private_file_unavailable'); }
  } finally {
    await fd.close().catch(() => undefined);
  }
}

async function readSecretFile(path: string): Promise<string> {
  const value = (await readPrivateFile(path)).replace(/\r?\n$/, '');
  if (!value || /[\r\n\0]/.test(value)) throw new Error('invalid_secret_file');
  return value;
}

export async function loadNativeConfig(configPath: string): Promise<NativeConfig> {
  const text = await readPrivateFile(configPath);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('invalid_native_config'); }
  if (!Value.Check(NativeConfigSchema, raw)) throw new Error('invalid_native_config');
  const configured = NATIVE_SOURCES.filter((name) => raw.sources[name] !== undefined);
  if (!configured.length) throw new Error('invalid_native_config');
  const directories = configured.map((name) => raw.sources[name]!.state_dir);
  if (new Set(directories).size !== directories.length) throw new Error('invalid_native_config');
  if (raw.sources.identity && !raw.sources.identity.zammad && !raw.sources.identity.erp && !raw.sources.identity.keycloak) {
    throw new Error('invalid_native_config');
  }
  return raw;
}

type ErpEndpoint = { host_header: string; port: number };

function erpGet(endpoint: ErpEndpoint, credential: string, route: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port: endpoint.port, path: route, method: 'GET', timeout: 15000,
      headers: { Host: endpoint.host_header, Authorization: `token ${credential}`, Accept: 'application/json' },
    }, (res) => {
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 4 * 1024 * 1024) { req.destroy(new Error('erp_response_too_large')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`erp_read_${res.statusCode ?? 0}`)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('erp_invalid_json')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('erp_timeout')); });
    req.end();
  });
}

const ERP_PAGE_LENGTH = 200;
const ERP_MAX_PAGES = 50;

async function erpListAll(
  endpoint: ErpEndpoint, credential: string, resource: string, fields: readonly string[],
  orderBy: string, keyOf: (row: Record<string, unknown>) => string, label: string,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < ERP_MAX_PAGES; page += 1) {
    const route = `/api/resource/${resource}?fields=${encodeURIComponent(JSON.stringify(fields))}` +
      `&limit_page_length=${ERP_PAGE_LENGTH}&limit_start=${page * ERP_PAGE_LENGTH}` +
      `&order_by=${encodeURIComponent(orderBy)}`;
    const body = await erpGet(endpoint, credential, route) as { data?: unknown };
    if (!Array.isArray(body?.data)) throw new Error(`${label}_list_invalid`);
    const pageRows = body.data.filter((row): row is Record<string, unknown> =>
      Boolean(row) && typeof row === 'object' && !Array.isArray(row));
    let added = 0;
    for (const row of pageRows) {
      const key = keyOf(row);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
      added += 1;
    }
    if (pageRows.length < ERP_PAGE_LENGTH) return rows;
    if (added === 0) throw new Error(`${label}_pagination_stalled`);
  }
  throw new Error(`${label}_pagination_limit`);
}

async function readErpInvoices(config: ErpSourceConfig) {
  const credential = await readSecretFile(config.credential_file);
  const rows = await erpListAll(config, credential, 'Purchase%20Invoice', [
    'name', 'company', 'currency', 'status', 'docstatus', 'workflow_state', 'on_hold',
    'grand_total', 'outstanding_amount', 'is_paid', 'modified', 'modified_by', 'owner',
    'bill_no', 'supplier',
  ], 'modified asc', (row) => typeof row.name === 'string' && typeof row.modified === 'string'
    ? `${row.name}\0${row.modified}` : '', 'erp_invoice');
  return mapErpInvoices(config.org_id, config.site_id, config.time_zone, config.company,
    rows as unknown as ErpInvoiceRaw[]);
}

async function readErpIdentity(config: ErpAccessConfig, orgId: string, timeZone: string) {
  const credential = await readSecretFile(config.credential_file);
  const rows = await erpListAll(config, credential, 'User', ['name', 'creation', 'modified'],
    'name asc', (row) => typeof row.name === 'string' ? row.name : '', 'erp_user');
  let self: ErpSelfUserRaw | undefined;
  if (config.self_account) {
    try {
      const read = await erpGet(config, credential,
        `/api/resource/User/${encodeURIComponent(config.self_account)}`) as { data?: Record<string, unknown> };
      if (read?.data && read.data.name === config.self_account) {
        self = { name: config.self_account, enabled: read.data.enabled };
      }
    } catch { self = undefined; }
  }
  return mapErpIdentity(orgId, timeZone, rows as unknown as ErpUserRaw[], self);
}

async function zammadGet(baseUrl: string, token: string, route: string): Promise<unknown> {
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 200) throw new Error(`zammad_read_${response.status}`);
  try { return await response.json(); } catch { throw new Error('zammad_invalid_json'); }
}

const ZAMMAD_MAX_PAGES = 50;

async function zammadListAll(
  baseUrl: string, token: string, path: string, perPage: number, label: string,
): Promise<unknown[]> {
  const items: unknown[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= ZAMMAD_MAX_PAGES; page += 1) {
    const route = `${path}?per_page=${perPage}&page=${page}`;
    const data = await zammadGet(baseUrl, token, route);
    if (!Array.isArray(data)) throw new Error(`${label}_list_invalid`);
    if (data.length === 0) return items;
    let added = 0;
    for (const raw of data) {
      const item = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw as Record<string, unknown> : null;
      if (!item) continue;
      const rawId = item.id;
      const key = typeof rawId === 'number' || typeof rawId === 'string' ? `${typeof rawId}:${rawId}` : '';
      if (!key) { items.push(item); added += 1; continue; }
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      added += 1;
    }
    if (data.length < perPage) return items;
    if (added === 0) throw new Error(`${label}_pagination_stalled`);
  }
  throw new Error(`${label}_pagination_limit`);
}

async function readZammadRoles(baseUrl: string, token: string): Promise<ZammadRoleRaw[]> {
  try {
    const roles = await zammadListAll(baseUrl, token, '/api/v1/roles', 50, 'zammad_role');
    return roles as unknown as ZammadRoleRaw[];
  } catch { /* role names fall back to role ids */ }
  return [];
}

async function readZammadIdentity(config: ZammadAccessConfig, orgId: string) {
  const token = await readSecretFile(config.support_token_file);
  const users = await zammadListAll(config.base_url, token, '/api/v1/users', 100, 'zammad_user');
  const roles = await readZammadRoles(config.base_url, token);
  return mapZammadIdentity(orgId, config.organization_id, config.support_user_id,
    users as unknown as ZammadUserRaw[], roles);
}

async function readZammadTickets(config: TicketingSourceConfig) {
  const access = config.zammad;
  const token = await readSecretFile(access.support_token_file);
  const list = await zammadListAll(access.base_url, token, '/api/v1/tickets', 100, 'zammad_ticket');
  const tickets: ZammadTicketRaw[] = [];
  const articlesByTicket = new Map<number, ZammadArticleRaw[]>();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'number' || !Number.isInteger(item.id)) continue;
    if (item.organization_id !== access.organization_id) continue;
    let ticket = item as unknown as ZammadTicketRaw;
    try {
      const expanded = await zammadGet(access.base_url, token, `/api/v1/tickets/${item.id}?expand=true`);
      if (expanded && typeof expanded === 'object' && (expanded as Record<string, unknown>).id === item.id) {
        ticket = expanded as ZammadTicketRaw;
      }
    } catch { /* the list row already carries organization and state ids */ }
    tickets.push(ticket);
    const articles = await zammadGet(access.base_url, token, `/api/v1/ticket_articles/by_ticket/${item.id}`);
    if (!Array.isArray(articles)) throw new Error('zammad_article_list_invalid');
    articlesByTicket.set(item.id, articles as ZammadArticleRaw[]);
  }
  const stateNames = new Map<number, string>();
  try {
    const states = await zammadGet(access.base_url, token, '/api/v1/ticket_states');
    if (Array.isArray(states)) {
      for (const raw of states) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        if (typeof item.id === 'number' && typeof item.name === 'string') stateNames.set(item.id, item.name);
      }
    }
  } catch { /* expanded ticket state names remain available */ }
  return mapZammadTickets(config.org_id, access.organization_id, tickets, articlesByTicket, stateNames);
}

async function readP04(config: AiAgentSourceConfig['p04'], orgId: string) {
  const client = new pg.Client({
    host: config.socket_dir, user: config.user, database: config.database,
  });
  await client.connect();
  try {
    const participants = await client.query<{ participant_id: string; record: unknown }>(
      'SELECT participant_id, record FROM p04_participants WHERE lab_id=$1 ORDER BY participant_id', [config.lab_id]);
    const obligations = await client.query<{ queue_item_id: string | null; owner_participant_id: string | null }>(
      `SELECT queue_item_id, owner_participant_id FROM p04_responsibility_obligations
       WHERE lab_id=$1 AND org_id=$2 ORDER BY created_at, obligation_id`, [config.lab_id, orgId]);
    const steps = await client.query<{
      subject_kind: string; subject_id: string; revision: number; operation: string;
      actor_participant_id: string | null; request_id: string | null; recorded_at: Date; record: unknown;
    }>(`SELECT subject_kind, subject_id::text AS subject_id, revision, operation,
               actor_participant_id, request_id, recorded_at, record::text AS record
        FROM p04_work_steps WHERE lab_id=$1
        ORDER BY recorded_at, subject_kind, subject_id, revision`, [config.lab_id]);
    // P08 tool receipts live in the same lab database when that slice is
    // deployed. Absent tables are an explicit unavailable ack, not an error.
    const p08Tables = await client.query<{ present: boolean }>(`
      SELECT to_regclass('public.p08_tool_calls') IS NOT NULL
         AND to_regclass('public.p08_tool_turns') IS NOT NULL
         AND to_regclass('public.cases') IS NOT NULL AS present`);
    const p08Available = p08Tables.rows[0]?.present === true;
    let toolDecisions: P08ToolCallRaw[] = [];
    let actions: P08ActionRaw[] = [];
    let p08ActionsAvailable = false;
    if (p08Available) {
      const calls = await client.query<P08ToolCallRaw>(`
        SELECT k.turn_id, k.call_id, t.agent_id, t.case_id::text AS case_id,
               c.org_id AS org_id, t.document, t.packet, k.outcome, k.recorded_at
        FROM p08_tool_calls k
        JOIN p08_tool_turns t ON t.lab_id=k.lab_id AND t.turn_id=k.turn_id
        JOIN cases c ON c.lab_id=t.lab_id AND c.case_id=t.case_id
        WHERE k.lab_id=$1
        ORDER BY k.recorded_at, k.turn_id, k.position`, [config.lab_id]);
      toolDecisions = calls.rows;
      const actionTable = await client.query<{ present: boolean }>(`
        SELECT to_regclass('public.p08_actions') IS NOT NULL AS present`);
      p08ActionsAvailable = actionTable.rows[0]?.present === true;
      if (p08ActionsAvailable) {
        const actionRows = await client.query<P08ActionRaw>(`
          SELECT c.org_id AS org_id, a.view
          FROM p08_actions a
          JOIN cases c ON c.lab_id=a.lab_id AND c.case_id=a.case_id
          WHERE a.lab_id=$1 AND c.org_id=$2
          ORDER BY a.updated_at, a.action_id`, [config.lab_id, orgId]);
        actions = actionRows.rows;
      }
    }
    return {
      participants: participants.rows as P04ParticipantRaw[],
      obligations: obligations.rows as P04ObligationRaw[],
      steps: steps.rows as P04StepRaw[],
      p08Available,
      p08ActionsAvailable,
      toolDecisions,
      actions,
    };
  } finally {
    await client.end();
  }
}

function readOpenRig(sqlitePath: string): {
  transitions: OpenRigTransitionRaw[]; businessQitems: Set<string>;
} {
  if (!sqlitePath.startsWith('/')) throw new Error('invalid_openrig_path');
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const items = db.prepare('SELECT qitem_id, tags FROM queue_items ORDER BY qitem_id').all() as unknown as Array<{
      qitem_id: string; tags: string | null;
    }>;
    const businessQitems = new Set<string>();
    for (const item of items) {
      if (typeof item.qitem_id !== 'string') continue;
      let tags: unknown;
      try { tags = JSON.parse(item.tags ?? '[]'); } catch { continue; }
      if (Array.isArray(tags) && tags.some((tag) => tag === 'p04' || tag === 'zammad')) {
        businessQitems.add(item.qitem_id);
      }
    }
    const rows = db.prepare(`
      SELECT transition_id, qitem_id, ts, state, actor_session, closure_reason,
             closure_target, identity_provenance, identity_principal, writer_runtime
      FROM queue_transitions ORDER BY transition_id`).all();
    return { transitions: rows as unknown as OpenRigTransitionRaw[], businessQitems };
  } finally {
    try { db.close(); } catch { /* read-only close */ }
  }
}

async function readSettlement(config: SettlementSourceConfig) {
  const bridge = config.bridge;
  const password = await readSecretFile(bridge.password_file);
  const client = new pg.Client({
    host: bridge.host, port: bridge.port, user: bridge.user, database: bridge.database, password,
  });
  await client.connect();
  try {
    const payments = await client.query(`
      SELECT p.business_payment_ref, p.org_id, p.amount_minor::text AS amount_minor, p.currency,
             p.kill_bill_payment_status, p.formance_settlement_status, p.erpnext_mirror_status,
             p.workflow_status, p.needs_reconciliation, p.created_at,
             CASE WHEN c.case_id IS NOT NULL THEN p.case_id::text ELSE NULL END AS case_id
      FROM p09_payments p
      LEFT JOIN cases c ON c.lab_id = p.lab_id AND c.case_id = p.case_id AND c.org_id = p.org_id
      WHERE p.lab_id=$1 AND p.org_id=$2
      ORDER BY p.created_at, p.business_payment_ref`, [bridge.lab_id, config.org_id]);
    const refs = payments.rows.map((row) => row.business_payment_ref as string);
    let steps: { rows: SettlementStepRaw[] } = { rows: [] };
    if (refs.length) {
      steps = await client.query(`
        SELECT business_payment_ref, seq, step, detail::text AS detail, recorded_at
        FROM p09_payment_steps WHERE lab_id=$1 AND business_payment_ref = ANY($2::text[])
        ORDER BY business_payment_ref, seq`, [bridge.lab_id, refs]) as unknown as { rows: SettlementStepRaw[] };
    }
    return mapSettlement(config.org_id, payments.rows as SettlementPaymentRaw[], steps.rows);
  } finally {
    await client.end();
  }
}

const MAIL_PAGE_LENGTH = 100;
const MAIL_MAX_PAGES = 50;
const MAIL_GET_BATCH = 50;

function mailHttpsRequest(
  config: MailSourceConfig, credential: string, ca: string,
  method: 'GET' | 'POST', path: string, body?: unknown,
): Promise<unknown> {
  if (!path.startsWith('/') || /[\u0000\r\n]/.test(path)) throw new Error('mail_invalid_path');
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const headers: Record<string, string | number> = {
    Host: config.server_name,
    Accept: 'application/json',
    Authorization: `Basic ${Buffer.from(`${config.account}:${credential}`).toString('base64')}`,
  };
  if (bytes) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = bytes.length;
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: config.host, port: config.port, servername: config.server_name,
      ca, rejectUnauthorized: true,
      checkServerIdentity: (_hostname, cert) => checkServerIdentity(config.server_name, cert),
      path, method, timeout: 15000, headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 4 * 1024 * 1024) { req.destroy(new Error('mail_response_too_large')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`mail_read_${res.statusCode ?? 0}`)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('mail_invalid_json')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('mail_timeout')); });
    req.end(bytes);
  });
}

function jmapResult(reply: unknown, callName: string, callId: string): Record<string, unknown> {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error('mail_invalid_response');
  const responses = (reply as Record<string, unknown>).methodResponses;
  if (!Array.isArray(responses)) throw new Error('mail_invalid_response');
  for (const entry of responses) {
    if (!Array.isArray(entry) || entry[0] !== callName || entry[2] !== callId) continue;
    if (!entry[1] || typeof entry[1] !== 'object' || Array.isArray(entry[1])) throw new Error('mail_invalid_response');
    const result = entry[1] as Record<string, unknown>;
    if (result.type === 'error') throw new Error('mail_jmap_error');
    return result;
  }
  throw new Error('mail_invalid_response');
}

async function readMail(config: MailSourceConfig): Promise<NativeStream> {
  const credential = await readSecretFile(config.password_file);
  const ca = await readPrivateFile(config.ca_file);
  const session = await mailHttpsRequest(config, credential, ca, 'GET', '/jmap/session') as Record<string, unknown>;
  const primary = session.primaryAccounts && typeof session.primaryAccounts === 'object'
    ? session.primaryAccounts as Record<string, unknown> : {};
  const accountId = primary['urn:ietf:params:jmap:mail'];
  if (typeof accountId !== 'string' || !accountId) throw new Error('mail_account_missing');
  let apiPath = '/jmap/';
  if (typeof session.apiUrl === 'string' && session.apiUrl) {
    if (session.apiUrl.startsWith('/')) apiPath = session.apiUrl;
    else {
      let parsed: URL;
      try { parsed = new URL(session.apiUrl); }
      catch { throw new Error('mail_session_invalid'); }
      if (parsed.protocol !== 'https:') throw new Error('mail_session_invalid');
      apiPath = `${parsed.pathname}${parsed.search}`;
    }
  }
  const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];
  const ids: string[] = [];
  const seen = new Set<string>();
  let position = 0;
  let complete = false;
  for (let page = 0; page < MAIL_MAX_PAGES; page += 1) {
    const reply = await mailHttpsRequest(config, credential, ca, 'POST', apiPath, {
      using,
      methodCalls: [[
        'Email/query',
        { accountId, position, limit: MAIL_PAGE_LENGTH, sort: [{ property: 'receivedAt', direction: 'ascending' }] },
        'q0',
      ]],
    });
    const result = jmapResult(reply, 'Email/query', 'q0');
    const pageIds = result.ids;
    if (!Array.isArray(pageIds)) throw new Error('mail_query_invalid');
    if (pageIds.length === 0) { complete = true; break; }
    let added = 0;
    for (const rawId of pageIds) {
      if (typeof rawId !== 'string' || !rawId) throw new Error('mail_query_invalid');
      if (seen.has(rawId)) continue;
      seen.add(rawId);
      ids.push(rawId);
      added += 1;
    }
    if (pageIds.length < MAIL_PAGE_LENGTH) { complete = true; break; }
    if (added === 0) throw new Error('mail_pagination_stalled');
    position += pageIds.length;
  }
  if (!complete) throw new Error('mail_pagination_limit');
  const envelopes: MailEnvelopeRaw[] = [];
  let unavailable = false;
  for (let offset = 0; offset < ids.length; offset += MAIL_GET_BATCH) {
    const batch = ids.slice(offset, offset + MAIL_GET_BATCH);
    const reply = await mailHttpsRequest(config, credential, ca, 'POST', apiPath, {
      using,
      methodCalls: [[
        'Email/get',
        {
          accountId, ids: batch,
          properties: ['id', 'threadId', 'from', 'to', 'cc', 'bcc', 'sentAt', 'receivedAt', 'messageId'],
        },
        'g0',
      ]],
    });
    const result = jmapResult(reply, 'Email/get', 'g0');
    if (!Array.isArray(result.list)) throw new Error('mail_get_invalid');
    if (Array.isArray(result.notFound) && result.notFound.length > 0) unavailable = true;
    for (const raw of result.list) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.id !== 'string' || !item.id) continue;
      envelopes.push({
        id: item.id,
        threadId: typeof item.threadId === 'string' ? item.threadId : null,
        from: Array.isArray(item.from) ? item.from as MailEnvelopeRaw['from'] : null,
        to: Array.isArray(item.to) ? item.to as MailEnvelopeRaw['to'] : null,
        cc: Array.isArray(item.cc) ? item.cc as MailEnvelopeRaw['cc'] : null,
        bcc: Array.isArray(item.bcc) ? item.bcc as MailEnvelopeRaw['bcc'] : null,
        sentAt: typeof item.sentAt === 'string' ? item.sentAt : null,
        receivedAt: typeof item.receivedAt === 'string' ? item.receivedAt : null,
        messageId: typeof item.messageId === 'string' || Array.isArray(item.messageId)
          ? item.messageId as MailEnvelopeRaw['messageId'] : null,
      });
    }
  }
  const acknowledged = [
    'mail_envelope_metadata_only', 'mail_message_content_excluded', 'mail_current_mailbox_only',
    'mail_non_org_messages_excluded',
  ];
  if (unavailable) acknowledged.push('mail_envelope_unavailable');
  return {
    orgId: config.org_id, source: 'mail',
    records: mapMailEnvelopes(config.org_id, config.site_id, makeId('mailbox-', config.account),
      config.account, envelopes, config.org_addresses, config.service_addresses ?? []),
    acknowledged,
  };
}

type KeycloakAccess = NonNullable<IdentitySourceConfig['keycloak']>;
async function readKeycloakIdentity(config: KeycloakAccess, orgId: string) {
  const ca = await readPrivateFile(config.ca_file);
  const secret = await readSecretFile(config.secret_file);
  // Loopback only, certificate IP SAN verified by Node. Never log response
  // bodies or forward bearer credentials to a redirected destination.
  function request(path: string, bearer?: string, body?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = httpsRequest({
        hostname: '127.0.0.1', port: config.port, ca, path,
        method: body === undefined ? 'GET' : 'POST',
        headers: { Accept: 'application/json',
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(body) }) },
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) req.destroy(new Error('keycloak_response_too_large'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('keycloak_read_' + res.statusCode));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new Error('keycloak_invalid_json')); }
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const token = await request('/realms/' + config.realm + '/protocol/openid-connect/token', undefined,
    new URLSearchParams({ grant_type: 'client_credentials', client_id: config.client_id, client_secret: secret }).toString()) as { access_token?: unknown };
  if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('keycloak_invalid_access');
  const get = (path: string) => request('/admin/realms/' + config.realm + path, token.access_token as string);
  const list = async (path: string) => {
    const rows: Record<string, unknown>[] = [];
    for (let page = 0; page < 50; page++) {
      const batch = await get(path + (path.includes('?') ? '&' : '?') + 'first=' + page * 100 + '&max=100');
      if (!Array.isArray(batch)) throw new Error('keycloak_invalid_list');
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
    throw new Error('keycloak_pagination_limit');
  };
  const accounts: KeycloakAccount[] = [];
  const events: Record<string, unknown>[] = [];
  for (const account of config.accounts) {
    const user = await get('/users/' + account.id) as { id?: string; enabled?: boolean; createdTimestamp?: number };
    if (user.id !== account.id || typeof user.enabled !== 'boolean') throw new Error('keycloak_account_mismatch');
    const roles = await get('/users/' + account.id + '/role-mappings/realm/composite');
    if (!Array.isArray(roles) || roles.some(role => typeof role.name !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(role.name))) {
      throw new Error('keycloak_invalid_roles');
    }
    accounts.push({ ...account, enabled: user.enabled, roles: roles.map(role => role.name),
      ...(typeof user.createdTimestamp === 'number' && Number.isSafeInteger(user.createdTimestamp)
        ? { created_at: new Date(user.createdTimestamp).toISOString() } : {}) });
    events.push(...await list('/events?user=' + account.id));
  }
  return mapKeycloakIdentity(orgId, config.realm, accounts, events, await list('/admin-events'));
}

export async function collectNativeSource(
  name: NativeSourceName, config: NativeConfig,
): Promise<NativeStream> {
  const sources = config.sources;
  if (name === 'erp') {
    const source = sources.erp;
    if (!source) throw new Error('source_not_configured');
    return {
      orgId: source.org_id, source: name, records: await readErpInvoices(source),
      acknowledged: ['erp_current_snapshot_only', 'erp_prior_revision_history_unavailable'],
    };
  }
  if (name === 'identity') {
    const source = sources.identity;
    if (!source) throw new Error('source_not_configured');
    const records = [];
    if (source.zammad) records.push(...await readZammadIdentity(source.zammad, source.org_id));
    if (source.erp) records.push(...await readErpIdentity(source.erp, source.org_id, source.erp.time_zone));
    if (source.keycloak) records.push(...await readKeycloakIdentity(source.keycloak, source.org_id));
    return {
      orgId: source.org_id, source: name, records: sortNativeStream(records),
      acknowledged: ['identity_site_local_role_state_partial', ...(source.keycloak ? ['keycloak_retained_events_only', 'keycloak_current_realm_roles_not_historical'] : ['identity_current_account_state_only'])],
    };
  }
  if (name === 'ticketing') {
    const source = sources.ticketing;
    if (!source) throw new Error('source_not_configured');
    return {
      orgId: source.org_id, source: name, records: await readZammadTickets(source),
      acknowledged: ['ticketing_public_articles_only', 'ticketing_internal_notes_excluded'],
    };
  }
  if (name === 'ai-agent') {
    const source = sources['ai-agent'];
    if (!source) throw new Error('source_not_configured');
    const p04 = await readP04(source.p04, source.org_id);
    const participants = participantKinds(p04.participants);
    const profiles = participantProfiles(p04.participants);
    const owners = obligationOwners(p04.obligations);
    const p04Records = mapP04Steps(source.org_id, p04.steps, participants, owners);
    const assignmentRecords = mapP04Assignments(source.org_id, p04.steps, participants, profiles);
    const openrig = readOpenRig(source.openrig.sqlite_path);
    const eligible = new Set([...openrig.businessQitems, ...owners.keys()]);
    const openrigRecords = mapOpenRigTransitions(source.org_id, openrig.transitions, owners, eligible);
    const decisionRecords = mapP08ToolDecisions(source.org_id, p04.toolDecisions);
    const actionRecords = mapP08ActionRecords(source.org_id, p04.actions);
    return {
      orgId: source.org_id, source: name,
      records: sortNativeStream([
        ...p04Records, ...assignmentRecords, ...openrigRecords, ...decisionRecords, ...actionRecords,
      ]),
      acknowledged: [
        'agent_non_business_queue_items_excluded',
        'product_http_route_and_session_not_recorded_by_p04',
        'agent_assignment_receipts_from_p04_work_steps',
        p04.p08Available
          ? 'agent_tool_decisions_from_persisted_p08_receipts'
          : 'agent_tool_decisions_unavailable_p08_tables_absent',
        p04.p08Available
          ? 'agent_tool_decision_input_provenance_from_turn_packet'
          : 'agent_tool_decision_input_provenance_unavailable_p08_tables_absent',
        p04.p08ActionsAvailable
          ? 'agent_action_receipts_from_persisted_p08_actions'
          : 'agent_action_receipts_unavailable_p08_tables_absent',
        ...(p04.p08ActionsAvailable ? [
          'agent_action_prior_revision_history_unavailable',
          'operator_action_receipts_excluded',
        ] : []),
      ],
    };
  }
  if (name === 'mail') {
    const source = sources.mail;
    if (!source) throw new Error('source_not_configured');
    return readMail(source);
  }
  const source = sources.settlement;
  if (!source) throw new Error('source_not_configured');
  return {
    orgId: source.org_id, source: name, records: await readSettlement(source),
    acknowledged: ['settlement_result_steps_only'],
  };
}
