// Hosted observation, entity, change, view, membership, controlled-ingest, authority and fallback routes.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { InvoiceDisputeRecord } from '../../packages/contracts/v1.js';
import { Rejection, type Store } from '../../packages/core/store.js';
import type { BoundedActions } from '../../packages/p08/actions.js';
import { HOSTED_CONTROLLED_CONNECTOR_ID, type HostedAppOptions } from './hosted-constants.js';
import { proxyTo, rejectionReply, type HostedManualApi } from './hosted-http.js';
import { fallbackMemberLabel, profileLabel, type HostedRole } from './hosted-labels.js';
import { caseView, type CaseRow } from './hosted-read-models.js';
import { decodeCursor, encodeCursor, observeRow, validViewFilters } from './hosted-records.js';
import type { SessionActor } from './identity-route.js';

const ControlledObservationInput = Type.Object({
  v: Type.Literal('1.0'),
  basis: Type.Literal('controlled_synthetic'),
  records: Type.Array(InvoiceDisputeRecord, { minItems: 1, maxItems: 60 }),
}, { additionalProperties: false });

export type HostedMiscRouteDeps = {
  options: HostedAppOptions;
  requireActor: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionActor | null>;
  actorApi: (actor: SessionActor) => HostedManualApi;
  labelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, string>>;
  caseRows: (lab: string, where?: string, params?: unknown[]) => Promise<CaseRow[]>;
};

export function registerHostedMiscRoutes(app: FastifyInstance, deps: HostedMiscRouteDeps) {
  const { options, requireActor, actorApi, labelsFor, caseRows } = deps;

  app.get<{ Params: { id: string } }>('/api/v1/observations/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    return proxyTo(actorApi(actor), req, reply);
  });

  app.get<{ Params: { id: string } }>('/api/v1/entities/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const parts = decodeURIComponent(req.params.id).split(':');
    if (parts.length !== 3 || parts.some((part) => !part)) {
      return reply.code(400).header('Cache-Control', 'no-store').send({ error: 'invalid_entity_id' });
    }
    const [orgId, source, nativeInvoiceId] = parts as [string, string, string];
    const { rows: observations } = await options.pool.query<{
      ref: string; record: Record<string, unknown>; received_at: Date;
      org_id: string; source: string; native_invoice_id: string;
    }>(`SELECT ref, record, received_at, org_id, source, native_invoice_id FROM observations
        WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4
        ORDER BY received_at, ref`, [actor.labId, orgId, source, nativeInvoiceId]);
    const cases = (await caseRows(actor.labId, 'AND c.org_id=$2 AND c.source=$3 AND c.native_invoice_id=$4',
      [orgId, source, nativeInvoiceId]));
    if (!observations.length && !cases.length) {
      return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'entity_not_found' });
    }
    const labels = await labelsFor(actor.labId, cases.map((row) => row.owner));
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      entity: { org_id: orgId, source, native_invoice_id: nativeInvoiceId },
      observations: observations.map((row) => observeRow(row)),
      cases: cases.map((row) => ({ ...caseView(row), owner_display_name: labels[row.owner] ?? fallbackMemberLabel(row.owner) })),
      labels,
    });
  });

  app.get('/api/v1/changes', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const query = req.query as { after?: string };
    const after = query.after ? decodeCursor(query.after) : null;
    if (query.after && !after) {
      return reply.code(400).header('Cache-Control', 'no-store').send({ error: 'invalid_cursor' });
    }
    const { rows } = await options.pool.query<{
      case_id: string; revision: number; principal_id: string; change: Record<string, unknown>; recorded_at: Date;
    }>(`
      SELECT h.case_id::text AS case_id, h.revision, h.principal_id, h.change, h.recorded_at
      FROM case_changes h WHERE h.lab_id=$1
      ${after ? 'AND (h.recorded_at, h.case_id::text, h.revision) > ($2::timestamptz, $3, $4)' : ''}
      ORDER BY h.recorded_at, h.case_id, h.revision LIMIT 100`,
    after ? [actor.labId, after.t, after.c, after.r] : [actor.labId]);
    const labels = await labelsFor(actor.labId, rows.map((row) => row.principal_id));
    const last = rows.at(-1);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      cursor: last ? encodeCursor({ recorded_at: last.recorded_at, case_id: last.case_id, revision: last.revision })
        : query.after ?? null,
      changes: rows.map((row) => ({
        case_id: row.case_id, revision: row.revision, principal_id: row.principal_id,
        principal_label: labels[row.principal_id] ?? fallbackMemberLabel(row.principal_id),
        change: row.change, recorded_at: row.recorded_at.toISOString(),
      })),
    });
  });

}

export type HostedMiscTailRouteDeps = {
  options: HostedAppOptions;
  requireActor: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionActor | null>;
  actorApi: (actor: SessionActor) => HostedManualApi;
  store: Store;
  labId: string;
  boundedActions: BoundedActions | undefined;
};

export function registerHostedMiscTailRoutes(app: FastifyInstance, deps: HostedMiscTailRouteDeps) {
  const { options, requireActor, actorApi, store, labId, boundedActions } = deps;

  // ---------- Personal views ----------
  app.get('/api/v1/views', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows } = await options.pool.query<{
      view_id: string; name: string; filters: unknown; created_at: Date;
    }>('SELECT view_id, name, filters, created_at FROM hosted_views WHERE lab_id=$1 AND principal_id=$2 ORDER BY created_at, view_id',
    [actor.labId, actor.principalId]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      views: rows.map((row) => ({ view_id: row.view_id, name: row.name, filters: row.filters, created_at: row.created_at.toISOString() })),
    });
  });

  app.post('/api/v1/views', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const body = req.body as { name?: unknown; filters?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.name !== 'string' || !body.name.trim() || [...body.name.trim()].length > 80 ||
        !validViewFilters(body.filters)) {
      return reply.code(422).header('Cache-Control', 'no-store').send({ error: 'invalid_view' });
    }
    const viewId = `view-${randomUUID()}`;
    const name = body.name.trim();
    const filters = body.filters;
    const { rows: [row] } = await options.pool.query<{ created_at: Date }>(`
      INSERT INTO hosted_views (lab_id, principal_id, view_id, name, filters)
      VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING created_at`,
    [actor.labId, actor.principalId, viewId, name, JSON.stringify(filters)]);
    return reply.code(201).header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, view_id: viewId, name, filters, created_at: row!.created_at.toISOString(),
    });
  });

  app.delete<{ Params: { id: string } }>('/api/v1/views/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rowCount } = await options.pool.query(
      'DELETE FROM hosted_views WHERE lab_id=$1 AND principal_id=$2 AND view_id=$3',
      [actor.labId, actor.principalId, req.params.id]);
    if (!rowCount) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'view_not_found' });
    return reply.header('Cache-Control', 'no-store').send({ v: '1.0', lab_id: actor.labId, deleted: true, view_id: req.params.id });
  });

  // ---------- Membership ----------
  app.get('/api/v1/members', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows } = await options.pool.query<{
      principal_id: string; role: HostedRole; revoked_at: Date | null;
      given_name: string | null; family_name: string | null; display_name: string | null;
    }>(`
      SELECT m.principal_id, m.role, m.revoked_at, p.given_name, p.family_name, p.display_name
      FROM memberships m LEFT JOIN hosted_profiles p ON p.lab_id=m.lab_id AND p.principal_id=m.principal_id
      WHERE m.lab_id=$1 ORDER BY m.principal_id`, [actor.labId]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      members: rows.map((row) => ({
        principal_id: row.principal_id, role: row.role, active: row.revoked_at === null,
        display_name: profileLabel(row.principal_id, row),
      })),
    });
  });

  app.post<{ Params: { principalId: string } }>('/api/v1/members/:principalId/role', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role !== 'owner') return reply.code(403).send({ error: 'owner_required' });
    const body = req.body as { role?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !['viewer', 'operator', 'owner'].includes(String(body.role))) {
      return reply.code(422).send({ error: 'invalid_role' });
    }
    const { rowCount } = await options.pool.query(
      'UPDATE memberships SET role=$3 WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [actor.labId, req.params.principalId, body.role]);
    if (!rowCount) return reply.code(404).send({ error: 'member_not_found' });
    return reply.code(200).send({ v: '1.0', lab_id: actor.labId, principal_id: req.params.principalId, role: body.role });
  });

  // ---------- Controlled synthetic lab observation ingest ----------
  // Operator/owner-authenticated lab control route for controlled synthetic
  // invoice-dispute observations only. It is not a connector upload path and
  // not the public test interface: the explicit synthetic lab scope is seeded
  // server-side and this route never mints connector scopes from operator
  // input, native records enter only through the scoped connector observation
  // route, and a viewer session is refused. Identical replay is idempotent; a
  // differing record with the same native id stays a 409 source_record_conflict.
  app.post('/api/v1/controlled/observations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const actor = await requireActor(req, reply);
    if (!actor) return;
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    if (!Value.Check(ControlledObservationInput, req.body)) {
      return reply.code(422).send({ error: 'invalid_controlled_observation' });
    }
    try {
      const observations = [];
      for (const record of req.body.records) {
        observations.push(await store.ingest(
          { labId, connectorId: HOSTED_CONTROLLED_CONNECTOR_ID }, record));
      }
      return {
        v: '1.0', lab_id: labId, basis: 'controlled_synthetic',
        connector_id: HOSTED_CONTROLLED_CONNECTOR_ID, observations,
      };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  // ---------- Hosted effective authority ----------
  // Same lab grants, order and legacy fields as the manual read, plus
  // server-clock eligibility recomputed on every request (including while a
  // tab stays open) and active global/case pauses. effective_state follows the
  // dispatch order (pause, revocation, clock window, grant scope) and
  // effective_until is the window end only while eligible, null otherwise.
  // Eligibility never promises execution: approval, target revision, predicate,
  // credential and readback checks still happen at dispatch. The manual
  // /api/v1/authority contract is unchanged.
  app.get('/api/v1/authority', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
    try {
      return await boundedActions.effectiveAuthority(
        { labId: actor.labId, principalId: actor.principalId });
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
  });

  // ---------- Existing manual API routes (real actor, server-side role checks) ----------
  app.all('/api/v1/*', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    if (actor.role === 'viewer' && req.method !== 'GET' && req.method !== 'HEAD') {
      return reply.code(403).header('Cache-Control', 'no-store').send({ error: 'membership_required' });
    }
    return proxyTo(actorApi(actor), req, reply);
  });

}
