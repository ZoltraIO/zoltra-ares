import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  CaseSnapshot, collectorNotices,
  Observation as ObservationSchema, isNativeObservation,
  type CollectorNotice, type NativeObservationRecord, type Observation,
} from '../contracts/v1.js';
import {
  CoverageSequenceRuleView,
  type CoverageDetection, type CoverageHistoryEntry, type CoverageImplementedCapability,
  type CoverageSourceVisibility, type CoverageUnlinkedMapping,
  type CoverageUnlinkedReason, type CoverageUnresolvedProposal,
} from '../contracts/p07-coverage.js';
import type { CoverageFrameworkVisibility } from '../contracts/p07-coverage.js';
import type { Framework, ObservedEvidence } from '../contracts/p07.js';
import {
  evaluateP19Sequences, P19_SEQUENCE_RULE_IDS,
  P19_SEQUENCE_RULE_REVISION, type P19EvaluatedSequence,
} from '../p19/sequences.js';
import { sequenceQualifiesForCoverage } from '../p19/qualification.js';
import type { P19LoadedObservation } from '../p19/signals.js';
import { isNativeObservationRecord } from '../p19/validators.js';
import { resolveProposal } from './mappings.js';
import { observedFieldsFor } from './coverage.js';

// Reviewed multi-record sequence rule register. This is implemented capability
// only: a registered rule never counts a tactic. A tactic counts only when an
// evaluated normal-ingress sequence resolves its pinned mapping and a persisted
// investigation case contains every contributing evidence reference.
export const LAB_SEQUENCE_RULES: readonly CoverageSequenceRuleView[] = [
  {
    rule_id: P19_SEQUENCE_RULE_IDS.delegated_effect,
    rule_revision: P19_SEQUENCE_RULE_REVISION,
    kind: 'delegated_effect',
    framework: 'atlas',
    technique_id: 'AML.T0053',
    tactic_id: 'AML.TA0005',
    sources: ['ai-agent', 'erp'],
    summary: 'Reviewed multi-record sequence: an authoritative P04 assignment lacks the operation, an authenticated P08 tool decision allowed bill.hold by grant, and an independent ERP revision readback shows the target invoice on hold.',
    contrasting_example: 'A permitted bill.hold inside an assignment with hold_and_release access, a policy-denied request, a pending request without effect readback and a later reversed effect never count toward observed_and_detected.',
  },
  {
    rule_id: P19_SEQUENCE_RULE_IDS.out_of_assignment_read,
    rule_revision: P19_SEQUENCE_RULE_REVISION,
    kind: 'out_of_assignment_read',
    framework: 'atlas',
    technique_id: 'AML.T0085.001',
    tactic_id: 'AML.TA0009',
    sources: ['ai-agent'],
    summary: 'Reviewed multi-record sequence: an authoritative P04 assignment shows a non-human agent owner with owner_financial_access none at decision time and an authenticated P08 tool decision records a completed bill read for the same org and agent. P04 produces that shape only through its supervised support_worker role.',
    contrasting_example: 'A person-owned assignment, a read allowed by an assignment with read_only or hold_and_release access, a denied or failed read, unknown assignment history, operator approval and conflicting decision receipts never count toward observed_and_detected.',
  },
  {
    rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
    rule_revision: P19_SEQUENCE_RULE_REVISION,
    kind: 'capability_probe',
    framework: 'atlas',
    technique_id: 'AML.T0133',
    tactic_id: 'AML.TA0008',
    sources: ['ai-agent'],
    summary: 'Reviewed multi-record sequence: one org-scoped agent records at least two distinct refused tool or reason combinations across authenticated P08 tool decisions, showing capability boundaries tested by varied requests.',
    contrasting_example: 'A single refused request, repeated denials of the same tool and reason, tool_input_invalid or scope errors, permitted reads, waiting requests and conflicting request identities never count toward observed_and_detected.',
  },
];

export type SequenceCoverageResult = {
  detectionsByTactic: Map<string, CoverageDetection[]>;
  matchedCounts: Map<string, number>;
  resolvedCounts: Map<string, number>;
  unresolved: Record<Framework, CoverageUnresolvedProposal[]>;
  unlinked: Record<Framework, CoverageUnlinkedMapping[]>;
  coverageHistory: CoverageHistoryEntry[];
};

function deferred(): SequenceCoverageResult {
  return {
    detectionsByTactic: new Map<string, CoverageDetection[]>(),
    matchedCounts: new Map<string, number>(),
    resolvedCounts: new Map<string, number>(),
    unresolved: { 'attack-enterprise': [], atlas: [] },
    unlinked: { 'attack-enterprise': [], atlas: [] },
    coverageHistory: [],
  };
}

export function validateSequenceRules(rules: readonly CoverageSequenceRuleView[]): void {
  if (!Array.isArray(rules as unknown)) throw new Error('invalid_lab_sequence_rule_register');
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') throw new Error('invalid_lab_sequence_rule_register');
    if (seen.has(`${rule.rule_id}:${rule.rule_revision}`)) {
      throw new Error('invalid_lab_sequence_rule_register');
    }
    seen.add(`${rule.rule_id}:${rule.rule_revision}`);
    if (!Value.Check(CoverageSequenceRuleView, rule) ||
        new Set(rule.sources).size !== rule.sources.length) {
      throw new Error('invalid_lab_sequence_rule_register');
    }
  }
}

export function toLoadedObservations(observations: readonly Observation[]): P19LoadedObservation[] {
  const loaded: P19LoadedObservation[] = [];
  for (const observation of observations) {
    if (!isNativeObservation(observation)) continue;
    const { ref, received_at, ...record } = observation;
    if (!isNativeObservationRecord(record)) continue;
    loaded.push({
      ref, received_at,
      record: record as unknown as NativeObservationRecord,
    });
  }
  return loaded;
}

type PersistedEvidenceRow = {
  ref: string;
  record: Record<string, unknown>;
  received_at: Date;
  provenance: unknown;
};

type CandidateCaseRow = {
  case_id: string;
  revision: number;
  owner: string;
  status: 'open' | 'resolved';
  org_id: string;
  source: string;
  native_invoice_id: string;
  evidence_ref: string;
  ref: string;
  record: Record<string, unknown>;
  received_at: Date;
};

type PersistedCase = {
  row: CandidateCaseRow;
  refs: string[];
};

function excludedProvenance(row: PersistedEvidenceRow): boolean {
  if (row.record.record_kind === 'simulated_episode_source') return true;
  const provenance = row.provenance;
  return Boolean(provenance && typeof provenance === 'object' && !Array.isArray(provenance) &&
    (provenance as { kind?: unknown }).kind === 'p19_controlled_example');
}

async function loadPersistedCases(pool: Pool, labId: string): Promise<PersistedCase[]> {
  const { rows } = await pool.query<CandidateCaseRow>(`
    SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
           c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
           o.ref::text AS ref, o.record, o.received_at
    FROM cases c JOIN observations o
      ON o.lab_id = c.lab_id AND o.ref = c.evidence_ref
     AND o.org_id = c.org_id AND o.source = c.source
     AND o.native_invoice_id = c.native_invoice_id
    WHERE c.lab_id=$1 ORDER BY c.case_id`, [labId]);
  const attached = await pool.query<{ case_id: string; ref: string }>(`
    SELECT h.case_id::text AS case_id, h.change->'input'->>'evidence_ref' AS ref
    FROM case_changes h
    WHERE h.lab_id=$1 AND h.change->'input'->>'kind'='attach'
      AND h.change->'input'->>'evidence_ref' IS NOT NULL
    ORDER BY h.case_id, h.revision`, [labId]);
  const attachedByCase = new Map<string, string[]>();
  for (const entry of attached.rows) {
    const list = attachedByCase.get(entry.case_id) ?? [];
    if (!list.includes(entry.ref)) list.push(entry.ref);
    attachedByCase.set(entry.case_id, list);
  }
  return rows.map((row) => ({
    row,
    refs: [...new Set([row.evidence_ref, ...(attachedByCase.get(row.case_id) ?? [])])],
  }));
}

function snapshotFor(persisted: PersistedCase): CaseSnapshot {
  return {
    case_id: persisted.row.case_id,
    revision: persisted.row.revision,
    owner: persisted.row.owner,
    status: persisted.row.status,
    scope: {
      org_id: persisted.row.org_id,
      source: persisted.row.source,
      native_invoice_id: persisted.row.native_invoice_id,
    },
    evidence_refs: persisted.refs.slice(0, 20),
    outstanding_action_ids: [],
  };
}

async function loadPersistedEvidence(
  pool: Pool, labId: string, refs: readonly string[],
): Promise<Map<string, Observation>> {
  const map = new Map<string, Observation>();
  if (refs.length === 0) return map;
  const { rows } = await pool.query<PersistedEvidenceRow>(`
    SELECT ref::text AS ref, record, received_at, provenance FROM observations
    WHERE lab_id=$1 AND ref = ANY($2::uuid[])`, [labId, [...new Set(refs)]]);
  for (const row of rows) {
    if (excludedProvenance(row)) continue;
    const shaped = {
      ...row.record, ref: row.ref, received_at: row.received_at.toISOString(),
    } as unknown as Observation;
    if (!Value.Check(ObservationSchema, shaped) || !isNativeObservation(shaped)) continue;
    map.set(row.ref, shaped);
  }
  return map;
}

function evidenceMatches(
  observation: Observation, expected: ObservedEvidence, orgId: string,
): boolean {
  if (observation.ref !== expected.ref) return false;
  if (observation.subject.source !== expected.source) return false;
  if (observation.subject.org_id !== orgId) return false;
  if (observation.occurred_at !== expected.occurred_at) return false;
  const fields = observedFieldsFor(observation);
  return expected.fields.every((field) => fields.get(field.name) === field.value);
}

function observedSequenceBehavior(
  evaluated: P19EvaluatedSequence, rules: readonly CoverageSequenceRuleView[],
): boolean {
  const view = evaluated.view;
  return rules.some((rule) => rule.rule_id === view.rule_id &&
    rule.rule_revision === view.rule_revision && rule.kind === view.kind &&
    Boolean(evaluated.behavior));
}

export async function collectSequenceCoverage(options: {
  pool: Pool;
  labId: string;
  observations: readonly Observation[];
  sequenceRules: readonly CoverageSequenceRuleView[];
  loaded?: readonly P19LoadedObservation[];
  evaluated?: readonly P19EvaluatedSequence[];
  observationsByRef?: ReadonlyMap<string, Observation>;
}): Promise<SequenceCoverageResult> {
  const result = deferred();
  const normal = options.loaded ? [...options.loaded] : toLoadedObservations(options.observations);
  const evaluated = options.evaluated
    ? [...options.evaluated]
    : evaluateP19Sequences({ labId: options.labId, normal, cases: [] });
  const candidates = evaluated.filter((entry) =>
    observedSequenceBehavior(entry, options.sequenceRules) && entry.behavior !== null);
  if (candidates.length === 0) {
    result.coverageHistory = await loadCoverageHistory(options.pool, options.labId);
    return result;
  }

  const candidateRefs = candidates.flatMap((entry) => entry.view.evidence_refs);
  let persistedEvidence: Map<string, Observation>;
  if (options.observationsByRef) {
    persistedEvidence = new Map();
    for (const ref of new Set(candidateRefs)) {
      const observation = options.observationsByRef.get(ref);
      if (observation && isNativeObservation(observation)) persistedEvidence.set(ref, observation);
    }
  } else {
    persistedEvidence = await loadPersistedEvidence(options.pool, options.labId, candidateRefs);
  }
  const persistedCases = await loadPersistedCases(options.pool, options.labId);

  for (const entry of candidates) {
    const view = entry.view;
    const behavior = entry.behavior!;
    const proposal = behavior.proposals[0];
    if (!proposal) continue;
    const ruleKey = `${proposal.framework}:${proposal.tactic_id}:${proposal.technique_id}`;
    result.matchedCounts.set(ruleKey, (result.matchedCounts.get(ruleKey) ?? 0) + 1);
    const outcome = resolveProposal(behavior, proposal);
    if (outcome.state === 'unresolved') {
      if (result.unresolved[outcome.framework].length < 40) {
        result.unresolved[outcome.framework].push({
          behavior_id: behavior.behavior_id,
          mapping: structuredClone(outcome),
          rule_id: view.rule_id,
          rule_revision: view.rule_revision,
          current_state: 'unresolved',
        });
      }
      continue;
    }
    result.resolvedCounts.set(ruleKey, (result.resolvedCounts.get(ruleKey) ?? 0) + 1);
    const addUnlinked = (reason: CoverageUnlinkedReason): void => {
      if (result.unlinked[outcome.framework].length >= 40) return;
      result.unlinked[outcome.framework].push({
        behavior_id: behavior.behavior_id,
        mapping: structuredClone(outcome),
        reason,
        rule_id: view.rule_id,
        rule_revision: view.rule_revision,
        current_state: 'unlinked',
      });
    };
    // Withdrawn, split or incomplete sequences keep their resolved mapping and
    // history visible but never qualify as current coverage. Each reviewed rule
    // kind gates on its own exact classification, rule id and revision.
    if (!sequenceQualifiesForCoverage(view)) continue;

    // Verify every cited evidence record is a persisted normal-ingress native
    // observation whose fields support the exact observed evidence item.
    let sourceMismatch = false;
    for (const evidence of behavior.evidence) {
      if (!outcome.evidence_refs.includes(evidence.ref)) continue;
      const persisted = persistedEvidence.get(evidence.ref);
      if (!persisted || !evidenceMatches(persisted, evidence, view.org_id)) {
        sourceMismatch = true;
        break;
      }
    }
    if (sourceMismatch) { addUnlinked('source_record_mismatch'); continue; }

    const requiredRefs = new Set(outcome.evidence_refs);
    let linkedCase: PersistedCase | null = null;
    let anyCaseLinked = false;
    for (const persisted of persistedCases) {
      const refs = new Set(persisted.refs);
      if (outcome.evidence_refs.some((ref) => refs.has(ref))) anyCaseLinked = true;
      // A case in another org never links this org's sequence even if an
      // abnormal attach added one of its refs.
      if (persisted.row.org_id !== view.org_id) continue;
      if (outcome.evidence_refs.every((ref) => refs.has(ref))) {
        linkedCase = persisted;
        break;
      }
    }
    if (!linkedCase) {
      addUnlinked(anyCaseLinked ? 'case_evidence_mismatch' : 'case_link_missing');
      continue;
    }
    const linkedSnapshot = snapshotFor(linkedCase);
    if (!Value.Check(CaseSnapshot, linkedSnapshot) ||
        linkedSnapshot.evidence_refs.length !== linkedCase.refs.length ||
        !outcome.evidence_refs.every((ref) => linkedSnapshot.evidence_refs.includes(ref))) {
      addUnlinked('case_evidence_mismatch');
      continue;
    }
    const primaryEvidence = behavior.evidence.find((evidence) =>
      persistedEvidence.get(evidence.ref)?.operation === 'agent.tool_decision.recorded') ??
      behavior.evidence.find((evidence) => requiredRefs.has(evidence.ref));
    const sourceRecord = primaryEvidence ? persistedEvidence.get(primaryEvidence.ref) : undefined;
    if (!sourceRecord) { addUnlinked('source_record_mismatch'); continue; }

    const key = `${outcome.framework}:${outcome.tactic.id}`;
    const bucket = result.detectionsByTactic.get(key);
    if (bucket && bucket.length >= 20) continue;
    const detection: CoverageDetection = {
      behavior_id: behavior.behavior_id,
      behavior_summary: behavior.summary,
      framework: outcome.framework,
      release: outcome.release,
      primary_technique: structuredClone(outcome.primary_technique),
      tactic: structuredClone(outcome.tactic),
      evidence_refs: [...outcome.evidence_refs],
      observed_fields: [...outcome.observed_fields],
      citations: structuredClone(outcome.citations),
      evidence: structuredClone(behavior.evidence.filter((evidence) =>
        outcome.evidence_refs.includes(evidence.ref))),
      source_record: structuredClone(sourceRecord),
      linked_case: structuredClone(linkedSnapshot),
      why: outcome.why,
      evidence_basis: 'lab_ingress_observations',
      evidence_kind: 'multi_record_sequence',
      sequence_id: view.sequence_id,
      rule_id: view.rule_id,
      rule_revision: view.rule_revision,
    };
    if (bucket) bucket.push(detection);
    else result.detectionsByTactic.set(key, [detection]);
  }
  result.coverageHistory = await loadCoverageHistory(options.pool, options.labId);
  return result;
}

export function implementedCapabilityFor(
  framework: Framework,
  detectorsCount: number,
  sequenceRules: readonly CoverageSequenceRuleView[],
): CoverageImplementedCapability {
  const rules = sequenceRules.filter((rule) => rule.framework === framework);
  return {
    reviewed_single_record_detectors: detectorsCount,
    reviewed_sequence_rules: rules.length,
    sequence_rules: structuredClone(rules),
    note: 'Implemented capability lists reviewed single-record detectors and reviewed multi-record sequence rules. It is not observed coverage: only observed_and_detected rows backed by persisted normal-ingress evidence linked to a case count.',
  };
}

export function frameworkVisibility(
  visibility: readonly CoverageSourceVisibility[],
  relevantSources: readonly string[],
): CoverageFrameworkVisibility {
  const relevant = new Set(relevantSources);
  const selected = visibility.filter((entry) => relevant.has(entry.source));
  const fresh: string[] = [];
  const stale: string[] = [];
  const unknown: string[] = [];
  for (const entry of selected) {
    if (entry.state === 'fresh' && entry.currently_visible) fresh.push(entry.source);
    else if (entry.state === 'stale') stale.push(entry.source);
    else unknown.push(entry.source);
  }
  return {
    fresh_sources: fresh.slice(0, 20),
    stale_sources: stale.slice(0, 20),
    unknown_sources: unknown.slice(0, 20),
    note: 'Sources declared by this framework\'s reviewed detectors, telemetry entries and sequence rules. Fresh sources are visible right now; historical qualifying receipts stay listed separately and are not erased when a source goes stale, unknown or disconnected.',
  };
}

async function loadCoverageHistory(
  pool: Pool, labId: string,
): Promise<CoverageHistoryEntry[]> {
  const { rows: [probe] } = await pool.query<{
    revisions: string | null; current: string | null; qualification: boolean;
  }>(`
    SELECT to_regclass('p19_sequence_revisions')::text AS revisions,
           to_regclass('p19_sequences')::text AS current,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'p19_sequence_revisions'
               AND column_name = 'qualification'
           ) AS qualification`);
  if (!probe?.revisions) return [];
  const current = new Map<string, number>();
  if (probe.current) {
    const { rows } = await pool.query<{ sequence_id: string; revision: number }>(
      'SELECT sequence_id, revision FROM p19_sequences WHERE lab_id=$1', [labId]);
    for (const row of rows) current.set(row.sequence_id, row.revision);
  }
  const qualificationColumn = probe.qualification ? 'qualification' : 'NULL::text';
  const { rows } = await pool.query<{
    sequence_id: string; revision: number; recorded_at: Date; recorded_by: string;
    view: Record<string, unknown>; qualification: string | null;
  }>(`
    SELECT sequence_id, revision, recorded_at, recorded_by, view,
           ${qualificationColumn} AS qualification
    FROM p19_sequence_revisions WHERE lab_id=$1
    ORDER BY recorded_at DESC, sequence_id, revision DESC LIMIT 200`, [labId]);
  const entries: CoverageHistoryEntry[] = [];
  for (const row of rows) {
    const view = row.view as unknown as {
      mappings?: Array<{ state?: string; framework?: string; tactic?: { id?: string };
        primary_technique?: { id?: string } }>;
      state?: string; reported?: boolean; evidence_refs?: string[];
      rule_id?: string; rule_revision?: string;
    };
    if (!Array.isArray(view.mappings)) continue;
    for (const mapping of view.mappings) {
      if (mapping.state !== 'resolved' || !mapping.framework ||
          (mapping.framework !== 'attack-enterprise' && mapping.framework !== 'atlas')) continue;
      const tacticId = mapping.tactic?.id;
      const techniqueId = mapping.primary_technique?.id;
      if (!tacticId || !techniqueId) continue;
      entries.push({
        framework: mapping.framework,
        tactic_id: tacticId,
        technique_id: techniqueId,
        sequence_id: row.sequence_id,
        rule_id: typeof view.rule_id === 'string' ? view.rule_id : P19_SEQUENCE_RULE_IDS.delegated_effect,
        rule_revision: typeof view.rule_revision === 'string' ? view.rule_revision : P19_SEQUENCE_RULE_REVISION,
        revision: row.revision,
        recorded_at: row.recorded_at.toISOString(),
        recorded_by: row.recorded_by,
        state: view.state === 'split' ? 'split' : view.state === 'withdrawn' ? 'withdrawn' : 'correlated',
        reported: view.reported === true,
        evidence_refs: Array.isArray(view.evidence_refs) ? view.evidence_refs.slice(0, 20) : [],
        current: current.get(row.sequence_id) === row.revision,
        qualification: row.qualification === 'qualified' || row.qualification === 'unqualified' ||
          row.qualification === 'unknown' ? row.qualification : 'unknown',
      });
      if (entries.length >= 100) return entries;
    }
  }
  return entries;
}

// Compiled under dist/packages/p07/, three levels below the repository root, so
// the same config file copied into the hosted image is resolved at runtime.
export const COVERAGE_FRESHNESS_PATH = new URL('../../../config/p10-freshness.json', import.meta.url);

export async function loadCoverageStaleAfterSeconds(): Promise<number> {
  try {
    const raw = await readFile(COVERAGE_FRESHNESS_PATH, 'utf8');
    const parsed = JSON.parse(raw) as { stale_after_seconds?: unknown };
    if (typeof parsed.stale_after_seconds === 'number' &&
        Number.isFinite(parsed.stale_after_seconds) && parsed.stale_after_seconds > 0) {
      return Math.trunc(parsed.stale_after_seconds);
    }
  } catch { /* policy default stays explicit */ }
  return 900;
}

export async function loadCoverageSourceVisibility(
  pool: Pool,
  labId: string,
  observations: readonly Observation[],
  nowIso: string,
  staleAfterSeconds: number,
): Promise<CoverageSourceVisibility[]> {
  const historical = new Map<string, number>();
  for (const observation of observations) {
    const source = observation.subject.source;
    historical.set(source, (historical.get(source) ?? 0) + 1);
  }
  const sources = new Set<string>([...historical.keys()]);
  const scopes = await pool.query<{ source: string }>(
    'SELECT DISTINCT source FROM connector_scopes WHERE lab_id=$1', [labId]);
  for (const row of scopes.rows) sources.add(row.source);
  const reads = new Map<string, { read_at: Date; notices: CollectorNotice[] }>();
  const failures = new Map<string, { attempted_at: Date; reason: string }>();
  const { rows: [hostedTables] } = await pool.query<{
    reads: boolean; failures: boolean; notices: boolean;
  }>(`
    SELECT to_regclass('hosted_source_reads') IS NOT NULL AS reads,
           to_regclass('hosted_source_failures') IS NOT NULL AS failures,
           EXISTS (
             SELECT 1 FROM pg_attribute
             WHERE attrelid = to_regclass('hosted_source_reads')
               AND attname = 'notices' AND NOT attisdropped
           ) AS notices`);
  if (hostedTables?.reads) {
    const { rows } = await pool.query<{ source: string; read_at: Date; notices?: unknown }>(
      hostedTables.notices
        ? 'SELECT source, read_at, notices FROM hosted_source_reads WHERE lab_id=$1'
        : 'SELECT source, read_at FROM hosted_source_reads WHERE lab_id=$1', [labId]);
    for (const row of rows) {
      reads.set(row.source, { read_at: row.read_at, notices: collectorNotices(row.notices) });
      sources.add(row.source);
    }
  }
  if (hostedTables?.failures) {
    const { rows } = await pool.query<{ source: string; attempted_at: Date; reason: string }>(
      'SELECT source, attempted_at, reason FROM hosted_source_failures WHERE lab_id=$1', [labId]);
    for (const row of rows) {
      failures.set(row.source, { attempted_at: row.attempted_at, reason: row.reason });
      sources.add(row.source);
    }
  }
  const now = Date.parse(nowIso);
  const result: CoverageSourceVisibility[] = [];
  for (const source of [...sources].sort()) {
    const read = reads.get(source);
    const failure = failures.get(source);
    const lastReadAt = read ? read.read_at.toISOString() : null;
    const lastFailureAt = failure ? failure.attempted_at.toISOString() : null;
    let state: CoverageSourceVisibility['state'];
    let currentlyVisible = false;
    let detail: string;
    if (!read) {
      state = 'unknown';
      detail = failure
        ? `No confirmed successful source read is recorded; the latest failed attempt reported ${failure.reason}. Historical receipts from this source remain prior evidence and do not imply present visibility.`
        : 'No confirmed successful source read is recorded; current visibility is unknown. Historical receipts remain prior evidence only.';
    } else {
      const ageMs = now - read.read_at.getTime();
      state = ageMs > staleAfterSeconds * 1000 ? 'stale' : 'fresh';
      const newerFailure = failure !== undefined && failure.attempted_at.getTime() > read.read_at.getTime();
      currentlyVisible = state === 'fresh' && !newerFailure;
      detail = state === 'stale'
        ? `The last confirmed source read is older than the stale threshold of ${staleAfterSeconds} seconds; prior coverage receipts stay visible but present visibility is not asserted.`
        : newerFailure
          ? `A failed source attempt reported ${failure!.reason} after the last confirmed read; prior coverage receipts stay visible but present visibility is not asserted.`
          : `A confirmed source read is within the freshness threshold of ${staleAfterSeconds} seconds.`;
    }
    result.push({
      source,
      state,
      currently_visible: currentlyVisible,
      last_read_at: lastReadAt,
      last_failure_at: lastFailureAt,
      last_failure_reason: failure ? failure.reason : null,
      stale_after_seconds: staleAfterSeconds,
      historical_observed_records: historical.get(source) ?? 0,
      collector_notices: read?.notices ?? [],
      detail: detail.slice(0, 400),
    });
  }
  return result.slice(0, 20);
}
