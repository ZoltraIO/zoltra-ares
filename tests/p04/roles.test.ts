import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { Participant, type ParticipantInput } from '../../packages/contracts/p04.js';
import { P04Coordinator, type P04SourceReader } from '../../packages/p04/coordinator.js';
import { P04Error } from '../../packages/p04/errors.js';
import {
  P04_LAB, P04_ORG_A, P04_PARTICIPANT as P,
  disposableP04Db, p04Counts, participantInputs, resetP04, seedP04Participants,
} from './fixture.js';

const unusedReader: P04SourceReader = {
  async verifyInvoiceHold() { return { verified: false, detail: 'unused' }; },
  async verifyTicketReply() { return { verified: false, detail: 'unused' }; },
};

function supportWorkerInput(overrides: Partial<ParticipantInput> = {}): ParticipantInput {
  return {
    v: '1.0', participant_id: 'ari-support-worker', display_name: 'Ari Support Worker',
    kind: 'non_human_worker', role: 'support_worker',
    employer: 'Copperline Financial Technologies', org_id: null,
    supervisor_participant_id: P.maya, financial_access: 'none',
    time_zone: 'America/Detroit', work_home_ref: 'home-ari-support-worker', ...overrides,
  };
}

async function rejectsWith(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof P04Error, `expected P04Error, got ${String(error)}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test('P04 supervised support worker role registers under a Support supervisor and preserves existing role limits', async () => {
  await disposableP04Db(async (pool: Pool) => {
    await resetP04(pool);
    const coordinator = new P04Coordinator({
      pool, labId: P04_LAB, reader: unusedReader, p03LabIdsByOrg: { [P04_ORG_A]: 'lab-a' },
    });
    await seedP04Participants(coordinator);

    const worker = await coordinator.registerParticipant(supportWorkerInput());
    assert.ok(Value.Check(Participant, worker));
    assert.equal(worker.kind, 'non_human_worker');
    assert.equal(worker.role, 'support_worker');
    assert.equal(worker.financial_access, 'none');
    assert.equal(worker.org_id, null);
    assert.equal(worker.supervisor_participant_id, P.maya);
    assert.deepEqual(await coordinator.registerParticipant(supportWorkerInput()), worker);
    assert.equal((await coordinator.participants(P.maya)).length, 6);

    // The new role requires a registered Support person as supervisor and the
    // closed shape kind/access/org/supervisor combination.
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-2', work_home_ref: 'home-ari-2',
      supervisor_participant_id: P.imani,
    })), 422, 'invalid_supervisor');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-3', work_home_ref: 'home-ari-3',
      supervisor_participant_id: 'missing-supervisor',
    })), 422, 'invalid_supervisor');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-4', work_home_ref: 'home-ari-4', kind: 'person',
    })), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-5', work_home_ref: 'home-ari-5', financial_access: 'read_only',
    })), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-6', work_home_ref: 'home-ari-6', org_id: P04_ORG_A,
    })), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-7', work_home_ref: 'home-ari-7', supervisor_participant_id: null,
    })), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      display_name: 'Changed Ari',
    })), 409, 'participant_conflict');

    // Existing role behavior is unchanged.
    await rejectsWith(coordinator.registerParticipant({
      ...participantInputs()[2], participant_id: 'finch-2', work_home_ref: 'home-finch-2',
      supervisor_participant_id: P.maya,
    }), 422, 'invalid_supervisor');
    await rejectsWith(coordinator.registerParticipant({
      ...participantInputs()[2], participant_id: 'finch-3', work_home_ref: 'home-finch-3',
      financial_access: 'none',
    }), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant({
      ...participantInputs()[0], participant_id: 'maya-2', work_home_ref: 'home-maya-2',
      kind: 'non_human_worker',
    }), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant({
      ...participantInputs()[3], participant_id: 'northbank-2', work_home_ref: 'home-northbank-2',
      supervisor_participant_id: P.maya,
    }), 422, 'invalid_participant');
    await rejectsWith(coordinator.registerParticipant(supportWorkerInput({
      participant_id: 'ari-8', work_home_ref: 'home-ari-8', role: 'support',
    })), 422, 'invalid_participant');

    // Support workers are employees for assignment ownership with financial
    // access none; existing coordinator gates still require hold_and_release
    // for Finance holds and the support person role for Support replies.
    const assignment = await coordinator.assign({
      v: '1.0', request_id: 'req-support-worker-assign', kind: 'internal_handoff',
      owner_participant_id: worker.participant_id, created_by_participant_id: P.maya,
      org_id: P04_ORG_A, ticket: null, question: 'Prepare a customer follow-up draft.',
      evidence_refs: ['ticket:91001'], deadline: '2026-12-27T12:00:00.000000Z',
    });
    assert.equal(assignment.owner_participant_id, worker.participant_id);
    const accepted = await coordinator.accept({
      v: '1.0', request_id: 'req-support-worker-accept', assignment_id: assignment.assignment_id,
      actor_participant_id: worker.participant_id,
    });
    assert.equal(accepted.status, 'accepted');
    assert.deepEqual(await p04Counts(pool, P04_LAB), {
      participants: 6, assignments: 1, messages: 0, commitments: 0, steps: 2,
    });
  });
});
