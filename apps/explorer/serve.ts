// Read-only static server for the anonymous frozen explorer.
// Serves only a fixed allowlist of exported files. No auth, no writes, no live
// query path and no cookies. GET /explore is the explorer page and GET /showcase
// returns the same frozen bundle the page loads as a static asset.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';

export const EXPLORER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'none'",
  "img-src 'none'",
  "font-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

// dist/apps/explorer/serve.js -> repository apps/explorer/
const STATIC_DIR = new URL('../../../apps/explorer/', import.meta.url);
const RESERVED_PORTS = new Set([3101, 3102]);

type Asset = { file: string; type: string };

const ROUTES: Record<string, Asset> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/explore': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/delegated-case.js': { file: 'delegated-case.js', type: 'text/javascript; charset=utf-8' },
  '/snapshot.js': { file: 'snapshot.js', type: 'text/javascript; charset=utf-8' },
  '/showcase': { file: 'snapshot.json', type: 'application/json; charset=utf-8' },
};

export type ExplorerServer = {
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
};

export async function createExplorerServer(options: {
  port?: number;
  host?: string;
  log?: (line: string) => void;
} = {}): Promise<ExplorerServer> {
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('the explorer server binds loopback only');
  const port = options.port ?? 0;
  if (RESERVED_PORTS.has(port)) throw new Error(`port ${port} is reserved and not used by the explorer`);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res, options.log);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    port: address.port,
    url: `http://${host}:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Security-Policy': EXPLORER_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

async function handle(
  req: IncomingMessage, res: ServerResponse, log?: (line: string) => void,
): Promise<void> {
  const method = req.method ?? 'GET';
  const rawUrl = req.url ?? '/';
  let url: URL;
  try {
    url = new URL(rawUrl, 'http://127.0.0.1');
  } catch {
    log?.(`${method} ${rawUrl} 400`);
    send(res, 400, {}, '{"error":"bad_request"}\n');
    return;
  }
  const redirect = url.pathname === '/explore/';
  const asset = ROUTES[url.pathname];
  const allowed = method === 'GET' || method === 'HEAD';
  const status = !allowed ? 405 : redirect ? 308 : asset ? 200 : 404;
  log?.(`${method} ${url.pathname} ${status}`);

  if (!allowed) {
    send(res, 405, { Allow: 'GET, HEAD' }, '{"error":"method_not_allowed"}\n');
    return;
  }
  if (redirect) {
    send(res, 308, { Location: `/explore${url.search}`, 'Content-Length': '0' }, '');
    return;
  }
  if (!asset) {
    send(res, 404, {}, '{"error":"not_found"}\n');
    return;
  }
  let body: string;
  try {
    body = await readFile(new URL(asset.file, STATIC_DIR), 'utf8');
  } catch {
    send(res, 503, {}, '{"error":"snapshot_unavailable"}\n');
    return;
  }
  res.writeHead(200, {
    'Content-Type': asset.type,
    'Content-Length': Buffer.byteLength(body),
    'Content-Security-Policy': EXPLORER_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function cliPort(argv: string[]): number {
  const index = argv.indexOf('--port');
  if (index === -1) return 0;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error('invalid --port');
  return value;
}

const isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  createExplorerServer({
    port: cliPort(process.argv.slice(2)),
    log: (line) => process.stdout.write(`${line}\n`),
  }).then((running) => {
    process.stdout.write(`Frozen explorer serving at ${running.url}/explore (PID ${process.pid})\n`);
    const stop = () => {
      running.close().then(() => process.exit(0));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch((error: unknown) => {
    process.stderr.write(`Explorer server failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
