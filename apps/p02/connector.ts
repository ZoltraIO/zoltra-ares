import { Value } from '@sinclair/typebox/value';
import { ConnectorUpload } from '../../packages/contracts/v1.js';
import { configuredHttpsConnector, loopbackHttpsConnector } from '../connector/local.js';
import { createHttpNative } from '../connector/native.js';
import { runConnectorWorker } from '../connector/worker.js';
import { config, ConfigError, report } from './config.js';

try {
  if (process.argv[2] === 'work') {
    const rest = process.argv.slice(3);
    const directory = rest[0];
    if (!directory || directory.startsWith('--')) throw new ConfigError();
    let maxSeconds = 0;
    let idleSeconds = 0;
    for (let index = 1; index < rest.length; index += 2) {
      const name = rest[index];
      const value = Number(rest[index + 1]);
      if (!Number.isFinite(value) || value < 0 || value > 86400) throw new ConfigError();
      if (name === '--max-seconds') maxSeconds = value;
      else if (name === '--idle-exit-seconds') idleSeconds = value;
      else throw new ConfigError();
    }
    const input = await config('worker', [directory]);
    if (input.role !== 'worker') throw new ConfigError();
    const client = await configuredHttpsConnector(input.settings.origin, input.settings.state, input.token, input.ca);
    const native = createHttpNative(input.settings.erp, input.settings.zammad);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    const result = await runConnectorWorker({
      client, native, stateDirectory: input.settings.state,
      maxMs: maxSeconds * 1000, idleMs: idleSeconds * 1000, signal: controller.signal,
    });
    report({ status: 'done', handled: result.handled });
  } else {
    const input = await config('connector', process.argv.slice(2));
    if ((input.role !== 'connector' && input.role !== 'outbound') || !Value.Check(ConnectorUpload, input.input)) throw new ConfigError();
    const client = input.role === 'outbound'
      ? await configuredHttpsConnector(input.settings.origin, input.settings.state, input.token, input.ca)
      : await loopbackHttpsConnector(input.settings.port, input.ca, input.settings.state, input.token);
    const work = await client.poll();
    const ack = await client.upload(input.input);
    report({ status: 'accepted', cursor: ack.accepted_cursor, ref: ack.observation.ref, duplicate: ack.duplicate, work: work.work });
  }
} catch (error) {
  const status = error instanceof ConfigError ? 'invalid_settings' :
    (error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'unavailable' : 'unconfirmed';
  report({ status });
  process.exitCode = 1;
}
