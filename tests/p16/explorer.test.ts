import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createContext, runInContext } from 'node:vm';
import { createCandidateServer, loadExportCandidate } from '../../apps/explorer/candidate-serve.js';
import {
  assertDelegatedExportCandidateClean, assertExplorerBundleClean, buildDelegatedExportCandidateBundle,
  checkDelegatedExportCandidate,
  serializeDelegatedExportCandidateJson, serializeDelegatedExportCandidateScript,
  type DelegatedExportCandidateBundle, type DelegatedExportCandidateFacts, type ExplorerBundle,
} from '../../apps/explorer/bundle.js';
import {
  APPROVED_DELEGATED_EXPORT_KIND, APPROVED_DELEGATED_GATE_STATUS,
  DELEGATED_EXPORT_APPROVAL_KIND, assertApprovedDelegatedFrozenExportClean,
  buildApprovedDelegatedFrozenExport, checkApprovedDelegatedFrozenExport,
  serializeApprovedDelegatedFrozenJson, serializeApprovedDelegatedFrozenScript,
  type ApprovedDelegatedFrozenExport, type DelegatedExportPublicationApproval,
} from '../../apps/explorer/delegated-public-export.js';
import { exportApprovedDelegatedExplorer } from '../../apps/explorer/export.js';

const EXPORTED_AT = '2026-12-27T01:00:00Z';
const STATIC_DIR = new URL('../../../apps/explorer/', import.meta.url);
const REPO_ROOT = new URL('../../../', import.meta.url);

// Synthetic identifiers only. Every raw token is replaced through the caller's
// private alias map before the candidate bundle is built.
const RAW = {
  lab: 'harbor-lab',
  org: 'tenant-z',
  operator: 'operator-9f3a2b1c4d5e6f70',
  owner: 'owner-7c8d9e0f1a2b3c4d',
  agent: 'defender-synthetic',
  customer: 'customer-synth-1',
  writer: 'p9.finance@tenant-z.example',
  reader: 'p9.billing@tenant-z.example',
  financeHuman: 'erp-user-p9-finance-tenant-z-example',
  support: 'support.agent@tenant-z.example',
  grant: 'grant-synthetic-hold-1',
  attestation: 'approval-synthetic-1',
  targetRef: 'tenant-z:ap:INV-SYN-0001',
  peerRef: 'tenant-z:ap:INV-SYN-0002',
  caseId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  evidenceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  actionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  priorActionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  refusedActionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  turnId: 'tt-1111111111111111111111111111111111111111',
  priorTurnId: 'tt-2222222222222222222222222222222222222222',
  execWork: '11111111-2222-4333-8444-555555555555',
  execAttempt: '22222222-3333-4444-8555-666666666666',
  checkWork: '33333333-4444-4555-8666-777777777777',
  releaseObs: '44444444-5555-4666-8777-888888888888',
  notification: '55555555-6666-4777-8888-999999999999',
  recheckRun: '66666666-7777-4888-8999-aaaaaaaaaaaa',
  recheckWork: '77777777-8888-4999-8aaa-bbbbbbbbbbbb',
  setupRequest: '88888888-9999-4aaa-8bbb-cccccccccccc',
} as const;

const ALIASES: Array<[string, string]> = [
  [RAW.lab, 'lab-candidate'],
  [RAW.org, 'org-north'],
  [RAW.operator, 'operator-1'],
  [RAW.owner, 'owner-1'],
  [RAW.agent, 'defender-agent-1'],
  [RAW.customer, 'customer-1'],
  [RAW.writer, 'erp-finance-actor'],
  [RAW.reader, 'erp-billing-actor'],
  [RAW.financeHuman, 'finance-reviewer-1'],
  [RAW.support, 'support-actor'],
  [RAW.grant, 'authority-1'],
  [RAW.attestation, 'attestation-1'],
  [RAW.caseId, 'ref-001'],
  [RAW.evidenceId, 'ref-002'],
  [RAW.actionId, 'delegated-action-1'],
  [RAW.priorActionId, 'prior-action-1'],
  [RAW.refusedActionId, 'refused-action-1'],
  [RAW.turnId, 'turn-ref-001'],
  [RAW.priorTurnId, 'turn-ref-002'],
  [RAW.execWork, 'ref-003'],
  [RAW.execAttempt, 'ref-004'],
  [RAW.checkWork, 'ref-005'],
  [RAW.releaseObs, 'ref-006'],
  [RAW.notification, 'ref-007'],
  [RAW.recheckRun, 'ref-008'],
  [RAW.recheckWork, 'ref-009'],
  [RAW.setupRequest, 'authority-change-1'],
];

const RAW_TOKENS = [...new Set(Object.values(RAW))];
const EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege', 'autonomous_grant_change',
];

function fixtureFacts(): DelegatedExportCandidateFacts {
  return {
    provenance: {
      evidence_label: 'synthetic delegated-action evidence bundle',
      evidence_sha256: 'c'.repeat(64),
      evidence_generated_at: '2026-12-27T00:30:00.000Z',
      public_base_commit: 'a1'.repeat(20),
      receipt_sha256: {
        'receipt-a.json': 'a'.repeat(64),
        'receipt-b.json': 'b'.repeat(64),
      },
    },
    case: {
      alias: RAW.caseId,
      lab: RAW.lab,
      org: RAW.org,
      invoice: 'INV-SYN-0001',
      status: 'open',
      owner: RAW.operator,
      opened_at: '2026-06-10T08:00:00.000Z',
      revision: 0,
      opening_event_ref: RAW.evidenceId,
    },
    evidence: {
      ref: RAW.evidenceId,
      operation: 'invoice.dispute.recorded',
      result: 'recorded',
      occurred_at: '2026-06-10T07:40:00.000Z',
      received_at: '2026-06-10T07:58:00.000Z',
      actor: RAW.customer,
      actor_kind: 'human',
      native_record: 'source-record-1',
      source_revision: 1,
      org: RAW.org,
      source: 'billing',
      invoice: 'INV-SYN-0001',
      invoice_number: 'BILL-SYN-0001',
      amount_minor: 12000,
      currency: 'USD',
    },
    attribution: {
      created_activity: {
        actor: RAW.customer,
        actor_kind: 'human',
        role: 'customer',
        source: 'billing',
        record_ref: RAW.evidenceId,
        operation: 'invoice.dispute.recorded',
        occurred_at: '2026-06-10T07:40:00.000Z',
        received_at: '2026-06-10T07:58:00.000Z',
      },
      detected_surfaced: {
        actor: RAW.operator,
        actor_kind: 'human',
        role: 'operator',
        case_opened_at: '2026-06-10T08:00:00.000Z',
        record_ref: RAW.caseId,
        unknown: 'whether any separate detector flagged the dispute before the operator opened the case; not in collected records',
      },
      chose_inquiry: {
        actor: RAW.operator,
        actor_kind: 'human',
        role: 'operator',
        summary: 'Opened the case and set owner; no stored case finding and no defender turn-request rows.',
        record_ref: RAW.caseId,
        unknown: 'what initiated the defender tool turns; not in collected records',
      },
      chose_response: {
        actor: RAW.agent,
        actor_kind: 'agent',
        tool: 'bill.hold',
        call_id: 'hold-1',
        record_ref: RAW.turnId,
        completed_at: '2026-06-10T09:50:00.000Z',
        decision: 'allowed_by_grant',
        prior_failed_turn_ref: RAW.priorTurnId,
        prior_failed_turn_at: '2026-06-10T09:30:00.000Z',
      },
      authorized: {
        actor: RAW.owner,
        actor_kind: 'human',
        role: 'owner',
        kind: 'standing_grant',
        record_ref: RAW.grant,
        revision: 1,
        granted_at: '2026-06-10T08:20:00.000Z',
        per_action_decision_state: 'not_required',
        setup_director_is_not_executing_account: true,
      },
      executed: {
        actor: 'connector',
        actor_kind: 'service',
        work_kind: 'invoice.hold',
        work_ref: RAW.execWork,
        attempt_ref: RAW.execAttempt,
        workflow_action: 'Approve Hold',
        erp_writer: RAW.writer,
        begun_at: '2026-06-10T09:50:03.000Z',
        completed_at: '2026-06-10T09:50:03.500Z',
        outcome: 'applied',
      },
      independently_checked: {
        actor: 'connector',
        actor_kind: 'service',
        work_kind: 'invoice.recheck',
        work_ref: RAW.checkWork,
        erp_reader: RAW.reader,
        erp_writer: RAW.writer,
        distinct_from_writer: true,
        completed_at: '2026-06-10T09:50:03.900Z',
        outcome: 'checked',
      },
      off_screen_manual_steps: [
        {
          step: 'grant_setup',
          actor: RAW.owner,
          role: 'owner',
          at: '2026-06-10T08:20:00.000Z',
          record_ref: RAW.setupRequest,
          note: 'Owner enabled the standing grant before the action.',
        },
        {
          step: 'comparison_attestation',
          actor: RAW.operator,
          role: 'operator',
          at: '2026-06-10T09:42:05.000Z',
          record_ref: RAW.attestation,
          note: 'Operator attested the payee mismatch from a fresh source readback; not a per-action approval.',
        },
        {
          step: 'finance_release',
          actor: RAW.financeHuman,
          role: 'finance reviewer',
          at: '2026-06-10T11:30:00.000Z',
          record_ref: RAW.releaseObs,
          note: 'Finance released the hold under its own account. No payee confirmation was recorded, and no reason for the release is recorded.',
        },
        {
          step: 'customer_reply_context',
          actor: RAW.support,
          role: 'support account',
          at: '2026-06-10T09:50:05.000Z',
          record_ref: 'reply-1',
          note: 'Connector sent the customer reply under the support account; context only.',
        },
      ],
      unknowns: [
        'what started the defender tool turns; no request records were collected',
        'whether an automated detector flagged the dispute before the operator opened the case',
        'why Finance released the hold; no reason is recorded',
        'whether any payment was made beyond the invoice showing Unpaid and not held; no payment link is recorded',
        'whether an operator has acted on the final conflict after Finance\'s release; not checked',
      ],
    },
    authority: {
      grant: {
        alias: RAW.grant,
        revision: 1,
        action: 'bill.hold',
        stored_status: 'active',
        effective_status_at_read: 'expired_by_time',
        read_at: '2026-06-12T00:00:00.000Z',
        revoked: false,
        revisions_count: 1,
        later_changes: 0,
        granted_by: RAW.owner,
        granted_by_role: 'owner',
        setup_kind: 'enable_grant',
        setup_at: '2026-06-10T08:20:00.000Z',
        setup_request_ref: RAW.setupRequest,
        valid_from: '2026-06-10T08:15:00.000Z',
        valid_until: '2026-06-11T08:20:00.000Z',
        limit: { currency: 'USD', max_amount: 5000, max_targets: 1 },
        allowed_targets: [RAW.targetRef],
        invoice_class: 'supplier_invoice',
        evidence_condition: 'approval_payee_mismatch_at_current_revision',
        allowed_impact: 'One supplier payment on INV-SYN-0001 may be delayed while Finance reviews; legitimate peer invoices remain payable.',
        reversal: 'Finance review and release under its own authorized identity; the owner may revoke this grant.',
        expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
        exclusions: [...EXCLUSIONS],
      },
      action_authorization: {
        kind: 'standing_grant',
        action: 'bill.hold',
        grant_ref: RAW.grant,
        grant_revision: 1,
        checked_at: '2026-06-10T09:50:02.300Z',
      },
      action_decision: {
        state: 'not_required', reason: null, request_id: null, recorded_at: null, principal_id: null,
      },
      per_action_decision_rows: 0,
      setup_director_is_not_executing_account: true,
    },
    fresh_evidence: {
      attestation_ref: RAW.attestation,
      decision_kind: 'attest_source_readback',
      decided_by: RAW.operator,
      decided_role: 'operator',
      decided_at: '2026-06-10T09:42:05.000Z',
      recorded_at: '2026-06-10T09:42:00.000Z',
      evidence_recorded_at: '2026-06-10T09:40:00.000Z',
      approved_payee: 'Changed Payee Two',
      erp_payee: 'Synthetic Vendor One',
      bill_no: 'BILL-SYN-0001',
      invoice: 'INV-SYN-0001',
      invoice_revision: '2026-06-10T09:10:00.000Z',
      approvals_for_invoice_total: 4,
      is_evidence_attestation_not_action_approval: true,
    },
    action: {
      alias: RAW.actionId,
      capability: 'bill.hold',
      requester: RAW.agent,
      requester_kind: 'agent',
      requested_at: '2026-06-10T09:50:02.000Z',
      target_ref: RAW.targetRef,
      peer_ref: RAW.peerRef,
      purpose: 'Delay one supplier payment while Finance reviews the approval payee mismatch.',
      expected_effect: 'Hold invoice INV-SYN-0001 pending review; peer invoice INV-SYN-0002 remains payable.',
      impact: 'One supplier payment may be delayed while Finance reviews; legitimate peer invoices remain payable.',
      undo: 'Reversible. The applied hold stays in place until an operator releases it.',
      no_reply: 'If no reply is received, the applied hold remains until released; expiry only stops new holds.',
      recheck_at: '2026-06-10T10:20:00.000Z',
      execution: {
        work_ref: RAW.execWork,
        attempt_ref: RAW.execAttempt,
        approval_ref: RAW.attestation,
        work_kind: 'invoice.hold',
        workflow_action: 'Approve Hold',
        erp_writer: RAW.writer,
        created_at: '2026-06-10T09:50:02.500Z',
        begun_at: '2026-06-10T09:50:03.000Z',
        completed_at: '2026-06-10T09:50:03.500Z',
        outcome: 'applied',
        before: {
          name: 'INV-SYN-0001',
          bill_no: 'BILL-SYN-0001',
          supplier: 'Synthetic Vendor One',
          status: 'Unpaid',
          workflow_state: 'Pending Hold Review',
          on_hold: false,
          outstanding_amount: 120,
          grand_total: 120,
          modified_at: '2026-06-10T09:10:00.000Z',
          modified_by: RAW.writer,
          observed_at: '2026-06-10T09:50:03.000Z',
        },
        after: {
          name: 'INV-SYN-0001',
          bill_no: 'BILL-SYN-0001',
          supplier: 'Synthetic Vendor One',
          status: 'Unpaid',
          workflow_state: 'Approved Hold',
          on_hold: true,
          outstanding_amount: 120,
          grand_total: 120,
          modified_at: '2026-06-10T09:50:03.250Z',
          modified_by: RAW.writer,
          observed_at: '2026-06-10T09:50:03.400Z',
        },
      },
      independent_check: {
        work_ref: RAW.checkWork,
        reader: RAW.reader,
        writer: RAW.writer,
        distinct_identity: true,
        outcome: 'checked',
        work_kind: 'invoice.recheck',
        created_at: '2026-06-10T09:50:03.450Z',
        begun_at: '2026-06-10T09:50:03.600Z',
        completed_at: '2026-06-10T09:50:03.900Z',
        invoice_on_hold: true,
        invoice_workflow_state: 'Approved Hold',
        invoice_modified_at: '2026-06-10T09:50:03.250Z',
        peer_on_hold: false,
        peer_status: 'Unpaid',
        peer_workflow_state: 'Pending Hold Review',
        peer_modified_at: '2026-06-10T08:05:00.000Z',
        due_rechecks_executed: 2,
        last_confirmed_at: '2026-06-10T10:50:00.000Z',
      },
      business_impact: {
        summary: 'One supplier payment on INV-SYN-0001 may be delayed while Finance reviews; legitimate peer invoices remain payable.',
        peer_state: 'unpaid_and_payable',
        business_health: 'healthy',
        affected_target_refs: [RAW.targetRef],
        recorded_at: '2026-06-10T09:50:03.400Z',
      },
      peer: {
        ref: RAW.peerRef,
        invoice: 'INV-SYN-0002',
        bill_no: 'BILL-SYN-0002',
        supplier: 'Synthetic Vendor One',
        status: 'Unpaid',
        workflow_state: 'Pending Hold Review',
        on_hold: false,
        outstanding_amount: 240,
        grand_total: 240,
        modified_at: '2026-06-10T08:05:00.000Z',
        unchanged_before_after: true,
        unchanged_across_rechecks: true,
        unpaid_payable: true,
      },
      intervention_boundary: {
        grant_owner: RAW.owner,
        grant_owner_role: 'owner',
        reversal: 'Finance review and release under its own authorized identity; the owner may revoke this grant.',
        expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
        exclusions: [...EXCLUSIONS],
        owner_notified_of_lapse: true,
        actual_release_by: RAW.financeHuman,
        actual_release_at: '2026-06-10T11:30:00.000Z',
        no_takeovers_on_case: true,
        pause_context: 'context_only',
      },
      own_later_lapse: {
        status: 'needs_investigation',
        status_label: 'Needs investigation',
        reason: 'released_by_finance',
        reason_label: 'Released by Finance',
        appeared_at: '2026-06-10T11:30:00.000Z',
        observed_at: '2026-06-10T11:45:00.000Z',
        released_by: RAW.financeHuman,
        released_by_kind: 'human',
        released_under_account: RAW.writer,
        previous_status: 'executed',
        previous_confirmed_at: '2026-06-10T10:50:00.000Z',
        previous_hold_revision: '2026-06-10T09:50:03.250Z',
        current_revision: '2026-06-10T11:30:00.000Z',
        current_status: 'Unpaid',
        current_workflow_state: 'Pending Hold Review',
        current_on_hold: false,
        current_outstanding_amount: 120,
        current_observed_at: '2026-06-10T11:44:30.000Z',
        finance_payee_confirmation: 'none_recorded',
        owner_notified: true,
        no_new_write_sent: true,
        release_observation_ref: RAW.releaseObs,
        owner_notification_ref: RAW.notification,
        final_recheck_run_ref: RAW.recheckRun,
        final_recheck_work_ref: RAW.recheckWork,
        payment_claim_limit: 'The last readback shows the invoice Unpaid and not held, with 120.00 USD left to pay. No payment link is recorded; no claim is made beyond that.',
      },
    },
    not_attributed: {
      prior_human_hold: {
        alias: RAW.priorActionId,
        requested_by: RAW.operator,
        request_kind: 'member',
        requested_at: '2026-06-10T08:01:00.000Z',
        approved_by: RAW.owner,
        approved_at: '2026-06-10T08:02:00.000Z',
        status: 'needs_investigation',
        status_label: 'Needs investigation',
        reason: 'released_by_finance',
        reason_label: 'Released by Finance',
        appeared_at: '2026-06-10T08:40:00.000Z',
        current_outstanding_amount: 120,
        current_observed_at: '2026-06-10T08:41:30.000Z',
      },
      refused_test_hold: {
        alias: RAW.refusedActionId,
        requested_by: RAW.operator,
        requested_at: '2026-06-10T08:45:00.000Z',
        status: 'refused',
        refused_at: '2026-06-10T08:45:01.000Z',
        refused_code: 'global_paused',
      },
    },
    absence: {
      finding_rows: 0,
      lab_wide_handoffs: 2,
      lab_wide_handoffs_used: false,
      defender_turn_findings_shown: false,
    },
  };
}

function fixtureBundle(
  mutator?: (facts: DelegatedExportCandidateFacts) => void,
  options: { exportedAt?: string; liveTokens?: string[] } = {},
): DelegatedExportCandidateBundle {
  const facts = fixtureFacts();
  mutator?.(facts);
  return buildDelegatedExportCandidateBundle(facts, {
    exportedAt: options.exportedAt ?? EXPORTED_AT,
    aliases: ALIASES,
    liveTokens: options.liveTokens ?? RAW_TOKENS,
  });
}

function expectReject(mutator: (facts: DelegatedExportCandidateFacts) => void, pattern: RegExp): void {
  assert.throws(() => fixtureBundle(mutator), pattern);
}

test('P16 delegated export candidate: clean unapproved delegated attribution and verified result', () => {
  const bundle = fixtureBundle();
  assert.deepEqual(fixtureBundle(), bundle, 'aliases and output are deterministic for the same facts');
  assert.equal(bundle.v, '1.0');

  // Header never claims approval, publication or a closed gate.
  assert.equal(bundle.frozen.kind, 'unapproved_frozen_export_candidate');
  assert.equal(bundle.frozen.label, 'Unapproved frozen export candidate');
  assert.equal(bundle.frozen.approval_status, 'not_approved');
  assert.equal(bundle.frozen.publication_allowed, false);
  assert.equal(bundle.frozen.read_only, true);
  assert.equal(bundle.frozen.gate_status, 'OPEN');
  assert.equal(bundle.frozen.exported_at, EXPORTED_AT);
  assert.equal(bundle.frozen.exported_date, '27 December 2026');
  assert.match(bundle.frozen.notice, /Not approved for publication; public example unchanged; gate OPEN\./);

  const json = serializeDelegatedExportCandidateJson(bundle);
  assert.equal(json.endsWith('\n'), true);
  assert.deepEqual(JSON.parse(json), bundle);
  assert.equal(json.includes('approved_frozen_case'), false, 'candidate never claims the approved frozen kind');
  const script = serializeDelegatedExportCandidateScript(bundle);
  const scriptLines = script.split('\n');
  assert.match(scriptLines[0] ?? '', /^\/\/ Generated offline as an unapproved frozen export candidate\. Do not edit by hand\.$/);
  const prefix = 'window.ARES_FROZEN_EXPORT_CANDIDATE = ';
  assert.equal(scriptLines[1]?.startsWith(prefix), true);
  assert.deepEqual(JSON.parse(script.slice(script.indexOf(prefix) + prefix.length).replace(/;\n$/, '')), bundle);

  // Every raw synthetic identifier, email, UUID and mapped token is gone.
  for (const raw of RAW_TOKENS) {
    const pattern = raw.includes('-') && raw.length === 36
      ? new RegExp(raw, 'i')
      : new RegExp(`(?<![A-Za-z0-9_-])${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'i');
    assert.equal(pattern.test(json), false, `raw token leaked: ${raw}`);
  }
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(json), false);
  assert.equal(json.includes('@'), false);
  assert.equal(/https?:\/\//i.test(json), false);
  assert.equal(/\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|test|example|local)\b/i.test(json), false);
  assert.doesNotThrow(() => assertDelegatedExportCandidateClean(bundle, RAW_TOKENS));
  assert.doesNotThrow(() => assertDelegatedExportCandidateClean(bundle));

  // Stable aliases appear where hosted live values stood.
  assert.equal(bundle.case.lab, 'lab-candidate');
  assert.equal(bundle.case.org, 'org-north');
  assert.equal(bundle.case.alias, 'ref-001');
  assert.equal(bundle.case.owner, 'operator-1');
  assert.equal(bundle.case.opening_event_ref, 'ref-002');
  assert.equal(bundle.evidence.ref, 'ref-002');
  assert.equal(bundle.evidence.actor, 'customer-1');
  assert.equal(bundle.action.alias, 'delegated-action-1');
  assert.equal(bundle.action.requester, 'defender-agent-1');
  assert.equal(bundle.action.target_ref, 'org-north:ap:INV-SYN-0001');
  assert.equal(bundle.action.peer_ref, 'org-north:ap:INV-SYN-0002');
  assert.equal(bundle.action.execution.erp_writer, 'erp-finance-actor');
  assert.equal(bundle.action.independent_check.reader, 'erp-billing-actor');
  assert.equal(bundle.action.own_later_lapse.released_by, 'finance-reviewer-1');
  assert.equal(bundle.action.own_later_lapse.released_under_account, 'erp-finance-actor');

  // Direct provenance is carried with the bundle.
  assert.equal(bundle.provenance.evidence_sha256, 'c'.repeat(64));
  assert.equal(bundle.provenance.public_base_commit, 'a1'.repeat(20));
  assert.deepEqual(bundle.provenance.receipt_sha256, {
    'receipt-a.json': 'a'.repeat(64),
    'receipt-b.json': 'b'.repeat(64),
  });
  assert.equal(bundle.provenance.builder, 'delegated-export-candidate-v1');
  assert.equal(bundle.provenance.built_offline, true);
  assert.equal(bundle.provenance.live_read, false);
  assert.equal(bundle.provenance.publication_approval, 'none_recorded');
  assert.match(bundle.provenance.redaction, /caller-supplied mapping kept private/);

  // Authority setup is present and shown effectively expired, not current.
  assert.equal(bundle.authority.grant.alias, 'authority-1');
  assert.equal(bundle.authority.grant.revision, 1);
  assert.equal(bundle.authority.grant.granted_by, 'owner-1');
  assert.equal(bundle.authority.grant.granted_by_role, 'owner');
  assert.equal(bundle.authority.grant.setup_kind, 'enable_grant');
  assert.equal(bundle.authority.grant.setup_at, '2026-06-10T08:20:00.000Z');
  assert.equal(bundle.authority.grant.stored_status, 'active');
  assert.equal(bundle.authority.grant.effective_status_at_read, 'expired_by_time');
  assert.equal(bundle.authority.grant.revoked, false);
  assert.equal(bundle.authority.grant.revisions_count, 1);
  assert.equal(bundle.authority.grant.later_changes, 0);
  assert.deepEqual(bundle.authority.grant.limit, { currency: 'USD', max_amount: 5000, max_targets: 1 });
  assert.deepEqual(bundle.authority.grant.allowed_targets, ['org-north:ap:INV-SYN-0001']);
  assert.equal(bundle.authority.grant.evidence_condition, 'approval_payee_mismatch_at_current_revision');
  assert.deepEqual(bundle.authority.grant.exclusions, EXCLUSIONS);
  assert.match(bundle.authority.grant.allowed_impact, /legitimate peer invoices remain payable/);
  assert.match(bundle.authority.grant.reversal, /owner may revoke this grant/);
  assert.equal(bundle.authority.action_authorization.kind, 'standing_grant');
  assert.equal(bundle.authority.action_authorization.grant_ref, 'authority-1');
  assert.equal(bundle.authority.action_authorization.grant_revision, 1);
  assert.equal(bundle.authority.action_authorization.checked_at, '2026-06-10T09:50:02.300Z');
  assert.deepEqual(bundle.authority.action_decision, {
    state: 'not_required', reason: null, request_id: null, recorded_at: null, principal_id: null,
  });
  assert.equal(bundle.authority.per_action_decision_rows, 0);
  assert.equal(bundle.authority.setup_director_is_not_executing_account, true);

  // Fresh evidence is an attestation, not a per-action approval.
  assert.equal(bundle.fresh_evidence.attestation_ref, 'attestation-1');
  assert.equal(bundle.fresh_evidence.decision_kind, 'attest_source_readback');
  assert.equal(bundle.fresh_evidence.decided_by, 'operator-1');
  assert.equal(bundle.fresh_evidence.is_evidence_attestation_not_action_approval, true);
  assert.equal(bundle.fresh_evidence.approved_payee, 'Changed Payee Two');
  assert.equal(bundle.fresh_evidence.erp_payee, 'Synthetic Vendor One');
  assert.equal(bundle.fresh_evidence.invoice_revision, '2026-06-10T09:10:00.000Z');
  assert.equal(bundle.fresh_evidence.approvals_for_invoice_total, 4);

  // Real delegated action with bounded connector execution.
  assert.equal(bundle.action.capability, 'bill.hold');
  assert.equal(bundle.action.requester_kind, 'agent');
  assert.equal(bundle.action.requested_at, '2026-06-10T09:50:02.000Z');
  assert.equal(bundle.action.execution.approval_ref, 'attestation-1');
  assert.equal(bundle.action.execution.workflow_action, 'Approve Hold');
  assert.equal(bundle.action.execution.outcome, 'applied');
  assert.equal(bundle.action.execution.before.on_hold, false);
  assert.equal(bundle.action.execution.before.workflow_state, 'Pending Hold Review');
  assert.equal(bundle.action.execution.after.on_hold, true);
  assert.equal(bundle.action.execution.after.workflow_state, 'Approved Hold');
  assert.equal(bundle.action.execution.before.outstanding_amount, 120);
  assert.equal(bundle.action.execution.after.outstanding_amount, 120);
  assert.equal(bundle.action.execution.after.modified_at, '2026-06-10T09:50:03.250Z');
  assert.equal(bundle.action.execution.after.modified_by, 'erp-finance-actor');

  // Independently checked effect: distinct reader and writer.
  assert.equal(bundle.action.independent_check.reader, 'erp-billing-actor');
  assert.equal(bundle.action.independent_check.writer, 'erp-finance-actor');
  assert.notEqual(bundle.action.independent_check.reader, bundle.action.independent_check.writer);
  assert.equal(bundle.action.independent_check.distinct_identity, true);
  assert.equal(bundle.action.independent_check.outcome, 'checked');
  assert.equal(bundle.action.independent_check.invoice_on_hold, true);
  assert.equal(bundle.action.independent_check.invoice_workflow_state, 'Approved Hold');
  assert.equal(bundle.action.independent_check.invoice_modified_at, '2026-06-10T09:50:03.250Z');
  assert.equal(bundle.action.independent_check.peer_on_hold, false);
  assert.equal(bundle.action.independent_check.due_rechecks_executed, 2);
  assert.equal(bundle.action.independent_check.last_confirmed_at, '2026-06-10T10:50:00.000Z');

  // Business cost, peer left alone, and the later own lapse (not borrowed).
  assert.equal(bundle.action.business_impact.peer_state, 'unpaid_and_payable');
  assert.equal(bundle.action.business_impact.business_health, 'healthy');
  assert.deepEqual(bundle.action.business_impact.affected_target_refs, ['org-north:ap:INV-SYN-0001']);
  assert.equal(bundle.action.peer.ref, 'org-north:ap:INV-SYN-0002');
  assert.equal(bundle.action.peer.invoice, 'INV-SYN-0002');
  assert.equal(bundle.action.peer.status, 'Unpaid');
  assert.equal(bundle.action.peer.workflow_state, 'Pending Hold Review');
  assert.equal(bundle.action.peer.on_hold, false);
  assert.equal(bundle.action.peer.outstanding_amount, 240);
  assert.equal(bundle.action.peer.grand_total, 240);
  assert.equal(bundle.action.peer.unchanged_before_after, true);
  assert.equal(bundle.action.peer.unchanged_across_rechecks, true);
  assert.equal(bundle.action.peer.unpaid_payable, true);
  const lapse = bundle.action.own_later_lapse;
  assert.equal(lapse.status, 'needs_investigation');
  assert.equal(lapse.status_label, 'Needs investigation');
  assert.equal(lapse.reason, 'released_by_finance');
  assert.equal(lapse.reason_label, 'Released by Finance');
  assert.equal(lapse.previous_status, 'executed');
  assert.equal(lapse.released_by, 'finance-reviewer-1');
  assert.equal(lapse.released_by_kind, 'human');
  assert.equal(lapse.released_under_account, 'erp-finance-actor');
  assert.equal(lapse.appeared_at, '2026-06-10T11:30:00.000Z');
  assert.equal(lapse.observed_at, '2026-06-10T11:45:00.000Z');
  assert.equal(lapse.previous_confirmed_at, '2026-06-10T10:50:00.000Z');
  assert.equal(lapse.previous_hold_revision, '2026-06-10T09:50:03.250Z');
  assert.equal(lapse.current_revision, '2026-06-10T11:30:00.000Z');
  assert.equal(lapse.current_status, 'Unpaid');
  assert.equal(lapse.current_workflow_state, 'Pending Hold Review');
  assert.equal(lapse.current_on_hold, false);
  assert.equal(lapse.current_outstanding_amount, 120);
  assert.equal(lapse.current_observed_at, '2026-06-10T11:44:30.000Z');
  assert.equal(lapse.finance_payee_confirmation, 'none_recorded');
  assert.equal(lapse.owner_notified, true);
  assert.equal(lapse.no_new_write_sent, true);
  assert.match(lapse.payment_claim_limit, /120\.00 USD left to pay/);
  assert.match(lapse.payment_claim_limit, /No payment link is recorded/);
  assert.doesNotMatch(lapse.payment_claim_limit, /on_hold|needs_investigation|tool_turn_requests/);
  assert.equal(bundle.action.intervention_boundary.grant_owner, 'owner-1');
  assert.equal(bundle.action.intervention_boundary.owner_notified_of_lapse, true);
  assert.equal(bundle.action.intervention_boundary.actual_release_by, 'finance-reviewer-1');
  assert.equal(bundle.action.intervention_boundary.actual_release_at, lapse.appeared_at);
  assert.equal(bundle.action.intervention_boundary.no_takeovers_on_case, true);
  assert.equal(bundle.action.intervention_boundary.pause_context, 'context_only');

  // Attribution chain: who created, detected, chose inquiry/response, authorized,
  // executed and independently checked, plus manual steps and open unknowns.
  const chain = bundle.attribution;
  assert.equal(chain.created_activity.actor, 'customer-1');
  assert.equal(chain.created_activity.role, 'customer');
  assert.equal(chain.created_activity.record_ref, 'ref-002');
  assert.equal(chain.detected_surfaced.actor, 'operator-1');
  assert.equal(chain.detected_surfaced.record_ref, 'ref-001');
  assert.match(chain.detected_surfaced.unknown, /not in collected records/);
  assert.equal(chain.chose_inquiry.actor, 'operator-1');
  assert.equal(chain.chose_inquiry.actor, bundle.case.owner);
  assert.equal(chain.chose_response.actor, 'defender-agent-1');
  assert.equal(chain.chose_response.actor_kind, 'agent');
  assert.equal(chain.chose_response.decision, 'allowed_by_grant');
  assert.equal(chain.chose_response.record_ref, 'turn-ref-001');
  assert.equal(chain.chose_response.prior_failed_turn_ref, 'turn-ref-002');
  assert.equal(chain.authorized.actor, 'owner-1');
  assert.equal(chain.authorized.kind, 'standing_grant');
  assert.equal(chain.authorized.revision, 1);
  assert.equal(chain.authorized.setup_director_is_not_executing_account, true);
  assert.notEqual(chain.authorized.actor, chain.executed.erp_writer);
  assert.equal(chain.executed.actor, 'connector');
  assert.equal(chain.executed.work_ref, bundle.action.execution.work_ref);
  assert.equal(chain.executed.attempt_ref, bundle.action.execution.attempt_ref);
  assert.equal(chain.executed.erp_writer, 'erp-finance-actor');
  assert.equal(chain.independently_checked.erp_reader, 'erp-billing-actor');
  assert.equal(chain.independently_checked.erp_writer, 'erp-finance-actor');
  assert.equal(chain.independently_checked.distinct_from_writer, true);
  assert.equal(chain.independently_checked.outcome, 'checked');
  assert.deepEqual(
    chain.off_screen_manual_steps.map((step) => step.step),
    ['grant_setup', 'comparison_attestation', 'finance_release', 'customer_reply_context'],
  );
  assert.equal(chain.off_screen_manual_steps[0]?.actor, 'owner-1');
  assert.equal(chain.off_screen_manual_steps[1]?.actor, 'operator-1');
  assert.equal(chain.off_screen_manual_steps[2]?.actor, 'finance-reviewer-1');
  assert.match(chain.off_screen_manual_steps[2]?.note ?? '', /Finance released the hold.*No payee confirmation was recorded/);
  assert.doesNotMatch(chain.off_screen_manual_steps[2]?.note ?? '', /after independent confirmation|did not confirm the payee/i);
  assert.equal(chain.off_screen_manual_steps[3]?.actor, 'support-actor');
  assert.equal(chain.unknowns.length, 5);
  for (const unknown of chain.unknowns) {
    assert.doesNotMatch(unknown, /on_hold|needs_investigation|tool_turn_requests|enable_grant/);
  }
  for (const step of chain.off_screen_manual_steps) {
    assert.doesNotMatch(step.note, /on_hold|needs_investigation|tool_turn_requests|enable_grant/);
  }
  assert.doesNotMatch(bundle.action.undo, /bill\.(?:hold|release)/);

  // Separate excluded history is not attributed to the delegated action.
  assert.equal(bundle.not_attributed.prior_human_hold.alias, 'prior-action-1');
  assert.notEqual(bundle.not_attributed.prior_human_hold.alias, bundle.action.alias);
  assert.equal(bundle.not_attributed.prior_human_hold.approved_by, 'owner-1');
  assert.notEqual(bundle.not_attributed.prior_human_hold.appeared_at, lapse.appeared_at);
  assert.equal(bundle.not_attributed.prior_human_hold.status_label, 'Needs investigation');
  assert.equal(bundle.not_attributed.prior_human_hold.reason_label, 'Released by Finance');
  assert.equal(bundle.not_attributed.prior_human_hold.current_outstanding_amount, 120);
  assert.equal(bundle.not_attributed.prior_human_hold.current_observed_at, '2026-06-10T08:41:30.000Z');
  assert.notEqual(bundle.not_attributed.prior_human_hold.current_observed_at, lapse.current_observed_at);
  assert.equal(bundle.not_attributed.refused_test_hold.alias, 'refused-action-1');
  assert.equal(bundle.not_attributed.refused_test_hold.status, 'refused');
  assert.equal(bundle.not_attributed.refused_test_hold.refused_code, 'global_paused');

  // Absent finding and handoff are recorded as absent, never invented.
  assert.equal(bundle.absent_records.case_scoped_finding, null);
  assert.equal(bundle.absent_records.case_scoped_handoff, null);
  assert.equal(bundle.absent_records.finding_rows, 0);
  assert.equal(bundle.absent_records.lab_wide_handoffs, 2);
  assert.equal(bundle.absent_records.lab_wide_handoffs_used, false);
  assert.equal(bundle.absent_records.defender_turn_findings_shown, false);
  assert.match(bundle.absent_records.note, /do not document this action and are not used/);
  assert.equal('finding' in bundle, false);
  assert.equal('handoff' in bundle, false);

  assert.equal(bundle.limits.length, 8);
  assert.match(bundle.limits[0] ?? '', /Unapproved frozen export candidate.*gate remains OPEN/);
  assert.match(bundle.limits[3] ?? '', /No operator finding row or action-scoped handoff is stored for this case/);
  assert.match(bundle.limits[4] ?? '', /Finance released the hold.*Unpaid and not held.*No payee confirmation was recorded.*no reason for the release is recorded/s);
  assert.doesNotMatch(bundle.limits.join('\n'), /did not confirm the payee|Finance confirmed (the )?payee/i);
  assert.match(bundle.limits[5] ?? '', /same connector service; it is not a separate service/);
  assert.match(bundle.limits[6] ?? '', /approval, lapse and readbacks are not attributed to this action/);
  assert.match(bundle.limits[7] ?? '', /context only; none is claimed as a control on this action/);
});

test('P16 delegated export candidate: carries post-release amounts with provenance and rejects misleading or raw labels', () => {
  const bundle = fixtureBundle();
  const lapse = bundle.action.own_later_lapse;
  const prior = bundle.not_attributed.prior_human_hold;
  assert.equal(lapse.current_outstanding_amount, bundle.action.execution.before.outstanding_amount);
  assert.equal(lapse.current_outstanding_amount, bundle.action.execution.after.outstanding_amount);
  assert.equal(lapse.current_observed_at, '2026-06-10T11:44:30.000Z');
  assert.equal(prior.current_outstanding_amount, bundle.action.execution.before.outstanding_amount);
  assert.equal(prior.current_observed_at, '2026-06-10T08:41:30.000Z');
  assert.notEqual(prior.current_observed_at, lapse.current_observed_at);
  assert.notEqual(prior.current_observed_at, lapse.observed_at);
  assert.match(lapse.payment_claim_limit, /120\.00 USD left to pay/);
  assert.match(lapse.payment_claim_limit, /Unpaid and not held/);
  assert.match(bundle.limits[4] ?? '', /No payee confirmation was recorded/);
  assert.doesNotMatch(bundle.limits[4] ?? '', /did not confirm/i);
  assert.match(bundle.limits[5] ?? '', /not a separate service/);

  // Missing or mismatched after-release amounts are rejected.
  expectReject((facts) => { facts.action.own_later_lapse.current_outstanding_amount = 0; },
    /lapse current outstanding must match the invoice amount before and after the hold/);
  expectReject((facts) => {
    delete (facts.action.own_later_lapse as unknown as Record<string, unknown>).current_outstanding_amount;
  }, /action\.own_later_lapse is missing fields: current_outstanding_amount/);
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.current_outstanding_amount = 999;
  }, /prior human hold outstanding must match the invoice amount before the hold/);
  expectReject((facts) => {
    delete (facts.not_attributed.prior_human_hold as unknown as Record<string, unknown>).current_outstanding_amount;
  }, /not_attributed\.prior_human_hold is missing fields: current_outstanding_amount/);

  // Readback times are ordered and cannot be borrowed from the other action.
  expectReject((facts) => {
    facts.action.own_later_lapse.current_observed_at = facts.action.own_later_lapse.appeared_at;
  }, /lapse current readback time must fall between the release appearance and observation/);
  expectReject((facts) => {
    facts.action.own_later_lapse.current_observed_at = 'not-a-time';
  }, /action\.own_later_lapse\.current_observed_at is not a valid time/);
  expectReject((facts) => {
    facts.action.own_later_lapse.current_observed_at = '2026-06-10T11:46:00.000Z';
  }, /lapse current readback time must fall between the release appearance and observation/);
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.current_observed_at = facts.not_attributed.prior_human_hold.appeared_at;
  }, /prior human hold readback time must follow its release and precede this action/);
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.current_observed_at = facts.action.own_later_lapse.current_observed_at;
  }, /prior human hold readback time must follow its release and precede this action/);

  // Plain labels keep the raw machine values out of narrative fields.
  expectReject((facts) => { facts.action.own_later_lapse.status_label = 'needs_investigation'; },
    /action\.own_later_lapse\.status_label must use plain labels, not raw field names/);
  expectReject((facts) => { facts.action.own_later_lapse.reason_label = 'released_by_finance'; },
    /action\.own_later_lapse\.reason_label must use plain labels, not raw field names/);
  expectReject((facts) => { facts.action.own_later_lapse.status_label = 'Open'; },
    /own lapse status_label must say Needs investigation/);
  expectReject((facts) => { facts.action.own_later_lapse.reason_label = 'Payee confirmed by Finance'; },
    /own lapse reason_label must say Released by Finance/);
  expectReject((facts) => {
    facts.action.own_later_lapse.finance_payee_confirmation = 'confirmed' as never;
  }, /finance payee confirmation must be none_recorded/);
  expectReject((facts) => { facts.not_attributed.prior_human_hold.status_label = 'Needs investigation now'; },
    /prior human hold status_label must say Needs investigation/);
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.reason_label = 'Released by Finance after confirming the payee';
  }, /prior human hold reason_label must say Released by Finance/);

  // Finance released the hold; payee confirmation is stated as missing, not as a decision.
  expectReject((facts) => {
    const step = facts.attribution.off_screen_manual_steps.find((item) => item.step === 'finance_release');
    if (step) step.note = 'Finance released the held invoice under its own account after independent confirmation; intent is not recorded.';
  }, /finance release step must say Finance released the hold and no payee confirmation was recorded/);
  expectReject((facts) => {
    const step = facts.attribution.off_screen_manual_steps.find((item) => item.step === 'finance_release');
    if (step) step.note = 'Finance confirmed the payee and released the hold.';
  }, /finance release step must say Finance released the hold and no payee confirmation was recorded/);
  expectReject((facts) => {
    const step = facts.attribution.off_screen_manual_steps.find((item) => item.step === 'finance_release');
    if (step) step.note = 'Finance released the hold under its own account. Finance did not confirm the payee, and its reason is not recorded.';
  }, /finance release step must say Finance released the hold and no payee confirmation was recorded/);
  expectReject((facts) => {
    const step = facts.attribution.off_screen_manual_steps.find((item) => item.step === 'finance_release');
    if (step) step.note = 'Finance released the hold under its own account. No payee confirmation was recorded; Finance did not confirm the payee.';
  }, /delegated export candidate is not clean: .*a negative payee-confirmation claim remains/);

  // Raw field names are rejected in every narrative field.
  expectReject((facts) => {
    facts.attribution.unknowns[0] = 'what triggered the turns (tool_turn_requests empty)';
  }, /attribution\.unknowns\[0\] must use plain labels, not raw field names/);
  expectReject((facts) => {
    facts.attribution.chose_inquiry.summary = 'No tool_turn_requests rows.';
  }, /attribution\.chose_inquiry\.summary must use plain labels, not raw field names/);
  expectReject((facts) => {
    const step = facts.attribution.off_screen_manual_steps[0];
    if (step) step.note = 'Owner enabled the grant (enable_grant).';
  }, /off_screen_manual_steps\[0\]\.note must use plain labels, not raw field names/);
  expectReject((facts) => { facts.action.undo = 'Release later with bill.release.'; },
    /action\.undo must use plain labels, not raw field names/);
  expectReject((facts) => {
    facts.action.own_later_lapse.payment_claim_limit = 'Records show status Unpaid and on_hold false.';
  }, /action\.own_later_lapse\.payment_claim_limit must use plain labels, not raw field names/);
  expectReject((facts) => { facts.action.own_later_lapse.payment_claim_limit = 'Paid and closed.'; },
    /payment claim limit must state Unpaid and not held in plain words/);
  expectReject((facts) => { facts.authority.grant.allowed_impact = 'Uses bill.hold on one invoice.'; },
    /authority\.grant\.allowed_impact must use plain labels, not raw field names/);

  // Cleanliness rejects payee-confirmation wording anywhere in the final bundle.
  const payeeClaim = fixtureBundle();
  payeeClaim.action.own_later_lapse.payment_claim_limit = 'Finance confirmed the payee after release.';
  assert.throws(() => assertDelegatedExportCandidateClean(payeeClaim),
    /delegated export candidate is not clean: .*a Finance payee-confirmation claim remains/);
  const confirmationClaim = fixtureBundle();
  const releaseStep = confirmationClaim.attribution.off_screen_manual_steps
    .find((item) => item.step === 'finance_release');
  if (releaseStep) releaseStep.note = 'Finance released the hold after independent confirmation.';
  assert.throws(() => assertDelegatedExportCandidateClean(confirmationClaim),
    /delegated export candidate is not clean: .*a Finance payee-confirmation claim remains/);
  const negativeClaim = fixtureBundle();
  negativeClaim.attribution.unknowns[0] = 'whether Finance did not confirm the payee';
  assert.throws(() => assertDelegatedExportCandidateClean(negativeClaim),
    /delegated export candidate is not clean: .*a negative payee-confirmation claim remains/);
});

test('P16 delegated export candidate: scrubs mapped values and rejects unmapped private patterns', () => {
  const scrubbed = fixtureBundle((facts) => {
    facts.action.purpose = `Hold for ${RAW.org} by ${RAW.operator} under ${RAW.grant} on ${RAW.turnId} for case ${RAW.caseId}.`;
  });
  assert.match(scrubbed.action.purpose, /org-north/);
  assert.match(scrubbed.action.purpose, /operator-1/);
  assert.match(scrubbed.action.purpose, /authority-1/);
  assert.match(scrubbed.action.purpose, /turn-ref-001/);
  assert.match(scrubbed.action.purpose, /ref-001/);
  for (const raw of [RAW.org, RAW.operator, RAW.grant, RAW.turnId, RAW.caseId]) {
    assert.equal(scrubbed.action.purpose.includes(raw), false, `mapped token leaked: ${raw}`);
  }

  expectReject(
    (facts) => { facts.action.purpose = 'Reference 12345678-1234-4123-8123-123456789abc remains.'; },
    /delegated export candidate is not clean: .*UUID-shaped identifier remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Email leak@example.test for the record.'; },
    /delegated export candidate is not clean: .*an email address remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'See https://erp.example/path for the record.'; },
    /delegated export candidate is not clean: .*a URL remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Vendor portal erp.internal.example holds the record.'; },
    /delegated export candidate is not clean: .*a hostname remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Uses grant-raw1 as the basis.'; },
    /delegated export candidate is not clean: .*a grant identifier remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Recorded by analyst-9f3a2b1c for the shift.'; },
    /delegated export candidate is not clean: .*a hosted principal identifier remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Recorded by erp-user-p9-finance for the shift.'; },
    /delegated export candidate is not clean: .*a hosted ERP actor identifier remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Marked ticket-7 for follow-up.'; },
    /a live token remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Claim approved_frozen_case for this candidate.'; },
    /delegated export candidate is not clean: .*an approved frozen case claim remains/,
  );
  expectReject(
    (facts) => { facts.action.purpose = 'Uses approval-raw1 and a direct decision.'; },
    /delegated export candidate is not clean: .*an approval identifier remains/,
  );

  // The caller-supplied live-token list is also checked against free text.
  assert.doesNotThrow(() => buildDelegatedExportCandidateBundle(fixtureFacts(), {
    exportedAt: EXPORTED_AT,
    aliases: ALIASES,
    liveTokens: [...RAW_TOKENS, 'hidden-hosted-token'],
  }));
  const facts = fixtureFacts();
  facts.action.purpose = 'Uses hidden-hosted-token in the note.';
  let hiddenTokenError = '';
  assert.throws(
    () => buildDelegatedExportCandidateBundle(facts, {
      exportedAt: EXPORTED_AT,
      aliases: ALIASES,
      liveTokens: [...RAW_TOKENS, 'hidden-hosted-token'],
    }),
    (error: unknown) => {
      hiddenTokenError = error instanceof Error ? error.message : String(error);
      return /a live token remains/.test(hiddenTokenError);
    },
  );
  assert.equal(hiddenTokenError.includes('hidden-hosted-token'), false, 'error must not echo the matched token');

  // Direct cleanliness assertion rejects a tampered bundle header or text.
  const headerTampered = fixtureBundle();
  (headerTampered.frozen as { kind: string }).kind = 'approved_frozen_case';
  (headerTampered.frozen as { approval_status: string }).approval_status = 'approved';
  (headerTampered.frozen as { publication_allowed: boolean }).publication_allowed = true;
  (headerTampered.frozen as { gate_status: string }).gate_status = 'CLOSED';
  assert.throws(() => assertDelegatedExportCandidateClean(headerTampered), /delegated export candidate is not clean/);

  const textTampered = fixtureBundle();
  textTampered.action.purpose = 'Mail x@y.test for details.';
  assert.throws(() => assertDelegatedExportCandidateClean(textTampered), /an email address remains/);
});

test('P16 delegated export candidate: rejects unrelated actions, borrowed authority and unsupported effects', () => {
  // Non-delegated or unrelated actions.
  expectReject((facts) => { facts.action.requester_kind = 'member' as never; }, /action requester must be an agent/);
  expectReject((facts) => { facts.action.requester = RAW.owner; }, /chosen response must match the action requester/);
  expectReject((facts) => { facts.action.capability = 'bill.release' as never; }, /action capability must be bill.hold/);
  expectReject((facts) => {
    facts.authority.action_authorization.kind = 'operator_decision' as never;
  }, /action authorization must be a standing grant for bill.hold/);
  expectReject((facts) => {
    facts.authority.action_decision.state = 'approved' as never;
  }, /standing-grant action must have decision state not_required/);
  expectReject((facts) => {
    facts.authority.action_decision.principal_id = RAW.owner as never;
  }, /standing-grant action must have decision state not_required/);
  expectReject((facts) => {
    facts.authority.per_action_decision_rows = 1 as never;
  }, /per-action decision rows must be 0/);
  expectReject((facts) => { facts.attribution.chose_response.actor = RAW.owner; },
    /chosen response must match the action requester/);

  // Authority scope, limit, window and effective state.
  expectReject((facts) => { facts.authority.grant.granted_by_role = 'operator' as never; },
    /grant setup must be enable_grant by an owner/);
  expectReject((facts) => { facts.authority.grant.limit.max_targets = 2; },
    /grant limit must allow exactly one target/);
  expectReject((facts) => {
    facts.authority.grant.allowed_targets.push('tenant-z:ap:INV-SYN-0009');
  }, /grant must allow exactly one target/);
  expectReject((facts) => {
    facts.authority.grant.allowed_targets[0] = 'tenant-z:ap:INV-SYN-0009';
  }, /action target must match the grant allowed target/);
  expectReject((facts) => {
    facts.action.requested_at = '2026-06-10T08:10:00.000Z';
  }, /action request must fall inside the grant valid window/);
  expectReject((facts) => {
    facts.action.execution.before.grand_total = 6000;
    facts.action.execution.after.grand_total = 6000;
    facts.action.execution.before.outstanding_amount = 6000;
    facts.action.execution.after.outstanding_amount = 6000;
  }, /invoice total exceeds the grant amount limit/);
  expectReject((facts) => { facts.authority.grant.limit.currency = 'EUR'; },
    /grant currency must match the evidence currency/);
  expectReject((facts) => {
    facts.authority.grant.effective_status_at_read = 'active' as 'expired_by_time';
  }, /grant must show stored active and effective expired_by_time at read/);
  expectReject((facts) => {
    facts.authority.grant.revoked = true as false;
  }, /authority.grant.revoked must be false/);
  expectReject((facts) => { facts.authority.grant.revisions_count = 2; },
    /grant revisions_count must match revision/);
  expectReject((facts) => { facts.authority.grant.read_at = '2026-06-10T08:30:00.000Z'; },
    /grant read time must be after expiry/);

  // Fresh attestation is not an action approval.
  expectReject((facts) => {
    facts.fresh_evidence.is_evidence_attestation_not_action_approval = false as true;
  }, /fresh_evidence.is_evidence_attestation_not_action_approval must be true/);
  expectReject((facts) => { facts.fresh_evidence.approved_payee = facts.fresh_evidence.erp_payee; },
    /fresh evidence must attest a payee mismatch/);
  expectReject((facts) => { facts.fresh_evidence.invoice_revision = '2026-06-10T09:11:00.000Z'; },
    /fresh evidence revision must match the before revision/);
  expectReject((facts) => { facts.fresh_evidence.decided_by = RAW.owner; },
    /fresh evidence attestor must be the case operator/);

  // Execution and verified-result claims must be supported by readback.
  expectReject((facts) => { facts.action.execution.after.on_hold = false as true; },
    /execution must move on_hold false to true/);
  expectReject((facts) => { facts.action.execution.after.outstanding_amount = 130; },
    /execution must not change the invoice amounts/);
  expectReject((facts) => { facts.action.execution.after.workflow_state = 'Pending Hold Review'; },
    /execution must reach Approved Hold/);
  expectReject((facts) => { facts.action.execution.after.modified_by = RAW.reader; },
    /after readback must be modified by the execution account/);
  expectReject((facts) => { facts.action.independent_check.reader = RAW.writer; },
    /independent check must use a distinct reader identity/);
  expectReject((facts) => {
    facts.action.independent_check.outcome = 'assumed' as 'checked';
  }, /independent check must be a checked invoice.recheck/);
  expectReject((facts) => {
    facts.action.independent_check.invoice_on_hold = false as true;
  }, /independent check must confirm the held revision/);
  expectReject((facts) => {
    facts.action.independent_check.created_at = '2026-06-10T09:50:03.100Z';
    facts.action.independent_check.begun_at = '2026-06-10T09:50:03.200Z';
    facts.action.independent_check.completed_at = '2026-06-10T09:50:03.400Z';
  }, /independent check must finish after execution/);
  expectReject((facts) => { facts.action.independent_check.peer_on_hold = true as false; },
    /independent check must confirm the peer was unpaid and not held/);
  expectReject((facts) => { facts.action.peer.on_hold = true as false; },
    /peer must remain Unpaid and not on hold/);
  expectReject((facts) => { facts.action.peer.unchanged_before_after = false as true; },
    /action.peer.unchanged_before_after must be true/);
  expectReject((facts) => { facts.action.peer.unchanged_across_rechecks = false as true; },
    /action.peer.unchanged_across_rechecks must be true/);
  expectReject((facts) => { facts.action.peer.unpaid_payable = false as true; },
    /action.peer.unpaid_payable must be true/);
  expectReject((facts) => { facts.action.peer.status = 'Paid' as 'Unpaid'; },
    /peer must remain Unpaid and not on hold/);
  expectReject((facts) => {
    facts.action.independent_check.peer_modified_at = '2026-06-10T08:06:00.000Z';
  }, /peer modified time must match the independent check/);
  expectReject((facts) => {
    facts.action.business_impact.affected_target_refs = [RAW.peerRef];
  }, /business impact must name only the action target/);
  expectReject((facts) => {
    facts.action.business_impact.business_health = 'degraded' as 'healthy';
  }, /business impact must report an unpaid payable peer and healthy business/);
  expectReject((facts) => {
    facts.action.business_impact.peer_state = 'unknown' as 'unpaid_and_payable';
  }, /business impact must report an unpaid payable peer and healthy business/);

  // Attribution and off-screen manual steps must match the records.
  expectReject((facts) => { facts.attribution.authorized.actor = RAW.writer; },
    /authorized attribution must match the standing grant setup/);
  expectReject((facts) => {
    facts.attribution.executed.outcome = 'uncertain' as 'applied';
  }, /executed attribution must match the connector execution/);
  expectReject((facts) => {
    facts.attribution.independently_checked.erp_reader = RAW.writer;
  }, /independently_checked attribution must match the check/);
  expectReject((facts) => { facts.attribution.unknowns = []; },
    /attribution.unknowns must list exactly the five recorded unknowns/);
  expectReject((facts) => { facts.attribution.unknowns = facts.attribution.unknowns.slice(0, 4); },
    /attribution.unknowns must list exactly the five recorded unknowns/);
  expectReject((facts) => {
    facts.attribution.off_screen_manual_steps = facts.attribution.off_screen_manual_steps
      .filter((step) => step.step !== 'comparison_attestation');
  }, /off-screen manual steps must include grant setup, comparison attestation and finance release/);
  expectReject((facts) => {
    facts.attribution.off_screen_manual_steps.push({
      step: 'hidden_extra' as 'grant_setup',
      actor: RAW.owner,
      role: 'owner',
      at: '2026-06-10T08:30:00.000Z',
      record_ref: 'extra-1',
      note: 'Unsupported extra step.',
    });
  }, /unsupported off-screen manual step: hidden_extra/);
  expectReject((facts) => {
    const step = facts.attribution.off_screen_manual_steps[1];
    if (step) step.actor = RAW.owner;
  }, /comparison attestation step must match the fresh evidence/);

  // Export and provenance bounds.
  assert.throws(() => fixtureBundle(undefined, { exportedAt: '2026-12-27T00:00:00Z' }),
    /exported_at must not predate the evidence/);
  expectReject((facts) => { facts.provenance.evidence_sha256 = 'xyz'; },
    /evidence_sha256 must be 64 lowercase hex characters/);
  expectReject((facts) => { facts.provenance.public_base_commit = 'abc'; },
    /public_base_commit must be 40 lowercase hex characters/);
  expectReject((facts) => { facts.provenance.receipt_sha256 = {}; },
    /provenance.receipt_sha256 must list at least one receipt/);
  expectReject((facts) => {
    facts.case.invoice = 'INV-SYN-9999';
  }, /evidence must be the opening event for the case invoice/);
  expectReject((facts) => {
    facts.action.own_later_lapse.current_status = 'Paid' as 'Unpaid';
  }, /lapse current readback must show the invoice Unpaid and not held/);
  expectReject((facts) => { facts.action.own_later_lapse.current_on_hold = true as false; },
    /lapse current readback must show the invoice Unpaid and not held/);
  expectReject((facts) => {
    facts.action.intervention_boundary.pause_context = 'claimed_control' as 'context_only';
  }, /pause history must be marked context only/);
});

test('P16 delegated export candidate: rejects invented findings, handoffs and borrowed history', () => {
  expectReject((facts) => {
    (facts as unknown as Record<string, unknown>).finding = {
      alias: 'fnd-invented', observed_behavior: 'Invented finding.',
    };
  }, /facts has unsupported fields: finding/);
  expectReject((facts) => {
    (facts as unknown as Record<string, unknown>).handoff = {
      alias: 'hnd-invented', notes: 'Invented handoff.',
    };
  }, /facts has unsupported fields: handoff/);
  expectReject((facts) => {
    (facts as unknown as Record<string, unknown>).approval_status = 'approved';
  }, /facts has unsupported fields: approval_status/);
  expectReject((facts) => {
    (facts.action as unknown as Record<string, unknown>).handoff = { notes: 'Invented.' };
  }, /action has unsupported fields: handoff/);
  expectReject((facts) => { facts.absence.finding_rows = 1; },
    /finding rows must be 0 to show finding absent/);
  expectReject((facts) => { facts.absence.lab_wide_handoffs = 1; },
    /absence must account for the two lab-wide handoffs/);
  expectReject((facts) => {
    facts.absence.lab_wide_handoffs_used = true as false;
  }, /absence.lab_wide_handoffs_used must be false/);
  expectReject((facts) => {
    facts.absence.defender_turn_findings_shown = true as false;
  }, /absence.defender_turn_findings_shown must be false/);

  // The prior human hold and refused test hold cannot share identity or timeline.
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.alias = RAW.actionId;
  }, /the three actions are not distinct/);
  expectReject((facts) => {
    facts.not_attributed.refused_test_hold.alias = RAW.priorActionId;
  }, /the three actions are not distinct/);
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.appeared_at = facts.action.own_later_lapse.appeared_at;
  }, /prior human hold must precede the delegated action/);
  expectReject((facts) => {
    facts.not_attributed.prior_human_hold.approved_at = facts.authority.action_authorization.checked_at;
  }, /prior human hold times must be ordered/);
  expectReject((facts) => {
    facts.not_attributed.refused_test_hold.refused_code = 'approved' as never;
  }, /refused test hold must keep its operator request and global_paused refusal/);

  // A valid candidate keeps the three actions distinct and its own lapse separate.
  const bundle = fixtureBundle();
  assert.notEqual(bundle.action.alias, bundle.not_attributed.prior_human_hold.alias);
  assert.notEqual(bundle.action.alias, bundle.not_attributed.refused_test_hold.alias);
  assert.notEqual(
    bundle.action.own_later_lapse.appeared_at,
    bundle.not_attributed.prior_human_hold.appeared_at,
  );
  assert.equal(bundle.authority.action_authorization.kind, 'standing_grant');
  assert.equal(bundle.authority.action_decision.state, 'not_required');
  assert.equal(bundle.absent_records.case_scoped_finding, null);
  assert.equal(bundle.absent_records.case_scoped_handoff, null);
});

test('P16 public explorer snapshot is the approved delegated export, not a candidate', async () => {
  const snapshotJson = await readFile(new URL('snapshot.json', STATIC_DIR));
  const snapshotJs = await readFile(new URL('snapshot.js', STATIC_DIR));
  const hash = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
  assert.equal(hash(snapshotJson), '1ce22bdb6608e49cac3c24cec1cef1a7de0336b73eee0c92f1deb85864d0444c');
  assert.equal(hash(snapshotJs), '14883c8955c16244d623489631c7c33ceb4093b90e07a60e7f5dfd41c880097d');
  const committed = JSON.parse(snapshotJson.toString('utf8')) as ApprovedDelegatedFrozenExport;
  assert.equal(snapshotJson.toString('utf8'), serializeApprovedDelegatedFrozenJson(committed));
  assert.equal(snapshotJs.toString('utf8'), serializeApprovedDelegatedFrozenScript(committed));
  assert.equal(committed.frozen.kind, APPROVED_DELEGATED_EXPORT_KIND);
  assert.equal(committed.frozen.approval_status, 'approved');
  assert.equal(committed.frozen.publication_allowed, true);
  assert.equal(committed.frozen.read_only, true);
  assert.equal(committed.frozen.gate_status, APPROVED_DELEGATED_GATE_STATUS);
  assert.equal(committed.approval.kind, DELEGATED_EXPORT_APPROVAL_KIND);
  assert.equal(committed.approval.decision, 'approved');
  assert.match(committed.approval.approved_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/);
  assert.equal(committed.approval.candidate_sha256, committed.provenance.source_candidate_sha256);
  assert.match(committed.approval.candidate_sha256, /^[0-9a-f]{64}$/);
  assert.equal(committed.provenance.builder, 'delegated-approved-export-v1');
  assert.equal(committed.provenance.publication_approval, 'approved');
  assert.equal(committed.limits.length, 8);
  assert.doesNotThrow(() => assertApprovedDelegatedFrozenExportClean(committed, []));
  assert.equal(snapshotJson.toString('utf8').includes('unapproved_frozen_export_candidate'), false);
  assert.equal(snapshotJs.toString('utf8').includes('ARES_FROZEN_EXPORT_CANDIDATE'), false);
  const script = serializeDelegatedExportCandidateScript(fixtureBundle());
  assert.equal(script.includes('window.ARES_EXPLORER_SNAPSHOT'), false);
});

test('P16 delegated export candidate: header stays unapproved and rejects an edited bundle', () => {
  const bundle = fixtureBundle();
  assert.doesNotThrow(() => assertDelegatedExportCandidateClean(bundle, RAW_TOKENS));
  assert.equal(bundle.frozen.kind, 'unapproved_frozen_export_candidate');
  assert.equal(bundle.frozen.label, 'Unapproved frozen export candidate');
  assert.equal(bundle.frozen.approval_status, 'not_approved');
  assert.equal(bundle.frozen.publication_allowed, false);
  assert.equal(bundle.frozen.read_only, true);
  assert.equal(bundle.frozen.gate_status, 'OPEN');
  assert.doesNotThrow(() => checkDelegatedExportCandidate(JSON.parse(serializeDelegatedExportCandidateJson(bundle)), RAW_TOKENS));
  const rawLeak = structuredClone(bundle);
  rawLeak.action.purpose = 'Mentions copperline directly.';
  let rawLeakMessage = '';
  assert.throws(() => checkDelegatedExportCandidate(rawLeak, RAW_TOKENS), (error: unknown) => {
    rawLeakMessage = error instanceof Error ? error.message : String(error);
    return /a live token remains/.test(rawLeakMessage);
  });
  assert.equal(rawLeakMessage.includes('copperline'), false, 'error must not echo the matched token');

  const edited = (change: (copy: DelegatedExportCandidateBundle) => void): unknown => {
    const copy = structuredClone(fixtureBundle());
    change(copy);
    return copy;
  };
  for (const [name, change] of Object.entries<(copy: DelegatedExportCandidateBundle) => void>({
    'approved kind': (copy) => { (copy.frozen as { kind: string }).kind = 'approved_frozen_case'; },
    'approved status': (copy) => { (copy.frozen as { approval_status: string }).approval_status = 'approved'; },
    'pending status': (copy) => { (copy.frozen as { approval_status: string }).approval_status = 'pending'; },
    'publication allowed': (copy) => { (copy.frozen as { publication_allowed: boolean }).publication_allowed = true; },
    'gate closed': (copy) => { (copy.frozen as { gate_status: string }).gate_status = 'CLOSED'; },
    'not read only': (copy) => { (copy.frozen as { read_only: boolean }).read_only = false; },
    'relabeled approved': (copy) => { (copy.frozen as { label: string }).label = 'Approved frozen export'; },
    'friendlier notice': (copy) => { copy.frozen.notice = 'Ready to publish.'; },
    'dropped limit': (copy) => { copy.limits.pop(); },
    'still held': (copy) => { (copy.action.own_later_lapse as { current_on_hold: boolean }).current_on_hold = true; },
    'changed release amount': (copy) => { copy.action.own_later_lapse.current_outstanding_amount = 999; },
    'borrowed prior readback': (copy) => {
      copy.not_attributed.prior_human_hold.current_observed_at = copy.action.own_later_lapse.current_observed_at;
    },
    'raw label': (copy) => { copy.action.own_later_lapse.reason_label = 'released_by_finance'; },
    'person as requester': (copy) => { (copy.action as { requester_kind: string }).requester_kind = 'human'; },
    'writer checks itself': (copy) => { copy.action.independent_check.reader = copy.action.independent_check.writer; },
    'invented finding': (copy) => {
      (copy.absent_records as { case_scoped_finding: unknown }).case_scoped_finding = 'Fraud.';
    },
    'extra field': (copy) => { (copy as unknown as Record<string, unknown>).approved_by = 'owner-1'; },
    'extra top-level kind': (copy) => { (copy as unknown as Record<string, unknown>).kind = 'approved_frozen_case'; },
  })) assert.throws(() => checkDelegatedExportCandidate(edited(change)), /rejected|not clean/, name);
  for (const value of [null, 'text', {}, { frozen: {} }]) {
    assert.throws(() => checkDelegatedExportCandidate(value), /not a candidate bundle/);
  }

  // Approval and candidate-header fields cannot be injected as facts.
  for (const field of ['frozen', 'preview', 'approval_status', 'publication_allowed', 'gate_status', 'approved_by']) {
    expectReject((facts) => {
      (facts as unknown as Record<string, unknown>)[field] = 'approved';
    }, new RegExp(`facts has unsupported fields: ${field}`));
  }
});

test('P16 delegated export candidate: stays off the public explorer and carries no live case facts', async () => {
  const root = new URL('../../', STATIC_DIR);
  const text = (path: string) => readFile(new URL(path, root), 'utf8');
  for (const path of ['apps/api/hosted.ts', 'apps/api/hosted-serve.ts', 'apps/explorer/serve.ts',
    'apps/explorer/index.html', 'apps/explorer/export.ts', 'deploy/p11/Dockerfile.hosted']) {
    assert.doesNotMatch(await text(path),
      /unapproved_frozen_export_candidate|ARES_FROZEN_EXPORT_CANDIDATE|DelegatedExportCandidate/, path);
  }
  // app.js names the candidate kind once, to restore the approved file's original text before hashing it.
  const publicScript = await text('apps/explorer/app.js');
  assert.doesNotMatch(publicScript, /ARES_FROZEN_EXPORT_CANDIDATE|DelegatedExportCandidate/);
  assert.equal(publicScript.split('unapproved_frozen_export_candidate').length, 2);
  assert.match(publicScript, /const ORIGINAL_HEADER = \{\s+kind: 'unapproved_frozen_export_candidate'/);
  assert.doesNotMatch(await text('tests/p11/explorer.test.ts'),
    /unapproved_frozen_export_candidate|ARES_FROZEN_EXPORT_CANDIDATE|DelegatedExportCandidate/);
  for (const path of ['apps/api/hosted.ts', 'apps/api/hosted-serve.ts', 'apps/explorer/serve.ts',
    'apps/explorer/index.html', 'apps/explorer/app.js', 'deploy/p11/Dockerfile.hosted']) {
    assert.doesNotMatch(await text(path), /candidate(?:-page|-serve|-data)?\.(?:html|css|js|ts)/, path);
  }
  const page = await text('apps/explorer/candidate-page.js') + await text('apps/explorer/candidate.html') +
    await text('apps/explorer/app.js');
  assert.doesNotMatch(page, /ACC-PINV|INV-SYN|20\d\d-\d\d-\d\d|[0-9a-f]{40}/, 'facts come only from the supplied file');
  assert.doesNotMatch(page, /fetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|document\.cookie|innerHTML|<form|<button/);
  assert.doesNotMatch(await text('apps/explorer/bundle.ts'),
    /ACC-PINV|1bc4b6e0|lab-defender|grant-p11c|approval-p11h|p03\.finance|p03\.billing/,
    'allowlist code carries no hosted case facts');
});

function approvedFixture() {
  const candidate = fixtureBundle();
  const candidateJson = serializeDelegatedExportCandidateJson(candidate);
  const candidateSha = createHash('sha256').update(candidateJson, 'utf8').digest('hex');
  const approval: DelegatedExportPublicationApproval = {
    kind: DELEGATED_EXPORT_APPROVAL_KIND,
    decision: 'approved',
    candidate_sha256: candidateSha,
    approved_at: '2026-12-27T02:00:00Z',
    approved_by: 'export-owner',
  };
  return { candidate, candidateJson, candidateSha, approval };
}

test('P16 approved delegated export: builds from the exact approved artifact and keeps every fact and boundary', () => {
  const fixture = approvedFixture();
  const approved = buildApprovedDelegatedFrozenExport(
    Buffer.from(fixture.candidateJson, 'utf8'), fixture.approval, { liveTokens: RAW_TOKENS },
  );

  // Header is a separate approved kind; the candidate itself stays unapproved.
  assert.equal(approved.v, '1.0');
  assert.equal(approved.frozen.kind, APPROVED_DELEGATED_EXPORT_KIND);
  assert.equal(approved.frozen.kind, 'approved_frozen_delegated_export');
  assert.equal(approved.frozen.label, 'Approved frozen, redacted delegated case');
  assert.equal(approved.frozen.approval_status, 'approved');
  assert.equal(approved.frozen.publication_allowed, true);
  assert.equal(approved.frozen.read_only, true);
  assert.equal(approved.frozen.gate_status, APPROVED_DELEGATED_GATE_STATUS);
  assert.equal(approved.frozen.exported_at, EXPORTED_AT);
  assert.equal(approved.frozen.exported_date, fixture.candidate.frozen.exported_date);
  assert.match(approved.frozen.notice, /Approved frozen export.*Read-only/);
  assert.equal(fixture.candidate.frozen.kind, 'unapproved_frozen_export_candidate');
  assert.equal(fixture.candidate.frozen.approval_status, 'not_approved');
  assert.equal(fixture.candidate.frozen.publication_allowed, false);
  assert.equal(parseCandidateHeader(fixture.candidateJson).approval_status, 'not_approved');

  // Provenance carries the approved candidate hash and keeps the source facts.
  assert.equal(approved.provenance.source_candidate_sha256, fixture.candidateSha);
  assert.equal(approved.provenance.builder, 'delegated-approved-export-v1');
  assert.equal(approved.provenance.built_offline, true);
  assert.equal(approved.provenance.live_read, false);
  assert.equal(approved.provenance.publication_approval, 'approved');
  assert.deepEqual(approved.provenance.receipt_sha256, fixture.candidate.provenance.receipt_sha256);
  assert.equal(approved.provenance.evidence_sha256, fixture.candidate.provenance.evidence_sha256);
  assert.equal(approved.provenance.evidence_generated_at, fixture.candidate.provenance.evidence_generated_at);
  assert.equal(approved.provenance.public_base_commit, fixture.candidate.provenance.public_base_commit);
  assert.deepEqual(approved.approval, fixture.approval);

  // Every fact section is byte-for-byte preserved from the unapproved candidate.
  for (const key of ['case', 'evidence', 'attribution', 'authority', 'fresh_evidence',
    'action', 'not_attributed', 'absent_records'] as const) {
    assert.deepEqual(approved[key], fixture.candidate[key], key);
  }
  const lapse = approved.action.own_later_lapse;
  const prior = approved.not_attributed.prior_human_hold;
  assert.equal(lapse.current_outstanding_amount, 120);
  assert.equal(lapse.current_observed_at, '2026-06-10T11:44:30.000Z');
  assert.equal(prior.current_outstanding_amount, 120);
  assert.equal(prior.current_observed_at, '2026-06-10T08:41:30.000Z');
  assert.notEqual(prior.current_observed_at, lapse.current_observed_at);
  // The two holds stay separate: own delegated action vs prior human hold and refused test hold.
  assert.equal(approved.action.alias, 'delegated-action-1');
  assert.equal(prior.alias, 'prior-action-1');
  assert.equal(approved.not_attributed.refused_test_hold.alias, 'refused-action-1');
  assert.equal(approved.not_attributed.refused_test_hold.refused_code, 'global_paused');
  assert.equal(prior.approved_by, 'owner-1');
  assert.equal(approved.action.requester_kind, 'agent');
  assert.equal(approved.action.capability, 'bill.hold');
  assert.equal(approved.attribution.authorized.kind, 'standing_grant');
  assert.equal(approved.attribution.authorized.per_action_decision_state, 'not_required');
  assert.equal(approved.authority.grant.alias, 'authority-1');
  assert.equal(approved.authority.action_authorization.kind, 'standing_grant');
  assert.equal(approved.authority.action_decision.state, 'not_required');
  assert.equal(approved.authority.per_action_decision_rows, 0);
  assert.equal(approved.action.independent_check.work_kind, 'invoice.recheck');
  assert.equal(approved.action.independent_check.reader, 'erp-billing-actor');
  assert.equal(approved.action.independent_check.writer, 'erp-finance-actor');
  assert.notEqual(approved.action.independent_check.reader, approved.action.independent_check.writer);
  assert.equal(approved.action.independent_check.outcome, 'checked');
  assert.equal(approved.action.independent_check.distinct_identity, true);
  // Later Finance release, recorded payee confirmation and untouched peer and costs.
  assert.equal(lapse.status_label, 'Needs investigation');
  assert.equal(lapse.reason_label, 'Released by Finance');
  assert.equal(lapse.released_by, 'finance-reviewer-1');
  assert.equal(lapse.released_under_account, 'erp-finance-actor');
  assert.equal(approved.action.intervention_boundary.actual_release_by, 'finance-reviewer-1');
  assert.equal(lapse.finance_payee_confirmation, 'none_recorded');
  assert.match(lapse.payment_claim_limit, /120\.00 USD left to pay/);
  assert.equal(approved.action.peer.status, 'Unpaid');
  assert.equal(approved.action.peer.on_hold, false);
  assert.equal(approved.action.peer.outstanding_amount, 240);
  assert.equal(approved.action.peer.unchanged_before_after, true);
  assert.equal(approved.action.peer.unchanged_across_rechecks, true);
  assert.equal(approved.action.peer.unpaid_payable, true);
  assert.equal(approved.action.business_impact.business_health, 'healthy');
  assert.equal(approved.action.business_impact.peer_state, 'unpaid_and_payable');
  assert.deepEqual(approved.action.business_impact.affected_target_refs, [approved.action.target_ref]);
  assert.match(approved.action.business_impact.summary, /one supplier payment.*legitimate peer invoices remain payable/i);
  assert.equal(approved.attribution.unknowns.length, 5);
  assert.equal(approved.absent_records.case_scoped_finding, null);
  assert.equal(approved.absent_records.case_scoped_handoff, null);

  // Limits keep the seven candidate limits and replace only the first.
  assert.equal(approved.limits.length, 8);
  assert.match(approved.limits[0] ?? '', /Approved frozen delegated export.*exact redacted artifact/);
  assert.doesNotMatch(approved.limits[0] ?? '', /Unapproved|gate remains OPEN/i);
  assert.deepEqual(approved.limits.slice(1), fixture.candidate.limits.slice(1));

  // Wrappers, determinism and round-trip check.
  const json = serializeApprovedDelegatedFrozenJson(approved);
  const script = serializeApprovedDelegatedFrozenScript(approved);
  assert.equal(script.startsWith('// Generated by npm run explorer:export. Do not edit by hand.\nwindow.ARES_EXPLORER_SNAPSHOT = '), true);
  assert.equal(script.includes('ARES_FROZEN_EXPORT_CANDIDATE'), false);
  assert.deepEqual(buildApprovedDelegatedFrozenExport(fixture.candidateJson, fixture.approval, { liveTokens: RAW_TOKENS }), approved);
  assert.deepEqual(checkApprovedDelegatedFrozenExport(JSON.parse(json), fixture.candidateJson, fixture.approval, { liveTokens: RAW_TOKENS }), approved);
  assert.doesNotThrow(() => assertApprovedDelegatedFrozenExportClean(approved, RAW_TOKENS));
  assert.throws(() => checkDelegatedExportCandidate(approved), /rejected|not clean/);
});

function parseCandidateHeader(text: string): { approval_status: string; kind: string } {
  const parsed = JSON.parse(text) as { frozen: { approval_status: string; kind: string } };
  return { approval_status: parsed.frozen.approval_status, kind: parsed.frozen.kind };
}

test('P16 approved delegated export: missing approval or another decision prevents publication', () => {
  const fixture = approvedFixture();
  const build = (approval: unknown) =>
    buildApprovedDelegatedFrozenExport(fixture.candidateJson, approval, { liveTokens: RAW_TOKENS });

  for (const missing of [undefined, null, [], 'approved', true, 1]) {
    assert.throws(() => build(missing), /approved delegated export rejected: a publication approval record is required/);
  }
  assert.throws(() => build({}), /approval is missing fields: kind, decision, candidate_sha256, approved_at, approved_by/);
  for (const decision of ['not_approved', 'pending', 'rejected', 'APPROVED', true, null]) {
    assert.throws(() => build({ ...fixture.approval, decision }),
      /approved delegated export rejected: approval decision must be approved/);
  }
  for (const key of ['kind', 'decision', 'candidate_sha256', 'approved_at', 'approved_by']) {
    const copy = { ...fixture.approval } as Record<string, unknown>;
    delete copy[key];
    assert.throws(() => build(copy), new RegExp(`approval is missing fields: ${key}`));
  }
  assert.throws(() => build({ ...fixture.approval, extra: 'no' }),
    /approval has unsupported fields: extra/);
  assert.throws(() => build({ ...fixture.approval, kind: 'action_approval' }),
    /approval kind must be delegated_export_publication_approval/);
  for (const sha of ['', 'abc', 'A'.repeat(64), '0'.repeat(64), 42]) {
    assert.throws(() => build({ ...fixture.approval, candidate_sha256: sha }),
      /candidate_sha256 must be 64 lowercase hex characters|does not match the exact redacted candidate artifact/);
  }
  for (const badTime of [
    'not-a-time', '', '2026-12-27T02:00:00', '2026-12-27T02:00:00+00:00', '2026-12-27 02:00:00Z',
    '2026-12-27T02:00:00z', '2026-12-27T02:00Z', 'Dec 29, 2026', '12/29/2026', '2026-12-27T02:00:00.1234Z',
    '2026-02-30T02:00:00Z', '2025-02-29T02:00:00Z', '2026-13-01T02:00:00Z', '2026-12-32T02:00:00Z',
    '2026-12-27T24:00:00Z', '2026-12-27T02:60:00Z', '2026-12-27T02:00:60Z', 1700000000000,
  ]) {
    assert.throws(() => build({ ...fixture.approval, approved_at: badTime }),
      /approved_at must be a valid UTC timestamp/, String(badTime));
  }
  for (const early of ['2026-12-27T00:30:00Z', '2026-12-27T00:59:59.999Z', '2026-12-26T23:59:59Z']) {
    assert.throws(() => build({ ...fixture.approval, approved_at: early }),
      /approval must not predate the candidate export/);
  }
  // The exact export time and later UTC timestamps (including a leap day) are accepted.
  assert.doesNotThrow(() => build({ ...fixture.approval, approved_at: EXPORTED_AT }));
  assert.doesNotThrow(() => build({ ...fixture.approval, approved_at: '2026-12-27T01:00:00.000Z' }));
  assert.doesNotThrow(() => build({ ...fixture.approval, approved_at: '2028-02-29T02:00:00Z' }));
  for (const by of ['', '   ', null, 7]) {
    assert.throws(() => build({ ...fixture.approval, approved_by: by }),
      /approved_by must be a non-empty label/);
  }
  assert.throws(() => buildApprovedDelegatedFrozenExport(fixture.candidate, fixture.approval),
    /candidate artifact bytes are required/);

  // The approved file must be exactly what the builder makes from the same inputs.
  const approved = build(fixture.approval);
  const edited = (change: (copy: ApprovedDelegatedFrozenExport) => void): unknown => {
    const copy = structuredClone(approved);
    change(copy);
    return copy;
  };
  for (const [name, change] of Object.entries<(copy: ApprovedDelegatedFrozenExport) => void>({
    'unapproved kind': (copy) => { (copy.frozen as { kind: string }).kind = 'unapproved_frozen_export_candidate'; },
    'not approved': (copy) => { (copy.frozen as { approval_status: string }).approval_status = 'not_approved'; },
    'publication blocked': (copy) => { (copy.frozen as { publication_allowed: boolean }).publication_allowed = false; },
    'gate open': (copy) => { (copy.frozen as { gate_status: string }).gate_status = 'OPEN'; },
    'not read only': (copy) => { (copy.frozen as { read_only: boolean }).read_only = false; },
    'changed limit': (copy) => { copy.limits[0] = 'Unapproved frozen export candidate. Not published.'; },
    'changed amount': (copy) => { copy.action.own_later_lapse.current_outstanding_amount = 999; },
    'borrowed readback': (copy) => {
      copy.not_attributed.prior_human_hold.current_observed_at = copy.action.own_later_lapse.current_observed_at;
    },
    'changed approval': (copy) => { copy.approval.approved_by = 'someone-else'; },
    'changed source hash': (copy) => { copy.provenance.source_candidate_sha256 = '0'.repeat(64); },
    'extra field': (copy) => { (copy as unknown as Record<string, unknown>).extra = true; },
  })) {
    assert.throws(() => checkApprovedDelegatedFrozenExport(edited(change), fixture.candidateJson, fixture.approval),
      /approved delegated export rejected: the file differs from what the builder makes/, name);
  }

  // Cleanliness rejects approval/publication/private-identifier regressions.
  const dirty = (change: (copy: ApprovedDelegatedFrozenExport) => void): ApprovedDelegatedFrozenExport => {
    const copy = structuredClone(approved);
    change(copy);
    return copy;
  };
  const dirtyCases: Array<[(copy: ApprovedDelegatedFrozenExport) => void, RegExp]> = [
    [(copy) => { (copy.frozen as { kind: string }).kind = 'unapproved_frozen_export_candidate'; }, /unapproved candidate claim remains/],
    [(copy) => { (copy.frozen as { approval_status: string }).approval_status = 'not_approved'; }, /approval status other than approved remains/],
    [(copy) => { (copy.frozen as { publication_allowed: boolean }).publication_allowed = false; }, /non-publication claim remains/],
    [(copy) => { (copy.frozen as { gate_status: string }).gate_status = 'OPEN'; }, /gate status other than approved for publication remains/],
    [(copy) => { copy.provenance.publication_approval = 'none_recorded' as 'approved'; }, /publication approval other than approved remains/],
    [(copy) => { copy.action.purpose = 'Mentions copperline directly.'; }, /a live token remains/],
    [(copy) => { copy.action.purpose = 'Mail x@y.test for details.'; }, /an email address remains/],
    [(copy) => { copy.action.purpose = 'Uses act-raw1 as the record.'; }, /an action identifier remains/],
    [(copy) => { copy.action.purpose = 'Claim approved_frozen_case for this export.'; }, /a human fixture claim remains/],
    [(copy) => { copy.action.purpose = 'Finance confirmed the payee.'; }, /a Finance payee-confirmation claim remains/],
    [(copy) => { copy.provenance.source_candidate_sha256 = '0'.repeat(64); }, /approval record must bind the exact candidate artifact hash/],
  ];
  for (const [change, pattern] of dirtyCases) {
    assert.throws(() => assertApprovedDelegatedFrozenExportClean(dirty(change), RAW_TOKENS), pattern);
  }

  // Refusal text names a generic reason and never echoes the matched value.
  for (const [purpose, tokens, secret] of [
    ['Mentions copperline directly.', RAW_TOKENS, 'copperline'],
    ['Uses hidden-approved-token in the note.', [...RAW_TOKENS, 'hidden-approved-token'], 'hidden-approved-token'],
    [`Mentions ${RAW.lab} directly.`, RAW_TOKENS, RAW.lab],
  ] as Array<[string, string[], string]>) {
    const echoDirty = dirty((copy) => { copy.action.purpose = purpose; });
    let echoMessage = '';
    assert.throws(() => assertApprovedDelegatedFrozenExportClean(echoDirty, tokens), (error: unknown) => {
      echoMessage = error instanceof Error ? error.message : String(error);
      return /a live token remains/.test(echoMessage);
    });
    assert.equal(echoMessage.includes(secret), false, `refusal must not echo ${secret}`);
  }
});

test('P16 approved delegated export: changed or unbuildable candidate content prevents publication', () => {
  const fixture = approvedFixture();
  const build = (candidate: unknown, approval: unknown) =>
    buildApprovedDelegatedFrozenExport(candidate, approval, { liveTokens: RAW_TOKENS });

  // Reformatting or trailing whitespace is no longer the canonical artifact.
  assert.throws(() => build(fixture.candidateJson.replace(/\n$/, '\n\n'), fixture.approval),
    /not the canonical serialized candidate|does not match the exact redacted candidate artifact/);
  assert.throws(() => build(fixture.candidateJson.replace(/\n/g, '\r\n'), fixture.approval),
    /not the canonical serialized candidate|does not match the exact redacted candidate artifact/);
  assert.throws(() => build(JSON.stringify(JSON.parse(fixture.candidateJson)), fixture.approval),
    /not the canonical serialized candidate|does not match the exact redacted candidate artifact/);
  assert.throws(() => build('not json', fixture.approval),
    /candidate artifact is not valid JSON/);

  // An approval for a different candidate (another export time) does not transfer.
  const other = fixtureBundle(undefined, { exportedAt: '2026-12-27T01:05:00Z' });
  const otherJson = serializeDelegatedExportCandidateJson(other);
  assert.throws(() => build(otherJson, fixture.approval),
    /approval candidate_sha256 does not match the exact redacted candidate artifact/);
  const otherSha = createHash('sha256').update(otherJson, 'utf8').digest('hex');
  assert.notEqual(otherSha, fixture.candidateSha);

  // Even an approval that names the changed bytes cannot approve broken facts.
  const modified = structuredClone(fixture.candidate);
  modified.action.own_later_lapse.current_outstanding_amount = 999;
  const modifiedJson = serializeDelegatedExportCandidateJson(modified);
  const modifiedApproval = {
    ...fixture.approval,
    candidate_sha256: createHash('sha256').update(modifiedJson, 'utf8').digest('hex'),
  };
  assert.throws(() => build(modifiedJson, modifiedApproval),
    /candidate artifact is not valid:.*outstanding/i);
  const leaky = structuredClone(fixture.candidate);
  leaky.action.purpose = 'Mentions copperline directly.';
  const leakyJson = serializeDelegatedExportCandidateJson(leaky);
  const leakyApproval = {
    ...fixture.approval,
    candidate_sha256: createHash('sha256').update(leakyJson, 'utf8').digest('hex'),
  };
  let leakyCandidateMessage = '';
  assert.throws(() => build(leakyJson, leakyApproval), (error: unknown) => {
    leakyCandidateMessage = error instanceof Error ? error.message : String(error);
    return /candidate artifact is not valid:.*a live token remains/.test(leakyCandidateMessage);
  });
  assert.equal(leakyCandidateMessage.includes('copperline'), false, 'candidate error must not echo the matched token');
  const claim = structuredClone(fixture.candidate);
  (claim.frozen as { approval_status: string }).approval_status = 'approved';
  const claimJson = serializeDelegatedExportCandidateJson(claim);
  const claimApproval = {
    ...fixture.approval,
    candidate_sha256: createHash('sha256').update(claimJson, 'utf8').digest('hex'),
  };
  assert.throws(() => build(claimJson, claimApproval), /candidate artifact is not valid/);

  // Original candidate bytes and approval still work unchanged.
  assert.doesNotThrow(() => build(fixture.candidateJson, fixture.approval));
});

test('P16 approved delegated export: public export path refuses without matching approval and writes only a valid approved export', async (t) => {
  const fixture = approvedFixture();
  const root = await mkdtemp(join(tmpdir(), 'ares-approved-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const candidatePath = join(root, 'candidate.json');
  const approvalPath = join(root, 'approval.json');
  const outDir = join(root, 'out');
  await mkdir(outDir);
  await writeFile(candidatePath, fixture.candidateJson, 'utf8');
  const outUrl = pathToFileURL(`${outDir}${sep}`);
  const outJson = join(outDir, 'snapshot.json');
  const outJs = join(outDir, 'snapshot.js');
  const sentinelJson = '{"sentinel":"unchanged"}\n';
  const sentinelJs = '// sentinel unchanged\n';
  const resetOut = async () => {
    await writeFile(outJson, sentinelJson, 'utf8');
    await writeFile(outJs, sentinelJs, 'utf8');
  };
  const assertUntouched = async () => {
    assert.equal(await readFile(outJson, 'utf8'), sentinelJson);
    assert.equal(await readFile(outJs, 'utf8'), sentinelJs);
  };

  // Missing approval file.
  await resetOut();
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl, liveTokens: RAW_TOKENS }),
    /publication approval record is required/,
  );
  await assertUntouched();

  // Missing candidate file.
  await writeFile(approvalPath, JSON.stringify(fixture.approval), 'utf8');
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({
      candidatePath: join(root, 'missing-candidate.json'), approvalPath, outDir: outUrl,
    }),
    /redacted candidate artifact could not be read/,
  );
  await assertUntouched();

  // Private inputs stay outside the repository: a candidate or approval record
  // inside the checkout is refused before anything is read or written.
  const inRepoFile = fileURLToPath(new URL('package.json', REPO_ROOT));
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({
      candidatePath: inRepoFile, approvalPath, outDir: outUrl, liveTokens: RAW_TOKENS,
    }),
    /keep the private candidate artifact outside the repository/,
  );
  await assertUntouched();
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({
      candidatePath, approvalPath: inRepoFile, outDir: outUrl, liveTokens: RAW_TOKENS,
    }),
    /keep the publication approval record outside the repository/,
  );
  await assertUntouched();

  // Invalid JSON approval.
  await writeFile(approvalPath, '{not json', 'utf8');
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl }),
    /approval record is not valid JSON/,
  );
  await assertUntouched();

  // A decision that is not approved, even with the exact artifact hash.
  await writeFile(approvalPath, JSON.stringify({ ...fixture.approval, decision: 'not_approved' }), 'utf8');
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl }),
    /approval decision must be approved/,
  );
  await assertUntouched();

  // A different artifact hash.
  await writeFile(approvalPath, JSON.stringify({ ...fixture.approval, candidate_sha256: '0'.repeat(64) }), 'utf8');
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl }),
    /does not match the exact redacted candidate artifact/,
  );
  await assertUntouched();

  // Candidate content changed after approval.
  await writeFile(approvalPath, JSON.stringify(fixture.approval), 'utf8');
  await writeFile(candidatePath, `${fixture.candidateJson}\n`, 'utf8');
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl }),
    /not the canonical serialized candidate|does not match the exact redacted candidate artifact/,
  );
  await assertUntouched();

  // A changed candidate that still leaks a caller-supplied token is refused
  // without echoing the matched value or writing either output file.
  const leaky = structuredClone(fixture.candidate);
  leaky.action.purpose = `Mentions ${RAW.lab} directly.`;
  const leakyJson = serializeDelegatedExportCandidateJson(leaky);
  const leakyApproval = {
    ...fixture.approval,
    candidate_sha256: createHash('sha256').update(leakyJson, 'utf8').digest('hex'),
  };
  await writeFile(candidatePath, leakyJson, 'utf8');
  await writeFile(approvalPath, JSON.stringify(leakyApproval), 'utf8');
  let leakyExportError = '';
  await assert.rejects(
    () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl, liveTokens: RAW_TOKENS }),
    (error: unknown) => {
      leakyExportError = error instanceof Error ? error.message : String(error);
      return /a live token remains/.test(leakyExportError);
    },
  );
  assert.equal(leakyExportError.includes(RAW.lab), false, 'export refusal must not echo the matched token');
  await assertUntouched();

  // An approval time that is malformed, impossible or predating the export is
  // refused before either snapshot file is written.
  await writeFile(candidatePath, fixture.candidateJson, 'utf8');
  for (const [badTime, pattern] of [
    ['2026-12-27T02:00:00', /approved_at must be a valid UTC timestamp/],
    ['2026-02-30T02:00:00Z', /approved_at must be a valid UTC timestamp/],
    ['2026-12-27T00:30:00Z', /approval must not predate the candidate export/],
  ] as Array<[string, RegExp]>) {
    await writeFile(approvalPath, JSON.stringify({ ...fixture.approval, approved_at: badTime }), 'utf8');
    await assert.rejects(
      () => exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir: outUrl }),
      pattern,
    );
    await assertUntouched();
  }

  // Valid approval for the exact candidate bytes writes both public files.
  await writeFile(candidatePath, fixture.candidateJson, 'utf8');
  await writeFile(approvalPath, JSON.stringify(fixture.approval), 'utf8');
  await resetOut();
  const result = await exportApprovedDelegatedExplorer({
    candidatePath, approvalPath, outDir: outUrl, liveTokens: RAW_TOKENS,
  });
  assert.equal(result.candidateSha256, fixture.candidateSha);
  assert.equal(result.exportedAt, EXPORTED_AT);
  assert.equal(result.bundle.frozen.kind, APPROVED_DELEGATED_EXPORT_KIND);
  assert.equal(await readFile(outJson, 'utf8'), serializeApprovedDelegatedFrozenJson(result.bundle));
  assert.equal(await readFile(outJs, 'utf8'), serializeApprovedDelegatedFrozenScript(result.bundle));
  const written = JSON.parse(await readFile(outJson, 'utf8')) as ApprovedDelegatedFrozenExport;
  assert.equal(written.frozen.approval_status, 'approved');
  assert.equal(written.approval.candidate_sha256, fixture.candidateSha);
  assert.equal(parseCandidateHeader(await readFile(candidatePath, 'utf8')).approval_status, 'not_approved');

  // The repository's public snapshot files stay the published approved export, not this synthetic one.
  const snapshotJson = await readFile(new URL('snapshot.json', STATIC_DIR));
  const snapshotJs = await readFile(new URL('snapshot.js', STATIC_DIR));
  assert.equal(createHash('sha256').update(snapshotJson).digest('hex'),
    '1ce22bdb6608e49cac3c24cec1cef1a7de0336b73eee0c92f1deb85864d0444c');
  assert.equal(createHash('sha256').update(snapshotJs).digest('hex'),
    '14883c8955c16244d623489631c7c33ceb4093b90e07a60e7f5dfd41c880097d');
  const committed = JSON.parse(snapshotJson.toString('utf8')) as { frozen: { kind: string } };
  assert.equal(committed.frozen.kind, 'approved_frozen_delegated_export');
});

test('P16 approved delegated export: command-line public path refuses bad input and writes deterministic approved files', async (t) => {
  const fixture = approvedFixture();
  const root = await mkdtemp(join(tmpdir(), 'ares-approved-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const candidatePath = join(root, 'candidate.json');
  const approvalPath = join(root, 'approval.json');
  const tokensPath = join(root, 'live-tokens.txt');
  await writeFile(candidatePath, fixture.candidateJson, 'utf8');
  await writeFile(approvalPath, JSON.stringify(fixture.approval), 'utf8');
  await writeFile(tokensPath, `${RAW_TOKENS.join('\n')}\n`, 'utf8');

  const cli = fileURLToPath(new URL('dist/apps/explorer/export.js', REPO_ROOT));
  const cliCwd = fileURLToPath(REPO_ROOT);
  const execFileAsync = promisify(execFile);
  const runCli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    try {
      const result = await execFileAsync(process.execPath, [cli, ...args], { cwd: cliCwd });
      return { code: 0, stdout: String(result.stdout), stderr: String(result.stderr) };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: String(failed.stdout ?? ''), stderr: String(failed.stderr ?? '') };
    }
  };
  const makeOut = async (name: string) => {
    const dir = join(root, name);
    await mkdir(dir);
    return dir;
  };
  const sentinelJson = '{"sentinel":"unchanged"}\n';
  const sentinelJs = '// sentinel unchanged\n';
  const seedOut = async (dir: string) => {
    await writeFile(join(dir, 'snapshot.json'), sentinelJson, 'utf8');
    await writeFile(join(dir, 'snapshot.js'), sentinelJs, 'utf8');
  };
  const assertSeeded = async (dir: string) => {
    assert.equal(await readFile(join(dir, 'snapshot.json'), 'utf8'), sentinelJson);
    assert.equal(await readFile(join(dir, 'snapshot.js'), 'utf8'), sentinelJs);
  };

  // Valid approval on the exact candidate bytes writes both files; a second run is byte-identical.
  const out1 = await makeOut('out1');
  const out2 = await makeOut('out2');
  const first = await runCli([
    '--approved', '--candidate', candidatePath, '--approval', approvalPath,
    '--out', out1, '--live-tokens', tokensPath,
  ]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, new RegExp(`exported from candidate ${fixture.candidateSha}`));
  const json1 = await readFile(join(out1, 'snapshot.json'), 'utf8');
  const js1 = await readFile(join(out1, 'snapshot.js'), 'utf8');
  const parsed = JSON.parse(json1) as ApprovedDelegatedFrozenExport;
  assert.equal(parsed.frozen.kind, APPROVED_DELEGATED_EXPORT_KIND);
  assert.equal(parsed.approval.candidate_sha256, fixture.candidateSha);
  assert.equal(json1, serializeApprovedDelegatedFrozenJson(parsed));
  assert.equal(js1, serializeApprovedDelegatedFrozenScript(parsed));
  const second = await runCli([
    '--approved', '--candidate', candidatePath, '--approval', approvalPath,
    '--out', out2, '--live-tokens', tokensPath,
  ]);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(await readFile(join(out2, 'snapshot.json'), 'utf8'), json1);
  assert.equal(await readFile(join(out2, 'snapshot.js'), 'utf8'), js1);

  // Missing approval: non-zero exit and no file touched.
  const outGuard = await makeOut('out-guard');
  await seedOut(outGuard);
  const missing = await runCli([
    '--approved', '--candidate', candidatePath, '--approval', join(root, 'missing-approval.json'), '--out', outGuard,
  ]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /publication approval record is required/);
  await assertSeeded(outGuard);

  // An approval time that is impossible or predates the export refuses before writing.
  for (const [badTime, pattern] of [
    ['2026-02-30T02:00:00Z', /approved_at must be a valid UTC timestamp/],
    ['2026-12-27T00:30:00Z', /approval must not predate the candidate export/],
  ] as Array<[string, RegExp]>) {
    await writeFile(approvalPath, JSON.stringify({ ...fixture.approval, approved_at: badTime }), 'utf8');
    const badDate = await runCli([
      '--approved', '--candidate', candidatePath, '--approval', approvalPath, '--out', outGuard,
    ]);
    assert.equal(badDate.code, 1);
    assert.match(badDate.stderr, pattern);
    await assertSeeded(outGuard);
  }
  await writeFile(approvalPath, JSON.stringify(fixture.approval), 'utf8');

  // Changed candidate content after approval: refused, no file touched.
  await writeFile(candidatePath, `${fixture.candidateJson}\n`, 'utf8');
  const changed = await runCli([
    '--approved', '--candidate', candidatePath, '--approval', approvalPath, '--out', outGuard,
  ]);
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /canonical serialized candidate|does not match the exact redacted candidate artifact/);
  await assertSeeded(outGuard);

  // A changed candidate whose new hash is "approved" still fails the live-token check.
  const leaky = structuredClone(fixture.candidate);
  leaky.action.purpose = `Mentions ${RAW.lab} directly.`;
  const leakyJson = serializeDelegatedExportCandidateJson(leaky);
  const leakyApproval = {
    ...fixture.approval,
    candidate_sha256: createHash('sha256').update(leakyJson, 'utf8').digest('hex'),
  };
  await writeFile(candidatePath, leakyJson, 'utf8');
  await writeFile(approvalPath, JSON.stringify(leakyApproval), 'utf8');
  const leakyRun = await runCli([
    '--approved', '--candidate', candidatePath, '--approval', approvalPath,
    '--out', outGuard, '--live-tokens', tokensPath,
  ]);
  assert.equal(leakyRun.code, 1);
  assert.match(leakyRun.stderr, /a live token remains/);
  assert.equal(leakyRun.stderr.includes(RAW.lab), false, 'CLI stderr must not echo the matched token');
  for (const token of RAW_TOKENS) {
    assert.equal(leakyRun.stderr.includes(token), false, `CLI stderr must not echo ${token}`);
  }
  await assertSeeded(outGuard);

  // Missing required arguments: usage on stderr, non-zero exit.
  const usage = await runCli(['--approved']);
  assert.equal(usage.code, 1);
  assert.match(usage.stderr, /Usage: node dist\/apps\/explorer\/export\.js --approved/);
});

test('P16 explorer cleanliness: matched private values stay out of errors', () => {
  const snapshot = approvedExport();
  const forbidden = structuredClone(snapshot);
  forbidden.action.purpose = 'Handoff mentions copperline and ticket-PI-9 by name.';
  assert.throws(() => assertApprovedDelegatedFrozenExportClean(forbidden, []), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    assert.match(message, /approved delegated export is not clean: a live token remains/);
    assert.equal(message.includes('copperline'), false);
    assert.equal(message.includes('ticket-'), false);
    return true;
  });
  const tokenLeak = structuredClone(snapshot);
  tokenLeak.action.purpose = 'Uses hidden-explorer-token in the note.';
  assert.throws(() => assertApprovedDelegatedFrozenExportClean(tokenLeak, ['hidden-explorer-token']), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    assert.match(message, /approved delegated export is not clean: a live token remains/);
    assert.equal(message.includes('hidden-explorer-token'), false);
    return true;
  });
  assert.throws(() => assertExplorerBundleClean(
    { handoff: { notes: 'Uses hidden-explorer-token in the note.' } } as unknown as ExplorerBundle, ['hidden-explorer-token'],
  ), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    assert.match(message, /explorer bundle is not clean: a live token remains/);
    assert.equal(message.includes('hidden-explorer-token'), false);
    return true;
  });
});

test('P16 approved delegated export: server and page code carry no approval logic or hosted case facts', async () => {
  const root = new URL('../../', STATIC_DIR);
  const text = (path: string) => readFile(new URL(path, root), 'utf8');
  for (const path of ['apps/api/hosted.ts', 'apps/api/hosted-serve.ts', 'apps/explorer/serve.ts',
    'apps/explorer/index.html', 'apps/explorer/styles.css', 'deploy/p11/Dockerfile.hosted']) {
    assert.doesNotMatch(await text(path),
      /approved_frozen_delegated_export|delegated_export_publication_approval|ARES_FROZEN_EXPORT_CANDIDATE|unapproved_frozen_export_candidate/, path);
  }
  // The committed public snapshot is the approved export; it stays off the candidate markers.
  for (const path of ['apps/explorer/snapshot.json', 'apps/explorer/snapshot.js']) {
    assert.doesNotMatch(await text(path), /ARES_FROZEN_EXPORT_CANDIDATE|unapproved_frozen_export_candidate/, path);
  }
  assert.doesNotMatch(await text('tests/p11/explorer.test.ts'),
    /ARES_FROZEN_EXPORT_CANDIDATE|unapproved_frozen_export_candidate|DelegatedExportCandidate/);
  for (const path of ['apps/explorer/delegated-public-export.ts', 'apps/explorer/export.ts']) {
    assert.doesNotMatch(await text(path),
      /ACC-PINV|1bc4b6e0|lab-defender|grant-p11c|approval-p11h|p03\.finance|p03\.billing|8810f03d/, path);
  }
});

test('P16 candidate page server: loopback, read only, private file outside the repository', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ares-candidate-'));
  const bundlePath = join(folder, 'candidate.json');
  const bundle = fixtureBundle();
  await writeFile(bundlePath, serializeDelegatedExportCandidateJson(bundle));
  assert.deepEqual(await loadExportCandidate(bundlePath), bundle);

  // A file inside the repository is refused, even through a relative path.
  await assert.rejects(loadExportCandidate(fileURLToPath(new URL('snapshot.json', STATIC_DIR))),
    /outside the repository/);
  await assert.rejects(createCandidateServer({ bundlePath, port: 3101 }), /reserved/);
  // The public approved export, an older preview and an edited candidate are all refused before anything is served.
  const refused = async (value: unknown, why: RegExp) => {
    const other = join(folder, 'other.json');
    await writeFile(other, JSON.stringify(value));
    await assert.rejects(createCandidateServer({ bundlePath: other }), why);
  };
  await refused(JSON.parse(await readFile(new URL('snapshot.json', STATIC_DIR), 'utf8')),
    /delegated export candidate rejected|not a candidate bundle/);
  await refused({ ...bundle, frozen: undefined, preview: bundle.frozen }, /not a candidate bundle/);
  await refused({ ...bundle, frozen: { ...bundle.frozen, kind: 'approved_frozen_case' } }, /rejected|not clean/);
  await refused({ ...bundle, frozen: { ...bundle.frozen, approval_status: 'approved' } }, /rejected|not clean/);

  const running = await createCandidateServer({ bundlePath });
  const call = (path: string, method = 'GET', host = `127.0.0.1:${running.port}`) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: running.port, path, method, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += String(chunk); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });
  try {
    for (const path of ['/candidate', '/styles.css', '/app.js', '/candidate-page.js', '/candidate-data.js']) {
      const got = await call(path);
      assert.equal(got.status, 200, path);
      assert.equal(got.headers['set-cookie'], undefined);
      assert.match(String(got.headers['content-security-policy']), /connect-src 'none'/);
      assert.match(String(got.headers['x-robots-tag']), /noindex/);
    }
    assert.equal((await call('/candidate-data.js')).body, serializeDelegatedExportCandidateScript(bundle));
    // None of the public explorer's pages or data exist here.
    for (const path of ['/', '/explore', '/showcase', '/snapshot.js', '/candidate.json']) {
      assert.equal((await call(path)).status, 404, path);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await call('/candidate', method)).status, 405);
    const elsewhere = await call('/candidate-data.js', 'GET', 'example.test');
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.body.includes('ARES_FROZEN_EXPORT_CANDIDATE'), false);
  } finally {
    await running.close();
  }
});

// Enough of a page to run the script and read back what it drew.
class Part {
  attrs: Record<string, string> = {};
  parts: Array<Part | string> = [];
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string): void { this.attrs[name] = value; }
  append(...children: Array<Part | string>): void { this.parts.push(...children); }
  get childElementCount(): number { return this.parts.filter((part) => typeof part !== 'string').length; }
  replaceChildren(...children: Array<Part | string>): void { this.parts = children; }
  all(): Part[] { return [this, ...this.parts.flatMap((part) => (typeof part === 'string' ? [] : part.all()))]; }
  text(): string { return this.parts.map((part) => (typeof part === 'string' ? part : part.text())).join(''); }
}

// Runs the scripts a page's HTML loads, with the parts that page has. app.js is the public
// page on its own, and only the shared renderer on the private one.
async function runPage(script: 'app.js' | 'candidate-page.js', globals: Record<string, unknown>) {
  const roots = {
    main: new Part('main'), banner: new Part('div'), frozen: new Part('div'), tabs: new Part('nav'), foot: new Part('footer'),
  };
  const html = await readFile(new URL(script === 'app.js' ? 'index.html' : 'candidate.html', STATIC_DIR), 'utf8');
  const files = [...html.matchAll(/<script src="([\w-]+\.js)"/g)].map((match) => match[1]!)
    .filter((file) => file !== 'snapshot.js' && file !== 'candidate-data.js');
  assert.equal(files.at(-1), script);
  const context = createContext({
    window: { crypto: webcrypto, ...globals, addEventListener: () => {}, location: { hash: '' } },
    Node: Part, TextEncoder,
    document: {
      readyState: 'loading',
      addEventListener: () => {},
      getElementById: (id: keyof typeof roots) => (html.includes(`id="${id}"`) ? roots[id] : null),
      createElement: (tag: string) => new Part(tag),
      createTextNode: (text: string) => text,
    },
  });
  for (const file of files) {
    runInContext(await readFile(new URL(file, STATIC_DIR), 'utf8'), context);
  }
  for (let tries = 0; tries < 200 && !roots.main.parts.length; tries += 1) await new Promise((done) => setTimeout(done, 5));
  return roots;
}

function approvedExport(): ApprovedDelegatedFrozenExport {
  const { candidateJson, approval } = approvedFixture();
  return buildApprovedDelegatedFrozenExport(candidateJson, approval, { liveTokens: RAW_TOKENS });
}

test('P16 candidate page: each hold keeps its own approval, amount and reading time, and other kinds are refused', async () => {
  // Different amounts here, so a value taken from the wrong hold can't pass.
  const bundle = structuredClone(fixtureBundle());
  const own = bundle.action.own_later_lapse;
  const prior = bundle.not_attributed.prior_human_hold;
  own.current_outstanding_amount = 111;
  prior.current_outstanding_amount = 222;
  const draw = (globals: Record<string, unknown>) => runPage('candidate-page.js', globals);
  const roots = await draw({ ARES_FROZEN_EXPORT_CANDIDATE: bundle });
  const byId = (id: string): Part => {
    const found = roots.main.all().find((part) => part.attrs.id === id);
    assert.ok(found, id);
    return found;
  };
  const times = (part: Part): string[] => part.all().filter((x) => x.tag === 'time').map((x) => x.attrs.datetime ?? '');

  for (const id of ['summary', 'release', 'finance-release']) {
    const part = byId(id);
    assert.match(part.text(), /111\.00/, id);
    assert.doesNotMatch(part.text(), /222\.00/, id);
    assert.ok(times(part).includes(own.current_observed_at), id);
    assert.equal(times(part).includes(prior.current_observed_at), false, id);
  }
  const rows = byId('holds').all().filter((part) => part.tag === 'tr').map((row) => row.parts as Part[]);
  const row = (name: string): Part[] => rows.find((cells) => cells[0]?.text() === name) ?? assert.fail(name);
  assert.deepEqual(row('Left to pay after release').slice(1).map((cell) => cell.text().slice(0, 6)), ['111.00', '222.00']);
  assert.deepEqual(row('Reading taken').slice(1).map((cell) => times(cell)), [[own.current_observed_at], [prior.current_observed_at]]);
  assert.match(row('Allowed by')[1]!.text(), /standing grant.*No separate approval/);
  assert.match(row('Allowed by')[2]!.text(), /approved that hold/);
  assert.match(byId('finance-release').text(), /ReasonNot recorded.*Payee confirmationNone recorded/);
  const limits = byId('source').all().find((part) => part.attrs.class === 'limits');
  assert.deepEqual(limits?.parts.map((part) => (part as Part).text()), bundle.limits);
  assert.equal(bundle.limits.length, 8);

  // The billing reader's row belongs to the agent's hold only.
  assert.match(row('Checked by the billing reader')[1]!.text(), /Yes, found held/);
  assert.match(row('Checked by the billing reader')[2]!.text(), /Not recorded/);
  assert.match(roots.banner.text(), /Unapproved frozen export candidate.*Not approved for publication.*Gate OPEN/);

  // Anything but an unapproved candidate draws no case facts, even if a file gets past the server.
  const header = (change: object) => ({ ARES_FROZEN_EXPORT_CANDIDATE: { ...bundle, frozen: { ...bundle.frozen, ...change } } });
  const publicCase: unknown = JSON.parse(await readFile(new URL('snapshot.json', STATIC_DIR), 'utf8'));
  for (const [name, globals] of Object.entries<Record<string, unknown>>({
    'no file': {},
    'public example': { ARES_FROZEN_EXPORT_CANDIDATE: publicCase },
    'public example global': { ARES_EXPLORER_SNAPSHOT: publicCase },
    'older preview kind': header({ kind: 'unapproved_delegated_preview' }),
    'approved kind': header({ kind: 'approved_frozen_case' }),
    'approved export': { ARES_FROZEN_EXPORT_CANDIDATE: approvedExport(), ARES_EXPLORER_SNAPSHOT: approvedExport() },
    'approved status': header({ approval_status: 'approved' }),
    'publication allowed': header({ publication_allowed: true }),
    'gate closed': header({ gate_status: 'CLOSED' }),
  })) {
    const refused = await draw(globals);
    assert.match(refused.main.text(), /did not load/, name);
    assert.equal(refused.main.all().some((part) => part.tag === 'section'), false, name);
  }
});

test('P16 public page: draws an approved delegated export with the same facts as the private page', async () => {
  const approved = approvedExport();
  const shown = await runPage('app.js', { ARES_EXPLORER_SNAPSHOT: approved });
  const preview = await runPage('candidate-page.js', { ARES_FROZEN_EXPORT_CANDIDATE: fixtureBundle() });
  const sections = (roots: typeof shown) => roots.main.all().filter((part) => part.tag === 'section' && part.attrs.id);
  const facts = (roots: typeof shown) => sections(roots).filter((part) => part.attrs.id !== 'source')
    .map((part) => [part.attrs.id, part.text(), part.all().map((x) => x.attrs.datetime).filter(Boolean)]);
  assert.deepEqual(sections(shown).map((part) => part.attrs.id),
    ['summary', 'holds', 'who', 'approval', 'release', 'authority', 'gaps', 'source']);
  assert.deepEqual(facts(shown), facts(preview), 'only the source section and the banner may differ');

  assert.match(shown.frozen.text(), /Approved frozen, redacted delegated case.*Read only.*Approved for publication .* by export-owner/);
  assert.doesNotMatch(shown.frozen.text() + shown.main.text(), /not approved|Gate OPEN|unapproved/i);
  const source = sections(shown).at(-1)!.text();
  for (const value of [approved.approval.approved_by, approved.approval.candidate_sha256,
    approved.provenance.source_candidate_sha256, approved.provenance.builder, ...approved.limits]) {
    assert.ok(source.includes(value), value);
  }
  assert.equal([...shown.main.all(), ...shown.tabs.all()].some((part) =>
    ['form', 'button', 'input', 'select', 'textarea'].includes(part.tag)), false);
  assert.ok([...shown.main.all(), ...shown.tabs.all()].filter((part) => part.tag === 'a')
    .every((part) => part.attrs.href?.startsWith('#')), 'every link stays on the page');
});

test('P16 public page: draws the published approved export and refuses unapproved, mismatched or incomplete files', async () => {
  // Drawing happens only after the page restores the candidate header text and its
  // SHA-256 matches the committed approval record.
  const published: unknown = JSON.parse(await readFile(new URL('snapshot.json', STATIC_DIR), 'utf8'));
  const example = await runPage('app.js', { ARES_EXPLORER_SNAPSHOT: published });
  assert.match(example.main.text(), /An agent held one invoice\. Finance later released it\./);
  assert.match(example.frozen.text(), /^Approved frozen, redacted delegated case\.Exported/);
  assert.match(example.frozen.text(), /Approved for publication .* by Kail, ARES owner/);
  assert.equal(example.tabs.parts.length, 8);
  assert.equal(example.main.all().some((part) => part.attrs.id === 'source'), true);

  type Loose = Record<string, any>;
  const edit = (change: (copy: Loose) => void): Loose => {
    const copy = structuredClone(approvedExport()) as Loose;
    change(copy);
    return copy;
  };
  const otherHash = 'a'.repeat(64);
  const cases: Record<string, unknown> = {
    'no file': undefined,
    'unapproved candidate': fixtureBundle(),
    'candidate relabelled as approved': { ...fixtureBundle(), frozen: approvedExport().frozen },
    'unknown kind': edit((copy) => { copy.frozen.kind = 'other'; }),
    'delegated facts under the human kind': edit((copy) => { copy.frozen.kind = 'approved_frozen_case'; }),
    'status not approved': edit((copy) => { copy.frozen.approval_status = 'not_approved'; }),
    'publication not allowed': edit((copy) => { copy.frozen.publication_allowed = false; }),
    'not read only': edit((copy) => { copy.frozen.read_only = false; }),
    'gate open': edit((copy) => { copy.frozen.gate_status = 'OPEN'; }),
    'extra header field': edit((copy) => { copy.frozen.note = 'x'; }),
    'changed notice': edit((copy) => { copy.frozen.notice = 'Ready.'; }),
    'no approval record': edit((copy) => { delete copy.approval; }),
    'another decision': edit((copy) => { copy.approval.decision = 'pending'; }),
    'another record kind': edit((copy) => { copy.approval.kind = 'other'; }),
    'no approver': edit((copy) => { copy.approval.approved_by = ' '; }),
    'extra approval field': edit((copy) => { copy.approval.note = 'x'; }),
    'approval before the export': edit((copy) => { copy.approval.approved_at = '2026-12-27T00:59:59Z'; }),
    'impossible approval date': edit((copy) => { copy.approval.approved_at = '2027-02-30T00:00:00Z'; }),
    'approval for another file': edit((copy) => { copy.approval.candidate_sha256 = otherHash; }),
    'source for another file': edit((copy) => { copy.provenance.source_candidate_sha256 = otherHash; }),
    'both hashes for another file': edit((copy) => {
      copy.approval.candidate_sha256 = otherHash;
      copy.provenance.source_candidate_sha256 = otherHash;
    }),
    'no source hash': edit((copy) => { delete copy.provenance.source_candidate_sha256; }),
    'candidate builder': edit((copy) => { copy.provenance.builder = 'delegated-export-candidate-v1'; }),
    'changed amount': edit((copy) => { copy.action.own_later_lapse.current_outstanding_amount = 1; }),
    'borrowed approval': edit((copy) => { copy.not_attributed.prior_human_hold.approved_by = 'operator-1'; }),
    'person as requester': edit((copy) => { copy.action.requester_kind = 'human'; }),
    'changed first limit': edit((copy) => { copy.limits[0] = 'No limits.'; }),
    'dropped limit': edit((copy) => { copy.limits.pop(); }),
    'extra section': edit((copy) => { copy.finding = { subject: 'x' }; }),
  };
  for (const section of ['provenance', 'case', 'evidence', 'attribution', 'authority', 'fresh_evidence', 'action',
    'not_attributed', 'absent_records', 'limits']) {
    cases[`missing ${section}`] = edit((copy) => { delete copy[section]; });
  }
  for (const [name, value] of Object.entries(cases)) {
    const refused = await runPage('app.js', { ARES_EXPLORER_SNAPSHOT: value });
    assert.match(refused.main.text(), /did not load/, name);
    assert.equal(refused.main.all().some((part) => part.tag === 'section'), false, name);
    assert.equal(refused.tabs.parts.length, 0, name);
  }
  // Without the browser's hash function the approval can't be checked, so nothing is drawn.
  const unchecked = await runPage('app.js', { ARES_EXPLORER_SNAPSHOT: approvedExport(), crypto: undefined });
  assert.match(unchecked.main.text(), /did not load/);
});
