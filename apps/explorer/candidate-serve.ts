// Loopback-only server for one private, unapproved frozen export candidate.
// The case file stays outside the repository and is named when the server starts.
// The public explorer and the hosted app don't import this file or serve these routes.
import { createServer, type Server } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDelegatedExportCandidate, serializeDelegatedExportCandidateScript, type DelegatedExportCandidateBundle,
} from './bundle.js';
import { EXPLORER_CSP } from './serve.js';

// dist/apps/explorer/candidate-serve.js -> repository
const REPO_ROOT = new URL('../../../', import.meta.url);
const STATIC_DIR = new URL('apps/explorer/', REPO_ROOT);
const RESERVED_PORTS = new Set([3101, 3102]);

// The builder's own check refuses other kinds, approval claims and edited files.
export async function loadExportCandidate(path: string): Promise<DelegatedExportCandidateBundle> {
  const file = await realpath(path);
  const inside = relative(await realpath(fileURLToPath(REPO_ROOT)), file);
  if (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) {
    throw new Error('keep the private candidate file outside the repository');
  }
  return checkDelegatedExportCandidate(JSON.parse(await readFile(file, 'utf8')));
}

export async function createCandidateServer(options: {
  bundlePath: string; port?: number; log?: (line: string) => void;
}): Promise<{ server: Server; port: number; url: string; close: () => Promise<void> }> {
  const port = options.port ?? 0;
  if (RESERVED_PORTS.has(port)) throw new Error(`port ${port} is reserved and not used by the candidate page`);
  const bundle = await loadExportCandidate(options.bundlePath);
  const asset = async (name: string, type: string) => ({ type, body: await readFile(new URL(name, STATIC_DIR), 'utf8') });
  const routes = new Map([
    ['/candidate', await asset('candidate.html', 'text/html; charset=utf-8')],
    ['/styles.css', await asset('styles.css', 'text/css; charset=utf-8')],
    ['/delegated-case.js', await asset('delegated-case.js', 'text/javascript; charset=utf-8')],
    ['/candidate-page.js', await asset('candidate-page.js', 'text/javascript; charset=utf-8')],
    ['/candidate-data.js', { type: 'text/javascript; charset=utf-8', body: serializeDelegatedExportCandidateScript(bundle) }],
  ]);

  let hosts = new Set<string>();
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const found = routes.get(path);
    const read = req.method === 'GET' || req.method === 'HEAD';
    // A page on another name that resolves to loopback must not be able to read the file.
    const local = hosts.has(req.headers.host ?? '');
    const status = !local ? 403 : !read ? 405 : found ? 200 : 404;
    options.log?.(`${req.method} ${path} ${status}`);
    const body = status === 200 && found ? found.body : `${status}\n`;
    res.writeHead(status, {
      'Content-Type': status === 200 && found ? found.type : 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Content-Security-Policy': `${EXPLORER_CSP}; frame-ancestors 'none'`,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      ...(status === 405 ? { Allow: 'GET, HEAD' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const bound = (server.address() as AddressInfo).port;
  hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`]);
  return {
    server, port: bound, url: `http://127.0.0.1:${bound}/candidate`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  const arg = (name: string) => { const at = process.argv.indexOf(name); return at === -1 ? undefined : process.argv[at + 1]; };
  const bundlePath = arg('--bundle');
  const port = Number(arg('--port') ?? 0);
  if (!bundlePath || !Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write('Usage: node dist/apps/explorer/candidate-serve.js --bundle <file outside the repository> [--port <port>]\n');
    process.exitCode = 1;
  } else {
    createCandidateServer({ bundlePath, port, log: (line) => process.stdout.write(`${line}\n`) }).then((running) => {
      process.stdout.write(`Unapproved candidate at ${running.url} (PID ${process.pid})\n`);
      const stop = () => { void running.close().then(() => process.exit(0)); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }).catch((error: unknown) => {
      process.stderr.write(`Candidate server failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  }
}
