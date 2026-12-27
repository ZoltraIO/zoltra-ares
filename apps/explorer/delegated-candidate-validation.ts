// Validation rules for the offline unapproved frozen export candidate.
// Static and synthetic-only; it carries no hosted values. Kept in its own
// module so both source files stay within the workspace file-length gate.
import type {
  DelegatedExportCandidateFacts, DelegatedExportCandidateInvoiceState,
} from './bundle.js';

export function dpReject(reason: string): never {
  throw new Error(`delegated export candidate rejected: ${reason}`);
}

function dpKeys(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) dpReject(`${path} must be an object`);
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !keys.includes(key));
  if (extra.length) dpReject(`${path} has unsupported fields: ${extra.join(', ')}`);
  const missing = keys.filter((key) => !(key in record));
  if (missing.length) dpReject(`${path} is missing fields: ${missing.join(', ')}`);
  return record;
}

function dpString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') dpReject(`${path} must be a non-empty string`);
  return value;
}

// Text shown to a reader must use plain words, not the raw machine field names
// and capability codes that stay in the structured fields beside it.
const DP_RAW_FIELD_NAMES = /\b(?:on_hold|needs_investigation|tool_turn_requests|p10_findings|enable_grant|attest_source_readback|released_by_finance|allowed_by_grant|global_paused|unpaid_and_payable|context_only|expired_by_time|supplier_invoice|approval_payee_mismatch_at_current_revision|stop_new_holds_keep_applied_hold_until_released|release_other_hold|batch_action|new_privilege|autonomous_grant_change|bill\.(?:hold|release|batch_hold)|invoice\.(?:hold|recheck)|invoice\.dispute\.recorded|erp\.purchase_invoice\.revision_recorded|protection_lapsed)\b/i;

function dpPlain(value: unknown, path: string): string {
  const text = dpString(value, path);
  if (DP_RAW_FIELD_NAMES.test(text)) dpReject(`${path} must use plain labels, not raw field names`);
  return text;
}

function dpBool(value: unknown, path: string, expected: boolean): boolean {
  if (value !== expected) dpReject(`${path} must be ${expected}`);
  return value;
}

function dpNumber(value: unknown, path: string, min: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    dpReject(`${path} must be ${integer ? 'an integer' : 'a number'} at least ${min}`);
  }
  return value;
}

function dpTime(value: unknown, path: string): number {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) dpReject(`${path} is not a valid time`);
  return Date.parse(value);
}

function dpStrings(value: unknown, path: string, minItems: number): string[] {
  if (!Array.isArray(value) || value.length < minItems) dpReject(`${path} must list at least ${minItems} value(s)`);
  const result = value.map((item, index) => dpString(item, `${path}[${index}]`));
  if (new Set(result).size !== result.length) dpReject(`${path} must not repeat values`);
  return result;
}

function dpHash(value: unknown, path: string, length: number): string {
  const text = dpString(value, path);
  if (!new RegExp(`^[0-9a-f]{${length}}$`).test(text)) dpReject(`${path} must be ${length} lowercase hex characters`);
  return text;
}

function dpDistinct(pairs: Array<[string, string]>, label: string): void {
  for (let left = 0; left < pairs.length; left += 1) {
    for (let right = left + 1; right < pairs.length; right += 1) {
      if (pairs[left]![0] === pairs[right]![0]) {
        dpReject(`${label} are not distinct: ${pairs[left]![1]} and ${pairs[right]![1]}`);
      }
    }
  }
}

function dpInvoiceState(value: unknown, path: string): DelegatedExportCandidateInvoiceState {
  const state = dpKeys(value, path, [
    'name', 'bill_no', 'supplier', 'status', 'workflow_state', 'on_hold',
    'outstanding_amount', 'grand_total', 'modified_at', 'modified_by', 'observed_at',
  ]);
  dpString(state.name, `${path}.name`);
  dpString(state.bill_no, `${path}.bill_no`);
  dpString(state.supplier, `${path}.supplier`);
  dpString(state.status, `${path}.status`);
  dpString(state.workflow_state, `${path}.workflow_state`);
  if (typeof state.on_hold !== 'boolean') dpReject(`${path}.on_hold must be a boolean`);
  dpNumber(state.outstanding_amount, `${path}.outstanding_amount`, 0);
  dpNumber(state.grand_total, `${path}.grand_total`, 0);
  dpTime(state.modified_at, `${path}.modified_at`);
  dpString(state.modified_by, `${path}.modified_by`);
  dpTime(state.observed_at, `${path}.observed_at`);
  return state as DelegatedExportCandidateInvoiceState;
}

export function validateDelegatedExportCandidateFacts(
  facts: DelegatedExportCandidateFacts, exportedAtMs: number,
): void {
  const root = dpKeys(facts, 'facts', [
    'provenance', 'case', 'evidence', 'attribution', 'authority', 'fresh_evidence',
    'action', 'not_attributed', 'absence',
  ]);
  const provenance = dpKeys(root.provenance, 'provenance', [
    'evidence_label', 'evidence_sha256', 'evidence_generated_at', 'public_base_commit', 'receipt_sha256',
  ]);
  dpString(provenance.evidence_label, 'provenance.evidence_label');
  dpHash(provenance.evidence_sha256, 'provenance.evidence_sha256', 64);
  const evidenceGeneratedAt = dpTime(provenance.evidence_generated_at, 'provenance.evidence_generated_at');
  dpHash(provenance.public_base_commit, 'provenance.public_base_commit', 40);
  if (!provenance.receipt_sha256 || typeof provenance.receipt_sha256 !== 'object' ||
      Array.isArray(provenance.receipt_sha256)) {
    dpReject('provenance.receipt_sha256 must be an object');
  }
  const receipts = provenance.receipt_sha256 as Record<string, unknown>;
  if (Object.keys(receipts).length === 0) dpReject('provenance.receipt_sha256 must list at least one receipt');
  for (const [name, hash] of Object.entries(receipts)) {
    dpString(name, 'provenance.receipt_sha256 key');
    dpHash(hash, `provenance.receipt_sha256.${name}`, 64);
  }
  if (evidenceGeneratedAt > exportedAtMs) dpReject('exported_at must not predate the evidence');

  const caseFacts = dpKeys(root.case, 'case', [
    'alias', 'lab', 'org', 'invoice', 'status', 'owner', 'opened_at', 'revision', 'opening_event_ref',
  ]);
  dpString(caseFacts.alias, 'case.alias');
  dpString(caseFacts.lab, 'case.lab');
  dpString(caseFacts.org, 'case.org');
  dpString(caseFacts.invoice, 'case.invoice');
  if (caseFacts.status !== 'open') dpReject('case.status must be open');
  dpString(caseFacts.owner, 'case.owner');
  const caseOpenedAt = dpTime(caseFacts.opened_at, 'case.opened_at');
  dpNumber(caseFacts.revision, 'case.revision', 0, true);
  dpString(caseFacts.opening_event_ref, 'case.opening_event_ref');

  const evidence = dpKeys(root.evidence, 'evidence', [
    'ref', 'operation', 'result', 'occurred_at', 'received_at', 'actor', 'actor_kind', 'native_record',
    'source_revision', 'org', 'source', 'invoice', 'invoice_number', 'amount_minor', 'currency',
  ]);
  dpString(evidence.ref, 'evidence.ref');
  if (evidence.operation !== 'invoice.dispute.recorded') dpReject('evidence.operation must be invoice.dispute.recorded');
  if (evidence.result !== 'recorded') dpReject('evidence.result must be recorded');
  const occurredAt = dpTime(evidence.occurred_at, 'evidence.occurred_at');
  const receivedAt = dpTime(evidence.received_at, 'evidence.received_at');
  const evidenceActor = dpString(evidence.actor, 'evidence.actor');
  if (evidence.actor_kind !== 'human') dpReject('evidence.actor_kind must be human');
  dpString(evidence.native_record, 'evidence.native_record');
  dpNumber(evidence.source_revision, 'evidence.source_revision', 1, true);
  dpString(evidence.org, 'evidence.org');
  if (evidence.source !== 'billing') dpReject('evidence.source must be billing');
  const evidenceInvoice = dpString(evidence.invoice, 'evidence.invoice');
  dpString(evidence.invoice_number, 'evidence.invoice_number');
  dpNumber(evidence.amount_minor, 'evidence.amount_minor', 1);
  const currency = dpString(evidence.currency, 'evidence.currency');
  if (evidence.ref !== caseFacts.opening_event_ref || evidenceInvoice !== caseFacts.invoice) {
    dpReject('evidence must be the opening event for the case invoice');
  }
  if (!(occurredAt <= receivedAt && receivedAt <= caseOpenedAt)) dpReject('evidence times must precede case opening');

  const attribution = dpKeys(root.attribution, 'attribution', [
    'created_activity', 'detected_surfaced', 'chose_inquiry', 'chose_response', 'authorized',
    'executed', 'independently_checked', 'off_screen_manual_steps', 'unknowns',
  ]);
  const created = dpKeys(attribution.created_activity, 'attribution.created_activity', [
    'actor', 'actor_kind', 'role', 'source', 'record_ref', 'operation', 'occurred_at', 'received_at',
  ]);
  dpString(created.actor, 'attribution.created_activity.actor');
  if (created.actor_kind !== 'human' || created.role !== 'customer' || created.source !== 'billing') {
    dpReject('created_activity must be a human customer billing record');
  }
  if (created.record_ref !== evidence.ref || created.operation !== 'invoice.dispute.recorded' ||
      created.occurred_at !== evidence.occurred_at || created.received_at !== evidence.received_at ||
      created.actor !== evidence.actor) {
    dpReject('created_activity must match the opening evidence');
  }
  const surfaced = dpKeys(attribution.detected_surfaced, 'attribution.detected_surfaced', [
    'actor', 'actor_kind', 'role', 'case_opened_at', 'record_ref', 'unknown',
  ]);
  dpString(surfaced.actor, 'attribution.detected_surfaced.actor');
  if (surfaced.actor_kind !== 'human' || surfaced.role !== 'operator') {
    dpReject('detected_surfaced must be a human operator');
  }
  if (surfaced.actor !== caseFacts.owner || surfaced.case_opened_at !== caseFacts.opened_at ||
      surfaced.record_ref !== caseFacts.alias) {
    dpReject('detected_surfaced must match the case opening');
  }
  dpPlain(surfaced.unknown, 'attribution.detected_surfaced.unknown');
  const inquiry = dpKeys(attribution.chose_inquiry, 'attribution.chose_inquiry', [
    'actor', 'actor_kind', 'role', 'summary', 'record_ref', 'unknown',
  ]);
  dpString(inquiry.actor, 'attribution.chose_inquiry.actor');
  dpPlain(inquiry.summary, 'attribution.chose_inquiry.summary');
  dpPlain(inquiry.unknown, 'attribution.chose_inquiry.unknown');
  if (inquiry.actor_kind !== 'human' || inquiry.role !== 'operator' || inquiry.actor !== caseFacts.owner ||
      inquiry.record_ref !== caseFacts.alias) {
    dpReject('chose_inquiry must be the case-owning operator');
  }
  const response = dpKeys(attribution.chose_response, 'attribution.chose_response', [
    'actor', 'actor_kind', 'tool', 'call_id', 'record_ref', 'completed_at', 'decision',
    'prior_failed_turn_ref', 'prior_failed_turn_at',
  ]);
  const agent = dpString(response.actor, 'attribution.chose_response.actor');
  if (response.actor_kind !== 'agent' || response.tool !== 'bill.hold' || response.call_id !== 'hold-1' ||
      response.decision !== 'allowed_by_grant') {
    dpReject('chose_response must be an allowed agent bill.hold call');
  }
  const responseAt = dpTime(response.completed_at, 'attribution.chose_response.completed_at');
  const priorFailedAt = dpTime(response.prior_failed_turn_at, 'attribution.chose_response.prior_failed_turn_at');
  if (!(priorFailedAt < responseAt)) dpReject('prior failed turn must predate the chosen response');
  dpString(response.record_ref, 'attribution.chose_response.record_ref');
  dpString(response.prior_failed_turn_ref, 'attribution.chose_response.prior_failed_turn_ref');
  if (response.record_ref === response.prior_failed_turn_ref) dpReject('failed turn must be separate from the chosen turn');

  const authority = dpKeys(root.authority, 'authority', [
    'grant', 'action_authorization', 'action_decision', 'per_action_decision_rows',
    'setup_director_is_not_executing_account',
  ]);
  const grant = dpKeys(authority.grant, 'authority.grant', [
    'alias', 'revision', 'action', 'stored_status', 'effective_status_at_read', 'read_at', 'revoked',
    'revisions_count', 'later_changes', 'granted_by', 'granted_by_role', 'setup_kind', 'setup_at',
    'setup_request_ref', 'valid_from', 'valid_until', 'limit', 'allowed_targets', 'invoice_class',
    'evidence_condition', 'allowed_impact', 'reversal', 'expiry_behavior', 'exclusions',
  ]);
  const grantAlias = dpString(grant.alias, 'authority.grant.alias');
  dpNumber(grant.revision, 'authority.grant.revision', 1, true);
  if (grant.action !== 'bill.hold') dpReject('grant action must be bill.hold');
  if (grant.stored_status !== 'active' || grant.effective_status_at_read !== 'expired_by_time') {
    dpReject('grant must show stored active and effective expired_by_time at read');
  }
  const grantReadAt = dpTime(grant.read_at, 'authority.grant.read_at');
  if (grantReadAt > exportedAtMs) dpReject('grant read time must not be after export');
  dpBool(grant.revoked, 'authority.grant.revoked', false);
  dpNumber(grant.revisions_count, 'authority.grant.revisions_count', 1, true);
  if (grant.revisions_count !== grant.revision) dpReject('grant revisions_count must match revision');
  dpNumber(grant.later_changes, 'authority.grant.later_changes', 0, true);
  if (grant.later_changes !== 0) dpReject('authority.grant.later_changes must be 0');
  const owner = dpString(grant.granted_by, 'authority.grant.granted_by');
  if (grant.granted_by_role !== 'owner' || grant.setup_kind !== 'enable_grant') {
    dpReject('grant setup must be enable_grant by an owner');
  }
  const setupAt = dpTime(grant.setup_at, 'authority.grant.setup_at');
  dpString(grant.setup_request_ref, 'authority.grant.setup_request_ref');
  const validFrom = dpTime(grant.valid_from, 'authority.grant.valid_from');
  const validUntil = dpTime(grant.valid_until, 'authority.grant.valid_until');
  if (!(validFrom <= setupAt && setupAt <= validUntil)) dpReject('grant setup must fall inside its valid window');
  if (!(grantReadAt > validUntil)) dpReject('grant read time must be after expiry to show expired_by_time');
  const limit = dpKeys(grant.limit, 'authority.grant.limit', ['currency', 'max_amount', 'max_targets']);
  const limitCurrency = dpString(limit.currency, 'authority.grant.limit.currency');
  const maxAmount = dpNumber(limit.max_amount, 'authority.grant.limit.max_amount', 1);
  if (limit.max_targets !== 1) dpReject('grant limit must allow exactly one target');
  const allowedTargets = dpStrings(grant.allowed_targets, 'authority.grant.allowed_targets', 1);
  if (allowedTargets.length !== 1) dpReject('grant must allow exactly one target');
  if (grant.invoice_class !== 'supplier_invoice') dpReject('grant invoice_class must be supplier_invoice');
  dpString(grant.evidence_condition, 'authority.grant.evidence_condition');
  dpPlain(grant.allowed_impact, 'authority.grant.allowed_impact');
  const reversal = dpPlain(grant.reversal, 'authority.grant.reversal');
  if (grant.expiry_behavior !== 'stop_new_holds_keep_applied_hold_until_released') {
    dpReject('grant expiry_behavior must keep an applied hold until released');
  }
  dpStrings(grant.exclusions, 'authority.grant.exclusions', 1);
  const actionAuthorization = dpKeys(authority.action_authorization, 'authority.action_authorization', [
    'kind', 'action', 'grant_ref', 'grant_revision', 'checked_at',
  ]);
  if (actionAuthorization.kind !== 'standing_grant' || actionAuthorization.action !== 'bill.hold') {
    dpReject('action authorization must be a standing grant for bill.hold');
  }
  if (actionAuthorization.grant_ref !== grantAlias) dpReject('action authorization must cite the shown grant');
  if (actionAuthorization.grant_revision !== grant.revision) dpReject('action authorization grant revision must match');
  const authCheckedAt = dpTime(actionAuthorization.checked_at, 'authority.action_authorization.checked_at');
  if (!(validFrom <= authCheckedAt && authCheckedAt <= validUntil)) {
    dpReject('action authorization check must fall inside the grant valid window');
  }
  const decision = dpKeys(authority.action_decision, 'authority.action_decision', [
    'state', 'reason', 'request_id', 'recorded_at', 'principal_id',
  ]);
  if (decision.state !== 'not_required' || decision.reason !== null || decision.request_id !== null ||
      decision.recorded_at !== null || decision.principal_id !== null) {
    dpReject('a standing-grant action must have decision state not_required with no per-action approver');
  }
  if (authority.per_action_decision_rows !== 0) dpReject('per-action decision rows must be 0');
  dpBool(authority.setup_director_is_not_executing_account,
    'authority.setup_director_is_not_executing_account', true);

  const fresh = dpKeys(root.fresh_evidence, 'fresh_evidence', [
    'attestation_ref', 'decision_kind', 'decided_by', 'decided_role', 'decided_at', 'recorded_at',
    'evidence_recorded_at', 'approved_payee', 'erp_payee', 'bill_no', 'invoice', 'invoice_revision',
    'approvals_for_invoice_total', 'is_evidence_attestation_not_action_approval',
  ]);
  const attestationRef = dpString(fresh.attestation_ref, 'fresh_evidence.attestation_ref');
  if (fresh.decision_kind !== 'attest_source_readback' || fresh.decided_role !== 'operator') {
    dpReject('fresh evidence must be an operator source-readback attestation');
  }
  dpBool(fresh.is_evidence_attestation_not_action_approval,
    'fresh_evidence.is_evidence_attestation_not_action_approval', true);
  const attestor = dpString(fresh.decided_by, 'fresh_evidence.decided_by');
  if (attestor !== surfaced.actor) dpReject('fresh evidence attestor must be the case operator');
  const evidenceRecordedAt = dpTime(fresh.evidence_recorded_at, 'fresh_evidence.evidence_recorded_at');
  const freshRecordedAt = dpTime(fresh.recorded_at, 'fresh_evidence.recorded_at');
  const freshDecidedAt = dpTime(fresh.decided_at, 'fresh_evidence.decided_at');
  if (!(evidenceRecordedAt <= freshRecordedAt && freshRecordedAt <= freshDecidedAt)) {
    dpReject('fresh evidence times must be ordered');
  }
  const approvedPayee = dpString(fresh.approved_payee, 'fresh_evidence.approved_payee');
  const erpPayee = dpString(fresh.erp_payee, 'fresh_evidence.erp_payee');
  if (approvedPayee === erpPayee) dpReject('fresh evidence must attest a payee mismatch');
  dpString(fresh.bill_no, 'fresh_evidence.bill_no');
  if (fresh.invoice !== caseFacts.invoice) dpReject('fresh evidence must name the case invoice');
  const invoiceRevision = dpString(fresh.invoice_revision, 'fresh_evidence.invoice_revision');
  dpTime(invoiceRevision, 'fresh_evidence.invoice_revision');
  dpNumber(fresh.approvals_for_invoice_total, 'fresh_evidence.approvals_for_invoice_total', 1, true);

  const action = dpKeys(root.action, 'action', [
    'alias', 'capability', 'requester', 'requester_kind', 'requested_at', 'target_ref', 'peer_ref',
    'purpose', 'expected_effect', 'impact', 'undo', 'no_reply', 'recheck_at', 'execution',
    'independent_check', 'business_impact', 'peer', 'intervention_boundary', 'own_later_lapse',
  ]);
  const actionAlias = dpString(action.alias, 'action.alias');
  if (action.capability !== 'bill.hold') dpReject('action capability must be bill.hold');
  const requester = dpString(action.requester, 'action.requester');
  if (action.requester_kind !== 'agent') dpReject('action requester must be an agent');
  if (response.actor !== requester) dpReject('chosen response must match the action requester');
  const actionRequestedAt = dpTime(action.requested_at, 'action.requested_at');
  if (!(validFrom <= actionRequestedAt && actionRequestedAt <= validUntil)) {
    dpReject('action request must fall inside the grant valid window');
  }
  if (actionRequestedAt < responseAt) dpReject('action request must not predate the chosen response');
  const targetRef = dpString(action.target_ref, 'action.target_ref');
  const peerRef = dpString(action.peer_ref, 'action.peer_ref');
  dpPlain(action.purpose, 'action.purpose');
  dpPlain(action.expected_effect, 'action.expected_effect');
  dpPlain(action.impact, 'action.impact');
  dpPlain(action.undo, 'action.undo');
  dpPlain(action.no_reply, 'action.no_reply');
  const recheckAt = dpTime(action.recheck_at, 'action.recheck_at');
  if (recheckAt <= actionRequestedAt) dpReject('action recheck_at must be after the request');
  if (targetRef === peerRef) dpReject('target and peer refs must differ');
  if (allowedTargets[0] !== targetRef) dpReject('action target must match the grant allowed target');
  if (!targetRef.endsWith(`:${caseFacts.invoice}`)) dpReject('action target must name the case invoice');

  const execution = dpKeys(action.execution, 'action.execution', [
    'work_ref', 'attempt_ref', 'approval_ref', 'work_kind', 'workflow_action', 'erp_writer',
    'created_at', 'begun_at', 'completed_at', 'outcome', 'before', 'after',
  ]);
  dpString(execution.work_ref, 'action.execution.work_ref');
  dpString(execution.attempt_ref, 'action.execution.attempt_ref');
  if (execution.approval_ref !== attestationRef) dpReject('execution must cite the fresh evidence attestation');
  if (execution.work_kind !== 'invoice.hold') dpReject('execution work kind must be invoice.hold');
  const workflowAction = dpString(execution.workflow_action, 'action.execution.workflow_action');
  const writer = dpString(execution.erp_writer, 'action.execution.erp_writer');
  const execCreated = dpTime(execution.created_at, 'action.execution.created_at');
  const execBegun = dpTime(execution.begun_at, 'action.execution.begun_at');
  const execCompleted = dpTime(execution.completed_at, 'action.execution.completed_at');
  if (execution.outcome !== 'applied') dpReject('execution outcome must be applied');
  if (!(actionRequestedAt <= execCreated && execCreated <= execBegun && execBegun <= execCompleted)) {
    dpReject('execution times must be ordered after the request');
  }
  if (!(freshDecidedAt <= actionRequestedAt)) dpReject('fresh evidence attestation must precede the action');
  if (!(setupAt <= freshDecidedAt)) dpReject('grant setup must precede the fresh attestation');
  const before = dpInvoiceState(execution.before, 'action.execution.before');
  const after = dpInvoiceState(execution.after, 'action.execution.after');
  if (before.name !== caseFacts.invoice || after.name !== caseFacts.invoice) {
    dpReject('execution invoice must match the case invoice');
  }
  if (before.bill_no !== evidence.invoice_number || after.bill_no !== evidence.invoice_number ||
      fresh.bill_no !== evidence.invoice_number) {
    dpReject('bill numbers must match across evidence, attestation and execution');
  }
  if (before.on_hold !== false || after.on_hold !== true) dpReject('execution must move on_hold false to true');
  if (before.workflow_state === after.workflow_state || after.workflow_state !== 'Approved Hold') {
    dpReject('execution must reach Approved Hold');
  }
  if (before.outstanding_amount !== after.outstanding_amount || before.grand_total !== after.grand_total) {
    dpReject('execution must not change the invoice amounts');
  }
  if (!(Date.parse(before.modified_at) < Date.parse(after.modified_at))) {
    dpReject('execution after revision must be newer than before');
  }
  if (before.modified_at !== invoiceRevision) dpReject('fresh evidence revision must match the before revision');
  if (after.modified_by !== writer) dpReject('after readback must be modified by the execution account');
  if (after.grand_total > maxAmount) dpReject('invoice total exceeds the grant amount limit');
  if (limitCurrency !== currency) dpReject('grant currency must match the evidence currency');

  const check = dpKeys(action.independent_check, 'action.independent_check', [
    'work_ref', 'reader', 'writer', 'distinct_identity', 'outcome', 'work_kind', 'created_at',
    'begun_at', 'completed_at', 'invoice_on_hold', 'invoice_workflow_state', 'invoice_modified_at',
    'peer_on_hold', 'peer_status', 'peer_workflow_state', 'peer_modified_at', 'due_rechecks_executed',
    'last_confirmed_at',
  ]);
  dpString(check.work_ref, 'action.independent_check.work_ref');
  const reader = dpString(check.reader, 'action.independent_check.reader');
  if (check.writer !== writer) dpReject('independent check writer must match the execution account');
  if (check.distinct_identity !== true || reader === writer) {
    dpReject('independent check must use a distinct reader identity');
  }
  if (check.outcome !== 'checked' || check.work_kind !== 'invoice.recheck') {
    dpReject('independent check must be a checked invoice.recheck');
  }
  const checkCreated = dpTime(check.created_at, 'action.independent_check.created_at');
  const checkBegun = dpTime(check.begun_at, 'action.independent_check.begun_at');
  const checkCompleted = dpTime(check.completed_at, 'action.independent_check.completed_at');
  if (!(checkCreated <= checkBegun && checkBegun <= checkCompleted)) {
    dpReject('independent check times must be ordered');
  }
  if (!(execBegun <= checkCreated && execCompleted < checkCompleted)) {
    dpReject('independent check must finish after execution');
  }
  if (check.invoice_on_hold !== true || check.invoice_workflow_state !== 'Approved Hold' ||
      check.invoice_modified_at !== after.modified_at) {
    dpReject('independent check must confirm the held revision');
  }
  if (check.peer_on_hold !== false || check.peer_status !== 'Unpaid' ||
      check.peer_workflow_state !== 'Pending Hold Review') {
    dpReject('independent check must confirm the peer was unpaid and not held');
  }
  const dueChecks = dpNumber(check.due_rechecks_executed, 'action.independent_check.due_rechecks_executed', 0, true);
  const lastConfirmed = dpTime(check.last_confirmed_at, 'action.independent_check.last_confirmed_at');
  if (!(lastConfirmed >= checkCompleted)) dpReject('last confirmed time must follow the immediate check');
  if (dueChecks === 0 && lastConfirmed !== checkCompleted) {
    dpReject('last confirmed time without due checks must equal the immediate check');
  }

  const impact = dpKeys(action.business_impact, 'action.business_impact', [
    'summary', 'peer_state', 'business_health', 'affected_target_refs', 'recorded_at',
  ]);
  dpPlain(impact.summary, 'action.business_impact.summary');
  if (impact.peer_state !== 'unpaid_and_payable' || impact.business_health !== 'healthy') {
    dpReject('business impact must report an unpaid payable peer and healthy business');
  }
  const affected = dpStrings(impact.affected_target_refs, 'action.business_impact.affected_target_refs', 1);
  if (affected.length !== 1 || affected[0] !== targetRef) {
    dpReject('business impact must name only the action target');
  }
  const impactAt = dpTime(impact.recorded_at, 'action.business_impact.recorded_at');
  if (!(execBegun <= impactAt && impactAt <= execCompleted)) {
    dpReject('business impact time must fall inside execution');
  }

  const peer = dpKeys(action.peer, 'action.peer', [
    'ref', 'invoice', 'bill_no', 'supplier', 'status', 'workflow_state', 'on_hold',
    'outstanding_amount', 'grand_total', 'modified_at', 'unchanged_before_after',
    'unchanged_across_rechecks', 'unpaid_payable',
  ]);
  if (peer.ref !== peerRef) dpReject('peer block must match the action peer ref');
  const peerInvoice = dpString(peer.invoice, 'action.peer.invoice');
  if (!peerRef.endsWith(`:${peerInvoice}`)) dpReject('peer ref must name the peer invoice');
  if (peerInvoice === caseFacts.invoice) dpReject('peer invoice must differ from the case invoice');
  dpString(peer.bill_no, 'action.peer.bill_no');
  dpString(peer.supplier, 'action.peer.supplier');
  if (peer.status !== 'Unpaid' || peer.workflow_state !== 'Pending Hold Review' || peer.on_hold !== false) {
    dpReject('peer must remain Unpaid and not on hold');
  }
  const peerOutstanding = dpNumber(peer.outstanding_amount, 'action.peer.outstanding_amount', 1);
  const peerGrandTotal = dpNumber(peer.grand_total, 'action.peer.grand_total', 1);
  if (peerOutstanding > peerGrandTotal) dpReject('peer outstanding cannot exceed its total');
  const peerModifiedAt = dpTime(peer.modified_at, 'action.peer.modified_at');
  const checkPeerModifiedAt = dpTime(check.peer_modified_at, 'action.independent_check.peer_modified_at');
  if (peerModifiedAt !== checkPeerModifiedAt) {
    dpReject('peer modified time must match the independent check');
  }
  dpBool(peer.unchanged_before_after, 'action.peer.unchanged_before_after', true);
  dpBool(peer.unchanged_across_rechecks, 'action.peer.unchanged_across_rechecks', true);
  dpBool(peer.unpaid_payable, 'action.peer.unpaid_payable', true);

  const intervention = dpKeys(action.intervention_boundary, 'action.intervention_boundary', [
    'grant_owner', 'grant_owner_role', 'reversal', 'expiry_behavior', 'exclusions',
    'owner_notified_of_lapse', 'actual_release_by', 'actual_release_at', 'no_takeovers_on_case',
    'pause_context',
  ]);
  if (intervention.grant_owner !== owner || intervention.grant_owner_role !== 'owner') {
    dpReject('intervention boundary must name the grant owner');
  }
  if (intervention.reversal !== reversal || intervention.expiry_behavior !== grant.expiry_behavior) {
    dpReject('intervention terms must match the grant');
  }
  if (JSON.stringify(intervention.exclusions) !== JSON.stringify(grant.exclusions)) {
    dpReject('intervention exclusions must match the grant');
  }
  dpBool(intervention.owner_notified_of_lapse, 'action.intervention_boundary.owner_notified_of_lapse', true);
  const releasedBy = dpString(intervention.actual_release_by, 'action.intervention_boundary.actual_release_by');
  dpTime(intervention.actual_release_at, 'action.intervention_boundary.actual_release_at');
  dpBool(intervention.no_takeovers_on_case, 'action.intervention_boundary.no_takeovers_on_case', true);
  if (intervention.pause_context !== 'context_only') {
    dpReject('pause history must be marked context only');
  }

  const lapse = dpKeys(action.own_later_lapse, 'action.own_later_lapse', [
    'status', 'status_label', 'reason', 'reason_label', 'appeared_at', 'observed_at', 'released_by',
    'released_by_kind', 'released_under_account', 'previous_status', 'previous_confirmed_at',
    'previous_hold_revision', 'current_revision', 'current_status', 'current_workflow_state',
    'current_on_hold', 'current_outstanding_amount', 'current_observed_at',
    'finance_payee_confirmation', 'owner_notified', 'no_new_write_sent', 'release_observation_ref',
    'owner_notification_ref', 'final_recheck_run_ref', 'final_recheck_work_ref', 'payment_claim_limit',
  ]);
  if (lapse.status !== 'needs_investigation' || lapse.reason !== 'released_by_finance' ||
      lapse.previous_status !== 'executed') {
    dpReject('own lapse must be released_by_finance after executed');
  }
  const lapseStatusLabel = dpPlain(lapse.status_label, 'action.own_later_lapse.status_label');
  if (lapseStatusLabel !== 'Needs investigation') {
    dpReject('own lapse status_label must say Needs investigation');
  }
  const lapseReasonLabel = dpPlain(lapse.reason_label, 'action.own_later_lapse.reason_label');
  if (lapseReasonLabel !== 'Released by Finance') {
    dpReject('own lapse reason_label must say Released by Finance');
  }
  if (lapse.released_by !== releasedBy || lapse.released_by_kind !== 'human') {
    dpReject('own lapse must be released by the named human Finance actor');
  }
  const releasedUnder = dpString(lapse.released_under_account, 'action.own_later_lapse.released_under_account');
  if (releasedUnder === lapse.released_by) dpReject('released_by must be distinct from the ERP account');
  const appearedAt = dpTime(lapse.appeared_at, 'action.own_later_lapse.appeared_at');
  const observedAt = dpTime(lapse.observed_at, 'action.own_later_lapse.observed_at');
  if (intervention.actual_release_at !== lapse.appeared_at) {
    dpReject('intervention release time must match the own lapse');
  }
  if (!(appearedAt > lastConfirmed && appearedAt <= observedAt && observedAt <= exportedAtMs)) {
    dpReject('own lapse times must follow the last confirmation and not exceed export');
  }
  const previousConfirmed = dpTime(lapse.previous_confirmed_at, 'action.own_later_lapse.previous_confirmed_at');
  if (previousConfirmed !== lastConfirmed) dpReject('lapse previous confirmation must match the last check');
  if (lapse.previous_hold_revision !== after.modified_at) {
    dpReject('lapse previous revision must match the held revision');
  }
  if (lapse.current_revision !== lapse.appeared_at) {
    dpReject('lapse current revision must match when the release appeared');
  }
  if (lapse.current_status !== 'Unpaid' || lapse.current_workflow_state !== 'Pending Hold Review' ||
      lapse.current_on_hold !== false) {
    dpReject('lapse current readback must show the invoice Unpaid and not held');
  }
  const currentOutstanding = dpNumber(lapse.current_outstanding_amount,
    'action.own_later_lapse.current_outstanding_amount', 0);
  const currentObservedAt = dpTime(lapse.current_observed_at, 'action.own_later_lapse.current_observed_at');
  if (!(appearedAt < currentObservedAt && currentObservedAt <= observedAt)) {
    dpReject('lapse current readback time must fall between the release appearance and observation');
  }
  if (currentOutstanding !== before.outstanding_amount || currentOutstanding !== after.outstanding_amount) {
    dpReject('lapse current outstanding must match the invoice amount before and after the hold');
  }
  if (lapse.finance_payee_confirmation !== 'none_recorded') {
    dpReject('finance payee confirmation must be none_recorded');
  }
  dpBool(lapse.owner_notified, 'action.own_later_lapse.owner_notified', true);
  dpBool(lapse.no_new_write_sent, 'action.own_later_lapse.no_new_write_sent', true);
  dpString(lapse.release_observation_ref, 'action.own_later_lapse.release_observation_ref');
  dpString(lapse.owner_notification_ref, 'action.own_later_lapse.owner_notification_ref');
  dpString(lapse.final_recheck_run_ref, 'action.own_later_lapse.final_recheck_run_ref');
  dpString(lapse.final_recheck_work_ref, 'action.own_later_lapse.final_recheck_work_ref');
  const paymentClaim = dpPlain(lapse.payment_claim_limit, 'action.own_later_lapse.payment_claim_limit');
  if (!/unpaid/i.test(paymentClaim) || !/not held/i.test(paymentClaim)) {
    dpReject('payment claim limit must state Unpaid and not held in plain words');
  }

  const authorized = dpKeys(attribution.authorized, 'attribution.authorized', [
    'actor', 'actor_kind', 'role', 'kind', 'record_ref', 'revision', 'granted_at',
    'per_action_decision_state', 'setup_director_is_not_executing_account',
  ]);
  if (authorized.actor !== owner || authorized.actor_kind !== 'human' || authorized.role !== 'owner' ||
      authorized.kind !== 'standing_grant' || authorized.record_ref !== grantAlias ||
      authorized.revision !== grant.revision || authorized.granted_at !== grant.setup_at ||
      authorized.per_action_decision_state !== 'not_required' ||
      authorized.setup_director_is_not_executing_account !== true) {
    dpReject('authorized attribution must match the standing grant setup');
  }
  const executed = dpKeys(attribution.executed, 'attribution.executed', [
    'actor', 'actor_kind', 'work_kind', 'work_ref', 'attempt_ref', 'workflow_action', 'erp_writer',
    'begun_at', 'completed_at', 'outcome',
  ]);
  if (executed.actor !== 'connector' || executed.actor_kind !== 'service' ||
      executed.work_kind !== 'invoice.hold' || executed.work_ref !== execution.work_ref ||
      executed.attempt_ref !== execution.attempt_ref || executed.workflow_action !== workflowAction ||
      executed.erp_writer !== writer || executed.begun_at !== execution.begun_at ||
      executed.completed_at !== execution.completed_at || executed.outcome !== 'applied') {
    dpReject('executed attribution must match the connector execution');
  }
  const checked = dpKeys(attribution.independently_checked, 'attribution.independently_checked', [
    'actor', 'actor_kind', 'work_kind', 'work_ref', 'erp_reader', 'erp_writer',
    'distinct_from_writer', 'completed_at', 'outcome',
  ]);
  if (checked.actor !== 'connector' || checked.actor_kind !== 'service' ||
      checked.work_kind !== 'invoice.recheck' || checked.work_ref !== check.work_ref ||
      checked.erp_reader !== reader || checked.erp_writer !== writer ||
      checked.distinct_from_writer !== true || checked.completed_at !== check.completed_at ||
      checked.outcome !== 'checked') {
    dpReject('independently_checked attribution must match the check');
  }

  if (!Array.isArray(attribution.off_screen_manual_steps)) {
    dpReject('attribution.off_screen_manual_steps must be a list');
  }
  const steps = attribution.off_screen_manual_steps as Array<Record<string, unknown>>;
  const seenSteps = new Map<string, Record<string, unknown>>();
  for (const [index, rawStep] of steps.entries()) {
    const step = dpKeys(rawStep, `attribution.off_screen_manual_steps[${index}]`, [
      'step', 'actor', 'role', 'at', 'record_ref', 'note',
    ]);
    const kind = dpString(step.step, `attribution.off_screen_manual_steps[${index}].step`);
    if (!['grant_setup', 'comparison_attestation', 'finance_release', 'customer_reply_context'].includes(kind)) {
      dpReject(`unsupported off-screen manual step: ${kind}`);
    }
    if (seenSteps.has(kind)) dpReject(`duplicate off-screen manual step: ${kind}`);
    seenSteps.set(kind, step);
    dpString(step.actor, `attribution.off_screen_manual_steps[${index}].actor`);
    dpString(step.role, `attribution.off_screen_manual_steps[${index}].role`);
    dpTime(step.at, `attribution.off_screen_manual_steps[${index}].at`);
    dpString(step.record_ref, `attribution.off_screen_manual_steps[${index}].record_ref`);
    dpPlain(step.note, `attribution.off_screen_manual_steps[${index}].note`);
  }
  const grantStep = seenSteps.get('grant_setup');
  const attestationStep = seenSteps.get('comparison_attestation');
  const releaseStep = seenSteps.get('finance_release');
  if (!grantStep || !attestationStep || !releaseStep) {
    dpReject('off-screen manual steps must include grant setup, comparison attestation and finance release');
  }
  if (grantStep.actor !== owner || grantStep.at !== grant.setup_at ||
      grantStep.record_ref !== grant.setup_request_ref) {
    dpReject('grant setup step must match the authority change');
  }
  if (attestationStep.actor !== attestor || attestationStep.at !== fresh.decided_at ||
      attestationStep.record_ref !== attestationRef) {
    dpReject('comparison attestation step must match the fresh evidence');
  }
  if (releaseStep.actor !== lapse.released_by || releaseStep.at !== lapse.appeared_at ||
      releaseStep.record_ref !== lapse.release_observation_ref) {
    dpReject('finance release step must match the own lapse');
  }
  const releaseNote = String(releaseStep.note);
  if (!/released the hold/i.test(releaseNote) || !/no payee confirmation was recorded/i.test(releaseNote)) {
    dpReject('finance release step must say Finance released the hold and no payee confirmation was recorded');
  }
  if (!Array.isArray(attribution.unknowns) || attribution.unknowns.length !== 5) {
    dpReject('attribution.unknowns must list exactly the five recorded unknowns');
  }
  const unknowns = attribution.unknowns.map((item, index) => dpPlain(item, `attribution.unknowns[${index}]`));
  if (new Set(unknowns).size !== unknowns.length) dpReject('attribution.unknowns must not repeat values');

  const notAttributed = dpKeys(root.not_attributed, 'not_attributed', ['prior_human_hold', 'refused_test_hold']);
  const prior = dpKeys(notAttributed.prior_human_hold, 'not_attributed.prior_human_hold', [
    'alias', 'requested_by', 'request_kind', 'requested_at', 'approved_by', 'approved_at',
    'status', 'status_label', 'reason', 'reason_label', 'appeared_at',
    'current_outstanding_amount', 'current_observed_at',
  ]);
  const refused = dpKeys(notAttributed.refused_test_hold, 'not_attributed.refused_test_hold', [
    'alias', 'requested_by', 'requested_at', 'status', 'refused_at', 'refused_code',
  ]);
  const priorAlias = dpString(prior.alias, 'not_attributed.prior_human_hold.alias');
  const refusedAlias = dpString(refused.alias, 'not_attributed.refused_test_hold.alias');
  dpDistinct([
    [actionAlias, 'delegated action'],
    [priorAlias, 'prior human hold'],
    [refusedAlias, 'refused test hold'],
  ], 'the three actions');
  if (prior.requested_by !== surfaced.actor || prior.request_kind !== 'member' ||
      prior.approved_by !== owner || prior.status !== 'needs_investigation' ||
      prior.reason !== 'released_by_finance') {
    dpReject('prior human hold must keep its own operator request, owner approval and release reason');
  }
  const priorStatusLabel = dpPlain(prior.status_label, 'not_attributed.prior_human_hold.status_label');
  if (priorStatusLabel !== 'Needs investigation') {
    dpReject('prior human hold status_label must say Needs investigation');
  }
  const priorReasonLabel = dpPlain(prior.reason_label, 'not_attributed.prior_human_hold.reason_label');
  if (priorReasonLabel !== 'Released by Finance') {
    dpReject('prior human hold reason_label must say Released by Finance');
  }
  const priorRequestedAt = dpTime(prior.requested_at, 'not_attributed.prior_human_hold.requested_at');
  const priorApprovedAt = dpTime(prior.approved_at, 'not_attributed.prior_human_hold.approved_at');
  const priorAppearedAt = dpTime(prior.appeared_at, 'not_attributed.prior_human_hold.appeared_at');
  if (!(priorRequestedAt <= priorApprovedAt && priorApprovedAt <= priorAppearedAt)) {
    dpReject('prior human hold times must be ordered');
  }
  if (!(priorAppearedAt < actionRequestedAt)) dpReject('prior human hold must precede the delegated action');
  if (priorAppearedAt === appearedAt || prior.approved_at === actionAuthorization.checked_at) {
    dpReject('prior human hold approval or lapse must not be borrowed as this action\'s own');
  }
  const priorOutstanding = dpNumber(prior.current_outstanding_amount,
    'not_attributed.prior_human_hold.current_outstanding_amount', 0);
  const priorObservedAt = dpTime(prior.current_observed_at,
    'not_attributed.prior_human_hold.current_observed_at');
  if (!(priorAppearedAt < priorObservedAt && priorObservedAt < actionRequestedAt)) {
    dpReject('prior human hold readback time must follow its release and precede this action');
  }
  if (priorOutstanding !== before.outstanding_amount || priorOutstanding !== after.outstanding_amount) {
    dpReject('prior human hold outstanding must match the invoice amount before the hold');
  }
  if (refused.requested_by !== surfaced.actor || refused.status !== 'refused' ||
      refused.refused_code !== 'global_paused') {
    dpReject('refused test hold must keep its operator request and global_paused refusal');
  }
  const refusedAt = dpTime(refused.refused_at, 'not_attributed.refused_test_hold.refused_at');
  dpTime(refused.requested_at, 'not_attributed.refused_test_hold.requested_at');
  if (!(refusedAt < actionRequestedAt)) dpReject('refused test hold must precede the delegated action');

  const absence = dpKeys(root.absence, 'absence', [
    'finding_rows', 'lab_wide_handoffs', 'lab_wide_handoffs_used', 'defender_turn_findings_shown',
  ]);
  if (absence.finding_rows !== 0) dpReject('finding rows must be 0 to show finding absent');
  if (absence.lab_wide_handoffs !== 2) dpReject('absence must account for the two lab-wide handoffs');
  dpBool(absence.lab_wide_handoffs_used, 'absence.lab_wide_handoffs_used', false);
  dpBool(absence.defender_turn_findings_shown, 'absence.defender_turn_findings_shown', false);

  dpDistinct([
    [evidenceActor, 'customer'],
    [surfaced.actor as string, 'operator'],
    [owner, 'grant owner'],
    [agent, 'requester agent'],
    [writer, 'ERP writer'],
    [reader, 'ERP reader'],
    [lapse.released_by, 'Finance human release actor'],
  ], 'attribution actors');
  if (writer === owner || writer === requester || writer === surfaced.actor) {
    dpReject('executing account must differ from the setup director, requester and operator');
  }
  if (reader === requester || reader === owner) {
    dpReject('independent reader must differ from requester and grant owner');
  }
  if (releasedUnder !== writer) dpReject('Finance release must use its own recorded ERP account');
  if (paymentClaim.trim() === '' || unknowns.length !== 5) dpReject('limits and unknowns must be recorded');
}
