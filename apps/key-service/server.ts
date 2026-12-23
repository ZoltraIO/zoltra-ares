// Isolated lab-only OpenRouter-compatible key service for the hosted ARES lab.
//
// One route: POST /v1/chat/completions. The provider key stays in this process
// only. Callers authenticate with a scoped lab credential mapped to a runtime
// role; the service fixes the model and reasoning effort per role, refuses
// caller-directed provider routing or model selection, preserves the session
// header and streaming, and logs only the non-secret receipt fields.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';

export const KEY_SERVICE_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const KEY_SERVICE_UPSTREAM_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const KEY_SERVICE_PROVIDER = 'openrouter';
export const KEY_SERVICE_ROLES = ['zoltra_runtime', 'copperline_ai'] as const;
export type KeyServiceRole = (typeof KEY_SERVICE_ROLES)[number];
export const KEY_SERVICE_EFFORT: Record<KeyServiceRole, 'max' | 'low'> = {
  zoltra_runtime: 'max',
  copperline_ai: 'low',
};

export type InferenceReceipt = {
  model: string;
  provider: string;
  status: number;
  request_id: string;
};

export type KeyServiceOptions = {
  providerKey: string;
  tokens: Partial<Record<KeyServiceRole, string>>;
  fetchImpl?: typeof fetch;
  logger?: (receipt: InferenceReceipt) => void;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_SESSION_HEADERS = ['x-session-id', 'x-hermes-session-id'] as const;

const TOP_LEVEL_ALLOWED = new Set([
  'model', 'messages', 'temperature', 'top_p', 'top_k', 'max_tokens', 'max_completion_tokens',
  'stream', 'stream_options', 'tools', 'tool_choice', 'parallel_tool_calls', 'stop',
  'presence_penalty', 'frequency_penalty', 'seed', 'response_format', 'logprobs', 'top_logprobs',
  'repetition_penalty', 'min_p', 'user', 'usage', 'include_reasoning',
  // Caller reasoning values are accepted then replaced with the fixed role effort.
  'reasoning', 'reasoning_effort', 'session_id',
]);

const TOP_LEVEL_DENIED = new Set([
  'provider', 'providers', 'models', 'transforms', 'route', 'routes', 'fallback', 'fallbacks',
  'order', 'allow_fallbacks', 'plugins', 'credentials', 'api_key', 'api_base', 'base_url',
  'auth', 'authorization', 'service_tier', 'web_search', 'web_extract', 'server_tools',
  'tool_servers', 'data_collection', 'store', 'metadata',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, error: string, extraHeaders: Record<string, string> = {}): void {
  sendJson(res, status, { error }, extraHeaders);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('body_too_large') as Error & { statusCode?: number };
      error.statusCode = 413;
      throw error;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type ValidationResult =
  | { ok: true; forward: Record<string, unknown>; stream: boolean }
  | { ok: false; status: number; error: string };

export function validateChatRequest(input: unknown, role: KeyServiceRole): ValidationResult {
  if (!isPlainObject(input)) return { ok: false, status: 400, error: 'request_body_not_object' };
  if (input.model !== KEY_SERVICE_MODEL) return { ok: false, status: 400, error: 'model_not_allowed' };
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    return { ok: false, status: 400, error: 'invalid_messages' };
  }
  for (const message of input.messages) {
    if (!isPlainObject(message) || typeof message.role !== 'string' || !message.role) {
      return { ok: false, status: 400, error: 'invalid_messages' };
    }
  }
  for (const key of Object.keys(input)) {
    if (key === 'model' || key === 'messages') continue;
    if (TOP_LEVEL_DENIED.has(key)) return { ok: false, status: 400, error: 'request_field_not_allowed' };
    if (!TOP_LEVEL_ALLOWED.has(key)) return { ok: false, status: 400, error: 'unsupported_request_field' };
  }
  if (input.stream !== undefined && typeof input.stream !== 'boolean') {
    return { ok: false, status: 400, error: 'invalid_stream' };
  }
  if (input.stream_options !== undefined) {
    if (!isPlainObject(input.stream_options)) return { ok: false, status: 400, error: 'invalid_stream_options' };
    for (const key of Object.keys(input.stream_options)) {
      if (key !== 'include_usage') return { ok: false, status: 400, error: 'unsupported_request_field' };
    }
    if (input.stream_options.include_usage !== undefined && typeof input.stream_options.include_usage !== 'boolean') {
      return { ok: false, status: 400, error: 'invalid_stream_options' };
    }
  }
  if (input.session_id !== undefined) {
    if (typeof input.session_id !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(input.session_id)) {
      return { ok: false, status: 400, error: 'invalid_session_id' };
    }
  }
  if (input.max_tokens !== undefined && (typeof input.max_tokens !== 'number' || !Number.isInteger(input.max_tokens) || input.max_tokens < 1)) {
    return { ok: false, status: 400, error: 'invalid_max_tokens' };
  }
  if (input.max_completion_tokens !== undefined &&
      (typeof input.max_completion_tokens !== 'number' || !Number.isInteger(input.max_completion_tokens) || input.max_completion_tokens < 1)) {
    return { ok: false, status: 400, error: 'invalid_max_completion_tokens' };
  }
  if (input.tools !== undefined && !Array.isArray(input.tools)) return { ok: false, status: 400, error: 'invalid_tools' };
  if (input.temperature !== undefined && (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature))) {
    return { ok: false, status: 400, error: 'invalid_temperature' };
  }
  if (input.top_p !== undefined && (typeof input.top_p !== 'number' || !Number.isFinite(input.top_p))) {
    return { ok: false, status: 400, error: 'invalid_top_p' };
  }

  const forward: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (key === 'reasoning' || key === 'reasoning_effort') continue;
    forward[key] = input[key];
  }
  forward.model = KEY_SERVICE_MODEL;
  forward.reasoning = { effort: KEY_SERVICE_EFFORT[role] };
  return { ok: true, forward, stream: input.stream === true };
}

function opaqueRequestId(value: unknown, fallbackPrefix: string): string {
  if (typeof value === 'string' && value.trim() && value.length <= 256) return value.trim();
  return `${fallbackPrefix}-${randomUUID()}`;
}

function sessionHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ALLOWED_SESSION_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.length <= 256 && /^[\x21-\x7e]+$/.test(value)) {
      headers[name] = value;
    }
  }
  return headers;
}

type UpstreamMeta = { id: string | null; model: string | null; provider: string | null };

function extractMeta(text: string, current: UpstreamMeta): UpstreamMeta {
  const next = { ...current };
  if (!next.id) {
    const match = /"id"\s*:\s*"([^"]{1,256})"/.exec(text);
    if (match) next.id = match[1] ?? null;
  }
  if (!next.model) {
    const match = /"model"\s*:\s*"([^"]{1,256})"/.exec(text);
    if (match) next.model = match[1] ?? null;
  }
  if (!next.provider) {
    const match = /"provider"\s*:\s*"([^"]{1,256})"/.exec(text);
    if (match) next.provider = match[1] ?? null;
  }
  return next;
}

export function createKeyService(options: KeyServiceOptions) {
  if (!options.providerKey || !options.providerKey.trim()) throw new Error('provider_key_required');
  const tokens = new Map<string, KeyServiceRole>();
  for (const role of KEY_SERVICE_ROLES) {
    const token = options.tokens[role];
    if (typeof token === 'string' && token.length >= 16) tokens.set(token, role);
  }
  if (!tokens.size) throw new Error('scoped_token_required');
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? ((receipt: InferenceReceipt) => { console.log(JSON.stringify(receipt)); });

  function authenticate(req: IncomingMessage): KeyServiceRole | null {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer ([^\s]+)$/.exec(header.trim());
    if (!match?.[1]) return null;
    const presented = digest(match[1]);
    let found: KeyServiceRole | null = null;
    for (const [token, role] of tokens) {
      if (timingSafeEqual(presented, digest(token))) found = role;
    }
    return found;
  }

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/v1/chat/completions') {
      sendError(res, 404, 'not_found');
      return;
    }
    if (method !== 'POST') {
      sendError(res, 405, 'method_not_allowed', { allow: 'POST' });
      return;
    }
    const role = authenticate(req);
    if (!role) {
      sendError(res, 401, 'unauthorized', { 'www-authenticate': 'Bearer' });
      return;
    }
    const contentType = req.headers['content-type'];
    if (typeof contentType !== 'string' || !contentType.toLowerCase().includes('application/json')) {
      sendError(res, 415, 'unsupported_media_type');
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      sendError(res, status, status === 413 ? 'body_too_large' : 'invalid_body');
      return;
    }
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(raw);
    } catch {
      sendError(res, 400, 'invalid_json');
      return;
    }
    const validated = validateChatRequest(parsedInput, role);
    if (!validated.ok) {
      sendError(res, validated.status, validated.error);
      return;
    }

    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    const upstreamHeaders: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${options.providerKey}`,
      accept: validated.stream ? 'text/event-stream' : 'application/json',
      ...sessionHeaders(req),
    };

    let upstream: Response;
    try {
      upstream = await fetchImpl(KEY_SERVICE_UPSTREAM_URL, {
        method: 'POST',
        headers: upstreamHeaders,
        body: JSON.stringify(validated.forward),
        signal: controller.signal,
      });
    } catch {
      logger({
        model: KEY_SERVICE_MODEL, provider: KEY_SERVICE_PROVIDER, status: 502,
        request_id: opaqueRequestId(null, 'req'),
      });
      if (!res.headersSent) sendError(res, 502, 'upstream_unavailable');
      return;
    }
    const upstreamRequestIdHeader = upstream.headers.get('x-request-id') ?? upstream.headers.get('x-generation-id');

    if (!upstream.ok) {
      let errorBody = '';
      try { errorBody = await upstream.text(); } catch { /* upstream body unreadable */ }
      let upstreamId: string | null = null;
      try {
        const parsed = JSON.parse(errorBody) as { id?: unknown };
        upstreamId = typeof parsed.id === 'string' ? parsed.id : null;
      } catch { /* non-JSON upstream error */ }
      logger({
        model: KEY_SERVICE_MODEL, provider: KEY_SERVICE_PROVIDER, status: upstream.status,
        request_id: opaqueRequestId(upstreamId ?? upstreamRequestIdHeader, 'upstream'),
      });
      if (errorBody) {
        res.writeHead(upstream.status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(errorBody),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(errorBody);
      } else {
        sendError(res, upstream.status, 'upstream_error');
      }
      return;
    }

    if (!validated.stream) {
      let text = '';
      try {
        text = await upstream.text();
      } catch {
        logger({
          model: KEY_SERVICE_MODEL, provider: KEY_SERVICE_PROVIDER, status: 502,
          request_id: opaqueRequestId(upstreamRequestIdHeader, 'req'),
        });
        sendError(res, 502, 'upstream_unavailable');
        return;
      }
      let parsed: Record<string, unknown> | null = null;
      try {
        const value: unknown = JSON.parse(text);
        parsed = isPlainObject(value) ? value : null;
      } catch { parsed = null; }
      const meta = extractMeta(text, {
        id: typeof parsed?.id === 'string' ? parsed.id : upstreamRequestIdHeader,
        model: typeof parsed?.model === 'string' ? parsed.model : null,
        provider: typeof parsed?.provider === 'string' ? parsed.provider : null,
      });
      const returnedModel = meta.model ?? KEY_SERVICE_MODEL;
      if (!parsed || (meta.model && meta.model !== KEY_SERVICE_MODEL)) {
        logger({
          model: returnedModel, provider: meta.provider ?? KEY_SERVICE_PROVIDER, status: 502,
          request_id: opaqueRequestId(meta.id, 'req'),
        });
        sendError(res, 502, meta.model ? 'model_mismatch' : 'upstream_invalid_response');
        return;
      }
      logger({
        model: returnedModel, provider: meta.provider ?? KEY_SERVICE_PROVIDER, status: 200,
        request_id: opaqueRequestId(meta.id, 'req'),
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(text);
      return;
    }

    const bodyStream = upstream.body as unknown as AsyncIterable<Uint8Array> | null;
    if (!bodyStream) {
      logger({
        model: KEY_SERVICE_MODEL, provider: KEY_SERVICE_PROVIDER, status: 502,
        request_id: opaqueRequestId(upstreamRequestIdHeader, 'req'),
      });
      sendError(res, 502, 'upstream_invalid_response');
      return;
    }
    const iterator = bodyStream[Symbol.asyncIterator]();
    const decoder = new TextDecoder();
    const buffered: Buffer[] = [];
    let scan = '';
    let meta: UpstreamMeta = {
      id: upstreamRequestIdHeader,
      model: null,
      provider: null,
    };
    let prefixDone = false;
    let logged = false;
    const emitReceipt = (status: number) => {
      if (logged) return;
      logged = true;
      logger({
        model: meta.model ?? KEY_SERVICE_MODEL,
        provider: meta.provider ?? KEY_SERVICE_PROVIDER,
        status,
        request_id: opaqueRequestId(meta.id, 'req'),
      });
    };

    // Buffer just enough of the first SSE event to verify the served model
    // before any bytes reach the client. No silent substitution is allowed.
    while (!prefixDone) {
      let next: IteratorResult<Uint8Array>;
      try {
        next = await iterator.next();
      } catch {
        emitReceipt(502);
        sendError(res, 502, 'upstream_unavailable');
        return;
      }
      if (next.done) {
        prefixDone = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      buffered.push(chunk);
      if (scan.length < 32768) scan += decoder.decode(chunk, { stream: true });
      meta = extractMeta(scan, meta);
      if (meta.model || scan.includes('\n\n') || scan.length >= 8192) prefixDone = true;
    }
    if (meta.model && meta.model !== KEY_SERVICE_MODEL) {
      emitReceipt(502);
      try { await iterator.return?.(); } catch { /* stream already closed */ }
      controller.abort();
      sendError(res, 502, 'model_mismatch');
      return;
    }
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    for (const chunk of buffered) {
      if (!res.write(chunk)) await new Promise<void>((resolve) => res.once('drain', resolve));
    }
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const chunk = Buffer.from(next.value);
        if (scan.length < 32768) meta = extractMeta(scan += decoder.decode(chunk, { stream: true }), meta);
        if (!res.write(chunk)) await new Promise<void>((resolve) => res.once('drain', resolve));
      }
      res.end();
      emitReceipt(upstream.status);
    } catch {
      emitReceipt(502);
      if (!res.writableEnded) res.end();
    }
  }

  const server: Server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, 'internal_error');
      else if (!res.writableEnded) res.end();
    });
  });
  return { server, handler };
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntry) {
  const port = Number(process.env.PORT || '8080');
  const host = process.env.HOST || '0.0.0.0';
  const fail = (reason: string): never => {
    console.error(JSON.stringify({ status: 'failed', service: 'ares-key-service', reason }));
    process.exit(1);
  };
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3101 || port === 3102) fail('invalid_port');
  const providerKey = (process.env.ZOLTRA_ARES_API_KEY ?? '').trim();
  const zoltraToken = (process.env.ARES_KEY_ZOLTRA_TOKEN ?? '').trim();
  const copperlineToken = (process.env.ARES_KEY_COPPERLINE_AI_TOKEN ?? '').trim();
  if (!providerKey) fail('missing_ZOLTRA_ARES_API_KEY');
  if (zoltraToken.length < 24) fail('weak_ARES_KEY_ZOLTRA_TOKEN');
  if (copperlineToken.length < 24) fail('weak_ARES_KEY_COPPERLINE_AI_TOKEN');
  if (zoltraToken === copperlineToken) fail('duplicate_scoped_tokens');
  let service: ReturnType<typeof createKeyService>;
  try {
    service = createKeyService({
      providerKey,
      tokens: { zoltra_runtime: zoltraToken, copperline_ai: copperlineToken },
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : 'startup_failed');
  }
  service!.server.listen(port, host, () => {
    console.log(JSON.stringify({ status: 'ready', service: 'ares-key-service', port }));
  });
  const stop = (signal: string) => {
    console.error(JSON.stringify({ status: 'stopping', service: 'ares-key-service', signal }));
    service!.server.close(() => process.exit(0));
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}
