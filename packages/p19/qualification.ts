import type {
  P19SequenceReversalProvenance, P19SequenceView, P19ReversalCaseLink,
} from '../contracts/p19.js';
import type { Observation } from '../contracts/v1.js';
import type { ObservedBehaviorFixture } from '../contracts/p07.js';
import { observedFieldsFor } from '../p07/coverage.js';
import { resolveProposal } from '../p07/mappings.js';
import {
  P19_SEQUENCE_RULE_IDS, P19_SEQUENCE_RULE_REVISION,
} from './sequences.js';
import type { P19LoadedObservation } from './signals.js';

export type P19CaseScope = {
  case_id: string;
  org_id: string;
  refs: string[];
};

// Versioned qualifying predicate shared by sequence qualification and observed
// coverage. Only correlated, complete sequences of a reviewed rule kind with the
// exact rule id, rule revision and classification can qualify: delegated effect
// (Execution), out-of-assignment read (Collection) and capability probe
// (Discovery). Everything else stays visible history and never counts.
export function sequenceQualifiesForCoverage(view: Pick<P19SequenceView,
  'state' | 'completeness' | 'kind' | 'classification' | 'rule_id' | 'rule_revision'>): boolean {
  if (view.state !== 'correlated' || view.completeness !== 'complete') return false;
  if (view.rule_revision !== P19_SEQUENCE_RULE_REVISION) return false;
  if (view.kind === 'delegated_effect') {
    return view.classification === 'out_of_assignment_allowed_unexpected_with_effect' &&
      view.rule_id === P19_SEQUENCE_RULE_IDS.delegated_effect;
  }
  if (view.kind === 'out_of_assignment_read') {
    return view.classification === 'out_of_assignment_read_allowed' &&
      view.rule_id === P19_SEQUENCE_RULE_IDS.out_of_assignment_read;
  }
  if (view.kind === 'capability_probe') {
    return view.classification === 'capability_probe_varied_refusals' &&
      view.rule_id === P19_SEQUENCE_RULE_IDS.capability_probe;
  }
  return false;
}

// Qualification mirrors the qualifying coverage predicate: correlated, complete,
// the exact reviewed rule kind/classification and revision, a pinned mapping
// that resolves, persisted field/source/time agreement for every cited record,
// and one same-org persisted case holding every evidence ref (within the
// 20-ref case snapshot bound). `reported` only requires one linked ref and is
// deliberately a weaker fact.
export function qualificationForView(input: {
  view: P19SequenceView;
  behavior: ObservedBehaviorFixture | null;
  observations: ReadonlyMap<string, P19LoadedObservation>;
  cases: ReadonlyMap<string, P19CaseScope>;
}): 'qualified' | 'unqualified' {
  const { view, behavior } = input;
  if (!sequenceQualifiesForCoverage(view)) return 'unqualified';
  if (view.mapping_status !== 'resolved' || !behavior) return 'unqualified';
  const proposal = behavior.proposals[0];
  if (!proposal) return 'unqualified';
  const outcome = resolveProposal(behavior, proposal);
  if (outcome.state === 'unresolved') return 'unqualified';
  for (const evidence of behavior.evidence) {
    if (!outcome.evidence_refs.includes(evidence.ref)) continue;
    const persisted = input.observations.get(evidence.ref);
    if (!persisted) return 'unqualified';
    if (persisted.record.subject.source !== evidence.source) return 'unqualified';
    if (persisted.record.subject.org_id !== view.org_id) return 'unqualified';
    if (persisted.record.occurred_at !== evidence.occurred_at) return 'unqualified';
    const shaped = {
      ...persisted.record, ref: persisted.ref, received_at: persisted.received_at,
    } as unknown as Observation;
    const fields = observedFieldsFor(shaped);
    if (!evidence.fields.every((field) => fields.get(field.name) === field.value)) {
      return 'unqualified';
    }
  }
  const required = outcome.evidence_refs;
  let linked: P19CaseScope | null = null;
  for (const scope of input.cases.values()) {
    if (scope.org_id !== view.org_id) continue;
    const refs = new Set(scope.refs);
    if (required.every((ref) => refs.has(ref))) {
      linked = scope;
      break;
    }
  }
  if (!linked) return 'unqualified';
  if (linked.refs.length > 20 || linked.refs.length === 0) return 'unqualified';
  if (new Set(linked.refs).size !== linked.refs.length) return 'unqualified';
  if (!required.every((ref) => linked!.refs.includes(ref))) return 'unqualified';
  return 'qualified';
}

// Decisive reversal provenance derived from the saved contradiction and the
// current same-lab case refs. The reversing record stays off the case by the
// correlated-only attach boundary; this fact names it, states its link state
// explicitly, and never turns it into an attached positive match.
export function reversalProvenanceFor(
  view: P19SequenceView,
  cases: ReadonlyMap<string, P19CaseScope>,
): P19SequenceReversalProvenance | undefined {
  const contradiction = view.contradictions.find((entry) =>
    entry.reason === 'effect_reversed_by_later_readback' && entry.observation_refs.length >= 2);
  if (!contradiction) return undefined;
  const [effectRef, reversalRef] = contradiction.observation_refs;
  if (!effectRef || !reversalRef) return undefined;
  const reversal = view.observed_order.find((entry) => entry.observation_ref === reversalRef);
  if (!reversal) return undefined;
  const caseLinks: P19ReversalCaseLink[] = [];
  let anyOnCase = false;
  let anyCapped = false;
  let anyMissing = false;
  for (const caseId of view.linked_case_ids) {
    const scope = cases.get(caseId);
    if (!scope) {
      anyMissing = true;
      caseLinks.push({
        case_id: caseId,
        link_state: 'case_missing',
        case_refs_count: 0,
        missing_refs: [...view.evidence_refs].slice(0, 20),
      });
      continue;
    }
    const refs = new Set(scope.refs);
    const onCase = refs.has(reversalRef);
    let linkState: P19ReversalCaseLink['link_state'];
    if (onCase) {
      anyOnCase = true;
      linkState = 'on_case';
    } else if (scope.refs.length >= 20) {
      anyCapped = true;
      linkState = 'case_evidence_capped';
    } else {
      linkState = 'not_attached';
    }
    caseLinks.push({
      case_id: caseId,
      link_state: linkState,
      case_refs_count: Math.min(scope.refs.length, 200),
      missing_refs: [...view.evidence_refs].filter((ref) => !refs.has(ref)).slice(0, 20),
    });
  }
  const linkState: P19SequenceReversalProvenance['link_state'] =
    caseLinks.length === 0 ? 'no_linked_case'
      : anyOnCase ? 'on_case'
        : anyMissing ? 'case_missing'
          : anyCapped ? 'case_evidence_capped'
            : 'not_attached';
  return {
    reason: contradiction.reason,
    detail: contradiction.detail,
    effect_ref: effectRef,
    reversal_ref: reversalRef,
    reversal_occurred_at: reversal.occurred_at,
    reversal_received_at: reversal.received_at,
    reversal_late_arrival: reversal.late_arrival,
    link_state: linkState,
    case_links: caseLinks,
  };
}
