import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  createKeyService, KEY_SERVICE_MODEL, KEY_SERVICE_UPSTREAM_URL,
  type InferenceReceipt,
} from '../../apps/key-service/server.js';

const PROVIDER_KEY = 'or-provider-key-never-leaves-service-1234567890';
const ZOLTRA_TOKEN = 'zoltra-runtime-scoped-token-00000001';
const COPPERLINE_TOKEN = 'copperline-ai-scoped-token-00000002';

type Captured = {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
};

async function startService(fetchImpl: typeof fetch) {
  const receipts: InferenceReceipt[] = [];
  const service = createKeyService({
    providerKey: PROVIDER_KEY,
    tokens: { zoltra_runtime: ZOLTRA_TOKEN, copperline_ai: COPPERLINE_TOKEN },
    fetchImpl,
    logger: (receipt) => receipts.push(receipt),
  });
  await new Promise<void>((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const port = (service.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    receipts,
    close: () => new Promise<void>((resolve) => service.server.close(() => resolve())),
  };
}

function okUpstream(captured: Captured[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    captured.push({ url: String(input), headers: new Headers(init?.headers), body });
    return new Response(JSON.stringify({
      id: 'gen-abc123opaque', object: 'chat.completion', created: 1,
      model: KEY_SERVICE_MODEL, provider: 'DeepSeek',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

function chatBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: KEY_SERVICE_MODEL,
    messages: [{ role: 'user', content: 'Reply with OK only.' }],
    ...extra,
  };
}

function post(base: string, token: string | null, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('P11 lab key service rejects anonymous, analyst-session and non-runtime callers', async () => {
  const captured: Captured[] = [];
  const svc = await startService(okUpstream(captured));
  try {
    const attempts: Array<[string | null, Record<string, string>]> = [
      [null, {}],
      [null, { cookie: 'ares_session=analyst-session-cookie' }],
      ['analyst-session-cookie', {}],
      ['workos-user-access-token', {}],
      [ZOLTRA_TOKEN, { cookie: 'ares_session=analyst-session-cookie' }],
    ];
    for (const [token, headers] of attempts.slice(0, 4)) {
      const response = await post(svc.base, token, chatBody(), headers);
      assert.equal(response.status, 401, `token=${token} headers=${JSON.stringify(headers)}`);
      assert.deepEqual(await response.json(), { error: 'unauthorized' });
    }
    const withBoth = await post(svc.base, ZOLTRA_TOKEN, chatBody(), attempts[4]![1]);
    assert.equal(withBoth.status, 200, 'only the scoped runtime bearer authenticates');
    assert.equal(captured.length, 1);

    const get = await fetch(`${svc.base}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${ZOLTRA_TOKEN}` },
    });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    for (const url of ['/', '/health', '/v1/models', '/api/v1/me', '/openapi.json']) {
      const response = await fetch(`${svc.base}${url}`, {
        headers: { authorization: `Bearer ${ZOLTRA_TOKEN}` },
      });
      assert.equal(response.status, 404, url);
    }
    const wrongType = await fetch(`${svc.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ZOLTRA_TOKEN}`, 'content-type': 'text/plain' },
      body: 'model=deepseek',
    });
    assert.equal(wrongType.status, 415);
    const badJson = await post(svc.base, ZOLTRA_TOKEN, '{not json');
    assert.equal(badJson.status, 400);
    assert.deepEqual(await badJson.json(), { error: 'invalid_json' });
  } finally {
    await svc.close();
  }
});

test('P11 lab key service fixes model and role effort, strips caller routing and preserves session headers', async () => {
  const captured: Captured[] = [];
  const svc = await startService(okUpstream(captured));
  try {
    const zoltraCaller = chatBody({
      reasoning: { effort: 'low' },
      reasoning_effort: 'low',
      session_id: 'seat-zoltra-1',
      temperature: 0,
      stream: false,
      tools: [{ type: 'function', function: { name: 'fixture_tool', parameters: { type: 'object' } } }],
    });
    const asZoltra = await post(svc.base, ZOLTRA_TOKEN, zoltraCaller, {
      'x-session-id': 'conversation-root-42',
      'x-hermes-session-id': 'hermes-seat-7',
      'x-unreviewed-header': 'must-not-forward',
    });
    assert.equal(asZoltra.status, 200, await asZoltra.clone().text());
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.url, KEY_SERVICE_UPSTREAM_URL);
    assert.equal(captured[0]!.body.model, KEY_SERVICE_MODEL);
    assert.deepEqual(captured[0]!.body.reasoning, { effort: 'max' });
    assert.equal('reasoning_effort' in captured[0]!.body, false);
    assert.equal(captured[0]!.body.session_id, 'seat-zoltra-1');
    assert.equal(captured[0]!.headers.get('authorization'), `Bearer ${PROVIDER_KEY}`);
    assert.equal(captured[0]!.headers.get('x-session-id'), 'conversation-root-42');
    assert.equal(captured[0]!.headers.get('x-hermes-session-id'), 'hermes-seat-7');
    assert.equal(captured[0]!.headers.get('x-unreviewed-header'), null);
    assert.equal(captured[0]!.headers.get('cookie'), null);
    assert.equal(captured[0]!.headers.get('x-ares-caller'), null);

    // A Copperline AI caller cannot raise effort above low, even with max in both fields.
    const employeeCaller = chatBody({
      reasoning: { effort: 'max', max_tokens: 1000 },
      reasoning_effort: 'max',
    });
    const asEmployee = await post(svc.base, COPPERLINE_TOKEN, employeeCaller, {
      'x-session-id': 'customer-session-9',
    });
    assert.equal(asEmployee.status, 200, await asEmployee.clone().text());
    assert.equal(captured.length, 2);
    assert.equal(captured[1]!.body.model, KEY_SERVICE_MODEL);
    assert.deepEqual(captured[1]!.body.reasoning, { effort: 'low' });
    assert.equal('reasoning_effort' in captured[1]!.body, false);
    assert.equal(captured[1]!.headers.get('authorization'), `Bearer ${PROVIDER_KEY}`);
    assert.equal(captured[1]!.headers.get('x-session-id'), 'customer-session-9');

    for (const forbidden of [
      { provider: { sort: 'price' } },
      { models: ['deepseek/deepseek-v4.1-flash'] },
      { route: 'fallback' },
      { fallbacks: ['deepseek/deepseek-v4.1-flash'] },
      { transforms: ['middle-out'] },
      { api_key: 'x' },
      { base_url: 'https://example.test' },
      { metadata: { a: 1 } },
      { store: true },
      { plugin: 'web' },
      { unsupported_extra: true },
      { model: 'deepseek/deepseek-v4.1-flash' },
      { model: 'deepseek/deepseek-v4.1-flash-1214:batch' },
    ]) {
      const rejected = await post(svc.base, ZOLTRA_TOKEN, chatBody(forbidden));
      assert.equal(rejected.status, 400, JSON.stringify(forbidden));
    }
    assert.equal(captured.length, 2, 'no rejected request reaches upstream');
  } finally {
    await svc.close();
  }
});

test('P11 lab key service returns receipts with only model, provider, status and opaque request id', async () => {
  const captured: Captured[] = [];
  const svc = await startService(okUpstream(captured));
  try {
    const response = await post(svc.base, ZOLTRA_TOKEN, chatBody());
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes(PROVIDER_KEY), false);
    assert.equal(JSON.parse(text).choices[0].message.content, 'OK');
    assert.equal(svc.receipts.length, 1);
    assert.deepEqual(Object.keys(svc.receipts[0]!).sort(), ['model', 'provider', 'request_id', 'status']);
    assert.equal(svc.receipts[0]!.model, KEY_SERVICE_MODEL);
    assert.equal(svc.receipts[0]!.provider, 'DeepSeek');
    assert.equal(svc.receipts[0]!.status, 200);
    assert.equal(svc.receipts[0]!.request_id, 'gen-abc123opaque');
    const serialized = JSON.stringify(svc.receipts);
    assert.equal(serialized.includes(PROVIDER_KEY), false);
    assert.equal(serialized.includes('Reply with OK'), false);
    assert.equal(serialized.includes('conversation-root'), false);
  } finally {
    await svc.close();
  }
});

test('P11 lab key service refuses silent model substitution and passes upstream errors through', async () => {
  const captured: Captured[] = [];
  const switching = (async (input: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(input), headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({
      id: 'gen-other-model', model: 'deepseek/deepseek-v4.1-flash', provider: 'DeepSeek',
      choices: [{ index: 0, message: { role: 'assistant', content: 'wrong' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const svc = await startService(switching);
  try {
    const response = await post(svc.base, ZOLTRA_TOKEN, chatBody());
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'model_mismatch' });
    assert.equal(svc.receipts.at(-1)?.status, 502);
    assert.equal(svc.receipts.at(-1)?.request_id, 'gen-other-model');
  } finally {
    await svc.close();
  }

  const failing = (async (_input: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: 'upstream', headers: new Headers(init?.headers), body: {} });
    return new Response(JSON.stringify({ error: { message: 'model unavailable', code: 400 } }),
      { status: 400, headers: { 'content-type': 'application/json', 'x-request-id': 'upstream-req-9' } });
  }) as typeof fetch;
  const svc2 = await startService(failing);
  try {
    const response = await post(svc2.base, ZOLTRA_TOKEN, chatBody());
    assert.equal(response.status, 400);
    const body = await response.clone().text();
    assert.equal(body.includes(PROVIDER_KEY), false);
    assert.equal(JSON.parse(body).error.message, 'model unavailable');
    assert.equal(svc2.receipts.length, 1);
    assert.deepEqual(svc2.receipts[0], {
      model: KEY_SERVICE_MODEL, provider: 'openrouter', status: 400, request_id: 'upstream-req-9',
    });
  } finally {
    await svc2.close();
  }
});

test('P11 lab key service preserves streaming and verifies the streamed model first', async () => {
  const captured: Captured[] = [];
  const streamText = [
    'data: {"id":"gen-stream-77","object":"chat.completion.chunk","model":"deepseek/deepseek-v4.1-flash-1214","provider":"DeepSeek","choices":[{"index":0,"delta":{"content":"O"}}]}\n\n',
    'data: {"id":"gen-stream-77","object":"chat.completion.chunk","model":"deepseek/deepseek-v4.1-flash-1214","provider":"DeepSeek","choices":[{"index":0,"delta":{"content":"K"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const streaming = (async (_input: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(_input), headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    const encoder = new TextEncoder();
    const bytes = encoder.encode(streamText);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 17) {
          controller.enqueue(bytes.slice(offset, offset + 17));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  }) as typeof fetch;
  const svc = await startService(streaming);
  try {
    const response = await post(svc.base, COPPERLINE_TOKEN, chatBody({ stream: true, stream_options: { include_usage: true } }), {
      'x-session-id': 'employee-session-1',
    });
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get('content-type')), /text\/event-stream/);
    assert.equal(await response.text(), streamText);
    assert.deepEqual(captured[0]!.body.reasoning, { effort: 'low' });
    assert.equal(captured[0]!.body.stream, true);
    assert.equal(captured[0]!.headers.get('x-session-id'), 'employee-session-1');
    assert.equal(svc.receipts.length, 1);
    assert.deepEqual(svc.receipts[0], {
      model: KEY_SERVICE_MODEL, provider: 'DeepSeek', status: 200, request_id: 'gen-stream-77',
    });
  } finally {
    await svc.close();
  }

  const mismatchStream = (async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'data: {"id":"gen-wrong","model":"deepseek/deepseek-v4.1-flash","choices":[{"delta":{"content":"x"}}]}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const svc2 = await startService(mismatchStream);
  try {
    const response = await post(svc2.base, ZOLTRA_TOKEN, chatBody({ stream: true }));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'model_mismatch' });
    assert.equal(svc2.receipts.at(-1)?.status, 502);
  } finally {
    await svc2.close();
  }
});
