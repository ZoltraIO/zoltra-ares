// Seed the P09 bridge correlation database on the owned loopback PostgreSQL container.
// Applies the shared P01/P02 migrations and the P09 migration, then binds the synthetic
// lab ("copperline") and its memberships. Idempotent; prints a JSON summary without secrets.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const { migrate } = await import(path.join(repoRoot, 'dist/packages/core/store.js'));
const { migrateP09 } = await import(path.join(repoRoot, 'dist/packages/p09/migrate.js'));

const host = process.env.P09_BRIDGE_DB_HOST || '127.0.0.1';
const port = Number(process.env.P09_BRIDGE_DB_PORT || '18084');
const user = process.env.P09_BRIDGE_DB_USER || 'bridge';
const database = process.env.P09_BRIDGE_DB_NAME || 'ares_bridge';
const password = process.env.BRIDGE_DB_PASSWORD;
if (!password) {
  console.error('BRIDGE_DB_PASSWORD is required');
  process.exit(1);
}

const pool = new pg.Pool({ host, port, user, database, password, max: 4 });
try {
  await migrate(pool);
  await migrateP09(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("INSERT INTO labs(id) VALUES ('copperline') ON CONFLICT (id) DO NOTHING");
    for (const [principal, role] of [
      ['p09.owner', 'owner'],
      ['p09.operator', 'operator'],
      ['p09.viewer', 'viewer'],
    ]) {
      await client.query(
        `INSERT INTO memberships(lab_id, principal_id, role) VALUES ('copperline', $1, $2)
         ON CONFLICT (lab_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
        [principal, role],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  const migrations = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
  const labs = await pool.query('SELECT id FROM labs ORDER BY id');
  const memberships = await pool.query(
    'SELECT lab_id, principal_id, role FROM memberships ORDER BY lab_id, principal_id',
  );
  const out = {
    ok: true,
    database: { host, port, name: database, user },
    migrations: migrations.rows.map((r) => r.version),
    labs: labs.rows.map((r) => r.id),
    memberships: memberships.rows,
    requirement: 'versions include 1, 2 and 16; lab copperline present',
  };
  console.log(JSON.stringify(out, null, 2));
  if (![1, 2, 16].every((v) => out.migrations.includes(v))) {
    process.exit(1);
  }
} finally {
  await pool.end();
}
