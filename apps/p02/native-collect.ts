// Native lab sensor collector CLI. Reads deployed lab systems through their
// supported read interfaces and uploads redacted native observation records to
// the hosted lab ingress using the per-source scoped bearer token. Each source
// owns one private checkpoint directory; a restart resumes at the durable
// cursor and never renumbers the stream.
import { configuredHttpsConnector } from '../connector/local.js';
import {
  collectNativeSource, loadNativeConfig, NATIVE_SOURCES, type NativeSourceName,
} from '../connector/native-sources.js';
import { syncAndReportRead } from '../connector/native-sensors.js';
import {
  safeCollectorFailure, safeCollectorReason, safeSourceFailureReason,
} from '../connector/source-failure.js';

function report(payload: object) {
  console.log(JSON.stringify(payload));
}

function parseArgs(args: string[]) {
  let configPath: string | undefined;
  let dryRun = false;
  const selected: NativeSourceName[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--source') {
      const name = args[index + 1];
      if (!name || !(NATIVE_SOURCES as readonly string[]).includes(name)) throw new Error('invalid_settings');
      selected.push(name as NativeSourceName);
      index += 1;
      continue;
    }
    if (arg.startsWith('--') || configPath !== undefined) throw new Error('invalid_settings');
    configPath = arg;
  }
  if (!configPath || !configPath.startsWith('/')) throw new Error('invalid_settings');
  return { configPath, dryRun, selected: selected.length ? [...new Set(selected)] : [...NATIVE_SOURCES] };
}

function summary(stream: {
  records: Array<{ operation: string; native_id: string }>; acknowledged?: string[];
}) {
  const operations: Record<string, number> = {};
  for (const item of stream.records) operations[item.operation] = (operations[item.operation] ?? 0) + 1;
  return {
    total: stream.records.length,
    first_native_id: stream.records[0]?.native_id ?? null,
    last_native_id: stream.records.at(-1)?.native_id ?? null,
    operations,
    acknowledged: stream.acknowledged ?? [],
  };
}

async function main() {
  const { configPath, dryRun, selected } = parseArgs(process.argv.slice(2));
  const config = await loadNativeConfig(configPath);
  let failed = false;
  for (const source of selected) {
    const sourceConfig = config.sources[source];
    try {
      if (!sourceConfig) throw new Error('source_not_configured');
      const stream = await collectNativeSource(source, config);
      const counts = summary(stream);
      if (dryRun) {
        report({ status: 'dry_run', source, ...counts });
        continue;
      }
      const client = await configuredHttpsConnector(
        config.origin, sourceConfig.state_dir, sourceConfig.token);
      const { result, read } = await syncAndReportRead(client, sourceConfig.state_dir, stream);
      report({
        status: 'uploaded', source, ...counts,
        uploaded: result.uploaded, skipped: result.skipped,
        changed_known: result.changed_known, cursor: result.cursor, total: result.total,
        source_read_at: read.read_at,
      });
    } catch (error) {
      failed = true;
      const reason = safeCollectorReason(error);
      // Record the failed poll attempt so a quiet or stopped source can be told
      // apart from one whose connector keeps failing. If this report cannot be
      // delivered, the server facts stay missing instead of being invented.
      let attemptRecorded: boolean | null = null;
      if (!dryRun && sourceConfig) {
        try {
          const client = await configuredHttpsConnector(
            config.origin, sourceConfig.state_dir, sourceConfig.token);
          await client.reportFailure(source, safeSourceFailureReason(error));
          attemptRecorded = true;
        } catch { attemptRecorded = false; }
      }
      report({
        status: 'source_failed', source, reason,
        ...(attemptRecorded === null ? {} : { attempt_recorded: attemptRecorded }),
      });
    }
  }
  report({ status: failed ? 'failed' : 'done', sources: selected });
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  report(safeCollectorFailure(error));
  process.exitCode = 1;
});
