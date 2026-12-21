import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { AdapterFailure } from './errors.js';

const UserSchema = Type.Object({
  id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  login: Type.String({ minLength: 1, maxLength: 120 }),
});

const TicketSchema = Type.Object({
  id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  number: Type.String({ minLength: 1, maxLength: 40, pattern: '^[0-9A-Za-z-]+$' }),
  organization_id: Type.Union([Type.Integer({ minimum: 1, maximum: 2147483647 }), Type.Null()]),
  created_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  updated_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
});

const ArticleSchema = Type.Object({
  id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  ticket_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  created_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  updated_by_id: Type.Integer({ minimum: 1, maximum: 2147483647 }),
  origin_by_id: Type.Union([Type.Integer({ minimum: 1, maximum: 2147483647 }), Type.Null()]),
  sender: Type.String({ minLength: 1, maxLength: 60 }),
  type: Type.String({ minLength: 1, maxLength: 60 }),
  created_at: Type.String({ minLength: 1, maxLength: 40 }),
  body: Type.String({ maxLength: 4000 }),
  internal: Type.Boolean(),
});

export type ZammadUser = { id: number; login: string };
export type ZammadTicket = {
  id: number; number: string; organization_id: number | null;
  created_by_id: number; updated_by_id: number;
};
export type ZammadArticle = {
  id: number; ticket_id: number; created_by_id: number; updated_by_id: number;
  origin_by_id: number | null; sender: string; type: string; created_at: string;
  body: string; internal: boolean;
};

function failureFromStatus(status: number): AdapterFailure {
  if (status === 401 || status === 403) return new AdapterFailure('denied', status);
  if (status === 408 || status === 429 || status >= 500) return new AdapterFailure('unknown', status);
  return new AdapterFailure('rejected', status);
}

export class ZammadClient {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async request(
    method: 'GET' | 'POST', path: string, token: string, payload?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    } catch {
      throw new AdapterFailure('unknown');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw failureFromStatus(response.status);
    }
    try {
      const json: unknown = await response.json();
      return { status: response.status, json };
    } catch {
      throw new AdapterFailure(method === 'POST' ? 'unknown' : 'invalid', response.status);
    }
  }

  private get(path: string, token: string) {
    return this.request('GET', path, token);
  }

  async me(token: string): Promise<ZammadUser> {
    const { json } = await this.get('/api/v1/users/me', token);
    if (!Value.Check(UserSchema, json)) throw new AdapterFailure('invalid');
    return { id: json.id, login: json.login };
  }

  async ticket(token: string, ticketId: number): Promise<ZammadTicket> {
    const { json } = await this.get(`/api/v1/tickets/${ticketId}?expand=true`, token);
    if (!Value.Check(TicketSchema, json)) throw new AdapterFailure('invalid');
    return json;
  }

  async article(token: string, articleId: number): Promise<ZammadArticle> {
    const { json } = await this.get(`/api/v1/ticket_articles/${articleId}`, token);
    if (!Value.Check(ArticleSchema, json)) throw new AdapterFailure('invalid');
    return json;
  }

  async articlesByTicket(token: string, ticketId: number): Promise<ZammadArticle[]> {
    const { json } = await this.get(`/api/v1/ticket_articles/by_ticket/${ticketId}`, token);
    if (!Value.Check(Type.Array(ArticleSchema), json)) throw new AdapterFailure('invalid');
    return json;
  }

  // Native agent note, customer-visible; explicit type/sender matches the pinned Zammad 7.3.1 API contract.
  async createArticle(token: string, ticketId: number, body: string): Promise<ZammadArticle> {
    const { json } = await this.request('POST', '/api/v1/ticket_articles', token, {
      ticket_id: ticketId,
      body,
      type: 'note',
      sender: 'Agent',
      internal: false,
    });
    if (!Value.Check(ArticleSchema, json)) throw new AdapterFailure('unknown');
    return json;
  }
}
