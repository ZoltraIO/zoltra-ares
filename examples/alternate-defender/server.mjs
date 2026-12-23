#!/usr/bin/env node
// Standalone alternate defender example for the ARES public defender contract
// v1.0. Plain Node.js with no ARES or Zoltra imports: a separate process that
// receives persisted turns over HTTP PUT, reports accepted on GET, completes
// with one closed-world Finding or Message, and honors DELETE cancellation.
//
// Configuration (environment):
//   ARES_ALT_DEFENDER_TOKEN     required bearer token, at least 16 characters
//   ARES_ALT_DEFENDER_LAB       optional lab id allowlist (all labs when unset)
//   ARES_ALT_DEFENDER_HOST      bind address, default 127.0.0.1
//   ARES_ALT_DEFENDER_PORT      bind port, default 8787 (0 picks a free port)
//   ARES_ALT_DEFENDER_DELAY_MS  processing delay before GET completes, default 0
//
// State is held in memory for the life of the process. ARES persists each turn
// and resubmits the same packet when a GET sees 404 after a defender restart.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const MAX_BODY_BYTES = 262144;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function fail(message) {
  process.stderr.write(`${JSON.stringify({ status: 'failed', reason: message })}\n`);
  process.exit(2);
}

function isUtc(value) {
  if (typeof value !== 'string' || !UTC.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function isId(value) {
  return typeof value === 'string' && ID.test(value);
}

const token = process.env.ARES_ALT_DEFENDER_TOKEN ?? '';
if (token.length < 16) fail('token_missing_or_too_short');
const labAllowlist = (process.env.ARES_ALT_DEFENDER_LAB ?? '').trim();
if (labAllowlist && !isId(labAllowlist)) fail('invalid_lab_allowlist');
const host = (process.env.ARES_ALT_DEFENDER_HOST ?? '127.0.0.1').trim();
const port = Number(process.env.ARES_ALT_DEFENDER_PORT ?? '8787');
if (!Number.isInteger(port) || port < 0 || port > 65535) fail('invalid_port');
const delayMs = Number(process.env.ARES_ALT_DEFENDER_DELAY_MS ?? '0');
if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 600000) fail('invalid_delay_ms');

const turns = new Map();

function authorize(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function validPacket(lab, turn, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (body.v !== '1.0' || body.lab_id !== lab || body.turn_id !== turn) return false;
  if (!isUtc(body.created_at)) return false;
  if (body.kind !== 'observe' && body.kind !== 'message') return false;
  if (!Array.isArray(body.observations) || body.observations.length < 1 ||
      body.observations.length > 20) return false;
  for (const observation of body.observations) {
    if (!observation || typeof observation !== 'object' || Array.isArray(observation)) return false;
    if (!isId(observation.ref)) return false;
    if (!isUtc(observation.occurred_at) || !isUtc(observation.received_at)) return false;
    const subject = observation.subject;
    if (!subject || typeof subject !== 'object' || Array.isArray(subject)) return false;
    if (!isId(subject.org_id) || !isId(subject.source) || !isId(subject.native_invoice_id)) return false;
  }
  if (body.kind === 'message') {
    const conversation = body.conversation;
    if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)) return false;
    if (!isId(conversation.thread_id) || !isId(conversation.message_id)) return false;
  }
  return true;
}

function findingOutput(packet, turn) {
  const evidence = packet.observations[0];
  const operation = typeof evidence.operation === 'string' && evidence.operation
    ? evidence.operation.slice(0, 120) : 'record';
  const result = typeof evidence.result === 'string' && evidence.result
    ? evidence.result.slice(0, 80) : 'observed';
  return {
    output_id: `alt-finding-${turn}`.slice(0, 80),
    type: 'finding',
    evidence_refs: [evidence.ref],
    subject: {
      org_id: evidence.subject.org_id,
      source: evidence.subject.source,
      native_invoice_id: evidence.subject.native_invoice_id,
    },
    observed_behavior: `Packet record ${evidence.ref} observed`.slice(0, 400),
    severity: 'informational',
    why: `Alternate defender example read observation ${evidence.ref} (${operation}, result ${result}) from the packet and cited it without adding facts.`.slice(0, 400),
    contrary_evidence: [],
    uncertainty: 'Deterministic alternate defender example: no model inference or further investigation was performed.',
    mappings: [],
  };
}

function messageOutput(packet, turn) {
  const refs = [...new Set(packet.observations.map((observation) => observation.ref))].slice(0, 20);
  const answer = `Alternate defender example: the packet carries ${packet.observations.length} scoped observation(s): ${refs.join(', ')}. This read-only answer cites only packet records and grants no approval.`.slice(0, 1800);
  return {
    output_id: `alt-message-${turn}`.slice(0, 80),
    type: 'message',
    thread_id: packet.conversation.thread_id,
    message_id: packet.conversation.message_id,
    answer,
    evidence_refs: refs,
  };
}

function completedDocument(entry, now) {
  const { packet } = entry;
  return {
    v: '1.0',
    lab_id: packet.lab_id,
    turn_id: packet.turn_id,
    updated_at: now,
    status: 'completed',
    outputs: [
      packet.kind === 'message' ? messageOutput(packet, packet.turn_id) : findingOutput(packet, packet.turn_id),
    ],
  };
}

function sendJson(res, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

function logTurn(method, lab, turn, status, documentStatus) {
  process.stderr.write(`${JSON.stringify({
    event: 'turn', method, lab, turn, status, document_status: documentStatus ?? null,
  })}\n`);
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  return JSON.parse(text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 5 || parts[0] !== 'v1' || parts[1] !== 'labs' || parts[3] !== 'turns' ||
      !isId(parts[2]) || !isId(parts[4])) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  const lab = parts[2];
  const turn = parts[4];
  if (!authorize(req)) {
    logTurn(req.method ?? '', lab, turn, 401, null);
    sendJson(res, 401, { error: 'defender_auth_required' });
    return;
  }
  if (labAllowlist && lab !== labAllowlist) {
    logTurn(req.method ?? '', lab, turn, 403, null);
    sendJson(res, 403, { error: 'lab_not_allowed' });
    return;
  }
  const method = req.method ?? '';
  try {
    if (method === 'PUT') {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body_too_large';
        logTurn(method, lab, turn, tooLarge ? 413 : 422, null);
        sendJson(res, tooLarge ? 413 : 422, { error: 'invalid_packet' });
        return;
      }
      if (!validPacket(lab, turn, body)) {
        logTurn(method, lab, turn, 422, null);
        sendJson(res, 422, { error: 'invalid_packet' });
        return;
      }
      const existing = turns.get(turn);
      if (existing) {
        if (!isDeepStrictEqual(existing.packet, body)) {
          logTurn(method, lab, turn, 409, existing.document.status);
          sendJson(res, 409, { error: 'turn_conflict' });
          return;
        }
        logTurn(method, lab, turn, 200, existing.document.status);
        sendJson(res, 200, existing.document);
        return;
      }
      const accepted = {
        v: '1.0', lab_id: lab, turn_id: turn, updated_at: new Date().toISOString(), status: 'accepted',
      };
      turns.set(turn, {
        packet: structuredClone(body), document: accepted, readyAt: Date.now() + delayMs,
      });
      logTurn(method, lab, turn, 202, 'accepted');
      sendJson(res, 202, accepted);
      return;
    }
    if (method === 'GET') {
      const entry = turns.get(turn);
      if (!entry) {
        logTurn(method, lab, turn, 404, null);
        sendJson(res, 404, { error: 'turn_not_found' });
        return;
      }
      if (entry.document.status === 'accepted' || entry.document.status === 'running') {
        if (Date.now() >= entry.readyAt) {
          entry.document = completedDocument(entry, new Date().toISOString());
        }
      }
      logTurn(method, lab, turn, 200, entry.document.status);
      sendJson(res, 200, entry.document);
      return;
    }
    if (method === 'DELETE') {
      const entry = turns.get(turn);
      if (!entry) {
        logTurn(method, lab, turn, 404, null);
        sendJson(res, 404, { error: 'turn_not_found' });
        return;
      }
      if (entry.document.status === 'accepted' || entry.document.status === 'running') {
        entry.document = {
          v: '1.0', lab_id: lab, turn_id: turn, updated_at: new Date().toISOString(), status: 'cancelled',
        };
      }
      logTurn(method, lab, turn, 200, entry.document.status);
      sendJson(res, 200, entry.document);
      return;
    }
    logTurn(method, lab, turn, 405, null);
    sendJson(res, 405, { error: 'method_not_allowed' });
  } catch {
    logTurn(method, lab, turn, 500, null);
    sendJson(res, 500, { error: 'defender_internal_error' });
  }
});

server.listen(port, host, () => {
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  process.stdout.write(`${JSON.stringify({
    status: 'ready', origin: `http://${host}:${boundPort}`, lab: labAllowlist || null,
    delay_ms: delayMs,
  })}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
