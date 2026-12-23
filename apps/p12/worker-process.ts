// P12 local worker process: owns the bounded P08 action dispatch path and the
// periodic recheck loop. A control listener lets the harness dispatch requests,
// agent requests and decisions and optionally park a dispatch at a named hook
// so the process can be killed mid-dispatch. Synthetic fixtures only.
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import type { ActionView } from '../../packages/contracts/p08.js';
import {
  BoundedActions, runRecheckWorker,
  type AgentActor,
} from '../../packages/p08/actions.js';
import { Rejection } from '../../packages/core/store.js';
import {
  P12_AGENT, appendJsonLine, approvalSourceFromFile, fixtureConfig, fixtureCredentials,
  gitBranch, gitRevision, gitTree, readJsonFile, writeJsonPrivate,
  type WorkerProcessConfig,
} from './common.js';

type StopAt = 'before_dispatch' | 'write_intent' | 'native_call';
const STOP_POINTS: readonly StopAt[] = ['before_dispatch', 'write_intent', 'native_call'];

function fail(reason: string, detail?: unknown): never {
  console.error(JSON.stringify({ status: 'failed', process: 'p12-worker', reason, detail }));
  process.exit(1);
}

const configPath = process.argv[2];
if (!configPath) fail('config_path_required');
const config = readJsonFile<WorkerProcessConfig>(configPath);
const revision = gitRevision();
const pool = new pg.Pool({
  host: config.db.socket, port: config.db.port, user: config.db.user,
  database: config.db.database, password: '', ssl: false,
  options: '-c search_path=public -c timezone=UTC',
});
pool.on('error', (error) => {
  console.error(JSON.stringify({ status: 'pool_error', process: 'p12-worker', pid: process.pid, error: error.message }));
});

type StopPlan = { stopAt: StopAt; markerPath: string; requestId: string };
let stopPlan: StopPlan | null = null;
let parked: Record<string, unknown> | null = null;

async function stopHook(phase: StopAt, view: ActionView): Promise<void> {
  const plan = stopPlan;
  if (!plan || plan.stopAt !== phase) return;
  stopPlan = null;
  const marker = {
    v: '1.0', kind: 'p12_stop_marker', stop_at: phase, action_id: view.action_id,
    action_status: view.status, action_revision: view.revision, case_id: view.case_id,
    request_id: plan.requestId, pid: process.pid,
    git_revision: revision, git_tree: gitTree(), git_branch: gitBranch(),
    written_at: new Date().toISOString(),
  };
  writeJsonPrivate(plan.markerPath, marker);
  parked = marker;
  // Deliberately never resolves: the harness kills this process at the hook.
  await new Promise<void>(() => {});
}

const actions = new BoundedActions({
  pool, config: fixtureConfig(config.erpBaseUrl), credentials: fixtureCredentials(),
  approvals: approvalSourceFromFile(config.approvalsPath),
  beforeDispatch: (view) => stopHook('before_dispatch', view),
  afterWriteIntent: (view) => stopHook('write_intent', view),
  afterNativeCall: (view) => stopHook('native_call', view),
});

let ticking = false;
let tickCount = 0;
let lastTick: Record<string, unknown> | null = null;

async function runTick(trigger: 'timer' | 'request'): Promise<Record<string, unknown>> {
  const result = await runRecheckWorker(actions, { limit: 50 });
  tickCount += 1;
  const entry = {
    v: '1.0', event: 'recheck_tick', trigger, tick: tickCount, pid: process.pid,
    git_revision: revision, at: new Date().toISOString(),
    lab_id: result.lab_id, due: result.due, processed: result.processed,
    action_ids: result.runs.map((run) => run.action_id),
  };
  lastTick = entry;
  appendJsonLine(config.tickLogPath, entry);
  return entry;
}

const timer = setInterval(() => {
  if (ticking || shuttingDown) return;
  ticking = true;
  runTick('timer').catch((error) => {
    lastTick = {
      v: '1.0', event: 'recheck_tick_error', pid: process.pid, git_revision: revision,
      at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error),
    };
    appendJsonLine(config.tickLogPath, lastTick);
  }).finally(() => { ticking = false; });
}, config.recheckIntervalMs);

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function authorized(header: string | undefined): boolean {
  const supplied = Buffer.from(header ?? '');
  const expected = Buffer.from(`Bearer ${config.controlToken}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error('body_too_large');
  }
  return raw;
}

const server = createServer(async (req, res) => {
  try {
    if (!authorized(req.headers.authorization)) {
      return sendJson(res, 401, { ok: false, error: 'control_auth' });
    }
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/health') {
      return sendJson(res, 200, {
        ok: true, pid: process.pid, git_revision: revision, git_tree: gitTree(),
        git_branch: gitBranch(), parked: parked !== null, tick_count: tickCount,
        last_tick: lastTick, started_at: startedAt,
      });
    }
    if (req.method === 'POST' && url === '/recheck') {
      const entry = await runTick('request');
      return sendJson(res, 200, { ok: true, tick: entry });
    }
    if (req.method === 'POST' && url === '/dispatch') {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        return sendJson(res, 422, { ok: false, error: 'invalid_control_request' });
      }
      const kind = body.kind;
      const inputRequestId = body.input && typeof body.input === 'object' &&
        typeof (body.input as { request_id?: unknown }).request_id === 'string'
        ? (body.input as { request_id: string }).request_id : 'unknown';
      const requestId = typeof body.request_id === 'string' ? body.request_id : inputRequestId;
      let plan: StopPlan | null = null;
      if (body.stop_at !== undefined) {
        if (!STOP_POINTS.includes(body.stop_at as StopAt) || typeof body.marker_path !== 'string') {
          return sendJson(res, 422, { ok: false, error: 'invalid_stop_plan' });
        }
        plan = { stopAt: body.stop_at as StopAt, markerPath: body.marker_path, requestId };
      }
      if (plan) stopPlan = plan;
      try {
        let view: ActionView;
        if (kind === 'request') {
          const actor = body.actor as { labId: string; principalId: string } | undefined;
          const caseId = body.case_id;
          if (!actor || typeof caseId !== 'string') throw new Rejection(422, 'invalid_control_request');
          view = await actions.requestAction(actor, caseId, body.input);
        } else if (kind === 'agent') {
          const agent = (body.agent as AgentActor | undefined) ?? P12_AGENT;
          const caseId = body.case_id;
          if (typeof caseId !== 'string') throw new Rejection(422, 'invalid_control_request');
          view = await actions.requestAgentAction(agent, caseId, body.input);
        } else if (kind === 'decide') {
          const actor = body.actor as { labId: string; principalId: string } | undefined;
          const actionId = body.action_id;
          if (!actor || typeof actionId !== 'string') throw new Rejection(422, 'invalid_control_request');
          view = await actions.decideAction(actor, actionId, body.input);
        } else {
          throw new Rejection(422, 'invalid_control_request');
        }
        if (stopPlan === plan) stopPlan = null;
        return sendJson(res, 200, { ok: true, kind, view, parked: false });
      } catch (error) {
        if (stopPlan === plan) stopPlan = null;
        if (error instanceof Rejection) {
          return sendJson(res, error.status, { ok: false, error: error.code });
        }
        const statusCode = error && typeof error === 'object' && 'statusCode' in error &&
          typeof error.statusCode === 'number'
          ? error.statusCode : (error instanceof Error && 'code' in error && error.code === '23505' ? 409 : 500);
        return sendJson(res, statusCode, {
          ok: false, error: 'dispatch_failed',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  } catch (error) {
    return sendJson(res, 500, {
      ok: false, error: 'control_failed',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
});

let shuttingDown = false;
const startedAt = new Date().toISOString();

async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end().catch(() => {});
  process.exit(code);
}

process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });
process.on('unhandledRejection', (error) => {
  console.error(JSON.stringify({
    status: 'unhandled_rejection', process: 'p12-worker', pid: process.pid,
    error: error instanceof Error ? error.message : String(error),
  }));
});

try {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  if (address.port === 3101 || address.port === 3102) throw new Error('reserved_port');
  console.log('P12_WORKER_READY ' + JSON.stringify({
    v: '1.0', pid: process.pid, git_revision: revision, git_tree: gitTree(),
    git_branch: gitBranch(), control_url: `http://127.0.0.1:${address.port}`,
    database: config.db.database, recheck_interval_ms: config.recheckIntervalMs,
    tick_log: config.tickLogPath, started_at: startedAt,
  }));
} catch (error) {
  await fail('startup_failed', error instanceof Error ? error.message : String(error));
}
