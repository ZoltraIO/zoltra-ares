import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';
import { connector, disposableLab, invoice, operator } from '../../apps/api/synthetic.js';
import { listenConnector } from '../../apps/api/connector.js';
import { localConnector, readCheckpoint } from '../../apps/connector/local.js';
import { manualApi } from '../../apps/api/manual.js';
import { Store } from '../../packages/core/store.js';
import type { ConnectorAck, ConnectorUpload } from '../../packages/contracts/v1.js';

const BACKUP_CLI = fileURLToPath(new URL('../../apps/p02/backup.js', import.meta.url));
const cmdEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', LC_ALL: 'C' };
const expectedCounts = { schema_migrations: 2, observations: 1, connector_cursors: 1, cases: 1, case_changes: 2 };
const expectedPublicTables = 8;
const jsonValue = (value: unknown) => JSON.parse(JSON.stringify(value));

async function readCaseViaApi(pool: pg.Pool, caseId: string) {
  const api = manualApi(new Store(pool), operator);
  try {
    const response = await api.inject({ method: 'GET', url: '/api/v1/cases/' + caseId });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  } finally {
    await api.close();
  }
}

type Target = {
  root: string; data: string; state: string; pool: pg.Pool; pid: number;
  stop: () => Promise<void>;
};

function run(program: string, args: string[], env: NodeJS.ProcessEnv = cmdEnv) {
  return execFileSync(program, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function cli(args: string[], expectFail = false) {
  const result = spawnSync(process.execPath, [BACKUP_CLI, ...args], { env: cmdEnv, encoding: 'utf8' });
  if (expectFail) {
    assert.notEqual(result.status, 0, result.stdout);
    const lines = result.stderr.trim().split('\n');
    let parsed: { reason?: string } = {};
    try { parsed = JSON.parse(lines.at(-1) ?? '{}') as { reason?: string }; } catch { /* keep unknown */ }
    return { status: result.status, reason: parsed.reason ?? 'unknown', stderr: result.stderr };
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as any;
}

async function inspect(pool: pg.Pool, socket: string) {
  const { rows: [info] } = await pool.query(`SELECT current_database() AS database,
    current_user AS db_role, current_setting('listen_addresses') AS tcp_listen_addresses,
    current_setting('unix_socket_directories') AS socket_directory,
    current_setting('data_directory') AS data_directory,
    current_setting('server_version') AS server_version,
    inet_server_addr() IS NULL AS connected_by_unix_socket`);
  assert.equal(info.database, 'postgres');
  assert.equal(info.db_role, 'ares_fixture');
  assert.equal(info.tcp_listen_addresses, '');
  assert.equal(info.socket_directory, socket);
  assert.equal(info.connected_by_unix_socket, true);
  return {
    ...info,
    postmaster_pid: Number(readFileSync(join(info.data_directory, 'postmaster.pid'), 'utf8').split('\n')[0]),
  };
}

async function publicTables(pool: pg.Pool) {
  const { rows: [row] } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'`);
  return row.count;
}

async function counts(pool: pg.Pool) {
  const { rows: [row] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM schema_migrations) AS schema_migrations,
    (SELECT count(*)::int FROM observations) AS observations,
    (SELECT count(*)::int FROM connector_cursors) AS connector_cursors,
    (SELECT count(*)::int FROM cases) AS cases,
    (SELECT count(*)::int FROM case_changes) AS case_changes`);
  return row;
}

async function cursorRows(pool: pg.Pool) {
  return (await pool.query(`SELECT lab_id, connector_id, org_id, source, cursor, ref::text AS ref
    FROM connector_cursors ORDER BY lab_id, connector_id, org_id, source`)).rows;
}

async function migrations(pool: pg.Pool) {
  return (await pool.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version')).rows
    .map((row) => row.version);
}

async function freshTarget(targets: Target[]): Promise<Target> {
  const root = await mkdtemp('/tmp/ares-p02-target-');
  const data = join(root, 'pg');
  let pool: pg.Pool | undefined;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await pool?.end();
    try {
      if (existsSync(join(data, 'postmaster.pid'))) {
        execFileSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'], { env: cmdEnv, stdio: 'ignore' });
      }
      if (existsSync(join(data, 'postmaster.pid'))) throw new Error('target PostgreSQL still running');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const target = { root, data, state: join(root, 'state'), pool: undefined as unknown as pg.Pool, pid: 0, stop };
  targets.push(target);
  try {
    execFileSync('initdb', ['-D', data, '-U', 'ares_fixture', '--auth-local=trust',
      '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env: cmdEnv, stdio: 'ignore' });
    execFileSync('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o',
      `-c listen_addresses='' -k ${root} -p 5432`, '-w', 'start'], { env: cmdEnv, stdio: 'ignore' });
    target.pid = Number(readFileSync(join(data, 'postmaster.pid'), 'utf8').split('\n')[0]);
    pool = new pg.Pool({ host: root, port: 5432, user: 'ares_fixture', database: 'postgres',
      password: '', ssl: false, options: '-c search_path=public -c timezone=UTC' });
    target.pool = pool;
    await pool.query('SELECT 1');
    return target;
  } catch (error) {
    await stop();
    throw error;
  }
}

function gpg(args: string[], gnupg: string) {
  try {
    return execFileSync('gpg', args, { env: { ...cmdEnv, GNUPGHOME: gnupg }, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'] });
  } finally {
    spawnSync('gpgconf', ['--homedir', gnupg, '--kill', 'all'], { env: cmdEnv, stdio: 'ignore' });
  }
}

function encryptFile(input: string, output: string, passphraseFile: string, gnupg: string) {
  gpg(['--batch', '--yes', '--no-tty', '--no-symkey-cache', '--pinentry-mode', 'loopback',
    '--passphrase-file', passphraseFile, '--symmetric', '--cipher-algo', 'AES256',
    '--s2k-digest-algo', 'SHA512', '--output', output, input], gnupg);
}

function decryptFile(input: string, output: string, passphraseFile: string, gnupg: string) {
  gpg(['--batch', '--yes', '--no-tty', '--no-symkey-cache', '--pinentry-mode', 'loopback',
    '--passphrase-file', passphraseFile, '--decrypt', '--output', output, input], gnupg);
}

test('one local encrypted backup restores the exact record, cursor and checkpoint; bad backups stay unavailable', async (t) => {
  const root = await mkdtemp('/tmp/ares-p02-backup-proof-');
  const targets: Target[] = [];
  let receiverDir = '';
  let sourceStateDir = '';
  let sourceSocket = '';
  let receiptPath = '';
  let receipt: Record<string, unknown> | undefined;
  const negatives: Array<Record<string, unknown>> = [];
  try {
    await disposableLab(async (store, pool) => {
      receiverDir = await mkdtemp('/tmp/ares-p02-sock-');
      sourceStateDir = await mkdtemp('/tmp/ares-p02-state-');
      sourceSocket = pool.options.host ?? '';
      assert.match(sourceSocket, /^\/tmp\/ares-p01-[A-Za-z0-9]+$/);
      assert.notEqual(sourceSocket, receiverDir);
      let receiver: Awaited<ReturnType<typeof listenConnector>> | undefined;
      try {
        const token = randomUUID();
        const scope = { ...connector, orgId: 'org-a', source: 'billing' };
        receiver = await listenConnector(receiverDir, store, { token, scope });
        const client = await localConnector(receiverDir, sourceStateDir, token);
        const upload: ConnectorUpload = { v: '1.0', cursor: 1, record: invoice('org-a', 18200) };
        const ack = await client.upload(upload);
        assert.equal(ack.accepted_cursor, 1);
        assert.equal(ack.duplicate, false);
        let caseRead: any;
        let opened: any;
        const api = manualApi(store, operator);
        try {
          const openResponse = await api.inject({ method: 'POST', url: '/api/v1/cases',
            payload: { v: '1.0', request_id: 'p02-backup-open', evidence_ref: ack.observation.ref } });
          assert.equal(openResponse.statusCode, 201, openResponse.body);
          opened = openResponse.json();
          const resolveResponse = await api.inject({ method: 'POST', url: '/api/v1/cases/' + opened.case_id + '/changes',
            payload: { v: '1.0', request_id: 'p02-backup-resolve', kind: 'resolve',
              expected_revision: opened.revision, disposition: 'routine_dispute',
              reason: 'Recorded billing dispute; no change to payment or approval was observed.' } });
          assert.equal(resolveResponse.statusCode, 200, resolveResponse.body);
          const readResponse = await api.inject({ method: 'GET', url: '/api/v1/cases/' + opened.case_id });
          assert.equal(readResponse.statusCode, 200);
          caseRead = readResponse.json();
        } finally { await api.close(); }
        await receiver.close();
        receiver = undefined;

        const sourceInfo = await inspect(pool, sourceSocket);
        const sourceCheckpoint = await readCheckpoint(sourceStateDir);
        assert.ok(sourceCheckpoint);
        assert.deepEqual(sourceCheckpoint, ack);
        const sourceCheckpointBytes = await readFile(join(sourceStateDir, 'accepted.json'));
        const sourceCheckpointSha = createHash('sha256').update(sourceCheckpointBytes).digest('hex');
        const sourceObservation = await store.observation(operator, ack.observation.ref);
        assert.deepEqual(sourceObservation, ack.observation);
        const sourceCase = await store.getCase(operator, opened.case_id);
        assert.deepEqual(jsonValue(sourceCase), caseRead);
        const sourceCursor = await cursorRows(pool);
        const sourceCounts = await counts(pool);
        assert.deepEqual(sourceCursor, [{ lab_id: 'copperline', connector_id: 'stub', org_id: 'org-a',
          source: 'billing', cursor: 1, ref: ack.observation.ref }]);
        assert.deepEqual(sourceCounts, expectedCounts);
        assert.deepEqual(await migrations(pool), [1, 2]);

        const passphraseFile = join(root, 'test-passphrase');
        const wrongPassphraseFile = join(root, 'wrong-passphrase');
        await writeFile(passphraseFile, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
        await writeFile(wrongPassphraseFile, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
        await chmod(passphraseFile, 0o600);
        await chmod(wrongPassphraseFile, 0o600);
        const backupPath = join(root, 'daily-2026-12-20.p02backup');
        const backup = cli(['backup',
          '--db-socket', sourceSocket, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
          '--checkpoint-dir', sourceStateDir, '--output', backupPath, '--passphrase-file', passphraseFile]);
        assert.equal(backup.status, 'ok');
        assert.equal(statSync(backupPath).mode & 0o777, 0o600);
        assert.equal(backup.backup_sha256, createHash('sha256').update(await readFile(backupPath)).digest('hex'));
        assert.equal(backup.backup_bytes, statSync(backupPath).size);
        const ciphertext = await readFile(backupPath);
        for (const value of [ack.observation.ref, 'INV-0042', 'ticket-42', opened.case_id, 'PGDMP']) {
          assert.equal(ciphertext.includes(Buffer.from(value)), false, 'plaintext leaked: ' + value);
        }

        const manifest = backup.manifest;
        assert.equal(manifest.format, 'ares-p02-encrypted-backup-v1');
        assert.equal(manifest.app.name, 'zoltra-ares');
        assert.equal(manifest.app.version, '0.1.0');
        assert.equal(manifest.app.contract, '1.0');
        assert.deepEqual(manifest.app.schema_migrations, [1, 2]);
        assert.equal(manifest.app.node, process.version);
        assert.match(manifest.app.postgres_server_version, /^16\.14/);
        assert.match(manifest.app.pg_dump, /pg_dump/);
        assert.match(manifest.app.gpg, /^gpg \(GnuPG\) /);
        assert.match(manifest.app.image_pins.NODE_IMAGE, /^docker\.io\/library\/node:24\.11\.1-bookworm-slim@sha256:[0-9a-f]{64}$/);
        assert.match(manifest.app.image_pins.POSTGRES_IMAGE, /^docker\.io\/library\/postgres:16\.14-bookworm@sha256:[0-9a-f]{64}$/);
        assert.match(manifest.app.image_pins_sha256, /^[0-9a-f]{64}$/);
        assert.match(manifest.app.package_lock_sha256, /^[0-9a-f]{64}$/);
        assert.equal(manifest.state.cursor, 1);
        assert.equal(manifest.state.ref, ack.observation.ref);
        assert.deepEqual(manifest.state.counts, expectedCounts);
        assert.deepEqual(manifest.state.checkpoint, { file: 'checkpoint/accepted.json',
          accepted_cursor: 1, observation_ref: ack.observation.ref, duplicate: false });
        assert.equal(manifest.files['checkpoint/accepted.json'].sha256, sourceCheckpointSha);
        assert.equal(manifest.files['checkpoint/accepted.json'].bytes, sourceCheckpointBytes.length);
        assert.match(manifest.files['database.dump'].sha256, /^[0-9a-f]{64}$/);
        assert.ok(manifest.files['database.dump'].bytes > 0);

        const target = await freshTarget(targets);
        const targetInfo = await inspect(target.pool, target.root);
        assert.notEqual(targetInfo.data_directory, sourceInfo.data_directory);
        assert.notEqual(targetInfo.postmaster_pid, sourceInfo.postmaster_pid);
        assert.equal(await publicTables(target.pool), 0);
        const restoredSummary = cli(['restore', '--backup', backupPath, '--passphrase-file', passphraseFile,
          '--db-socket', target.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
          '--state-dir', target.state]);
        assert.equal(restoredSummary.status, 'ok');
        assert.equal(restoredSummary.availability.available, true);
        assert.equal(restoredSummary.availability.cursor, 1);
        assert.equal(restoredSummary.availability.observation_ref, ack.observation.ref);
        assert.equal(restoredSummary.availability.checkpoint_sha256, sourceCheckpointSha);
        const availability = JSON.parse(await readFile(join(target.state, 'availability.json'), 'utf8'));
        assert.equal(availability.available, true);
        assert.equal(availability.reason, undefined);
        assert.deepEqual((await readdir(target.state)).sort(), ['accepted.json', 'availability.json']);
        assert.deepEqual(await readFile(join(target.state, 'accepted.json')), sourceCheckpointBytes);
        const restoredCheckpoint = await readCheckpoint(target.state);
        assert.deepEqual(restoredCheckpoint, ack);
        assert.deepEqual(restoredSummary.restored.observation, ack.observation);
        assert.deepEqual(restoredSummary.restored.checkpoint, ack);
        assert.equal(restoredSummary.restored.cursor, 1);
        const restoredStore = new Store(target.pool);
        const restoredObservation = await restoredStore.observation(operator, ack.observation.ref);
        assert.deepEqual(restoredObservation, sourceObservation);
        assert.deepEqual(restoredObservation, ack.observation);
        const restoredCase = await restoredStore.getCase(operator, opened.case_id);
        const restoredCaseViaApi = await readCaseViaApi(target.pool, opened.case_id);
        assert.deepEqual(jsonValue(restoredCase), caseRead);
        assert.deepEqual(restoredCaseViaApi, caseRead);
        const restoredCursor = await cursorRows(target.pool);
        const restoredCounts = await counts(target.pool);
        const restoredMigrations = await migrations(target.pool);
        assert.deepEqual(restoredCursor, sourceCursor);
        assert.deepEqual(restoredCursor, [{ lab_id: 'copperline', connector_id: 'stub', org_id: 'org-a',
          source: 'billing', cursor: 1, ref: ack.observation.ref }]);
        assert.deepEqual(restoredCounts, sourceCounts);
        assert.deepEqual(restoredCounts, expectedCounts);
        assert.deepEqual(restoredMigrations, [1, 2]);

        assert.deepEqual(await store.observation(operator, ack.observation.ref), sourceObservation);
        assert.deepEqual(jsonValue(await store.getCase(operator, opened.case_id)), caseRead);
        assert.deepEqual(await cursorRows(pool), sourceCursor);
        assert.deepEqual(await counts(pool), sourceCounts);
        assert.deepEqual(await readFile(join(sourceStateDir, 'accepted.json')), sourceCheckpointBytes);
        assert.deepEqual(await readCheckpoint(sourceStateDir), ack);

        async function restoreFailure(name: string, backupFile: string, passphraseFile2: string, expectedReason: string) {
          const badTarget = await freshTarget(targets);
          try {
            const result = cli(['restore', '--backup', backupFile, '--passphrase-file', passphraseFile2,
              '--db-socket', badTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
              '--state-dir', badTarget.state], true);
            assert.equal(result.reason, expectedReason, name + ': ' + result.stderr);
            const status = JSON.parse(await readFile(join(badTarget.state, 'availability.json'), 'utf8'));
            assert.equal(status.available, false, name);
            assert.equal(status.reason, expectedReason, name);
            assert.equal(existsSync(join(badTarget.state, 'accepted.json')), false, name);
            assert.equal(await publicTables(badTarget.pool), 0, name);
            negatives.push({ case: name, exit: result.status, reason: result.reason,
              availability: false, database_public_tables: 0, checkpoint_written: false });
          } finally { await badTarget.stop(); }
        }

        await restoreFailure('wrong_key', backupPath, wrongPassphraseFile, 'decrypt_failed');

        const original = await readFile(backupPath);
        const corrupt = Buffer.from(original);
        corrupt[Math.floor(corrupt.length / 2)] ^= 1;
        const corruptPath = join(root, 'corrupt.p02backup');
        await writeFile(corruptPath, corrupt, { mode: 0o600 });
        await chmod(corruptPath, 0o600);
        await restoreFailure('corrupt_ciphertext', corruptPath, passphraseFile, 'decrypt_failed');

        const truncatedPath = join(root, 'truncated.p02backup');
        await writeFile(truncatedPath, original.subarray(0, Math.floor(original.length / 2)), { mode: 0o600 });
        await chmod(truncatedPath, 0o600);
        await restoreFailure('truncated_backup', truncatedPath, passphraseFile, 'decrypt_failed');

        const work = await mkdtemp(join(root, 'tamper-'));
        const gnupg = join(work, 'gnupg');
        const extract = join(work, 'extract');
        await mkdir(gnupg, { mode: 0o700 });
        await mkdir(extract, { mode: 0o700 });
        const bundle = join(work, 'bundle.tar');
        decryptFile(backupPath, bundle, passphraseFile, gnupg);
        run('tar', ['-xf', bundle, '-C', extract]);
        const tamperedCheckpoint = join(extract, 'checkpoint', 'accepted.json');
        const checkpointText = await readFile(tamperedCheckpoint, 'utf8');
        const tamperedText = checkpointText.replace('"accepted_cursor":1', '"accepted_cursor":2');
        assert.notEqual(tamperedText, checkpointText);
        await writeFile(tamperedCheckpoint, tamperedText, { mode: 0o600 });
        await chmod(tamperedCheckpoint, 0o600);
        const tamperedBundle = join(work, 'tampered.tar');
        const tamperedBackup = join(root, 'tampered-hash.p02backup');
        run('tar', ['-cf', tamperedBundle, '-C', extract, 'manifest.json', 'database.dump', 'checkpoint/accepted.json']);
        encryptFile(tamperedBundle, tamperedBackup, passphraseFile, gnupg);
        await chmod(tamperedBackup, 0o600);
        await restoreFailure('manifest_hash_mismatch', tamperedBackup, passphraseFile, 'manifest_hash_mismatch');

        const incompleteBundle = join(work, 'incomplete.tar');
        const incompleteBackup = join(root, 'missing-checkpoint.p02backup');
        run('tar', ['-cf', incompleteBundle, '-C', extract, 'manifest.json', 'database.dump']);
        encryptFile(incompleteBundle, incompleteBackup, passphraseFile, gnupg);
        await chmod(incompleteBackup, 0o600);
        await restoreFailure('incomplete_bundle', incompleteBackup, passphraseFile, 'bundle_invalid');

        const nonFreshStateTarget = await freshTarget(targets);
        try {
          await mkdir(nonFreshStateTarget.state, { mode: 0o700 });
          await writeFile(join(nonFreshStateTarget.state, 'sentinel'), 'keep\n', { mode: 0o600 });
          const result = cli(['restore', '--backup', backupPath, '--passphrase-file', passphraseFile,
            '--db-socket', nonFreshStateTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
            '--state-dir', nonFreshStateTarget.state], true);
          assert.equal(result.reason, 'target_state_not_fresh');
          assert.equal(existsSync(join(nonFreshStateTarget.state, 'availability.json')), false);
          assert.equal(await readFile(join(nonFreshStateTarget.state, 'sentinel'), 'utf8'), 'keep\n');
          assert.equal(await publicTables(nonFreshStateTarget.pool), 0);
          negatives.push({ case: 'non_fresh_state_dir', exit: result.status, reason: result.reason,
            availability: false, database_public_tables: 0, checkpoint_written: false });
        } finally { await nonFreshStateTarget.stop(); }

        const nonFreshDbTarget = await freshTarget(targets);
        try {
          await nonFreshDbTarget.pool.query('CREATE TABLE preexisting (id integer)');
          const result = cli(['restore', '--backup', backupPath, '--passphrase-file', passphraseFile,
            '--db-socket', nonFreshDbTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
            '--state-dir', nonFreshDbTarget.state], true);
          assert.equal(result.reason, 'target_not_fresh');
          const status = JSON.parse(await readFile(join(nonFreshDbTarget.state, 'availability.json'), 'utf8'));
          assert.equal(status.available, false);
          assert.equal(status.reason, 'target_not_fresh');
          assert.equal(existsSync(join(nonFreshDbTarget.state, 'accepted.json')), false);
          assert.equal((await nonFreshDbTarget.pool.query(`SELECT count(*)::int AS count
            FROM pg_tables WHERE schemaname='public' AND tablename='preexisting'`)).rows[0].count, 1);
          negatives.push({ case: 'non_fresh_database', exit: result.status, reason: result.reason,
            availability: false, database_public_tables: 1, checkpoint_written: false });
        } finally { await nonFreshDbTarget.stop(); }

        const nonFreshSchemaTarget = await freshTarget(targets);
        try {
          await nonFreshSchemaTarget.pool.query('CREATE SCHEMA legacy');
          await nonFreshSchemaTarget.pool.query('CREATE TABLE legacy.existing (id integer, note text)');
          await nonFreshSchemaTarget.pool.query(`INSERT INTO legacy.existing (id, note) VALUES (1, 'keep-me')`);
          const result = cli(['restore', '--backup', backupPath, '--passphrase-file', passphraseFile,
            '--db-socket', nonFreshSchemaTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
            '--state-dir', nonFreshSchemaTarget.state], true);
          assert.equal(result.reason, 'target_not_fresh');
          const status = JSON.parse(await readFile(join(nonFreshSchemaTarget.state, 'availability.json'), 'utf8'));
          assert.equal(status.available, false);
          assert.equal(status.reason, 'target_not_fresh');
          assert.equal(existsSync(join(nonFreshSchemaTarget.state, 'accepted.json')), false);
          assert.equal(await publicTables(nonFreshSchemaTarget.pool), 0);
          assert.equal((await nonFreshSchemaTarget.pool.query(`SELECT count(*)::int AS count FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`)).rows[0].count, 0);
          assert.deepEqual((await nonFreshSchemaTarget.pool.query('SELECT id, note FROM legacy.existing')).rows,
            [{ id: 1, note: 'keep-me' }]);
          negatives.push({ case: 'non_fresh_database_non_public_schema', exit: result.status, reason: result.reason,
            availability: false, database_public_tables: 0, original_row_unchanged: true, checkpoint_written: false });
        } finally { await nonFreshSchemaTarget.stop(); }

        const nonFreshViewTarget = await freshTarget(targets);
        try {
          await nonFreshViewTarget.pool.query('CREATE VIEW public.preexisting_view AS SELECT 1 AS id');
          const result = cli(['restore', '--backup', backupPath, '--passphrase-file', passphraseFile,
            '--db-socket', nonFreshViewTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
            '--state-dir', nonFreshViewTarget.state], true);
          assert.equal(result.reason, 'target_not_fresh');
          const status = JSON.parse(await readFile(join(nonFreshViewTarget.state, 'availability.json'), 'utf8'));
          assert.equal(status.available, false);
          assert.equal(status.reason, 'target_not_fresh');
          assert.equal(existsSync(join(nonFreshViewTarget.state, 'accepted.json')), false);
          assert.equal(await publicTables(nonFreshViewTarget.pool), 0);
          assert.equal((await nonFreshViewTarget.pool.query(`SELECT count(*)::int AS count FROM pg_views
            WHERE schemaname = 'public' AND viewname = 'preexisting_view'`)).rows[0].count, 1);
          assert.equal((await nonFreshViewTarget.pool.query(`SELECT count(*)::int AS count FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`)).rows[0].count, 1);
          negatives.push({ case: 'non_fresh_database_public_view', exit: result.status, reason: result.reason,
            availability: false, database_public_tables: 0, preexisting_view_preserved: true, checkpoint_written: false });
        } finally { await nonFreshViewTarget.stop(); }

        const postWork = await mkdtemp(join(root, 'post-restore-'));
        const postGnupg = join(postWork, 'gnupg');
        const postExtract = join(postWork, 'extract');
        await mkdir(postGnupg, { mode: 0o700 });
        await mkdir(postExtract, { mode: 0o700 });
        const postBundle = join(postWork, 'post-restore.tar');
        decryptFile(backupPath, postBundle, passphraseFile, postGnupg);
        run('tar', ['-xf', postBundle, '-C', postExtract]);
        const postManifestPath = join(postExtract, 'manifest.json');
        const postManifest = JSON.parse(await readFile(postManifestPath, 'utf8'));
        assert.equal(postManifest.state.counts.cases, expectedCounts.cases);
        postManifest.state.counts.cases = expectedCounts.cases + 1;
        await writeFile(postManifestPath, JSON.stringify(postManifest, null, 2) + '\n', { mode: 0o600 });
        await chmod(postManifestPath, 0o600);
        const postBackupBundle = join(postWork, 'post-restore-manifest.tar');
        const postBackup = join(root, 'post-restore-verify.p02backup');
        run('tar', ['-cf', postBackupBundle, '-C', postExtract, 'manifest.json', 'database.dump', 'checkpoint/accepted.json']);
        encryptFile(postBackupBundle, postBackup, passphraseFile, postGnupg);
        await chmod(postBackup, 0o600);

        const partialTarget = await freshTarget(targets);
        try {
          const result = cli(['restore', '--backup', postBackup, '--passphrase-file', passphraseFile,
            '--db-socket', partialTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
            '--state-dir', partialTarget.state], true);
          assert.equal(result.reason, 'restored_state_mismatch');
          const status = JSON.parse(await readFile(join(partialTarget.state, 'availability.json'), 'utf8'));
          assert.equal(status.available, false);
          assert.equal(status.reason, 'restored_state_mismatch');
          assert.equal(existsSync(join(partialTarget.state, 'accepted.json')), false);
          const restoredPublicTables = await publicTables(partialTarget.pool);
          assert.equal(restoredPublicTables, expectedPublicTables);
          assert.deepEqual(await counts(partialTarget.pool), expectedCounts);
          const retryState = join(partialTarget.root, 'retry-state');
          const retry = cli(['restore', '--backup', backupPath, '--passphrase-file', passphraseFile,
            '--db-socket', partialTarget.root, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
            '--state-dir', retryState], true);
          assert.equal(retry.reason, 'target_not_fresh');
          const retryStatus = JSON.parse(await readFile(join(retryState, 'availability.json'), 'utf8'));
          assert.equal(retryStatus.available, false);
          assert.equal(retryStatus.reason, 'target_not_fresh');
          assert.equal(existsSync(join(retryState, 'accepted.json')), false);
          assert.deepEqual(await counts(partialTarget.pool), expectedCounts);
          negatives.push({ case: 'post_restore_verification_failure', exit: result.status, reason: result.reason,
            availability: false, database_public_tables: restoredPublicTables, restored_counts: expectedCounts,
            checkpoint_written: false, partial_target_preserved: true, reuse_attempt_reason: retry.reason,
            reuse_availability: false });
        } finally { await partialTarget.stop(); }

        receiptPath = process.env.ARES_BACKUP_RECEIPT ?? '';
        receipt = {
          status: 'PASS — local synthetic encrypted backup and clean restore only',
          format: manifest.format,
          backup: {
            bytes: backup.backup_bytes, sha256: backup.backup_sha256,
            mode: (statSync(backupPath).mode & 0o777).toString(8), ciphertext_plaintext_absent: true,
            manifest,
          },
          source: {
            database: sourceInfo.database, db_role: sourceInfo.db_role,
            socket_directory: sourceInfo.socket_directory, data_directory: sourceInfo.data_directory,
            postgres_pid: sourceInfo.postmaster_pid, server_version: sourceInfo.server_version,
            tcp_listen_addresses: sourceInfo.tcp_listen_addresses,
            connected_by_unix_socket: sourceInfo.connected_by_unix_socket,
          },
          target: {
            database: targetInfo.database, db_role: targetInfo.db_role,
            socket_directory: targetInfo.socket_directory, data_directory: targetInfo.data_directory,
            postgres_pid: targetInfo.postmaster_pid, server_version: targetInfo.server_version,
            tcp_listen_addresses: targetInfo.tcp_listen_addresses,
            connected_by_unix_socket: targetInfo.connected_by_unix_socket,
            state_files: (await readdir(target.state)).sort(),
          },
          restored: {
            observation: restoredObservation, cursor: restoredSummary.restored.cursor,
            cursor_rows: restoredCursor, case_read: restoredCaseViaApi,
            counts: restoredCounts, schema_migrations: restoredMigrations,
            checkpoint: restoredCheckpoint, checkpoint_sha256: sourceCheckpointSha,
            availability,
          },
          comparison: {
            exact_observation: true, exact_cursor_and_row: true, exact_case_history: true,
            exact_checkpoint_readback: true, availability_marked_after_verification: true,
            source_unchanged: true, isolated_target: true,
            non_public_schema_target_untouched: true, public_view_target_untouched: true,
            post_restore_failure_left_unavailable: true,
          },
          negatives,
          retention: {
            daily: 7, weekly: 4, monthly: 3, monthly_condition: 'only if affordable',
            provider_configured: false, jobs_scheduled: false, pruning_implemented: false,
          },
          open_limits: [
            'actual state owners beyond synthetic receiver DB and connector accepted.json',
            'named encrypted off-VPS/off-provider destination, access and key management',
            'delivery, scheduling and provider configuration',
            'actual Copperline/Railway recovery and composed reboot checks',
          ],
          cleanup: {
            target_clusters_stopped: true, target_directories_removed: true,
            source_fixture_stops_owned_cluster: true, source_socket_removed: true,
            disposable_gpg_agents_stopped: true,
          },
        };
        t.diagnostic(`backup sha256=${backup.backup_sha256} bytes=${backup.backup_bytes}; restored ref=${ack.observation.ref}; cursor=1; checkpoint=${sourceCheckpointSha}; negatives=${negatives.length}`);
      } finally {
        if (receiver) await receiver.close();
      }
    });
  } finally {
    for (const target of targets) await target.stop().catch(() => {});
    rmSync(root, { recursive: true, force: true });
    for (const directory of [receiverDir, sourceStateDir]) {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }
  assert.equal(targets.every((target) => !existsSync(target.root)), true);
  assert.equal(existsSync(root), false);
  assert.equal(sourceSocket ? existsSync(sourceSocket) : true, false);
  assert.equal(receiverDir ? existsSync(receiverDir) : true, false);
  assert.equal(sourceStateDir ? existsSync(sourceStateDir) : true, false);
  if (receiptPath) {
    assert.ok(receipt);
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  }
});
