import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  Responsibility, ResponsibilityObligation, ResponsibilityTickResult,
  type ResponsibilityInput,
} from '../../packages/contracts/p04.js';
import { P04Coordinator, type P04SourceReader } from '../../packages/p04/coordinator.js';
import { P04Error } from '../../packages/p04/errors.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import {
  firstOccurrenceAfter, localOccurrenceMatches, nextLocalOccurrence, responsibilityWakeItem,
} from '../../packages/p04/schedule.js';
import {
  P04_LAB, P04_ORG_A, P04_P03_LABS, P04_PARTICIPANT as P,
  disposableP04Db, resetP04, seedP04Participants,
} from './fixture.js';

const unusedReader: P04SourceReader = {
  async verifyInvoiceHold() { return { verified: false, detail: 'not_used' }; },
  async verifyTicketReply() { return { verified: false, detail: 'not_used' }; },
};

// Monday 09:00 Europe/London: GMT on 2027-03-22, BST from 2027-03-28.
const FIRST_DUE = '2027-03-22T09:00:00.000000Z';
const SECOND_DUE = '2027-03-29T08:00:00.000000Z';
const THIRD_DUE = '2027-04-05T08:00:00.000000Z';
const FOURTH_DUE = '2027-04-12T08:00:00.000000Z';
const FIFTH_DUE = '2027-04-19T08:00:00.000000Z';
const SIXTH_DUE = '2027-04-26T08:00:00.000000Z';

function responsibilityInput(overrides: Partial<ResponsibilityInput> = {}): ResponsibilityInput {
  return {
    v: '1.0',
    request_id: 'req-weekly-invoice-register',
    owner_participant_id: P.finch,
    org_id: P04_ORG_A,
    source: { kind: 'invoice_cycle', ref: 'copperline:invoice-cycle:org-a:weekly-register' },
    title: 'Review the weekly Northbank Studio invoice register and report any discrepancy.',
    recurrence: { every_days: 7, local_time: '09:00:00' },
    first_due_at: FIRST_DUE,
    response_window_seconds: 12 * 60 * 60,
    ...overrides,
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

function coordinatorAt(pool: Pool, clock: { now: string }): P04Coordinator {
  return new P04Coordinator({
    pool, labId: P04_LAB, reader: unusedReader, p03LabIdsByOrg: P04_P03_LABS,
    clock: () => clock.now,
  });
}

type QueueWakeItem = ReturnType<typeof responsibilityWakeItem>;

// Local model of the native queue boundary: create is keyed by the retry identity qitem_id,
// and a repeated delivery with the same item is absorbed rather than creating another row.
class DurableQueueBoundary {
  readonly rows = new Map<string, QueueWakeItem>();

  deliver(item: QueueWakeItem): { created: boolean; row: QueueWakeItem } {
    const existing = this.rows.get(item.qitem_id);
    if (existing) {
      assert.deepEqual(existing, item);
      return { created: false, row: existing };
    }
    this.rows.set(item.qitem_id, item);
    return { created: true, row: item };
  }
}

async function continuityCounts(pool: Pool) {
  const { rows: [row] } = await pool.query<{
    responsibilities: number; obligations: number; schedule_steps: number;
    wake_steps: number; resolve_steps: number; overdue_steps: number;
  }>(`SELECT
    (SELECT count(*)::int FROM p04_responsibilities WHERE lab_id=$1) AS responsibilities,
    (SELECT count(*)::int FROM p04_responsibility_obligations WHERE lab_id=$1) AS obligations,
    (SELECT count(*)::int FROM p04_work_steps WHERE lab_id=$1 AND operation='schedule') AS schedule_steps,
    (SELECT count(*)::int FROM p04_work_steps WHERE lab_id=$1 AND operation='wake' AND subject_kind='obligation') AS wake_steps,
    (SELECT count(*)::int FROM p04_work_steps WHERE lab_id=$1 AND operation='resolve') AS resolve_steps,
    (SELECT count(*)::int FROM p04_work_steps WHERE lab_id=$1 AND operation='overdue') AS overdue_steps`,
  [P04_LAB]);
  return row;
}

test('P04 scheduled responsibility continuity on durable clock and queue boundary', async (t) => {
  await disposableP04Db(async (pool: Pool) => {
    await t.test('quiet window is quiet; due occurrence wakes once with source and local-calendar next due', async (st) => {
      await resetP04(pool);
      await migrateP04(pool);
      const { rows: versions } = await pool.query<{ version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(versions.map((row) => row.version), [1, 2, 3, 4, 5, 20, 21, 22, 23]);
      const clock = { now: '2027-03-22T08:00:00.000000Z' };
      const coordinator = coordinatorAt(pool, clock);
      await seedP04Participants(coordinator);

      assert.equal(
        localOccurrenceMatches(FIRST_DUE, { every_days: 7, local_time: '09:00:00' }, 'Europe/London'),
        true,
      );
      const scheduled = await coordinator.scheduleResponsibility(responsibilityInput());
      assert.ok(Value.Check(Responsibility, scheduled));
      assert.equal(scheduled.first_due_at, FIRST_DUE);
      assert.equal(scheduled.next_due_at, FIRST_DUE);
      assert.deepEqual(scheduled.source, {
        kind: 'invoice_cycle', ref: 'copperline:invoice-cycle:org-a:weekly-register',
      });
      assert.equal(scheduled.revision, 1);
      assert.equal(scheduled.created_at, clock.now);

      assert.deepEqual(
        await coordinator.readResponsibility(P.finch, scheduled.responsibility_id), scheduled,
      );
      assert.deepEqual(await coordinator.listResponsibilities(P.finch), [scheduled]);
      assert.deepEqual(await coordinator.listResponsibilityObligations(P.finch), []);

      clock.now = '2027-03-22T08:59:59.999999Z';
      const quiet = await coordinator.tickResponsibilities();
      assert.ok(Value.Check(ResponsibilityTickResult, quiet));
      assert.deepEqual(quiet, {
        v: '1.0', lab_id: P04_LAB, checked_at: clock.now, checked: 1,
        woken: [], overdue: [], outstanding: [],
      });
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 0, schedule_steps: 1, wake_steps: 0,
        resolve_steps: 0, overdue_steps: 0,
      });

      clock.now = FIRST_DUE;
      const due = await coordinator.tickResponsibilities();
      assert.ok(Value.Check(ResponsibilityTickResult, due));
      assert.equal(due.checked, 1);
      assert.equal(due.woken.length, 1);
      assert.deepEqual(due.overdue, []);
      assert.equal(due.outstanding.length, 1);
      const obligation = due.woken[0];
      assert.ok(Value.Check(ResponsibilityObligation, obligation));
      assert.equal(obligation.responsibility_id, scheduled.responsibility_id);
      assert.equal(obligation.owner_participant_id, P.finch);
      assert.equal(obligation.org_id, P04_ORG_A);
      assert.deepEqual(obligation.source, scheduled.source);
      assert.equal(obligation.title, scheduled.title);
      assert.equal(obligation.occurrence_due_at, FIRST_DUE);
      assert.equal(obligation.deadline, '2027-03-22T21:00:00.000000Z');
      assert.equal(obligation.status, 'outstanding');
      assert.equal(obligation.queue_item_id, `qitem-p04-${obligation.obligation_id}`);
      assert.equal(obligation.resolved_at, null);
      assert.equal(obligation.resolution_ref, null);
      assert.deepEqual(due.outstanding, [obligation]);

      const advanced = await coordinator.readResponsibility(P.finch, scheduled.responsibility_id);
      assert.equal(advanced.next_due_at, SECOND_DUE);
      assert.equal(
        advanced.next_due_at,
        nextLocalOccurrence(FIRST_DUE, scheduled.recurrence, 'Europe/London'),
      );
      assert.equal(advanced.first_due_at, FIRST_DUE);
      assert.equal(advanced.revision, 2);
      assert.equal(advanced.updated_at, FIRST_DUE);

      const queue = new DurableQueueBoundary();
      const wakeItem = responsibilityWakeItem(obligation);
      assert.equal(wakeItem.qitem_id, `qitem-p04-${obligation.obligation_id}`);
      assert.equal(wakeItem.summary, scheduled.title);
      assert.match(wakeItem.body, /invoice_cycle copperline:invoice-cycle:org-a:weekly-register/);
      assert.match(wakeItem.body, /Occurrence due \(UTC\): 2027-03-22T09:00:00\.000000Z/);
      assert.match(wakeItem.body, /Deadline \(UTC\): 2027-03-22T21:00:00\.000000Z/);
      assert.ok(wakeItem.body.includes(obligation.obligation_id));
      assert.equal(queue.deliver(wakeItem).created, true);
      assert.equal(queue.rows.size, 1);
      assert.equal(queue.deliver(wakeItem).created, false);
      assert.equal(queue.rows.size, 1);

      clock.now = '2027-03-22T12:00:00.000000Z';
      const restarted = coordinatorAt(pool, clock);
      const repeat = await restarted.tickResponsibilities();
      assert.deepEqual(repeat.woken, []);
      assert.deepEqual(repeat.overdue, []);
      assert.deepEqual(repeat.outstanding, [obligation]);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
        resolve_steps: 0, overdue_steps: 0,
      });
      assert.equal(
        queue.deliver(responsibilityWakeItem(repeat.outstanding[0])).created, false,
      );
      assert.equal(queue.rows.size, 1);
      assert.deepEqual(
        await restarted.readResponsibility(P.finch, scheduled.responsibility_id), advanced,
      );
      assert.deepEqual(
        await restarted.listResponsibilityObligations(P.finch, scheduled.responsibility_id),
        [obligation],
      );

      clock.now = '2027-03-22T21:00:00.000000Z';
      const overdue = await restarted.tickResponsibilities();
      assert.deepEqual(overdue.woken, []);
      assert.equal(overdue.overdue.length, 1);
      const overdueObligation = overdue.overdue[0];
      assert.equal(overdueObligation.obligation_id, obligation.obligation_id);
      assert.equal(overdueObligation.status, 'overdue');
      assert.equal(overdueObligation.revision, 2);
      assert.equal(overdueObligation.resolved_at, null);
      assert.deepEqual(overdue.outstanding, [overdueObligation]);
      const stillOverdue = await restarted.tickResponsibilities();
      assert.deepEqual(stillOverdue.woken, []);
      assert.deepEqual(stillOverdue.overdue, []);
      assert.deepEqual(stillOverdue.outstanding, [overdueObligation]);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
        resolve_steps: 0, overdue_steps: 1,
      });
      st.diagnostic('quiet window no-op; due occurrence woke once; next due preserved local 09:00 across DST; repeat startup queued no second wake; unresolved deadline became overdue');
    });

    await t.test('restart and downtime reconstruct same obligation; resolving skips absorbed slots and wakes once at the next future slot', async (st) => {
      await resetP04(pool);
      const clock = { now: '2027-03-21T00:00:00.000000Z' };
      const coordinator = coordinatorAt(pool, clock);
      await seedP04Participants(coordinator);
      const scheduled = await coordinator.scheduleResponsibility(responsibilityInput({
        request_id: 'req-weekly-invoice-register-restart',
      }));

      // Downtime spans both the first due time and its deadline before any tick runs.
      clock.now = '2027-03-22T22:00:00.000000Z';
      const firstStartup = coordinatorAt(pool, clock);
      const missed = await firstStartup.tickResponsibilities();
      assert.equal(missed.woken.length, 1);
      const missedObligation = missed.woken[0];
      assert.equal(missedObligation.occurrence_due_at, FIRST_DUE);
      assert.equal(missedObligation.deadline, '2027-03-22T21:00:00.000000Z');
      assert.equal(missedObligation.status, 'overdue');
      assert.equal(missedObligation.resolved_at, null);
      assert.equal(missedObligation.resolution_ref, null);
      assert.deepEqual(missed.overdue, []);
      assert.deepEqual(missed.outstanding, [missedObligation]);
      const advancedOnce = await coordinator.readResponsibility(P.finch, scheduled.responsibility_id);
      assert.equal(advancedOnce.next_due_at, SECOND_DUE);
      assert.equal(advancedOnce.revision, 2);

      const queue = new DurableQueueBoundary();
      const firstItem = responsibilityWakeItem(missedObligation);
      assert.equal(queue.deliver(firstItem).created, true);
      assert.equal(queue.deliver(firstItem).created, false);
      assert.equal(queue.rows.size, 1);

      // Wake was committed before delivery; a later startup reconstructs the same obligation
      // and the same deterministic queue item without another wake step.
      clock.now = '2027-03-30T10:00:00.000000Z';
      const secondStartup = coordinatorAt(pool, clock);
      const repeated = await secondStartup.tickResponsibilities();
      assert.deepEqual(repeated.woken, []);
      assert.deepEqual(repeated.overdue, []);
      assert.deepEqual(repeated.outstanding, [missedObligation]);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
        resolve_steps: 0, overdue_steps: 0,
      });
      assert.deepEqual(
        await secondStartup.readResponsibility(P.finch, scheduled.responsibility_id),
        advancedOnce,
      );
      const reconstructedItem = responsibilityWakeItem(repeated.outstanding[0]);
      assert.deepEqual(reconstructedItem, firstItem);
      assert.equal(queue.deliver(reconstructedItem).created, false);
      assert.equal(queue.rows.size, 1);

      // Re-registering the same source on startup (even replaying the original request id)
      // neither resets next due nor creates work.
      const replayedSchedule = await secondStartup.scheduleResponsibility(responsibilityInput({
        request_id: 'req-weekly-invoice-register-restart',
      }));
      assert.deepEqual(replayedSchedule, advancedOnce);
      const reregistered = await secondStartup.scheduleResponsibility(responsibilityInput({
        request_id: 'req-weekly-invoice-register-reregister',
      }));
      assert.equal(reregistered.responsibility_id, scheduled.responsibility_id);
      assert.equal(reregistered.next_due_at, SECOND_DUE);
      assert.equal(reregistered.revision, advancedOnce.revision);
      assert.equal(reregistered.updated_at, advancedOnce.updated_at);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
        resolve_steps: 0, overdue_steps: 0,
      });
      await rejectsWith(secondStartup.scheduleResponsibility(responsibilityInput({
        request_id: 'req-weekly-invoice-register-conflict',
        title: 'Different work for the same source.',
      })), 409, 'responsibility_conflict');

      // Several more recurrence slots (Mar 29, Apr 5, Apr 12) pass while the original
      // obligation stays open; each coalesces into it with no replay wake and no moved cursor.
      for (const missedTick of [THIRD_DUE, FOURTH_DUE, '2027-04-12T10:00:00.000000Z']) {
        clock.now = missedTick;
        const coalesced = await secondStartup.tickResponsibilities();
        assert.deepEqual(coalesced.woken, []);
        assert.deepEqual(coalesced.overdue, []);
        assert.deepEqual(coalesced.outstanding, [missedObligation]);
        assert.deepEqual(
          await secondStartup.readResponsibility(P.finch, scheduled.responsibility_id),
          advancedOnce,
        );
        assert.deepEqual(await continuityCounts(pool), {
          responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
          resolve_steps: 0, overdue_steps: 0,
        });
      }

      await rejectsWith(secondStartup.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-wrong-owner',
        obligation_id: missedObligation.obligation_id, actor_participant_id: P.maya,
        resolution_ref: 'review:invoice-register:2027-03-22',
      }), 403, 'owner_required');
      await rejectsWith(secondStartup.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-customer-actor',
        obligation_id: missedObligation.obligation_id, actor_participant_id: P.northbank,
        resolution_ref: 'review:invoice-register:2027-03-22',
      }), 403, 'employee_required');

      // Resolving retains the original obligation and deadline and atomically advances past
      // every absorbed slot (Mar 29, Apr 5, Apr 12) to the first future local-calendar slot.
      clock.now = '2027-04-12T10:01:00.000000Z';
      const resolved = await secondStartup.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-first',
        obligation_id: missedObligation.obligation_id, actor_participant_id: P.finch,
        resolution_ref: 'review:invoice-register:2027-03-22',
      });
      assert.ok(Value.Check(ResponsibilityObligation, resolved));
      assert.equal(resolved.status, 'resolved');
      assert.equal(resolved.occurrence_due_at, FIRST_DUE);
      assert.equal(resolved.deadline, '2027-03-22T21:00:00.000000Z');
      assert.equal(resolved.resolution_ref, 'review:invoice-register:2027-03-22');
      assert.equal(resolved.resolved_at, clock.now);
      assert.equal(resolved.revision, 2);
      const afterResolve = await secondStartup.readResponsibility(P.finch, scheduled.responsibility_id);
      assert.equal(afterResolve.next_due_at, FIFTH_DUE);
      assert.equal(
        afterResolve.next_due_at,
        firstOccurrenceAfter(SECOND_DUE, scheduled.recurrence, 'Europe/London', clock.now),
      );
      assert.equal(afterResolve.revision, 3);
      assert.equal(afterResolve.updated_at, clock.now);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
        resolve_steps: 2, overdue_steps: 0,
      });

      const replayed = await secondStartup.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-first',
        obligation_id: missedObligation.obligation_id, actor_participant_id: P.finch,
        resolution_ref: 'review:invoice-register:2027-03-22',
      });
      assert.deepEqual(replayed, resolved);
      await rejectsWith(secondStartup.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-second',
        obligation_id: missedObligation.obligation_id, actor_participant_id: P.finch,
        resolution_ref: 'review:invoice-register:again',
      }), 409, 'obligation_resolved');

      // No immediate catch-up wake or replay after resolution; the restarted coordinator sees
      // the resolved original obligation and a quiet window until the next future slot.
      clock.now = '2027-04-12T10:05:00.000000Z';
      const restarted = coordinatorAt(pool, clock);
      const quietAfterResolve = await restarted.tickResponsibilities();
      assert.deepEqual(quietAfterResolve.woken, []);
      assert.deepEqual(quietAfterResolve.overdue, []);
      assert.deepEqual(quietAfterResolve.outstanding, []);
      assert.deepEqual(
        await restarted.readResponsibility(P.finch, scheduled.responsibility_id), afterResolve,
      );
      clock.now = '2027-04-18T08:00:00.000000Z';
      const beforeNext = await restarted.tickResponsibilities();
      assert.deepEqual(beforeNext.woken, []);
      assert.deepEqual(beforeNext.outstanding, []);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
        resolve_steps: 2, overdue_steps: 0,
      });
      assert.deepEqual(
        await restarted.listResponsibilityObligations(P.finch, scheduled.responsibility_id),
        [resolved],
      );

      // Exactly one wake when the next future slot (Apr 19) is due.
      clock.now = FIFTH_DUE;
      const nextWake = await restarted.tickResponsibilities();
      assert.equal(nextWake.woken.length, 1);
      const secondObligation = nextWake.woken[0];
      assert.notEqual(secondObligation.obligation_id, missedObligation.obligation_id);
      assert.equal(secondObligation.occurrence_due_at, FIFTH_DUE);
      assert.equal(secondObligation.deadline, '2027-04-19T20:00:00.000000Z');
      assert.equal(secondObligation.status, 'outstanding');
      assert.equal(secondObligation.resolved_at, null);
      assert.deepEqual(nextWake.overdue, []);
      assert.deepEqual(nextWake.outstanding, [secondObligation]);
      const afterNextWake = await restarted.readResponsibility(P.finch, scheduled.responsibility_id);
      assert.equal(afterNextWake.next_due_at, SIXTH_DUE);
      assert.equal(
        afterNextWake.next_due_at,
        nextLocalOccurrence(FIFTH_DUE, scheduled.recurrence, 'Europe/London'),
      );
      assert.equal(afterNextWake.revision, 4);
      assert.equal(queue.deliver(responsibilityWakeItem(secondObligation)).created, true);
      assert.equal(queue.rows.size, 2);
      assert.equal(queue.deliver(responsibilityWakeItem(secondObligation)).created, false);
      assert.equal(queue.rows.size, 2);
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 2, schedule_steps: 1, wake_steps: 2,
        resolve_steps: 2, overdue_steps: 0,
      });

      // Resolving before the next slot arrives preserves the persisted next due.
      clock.now = '2027-04-19T12:00:00.000000Z';
      const resolvedSecond = await restarted.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-second-occurrence',
        obligation_id: secondObligation.obligation_id, actor_participant_id: P.finch,
        resolution_ref: 'review:invoice-register:2027-04-19',
      });
      assert.equal(resolvedSecond.status, 'resolved');
      assert.equal(resolvedSecond.occurrence_due_at, FIFTH_DUE);
      assert.equal(resolvedSecond.deadline, '2027-04-19T20:00:00.000000Z');
      assert.equal(resolvedSecond.resolved_at, clock.now);
      assert.deepEqual(
        await restarted.readResponsibility(P.finch, scheduled.responsibility_id), afterNextWake,
      );
      assert.deepEqual(await continuityCounts(pool), {
        responsibilities: 1, obligations: 2, schedule_steps: 1, wake_steps: 2,
        resolve_steps: 3, overdue_steps: 0,
      });
      st.diagnostic('restart reconstructed same overdue obligation without duplicate wake; resolution skipped three absorbed slots with no catch-up wake; one wake at the next future local-calendar slot');
    });

    await t.test('invalid due time, wrong owner scope, and missing records are rejected', async (st) => {
      await resetP04(pool);
      const clock = { now: '2027-03-22T08:00:00.000000Z' };
      const coordinator = coordinatorAt(pool, clock);
      await seedP04Participants(coordinator);

      await rejectsWith(coordinator.scheduleResponsibility(responsibilityInput({
        request_id: 'req-bad-due', first_due_at: '2027-03-22T08:00:00.000000Z',
      })), 422, 'invalid_due_time');
      await rejectsWith(coordinator.scheduleResponsibility(responsibilityInput({
        request_id: 'req-bad-owner', owner_participant_id: P.northbank,
      })), 403, 'employee_required');
      await rejectsWith(coordinator.scheduleResponsibility(responsibilityInput({
        request_id: 'req-bad-window', response_window_seconds: 0,
      })), 422, 'invalid_input');

      const scheduled = await coordinator.scheduleResponsibility(responsibilityInput({
        request_id: 'req-valid-boundary',
      }));
      assert.ok(Value.Check(Responsibility, scheduled));
      await rejectsWith(
        coordinator.readResponsibility(P.northbank, scheduled.responsibility_id),
        403, 'employee_required',
      );
      await rejectsWith(coordinator.listResponsibilities(P.cinder), 403, 'employee_required');
      await rejectsWith(
        coordinator.readResponsibility(P.finch, '00000000-0000-4000-8000-000000000000'),
        404, 'responsibility_not_found',
      );
      await rejectsWith(
        coordinator.readResponsibilityObligation(P.finch, '00000000-0000-4000-8000-000000000000'),
        404, 'obligation_not_found',
      );
      await rejectsWith(coordinator.resolveResponsibilityObligation({
        v: '1.0', request_id: 'req-resolve-missing',
        obligation_id: '00000000-0000-4000-8000-000000000000',
        actor_participant_id: P.finch, resolution_ref: 'review:missing',
      }), 404, 'obligation_not_found');
      await rejectsWith(coordinator.scheduleResponsibility(responsibilityInput({
        request_id: 'req-valid-boundary',
        title: 'Changed payload under the same request id.',
      })), 409, 'request_conflict');
      st.diagnostic('invalid due time/input/customer owner/scope/missing ids and request conflict rejected');
    });
  });
});
