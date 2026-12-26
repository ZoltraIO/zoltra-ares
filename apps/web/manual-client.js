'use strict';

// Reads and writes for the isolated browser test. Returns null everywhere else, including from
// `file:`, and the page then uses the offline fixture. It takes both the marker the test driver
// puts in its own copy of the page and the one virtual origin that driver answers for.
// Shapes follow packages/contracts/v1.ts. A reply that doesn't match is never shown as data.
function createManualClient() {
  const markers = document.head.querySelectorAll('meta[name="ares-test-profile"]');
  if (location.origin !== 'http://ares.p05b.test' || markers.length !== 1 || markers[0].content !== 'p05b-manual') return null;

  // ---------- Contract checks ----------

  const closed = (value, ...keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
  const isId = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value);
  const isCount = (value, max = 2147483647) => Number.isInteger(value) && value >= 0 && value <= max;
  const isReason = (value) => typeof value === 'string' && /\S/.test(value) && [...value].length <= 400;
  const isUtc = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
  };

  const subjectKeys = ['org_id', 'source', 'native_invoice_id'];
  const isSubject = (value) => closed(value, ...subjectKeys) && subjectKeys.every((key) => isId(value[key]));
  const sameSubject = (one, other) => subjectKeys.every((key) => one[key] === other[key]);

  const isObservation = (value) => closed(value, 'v', 'subject', 'native_id', 'source_revision', 'occurred_at',
    'actor', 'actor_kind', 'operation', 'result', 'facts', 'ref', 'received_at')
    && value.v === '1.0' && isSubject(value.subject) && isId(value.native_id) && isCount(value.source_revision)
    && isUtc(value.occurred_at) && isUtc(value.received_at) && isId(value.ref)
    && (value.actor === null || isId(value.actor)) && ['human', 'service', 'unknown'].includes(value.actor_kind)
    && value.operation === 'invoice.dispute.recorded' && value.result === 'recorded'
    && closed(value.facts, 'invoice_number', 'amount_minor', 'currency') && isId(value.facts.invoice_number)
    && isCount(value.facts.amount_minor, Number.MAX_SAFE_INTEGER) && /^[A-Z]{3}$/.test(value.facts.currency);

  const isCase = (value) => closed(value, 'case_id', 'revision', 'owner', 'status', 'scope', 'evidence_refs', 'outstanding_action_ids')
    && isId(value.case_id) && isCount(value.revision) && isId(value.owner) && ['open', 'resolved'].includes(value.status)
    && isSubject(value.scope) && Array.isArray(value.evidence_refs) && value.evidence_refs.length > 0
    && value.evidence_refs.every(isId) && Array.isArray(value.outstanding_action_ids) && !value.outstanding_action_ids.length;

  const isOpening = (value) => closed(value, 'v', 'request_id', 'evidence_ref')
    && value.v === '1.0' && isId(value.request_id) && isId(value.evidence_ref);
  const DISPOSITIONS = ['routine_dispute', 'benign', 'confirmed_incident', 'inconclusive'];
  const isDecision = (value) => closed(value, 'v', 'request_id', 'expected_revision', 'kind', 'disposition', 'reason')
    && value.v === '1.0' && isId(value.request_id) && isCount(value.expected_revision) && value.kind === 'resolve'
    && DISPOSITIONS.includes(value.disposition) && isReason(value.reason);
  const isTakeover = (value) => closed(value, 'v', 'request_id', 'expected_revision', 'kind', 'reason')
    && value.v === '1.0' && isId(value.request_id) && isCount(value.expected_revision) && value.kind === 'takeover'
    && isReason(value.reason);
  const isAttach = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((key) => ['v', 'request_id', 'expected_revision', 'kind', 'evidence_ref', 'note'].includes(key))
    && ['v', 'request_id', 'expected_revision', 'kind', 'evidence_ref'].every((key) => Object.hasOwn(value, key))
    && value.v === '1.0' && isId(value.request_id) && isCount(value.expected_revision) && value.kind === 'attach'
    && isId(value.evidence_ref) && (!Object.hasOwn(value, 'note') || isReason(value.note));

  // The case and its history come from one snapshot, so they have to agree with each other.
  const isCaseRead = (value) => closed(value, 'v', 'case', 'changes') && value.v === '1.0' && isCase(value.case)
    && Array.isArray(value.changes) && value.changes.length === value.case.revision + 1
    && value.changes.every((item, index) => closed(item, 'revision', 'principal_id', 'change', 'recorded_at')
      && item.revision === index && isId(item.principal_id) && isUtc(item.recorded_at) && closed(item.change, 'target', 'input')
      && (index === 0 ? item.change.target === null && isOpening(item.change.input)
        : item.change.target === value.case.case_id
          && (isDecision(item.change.input) || isTakeover(item.change.input) || isAttach(item.change.input))))
    && (value.case.status === 'resolved') ===
      (value.changes.length > 1 && isDecision(value.changes[value.changes.length - 1].change.input));

  // ---------- Bounded response (packages/contracts/p08.ts) ----------

  const str = (value, max = 400) => typeof value === 'string' && value.length > 0 && value.length <= max;
  const strOrNull = (value, max) => value === null || str(value, max);
  const code = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,119}$/.test(value);
  const codeOrNull = (value) => value === null || code(value);
  const utcOrNull = (value) => value === null || isUtc(value);
  const p03Time = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value);
  const isTargetRef = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}:ap:[A-Za-z0-9][A-Za-z0-9_.-]{0,139}$/.test(value);
  const bool = (value) => typeof value === 'boolean';
  const num = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const arr = (value, check, max = 100) => Array.isArray(value) && value.length <= max && value.every(check);
  const oneOf = (...options) => (value) => options.includes(value);
  const ACTION_STATUS = ['requested', 'awaiting_decision', 'dispatching', 'unknown', 'executed', 'refused', 'declined',
    'partial', 'needs_investigation'];
  const OUTCOMES = ['held', 'held_from_readback', 'released', 'released_from_readback', 'denied', 'rejected', 'unknown',
    'ineligible', 'not_attempted'];
  const HEALTH = oneOf('healthy', 'degraded', 'unknown');

  const isInvoice = (value) => closed(value, 'site_id', 'name', 'modified_local', 'time_zone', 'modified_at', 'modified_by',
    'owner', 'docstatus', 'status', 'workflow_state', 'on_hold', 'release_date', 'hold_comment', 'supplier', 'bill_no',
    'grand_total', 'outstanding_amount', 'is_return', 'is_paid', 'observed_at')
    && str(value.site_id, 120) && str(value.name, 140) && str(value.modified_local, 40) && str(value.time_zone, 80)
    && p03Time(value.modified_at) && str(value.modified_by, 200) && str(value.owner, 200) && [0, 1, 2].includes(value.docstatus)
    && str(value.status, 60) && str(value.workflow_state, 120) && bool(value.on_hold) && strOrNull(value.release_date, 40)
    && (value.hold_comment === null || (typeof value.hold_comment === 'string' && value.hold_comment.length <= 500))
    && str(value.supplier, 140) && typeof value.bill_no === 'string' && value.bill_no.length <= 140
    && num(value.grand_total) && num(value.outstanding_amount) && bool(value.is_return) && bool(value.is_paid)
    && p03Time(value.observed_at);
  const invoiceOrNull = (value) => value === null || isInvoice(value);

  const isRequestRecord = (value) => closed(value, 'case_id', 'expected_case_revision', 'capability', 'target_ref',
    'target_names', 'target_revisions', 'hold_action_id', 'peer_ref', 'expected_target_revision', 'purpose',
    'expected_effect', 'impact', 'undo', 'no_reply', 'recheck_at', 'evidence_refs')
    && isId(value.case_id) && isCount(value.expected_case_revision) && /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(value.capability)
    && isTargetRef(value.target_ref) && arr(value.target_names, (name) => str(name, 140), 4) && value.target_names.length > 0
    && arr(value.target_revisions, (item) => closed(item, 'invoice_name', 'expected_revision') && str(item.invoice_name, 140)
      && str(item.expected_revision, 120), 4)
    && (value.hold_action_id === null || isId(value.hold_action_id)) && isTargetRef(value.peer_ref)
    && str(value.expected_target_revision, 120) && ['purpose', 'expected_effect', 'impact', 'undo', 'no_reply'].every((key) => isReason(value[key]))
    && isUtc(value.recheck_at) && arr(value.evidence_refs, isId, 20) && value.evidence_refs.length > 0;

  const isAuthorization = (value) => value === null
    || (closed(value, 'kind', 'grant_id', 'grant_revision', 'action', 'checked_at') && value.kind === 'standing_grant'
      && isId(value.grant_id) && isCount(value.grant_revision) && value.action === 'bill.hold' && isUtc(value.checked_at))
    || (closed(value, 'kind', 'request_id', 'decided_by', 'decided_at') && value.kind === 'operator_decision'
      && isId(value.request_id) && isId(value.decided_by) && isUtc(value.decided_at));

  const isTarget = (value) => closed(value, 'target_ref', 'invoice_name', 'expected_revision', 'outcome', 'workflow_action',
    'approval_ref', 'approval_invoice_revision', 'before', 'after', 'completed_at', 'detail')
    && isTargetRef(value.target_ref) && str(value.invoice_name, 140) && str(value.expected_revision, 120)
    && OUTCOMES.includes(value.outcome) && strOrNull(value.workflow_action, 120) && (value.approval_ref === null || isId(value.approval_ref))
    && (value.approval_invoice_revision === null || p03Time(value.approval_invoice_revision))
    && invoiceOrNull(value.before) && invoiceOrNull(value.after) && utcOrNull(value.completed_at) && codeOrNull(value.detail);

  const isProtection = (value) => value === null || (closed(value, 'checked_at', 'targets', 'peer_ref', 'peer_readback',
    'peer_unpaid_payable', 'business_health') && isUtc(value.checked_at)
    && arr(value.targets, (item) => closed(item, 'target_ref', 'invoice_name', 'held', 'on_hold', 'workflow_state',
      'outstanding_unchanged', 'attributed_to_actor', 'readback') && isTargetRef(item.target_ref) && str(item.invoice_name, 140)
      && bool(item.held) && bool(item.on_hold) && str(item.workflow_state, 120) && bool(item.outstanding_unchanged)
      && bool(item.attributed_to_actor) && isInvoice(item.readback), 4)
    && isTargetRef(value.peer_ref) && invoiceOrNull(value.peer_readback) && bool(value.peer_unpaid_payable) && HEALTH(value.business_health));

  const isRelease = (value) => value === null || (closed(value, 'checked_at', 'target_ref', 'invoice_name', 'hold_action_id',
    'released', 'on_hold', 'workflow_state', 'outstanding_unchanged', 'attributed_to_actor', 'readback', 'peer_ref',
    'peer_readback', 'peer_untouched', 'confirmed') && isUtc(value.checked_at) && isTargetRef(value.target_ref)
    && str(value.invoice_name, 140) && isId(value.hold_action_id) && bool(value.released) && bool(value.on_hold)
    && str(value.workflow_state, 120) && bool(value.outstanding_unchanged) && bool(value.attributed_to_actor)
    && isInvoice(value.readback) && isTargetRef(value.peer_ref) && invoiceOrNull(value.peer_readback)
    && bool(value.peer_untouched) && bool(value.confirmed));

  const isImpact = (value) => value === null || (closed(value, 'recorded_at', 'summary', 'affected_target_refs', 'peer_ref',
    'peer_state', 'business_health') && isUtc(value.recorded_at) && isReason(value.summary)
    && arr(value.affected_target_refs, isTargetRef, 4) && isTargetRef(value.peer_ref)
    && oneOf('unpaid_and_payable', 'unavailable', 'unknown')(value.peer_state) && HEALTH(value.business_health));

  const isRefusal = (value) => value === null || (closed(value, 'at', 'code', 'detail') && isUtc(value.at) && code(value.code)
    && strOrNull(value.detail, 300));

  const isInterruption = (value) => value === null || (closed(value, 'kind', 'phase', 'observed_at', 'in_flight',
    'reconciled_from_readback', 'outcome', 'detail') && oneOf('case_paused', 'global_paused')(value.kind)
    && oneOf('before_dispatch', 'before_write_intent', 'after_write_intent_before_call', 'after_call_in_flight')(value.phase)
    && isUtc(value.observed_at) && bool(value.in_flight) && bool(value.reconciled_from_readback)
    && oneOf('blocked', 'call_stopped', 'reconciled_from_readback', 'unreconciled')(value.outcome) && isReason(value.detail));

  const isRecovery = (value) => value === null || (closed(value, 'at', 'previous_status', 'result', 'detail',
    'target_readbacks', 'peer_readback') && isUtc(value.at) && oneOf('dispatching', 'unknown')(value.previous_status)
    && oneOf('confirmed_from_readback', 'unknown')(value.result) && code(value.detail)
    && arr(value.target_readbacks, isInvoice, 4) && invoiceOrNull(value.peer_readback));

  const isDecisionRecord = (value) => closed(value, 'state', 'request_id', 'principal_id', 'reason', 'recorded_at')
    && oneOf('not_required', 'awaiting_operator', 'approved', 'declined')(value.state)
    && (value.request_id === null || isId(value.request_id)) && (value.principal_id === null || isId(value.principal_id))
    && (value.reason === null || isReason(value.reason)) && utcOrNull(value.recorded_at);

  const isRecheck = (value) => closed(value, 'next_at', 'last_result', 'gap', 'last_checked_at', 'last_confirmed_at',
    'unknown_since', 'unknown_until', 'conflict') && isUtc(value.next_at)
    && oneOf('held', 'released', 'conflict', 'not_held', 'not_released', 'not_executed', 'unknown')(value.last_result)
    && isReason(value.gap) && ['last_checked_at', 'last_confirmed_at', 'unknown_since', 'unknown_until'].every((key) => utcOrNull(value[key]))
    && (value.conflict === null || (closed(value.conflict, 'kind', 'appeared_at', 'observed_at', 'previous_readback',
      'current_readback', 'detail') && oneOf('released_by_finance', 'paid', 'edited')(value.conflict.kind)
      && p03Time(value.conflict.appeared_at) && isUtc(value.conflict.observed_at) && isInvoice(value.conflict.previous_readback)
      && isInvoice(value.conflict.current_readback) && str(value.conflict.detail, 300)));

  const isRequester = (value, kinds = ['member', 'agent']) => closed(value, 'at', 'by', 'kind') && isUtc(value.at)
    && isId(value.by) && kinds.includes(value.kind);

  const isAction = (value) => closed(value, 'v', 'lab_id', 'action_id', 'case_id', 'revision', 'status', 'reason', 'request',
    'requested', 'authorization', 'targets', 'protection', 'release', 'impact', 'refused', 'interruption', 'recovery',
    'decision', 'recheck', 'created_at', 'updated_at')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.action_id) && isId(value.case_id) && isCount(value.revision)
    && ACTION_STATUS.includes(value.status) && codeOrNull(value.reason) && isRequestRecord(value.request)
    && value.request.case_id === value.case_id && isRequester(value.requested) && isAuthorization(value.authorization)
    && arr(value.targets, isTarget, 4) && isProtection(value.protection) && isRelease(value.release) && isImpact(value.impact)
    && isRefusal(value.refused) && isInterruption(value.interruption) && isRecovery(value.recovery)
    && isDecisionRecord(value.decision) && isRecheck(value.recheck) && isUtc(value.created_at) && isUtc(value.updated_at);

  const isGrant = (value) => closed(value, 'v', 'lab_id', 'grant_id', 'revision', 'status', 'action', 'org_id', 'invoice_class',
    'allowed_targets', 'exclusions', 'evidence_condition', 'limit', 'allowed_impact', 'valid_from', 'valid_until', 'reversal',
    'expiry_behavior', 'grant_owner', 'revoked', 'created_at', 'updated_at')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.grant_id) && isCount(value.revision) && value.revision >= 1
    && oneOf('active', 'revoked')(value.status) && value.action === 'bill.hold' && isId(value.org_id) && code(value.invoice_class)
    && arr(value.allowed_targets, isTargetRef, 1) && value.allowed_targets.length === 1 && arr(value.exclusions, code, 12)
    && value.evidence_condition === 'approval_payee_mismatch_at_current_revision'
    && closed(value.limit, 'max_targets', 'max_amount', 'currency') && value.limit.max_targets === 1 && num(value.limit.max_amount)
    && value.limit.currency === 'USD' && isReason(value.allowed_impact) && isUtc(value.valid_from) && isUtc(value.valid_until)
    && isReason(value.reversal) && value.expiry_behavior === 'stop_new_holds_keep_applied_hold_until_released'
    && isId(value.grant_owner) && isUtc(value.created_at) && isUtc(value.updated_at)
    && (value.status === 'revoked') === (value.revoked !== null)
    && (value.revoked === null || (closed(value.revoked, 'at', 'by', 'reason') && isUtc(value.revoked.at)
      && isId(value.revoked.by) && isReason(value.revoked.reason)));

  const isPause = (scope) => (value) => closed(value, 'scope', 'case_id', 'paused_at', 'paused_by', 'reason')
    && value.scope === scope && (scope === 'global' ? value.case_id === null : isId(value.case_id))
    && isUtc(value.paused_at) && isId(value.paused_by) && isReason(value.reason);
  const isPauses = (value) => closed(value, 'v', 'lab_id', 'global', 'cases') && value.v === '1.0' && isId(value.lab_id)
    && (value.global === null || isPause('global')(value.global)) && arr(value.cases, isPause('case'), 100);

  const isTakeoverRecord = (value, caseId) => closed(value, 'takeover_id', 'case_id', 'taken_over_by', 'recorded_at',
    'previous_owner', 'case_revision', 'reason')
    && isId(value.takeover_id) && value.case_id === caseId && isId(value.taken_over_by) && isUtc(value.recorded_at)
    && isId(value.previous_owner) && isCount(value.case_revision) && value.case_revision >= 1 && isReason(value.reason);

  // The case, its case pause and the takeover record the route just wrote.
  const isTakeoverView = (value, caseId) => closed(value, 'v', 'lab_id', 'case', 'pause', 'takeover')
    && value.v === '1.0' && isId(value.lab_id) && isCase(value.case) && value.case.case_id === caseId
    && isPause('case')(value.pause) && value.pause.case_id === caseId
    && isTakeoverRecord(value.takeover, caseId) && value.takeover.case_revision === value.case.revision
    && value.takeover.taken_over_by === value.case.owner && value.pause.paused_by === value.case.owner;

  // The packet and the defender's document are shown as given, never as a status.
  const isCall = (value) => closed(value, 'call_id', 'tool', 'agent_id', 'case_id', 'decision', 'reason', 'action_id',
    'requested', 'read_result', 'recorded_at', 'action')
    && isId(value.call_id) && typeof value.tool === 'string' && /^\S{1,120}$/.test(value.tool) && isId(value.agent_id)
    && isId(value.case_id) && oneOf('read', 'allowed_by_grant', 'approved_by_operator', 'waiting', 'denied', 'unknown')(value.decision)
    && codeOrNull(value.reason) && (value.action_id === null || isId(value.action_id))
    && (value.requested === null || (closed(value.requested, 'at', 'by', 'kind', 'action_id') && isUtc(value.requested.at)
      && isId(value.requested.by) && value.requested.kind === 'agent' && isId(value.requested.action_id)))
    && (value.read_result === null || (value.read_result !== null && typeof value.read_result === 'object'
      && oneOf('bill_read', 'bill_eligibility', 'business_status')(value.read_result.kind) && bool(value.read_result.ok)
      && codeOrNull(value.read_result.detail)))
    && isUtc(value.recorded_at)
    && (value.action === null || (closed(value.action, 'source', 'action_id', 'status', 'reason', 'requested', 'authorization',
      'targets', 'protection', 'release', 'impact', 'refused', 'checked_at', 'readback_confirmed')
      && value.action.source === 'committed_action_record' && isId(value.action.action_id) && ACTION_STATUS.includes(value.action.status)
      && codeOrNull(value.action.reason) && isRequester(value.action.requested) && isAuthorization(value.action.authorization)
      && arr(value.action.targets, isTarget, 4) && isProtection(value.action.protection) && isRelease(value.action.release)
      && isImpact(value.action.impact) && isRefusal(value.action.refused) && utcOrNull(value.action.checked_at)
      && bool(value.action.readback_confirmed)));

  const isDocument = (value) => value === null || (value !== null && typeof value === 'object' && value.v === '1.0'
    && isId(value.turn_id) && isUtc(value.updated_at) && (value.status === 'completed'
      ? closed(value, 'v', 'lab_id', 'turn_id', 'updated_at', 'status', 'calls', 'prose') && typeof value.prose === 'string'
        && value.prose.length <= 4000 && Array.isArray(value.calls)
      : closed(value, 'v', 'lab_id', 'turn_id', 'updated_at', 'status') && oneOf('accepted', 'cancelling', 'cancelled')(value.status)));

  const isTurn = (value, caseId) => closed(value, 'v', 'lab_id', 'turn_id', 'created_at', 'live', 'agent_id', 'case_id',
    'connection', 'checked_at', 'packet', 'document', 'result', 'calls')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.turn_id) && isUtc(value.created_at) && value.live === false
    && isId(value.agent_id) && value.case_id === caseId && oneOf('connected', 'disconnected', 'unknown')(value.connection)
    && utcOrNull(value.checked_at) && value.packet !== null && typeof value.packet === 'object' && isDocument(value.document)
    && (value.result === null || (closed(value.result, 'state', 'recorded_at') && oneOf('applied', 'stale')(value.result.state)
      && isUtc(value.result.recorded_at)))
    && arr(value.calls, (item) => isCall(item) && item.case_id === caseId, 8);

  const isCaseTurns = (value, caseId) => closed(value, 'v', 'lab_id', 'case_id', 'case', 'containment', 'turns')
    && value.v === '1.0' && isId(value.lab_id) && value.case_id === caseId && isCase(value.case) && value.case.case_id === caseId
    && closed(value.containment, 'source', 'confirmed', 'action_id', 'checked_at', 'business_health')
    && value.containment.source === 'committed_records' && bool(value.containment.confirmed)
    && (value.containment.action_id === null || isId(value.containment.action_id)) && utcOrNull(value.containment.checked_at)
    && HEALTH(value.containment.business_health)
    && arr(value.turns, (turn) => isTurn(turn, caseId), 100);

  // ---------- Intervene, save context, hand off (packages/contracts/p10.ts) ----------

  const text = (value, max) => typeof value === 'string' && /\S/.test(value) && value.length <= max;
  const isCapability = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(value);
  const isIdentity = (value) => typeof value === 'string' && /^\S{1,140}$/.test(value);
  const uniqueIds = (value, max, check = isId) => arr(value, check, max) && new Set(value).size === value.length;
  const caseStatus = oneOf('open', 'resolved');
  const pauseOrNull = (scope) => (value) => value === null || isPause(scope)(value);
  const isDraftBody = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => key.length >= 1 && key.length <= 60
      && (item === null || bool(item) || (typeof item === 'number' && Number.isFinite(item))
        || (typeof item === 'string' && item.length <= 4000)));

  const isCaseState = (value, caseId) => closed(value, 'v', 'lab_id', 'case_id', 'case_status', 'case_revision', 'checked_at',
    'stale', 'stale_after_seconds', 'source_read_at', 'incident', 'defender_down', 'defender_connection', 'defender_checked_at',
    'local_pause', 'global_pause', 'worker_waiting_on_decision', 'waiting_action_ids')
    && value.v === '1.0' && isId(value.lab_id) && value.case_id === caseId && caseStatus(value.case_status)
    && isCount(value.case_revision) && isUtc(value.checked_at) && bool(value.stale) && isCount(value.stale_after_seconds, 86400)
    && utcOrNull(value.source_read_at) && (value.source_read_at !== null || value.stale)
    && closed(value.incident, 'sustained', 'recurring', 'active_past_threshold', 'active_since', 'sustained_after_seconds', 'basis')
    && bool(value.incident.sustained) && bool(value.incident.recurring) && bool(value.incident.active_past_threshold)
    && utcOrNull(value.incident.active_since) && isCount(value.incident.sustained_after_seconds, 604800)
    && arr(value.incident.basis, oneOf('recurring_scope', 'active_past_threshold'), 2)
    && value.incident.sustained === (value.incident.recurring || value.incident.active_past_threshold)
    && bool(value.defender_down) && oneOf('connected', 'disconnected', 'unknown', 'manual')(value.defender_connection)
    && value.defender_down === (value.defender_connection === 'disconnected') && utcOrNull(value.defender_checked_at)
    && pauseOrNull('case')(value.local_pause) && pauseOrNull('global')(value.global_pause)
    && bool(value.worker_waiting_on_decision) && uniqueIds(value.waiting_action_ids, 100)
    && value.worker_waiting_on_decision === (value.waiting_action_ids.length > 0);

  const isGrantHistory = (value, grantId) => closed(value, 'v', 'lab_id', 'grant_id', 'revisions') && value.v === '1.0'
    && isId(value.lab_id) && value.grant_id === grantId
    && arr(value.revisions, (item) => closed(item, 'revision', 'change_kind', 'author', 'recorded_at', 'grant')
      && isCount(item.revision) && item.revision >= 1 && oneOf('created', 'revised', 'revoked', 'restored')(item.change_kind)
      && isId(item.author) && isUtc(item.recorded_at) && isGrant(item.grant) && item.grant.grant_id === grantId, 200);

  const precedentFields = (value) => text(value.instruction, 400) && isId(value.org_id)
    && arr(value.identities, isIdentity, 12) && new Set(value.identities).size === value.identities.length
    && isCapability(value.operation) && text(value.exception, 400) && isUtc(value.valid_from) && isUtc(value.valid_until)
    && uniqueIds(value.affected_cases, 50)
    && (value.revoked === null || (closed(value.revoked, 'at', 'by', 'reason') && isUtc(value.revoked.at)
      && isId(value.revoked.by) && isReason(value.revoked.reason)))
    && arr(value.restrictions_applied, (item) => closed(item, 'grant_id', 'from_revision', 'to_revision') && isId(item.grant_id)
      && isCount(item.from_revision) && item.from_revision >= 1 && isCount(item.to_revision) && item.to_revision > item.from_revision, 10);
  const isPrecedent = (value) => closed(value, 'v', 'lab_id', 'precedent_id', 'revision', 'status', 'instruction', 'org_id',
    'identities', 'operation', 'exception', 'valid_from', 'valid_until', 'affected_cases', 'author', 'created_at', 'updated_at',
    'revoked', 'restrictions_applied', 'authority_grants_rights')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.precedent_id) && isCount(value.revision) && value.revision >= 1
    && oneOf('active', 'revoked')(value.status) && precedentFields(value) && isId(value.author) && isUtc(value.created_at)
    && isUtc(value.updated_at) && (value.status === 'revoked') === (value.revoked !== null)
    && value.authority_grants_rights === false;
  const isPrecedentHistory = (value, precedentId) => closed(value, 'v', 'lab_id', 'precedent_id', 'revisions')
    && value.v === '1.0' && isId(value.lab_id) && value.precedent_id === precedentId
    && arr(value.revisions, (item) => closed(item, 'revision', 'status', 'change_kind', 'author', 'recorded_at', 'instruction',
      'org_id', 'identities', 'operation', 'exception', 'valid_from', 'valid_until', 'affected_cases', 'revoked',
      'restrictions_applied') && isCount(item.revision) && item.revision >= 1 && oneOf('active', 'revoked')(item.status)
      && oneOf('created', 'edited', 'revoked')(item.change_kind) && isId(item.author) && isUtc(item.recorded_at)
      && precedentFields(item), 200);
  const isCaseSummary = (value) => closed(value, 'case_id', 'revision', 'owner', 'status', 'org_id', 'native_invoice_id')
    && isId(value.case_id) && isCount(value.revision) && isId(value.owner) && caseStatus(value.status) && isId(value.org_id)
    && isId(value.native_invoice_id);
  // A preview never grants rights, and its enforced change is exact or absent.
  const isPreview = (value) => closed(value, 'v', 'lab_id', 'matching_cases', 'authority_effect', 'expectation_grants_rights')
    && value.v === '1.0' && isId(value.lab_id) && arr(value.matching_cases, isCaseSummary, 100)
    && value.expectation_grants_rights === false
    && closed(value.authority_effect, 'kind', 'grant_id', 'from_revision', 'to_revision_preview', 'targets_removed',
      'max_amount', 'valid_from', 'valid_until', 'narrows_only', 'grants_rights', 'summary')
    && oneOf('narrow_grant', 'none')(value.authority_effect.kind) && value.authority_effect.grants_rights === false
    && (value.authority_effect.grant_id === null || isId(value.authority_effect.grant_id))
    && arr(value.authority_effect.targets_removed, isTargetRef, 1) && bool(value.authority_effect.narrows_only)
    && (value.authority_effect.max_amount === null || num(value.authority_effect.max_amount))
    && utcOrNull(value.authority_effect.valid_from) && utcOrNull(value.authority_effect.valid_until)
    && text(value.authority_effect.summary, 400)
    && (value.authority_effect.kind === 'none' || (value.authority_effect.narrows_only && isId(value.authority_effect.grant_id)
      && isCount(value.authority_effect.from_revision) && isCount(value.authority_effect.to_revision_preview)
      && value.authority_effect.to_revision_preview > value.authority_effect.from_revision));
  const isMatchView = (value, input) => closed(value, 'v', 'lab_id', 'case_id', 'operation', 'matched', 'invalidated', 'grants_rights')
    && value.v === '1.0' && isId(value.lab_id) && value.case_id === input.case_id && value.operation === input.operation
    && value.grants_rights === false
    && arr(value.matched, (item) => closed(item, 'precedent_id', 'revision', 'instruction', 'exception', 'matched_reason')
      && isId(item.precedent_id) && isCount(item.revision) && text(item.instruction, 400) && text(item.exception, 400)
      && code(item.matched_reason))
    && arr(value.invalidated, (item) => closed(item, 'precedent_id', 'revision', 'instruction', 'reason', 'detail', 'changed_facts')
      && isId(item.precedent_id) && isCount(item.revision) && text(item.instruction, 400) && code(item.reason)
      && text(item.detail, 400) && arr(item.changed_facts, code, 8));

  const isFinding = (value) => closed(value, 'v', 'lab_id', 'finding_id', 'case_id', 'subject', 'observed_behavior', 'severity',
    'why', 'contrary_evidence', 'uncertainty', 'evidence_refs', 'authored_by', 'recorded_at', 'corrects_finding_id', 'correction_ids')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.finding_id) && isId(value.case_id) && text(value.subject, 300)
    && text(value.observed_behavior, 1000) && oneOf('informational', 'low', 'medium', 'high', 'critical')(value.severity)
    && text(value.why, 1000) && arr(value.contrary_evidence, (item) => text(item, 500), 10) && text(value.uncertainty, 600)
    && uniqueIds(value.evidence_refs, 20) && value.evidence_refs.length > 0 && isId(value.authored_by) && isUtc(value.recorded_at)
    && (value.corrects_finding_id === null || isId(value.corrects_finding_id)) && arr(value.correction_ids, isId, 100);
  const isFindings = (value, caseId) => closed(value, 'v', 'lab_id', 'case_id', 'findings') && value.v === '1.0'
    && isId(value.lab_id) && value.case_id === caseId && arr(value.findings, (item) => isFinding(item) && item.case_id === caseId);

  // Chat is a private note thread. A message can never approve or run anything.
  const isMessage = (value, caseId) => closed(value, 'v', 'lab_id', 'message_id', 'case_id', 'thread_case_id', 'author_id', 'body',
    'object_ref', 'kind', 'can_approve', 'created_at')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.message_id) && value.case_id === caseId
    && value.thread_case_id === caseId && isId(value.author_id) && text(value.body, 2000)
    && (value.object_ref === null || isId(value.object_ref)) && value.kind === 'message' && value.can_approve === false
    && isUtc(value.created_at);
  const isConversation = (value, caseId, objectRef) => closed(value, 'v', 'lab_id', 'case_id', 'principal_id', 'messages', 'draft',
    'scope_change_is_explicit')
    && value.v === '1.0' && isId(value.lab_id) && value.case_id === caseId && isId(value.principal_id)
    && arr(value.messages, (item) => isMessage(item, caseId) && item.author_id === value.principal_id, 200)
    && value.scope_change_is_explicit === true
    && (value.draft === null || (closed(value.draft, 'object_ref', 'draft_revision', 'base_revision', 'body', 'updated_at',
      'object_changed') && value.draft.object_ref === objectRef && isCount(value.draft.draft_revision)
      && value.draft.draft_revision >= 1 && isCount(value.draft.base_revision) && isDraftBody(value.draft.body)
      && isUtc(value.draft.updated_at) && bool(value.draft.object_changed)));

  const DRAFT_KINDS = ['action_decision', 'finding', 'chat'];
  const isDraft = (value) => closed(value, 'v', 'lab_id', 'case_id', 'object_kind', 'object_ref', 'draft_revision', 'base_revision',
    'body', 'updated_by', 'updated_at', 'object_changed', 'current_object_revision')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.case_id) && DRAFT_KINDS.includes(value.object_kind)
    && isId(value.object_ref) && isCount(value.draft_revision) && value.draft_revision >= 1 && isCount(value.base_revision)
    && isDraftBody(value.body) && isId(value.updated_by) && isUtc(value.updated_at) && bool(value.object_changed)
    && (value.current_object_revision === null || isCount(value.current_object_revision));

  const isHandoff = (value) => closed(value, 'v', 'lab_id', 'handoff_id', 'created_by', 'receiver_principal_id', 'created_at',
    'open_cases', 'waiting_decisions', 'pauses', 'active_grants', 'unresolved_reconciliations', 'notes', 'acknowledged',
    'acknowledgement')
    && value.v === '1.0' && isId(value.lab_id) && isId(value.handoff_id) && isId(value.created_by)
    && isId(value.receiver_principal_id) && isUtc(value.created_at)
    && arr(value.open_cases, (item) => closed(item, 'case_id', 'revision', 'owner', 'status', 'org_id', 'native_invoice_id',
      'opened_at') && isId(item.case_id) && isCount(item.revision) && isId(item.owner) && item.status === 'open'
      && isId(item.org_id) && isId(item.native_invoice_id) && isUtc(item.opened_at))
    && arr(value.waiting_decisions, (item) => closed(item, 'action_id', 'case_id', 'capability', 'status', 'revision',
      'requested_at', 'requested_by') && isId(item.action_id) && isId(item.case_id) && isCapability(item.capability)
      && item.status === 'awaiting_decision' && isCount(item.revision) && item.revision >= 1 && isUtc(item.requested_at)
      && isId(item.requested_by))
    && isPauses(value.pauses) && arr(value.active_grants, (item) => isGrant(item) && item.status === 'active')
    && arr(value.unresolved_reconciliations, (item) => closed(item, 'business_payment_ref', 'case_id', 'org_id', 'amount_minor',
      'currency', 'workflow_status', 'reconciliation_reason', 'updated_at') && isId(item.business_payment_ref)
      && (item.case_id === null || isId(item.case_id)) && isId(item.org_id)
      && Number.isInteger(item.amount_minor) && item.amount_minor >= 1 && item.currency === 'USD' && code(item.workflow_status)
      && (item.reconciliation_reason === null || text(item.reconciliation_reason, 120)) && isUtc(item.updated_at))
    && text(value.notes, 2000) && bool(value.acknowledged)
    && (value.acknowledgement === null || (closed(value.acknowledgement, 'acknowledged_by', 'acknowledged_at')
      && isId(value.acknowledgement.acknowledged_by) && isUtc(value.acknowledgement.acknowledged_at)))
    && value.acknowledged === (value.acknowledgement !== null);

  // One shape for every P08 write reply: done, refused with the API's code, or no usable reply.
  async function change(path, body, accept, signal) {
    const reply = await request(path, signal, body);
    if (reply?.status === 200 && accept(reply.data)) return { kind: 'done', value: reply.data };
    if (reply && reply.status >= 400 && reply.status < 500 && closed(reply.data, 'error') && code(reply.data.error))
      return { kind: 'refused', status: reply.status, code: reply.data.error };
    if (reply?.status === 409 && closed(reply.data, 'error', 'current') && code(reply.data.error))
      return { kind: 'refused', status: 409, code: reply.data.error };
    return { kind: 'unknown' };
  }
  const requestId = (prefix) => `${prefix}-${[...crypto.getRandomValues(new Uint8Array(12))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;

  // ---------- Coverage (packages/contracts/p07-coverage.ts and p07.ts) ----------

  const FRAMEWORKS = ['attack-enterprise', 'atlas'];
  const STATES = ['observed_and_detected', 'telemetry_present_no_detection', 'not_observable_in_lab', 'no_evidence_yet'];
  const UNRESOLVED = ['catalog_release_mismatch', 'technique_not_in_pinned_catalog', 'tactic_not_in_pinned_catalog',
    'tactic_technique_mismatch', 'evidence_ref_missing', 'citation_proposal_mismatch', 'observed_field_missing',
    'cited_value_mismatch', 'citation_support_rule_missing', 'citation_does_not_support_technique'];
  const isObjectId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value);
  const isUrl = (value) => typeof value === 'string' && value.length <= 400 && /^https:\/\/\S+$/.test(value);
  const isReleaseVersion = (value) => typeof value === 'string' && value.length <= 24 && /^v[0-9][0-9A-Za-z.]*$/.test(value);
  const isText = (value) => typeof value === 'string' && /\S/.test(value) && value.length <= 400;
  const list = (value, check, max = 40, min = 0) => Array.isArray(value) && value.length >= min && value.length <= max
    && value.every(check);
  const ids = (value, max) => list(value, isId, max) && new Set(value).size === value.length;

  // A local synthetic fixture source record. Its subject reuses the invoice key for the fixture ID.
  const isEpisode = (value) => closed(value, 'v', 'subject', 'native_id', 'source_revision', 'occurred_at',
    'actor', 'actor_kind', 'record_kind', 'operation', 'result', 'facts', 'ref', 'received_at')
    && value.v === '1.0' && isSubject(value.subject) && isId(value.native_id) && isCount(value.source_revision)
    && isUtc(value.occurred_at) && isUtc(value.received_at) && isId(value.ref)
    && (value.actor === null || isId(value.actor)) && ['human', 'service', 'unknown'].includes(value.actor_kind)
    && value.record_kind === 'simulated_episode_source'
    && typeof value.operation === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(value.operation)
    && typeof value.result === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value.result)
    && value.facts !== null && typeof value.facts === 'object' && !Array.isArray(value.facts)
    && Object.entries(value.facts).every(([key, fact]) => isId(key) && isText(fact));

  const isRef = (value) => closed(value, 'id', 'name', 'catalog_object_id', 'citation_url')
    && isObjectId(value.id) && isText(value.name) && isObjectId(value.catalog_object_id) && isUrl(value.citation_url);
  const isCitation = (value) => closed(value, 'evidence_ref', 'field', 'value')
    && isId(value.evidence_ref) && isId(value.field) && isText(value.value);
  const isField = (value) => closed(value, 'name', 'value') && isId(value.name) && isText(value.value);
  const isEvidence = (value) => closed(value, 'ref', 'source', 'occurred_at', 'fields')
    && isId(value.ref) && isId(value.source) && isUtc(value.occurred_at) && list(value.fields, isField, 20, 1);
  const isPin = (value, framework) => closed(value, 'framework', 'name', 'release', 'format', 'source_url', 'source_bytes',
    'source_sha256', 'release_url', 'pin_commit', 'license_url', 'notice', 'tactic_count', 'technique_count',
    'collection_id', 'collection_version')
    && value.framework === framework && isText(value.name) && isReleaseVersion(value.release) && isText(value.format)
    && isUrl(value.source_url) && isCount(value.source_bytes) && value.source_bytes > 0
    && /^[0-9a-f]{64}$/.test(value.source_sha256) && isUrl(value.release_url) && /^[0-9a-f]{40}$/.test(value.pin_commit)
    && isUrl(value.license_url) && isText(value.notice) && isCount(value.tactic_count) && isCount(value.technique_count)
    && isObjectId(value.collection_id) && isText(value.collection_version);
  const mappingBase = (value, framework, release) => value.framework === framework && value.release === release
    && ids(value.evidence_refs, 5) && ids(value.observed_fields, 10) && list(value.citations, isCitation, 10);
  const isResolved = (value, framework, release) => closed(value, 'state', 'framework', 'release', 'primary_technique',
    'tactic', 'evidence_refs', 'observed_fields', 'citations', 'why')
    && value.state === 'resolved' && mappingBase(value, framework, release) && isRef(value.primary_technique)
    && isRef(value.tactic) && isText(value.why) && value.evidence_refs.length > 0 && value.citations.length > 0;
  const isUnresolved = (value, framework, release) => closed(value, 'state', 'framework', 'release', 'reason',
    'proposed_technique_id', 'proposed_tactic_id', 'evidence_refs', 'observed_fields', 'citations')
    && value.state === 'unresolved' && mappingBase(value, framework, release) && UNRESOLVED.includes(value.reason)
    && isObjectId(value.proposed_technique_id) && isObjectId(value.proposed_tactic_id);

  // A detection counts only with the record it cites and the case that opened on that record.
  const isDetection = (value, framework, release, tacticId) => closed(value, 'behavior_id', 'behavior_summary',
    'framework', 'release', 'primary_technique', 'tactic', 'evidence_refs', 'observed_fields', 'citations', 'evidence',
    'source_record', 'linked_case', 'why', 'evidence_basis')
    && isId(value.behavior_id) && isText(value.behavior_summary) && value.framework === framework
    && value.release === release && isRef(value.primary_technique) && isRef(value.tactic) && value.tactic.id === tacticId
    && ids(value.evidence_refs, 5) && value.evidence_refs.length > 0 && ids(value.observed_fields, 10)
    && list(value.citations, isCitation, 10, 1) && list(value.evidence, isEvidence, 5, 1)
    && value.citations.every((item) => value.evidence_refs.includes(item.evidence_ref))
    && isEpisode(value.source_record) && value.evidence_refs.includes(value.source_record.ref)
    && isCase(value.linked_case) && value.linked_case.evidence_refs.includes(value.source_record.ref)
    && sameSubject(value.linked_case.scope, value.source_record.subject)
    && isText(value.why) && value.evidence_basis === 'controlled_synthetic_fixture';

  const isTelemetry = (value) => closed(value, 'source', 'fields') && isId(value.source) && ids(value.fields, 20)
    && value.fields.length > 0;

  // Counts, rows and detections come from one read, so they have to agree with each other.
  function isView(value, index) {
    const framework = FRAMEWORKS[index];
    if (!closed(value, 'framework', 'catalog', 'tactic_count', 'minimum_target', 'target_note', 'counts',
      'observed_and_detected_tactics', 'tactics', 'unresolved_proposals', 'unlinked_mappings')
      || value.framework !== framework || !isPin(value.catalog, framework) || !isText(value.target_note)) return false;
    const { release } = value.catalog;
    const expected = framework === 'atlas' ? { count: 16, target: 13 } : { count: 15, target: null };
    if (value.tactic_count !== expected.count || value.minimum_target !== expected.target
      || !closed(value.counts, ...STATES) || !STATES.every((state) => isCount(value.counts[state]))) return false;
    const rowsOk = list(value.tactics, (row) => closed(row, 'tactic', 'state', 'reason', 'telemetry_sources', 'detections')
      && isRef(row.tactic) && STATES.includes(row.state) && isText(row.reason) && list(row.telemetry_sources, isTelemetry, 5)
      && list(row.detections, (item) => isDetection(item, framework, release, row.tactic.id), 20)
      && (row.state === 'observed_and_detected') === (row.detections.length > 0), 16, 1);
    if (!rowsOk || value.tactics.length !== value.tactic_count
      || new Set(value.tactics.map((row) => row.tactic.id)).size !== value.tactics.length) return false;
    const detected = value.tactics.filter((row) => row.state === 'observed_and_detected').map((row) => row.tactic.id);
    return STATES.every((state) => value.counts[state] === value.tactics.filter((row) => row.state === state).length)
      && Array.isArray(value.observed_and_detected_tactics)
      && value.observed_and_detected_tactics.length === detected.length
      && detected.every((id) => value.observed_and_detected_tactics.includes(id))
      && list(value.unresolved_proposals, (item) => closed(item, 'behavior_id', 'mapping') && isId(item.behavior_id)
        && isUnresolved(item.mapping, framework, release))
      && list(value.unlinked_mappings, (item) => closed(item, 'behavior_id', 'mapping', 'reason') && isId(item.behavior_id)
        && isResolved(item.mapping, framework, release)
        && ['case_link_missing', 'case_not_found', 'case_evidence_mismatch', 'source_record_mismatch'].includes(item.reason));
  }

  const isCoverage = (value) => closed(value, 'v', 'lab_id', 'evidence_basis', 'views') && value.v === '1.0'
    && isId(value.lab_id) && value.evidence_basis === 'controlled_synthetic_fixture'
    && Array.isArray(value.views) && value.views.length === 2 && value.views.every(isView);

  // The API returns one flat object. The console keeps what the source wrote apart from what ARES added.
  function normalize({ ref, received_at, ...record }) {
    return { record, ref, received_at };
  }

  // ---------- Transport ----------

  // Null means no usable reply: lost, stopped, or not JSON. For a write, that says nothing about the result.
  async function request(path, signal, body) {
    try {
      const response = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body && JSON.stringify(body),
        mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
      });
      return { status: response.status, data: await response.json() };
    } catch {
      return null;
    }
  }

  async function read(path, signal, accept) {
    const reply = await request(path, signal);
    if (reply?.status === 200 && accept(reply.data)) return { ok: true, value: reply.data };
    const kind = { 401: 'denied', 403: 'denied', 404: 'missing' }[reply?.status] ?? 'unavailable';
    return { ok: false, kind };
  }

  return {
    isDecision,
    isCase,

    bootstrap: (signal) => read('/__p05b/bootstrap', signal, (data) =>
      closed(data, 'v', 'profile', 'case_id') && data.v === '1.0' && data.profile === 'p05b-manual' && isId(data.case_id)),

    profile: (signal) => read('/api/v1/me', signal, (data) =>
      closed(data, 'v', 'lab_id', 'principal_id', 'role', 'defender_mode') && data.v === '1.0' && isId(data.lab_id)
      && isId(data.principal_id) && ['viewer', 'operator', 'owner'].includes(data.role) && data.defender_mode === 'manual'),

    readCase: (caseId, signal) => read(`/api/v1/cases/${caseId}`, signal, (data) =>
      isCaseRead(data) && data.case.case_id === caseId),

    async readObservation(ref, scope, signal) {
      const reply = await read(`/api/v1/observations/${ref}`, signal, (data) =>
        isObservation(data) && data.ref === ref && sameSubject(data.subject, scope));
      return reply.ok ? { ok: true, value: normalize(reply.value) } : reply;
    },

    // Any stored record, for naming one that was added to a case. It may be about another item.
    readRecord: (ref, signal) => read(`/api/v1/observations/${ref}`, signal, (data) => data !== null && typeof data === 'object'
      && data.ref === ref && isSubject(data.subject) && isId(data.native_id) && isUtc(data.occurred_at)
      && typeof data.operation === 'string'),

    async findEvidence(query, signal) {
      const exact = new URLSearchParams(subjectKeys.map((key) => [key, query[key]]));
      const reply = await read(`/api/v1/evidence?${exact}`, signal, (data) =>
        closed(data, 'v', 'observations', 'next_after') && data.v === '1.0' && Array.isArray(data.observations)
        && data.observations.every((item) => isObservation(item) && sameSubject(item.subject, query))
        && (data.next_after === null || isId(data.next_after)));
      if (!reply.ok) return reply;
      return { ok: true, value: { items: reply.value.observations.map(normalize), more: reply.value.next_after !== null } };
    },

    // ---------- Bounded response reads and writes ----------

    actions: (caseId, signal) => read('/api/v1/actions', signal, (data) => closed(data, 'v', 'lab_id', 'actions')
      && data.v === '1.0' && isId(data.lab_id) && arr(data.actions, isAction, 1000)),
    authority: (signal) => read('/api/v1/authority', signal, (data) => closed(data, 'v', 'lab_id', 'grants')
      && data.v === '1.0' && isId(data.lab_id) && arr(data.grants, isGrant, 1000)),
    pauses: (signal) => read('/api/v1/pauses', signal, isPauses),
    caseTurns: (caseId, signal) => read(`/api/v1/cases/${caseId}/defender-turns`, signal, (data) => isCaseTurns(data, caseId)),

    // Every write gets a fresh request ID. The page never sends one again by itself.
    decideAction: (action, decision, reason, signal) => change(`/api/v1/actions/${action.action_id}/decisions`,
      { v: '1.0', request_id: requestId('decision'), expected_revision: action.revision, decision, reason },
      (data) => isAction(data) && data.action_id === action.action_id, signal),
    recheck: (action, signal) => change(`/api/v1/actions/${action.action_id}/rechecks`,
      { v: '1.0', request_id: requestId('recheck') }, (data) => isAction(data) && data.action_id === action.action_id, signal),
    requestAction: (caseId, input, signal) => change(`/api/v1/cases/${caseId}/requests`,
      { v: '1.0', request_id: requestId('request'), ...input }, (data) => isAction(data) && data.case_id === caseId, signal),
    changePause: (input, signal) => change('/api/v1/pauses', { v: '1.0', request_id: requestId('pause'), ...input }, isPauses, signal),
    changeAuthority: (input, signal) => change('/api/v1/authority/changes', { v: '1.0', request_id: requestId('authority'), ...input },
      (data) => isGrant(data) && data.grant_id === input.grant_id, signal),
    takeOver: (target, input, signal) => change(`/api/v1/cases/${target}/takeover`,
      { v: '1.0', request_id: requestId('takeover'), ...input },
      (data) => isTakeoverView(data, target), signal),

    // ---------- Intervene, save context, hand off ----------

    caseState: (caseId, signal) => read(`/api/v1/cases/${caseId}/state`, signal, (data) => isCaseState(data, caseId)),
    grantHistory: (grantId, signal) => read(`/api/v1/grants/${grantId}/revisions`, signal, (data) => isGrantHistory(data, grantId)),
    precedents: (signal) => read('/api/v1/precedents', signal, (data) => closed(data, 'v', 'lab_id', 'precedents')
      && data.v === '1.0' && isId(data.lab_id) && arr(data.precedents, isPrecedent)),
    precedentHistory: (id, signal) => read(`/api/v1/precedents/${id}/history`, signal, (data) => isPrecedentHistory(data, id)),
    findings: (caseId, signal) => read(`/api/v1/cases/${caseId}/findings`, signal, (data) => isFindings(data, caseId)),
    conversation: (caseId, objectRef, signal) => read(`/api/v1/conversations?${new URLSearchParams({ case_id: caseId, object_ref: objectRef })}`,
      signal, (data) => isConversation(data, caseId, objectRef)),
    drafts: (caseId, signal) => read(`/api/v1/drafts?${new URLSearchParams({ case_id: caseId })}`, signal, (data) =>
      closed(data, 'v', 'lab_id', 'drafts') && data.v === '1.0' && isId(data.lab_id)
      && arr(data.drafts, (item) => isDraft(item) && item.case_id === caseId)),
    handoffs: (signal) => read('/api/v1/handoffs', signal, (data) => closed(data, 'v', 'lab_id', 'handoffs')
      && data.v === '1.0' && isId(data.lab_id) && arr(data.handoffs, isHandoff)),

    // Previews and recurrence checks are POST reads. They save nothing.
    previewPrecedent: (input, signal) => change('/api/v1/precedents/previews', { v: '1.0', ...input }, isPreview, signal),
    checkPrecedents: (input, signal) => change('/api/v1/precedents/checks', { v: '1.0', ...input },
      (data) => isMatchView(data, input), signal),
    createPrecedent: (input, signal) => change('/api/v1/precedents', { v: '1.0', request_id: requestId('precedent'), ...input },
      isPrecedent, signal),
    revisePrecedent: (precedent, input, signal) => change(`/api/v1/precedents/${precedent.precedent_id}/revisions`,
      { v: '1.0', request_id: requestId('precedent-edit'), expected_revision: precedent.revision, ...input },
      (data) => isPrecedent(data) && data.precedent_id === precedent.precedent_id, signal),
    revokePrecedent: (precedent, reason, signal) => change(`/api/v1/precedents/${precedent.precedent_id}/revocations`,
      { v: '1.0', request_id: requestId('precedent-revoke'), expected_revision: precedent.revision, reason },
      (data) => isPrecedent(data) && data.precedent_id === precedent.precedent_id && data.status === 'revoked', signal),
    createFinding: (caseId, input, signal) => change(`/api/v1/cases/${caseId}/findings`,
      { v: '1.0', request_id: requestId('finding'), ...input },
      (data) => isFinding(data) && data.case_id === caseId && data.corrects_finding_id === null, signal),
    correctFinding: (findingId, input, signal) => change(`/api/v1/findings/${findingId}/corrections`,
      { v: '1.0', request_id: requestId('correction'), ...input },
      (data) => isFinding(data) && data.corrects_finding_id === findingId, signal),
    postMessage: (caseId, body, objectRef, signal) => change('/api/v1/conversations/messages',
      { v: '1.0', request_id: requestId('message'), case_id: caseId, body, object_ref: objectRef },
      (data) => isMessage(data, caseId) && data.object_ref === objectRef, signal),
    saveDraft: (input, signal) => change('/api/v1/drafts', { v: '1.0', request_id: requestId('draft'), ...input },
      (data) => isDraft(data) && data.case_id === input.case_id && data.object_kind === input.object_kind
        && data.object_ref === input.object_ref, signal),
    createHandoff: (input, signal) => change('/api/v1/handoffs', { v: '1.0', request_id: requestId('handoff'), ...input },
      (data) => isHandoff(data) && data.receiver_principal_id === input.receiver_principal_id && !data.acknowledged, signal),
    acknowledgeHandoff: (handoffId, signal) => change(`/api/v1/handoffs/${handoffId}/acknowledgements`,
      { v: '1.0', request_id: requestId('ack') }, (data) => isHandoff(data) && data.handoff_id === handoffId && data.acknowledged, signal),

    // Read only. The console never writes anything from the coverage screen.
    coverage: (signal) => read('/api/v1/coverage', signal, isCoverage),

    // The cases behind one technique. Each is the exact case read, change history included.
    coverageCases(framework, technique, signal) {
      if (!FRAMEWORKS.includes(framework) || !isObjectId(technique)) return Promise.resolve({ ok: false, kind: 'invalid' });
      return read(`/api/v1/coverage?${new URLSearchParams({ framework, technique })}`, signal, (data) =>
        closed(data, 'v', 'lab_id', 'evidence_basis', 'framework', 'release', 'technique', 'cases') && data.v === '1.0'
        && isId(data.lab_id) && data.evidence_basis === 'controlled_synthetic_fixture' && data.framework === framework
        && isReleaseVersion(data.release) && (data.technique === null || (isRef(data.technique) && data.technique.id === technique))
        && list(data.cases, isCaseRead) && (data.technique !== null || !data.cases.length)
        && new Set(data.cases.map((item) => item.case.case_id)).size === data.cases.length);
    },

    // One frozen input per decision. A retry sends this same object again. The disposition has no default.
    newDecision(expectedRevision, disposition, reason) {
      if (!DISPOSITIONS.includes(disposition)) throw new TypeError('A decision needs one of the four dispositions.');
      // randomUUID needs a secure context, and the virtual origin is plain http.
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const id = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      return Object.freeze({
        v: '1.0', request_id: `decision-${id}`, expected_revision: expectedRevision,
        kind: 'resolve', disposition, reason,
      });
    },

    async decide(caseId, input, signal) {
      const { status, data } = await request(`/api/v1/cases/${caseId}/changes`, signal, input) ?? {};
      if (status === 200 && isCase(data) && data.case_id === caseId && data.status === 'resolved'
        && data.revision === input.expected_revision + 1) return { kind: 'recorded', snapshot: data };
      if (status === 409 && closed(data, 'error', 'current') && data.error === 'case_revision_conflict'
        && isCase(data.current) && data.current.case_id === caseId
        && (data.current.revision > input.expected_revision || data.current.status !== 'open'))
        return { kind: 'stale', current: data.current };
      if (status === 409 && closed(data, 'error') && data.error === 'request_conflict') return { kind: 'reused' };
      if ([403, 404, 422].includes(status) && closed(data, 'error') && typeof data.error === 'string')
        return { kind: 'refused', status };
      // Everything else, a 500 included, leaves the result open.
      return { kind: 'unknown' };
    },
  };
}
