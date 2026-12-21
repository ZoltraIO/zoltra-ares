import pg from 'pg';
import { migrate } from '../../packages/core/store.js';
import { config, report } from './config.js';

try {
  const input = await config('migration', process.argv.slice(2));
  if (input.role !== 'migration') throw new Error('Invalid migration config');
  const { db, scope, runtimeUser } = input.settings;
  const pool = new pg.Pool({ ...db, password: input.password, ssl: false,
    options: '-c search_path=public -c timezone=UTC' });
  try {
    await migrate(pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The role must already be a dedicated nonowner login. This command creates no credentials.
      const { rows } = await client.query(
        `SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb
         AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
         AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
         AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relowner=pg_roles.oid)
         AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datdba=pg_roles.oid)`, [runtimeUser]);
      if (!rows.length) throw new Error('Invalid runtime role');
      // Validated by the Id schema; quote as an SQL identifier.
      const role = `"${runtimeUser}"`;
      await client.query(`GRANT USAGE ON SCHEMA public TO ${role};
        GRANT SELECT ON schema_migrations, connector_scopes, observations, connector_cursors TO ${role};
        GRANT UPDATE (connector_id) ON connector_scopes TO ${role};
        GRANT INSERT ON observations, connector_cursors TO ${role};
        GRANT UPDATE (cursor, ref) ON connector_cursors TO ${role}`);
      await client.query('INSERT INTO labs VALUES ($1) ON CONFLICT DO NOTHING', [scope.labId]);
      await client.query('INSERT INTO connector_scopes VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [scope.labId, scope.connectorId, scope.orgId, scope.source]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } finally { await pool.end(); }
  report({ status: 'migrated' });
} catch {
  report({ status: 'migration_failed' });
  process.exitCode = 1;
}
