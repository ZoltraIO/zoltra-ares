import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { NativeObservationRecord as NativeObservationSchema } from '../contracts/v1.js';
import {
  P19ControlledExampleAck, P19ControlledExampleInput,
  P19SequenceSyncAck as P19SequenceSyncAckSchema,
  P19SequenceSyncInput,
  type P19ReconciliationRead, type P19SequenceKind, type P19SequenceSyncAck,
  type P19SequenceView, type P19SequencesQuery, type P19SequencesRead,
  type P19SignalsRead,
} from '../contracts/p19.js';
import { Rejection, validSource, type Member, type Store } from '../core/store.js';
import { reconciliationRead } from './reconcile.js';
import { evaluateP19Signals } from './signals.js';
import { evaluateP19Sequences } from './sequences.js';
import { sameSequenceView } from './sequence-support.js';
import {
  countsFor, ensureP19Schema, loadCaseIndex, loadCaseLinks, loadP19Observations,
  loadSequenceHistory, loadStoredSequences, runP19SequenceSync, scopeFor, sequenceOrder,
} from './lifecycle.js';
import {
  reversalProvenanceFor, type P19CaseScope,
} from './qualification.js';
import { isP19SequencesRead } from './validators.js';

const CONTROLLED_SOURCES = ['erp', 'identity', 'ticketing', 'ai-agent', 'settlement', 'mail'];
const FRAMEWORK_COVERAGE_NOTE = 'Sequences are first-class investigation evidence discovered before case linkage. Only correlated, complete delegated-effect, out-of-assignment-read and capability-probe sequences whose pinned mapping resolves and whose evidence refs are stored in one persisted case count toward framework coverage; work trace and settlement sequences are operational integrity records and never count.';
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const CURSOR_KINDS: readonly P19SequenceKind[] = [
  'work_trace', 'settlement', 'delegated_effect', 'out_of_assignment_read', 'capability_probe',
];

type SequenceCursor = { kind: P19SequenceKind; org: string; sequenceId: string };

function encodeCursor(view: P19SequenceView): string {
  return Buffer.from(
    JSON.stringify([view.kind, view.org_id, view.sequence_id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): SequenceCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 3 ||
        parsed.some((part) => typeof part !== 'string')) return null;
    const [kind, org, sequenceId] = parsed as [string, string, string];
    if (!CURSOR_KINDS.includes(kind as P19SequenceKind) ||
        !ID_PATTERN.test(org) || !ID_PATTERN.test(sequenceId)) return null;
    return { kind: kind as P19SequenceKind, org, sequenceId };
  } catch {
    return null;
  }
}

// Strictly after the cursor in the same order as `sequenceOrder`.
function afterCursor(view: P19SequenceView, cursor: SequenceCursor): boolean {
  const viewKind = CURSOR_KINDS.indexOf(view.kind);
  const cursorKind = CURSOR_KINDS.indexOf(cursor.kind);
  if (viewKind !== cursorKind) return viewKind > cursorKind;
  if (view.org_id !== cursor.org) return view.org_id.localeCompare(cursor.org) > 0;
  return view.sequence_id.localeCompare(cursor.sequenceId) > 0;
}

function inCaseScope(
  view: P19SequenceView, caseId: string, scope: P19CaseScope, refs: ReadonlySet<string>,
): boolean {
  if (view.org_id !== scope.org_id) return false;
  if (view.linked_case_ids.includes(caseId)) return true;
  return view.evidence_refs.some((ref) => refs.has(ref));
}

export class P19Service {
  constructor(private readonly store: Store) {}

  reconciliation(actor: Member): Promise<P19ReconciliationRead> {
    return this.store.p19Read(actor, async () => reconciliationRead());
  }

  signals(actor: Member): Promise<P19SignalsRead> {
    return this.store.p19Read(actor, async (db) => {
      const loaded = await loadP19Observations(db, actor.labId);
      const cases = await loadCaseLinks(db, actor.labId);
      return evaluateP19Signals({
        labId: actor.labId,
        normal: loaded.normal,
        controlled: loaded.controlled,
        cases,
        scope: scopeFor(loaded),
      });
    });
  }

  // Read-only sequence lifecycle view: live evaluation over normal-ingress
  // observations, overlaid with persisted revisions and pending-sync state.
  // Optional scoped lookup by case_id filters before the page limit; global
  // results carry explicit page truncation and an opaque continuation cursor.
  sequences(actor: Member, query: P19SequencesQuery = {}): Promise<P19SequencesRead> {
    return this.store.p19Read(actor, async (db) => {
      const loaded = await loadP19Observations(db, actor.labId);
      const caseIndex = await loadCaseIndex(db, actor.labId);
      const evaluated = evaluateP19Sequences({
        labId: actor.labId, normal: loaded.normal, cases: caseIndex.links,
      });
      const stored = await loadStoredSequences(db, actor.labId);
      const seen = new Set<string>();
      const sequences: P19SequenceView[] = [];
      const withProvenance = (view: P19SequenceView): P19SequenceView => {
        const provenance = reversalProvenanceFor(view, caseIndex.byCase);
        const { reversal_provenance: _stored, ...base } = view;
        return provenance ? { ...base, reversal_provenance: provenance } : base;
      };
      for (const entry of evaluated) {
        seen.add(entry.view.sequence_id);
        const prior = stored.get(entry.view.sequence_id);
        if (!prior) {
          sequences.push(withProvenance({ ...entry.view, revision: 0, pending_sync: true }));
          continue;
        }
        const pending = !sameSequenceView(prior.view, entry.view);
        sequences.push(withProvenance({ ...entry.view, revision: prior.revision, pending_sync: pending }));
      }
      for (const [sequenceId, prior] of stored) {
        if (seen.has(sequenceId)) continue;
        sequences.push(withProvenance({ ...prior.view, revision: prior.revision, pending_sync: false }));
      }
      sequences.sort(sequenceOrder);

      const limit = query.limit === undefined ? 100 : Number.parseInt(query.limit, 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Rejection(422, 'invalid_contract');
      }
      const caseId = query.case_id ?? null;
      let scoped = sequences;
      if (caseId !== null) {
        const scope = caseIndex.byCase.get(caseId);
        if (!scope) throw new Rejection(404, 'case_not_found');
        const refs = new Set(scope.refs);
        scoped = sequences.filter((view) => inCaseScope(view, caseId, scope, refs));
      }
      let cursor: SequenceCursor | null = null;
      if (query.cursor !== undefined) {
        cursor = decodeCursor(query.cursor);
        if (!cursor) throw new Rejection(422, 'invalid_cursor');
      }
      const remaining = cursor ? scoped.filter((view) => afterCursor(view, cursor!)) : scoped;
      const pageSequences = remaining.slice(0, limit);
      const truncated = remaining.length > limit;
      const nextCursor = truncated && pageSequences.length > 0
        ? encodeCursor(pageSequences[pageSequences.length - 1]!) : null;
      const historyResult = await loadSequenceHistory(db, actor.labId, caseId !== null
        ? { sequenceIds: scoped.map((view) => view.sequence_id) } : {});
      const history = historyResult.entries.map((entry) => {
        const provenance = reversalProvenanceFor(entry, caseIndex.byCase);
        const { reversal_provenance: _stored, ...base } = entry;
        return provenance ? { ...base, reversal_provenance: provenance } : base;
      });
      const read: P19SequencesRead = {
        v: '1.0',
        lab_id: actor.labId,
        evidence_basis: 'lab_ingress_observations',
        framework_coverage_note: FRAMEWORK_COVERAGE_NOTE,
        observation_scope: scopeFor(loaded),
        counts: countsFor(scoped),
        sequences: pageSequences,
        history,
        page: {
          case_id: caseId,
          limit,
          returned: pageSequences.length,
          total: scoped.length,
          truncated,
          next_cursor: nextCursor,
        },
        history_page: {
          returned: history.length,
          total: historyResult.total,
          truncated: historyResult.total > history.length,
        },
      };
      if (!isP19SequencesRead(read)) throw new Error('invalid_p19_sequences_read');
      return read;
    });
  }

  // Explicit operator reconciliation sync. Normal connector ingress and
  // authenticated case changes drive the same lifecycle automatically; this
  // route remains for deliberate manual reconciliation and stays operator-only.
  syncSequences(actor: Member, input: unknown): Promise<P19SequenceSyncAck> {
    if (!Value.Check(P19SequenceSyncInput, input)) {
      return Promise.reject(new Rejection(422, 'invalid_contract'));
    }
    return this.store.p19Write(actor, async (db) => {
      const result = await runP19SequenceSync(db, {
        labId: actor.labId,
        recordedBy: actor.principalId,
        attach: { kind: 'all', principal: actor },
      });
      const ack: P19SequenceSyncAck = {
        v: '1.0',
        lab_id: actor.labId,
        evaluated_sequences: result.evaluatedSequences,
        created_revisions: result.createdRevisions,
        unchanged_sequences: result.unchangedSequences,
        sequence_revisions: result.sequenceRevisions,
        attached_evidence: result.attachedEvidence,
        cases_updated: result.casesUpdated,
      };
      if (!Value.Check(P19SequenceSyncAckSchema, ack)) {
        throw new Error('invalid_p19_sequence_sync_ack');
      }
      return ack;
    });
  }

  recordControlledExample(
    actor: Member, input: P19ControlledExampleInput,
  ): Promise<P19ControlledExampleAck> {
    if (!Value.Check(P19ControlledExampleInput, input)) {
      throw new Rejection(422, 'invalid_contract');
    }
    const record = input.record;
    if (record.record_kind !== 'native_observation' ||
        !CONTROLLED_SOURCES.includes(record.subject.source) ||
        !Value.Check(NativeObservationSchema, record)) {
      throw new Rejection(422, 'invalid_source_record');
    }
    validSource(record);
    return this.store.p19Write(actor, async (db) => {
      await ensureP19Schema(db);
      const { rows: [prior] } = await db.query<{ ref: string; matches: boolean }>(`
        SELECT ref::text AS ref, record = $4::jsonb AS matches
        FROM observations
        WHERE lab_id=$1 AND provenance->>'kind'='p19_controlled_example'
          AND provenance->>'recorded_by'=$2 AND provenance->>'request_id'=$3
        ORDER BY received_at, ref LIMIT 1`, [
        actor.labId, actor.principalId, input.request_id, JSON.stringify(record),
      ]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        const duplicate: P19ControlledExampleAck = {
          v: '1.0', observation_ref: prior.ref, duplicate: true,
          excluded_from_coverage_counts: true,
        };
        if (!Value.Check(P19ControlledExampleAck, duplicate)) {
          throw new Error('invalid_p19_controlled_example_ack');
        }
        return duplicate;
      }
      const provenance = JSON.stringify({
        kind: 'p19_controlled_example', request_id: input.request_id, recorded_by: actor.principalId,
      });
      const inserted = await db.query<{ ref: string }>(`
        INSERT INTO observations(lab_id,org_id,source,native_id,native_invoice_id,ref,record,provenance)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
        ON CONFLICT (lab_id,org_id,source,native_id) DO NOTHING
        RETURNING ref::text AS ref`, [
        actor.labId, record.subject.org_id, record.subject.source, record.native_id,
        record.subject.native_invoice_id, randomUUID(), JSON.stringify(record), provenance,
      ]);
      if (!inserted.rows[0]) throw new Rejection(409, 'source_record_conflict');
      const ack: P19ControlledExampleAck = {
        v: '1.0', observation_ref: inserted.rows[0].ref, duplicate: false,
        excluded_from_coverage_counts: true,
      };
      if (!Value.Check(P19ControlledExampleAck, ack)) {
        throw new Error('invalid_p19_controlled_example_ack');
      }
      return ack;
    });
  }
}
