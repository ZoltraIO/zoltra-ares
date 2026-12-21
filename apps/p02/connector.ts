import { Value } from '@sinclair/typebox/value';
import { ConnectorUpload } from '../../packages/contracts/v1.js';
import { configuredHttpsConnector, loopbackHttpsConnector } from '../connector/local.js';
import { config, ConfigError, report } from './config.js';

try {
  const input = await config('connector', process.argv.slice(2));
  if ((input.role !== 'connector' && input.role !== 'outbound') || !Value.Check(ConnectorUpload, input.input)) throw new ConfigError();
  const client = input.role === 'outbound'
    ? await configuredHttpsConnector(input.settings.origin, input.settings.state, input.token, input.ca)
    : await loopbackHttpsConnector(input.settings.port, input.ca, input.settings.state, input.token);
  const work = await client.poll();
  const ack = await client.upload(input.input);
  report({ status: 'accepted', cursor: ack.accepted_cursor, ref: ack.observation.ref, duplicate: ack.duplicate, work: work.work });
} catch (error) {
  const status = error instanceof ConfigError ? 'invalid_settings' :
    (error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'unavailable' : 'unconfirmed';
  report({ status });
  process.exitCode = 1;
}
