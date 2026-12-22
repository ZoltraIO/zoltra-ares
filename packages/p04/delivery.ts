import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResponsibilityTickResult } from '../contracts/p04.js';
import { P04Error } from './errors.js';
import { responsibilityWakeItem, type ResponsibilityWakeItem } from './schedule.js';

export const DEFAULT_P04_QUEUE_SOURCE = 'ares-p04-tick-to-queue@external';
export const P04_QUEUE_PRIORITY = 'routine';

const P04_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const SEAT_DESTINATION_PATTERN = /^[a-z0-9][a-z0-9_-]*@[a-z0-9][a-z0-9_-]*$/i;

export class P04DeliveryError extends Error {
  constructor(readonly code: string, readonly detail: string = code) {
    super(detail);
    this.name = 'P04DeliveryError';
  }
}

export type SeatDestinationMap = Readonly<Record<string, string>>;

export type QueueDeliverRequest = {
  item: ResponsibilityWakeItem;
  destination: string;
  source: string;
};

export type QueueDeliverResult = {
  row: Record<string, unknown>;
  advisories: Record<string, unknown>[];
  stderr: string;
};

export type QueueDeliverer = (request: QueueDeliverRequest) => Promise<QueueDeliverResult>;

export type QueueCommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  error: string | null;
};

export type QueueCommandRunner = (argv: string[]) => Promise<QueueCommandResult>;

export type TickToQueueDelivery = {
  obligation_id: string;
  queue_item_id: string;
  owner_participant_id: string;
  destination: string;
  status: 'queued';
  destination_status: string;
  destination_advisory: Record<string, unknown> | null;
  queue_state: string | null;
  business_completion: false;
  returned: {
    qitemId: unknown;
    destinationSession: unknown;
    summary: unknown;
    tags: unknown;
    priority: unknown;
    sourceSession: unknown;
    state: unknown;
    tsCreated: unknown;
    tsUpdated: unknown;
    body_sha256: string;
  };
};

export type TickToQueueWarning = {
  code: string;
  status: string | null;
  queue_item_id: string;
  destination: string;
  message: string | null;
};

export type TickToQueueError = {
  code: string;
  detail: string;
  queue_item_id: string | null;
  obligation_id: string | null;
  owner_participant_id: string | null;
  destination: string | null;
};

export type TickToQueueResult = {
  v: '1.0';
  operation: 'tick_to_queue';
  ok: boolean;
  status: 'ok' | 'error';
  tick: ResponsibilityTickResult;
  deliveries: TickToQueueDelivery[];
  warnings: TickToQueueWarning[];
  errors: TickToQueueError[];
};

export type ResponsibilityTicker = {
  tickResponsibilities(): Promise<ResponsibilityTickResult>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function validDestination(value: string): boolean {
  return SEAT_DESTINATION_PATTERN.test(value);
}

// Seat destinations are deployment addresses from the existing Copperline rig
// (`deploy/p04/rig/rig.yaml` and the role cards), kept outside participant business records.
export function validateSeatDirectory(value: unknown): SeatDestinationMap {
  if (!isRecord(value)) {
    throw new P04DeliveryError('invalid_seat_directory', 'seat map must be a JSON object');
  }
  const seats: Record<string, string> = Object.create(null);
  for (const [owner, destination] of Object.entries(value)) {
    if (!P04_ID_PATTERN.test(owner)) {
      throw new P04DeliveryError(
        'invalid_seat_directory',
        `invalid owner participant id in seat map: ${JSON.stringify(owner)}`,
      );
    }
    if (typeof destination !== 'string' || !validDestination(destination)) {
      throw new P04DeliveryError(
        'invalid_seat_directory',
        `invalid seat destination for ${owner}`,
      );
    }
    seats[owner] = destination;
  }
  return seats;
}

export async function loadSeatDirectory(path: string): Promise<SeatDestinationMap> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new P04DeliveryError('seat_directory_unavailable', 'seat map file could not be read');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new P04DeliveryError('invalid_seat_directory', 'seat map file is not valid JSON');
  }
  return validateSeatDirectory(parsed);
}

function runRigCommand(argv: string[]): Promise<QueueCommandResult> {
  const [program, ...args] = argv;
  return new Promise((resolve) => {
    if (!program) {
      resolve({ code: null, stdout: '', stderr: '', signal: null, error: 'missing_command' });
      return;
    }
    execFile(
      program,
      args,
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const err = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!error) {
          resolve({ code: 0, stdout: out, stderr: err, signal: null, error: null });
          return;
        }
        const errno = error as NodeJS.ErrnoException & {
          signal?: NodeJS.Signals | null;
        };
        const exitCode = typeof errno.code === 'number' ? errno.code : null;
        const detail = exitCode !== null
          ? null
          : String(errno.code ?? errno.message);
        resolve({
          code: exitCode,
          stdout: out,
          stderr: err,
          signal: errno.signal ?? null,
          error: detail,
        });
      },
    );
  });
}

// Native OpenRig queue delivery for one already-persisted obligation. The stable queue item id
// makes the create retry-safe; destination advisories are returned rather than hidden.
export function openRigQueueDeliverer(options: {
  rigBin: string;
  runner?: QueueCommandRunner;
  tempRoot?: string;
}): QueueDeliverer {
  if (typeof options.rigBin !== 'string' || options.rigBin.trim().length === 0) {
    throw new P04DeliveryError('invalid_rig_bin', 'rig command path is required');
  }
  const runner = options.runner ?? runRigCommand;
  return async ({ item, destination, source }) => {
    const parent = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'ares-p04-queue-'));
    const bodyPath = join(parent, 'body.md');
    try {
      const fd = await open(
        bodyPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        await fd.writeFile(item.body, 'utf8');
      } finally {
        await fd.close();
      }
      const argv = [
        options.rigBin,
        'queue',
        'create',
        '--id', item.qitem_id,
        '--destination', destination,
        '--body-file', bodyPath,
        '--summary', item.summary,
        '--tags', item.tags.join(','),
        '--priority', P04_QUEUE_PRIORITY,
        '--source', source,
        '--no-nudge',
        '--json',
      ];
      const result = await runner(argv);
      if (result.code !== 0) {
        const reason = result.error ?? `exit_${result.code ?? result.signal ?? 'unknown'}`;
        const stderr = result.stderr.trim().slice(0, 500);
        throw new P04DeliveryError(
          'queue_delivery_failed',
          stderr.length > 0 ? `${reason}: ${stderr}` : reason,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout.trim());
      } catch {
        throw new P04DeliveryError(
          'queue_response_invalid',
          'rig queue create did not return JSON',
        );
      }
      if (!isRecord(parsed)) {
        throw new P04DeliveryError(
          'queue_response_invalid',
          'rig queue create returned a non-object result',
        );
      }
      const advisories = Array.isArray(parsed.advisories)
        ? parsed.advisories.filter(isRecord)
        : [];
      return { row: parsed, advisories, stderr: result.stderr };
    } finally {
      await rm(parent, { recursive: true, force: true }).catch(() => {});
    }
  };
}

function validateReturnedRow(
  row: Record<string, unknown>,
  item: ResponsibilityWakeItem,
  destination: string,
): void {
  if (row.createWarning !== undefined && row.createWarning !== null) {
    const warning = isRecord(row.createWarning) ? row.createWarning : {};
    const code = typeof warning.code === 'string' ? warning.code : 'queue_create_warning';
    const message = typeof warning.message === 'string'
      ? warning.message
      : 'queue create returned an existing row with a warning';
    throw new P04DeliveryError('queue_item_conflict', `${code}: ${message}`);
  }
  if (row.qitemId !== item.qitem_id) {
    throw new P04DeliveryError(
      'queue_item_mismatch',
      `expected queue item ${item.qitem_id}, received ${String(row.qitemId)}`,
    );
  }
  if (row.destinationSession !== destination) {
    throw new P04DeliveryError(
      'destination_mismatch',
      `expected destination ${destination}, received ${String(row.destinationSession)}`,
    );
  }
  const tags = Array.isArray(row.tags) && row.tags.every((tag) => typeof tag === 'string')
    ? row.tags as string[]
    : null;
  const tagsMatch = tags !== null && tags.length === item.tags.length &&
    tags.every((tag, index) => tag === item.tags[index]);
  if (row.summary !== item.summary || row.body !== item.body || !tagsMatch ||
      row.priority !== P04_QUEUE_PRIORITY) {
    throw new P04DeliveryError(
      'queue_content_mismatch',
      'returned queue row does not match the stable wake item',
    );
  }
}

// Thin tick-to-queue flow: tick durable schedules, then deliver every still-outstanding
// obligation by its stable queue item id. Re-delivery after an interrupted run targets the
// same OpenRig row; queue acceptance is never recorded as business completion.
export async function runTickToQueue(options: {
  coordinator: ResponsibilityTicker;
  seats: SeatDestinationMap;
  deliver: QueueDeliverer;
  source?: string;
}): Promise<TickToQueueResult> {
  const source = options.source ?? DEFAULT_P04_QUEUE_SOURCE;
  const tick = await options.coordinator.tickResponsibilities();
  const deliveries: TickToQueueDelivery[] = [];
  const warnings: TickToQueueWarning[] = [];
  const errors: TickToQueueError[] = [];

  for (const obligation of tick.outstanding) {
    const item = responsibilityWakeItem(obligation);
    const hasSeat = Object.hasOwn(options.seats, obligation.owner_participant_id);
    const rawDestination = hasSeat ? options.seats[obligation.owner_participant_id] : undefined;
    if (!hasSeat) {
      errors.push({
        code: 'seat_destination_missing',
        detail: `no native seat destination configured for ${obligation.owner_participant_id}`,
        queue_item_id: item.qitem_id,
        obligation_id: obligation.obligation_id,
        owner_participant_id: obligation.owner_participant_id,
        destination: null,
      });
      continue;
    }
    if (typeof rawDestination !== 'string' || !validDestination(rawDestination)) {
      errors.push({
        code: 'seat_destination_invalid',
        detail: `invalid native seat destination for ${obligation.owner_participant_id}`,
        queue_item_id: item.qitem_id,
        obligation_id: obligation.obligation_id,
        owner_participant_id: obligation.owner_participant_id,
        destination: typeof rawDestination === 'string' ? rawDestination : null,
      });
      continue;
    }
    const destination = rawDestination;
    try {
      const delivered = await options.deliver({ item, destination, source });
      validateReturnedRow(delivered.row, item, destination);
      const destinationAdvisory = delivered.advisories.find(
        (advisory) => advisory.code === 'destination_status',
      ) ?? null;
      const destinationStatus = typeof destinationAdvisory?.status === 'string'
        ? destinationAdvisory.status
        : 'not_reported';
      for (const advisory of delivered.advisories) {
        warnings.push({
          code: typeof advisory.code === 'string' ? advisory.code : 'openrig_advisory',
          status: typeof advisory.status === 'string' ? advisory.status : null,
          queue_item_id: item.qitem_id,
          destination,
          message: typeof advisory.message === 'string' ? advisory.message : null,
        });
      }
      deliveries.push({
        obligation_id: obligation.obligation_id,
        queue_item_id: item.qitem_id,
        owner_participant_id: obligation.owner_participant_id,
        destination,
        status: 'queued',
        destination_status: destinationStatus,
        destination_advisory: destinationAdvisory,
        queue_state: typeof delivered.row.state === 'string' ? delivered.row.state : null,
        business_completion: false,
        returned: {
          qitemId: delivered.row.qitemId,
          destinationSession: delivered.row.destinationSession,
          summary: delivered.row.summary,
          tags: delivered.row.tags,
          priority: delivered.row.priority,
          sourceSession: delivered.row.sourceSession ?? null,
          state: delivered.row.state ?? null,
          tsCreated: delivered.row.tsCreated ?? null,
          tsUpdated: delivered.row.tsUpdated ?? null,
          body_sha256: sha256Text(typeof delivered.row.body === 'string' ? delivered.row.body : ''),
        },
      });
    } catch (error) {
      const code = error instanceof P04DeliveryError
        ? error.code
        : (error instanceof P04Error ? error.code : 'queue_delivery_failed');
      const detail = error instanceof Error ? error.message : String(error);
      errors.push({
        code,
        detail,
        queue_item_id: item.qitem_id,
        obligation_id: obligation.obligation_id,
        owner_participant_id: obligation.owner_participant_id,
        destination,
      });
    }
  }

  return {
    v: '1.0',
    operation: 'tick_to_queue',
    ok: errors.length === 0,
    status: errors.length === 0 ? 'ok' : 'error',
    tick,
    deliveries,
    warnings,
    errors,
  };
}
