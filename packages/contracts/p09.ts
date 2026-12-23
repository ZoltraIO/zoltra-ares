import { Type, type Static } from '@sinclair/typebox';

const Closed = { additionalProperties: false };

export const P09Version = Type.Literal('1.0');
export const P09Id = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$' });
export const P09Uuid = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
});
export const P09Time = Type.String({
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$',
});
const NonEmpty = Type.String({ minLength: 1, maxLength: 140, pattern: '^[^\\r\\n]+$' });
const Url = Type.String({ minLength: 1, maxLength: 300, pattern: '^https?://\\S+$' });
const Secret = Type.String({ minLength: 1, maxLength: 300, pattern: '^\\S+$' });
const Text = (max: number) => Type.String({ minLength: 1, maxLength: max, pattern: '^[^\\r\\n]+$' });

// Pinned external stack for this slice. The bridge config must state these exact values.
export const P09Pins = Type.Object({
  kill_bill: Type.Literal('0.24.22'),
  payment_test_plugin: Type.Literal('8.0.1'),
  formance_stack: Type.Literal('v3.2.11'),
  formance_ledger: Type.Literal('v2.4.12'),
  erpnext: Type.Literal('v16.64.0'),
  frappe: Type.Literal('v16.66.0'),
}, Closed);
export type P09Pins = Static<typeof P09Pins>;

export const P09Config = Type.Object({
  v: P09Version,
  lab_id: P09Id,
  org_id: P09Id,
  pins: P09Pins,
  kill_bill: Type.Object({
    base_url: Url,
    api_key: Secret,
    api_secret: Secret,
    created_by: Text(200),
  }, Closed),
  formance: Type.Object({
    base_url: Url,
    ledger: Type.Literal('copperline-platform-settlement'),
    token: Secret,
  }, Closed),
  erpnext: Type.Object({
    base_url: Url,
    credential: Secret,
    company: NonEmpty,
    cost_center: NonEmpty,
    customer: NonEmpty,
    item_code: NonEmpty,
    uom: NonEmpty,
    accounts: Type.Object({
      receivable: NonEmpty,
      clearing: NonEmpty,
      bank: NonEmpty,
      income: NonEmpty,
    }, Closed),
  }, Closed),
}, Closed);
export type P09Config = Static<typeof P09Config>;

export const PaymentStatus = Type.Union([
  Type.Literal('NOT_STARTED'), Type.Literal('PENDING'), Type.Literal('SUCCESS'),
  Type.Literal('PAYMENT_FAILURE'), Type.Literal('PLUGIN_FAILURE'), Type.Literal('UNKNOWN'),
]);
export type PaymentStatus = Static<typeof PaymentStatus>;

export const SettlementStatus = Type.Union([
  Type.Literal('NONE'), Type.Literal('PENDING_SETTLEMENT'),
  Type.Literal('SETTLED'), Type.Literal('NEEDS_RECONCILIATION'),
]);
export type SettlementStatus = Static<typeof SettlementStatus>;

export const MirrorStatus = Type.Union([
  Type.Literal('NOT_MIRRORED'), Type.Literal('OPEN'),
  Type.Literal('RECONCILED'), Type.Literal('NEEDS_RECONCILIATION'),
]);
export type MirrorStatus = Static<typeof MirrorStatus>;

export const WorkflowStatus = Type.Union([
  Type.Literal('created'), Type.Literal('pending'), Type.Literal('succeeded'),
  Type.Literal('failed'), Type.Literal('unresolved'), Type.Literal('settled'),
  Type.Literal('needs_reconciliation'),
]);
export type WorkflowStatus = Static<typeof WorkflowStatus>;

export const JobStatus = Type.Union([
  Type.Literal('scheduled'), Type.Literal('settling'),
  Type.Literal('paused'), Type.Literal('settled'),
]);
export type JobStatus = Static<typeof JobStatus>;

// Local synthetic attempt mapping to Payment Test per-request plugin properties.
// The plugin's global configure endpoint is never used or exposed by the bridge.
export const AttemptScenario = Type.Union([
  Type.Literal('normal'), Type.Literal('error'), Type.Literal('canceled'), Type.Literal('pending'),
]);
export type AttemptScenario = Static<typeof AttemptScenario>;

export const ChargeInput = Type.Object({
  v: P09Version,
  request_id: P09Id,
  org_id: P09Id,
  case_id: Type.Optional(P09Uuid),
  kill_bill_invoice_id: P09Uuid,
  amount_minor: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  currency: Type.Literal('USD'),
  settle_at: P09Time,
  attempt_scenario: Type.Optional(AttemptScenario),
}, Closed);
export type ChargeInput = Static<typeof ChargeInput>;

export const P09StatusTuple = Type.Object({
  kill_bill_payment: PaymentStatus,
  formance_settlement: SettlementStatus,
  erpnext_mirror: MirrorStatus,
}, Closed);
export type P09StatusTuple = Static<typeof P09StatusTuple>;

export const P09Ids = Type.Object({
  kill_bill_account_id: Type.Union([P09Uuid, Type.Null()]),
  kill_bill_account_external_key: P09Id,
  kill_bill_invoice_id: P09Uuid,
  kill_bill_payment_id: Type.Union([P09Uuid, Type.Null()]),
  kill_bill_transaction_id: Type.Union([P09Uuid, Type.Null()]),
  kill_bill_transaction_external_key: Type.Union([P09Id, Type.Null()]),
  kill_bill_created_by: Type.Union([Text(200), Type.Null()]),
  erp_sales_invoice: Type.Union([Text(140), Type.Null()]),
  erp_payment_entry: Type.Union([Text(140), Type.Null()]),
  erp_journal_entry: Type.Union([Text(140), Type.Null()]),
  formance_ledger: P09Id,
  formance_charge_transaction_id: Type.Union([Type.String({ pattern: '^[0-9]{1,20}$' }), Type.Null()]),
  formance_charge_reference: P09Id,
  formance_settlement_transaction_id: Type.Union([Type.String({ pattern: '^[0-9]{1,20}$' }), Type.Null()]),
  formance_settlement_reference: P09Id,
}, Closed);
export type P09Ids = Static<typeof P09Ids>;

export const SettlementJobView = Type.Object({
  status: JobStatus,
  settle_at: P09Time,
  paused_reason: Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
  settled_at: Type.Union([P09Time, Type.Null()]),
}, Closed);
export type SettlementJobView = Static<typeof SettlementJobView>;

export const PaymentStepView = Type.Object({
  step: Type.String({ minLength: 1, maxLength: 80 }),
  recorded_at: P09Time,
  detail: Type.Record(Type.String(), Type.Unknown()),
}, Closed);
export type PaymentStepView = Static<typeof PaymentStepView>;

export const ChargeView = Type.Object({
  v: P09Version,
  business_payment_ref: P09Id,
  org_id: P09Id,
  case_id: Type.Union([P09Uuid, Type.Null()]),
  amount_minor: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  currency: Type.Literal('USD'),
  // The only status surface is the three-part tuple (Kill Bill payment / Formance settlement / ERPNext mirror).
  status: P09StatusTuple,
  status_line: Type.String({ minLength: 1, maxLength: 120 }),
  workflow_status: WorkflowStatus,
  needs_reconciliation: Type.Boolean(),
  reconciliation_reason: Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
  settle_at: P09Time,
  settlement_job: Type.Union([SettlementJobView, Type.Null()]),
  ids: P09Ids,
  steps: Type.Array(PaymentStepView, { maxItems: 100 }),
  created_at: P09Time,
  updated_at: P09Time,
}, Closed);
export type ChargeView = Static<typeof ChargeView>;

export const CaseBillingRead = Type.Object({
  v: P09Version,
  case_id: P09Uuid,
  org_id: P09Id,
  charges: Type.Array(ChargeView, { maxItems: 100 }),
}, Closed);
export type CaseBillingRead = Static<typeof CaseBillingRead>;

export const SettlementWorkerRun = Type.Object({
  business_payment_ref: P09Id,
  outcome: Type.Union([Type.Literal('settled'), Type.Literal('needs_reconciliation')]),
  status_line: Type.String({ minLength: 1, maxLength: 120 }),
  formance_transaction_id: Type.Union([Type.String({ pattern: '^[0-9]{1,20}$' }), Type.Null()]),
  erp_journal_entry: Type.Union([Text(140), Type.Null()]),
}, Closed);
export type SettlementWorkerRun = Static<typeof SettlementWorkerRun>;

export const SettlementWorkerResult = Type.Object({
  v: P09Version,
  lab_id: P09Id,
  checked_at: P09Time,
  due: Type.Integer({ minimum: 0, maximum: 1000 }),
  processed: Type.Integer({ minimum: 0, maximum: 1000 }),
  runs: Type.Array(SettlementWorkerRun, { maxItems: 100 }),
}, Closed);
export type SettlementWorkerResult = Static<typeof SettlementWorkerResult>;
