import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  Observation as ObservationSchema,
  isNativeObservation, type NativeObservationRecord, type Observation,
} from '../contracts/v1.js';
import type {
  P19SequenceAttachment, P19SequenceCounts, P19SequenceQualification,
  P19SequenceRevisionAck, P19SequenceRevisionView, P19SequenceUpdatedCase,
  P19SequenceView, P19SequencesRead,
} from '../contracts/p19.js';
import type { P19CaseLink, P19LoadedObservation } from './signals.js';
import {
  evaluateP19Sequences, type P19EvaluatedSequence,
} from './sequences.js';
import { sameSequenceView } from './sequence-support.js';
import {
  isNativeObservationRecord, isP19SequenceRevisionView, isP19SequenceView,
} from './validators.js';
import {
  qualificationForView, type P19CaseScope,
} from './qualification.js';

// Recorded-by marker for automatic sequence revisions created by normal
// connector ingress. It is a system attribution, never a lab member.
export const P19_AUTO_SYNC_RECORDED_BY = 'p19-auto-sync';
// Only these native source families can contribute to a P19 sequence today
// (work_trace, delegated_effect, out_of_assignment_read and capability_probe:
// ai-agent; delegated_effect also erp; settlement: settlement). A native record
// from another source cannot change evaluation.
const P19_SEQUENCE_SOURCES: readonly string[] = ['ai-agent', 'erp', 'settlement'];
const SEQUENCE_KIND_ORDER = [
  'work_trace', 'settlement', 'delegated_effect', 'out_of_assignment_read', 'capability_probe',
] as const;

export function p19SequenceRelevantSource(source: string): boolean {
  return P19_SEQUENCE_SOURCES.includes(source);
}

export type P19LabPrincipal = { labId: string; principalId: string };

export type ObservationRow = {
  ref: string;
  record: Record<string, unknown>;
  received_at: Date;
  provenance: unknown;
};

export type LoadedObservations = {
  normal: P19LoadedObservation[];
  controlled: P19LoadedObservation[];
  normalTotal: number;
  fixtureExcluded: number;
  replayExcluded: number;
  controlledExcluded: number;
};

type StoredSequenceRow = {
  sequence_id: string;
  revision: number;
  view: unknown;
  qualification: string | null;
};

type SequenceRevisionRow = {
  sequence_id: string;
  revision: number;
  recorded_by: string;
  recorded_at: Date;
  sync_reason: string;
  view: unknown;
  qualification: string | null;
  total_count?: number;
};

type OpenCaseRow = {
  case_id: string;
  revision: number;
  owner: string;
  org_id: string;
  source: string;
  native_invoice_id: string;
  evidence_ref: string;
};

export type P19AttachmentState = {
  cases: OpenCaseRow[];
  attached: Map<string, string[]>;
};

export type P19AttachPlan =
  | { kind: 'none' }
  | { kind: 'all'; principal: P19LabPrincipal }
  | { kind: 'case'; caseId: string; principal: P19LabPrincipal }
  | { kind: 'case_owner' };

export type P19SequenceSyncResult = {
  evaluatedSequences: number;
  createdRevisions: number;
  unchangedSequences: number;
  sequenceRevisions: P19SequenceRevisionAck[];
  attachedEvidence: P19SequenceAttachment[];
  casesUpdated: P19SequenceUpdatedCase[];
};

// The legacy P23 checkpoint only permits the nullable replay marker. P19
// controlled defensive examples carry an explicit provenance kind on a native
// observation; widen that same named constraint in place, once, so no new
// schema_migrations row is introduced. The P19 sequence tables are owned by
// this module and created idempotently in the caller's transaction.
export async function ensureP19Schema(db: PoolClient): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(7130042001)');
  const { rows: [ready] } = await db.query<{
    tables: boolean; constraint: boolean; qualification: boolean;
  }>(`
    SELECT to_regclass('p19_sequences') IS NOT NULL
       AND to_regclass('p19_sequence_revisions') IS NOT NULL AS tables,
       EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname='observations_provenance_episode_only'
           AND conrelid='observations'::regclass
           AND pg_get_constraintdef(oid) LIKE '%p19_controlled_example%'
       ) AS constraint,
       EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'p19_sequences'
           AND column_name = 'qualification'
       ) AND EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'p19_sequence_revisions'
           AND column_name = 'qualification'
       ) AS qualification`);
  if (ready?.tables && ready.constraint && ready.qualification) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS p19_sequences (
      lab_id text NOT NULL,
      sequence_id text NOT NULL,
      kind text NOT NULL,
      org_id text NOT NULL,
      revision integer NOT NULL,
      state text NOT NULL,
      classification text NOT NULL,
      completeness text NOT NULL,
      reported boolean NOT NULL,
      rule_id text NOT NULL,
      rule_revision text NOT NULL,
      evidence_refs jsonb NOT NULL,
      linked_case_ids jsonb NOT NULL,
      view jsonb NOT NULL,
      qualification text,
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (lab_id, sequence_id)
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS p19_sequence_revisions (
      lab_id text NOT NULL,
      sequence_id text NOT NULL,
      revision integer NOT NULL,
      kind text NOT NULL,
      org_id text NOT NULL,
      state text NOT NULL,
      classification text NOT NULL,
      completeness text NOT NULL,
      reported boolean NOT NULL,
      rule_id text NOT NULL,
      rule_revision text NOT NULL,
      evidence_refs jsonb NOT NULL,
      linked_case_ids jsonb NOT NULL,
      sync_reason text NOT NULL,
      recorded_by text NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      view jsonb NOT NULL,
      qualification text,
      PRIMARY KEY (lab_id, sequence_id, revision)
    )`);
  // Additive schema evolution for databases created before per-revision
  // qualification existed. Legacy rows stay NULL and read as `unknown`.
  await db.query('ALTER TABLE p19_sequences ADD COLUMN IF NOT EXISTS qualification text');
  await db.query('ALTER TABLE p19_sequence_revisions ADD COLUMN IF NOT EXISTS qualification text');
  const { rows: [constraint] } = await db.query<{ def: string }>(`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conname='observations_provenance_episode_only' AND conrelid='observations'::regclass`);
  if (constraint && constraint.def.includes('p19_controlled_example')) return;
  await db.query('ALTER TABLE observations DROP CONSTRAINT IF EXISTS observations_provenance_episode_only');
  await db.query(`ALTER TABLE observations ADD CONSTRAINT observations_provenance_episode_only CHECK (
    provenance IS NULL
    OR record->>'record_kind' = 'simulated_episode_source'
    OR (provenance->>'kind' = 'p19_controlled_example' AND record->>'record_kind' = 'native_observation')
  )`);
}

// True when this lab has at least one revision created automatically by normal
// ingress. Case-change triggers run only for such labs; labs populated by
// direct backend ingest/tests keep the explicit operator sync path.
export async function p19AutoManaged(db: PoolClient, labId: string): Promise<boolean> {
  const { rows: [table] } = await db.query<{ reg: string | null }>(
    "SELECT to_regclass('p19_sequence_revisions')::text AS reg");
  if (!table?.reg) return false;
  const { rowCount } = await db.query(
    'SELECT 1 FROM p19_sequence_revisions WHERE lab_id=$1 AND recorded_by=$2 LIMIT 1',
    [labId, P19_AUTO_SYNC_RECORDED_BY]);
  return Boolean(rowCount);
}

export async function loadP19Observations(db: PoolClient, labId: string): Promise<LoadedObservations> {
  const { rows } = await db.query<ObservationRow>(`
    SELECT ref::text AS ref, record, received_at, provenance FROM observations
    WHERE lab_id=$1 ORDER BY received_at, ref`, [labId]);
  const normal: P19LoadedObservation[] = [];
  const controlled: P19LoadedObservation[] = [];
  let normalTotal = 0;
  let fixtureExcluded = 0;
  let replayExcluded = 0;
  let controlledExcluded = 0;
  for (const row of rows) {
    const provenance = row.provenance && typeof row.provenance === 'object' &&
      !Array.isArray(row.provenance) ? row.provenance as { kind?: unknown } : null;
    if (provenance?.kind === 'p19_controlled_example') {
      controlledExcluded += 1;
      if (row.record.record_kind === 'native_observation' &&
          isNativeObservationRecord(row.record)) {
        controlled.push({
          ref: row.ref,
          record: row.record as unknown as NativeObservationRecord,
          received_at: row.received_at.toISOString(),
        });
      }
      continue;
    }
    if (row.record.record_kind === 'simulated_episode_source') {
      if (row.provenance === null || row.provenance === undefined) fixtureExcluded += 1;
      else replayExcluded += 1;
      continue;
    }
    const receivedAt = row.received_at.toISOString();
    if (row.record.record_kind === 'native_observation') {
      // A native row's ref is a uuid column value and received_at is an ISO
      // timestamp; validating the record once covers the Observation union.
      if (!isNativeObservationRecord(row.record)) continue;
      normalTotal += 1;
      normal.push({
        ref: row.ref,
        record: row.record as unknown as NativeObservationRecord,
        received_at: receivedAt,
      });
      continue;
    }
    const observation = { ...row.record, ref: row.ref, received_at: receivedAt };
    if (!Value.Check(ObservationSchema, observation)) continue;
    normalTotal += 1;
    if (isNativeObservation(observation as Observation) &&
        isNativeObservationRecord(row.record)) {
      normal.push({
        ref: row.ref,
        record: row.record as unknown as NativeObservationRecord,
        received_at: receivedAt,
      });
    }
  }
  return { normal, controlled, normalTotal, fixtureExcluded, replayExcluded, controlledExcluded };
}

export type P19CaseIndex = {
  links: P19CaseLink[];
  byCase: Map<string, P19CaseScope>;
};

// One read of case scope rows plus attached refs, shared by evaluation,
// reversal provenance and qualification. `byCase` keeps the case org so a
// case in another org never links or qualifies this org's sequence.
export async function loadCaseIndex(db: PoolClient, labId: string): Promise<P19CaseIndex> {
  const { rows: cases } = await db.query<{
    case_id: string; org_id: string; evidence_ref: string;
  }>(`
    SELECT c.case_id::text AS case_id, c.org_id, c.evidence_ref::text AS evidence_ref
    FROM cases c WHERE c.lab_id=$1 ORDER BY c.case_id`, [labId]);
  const { rows: attaches } = await db.query<{ case_id: string; ref: string }>(`
    SELECT h.case_id::text AS case_id, h.change->'input'->>'evidence_ref' AS ref
    FROM case_changes h
    WHERE h.lab_id=$1 AND h.change->'input'->>'kind'='attach'
      AND h.change->'input'->>'evidence_ref' IS NOT NULL
    ORDER BY h.case_id, h.revision`, [labId]);
  const byCase = new Map<string, P19CaseScope>();
  const links: P19CaseLink[] = [];
  const seenLinks = new Set<string>();
  const addLink = (caseId: string, ref: string): void => {
    const key = `${caseId}\0${ref}`;
    if (seenLinks.has(key)) return;
    seenLinks.add(key);
    links.push({ case_id: caseId, evidence_ref: ref });
  };
  for (const row of cases) {
    byCase.set(row.case_id, { case_id: row.case_id, org_id: row.org_id, refs: [row.evidence_ref] });
    addLink(row.case_id, row.evidence_ref);
  }
  for (const row of attaches) {
    addLink(row.case_id, row.ref);
    const scope = byCase.get(row.case_id);
    if (scope && !scope.refs.includes(row.ref)) scope.refs.push(row.ref);
  }
  return { links, byCase };
}

export async function loadCaseLinks(db: PoolClient, labId: string): Promise<P19CaseLink[]> {
  return (await loadCaseIndex(db, labId)).links;
}

async function tableExists(db: PoolClient, name: string): Promise<boolean> {
  const { rows: [row] } = await db.query<{ reg: string | null }>(
    'SELECT to_regclass($1)::text AS reg', [name]);
  return Boolean(row?.reg);
}

export async function loadStoredSequences(
  db: PoolClient, labId: string,
): Promise<Map<string, { revision: number; view: P19SequenceView }>> {
  const stored = new Map<string, { revision: number; view: P19SequenceView }>();
  if (!(await tableExists(db, 'p19_sequences'))) return stored;
  const { rows } = await db.query<StoredSequenceRow>(
    'SELECT sequence_id, revision, view FROM p19_sequences WHERE lab_id=$1', [labId]);
  for (const row of rows) {
    if (isP19SequenceView(row.view)) {
      stored.set(row.sequence_id, { revision: row.revision, view: row.view });
    }
  }
  return stored;
}

function qualificationFromColumn(value: string | null | undefined): P19SequenceQualification {
  return value === 'qualified' || value === 'unqualified' || value === 'unknown'
    ? value : 'unknown';
}

export async function loadSequenceHistory(
  db: PoolClient, labId: string,
  options: { sequenceIds?: readonly string[] } = {},
): Promise<{ entries: P19SequenceRevisionView[]; total: number }> {
  const { rows: [tables] } = await db.query<{ present: boolean; qualification: boolean }>(`
    SELECT to_regclass('p19_sequence_revisions') IS NOT NULL AS present,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'p19_sequence_revisions'
               AND column_name = 'qualification'
           ) AS qualification`);
  if (!tables?.present) return { entries: [], total: 0 };
  const params: unknown[] = [labId];
  let where = 'lab_id=$1';
  if (options.sequenceIds) {
    if (options.sequenceIds.length === 0) return { entries: [], total: 0 };
    params.push([...options.sequenceIds]);
    where += ' AND sequence_id = ANY($2::text[])';
  }
  const qualificationColumn = tables.qualification ? 'qualification' : 'NULL::text';
  const { rows } = await db.query<SequenceRevisionRow>(`
    SELECT sequence_id, revision, recorded_by, recorded_at, sync_reason, view,
           ${qualificationColumn} AS qualification,
           CAST(count(*) OVER() AS integer) AS total_count
    FROM p19_sequence_revisions WHERE ${where}
    ORDER BY recorded_at DESC, sequence_id, revision DESC LIMIT 200`, params);
  const total = rows.length > 0 ? Number(rows[0]!.total_count ?? rows.length) : 0;
  const history: P19SequenceRevisionView[] = [];
  for (const row of rows) {
    const view = row.view as P19SequenceView;
    const entry: P19SequenceRevisionView = {
      ...view,
      recorded_by: row.recorded_by,
      recorded_at: row.recorded_at.toISOString(),
      sync_reason: row.sync_reason,
      qualification: qualificationFromColumn(row.qualification),
    };
    if (isP19SequenceRevisionView(entry)) history.push(entry);
  }
  return { entries: history, total };
}

export function sequenceOrder(left: P19SequenceView, right: P19SequenceView): number {
  const leftKind = SEQUENCE_KIND_ORDER.indexOf(left.kind);
  const rightKind = SEQUENCE_KIND_ORDER.indexOf(right.kind);
  if (leftKind !== rightKind) return leftKind - rightKind;
  if (left.org_id !== right.org_id) return left.org_id.localeCompare(right.org_id);
  return left.sequence_id.localeCompare(right.sequence_id);
}

export function countsFor(sequences: readonly P19SequenceView[]): P19SequenceCounts {
  const counts: P19SequenceCounts = {
    sequences: sequences.length, correlated: 0, split: 0, withdrawn: 0, mapped: 0, reported: 0,
  };
  for (const view of sequences) {
    counts[view.state] += 1;
    if (view.mapping_status === 'resolved') counts.mapped += 1;
    if (view.reported) counts.reported += 1;
  }
  return counts;
}

export function scopeFor(loaded: LoadedObservations): P19SequencesRead['observation_scope'] {
  return {
    normal_ingress_records: loaded.normalTotal,
    controlled_example_records_excluded: loaded.controlledExcluded,
    fixture_or_replay_records_excluded: loaded.fixtureExcluded + loaded.replayExcluded,
  };
}

export function syncReasonFor(prior: P19SequenceView | null, current: P19SequenceView): string {
  if (!prior) return 'initial_sequence_revision';
  if (current.state === 'withdrawn' && prior.state !== 'withdrawn') {
    return 'sequence_withdrawn_after_later_evidence';
  }
  if (current.state === 'split' && prior.state !== 'split') {
    return 'sequence_split_after_contradictory_evidence';
  }
  const priorRefs = new Set(prior.evidence_refs);
  if (current.evidence_refs.some((ref) => !priorRefs.has(ref))) {
    return 'sequence_revised_after_late_evidence';
  }
  return 'sequence_revised_on_linkage_or_mapping_change';
}

function attachmentRequestId(sequenceId: string, caseId: string, evidenceRef: string): string {
  return `p19-seq-attach-${createHash('sha256')
    .update(`${sequenceId}\0${caseId}\0${evidenceRef}`).digest('hex').slice(0, 16)}`;
}

async function loadOpenCases(db: PoolClient, labId: string): Promise<P19AttachmentState> {
  const { rows: cases } = await db.query<OpenCaseRow>(`
    SELECT c.case_id::text AS case_id, c.revision, c.owner, c.org_id, c.source,
           c.native_invoice_id, c.evidence_ref::text AS evidence_ref
    FROM cases c WHERE c.lab_id=$1 AND c.status='open'
    ORDER BY c.case_id FOR UPDATE`, [labId]);
  const { rows: attaches } = await db.query<{ case_id: string; ref: string }>(`
    SELECT h.case_id::text AS case_id, h.change->'input'->>'evidence_ref' AS ref
    FROM case_changes h
    WHERE h.lab_id=$1 AND h.change->'input'->>'kind'='attach'
      AND h.change->'input'->>'evidence_ref' IS NOT NULL
    ORDER BY h.case_id, h.revision`, [labId]);
  const attached = new Map<string, string[]>();
  for (const row of cases) attached.set(row.case_id, [row.evidence_ref]);
  for (const row of attaches) {
    const list = attached.get(row.case_id);
    if (list && !list.includes(row.ref)) list.push(row.ref);
  }
  return { cases, attached };
}

// Resolve the active non-viewer member who owns a case for ingress-driven
// attachment. Revoked or viewer owners receive no automatic case writes.
async function caseOwnerPrincipals(
  db: PoolClient, labId: string,
  cache: Map<string, P19LabPrincipal | null>,
): Promise<(row: OpenCaseRow) => Promise<P19LabPrincipal | null>> {
  return async (row) => {
    if (cache.has(row.owner)) return cache.get(row.owner) ?? null;
    const { rows: [membership] } = await db.query<{ role: 'viewer' | 'operator' | 'owner' }>(
      `SELECT role FROM memberships
       WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL FOR SHARE`,
      [labId, row.owner]);
    const principal = membership && membership.role !== 'viewer'
      ? { labId, principalId: row.owner } : null;
    cache.set(row.owner, principal);
    return principal;
  };
}

// Attach missing contributing evidence refs of correlated sequences to open
// cases that already link at least one contributing observation. This mirrors
// Store.changeCase attach mechanics inside the caller's transaction: the lab
// row lock is held, the original evidence ref and scope stay immutable, and
// each attachment is one expected-revision case_changes row. A case in another
// org never receives a sequence's evidence, and an owner without write
// authority is skipped rather than written as a viewer.
async function attachSequenceEvidence(
  db: PoolClient, labId: string, sequences: readonly P19SequenceView[],
  state: P19AttachmentState,
  principalFor: (row: OpenCaseRow) => Promise<P19LabPrincipal | null>,
  caseScopes: ReadonlyMap<string, P19CaseScope>,
): Promise<{ attachments: P19SequenceAttachment[]; updatedCases: P19SequenceUpdatedCase[] }> {
  const attachments: P19SequenceAttachment[] = [];
  const updated = new Map<string, P19SequenceUpdatedCase>();
  const principals = new Map<string, P19LabPrincipal | null>();
  for (const view of sequences) {
    if (view.state !== 'correlated') continue;
    const refs = view.evidence_refs;
    for (const caseRow of state.cases) {
      if (caseRow.org_id !== view.org_id) continue;
      const existing = state.attached.get(caseRow.case_id) ?? [caseRow.evidence_ref];
      if (!refs.some((ref) => existing.includes(ref))) continue;
      let principal = principals.get(caseRow.case_id);
      if (principal === undefined) {
        principal = await principalFor(caseRow);
        principals.set(caseRow.case_id, principal);
      }
      if (!principal) continue;
      for (const evidenceRef of refs) {
        if (existing.includes(evidenceRef)) continue;
        // `existing` includes the original evidence ref; Store.changeCase
        // allows up to 20 total refs on a case.
        if (existing.length >= 20) break;
        const requestId = attachmentRequestId(view.sequence_id, caseRow.case_id, evidenceRef);
        const { rowCount: prior } = await db.query(
          'SELECT 1 FROM case_changes WHERE lab_id=$1 AND principal_id=$2 AND request_id=$3',
          [labId, principal.principalId, requestId]);
        if (prior) continue;
        const nextRevision = caseRow.revision + 1;
        const input = {
          v: '1.0', request_id: requestId, expected_revision: caseRow.revision,
          kind: 'attach', evidence_ref: evidenceRef,
        };
        const record = JSON.stringify({ target: caseRow.case_id, input });
        const result = await db.query<OpenCaseRow>(`
          UPDATE cases SET revision=$3
          WHERE lab_id=$1 AND case_id::text=$2 AND status='open' AND revision=$4
          RETURNING case_id::text AS case_id, revision, owner, org_id, source,
                    native_invoice_id, evidence_ref::text AS evidence_ref`, [
          labId, caseRow.case_id, nextRevision, caseRow.revision,
        ]);
        const updatedRow = result.rows[0];
        if (!updatedRow) break;
        existing.push(evidenceRef);
        caseRow.revision = nextRevision;
        state.attached.set(caseRow.case_id, existing);
        const scope = caseScopes.get(caseRow.case_id);
        if (scope && !scope.refs.includes(evidenceRef)) scope.refs.push(evidenceRef);
        const snapshot = {
          case_id: updatedRow.case_id, revision: updatedRow.revision,
          owner: updatedRow.owner, status: 'open',
          scope: {
            org_id: updatedRow.org_id, source: updatedRow.source,
            native_invoice_id: updatedRow.native_invoice_id,
          },
          evidence_refs: [...new Set([updatedRow.evidence_ref, ...existing])],
          outstanding_action_ids: [],
        };
        await db.query(`
          INSERT INTO case_changes(lab_id,principal_id,request_id,case_id,revision,change,snapshot)
          VALUES ($1,$2,$3,$4::uuid,$5,$6::jsonb,$7::jsonb)`, [
          labId, principal.principalId, requestId, updatedRow.case_id, nextRevision,
          record, JSON.stringify(snapshot),
        ]);
        if (attachments.length < 200) {
          attachments.push({
            sequence_id: view.sequence_id, case_id: updatedRow.case_id,
            evidence_ref: evidenceRef, case_revision: nextRevision,
          });
        }
        const priorUpdated = updated.get(updatedRow.case_id);
        updated.set(updatedRow.case_id, {
          case_id: updatedRow.case_id,
          revision: nextRevision,
          attached_refs: (priorUpdated?.attached_refs ?? [])
            .concat(evidenceRef)
            .filter((value, index, list) => list.indexOf(value) === index)
            .slice(0, 20),
        });
      }
    }
  }
  const casesUpdated = [...updated.values()].slice(0, 50);
  for (const entry of casesUpdated) {
    const existing = state.attached.get(entry.case_id) ?? [];
    entry.attached_refs = existing.slice(0, 20);
  }
  return { attachments, updatedCases: casesUpdated };
}

function caseLinksFromIndex(caseIndex: P19CaseIndex): P19CaseLink[] {
  const links: P19CaseLink[] = [];
  for (const scope of caseIndex.byCase.values()) {
    for (const ref of scope.refs) links.push({ case_id: scope.case_id, evidence_ref: ref });
  }
  return links;
}

// Shared lifecycle step used by operator sync, normal connector ingress and
// authenticated case changes. The caller owns the transaction and must already
// hold the lab row lock (`labs ... FOR NO KEY UPDATE`) before calling.
//
// Attachment can link a sequence that did not share a case ref when the sync
// started (another correlated sequence may attach its refs to the same case).
// The sync therefore re-evaluates after attachments until no further ref is
// attached, so case attachment and stored revision history agree without a
// following manual sync.
export async function runP19SequenceSync(
  db: PoolClient,
  options: { labId: string; recordedBy: string; attach: P19AttachPlan },
): Promise<P19SequenceSyncResult> {
  const { labId, recordedBy, attach } = options;
  await ensureP19Schema(db);
  const loaded = await loadP19Observations(db, labId);
  const caseIndex = await loadCaseIndex(db, labId);
  const storedRows = await db.query<StoredSequenceRow>(
    'SELECT sequence_id, revision, view, qualification FROM p19_sequences WHERE lab_id=$1 FOR UPDATE', [labId]);
  const stored = new Map<string, {
    revision: number; view: P19SequenceView; qualification: string | null;
  }>();
  for (const row of storedRows.rows) {
    if (isP19SequenceView(row.view)) {
      stored.set(row.sequence_id, {
        revision: row.revision, view: row.view, qualification: row.qualification,
      });
    }
  }
  const revisions: P19SequenceRevisionAck[] = [];
  let createdCount = 0;
  const materialized = new Map<string, { view: P19SequenceView; revision: number }>();
  const created: Array<{
    view: P19SequenceView; behavior: P19EvaluatedSequence['behavior']; revision: number;
  }> = [];
  const createdBySequence = new Map<string, number>();
  const attachedEvidence: P19SequenceAttachment[] = [];
  const caseUpdates = new Map<string, P19SequenceUpdatedCase>();
  let lastEvaluated: P19EvaluatedSequence[] = [];

  // Every continuing pass persists at least one new case attachment, and a
  // case holds at most 20 evidence refs, so this loop terminates.
  for (;;) {
    const evaluated: P19EvaluatedSequence[] = evaluateP19Sequences({
      labId, normal: loaded.normal, cases: caseLinksFromIndex(caseIndex),
    });
    lastEvaluated = evaluated;
    for (const entry of evaluated) {
      const sequenceId = entry.view.sequence_id;
      const priorStored = stored.get(sequenceId);
      const priorMaterialized = materialized.get(sequenceId);
      const priorView = priorMaterialized?.view ?? priorStored?.view;
      if (priorView && sameSequenceView(priorView, entry.view)) {
        if (!priorMaterialized && priorStored) {
          materialized.set(sequenceId, {
            view: { ...priorStored.view, revision: priorStored.revision, pending_sync: false },
            revision: priorStored.revision,
          });
        }
        continue;
      }
      const nextRevision = (priorMaterialized?.revision ?? priorStored?.revision ?? 0) + 1;
      const view: P19SequenceView = {
        ...entry.view, revision: nextRevision, pending_sync: false,
      };
      if (!isP19SequenceView(view)) throw new Error('invalid_p19_sequence_view');
      const syncReason = syncReasonFor(priorView ?? null, entry.view);
      const evidenceRefs = JSON.stringify(view.evidence_refs);
      const linkedCaseIds = JSON.stringify(view.linked_case_ids);
      const viewJson = JSON.stringify(view);
      await db.query(`
        INSERT INTO p19_sequence_revisions(
          lab_id, sequence_id, revision, kind, org_id, state, classification,
          completeness, reported, rule_id, rule_revision, evidence_refs,
          linked_case_ids, sync_reason, recorded_by, view)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::jsonb)`, [
        labId, view.sequence_id, nextRevision, view.kind, view.org_id, view.state,
        view.classification, view.completeness, view.reported, view.rule_id,
        view.rule_revision, evidenceRefs, linkedCaseIds, syncReason, recordedBy, viewJson,
      ]);
      await db.query(`
        INSERT INTO p19_sequences(
          lab_id, sequence_id, kind, org_id, revision, state, classification,
          completeness, reported, rule_id, rule_revision, evidence_refs,
          linked_case_ids, view, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,clock_timestamp())
        ON CONFLICT (lab_id, sequence_id) DO UPDATE SET
          revision=EXCLUDED.revision, state=EXCLUDED.state,
          classification=EXCLUDED.classification, completeness=EXCLUDED.completeness,
          reported=EXCLUDED.reported, evidence_refs=EXCLUDED.evidence_refs,
          linked_case_ids=EXCLUDED.linked_case_ids, view=EXCLUDED.view,
          updated_at=clock_timestamp()`, [
        labId, view.sequence_id, view.kind, view.org_id, nextRevision, view.state,
        view.classification, view.completeness, view.reported, view.rule_id,
        view.rule_revision, evidenceRefs, linkedCaseIds, viewJson,
      ]);
      createdCount += 1;
      if (revisions.length < 100) {
        revisions.push({
          sequence_id: view.sequence_id, revision: nextRevision,
          state: view.state, classification: view.classification,
        });
      }
      materialized.set(sequenceId, { view, revision: nextRevision });
      created.push({ view, behavior: entry.behavior, revision: nextRevision });
      createdBySequence.set(sequenceId, nextRevision);
    }

    // Auto-attach only for correlated sequences from the live evaluation;
    // split and withdrawn sequences never extend a case.
    const correlated = evaluated
      .filter((entry) => entry.view.state === 'correlated')
      .map((entry) => materialized.get(entry.view.sequence_id)?.view ?? entry.view);
    let attachedThisPass = 0;
    if (attach.kind !== 'none' && correlated.length > 0) {
      const state = await loadOpenCases(db, labId);
      let principalFor: (row: OpenCaseRow) => Promise<P19LabPrincipal | null>;
      if (attach.kind === 'all') {
        const principal = attach.principal;
        principalFor = async () => principal;
      } else if (attach.kind === 'case') {
        const principal = attach.principal;
        const target = state.cases.filter((row) => row.case_id === attach.caseId);
        state.cases = target;
        principalFor = async () => principal;
      } else {
        principalFor = await caseOwnerPrincipals(db, labId, new Map());
      }
      const attached = await attachSequenceEvidence(
        db, labId, correlated, state, principalFor, caseIndex.byCase);
      attachedThisPass = attached.attachments.length;
      for (const item of attached.attachments) {
        if (attachedEvidence.length < 200) attachedEvidence.push(item);
      }
      for (const item of attached.updatedCases) caseUpdates.set(item.case_id, item);
    }
    if (attachedThisPass === 0) break;
  }

  // Record actual qualification per saved revision after same-transaction
  // attachment. It is distinct from `reported`: a reported revision may be
  // unqualified, and a later withdrawal never rewrites an earlier revision.
  // A current revision may become qualified after a case attach that does not
  // change the sequence view itself; refresh that current revision only when
  // case refs could have changed this sync (created revisions or a case attach
  // happened) and its recorded qualification is known. Legacy null rows stay
  // unknown. Merges, unrelated uploads and replays skip this whole pass.
  const caseRefsMayHaveChanged = created.length > 0 || attachedEvidence.length > 0 ||
    attach.kind === 'case';
  const hasKnownQualification = [...stored.values()].some((row) => row.qualification !== null);
  if (caseRefsMayHaveChanged && (created.length > 0 || hasKnownQualification)) {
    const observationsByRef = new Map(loaded.normal.map((entry) => [entry.ref, entry]));
    for (const entry of created) {
      const sequenceId = entry.view.sequence_id;
      const latestRevision = createdBySequence.get(sequenceId);
      const qualification = latestRevision === entry.revision
        ? qualificationForView({
          view: entry.view, behavior: entry.behavior,
          observations: observationsByRef, cases: caseIndex.byCase,
        })
        : 'unqualified';
      await db.query(`
        UPDATE p19_sequence_revisions SET qualification=$4
        WHERE lab_id=$1 AND sequence_id=$2 AND revision=$3`, [
        labId, sequenceId, entry.revision, qualification,
      ]);
      if (latestRevision === entry.revision) {
        await db.query(`
          UPDATE p19_sequences SET qualification=$3
          WHERE lab_id=$1 AND sequence_id=$2 AND revision=$4`, [
          labId, sequenceId, qualification, entry.revision,
        ]);
      }
    }
    for (const entry of lastEvaluated) {
      const sequenceId = entry.view.sequence_id;
      if (createdBySequence.has(sequenceId)) continue;
      const prior = stored.get(sequenceId);
      if (!prior || prior.qualification === null) continue;
      const qualification = qualificationForView({
        view: materialized.get(sequenceId)?.view ?? entry.view, behavior: entry.behavior,
        observations: observationsByRef, cases: caseIndex.byCase,
      });
      if (qualification === prior.qualification) continue;
      await db.query(`
        UPDATE p19_sequence_revisions SET qualification=$4
        WHERE lab_id=$1 AND sequence_id=$2 AND revision=$3`, [
        labId, sequenceId, prior.revision, qualification,
      ]);
      await db.query(`
        UPDATE p19_sequences SET qualification=$3
        WHERE lab_id=$1 AND sequence_id=$2 AND revision=$4`, [
        labId, sequenceId, qualification, prior.revision,
      ]);
    }
  }

  let unchanged = 0;
  for (const entry of lastEvaluated) {
    const sequenceId = entry.view.sequence_id;
    if (createdBySequence.has(sequenceId)) continue;
    const prior = stored.get(sequenceId);
    if (prior && sameSequenceView(prior.view, entry.view)) unchanged += 1;
  }

  return {
    evaluatedSequences: lastEvaluated.length,
    createdRevisions: createdCount,
    unchangedSequences: unchanged,
    sequenceRevisions: revisions,
    attachedEvidence,
    casesUpdated: [...caseUpdates.values()].slice(0, 50),
  };
}
