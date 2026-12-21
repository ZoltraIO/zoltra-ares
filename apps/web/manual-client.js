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
  const isDecision = (value) => closed(value, 'v', 'request_id', 'expected_revision', 'kind', 'disposition', 'reason')
    && value.v === '1.0' && isId(value.request_id) && isCount(value.expected_revision) && value.kind === 'resolve'
    && value.disposition === 'routine_dispute' && isReason(value.reason);

  // The case and its history come from one snapshot, so they have to agree with each other.
  const isCaseRead = (value) => closed(value, 'v', 'case', 'changes') && value.v === '1.0' && isCase(value.case)
    && Array.isArray(value.changes) && value.changes.length === value.case.revision + 1
    && value.changes.every((item, index) => closed(item, 'revision', 'principal_id', 'change', 'recorded_at')
      && item.revision === index && isId(item.principal_id) && isUtc(item.recorded_at) && closed(item.change, 'target', 'input')
      && (index === 0 ? item.change.target === null && isOpening(item.change.input)
        : item.change.target === value.case.case_id && isDecision(item.change.input)))
    && (value.case.status === 'resolved') === (value.changes.length > 1);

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

    async findEvidence(query, signal) {
      const exact = new URLSearchParams(subjectKeys.map((key) => [key, query[key]]));
      const reply = await read(`/api/v1/evidence?${exact}`, signal, (data) =>
        closed(data, 'v', 'observations', 'next_after') && data.v === '1.0' && Array.isArray(data.observations)
        && data.observations.every((item) => isObservation(item) && sameSubject(item.subject, query))
        && (data.next_after === null || isId(data.next_after)));
      if (!reply.ok) return reply;
      return { ok: true, value: { items: reply.value.observations.map(normalize), more: reply.value.next_after !== null } };
    },

    // One frozen input per decision. A retry sends this same object again.
    newDecision(expectedRevision, reason) {
      // randomUUID needs a secure context, and the virtual origin is plain http.
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const id = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      return Object.freeze({
        v: '1.0', request_id: `decision-${id}`, expected_revision: expectedRevision,
        kind: 'resolve', disposition: 'routine_dispute', reason,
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
