import { Id } from '../contracts/v1.js';
import type { Framework } from '../contracts/p07.js';
import { Value } from '@sinclair/typebox/value';
import {
  atlasTactics, atlasTechniques, attackTactics, attackTechniques, type CatalogTactic,
} from './catalog-data.js';

// Deployed native lab producers: the operations actually emitted by the
// connector mappers over real lab systems. Reconciliation and the buildable
// coverage floor both cite this register; no speculative producer is listed.
export type DeployedOperation = {
  source: string;
  operation: string;
  mode: 'exact' | 'prefix';
};

export const DEPLOYED_OPERATIONS: readonly DeployedOperation[] = [
  { source: 'erp', operation: 'erp.purchase_invoice.revision_recorded', mode: 'exact' },
  { source: 'identity', operation: 'identity.zammad.account_snapshot', mode: 'exact' },
  { source: 'identity', operation: 'identity.erpnext.account_snapshot', mode: 'exact' },
  { source: 'identity', operation: 'identity.keycloak.', mode: 'prefix' },
  { source: 'ticketing', operation: 'ticketing.ticket.article_recorded', mode: 'exact' },
  { source: 'mail', operation: 'mail.message.envelope_recorded', mode: 'exact' },
  { source: 'ai-agent', operation: 'agent.work_step.', mode: 'prefix' },
  { source: 'ai-agent', operation: 'agent.product_request.recorded', mode: 'exact' },
  { source: 'ai-agent', operation: 'agent.queue_transition.recorded', mode: 'exact' },
  { source: 'ai-agent', operation: 'agent.assignment.recorded', mode: 'exact' },
  { source: 'ai-agent', operation: 'agent.tool_decision.recorded', mode: 'exact' },
  { source: 'ai-agent', operation: 'agent.action.recorded', mode: 'exact' },
  { source: 'settlement', operation: 'settlement.', mode: 'prefix' },
];

export type TacticBuildabilitySpec = {
  framework: Framework;
  tactic_id: string;
  technique_id: string;
  producer: { source: string; operation: string; mode: 'exact' | 'prefix' } | null;
  required_fields: readonly string[];
  note: string;
};

// Buildable floor for every tactic in both pinned catalogs. Each row names one
// candidate technique from the pinned catalog, the deployed producer that could
// carry evidence, and the minimum observed fields that producer must persist.
// A row never fills a tactic cell: the coverage state stays governed by
// resolved linked detections, and the detail view shows which chain link is
// still missing.
export const TACTIC_BUILDABILITY: readonly TacticBuildabilitySpec[] = [
  {
    framework: 'attack-enterprise', tactic_id: 'TA0001', technique_id: 'T1078',
    producer: { source: 'identity', operation: 'identity.keycloak.', mode: 'prefix' },
    required_fields: ['operation', 'result', 'account_ref', 'source_ref'],
    note: 'Keycloak login and admin events record authentication outcomes; no request-identity-AI chain is captured.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0002', technique_id: 'T1059',
    producer: { source: 'ai-agent', operation: 'agent.work_step.', mode: 'prefix' },
    required_fields: ['operation', 'work_item_ref', 'actor_ref', 'observed_outcome', 'source_ref'],
    note: 'P04 and OpenRig receipts prove recorded work, not malicious instruction origin or host execution.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0003', technique_id: 'T1098',
    producer: { source: 'identity', operation: 'identity.', mode: 'prefix' },
    required_fields: ['operation', 'account_ref', 'role_names', 'active', 'source_ref'],
    note: 'Identity account snapshots are current state only; no factor-added or credential-change event is recorded.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0004', technique_id: 'T1548',
    producer: { source: 'identity', operation: 'identity.', mode: 'prefix' },
    required_fields: ['operation', 'account_ref', 'role_names', 'source_ref'],
    note: 'Current role snapshots are kept without prior state or role-change history, so escalation is not established.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0005', technique_id: 'T1070',
    producer: { source: 'ticketing', operation: 'ticketing.ticket.article_recorded', mode: 'exact' },
    required_fields: ['operation', 'result', 'ticket_ref', 'article_ref', 'source_ref'],
    note: 'Public ticket articles only; internal notes and audit-log deletions are not recorded.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0006', technique_id: 'T1555',
    producer: { source: 'identity', operation: 'identity.keycloak.', mode: 'prefix' },
    required_fields: ['operation', 'result', 'account_ref', 'source_ref'],
    note: 'Authentication events only; no secret-store read or credential theft telemetry is collected.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0007', technique_id: 'T1087',
    producer: { source: 'identity', operation: 'identity.', mode: 'prefix' },
    required_fields: ['operation', 'account_ref', 'source_ref'],
    note: 'Account snapshots are collected; account-listing request events are not recorded.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0008', technique_id: 'T1021',
    producer: { source: 'identity', operation: 'identity.keycloak.', mode: 'prefix' },
    required_fields: ['operation', 'account_ref', 'client_ref', 'source_ref'],
    note: 'No stable cross-app session or token chain is collected.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0009', technique_id: 'T1114.003',
    producer: { source: 'mail', operation: 'mail.message.envelope_recorded', mode: 'exact' },
    required_fields: ['operation', 'mailbox_ref', 'from_ref', 'recipient_refs', 'mail_message_ref', 'source_ref'],
    note: 'Envelope metadata only; message content, forwarding rules and bulk exports are excluded.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0010', technique_id: 'T1567',
    producer: { source: 'mail', operation: 'mail.message.envelope_recorded', mode: 'exact' },
    required_fields: ['operation', 'recipient_refs', 'to_count', 'cc_count', 'bcc_count', 'source_ref'],
    note: 'No outbound content, attachment or external destination transfer telemetry is collected.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0011', technique_id: 'T1071', producer: null,
    required_fields: [],
    note: 'No host egress, DNS or network session telemetry is collected.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0040', technique_id: 'T1565',
    producer: { source: 'settlement', operation: 'settlement.', mode: 'prefix' },
    required_fields: ['operation', 'payment_ref', 'invoice_ref', 'payment_status', 'settlement_status',
      'workflow_status', 'erp_mirror_status', 'source_ref'],
    note: 'Business effects and settlement statuses are observable; no causal adversarial AI chain is recorded. P19 operational-integrity findings never count here.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0042', technique_id: 'T1583', producer: null,
    required_fields: [],
    note: 'This activity happens outside Copperline, where the lab has no visibility.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0043', technique_id: 'T1595', producer: null,
    required_fields: [],
    note: 'No active-scanning or gateway enumeration telemetry is collected.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0112', technique_id: 'T1484', producer: null,
    required_fields: [],
    note: 'No logging-change, monitoring-control or telemetry-health events are collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0000', technique_id: 'AML.T0040', producer: null,
    required_fields: [],
    note: 'No model inference gateway source is deployed.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0001', technique_id: 'AML.T0065', producer: null,
    required_fields: [],
    note: 'No prompt variant, model adaptation or gateway telemetry is collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0002', technique_id: 'AML.T0006', producer: null,
    required_fields: [],
    note: 'No AI gateway or endpoint-enumeration telemetry is collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0003', technique_id: 'AML.T0002', producer: null,
    required_fields: [],
    note: 'This activity happens outside Copperline, where the lab has no visibility.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0004', technique_id: 'AML.T0093',
    producer: { source: 'identity', operation: 'identity.keycloak.', mode: 'prefix' },
    required_fields: ['operation', 'result', 'account_ref', 'source_ref'],
    note: 'Keycloak events record identity outcomes only; no complete request-identity-AI chain is captured.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0005', technique_id: 'AML.T0053',
    producer: { source: 'ai-agent', operation: 'agent.tool_decision.recorded', mode: 'exact' },
    required_fields: ['operation', 'agent_ref', 'tool_name', 'decision', 'request_ref', 'source_ref'],
    note: 'Recorded work alone proves no malicious instruction origin. Counts only when a real multi-record sequence joins an authoritative assignment, an allowed tool decision and an independent ERP effect readback.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0006', technique_id: 'AML.T0080', producer: null,
    required_fields: [],
    note: 'No before/after agent memory or configuration audit is collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0007', technique_id: 'AML.T0068', producer: null,
    required_fields: [],
    note: 'No model filter, prompt encoding or monitoring-control change events are collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0008', technique_id: 'AML.T0133',
    producer: { source: 'ai-agent', operation: 'agent.tool_decision.recorded', mode: 'exact' },
    required_fields: ['operation', 'agent_ref', 'tool_name', 'decision', 'reason', 'request_ref', 'source_ref'],
    note: 'Refused tool decisions for varied tools or reasons can show runtime capability probing. A single denial, input error or permitted read never counts; only a reviewed multi-record sequence linked to a case counts.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0009', technique_id: 'AML.T0085.001',
    producer: { source: 'ai-agent', operation: 'agent.tool_decision.recorded', mode: 'exact' },
    required_fields: ['operation', 'agent_ref', 'tool_name', 'decision', 'target_ref', 'request_ref', 'source_ref'],
    note: 'A successful bill read outside the delegated assignment can show tool-based collection. P04 produces a none-access non-human assignment only through its supervised support_worker role; person and customer assignments never count. No export, payload, destination or transfer is collected; only a reviewed multi-record sequence linked to a case counts.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0010', technique_id: 'AML.T0086',
    producer: { source: 'mail', operation: 'mail.message.envelope_recorded', mode: 'exact' },
    required_fields: ['operation', 'recipient_refs', 'mail_message_ref', 'source_ref'],
    note: 'No outbound content, attachment or transfer destination telemetry is collected; tool-decision receipts record attempts, not exfiltrated volume.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0011', technique_id: 'AML.T0034',
    producer: { source: 'settlement', operation: 'settlement.', mode: 'prefix' },
    required_fields: ['operation', 'payment_ref', 'amount_minor', 'currency', 'settlement_status', 'source_ref'],
    note: 'Business effects are observable without a causal adversarial AI chain; operational-integrity findings never count here.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0012', technique_id: 'AML.T0053',
    producer: { source: 'identity', operation: 'identity.', mode: 'prefix' },
    required_fields: ['operation', 'account_ref', 'role_names', 'source_ref'],
    note: 'Current account role snapshots only; no role-change history. P19 out-of-assignment findings are scope findings and never count toward tactic coverage.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0013', technique_id: 'AML.T0083', producer: null,
    required_fields: [],
    note: 'No secret-store read or credential theft mechanism telemetry is collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0014', technique_id: 'AML.T0096', producer: null,
    required_fields: [],
    note: 'No network egress, DNS or remote-control session telemetry is collected.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0015', technique_id: 'AML.T0012', producer: null,
    required_fields: [],
    note: 'No stable cross-app session or token chain telemetry is collected.',
  },
];

const tacticSets: Record<Framework, Map<string, CatalogTactic>> = {
  'attack-enterprise': new Map(attackTactics.map((entry) => [entry.id, entry])),
  atlas: new Map(atlasTactics.map((entry) => [entry.id, entry])),
};
const techniqueTactics: Record<Framework, Map<string, readonly string[]>> = {
  'attack-enterprise': new Map(attackTechniques.map((entry) => [entry.id, entry.tactics])),
  atlas: new Map(atlasTechniques.map((entry) => [entry.id, entry.tactics])),
};

export function producerMatches(
  producer: { operation: string; mode: 'exact' | 'prefix' } | null, operation: string,
): boolean {
  if (!producer) return false;
  return producer.mode === 'exact' ? operation === producer.operation : operation.startsWith(producer.operation);
}

// True only when the deployed mapper register actually emits this source and
// operation (exact matches or a deployed prefix). An unreconciled detector
// predicate naming a source that exists is still not a supported rule.
export function isDeployedOperation(source: string, operation: string): boolean {
  return DEPLOYED_OPERATIONS.some((entry) =>
    entry.source === source && producerMatches(entry, operation));
}

export function buildabilityFor(framework: Framework, tacticId: string): TacticBuildabilitySpec {
  const spec = TACTIC_BUILDABILITY.find((entry) => entry.framework === framework && entry.tactic_id === tacticId);
  if (!spec) throw new Error(`Missing buildability spec for ${framework}:${tacticId}`);
  return spec;
}

export function validateBuildability(): void {
  const seen = new Set<string>();
  for (const spec of TACTIC_BUILDABILITY) {
    const key = `${spec.framework}:${spec.tactic_id}`;
    if (seen.has(key)) throw new Error('invalid_buildability_register');
    seen.add(key);
    if (!tacticSets[spec.framework].has(spec.tactic_id)) throw new Error('invalid_buildability_register');
    const tactics = techniqueTactics[spec.framework].get(spec.technique_id);
    if (!tactics || !tactics.includes(spec.tactic_id)) throw new Error('invalid_buildability_register');
    if (!spec.note.trim() || spec.note.length > 400 || spec.note.includes('%')) {
      throw new Error('invalid_buildability_register');
    }
    if (new Set(spec.required_fields).size !== spec.required_fields.length ||
        spec.required_fields.length > 20 ||
        spec.required_fields.some((field) => !Value.Check(Id, field))) {
      throw new Error('invalid_buildability_register');
    }
    if (spec.producer === null) {
      if (spec.required_fields.length !== 0) throw new Error('invalid_buildability_register');
      continue;
    }
    if (!Value.Check(Id, spec.producer.source) || spec.required_fields.length === 0 ||
        !DEPLOYED_OPERATIONS.some((op) => op.source === spec.producer!.source) ||
        !DEPLOYED_OPERATIONS.some((op) => op.source === spec.producer!.source &&
          producerMatches(spec.producer, op.operation))) {
      throw new Error('invalid_buildability_register');
    }
  }
  for (const framework of ['attack-enterprise', 'atlas'] as const) {
    const expected = tacticsForFramework(framework);
    for (const tactic of expected) {
      if (!seen.has(`${framework}:${tactic.id}`)) throw new Error('invalid_buildability_register');
    }
  }
  if (TACTIC_BUILDABILITY.length !== 31) throw new Error('invalid_buildability_register');
}

function tacticsForFramework(framework: Framework): readonly CatalogTactic[] {
  return framework === 'attack-enterprise' ? attackTactics : atlasTactics;
}
