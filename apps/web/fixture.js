'use strict';

// In-memory stand-in for the local manual API. Shapes follow packages/contracts/v1.ts and
// the invoice values follow apps/api/synthetic.ts. The fixture-* IDs, receipt time and opening
// time belong to this page; the API assigns its own. Nothing here is sent or stored.
const FIXTURE = Object.freeze({
  labId: 'copperline',
  principalId: 'analyst',
  caseId: 'fixture-case-0042',
  observationRef: 'fixture-observation-0042',
});

function createFixtureStore() {
  const now = () => new Date().toISOString();
  const subject = { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-0042' };
  const record = {
    v: '1.0', subject,
    native_id: 'ticket-42', source_revision: 1, occurred_at: '2026-12-19T09:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', operation: 'invoice.dispute.recorded',
    result: 'recorded', facts: { invoice_number: 'INV-0042', amount_minor: 18200, currency: 'USD' },
  };
  const receivedAt = now();
  let current;
  let changes;

  function append(requestId, target, input) {
    changes.push({
      revision: current.revision, principal_id: FIXTURE.principalId,
      change: { target, input: { v: '1.0', request_id: requestId, ...input } }, recorded_at: now(),
    });
  }

  function reset() {
    current = {
      case_id: FIXTURE.caseId, revision: 0, owner: FIXTURE.principalId, status: 'open',
      scope: subject, evidence_refs: [FIXTURE.observationRef], outstanding_action_ids: [],
    };
    changes = [];
    append('fixture-open', null, { evidence_ref: FIXTURE.observationRef });
  }
  reset();

  return {
    reset,
    readCase: () => structuredClone({ v: '1.0', case: current, changes }),
    // `record` is what the source wrote. `ref` and `received_at` are added on receipt.
    readObservation: () => structuredClone({ record, ref: FIXTURE.observationRef, received_at: receivedAt }),
    findEvidence: (query) => Object.keys(subject).every((key) => subject[key] === query[key])
      ? [FIXTURE.observationRef] : [],
    resolve(requestId, expectedRevision, reason) {
      if (current.status !== 'open' || current.revision !== expectedRevision)
        return { status: 409, body: structuredClone({ error: 'case_revision_conflict', current }) };
      current = { ...current, revision: current.revision + 1, status: 'resolved' };
      append(requestId, FIXTURE.caseId, {
        expected_revision: expectedRevision, kind: 'resolve', disposition: 'routine_dispute', reason,
      });
      return { status: 200, body: structuredClone(current) };
    },
  };
}
