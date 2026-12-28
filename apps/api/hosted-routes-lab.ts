// Hosted lab connector protocol and approval routes.
import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import {
  ConnectorPoll, ConnectorSourceFailure, ConnectorSourceRead, ConnectorUpload,
} from '../../packages/contracts/v1.js';
import { ActionView, ApprovalEvidence } from '../../packages/contracts/p08.js';
import {
  EditedRecheckReceipt, HoldReceipt, RecheckReceipt, ReplyReceipt, WorkBeginInput,
} from '../../packages/contracts/connector-work.js';
import { parseTargetRef } from '../../packages/p08/actions.js';
import type { BoundedActions } from '../../packages/p08/actions.js';
import type { ConnectorScope, Store } from '../../packages/core/store.js';
import { ApprovalDecision, ApprovalDecisionInput, type HostedApprovals } from './hosted-approvals.js';
import type { HostedAppOptions } from './hosted-constants.js';
import { rejectionReply } from './hosted-http.js';
import type { SessionActor } from './identity-route.js';

export type HostedConnectorCredential = { token: Buffer; scope: ConnectorScope; work: boolean };

export type HostedLabRouteDeps = {
  options: HostedAppOptions;
  labId: string;
  nowMs: () => number;
  store: Store;
  connectorCredentials: HostedConnectorCredential[];
  hostedApprovals: HostedApprovals;
  boundedActions: BoundedActions | undefined;
  requireActor: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionActor | null>;
  enqueueDueRechecks: () => Promise<void>;
  independentRecheckConfirmed: (
    actionStatus: string, view: Record<string, unknown>,
    work: { work_id?: string; attempt_id?: string; status?: string } | null,
    receipt: RecheckReceipt | null,
  ) => boolean;
  caseTicketId: (lab: string, caseId: string) => Promise<number | null>;
  caseOrgId: (lab: string, caseId: string) => Promise<string | null>;
};

export function registerHostedLabRoutes(app: FastifyInstance, deps: HostedLabRouteDeps) {
  const {
    options, labId, nowMs, store, connectorCredentials, hostedApprovals, boundedActions,
    requireActor, enqueueDueRechecks, independentRecheckConfirmed, caseTicketId, caseOrgId,
  } = deps;

  // ---------- Scoped lab connector protocol (P02) ----------
  // The Copperline-side connector authenticates with its own scoped bearer
  // token; no session cookie is accepted here and the token never reaches the
  // browser. Uploads reuse the observation cursor/duplicate contract. Work
  // items are typed reads, one authorized effect or a customer reply; begin
  // rechecks authority immediately before the connector mutates anything.
  function connectorAuthorized(req: FastifyRequest, reply: FastifyReply, workOnly: boolean): ConnectorScope | null {
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '');
    if (!match) {
      reply.header('www-authenticate', 'Bearer').code(401)
        .header('Cache-Control', 'no-store').send({ error: 'connector_auth' });
      return null;
    }
    if (!connectorCredentials.length) {
      reply.code(503).header('Cache-Control', 'no-store').send({ error: 'connector_unavailable' });
      return null;
    }
    const given = Buffer.from(match[1] ?? '', 'utf8');
    let matched: HostedConnectorCredential | undefined;
    for (const credential of connectorCredentials) {
      if (given.length === credential.token.length && timingSafeEqual(given, credential.token)) {
        matched = credential;
      }
    }
    if (!matched) {
      reply.header('www-authenticate', 'Bearer').code(401)
        .header('Cache-Control', 'no-store').send({ error: 'connector_auth' });
      return null;
    }
    if (workOnly && !matched.work) {
      reply.code(403).header('Cache-Control', 'no-store').send({ error: 'connector_scope' });
      return null;
    }
    return matched.scope;
  }

  type WorkRow = {
    work_id: string; kind: string; action_id: string; attempt_id: string; status: string;
    payload: Record<string, unknown>; receipt: Record<string, unknown> | null; case_id: string | null;
  };

  app.post('/api/v1/lab/observations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, false);
    if (!scope) return;
    if (!Value.Check(ConnectorUpload, req.body)) {
      return reply.code(422).send({ error: 'invalid_connector_upload' });
    }
    try {
      return await store.acceptObservation(scope, req.body);
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post('/api/v1/lab/source-reads', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, false);
    if (!scope) return;
    if (!Value.Check(ConnectorSourceRead, req.body)) {
      return reply.code(422).send({ error: 'invalid_source_read' });
    }
    try {
      await store.checkConnector(scope);
      const notices = req.body.acknowledged ?? [];
      const { rows: [row] } = await options.pool.query<{ read_at: Date }>(`
        INSERT INTO hosted_source_reads (lab_id, source, read_at, notices)
        VALUES ($1, $2, clock_timestamp(), $3::jsonb)
        ON CONFLICT (lab_id, source) DO UPDATE
          SET notices = CASE WHEN EXCLUDED.read_at >= hosted_source_reads.read_at
                             THEN EXCLUDED.notices ELSE hosted_source_reads.notices END,
              read_at = GREATEST(hosted_source_reads.read_at, EXCLUDED.read_at)
        RETURNING read_at`, [scope.labId, scope.source, JSON.stringify(notices)]);
      return { v: '1.0', source: scope.source, read_at: row!.read_at.toISOString() };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post('/api/v1/lab/source-failures', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, false);
    if (!scope) return;
    if (!Value.Check(ConnectorSourceFailure, req.body)) {
      return reply.code(422).send({ error: 'invalid_source_failure' });
    }
    try {
      await store.checkConnector(scope);
      const { rows: [row] } = await options.pool.query<{ attempted_at: Date }>(`
        INSERT INTO hosted_source_failures (lab_id, source, attempted_at, reason)
        VALUES ($1, $2, clock_timestamp(), $3)
        ON CONFLICT (lab_id, source) DO UPDATE
          SET reason = CASE WHEN EXCLUDED.attempted_at >= hosted_source_failures.attempted_at
                            THEN EXCLUDED.reason ELSE hosted_source_failures.reason END,
              attempted_at = GREATEST(hosted_source_failures.attempted_at, EXCLUDED.attempted_at)
        RETURNING attempted_at`, [scope.labId, scope.source, req.body.reason]);
      return { v: '1.0', source: scope.source, attempted_at: row!.attempted_at.toISOString() };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post('/api/v1/lab/work/claim', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, true);
    if (!scope) return;
    if (!Value.Check(ConnectorPoll, req.body)) return reply.code(422).send({ error: 'invalid_connector_poll' });
    try {
      await store.checkConnector(scope);
      await enqueueDueRechecks();
      const db = await options.pool.connect();
      try {
        await db.query('BEGIN');
        // Re-deliver the one in-flight item so a lost claim reply stays safe.
        const { rows: [inflight] } = await db.query<WorkRow>(`
          SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
          FROM hosted_connector_work
          WHERE lab_id=$1 AND status IN ('claimed','begun')
          ORDER BY updated_at, work_id LIMIT 1 FOR UPDATE`, [labId]);
        if (inflight) {
          await db.query('COMMIT');
          return { v: '1.0', work: inflight.payload };
        }
        const { rows: [next] } = await db.query<WorkRow>(`
          SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
          FROM hosted_connector_work
          WHERE lab_id=$1 AND status='queued'
          ORDER BY created_at, work_id LIMIT 1 FOR UPDATE SKIP LOCKED`, [labId]);
        if (!next) {
          await db.query('COMMIT');
          return { v: '1.0', work: null };
        }
        await db.query(`UPDATE hosted_connector_work SET status='claimed', claimed_at=clock_timestamp(),
          updated_at=clock_timestamp() WHERE work_id=$1`, [next.work_id]);
        await db.query('COMMIT');
        return { v: '1.0', work: next.payload };
      } catch (error) {
        try { await db.query('ROLLBACK'); } catch { /* original error wins */ }
        throw error;
      } finally { db.release(); }
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/lab/work/:id/begin', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, true);
    if (!scope) return;
    if (!Value.Check(WorkBeginInput, req.body)) return reply.code(422).send({ error: 'invalid_work_begin' });
    try {
      await store.checkConnector(scope);
      const { rows: [work] } = await options.pool.query<WorkRow>(`
        SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
        FROM hosted_connector_work WHERE lab_id=$1 AND work_id=$2`, [labId, req.params.id]);
      if (!work) return reply.code(404).send({ error: 'work_not_found' });
      if (work.attempt_id !== req.body.attempt_id) return reply.code(409).send({ error: 'work_attempt_mismatch' });
      const checkedAt = new Date(nowMs()).toISOString();
      if (work.status === 'completed') {
        return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, authorized: false,
          checked_at: checkedAt, reason: 'work_already_completed' };
      }
      if (work.status === 'refused') {
        return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, authorized: false,
          checked_at: checkedAt, reason: 'work_refused' };
      }
      let authorized = work.status === 'claimed' || work.status === 'begun';
      let reason: string | null = authorized ? null : 'work_not_claimed';
      if (authorized && work.kind === 'invoice.hold') {
        const payload = work.payload as {
          approval_ref?: string; approval_revision?: string; org_id?: string; invoice_name?: string;
        };
        const { rows: [action] } = await options.pool.query<{ status: string; view: { reason: string | null } }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        const approval = payload.org_id && payload.invoice_name
          ? await hostedApprovals.read({ org_id: payload.org_id, invoice_name: payload.invoice_name }) : null;
        const approvalOk = approval !== null && approval.source_health === 'healthy' &&
          !approval.protected_label && !approval.owner_ambiguous &&
          approval.approval_ref === payload.approval_ref &&
          approval.invoice_revision === payload.approval_revision;
        if (!action || action.status !== 'dispatching' || action.view.reason !== 'effect_queued' || !approvalOk) {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized && work.kind === 'invoice.recheck') {
        // Ordinary two-invoice rechecks apply only to an executed hold. An
        // unresolved edited conflict is served only by invoice.edited_recheck.
        const { rows: [action] } = await options.pool.query<{ status: string; view: unknown }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        if (!action || action.status !== 'executed') {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized && work.kind === 'invoice.edited_recheck') {
        // Targeted read-only recheck applies only to an unresolved edited-hold
        // conflict on a requested target of the same organization and invoice.
        const { rows: [action] } = await options.pool.query<{ status: string; view: unknown }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        const payload = work.payload as {
          invoice_name?: unknown; org_id?: unknown; kind?: unknown; work_id?: unknown;
          attempt_id?: unknown; action_id?: unknown;
        };
        let allowed = false;
        if (action && action.status === 'needs_investigation' && Value.Check(ActionView, action.view)) {
          const view = action.view;
          const conflict = view.recheck.conflict;
          if (view.reason === 'edited' && conflict !== null && conflict.kind === 'edited') {
            const invoiceName = conflict.current_readback.name;
            const parsed = parseTargetRef(view.request.target_ref);
            const unresolved = view.recheck.edited_recheck?.outcome !== 'not_held';
            allowed = unresolved && parsed !== null &&
              view.request.target_names.includes(invoiceName) &&
              payload.kind === 'invoice.edited_recheck' &&
              payload.action_id === work.action_id &&
              payload.work_id === work.work_id && payload.attempt_id === work.attempt_id &&
              payload.invoice_name === invoiceName && payload.org_id === parsed.org;
          }
        }
        if (!allowed) {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized && work.kind === 'ticket.reply') {
        // A customer reply that promises payment protection is authorized only
        // after the action readback and the distinct billing-reader recheck
        // both confirm the hold and the unaffected peer, and only for the exact
        // ticket tied to this case and organization.
        const { rows: [action] } = await options.pool.query<{ status: string; view: Record<string, unknown> }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        const { rows: [recheckWork] } = await options.pool.query<{
          work_id: string; attempt_id: string; status: string; receipt: unknown;
        }>(`SELECT work_id, attempt_id, status, receipt FROM hosted_connector_work
            WHERE lab_id=$1 AND action_id=$2 AND kind='invoice.recheck'
            ORDER BY created_at DESC, work_id DESC LIMIT 1`, [labId, work.action_id]);
        const recheckReceipt = recheckWork?.receipt && Value.Check(RecheckReceipt, recheckWork.receipt)
          ? recheckWork.receipt as RecheckReceipt : null;
        const confirmed = action !== undefined &&
          independentRecheckConfirmed(action.status, action.view, recheckWork ?? null, recheckReceipt);
        const payload = work.payload as { ticket_id?: unknown; case_id?: unknown; org_id?: unknown };
        const ticketId = work.case_id ? await caseTicketId(labId, work.case_id) : null;
        const orgId = work.case_id ? await caseOrgId(labId, work.case_id) : null;
        const ticketMatches = ticketId !== null && payload.ticket_id === ticketId &&
          payload.case_id === work.case_id && payload.org_id === orgId;
        if (!confirmed || !ticketMatches) {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized) {
        authorized = false;
        reason = 'authority_changed';
      }
      if (authorized) {
        const saved = await options.pool.query(`UPDATE hosted_connector_work SET status='begun',
          begun_at=COALESCE(begun_at, clock_timestamp()), updated_at=clock_timestamp()
          WHERE lab_id=$1 AND work_id=$2 AND status IN ('claimed','begun')`, [labId, work.work_id]);
        if (!saved.rowCount) {
          authorized = false;
          reason = 'work_not_claimed';
        }
      } else if (work.status === 'claimed') {
        // A refusal before any native work began is terminal: record it so the
        // per-lab in-flight slot is released and the next claim can proceed.
        // Work already begun is never terminalized here; its stored intent or
        // receipt recovery path stays available.
        if (work.kind === 'invoice.hold' && reason === 'authority_changed' && boundedActions) {
          // In one transaction, terminalize the claimed item and, when it is
          // the action's last active work item, refuse the matching unbegun
          // hold action so it no longer blocks a fresh hold request. A valid
          // sibling, begun work and other actions stay untouched.
          await boundedActions.refuseUnbegunConnectorHold(labId, work.action_id, work.work_id);
        } else {
          await options.pool.query(`UPDATE hosted_connector_work SET status='refused',
            updated_at=clock_timestamp()
            WHERE lab_id=$1 AND work_id=$2 AND status='claimed'`, [labId, work.work_id]);
        }
      }
      return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, authorized, checked_at: checkedAt, reason };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/v1/lab/work/:id/receipt', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, true);
    if (!scope) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(422).send({ error: 'invalid_work_receipt' });
    }
    try {
      await store.checkConnector(scope);
      const receipt = body as Record<string, unknown>;
      const { rows: [work] } = await options.pool.query<WorkRow>(`
        SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
        FROM hosted_connector_work WHERE lab_id=$1 AND work_id=$2`, [labId, req.params.id]);
      if (!work) return reply.code(404).send({ error: 'work_not_found' });
      if (receipt.work_id !== work.work_id) return reply.code(409).send({ error: 'work_id_mismatch' });
      if (receipt.attempt_id !== work.attempt_id) return reply.code(409).send({ error: 'work_attempt_mismatch' });
      if (receipt.kind !== work.kind) return reply.code(422).send({ error: 'invalid_work_receipt' });
      const valid = work.kind === 'invoice.hold' ? Value.Check(HoldReceipt, receipt)
        : work.kind === 'invoice.recheck' ? Value.Check(RecheckReceipt, receipt)
          : work.kind === 'invoice.edited_recheck' ? Value.Check(EditedRecheckReceipt, receipt)
            : Value.Check(ReplyReceipt, receipt);
      if (!valid) return reply.code(422).send({ error: 'invalid_work_receipt' });
      if (work.kind === 'ticket.reply') {
        const replyReceipt = receipt as unknown as ReplyReceipt;
        const payload = work.payload as { ticket_id?: unknown; case_id?: unknown; org_id?: unknown; body?: unknown };
        const queuedTicket = typeof payload.ticket_id === 'number' ? payload.ticket_id : null;
        const caseTicket = work.case_id ? await caseTicketId(labId, work.case_id) : null;
        const caseOrg = work.case_id ? await caseOrgId(labId, work.case_id) : null;
        const ticketMatches = queuedTicket !== null && caseTicket === queuedTicket &&
          payload.case_id === work.case_id && payload.org_id === caseOrg &&
          (replyReceipt.ticket_id === null ? replyReceipt.outcome !== 'replied' : replyReceipt.ticket_id === queuedTicket);
        const replyMatches = replyReceipt.outcome !== 'replied' ||
          (replyReceipt.reply_article !== null && replyReceipt.reply_article.body === payload.body);
        if (!ticketMatches || !replyMatches) {
          return reply.code(409).send({ error: 'work_ticket_mismatch' });
        }
      }
      if (work.kind === 'invoice.recheck') {
        const recheck = receipt as unknown as RecheckReceipt;
        const payload = work.payload as { invoice_name?: unknown; peer_name?: unknown };
        if (recheck.outcome === 'checked' &&
            (recheck.invoice === null || recheck.peer === null ||
             recheck.invoice.name !== payload.invoice_name || recheck.peer.name !== payload.peer_name)) {
          return reply.code(409).send({ error: 'work_target_mismatch' });
        }
      }
      if (work.kind === 'invoice.edited_recheck') {
        const recheck = receipt as unknown as EditedRecheckReceipt;
        const payload = work.payload as { invoice_name?: unknown };
        if (recheck.outcome === 'checked' &&
            (recheck.invoice === null || recheck.invoice.name !== payload.invoice_name)) {
          return reply.code(409).send({ error: 'work_target_mismatch' });
        }
      }
      if (work.kind === 'invoice.hold') {
        const hold = receipt as unknown as HoldReceipt;
        const payload = work.payload as { invoice_name?: unknown; peer_name?: unknown };
        if (hold.outcome === 'applied' &&
            (hold.after === null || hold.peer_after === null ||
             hold.after.name !== payload.invoice_name || hold.peer_after.name !== payload.peer_name)) {
          return reply.code(409).send({ error: 'work_target_mismatch' });
        }
      }
      if (work.status === 'completed') {
        if (isDeepStrictEqual(work.receipt, receipt)) {
          return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, completed: true, duplicate: true };
        }
        return reply.code(409).send({ error: 'work_receipt_conflict' });
      }
      if (work.status !== 'begun') return reply.code(409).send({ error: 'work_not_begun' });
      if (work.kind === 'invoice.hold') {
        if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
        await boundedActions.completeRemoteEffect(labId, work.action_id,
          receipt as unknown as Parameters<BoundedActions['completeRemoteEffect']>[2]);
      } else if (work.kind === 'invoice.recheck') {
        if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
        await boundedActions.completeRemoteRecheck(labId, work.action_id,
          receipt as unknown as Parameters<BoundedActions['completeRemoteRecheck']>[2]);
      } else if (work.kind === 'invoice.edited_recheck') {
        if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
        await boundedActions.completeRemoteEditedRecheck(labId, work.action_id,
          receipt as unknown as Parameters<BoundedActions['completeRemoteEditedRecheck']>[2]);
      }
      const saved = await options.pool.query(`UPDATE hosted_connector_work
        SET status='completed', receipt=$2::jsonb, completed_at=clock_timestamp(), updated_at=clock_timestamp()
        WHERE work_id=$1 AND status='begun'`, [work.work_id, JSON.stringify(receipt)]);
      if (!saved.rowCount) return reply.code(409).send({ error: 'work_not_begun' });
      return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, completed: true, duplicate: false };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  // ---------- Hosted approval evidence register ----------
  app.get('/api/v1/approvals', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows } = await options.pool.query<{
      approval_ref: string; org_id: string; invoice_name: string; evidence: ApprovalEvidence;
      decision: unknown; recorded_by: string; recorded_at: Date;
    }>(`
      SELECT approval_ref, org_id, invoice_name, evidence, decision, recorded_by, recorded_at
      FROM hosted_approvals WHERE lab_id=$1 ORDER BY recorded_at DESC, approval_ref DESC LIMIT 100`,
    [actor.labId]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      approvals: rows.map((row) => ({
        approval_ref: row.approval_ref, org_id: row.org_id, invoice_name: row.invoice_name,
        recorded_by: row.recorded_by, recorded_at: row.recorded_at.toISOString(),
        decision: row.decision && Value.Check(ApprovalDecision, row.decision) ? row.decision : null,
        evidence: row.evidence,
      })),
    });
  });

  app.post('/api/v1/approvals', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role !== 'operator' && actor.role !== 'owner') {
      return reply.code(403).send({ error: 'membership_required' });
    }
    const body = req.body as { v?: unknown; approval?: unknown; decision?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.v !== '1.0' ||
        !Value.Check(ApprovalEvidence, body.approval) || !Value.Check(ApprovalDecisionInput, body.decision)) {
      return reply.code(422).send({ error: 'invalid_approval_evidence' });
    }
    const approval = body.approval;
    const decisionInput = body.decision;
    const decision = {
      kind: decisionInput.kind,
      reason: decisionInput.reason.trim(),
      source_ref: decisionInput.source_ref.trim(),
      decided_by: actor.principalId,
      decided_role: actor.role,
      decided_at: new Date(nowMs()).toISOString(),
    };
    if (!decision.reason || !decision.source_ref) {
      return reply.code(422).send({ error: 'invalid_approval_evidence' });
    }
    await options.pool.query(`
      INSERT INTO hosted_approvals(
        lab_id, approval_ref, org_id, invoice_name, evidence, decision, recorded_by, recorded_at)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,clock_timestamp())
      ON CONFLICT (lab_id, approval_ref) DO UPDATE SET
        org_id=EXCLUDED.org_id, invoice_name=EXCLUDED.invoice_name, evidence=EXCLUDED.evidence,
        decision=EXCLUDED.decision, recorded_by=EXCLUDED.recorded_by, recorded_at=clock_timestamp()`,
    [actor.labId, approval.approval_ref, approval.org_id, approval.invoice_name,
      JSON.stringify(approval), JSON.stringify(decision), actor.principalId]);
    return reply.code(201).send({
      v: '1.0', lab_id: actor.labId, approval_ref: approval.approval_ref, recorded: true,
      decision,
    });
  });

}
