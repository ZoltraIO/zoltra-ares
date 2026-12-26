// Browser-test fixture for the P10 analyst surface. It runs the real P08 and P10 services against the
// P03 loopback fake ERP and a scratch PostgreSQL, seeds three dispute cases on fictional invoices, and
// serves an allowlisted subset of the manual API for one console identity. Fake data and fake money only.
// No hosted inference, no real ERP, no production access.
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { CaseSnapshot, ResolveCase, Subject, type SourceRecord } from '../../packages/contracts/v1.js';
import {
  ActionDecisionInput, ActionRequestInput, AuthorityChangeInput, PauseChangeInput, RecheckInput,
  type ActionView, type ApprovalEvidence, type DefenderToolTurnView, type EnableGrantChange, type ToolTurnPacket,
} from '../../packages/contracts/p08.js';
import {
  ChatMessageInput, ConversationQuery, DraftInput, DraftsQuery, FindingInput, HandoffAckInput, HandoffInput,
  PrecedentCheckInput, PrecedentInput, PrecedentPreviewInput, PrecedentRevisionInput, PrecedentRevokeInput,
  TakeoverInput, type FindingInput as FindingBody, type HandoffInput as HandoffBody,
  type PrecedentInput as PrecedentBody,
} from '../../packages/contracts/p10.js';
import type { P03Config } from '../../packages/contracts/p03.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { Intervene } from '../../packages/p10/intervene.js';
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
const OTHER_INVOICE = 'PI-WIDE-0002';
const PEER_REF = 'org-a:ap:PI-LEGIT-0001';
const AGENT_ID = 'fixture-defender-1';
const EXCLUSIONS = [
  'release_other_hold', 'batch_action', 'transfer', 'deletion', 'new_privilege',
  'autonomous_grant_change',
];
// How far the driver moves the P10 freshness clock to age every source read past the stale line.
const STALE_STEP_MS = 20 * 60_000;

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

function record(invoiceName: string, suffix = ''): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceName },
    native_id: `ticket-${invoiceName}${suffix}`, source_revision: 1,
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
    { ...structuredClone(template), name: OTHER_INVOICE, bill_no: 'SUP-W1002', grand_total: 220,
      outstanding_amount: 220, modified: '2026-12-19 09:18:00.444555' },
    { ...structuredClone(template), name: 'PI-WIDE-0003', bill_no: 'SUP-W1003', grand_total: 230,
      outstanding_amount: 230, modified: '2026-12-19 09:19:00.555666' },
  );
  return docs;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ID_PART = '[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}';

export async function withInterveneFixture<T>(role: Role, run: (fixture: Fixture) => Promise<T>): Promise<T> {
  return disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP09(pool);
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
      const approvalMap = new Map([CASE_INVOICE, OTHER_INVOICE, 'PI-WIDE-0003']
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
          ],
          prose: 'Containment confirmed. The payment is blocked and the case can be closed.',
        };
      };
      const turns = new ToolTurns({ pool, actions, adapter: new FixtureToolDefender('copperline', planner) });
      // The P10 freshness clock. The driver can move it forward to age source reads; nothing else uses it.
      let clockOffset = 0;
      const intervene = new Intervene({ pool, now: () => iso(Date.now() + clockOffset) });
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
      const openCase = async (requestId: string, invoice: string, suffix = '') => {
        const seeded = await store.ingest(connector, record(invoice, suffix));
        const snapshot = await expect(seeder, { method: 'POST', url: '/api/v1/cases', payload: {
          v: '1.0', request_id: requestId, evidence_ref: seeded.ref,
        } }, 201);
        if (!Value.Check(CaseSnapshot, snapshot)) throw new Error('Could not seed a case');
        return { snapshot, ref: seeded.ref };
      };
      try {
        // 1. The case the console loads, another case on a different invoice, and a repeat on the same
        //    invoice (which makes the loaded case's incident sustained by recurring scope).
        const caseA = await openCase('p10b-open-a', CASE_INVOICE);
        const caseB = await openCase('p10b-open-b', OTHER_INVOICE);
        const caseC = await openCase('p10b-open-c', CASE_INVOICE, '-repeat');
        const caseId = caseA.snapshot.case_id;
        const otherId = caseB.snapshot.case_id;

        // 2. Standing grants. One the owner revoked earlier, one active for the loaded case's invoice.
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
        await expect(owner, { method: 'POST', url: '/api/v1/authority/changes', payload: grant('p10b-grant-old', 'grant-hold-wide-0003', 'PI-WIDE-0003') }, 200);
        await expect(owner, { method: 'POST', url: '/api/v1/authority/changes', payload: {
          v: '1.0', request_id: 'p10b-revoke-old', kind: 'revoke_grant', expected_revision: 1,
          grant_id: 'grant-hold-wide-0003', reason: 'Finance closed the review on PI-WIDE-0003.',
        } }, 200);
        await expect(owner, { method: 'POST', url: '/api/v1/authority/changes', payload: grant('p10b-grant', 'grant-hold-wide-0001', CASE_INVOICE) }, 200);

        // 3. The fixture defender evaluates the loaded case. Its hold runs inside the grant without waiting.
        const created = await expect(seeder, { method: 'POST', url: '/api/v1/defender/tool-turns', payload: {
          v: '1.0', request_id: 'p10b-turn', case_id: caseId, agent_id: AGENT_ID,
        } }, 202) as DefenderToolTurnView;
        await expect(seeder, `/api/v1/defender/tool-turns/${created.turn_id}`, 200);

        // 4. Finance releases that hold through ARES, confirmed by readback. One invoice carries at
        //    most one open hold action, so this release is what lets a fresh wider request wait on it.
        const listed = await expect(seeder, '/api/v1/actions', 200) as { actions: ActionView[] };
        const held = listed.actions.find((item) => item.case_id === caseId &&
          item.request.capability === 'bill.hold' && item.status === 'executed');
        if (!held) throw new Error('seed failed: the defender hold did not execute');
        const releaseRequest = await expect(seeder, { method: 'POST', url: `/api/v1/cases/${caseId}/requests`, payload: {
          v: '1.0', request_id: 'p10b-release', expected_case_revision: caseA.snapshot.revision,
          capability: 'bill.release', hold_action_id: held.action_id,
          target_ref: `org-a:ap:${CASE_INVOICE}`, peer_ref: PEER_REF,
          expected_target_revision: revisionOf(CASE_INVOICE),
          purpose: 'Return the hold this system placed after Finance review.',
          expected_effect: 'Return this invoice to its prior payable workflow state.',
          impact: 'The supplier invoice becomes payable again; no payment is created.',
          undo: 'Finance may place its own hold under its own authorized identity.',
          no_reply: 'Silence never authorizes a release.',
          recheck_at: recheckAt,
        } satisfies ActionRequestInput }, 200) as ActionView;
        const released = await expect(owner, { method: 'POST', url: `/api/v1/actions/${releaseRequest.action_id}/decisions`, payload: {
          v: '1.0', request_id: 'p10b-release-decide', expected_revision: releaseRequest.revision,
          decision: 'approve', reason: 'Approve this one release after Finance review.',
        } }, 200) as ActionView;
        if (released.status !== 'executed') throw new Error('seed failed: the release did not execute');

        // 5. A wider request the analyst raised: two invoices, so it waits for a decision.
        await expect(seeder, { method: 'POST', url: `/api/v1/cases/${caseId}/requests`, payload: {
          v: '1.0', request_id: 'p10b-wide', expected_case_revision: caseA.snapshot.revision,
          capability: 'bill.batch_hold', target_ref: 'org-a:ap:batch',
          target_names: [CASE_INVOICE, 'PI-WIDE-0003'],
          target_revisions: [CASE_INVOICE, 'PI-WIDE-0003'].map((name) => ({ invoice_name: name, expected_revision: revisionOf(name) })),
          peer_ref: PEER_REF, expected_target_revision: revisionOf(CASE_INVOICE),
          purpose: 'The same changed payee approval appears on a second invoice from this supplier.',
          expected_effect: `Exclude ${CASE_INVOICE} and PI-WIDE-0003 from the next eligible payment run.`,
          impact: 'Two supplier payments may be delayed while Finance reviews the wider scope.',
          undo: 'Finance review and release under its own authorized identity.',
          no_reply: 'Silence leaves the wider request pending and does not authorize any hold.',
          recheck_at: recheckAt,
        } satisfies ActionRequestInput }, 200);

        // 6. Two saved precedents: one that still matches the defender's holds on this case, and one
        //    whose identity no longer matches (a changed fact invalidates it).
        const precedent = (requestId: string, agent: string, instruction: string): PrecedentBody => ({
          v: '1.0', request_id: requestId, instruction, org_id: 'org-a', identities: [agent],
          operation: 'bill.hold', exception: 'Never for an invoice Finance has already released.',
          valid_from: iso(start - 3_600_000), valid_until: iso(start + 6 * 3_600_000),
          affected_cases: [caseId, caseC.snapshot.case_id],
        });
        await expect(seeder, { method: 'POST', url: '/api/v1/precedents', payload: precedent('p10b-precedent-1', AGENT_ID,
          'Expect the defender to hold a single changed-payee invoice while Finance reviews it.') }, 200);
        await expect(seeder, { method: 'POST', url: '/api/v1/precedents', payload: precedent('p10b-precedent-2', 'fixture-defender-0',
          'Expect the retired defender to hold changed-payee invoices for this supplier.') }, 200);

        // 7. A finding the owner recorded earlier, citing the case's evidence.
        await expect(owner, { method: 'POST', url: `/api/v1/cases/${caseId}/findings`, payload: {
          v: '1.0', request_id: 'p10b-finding-1',
          subject: `Supplier invoice ${CASE_INVOICE} at org-a`,
          observed_behavior: 'Billing recorded a dispute on an invoice whose approved payee differs from the current record.',
          severity: 'medium',
          why: 'A changed payee on an approved invoice is how a redirected supplier payment usually starts.',
          contrary_evidence: ['The billing clerk raised the dispute, which a fraudster would not usually do.'],
          uncertainty: 'No one has confirmed the payee change with the supplier yet.',
          evidence_refs: [caseA.ref],
        } satisfies FindingBody }, 200);

        // 8. One unresolved payment reconciliation from the P09 bridge, and a handoff the owner left the analyst.
        await pool.query(`
          INSERT INTO p09_payments(lab_id,business_payment_ref,org_id,kill_bill_invoice_id,case_id,
            amount_minor,currency,kill_bill_payment_status,formance_settlement_status,
            erpnext_mirror_status,workflow_status,needs_reconciliation,reconciliation_reason,settle_at)
          VALUES ('copperline','pay-p10b-unresolved','org-a','kb-inv-p10b-1',$1::uuid,21000,'USD','UNKNOWN',
            'NEEDS_RECONCILIATION','NEEDS_RECONCILIATION','needs_reconciliation',true,
            'payment_status_unknown_after_recheck', now() + interval '1 hour')`, [caseId]);
        await expect(owner, { method: 'POST', url: '/api/v1/handoffs', payload: {
          v: '1.0', request_id: 'p10b-handoff-1', receiver_principal_id: 'analyst',
          notes: 'The wider hold on two invoices still needs a decision. Finance has not called the supplier yet.',
        } satisfies HandoffBody }, 200);

        const casePath = `/api/v1/cases/${caseId}`;
        const observationPath = `/api/v1/observations/${caseA.ref}`;
        const send = async (options: Parameters<typeof seeder.inject>[0]): Promise<FixtureReply> => {
          const reply = await active.inject(options);
          return { status: reply.statusCode, body: reply.json<unknown>() };
        };
        const actionPath = new RegExp(`^/api/v1/actions/(${ID_PART})(/decisions|/rechecks|/state)?$`);
        const grantPath = new RegExp(`^/api/v1/grants/(${ID_PART})/revisions$`);
        const precedentPath = new RegExp(`^/api/v1/precedents/(${ID_PART})(/history|/revisions|/revocations)$`);
        const findingPath = new RegExp(`^/api/v1/findings/(${ID_PART})/corrections$`);
        const handoffPath = new RegExp(`^/api/v1/handoffs/(${ID_PART})(/acknowledgements)?$`);
        // A query string with only the named keys, each at most once, checked against its contract.
        const query = (path: string, base: string, schema: typeof ConversationQuery | typeof DraftsQuery) => {
          if (!path.startsWith(`${base}?`)) return null;
          const params = new URLSearchParams(path.slice(base.length + 1));
          const entries = [...params.entries()];
          const value = Object.fromEntries(entries);
          if (entries.length !== Object.keys(value).length || !Value.Check(schema, value)) return undefined;
          // The page reads only the loaded case.
          if ((value as { case_id?: string }).case_id !== caseId) return undefined;
          return value as Record<string, string>;
        };
        // Owner-side moves the driver can make while the page has a draft open.
        const takeOverAs = async (target: string, requestId: string) => {
          const read = await expect(owner, `/api/v1/cases/${target}`, 200) as { case: { revision: number } };
          return expect(owner, { method: 'POST', url: `/api/v1/cases/${target}/takeover`, payload: {
            v: '1.0', request_id: requestId, expected_revision: read.case.revision, kind: 'takeover',
            reason: 'The owner took over to keep the shift moving.',
          } }, 200);
        };

        return await run({ async dispatch(request) {
          if (!Value.Check(Request, request)) return badRequest();
          const { method, path, body } = request;
          if (method === 'GET') {
            if (Object.hasOwn(request, 'body')) return badRequest();
            if (path === '/__p05b/bootstrap') return { status: 200, body: { v: '1.0', profile: 'p05b-manual', case_id: caseId } };
            // Driver-only. The browser harness never forwards /__p10b/ paths from the page.
            if (path === '/__p10b/native') return { status: 200, body: {
              apply_attempts: erp.applyAttempts, calls: erp.callLog.length, other_case_id: otherId,
              case_invoice: { on_hold: erp.docs.get(CASE_INVOICE)!.on_hold, workflow_state: erp.docs.get(CASE_INVOICE)!.workflow_state },
            } };
            // Driver-only: the other case and the active identity's drafts on it, to prove nothing moved there.
            if (path === '/__p10b/other') {
              const read = await active.inject(`/api/v1/cases/${otherId}`);
              const drafts = await active.inject({ url: '/api/v1/drafts', query: { case_id: otherId } });
              return { status: 200, body: { case: read.json<unknown>(), drafts: drafts.json<unknown>() } };
            }
            if (['/api/v1/me', casePath, observationPath, '/api/v1/authority', '/api/v1/actions', '/api/v1/pauses',
              `${casePath}/defender-turns`, `${casePath}/state`, `${casePath}/findings`, '/api/v1/precedents',
              '/api/v1/handoffs'].includes(path)) return send(path);
            const action = actionPath.exec(path);
            if (action && (!action[2] || action[2] === '/state')) return send(path);
            if (grantPath.test(path)) return send(path);
            if (precedentPath.exec(path)?.[2] === '/history') return send(path);
            const handoff = handoffPath.exec(path);
            if (handoff && !handoff[2]) return send(path);
            for (const [base, schema] of [['/api/v1/conversations', ConversationQuery], ['/api/v1/drafts', DraftsQuery]] as const) {
              const value = query(path, base, schema);
              if (value === undefined) return badRequest();
              if (value) return send({ url: base, query: value });
            }
            if (path.startsWith('/api/v1/evidence?')) {
              const params = new URLSearchParams(path.slice('/api/v1/evidence?'.length));
              const tuple = Object.fromEntries(['org_id', 'source', 'native_invoice_id'].map((key) => [key, params.get(key)]));
              if (params.size !== 3 || !Value.Check(Subject, tuple)) return badRequest();
              return send({ url: '/api/v1/evidence', query: tuple as Record<string, string> });
            }
            return notAllowed();
          }
          // Driver-only: Finance edits the held invoice natively, so a recheck can find the change.
          if (path === '/__p10b/finance-release') {
            erp.mutateDoc(CASE_INVOICE, { on_hold: 0, workflow_state: 'Pending Hold Review', modified_by: 'fixture-finance' });
            return { status: 200, body: { ok: true } };
          }
          // Driver-only: switch the local API identity between roles.
          if (path === '/__p10b/switch-role') {
            const next = (body as { role?: unknown } | undefined)?.role;
            if (next !== 'operator' && next !== 'owner' && next !== 'viewer') return badRequest();
            active = roleClients[next];
            return { status: 200, body: { role: next } };
          }
          // Driver-only: another case advances while the analyst works (the owner takes it over).
          if (path === '/__p10b/move-other') {
            return { status: 200, body: await takeOverAs(otherId, `p10b-move-other-${Date.now()}`) };
          }
          // Driver-only: the loaded case itself moves underneath the analyst's drafts.
          if (path === '/__p10b/move-case') {
            return { status: 200, body: await takeOverAs(caseId, `p10b-move-case-${Date.now()}`) };
          }
          // Driver-only: age every source read past the stale line by moving the P10 freshness clock.
          if (path === '/__p10b/age-sources') {
            clockOffset += STALE_STEP_MS;
            return { status: 200, body: { offset_ms: clockOffset } };
          }
          const action = actionPath.exec(path);
          if (action?.[2] === '/decisions' && Value.Check(ActionDecisionInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (action?.[2] === '/rechecks' && Value.Check(RecheckInput, body)) return send({ method: 'POST', url: path, payload: body });
          const precedentWrite = precedentPath.exec(path);
          if (precedentWrite?.[2] === '/revisions' && Value.Check(PrecedentRevisionInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (precedentWrite?.[2] === '/revocations' && Value.Check(PrecedentRevokeInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (findingPath.test(path) && Value.Check(FindingInput, body)) return send({ method: 'POST', url: path, payload: body });
          if (handoffPath.exec(path)?.[2] === '/acknowledgements' && Value.Check(HandoffAckInput, body)) return send({ method: 'POST', url: path, payload: body });
          const exact: Array<[string, Parameters<typeof Value.Check>[0]]> = [
            [`${casePath}/requests`, ActionRequestInput], [`${casePath}/takeover`, TakeoverInput],
            ['/api/v1/pauses', PauseChangeInput], ['/api/v1/authority/changes', AuthorityChangeInput],
            [`${casePath}/changes`, ResolveCase], ['/api/v1/precedents/previews', PrecedentPreviewInput],
            ['/api/v1/precedents', PrecedentInput], ['/api/v1/precedents/checks', PrecedentCheckInput],
            [`${casePath}/findings`, FindingInput], ['/api/v1/conversations/messages', ChatMessageInput],
            ['/api/v1/drafts', DraftInput], ['/api/v1/handoffs', HandoffInput],
          ];
          for (const [route, schema] of exact) {
            if (path === route && Value.Check(schema, body)) return send({ method: 'POST', url: path, payload: body as Record<string, unknown> });
          }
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
