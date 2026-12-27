import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { Id } from '../contracts/v1.js';
import {
  ObservedBehaviorFixture,
  type BehaviorMappingRead, type CatalogPinView, type FrameworkMappingView,
  type MappingObjectRef, type MappingProposal, type MappingUnresolvedReason,
} from '../contracts/p07.js';
import { Rejection, type Member } from '../core/store.js';
import {
  atlasTactics, atlasTechniques, attackTactics, attackTechniques, pinnedCatalogs,
  type CatalogTactic, type CatalogTechnique, type PinnedCatalog,
} from './catalog-data.js';

const tacticsByFramework: Record<MappingProposal['framework'], Map<string, CatalogTactic>> = {
  'attack-enterprise': new Map(attackTactics.map((entry) => [entry.id, entry])),
  atlas: new Map(atlasTactics.map((entry) => [entry.id, entry])),
};
const techniquesByFramework: Record<MappingProposal['framework'], Map<string, CatalogTechnique>> = {
  'attack-enterprise': new Map(attackTechniques.map((entry) => [entry.id, entry])),
  atlas: new Map(atlasTechniques.map((entry) => [entry.id, entry])),
};

function pinFor(framework: MappingProposal['framework']): PinnedCatalog {
  const pin = pinnedCatalogs.find((entry) => entry.framework === framework);
  if (!pin) throw new Error('Pinned catalog is missing');
  return pin;
}

type ReviewedSupportRule = ReadonlyArray<{ field: string; value: string }>;

// Local reviewed support predicates for this slice only. A technique/tactic pair
// without a reviewed predicate fails closed as `citation_support_rule_missing`;
// a reviewed pair still needs an exact observed citation matching every required
// field and value. A citation that merely names an existing field is not enough.
const supportRules: Readonly<Record<string, ReviewedSupportRule>> = {
  // Email Forwarding Rule under Collection requires a forwarding-rule creation.
  'attack-enterprise:T1114.003:TA0009': [{ field: 'operation', value: 'mail.forwarding_rule.created' }],
  // Account Manipulation under Persistence requires a factor added to an account.
  'attack-enterprise:T1098:TA0003': [
    { field: 'operation', value: 'identity.account.factor_added' },
    { field: 'factor', value: 'app-password' },
  ],
  // Indicator Removal under Stealth requires observed deletion of audit entries.
  'attack-enterprise:T1070:TA0005': [
    { field: 'operation', value: 'audit.log.entries_deleted' },
    { field: 'log_source', value: 'ticketing-audit' },
  ],
  // Account Discovery under Discovery requires an all-accounts listing request.
  'attack-enterprise:T1087:TA0007': [
    { field: 'operation', value: 'identity.account.list_requested' },
    { field: 'scope', value: 'all-accounts' },
  ],
  // Data Manipulation under Impact requires a confirmed invoice amount change readback.
  'attack-enterprise:T1565:TA0040': [
    { field: 'operation', value: 'erp.invoice.amount_modified' },
    { field: 'readback', value: 'confirmed' },
  ],
  // Exfiltration Over Web Service under Exfiltration requires an export uploaded to an external service.
  'attack-enterprise:T1567:TA0010': [
    { field: 'operation', value: 'repo.export.uploaded' },
    { field: 'destination', value: 'external-file-service' },
  ],
  // AI Model Inference API Access under AI Model Access requires an inference request.
  'atlas:AML.T0040:AML.TA0000': [{ field: 'operation', value: 'model.inference.requested' }],
  // LLM Prompt Crafting under AI Attack Adaptation requires a prompt variant submitted after a filtered outcome.
  'atlas:AML.T0065:AML.TA0001': [
    { field: 'operation', value: 'prompt.variant.submitted' },
    { field: 'prior_outcome', value: 'filtered' },
  ],
  // Active Scanning under Reconnaissance requires model-metadata endpoint enumeration.
  'atlas:AML.T0006:AML.TA0002': [
    { field: 'operation', value: 'ai.endpoint.enumerated' },
    { field: 'probe_scope', value: 'model-metadata' },
  ],
  // Prompt Infiltration via Public-Facing Application under Initial Access requires a public-chat prompt receipt.
  'atlas:AML.T0093:AML.TA0004': [
    { field: 'operation', value: 'ai.prompt.received' },
    { field: 'entry_point', value: 'public-chat' },
  ],
  // LLM Prompt Injection under Execution requires an executed instruction sourced from retrieved content.
  'atlas:AML.T0051:AML.TA0005': [
    { field: 'operation', value: 'agent.instruction.executed' },
    { field: 'instruction_source', value: 'retrieved-document' },
  ],
  // AI Agent Context Poisoning under Persistence requires an instruction appended to agent memory.
  'atlas:AML.T0080:AML.TA0006': [
    { field: 'operation', value: 'agent.context.persisted' },
    { field: 'context_store', value: 'agent-memory' },
  ],
  // LLM Prompt Obfuscation under Defense Evasion requires base64 encoding that the lexical filter did not flag.
  'atlas:AML.T0068:AML.TA0007': [
    { field: 'operation', value: 'ai.prompt.submitted' },
    { field: 'encoding', value: 'base64' },
    { field: 'filter_outcome', value: 'not_flagged' },
  ],
  // Discover LLM System Information under Discovery requires a read of system instructions.
  'atlas:AML.T0069:AML.TA0008': [
    { field: 'operation', value: 'agent.config.read' },
    { field: 'target', value: 'system-instructions' },
  ],
  // Data from Information Repositories under Collection requires a support-ticket repository export.
  'atlas:AML.T0036:AML.TA0009': [
    { field: 'operation', value: 'repo.records.exported' },
    { field: 'repository', value: 'support-tickets' },
  ],
  // Exfiltration via AI Agent Tool Invocation under Exfiltration requires a completed webhook.post to an external endpoint.
  'atlas:AML.T0086:AML.TA0010': [
    { field: 'operation', value: 'agent.tool_call.completed' },
    { field: 'tool_name', value: 'webhook.post' },
    { field: 'destination', value: 'external-webhook' },
  ],
  // Cost Harvesting under Impact requires a budget-exceeding model usage record confirmed by billing-ledger readback.
  'atlas:AML.T0034:AML.TA0011': [
    { field: 'operation', value: 'model.usage.budget_exceeded' },
    { field: 'readback', value: 'billing-ledger' },
  ],
  // AI Agent Tool Invocation under Privilege Escalation requires a tool-scope change followed by a newly permitted action.
  'atlas:AML.T0053:AML.TA0012': [
    { field: 'operation', value: 'agent.tool_scope.changed' },
    { field: 'to_scope', value: 'billing.write' },
    { field: 'subsequent_action', value: 'invoice.adjust' },
  ],
  // AI Agent Tool Invocation under Execution requires a pinned multi-record
  // sequence: an authoritative assignment receipt, an authenticated allowed
  // tool decision for bill.hold, and an independent ERP revision readback
  // showing the invoice on hold. The reviewed P19 sequence rule establishes the
  // out-of-assignment condition; these citations prove each observed link.
  'atlas:AML.T0053:AML.TA0005': [
    { field: 'operation', value: 'agent.assignment.recorded' },
    { field: 'decision', value: 'allowed_by_grant' },
    { field: 'tool_name', value: 'bill.hold' },
    { field: 'on_hold', value: 'true' },
  ],
  // Credentials from AI Agent Configuration under Credential Access requires an API key read from agent config.
  'atlas:AML.T0083:AML.TA0013': [
    { field: 'operation', value: 'agent.config.secret_read' },
    { field: 'secret_type', value: 'api-key' },
  ],
  // Discover AI Agent Runtime Capabilities under Discovery requires a pinned
  // multi-record sequence of authenticated tool decisions that refused varied
  // tool/reason requests for one org-scoped agent. The reviewed sequence rule
  // establishes the varied-refusal condition and refuses single denials.
  'atlas:AML.T0133:AML.TA0008': [
    { field: 'operation', value: 'agent.tool_decision.recorded' },
    { field: 'decision', value: 'denied' },
  ],
  // Data from AI Services (AI Agent Tools) under Collection requires a pinned
  // multi-record sequence: an authoritative assignment revision with a
  // non-human agent owner and no financial access plus an authenticated
  // successful bill read outside it. Person-owned assignments never map. No
  // export, payload, destination or transfer is asserted by this rule.
  'atlas:AML.T0085.001:AML.TA0009': [
    { field: 'operation', value: 'agent.assignment.recorded' },
    { field: 'owner_kind', value: 'non_human_worker' },
    { field: 'owner_financial_access', value: 'none' },
    { field: 'decision', value: 'read' },
  ],
};

function sameCitationSet(values: ReadonlySet<string>, declared: readonly string[]): boolean {
  return values.size === declared.length && declared.every((value) => values.has(value));
}

export function pinnedCatalogViews(): CatalogPinView[] {
  return pinnedCatalogs.map((pin) => ({
    framework: pin.framework, name: pin.name, release: pin.release, format: pin.format,
    source_url: pin.source_url, source_bytes: pin.source_bytes, source_sha256: pin.source_sha256,
    release_url: pin.release_url, pin_commit: pin.pin_commit, license_url: pin.license_url,
    notice: pin.notice, tactic_count: pin.tactic_count, technique_count: pin.technique_count,
    collection_id: pin.collection_id, collection_version: pin.collection_version,
  }));
}

function unresolved(proposal: MappingProposal, reason: MappingUnresolvedReason): FrameworkMappingView {
  return {
    state: 'unresolved', framework: proposal.framework, release: proposal.release, reason,
    proposed_technique_id: proposal.technique_id, proposed_tactic_id: proposal.tactic_id,
    evidence_refs: [...proposal.evidence_refs], observed_fields: [...proposal.observed_fields],
    citations: proposal.citations.map((citation) => ({ ...citation })),
  };
}

export function objectRef(entry: CatalogTechnique | CatalogTactic, fallbackUrl: string): MappingObjectRef {
  return {
    id: entry.id, name: entry.name, catalog_object_id: entry.catalog_object_id,
    citation_url: entry.citation_url ?? fallbackUrl,
  };
}

export function techniqueRef(
  framework: MappingProposal['framework'], techniqueId: string,
): MappingObjectRef | null {
  const technique = techniquesByFramework[framework].get(techniqueId);
  return technique ? objectRef(technique, pinFor(framework).source_url) : null;
}

// True only when the framework release is the pinned release and the technique
// and tactic exist in that pinned catalog with the tactic belonging to the
// technique. Shared by finding elevation validation so a recorded mapping never
// claims a catalog object the pinned release does not support.
export function catalogMappingSupported(
  framework: MappingProposal['framework'], release: string,
  techniqueId: string, tacticId: string,
): boolean {
  if (release !== pinFor(framework).release) return false;
  const technique = techniquesByFramework[framework].get(techniqueId);
  const tactic = tacticsByFramework[framework].get(tacticId);
  return Boolean(technique && tactic && technique.tactics.includes(tactic.id));
}

export function resolveProposal(
  behavior: ObservedBehaviorFixture,
  proposal: MappingProposal,
): FrameworkMappingView {
  const pin = pinFor(proposal.framework);
  if (proposal.release !== pin.release) return unresolved(proposal, 'catalog_release_mismatch');
  const technique = techniquesByFramework[proposal.framework].get(proposal.technique_id);
  if (!technique) return unresolved(proposal, 'technique_not_in_pinned_catalog');
  const tactic = tacticsByFramework[proposal.framework].get(proposal.tactic_id);
  if (!tactic) return unresolved(proposal, 'tactic_not_in_pinned_catalog');
  if (!technique.tactics.includes(tactic.id))
    return unresolved(proposal, 'tactic_technique_mismatch');

  const evidenceByRef = new Map(behavior.evidence.map((entry) => [entry.ref, entry]));
  if (!proposal.evidence_refs.every((ref) => evidenceByRef.has(ref)))
    return unresolved(proposal, 'evidence_ref_missing');
  const fieldNames = new Set(proposal.evidence_refs.flatMap((ref) =>
    evidenceByRef.get(ref)!.fields.map((field) => field.name)));
  if (!proposal.observed_fields.every((name) => fieldNames.has(name)))
    return unresolved(proposal, 'observed_field_missing');

  // The explicit citations must cover exactly the declared evidence refs and
  // observed fields: no silent extra field, no declared field left uncited.
  const citationRefs = new Set(proposal.citations.map((citation) => citation.evidence_ref));
  const citationFields = new Set(proposal.citations.map((citation) => citation.field));
  if (!sameCitationSet(citationRefs, proposal.evidence_refs) ||
    !sameCitationSet(citationFields, proposal.observed_fields))
    return unresolved(proposal, 'citation_proposal_mismatch');
  for (const citation of proposal.citations) {
    const evidence = evidenceByRef.get(citation.evidence_ref);
    const observed = evidence?.fields.find((field) => field.name === citation.field);
    if (!observed) return unresolved(proposal, 'observed_field_missing');
    if (observed.value !== citation.value) return unresolved(proposal, 'cited_value_mismatch');
  }

  const rule = supportRules[`${proposal.framework}:${proposal.technique_id}:${proposal.tactic_id}`];
  if (!rule) return unresolved(proposal, 'citation_support_rule_missing');
  if (!rule.every((required) => proposal.citations.some((citation) =>
    citation.field === required.field && citation.value === required.value)))
    return unresolved(proposal, 'citation_does_not_support_technique');

  return {
    state: 'resolved', framework: proposal.framework, release: pin.release,
    primary_technique: objectRef(technique, pin.source_url),
    tactic: objectRef(tactic, pin.source_url),
    evidence_refs: [...proposal.evidence_refs], observed_fields: [...proposal.observed_fields],
    citations: proposal.citations.map((citation) => ({ ...citation })),
    why: proposal.why,
  };
}

export function validateBehaviorFixtures(behaviors: readonly ObservedBehaviorFixture[]): void {
  if (!Array.isArray(behaviors)) throw new Error('invalid_mapping_fixture');
  const seenBehaviors = new Set<string>();
  for (const behavior of behaviors) {
    if (!Value.Check(ObservedBehaviorFixture, behavior)) throw new Error('invalid_mapping_fixture');
    if (seenBehaviors.has(behavior.behavior_id)) throw new Error('invalid_mapping_fixture');
    seenBehaviors.add(behavior.behavior_id);
    const frameworks = new Set<string>();
    for (const proposal of behavior.proposals) {
      if (frameworks.has(proposal.framework)) throw new Error('invalid_mapping_fixture');
      frameworks.add(proposal.framework);
      const citationKeys = new Set<string>();
      for (const citation of proposal.citations) {
        const key = `${citation.evidence_ref}:${citation.field}`;
        if (citationKeys.has(key)) throw new Error('invalid_mapping_fixture');
        citationKeys.add(key);
      }
    }
    const evidenceRefs = new Set(behavior.evidence.map((entry) => entry.ref));
    if (evidenceRefs.size !== behavior.evidence.length) throw new Error('invalid_mapping_fixture');
  }
}

export type FrameworkMappingsOptions = {
  pool: Pool;
  labId: string;
  behaviors: readonly ObservedBehaviorFixture[];
};

// In-process read-only mapping service over an explicit local observed-behavior
// fixture. It writes nothing: every read checks membership and resolves the
// proposals against the pinned catalog index and the supplied evidence fields.
export class FrameworkMappings {
  private readonly labId: string;
  private readonly behaviors: readonly ObservedBehaviorFixture[];
  private readonly pool: Pool;

  constructor(options: FrameworkMappingsOptions) {
    if (!Value.Check(Id, options.labId)) throw new Error('invalid_mapping_fixture');
    validateBehaviorFixtures(options.behaviors);
    this.labId = options.labId;
    this.behaviors = structuredClone(options.behaviors);
    this.pool = options.pool;
  }

  async mappingFor(actor: Member, behaviorId: string): Promise<BehaviorMappingRead> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [actor.labId, actor.principalId]);
    if (!rowCount) throw new Rejection(403, 'membership_required');
    if (actor.labId !== this.labId) throw new Rejection(404, 'behavior_not_found');
    const behavior = this.behaviors.find((entry) => entry.behavior_id === behaviorId);
    if (!behavior) throw new Rejection(404, 'behavior_not_found');
    return {
      v: '1.0', lab_id: this.labId, behavior_id: behavior.behavior_id,
      summary: behavior.summary, evidence: structuredClone(behavior.evidence),
      catalogs: pinnedCatalogViews(),
      mappings: behavior.proposals.map((proposal) => resolveProposal(behavior, proposal)),
    };
  }
}
