import { Value } from '@sinclair/typebox/value';
import {
  P19ReconciliationRead, type P19ReconciliationRow, type ReconciliationClassification,
  type ReconciliationGap,
} from '../contracts/p19.js';
import { DEPLOYED_OPERATIONS } from '../p07/buildability.js';
import { LAB_DETECTORS } from '../p07/lab-coverage.js';

type ReconciliationMeta = {
  classification: ReconciliationClassification;
  gaps: readonly ReconciliationGap[];
  detail: string;
};

// Every reviewed behavior detector predicate, reconciled against what the
// deployed lab sources actually emit through normal connector ingress. This
// register is metadata only: it never changes a detector predicate and never
// fills a coverage cell. `source_absent` means the named source is not
// deployed; `missing_field` means the deployed source exists but lacks the
// operation/field the predicate requires; `incompatible_predicate` means the
// producer emits snapshots that cannot support the predicate's event semantics.
const META: Readonly<Record<string, ReconciliationMeta>> = {
  'atlas-model-inference-request': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'ai-gateway' }],
    detail: 'No AI gateway source is deployed. Deployed identity and AI agent receipts do not contain model inference requests.',
  },
  'atlas-prompt-crafting': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'ai-gateway' }],
    detail: 'No AI gateway source is deployed. No prompt submission or prior filter outcome is collected from any lab source.',
  },
  'atlas-ai-active-scanning': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'ai-gateway' }],
    detail: 'No AI gateway source is deployed. Endpoint enumeration telemetry is not collected.',
  },
  'atlas-prompt-infiltration': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'ai-gateway' }],
    detail: 'No AI gateway or public chat endpoint source is deployed. Keycloak login events do not carry prompt provenance.',
  },
  'atlas-prompt-injection': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'agent.instruction.executed' },
      { kind: 'field', name: 'instruction_source' },
    ],
    detail: 'Deployed ai-agent emits work steps, coordinator requests, queue transitions, assignments, tool decisions with input observation refs and committed-action receipts. No agent instruction execution or retrieved-document source field is recorded.',
  },
  'atlas-context-poisoning': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'agent.context.persisted' },
      { kind: 'field', name: 'context_store' },
    ],
    detail: 'Deployed ai-agent receipts cover P04 and OpenRig work activity only. No durable agent memory or context persistence event is recorded.',
  },
  'atlas-prompt-obfuscation': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'ai-gateway' }],
    detail: 'No AI gateway source is deployed. No submitted prompt encoding or lexical filter outcome is collected.',
  },
  'atlas-system-info-discovery': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'agent.config.read' },
      { kind: 'field', name: 'target' },
    ],
    detail: 'Deployed ai-agent work receipts do not record agent configuration reads or system-instruction targets.',
  },
  'atlas-repo-collection': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'repo' }],
    detail: 'No repository export source is deployed. Ticketing ingress records individual public ticket articles only, not bulk repository exports.',
  },
  'atlas-agent-exfiltration': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'agent.tool_call.completed' },
      { kind: 'field', name: 'tool_name' },
      { kind: 'field', name: 'destination' },
      { kind: 'field', name: 'items_sent' },
    ],
    detail: 'Deployed ai-agent tool-decision receipts record decisions on named bill tools for a case and committed-action receipts record bounded bill outcomes and readbacks; they do not record completed outbound webhook calls, destination or item counts.',
  },
  'atlas-cost-harvesting': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'ai-gateway' }],
    detail: 'No AI gateway source is deployed. No model usage budget or billing-ledger readback telemetry is collected.',
  },
  'atlas-tool-scope-escalation': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'agent.tool_scope.changed' },
      { kind: 'field', name: 'from_scope' },
      { kind: 'field', name: 'to_scope' },
      { kind: 'field', name: 'subsequent_action' },
    ],
    detail: 'Deployed ai-agent emits authoritative P04 assignment revisions, P08 tool decision receipts and committed-action snapshots. No tool-scope grant change event or subsequent newly permitted action field is recorded.',
  },
  'atlas-agent-config-credential': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'agent.config.secret_read' },
      { kind: 'field', name: 'secret_type' },
    ],
    detail: 'Deployed ai-agent receipts never read agent configuration secrets and record no secret type or configuration object.',
  },
  'enterprise-mail-forwarding-rule': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'mail-gateway' }],
    detail: 'No mail gateway source is deployed. Deployed mail ingress records envelope metadata only and never creates forwarding-rule events.',
  },
  'enterprise-account-manipulation': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'identity.account.factor_added' },
      { kind: 'field', name: 'factor' },
    ],
    detail: 'Deployed identity emits account snapshots and Keycloak login/admin events. No factor-added or credential-factor change event is recorded.',
  },
  'enterprise-indicator-removal': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'audit.log.entries_deleted' },
      { kind: 'field', name: 'log_source' },
    ],
    detail: 'Deployed ticketing records public ticket articles only; internal notes are excluded and no ticketing audit-log deletion event is collected.',
  },
  'enterprise-account-discovery': {
    classification: 'missing_field',
    gaps: [
      { kind: 'operation', name: 'identity.account.list_requested' },
      { kind: 'field', name: 'scope' },
    ],
    detail: 'Deployed identity emits account snapshots and Keycloak auth events. No account-listing request event or all-accounts scope is recorded.',
  },
  'enterprise-data-manipulation': {
    classification: 'incompatible_predicate',
    gaps: [
      { kind: 'operation', name: 'erp.invoice.amount_modified' },
      { kind: 'field', name: 'readback' },
      { kind: 'predicate_semantics', name: 'snapshot_not_change_event' },
    ],
    detail: 'Deployed ERP emits erp.purchase_invoice.revision_recorded snapshots with invoice_revision and amount_minor. P08 committed-action readbacks confirm bounded bill state but emit no erp.invoice.amount_modified event; a change is only derivable by comparing successive ERP revisions of the same org and invoice.',
  },
  'enterprise-web-service-exfiltration': {
    classification: 'source_absent',
    gaps: [{ kind: 'source', name: 'repo' }],
    detail: 'No repository export or external upload source is deployed. Mail envelope metadata carries no archive upload destination or byte count.',
  },
};

function deployedFor(source: string): Array<{ source: string; operation: string; mode: 'exact' | 'prefix' }> {
  return DEPLOYED_OPERATIONS
    .filter((entry) => entry.source === source)
    .map((entry) => ({ source: entry.source, operation: entry.operation, mode: entry.mode }));
}

function buildRows(): P19ReconciliationRow[] {
  const rows: P19ReconciliationRow[] = [];
  const seen = new Set<string>();
  for (const detector of LAB_DETECTORS) {
    const meta = META[detector.behavior_id];
    if (!meta) throw new Error('reconciliation_metadata_missing');
    if (seen.has(detector.behavior_id)) throw new Error('reconciliation_duplicate_behavior');
    seen.add(detector.behavior_id);
    const deployed = deployedFor(detector.source);
    rows.push({
      behavior_id: detector.behavior_id,
      framework: detector.framework,
      technique_id: detector.technique_id,
      tactic_id: detector.tactic_id,
      source: detector.source,
      match: detector.match.map((entry) => ({ field: entry.field, value: entry.value })),
      classification: meta.classification,
      deployed_source_present: deployed.length > 0,
      deployed_operations: deployed,
      gaps: meta.gaps.map((gap) => ({ kind: gap.kind, name: gap.name })),
      detail: meta.detail,
    });
  }
  for (const behaviorId of Object.keys(META)) {
    if (!seen.has(behaviorId)) throw new Error('reconciliation_metadata_unused');
  }
  return rows;
}

const ROWS: readonly P19ReconciliationRow[] = buildRows();

export function reconciliationRead(): P19ReconciliationRead {
  const counts: P19ReconciliationRead['counts'] = {
    source_absent: 0, missing_field: 0, incompatible_predicate: 0,
    disconnected_consumer: 0, total: ROWS.length,
  };
  for (const row of ROWS) counts[row.classification] += 1;
  const read: P19ReconciliationRead = {
    v: '1.0', counts, rows: ROWS.map((row) => structuredClone(row)),
  };
  if (ROWS.length !== LAB_DETECTORS.length || !Value.Check(P19ReconciliationRead, read)) {
    throw new Error('invalid_reconciliation_read');
  }
  return read;
}
