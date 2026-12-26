import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  ActionView, StandingGrant,
  type ActionRequestInput, type ApprovalEvidence, type EnableGrantChange,
  type ReviseGrantChange, type RevokeGrantChange,
} from '../../packages/contracts/p08.js';
import {
  ActionStateView, CaseHandoffNextCheck, CaseHandoffNextChecksRead, CaseStateView,
  ChatMessageView, ConversationRead, DraftView, FindingsRead,
  FindingsReadV1, FindingView, GrantHistoryRead, HandoffOpenCase, HandoffV1View, HandoffView,
  HandoffsRead, HandoffsReadV1, PrecedentHistoryRead,
  PrecedentMatchView, PrecedentPreview, PrecedentView, PrecedentsRead, TakeoverView,
  type DraftInput, type FindingInput, type HandoffBrief, type HandoffInput, type PrecedentCheckInput,
  type PrecedentInput, type PrecedentPreviewInput, type PrecedentRevisionInput,
  type PrecedentRevokeInput, type TakeoverInput,
} from '../../packages/contracts/p10.js';
import type {
  CaseRead, CaseSnapshot, Observation, SourceRecord,
} from '../../packages/contracts/v1.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import { Rejection } from '../../packages/core/store.js';
import { Intervene } from '../../packages/p10/intervene.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import {
  ERP_TOKENS, STAFF, ErpFixture, baseConfig, credentialSource, makeErpDocuments,
  staffConfig, type ErpDoc,
} from '../p03/fixture.js';

const COMPANY = 'Copperline Org A';
const TIME_ZONE = 'America/New_York';
const EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
];
const VALID_FROM = '2026-12-22T04:00:00.000Z';
const VALID_UNTIL = '2026-12-22T06:00:00.000Z';

type Client = ReturnType<typeof manualApi>;

function record(invoiceName: string, suffix = '', amount = 120000): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceName },
    native_id: `ticket-${invoiceName}${suffix}`,
    source_revision: 1,
    occurred_at: '2026-12-22T04:30:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: amount, currency: 'USD' },
  };
}

function configA(erpBaseUrl: string) {
  return baseConfig({
    labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
    erpBaseUrl, siteId: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
    staff: [
      staffConfig({
        staff: STAFF.supportA, role: 'support',
        zammad_user_id: 11, zammad_login: 'fixture-support',
      }),
      staffConfig({
        staff: STAFF.financeA, role: 'finance',
        erp_account: { site_id: 'org-a', erp_user_id: 'fixture-finance' },
      }),
      staffConfig({
        staff: STAFF.billingA, role: 'billing',
        erp_account: { site_id: 'org-a', erp_user_id: 'fixture-billing-reader' },
      }),
    ],
  });
}

function credentials() {
  return credentialSource(new Map(), new Map([
    [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
    [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
  ]));
}

function wideDocuments(): ErpDoc[] {
  const docs = makeErpDocuments(COMPANY, 'workflow_state');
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

function makeErp(): ErpFixture {
  return new ErpFixture({
    siteName: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
    stateField: 'workflow_state', holdField: 'on_hold',
    eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
    action: 'Approve Hold', releaseAction: 'Release Hold',
    allowedRole: 'Accounts Manager', allowSelfApproval: false,
    financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
    billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
    documents: wideDocuments(),
  });
}

function revisionOf(erp: ErpFixture, name: string): string {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return naiveLocalToUtc(doc.modified, TIME_ZONE);
}

function approvalFor(erp: ErpFixture, name: string): ApprovalEvidence {
  const doc = erp.docs.get(name);
  if (!doc) throw new Error(`fixture document missing: ${name}`);
  return {
    org_id: 'org-a', invoice_name: name, invoice_class: 'supplier_invoice',
    invoice_revision: revisionOf(erp, name), approval_ref: `approval-${name}`,
    approved_payee: 'Changed Payee LLC', approved_bill_no: doc.bill_no ?? `SUP-${name}`,
    source_health: 'healthy', protected_label: false, owner_ambiguous: false,
    recorded_at: '2026-12-22T04:50:00.000000Z',
  };
}

function approvalSource(erp: ErpFixture): ApprovalSource {
  const names = [
    'PI-DUP-0001', 'PI-DUP-0002',
    'PI-WIDE-0001', 'PI-WIDE-0002', 'PI-WIDE-0003', 'PI-WIDE-0004',
    'PI-WIDE-0005', 'PI-WIDE-0006', 'PI-WIDE-0007', 'PI-WIDE-0008',
    'PI-AGENT-0001', 'PI-AGENT-0002', 'PI-AGENT-0003', 'PI-AGENT-0004',
  ];
  const map = new Map(names.map((name) => [`org-a:${name}`, approvalFor(erp, name)]));
  return { read: ({ org_id, invoice_name }) => map.get(`${org_id}:${invoice_name}`) ?? null };
}

function clock(start = '2026-12-22T05:00:00.000Z') {
  let next = Date.parse(start);
  return {
    now: () => new Date(next++).toISOString(),
    advanceTo(iso: string) { next = Date.parse(iso); },
  };
}

function grantInput(
  requestId: string, targetRef: string, overrides: Partial<EnableGrantChange> = {},
): EnableGrantChange {
  return {
    v: '1.0', request_id: requestId, kind: 'enable_grant', expected_revision: 0,
    grant_id: 'grant-base', action: 'bill.hold', org_id: 'org-a',
    invoice_class: 'supplier_invoice', allowed_targets: [targetRef],
    exclusions: [...EXCLUSIONS],
    evidence_condition: 'approval_payee_mismatch_at_current_revision',
    limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
    allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
    valid_from: VALID_FROM, valid_until: VALID_UNTIL,
    reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
    expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
    ...overrides,
  };
}

function reviseInput(
  requestId: string, grant: StandingGrant, overrides: Partial<ReviseGrantChange> = {},
): ReviseGrantChange {
  return {
    v: '1.0', request_id: requestId, kind: 'revise_grant',
    expected_revision: grant.revision, grant_id: grant.grant_id,
    action: grant.action, org_id: grant.org_id, invoice_class: grant.invoice_class,
    allowed_targets: [...grant.allowed_targets], exclusions: [...grant.exclusions],
    evidence_condition: grant.evidence_condition, limit: { ...grant.limit },
    allowed_impact: grant.allowed_impact, valid_from: grant.valid_from, valid_until: grant.valid_until,
    reversal: grant.reversal, expiry_behavior: grant.expiry_behavior,
    ...overrides,
  };
}

function revokeInput(requestId: string, expectedRevision: number, reason: string): RevokeGrantChange {
  return {
    v: '1.0', request_id: requestId, kind: 'revoke_grant',
    expected_revision: expectedRevision, grant_id: 'grant-revision', reason,
  };
}

function holdInput(
  erp: ErpFixture, requestId: string, caseId: string, expectedCaseRevision: number,
  targetName: string, overrides: Partial<ActionRequestInput> = {},
): ActionRequestInput {
  return {
    v: '1.0', request_id: requestId, expected_case_revision: expectedCaseRevision,
    capability: 'bill.hold', target_ref: `org-a:ap:${targetName}`,
    peer_ref: 'org-a:ap:PI-LEGIT-0001',
    expected_target_revision: revisionOf(erp, targetName),
    purpose: 'Approval and payee evidence differ from the current invoice record.',
    expected_effect: 'Exclude only this invoice from the next eligible payment run.',
    impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
    undo: 'Finance review and release under its own authorized identity.',
    no_reply: 'Do not broaden the hold or change any other invoice.',
    recheck_at: '2026-12-22T05:30:00.000Z',
    ...overrides,
  };
}

function batchInput(
  erp: ErpFixture, requestId: string, caseId: string, expectedCaseRevision: number,
  names: string[],
): ActionRequestInput {
  return {
    v: '1.0', request_id: requestId, expected_case_revision: expectedCaseRevision,
    capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
    target_names: names,
    target_revisions: names.map((name) => ({
      invoice_name: name, expected_revision: revisionOf(erp, name),
    })),
    peer_ref: 'org-a:ap:PI-LEGIT-0001',
    expected_target_revision: revisionOf(erp, names[0]!),
    purpose: 'The same changed payee approval appears on a second invoice from this supplier.',
    expected_effect: `Exclude ${names.join(' and ')} from the next eligible payment run.`,
    impact: 'Two supplier payments may be delayed while Finance reviews the wider scope.',
    undo: 'Finance review and release under its own authorized identity.',
    no_reply: 'Silence leaves the wider request pending and does not authorize any hold.',
    recheck_at: '2026-12-22T05:40:00.000Z',
  };
}

async function call<T>(
  client: Client, options: Parameters<Client['inject']>[0], status: number,
): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

async function refuse(
  client: Client, options: Parameters<Client['inject']>[0], status: number, error: string,
): Promise<void> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  assert.deepEqual(response.json(), { error });
}

test('P10 backend: intervene, save context, findings, chat, drafts, handoff, stale and sustained', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP09(pool);
    await migrateP10(pool);
    await migrateP10(pool);
    const migrated = await pool.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(migrated.rows.map((row) => row.version), [1, 2, 12, 13, 14, 15, 16, 17, 20, 21, 22, 23]);
    await pool.query(`INSERT INTO memberships VALUES ('copperline','operator2','operator')`);

    const erp = makeErp();
    await erp.start();
    const approvals = approvalSource(erp);
    const time = clock();
    let beforeDispatchHook: ((view: ActionView) => void | Promise<void>) | undefined;
    let afterNativeCallHook: ((view: ActionView) => void | Promise<void>) | undefined;
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentials(), approvals,
      now: time.now,
      beforeDispatch: async (view) => { if (beforeDispatchHook) await beforeDispatchHook(view); },
      afterNativeCall: async (view) => { if (afterNativeCallHook) await afterNativeCallHook(view); },
    });
    const intervene = new Intervene({ pool, now: time.now });
    let freshNow = time.now();
    const freshnessService = new Intervene({ pool, now: () => freshNow });

    const clientFor = (actor: Parameters<typeof manualApi>[1], service = intervene) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions,
        undefined, undefined, undefined, undefined, service);
    const analyst = clientFor(operator);
    const owner = clientFor({ labId: 'copperline', principalId: 'admin' });
    const reader = clientFor(viewer);
    const outsider = clientFor({ labId: 'other-lab', principalId: 'outsider' });
    const nobody = clientFor({ labId: 'copperline', principalId: 'nobody' });
    const operator2 = clientFor({ labId: 'copperline', principalId: 'operator2' });
    const fresh = clientFor(operator, freshnessService);
    const serviceLess = manualApi(store, operator);

    const openCase = async (
      invoiceName: string, requestId: string, suffix = '',
    ): Promise<{ snapshot: CaseSnapshot; ref: string }> => {
      const observation = await store.ingest(connector, record(invoiceName, suffix));
      const snapshot = await call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
      return { snapshot, ref: observation.ref };
    };
    const enableGrant = async (
      requestId: string, grantId: string, targetName: string,
      overrides: Partial<EnableGrantChange> = {},
    ): Promise<StandingGrant> => {
      const grant = await call<StandingGrant>(owner, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: grantInput(requestId, `org-a:ap:${targetName}`, { grant_id: grantId, ...overrides }),
      }, 200);
      assert.ok(Value.Check(StandingGrant, grant));
      return grant;
    };
    const readCase = (client: Client, caseId: string) =>
      call<CaseRead>(client, `/api/v1/cases/${caseId}`, 200);

    const caseT = await openCase('PI-DUP-0001', 'p10-open-takeover');

    await t.test('roles: viewer is read-only, operator writes context, owner gates widening', async () => {
      for (const url of [
        `/api/v1/cases/${caseT.snapshot.case_id}/state`, '/api/v1/precedents', '/api/v1/handoffs',
        '/api/v1/drafts', `/api/v1/cases/${caseT.snapshot.case_id}/findings`,
      ]) {
        assert.equal((await serviceLess.inject(url)).statusCode, 503, url);
        assert.equal((await nobody.inject(url)).statusCode, 403, url);
      }
      assert.deepEqual(await call<PrecedentsRead>(outsider, '/api/v1/precedents', 200),
        { v: '1.0', lab_id: 'other-lab', precedents: [] });
      await refuse(outsider, `/api/v1/cases/${caseT.snapshot.case_id}/state`, 404, 'case_not_found');

      const state = await call<CaseStateView>(
        reader, `/api/v1/cases/${caseT.snapshot.case_id}/state`, 200);
      assert.ok(Value.Check(CaseStateView, state));
      assert.equal(state.case_status, 'open');
      assert.equal(state.case_revision, 0);
      assert.equal(state.stale_after_seconds, 900);
      assert.equal(state.incident.sustained_after_seconds, 3600);
      assert.deepEqual(state.waiting_action_ids, []);
      assert.equal(state.local_pause, null);
      assert.equal(state.global_pause, null);
      assert.equal(state.worker_waiting_on_decision, false);
      assert.equal(state.defender_down, false);
      assert.equal(state.defender_connection, 'manual');

      assert.ok(Value.Check(PrecedentsRead, await call<PrecedentsRead>(reader, '/api/v1/precedents', 200)));
      assert.ok(Value.Check(HandoffsRead, await call<HandoffsRead>(reader, '/api/v1/handoffs', 200)));
      assert.ok(Value.Check(FindingsRead, await call<FindingsRead>(
        reader, `/api/v1/cases/${caseT.snapshot.case_id}/findings`, 200)));
      const readerConversation = await call<ConversationRead>(
        reader, `/api/v1/conversations?case_id=${caseT.snapshot.case_id}`, 200);
      assert.ok(Value.Check(ConversationRead, readerConversation));
      assert.equal(readerConversation.scope_change_is_explicit, true);

      const takeoverPayload: TakeoverInput = {
        v: '1.0', request_id: 'viewer-takeover', expected_revision: 0,
        kind: 'takeover', reason: 'Viewer cannot take over a case.',
      };
      await refuse(reader, {
        method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/takeover`,
        payload: takeoverPayload,
      }, 403, 'membership_required');
      await refuse(reader, {
        method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/findings`,
        payload: {
          v: '1.0', request_id: 'viewer-finding', subject: 'No', observed_behavior: 'No', severity: 'low',
          why: 'No', contrary_evidence: [], uncertainty: 'No', evidence_refs: [caseT.ref],
        },
      }, 403, 'membership_required');
      await refuse(reader, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: { v: '1.0', request_id: 'viewer-chat', case_id: caseT.snapshot.case_id, body: 'No.' },
      }, 403, 'membership_required');
      await refuse(reader, {
        method: 'POST', url: '/api/v1/drafts',
        payload: {
          v: '1.0', request_id: 'viewer-draft', case_id: caseT.snapshot.case_id,
          object_kind: 'chat', object_ref: caseT.snapshot.case_id, expected_draft_revision: 0,
          base_revision: 0, body: { text: 'No.' },
        },
      }, 403, 'membership_required');
      await refuse(reader, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: { v: '1.0', request_id: 'viewer-handoff', receiver_principal_id: 'operator2', notes: 'No.' },
      }, 403, 'membership_required');
      await refuse(reader, {
        method: 'POST', url: '/api/v1/precedents',
        payload: {
          v: '1.0', request_id: 'viewer-precedent', instruction: 'No.', org_id: 'org-a',
          identities: ['vendor:changed-payee'], operation: 'bill.hold', exception: 'No.',
          valid_from: VALID_FROM, valid_until: VALID_UNTIL, affected_cases: [],
        },
      }, 403, 'membership_required');
      const readerPreview = await call<PrecedentPreview>(reader, {
        method: 'POST', url: '/api/v1/precedents/previews',
        payload: {
          v: '1.0', instruction: 'Read-only preview of a possible context rule.',
          org_id: 'org-a', identities: ['vendor:changed-payee'], operation: 'bill.hold',
          exception: 'No expectation is saved by a preview.',
          valid_from: VALID_FROM, valid_until: VALID_UNTIL, affected_cases: [],
        } satisfies PrecedentPreviewInput,
      }, 200);
      assert.ok(Value.Check(PrecedentPreview, readerPreview));
      assert.equal(readerPreview.expectation_grants_rights, false);
      assert.equal(readerPreview.authority_effect.grants_rights, false);
      assert.equal((await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM p08_pauses WHERE lab_id='copperline'`)).rows[0]?.n, 0);

      await refuse(analyst, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: grantInput('operator-enable', 'org-a:ap:PI-DUP-0001', { grant_id: 'grant-takeover' }),
      }, 403, 'owner_required');
    });

    await t.test('takeover stops the next autonomous write and records who and when', async () => {
      const grant = await enableGrant('p10-grant-takeover', 'grant-takeover', 'PI-DUP-0001');
      assert.equal(grant.revision, 1);
      assert.equal(grant.grant_owner, 'admin');

      let takeoverView: TakeoverView | undefined;
      beforeDispatchHook = async () => {
        const current = await readCase(operator2, caseT.snapshot.case_id);
        assert.equal(current.case.owner, 'analyst');
        assert.equal(current.case.revision, 0);
        takeoverView = await call<TakeoverView>(operator2, {
          method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/takeover`,
          payload: {
            v: '1.0', request_id: 'p10-takeover-1', expected_revision: 0,
            kind: 'takeover', reason: 'Taking over while the automated hold is queued.',
          } satisfies TakeoverInput,
        }, 200);
      };
      const before = erp.applyAttempts;
      let blocked: ActionView;
      try {
        blocked = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/requests`,
          payload: holdInput(erp, 'p10-takeover-hold', caseT.snapshot.case_id, 0, 'PI-DUP-0001'),
        }, 200);
      } finally {
        beforeDispatchHook = undefined;
      }
      assert.ok(takeoverView);
      assert.ok(Value.Check(TakeoverView, takeoverView));
      assert.equal(takeoverView.case.owner, 'operator2');
      assert.equal(takeoverView.case.revision, 1);
      assert.equal(takeoverView.case.status, 'open');
      assert.equal(takeoverView.pause.scope, 'case');
      assert.equal(takeoverView.pause.case_id, caseT.snapshot.case_id);
      assert.equal(takeoverView.pause.paused_by, 'operator2');
      assert.equal(takeoverView.pause.paused_at, takeoverView.takeover.recorded_at);
      assert.equal(takeoverView.takeover.case_id, caseT.snapshot.case_id);
      assert.equal(takeoverView.takeover.taken_over_by, 'operator2');
      assert.equal(takeoverView.takeover.previous_owner, 'analyst');
      assert.equal(takeoverView.takeover.case_revision, 1);
      assert.equal(takeoverView.takeover.reason, 'Taking over while the automated hold is queued.');
      assert.match(takeoverView.takeover.takeover_id, /^to-/);

      assert.ok(Value.Check(ActionView, blocked));
      assert.equal(blocked.status, 'refused');
      assert.equal(blocked.reason, 'case_paused');
      assert.equal(blocked.refused?.code, 'case_paused');
      assert.equal(blocked.interruption?.kind, 'case_paused');
      assert.equal(blocked.interruption?.phase, 'before_dispatch');
      assert.equal(blocked.interruption?.in_flight, false);
      assert.equal(blocked.interruption?.outcome, 'blocked');
      assert.equal(erp.applyAttempts, before);
      assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 0);

      const afterTakeover = await readCase(reader, caseT.snapshot.case_id);
      assert.equal(afterTakeover.case.owner, 'operator2');
      assert.equal(afterTakeover.case.revision, 1);
      assert.equal(afterTakeover.changes.length, 2);
      assert.equal(afterTakeover.changes[1]?.principal_id, 'operator2');
      assert.equal(afterTakeover.changes[1]?.revision, 1);
      assert.equal(afterTakeover.changes[1]?.recorded_at, takeoverView.takeover.recorded_at);
      const changeInput = afterTakeover.changes[1]?.change.input as Partial<TakeoverInput>;
      assert.equal(changeInput.kind, 'takeover');
      assert.equal(changeInput.request_id, 'p10-takeover-1');

      // Same request and content returns the prior result; different content conflicts.
      const replay = await call<TakeoverView>(operator2, {
        method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/takeover`,
        payload: {
          v: '1.0', request_id: 'p10-takeover-1', expected_revision: 0,
          kind: 'takeover', reason: 'Taking over while the automated hold is queued.',
        },
      }, 200);
      assert.deepEqual(replay, takeoverView);
      await refuse(operator2, {
        method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/takeover`,
        payload: {
          v: '1.0', request_id: 'p10-takeover-1', expected_revision: 0,
          kind: 'takeover', reason: 'Different reason under the same request id.',
        },
      }, 409, 'request_conflict');
      const stale = await operator2.inject({
        method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/takeover`,
        payload: {
          v: '1.0', request_id: 'p10-takeover-stale', expected_revision: 0,
          kind: 'takeover', reason: 'Stale revision takeover.',
        },
      });
      assert.equal(stale.statusCode, 409);
      const staleBody = stale.json<{ error: string; current: CaseSnapshot }>();
      assert.equal(staleBody.error, 'case_revision_conflict');
      assert.equal(staleBody.current.owner, 'operator2');
      assert.equal(staleBody.current.revision, 1);

      await assert.rejects(pool.query(
        `UPDATE p10_takeovers SET result='{}'::jsonb WHERE lab_id='copperline'`), /immutable/);
      await assert.rejects(pool.query(
        `DELETE FROM p10_takeovers WHERE lab_id='copperline'`), /immutable/);

      // A live worker on this case no longer continues: the next dispatch is refused before any native call.
      const callStart = erp.callLog.length;
      const second = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseT.snapshot.case_id}/requests`,
        payload: holdInput(erp, 'p10-after-takeover-hold', caseT.snapshot.case_id, 1, 'PI-DUP-0001'),
      }, 200);
      assert.equal(second.status, 'refused');
      assert.equal(second.reason, 'case_paused');
      assert.equal(erp.applyAttempts, before);
      assert.equal(erp.callLog.length, callStart);
      assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 0);

      const state = await call<CaseStateView>(
        reader, `/api/v1/cases/${caseT.snapshot.case_id}/state`, 200);
      assert.ok(Value.Check(CaseStateView, state));
      assert.equal(state.local_pause?.case_id, caseT.snapshot.case_id);
      assert.equal(state.local_pause?.paused_by, 'operator2');
      assert.equal(state.global_pause, null);
      assert.equal(state.worker_waiting_on_decision, false);
      assert.equal(state.defender_down, false);
    });

    await t.test('takeover during an in-flight native call never undoes it', async () => {
      const caseF = await openCase('PI-WIDE-0002', 'p10-open-flight');
      await enableGrant('p10-grant-flight', 'grant-flight', 'PI-WIDE-0002', {
        allowed_targets: ['org-a:ap:PI-WIDE-0002'],
      });
      const before = erp.applyAttempts;
      let flightTakeover: TakeoverView | undefined;
      afterNativeCallHook = async () => {
        const current = await readCase(operator2, caseF.snapshot.case_id);
        flightTakeover = await call<TakeoverView>(operator2, {
          method: 'POST', url: `/api/v1/cases/${caseF.snapshot.case_id}/takeover`,
          payload: {
            v: '1.0', request_id: 'p10-flight-takeover', expected_revision: current.case.revision,
            kind: 'takeover', reason: 'Taking over after the native call was already sent.',
          } satisfies TakeoverInput,
        }, 200);
      };
      let executed: ActionView;
      try {
        executed = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseF.snapshot.case_id}/requests`,
          payload: holdInput(erp, 'p10-flight-hold', caseF.snapshot.case_id, 0, 'PI-WIDE-0002'),
        }, 200);
      } finally {
        afterNativeCallHook = undefined;
      }
      assert.ok(flightTakeover);
      assert.ok(Value.Check(TakeoverView, flightTakeover));
      assert.equal(flightTakeover.case.owner, 'operator2');
      assert.equal(flightTakeover.case.revision, 1);

      assert.ok(Value.Check(ActionView, executed));
      assert.equal(executed.status, 'executed', JSON.stringify(executed));
      assert.equal(executed.targets[0]?.outcome, 'held');
      assert.equal(executed.targets[0]?.after?.on_hold, true);
      assert.equal(executed.interruption?.kind, 'case_paused');
      assert.equal(executed.interruption?.phase, 'after_call_in_flight');
      assert.equal(executed.interruption?.in_flight, true);
      assert.equal(executed.interruption?.reconciled_from_readback, true);
      assert.match(executed.interruption?.detail ?? '', /No recall was claimed/);
      assert.equal(erp.applyAttempts, before + 1);
      assert.equal(erp.docs.get('PI-WIDE-0002')?.on_hold, 1);
      assert.equal((await readCase(reader, caseF.snapshot.case_id)).case.owner, 'operator2');

      const actionState = await call<ActionStateView>(
        reader, `/api/v1/actions/${executed.action_id}/state`, 200);
      assert.ok(Value.Check(ActionStateView, actionState));
      assert.equal(actionState.action_status, 'executed');
      assert.equal(actionState.local_pause?.case_id, caseF.snapshot.case_id);
      assert.equal(actionState.global_pause, null);
    });

    const caseG = await openCase('PI-WIDE-0004', 'p10-open-context');

    await t.test('grant revision: immutable history, narrowing at dispatch, owner-only widening, operator revoke', async () => {
      const created = await enableGrant('p10-grant-revision', 'grant-revision', 'PI-WIDE-0004');
      assert.equal(created.revision, 1);
      const history1 = await call<GrantHistoryRead>(
        reader, '/api/v1/grants/grant-revision/revisions', 200);
      assert.ok(Value.Check(GrantHistoryRead, history1));
      assert.equal(history1.revisions.length, 1);
      assert.equal(history1.revisions[0]?.change_kind, 'created');
      assert.equal(history1.revisions[0]?.author, 'admin');
      assert.equal(history1.revisions[0]?.grant.revision, 1);

      // Operator cannot widen or move the grant sideways.
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: reviseInput('p10-revise-widen-operator', created, {
          limit: { max_targets: 1, max_amount: 6000, currency: 'USD' },
        }),
      }, 403, 'owner_required');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: reviseInput('p10-revise-lateral-operator', created, {
          valid_until: '2026-12-22T07:00:00.000Z',
        }),
      }, 403, 'owner_required');
      assert.equal((await call<StandingGrant[]>(
        reader, '/api/v1/authority', 200) as unknown as { grants: StandingGrant[] }).grants
        .find((item) => item.grant_id === 'grant-revision')?.revision, 1);

      // An operator may narrow: adding an exclusion is a strict narrowing.
      const narrowed = await call<StandingGrant>(analyst, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: reviseInput('p10-revise-narrow-operator', created, {
          exclusions: [...EXCLUSIONS, 'release_by_peer'],
        }),
      }, 200);
      assert.ok(Value.Check(StandingGrant, narrowed));
      assert.equal(narrowed.revision, 2);
      assert.equal(narrowed.grant_owner, 'admin');
      assert.ok(narrowed.exclusions.includes('release_by_peer'));
      assert.equal(narrowed.limit.max_amount, 5000);

      // A pending request whose candidate revision was 2 now sees rev 3 (limit lowered to 100).
      let revisedAtDispatch: StandingGrant | undefined;
      beforeDispatchHook = async () => {
        revisedAtDispatch = await call<StandingGrant>(analyst, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: reviseInput('p10-revise-limit-down', narrowed, {
            limit: { max_targets: 1, max_amount: 100, currency: 'USD' },
          }),
        }, 200);
      };
      const appliesBefore = erp.applyAttempts;
      let limited: ActionView;
      try {
        limited = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/requests`,
          payload: holdInput(erp, 'p10-narrow-dispatch-hold', caseG.snapshot.case_id, 0, 'PI-WIDE-0004'),
        }, 200);
      } finally {
        beforeDispatchHook = undefined;
      }
      assert.equal(revisedAtDispatch?.revision, 3);
      assert.ok(Value.Check(ActionView, limited));
      assert.equal(limited.status, 'refused');
      assert.equal(limited.reason, 'grant_limit_exceeded');
      assert.equal(limited.refused?.code, 'grant_limit_exceeded');
      assert.equal(erp.applyAttempts, appliesBefore);
      assert.equal(erp.docs.get('PI-WIDE-0004')?.on_hold, 0);

      // Owner widening succeeds, and a pending request does not inherit the wider revision.
      const widened = await call<StandingGrant>(owner, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: reviseInput('p10-revise-widen-owner', revisedAtDispatch!, {
          limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
        }),
      }, 200);
      assert.equal(widened.revision, 4);
      assert.equal(widened.limit.max_amount, 5000);

      let widenedAtDispatch: StandingGrant | undefined;
      beforeDispatchHook = async () => {
        widenedAtDispatch = await call<StandingGrant>(owner, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: reviseInput('p10-revise-widen-again', widened, {
            limit: { max_targets: 1, max_amount: 6000, currency: 'USD' },
          }),
        }, 200);
      };
      let stalePending: ActionView;
      try {
        stalePending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/requests`,
          payload: holdInput(erp, 'p10-widen-dispatch-hold', caseG.snapshot.case_id, 0, 'PI-WIDE-0004'),
        }, 200);
      } finally {
        beforeDispatchHook = undefined;
      }
      assert.equal(widenedAtDispatch?.revision, 5);
      assert.equal(stalePending.status, 'refused');
      assert.equal(stalePending.reason, 'grant_stale');
      assert.equal(erp.applyAttempts, appliesBefore);
      assert.equal(erp.docs.get('PI-WIDE-0004')?.on_hold, 0);

      // Revoking stays operator-allowed; a later request is refused for the revoked grant.
      const revoked = await call<StandingGrant>(analyst, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: revokeInput('p10-revoke-revision', 5, 'Analyst revoked the revised grant.'),
      }, 200);
      assert.equal(revoked.revision, 6);
      assert.equal(revoked.status, 'revoked');
      assert.equal(revoked.revoked?.by, 'analyst');
      const revokedPending = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/requests`,
        payload: holdInput(erp, 'p10-revoked-dispatch-hold', caseG.snapshot.case_id, 0, 'PI-WIDE-0004'),
      }, 200);
      assert.equal(revokedPending.status, 'refused');
      assert.equal(revokedPending.reason, 'grant_revoked');
      assert.equal(erp.applyAttempts, appliesBefore);
      assert.equal(erp.docs.get('PI-WIDE-0004')?.on_hold, 0);

      const history = await call<GrantHistoryRead>(
        reader, '/api/v1/grants/grant-revision/revisions', 200);
      assert.ok(Value.Check(GrantHistoryRead, history));
      assert.deepEqual(history.revisions.map((item) => item.revision), [1, 2, 3, 4, 5, 6]);
      assert.deepEqual(history.revisions.map((item) => item.change_kind),
        ['created', 'revised', 'revised', 'revised', 'revised', 'revoked']);
      assert.deepEqual(history.revisions.map((item) => item.author),
        ['admin', 'analyst', 'analyst', 'admin', 'admin', 'analyst']);
      assert.equal(history.revisions[0]?.grant.exclusions.length, EXCLUSIONS.length);
      assert.equal(history.revisions[1]?.grant.exclusions.length, EXCLUSIONS.length + 1);
      assert.equal(history.revisions[2]?.grant.limit.max_amount, 100);
      assert.equal(history.revisions[3]?.grant.limit.max_amount, 5000);
      assert.equal(history.revisions[4]?.grant.limit.max_amount, 6000);
      assert.equal(history.revisions[5]?.grant.status, 'revoked');
      assert.equal(history.revisions[5]?.grant.grant_owner, 'admin');
      await assert.rejects(pool.query(
        `UPDATE p10_grant_revisions SET grant_body='{}'::jsonb WHERE lab_id='copperline' AND grant_id='grant-revision'`),
      /immutable/);
      await assert.rejects(pool.query(
        `DELETE FROM p10_grant_revisions WHERE lab_id='copperline' AND grant_id='grant-revision'`),
      /immutable/);
    });

    let precedent1: PrecedentView | undefined;
    let precedent2: PrecedentView | undefined;
    await t.test('precedent: preview scope, expectation grants nothing, narrow restriction, recurrence, edit, history, revoke', async () => {
      const grant = await enableGrant('p10-grant-precedent', 'grant-precedent', 'PI-WIDE-0005');
      const identities = ['vendor:changed-payee'];
      const baseFields = {
        instruction: 'When the supplier payee changed at the current invoice revision, hold only that invoice.',
        org_id: 'org-a', identities, operation: 'bill.hold' as const,
        exception: 'Legitimate peer invoices stay payable and Finance still releases holds.',
        valid_from: VALID_FROM, valid_until: '2026-12-23T04:00:00.000Z',
        affected_cases: [caseG.snapshot.case_id],
      };
      const narrowRestriction = {
        grant_id: 'grant-precedent', max_amount: 1000,
        valid_until: '2026-12-22T05:45:00.000Z',
      };
      const previewInput: PrecedentPreviewInput = {
        v: '1.0', ...baseFields, restriction: narrowRestriction,
      };
      const preview = await call<PrecedentPreview>(reader, {
        method: 'POST', url: '/api/v1/precedents/previews', payload: previewInput,
      }, 200);
      assert.ok(Value.Check(PrecedentPreview, preview));
      assert.equal(preview.expectation_grants_rights, false);
      assert.equal(preview.authority_effect.kind, 'narrow_grant');
      assert.equal(preview.authority_effect.grant_id, 'grant-precedent');
      assert.equal(preview.authority_effect.from_revision, 1);
      assert.equal(preview.authority_effect.to_revision_preview, 2);
      assert.equal(preview.authority_effect.narrows_only, true);
      assert.equal(preview.authority_effect.grants_rights, false);
      assert.deepEqual(preview.authority_effect.targets_removed, []);
      assert.equal(preview.authority_effect.max_amount, 1000);
      assert.equal(preview.authority_effect.valid_from, VALID_FROM);
      assert.equal(preview.authority_effect.valid_until, '2026-12-22T05:45:00.000Z');
      assert.match(preview.authority_effect.summary, /max_amount 1000 USD/);
      assert.match(preview.authority_effect.summary, /window 2026-12-22T04:00:00\.000Z to 2026-12-22T05:45:00\.000Z/);
      assert.doesNotMatch(preview.authority_effect.summary, /Narrowing only/i);
      assert.equal(preview.matching_cases.length, 1);
      assert.equal(preview.matching_cases[0]?.case_id, caseG.snapshot.case_id);
      assert.equal(preview.matching_cases[0]?.native_invoice_id, 'PI-WIDE-0004');
      assert.equal(preview.matching_cases[0]?.owner, 'analyst');
      assert.equal(preview.matching_cases[0]?.org_id, 'org-a');

      const expectOnlyPreview = await call<PrecedentPreview>(reader, {
        method: 'POST', url: '/api/v1/precedents/previews',
        payload: { v: '1.0', ...baseFields } satisfies PrecedentPreviewInput,
      }, 200);
      assert.equal(expectOnlyPreview.authority_effect.kind, 'none');
      assert.equal(expectOnlyPreview.authority_effect.grants_rights, false);
      assert.equal(expectOnlyPreview.authority_effect.grant_id, null);
      assert.equal(expectOnlyPreview.authority_effect.narrows_only, false);
      assert.match(expectOnlyPreview.authority_effect.summary, /grants no authority/i);
      const grantAfterPreview = (await call<{ grants: StandingGrant[] }>(reader, '/api/v1/authority', 200))
        .grants.find((item) => item.grant_id === 'grant-precedent');
      assert.equal(grantAfterPreview?.revision, 1);

      // Expectation only: creating a precedent without a restriction changes no grant.
      const p1Input: PrecedentInput = { v: '1.0', request_id: 'p10-precedent-1', ...baseFields };
      precedent1 = await call<PrecedentView>(analyst, {
        method: 'POST', url: '/api/v1/precedents', payload: p1Input,
      }, 200);
      assert.ok(Value.Check(PrecedentView, precedent1));
      assert.equal(precedent1.revision, 1);
      assert.equal(precedent1.status, 'active');
      assert.equal(precedent1.author, 'analyst');
      assert.equal(precedent1.authority_grants_rights, false);
      assert.deepEqual(precedent1.restrictions_applied, []);
      const grantAfterP1 = (await call<{ grants: StandingGrant[] }>(reader, '/api/v1/authority', 200))
        .grants.find((item) => item.grant_id === 'grant-precedent');
      assert.equal(grantAfterP1?.revision, 1);
      assert.equal(grantAfterP1?.exclusions.includes('release_by_peer'), false);

      // A narrow restriction reduces authority through the real grant control.
      const p2Input: PrecedentInput = {
        v: '1.0', request_id: 'p10-precedent-2', ...baseFields,
        instruction: 'Hold the changed-payee invoice only under the narrowed limit and window.',
        restriction: narrowRestriction,
      };
      precedent2 = await call<PrecedentView>(analyst, {
        method: 'POST', url: '/api/v1/precedents', payload: p2Input,
      }, 200);
      assert.ok(Value.Check(PrecedentView, precedent2));
      assert.equal(precedent2.revision, 1);
      assert.equal(precedent2.authority_grants_rights, false);
      assert.deepEqual(precedent2.restrictions_applied, [{
        grant_id: 'grant-precedent', from_revision: 1, to_revision: 2,
      }]);
      const restrictedGrant = (await call<{ grants: StandingGrant[] }>(reader, '/api/v1/authority', 200))
        .grants.find((item) => item.grant_id === 'grant-precedent');
      assert.equal(restrictedGrant?.revision, 2);
      assert.equal(restrictedGrant?.grant_owner, 'admin');
      assert.equal(restrictedGrant?.limit.max_amount, 1000);
      assert.equal(restrictedGrant?.valid_from, VALID_FROM);
      assert.equal(restrictedGrant?.valid_until, '2026-12-22T05:45:00.000Z');
      assert.equal(restrictedGrant?.exclusions.length, EXCLUSIONS.length);
      assert.equal(restrictedGrant?.exclusions.includes('release_by_peer'), false);
      assert.deepEqual(restrictedGrant?.allowed_targets, ['org-a:ap:PI-WIDE-0005']);
      const precedentGrantHistory = await call<GrantHistoryRead>(
        reader, '/api/v1/grants/grant-precedent/revisions', 200);
      assert.deepEqual(precedentGrantHistory.revisions.map((item) => item.change_kind),
        ['created', 'revised']);
      assert.equal(precedentGrantHistory.revisions[1]?.author, 'analyst');
      assert.equal(precedentGrantHistory.revisions[0]?.grant.revision, grant.revision);

      const checkBase: PrecedentCheckInput = {
        v: '1.0', case_id: caseG.snapshot.case_id, operation: 'bill.hold', identities,
      };
      const matched = await call<PrecedentMatchView>(reader, {
        method: 'POST', url: '/api/v1/precedents/checks', payload: checkBase,
      }, 200);
      assert.ok(Value.Check(PrecedentMatchView, matched));
      assert.equal(matched.grants_rights, false);
      assert.deepEqual(matched.matched.map((item) => item.precedent_id).sort(),
        [precedent1.precedent_id, precedent2!.precedent_id].sort());
      assert.deepEqual(matched.invalidated, []);

      // Recurrence with a changed fact: a different identity invalidates both precedents.
      const changedIdentity = await call<PrecedentMatchView>(reader, {
        method: 'POST', url: '/api/v1/precedents/checks',
        payload: { ...checkBase, identities: ['vendor:other-payee'] },
      }, 200);
      assert.deepEqual(changedIdentity.matched, []);
      assert.ok(changedIdentity.invalidated.length >= 2);
      for (const item of changedIdentity.invalidated) {
        assert.equal(item.reason, 'identity_changed');
        assert.deepEqual(item.changed_facts, ['identity']);
      }

      // Recurrence on a case outside the precedent's scope is invalidated by scope.
      const outsideScope = await call<PrecedentMatchView>(reader, {
        method: 'POST', url: '/api/v1/precedents/checks',
        payload: { ...checkBase, case_id: caseT.snapshot.case_id },
      }, 200);
      assert.deepEqual(outsideScope.matched, []);
      assert.ok(outsideScope.invalidated.every((item) =>
        item.reason === 'outside_affected_cases' && item.changed_facts.includes('scope')));

      // A time-window precedent that already ended is invalidated by the changed fact of time.
      const expiredFields = {
        ...baseFields, affected_cases: [] as string[],
        valid_from: '2026-12-22T04:00:00.000Z', valid_until: '2026-12-22T04:30:00.000Z',
        instruction: 'Time-limited context that already ended before this recurrence.',
      };
      const p0Input: PrecedentInput = { v: '1.0', request_id: 'p10-precedent-expired', ...expiredFields };
      const p0 = await call<PrecedentView>(analyst, {
        method: 'POST', url: '/api/v1/precedents', payload: p0Input,
      }, 200);
      const timeInvalidated = await call<PrecedentMatchView>(reader, {
        method: 'POST', url: '/api/v1/precedents/checks', payload: checkBase,
      }, 200);
      const expired = timeInvalidated.invalidated.find((item) => item.precedent_id === p0.precedent_id);
      assert.ok(expired);
      assert.equal(expired.reason, 'expired');
      assert.deepEqual(expired.changed_facts, ['time']);
      assert.ok(timeInvalidated.matched.some((item) => item.precedent_id === precedent1!.precedent_id));

      // Edit creates a new immutable revision and keeps history.
      const editInput: PrecedentRevisionInput = {
        v: '1.0', request_id: 'p10-precedent-edit-1', expected_revision: 1,
        ...baseFields,
        exception: 'Legitimate peer invoices stay payable; Finance releases holds under its own identity.',
      };
      const edited = await call<PrecedentView>(analyst, {
        method: 'POST', url: `/api/v1/precedents/${precedent1.precedent_id}/revisions`, payload: editInput,
      }, 200);
      assert.ok(Value.Check(PrecedentView, edited));
      assert.equal(edited.revision, 2);
      assert.equal(edited.exception, editInput.exception);
      assert.equal(edited.author, 'analyst');
      assert.equal(edited.created_at, precedent1.created_at);
      const history = await call<PrecedentHistoryRead>(
        reader, `/api/v1/precedents/${precedent1.precedent_id}/history`, 200);
      assert.ok(Value.Check(PrecedentHistoryRead, history));
      assert.deepEqual(history.revisions.map((item) => item.revision), [1, 2]);
      assert.deepEqual(history.revisions.map((item) => item.change_kind), ['created', 'edited']);
      assert.equal(history.revisions[0]?.exception, baseFields.exception);
      assert.equal(history.revisions[1]?.exception, editInput.exception);
      const matchedAfterEdit = await call<PrecedentMatchView>(reader, {
        method: 'POST', url: '/api/v1/precedents/checks', payload: checkBase,
      }, 200);
      assert.equal(matchedAfterEdit.matched.find((item) => item.precedent_id === precedent1!.precedent_id)?.revision, 2);

      await assert.rejects(pool.query(
        `UPDATE p10_precedent_revisions SET body='{}'::jsonb WHERE lab_id='copperline'`), /immutable/);
      await assert.rejects(pool.query(
        `DELETE FROM p10_precedent_revisions WHERE lab_id='copperline'`), /immutable/);

      await refuse(analyst, {
        method: 'POST', url: `/api/v1/precedents/${precedent1.precedent_id}/revocations`,
        payload: {
          v: '1.0', request_id: 'p10-precedent-revoke-stale', expected_revision: 1,
          reason: 'Stale revision cannot revoke.',
        } satisfies PrecedentRevokeInput,
      }, 409, 'precedent_revision_conflict');

      const revokePayload: PrecedentRevokeInput = {
        v: '1.0', request_id: 'p10-precedent-revoke-1', expected_revision: 2,
        reason: 'The changed-payee context was resolved and is no longer needed.',
      };
      const revoked = await call<PrecedentView>(analyst, {
        method: 'POST', url: `/api/v1/precedents/${precedent1.precedent_id}/revocations`,
        payload: revokePayload,
      }, 200);
      assert.ok(Value.Check(PrecedentView, revoked));
      assert.equal(revoked.revision, 3);
      assert.equal(revoked.status, 'revoked');
      assert.equal(revoked.revoked?.by, 'analyst');
      assert.equal(revoked.revoked?.reason, revokePayload.reason);
      assert.deepEqual(await call<PrecedentView>(analyst, {
        method: 'POST', url: `/api/v1/precedents/${precedent1.precedent_id}/revocations`,
        payload: revokePayload,
      }, 200), revoked);
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/precedents/${precedent1.precedent_id}/revocations`,
        payload: { ...revokePayload, reason: 'Different reason under the same request id.' },
      }, 409, 'request_conflict');
      const historyRevoked = await call<PrecedentHistoryRead>(
        reader, `/api/v1/precedents/${precedent1.precedent_id}/history`, 200);
      assert.deepEqual(historyRevoked.revisions.map((item) => item.change_kind),
        ['created', 'edited', 'revoked']);
      assert.equal(historyRevoked.revisions[2]?.status, 'revoked');

      const afterRevoke = await call<PrecedentMatchView>(reader, {
        method: 'POST', url: '/api/v1/precedents/checks', payload: checkBase,
      }, 200);
      const revokedHit = afterRevoke.invalidated.find((item) => item.precedent_id === precedent1!.precedent_id);
      assert.ok(revokedHit);
      assert.equal(revokedHit?.reason, 'precedent_revoked');
      assert.deepEqual(revokedHit?.changed_facts, ['revocation']);
      assert.ok(afterRevoke.matched.some((item) => item.precedent_id === precedent2!.precedent_id));

      const listed = await call<PrecedentsRead>(reader, '/api/v1/precedents', 200);
      assert.ok(Value.Check(PrecedentsRead, listed));
      assert.ok(listed.precedents.some((item) => item.precedent_id === precedent2!.precedent_id));
    });

    await t.test('precedent restrictions only narrow enforced fields; removed targets wait for a decision', async () => {
      const caseH = await openCase('PI-WIDE-0006', 'p10-open-precedent-target');
      const caseI = await openCase('PI-WIDE-0007', 'p10-open-precedent-limit');
      const caseJ = await openCase('PI-WIDE-0008', 'p10-open-precedent-org');
      const target6 = 'org-a:ap:PI-WIDE-0006';
      const agent = { labId: 'copperline', agentId: 'agent-zoltra' };
      await enableGrant('p10-grant-enforced-target', 'grant-enforced-target', 'PI-WIDE-0006');
      await enableGrant('p10-grant-enforced-limit', 'grant-enforced-limit', 'PI-WIDE-0007');
      const fieldsH = {
        instruction: 'Changed-payee context never auto-holds PI-WIDE-0006.',
        org_id: 'org-a', identities: ['vendor:changed-payee'], operation: 'bill.hold' as const,
        exception: 'Finance may still hold it under its own reviewed decision.',
        valid_from: VALID_FROM, valid_until: '2026-12-23T04:00:00.000Z',
        affected_cases: [caseH.snapshot.case_id],
      };
      const fieldsI = {
        ...fieldsH,
        instruction: 'Changed-payee context never auto-holds PI-WIDE-0007 above the narrowed limit.',
        affected_cases: [caseI.snapshot.case_id],
      };
      const grantSnap = async (grantId: string) => {
        const authority = await call<{ grants: StandingGrant[] }>(reader, '/api/v1/authority', 200);
        return authority.grants.find((item) => item.grant_id === grantId);
      };
      const historyLen = async (grantId: string) => (await call<GrantHistoryRead>(
        reader, `/api/v1/grants/${grantId}/revisions`, 200)).revisions.length;

      // Unenforceable or widening restrictions are refused before any write.
      const badRestrictions = [
        { grant_id: 'grant-enforced-target', exclusions_add: ['release_by_peer'] },
        { grant_id: 'grant-enforced-target', max_amount: 6000 },
        { grant_id: 'grant-enforced-target', valid_from: '2026-12-22T03:00:00.000Z' },
        { grant_id: 'grant-enforced-target', valid_until: '2026-12-22T07:00:00.000Z' },
        { grant_id: 'grant-enforced-target', remove_targets: ['org-a:ap:PI-WIDE-0007'] },
        { grant_id: 'grant-enforced-target' },
      ];
      for (const [index, restriction] of badRestrictions.entries()) {
        await refuse(reader, {
          method: 'POST', url: '/api/v1/precedents/previews',
          payload: { v: '1.0', ...fieldsH, restriction },
        }, 422, 'restriction_not_enforceable');
        await refuse(analyst, {
          method: 'POST', url: '/api/v1/precedents',
          payload: {
            v: '1.0', request_id: `p10-precedent-reject-${index}`, ...fieldsH, restriction,
          },
        }, 422, 'restriction_not_enforceable');
      }
      assert.equal((await grantSnap('grant-enforced-target'))?.revision, 1);
      assert.equal(await historyLen('grant-enforced-target'), 1);
      assert.equal((await grantSnap('grant-enforced-target'))?.exclusions.length, EXCLUSIONS.length);
      const rejectedPrecedents = await call<PrecedentsRead>(reader, '/api/v1/precedents', 200);
      assert.equal(
        rejectedPrecedents.precedents.some((item) => item.instruction === fieldsH.instruction), false);

      // Preview shows the exact target removal and revision.
      const removeRestriction = { grant_id: 'grant-enforced-target', remove_targets: [target6] };
      const removePreview = await call<PrecedentPreview>(reader, {
        method: 'POST', url: '/api/v1/precedents/previews',
        payload: { v: '1.0', ...fieldsH, restriction: removeRestriction },
      }, 200);
      assert.ok(Value.Check(PrecedentPreview, removePreview));
      assert.equal(removePreview.authority_effect.kind, 'narrow_grant');
      assert.deepEqual(removePreview.authority_effect.targets_removed, [target6]);
      assert.equal(removePreview.authority_effect.max_amount, 5000);
      assert.equal(removePreview.authority_effect.valid_from, VALID_FROM);
      assert.equal(removePreview.authority_effect.valid_until, VALID_UNTIL);
      assert.match(removePreview.authority_effect.summary, /PI-WIDE-0006/);
      assert.equal((await grantSnap('grant-enforced-target'))?.revision, 1);

      // A request created before the precedent save is refused at dispatch under rev 2.
      const appliesBeforeRemove = erp.applyAttempts;
      const callsBeforeRemove = erp.callLog.length;
      let removeSaved: PrecedentView | undefined;
      beforeDispatchHook = async () => {
        removeSaved = await call<PrecedentView>(analyst, {
          method: 'POST', url: '/api/v1/precedents',
          payload: {
            v: '1.0', request_id: 'p10-precedent-remove-target', ...fieldsH,
            restriction: removeRestriction,
          } satisfies PrecedentInput,
        }, 200);
      };
      let beforeRemove: ActionView;
      try {
        beforeRemove = await actions.requestAgentAction(agent, caseH.snapshot.case_id,
          holdInput(erp, 'p10-agent-before-remove', caseH.snapshot.case_id, 0, 'PI-WIDE-0006'));
      } finally {
        beforeDispatchHook = undefined;
      }
      assert.ok(removeSaved);
      assert.ok(Value.Check(PrecedentView, removeSaved));
      assert.deepEqual(removeSaved.restrictions_applied, [{
        grant_id: 'grant-enforced-target', from_revision: 1, to_revision: 2,
      }]);
      assert.ok(Value.Check(ActionView, beforeRemove!));
      assert.equal(beforeRemove!.status, 'refused');
      assert.equal(beforeRemove!.reason, 'grant_scope_mismatch');
      assert.equal(beforeRemove!.refused?.code, 'grant_scope_mismatch');
      assert.equal(beforeRemove!.requested.kind, 'agent');
      assert.equal(erp.applyAttempts, appliesBeforeRemove);
      assert.equal(erp.callLog.length, callsBeforeRemove);
      const removedGrant = await grantSnap('grant-enforced-target');
      assert.equal(removedGrant?.revision, 2);
      assert.deepEqual(removedGrant?.allowed_targets, []);

      // Once the target is gone from the grant, a new agent hold is outside the
      // standing grant and waits for a member decision instead of being refused.
      const nextRemove = await actions.requestAgentAction(agent, caseH.snapshot.case_id,
        holdInput(erp, 'p10-agent-after-remove', caseH.snapshot.case_id, 0, 'PI-WIDE-0006'));
      assert.ok(Value.Check(ActionView, nextRemove));
      assert.equal(nextRemove.status, 'awaiting_decision');
      assert.equal(nextRemove.reason, 'agent_requires_member_approval');
      assert.equal(nextRemove.requested.kind, 'agent');
      assert.equal(nextRemove.decision.state, 'awaiting_operator');
      assert.equal(nextRemove.authorization, null);
      assert.equal(erp.applyAttempts, appliesBeforeRemove);
      assert.equal(erp.callLog.length, callsBeforeRemove);
      assert.equal(erp.docs.get('PI-WIDE-0006')?.on_hold, 0);

      // A different member approves that one request; it runs on the decision,
      // not on the standing grant.
      const approvedRemove = await call<ActionView>(operator2, {
        method: 'POST', url: `/api/v1/actions/${nextRemove.action_id}/decisions`,
        payload: {
          v: '1.0', request_id: 'p10-approve-after-remove',
          expected_revision: nextRemove.revision, decision: 'approve',
          reason: 'A different member approves this hold once after the target left the standing grant.',
        },
      }, 200);
      assert.ok(Value.Check(ActionView, approvedRemove));
      assert.equal(approvedRemove.status, 'executed', JSON.stringify(approvedRemove));
      assert.equal(approvedRemove.decision.state, 'approved');
      assert.equal(approvedRemove.decision.principal_id, 'operator2');
      const approvedAuthorization = approvedRemove.authorization;
      assert.equal(approvedAuthorization?.kind, 'operator_decision');
      if (approvedAuthorization?.kind === 'operator_decision') {
        assert.equal(approvedAuthorization.request_id, 'p10-approve-after-remove');
        assert.equal(approvedAuthorization.decided_by, 'operator2');
      }
      assert.deepEqual(approvedRemove.targets.map((item) => item.invoice_name), ['PI-WIDE-0006']);
      assert.deepEqual(approvedRemove.targets.map((item) => item.outcome), ['held']);
      assert.equal(erp.applyAttempts, appliesBeforeRemove + 1);
      assert.equal(erp.docs.get('PI-WIDE-0006')?.on_hold, 1);

      // With the emptied grant present, a member hold on another invoice in the
      // same org also waits for a decision rather than being refused.
      const appliesBeforeMember = erp.applyAttempts;
      const callsBeforeMember = erp.callLog.length;
      const memberHold = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseJ.snapshot.case_id}/requests`,
        payload: holdInput(erp, 'p10-member-hold-empty-grant', caseJ.snapshot.case_id, 0, 'PI-WIDE-0008'),
      }, 200);
      assert.ok(Value.Check(ActionView, memberHold));
      assert.equal(memberHold.status, 'awaiting_decision');
      assert.equal(memberHold.reason, 'outside_standing_grant');
      assert.equal(memberHold.requested.kind, 'member');
      assert.equal(memberHold.decision.state, 'awaiting_operator');
      assert.equal(memberHold.authorization, null);
      assert.equal(erp.applyAttempts, appliesBeforeMember);
      assert.equal(erp.callLog.length, callsBeforeMember);
      assert.equal(erp.docs.get('PI-WIDE-0008')?.on_hold, 0);
      const declinedMemberHold = await call<ActionView>(operator2, {
        method: 'POST', url: `/api/v1/actions/${memberHold.action_id}/decisions`,
        payload: {
          v: '1.0', request_id: 'p10-decline-empty-grant-hold',
          expected_revision: memberHold.revision, decision: 'decline',
          reason: 'Declined after proving the outside-grant hold waits for a decision.',
        },
      }, 200);
      assert.ok(Value.Check(ActionView, declinedMemberHold));
      assert.equal(declinedMemberHold.status, 'declined');
      assert.equal(erp.applyAttempts, appliesBeforeMember);
      assert.equal(erp.callLog.length, callsBeforeMember);

      // Lowering max_amount below the invoice amount also blocks new and pre-existing holds.
      const limitRestriction = {
        grant_id: 'grant-enforced-limit', max_amount: 100,
        valid_from: '2026-12-22T04:30:00.000Z', valid_until: '2026-12-22T05:45:00.000Z',
      };
      const limitPreview = await call<PrecedentPreview>(reader, {
        method: 'POST', url: '/api/v1/precedents/previews',
        payload: { v: '1.0', ...fieldsI, restriction: limitRestriction },
      }, 200);
      assert.ok(Value.Check(PrecedentPreview, limitPreview));
      assert.deepEqual(limitPreview.authority_effect.targets_removed, []);
      assert.equal(limitPreview.authority_effect.max_amount, 100);
      assert.equal(limitPreview.authority_effect.valid_from, '2026-12-22T04:30:00.000Z');
      assert.equal(limitPreview.authority_effect.valid_until, '2026-12-22T05:45:00.000Z');
      assert.match(limitPreview.authority_effect.summary, /max_amount 100 USD/);
      assert.match(limitPreview.authority_effect.summary, /window 2026-12-22T04:30:00\.000Z to 2026-12-22T05:45:00\.000Z/);
      const appliesBeforeLimit = erp.applyAttempts;
      let limitSaved: PrecedentView | undefined;
      beforeDispatchHook = async () => {
        limitSaved = await call<PrecedentView>(analyst, {
          method: 'POST', url: '/api/v1/precedents',
          payload: {
            v: '1.0', request_id: 'p10-precedent-lower-limit', ...fieldsI,
            restriction: limitRestriction,
          } satisfies PrecedentInput,
        }, 200);
      };
      let beforeLimit: ActionView;
      try {
        beforeLimit = await actions.requestAgentAction(agent, caseI.snapshot.case_id,
          holdInput(erp, 'p10-agent-before-limit', caseI.snapshot.case_id, 0, 'PI-WIDE-0007'));
      } finally {
        beforeDispatchHook = undefined;
      }
      assert.ok(limitSaved);
      assert.deepEqual(limitSaved.restrictions_applied, [{
        grant_id: 'grant-enforced-limit', from_revision: 1, to_revision: 2,
      }]);
      assert.ok(Value.Check(ActionView, beforeLimit!));
      assert.equal(beforeLimit!.status, 'refused');
      assert.equal(beforeLimit!.reason, 'grant_limit_exceeded');
      assert.equal(beforeLimit!.refused?.code, 'grant_limit_exceeded');
      assert.equal(erp.applyAttempts, appliesBeforeLimit);
      assert.equal(erp.docs.get('PI-WIDE-0007')?.on_hold, 0);
      const limitedGrant = await grantSnap('grant-enforced-limit');
      assert.equal(limitedGrant?.revision, 2);
      assert.equal(limitedGrant?.limit.max_amount, 100);
      assert.equal(limitedGrant?.valid_from, '2026-12-22T04:30:00.000Z');
      assert.equal(limitedGrant?.valid_until, '2026-12-22T05:45:00.000Z');
      const nextLimit = await actions.requestAgentAction(agent, caseI.snapshot.case_id,
        holdInput(erp, 'p10-agent-after-limit', caseI.snapshot.case_id, 0, 'PI-WIDE-0007'));
      assert.ok(Value.Check(ActionView, nextLimit));
      assert.equal(nextLimit.status, 'refused');
      assert.equal(nextLimit.reason, 'grant_limit_exceeded');
      assert.equal(erp.applyAttempts, appliesBeforeLimit);
      assert.equal(erp.docs.get('PI-WIDE-0007')?.on_hold, 0);

      // Narrowing valid_until into the past is enforced by the next dispatch as grant_expired.
      const expiredRestriction = {
        grant_id: 'grant-enforced-limit', valid_until: '2026-12-22T04:45:00.000Z',
      };
      const expiredPreview = await call<PrecedentPreview>(reader, {
        method: 'POST', url: '/api/v1/precedents/previews',
        payload: { v: '1.0', ...fieldsI, restriction: expiredRestriction },
      }, 200);
      assert.equal(expiredPreview.authority_effect.valid_until, '2026-12-22T04:45:00.000Z');
      const expiredSaved = await call<PrecedentView>(analyst, {
        method: 'POST', url: '/api/v1/precedents',
        payload: {
          v: '1.0', request_id: 'p10-precedent-expire-grant', ...fieldsI,
          restriction: expiredRestriction,
        },
      }, 200);
      assert.deepEqual(expiredSaved.restrictions_applied[0], {
        grant_id: 'grant-enforced-limit', from_revision: 2, to_revision: 3,
      });
      const callsBeforeExpired = erp.callLog.length;
      const expiredHold = await actions.requestAgentAction(agent, caseI.snapshot.case_id,
        holdInput(erp, 'p10-agent-after-expire', caseI.snapshot.case_id, 0, 'PI-WIDE-0007'));
      assert.ok(Value.Check(ActionView, expiredHold));
      assert.equal(expiredHold.status, 'refused');
      assert.equal(expiredHold.reason, 'grant_expired');
      assert.equal(erp.applyAttempts, appliesBeforeLimit);
      assert.equal(erp.callLog.length, callsBeforeExpired);
      assert.equal(erp.docs.get('PI-WIDE-0007')?.on_hold, 0);

      const limitHistory = await call<GrantHistoryRead>(
        reader, '/api/v1/grants/grant-enforced-limit/revisions', 200);
      assert.deepEqual(limitHistory.revisions.map((item) => item.change_kind),
        ['created', 'revised', 'revised']);
      assert.deepEqual(limitHistory.revisions.map((item) => item.author),
        ['admin', 'analyst', 'analyst']);

      // Retire the test grants so the later handoff snapshot keeps its active grant set.
      for (const [grantId, expectedRevision] of [
        ['grant-enforced-target', 2], ['grant-enforced-limit', 3],
      ] as const) {
        const revoked = await call<StandingGrant>(analyst, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: {
            v: '1.0', request_id: `p10-revoke-${grantId}`, kind: 'revoke_grant',
            expected_revision: expectedRevision, grant_id: grantId,
            reason: 'Retire the precedent restriction test grant after proving dispatch refusal.',
          } satisfies RevokeGrantChange,
        }, 200);
        assert.equal(revoked.status, 'revoked');
      }
    });

    let findingId = '';
    await t.test('findings: immutable records that cite evidence, corrected only by linked records', async () => {
      const input: FindingInput = {
        v: '1.0', request_id: 'p10-finding-1',
        subject: 'Changed supplier payee on PI-WIDE-0004',
        observed_behavior: 'Approval evidence names a different payee than the current invoice record.',
        severity: 'high',
        why: 'Paying the changed payee could divert a supplier payment.',
        contrary_evidence: ['Finance confirmed the supplier change request is still under review.'],
        uncertainty: 'The invoice may be legitimately updated after the approval was recorded.',
        evidence_refs: [caseG.ref],
      };
      const created = await call<FindingView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/findings`, payload: input,
      }, 200);
      assert.ok(Value.Check(FindingView, created));
      findingId = created.finding_id;
      assert.match(findingId, /^fnd-/);
      assert.equal(created.case_id, caseG.snapshot.case_id);
      assert.equal(created.authored_by, 'analyst');
      assert.deepEqual(created.evidence_refs, [caseG.ref]);
      assert.equal(created.corrects_finding_id, null);
      assert.deepEqual(created.correction_ids, []);
      assert.deepEqual(await call<FindingView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/findings`, payload: input,
      }, 200), created);
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/findings`,
        payload: { ...input, severity: 'low' },
      }, 409, 'request_conflict');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/findings`,
        payload: {
          ...input, request_id: 'p10-finding-bad-ref',
          evidence_refs: ['00000000-0000-0000-0000-000000000000'],
        },
      }, 422, 'invalid_evidence_ref');
      await assert.rejects(pool.query(
        `UPDATE p10_findings SET body='{}'::jsonb WHERE lab_id='copperline' AND finding_id=$1`,
        [findingId]), /immutable/);
      await assert.rejects(pool.query(
        `DELETE FROM p10_findings WHERE lab_id='copperline' AND finding_id=$1`, [findingId]),
      /immutable/);

      const correctionInput: FindingInput = {
        v: '1.0', request_id: 'p10-finding-correction-1',
        subject: 'Corrected: changed supplier payee on PI-WIDE-0004',
        observed_behavior: 'Approval evidence names a different payee; Finance says the change request is still open.',
        severity: 'medium',
        why: 'Paying before Finance resolves the change request could delay or misdirect the payment.',
        contrary_evidence: ['The supplier submitted a change request before the approval was recorded.'],
        uncertainty: 'Ownership of the payee change is not yet confirmed.',
        evidence_refs: [caseG.ref],
      };
      const correction = await call<FindingView>(analyst, {
        method: 'POST', url: `/api/v1/findings/${findingId}/corrections`, payload: correctionInput,
      }, 200);
      assert.ok(Value.Check(FindingView, correction));
      assert.notEqual(correction.finding_id, findingId);
      assert.equal(correction.corrects_finding_id, findingId);
      assert.equal(correction.case_id, caseG.snapshot.case_id);
      assert.equal(correction.severity, 'medium');
      const listed = await call<FindingsRead>(
        reader, `/api/v1/cases/${caseG.snapshot.case_id}/findings`, 200);
      assert.ok(Value.Check(FindingsRead, listed));
      assert.equal(listed.findings.length, 2);
      const original = listed.findings.find((item) => item.finding_id === findingId);
      assert.ok(original);
      assert.equal(original.severity, 'high');
      assert.equal(original.observed_behavior, input.observed_behavior);
      assert.deepEqual(original.correction_ids, [correction.finding_id]);
      assert.equal(original.corrects_finding_id, null);
      const linked = listed.findings.find((item) => item.finding_id === correction.finding_id);
      assert.deepEqual(linked?.correction_ids, []);
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/findings/fnd-missing/corrections', payload: correctionInput,
      }, 404, 'finding_not_found');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/findings/bad%21id/corrections', payload: correctionInput,
      }, 422, 'invalid_contract');
    });

    await t.test('finding elevation: same-case record carries explicit impact, window, mappings, parties, response, obligations and owner', async () => {
      const caseId = caseG.snapshot.case_id;
      const responseAction = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/requests`,
        payload: holdInput(erp, 'p10-elevation-response-action', caseId, 0, 'PI-WIDE-0004'),
      }, 200);
      const beforeCase = await readCase(reader, caseId);
      const actionStatus = async () => (await pool.query<{ status: string }>(
        'SELECT status FROM p08_actions WHERE lab_id=$1 AND action_id=$2',
        ['copperline', responseAction.action_id])).rows[0]?.status;
      const beforeActionStatus = await actionStatus();
      const findingCount = async () => (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p10_findings WHERE lab_id=$1 AND case_id=$2::uuid',
        ['copperline', caseId])).rows[0]!.n;
      const beforeCount = await findingCount();
      const elevation: FindingInput = {
        v: '1.0', request_id: 'p10-finding-elevation-1',
        subject: 'Elevated: changed supplier payee on PI-WIDE-0004',
        observed_behavior: 'Approval evidence names a different payee than the current invoice record.',
        severity: 'high',
        why: 'Paying the changed payee could divert a supplier payment.',
        contrary_evidence: ['Finance confirmed the supplier change request is still under review.'],
        uncertainty: 'The invoice may be legitimately updated after the approval was recorded.',
        evidence_refs: [caseG.ref],
        impact: 'One supplier payment of USD 1,200.00 could be misdirected while Finance reviews the change.',
        time_window: { start: '2026-12-22T04:15:00.000Z', end: '2026-12-22T04:45:00.000Z' },
        supported_mappings: [{
          framework: 'attack-enterprise', release: 'v20.1',
          technique_id: 'T1565', tactic_id: 'TA0040',
          evidence_refs: [caseG.ref],
          why: 'Finance readback shows the invoice amount was changed after approval.',
        }, {
          framework: 'atlas', release: 'v2026.11',
          technique_id: 'AML.T0040', tactic_id: 'AML.TA0000',
          evidence_refs: [caseG.ref],
          why: 'An analyst recorded the corresponding AI model access mapping.',
        }],
        affected_parties: [
          { name: 'Copperline Org A', kind: 'organization', detail: 'Invoice owner' },
          { name: 'Northwind Supplies', kind: 'supplier' },
        ],
        response: {
          summary: 'Requested one invoice hold while Finance reviews the changed payee.',
          action_ids: [responseAction.action_id],
        },
        remaining_obligations: [
          {
            summary: 'Finance confirms whether the payee change request was approved.',
            owner_principal_id: 'operator2',
            due_at: '2026-12-22T06:00:00.000Z',
          },
          {
            summary: 'Recheck the held invoice against the original supplier record.',
            owner_principal_id: null,
            due_at: null,
          },
        ],
        owner_principal_id: 'operator2',
      };
      const created = await call<FindingView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`, payload: elevation,
      }, 200);
      assert.ok(Value.Check(FindingView, created));
      assert.equal(created.authored_by, 'analyst');
      assert.equal(created.owner_principal_id, 'operator2');
      assert.equal(created.impact, elevation.impact);
      assert.deepEqual(created.time_window, elevation.time_window);
      assert.deepEqual(created.supported_mappings, elevation.supported_mappings);
      assert.deepEqual(created.affected_parties, elevation.affected_parties);
      assert.deepEqual(created.response, elevation.response);
      assert.deepEqual(created.remaining_obligations, elevation.remaining_obligations);
      assert.deepEqual(created.evidence_refs, [caseG.ref]);
      assert.equal(created.corrects_finding_id, null);
      assert.deepEqual(created.correction_ids, []);
      assert.equal(await findingCount(), beforeCount + 1);
      assert.deepEqual(await call<FindingView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`, payload: elevation,
      }, 200), created);
      assert.equal(await findingCount(), beforeCount + 1);
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: { ...elevation, impact: 'A different impact under the same request id.' },
      }, 409, 'request_conflict');

      const elevationKeys = [
        'impact', 'time_window', 'supported_mappings', 'affected_parties',
        'response', 'remaining_obligations', 'owner_principal_id',
      ] as const;
      const listed = await call<FindingsReadV1>(reader, `/api/v1/cases/${caseId}/findings`, 200);
      assert.ok(Value.Check(FindingsReadV1, listed));
      assert.equal(listed.findings.length, beforeCount + 1);
      const listedElevated = listed.findings.find((item) => item.finding_id === created.finding_id);
      assert.ok(listedElevated);
      assert.equal(Object.keys(listedElevated).length, 15);
      assert.equal(listedElevated.subject, elevation.subject);
      assert.equal(listedElevated.severity, elevation.severity);
      assert.equal(listedElevated.authored_by, 'analyst');
      assert.equal(listedElevated.corrects_finding_id, null);
      assert.deepEqual(listedElevated.correction_ids, []);
      const prior = listed.findings.find((item) => item.finding_id === findingId);
      assert.ok(prior);
      for (const key of elevationKeys) {
        assert.equal(Object.hasOwn(prior, key), false, key);
        assert.equal(Object.hasOwn(listedElevated, key), false, key);
      }
      assert.equal(prior.severity, 'high');
      assert.equal(prior.observed_behavior,
        'Approval evidence names a different payee than the current invoice record.');
      assert.equal(prior.correction_ids.length, 1);
      assert.equal(prior.authored_by, 'analyst');

      // The complete elevated record stays on the same stored history for the
      // hosted elevation path; the manual v1 list projects only the old shape.
      const full = await intervene.findingsForCase(operator, caseId);
      assert.ok(Value.Check(FindingsRead, full));
      assert.equal(full.findings.length, beforeCount + 1);
      assert.deepEqual(full.findings.find((item) => item.finding_id === created.finding_id), created);
      assert.deepEqual(full.findings.find((item) => item.finding_id === findingId), prior);

      const afterCase = await readCase(reader, caseId);
      assert.equal(afterCase.case.revision, beforeCase.case.revision);
      assert.equal(afterCase.case.owner, beforeCase.case.owner);
      assert.equal(afterCase.changes.length, beforeCase.changes.length);
      assert.equal(await actionStatus(), beforeActionStatus);

      const base = (requestId: string, overrides: Record<string, unknown>) => ({
        ...elevation, request_id: requestId, ...overrides,
      });
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-window-order', {
          time_window: { start: '2026-12-22T05:00:00.000Z', end: '2026-12-22T04:00:00.000Z' },
        }),
      }, 422, 'invalid_time_window');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-window-date', {
          time_window: { start: '2026-02-30T00:00:00.000Z', end: null },
        }),
      }, 422, 'invalid_time_window');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-mapping-release', {
          supported_mappings: [{
            framework: 'attack-enterprise', release: 'v1.0',
            technique_id: 'T1565', tactic_id: 'TA0040',
            evidence_refs: [caseG.ref], why: 'Wrong release.',
          }],
        }),
      }, 422, 'invalid_mapping');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-mapping-tactic', {
          supported_mappings: [{
            framework: 'attack-enterprise', release: 'v20.1',
            technique_id: 'T1565', tactic_id: 'TA0001',
            evidence_refs: [caseG.ref], why: 'Tactic does not belong to the technique.',
          }],
        }),
      }, 422, 'invalid_mapping');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-mapping-evidence', {
          supported_mappings: [{
            framework: 'attack-enterprise', release: 'v20.1',
            technique_id: 'T1565', tactic_id: 'TA0040',
            evidence_refs: ['00000000-0000-0000-0000-000000000000'], why: 'Uncited evidence.',
          }],
        }),
      }, 422, 'invalid_mapping');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-action-missing', {
          response: { summary: 'Unknown action.', action_ids: ['act-missing'] },
        }),
      }, 422, 'invalid_action_ref');
      const otherAction = (await pool.query<{ action_id: string }>(`
        SELECT action_id FROM p08_actions
        WHERE lab_id='copperline' AND case_id <> $1::uuid ORDER BY created_at LIMIT 1`,
      [caseId])).rows[0];
      assert.ok(otherAction);
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-action-other-case', {
          response: { summary: 'Action belongs to another case.', action_ids: [otherAction.action_id] },
        }),
      }, 422, 'invalid_action_ref');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-owner-missing', { owner_principal_id: 'ghost' }),
      }, 422, 'invalid_owner');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-obligation-owner', {
          remaining_obligations: [{ summary: 'Unknown owner.', owner_principal_id: 'ghost', due_at: null }],
        }),
      }, 422, 'invalid_owner');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-obligation-date', {
          remaining_obligations: [{
            summary: 'Invalid calendar date.', owner_principal_id: null,
            due_at: '2026-02-30T00:00:00.000Z',
          }],
        }),
      }, 422, 'invalid_obligation');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-extra', {
          time_window: { start: '2026-12-22T04:00:00.000Z', end: null, extra: true },
        }),
      }, 422, 'invalid_contract');
      await refuse(reader, {
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`,
        payload: base('p10-finding-elevation-viewer', {}),
      }, 403, 'membership_required');
      assert.equal(await findingCount(), beforeCount + 1);
      assert.equal(await actionStatus(), beforeActionStatus);
    });

    let waitingActionId = '';
    let caseC2: { snapshot: CaseSnapshot; ref: string };
    await t.test('shared chat is private per analyst, message-only, and drafts stay with their analyst and object', async () => {
      const waiting = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseG.snapshot.case_id}/requests`,
        payload: batchInput(erp, 'p10-waiting-batch', caseG.snapshot.case_id, 0,
          ['PI-WIDE-0004', 'PI-WIDE-0005']),
      }, 200);
      assert.equal(waiting.status, 'awaiting_decision');
      waitingActionId = waiting.action_id;

      const analystMessage = await call<ChatMessageView>(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-a-1', case_id: caseG.snapshot.case_id,
          body: 'The supplier payee changed; I linked the finding to this case.', object_ref: findingId,
        },
      }, 200);
      assert.ok(Value.Check(ChatMessageView, analystMessage));
      assert.equal(analystMessage.kind, 'message');
      assert.equal(analystMessage.can_approve, false);
      assert.equal(analystMessage.thread_case_id, caseG.snapshot.case_id);
      assert.equal(analystMessage.author_id, 'analyst');
      assert.equal(analystMessage.object_ref, findingId);
      assert.deepEqual(await call<ChatMessageView>(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-a-1', case_id: caseG.snapshot.case_id,
          body: 'The supplier payee changed; I linked the finding to this case.', object_ref: findingId,
        },
      }, 200), analystMessage);
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-a-1', case_id: caseG.snapshot.case_id,
          body: 'Different text under the same request id.', object_ref: findingId,
        },
      }, 409, 'request_conflict');
      // Message only: hidden approval fields, uploads and task launches are closed out by the contract.
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-hidden-approval', case_id: caseG.snapshot.case_id,
          body: 'Approve the pending batch hold right now.', approval: 'approve',
        },
      }, 422, 'invalid_contract');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-upload', case_id: caseG.snapshot.case_id,
          body: 'Here is the attachment.', uploads: ['evidence.bin'],
        },
      }, 422, 'invalid_contract');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-task', case_id: caseG.snapshot.case_id,
          body: 'Run a task.', task: 'hold:PI-WIDE-0004',
        },
      }, 422, 'invalid_contract');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-empty', case_id: caseG.snapshot.case_id,
          body: '   ',
        },
      }, 422, 'invalid_contract');

      const messageAboutApproval = await call<ChatMessageView>(analyst, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-a-3', case_id: caseG.snapshot.case_id,
          body: 'Please approve the pending batch hold so Finance can review it.',
        },
      }, 200);
      assert.equal(messageAboutApproval.kind, 'message');
      assert.equal(messageAboutApproval.can_approve, false);
      const stillWaiting = await call<ActionView>(
        reader, `/api/v1/actions/${waitingActionId}`, 200);
      assert.equal(stillWaiting.status, 'awaiting_decision');
      assert.equal(stillWaiting.decision.state, 'awaiting_operator');
      assert.deepEqual(stillWaiting.decision.principal_id, null);

      const operator2Message = await call<ChatMessageView>(operator2, {
        method: 'POST', url: '/api/v1/conversations/messages',
        payload: {
          v: '1.0', request_id: 'p10-chat-o2-1', case_id: caseG.snapshot.case_id,
          body: 'I am checking the Finance change request queue.',
        },
      }, 200);
      assert.equal(operator2Message.object_ref, null);

      const analystThread = await call<ConversationRead>(
        analyst, `/api/v1/conversations?case_id=${caseG.snapshot.case_id}`, 200);
      assert.ok(Value.Check(ConversationRead, analystThread));
      assert.equal(analystThread.principal_id, 'analyst');
      assert.equal(analystThread.scope_change_is_explicit, true);
      assert.deepEqual(analystThread.messages.map((item) => item.message_id),
        [analystMessage.message_id, messageAboutApproval.message_id]);
      assert.ok(analystThread.messages.every((item) => item.author_id === 'analyst'));
      const operator2Thread = await call<ConversationRead>(
        operator2, `/api/v1/conversations?case_id=${caseG.snapshot.case_id}`, 200);
      assert.deepEqual(operator2Thread.messages.map((item) => item.message_id),
        [operator2Message.message_id]);
      for (const other of [owner, reader]) {
        const thread = await call<ConversationRead>(
          other, `/api/v1/conversations?case_id=${caseG.snapshot.case_id}`, 200);
        assert.deepEqual(thread.messages, []);
        assert.equal(thread.draft, null);
      }
      await assert.rejects(pool.query(
        `UPDATE p10_chat_messages SET body='{}'::jsonb WHERE lab_id='copperline'`), /immutable/);

      // Drafts are stored per analyst and per object, with an expected-revision guard.
      const chatDraftPayload: DraftInput = {
        v: '1.0', request_id: 'p10-draft-chat-1', case_id: caseG.snapshot.case_id,
        object_kind: 'chat', object_ref: findingId, expected_draft_revision: 0,
        base_revision: 0, body: { text: 'Draft question about the changed payee.' },
      };
      const chatDraft1 = await call<DraftView>(analyst, {
        method: 'POST', url: '/api/v1/drafts', payload: chatDraftPayload,
      }, 200);
      assert.ok(Value.Check(DraftView, chatDraft1));
      assert.equal(chatDraft1.draft_revision, 1);
      assert.equal(chatDraft1.base_revision, 0);
      assert.equal(chatDraft1.updated_by, 'analyst');
      assert.equal(chatDraft1.object_changed, false);
      assert.equal(chatDraft1.current_object_revision, 0);
      assert.deepEqual(await call<DraftView>(analyst, {
        method: 'POST', url: '/api/v1/drafts', payload: chatDraftPayload,
      }, 200), chatDraft1);
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/drafts',
        payload: { ...chatDraftPayload, body: { text: 'Different draft under the same request id.' } },
      }, 409, 'request_conflict');

      const operator2Draft = await call<DraftView>(operator2, {
        method: 'POST', url: '/api/v1/drafts',
        payload: {
          v: '1.0', request_id: 'p10-draft-o2-1', case_id: caseG.snapshot.case_id,
          object_kind: 'chat', object_ref: findingId, expected_draft_revision: 0,
          base_revision: 0, body: { text: 'Operator 2 private draft.' },
        },
      }, 200);
      assert.equal(operator2Draft.draft_revision, 1);
      assert.equal(operator2Draft.updated_by, 'operator2');
      const analystThreadWithDraft = await call<ConversationRead>(
        analyst, `/api/v1/conversations?case_id=${caseG.snapshot.case_id}&object_ref=${findingId}`, 200);
      assert.equal(analystThreadWithDraft.draft?.object_ref, findingId);
      assert.equal(analystThreadWithDraft.draft?.draft_revision, 1);
      assert.deepEqual(analystThreadWithDraft.draft?.body, { text: 'Draft question about the changed payee.' });
      assert.equal(analystThreadWithDraft.draft?.object_changed, false);
      const operator2ThreadWithDraft = await call<ConversationRead>(
        operator2, `/api/v1/conversations?case_id=${caseG.snapshot.case_id}&object_ref=${findingId}`, 200);
      assert.deepEqual(operator2ThreadWithDraft.draft?.body, { text: 'Operator 2 private draft.' });
      const otherObjectDraft = await call<ConversationRead>(
        analyst,
        `/api/v1/conversations?case_id=${caseG.snapshot.case_id}&object_ref=${caseG.snapshot.case_id}`, 200);
      assert.equal(otherObjectDraft.draft, null);

      await refuse(analyst, {
        method: 'POST', url: '/api/v1/drafts',
        payload: { ...chatDraftPayload, request_id: 'p10-draft-chat-stale', body: { text: 'Stale guard.' } },
      }, 409, 'draft_revision_conflict');
      const chatDraft2 = await call<DraftView>(analyst, {
        method: 'POST', url: '/api/v1/drafts',
        payload: {
          ...chatDraftPayload, request_id: 'p10-draft-chat-2', expected_draft_revision: 1,
          body: { text: 'Draft question with more context.' },
        },
      }, 200);
      assert.equal(chatDraft2.draft_revision, 2);
      assert.equal(chatDraft2.updated_by, 'analyst');
      assert.deepEqual(operator2ThreadWithDraft.draft?.body, { text: 'Operator 2 private draft.' });

      const findingDraft = await call<DraftView>(analyst, {
        method: 'POST', url: '/api/v1/drafts',
        payload: {
          v: '1.0', request_id: 'p10-draft-finding-1', case_id: caseG.snapshot.case_id,
          object_kind: 'finding', object_ref: findingId, expected_draft_revision: 0,
          base_revision: 0, body: { subject: 'Draft finding subject', observed_behavior: 'Draft behavior.' },
        },
      }, 200);
      assert.equal(findingDraft.draft_revision, 1);
      const decisionDraft = await call<DraftView>(analyst, {
        method: 'POST', url: '/api/v1/drafts',
        payload: {
          v: '1.0', request_id: 'p10-draft-decision-1', case_id: caseG.snapshot.case_id,
          object_kind: 'action_decision', object_ref: waitingActionId, expected_draft_revision: 0,
          base_revision: waiting.revision, body: { reason: 'Waiting for Finance to confirm the second invoice.' },
        },
      }, 200);
      assert.equal(decisionDraft.base_revision, waiting.revision);
      assert.equal(decisionDraft.object_changed, false);
      assert.equal(decisionDraft.current_object_revision, waiting.revision);

      // Another case moves (takeover pauses it) while the analyst's drafts stay exactly where they were.
      caseC2 = await openCase('PI-AGENT-0004', 'p10-open-c2');
      const c2Draft = await call<DraftView>(analyst, {
        method: 'POST', url: '/api/v1/drafts',
        payload: {
          v: '1.0', request_id: 'p10-draft-c2-1', case_id: caseC2.snapshot.case_id,
          object_kind: 'chat', object_ref: caseC2.snapshot.case_id, expected_draft_revision: 0,
          base_revision: 0, body: { text: 'Unsent question on the second case.' },
        },
      }, 200);
      assert.equal(c2Draft.object_changed, false);
      const c2Takeover = await call<TakeoverView>(operator2, {
        method: 'POST', url: `/api/v1/cases/${caseC2.snapshot.case_id}/takeover`,
        payload: {
          v: '1.0', request_id: 'p10-c2-takeover', expected_revision: 0,
          kind: 'takeover', reason: 'Operator 2 takes the second case while analyst drafts elsewhere.',
        } satisfies TakeoverInput,
      }, 200);
      assert.equal(c2Takeover.case.revision, 1);

      const c2Drafts = await call<{ drafts: DraftView[] }>(
        analyst, `/api/v1/drafts?case_id=${caseC2.snapshot.case_id}`, 200);
      assert.equal(c2Drafts.drafts.length, 1);
      assert.equal(c2Drafts.drafts[0]?.object_ref, caseC2.snapshot.case_id);
      assert.deepEqual(c2Drafts.drafts[0]?.body, { text: 'Unsent question on the second case.' });
      assert.equal(c2Drafts.drafts[0]?.base_revision, 0);
      assert.equal(c2Drafts.drafts[0]?.object_changed, true);
      assert.equal(c2Drafts.drafts[0]?.current_object_revision, 1);
      const c2Conversation = await call<ConversationRead>(
        analyst, `/api/v1/conversations?case_id=${caseC2.snapshot.case_id}`, 200);
      assert.equal(c2Conversation.draft?.object_ref, caseC2.snapshot.case_id);
      assert.deepEqual(c2Conversation.draft?.body, { text: 'Unsent question on the second case.' });
      assert.equal(c2Conversation.draft?.object_changed, true);

      const analystCaseGDrafts = await call<{ drafts: DraftView[] }>(
        analyst, `/api/v1/drafts?case_id=${caseG.snapshot.case_id}`, 200);
      assert.equal(analystCaseGDrafts.drafts.length, 3);
      const keptChat = analystCaseGDrafts.drafts.find((item) =>
        item.object_kind === 'chat' && item.object_ref === findingId);
      assert.equal(keptChat?.draft_revision, 2);
      assert.deepEqual(keptChat?.body, { text: 'Draft question with more context.' });
      assert.ok(analystCaseGDrafts.drafts.every((item) => item.object_ref !== caseC2.snapshot.case_id));
      assert.equal(analystCaseGDrafts.drafts.some((item) =>
        JSON.stringify(item.body).includes('second case')), false);
      const operator2C2Drafts = await call<{ drafts: DraftView[] }>(
        operator2, `/api/v1/drafts?case_id=${caseC2.snapshot.case_id}`, 200);
      assert.deepEqual(operator2C2Drafts.drafts, []);
      const viewerDrafts = await call<{ drafts: DraftView[] }>(reader, '/api/v1/drafts', 200);
      assert.deepEqual(viewerDrafts.drafts, []);
      await assert.rejects(pool.query(
        `UPDATE p10_draft_requests SET request='{}'::jsonb WHERE lab_id='copperline'`), /immutable/);
    });

    let handoff: HandoffView;
    await t.test('shift handoff: structured snapshot, receiver acknowledgement, immutable record', async () => {
      await pool.query(`
        INSERT INTO p09_payments(lab_id,business_payment_ref,org_id,kill_bill_invoice_id,case_id,
          amount_minor,currency,kill_bill_payment_status,formance_settlement_status,
          erpnext_mirror_status,workflow_status,needs_reconciliation,reconciliation_reason,settle_at)
        VALUES
          ('copperline','pay-p10-unresolved','org-a','kb-inv-p10-1',$1::uuid,12000,'USD','UNKNOWN',
           'NEEDS_RECONCILIATION','NEEDS_RECONCILIATION','needs_reconciliation',true,
           'payment_status_unknown_after_recheck', now() + interval '1 hour'),
          ('copperline','pay-p10-settled','org-a','kb-inv-p10-2',$1::uuid,9000,'USD','SUCCESS',
           'SETTLED','RECONCILED','settled',false,null, now() - interval '1 hour')`,
      [caseG.snapshot.case_id]);

      const input: HandoffInput = {
        v: '1.0', request_id: 'p10-handoff-1', receiver_principal_id: 'operator2',
        notes: 'Shift change: watch the changed-payee invoice, the pending wider hold and the payment reconciliation.',
      };
      handoff = await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: input,
      }, 200);
      assert.ok(Value.Check(HandoffView, handoff));
      assert.equal(handoff.created_by, 'analyst');
      assert.equal(handoff.receiver_principal_id, 'operator2');
      assert.equal(handoff.acknowledged, false);
      assert.equal(handoff.acknowledgement, null);
      assert.equal(handoff.notes, input.notes);
      assert.deepEqual(await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: input,
      }, 200), handoff);
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: { ...input, notes: 'Different notes under the same request id.' },
      }, 409, 'request_conflict');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: { ...input, request_id: 'p10-handoff-bad-receiver', receiver_principal_id: 'nobody' },
      }, 422, 'invalid_receiver');

      const openNow = await pool.query<{
        case_id: string; revision: number; owner: string; org_id: string; native_invoice_id: string;
      }>(`SELECT case_id::text AS case_id, revision, owner, org_id, native_invoice_id
          FROM cases WHERE lab_id='copperline' AND status='open' ORDER BY opened_at, case_id`);
      assert.deepEqual(
        handoff.open_cases.map((item) => ({
          case_id: item.case_id, revision: item.revision, owner: item.owner,
          org_id: item.org_id, native_invoice_id: item.native_invoice_id,
        })),
        openNow.rows.map((row) => ({
          case_id: row.case_id, revision: row.revision, owner: row.owner,
          org_id: row.org_id, native_invoice_id: row.native_invoice_id,
        })));
      assert.ok(handoff.open_cases.every((item) => Value.Check(HandoffOpenCase, item)));

      assert.equal(handoff.waiting_decisions.length, 1);
      assert.deepEqual(handoff.waiting_decisions[0], {
        action_id: waitingActionId, case_id: caseG.snapshot.case_id,
        capability: 'bill.batch_hold', status: 'awaiting_decision', revision: 1,
        requested_at: handoff.waiting_decisions[0]?.requested_at, requested_by: 'analyst',
      });
      assert.ok(handoff.waiting_decisions[0]?.requested_at);
      assert.equal(handoff.pauses.global, null);
      assert.ok(handoff.pauses.cases.some((item) =>
        item.case_id === caseT.snapshot.case_id && item.paused_by === 'operator2'));
      assert.ok(handoff.pauses.cases.some((item) =>
        item.case_id === caseC2.snapshot.case_id && item.paused_by === 'operator2'));
      assert.deepEqual(handoff.active_grants.map((item) => item.grant_id),
        ['grant-flight', 'grant-precedent', 'grant-takeover']);
      assert.ok(handoff.active_grants.every((item) => Value.Check(StandingGrant, item)));
      const precedentGrant = handoff.active_grants.find((item) => item.grant_id === 'grant-precedent');
      assert.equal(precedentGrant?.revision, 2);
      assert.equal(precedentGrant?.limit.max_amount, 1000);
      assert.equal(precedentGrant?.valid_until, '2026-12-22T05:45:00.000Z');

      assert.equal(handoff.unresolved_reconciliations.length, 1);
      const reconciliation = handoff.unresolved_reconciliations[0];
      assert.ok(reconciliation);
      assert.equal(reconciliation.business_payment_ref, 'pay-p10-unresolved');
      assert.equal(reconciliation.case_id, caseG.snapshot.case_id);
      assert.equal(reconciliation.org_id, 'org-a');
      assert.equal(reconciliation.amount_minor, 12000);
      assert.equal(reconciliation.currency, 'USD');
      assert.equal(reconciliation.workflow_status, 'needs_reconciliation');
      assert.equal(reconciliation.reconciliation_reason, 'payment_status_unknown_after_recheck');

      // Only the named receiver may acknowledge; the record itself stays immutable.
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-ack-creator' },
      }, 403, 'receiver_required');
      await refuse(reader, {
        method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-ack-viewer' },
      }, 403, 'membership_required');
      await refuse(outsider, {
        method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-ack-outsider' },
      }, 404, 'handoff_not_found');
      const ackInput = { v: '1.0', request_id: 'p10-ack-1' } as const;
      const acknowledged = await call<HandoffView>(operator2, {
        method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
        payload: ackInput,
      }, 200);
      assert.ok(Value.Check(HandoffView, acknowledged));
      assert.equal(acknowledged.acknowledged, true);
      assert.equal(acknowledged.acknowledgement?.acknowledged_by, 'operator2');
      assert.ok(acknowledged.acknowledgement?.acknowledged_at);
      assert.deepEqual(acknowledged.open_cases, handoff.open_cases);
      assert.deepEqual(acknowledged.notes, handoff.notes);
      assert.deepEqual(await call<HandoffView>(operator2, {
        method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
        payload: ackInput,
      }, 200), acknowledged);
      await refuse(operator2, {
        method: 'POST', url: `/api/v1/handoffs/${handoff.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-ack-2' },
      }, 409, 'already_acknowledged');
      assert.deepEqual(await call<HandoffView>(
        reader, `/api/v1/handoffs/${handoff.handoff_id}`, 200), acknowledged);
      const listed = await call<HandoffsRead>(reader, '/api/v1/handoffs', 200);
      assert.ok(Value.Check(HandoffsRead, listed));
      assert.equal(listed.handoffs.length, 1);
      assert.deepEqual(listed.handoffs[0], acknowledged);
      await assert.rejects(pool.query(
        `UPDATE p10_handoffs SET result='{}'::jsonb WHERE lab_id='copperline'`), /immutable/);
      await assert.rejects(pool.query(
        `UPDATE p10_handoff_acks SET request='{}'::jsonb WHERE lab_id='copperline'`), /immutable/);
      handoff = acknowledged;
    });

    await t.test('shift handoff next checks: exact open case, active owner, UTC due and receiver readback', async () => {
      // One open case from the live lab snapshot and one closed case explicitly
      // prepared for the open-case rule.
      const { rows: openRows } = await pool.query<{ case_id: string }>(`
        SELECT case_id::text AS case_id FROM cases
        WHERE lab_id='copperline' AND status='open' ORDER BY opened_at, case_id LIMIT 1`);
      const openCaseId = openRows[0]?.case_id;
      assert.ok(openCaseId);
      const closedCase = await openCase('PI-NEXT-CLOSED-0001', 'p10-open-next-closed');
      await pool.query(
        "UPDATE cases SET status='resolved' WHERE lab_id='copperline' AND case_id=$1::uuid",
        [closedCase.snapshot.case_id]);
      const otherObservation = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' }, record('PI-OTHER-NEXT'));
      const otherCase = await call<CaseSnapshot>(outsider, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'p10-other-next-open', evidence_ref: otherObservation.ref },
      }, 201);

      await pool.query(`
        INSERT INTO memberships(lab_id, principal_id, role) VALUES
          ('copperline','next-owner','operator'), ('copperline','revoked-owner','operator')
        ON CONFLICT (lab_id, principal_id) DO NOTHING`);
      await pool.query(`
        UPDATE memberships SET revoked_at=now()
        WHERE lab_id='copperline' AND principal_id='revoked-owner'`);

      const check = {
        case_id: openCaseId,
        summary: 'Confirm Finance received the supplier callback and check the hold readback.',
        owner_principal_id: 'operator2',
        due_at: '2026-12-22T07:00:00.000Z',
      };
      // This case is in the same snapshot and named by a legacy handoff's notes,
      // but no next check names it; only explicit next_checks create a link.
      const otherOpen = await openCase('PI-NEXT-OTHER-0002', 'p10-open-next-other');
      const nextInput: HandoffInput = {
        v: '1.0', request_id: 'p10-handoff-next-1', receiver_principal_id: 'operator2',
        notes: 'Night shift: confirm the supplier callback and the hold readback.',
        next_checks: [check],
      };
      const handoffNext = await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: nextInput,
      }, 200);
      assert.ok(Value.Check(HandoffView, handoffNext));
      assert.deepEqual(handoffNext.next_checks, [check]);
      assert.equal(Object.keys(handoffNext).length, 15);
      assert.equal(Object.hasOwn(handoff, 'next_checks'), false);
      assert.equal(handoffNext.open_cases.some((item) => item.case_id === otherOpen.snapshot.case_id), true);
      const legacyMention = await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: {
          v: '1.0', request_id: 'p10-handoff-next-legacy-mention',
          receiver_principal_id: 'operator2',
          notes: `Watch case ${openCaseId} and ${otherOpen.snapshot.case_id} while the shift changes.`,
        },
      }, 200);
      assert.equal(Object.hasOwn(legacyMention, 'next_checks'), false);
      assert.equal(legacyMention.open_cases.some((item) => item.case_id === openCaseId), true);

      const stored = await pool.query<{
        result: HandoffView; request: { next_checks?: unknown };
      }>(`
        SELECT result, request FROM p10_handoffs
        WHERE lab_id='copperline' AND handoff_id=$1`, [handoffNext.handoff_id]);
      assert.equal(stored.rows.length, 1);
      assert.deepEqual(stored.rows[0]?.result.next_checks, [check]);
      assert.deepEqual(stored.rows[0]?.request.next_checks, [check]);
      const legacyStored = await pool.query<{ result: Record<string, unknown> }>(`
        SELECT result FROM p10_handoffs
        WHERE lab_id='copperline' AND handoff_id=$1`, [handoff.handoff_id]);
      assert.equal(Object.hasOwn(legacyStored.rows[0]!.result, 'next_checks'), false);

      // The named receiver reads the exact case check back through the existing
      // P10 path; manual v1 reads keep the closed legacy projection.
      const receiverActor = { labId: 'copperline', principalId: 'operator2' } as const;
      const fullRead = await intervene.getHandoff(receiverActor, handoffNext.handoff_id);
      assert.deepEqual(fullRead, handoffNext);
      const fullList = await intervene.listHandoffs(receiverActor);
      assert.ok(Value.Check(HandoffsRead, fullList));
      assert.deepEqual(
        fullList.handoffs.find((item) => item.handoff_id === handoffNext.handoff_id), handoffNext);
      assert.equal(fullRead.open_cases.some((item) => item.case_id === check.case_id), true);
      assert.equal(fullRead.next_checks?.[0]?.case_id, openCaseId);

      // The case-history read links only the handoff whose recorded next check
      // names the exact case. Snapshot membership and notes do not link it, and
      // the other case in the same handoff snapshot does not inherit this check.
      const linkedExpected: CaseHandoffNextCheck = {
        handoff_id: handoffNext.handoff_id,
        created_by: 'analyst',
        receiver_principal_id: 'operator2',
        created_at: handoffNext.created_at,
        acknowledged: false,
        acknowledgement: null,
        next_check: check,
      };
      assert.ok(Value.Check(CaseHandoffNextCheck, linkedExpected));
      const linked = await intervene.handoffNextChecksForCase(receiverActor, openCaseId);
      assert.ok(Value.Check(CaseHandoffNextChecksRead, linked));
      assert.deepEqual(linked, {
        v: '1.0', lab_id: 'copperline', case_id: openCaseId,
        handoff_next_checks: [linkedExpected],
      });
      assert.deepEqual(
        await intervene.handoffNextChecksForCase({ labId: 'copperline', principalId: 'viewer' }, openCaseId),
        linked);
      assert.deepEqual(
        await intervene.handoffNextChecksForCase(receiverActor, otherOpen.snapshot.case_id),
        { v: '1.0', lab_id: 'copperline', case_id: otherOpen.snapshot.case_id, handoff_next_checks: [] });
      const directRefuse = async (
        actor: { labId: string; principalId: string }, caseId: string, status: number, code: string,
      ) => {
        await assert.rejects(
          intervene.handoffNextChecksForCase(actor, caseId),
          (error: unknown) => error instanceof Rejection && error.status === status && error.code === code,
          `${caseId}: ${code}`);
      };
      await directRefuse(receiverActor, 'bad case id', 422, 'invalid_case_id');
      await directRefuse(receiverActor, '11111111-1111-4111-8111-111111111111', 404, 'case_not_found');
      await directRefuse({ labId: 'copperline', principalId: 'nobody' }, openCaseId, 403, 'membership_required');
      await directRefuse({ labId: 'other-lab', principalId: 'outsider' }, openCaseId, 404, 'case_not_found');
      await directRefuse(receiverActor, otherCase.case_id, 404, 'case_not_found');

      const manualList = await call<HandoffsReadV1>(operator2, '/api/v1/handoffs', 200);
      assert.ok(Value.Check(HandoffsReadV1, manualList));
      const projected = manualList.handoffs.find((item) => item.handoff_id === handoffNext.handoff_id);
      assert.ok(projected);
      assert.equal(Object.keys(projected).length, 14);
      assert.equal(Object.hasOwn(projected, 'next_checks'), false);
      const manualOne = await call<HandoffV1View>(
        operator2, `/api/v1/handoffs/${handoffNext.handoff_id}`, 200);
      assert.ok(Value.Check(HandoffV1View, manualOne));
      assert.equal(Object.keys(manualOne).length, 14);
      assert.equal(Object.hasOwn(manualOne, 'next_checks'), false);

      const manualAck = await call<HandoffV1View>(operator2, {
        method: 'POST', url: `/api/v1/handoffs/${handoffNext.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-handoff-next-ack' },
      }, 200);
      assert.equal(manualAck.acknowledged, true);
      assert.equal(Object.keys(manualAck).length, 14);
      assert.equal(Object.hasOwn(manualAck, 'next_checks'), false);
      const ackedRead = await intervene.getHandoff(receiverActor, handoffNext.handoff_id);
      assert.equal(ackedRead.acknowledged, true);
      assert.deepEqual(ackedRead.next_checks, [check]);
      const linkedAcked = await intervene.handoffNextChecksForCase(receiverActor, openCaseId);
      assert.deepEqual(linkedAcked.handoff_next_checks, [{
        ...linkedExpected,
        acknowledged: true,
        acknowledgement: ackedRead.acknowledgement,
      }]);

      const countHandoffs = async () => (await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM p10_handoffs WHERE lab_id='copperline'`)).rows[0]!.n;
      const beforeBad = await countHandoffs();
      const bad = (requestId: string, nextChecks: unknown) => ({
        method: 'POST' as const, url: '/api/v1/handoffs',
        payload: {
          v: '1.0', request_id: requestId, receiver_principal_id: 'operator2',
          notes: 'Reject this handoff.', next_checks: nextChecks,
        },
      });
      const unknownCase = '11111111-1111-4111-8111-111111111111';
      await refuse(analyst, bad('p10-next-unknown-case', [{ ...check, case_id: unknownCase }]),
        422, 'invalid_next_check_case');
      await refuse(analyst, bad('p10-next-other-lab', [{ ...check, case_id: otherCase.case_id }]),
        422, 'invalid_next_check_case');
      await refuse(analyst, bad('p10-next-closed-case', [{ ...check, case_id: closedCase.snapshot.case_id }]),
        422, 'invalid_next_check_case');
      await refuse(analyst, bad('p10-next-duplicate',
        [{ ...check, owner_principal_id: 'next-owner' }, { ...check, owner_principal_id: 'operator2' }]),
        422, 'invalid_next_check');
      await refuse(analyst, bad('p10-next-bad-date',
        [{ ...check, due_at: '2026-02-30T07:00:00.000Z' }]), 422, 'invalid_next_check');
      await refuse(analyst, bad('p10-next-offset-date',
        [{ ...check, due_at: '2026-12-22T07:00:00+00:00' }]), 422, 'invalid_contract');
      await refuse(analyst, bad('p10-next-revoked-owner',
        [{ ...check, owner_principal_id: 'revoked-owner' }]), 422, 'invalid_owner');
      await refuse(analyst, bad('p10-next-unknown-owner',
        [{ ...check, owner_principal_id: 'ghost-owner' }]), 422, 'invalid_owner');
      await refuse(analyst, bad('p10-next-extra-key',
        [{ ...check, extra: 'not allowed' }]), 422, 'invalid_contract');
      assert.equal(await countHandoffs(), beforeBad);

      // Replay returns the stored snapshot even after its named owner is later
      // revoked; changed content under the same request id conflicts, and the
      // stored handoff and next checks remain immutable.
      const replayCheck = { ...check, owner_principal_id: 'next-owner' };
      const replayInput: HandoffInput = {
        v: '1.0', request_id: 'p10-handoff-next-replay',
        receiver_principal_id: 'operator2',
        notes: 'Replay must keep the recorded next check snapshot.',
        next_checks: [replayCheck],
      };
      const replayHandoff = await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: replayInput,
      }, 200);
      await pool.query(`
        UPDATE memberships SET revoked_at=now()
        WHERE lab_id='copperline' AND principal_id='next-owner'`);
      assert.deepEqual(await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: replayInput,
      }, 200), replayHandoff);
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: {
          ...replayInput,
          next_checks: [{ ...replayCheck, summary: 'Changed check under the same request id.' }],
        },
      }, 409, 'request_conflict');
      const replayRead = await intervene.getHandoff(receiverActor, replayHandoff.handoff_id);
      assert.deepEqual(replayRead.next_checks, [replayCheck]);
      await assert.rejects(pool.query(`
        UPDATE p10_handoffs
        SET result = jsonb_set(result, '{next_checks,0,summary}', '"rewritten"')
        WHERE lab_id='copperline' AND handoff_id=$1`, [replayHandoff.handoff_id]), /immutable/);
    });

    await t.test('shift handoff brief: busy multi-case facts, exact sources, readback, replay and refusal', async () => {
      const receiverActor = { labId: 'copperline', principalId: 'operator2' } as const;
      const briefCaseA = await openCase('PI-BRIEF-A-0001', 'p10-brief-open-a');
      const attachedObs = await store.ingest(connector, record('PI-BRIEF-A-ATTACHED', '-attached'));
      const citedObs = await store.ingest(connector, record('PI-BRIEF-A-CITED', '-cited'));
      const unlinkedObs = await store.ingest(connector, record('PI-BRIEF-UNLINKED'));
      const briefCaseB = await openCase('PI-BRIEF-B-0002', 'p10-brief-open-b');
      const closedBriefCase = await openCase('PI-BRIEF-CLOSED-0003', 'p10-brief-open-closed');
      await pool.query(
        "UPDATE cases SET status='resolved' WHERE lab_id='copperline' AND case_id=$1::uuid",
        [closedBriefCase.snapshot.case_id]);
      const otherObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' }, record('PI-BRIEF-OTHER-0001'));
      const otherCase = await call<CaseSnapshot>(outsider, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'p10-brief-other-open', evidence_ref: otherObs.ref },
      }, 201);
      await pool.query(`
        INSERT INTO memberships(lab_id, principal_id, role) VALUES
          ('copperline','brief-owner','operator')
        ON CONFLICT (lab_id, principal_id) DO NOTHING`);

      // A case's linked source records include its opening evidence, an exact
      // attached record, and a record cited by a finding written on that case.
      const attached = await call<CaseSnapshot>(analyst, {
        method: 'POST', url: `/api/v1/cases/${briefCaseA.snapshot.case_id}/changes`,
        payload: {
          v: '1.0', request_id: 'p10-brief-attach', expected_revision: 0,
          kind: 'attach', evidence_ref: attachedObs.ref, note: 'Attached record for the shift brief.',
        },
      }, 200);
      assert.ok(attached.evidence_refs.includes(attachedObs.ref));
      const finding = await call<FindingView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${briefCaseA.snapshot.case_id}/findings`,
        payload: {
          v: '1.0', request_id: 'p10-brief-finding',
          subject: 'Changed supplier payee on the held invoice',
          observed_behavior: 'Billing shows a changed payee on PI-BRIEF-A-0001 pending a wider hold.',
          severity: 'high',
          why: 'Finance may release a changed-payee invoice without confirming the callback.',
          contrary_evidence: [],
          uncertainty: 'The callback receipt has not been read back.',
          evidence_refs: [citedObs.ref],
        },
      }, 200);
      assert.ok(finding.evidence_refs.includes(citedObs.ref));

      const notes = ('Manual shift note. '.repeat(120)).slice(0, 2000);
      assert.equal(notes.length, 2000);
      const briefA: HandoffBrief = {
        case_id: briefCaseA.snapshot.case_id,
        question: '  Did Finance mean to release the changed-payee invoice, and who owns the callback check?\nSecond line kept exactly.  ',
        last_effect: 'Hold still present on the invoice at the last recorded read; supplier callback not yet confirmed by Finance.',
        last_effect_at: '2026-12-22T05:53:00.000Z',
        risk: 'Releasing the hold before Finance confirms the callback could pay a changed supplier payee.',
        unknowns: 'Callback receipt is not recorded; no newer independent invoice read exists after 05:53 UTC.',
        decision_ids: [],
        recommendation: 'Keep the hold, confirm the callback with Finance, then recheck the invoice readback.',
        source_refs: [briefCaseA.ref, attachedObs.ref, citedObs.ref],
      };
      const briefB: HandoffBrief = {
        case_id: briefCaseB.snapshot.case_id,
        question: 'Should the second invoice stay paused while the payee check is open?',
        last_effect: null,
        last_effect_at: null,
        risk: 'A second invoice may share the changed payee and wait for the same decision.',
        unknowns: 'No effect has been recorded on this case yet.',
        decision_ids: [],
        recommendation: 'Check the billing dispute queue after the first decision is recorded.',
        source_refs: [briefCaseB.ref],
      };
      const briefG: HandoffBrief = {
        case_id: caseG.snapshot.case_id,
        question: 'Should the wider two-invoice hold be approved or narrowed?',
        last_effect: 'Case remains paused while the batch hold waits for a decision.',
        last_effect_at: '2026-12-22T05:54:00.000Z',
        risk: 'Two supplier payments may be delayed while the wider scope waits.',
        unknowns: 'Decision has not been recorded.',
        decision_ids: [waitingActionId],
        recommendation: 'Record the decision on the pending batch hold before midnight.',
        source_refs: [caseG.ref],
      };
      const brief = [briefA, briefB, briefG];
      const checks = [
        {
          case_id: briefCaseA.snapshot.case_id,
          summary: 'Confirm Finance received the supplier callback and recheck the hold readback.',
          owner_principal_id: 'operator2',
          due_at: '2026-12-22T08:00:00.000Z',
        },
        {
          case_id: briefCaseB.snapshot.case_id,
          summary: 'Check the billing queue for a second changed-payee invoice.',
          owner_principal_id: 'brief-owner',
          due_at: '2026-12-22T08:30:00.000Z',
        },
      ];
      const input: HandoffInput = {
        v: '1.0', request_id: 'p10-handoff-brief-1',
        receiver_principal_id: 'operator2', notes, next_checks: checks, brief,
      };
      const created = await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: input,
      }, 200);
      assert.ok(Value.Check(HandoffView, created));
      assert.equal(Object.keys(created).length, 16);
      assert.deepEqual(created.brief, brief);
      assert.deepEqual(created.next_checks, checks);
      assert.equal(created.notes, notes);
      assert.equal(Object.hasOwn(handoff, 'brief'), false);

      const stored = await pool.query<{
        result: HandoffView; request: { notes?: unknown; brief?: unknown; next_checks?: unknown };
      }>(`
        SELECT result, request FROM p10_handoffs
        WHERE lab_id='copperline' AND handoff_id=$1`, [created.handoff_id]);
      assert.equal(stored.rows.length, 1);
      assert.deepEqual(stored.rows[0]?.result.brief, brief);
      assert.deepEqual(stored.rows[0]?.request.brief, brief);
      assert.equal(stored.rows[0]?.request.notes, notes);
      assert.deepEqual(stored.rows[0]?.result.next_checks, checks);
      const legacyStored = await pool.query<{ result: Record<string, unknown> }>(`
        SELECT result FROM p10_handoffs
        WHERE lab_id='copperline' AND handoff_id=$1`, [handoff.handoff_id]);
      assert.equal(Object.hasOwn(legacyStored.rows[0]!.result, 'brief'), false);
      assert.equal(Object.hasOwn(legacyStored.rows[0]!.result, 'next_checks'), false);

      // Same request and exact brief replay; any edited text or reordered
      // sources under the same request id conflicts.
      assert.deepEqual(await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: input,
      }, 200), created);
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: {
          ...input,
          brief: [{ ...briefA, question: 'Edited question under the same request id.' }, briefB, briefG],
        },
      }, 409, 'request_conflict');
      await refuse(analyst, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: {
          ...input,
          brief: [{ ...briefA, source_refs: [briefCaseA.ref, citedObs.ref, attachedObs.ref] }, briefB, briefG],
        },
      }, 409, 'request_conflict');

      // Receiver and viewer read the exact brief back; another lab cannot read
      // the handoff and read-only members cannot acknowledge it.
      assert.deepEqual(await intervene.getHandoff(receiverActor, created.handoff_id), created);
      const listed = await intervene.listHandoffs(receiverActor);
      assert.ok(Value.Check(HandoffsRead, listed));
      assert.deepEqual(
        listed.handoffs.find((item) => item.handoff_id === created.handoff_id), created);
      assert.deepEqual(await intervene.getHandoff(
        { labId: 'copperline', principalId: 'viewer' }, created.handoff_id), created);
      await refuse(outsider, `/api/v1/handoffs/${created.handoff_id}`, 404, 'handoff_not_found');
      await refuse(analyst, {
        method: 'POST', url: `/api/v1/handoffs/${created.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-brief-ack-wrong' },
      }, 403, 'receiver_required');
      await refuse(reader, {
        method: 'POST', url: `/api/v1/handoffs/${created.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-brief-ack-viewer' },
      }, 403, 'membership_required');

      // Manual v1 reads keep the closed 14-key shape and omit the brief.
      const manualList = await call<HandoffsReadV1>(operator2, '/api/v1/handoffs', 200);
      assert.ok(Value.Check(HandoffsReadV1, manualList));
      const projected = manualList.handoffs.find((item) => item.handoff_id === created.handoff_id);
      assert.ok(projected);
      assert.equal(Object.keys(projected).length, 14);
      assert.equal(Object.hasOwn(projected, 'brief'), false);
      assert.equal(Object.hasOwn(projected, 'next_checks'), false);
      const manualOne = await call<HandoffV1View>(
        operator2, `/api/v1/handoffs/${created.handoff_id}`, 200);
      assert.ok(Value.Check(HandoffV1View, manualOne));
      assert.equal(Object.keys(manualOne).length, 14);
      assert.equal(Object.hasOwn(manualOne, 'brief'), false);
      assert.equal(manualOne.notes, notes);

      // Receiver acknowledgement keeps the exact brief on complete reads and
      // the legacy projection on manual v1 replies; retries stay idempotent.
      const manualAck = await call<HandoffV1View>(operator2, {
        method: 'POST', url: `/api/v1/handoffs/${created.handoff_id}/acknowledgements`,
        payload: { v: '1.0', request_id: 'p10-brief-ack-1' },
      }, 200);
      assert.ok(Value.Check(HandoffV1View, manualAck));
      assert.equal(manualAck.acknowledged, true);
      assert.equal(manualAck.acknowledgement?.acknowledged_by, 'operator2');
      assert.equal(Object.keys(manualAck).length, 14);
      assert.equal(Object.hasOwn(manualAck, 'brief'), false);
      assert.equal(Object.hasOwn(manualAck, 'next_checks'), false);
      const acked = await intervene.getHandoff(receiverActor, created.handoff_id);
      assert.ok(Value.Check(HandoffView, acked));
      assert.equal(acked.acknowledged, true);
      assert.deepEqual(acked.brief, brief);
      assert.deepEqual(acked.next_checks, checks);
      assert.equal(acked.notes, notes);
      assert.deepEqual(await intervene.acknowledgeHandoff(
        receiverActor, created.handoff_id, { v: '1.0', request_id: 'p10-brief-ack-1' }), acked);
      await assert.rejects(
        intervene.acknowledgeHandoff(receiverActor, created.handoff_id,
          { v: '1.0', request_id: 'p10-brief-ack-2' }),
        (error: unknown) => error instanceof Rejection && error.status === 409 &&
          error.code === 'already_acknowledged');

      // Replay after a referenced check owner is later revoked still returns
      // the stored brief, checks and acknowledgement state unchanged.
      await pool.query(`
        UPDATE memberships SET revoked_at=now()
        WHERE lab_id='copperline' AND principal_id='brief-owner'`);
      assert.deepEqual(await call<HandoffView>(analyst, {
        method: 'POST', url: '/api/v1/handoffs', payload: input,
      }, 200), acked);
      await assert.rejects(pool.query(`
        UPDATE p10_handoffs
        SET result = jsonb_set(result, '{brief,0,question}', '"rewritten"')
        WHERE lab_id='copperline' AND handoff_id=$1`, [created.handoff_id]), /immutable/);

      const countHandoffs = async () => (await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM p10_handoffs WHERE lab_id='copperline'`)).rows[0]!.n;
      const beforeBad = await countHandoffs();
      const attempt = (requestId: string, briefValue: unknown) => ({
        method: 'POST' as const, url: '/api/v1/handoffs',
        payload: {
          v: '1.0', request_id: requestId, receiver_principal_id: 'operator2',
          notes: 'Reject this brief handoff.', brief: briefValue,
        },
      });
      const { risk: _risk, ...briefWithoutRisk } = briefA;
      await refuse(analyst, attempt('p10-brief-bad-shape', 'not an array'),
        422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-missing', [briefWithoutRisk]),
        422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-extra', [{ ...briefA, extra: 'not allowed' }]),
        422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-long-question',
        [{ ...briefA, question: 'q'.repeat(401) }]), 422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-long-effect',
        [{ ...briefA, last_effect: 'e'.repeat(1001) }]), 422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-offset',
        [{ ...briefA, last_effect_at: '2026-12-22T05:53:00+00:00' }]), 422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-case-id',
        [{ ...briefA, case_id: 'bad case id' }]), 422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-decisions-limit',
        [{ ...briefA, decision_ids: Array.from({ length: 21 }, (_, index) => `act-${index}`) }]),
      422, 'invalid_contract');
      await refuse(analyst, attempt('p10-brief-bad-sources-limit',
        [{ ...briefA, source_refs: Array.from({ length: 21 },
          (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`) }]),
      422, 'invalid_contract');

      await refuse(analyst, attempt('p10-brief-dup-case',
        [briefA, { ...briefB, case_id: briefCaseA.snapshot.case_id }]), 422, 'invalid_brief');
      await refuse(analyst, attempt('p10-brief-effect-missing-time',
        [{ ...briefA, last_effect_at: null }]), 422, 'invalid_brief');
      await refuse(analyst, attempt('p10-brief-time-missing-effect',
        [{ ...briefB, last_effect: 'Recorded effect without its time.' }]), 422, 'invalid_brief');
      await refuse(analyst, attempt('p10-brief-bad-calendar',
        [{ ...briefA, last_effect_at: '2026-02-30T05:53:00.000Z' }]), 422, 'invalid_brief');
      await refuse(analyst, attempt('p10-brief-dup-decision',
        [{ ...briefG, decision_ids: [waitingActionId, waitingActionId] }]), 422, 'invalid_brief');
      await refuse(analyst, attempt('p10-brief-dup-source',
        [{ ...briefA, source_refs: [briefCaseA.ref, briefCaseA.ref] }]), 422, 'invalid_brief');

      const unknownCase = '11111111-1111-4111-8111-111111111111';
      await refuse(analyst, attempt('p10-brief-unknown-case',
        [{ ...briefA, case_id: unknownCase, decision_ids: [], source_refs: [] }]),
      422, 'invalid_brief_case');
      await refuse(analyst, attempt('p10-brief-closed-case',
        [{ ...briefA, case_id: closedBriefCase.snapshot.case_id, decision_ids: [],
          source_refs: [closedBriefCase.ref] }]), 422, 'invalid_brief_case');
      await refuse(analyst, attempt('p10-brief-cross-lab-case',
        [{ ...briefA, case_id: otherCase.case_id, decision_ids: [], source_refs: [otherObs.ref] }]),
      422, 'invalid_brief_case');
      await refuse(analyst, attempt('p10-brief-other-case-decision',
        [{ ...briefA, decision_ids: [waitingActionId] }]), 422, 'invalid_brief_decision');
      await refuse(analyst, attempt('p10-brief-unknown-decision',
        [{ ...briefA, decision_ids: ['act-does-not-exist'] }]), 422, 'invalid_brief_decision');
      await refuse(analyst, attempt('p10-brief-other-case-source',
        [{ ...briefA, source_refs: [briefCaseB.ref] }]), 422, 'invalid_brief_source');
      await refuse(analyst, attempt('p10-brief-unlinked-source',
        [{ ...briefA, source_refs: [unlinkedObs.ref] }]), 422, 'invalid_brief_source');
      await refuse(analyst, attempt('p10-brief-cross-lab-source',
        [{ ...briefA, source_refs: [otherObs.ref] }]), 422, 'invalid_brief_source');
      await refuse(analyst, attempt('p10-brief-missing-source',
        [{ ...briefA, source_refs: ['00000000-0000-4000-8000-000000000000'] }]),
      422, 'invalid_brief_source');
      await refuse(analyst, attempt('p10-brief-mixed-bad-source',
        [{ ...briefA, source_refs: [briefCaseA.ref, briefCaseB.ref, unlinkedObs.ref] }]),
      422, 'invalid_brief_source');

      // Another lab's writer cannot name this lab's case in its own brief.
      await refuse(outsider, {
        method: 'POST', url: '/api/v1/handoffs',
        payload: {
          v: '1.0', request_id: 'p10-brief-outsider', receiver_principal_id: 'outsider',
          notes: 'Cross-lab brief must be refused.', brief: [briefA],
        },
      }, 422, 'invalid_brief_case');
      // The service itself also rejects a malformed brief without an HTTP route.
      await assert.rejects(
        intervene.createHandoff(operator, {
          v: '1.0', request_id: 'p10-brief-direct-bad', receiver_principal_id: 'operator2',
          notes: 'Direct malformed brief.', brief: [{ ...briefA, question: '' }],
        }),
        (error: unknown) => error instanceof Rejection && error.status === 422 &&
          error.code === 'invalid_handoff');
      assert.equal(await countHandoffs(), beforeBad);
    });

    await t.test('stale and sustained thresholds stay distinct from pause, defender and waiting states', async () => {
      const caseS1 = await openCase('PI-AGENT-0001', 'p10-open-s1');
      // Pin the stored source read into the same fixed clock domain as this test's service clock.
      await pool.query(
        `UPDATE observations SET received_at = timestamptz '2026-12-22T05:00:00.000Z'
         WHERE lab_id='copperline' AND ref=$1::uuid`, [caseS1.ref]);
      const observation = await call<Observation>(
        reader, `/api/v1/observations/${caseS1.ref}`, 200);
      const receivedMs = Date.parse(observation.received_at);
      const waitingOnS1 = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseS1.snapshot.case_id}/requests`,
        payload: batchInput(erp, 'p10-s1-waiting-batch', caseS1.snapshot.case_id, 0,
          ['PI-AGENT-0001', 'PI-AGENT-0002']),
      }, 200);
      assert.equal(waitingOnS1.status, 'awaiting_decision');

      freshNow = new Date(receivedMs + 1000).toISOString();
      const initial = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.ok(Value.Check(CaseStateView, initial));
      assert.equal(initial.stale, false);
      assert.equal(initial.stale_after_seconds, 900);
      assert.equal(initial.source_read_at, observation.received_at);
      assert.equal(initial.incident.sustained, false);
      assert.equal(initial.incident.recurring, false);
      assert.equal(initial.incident.active_past_threshold, false);
      assert.deepEqual(initial.incident.basis, []);
      assert.equal(initial.incident.sustained_after_seconds, 3600);
      assert.ok(initial.incident.active_since);
      assert.equal(initial.worker_waiting_on_decision, true);
      assert.deepEqual(initial.waiting_action_ids, [waitingOnS1.action_id]);
      assert.equal(initial.local_pause, null);
      assert.equal(initial.global_pause, null);
      assert.equal(initial.defender_down, false);
      assert.equal(initial.defender_connection, 'manual');

      const actionInitial = await call<ActionStateView>(
        fresh, `/api/v1/actions/${waitingOnS1.action_id}/state`, 200);
      assert.ok(Value.Check(ActionStateView, actionInitial));
      assert.equal(actionInitial.action_status, 'awaiting_decision');
      assert.equal(actionInitial.action_revision, 1);
      assert.equal(actionInitial.stale, false);
      assert.equal(actionInitial.stale_after_seconds, 900);
      assert.equal(actionInitial.source_read_at, observation.received_at);
      assert.equal(actionInitial.local_pause, null);
      assert.equal(actionInitial.global_pause, null);

      // Threshold boundaries from the one config knob (config/p10-freshness.json).
      freshNow = new Date(receivedMs + 900 * 1000).toISOString();
      assert.equal((await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200)).stale, false);
      freshNow = new Date(receivedMs + 901 * 1000).toISOString();
      assert.equal((await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200)).stale, true);
      assert.equal((await call<ActionStateView>(
        fresh, `/api/v1/actions/${waitingOnS1.action_id}/state`, 200)).stale, true);

      const activeSinceMs = Date.parse(initial.incident.active_since!);
      freshNow = new Date(activeSinceMs + 3600 * 1000).toISOString();
      const boundaryState = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(boundaryState.incident.active_past_threshold, false);
      assert.equal(boundaryState.incident.sustained, false);
      freshNow = new Date(activeSinceMs + 3601 * 1000).toISOString();
      const sustainedState = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(sustainedState.incident.active_past_threshold, true);
      assert.equal(sustainedState.incident.sustained, true);
      assert.deepEqual(sustainedState.incident.basis, ['active_past_threshold']);

      // Recurring scope: a second case for the same organization, source and invoice is sustained.
      const caseS2 = await openCase('PI-AGENT-0001', 'p10-open-s2', '-b');
      await pool.query(
        `UPDATE observations SET received_at = timestamptz '2026-12-22T05:00:00.000Z'
         WHERE lab_id='copperline' AND ref=$1::uuid`, [caseS2.ref]);
      freshNow = new Date(receivedMs + 1000).toISOString();
      const recurringState = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(recurringState.incident.recurring, true);
      assert.equal(recurringState.incident.sustained, true);
      assert.equal(recurringState.incident.active_past_threshold, false);
      assert.deepEqual(recurringState.incident.basis, ['recurring_scope']);

      // Local pause is distinct from global pause, a down defender and a waiting worker.
      await call<{ cases: unknown[] }>(analyst, {
        method: 'POST', url: '/api/v1/pauses',
        payload: {
          v: '1.0', request_id: 'p10-pause-s2', kind: 'pause', scope: 'case',
          case_id: caseS2.snapshot.case_id, reason: 'Pausing S2 while reviewing the recurring scope.',
        },
      }, 200);
      const localOnly = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS2.snapshot.case_id}/state`, 200);
      assert.equal(localOnly.local_pause?.case_id, caseS2.snapshot.case_id);
      assert.equal(localOnly.local_pause?.paused_by, 'analyst');
      assert.equal(localOnly.global_pause, null);
      assert.equal(localOnly.worker_waiting_on_decision, false);
      assert.equal(localOnly.defender_down, false);

      await call<{ global: unknown }>(owner, {
        method: 'POST', url: '/api/v1/pauses',
        payload: {
          v: '1.0', request_id: 'p10-pause-global', kind: 'pause', scope: 'global',
          reason: 'Owner pauses all autonomous writes during the shift handoff.',
        },
      }, 200);
      const pausedEverywhere = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(pausedEverywhere.local_pause, null);
      assert.equal(pausedEverywhere.global_pause?.scope, 'global');
      assert.equal(pausedEverywhere.global_pause?.case_id, null);
      assert.equal(pausedEverywhere.global_pause?.paused_by, 'admin');
      assert.equal(pausedEverywhere.worker_waiting_on_decision, true);
      const bothPauses = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS2.snapshot.case_id}/state`, 200);
      assert.equal(bothPauses.local_pause?.case_id, caseS2.snapshot.case_id);
      assert.equal(bothPauses.global_pause?.scope, 'global');

      await call(owner, {
        method: 'POST', url: '/api/v1/pauses',
        payload: {
          v: '1.0', request_id: 'p10-resume-global', kind: 'resume', scope: 'global',
          reason: 'Owner resumes global automation after the handoff.',
        },
      }, 200);
      const globalOff = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(globalOff.local_pause, null);
      assert.equal(globalOff.global_pause, null);
      assert.equal(globalOff.worker_waiting_on_decision, true);
      await call(analyst, {
        method: 'POST', url: '/api/v1/pauses',
        payload: {
          v: '1.0', request_id: 'p10-resume-s2', kind: 'resume', scope: 'case',
          case_id: caseS2.snapshot.case_id, reason: 'Analyst resumes S2 after review.',
        },
      }, 200);

      // Defender down comes from the latest defender/tool-turn connection record.
      await pool.query(`
        INSERT INTO p08_tool_turns(lab_id,turn_id,case_id,agent_id,packet,connection,checked_at)
        VALUES ('copperline','p10-defender-down',$1::uuid,'p10-agent','{}'::jsonb,'disconnected',
          timestamptz '2026-12-22T04:00:00Z')`, [caseS1.snapshot.case_id]);
      const down = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(down.defender_down, true);
      assert.equal(down.defender_connection, 'disconnected');
      assert.equal(down.defender_checked_at, '2026-12-22T04:00:00.000Z');
      assert.equal(down.local_pause, null);
      assert.equal(down.global_pause, null);
      assert.equal(down.worker_waiting_on_decision, true);
      await pool.query(`
        INSERT INTO p08_tool_turns(lab_id,turn_id,case_id,agent_id,packet,connection,checked_at)
        VALUES ('copperline','p10-defender-up',$1::uuid,'p10-agent','{}'::jsonb,'connected',
          timestamptz '2026-12-22T04:05:00Z')`, [caseS1.snapshot.case_id]);
      const up = await call<CaseStateView>(
        fresh, `/api/v1/cases/${caseS1.snapshot.case_id}/state`, 200);
      assert.equal(up.defender_down, false);
      assert.equal(up.defender_connection, 'connected');
      assert.equal(up.defender_checked_at, '2026-12-22T04:05:00.000Z');

      // The earlier handoff snapshot did not move when new cases opened later.
      const reread = await call<HandoffView>(
        reader, `/api/v1/handoffs/${handoff.handoff_id}`, 200);
      assert.deepEqual(reread, handoff);
    });

    await erp.close();
  });
});
