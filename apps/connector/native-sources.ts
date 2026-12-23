// Deployed native lab source readers. Each reader uses the source's supported
// read interface (ERPNext REST with its site token, Zammad REST with the
// support token, P04 Postgres and OpenRig's SQLite queue database read-only,
// and the P09 bridge Postgres read-only). Returned raw rows are normalized by
// the pure mappers in native-sensors.ts; no raw bodies or free text leave the
// source, and no credentials are logged or placed in observations.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { Static } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import pg from 'pg';
import { Id } from '../../packages/contracts/v1.js';
import {
  mapErpIdentity, mapErpInvoices, mapOpenRigTransitions, mapP04Steps, mapSettlement,
  mapZammadIdentity, mapZammadTickets, obligationOwners, participantKinds, sortNativeStream,
  type ErpInvoiceRaw, type ErpSelfUserRaw, type ErpUserRaw, type NativeStream,
  type OpenRigTransitionRaw, type P04ObligationRaw, type P04ParticipantRaw, type P04StepRaw,
  type SettlementPaymentRaw, type SettlementStepRaw, type ZammadArticleRaw, type ZammadRoleRaw,
  type ZammadTicketRaw, type ZammadUserRaw,
} from './native-sensors.js';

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
  }, Closed),
}, Closed);

export type NativeConfig = Static<typeof NativeConfigSchema>;
type SourcesConfig = NativeConfig['sources'];
export type ErpSourceConfig = NonNullable<SourcesConfig['erp']>;
export type IdentitySourceConfig = NonNullable<SourcesConfig['identity']>;
export type TicketingSourceConfig = NonNullable<SourcesConfig['ticketing']>;
export type AiAgentSourceConfig = NonNullable<SourcesConfig['ai-agent']>;
export type SettlementSourceConfig = NonNullable<SourcesConfig['settlement']>;
type ZammadAccessConfig = NonNullable<IdentitySourceConfig['zammad']>;
type ErpAccessConfig = NonNullable<IdentitySourceConfig['erp']>;

export const NATIVE_SOURCES = ['erp', 'identity', 'ticketing', 'ai-agent', 'settlement'] as const;
export type NativeSourceName = (typeof NATIVE_SOURCES)[number];

export async function readPrivateFile(path: string): Promise<string> {
  if (!path.startsWith('/') || /[\u0000\r\n]/.test(path)) throw new Error('invalid_private_file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
        stat.size < 1 || stat.size > 65536) throw new Error('invalid_private_file');
    return await fd.readFile().then((buffer) => buffer.toString('utf8'));
  } finally { await fd.close(); }
}

async function readSecretFile(path: string): Promise<string> {
  const value = (await readPrivateFile(path)).replace(/\r?\n$/, '');
  if (!value || /[\r\n\0]/.test(value)) throw new Error('invalid_secret_file');
  return value;
}

export async function loadNativeConfig(configPath: string): Promise<NativeConfig> {
  const raw: unknown = JSON.parse(await readPrivateFile(configPath));
  if (!Value.Check(NativeConfigSchema, raw)) throw new Error('invalid_native_config');
  const configured = NATIVE_SOURCES.filter((name) => raw.sources[name] !== undefined);
  if (!configured.length) throw new Error('invalid_native_config');
  const directories = configured.map((name) => raw.sources[name]!.state_dir);
  if (new Set(directories).size !== directories.length) throw new Error('invalid_native_config');
  if (raw.sources.identity && !raw.sources.identity.zammad && !raw.sources.identity.erp) {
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

const ERP_INVOICE_FIELDS = [
  'name', 'company', 'currency', 'status', 'docstatus', 'workflow_state', 'on_hold',
  'grand_total', 'outstanding_amount', 'is_paid', 'modified', 'modified_by', 'owner',
  'bill_no', 'supplier',
];

async function readErpInvoices(config: ErpSourceConfig) {
  const credential = await readSecretFile(config.credential_file);
  const route = '/api/resource/Purchase%20Invoice?fields=' +
    encodeURIComponent(JSON.stringify(ERP_INVOICE_FIELDS)) +
    '&limit_page_length=200&order_by=' + encodeURIComponent('modified asc');
  const body = await erpGet(config, credential, route) as { data?: unknown };
  if (!Array.isArray(body?.data)) throw new Error('erp_invoice_list_invalid');
  return mapErpInvoices(config.org_id, config.site_id, config.time_zone, config.company,
    body.data as ErpInvoiceRaw[]);
}

async function readErpIdentity(config: ErpAccessConfig, orgId: string, timeZone: string) {
  const credential = await readSecretFile(config.credential_file);
  const route = '/api/resource/User?fields=' + encodeURIComponent(JSON.stringify(['name', 'creation', 'modified'])) +
    '&limit_page_length=200&order_by=' + encodeURIComponent('name asc');
  const body = await erpGet(config, credential, route) as { data?: unknown };
  if (!Array.isArray(body?.data)) throw new Error('erp_user_list_invalid');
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
  return mapErpIdentity(orgId, timeZone, body.data as ErpUserRaw[], self);
}

async function zammadGet(baseUrl: string, token: string, route: string): Promise<unknown> {
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 200) throw new Error(`zammad_read_${response.status}`);
  return response.json();
}

async function readZammadRoles(baseUrl: string, token: string): Promise<ZammadRoleRaw[]> {
  try {
    const roles = await zammadGet(baseUrl, token, '/api/v1/roles?per_page=50');
    if (Array.isArray(roles)) return roles as ZammadRoleRaw[];
  } catch { /* role names fall back to role ids */ }
  return [];
}

async function readZammadIdentity(config: ZammadAccessConfig, orgId: string) {
  const token = await readSecretFile(config.support_token_file);
  const users = await zammadGet(config.base_url, token, '/api/v1/users?per_page=100&page=1');
  if (!Array.isArray(users)) throw new Error('zammad_user_list_invalid');
  const roles = await readZammadRoles(config.base_url, token);
  return mapZammadIdentity(orgId, config.organization_id, config.support_user_id,
    users as ZammadUserRaw[], roles);
}

async function readZammadTickets(config: TicketingSourceConfig) {
  const access = config.zammad;
  const token = await readSecretFile(access.support_token_file);
  const list = await zammadGet(access.base_url, token, '/api/v1/tickets?per_page=100&page=1');
  if (!Array.isArray(list)) throw new Error('zammad_ticket_list_invalid');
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
      actor_participant_id: string | null; recorded_at: Date; record: unknown;
    }>(`SELECT subject_kind, subject_id::text AS subject_id, revision, operation,
               actor_participant_id, recorded_at, record::text AS record
        FROM p04_work_steps WHERE lab_id=$1
        ORDER BY recorded_at, subject_kind, subject_id, revision`, [config.lab_id]);
    return {
      participants: participants.rows as P04ParticipantRaw[],
      obligations: obligations.rows as P04ObligationRaw[],
      steps: steps.rows as P04StepRaw[],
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
      SELECT business_payment_ref, org_id, amount_minor::text AS amount_minor, currency,
             kill_bill_payment_status, formance_settlement_status, erpnext_mirror_status,
             workflow_status, needs_reconciliation, created_at
      FROM p09_payments WHERE lab_id=$1 AND org_id=$2
      ORDER BY created_at, business_payment_ref`, [bridge.lab_id, config.org_id]);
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

export async function collectNativeSource(
  name: NativeSourceName, config: NativeConfig,
): Promise<NativeStream> {
  const sources = config.sources;
  if (name === 'erp') {
    const source = sources.erp;
    if (!source) throw new Error('source_not_configured');
    return { orgId: source.org_id, source: name, records: await readErpInvoices(source) };
  }
  if (name === 'identity') {
    const source = sources.identity;
    if (!source) throw new Error('source_not_configured');
    const records = [];
    if (source.zammad) records.push(...await readZammadIdentity(source.zammad, source.org_id));
    if (source.erp) records.push(...await readErpIdentity(source.erp, source.org_id, source.erp.time_zone));
    return { orgId: source.org_id, source: name, records: sortNativeStream(records) };
  }
  if (name === 'ticketing') {
    const source = sources.ticketing;
    if (!source) throw new Error('source_not_configured');
    return { orgId: source.org_id, source: name, records: await readZammadTickets(source) };
  }
  if (name === 'ai-agent') {
    const source = sources['ai-agent'];
    if (!source) throw new Error('source_not_configured');
    const p04 = await readP04(source.p04, source.org_id);
    const participants = participantKinds(p04.participants);
    const owners = obligationOwners(p04.obligations);
    const p04Records = mapP04Steps(source.org_id, p04.steps, participants, owners);
    const openrig = readOpenRig(source.openrig.sqlite_path);
    const eligible = new Set([...openrig.businessQitems, ...owners.keys()]);
    const openrigRecords = mapOpenRigTransitions(source.org_id, openrig.transitions, owners, eligible);
    return { orgId: source.org_id, source: name, records: sortNativeStream([...p04Records, ...openrigRecords]) };
  }
  const source = sources.settlement;
  if (!source) throw new Error('source_not_configured');
  return { orgId: source.org_id, source: name, records: await readSettlement(source) };
}
