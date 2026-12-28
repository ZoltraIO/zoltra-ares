import { Value } from '@sinclair/typebox/value';
import type { PoolClient } from 'pg';
import {
  CaseFinding, type CaseSnapshot, type PacketCase,
} from '../contracts/v1.js';

// Case fields shared by every defender packet snapshot. The seven-key base
// stays the exact closed CaseSnapshot used by case reads and P08 tool packets;
// observe/message packets may add the case's attributed findings so a restored
// defender can read analyst findings and linked corrections without changing
// them.
export type CaseSnapshotRow = {
  case_id: string; revision: number; owner: string; status: CaseSnapshot['status'];
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string;
};

export function caseSnapshotOf(row: CaseSnapshotRow): CaseSnapshot {
  return {
    case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
    scope: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id },
    evidence_refs: [row.evidence_ref], outstanding_action_ids: [],
  };
}

export function packetCaseOf(
  row: CaseSnapshotRow, findings: readonly CaseFinding[] = [],
): PacketCase {
  const view: PacketCase = caseSnapshotOf(row);
  if (findings.length) view.findings = [...findings];
  return view;
}

// Read the lab-scoped immutable p10 findings for the named cases in the same
// order as GET /api/v1/cases/:id/findings (recorded_at, finding_id), deriving
// live correction_ids from stored rows. A P06-only database without the P10
// slice has no findings; hosted and composed labs have the table.
export async function loadCaseFindings(
  db: PoolClient, labId: string, caseIds: readonly string[],
): Promise<Map<string, CaseFinding[]>> {
  const byCase = new Map<string, CaseFinding[]>();
  const ids = [...new Set(caseIds)];
  if (!ids.length) return byCase;
  const { rows: [table] } = await db.query<{ present: string | null }>(
    "SELECT to_regclass('p10_findings')::text AS present");
  if (!table?.present) return byCase;
  const { rows } = await db.query<{
    finding_id: string; case_id: string; corrects_finding_id: string | null;
    body: unknown;
  }>(`
    SELECT finding_id, case_id::text AS case_id, corrects_finding_id, body
    FROM p10_findings
    WHERE lab_id=$1 AND case_id::text = ANY($2::text[])
    ORDER BY recorded_at, finding_id`, [labId, ids]);
  if (!rows.length) return byCase;
  const { rows: corrections } = await db.query<{
    finding_id: string; corrects_finding_id: string;
  }>(`
    SELECT finding_id, corrects_finding_id FROM p10_findings
    WHERE lab_id=$1 AND corrects_finding_id = ANY($2::text[])
    ORDER BY recorded_at, finding_id`, [labId, rows.map((row) => row.finding_id)]);
  const correctionIds = new Map<string, string[]>();
  for (const row of corrections) {
    const list = correctionIds.get(row.corrects_finding_id) ?? [];
    list.push(row.finding_id);
    correctionIds.set(row.corrects_finding_id, list);
  }
  for (const row of rows) {
    const body = row.body && typeof row.body === 'object' && !Array.isArray(row.body)
      ? row.body as Record<string, unknown> : {};
    const { v: _v, lab_id: _labId, case_id: _caseId, ...rest } = body;
    const candidate: unknown = {
      ...rest,
      finding_id: row.finding_id,
      corrects_finding_id: row.corrects_finding_id,
      correction_ids: correctionIds.get(row.finding_id) ?? [],
    };
    if (!Value.Check(CaseFinding, candidate)) throw new Error('invalid_case_finding');
    const finding = candidate as CaseFinding;
    const list = byCase.get(row.case_id) ?? [];
    list.push(finding);
    byCase.set(row.case_id, list);
  }
  return byCase;
}
