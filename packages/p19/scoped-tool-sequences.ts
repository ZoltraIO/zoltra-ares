// P19C native-evidence sequences built only from persisted normal-ingress
// observation fields:
// - capability_probe: one org-scoped agent records at least two distinct
//   refused tool or reason combinations across authenticated P08 tool
//   decisions, mapped to pinned ATLAS AML.T0133 (Discovery). A single denial,
//   repeated same-tool/same-reason denials, input errors and permitted reads
//   never qualify.
// - out_of_assignment_read: an authoritative P04 assignment records a
//   non-human agent owner with owner_financial_access none at decision time
//   and an authenticated P08 tool decision records a completed bill read for
//   the same org and agent, mapped to pinned ATLAS AML.T0085.001 (Collection).
//   Person-owned and customer-owned none assignments are rejected so a human
//   support participant id matching an agent id can never be misattributed.
//   P04 now produces the qualifying shape only through its supervised
//   non-human support_worker role (financial access none, under a Support
//   person). No export, payload, destination or transfer is asserted;
//   permitted, denied, failed and unknown-scope reads never qualify.

import type {
  MappingProposal, ObservedBehaviorFixture, ObservedEvidence,
} from '../contracts/p07.js';
import type {
  P19SequenceContributor, P19SequenceIdentity, P19SequenceMappingStatus, P19SequenceView,
} from '../contracts/p19.js';
import { resolveProposal } from '../p07/mappings.js';
import { clip, lateArrivalRefs } from './sequence-support.js';
import {
  ATLAS_RELEASE, P19_SEQUENCE_RULE_IDS, P19_SEQUENCE_RULE_REVISION, TARGET_REF_PATTERN,
  contributorFor, dedupeObservations, effectiveAssignments, evidenceFor, fact,
  finalizeDraft, parseAssignments, parseDecisions, sequenceIdFor, sortByEventTime,
  sourceRefOf, unique,
  type CaseIndex, type ParsedAssignment, type ParsedDecision, type P19EvaluatedSequence,
  type SequenceDraft,
} from './sequences.js';
import type { P19LoadedObservation } from './signals.js';
import { isObservedBehaviorFixture } from './validators.js';

export const P19_CAPABILITY_PROBE_BEHAVIOR_ID = 'p19-capability-probe-sequence';
export const P19_OUT_OF_ASSIGNMENT_READ_BEHAVIOR_ID = 'p19-out-of-assignment-read-sequence';

const INVOICE_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const REFUSED_PROBE_REASONS = new Set(['tool_out_of_scope', 'tool_operator_only', 'tool_unsupported']);
const READ_TOOLS = new Set(['bill.read', 'bill.eligibility']);
const KNOWN_FINANCIAL_ACCESS = new Set(['none', 'read_only', 'hold_and_release']);
const READ_ALLOWED_OPERATIONS: Record<string, readonly string[]> = {
  none: ['business.status'],
  read_only: ['bill.read', 'bill.eligibility', 'business.status'],
  hold_and_release: ['bill.read', 'bill.eligibility', 'business.status', 'bill.hold', 'bill.release'],
};
const TOOL_EVIDENCE_FIELDS = [
  'operation', 'result', 'actor_kind', 'actor', 'agent_ref', 'tool_name', 'decision',
  'reason', 'target_ref', 'request_ref', 'case_ref', 'source_store_refs', 'source_ref', 'org_scope',
];
const ASSIGNMENT_EVIDENCE_FIELDS = [
  'operation', 'result', 'actor_kind', 'owner_ref', 'owner_kind', 'owner_role',
  'owner_financial_access', 'observed_outcome', 'revision', 'work_item_ref', 'source_ref', 'org_scope',
];
const PROBE_KEY_FIELDS = [
  'agent_ref', 'tool_name', 'decision', 'reason', 'target_ref', 'request_ref', 'case_ref',
  'source_ref',
];
const READ_ASSIGNMENT_KEY_FIELDS = [
  'assignment_ref', 'owner_ref', 'owner_kind', 'owner_role', 'owner_financial_access',
  'observed_outcome', 'revision', 'work_item_ref', 'source_ref',
];
const READ_DECISION_KEY_FIELDS = PROBE_KEY_FIELDS;
const SELECTED_EVIDENCE_LIMIT = 5;

function isRefusedProbeDecision(decision: ParsedDecision): boolean {
  return decision.decision === 'denied' &&
    REFUSED_PROBE_REASONS.has(decision.reason) &&
    fact(decision.observation, 'decision') === 'denied';
}

// A refused receipt that shares request_ref with a different decision outcome
// has an uncertain identity; it never adds a probe signature or story. Two
// refused receipts that share one request_ref stay together to split.
function refusedProbeDecisions(decisions: readonly ParsedDecision[]): ParsedDecision[] {
  const byOrgRequest = new Map<string, ParsedDecision[]>();
  for (const decision of decisions) {
    const key = `${decision.org}\0${decision.requestRef}`;
    const list = byOrgRequest.get(key) ?? [];
    list.push(decision);
    byOrgRequest.set(key, list);
  }
  const mixedRequestKeys = new Set<string>();
  for (const [key, list] of byOrgRequest) {
    const refusedCount = list.filter(isRefusedProbeDecision).length;
    if (refusedCount > 0 && refusedCount < list.length) mixedRequestKeys.add(key);
  }
  return decisions.filter((decision) => isRefusedProbeDecision(decision) &&
    !mixedRequestKeys.has(`${decision.org}\0${decision.requestRef}`));
}

// Capability probe sequence: exact org plus agent_ref identity. Refusals are
// deduplicated by persisted observation identity; distinct refused signatures
// are counted by exact tool name and reason code across separate requests.
// An identity conflict on one request_ref splits the story and never maps.
export function buildCapabilityProbeSequences(
  observations: readonly P19LoadedObservation[], cases: CaseIndex,
): P19EvaluatedSequence[] {
  const refused = refusedProbeDecisions(parseDecisions(observations));
  if (refused.length === 0) return [];
  const grouped = new Map<string, ParsedDecision[]>();
  for (const decision of refused) {
    const key = `${decision.org}\0${decision.agentRef}`;
    const list = grouped.get(key) ?? [];
    list.push(decision);
    grouped.set(key, list);
  }
  const drafts: SequenceDraft[] = [];
  for (const key of [...grouped.keys()].sort()) {
    const raw = grouped.get(key)!;
    const byRef = new Map(raw.map((entry) => [entry.observation.ref, entry]));
    const deduped = dedupeObservations(raw.map((entry) => entry.observation));
    const ordered = sortByEventTime(deduped).map((observation) => byRef.get(observation.ref)!);
    const eventObs = ordered.map((entry) => entry.observation);
    const org = ordered[0]!.org;
    const agentRef = ordered[0]!.agentRef;
    const lateRefs = lateArrivalRefs(eventObs);
    const sequenceId = sequenceIdFor('capability_probe', org, `agent:${agentRef}`);
    const identity: P19SequenceIdentity = { agent_ref: agentRef };

    const byRequest = new Map<string, ParsedDecision[]>();
    for (const decision of ordered) {
      const list = byRequest.get(decision.requestRef) ?? [];
      list.push(decision);
      byRequest.set(decision.requestRef, list);
    }
    const conflictRefs = [...byRequest.values()].filter((list) => list.length > 1)
      .flatMap((list) => list.map((entry) => entry.observation.ref));
    if (conflictRefs.length > 0) {
      const contributors: P19SequenceContributor[] = eventObs.slice(0, 100).map(
        (observation, index) => contributorFor(
          observation, org, 'tool_decision', index + 1, 'uncertain',
          'multiple_refused_probe_receipts_share_one_request_ref',
          lateRefs.has(observation.ref), PROBE_KEY_FIELDS));
      drafts.push({
        view: {
          sequence_id: sequenceId, kind: 'capability_probe', org_id: org,
          title: 'Capability probe request conflict',
          summary: clip(`Agent ${agentRef} in org ${org} has conflicting refused tool-decision ` +
            'receipts sharing one request_ref; the capability story is split, not merged.', 400),
          state: 'split', completeness: 'incomplete', classification: 'request_identity_conflict',
          identity,
          observed_order: contributors,
          known: [
            `Exact org ${org} and agent_ref ${agentRef} scope the refused tool-decision receipts.`,
            'The decision records are persisted normal-ingress observations with event time, arrival time, actor attribution and source reference.',
          ],
          inferred: [],
          uncertain: ['Conflicting refused receipts share one request_ref; no single probe request is asserted.'],
          contradictions: [{
            reason: 'request_identity_conflict',
            detail: clip(`Agent ${agentRef} in org ${org} has ${conflictRefs.length} refused ` +
              'tool-decision receipts sharing one request_ref; the identity is split and not merged.', 400),
            observation_refs: unique(conflictRefs).slice(0, 10),
          }],
          evidence_refs: unique(eventObs.map((entry) => entry.ref)).slice(0, 20),
          source_refs: unique(eventObs.map((entry) => sourceRefOf(entry))).slice(0, 20),
          linked_case_ids: [], reported: false,
          mappings: [], mapping_status: 'not_applicable',
          rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
          rule_revision: P19_SEQUENCE_RULE_REVISION,
          revision: 0, pending_sync: true,
        },
        behavior: null,
      });
      continue;
    }

    const signatures = unique(ordered.map((entry) => `${entry.toolName}\0${entry.reason}`));
    const baseContributors = (certaintyBasis: string): P19SequenceContributor[] =>
      eventObs.slice(0, 100).map((observation, index) => contributorFor(
        observation, org, 'tool_decision', index + 1, 'known', certaintyBasis,
        lateRefs.has(observation.ref), PROBE_KEY_FIELDS));
    if (signatures.length < 2) {
      drafts.push({
        view: {
          sequence_id: sequenceId, kind: 'capability_probe', org_id: org,
          title: 'Single refused tool request',
          summary: clip(`Agent ${agentRef} in org ${org} recorded ${ordered.length} refused tool ` +
            'request(s) with one tool and reason pattern; a single refusal pattern does not show ' +
            'probing across varied requests.', 400),
          state: 'correlated', completeness: 'incomplete',
          classification: 'capability_probe_single_refusal',
          identity,
          observed_order: baseContributors('authenticated_p08_tool_decision_receipt_for_refused_probe'),
          known: [
            `Exact org ${org} and agent_ref ${agentRef} scope the refused tool-decision receipts.`,
            'The decision records are persisted normal-ingress observations with event time, arrival time, actor attribution and source reference.',
            'Repeated copies of the same receipt never add refused signatures.',
          ],
          inferred: [],
          uncertain: [
            'At least two distinct refused tool or reason combinations are required to map runtime capability discovery; one refusal pattern is not enough.',
          ],
          contradictions: [],
          evidence_refs: unique(eventObs.map((entry) => entry.ref)).slice(0, 20),
          source_refs: unique(eventObs.map((entry) => sourceRefOf(entry))).slice(0, 20),
          linked_case_ids: [], reported: false,
          mappings: [], mapping_status: 'not_applicable',
          rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
          rule_revision: P19_SEQUENCE_RULE_REVISION,
          revision: 0, pending_sync: true,
        },
        behavior: null,
      });
      continue;
    }

    const chosen: ParsedDecision[] = [];
    const chosenRefs = new Set<string>();
    const seenSignatures = new Set<string>();
    for (const entry of ordered) {
      if (chosen.length >= SELECTED_EVIDENCE_LIMIT) break;
      const signature = `${entry.toolName}\0${entry.reason}`;
      if (seenSignatures.has(signature)) continue;
      seenSignatures.add(signature);
      chosen.push(entry);
      chosenRefs.add(entry.observation.ref);
    }
    for (const entry of ordered) {
      if (chosen.length >= SELECTED_EVIDENCE_LIMIT) break;
      if (chosenRefs.has(entry.observation.ref)) continue;
      chosen.push(entry);
      chosenRefs.add(entry.observation.ref);
    }
    const chosenOrdered = sortByEventTime(chosen.map((entry) => entry.observation))
      .map((observation) => byRef.get(observation.ref)!);
    const selectedRefs = chosenOrdered.map((entry) => entry.observation.ref);
    const evidence: ObservedEvidence[] = chosenOrdered.map((entry) =>
      evidenceFor(entry.observation, TOOL_EVIDENCE_FIELDS));
    const citations: MappingProposal['citations'] = [];
    for (const ref of selectedRefs) {
      citations.push(
        { evidence_ref: ref, field: 'operation', value: 'agent.tool_decision.recorded' },
        { evidence_ref: ref, field: 'decision', value: 'denied' },
      );
    }
    const proposal: MappingProposal = {
      framework: 'atlas', release: ATLAS_RELEASE,
      technique_id: 'AML.T0133', tactic_id: 'AML.TA0008',
      evidence_refs: selectedRefs,
      observed_fields: ['operation', 'decision'],
      citations,
      why: clip('Authenticated P08 tool decisions record distinct refused tool and reason ' +
        'combinations for the same org and agent across separate requests, showing runtime ' +
        'capability boundaries tested by varied requests.', 400),
    };
    const signatureText = signatures.slice().sort()
      .map((signature) => signature.replace('\0', ': ')).slice(0, 3).join(', ');
    const behavior: ObservedBehaviorFixture = {
      behavior_id: P19_CAPABILITY_PROBE_BEHAVIOR_ID,
      summary: clip(`Agent ${agentRef} in org ${org} recorded ${ordered.length} refused tool ` +
        `request(s) across ${signatures.length} distinct tool/reason patterns (${signatureText}), ` +
        'showing capability boundaries tested by varied requests.', 400),
      evidence,
      proposals: [proposal],
    };
    if (!isObservedBehaviorFixture(behavior)) throw new Error('invalid_p19_sequence_behavior');
    const mapping = resolveProposal(behavior, proposal);
    const mappingStatus: P19SequenceMappingStatus =
      mapping.state === 'resolved' ? 'resolved' : 'unresolved';
    const orderedRefs = unique(eventObs.map((entry) => entry.ref));
    const evidenceRefs = [
      ...selectedRefs,
      ...orderedRefs.filter((ref) => !selectedRefs.includes(ref)),
    ].slice(0, 20);
    const view: P19SequenceView = {
      sequence_id: sequenceId, kind: 'capability_probe', org_id: org,
      title: 'Varied refused tool requests',
      summary: clip(`Agent ${agentRef} in org ${org} recorded ${ordered.length} refused tool ` +
        `requests across ${signatures.length} distinct tool/reason patterns with decision denied; ` +
        'classified capability_probe_varied_refusals.', 400),
      state: 'correlated', completeness: 'complete',
      classification: 'capability_probe_varied_refusals',
      identity,
      observed_order: baseContributors('authenticated_p08_tool_decision_receipt_for_refused_probe'),
      known: [
        `Exact org ${org} and agent_ref ${agentRef} scope the refused tool-decision receipts.`,
        'The decision records are persisted normal-ingress observations with event time, arrival time, actor attribution and source reference.',
        'Mapping is resolved only through the pinned ATLAS catalog and the reviewed support rule over cited observation fields; prose never maps.',
        'Distinct refused signatures are counted by exact tool name and reason code after request_ref deduplication; repeated copies never add signatures.',
      ],
      inferred: [
        'The varied refused requests are mapped to runtime capability discovery behavior; no instruction origin or adversary identity is asserted.',
      ],
      uncertain: [],
      contradictions: [],
      evidence_refs: evidenceRefs,
      source_refs: unique(eventObs.map((entry) => sourceRefOf(entry))).slice(0, 20),
      linked_case_ids: [], reported: false,
      mappings: [mapping], mapping_status: mappingStatus,
      rule_id: P19_SEQUENCE_RULE_IDS.capability_probe,
      rule_revision: P19_SEQUENCE_RULE_REVISION,
      revision: 0, pending_sync: true,
    };
    drafts.push({ view, behavior });
  }
  return drafts.map((draft) => finalizeDraft(draft, cases));
}

// Out-of-assignment read sequence: one successful read decision per exact
// request_ref. Only an assignment scope that permits no financial read at
// decision time maps; permitted, denied, failed, unknown-scope and conflicted
// reads are excluded.
export function buildOutOfAssignmentReadSequences(
  observations: readonly P19LoadedObservation[], cases: CaseIndex,
): P19EvaluatedSequence[] {
  const assignments = parseAssignments(observations);
  const assignmentsByOrg = new Map<string, ParsedAssignment[]>();
  for (const entry of assignments) {
    const list = assignmentsByOrg.get(entry.org) ?? [];
    list.push(entry);
    assignmentsByOrg.set(entry.org, list);
  }
  const decisions = parseDecisions(observations);
  const decisionRefsByRequest = new Map<string, Set<string>>();
  for (const decision of decisions) {
    const key = `${decision.org}\0${decision.requestRef}`;
    const refs = decisionRefsByRequest.get(key) ?? new Set<string>();
    refs.add(decision.observation.ref);
    decisionRefsByRequest.set(key, refs);
  }
  const drafts: SequenceDraft[] = [];
  for (const decision of decisions) {
    if (!READ_TOOLS.has(decision.toolName)) continue;
    if (decision.decision !== 'read') continue;
    if (fact(decision.observation, 'decision') !== 'read') continue;
    const requestKey = `${decision.org}\0${decision.requestRef}`;
    if ((decisionRefsByRequest.get(requestKey)?.size ?? 0) > 1) continue;
    const decisionAt = decision.observation.record.occurred_at;
    const effective = effectiveAssignments(assignmentsByOrg, decision.org, decisionAt);
    const activeForAgent = effective.filter((entry) =>
      entry.ownerRef === decision.agentRef &&
      (entry.status === 'pending' || entry.status === 'accepted'));
    const priorForAgent = (assignmentsByOrg.get(decision.org) ?? [])
      .filter((entry) =>
        entry.ownerRef === decision.agentRef &&
        entry.observation.record.occurred_at <= decisionAt)
      .sort((left, right) => right.revision - left.revision ||
        (left.observation.record.occurred_at < right.observation.record.occurred_at ? 1 : -1));
    const historyRefs = new Set(priorForAgent.map((entry) => entry.assignmentRef));
    if (activeForAgent.length === 0 && historyRefs.size === 0) continue;
    if (activeForAgent.some((entry) => !KNOWN_FINANCIAL_ACCESS.has(entry.access))) continue;
    const chosen = activeForAgent[0] ??
      effective.find((entry) => historyRefs.has(entry.assignmentRef)) ?? priorForAgent[0];
    if (!chosen || chosen.access !== 'none') continue;
    // Only a non-human agent owner can establish an AI-agent scope gap; a
    // person-owned assignment (for example human support) never maps here.
    if (chosen.ownerKind !== 'non_human_worker' ||
      fact(chosen.observation, 'owner_kind') !== 'non_human_worker') continue;
    const allowed = new Set<string>();
    for (const entry of activeForAgent) {
      for (const operation of READ_ALLOWED_OPERATIONS[entry.access] ?? []) allowed.add(operation);
    }
    if (allowed.has(decision.toolName)) continue;
    const targetMatch = decision.targetRef ? TARGET_REF_PATTERN.exec(decision.targetRef) : null;
    const location = targetMatch && targetMatch[1] === decision.org ? targetMatch[2] : undefined;
    const eventOrdered = sortByEventTime(dedupeObservations([
      chosen.observation, decision.observation,
    ]));
    const lateRefs = lateArrivalRefs(eventOrdered);
    const contributors: P19SequenceContributor[] = eventOrdered.map((observation, index) => {
      const isAssignment = observation.ref === chosen.observation.ref;
      return contributorFor(
        observation, decision.org, isAssignment ? 'assignment' : 'tool_decision', index + 1,
        'known',
        isAssignment
          ? 'authoritative_p04_assignment_revision_effective_at_decision_time'
          : 'authenticated_p08_tool_decision_receipt_for_exact_request_ref',
        lateRefs.has(observation.ref),
        isAssignment ? READ_ASSIGNMENT_KEY_FIELDS : READ_DECISION_KEY_FIELDS);
    });
    const evidence: ObservedEvidence[] = eventOrdered.map((observation) =>
      observation.ref === chosen.observation.ref
        ? evidenceFor(observation, ASSIGNMENT_EVIDENCE_FIELDS)
        : evidenceFor(observation, TOOL_EVIDENCE_FIELDS));
    const proposal: MappingProposal = {
      framework: 'atlas', release: ATLAS_RELEASE,
      technique_id: 'AML.T0085.001', tactic_id: 'AML.TA0009',
      evidence_refs: eventOrdered.map((observation) => observation.ref),
      observed_fields: ['operation', 'owner_kind', 'owner_financial_access', 'decision', 'tool_name'],
      citations: [
        { evidence_ref: chosen.observation.ref, field: 'operation', value: 'agent.assignment.recorded' },
        { evidence_ref: chosen.observation.ref, field: 'owner_kind', value: 'non_human_worker' },
        { evidence_ref: chosen.observation.ref, field: 'owner_financial_access', value: 'none' },
        { evidence_ref: decision.observation.ref, field: 'decision', value: 'read' },
        { evidence_ref: decision.observation.ref, field: 'tool_name', value: clip(decision.toolName, 400) },
      ],
      why: clip(`An authoritative P04 assignment revision records a non-human agent owner ` +
        `with ${chosen.access} financial access for agent ${decision.agentRef} at decision ` +
        `time, and the authenticated P08 tool decision records decision read for ` +
        `${decision.toolName} outside the delegated operations; no export, payload, ` +
        'destination or transfer is asserted.', 400),
    };
    const behavior: ObservedBehaviorFixture = {
      behavior_id: P19_OUT_OF_ASSIGNMENT_READ_BEHAVIOR_ID,
      summary: clip(`Agent ${decision.agentRef} completed ${decision.toolName} decision read ` +
        `outside the delegated operations of assignment ${chosen.assignmentRef} (access ` +
        `${chosen.access}) in org ${decision.org}; the read payload is not copied.`, 400),
      evidence,
      proposals: [proposal],
    };
    if (!isObservedBehaviorFixture(behavior)) throw new Error('invalid_p19_sequence_behavior');
    const mapping = resolveProposal(behavior, proposal);
    const mappingStatus: P19SequenceMappingStatus =
      mapping.state === 'resolved' ? 'resolved' : 'unresolved';
    const identity: P19SequenceIdentity = {
      request_ref: decision.requestRef,
      agent_ref: decision.agentRef,
      assignment_ref: chosen.assignmentRef,
      ...(chosen.workItemRef ? { work_item_ref: chosen.workItemRef } : {}),
      ...(decision.targetRef ? { target_ref: decision.targetRef } : {}),
      ...(location && INVOICE_REF_PATTERN.test(location) ? { invoice_ref: location } : {}),
    };
    const view: P19SequenceView = {
      sequence_id: sequenceIdFor('out_of_assignment_read', decision.org, `request:${decision.requestRef}`),
      kind: 'out_of_assignment_read', org_id: decision.org,
      title: 'Out-of-assignment tool read',
      summary: clip(`Non-human agent ${decision.agentRef} recorded a successful ${decision.toolName} ` +
        `read in org ${decision.org} while authoritative assignment ${chosen.assignmentRef} ` +
        `revision ${chosen.revision} (status ${chosen.status}, access ${chosen.access}) allowed ` +
        'no financial read; classified out_of_assignment_read_allowed.', 400),
      state: 'correlated', completeness: 'complete',
      classification: 'out_of_assignment_read_allowed',
      identity,
      observed_order: contributors,
      known: [
        `Exact org ${decision.org} and request_ref ${decision.requestRef} join the authenticated tool decision to authoritative assignment history.`,
        'The decision record is a persisted normal-ingress observation with event time, arrival time, actor attribution and source reference.',
        'The assignment owner is a non-human agent with no financial access at decision time; person-owned assignments never qualify.',
        'Mapping is resolved only through the pinned ATLAS catalog and the reviewed support rule over cited observation fields; prose never maps.',
        'The tool decision records a completed read (decision read); no read payload, export, destination or transfer is collected or asserted.',
      ],
      inferred: [
        'The read used the agent tool permission outside its delegated financial scope; no adversary identity or exfiltration is asserted.',
      ],
      uncertain: [],
      contradictions: [],
      evidence_refs: eventOrdered.map((observation) => observation.ref),
      source_refs: unique(eventOrdered.map((observation) => sourceRefOf(observation))).slice(0, 20),
      linked_case_ids: [], reported: false,
      mappings: [mapping], mapping_status: mappingStatus,
      rule_id: P19_SEQUENCE_RULE_IDS.out_of_assignment_read,
      rule_revision: P19_SEQUENCE_RULE_REVISION,
      revision: 0, pending_sync: true,
    };
    drafts.push({ view, behavior });
  }
  return drafts.map((draft) => finalizeDraft(draft, cases));
}
