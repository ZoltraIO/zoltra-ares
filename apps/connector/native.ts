import { request as httpRequest } from 'node:http';
import { Value } from '@sinclair/typebox/value';
import { InvoiceObservation, type WorkflowConfig } from '../../packages/contracts/p03.js';
import { naiveLocalToUtc, nowUtc } from '../../packages/p03/time.js';

export type NativeErpConfig = {
  site_id: string;
  host_header: string;
  port: number;
  company: string;
  time_zone: string;
  workflow_state_field: string;
  workflow: WorkflowConfig;
  action: string;
  finance_user_id: string;
  finance_credential: string;
  billing_user_id: string;
  billing_credential: string;
};

export type NativeZammadConfig = {
  base_url: string;
  organization_id: number;
  support_token: string;
  support_user_id: number;
  support_login: string;
};

export type StoredArticle = {
  id: number;
  internal: boolean;
  sender: string;
  created_by_id: number;
  created_at: string;
  body: string;
};

export type ApplyKind = 'ok' | 'denied' | 'rejected' | 'unknown';

export type NativeAdapter = {
  erpConfig: NativeErpConfig;
  zammadConfig: NativeZammadConfig;
  erp: {
    loggedUser(credential: string): Promise<string>;
    readInvoice(credential: string, name: string): Promise<InvoiceObservation>;
    readOptionalInvoice(credential: string, name: string): Promise<InvoiceObservation | null>;
    applyWorkflow(invoiceName: string): Promise<ApplyKind>;
  };
  zammad: {
    me(): Promise<{ ok: boolean; id: number | null; login: string | null }>;
    ticket(ticketId: number): Promise<{ ok: boolean; id: number | null; organization_id: number | null }>;
    listReplyArticles(ticketId: number, body: string, authorId: number): Promise<StoredArticle[]>;
    createReplyArticle(
      ticketId: number, body: string, authorId: number, excludeArticleIds: number[],
    ): Promise<{ status: number; article: StoredArticle | null }>;
  };
};

function isoMs(value: unknown): string {
  const date = new Date(typeof value === 'string' ? value : '');
  if (Number.isNaN(date.getTime())) throw new Error('invalid_timestamp');
  return date.toISOString();
}

function storedArticle(raw: unknown): StoredArticle | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'number' || !Number.isInteger(item.id) || item.id < 1) return null;
  if (typeof item.body !== 'string') return null;
  if (typeof item.sender !== 'string' || !item.sender) return null;
  if (typeof item.created_by_id !== 'number' || !Number.isInteger(item.created_by_id)) return null;
  return {
    id: item.id,
    internal: item.internal === true,
    sender: item.sender,
    created_by_id: item.created_by_id,
    created_at: isoMs(item.created_at),
    body: item.body,
  };
}

export function createHttpNative(erpConfig: NativeErpConfig, zammadConfig: NativeZammadConfig): NativeAdapter {
  function erpRequest(method: 'GET' | 'POST', route: string, credential: string,
    payload?: { form?: Record<string, string> }) {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const headers: Record<string, string | number> = {
        Host: erpConfig.host_header,
        Authorization: `token ${credential}`,
        Accept: 'application/json',
      };
      let body: string | undefined;
      if (payload?.form) {
        body = new URLSearchParams(payload.form).toString();
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = httpRequest({
        hostname: '127.0.0.1', port: erpConfig.port, path: route, method, headers, timeout: 30000,
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(new Error('erp_timeout')); });
      req.end(body);
    });
  }

  async function zfetch(method: 'GET' | 'POST', route: string, payload?: unknown) {
    const response = await fetch(`${zammadConfig.base_url}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${zammadConfig.support_token}`,
        Accept: 'application/json',
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, json };
  }

  async function readInvoice(credential: string, name: string): Promise<InvoiceObservation> {
    const res = await erpRequest('GET', `/api/resource/Purchase%20Invoice/${encodeURIComponent(name)}`, credential);
    if (res.status !== 200) throw new Error(`erp_read_${res.status}`);
    const parsed = JSON.parse(res.text) as { data?: Record<string, unknown> };
    const raw = parsed?.data;
    if (!raw || raw.name !== name || raw.company !== erpConfig.company) throw new Error('erp_invoice_invalid');
    const state = raw[erpConfig.workflow_state_field];
    if (typeof state !== 'string' || !state) throw new Error('erp_invoice_state_missing');
    const currency = raw.currency;
    const outstandingCurrency = raw.party_account_currency;
    const observation: unknown = {
      site_id: erpConfig.site_id,
      name: raw.name,
      modified_local: raw.modified,
      time_zone: erpConfig.time_zone,
      modified_at: naiveLocalToUtc(String(raw.modified), erpConfig.time_zone),
      modified_by: raw.modified_by,
      owner: raw.owner,
      docstatus: raw.docstatus,
      status: raw.status,
      workflow_state: state,
      on_hold: raw.on_hold === 1,
      release_date: raw.release_date == null || raw.release_date === '' ? null : raw.release_date,
      hold_comment: raw.hold_comment ?? null,
      supplier: raw.supplier,
      bill_no: raw.bill_no ?? '',
      grand_total: raw.grand_total,
      outstanding_amount: raw.outstanding_amount,
      ...(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
      ...(typeof outstandingCurrency === 'string' && /^[A-Z]{3}$/.test(outstandingCurrency)
        ? { outstanding_currency: outstandingCurrency } : {}),
      is_return: raw.is_return === 1,
      is_paid: raw.is_paid === 1,
      observed_at: nowUtc(),
    };
    if (!Value.Check(InvoiceObservation, observation)) throw new Error('erp_observation_invalid');
    return observation;
  }

  async function listReplyArticles(ticketId: number, body: string, authorId: number): Promise<StoredArticle[]> {
    const list = await zfetch('GET', `/api/v1/ticket_articles/by_ticket/${ticketId}`);
    if (list.status !== 200 || !Array.isArray(list.json)) {
      throw new Error(`zammad_article_list_${list.status}`);
    }
    const matches: StoredArticle[] = [];
    for (const raw of list.json) {
      const article = storedArticle(raw);
      if (article && article.body === body && article.internal === false && article.created_by_id === authorId) {
        matches.push(article);
      }
    }
    return matches;
  }

  return {
    erpConfig,
    zammadConfig,
    erp: {
      async loggedUser(credential) {
        const res = await erpRequest('GET', '/api/method/frappe.auth.get_logged_user', credential);
        if (res.status !== 200) throw new Error(`erp_logged_user_${res.status}`);
        const parsed = JSON.parse(res.text) as { message?: unknown };
        if (typeof parsed?.message !== 'string') throw new Error('erp_logged_user_invalid');
        return parsed.message;
      },
      readInvoice,
      async readOptionalInvoice(credential, name) {
        try { return await readInvoice(credential, name); } catch { return null; }
      },
      async applyWorkflow(invoiceName) {
        try {
          const res = await erpRequest('POST', '/api/method/frappe.model.workflow.apply_workflow',
            erpConfig.finance_credential, {
              form: {
                doc: JSON.stringify({ doctype: 'Purchase Invoice', name: invoiceName }),
                action: erpConfig.action,
              },
            });
          if (res.status === 200) return 'ok';
          if (res.status === 401 || res.status === 403) return 'denied';
          if (res.status >= 500 || res.status === 408 || res.status === 429) return 'unknown';
          return 'rejected';
        } catch { return 'unknown'; }
      },
    },
    zammad: {
      async me() {
        const me = await zfetch('GET', '/api/v1/users/me');
        const body = me.json as { id?: unknown; login?: unknown } | null;
        const id = typeof body?.id === 'number' && Number.isInteger(body.id) ? body.id : null;
        const login = typeof body?.login === 'string' && body.login ? body.login : null;
        return { ok: me.status === 200 && id !== null && login !== null, id, login };
      },
      async ticket(ticketId) {
        const ticket = await zfetch('GET', `/api/v1/tickets/${ticketId}?expand=true`);
        const body = ticket.json as { id?: unknown; organization_id?: unknown } | null;
        const id = typeof body?.id === 'number' && Number.isInteger(body.id) ? body.id : null;
        const organizationId = typeof body?.organization_id === 'number' && Number.isInteger(body.organization_id)
          ? body.organization_id : null;
        return { ok: ticket.status === 200 && id !== null && organizationId !== null, id, organization_id: organizationId };
      },
      listReplyArticles,
      async createReplyArticle(ticketId, body, authorId, excludeArticleIds) {
        const created = await zfetch('POST', '/api/v1/ticket_articles', {
          ticket_id: ticketId, body, type: 'note', sender: 'Agent', internal: false,
        });
        const createdBody = created.json as { id?: unknown } | null;
        if (created.status === 201 && typeof createdBody?.id === 'number' && Number.isInteger(createdBody.id)) {
          const read = await zfetch('GET', `/api/v1/ticket_articles/${createdBody.id}`);
          const stored = read.status === 200 ? storedArticle(read.json) : storedArticle(created.json);
          if (stored && !excludeArticleIds.includes(stored.id)) return { status: created.status, article: stored };
        }
        // A historical article with the same body is never evidence that this
        // write created anything. Only a match outside the pre-existing set
        // can settle the attempt; zero or several leave it ambiguous.
        const fresh = (await listReplyArticles(ticketId, body, authorId))
          .filter((article) => !excludeArticleIds.includes(article.id));
        return { status: created.status, article: fresh.length === 1 ? fresh[0]! : null };
      },
    },
  };
}
