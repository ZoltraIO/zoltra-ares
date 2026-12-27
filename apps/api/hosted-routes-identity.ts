// Hosted identity, profile and defender-chat routes.
import type { FastifyInstance, FastifyReply, FastifyRequest, InjectOptions } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { ChatMessageView } from '../../packages/contracts/p10.js';
import type { DefenderTurns } from '../../packages/p06/turns.js';
import type { HostedAppOptions } from './hosted-constants.js';
import { rejectionReply, type HostedManualApi } from './hosted-http.js';
import { profileLabel, validDisplayName, type ProfileRow } from './hosted-labels.js';
import { createIdentityRoute, type SessionActor } from './identity-route.js';

export type HostedIdentityRouteDeps = {
  options: HostedAppOptions;
  identity: ReturnType<typeof createIdentityRoute>;
  requireActor: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionActor | null>;
  actorApi: (actor: SessionActor) => HostedManualApi;
  profileRow: (lab: string, principalId: string) => Promise<ProfileRow | undefined>;
  defenderTurns: DefenderTurns;
};

export function registerHostedIdentityRoutes(app: FastifyInstance, deps: HostedIdentityRouteDeps) {
  const { options, identity, requireActor, actorApi, profileRow, defenderTurns } = deps;

  function profileView(actor: SessionActor, row: ProfileRow | undefined) {
    const role = actor.role;
    return {
      v: '1.0' as const,
      lab_id: actor.labId,
      principal_id: actor.principalId,
      role,
      defender_mode: 'manual' as const,
      display_name: profileLabel(actor.principalId, row),
      display_name_override: row?.display_name ?? null,
      can_manage_membership: role === 'owner',
      can_write: role !== 'viewer',
    };
  }

  async function proxyIdentity(req: FastifyRequest, reply: FastifyReply) {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || key === 'host' || key === 'content-length') continue;
      headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await identity.inject({
      method: req.method as InjectOptions['method'],
      url: req.url,
      headers,
      payload,
    });
    reply.code(response.statusCode).header('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      if (key.toLowerCase() === 'set-cookie') {
        const cookies = Array.isArray(value) ? value : [value];
        reply.header('set-cookie', cookies.map(String));
      } else {
        reply.header(key, value as string | string[]);
      }
    }
    return reply.send(response.rawPayload);
  }

  // ---------- Identity routes ----------
  app.all('/auth/*', async (req, reply) => proxyIdentity(req, reply));
  app.all('/api/v1/session', async (req, reply) => proxyIdentity(req, reply));

  // ---------- Hosted profile ----------
  app.get('/api/v1/me', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const row = await profileRow(actor.labId, actor.principalId);
    return reply.header('Cache-Control', 'no-store').send(profileView(actor, row));
  });

  app.patch('/api/v1/me', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(422).send({ error: 'invalid_profile_update' });
    }
    const keys = Object.keys(body as Record<string, unknown>);
    if (keys.length !== 1 || keys[0] !== 'display_name') {
      return reply.code(422).send({ error: 'invalid_profile_update' });
    }
    const value = (body as Record<string, unknown>).display_name;
    if (value === null) {
      await options.pool.query(`
        INSERT INTO hosted_profiles (lab_id, principal_id, display_name)
        VALUES ($1,$2,NULL)
        ON CONFLICT (lab_id, principal_id) DO UPDATE SET display_name=NULL, updated_at=clock_timestamp()`,
      [actor.labId, actor.principalId]);
      const row = await profileRow(actor.labId, actor.principalId);
      return reply.code(200).send(profileView(actor, row));
    }
    if (typeof value !== 'string') return reply.code(422).send({ error: 'invalid_display_name' });
    const trimmed = value.trim();
    if (!validDisplayName(trimmed)) return reply.code(422).send({ error: 'invalid_display_name' });
    const { rows: [binding] } = await options.pool.query<{ email: string }>(
      'SELECT email FROM identity_bindings WHERE lab_id=$1 AND principal_id=$2',
      [actor.labId, actor.principalId]);
    if (binding && binding.email.trim().toLowerCase() === trimmed.toLowerCase()) {
      return reply.code(422).send({ error: 'invalid_display_name' });
    }
    await options.pool.query(`
      INSERT INTO hosted_profiles (lab_id, principal_id, display_name)
      VALUES ($1,$2,$3)
      ON CONFLICT (lab_id, principal_id) DO UPDATE SET display_name=EXCLUDED.display_name, updated_at=clock_timestamp()`,
    [actor.labId, actor.principalId, trimmed]);
    const row = await profileRow(actor.labId, actor.principalId);
    return reply.code(200).send(profileView(actor, row));
  });

  // ---------- Defender chat replies (durable message turn) ----------
  // The analyst message is stored once in the private thread, then queued as a
  // durable defender message turn scoped to that case's evidence. The worker
  // advances it and writes the defender reply into the same thread; this route
  // returns the analyst message immediately and grants no approval or write.
  app.post('/api/v1/conversations/messages', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    const target = actorApi(actor);
    const headers: Record<string, string> = {};
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await target.inject({
      method: 'POST', url: '/api/v1/conversations/messages', headers, payload,
    });
    if (response.statusCode !== 200) {
      reply.code(response.statusCode);
      for (const [key, value] of Object.entries(response.headers)) {
        if (key.toLowerCase() === 'set-cookie' || value === undefined) continue;
        reply.header(key, value as string | string[]);
      }
      return reply.send(response.rawPayload);
    }
    const message = response.json<unknown>();
    if (!Value.Check(ChatMessageView, message)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    try {
      const { rows: [caseRow] } = await options.pool.query<{ evidence_ref: string }>(
        'SELECT evidence_ref::text AS evidence_ref FROM cases WHERE lab_id=$1 AND case_id::text=$2',
        [actor.labId, message.case_id]);
      const refs = caseRow ? [caseRow.evidence_ref] : [];
      if (caseRow && message.object_ref && message.object_ref !== caseRow.evidence_ref) {
        const { rows: [objectRow] } = await options.pool.query(`
          SELECT 1 FROM observations o
          JOIN cases c ON c.lab_id=o.lab_id AND c.case_id::text=$2
          WHERE o.lab_id=$1 AND o.ref::text=$3
            AND o.org_id=c.org_id AND o.source=c.source AND o.native_invoice_id=c.native_invoice_id`,
        [actor.labId, message.case_id, message.object_ref]);
        if (objectRow) refs.push(message.object_ref);
      }
      if (refs.length) {
        await defenderTurns.createMessageTurn({
          labId: actor.labId, caseId: message.case_id, threadId: message.thread_case_id,
          analystId: actor.principalId, messageId: message.message_id, text: message.body,
          objectRef: message.object_ref, evidenceRefs: refs,
        });
      }
    } catch (error) {
      return rejectionReply(reply, error);
    }
    return reply.send(message);
  });

}
