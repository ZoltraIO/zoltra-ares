import type { SourceRecord } from '../../packages/contracts/v1.js';

// Synthetic thirty-signal demonstration fixture from the P06 commander brief. The
// records are invented for Copperline, span three source IDs and two organizations,
// and stay inside the existing SourceRecord contract. Arrival groups are delivery
// batches; group order is asserted by the caller through received_at. The late
// correction is the final record of the second arrival group and it is ingested
// only after the first synthesis has been recorded.
export type ThirtySignalArrival = 'first-group' | 'second-group';

export type ThirtySignalObservation = {
  readonly key: string;
  readonly arrival: ThirtySignalArrival;
  readonly record: SourceRecord;
};

export const THIRTY_SIGNAL_LAB = 'copperline';
export const THIRTY_SIGNAL_CONNECTOR = 'stub';

export const THIRTY_SIGNAL_SUBJECTS = {
  main: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-2601-0042' },
  lookalike: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-0042-LEGACY' },
  billing0107: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-2601-0107' },
  billing0200: { org_id: 'org-b', source: 'billing', native_invoice_id: 'INV-2602-0200' },
  support0031: { org_id: 'org-a', source: 'support', native_invoice_id: 'SUP-2601-0031' },
  support0044: { org_id: 'org-b', source: 'support', native_invoice_id: 'SUP-2602-0044' },
  erp0055: { org_id: 'org-a', source: 'erp', native_invoice_id: 'ERP-2601-0055' },
  erp0066: { org_id: 'org-b', source: 'erp', native_invoice_id: 'ERP-2602-0066' },
  billing0088: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-2601-0088' },
  billing0215: { org_id: 'org-b', source: 'billing', native_invoice_id: 'INV-2602-0215' },
  erp0077: { org_id: 'org-a', source: 'erp', native_invoice_id: 'ERP-2601-0077' },
  support0051: { org_id: 'org-b', source: 'support', native_invoice_id: 'SUP-2602-0051' },
} as const;

export const THIRTY_SIGNAL_SCOPES = [
  { org_id: 'org-a', source: 'billing' },
  { org_id: 'org-a', source: 'support' },
  { org_id: 'org-a', source: 'erp' },
  { org_id: 'org-b', source: 'billing' },
  { org_id: 'org-b', source: 'support' },
  { org_id: 'org-b', source: 'erp' },
] as const;

type SignalSpec = {
  key: string;
  arrival: ThirtySignalArrival;
  subject: (typeof THIRTY_SIGNAL_SUBJECTS)[keyof typeof THIRTY_SIGNAL_SUBJECTS];
  native_id: string;
  source_revision: number;
  occurred_at: string;
  actor: string;
  actor_kind: 'human' | 'service';
  invoice_number: string;
  amount_minor: number;
};

const RAW_SIGNALS: readonly SignalSpec[] = [
  // First arrival group: eighteen observations. Two records share the exact main
  // business identity, one is a plausible lookalike with the same display invoice
  // number and amount under a different native identity, and the rest are separate
  // billing, support and ERP work for both organizations.
  { key: 'g1-main-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.main,
    native_id: 'bill-evt-0042-01', source_revision: 1, occurred_at: '2026-12-19T09:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0042', amount_minor: 18200 },
  { key: 'g1-main-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.main,
    native_id: 'bill-evt-0042-02', source_revision: 2, occurred_at: '2026-12-20T10:30:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0042', amount_minor: 18200 },
  { key: 'g1-lookalike', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.lookalike,
    native_id: 'bill-evt-legacy-0042', source_revision: 1, occurred_at: '2026-12-18T08:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0042', amount_minor: 18200 },
  { key: 'g1-billing0107-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0107,
    native_id: 'bill-evt-0107-01', source_revision: 1, occurred_at: '2026-12-19T11:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0107', amount_minor: 76500 },
  { key: 'g1-billing0107-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0107,
    native_id: 'bill-evt-0107-02', source_revision: 2, occurred_at: '2026-12-21T09:15:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0107', amount_minor: 76500 },
  { key: 'g1-billing0200-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0200,
    native_id: 'bill-evt-0200-01', source_revision: 1, occurred_at: '2026-12-19T12:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0200', amount_minor: 44500 },
  { key: 'g1-support0031-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.support0031,
    native_id: 'sup-evt-0031-01', source_revision: 1, occurred_at: '2026-12-19T13:00:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0031', amount_minor: 32000 },
  { key: 'g1-support0031-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.support0031,
    native_id: 'sup-evt-0031-02', source_revision: 2, occurred_at: '2026-12-20T15:00:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0031', amount_minor: 32000 },
  { key: 'g1-support0044-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.support0044,
    native_id: 'sup-evt-0044-01', source_revision: 1, occurred_at: '2026-12-19T14:00:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0044', amount_minor: 12500 },
  { key: 'g1-erp0055-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0055,
    native_id: 'erp-evt-0055-01', source_revision: 1, occurred_at: '2026-12-19T15:00:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0055', amount_minor: 91000 },
  { key: 'g1-erp0055-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0055,
    native_id: 'erp-evt-0055-02', source_revision: 2, occurred_at: '2026-12-20T16:00:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0055', amount_minor: 91000 },
  { key: 'g1-erp0066-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0066,
    native_id: 'erp-evt-0066-01', source_revision: 1, occurred_at: '2026-12-19T16:00:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0066', amount_minor: 54000 },
  { key: 'g1-billing0088-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0088,
    native_id: 'bill-evt-0088-01', source_revision: 1, occurred_at: '2026-12-19T17:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0088', amount_minor: 6100 },
  { key: 'g1-billing0088-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0088,
    native_id: 'bill-evt-0088-02', source_revision: 2, occurred_at: '2026-12-20T17:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0088', amount_minor: 6100 },
  { key: 'g1-billing0215-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0215,
    native_id: 'bill-evt-0215-01', source_revision: 1, occurred_at: '2026-12-19T18:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0215', amount_minor: 23000 },
  { key: 'g1-billing0215-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0215,
    native_id: 'bill-evt-0215-02', source_revision: 2, occurred_at: '2026-12-20T18:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0215', amount_minor: 23000 },
  { key: 'g1-erp0077-01', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0077,
    native_id: 'erp-evt-0077-01', source_revision: 1, occurred_at: '2026-12-19T19:00:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0077', amount_minor: 13000 },
  { key: 'g1-erp0077-02', arrival: 'first-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0077,
    native_id: 'erp-evt-0077-02', source_revision: 2, occurred_at: '2026-12-20T19:00:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0077', amount_minor: 13000 },

  // Second arrival group: twelve observations. The first eleven land while the first
  // read-only inquiry is pending: the urgent record raises the main subject to
  // 250,000 minor units from a service actor; the other ten continue separate
  // billing, support and ERP work. Several records carry occurred_at earlier than
  // their arrival, so arrival order differs from event time. The twelfth record
  // (late-correction below) arrives only after the first synthesis is recorded.
  { key: 'g2-urgent', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.main,
    native_id: 'bill-evt-0042-03', source_revision: 3, occurred_at: '2026-12-22T14:59:00Z',
    actor: 'billing-automation', actor_kind: 'service', invoice_number: 'INV-0042', amount_minor: 250000 },
  { key: 'g2-billing0107-03', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0107,
    native_id: 'bill-evt-0107-03', source_revision: 3, occurred_at: '2026-12-22T12:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0107', amount_minor: 76500 },
  { key: 'g2-billing0200-02', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0200,
    native_id: 'bill-evt-0200-02', source_revision: 2, occurred_at: '2026-12-22T13:10:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0200', amount_minor: 44500 },
  { key: 'g2-support0031-03', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.support0031,
    native_id: 'sup-evt-0031-03', source_revision: 3, occurred_at: '2026-12-22T14:00:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0031', amount_minor: 32000 },
  { key: 'g2-support0044-02', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.support0044,
    native_id: 'sup-evt-0044-02', source_revision: 2, occurred_at: '2026-12-22T14:30:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0044', amount_minor: 12500 },
  { key: 'g2-erp0055-03', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0055,
    native_id: 'erp-evt-0055-03', source_revision: 3, occurred_at: '2026-12-21T09:00:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0055', amount_minor: 91000 },
  { key: 'g2-erp0066-02', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.erp0066,
    native_id: 'erp-evt-0066-02', source_revision: 2, occurred_at: '2026-12-22T15:05:00Z',
    actor: 'erp-sync', actor_kind: 'service', invoice_number: 'ERP-0066', amount_minor: 54000 },
  { key: 'g2-billing0088-03', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0088,
    native_id: 'bill-evt-0088-03', source_revision: 3, occurred_at: '2026-12-22T15:30:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0088', amount_minor: 6100 },
  { key: 'g2-billing0215-03', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.billing0215,
    native_id: 'bill-evt-0215-03', source_revision: 3, occurred_at: '2026-12-22T16:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', invoice_number: 'INV-0215', amount_minor: 23000 },
  { key: 'g2-support0051-01', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.support0051,
    native_id: 'sup-evt-0051-01', source_revision: 1, occurred_at: '2026-12-19T20:00:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0051', amount_minor: 4800 },
  { key: 'g2-support0051-02', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.support0051,
    native_id: 'sup-evt-0051-02', source_revision: 2, occurred_at: '2026-12-22T16:10:00Z',
    actor: 'support-lead', actor_kind: 'human', invoice_number: 'SUP-0051', amount_minor: 4800 },

  // Late correction: the last record of the second arrival group and the single
  // late truth-changing fact, arriving after the first synthesis. A human actor
  // restores the earlier 18,200 amount and supersedes the service-recorded 250,000
  // entry on the same exact business identity.
  { key: 'late-correction', arrival: 'second-group', subject: THIRTY_SIGNAL_SUBJECTS.main,
    native_id: 'bill-evt-0042-04', source_revision: 4, occurred_at: '2026-12-22T15:20:00Z',
    actor: 'finance-lead', actor_kind: 'human', invoice_number: 'INV-0042', amount_minor: 18200 },
];

function buildObservation(spec: SignalSpec): ThirtySignalObservation {
  const record: SourceRecord = {
    v: '1.0',
    subject: { ...spec.subject },
    native_id: spec.native_id,
    source_revision: spec.source_revision,
    occurred_at: spec.occurred_at,
    actor: spec.actor,
    actor_kind: spec.actor_kind,
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: {
      invoice_number: spec.invoice_number,
      amount_minor: spec.amount_minor,
      currency: 'USD',
    },
  };
  return { key: spec.key, arrival: spec.arrival, record };
}

export const THIRTY_SIGNAL_OBSERVATIONS: readonly ThirtySignalObservation[] =
  Object.freeze(RAW_SIGNALS.map(buildObservation));

export const THIRTY_SIGNAL_ARRIVAL_COUNTS = {
  'first-group': 18,
  'second-group': 12,
} as const;
export const THIRTY_SIGNAL_LATE_CORRECTION_KEY = 'late-correction';

export function thirtySignalObservation(key: string): ThirtySignalObservation {
  const found = THIRTY_SIGNAL_OBSERVATIONS.find((entry) => entry.key === key);
  if (!found) throw new Error(`unknown thirty-signal fixture key: ${key}`);
  return found;
}
