// P12 local API process: P01 store, P08 bounded actions, P09 read-only billing
// bridge and P10 intervene bound to the scratch PostgreSQL cluster, two pinned
// manual API listeners (analyst and owner) and the local connector unix socket.
// Synthetic fixtures only; no hosted inference, deployment or provider call.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, unlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { Store } from '../../packages/core/store.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import { PaymentBridge } from '../../packages/p09/bridge.js';
import { Intervene } from '../../packages/p10/intervene.js';
import { listenConnector, connectorSocketName } from '../api/connector.js';
import { manualApi } from '../api/manual.js';
import {
  P12_CONNECTOR_SCOPE, P12_CONNECTOR_TOKEN, P12_OPERATOR, P12_OWNER, approvalSourceFromFile,
  fixtureConfig, fixtureCredentials, gitBranch, gitRevision, gitTree, p09FixtureConfig,
  readJsonFile, type ApiProcessConfig,
} from './common.js';

function fail(reason: string, detail?: unknown): never {
  console.error(JSON.stringify({ status: 'failed', process: 'p12-api', reason, detail }));
  process.exit(1);
}

const configPath = process.argv[2];
if (!configPath) fail('config_path_required');
const config = readJsonFile<ApiProcessConfig>(configPath);
const revision = gitRevision();
const pool = new pg.Pool({
  host: config.db.socket, port: config.db.port, user: config.db.user,
  database: config.db.database, password: '', ssl: false,
  options: '-c search_path=public -c timezone=UTC',
});
pool.on('error', (error) => {
  console.error(JSON.stringify({ status: 'pool_error', process: 'p12-api', pid: process.pid, error: error.message }));
});

const store = new Store(pool);
const actions = new BoundedActions({
  pool, config: fixtureConfig(config.erpBaseUrl), credentials: fixtureCredentials(),
  approvals: approvalSourceFromFile(config.approvalsPath),
});
const intervene = new Intervene({ pool, freshnessPath: pathToFileURL(config.freshnessPath) });
const bridge = new PaymentBridge({ pool, config: readJsonFile(config.p09ConfigPath) });

const operatorApi = manualApi(
  store, P12_OPERATOR, undefined, undefined, undefined, undefined, actions,
  undefined, bridge, undefined, undefined, intervene,
);
const ownerApi = manualApi(
  store, P12_OWNER, undefined, undefined, undefined, undefined, actions,
  undefined, bridge, undefined, undefined, intervene,
);

// Fixture-only loopback listener around the pinned manual API. The manual API
// keeps its in-process identity model; each local listener pins one actor.
type ManualApp = typeof operatorApi;
async function serveManual(app: ManualApp): Promise<{ url: string; close: () => Promise<void>;
  server: import('node:http').Server }> {
  async function collect(req: IncomingMessage): Promise<string> {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    return text;
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const body = await collect(req);
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (key === 'content-length' || key === 'connection' || value === undefined) continue;
          headers[key] = Array.isArray(value) ? value.join(', ') : value;
        }
        const response = await app.inject({
          method: (req.method ?? 'GET') as 'GET' | 'POST',
          url: req.url ?? '/',
          headers,
          payload: body.length ? body : undefined,
        });
        res.writeHead(response.statusCode, response.headers as Record<string, string>);
        res.end(response.rawPayload);
      } catch (error) {
        const payload = JSON.stringify({
          error: 'fixture_listener_failed',
          detail: error instanceof Error ? error.message : String(error),
        });
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(payload);
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  if (address.port === 3101 || address.port === 3102) throw new Error('reserved_port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    server,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

let connector: Awaited<ReturnType<typeof listenConnector>> | undefined;
let listeners: Array<Awaited<ReturnType<typeof serveManual>>> = [];
let shuttingDown = false;

async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([
    connector ? connector.close() : Promise.resolve(),
    ...listeners.map((listener) => listener.close()),
    operatorApi.close(), ownerApi.close(),
  ]);
  await pool.end().catch(() => {});
  process.exit(code);
}

process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });

try {
  const staleSocket = join(config.connectorDir, connectorSocketName);
  if (existsSync(staleSocket)) unlinkSync(staleSocket);
  connector = await listenConnector(config.connectorDir, store, {
    token: P12_CONNECTOR_TOKEN, scope: P12_CONNECTOR_SCOPE,
  });
  const operatorListener = await serveManual(operatorApi);
  listeners.push(operatorListener);
  const ownerListener = await serveManual(ownerApi);
  listeners.push(ownerListener);
  const operatorUrl = operatorListener.url;
  const ownerUrl = ownerListener.url;
  console.log('P12_API_READY ' + JSON.stringify({
    v: '1.0', pid: process.pid, git_revision: revision, git_tree: gitTree(),
    git_branch: gitBranch(), operator_url: operatorUrl, owner_url: ownerUrl,
    connector_dir: config.connectorDir, database: config.db.database, started_at: new Date().toISOString(),
  }));
} catch (error) {
  await fail('startup_failed', error instanceof Error ? error.message : String(error));
}

process.on('unhandledRejection', (error) => {
  console.error(JSON.stringify({
    status: 'unhandled_rejection', process: 'p12-api', pid: process.pid,
    error: error instanceof Error ? error.message : String(error),
  }));
});
