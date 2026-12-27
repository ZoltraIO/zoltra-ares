// Static hosted console, frozen explorer, health and error handlers.
import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { EXPLORER_CSP } from '../explorer/serve.js';
import { HOSTED_CSP, type HostedAppOptions } from './hosted-constants.js';

const REPO_ROOT = new URL('../../../', import.meta.url);
const WEB_DIR = new URL('apps/web/', REPO_ROOT);
const WEB_HOSTED_DIR = new URL('apps/web-hosted/', REPO_ROOT);
const EXPLORER_DIR = new URL('apps/explorer/', REPO_ROOT);

export type HostedStaticRouteDeps = {
  options: HostedAppOptions;
  labId: string;
  nowMs: () => number;
};

export function registerHostedStaticRoutes(app: FastifyInstance, deps: HostedStaticRouteDeps) {
  const { options, labId, nowMs } = deps;

  // ---------- Static hosted console and frozen explorer ----------
  function sendText(reply: FastifyReply, status: number, type: string, body: string | Buffer,
    headers: Record<string, string>, head = false) {
    reply.code(status)
      .header('Content-Type', type)
      .header('Content-Length', Buffer.byteLength(body))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(headers)) reply.header(key, value);
    return reply.send(head ? undefined : body);
  }

  async function readAsset(dir: URL, file: string): Promise<string | Buffer> {
    try {
      return await readFile(new URL(file, dir));
    } catch {
      const error = new Error('asset_unavailable') as Error & { statusCode?: number };
      error.statusCode = 503;
      throw error;
    }
  }

  async function consolePage(req: FastifyRequest, reply: FastifyReply) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(reply, 405, 'text/plain; charset=utf-8', '{"error":"method_not_allowed"}\n',
        { Allow: 'GET, HEAD', 'Content-Security-Policy': HOSTED_CSP }, false);
    }
    let body: string | Buffer;
    try { body = await readAsset(WEB_HOSTED_DIR, 'index.html'); } catch {
      return sendText(reply, 503, 'text/plain; charset=utf-8', '{"error":"console_unavailable"}\n', { 'Content-Security-Policy': HOSTED_CSP });
    }
    return sendText(reply, 200, 'text/html; charset=utf-8', body, { 'Content-Security-Policy': HOSTED_CSP }, req.method === 'HEAD');
  }
  const STATIC_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
  function staticRoute(url: string, handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
    app.route({ method: [...STATIC_METHODS], url, handler });
  }
  staticRoute('/', consolePage);
  staticRoute('/shift', consolePage);

  function staticAsset(dir: URL, file: string, type: string, csp: string, _nonceName: string) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendText(reply, 405, 'text/plain; charset=utf-8', '{"error":"method_not_allowed"}\n',
          { Allow: 'GET, HEAD', 'Content-Security-Policy': csp });
      }
      let body: string | Buffer;
      try { body = await readAsset(dir, file); } catch {
        return sendText(reply, 503, 'text/plain; charset=utf-8', '{"error":"asset_unavailable"}\n', { 'Content-Security-Policy': csp });
      }
      return sendText(reply, 200, type, body, { 'Content-Security-Policy': csp }, req.method === 'HEAD');
    };
  }

  const consoleJs = staticAsset(WEB_HOSTED_DIR, 'console.js', 'text/javascript; charset=utf-8', HOSTED_CSP, 'console-js');
  const consoleCss = staticAsset(WEB_HOSTED_DIR, 'console.css', 'text/css; charset=utf-8', HOSTED_CSP, 'console-css');
  staticRoute('/console.js', consoleJs);
  staticRoute('/console.css', consoleCss);
  // Only these exact font files are served, so no path from a request reaches the disk.
  for (const font of ['hanken-grotesk', 'inter', 'jetbrains-mono']) {
    staticRoute(`/fonts/${font}.woff2`, staticAsset(WEB_HOSTED_DIR, `fonts/${font}.woff2`, 'font/woff2', HOSTED_CSP, `font-${font}`));
  }

  // The explorer is the exact frozen static bundle and nothing live.
  const explorerPage = staticAsset(EXPLORER_DIR, 'index.html', 'text/html; charset=utf-8', EXPLORER_CSP, 'explorer-page');
  staticRoute('/explore', explorerPage);
  app.all('/explore/', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(reply, 405, 'text/plain; charset=utf-8', '{"error":"method_not_allowed"}\n',
        { Allow: 'GET, HEAD', 'Content-Security-Policy': EXPLORER_CSP });
    }
    return sendText(reply, 308, 'text/plain; charset=utf-8', '', { Location: '/explore', 'Content-Security-Policy': EXPLORER_CSP }, true);
  });
  const explorerStyles = staticAsset(EXPLORER_DIR, 'styles.css', 'text/css; charset=utf-8', EXPLORER_CSP, 'explorer-styles');
  const explorerJs = staticAsset(EXPLORER_DIR, 'app.js', 'text/javascript; charset=utf-8', EXPLORER_CSP, 'explorer-js');
  const explorerSnapshotJs = staticAsset(EXPLORER_DIR, 'snapshot.js', 'text/javascript; charset=utf-8', EXPLORER_CSP, 'explorer-snapshot-js');
  const showcase = staticAsset(EXPLORER_DIR, 'snapshot.json', 'application/json; charset=utf-8', EXPLORER_CSP, 'showcase');
  staticRoute('/styles.css', explorerStyles);
  staticRoute('/app.js', explorerJs);
  staticRoute('/snapshot.js', explorerSnapshotJs);
  staticRoute('/showcase', showcase);

  app.get('/health', async (_req, reply) => {
    try {
      await options.pool.query('SELECT 1');
      return reply.header('Cache-Control', 'no-store').send({
        status: 'ok', service: 'ares-hosted', database: 'ok', lab_id: labId,
        time: new Date(nowMs()).toISOString(),
        git_commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.ARES_GIT_COMMIT ?? null,
      });
    } catch {
      return reply.code(503).header('Cache-Control', 'no-store').send({ status: 'unavailable', service: 'ares-hosted', database: 'unavailable' });
    }
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).header('Cache-Control', 'no-store').send({ error: 'not_found' }));
  app.setErrorHandler((error, _req, reply) => {
    const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
      ? (error as { statusCode: number }).statusCode : 500;
    if (status >= 400 && status < 500) {
      return reply.header('Cache-Control', 'no-store').code(status).send({ error: 'invalid_request' });
    }
    return reply.header('Cache-Control', 'no-store').code(500).send({ error: 'hosted_operation_failed' });
  });

}
