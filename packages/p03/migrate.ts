import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

// P03 schema stays out of the shared P01/P02 migrate loop so those contracts remain unchanged.
export async function migrateP03(pool: Pool): Promise<void> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(7130042001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)');
    if (!(await db.query('SELECT 1 FROM schema_migrations WHERE version = 3')).rowCount) {
      const sql = await readFile(new URL('../../../packages/core/003-p03-review.sql', import.meta.url), 'utf8');
      await db.query(sql);
      await db.query('INSERT INTO schema_migrations VALUES (3)');
    }
    await db.query('COMMIT');
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      discard = true;
      throw new AggregateError([error, rollbackError], 'P03 migration and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}
