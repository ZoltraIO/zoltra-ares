import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { P04Coordinator, type P04SourceReader } from '../../packages/p04/coordinator.js';
import {
  DEFAULT_P04_QUEUE_SOURCE,
  P04DeliveryError,
  loadSeatDirectory,
  openRigQueueDeliverer,
  runTickToQueue,
  type SeatDestinationMap,
} from '../../packages/p04/delivery.js';
import { P04Error } from '../../packages/p04/errors.js';

const DEFAULT_SEATS_FILE = fileURLToPath(
  new URL('../../../config/p04-seats.json', import.meta.url),
);
const P04_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

const unavailableReader: P04SourceReader = {
  async verifyInvoiceHold() {
    throw new Error('source_readback_not_used_by_tick_to_queue');
  },
  async verifyTicketReply() {
    throw new Error('source_readback_not_used_by_tick_to_queue');
  },
};

type CliOptions = {
  dbSocket: string;
  dbPort: number;
  dbUser: string;
  dbName: string;
  labId: string;
  rigBin: string;
  seatsFile: string;
  source: string;
};

class CliError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'CliError';
  }
}

function parseArgs(argv: string[]): CliOptions {
  const allowed = new Set([
    'db-socket', 'db-port', 'db-user', 'db-name', 'lab-id', 'rig-bin', 'seats-file', 'source',
  ]);
  if (argv.length % 2 !== 0) throw new CliError('invalid_arguments');
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag.startsWith('--') || value.length === 0) throw new CliError('invalid_arguments');
    const name = flag.slice(2);
    if (!allowed.has(name) || Object.hasOwn(values, name)) {
      throw new CliError('invalid_arguments');
    }
    values[name] = value;
  }
  for (const required of ['db-socket', 'db-port', 'db-user', 'db-name', 'lab-id', 'rig-bin']) {
    if (!Object.hasOwn(values, required)) throw new CliError('invalid_arguments');
  }
  const port = Number(values['db-port']);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliError('invalid_arguments');
  }
  if (!P04_ID_PATTERN.test(values['lab-id'])) throw new CliError('invalid_arguments');
  const source = values.source ?? DEFAULT_P04_QUEUE_SOURCE;
  if (/\s/.test(source) || source.length > 120) throw new CliError('invalid_arguments');
  return {
    dbSocket: values['db-socket'],
    dbPort: port,
    dbUser: values['db-user'],
    dbName: values['db-name'],
    labId: values['lab-id'],
    rigBin: values['rig-bin'],
    seatsFile: values['seats-file'] ?? DEFAULT_SEATS_FILE,
    source,
  };
}

function reportFailure(code: string, detail: string): void {
  console.error(JSON.stringify({
    v: '1.0',
    operation: 'tick_to_queue',
    ok: false,
    status: 'error',
    tick: null,
    deliveries: [],
    warnings: [],
    errors: [{
      code,
      detail,
      queue_item_id: null,
      obligation_id: null,
      owner_participant_id: null,
      destination: null,
    }],
  }));
}

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof CliError ? error.code : 'invalid_arguments';
    reportFailure(code, 'invalid tick-to-queue arguments');
    return 1;
  }

  let seats: SeatDestinationMap;
  let deliver: ReturnType<typeof openRigQueueDeliverer>;
  try {
    seats = await loadSeatDirectory(options.seatsFile);
    deliver = openRigQueueDeliverer({ rigBin: options.rigBin });
  } catch (error) {
    const code = error instanceof P04DeliveryError ? error.code : 'invalid_seat_directory';
    const detail = error instanceof Error ? error.message : 'invalid seat configuration';
    reportFailure(code, detail);
    return 1;
  }

  const pool = new pg.Pool({
    host: options.dbSocket,
    port: options.dbPort,
    user: options.dbUser,
    database: options.dbName,
    password: '',
    ssl: false,
    options: '-c search_path=public -c timezone=UTC',
  });
  try {
    const coordinator = new P04Coordinator({
      pool,
      labId: options.labId,
      reader: unavailableReader,
      p03LabIdsByOrg: {},
    });
    const result = await runTickToQueue({
      coordinator,
      seats,
      deliver,
      source: options.source,
    });
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  } catch (error) {
    const code = error instanceof P04Error ? error.code : 'tick_failed';
    const detail = error instanceof Error ? error.message : String(error);
    reportFailure(code, detail);
    return 1;
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  process.exitCode = await main();
}
