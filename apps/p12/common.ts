// Shared fixture helpers for the P12 local continuity harness.
// Every value here is synthetic: scratch PostgreSQL, loopback fake ERP,
// fixture identity provider and fake money. No hosted inference, deployment,
// provider credential or real business system is used.
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type {
  ActionRequestInput, ApprovalEvidence, EnableGrantChange,
} from '../../packages/contracts/p08.js';
import type { P09Config } from '../../packages/contracts/p09.js';
import type { P03Config } from '../../packages/contracts/p03.js';
import type { InvoiceDisputeRecord } from '../../packages/contracts/v1.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import {
  ERP_TOKENS, STAFF, ErpFixture, baseConfig, credentialSource, makeErpDocuments, staffConfig,
  type ErpDoc,
} from '../../tests/p03/fixture.js';

export const P12_LAB = 'copperline';
export const P12_CONNECTOR_ID = 'p12';
export const P12_ORG = 'org-a';
export const P12_CASE_INVOICE = 'PI-WIDE-0001';
// The external activity source keeps the moving case's subject fresh, so its
// observations and the case share the same org, source and invoice.
export const P12_ACTIVITY_INVOICE = P12_CASE_INVOICE;
export const P12_AGENT_INVOICE = 'PI-AGENT-0001';
export const P12_INVITE_INVOICE = 'PI-WIDE-0008';
export const P12_PEER_INVOICE = 'PI-LEGIT-0001';
export const P12_REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
export const P12_CONNECTOR_TOKEN = 'p12-fixture-connector-token';
export const P12_COMPANY = 'Copperline Org A';
export const P12_TIME_ZONE = 'America/New_York';

export const P12_OWNER = Object.freeze({ labId: P12_LAB, principalId: 'admin' });
export const P12_OPERATOR = Object.freeze({ labId: P12_LAB, principalId: 'analyst' });
export const P12_CONNECTOR = Object.freeze({ labId: P12_LAB, connectorId: P12_CONNECTOR_ID });
export const P12_CONNECTOR_SCOPE = Object.freeze({
  labId: P12_LAB, connectorId: P12_CONNECTOR_ID, orgId: P12_ORG, source: 'billing',
});
export const P12_AGENT = Object.freeze({ labId: P12_LAB, agentId: 'p12-worker-agent' });
export const P12_EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
] as const;

export const FRESHNESS_STALE_AFTER_SECONDS = 2;
export const FRESHNESS_SUSTAINED_AFTER_SECONDS = 1;

export type DbEndpoint = { socket: string; port: number; database: string; user: string };

export type ProcessConfig = { db: DbEndpoint; controlToken: string };

export type ApiProcessConfig = ProcessConfig & {
  erpBaseUrl: string;
  approvalsPath: string;
  freshnessPath: string;
  p09ConfigPath: string;
  connectorDir: string;
};

export type WorkerProcessConfig = ProcessConfig & {
  erpBaseUrl: string;
  approvalsPath: string;
  recheckIntervalMs: number;
  tickLogPath: string;
};

export type ActivityProcessConfig = {
  socketDir: string;
  checkpointDir: string;
  token: string;
  intervalMs: number;
  logPath: string;
  label: string;
};

export function repoRoot(): string {
  return fileURLToPath(new URL('../../../', import.meta.url));
}

export function gitRevision(): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot(), encoding: 'utf8' }).trim();
}

export function gitTree(): string {
  return execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repoRoot(), encoding: 'utf8' }).trim();
}

export function gitBranch(): string {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoRoot(), encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

export function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJsonPrivate(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function appendJsonLine(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'a', mode: 0o600 });
}

export function wideDocuments(): ErpDoc[] {
  const docs = makeErpDocuments(P12_COMPANY, 'workflow_state');
  const template = docs.find((doc) => doc.name === 'PI-DUP-0002');
  if (!template) throw new Error('fixture template missing');
  const names: Array<[string, string, number, string]> = [
    ['PI-WIDE-0001', 'SUP-W1001', 210, '2026-12-19 09:17:00.333444'],
    ['PI-WIDE-0002', 'SUP-W1002', 220, '2026-12-19 09:18:00.444555'],
    ['PI-WIDE-0003', 'SUP-W1003', 230, '2026-12-19 09:19:00.555666'],
    ['PI-WIDE-0004', 'SUP-W1004', 240, '2026-12-19 09:20:00.666777'],
    ['PI-WIDE-0005', 'SUP-W1005', 250, '2026-12-19 09:21:00.777888'],
    ['PI-WIDE-0006', 'SUP-W1006', 260, '2026-12-19 09:22:00.888999'],
    ['PI-WIDE-0007', 'SUP-W1007', 270, '2026-12-19 09:23:00.999111'],
    ['PI-WIDE-0008', 'SUP-W1008', 280, '2026-12-19 09:24:00.111222'],
    ['PI-AGENT-0001', 'SUP-AG1001', 310, '2026-12-19 09:25:00.222333'],
    ['PI-AGENT-0002', 'SUP-AG1002', 320, '2026-12-19 09:26:00.333444'],
    ['PI-AGENT-0003', 'SUP-AG1003', 330, '2026-12-19 09:27:00.444555'],
    ['PI-AGENT-0004', 'SUP-AG1004', 340, '2026-12-19 09:28:00.555666'],
  ];
  for (const [name, billNo, amount, modified] of names) {
    docs.push({
      ...structuredClone(template),
      name, bill_no: billNo, grand_total: amount, outstanding_amount: amount, modified,
    });
  }
  return docs;
}

export function makeErp(): ErpFixture {
  return new ErpFixture({
    siteName: P12_ORG, company: P12_COMPANY, timeZone: P12_TIME_ZONE,
    stateField: 'workflow_state', holdField: 'on_hold',
    eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
    action: 'Approve Hold', releaseAction: 'Release Hold',
    allowedRole: 'Accounts Manager', allowSelfApproval: false,
    financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
    billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
    documents: wideDocuments(),
  });
}

export function revisionOf(erp: ErpFixture, name: string): string {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return naiveLocalToUtc(doc.modified, P12_TIME_ZONE);
}

export function approvalFor(erp: ErpFixture, name: string): ApprovalEvidence {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return {
    org_id: P12_ORG, invoice_name: name, invoice_class: 'supplier_invoice',
    invoice_revision: revisionOf(erp, name), approval_ref: `approval-${name}`,
    approved_payee: 'Changed Payee LLC', approved_bill_no: doc.bill_no ?? `SUP-${name}`,
    source_health: 'healthy', protected_label: false, owner_ambiguous: false,
    recorded_at: '2026-12-22T04:50:00.000000Z',
  };
}

const APPROVAL_NAMES = [
  'PI-DUP-0001', 'PI-DUP-0002',
  'PI-WIDE-0001', 'PI-WIDE-0002', 'PI-WIDE-0003', 'PI-WIDE-0004',
  'PI-WIDE-0005', 'PI-WIDE-0006', 'PI-WIDE-0007', 'PI-WIDE-0008',
  'PI-AGENT-0001', 'PI-AGENT-0002', 'PI-AGENT-0003', 'PI-AGENT-0004',
];

export function writeApprovalsMap(path: string, erp: ErpFixture): Record<string, ApprovalEvidence> {
  const map: Record<string, ApprovalEvidence> = {};
  for (const name of APPROVAL_NAMES) map[`${P12_ORG}:${name}`] = approvalFor(erp, name);
  writeJsonPrivate(path, map);
  return map;
}

export function approvalSourceFromFile(path: string): ApprovalSource {
  const map = readJsonFile<Record<string, ApprovalEvidence>>(path);
  return {
    read: ({ org_id, invoice_name }) => map[`${org_id}:${invoice_name}`] ?? null,
  };
}

export function fixtureConfig(erpBaseUrl: string): P03Config {
  return baseConfig({
    labId: P12_LAB, zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
    erpBaseUrl, siteId: P12_ORG, company: P12_COMPANY, timeZone: P12_TIME_ZONE,
    staff: [
      staffConfig({
        staff: STAFF.supportA, role: 'support',
        zammad_user_id: 11, zammad_login: 'fixture-support',
      }),
      staffConfig({
        staff: STAFF.financeA, role: 'finance',
        erp_account: { site_id: P12_ORG, erp_user_id: 'fixture-finance' },
      }),
      staffConfig({
        staff: STAFF.billingA, role: 'billing',
        erp_account: { site_id: P12_ORG, erp_user_id: 'fixture-billing-reader' },
      }),
    ],
  });
}

export function fixtureCredentials() {
  return credentialSource(new Map(), new Map([
    [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
    [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
  ]));
}

// P09 PaymentBridge is mounted on the local API for read-only case billing views.
// The adapter URLs point at an unused loopback port and are never called in this proof.
export function p09FixtureConfig(): P09Config {
  return {
    v: '1.0', lab_id: P12_LAB, org_id: P12_ORG,
    pins: {
      kill_bill: '0.24.22', payment_test_plugin: '8.0.1', formance_stack: 'v3.2.11',
      formance_ledger: 'v2.4.12', erpnext: 'v16.64.0', frappe: 'v16.66.0',
    },
    kill_bill: {
      base_url: 'http://127.0.0.1:9/kb', api_key: 'fixture-killbill-key',
      api_secret: 'fixture-killbill-secret', created_by: 'billing-integration-service',
    },
    formance: {
      base_url: 'http://127.0.0.1:9/formance',
      ledger: 'copperline-platform-settlement', token: 'fixture-formance-token',
    },
    erpnext: {
      base_url: 'http://127.0.0.1:9/erpnext', credential: 'p12-fixture-erpnext-credential',
      company: 'Copperline Labs', cost_center: 'Main - CL', customer: 'Copperline Synthetic Customer',
      item_code: 'COPPERLINE-SUB', uom: 'Nos',
      accounts: {
        receivable: 'Debtors - CL', clearing: 'Processor Clearing - CL',
        bank: 'Synthetic Bank - CL', income: 'Subscription Income - CL',
      },
    },
  };
}

export function activityRecord(
  cursor: number, invoiceName = P12_ACTIVITY_INVOICE, occurredAt = new Date().toISOString(),
): InvoiceDisputeRecord {
  return {
    v: '1.0',
    subject: { org_id: P12_ORG, source: 'billing', native_invoice_id: invoiceName },
    native_id: `p12-activity-${String(cursor).padStart(8, '0')}`,
    source_revision: cursor,
    occurred_at: occurredAt,
    actor: 'billing-activity-source',
    actor_kind: 'service',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: 100, currency: 'USD' },
  };
}

export function disputeRecord(
  invoiceName: string, nativeId: string, amountMinor: number, occurredAt: string,
): InvoiceDisputeRecord {
  return {
    v: '1.0',
    subject: { org_id: P12_ORG, source: 'billing', native_invoice_id: invoiceName },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: occurredAt,
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: amountMinor, currency: 'USD' },
  };
}

export function holdInput(
  erp: ErpFixture, requestId: string, caseRevision: number, invoiceName: string, recheckAt: string,
): ActionRequestInput {
  return {
    v: '1.0', request_id: requestId, expected_case_revision: caseRevision,
    capability: 'bill.hold', target_ref: `${P12_ORG}:ap:${invoiceName}`,
    peer_ref: `${P12_ORG}:ap:${P12_PEER_INVOICE}`,
    expected_target_revision: revisionOf(erp, invoiceName),
    purpose: 'Approval and payee evidence differ from the current invoice record.',
    expected_effect: 'Exclude only this invoice from the next eligible payment run.',
    impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
    undo: 'Finance review and release under its own authorized identity.',
    no_reply: 'Do not broaden the hold or change any other invoice.',
    recheck_at: recheckAt,
  };
}

export function grantInput(
  grantId: string, requestId: string, targetRef: string, validFrom: string, validUntil: string,
): EnableGrantChange {
  return {
    v: '1.0', request_id: requestId, kind: 'enable_grant', expected_revision: 0,
    grant_id: grantId, action: 'bill.hold', org_id: P12_ORG,
    invoice_class: 'supplier_invoice', allowed_targets: [targetRef],
    exclusions: [...P12_EXCLUSIONS],
    evidence_condition: 'approval_payee_mismatch_at_current_revision',
    limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
    allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
    valid_from: validFrom, valid_until: validUntil,
    reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
    expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
  };
}
