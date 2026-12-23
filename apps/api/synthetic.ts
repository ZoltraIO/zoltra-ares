import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { migrate, Store } from '../../packages/core/store.js';
import type { InvoiceDisputeRecord } from '../../packages/contracts/v1.js';

const env = { PATH: process.env.PATH, LC_ALL: 'C' };
export const operator = { labId: 'copperline', principalId: 'analyst' };
export const viewer = { labId: 'copperline', principalId: 'viewer' };
export const connector = { labId: 'copperline', connectorId: 'stub' };

// Exact pre-migration-20 core schema (001-manual.sql at commit 8afbd75).
// Only upgrade and legacy-backup tests use this fixture; migration 001 is
// never edited after release.
export const LEGACY_001_SQL = `CREATE TABLE labs (id text PRIMARY KEY);
CREATE TABLE memberships (
  lab_id text NOT NULL REFERENCES labs(id),
  principal_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
  PRIMARY KEY (lab_id, principal_id)
);
CREATE TABLE connector_scopes (
  lab_id text NOT NULL REFERENCES labs(id),
  connector_id text NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  PRIMARY KEY (lab_id, connector_id, org_id, source)
);
CREATE TABLE observations (
  lab_id text NOT NULL REFERENCES labs(id),
  ref uuid NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  native_id text NOT NULL,
  native_invoice_id text NOT NULL,
  record jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, ref),
  UNIQUE (lab_id, org_id, source, native_id),
  UNIQUE (lab_id, org_id, source, native_invoice_id, ref)
);
CREATE TABLE cases (
  lab_id text NOT NULL,
  case_id uuid NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  native_invoice_id text NOT NULL,
  evidence_ref uuid NOT NULL,
  owner text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  PRIMARY KEY (lab_id, case_id),
  FOREIGN KEY (lab_id, owner) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, org_id, source, native_invoice_id, evidence_ref)
    REFERENCES observations(lab_id, org_id, source, native_invoice_id, ref)
);
CREATE TABLE case_changes (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  case_id uuid NOT NULL,
  revision integer NOT NULL,
  change jsonb NOT NULL,
  snapshot jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  UNIQUE (lab_id, case_id, revision),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);`;

// Build the schema an already-released database had before migration 20:
// unedited 001 and, for a P02 database, 002, with schema_migrations recording
// only the versions that actually ran.
export async function applyLegacyCoreSchema(pool: pg.Pool, recordedVersion: 1 | 2 = 2) {
  await pool.query(LEGACY_001_SQL);
  const versions = [1];
  if (recordedVersion === 2) {
    await pool.query(readFileSync(
      new URL('../../../packages/core/002-connector.sql', import.meta.url), 'utf8'));
    versions.push(2);
  }
  await pool.query('CREATE TABLE schema_migrations (version integer PRIMARY KEY)');
  await pool.query('INSERT INTO schema_migrations SELECT unnest($1::int[])', [versions]);
}

export function invoice(org: string, amount: number): InvoiceDisputeRecord {
  return {
    v: '1.0', subject: { org_id: org, source: 'billing', native_invoice_id: 'INV-0042' },
    native_id: 'ticket-42', source_revision: 1, occurred_at: '2026-12-19T09:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', operation: 'invoice.dispute.recorded',
    result: 'recorded', facts: { invoice_number: 'INV-0042', amount_minor: amount, currency: 'USD' },
  };
}

async function withCluster<T>(prefix: string, run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(prefix);
  const data = join(dir, 'pg');
  const pidFile = join(data, 'postmaster.pid');
  const ctl = (...args: string[]) => execFileSync('pg_ctl', ['-D', data, ...args], { env, encoding: 'utf8' });
  const clean = () => {
    if (existsSync(pidFile)) ctl('-m', 'fast', '-w', 'stop');
    if (existsSync(pidFile)) throw new Error('Fixture PostgreSQL is still running');
    // Remove only this run's generated scratch cluster, never a checkout or shared DB.
    rmSync(dir, { recursive: true, force: true });
    console.error('P01 fixture stopped; private socket and scratch cluster removed.');
  };
  process.once('exit', clean);
  let pool: pg.Pool | undefined;
  try {
    execFileSync('initdb', ['-D', data, '-U', 'ares_fixture', '--auth-local=trust',
      '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env });
    // Unique mode-0700 parent; private Unix socket only, no TCP listener.
    ctl('-l', join(dir, 'postgres.log'), '-o', `-c listen_addresses='' -k ${dir} -p 5432`, '-w', 'start');
    const pid = readFileSync(pidFile, 'utf8').split('\n')[0];
    console.error(`P01 fixture PostgreSQL PID ${pid}, socket ${dir}/.s.PGSQL.5432 (no TCP)`);
    pool = new pg.Pool({ host: dir, port: 5432, user: 'ares_fixture', database: 'postgres',
      password: '', ssl: false, options: '-c search_path=public -c timezone=UTC' });
    return await run(pool);
  } finally {
    try {
      await pool?.end();
    } finally {
      process.off('exit', clean);
      clean();
    }
  }
}

// Empty socket-only scratch cluster without any migration applied.
export async function disposableRawCluster<T>(run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  return withCluster('/tmp/ares-p01-raw-', run);
}

export async function disposableLab<T>(run: (store: Store, pool: pg.Pool) => Promise<T>) {
  return withCluster('/tmp/ares-p01-', async (pool) => {
    await migrate(pool);
    await pool.query(`
      INSERT INTO labs VALUES ('copperline'), ('other-lab');
      INSERT INTO memberships VALUES ('copperline','analyst','operator'),
        ('copperline','viewer','viewer'), ('copperline','admin','owner'),
        ('other-lab','outsider','operator');
      INSERT INTO connector_scopes VALUES
        ('copperline','stub','org-a','billing'), ('copperline','stub','org-b','billing'),
        ('other-lab','stub','org-a','billing');
    `);
    return run(new Store(pool), pool);
  });
}
