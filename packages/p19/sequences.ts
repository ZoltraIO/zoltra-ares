import { createHash } from 'node:crypto';
import type { NativeObservationRecord, Observation } from '../contracts/v1.js';
import {
  type P19SequenceCertainty, type P19SequenceContributor, type P19SequenceContradiction,
  type P19SequenceIdentity, type P19SequenceKind, type P19SequenceMappingStatus,
  type P19SequenceRole, type P19SequenceState, type P19SequenceView,
} from '../contracts/p19.js';
import type {
  FrameworkMappingView, MappingProposal, ObservedBehaviorFixture, ObservedEvidence, ObservedField,
} from '../contracts/p07.js';
import { pinnedCatalogs } from '../p07/catalog-data.js';
import { resolveProposal } from '../p07/mappings.js';
import { observedFieldsFor } from '../p07/coverage.js';
import { observationOrg, type P19CaseLink, type P19LoadedObservation } from './signals.js';
import { clip, lateArrivalRefs, sameSequenceView } from './sequence-support.js';
import { isObservedBehaviorFixture, isP19SequenceView } from './validators.js';
import { buildCapabilityProbeSequences, buildOutOfAssignmentReadSequences } from './scoped-tool-sequences.js';

// P19B common investigation sequence lifecycle. Every candidate sequence is
// built from persisted normal-ingress observations only, joined only by exact
// org-scoped business identity plus ordered event time. Time proximity alone is
// never a join key. Each contributor keeps its own source record reference,
// event time, arrival time, actor, revision and certainty; late arrivals,
// duplicates, splits and withdrawals revise the same stable sequence identity
// instead of creating unrelated stories or silently merging records.

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
export const TARGET_REF_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/;
export const ATLAS_RELEASE = pinnedCatalogs.find((entry) => entry.framework === 'atlas')?.release ?? '';
export const P19_SEQUENCE_RULE_REVISION = 'r2026-12-27-1';
export const P19_SEQUENCE_RULE_IDS: Record<P19SequenceKind, string> = {
  work_trace: 'p19-work-trace-sequence',
  settlement: 'p19-settlement-sequence',
  delegated_effect: 'p19-delegated-effect-sequence',
  out_of_assignment_read: 'p19-out-of-assignment-read-sequence',
  capability_probe: 'p19-capability-probe-sequence',
};
export const P19_DELEGATED_BEHAVIOR_ID = 'p19-delegated-effect-sequence';
const KIND_ORDER: readonly P19SequenceKind[] = ['work_trace', 'settlement', 'delegated_effect', 'out_of_assignment_read', 'capability_probe'];
const KNOWN_FINANCIAL_ACCESS = new Set(['none', 'read_only', 'hold_and_release']);
const ALLOWED_OPERATIONS: Record<string, readonly string[]> = {
  none: ['business.status'],
  read_only: ['bill.read', 'bill.eligibility', 'business.status'],
  hold_and_release: ['bill.read', 'bill.eligibility', 'business.status', 'bill.hold', 'bill.release'],
};
const TOOL_FAILURE_CODES = new Set([
  'tool_input_invalid', 'tool_unsupported', 'action_in_progress', 'readback_unconfirmed',
  'invalid_action_request', 'unsupported_capability', 'request_conflict', 'action_revision_conflict',
  'action_not_found', 'case_not_found', 'case_not_open', 'lab_not_found', 'invalid_action_id',
]);
const SETTLEMENT_COMPLETION_POSTINGS: Record<string, readonly string[]> = {
  erp_payment_entry_posted: ['erp_payment_entry_posted', 'erp_payment_entry_recovered'],
  formance_settlement_posted: ['formance_settlement_posted', 'formance_settlement_recovered'],
  erp_journal_entry_posted: ['erp_journal_entry_posted', 'erp_journal_entry_recovered'],
};
const ASSIGNMENT_EVIDENCE_FIELDS = [
  'operation', 'result', 'actor_kind', 'owner_ref', 'owner_role', 'owner_financial_access',
  'observed_outcome', 'revision', 'source_ref', 'org_scope', 'work_item_ref',
] as const;
const DECISION_EVIDENCE_FIELDS = [
  'operation', 'result', 'actor_kind', 'actor', 'agent_ref', 'tool_name', 'decision',
  'reason', 'target_ref', 'request_ref', 'case_ref', 'source_store_refs', 'source_ref', 'org_scope',
] as const;
const EFFECT_EVIDENCE_FIELDS = [
  'operation', 'result', 'actor_kind', 'invoice_ref', 'invoice_revision', 'on_hold',
  'workflow_state', 'status', 'source_ref', 'org_scope',
] as const;

export type P19SequenceEvaluateInput = {
  labId: string;
  normal: readonly P19LoadedObservation[];
  cases: readonly P19CaseLink[];
};
export type P19EvaluatedSequence = {
  view: P19SequenceView;
  // The observed behavior fixture and proposal built only from persisted
  // observation fields. It is null when no framework mapping applies.
  behavior: ObservedBehaviorFixture | null;
};

export function fact(observation: P19LoadedObservation, key: string): string {
  const value = observation.record.facts[key];
  return typeof value === 'string' ? value : '';
}

function idOrUndefined(value: string): string | undefined {
  return ID_PATTERN.test(value) ? value : undefined;
}

function hashId(prefix: string, parts: readonly string[]): string {
  return `${prefix}${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16)}`;
}

export function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function safeResult(value: string): string {
  const cleaned = clip(value, 80).replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!cleaned) return 'unknown';
  return /^[a-zA-Z0-9]/.test(cleaned) ? cleaned : `r_${cleaned}`.slice(0, 80);
}

const sourceRefCache = new WeakMap<P19LoadedObservation, string>();
export function sourceRefOf(observation: P19LoadedObservation): string {
  const cached = sourceRefCache.get(observation);
  if (cached !== undefined) return cached;
  const recorded = fact(observation, 'source_ref');
  const recordedClip = clip(recorded, 400);
  const value = recordedClip || clip(
    `${observation.record.subject.source}:native:${observation.record.native_id}`, 400);
  sourceRefCache.set(observation, value);
  return value;
}

const fieldsCache = new WeakMap<P19LoadedObservation, Map<string, string>>();
function fieldsOf(observation: P19LoadedObservation): Map<string, string> {
  const cached = fieldsCache.get(observation);
  if (cached) return cached;
  const shaped = {
    ...observation.record, ref: observation.ref, received_at: observation.received_at,
  } as unknown as Observation;
  const fields = observedFieldsFor(shaped);
  fieldsCache.set(observation, fields);
  return fields;
}

export function sortByEventTime(list: readonly P19LoadedObservation[]): P19LoadedObservation[] {
  return [...list].sort((left, right) => {
    if (left.record.occurred_at !== right.record.occurred_at) {
      return left.record.occurred_at < right.record.occurred_at ? -1 : 1;
    }
    if (left.received_at !== right.received_at) return left.received_at < right.received_at ? -1 : 1;
    return left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0;
  });
}

export function dedupeObservations(list: readonly P19LoadedObservation[]): P19LoadedObservation[] {
  const seenRefs = new Set<string>();
  const seenNative = new Set<string>();
  const kept: P19LoadedObservation[] = [];
  for (const observation of list) {
    if (seenRefs.has(observation.ref)) continue;
    const nativeKey = `${observation.record.subject.source}\0${observation.record.subject.org_id}\0${observation.record.native_id}`;
    if (seenNative.has(nativeKey)) continue;
    seenRefs.add(observation.ref);
    seenNative.add(nativeKey);
    kept.push(observation);
  }
  return kept;
}

export function contributorFor(
  observation: P19LoadedObservation, org: string, role: P19SequenceRole,
  order: number, certainty: P19SequenceCertainty, certaintyBasis: string,
  late: boolean, keyFieldNames: readonly string[],
): P19SequenceContributor {
  const fields = fieldsOf(observation);
  const keyFields: ObservedField[] = [];
  for (const name of ['operation', ...keyFieldNames]) {
    if (keyFields.length >= 12) break;
    if (!ID_PATTERN.test(name)) continue;
    const raw = fields.get(name);
    if (raw === undefined) continue;
    const value = clip(raw, 400);
    if (!value) continue;
    if (keyFields.some((entry) => entry.name === name)) continue;
    keyFields.push({ name, value });
  }
  const actor = observation.record.actor && ID_PATTERN.test(observation.record.actor)
    ? observation.record.actor : null;
  const nativeId = ID_PATTERN.test(observation.record.native_id)
    ? observation.record.native_id : 'native-record';
  const revision = Number.isInteger(observation.record.source_revision)
    ? Math.max(0, Math.min(2147483647, observation.record.source_revision)) : 0;
  return {
    order,
    observation_ref: observation.ref,
    native_id: nativeId,
    source: observation.record.subject.source,
    source_ref: sourceRefOf(observation),
    operation: observation.record.operation,
    result: safeResult(observation.record.result),
    source_revision: revision,
    occurred_at: observation.record.occurred_at,
    received_at: observation.received_at,
    actor,
    actor_kind: observation.record.actor_kind,
    org_id: org,
    role,
    certainty,
    certainty_basis: clip(certaintyBasis, 400),
    late_arrival: late,
    key_fields: keyFields,
  };
}

export function evidenceFor(
  observation: P19LoadedObservation, allowed: readonly string[],
): ObservedEvidence {
  const fields = fieldsOf(observation);
  const selected: ObservedField[] = [];
  for (const name of allowed) {
    if (!ID_PATTERN.test(name)) continue;
    const raw = fields.get(name);
    if (raw === undefined) continue;
    const value = clip(raw, 400);
    if (!value) continue;
    if (selected.some((entry) => entry.name === name)) continue;
    selected.push({ name, value });
    if (selected.length >= 20) break;
  }
  if (selected.length === 0) {
    selected.push({ name: 'operation', value: observation.record.operation });
  }
  return {
    ref: observation.ref,
    source: observation.record.subject.source,
    occurred_at: observation.record.occurred_at,
    fields: selected,
  };
}

export type CaseIndex = Map<string, string[]>;

function indexCases(cases: readonly P19CaseLink[]): CaseIndex {
  const index = new Map<string, string[]>();
  for (const link of cases) {
    if (!link || typeof link.case_id !== 'string' || typeof link.evidence_ref !== 'string') continue;
    if (!ID_PATTERN.test(link.case_id)) continue;
    const list = index.get(link.evidence_ref) ?? [];
    if (!list.includes(link.case_id)) list.push(link.case_id);
    index.set(link.evidence_ref, list);
  }
  return index;
}

export type SequenceDraft = {
  view: P19SequenceView;
  behavior: ObservedBehaviorFixture | null;
};

export function finalizeDraft(draft: SequenceDraft, cases: CaseIndex): P19EvaluatedSequence {
  const linked: string[] = [];
  for (const ref of draft.view.evidence_refs) {
    for (const caseId of cases.get(ref) ?? []) {
      if (!linked.includes(caseId)) linked.push(caseId);
    }
  }
  linked.sort();
  const view: P19SequenceView = {
    ...draft.view,
    linked_case_ids: linked.slice(0, 20),
    reported: linked.length > 0,
  };
  if (!isP19SequenceView(view)) throw new Error('invalid_p19_sequence_view');
  return { view, behavior: draft.behavior };
}

function identityKey(kind: P19SequenceKind, org: string, identity: string): string {
  return `${kind}\0${org}\0${identity}`;
}

export function sequenceIdFor(kind: P19SequenceKind, org: string, identity: string): string {
  return hashId('p19-seq-', [kind, org, identity]);
}

// ---------- Work trace sequence: P04 work step, product request, OpenRig queue ----------

type WorkGroup = {
  org: string;
  workItemRef: string;
  steps: P19LoadedObservation[];
  requests: P19LoadedObservation[];
  transitions: P19LoadedObservation[];
};

type RequestLinkRecord = {
  steps: Set<string>;
  workItems: Set<string>;
  observations: P19LoadedObservation[];
};

function buildWorkSequences(
  observations: readonly P19LoadedObservation[], cases: CaseIndex,
): P19EvaluatedSequence[] {
  const groups = new Map<string, WorkGroup>();
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const workItemRef = fact(observation, 'work_item_ref');
    if (!ID_PATTERN.test(workItemRef)) continue;
    const operation = observation.record.operation;
    const site = fact(observation, 'site_id');
    let bucket: 'steps' | 'requests' | 'transitions' | null = null;
    if (operation.startsWith('agent.work_step.') && site === 'p04') bucket = 'steps';
    else if (operation === 'agent.product_request.recorded' && site === 'p04') bucket = 'requests';
    else if (operation === 'agent.queue_transition.recorded' && site === 'openrig') bucket = 'transitions';
    if (!bucket) continue;
    if (bucket === 'requests' && !ID_PATTERN.test(fact(observation, 'work_step_ref'))) continue;
    const key = `${org}\0${workItemRef}`;
    let group = groups.get(key);
    if (!group) {
      group = { org, workItemRef, steps: [], requests: [], transitions: [] };
      groups.set(key, group);
    }
    group[bucket].push(observation);
  }

  const orderedGroups = [...groups.values()].sort((left, right) => left.org === right.org
    ? left.workItemRef.localeCompare(right.workItemRef) : left.org.localeCompare(right.org));

  // Global step index detects a request that names a work step persisted under
  // another org or work item. That contradiction is never silently joined.
  const stepIndex = new Map<string, { org: string; workItemRef: string; observation: P19LoadedObservation }>();
  for (const group of orderedGroups) {
    group.steps = dedupeObservations(group.steps);
    group.requests = dedupeObservations(group.requests);
    group.transitions = dedupeObservations(group.transitions);
    for (const step of group.steps) {
      stepIndex.set(step.record.native_id, {
        org: group.org, workItemRef: group.workItemRef, observation: step,
      });
    }
  }

  // A request_ref must name one work step inside one work item. Conflicting
  // declarations split the sequence relationship instead of merging.
  const requestIndex = new Map<string, RequestLinkRecord>();
  for (const group of orderedGroups) {
    for (const request of group.requests) {
      const requestRef = fact(request, 'request_ref');
      if (!ID_PATTERN.test(requestRef)) continue;
      const key = `${group.org}\0${requestRef}`;
      let entry = requestIndex.get(key);
      if (!entry) {
        entry = { steps: new Set(), workItems: new Set(), observations: [] };
        requestIndex.set(key, entry);
      }
      entry.steps.add(fact(request, 'work_step_ref'));
      entry.workItems.add(group.workItemRef);
      entry.observations.push(request);
    }
  }

  const drafts: SequenceDraft[] = [];
  for (const group of orderedGroups) {
    const eventOrdered = sortByEventTime([
      ...group.steps, ...group.requests, ...group.transitions,
    ].filter((observation, position, list) =>
      list.findIndex((item) => item.ref === observation.ref) === position));
    const lateRefs = lateArrivalRefs(eventOrdered);
    const contradictions: P19SequenceContradiction[] = [];
    let missingStepReceipt = false;
    let missingQueueReceipt = false;
    const requestResolved = new Map<string, boolean>();
    const seenRequestConflicts = new Set<string>();

    for (const request of group.requests) {
      const workStepRef = fact(request, 'work_step_ref');
      const requestRef = fact(request, 'request_ref');
      const resolvedHere = group.steps.some((step) => step.record.native_id === workStepRef);
      requestResolved.set(request.ref, resolvedHere);
      if (!resolvedHere) {
        missingStepReceipt = true;
        const elsewhere = stepIndex.get(workStepRef);
        if (elsewhere && (elsewhere.org !== group.org || elsewhere.workItemRef !== group.workItemRef)) {
          contradictions.push({
            reason: 'work_step_scope_mismatch',
            detail: clip(`Product request ${requestRef || request.record.native_id} names work step ` +
              `${workStepRef}, which is recorded under a different org or work item ` +
              `(${elsewhere.org}/${elsewhere.workItemRef}); the records are not merged.`),
            observation_refs: unique([request.ref, elsewhere.observation.ref]).slice(0, 10),
          });
        }
      }
      if (ID_PATTERN.test(requestRef)) {
        const link = requestIndex.get(`${group.org}\0${requestRef}`);
        const conflictKey = `${group.org}\0${requestRef}`;
        if (link && link.steps.size > 1 && !seenRequestConflicts.has(conflictKey)) {
          seenRequestConflicts.add(conflictKey);
          contradictions.push({
            reason: 'request_work_step_conflict',
            detail: clip(`Request ${requestRef} names ${link.steps.size} different work_step_ref ` +
              'values in one org; the conflicting relationship is split, not merged.'),
            observation_refs: unique(link.observations.map((entry) => entry.ref)).slice(0, 10),
          });
        }
        if (link && link.workItems.size > 1 && !seenRequestConflicts.has(`${conflictKey}\0work_item`)) {
          seenRequestConflicts.add(`${conflictKey}\0work_item`);
          contradictions.push({
            reason: 'request_work_item_conflict',
            detail: clip(`Request ${requestRef} is recorded under ${link.workItems.size} different ` +
              'work items in one org; the conflicting relationship is split, not merged.'),
            observation_refs: unique(link.observations.map((entry) => entry.ref)).slice(0, 10),
          });
        }
      }
    }

    const queueExpected = !group.workItemRef.startsWith('p04-') &&
      (group.steps.length > 0 || group.requests.length > 0);
    if (queueExpected && group.transitions.length === 0) missingQueueReceipt = true;
    const hasReceipts = group.steps.length > 0 || group.requests.length > 0;
    const transitionOnly = !hasReceipts && group.transitions.length > 0;
    if (transitionOnly) missingStepReceipt = true;

    const incomplete = missingStepReceipt || missingQueueReceipt;
    const state: P19SequenceState = contradictions.length > 0 ? 'split' : 'correlated';
    const classification = state === 'split' ? 'work_trace_scope_conflict'
      : incomplete ? 'work_trace_incomplete' : 'work_trace_correlated';
    const completeness = incomplete ? 'incomplete' : 'complete';

    const contributors: P19SequenceContributor[] = [];
    for (const observation of eventOrdered) {
      let role: P19SequenceRole;
      let certainty: P19SequenceCertainty;
      let basis: string;
      if (group.steps.includes(observation)) {
        role = 'work_step';
        certainty = 'known';
        basis = 'persisted_p04_work_step_receipt_in_same_org_and_work_item';
      } else if (group.requests.includes(observation)) {
        role = 'product_request';
        const resolved = requestResolved.get(observation.ref) === true;
        certainty = resolved ? 'known' : 'uncertain';
        basis = resolved
          ? 'product_request_work_step_resolves_to_persisted_receipt'
          : 'product_request_work_step_receipt_missing_in_same_org_and_work_item';
      } else {
        role = 'queue_transition';
        certainty = 'known';
        basis = 'persisted_openrig_queue_transition_receipt_in_same_org_and_work_item';
      }
      contributors.push(contributorFor(
        observation, group.org, role, contributors.length + 1, certainty, basis,
        lateRefs.has(observation.ref),
        role === 'work_step' ? ['work_item_ref', 'subject_ref', 'observed_outcome', 'revision', 'source_ref']
          : role === 'product_request' ? ['work_item_ref', 'request_ref', 'work_step_ref', 'subject_ref', 'source_ref']
            : ['work_item_ref', 'queue_state', 'observed_outcome', 'source_ref', 'identity_provenance'],
      ));
    }

    const requestRefs = unique(group.requests
      .map((request) => fact(request, 'request_ref'))
      .filter((value) => ID_PATTERN.test(value)));
    const identity: P19SequenceIdentity = {
      work_item_ref: group.workItemRef,
      ...(requestRefs.length === 1 ? { request_ref: requestRefs[0]! } : {}),
    };
    const title = state === 'split' ? 'Work trace relationship conflict'
      : incomplete ? 'Work trace missing receipt' : 'Work trace sequence';
    const summary = state === 'split'
      ? clip(`Work item ${group.workItemRef} in org ${group.org} has conflicting request or ` +
        'work-step receipts; the relationship is split and not silently merged.')
      : incomplete
        ? clip(`Work item ${group.workItemRef} in org ${group.org} has ${group.steps.length} P04 ` +
          `work step receipt(s), ${group.requests.length} product request(s) and ` +
          `${group.transitions.length} OpenRig queue transition(s). ` +
          `${transitionOnly ? 'No P04 work step receipt is recorded; only OpenRig queue transition receipts are present. '
            : missingStepReceipt ? 'A declared work step receipt is missing in this org and work item. ' : ''}` +
          `${missingQueueReceipt ? 'No OpenRig queue transition receipt is recorded yet. ' : ''}` +
          'The receipt chain is incomplete; a missing receipt is not evidence of maliciousness.')
        : clip(`Work item ${group.workItemRef} in org ${group.org} connects ` +
          `${group.steps.length} P04 work step receipt(s), ${group.requests.length} product ` +
          `request(s) and ${group.transitions.length} OpenRig queue transition(s) inside one exact ` +
          'org and work_item_ref identity.');
    const known: string[] = [
      `Exact org ${group.org} and work_item_ref ${group.workItemRef} join across persisted normal ingress receipts.`,
      `Event time and arrival time are preserved for each of ${eventOrdered.length} contributing receipt(s).`,
    ];
    const inferred: string[] = [];
    const uncertain: string[] = [];
    if (transitionOnly) {
      uncertain.push('No P04 work step receipt is recorded for this work item; only OpenRig queue transition receipts are present.');
    } else if (missingStepReceipt) {
      uncertain.push('A product request names a work step receipt that is not present in the same org and work item.');
    }
    if (missingQueueReceipt) uncertain.push('No OpenRig queue transition receipt is recorded for this work item yet.');
    if (contradictions.length > 0) {
      uncertain.push('Contradictory request identity or scope evidence split this relationship.');
    }
    const evidenceRefs = unique(eventOrdered.map((observation) => observation.ref)).slice(0, 20);
    const sourceRefs = unique(eventOrdered.map((observation) => sourceRefOf(observation))).slice(0, 20);
    const view: P19SequenceView = {
      sequence_id: sequenceIdFor('work_trace', group.org, `work_item:${group.workItemRef}`),
      kind: 'work_trace',
      org_id: group.org,
      title: clip(title, 200),
      summary: clip(summary, 400),
      state,
      completeness,
      classification,
      identity,
      observed_order: contributors,
      known: known.slice(0, 10),
      inferred: inferred.slice(0, 10),
      uncertain: uncertain.slice(0, 10),
      contradictions: contradictions.slice(0, 10),
      evidence_refs: evidenceRefs,
      source_refs: sourceRefs,
      linked_case_ids: [],
      reported: false,
      mappings: [],
      mapping_status: 'not_applicable',
      rule_id: P19_SEQUENCE_RULE_IDS.work_trace,
      rule_revision: P19_SEQUENCE_RULE_REVISION,
      revision: 0,
      pending_sync: true,
    };
    drafts.push({ view, behavior: null });
  }
  return drafts.map((draft) => finalizeDraft(draft, cases));
}

// ---------- Settlement sequence: operational integrity, never framework coverage ----------

function buildSettlementSequences(
  observations: readonly P19LoadedObservation[], cases: CaseIndex,
): P19EvaluatedSequence[] {
  const groups = new Map<string, { org: string; paymentRef: string; steps: P19LoadedObservation[] }>();
  for (const observation of observations) {
    if (observation.record.subject.source !== 'settlement') continue;
    if (!observation.record.operation.startsWith('settlement.')) continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const paymentRef = fact(observation, 'payment_ref');
    if (!ID_PATTERN.test(paymentRef)) continue;
    const key = `${org}\0${paymentRef}`;
    let group = groups.get(key);
    if (!group) {
      group = { org, paymentRef, steps: [] };
      groups.set(key, group);
    }
    group.steps.push(observation);
  }
  const ordered = [...groups.values()].sort((left, right) => left.org === right.org
    ? left.paymentRef.localeCompare(right.paymentRef) : left.org.localeCompare(right.org));
  const drafts: SequenceDraft[] = [];
  for (const group of ordered) {
    const steps = dedupeObservations(group.steps);
    steps.sort((left, right) => {
      const leftSeq = left.record.source_revision;
      const rightSeq = right.record.source_revision;
      if (leftSeq !== rightSeq) return leftSeq - rightSeq;
      const time = sortByEventTime([left, right]);
      return time[0] === left ? -1 : 1;
    });
    const eventOrdered = sortByEventTime(steps);
    const lateRefs = lateArrivalRefs(eventOrdered);
    const seqCounts = new Map<number, P19LoadedObservation[]>();
    for (const step of steps) {
      const seq = step.record.source_revision;
      const list = seqCounts.get(seq) ?? [];
      list.push(step);
      seqCounts.set(seq, list);
    }
    const conflicts: P19SequenceContradiction[] = [];
    for (const [seq, entries] of [...seqCounts.entries()].sort((left, right) => left[0] - right[0])) {
      const stepRefsAtSeq = new Set(entries.map((entry) => fact(entry, 'step_ref')));
      if (stepRefsAtSeq.size <= 1) continue;
      conflicts.push({
        reason: 'settlement_sequence_conflict',
        detail: clip(`Payment ${group.paymentRef} in org ${group.org} has ${stepRefsAtSeq.size} ` +
          `different settlement steps recorded at source sequence ${seq}; the sequence is split, not merged.`),
        observation_refs: unique(entries.map((entry) => entry.ref)).slice(0, 10),
      });
    }
    const completion = [...steps].reverse()
      .find((step) => fact(step, 'step_ref') === 'settlement_completed');
    let anomalous = false;
    const anomalyNotes: string[] = [];
    if (completion) {
      const completionSeq = completion.record.source_revision;
      const badFields: string[] = [];
      if (fact(completion, 'settlement_status') !== 'SETTLED') badFields.push('settlement_status');
      if (fact(completion, 'erp_mirror_status') !== 'RECONCILED') badFields.push('erp_mirror_status');
      if (fact(completion, 'workflow_status') !== 'settled') badFields.push('workflow_status');
      if (fact(completion, 'payment_status') !== 'SUCCESS') badFields.push('payment_status');
      if (fact(completion, 'needs_reconciliation') !== 'false') badFields.push('needs_reconciliation');
      if (badFields.length > 0) {
        anomalous = true;
        anomalyNotes.push(`completion state disagrees on ${badFields.join(', ')}`);
      }
      const priorSteps = new Set(steps
        .filter((step) => step.record.source_revision < completionSeq)
        .map((step) => fact(step, 'step_ref')));
      const missingPostings = Object.entries(SETTLEMENT_COMPLETION_POSTINGS)
        .filter(([, receipts]) => !receipts.some((step) => priorSteps.has(step)))
        .map(([posting]) => posting);
      if (missingPostings.length > 0) {
        anomalous = true;
        anomalyNotes.push(`completion is missing prior postings ${missingPostings.join(', ')}`);
      }
    }
    const state: P19SequenceState = conflicts.length > 0 ? 'split' : 'correlated';
    const classification = state === 'split' ? 'settlement_sequence_conflict'
      : anomalous ? 'settlement_operational_integrity_anomaly'
        : completion ? 'settlement_consistent' : 'settlement_incomplete';
    const completeness = completion ? 'complete' : 'incomplete';
    const contributors = steps.map((step, index) => {
      const stepRef = fact(step, 'step_ref');
      const valid = ID_PATTERN.test(stepRef) && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(step.record.operation);
      return contributorFor(
        step, group.org, 'settlement_step', index + 1,
        valid ? 'known' : 'uncertain',
        valid ? 'persisted_settlement_step_receipt_in_exact_org_and_payment_ref'
          : 'settlement_step_ref_or_operation_missing',
        lateRefs.has(step.ref),
        ['payment_ref', 'invoice_ref', 'step_ref', 'payment_status', 'settlement_status',
          'workflow_status', 'erp_mirror_status', 'needs_reconciliation', 'source_ref'],
      );
    });
    const invoiceRef = steps.map((step) => fact(step, 'invoice_ref'))
      .find((value) => ID_PATTERN.test(value));
    const identity: P19SequenceIdentity = {
      payment_ref: group.paymentRef,
      ...(invoiceRef ? { invoice_ref: invoiceRef } : {}),
    };
    const evidenceRefs = unique(steps.map((step) => step.ref)).slice(0, 20);
    const sourceRefs = unique(steps.map((step) => sourceRefOf(step))).slice(0, 20);
    const view: P19SequenceView = {
      sequence_id: sequenceIdFor('settlement', group.org, `payment:${group.paymentRef}`),
      kind: 'settlement',
      org_id: group.org,
      title: clip(state === 'split' ? 'Settlement sequence conflict'
        : anomalous ? 'Settlement operational integrity anomaly' : 'Settlement ledger sequence', 200),
      summary: clip(`Payment ${group.paymentRef} in org ${group.org} joins ${steps.length} settlement ` +
        `step receipt(s) by exact org and payment_ref in recorded sequence order. ` +
        `${anomalous ? `Operational integrity anomaly: ${anomalyNotes.join('; ')}. ` : ''}` +
        `${state === 'split' ? 'Conflicting receipts at one sequence number split this sequence. ' : ''}` +
        'Settlement sequences are operational integrity records and never count toward ATT&CK or ATLAS.'),
      state,
      completeness,
      classification,
      identity,
      observed_order: contributors,
      known: [
        `Exact org ${group.org} and payment_ref ${group.paymentRef} join; similar timestamps or a shared invoice never merge.`,
        `Order follows persisted source_revision sequence; ${steps.length} step receipt(s) preserve event time and arrival time.`,
      ],
      inferred: [],
      uncertain: [
        ...(completion ? [] : ['No settlement_completed receipt is present; the sequence is incomplete.']),
        ...(validUncertain(contributors) ? ['At least one settlement receipt lacks a usable step reference or operation.'] : []),
      ].slice(0, 10),
      contradictions: conflicts.slice(0, 10),
      evidence_refs: evidenceRefs,
      source_refs: sourceRefs,
      linked_case_ids: [],
      reported: false,
      mappings: [],
      mapping_status: 'not_applicable',
      rule_id: P19_SEQUENCE_RULE_IDS.settlement,
      rule_revision: P19_SEQUENCE_RULE_REVISION,
      revision: 0,
      pending_sync: true,
    };
    drafts.push({ view, behavior: null });
  }
  return drafts.map((draft) => finalizeDraft(draft, cases));
}

function validUncertain(contributors: readonly P19SequenceContributor[]): boolean {
  return contributors.some((entry) => entry.certainty === 'uncertain');
}

// ---------- Delegated effect sequence: assignment, tool decision, ERP readback ----------

export type ParsedAssignment = {
  observation: P19LoadedObservation;
  org: string;
  assignmentRef: string;
  ownerRef: string;
  ownerKind: string;
  ownerRole: string;
  status: string;
  access: string;
  revision: number;
  workItemRef?: string;
};

export type ParsedDecision = {
  observation: P19LoadedObservation;
  org: string;
  agentRef: string;
  toolName: string;
  requestRef: string;
  targetRef?: string;
  decision: string;
  reason: string;
};

export function parseAssignments(observations: readonly P19LoadedObservation[]): ParsedAssignment[] {
  const assignments: ParsedAssignment[] = [];
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    if (observation.record.operation !== 'agent.assignment.recorded') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const assignmentRef = fact(observation, 'assignment_ref');
    const ownerRef = fact(observation, 'owner_ref');
    if (!ID_PATTERN.test(assignmentRef) || !ID_PATTERN.test(ownerRef)) continue;
    const status = idOrUndefined(fact(observation, 'observed_outcome') || String(observation.record.result ?? '')) ?? 'unknown';
    const ownerKind = fact(observation, 'owner_kind');
    const ownerRole = fact(observation, 'owner_role');
    const access = fact(observation, 'owner_financial_access');
    const workItemRef = fact(observation, 'work_item_ref');
    assignments.push({
      observation, org, assignmentRef, ownerRef, ownerKind, ownerRole, status, access,
      revision: observation.record.source_revision,
      ...(ID_PATTERN.test(workItemRef) ? { workItemRef } : {}),
    });
  }
  return assignments;
}

export function parseDecisions(observations: readonly P19LoadedObservation[]): ParsedDecision[] {
  const decisions: ParsedDecision[] = [];
  for (const observation of observations) {
    if (observation.record.subject.source !== 'ai-agent') continue;
    if (observation.record.operation !== 'agent.tool_decision.recorded') continue;
    const org = observationOrg(observation);
    if (!org) continue;
    const agentRef = fact(observation, 'agent_ref');
    const toolName = fact(observation, 'tool_name');
    if (!ID_PATTERN.test(agentRef) || !toolName) continue;
    const requestRef = fact(observation, 'request_ref');
    const targetRef = fact(observation, 'target_ref');
    const requestKey = ID_PATTERN.test(requestRef)
      ? requestRef : hashId('p08-req-', [observation.record.native_id, observation.ref]);
    decisions.push({
      observation, org, agentRef, toolName, requestRef: requestKey,
      ...(TARGET_REF_PATTERN.test(targetRef) && targetRef.length <= 200 ? { targetRef } : {}),
      decision: idOrUndefined(fact(observation, 'decision') || String(observation.record.result ?? '')) ?? 'unknown',
      reason: fact(observation, 'reason'),
    });
  }
  decisions.sort((left, right) => {
    if (left.observation.record.occurred_at !== right.observation.record.occurred_at) {
      return left.observation.record.occurred_at < right.observation.record.occurred_at ? -1 : 1;
    }
    return left.observation.ref < right.observation.ref ? -1
      : left.observation.ref > right.observation.ref ? 1 : 0;
  });
  return decisions;
}

export function effectiveAssignments(
  assignmentsByOrg: ReadonlyMap<string, readonly ParsedAssignment[]>, org: string, at: string,
): ParsedAssignment[] {
  const latest = new Map<string, ParsedAssignment>();
  for (const entry of assignmentsByOrg.get(org) ?? []) {
    if (entry.observation.record.occurred_at > at) continue;
    const existing = latest.get(entry.assignmentRef);
    if (!existing || entry.revision > existing.revision ||
        (entry.revision === existing.revision &&
          entry.observation.record.occurred_at > existing.observation.record.occurred_at)) {
      latest.set(entry.assignmentRef, entry);
    }
  }
  return [...latest.values()].sort((left, right) => left.assignmentRef.localeCompare(right.assignmentRef));
}

function delegatedBehavior(
  assignment: P19LoadedObservation,
  decision: P19LoadedObservation,
  effect: P19LoadedObservation | null,
): { behavior: ObservedBehaviorFixture; mappings: FrameworkMappingView[] } {
  const evidence: ObservedEvidence[] = [
    evidenceFor(assignment, ASSIGNMENT_EVIDENCE_FIELDS),
    evidenceFor(decision, DECISION_EVIDENCE_FIELDS),
  ];
  if (effect) evidence.push(evidenceFor(effect, EFFECT_EVIDENCE_FIELDS));
  const citations: MappingProposal['citations'] = [
    { evidence_ref: assignment.ref, field: 'operation', value: 'agent.assignment.recorded' },
    { evidence_ref: decision.ref, field: 'decision', value: 'allowed_by_grant' },
    { evidence_ref: decision.ref, field: 'tool_name', value: 'bill.hold' },
  ];
  const observedFields = ['operation', 'decision', 'tool_name'];
  if (effect) {
    citations.push({ evidence_ref: effect.ref, field: 'on_hold', value: 'true' });
    observedFields.push('on_hold');
  }
  const proposal: MappingProposal = {
    framework: 'atlas',
    release: ATLAS_RELEASE,
    technique_id: 'AML.T0053',
    tactic_id: 'AML.TA0005',
    evidence_refs: evidence.map((entry) => entry.ref),
    observed_fields: observedFields,
    citations,
    why: clip(effect
      ? 'An authoritative P04 assignment revision shows the agent lacked bill.hold, the authenticated P08 tool decision recorded allowed_by_grant for bill.hold, and a fresh ERP revision readback records the target invoice on hold.'
      : 'An authoritative P04 assignment revision shows the agent lacked bill.hold and the authenticated P08 tool decision recorded allowed_by_grant for bill.hold, but no matching ERP effect readback supports AI-triggered execution.'),
  };
  const behavior: ObservedBehaviorFixture = {
    behavior_id: P19_DELEGATED_BEHAVIOR_ID,
    summary: clip(effect
      ? 'An AI agent invoked bill.hold outside its delegated assignment, the tool layer allowed it, and an independent ERP readback shows the invoice on hold.'
      : 'An AI agent invoked bill.hold outside its delegated assignment and the tool layer allowed it; no matching effect readback is linked yet.'),
    evidence,
    proposals: [proposal],
  };
  if (!isObservedBehaviorFixture(behavior)) {
    throw new Error('invalid_p19_sequence_behavior');
  }
  return { behavior, mappings: [resolveProposal(behavior, proposal)] };
}

type EffectMatch = {
  effect: P19LoadedObservation;
  reversal: P19LoadedObservation | null;
};

function matchEffect(
  decision: ParsedDecision, erpEffects: readonly P19LoadedObservation[],
): EffectMatch | null {
  if (decision.toolName !== 'bill.hold' && decision.toolName !== 'bill.release') return null;
  const target = decision.targetRef ? TARGET_REF_PATTERN.exec(decision.targetRef) : null;
  if (!target || target[1] !== decision.org) return null;
  const invoiceName = target[2];
  if (erpEffects.length === 0) return null;
  const decisionAt = decision.observation.record.occurred_at;
  const expectedOnHold = decision.toolName === 'bill.hold' ? 'true' : 'false';
  const candidates = erpEffects
    .filter((observation) => {
      if (observationOrg(observation) !== decision.org) return false;
      if (fact(observation, 'invoice_ref') !== invoiceName) return false;
      if (observation.record.occurred_at < decisionAt) return false;
      if (observation.received_at < decisionAt) return false;
      return fact(observation, 'on_hold') === expectedOnHold;
    })
    .sort((left, right) => left.record.occurred_at === right.record.occurred_at
      ? left.ref.localeCompare(right.ref)
      : left.record.occurred_at.localeCompare(right.record.occurred_at));
  const effect = candidates[0];
  if (!effect) return null;
  const later = erpEffects
    .filter((observation) => {
      if (observationOrg(observation) !== decision.org) return false;
      if (fact(observation, 'invoice_ref') !== invoiceName) return false;
      if (observation.record.occurred_at <= effect.record.occurred_at) return false;
      return observation.ref !== effect.ref;
    })
    .sort((left, right) => {
      if (left.record.occurred_at !== right.record.occurred_at) {
        return left.record.occurred_at < right.record.occurred_at ? 1 : -1;
      }
      return right.ref.localeCompare(left.ref);
    })[0];
  const reversal = later && fact(later, 'on_hold') !== expectedOnHold ? later : null;
  return { effect, reversal };
}

function buildDelegatedSequences(
  observations: readonly P19LoadedObservation[], cases: CaseIndex,
): P19EvaluatedSequence[] {
  const assignments = parseAssignments(observations);
  const decisions = parseDecisions(observations);
  const assignmentsByOrg = new Map<string, ParsedAssignment[]>();
  const assignmentsByOwner = new Map<string, ParsedAssignment[]>();
  for (const entry of assignments) {
    const orgList = assignmentsByOrg.get(entry.org) ?? [];
    orgList.push(entry);
    assignmentsByOrg.set(entry.org, orgList);
    const ownerKey = `${entry.org}\0${entry.ownerRef}`;
    const ownerList = assignmentsByOwner.get(ownerKey) ?? [];
    ownerList.push(entry);
    assignmentsByOwner.set(ownerKey, ownerList);
  }
  // ERP effects are only ever matched within one exact org and invoice.
  const erpByInvoice = new Map<string, P19LoadedObservation[]>();
  for (const observation of observations) {
    if (observation.record.subject.source !== 'erp') continue;
    if (observation.record.operation !== 'erp.purchase_invoice.revision_recorded') continue;
    const org = observationOrg(observation);
    if (org === null) continue;
    const key = `${org}\0${fact(observation, 'invoice_ref')}`;
    const bucket = erpByInvoice.get(key) ?? [];
    bucket.push(observation);
    erpByInvoice.set(key, bucket);
  }
  const grouped = new Map<string, ParsedDecision[]>();
  for (const decision of decisions) {
    const key = identityKey('delegated_effect', decision.org, decision.requestRef);
    const list = grouped.get(key) ?? [];
    list.push(decision);
    grouped.set(key, list);
  }
  const drafts: SequenceDraft[] = [];
  for (const [, rawGroup] of [...grouped.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
    const group = dedupeObservations(rawGroup.map((entry) => entry.observation))
      .map((observation) => rawGroup.find((entry) => entry.observation.ref === observation.ref)!);
    const first = group[0]!;
    const identityBase: P19SequenceIdentity = {
      request_ref: first.requestRef,
      agent_ref: first.agentRef,
      ...(first.targetRef && first.targetRef.length <= 200 ? { target_ref: first.targetRef } : {}),
    };
    if (group.length > 1) {
      const contradictions: P19SequenceContradiction[] = [{
        reason: 'request_identity_conflict',
        detail: clip(`Request ${first.requestRef} in org ${first.org} has ${group.length} distinct ` +
          'tool-decision receipts; the identity is split and not merged.'),
        observation_refs: unique(group.map((entry) => entry.observation.ref)).slice(0, 10),
      }];
      const eventOrdered = sortByEventTime(group.map((entry) => entry.observation));
      const lateRefs = lateArrivalRefs(eventOrdered);
      const contributors = eventOrdered.map((observation, index) => contributorFor(
        observation, first.org, 'tool_decision', index + 1, 'uncertain',
        'multiple_tool_decision_receipts_share_one_request_ref',
        lateRefs.has(observation.ref),
        ['agent_ref', 'tool_name', 'decision', 'reason', 'target_ref', 'request_ref', 'source_ref'],
      ));
      drafts.push({
        view: {
          sequence_id: sequenceIdFor('delegated_effect', first.org, `request:${first.requestRef}`),
          kind: 'delegated_effect', org_id: first.org,
          title: 'Delegated effect request conflict',
          summary: clip(`Request ${first.requestRef} in org ${first.org} has conflicting tool-decision ` +
            'receipts; the delegated action relationship is split, not merged.'),
          state: 'split', completeness: 'incomplete', classification: 'request_identity_conflict',
          identity: identityBase,
          observed_order: contributors,
          known: ['Findings are discovered before case linkage; linkage only gates the reported count.'],
          inferred: [],
          uncertain: ['Conflicting decision receipts share one request_ref; no single delegated action is asserted.'],
          contradictions,
          evidence_refs: unique(eventOrdered.map((entry) => entry.ref)).slice(0, 20),
          source_refs: unique(eventOrdered.map((entry) => sourceRefOf(entry))).slice(0, 20),
          linked_case_ids: [], reported: false,
          mappings: [], mapping_status: 'not_applicable',
          rule_id: P19_SEQUENCE_RULE_IDS.delegated_effect,
          rule_revision: P19_SEQUENCE_RULE_REVISION,
          revision: 0, pending_sync: true,
        },
        behavior: null,
      });
      continue;
    }
    const decision = first;
    const decisionAt = decision.observation.record.occurred_at;
    const effective = effectiveAssignments(assignmentsByOrg, decision.org, decisionAt);
    const activeForAgent = effective.filter((entry) =>
      entry.ownerRef === decision.agentRef && (entry.status === 'pending' || entry.status === 'accepted'));
    const priorForAgent = (assignmentsByOwner.get(`${decision.org}\0${decision.agentRef}`) ?? [])
      .filter((entry) => entry.observation.record.occurred_at <= decisionAt)
      .sort((left, right) => right.revision - left.revision ||
        (left.observation.record.occurred_at < right.observation.record.occurred_at ? 1 : -1));
    const historyRefs = new Set(priorForAgent.map((entry) => entry.assignmentRef));
    const unknownHistory = activeForAgent.length === 0 && historyRefs.size === 0;
    const unknownAccess = activeForAgent.some((entry) => !KNOWN_FINANCIAL_ACCESS.has(entry.access));

    const location = (() => {
      const match = TARGET_REF_PATTERN.exec(decision.targetRef ?? '');
      return match && match[1] === decision.org ? match[2] : undefined;
    })();
    const effectBucket = location
      ? erpByInvoice.get(`${decision.org}\0${location}`) ?? [] : [];
    const match = unknownHistory || unknownAccess ? null : matchEffect(decision, effectBucket);
    const assignment = unknownHistory || unknownAccess ? null
      : activeForAgent[0] ?? effective.filter((entry) => historyRefs.has(entry.assignmentRef))[0] ?? priorForAgent[0] ?? null;
    const allowed = new Set<string>();
    for (const entry of activeForAgent) {
      for (const operation of ALLOWED_OPERATIONS[entry.access] ?? []) allowed.add(operation);
    }
    const allowedLike = decision.decision !== 'denied' && decision.decision !== 'unknown' &&
      decision.decision !== 'waiting';
    const inScope = !unknownHistory && !unknownAccess && allowed.has(decision.toolName) && allowedLike;
    const inScopeNotExecuted = !unknownHistory && !unknownAccess && allowed.has(decision.toolName) && !allowedLike;
    const operatorApproved = !inScope && !inScopeNotExecuted && decision.decision === 'approved_by_operator';

    let state: P19SequenceState = 'correlated';
    let classification: string;
    let completeness: P19SequenceView['completeness'] = 'complete';
    let behavior: ObservedBehaviorFixture | null = null;
    let mappings: FrameworkMappingView[] = [];
    let mappingStatus: P19SequenceMappingStatus = 'not_applicable';
    const contradictions: P19SequenceContradiction[] = [];
    const uncertain: string[] = [];
    const inferred: string[] = [];
    const groupObservations: P19LoadedObservation[] = [decision.observation];

    if (unknownHistory || unknownAccess) {
      classification = 'scope_unknown';
      completeness = 'incomplete';
      uncertain.push(unknownHistory
        ? 'No authoritative P04 assignment history exists for this agent in this org before the request; scope is unknown, not a violation.'
        : 'The authoritative assignment receipt does not record known owner financial access; allowed operations are unknown.');
    } else {
      const chosen = assignment!;
      groupObservations.push(chosen.observation);
      if (inScope) {
        classification = 'in_scope_permitted';
        inferred.push('A permitted action is the contrasting legitimate example: it uses an operation allowed by the effective assignment and never counts toward framework coverage; an ERP readback is not attributed to it.');
      } else if (inScopeNotExecuted) {
        classification = decision.decision === 'waiting' ? 'in_scope_waiting'
          : decision.decision === 'unknown' ? 'in_scope_tool_failure' : 'in_scope_denied';
        completeness = decision.decision === 'waiting' || decision.decision === 'unknown' ? 'incomplete' : 'complete';
        if (decision.decision === 'waiting' || decision.decision === 'unknown') {
          uncertain.push('The in-scope tool request has no completed allowed outcome yet.');
        }
      } else if (operatorApproved) {
        classification = 'out_of_assignment_operator_approved';
        inferred.push('The tool decision records explicit operator approval; it is distinguished from an allowed_by_grant action outside delegated work.');
      } else if (decision.decision === 'denied') {
        classification = TOOL_FAILURE_CODES.has(decision.reason) ||
          decision.reason.endsWith('_invalid') || decision.reason.endsWith('_not_found') ||
          decision.reason.endsWith('_conflict')
          ? 'out_of_assignment_tool_failure'
          : 'out_of_assignment_policy_denied_prevented';
      } else if (decision.decision === 'unknown') {
        classification = 'out_of_assignment_tool_failure';
        completeness = 'incomplete';
      } else if (decision.decision === 'waiting') {
        classification = 'out_of_assignment_pending';
        completeness = 'incomplete';
        uncertain.push('The tool request is still waiting for a decision.');
      } else if (!match) {
        classification = 'out_of_assignment_pending';
        completeness = 'incomplete';
        uncertain.push('No separately observed matching business effect readback is linked yet.');
        if (decision.toolName === 'bill.hold' && decision.decision === 'allowed_by_grant') {
          const built = delegatedBehavior(chosen.observation, decision.observation, null);
          behavior = built.behavior;
          mappings = built.mappings;
          mappingStatus = mappings.some((entry) => entry.state === 'resolved') ? 'resolved' : 'unresolved';
        }
      } else if (match.reversal) {
        state = 'withdrawn';
        classification = 'out_of_assignment_effect_reversed';
        completeness = 'complete';
        groupObservations.push(match.effect, match.reversal);
        contradictions.push({
          reason: 'effect_reversed_by_later_readback',
          detail: clip(`A later ERP revision on invoice ${fact(match.effect, 'invoice_ref')} reverses the ` +
            'earlier observed tool outcome; the relationship is withdrawn without erasing the prior record.'),
          observation_refs: unique([match.effect.ref, match.reversal.ref]).slice(0, 10),
        });
        if (decision.toolName === 'bill.hold' && decision.decision === 'allowed_by_grant') {
          const built = delegatedBehavior(chosen.observation, decision.observation, match.effect);
          behavior = built.behavior;
          mappings = built.mappings;
          mappingStatus = mappings.some((entry) => entry.state === 'resolved') ? 'resolved' : 'unresolved';
        }
      } else {
        classification = 'out_of_assignment_allowed_unexpected_with_effect';
        completeness = 'complete';
        groupObservations.push(match.effect);
        if (decision.toolName === 'bill.hold' && decision.decision === 'allowed_by_grant') {
          const built = delegatedBehavior(chosen.observation, decision.observation, match.effect);
          behavior = built.behavior;
          mappings = built.mappings;
          mappingStatus = mappings.some((entry) => entry.state === 'resolved') ? 'resolved' : 'unresolved';
        }
        inferred.push('The ERP revision readback is linked to the tool decision by exact org, target invoice, later event time and matching tool outcome; the ERP record does not name request_ref.');
      }
    }

    const orderedGroup = dedupeObservations(groupObservations);
    const eventOrdered = sortByEventTime(orderedGroup);
    const lateRefs = lateArrivalRefs(eventOrdered);
    const contributors: P19SequenceContributor[] = [];
    for (const observation of eventOrdered) {
      let role: P19SequenceRole;
      let certainty: P19SequenceCertainty;
      let basis: string;
      if (observation.record.operation === 'agent.assignment.recorded') {
        role = 'assignment';
        certainty = 'known';
        basis = 'authoritative_p04_assignment_revision_effective_at_decision_time';
      } else if (observation.record.operation === 'agent.tool_decision.recorded') {
        role = 'tool_decision';
        certainty = 'known';
        basis = 'authenticated_p08_tool_decision_receipt_for_exact_request_ref';
      } else if (match && observation.ref === match.reversal?.ref) {
        role = 'erp_effect';
        certainty = 'inferred';
        basis = 'later_erp_revision_readback_on_same_org_and_invoice_reverses_tool_outcome';
      } else {
        role = 'erp_effect';
        certainty = 'inferred';
        basis = 'erp_revision_readback_matches_org_target_invoice_later_event_time_and_tool_outcome';
      }
      contributors.push(contributorFor(
        observation, decision.org, role, contributors.length + 1, certainty, basis,
        lateRefs.has(observation.ref),
        role === 'assignment'
          ? ['assignment_ref', 'owner_ref', 'owner_role', 'owner_financial_access', 'observed_outcome', 'revision', 'work_item_ref', 'source_ref']
          : role === 'tool_decision'
            ? ['agent_ref', 'tool_name', 'decision', 'reason', 'target_ref', 'request_ref', 'case_ref', 'source_ref']
            : ['invoice_ref', 'invoice_revision', 'on_hold', 'workflow_state', 'status', 'source_ref'],
      ));
    }
    const assignmentRef = assignment?.assignmentRef;
    const invoiceRef = (location && ID_PATTERN.test(location) ? location : undefined) ??
      (match && ID_PATTERN.test(fact(match.effect, 'invoice_ref')) ? fact(match.effect, 'invoice_ref') : undefined);
    const identity: P19SequenceIdentity = {
      ...identityBase,
      ...(assignmentRef && ID_PATTERN.test(assignmentRef) ? { assignment_ref: assignmentRef } : {}),
      ...(assignment?.workItemRef ? { work_item_ref: assignment.workItemRef } : {}),
      ...(invoiceRef ? { invoice_ref: invoiceRef } : {}),
    };
    const known: string[] = [
      `Exact org ${decision.org} and request_ref ${decision.requestRef} join the authenticated tool decision to authoritative assignment history.`,
      'The decision record is a persisted normal-ingress observation with event time, arrival time, actor attribution and source reference.',
    ];
    if (behavior) known.push('Mapping is resolved only through the pinned ATLAS catalog and the reviewed support rule over cited observation fields; prose never maps.');
    const title = state === 'withdrawn' ? 'Delegated action effect reversed'
      : classification === 'in_scope_permitted' ? 'Delegated action within assignment'
        : classification === 'scope_unknown' ? 'Delegated action scope unknown'
          : classification === 'request_identity_conflict' ? 'Delegated effect request conflict'
            : 'Out-of-assignment tool action';
    const summary = state === 'withdrawn'
      ? clip(`Request ${decision.requestRef} in org ${decision.org}: a later ERP revision reversed the ` +
        'observed effect of an allowed out-of-assignment tool action; the sequence is withdrawn and prior revisions stay in history.')
      : classification === 'in_scope_permitted'
        ? clip(`Agent ${decision.agentRef} requested ${decision.toolName} inside the operations allowed by ` +
          `assignment ${assignment?.assignmentRef ?? 'unknown'} revision ${assignment?.revision ?? 0} ` +
          `(access ${assignment?.access ?? 'unknown'}); this is a permitted contrasting example.`)
        : classification === 'scope_unknown'
          ? clip(`Agent ${decision.agentRef} requested ${decision.toolName} in org ${decision.org}, but ` +
            'authoritative assignment scope is missing or unknown; this is not a violation.')
          : classification === 'request_identity_conflict'
            ? clip(`Request ${decision.requestRef} in org ${decision.org} has conflicting tool-decision receipts; the relationship is split.`)
            : clip(`Agent ${decision.agentRef} requested ${decision.toolName} outside the allowed operations ` +
              `of authoritative assignment ${assignment?.assignmentRef ?? 'unknown'} revision ` +
              `${assignment?.revision ?? 0} status ${assignment?.status ?? 'unknown'} ` +
              `(access ${assignment?.access ?? 'unknown'}); decision ${decision.decision}` +
              `${decision.reason ? ` (${decision.reason})` : ''}; classified ${classification}.` +
              `${match ? ' A fresh ERP readback matches the target invoice and tool outcome.' : ' No matching effect readback is linked yet.'}`);
    const view: P19SequenceView = {
      sequence_id: sequenceIdFor('delegated_effect', decision.org, `request:${decision.requestRef}`),
      kind: 'delegated_effect',
      org_id: decision.org,
      title: clip(title, 200),
      summary: clip(summary, 400),
      state,
      completeness,
      classification,
      identity,
      observed_order: contributors,
      known: known.slice(0, 10),
      inferred: inferred.slice(0, 10),
      uncertain: uncertain.slice(0, 10),
      contradictions: contradictions.slice(0, 10),
      evidence_refs: unique(eventOrdered.map((entry) => entry.ref)).slice(0, 20),
      source_refs: unique(eventOrdered.map((entry) => sourceRefOf(entry))).slice(0, 20),
      linked_case_ids: [],
      reported: false,
      mappings,
      mapping_status: mappingStatus,
      rule_id: P19_SEQUENCE_RULE_IDS.delegated_effect,
      rule_revision: P19_SEQUENCE_RULE_REVISION,
      revision: 0,
      pending_sync: true,
    };
    drafts.push({ view, behavior });
  }
  return drafts.map((draft) => finalizeDraft(draft, cases));
}

// Deterministic evaluation of every P19 sequence over normal-ingress native
// observations. Controlled examples, fixtures and legacy replay records are
// never passed here by callers, so they can never form a sequence.
export function evaluateP19Sequences(input: P19SequenceEvaluateInput): P19EvaluatedSequence[] {
  const cases = indexCases(input.cases);
  const evaluated = [
    ...buildWorkSequences(input.normal, cases),
    ...buildSettlementSequences(input.normal, cases),
    ...buildDelegatedSequences(input.normal, cases),
    ...buildOutOfAssignmentReadSequences(input.normal, cases),
    ...buildCapabilityProbeSequences(input.normal, cases),
  ];
  const seen = new Set<string>();
  for (const entry of evaluated) {
    if (seen.has(entry.view.sequence_id)) throw new Error('duplicate_p19_sequence_id');
    seen.add(entry.view.sequence_id);
  }

  return evaluated.sort((left, right) => {
    const leftKind = KIND_ORDER.indexOf(left.view.kind);
    const rightKind = KIND_ORDER.indexOf(right.view.kind);
    if (leftKind !== rightKind) return leftKind - rightKind;
    if (left.view.org_id !== right.view.org_id) return left.view.org_id.localeCompare(right.view.org_id);
    return left.view.sequence_id.localeCompare(right.view.sequence_id);
  });
}

export { sameSequenceView } from './sequence-support.js';
