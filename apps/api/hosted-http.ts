// Hosted HTTP reply helpers.
import type { FastifyReply, FastifyRequest, InjectOptions } from 'fastify';
import { Rejection } from '../../packages/core/store.js';
import { manualApi } from './manual.js';

export type HostedManualApi = ReturnType<typeof manualApi>;

export function rejectionReply(reply: FastifyReply, error: unknown) {
  if (error instanceof Rejection) {
    return reply.code(error.status).header('Cache-Control', 'no-store').send({ error: error.code });
  }
  throw error;
}

export async function proxyTo(target: ReturnType<typeof manualApi>, req: FastifyRequest, reply: FastifyReply) {
  const headers: Record<string, string> = {};
  if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
  const payload = req.body === undefined || req.body === null ? undefined
    : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
  const response = await target.inject({
    method: req.method as InjectOptions['method'],
    url: req.url,
    headers,
    payload,
  });
  reply.code(response.statusCode).header('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(response.headers)) {
    if (key.toLowerCase() === 'set-cookie' || value === undefined) continue;
    reply.header(key, value as string | string[]);
  }
  return reply.send(response.rawPayload);
}
