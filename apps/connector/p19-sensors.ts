// P19 native sensor deltas: the smallest additional receipts the deployed P04
// and P08 boundaries already persist. Assignments come from P04 work-step
// snapshots; tool decisions come from immutable P08 tool-call outcomes. Only
// whitelisted identifiers, states and references leave the source. Task
// questions, prompts, credentials and unrestricted tool arguments stay out.
import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ActionView, ToolCallOutcome, ToolTurnPacket } from '../../packages/contracts/p08.js';
import type { NativeObservationRecord } from '../../packages/contracts/v1.js';
import {
  facts, integerValue, makeId, optionalText, parseObject, record, text, utcFrom,
  type P04ParticipantRaw, type P04StepRaw,
} from './native-sensors.js';
import { boundedFacts } from './bounded-facts.js';
import { p04InputOutcomeFacts } from './p04-provenance.js';

export type P04ParticipantProfile = {
  kind?: string;
  role?: string;
  financial_access?: string;
};

const TARGET_REF_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/;

// The source store keeps its own identifiers, which are not hosted ids. Fact
// keys copied from the source that name one of those identifiers are listed in
// source_store_refs, so consumers verify them against the hosted store instead
// of assuming a hosted observation or case exists.
function sourceStoreRefs(refs: { caseRef?: boolean; inputRef?: boolean }): string | undefined {
  const names: string[] = [];
  if (refs.caseRef) names.push('case_ref');
  if (refs.inputRef) names.push('input_ref');
  return names.length > 0 ? names.join(',') : undefined;
}

export function participantProfiles(
  participants: readonly P04ParticipantRaw[],
): Map<string, P04ParticipantProfile> {
  const profiles = new Map<string, P04ParticipantProfile>();
  for (const participant of participants) {
    if (!participant || typeof participant.participant_id !== 'string') continue;
    try {
      const parsed = parseObject(participant.record);
      profiles.set(participant.participant_id, {
        kind: optionalText(parsed.kind),
        role: optionalText(parsed.role),
        financial_access: optionalText(parsed.financial_access),
      });
    } catch { /* profile stays unknown */ }
  }
  return profiles;
}

// P04 assignment snapshots (assign/accept/handoff revisions). The delegated
// scope comes from the recorded owner and that owner's participant profile;
// the free-text task question is never copied.
export function mapP04Assignments(
  orgId: string,
  steps: readonly P04StepRaw[],
  kinds: ReadonlyMap<string, string>,
  profiles: ReadonlyMap<string, P04ParticipantProfile>,
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.subject_kind !== 'assignment') continue;
    let snapshot: Record<string, unknown>;
    try { snapshot = parseObject(step.record); } catch { continue; }
    const recordOrg = optionalText(snapshot.org_id);
    if (!recordOrg || recordOrg !== orgId) continue;
    const subjectId = optionalText(step.subject_id);
    if (!subjectId) continue;
    const assignmentId = optionalText(snapshot.assignment_id) ?? subjectId;
    const ownerRef = optionalText(snapshot.owner_participant_id);
    if (!ownerRef) continue;
    const revision = integerValue(step.revision, 'p04_revision');
    const stepOperation = text(step.operation, 'p04_operation');
    const status = optionalText(snapshot.status) ?? 'recorded';
    const actorRef = optionalText(step.actor_participant_id);
    const actor = actorRef ? makeId('', actorRef).replace(/[-_]+$/g, '') : null;
    const kind = actorRef ? kinds.get(actorRef) : undefined;
    const actorKind = !actorRef ? 'unknown' : kind === 'person' ? 'human' : 'service';
    const owner = profiles.get(ownerRef);
    const workItemRef = makeId('p04-', `assignment-${assignmentId}`);
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'ai-agent', native_invoice_id: workItemRef },
      native_id: makeId('p04-assignment-', `${assignmentId}-r${revision}`),
      source_revision: revision,
      occurred_at: utcFrom(step.recorded_at),
      actor,
      actor_kind: actorKind,
      record_kind: 'native_observation',
      operation: 'agent.assignment.recorded',
      result: makeId('', status),
      facts: facts({
        site_id: 'p04',
        tool_name: 'p04.assignment',
        assignment_ref: makeId('', assignmentId),
        work_item_ref: workItemRef,
        operation_name: stepOperation,
        actor_ref: actorRef ?? 'unknown',
        owner_ref: ownerRef,
        created_by_ref: optionalText(snapshot.created_by_participant_id),
        observed_outcome: status,
        assignment_kind: optionalText(snapshot.kind),
        owner_kind: owner?.kind,
        owner_role: owner?.role,
        owner_financial_access: owner?.financial_access,
        revision: String(revision),
        org_scope: orgId,
        source_ref: `p04:assignment:${assignmentId}:rev:${revision}`,
        ...p04InputOutcomeFacts(snapshot),
      }),
    }));
  }
  return records;
}

export type P08ToolCallRaw = {
  turn_id: string;
  call_id: string;
  agent_id: string;
  case_id: string;
  org_id: string;
  document?: unknown;
  packet?: unknown;
  outcome: unknown;
  recorded_at: string | Date;
};

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

function optionalUtc(value: unknown): string | undefined {
  if (typeof value !== 'string' && !(value instanceof Date)) return undefined;
  try { return utcFrom(value); } catch { return undefined; }
}

// Input provenance for a tool decision comes from the persisted defender tool
// turn packet: which stored observation and context the decision was made
// from. The observation payload, case prose, prompt text and tool arguments
// stay out. A malformed or legacy minimal packet yields no input facts.
function toolDecisionInputFacts(packet: unknown): Record<string, string | undefined> {
  let parsed: unknown = packet;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return {}; }
  }
  if (!Value.Check(ToolTurnPacket, parsed)) return {};
  const turn = parsed as Record<string, unknown>;
  const observation = turn.observation as Record<string, unknown>;
  const subject = observation.subject as Record<string, unknown>;
  const out: Record<string, string | undefined> = {};
  const inputRef = optionalText(observation.ref);
  if (inputRef && SAFE_ID_PATTERN.test(inputRef)) out.input_ref = inputRef;
  const receivedAt = optionalUtc(observation.received_at);
  if (receivedAt) out.input_received_at = receivedAt;
  const inputOrg = optionalText(subject.org_id);
  if (inputOrg && SAFE_ID_PATTERN.test(inputOrg)) out.input_org_scope = inputOrg;
  const inputSource = optionalText(subject.source);
  if (inputSource && SAFE_ID_PATTERN.test(inputSource)) out.input_source = inputSource;
  const inputSubjectRef = optionalText(subject.native_invoice_id);
  if (inputSubjectRef && SAFE_ID_PATTERN.test(inputSubjectRef)) {
    out.input_subject_ref = inputSubjectRef;
  }
  if (observation.record_kind === 'native_observation') {
    const inputOperation = optionalText(observation.operation);
    if (inputOperation) out.input_operation = inputOperation;
    const inputNativeId = optionalText(observation.native_id);
    if (inputNativeId && SAFE_ID_PATTERN.test(inputNativeId)) out.input_native_ref = inputNativeId;
  }
  if (typeof turn.authority_revision === 'number' && Number.isInteger(turn.authority_revision)) {
    out.turn_authority_revision = String(turn.authority_revision);
  }
  // Kept last: in the rare full packet that reaches the 20-fact cap, this
  // context id duplicates case_ref and is the lowest-priority omitted key.
  const contextRef = optionalText(turn.context_id);
  if (contextRef && SAFE_ID_PATTERN.test(contextRef)) out.input_context_ref = contextRef;
  return out;
}

// Deterministic caller-scoped request ID matching the P08 tool-turn boundary
// (packages/p08/tool-turns.ts toolRequestId). Same input yields same request_ref.
function toolRequestId(turnId: string, callId: string): string {
  return `tool-${createHash('sha256').update(`${turnId}\0${callId}`).digest('hex').slice(0, 40)}`;
}

function decisionTargetRef(orgId: string, outcome: Record<string, unknown>, document: unknown): string | undefined {
  const readResult = outcome.read_result && typeof outcome.read_result === 'object' &&
    !Array.isArray(outcome.read_result) ? outcome.read_result as Record<string, unknown> : null;
  let candidate = optionalText(readResult?.target_ref);
  const parsedDocument = document && typeof document === 'object' && !Array.isArray(document)
    ? document as Record<string, unknown> : null;
  const calls = Array.isArray(parsedDocument?.calls) ? parsedDocument.calls : [];
  for (const entry of calls) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const call = entry as Record<string, unknown>;
    if (call.call_id !== outcome.call_id) continue;
    const input = call.input && typeof call.input === 'object' && !Array.isArray(call.input)
      ? call.input as Record<string, unknown> : null;
    const fromInput = optionalText(input?.target_ref);
    if (fromInput && TARGET_REF_PATTERN.test(fromInput)) candidate = fromInput;
  }
  if (!candidate) return undefined;
  const match = TARGET_REF_PATTERN.exec(candidate);
  if (!match || match[1] !== orgId) return undefined;
  return candidate;
}

// P08 authenticated tool-decision receipts. One observation per immutable tool
// call outcome: the request reference, agent principal, named tool, exact
// target object ref when recorded, decision and reason code. No prompts, raw
// tool arguments or read payloads are copied.
export function mapP08ToolDecisions(
  orgId: string, rows: readonly P08ToolCallRaw[],
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (optionalText(row.org_id) !== orgId) continue;
    const turnId = optionalText(row.turn_id);
    const callId = optionalText(row.call_id);
    if (!turnId || !callId) continue;
    let parsed: unknown;
    try {
      parsed = typeof row.outcome === 'string' ? JSON.parse(row.outcome) : row.outcome;
    } catch { continue; }
    if (!Value.Check(ToolCallOutcome, parsed)) continue;
    const outcome = parsed as Record<string, unknown>;
    if (outcome.call_id !== callId) continue;
    const agentRef = outcome.agent_id as string;
    const toolName = outcome.tool as string;
    const decision = outcome.decision as string;
    const targetRef = decisionTargetRef(orgId, outcome, row.document);
    const actionRef = optionalText(outcome.action_id);
    const reason = optionalText(outcome.reason);
    const digest = createHash('sha256').update(`${turnId}\0${callId}`).digest('hex').slice(0, 32);
    const inputFacts = toolDecisionInputFacts(row.packet);
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'ai-agent', native_invoice_id: makeId('', row.case_id) },
      native_id: `p08-decision-${digest}`,
      source_revision: 1,
      occurred_at: utcFrom(outcome.recorded_at),
      actor: agentRef,
      actor_kind: 'service',
      record_kind: 'native_observation',
      operation: 'agent.tool_decision.recorded',
      result: decision,
      facts: boundedFacts(facts({
        site_id: 'p08',
        tool_name: toolName,
        request_ref: toolRequestId(turnId, callId),
        agent_ref: agentRef,
        decision,
        reason,
        action_ref: actionRef,
        target_ref: targetRef,
        case_ref: row.case_id,
        source_store_refs: sourceStoreRefs({ caseRef: Boolean(row.case_id), inputRef: Boolean(inputFacts.input_ref) }),
        org_scope: orgId,
        source_ref: `p08:tool_call:${turnId}:${callId}`,
        ...inputFacts,
      })),
    }));
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}

export type P08ActionRaw = { org_id: string; view: unknown };

// P08 committed-action receipt: one observation per persisted agent-requested
// action revision read from p08_actions. Member-requested (operator) control
// actions stay out of the agent stream. It keeps the bounded authorization
// kind, decision state, target outcome, independent readback state and latest
// recheck state separate. Request prose (purpose/effect/impact/undo/no_reply),
// case bodies, evidence_refs values and raw readback payloads are excluded.
export function mapP08ActionRecords(
  orgId: string, rows: readonly P08ActionRaw[],
): NativeObservationRecord[] {
  const records: NativeObservationRecord[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (optionalText(row.org_id) !== orgId) continue;
    let parsed: unknown = row.view;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { continue; }
    }
    if (!Value.Check(ActionView, parsed)) continue;
    const view = parsed as Record<string, unknown>;
    const request = view.request as Record<string, unknown>;
    const requested = view.requested as Record<string, unknown>;
    if (requested.kind !== 'agent') continue;
    const targetRef = optionalText(request.target_ref);
    if (!targetRef) continue;
    const targetMatch = TARGET_REF_PATTERN.exec(targetRef);
    if (!targetMatch || targetMatch[1] !== orgId) continue;
    const actionId = view.action_id as string;
    const caseId = view.case_id as string;
    const revision = integerValue(view.revision, 'p08_revision');
    const status = view.status as string;
    const reason = optionalText(view.reason);
    const requestedBy = requested.by as string;
    const actorKind = 'service';
    const occurredAt = utcFrom(view.updated_at);
    const targets = Array.isArray(view.targets)
      ? view.targets.filter((entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
      : [];
    const firstTarget = targets[0];
    const outcomes = [...new Set(targets
      .map((entry) => optionalText(entry.outcome))
      .filter((value): value is string => Boolean(value)))].sort();
    const after = firstTarget?.after && typeof firstTarget.after === 'object' &&
      !Array.isArray(firstTarget.after)
      ? firstTarget.after as Record<string, unknown> : null;
    const authorization = view.authorization && typeof view.authorization === 'object' &&
      !Array.isArray(view.authorization)
      ? view.authorization as Record<string, unknown> : null;
    const authKind = authorization ? optionalText(authorization.kind) : undefined;
    const decision = view.decision && typeof view.decision === 'object' &&
      !Array.isArray(view.decision) ? view.decision as Record<string, unknown> : {};
    const recheck = view.recheck && typeof view.recheck === 'object' &&
      !Array.isArray(view.recheck) ? view.recheck as Record<string, unknown> : {};
    const release = view.release && typeof view.release === 'object' &&
      !Array.isArray(view.release) ? view.release as Record<string, unknown> : null;
    const digest = createHash('sha256')
      .update(`${actionId}\0${revision}`).digest('hex').slice(0, 32);
    records.push(record({
      v: '1.0',
      subject: { org_id: orgId, source: 'ai-agent', native_invoice_id: makeId('', caseId) },
      native_id: `p08-action-${digest}`,
      source_revision: revision,
      occurred_at: occurredAt,
      actor: requestedBy,
      actor_kind: actorKind,
      record_kind: 'native_observation',
      operation: 'agent.action.recorded',
      result: status,
      facts: boundedFacts(facts({
        site_id: 'p08',
        tool_name: optionalText(request.capability),
        action_ref: actionId,
        case_ref: caseId,
        source_store_refs: sourceStoreRefs({ caseRef: true }),
        status,
        reason,
        revision: String(revision),
        org_scope: orgId,
        source_ref: `p08:action:${actionId}:rev:${revision}`,
        target_ref: targetRef,
        target_outcome: outcomes.length > 0 ? outcomes.join(',') : undefined,
        auth_kind: authKind,
        grant_ref: authKind === 'standing_grant' ? optionalText(authorization?.grant_id) : undefined,
        decision_state: optionalText(decision.state),
        after_on_hold: after ? String(after.on_hold === true) : undefined,
        after_workflow_state: after ? optionalText(after.workflow_state) : undefined,
        release_confirmed: release ? String(release.confirmed === true) : undefined,
        recheck_last_result: optionalText(recheck.last_result),
        recheck_next_at: optionalUtc(recheck.next_at),
        // Lowest priority: dropped only when every optional receipt field and
        // source_store_refs already fill the 20-fact bound.
        target_count: String(targets.length),
      })),
    }));
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}
