import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

// P06 schema stays out of the shared P01/P02/P03/P04 migrate functions.
export async function migrateP06(pool: Pool): Promise<void> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(7130042001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)');
    const migrations = [
      [6, '006-p06-defender-turn.sql'],
      [7, '007-p06-defender-turn-requests.sql'],
      [8, '008-p06-defender-turn-cancel.sql'],
      [9, '009-p06-case-link-claims.sql'],
      [10, '010-p06-job-chain-claims.sql'],
      [11, '011-p06-staff-questions.sql'],
      [18, '018-p06-inquiries.sql'],
      [19, '019-p06-observation-arrivals.sql'],
      [24, '024-p06-inquiry-answer-source.sql'],
      [25, '025-p06-defender-turn-findings.sql'],
    ] as const;
    for (const [version, file] of migrations) {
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
      throw new AggregateError([error, rollbackError], 'P06 migration and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}
