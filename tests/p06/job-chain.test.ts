import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import type { Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { Store } from '../../packages/core/store.js';
import {
  JobChainClaim, JobChainsRead,
  type JobChainChangeView, type JobChainJobView,
} from '../../packages/contracts/p06.js';
import {
  CaseRead, EvidencePage as EvidencePageSchema,
  type CaseSnapshot, type Observation,
} from '../../packages/contracts/v1.js';
import { Commitment, type Commitment as CommitmentRecord } from '../../packages/contracts/p04.js';
import { P03Coordinator } from '../../packages/p03/coordinator.js';
import { P04Coordinator } from '../../packages/p04/coordinator.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { JobChains } from '../../packages/p06/job-chain.js';
import {
  ZAMMAD_ORGS, ZAMMAD_TICKETS, ZAMMAD_USERS, baseConfig, staffConfig,
} from '../p03/fixture.js';
import {
  P04_LAB, P04_ORG_A, P04_P03_LAB_A, P04_P03_LAB_B, P04_P03_LABS, P04_PARTICIPANT, P04_STAFF,
  disposableP04Db, p04Credentials, seedP04Participants, startP04Stack, utcOffset,
} from '../p04/fixture.js';

type Client = ReturnType<typeof manualApi>;
type EvidencePage = Static<typeof EvidencePageSchema>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function clock(start = '2026-12-22T13:00:00.000Z') {
  let next = Date.parse(start);
  return () => new Date(next++).toISOString();
}

function supportRequest() {
  return {
    staff: P04_STAFF.maya,
    finance_staff: P04_STAFF.imani,
    ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
    article_id: ZAMMAD_TICKETS.orgA.articleId,
  };
}

async function storedClaim(pool: Pool, chainId: string) {
  const { rows: [row] } = await pool.query<{ claim: unknown; recorded_at: Date }>(
    `SELECT claim, recorded_at FROM p06_job_chain_claims
     WHERE lab_id=$1 AND chain_id=$2`, ['copperline', chainId]);
  assert.ok(row);
  return { claim: row.claim, recorded_at: row.recorded_at.toISOString() };
}

test('P06 read-only source-backed job chain: request, authenticated job, approval/change and pending obligation', async (t) => {
  await disposableP04Db(async (pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual(
      (await pool.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version'))
        .rows.map((row) => row.version),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23, 24, 25],
    );
    await pool.query(`
      INSERT INTO labs VALUES ('copperline'), ('other-lab');
      INSERT INTO memberships VALUES
        ('copperline','analyst','operator'), ('copperline','viewer','viewer'),
        ('copperline','admin','owner'), ('other-lab','outsider','operator');
      INSERT INTO connector_scopes VALUES
        ('copperline','stub','org-a','billing'), ('copperline','stub','org-b','billing'),
        ('other-lab','stub','org-a','billing');
    `);

    const store = new Store(pool);
    const clients: Client[] = [];
    let chains!: JobChains;
    const open = (actor: Parameters<typeof manualApi>[1], withChains = true) => {
      const client = manualApi(store, actor, undefined, undefined, withChains ? chains : undefined);
      clients.push(client);
      return client;
    };

    const stack = await startP04Stack(pool);
    try {
      await seedP04Participants(stack.coordinator);
      const disputeObservation = await store.ingest(connector, {
        ...invoice('org-a', 120000),
        native_id: 'ticket-101',
        subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-DUP-0001' },
        facts: { invoice_number: 'PI-DUP-0001', amount_minor: 120000, currency: 'USD' },
      });

      // An older job for the exact same invoice PI-DUP-0001 under an earlier handoff request.
      // It held the same invoice pair and was later released, so only its request link differs.
      const olderHandoff = await stack.p03A.handoff({
        v: '1.0', request_id: 'p06-older-handoff', ...supportRequest(),
      });
      const olderHold = await stack.p03A.review({
        v: '1.0', review_id: olderHandoff.review_id, staff: P04_STAFF.imani,
        decision: {
          outcome: 'duplicate', hold_name: 'PI-DUP-0001', keep_name: 'PI-VALID-0001',
          supplier_doc_refs: ['SUP-8841', 'SUP-8842'],
          reason: 'Earlier request approved a hold on the same invoice pair.',
        },
      });
      assert.equal(olderHold.status, 'hold_applied');
      const olderReview = await stack.p03A.release({
        v: '1.0', review_id: olderHandoff.review_id, staff: P04_STAFF.imani,
      });
      assert.equal(olderReview.status, 'released');
      assert.equal(olderReview.review_id, olderHold.review_id);
      assert.equal(olderReview.handoff_request_id, 'p06-older-handoff');
      assert.ok(olderReview.invoices.some((entry) => entry.name === 'PI-DUP-0001'));
      assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.on_hold, 0);
      assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.workflow_state, 'Pending Hold Review');

      // The current request is handed off to a new authenticated review job on the same invoice.
      const currentHandoff = await stack.p03A.handoff({
        v: '1.0', request_id: 'p06-current-handoff', ...supportRequest(),
      });
      assert.equal(currentHandoff.status, 'handed_off');
      assert.notEqual(currentHandoff.review_id, olderReview.review_id);
      const currentReviewId = currentHandoff.review_id;

      // This fixture knows both the originating immutable evidence ref and the scoped
      // handoff request that belongs to it, so it supplies the narrow trusted binding.
      const evidenceHandoffs = [{
        aresLabId: 'copperline',
        evidenceRef: disputeObservation.ref,
        p03LabId: P04_P03_LAB_A,
        handoffRequestId: 'p06-current-handoff',
      }];
      assert.equal(currentHandoff.lab_id, evidenceHandoffs[0].p03LabId);
      assert.equal(currentHandoff.handoff_request_id, evidenceHandoffs[0].handoffRequestId);
      chains = new JobChains({
        pool, aresLabId: 'copperline', labId: P04_LAB, p03LabIdsByOrg: P04_P03_LABS,
        evidenceHandoffs, now: clock(),
      });
      const api = open(operator);
      const reader = open(viewer);
      const outsider = open({ labId: 'other-lab', principalId: 'outsider' });
      const noMember = open({ labId: 'copperline', principalId: 'outsider' });
      const noChainApi = open(operator, false);

      const openedCase = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'job-chain-open-case', evidence_ref: disputeObservation.ref },
      }, 201);
      const caseId = openedCase.case_id;
      const caseRead = await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200);
      assert.deepEqual(caseRead.case, openedCase);
      assert.deepEqual(caseRead.changes.map((entry) => entry.revision), [0]);
      assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${disputeObservation.ref}`, 200),
        disputeObservation);

      const expectedJob = (status: JobChainJobView['status']): JobChainJobView => ({
        p03_lab_id: P04_P03_LAB_A, review_id: currentReviewId,
        handoff_request_id: 'p06-current-handoff', status,
        site_id: P04_ORG_A, finance_staff: P04_STAFF.imani,
      });

      const currentClaimInput = {
        v: '1.0' as const, request_id: 'job-chain-current', from_case_id: caseId,
        p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
        review_id: currentReviewId,
        p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold' as const,
      };
      let currentClaim!: JobChainClaim;
      let olderClaim!: JobChainClaim;
      let missingJobClaim!: JobChainClaim;
      let currentCommitment!: CommitmentRecord;

      await t.test('local provenance intake validates, replays and keeps viewer/tenant boundaries', async () => {
        currentClaim = await chains.recordClaim(operator, currentClaimInput);
        assert.ok(Value.Check(JobChainClaim, currentClaim));
        assert.match(currentClaim.chain_id, /^chain-[0-9a-f-]{36}$/);
        assert.equal(currentClaim.recorded_by, 'analyst');
        assert.equal(currentClaim.recorded_at, '2026-12-22T13:00:00.000Z');
        assert.deepEqual(await chains.recordClaim(operator, currentClaimInput), currentClaim);
        await assert.rejects(
          chains.recordClaim(operator, { ...currentClaimInput, obligation_kind: 'ticket_reply' }),
          { status: 409, code: 'request_conflict' },
        );
        await assert.rejects(chains.recordClaim(viewer, currentClaimInput),
          { status: 403, code: 'membership_required' });
        await assert.rejects(
          chains.recordClaim({ labId: 'copperline', principalId: 'outsider' }, currentClaimInput),
          { status: 403, code: 'membership_required' },
        );
        await assert.rejects(
          chains.recordClaim({ labId: 'other-lab', principalId: 'outsider' }, currentClaimInput),
          { status: 404, code: 'case_not_found' },
        );
        await assert.rejects(
          chains.recordClaim(operator, { ...currentClaimInput, request_id: 'job-chain-extra', extra: true }),
          { status: 422, code: 'invalid_job_chain_claim' },
        );
        await assert.rejects(
          chains.recordClaim(operator, {
            ...currentClaimInput, request_id: 'job-chain-bad-review', review_id: 'review-not-uuid',
          }),
          { status: 422, code: 'invalid_job_chain_claim' },
        );
        await assert.rejects(
          chains.recordClaim(operator, {
            ...currentClaimInput, request_id: 'job-chain-missing-case',
            from_case_id: 'case-not-in-lab',
          }),
          { status: 404, code: 'case_not_found' },
        );

        // Claim names the older review job under the current request: it lacks that request link.
        olderClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-older-job', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
          review_id: olderReview.review_id,
          p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });
        assert.ok(Value.Check(JobChainClaim, olderClaim));
        // Claim names a review job record that has not arrived yet for the bound request.
        missingJobClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-missing-job', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
          review_id: '00000000-0000-4000-8000-000000000000',
          p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });
        assert.ok(Value.Check(JobChainClaim, missingJobClaim));
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_job_chain_claims WHERE lab_id=$1', ['copperline'],
        )).rows[0].n, 3);
        await assert.rejects(pool.query(
          `UPDATE p06_job_chain_claims SET claim='{}'::jsonb WHERE lab_id=$1 AND chain_id=$2`,
          ['copperline', currentClaim.chain_id]), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p06_job_chain_claims WHERE lab_id=$1 AND chain_id=$2',
          ['copperline', currentClaim.chain_id]), /immutable/);
      });

      await t.test('the current request stays unresolved until the approval, then the pending obligation, arrives', async () => {
        const storedBefore = await storedClaim(pool, currentClaim.chain_id);
        const pendingView = await call<JobChainsRead>(
          reader, `/api/v1/cases/${caseId}/job-chain`, 200);
        assert.ok(Value.Check(JobChainsRead, pendingView));
        assert.equal(pendingView.case_id, caseId);
        const pending = pendingView.chains.find((entry) => entry.chain_id === currentClaim.chain_id);
        assert.ok(pending);
        assert.equal(pending.state, 'unresolved');
        assert.equal(pending.reason, 'approval_record_missing');
        assert.equal(pending.from_case_id, caseId);
        assert.equal(pending.p03_lab_id, P04_P03_LAB_A);
        assert.equal(pending.handoff_request_id, 'p06-current-handoff');
        assert.equal(pending.review_id, currentReviewId);
        assert.equal(pending.p04_lab_id, P04_LAB);
        assert.equal(pending.obligation_kind, 'invoice_hold');
        assert.deepEqual(pending.request, currentHandoff.support);
        assert.deepEqual(pending.job, expectedJob('handed_off'));
        assert.equal(pending.approval, null);
        assert.equal(pending.change, null);
        assert.equal(pending.obligation, null);
        assert.equal(pending.recorded_by, 'analyst');
        assert.equal(pending.recorded_at, '2026-12-22T13:00:00.000Z');

        const review = await stack.p03A.review({
          v: '1.0', review_id: currentReviewId, staff: P04_STAFF.imani,
          decision: {
            outcome: 'duplicate', hold_name: 'PI-DUP-0001', keep_name: 'PI-VALID-0001',
            supplier_doc_refs: ['SUP-8841', 'SUP-8842'],
            reason: 'Duplicate supplier invoice; hold PI-DUP-0001 and keep PI-VALID-0001.',
          },
        });
        assert.equal(review.status, 'hold_applied');
        const action = review.action;
        const decision = review.decision;
        assert.ok(action);
        assert.ok(decision);
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.workflow_state, 'Approved Hold');
        assert.equal(stack.erpA.docs.get('PI-VALID-0001')?.on_hold, 0);

        const heldView = await call<JobChainsRead>(
          reader, `/api/v1/cases/${caseId}/job-chain`, 200);
        assert.ok(Value.Check(JobChainsRead, heldView));
        const held = heldView.chains.find((entry) => entry.chain_id === currentClaim.chain_id);
        assert.ok(held);
        assert.equal(held.state, 'unresolved');
        assert.equal(held.reason, 'obligation_record_missing');
        assert.deepEqual(held.request, currentHandoff.support);
        assert.deepEqual(held.job, expectedJob('hold_applied'));
        assert.deepEqual(held.approval, decision);
        const heldInvoice = review.invoices.find((entry) => entry.name === 'PI-DUP-0001');
        const peerInvoice = review.invoices.find((entry) => entry.name === 'PI-VALID-0001');
        assert.ok(heldInvoice?.after && peerInvoice?.after);
        const expectedChange: JobChainChangeView = {
          action,
          held: { name: heldInvoice.name, before: heldInvoice.before, after: heldInvoice.after },
          peer: { name: peerInvoice.name, before: peerInvoice.before, after: peerInvoice.after },
        };
        assert.deepEqual(held.change, expectedChange);
        assert.equal(held.change?.held.after.on_hold, true);
        assert.notEqual(held.change?.held.before.modified_at, held.change?.held.after.modified_at);
        assert.equal(held.obligation, null);
        assert.deepEqual(await storedClaim(pool, currentClaim.chain_id), storedBefore);

        const commitment: CommitmentRecord = await stack.coordinator.openCommitment({
          v: '1.0', request_id: 'job-chain-commitment', assignment_id: null,
          owner_participant_id: P04_PARTICIPANT.imani,
          promised_to_participant_id: P04_PARTICIPANT.northbank,
          org_id: P04_ORG_A, review_id: currentReviewId,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: [`review:${currentReviewId}`],
          deadline: utcOffset(2 * 60 * 60 * 1000),
        });
        assert.ok(Value.Check(Commitment, commitment));
        currentCommitment = commitment;
        assert.equal(commitment.status, 'open');
        assert.equal(commitment.review_id, currentReviewId);
        assert.equal(commitment.lab_id, P04_LAB);
        assert.equal(commitment.baseline_result_ref,
          `p03:${currentReviewId}:hold:${action.completed_at}`);

        const establishedView = await call<JobChainsRead>(
          reader, `/api/v1/cases/${caseId}/job-chain`, 200);
        assert.ok(Value.Check(JobChainsRead, establishedView));
        const established = establishedView.chains.find(
          (entry) => entry.chain_id === currentClaim.chain_id);
        assert.ok(established);
        assert.equal(established.state, 'established');
        assert.equal(established.reason, 'source_backed_job_chain');
        assert.deepEqual(established.request, currentHandoff.support);
        assert.deepEqual(established.job, expectedJob('hold_applied'));
        assert.deepEqual(established.approval, decision);
        assert.deepEqual(established.change, expectedChange);
        assert.deepEqual(established.obligation, commitment);
        assert.deepEqual(await storedClaim(pool, currentClaim.chain_id), storedBefore);

        const establishedChains = establishedView.chains.filter(
          (entry) => entry.state === 'established');
        assert.deepEqual(establishedChains.map((entry) => entry.review_id), [currentReviewId]);
        assert.deepEqual(establishedChains.map((entry) => entry.chain_id), [currentClaim.chain_id]);
        assert.equal(JSON.stringify(establishedChains).includes(olderReview.review_id), false);
      });

      await t.test('the older job for the same invoice lacks the current request link and stays unjoined', async () => {
        const view = await call<JobChainsRead>(reader, `/api/v1/cases/${caseId}/job-chain`, 200);
        const older = view.chains.find((entry) => entry.chain_id === olderClaim.chain_id);
        assert.ok(older);
        assert.equal(older.state, 'refused');
        assert.equal(older.reason, 'request_reference_mismatch');
        assert.equal(older.handoff_request_id, 'p06-current-handoff');
        assert.equal(older.review_id, olderReview.review_id);
        assert.equal(older.request, null);
        assert.equal(older.job, null);
        assert.equal(older.approval, null);
        assert.equal(older.change, null);
        assert.equal(older.obligation, null);

        const missing = view.chains.find((entry) => entry.chain_id === missingJobClaim.chain_id);
        assert.ok(missing);
        assert.equal(missing.state, 'unresolved');
        assert.equal(missing.reason, 'job_record_missing');
        assert.equal(missing.request, null);
        assert.equal(missing.job, null);
        assert.equal(missing.approval, null);
        assert.equal(missing.change, null);
        assert.equal(missing.obligation, null);

        const { rows: [currentJob] } = await pool.query<{ review_id: string; handoff_request_id: string }>(
          `SELECT review_id::text AS review_id, handoff_request_id FROM p03_reviews
           WHERE lab_id=$1 AND handoff_request_id=$2`, [P04_P03_LAB_A, 'p06-current-handoff']);
        assert.deepEqual(currentJob, {
          review_id: currentReviewId, handoff_request_id: 'p06-current-handoff',
        });
        const { rows: [olderJob] } = await pool.query<{
          handoff_request_id: string; review_id: string; invoice_names: string[];
        }>(`SELECT handoff_request_id, review_id::text AS review_id,
              ARRAY(SELECT jsonb_array_elements(receipt->'invoices')->>'name') AS invoice_names
            FROM p03_reviews WHERE lab_id=$1 AND review_id=$2`,
        [P04_P03_LAB_A, olderReview.review_id]);
        assert.ok(olderJob);
        assert.equal(olderJob.handoff_request_id, 'p06-older-handoff');
        assert.ok(olderJob.invoice_names.includes('PI-DUP-0001'));
        assert.notEqual(olderJob.handoff_request_id, 'p06-current-handoff');
        const { rows: commitments } = await pool.query<{ review_id: string }>(
          `SELECT record->>'review_id' AS review_id FROM p04_commitments WHERE lab_id=$1`, [P04_LAB]);
        assert.deepEqual([...new Set(commitments.map((entry) => entry.review_id))], [currentReviewId]);
      });

      await t.test('read-only view checks membership, leaves records unchanged and survives returning to case evidence', async () => {
        const recorder = { labId: 'copperline', principalId: 'chain-recorder' };
        await pool.query(
          "INSERT INTO memberships (lab_id, principal_id, role) VALUES ($1,$2,'operator')",
          [recorder.labId, recorder.principalId],
        );
        const recorderInput = {
          v: '1.0', request_id: 'job-chain-recorder-missing', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
          review_id: '11111111-1111-4111-8111-111111111111',
          p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        };
        const recorderClaim = await chains.recordClaim(recorder, recorderInput);
        await pool.query('DELETE FROM memberships WHERE lab_id=$1 AND principal_id=$2',
          [recorder.labId, recorder.principalId]);
        await assert.rejects(chains.recordClaim(recorder, recorderInput),
          { status: 403, code: 'membership_required' });

        const snapshot = async () => ({
          cases: (await pool.query(`SELECT case_id::text AS case_id, revision, status, owner,
            evidence_ref::text AS evidence_ref FROM cases WHERE lab_id=$1 ORDER BY case_id`,
          ['copperline'])).rows,
          changes: (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', ['copperline'])).rows[0].n,
          observations: (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1', ['copperline'])).rows[0].n,
          claims: (await pool.query(`SELECT chain_id, request_id, recorded_by, claim, recorded_at
            FROM p06_job_chain_claims WHERE lab_id=$1 ORDER BY chain_id`, ['copperline'])).rows,
          p03: (await pool.query(`SELECT review_id::text AS review_id, handoff_request_id, status,
            revision FROM p03_reviews ORDER BY lab_id, review_id`)).rows,
          p04: (await pool.query(`SELECT commitment_id::text AS commitment_id, status, revision
            FROM p04_commitments WHERE lab_id=$1 ORDER BY commitment_id`, [P04_LAB])).rows,
        });
        const before = await snapshot();
        for (const client of [api, reader]) {
          const view = await call<JobChainsRead>(client, `/api/v1/cases/${caseId}/job-chain`, 200);
          assert.ok(Value.Check(JobChainsRead, view));
          assert.equal(view.chains.length, 4);
          const recorded = view.chains.find((entry) => entry.chain_id === recorderClaim.chain_id);
          assert.ok(recorded);
          assert.equal(recorded.recorded_by, 'chain-recorder');
          assert.equal(recorded.state, 'unresolved');
          assert.equal(recorded.reason, 'job_record_missing');
        }
        assert.equal((await noMember.inject(`/api/v1/cases/${caseId}/job-chain`)).statusCode, 403);
        assert.equal((await outsider.inject(`/api/v1/cases/${caseId}/job-chain`)).statusCode, 404);
        assert.equal((await reader.inject('/api/v1/cases/case-unseen/job-chain')).statusCode, 404);
        assert.equal((await reader.inject(
          '/api/v1/cases/00000000-0000-0000-0000-000000000000/job-chain')).statusCode, 404);
        const unavailable = await noChainApi.inject(`/api/v1/cases/${caseId}/job-chain`);
        assert.equal(unavailable.statusCode, 503, unavailable.body);
        assert.deepEqual(unavailable.json(), { error: 'job_chain_unavailable' });
        assert.deepEqual(await call<CaseRead>(noChainApi, `/api/v1/cases/${caseId}`, 200), caseRead);
        for (const method of ['POST', 'PUT', 'DELETE'] as const) {
          const reply = await api.inject({
            method, url: `/api/v1/cases/${caseId}/job-chain`, payload: {},
          });
          assert.equal(reply.statusCode, 404, reply.body);
        }

        const after = await snapshot();
        assert.deepEqual(after, before);
        assert.equal(after.changes, 1);
        assert.equal(after.observations, 1);
        assert.equal(after.claims.length, 4);
        assert.equal(after.p03.length, 2);
        assert.equal(after.p04.length, 1);

        const returnedCase = await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200);
        assert.deepEqual(returnedCase, caseRead);
        assert.deepEqual(await call<Observation>(
          reader, `/api/v1/observations/${disputeObservation.ref}`, 200), disputeObservation);
        const evidence = await call<EvidencePage>(
          reader, '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=PI-DUP-0001', 200);
        assert.ok(Value.Check(EvidencePageSchema, evidence));
        assert.deepEqual(evidence.observations, [disputeObservation]);
      });

      await t.test('a same-lab operator attaching a populated foreign source lab sees no source fields', async () => {
        const FOREIGN_P03_LAB = 'lab-p06-foreign-p03';
        const FOREIGN_P04_LAB = 'lab-p06-foreign-p04';
        const foreignConfig = baseConfig({
          labId: FOREIGN_P03_LAB,
          zammadBaseUrl: stack.zammad.baseUrl, zammadOrgId: ZAMMAD_ORGS.orgA,
          erpBaseUrl: stack.erpA.baseUrl, siteId: P04_ORG_A, company: 'Northbank Studio',
          timeZone: 'America/New_York',
          staff: [
            staffConfig({
              staff: P04_STAFF.maya, role: 'support',
              zammad_user_id: ZAMMAD_USERS.supportA.id, zammad_login: ZAMMAD_USERS.supportA.login,
            }),
            staffConfig({
              staff: P04_STAFF.imani, role: 'finance',
              erp_account: { site_id: P04_ORG_A, erp_user_id: 'fixture-finance' },
            }),
            staffConfig({
              staff: P04_STAFF.finch, role: 'billing',
              erp_account: { site_id: P04_ORG_A, erp_user_id: 'fixture-billing-reader' },
            }),
          ],
        });
        const foreignP03 = new P03Coordinator({
          config: foreignConfig, pool, credentials: p04Credentials('a'),
        });
        const foreignP04 = new P04Coordinator({
          pool, labId: FOREIGN_P04_LAB, reader: stack.reader,
          p03LabIdsByOrg: { [P04_ORG_A]: FOREIGN_P03_LAB },
        });
        await seedP04Participants(foreignP04);

        const foreignHandoff = await foreignP03.handoff({
          v: '1.0', request_id: 'p06-foreign-handoff', ...supportRequest(),
        });
        const foreignReview = await foreignP03.review({
          v: '1.0', review_id: foreignHandoff.review_id, staff: P04_STAFF.imani,
          decision: {
            outcome: 'duplicate', hold_name: 'PI-DUP-0002', keep_name: 'PI-VALID-0001',
            supplier_doc_refs: ['SUP-8851', 'SUP-8842'],
            reason: 'Foreign composed lab duplicate hold on PI-DUP-0002.',
          },
        });
        assert.equal(foreignReview.status, 'hold_applied');
        const foreignCommitment = await foreignP04.openCommitment({
          v: '1.0', request_id: 'p06-foreign-commitment', assignment_id: null,
          owner_participant_id: P04_PARTICIPANT.imani,
          promised_to_participant_id: P04_PARTICIPANT.northbank,
          org_id: P04_ORG_A, review_id: foreignHandoff.review_id,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0002', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: [`review:${foreignHandoff.review_id}`],
          deadline: utcOffset(2 * 60 * 60 * 1000),
        });
        assert.ok(Value.Check(Commitment, foreignCommitment));
        assert.equal(foreignCommitment.status, 'open');
        assert.equal(foreignCommitment.lab_id, FOREIGN_P04_LAB);
        const populated = await pool.query<{ reviews: number; commitments: number }>(`
          SELECT
            (SELECT count(*)::int FROM p03_reviews WHERE lab_id=$1) AS reviews,
            (SELECT count(*)::int FROM p04_commitments WHERE lab_id=$2) AS commitments`,
        [FOREIGN_P03_LAB, FOREIGN_P04_LAB]);
        assert.deepEqual(populated.rows[0], { reviews: 1, commitments: 1 });

        // The legitimate local operator records claims naming the populated foreign labs.
        const foreignPairClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-foreign-pair', from_case_id: caseId,
          p03_lab_id: FOREIGN_P03_LAB, handoff_request_id: 'p06-foreign-handoff',
          review_id: foreignHandoff.review_id,
          p04_lab_id: FOREIGN_P04_LAB, obligation_kind: 'invoice_hold',
        });
        const foreignP04Claim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-foreign-p04', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
          review_id: currentReviewId, p04_lab_id: FOREIGN_P04_LAB, obligation_kind: 'invoice_hold',
        });
        const foreignP03Claim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-foreign-p03', from_case_id: caseId,
          p03_lab_id: FOREIGN_P03_LAB, handoff_request_id: 'p06-foreign-handoff',
          review_id: foreignHandoff.review_id, p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });
        const misplacedReviewClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-foreign-review-local-lab', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
          review_id: foreignHandoff.review_id, p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });
        // P04_P03_LAB_B is a configured composed lab, but only for org-b, not this org-a case.
        const wrongOrgClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-other-org-lab', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_B, handoff_request_id: 'p06-current-handoff',
          review_id: currentReviewId, p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });

        const forbidden = [
          'PI-DUP-0002', 'SUP-8851', 'Foreign composed lab duplicate hold',
          foreignCommitment.commitment_id, '91001',
        ];
        for (const client of [api, reader]) {
          const view = await call<JobChainsRead>(client, `/api/v1/cases/${caseId}/job-chain`, 200);
          assert.ok(Value.Check(JobChainsRead, view));
          for (const claim of [foreignPairClaim, foreignP04Claim, foreignP03Claim, wrongOrgClaim]) {
            const entry = view.chains.find((item) => item.chain_id === claim.chain_id);
            assert.ok(entry);
            assert.equal(entry.state, 'refused');
            assert.equal(entry.reason, 'source_scope_mismatch');
            assert.equal(entry.request, null);
            assert.equal(entry.job, null);
            assert.equal(entry.approval, null);
            assert.equal(entry.change, null);
            assert.equal(entry.obligation, null);
            const serialized = JSON.stringify(entry);
            for (const value of forbidden) assert.equal(serialized.includes(value), false, value);
          }
          const misplaced = view.chains.find(
            (item) => item.chain_id === misplacedReviewClaim.chain_id);
          assert.ok(misplaced);
          assert.equal(misplaced.state, 'unresolved');
          assert.equal(misplaced.reason, 'job_record_missing');
          assert.equal(misplaced.request, null);
          assert.equal(misplaced.job, null);
          assert.equal(misplaced.approval, null);
          assert.equal(misplaced.change, null);
          assert.equal(misplaced.obligation, null);
          const current = view.chains.find((item) => item.chain_id === currentClaim.chain_id);
          assert.ok(current);
          assert.equal(current.state, 'established');
          assert.equal(current.obligation?.commitment_id, currentCommitment.commitment_id);
        }
      });

      await t.test('a valid same-scope chain on an unrelated case without a trusted binding stays unresolved and reveals no source fields', async () => {
        const unrelatedObservation = await store.ingest(connector, {
          ...invoice('org-a', 130000),
          native_id: 'ticket-unrelated-102',
          subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-OTHER-0002' },
          facts: { invoice_number: 'PI-DUP-0001', amount_minor: 130000, currency: 'USD' },
        });
        const unrelatedCase = await call<CaseSnapshot>(api, {
          method: 'POST', url: '/api/v1/cases',
          payload: {
            v: '1.0', request_id: 'job-chain-open-unrelated', evidence_ref: unrelatedObservation.ref,
          },
        }, 201);
        assert.deepEqual(unrelatedCase.scope, {
          org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-OTHER-0002',
        });
        const unrelatedClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-unrelated-case', from_case_id: unrelatedCase.case_id,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
          review_id: currentReviewId, p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });

        const forbidden = [
          'PI-DUP-0001', 'PI-VALID-0001', 'SUP-8841', '91001', 'Duplicate supplier invoice',
          'p03:', currentCommitment.commitment_id,
          ...(currentCommitment.baseline_result_ref ? [currentCommitment.baseline_result_ref] : []),
        ];
        for (const client of [api, reader]) {
          const view = await call<JobChainsRead>(
            client, `/api/v1/cases/${unrelatedCase.case_id}/job-chain`, 200);
          assert.ok(Value.Check(JobChainsRead, view));
          assert.deepEqual(view.chains.map((entry) => entry.chain_id), [unrelatedClaim.chain_id]);
          const entry = view.chains[0];
          assert.equal(entry.state, 'unresolved');
          assert.equal(entry.reason, 'handoff_binding_missing');
          assert.equal(entry.request, null);
          assert.equal(entry.job, null);
          assert.equal(entry.approval, null);
          assert.equal(entry.change, null);
          assert.equal(entry.obligation, null);
          const serialized = JSON.stringify(entry);
          for (const value of forbidden) assert.equal(serialized.includes(value), false, value);
        }

        const original = await call<JobChainsRead>(reader, `/api/v1/cases/${caseId}/job-chain`, 200);
        const established = original.chains.find((entry) => entry.chain_id === currentClaim.chain_id);
        assert.ok(established);
        assert.equal(established.state, 'established');
        assert.equal(established.obligation?.commitment_id, currentCommitment.commitment_id);
        const unrelatedRead = await call<CaseRead>(
          reader, `/api/v1/cases/${unrelatedCase.case_id}`, 200);
        assert.deepEqual(unrelatedRead.case, unrelatedCase);
        assert.equal(unrelatedRead.changes.length, 1);
        assert.deepEqual(await call<Observation>(
          reader, `/api/v1/observations/${unrelatedObservation.ref}`, 200), unrelatedObservation);
        const evidence = await call<EvidencePage>(
          reader, '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=PI-DUP-0001', 200);
        assert.deepEqual(evidence.observations, [disputeObservation]);
      });

      await t.test('a different valid request for the exact same native invoice cannot appear through the claim', async () => {
        // A second, still-unapproved support ticket/request for the same org-a native invoice.
        stack.zammad.tickets.set(102, {
          id: 102, number: '91002', organization_id: ZAMMAD_ORGS.orgA,
          created_by_id: ZAMMAD_USERS.customerA.id,
          updated_by_id: ZAMMAD_USERS.customerA.id,
          created_at: '2026-12-20T09:59:00.000Z',
          updated_at: '2026-12-20T10:00:00.000Z',
        });
        stack.zammad.articles.set(1002, {
          id: 1002, ticket_id: 102, created_by_id: ZAMMAD_USERS.customerA.id,
          updated_by_id: ZAMMAD_USERS.customerA.id, origin_by_id: null,
          sender: 'Customer', type: 'email',
          created_at: '2026-12-20T10:00:00.000Z',
          updated_at: '2026-12-20T10:00:00.000Z',
          body: 'Second support request for the same invoice.',
          internal: false,
        });
        const alternateHandoff = await stack.p03A.handoff({
          v: '1.0', request_id: 'p06-other-handoff', ...supportRequest(),
          ticket_id: 102, article_id: 1002,
        });
        assert.equal(alternateHandoff.status, 'handed_off');
        assert.equal(alternateHandoff.handoff_request_id, 'p06-other-handoff');
        assert.equal(alternateHandoff.site_id, P04_ORG_A);
        assert.equal(alternateHandoff.support.ticket_id, 102);
        assert.equal(alternateHandoff.support.ticket_number, '91002');
        assert.notEqual(alternateHandoff.review_id, currentReviewId);
        const alternateClaim = await chains.recordClaim(operator, {
          v: '1.0', request_id: 'job-chain-other-request', from_case_id: caseId,
          p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-other-handoff',
          review_id: alternateHandoff.review_id, p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
        });

        const forbidden = [
          '91002', 'fixture-support', 'fixture-idp', 'maya-brooks', 'imani-reed',
        ];
        for (const client of [api, reader]) {
          const view = await call<JobChainsRead>(client, `/api/v1/cases/${caseId}/job-chain`, 200);
          assert.ok(Value.Check(JobChainsRead, view));
          const entry = view.chains.find((item) => item.chain_id === alternateClaim.chain_id);
          assert.ok(entry);
          assert.equal(entry.state, 'refused');
          assert.equal(entry.reason, 'request_reference_mismatch');
          assert.equal(entry.request, null);
          assert.equal(entry.job, null);
          assert.equal(entry.approval, null);
          assert.equal(entry.change, null);
          assert.equal(entry.obligation, null);
          const serialized = JSON.stringify(entry);
          for (const value of forbidden) assert.equal(serialized.includes(value), false, value);
          const current = view.chains.find((item) => item.chain_id === currentClaim.chain_id);
          assert.ok(current);
          assert.equal(current.state, 'established');
          assert.equal(current.handoff_request_id, 'p06-current-handoff');
          assert.equal(current.obligation?.commitment_id, currentCommitment.commitment_id);
        }
        const { rows: [alternateRow] } = await pool.query<{ status: string }>(
          `SELECT status FROM p03_reviews WHERE lab_id=$1 AND handoff_request_id=$2`,
          [P04_P03_LAB_A, 'p06-other-handoff']);
        assert.deepEqual(alternateRow, { status: 'handed_off' });
      });

      await t.test('a second ARES lab with its own matching local case cannot use the bound source labs', async () => {
        const secondAresActor = { labId: 'other-lab', principalId: 'outsider' };
        const secondAresObservation = await store.ingest(
          { labId: 'other-lab', connectorId: 'stub' },
          {
            ...invoice('org-a', 140000),
            native_id: 'ticket-second-ares',
            subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-DUP-0001' },
            facts: { invoice_number: 'PI-DUP-0001', amount_minor: 140000, currency: 'USD' },
          },
        );
        const secondAresCase = await call<CaseSnapshot>(outsider, {
          method: 'POST', url: '/api/v1/cases',
          payload: {
            v: '1.0', request_id: 'job-chain-open-second-ares',
            evidence_ref: secondAresObservation.ref,
          },
        }, 201);
        assert.deepEqual(secondAresCase.scope, {
          org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-DUP-0001',
        });
        const secondAresRead = await call<CaseRead>(
          outsider, `/api/v1/cases/${secondAresCase.case_id}`, 200);
        assert.deepEqual(secondAresRead.case, secondAresCase);
        assert.equal(secondAresRead.changes.length, 1);

        const denied = await outsider.inject(
          `/api/v1/cases/${secondAresCase.case_id}/job-chain`);
        assert.equal(denied.statusCode, 404);
        assert.deepEqual(denied.json(), { error: 'case_not_found' });
        for (const value of [
          'PI-DUP-0001', 'PI-VALID-0001', 'SUP-8841', '91001', 'fixture-support',
          currentReviewId, currentCommitment.commitment_id,
        ]) {
          assert.equal(denied.body.includes(value), false, value);
        }
        await assert.rejects(
          chains.chainsForCase(secondAresActor, secondAresCase.case_id),
          { status: 404, code: 'case_not_found' },
        );
        await assert.rejects(
          chains.recordClaim(secondAresActor, {
            v: '1.0', request_id: 'job-chain-second-ares', from_case_id: secondAresCase.case_id,
            p03_lab_id: P04_P03_LAB_A, handoff_request_id: 'p06-current-handoff',
            review_id: currentReviewId, p04_lab_id: P04_LAB, obligation_kind: 'invoice_hold',
          }),
          { status: 404, code: 'case_not_found' },
        );
        await assert.rejects(
          chains.chainsForCase(operator, secondAresCase.case_id),
          { status: 404, code: 'case_not_found' },
        );
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_job_chain_claims WHERE lab_id=$1', ['other-lab'],
        )).rows[0].n, 0);
        const original = await call<JobChainsRead>(
          reader, `/api/v1/cases/${caseId}/job-chain`, 200);
        const established = original.chains.find((entry) => entry.chain_id === currentClaim.chain_id);
        assert.ok(established);
        assert.equal(established.state, 'established');
      });
    } finally {
      await stack.close();
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
