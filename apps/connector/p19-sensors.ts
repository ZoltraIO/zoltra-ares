// P19 native sensor deltas: the smallest additional receipts the deployed P04
// and P08 boundaries already persist. Assignments come from P04 work-step
// snapshots; tool decisions come from immutable P08 tool-call outcomes. Only
// whitelisted identifiers, states and references leave the source. Task
// questions, prompts, credentials and unrestricted tool arguments stay out.
import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ToolCallOutcome } from '../../packages/contracts/p08.js';
import type { NativeObservationRecord } from '../../packages/contracts/v1.js';
import {
  facts, integerValue, makeId, optionalText, parseObject, record, text, utcFrom,
  type P04ParticipantRaw, type P04StepRaw,
} from './native-sensors.js';

export type P04ParticipantProfile = {
  kind?: string;
  role?: string;
  financial_access?: string;
};

const TARGET_REF_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/;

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
        subject_ref: `assignment:${assignmentId}`,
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
  outcome: unknown;
  recorded_at: string | Date;
};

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
      facts: facts({
        site_id: 'p08',
        tool_name: toolName,
        request_ref: toolRequestId(turnId, callId),
        agent_ref: agentRef,
        decision,
        reason,
        action_ref: actionRef,
        target_ref: targetRef,
        case_ref: row.case_id,
        org_scope: orgId,
        source_ref: `p08:tool_call:${turnId}:${callId}`,
      }),
    }));
  }
  return records.sort((left, right) => left.occurred_at === right.occurred_at
    ? left.native_id.localeCompare(right.native_id) : left.occurred_at.localeCompare(right.occurred_at));
}
