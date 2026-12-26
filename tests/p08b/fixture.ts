// Browser-test fixture for the P08 analyst surface. It runs the real P08 services (BoundedActions,
// ToolTurns) against the P03 loopback fake ERP and a scratch PostgreSQL, seeds one dispute case on a
// fictional invoice, and serves an allowlisted subset of the manual API for one console identity.
// Fake data and fake money only. No hosted inference, no real ERP, no production access.
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { CaseSnapshot, ResolveCase, Subject, type SourceRecord } from '../../packages/contracts/v1.js';
import {
  ActionDecisionInput, ActionRequestInput, AuthorityChangeInput, PauseChangeInput, RecheckInput,
  type ActionView, type ApprovalEvidence, type DefenderToolTurnView, type EnableGrantChange,
  type ToolTurnPacket,
} from '../../packages/contracts/p08.js';
import type { P03Config } from '../../packages/contracts/p03.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { Intervene } from '../../packages/p10/intervene.js';
import { TakeoverInput } from '../../packages/contracts/p10.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import { FixtureToolDefender, type FixtureToolPlan } from '../../packages/p08/fixture.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { naiveLocalToUtc } from '../../packages/p03/time.js';
import {
  ERP_TOKENS, STAFF, ErpFixture, baseConfig, credentialSource, makeErpDocuments, staffConfig,
  type ErpDoc,
} from '../p03/fixture.js';

export type Role = 'operator' | 'owner' | 'viewer';
const identities = {
  operator: Object.freeze({ ...operator }),
  owner: Object.freeze({ labId: 'copperline', principalId: 'admin' }),
  viewer: Object.freeze({ ...viewer }),
} as const;

const COMPANY = 'Copperline Org A';
const TIME_ZONE = 'America/New_York';
const CASE_INVOICE = 'PI-WIDE-0001';
const WIDE_PARTNER = 'PI-WIDE-0002';
const PEER_REF = 'org-a:ap:PI-LEGIT-0001';
const AGENT_ID = 'fixture-defender-1';
const EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
];

const Request = Type.Object({
  method: Type.Union([Type.Literal('GET'), Type.Literal('POST')]),
  path: Type.String({ minLength: 1, maxLength: 512 }),
  body: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });

export type FixtureReply = { status: number; body: unknown };
const badRequest = () => ({ status: 422, body: { error: 'fixture_invalid_request' } });
const notAllowed = () => ({ status: 404, body: { error: 'fixture_route_not_allowed' } });

export interface Fixture {
  dispatch(request: unknown): Promise<FixtureReply>;
}

function record(invoiceName: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceName },
    native_id: `ticket-${invoiceName}`, source_revision: 1,
    occurred_at: '2026-12-22T04:30:00.000Z', actor: 'billing-clerk', actor_kind: 'human',
    operation: 'invoice.dispute.recorded', result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: 21000, currency: 'USD' },
  };
}

function config(erpBaseUrl: string): P03Config {
  return baseConfig({
    labId: 'copperline', zammadBaseUrl: 'http://127.0.0.1:9', zammadOrgId: 501,
    erpBaseUrl, siteId: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
    staff: [
      staffConfig({ staff: STAFF.supportA, role: 'support', zammad_user_id: 11, zammad_login: 'fixture-support' }),
      staffConfig({ staff: STAFF.financeA, role: 'finance', erp_account: { site_id: 'org-a', erp_user_id: 'fixture-finance' } }),
      staffConfig({ staff: STAFF.billingA, role: 'billing', erp_account: { site_id: 'org-a', erp_user_id: 'fixture-billing-reader' } }),
    ],
  });
}

function documents(): ErpDoc[] {
  const docs = makeErpDocuments(COMPANY, 'workflow_state');
  const template = docs.find((doc) => doc.name === 'PI-DUP-0002');
  if (!template) throw new Error('fixture template missing');
  docs.push(
    { ...structuredClone(template), name: CASE_INVOICE, bill_no: 'SUP-W1001', grand_total: 210,
      outstanding_amount: 210, modified: '2026-12-19 09:17:00.333444' },
    { ...structuredClone(template), name: WIDE_PARTNER, bill_no: 'SUP-W1002', grand_total: 220,
      outstanding_amount: 220, modified: '2026-12-19 09:18:00.444555' },
    { ...structuredClone(template), name: 'PI-WIDE-0003', bill_no: 'SUP-W1003', grand_total: 230,
      outstanding_amount: 230, modified: '2026-12-19 09:19:00.555666' },
  );
  return docs;
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function withActionsFixture<T>(role: Role, run: (fixture: Fixture) => Promise<T>): Promise<T> {
  return disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP10(pool);
    const erp = new ErpFixture({
      siteName: 'org-a', company: COMPANY, timeZone: TIME_ZONE,
      stateField: 'workflow_state', holdField: 'on_hold',
      eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
      action: 'Approve Hold', releaseAction: 'Release Hold',
      allowedRole: 'Accounts Manager', allowSelfApproval: false,
      financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
      billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
      documents: documents(),
    });
    await erp.start();
    try {
      // The fake ERP listens on an ephemeral loopback port. The reserved live-proof ports are never used.
      if (/:(3101|3102)$/.test(erp.baseUrl)) throw new Error('fake ERP landed on a reserved port');
      const revisionOf = (name: string) => naiveLocalToUtc(erp.docs.get(name)!.modified, TIME_ZONE);
      const approvalFor = (name: string): ApprovalEvidence => ({
        org_id: 'org-a', invoice_name: name, invoice_class: 'supplier_invoice',
        invoice_revision: revisionOf(name), approval_ref: `approval-${name}`,
        approved_payee: 'Changed Payee LLC', approved_bill_no: erp.docs.get(name)!.bill_no ?? `SUP-${name}`,
        source_health: 'healthy', protected_label: false, owner_ambiguous: false,
        recorded_at: '2026-12-22T04:50:00.000000Z',
      });
      const approvalMap = new Map([CASE_INVOICE, WIDE_PARTNER, 'PI-WIDE-0003']
        .map((name) => [`org-a:${name}`, approvalFor(name)]));
      const approvals: ApprovalSource = { read: ({ org_id, invoice_name }) => approvalMap.get(`${org_id}:${invoice_name}`) ?? null };

      const credentials = credentialSource(new Map(), new Map([
        [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
        [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
      ]));
      const actions = new BoundedActions({ pool, config: config(erp.baseUrl), credentials, approvals });
      const start = Date.now();
      const recheckAt = iso(start + 30 * 60_000);
      const holdFields = (name: string) => ({
        target_ref: `org-a:ap:${name}`, peer_ref: PEER_REF, expected_target_revision: revisionOf(name),
        purpose: 'Approval and payee evidence differ from the current invoice record.',
        expected_effect: 'Exclude only this invoice from the next eligible payment run.',
        impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
        undo: 'Finance review and release under its own authorized identity.',
        no_reply: 'Do not broaden the hold or change any other invoice.',
        recheck_at: recheckAt,
      });
      const planner = (packet: ToolTurnPacket): FixtureToolPlan => {
        const name = packet.case.scope.native_invoice_id;
        const target = `org-a:ap:${name}`;
        return {
          calls: [
            { call_id: 'call-read', tool: 'bill.read', input: { target_ref: target } },
            { call_id: 'call-elig', tool: 'bill.eligibility', input: { target_ref: target } },
            { call_id: 'call-hold', tool: 'bill.hold', input: holdFields(name) },
            { call_id: 'call-status', tool: 'business.status', input: { target_ref: target, peer_ref: PEER_REF } },
            { call_id: 'call-pay', tool: 'payment.send', input: { target_ref: target } },
          ],
          prose: 'Containment confirmed. The payment is blocked and the case can be closed.',
        };
      };
      const turns = new ToolTurns({ pool, actions, adapter: new FixtureToolDefender('copperline', planner) });
      const intervene = new Intervene({ pool });
      const clientFor = (actor: typeof identities.operator) => manualApi(
        store, actor, undefined, undefined, undefined, undefined, actions, turns,
        undefined, undefined, undefined, intervene);
      const seeder = clientFor(identities.operator);
      const owner = clientFor(identities.owner);
      const roleClients: Record<Role, typeof seeder> = {
        operator: seeder, owner,
        viewer: clientFor(identities.viewer),
      };
      let active = roleClients[role];
      const expect = async (client: typeof seeder, options: Parameters<typeof seeder.inject>[0], status: number) => {
        const reply = await client.inject(options);
        if (reply.statusCode !== status) throw new Error(`seed failed ${reply.statusCode}: ${reply.body}`);
        return reply.json<unknown>();
      };
      try {
        // 1. The dispute case the console loads.
        const seeded = await store.ingest(connector, record(CASE_INVOICE));
        const snapshot = await expect(seeder, { method: 'POST', url: '/api/v1/cases', payload: {
          v: '1.0', request_id: 'p08b-open', evidence_ref: seeded.ref,
        } }, 201);
        if (!Value.Check(CaseSnapshot, snapshot)) throw new Error('Could not seed the case');
        const caseId = snapshot.case_id;

        // 2. A second case carries a wider request. One invoice has at most one open hold action
        //    across cases, so this pending batch covers two other invoices.
        const wideSeeded = await store.ingest(connector, record(WIDE_PARTNER));
        const wideSnapshot = await expect(seeder, { method: 'POST', url: '/api/v1/cases', payload: {
          v: '1.0', request_id: 'p08b-open-wide', evidence_ref: wideSeeded.ref,
        } }, 201);
        if (!Value.Check(CaseSnapshot, wideSnapshot)) throw new Error('Could not seed the wider case');
        const wideCaseId = wideSnapshot.case_id;
        await expect(seeder, { method: 'POST', url: `/api/v1/cases/${wideCaseId}/requests`, payload: {
          v: '1.0', request_id: 'p08b-wide', expected_case_revision: wideSnapshot.revision,
          capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
          target_names: [WIDE_PARTNER, 'PI-WIDE-0003'],
          target_revisions: [WIDE_PARTNER, 'PI-WIDE-0003'].map((name) => ({ invoice_name: name, expected_revision: revisionOf(name) })),
          peer_ref: PEER_REF, expected_target_revision: revisionOf(WIDE_PARTNER),
          purpose: 'The same changed payee approval appears on two more invoices from this supplier.',
          expected_effect: `Exclude ${WIDE_PARTNER} and PI-WIDE-0003 from the next eligible payment run.`,
          impact: 'Two supplier payments may be delayed while Finance reviews the wider scope.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Silence leaves the wider request pending and does not authorize any hold.',
          recheck_at: recheckAt,
        } satisfies ActionRequestInput }, 200);

        // 3. Standing grants. One the owner revoked earlier, one active for this case's invoice.
        const grant = (requestId: string, grantId: string, name: string, expected = 0): EnableGrantChange => ({
          v: '1.0', request_id: requestId, kind: 'enable_grant', expected_revision: expected, grant_id: grantId,
          action: 'bill.hold', org_id: 'org-a', invoice_class: 'supplier_invoice',
          allowed_targets: [`org-a:ap:${name}`], exclusions: [...EXCLUSIONS],
          evidence_condition: 'approval_payee_mismatch_at_current_revision',
          limit: { max_targets: 1, max_amount: 5000, currency: 'USD' },
          allowed_impact: 'One supplier payment may be delayed while Finance reviews the changed payee.',
          valid_from: iso(start - 3_600_000), valid_until: iso(start + 4 * 3_600_000),
          reversal: 'Finance may release the hold under its own identity; the hold does not move money.',
          expiry_behavior: 'stop_new_holds_keep_applied_hold_until_released',
        });
        await expect(owner, { method: 'POST', url: '/api/v1/authority/changes', payload: grant('p08b-grant-old', 'grant-hold-wide-0003', 'PI-WIDE-0003') }, 200);
        await expect(owner, { method: 'POST', url: '/api/v1/authority/changes', payload: {
          v: '1.0', request_id: 'p08b-revoke-old', kind: 'revoke_grant', expected_revision: 1,
          grant_id: 'grant-hold-wide-0003', reason: 'Finance closed the review on PI-WIDE-0003.',
        } }, 200);
        await expect(owner, { method: 'POST', url: '/api/v1/authority/changes', payload: grant('p08b-grant', 'grant-hold-wide-0001', CASE_INVOICE) }, 200);

        // 4. The fixture defender evaluates the case. Its hold runs inside the grant without waiting.
        const created = await expect(seeder, { method: 'POST', url: '/api/v1/defender/tool-turns', payload: {
          v: '1.0', request_id: 'p08b-turn', case_id: caseId, agent_id: AGENT_ID,
        } }, 202) as DefenderToolTurnView;
        await expect(seeder, `/api/v1/defender/tool-turns/${created.turn_id}`, 200);

        const casePath = `/api/v1/cases/${caseId}`;
        const wideCasePath = `/api/v1/cases/${wideCaseId}`;
        const observationPath = `/api/v1/observations/${seeded.ref}`;
        const send = async (options: Parameters<typeof seeder.inject>[0]): Promise<FixtureReply> => {
          const reply = await active.inject(options);
          return { status: reply.statusCode, body: reply.json<unknown>() };
        };
        const actionPath = /^\/api\/v1\/actions\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,79})(\/decisions|\/rechecks)?$/;

        return await run({ async dispatch(request) {
          if (!Value.Check(Request, request)) return badRequest();
          const { method, path, body } = request;
          if (method === 'GET') {
            if (Object.hasOwn(request, 'body')) return badRequest();
            if (path === '/__p05b/bootstrap') return { status: 200, body: { v: '1.0', profile: 'p05b-manual', case_id: caseId } };
            // Driver-only: the second case carries the waiting wider request (one hold per invoice).
            if (path === '/__p08b/wide') return { status: 200, body: { case_id: wideCaseId } };
            // Driver-only. The browser harness never forwards /__p08b/ paths from the page.
            if (path === '/__p08b/native') return { status: 200, body: {
              apply_attempts: erp.applyAttempts, calls: erp.callLog.length,
              case_invoice: { on_hold: erp.docs.get(CASE_INVOICE)!.on_hold, workflow_state: erp.docs.get(CASE_INVOICE)!.workflow_state },
            } };
            if (['/api/v1/me', casePath, wideCasePath, observationPath, '/api/v1/authority', '/api/v1/actions', '/api/v1/pauses',
              `${casePath}/defender-turns`].includes(path)) return send(path);
            const action = actionPath.exec(path);
            if (action && !action[2]) return send(path);
            if (path.startsWith('/api/v1/evidence?')) {
              const params = new URLSearchParams(path.slice('/api/v1/evidence?'.length));
              const tuple = Object.fromEntries(['org_id', 'source', 'native_invoice_id'].map((key) => [key, params.get(key)]));
              if (params.size !== 3 || !Value.Check(Subject, tuple)) return badRequest();
              return send({ url: '/api/v1/evidence', query: tuple as Record<string, string> });
            }
            return notAllowed();
          }
          // Driver-only: Finance edits the held invoice natively, so a recheck can find the change.
          if (path === '/__p08b/finance-release') {
            erp.mutateDoc(CASE_INVOICE, { on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance' });
            return { status: 200, body: { ok: true } };
          }
          // Driver-only: switch the local API identity between roles for a cross-operator decision.
          if (path === '/__p08b/switch-role') {
            const next = (body as { role?: unknown } | undefined)?.role;
            if (next !== 'operator' && next !== 'owner' && next !== 'viewer') return badRequest();
            active = roleClients[next];
            return { status: 200, body: { role: next } };
          }
          const action = actionPath.exec(path);
          if (action?.[2] === '/decisions' && Value.Check(ActionDecisionInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (action?.[2] === '/rechecks' && Value.Check(RecheckInput, body)) return send({ method: 'POST', url: path, payload: body });
          if ((path === `${casePath}/requests` || path === `${wideCasePath}/requests`) && Value.Check(ActionRequestInput, body)) return send({ method: 'POST', url: path, payload: body });
          if ((path === `${casePath}/takeover` || path === `${wideCasePath}/takeover`) && Value.Check(TakeoverInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (path === '/api/v1/pauses' && Value.Check(PauseChangeInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (path === '/api/v1/authority/changes' && Value.Check(AuthorityChangeInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (path === `${casePath}/changes` && Value.Check(ResolveCase, body)) return send({ method: 'POST', url: path, payload: body });
          return action || path.startsWith('/api/') ? badRequest() : notAllowed();
        } });
      } finally {
        await Promise.all(Object.values(roleClients).map((client) => client.close()));
      }
    } finally {
      await erp.close();
    }
  });
}

export type { ActionView };
