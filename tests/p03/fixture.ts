import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../../packages/core/store.js';
import { migrateP03 } from '../../packages/p03/migrate.js';
import type { P03Config, StaffConfig, StaffKey } from '../../packages/contracts/p03.js';
import type { P03CredentialSource } from '../../packages/p03/coordinator.js';

export const ZAMMAD_TOKENS = {
  supportA: 'fixture-only-zammad-support-token',
  supportB: 'fixture-only-zammad-support-org-b-token',
  other: 'fixture-only-zammad-other-token',
} as const;

export const ZAMMAD_USERS = {
  supportA: { id: 11, login: 'fixture-support' },
  supportB: { id: 12, login: 'fixture-support-org-b' },
  other: { id: 13, login: 'fixture-other-agent' },
  customerA: { id: 21, login: 'fixture-customer-a' },
  customerB: { id: 22, login: 'fixture-customer-b' },
} as const;

export const ZAMMAD_ORGS = { orgA: 501, orgB: 502 } as const;
export const ZAMMAD_TICKETS = {
  orgA: { ticketId: 101, articleId: 1001, number: '91001' },
  orgB: { ticketId: 202, articleId: 2001, number: '92002' },
} as const;

export const ERP_TOKENS = {
  financeA: 'fixture-only-erp-finance-key:fixture-only-erp-finance-secret',
  billingA: 'fixture-only-erp-billing-key:fixture-only-erp-billing-secret',
  financeB: 'fixture-only-erp-org-b-finance-key:fixture-only-erp-org-b-finance-secret',
  billingB: 'fixture-only-erp-org-b-billing-key:fixture-only-erp-org-b-billing-secret',
} as const;

export const STAFF = {
  supportA: { issuer: 'fixture-idp', subject: 'support-org-a' },
  financeA: { issuer: 'fixture-idp', subject: 'finance-org-a' },
  billingA: { issuer: 'fixture-idp', subject: 'billing-org-a' },
  supportB: { issuer: 'fixture-idp', subject: 'support-org-b' },
  financeB: { issuer: 'fixture-idp', subject: 'finance-org-b' },
  billingB: { issuer: 'fixture-idp', subject: 'billing-org-b' },
} as const satisfies Record<string, StaffKey>;

type ZUser = { id: number; login: string; role: 'Agent' | 'Customer'; organizationId?: number };
type ZTicket = {
  id: number; number: string; organization_id: number; created_by_id: number;
  updated_by_id: number; created_at: string; updated_at: string;
};
type ZArticle = {
  id: number; ticket_id: number; created_by_id: number; updated_by_id: number;
  origin_by_id: number | null; sender: string; type: string; created_at: string;
  updated_at: string; body: string; internal: boolean;
};

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) raw += chunk;
  return raw;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export class ZammadFixture {
  baseUrl = '';
  readonly callLog: Array<{ method: string; path: string; userId: number | null }> = [];
  readonly tokens = new Map<string, ZUser>([
    [ZAMMAD_TOKENS.supportA, { id: ZAMMAD_USERS.supportA.id, login: ZAMMAD_USERS.supportA.login, role: 'Agent' }],
    [ZAMMAD_TOKENS.supportB, { id: ZAMMAD_USERS.supportB.id, login: ZAMMAD_USERS.supportB.login, role: 'Agent' }],
    [ZAMMAD_TOKENS.other, { id: ZAMMAD_USERS.other.id, login: ZAMMAD_USERS.other.login, role: 'Agent' }],
  ]);
  readonly tickets = new Map<number, ZTicket>([
    [ZAMMAD_TICKETS.orgA.ticketId, {
      id: ZAMMAD_TICKETS.orgA.ticketId, number: ZAMMAD_TICKETS.orgA.number,
      organization_id: ZAMMAD_ORGS.orgA, created_by_id: ZAMMAD_USERS.customerA.id,
      updated_by_id: ZAMMAD_USERS.customerA.id, created_at: '2026-12-20T09:59:00.000Z',
      updated_at: '2026-12-20T10:00:00.000Z',
    }],
    [ZAMMAD_TICKETS.orgB.ticketId, {
      id: ZAMMAD_TICKETS.orgB.ticketId, number: ZAMMAD_TICKETS.orgB.number,
      organization_id: ZAMMAD_ORGS.orgB, created_by_id: ZAMMAD_USERS.customerB.id,
      updated_by_id: ZAMMAD_USERS.customerB.id, created_at: '2026-12-20T10:59:00.000Z',
      updated_at: '2026-12-20T11:00:00.000Z',
    }],
  ]);
  readonly articles = new Map<number, ZArticle>([
    [ZAMMAD_TICKETS.orgA.articleId, {
      id: ZAMMAD_TICKETS.orgA.articleId, ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
      created_by_id: ZAMMAD_USERS.customerA.id, updated_by_id: ZAMMAD_USERS.customerA.id,
      origin_by_id: null, sender: 'Customer', type: 'email', created_at: '2026-12-20T10:00:00.000Z',
      updated_at: '2026-12-20T10:00:00.000Z',
      body: 'Two similar supplier invoices appear on our account; please have Finance review them.',
      internal: false,
    }],
    [ZAMMAD_TICKETS.orgB.articleId, {
      id: ZAMMAD_TICKETS.orgB.articleId, ticket_id: ZAMMAD_TICKETS.orgB.ticketId,
      created_by_id: ZAMMAD_USERS.customerB.id, updated_by_id: ZAMMAD_USERS.customerB.id,
      origin_by_id: null, sender: 'Customer', type: 'email', created_at: '2026-12-20T11:00:00.000Z',
      updated_at: '2026-12-20T11:00:00.000Z',
      body: 'Org B customer invoice question.', internal: false,
    }],
  ]);
  private nextArticleId = 10000;
  beforeArticlePost?: (ticketId: number, body: string) => void | Promise<void>;
  postAttempts = 0;
  dropNextArticleResponseAfterCommit = false;
  dropNextArticleResponseBeforeCommit = false;
  private server: Server | undefined;
  private readonly timeline?: string[];

  constructor(options: { timeline?: string[] } = {}) {
    this.timeline = options.timeline;
  }

  private serializeArticle(article: ZArticle) {
    const createdBy = [...this.tokens.values()].find((user) => user.id === article.created_by_id);
    return {
      ...article,
      created_by: createdBy?.login ?? 'fixture-user',
      updated_by: createdBy?.login ?? 'fixture-user',
      from: '',
      to: null,
      cc: null,
      subject: null,
      content_type: 'text/html',
      preferences: {},
      updated_by_id: article.updated_by_id,
      created_by_id: article.created_by_id,
      origin_by_id: article.origin_by_id,
    };
  }

  private authenticate(req: IncomingMessage): ZUser | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return null;
    return this.tokens.get(header.slice('Bearer '.length)) ?? null;
  }

  async start(): Promise<void> {
    const server = createServer(async (req, res) => {
      try {
        await this.handle(req, res);
      } catch {
        if (!res.headersSent) sendJson(res, 500, { error: 'fixture_failure' });
        else req.socket.destroy();
      }
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const user = this.authenticate(req);
    this.callLog.push({ method, path: url.pathname, userId: user?.id ?? null });

    if (method === 'GET' && url.pathname === '/api/v1/users/me') {
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, { id: user.id, login: user.login, active: true });
    }
    if (method === 'GET') {
      const ticketMatch = /^\/api\/v1\/tickets\/(\d+)$/.exec(url.pathname);
      if (ticketMatch) {
        if (!user || user.role !== 'Agent') return sendJson(res, 403, { error: 'forbidden' });
        const ticket = this.tickets.get(Number(ticketMatch[1]));
        if (!ticket) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, {
          ...ticket,
          created_by: this.serializeTicketUser(ticket.created_by_id),
          updated_by: this.serializeTicketUser(ticket.updated_by_id),
          customer: this.serializeTicketUser(ticket.organization_id === ZAMMAD_ORGS.orgA
            ? ZAMMAD_USERS.customerA.id : ZAMMAD_USERS.customerB.id),
        });
      }
      const byTicket = /^\/api\/v1\/ticket_articles\/by_ticket\/(\d+)$/.exec(url.pathname);
      if (byTicket) {
        if (!user || user.role !== 'Agent') return sendJson(res, 403, { error: 'forbidden' });
        this.timeline?.push('zammad:article:list');
        const ticketId = Number(byTicket[1]);
        if (!this.tickets.has(ticketId)) return sendJson(res, 404, { error: 'not_found' });
        const list = [...this.articles.values()].filter((article) => article.ticket_id === ticketId)
          .map((article) => this.serializeArticle(article));
        return sendJson(res, 200, list);
      }
      const articleMatch = /^\/api\/v1\/ticket_articles\/(\d+)$/.exec(url.pathname);
      if (articleMatch) {
        if (!user || user.role !== 'Agent') return sendJson(res, 403, { error: 'forbidden' });
        const article = this.articles.get(Number(articleMatch[1]));
        if (!article) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, this.serializeArticle(article));
      }
    }
    if (method === 'POST' && url.pathname === '/api/v1/ticket_articles') {
      if (!user || user.role !== 'Agent') return sendJson(res, 403, { error: 'forbidden' });
      let data: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(await readBody(req));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return sendJson(res, 400, { error: 'invalid_body' });
        }
        data = parsed as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      const ticketId = data.ticket_id;
      const body = data.body;
      if (typeof ticketId !== 'number' || !Number.isInteger(ticketId) || typeof body !== 'string' || !body) {
        return sendJson(res, 422, { error: 'invalid_article' });
      }
      const ticket = this.tickets.get(ticketId);
      if (!ticket) return sendJson(res, 404, { error: 'not_found' });
      if (data.internal !== undefined && typeof data.internal !== 'boolean') {
        return sendJson(res, 422, { error: 'invalid_internal' });
      }
      if (data.type !== undefined && data.type !== 'note') {
        return sendJson(res, 422, { error: 'invalid_type' });
      }
      if (data.sender !== undefined && data.sender !== 'Agent') {
        return sendJson(res, 422, { error: 'invalid_sender' });
      }
      this.postAttempts += 1;
      if (this.dropNextArticleResponseBeforeCommit) {
        this.dropNextArticleResponseBeforeCommit = false;
        this.timeline?.push('zammad:article:post-lost-before');
        req.socket.destroy();
        return;
      }
      await this.beforeArticlePost?.(ticketId, body);
      const createdAt = new Date().toISOString();
      const id = this.nextArticleId++;
      const article: ZArticle = {
        id, ticket_id: ticketId, created_by_id: user.id, updated_by_id: user.id,
        origin_by_id: null, sender: 'Agent', type: 'note', created_at: createdAt,
        updated_at: createdAt, body, internal: data.internal === true,
      };
      this.articles.set(id, article);
      this.timeline?.push('zammad:article:post');
      if (this.dropNextArticleResponseAfterCommit) {
        this.dropNextArticleResponseAfterCommit = false;
        req.socket.destroy();
        return;
      }
      return sendJson(res, 201, this.serializeArticle(article));
    }
    return sendJson(res, 404, { error: 'not_found' });
  }

  private serializeTicketUser(id: number): string {
    return [...this.tokens.values()].find((user) => user.id === id)?.login ??
      (id === ZAMMAD_USERS.customerA.id ? ZAMMAD_USERS.customerA.login : ZAMMAD_USERS.customerB.login);
  }
}

export type ErpDoc = {
  doctype: 'Purchase Invoice'; name: string; company: string; supplier: string;
  bill_no: string | null; modified: string; modified_by: string; owner: string;
  docstatus: 0 | 1 | 2; status: string; on_hold: 0 | 1; release_date: string | null;
  hold_comment: string | null; grand_total: number; outstanding_amount: number;
  is_return: 0 | 1; is_paid: 0 | 1; [key: string]: unknown;
};

type ErpUser = { id: string; roles: string[]; canRead: boolean; canWrite: boolean };

export type ErpFixtureOptions = {
  siteName: string;
  company: string;
  timeZone: string;
  stateField: string;
  holdField: string;
  eligibleState: string;
  heldState: string;
  action: string;
  releaseAction: string;
  allowedRole: string;
  allowSelfApproval: boolean;
  financeToken: string;
  financeUser: string;
  billingToken: string;
  billingUser: string;
  timeline?: string[];
  documents?: ErpDoc[];
};

function formatLocalTime(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '00';
  const micros = `${String(date.getUTCMilliseconds()).padStart(3, '0')}000`;
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')}.${micros}`;
}

function nextModified(previous: string, timeZone: string): string {
  let candidate = Date.now();
  let formatted = formatLocalTime(new Date(candidate), timeZone);
  while (formatted === previous) {
    candidate += 1000;
    formatted = formatLocalTime(new Date(candidate), timeZone);
  }
  return formatted;
}

export function makeErpDocuments(company: string, stateField: string): ErpDoc[] {
  const base = (name: string, overrides: Partial<ErpDoc> = {}): ErpDoc => ({
    doctype: 'Purchase Invoice', name, company, supplier: 'Fixture Supplier One',
    bill_no: `SUP-${name}`, modified: '2026-12-19 09:15:00.123456', modified_by: 'fixture-maker',
    owner: 'fixture-maker', docstatus: 1, status: 'Unpaid', on_hold: 0, release_date: null,
    hold_comment: null, grand_total: 1200, outstanding_amount: 1200, is_return: 0, is_paid: 0,
    creation: '2026-12-19 09:00:00.000000',
    ...overrides,
    [stateField]: overrides[stateField] ?? 'Approved',
  });
  return [
    base('PI-DUP-0001', {
      bill_no: 'SUP-8841', grand_total: 1200, outstanding_amount: 1200,
      modified: '2026-12-19 09:15:00.123456',
      [stateField]: 'Pending Hold Review',
    }),
    base('PI-DUP-0002', {
      bill_no: 'SUP-8851', grand_total: 450, outstanding_amount: 450,
      modified: '2026-12-19 09:16:00.222333',
      [stateField]: 'Pending Hold Review',
    }),
    base('PI-VALID-0001', {
      bill_no: 'SUP-8842', grand_total: 800, outstanding_amount: 800,
      modified: '2026-12-19 09:20:00.654321',
      [stateField]: 'Approved',
    }),
    base('PI-LEGIT-0001', {
      bill_no: 'SUP-9001', grand_total: 300, outstanding_amount: 300,
      modified: '2026-12-19 09:30:00.111111',
    }),
    base('PI-LEGIT-0002', {
      bill_no: 'SUP-9002', grand_total: 310, outstanding_amount: 310,
      modified: '2026-12-19 09:31:00.222222',
    }),
    base('PI-AMB-0001', {
      bill_no: 'SUP-9101', grand_total: 500, outstanding_amount: 500,
      modified: '2026-12-19 09:40:00.333333',
    }),
    base('PI-AMB-0002', {
      bill_no: 'SUP-9102', grand_total: 510, outstanding_amount: 510,
      modified: '2026-12-19 09:41:00.444444',
    }),
    base('PI-RETURN-0001', {
      bill_no: 'SUP-8841-R', grand_total: 100, outstanding_amount: 100, is_return: 1,
      modified: '2026-12-19 09:50:00.555555',
      [stateField]: 'Pending Hold Review',
    }),
  ];
}

export class ErpFixture {
  baseUrl = '';
  readonly docs = new Map<string, ErpDoc>();
  readonly tokens = new Map<string, ErpUser>();
  readonly callLog: Array<{ method: string; path: string; userId: string | null }> = [];
  applyAttempts = 0;
  beforeGet?: (name: string, count: number, fixture: ErpFixture) => void;
  afterApply?: (name: string, fixture: ErpFixture) => void | Promise<void>;
  private readonly getCounts = new Map<string, number>();
  private server: Server | undefined;
  private readonly options: ErpFixtureOptions;

  constructor(options: ErpFixtureOptions) {
    this.options = options;
    this.tokens.set(options.financeToken, {
      id: options.financeUser, roles: [options.allowedRole], canRead: true, canWrite: true,
    });
    this.tokens.set(options.billingToken, {
      id: options.billingUser, roles: [], canRead: true, canWrite: false,
    });
    const documents = options.documents ?? makeErpDocuments(options.company, options.stateField);
    for (const doc of documents) this.docs.set(doc.name, structuredClone(doc));
  }

  async start(): Promise<void> {
    const server = createServer(async (req, res) => {
      try {
        await this.handle(req, res);
      } catch {
        if (!res.headersSent) sendJson(res, 500, { exc_type: 'FixtureError' });
        else req.socket.destroy();
      }
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  mutateDoc(name: string, patch: Partial<ErpDoc>): void {
    const doc = this.docs.get(name);
    if (!doc) throw new Error('fixture document missing');
    Object.assign(doc, patch, { modified: nextModified(doc.modified, this.options.timeZone) });
  }

  private authenticate(req: IncomingMessage): ErpUser | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('token ')) return null;
    return this.tokens.get(header.slice('token '.length)) ?? null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const user = this.authenticate(req);
    this.callLog.push({ method, path: url.pathname, userId: user?.id ?? null });

    if (method === 'GET' && url.pathname === '/api/method/frappe.auth.get_logged_user') {
      if (!user) return sendJson(res, 401, { exc_type: 'AuthenticationError' });
      return sendJson(res, 200, { message: user.id });
    }
    if (method === 'GET' && url.pathname === '/api/resource/Purchase%20Invoice') {
      if (!user) return sendJson(res, 401, { exc_type: 'AuthenticationError' });
      if (!user.canRead) return sendJson(res, 403, { exc_type: 'PermissionError' });
      const start = Number.parseInt(url.searchParams.get('limit_start') ?? '0', 10);
      const length = Number.parseInt(url.searchParams.get('limit_page_length') ?? '20', 10);
      const ordered = [...this.docs.values()].sort((left, right) =>
        left.modified === right.modified ? left.name.localeCompare(right.name) : left.modified.localeCompare(right.modified));
      const page = ordered.slice(Number.isFinite(start) && start > 0 ? start : 0,
        (Number.isFinite(start) && start > 0 ? start : 0) + (Number.isFinite(length) && length > 0 ? length : 20));
      return sendJson(res, 200, { data: page.map((doc) => structuredClone(doc)) });
    }
    if (method === 'GET' && url.pathname.startsWith('/api/resource/Purchase%20Invoice/')) {
      if (!user) return sendJson(res, 401, { exc_type: 'AuthenticationError' });
      if (!user.canRead) return sendJson(res, 403, { exc_type: 'PermissionError' });
      const name = decodeURIComponent(url.pathname.slice('/api/resource/Purchase%20Invoice/'.length));
      if (!this.docs.has(name)) return sendJson(res, 404, { exc_type: 'DoesNotExistError' });
      const count = (this.getCounts.get(name) ?? 0) + 1;
      this.getCounts.set(name, count);
      this.beforeGet?.(name, count, this);
      const doc = this.docs.get(name);
      if (!doc) return sendJson(res, 404, { exc_type: 'DoesNotExistError' });
      this.options.timeline?.push(`erp:invoice:get:${user.id}:${name}`);
      return sendJson(res, 200, { data: structuredClone(doc) });
    }
    if (method === 'POST' && url.pathname === '/api/method/frappe.model.workflow.apply_workflow') {
      if (!user) return sendJson(res, 401, { exc_type: 'AuthenticationError' });
      this.applyAttempts += 1;
      if (!user.canWrite || !user.roles.includes(this.options.allowedRole)) {
        this.options.timeline?.push(`erp:apply:${user.id}:denied`);
        return sendJson(res, 403, { exc_type: 'PermissionError' });
      }
      let params: Record<string, unknown>;
      const contentType = String(req.headers['content-type'] ?? '');
      const raw = await readBody(req);
      if (contentType.includes('application/json')) {
        try {
          params = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return sendJson(res, 400, { exc_type: 'DataError' });
        }
      } else {
        params = Object.fromEntries(new URLSearchParams(raw));
      }
      let docParam: unknown = params.doc;
      if (typeof docParam === 'string') {
        try {
          docParam = JSON.parse(docParam);
        } catch {
          return sendJson(res, 400, { exc_type: 'DataError' });
        }
      }
      if (!docParam || typeof docParam !== 'object' || Array.isArray(docParam)) {
        return sendJson(res, 400, { exc_type: 'DataError' });
      }
      const docInput = docParam as Record<string, unknown>;
      const name = docInput.name;
      const action = params.action;
      if (docInput.doctype !== 'Purchase Invoice' || typeof name !== 'string' ||
        typeof action !== 'string') {
        return sendJson(res, 400, { exc_type: 'DataError' });
      }
      const current = this.docs.get(name);
      if (!current) return sendJson(res, 404, { exc_type: 'DoesNotExistError' });
      if (action !== this.options.action && action !== this.options.releaseAction) {
        this.options.timeline?.push(`erp:apply:${user.id}:${name}:rejected`);
        return sendJson(res, 417, { exc_type: 'WorkflowTransitionError' });
      }
      const isHold = action === this.options.action;
      const stateOk = isHold
        ? current[this.options.stateField] === this.options.eligibleState &&
          current[this.options.holdField] === 0
        : current[this.options.stateField] === this.options.heldState &&
          current[this.options.holdField] === 1;
      if (!stateOk) {
        this.options.timeline?.push(`erp:apply:${user.id}:${name}:rejected`);
        return sendJson(res, 417, { exc_type: 'WorkflowTransitionError' });
      }
      if (!(user.id === 'Administrator' || this.options.allowSelfApproval || user.id !== current.owner)) {
        this.options.timeline?.push(`erp:apply:${user.id}:${name}:rejected`);
        return sendJson(res, 417, { exc_type: 'WorkflowTransitionError' });
      }
      if (this.dropNextApplyResponseBeforeCommit) {
        this.dropNextApplyResponseBeforeCommit = false;
        this.options.timeline?.push(`erp:apply:${user.id}:${name}:lost-before`);
        req.socket.destroy();
        return;
      }
      const updated: ErpDoc = {
        ...current,
        [this.options.stateField]: isHold ? this.options.heldState : this.options.eligibleState,
        [this.options.holdField]: isHold ? 1 : 0,
        modified_by: user.id,
        modified: nextModified(current.modified, this.options.timeZone),
      };
      this.docs.set(name, updated);
      this.options.timeline?.push(`erp:apply:${user.id}:${name}:ok`);
      await this.afterApply?.(name, this);
      if (this.dropNextApplyResponseAfterCommit) {
        this.dropNextApplyResponseAfterCommit = false;
        req.socket.destroy();
        return;
      }
      return sendJson(res, 200, { message: structuredClone(updated) });
    }
    return sendJson(res, 404, { exc_type: 'NotFoundError' });
  }

  dropNextApplyResponseAfterCommit = false;
  dropNextApplyResponseBeforeCommit = false;
}

export function staffConfig(entry: {
  staff: StaffKey; role: StaffConfig['role']; zammad_user_id?: number; zammad_login?: string;
  erp_account?: { site_id: string; erp_user_id: string };
}): StaffConfig {
  return {
    staff: { ...entry.staff },
    role: entry.role,
    ...(entry.zammad_user_id === undefined ? {} : { zammad_user_id: entry.zammad_user_id }),
    ...(entry.zammad_login === undefined ? {} : { zammad_login: entry.zammad_login }),
    ...(entry.erp_account === undefined ? {} : { erp_account: { ...entry.erp_account } }),
  };
}

export function baseConfig(args: {
  labId: string; zammadBaseUrl: string; zammadOrgId: number;
  erpBaseUrl: string; siteId: string; company: string; timeZone: string;
  staff: StaffConfig[];
  overrides?: Partial<P03Config>;
}): P03Config {
  const config: P03Config = {
    v: '1.0',
    lab_id: args.labId,
    pins: { zammad: '7.3.1', erpnext: 'v16.64.0', frappe: 'v16.66.0' },
    runtime_verification: {
      verified_at: '2026-12-21T04:40:00.000000Z',
      evidence_ref: 'fixture-runtime-verification',
    },
    zammad: {
      instance_id: 'fixture-zammad',
      base_url: args.zammadBaseUrl,
      organization_id: args.zammadOrgId,
    },
    erp_site: {
      site_id: args.siteId,
      base_url: args.erpBaseUrl,
      company: args.company,
      time_zone: args.timeZone,
    },
    workflow: {
      site_id: args.siteId,
      state_field: 'workflow_state',
      hold_field: 'on_hold',
      eligible_state: 'Pending Hold Review',
      held_state: 'Approved Hold',
      action: 'Approve Hold',
      release_action: 'Release Hold',
      allowed_role: 'Accounts Manager',
      allow_self_approval: false,
      expected_post_docstatus: 1,
      payable_statuses: ['Unpaid', 'Overdue', 'Partly Paid'],
    },
    staff: args.staff,
  };
  return { ...config, ...args.overrides };
}

export function credentialSource(
  zammad: Map<string, string>, erp: Map<string, string>,
): P03CredentialSource {
  return {
    zammadToken(staff) {
      return zammad.get(`${staff.issuer}\u0000${staff.subject}`);
    },
    erpToken(staff) {
      return erp.get(`${staff.issuer}\u0000${staff.subject}`);
    },
  };
}

export async function disposableP03Db<T>(run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const dir = mkdtempSync('/tmp/ares-p03-');
  const data = join(dir, 'pg');
  const pidFile = join(data, 'postmaster.pid');
  const env = { PATH: process.env.PATH, LC_ALL: 'C' };
  const ctl = (...args: string[]) => execFileSync('pg_ctl', ['-D', data, ...args], { env, encoding: 'utf8' });
  const clean = () => {
    if (existsSync(pidFile)) ctl('-m', 'fast', '-w', 'stop');
    if (existsSync(pidFile)) throw new Error('P03 fixture PostgreSQL is still running');
    rmSync(dir, { recursive: true, force: true });
    console.error('P03 fixture PostgreSQL stopped; private socket and scratch cluster removed.');
  };
  process.once('exit', clean);
  let pool: pg.Pool | undefined;
  try {
    execFileSync('initdb', ['-D', data, '-U', 'ares_fixture', '--auth-local=trust',
      '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env });
    ctl('-l', join(dir, 'postgres.log'), '-o', `-c listen_addresses='' -k ${dir} -p 5432`, '-w', 'start');
    const pid = readFileSync(pidFile, 'utf8').split('\n')[0];
    console.error(`P03 fixture PostgreSQL PID ${pid}, socket ${dir}/.s.PGSQL.5432 (no TCP)`);
    pool = new pg.Pool({
      host: dir, port: 5432, user: 'ares_fixture', database: 'postgres',
      password: '', ssl: false, options: '-c search_path=public -c timezone=UTC',
    });
    await migrate(pool);
    await migrateP03(pool);
    return await run(pool);
  } finally {
    try {
      await pool?.end();
    } finally {
      process.off('exit', clean);
      clean();
    }
  }
}
