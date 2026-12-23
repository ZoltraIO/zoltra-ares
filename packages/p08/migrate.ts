import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

// P08 schema stays out of the shared P01/P02/P03/P04/P06 migrate functions.
export async function migrateP08(pool: Pool): Promise<void> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(7130042001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)');
    for (const [version, file] of [
      [12, '012-p08-bounded-response.sql'],
      [13, '013-p08-interruption-release.sql'],
      [14, '014-p08-defender-tools.sql'],
      [15, '015-p08-recheck-worker.sql'],
    ] as const) {
      if (!(await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version])).rowCount) {
        const sql = await readFile(new URL('../../../packages/core/' + file, import.meta.url), 'utf8');
        await db.query(sql);
        await db.query('INSERT INTO schema_migrations VALUES ($1)', [version]);
      }
    }
    await db.query('COMMIT');
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      discard = true;
      throw new AggregateError([error, rollbackError], 'P08 migration and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}
