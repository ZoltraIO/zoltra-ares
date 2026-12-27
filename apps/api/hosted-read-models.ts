// Hosted read models: case views, obligations, assessed severity, payment facts and check markers.
import { Value } from '@sinclair/typebox/value';
import type { Pool } from 'pg';
import { ActionView } from '../../packages/contracts/p08.js';
import { HoldReceipt, RecheckReceipt, ReplyReceipt } from '../../packages/contracts/connector-work.js';
import type { FindingSeverity } from '../../packages/contracts/p10.js';
import { configStaff } from '../../packages/p03/config.js';
import {
  analystCaseFacts, analystCaseFields, analystFactPrincipals, analystRecordCitations,
} from './hosted-analyst-facts.js';
import type { HostedP03Config } from './hosted-confirmation.js';
import { fallbackMemberLabel } from './hosted-labels.js';
import type { SearchDefenderCitation, SearchRawCitation } from './hosted-search.js';

// One scheduled recheck run stores the full action view it produced. The case
// obligation read exposes only that run's recorded time and outcome, and only
// when the stored view belongs to the exact lab, case and hold action. Missing,
// malformed or mismatched stored results stay null instead of being guessed.
function recordedRecheckRun(
  labId: string, caseId: string, run: { action_id: string; result: unknown },
): { checked_at: string | null; outcome: string | null } {
  const unknown = { checked_at: null, outcome: null };
  if (!Value.Check(ActionView, run.result)) return unknown;
  const view = run.result;
  if (view.lab_id !== labId || view.case_id !== caseId || view.action_id !== run.action_id) {
    return unknown;
  }
  return { checked_at: view.recheck.last_checked_at, outcome: view.recheck.last_result };
}

export function inquiryAnswerKey(inquiryId: string, questionId: string): string {
  return JSON.stringify([inquiryId, questionId]);
}

type AcceptedInquiryAnswer = {
  recordedAt: string;
  answerSource: 'zoltra' | 'ares' | null;
};

// Accepted inquiry answers keep the stored result row's own recorded time and
// stored answer source. The row is scoped to the exact lab and case; no
// question, inquiry or synthesis time is substituted. answer_source is only
// what the writer stored with that accepted result row: the built-in ARES
// child declares "ares"; deferred defender turns store null because the turn
// contract records only the configured commander_id and no proven producer
// for the exact answer. Legacy rows stay null with no backfill, and neither
// value is inferred from text, turn matches or lab defaults. Each missing
// fact stays unknown independently.
export async function acceptedInquiryAnswers(
  pool: Pool, labId: string, caseId: string,
): Promise<Map<string, AcceptedInquiryAnswer>> {
  const { rows } = await pool.query<{
    inquiry_id: string; question_id: string; recorded_at: Date; answer_source: string | null;
  }>(`
    SELECT r.inquiry_id, r.question_id, r.recorded_at, r.answer_source
    FROM p06_inquiry_question_results r
    JOIN p06_inquiries i ON i.lab_id=r.lab_id AND i.inquiry_id=r.inquiry_id
    WHERE r.lab_id=$1 AND i.case_id::text=$2 AND r.status='completed'`,
  [labId, caseId]);
  return new Map(rows.map((row) => [
    inquiryAnswerKey(row.inquiry_id, row.question_id),
    {
      recordedAt: row.recorded_at.toISOString(),
      answerSource: row.answer_source === 'zoltra' || row.answer_source === 'ares'
        ? row.answer_source : null,
    },
  ]));
}

export type CaseRow = {
  case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string; opened_at: Date;
  attached_refs?: string[] | null;
  source_record?: unknown;
};

export function caseView(row: CaseRow) {
  return {
    case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
    scope: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id },
    evidence_refs: [...new Set([row.evidence_ref, ...(row.attached_refs ?? [])])],
    outstanding_action_ids: [],
    opened_at: row.opened_at.toISOString(),
  };
}

export type ObservationCaseLinkRows = {
  opened_from: CaseRow[];
  cited_by: Array<{ row: CaseRow; citations: SearchRawCitation[] }>;
};

export function createHostedCaseStore(pool: Pool) {
  const options = { pool };

  async function caseRows(lab: string, where = '', params: unknown[] = []): Promise<CaseRow[]> {
    const { rows } = await options.pool.query<CaseRow>(`
      SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
             c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                       FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                         AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
             COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
      FROM cases c WHERE c.lab_id=$1 ${where}
      ORDER BY opened_at, c.case_id`, [lab, ...params]);
    return rows;
  }

  // Exact record-to-case links for the visible observations of one search page,
  // strictly lab-scoped. opened_from holds cases whose immutable opening evidence
  // ref (cases.evidence_ref) is exactly the record ref; a kind:"attach" change
  // never makes a case opened from that record. cited_by holds cases whose
  // shared findings cite the exact full record ref in evidence_refs, deduplicated
  // per case with attribution: stored observe-turn finding outputs (attributed to
  // the same cases the obligations defender_findings projection assigns: opening
  // ref exactly, or recorded subject org_id and native_invoice_id) and stored
  // shared analyst p10_findings rows (attributed only to the finding's own case).
  // Private message turns, message outputs, drafts and chat never create a link,
  // and record invoice/subject similarity, message text and ref prefixes or
  // substrings never link a record. Both lists are independent and ordered by
  // opened_at then case_id. Every requested ref gets an entry.
  async function observationCaseLinkRows(
    lab: string, refs: string[],
  ): Promise<Map<string, ObservationCaseLinkRows>> {
    const visible = new Set(refs);
    const links = new Map<string, ObservationCaseLinkRows>();
    for (const ref of visible) links.set(ref, { opened_from: [], cited_by: [] });
    if (visible.size === 0) return links;
    const { rows: allCases } = await options.pool.query<CaseRow>(`
      SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
             c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             src.record AS source_record,
             COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                       FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                         AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
             COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
      FROM cases c
      LEFT JOIN observations src ON src.lab_id=c.lab_id AND src.ref=c.evidence_ref
      WHERE c.lab_id=$1
      ORDER BY opened_at, c.case_id`, [lab]);
    const casesById = new Map(allCases.map((row) => [row.case_id, row]));
    for (const row of allCases) {
      if (!visible.has(row.evidence_ref)) continue;
      links.get(row.evidence_ref)!.opened_from.push(row);
    }
    const cited = new Map<string, Map<string, SearchRawCitation[]>>();
    const addCitation = (ref: string, caseId: string, citation: SearchRawCitation) => {
      const byCase = cited.get(ref) ?? new Map<string, SearchRawCitation[]>();
      const list = byCase.get(caseId) ?? [];
      list.push(citation);
      byCase.set(caseId, list);
      cited.set(ref, byCase);
    };
    const { rows: turnRows } = await options.pool.query<{
      turn_id: string; defender_id: string | null; result: unknown;
    }>(`
      SELECT t.turn_id, t.packet->>'commander_id' AS defender_id, t.result
      FROM p06_defender_turns t
      WHERE t.lab_id=$1 AND t.packet->>'kind'='observe' AND t.result IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(t.result->'outputs')='array' THEN t.result->'outputs' ELSE '[]'::jsonb END
          ) AS output
          WHERE output->>'type'='finding'
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(output->'evidence_refs')='array'
                     THEN output->'evidence_refs' ELSE '[]'::jsonb END
              ) AS cited(ref)
              WHERE cited.ref = ANY($2::text[])
            )
        )
      ORDER BY t.turn_id`, [lab, [...visible]]);
    for (const turn of turnRows) {
      const result = turn.result && typeof turn.result === 'object'
        ? turn.result as { outputs?: unknown; recorded_at?: unknown } : null;
      const outputs = Array.isArray(result?.outputs) ? result.outputs : [];
      const defenderCitation: SearchDefenderCitation = {
        source: 'zoltra',
        defender_id: turn.defender_id ?? 'lab-defender',
        defender_label: 'Lab defender',
        turn_id: turn.turn_id,
        output_id: null,
        recorded_at: typeof result?.recorded_at === 'string' ? result.recorded_at : null,
      };
      for (const raw of outputs) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const output = raw as {
          type?: unknown; evidence_refs?: unknown; subject?: unknown; output_id?: unknown;
        };
        if (output.type !== 'finding' || !Array.isArray(output.evidence_refs)) continue;
        const findingRefs = output.evidence_refs.filter((ref): ref is string => typeof ref === 'string');
        const citedVisible = [...new Set(findingRefs.filter((ref) => visible.has(ref)))];
        if (citedVisible.length === 0) continue;
        const refSet = new Set(findingRefs);
        const subject = output.subject && typeof output.subject === 'object' && !Array.isArray(output.subject)
          ? output.subject as { org_id?: unknown; native_invoice_id?: unknown } : null;
        const orgId = typeof subject?.org_id === 'string' ? subject.org_id : null;
        const invoiceId = typeof subject?.native_invoice_id === 'string' ? subject.native_invoice_id : null;
        const matched = allCases.filter((row) =>
          refSet.has(row.evidence_ref) ||
          (orgId !== null && invoiceId !== null && row.org_id === orgId && row.native_invoice_id === invoiceId));
        if (matched.length === 0) continue;
        const citation = {
          ...defenderCitation,
          output_id: typeof output.output_id === 'string' ? output.output_id : null,
        };
        for (const ref of citedVisible) {
          for (const row of matched) addCitation(ref, row.case_id, citation);
        }
      }
    }
    const analystCitations = await analystRecordCitations(options.pool, lab, [...visible]);
    for (const [ref, list] of analystCitations) {
      for (const citation of list) {
        if (!casesById.has(citation.case_id)) continue;
        addCitation(ref, citation.case_id, citation);
      }
    }
    for (const [ref, byCase] of cited) {
      const entry = links.get(ref);
      if (!entry) continue;
      entry.cited_by = allCases
        .filter((row) => byCase.has(row.case_id))
        .map((row) => ({ row, citations: byCase.get(row.case_id)! }));
    }
    return links;
  }

  return { caseRows, observationCaseLinkRows };
}

export type AssessedSeverity = { assessed_severity: FindingSeverity | null; finding_id: string | null };
export const UNASSESSED: AssessedSeverity = Object.freeze({
  assessed_severity: null, finding_id: null,
});
const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 5, high: 4, medium: 3, low: 2, informational: 1,
};
const SEVERITY_VALUES = new Set<string>(Object.keys(SEVERITY_RANK));

// Highest uncorrected finding a person recorded on each requested case,
// strictly lab scoped. Any correction row in the same lab naming a finding
// in corrects_finding_id supersedes it, so a correction chain leaves only
// its latest correction standing. Equal severity keeps the oldest recorded_at
// then finding_id, matching findingsForCase order. A case with no standing
// finding is null/null (unassessed); a stored finding whose severity is
// missing or not a contract value throws so the read fails instead of
// reporting unassessed, and a failed query is never turned into null.

export async function assessedSeverityByCase(
  pool: Pool, lab: string, caseIds: string[],
): Promise<Map<string, AssessedSeverity>> {
  const options = { pool };
  const unique = [...new Set(caseIds)];
  const assessed = new Map<string, AssessedSeverity>();
  if (!unique.length) return assessed;
  const { rows } = await options.pool.query<{
    finding_id: string; case_id: string; severity: unknown;
  }>(`
    SELECT f.finding_id, f.case_id::text AS case_id, f.body->'severity' AS severity
    FROM p10_findings f
    WHERE f.lab_id=$1 AND f.case_id::text = ANY($2::text[])
      AND NOT EXISTS (
        SELECT 1 FROM p10_findings c
        WHERE c.lab_id=f.lab_id AND c.corrects_finding_id=f.finding_id
      )
    ORDER BY f.recorded_at, f.finding_id`, [lab, unique]);
  for (const row of rows) {
    if (typeof row.severity !== 'string' || !SEVERITY_VALUES.has(row.severity)) {
      throw new Error('invalid_finding_severity');
    }
    const severity = row.severity as FindingSeverity;
    const current = assessed.get(row.case_id);
    if (!current?.assessed_severity ||
        SEVERITY_RANK[severity] > SEVERITY_RANK[current.assessed_severity]) {
      assessed.set(row.case_id, { assessed_severity: severity, finding_id: row.finding_id });
    }
  }
  return assessed;
}

export type CasePaymentFact = {
  state: 'linked' | 'unlinked' | 'unknown';
  reason: 'payment_store_unavailable' | null;
  links: Array<{
    business_payment_ref: string; org_id: string; kill_bill_invoice_id: string;
    amount_minor: number; currency: string;
    kill_bill_payment_status: string; formance_settlement_status: string; erpnext_mirror_status: string;
    workflow_status: string; needs_reconciliation: boolean; reconciliation_reason: string | null;
    settle_at: string; created_at: string; updated_at: string;
  }>;
};

// A case links to a payment only through the recorded p09_payments row whose
// case_id names this case. Invoice number, organization, the case source and
// settlement observations are never payment links. A missing or unreadable
// payment store is unknown, never "not linked".
export async function paymentFactFor(pool: Pool, lab: string, caseId: string): Promise<CasePaymentFact> {
  const options = { pool };
  try {
    const { rows } = await options.pool.query<{
      business_payment_ref: string; org_id: string; kill_bill_invoice_id: string;
      amount_minor: string; currency: string;
      kill_bill_payment_status: string; formance_settlement_status: string; erpnext_mirror_status: string;
      workflow_status: string; needs_reconciliation: boolean; reconciliation_reason: string | null;
      settle_at: Date; created_at: Date; updated_at: Date;
    }>(`
      SELECT business_payment_ref, org_id, kill_bill_invoice_id, amount_minor::text AS amount_minor,
             currency, kill_bill_payment_status, formance_settlement_status, erpnext_mirror_status,
             workflow_status, needs_reconciliation, reconciliation_reason,
             settle_at, created_at, updated_at
      FROM p09_payments
      WHERE lab_id=$1 AND case_id=$2::uuid
      ORDER BY created_at, business_payment_ref`, [lab, caseId]);
    const links = rows.map((row) => ({
      business_payment_ref: row.business_payment_ref,
      org_id: row.org_id,
      kill_bill_invoice_id: row.kill_bill_invoice_id,
      amount_minor: Number(row.amount_minor),
      currency: row.currency,
      kill_bill_payment_status: row.kill_bill_payment_status,
      formance_settlement_status: row.formance_settlement_status,
      erpnext_mirror_status: row.erpnext_mirror_status,
      workflow_status: row.workflow_status,
      needs_reconciliation: row.needs_reconciliation,
      reconciliation_reason: row.reconciliation_reason,
      settle_at: row.settle_at.toISOString(),
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    }));
    return { state: links.length ? 'linked' : 'unlinked', reason: null, links };
  } catch {
    return { state: 'unknown', reason: 'payment_store_unavailable', links: [] };
  }
}

// Derive the current business obligation for each case strictly from
// persisted lab evidence, defender results, P08 actions and connector work
// receipts. Nothing here is a fixture result or a synthesized success.
export type HostedObligationDeps = {
  pool: Pool;
  p03Config: HostedP03Config | undefined;
  nowMs: () => number;
  labelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, string>>;
  caseRows: (lab: string, where?: string, params?: unknown[]) => Promise<CaseRow[]>;
  assessedSeverityByCase: (lab: string, caseIds: string[]) => Promise<Map<string, AssessedSeverity>>;
  paymentFactFor: (lab: string, caseId: string) => Promise<CasePaymentFact>;
  independentRecheckConfirmed: (
    actionStatus: string, view: Record<string, unknown>,
    work: { work_id?: string; attempt_id?: string; status?: string } | null,
    receipt: RecheckReceipt | null,
  ) => boolean;
};
export async function obligationsFor(deps: HostedObligationDeps, lab: string, onlyCaseId?: string) {
  const options = { pool: deps.pool };
  const {
    p03Config, nowMs, labelsFor, caseRows, assessedSeverityByCase, paymentFactFor,
    independentRecheckConfirmed,
  } = deps;
  const cases = onlyCaseId
    ? await caseRows(lab, 'AND c.case_id::text=$2', [onlyCaseId])
    : await caseRows(lab);
  if (!cases.length) return [];
  const facts = await analystCaseFacts(options.pool, lab, cases.map((row) => row.case_id));
  const assessed = await assessedSeverityByCase(lab, cases.map((row) => row.case_id));
  const ownerLabels = await labelsFor(lab, [
    ...cases.map((row) => row.owner),
    ...analystFactPrincipals(facts),
  ]);
  const { rows: turnRows } = await options.pool.query<{
    turn_id: string;
    packet: { commander_id?: string } | null;
    result: { recorded_at?: string; outputs?: Array<Record<string, unknown>> } | null;
  }>(`
    SELECT turn_id, packet, result FROM p06_defender_turns
    WHERE lab_id=$1 AND result IS NOT NULL
    ORDER BY (result->>'recorded_at')::timestamptz DESC NULLS LAST, turn_id DESC LIMIT 50`, [lab]);

  const obligations: Array<Record<string, unknown>> = [];
  for (const caseRow of cases) {
    const { rows: [obs] } = await options.pool.query<{
      ref: string; native_id: string; record: Record<string, unknown>; received_at: Date;
    }>(`SELECT ref::text AS ref, native_id, record, received_at FROM observations
        WHERE lab_id=$1 AND ref=$2`, [lab, caseRow.evidence_ref]);
    const defenderFindings = [];
    for (const turn of turnRows) {
      const outputs = Array.isArray(turn.result?.outputs) ? turn.result.outputs : [];
      const matching = outputs.filter((output) => {
        const refs = Array.isArray(output.evidence_refs) ? output.evidence_refs : [];
        const subject = (output.subject ?? {}) as { org_id?: string; native_invoice_id?: string };
        return refs.includes(caseRow.evidence_ref) ||
          (subject.org_id === caseRow.org_id && subject.native_invoice_id === caseRow.native_invoice_id);
      });
      if (matching.length) {
        defenderFindings.push({
          turn_id: turn.turn_id,
          defender_id: turn.packet?.commander_id ?? 'lab-defender',
          defender_label: 'Lab defender',
          recorded_at: turn.result?.recorded_at ?? null,
          outputs: matching,
        });
      }
    }
    const { rows: actionRows } = await options.pool.query<{
      action_id: string; status: string; view: Record<string, unknown>; created_at: Date; updated_at: Date;
    }>(`
      SELECT action_id, status, view, created_at, updated_at FROM p08_actions
      WHERE lab_id=$1 AND case_id=$2::uuid ORDER BY created_at, action_id`, [lab, caseRow.case_id]);
    const actionIds = actionRows.map((row) => row.action_id);
    const { rows: works } = await options.pool.query<{
      work_id: string; kind: string; action_id: string; case_id: string | null; attempt_id: string;
      status: string; payload: Record<string, unknown>; receipt: Record<string, unknown> | null;
      claimed_at: Date | null; begun_at: Date | null; completed_at: Date | null; created_at: Date;
    }>(`
      SELECT work_id, kind, action_id, case_id::text AS case_id, attempt_id, status, payload, receipt,
             claimed_at, begun_at, completed_at, created_at
      FROM hosted_connector_work
      WHERE lab_id=$1 AND (action_id = ANY($2::text[]) OR case_id=$3::uuid)
      ORDER BY created_at, work_id`, [lab, actionIds, caseRow.case_id]);
    const actions: Array<Record<string, unknown>> = actionRows.map((row) => ({
      ...row.view,
      action_id: row.action_id,
      status: row.status,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    }));
    const primary = (actions.find((item) => {
      const request = item.request as { capability?: string } | undefined;
      return request?.capability === 'bill.hold';
    }) ?? actions.at(-1) ?? null) as (Record<string, unknown> & {
      action_id?: string; status?: string; reason?: string | null;
      targets?: Array<Record<string, unknown>>; request?: Record<string, unknown>;
      decision?: Record<string, unknown> | null; authorization?: Record<string, unknown> | null;
      requested?: Record<string, unknown> | null; refused?: Record<string, unknown> | null;
      protection?: Record<string, unknown> | null; impact?: Record<string, unknown> | null;
      recheck?: Record<string, unknown> | null;
    }) | null;
    const holdWork = works.find((item) => item.kind === 'invoice.hold') ?? null;
    // The latest recheck is the current independent readback: an earlier
    // confirmation cannot mask a later lapse.
    const recheckWork = works.filter((item) => item.kind === 'invoice.recheck').at(-1) ?? null;
    const replyWorks = works.filter((item) => item.kind === 'ticket.reply');
    const { rows: notificationRows } = actionIds.length
      ? await options.pool.query<{
          notification_id: string; action_id: string; kind: string; payload: Record<string, unknown>;
          recorded_at: Date;
        }>(`
          SELECT notification_id::text AS notification_id, action_id, kind, payload, recorded_at
          FROM p08_owner_notifications
          WHERE lab_id=$1 AND action_id = ANY($2::text[])
          ORDER BY recorded_at, notification_id`, [lab, actionIds])
      : { rows: [] };
    const { rows: recheckRunRows } = actionIds.length
      ? await options.pool.query<{
          run_id: string; action_id: string; trigger: string; result: unknown;
          notification_id: string | null; recorded_at: Date;
        }>(`
          SELECT run_id, action_id, trigger, result, notification_id::text AS notification_id, recorded_at
          FROM p08_recheck_runs
          WHERE lab_id=$1 AND action_id = ANY($2::text[])
          ORDER BY recorded_at, run_id`, [lab, actionIds])
      : { rows: [] };
    const holdReceipt = holdWork?.receipt && Value.Check(HoldReceipt, holdWork.receipt)
      ? holdWork.receipt as HoldReceipt : null;
    const recheckReceipt = recheckWork?.receipt && Value.Check(RecheckReceipt, recheckWork.receipt)
      ? recheckWork.receipt as RecheckReceipt : null;
    const target = (primary?.targets ?? []).find((item) => item.invoice_name === caseRow.native_invoice_id)
      ?? (primary?.targets?.[0] ?? null);
    const support = p03Config ? configStaff(p03Config, 'support') : undefined;
    const nativeTicket = /^ticket-(\d+)$/.exec(obs?.native_id ?? '');
    const caseTicket = nativeTicket ? Number(nativeTicket[1]) : null;
    const firstReplyWork = replyWorks[0] ?? null;
    const firstReplyPayload = firstReplyWork?.payload ?? {};
    const firstReplyReceipt = firstReplyWork?.receipt && Value.Check(ReplyReceipt, firstReplyWork.receipt)
      ? firstReplyWork.receipt as ReplyReceipt : null;
    const firstReplyBody = typeof firstReplyPayload.body === 'string' ? firstReplyPayload.body : null;
    const firstQueuedTicket = typeof firstReplyPayload.ticket_id === 'number' ? firstReplyPayload.ticket_id : null;
    // The legacy response field keeps the first reply's existing contract and
    // verification. The reply list shows queued work always, and native
    // receipt details only when the receipt is bound to this work item,
    // attempt and case ticket; its actor is a public label, never the login.
    const firstReplyVerified = Boolean(support && firstReplyWork && firstReplyReceipt &&
      firstReplyWork.status === 'completed' && firstReplyReceipt.outcome === 'replied' && firstReplyReceipt.acted_by &&
      firstReplyReceipt.acted_by.zammad_user_id === support.zammad_user_id &&
      firstReplyReceipt.acted_by.login === support.zammad_login &&
      firstQueuedTicket !== null && caseTicket !== null && firstQueuedTicket === caseTicket &&
      firstReplyReceipt.ticket_id === firstQueuedTicket &&
      firstReplyPayload.case_id === caseRow.case_id && firstReplyPayload.org_id === caseRow.org_id &&
      firstReplyWork.case_id === caseRow.case_id &&
      firstReplyReceipt.reply_article && firstReplyReceipt.reply_article.internal === false &&
      firstReplyReceipt.reply_article.author_id === support.zammad_user_id &&
      firstReplyReceipt.reply_article.sender === 'Agent' &&
      firstReplyReceipt.reply_article.body === firstReplyBody);
    const replies = replyWorks.map((item) => {
      const payload = item.payload ?? {};
      const receipt = item.receipt && Value.Check(ReplyReceipt, item.receipt)
        ? item.receipt as ReplyReceipt : null;
      const body = typeof payload.body === 'string' ? payload.body : null;
      const queuedTicket = typeof payload.ticket_id === 'number' ? payload.ticket_id : null;
      const bound = Boolean(receipt && item.case_id === caseRow.case_id &&
        payload.case_id === caseRow.case_id && payload.org_id === caseRow.org_id &&
        queuedTicket !== null && caseTicket !== null && queuedTicket === caseTicket &&
        receipt.work_id === item.work_id && receipt.attempt_id === item.attempt_id &&
        receipt.ticket_id === caseTicket);
      const verified = Boolean(bound && support && receipt && item.status === 'completed' &&
        receipt.outcome === 'replied' && receipt.acted_by &&
        receipt.acted_by.zammad_user_id === support.zammad_user_id &&
        receipt.acted_by.login === support.zammad_login &&
        receipt.reply_article && receipt.reply_article.internal === false &&
        receipt.reply_article.author_id === support.zammad_user_id &&
        receipt.reply_article.sender === 'Agent' &&
        receipt.reply_article.body === body);
      return {
        action_id: item.action_id,
        work_id: item.work_id,
        status: item.status,
        attempt_id: item.attempt_id,
        ticket_id: queuedTicket,
        outcome: bound && receipt ? receipt.outcome : null,
        detail: bound && receipt ? receipt.detail : null,
        acted_by: bound && receipt?.acted_by ? { role: 'support', label: 'Support agent' } : null,
        reply_article: bound && receipt ? receipt.reply_article : null,
        body,
        verified,
        finished_at: bound && receipt ? receipt.finished_at : null,
      };
    });
    const independentConfirmed = independentRecheckConfirmed(
      typeof primary?.status === 'string' ? primary.status : '', primary ?? {},
      recheckWork ? { work_id: recheckWork.work_id, attempt_id: recheckWork.attempt_id, status: recheckWork.status } : null,
      recheckReceipt);
    const stamps = [
      ...works.map((item) => item.completed_at ?? item.begun_at ?? item.claimed_at ?? item.created_at),
      ...actionRows.map((row) => row.updated_at),
    ].filter((value): value is Date => value instanceof Date);
    const payment = await paymentFactFor(lab, caseRow.case_id);
    obligations.push({
      obligation_id: `obl-${caseRow.case_id}`,
      case_id: caseRow.case_id,
      ...(assessed.get(caseRow.case_id) ?? UNASSESSED),
      ...analystCaseFields(facts, caseRow.case_id, ownerLabels, fallbackMemberLabel),
      case_status: caseRow.status,
      case_revision: caseRow.revision,
      owner: caseRow.owner,
      owner_display_name: ownerLabels[caseRow.owner] ?? fallbackMemberLabel(caseRow.owner),
      org_id: caseRow.org_id,
      source: caseRow.source,
      native_invoice_id: caseRow.native_invoice_id,
      opened_at: caseRow.opened_at.toISOString(),
      observation: obs ? {
        ref: obs.ref, native_id: obs.native_id, record: obs.record,
        received_at: obs.received_at.toISOString(),
      } : null,
      defender_findings: defenderFindings,
      actions,
      primary_action_id: primary?.action_id ?? null,
      decision: primary ? {
        requested: primary.requested ?? null,
        state: primary.decision?.state ?? null,
        principal_id: primary.decision?.principal_id ?? null,
        reason: primary.decision?.reason ?? null,
        recorded_at: primary.decision?.recorded_at ?? null,
        authorization: primary.authorization ?? null,
      } : null,
      effect: primary ? {
        status: primary.status ?? null,
        reason: primary.reason ?? null,
        target_outcome: target?.outcome ?? null,
        workflow_action: target?.workflow_action ?? null,
        invoice_before: holdReceipt?.before ?? target?.before ?? null,
        invoice_after: holdReceipt?.after ?? target?.after ?? null,
        erp_user_id: holdReceipt?.erp_user_id ?? null,
        finished_at: holdReceipt?.finished_at ?? null,
        refused: primary.refused ?? null,
        protection: primary.protection ?? null,
        impact: primary.impact ?? null,
      } : null,
      peer: (primary || holdReceipt) ? {
        ref: primary?.request?.peer_ref ?? null,
        name: holdReceipt?.peer_after?.name ?? holdReceipt?.peer_before?.name ?? null,
        before: holdReceipt?.peer_before ?? null,
        after: holdReceipt?.peer_after ?? null,
        unpaid_payable: Boolean(primary?.protection?.peer_unpaid_payable),
      } : null,
      owner_notifications: notificationRows.map((item) => ({
        notification_id: item.notification_id, action_id: item.action_id, kind: item.kind,
        payload: item.payload, recorded_at: item.recorded_at.toISOString(),
      })),
      recheck: {
        recorded: primary?.recheck ?? null,
        runs: recheckRunRows.map((item) => ({
          run_id: item.run_id, action_id: item.action_id, trigger: item.trigger,
          notification_id: item.notification_id, recorded_at: item.recorded_at.toISOString(),
          ...recordedRecheckRun(lab, caseRow.case_id, item),
        })),
        independent: recheckReceipt ? {
          work_id: recheckWork?.work_id ?? null,
          status: recheckWork?.status ?? null,
          outcome: recheckReceipt.outcome,
          detail: recheckReceipt.detail,
          reader_user_id: recheckReceipt.reader_user_id,
          invoice: recheckReceipt.invoice,
          peer: recheckReceipt.peer,
          finished_at: recheckReceipt.finished_at,
          confirmed: independentConfirmed,
        } : null,
      },
      response: firstReplyWork ? {
        work_id: firstReplyWork.work_id,
        status: firstReplyWork.status,
        attempt_id: firstReplyWork.attempt_id,
        ticket_id: firstReplyReceipt?.ticket_id ?? firstQueuedTicket,
        outcome: firstReplyReceipt?.outcome ?? null,
        detail: firstReplyReceipt?.detail ?? null,
        acted_by: firstReplyReceipt?.acted_by ?? null,
        reply_article: firstReplyReceipt?.reply_article ?? null,
        body: firstReplyBody,
        verified: firstReplyVerified,
        finished_at: firstReplyReceipt?.finished_at ?? null,
      } : {
        work_id: null, status: null, attempt_id: null, ticket_id: null, outcome: null,
        detail: null, acted_by: null, reply_article: null, body: null, verified: false,
        finished_at: null,
      },
      replies,
      payment,
      work_items: works.map((item) => ({
        work_id: item.work_id, kind: item.kind, action_id: item.action_id, attempt_id: item.attempt_id,
        status: item.status,
        claimed_at: item.claimed_at ? item.claimed_at.toISOString() : null,
        begun_at: item.begun_at ? item.begun_at.toISOString() : null,
        completed_at: item.completed_at ? item.completed_at.toISOString() : null,
        created_at: item.created_at.toISOString(),
      })),
      updated_at: (stamps.length ? new Date(Math.max(...stamps.map((date) => date.valueOf()))) : new Date(nowMs())).toISOString(),
    });
  }
  return obligations;
}
