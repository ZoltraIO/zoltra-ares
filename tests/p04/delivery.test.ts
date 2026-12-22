import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import type { ResponsibilityInput } from '../../packages/contracts/p04.js';
import { P04Coordinator, type P04SourceReader } from '../../packages/p04/coordinator.js';
import {
  DEFAULT_P04_QUEUE_SOURCE,
  P04DeliveryError,
  loadSeatDirectory,
  openRigQueueDeliverer,
  runTickToQueue,
  validateSeatDirectory,
  type QueueCommandRunner,
  type QueueDeliverResult,
  type SeatDestinationMap,
} from '../../packages/p04/delivery.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import {
  responsibilityWakeItem,
  type ResponsibilityWakeItem,
} from '../../packages/p04/schedule.js';
import {
  P04_LAB, P04_ORG_A, P04_P03_LABS, P04_PARTICIPANT as P,
  disposableP04Db, resetP04, seedP04Participants,
} from './fixture.js';

const unusedReader: P04SourceReader = {
  async verifyInvoiceHold() { return { verified: false, detail: 'not_used' }; },
  async verifyTicketReply() { return { verified: false, detail: 'not_used' }; },
};

const FIRST_DUE = '2027-03-22T09:00:00.000000Z';
const SEATS_FILE = fileURLToPath(new URL('../../../config/p04-seats.json', import.meta.url));

function responsibilityInput(overrides: Partial<ResponsibilityInput> = {}): ResponsibilityInput {
  return {
    v: '1.0',
    request_id: 'req-tick-to-queue-invoice-register',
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

function coordinatorAt(pool: Pool, clock: { now: string }): P04Coordinator {
  return new P04Coordinator({
    pool, labId: P04_LAB, reader: unusedReader, p03LabIdsByOrg: P04_P03_LABS,
    clock: () => clock.now,
  });
}

type LocalQueueRow = {
  qitemId: string;
  destinationSession: string;
  summary: string;
  body: string;
  tags: string[];
  priority: string;
  sourceSession: string;
  state: string;
  tsCreated: string;
  tsUpdated: string;
  advisories: Record<string, unknown>[];
};

// Local model of the proven OpenRig queue seam: create is keyed by the stable qitem_id and a
// repeated delivery returns the existing row instead of creating another one.
class LocalQueueSeam {
  readonly rows = new Map<string, LocalQueueRow>();
  readonly calls: Array<{ item: ResponsibilityWakeItem; destination: string; source: string }> = [];

  constructor(private readonly advisoryStatus: string | null = null) {}

  deliver = async ({ item, destination, source }: {
    item: ResponsibilityWakeItem; destination: string; source: string;
  }): Promise<QueueDeliverResult> => {
    this.calls.push({ item, destination, source });
    const existing = this.rows.get(item.qitem_id);
    if (existing) {
      const sameContent = existing.body === item.body && existing.summary === item.summary;
      return {
        row: sameContent
          ? { ...existing }
          : {
            ...existing,
            createWarning: {
              code: 'qitem_body_not_saved',
              message: 'existing row returned unchanged for a different body',
            },
          },
        advisories: existing.advisories,
        stderr: '',
      };
    }
    const advisories: Record<string, unknown>[] = this.advisoryStatus === null ? [] : [{
      code: 'destination_status',
      status: this.advisoryStatus,
      destinationSession: destination,
      availableDestinations: [],
      message: this.advisoryStatus === 'missing'
        ? 'No local rig; no live seat by this name. The row keeps the exact destination.'
        : 'Destination advisory.',
    }];
    const row: LocalQueueRow = {
      qitemId: item.qitem_id,
      destinationSession: destination,
      summary: item.summary,
      body: item.body,
      tags: [...item.tags],
      priority: 'routine',
      sourceSession: source,
      state: 'pending',
      tsCreated: '2027-03-22T09:00:00.000Z',
      tsUpdated: '2027-03-22T09:00:00.000Z',
      advisories,
    };
    this.rows.set(item.qitem_id, row);
    return { row: { ...row }, advisories, stderr: '' };
  };
}

async function deliveryCounts(pool: Pool) {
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

test('P04 tick-to-queue delivers due outstanding work once and recovers interrupted delivery', async () => {
  await disposableP04Db(async (pool: Pool) => {
    await resetP04(pool);
    await migrateP04(pool);
    const clock = { now: '2027-03-22T08:00:00.000000Z' };
    const coordinator = coordinatorAt(pool, clock);
    await seedP04Participants(coordinator);
    const seats = await loadSeatDirectory(SEATS_FILE);
    assert.deepEqual({ ...seats }, {
      'maya-brooks': 'desk-support@copperline',
      'imani-reed': 'desk-finance@copperline',
      'finch-billing': 'desk-billing@copperline',
    });
    const scheduled = await coordinator.scheduleResponsibility(responsibilityInput());

    const queue = new LocalQueueSeam('missing');
    const quiet = await runTickToQueue({ coordinator, seats, deliver: queue.deliver });
    assert.equal(quiet.ok, true);
    assert.equal(quiet.status, 'ok');
    assert.deepEqual(quiet.tick.woken, []);
    assert.deepEqual(quiet.tick.outstanding, []);
    assert.deepEqual(quiet.deliveries, []);
    assert.deepEqual(quiet.warnings, []);
    assert.deepEqual(quiet.errors, []);
    assert.equal(queue.calls.length, 0);
    assert.equal(queue.rows.size, 0);
    assert.deepEqual(await deliveryCounts(pool), {
      responsibilities: 1, obligations: 0, schedule_steps: 1, wake_steps: 0,
      resolve_steps: 0, overdue_steps: 0,
    });

    // The tick transaction commits the obligation before queue delivery starts. An interruption
    // here loses neither the obligation nor the wake; the next run reconstructs the same item.
    clock.now = FIRST_DUE;
    const interrupted = await runTickToQueue({
      coordinator: coordinatorAt(pool, clock),
      seats,
      deliver: async () => {
        throw new P04DeliveryError('queue_delivery_failed', 'simulated_interruption_after_commit');
      },
    });
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.status, 'error');
    assert.equal(interrupted.tick.woken.length, 1);
    const obligation = interrupted.tick.woken[0];
    assert.equal(interrupted.tick.outstanding.length, 1);
    assert.deepEqual(interrupted.deliveries, []);
    assert.equal(interrupted.errors.length, 1);
    assert.equal(interrupted.errors[0].code, 'queue_delivery_failed');
    assert.match(interrupted.errors[0].detail, /simulated_interruption_after_commit/);
    assert.equal(interrupted.errors[0].obligation_id, obligation.obligation_id);
    assert.equal(interrupted.errors[0].queue_item_id, obligation.queue_item_id);
    assert.equal(interrupted.errors[0].destination, 'desk-billing@copperline');
    assert.equal(queue.rows.size, 0);
    assert.deepEqual(await deliveryCounts(pool), {
      responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
      resolve_steps: 0, overdue_steps: 0,
    });
    const committed = await coordinatorAt(pool, clock).readResponsibilityObligation(
      P.finch, obligation.obligation_id,
    );
    assert.equal(committed.status, 'outstanding');

    // A restarted coordinator delivers the persisted outstanding obligation through the stable
    // item id; the destination advisory is visible and the row is not business completion.
    clock.now = '2027-03-22T10:00:00.000000Z';
    const restarted = coordinatorAt(pool, clock);
    const recovered = await runTickToQueue({ coordinator: restarted, seats, deliver: queue.deliver });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, 'ok');
    assert.deepEqual(recovered.tick.woken, []);
    assert.equal(recovered.tick.outstanding.length, 1);
    assert.deepEqual(recovered.tick.outstanding[0], committed);
    assert.equal(recovered.deliveries.length, 1);
    const delivered = recovered.deliveries[0];
    assert.equal(delivered.obligation_id, obligation.obligation_id);
    assert.equal(delivered.queue_item_id, obligation.queue_item_id);
    assert.equal(delivered.destination, 'desk-billing@copperline');
    assert.equal(delivered.status, 'queued');
    assert.equal(delivered.destination_status, 'missing');
    assert.equal(delivered.queue_state, 'pending');
    assert.equal(delivered.business_completion, false);
    assert.equal(delivered.returned.qitemId, obligation.queue_item_id);
    assert.equal(delivered.returned.body_sha256.length, 64);
    assert.equal(recovered.warnings.length, 1);
    assert.equal(recovered.warnings[0].code, 'destination_status');
    assert.equal(recovered.warnings[0].status, 'missing');
    assert.match(recovered.warnings[0].message ?? '', /row keeps the exact destination/);
    assert.equal(queue.rows.size, 1);
    assert.equal(queue.calls.length, 1);
    assert.deepEqual(queue.calls[0].item, responsibilityWakeItem(committed));
    assert.equal(queue.calls[0].destination, 'desk-billing@copperline');
    assert.equal(queue.calls[0].source, DEFAULT_P04_QUEUE_SOURCE);
    assert.deepEqual(await deliveryCounts(pool), {
      responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
      resolve_steps: 0, overdue_steps: 0,
    });
    assert.equal(
      (await restarted.readResponsibilityObligation(P.finch, obligation.obligation_id)).status,
      'outstanding',
    );

    // Repeating the tick reuses the same stable queue item and creates no new wake or row.
    clock.now = '2027-03-22T12:00:00.000000Z';
    const repeated = await runTickToQueue({
      coordinator: coordinatorAt(pool, clock), seats, deliver: queue.deliver,
    });
    assert.equal(repeated.ok, true);
    assert.deepEqual(repeated.tick.woken, []);
    assert.equal(repeated.tick.outstanding.length, 1);
    assert.equal(repeated.deliveries.length, 1);
    assert.equal(repeated.deliveries[0].queue_item_id, obligation.queue_item_id);
    assert.equal(repeated.deliveries[0].business_completion, false);
    assert.equal(queue.rows.size, 1);
    assert.equal(queue.calls.length, 2);
    assert.deepEqual(await deliveryCounts(pool), {
      responsibilities: 1, obligations: 1, schedule_steps: 1, wake_steps: 1,
      resolve_steps: 0, overdue_steps: 0,
    });

    // A closed/done queue row does not resolve the durable P04 obligation.
    queue.rows.get(obligation.queue_item_id)!.state = 'done';
    const closedQueue = await runTickToQueue({
      coordinator: coordinatorAt(pool, clock), seats, deliver: queue.deliver,
    });
    assert.equal(closedQueue.ok, true);
    assert.equal(closedQueue.deliveries[0].queue_state, 'done');
    assert.equal(closedQueue.deliveries[0].business_completion, false);
    assert.equal(
      (await coordinatorAt(pool, clock).readResponsibilityObligation(P.finch, obligation.obligation_id)).status,
      'outstanding',
    );

    // Missing seat configuration is visible and does not call the queue seam.
    const noSeat = await runTickToQueue({
      coordinator: coordinatorAt(pool, clock),
      seats: validateSeatDirectory({}),
      deliver: queue.deliver,
    });
    assert.equal(noSeat.ok, false);
    assert.deepEqual(noSeat.deliveries, []);
    assert.equal(noSeat.errors.length, 1);
    assert.equal(noSeat.errors[0].code, 'seat_destination_missing');
    assert.equal(noSeat.errors[0].destination, null);
    assert.equal(queue.calls.length, 3);

    // A returned row addressed somewhere else is a visible mismatch, not a successful delivery.
    queue.rows.get(obligation.queue_item_id)!.destinationSession = 'desk-support@copperline';
    const mismatched = await runTickToQueue({
      coordinator: coordinatorAt(pool, clock), seats, deliver: queue.deliver,
    });
    assert.equal(mismatched.ok, false);
    assert.deepEqual(mismatched.deliveries, []);
    assert.equal(mismatched.errors.length, 1);
    assert.equal(mismatched.errors[0].code, 'destination_mismatch');
    assert.match(mismatched.errors[0].detail, /desk-support@copperline/);
    assert.equal(
      (await coordinatorAt(pool, clock).readResponsibilityObligation(P.finch, obligation.obligation_id)).status,
      'outstanding',
    );

    // A same-id row with changed content returns a create warning; it is visible and not accepted.
    queue.rows.get(obligation.queue_item_id)!.destinationSession = 'desk-billing@copperline';
    queue.rows.get(obligation.queue_item_id)!.body = 'different stored body';
    const conflict = await runTickToQueue({
      coordinator: coordinatorAt(pool, clock), seats, deliver: queue.deliver,
    });
    assert.equal(conflict.ok, false);
    assert.deepEqual(conflict.deliveries, []);
    assert.equal(conflict.errors.length, 1);
    assert.equal(conflict.errors[0].code, 'queue_item_conflict');
    assert.match(conflict.errors[0].detail, /qitem_body_not_saved/);
    assert.equal(queue.rows.size, 1);
    assert.equal(scheduled.next_due_at, FIRST_DUE);
  });
});

test('OpenRig queue deliverer uses the proven create seam and surfaces failures', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'ares-p04-delivery-test-'));
  try {
    const item: ResponsibilityWakeItem = {
      qitem_id: 'qitem-p04-00000000-0000-4000-8000-000000000001',
      summary: 'Review the weekly invoice register.',
      body: 'Scheduled Copperline responsibility\n\nStable body for the deliverer test.\n',
      tags: ['p04', 'scheduled-responsibility'],
    };
    const destination = 'desk-billing@copperline';
    let runnerCalled = false;
    let capturedArgv: string[] = [];
    let capturedBody = '';
    let capturedBodyPath = '';
    const runner: QueueCommandRunner = async (argv) => {
      runnerCalled = true;
      capturedArgv = argv;
      const bodyPath = argv[argv.indexOf('--body-file') + 1];
      capturedBodyPath = bodyPath;
      capturedBody = await readFile(bodyPath, 'utf8');
      const id = argv[argv.indexOf('--id') + 1];
      const destinationArg = argv[argv.indexOf('--destination') + 1];
      const summary = argv[argv.indexOf('--summary') + 1];
      const tags = argv[argv.indexOf('--tags') + 1].split(',');
      const source = argv[argv.indexOf('--source') + 1];
      return {
        code: 0,
        stdout: JSON.stringify({
          qitemId: id,
          destinationSession: destinationArg,
          summary,
          body: capturedBody,
          tags,
          priority: 'routine',
          sourceSession: source,
          state: 'pending',
          tsCreated: '2027-03-22T09:00:00.000Z',
          tsUpdated: '2027-03-22T09:00:00.000Z',
          lastNudgeAttempt: null,
          advisories: [{
            code: 'destination_status',
            status: 'missing',
            destinationSession: destinationArg,
            availableDestinations: [],
            message: 'No local rig; no live seat by this name. The row keeps the exact destination.',
          }],
        }),
        stderr: 'Destination status: no local rig; row keeps destination.\n',
        signal: null,
        error: null,
      };
    };
    const deliver = openRigQueueDeliverer({ rigBin: '/pinned/rig', runner, tempRoot });
    const result = await deliver({
      item, destination, source: DEFAULT_P04_QUEUE_SOURCE,
    });
    assert.equal(runnerCalled, true);
    assert.deepEqual(capturedArgv.slice(0, 3), ['/pinned/rig', 'queue', 'create']);
    assert.equal(capturedArgv[capturedArgv.indexOf('--id') + 1], item.qitem_id);
    assert.equal(capturedArgv[capturedArgv.indexOf('--destination') + 1], destination);
    assert.equal(capturedArgv[capturedArgv.indexOf('--summary') + 1], item.summary);
    assert.equal(capturedArgv[capturedArgv.indexOf('--tags') + 1], 'p04,scheduled-responsibility');
    assert.equal(capturedArgv[capturedArgv.indexOf('--priority') + 1], 'routine');
    assert.equal(capturedArgv[capturedArgv.indexOf('--source') + 1], DEFAULT_P04_QUEUE_SOURCE);
    assert.equal(capturedArgv.includes('--no-nudge'), true);
    assert.equal(capturedArgv.includes('--json'), true);
    assert.equal(capturedArgv[capturedArgv.length - 1], '--json');
    assert.equal(capturedBody, item.body);
    assert.equal(existsSync(capturedBodyPath), false);
    assert.equal(result.row.qitemId, item.qitem_id);
    assert.equal(result.advisories.length, 1);
    assert.equal(result.advisories[0].status, 'missing');

    const failure = openRigQueueDeliverer({
      rigBin: '/pinned/rig',
      runner: async () => ({
        code: 1, stdout: '', stderr: 'queue unavailable\n', signal: null, error: null,
      }),
      tempRoot,
    });
    await assert.rejects(failure({ item, destination, source: DEFAULT_P04_QUEUE_SOURCE }), (error) => {
      assert.ok(error instanceof P04DeliveryError);
      assert.equal(error.code, 'queue_delivery_failed');
      assert.match(error.message, /queue unavailable/);
      return true;
    });

    const badJson = openRigQueueDeliverer({
      rigBin: '/pinned/rig',
      runner: async () => ({
        code: 0, stdout: 'not-json', stderr: '', signal: null, error: null,
      }),
      tempRoot,
    });
    await assert.rejects(badJson({ item, destination, source: DEFAULT_P04_QUEUE_SOURCE }), (error) => {
      assert.ok(error instanceof P04DeliveryError);
      assert.equal(error.code, 'queue_response_invalid');
      return true;
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('P04 seat directory rejects malformed configuration and supplies the native seats', async () => {
  assert.deepEqual({ ...validateSeatDirectory({}) }, {});
  for (const invalid of [
    null,
    [],
    { 'finch-billing': 'not-a-seat' },
    { 'bad id': 'desk-billing@copperline' },
    { 'finch-billing': 42 },
  ]) {
    assert.throws(() => validateSeatDirectory(invalid), (error) => {
      assert.ok(error instanceof P04DeliveryError);
      assert.equal(error.code, 'invalid_seat_directory');
      return true;
    });
  }
  await assert.rejects(loadSeatDirectory(join(tmpdir(), 'missing-ares-p04-seats.json')), (error) => {
    assert.ok(error instanceof P04DeliveryError);
    assert.equal(error.code, 'seat_directory_unavailable');
    return true;
  });
  const seats: SeatDestinationMap = await loadSeatDirectory(SEATS_FILE);
  assert.deepEqual({ ...seats }, {
    'maya-brooks': 'desk-support@copperline',
    'imani-reed': 'desk-finance@copperline',
    'finch-billing': 'desk-billing@copperline',
  });
});
