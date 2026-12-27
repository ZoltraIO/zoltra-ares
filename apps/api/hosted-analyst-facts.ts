// Read-only projections of shared analyst finding facts for the hosted case
// lists (Shift, Queue, obligations) and exact record citations for Hunt.
// Only stored shared p10_findings rows are read here. Private drafts
// (p10_drafts) and private chat (p10_chat_messages) never enter these facts,
// and every query is lab scoped.
import { Value } from '@sinclair/typebox/value';
import type { Pool } from 'pg';
import { FindingView, type FindingSeverity } from '../../packages/contracts/p10.js';
import { ResolveCase, type CaseDisposition } from '../../packages/contracts/v1.js';

export type AnalystFindingFact = {
  finding_id: string;
  subject: string;
  severity: FindingSeverity;
  uncertainty: string;
  authored_by: string;
  recorded_at: string;
};

export type CaseClosureFact = {
  disposition: CaseDisposition;
  reason: string;
  actor: string;
  recorded_at: string;
};

export type AnalystCaseFacts = {
  findingsByCase: Map<string, AnalystFindingFact[]>;
  closureByCase: Map<string, CaseClosureFact>;
};

export type AnalystRecordCitation = {
  source: 'analyst';
  case_id: string;
  finding_id: string;
  subject: string;
  severity: FindingSeverity;
  uncertainty: string;
  authored_by: string;
  recorded_at: string;
  standing: boolean;
};

export type LabeledAnalystFinding = AnalystFindingFact & { authored_by_label: string };
export type LabeledCaseClosure = CaseClosureFact & { actor_label: string };
export type AnalystCaseFields = {
  analyst_findings: LabeledAnalystFinding[];
  closure: LabeledCaseClosure | null;
};

type StoredFindingRow = {
  finding_id: string;
  case_id: string;
  principal_id: string;
  body: unknown;
};

function validateStoredFinding(row: StoredFindingRow, labId: string): FindingView {
  const body = row.body;
  if (!Value.Check(FindingView, body) ||
      body.lab_id !== labId || body.case_id !== row.case_id ||
      body.finding_id !== row.finding_id || body.authored_by !== row.principal_id) {
    throw new Error('invalid_stored_finding');
  }
  return body;
}

// Standing analyst findings for each requested case, ordered like
// findingsForCase (recorded_at, finding_id). A correction supersedes the
// finding it names, so only the latest link in a correction chain stands.
// Closure is read only for currently resolved cases from the latest stored
// resolve change; an open case, a missing resolve change or a case with no
// stored closure keeps closure null instead of guessing.
export async function analystCaseFacts(
  pool: Pool, labId: string, caseIds: string[],
): Promise<AnalystCaseFacts> {
  const unique = [...new Set(caseIds)];
  const findingsByCase = new Map<string, AnalystFindingFact[]>();
  const closureByCase = new Map<string, CaseClosureFact>();
  if (unique.length === 0) return { findingsByCase, closureByCase };

  const { rows: findingRows } = await pool.query<{
    finding_id: string; case_id: string; principal_id: string; body: unknown;
  }>(`
    SELECT f.finding_id, f.case_id::text AS case_id, f.principal_id, f.body
    FROM p10_findings f
    WHERE f.lab_id=$1 AND f.case_id::text = ANY($2::text[])
      AND NOT EXISTS (
        SELECT 1 FROM p10_findings correction
        WHERE correction.lab_id=f.lab_id
          AND correction.corrects_finding_id=f.finding_id
      )
    ORDER BY f.recorded_at, f.finding_id`, [labId, unique]);
  for (const row of findingRows) {
    const body = validateStoredFinding(row, labId);
    const list = findingsByCase.get(row.case_id) ?? [];
    list.push({
      finding_id: body.finding_id,
      subject: body.subject,
      severity: body.severity,
      uncertainty: body.uncertainty,
      authored_by: body.authored_by,
      recorded_at: body.recorded_at,
    });
    findingsByCase.set(row.case_id, list);
  }

  const { rows: closureRows } = await pool.query<{
    case_id: string; principal_id: string; recorded_at: Date; change: unknown;
  }>(`
    SELECT DISTINCT ON (h.case_id)
           h.case_id::text AS case_id, h.principal_id, h.recorded_at, h.change
    FROM case_changes h
    JOIN cases current ON current.lab_id=h.lab_id AND current.case_id=h.case_id
    WHERE h.lab_id=$1 AND h.case_id::text = ANY($2::text[])
      AND current.status='resolved'
      AND h.change->'input'->>'kind'='resolve'
    ORDER BY h.case_id, h.revision DESC`, [labId, unique]);
  for (const row of closureRows) {
    const change = row.change;
    if (!change || typeof change !== 'object' || Array.isArray(change)) {
      throw new Error('invalid_stored_closure');
    }
    const { target, input } = change as { target?: unknown; input?: unknown };
    if (target !== row.case_id || !Value.Check(ResolveCase, input) ||
        input.reason.trim().length === 0) {
      throw new Error('invalid_stored_closure');
    }
    closureByCase.set(row.case_id, {
      disposition: input.disposition,
      reason: input.reason,
      actor: row.principal_id,
      recorded_at: row.recorded_at.toISOString(),
    });
  }

  return { findingsByCase, closureByCase };
}

// Principal ids whose server-resolved labels the facts need: finding authors
// and closure actors.
export function analystFactPrincipals(facts: AnalystCaseFacts): string[] {
  const ids = new Set<string>();
  for (const list of facts.findingsByCase.values()) {
    for (const finding of list) ids.add(finding.authored_by);
  }
  for (const closure of facts.closureByCase.values()) ids.add(closure.actor);
  return [...ids];
}

export function analystCaseFields(
  facts: AnalystCaseFacts, caseId: string,
  labels: Record<string, string>, fallback: (principalId: string) => string,
): AnalystCaseFields {
  const analyst_findings = (facts.findingsByCase.get(caseId) ?? []).map((finding) => ({
    ...finding,
    authored_by_label: labels[finding.authored_by] ?? fallback(finding.authored_by),
  }));
  const closure = facts.closureByCase.get(caseId);
  return {
    analyst_findings,
    closure: closure
      ? { ...closure, actor_label: labels[closure.actor] ?? fallback(closure.actor) }
      : null,
  };
}

// Exact analyst finding citations of visible record refs for one lab. A
// citation is recorded only when a shared finding's stored evidence_refs array
// contains the exact full ref; it belongs to that finding's own case. Prefixes,
// substrings, superstrings, invoice/subject similarity, drafts, chat and other
// labs never cite a record. Every stored citation is returned with standing
// false when another same-lab finding names it in corrects_finding_id.
export async function analystRecordCitations(
  pool: Pool, labId: string, refs: string[],
): Promise<Map<string, AnalystRecordCitation[]>> {
  const visible = new Set(refs);
  const citations = new Map<string, AnalystRecordCitation[]>();
  if (visible.size === 0) return citations;
  const { rows } = await pool.query<{
    finding_id: string; case_id: string; principal_id: string; body: unknown; corrected: boolean;
  }>(`
    SELECT f.finding_id, f.case_id::text AS case_id, f.principal_id, f.body,
           EXISTS (
             SELECT 1 FROM p10_findings correction
             WHERE correction.lab_id=f.lab_id
               AND correction.corrects_finding_id=f.finding_id
           ) AS corrected
    FROM p10_findings f
    JOIN cases cited_case ON cited_case.lab_id=f.lab_id AND cited_case.case_id=f.case_id
    WHERE f.lab_id=$1
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(f.body->'evidence_refs')='array'
               THEN f.body->'evidence_refs' ELSE '[]'::jsonb END
        ) AS cited(ref)
        WHERE cited.ref = ANY($2::text[])
      )
    ORDER BY f.recorded_at, f.finding_id`, [labId, [...visible]]);
  for (const row of rows) {
    const body = validateStoredFinding(row, labId);
    const citedVisible = [...new Set(body.evidence_refs.filter((ref) => visible.has(ref)))];
    for (const ref of citedVisible) {
      const list = citations.get(ref) ?? [];
      list.push({
        source: 'analyst',
        case_id: row.case_id,
        finding_id: body.finding_id,
        subject: body.subject,
        severity: body.severity,
        uncertainty: body.uncertainty,
        authored_by: body.authored_by,
        recorded_at: body.recorded_at,
        standing: !row.corrected,
      });
      citations.set(ref, list);
    }
  }
  return citations;
}
