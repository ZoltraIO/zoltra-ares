import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  Assignment, Commitment, Message, Participant,
  type AssignmentInput, type CommitmentInput, type MessageInput,
} from '../../packages/contracts/p04.js';
import type { FinanceDecision } from '../../packages/contracts/p03.js';
import { P03Coordinator } from '../../packages/p03/coordinator.js';
import { P03Error } from '../../packages/p03/errors.js';
import { P04Coordinator } from '../../packages/p04/coordinator.js';
import { P04Error } from '../../packages/p04/errors.js';
import { createP04NativeReader } from '../../packages/p04/native-reader.js';
import {
  ERP_TOKENS, ZAMMAD_ORGS, ZAMMAD_TICKETS, ZAMMAD_TOKENS, ZAMMAD_USERS,
} from '../p03/fixture.js';
import {
  P04_LAB, P04_ORG_A, P04_ORG_B, P04_P03_LAB_A, P04_P03_LABS,
  P04_PARTICIPANT as P, P04_STAFF,
  p04Credentials, disposableP04Db, p04Counts, participantInputs,
  resetP04, seedP04Participants, startP04Stack, utcOffset, type P04Stack,
} from './fixture.js';

function validAssignment(record: Assignment): void {
  assert.ok(Value.Check(Assignment, record), 'assignment must satisfy the closed contract');
}

function validCommitment(record: Commitment): void {
  assert.ok(Value.Check(Commitment, record), 'commitment must satisfy the closed contract');
}

async function rejectsWith(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof P04Error || error instanceof P03Error,
      `expected P04Error or P03Error, got ${String(error)}`);
    assert.equal((error as P04Error | P03Error).status, status);
    assert.equal((error as P04Error | P03Error).code, code);
    return true;
  });
}

function duplicateDecision(): FinanceDecision {
  return {
    outcome: 'duplicate', hold_name: 'PI-DUP-0001', keep_name: 'PI-VALID-0001',
    supplier_doc_refs: ['doc://fixture/supplier-8841', 'doc://fixture/supplier-8842'],
    reason: 'Supplier documents match the same bill across two open invoices.',
  };
}

function requestInput(overrides: Partial<AssignmentInput> = {}): AssignmentInput {
  return {
    v: '1.0', request_id: 'req-intake-1', kind: 'customer_request',
    owner_participant_id: P.maya, created_by_participant_id: null,
    org_id: P04_ORG_A,
    ticket: {
      zammad_instance_id: 'fixture-zammad',
      organization_id: ZAMMAD_ORGS.orgA,
      ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
      article_id: ZAMMAD_TICKETS.orgA.articleId,
    },
    question: 'Northbank Studio flagged two similar supplier invoices; review and reply in the ticket.',
    evidence_refs: ['ticket:91001', 'article:1001'],
    deadline: utcOffset(2 * 60 * 60 * 1000),
    ...overrides,
  };
}

function supportHandoff(stack: P04Stack, requestId: string) {
  return stack.p03A.handoff({
    v: '1.0', request_id: requestId, staff: P04_STAFF.maya, finance_staff: P04_STAFF.imani,
    ticket_id: ZAMMAD_TICKETS.orgA.ticketId, article_id: ZAMMAD_TICKETS.orgA.articleId,
  });
}

test('isolated P04 employee journey on existing loopback fixtures', async (t) => {
  await disposableP04Db(async (pool: Pool) => {
    await t.test('five distinct participants register once with role limits and private homes', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        const participants = await seedP04Participants(stack.coordinator);
        assert.equal(participants.length, 5);
        assert.deepEqual(participants.map((entry) => entry.participant_id), [
          P.maya, P.imani, P.finch, P.northbank, P.cinder,
        ]);
        for (const participant of participants) {
          assert.ok(Value.Check(Participant, participant));
        }
        const byId = new Map(participants.map((entry) => [entry.participant_id, entry]));
        const maya = byId.get(P.maya);
        const imani = byId.get(P.imani);
        const finch = byId.get(P.finch);
        const northbank = byId.get(P.northbank);
        const cinder = byId.get(P.cinder);
        assert.ok(maya && imani && finch && northbank && cinder);
        assert.equal(maya.kind, 'person');
        assert.equal(maya.role, 'support');
        assert.equal(maya.financial_access, 'none');
        assert.equal(maya.org_id, null);
        assert.equal(maya.time_zone, 'America/Detroit');
        assert.equal(imani.role, 'finance_lead');
        assert.equal(imani.financial_access, 'hold_and_release');
        assert.equal(finch.kind, 'non_human_worker');
        assert.equal(finch.role, 'billing_worker');
        assert.equal(finch.financial_access, 'read_only');
        assert.equal(finch.supervisor_participant_id, P.imani);
        assert.equal(northbank.kind, 'customer_agent');
        assert.equal(northbank.org_id, P04_ORG_A);
        assert.equal(cinder.org_id, P04_ORG_B);
        assert.equal(new Set(participants.map((entry) => entry.work_home_ref)).size, 5);
        assert.equal(new Set(participants.map((entry) => entry.participant_id)).size, 5);

        const again = await stack.coordinator.registerParticipant(participantInputs()[0]);
        assert.deepEqual(again, maya);
        const seededAgain = await seedP04Participants(stack.coordinator);
        assert.deepEqual(seededAgain.map((entry) => entry.registered_at),
          participants.map((entry) => entry.registered_at));
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 0, messages: 0, commitments: 0, steps: 0,
        });

        await rejectsWith(stack.coordinator.registerParticipant({
          ...participantInputs()[0], display_name: 'Another Maya',
        }), 409, 'participant_conflict');
        await rejectsWith(stack.coordinator.registerParticipant({
          ...participantInputs()[3], participant_id: 'northbank-2', work_home_ref: 'home-maya-brooks',
        }), 409, 'home_ref_conflict');
        await rejectsWith(stack.coordinator.registerParticipant({
          ...participantInputs()[2], participant_id: 'finch-2', work_home_ref: 'home-finch-2',
          supervisor_participant_id: P.maya,
        }), 422, 'invalid_supervisor');
        await rejectsWith(stack.coordinator.registerParticipant({
          ...participantInputs()[0], time_zone: 'Not/AZone',
        }), 422, 'invalid_time_zone');
        await rejectsWith(stack.coordinator.registerParticipant({
          ...participantInputs()[1], financial_access: 'read_only',
        }), 422, 'invalid_participant');

        assert.equal((await stack.coordinator.participants(P.maya)).length, 5);
        assert.equal((await stack.coordinator.participant(P.cinder, P.cinder)).org_id, P04_ORG_B);
        await rejectsWith(stack.coordinator.participant(P.cinder, P.northbank), 403, 'employee_required');
        await rejectsWith(stack.coordinator.participants(P.cinder), 403, 'employee_required');
        await rejectsWith(stack.coordinator.assign(requestInput({
          request_id: 'req-customer-owner', owner_participant_id: P.northbank,
        })), 403, 'employee_required');
        await rejectsWith(stack.coordinator.message({
          v: '1.0', request_id: 'req-customer-message',
          from_participant_id: P.northbank, to_participant_id: P.maya, body: 'hello',
        }), 403, 'employee_required');
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 0, messages: 0, commitments: 0, steps: 0,
        });
        st.diagnostic('5 distinct participants; idempotent seed; role/home/supervisor limits enforced; boundaries unchanged');
      } finally {
        await stack.close();
      }
    });

    await t.test('Support request becomes one attributable handoff, verified hold and reply; chat is not work; cross-org stays isolated', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        await seedP04Participants(stack.coordinator);
        const assignmentInput = requestInput();
        const assignment = await stack.coordinator.assign(assignmentInput);
        validAssignment(assignment);
        assert.equal(assignment.status, 'pending');
        assert.equal(assignment.owner_participant_id, P.maya);
        assert.equal(assignment.created_by_participant_id, null);
        assert.equal(assignment.kind, 'customer_request');
        assert.equal(assignment.org_id, P04_ORG_A);
        assert.deepEqual(assignment.ticket, assignmentInput.ticket);
        assert.equal(assignment.revision, 1);
        assert.equal(assignment.verified_result_ref, null);
        assert.deepEqual(await stack.coordinator.assign(assignmentInput), assignment);
        await rejectsWith(stack.coordinator.assign({
          ...assignmentInput, question: 'Changed question',
        }), 409, 'request_conflict');
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 1, messages: 0, commitments: 0, steps: 1,
        });

        const chat: MessageInput = {
          v: '1.0', request_id: 'req-chat-1', from_participant_id: P.imani,
          to_participant_id: P.maya,
          body: 'Chat aside: customer mentioned two invoices; this message is not an assignment.',
        };
        const message = await stack.coordinator.message(chat);
        assert.ok(Value.Check(Message, message));
        assert.equal(message.lab_id, P04_LAB);
        assert.deepEqual(await stack.coordinator.message(chat), message);
        await rejectsWith(stack.coordinator.message({
          ...chat, body: 'changed',
        }), 409, 'request_conflict');
        assert.deepEqual(await stack.coordinator.listAssignments(P.maya), [assignment]);
        assert.deepEqual(await stack.coordinator.listCommitments(P.maya), []);
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 1, messages: 1, commitments: 0, steps: 1,
        });

        await rejectsWith(stack.coordinator.accept({
          v: '1.0', request_id: 'req-accept-wrong', assignment_id: assignment.assignment_id,
          actor_participant_id: P.imani,
        }), 403, 'owner_required');
        const acceptInput = {
          v: '1.0' as const, request_id: 'req-accept-1',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
        };
        const accepted = await stack.coordinator.accept(acceptInput);
        validAssignment(accepted);
        assert.equal(accepted.status, 'accepted');
        assert.equal(accepted.revision, 2);
        assert.deepEqual(await stack.coordinator.accept(acceptInput), accepted);
        await rejectsWith(stack.coordinator.accept({
          ...acceptInput, request_id: 'req-accept-2',
        }), 409, 'assignment_already_accepted');

        const handoff = await supportHandoff(stack, 'p04-handoff-1');
        assert.equal(handoff.status, 'handed_off');
        assert.equal(handoff.support.ticket_id, ZAMMAD_TICKETS.orgA.ticketId);
        assert.equal(handoff.support.article_id, ZAMMAD_TICKETS.orgA.articleId);
        assert.equal(handoff.support.article_sender, 'Customer');
        assert.equal(handoff.support.organization_id, ZAMMAD_ORGS.orgA);
        assert.deepEqual(handoff.support.acting_user.staff, P04_STAFF.maya);
        assert.equal(handoff.support.acting_user.zammad_user_id, ZAMMAD_USERS.supportA.id);
        assert.deepEqual(handoff.finance_staff, P04_STAFF.imani);

        const deniedWrite = await fetch(
          `${stack.erpA.baseUrl}/api/method/frappe.model.workflow.apply_workflow`, {
            method: 'POST',
            headers: {
              Authorization: `token ${ERP_TOKENS.billingA}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              doc: JSON.stringify({ doctype: 'Purchase Invoice', name: 'PI-DUP-0001' }),
              action: 'Approve Hold',
            }).toString(),
          },
        );
        assert.equal(deniedWrite.status, 403);
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.on_hold, 0);
        await rejectsWith(stack.p03A.review({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.finch,
          decision: duplicateDecision(),
        }), 403, 'finance_role_required');

        const future = utcOffset(2 * 60 * 60 * 1000);
        const replyCommitInput: CommitmentInput = {
          v: '1.0', request_id: 'req-commit-reply', assignment_id: assignment.assignment_id,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: handoff.review_id,
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
            author_participant_id: P.maya,
          },
          evidence_refs: [`review:${handoff.review_id}`], deadline: future,
        };
        const replyCommit = await stack.coordinator.openCommitment(replyCommitInput);
        validCommitment(replyCommit);
        assert.equal(replyCommit.status, 'open');
        assert.equal(replyCommit.owner_participant_id, P.maya);
        assert.equal(replyCommit.promised_to_participant_id, P.northbank);
        assert.equal(replyCommit.review_id, handoff.review_id);
        assert.equal(replyCommit.baseline_result_ref, null);
        assert.equal(replyCommit.verified_result_ref, null);
        assert.equal(replyCommit.blocker, null);
        assert.deepEqual(await stack.coordinator.openCommitment(replyCommitInput), replyCommit);

        const holdCommitInput: CommitmentInput = {
          v: '1.0', request_id: 'req-commit-hold', assignment_id: assignment.assignment_id,
          owner_participant_id: P.imani, promised_to_participant_id: P.maya,
          org_id: P04_ORG_A, review_id: handoff.review_id,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0001', 'erp:org-a:PI-VALID-0001'], deadline: future,
        };
        const holdCommit = await stack.coordinator.openCommitment(holdCommitInput);
        validCommitment(holdCommit);
        assert.equal(holdCommit.status, 'open');
        assert.equal(holdCommit.owner_participant_id, P.imani);
        assert.equal(holdCommit.baseline_result_ref, null);

        await rejectsWith(stack.coordinator.openCommitment({
          ...replyCommitInput, request_id: 'req-commit-bad-org', org_id: P04_ORG_B,
        }), 422, 'org_mismatch');
        await rejectsWith(stack.coordinator.openCommitment({
          ...holdCommitInput, request_id: 'req-commit-bad-obligation',
          obligation: { kind: 'invoice_hold', held_invoice: 'PI-X', keep_invoice: 'PI-X' },
        }), 422, 'invalid_obligation');

        await rejectsWith(stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-complete-early',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: replyCommit.commitment_id,
        }), 409, 'business_result_unverified');

        const review = await stack.p03A.review({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.imani,
          decision: duplicateDecision(),
        });
        assert.equal(review.status, 'hold_applied');
        assert.equal(review.action?.action, 'Approve Hold');
        assert.equal(review.action?.doc_name, 'PI-DUP-0001');
        assert.equal(review.action?.result, 'applied');
        assert.equal(stack.erpA.applyAttempts, 2); // one denied Billing attempt + one Finance hold
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.workflow_state, 'Approved Hold');
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.on_hold, 1);
        assert.equal(stack.erpA.docs.get('PI-VALID-0001')?.workflow_state, 'Approved');
        assert.equal(stack.erpA.docs.get('PI-VALID-0001')?.on_hold, 0);
        await rejectsWith(stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-complete-pre-reconcile',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: replyCommit.commitment_id,
        }), 409, 'business_result_unverified');

        const reply = await stack.p03A.reply({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.maya,
        });
        assert.equal(reply.status, 'replied');
        assert.equal(reply.reply?.result, 'posted');
        assert.equal(stack.zammad.postAttempts, 1);
        const posted = [...stack.zammad.articles.values()]
          .filter((article) => article.id >= 10000);
        assert.equal(posted.length, 1);
        assert.equal(posted[0].ticket_id, ZAMMAD_TICKETS.orgA.ticketId);
        assert.equal(posted[0].created_by_id, ZAMMAD_USERS.supportA.id);
        assert.equal(posted[0].sender, 'Agent');
        assert.equal(posted[0].type, 'note');
        assert.equal(posted[0].internal, false);
        assert.ok(posted[0].body.includes(handoff.review_id));

        assert.equal((await stack.coordinator.readCommitment(P.maya, replyCommit.commitment_id)).status, 'open');
        assert.equal((await stack.coordinator.readCommitment(P.maya, holdCommit.commitment_id)).status, 'open');
        const reconciled = await stack.coordinator.reconcile();
        assert.equal(reconciled.checked, 2);
        assert.equal(reconciled.changed.length, 2);
        const fulfilledReply = reconciled.changed.find(
          (entry) => entry.commitment_id === replyCommit.commitment_id,
        );
        const fulfilledHold = reconciled.changed.find(
          (entry) => entry.commitment_id === holdCommit.commitment_id,
        );
        assert.ok(fulfilledReply && fulfilledHold);
        validCommitment(fulfilledReply);
        validCommitment(fulfilledHold);
        assert.equal(fulfilledReply.status, 'fulfilled');
        assert.equal(fulfilledReply.blocker, null);
        assert.equal(fulfilledReply.verified_result_ref,
          `p03:${handoff.review_id}:reply:${posted[0].id}`);
        assert.equal(fulfilledReply.verified_at, reconciled.checked_at);
        assert.equal(fulfilledHold.status, 'fulfilled');
        assert.equal(fulfilledHold.verified_result_ref,
          `p03:${handoff.review_id}:hold:${review.action!.completed_at}`);
        assert.equal(fulfilledHold.verified_at, reconciled.checked_at);
        const secondReconcile = await stack.coordinator.reconcile();
        assert.equal(secondReconcile.checked, 0);
        assert.deepEqual(secondReconcile.changed, []);

        const completeInput = {
          v: '1.0' as const, request_id: 'req-complete-1',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: replyCommit.commitment_id,
        };
        await rejectsWith(stack.coordinator.completeAssignment({
          ...completeInput, request_id: 'req-complete-wrong-actor', actor_participant_id: P.imani,
        }), 403, 'owner_required');
        const done = await stack.coordinator.completeAssignment(completeInput);
        validAssignment(done);
        assert.equal(done.status, 'done');
        assert.equal(done.verified_result_ref, fulfilledReply.verified_result_ref);
        assert.equal(done.revision, 3);
        assert.deepEqual(await stack.coordinator.completeAssignment(completeInput), done);
        await rejectsWith(stack.coordinator.completeAssignment({
          ...completeInput, request_id: 'req-complete-2',
        }), 409, 'assignment_done');
        await rejectsWith(stack.coordinator.blockCommitment({
          v: '1.0', request_id: 'req-block-after', commitment_id: holdCommit.commitment_id,
          actor_participant_id: P.imani, reason: 'ledger_write_rejected',
          unblock_owner_participant_id: P.imani,
        }), 409, 'commitment_fulfilled');

        await rejectsWith(stack.p03B.handoff({
          v: '1.0', request_id: 'p04-orgb-handoff-a', staff: P04_STAFF.maya,
          finance_staff: P04_STAFF.imani,
          ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
          article_id: ZAMMAD_TICKETS.orgA.articleId,
        }), 403, 'cross_org_denied');
        await rejectsWith(stack.p03A.handoff({
          v: '1.0', request_id: 'p04-orga-handoff-b', staff: P04_STAFF.maya,
          finance_staff: P04_STAFF.imani,
          ticket_id: ZAMMAD_TICKETS.orgB.ticketId,
          article_id: ZAMMAD_TICKETS.orgB.articleId,
        }), 403, 'cross_org_denied');
        await rejectsWith(stack.p03B.reply({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.maya,
        }), 404, 'review_not_found');
        const orgBPosts = [...stack.zammad.articles.values()]
          .filter((article) => article.ticket_id === ZAMMAD_TICKETS.orgB.ticketId && article.id >= 10000);
        assert.equal(orgBPosts.length, 0);
        assert.equal(stack.erpB.docs.get('PI-DUP-0001')?.workflow_state, 'Pending Hold Review');
        assert.equal(stack.erpB.docs.get('PI-DUP-0001')?.on_hold, 0);
        assert.equal(stack.erpB.applyAttempts, 0);

        await rejectsWith(stack.coordinator.listAssignments(P.cinder), 403, 'employee_required');
        await rejectsWith(stack.coordinator.readAssignment(P.cinder, assignment.assignment_id), 403, 'employee_required');
        await rejectsWith(stack.coordinator.readCommitment(P.cinder, replyCommit.commitment_id), 403, 'employee_required');
        await rejectsWith(stack.coordinator.listCommitments(P.northbank), 403, 'employee_required');
        assert.equal((await stack.coordinator.listCommitments(P.maya, P04_ORG_A)).length, 2);
        assert.deepEqual(await stack.coordinator.listCommitments(P.maya, P04_ORG_B), []);
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 1, messages: 1, commitments: 2, steps: 7,
        });
        st.diagnostic(`review ${handoff.review_id}; hold PI-DUP-0001 verified; reply article ${posted[0].id}; assignment done once; org B untouched`);
      } finally {
        await stack.close();
      }
    });

    await t.test('named employee handoff moves ownership with the question, evidence and deadline', async () => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        await seedP04Participants(stack.coordinator);
        const assignment = await stack.coordinator.assign(requestInput({
          request_id: 'req-handoff-base',
        }));
        await stack.coordinator.accept({
          v: '1.0', request_id: 'req-handoff-accept', assignment_id: assignment.assignment_id,
          actor_participant_id: P.maya,
        });
        const handoffInput = {
          v: '1.0' as const, request_id: 'req-handoff-1',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          new_owner_participant_id: P.imani,
          question: 'Finance review: compare supplier documents and return the determination with evidence.',
          evidence_refs: ['ticket:91001', 'article:1001', 'supplier:8841'],
          deadline: utcOffset(60 * 60 * 1000),
        };
        await rejectsWith(stack.coordinator.handoff({
          ...handoffInput, request_id: 'req-handoff-wrong', actor_participant_id: P.imani,
        }), 403, 'owner_required');
        await rejectsWith(stack.coordinator.handoff({
          ...handoffInput, request_id: 'req-handoff-customer',
          new_owner_participant_id: P.northbank,
        }), 403, 'employee_required');
        await rejectsWith(stack.coordinator.handoff({
          ...handoffInput, request_id: 'req-handoff-self',
          new_owner_participant_id: P.maya,
        }), 422, 'invalid_new_owner');
        const handedOff = await stack.coordinator.handoff(handoffInput);
        validAssignment(handedOff);
        assert.equal(handedOff.status, 'pending');
        assert.equal(handedOff.owner_participant_id, P.imani);
        assert.equal(handedOff.question, handoffInput.question);
        assert.deepEqual(handedOff.evidence_refs, handoffInput.evidence_refs);
        assert.equal(handedOff.deadline, handoffInput.deadline);
        assert.equal(handedOff.revision, 3);
        assert.deepEqual(await stack.coordinator.handoff(handoffInput), handedOff);
        await rejectsWith(stack.coordinator.accept({
          v: '1.0', request_id: 'req-accept-old-owner',
          assignment_id: handedOff.assignment_id, actor_participant_id: P.maya,
        }), 403, 'owner_required');
        const acceptedByNewOwner = await stack.coordinator.accept({
          v: '1.0', request_id: 'req-accept-new-owner',
          assignment_id: handedOff.assignment_id, actor_participant_id: P.imani,
        });
        validAssignment(acceptedByNewOwner);
        assert.equal(acceptedByNewOwner.status, 'accepted');
        assert.equal(acceptedByNewOwner.owner_participant_id, P.imani);
        assert.equal(acceptedByNewOwner.revision, 4);
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 1, messages: 0, commitments: 0, steps: 4,
        });
      } finally {
        await stack.close();
      }
    });

    await t.test('rejected hold leaves books unchanged, records a real blocker, and survives relaunch without false close', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        await seedP04Participants(stack.coordinator);
        const assignment = await stack.coordinator.assign(requestInput({
          request_id: 'req-reject-intake',
        }));
        await stack.coordinator.accept({
          v: '1.0', request_id: 'req-reject-accept', assignment_id: assignment.assignment_id,
          actor_participant_id: P.maya,
        });
        const handoff = await supportHandoff(stack, 'p04-reject-handoff');

        const blockedInput: CommitmentInput = {
          v: '1.0', request_id: 'req-reject-hold-commit', assignment_id: assignment.assignment_id,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: handoff.review_id,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0001', 'erp:org-a:PI-VALID-0001'],
          deadline: utcOffset(2 * 60 * 60 * 1000),
        };
        const blockedCommit = await stack.coordinator.openCommitment(blockedInput);
        const overdueInput: CommitmentInput = {
          v: '1.0', request_id: 'req-reject-reply-commit', assignment_id: assignment.assignment_id,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: handoff.review_id,
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
            author_participant_id: P.maya,
          },
          evidence_refs: [`review:${handoff.review_id}`],
          deadline: utcOffset(-60 * 1000),
        };
        const overdueCommit = await stack.coordinator.openCommitment(overdueInput);
        validCommitment(blockedCommit);
        validCommitment(overdueCommit);

        stack.erpA.dropNextApplyResponseBeforeCommit = true;
        await rejectsWith(stack.p03A.review({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.imani,
          decision: duplicateDecision(),
        }), 503, 'action_unknown');
        assert.equal(stack.erpA.applyAttempts, 1);
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.workflow_state, 'Pending Hold Review');
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.on_hold, 0);
        assert.equal(stack.erpA.docs.get('PI-VALID-0001')?.workflow_state, 'Approved');
        assert.equal(stack.erpA.docs.get('PI-VALID-0001')?.on_hold, 0);
        const failedReview = await stack.p03A.readReview({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.imani,
        });
        assert.equal(failedReview.status, 'needs_investigation');
        assert.equal(failedReview.action, null);
        assert.equal(failedReview.reconcile?.reason, 'apply_result_unknown_readback_unchanged');
        await rejectsWith(stack.p03A.reply({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.maya,
        }), 409, 'needs_investigation');
        assert.equal(stack.zammad.postAttempts, 0);
        assert.equal([...stack.zammad.articles.values()].filter((article) => article.id >= 10000).length, 0);

        await rejectsWith(stack.coordinator.blockCommitment({
          v: '1.0', request_id: 'req-block-wrong', commitment_id: blockedCommit.commitment_id,
          actor_participant_id: P.imani, reason: 'ledger_write_rejected',
          unblock_owner_participant_id: P.imani,
        }), 403, 'owner_required');
        const blocked = await stack.coordinator.blockCommitment({
          v: '1.0', request_id: 'req-block-1', commitment_id: blockedCommit.commitment_id,
          actor_participant_id: P.maya, reason: 'ledger_write_rejected',
          unblock_owner_participant_id: P.imani,
        });
        validCommitment(blocked);
        assert.equal(blocked.status, 'blocked');
        assert.equal(blocked.blocker, 'ledger_write_rejected');
        assert.equal(blocked.unblock_owner_participant_id, P.imani);
        assert.equal(blocked.verified_result_ref, null);
        assert.deepEqual(await stack.coordinator.blockCommitment({
          v: '1.0', request_id: 'req-block-1', commitment_id: blockedCommit.commitment_id,
          actor_participant_id: P.maya, reason: 'ledger_write_rejected',
          unblock_owner_participant_id: P.imani,
        }), blocked);
        await rejectsWith(stack.coordinator.blockCommitment({
          v: '1.0', request_id: 'req-block-2', commitment_id: blockedCommit.commitment_id,
          actor_participant_id: P.maya, reason: 'ledger_write_rejected',
          unblock_owner_participant_id: P.imani,
        }), 409, 'commitment_already_blocked');

        const unattended = await stack.coordinator.reconcile();
        assert.equal(unattended.checked, 1);
        assert.equal(unattended.changed.length, 1);
        const overdue = unattended.changed[0];
        validCommitment(overdue);
        assert.equal(overdue.commitment_id, overdueCommit.commitment_id);
        assert.equal(overdue.status, 'overdue');
        assert.equal(overdue.blocker, 'deadline_missed');
        assert.equal(overdue.unblock_owner_participant_id, P.maya);
        assert.equal(overdue.verified_result_ref, null);
        assert.equal(overdue.verified_at, null);
        await rejectsWith(stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-complete-rejected',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: blockedCommit.commitment_id,
        }), 409, 'business_result_unverified');
        assert.equal(stack.erpA.applyAttempts, 1);

        const storedAssignment = await stack.coordinator.readAssignment(P.maya, assignment.assignment_id);
        const storedBlocked = await stack.coordinator.readCommitment(P.maya, blockedCommit.commitment_id);
        const countsBefore = await p04Counts(pool, P04_LAB);
        assert.deepEqual(countsBefore, {
          participants: 5, assignments: 1, messages: 0, commitments: 2, steps: 6,
        });
        const relaunchedP04 = new P04Coordinator({
          pool, labId: P04_LAB, reader: stack.reader, p03LabIdsByOrg: P04_P03_LABS,
        });
        const relaunchedP03 = new P03Coordinator({
          config: stack.configA, pool, credentials: p04Credentials('a'),
        });
        assert.deepEqual(await relaunchedP04.readAssignment(P.maya, assignment.assignment_id), storedAssignment);
        assert.equal(storedAssignment.status, 'accepted');
        assert.equal(storedAssignment.verified_result_ref, null);
        assert.deepEqual(await relaunchedP04.readCommitment(P.maya, blockedCommit.commitment_id), storedBlocked);
        const afterRelaunch = await relaunchedP04.readCommitment(P.maya, overdueCommit.commitment_id);
        assert.deepEqual(afterRelaunch, overdue);
        assert.equal(afterRelaunch.status, 'overdue');
        assert.equal((await relaunchedP04.listAssignments(P.maya)).length, 1);
        const visibleCommitments = await relaunchedP04.listCommitments(P.maya, P04_ORG_A);
        assert.equal(visibleCommitments.length, 2);
        assert.deepEqual(visibleCommitments.map((entry) => entry.status).sort(), ['blocked', 'overdue']);
        const secondReconcile = await relaunchedP04.reconcile();
        assert.equal(secondReconcile.checked, 1);
        assert.deepEqual(secondReconcile.changed, []);
        await rejectsWith(relaunchedP04.completeAssignment({
          v: '1.0', request_id: 'req-complete-after-relaunch',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: overdueCommit.commitment_id,
        }), 409, 'business_result_unverified');
        const rereadReview = await relaunchedP03.readReview({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.imani,
        });
        assert.equal(rereadReview.status, 'needs_investigation');
        assert.equal(stack.zammad.postAttempts, 0);
        assert.equal(stack.erpA.docs.get('PI-DUP-0001')?.on_hold, 0);
        assert.equal(stack.erpA.applyAttempts, 1);
        assert.deepEqual(await p04Counts(pool, P04_LAB), countsBefore);
        st.diagnostic('failed hold unchanged; blocker ledger_write_rejected owner Imani; overdue deadline_missed; relaunch preserved 1 accepted assignment + 2 open commitments, no false close');
      } finally {
        await stack.close();
      }
    });

    await t.test('pending or handed-off-not-accepted assignments cannot close; done rejects new links; undelegated or wrong-scope links denied', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        await seedP04Participants(stack.coordinator);
        const assignment = await stack.coordinator.assign(requestInput({ request_id: 'req-life-base' }));
        validAssignment(assignment);
        assert.equal(assignment.status, 'pending');
        const handoff = await supportHandoff(stack, 'p04-life-handoff');
        const future = utcOffset(2 * 60 * 60 * 1000);
        const replyInput: CommitmentInput = {
          v: '1.0', request_id: 'req-life-reply', assignment_id: assignment.assignment_id,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: handoff.review_id,
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
            author_participant_id: P.maya,
          },
          evidence_refs: [`review:${handoff.review_id}`], deadline: future,
        };
        const replyCommit = await stack.coordinator.openCommitment(replyInput);
        validCommitment(replyCommit);
        assert.equal(replyCommit.baseline_result_ref, null);
        await rejectsWith(stack.coordinator.openCommitment({
          ...replyInput, request_id: 'req-life-undelegated',
          owner_participant_id: P.imani, promised_to_participant_id: P.northbank,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0001', 'erp:org-a:PI-VALID-0001'],
        }), 403, 'assignment_delegation_required');
        await rejectsWith(stack.coordinator.openCommitment({
          ...replyInput, request_id: 'req-life-finch-delegate',
          owner_participant_id: P.finch, promised_to_participant_id: P.maya,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0001', 'erp:org-a:PI-VALID-0001'],
        }), 403, 'assignment_delegation_required');
        await rejectsWith(stack.coordinator.openCommitment({
          ...replyInput, request_id: 'req-life-wrong-ticket',
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgB.ticketId,
            author_participant_id: P.maya,
          },
        }), 409, 'review_scope_mismatch');
        await rejectsWith(stack.coordinator.openCommitment({
          ...replyInput, request_id: 'req-life-missing-review',
          review_id: '00000000-0000-4000-8000-000000000000',
        }), 404, 'review_not_found');

        await stack.p03A.review({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.imani,
          decision: duplicateDecision(),
        });
        const reply = await stack.p03A.reply({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.maya,
        });
        assert.equal(reply.status, 'replied');
        const reconciled = await stack.coordinator.reconcile();
        assert.equal(reconciled.checked, 1);
        assert.equal(reconciled.changed.length, 1);
        const fulfilled = reconciled.changed[0];
        validCommitment(fulfilled);
        assert.equal(fulfilled.commitment_id, replyCommit.commitment_id);
        assert.equal(fulfilled.status, 'fulfilled');
        assert.equal(fulfilled.verified_result_ref,
          `p03:${handoff.review_id}:reply:${reply.reply!.article_id}`);

        await rejectsWith(stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-life-complete-pending',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: replyCommit.commitment_id,
        }), 409, 'assignment_not_accepted');
        const accepted = await stack.coordinator.accept({
          v: '1.0', request_id: 'req-life-accept', assignment_id: assignment.assignment_id,
          actor_participant_id: P.maya,
        });
        assert.equal(accepted.status, 'accepted');
        const handedOff = await stack.coordinator.handoff({
          v: '1.0', request_id: 'req-life-handoff-owner',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          new_owner_participant_id: P.imani,
          question: 'Finance review: apply the duplicate hold and reply in the ticket.',
          evidence_refs: ['ticket:91001', 'article:1001'],
          deadline: utcOffset(60 * 60 * 1000),
        });
        assert.equal(handedOff.status, 'pending');
        assert.equal(handedOff.owner_participant_id, P.imani);
        await rejectsWith(stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-life-complete-handed-off',
          assignment_id: assignment.assignment_id, actor_participant_id: P.imani,
          commitment_id: replyCommit.commitment_id,
        }), 409, 'assignment_not_accepted');
        await rejectsWith(stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-life-complete-old-owner',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
          commitment_id: replyCommit.commitment_id,
        }), 403, 'owner_required');
        await stack.coordinator.accept({
          v: '1.0', request_id: 'req-life-accept-new-owner',
          assignment_id: assignment.assignment_id, actor_participant_id: P.imani,
        });
        const done = await stack.coordinator.completeAssignment({
          v: '1.0', request_id: 'req-life-complete-done',
          assignment_id: assignment.assignment_id, actor_participant_id: P.imani,
          commitment_id: replyCommit.commitment_id,
        });
        validAssignment(done);
        assert.equal(done.status, 'done');
        assert.equal(done.verified_result_ref, fulfilled.verified_result_ref);
        await rejectsWith(stack.coordinator.openCommitment({
          ...replyInput, request_id: 'req-life-after-done',
          owner_participant_id: P.imani, promised_to_participant_id: P.maya,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
        }), 409, 'assignment_done');
        st.diagnostic('pending and handed-off-not-accepted blocked 409; done rejected new links; undelegated and wrong-scope links denied; accepted current owner completed');
      } finally {
        await stack.close();
      }
    });

    await t.test('receipt from another P03 lab is rejected even when organization and site labels match', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        await seedP04Participants(stack.coordinator);
        const future = utcOffset(2 * 60 * 60 * 1000);
        const rogueLab = 'lab-p04-rogue-a';
        const rogueP03 = new P03Coordinator({
          config: { ...stack.configA, lab_id: rogueLab },
          pool, credentials: p04Credentials('a'),
        });
        const rogueHandoff = await rogueP03.handoff({
          v: '1.0', request_id: 'p04-rogue-handoff', staff: P04_STAFF.maya,
          finance_staff: P04_STAFF.imani,
          ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
          article_id: ZAMMAD_TICKETS.orgA.articleId,
        });
        assert.equal(rogueHandoff.lab_id, rogueLab);
        assert.equal(rogueHandoff.site_id, P04_ORG_A);
        assert.equal(rogueHandoff.support.organization_id, ZAMMAD_ORGS.orgA);
        const replyInput: CommitmentInput = {
          v: '1.0', request_id: 'req-crosslab-rogue', assignment_id: null,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: rogueHandoff.review_id,
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
            author_participant_id: P.maya,
          },
          evidence_refs: [`review:${rogueHandoff.review_id}`], deadline: future,
        };
        await rejectsWith(stack.coordinator.openCommitment(replyInput),
          404, 'review_not_found');

        const expectedHandoff = await supportHandoff(stack, 'p04-crosslab-handoff');
        assert.equal(expectedHandoff.lab_id, P04_P03_LAB_A);
        assert.equal(expectedHandoff.site_id, rogueHandoff.site_id);
        assert.equal(expectedHandoff.support.organization_id, rogueHandoff.support.organization_id);
        assert.notEqual(expectedHandoff.review_id, rogueHandoff.review_id);
        const expectedInput: CommitmentInput = {
          ...replyInput, request_id: 'req-crosslab-expected',
          review_id: expectedHandoff.review_id,
          evidence_refs: [`review:${expectedHandoff.review_id}`],
        };
        const commitment = await stack.coordinator.openCommitment(expectedInput);
        validCommitment(commitment);
        assert.equal(commitment.status, 'open');
        assert.equal(commitment.review_id, expectedHandoff.review_id);
        assert.equal(commitment.baseline_result_ref, null);

        const review = await stack.p03A.review({
          v: '1.0', review_id: expectedHandoff.review_id, staff: P04_STAFF.imani,
          decision: duplicateDecision(),
        });
        assert.equal(review.status, 'hold_applied');
        const reply = await stack.p03A.reply({
          v: '1.0', review_id: expectedHandoff.review_id, staff: P04_STAFF.maya,
        });
        assert.equal(reply.status, 'replied');
        assert.equal(reply.reply!.article_id, 10000);

        const relocatedLab = 'lab-p04-other-org-a';
        await pool.query(
          `INSERT INTO p03_reviews(
             lab_id, review_id, handoff_request_id, handoff_fingerprint, decision_fingerprint,
             status, receipt, write_intent, revision, created_at, updated_at)
           SELECT $2, review_id, handoff_request_id, handoff_fingerprint, decision_fingerprint,
             status, jsonb_set(receipt, '{lab_id}', to_jsonb($2::text)), write_intent,
             revision, created_at, updated_at
           FROM p03_reviews WHERE lab_id=$1 AND review_id=$3`,
          [P04_P03_LAB_A, relocatedLab, expectedHandoff.review_id],
        );
        await pool.query(
          `UPDATE p03_review_steps
           SET lab_id=$2, receipt=jsonb_set(receipt, '{lab_id}', to_jsonb($2::text))
           WHERE lab_id=$1 AND review_id=$3`,
          [P04_P03_LAB_A, relocatedLab, expectedHandoff.review_id],
        );
        await pool.query(
          'DELETE FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
          [P04_P03_LAB_A, expectedHandoff.review_id],
        );
        const { rows: [relocated] } = await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p03_reviews WHERE lab_id=$1 AND review_id=$2',
          [relocatedLab, expectedHandoff.review_id],
        );
        assert.equal(relocated.n, 1);

        await rejectsWith(stack.coordinator.openCommitment({
          ...expectedInput, request_id: 'req-crosslab-relocated',
        }), 404, 'review_not_found');
        const reconciled = await stack.coordinator.reconcile();
        assert.equal(reconciled.checked, 1);
        assert.deepEqual(reconciled.changed, []);
        const stored = await stack.coordinator.readCommitment(P.maya, commitment.commitment_id);
        assert.equal(stored.status, 'open');
        assert.equal(stored.verified_result_ref, null);
        st.diagnostic('receipt in another P03 lab with matching site/org labels rejected at open (404); after relocating expected-lab receipt, reconcile left commitment open');
      } finally {
        await stack.close();
      }
    });

    await t.test('bound P03 receipts and fresh readback: prior native state or stale results leave new work open; new bound result fulfills', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        await seedP04Participants(stack.coordinator);
        const future = utcOffset(2 * 60 * 60 * 1000);
        const firstAssignment = await stack.coordinator.assign(requestInput({
          request_id: 'req-bound-a1',
        }));
        await stack.coordinator.accept({
          v: '1.0', request_id: 'req-bound-a1-accept',
          assignment_id: firstAssignment.assignment_id, actor_participant_id: P.maya,
        });
        const firstHandoff = await supportHandoff(stack, 'p04-bound-handoff-1');
        const firstReplyInput: CommitmentInput = {
          v: '1.0', request_id: 'req-bound-r1-reply',
          assignment_id: firstAssignment.assignment_id,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: firstHandoff.review_id,
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
            author_participant_id: P.maya,
          },
          evidence_refs: [`review:${firstHandoff.review_id}`], deadline: future,
        };
        const firstHoldInput: CommitmentInput = {
          v: '1.0', request_id: 'req-bound-r1-hold',
          assignment_id: firstAssignment.assignment_id,
          owner_participant_id: P.imani, promised_to_participant_id: P.maya,
          org_id: P04_ORG_A, review_id: firstHandoff.review_id,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0001', 'erp:org-a:PI-VALID-0001'],
          deadline: future,
        };
        const firstReplyCommit = await stack.coordinator.openCommitment(firstReplyInput);
        const firstHoldCommit = await stack.coordinator.openCommitment(firstHoldInput);
        assert.equal(firstReplyCommit.baseline_result_ref, null);
        assert.equal(firstHoldCommit.baseline_result_ref, null);
        const firstReview = await stack.p03A.review({
          v: '1.0', review_id: firstHandoff.review_id, staff: P04_STAFF.imani,
          decision: duplicateDecision(),
        });
        const firstReply = await stack.p03A.reply({
          v: '1.0', review_id: firstHandoff.review_id, staff: P04_STAFF.maya,
        });
        assert.equal(firstReview.status, 'hold_applied');
        assert.equal(firstReply.status, 'replied');
        const firstArticles = [...stack.zammad.articles.values()]
          .filter((article) => article.id >= 10000);
        assert.equal(firstArticles.length, 1);
        const firstArticleId = firstArticles[0].id;
        const firstReconcile = await stack.coordinator.reconcile();
        assert.equal(firstReconcile.checked, 2);
        assert.equal(firstReconcile.changed.length, 2);
        const firstHoldDone = firstReconcile.changed.find(
          (entry) => entry.commitment_id === firstHoldCommit.commitment_id,
        );
        const firstReplyDone = firstReconcile.changed.find(
          (entry) => entry.commitment_id === firstReplyCommit.commitment_id,
        );
        assert.ok(firstHoldDone && firstReplyDone);
        const firstHoldRef = `p03:${firstHandoff.review_id}:hold:${firstReview.action!.completed_at}`;
        const firstReplyRef = `p03:${firstHandoff.review_id}:reply:${firstArticleId}`;
        assert.equal(firstHoldDone.verified_result_ref, firstHoldRef);
        assert.equal(firstReplyDone.verified_result_ref, firstReplyRef);

        const secondAssignment = await stack.coordinator.assign(requestInput({
          request_id: 'req-bound-a2',
        }));
        await stack.coordinator.accept({
          v: '1.0', request_id: 'req-bound-a2-accept',
          assignment_id: secondAssignment.assignment_id, actor_participant_id: P.maya,
        });
        const secondHandoff = await supportHandoff(stack, 'p04-bound-handoff-2');
        assert.notEqual(secondHandoff.review_id, firstHandoff.review_id);

        const staleHoldInput: CommitmentInput = {
          v: '1.0', request_id: 'req-bound-h2a',
          assignment_id: secondAssignment.assignment_id,
          owner_participant_id: P.imani, promised_to_participant_id: P.maya,
          org_id: P04_ORG_A, review_id: secondHandoff.review_id,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0001', 'erp:org-a:PI-VALID-0001'],
          deadline: future,
        };
        const freshHoldInput: CommitmentInput = {
          v: '1.0', request_id: 'req-bound-h2b',
          assignment_id: secondAssignment.assignment_id,
          owner_participant_id: P.imani, promised_to_participant_id: P.maya,
          org_id: P04_ORG_A, review_id: secondHandoff.review_id,
          obligation: {
            kind: 'invoice_hold', held_invoice: 'PI-DUP-0002', keep_invoice: 'PI-VALID-0001',
          },
          evidence_refs: ['erp:org-a:PI-DUP-0002', 'erp:org-a:PI-VALID-0001'],
          deadline: future,
        };
        const freshReplyInput: CommitmentInput = {
          v: '1.0', request_id: 'req-bound-c2',
          assignment_id: secondAssignment.assignment_id,
          owner_participant_id: P.maya, promised_to_participant_id: P.northbank,
          org_id: P04_ORG_A, review_id: secondHandoff.review_id,
          obligation: {
            kind: 'ticket_reply', ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
            author_participant_id: P.maya,
          },
          evidence_refs: [`review:${secondHandoff.review_id}`], deadline: future,
        };
        const oldReviewHoldInput: CommitmentInput = {
          ...firstHoldInput, request_id: 'req-bound-h3',
          assignment_id: secondAssignment.assignment_id,
        };
        const oldReviewReplyInput: CommitmentInput = {
          ...firstReplyInput, request_id: 'req-bound-c3',
          assignment_id: secondAssignment.assignment_id,
        };
        const h2a = await stack.coordinator.openCommitment(staleHoldInput);
        const h2b = await stack.coordinator.openCommitment(freshHoldInput);
        const c2 = await stack.coordinator.openCommitment(freshReplyInput);
        const h3 = await stack.coordinator.openCommitment(oldReviewHoldInput);
        const c3 = await stack.coordinator.openCommitment(oldReviewReplyInput);
        validCommitment(h2a);
        validCommitment(h2b);
        validCommitment(c2);
        validCommitment(h3);
        validCommitment(c3);
        assert.equal(h2a.baseline_result_ref, null);
        assert.equal(h2b.baseline_result_ref, null);
        assert.equal(c2.baseline_result_ref, null);
        assert.equal(h3.baseline_result_ref, firstHoldRef);
        assert.equal(c3.baseline_result_ref, firstReplyRef);

        const staleReconcile = await stack.coordinator.reconcile();
        assert.equal(staleReconcile.checked, 5);
        assert.deepEqual(staleReconcile.changed, []);
        for (const commitmentId of [
          h2a.commitment_id, h2b.commitment_id, c2.commitment_id,
          h3.commitment_id, c3.commitment_id,
        ]) {
          assert.equal(
            (await stack.coordinator.readCommitment(P.maya, commitmentId)).status, 'open',
          );
        }

        const secondReview = await stack.p03A.review({
          v: '1.0', review_id: secondHandoff.review_id, staff: P04_STAFF.imani,
          decision: {
            outcome: 'duplicate', hold_name: 'PI-DUP-0002', keep_name: 'PI-VALID-0001',
            supplier_doc_refs: ['doc://fixture/supplier-8851', 'doc://fixture/supplier-8842'],
            reason: 'Second duplicate pair identified on the same account.',
          },
        });
        assert.equal(secondReview.status, 'hold_applied');
        const secondReply = await stack.p03A.reply({
          v: '1.0', review_id: secondHandoff.review_id, staff: P04_STAFF.maya,
        });
        assert.equal(secondReply.status, 'replied');
        const articlesAfter = [...stack.zammad.articles.values()]
          .filter((article) => article.id >= 10000);
        assert.equal(articlesAfter.length, 2);
        const secondArticleId = articlesAfter
          .map((article) => article.id).sort((a, b) => b - a)[0];
        assert.notEqual(secondArticleId, firstArticleId);

        const freshReconcile = await stack.coordinator.reconcile();
        assert.equal(freshReconcile.checked, 5);
        assert.equal(freshReconcile.changed.length, 2);
        const fulfilledHold = freshReconcile.changed.find(
          (entry) => entry.commitment_id === h2b.commitment_id,
        );
        const fulfilledReply = freshReconcile.changed.find(
          (entry) => entry.commitment_id === c2.commitment_id,
        );
        assert.ok(fulfilledHold && fulfilledReply);
        assert.equal(fulfilledHold.verified_result_ref,
          `p03:${secondHandoff.review_id}:hold:${secondReview.action!.completed_at}`);
        assert.equal(fulfilledReply.verified_result_ref,
          `p03:${secondHandoff.review_id}:reply:${secondArticleId}`);
        assert.notEqual(fulfilledHold.verified_result_ref, firstHoldRef);
        assert.notEqual(fulfilledReply.verified_result_ref, firstReplyRef);

        const relaunchedP04 = new P04Coordinator({
          pool, labId: P04_LAB, reader: stack.reader, p03LabIdsByOrg: P04_P03_LABS,
        });
        const afterRelaunch = await relaunchedP04.reconcile();
        assert.equal(afterRelaunch.checked, 3);
        assert.deepEqual(afterRelaunch.changed, []);
        const remaining = [
          await relaunchedP04.readCommitment(P.maya, h2a.commitment_id),
          await relaunchedP04.readCommitment(P.maya, h3.commitment_id),
          await relaunchedP04.readCommitment(P.maya, c3.commitment_id),
        ];
        assert.deepEqual(remaining.map((entry) => entry.status), ['open', 'open', 'open']);
        assert.equal(
          (await relaunchedP04.readCommitment(P.maya, h2b.commitment_id)).status, 'fulfilled',
        );
        assert.equal(
          (await relaunchedP04.readCommitment(P.maya, c2.commitment_id)).status, 'fulfilled',
        );
        assert.deepEqual(await p04Counts(pool, P04_LAB), {
          participants: 5, assignments: 2, messages: 0, commitments: 7, steps: 15,
        });
        st.diagnostic('prior hold/reply state stayed open for new review and commitment; stale baselines stayed open; fresh bound P03 action/reply fulfilled; relaunch changed nothing');
      } finally {
        await stack.close();
      }
    });

    await t.test('native reader verifies P03 receipts through existing Zammad and ERP HTTP APIs', async (st) => {
      await resetP04(pool);
      const stack = await startP04Stack(pool);
      try {
        const nativeReader = createP04NativeReader([{
          config: stack.configA,
          supportParticipantId: P.maya,
          supportToken: ZAMMAD_TOKENS.supportA,
          billingToken: ERP_TOKENS.billingA,
        }]);
        await seedP04Participants(stack.coordinator);
        const assignment = await stack.coordinator.assign(requestInput({
          request_id: 'req-native-reader-base',
        }));
        await stack.coordinator.accept({
          v: '1.0', request_id: 'req-native-reader-accept',
          assignment_id: assignment.assignment_id, actor_participant_id: P.maya,
        });
        const handoff = await supportHandoff(stack, 'p04-native-reader-handoff');
        const review = await stack.p03A.review({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.imani,
          decision: duplicateDecision(),
        });
        const reply = await stack.p03A.reply({
          v: '1.0', review_id: handoff.review_id, staff: P04_STAFF.maya,
        });
        const held = review.invoices.find((entry) => entry.name === 'PI-DUP-0001')?.after;
        const keep = review.invoices.find((entry) => entry.name === 'PI-VALID-0001')?.after;
        assert.ok(held && keep);
        assert.deepEqual(await nativeReader.verifyInvoiceHold({
          org_id: P04_ORG_A, held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          held_after: held, keep_after: keep,
        }), { verified: true, detail: 'readback_confirmed' });
        assert.deepEqual(await nativeReader.verifyInvoiceHold({
          org_id: P04_ORG_A, held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          held_after: { ...held, modified_local: '2000-01-01 00:00:00.000000' },
          keep_after: keep,
        }), { verified: false, detail: 'held_readback_mismatch' });
        assert.deepEqual(await nativeReader.verifyInvoiceHold({
          org_id: 'org-missing', held_invoice: 'PI-DUP-0001', keep_invoice: 'PI-VALID-0001',
          held_after: held, keep_after: keep,
        }), { verified: false, detail: 'unknown_org' });
        assert.ok(reply.reply);
        assert.deepEqual(await nativeReader.verifyTicketReply({
          org_id: P04_ORG_A, ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
          article_id: reply.reply.article_id, created_by_id: reply.reply.created_by_id,
          body: reply.reply.body, staff: reply.reply.staff, author_participant_id: P.maya,
        }), { verified: true, detail: 'reply_confirmed' });
        assert.deepEqual(await nativeReader.verifyTicketReply({
          org_id: P04_ORG_A, ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
          article_id: reply.reply.article_id, created_by_id: reply.reply.created_by_id,
          body: `${reply.reply.body} altered`, staff: reply.reply.staff,
          author_participant_id: P.maya,
        }), { verified: false, detail: 'reply_body_mismatch' });
        assert.deepEqual(await nativeReader.verifyTicketReply({
          org_id: P04_ORG_A, ticket_id: ZAMMAD_TICKETS.orgA.ticketId,
          article_id: reply.reply.article_id, created_by_id: reply.reply.created_by_id,
          body: reply.reply.body, staff: reply.reply.staff,
          author_participant_id: P.northbank,
        }), { verified: false, detail: 'unknown_author' });
        st.diagnostic('native reader verified held/replied receipt through existing Zammad/ERP HTTP clients; mismatch, wrong author and unknown org stayed unverified');
      } finally {
        await stack.close();
      }
    });
  });
});
