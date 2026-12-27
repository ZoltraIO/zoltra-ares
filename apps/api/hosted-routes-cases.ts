// Hosted obligation, shift, queue, case, findings, inquiry, handoff and defender routes.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { DefenderPacket, Id, isUtc, TurnDocument } from '../../packages/contracts/v1.js';
import { InquiriesRead, InquiryRejectionReason } from '../../packages/contracts/p06.js';
import {
  CaseHandoffNextChecksRead, FindingView, FindingsRead, HandoffAckInput, HandoffsRead, HandoffView,
} from '../../packages/contracts/p10.js';
import { Rejection } from '../../packages/core/store.js';
import type { Inquiries } from '../../packages/p06/inquiries.js';
import type { DefenderTurns } from '../../packages/p06/turns.js';
import type { Intervene } from '../../packages/p10/intervene.js';
import {
  analystCaseFields, analystCaseFacts, analystFactPrincipals,
} from './hosted-analyst-facts.js';
import type { HostedAppOptions } from './hosted-constants.js';
import { rejectionReply, type HostedManualApi } from './hosted-http.js';
import {
  fallbackMemberLabel, profileLabel, type ProfileRow, type ResolvedMemberLabel,
} from './hosted-labels.js';
import {
  acceptedInquiryAnswers, caseView, inquiryAnswerKey, UNASSESSED,
  type AssessedSeverity, type CaseRow,
} from './hosted-read-models.js';
import { encodeCursor } from './hosted-records.js';
import type { SessionActor } from './identity-route.js';

export type HostedCasesRouteDeps = {
  options: HostedAppOptions;
  requireActor: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionActor | null>;
  actorApi: (actor: SessionActor) => HostedManualApi;
  labelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, string>>;
  resolvedLabelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, ResolvedMemberLabel>>;
  profileRow: (lab: string, principalId: string) => Promise<ProfileRow | undefined>;
  defenderTurns: DefenderTurns;
  caseRows: (lab: string, where?: string, params?: unknown[]) => Promise<CaseRow[]>;
  assessedSeverityByCase: (lab: string, caseIds: string[]) => Promise<Map<string, AssessedSeverity>>;
  obligationsFor: (lab: string, onlyCaseId?: string) => Promise<Array<Record<string, unknown>>>;
  intervene: Intervene;
  inquiries: Inquiries;
  nowMs: () => number;
};

export function registerHostedCasesRoutes(app: FastifyInstance, deps: HostedCasesRouteDeps) {
  const {
    options, requireActor, actorApi, labelsFor, resolvedLabelsFor, profileRow, defenderTurns,
    caseRows, assessedSeverityByCase, obligationsFor, intervene, inquiries, nowMs,
  } = deps;

  app.get('/api/v1/obligations', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const query = req.query as { case_id?: string };
    const caseId = typeof query.case_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(query.case_id)
      ? query.case_id : undefined;
    const obligations = await obligationsFor(actor.labId, caseId);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, obligations,
    });
  });

  app.get('/api/v1/shift', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const cases = await caseRows(actor.labId);
    const { rows: unclaimed } = await options.pool.query<{
      ref: string; org_id: string; source: string; native_invoice_id: string; native_id: string;
      record: Record<string, unknown>; received_at: Date;
    }>(`
      SELECT o.ref, o.org_id, o.source, o.native_invoice_id, o.native_id, o.record, o.received_at
      FROM observations o
      WHERE o.lab_id=$1 AND NOT EXISTS (
        SELECT 1 FROM cases c WHERE c.lab_id=o.lab_id AND c.evidence_ref=o.ref
      ) AND NOT EXISTS (
        SELECT 1 FROM case_changes h
        WHERE h.lab_id=o.lab_id AND h.change->'input'->>'kind'='attach'
          AND h.change->'input'->>'evidence_ref'=o.ref::text
      )
      ORDER BY o.received_at DESC, o.ref LIMIT 20`, [actor.labId]);
    const { rows: changeRows } = await options.pool.query<{
      case_id: string; revision: number; principal_id: string; change: Record<string, unknown>; recorded_at: Date;
    }>(`
      SELECT h.case_id::text AS case_id, h.revision, h.principal_id, h.change, h.recorded_at
      FROM case_changes h WHERE h.lab_id=$1
      ORDER BY h.recorded_at DESC, h.case_id DESC, h.revision DESC LIMIT 20`, [actor.labId]);
    const facts = await analystCaseFacts(options.pool, actor.labId, cases.map((row) => row.case_id));
    const labels = await labelsFor(actor.labId, [
      ...cases.map((row) => row.owner),
      ...changeRows.map((row) => row.principal_id),
      ...analystFactPrincipals(facts),
    ]);
    labels[actor.principalId] = profileLabel(actor.principalId, await profileRow(actor.labId, actor.principalId));
    const { rows: defenderRows } = await options.pool.query<{
      turn_id: string;
      result: { state?: string; recorded_at?: string; outputs?: unknown[] } | null;
      packet: { commander_id?: string } | null;
    }>(`
      SELECT t.turn_id, t.result, t.packet
      FROM p06_defender_turns t
      WHERE t.lab_id=$1 AND t.result IS NOT NULL AND t.packet->>'kind'='observe'
      ORDER BY (t.result->>'recorded_at')::timestamptz DESC NULLS LAST, t.turn_id DESC
      LIMIT 20`, [actor.labId]);
    const defenderStatus = await defenderTurns.status(actor);
    const assessed = await assessedSeverityByCase(actor.labId, cases.map((row) => row.case_id));
    const last = changeRows[0];
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0',
      lab_id: actor.labId,
      generated_at: new Date(nowMs()).toISOString(),
      cursor: last ? encodeCursor({ recorded_at: last.recorded_at, case_id: last.case_id, revision: last.revision }) : null,
      cases: cases.map((row) => ({
        ...caseView(row),
        ...(assessed.get(row.case_id) ?? UNASSESSED),
        ...analystCaseFields(facts, row.case_id, labels, fallbackMemberLabel),
      })),
      unclaimed: unclaimed.map((row) => ({
        ref: row.ref, org_id: row.org_id, source: row.source,
        native_invoice_id: row.native_invoice_id, native_id: row.native_id,
        record: row.record, received_at: row.received_at.toISOString(),
      })),
      recent_changes: changeRows.map((row) => ({
        case_id: row.case_id, revision: row.revision, principal_id: row.principal_id,
        principal_label: labels[row.principal_id] ?? fallbackMemberLabel(row.principal_id),
        change: row.change, recorded_at: row.recorded_at.toISOString(),
      })),
      defender: {
        status: defenderStatus,
        results: defenderRows.map((row) => {
          const outputs = Array.isArray(row.result?.outputs) ? row.result.outputs : [];
          const refs = new Set<string>();
          for (const output of outputs) {
            const list = (output as { evidence_refs?: unknown }).evidence_refs;
            if (Array.isArray(list)) for (const ref of list) if (typeof ref === 'string') refs.add(ref);
          }
          return {
            turn_id: row.turn_id,
            defender_id: row.packet?.commander_id ?? 'lab-defender',
            defender_label: 'Lab defender',
            recorded_at: row.result?.recorded_at ?? null,
            state: row.result?.state ?? null,
            evidence_refs: [...refs],
            outputs,
          };
        }),
      },
      obligations: await obligationsFor(actor.labId),
      labels,
    });
  });

  app.get('/api/v1/queue', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const query = req.query as { view?: string };
    const view = ['open', 'mine', 'unassigned', 'resolved'].includes(query.view ?? '') ? query.view! : 'open';
    const where = view === 'resolved' ? "AND c.status='resolved'"
      : view === 'mine' ? "AND c.status='open' AND c.owner=$2"
        : view === 'unassigned' ? "AND c.status='open' AND c.owner='admin'"
          : "AND c.status='open'";
    const params = view === 'mine' ? [actor.principalId] : [];
    const rows = await caseRows(actor.labId, where, params);
    const facts = await analystCaseFacts(options.pool, actor.labId, rows.map((row) => row.case_id));
    const labels = await labelsFor(actor.labId, [
      ...rows.map((row) => row.owner),
      ...analystFactPrincipals(facts),
    ]);
    const assessed = await assessedSeverityByCase(actor.labId, rows.map((row) => row.case_id));
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, view,
      items: rows.map((row) => ({
        ...caseView(row), ...(assessed.get(row.case_id) ?? UNASSESSED),
        ...analystCaseFields(facts, row.case_id, labels, fallbackMemberLabel),
        owner_display_name: labels[row.owner] ?? fallbackMemberLabel(row.owner),
      })),
      labels,
    });
  });

  app.get<{ Params: { id: string } }>('/api/v1/cases/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const target = actorApi(actor);
    const response = await target.inject({
      method: 'GET', url: `/api/v1/cases/${encodeURIComponent(req.params.id)}`,
    });
    reply.code(response.statusCode).header('Cache-Control', 'no-store');
    if (response.statusCode !== 200) return reply.send(response.rawPayload);
    const body = response.json<{
      v: string; case: { owner: string; evidence_refs: string[]; scope: { org_id: string; source: string; native_invoice_id: string } };
      changes: Array<{ principal_id: string }>;
    }>();
    // Hosted case history links only handoffs whose stored next check names
    // this exact case, under the same member read role as the handoff routes.
    let linked: CaseHandoffNextChecksRead;
    try {
      linked = await intervene.handoffNextChecksForCase(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(CaseHandoffNextChecksRead, linked)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labels = await labelsFor(actor.labId, [
      body.case.owner,
      ...body.changes.map((item) => item.principal_id),
      ...linked.handoff_next_checks.flatMap((item) => [
        item.created_by,
        item.receiver_principal_id,
        item.next_check.owner_principal_id,
        ...(item.acknowledgement ? [item.acknowledgement.acknowledged_by] : []),
      ]),
    ]);
    return reply.send({
      ...body,
      labels,
      owner_display_name: labels[body.case.owner] ?? fallbackMemberLabel(body.case.owner),
      changes: body.changes.map((item) => ({
        ...item,
        principal_label: labels[item.principal_id] ?? fallbackMemberLabel(item.principal_id),
      })),
      handoff_next_checks: linked.handoff_next_checks.map((item) => ({
        ...item,
        created_by_label: labels[item.created_by] ?? fallbackMemberLabel(item.created_by),
        receiver_label: labels[item.receiver_principal_id]
          ?? fallbackMemberLabel(item.receiver_principal_id),
        next_check_owner_label: labels[item.next_check.owner_principal_id]
          ?? fallbackMemberLabel(item.next_check.owner_principal_id),
      })),
    });
  });

  // Analyst findings are case records authored through the existing P10 writer.
  // Hosted read/write keep the session and role boundary and add server-resolved
  // author labels without changing the stored finding or its contract fields.
  app.post<{ Params: { id: string } }>('/api/v1/cases/:id/findings', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    const headers: Record<string, string> = {};
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await actorApi(actor).inject({
      method: 'POST', url: `/api/v1/cases/${encodeURIComponent(req.params.id)}/findings`,
      headers, payload,
    });
    if (response.statusCode !== 200) {
      reply.code(response.statusCode);
      for (const [key, value] of Object.entries(response.headers)) {
        if (key.toLowerCase() === 'set-cookie' || value === undefined) continue;
        reply.header(key, value as string | string[]);
      }
      return reply.send(response.rawPayload);
    }
    const finding = response.json<unknown>();
    if (!Value.Check(FindingView, finding)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labelIds = [
      finding.authored_by,
      ...(finding.owner_principal_id ? [finding.owner_principal_id] : []),
    ];
    const labels = await labelsFor(actor.labId, labelIds);
    return reply.send({
      ...finding,
      authored_by_label: labels[finding.authored_by] ?? fallbackMemberLabel(finding.authored_by),
      ...(finding.owner_principal_id
        ? { owner_label: labels[finding.owner_principal_id] ?? fallbackMemberLabel(finding.owner_principal_id) }
        : {}),
    });
  });

  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/findings', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!Value.Check(Id, req.params.id)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    // Hosted reads stay on the complete finding record; the manual v1 route
    // projects elevation fields out for its existing closed readers.
    let body: FindingsRead;
    try {
      body = await intervene.findingsForCase(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(FindingsRead, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labelIds = body.findings.flatMap((finding) => [
      finding.authored_by,
      ...(finding.owner_principal_id ? [finding.owner_principal_id] : []),
      ...(finding.remaining_obligations ?? [])
        .flatMap((obligation) => obligation.owner_principal_id ? [obligation.owner_principal_id] : []),
    ]);
    const labels = await labelsFor(actor.labId, labelIds);
    return reply.send({
      ...body,
      labels,
      findings: body.findings.map((finding) => ({
        ...finding,
        authored_by_label: labels[finding.authored_by] ?? fallbackMemberLabel(finding.authored_by),
        ...(finding.owner_principal_id
          ? { owner_label: labels[finding.owner_principal_id] ?? fallbackMemberLabel(finding.owner_principal_id) }
          : {}),
      })),
    });
  });

  // Hosted inquiry reads keep the complete manual InquiriesRead contract fields
  // and add server-resolved labels plus label provenance for the exact recorded
  // inquiry and synthesis authors, matching the hosted finding label convention.
  // Labels use the existing membership/profile lookup for this lab; unknown ids
  // fall back to the same generic member label and no email or identity subject
  // is returned. recorded_by_label_source is "profile" when the label came from
  // saved profile data and "fallback" when it is the generic stand-in, derived
  // from that same lookup rather than by comparing label text.
  // Each hosted question also exposes answer_recorded_at from its own accepted
  // result row and answer_source from that row's stored provenance: "ares" for
  // the built-in deterministic ARES child, "zoltra" only if a writer ever
  // stores that proven producer, otherwise null (unknown; deferred defender
  // turns and legacy rows stay null). Pending and rejected questions keep both
  // answer fields null; rejection keeps its own existing recorded_at.
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/inquiries', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!Value.Check(Id, req.params.id)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    let body: InquiriesRead;
    try {
      body = await inquiries.inquiriesForCase(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(InquiriesRead, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labelIds = body.inquiries.flatMap((inquiry) => [
      inquiry.recorded_by,
      ...(inquiry.synthesis ? [inquiry.synthesis.recorded_by] : []),
    ]);
    const resolved = await resolvedLabelsFor(actor.labId, labelIds);
    const labels: Record<string, string> = {};
    for (const [id, entry] of Object.entries(resolved)) labels[id] = entry.label;
    const authorLabel = (principalId: string): ResolvedMemberLabel =>
      resolved[principalId] ?? { label: fallbackMemberLabel(principalId), source: 'fallback' };
    const answers = await acceptedInquiryAnswers(options.pool, actor.labId, req.params.id);
    return reply.send({
      ...body,
      labels,
      inquiries: body.inquiries.map((inquiry) => {
        const recordedBy = authorLabel(inquiry.recorded_by);
        const synthesisRow = inquiry.synthesis;
        const synthesis = synthesisRow
          ? (() => {
              const synthesisRecordedBy = authorLabel(synthesisRow.recorded_by);
              return {
                ...synthesisRow,
                recorded_by_label: synthesisRecordedBy.label,
                recorded_by_label_source: synthesisRecordedBy.source,
              };
            })()
          : null;
        return {
          ...inquiry,
          questions: inquiry.questions.map((question) => {
            const answer = question.status === 'completed' && question.result
              ? answers.get(inquiryAnswerKey(inquiry.inquiry_id, question.question_id)) ?? null
              : null;
            return {
              ...question,
              answer_recorded_at: answer?.recordedAt ?? null,
              answer_source: answer?.answerSource ?? null,
            };
          }),
          recorded_by_label: recordedBy.label,
          recorded_by_label_source: recordedBy.source,
          ...(synthesis ? { synthesis } : {}),
        };
      }),
    });
  });

  // Shift handoffs keep the complete P10 snapshot, structured next checks and
  // optional per-case brief on the hosted path. The manual v1 routes project
  // handoffs to the original closed 14-key shape for existing exact-key clients.
  app.get('/api/v1/handoffs', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    let body: HandoffsRead;
    try {
      body = await intervene.listHandoffs({ labId: actor.labId, principalId: actor.principalId });
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(HandoffsRead, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    return reply.send(body);
  });

  app.get<{ Params: { id: string } }>('/api/v1/handoffs/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!Value.Check(Id, req.params.id)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    let body: HandoffView;
    try {
      body = await intervene.getHandoff(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(HandoffView, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    return reply.send(body);
  });

  app.post<{ Params: { id: string } }>('/api/v1/handoffs/:id/acknowledgements', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    if (!Value.Check(Id, req.params.id) || !Value.Check(HandoffAckInput, req.body)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    let body: HandoffView;
    try {
      body = await intervene.acknowledgeHandoff(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id, req.body);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(HandoffView, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    return reply.send(body);
  });

  // Defender observe turns for this case: turns whose packets cover the opening
  // evidence record or its subject (the original read), completed finding
  // reviews that cite an evidence record attached to this case, and running,
  // cancelling or failed observe turns whose packet observed an attached
  // evidence record (the same stored status, error, connection and checked_at
  // as the lab-wide active list). Attachment is read from the case's own
  // lab-scoped change history, and a newly eligible turn must either be a
  // completed observe document whose finding output cites that exact stored
  // ref or a stored running, cancelling or failed observe document whose packet
  // observed that exact ref; a same-invoice lookalike, an accepted or cancelled
  // attached turn, a pending turn or a message output does not qualify. For
  // completed turns eligible only by attachment, only finding outputs citing
  // an attached ref are returned (and the result object is copied with those
  // outputs) so unrelated outputs from a mixed turn are never imported.
  // Opening-record turns keep their stored outputs, result, status and ordering
  // unchanged. Includes attributed results, state, error and connection,
  // derived only from persisted turns in this lab.
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/observe-turns', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows: [caseRow] } = await options.pool.query<CaseRow>(`
      SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
             c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                       FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                         AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
             COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
      FROM cases c WHERE c.lab_id=$1 AND c.case_id::text=$2`, [actor.labId, req.params.id]);
    if (!caseRow) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'case_not_found' });
    const attachedRefs = [...new Set((caseRow.attached_refs ?? []).filter(
      (ref): ref is string => typeof ref === 'string' && ref.length > 0))];
    const attachedRefSet = new Set(attachedRefs);
    const attachedReviewOutput = (output: unknown): boolean => {
      if (!output || typeof output !== 'object') return false;
      const entry = output as { type?: unknown; evidence_refs?: unknown };
      return entry.type === 'finding' && Array.isArray(entry.evidence_refs)
        && entry.evidence_refs.some((ref) => typeof ref === 'string' && attachedRefSet.has(ref));
    };
    const { rows: turnRows } = await options.pool.query<{
      turn_id: string; packet: Record<string, unknown>; document: Record<string, unknown> | null;
      result: Record<string, unknown> | null; connection: string; checked_at: Date | null;
      opener_match: boolean;
    }>(`
      SELECT t.turn_id, t.packet, t.document, t.result, t.connection, t.checked_at,
             EXISTS (
               SELECT 1 FROM jsonb_array_elements(t.packet->'observations') AS o
               WHERE o->>'ref' = $2
                  OR (o->'subject'->>'org_id' = $3 AND o->'subject'->>'source' = $4
                      AND o->'subject'->>'native_invoice_id' = $5)
             ) AS opener_match
      FROM p06_defender_turns t
      WHERE t.lab_id=$1 AND t.packet->>'kind'='observe' AND (
        EXISTS (
          SELECT 1 FROM jsonb_array_elements(t.packet->'observations') AS o
          WHERE o->>'ref' = $2
             OR (o->'subject'->>'org_id' = $3 AND o->'subject'->>'source' = $4
                 AND o->'subject'->>'native_invoice_id' = $5)
        )
        OR (
          t.document->>'status' = 'completed'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(t.document->'outputs') = 'array'
                   THEN t.document->'outputs' ELSE '[]'::jsonb END
            ) AS output
            WHERE output->>'type' = 'finding'
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(output->'evidence_refs') = 'array'
                       THEN output->'evidence_refs' ELSE '[]'::jsonb END
                ) AS cited(ref)
                WHERE cited.ref = ANY($6::text[])
              )
          )
        )
        OR (
          t.document->>'status' IN ('running', 'cancelling', 'failed')
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(t.packet->'observations') AS o
            WHERE o->>'ref' = ANY($6::text[])
          )
        )
      )
      ORDER BY t.packet->>'created_at' DESC, t.turn_id DESC
      LIMIT 50`,
    [actor.labId, caseRow.evidence_ref, caseRow.org_id, caseRow.source,
      caseRow.native_invoice_id, attachedRefs]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0',
      lab_id: actor.labId,
      case_id: caseRow.case_id,
      turns: turnRows.map((row) => {
        const packet = row.packet as { created_at?: string; kind?: string; batch?: unknown; commander_id?: string };
        const document = row.document as { status?: string; outputs?: unknown[]; error?: unknown } | null;
        const openerMatch = row.opener_match === true;
        const storedOutputs = Array.isArray(document?.outputs) ? document.outputs : [];
        const outputs = openerMatch ? storedOutputs : storedOutputs.filter(attachedReviewOutput);
        const result = !openerMatch && row.result && typeof row.result === 'object' && Array.isArray(row.result.outputs)
          ? { ...row.result, outputs: row.result.outputs.filter(attachedReviewOutput) }
          : row.result;
        return {
          turn_id: row.turn_id,
          commander_id: packet.commander_id ?? 'lab-defender',
          defender_label: 'Lab defender',
          created_at: packet.created_at ?? null,
          kind: packet.kind ?? 'observe',
          batch: packet.batch ?? null,
          status: document?.status ?? null,
          connection: row.connection,
          checked_at: row.checked_at ? row.checked_at.toISOString() : null,
          outputs,
          error: document?.error ?? null,
          result,
        };
      }),
    });
  });

  // Read-only lab-wide list of recorded active shared defender work: observe
  // turns that are not terminal (no stored document yet, or a stored accepted,
  // running, cancelling or failed document) and open inquiries (an inquiry
  // with no stored synthesis). The shared turn list is observe turns only:
  // message turns come from private analyst chat threads and their case,
  // evidence, timing, state and error stay out of this list for every member
  // (docs/local-p10.md: other analysts' threads stay private). Every field is
  // read from this lab's persisted rows; the route makes no defender call and
  // writes nothing. Turn case links come only from exact evidence refs: the
  // packet's own case snapshots that exist in this lab, cases opened on a
  // cited ref, and lab-scoped attach changes recording a cited ref. A batch
  // turn linking several cases has case_id null with the exact case_ids; an
  // unlinked turn has null and []. Turn state "pending" means no defender
  // document is stored yet (it is not a TurnDocument.status value).
  // last_update is the latest stored timestamp for the turn (packet
  // created_at, document updated_at, row checked_at) or the inquiry (inquiry,
  // question or result recorded_at). Open inquiries are listed separately with
  // their stored case_id, case_refs, pending and total question counts and the
  // rejection_reason of the most recently recorded rejected question as
  // error_code (or null). Newest started first. Any failed query or unreadable
  // stored packet, document, inquiry refs or rejected-question reason fails
  // the entire read with 500 hosted_operation_failed instead of an empty
  // list. Viewer members may read; anonymous requests are 401 no_session;
  // every reply is Cache-Control: no-store.
  app.get('/api/v1/defender/active', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    try {
      const { rows: turnRows } = await options.pool.query<{
        turn_id: string; packet: unknown; document: unknown; document_missing: boolean;
        connection: string; checked_at: Date | null; cancel_requested: boolean;
      }>(`
        SELECT turn_id, packet, document, (document IS NULL) AS document_missing,
               connection, checked_at, cancel_requested
        FROM p06_defender_turns
        WHERE lab_id=$1 AND packet->>'kind'='observe'
          AND (document IS NULL OR document->>'status' IS NULL
               OR document->>'status' NOT IN ('completed', 'cancelled'))
        ORDER BY packet->>'created_at' DESC, turn_id DESC`, [actor.labId]);
      const { rows: caseRows } = await options.pool.query<{
        case_id: string; evidence_ref: string;
      }>(`
        SELECT case_id::text AS case_id, evidence_ref::text AS evidence_ref
        FROM cases WHERE lab_id=$1`, [actor.labId]);
      const { rows: attachRows } = await options.pool.query<{
        case_id: string; evidence_ref: string | null;
      }>(`
        SELECT h.case_id::text AS case_id, h.change->'input'->>'evidence_ref' AS evidence_ref
        FROM case_changes h
        WHERE h.lab_id=$1 AND h.change->'input'->>'kind'='attach'`, [actor.labId]);
      const { rows: inquiryRows } = await options.pool.query<{
        inquiry_id: string; case_id: string; case_refs: unknown; started_at: Date;
      }>(`
        SELECT i.inquiry_id, i.case_id::text AS case_id, i.case_refs, i.recorded_at AS started_at
        FROM p06_inquiries i
        LEFT JOIN p06_inquiry_syntheses s
          ON s.lab_id=i.lab_id AND s.inquiry_id=i.inquiry_id
        WHERE i.lab_id=$1 AND s.inquiry_id IS NULL`, [actor.labId]);
      const { rows: questionRows } = await options.pool.query<{
        inquiry_id: string; ordinal: number; question_recorded_at: Date;
        result_status: string | null; rejection_reason: string | null;
        result_recorded_at: Date | null;
      }>(`
        SELECT q.inquiry_id, q.ordinal, q.recorded_at AS question_recorded_at,
               r.status AS result_status, r.rejection_reason,
               r.recorded_at AS result_recorded_at
        FROM p06_inquiry_questions q
        LEFT JOIN p06_inquiry_question_results r
          ON r.lab_id=q.lab_id AND r.inquiry_id=q.inquiry_id AND r.question_id=q.question_id
        WHERE q.lab_id=$1
        ORDER BY q.inquiry_id, q.ordinal`, [actor.labId]);

      const unreadable = (): never => { throw new Error('active_source_unreadable'); };
      const isoOf = (value: unknown): string => {
        if (!(value instanceof Date) || !Number.isFinite(value.valueOf())) return unreadable();
        return value.toISOString();
      };
      const latestIso = (candidates: string[]): string => {
        let best = candidates[0] ?? unreadable();
        let bestMs = Date.parse(best);
        for (const candidate of candidates.slice(1)) {
          const ms = Date.parse(candidate);
          if (ms > bestMs) { best = candidate; bestMs = ms; }
        }
        return best;
      };

      const labCaseIds = new Set<string>();
      const casesByRef = new Map<string, Set<string>>();
      const addRefCase = (ref: string | null, caseId: string) => {
        if (typeof ref !== 'string' || ref.length === 0) return;
        const current = casesByRef.get(ref) ?? new Set<string>();
        current.add(caseId);
        casesByRef.set(ref, current);
      };
      for (const row of caseRows) {
        if (typeof row.case_id !== 'string' || typeof row.evidence_ref !== 'string') unreadable();
        labCaseIds.add(row.case_id);
        addRefCase(row.evidence_ref, row.case_id);
      }
      for (const row of attachRows) {
        if (!labCaseIds.has(row.case_id)) continue;
        addRefCase(row.evidence_ref, row.case_id);
      }

      const connections = new Set(['connected', 'disconnected', 'unknown']);
      const turns = turnRows.map((row) => {
        if (!Value.Check(DefenderPacket, row.packet)) return unreadable();
        const packet = row.packet as DefenderPacket;
        if (packet.kind !== 'observe' || !isUtc(packet.created_at) ||
            packet.lab_id !== actor.labId ||
            packet.turn_id !== row.turn_id) return unreadable();
        let state: 'pending' | 'accepted' | 'running' | 'cancelling' | 'failed' = 'pending';
        let documentUpdatedAt: string | null = null;
        let errorCode: string | null = null;
        if (!row.document_missing) {
          if (!Value.Check(TurnDocument, row.document)) return unreadable();
          const document = row.document as TurnDocument;
          if (!isUtc(document.updated_at) || document.lab_id !== actor.labId ||
              document.turn_id !== row.turn_id) return unreadable();
          if (document.status !== 'accepted' && document.status !== 'running' &&
              document.status !== 'cancelling' && document.status !== 'failed') return unreadable();
          state = document.status;
          documentUpdatedAt = document.updated_at;
          if (document.status === 'failed') errorCode = document.error.code;
        }
        if (typeof row.connection !== 'string' || !connections.has(row.connection)) return unreadable();
        if (typeof row.cancel_requested !== 'boolean') return unreadable();
        const checkedAt = row.checked_at === null ? null : isoOf(row.checked_at);
        const evidenceRefs = [...new Set(packet.observations.map((observation) => observation.ref))];
        const linked = new Set<string>();
        for (const snapshot of packet.cases) {
          if (labCaseIds.has(snapshot.case_id)) linked.add(snapshot.case_id);
        }
        for (const ref of evidenceRefs) {
          for (const caseId of casesByRef.get(ref) ?? []) linked.add(caseId);
        }
        const caseIds = [...linked].sort();
        const candidates = [packet.created_at];
        if (documentUpdatedAt) candidates.push(documentUpdatedAt);
        if (checkedAt) candidates.push(checkedAt);
        return {
          turn_id: row.turn_id,
          kind: packet.kind,
          case_id: caseIds.length === 1 ? caseIds[0]! : null,
          case_ids: caseIds,
          evidence_refs: evidenceRefs,
          state,
          started_at: packet.created_at,
          last_update: latestIso(candidates),
          checked_at: checkedAt,
          connection: row.connection,
          cancel_requested: row.cancel_requested,
          error_code: errorCode,
        };
      });
      turns.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)
        || (a.turn_id < b.turn_id ? 1 : a.turn_id > b.turn_id ? -1 : 0));

      const openInquiryIds = new Set(inquiryRows.map((row) => row.inquiry_id));
      const questionsByInquiry = new Map<string, typeof questionRows>();
      for (const row of questionRows) {
        if (!openInquiryIds.has(row.inquiry_id)) continue;
        const current = questionsByInquiry.get(row.inquiry_id) ?? [];
        current.push(row);
        questionsByInquiry.set(row.inquiry_id, current);
      }
      const inquiries = inquiryRows.map((row) => {
        if (typeof row.inquiry_id !== 'string' || typeof row.case_id !== 'string' ||
            !labCaseIds.has(row.case_id)) return unreadable();
        if (!Array.isArray(row.case_refs) || row.case_refs.length === 0 ||
            row.case_refs.some((ref) => !Value.Check(Id, ref)) ||
            new Set(row.case_refs).size !== row.case_refs.length) return unreadable();
        const startedAt = isoOf(row.started_at);
        const questions = questionsByInquiry.get(row.inquiry_id) ?? [];
        const candidates = [startedAt];
        let pending = 0;
        let latestRejection: { at: number; ordinal: number; reason: string } | null = null;
        for (const question of questions) {
          if (typeof question.ordinal !== 'number' || !Number.isFinite(question.ordinal)) {
            return unreadable();
          }
          candidates.push(isoOf(question.question_recorded_at));
          if (question.result_status === null) {
            pending += 1;
            continue;
          }
          const resultAt = isoOf(question.result_recorded_at);
          candidates.push(resultAt);
          if (question.result_status === 'completed') {
            if (question.rejection_reason !== null) return unreadable();
            continue;
          }
          if (question.result_status !== 'rejected' ||
              !Value.Check(InquiryRejectionReason, question.rejection_reason)) return unreadable();
          const at = Date.parse(resultAt);
          if (!latestRejection || at > latestRejection.at ||
              (at === latestRejection.at && question.ordinal > latestRejection.ordinal)) {
            latestRejection = { at, ordinal: question.ordinal, reason: question.rejection_reason };
          }
        }
        return {
          inquiry_id: row.inquiry_id,
          case_id: row.case_id,
          evidence_refs: row.case_refs as string[],
          state: 'pending' as const,
          started_at: startedAt,
          last_update: latestIso(candidates),
          error_code: latestRejection?.reason ?? null,
          questions_pending: pending,
          questions_total: questions.length,
        };
      });
      inquiries.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)
        || (a.inquiry_id < b.inquiry_id ? 1 : a.inquiry_id > b.inquiry_id ? -1 : 0));

      return reply.send({ v: '1.0', lab_id: actor.labId, turns, inquiries });
    } catch {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
  });

}
