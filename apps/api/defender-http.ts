// Server-side HTTP client for the configured private lab defender origin
// (Defender contract 1.0). Only server composition constructs this from
// deployment configuration; no browser request, packet field or model output
// can supply the origin, lab or token. The lab and turn are bound to the path
// by construction and the reply body is returned as data for validation.
export type HttpDefenderOptions = {
  origin: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

const SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const MAX_REPLY_BYTES = 262144;

export function parseDefenderOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error('invalid_defender_origin');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('invalid_defender_origin');
  if (url.username || url.password || url.search || url.hash) throw new Error('invalid_defender_origin');
  if (url.pathname !== '/' && url.pathname !== '') throw new Error('invalid_defender_origin');
  return url.toString().replace(/\/+$/, '');
}

export class HttpDefenderAdapter {
  private readonly origin: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpDefenderOptions) {
    this.origin = parseDefenderOrigin(options.origin);
    if (typeof options.token !== 'string' || options.token.length < 16) throw new Error('invalid_defender_token');
    this.token = options.token;
    const timeoutMs = options.timeoutMs ?? 15000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new Error('invalid_defender_timeout');
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private url(lab: string, turn: string): string {
    if (!SEGMENT.test(lab) || !SEGMENT.test(turn)) throw new Error('invalid_turn_path');
    return `${this.origin}/v1/labs/${encodeURIComponent(lab)}/turns/${encodeURIComponent(turn)}`;
  }

  async handle(
    method: 'PUT' | 'GET' | 'DELETE', lab: string, turn: string, body?: unknown,
  ): Promise<{ status: number; body?: unknown }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: 'application/json',
    };
    const init: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await this.fetchImpl(this.url(lab, turn), init);
    const text = await response.text();
    if (text.length > MAX_REPLY_BYTES) throw new Error('defender_reply_too_large');
    let parsed: unknown;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    return { status: response.status, body: parsed };
  }
}
