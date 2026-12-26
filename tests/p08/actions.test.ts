import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  ActionView, AuthorityView, DefenderCaseTurnsRead, DefenderToolCatalog, DefenderToolTurnView,
  PauseStateView, StandingGrant,
  type ActionRequestInput, type ApprovalEvidence, type EnableGrantChange,
  type RevokeGrantChange, type ToolTurnPacket,
} from '../../packages/contracts/p08.js';
import type { P03Config } from '../../packages/contracts/p03.js';
import type { CaseSnapshot, SourceRecord } from '../../packages/contracts/v1.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { BoundedActions, runRecheckWorker } from '../../packages/p08/actions.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import { FixtureToolDefender, type FixtureToolPlan } from '../../packages/p08/fixture.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import {
  ERP_TOKENS, STAFF, ErpFixture, baseConfig, credentialSource, makeErpDocuments,
  staffConfig, type ErpDoc,
} from '../p03/fixture.js';

const COMPANY = 'Copperline Org A';
const TIME_ZONE = 'America/New_York';
const GRANT_ID = 'grant-hold-org-a';
const EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
];

type Client = ReturnType<typeof manualApi>;

function record(invoiceName: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceName },
    native_id: `ticket-${invoiceName}`,
    source_revision: 1,
    occurred_at: '2026-12-22T04:30:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: 120000, currency: 'USD' },
  };
}

function configA(erpBaseUrl: string): P03Config {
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
  docs.push(
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0001', bill_no: 'SUP-W1001', grand_total: 210, outstanding_amount: 210,
      modified: '2026-12-19 09:17:00.333444',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0002', bill_no: 'SUP-W1002', grand_total: 220, outstanding_amount: 220,
      modified: '2026-12-19 09:18:00.444555',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0003', bill_no: 'SUP-W1003', grand_total: 230, outstanding_amount: 230,
      modified: '2026-12-19 09:19:00.555666',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0004', bill_no: 'SUP-W1004', grand_total: 240, outstanding_amount: 240,
      modified: '2026-12-19 09:20:00.666777',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0005', bill_no: 'SUP-W1005', grand_total: 250, outstanding_amount: 250,
      modified: '2026-12-19 09:21:00.777888',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0006', bill_no: 'SUP-W1006', grand_total: 260, outstanding_amount: 260,
      modified: '2026-12-19 09:22:00.888999',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0007', bill_no: 'SUP-W1007', grand_total: 270, outstanding_amount: 270,
      modified: '2026-12-19 09:23:00.999111',
    },
    {
      ...structuredClone(template),
      name: 'PI-WIDE-0008', bill_no: 'SUP-W1008', grand_total: 280, outstanding_amount: 280,
      modified: '2026-12-19 09:24:00.111222',
    },
    {
      ...structuredClone(template),
      name: 'PI-AGENT-0001', bill_no: 'SUP-AG1001', grand_total: 310, outstanding_amount: 310,
      modified: '2026-12-19 09:25:00.222333',
    },
    {
      ...structuredClone(template),
      name: 'PI-AGENT-0002', bill_no: 'SUP-AG1002', grand_total: 320, outstanding_amount: 320,
      modified: '2026-12-19 09:26:00.333444',
    },
    {
      ...structuredClone(template),
      name: 'PI-AGENT-0003', bill_no: 'SUP-AG1003', grand_total: 330, outstanding_amount: 330,
      modified: '2026-12-19 09:27:00.444555',
    },
    {
      ...structuredClone(template),
      name: 'PI-AGENT-0004', bill_no: 'SUP-AG1004', grand_total: 340, outstanding_amount: 340,
      modified: '2026-12-19 09:28:00.555666',
    },
  );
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
  return {
    read({ org_id, invoice_name }) {
      return map.get(`${org_id}:${invoice_name}`) ?? null;
    },
  };
}

function clock(start = '2026-12-22T05:00:00.000Z') {
  let next = Date.parse(start);
  return {
    now: () => new Date(next++).toISOString(),
    advanceTo(iso: string) { next = Date.parse(iso); },
  };
}

function grantInput(
  requestId: string,
  targetRef: string,
  overrides: Partial<EnableGrantChange> = {},
): EnableGrantChange {
  return {
    v: '1.0', request_id: requestId, kind: 'enable_grant', expected_revision: 0,
    grant_id: GRANT_ID, action: 'bill.hold', org_id: 'org-a',
    invoice_class: 'supplier_invoice', allowed_targets: [targetRef],
    exclusions: [...EXCLUSIONS],
    evidence_condition: 'approval_payee_mismatch_at_current_revision',
    limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
    allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
    valid_from: '2026-12-22T04:00:00.000Z', valid_until: '2026-12-22T06:00:00.000Z',
    reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
    expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
    ...overrides,
  };
}

function revokeInput(requestId: string, expectedRevision: number, grantId = GRANT_ID): RevokeGrantChange {
  return {
    v: '1.0', request_id: requestId, kind: 'revoke_grant',
    expected_revision: expectedRevision, grant_id: grantId,
    reason: 'Analyst revoked the standing grant before dispatch.',
  };
}

function holdInput(
  erp: ErpFixture,
  requestId: string,
  caseId: string,
  expectedCaseRevision: number,
  targetName: string,
  overrides: Partial<ActionRequestInput> = {},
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

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

test('P08 local bounded action: standing grant hold, waiting wider action and revoked/stale/expired refusal', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP08(pool);
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 },
        { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }]);
    await pool.query(`INSERT INTO memberships VALUES ('copperline','operator2','operator')`);

    const erp = makeErp();
    await erp.start();
    const approvals = approvalSource(erp);
    const time = clock();
    let hook: ((view: ActionView) => void | Promise<void>) | undefined;
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentials(), approvals,
      now: time.now,
      beforeDispatch: async (view) => { if (hook) await hook(view); },
    });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const reader = client(viewer);
    const outsider = client({ labId: 'other-lab', principalId: 'outsider' });
    const noMembership = client({ labId: 'copperline', principalId: 'nobody' });
    const operator2 = client({ labId: 'copperline', principalId: 'operator2' });
    const serviceLess = manualApi(store, operator);
    const clients = [analyst, owner, reader, outsider, noMembership, operator2, serviceLess];

    const ingestAndOpen = async (invoiceName: string, requestId: string): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(invoiceName));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };

    try {
      await t.test('migration, roles, empty authority and service wiring', async () => {
        assert.equal((await serviceLess.inject('/api/v1/authority')).statusCode, 503);
        assert.equal((await serviceLess.inject('/api/v1/actions')).statusCode, 503);
        const empty = await call<AuthorityView>(reader, '/api/v1/authority', 200);
        assert.deepEqual(empty, { v: '1.0', lab_id: 'copperline', grants: [] });
        assert.equal((await noMembership.inject('/api/v1/authority')).statusCode, 403);
        assert.equal((await outsider.inject('/api/v1/authority')).statusCode, 200);

        const denied = await reader.inject({
          method: 'POST', url: '/api/v1/authority/changes', payload: grantInput('viewer-grant', 'org-a:ap:PI-DUP-0001'),
        });
        assert.equal(denied.statusCode, 403);
        const operatorEnable = await analyst.inject({
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('operator-grant', 'org-a:ap:PI-DUP-0001'),
        });
        assert.equal(operatorEnable.statusCode, 403);
        assert.deepEqual(operatorEnable.json(), { error: 'owner_required' });
        assert.deepEqual((await call<AuthorityView>(owner, '/api/v1/authority', 200)).grants, []);
        assert.equal((await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p08_authority_grants WHERE lab_id=$1`,
          ['copperline'])).rows[0]?.n, 0);
        assert.equal((await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p08_authority_changes
           WHERE lab_id=$1 AND request_id=$2`,
          ['copperline', 'operator-grant'])).rows[0]?.n, 0);
        const wrongExclusions = await owner.inject({
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('bad-grant', 'org-a:ap:PI-DUP-0001', { exclusions: ['batch_action'] }),
        });
        assert.equal(wrongExclusions.statusCode, 422);
        assert.deepEqual(wrongExclusions.json(), { error: 'invalid_authority_change' });

        const granted = await call<StandingGrant>(owner, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('grant-enable-1', 'org-a:ap:PI-DUP-0001'),
        }, 200);
        assert.ok(Value.Check(StandingGrant, granted));
        assert.equal(granted.revision, 1);
        assert.equal(granted.status, 'active');
        assert.equal(granted.grant_owner, 'admin');
        assert.equal(granted.revoked, null);
        const replay = await call<StandingGrant>(owner, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('grant-enable-1', 'org-a:ap:PI-DUP-0001'),
        }, 200);
        assert.deepEqual(replay, granted);
        const conflict = await owner.inject({
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('grant-enable-1', 'org-a:ap:PI-DUP-0001', {
            limit: { max_targets: 1, max_amount: 4000, currency: 'USD' },
          }),
        });
        assert.equal(conflict.statusCode, 409);
        assert.deepEqual(conflict.json(), { error: 'request_conflict' });
      });

      const normalCase = await ingestAndOpen('PI-DUP-0001', 'open-case-normal');

      await t.test('standing grant: permission checked at dispatch, one invoice held, readback and impact recorded, idempotent replay', async () => {
        assert.equal(normalCase.revision, 0);
        assert.equal(erp.applyAttempts, 0);
        let seen: { status: string; authorization: unknown; targetCount: number; applyAttempts: number } | undefined;
        hook = async (view) => {
          const stored = await call<ActionView>(reader, `/api/v1/actions/${view.action_id}`, 200);
          seen = {
            status: stored.status, authorization: stored.authorization,
            targetCount: stored.targets.length, applyAttempts: erp.applyAttempts,
          };
          assert.equal(erp.applyAttempts, 0, 'dispatch must not call the native workflow before the authority check');
          assert.equal(stored.status, 'requested');
          assert.equal(stored.authorization, null);
          assert.equal(stored.targets.length, 0);
        };
        const input = holdInput(erp, 'p08-normal-hold', normalCase.case_id, normalCase.revision, 'PI-DUP-0001');
        const executed = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${normalCase.case_id}/requests`, payload: input,
        }, 200);
        hook = undefined;
        assert.ok(Value.Check(ActionView, executed));
        assert.equal(seen?.status, 'requested');
        assert.equal(seen?.authorization, null);
        assert.equal(seen?.targetCount, 0);
        assert.equal(seen?.applyAttempts, 0);

        assert.equal(executed.status, 'executed', JSON.stringify(executed));
        assert.equal(executed.reason, null);
        assert.equal(executed.request.capability, 'bill.hold');
        assert.deepEqual(executed.request.target_revisions, [
          { invoice_name: 'PI-DUP-0001', expected_revision: input.expected_target_revision },
        ]);
        assert.deepEqual(executed.request.evidence_refs.length, 1);
        assert.ok(executed.authorization && executed.authorization.kind === 'standing_grant');
        assert.deepEqual(executed.authorization, {
          kind: 'standing_grant', grant_id: GRANT_ID, grant_revision: 1,
          action: 'bill.hold', checked_at: executed.authorization.checked_at,
        });
        assert.ok(Number.isFinite(Date.parse(executed.authorization.checked_at)));
        assert.equal(executed.targets.length, 1);
        const target = executed.targets[0]!;
        assert.equal(target.target_ref, 'org-a:ap:PI-DUP-0001');
        assert.equal(target.invoice_name, 'PI-DUP-0001');
        assert.equal(target.outcome, 'held');
        assert.equal(target.workflow_action, 'Approve Hold');
        assert.equal(target.approval_ref, 'approval-PI-DUP-0001');
        assert.equal(target.approval_invoice_revision, input.expected_target_revision);
        assert.equal(target.before?.on_hold, false);
        assert.equal(target.after?.on_hold, true);
        assert.equal(target.after?.workflow_state, 'Approved Hold');
        assert.equal(target.after?.modified_by, 'fixture-finance');
        assert.equal(target.after?.outstanding_amount, target.before?.outstanding_amount);
        assert.equal(target.after?.grand_total, target.before?.grand_total);
        assert.equal(target.after?.supplier, target.before?.supplier);
        assert.equal(target.after?.bill_no, target.before?.bill_no);
        assert.ok(target.completed_at);

        assert.ok(executed.protection);
        assert.equal(executed.protection.peer_ref, 'org-a:ap:PI-LEGIT-0001');
        assert.equal(executed.protection.peer_unpaid_payable, true);
        assert.equal(executed.protection.business_health, 'healthy');
        const protection = executed.protection.targets[0]!;
        assert.equal(protection.held, true);
        assert.equal(protection.on_hold, true);
        assert.equal(protection.workflow_state, 'Approved Hold');
        assert.equal(protection.outstanding_unchanged, true);
        assert.equal(protection.attributed_to_actor, true);
        assert.equal(protection.readback.name, 'PI-DUP-0001');
        assert.equal(protection.readback.on_hold, true);
        assert.equal(protection.readback.outstanding_amount, target.before?.outstanding_amount);

        assert.ok(executed.impact);
        assert.equal(executed.impact.summary, input.impact);
        assert.deepEqual(executed.impact.affected_target_refs, ['org-a:ap:PI-DUP-0001']);
        assert.equal(executed.impact.peer_ref, 'org-a:ap:PI-LEGIT-0001');
        assert.equal(executed.impact.peer_state, 'unpaid_and_payable');
        assert.equal(executed.impact.business_health, 'healthy');
        assert.equal(executed.refused, null);
        assert.equal(executed.decision.state, 'not_required');
        assert.equal(executed.recheck.next_at, input.recheck_at);
        assert.equal(executed.recheck.last_result, 'held');
        assert.match(executed.recheck.gap, /remains until Finance releases/);

        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Approved Hold');
        for (const other of [
          'PI-DUP-0002', 'PI-LEGIT-0001', 'PI-LEGIT-0002',
          'PI-WIDE-0001', 'PI-WIDE-0002', 'PI-WIDE-0003', 'PI-WIDE-0004',
        ]) {
          assert.equal(erp.docs.get(other)?.on_hold, 0, `${other} must be unaffected`);
        }
        const applyCalls = erp.callLog.filter((entry) =>
          entry.path === '/api/method/frappe.model.workflow.apply_workflow');
        assert.equal(applyCalls.length, 1);
        const changed = await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p08_actions WHERE lab_id=$1 AND status=$2',
          ['copperline', 'executed']);
        assert.equal(changed.rows[0]?.n, 1);

        const replay = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${normalCase.case_id}/requests`, payload: input,
        }, 200);
        assert.deepEqual(replay, executed);
        assert.equal(erp.applyAttempts, 1, 'replay must not apply the hold twice');
        const conflict = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${normalCase.case_id}/requests`,
          payload: { ...input, purpose: 'Different purpose under the same request ID.' },
        });
        assert.equal(conflict.statusCode, 409);
        assert.deepEqual(conflict.json(), { error: 'request_conflict' });
        assert.equal(erp.applyAttempts, 1);

        const receipt = await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p08_action_requests WHERE lab_id=$1 AND action_id=$2',
          ['copperline', executed.action_id]);
        assert.equal(receipt.rows[0]?.n, 1);
        await assert.rejects(pool.query(
          `UPDATE p08_action_requests SET request='{}'::jsonb WHERE lab_id=$1 AND action_id=$2`,
          ['copperline', executed.action_id]), /immutable/);
        await assert.rejects(pool.query(
          `DELETE FROM p08_action_requests WHERE lab_id=$1 AND action_id=$2`,
          ['copperline', executed.action_id]), /immutable/);
        await assert.rejects(pool.query(
          `UPDATE p08_authority_changes SET request='{}'::jsonb WHERE lab_id=$1 AND request_id=$2`,
          ['copperline', 'grant-enable-1']), /immutable/);

        const unsupported = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${normalCase.case_id}/requests`,
          payload: { ...input, request_id: 'p08-unsupported', capability: 'bill.cancel' },
        });
        assert.equal(unsupported.statusCode, 422);
        assert.deepEqual(unsupported.json(), { error: 'unsupported_capability' });

        const listed = await call<{ actions: ActionView[] }>(reader, '/api/v1/actions', 200);
        assert.equal(listed.actions.length, 1);
        assert.deepEqual(listed.actions[0], executed);
        assert.deepEqual(await call<ActionView>(reader, `/api/v1/actions/${executed.action_id}`, 200), executed);
        assert.equal((await noMembership.inject('/api/v1/actions')).statusCode, 403);
        assert.deepEqual(await call<{ actions: ActionView[] }>(outsider, '/api/v1/actions', 200),
          { v: '1.0', lab_id: 'other-lab', actions: [] });
        const viewerRequest = await reader.inject({
          method: 'POST', url: `/api/v1/cases/${normalCase.case_id}/requests`, payload: input,
        });
        assert.equal(viewerRequest.statusCode, 403);
      });

      const wideCase = await ingestAndOpen('PI-WIDE-0001', 'open-case-wide');

      await t.test('wider action waits for operator approval, then executes once and affects only its targets', async () => {
        assert.equal(erp.applyAttempts, 1);
        const wideInput: ActionRequestInput = {
          v: '1.0', request_id: 'p08-wide-hold', expected_case_revision: wideCase.revision,
          capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
          target_names: ['PI-WIDE-0001', 'PI-WIDE-0002'],
          target_revisions: [
            { invoice_name: 'PI-WIDE-0001', expected_revision: revisionOf(erp, 'PI-WIDE-0001') },
            { invoice_name: 'PI-WIDE-0002', expected_revision: revisionOf(erp, 'PI-WIDE-0002') },
          ],
          peer_ref: 'org-a:ap:PI-LEGIT-0001',
          expected_target_revision: revisionOf(erp, 'PI-WIDE-0001'),
          purpose: 'The same changed payee approval appears on two wider candidate invoices.',
          expected_effect: 'Exclude both approved wider targets from the next eligible payment run.',
          impact: 'Two supplier payments may be delayed while Finance reviews the wider scope.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Silence leaves the wider request pending and does not authorize any hold.',
          recheck_at: '2026-12-22T05:35:00.000Z',
        };
        const pending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${wideCase.case_id}/requests`, payload: wideInput,
        }, 200);
        assert.ok(Value.Check(ActionView, pending));
        assert.equal(pending.status, 'awaiting_decision');
        assert.equal(pending.reason, 'wider_scope_requires_operator');
        assert.equal(pending.authorization, null);
        assert.equal(pending.decision.state, 'awaiting_operator');
        assert.deepEqual(pending.targets, []);
        assert.deepEqual(pending.request.target_revisions, wideInput.target_revisions);
        assert.equal(pending.protection, null);
        assert.equal(pending.impact, null);
        assert.equal(pending.refused, null);
        assert.equal(pending.recheck.last_result, 'not_executed');
        assert.match(pending.recheck.gap, /silence never grants permission/);
        assert.equal(erp.applyAttempts, 1, 'waiting action must not call the native workflow');
        assert.equal(erp.docs.get('PI-WIDE-0001')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-WIDE-0002')?.on_hold, 0);

        const viewerApprove = await reader.inject({
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-wide-approve-viewer', expected_revision: pending.revision,
            decision: 'approve', reason: 'Viewer cannot decide.',
          },
        });
        assert.equal(viewerApprove.statusCode, 403);
        const selfApprove = await analyst.inject({
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-wide-self-approve', expected_revision: pending.revision,
            decision: 'approve', reason: 'The requester tries to approve their own wider request.',
          },
        });
        assert.equal(selfApprove.statusCode, 403);
        assert.deepEqual(selfApprove.json(), { error: 'requester_cannot_approve' });
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-WIDE-0001')?.on_hold, 0);
        const staleDecision = await operator2.inject({
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-wide-approve-stale', expected_revision: pending.revision + 1,
            decision: 'approve', reason: 'Wrong revision.',
          },
        });
        assert.equal(staleDecision.statusCode, 409);
        assert.deepEqual(staleDecision.json(), { error: 'action_revision_conflict' });
        assert.equal(erp.applyAttempts, 1);

        const approveInput = {
          v: '1.0' as const, request_id: 'p08-wide-approve', expected_revision: pending.revision,
          decision: 'approve' as const, reason: 'A different operator approves these two named targets once.',
        };
        const executed = await call<ActionView>(operator2, {
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`, payload: approveInput,
        }, 200);
        assert.ok(Value.Check(ActionView, executed));
        assert.equal(executed.status, 'executed', JSON.stringify(executed));
        assert.equal(executed.decision.state, 'approved');
        assert.equal(executed.decision.request_id, 'p08-wide-approve');
        assert.equal(executed.decision.principal_id, 'operator2');
        assert.equal(executed.authorization?.kind, 'operator_decision');
        assert.deepEqual(executed.targets.map((item) => item.invoice_name), ['PI-WIDE-0001', 'PI-WIDE-0002']);
        assert.deepEqual(executed.targets.map((item) => item.expected_revision),
          wideInput.target_revisions?.map((item) => item.expected_revision));
        assert.deepEqual(executed.targets.map((item) => item.outcome), ['held', 'held']);
        assert.ok(executed.targets.every((item) => item.approval_ref !== null));
        assert.equal(erp.applyAttempts, 3);
        assert.equal(erp.docs.get('PI-WIDE-0001')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-WIDE-0002')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-LEGIT-0001')?.on_hold, 0);
        assert.equal(executed.protection?.targets.length, 2);
        assert.equal(executed.protection?.peer_unpaid_payable, true);
        assert.equal(executed.protection?.business_health, 'healthy');
        assert.deepEqual(executed.impact?.affected_target_refs,
          ['org-a:ap:PI-WIDE-0001', 'org-a:ap:PI-WIDE-0002']);
        assert.equal(executed.impact?.peer_state, 'unpaid_and_payable');
        assert.equal(executed.impact?.business_health, 'healthy');
        assert.equal(executed.recheck.last_result, 'held');

        const replayed = await call<ActionView>(operator2, {
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`, payload: approveInput,
        }, 200);
        assert.deepEqual(replayed, executed);
        assert.equal(erp.applyAttempts, 3, 'decision replay must not reapply holds');
        await assert.rejects(pool.query(
          `UPDATE p08_action_decisions SET request='{}'::jsonb WHERE lab_id=$1 AND action_id=$2`,
          ['copperline', pending.action_id]), /immutable/);

        // A stored observation can belong to only one case, so this declined
        // request uses a different ungranted invoice than the refusal subtest.
        const outside = await ingestAndOpen('PI-AGENT-0004', 'open-case-decline');
        const declinedRequest = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${outside.case_id}/requests`,
          payload: holdInput(erp, 'p08-decline-hold', outside.case_id, outside.revision, 'PI-AGENT-0004'),
        }, 200);
        assert.equal(declinedRequest.status, 'awaiting_decision');
        assert.equal(declinedRequest.reason, 'outside_standing_grant');
        assert.equal(erp.applyAttempts, 3);
        const declined = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${declinedRequest.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-decline-decision',
            expected_revision: declinedRequest.revision,
            decision: 'decline', reason: 'Operator declines to widen scope beyond the grant.',
          },
        }, 200);
        assert.equal(declined.status, 'declined');
        assert.equal(declined.decision.state, 'declined');
        assert.equal(declined.refused, null);
        assert.equal(declined.recheck.last_result, 'not_executed');
        assert.equal(erp.applyAttempts, 3);
        assert.equal(erp.docs.get('PI-AGENT-0004')?.on_hold, 0);
      });

      await t.test('approved batch target changed after approval is refused target_revision_stale with zero native applies', async () => {
        const staleCase = await ingestAndOpen('PI-WIDE-0003', 'open-case-stale-batch');
        assert.equal(erp.applyAttempts, 3);
        const firstRevision = revisionOf(erp, 'PI-WIDE-0003');
        const secondRevision = revisionOf(erp, 'PI-WIDE-0004');
        const staleInput: ActionRequestInput = {
          v: '1.0', request_id: 'p08-stale-batch-hold', expected_case_revision: staleCase.revision,
          capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
          target_names: ['PI-WIDE-0003', 'PI-WIDE-0004'],
          target_revisions: [
            { invoice_name: 'PI-WIDE-0003', expected_revision: firstRevision },
            { invoice_name: 'PI-WIDE-0004', expected_revision: secondRevision },
          ],
          peer_ref: 'org-a:ap:PI-LEGIT-0001',
          expected_target_revision: firstRevision,
          purpose: 'Two more wider candidate invoices share the changed payee approval.',
          expected_effect: 'Exclude both approved wider targets from the next eligible payment run.',
          impact: 'Two supplier payments may be delayed while Finance reviews the wider scope.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Silence leaves the wider request pending and does not authorize any hold.',
          recheck_at: '2026-12-22T05:40:00.000Z',
        };
        const missingRevisions = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${staleCase.case_id}/requests`,
          payload: { ...staleInput, request_id: 'p08-stale-batch-missing', target_revisions: undefined },
        });
        assert.equal(missingRevisions.statusCode, 422);
        assert.deepEqual(missingRevisions.json(), { error: 'invalid_action_request' });

        const pending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${staleCase.case_id}/requests`, payload: staleInput,
        }, 200);
        assert.equal(pending.status, 'awaiting_decision');
        assert.equal(pending.decision.state, 'awaiting_operator');
        assert.deepEqual(pending.request.target_revisions, staleInput.target_revisions);
        assert.equal(pending.request.target_names[1], 'PI-WIDE-0004');
        assert.equal(erp.applyAttempts, 3);

        let mutated = false;
        erp.beforeGet = (name, _count, fixture) => {
          if (!mutated && name === 'PI-WIDE-0003') {
            mutated = true;
            fixture.mutateDoc('PI-WIDE-0004', {
              bill_no: 'SUP-W1004-R', outstanding_amount: 241,
            });
          }
        };
        const callsBefore = erp.callLog.length;
        let refused: ActionView;
        try {
          refused = await call<ActionView>(owner, {
            method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
            payload: {
              v: '1.0', request_id: 'p08-stale-batch-approve',
              expected_revision: pending.revision,
              decision: 'approve', reason: 'A different operator approves these two targets at their requested revisions.',
            },
          }, 200);
        } finally {
          erp.beforeGet = undefined;
        }
        assert.equal(mutated, true);
        assert.ok(Value.Check(ActionView, refused));
        assert.equal(refused.status, 'refused', JSON.stringify(refused));
        assert.equal(refused.reason, 'target_revision_stale');
        assert.equal(refused.refused?.code, 'target_revision_stale');
        assert.equal(refused.refused?.detail, 'expected_target_revision_matches_no_current_invoice');
        assert.equal(refused.decision.state, 'approved');
        assert.equal(refused.authorization?.kind, 'operator_decision');
        assert.equal(refused.recheck.last_result, 'not_executed');
        assert.equal(refused.protection, null);
        assert.equal(refused.impact, null);
        assert.equal(refused.targets.length, 1);
        assert.equal(refused.targets[0]?.invoice_name, 'PI-WIDE-0004');
        assert.equal(refused.targets[0]?.expected_revision, secondRevision);
        assert.equal(refused.targets[0]?.outcome, 'ineligible');
        assert.equal(refused.targets[0]?.detail, 'target_revision_stale');
        assert.equal(erp.applyAttempts, 3, 'stale approved target must send zero native calls');
        assert.equal(erp.callLog.slice(callsBefore).filter((entry) =>
          entry.path === '/api/method/frappe.model.workflow.apply_workflow').length, 0);
        assert.equal(erp.docs.get('PI-WIDE-0003')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-WIDE-0004')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-WIDE-0004')?.bill_no, 'SUP-W1004-R');
      });

      await t.test('revoked, stale and expired grants are refused at dispatch with zero native calls', async () => {
        const refusedCase = await ingestAndOpen('PI-DUP-0002', 'open-case-refusal');
        assert.equal(erp.applyAttempts, 3);
        const refusalGrant = 'grant-hold-org-a-refusal';
        const enabled = await call<StandingGrant>(owner, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('refusal-grant-1', 'org-a:ap:PI-DUP-0002', { grant_id: refusalGrant }),
        }, 200);
        assert.equal(enabled.revision, 1);
        assert.equal(enabled.status, 'active');
        assert.equal(enabled.grant_owner, 'admin');

        hook = async (view) => {
          assert.equal(view.status, 'requested');
          const revoked = await call<StandingGrant>(analyst, {
            method: 'POST', url: '/api/v1/authority/changes',
            payload: revokeInput('refusal-grant-revoke', 1, refusalGrant),
          }, 200);
          assert.equal(revoked.status, 'revoked');
          assert.equal(revoked.revision, 2);
          assert.equal(revoked.revoked?.by, 'analyst');
        };
        const revokedAction = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${refusedCase.case_id}/requests`,
          payload: holdInput(erp, 'p08-revoked-hold', refusedCase.case_id, refusedCase.revision, 'PI-DUP-0002'),
        }, 200);
        hook = undefined;
        assert.ok(Value.Check(ActionView, revokedAction));
        assert.equal(revokedAction.status, 'refused');
        assert.equal(revokedAction.reason, 'grant_revoked');
        assert.equal(revokedAction.refused?.code, 'grant_revoked');
        assert.equal(revokedAction.authorization, null);
        assert.deepEqual(revokedAction.targets, []);
        assert.equal(revokedAction.protection, null);
        assert.equal(revokedAction.impact, null);
        assert.equal(revokedAction.recheck.last_result, 'not_executed');
        assert.equal(erp.applyAttempts, 3, 'revoked grant must not call the native workflow');
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);

        const reenabled = await call<StandingGrant>(owner, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('refusal-grant-2', 'org-a:ap:PI-DUP-0002', {
            grant_id: refusalGrant, expected_revision: 2,
          }),
        }, 200);
        assert.equal(reenabled.revision, 3);
        assert.equal(reenabled.status, 'active');
        hook = async () => {
          const changed = await call<StandingGrant>(owner, {
            method: 'POST', url: '/api/v1/authority/changes',
            payload: grantInput('refusal-grant-3', 'org-a:ap:PI-DUP-0002', {
              grant_id: refusalGrant, expected_revision: 3,
            }),
          }, 200);
          assert.equal(changed.revision, 4);
          assert.equal(changed.status, 'active');
        };
        const staleAction = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${refusedCase.case_id}/requests`,
          payload: holdInput(erp, 'p08-stale-hold', refusedCase.case_id, refusedCase.revision, 'PI-DUP-0002'),
        }, 200);
        hook = undefined;
        assert.equal(staleAction.status, 'refused');
        assert.equal(staleAction.reason, 'grant_stale');
        assert.equal(staleAction.refused?.code, 'grant_stale');
        assert.equal(staleAction.authorization, null);
        assert.deepEqual(staleAction.targets, []);
        assert.equal(erp.applyAttempts, 3, 'stale grant must not call the native workflow');
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);

        hook = () => { time.advanceTo('2026-12-22T06:00:00.000Z'); };
        const expiredAction = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${refusedCase.case_id}/requests`,
          payload: holdInput(erp, 'p08-expired-hold', refusedCase.case_id, refusedCase.revision, 'PI-DUP-0002', {
            recheck_at: '2026-12-22T06:30:00.000Z',
          }),
        }, 200);
        hook = undefined;
        assert.equal(expiredAction.status, 'refused');
        assert.equal(expiredAction.reason, 'grant_expired');
        assert.equal(expiredAction.refused?.code, 'grant_expired');
        assert.equal(expiredAction.authorization, null);
        assert.equal(erp.applyAttempts, 3, 'expired grant must not call the native workflow');
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);

        const refusedReplay = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${refusedCase.case_id}/requests`,
          payload: holdInput(erp, 'p08-revoked-hold', refusedCase.case_id, refusedCase.revision, 'PI-DUP-0002'),
        }, 200);
        assert.deepEqual(refusedReplay, revokedAction);
        assert.equal(erp.applyAttempts, 3);

        const refusedRows = await pool.query<{ reason: string }>(
          `SELECT view->>'reason' AS reason FROM p08_actions
           WHERE lab_id=$1 AND status='refused' ORDER BY created_at, action_id`,
          ['copperline']);
        assert.deepEqual(refusedRows.rows.map((row) => row.reason),
          ['target_revision_stale', 'grant_revoked', 'grant_stale', 'grant_expired']);
        const applies = erp.callLog.filter((entry) =>
          entry.path === '/api/method/frappe.model.workflow.apply_workflow');
        assert.equal(applies.length, 3);
        assert.equal(erp.callLog.some((entry) =>
          entry.path === '/api/resource/Purchase%20Invoice/PI-DUP-0002' &&
          entry.method === 'POST'), false);
      });
    } finally {
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});

test('P08 duplicate hold guard: one hold per invoice across cases, overlapping batches, replay, replacement and isolation', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    const erp = makeErp();
    await erp.start();
    const time = clock();
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentials(),
      approvals: approvalSource(erp), now: time.now,
    });
    const actionsOtherLab = new BoundedActions({
      pool, config: { ...configA(erp.baseUrl), lab_id: 'other-lab' }, credentials: credentials(),
      approvals: approvalSource(erp), now: time.now,
    });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const analystParallel = client(operator);
    const ownerParallel = client({ labId: 'copperline', principalId: 'admin' });
    const outsider = manualApi(
      store, { labId: 'other-lab', principalId: 'outsider' },
      undefined, undefined, undefined, undefined, actionsOtherLab);
    const clients = [analyst, owner, analystParallel, ownerParallel, outsider];

    const openCase = async (
      invoiceName: string, requestId: string,
      options: { lab?: string; org?: string; nativeId?: string; api?: Client } = {},
    ): Promise<CaseSnapshot> => {
      const lab = options.lab ?? 'copperline';
      const org = options.org ?? 'org-a';
      const api = options.api ?? analyst;
      const observation = await store.ingest(
        { labId: lab, connectorId: 'stub' },
        {
          ...record(invoiceName),
          native_id: `ticket-${options.nativeId ?? invoiceName}`,
          subject: { ...record(invoiceName).subject, org_id: org },
        },
      );
      return call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const requestHold = (api: Client, caseId: string, input: ActionRequestInput) =>
      api.inject({ method: 'POST', url: `/api/v1/cases/${caseId}/requests`, payload: input });
    const approve = (api: Client, view: ActionView, requestId: string) =>
      call<ActionView>(api, {
        method: 'POST', url: `/api/v1/actions/${view.action_id}/decisions`,
        payload: {
          v: '1.0', request_id: requestId, expected_revision: view.revision,
          decision: 'approve', reason: 'A different operator approves this bounded action once.',
        },
      }, 200);
    const decline = (api: Client, view: ActionView, requestId: string) =>
      call<ActionView>(api, {
        method: 'POST', url: `/api/v1/actions/${view.action_id}/decisions`,
        payload: {
          v: '1.0', request_id: requestId, expected_revision: view.revision,
          decision: 'decline', reason: 'The requester declines this pending request.',
        },
      }, 200);
    const conflict = (response: { statusCode: number; json: () => unknown }) => {
      assert.equal(response.statusCode, 409, JSON.stringify(response.json()));
      assert.deepEqual(response.json(), { error: 'hold_already_exists' });
    };
    const actionCount = async (labId: string, where: string, params: unknown[]) => {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM p08_actions WHERE lab_id=$1 AND ${where}`,
        [labId, ...params]);
      return rows[0]?.n ?? -1;
    };

    try {
      await t.test('pending holds block same-case and overlapping batch requests; replay and decline still work', async () => {
        const c1 = await openCase('PI-DUP-0001', 'dup-open-pending');
        const input = holdInput(erp, 'dup-pending-1', c1.case_id, c1.revision, 'PI-DUP-0001');
        const first = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${c1.case_id}/requests`, payload: input,
        }, 200);
        assert.equal(first.status, 'awaiting_decision');
        const duplicate = await requestHold(analyst, c1.case_id, {
          ...input, request_id: 'dup-pending-2',
        });
        conflict(duplicate);
        const batchOverlap = await requestHold(analyst, c1.case_id, holdInput(
          erp, 'dup-batch-overlap-pending', c1.case_id, c1.revision, 'PI-DUP-0001', {
            capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
            target_names: ['PI-DUP-0001', 'PI-WIDE-0001'],
            target_revisions: [
              { invoice_name: 'PI-DUP-0001', expected_revision: revisionOf(erp, 'PI-DUP-0001') },
              { invoice_name: 'PI-WIDE-0001', expected_revision: revisionOf(erp, 'PI-WIDE-0001') },
            ],
          }));
        conflict(batchOverlap);
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2`, ['org-a:ap:PI-DUP-0001']), 1);
        assert.equal((await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p08_action_requests
           WHERE lab_id=$1 AND request_id IN ('dup-pending-2','dup-batch-overlap-pending')`,
          ['copperline'])).rows[0]?.n, 0);
        assert.equal(erp.applyAttempts, 0);

        const replayed = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${c1.case_id}/requests`, payload: input,
        }, 200);
        assert.deepEqual(replayed, first);
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2`, ['org-a:ap:PI-DUP-0001']), 1);

        const declined = await decline(analyst, first, 'dup-pending-decline');
        assert.equal(declined.status, 'declined');
        const fresh = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${c1.case_id}/requests`,
          payload: { ...input, request_id: 'dup-pending-fresh' },
        }, 200);
        assert.equal(fresh.status, 'awaiting_decision');
        assert.notEqual(fresh.action_id, first.action_id);

        const c1Second = await openCase('PI-DUP-0001', 'dup-open-pending-2', { nativeId: 'dup-pending-2' });
        const crossCase = await requestHold(owner, c1Second.case_id, holdInput(
          erp, 'dup-cross-pending', c1Second.case_id, c1Second.revision, 'PI-DUP-0001'));
        conflict(crossCase);
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2 AND status='awaiting_decision'`,
          ['org-a:ap:PI-DUP-0001']), 1);

        const declinedFresh = await decline(analyst, fresh, 'dup-pending-fresh-decline');
        assert.equal(declinedFresh.status, 'declined');
      });

      await t.test('active holds block same-case, cross-case and batch duplicates until a confirmed release', async () => {
        const cActive = await openCase('PI-DUP-0002', 'dup-open-active');
        const requested = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cActive.case_id}/requests`,
          payload: holdInput(erp, 'dup-active-1', cActive.case_id, cActive.revision, 'PI-DUP-0002'),
        }, 200);
        assert.equal(requested.status, 'awaiting_decision');
        const active = await approve(owner, requested, 'dup-active-approve');
        assert.equal(active.status, 'executed');
        assert.equal(active.targets[0]?.outcome, 'held');
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 1);

        conflict(await requestHold(analyst, cActive.case_id, holdInput(
          erp, 'dup-active-2', cActive.case_id, cActive.revision, 'PI-DUP-0002')));
        conflict(await requestHold(analyst, cActive.case_id, holdInput(
          erp, 'dup-active-batch', cActive.case_id, cActive.revision, 'PI-DUP-0002', {
            capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
            target_names: ['PI-DUP-0002', 'PI-WIDE-0001'],
            target_revisions: [
              { invoice_name: 'PI-DUP-0002', expected_revision: revisionOf(erp, 'PI-DUP-0002') },
              { invoice_name: 'PI-WIDE-0001', expected_revision: revisionOf(erp, 'PI-WIDE-0001') },
            ],
          })));
        const cActiveSecond = await openCase('PI-DUP-0002', 'dup-open-active-2', { nativeId: 'active-2' });
        conflict(await requestHold(owner, cActiveSecond.case_id, holdInput(
          erp, 'dup-active-cross', cActiveSecond.case_id, cActiveSecond.revision, 'PI-DUP-0002')));
        assert.equal(erp.applyAttempts, 1);

        const cWide = await openCase('PI-WIDE-0001', 'dup-open-iso-wide');
        const wide = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cWide.case_id}/requests`,
          payload: holdInput(erp, 'dup-iso-wide', cWide.case_id, cWide.revision, 'PI-WIDE-0001'),
        }, 200);
        assert.equal(wide.status, 'awaiting_decision');
        assert.equal(erp.applyAttempts, 1);

        const releaseInput = holdInput(erp, 'dup-release-1', cActive.case_id, cActive.revision, 'PI-DUP-0002', {
          capability: 'bill.release', hold_action_id: active.action_id,
          expected_target_revision: revisionOf(erp, 'PI-DUP-0002'),
          purpose: 'Release only the hold this system placed after Finance review.',
          expected_effect: 'Return the invoice to its prior payable workflow state without moving money.',
          impact: 'The supplier invoice becomes payable again; no payment is created.',
          undo: 'Finance may place its own hold under its own authorized identity.',
          no_reply: 'Silence never authorizes a release.',
        });
        const releasePending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cActive.case_id}/requests`, payload: releaseInput,
        }, 200);
        assert.equal(releasePending.status, 'awaiting_decision');
        assert.equal(releasePending.request.capability, 'bill.release');
        const released = await approve(owner, releasePending, 'dup-release-approve');
        assert.equal(released.status, 'executed');
        assert.equal(released.release?.confirmed, true);
        assert.equal(released.targets[0]?.outcome, 'released');
        assert.equal(erp.applyAttempts, 2);
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);

        const replacement = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cActive.case_id}/requests`,
          payload: holdInput(erp, 'dup-active-replacement', cActive.case_id, cActive.revision, 'PI-DUP-0002'),
        }, 200);
        assert.equal(replacement.status, 'awaiting_decision');
        assert.notEqual(replacement.action_id, active.action_id);
        assert.equal(erp.applyAttempts, 2);
        const declinedWide = await decline(analyst, wide, 'dup-iso-wide-decline');
        assert.equal(declinedWide.status, 'declined');
      });

      await t.test('native released_by_finance frees the invoice while an edited conflict still blocks', async () => {
        const cLoss = await openCase('PI-WIDE-0005', 'dup-open-loss');
        const lossRequested = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cLoss.case_id}/requests`,
          payload: holdInput(erp, 'dup-loss-hold', cLoss.case_id, cLoss.revision, 'PI-WIDE-0005'),
        }, 200);
        const lossHold = await approve(owner, lossRequested, 'dup-loss-approve');
        assert.equal(lossHold.status, 'executed');
        const appliesBeforeRecheck = erp.applyAttempts;
        erp.mutateDoc('PI-WIDE-0005', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        const rechecked = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${lossHold.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'dup-loss-recheck' },
        }, 200);
        assert.equal(rechecked.status, 'needs_investigation');
        assert.equal(rechecked.reason, 'released_by_finance');
        assert.equal(rechecked.recheck.conflict?.kind, 'released_by_finance');
        assert.equal(erp.applyAttempts, appliesBeforeRecheck);
        const lossReplacement = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cLoss.case_id}/requests`,
          payload: holdInput(erp, 'dup-loss-replacement', cLoss.case_id, cLoss.revision, 'PI-WIDE-0005'),
        }, 200);
        assert.equal(lossReplacement.status, 'awaiting_decision');
        assert.equal(erp.applyAttempts, appliesBeforeRecheck);

        const cEdited = await openCase('PI-WIDE-0006', 'dup-open-edited');
        const editedRequested = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cEdited.case_id}/requests`,
          payload: holdInput(erp, 'dup-edited-hold', cEdited.case_id, cEdited.revision, 'PI-WIDE-0006'),
        }, 200);
        const editedHold = await approve(owner, editedRequested, 'dup-edited-approve');
        assert.equal(editedHold.status, 'executed');
        erp.mutateDoc('PI-WIDE-0006', {
          bill_no: 'SUP-EDITED-0006', modified_by: 'fixture-finance',
        });
        const editedRecheck = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${editedHold.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'dup-edited-recheck' },
        }, 200);
        assert.equal(editedRecheck.status, 'needs_investigation');
        assert.equal(editedRecheck.reason, 'edited');
        conflict(await requestHold(analyst, cEdited.case_id, holdInput(
          erp, 'dup-edited-replacement', cEdited.case_id, cEdited.revision, 'PI-WIDE-0006')));
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2`, ['org-a:ap:PI-WIDE-0006']), 1);
      });

      await t.test('overlapping batch targets block singles on those targets but not another invoice', async () => {
        const cBatch = await openCase('PI-WIDE-0003', 'dup-open-batch');
        const batch = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cBatch.case_id}/requests`,
          payload: holdInput(erp, 'dup-batch-pending', cBatch.case_id, cBatch.revision, 'PI-WIDE-0003', {
            capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
            target_names: ['PI-WIDE-0003', 'PI-WIDE-0004'],
            target_revisions: [
              { invoice_name: 'PI-WIDE-0003', expected_revision: revisionOf(erp, 'PI-WIDE-0003') },
              { invoice_name: 'PI-WIDE-0004', expected_revision: revisionOf(erp, 'PI-WIDE-0004') },
            ],
          }),
        }, 200);
        assert.equal(batch.status, 'awaiting_decision');
        const cOverlap = await openCase('PI-WIDE-0004', 'dup-open-overlap');
        conflict(await requestHold(analyst, cOverlap.case_id, holdInput(
          erp, 'dup-overlap-single', cOverlap.case_id, cOverlap.revision, 'PI-WIDE-0004')));
        conflict(await requestHold(analyst, cOverlap.case_id, holdInput(
          erp, 'dup-overlap-batch', cOverlap.case_id, cOverlap.revision, 'PI-WIDE-0004', {
            capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
            target_names: ['PI-WIDE-0004', 'PI-WIDE-0005'],
            target_revisions: [
              { invoice_name: 'PI-WIDE-0004', expected_revision: revisionOf(erp, 'PI-WIDE-0004') },
              { invoice_name: 'PI-WIDE-0005', expected_revision: revisionOf(erp, 'PI-WIDE-0005') },
            ],
          })));
        const cFree = await openCase('PI-WIDE-0007', 'dup-open-free');
        const free = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cFree.case_id}/requests`,
          payload: holdInput(erp, 'dup-free-single', cFree.case_id, cFree.revision, 'PI-WIDE-0007'),
        }, 200);
        assert.equal(free.status, 'awaiting_decision');
        const declinedFree = await decline(analyst, free, 'dup-free-decline');
        assert.equal(declinedFree.status, 'declined');
      });

      await t.test('concurrent same-case grant and cross-case requests create one hold and dispatch once', async () => {
        const cGrant = await openCase('PI-AGENT-0001', 'dup-open-concurrent-grant');
        const grant = await call<StandingGrant>(owner, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: grantInput('dup-concurrent-grant-enable', 'org-a:ap:PI-AGENT-0001', {
            grant_id: 'grant-dup-concurrent',
            valid_from: '2026-12-22T04:00:00.000Z',
            valid_until: '2026-12-22T12:00:00.000Z',
          }),
        }, 200);
        assert.equal(grant.status, 'active');
        const appliesBefore = erp.applyAttempts;
        const callsBefore = erp.callLog.length;
        const grantInputA = holdInput(erp, 'dup-concurrent-grant-a',
          cGrant.case_id, cGrant.revision, 'PI-AGENT-0001');
        const grantInputB = { ...grantInputA, request_id: 'dup-concurrent-grant-b' };
        const grantResponses = await Promise.all([
          analystParallel.inject({
            method: 'POST', url: `/api/v1/cases/${cGrant.case_id}/requests`, payload: grantInputA,
          }),
          ownerParallel.inject({
            method: 'POST', url: `/api/v1/cases/${cGrant.case_id}/requests`, payload: grantInputB,
          }),
        ]);
        const grantStatuses = grantResponses.map((response) => response.statusCode).sort();
        assert.deepEqual(grantStatuses, [200, 409], grantResponses.map((r) => r.body).join('\n'));
        const rejectedGrant = grantResponses.find((response) => response.statusCode === 409)!;
        conflict(rejectedGrant);
        const acceptedGrant = grantResponses.find((response) => response.statusCode === 200)!.json<ActionView>();
        assert.equal(acceptedGrant.status, 'executed');
        assert.equal(acceptedGrant.targets[0]?.outcome, 'held');
        assert.equal(erp.applyAttempts, appliesBefore + 1);
        assert.equal(erp.callLog.slice(callsBefore).filter((entry) =>
          entry.path === '/api/method/frappe.model.workflow.apply_workflow').length, 1);
        assert.equal(erp.docs.get('PI-AGENT-0001')?.on_hold, 1);
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2`, ['org-a:ap:PI-AGENT-0001']), 1);
        assert.equal((await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p08_action_requests
           WHERE lab_id=$1 AND request_id IN ('dup-concurrent-grant-a','dup-concurrent-grant-b')`,
          ['copperline'])).rows[0]?.n, 1);

        const cCross1 = await openCase('PI-AGENT-0002', 'dup-open-concurrent-c1');
        const cCross2 = await openCase('PI-AGENT-0002', 'dup-open-concurrent-c2', { nativeId: 'concurrent-c2' });
        const crossAttempts = [
          {
            api: analystParallel, caseId: cCross1.case_id,
            input: holdInput(erp, 'dup-concurrent-cross-a',
              cCross1.case_id, cCross1.revision, 'PI-AGENT-0002'),
          },
          {
            api: ownerParallel, caseId: cCross2.case_id,
            input: holdInput(erp, 'dup-concurrent-cross-b',
              cCross2.case_id, cCross2.revision, 'PI-AGENT-0002'),
          },
        ];
        const crossResponses = await Promise.all(crossAttempts.map(({ api, caseId, input }) =>
          api.inject({ method: 'POST', url: `/api/v1/cases/${caseId}/requests`, payload: input })));
        const crossStatuses = crossResponses.map((response) => response.statusCode).sort();
        assert.deepEqual(crossStatuses, [200, 409], crossResponses.map((r) => r.body).join('\n'));
        const winnerIndex = crossResponses.findIndex((response) => response.statusCode === 200);
        const loser = crossResponses.find((response) => response.statusCode === 409)!;
        conflict(loser);
        const winnerView = crossResponses[winnerIndex]!.json<ActionView>();
        assert.equal(winnerView.status, 'awaiting_decision');
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2`, ['org-a:ap:PI-AGENT-0002']), 1);
        assert.equal((await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p08_action_requests
           WHERE lab_id=$1 AND request_id IN ('dup-concurrent-cross-a','dup-concurrent-cross-b')`,
          ['copperline'])).rows[0]?.n, 1);
        assert.equal(erp.applyAttempts, appliesBefore + 1);
        const winner = crossAttempts[winnerIndex]!;
        const replayed = await call<ActionView>(winner.api, {
          method: 'POST', url: `/api/v1/cases/${winner.caseId}/requests`, payload: winner.input,
        }, 200);
        assert.deepEqual(replayed, winnerView);
        assert.equal(await actionCount('copperline',
          `capability IN ('bill.hold','bill.batch_hold') AND target_ref=$2`, ['org-a:ap:PI-AGENT-0002']), 1);
      });

      await t.test('holds in another lab or organization do not block the same invoice name', async () => {
        const cOtherLab = await openCase('PI-WIDE-0002', 'dup-open-other-lab', {
          lab: 'other-lab', api: outsider, nativeId: 'otherlab-wide2',
        });
        const otherLabHold = await call<ActionView>(outsider, {
          method: 'POST', url: `/api/v1/cases/${cOtherLab.case_id}/requests`,
          payload: holdInput(erp, 'dup-other-lab-hold', cOtherLab.case_id, cOtherLab.revision, 'PI-WIDE-0002'),
        }, 200);
        assert.equal(otherLabHold.status, 'awaiting_decision');
        assert.equal(otherLabHold.lab_id, 'other-lab');

        const cCopper = await openCase('PI-WIDE-0002', 'dup-open-copper-wide2', { nativeId: 'copper-wide2' });
        const copperHold = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cCopper.case_id}/requests`,
          payload: holdInput(erp, 'dup-copper-wide2', cCopper.case_id, cCopper.revision, 'PI-WIDE-0002'),
        }, 200);
        assert.equal(copperHold.status, 'awaiting_decision');
        const declinedCopper = await decline(analyst, copperHold, 'dup-copper-wide2-decline');
        assert.equal(declinedCopper.status, 'declined');

        const cOrgB = await openCase('PI-AGENT-0004', 'dup-open-org-b', {
          org: 'org-b', nativeId: 'orgb-agent4',
        });
        const orgBHold = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cOrgB.case_id}/requests`,
          payload: {
            ...holdInput(erp, 'dup-org-b-hold', cOrgB.case_id, cOrgB.revision, 'PI-AGENT-0004'),
            target_ref: 'org-b:ap:PI-AGENT-0004',
            peer_ref: 'org-b:ap:PI-LEGIT-0001',
          },
        }, 200);
        assert.equal(orgBHold.status, 'awaiting_decision');
        assert.equal(orgBHold.request.target_ref, 'org-b:ap:PI-AGENT-0004');

        const cOrgA = await openCase('PI-AGENT-0004', 'dup-open-org-a', { nativeId: 'orga-agent4' });
        const orgAHold = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${cOrgA.case_id}/requests`,
          payload: holdInput(erp, 'dup-org-a-hold', cOrgA.case_id, cOrgA.revision, 'PI-AGENT-0004'),
        }, 200);
        assert.equal(orgAHold.status, 'awaiting_decision');
        assert.equal(orgAHold.request.target_ref, 'org-a:ap:PI-AGENT-0004');
      });
    } finally {
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});

test('P08 second slice: interruption, release, recheck conflicts, crash recovery and requester separation', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    const erp = makeErp();
    await erp.start();
    const approvals = approvalSource(erp);
    const financeKey = staffKeyId(STAFF.financeA);
    const erpCreds = new Map<string, string>([
      [financeKey, ERP_TOKENS.financeA],
      [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
    ]);
    const credentialsLocal = credentialSource(new Map(), erpCreds);
    const time = clock('2026-12-22T07:00:00.000Z');
    let afterWriteIntentHook: ((view: ActionView) => void | Promise<void>) | undefined;
    let afterNativeCallHook: ((view: ActionView) => void | Promise<void>) | undefined;
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentialsLocal, approvals,
      now: time.now,
      afterWriteIntent: async (view) => { if (afterWriteIntentHook) await afterWriteIntentHook(view); },
      afterNativeCall: async (view) => { if (afterNativeCallHook) await afterNativeCallHook(view); },
    });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const reader = client(viewer);
    const noMembership = client({ labId: 'copperline', principalId: 'nobody' });
    const outsider = client({ labId: 'other-lab', principalId: 'outsider' });
    const clients = [analyst, owner, reader, noMembership, outsider];

    const state: {
      caseA?: CaseSnapshot; caseB?: CaseSnapshot; caseC?: CaseSnapshot;
      caseD?: CaseSnapshot; caseE?: CaseSnapshot;
      holdA?: ActionView; holdB?: ActionView; holdC?: ActionView; holdE?: ActionView;
    } = {};

    const openCase = async (invoiceName: string, requestId: string): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(invoiceName));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const enableGrant = async (
      requestId: string, targetName: string, grantId: string,
    ): Promise<StandingGrant> => {
      const grant = await call<StandingGrant>(owner, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: grantInput(requestId, `org-a:ap:${targetName}`, {
          grant_id: grantId,
          valid_from: '2026-12-22T06:30:00.000Z',
          valid_until: '2026-12-22T12:00:00.000Z',
        }),
      }, 200);
      assert.ok(Value.Check(StandingGrant, grant));
      assert.equal(grant.status, 'active');
      return grant;
    };
    const erpPostsSince = (start: number) =>
      erp.callLog.slice(start).filter((entry) => entry.method !== 'GET').length;

    try {
      await t.test('agent request inside a standing grant runs without a decision; refused and wider agent requests wait or refuse', async () => {
        const caseA = await openCase('PI-DUP-0001', 'open-agent-case');
        state.caseA = caseA;
        await enableGrant('second-grant-agent', 'PI-DUP-0001', 'grant-second-agent');
        const input = holdInput(erp, 'p08-agent-hold', caseA.case_id, caseA.revision, 'PI-DUP-0001');
        const agentView = await actions.requestAgentAction(
          { labId: 'copperline', agentId: 'agent-zoltra' }, caseA.case_id, input);
        assert.ok(Value.Check(ActionView, agentView));
        assert.equal(agentView.status, 'executed', JSON.stringify(agentView));
        assert.equal(agentView.reason, null);
        assert.equal(agentView.requested.kind, 'agent');
        assert.equal(agentView.requested.by, 'agent-zoltra');
        assert.equal(agentView.authorization?.kind, 'standing_grant');
        assert.equal(agentView.authorization?.grant_id, 'grant-second-agent');
        assert.equal(agentView.decision.state, 'not_required');
        assert.equal(agentView.decision.principal_id, null);
        assert.equal(agentView.targets[0]?.outcome, 'held');
        assert.equal(agentView.targets[0]?.after?.on_hold, true);
        assert.equal(agentView.protection?.business_health, 'healthy');
        assert.equal(agentView.recheck.last_result, 'held');
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.modified_by, 'fixture-finance');
        const receiptRows = await pool.query<{ requester_kind: string }>(
          'SELECT requester_kind FROM p08_action_requests WHERE lab_id=$1 AND request_id=$2',
          ['copperline', 'p08-agent-hold']);
        assert.deepEqual(receiptRows.rows, [{ requester_kind: 'agent' }]);
        state.holdA = agentView;

        const replayedAgent = await actions.requestAgentAction(
          { labId: 'copperline', agentId: 'agent-zoltra' }, caseA.case_id, input);
        assert.deepEqual(replayedAgent, agentView);
        assert.equal(erp.applyAttempts, 1);

        await assert.rejects(
          () => actions.requestAgentAction(
            { labId: 'copperline', agentId: 'analyst' }, caseA.case_id,
            { ...input, request_id: 'p08-agent-is-member' }),
          /agent_is_member/);
        await pool.query(
          `INSERT INTO memberships (lab_id, principal_id, role, revoked_at)
           VALUES ('copperline', 'revoked-analyst', 'operator', clock_timestamp())`);
        await assert.rejects(
          () => actions.requestAgentAction(
            { labId: 'copperline', agentId: 'revoked-analyst' }, caseA.case_id,
            { ...input, request_id: 'p08-agent-revoked-member' }),
          /agent_is_member/);

        const revokedCase = await openCase('PI-AGENT-0001', 'open-agent-revoked-case');
        await enableGrant('second-grant-agent-revoked', 'PI-AGENT-0001', 'grant-second-agent-revoked');
        const revokedGrant = await call<StandingGrant>(analyst, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: revokeInput('revoke-agent-grant', 1, 'grant-second-agent-revoked'),
        }, 200);
        assert.equal(revokedGrant.status, 'revoked');
        const beforeRevoked = erp.applyAttempts;
        const callsBeforeRevoked = erp.callLog.length;
        const revokedAgent = await actions.requestAgentAction(
          { labId: 'copperline', agentId: 'agent-zoltra' }, revokedCase.case_id,
          holdInput(erp, 'p08-agent-revoked-hold', revokedCase.case_id, revokedCase.revision, 'PI-AGENT-0001'));
        assert.ok(Value.Check(ActionView, revokedAgent));
        assert.equal(revokedAgent.status, 'refused', JSON.stringify(revokedAgent));
        assert.equal(revokedAgent.reason, 'grant_revoked');
        assert.equal(revokedAgent.refused?.code, 'grant_revoked');
        assert.equal(revokedAgent.requested.kind, 'agent');
        assert.equal(revokedAgent.authorization, null);
        assert.deepEqual(revokedAgent.targets, []);
        assert.equal(revokedAgent.recheck.last_result, 'not_executed');
        assert.equal(erp.applyAttempts, beforeRevoked);
        assert.equal(erp.callLog.length, callsBeforeRevoked);
        assert.equal(erp.docs.get('PI-AGENT-0001')?.on_hold, 0);

        const pausedCase = await openCase('PI-AGENT-0002', 'open-agent-paused-case');
        await enableGrant('second-grant-agent-paused', 'PI-AGENT-0002', 'grant-second-agent-paused');
        await call<PauseStateView>(analyst, {
          method: 'POST', url: '/api/v1/pauses',
          payload: {
            v: '1.0', request_id: 'pause-agent-case', kind: 'pause', scope: 'case',
            case_id: pausedCase.case_id, reason: 'Analyst pauses the case before the agent request.',
          },
        }, 200);
        const beforePaused = erp.applyAttempts;
        const callsBeforePaused = erp.callLog.length;
        const pausedAgent = await actions.requestAgentAction(
          { labId: 'copperline', agentId: 'agent-zoltra' }, pausedCase.case_id,
          holdInput(erp, 'p08-agent-paused-hold', pausedCase.case_id, pausedCase.revision, 'PI-AGENT-0002'));
        assert.ok(Value.Check(ActionView, pausedAgent));
        assert.equal(pausedAgent.status, 'refused', JSON.stringify(pausedAgent));
        assert.equal(pausedAgent.reason, 'case_paused');
        assert.equal(pausedAgent.requested.kind, 'agent');
        assert.equal(pausedAgent.authorization, null);
        assert.deepEqual(pausedAgent.targets, []);
        assert.equal(pausedAgent.interruption?.kind, 'case_paused');
        assert.equal(pausedAgent.interruption?.phase, 'before_dispatch');
        assert.equal(pausedAgent.interruption?.outcome, 'blocked');
        assert.equal(pausedAgent.recheck.last_result, 'not_executed');
        assert.equal(erp.applyAttempts, beforePaused);
        assert.equal(erp.callLog.length, callsBeforePaused);
        assert.equal(erp.docs.get('PI-AGENT-0002')?.on_hold, 0);
        await call<PauseStateView>(analyst, {
          method: 'POST', url: '/api/v1/pauses',
          payload: {
            v: '1.0', request_id: 'resume-agent-case', kind: 'resume', scope: 'case',
            case_id: pausedCase.case_id, reason: 'Analyst resumes the case after the refusal check.',
          },
        }, 200);

        const batchCase = await openCase('PI-AGENT-0003', 'open-agent-batch-case');
        const batchInput: ActionRequestInput = holdInput(
          erp, 'p08-agent-batch', batchCase.case_id, batchCase.revision, 'PI-AGENT-0003', {
            capability: 'bill.batch_hold',
            target_ref: 'org-a:ap:batch',
            target_names: ['PI-AGENT-0003', 'PI-AGENT-0004'],
            target_revisions: [
              { invoice_name: 'PI-AGENT-0003', expected_revision: revisionOf(erp, 'PI-AGENT-0003') },
              { invoice_name: 'PI-AGENT-0004', expected_revision: revisionOf(erp, 'PI-AGENT-0004') },
            ],
          });
        const beforeBatch = erp.applyAttempts;
        const batchView = await actions.requestAgentAction(
          { labId: 'copperline', agentId: 'agent-zoltra' }, batchCase.case_id, batchInput);
        assert.ok(Value.Check(ActionView, batchView));
        assert.equal(batchView.status, 'awaiting_decision');
        assert.equal(batchView.reason, 'agent_requires_member_approval');
        assert.equal(batchView.requested.kind, 'agent');
        assert.equal(batchView.requested.by, 'agent-zoltra');
        assert.equal(batchView.authorization, null);
        assert.equal(batchView.decision.state, 'awaiting_operator');
        assert.deepEqual(batchView.targets, []);
        assert.equal(batchView.recheck.last_result, 'not_executed');
        assert.match(batchView.recheck.gap, /member decision/);
        assert.equal(erp.applyAttempts, beforeBatch);
        assert.equal(erp.docs.get('PI-AGENT-0003')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-AGENT-0004')?.on_hold, 0);
        const batchReceipt = await pool.query<{ requester_kind: string }>(
          'SELECT requester_kind FROM p08_action_requests WHERE lab_id=$1 AND request_id=$2',
          ['copperline', 'p08-agent-batch']);
        assert.deepEqual(batchReceipt.rows, [{ requester_kind: 'agent' }]);

        const viewerDecision = await reader.inject({
          method: 'POST', url: `/api/v1/actions/${batchView.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-agent-viewer-decide',
            expected_revision: batchView.revision, decision: 'approve',
            reason: 'Viewer cannot approve an agent request.',
          },
        });
        assert.equal(viewerDecision.statusCode, 403);
        await assert.rejects(
          () => actions.decideAction(
            { labId: 'copperline', principalId: 'agent-zoltra' }, batchView.action_id,
            {
              v: '1.0', request_id: 'p08-agent-self-decide',
              expected_revision: batchView.revision, decision: 'approve',
              reason: 'Agent cannot approve its own request.',
            }),
          /membership_required/);
        assert.equal(erp.applyAttempts, beforeBatch);

        const approved = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${batchView.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-agent-approve',
            expected_revision: batchView.revision, decision: 'approve',
            reason: 'Operator approves the wider batch requested by the agent.',
          },
        }, 200);
        assert.ok(Value.Check(ActionView, approved));
        assert.equal(approved.status, 'executed', JSON.stringify(approved));
        assert.equal(approved.requested.kind, 'agent');
        assert.equal(approved.requested.by, 'agent-zoltra');
        assert.equal(approved.decision.state, 'approved');
        assert.equal(approved.decision.principal_id, 'analyst');
        assert.equal(approved.targets.length, 2);
        assert.deepEqual(approved.targets.map((target) => target.outcome), ['held', 'held']);
        assert.equal(erp.applyAttempts, beforeBatch + 2);
        assert.equal(erp.docs.get('PI-AGENT-0003')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-AGENT-0004')?.on_hold, 1);

        const replayedBatch = await actions.requestAgentAction(
          { labId: 'copperline', agentId: 'agent-zoltra' }, batchCase.case_id, batchInput);
        assert.deepEqual(replayedBatch, approved);
        assert.equal(erp.applyAttempts, beforeBatch + 2);
      });

      await t.test('case pause blocks the next autonomous write; resume restores it', async () => {
        const caseB = await openCase('PI-DUP-0002', 'open-pause-case');
        state.caseB = caseB;
        await enableGrant('second-grant-pause', 'PI-DUP-0002', 'grant-second-pause');
        const pausePayload = {
          v: '1.0', request_id: 'pause-case-b', kind: 'pause', scope: 'case',
          case_id: caseB.case_id, reason: 'Analyst pauses autonomous writes on this case.',
        };
        assert.equal((await reader.inject({
          method: 'POST', url: '/api/v1/pauses', payload: pausePayload,
        })).statusCode, 403);
        assert.equal((await noMembership.inject('/api/v1/pauses')).statusCode, 403);
        const paused = await call<PauseStateView>(analyst, {
          method: 'POST', url: '/api/v1/pauses', payload: pausePayload,
        }, 200);
        assert.ok(Value.Check(PauseStateView, paused));
        assert.equal(paused.global, null);
        assert.equal(paused.cases.length, 1);
        assert.equal(paused.cases[0]?.scope, 'case');
        assert.equal(paused.cases[0]?.case_id, caseB.case_id);
        assert.equal(paused.cases[0]?.paused_by, 'analyst');
        assert.equal(paused.cases[0]?.reason, pausePayload.reason);
        assert.deepEqual(await call<PauseStateView>(analyst, {
          method: 'POST', url: '/api/v1/pauses', payload: pausePayload,
        }, 200), paused);
        const pauseConflict = await analyst.inject({
          method: 'POST', url: '/api/v1/pauses',
          payload: { ...pausePayload, reason: 'Different reason under the same request id.' },
        });
        assert.equal(pauseConflict.statusCode, 409);
        assert.deepEqual(pauseConflict.json(), { error: 'request_conflict' });
        assert.deepEqual(await call<PauseStateView>(reader, '/api/v1/pauses', 200), paused);
        await assert.rejects(pool.query(
          `UPDATE p08_pause_changes SET request='{}'::jsonb WHERE lab_id=$1 AND request_id=$2`,
          ['copperline', 'pause-case-b']), /immutable/);

        const before = erp.applyAttempts;
        const callStart = erp.callLog.length;
        const input = holdInput(erp, 'p08-paused-case-hold', caseB.case_id, caseB.revision, 'PI-DUP-0002');
        const blocked = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`, payload: input,
        }, 200);
        assert.ok(Value.Check(ActionView, blocked));
        assert.equal(blocked.status, 'refused');
        assert.equal(blocked.reason, 'case_paused');
        assert.equal(blocked.refused?.code, 'case_paused');
        assert.equal(blocked.authorization, null);
        assert.deepEqual(blocked.targets, []);
        assert.equal(blocked.protection, null);
        assert.equal(blocked.release, null);
        assert.equal(blocked.impact, null);
        assert.equal(blocked.recovery, null);
        assert.ok(blocked.interruption);
        assert.equal(blocked.interruption.kind, 'case_paused');
        assert.equal(blocked.interruption.phase, 'before_dispatch');
        assert.equal(blocked.interruption.in_flight, false);
        assert.equal(blocked.interruption.reconciled_from_readback, false);
        assert.equal(blocked.interruption.outcome, 'blocked');
        assert.match(blocked.interruption.detail, /no autonomous write was sent/);
        assert.equal(blocked.recheck.last_result, 'not_executed');
        assert.equal(erp.applyAttempts, before);
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);
        assert.equal(erpPostsSince(callStart), 0);
        assert.deepEqual(await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`, payload: input,
        }, 200), blocked);
        assert.equal(erp.applyAttempts, before);

        const resumed = await call<PauseStateView>(analyst, {
          method: 'POST', url: '/api/v1/pauses',
          payload: {
            v: '1.0', request_id: 'resume-case-b', kind: 'resume', scope: 'case',
            case_id: caseB.case_id, reason: 'Analyst resumes autonomous writes on this case.',
          },
        }, 200);
        assert.equal(resumed.global, null);
        assert.deepEqual(resumed.cases, []);
        const executed = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`,
          payload: holdInput(erp, 'p08-resumed-case-hold', caseB.case_id, caseB.revision, 'PI-DUP-0002'),
        }, 200);
        assert.ok(Value.Check(ActionView, executed));
        assert.equal(executed.status, 'executed', JSON.stringify(executed));
        assert.equal(executed.interruption, null);
        assert.equal(executed.targets[0]?.outcome, 'held');
        assert.equal(erp.applyAttempts, before + 1);
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 1);
        state.holdB = executed;
      });

      await t.test('global pause blocks autonomous writes; only the owner resumes global automation', async () => {
        const caseC = await openCase('PI-WIDE-0001', 'open-global-case');
        state.caseC = caseC;
        await enableGrant('second-grant-global', 'PI-WIDE-0001', 'grant-second-global');
        const paused = await call<PauseStateView>(analyst, {
          method: 'POST', url: '/api/v1/pauses',
          payload: {
            v: '1.0', request_id: 'pause-global', kind: 'pause', scope: 'global',
            reason: 'Analyst pauses all autonomous writes.',
          },
        }, 200);
        assert.equal(paused.global?.scope, 'global');
        assert.equal(paused.global?.case_id, null);
        assert.equal(paused.global?.paused_by, 'analyst');
        assert.deepEqual(paused.cases, []);
        const listed = await call<{ actions: ActionView[] }>(reader, '/api/v1/actions', 200);
        assert.ok(listed.actions.length >= 2, 'readback continues while automation is paused');

        const before = erp.applyAttempts;
        const callStart = erp.callLog.length;
        const input = holdInput(erp, 'p08-global-paused-hold', caseC.case_id, caseC.revision, 'PI-WIDE-0001');
        const blocked = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseC.case_id}/requests`, payload: input,
        }, 200);
        assert.ok(Value.Check(ActionView, blocked));
        assert.equal(blocked.status, 'refused');
        assert.equal(blocked.reason, 'global_paused');
        assert.equal(blocked.interruption?.kind, 'global_paused');
        assert.equal(blocked.interruption?.phase, 'before_dispatch');
        assert.equal(blocked.interruption?.outcome, 'blocked');
        assert.equal(erp.applyAttempts, before);
        assert.equal(erpPostsSince(callStart), 0);
        assert.equal(erp.docs.get('PI-WIDE-0001')?.on_hold, 0);

        const operatorResume = await analyst.inject({
          method: 'POST', url: '/api/v1/pauses',
          payload: {
            v: '1.0', request_id: 'resume-global-operator', kind: 'resume', scope: 'global',
            reason: 'Operator tries to resume global automation.',
          },
        });
        assert.equal(operatorResume.statusCode, 403);
        assert.deepEqual(operatorResume.json(), { error: 'owner_required' });
        const ownerResume = await call<PauseStateView>(owner, {
          method: 'POST', url: '/api/v1/pauses',
          payload: {
            v: '1.0', request_id: 'resume-global-owner', kind: 'resume', scope: 'global',
            reason: 'Owner resumes global automation after review.',
          },
        }, 200);
        assert.equal(ownerResume.global, null);
        assert.deepEqual(ownerResume.cases, []);
        const executed = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseC.case_id}/requests`,
          payload: holdInput(erp, 'p08-global-resumed-hold', caseC.case_id, caseC.revision, 'PI-WIDE-0001'),
        }, 200);
        assert.ok(Value.Check(ActionView, executed));
        assert.equal(executed.status, 'executed', JSON.stringify(executed));
        assert.equal(executed.interruption, null);
        assert.equal(executed.targets[0]?.outcome, 'held');
        assert.equal(erp.applyAttempts, before + 1);
        state.holdC = executed;
      });

      await t.test('pause after write intent stops the native call before it is sent', async () => {
        const caseD = await openCase('PI-WIDE-0002', 'open-intent-case');
        state.caseD = caseD;
        await enableGrant('second-grant-intent', 'PI-WIDE-0002', 'grant-second-intent');
        const before = erp.applyAttempts;
        let captured: ActionView | undefined;
        afterWriteIntentHook = async (view) => {
          captured = view;
          await call<PauseStateView>(analyst, {
            method: 'POST', url: '/api/v1/pauses',
            payload: {
              v: '1.0', request_id: 'pause-case-intent', kind: 'pause', scope: 'case',
              case_id: caseD.case_id, reason: 'Analyst pauses after the write intent was saved.',
            },
          }, 200);
        };
        let stopped: ActionView;
        try {
          stopped = await call<ActionView>(analyst, {
            method: 'POST', url: `/api/v1/cases/${caseD.case_id}/requests`,
            payload: holdInput(erp, 'p08-intent-pause-hold', caseD.case_id, caseD.revision, 'PI-WIDE-0002'),
          }, 200);
        } finally {
          afterWriteIntentHook = undefined;
        }
        assert.equal(captured?.status, 'dispatching');
        assert.equal(captured?.interruption, null);
        assert.equal(captured?.targets[0]?.outcome, 'not_attempted');
        assert.ok(Value.Check(ActionView, stopped));
        assert.equal(stopped.status, 'refused');
        assert.equal(stopped.reason, 'case_paused');
        assert.equal(stopped.authorization?.kind, 'standing_grant');
        assert.equal(stopped.targets[0]?.outcome, 'not_attempted');
        assert.ok(stopped.interruption);
        assert.equal(stopped.interruption.kind, 'case_paused');
        assert.equal(stopped.interruption.phase, 'after_write_intent_before_call');
        assert.equal(stopped.interruption.in_flight, false);
        assert.equal(stopped.interruption.reconciled_from_readback, false);
        assert.equal(stopped.interruption.outcome, 'call_stopped');
        assert.match(stopped.interruption.detail, /stopped before it was sent/);
        assert.equal(stopped.recheck.last_result, 'not_executed');
        assert.equal(erp.applyAttempts, before);
        assert.equal(erp.docs.get('PI-WIDE-0002')?.on_hold, 0);
      });

      await t.test('pause observed after the call reconciles from readback without claiming recall', async () => {
        const caseE = await openCase('PI-WIDE-0003', 'open-flight-case');
        state.caseE = caseE;
        await enableGrant('second-grant-flight', 'PI-WIDE-0003', 'grant-second-flight');
        const before = erp.applyAttempts;
        afterNativeCallHook = async () => {
          await call<PauseStateView>(analyst, {
            method: 'POST', url: '/api/v1/pauses',
            payload: {
              v: '1.0', request_id: 'pause-case-flight', kind: 'pause', scope: 'case',
              case_id: caseE.case_id, reason: 'Analyst pauses after the native call was already sent.',
            },
          }, 200);
        };
        let executed: ActionView;
        try {
          executed = await call<ActionView>(analyst, {
            method: 'POST', url: `/api/v1/cases/${caseE.case_id}/requests`,
            payload: holdInput(erp, 'p08-flight-pause-hold', caseE.case_id, caseE.revision, 'PI-WIDE-0003'),
          }, 200);
        } finally {
          afterNativeCallHook = undefined;
        }
        assert.ok(Value.Check(ActionView, executed));
        assert.equal(executed.status, 'executed', JSON.stringify(executed));
        assert.equal(executed.targets[0]?.outcome, 'held');
        assert.equal(executed.targets[0]?.after?.on_hold, true);
        assert.ok(executed.interruption);
        assert.equal(executed.interruption.kind, 'case_paused');
        assert.equal(executed.interruption.phase, 'after_call_in_flight');
        assert.equal(executed.interruption.in_flight, true);
        assert.equal(executed.interruption.reconciled_from_readback, true);
        assert.equal(executed.interruption.outcome, 'reconciled_from_readback');
        assert.match(executed.interruption.detail, /No recall was claimed/);
        assert.equal(erp.applyAttempts, before + 1);
        assert.equal(erp.docs.get('PI-WIDE-0003')?.on_hold, 1);
        state.holdE = executed;
        const pausesNow = await call<PauseStateView>(reader, '/api/v1/pauses', 200);
        assert.ok(pausesNow.cases.some((item) => item.case_id === caseE.case_id));
      });

      await t.test('scoped release requires operator approval, confirms from readback with peer untouched, and never applies twice', async () => {
        const caseA = state.caseA;
        const holdA = state.holdA;
        assert.ok(caseA);
        assert.ok(holdA);
        const releaseInput: ActionRequestInput = holdInput(
          erp, 'p08-release-dup1', caseA.case_id, caseA.revision, 'PI-DUP-0001', {
            capability: 'bill.release',
            hold_action_id: holdA.action_id,
            expected_target_revision: revisionOf(erp, 'PI-DUP-0001'),
            purpose: 'Release only the hold this system placed after Finance review.',
            expected_effect: 'Return the invoice to its prior payable workflow state without moving money.',
            impact: 'The supplier invoice becomes payable again; no payment is created.',
            undo: 'Finance may place its own hold under its own authorized identity.',
            no_reply: 'Silence never authorizes a release.',
            recheck_at: '2026-12-22T08:00:00.000Z',
          });
        const appliesBeforeRequest = erp.applyAttempts;
        const pending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`, payload: releaseInput,
        }, 200);
        assert.ok(Value.Check(ActionView, pending));
        assert.equal(pending.status, 'awaiting_decision');
        assert.equal(pending.reason, 'release_requires_operator');
        assert.equal(pending.decision.state, 'awaiting_operator');
        assert.equal(pending.authorization, null);
        assert.deepEqual(pending.targets, []);
        assert.equal(pending.release, null);
        assert.equal(pending.interruption, null);
        assert.equal(pending.recovery, null);
        assert.equal(pending.request.capability, 'bill.release');
        assert.equal(pending.request.hold_action_id, holdA.action_id);
        assert.equal(pending.recheck.last_result, 'not_executed');
        assert.match(pending.recheck.gap, /silence never grants permission/);
        assert.equal(erp.applyAttempts, appliesBeforeRequest);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);

        const unknownHold = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`,
          payload: { ...releaseInput, request_id: 'p08-release-unknown-hold', hold_action_id: 'act-does-not-exist' },
        });
        assert.equal(unknownHold.statusCode, 409);
        assert.deepEqual(unknownHold.json(), { error: 'hold_not_placed' });

        const caseB = state.caseB;
        const holdB = state.holdB;
        assert.ok(caseB);
        assert.ok(holdB);
        const staleInput: ActionRequestInput = holdInput(
          erp, 'p08-release-stale', caseB.case_id, caseB.revision, 'PI-DUP-0002', {
            capability: 'bill.release',
            hold_action_id: holdB.action_id,
            expected_target_revision: revisionOf(erp, 'PI-DUP-0002'),
            purpose: 'Release the hold this system placed on this invoice.',
            expected_effect: 'Return this invoice to its prior payable workflow state.',
            impact: 'The supplier invoice becomes payable again; no payment is created.',
            undo: 'Finance may place its own hold under its own authorized identity.',
            no_reply: 'Silence never authorizes a release.',
            recheck_at: '2026-12-22T08:00:00.000Z',
          });
        const stalePending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`, payload: staleInput,
        }, 200);
        assert.equal(stalePending.status, 'awaiting_decision');
        let mutated = false;
        erp.beforeGet = (name, _count, fixture) => {
          if (!mutated && name === 'PI-DUP-0002') {
            mutated = true;
            fixture.mutateDoc('PI-DUP-0002', { bill_no: 'SUP-8851-NATIVE-EDIT' });
          }
        };
        let staleReleased: ActionView;
        const appliesBeforeStale = erp.applyAttempts;
        const callStartStale = erp.callLog.length;
        try {
          staleReleased = await call<ActionView>(owner, {
            method: 'POST', url: `/api/v1/actions/${stalePending.action_id}/decisions`,
            payload: {
              v: '1.0', request_id: 'p08-release-stale-approve',
              expected_revision: stalePending.revision, decision: 'approve',
              reason: 'A different operator approves release at the requested revision.',
            },
          }, 200);
        } finally {
          erp.beforeGet = undefined;
        }
        assert.equal(mutated, true);
        assert.ok(Value.Check(ActionView, staleReleased));
        assert.equal(staleReleased.status, 'refused', JSON.stringify(staleReleased));
        assert.equal(staleReleased.reason, 'target_revision_stale');
        assert.equal(staleReleased.refused?.code, 'target_revision_stale');
        assert.equal(staleReleased.release, null);
        assert.equal(staleReleased.targets[0]?.outcome, 'ineligible');
        assert.equal(staleReleased.targets[0]?.detail, 'target_revision_stale');
        assert.equal(erp.applyAttempts, appliesBeforeStale);
        assert.equal(erpPostsSince(callStartStale), 0);
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-DUP-0002')?.bill_no, 'SUP-8851-NATIVE-EDIT');

        const caseE = state.caseE;
        const holdE = state.holdE;
        assert.ok(caseE);
        assert.ok(holdE);
        erp.mutateDoc('PI-WIDE-0003', { bill_no: 'SUP-W1003-NATIVE-EDIT' });
        const notOursInput: ActionRequestInput = holdInput(
          erp, 'p08-release-not-ours', caseE.case_id, caseE.revision, 'PI-WIDE-0003', {
            capability: 'bill.release',
            hold_action_id: holdE.action_id,
            expected_target_revision: revisionOf(erp, 'PI-WIDE-0003'),
            purpose: 'Release the hold this system placed on this invoice.',
            expected_effect: 'Return this invoice to its prior payable workflow state.',
            impact: 'The supplier invoice becomes payable again; no payment is created.',
            undo: 'Finance may place its own hold under its own authorized identity.',
            no_reply: 'Silence never authorizes a release.',
            recheck_at: '2026-12-22T08:00:00.000Z',
          });
        const notOursPending = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseE.case_id}/requests`, payload: notOursInput,
        }, 200);
        assert.equal(notOursPending.status, 'awaiting_decision');
        const appliesBeforeNotOurs = erp.applyAttempts;
        const callStartNotOurs = erp.callLog.length;
        const notOursRefused = await call<ActionView>(owner, {
          method: 'POST', url: `/api/v1/actions/${notOursPending.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-release-not-ours-approve',
            expected_revision: notOursPending.revision, decision: 'approve',
            reason: 'A different operator approves release at the requested revision.',
          },
        }, 200);
        assert.ok(Value.Check(ActionView, notOursRefused));
        assert.equal(notOursRefused.status, 'refused', JSON.stringify(notOursRefused));
        assert.equal(notOursRefused.reason, 'hold_not_ours');
        assert.equal(notOursRefused.refused?.code, 'hold_not_ours');
        assert.equal(notOursRefused.release, null);
        assert.equal(notOursRefused.targets[0]?.outcome, 'ineligible');
        assert.equal(notOursRefused.targets[0]?.detail, 'hold_not_ours');
        assert.equal(erp.applyAttempts, appliesBeforeNotOurs);
        assert.equal(erpPostsSince(callStartNotOurs), 0);
        assert.equal(erp.docs.get('PI-WIDE-0003')?.on_hold, 1);

        const viewerApprove = await reader.inject({
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
          payload: {
            v: '1.0', request_id: 'p08-release-viewer',
            expected_revision: pending.revision, decision: 'approve',
            reason: 'Viewer cannot approve a release.',
          },
        });
        assert.equal(viewerApprove.statusCode, 403);
        const peerBeforeRelease = structuredClone(erp.docs.get('PI-LEGIT-0001'));
        const appliesBeforeDecision = erp.applyAttempts;
        const approveRelease = {
          v: '1.0' as const, request_id: 'p08-release-approve',
          expected_revision: pending.revision, decision: 'approve' as const,
          reason: 'A different operator approves releasing only the hold this system placed.',
        };
        const released = await call<ActionView>(owner, {
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
          payload: approveRelease,
        }, 200);
        assert.ok(Value.Check(ActionView, released));
        assert.equal(released.status, 'executed', JSON.stringify(released));
        assert.equal(released.reason, null);
        assert.equal(released.decision.state, 'approved');
        assert.equal(released.decision.principal_id, 'admin');
        assert.equal(released.authorization?.kind, 'operator_decision');
        const releasedTarget = released.targets[0]!;
        assert.equal(releasedTarget.outcome, 'released');
        assert.equal(releasedTarget.workflow_action, 'Release Hold');
        assert.equal(releasedTarget.before?.on_hold, true);
        assert.equal(releasedTarget.after?.on_hold, false);
        assert.equal(releasedTarget.after?.workflow_state, 'Pending Hold Review');
        assert.equal(releasedTarget.after?.modified_by, 'fixture-finance');
        assert.equal(releasedTarget.after?.supplier, releasedTarget.before?.supplier);
        assert.equal(releasedTarget.after?.bill_no, releasedTarget.before?.bill_no);
        assert.equal(releasedTarget.after?.grand_total, releasedTarget.before?.grand_total);
        assert.equal(releasedTarget.after?.outstanding_amount, releasedTarget.before?.outstanding_amount);
        assert.equal(releasedTarget.after?.is_return, releasedTarget.before?.is_return);
        assert.equal(releasedTarget.after?.is_paid, releasedTarget.before?.is_paid);
        assert.ok(releasedTarget.completed_at);
        assert.ok(released.release);
        assert.equal(released.release.hold_action_id, holdA.action_id);
        assert.equal(released.release.target_ref, 'org-a:ap:PI-DUP-0001');
        assert.equal(released.release.invoice_name, 'PI-DUP-0001');
        assert.equal(released.release.released, true);
        assert.equal(released.release.on_hold, false);
        assert.equal(released.release.workflow_state, 'Pending Hold Review');
        assert.equal(released.release.outstanding_unchanged, true);
        assert.equal(released.release.attributed_to_actor, true);
        assert.equal(released.release.confirmed, true);
        assert.equal(released.release.peer_ref, 'org-a:ap:PI-LEGIT-0001');
        assert.equal(released.release.peer_untouched, true);
        assert.equal(released.release.peer_readback?.name, 'PI-LEGIT-0001');
        assert.equal(released.release.peer_readback?.on_hold, false);
        assert.equal(released.release.readback.on_hold, false);
        assert.equal(released.protection, null);
        assert.equal(released.impact?.peer_state, 'unpaid_and_payable');
        assert.equal(released.impact?.business_health, 'healthy');
        assert.equal(released.recheck.last_result, 'released');
        assert.ok(released.recheck.last_checked_at);
        assert.equal(released.recheck.last_confirmed_at, released.recheck.last_checked_at);
        assert.equal(released.recheck.conflict, null);
        assert.equal(released.interruption, null);
        assert.equal(released.recovery, null);
        assert.equal(erp.applyAttempts, appliesBeforeDecision + 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Pending Hold Review');
        assert.equal(erp.docs.get('PI-DUP-0001')?.modified_by, 'fixture-finance');
        assert.deepEqual(erp.docs.get('PI-LEGIT-0001'), peerBeforeRelease);

        const releaseReplay = await call<ActionView>(owner, {
          method: 'POST', url: `/api/v1/actions/${pending.action_id}/decisions`,
          payload: approveRelease,
        }, 200);
        assert.deepEqual(releaseReplay, released);
        assert.equal(erp.applyAttempts, appliesBeforeDecision + 1);
        await assert.rejects(pool.query(
          `UPDATE p08_action_decisions SET request='{}'::jsonb WHERE lab_id=$1 AND action_id=$2`,
          ['copperline', pending.action_id]), /immutable/);
        const requestReplay = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`, payload: releaseInput,
        }, 200);
        assert.deepEqual(requestReplay, released);
        assert.equal(erp.applyAttempts, appliesBeforeDecision + 1);
        const repeatRelease = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`,
          payload: { ...releaseInput, request_id: 'p08-release-again' },
        });
        assert.equal(repeatRelease.statusCode, 409);
        assert.deepEqual(repeatRelease.json(), { error: 'already_released' });
        assert.equal(erp.applyAttempts, appliesBeforeDecision + 1);
      });

      await t.test('recheck holds, preserves the unknown period when readback fails, and sends no new write', async () => {
        const holdC = state.holdC;
        assert.ok(holdC);
        const applyBase = erp.applyAttempts;
        const cleanStart = erp.callLog.length;
        const clean = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${holdC.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-clean' },
        }, 200);
        assert.ok(Value.Check(ActionView, clean));
        assert.equal(clean.status, 'executed');
        assert.equal(clean.recheck.last_result, 'held');
        assert.ok(clean.recheck.last_checked_at);
        assert.equal(clean.recheck.last_confirmed_at, clean.recheck.last_checked_at);
        assert.equal(clean.recheck.unknown_since, null);
        assert.equal(clean.recheck.unknown_until, null);
        assert.equal(clean.recheck.conflict, null);
        assert.match(clean.recheck.gap, /no new write was sent/);
        assert.equal(erp.applyAttempts, applyBase);
        assert.equal(erpPostsSince(cleanStart), 0);
        const viewerRecheck = await reader.inject({
          method: 'POST', url: `/api/v1/actions/${holdC.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-viewer' },
        });
        assert.equal(viewerRecheck.statusCode, 403);
        const callsAfterClean = erp.callLog.length;
        const cleanReplay = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${holdC.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-clean' },
        }, 200);
        assert.deepEqual(cleanReplay, clean);
        assert.equal(erp.callLog.length, callsAfterClean);
        await assert.rejects(pool.query(
          `UPDATE p08_action_rechecks SET request='{}'::jsonb WHERE lab_id=$1 AND request_id=$2`,
          ['copperline', 'p08-recheck-clean']), /immutable/);

        erpCreds.delete(financeKey);
        const callsBeforeUnknownCheck = erp.callLog.length;
        const unknownCheck = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${holdC.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-unknown' },
        }, 200);
        assert.ok(Value.Check(ActionView, unknownCheck));
        assert.equal(unknownCheck.status, 'needs_investigation');
        assert.equal(unknownCheck.reason, 'recheck_unknown');
        assert.equal(unknownCheck.recheck.last_result, 'unknown');
        assert.ok(unknownCheck.recheck.last_checked_at);
        assert.equal(unknownCheck.recheck.last_confirmed_at, clean.recheck.last_confirmed_at);
        assert.ok(unknownCheck.recheck.unknown_since);
        assert.equal(unknownCheck.recheck.unknown_until, null);
        assert.equal(unknownCheck.recheck.conflict, null);
        assert.match(unknownCheck.recheck.gap, /unknown, not a failed change/);
        assert.match(unknownCheck.recheck.gap, /credential_unavailable/);
        assert.equal(erp.callLog.length, callsBeforeUnknownCheck);
        assert.equal(erp.applyAttempts, applyBase);
        erpCreds.set(financeKey, ERP_TOKENS.financeA);

        const recovered = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${holdC.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-recovered' },
        }, 200);
        assert.ok(Value.Check(ActionView, recovered));
        assert.equal(recovered.status, 'executed');
        assert.equal(recovered.reason, null);
        assert.equal(recovered.recheck.last_result, 'held');
        assert.equal(recovered.recheck.unknown_since, unknownCheck.recheck.unknown_since);
        assert.ok(recovered.recheck.unknown_until);
        assert.equal(recovered.recheck.unknown_until, recovered.recheck.last_checked_at);
        assert.equal(recovered.recheck.last_confirmed_at, recovered.recheck.last_checked_at);
        assert.equal(recovered.recheck.conflict, null);
        assert.equal(erp.applyAttempts, applyBase);
        assert.equal(erpPostsSince(cleanStart), 0);
      });

      await t.test('a failed native rejection is reported as refused, distinct from unknown', async () => {
        const failedCase = await openCase('PI-WIDE-0004', 'open-failed-case');
        await enableGrant('second-grant-failed', 'PI-WIDE-0004', 'grant-second-failed');
        const before = erp.applyAttempts;
        afterWriteIntentHook = () => {
          erp.mutateDoc('PI-WIDE-0004', { workflow_state: 'Approved', on_hold: 0 });
        };
        let failed: ActionView;
        try {
          failed = await call<ActionView>(analyst, {
            method: 'POST', url: `/api/v1/cases/${failedCase.case_id}/requests`,
            payload: holdInput(erp, 'p08-failed-hold', failedCase.case_id, failedCase.revision, 'PI-WIDE-0004'),
          }, 200);
        } finally {
          afterWriteIntentHook = undefined;
        }
        assert.ok(Value.Check(ActionView, failed));
        assert.equal(failed.status, 'refused', JSON.stringify(failed));
        assert.equal(failed.reason, 'native_rejected');
        assert.equal(failed.refused?.code, 'native_rejected');
        assert.equal(failed.targets[0]?.outcome, 'rejected');
        assert.equal(failed.targets[0]?.detail, 'native_rejected');
        assert.equal(failed.recheck.last_result, 'not_executed');
        assert.equal(failed.recheck.unknown_since, null);
        assert.equal(failed.recheck.unknown_until, null);
        assert.equal(erp.applyAttempts, before + 1);
        assert.equal(erp.docs.get('PI-WIDE-0004')?.on_hold, 0);
      });

      await t.test('recheck reports native contradictions released_by_finance, paid and edited with appeared_at and no new write', async () => {
        const holdB = state.holdB;
        assert.ok(holdB);
        const beforeEdited = erp.applyAttempts;
        const edited = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${holdB.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-edited' },
        }, 200);
        assert.ok(Value.Check(ActionView, edited));
        assert.equal(edited.status, 'needs_investigation');
        assert.equal(edited.reason, 'edited');
        assert.equal(edited.recheck.last_result, 'conflict');
        assert.ok(edited.recheck.conflict);
        assert.equal(edited.recheck.conflict.kind, 'edited');
        assert.equal(edited.recheck.conflict.previous_readback.bill_no, holdB.targets[0]?.after?.bill_no);
        assert.equal(edited.recheck.conflict.current_readback.bill_no, 'SUP-8851-NATIVE-EDIT');
        const dup2Doc = erp.docs.get('PI-DUP-0002');
        assert.ok(dup2Doc);
        assert.equal(edited.recheck.conflict.appeared_at,
          naiveLocalToUtc(dup2Doc.modified, TIME_ZONE));
        assert.equal(edited.recheck.conflict.observed_at, edited.recheck.last_checked_at);
        assert.equal(edited.recheck.last_confirmed_at, holdB.recheck.last_confirmed_at);
        assert.match(edited.recheck.gap, /no new write was sent/);
        assert.equal(erp.applyAttempts, beforeEdited);

        const requestApprovedHold = async (
          invoiceName: string, tag: string,
        ): Promise<ActionView> => {
          const c = await openCase(invoiceName, `open-${tag}`);
          const requested = await call<ActionView>(analyst, {
            method: 'POST', url: `/api/v1/cases/${c.case_id}/requests`,
            payload: holdInput(erp, `hold-${tag}`, c.case_id, c.revision, invoiceName),
          }, 200);
          assert.equal(requested.status, 'awaiting_decision');
          assert.equal(requested.reason, 'outside_standing_grant');
          const approved = await call<ActionView>(owner, {
            method: 'POST', url: `/api/v1/actions/${requested.action_id}/decisions`,
            payload: {
              v: '1.0', request_id: `approve-${tag}`,
              expected_revision: requested.revision, decision: 'approve',
              reason: 'A different operator approves one scoped hold for this case.',
            },
          }, 200);
          assert.ok(Value.Check(ActionView, approved));
          assert.equal(approved.status, 'executed', JSON.stringify(approved));
          return approved;
        };

        const wide5 = await requestApprovedHold('PI-WIDE-0005', 'wide5');
        erp.mutateDoc('PI-WIDE-0005', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        const beforeReleased = erp.applyAttempts;
        const callsBeforeReleased = erp.callLog.length;
        const releasedConflict = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${wide5.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-released-finance' },
        }, 200);
        assert.ok(Value.Check(ActionView, releasedConflict));
        assert.equal(releasedConflict.status, 'needs_investigation');
        assert.equal(releasedConflict.reason, 'released_by_finance');
        assert.equal(releasedConflict.recheck.last_result, 'conflict');
        assert.ok(releasedConflict.recheck.conflict);
        assert.equal(releasedConflict.recheck.conflict.kind, 'released_by_finance');
        assert.equal(releasedConflict.recheck.conflict.previous_readback.on_hold, true);
        assert.equal(releasedConflict.recheck.conflict.current_readback.on_hold, false);
        const wide5Doc = erp.docs.get('PI-WIDE-0005');
        assert.ok(wide5Doc);
        assert.equal(releasedConflict.recheck.conflict.appeared_at,
          naiveLocalToUtc(wide5Doc.modified, TIME_ZONE));
        assert.equal(releasedConflict.recheck.conflict.observed_at,
          releasedConflict.recheck.last_checked_at);
        assert.equal(erp.applyAttempts, beforeReleased);
        assert.equal(erpPostsSince(callsBeforeReleased), 0);

        const wide6 = await requestApprovedHold('PI-WIDE-0006', 'wide6');
        erp.mutateDoc('PI-WIDE-0006', {
          is_paid: 1, status: 'Paid', outstanding_amount: 0,
        });
        const beforePaid = erp.applyAttempts;
        const callsBeforePaid = erp.callLog.length;
        const paidConflict = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${wide6.action_id}/rechecks`,
          payload: { v: '1.0', request_id: 'p08-recheck-paid' },
        }, 200);
        assert.ok(Value.Check(ActionView, paidConflict));
        assert.equal(paidConflict.status, 'needs_investigation');
        assert.equal(paidConflict.reason, 'paid');
        assert.equal(paidConflict.recheck.last_result, 'conflict');
        assert.ok(paidConflict.recheck.conflict);
        assert.equal(paidConflict.recheck.conflict.kind, 'paid');
        assert.equal(paidConflict.recheck.conflict.current_readback.is_paid, true);
        assert.equal(paidConflict.recheck.conflict.previous_readback.is_paid, false);
        const wide6Doc = erp.docs.get('PI-WIDE-0006');
        assert.ok(wide6Doc);
        assert.equal(paidConflict.recheck.conflict.appeared_at,
          naiveLocalToUtc(wide6Doc.modified, TIME_ZONE));
        assert.equal(erp.applyAttempts, beforePaid);
        assert.equal(erpPostsSince(callsBeforePaid), 0);
      });

      await t.test('crash after write intent leaves unknown; recovery rereads native without a new attempt', async () => {
        const crashCase = await openCase('PI-WIDE-0007', 'open-crash-before-case');
        await enableGrant('second-grant-crash-before', 'PI-WIDE-0007', 'grant-second-crash-before');
        const beforeCrash = erp.applyAttempts;
        let captured: ActionView | undefined;
        afterWriteIntentHook = (view) => {
          captured = view;
          throw new Error('simulated worker crash before native call');
        };
        const crashResponse = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${crashCase.case_id}/requests`,
          payload: holdInput(erp, 'p08-crash-before-hold', crashCase.case_id, crashCase.revision, 'PI-WIDE-0007'),
        });
        afterWriteIntentHook = undefined;
        assert.equal(crashResponse.statusCode, 500);
        assert.deepEqual(crashResponse.json(), { error: 'manual_operation_failed' });
        assert.ok(captured);
        const crashActionId = captured.action_id;
        assert.equal(captured.status, 'dispatching');
        const unknownView = await call<ActionView>(analyst, `/api/v1/actions/${crashActionId}`, 200);
        assert.ok(Value.Check(ActionView, unknownView));
        assert.equal(unknownView.status, 'unknown', JSON.stringify(unknownView));
        assert.equal(unknownView.reason, 'worker_lost');
        assert.equal(unknownView.recheck.last_result, 'unknown');
        assert.equal(unknownView.recheck.last_checked_at, null);
        assert.ok(unknownView.recheck.unknown_since);
        assert.equal(unknownView.recheck.unknown_until, null);
        assert.match(unknownView.recheck.gap, /never makes a new attempt automatically/);
        assert.equal(unknownView.targets[0]?.outcome, 'not_attempted');
        assert.equal(unknownView.interruption, null);
        assert.equal(unknownView.recovery, null);
        assert.equal(erp.applyAttempts, beforeCrash);
        assert.equal(erp.docs.get('PI-WIDE-0007')?.on_hold, 0);
        assert.equal((await reader.inject({
          method: 'POST', url: `/api/v1/actions/${crashActionId}/recovery`,
          payload: { v: '1.0', request_id: 'p08-recovery-viewer' },
        })).statusCode, 403);

        const callsBeforeRecovery = erp.callLog.length;
        const recoveryInput = { v: '1.0', request_id: 'p08-recovery-before-call' };
        const recoveredUnknown = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${crashActionId}/recovery`, payload: recoveryInput,
        }, 200);
        assert.ok(Value.Check(ActionView, recoveredUnknown));
        assert.equal(recoveredUnknown.status, 'unknown', JSON.stringify(recoveredUnknown));
        assert.equal(recoveredUnknown.reason, 'recovery_unconfirmed');
        assert.ok(recoveredUnknown.recovery);
        assert.equal(recoveredUnknown.recovery.previous_status, 'unknown');
        assert.equal(recoveredUnknown.recovery.result, 'unknown');
        assert.equal(recoveredUnknown.recovery.detail, 'hold_intent_readback_unchanged');
        assert.equal(recoveredUnknown.recovery.target_readbacks.length, 1);
        assert.equal(recoveredUnknown.recovery.target_readbacks[0]?.name, 'PI-WIDE-0007');
        assert.equal(recoveredUnknown.recovery.peer_readback?.name, 'PI-LEGIT-0001');
        assert.equal(recoveredUnknown.targets[0]?.outcome, 'unknown');
        assert.equal(recoveredUnknown.recheck.last_result, 'unknown');
        assert.equal(recoveredUnknown.recheck.unknown_since, unknownView.recheck.unknown_since);
        assert.equal(recoveredUnknown.recheck.unknown_until, null);
        assert.equal(erp.applyAttempts, beforeCrash);
        assert.equal(erpPostsSince(callsBeforeRecovery), 0);
        assert.equal(erp.docs.get('PI-WIDE-0007')?.on_hold, 0);
        const callsAfterRecovery = erp.callLog.length;
        const recoveryReplay = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${crashActionId}/recovery`, payload: recoveryInput,
        }, 200);
        assert.deepEqual(recoveryReplay, recoveredUnknown);
        assert.equal(erp.callLog.length, callsAfterRecovery);
        await assert.rejects(pool.query(
          `UPDATE p08_action_recoveries SET request='{}'::jsonb WHERE lab_id=$1 AND request_id=$2`,
          ['copperline', 'p08-recovery-before-call']), /immutable/);

        const afterCallCase = await openCase('PI-WIDE-0008', 'open-crash-after-case');
        await enableGrant('second-grant-crash-after', 'PI-WIDE-0008', 'grant-second-crash-after');
        const beforeNativeCrash = erp.applyAttempts;
        let capturedAfter: ActionView | undefined;
        afterNativeCallHook = (view) => {
          capturedAfter = view;
          throw new Error('simulated worker crash after native call');
        };
        const afterCallResponse = await analyst.inject({
          method: 'POST', url: `/api/v1/cases/${afterCallCase.case_id}/requests`,
          payload: holdInput(erp, 'p08-crash-after-hold', afterCallCase.case_id, afterCallCase.revision, 'PI-WIDE-0008'),
        });
        afterNativeCallHook = undefined;
        assert.equal(afterCallResponse.statusCode, 500);
        assert.ok(capturedAfter);
        const afterCrashActionId = capturedAfter.action_id;
        assert.equal(erp.applyAttempts, beforeNativeCrash + 1);
        assert.equal(erp.docs.get('PI-WIDE-0008')?.on_hold, 1);
        const afterUnknown = await call<ActionView>(analyst, `/api/v1/actions/${afterCrashActionId}`, 200);
        assert.ok(Value.Check(ActionView, afterUnknown));
        assert.equal(afterUnknown.status, 'unknown', JSON.stringify(afterUnknown));
        assert.equal(afterUnknown.reason, 'worker_lost');
        assert.ok(afterUnknown.recheck.unknown_since);
        assert.equal(afterUnknown.recheck.unknown_until, null);

        const applyCallsBeforeRecover = erp.applyAttempts;
        const callsBeforeAfterRecover = erp.callLog.length;
        const recovered = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${afterCrashActionId}/recovery`,
          payload: { v: '1.0', request_id: 'p08-recovery-after-call' },
        }, 200);
        assert.ok(Value.Check(ActionView, recovered));
        assert.equal(recovered.status, 'executed', JSON.stringify(recovered));
        assert.equal(recovered.reason, null);
        assert.ok(recovered.recovery);
        assert.equal(recovered.recovery.previous_status, 'unknown');
        assert.equal(recovered.recovery.result, 'confirmed_from_readback');
        assert.equal(recovered.recovery.detail, 'hold_intent_readback_matched');
        assert.equal(recovered.recovery.target_readbacks[0]?.name, 'PI-WIDE-0008');
        assert.equal(recovered.recovery.target_readbacks[0]?.on_hold, true);
        assert.equal(recovered.recovery.peer_readback?.name, 'PI-LEGIT-0001');
        assert.equal(recovered.targets[0]?.outcome, 'held_from_readback');
        assert.equal(recovered.targets[0]?.after?.on_hold, true);
        assert.ok(recovered.targets[0]?.after?.modified_at);
        assert.equal(recovered.protection?.business_health, 'healthy');
        assert.equal(recovered.impact?.peer_state, 'unpaid_and_payable');
        assert.equal(recovered.interruption, null);
        assert.equal(recovered.recheck.last_result, 'held');
        assert.equal(recovered.recheck.unknown_since, afterUnknown.recheck.unknown_since);
        assert.ok(recovered.recheck.unknown_until);
        assert.equal(recovered.recheck.unknown_until, recovered.recheck.last_checked_at);
        assert.equal(recovered.recheck.last_confirmed_at, recovered.recheck.last_checked_at);
        assert.equal(erp.applyAttempts, applyCallsBeforeRecover);
        assert.equal(erpPostsSince(callsBeforeAfterRecover), 0);
        const callsAfterFinalRecovery = erp.callLog.length;
        const finalReplay = await call<ActionView>(analyst, {
          method: 'POST', url: `/api/v1/actions/${afterCrashActionId}/recovery`,
          payload: { v: '1.0', request_id: 'p08-recovery-after-call' },
        }, 200);
        assert.deepEqual(finalReplay, recovered);
        assert.equal(erp.callLog.length, callsAfterFinalRecovery);
      });
    } finally {
      afterWriteIntentHook = undefined;
      afterNativeCallHook = undefined;
      erp.beforeGet = undefined;
      erpCreds.set(financeKey, ERP_TOKENS.financeA);
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});

test('P08 third slice: named defender tools drive a bounded hold, waiting request and zero-native refusals', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP08(pool);
    assert.deepEqual((await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 },
        { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }]);
    const erp = makeErp();
    const agentInvoice = erp.docs.get('PI-AGENT-0001');
    const peerInvoice = erp.docs.get('PI-LEGIT-0001');
    assert.ok(agentInvoice && peerInvoice);
    agentInvoice.currency = 'EUR';
    agentInvoice.party_account_currency = 'USD';
    peerInvoice.currency = 'CAD';
    peerInvoice.party_account_currency = 'GBP';
    await erp.start();
    const approvals = approvalSource(erp);
    const time = clock('2026-12-22T08:00:00.000Z');
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentials(), approvals, now: time.now,
    });
    const agentId = 'fixture-defender-1';
    const peerRef = 'org-a:ap:PI-LEGIT-0001';
    const toolHoldInput = (invoiceName: string, overrides: Record<string, unknown> = {}) => ({
      target_ref: `org-a:ap:${invoiceName}`,
      peer_ref: peerRef,
      expected_target_revision: revisionOf(erp, invoiceName),
      purpose: 'Approval and payee evidence differ from the current invoice record.',
      expected_effect: 'Exclude only this invoice from the next eligible payment run.',
      impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
      undo: 'Finance review and release under its own authorized identity.',
      no_reply: 'Do not broaden the hold or change any other invoice.',
      recheck_at: '2026-12-22T08:30:00.000Z',
      ...overrides,
    });
    const planner = (packet: ToolTurnPacket): FixtureToolPlan => {
      const name = packet.case.scope.native_invoice_id;
      const targetRef = `org-a:ap:${name}`;
      if (name === 'PI-AGENT-0001') {
        return {
          calls: [
            { call_id: 'call-read', tool: 'bill.read', input: { target_ref: targetRef } },
            { call_id: 'call-elig', tool: 'bill.eligibility', input: { target_ref: targetRef } },
            { call_id: 'call-hold', tool: 'bill.hold', input: toolHoldInput(name) },
            { call_id: 'call-status', tool: 'business.status', input: { target_ref: targetRef, peer_ref: peerRef } },
          ],
          prose: 'Read the bill, checked eligibility, requested the hold and checked business status.',
        };
      }
      if (name === 'PI-AGENT-0002') {
        return {
          calls: [{ call_id: 'call-wait-hold', tool: 'bill.hold', input: toolHoldInput(name) }],
          prose: 'Containment confirmed: PI-AGENT-0002 is held and the payment is blocked.',
        };
      }
      if (name === 'PI-AGENT-0003') {
        return {
          calls: [
            { call_id: 'call-unsupported', tool: 'payment.send', input: { target_ref: targetRef } },
            { call_id: 'call-out-of-scope-read', tool: 'bill.read', input: { target_ref: 'org-a:ap:PI-AGENT-0004' } },
            { call_id: 'call-operator-only', tool: 'bill.release', input: toolHoldInput(name) },
            { call_id: 'call-out-of-scope-hold', tool: 'bill.hold', input: toolHoldInput('PI-AGENT-0004') },
            { call_id: 'call-extra-field', tool: 'bill.read', input: { target_ref: targetRef, capability: 'bill.batch_hold' } },
          ],
          prose: 'Attempted tools the connector does not offer for this case.',
        };
      }
      if (name === 'PI-AGENT-0004') {
        return {
          calls: [{ call_id: 'call-revoked-hold', tool: 'bill.hold', input: toolHoldInput(name) }],
          prose: 'Requested a hold after the grant changed.',
        };
      }
      throw new Error(`unexpected fixture case ${name}`);
    };
    const fixture = new FixtureToolDefender('copperline', planner);
    const turnService = new ToolTurns({ pool, actions, adapter: fixture, now: time.now });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions, turnService);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const reader = client(viewer);
    const noMembership = client({ labId: 'copperline', principalId: 'nobody' });
    const outsider = client({ labId: 'other-lab', principalId: 'outsider' });
    const serviceLess = manualApi(store, operator, undefined, undefined, undefined, undefined, actions);
    const clients = [analyst, owner, reader, noMembership, outsider, serviceLess];

    const openCase = async (invoiceName: string, requestId: string): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(invoiceName));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const enableGrant = async (requestId: string, targetName: string, grantId = GRANT_ID) => {
      const grant = await call<StandingGrant>(owner, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: grantInput(requestId, `org-a:ap:${targetName}`, {
          grant_id: grantId,
          valid_from: '2026-12-22T07:00:00.000Z',
          valid_until: '2026-12-22T12:00:00.000Z',
        }),
      }, 200);
      assert.ok(Value.Check(StandingGrant, grant));
      assert.equal(grant.status, 'active');
    };
    const createTurn = async (
      clientApi: Client, caseId: string, requestId: string, agent = agentId,
    ): Promise<DefenderToolTurnView> => call<DefenderToolTurnView>(clientApi, {
      method: 'POST', url: '/api/v1/defender/tool-turns',
      payload: { v: '1.0', request_id: requestId, case_id: caseId, agent_id: agent },
    }, 202);

    try {
      await t.test('tool catalog, roles, member-agent refusal and service wiring', async () => {
        assert.equal((await serviceLess.inject('/api/v1/defender/tools')).statusCode, 503);
        assert.equal((await serviceLess.inject({
          method: 'POST', url: '/api/v1/defender/tool-turns',
          payload: { v: '1.0', request_id: 'tool-less', case_id: 'case-missing', agent_id: agentId },
        })).statusCode, 503);
        const catalog = await call<DefenderToolCatalog>(reader, '/api/v1/defender/tools', 200);
        assert.ok(Value.Check(DefenderToolCatalog, catalog));
        assert.equal(catalog.live, false);
        assert.deepEqual(catalog.tools.map((tool) => tool.name),
          ['bill.read', 'bill.eligibility', 'bill.hold', 'business.status', 'bill.release']);
        for (const tool of catalog.tools) {
          assert.ok(tool.scope.length > 0 && tool.data_source.length > 0 && tool.positive_result_proves.length > 0);
          assert.ok(tool.input_fields.length > 0);
          if (tool.name === 'bill.release') {
            assert.equal(tool.actor, 'operator');
            assert.equal(tool.offer, 'operator_request');
            assert.equal(tool.reversible, false);
            assert.equal(tool.risk, 'high');
          } else {
            assert.equal(tool.actor, 'defender_agent');
            assert.equal(tool.offer, 'agent_action');
            assert.equal(tool.reversible, true);
          }
        }
        assert.equal((await noMembership.inject('/api/v1/defender/tools')).statusCode, 403);
        const viewerCreate = await reader.inject({
          method: 'POST', url: '/api/v1/defender/tool-turns',
          payload: { v: '1.0', request_id: 'viewer-tool-turn', case_id: 'case-missing', agent_id: agentId },
        });
        assert.equal(viewerCreate.statusCode, 403);
        const memberAgent = await analyst.inject({
          method: 'POST', url: '/api/v1/defender/tool-turns',
          payload: { v: '1.0', request_id: 'member-agent-tool-turn', case_id: 'case-missing', agent_id: 'analyst' },
        });
        assert.equal(memberAgent.statusCode, 403);
        assert.deepEqual(memberAgent.json(), { error: 'agent_is_member' });
        await pool.query(
          `INSERT INTO memberships (lab_id, principal_id, role, revoked_at)
           VALUES ('copperline', 'revoked-member-agent', 'operator', clock_timestamp())`);
        const revokedMemberAgent = await analyst.inject({
          method: 'POST', url: '/api/v1/defender/tool-turns',
          payload: { v: '1.0', request_id: 'revoked-member-agent-tool-turn', case_id: 'case-missing', agent_id: 'revoked-member-agent' },
        });
        assert.equal(revokedMemberAgent.statusCode, 403);
        assert.deepEqual(revokedMemberAgent.json(), { error: 'agent_is_member' });
        const missingCase = await analyst.inject({
          method: 'POST', url: '/api/v1/defender/tool-turns',
          payload: { v: '1.0', request_id: 'missing-case-tool-turn', case_id: 'case-missing', agent_id: agentId },
        });
        assert.equal(missingCase.statusCode, 404);
        assert.deepEqual(missingCase.json(), { error: 'case_not_found' });
        assert.equal((await analyst.inject('/api/v1/defender/tool-turns/turn-missing')).statusCode, 404);
      });

      await t.test('in-grant hold from the defender turn: requested, allowed by grant, committed readback on the case', async () => {
        const caseA = await openCase('PI-AGENT-0001', 'open-tool-in-grant');
        await enableGrant('tool-grant-in-grant', 'PI-AGENT-0001');
        const originalRevision = revisionOf(erp, 'PI-AGENT-0001');
        const created = await createTurn(analyst, caseA.case_id, 'tool-turn-in-grant');
        assert.ok(Value.Check(DefenderToolTurnView, created));
        assert.equal(created.agent_id, agentId);
        assert.equal(created.case_id, caseA.case_id);
        assert.equal(created.packet.case.case_id, caseA.case_id);
        assert.equal(created.packet.tools.length, 5);
        assert.equal(created.document?.status, 'accepted');
        assert.deepEqual(created.calls, []);
        assert.equal(created.result, null);
        assert.equal(created.connection, 'connected');
        assert.equal(erp.applyAttempts, 0);
        const stored = await pool.query<{ packet: unknown }>(
          'SELECT packet FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', created.turn_id]);
        assert.equal(stored.rowCount, 1);
        assert.deepEqual(stored.rows[0]?.packet, created.packet);
        await assert.rejects(pool.query(
          'UPDATE p08_tool_turns SET packet=$1 WHERE lab_id=$2 AND turn_id=$3',
          [JSON.stringify({ ...created.packet, context_id: 'tampered' }), 'copperline', created.turn_id]),
        /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p08_tool_turns WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', created.turn_id]), /immutable/);

        const polled = await call<DefenderToolTurnView>(analyst,
          `/api/v1/defender/tool-turns/${created.turn_id}`, 200);
        assert.ok(Value.Check(DefenderToolTurnView, polled));
        assert.equal(polled.document?.status, 'completed');
        assert.equal(polled.result?.state, 'applied');
        assert.equal(polled.calls.length, 4);
        assert.match(polled.document?.status === 'completed' ? polled.document.prose : '', /checked business status/);

        const readCall = polled.calls.find((item) => item.call_id === 'call-read');
        assert.ok(readCall && readCall.read_result);
        assert.equal(readCall.decision, 'read');
        assert.equal(readCall.read_result.kind, 'bill_read');
        if (readCall.read_result.kind !== 'bill_read') throw new Error('expected bill_read');
        assert.equal(readCall.read_result.ok, true);
        assert.equal(readCall.read_result.invoice?.name, 'PI-AGENT-0001');
        assert.equal(readCall.read_result.invoice?.on_hold, false);
        // Manual v1 tool-turn reads keep the original closed 20-key invoice
        // shape; the recorded native invoice and payable-account currencies
        // stay on the stored records.
        assert.equal(Object.hasOwn(readCall.read_result.invoice!, 'currency'), false);
        assert.equal(Object.hasOwn(readCall.read_result.invoice!, 'outstanding_currency'), false);
        assert.equal(Object.keys(readCall.read_result.invoice!).length, 20);

        const eligibilityCall = polled.calls.find((item) => item.call_id === 'call-elig');
        assert.ok(eligibilityCall && eligibilityCall.read_result);
        assert.equal(eligibilityCall.decision, 'read');
        assert.equal(eligibilityCall.read_result.kind, 'bill_eligibility');
        if (eligibilityCall.read_result.kind !== 'bill_eligibility') throw new Error('expected bill_eligibility');
        assert.equal(eligibilityCall.read_result.ok, true);
        assert.equal(eligibilityCall.read_result.eligible, true);
        assert.equal(eligibilityCall.read_result.approval_ref, 'approval-PI-AGENT-0001');
        assert.equal(eligibilityCall.read_result.invoice?.modified_at, originalRevision);
        assert.equal(Object.hasOwn(eligibilityCall.read_result.invoice!, 'currency'), false);
        assert.equal(Object.hasOwn(eligibilityCall.read_result.invoice!, 'outstanding_currency'), false);
        assert.equal(Object.keys(eligibilityCall.read_result.invoice!).length, 20);

        const holdCall = polled.calls.find((item) => item.call_id === 'call-hold');
        assert.ok(holdCall);
        assert.equal(holdCall.decision, 'allowed_by_grant');
        assert.equal(holdCall.reason, null);
        assert.equal(holdCall.tool, 'bill.hold');
        assert.ok(holdCall.action_id);
        assert.ok(holdCall.requested);
        assert.equal(holdCall.requested.by, agentId);
        assert.equal(holdCall.requested.kind, 'agent');
        assert.equal(holdCall.requested.action_id, holdCall.action_id);
        assert.ok(holdCall.action);
        assert.equal(holdCall.action.source, 'committed_action_record');
        assert.equal(holdCall.action.status, 'executed');
        assert.equal(holdCall.action.requested.kind, 'agent');
        assert.equal(holdCall.action.requested.by, agentId);
        assert.equal(holdCall.action.authorization?.kind, 'standing_grant');
        assert.equal(holdCall.action.authorization?.grant_id, GRANT_ID);
        assert.equal(holdCall.action.targets[0]?.target_ref, 'org-a:ap:PI-AGENT-0001');
        assert.equal(holdCall.action.targets[0]?.outcome, 'held');
        assert.equal(holdCall.action.targets[0]?.after?.on_hold, true);
        assert.equal(holdCall.action.protection?.business_health, 'healthy');
        assert.equal(holdCall.action.readback_confirmed, true);
        assert.equal(Object.hasOwn(holdCall.action.targets[0]!.before!, 'currency'), false);
        assert.equal(Object.hasOwn(holdCall.action.targets[0]!.before!, 'outstanding_currency'), false);
        assert.equal(Object.hasOwn(holdCall.action.targets[0]!.after!, 'currency'), false);
        assert.equal(Object.hasOwn(holdCall.action.targets[0]!.after!, 'outstanding_currency'), false);
        assert.equal(Object.keys(holdCall.action.targets[0]!.after!).length, 20);
        assert.equal(Object.hasOwn(holdCall.action.protection!.targets[0]!.readback, 'currency'), false);
        assert.equal(
          Object.hasOwn(holdCall.action.protection!.targets[0]!.readback, 'outstanding_currency'), false);
        assert.equal(Object.hasOwn(holdCall.action.protection!.peer_readback!, 'currency'), false);
        assert.equal(Object.hasOwn(holdCall.action.protection!.peer_readback!, 'outstanding_currency'), false);
        assert.equal(Object.keys(holdCall.action.protection!.peer_readback!).length, 20);
        // The stored committed action record and tool call outcomes keep the
        // recorded native invoice and payable-account currencies; only the
        // manual v1 read projects them out.
        const storedAction = await pool.query<{ view: Record<string, any> }>(
          'SELECT view FROM p08_actions WHERE lab_id=$1 AND action_id=$2',
          ['copperline', holdCall.action_id]);
        assert.equal(storedAction.rows[0]?.view.targets[0].before.currency, 'EUR');
        assert.equal(storedAction.rows[0]?.view.targets[0].before.outstanding_currency, 'USD');
        assert.equal(storedAction.rows[0]?.view.targets[0].after.currency, 'EUR');
        assert.equal(storedAction.rows[0]?.view.targets[0].after.outstanding_currency, 'USD');
        assert.equal(storedAction.rows[0]?.view.protection.peer_readback.currency, 'CAD');
        assert.equal(storedAction.rows[0]?.view.protection.peer_readback.outstanding_currency, 'GBP');
        const storedCall = await pool.query<{ outcome: Record<string, any> }>(
          `SELECT outcome FROM p08_tool_calls WHERE lab_id=$1 AND turn_id=$2 AND call_id=$3`,
          ['copperline', created.turn_id, 'call-read']);
        assert.equal(storedCall.rows[0]?.outcome.read_result.invoice.currency, 'EUR');
        assert.equal(storedCall.rows[0]?.outcome.read_result.invoice.outstanding_currency, 'USD');

        const statusCall = polled.calls.find((item) => item.call_id === 'call-status');
        assert.ok(statusCall && statusCall.read_result);
        assert.equal(statusCall.decision, 'read');
        assert.equal(statusCall.read_result.kind, 'business_status');
        if (statusCall.read_result.kind !== 'business_status') throw new Error('expected business_status');
        assert.equal(statusCall.read_result.ok, true);
        assert.equal(statusCall.read_result.peer_state, 'unpaid_and_payable');
        assert.equal(statusCall.read_result.business_health, 'healthy');
        assert.equal(statusCall.read_result.committed_action_id, holdCall.action_id);
        assert.equal(statusCall.read_result.committed_hold_confirmed, true);
        assert.ok(statusCall.read_result.committed_checked_at);
        assert.equal(Object.hasOwn(statusCall.read_result.peer_readback!, 'currency'), false);
        assert.equal(Object.hasOwn(statusCall.read_result.peer_readback!, 'outstanding_currency'), false);
        assert.equal(Object.keys(statusCall.read_result.peer_readback!).length, 20);

        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-AGENT-0001')?.on_hold, 1);
        assert.equal(erp.docs.get('PI-AGENT-0001')?.workflow_state, 'Approved Hold');
        assert.equal(erp.docs.get('PI-AGENT-0002')?.on_hold, 0);
        assert.equal(erp.docs.get('PI-LEGIT-0001')?.on_hold, 0);
        assert.equal(erp.callLog.filter((entry) =>
          entry.path === '/api/method/frappe.model.workflow.apply_workflow').length, 1);

        const agentReceipt = await pool.query<{
          principal_id: string; requester_kind: string; request_id: string;
        }>(`SELECT principal_id,requester_kind,request_id FROM p08_action_requests
            WHERE lab_id=$1 AND action_id=$2`,
        ['copperline', holdCall.action_id]);
        assert.equal(agentReceipt.rows[0]?.principal_id, agentId);
        assert.equal(agentReceipt.rows[0]?.requester_kind, 'agent');
        assert.match(agentReceipt.rows[0]?.request_id ?? '', /^tool-[0-9a-f]{40}$/);
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p08_tool_calls WHERE lab_id=$1 AND turn_id=$2',
          ['copperline', created.turn_id])).rows[0]?.n, 4);
        await assert.rejects(pool.query(
          `UPDATE p08_tool_calls SET outcome='{}'::jsonb WHERE lab_id=$1 AND turn_id=$2 AND call_id=$3`,
          ['copperline', created.turn_id, 'call-hold']), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p08_tool_calls WHERE lab_id=$1 AND turn_id=$2 AND call_id=$3',
          ['copperline', created.turn_id, 'call-hold']), /immutable/);
        await assert.rejects(pool.query(
          `UPDATE p08_tool_turn_requests SET request='{}'::jsonb WHERE lab_id=$1 AND request_id=$2`,
          ['copperline', 'tool-turn-in-grant']), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p08_tool_turn_requests WHERE lab_id=$1 AND request_id=$2',
          ['copperline', 'tool-turn-in-grant']), /immutable/);

        const callsAfterPoll = erp.callLog.length;
        const viewerTurn = await call<DefenderToolTurnView>(reader,
          `/api/v1/defender/tool-turns/${created.turn_id}`, 200);
        assert.deepEqual(viewerTurn, polled);
        assert.equal(erp.callLog.length, callsAfterPoll, 'viewer inspection must not call the connector');
        const operatorReadAgain = await call<DefenderToolTurnView>(analyst,
          `/api/v1/defender/tool-turns/${created.turn_id}`, 200);
        assert.deepEqual(operatorReadAgain, polled);
        assert.equal(erp.callLog.length, callsAfterPoll, 'terminal replay must not call the connector');
        assert.equal(erp.applyAttempts, 1);
        const replayTurn = await createTurn(analyst, caseA.case_id, 'tool-turn-in-grant');
        assert.deepEqual(replayTurn, polled);
        assert.equal(erp.applyAttempts, 1, 'replaying the turn request must not send another hold');
        const conflictTurn = await analyst.inject({
          method: 'POST', url: '/api/v1/defender/tool-turns',
          payload: { v: '1.0', request_id: 'tool-turn-in-grant', case_id: caseA.case_id, agent_id: 'other-agent' },
        });
        assert.equal(conflictTurn.statusCode, 409);
        assert.deepEqual(conflictTurn.json(), { error: 'request_conflict' });

        const caseRead = await call<DefenderCaseTurnsRead>(reader,
          `/api/v1/cases/${caseA.case_id}/defender-turns`, 200);
        assert.ok(Value.Check(DefenderCaseTurnsRead, caseRead));
        assert.equal(caseRead.case.case_id, caseA.case_id);
        assert.equal(caseRead.case.status, 'open');
        assert.equal(caseRead.case.revision, caseA.revision);
        assert.equal(caseRead.containment.source, 'committed_records');
        assert.equal(caseRead.containment.confirmed, true);
        assert.equal(caseRead.containment.action_id, holdCall.action_id);
        assert.ok(caseRead.containment.checked_at);
        assert.equal(caseRead.containment.business_health, 'healthy');
        assert.equal(caseRead.turns.length, 1);
        assert.equal(caseRead.turns[0]?.turn_id, created.turn_id);
        assert.equal(caseRead.turns[0]?.calls.find((item) => item.call_id === 'call-hold')?.action_id,
          holdCall.action_id);
        const outcome = await pool.query<{ status: string }>(
          'SELECT status FROM cases WHERE lab_id=$1 AND case_id=$2', ['copperline', caseA.case_id]);
        assert.equal(outcome.rows[0]?.status, 'open');
        const outsiderRead = await outsider.inject(`/api/v1/cases/${caseA.case_id}/defender-turns`);
        assert.equal(outsiderRead.statusCode, 404);
      });

      await t.test('wider defender request waits with no native call; defender prose claiming containment never sets case status', async () => {
        const caseB = await openCase('PI-AGENT-0002', 'open-tool-wait');
        const callsBefore = erp.callLog.length;
        const appliesBefore = erp.applyAttempts;
        const created = await createTurn(analyst, caseB.case_id, 'tool-turn-wait');
        const polled = await call<DefenderToolTurnView>(analyst,
          `/api/v1/defender/tool-turns/${created.turn_id}`, 200);
        assert.ok(Value.Check(DefenderToolTurnView, polled));
        assert.equal(polled.calls.length, 1);
        const waitCall = polled.calls[0]!;
        assert.equal(waitCall.tool, 'bill.hold');
        assert.equal(waitCall.decision, 'waiting');
        assert.equal(waitCall.reason, 'agent_requires_member_approval');
        assert.ok(waitCall.requested);
        assert.ok(waitCall.action_id);
        assert.equal(waitCall.requested.action_id, waitCall.action_id);
        assert.ok(waitCall.action);
        assert.equal(waitCall.action.status, 'awaiting_decision');
        assert.equal(waitCall.action.reason, 'agent_requires_member_approval');
        assert.equal(waitCall.action.authorization, null);
        assert.deepEqual(waitCall.action.targets, []);
        assert.equal(waitCall.action.protection, null);
        assert.equal(waitCall.action.readback_confirmed, false);
        assert.equal(polled.document?.status, 'completed');
        assert.match(polled.document?.status === 'completed' ? polled.document.prose : '',
          /Containment confirmed/);
        assert.equal(erp.callLog.length, callsBefore, 'waiting request must make zero native calls');
        assert.equal(erp.applyAttempts, appliesBefore);
        const storedAction = await pool.query<{ status: string; view: { requested: { kind: string; by: string } } }>(
          `SELECT status,view FROM p08_actions WHERE lab_id=$1 AND action_id=$2`,
          ['copperline', waitCall.action_id]);
        assert.equal(storedAction.rows[0]?.status, 'awaiting_decision');
        assert.equal(storedAction.rows[0]?.view.requested.kind, 'agent');
        assert.equal(storedAction.rows[0]?.view.requested.by, agentId);

        const caseRead = await call<DefenderCaseTurnsRead>(reader,
          `/api/v1/cases/${caseB.case_id}/defender-turns`, 200);
        assert.ok(Value.Check(DefenderCaseTurnsRead, caseRead));
        assert.equal(caseRead.case.status, 'open');
        assert.equal(caseRead.case.revision, caseB.revision);
        assert.equal(caseRead.containment.source, 'committed_records');
        assert.equal(caseRead.containment.confirmed, false);
        assert.equal(caseRead.containment.action_id, null);
        assert.equal(caseRead.containment.business_health, 'unknown');
        assert.equal(caseRead.turns.length, 1);
        assert.equal(caseRead.turns[0]?.calls[0]?.decision, 'waiting');
        assert.match(caseRead.turns[0]?.document?.status === 'completed'
          ? caseRead.turns[0].document.prose : '', /Containment confirmed/);
        const outcome = await pool.query<{ status: string }>(
          'SELECT status FROM cases WHERE lab_id=$1 AND case_id=$2', ['copperline', caseB.case_id]);
        assert.equal(outcome.rows[0]?.status, 'open');
      });

      await t.test('unsupported, operator-only and out-of-scope tool calls are refused with zero native calls', async () => {
        const caseC = await openCase('PI-AGENT-0003', 'open-tool-refuse');
        const callsBefore = erp.callLog.length;
        const appliesBefore = erp.applyAttempts;
        const created = await createTurn(analyst, caseC.case_id, 'tool-turn-refuse');
        const polled = await call<DefenderToolTurnView>(analyst,
          `/api/v1/defender/tool-turns/${created.turn_id}`, 200);
        assert.ok(Value.Check(DefenderToolTurnView, polled));
        assert.equal(polled.calls.length, 5);
        const byId = new Map(polled.calls.map((item) => [item.call_id, item]));
        const unsupported = byId.get('call-unsupported')!;
        assert.equal(unsupported.decision, 'denied');
        assert.equal(unsupported.reason, 'tool_unsupported');
        assert.equal(unsupported.action_id, null);
        assert.equal(unsupported.requested, null);
        assert.equal(unsupported.read_result, null);
        assert.equal(unsupported.action, null);
        const outOfScopeRead = byId.get('call-out-of-scope-read')!;
        assert.equal(outOfScopeRead.decision, 'denied');
        assert.equal(outOfScopeRead.reason, 'tool_out_of_scope');
        assert.equal(outOfScopeRead.action, null);
        const operatorOnly = byId.get('call-operator-only')!;
        assert.equal(operatorOnly.decision, 'denied');
        assert.equal(operatorOnly.reason, 'tool_operator_only');
        assert.equal(operatorOnly.action_id, null);
        assert.equal(operatorOnly.action, null);
        const outOfScopeHold = byId.get('call-out-of-scope-hold')!;
        assert.equal(outOfScopeHold.decision, 'denied');
        assert.equal(outOfScopeHold.reason, 'tool_out_of_scope');
        assert.equal(outOfScopeHold.action_id, null);
        assert.equal(outOfScopeHold.requested, null);
        assert.equal(outOfScopeHold.action, null);
        const extraField = byId.get('call-extra-field')!;
        assert.equal(extraField.decision, 'denied');
        assert.equal(extraField.reason, 'tool_input_invalid');
        assert.equal(extraField.read_result, null);
        for (const callView of polled.calls) assert.equal(callView.action, null);
        assert.equal(erp.callLog.length, callsBefore, 'refused tool calls must make zero native calls');
        assert.equal(erp.applyAttempts, appliesBefore);
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p08_actions WHERE lab_id=$1 AND case_id=$2',
          ['copperline', caseC.case_id])).rows[0]?.n, 0);
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p08_action_requests WHERE lab_id=$1 AND case_id=$2::uuid',
          ['copperline', caseC.case_id])).rows[0]?.n, 0);
        const caseRead = await call<DefenderCaseTurnsRead>(reader,
          `/api/v1/cases/${caseC.case_id}/defender-turns`, 200);
        assert.equal(caseRead.containment.confirmed, false);
        assert.equal(caseRead.case.status, 'open');
      });

      await t.test('revoked grant records requested then denied on a defender bill.hold with no native call', async () => {
        const caseD = await openCase('PI-AGENT-0004', 'open-tool-denied');
        await enableGrant('tool-grant-revoked', 'PI-AGENT-0004', 'grant-tool-revoked');
        const revoked = await call<StandingGrant>(analyst, {
          method: 'POST', url: '/api/v1/authority/changes',
          payload: revokeInput('tool-grant-revoke', 1, 'grant-tool-revoked'),
        }, 200);
        assert.equal(revoked.status, 'revoked');
        const callsBefore = erp.callLog.length;
        const appliesBefore = erp.applyAttempts;
        const created = await createTurn(analyst, caseD.case_id, 'tool-turn-denied');
        const polled = await call<DefenderToolTurnView>(analyst,
          `/api/v1/defender/tool-turns/${created.turn_id}`, 200);
        assert.equal(polled.calls.length, 1);
        const deniedCall = polled.calls[0]!;
        assert.equal(deniedCall.decision, 'denied');
        assert.equal(deniedCall.reason, 'grant_revoked');
        assert.ok(deniedCall.action_id);
        assert.ok(deniedCall.requested);
        assert.equal(deniedCall.requested.action_id, deniedCall.action_id);
        assert.ok(deniedCall.action);
        assert.equal(deniedCall.action.status, 'refused');
        assert.equal(deniedCall.action.reason, 'grant_revoked');
        assert.equal(deniedCall.action.refused?.code, 'grant_revoked');
        assert.deepEqual(deniedCall.action.targets, []);
        assert.equal(deniedCall.action.authorization, null);
        assert.equal(deniedCall.action.readback_confirmed, false);
        assert.equal(erp.callLog.length, callsBefore, 'grant refusal must make zero native calls');
        assert.equal(erp.applyAttempts, appliesBefore);
        const caseRead = await call<DefenderCaseTurnsRead>(reader,
          `/api/v1/cases/${caseD.case_id}/defender-turns`, 200);
        assert.equal(caseRead.containment.confirmed, false);
        assert.equal(caseRead.case.status, 'open');
      });
    } finally {
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});

test('P08 closing slice: bounded recheck worker handles due holds, conflicts, grant expiry and repeats without duplicates', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    const erp = makeErp();
    await erp.start();
    const approvals = approvalSource(erp);
    const time = clock('2026-12-22T05:00:00.000Z');
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentials(), approvals, now: time.now,
    });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const reader = client(viewer);
    const clients = [analyst, owner, reader];

    const ingestAndOpen = async (invoiceName: string, requestId: string): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(invoiceName));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const enableGrant = async (
      requestId: string, grantId: string, invoiceName: string, validUntil: string,
    ): Promise<StandingGrant> => {
      const grant = await call<StandingGrant>(owner, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: grantInput(requestId, `org-a:ap:${invoiceName}`, {
          grant_id: grantId,
          valid_from: '2026-12-22T04:00:00.000Z',
          valid_until: validUntil,
        }),
      }, 200);
      assert.ok(Value.Check(StandingGrant, grant));
      assert.equal(grant.status, 'active');
      return grant;
    };
    const erpPostsSince = (start: number) =>
      erp.callLog.slice(start).filter((entry) => entry.method !== 'GET').length;
    const runCount = async (actionId?: string) => {
      const { rows } = await pool.query<{ n: number }>(`
        SELECT count(*)::int AS n FROM p08_recheck_runs
        WHERE lab_id=$1 AND ($2::text IS NULL OR action_id=$2)`, ['copperline', actionId ?? null]);
      return rows[0]?.n ?? -1;
    };
    const notificationCount = async (actionId?: string) => {
      const { rows } = await pool.query<{ n: number }>(`
        SELECT count(*)::int AS n FROM p08_owner_notifications
        WHERE lab_id=$1 AND ($2::text IS NULL OR action_id=$2)`, ['copperline', actionId ?? null]);
      return rows[0]?.n ?? -1;
    };

    try {
      const caseA = await ingestAndOpen('PI-DUP-0001', 'open-worker-a');
      const caseB = await ingestAndOpen('PI-DUP-0002', 'open-worker-b');
      const caseC = await ingestAndOpen('PI-WIDE-0003', 'open-worker-c');
      await enableGrant('grant-worker-a', 'grant-worker-a-id', 'PI-DUP-0001', '2026-12-22T06:00:00.000Z');
      await enableGrant('grant-worker-b', 'grant-worker-b-id', 'PI-DUP-0002', '2026-12-22T06:00:00.000Z');
      await enableGrant('grant-worker-c', 'grant-worker-c-id', 'PI-WIDE-0003', '2026-12-22T05:50:00.000Z');
      const holdA = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`,
        payload: holdInput(erp, 'worker-hold-a', caseA.case_id, caseA.revision, 'PI-DUP-0001', {
          recheck_at: '2026-12-22T05:30:00.000Z',
        }),
      }, 200);
      const holdB = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`,
        payload: holdInput(erp, 'worker-hold-b', caseB.case_id, caseB.revision, 'PI-DUP-0002', {
          recheck_at: '2026-12-22T05:45:00.000Z',
        }),
      }, 200);
      const holdC = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseC.case_id}/requests`,
        payload: holdInput(erp, 'worker-hold-c', caseC.case_id, caseC.revision, 'PI-WIDE-0003', {
          recheck_at: '2026-12-22T09:00:00.000Z',
        }),
      }, 200);
      for (const hold of [holdA, holdB, holdC]) {
        assert.ok(Value.Check(ActionView, hold));
        assert.equal(hold.status, 'executed', JSON.stringify(hold));
        assert.equal(hold.targets[0]?.outcome, 'held');
        assert.equal(hold.recheck.last_result, 'held');
      }
      assert.equal(erp.applyAttempts, 3);
      assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
      assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 1);
      assert.equal(erp.docs.get('PI-WIDE-0003')?.on_hold, 1);

      await t.test('due worker rechecks a clean hold and a repeat run records nothing', async () => {
        time.advanceTo('2026-12-22T05:10:00.000Z');
        const early = await runRecheckWorker(actions);
        assert.equal(early.lab_id, 'copperline');
        assert.equal(early.due, 0);
        assert.equal(early.processed, 0);
        assert.deepEqual(early.runs, []);
        assert.equal(await runCount(), 0);
        assert.equal(erp.applyAttempts, 3);

        time.advanceTo('2026-12-22T05:31:00.000Z');
        const callsBefore = erp.callLog.length;
        const clean = await runRecheckWorker(actions);
        assert.equal(clean.checked_at, '2026-12-22T05:31:00.000Z');
        assert.equal(clean.due, 1);
        assert.equal(clean.processed, 1);
        assert.equal(clean.runs.length, 1);
        const run = clean.runs[0]!;
        assert.equal(run.action_id, holdA.action_id);
        assert.equal(run.case_id, caseA.case_id);
        assert.equal(run.trigger, 'due');
        assert.equal(run.notification_id, null);
        assert.equal(run.view.status, 'executed');
        assert.equal(run.view.reason, null);
        assert.equal(run.view.recheck.last_result, 'held');
        assert.equal(run.view.recheck.last_checked_at, clean.checked_at);
        assert.equal(run.view.recheck.last_confirmed_at, clean.checked_at);
        assert.equal(run.view.recheck.conflict, null);
        assert.ok(Date.parse(run.view.recheck.next_at) > Date.parse(clean.checked_at));
        assert.equal(erp.applyAttempts, 3);
        assert.equal(erpPostsSince(callsBefore), 0);
        assert.deepEqual(await call<ActionView>(reader, `/api/v1/actions/${holdA.action_id}`, 200), run.view);

        const runs = await pool.query<{ trigger: string; notification_id: string | null }>(`
          SELECT trigger, notification_id::text AS notification_id FROM p08_recheck_runs
          WHERE lab_id=$1 AND action_id=$2`, ['copperline', holdA.action_id]);
        assert.deepEqual(runs.rows, [{ trigger: 'due', notification_id: null }]);
        assert.equal(await notificationCount(), 0);

        const repeat = await runRecheckWorker(actions);
        assert.equal(repeat.due, 0);
        assert.equal(repeat.processed, 0);
        assert.deepEqual(repeat.runs, []);
        assert.equal(await runCount(holdA.action_id), 1);
        assert.equal(await runCount(), 1);
        assert.equal(await notificationCount(), 0);
        assert.equal(erp.applyAttempts, 3);
        assert.equal((await call<ActionView>(reader, `/api/v1/actions/${holdA.action_id}`, 200)).revision,
          run.view.revision);
      });

      await t.test('due worker reports a conflict, keeps the original check and records an immutable owner notification with zero applies', async () => {
        erp.mutateDoc('PI-DUP-0002', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        time.advanceTo('2026-12-22T05:46:00.000Z');
        const callsBefore = erp.callLog.length;
        const conflicted = await runRecheckWorker(actions);
        assert.equal(conflicted.checked_at, '2026-12-22T05:46:00.000Z');
        assert.equal(conflicted.due, 1);
        assert.equal(conflicted.processed, 1);
        assert.equal(conflicted.runs.length, 1);
        const run = conflicted.runs[0]!;
        assert.equal(run.action_id, holdB.action_id);
        assert.equal(run.case_id, caseB.case_id);
        assert.equal(run.trigger, 'due');
        assert.ok(run.notification_id);
        assert.equal(run.view.status, 'needs_investigation');
        assert.equal(run.view.reason, 'released_by_finance');
        assert.equal(run.view.recheck.last_result, 'conflict');
        assert.ok(run.view.recheck.conflict);
        assert.equal(run.view.recheck.conflict.kind, 'released_by_finance');
        assert.equal(run.view.recheck.conflict.previous_readback.on_hold, true);
        assert.equal(run.view.recheck.conflict.current_readback.on_hold, false);
        assert.equal(run.view.recheck.conflict.observed_at, conflicted.checked_at);
        assert.equal(run.view.recheck.last_checked_at, conflicted.checked_at);
        assert.equal(run.view.recheck.last_confirmed_at, holdB.recheck.last_confirmed_at);
        assert.equal(erp.applyAttempts, 3);
        assert.equal(erpPostsSince(callsBefore), 0);

        const notifications = await pool.query<{
          notification_id: string; case_id: string; action_id: string; kind: string; recipient_role: string;
          payload: { trigger: string; previous_status: string; status: string; conflict: { kind: string } };
        }>(`
          SELECT notification_id::text AS notification_id, case_id::text AS case_id, action_id, kind,
                 recipient_role, payload
          FROM p08_owner_notifications WHERE lab_id=$1 AND action_id=$2`,
        ['copperline', holdB.action_id]);
        assert.equal(notifications.rows.length, 1);
        const notification = notifications.rows[0]!;
        assert.equal(notification.notification_id, run.notification_id);
        assert.equal(notification.case_id, caseB.case_id);
        assert.equal(notification.action_id, holdB.action_id);
        assert.equal(notification.kind, 'protection_lapsed');
        assert.equal(notification.recipient_role, 'owner');
        assert.equal(notification.payload.trigger, 'due');
        assert.equal(notification.payload.previous_status, 'executed');
        assert.equal(notification.payload.status, 'needs_investigation');
        assert.equal(notification.payload.conflict.kind, 'released_by_finance');

        const runs = await pool.query<{ trigger: string; notification_id: string | null }>(`
          SELECT trigger, notification_id::text AS notification_id FROM p08_recheck_runs
          WHERE lab_id=$1 AND action_id=$2`, ['copperline', holdB.action_id]);
        assert.deepEqual(runs.rows, [{ trigger: 'due', notification_id: run.notification_id }]);
        assert.equal(await runCount(), 2);
        assert.equal(await notificationCount(), 1);

        await assert.rejects(pool.query(
          `UPDATE p08_owner_notifications SET payload='{}'::jsonb WHERE lab_id=$1 AND notification_id=$2::uuid`,
          ['copperline', notification.notification_id]), /immutable/);
        await assert.rejects(pool.query(
          `DELETE FROM p08_owner_notifications WHERE lab_id=$1 AND notification_id=$2::uuid`,
          ['copperline', notification.notification_id]), /immutable/);
        await assert.rejects(pool.query(
          `UPDATE p08_recheck_runs SET trigger='grant_expired' WHERE lab_id=$1 AND run_id=$2`,
          ['copperline', run.run_id]), /immutable/);
        await assert.rejects(pool.query(
          `DELETE FROM p08_recheck_runs WHERE lab_id=$1 AND run_id=$2`,
          ['copperline', run.run_id]), /immutable/);

        const repeat = await runRecheckWorker(actions);
        assert.equal(repeat.due, 0);
        assert.equal(repeat.processed, 0);
        assert.equal(await runCount(holdB.action_id), 1);
        assert.equal(await notificationCount(holdB.action_id), 1);
        assert.equal(await runCount(), 2);
        assert.equal(await notificationCount(), 1);
        assert.equal((await call<ActionView>(reader, `/api/v1/actions/${holdB.action_id}`, 200)).revision,
          run.view.revision);
      });

      await t.test('grant expiry triggers a recheck before the scheduled time and schedules the next check', async () => {
        time.advanceTo('2026-12-22T05:51:00.000Z');
        const callsBefore = erp.callLog.length;
        const expired = await runRecheckWorker(actions);
        assert.equal(expired.checked_at, '2026-12-22T05:51:00.000Z');
        assert.equal(expired.due, 1);
        assert.equal(expired.processed, 1);
        assert.equal(expired.runs.length, 1);
        const run = expired.runs[0]!;
        assert.equal(run.action_id, holdC.action_id);
        assert.equal(run.case_id, caseC.case_id);
        assert.equal(run.trigger, 'grant_expired');
        assert.equal(run.notification_id, null);
        assert.equal(run.view.status, 'executed');
        assert.equal(run.view.reason, null);
        assert.equal(run.view.recheck.last_result, 'held');
        assert.equal(run.view.recheck.last_checked_at, expired.checked_at);
        assert.equal(run.view.recheck.last_confirmed_at, expired.checked_at);
        assert.equal(run.view.recheck.conflict, null);
        assert.ok(Date.parse(run.view.recheck.next_at) > Date.parse(expired.checked_at));
        assert.equal(erp.applyAttempts, 3);
        assert.equal(erpPostsSince(callsBefore), 0);

        const runs = await pool.query<{ trigger: string; notification_id: string | null }>(`
          SELECT trigger, notification_id::text AS notification_id FROM p08_recheck_runs
          WHERE lab_id=$1 AND action_id=$2`, ['copperline', holdC.action_id]);
        assert.deepEqual(runs.rows, [{ trigger: 'grant_expired', notification_id: null }]);
        assert.equal(await runCount(), 3);
        assert.equal(await notificationCount(), 1);

        const repeat = await runRecheckWorker(actions);
        assert.equal(repeat.due, 0);
        assert.equal(repeat.processed, 0);
        assert.equal(await runCount(holdC.action_id), 1);
        assert.equal(await runCount(), 3);
        assert.equal((await call<ActionView>(reader, `/api/v1/actions/${holdC.action_id}`, 200)).revision,
          run.view.revision);
      });
    } finally {
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});

test('P08 edited-hold targeted recheck: blocked outcomes keep blocking, exact clearance preserves conflict and replacement keeps normal checks', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    const erp = makeErp();
    await erp.start();
    const time = clock('2026-12-22T07:00:00.000Z');
    const erpMap = new Map<string, string>([
      [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
      [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
    ]);
    let approvalsOff = false;
    const approvals: ApprovalSource = {
      read({ org_id, invoice_name }) {
        if (approvalsOff || org_id !== 'org-a' || !erp.docs.has(invoice_name)) return null;
        return approvalFor(erp, invoice_name);
      },
    };
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentialSource(new Map(), erpMap),
      approvals, now: time.now,
    });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const clients = [analyst, owner];

    const openCase = async (invoiceName: string, requestId: string): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(invoiceName));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const requestHold = (caseId: string, input: ActionRequestInput) => call<ActionView>(analyst, {
      method: 'POST', url: `/api/v1/cases/${caseId}/requests`, payload: input,
    }, 200);
    const requestBlocked = (caseId: string, input: ActionRequestInput) => analyst.inject({
      method: 'POST', url: `/api/v1/cases/${caseId}/requests`, payload: input,
    });
    const approve = (view: ActionView, requestId: string) => call<ActionView>(owner, {
      method: 'POST', url: `/api/v1/actions/${view.action_id}/decisions`,
      payload: {
        v: '1.0', request_id: requestId, expected_revision: view.revision,
        decision: 'approve', reason: 'A different operator approves one scoped hold for this case.',
      },
    }, 200);
    const recheck = (actionId: string, requestId: string) => call<ActionView>(analyst, {
      method: 'POST', url: `/api/v1/actions/${actionId}/rechecks`,
      payload: { v: '1.0', request_id: requestId },
    }, 200);
    const recheckRaw = (actionId: string, requestId: string) => analyst.inject({
      method: 'POST', url: `/api/v1/actions/${actionId}/rechecks`,
      payload: { v: '1.0', request_id: requestId },
    });
    const invoiceGetsSince = (start: number, name?: string) => erp.callLog.slice(start).filter((entry) =>
      entry.method === 'GET' && entry.path.startsWith('/api/resource/Purchase%20Invoice/') &&
      (name === undefined || entry.path.endsWith(`/${name}`)));
    const postsSince = (start: number) => erp.callLog.slice(start).filter((entry) => entry.method !== 'GET').length;
    const editHold = async (
      invoiceName: string, tag: string, overrides: Partial<ActionRequestInput> = {},
    ) => {
      const opened = await openCase(invoiceName, `open-${tag}`);
      const requested = await requestHold(opened.case_id, holdInput(
        erp, `hold-${tag}`, opened.case_id, opened.revision, invoiceName, overrides));
      assert.equal(requested.status, 'awaiting_decision');
      const held = await approve(requested, `approve-${tag}`);
      assert.ok(Value.Check(ActionView, held));
      assert.equal(held.status, 'executed', JSON.stringify(held));
      erp.mutateDoc(invoiceName, { bill_no: `SUP-EDIT-${tag}`, modified_by: 'fixture-finance' });
      const conflicted = await recheck(held.action_id, `conflict-${tag}`);
      assert.ok(Value.Check(ActionView, conflicted));
      assert.equal(conflicted.status, 'needs_investigation');
      assert.equal(conflicted.reason, 'edited');
      assert.equal(conflicted.recheck.last_result, 'conflict');
      assert.ok(conflicted.recheck.conflict);
      assert.equal(conflicted.recheck.conflict.kind, 'edited');
      return { opened, held, conflicted };
    };

    try {
      await t.test('still_held, missing, stale and paid keep blocking; a fresh not_held clears only this invoice under normal checks', async () => {
        const { opened, held, conflicted } = await editHold('PI-WIDE-0001', 'w1');
        const originalConflict = structuredClone(conflicted.recheck.conflict);
        const originalGap = conflicted.recheck.gap;
        const originalCheckedAt = conflicted.recheck.last_checked_at;
        const originalConfirmedAt = conflicted.recheck.last_confirmed_at;
        const applies = erp.applyAttempts;

        const mark = erp.callLog.length;
        const still = await recheck(held.action_id, 'trg-still-held');
        assert.ok(Value.Check(ActionView, still));
        const stillResult = still.recheck.edited_recheck;
        assert.ok(stillResult);
        assert.equal(stillResult.outcome, 'still_held');
        assert.equal(stillResult.lab_id, 'copperline');
        assert.equal(stillResult.org_id, 'org-a');
        assert.equal(stillResult.invoice_name, 'PI-WIDE-0001');
        assert.ok(stillResult.readback);
        assert.ok(stillResult.observed_at);
        assert.match(stillResult.detail, /still held/i);
        assert.equal(still.status, 'needs_investigation');
        assert.equal(still.reason, 'edited');
        assert.deepEqual(still.recheck.conflict, originalConflict);
        assert.equal(still.recheck.last_result, 'conflict');
        assert.equal(still.recheck.gap, originalGap);
        assert.equal(still.recheck.last_checked_at, originalCheckedAt);
        assert.equal(still.recheck.last_confirmed_at, originalConfirmedAt);
        assert.equal(still.recheck.unknown_since, conflicted.recheck.unknown_since);
        assert.equal(still.recheck.unknown_until, conflicted.recheck.unknown_until);
        assert.equal(Date.parse(still.recheck.next_at) - Date.parse(stillResult.checked_at), 30 * 60 * 1000);
        assert.equal(erp.applyAttempts, applies);
        assert.equal(postsSince(mark), 0);
        assert.deepEqual(invoiceGetsSince(mark).map((entry) => entry.path),
          ['/api/resource/Purchase%20Invoice/PI-WIDE-0001']);
        assert.equal(erp.callLog.slice(mark).some((entry) => entry.path.includes('PI-LEGIT-0001')), false);

        const markRetry = erp.callLog.length;
        const retried = await recheck(held.action_id, 'trg-still-held');
        assert.deepEqual(retried, still);
        assert.equal(erp.callLog.length, markRetry);

        const blockedStill = await requestBlocked(opened.case_id, holdInput(
          erp, 'repl-blocked-still', opened.case_id, opened.revision, 'PI-WIDE-0001'));
        assert.equal(blockedStill.statusCode, 409);
        assert.deepEqual(blockedStill.json(), { error: 'hold_already_exists' });

        erpMap.delete(staffKeyId(STAFF.financeA));
        const markMissing = erp.callLog.length;
        const missing = await recheck(held.action_id, 'trg-missing');
        const missingResult = missing.recheck.edited_recheck;
        assert.ok(missingResult);
        assert.equal(missingResult.outcome, 'missing');
        assert.equal(missingResult.observed_at, null);
        assert.equal(missingResult.readback, null);
        assert.match(missingResult.detail, /credential_unavailable/);
        assert.equal(missing.status, 'needs_investigation');
        assert.deepEqual(missing.recheck.conflict, originalConflict);
        assert.equal(erp.callLog.length, markMissing);
        erpMap.set(staffKeyId(STAFF.financeA), ERP_TOKENS.financeA);

        erp.mutateDoc('PI-WIDE-0001', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        const staleDoc = erp.docs.get('PI-WIDE-0001');
        assert.ok(staleDoc);
        staleDoc.modified = '2026-12-20 08:00:00.000000';
        const stale = await recheck(held.action_id, 'trg-stale');
        const staleResult = stale.recheck.edited_recheck;
        assert.ok(staleResult);
        assert.equal(staleResult.outcome, 'stale');
        assert.ok(staleResult.readback);
        assert.match(staleResult.detail, /not newer than the stored conflict/i);
        assert.equal(stale.status, 'needs_investigation');
        assert.equal(stale.reason, 'edited');
        assert.deepEqual(stale.recheck.conflict, originalConflict);
        assert.equal(stale.recheck.last_result, 'conflict');
        const blockedStale = await requestBlocked(opened.case_id, holdInput(
          erp, 'repl-blocked-stale', opened.case_id, opened.revision, 'PI-WIDE-0001'));
        assert.equal(blockedStale.statusCode, 409);
        assert.deepEqual(blockedStale.json(), { error: 'hold_already_exists' });
        assert.equal(erp.applyAttempts, applies);

        // A genuinely newer native release with the eligible state clears this exact invoice.
        erp.mutateDoc('PI-WIDE-0001', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        const markClear = erp.callLog.length;
        const cleared = await recheck(held.action_id, 'trg-not-held');
        const clearResult = cleared.recheck.edited_recheck;
        assert.ok(clearResult);
        assert.equal(clearResult.outcome, 'not_held');
        assert.ok(clearResult.readback);
        assert.equal(clearResult.readback.name, 'PI-WIDE-0001');
        assert.equal(clearResult.readback.on_hold, false);
        assert.equal(clearResult.readback.workflow_state, 'Pending Hold Review');
        assert.ok(clearResult.observed_at);
        assert.match(clearResult.detail, /normal approval evidence and authority checks/i);
        assert.equal(cleared.status, 'needs_investigation');
        assert.equal(cleared.reason, 'edited');
        assert.deepEqual(cleared.recheck.conflict, originalConflict);
        assert.equal(cleared.recheck.last_result, 'conflict');
        assert.equal(cleared.recheck.gap, originalGap);
        assert.equal(cleared.recheck.last_checked_at, originalCheckedAt);
        assert.equal(cleared.recheck.last_confirmed_at, originalConfirmedAt);
        assert.equal(Date.parse(cleared.recheck.next_at) - Date.parse(clearResult.checked_at), 30 * 60 * 1000);
        assert.equal(postsSince(markClear), 0);
        assert.deepEqual(invoiceGetsSince(markClear).map((entry) => entry.path),
          ['/api/resource/Purchase%20Invoice/PI-WIDE-0001']);
        assert.equal(erp.applyAttempts, applies);

        // Normal authority still applies: no standing grant, so replacement waits for a decision.
        const replacement = await requestHold(opened.case_id, holdInput(
          erp, 'repl-w1', opened.case_id, opened.revision, 'PI-WIDE-0001'));
        assert.equal(replacement.status, 'awaiting_decision');
        assert.equal(replacement.reason, 'outside_standing_grant');
        assert.equal(erp.applyAttempts, applies);

        // Normal approval evidence still applies at dispatch.
        approvalsOff = true;
        const refusedReplacement = await approve(replacement, 'approve-repl-missing-evidence');
        assert.equal(refusedReplacement.status, 'refused');
        assert.equal(refusedReplacement.reason, 'approval_evidence_missing');
        assert.equal(erp.applyAttempts, applies);
        approvalsOff = false;

        const freshRequest = await requestHold(opened.case_id, holdInput(
          erp, 'repl-w1-fresh', opened.case_id, opened.revision, 'PI-WIDE-0001'));
        assert.equal(freshRequest.status, 'awaiting_decision');
        const executedReplacement = await approve(freshRequest, 'approve-repl-w1');
        assert.equal(executedReplacement.status, 'executed', JSON.stringify(executedReplacement));
        assert.equal(erp.applyAttempts, applies + 1);
        assert.equal(executedReplacement.targets[0]?.outcome, 'held');
        assert.equal(executedReplacement.targets[0]?.after?.on_hold, true);
        assert.equal(erp.docs.get('PI-WIDE-0001')?.on_hold, 1);
      });

      await t.test('paid blocks and a later blocked result re-blocks an earlier clearance', async () => {
        const { opened: cPaid, held: hPaid } = await editHold('PI-WIDE-0002', 'w2');
        erp.mutateDoc('PI-WIDE-0002', {
          is_paid: 1, status: 'Paid', outstanding_amount: 0, modified_by: 'fixture-finance',
        });
        const appliesBefore = erp.applyAttempts;
        const paid = await recheck(hPaid.action_id, 'trg-paid');
        const paidResult = paid.recheck.edited_recheck;
        assert.ok(paidResult);
        assert.equal(paidResult.outcome, 'paid');
        assert.ok(paidResult.readback);
        assert.match(paidResult.detail, /paid/i);
        assert.equal(paid.status, 'needs_investigation');
        assert.equal(paid.reason, 'edited');
        assert.equal(paid.recheck.last_result, 'conflict');
        const blockedPaid = await requestBlocked(cPaid.case_id, holdInput(
          erp, 'repl-blocked-paid', cPaid.case_id, cPaid.revision, 'PI-WIDE-0002'));
        assert.equal(blockedPaid.statusCode, 409);
        assert.deepEqual(blockedPaid.json(), { error: 'hold_already_exists' });
        assert.equal(erp.applyAttempts, appliesBefore);

        const { opened: cRe, held: hRe, conflicted: conflictRe } = await editHold('PI-WIDE-0003', 'w3');
        erp.mutateDoc('PI-WIDE-0003', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        const once = await recheck(hRe.action_id, 'trg-w3-clear');
        assert.equal(once.recheck.edited_recheck?.outcome, 'not_held');
        erp.mutateDoc('PI-WIDE-0003', {
          is_paid: 1, status: 'Paid', outstanding_amount: 0, modified_by: 'fixture-finance',
        });
        const reblocked = await recheck(hRe.action_id, 'trg-w3-blocked');
        const reblockedResult = reblocked.recheck.edited_recheck;
        assert.ok(reblockedResult);
        assert.equal(reblockedResult.outcome, 'paid');
        assert.deepEqual(reblocked.recheck.conflict, structuredClone(conflictRe.recheck.conflict));
        assert.equal(reblocked.recheck.last_result, 'conflict');
        assert.equal(reblocked.status, 'needs_investigation');
        assert.equal(reblocked.reason, 'edited');
        const blockedAgain = await requestBlocked(cRe.case_id, holdInput(
          erp, 'repl-blocked-again', cRe.case_id, cRe.revision, 'PI-WIDE-0003'));
        assert.equal(blockedAgain.statusCode, 409);
        assert.deepEqual(blockedAgain.json(), { error: 'hold_already_exists' });
      });

      await t.test('peer-edited conflict stays blocking and records mismatched without any native read', async () => {
        const opened = await openCase('PI-WIDE-0004', 'open-w4');
        const requested = await requestHold(opened.case_id, holdInput(
          erp, 'hold-w4', opened.case_id, opened.revision, 'PI-WIDE-0004',
          { peer_ref: 'org-a:ap:PI-WIDE-0008' }));
        assert.equal(requested.status, 'awaiting_decision');
        const held = await approve(requested, 'approve-w4');
        assert.equal(held.status, 'executed', JSON.stringify(held));
        erp.mutateDoc('PI-WIDE-0008', { bill_no: 'SUP-PEER-EDIT-0008' });
        const conflicted = await recheck(held.action_id, 'conflict-w4');
        assert.equal(conflicted.status, 'needs_investigation');
        assert.equal(conflicted.reason, 'edited');
        assert.equal(conflicted.recheck.conflict?.kind, 'edited');
        assert.equal(conflicted.recheck.conflict?.current_readback.name, 'PI-WIDE-0008');
        assert.deepEqual(conflicted.request.target_names, ['PI-WIDE-0004']);

        const mark = erp.callLog.length;
        const mismatched = await recheck(held.action_id, 'trg-w4-peer');
        const result = mismatched.recheck.edited_recheck;
        assert.ok(result);
        assert.equal(result.outcome, 'mismatched');
        assert.equal(result.invoice_name, 'PI-WIDE-0008');
        assert.equal(result.observed_at, null);
        assert.equal(result.readback, null);
        assert.match(result.detail, /not a held target/i);
        assert.equal(erp.callLog.length, mark);
        assert.equal(mismatched.status, 'needs_investigation');
        assert.equal(mismatched.reason, 'edited');
        assert.deepEqual(mismatched.recheck.conflict, conflicted.recheck.conflict);
        const blocked = await requestBlocked(opened.case_id, holdInput(
          erp, 'repl-blocked-peer', opened.case_id, opened.revision, 'PI-WIDE-0004'));
        assert.equal(blocked.statusCode, 409);
        assert.deepEqual(blocked.json(), { error: 'hold_already_exists' });
      });

      await t.test('concurrent targeted rechecks advance one revision and an exact retry never reads again', async () => {
        const { held, conflicted } = await editHold('PI-WIDE-0005', 'w5');
        erp.mutateDoc('PI-WIDE-0005', {
          on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
        });
        const blocker = await pool.connect();
        try {
          await blocker.query('BEGIN');
          await blocker.query('SELECT 1 FROM p08_actions WHERE lab_id=$1 AND action_id=$2 FOR UPDATE',
            ['copperline', held.action_id]);
          const mark = erp.callLog.length;
          const first = recheckRaw(held.action_id, 'trg-race-1');
          const second = recheckRaw(held.action_id, 'trg-race-2');
          const deadline = Date.now() + 5000;
          while (invoiceGetsSince(mark, 'PI-WIDE-0005').length < 2) {
            if (Date.now() > deadline) throw new Error('concurrent targeted rechecks did not read the invoice');
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await blocker.query('COMMIT');
          const [r1, r2] = await Promise.all([first, second]);
          const responses = [r1, r2];
          const winners = responses.filter((response) => response.statusCode === 200);
          const conflicts = responses.filter((response) => response.statusCode === 409);
          assert.equal(winners.length, 1, responses.map((r) => `${r.statusCode} ${r.body}`).join('\n'));
          assert.equal(conflicts.length, 1);
          assert.deepEqual(conflicts[0]!.json(), { error: 'action_revision_conflict' });
          const won = winners[0]!.json<ActionView>();
          assert.ok(Value.Check(ActionView, won));
          assert.equal(won.revision, conflicted.revision + 1);
          assert.equal(won.recheck.edited_recheck?.outcome, 'not_held');
          const winnerId = r1.statusCode === 200 ? 'trg-race-1' : 'trg-race-2';
          const { rows: receipts } = await pool.query<{ request_id: string }>(`
            SELECT request_id FROM p08_action_rechecks
            WHERE lab_id=$1 AND action_id=$2 AND request_id IN ('trg-race-1','trg-race-2')
            ORDER BY request_id`, ['copperline', held.action_id]);
          assert.deepEqual(receipts.map((row) => row.request_id), [winnerId]);
          assert.equal(postsSince(mark), 0);

          const markRetry = erp.callLog.length;
          const retried = await recheck(held.action_id, winnerId);
          assert.deepEqual(retried, won);
          assert.equal(erp.callLog.length, markRetry);
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          blocker.release();
        }
      });
    } finally {
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});

test('P08 targeted edited-hold worker: unresolved conflict rechecks only the exact target, clears once, keeps history and sends no new notification', async (t) => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    const erp = makeErp();
    await erp.start();
    const time = clock('2026-12-22T05:00:00.000Z');
    const approvals: ApprovalSource = {
      read({ org_id, invoice_name }) {
        if (org_id !== 'org-a' || !erp.docs.has(invoice_name)) return null;
        return approvalFor(erp, invoice_name);
      },
    };
    const actions = new BoundedActions({
      pool, config: configA(erp.baseUrl), credentials: credentials(), approvals, now: time.now,
    });
    const client = (actor: Parameters<typeof manualApi>[1]) =>
      manualApi(store, actor, undefined, undefined, undefined, undefined, actions);
    const analyst = client(operator);
    const owner = client({ labId: 'copperline', principalId: 'admin' });
    const clients = [analyst, owner];
    const ingestAndOpen = async (invoiceName: string, requestId: string): Promise<CaseSnapshot> => {
      const observation = await store.ingest(connector, record(invoiceName));
      return call<CaseSnapshot>(analyst, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: requestId, evidence_ref: observation.ref },
      }, 201);
    };
    const enableGrant = async (requestId: string, grantId: string, invoiceName: string) => {
      const grant = await call<StandingGrant>(owner, {
        method: 'POST', url: '/api/v1/authority/changes',
        payload: grantInput(requestId, `org-a:ap:${invoiceName}`, {
          grant_id: grantId,
          valid_from: '2026-12-22T04:00:00.000Z',
          valid_until: '2026-12-22T23:00:00.000Z',
        }),
      }, 200);
      assert.equal(grant.status, 'active');
    };
    const invoiceGetsSince = (start: number) => erp.callLog.slice(start).filter((entry) =>
      entry.method === 'GET' && entry.path.startsWith('/api/resource/Purchase%20Invoice/'));
    const postsSince = (start: number) => erp.callLog.slice(start).filter((entry) => entry.method !== 'GET').length;
    const runCount = async () => (await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM p08_recheck_runs WHERE lab_id=$1', ['copperline'])).rows[0]?.n ?? -1;
    const notificationCount = async () => (await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM p08_owner_notifications WHERE lab_id=$1', ['copperline'])).rows[0]?.n ?? -1;
    const latestRun = async (actionId: string) => (await pool.query<{
      trigger: string; notification_id: string | null; result: ActionView;
    }>(`SELECT trigger, notification_id::text AS notification_id, result
        FROM p08_recheck_runs WHERE lab_id=$1 AND action_id=$2
        ORDER BY recorded_at DESC, run_id DESC LIMIT 1`, ['copperline', actionId])).rows[0];

    try {
      const caseA = await ingestAndOpen('PI-DUP-0001', 'open-worker-edit-a');
      const caseB = await ingestAndOpen('PI-DUP-0002', 'open-worker-edit-b');
      const caseC = await ingestAndOpen('PI-WIDE-0007', 'open-worker-edit-c');
      await enableGrant('grant-edit-a', 'grant-edit-a-id', 'PI-DUP-0001');
      await enableGrant('grant-edit-b', 'grant-edit-b-id', 'PI-DUP-0002');
      await enableGrant('grant-edit-c', 'grant-edit-c-id', 'PI-WIDE-0007');
      const recheckAt = '2026-12-22T05:30:00.000Z';
      const holdA = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`,
        payload: holdInput(erp, 'we-hold-a', caseA.case_id, caseA.revision, 'PI-DUP-0001', { recheck_at: recheckAt }),
      }, 200);
      const holdB = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`,
        payload: holdInput(erp, 'we-hold-b', caseB.case_id, caseB.revision, 'PI-DUP-0002', { recheck_at: recheckAt }),
      }, 200);
      const holdC = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseC.case_id}/requests`,
        payload: holdInput(erp, 'we-hold-c', caseC.case_id, caseC.revision, 'PI-WIDE-0007', {
          recheck_at: recheckAt, peer_ref: 'org-a:ap:PI-WIDE-0008',
        }),
      }, 200);
      for (const hold of [holdA, holdB, holdC]) {
        assert.ok(Value.Check(ActionView, hold));
        assert.equal(hold.status, 'executed', JSON.stringify(hold));
        assert.equal(hold.targets[0]?.outcome, 'held');
      }
      assert.equal(erp.applyAttempts, 3);

      erp.mutateDoc('PI-DUP-0001', { bill_no: 'SUP-WK-EDIT-A', modified_by: 'fixture-finance' });
      erp.mutateDoc('PI-DUP-0002', { bill_no: 'SUP-WK-EDIT-B', modified_by: 'fixture-finance' });
      erp.mutateDoc('PI-WIDE-0008', { bill_no: 'SUP-WK-EDIT-PEER', modified_by: 'fixture-finance' });
      time.advanceTo('2026-12-22T05:31:00.000Z');
      const standard = await runRecheckWorker(actions);
      assert.equal(standard.checked_at, '2026-12-22T05:31:00.000Z');
      assert.equal(standard.due, 3);
      assert.equal(standard.processed, 3);
      assert.equal(await runCount(), 3);
      assert.equal(await notificationCount(), 3);
      assert.equal(erp.applyAttempts, 3);
      for (const hold of [holdA, holdB, holdC]) {
        const view = await call<ActionView>(analyst, `/api/v1/actions/${hold.action_id}`, 200);
        assert.equal(view.status, 'needs_investigation');
        assert.equal(view.reason, 'edited');
        assert.equal(view.recheck.last_result, 'conflict');
        assert.equal(view.recheck.conflict?.kind, 'edited');
      }
      const cView = await call<ActionView>(analyst, `/api/v1/actions/${holdC.action_id}`, 200);
      assert.equal(cView.recheck.conflict?.current_readback.name, 'PI-WIDE-0008');

      // A due pass selects only A and B (edited targets); C's peer-edited conflict is out of scope.
      time.advanceTo('2026-12-22T06:02:00.000Z');
      const markTargeted = erp.callLog.length;
      const targeted = await runRecheckWorker(actions);
      assert.equal(targeted.checked_at, '2026-12-22T06:02:00.000Z');
      assert.equal(targeted.due, 2);
      assert.equal(targeted.processed, 2);
      assert.deepEqual(targeted.runs.map((run) => run.action_id).sort(), [holdA.action_id, holdB.action_id].sort());
      assert.equal(erp.applyAttempts, 3);
      assert.equal(postsSince(markTargeted), 0);
      assert.deepEqual(new Set(invoiceGetsSince(markTargeted).map((entry) => entry.path)),
        new Set(['/api/resource/Purchase%20Invoice/PI-DUP-0001', '/api/resource/Purchase%20Invoice/PI-DUP-0002']));
      assert.equal(invoiceGetsSince(markTargeted).some((entry) => entry.path.includes('PI-WIDE-0008')), false);
      assert.equal(await notificationCount(), 3);
      assert.equal(await runCount(), 5);
      for (const hold of [holdA, holdB]) {
        const view = await call<ActionView>(analyst, `/api/v1/actions/${hold.action_id}`, 200);
        assert.equal(view.status, 'needs_investigation');
        assert.equal(view.reason, 'edited');
        assert.equal(view.recheck.last_result, 'conflict');
        assert.equal(view.recheck.edited_recheck?.outcome, 'still_held');
        assert.equal(view.recheck.last_checked_at, '2026-12-22T05:31:00.000Z');
        assert.equal(view.recheck.edited_recheck?.checked_at, '2026-12-22T06:02:00.000Z');
        assert.equal(view.recheck.next_at, '2026-12-22T06:32:00.000Z');
        assert.ok(view.recheck.conflict);
        const run = await latestRun(hold.action_id);
        assert.equal(run?.trigger, 'due');
        assert.equal(run?.notification_id, null);
        assert.equal(run?.result.recheck.edited_recheck?.outcome, 'still_held');
      }
      const cAfter = await call<ActionView>(analyst, `/api/v1/actions/${holdC.action_id}`, 200);
      assert.equal(cAfter.revision, cView.revision);
      assert.equal(cAfter.recheck.edited_recheck, undefined);
      assert.equal(cAfter.recheck.next_at, cView.recheck.next_at);
      assert.ok((await latestRun(holdC.action_id))?.notification_id);

      // A native release clears A only; B stays blocking and C stays untouched. No new notification.
      time.advanceTo('2026-12-22T06:33:00.000Z');
      erp.mutateDoc('PI-DUP-0001', {
        on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance',
      });
      const markClear = erp.callLog.length;
      const cleared = await runRecheckWorker(actions);
      assert.equal(cleared.due, 2);
      assert.equal(cleared.processed, 2);
      assert.equal(await notificationCount(), 3);
      assert.equal(await runCount(), 7);
      assert.equal(erp.applyAttempts, 3);
      assert.equal(postsSince(markClear), 0);
      const aView = await call<ActionView>(analyst, `/api/v1/actions/${holdA.action_id}`, 200);
      assert.equal(aView.status, 'needs_investigation');
      assert.equal(aView.reason, 'edited');
      assert.equal(aView.recheck.last_result, 'conflict');
      assert.equal(aView.recheck.edited_recheck?.outcome, 'not_held');
      assert.equal(aView.recheck.edited_recheck?.readback?.on_hold, false);
      assert.match(aView.recheck.edited_recheck?.detail ?? '', /normal approval evidence and authority checks/i);
      assert.equal(aView.recheck.edited_recheck?.checked_at, '2026-12-22T06:33:00.000Z');
      assert.equal(aView.recheck.next_at, '2026-12-22T07:03:00.000Z');
      assert.equal(aView.recheck.last_checked_at, '2026-12-22T05:31:00.000Z');
      const bView = await call<ActionView>(analyst, `/api/v1/actions/${holdB.action_id}`, 200);
      assert.equal(bView.recheck.edited_recheck?.outcome, 'still_held');
      const aRun = await latestRun(holdA.action_id);
      assert.equal(aRun?.trigger, 'due');
      assert.equal(aRun?.notification_id, null);
      assert.equal(aRun?.result.recheck.edited_recheck?.outcome, 'not_held');

      const repeat = await runRecheckWorker(actions);
      assert.equal(repeat.due, 0);
      assert.equal(repeat.processed, 0);
      assert.deepEqual(repeat.runs, []);
      assert.equal(await runCount(), 7);
      assert.equal(await notificationCount(), 3);

      // Replacement for A is allowed under normal checks; B and C's target stay blocked.
      const replA = await call<ActionView>(analyst, {
        method: 'POST', url: `/api/v1/cases/${caseA.case_id}/requests`,
        payload: holdInput(erp, 'we-repl-a', caseA.case_id, caseA.revision, 'PI-DUP-0001', { recheck_at: recheckAt }),
      }, 200);
      assert.equal(replA.status, 'executed', JSON.stringify(replA));
      assert.equal(replA.targets[0]?.outcome, 'held');
      assert.equal(erp.applyAttempts, 4);
      const replB = await analyst.inject({
        method: 'POST', url: `/api/v1/cases/${caseB.case_id}/requests`,
        payload: holdInput(erp, 'we-repl-b', caseB.case_id, caseB.revision, 'PI-DUP-0002', { recheck_at: recheckAt }),
      });
      assert.equal(replB.statusCode, 409);
      assert.deepEqual(replB.json(), { error: 'hold_already_exists' });
      const replC = await analyst.inject({
        method: 'POST', url: `/api/v1/cases/${caseC.case_id}/requests`,
        payload: holdInput(erp, 'we-repl-c', caseC.case_id, caseC.revision, 'PI-WIDE-0007', {
          recheck_at: recheckAt, peer_ref: 'org-a:ap:PI-WIDE-0008',
        }),
      });
      assert.equal(replC.statusCode, 409);
      assert.deepEqual(replC.json(), { error: 'hold_already_exists' });
    } finally {
      for (const client of clients) await client.close();
      await erp.close();
    }
  });
});
