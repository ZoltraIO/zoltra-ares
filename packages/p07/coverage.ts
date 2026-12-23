import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  CaseSnapshot, Id, Observation as ObservationSchema, isInvoiceObservation, isNativeObservation,
  type CaseRead, type Observation, type SourceRecord,
} from '../contracts/v1.js';
import {
  CoverageFixture, type CoverageCounts, type CoverageDetection, type CoverageRead,
  type CoverageState, type CoverageTechniqueCasesRead, type CoverageTechniqueQuery,
  type CoverageUnlinkedMapping, type CoverageUnlinkedReason,
  type CoverageUnresolvedProposal, type FrameworkCoverageView, type TacticCoverageView,
} from '../contracts/p07-coverage.js';
import type {
  Framework, ObservedBehaviorFixture, ObservedEvidence, ResolvedFrameworkMapping,
} from '../contracts/p07.js';
import { Rejection, Store, type Member } from '../core/store.js';
import { atlasTactics, attackTactics, type CatalogTactic } from './catalog-data.js';
import {
  objectRef, pinnedCatalogViews, resolveProposal, techniqueRef, validateBehaviorFixtures,
} from './mappings.js';

const frameworks: readonly Framework[] = ['attack-enterprise', 'atlas'];
const tacticsFor: Record<Framework, readonly CatalogTactic[]> = {
  'attack-enterprise': attackTactics,
  atlas: atlasTactics,
};
const tacticIds: Record<Framework, Set<string>> = {
  'attack-enterprise': new Set(attackTactics.map((entry) => entry.id)),
  atlas: new Set(atlasTactics.map((entry) => entry.id)),
};
const minimumTargets: Record<Framework, number | null> = {
  'attack-enterprise': null,
  atlas: 13,
};
const targetNotes: Record<Framework, string> = {
  'attack-enterprise': 'ATT&CK Enterprise v20.1 has 15 tactics; the ATLAS 13/16 target does not apply. This local fixture-only slice counts resolved controlled fixture detections linked to a persisted synthetic source record and investigation case; it is not full coverage.',
  atlas: 'ATLAS v2026.11 minimum target is 13 of 16 tactics, not an auto-pass. These counts cover resolved controlled fixture detections linked to persisted synthetic source records and investigation cases only; the 13/16 floor is not met or claimed.',
};

type LinkedCaseRow = {
  case_id: string; owner: string; status: 'open' | 'resolved'; revision: number;
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string;
  ref: string; record: SourceRecord; received_at: Date;
};

export function observedFieldsFor(observation: Observation): Map<string, string> {
  const fields = new Map<string, string>();
  fields.set('operation', observation.operation);
  fields.set('result', observation.result);
  fields.set('actor_kind', observation.actor_kind);
  if (observation.actor !== null) fields.set('actor', observation.actor);
  if (isInvoiceObservation(observation)) {
    fields.set('invoice_number', observation.facts.invoice_number);
    fields.set('amount_minor', String(observation.facts.amount_minor));
    fields.set('currency', observation.facts.currency);
  } else {
    if (isNativeObservation(observation)) {
      if (observation.acting_as) fields.set('acting_as', observation.acting_as);
      if (observation.delegated_by) fields.set('delegated_by', observation.delegated_by);
    }
    for (const [key, value] of Object.entries(observation.facts)) fields.set(key, value);
  }
  return fields;
}

// The persisted source record must carry the exact observed fields, source and
// time of the cited fixture evidence item. A fixture citation alone is not enough.
function sourceRecordMatches(evidence: ObservedEvidence, observation: Observation): boolean {
  if (evidence.ref !== observation.ref) return false;
  if (evidence.source !== observation.subject.source) return false;
  if (evidence.occurred_at !== observation.occurred_at) return false;
  const fields = observedFieldsFor(observation);
  return evidence.fields.every((field) => fields.get(field.name) === field.value);
}

export type FrameworkCoverageOptions = {
  pool: Pool;
  labId: string;
  behaviors: readonly ObservedBehaviorFixture[];
  coverage: CoverageFixture;
};

// In-process read-only local coverage view over the pinned catalog index, an
// explicit synthetic fixture and the persisted lab case/source records. Telemetry
// and not-observable facts are declared fixture inputs. A tactic is
// observed_and_detected only when a proposal resolves through the same checks as
// FrameworkMappings and its cited evidence is linked by a persisted investigation
// case to the exact persisted source record in this lab. Unresolved proposals and
// unlinked or mismatched mappings stay separate and never fill a tactic cell.
export class FrameworkCoverage {
  private readonly pool: Pool;
  private readonly labId: string;
  private readonly behaviors: ObservedBehaviorFixture[];
  private readonly coverage: CoverageFixture;

  constructor(options: FrameworkCoverageOptions) {
    if (!Value.Check(Id, options.labId)) throw new Error('invalid_coverage_fixture');
    try {
      validateBehaviorFixtures(options.behaviors);
    } catch {
      throw new Error('invalid_coverage_fixture');
    }
    if (!Value.Check(CoverageFixture, options.coverage)) throw new Error('invalid_coverage_fixture');
    const behaviorIds = new Set(options.behaviors.map((entry) => entry.behavior_id));
    const caseLinks = new Map<string, string>();
    for (const entry of options.coverage.case_links) {
      if (!behaviorIds.has(entry.behavior_id) || caseLinks.has(entry.behavior_id))
        throw new Error('invalid_coverage_fixture');
      caseLinks.set(entry.behavior_id, entry.case_id);
    }
    const telemetryKeys = new Set<string>();
    for (const entry of options.coverage.telemetry) {
      if (!tacticIds[entry.framework].has(entry.tactic_id)) throw new Error('invalid_coverage_fixture');
      const key = `${entry.framework}:${entry.tactic_id}`;
      if (telemetryKeys.has(key)) throw new Error('invalid_coverage_fixture');
      telemetryKeys.add(key);
      const sources = new Set<string>();
      for (const source of entry.sources) {
        if (sources.has(source.source)) throw new Error('invalid_coverage_fixture');
        sources.add(source.source);
        if (new Set(source.fields).size !== source.fields.length)
          throw new Error('invalid_coverage_fixture');
      }
    }
    const notObservableKeys = new Set<string>();
    for (const entry of options.coverage.not_observable) {
      if (!tacticIds[entry.framework].has(entry.tactic_id)) throw new Error('invalid_coverage_fixture');
      const key = `${entry.framework}:${entry.tactic_id}`;
      if (notObservableKeys.has(key) || telemetryKeys.has(key))
        throw new Error('invalid_coverage_fixture');
      notObservableKeys.add(key);
    }
    const detectionTally = new Map<string, number>();
    const unresolvedTally: Record<Framework, number> = { 'attack-enterprise': 0, atlas: 0 };
    const resolvedTally: Record<Framework, number> = { 'attack-enterprise': 0, atlas: 0 };
    for (const behavior of options.behaviors) {
      for (const proposal of behavior.proposals) {
        const outcome = resolveProposal(behavior, proposal);
        if (outcome.state === 'unresolved') {
          unresolvedTally[outcome.framework] += 1;
          if (unresolvedTally[outcome.framework] > 40) throw new Error('invalid_coverage_fixture');
          continue;
        }
        resolvedTally[outcome.framework] += 1;
        if (resolvedTally[outcome.framework] > 40) throw new Error('invalid_coverage_fixture');
        if (!caseLinks.has(behavior.behavior_id)) continue;
        const key = `${outcome.framework}:${outcome.tactic.id}`;
        if (notObservableKeys.has(key)) throw new Error('invalid_coverage_fixture');
        const count = (detectionTally.get(key) ?? 0) + 1;
        if (count > 20) throw new Error('invalid_coverage_fixture');
        detectionTally.set(key, count);
      }
    }
    this.pool = options.pool;
    this.labId = options.labId;
    this.behaviors = structuredClone([...options.behaviors]);
    this.coverage = structuredClone(options.coverage);
  }

  private async read(): Promise<CoverageRead> {
    const detectionBuckets = new Map<string, CoverageDetection[]>();
    const unresolved: Record<Framework, CoverageUnresolvedProposal[]> = {
      'attack-enterprise': [],
      atlas: [],
    };
    const unlinked: Record<Framework, CoverageUnlinkedMapping[]> = {
      'attack-enterprise': [],
      atlas: [],
    };
    const caseLinks = new Map(this.coverage.case_links.map((entry) =>
      [entry.behavior_id, entry.case_id] as const));
    const caseCache = new Map<string, LinkedCaseRow | null>();
    const loadCase = async (caseId: string): Promise<LinkedCaseRow | null> => {
      if (caseCache.has(caseId)) return caseCache.get(caseId)!;
      const { rows: [row] } = await this.pool.query<LinkedCaseRow>(`
        SELECT c.case_id::text AS case_id, c.org_id, c.source, c.native_invoice_id,
               c.evidence_ref::text AS evidence_ref, c.owner, c.revision, c.status,
               o.ref::text AS ref, o.record, o.received_at
        FROM cases c JOIN observations o
          ON o.lab_id = c.lab_id AND o.ref = c.evidence_ref
         AND o.org_id = c.org_id AND o.source = c.source
         AND o.native_invoice_id = c.native_invoice_id
        WHERE c.lab_id = $1 AND c.case_id::text = $2`, [this.labId, caseId]);
      const found = row ?? null;
      caseCache.set(caseId, found);
      return found;
    };
    for (const behavior of this.behaviors) {
      const evidenceByRef = new Map(behavior.evidence.map((entry) => [entry.ref, entry]));
      for (const proposal of behavior.proposals) {
        const outcome = resolveProposal(behavior, proposal);
        if (outcome.state === 'unresolved') {
          unresolved[outcome.framework].push({
            behavior_id: behavior.behavior_id, mapping: structuredClone(outcome),
          });
          continue;
        }
        const addUnlinked = (reason: CoverageUnlinkedReason): void => {
          const mapping: ResolvedFrameworkMapping = structuredClone(outcome);
          unlinked[outcome.framework].push({
            behavior_id: behavior.behavior_id, mapping, reason,
          });
        };
        const caseId = caseLinks.get(behavior.behavior_id);
        if (!caseId) {
          addUnlinked('case_link_missing');
          continue;
        }
        const row = await loadCase(caseId);
        if (!row) {
          addUnlinked('case_not_found');
          continue;
        }
        const linkedCase: CaseSnapshot = {
          case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
          scope: {
            org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id,
          },
          evidence_refs: [row.evidence_ref], outstanding_action_ids: [],
        };
        if (!Value.Check(CaseSnapshot, linkedCase)) {
          addUnlinked('case_evidence_mismatch');
          continue;
        }
        if (outcome.evidence_refs.length !== 1 || outcome.evidence_refs[0] !== row.evidence_ref) {
          addUnlinked('case_evidence_mismatch');
          continue;
        }
        const observation: Observation = {
          ...row.record, ref: row.ref, received_at: row.received_at.toISOString(),
        };
        if (!Value.Check(ObservationSchema, observation) ||
          observation.subject.org_id !== row.org_id ||
          observation.subject.source !== row.source ||
          observation.subject.native_invoice_id !== row.native_invoice_id) {
          addUnlinked('source_record_mismatch');
          continue;
        }
        const citedEvidence = evidenceByRef.get(row.evidence_ref);
        if (!citedEvidence || !sourceRecordMatches(citedEvidence, observation)) {
          addUnlinked('source_record_mismatch');
          continue;
        }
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
          evidence: structuredClone(outcome.evidence_refs.map((ref) => evidenceByRef.get(ref)!)),
          source_record: structuredClone(observation),
          linked_case: structuredClone(linkedCase),
          why: outcome.why,
          evidence_basis: 'controlled_synthetic_fixture',
        };
        const key = `${outcome.framework}:${outcome.tactic.id}`;
        const bucket = detectionBuckets.get(key);
        if (bucket) bucket.push(detection);
        else detectionBuckets.set(key, [detection]);
      }
    }

    const pins = pinnedCatalogViews();
    const views = frameworks.map((framework): FrameworkCoverageView => {
      const tactics = tacticsFor[framework];
      const catalog = pins.find((entry) => entry.framework === framework);
      if (!catalog) throw new Error('Pinned catalog is missing');
      const telemetry = new Map(this.coverage.telemetry
        .filter((entry) => entry.framework === framework)
        .map((entry) => [entry.tactic_id, entry]));
      const notObservable = new Map(this.coverage.not_observable
        .filter((entry) => entry.framework === framework)
        .map((entry) => [entry.tactic_id, entry]));
      const rows = tactics.map((tactic): TacticCoverageView => {
        const detections = detectionBuckets.get(`${framework}:${tactic.id}`) ?? [];
        const telemetryEntry = telemetry.get(tactic.id);
        const notObservableEntry = notObservable.get(tactic.id);
        let state: CoverageState;
        let reason: string;
        if (detections.length > 0) {
          state = 'observed_and_detected';
          reason = `Resolved ${detections.length} controlled synthetic fixture detection(s) (fixture-only) link a persisted source record and investigation case to this tactic.`;
        } else if (notObservableEntry) {
          state = 'not_observable_in_lab';
          reason = notObservableEntry.reason;
        } else if (telemetryEntry) {
          state = 'telemetry_present_no_detection';
          reason = 'Telemetry is declared present for this tactic in the local fixture, with no resolved detection mapped to it.';
        } else {
          state = 'no_evidence_yet';
          reason = 'No observed evidence, telemetry or resolved detection is declared for this tactic in the local fixture.';
        }
        return {
          tactic: objectRef(tactic, catalog.source_url),
          state,
          reason,
          telemetry_sources: telemetryEntry ? structuredClone(telemetryEntry.sources) : [],
          detections: structuredClone(detections),
        };
      });
      const counts: CoverageCounts = {
        observed_and_detected: 0,
        telemetry_present_no_detection: 0,
        not_observable_in_lab: 0,
        no_evidence_yet: 0,
      };
      for (const row of rows) counts[row.state] += 1;
      return {
        framework,
        catalog,
        tactic_count: tactics.length,
        minimum_target: minimumTargets[framework],
        target_note: targetNotes[framework],
        counts,
        observed_and_detected_tactics: rows
          .filter((row) => row.state === 'observed_and_detected')
          .map((row) => row.tactic.id),
        tactics: rows,
        unresolved_proposals: structuredClone(unresolved[framework]),
        unlinked_mappings: structuredClone(unlinked[framework]),
      };
    });
    return { v: '1.0', lab_id: this.labId, evidence_basis: 'controlled_synthetic_fixture', views };
  }

  async coverageFor(actor: Member): Promise<CoverageRead> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [actor.labId, actor.principalId]);
    if (!rowCount) throw new Rejection(403, 'membership_required');
    if (actor.labId !== this.labId) throw new Rejection(404, 'coverage_not_found');
    return this.read();
  }

  // Read-only cases behind one pinned-catalog technique. Only the verified
  // linked detections from the coverage read contribute; a technique with only
  // unresolved, unlinked or unrelated mappings has no detection and returns an
  // empty list. Each case is read through Store.getCase, the same read used by
  // GET /api/v1/cases/:id, so the result matches that route exactly.
  async casesFor(
    actor: Member, query: CoverageTechniqueQuery,
  ): Promise<CoverageTechniqueCasesRead> {
    const coverage = await this.coverageFor(actor);
    const view = coverage.views.find((entry) => entry.framework === query.framework);
    if (!view) throw new Error('Pinned catalog is missing');
    const caseIds = new Set<string>();
    for (const tactic of view.tactics) {
      for (const detection of tactic.detections) {
        if (detection.primary_technique.id === query.technique) {
          caseIds.add(detection.linked_case.case_id);
        }
      }
    }
    const store = new Store(this.pool);
    const cases: CaseRead[] = [];
    for (const caseId of [...caseIds].sort()) {
      cases.push(await store.getCase(actor, caseId));
    }
    return {
      v: '1.0',
      lab_id: this.labId,
      evidence_basis: 'controlled_synthetic_fixture',
      framework: query.framework,
      release: view.catalog.release,
      technique: techniqueRef(query.framework, query.technique),
      cases,
    };
  }
}
