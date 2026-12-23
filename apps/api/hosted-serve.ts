// Hosted ARES entrypoint. Reads deployment configuration from the environment,
// connects to PostgreSQL, applies migrations 1 through 23, seeds the isolated
// Copperline lab when asked, and serves the authenticated console and API plus
// the frozen anonymous explorer on one HTTPS origin behind the platform proxy.
// With ARES_PROCESS=worker the same image runs the durable defender worker:
// committed observation arrivals are batched, persisted defender turns are
// advanced through the configured private defender origin, and (when P03/P08
// site configuration is present) autonomous standing-grant tool turns and due
// independent rechecks are advanced. No browser, viewer or prompt is required
// for the worker path.
import http from 'node:http';
import pg from 'pg';
import { WorkOsAuthKitProvider } from './identity-route.js';
import { HttpDefenderAdapter } from './defender-http.js';
import { runWorkerTick } from './hosted-worker-core.js';
import {
  applyHostedMigrations, createHostedApp, enqueueHostedDueRechecks, HOSTED_LAB,
  HOSTED_NATIVE_SCOPES, HostedApprovals, hostedConnectorDelivery, workosLogoutTarget,
} from './hosted.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { DefenderTurns } from '../../packages/p06/turns.js';

function fail(proc: string, reason: string): never {
  console.error(JSON.stringify({ status: 'failed', process: proc, reason }));
  process.exit(1);
}

function required(name: string, proc: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) fail(proc, `missing_${name}`);
  return value.trim();
}

const workerMode = (process.env.ARES_PROCESS || 'web').trim() === 'worker';
const processName = workerMode ? 'ares-hosted-worker' : 'ares-hosted';
const port = Number(process.env.PORT || '8080');
if (!Number.isInteger(port) || port < 1 || port > 65535) fail(processName, 'invalid_port');
if (port === 3101 || port === 3102) fail(processName, 'reserved_port');

const databaseUrl = required('DATABASE_URL', processName);
const labId = process.env.ARES_LAB_ID || HOSTED_LAB;
const host = process.env.ARES_HOST || '0.0.0.0';
const sslMode = process.env.ARES_DATABASE_SSL === 'require' ? { rejectUnauthorized: false } : false;

const pool = new pg.Pool({
  connectionString: databaseUrl,
  ssl: sslMode,
  max: Number(process.env.ARES_DB_POOL_MAX || '8'),
  options: '-c search_path=public -c timezone=UTC',
});
pool.on('error', (error) => {
  console.error(JSON.stringify({ status: 'pool_error', process: processName, pid: process.pid, error: error.message }));
});

const defenderOrigin = (process.env.ARES_DEFENDER_ORIGIN || '').trim();
const defenderToken = (process.env.ARES_DEFENDER_TOKEN || '').trim();
if (Boolean(defenderOrigin) !== Boolean(defenderToken)) fail(processName, 'incomplete_defender_config');

let shutdownStarted = false;

async function runWeb(): Promise<void> {
  const clientId = required('ARES_WORKOS_CLIENT_ID', processName);
  const clientSecret = required('ARES_WORKOS_CLIENT_SECRET', processName);
  const sessionSecret = required('ARES_SESSION_SECRET', processName);
  if (sessionSecret.length < 32) fail(processName, 'weak_session_secret');
  const publicOrigin = (process.env.ARES_PUBLIC_ORIGIN || 'https://ares.zoltra.io').replace(/\/$/, '');
  const redirectUri = process.env.ARES_REDIRECT_URI || `${publicOrigin}/auth/callback`;
  const connectorToken = (process.env.ARES_CONNECTOR_TOKEN || '').trim();
  const nativeTokensRaw = (process.env.ARES_NATIVE_CONNECTOR_TOKENS || '').trim();
  let nativeConnectors: Array<{ token: string; orgId: string; source: string }> | undefined;
  if (nativeTokensRaw) {
    try {
      const parsed: unknown = JSON.parse(nativeTokensRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      const entries = Object.entries(parsed as Record<string, unknown>);
      if (!entries.length) throw new Error();
      nativeConnectors = entries.map(([source, value]) => {
        const known = HOSTED_NATIVE_SCOPES.find((scope) => scope.source === source);
        if (!known || typeof value !== 'string' || !value.trim()) throw new Error();
        return { token: value.trim(), orgId: known.org_id, source };
      });
    } catch { fail(processName, 'invalid_native_connector_tokens'); }
  }
  const p03ConfigRaw = (process.env.ARES_P03_CONFIG || '').trim();
  let p03Config: unknown;
  if (p03ConfigRaw) {
    try { p03Config = JSON.parse(p03ConfigRaw); }
    catch { fail(processName, 'invalid_p03_config'); }
  }

  const provider = new WorkOsAuthKitProvider({
    clientId, clientSecret,
    ...(process.env.ARES_WORKOS_API_BASE ? { apiBase: process.env.ARES_WORKOS_API_BASE } : {}),
  });

  const hosted = await createHostedApp({
    pool, provider, sessionSecret, labId, redirectUri,
    providerLogoutUrl: (sessionId) => workosLogoutTarget(publicOrigin, sessionId),
    signOutReturnTo: `${publicOrigin}/explore`,
    seed: process.env.ARES_SEED !== '0',
    migrations: process.env.ARES_MIGRATE !== '0',
    ...(defenderOrigin && defenderToken ? { defender: { origin: defenderOrigin, token: defenderToken } } : {}),
    ...(connectorToken ? { connectorToken } : {}),
    ...(nativeConnectors ? { nativeConnectors } : {}),
    ...(p03Config !== undefined ? { p03Config } : {}),
  });

  const close = async (signal: string) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.error(JSON.stringify({ status: 'stopping', process: processName, signal, pid: process.pid }));
    try {
      await hosted.close();
    } finally {
      await pool.end().catch(() => undefined);
      process.exit(0);
    }
  };
  process.once('SIGTERM', () => { void close('SIGTERM'); });
  process.once('SIGINT', () => { void close('SIGINT'); });

  await hosted.app.listen({ host, port });
  console.log(JSON.stringify({
    status: 'ready', process: processName, port, lab_id: labId,
    public_origin: publicOrigin, defender_configured: Boolean(defenderOrigin),
    ingest_configured: Boolean(connectorToken),
    native_sources_configured: nativeConnectors?.map((entry) => entry.source) ?? [],
    p03_configured: p03Config !== undefined,
    git_commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.ARES_GIT_COMMIT ?? null,
  }));
}

async function runWorker(): Promise<void> {
  if (!defenderOrigin || !defenderToken) fail(processName, 'missing_ARES_DEFENDER_CONFIG');
  const intervalMs = Number(process.env.ARES_WORKER_INTERVAL_MS || '3000');
  if (!Number.isInteger(intervalMs) || intervalMs < 500 || intervalMs > 60000) fail(processName, 'invalid_worker_interval');
  if (process.env.ARES_MIGRATE !== '0') await applyHostedMigrations(pool);
  const p03ConfigRaw = (process.env.ARES_P03_CONFIG || '').trim();
  let p03Config: unknown;
  if (p03ConfigRaw) {
    try { p03Config = JSON.parse(p03ConfigRaw); }
    catch { fail(processName, 'invalid_p03_config'); }
  }

  const adapter = new HttpDefenderAdapter({ origin: defenderOrigin, token: defenderToken });
  const turns = new DefenderTurns({
    pool, adapter, commanderId: 'lab-defender', contextId: 'copperline-lab',
  });
  const batches = new DefenderBatches({
    pool, turns, labId, commanderId: 'lab-defender', contextId: 'copperline-lab',
  });
  const hostedNow = () => new Date().toISOString();
  const approvals = new HostedApprovals(pool, labId);
  let boundedActions: BoundedActions | undefined;
  let toolTurns: ToolTurns | undefined;
  if (p03Config !== undefined) {
    boundedActions = new BoundedActions({
      pool, config: p03Config, now: hostedNow,
      credentials: { zammadToken: () => undefined, erpToken: () => undefined },
      approvals,
      connector: hostedConnectorDelivery(labId),
    });
    toolTurns = new ToolTurns({ pool, actions: boundedActions, adapter, now: hostedNow });
  }
  const enqueueDueRechecks = p03Config !== undefined
    ? () => enqueueHostedDueRechecks(pool, labId) : undefined;
  let lastTick: {
    at: string; sources: number; batches_dispatched: number; turns: number;
    tool_turns: number; tool_turns_created: number; rechecks_enqueued: number; errors: number;
  } | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running = false;

  async function tick(): Promise<void> {
    if (running || stopped) return;
    running = true;
    try {
      const report = await runWorkerTick({
        pool, labId, turns, batches,
        ...(toolTurns ? { toolTurns } : {}),
        ...(p03Config !== undefined ? { approvals } : {}),
        ...(enqueueDueRechecks ? { enqueueDueRechecks } : {}),
      });
      lastTick = {
        at: report.at, sources: report.sources.length,
        batches_dispatched: report.batches_dispatched,
        turns: report.turns.length,
        tool_turns: report.tool_turns.length,
        tool_turns_created: report.tool_turns_created,
        rechecks_enqueued: report.rechecks_enqueued,
        errors: report.batch_errors.length +
          report.turns.filter((turn) => turn.outcome === 'error').length +
          report.tool_turns.filter((turn) => turn.outcome === 'error').length,
      };
      if (lastTick.batches_dispatched || report.turns.length || report.tool_turns.length ||
          report.tool_turns_created || report.rechecks_enqueued || lastTick.errors || report.batch_errors.length) {
        console.log(JSON.stringify({ status: 'worker_tick', process: processName, ...report }));
      }
    } catch (error) {
      console.error(JSON.stringify({
        status: 'worker_tick_failed', process: processName,
        reason: error instanceof Error ? error.message.slice(0, 200) : 'tick_failed',
      }));
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(() => { void tick(); }, intervalMs);
    }
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
      void pool.query('SELECT 1').then(() => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({
          status: 'ok', service: processName, database: 'ok', lab_id: labId,
          interval_ms: intervalMs, last_tick: lastTick,
          time: new Date().toISOString(),
          git_commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.ARES_GIT_COMMIT ?? null,
        }));
      }).catch(() => {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ status: 'unavailable', service: processName, database: 'unavailable' }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end('{"error":"not_found"}');
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  console.log(JSON.stringify({
    status: 'ready', process: processName, port, lab_id: labId, interval_ms: intervalMs,
    defender_configured: true,
    p03_configured: p03Config !== undefined,
    tool_turns_configured: toolTurns !== undefined,
    git_commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.ARES_GIT_COMMIT ?? null,
  }));
  void tick();

  const close = async (signal: string) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopped = true;
    if (timer) clearTimeout(timer);
    console.error(JSON.stringify({ status: 'stopping', process: processName, signal, pid: process.pid }));
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      await pool.end().catch(() => undefined);
      process.exit(0);
    }
  };
  process.once('SIGTERM', () => { void close('SIGTERM'); });
  process.once('SIGINT', () => { void close('SIGINT'); });
}

if (workerMode) {
  runWorker().catch((error: unknown) => fail(processName, error instanceof Error ? error.message.slice(0, 200) : 'startup_failed'));
} else {
  runWeb().catch((error: unknown) => fail(processName, error instanceof Error ? error.message.slice(0, 200) : 'startup_failed'));
}
