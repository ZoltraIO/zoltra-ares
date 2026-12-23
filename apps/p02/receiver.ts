import pg from 'pg';
import { listenEdgeConnector, listenLoopbackConnector } from '../api/connector.js';
import { Store } from '../../packages/core/store.js';
import { config, ConfigError, report } from './config.js';

const stop = new AbortController();
const requestStop = () => stop.abort();
process.once('SIGTERM', requestStop);
process.once('SIGINT', requestStop);

try {
  const input = await config('receiver', process.argv.slice(2));
  if (input.role !== 'receiver' && input.role !== 'edge') throw new ConfigError();
  const { db, scope, port } = input.settings;
  const pool = new pg.Pool({
    host: input.role === 'edge' ? input.settings.db.host : input.settings.db.socket, port: db.port, database: db.database, user: db.user,
    password: input.role === 'edge' ? input.password : async () => { throw new ConfigError(); }, ssl: false, options: '-c search_path=public -c timezone=UTC',
  });
  // A failed idle DB connection is not hidden behind a healthy listener.
  pool.on('error', () => {
    report({ status: 'not_ready' });
    process.exitCode = 1;
    requestStop();
  });
  try {
    const { rows: [local] } = await pool.query<{ private_socket: boolean }>(
      "SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses') = '' AS private_socket");
    if (input.role === 'receiver' && !local.private_socket) throw new ConfigError();
    const { rows } = await pool.query('SELECT version FROM schema_migrations WHERE version IN (1,2,20,21,22)');
    if (rows.length !== 5) throw new ConfigError();
    if (!stop.signal.aborted) {
      const store = new Store(pool);
      const credentials = { token: input.token, scope };
      const listener = input.role === 'edge' ? await listenEdgeConnector(port, store, credentials) :
        await listenLoopbackConnector(port, input.tls, store, credentials);
      try {
        if (!stop.signal.aborted) {
          report({ status: 'ready', address: listener.address });
          await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
        }
      } finally { await listener.close(); }
    }
  } finally { await pool.end(); }
} catch (error) {
  report({ status: error instanceof ConfigError ? 'invalid_settings' : 'not_ready' });
  process.exitCode = 1;
} finally {
  process.off('SIGINT', requestStop);
  process.off('SIGTERM', requestStop);
}
