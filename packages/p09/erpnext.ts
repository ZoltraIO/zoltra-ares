import { P09AdapterFailure } from './errors.js';

// Operator ERPNext v16.64.0 / Frappe v16.66.0 client (token auth).
// API shapes relied on (see docs/local-p09.md):
//   GET  /api/resource/{DocType}?filters=<JSON [[field,"=",value]]>&fields=<JSON [...]>&limit_page_length=20
//        -> 200 { data: [ { ...fields } ] }
//   GET  /api/resource/{DocType}/{name} -> 200 { data: document } or 404 { exc_type: "DoesNotExistError" }
//   POST /api/method/frappe.client.insert  (form field doc=<JSON document>) -> 200 { message: document }
//   POST /api/method/frappe.client.submit  (form field doc=<JSON document>) -> 200 { message: document }
// Header: Authorization: token <api_key:api_secret>. Frappe REST has no Idempotency-Key header, so the
// bridge queries by its external reference fields (po_no / reference_no / bill_no) before every write.

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class OperatorErpClient {
  private readonly baseUrl: string;

  constructor(private readonly config: { base_url: string; credential: string }) {
    this.baseUrl = config.base_url.replace(/\/+$/, '');
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: 'application/json',
      Authorization: `token ${this.config.credential}`,
      ...extra,
    };
  }

  private async send(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}${path}`, init);
    } catch {
      throw new P09AdapterFailure('unknown');
    }
  }

  private static failure(status: number): P09AdapterFailure {
    if (status === 401 || status === 403) return new P09AdapterFailure('denied', status);
    if (status === 404) return new P09AdapterFailure('not_found', status);
    if (status === 408 || status === 429 || status >= 500) return new P09AdapterFailure('unknown', status);
    return new P09AdapterFailure('rejected', status);
  }

  private async discard(response: Response, status: number): Promise<never> {
    await response.body?.cancel().catch(() => undefined);
    throw OperatorErpClient.failure(status);
  }

  private async json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new P09AdapterFailure('invalid', response.status);
    }
  }

  async findDocs(
    doctype: string,
    filters: Array<[string, '=', string]>,
    fields: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const params = new URLSearchParams({
      filters: JSON.stringify(filters),
      fields: JSON.stringify(fields),
      limit_page_length: '20',
    });
    const response = await this.send(
      `/api/resource/${encodeURIComponent(doctype)}?${params.toString()}`,
      { method: 'GET', headers: this.headers() },
    );
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) throw new P09AdapterFailure('invalid', response.status);
    return parsed.data.map((row) => {
      if (!isRecord(row)) throw new P09AdapterFailure('invalid', response.status);
      return row;
    });
  }

  async getDoc(doctype: string, name: string): Promise<Record<string, unknown> | null> {
    const response = await this.send(
      `/api/resource/${encodeURIComponent(doctype)}/${encodeURIComponent(name)}`,
      { method: 'GET', headers: this.headers() },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed) || !isRecord(parsed.data)) throw new P09AdapterFailure('invalid', response.status);
    return parsed.data;
  }

  private async methodDoc(method: string, doc: Record<string, unknown>): Promise<Record<string, unknown>> {
    const form = new URLSearchParams({ doc: JSON.stringify(doc) }).toString();
    const response = await this.send(`/api/method/${method}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: form,
    });
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed) || !isRecord(parsed.message)) throw new P09AdapterFailure('invalid', response.status);
    return parsed.message;
  }

  async insertDoc(doc: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.methodDoc('frappe.client.insert', doc);
  }

  async submitDoc(doc: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.methodDoc('frappe.client.submit', doc);
  }
}
