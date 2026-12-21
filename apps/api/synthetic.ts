import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { migrate, Store } from '../../packages/core/store.js';
import type { SourceRecord } from '../../packages/contracts/v1.js';

const env = { PATH: process.env.PATH, LC_ALL: 'C' };
export const operator = { labId: 'copperline', principalId: 'analyst' };
export const viewer = { labId: 'copperline', principalId: 'viewer' };
export const connector = { labId: 'copperline', connectorId: 'stub' };

export function invoice(org: string, amount: number): SourceRecord {
  return {
    v: '1.0', subject: { org_id: org, source: 'billing', native_invoice_id: 'INV-0042' },
    native_id: 'ticket-42', source_revision: 1, occurred_at: '2026-12-19T09:00:00Z',
    actor: 'billing-clerk', actor_kind: 'human', operation: 'invoice.dispute.recorded',
    result: 'recorded', facts: { invoice_number: 'INV-0042', amount_minor: amount, currency: 'USD' },
  };
}

export async function disposableLab<T>(run: (store: Store, pool: pg.Pool) => Promise<T>) {
  const dir = mkdtempSync('/tmp/ares-p01-');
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
    return await run(new Store(pool), pool);
  } finally {
    try {
      await pool?.end();
    } finally {
      process.off('exit', clean);
      clean();
    }
  }
}
