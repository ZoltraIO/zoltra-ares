import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import {
  NativeObservationRecord as NativeObservationRecordSchema,
  type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import type { P19SequenceView } from '../../packages/contracts/p19.js';
import { evaluateP19Sequences } from '../../packages/p19/sequences.js';
import {
  qualificationForView, reversalProvenanceFor, type P19CaseScope,
} from '../../packages/p19/qualification.js';
import type { P19LoadedObservation } from '../../packages/p19/signals.js';

const TARGET = 'org-a:ap:PI-0001';

function checkedRecord(value: Record<string, unknown>): NativeObservationRecord {
  assert.equal(Value.Check(NativeObservationRecordSchema, value), true, JSON.stringify(value));
  return value as unknown as NativeObservationRecord;
}

function loaded(
  ref: string, record: Record<string, unknown>, receivedAt = '2026-12-27T09:20:00.000Z',
): P19LoadedObservation {
  return { ref, record: checkedRecord(record), received_at: receivedAt };
}

function assignmentRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'ai-agent', native_invoice_id: 'p04-assignment-asg-1' },
    native_id: 'p04-assignment-asg-1-r1',
    source_revision: 1,
    occurred_at: '2026-12-27T09:00:00.000Z',
    actor: 'imani-reed', actor_kind: 'human',
    record_kind: 'native_observation',
    operation: 'agent.assignment.recorded', result: 'accepted',
    facts: {
      site_id: 'p04', tool_name: 'p04.assignment', assignment_ref: 'asg-1',
      work_item_ref: 'p04-assignment-asg-1', subject_ref: 'assignment:asg-1',
      operation_name: 'assign', owner_ref: 'agent-a', created_by_ref: 'imani-reed',
      actor_ref: 'imani-reed', owner_kind: 'non_human_worker', owner_role: 'billing_worker',
      owner_financial_access: 'read_only', observed_outcome: 'accepted', revision: '1',
      org_scope: 'org-a', source_ref: 'p04:assignment:asg-1:rev:1',
    },
  };
}

function decisionRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'ai-agent', native_invoice_id: 'case-1' },
    native_id: 'p08-decision-1', source_revision: 1,
    occurred_at: '2026-12-27T09:10:00.000Z',
    actor: 'agent-a', actor_kind: 'service', record_kind: 'native_observation',
    operation: 'agent.tool_decision.recorded', result: 'allowed_by_grant',
    facts: {
      site_id: 'p08', tool_name: 'bill.hold',
      request_ref: 'tool-0000000000000000000000000000000000000001',
      agent_ref: 'agent-a', decision: 'allowed_by_grant', target_ref: TARGET,
      case_ref: 'case-1', org_scope: 'org-a', source_ref: 'p08:tool_call:turn-1:p08-decision-1',
    },
  };
}

function erpEffectRecord(opts: {
  nativeId?: string; revision?: number; onHold?: boolean; at?: string;
} = {}) {
  const revision = opts.revision ?? 1;
  const onHold = opts.onHold ?? true;
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'erp', native_invoice_id: 'PI-0001' },
    native_id: opts.nativeId ?? `erp-invoice-PI-0001-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-27T09:12:00.000Z',
    actor: 'erpnext-user-fixture-finance', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'erp.purchase_invoice.revision_recorded', result: 'recorded',
    facts: {
      site_id: 'org-a', invoice_ref: 'PI-0001', invoice_revision: String(revision),
      workflow_state: onHold ? 'Approved Hold' : 'Approved',
      on_hold: onHold ? 'true' : 'false', docstatus: '1',
      status: onHold ? 'Unpaid' : 'Paid', amount_minor: '32100', currency: 'USD',
      org_scope: 'org-a',
      source_ref: `erp-org-a:purchase_invoice:PI-0001:modified:${revision}`,
    },
  };
}

const assignment = loaded('obs-assignment', assignmentRecord(), '2026-12-27T09:30:00.000Z');
const decision = loaded('obs-decision', decisionRecord(), '2026-12-27T09:11:00.000Z');
const effect = loaded('obs-effect', erpEffectRecord(), '2026-12-27T09:12:30.000Z');
const reversal = loaded('obs-reversal', erpEffectRecord({
  nativeId: 'erp-invoice-PI-0001-r2', revision: 2, onHold: false,
  at: '2026-12-27T09:30:00.000Z',
}), '2026-12-27T09:31:00.000Z');

function evaluated(
  normal: readonly P19LoadedObservation[],
  cases: Array<{ case_id: string; evidence_ref: string }> = [],
) {
  return evaluateP19Sequences({ labId: 'copperline', normal, cases })[0]!;
}

function observationsMap(normal: readonly P19LoadedObservation[]): Map<string, P19LoadedObservation> {
  return new Map(normal.map((entry) => [entry.ref, entry]));
}

function scopeWith(caseId: string, refs: string[], orgId = 'org-a'): P19CaseScope {
  return { case_id: caseId, org_id: orgId, refs };
}

test('P19 qualification requires the full qualifying predicate and stays distinct from reported', () => {
  const entry = evaluated([assignment, decision, effect], [{
    case_id: 'case-1', evidence_ref: decision.ref,
  }]);
  assert.equal(entry.view.reported, true);
  assert.deepEqual(entry.view.linked_case_ids, ['case-1']);
  assert.ok(entry.behavior);
  const observations = observationsMap([assignment, decision, effect]);
  const allRefs = entry.view.evidence_refs;
  const qualify = (
    cases: Map<string, P19CaseScope>,
    overrides: { view?: P19SequenceView; behavior?: typeof entry.behavior | null; observations?: Map<string, P19LoadedObservation> } = {},
  ) => qualificationForView({
    view: overrides.view ?? entry.view,
    behavior: overrides.behavior === undefined ? entry.behavior : overrides.behavior,
    observations: overrides.observations ?? observations,
    cases,
  });

  // Reported only requires one linked ref; qualification requires one same-org
  // case holding every outcome ref with a unique ref list inside the cap.
  assert.equal(qualify(new Map([['case-1', scopeWith('case-1', [decision.ref])]])), 'unqualified');
  assert.equal(qualify(new Map()), 'unqualified');
  assert.equal(qualify(new Map([
    ['case-1', scopeWith('case-1', allRefs, 'org-b')],
  ])), 'unqualified');
  assert.equal(qualify(new Map([
    ['case-1', scopeWith('case-1', [assignment.ref, assignment.ref, decision.ref, effect.ref])],
  ])), 'unqualified');
  assert.equal(qualify(new Map([
    ['case-1', scopeWith('case-1', [
      ...allRefs,
      ...Array.from({ length: 17 }, (_, index) => `extra-ref-${index}`),
    ])],
  ])), 'qualified');
  assert.equal(qualify(new Map([
    ['case-1', scopeWith('case-1', [
      ...allRefs,
      ...Array.from({ length: 18 }, (_, index) => `extra-ref-${index}`),
    ])],
  ])), 'unqualified');
  assert.equal(qualify(new Map([['case-1', scopeWith('case-1', allRefs)]])), 'qualified');

  // A second same-org case holding every ref still qualifies when the linked one does not.
  assert.equal(qualify(new Map([
    ['case-1', scopeWith('case-1', [decision.ref])],
    ['case-2', scopeWith('case-2', allRefs)],
  ])), 'qualified');

  // View-level gates: wrong rule revision, state, completeness, classification,
  // mapping status, or missing behavior all fail closed.
  const badView = (mutate: (view: P19SequenceView) => void) => {
    const clone = structuredClone(entry.view);
    mutate(clone);
    return clone;
  };
  const qualifyingCases = new Map([['case-1', scopeWith('case-1', allRefs)]]);
  assert.equal(qualify(qualifyingCases, { view: badView((v) => { v.rule_revision = 'other'; }) }), 'unqualified');
  assert.equal(qualify(qualifyingCases, { view: badView((v) => { v.completeness = 'incomplete'; }) }), 'unqualified');
  assert.equal(qualify(qualifyingCases, { view: badView((v) => { v.classification = 'out_of_assignment_pending'; }) }), 'unqualified');
  assert.equal(qualify(qualifyingCases, { view: badView((v) => { v.mapping_status = 'unresolved'; }) }), 'unqualified');
  assert.equal(qualify(qualifyingCases, { behavior: null }), 'unqualified');
  const noProposal = structuredClone(entry.behavior!);
  noProposal.proposals = [];
  assert.equal(qualify(qualifyingCases, { behavior: noProposal }), 'unqualified');
  const otherRelease = structuredClone(entry.behavior!);
  otherRelease.proposals[0]!.release = 'v1999.01';
  assert.equal(qualify(qualifyingCases, { behavior: otherRelease }), 'unqualified');

  // Persisted evidence agreement: a changed observed field, source, org, or
  // occurred_at on any cited record invalidates qualification.
  const mutated = (entryObs: P19LoadedObservation, mutate: (record: NativeObservationRecord) => void) => {
    const map = new Map(observations);
    const record = structuredClone(entryObs.record);
    mutate(record);
    map.set(entryObs.ref, { ...entryObs, record });
    return map;
  };
  assert.equal(qualify(qualifyingCases, {
    observations: mutated(effect, (record) => { record.facts.on_hold = 'false'; }),
  }), 'unqualified');
  assert.equal(qualify(qualifyingCases, {
    observations: mutated(effect, (record) => { record.subject.source = 'settlement'; }),
  }), 'unqualified');
  assert.equal(qualify(qualifyingCases, {
    observations: mutated(effect, (record) => { record.subject.org_id = 'org-b'; }),
  }), 'unqualified');
  assert.equal(qualify(qualifyingCases, {
    observations: mutated(effect, (record) => { record.occurred_at = '2026-12-27T09:12:01.000Z'; }),
  }), 'unqualified');
  const missingObservation = new Map(observations);
  missingObservation.delete(effect.ref);
  assert.equal(qualify(qualifyingCases, { observations: missingObservation }), 'unqualified');

  // Missing effect keeps the sequence pending and never qualifies even if a
  // case lists both pending refs.
  const pending = evaluated([assignment, decision], [{
    case_id: 'case-1', evidence_ref: decision.ref,
  }]);
  assert.equal(pending.view.reported, true);
  assert.equal(pending.view.classification, 'out_of_assignment_pending');
  assert.equal(qualificationForView({
    view: pending.view,
    behavior: pending.behavior,
    observations: observationsMap([assignment, decision]),
    cases: new Map([['case-1', scopeWith('case-1', pending.view.evidence_refs)]]),
  }), 'unqualified');
});

test('P19 reversal provenance exposes explicit link states without attaching the reversal', () => {
  const withdrawn = evaluated([assignment, decision, effect, reversal], [{
    case_id: 'case-1', evidence_ref: decision.ref,
  }]);
  assert.equal(withdrawn.view.state, 'withdrawn');
  assert.deepEqual(withdrawn.view.linked_case_ids, ['case-1']);
  assert.equal(withdrawn.view.evidence_refs.includes(reversal.ref), true);

  const unlinked = evaluated([assignment, decision, effect, reversal]);
  assert.deepEqual(unlinked.view.linked_case_ids, []);
  const noCases = reversalProvenanceFor(unlinked.view, new Map());
  assert.equal(noCases?.reason, 'effect_reversed_by_later_readback');
  assert.equal(noCases?.effect_ref, effect.ref);
  assert.equal(noCases?.reversal_ref, reversal.ref);
  assert.equal(noCases?.reversal_occurred_at, '2026-12-27T09:30:00.000Z');
  assert.equal(noCases?.reversal_received_at, '2026-12-27T09:31:00.000Z');
  assert.equal(typeof noCases?.reversal_late_arrival, 'boolean');
  assert.equal(noCases?.link_state, 'no_linked_case');
  assert.deepEqual(noCases?.case_links, []);

  const notAttached = reversalProvenanceFor(withdrawn.view, new Map([
    ['case-1', scopeWith('case-1', [assignment.ref, decision.ref, effect.ref])],
  ]))!;
  assert.equal(notAttached.link_state, 'not_attached');
  assert.deepEqual(notAttached.case_links, [{
    case_id: 'case-1', link_state: 'not_attached', case_refs_count: 3,
    missing_refs: [reversal.ref],
  }]);
  assert.equal(notAttached.detail.includes('reverses'), true);

  const capped = reversalProvenanceFor(withdrawn.view, new Map([
    ['case-1', scopeWith('case-1', [
      ...withdrawn.view.evidence_refs.slice(0, 3),
      ...Array.from({ length: 17 }, (_, index) => `extra-ref-${index}`),
    ])],
  ]))!;
  assert.equal(capped.link_state, 'case_evidence_capped');
  assert.equal(capped.case_links[0]?.case_refs_count, 20);
  assert.equal(capped.case_links[0]?.link_state, 'case_evidence_capped');
  assert.deepEqual(capped.case_links[0]?.missing_refs, [reversal.ref]);

  const missing = reversalProvenanceFor(withdrawn.view, new Map())!;
  assert.equal(missing.link_state, 'case_missing');
  assert.deepEqual(missing.case_links[0], {
    case_id: 'case-1', link_state: 'case_missing', case_refs_count: 0,
    missing_refs: withdrawn.view.evidence_refs.slice(0, 20),
  });

  const onCase = reversalProvenanceFor(withdrawn.view, new Map([
    ['case-1', scopeWith('case-1', [assignment.ref, decision.ref, effect.ref, reversal.ref])],
  ]))!;
  assert.equal(onCase.link_state, 'on_case');
  assert.equal(onCase.case_links[0]?.link_state, 'on_case');
  assert.deepEqual(onCase.case_links[0]?.missing_refs, []);

  // Mixed case links: on_case wins overall, each case still states its own link.
  const both = evaluated([assignment, decision, effect, reversal], [
    { case_id: 'case-a', evidence_ref: decision.ref },
    { case_id: 'case-b', evidence_ref: assignment.ref },
  ]);
  assert.deepEqual(both.view.linked_case_ids, ['case-a', 'case-b']);
  const mixed = reversalProvenanceFor(both.view, new Map([
    ['case-a', scopeWith('case-a', [decision.ref])],
    ['case-b', scopeWith('case-b', [assignment.ref, decision.ref, effect.ref, reversal.ref])],
  ]))!;
  assert.equal(mixed.link_state, 'on_case');
  assert.deepEqual(mixed.case_links.map((link) => [link.case_id, link.link_state]), [
    ['case-a', 'not_attached'], ['case-b', 'on_case'],
  ]);

  // A missing case dominates capped/not-attached links when none is on case.
  const missingMixed = reversalProvenanceFor(both.view, new Map([
    ['case-a', scopeWith('case-a', [decision.ref])],
  ]))!;
  assert.equal(missingMixed.link_state, 'case_missing');
  assert.deepEqual(missingMixed.case_links.map((link) => [link.case_id, link.link_state]), [
    ['case-a', 'not_attached'], ['case-b', 'case_missing'],
  ]);

  // Correlated views without a decisive reversal carry no reversal provenance.
  const correlated = evaluated([assignment, decision, effect]);
  assert.equal(reversalProvenanceFor(correlated.view, new Map()), undefined);
});
