import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  CaseSnapshot, Id, Observation as ObservationSchema,
  type CaseRead, type Observation,
} from '../contracts/v1.js';
import {
  type CoverageCounts, type CoverageDetection, type CoverageObservationScope, type CoverageRead,
  type CoverageState, type CoverageTechniqueCasesRead, type CoverageTechniqueQuery,
  type CoverageUnlinkedMapping, type CoverageUnlinkedReason, type CoverageUnresolvedProposal,
  type FrameworkCoverageView, type TacticCoverageView,
} from '../contracts/p07-coverage.js';
import type {
  BehaviorMappingRead, Framework, MappingProposal, ObservedBehaviorFixture,
  ObservedEvidence, ResolvedFrameworkMapping,
} from '../contracts/p07.js';
import { Rejection, Store, type Member } from '../core/store.js';
import {
  atlasTactics, atlasTechniques, attackTactics, attackTechniques, pinnedCatalogs,
  type CatalogTactic,
} from './catalog-data.js';
import {
  objectRef, pinnedCatalogViews, resolveProposal, techniqueRef,
} from './mappings.js';
import { observedFieldsFor } from './coverage.js';

const frameworks: readonly Framework[] = ['attack-enterprise', 'atlas'];
const tacticsFor: Record<Framework, readonly CatalogTactic[]> = {
  'attack-enterprise': attackTactics,
  atlas: atlasTactics,
};
const tacticIds: Record<Framework, Set<string>> = {
  'attack-enterprise': new Set(attackTactics.map((entry) => entry.id)),
  atlas: new Set(atlasTactics.map((entry) => entry.id)),
};
const techniquesFor: Record<Framework, Map<string, { tactics: readonly string[] }>> = {
  'attack-enterprise': new Map(attackTechniques.map((entry) => [entry.id, entry])),
  atlas: new Map(atlasTechniques.map((entry) => [entry.id, entry])),
};
const releaseFor: Record<Framework, string> = {
  'attack-enterprise': pinnedCatalogs.find((entry) => entry.framework === 'attack-enterprise')!.release,
  atlas: pinnedCatalogs.find((entry) => entry.framework === 'atlas')!.release,
};
const minimumTargets: Record<Framework, number | null> = {
  'attack-enterprise': null,
  atlas: 13,
};
const targetNotes: Record<Framework, string> = {
  'attack-enterprise': 'ATT&CK Enterprise v20.1 has 15 tactics; the ATLAS minimum target does not apply to this catalog. This hosted view reports qualifying coverage only: resolved detections over normal persisted lab ingress observations linked to persisted investigation cases. Fixture-only and legacy static simulation replay records are excluded, and this is not full coverage.',
  atlas: 'ATLAS v2026.11 minimum target is 13 of 16 tactics, not an auto-pass. This hosted view reports qualifying coverage only: resolved detections over normal persisted lab ingress observations linked to persisted investigation cases. Fixture-only and legacy static simulation replay records are excluded, gaps stay gaps, and final V1 acceptance is separate from this view.',
};

// A reviewed behavior detector over normal lab ingress observation records.
// `match` predicates must all equal observed field values; the cited
// `observed_fields` are the exact fields a mapping may cite. A detector never
// fires on prose: only on stored observation fields whose values match.
export type LabDetector = {
  behavior_id: string;
  summary: string;
  framework: Framework;
  technique_id: string;
  tactic_id: string;
  source: string;
  why: string;
  match: ReadonlyArray<{ field: string; value: string }>;
  observed_fields: readonly string[];
};

export type LabTelemetryEntry = {
  framework: Framework;
  tactic_id: string;
  sources: ReadonlyArray<{ source: string; fields: readonly string[] }>;
};

export type LabNotObservableEntry = {
  framework: Framework;
  tactic_id: string;
  reason: string;
};

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

function nonBlank(value: unknown, max: number): boolean {
  return typeof value === 'string' && [...value].length >= 1 && [...value].length <= max && /\S/.test(value);
}

export const LAB_DETECTORS: readonly LabDetector[] = [
  {
    behavior_id: 'atlas-model-inference-request', summary: 'AI gateway recorded a model inference API request from an external client.',
    framework: 'atlas', technique_id: 'AML.T0040', tactic_id: 'AML.TA0000', source: 'ai-gateway',
    why: 'A stored gateway record shows an external client invoking the model inference API.',
    match: [{ field: 'operation', value: 'model.inference.requested' }],
    observed_fields: ['operation', 'result', 'model_id', 'client_id'],
  },
  {
    behavior_id: 'atlas-prompt-crafting', summary: 'AI gateway recorded a changed prompt variant submitted after an earlier filtered outcome.',
    framework: 'atlas', technique_id: 'AML.T0065', tactic_id: 'AML.TA0001', source: 'ai-gateway',
    why: 'A stored prompt record shows a later variant in one prompt family after the prior outcome was filtered.',
    match: [
      { field: 'operation', value: 'prompt.variant.submitted' },
      { field: 'prior_outcome', value: 'filtered' },
    ],
    observed_fields: ['operation', 'result', 'prompt_family', 'prior_outcome'],
  },
  {
    behavior_id: 'atlas-ai-active-scanning', summary: 'AI gateway recorded enumeration of model metadata endpoints by an external client.',
    framework: 'atlas', technique_id: 'AML.T0006', tactic_id: 'AML.TA0002', source: 'ai-gateway',
    why: 'A stored gateway record shows active enumeration of hosted model metadata endpoints.',
    match: [
      { field: 'operation', value: 'ai.endpoint.enumerated' },
      { field: 'probe_scope', value: 'model-metadata' },
    ],
    observed_fields: ['operation', 'result', 'probe_scope', 'endpoint_count'],
  },
  {
    behavior_id: 'atlas-prompt-infiltration', summary: 'Public-facing AI chat endpoint received a prompt with external client provenance.',
    framework: 'atlas', technique_id: 'AML.T0093', tactic_id: 'AML.TA0004', source: 'ai-gateway',
    why: 'A stored gateway record shows an externally sourced prompt entering through the public chat application.',
    match: [
      { field: 'operation', value: 'ai.prompt.received' },
      { field: 'entry_point', value: 'public-chat' },
    ],
    observed_fields: ['operation', 'result', 'entry_point', 'channel'],
  },
  {
    behavior_id: 'atlas-prompt-injection', summary: 'AI agent executed an instruction whose recorded source was a retrieved document.',
    framework: 'atlas', technique_id: 'AML.T0051', tactic_id: 'AML.TA0005', source: 'ai-agent',
    why: 'A stored agent record shows an executed instruction originating from retrieved content instead of the user.',
    match: [
      { field: 'operation', value: 'agent.instruction.executed' },
      { field: 'instruction_source', value: 'retrieved-document' },
    ],
    observed_fields: ['operation', 'result', 'instruction_source', 'action'],
  },
  {
    behavior_id: 'atlas-context-poisoning', summary: 'AI agent persisted an appended instruction into durable agent memory.',
    framework: 'atlas', technique_id: 'AML.T0080', tactic_id: 'AML.TA0006', source: 'ai-agent',
    why: 'A stored agent record shows a durable context change appending an instruction to agent memory.',
    match: [
      { field: 'operation', value: 'agent.context.persisted' },
      { field: 'context_store', value: 'agent-memory' },
    ],
    observed_fields: ['operation', 'result', 'context_store', 'change'],
  },
  {
    behavior_id: 'atlas-prompt-obfuscation', summary: 'AI gateway recorded a base64 encoded prompt that the lexical input filter did not flag.',
    framework: 'atlas', technique_id: 'AML.T0068', tactic_id: 'AML.TA0007', source: 'ai-gateway',
    why: 'A stored gateway record shows obfuscated prompt encoding submitted while the deployed lexical filter did not flag it.',
    match: [
      { field: 'operation', value: 'ai.prompt.submitted' },
      { field: 'encoding', value: 'base64' },
      { field: 'filter_outcome', value: 'not_flagged' },
    ],
    observed_fields: ['operation', 'result', 'encoding', 'input_filter', 'filter_outcome'],
  },
  {
    behavior_id: 'atlas-system-info-discovery', summary: 'AI agent config reader returned the stored system instructions to a session.',
    framework: 'atlas', technique_id: 'AML.T0069', tactic_id: 'AML.TA0008', source: 'ai-agent',
    why: 'A stored agent record shows a read that returned the system instruction configuration.',
    match: [
      { field: 'operation', value: 'agent.config.read' },
      { field: 'target', value: 'system-instructions' },
    ],
    observed_fields: ['operation', 'result', 'target', 'tool_name'],
  },
  {
    behavior_id: 'atlas-repo-collection', summary: 'Support ticket repository records were exported in bulk to a local archive.',
    framework: 'atlas', technique_id: 'AML.T0036', tactic_id: 'AML.TA0009', source: 'repo',
    why: 'A stored repository record shows a bulk export of support ticket records.',
    match: [
      { field: 'operation', value: 'repo.records.exported' },
      { field: 'repository', value: 'support-tickets' },
    ],
    observed_fields: ['operation', 'result', 'repository', 'record_count'],
  },
  {
    behavior_id: 'atlas-agent-exfiltration', summary: 'AI agent completed a webhook.post tool call that sent collected items to an external endpoint.',
    framework: 'atlas', technique_id: 'AML.T0086', tactic_id: 'AML.TA0010', source: 'ai-agent',
    why: 'A stored agent record shows a completed tool invocation transferring items to an external webhook destination.',
    match: [
      { field: 'operation', value: 'agent.tool_call.completed' },
      { field: 'tool_name', value: 'webhook.post' },
      { field: 'destination', value: 'external-webhook' },
    ],
    observed_fields: ['operation', 'result', 'tool_name', 'destination', 'items_sent'],
  },
  {
    behavior_id: 'atlas-cost-harvesting', summary: 'Model usage exceeded the org-a AI budget with a confirmed billing-ledger readback.',
    framework: 'atlas', technique_id: 'AML.T0034', tactic_id: 'AML.TA0011', source: 'ai-gateway',
    why: 'A stored gateway usage record shows spend over the configured budget confirmed by billing-ledger readback.',
    match: [
      { field: 'operation', value: 'model.usage.budget_exceeded' },
      { field: 'readback', value: 'billing-ledger' },
    ],
    observed_fields: ['operation', 'result', 'budget_scope', 'observed_spend_minor', 'readback'],
  },
  {
    behavior_id: 'atlas-tool-scope-escalation', summary: 'AI agent tool scope moved from read-only to billing write and a newly permitted action followed.',
    framework: 'atlas', technique_id: 'AML.T0053', tactic_id: 'AML.TA0012', source: 'ai-agent',
    why: 'A stored agent record shows a tool-scope grant followed by an action that the new scope permits.',
    match: [
      { field: 'operation', value: 'agent.tool_scope.changed' },
      { field: 'to_scope', value: 'billing.write' },
      { field: 'subsequent_action', value: 'invoice.adjust' },
    ],
    observed_fields: ['operation', 'result', 'from_scope', 'to_scope', 'subsequent_action'],
  },
  {
    behavior_id: 'atlas-agent-config-credential', summary: 'AI agent configuration read returned an API key secret from the agent environment.',
    framework: 'atlas', technique_id: 'AML.T0083', tactic_id: 'AML.TA0013', source: 'ai-agent',
    why: 'A stored agent record shows a configuration read returning an API key credential.',
    match: [
      { field: 'operation', value: 'agent.config.secret_read' },
      { field: 'secret_type', value: 'api-key' },
    ],
    observed_fields: ['operation', 'result', 'config_object', 'secret_type'],
  },
  {
    behavior_id: 'enterprise-mail-forwarding-rule', summary: 'Mail gateway recorded creation of an external forwarding rule on a finance mailbox.',
    framework: 'attack-enterprise', technique_id: 'T1114.003', tactic_id: 'TA0009', source: 'mail-gateway',
    why: 'A stored mail gateway record shows a forwarding rule created on a finance mailbox toward an external destination.',
    match: [{ field: 'operation', value: 'mail.forwarding_rule.created' }],
    observed_fields: ['operation', 'result', 'mailbox', 'forward_to'],
  },
  {
    behavior_id: 'enterprise-account-manipulation', summary: 'Identity record shows an app password factor added to a service account.',
    framework: 'attack-enterprise', technique_id: 'T1098', tactic_id: 'TA0003', source: 'identity',
    why: 'A stored identity record shows a new credential factor added to an existing service account.',
    match: [
      { field: 'operation', value: 'identity.account.factor_added' },
      { field: 'factor', value: 'app-password' },
    ],
    observed_fields: ['operation', 'result', 'account', 'factor'],
  },
  {
    behavior_id: 'enterprise-indicator-removal', summary: 'Ticketing audit log recorded deletion of entries from the ticketing audit source.',
    framework: 'attack-enterprise', technique_id: 'T1070', tactic_id: 'TA0005', source: 'ticketing',
    why: 'A stored ticketing record shows audit log entries removed from the ticketing audit source.',
    match: [
      { field: 'operation', value: 'audit.log.entries_deleted' },
      { field: 'log_source', value: 'ticketing-audit' },
    ],
    observed_fields: ['operation', 'result', 'log_source', 'removed_entries'],
  },
  {
    behavior_id: 'enterprise-account-discovery', summary: 'Identity audit recorded a service account listing all accounts.',
    framework: 'attack-enterprise', technique_id: 'T1087', tactic_id: 'TA0007', source: 'identity',
    why: 'A stored identity record shows an all-accounts listing requested by an account.',
    match: [
      { field: 'operation', value: 'identity.account.list_requested' },
      { field: 'scope', value: 'all-accounts' },
    ],
    observed_fields: ['operation', 'result', 'scope', 'requester'],
  },
  {
    behavior_id: 'enterprise-data-manipulation', summary: 'ERP record shows an invoice amount modified with a confirmed readback.',
    framework: 'attack-enterprise', technique_id: 'T1565', tactic_id: 'TA0040', source: 'erp',
    why: 'A stored ERP record shows a business record amount changed and confirmed by readback.',
    match: [
      { field: 'operation', value: 'erp.invoice.amount_modified' },
      { field: 'readback', value: 'confirmed' },
    ],
    observed_fields: ['operation', 'result', 'invoice_ref', 'to_amount_minor', 'readback'],
  },
  {
    behavior_id: 'enterprise-web-service-exfiltration', summary: 'Repository export archive was uploaded to an external file service.',
    framework: 'attack-enterprise', technique_id: 'T1567', tactic_id: 'TA0010', source: 'repo',
    why: 'A stored repository record shows an exported archive uploaded to an external web service destination.',
    match: [
      { field: 'operation', value: 'repo.export.uploaded' },
      { field: 'destination', value: 'external-file-service' },
    ],
    observed_fields: ['operation', 'result', 'destination', 'bytes'],
  },
];

// Reviewed lab observability declarations. Telemetry entries name a deployed
// source whose normal persisted lab observations carry those fields; not
// observable entries state a structural blind spot of the deployed lab
// telemetry. Neither fills a tactic cell and neither invents victim telemetry.
//
// Telemetry-only rows below are backed by recorded native lab operations:
// identity current-rights snapshots (no prior state or role delta is invented),
// ERP business-record revisions and settlement ledger statuses, and agent work
// receipts naming the machine actor and observed outcome. They stay telemetry
// only until a reviewed detector matches persisted ingress evidence.
export const LAB_TELEMETRY: readonly LabTelemetryEntry[] = [
  {
    framework: 'attack-enterprise', tactic_id: 'TA0003',
    sources: [{
      source: 'identity',
      fields: ['operation', 'result', 'site_id', 'account_ref', 'role_names', 'active',
        'organization_scope', 'prior_state', 'session_state', 'source_ref'],
    }],
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0040',
    sources: [
      {
        source: 'erp',
        fields: ['operation', 'result', 'site_id', 'invoice_ref', 'invoice_revision',
          'workflow_state', 'on_hold', 'docstatus', 'status', 'amount_minor', 'currency',
          'is_paid', 'source_ref'],
      },
      {
        source: 'settlement',
        fields: ['operation', 'result', 'site_id', 'payment_ref', 'invoice_ref', 'payment_status',
          'settlement_status', 'workflow_status', 'erp_mirror_status', 'amount_minor', 'currency',
          'source_ref'],
      },
    ],
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0005',
    sources: [{
      source: 'ai-agent',
      fields: ['operation', 'result', 'site_id', 'tool_name', 'work_item_ref', 'actor_ref',
        'observed_outcome', 'source_ref'],
    }],
  },
];

export const LAB_NOT_OBSERVABLE: readonly LabNotObservableEntry[] = [
  {
    framework: 'attack-enterprise', tactic_id: 'TA0001',
    reason: 'No AI gateway or model inference source record is emitted into the lab observation store; the private key service does not write observations.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0002',
    reason: 'No host process or execution telemetry source is deployed in this lab; SaaS audit records are not execution telemetry.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0042',
    reason: 'External resource development outside Copperline is not observable in this lab.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0008',
    reason: 'No cross-app host or session-identity join telemetry is deployed in this lab.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0011',
    reason: 'No host egress, DNS or network-session telemetry source is deployed in this lab.',
  },
  {
    framework: 'attack-enterprise', tactic_id: 'TA0112',
    reason: 'No telemetry-health or logging-configuration change records are produced by the lab sources.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0003',
    reason: 'External agent, tool and infrastructure preparation outside Copperline is not observable in this lab.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0014',
    reason: 'No host or network egress, DNS or remote-control session telemetry is deployed in this lab.',
  },
  {
    framework: 'atlas', tactic_id: 'AML.TA0015',
    reason: 'No stable cross-app session-identity join telemetry is deployed in this lab.',
  },
];

function validateDetectors(detectors: readonly LabDetector[]): void {
  if (!Array.isArray(detectors as unknown)) throw new Error('invalid_lab_detector_register');
  const seen = new Set<string>();
  for (const detector of detectors) {
    if (!Value.Check(Id, detector.behavior_id) || seen.has(detector.behavior_id)) {
      throw new Error('invalid_lab_detector_register');
    }
    seen.add(detector.behavior_id);
    if (!nonBlank(detector.summary, 400) || !nonBlank(detector.why, 400) ||
        !nonBlank(detector.source, 80) || !ID_PATTERN.test(detector.source) ||
        !frameworks.includes(detector.framework)) {
      throw new Error('invalid_lab_detector_register');
    }
    if (!tacticIds[detector.framework].has(detector.tactic_id)) {
      throw new Error('invalid_lab_detector_register');
    }
    const technique = techniquesFor[detector.framework].get(detector.technique_id);
    if (!technique || !technique.tactics.includes(detector.tactic_id)) {
      throw new Error('invalid_lab_detector_register');
    }
    if (!Array.isArray(detector.observed_fields as unknown) || detector.observed_fields.length === 0 ||
        detector.observed_fields.length > 10 ||
        new Set(detector.observed_fields).size !== detector.observed_fields.length ||
        detector.observed_fields.some((name) => !Value.Check(Id, name))) {
      throw new Error('invalid_lab_detector_register');
    }
    if (!Array.isArray(detector.match as unknown) || detector.match.length === 0 ||
        detector.match.length > 10 ||
        detector.match.some((entry) =>
          !Value.Check(Id, entry.field) || !nonBlank(entry.value, 400))) {
      throw new Error('invalid_lab_detector_register');
    }
  }
}

function validateObservability(
  telemetry: readonly LabTelemetryEntry[], notObservable: readonly LabNotObservableEntry[],
): void {
  const telemetryKeys = new Set<string>();
  for (const entry of telemetry) {
    if (!frameworks.includes(entry.framework) || !tacticIds[entry.framework].has(entry.tactic_id) ||
        !Array.isArray(entry.sources as unknown) || entry.sources.length === 0 || entry.sources.length > 5) {
      throw new Error('invalid_lab_observability');
    }
    const key = `${entry.framework}:${entry.tactic_id}`;
    if (telemetryKeys.has(key)) throw new Error('invalid_lab_observability');
    telemetryKeys.add(key);
    const sources = new Set<string>();
    for (const source of entry.sources) {
      if (!Value.Check(Id, source.source) || sources.has(source.source) ||
          !Array.isArray(source.fields as unknown) || source.fields.length === 0 || source.fields.length > 20 ||
          new Set(source.fields).size !== source.fields.length ||
          source.fields.some((field) => !Value.Check(Id, field))) {
        throw new Error('invalid_lab_observability');
      }
      sources.add(source.source);
    }
  }
  const notObservableKeys = new Set<string>();
  for (const entry of notObservable) {
    if (!frameworks.includes(entry.framework) || !tacticIds[entry.framework].has(entry.tactic_id) ||
        !nonBlank(entry.reason, 400)) {
      throw new Error('invalid_lab_observability');
    }
    const key = `${entry.framework}:${entry.tactic_id}`;
    if (notObservableKeys.has(key) || telemetryKeys.has(key)) {
      throw new Error('invalid_lab_observability');
    }
    notObservableKeys.add(key);
  }
}

type LinkedCaseRow = {
  case_id: string; owner: string; status: 'open' | 'resolved'; revision: number;
  org_id: string; source: string; native_invoice_id: string; evidence_ref: string;
  ref: string; record: Record<string, unknown>; received_at: Date;
};

type LabCoverageOptions = {
  pool: Pool;
  labId: string;
  detectors?: readonly LabDetector[];
  telemetry?: readonly LabTelemetryEntry[];
  notObservable?: readonly LabNotObservableEntry[];
};

type LabObservationSet = {
  observations: Observation[];
  scope: CoverageObservationScope;
};

// Normal lab ingress observations are the downstream source for qualifying
// coverage. Fixture source records and legacy static simulation replay records
// (the latter carry a stored provenance marker) stay readable in the store but
// are excluded from qualifying counts and reported separately.
async function loadLabObservations(pool: Pool, labId: string): Promise<LabObservationSet> {
  const { rows } = await pool.query<{
    ref: string; record: Record<string, unknown>; received_at: Date; provenance: unknown;
  }>(`
    SELECT ref::text AS ref, record, received_at, provenance FROM observations
    WHERE lab_id=$1 ORDER BY received_at, ref`, [labId]);
  const observations: Observation[] = [];
  let fixtureExcluded = 0;
  let legacyReplayExcluded = 0;
  for (const row of rows) {
    if (row.record.record_kind === 'simulated_episode_source') {
      if (row.provenance === null || row.provenance === undefined) fixtureExcluded += 1;
      else legacyReplayExcluded += 1;
      continue;
    }
    const observation = {
      ...row.record, ref: row.ref, received_at: row.received_at.toISOString(),
    } as unknown as Observation;
    if (!Value.Check(ObservationSchema, observation)) continue;
    observations.push(observation);
  }
  return {
    observations,
    scope: {
      normal_ingress_records: observations.length,
      fixture_records_excluded: fixtureExcluded,
      legacy_simulation_replay_records_excluded: legacyReplayExcluded,
    },
  };
}

type MatchedBehavior = {
  detector: LabDetector;
  observation: Observation;
  behavior: ObservedBehaviorFixture;
};

// Read-only hosted coverage over normal persisted lab ingress observations.
// A tactic counts as observed_and_detected only when a reviewed detector matches
// stored record fields, the proposal resolves through the same pinned-catalog,
// citation and support-rule checks as FrameworkMappings, and a persisted
// investigation case links that exact source record for the same lab. Nothing
// is counted from prose, labels, fixture-only records, legacy static simulation
// replay records, unresolved proposals or unlinked mappings.
export class LabFrameworkCoverage {
  private readonly pool: Pool;
  private readonly labId: string;
  private readonly detectors: readonly LabDetector[];
  private readonly telemetry: readonly LabTelemetryEntry[];
  private readonly notObservable: readonly LabNotObservableEntry[];

  constructor(options: LabCoverageOptions) {
    if (!Value.Check(Id, options.labId)) throw new Error('invalid_lab_coverage_config');
    const detectors = options.detectors ?? LAB_DETECTORS;
    const telemetry = options.telemetry ?? LAB_TELEMETRY;
    const notObservable = options.notObservable ?? LAB_NOT_OBSERVABLE;
    validateDetectors(detectors);
    validateObservability(telemetry, notObservable);
    this.pool = options.pool;
    this.labId = options.labId;
    this.detectors = structuredClone([...detectors]);
    this.telemetry = structuredClone([...telemetry]);
    this.notObservable = structuredClone([...notObservable]);
  }

  private async requireMember(actor: Member): Promise<void> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [actor.labId, actor.principalId]);
    if (!rowCount) throw new Rejection(403, 'membership_required');
    if (actor.labId !== this.labId) throw new Rejection(404, 'coverage_not_found');
  }

  private behaviorFor(detector: LabDetector, observation: Observation): MatchedBehavior | null {
    if (observation.subject.source !== detector.source) return null;
    const fields = observedFieldsFor(observation);
    if (!detector.match.every((entry) => fields.get(entry.field) === entry.value)) return null;
    const presentFields = detector.observed_fields.filter((name) => fields.has(name));
    if (presentFields.length === 0) return null;
    const evidence: ObservedEvidence[] = [{
      ref: observation.ref, source: observation.subject.source,
      occurred_at: observation.occurred_at,
      fields: presentFields.map((name) => ({ name, value: fields.get(name)! })),
    }];
    const proposal: MappingProposal = {
      framework: detector.framework, release: releaseFor[detector.framework],
      technique_id: detector.technique_id, tactic_id: detector.tactic_id,
      evidence_refs: [observation.ref],
      observed_fields: [...presentFields],
      citations: presentFields.map((name) => ({
        evidence_ref: observation.ref, field: name, value: fields.get(name)!,
      })),
      why: detector.why,
    };
    const behavior: ObservedBehaviorFixture = {
      behavior_id: detector.behavior_id, summary: detector.summary,
      evidence, proposals: [proposal],
    };
    return { detector, observation, behavior };
  }

  private async loadCaseByEvidence(ref: string): Promise<LinkedCaseRow | null> {
    const { rows: [row] } = await this.pool.query<LinkedCaseRow>(`
      SELECT c.case_id::text AS case_id, c.org_id, c.source, c.native_invoice_id,
             c.evidence_ref::text AS evidence_ref, c.owner, c.revision, c.status,
             o.ref::text AS ref, o.record, o.received_at
      FROM cases c JOIN observations o
        ON o.lab_id = c.lab_id AND o.ref = c.evidence_ref
       AND o.org_id = c.org_id AND o.source = c.source
       AND o.native_invoice_id = c.native_invoice_id
      WHERE c.lab_id = $1 AND c.evidence_ref = $2::uuid
      ORDER BY c.case_id LIMIT 1`, [this.labId, ref]);
    return row ?? null;
  }

  private async read(): Promise<CoverageRead> {
    const { observations, scope } = await loadLabObservations(this.pool, this.labId);
    const detectionBuckets = new Map<string, CoverageDetection[]>();
    const unresolved: Record<Framework, CoverageUnresolvedProposal[]> = {
      'attack-enterprise': [], atlas: [],
    };
    const unlinked: Record<Framework, CoverageUnlinkedMapping[]> = {
      'attack-enterprise': [], atlas: [],
    };
    const caseCache = new Map<string, LinkedCaseRow | null>();
    for (const observation of observations) {
      for (const detector of this.detectors) {
        const matched = this.behaviorFor(detector, observation);
        if (!matched) continue;
        const proposal = matched.behavior.proposals[0]!;
        const outcome = resolveProposal(matched.behavior, proposal);
        if (outcome.state === 'unresolved') {
          if (unresolved[outcome.framework].length < 40) {
            unresolved[outcome.framework].push({
              behavior_id: matched.behavior.behavior_id, mapping: structuredClone(outcome),
            });
          }
          continue;
        }
        const addUnlinked = (reason: CoverageUnlinkedReason): void => {
          if (unlinked[outcome.framework].length >= 40) return;
          const mapping: ResolvedFrameworkMapping = structuredClone(outcome);
          unlinked[outcome.framework].push({
            behavior_id: matched.behavior.behavior_id, mapping, reason,
          });
        };
        if (!caseCache.has(observation.ref)) {
          caseCache.set(observation.ref, await this.loadCaseByEvidence(observation.ref));
        }
        const row = caseCache.get(observation.ref);
        if (!row) { addUnlinked('case_link_missing'); continue; }
        const linkedCase: CaseSnapshot = {
          case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
          scope: {
            org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id,
          },
          evidence_refs: [row.evidence_ref], outstanding_action_ids: [],
        };
        if (!Value.Check(CaseSnapshot, linkedCase)) {
          addUnlinked('case_evidence_mismatch'); continue;
        }
        if (outcome.evidence_refs.length !== 1 || outcome.evidence_refs[0] !== row.evidence_ref) {
          addUnlinked('case_evidence_mismatch'); continue;
        }
        const linkedObservation = {
          ...row.record, ref: row.ref, received_at: row.received_at.toISOString(),
        } as unknown as Observation;
        if (!Value.Check(ObservationSchema, linkedObservation) ||
            linkedObservation.subject.org_id !== row.org_id ||
            linkedObservation.subject.source !== row.source ||
            linkedObservation.subject.native_invoice_id !== row.native_invoice_id) {
          addUnlinked('source_record_mismatch'); continue;
        }
        const cited = matched.behavior.evidence.find((entry) => entry.ref === row.evidence_ref);
        const linkedFields = observedFieldsFor(linkedObservation);
        if (!cited || !cited.fields.every((field) => linkedFields.get(field.name) === field.value)) {
          addUnlinked('source_record_mismatch'); continue;
        }
        const key = `${outcome.framework}:${outcome.tactic.id}`;
        const bucket = detectionBuckets.get(key);
        if (bucket && bucket.length >= 20) continue;
        const detection: CoverageDetection = {
          behavior_id: matched.behavior.behavior_id,
          behavior_summary: matched.behavior.summary,
          framework: outcome.framework,
          release: outcome.release,
          primary_technique: structuredClone(outcome.primary_technique),
          tactic: structuredClone(outcome.tactic),
          evidence_refs: [...outcome.evidence_refs],
          observed_fields: [...outcome.observed_fields],
          citations: structuredClone(outcome.citations),
          evidence: structuredClone([cited]),
          source_record: structuredClone(linkedObservation),
          linked_case: structuredClone(linkedCase),
          why: outcome.why,
          evidence_basis: 'lab_ingress_observations',
        };
        if (bucket) bucket.push(detection);
        else detectionBuckets.set(key, [detection]);
      }
    }

    // A telemetry_present_no_detection row is only emitted when the declared
    // lab source actually has persisted normal ingress observations in this lab
    // that carry every declared field. Nothing is declared present from a static
    // list alone.
    const storedFields = observations.map((observation) => ({
      source: observation.subject.source,
      fields: observedFieldsFor(observation),
    }));
    const verifiedTelemetry = new Map<string, Array<{ source: string; fields: string[] }>>();
    for (const entry of this.telemetry) {
      const verified: Array<{ source: string; fields: string[] }> = [];
      for (const declared of entry.sources) {
        const present = storedFields.some((item) =>
          item.source === declared.source &&
          declared.fields.every((name) => item.fields.has(name)));
        if (present) verified.push({ source: declared.source, fields: [...declared.fields] });
      }
      if (verified.length) verifiedTelemetry.set(`${entry.framework}:${entry.tactic_id}`, verified);
    }

    const pins = pinnedCatalogViews();
    const views = frameworks.map((framework): FrameworkCoverageView => {
      const tactics = tacticsFor[framework];
      const catalog = pins.find((entry) => entry.framework === framework);
      if (!catalog) throw new Error('Pinned catalog is missing');
      const telemetry = new Map(this.telemetry
        .filter((entry) => entry.framework === framework)
        .map((entry) => [entry.tactic_id, entry]));
      const notObservable = new Map(this.notObservable
        .filter((entry) => entry.framework === framework)
        .map((entry) => [entry.tactic_id, entry]));
      const rows = tactics.map((tactic): TacticCoverageView => {
        const detections = detectionBuckets.get(`${framework}:${tactic.id}`) ?? [];
        const telemetrySources = verifiedTelemetry.get(`${framework}:${tactic.id}`) ?? [];
        const telemetryEntry = telemetry.has(tactic.id) && telemetrySources.length > 0
          ? telemetry.get(tactic.id) : undefined;
        const notObservableEntry = notObservable.get(tactic.id);
        let state: CoverageState;
        let reason: string;
        if (detections.length > 0) {
          state = 'observed_and_detected';
          reason = `Resolved ${detections.length} qualifying detection(s) link a persisted lab ingress record and investigation case to this tactic.`;
        } else if (notObservableEntry) {
          state = 'not_observable_in_lab';
          reason = notObservableEntry.reason;
        } else if (telemetryEntry) {
          state = 'telemetry_present_no_detection';
          reason = 'Telemetry from the declared lab source is present in normal ingress records for this tactic, with no resolved detection mapped to it.';
        } else {
          state = 'no_evidence_yet';
          reason = 'No matching observed lab ingress record, declared telemetry or resolved detection is recorded for this tactic in the lab yet.';
        }
        return {
          tactic: objectRef(tactic, catalog.source_url),
          state, reason,
          telemetry_sources: telemetrySources.map((source) => ({
            source: source.source, fields: [...source.fields],
          })),
          detections: structuredClone(detections),
        };
      });
      const counts: CoverageCounts = {
        observed_and_detected: 0, telemetry_present_no_detection: 0,
        not_observable_in_lab: 0, no_evidence_yet: 0,
      };
      for (const row of rows) counts[row.state] += 1;
      return {
        framework, catalog, tactic_count: tactics.length,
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
    return {
      v: '1.0', lab_id: this.labId, evidence_basis: 'lab_ingress_observations',
      observation_scope: scope,
      views,
    };
  }

  async coverageFor(actor: Member): Promise<CoverageRead> {
    await this.requireMember(actor);
    return this.read();
  }

  // Read-only cases behind one pinned-catalog technique. Only verified linked
  // detections from the live coverage read contribute; each case is read
  // through Store.getCase, the same read used by GET /api/v1/cases/:id.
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
      v: '1.0', lab_id: this.labId, evidence_basis: 'lab_ingress_observations',
      framework: query.framework, release: view.catalog.release,
      technique: techniqueRef(query.framework, query.technique),
      cases,
    };
  }
}

// Read-only behavior mapping view over the same live detector register and
// normal persisted lab ingress observations used by LabFrameworkCoverage.
export class LabFrameworkMappings {
  private readonly pool: Pool;
  private readonly labId: string;
  private readonly detectors: readonly LabDetector[];

  constructor(options: LabCoverageOptions) {
    if (!Value.Check(Id, options.labId)) throw new Error('invalid_lab_mapping_config');
    const detectors = options.detectors ?? LAB_DETECTORS;
    validateDetectors(detectors);
    this.pool = options.pool;
    this.labId = options.labId;
    this.detectors = structuredClone([...detectors]);
  }

  private async requireMember(actor: Member): Promise<void> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [actor.labId, actor.principalId]);
    if (!rowCount) throw new Rejection(403, 'membership_required');
    if (actor.labId !== this.labId) throw new Rejection(404, 'behavior_not_found');
  }

  private async labObservations(): Promise<Observation[]> {
    const { observations } = await loadLabObservations(this.pool, this.labId);
    return observations;
  }

  private behaviorFor(detector: LabDetector, observation: Observation): ObservedBehaviorFixture | null {
    if (observation.subject.source !== detector.source) return null;
    const fields = observedFieldsFor(observation);
    if (!detector.match.every((entry) => fields.get(entry.field) === entry.value)) return null;
    const presentFields = detector.observed_fields.filter((name) => fields.has(name));
    if (presentFields.length === 0) return null;
    const release = releaseFor[detector.framework];
    return {
      behavior_id: detector.behavior_id, summary: detector.summary,
      evidence: [{
        ref: observation.ref, source: observation.subject.source,
        occurred_at: observation.occurred_at,
        fields: presentFields.map((name) => ({ name, value: fields.get(name)! })),
      }],
      proposals: [{
        framework: detector.framework, release,
        technique_id: detector.technique_id, tactic_id: detector.tactic_id,
        evidence_refs: [observation.ref],
        observed_fields: [...presentFields],
        citations: presentFields.map((name) => ({
          evidence_ref: observation.ref, field: name, value: fields.get(name)!,
        })),
        why: detector.why,
      }],
    };
  }

  async mappingFor(actor: Member, behaviorId: string): Promise<BehaviorMappingRead> {
    await this.requireMember(actor);
    const detectors = this.detectors.filter((entry) => entry.behavior_id === behaviorId);
    if (!detectors.length) throw new Rejection(404, 'behavior_not_found');
    const observations = await this.labObservations();
    const matched: Array<{ detector: LabDetector; behavior: ObservedBehaviorFixture }> = [];
    const evidence: ObservedEvidence[] = [];
    const seenRefs = new Set<string>();
    const addEvidence = (item: ObservedEvidence): void => {
      if (seenRefs.has(item.ref) || evidence.length >= 5) return;
      seenRefs.add(item.ref);
      evidence.push(structuredClone(item));
    };
    for (const detector of detectors) {
      const found: ObservedBehaviorFixture[] = [];
      for (const observation of observations) {
        const behavior = this.behaviorFor(detector, observation);
        if (behavior) found.push(behavior);
      }
      if (!found.length) continue;
      const latest = found[found.length - 1]!;
      matched.push({ detector, behavior: latest });
      addEvidence(latest.evidence[0]!);
      for (const behavior of [...found].reverse()) addEvidence(behavior.evidence[0]!);
    }
    if (!matched.length) throw new Rejection(404, 'behavior_not_found');
    return {
      v: '1.0', lab_id: this.labId, behavior_id: behaviorId,
      summary: detectors[0]!.summary,
      evidence,
      catalogs: pinnedCatalogViews(),
      mappings: matched.slice(0, 2).map((entry) =>
        resolveProposal(entry.behavior, entry.behavior.proposals[0]!)),
    };
  }
}
