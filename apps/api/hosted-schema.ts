// Hosted schema, migrations and Copperline lab seed.
import type { Pool } from 'pg';
import { migrate, Store } from '../../packages/core/store.js';
import { migrateP03 } from '../../packages/p03/migrate.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import {
  HOSTED_CONNECTOR_ID, HOSTED_CONTROLLED_CONNECTOR_ID, HOSTED_CONTROLLED_SCOPES,
  HOSTED_NATIVE_CONNECTOR_ID, HOSTED_NATIVE_SCOPES,
} from './hosted-constants.js';

export async function ensureHostedSchema(pool: Pool): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(7130042002)');
    await db.query(`
      CREATE TABLE IF NOT EXISTS hosted_profiles (
        lab_id text NOT NULL REFERENCES labs(id),
        principal_id text NOT NULL,
        given_name text,
        family_name text,
        display_name text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, principal_id),
        FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
      );
      CREATE TABLE IF NOT EXISTS hosted_views (
        lab_id text NOT NULL,
        principal_id text NOT NULL,
        view_id text NOT NULL,
        name text NOT NULL,
        filters jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, principal_id, view_id),
        FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
      );
      CREATE TABLE IF NOT EXISTS hosted_approvals (
        lab_id text NOT NULL,
        approval_ref text NOT NULL,
        org_id text NOT NULL,
        invoice_name text NOT NULL,
        evidence jsonb NOT NULL,
        decision jsonb,
        recorded_by text NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, approval_ref)
      );
      ALTER TABLE hosted_approvals ADD COLUMN IF NOT EXISTS decision jsonb;
      CREATE INDEX IF NOT EXISTS hosted_approvals_target_idx
        ON hosted_approvals (lab_id, org_id, invoice_name, recorded_at DESC);
      CREATE TABLE IF NOT EXISTS hosted_connector_work (
        work_id text PRIMARY KEY,
        lab_id text NOT NULL,
        kind text NOT NULL,
        action_id text NOT NULL,
        case_id uuid,
        attempt_id text NOT NULL,
        status text NOT NULL CHECK (status IN ('queued','claimed','begun','completed','refused')),
        payload jsonb NOT NULL,
        receipt jsonb,
        claimed_at timestamptz,
        begun_at timestamptz,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS hosted_connector_work_lab_status_idx
        ON hosted_connector_work (lab_id, status, created_at);
      ALTER TABLE hosted_connector_work DROP CONSTRAINT IF EXISTS hosted_connector_work_status_check;
      ALTER TABLE hosted_connector_work ADD CONSTRAINT hosted_connector_work_status_check
        CHECK (status IN ('queued','claimed','begun','completed','refused'));
      CREATE TABLE IF NOT EXISTS hosted_source_reads (
        lab_id text NOT NULL REFERENCES labs(id),
        source text NOT NULL,
        read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        notices jsonb NOT NULL DEFAULT '[]'::jsonb,
        PRIMARY KEY (lab_id, source)
      );
      ALTER TABLE hosted_source_reads
        ADD COLUMN IF NOT EXISTS notices jsonb NOT NULL DEFAULT '[]'::jsonb;
      CREATE TABLE IF NOT EXISTS hosted_source_failures (
        lab_id text NOT NULL REFERENCES labs(id),
        source text NOT NULL,
        attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        reason text NOT NULL CHECK (reason IN (
          'source_not_configured','config_invalid','credential_unavailable','source_unreachable',
          'source_timeout','source_auth_failed','source_http_error','source_response_invalid',
          'source_data_invalid','source_read_failed'
        )),
        PRIMARY KEY (lab_id, source)
      );
      CREATE TABLE IF NOT EXISTS hosted_worker_runs (
        lab_id text PRIMARY KEY REFERENCES labs(id),
        last_run_at timestamptz NOT NULL,
        last_result text NOT NULL CHECK (last_result IN ('ok','error'))
      )`);
    await db.query('COMMIT');
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { /* original error wins */ }
    throw error;
  } finally {
    db.release();
  }
}

export async function applyHostedMigrations(pool: Pool): Promise<number[]> {
  await migrate(pool);
  await migrateP03(pool);
  await migrateP04(pool);
  await migrateP06(pool);
  await migrateP08(pool);
  await migrateP09(pool);
  await migrateP10(pool);
  await ensureHostedSchema(pool);
  const { rows } = await pool.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
  return rows.map((row) => row.version);
}

function seedRecord(nativeId: string, invoiceId: string, amount: number, occurredAt: string, org: string) {
  return {
    v: '1.0' as const,
    subject: { org_id: org, source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: occurredAt,
    actor: 'billing-clerk',
    actor_kind: 'human' as const,
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: amount, currency: 'USD' },
  };
}

export async function seedHostedLab(pool: Pool, labId: string): Promise<void> {
  await pool.query('INSERT INTO labs (id) VALUES ($1) ON CONFLICT DO NOTHING', [labId]);
  await pool.query(`
    INSERT INTO memberships (lab_id, principal_id, role) VALUES
      ($1,'admin','owner'), ($1,'analyst','operator'), ($1,'viewer','viewer')
    ON CONFLICT (lab_id, principal_id) DO NOTHING`, [labId]);
  await pool.query(`
    INSERT INTO connector_scopes (lab_id, connector_id, org_id, source) VALUES
      ($1,$2,'org-a','billing'), ($1,$2,'org-b','billing')
    ON CONFLICT (lab_id, connector_id, org_id, source) DO NOTHING`,
  [labId, HOSTED_CONNECTOR_ID]);
  await pool.query(`
    INSERT INTO connector_scopes (lab_id, connector_id, org_id, source)
    SELECT $1, $2, org_id, source
    FROM unnest($3::text[], $4::text[]) AS seeded(org_id, source)
    ON CONFLICT (lab_id, connector_id, org_id, source) DO NOTHING`,
  [labId, HOSTED_CONTROLLED_CONNECTOR_ID,
    HOSTED_CONTROLLED_SCOPES.map((scope) => scope.org_id),
    HOSTED_CONTROLLED_SCOPES.map((scope) => scope.source)]);
  await pool.query(`
    INSERT INTO connector_scopes (lab_id, connector_id, org_id, source)
    SELECT $1, $2, org_id, source
    FROM unnest($3::text[], $4::text[]) AS seeded(org_id, source)
    ON CONFLICT (lab_id, connector_id, org_id, source) DO NOTHING`,
  [labId, HOSTED_NATIVE_CONNECTOR_ID,
    HOSTED_NATIVE_SCOPES.map((scope) => scope.org_id),
    HOSTED_NATIVE_SCOPES.map((scope) => scope.source)]);
  const store = new Store(pool);
  const identity = { labId, connectorId: HOSTED_CONNECTOR_ID };
  await store.ingest(identity, seedRecord('ticket-hosted-0001', 'PI-HOSTED-0001', 184500, '2026-12-22T08:15:00.000Z', 'org-a'));
  await store.ingest(identity, seedRecord('ticket-hosted-0002', 'PI-HOSTED-0002', 92750, '2026-12-22T09:05:00.000Z', 'org-b'));
}
