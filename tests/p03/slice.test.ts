import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  InvoiceObservation as InvoiceObservationSchema, ReviewIntent as ReviewIntentSchema, ReviewReceipt,
  type FinanceDecision, type HandoffInput, type P03Config, type ReleaseInput, type ReplyInput,
  type ReviewInput, type ReviewReceipt as Receipt, type StaffKey,
} from '../../packages/contracts/p03.js';
import { staffKeyId } from '../../packages/p03/config.js';
import { P03Coordinator, type P03CredentialSource } from '../../packages/p03/coordinator.js';
import { P03Error } from '../../packages/p03/errors.js';
import { FrappeClient } from '../../packages/p03/frappe.js';
import {
  ZAMMAD_ORGS, ZAMMAD_TICKETS, ZAMMAD_TOKENS, ZAMMAD_USERS,
  STAFF, ERP_TOKENS, ZammadFixture, ErpFixture, baseConfig, credentialSource,
  disposableP03Db, makeErpDocuments, staffConfig, type ErpDoc,
} from './fixture.js';

const COMPANY_A = 'Copperline Org A';
const COMPANY_B = 'Copperline Org B';
const TIME_ZONE_A = 'America/New_York';

function staffA(): P03Config['staff'] {
  return [
    staffConfig({
      staff: STAFF.supportA, role: 'support',
      zammad_user_id: ZAMMAD_USERS.supportA.id, zammad_login: ZAMMAD_USERS.supportA.login,
    }),
    staffConfig({
      staff: STAFF.financeA, role: 'finance',
      erp_account: { site_id: 'org-a', erp_user_id: 'fixture-finance' },
    }),
    staffConfig({
      staff: STAFF.billingA, role: 'billing',
      erp_account: { site_id: 'org-a', erp_user_id: 'fixture-billing-reader' },
    }),
  ];
}

function staffB(): P03Config['staff'] {
  return [
    staffConfig({
      staff: STAFF.supportB, role: 'support',
      zammad_user_id: ZAMMAD_USERS.supportB.id, zammad_login: ZAMMAD_USERS.supportB.login,
    }),
    staffConfig({
      staff: STAFF.financeB, role: 'finance',
      erp_account: { site_id: 'org-b', erp_user_id: 'fixture-finance-org-b' },
    }),
    staffConfig({
      staff: STAFF.billingB, role: 'billing',
      erp_account: { site_id: 'org-b', erp_user_id: 'fixture-billing-reader-org-b' },
    }),
  ];
}

function configA(labId: string, zammadBaseUrl: string, erpBaseUrl: string): P03Config {
  return baseConfig({
    labId, zammadBaseUrl, zammadOrgId: ZAMMAD_ORGS.orgA,
    erpBaseUrl, siteId: 'org-a', company: COMPANY_A, timeZone: TIME_ZONE_A,
    staff: staffA(),
  });
}

function configB(labId: string, zammadBaseUrl: string, erpBaseUrl: string): P03Config {
  return baseConfig({
    labId, zammadBaseUrl, zammadOrgId: ZAMMAD_ORGS.orgB,
    erpBaseUrl, siteId: 'org-b', company: COMPANY_B, timeZone: 'America/Chicago',
    staff: staffB(),
  });
}

function credentialsA(): P03CredentialSource {
  return credentialSource(
    new Map([[staffKeyId(STAFF.supportA), ZAMMAD_TOKENS.supportA]]),
    new Map([
      [staffKeyId(STAFF.financeA), ERP_TOKENS.financeA],
      [staffKeyId(STAFF.billingA), ERP_TOKENS.billingA],
    ]),
  );
}

function credentialsB(): P03CredentialSource {
  return credentialSource(
    new Map([[staffKeyId(STAFF.supportB), ZAMMAD_TOKENS.supportB]]),
    new Map([
      [staffKeyId(STAFF.financeB), ERP_TOKENS.financeB],
      [staffKeyId(STAFF.billingB), ERP_TOKENS.billingB],
    ]),
  );
}

function erpOptions(org: 'A' | 'B', timeline: string[], documents?: ErpDoc[]): ConstructorParameters<typeof ErpFixture>[0] {
  if (org === 'A') {
    return {
      siteName: 'org-a', company: COMPANY_A, timeZone: TIME_ZONE_A,
      stateField: 'workflow_state', holdField: 'on_hold',
      eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
      action: 'Approve Hold', releaseAction: 'Release Hold',
      allowedRole: 'Accounts Manager', allowSelfApproval: false,
      financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
      billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
      timeline, ...(documents ? { documents } : {}),
    };
  }
  return {
    siteName: 'org-b', company: COMPANY_B, timeZone: 'America/Chicago',
    stateField: 'workflow_state', holdField: 'on_hold',
    eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
    action: 'Approve Hold', releaseAction: 'Release Hold',
    allowedRole: 'Accounts Manager', allowSelfApproval: false,
    financeToken: ERP_TOKENS.financeB, financeUser: 'fixture-finance-org-b',
    billingToken: ERP_TOKENS.billingB, billingUser: 'fixture-billing-reader-org-b',
    timeline, ...(documents ? { documents } : {}),
  };
}

type OrgStack = {
  zammad: ZammadFixture; erp: ErpFixture; timeline: string[];
  coordinator: P03Coordinator; config: P03Config; close(): Promise<void>;
};

async function startOrgA(
  pool: Pool,
  options: { labId: string; timeline?: string[]; zammad?: ZammadFixture; documents?: ErpDoc[] } = { labId: 'lab-p03' },
): Promise<OrgStack> {
  const timeline = options.timeline ?? [];
  const ownsZammad = !options.zammad;
  const zammad = options.zammad ?? new ZammadFixture({ timeline });
  if (ownsZammad) await zammad.start();
  const erp = new ErpFixture(erpOptions('A', timeline, options.documents));
  await erp.start();
  const config = configA(options.labId, zammad.baseUrl, erp.baseUrl);
  const coordinator = new P03Coordinator({ config, pool, credentials: credentialsA() });
  return {
    zammad, erp, timeline, coordinator, config,
    async close() {
      await erp.close();
      if (ownsZammad) await zammad.close();
    },
  };
}

function handoffInput(requestId: string, overrides: Partial<HandoffInput> = {}): HandoffInput {
  return {
    v: '1.0', request_id: requestId, staff: STAFF.supportA, finance_staff: STAFF.financeA,
    ticket_id: ZAMMAD_TICKETS.orgA.ticketId, article_id: ZAMMAD_TICKETS.orgA.articleId,
    ...overrides,
  };
}

function duplicateDecision(
  holdName = 'PI-DUP-0001', keepName = 'PI-VALID-0001',
): FinanceDecision {
  return {
    outcome: 'duplicate', hold_name: holdName, keep_name: keepName,
    supplier_doc_refs: ['doc://fixture/supplier-8841', 'doc://fixture/supplier-8842'],
    reason: 'Supplier documents match the same bill across two open invoices.',
  };
}

function noActionDecision(
  outcome: 'legitimate' | 'ambiguous', names: [string, string],
): FinanceDecision {
  return {
    outcome, invoice_names: names,
    supplier_doc_refs: ['doc://fixture/supplier-doc-a', 'doc://fixture/supplier-doc-b'],
    reason: outcome === 'legitimate'
      ? 'Supplier documents support both invoices as distinct legitimate bills.'
      : 'Supplier documents are incomplete and do not establish a duplicate.',
  };
}

function reviewInput(receipt: Receipt, decision: FinanceDecision): ReviewInput {
  return { v: '1.0', review_id: receipt.review_id, staff: STAFF.financeA, decision };
}

function replyInput(receipt: Receipt): ReplyInput {
  return { v: '1.0', review_id: receipt.review_id, staff: STAFF.supportA };
}

function releaseInput(receipt: Receipt): ReleaseInput {
  return { v: '1.0', review_id: receipt.review_id, staff: STAFF.financeA };
}

function readInput(receipt: Receipt, staff: StaffKey): { v: '1.0'; review_id: string; staff: StaffKey } {
  return { v: '1.0', review_id: receipt.review_id, staff };
}

function stripped(obs: Receipt['invoices'][number]['before']) {
  const { observed_at: _observedAt, ...rest } = obs;
  return rest;
}

function validReceipt(receipt: Receipt): void {
  assert.ok(Value.Check(ReviewReceipt, receipt), 'receipt must satisfy the closed contract');
}

async function rejectsWith(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof P03Error, `expected P03Error, got ${String(error)}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

async function labCounts(pool: Pool, labId: string) {
  const { rows: [row] } = await pool.query<{ reviews: number; steps: number }>(`
    SELECT
      (SELECT count(*)::int FROM p03_reviews WHERE lab_id=$1) AS reviews,
      (SELECT count(*)::int FROM p03_review_steps WHERE lab_id=$1) AS steps`, [labId]);
  return row;
}

async function storedRow(pool: Pool, labId: string, reviewId: string) {
  const { rows: [row] } = await pool.query<{
    status: string; receipt: Receipt; write_intent: unknown;
  }>(
    'SELECT status, receipt, write_intent FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
    [labId, reviewId],
  );
  return row;
}

async function installReceiptFailTrigger(
  pool: Pool, name: string, labId: string, field: 'action' | 'reply' | 'release', result: string,
): Promise<void> {
  await pool.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.lab_id = '${labId}' AND NEW.receipt->'${field}'->>'result' = '${result}' THEN
        RAISE EXCEPTION 'simulated crash before receipt save';
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query(`DROP TRIGGER IF EXISTS ${name} ON p03_reviews`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON p03_reviews
    FOR EACH ROW EXECUTE FUNCTION ${name}()`);
}

async function dropReceiptFailTrigger(pool: Pool, name: string): Promise<void> {
  await pool.query(`DROP TRIGGER IF EXISTS ${name} ON p03_reviews`);
  await pool.query(`DROP FUNCTION IF EXISTS ${name}()`);
}

test('isolated P03 Support-to-Finance slice on synthetic fixtures', async (t) => {
  await disposableP03Db(async (pool) => {
    await t.test('duplicate hold applied once, valid invoice stays payable, Support replies after fresh readback and replay is inert', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-dup' });
      try {
        const { coordinator, zammad, erp, timeline } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-dup-1'));
        validReceipt(handoff);
        assert.equal(handoff.status, 'handed_off');
        assert.equal(handoff.lab_id, 'lab-p03-dup');
        assert.equal(handoff.site_id, 'org-a');
        assert.equal(handoff.support.zammad_instance_id, 'fixture-zammad');
        assert.equal(handoff.support.organization_id, ZAMMAD_ORGS.orgA);
        assert.equal(handoff.support.ticket_id, 101);
        assert.equal(handoff.support.ticket_number, '91001');
        assert.equal(handoff.support.article_id, 1001);
        assert.deepEqual(handoff.support.acting_user, {
          staff: STAFF.supportA,
          zammad_user_id: ZAMMAD_USERS.supportA.id,
          login: ZAMMAD_USERS.supportA.login,
        });
        assert.equal(handoff.support.article_created_by_id, ZAMMAD_USERS.customerA.id);
        assert.equal(handoff.support.article_origin_by_id, null);
        assert.equal(handoff.support.article_sender, 'Customer');
        assert.equal(handoff.support.article_type, 'email');
        assert.equal(handoff.support.occurred_at, '2026-12-20T10:00:00.000000Z');
        assert.deepEqual(handoff.finance_staff, STAFF.financeA);
        assert.equal(handoff.decision, null);
        assert.equal(handoff.action, null);
        assert.equal(handoff.reconcile, null);
        assert.equal(handoff.reply, null);

        await rejectsWith(
          coordinator.handoff(handoffInput('req-dup-1', { ticket_id: ZAMMAD_TICKETS.orgB.ticketId })),
          409, 'request_conflict',
        );
        await rejectsWith(
          coordinator.handoff(handoffInput('req-article-mismatch', {
            ticket_id: ZAMMAD_TICKETS.orgA.ticketId, article_id: ZAMMAD_TICKETS.orgB.articleId,
          })),
          409, 'article_ticket_mismatch',
        );
        assert.deepEqual(await labCounts(pool, 'lab-p03-dup'), { reviews: 1, steps: 1 });

        const zammadCallsAfterHandoff = zammad.callLog.length;
        const replayHandoff = await coordinator.handoff(handoffInput('req-dup-1'));
        assert.deepEqual(replayHandoff, handoff);
        assert.equal(zammad.callLog.length, zammadCallsAfterHandoff);
        assert.deepEqual(await labCounts(pool, 'lab-p03-dup'), { reviews: 1, steps: 1 });

        const input = reviewInput(handoff, duplicateDecision());
        const review = await coordinator.review(input);
        validReceipt(review);
        assert.equal(review.status, 'hold_applied');
        assert.equal(review.action?.action, 'Approve Hold');
        assert.equal(review.action?.doc_name, 'PI-DUP-0001');
        assert.equal(review.action?.result, 'applied');
        assert.equal(review.reconcile, null);
        assert.equal(review.reply, null);
        assert.equal(review.invoices.length, 2);
        const hold = review.invoices[0];
        const keep = review.invoices[1];
        assert.equal(hold.name, 'PI-DUP-0001');
        assert.equal(hold.before.workflow_state, 'Pending Hold Review');
        assert.equal(hold.before.on_hold, false);
        assert.equal(hold.before.docstatus, 1);
        assert.equal(hold.before.modified_local, '2026-12-19 09:15:00.123456');
        assert.equal(hold.before.time_zone, TIME_ZONE_A);
        assert.equal(hold.before.modified_at, '2026-12-19T14:15:00.123456Z');
        assert.equal(hold.after?.workflow_state, 'Approved Hold');
        assert.equal(hold.after?.on_hold, true);
        assert.equal(hold.after?.docstatus, 1);
        assert.equal(hold.after?.modified_by, 'fixture-finance');
        assert.notEqual(hold.after?.modified_at, hold.before.modified_at);
        assert.ok(hold.after);
        assert.equal(keep.name, 'PI-VALID-0001');
        assert.equal(keep.before.workflow_state, 'Approved');
        assert.equal(keep.before.status, 'Unpaid');
        assert.ok(keep.after);
        assert.deepEqual(stripped(keep.before), stripped(keep.after));
        assert.equal(keep.after.is_paid, false);
        assert.equal(keep.after.on_hold, false);
        assert.equal(keep.after.outstanding_amount, 800);
        assert.equal(review.decision?.staff.subject, STAFF.financeA.subject);
        assert.equal(review.decision?.erp_user_id, 'fixture-finance');
        assert.equal(review.decision?.decision.reason, 'Supplier documents match the same bill across two open invoices.');
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Approved Hold');
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);

        const replayReview = await coordinator.review(input);
        assert.deepEqual(replayReview, review);
        assert.equal(erp.applyAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-dup'), { reviews: 1, steps: 2 });

        await rejectsWith(
          coordinator.review(reviewInput(review, noActionDecision('legitimate', ['PI-LEGIT-0001', 'PI-LEGIT-0002']))),
          409, 'decision_conflict',
        );
        assert.equal(erp.applyAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-dup'), { reviews: 1, steps: 2 });

        const replyStart = timeline.length;
        const reply = await coordinator.reply(replyInput(review));
        validReceipt(reply);
        assert.equal(reply.status, 'replied');
        assert.equal(reply.reconcile, null);
        assert.equal(reply.reply?.result, 'posted');
        assert.equal(reply.reply?.created_by_id, ZAMMAD_USERS.supportA.id);
        assert.equal(reply.reply?.acting_login, ZAMMAD_USERS.supportA.login);
        assert.deepEqual(reply.reply?.staff, STAFF.supportA);
        assert.ok(reply.reply?.body.includes(review.review_id));
        assert.ok(reply.reply?.body.includes('PI-DUP-0001'));
        assert.ok(reply.reply?.body.includes('PI-VALID-0001'));
        assert.equal(zammad.postAttempts, 1);
        const posted = [...zammad.articles.values()].filter((article) => article.id >= 10000);
        assert.equal(posted.length, 1);
        assert.equal(posted[0].ticket_id, 101);
        assert.equal(posted[0].created_by_id, ZAMMAD_USERS.supportA.id);
        assert.equal(posted[0].sender, 'Agent');
        assert.equal(posted[0].type, 'note');
        assert.equal(posted[0].internal, false);
        assert.equal(posted[0].body, reply.reply?.body);
        const replyTimeline = timeline.slice(replyStart);
        const holdRead = replyTimeline.indexOf('erp:invoice:get:fixture-billing-reader:PI-DUP-0001');
        const keepRead = replyTimeline.indexOf('erp:invoice:get:fixture-billing-reader:PI-VALID-0001');
        const articlePost = replyTimeline.indexOf('zammad:article:post');
        assert.ok(holdRead >= 0 && keepRead >= 0 && articlePost >= 0);
        assert.ok(holdRead < articlePost && keepRead < articlePost);
        assert.equal(replyTimeline.some((entry) => entry.startsWith('erp:apply:')), false);

        const zammadCallsAfterReply = zammad.callLog.length;
        const replayReply = await coordinator.reply(replyInput(reply));
        assert.deepEqual(replayReply, reply);
        assert.equal(zammad.postAttempts, 1);
        assert.equal(zammad.callLog.length, zammadCallsAfterReply);
        assert.deepEqual(await labCounts(pool, 'lab-p03-dup'), { reviews: 1, steps: 3 });

        const seen = await coordinator.readReview(readInput(reply, STAFF.billingA));
        assert.deepEqual(seen, reply);
        st.diagnostic(`review ${reply.review_id}; hold PI-DUP-0001; keep PI-VALID-0001 unchanged; 1 apply; 1 reply`);
      } finally {
        await stack.close();
      }
    });

    await t.test('Finance release is attributable and reversible, replay inert, and Support reply reports the released hold', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        validReceipt(held);
        assert.equal(held.status, 'hold_applied');
        assert.equal(held.release, null);
        assert.equal(erp.applyAttempts, 1);

        const forged: StaffKey = { issuer: 'fixture-idp', subject: 'unmapped-release' };
        for (const staff of [STAFF.supportA, STAFF.billingA, forged]) {
          const error = await coordinator.release({
            v: '1.0', review_id: held.review_id, staff,
          }).catch((caught: unknown) => caught);
          assert.ok(error instanceof P03Error);
          assert.equal(error.status, 403);
        }
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);

        const released = await coordinator.release(releaseInput(held));
        validReceipt(released);
        assert.equal(released.status, 'released');
        assert.equal(released.release?.action, 'Release Hold');
        assert.equal(released.release?.doc_name, 'PI-DUP-0001');
        assert.deepEqual(released.release?.staff, STAFF.financeA);
        assert.equal(released.release?.erp_user_id, 'fixture-finance');
        assert.equal(released.release?.result, 'applied');
        assert.equal(released.release?.released_after.workflow_state, 'Pending Hold Review');
        assert.equal(released.release?.released_after.on_hold, false);
        assert.equal(released.release?.released_after.modified_by, 'fixture-finance');
        assert.equal(released.release?.released_after.docstatus, 1);
        assert.equal(released.release?.released_after.outstanding_amount, 1200);
        assert.equal(released.release?.released_after.is_paid, false);
        assert.deepEqual(
          stripped(released.release!.keep_after), stripped(held.invoices[1].after!),
        );
        assert.equal(released.reconcile, null);
        assert.equal(released.invoices[0].after?.workflow_state, 'Approved Hold');
        assert.equal(released.invoices[0].after?.on_hold, true);
        assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Pending Hold Review');
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 0);
        assert.equal(erp.applyAttempts, 2);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release'), { reviews: 1, steps: 3 });

        const replay = await coordinator.release(releaseInput(held));
        assert.deepEqual(replay, released);
        const reviewReplay = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.deepEqual(reviewReplay, released);
        assert.equal(erp.applyAttempts, 2);

        const reply = await coordinator.reply(replyInput(handoff));
        validReceipt(reply);
        assert.equal(reply.status, 'replied');
        assert.equal(reply.release?.result, 'applied');
        assert.equal(reply.reply?.result, 'posted');
        assert.ok(reply.reply?.body.includes('released the hold'));
        assert.ok(reply.reply?.body.includes('PI-DUP-0001'));
        assert.ok(reply.reply?.body.includes('PI-VALID-0001'));
        assert.equal(zammad.postAttempts, 1);
        assert.equal(erp.applyAttempts, 2);
        const afterReplyRelease = await coordinator.release(releaseInput(held));
        assert.deepEqual(afterReplyRelease, reply);
        const replayReply = await coordinator.reply(replyInput(handoff));
        assert.deepEqual(replayReply, reply);
        assert.equal(zammad.postAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release'), { reviews: 1, steps: 4 });
        st.diagnostic(`review ${released.review_id}; hold and attributable release of PI-DUP-0001; 2 applies; 1 reply`);
      } finally {
        await stack.close();
      }
    });

    await t.test('release is refused before a hold, for no-action receipts, and after a Support reply without a recorded release', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-denied' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-before'));
        await rejectsWith(coordinator.release(releaseInput(handoff)), 409, 'release_not_available');
        assert.equal(erp.applyAttempts, 0);

        const noAction = await coordinator.review(reviewInput(
          handoff, noActionDecision('legitimate', ['PI-LEGIT-0001', 'PI-LEGIT-0002']),
        ));
        assert.equal(noAction.status, 'no_action');
        await rejectsWith(coordinator.release(releaseInput(noAction)), 409, 'release_not_available');
        assert.equal(erp.applyAttempts, 0);

        const dupHandoff = await coordinator.handoff(handoffInput('req-release-after-reply'));
        const held = await coordinator.review(reviewInput(dupHandoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        const replied = await coordinator.reply(replyInput(held));
        assert.equal(replied.status, 'replied');
        assert.ok(replied.reply?.body.includes('approved a hold'));
        await rejectsWith(coordinator.release(releaseInput(held)), 409, 'reply_already_sent');
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(erp.applyAttempts, 1);
        assert.equal(zammad.postAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release-denied'), { reviews: 2, steps: 5 });
      } finally {
        await stack.close();
      }
    });

    await t.test('lost workflow response is recovered by fresh readback without a second write', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-apply-lost' });
      try {
        const { coordinator, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-apply-lost'));
        erp.dropNextApplyResponseAfterCommit = true;
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        validReceipt(review);
        assert.equal(review.status, 'hold_applied');
        assert.equal(review.action?.result, 'recovered_from_readback');
        assert.equal(review.reconcile?.reason, 'apply_response_lost_readback_matched');
        assert.equal(review.reconcile?.observations.length, 2);
        assert.equal(review.reconcile?.observations[0].workflow_state, 'Approved Hold');
        assert.equal(review.reconcile?.observations[0].on_hold, true);
        assert.equal(review.invoices[1].after?.workflow_state, 'Approved');
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
        const replay = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.deepEqual(replay, review);
        assert.equal(erp.applyAttempts, 1);
        st.diagnostic(`review ${review.review_id}; lost apply response recovered; 1 native write attempt`);
      } finally {
        await stack.close();
      }
    });

    await t.test('unknown workflow result with unchanged invoice fails closed into needs_investigation', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-apply-unknown' });
      try {
        const { coordinator, erp, zammad } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-apply-unknown'));
        erp.dropNextApplyResponseBeforeCommit = true;
        await rejectsWith(
          coordinator.review(reviewInput(handoff, duplicateDecision())), 503, 'action_unknown',
        );
        const receipt = await coordinator.readReview(readInput(handoff, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.action, null);
        assert.equal(receipt.reconcile?.reason, 'apply_result_unknown_readback_unchanged');
        assert.equal(receipt.reconcile?.observations.length, 2);
        assert.equal(receipt.reconcile?.observations[0].workflow_state, 'Pending Hold Review');
        assert.equal(receipt.reconcile?.observations[0].on_hold, false);
        assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Pending Hold Review');
        assert.equal(erp.applyAttempts, 1);
        await rejectsWith(coordinator.reply(replyInput(handoff)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
        await rejectsWith(
          coordinator.review(reviewInput(handoff, duplicateDecision())), 409, 'needs_investigation',
        );
        assert.equal(erp.applyAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-apply-unknown'), { reviews: 1, steps: 2 });
      } finally {
        await stack.close();
      }
    });

    await t.test('legitimate and ambiguous reviews record reasons, touch neither invoice, and allow attributed replies', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-noaction' });
      try {
        const { coordinator, zammad, erp, timeline } = stack;
        const legitHandoff = await coordinator.handoff(handoffInput('req-legit'));
        const legit = await coordinator.review(reviewInput(
          legitHandoff, noActionDecision('legitimate', ['PI-LEGIT-0001', 'PI-LEGIT-0002']),
        ));
        validReceipt(legit);
        assert.equal(legit.status, 'no_action');
        assert.equal(legit.action, null);
        assert.equal(legit.reconcile, null);
        assert.equal(legit.invoices.length, 2);
        for (const record of legit.invoices) {
          assert.ok(record.after);
          assert.deepEqual(stripped(record.before), stripped(record.after));
        }
        assert.equal(legit.decision?.decision.outcome, 'legitimate');
        assert.equal(legit.decision?.decision.reason, 'Supplier documents support both invoices as distinct legitimate bills.');
        assert.equal(legit.decision?.erp_user_id, 'fixture-finance');
        assert.equal(erp.applyAttempts, 0);
        const legitReply = await coordinator.reply(replyInput(legit));
        assert.equal(legitReply.status, 'replied');
        assert.equal(legitReply.reply?.result, 'posted');
        assert.ok(legitReply.reply?.body.includes('legitimate'));
        assert.equal(zammad.postAttempts, 1);

        const ambHandoff = await coordinator.handoff(handoffInput('req-ambiguous'));
        const ambiguous = await coordinator.review(reviewInput(
          ambHandoff, noActionDecision('ambiguous', ['PI-AMB-0001', 'PI-AMB-0002']),
        ));
        validReceipt(ambiguous);
        assert.equal(ambiguous.status, 'no_action');
        assert.equal(ambiguous.action, null);
        assert.equal(ambiguous.decision?.decision.outcome, 'ambiguous');
        for (const record of ambiguous.invoices) {
          assert.ok(record.after);
          assert.deepEqual(stripped(record.before), stripped(record.after));
        }
        assert.equal(erp.applyAttempts, 0);
        assert.equal(timeline.some((entry) => entry.startsWith('erp:apply:')), false);
        const ambReply = await coordinator.reply(replyInput(ambiguous));
        assert.equal(ambReply.status, 'replied');
        assert.equal(ambReply.reply?.result, 'posted');
        assert.ok(ambReply.reply?.body.includes('could not confirm'));
        assert.equal(zammad.postAttempts, 2);
        const posted = [...zammad.articles.values()].filter((article) => article.id >= 10000);
        assert.equal(posted.length, 2);
        for (const article of posted) {
          assert.equal(article.sender, 'Agent');
          assert.equal(article.type, 'note');
          assert.equal(article.internal, false);
        }
        assert.deepEqual(await labCounts(pool, 'lab-p03-noaction'), { reviews: 2, steps: 6 });
      } finally {
        await stack.close();
      }
    });

    await t.test('Support and Billing denials leave state and history unchanged; Billing ERP access is read-only', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-denied' });
      try {
        const { coordinator, zammad, erp } = stack;
        const billingHandoff = await coordinator.handoff(
          handoffInput('req-billing-handoff', { staff: STAFF.billingA }),
        ).catch((error: unknown) => error);
        assert.ok(billingHandoff instanceof P03Error);
        assert.equal(billingHandoff.status, 403);
        assert.equal(billingHandoff.code, 'support_role_required');
        assert.deepEqual(await labCounts(pool, 'lab-p03-denied'), { reviews: 0, steps: 0 });
        assert.equal(zammad.callLog.length, 0);

        const handoff = await coordinator.handoff(handoffInput('req-denied'));
        const snapshot = async () => (await pool.query(
          'SELECT receipt, revision, status FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
          ['lab-p03-denied', handoff.review_id],
        )).rows[0];
        const before = await snapshot();
        assert.deepEqual(await labCounts(pool, 'lab-p03-denied'), { reviews: 1, steps: 1 });

        const forged: StaffKey = { issuer: 'fixture-idp', subject: 'unmapped-staff' };
        for (const input of [
          { ...reviewInput(handoff, duplicateDecision()), staff: STAFF.billingA },
          { ...reviewInput(handoff, duplicateDecision()), staff: STAFF.supportA },
          { ...reviewInput(handoff, duplicateDecision()), staff: forged },
        ]) {
          const error = await coordinator.review(input).catch((caught: unknown) => caught);
          assert.ok(error instanceof P03Error);
          assert.equal(error.status, 403);
        }
        await rejectsWith(coordinator.reply(replyInput(handoff)), 409, 'review_not_completed');
        assert.deepEqual(await snapshot(), before);
        assert.deepEqual(await labCounts(pool, 'lab-p03-denied'), { reviews: 1, steps: 1 });
        assert.equal(erp.applyAttempts, 0);
        assert.equal(zammad.postAttempts, 0);

        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        assert.equal(erp.applyAttempts, 1);
        const afterHold = await snapshot();
        assert.deepEqual(await labCounts(pool, 'lab-p03-denied'), { reviews: 1, steps: 2 });

        await rejectsWith(
          coordinator.review({
            ...reviewInput(handoff, duplicateDecision()),
            staff: STAFF.billingA,
          }), 403, 'finance_role_required',
        );
        await rejectsWith(
          coordinator.reply({ ...replyInput(handoff), staff: STAFF.billingA }), 403, 'support_role_required',
        );
        await rejectsWith(
          coordinator.reply({ ...replyInput(handoff), staff: STAFF.financeA }), 403, 'support_role_required',
        );
        await rejectsWith(coordinator.readReview(readInput(handoff, forged)), 403, 'staff_not_mapped');
        assert.deepEqual(await snapshot(), afterHold);
        assert.deepEqual(await labCounts(pool, 'lab-p03-denied'), { reviews: 1, steps: 2 });
        assert.equal(erp.applyAttempts, 1);
        assert.equal(zammad.postAttempts, 0);
        const seen = await coordinator.readReview(readInput(handoff, STAFF.billingA));
        assert.deepEqual(seen, held);

        const headers = { Authorization: `token ${ERP_TOKENS.billingA}` };
        const read = await fetch(`${erp.baseUrl}/api/resource/Purchase%20Invoice/PI-DUP-0002`, { headers });
        assert.equal(read.status, 200);
        const denied = await fetch(`${erp.baseUrl}/api/method/frappe.model.workflow.apply_workflow`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            doc: JSON.stringify({ doctype: 'Purchase Invoice', name: 'PI-DUP-0002' }),
            action: 'Approve Hold',
          }).toString(),
        });
        assert.equal(denied.status, 403);
        assert.equal(erp.docs.get('PI-DUP-0002')?.workflow_state, 'Pending Hold Review');
        assert.equal(erp.docs.get('PI-DUP-0002')?.on_hold, 0);
        assert.equal(erp.applyAttempts, 2);
      } finally {
        await stack.close();
      }
    });

    await t.test('Support reply is refused when fresh ERP readback differs from the approved hold', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-reply-stale' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-reply-stale'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(review.status, 'hold_applied');
        erp.mutateDoc('PI-DUP-0001', {
          workflow_state: 'Pending Hold Review', on_hold: 0, modified_by: 'fixture-admin',
        });
        await rejectsWith(coordinator.reply(replyInput(review)), 409, 'fresh_readback_mismatch');
        const receipt = await coordinator.readReview(readInput(review, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.reply, null);
        assert.equal(receipt.reconcile?.reason, 'reply_readback_mismatch');
        assert.equal(receipt.reconcile?.observations.length, 2);
        assert.equal(receipt.reconcile?.observations[0].workflow_state, 'Pending Hold Review');
        assert.equal(receipt.reconcile?.observations[0].on_hold, false);
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-reply-stale'), { reviews: 1, steps: 3 });
        await rejectsWith(coordinator.reply(replyInput(review)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
      } finally {
        await stack.close();
      }
    });

    await t.test('lost Support reply response is reconciled without duplicate article; lost before commit fails closed', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-reply-lost' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-reply-lost'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(review.status, 'hold_applied');
        zammad.dropNextArticleResponseAfterCommit = true;
        const reply = await coordinator.reply(replyInput(review));
        validReceipt(reply);
        assert.equal(reply.status, 'replied');
        assert.equal(reply.reply?.result, 'recovered_from_readback');
        assert.equal(reply.reconcile?.reason, 'reply_response_lost_readback_matched');
        assert.equal(reply.reconcile?.observations.length, 2);
        assert.equal(zammad.postAttempts, 1);
        assert.equal([...zammad.articles.values()].filter((article) => article.id >= 10000).length, 1);
        const replay = await coordinator.reply(replyInput(reply));
        assert.deepEqual(replay, reply);
        assert.equal(zammad.postAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-reply-lost'), { reviews: 1, steps: 3 });
        assert.equal(erp.applyAttempts, 1);
      } finally {
        await stack.close();
      }
    });

    await t.test('lost Support reply before commit records needs_investigation and does not retry', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-reply-unknown' });
      try {
        const { coordinator, zammad } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-reply-unknown'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        zammad.dropNextArticleResponseBeforeCommit = true;
        await rejectsWith(coordinator.reply(replyInput(review)), 503, 'reply_result_unknown');
        const receipt = await coordinator.readReview(readInput(review, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.reply, null);
        assert.equal(receipt.reconcile?.reason, 'reply_result_unknown_readback_missing');
        assert.equal(zammad.postAttempts, 1);
        assert.equal([...zammad.articles.values()].filter((article) => article.id >= 10000).length, 0);
        await rejectsWith(coordinator.reply(replyInput(review)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 1);
      } finally {
        await stack.close();
      }
    });

    await t.test('return invoice is ineligible and produces no native write or history change', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-return' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-return'));
        await rejectsWith(
          coordinator.review(reviewInput(handoff, duplicateDecision('PI-RETURN-0001', 'PI-VALID-0001'))),
          409, 'invoice_ineligible',
        );
        assert.equal(erp.applyAttempts, 0);
        assert.equal(erp.docs.get('PI-RETURN-0001')?.is_return, 1);
        assert.equal(erp.docs.get('PI-RETURN-0001')?.on_hold, 0);
        const receipt = await coordinator.readReview(readInput(handoff, STAFF.financeA));
        assert.equal(receipt.status, 'handed_off');
        assert.equal(receipt.decision, null);
        assert.deepEqual(await labCounts(pool, 'lab-p03-return'), { reviews: 1, steps: 1 });
        await rejectsWith(coordinator.reply(replyInput(handoff)), 409, 'review_not_completed');
        assert.equal(zammad.postAttempts, 0);
      } finally {
        await stack.close();
      }
    });

    await t.test('no-action review fails closed when fresh readback differs', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-noaction-drift' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-noaction-drift'));
        let reads = 0;
        erp.beforeGet = (name) => {
          if (name === 'PI-LEGIT-0001') {
            reads += 1;
            if (reads === 2) erp.mutateDoc('PI-LEGIT-0001', { hold_comment: 'fixture concurrent change' });
          }
        };
        await rejectsWith(
          coordinator.review(reviewInput(
            handoff, noActionDecision('legitimate', ['PI-LEGIT-0001', 'PI-LEGIT-0002']),
          )),
          409, 'fresh_readback_mismatch',
        );
        const receipt = await coordinator.readReview(readInput(handoff, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.action, null);
        assert.equal(receipt.reconcile?.reason, 'no_action_readback_changed');
        assert.equal(receipt.reconcile?.observations.length, 2);
        assert.equal(receipt.reconcile?.observations[0].hold_comment, 'fixture concurrent change');
        assert.equal(erp.applyAttempts, 0);
        await rejectsWith(coordinator.reply(replyInput(receipt)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-noaction-drift'), { reviews: 1, steps: 2 });
      } finally {
        await stack.close();
      }
    });

    await t.test('duplicate review fails closed when the keep invoice changes during apply', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-keep-drift' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-keep-drift'));
        erp.afterApply = (name) => {
          if (name === 'PI-DUP-0001') erp.mutateDoc('PI-VALID-0001', { outstanding_amount: 0 });
        };
        await rejectsWith(
          coordinator.review(reviewInput(handoff, duplicateDecision())),
          502, 'action_not_confirmed',
        );
        const receipt = await coordinator.readReview(readInput(handoff, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.action, null);
        assert.equal(receipt.reconcile?.reason, 'apply_readback_mismatch');
        assert.equal(receipt.reconcile?.observations[0].on_hold, true);
        assert.equal(receipt.reconcile?.observations[1].outstanding_amount, 0);
        assert.equal(erp.applyAttempts, 1);
        await rejectsWith(coordinator.reply(replyInput(receipt)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
        await rejectsWith(
          coordinator.review(reviewInput(receipt, duplicateDecision())), 409, 'needs_investigation',
        );
        assert.equal(erp.applyAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-keep-drift'), { reviews: 1, steps: 2 });
      } finally {
        await stack.close();
      }
    });

    await t.test('moved ticket blocks Support reply with no native post even with native access intact', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-ticket-moved' });
      try {
        const { coordinator, zammad } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-ticket-moved'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(review.status, 'hold_applied');
        const ticket = zammad.tickets.get(ZAMMAD_TICKETS.orgA.ticketId);
        assert.ok(ticket);
        ticket.organization_id = ZAMMAD_ORGS.orgB;
        const view = await fetch(
          `${zammad.baseUrl}/api/v1/tickets/${ticket.id}?expand=true`,
          { headers: { Authorization: `Bearer ${ZAMMAD_TOKENS.supportA}` } },
        );
        assert.equal(view.status, 200);
        const viewed = await view.json() as { id: number; organization_id: number };
        assert.equal(viewed.id, ticket.id);
        assert.equal(viewed.organization_id, ZAMMAD_ORGS.orgB);
        await rejectsWith(coordinator.reply(replyInput(review)), 403, 'cross_org_denied');
        const receipt = await coordinator.readReview(readInput(review, STAFF.supportA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.reply, null);
        assert.equal(receipt.reconcile?.reason, 'reply_ticket_org_mismatch');
        assert.equal(receipt.reconcile?.observations.length, 2);
        assert.equal(zammad.postAttempts, 0);
        assert.equal([...zammad.articles.values()].filter((article) => article.id >= 10000).length, 0);
        await rejectsWith(coordinator.reply(replyInput(review)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-ticket-moved'), { reviews: 1, steps: 3 });
      } finally {
        await stack.close();
      }

      const idStack = await startOrgA(pool, { labId: 'lab-p03-ticket-id' });
      try {
        const { coordinator, zammad } = idStack;
        const handoff = await coordinator.handoff(handoffInput('req-ticket-id'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(review.status, 'hold_applied');
        const ticket = zammad.tickets.get(ZAMMAD_TICKETS.orgA.ticketId);
        assert.ok(ticket);
        ticket.id = ZAMMAD_TICKETS.orgB.ticketId;
        await rejectsWith(coordinator.reply(replyInput(review)), 503, 'invalid_native_response');
        const receipt = await coordinator.readReview(readInput(review, STAFF.supportA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.reply, null);
        assert.equal(receipt.reconcile?.reason, 'reply_ticket_id_mismatch');
        assert.equal(zammad.postAttempts, 0);
        assert.equal([...zammad.articles.values()].filter((article) => article.id >= 10000).length, 0);
        await rejectsWith(coordinator.reply(replyInput(review)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-ticket-id'), { reviews: 1, steps: 3 });
      } finally {
        await idStack.close();
      }
    });

    await t.test('hold intent persists before native apply and crash after commit reopens without a second write', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-hold-crash' });
      const trigger = 'p03_test_fail_hold';
      try {
        const { coordinator, erp, config } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-hold-crash'));
        let intentAtApply: unknown = null;
        erp.afterApply = async (name) => {
          if (name !== 'PI-DUP-0001') return;
          intentAtApply = (await storedRow(pool, 'lab-p03-hold-crash', handoff.review_id)).write_intent;
        };
        await installReceiptFailTrigger(pool, trigger, 'lab-p03-hold-crash', 'action', 'applied');
        try {
          const crashed = await coordinator.review(reviewInput(handoff, duplicateDecision()))
            .catch((error: unknown) => error);
          assert.ok(crashed instanceof Error);
        } finally {
          await dropReceiptFailTrigger(pool, trigger);
        }
        erp.afterApply = undefined;
        assert.ok(Value.Check(ReviewIntentSchema, intentAtApply));
        const intent = intentAtApply as { kind: string; hold_name: string; keep_name: string };
        assert.equal(intent.kind, 'hold');
        assert.equal(intent.hold_name, 'PI-DUP-0001');
        assert.equal(intent.keep_name, 'PI-VALID-0001');
        const stored = await storedRow(pool, 'lab-p03-hold-crash', handoff.review_id);
        assert.equal(stored.status, 'handed_off');
        assert.equal(stored.receipt.decision, null);
        assert.ok(Value.Check(ReviewIntentSchema, stored.write_intent));
        assert.equal(erp.applyAttempts, 1);
        assert.equal(erp.docs.get('PI-DUP-0001')?.workflow_state, 'Approved Hold');
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);

        const reopened = new P03Coordinator({ config, pool, credentials: credentialsA() });
        const recovered = await reopened.review(reviewInput(handoff, duplicateDecision()));
        validReceipt(recovered);
        assert.equal(recovered.status, 'hold_applied');
        assert.equal(recovered.action?.result, 'recovered_from_readback');
        assert.equal(recovered.action?.doc_name, 'PI-DUP-0001');
        assert.equal(recovered.action?.action, 'Approve Hold');
        assert.equal(recovered.reconcile?.reason, 'apply_intent_readback_matched');
        assert.equal(recovered.reconcile?.observations.length, 2);
        assert.equal(recovered.invoices[0].before.workflow_state, 'Pending Hold Review');
        assert.equal(recovered.invoices[0].after?.workflow_state, 'Approved Hold');
        assert.equal(recovered.invoices[1].after?.workflow_state, 'Approved');
        assert.equal(erp.applyAttempts, 1);
        assert.equal((await storedRow(pool, 'lab-p03-hold-crash', handoff.review_id)).write_intent, null);
        const replay = await reopened.review(reviewInput(handoff, duplicateDecision()));
        assert.deepEqual(replay, recovered);
        assert.equal(erp.applyAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-hold-crash'), { reviews: 1, steps: 2 });
      } finally {
        await dropReceiptFailTrigger(pool, trigger);
        await stack.close();
      }
    });

    await t.test('unfinished hold intent without a native hold marks investigation and never redispatches', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-hold-intent' });
      try {
        const { coordinator, erp, zammad, config } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-hold-intent'));
        erp.beforeGet = (name, count, fixture) => {
          if (name === 'PI-VALID-0001' && count === 1) {
            fixture.mutateDoc('PI-DUP-0001', { workflow_state: 'Approved' });
          }
        };
        await rejectsWith(
          coordinator.review(reviewInput(handoff, duplicateDecision())), 422, 'native_rejected',
        );
        erp.beforeGet = undefined;
        assert.equal(erp.applyAttempts, 1);
        const stored = await storedRow(pool, 'lab-p03-hold-intent', handoff.review_id);
        assert.equal(stored.status, 'handed_off');
        assert.equal(stored.receipt.decision, null);
        assert.ok(Value.Check(ReviewIntentSchema, stored.write_intent));

        const reopened = new P03Coordinator({ config, pool, credentials: credentialsA() });
        await rejectsWith(
          reopened.review(reviewInput(handoff, duplicateDecision())), 409, 'needs_investigation',
        );
        const receipt = await reopened.readReview(readInput(handoff, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.action, null);
        assert.equal(receipt.reconcile?.reason, 'apply_intent_readback_unchanged');
        assert.equal(receipt.invoices.length, 2);
        assert.equal(receipt.invoices[0].before.workflow_state, 'Pending Hold Review');
        assert.equal(receipt.invoices[0].after?.workflow_state, 'Approved');
        assert.equal(receipt.invoices[0].after?.on_hold, false);
        assert.equal(erp.applyAttempts, 1);
        assert.equal((await storedRow(pool, 'lab-p03-hold-intent', handoff.review_id)).write_intent, null);
        await rejectsWith(
          reopened.review(reviewInput(handoff, duplicateDecision())), 409, 'needs_investigation',
        );
        await rejectsWith(reopened.reply(replyInput(handoff)), 409, 'needs_investigation');
        assert.equal(erp.applyAttempts, 1);
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-hold-intent'), { reviews: 1, steps: 2 });
      } finally {
        await stack.close();
      }
    });

    await t.test('reply intent persists before native post and crash after commit reopens without a second post', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-reply-crash' });
      const trigger = 'p03_test_fail_reply';
      try {
        const { coordinator, zammad, erp, config } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-reply-crash'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(review.status, 'hold_applied');
        let intentAtPost: unknown = null;
        zammad.beforeArticlePost = async (ticketId) => {
          if (ticketId !== ZAMMAD_TICKETS.orgA.ticketId) return;
          intentAtPost = (await storedRow(pool, 'lab-p03-reply-crash', handoff.review_id)).write_intent;
        };
        await installReceiptFailTrigger(pool, trigger, 'lab-p03-reply-crash', 'reply', 'posted');
        try {
          const crashed = await coordinator.reply(replyInput(review)).catch((error: unknown) => error);
          assert.ok(crashed instanceof Error);
        } finally {
          await dropReceiptFailTrigger(pool, trigger);
        }
        zammad.beforeArticlePost = undefined;
        assert.ok(Value.Check(ReviewIntentSchema, intentAtPost));
        const intent = intentAtPost as {
          kind: string; ticket_id: number; staff: StaffKey; body: string;
        };
        assert.equal(intent.kind, 'reply');
        assert.equal(intent.ticket_id, ZAMMAD_TICKETS.orgA.ticketId);
        assert.equal(intent.staff.subject, STAFF.supportA.subject);
        assert.ok(intent.body.includes(review.review_id));
        const stored = await storedRow(pool, 'lab-p03-reply-crash', handoff.review_id);
        assert.equal(stored.status, 'hold_applied');
        assert.equal(stored.receipt.reply, null);
        assert.ok(Value.Check(ReviewIntentSchema, stored.write_intent));
        assert.equal(zammad.postAttempts, 1);
        const posted = [...zammad.articles.values()].filter((article) => article.id >= 10000);
        assert.equal(posted.length, 1);

        const reopened = new P03Coordinator({ config, pool, credentials: credentialsA() });
        const recovered = await reopened.reply(replyInput(review));
        validReceipt(recovered);
        assert.equal(recovered.status, 'replied');
        assert.equal(recovered.reply?.result, 'recovered_from_readback');
        assert.equal(recovered.reply?.article_id, posted[0].id);
        assert.equal(recovered.reply?.body, posted[0].body);
        assert.equal(recovered.reconcile?.reason, 'reply_intent_readback_matched');
        assert.equal(zammad.postAttempts, 1);
        const replay = await reopened.reply(replyInput(review));
        assert.deepEqual(replay, recovered);
        assert.equal(zammad.postAttempts, 1);
        assert.equal((await storedRow(pool, 'lab-p03-reply-crash', handoff.review_id)).write_intent, null);
        assert.deepEqual(await labCounts(pool, 'lab-p03-reply-crash'), { reviews: 1, steps: 3 });
        assert.equal(erp.applyAttempts, 1);
      } finally {
        await dropReceiptFailTrigger(pool, trigger);
        await stack.close();
      }
    });

    await t.test('unfinished reply intent with no matching article marks investigation and never posts again', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-reply-intent' });
      const trigger = 'p03_test_fail_reply_missing';
      try {
        const { coordinator, zammad, config } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-reply-intent'));
        const review = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(review.status, 'hold_applied');
        await installReceiptFailTrigger(pool, trigger, 'lab-p03-reply-intent', 'reply', 'posted');
        try {
          const crashed = await coordinator.reply(replyInput(review)).catch((error: unknown) => error);
          assert.ok(crashed instanceof Error);
        } finally {
          await dropReceiptFailTrigger(pool, trigger);
        }
        assert.equal(zammad.postAttempts, 1);
        const posted = [...zammad.articles.values()].filter((article) => article.id >= 10000);
        assert.equal(posted.length, 1);
        zammad.articles.delete(posted[0].id);

        const reopened = new P03Coordinator({ config, pool, credentials: credentialsA() });
        await rejectsWith(reopened.reply(replyInput(review)), 409, 'needs_investigation');
        const receipt = await reopened.readReview(readInput(review, STAFF.supportA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.reply, null);
        assert.equal(receipt.reconcile?.reason, 'reply_intent_readback_missing');
        assert.equal(zammad.postAttempts, 1);
        assert.equal([...zammad.articles.values()].filter((article) => article.id >= 10000).length, 0);
        assert.equal((await storedRow(pool, 'lab-p03-reply-intent', handoff.review_id)).write_intent, null);
        await rejectsWith(reopened.reply(replyInput(review)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 1);
        assert.deepEqual(await labCounts(pool, 'lab-p03-reply-intent'), { reviews: 1, steps: 3 });
      } finally {
        await dropReceiptFailTrigger(pool, trigger);
        await stack.close();
      }
    });

    await t.test('lost release response is recovered by fresh readback without a second write', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-lost' });
      try {
        const { coordinator, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-lost'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        erp.dropNextApplyResponseAfterCommit = true;
        const released = await coordinator.release(releaseInput(held));
        validReceipt(released);
        assert.equal(released.status, 'released');
        assert.equal(released.release?.result, 'recovered_from_readback');
        assert.equal(released.reconcile?.reason, 'release_response_lost_readback_matched');
        assert.equal(released.reconcile?.observations.length, 2);
        assert.equal(released.reconcile?.observations[0].on_hold, false);
        assert.equal(released.reconcile?.observations[0].workflow_state, 'Pending Hold Review');
        assert.equal(released.release?.released_after.on_hold, false);
        assert.equal(erp.applyAttempts, 2);
        const replay = await coordinator.release(releaseInput(held));
        assert.deepEqual(replay, released);
        assert.equal(erp.applyAttempts, 2);
        st.diagnostic(`review ${released.review_id}; lost release response recovered; 2 apply attempts total`);
      } finally {
        await stack.close();
      }
    });

    await t.test('unknown release result with unchanged invoice fails closed into needs_investigation and does not retry', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-unknown' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-unknown'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        erp.dropNextApplyResponseBeforeCommit = true;
        await rejectsWith(coordinator.release(releaseInput(held)), 503, 'action_unknown');
        const receipt = await coordinator.readReview(readInput(held, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.release, null);
        assert.equal(receipt.action?.result, 'applied');
        assert.equal(receipt.reconcile?.reason, 'release_result_unknown_readback_unchanged');
        assert.equal(receipt.reconcile?.observations.length, 2);
        assert.equal(receipt.reconcile?.observations[0].on_hold, true);
        assert.equal(receipt.reconcile?.observations[0].workflow_state, 'Approved Hold');
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(erp.applyAttempts, 2);
        await rejectsWith(coordinator.release(releaseInput(held)), 409, 'needs_investigation');
        await rejectsWith(coordinator.reply(replyInput(held)), 409, 'needs_investigation');
        assert.equal(erp.applyAttempts, 2);
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release-unknown'), { reviews: 1, steps: 3 });
        st.diagnostic(`review ${receipt.review_id}; unknown release result preserved as needs_investigation; no retry`);
      } finally {
        await stack.close();
      }
    });

    await t.test('release fails closed when fresh readback no longer matches the recorded hold', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-stale' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-stale'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        erp.mutateDoc('PI-VALID-0001', { outstanding_amount: 0 });
        await rejectsWith(coordinator.release(releaseInput(held)), 409, 'fresh_readback_mismatch');
        const receipt = await coordinator.readReview(readInput(held, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.release, null);
        assert.equal(receipt.reconcile?.reason, 'release_readback_mismatch');
        assert.equal(receipt.reconcile?.observations[1].outstanding_amount, 0);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(erp.applyAttempts, 1);
        await rejectsWith(coordinator.release(releaseInput(held)), 409, 'needs_investigation');
        await rejectsWith(coordinator.release(releaseInput(held)), 409, 'needs_investigation');
        await rejectsWith(coordinator.reply(replyInput(held)), 409, 'needs_investigation');
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release-stale'), { reviews: 1, steps: 3 });
        st.diagnostic(`review ${receipt.review_id}; stale keep invoice refused release before any native write`);
      } finally {
        await stack.close();
      }
    });

    await t.test('release readback drift after native apply records investigation without retrying', async (st) => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-drift' });
      try {
        const { coordinator, zammad, erp } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-drift'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        erp.afterApply = (name) => {
          if (name === 'PI-DUP-0001') erp.mutateDoc('PI-VALID-0001', { outstanding_amount: 0 });
        };
        await rejectsWith(coordinator.release(releaseInput(held)), 502, 'action_not_confirmed');
        const receipt = await coordinator.readReview(readInput(held, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.release, null);
        assert.equal(receipt.reconcile?.reason, 'release_readback_mismatch');
        assert.equal(receipt.reconcile?.observations[0].on_hold, false);
        assert.equal(receipt.reconcile?.observations[1].outstanding_amount, 0);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 0);
        assert.equal(erp.applyAttempts, 2);
        await rejectsWith(coordinator.release(releaseInput(held)), 409, 'needs_investigation');
        await rejectsWith(coordinator.reply(replyInput(held)), 409, 'needs_investigation');
        assert.equal(erp.applyAttempts, 2);
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release-drift'), { reviews: 1, steps: 3 });
        st.diagnostic(`review ${receipt.review_id}; post-apply drift recorded as needs_investigation without a second release`);
      } finally {
        await stack.close();
      }
    });

    await t.test('release intent persists before native release and crash after commit reopens without a second write', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-crash' });
      const trigger = 'p03_test_fail_release';
      try {
        const { coordinator, erp, config, zammad } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-crash'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        let intentAtApply: unknown = null;
        erp.afterApply = async (name) => {
          if (name !== 'PI-DUP-0001') return;
          intentAtApply = (await storedRow(pool, 'lab-p03-release-crash', handoff.review_id)).write_intent;
        };
        await installReceiptFailTrigger(pool, trigger, 'lab-p03-release-crash', 'release', 'applied');
        try {
          const crashed = await coordinator.release(releaseInput(held)).catch((error: unknown) => error);
          assert.ok(crashed instanceof Error);
        } finally {
          await dropReceiptFailTrigger(pool, trigger);
        }
        erp.afterApply = undefined;
        assert.ok(Value.Check(ReviewIntentSchema, intentAtApply));
        const intent = intentAtApply as {
          kind: string; hold_name: string; keep_name: string; staff: StaffKey; erp_user_id: string;
        };
        assert.equal(intent.kind, 'release');
        assert.equal(intent.hold_name, 'PI-DUP-0001');
        assert.equal(intent.keep_name, 'PI-VALID-0001');
        assert.equal(intent.staff.subject, STAFF.financeA.subject);
        assert.equal(intent.erp_user_id, 'fixture-finance');
        const stored = await storedRow(pool, 'lab-p03-release-crash', handoff.review_id);
        assert.equal(stored.status, 'hold_applied');
        assert.equal(stored.receipt.release, null);
        assert.ok(Value.Check(ReviewIntentSchema, stored.write_intent));
        assert.equal(erp.applyAttempts, 2);
        assert.equal(erp.docs.get('PI-DUP-0001')?.on_hold, 0);
        await rejectsWith(coordinator.reply(replyInput(held)), 409, 'intent_pending');
        await rejectsWith(
          coordinator.review(reviewInput(handoff, duplicateDecision())), 409, 'intent_pending',
        );
        assert.equal(zammad.postAttempts, 0);

        const reopened = new P03Coordinator({ config, pool, credentials: credentialsA() });
        const recovered = await reopened.release(releaseInput(held));
        validReceipt(recovered);
        assert.equal(recovered.status, 'released');
        assert.equal(recovered.release?.result, 'recovered_from_readback');
        assert.equal(recovered.reconcile?.reason, 'release_intent_readback_matched');
        assert.equal(recovered.release?.released_after.on_hold, false);
        assert.equal(recovered.release?.released_after.workflow_state, 'Pending Hold Review');
        assert.equal(erp.applyAttempts, 2);
        assert.equal((await storedRow(pool, 'lab-p03-release-crash', handoff.review_id)).write_intent, null);
        const replay = await reopened.release(releaseInput(held));
        assert.deepEqual(replay, recovered);
        assert.equal(erp.applyAttempts, 2);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release-crash'), { reviews: 1, steps: 3 });
      } finally {
        await dropReceiptFailTrigger(pool, trigger);
        await stack.close();
      }
    });

    await t.test('unfinished release intent with no native release marks investigation and never redispatches', async () => {
      const stack = await startOrgA(pool, { labId: 'lab-p03-release-intent' });
      try {
        const { coordinator, erp, config, zammad } = stack;
        const handoff = await coordinator.handoff(handoffInput('req-release-intent'));
        const held = await coordinator.review(reviewInput(handoff, duplicateDecision()));
        assert.equal(held.status, 'hold_applied');
        erp.beforeGet = (name, _count, fixture) => {
          if (name === 'PI-VALID-0001' && fixture.docs.get('PI-DUP-0001')?.on_hold === 1) {
            fixture.mutateDoc('PI-DUP-0001', { workflow_state: 'Approved' });
          }
        };
        await rejectsWith(coordinator.release(releaseInput(held)), 422, 'native_rejected');
        erp.beforeGet = undefined;
        assert.equal(erp.applyAttempts, 2);
        const stored = await storedRow(pool, 'lab-p03-release-intent', handoff.review_id);
        assert.equal(stored.status, 'hold_applied');
        assert.equal(stored.receipt.release, null);
        assert.ok(Value.Check(ReviewIntentSchema, stored.write_intent));
        assert.equal((stored.write_intent as { kind: string }).kind, 'release');

        const reopened = new P03Coordinator({ config, pool, credentials: credentialsA() });
        await rejectsWith(reopened.release(releaseInput(held)), 409, 'needs_investigation');
        const receipt = await reopened.readReview(readInput(held, STAFF.financeA));
        validReceipt(receipt);
        assert.equal(receipt.status, 'needs_investigation');
        assert.equal(receipt.release, null);
        assert.equal(receipt.reconcile?.reason, 'release_intent_readback_mismatch');
        assert.equal(receipt.reconcile?.observations[0].workflow_state, 'Approved');
        assert.equal(erp.applyAttempts, 2);
        assert.equal((await storedRow(pool, 'lab-p03-release-intent', handoff.review_id)).write_intent, null);
        await rejectsWith(reopened.release(releaseInput(held)), 409, 'needs_investigation');
        await rejectsWith(reopened.reply(replyInput(held)), 409, 'needs_investigation');
        assert.equal(erp.applyAttempts, 2);
        assert.equal(zammad.postAttempts, 0);
        assert.deepEqual(await labCounts(pool, 'lab-p03-release-intent'), { reviews: 1, steps: 3 });
      } finally {
        await stack.close();
      }
    });

    await t.test('configuration fails closed without explicit verified runtime facts and valid mappings', async () => {
      const base = configA('lab-p03-config', 'http://127.0.0.1:9', 'http://127.0.0.1:9');
      const expectInvalid = (config: unknown) => {
        assert.throws(
          () => new P03Coordinator({ config, pool, credentials: credentialsA() }),
          (error: unknown) => {
            assert.ok(error instanceof P03Error);
            assert.equal(error.status, 422);
            assert.equal(error.code, 'invalid_config');
            return true;
          },
        );
      };
      const missingVerification = structuredClone(base) as unknown as Record<string, unknown>;
      delete missingVerification.runtime_verification;
      expectInvalid(missingVerification);

      const wrongPin = structuredClone(base);
      (wrongPin.pins as { zammad: string }).zammad = '7.3.2';
      expectInvalid(wrongPin);

      const badTimeZone = structuredClone(base);
      badTimeZone.erp_site.time_zone = 'Not/AZone';
      expectInvalid(badTimeZone);

      const badUrl = structuredClone(base);
      badUrl.erp_site.base_url = 'http://example.invalid';
      expectInvalid(badUrl);

      const missingSiteMapping = structuredClone(base);
      const finance = missingSiteMapping.staff.find((entry) => entry.role === 'finance');
      assert.ok(finance?.erp_account);
      finance.erp_account.site_id = 'org-b';
      expectInvalid(missingSiteMapping);

      const duplicateReleaseAction = structuredClone(base);
      duplicateReleaseAction.workflow.release_action = duplicateReleaseAction.workflow.action;
      expectInvalid(duplicateReleaseAction);

      const missingReleaseAction = structuredClone(base) as unknown as Record<string, unknown>;
      const workflow = missingReleaseAction.workflow as Record<string, unknown>;
      delete workflow.release_action;
      expectInvalid(missingReleaseAction);

      const valid = new P03Coordinator({ config: base, pool, credentials: credentialsA() });
      assert.ok(valid);
    });

    await t.test('cross-org Zammad tickets, ERP sites and staff keys are denied in both directions', async () => {
      const timeline: string[] = [];
      const zammad = new ZammadFixture({ timeline });
      await zammad.start();
      const docsA = makeErpDocuments(COMPANY_A, 'workflow_state');
      const docsB = makeErpDocuments(COMPANY_B, 'workflow_state').map((doc) => doc.name === 'PI-DUP-0001'
        ? {
          ...doc, supplier: 'Fixture Supplier Org B', bill_no: 'SUP-B-8841',
          grand_total: 9999, outstanding_amount: 9999,
        } : doc);
      const erpA = new ErpFixture(erpOptions('A', timeline, docsA));
      const erpB = new ErpFixture(erpOptions('B', timeline, docsB));
      await erpA.start();
      await erpB.start();
      try {
        const coordinatorA = new P03Coordinator({
          config: configA('lab-p03-org-a', zammad.baseUrl, erpA.baseUrl),
          pool, credentials: credentialsA(),
        });
        const coordinatorB = new P03Coordinator({
          config: configB('lab-p03-org-b', zammad.baseUrl, erpB.baseUrl),
          pool, credentials: credentialsB(),
        });

        await rejectsWith(coordinatorA.handoff(handoffInput('cross-a-ticket', {
          ticket_id: ZAMMAD_TICKETS.orgB.ticketId, article_id: ZAMMAD_TICKETS.orgB.articleId,
        })), 403, 'cross_org_denied');
        await rejectsWith(coordinatorB.handoff({
          v: '1.0', request_id: 'cross-b-ticket', staff: STAFF.supportB, finance_staff: STAFF.financeB,
          ticket_id: ZAMMAD_TICKETS.orgA.ticketId, article_id: ZAMMAD_TICKETS.orgA.articleId,
        }), 403, 'cross_org_denied');
        assert.deepEqual(await labCounts(pool, 'lab-p03-org-a'), { reviews: 0, steps: 0 });
        assert.deepEqual(await labCounts(pool, 'lab-p03-org-b'), { reviews: 0, steps: 0 });

        const handoffA = await coordinatorA.handoff(handoffInput('req-org-a'));
        const handoffB = await coordinatorB.handoff({
          v: '1.0', request_id: 'req-org-b', staff: STAFF.supportB, finance_staff: STAFF.financeB,
          ticket_id: ZAMMAD_TICKETS.orgB.ticketId, article_id: ZAMMAD_TICKETS.orgB.articleId,
        });
        assert.equal(handoffA.support.organization_id, ZAMMAD_ORGS.orgA);
        assert.equal(handoffB.support.organization_id, ZAMMAD_ORGS.orgB);
        assert.equal(handoffB.support.ticket_number, '92002');

        await rejectsWith(
          coordinatorA.review({
            v: '1.0', review_id: handoffA.review_id, staff: STAFF.financeB,
            decision: duplicateDecision(),
          }), 403, 'staff_not_mapped',
        );
        await rejectsWith(
          coordinatorB.review({
            v: '1.0', review_id: handoffB.review_id, staff: STAFF.financeA,
            decision: duplicateDecision(),
          }), 403, 'staff_not_mapped',
        );
        await rejectsWith(
          coordinatorA.review({
            v: '1.0', review_id: handoffB.review_id, staff: STAFF.financeA,
            decision: duplicateDecision(),
          }), 404, 'review_not_found',
        );
        await rejectsWith(
          coordinatorA.readReview({ v: '1.0', review_id: handoffA.review_id, staff: STAFF.billingB }),
          403, 'staff_not_mapped',
        );
        assert.deepEqual(await labCounts(pool, 'lab-p03-org-a'), { reviews: 1, steps: 1 });
        assert.deepEqual(await labCounts(pool, 'lab-p03-org-b'), { reviews: 1, steps: 1 });
        assert.equal(erpA.applyAttempts, 0);
        assert.equal(erpB.applyAttempts, 0);

        const docA = erpA.docs.get('PI-DUP-0001');
        const docB = erpB.docs.get('PI-DUP-0001');
        assert.equal(docA?.company, COMPANY_A);
        assert.equal(docB?.company, COMPANY_B);
        assert.notEqual(docA?.supplier, docB?.supplier);
        const crossBtoA = await fetch(`${erpA.baseUrl}/api/resource/Purchase%20Invoice/PI-DUP-0001`, {
          headers: { Authorization: `token ${ERP_TOKENS.financeB}` },
        });
        assert.equal(crossBtoA.status, 401);
        const crossAtoB = await fetch(`${erpB.baseUrl}/api/resource/Purchase%20Invoice/PI-DUP-0001`, {
          headers: { Authorization: `token ${ERP_TOKENS.financeA}` },
        });
        assert.equal(crossAtoB.status, 401);
        const ownA = await fetch(`${erpA.baseUrl}/api/resource/Purchase%20Invoice/PI-DUP-0001`, {
          headers: { Authorization: `token ${ERP_TOKENS.financeA}` },
        });
        assert.equal(ownA.status, 200);
        const ownB = await fetch(`${erpB.baseUrl}/api/resource/Purchase%20Invoice/PI-DUP-0001`, {
          headers: { Authorization: `token ${ERP_TOKENS.financeB}` },
        });
        assert.equal(ownB.status, 200);
      } finally {
        await Promise.all([erpA.close(), erpB.close()]);
        await zammad.close();
      }
    });
  });
});

test('P03 Frappe adapter treats omitted unset release_date and hold_comment as null', async () => {
  const docs = makeErpDocuments(COMPANY_A, 'workflow_state');
  const target = docs.find((doc) => doc.name === 'PI-DUP-0001');
  assert.ok(target);
  const { release_date: _releaseDate, hold_comment: _holdComment, ...withoutOptional } = target;
  const erp = new ErpFixture(erpOptions('A', [], [withoutOptional as ErpDoc]));
  await erp.start();
  try {
    const base = baseConfig({
      labId: 'lab-p03-adapter-optional', zammadBaseUrl: 'http://127.0.0.1:1',
      zammadOrgId: ZAMMAD_ORGS.orgA, erpBaseUrl: erp.baseUrl, siteId: 'org-a',
      company: COMPANY_A, timeZone: TIME_ZONE_A, staff: staffA(),
    });
    const observation = await new FrappeClient(erp.baseUrl).purchaseInvoice(
      ERP_TOKENS.financeA, 'PI-DUP-0001', { site: base.erp_site, workflow: base.workflow },
    );
    assert.equal(observation.name, 'PI-DUP-0001');
    assert.equal(observation.workflow_state, 'Pending Hold Review');
    assert.equal(observation.on_hold, false);
    assert.equal(observation.release_date, null);
    assert.equal(observation.hold_comment, null);
  } finally {
    await erp.close();
  }
});

test('P03 Frappe adapter reads invoice and payable-account currencies distinctly', async () => {
  const docs = makeErpDocuments(COMPANY_A, 'workflow_state');
  const template = docs.find((doc) => doc.name === 'PI-DUP-0001');
  assert.ok(template);
  const variants: Array<{
    name: string; invoiceCurrency?: unknown; payableCurrency?: unknown;
    currency?: string; outstanding?: string;
  }> = [
    // The invoice total can be recorded in EUR while its payable account
    // records the outstanding balance in USD; each key labels its own amount.
    { name: 'PI-CUR-0001', invoiceCurrency: 'EUR', payableCurrency: 'USD',
      currency: 'EUR', outstanding: 'USD' },
    { name: 'PI-CUR-0002', invoiceCurrency: 'USD', payableCurrency: 'USD',
      currency: 'USD', outstanding: 'USD' },
    // A valid invoice currency never supplies a missing or invalid
    // payable-account currency for the outstanding balance.
    { name: 'PI-CUR-0003', invoiceCurrency: 'EUR', currency: 'EUR' },
    { name: 'PI-CUR-0004', invoiceCurrency: 'EUR', payableCurrency: 'usd', currency: 'EUR' },
    { name: 'PI-CUR-0005', invoiceCurrency: 'EUR', payableCurrency: 'US', currency: 'EUR' },
    { name: 'PI-CUR-0006', invoiceCurrency: 'EUR', payableCurrency: 'US1', currency: 'EUR' },
    { name: 'PI-CUR-0007', invoiceCurrency: 'EUR', payableCurrency: '', currency: 'EUR' },
    { name: 'PI-CUR-0008', invoiceCurrency: 'EUR', payableCurrency: 978, currency: 'EUR' },
    { name: 'PI-CUR-0009', invoiceCurrency: 'EUR', payableCurrency: 'USDT', currency: 'EUR' },
    // The payable-account currency stands alone when the invoice currency is
    // missing or invalid.
    { name: 'PI-CUR-0010', payableCurrency: 'GBP', outstanding: 'GBP' },
    { name: 'PI-CUR-0011', invoiceCurrency: 'euro', payableCurrency: 'CHF', outstanding: 'CHF' },
    { name: 'PI-CUR-0012' },
  ];
  docs.push(...variants.map((variant, index): ErpDoc => ({
    ...structuredClone(template),
    name: variant.name, bill_no: `SUP-${variant.name}`,
    modified: `2026-12-19 09:${35 + index}:00.000000`,
    ...(variant.invoiceCurrency === undefined ? {} : { currency: variant.invoiceCurrency }),
    ...(variant.payableCurrency === undefined
      ? {} : { party_account_currency: variant.payableCurrency }),
  })));
  const erp = new ErpFixture(erpOptions('A', [], docs));
  await erp.start();
  try {
    const base = baseConfig({
      labId: 'lab-p03-adapter-currency', zammadBaseUrl: 'http://127.0.0.1:1',
      zammadOrgId: ZAMMAD_ORGS.orgA, erpBaseUrl: erp.baseUrl, siteId: 'org-a',
      company: COMPANY_A, timeZone: TIME_ZONE_A, staff: staffA(),
    });
    const client = new FrappeClient(erp.baseUrl);
    const context = { site: base.erp_site, workflow: base.workflow };
    for (const variant of variants) {
      const observation = await client.purchaseInvoice(ERP_TOKENS.financeA, variant.name, context);
      assert.ok(Value.Check(InvoiceObservationSchema, observation), variant.name);
      assert.equal(observation.grand_total, 1200, variant.name);
      assert.equal(observation.outstanding_amount, 1200, variant.name);
      assert.equal(observation.currency, variant.currency, variant.name);
      assert.equal(Object.hasOwn(observation, 'currency'), variant.currency !== undefined, variant.name);
      assert.equal(observation.outstanding_currency, variant.outstanding, variant.name);
      assert.equal(Object.hasOwn(observation, 'outstanding_currency'),
        variant.outstanding !== undefined, variant.name);
      const expectedKeys = 20 + (variant.currency === undefined ? 0 : 1) +
        (variant.outstanding === undefined ? 0 : 1);
      assert.equal(Object.keys(observation).length, expectedKeys, variant.name);
    }
  } finally {
    await erp.close();
  }
});
