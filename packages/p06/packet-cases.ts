import { Value } from '@sinclair/typebox/value';
import type { PoolClient } from 'pg';
import {
  CaseFinding, type CaseSnapshot, type DefenderPacket, type PacketCase,
} from '../contracts/v1.js';

// Case fields shared by every defender packet snapshot. The seven-key base
// stays the exact closed CaseSnapshot used by case reads and P08 tool packets.
// Persisted observe/message turn packets keep that base for old readers while
// the per-case p06_defender_turns.case_findings snapshot supplies attributed
// findings and linked corrections on the effective view and defender PUT.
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

export type CaseFindingsSnapshot = Record<string, CaseFinding[]>;

// Persisted per-case finding snapshots omit empty cases and keep the same
// lab-scoped order as loadCaseFindings (recorded_at, finding_id).
export function snapshotOf(
  findings: ReadonlyMap<string, readonly CaseFinding[]>,
): CaseFindingsSnapshot {
  const record: CaseFindingsSnapshot = {};
  for (const caseId of [...findings.keys()].sort()) {
    const list = findings.get(caseId) ?? [];
    if (list.length) record[caseId] = [...list];
  }
  return record;
}

export function parseFindingsSnapshot(raw: unknown): Map<string, CaseFinding[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('invalid_case_findings_snapshot');
  const snapshot = new Map<string, CaseFinding[]>();
  for (const [caseId, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) throw new Error('invalid_case_findings_snapshot');
    for (const entry of value) {
      if (!Value.Check(CaseFinding, entry)) throw new Error('invalid_case_finding');
    }
    if (value.length) snapshot.set(caseId, [...value] as CaseFinding[]);
  }
  return snapshot;
}

// Packets written by the short-lived candidate that embedded findings inside
// case snapshots are still readable and stale-checkable as their own snapshot.
export function embeddedCaseFindings(packet: DefenderPacket): Map<string, CaseFinding[]> | null {
  let present = false;
  const snapshot = new Map<string, CaseFinding[]>();
  for (const view of packet.cases) {
    const stored = (view as PacketCase).findings;
    if (stored === undefined) continue;
    present = true;
    if (!Array.isArray(stored)) throw new Error('invalid_case_finding');
    for (const entry of stored) {
      if (!Value.Check(CaseFinding, entry)) throw new Error('invalid_case_finding');
    }
    if (stored.length) snapshot.set(view.case_id, [...stored]);
  }
  return present ? snapshot : null;
}

export function packetCaseWithFindings(
  view: PacketCase, findings: readonly CaseFinding[] = [],
): PacketCase {
  const { findings: _stored, ...base } = view;
  if (!findings.length) return base;
  return { ...base, findings: [...findings] };
}

export function packetWithFindings<T extends DefenderPacket>(
  packet: T, byCase: ReadonlyMap<string, readonly CaseFinding[]>,
): T {
  return {
    ...packet,
    cases: packet.cases.map((view) => packetCaseWithFindings(view, byCase.get(view.case_id) ?? [])),
  } as T;
}

// Read the lab-scoped immutable p10 findings for the named cases in the same
// order as GET /api/v1/cases/:id/findings (recorded_at, finding_id), deriving
// live correction_ids from stored rows. A P06-only database without the P10
// slice has no findings; hosted and composed labs have the table.
export async function loadCaseFindings(
  db: PoolClient, labId: string, caseIds: readonly string[], asOf?: string,
): Promise<Map<string, CaseFinding[]>> {
  const byCase = new Map<string, CaseFinding[]>();
  const ids = [...new Set(caseIds)];
  if (!ids.length) return byCase;
  const { rows: [table] } = await db.query<{ present: string | null }>(
    "SELECT to_regclass('p10_findings')::text AS present");
  if (!table?.present) return byCase;
  const cutoff = asOf === undefined ? '' : ' AND recorded_at <= $3::timestamptz';
  const findingParams = asOf === undefined ? [labId, ids] : [labId, ids, asOf];
  const { rows } = await db.query<{
    finding_id: string; case_id: string; corrects_finding_id: string | null;
    body: unknown;
  }>(`
    SELECT finding_id, case_id::text AS case_id, corrects_finding_id, body
    FROM p10_findings
    WHERE lab_id=$1 AND case_id::text = ANY($2::text[])${cutoff}
    ORDER BY recorded_at, finding_id`, findingParams);
  if (!rows.length) return byCase;
  const correctionParams = asOf === undefined ? [labId, rows.map((row) => row.finding_id)]
    : [labId, rows.map((row) => row.finding_id), asOf];
  const { rows: corrections } = await db.query<{
    finding_id: string; corrects_finding_id: string;
  }>(`
    SELECT finding_id, corrects_finding_id FROM p10_findings
    WHERE lab_id=$1 AND corrects_finding_id = ANY($2::text[])${cutoff}
    ORDER BY recorded_at, finding_id`, correctionParams);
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
