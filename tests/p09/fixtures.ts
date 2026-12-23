import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

// Loopback fakes for Kill Bill 0.24.22, Formance Stack v3.2.11 / Ledger v2.4.12
// and operator ERPNext v16.64.0 / Frappe v16.66.0. They implement only the documented
// request/response shapes the bridge relies on (recorded in docs/local-p09.md).
// No container, external network, real payment or real ledger is involved.

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture_listen_failed');
  return `http://127.0.0.1:${address.port}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(
  res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

// ---------------------------------------------------------------------------
// Kill Bill 0.24.22 + Payment Test plugin 8.0.1 (per-request plugin properties)
// ---------------------------------------------------------------------------

export const KB_SETTINGS = Object.freeze({
  apiKey: 'fixture-killbill-key',
  apiSecret: 'fixture-killbill-secret',
});

export type FakeKillBillAccount = {
  accountId: string;
  externalKey: string;
  currency: string;
  name: string;
};

export type FakeKillBillTransaction = {
  transactionId: string;
  transactionExternalKey: string | null;
  paymentId: string;
  transactionType: string;
  amount: number;
  currency: string;
  status: string;
  processedAmount: number;
  processedCurrency: string;
};

export type FakeKillBillPayment = {
  paymentId: string;
  accountId: string;
  paymentExternalKey: string;
  transactions: FakeKillBillTransaction[];
};

export type FakeKillBillInvoice = {
  invoiceId: string;
  externalKey: string;
  invoiceNumber: string;
  amount: number;
  currency: string;
  status: string;
};

type PaymentInput = {
  amount: number;
  currency: string;
  transactionType: string;
  transactionExternalKey: string;
};

const ACTION_PROPERTIES: Record<string, string> = {
  ACTION_RETURN_PLUGIN_STATUS_ERROR: 'PAYMENT_FAILURE',
  ACTION_RETURN_PLUGIN_STATUS_CANCELED: 'PLUGIN_FAILURE',
  ACTION_RETURN_PLUGIN_STATUS_PENDING: 'PENDING',
};

export class KillBillFake {
  readonly calls: Array<{
    method: string; path: string; createdBy: string | null; pluginProperties: string[];
  }> = [];
  readonly accounts = new Map<string, FakeKillBillAccount>();
  readonly payments = new Map<string, FakeKillBillPayment>();
  readonly invoices = new Map<string, FakeKillBillInvoice>();
  readonly paymentAttempts: Array<{
    transactionExternalKey: string; pluginProperties: string[]; status: string;
  }> = [];
  accountCreatePosts = 0;
  paymentTriggerPosts = 0;
  configureCalls = 0;
  down = false;
  dropPaymentResponseAfterCommitOnce = false;
  timeoutBeforeCommitOnce = false;
  baseUrl = '';
  private server?: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    this.baseUrl = await listen(this.server);
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = undefined;
  }

  accountByExternalKey(externalKey: string): FakeKillBillAccount | undefined {
    for (const account of this.accounts.values()) {
      if (account.externalKey === externalKey) return account;
    }
    return undefined;
  }

  seedInvoice(input: {
    externalKey: string; amount: number; currency?: string; status?: string; invoiceNumber?: string;
  }): string {
    const invoiceId = randomUUID();
    this.invoices.set(invoiceId, {
      invoiceId,
      externalKey: input.externalKey,
      invoiceNumber: input.invoiceNumber ?? `INV-${this.invoices.size + 1}`,
      amount: input.amount,
      currency: input.currency ?? 'USD',
      status: input.status ?? 'COMMITTED',
    });
    return invoiceId;
  }

  setTransactionStatus(transactionExternalKey: string, status: string): number {
    let changed = 0;
    for (const payment of this.payments.values()) {
      for (const tx of payment.transactions) {
        if (tx.transactionExternalKey === transactionExternalKey) {
          tx.status = status;
          changed += 1;
        }
      }
    }
    return changed;
  }

  paymentsForAccount(accountId: string): FakeKillBillPayment[] {
    return [...this.payments.values()].filter((payment) => payment.accountId === accountId);
  }

  private authorized(req: IncomingMessage): boolean {
    return req.headers['x-killbill-apikey'] === KB_SETTINGS.apiKey &&
      req.headers['x-killbill-apisecret'] === KB_SETTINGS.apiSecret;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const createdByHeader = req.headers['x-killbill-createdby'];
    const createdBy = typeof createdByHeader === 'string' ? createdByHeader : null;
    const pluginProperties = url.searchParams.getAll('pluginProperty');
    const body = await readBody(req);
    this.calls.push({ method, path: url.pathname, createdBy, pluginProperties });

    if (url.pathname === '/plugins/killbill-payment-test/configure') {
      this.configureCalls += 1;
      sendJson(res, 200, { ok: true });
      return;
    }
    if (this.down) {
      sendJson(res, 503, { error: 'fixture_down' });
      return;
    }
    if (!this.authorized(req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    // GET /1.0/kb/accounts?externalKey=...
    if (method === 'GET' && url.pathname === '/1.0/kb/accounts') {
      const externalKey = url.searchParams.get('externalKey');
      if (!externalKey) { sendJson(res, 400, { error: 'external_key_required' }); return; }
      const account = this.accountByExternalKey(externalKey);
      if (!account) { sendJson(res, 404, { error: 'account_not_found' }); return; }
      sendJson(res, 200, account);
      return;
    }
    // POST /1.0/kb/accounts
    if (method === 'POST' && url.pathname === '/1.0/kb/accounts') {
      const input = asRecord(JSON.parse(body || 'null'));
      if (!input || typeof input.externalKey !== 'string' || typeof input.currency !== 'string') {
        sendJson(res, 400, { error: 'invalid_account' });
        return;
      }
      if (!createdBy) { sendJson(res, 400, { error: 'created_by_required' }); return; }
      if (this.accountByExternalKey(input.externalKey)) {
        sendJson(res, 400, { error: 'external_key_exists' });
        return;
      }
      this.accountCreatePosts += 1;
      const account: FakeKillBillAccount = {
        accountId: randomUUID(),
        externalKey: input.externalKey,
        currency: input.currency,
        name: typeof input.name === 'string' ? input.name : input.externalKey,
      };
      this.accounts.set(account.accountId, account);
      sendJson(res, 201, account, { Location: `/1.0/kb/accounts/${account.accountId}` });
      return;
    }
    // GET /1.0/kb/accounts/:id
    const accountMatch = /^\/1\.0\/kb\/accounts\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && accountMatch) {
      const account = this.accounts.get(decodeURIComponent(accountMatch[1]!));
      if (!account) { sendJson(res, 404, { error: 'account_not_found' }); return; }
      sendJson(res, 200, account);
      return;
    }
    // GET /1.0/kb/accounts/:id/payments
    const paymentsMatch = /^\/1\.0\/kb\/accounts\/([^/]+)\/payments$/.exec(url.pathname);
    if (method === 'GET' && paymentsMatch) {
      const accountId = decodeURIComponent(paymentsMatch[1]!);
      if (!this.accounts.has(accountId)) { sendJson(res, 404, { error: 'account_not_found' }); return; }
      sendJson(res, 200, this.paymentsForAccount(accountId));
      return;
    }
    // POST /1.0/kb/accounts/:id/payments
    if (method === 'POST' && paymentsMatch) {
      await this.triggerPayment(req, res, decodeURIComponent(paymentsMatch[1]!), createdBy, pluginProperties, body);
      return;
    }
    // GET /1.0/kb/payments/:id
    const paymentMatch = /^\/1\.0\/kb\/payments\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && paymentMatch) {
      const payment = this.payments.get(decodeURIComponent(paymentMatch[1]!));
      if (!payment) { sendJson(res, 404, { error: 'payment_not_found' }); return; }
      sendJson(res, 200, payment);
      return;
    }
    // GET /1.0/kb/invoices/:id
    const invoiceMatch = /^\/1\.0\/kb\/invoices\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && invoiceMatch) {
      const invoice = this.invoices.get(decodeURIComponent(invoiceMatch[1]!));
      if (!invoice) { sendJson(res, 404, { error: 'invoice_not_found' }); return; }
      const account = this.accountByExternalKey(invoice.externalKey);
      if (!account) { sendJson(res, 404, { error: 'invoice_account_missing' }); return; }
      sendJson(res, 200, {
        invoiceId: invoice.invoiceId,
        accountId: account.accountId,
        invoiceNumber: invoice.invoiceNumber,
        amount: invoice.amount,
        currency: invoice.currency,
        status: invoice.status,
        balance: invoice.amount,
      });
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  }

  // Mirrors Payment Test 8.0.1 PaymentTestPluginApi.getAction("purchasePayment", properties):
  // a property matches only when its KEY is a TestingStates.Actions enum name and its VALUE is
  // empty, "*" or the exact plugin method name ("purchasePayment"). Unknown keys (for example
  // TEST_MODE) and non-matching values are ignored; no match returns PROCESSED (SUCCESS).
  private resolveScenario(pluginProperties: string[]): { status: string } {
    for (const entry of pluginProperties) {
      const index = entry.indexOf('=');
      const key = index <= 0 ? entry : entry.slice(0, index);
      const value = index <= 0 ? '' : entry.slice(index + 1);
      if (!(key in ACTION_PROPERTIES)) continue;
      if (value === '' || value === '*' || value === 'purchasePayment') {
        return { status: ACTION_PROPERTIES[key]! };
      }
    }
    return { status: 'SUCCESS' };
  }

  private async triggerPayment(
    req: IncomingMessage, res: ServerResponse, accountId: string, createdBy: string | null,
    pluginProperties: string[], body: string,
  ): Promise<void> {
    if (!this.accounts.has(accountId)) { sendJson(res, 404, { error: 'account_not_found' }); return; }
    const input = asRecord(JSON.parse(body || 'null')) as PaymentInput | null;
    if (!input || typeof input.amount !== 'number' || typeof input.currency !== 'string' ||
        typeof input.transactionType !== 'string' || typeof input.transactionExternalKey !== 'string') {
      sendJson(res, 400, { error: 'invalid_payment' });
      return;
    }
    if (!createdBy) { sendJson(res, 400, { error: 'created_by_required' }); return; }
    const scenario = this.resolveScenario(pluginProperties);
    this.paymentTriggerPosts += 1;
    this.paymentAttempts.push({
      transactionExternalKey: input.transactionExternalKey,
      pluginProperties: [...pluginProperties],
      status: scenario.status,
    });
    if (this.timeoutBeforeCommitOnce) {
      this.timeoutBeforeCommitOnce = false;
      req.socket.destroy();
      return;
    }
    const paymentId = randomUUID();
    const payment: FakeKillBillPayment = {
      paymentId,
      accountId,
      paymentExternalKey: input.transactionExternalKey,
      transactions: [{
        transactionId: randomUUID(),
        transactionExternalKey: input.transactionExternalKey,
        paymentId,
        transactionType: input.transactionType,
        amount: input.amount,
        currency: input.currency,
        status: scenario.status,
        processedAmount: input.amount,
        processedCurrency: input.currency,
      }],
    };
    this.payments.set(paymentId, payment);
    if (this.dropPaymentResponseAfterCommitOnce) {
      this.dropPaymentResponseAfterCommitOnce = false;
      res.socket?.destroy();
      return;
    }
    sendJson(res, 201, payment, { Location: `/1.0/kb/payments/${paymentId}` });
  }
}

// ---------------------------------------------------------------------------
// Formance Stack v3.2.11 / Ledger v2.4.12 (Ledger v2 API only)
// ---------------------------------------------------------------------------

export const FORMANCE_TOKEN = 'fixture-formance-token';

export type FakeFormanceTransaction = {
  id: number;
  postings: Array<{ source: string; destination: string; amount: number; asset: string }>;
  reference: string;
  metadata: Record<string, string>;
  timestamp: string;
  reverted: boolean;
};

type Posting = { source: string; destination: string; amount: number; asset: string };

export class FormanceFake {
  readonly calls: Array<{ method: string; path: string; query: string }> = [];
  readonly transactions: FakeFormanceTransaction[] = [];
  readonly postAttempts: Array<{
    idempotencyKey: string | null; reference: string | null; rawBody: string; outcome: string;
  }> = [];
  down = false;
  dropResponseAfterCommitOnce = false;
  failPostBeforeCommitOnce = false;
  baseUrl = '';
  private readonly idempotency = new Map<string, { rawBody: string; txId: number }>();
  private readonly balances = new Map<string, Map<string, { input: number; output: number }>>();
  private nextId = 1;
  private server?: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    this.baseUrl = await listen(this.server);
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = undefined;
  }

  transactionsFor(reference: string): FakeFormanceTransaction[] {
    return this.transactions.filter((tx) => tx.reference === reference);
  }

  volume(address: string, asset: string): { input: number; output: number; balance: number } | null {
    const entry = this.balances.get(address)?.get(asset);
    if (!entry) return null;
    return { input: entry.input, output: entry.output, balance: entry.input - entry.output };
  }

  postCount(): number {
    return this.postAttempts.length;
  }

  private applyPosting(posting: Posting): void {
    for (const [address, side] of [
      [posting.source, 'output'],
      [posting.destination, 'input'],
    ] as const) {
      let account = this.balances.get(address);
      if (!account) {
        account = new Map();
        this.balances.set(address, account);
      }
      let volume = account.get(posting.asset);
      if (!volume) {
        volume = { input: 0, output: 0 };
        account.set(posting.asset, volume);
      }
      volume[side] += posting.amount;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const body = await readBody(req);
    this.calls.push({ method, path: url.pathname, query: url.search });
    if (this.down) { sendJson(res, 503, { errorCode: 'INTERNAL' }); return; }
    if (req.headers.authorization !== `Bearer ${FORMANCE_TOKEN}`) {
      sendJson(res, 401, { errorCode: 'UNAUTHORIZED' });
      return;
    }
    // Only the Ledger v2 data plane exists on this fixture; any other API version is refused.
    const prefix = '/api/ledger/v2/';
    if (!url.pathname.startsWith(prefix)) {
      sendJson(res, 404, { errorCode: 'NOT_FOUND' });
      return;
    }
    const rest = url.pathname.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) { sendJson(res, 404, { errorCode: 'NOT_FOUND' }); return; }
    const ledger = rest.slice(0, slash);
    const suffix = rest.slice(slash);
    if (ledger !== 'copperline-platform-settlement') {
      sendJson(res, 404, { errorCode: 'NOT_FOUND' });
      return;
    }

    if (method === 'POST' && suffix === '/transactions') {
      this.handlePost(req, res, body);
      return;
    }
    if (method === 'GET' && suffix === '/transactions') {
      const query = url.searchParams.get('query');
      let reference: string | undefined;
      if (query) {
        try {
          const parsed = asRecord(JSON.parse(query));
          const match = parsed ? asRecord(parsed.$match) : null;
          if (match && typeof match.reference === 'string') reference = match.reference;
        } catch {
          sendJson(res, 400, { errorCode: 'VALIDATION' });
          return;
        }
      }
      const data = this.transactions
        .filter((tx) => (reference === undefined ? true : tx.reference === reference))
        .slice()
        .sort((a, b) => b.id - a.id);
      sendJson(res, 200, {
        resource: 'transactions',
        cursor: { pageSize: data.length, hasMore: false, data },
      });
      return;
    }
    const txMatch = /^\/transactions\/([0-9]+)$/.exec(suffix);
    if (method === 'GET' && txMatch) {
      const id = Number(txMatch[1]);
      const tx = this.transactions.find((entry) => entry.id === id);
      if (!tx) { sendJson(res, 404, { errorCode: 'NOT_FOUND' }); return; }
      sendJson(res, 200, { data: tx });
      return;
    }
    const accountMatch = /^\/accounts\/(.+)$/.exec(suffix);
    if (method === 'GET' && accountMatch) {
      const address = decodeURIComponent(accountMatch[1]!);
      const account = this.balances.get(address);
      if (!account) { sendJson(res, 404, { errorCode: 'NOT_FOUND' }); return; }
      const volumes: Record<string, { input: number; output: number; balance: number }> = {};
      for (const [asset, volume] of account) {
        volumes[asset] = { input: volume.input, output: volume.output, balance: volume.input - volume.output };
      }
      const now = new Date().toISOString();
      // Mirror Ledger v2.4.12: account volumes are only returned when explicitly expanded.
      const expand = url.searchParams.get('expand');
      const data: Record<string, unknown> = {
        address, metadata: {}, insertionDate: now, updatedAt: now, firstUsage: now,
      };
      if (expand === 'volumes') data.volumes = volumes;
      if (expand === 'effectiveVolumes') data.effectiveVolumes = volumes;
      sendJson(res, 200, { data });
      return;
    }
    sendJson(res, 404, { errorCode: 'NOT_FOUND' });
  }

  private handlePost(req: IncomingMessage, res: ServerResponse, body: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      this.postAttempts.push({ idempotencyKey: null, reference: null, rawBody: body, outcome: 'invalid_json' });
      sendJson(res, 400, { errorCode: 'VALIDATION' });
      return;
    }
    const input = asRecord(parsed);
    const keyHeader = req.headers['idempotency-key'];
    const idempotencyKey = typeof keyHeader === 'string' && keyHeader.length > 0 ? keyHeader : null;
    const reference = input && typeof input.reference === 'string' && input.reference.length > 0
      ? input.reference : null;
    if (!input || !idempotencyKey || !reference || !Array.isArray(input.postings) || input.postings.length === 0 ||
        !asRecord(input.metadata) || (input.force !== undefined && typeof input.force !== 'boolean')) {
      this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'invalid' });
      sendJson(res, 400, { errorCode: 'VALIDATION' });
      return;
    }
    const postings: Posting[] = [];
    for (const rawPosting of input.postings) {
      const posting = asRecord(rawPosting);
      if (!posting || typeof posting.source !== 'string' || typeof posting.destination !== 'string' ||
          typeof posting.asset !== 'string' || typeof posting.amount !== 'number' ||
          !Number.isInteger(posting.amount) || posting.amount < 0) {
        this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'invalid_posting' });
        sendJson(res, 400, { errorCode: 'VALIDATION' });
        return;
      }
      postings.push({
        source: posting.source, destination: posting.destination,
        amount: posting.amount, asset: posting.asset,
      });
    }
    const metadataInput = asRecord(input.metadata)!;
    const metadata: Record<string, string> = {};
    for (const [metaKey, metaValue] of Object.entries(metadataInput)) {
      if (typeof metaValue !== 'string') {
        this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'invalid_metadata' });
        sendJson(res, 400, { errorCode: 'VALIDATION' });
        return;
      }
      metadata[metaKey] = metaValue;
    }
    if (this.failPostBeforeCommitOnce) {
      this.failPostBeforeCommitOnce = false;
      this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'failed_before_commit' });
      sendJson(res, 503, { errorCode: 'INTERNAL' });
      return;
    }
    const cached = this.idempotency.get(idempotencyKey);
    if (cached) {
      if (cached.rawBody === body) {
        const tx = this.transactions.find((entry) => entry.id === cached.txId)!;
        this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'idempotency_hit' });
        sendJson(res, 200, { data: tx }, { 'Idempotency-Hit': 'true' });
        return;
      }
      this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'idempotency_conflict' });
      sendJson(res, 400, { errorCode: 'VALIDATION' });
      return;
    }
    if (this.transactions.some((tx) => tx.reference === reference)) {
      this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'reference_conflict' });
      sendJson(res, 409, { errorCode: 'CONFLICT' });
      return;
    }
    // Ledger v2.4.12 enforces sufficient funds on posting sources unless the body carries
    // `force: true` (V2PostTransaction.force).
    if (input.force !== true) {
      for (const posting of postings) {
        const volume = this.balances.get(posting.source)?.get(posting.asset);
        const available = volume ? volume.input - volume.output : 0;
        if (available < posting.amount) {
          this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'insufficient_fund' });
          sendJson(res, 400, { errorCode: 'INSUFFICIENT_FUND' });
          return;
        }
      }
    }
    const tx: FakeFormanceTransaction = {
      id: this.nextId++,
      postings,
      reference,
      metadata,
      timestamp: new Date().toISOString(),
      reverted: false,
    };
    for (const posting of postings) this.applyPosting(posting);
    this.transactions.push(tx);
    this.idempotency.set(idempotencyKey, { rawBody: body, txId: tx.id });
    if (this.dropResponseAfterCommitOnce) {
      this.dropResponseAfterCommitOnce = false;
      this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'dropped_after_commit' });
      res.socket?.destroy();
      return;
    }
    this.postAttempts.push({ idempotencyKey, reference, rawBody: body, outcome: 'posted' });
    sendJson(res, 200, { data: tx });
  }
}

// ---------------------------------------------------------------------------
// Operator ERPNext v16.64.0 / Frappe v16.66.0 (REST + frappe.client methods)
// ---------------------------------------------------------------------------

export const ERP_CREDENTIAL = 'fixture-erp-key:fixture-erp-secret';

type ErpDoc = Record<string, unknown>;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

class ErpRejection extends Error {
  constructor(readonly status: number, readonly excType: string, message: string) {
    super(message);
  }
}

export class OperatorErpFake {
  readonly calls: Array<{ method: string; path: string }> = [];
  readonly docs = new Map<string, Map<string, ErpDoc>>([
    ['Sales Invoice', new Map()],
    ['Payment Entry', new Map()],
    ['Journal Entry', new Map()],
  ]);
  down = false;
  dropInsertOnce: string | null = null;
  dropSubmitOnce: string | null = null;
  baseUrl = '';
  private sequence = 0;
  private server?: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    this.baseUrl = await listen(this.server);
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = undefined;
  }

  docsOf(doctype: string): ErpDoc[] {
    return [...(this.docs.get(doctype)?.values() ?? [])];
  }

  count(doctype: string): number {
    return this.docs.get(doctype)?.size ?? 0;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const body = await readBody(req);
    this.calls.push({ method, path: url.pathname });
    if (this.down) { sendJson(res, 503, { exc_type: 'ServiceUnavailable' }); return; }
    if (req.headers.authorization !== `token ${ERP_CREDENTIAL}`) {
      sendJson(res, 401, { exc_type: 'AuthenticationError' });
      return;
    }
    try {
      if (method === 'POST' && url.pathname === '/api/method/frappe.client.insert') {
        const doc = this.parseFormDoc(body);
        const inserted = this.insert(doc);
        const doctype = String(inserted.doctype);
        if (this.dropInsertOnce === doctype) {
          this.dropInsertOnce = null;
          res.socket?.destroy();
          return;
        }
        sendJson(res, 200, { message: inserted });
        return;
      }
      if (method === 'POST' && url.pathname === '/api/method/frappe.client.submit') {
        const doc = this.parseFormDoc(body);
        const submitted = this.submit(doc);
        const doctype = String(submitted.doctype);
        if (this.dropSubmitOnce === doctype) {
          this.dropSubmitOnce = null;
          res.socket?.destroy();
          return;
        }
        sendJson(res, 200, { message: submitted });
        return;
      }
      const listMatch = /^\/api\/resource\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && listMatch) {
        const doctype = decodeURIComponent(listMatch[1]!);
        const store = this.docs.get(doctype);
        if (!store) { sendJson(res, 404, { exc_type: 'DoesNotExistError' }); return; }
        const filters = this.parseFilters(url.searchParams.get('filters'));
        const fields = this.parseFields(url.searchParams.get('fields'));
        const limit = Number(url.searchParams.get('limit_page_length') ?? '20');
        const rows = [...store.values()]
          .filter((doc) => filters.every(([field, value]) => String(doc[field] ?? '') === value))
          .slice(0, Number.isFinite(limit) && limit > 0 ? limit : 20)
          .map((doc) => {
            if (fields.length === 0) return doc;
            const picked: ErpDoc = {};
            for (const field of fields) picked[field] = doc[field];
            return picked;
          });
        sendJson(res, 200, { data: rows });
        return;
      }
      const docMatch = /^\/api\/resource\/([^/]+)\/(.+)$/.exec(url.pathname);
      if (method === 'GET' && docMatch) {
        const doctype = decodeURIComponent(docMatch[1]!);
        const name = decodeURIComponent(docMatch[2]!);
        const doc = this.docs.get(doctype)?.get(name);
        if (!doc) { sendJson(res, 404, { exc_type: 'DoesNotExistError' }); return; }
        sendJson(res, 200, { data: doc });
        return;
      }
      sendJson(res, 404, { exc_type: 'NotFound' });
    } catch (error) {
      if (error instanceof ErpRejection) {
        sendJson(res, error.status, { exc_type: error.excType, message: error.message });
        return;
      }
      sendJson(res, 500, { exc_type: 'InternalError' });
    }
  }

  private parseFormDoc(body: string): ErpDoc {
    const params = new URLSearchParams(body);
    const raw = params.get('doc');
    if (!raw) throw new ErpRejection(417, 'MandatoryError', 'doc is required');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ErpRejection(417, 'InvalidJSON', 'doc is not valid JSON');
    }
    const doc = asRecord(parsed);
    if (!doc) throw new ErpRejection(417, 'MandatoryError', 'doc must be an object');
    return doc;
  }

  private parseFilters(raw: string | null): Array<[string, string]> {
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new ErpRejection(417, 'InvalidFilter', 'filters must be a list');
    const filters: Array<[string, string]> = [];
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 3 || entry[1] !== '=' || typeof entry[0] !== 'string') {
        throw new ErpRejection(417, 'InvalidFilter', 'only [field, "=", value] filters are supported');
      }
      filters.push([entry[0], String(entry[2])]);
    }
    return filters;
  }

  private parseFields(raw: string | null): string[] {
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
      throw new ErpRejection(417, 'InvalidField', 'fields must be a list of strings');
    }
    return parsed as string[];
  }

  private requiredString(doc: ErpDoc, field: string): string {
    const value = doc[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new ErpRejection(417, 'MandatoryError', `${field} is required`);
    }
    return value;
  }

  private requiredNumber(doc: ErpDoc, field: string, options: { allowZero?: boolean } = {}): number {
    const value = doc[field];
    if (!isNumber(value) || value < 0 || (!options.allowZero && value === 0)) {
      throw new ErpRejection(417, 'ValidationError', `${field} must be a positive number`);
    }
    return value;
  }

  private nextName(doctype: string): string {
    this.sequence += 1;
    const prefix = doctype === 'Sales Invoice' ? 'SINV' : doctype === 'Payment Entry' ? 'PAY' : 'JV';
    return `ACC-${prefix}-2026-${String(this.sequence).padStart(5, '0')}`;
  }

  private insert(incoming: ErpDoc): ErpDoc {
    const doctype = this.requiredString(incoming, 'doctype');
    const doc: ErpDoc = structuredClone(incoming);
    if (doctype === 'Sales Invoice') {
      this.requiredString(doc, 'customer');
      this.requiredString(doc, 'company');
      this.requiredString(doc, 'posting_date');
      this.requiredString(doc, 'currency');
      if (typeof doc.po_no !== 'string' || doc.po_no.length === 0) {
        throw new ErpRejection(417, 'MandatoryError', 'po_no external reference is required');
      }
      const items = doc.items;
      if (!Array.isArray(items) || items.length === 0) {
        throw new ErpRejection(417, 'MandatoryError', 'items are required');
      }
      let grandTotal = 0;
      for (const rawItem of items) {
        const item = asRecord(rawItem);
        if (!item) throw new ErpRejection(417, 'ValidationError', 'item must be an object');
        this.requiredString(item, 'item_code');
        this.requiredString(item, 'uom');
        this.requiredString(item, 'income_account');
        this.requiredString(item, 'cost_center');
        const qty = this.requiredNumber(item, 'qty');
        const rate = this.requiredNumber(item, 'rate');
        const amount = this.requiredNumber(item, 'amount');
        if (round2(qty * rate) !== round2(amount)) {
          throw new ErpRejection(417, 'ValidationError', 'item amount must equal qty * rate');
        }
        grandTotal = round2(grandTotal + amount);
      }
      doc.name = this.nextName(doctype);
      doc.docstatus = 0;
      doc.status = 'Draft';
      doc.grand_total = grandTotal;
      doc.net_total = grandTotal;
      doc.total = grandTotal;
      doc.rounded_total = grandTotal;
      doc.outstanding_amount = grandTotal;
      doc.paid_amount = 0;
      doc.currency = String(doc.currency);
      this.docs.get(doctype)!.set(String(doc.name), doc);
      return structuredClone(doc);
    }
    if (doctype === 'Payment Entry') {
      if (doc.payment_type !== 'Receive') {
        throw new ErpRejection(417, 'ValidationError', 'payment_type must be Receive');
      }
      this.requiredString(doc, 'posting_date');
      this.requiredString(doc, 'company');
      this.requiredString(doc, 'paid_from');
      this.requiredString(doc, 'paid_to');
      if (typeof doc.reference_no !== 'string' || doc.reference_no.length === 0) {
        throw new ErpRejection(417, 'MandatoryError', 'reference_no external reference is required');
      }
      if (doc.party_type !== 'Customer') {
        throw new ErpRejection(417, 'ValidationError', 'party_type must be Customer');
      }
      this.requiredString(doc, 'party');
      const paidAmount = this.requiredNumber(doc, 'paid_amount');
      const receivedAmount = this.requiredNumber(doc, 'received_amount');
      if (round2(paidAmount) !== round2(receivedAmount)) {
        throw new ErpRejection(417, 'ValidationError', 'paid_amount must equal received_amount');
      }
      const references = doc.references;
      if (!Array.isArray(references) || references.length === 0) {
        throw new ErpRejection(417, 'MandatoryError', 'references are required');
      }
      let allocatedTotal = 0;
      for (const rawReference of references) {
        const reference = asRecord(rawReference);
        if (!reference || reference.reference_doctype !== 'Sales Invoice') {
          throw new ErpRejection(417, 'ValidationError', 'reference_doctype must be Sales Invoice');
        }
        const invoiceName = this.requiredString(reference, 'reference_name');
        const allocated = this.requiredNumber(reference, 'allocated_amount');
        const invoice = this.docs.get('Sales Invoice')?.get(invoiceName);
        if (!invoice) throw new ErpRejection(417, 'LinkValidationError', 'Sales Invoice not found');
        if (Number(invoice.docstatus) !== 1) {
          throw new ErpRejection(417, 'ValidationError', 'Sales Invoice must be submitted');
        }
        if (!isNumber(invoice.outstanding_amount) || invoice.outstanding_amount + 0.001 < allocated) {
          throw new ErpRejection(417, 'ValidationError', 'allocated amount exceeds invoice outstanding');
        }
        allocatedTotal = round2(allocatedTotal + allocated);
      }
      if (allocatedTotal > paidAmount + 0.001) {
        throw new ErpRejection(417, 'ValidationError', 'allocated amount exceeds paid amount');
      }
      doc.name = this.nextName(doctype);
      doc.docstatus = 0;
      doc.status = 'Draft';
      doc.total_allocated_amount = allocatedTotal;
      doc.unallocated_amount = round2(paidAmount - allocatedTotal);
      this.docs.get(doctype)!.set(String(doc.name), doc);
      return structuredClone(doc);
    }
    if (doctype === 'Journal Entry') {
      if (doc.voucher_type !== 'Journal Entry') {
        throw new ErpRejection(417, 'ValidationError', 'voucher_type must be Journal Entry');
      }
      this.requiredString(doc, 'posting_date');
      this.requiredString(doc, 'company');
      if (typeof doc.cheque_no !== 'string' || doc.cheque_no.length === 0) {
        throw new ErpRejection(417, 'MandatoryError', 'cheque_no external reference is required');
      }
      const accounts = doc.accounts;
      if (!Array.isArray(accounts) || accounts.length < 2) {
        throw new ErpRejection(417, 'MandatoryError', 'at least two accounts are required');
      }
      let totalDebit = 0;
      let totalCredit = 0;
      let rowIdx = 0;
      for (const rawAccount of accounts) {
        rowIdx += 1;
        const account = asRecord(rawAccount);
        if (!account) throw new ErpRejection(417, 'ValidationError', 'account must be an object');
        this.requiredString(account, 'account');
        const debitIac = account.debit_in_account_currency === undefined
          ? 0 : account.debit_in_account_currency;
        const creditIac = account.credit_in_account_currency === undefined
          ? 0 : account.credit_in_account_currency;
        if (!isNumber(debitIac) || !isNumber(creditIac) || debitIac < 0 || creditIac < 0) {
          throw new ErpRejection(417, 'ValidationError', 'row amounts must be non-negative numbers');
        }
        // ERPNext v16.64.0 JournalEntry.validate order: validate_multi_currency sets
        // account_currency/exchange_rate, set_amounts_in_company_currency recomputes
        // debit/credit as debit_in_account_currency * exchange_rate, then
        // validate_debit_credit_amount rejects a row whose company-currency debit and
        // credit are both zero. A payload with only debit/credit is rejected.
        const exchangeRate = account.exchange_rate === undefined ? 1 : account.exchange_rate;
        if (!isNumber(exchangeRate) || exchangeRate <= 0) {
          throw new ErpRejection(417, 'ValidationError', 'exchange_rate must be a positive number');
        }
        const debit = round2(debitIac * exchangeRate);
        const credit = round2(creditIac * exchangeRate);
        if (debit === 0 && credit === 0) {
          throw new ErpRejection(
            417, 'ValidationError', `Row ${rowIdx}: Both Debit and Credit values cannot be zero`,
          );
        }
        if (debit > 0 && credit > 0) {
          throw new ErpRejection(
            417, 'ValidationError', 'You cannot credit and debit same account at the same time',
          );
        }
        account.debit = debit;
        account.credit = credit;
        totalDebit = round2(totalDebit + debit);
        totalCredit = round2(totalCredit + credit);
      }
      if (totalDebit !== totalCredit) {
        throw new ErpRejection(417, 'ValidationError', 'total debit must equal total credit');
      }
      doc.name = this.nextName(doctype);
      doc.docstatus = 0;
      doc.total_debit = totalDebit;
      doc.total_credit = totalCredit;
      doc.difference = 0;
      this.docs.get(doctype)!.set(String(doc.name), doc);
      return structuredClone(doc);
    }
    throw new ErpRejection(417, 'ValidationError', 'unsupported doctype');
  }

  private submit(incoming: ErpDoc): ErpDoc {
    const doctype = this.requiredString(incoming, 'doctype');
    const name = this.requiredString(incoming, 'name');
    const store = this.docs.get(doctype);
    const doc = store?.get(name);
    if (!doc) throw new ErpRejection(404, 'DoesNotExistError', 'document not found');
    if (Number(doc.docstatus) !== 0) {
      throw new ErpRejection(417, 'ValidationError', 'document is not a draft');
    }
    if (doctype === 'Sales Invoice') {
      doc.docstatus = 1;
      const outstanding = Number(doc.outstanding_amount);
      const total = Number(doc.grand_total);
      doc.status = outstanding <= 0 ? 'Paid' : (outstanding < total ? 'Partly Paid' : 'Unpaid');
      return structuredClone(doc);
    }
    if (doctype === 'Payment Entry') {
      const references = Array.isArray(doc.references) ? doc.references : [];
      for (const rawReference of references) {
        const reference = asRecord(rawReference);
        if (!reference) throw new ErpRejection(417, 'ValidationError', 'invalid reference');
        const invoiceName = this.requiredString(reference, 'reference_name');
        const invoice = this.docs.get('Sales Invoice')?.get(invoiceName);
        if (!invoice) throw new ErpRejection(417, 'LinkValidationError', 'Sales Invoice not found');
        if (Number(invoice.docstatus) !== 1) {
          throw new ErpRejection(417, 'ValidationError', 'Sales Invoice must be submitted');
        }
        const allocated = this.requiredNumber(reference, 'allocated_amount');
        if (!isNumber(invoice.outstanding_amount) || invoice.outstanding_amount + 0.001 < allocated) {
          throw new ErpRejection(417, 'ValidationError', 'allocated amount exceeds invoice outstanding');
        }
      }
      for (const rawReference of references) {
        const reference = rawReference as ErpDoc;
        const invoice = this.docs.get('Sales Invoice')!.get(String(reference.reference_name))!;
        const allocated = Number(reference.allocated_amount);
        invoice.outstanding_amount = round2(Number(invoice.outstanding_amount) - allocated);
        // ERPNext v16.64.0 updates only outstanding_amount/status for non-POS invoices;
        // paid_amount stays 0. Mirrors Sales Invoice.set_status.
        const outstanding = Number(invoice.outstanding_amount);
        const total = Number(invoice.grand_total);
        invoice.status = outstanding <= 0 ? 'Paid' : (outstanding < total ? 'Partly Paid' : 'Unpaid');
      }
      doc.docstatus = 1;
      doc.status = 'Submitted';
      return structuredClone(doc);
    }
    if (doctype === 'Journal Entry') {
      doc.docstatus = 1;
      doc.status = 'Submitted';
      return structuredClone(doc);
    }
    throw new ErpRejection(417, 'ValidationError', 'unsupported doctype');
  }
}
