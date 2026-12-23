// P12 external activity source process: on its own timer it creates a new
// synthetic source record and uploads it through the real local connector
// unix-socket client with a durable cursor checkpoint. It never touches the
// database directly; when the API restarts it keeps retrying the same cursor.
import { appendJsonLine, activityRecord, gitBranch, gitRevision, gitTree, readJsonFile,
  type ActivityProcessConfig } from './common.js';
import { localConnector, readCheckpoint } from '../connector/local.js';

function fail(reason: string, detail?: unknown): never {
  console.error(JSON.stringify({ status: 'failed', process: 'p12-activity', reason, detail }));
  process.exit(1);
}

const configPath = process.argv[2];
if (!configPath) fail('config_path_required');
const config = readJsonFile<ActivityProcessConfig>(configPath);
const revision = gitRevision();
const tree = gitTree();
const branch = gitBranch();

function log(entry: Record<string, unknown>): void {
  appendJsonLine(config.logPath, {
    v: '1.0', process: 'p12-activity', label: config.label, pid: process.pid,
    git_revision: revision, at: new Date().toISOString(), ...entry,
  });
}

let stopped = false;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

try {
  const saved = await readCheckpoint(config.checkpointDir);
  const startCursor = (saved?.accepted_cursor ?? 0) + 1;
  const client = await localConnector(config.socketDir, config.checkpointDir, config.token);
  log({
    event: 'started', git_tree: tree, git_branch: branch,
    checkpoint_dir: config.checkpointDir, start_cursor: startCursor,
    interval_ms: config.intervalMs,
  });
  console.log('P12_ACTIVITY_READY ' + JSON.stringify({
    v: '1.0', pid: process.pid, label: config.label, git_revision: revision,
    git_tree: tree, git_branch: branch, start_cursor: startCursor,
    log_path: config.logPath, checkpoint_dir: config.checkpointDir,
    interval_ms: config.intervalMs, started_at: new Date().toISOString(),
  }));

  let nextCursor = startCursor;
  type PendingRecord = { cursor: number; record: ReturnType<typeof activityRecord> };
  let pending: PendingRecord | null = null;

  const stop = (signal: string) => {
    if (stopped) return;
    stopped = true;
    try {
      log({ event: 'stopped', signal, next_cursor: nextCursor });
    } catch { /* best effort on shutdown */ }
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  while (!stopped) {
    const current: PendingRecord = pending ?? { cursor: nextCursor, record: activityRecord(nextCursor) };
    pending = current;
    try {
      const ack = await client.upload(
        { v: '1.0', cursor: current.cursor, record: current.record },
        AbortSignal.timeout(1500),
      );
      log({
        event: 'accepted', cursor: current.cursor,
        accepted_cursor: ack.accepted_cursor, duplicate: ack.duplicate,
        observation_ref: ack.observation.ref, received_at: ack.observation.received_at,
      });
      nextCursor = current.cursor + 1;
      pending = null;
    } catch (error) {
      log({
        event: 'retry', cursor: current.cursor,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!stopped) await delay(config.intervalMs);
  }
} catch (error) {
  await fail('activity_failed', error instanceof Error ? error.message : String(error));
}
