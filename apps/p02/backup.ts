import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import pg from 'pg';
import { readCheckpoint } from '../connector/local.js';
import { ConnectorAck } from '../../packages/contracts/v1.js';

const FORMAT = 'ares-p02-encrypted-backup-v1';
const CHECKPOINT_NAME = 'accepted.json';
const BUNDLE_FILES = ['checkpoint/accepted.json', 'database.dump', 'manifest.json'] as const;
const commandEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', LC_ALL: 'C' };

export type BackupProfile = 'p02' | 'full';
// `p02` (default) is the original base-only, quiescent proof. `full` adds the P08/P09/P10
// state tables and reads PostgreSQL's exported snapshot so an active source can keep writing
// while the dump is taken; the checkpoint is then derived from that same snapshot.
const P02_MIGRATIONS = [1, 2, 20, 21, 22, 23] as const;
// Backups taken before core migration 23 record only migrations 1, 2, 20, 21
// and 22 without observations.provenance; before migration 22 they record only
// migrations 1, 2, 20 and 21 without hosted_sessions; before migration 21 they
// record only 1, 2 and 20 without identity_bindings; before migration 20 only
// 1 and 2 without memberships.revoked_at. All remain valid to back up and
// restore; running migrate() afterwards applies the missing core migrations.
const LEGACY_P02_MIGRATIONS = [[1, 2], [1, 2, 20], [1, 2, 20, 21], [1, 2, 20, 21, 22]] as const;
const FULL_MIGRATIONS = [1, 2, 12, 13, 14, 15, 16, 17, 20, 21, 22, 23] as const;
const P02_COUNT_KEYS = [
  'schema_migrations', 'observations', 'connector_cursors', 'cases', 'case_changes',
] as const;
const FULL_COUNT_KEYS = [
  ...P02_COUNT_KEYS,
  'p08_action_decisions', 'p08_action_rechecks', 'p08_action_recoveries', 'p08_action_requests',
  'p08_actions', 'p08_authority_changes', 'p08_authority_grants', 'p08_owner_notifications',
  'p08_pause_changes', 'p08_pauses', 'p08_recheck_runs', 'p08_tool_calls',
  'p08_tool_turn_requests', 'p08_tool_turns',
  'p09_charge_requests', 'p09_payment_links', 'p09_payment_steps', 'p09_payments',
  'p09_reconciliations', 'p09_settlement_jobs',
  'p10_chat_messages', 'p10_draft_requests', 'p10_drafts', 'p10_findings', 'p10_grant_revisions',
  'p10_handoff_acks', 'p10_handoffs', 'p10_precedent_requests', 'p10_precedent_revisions',
  'p10_precedents', 'p10_takeovers',
] as const;

function profileOf(value: BackupProfile | undefined): BackupProfile {
  return value ?? 'p02';
}

function supportedMigrationsFor(profile: BackupProfile): readonly (readonly number[])[] {
  return profile === 'full' ? [FULL_MIGRATIONS] : [P02_MIGRATIONS, ...LEGACY_P02_MIGRATIONS];
}

function isSupportedMigrations(profile: BackupProfile, migrations: unknown): boolean {
  return Array.isArray(migrations) &&
    supportedMigrationsFor(profile).some((allowed) => isDeepStrictEqual(migrations, [...allowed]));
}

function countKeysFor(profile: BackupProfile): readonly string[] {
  if (profile === 'full') return FULL_COUNT_KEYS;
  return P02_COUNT_KEYS;
}

export class RecoveryError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'RecoveryError';
  }
}

type DbEndpoint = { socket: string; port: number; user: string; database: string };
type FileDigest = { sha256: string; bytes: number };
type Counts = Record<string, number>;
type CursorRow = { lab_id: string; connector_id: string; org_id: string; source: string; cursor: number; ref: string };
type DbInfo = { database: string; db_role: string; tcp_listen_addresses: string; unix_socket_directories: string;
  data_directory: string; server_version: string; connected_by_unix_socket: boolean };
type Queryable = Pick<pg.Pool, 'query'>;
type SourceSnapshot = { checkpoint: { bytes: Buffer; sha256: string; ack: ConnectorAck }; info: DbInfo;
  migrations: number[]; counts: Counts; cursor: CursorRow; observation: unknown };
type FullSnapshotState = { info: DbInfo; migrations: number[]; counts: Counts; cursor: CursorRow;
  observation: unknown; ack: ConnectorAck };
type Availability = { available: boolean; reason?: string; format?: string; verified_at?: string; cursor?: number;
  observation_ref?: string; checkpoint_sha256?: string; backup_sha256?: string };

export type BackupManifest = {
  format: string;
  created_at: string;
  profile?: BackupProfile;
  app: {
    name: string; version: string; contract: string; schema_migrations: number[];
    node: string; postgres_server_version: string; pg_dump: string; gpg: string;
    image_pins: Record<string, string>; image_pins_sha256: string; package_lock_sha256: string;
  };
  state: {
    lab_id: string; connector_id: string; org_id: string; source: string; cursor: number; ref: string; counts: Counts;
    checkpoint: { file: string; accepted_cursor: number; observation_ref: string; duplicate: boolean };
  };
  files: Record<string, FileDigest>;
};

export type BackupOptions = { db: DbEndpoint; profile?: BackupProfile; checkpointDir?: string; output: string;
  passphraseFile: string };
export type RestoreOptions = { db: DbEndpoint; profile?: BackupProfile; backupFile: string; passphraseFile: string;
  stateDir: string };

function repoFile(...parts: string[]) {
  return fileURLToPath(new URL(parts.join('/'), new URL('../../../', import.meta.url)));
}

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function run(program: string, args: string[], failure: string, env: NodeJS.ProcessEnv = commandEnv) {
  try {
    return execFileSync(program, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new RecoveryError(failure);
  }
}

function runGpg(args: string[], gnupg: string, failure: string) {
  try {
    execFileSync('gpg', args, { env: { ...commandEnv, GNUPGHOME: gnupg }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new RecoveryError(failure);
  } finally {
    spawnSync('gpgconf', ['--homedir', gnupg, '--kill', 'all'], { env: commandEnv, stdio: 'ignore' });
  }
}

async function privateDirectory(path: string, failure: string) {
  let info;
  try { info = await lstat(path); } catch { throw new RecoveryError(failure); }
  if (!isAbsolute(path) || !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new RecoveryError(failure);
  }
}

async function privateFile(path: string, failure: string, maxBytes?: number) {
  let info;
  try { info = await lstat(path); } catch { throw new RecoveryError(failure); }
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 ||
      info.size < 1 || (maxBytes !== undefined && info.size > maxBytes)) {
    throw new RecoveryError(failure);
  }
}

async function writePrivate(path: string, contents: Buffer | string) {
  const temporary = join(dirname(path), `.tmp-${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  await chmod(path, 0o600);
}

async function writeAvailability(directory: string, availability: Availability) {
  await writePrivate(join(directory, 'availability.json'), JSON.stringify(availability) + '\n');
}

function poolFor(db: DbEndpoint) {
  return new pg.Pool({
    host: db.socket, port: db.port, user: db.user, database: db.database,
    password: '', ssl: false, options: '-c search_path=public -c timezone=UTC',
  });
}

async function inspectDb(db: Queryable, endpoint: DbEndpoint) {
  const { rows: [info] } = await db.query<DbInfo>(`SELECT
    current_database() AS database, current_user AS db_role,
    current_setting('listen_addresses') AS tcp_listen_addresses,
    current_setting('unix_socket_directories') AS unix_socket_directories,
    current_setting('data_directory') AS data_directory,
    current_setting('server_version') AS server_version,
    inet_server_addr() IS NULL AS connected_by_unix_socket`);
  if (!info.connected_by_unix_socket || info.tcp_listen_addresses !== '' ||
      info.database !== endpoint.database || info.db_role !== endpoint.user) {
    throw new RecoveryError('database_not_local');
  }
  return info;
}

async function schemaVersions(db: Queryable) {
  const { rows } = await db.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
  return rows.map((row) => row.version);
}

async function dbCounts(db: Queryable, profile: BackupProfile) {
  const keys = countKeysFor(profile);
  const { rows: [counts] } = await db.query<Counts>(`SELECT
    ${keys.map((key) => `(SELECT count(*)::int FROM ${key}) AS ${key}`).join(',\n    ')}`);
  return counts;
}

type TargetPurity = {
  extra_schemas: number; user_relations: number; user_routines: number; user_types: number;
  user_operators: number; user_collations: number; user_conversions: number;
  user_text_search_objects: number; user_opclasses: number; user_opfamilies: number;
  user_statistics: number; extensions: number; plpgsql_extensions: number;
  large_objects: number; publications: number; event_triggers: number; default_acls: number;
};

async function assertPristineTarget(pool: pg.Pool) {
  const { rows: [purity] } = await pool.query<TargetPurity>(`SELECT
    (SELECT count(*)::int FROM pg_namespace
      WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'public')
        AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%') AS extra_schemas,
    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_relations,
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_routines,
    (SELECT count(*)::int FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_types,
    (SELECT count(*)::int FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_operators,
    (SELECT count(*)::int FROM pg_collation co JOIN pg_namespace n ON n.oid = co.collnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_collations,
    (SELECT count(*)::int FROM pg_conversion cv JOIN pg_namespace n ON n.oid = cv.connamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_conversions,
    (SELECT count(*)::int FROM (
      SELECT cfgnamespace AS namespace FROM pg_ts_config
      UNION ALL SELECT dictnamespace FROM pg_ts_dict
      UNION ALL SELECT prsnamespace FROM pg_ts_parser
      UNION ALL SELECT tmplnamespace FROM pg_ts_template
    ) ts JOIN pg_namespace n ON n.oid = ts.namespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_text_search_objects,
    (SELECT count(*)::int FROM pg_opclass oc JOIN pg_namespace n ON n.oid = oc.opcnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_opclasses,
    (SELECT count(*)::int FROM pg_opfamily f JOIN pg_namespace n ON n.oid = f.opfnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_opfamilies,
    (SELECT count(*)::int FROM pg_statistic_ext se JOIN pg_namespace n ON n.oid = se.stxnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AS user_statistics,
    (SELECT count(*)::int FROM pg_extension) AS extensions,
    (SELECT count(*)::int FROM pg_extension WHERE extname = 'plpgsql') AS plpgsql_extensions,
    (SELECT count(*)::int FROM pg_largeobject_metadata) AS large_objects,
    (SELECT count(*)::int FROM pg_publication) AS publications,
    (SELECT count(*)::int FROM pg_event_trigger) AS event_triggers,
    (SELECT count(*)::int FROM pg_default_acl) AS default_acls`);
  const hasUserObjects = purity.extra_schemas !== 0 || purity.user_relations !== 0 ||
    purity.user_routines !== 0 || purity.user_types !== 0 || purity.user_operators !== 0 ||
    purity.user_collations !== 0 || purity.user_conversions !== 0 || purity.user_text_search_objects !== 0 ||
    purity.user_opclasses !== 0 || purity.user_opfamilies !== 0 || purity.user_statistics !== 0 ||
    purity.large_objects !== 0 || purity.publications !== 0 || purity.event_triggers !== 0 || purity.default_acls !== 0;
  if (hasUserObjects || purity.extensions !== 1 || purity.plpgsql_extensions !== 1) {
    throw new RecoveryError('target_not_fresh');
  }
}

async function readSourceCheckpoint(directory: string) {
  await privateDirectory(directory, 'untrusted_checkpoint');
  const file = join(directory, CHECKPOINT_NAME);
  await privateFile(file, 'untrusted_checkpoint', 65536);
  const bytes = await readFile(file);
  let ack: ConnectorAck | null;
  try { ack = await readCheckpoint(directory); }
  catch { throw new RecoveryError('checkpoint_invalid'); }
  if (!ack) throw new RecoveryError('checkpoint_invalid');
  return { bytes, sha256: sha256(bytes), ack };
}

async function snapshotSource(pool: pg.Pool, db: DbEndpoint, checkpointDir: string): Promise<SourceSnapshot> {
  const checkpoint = await readSourceCheckpoint(checkpointDir);
  try {
    const info = await inspectDb(pool, db);
    const migrations = await schemaVersions(pool);
    if (!isSupportedMigrations('p02', migrations)) throw new RecoveryError('unsupported_schema');
    const counts = await dbCounts(pool, 'p02');
    const { rows: cursorRows } = await pool.query<CursorRow>(`SELECT
      lab_id, connector_id, org_id, source, cursor, ref::text AS ref
      FROM connector_cursors WHERE ref::text = $1 AND cursor = $2`,
    [checkpoint.ack.observation.ref, checkpoint.ack.accepted_cursor]);
    if (cursorRows.length !== 1) throw new RecoveryError('source_checkpoint_mismatch');
    const cursor = cursorRows[0];
    if (cursor.org_id !== checkpoint.ack.observation.subject.org_id ||
        cursor.source !== checkpoint.ack.observation.subject.source) {
      throw new RecoveryError('source_checkpoint_mismatch');
    }
    const { rows: observations } = await pool.query<{ ref: string; record: unknown; received_at: Date }>(`
      SELECT ref::text AS ref, record, received_at FROM observations
      WHERE lab_id = $1 AND ref::text = $2`, [cursor.lab_id, cursor.ref]);
    if (observations.length !== 1) throw new RecoveryError('source_checkpoint_mismatch');
    const [row] = observations;
    const observation = typeof row.record === 'object' && row.record !== null
      ? { ...row.record, ref: row.ref, received_at: row.received_at.toISOString() } : null;
    if (!isDeepStrictEqual(observation, checkpoint.ack.observation)) throw new RecoveryError('source_checkpoint_mismatch');
    return { checkpoint, info, migrations, counts, cursor, observation };
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError('source_database_invalid');
  }
}

// Full-stack profile: every read below happens inside one exported snapshot transaction,
// so the manifest state and the pg_dump taken with --snapshot describe the exact same
// committed state while the source keeps accepting new records.
async function snapshotFullState(db: Queryable, endpoint: DbEndpoint): Promise<FullSnapshotState> {
  try {
    const info = await inspectDb(db, endpoint);
    const migrations = await schemaVersions(db);
    if (!isSupportedMigrations('full', migrations)) throw new RecoveryError('unsupported_schema');
    const counts = await dbCounts(db, 'full');
    const { rows: cursorRows } = await db.query<CursorRow>(`SELECT
      lab_id, connector_id, org_id, source, cursor, ref::text AS ref
      FROM connector_cursors ORDER BY lab_id, connector_id, org_id, source`);
    if (cursorRows.length !== 1) throw new RecoveryError('source_checkpoint_mismatch');
    const cursor = cursorRows[0];
    const { rows: observations } = await db.query<{ ref: string; record: unknown; received_at: Date }>(`
      SELECT ref::text AS ref, record, received_at FROM observations
      WHERE lab_id = $1 AND ref::text = $2`, [cursor.lab_id, cursor.ref]);
    if (observations.length !== 1) throw new RecoveryError('source_checkpoint_mismatch');
    const [row] = observations;
    const observation = typeof row.record === 'object' && row.record !== null
      ? { ...row.record, ref: row.ref, received_at: row.received_at.toISOString() } : null;
    const ack: unknown = {
      v: '1.0', accepted_cursor: cursor.cursor, observation, duplicate: false,
    };
    if (!Value.Check(ConnectorAck, ack)) throw new RecoveryError('source_checkpoint_mismatch');
    return { info, migrations, counts, cursor, observation, ack };
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError('source_database_invalid');
  }
}

async function appPins(info: DbInfo, migrations: number[]): Promise<BackupManifest['app']> {
  try {
    const pkg = JSON.parse(await readFile(repoFile('package.json'), 'utf8')) as { name?: unknown; version?: unknown };
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') throw new Error();
    const imagesBytes = await readFile(repoFile('deploy', 'p02', 'images.env'));
    const imagePins: Record<string, string> = {};
    for (const line of imagesBytes.toString('utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const split = trimmed.indexOf('=');
      if (split > 0) imagePins[trimmed.slice(0, split)] = trimmed.slice(split + 1);
    }
    if (!imagePins.NODE_IMAGE || !imagePins.POSTGRES_IMAGE) throw new Error();
    const lockBytes = await readFile(repoFile('package-lock.json'));
    return {
      name: pkg.name, version: pkg.version, contract: '1.0', schema_migrations: migrations,
      node: process.version, postgres_server_version: info.server_version,
      pg_dump: run('pg_dump', ['--version'], 'pg_dump_unavailable').trim(),
      gpg: run('gpg', ['--version'], 'gpg_unavailable').split('\n')[0].trim(),
      image_pins: imagePins, image_pins_sha256: sha256(imagesBytes), package_lock_sha256: sha256(lockBytes),
    };
  } catch {
    throw new RecoveryError('app_pins_unavailable');
  }
}

async function digestFile(path: string): Promise<FileDigest> {
  const bytes = await readFile(path);
  return { sha256: sha256(bytes), bytes: bytes.length };
}

function validateManifest(value: unknown): BackupManifest {
  if (typeof value !== 'object' || value === null) throw new RecoveryError('manifest_invalid');
  const manifest = value as Partial<BackupManifest>;
  const profile = manifest.profile === undefined ? 'p02' : manifest.profile;
  if (profile !== 'p02' && profile !== 'full') throw new RecoveryError('manifest_invalid');
  if (manifest.format !== FORMAT || typeof manifest.created_at !== 'string' || !Number.isFinite(Date.parse(manifest.created_at))) {
    throw new RecoveryError('manifest_invalid');
  }
  const app = manifest.app;
  if (!app || typeof app !== 'object' || typeof app.name !== 'string' || typeof app.version !== 'string' ||
      app.contract !== '1.0' || !isSupportedMigrations(profile, app.schema_migrations) || typeof app.node !== 'string' ||
      typeof app.postgres_server_version !== 'string' || typeof app.pg_dump !== 'string' ||
      typeof app.gpg !== 'string' || !app.gpg ||
      !app.image_pins || typeof app.image_pins !== 'object' ||
      !Object.values(app.image_pins).every((value) => typeof value === 'string') ||
      typeof app.image_pins.NODE_IMAGE !== 'string' || typeof app.image_pins.POSTGRES_IMAGE !== 'string' ||
      typeof app.image_pins_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(app.image_pins_sha256) ||
      typeof app.package_lock_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(app.package_lock_sha256)) {
    throw new RecoveryError('manifest_invalid');
  }
  const state = manifest.state;
  const countKeys = countKeysFor(profile);
  const stateCounts = (state && typeof state === 'object') ? state.counts : undefined;
  if (!state || typeof state !== 'object' || typeof state.lab_id !== 'string' || typeof state.connector_id !== 'string' ||
      typeof state.org_id !== 'string' || typeof state.source !== 'string' || !Number.isInteger(state.cursor) ||
      state.cursor < 1 || typeof state.ref !== 'string' || !stateCounts || typeof stateCounts !== 'object' ||
      !isDeepStrictEqual(Object.keys(stateCounts).sort(), [...countKeys].sort()) ||
      !countKeys.every((key) => Number.isInteger(stateCounts[key]) && stateCounts[key] >= 0) ||
      !state.checkpoint || typeof state.checkpoint !== 'object' || state.checkpoint.file !== 'checkpoint/accepted.json' ||
      state.checkpoint.accepted_cursor !== state.cursor || state.checkpoint.observation_ref !== state.ref ||
      typeof state.checkpoint.duplicate !== 'boolean') {
    throw new RecoveryError('manifest_invalid');
  }
  const files = manifest.files;
  if (!files || typeof files !== 'object' || !isDeepStrictEqual(Object.keys(files).sort(),
    ['checkpoint/accepted.json', 'database.dump'])) {
    throw new RecoveryError('manifest_invalid');
  }
  for (const name of Object.keys(files)) {
    const digest = files[name];
    if (!digest || typeof digest !== 'object' || typeof digest.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(digest.sha256) || !Number.isInteger(digest.bytes) || digest.bytes < 1) {
      throw new RecoveryError('manifest_invalid');
    }
  }
  return manifest as BackupManifest;
}

export async function createBackup(options: BackupOptions) {
  const profile = profileOf(options.profile);
  if (profile !== 'p02' && profile !== 'full') throw new RecoveryError('invalid_arguments');
  await privateDirectory(options.db.socket, 'untrusted_database_socket');
  if (profile === 'p02') await privateDirectory(options.checkpointDir ?? '', 'untrusted_checkpoint');
  await privateFile(options.passphraseFile, 'untrusted_passphrase', 4096);
  if (!options.output || await lstat(options.output).then(() => true, () => false)) throw new RecoveryError('backup_exists');
  const stage = await mkdtemp(join(tmpdir(), 'ares-b-'));
  const gnupg = join(stage, 'gnupg');
  const pool = poolFor(options.db);
  try {
    await mkdir(join(stage, 'checkpoint'), { mode: 0o700 });
    await mkdir(gnupg, { mode: 0o700 });
    const dump = join(stage, 'database.dump');
    const checkpointFile = join(stage, 'checkpoint', CHECKPOINT_NAME);
    let manifest: BackupManifest;
    let observation: ConnectorAck['observation'];
    let checkpointSha: string;
    if (profile === 'p02') {
      // Quiescent base-only proof: the live connector checkpoint must match the database
      // before and after pg_dump, and no record may arrive while the dump runs.
      const before = await snapshotSource(pool, options.db, options.checkpointDir!);
      await writePrivate(checkpointFile, before.checkpoint.bytes);
      run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--no-password',
        '--host', options.db.socket, '--port', String(options.db.port), '--username', options.db.user,
        '--dbname', options.db.database, '--file', dump], 'pg_dump_failed');
      await chmod(dump, 0o600);
      const after = await snapshotSource(pool, options.db, options.checkpointDir!);
      if (!isDeepStrictEqual(before, after)) throw new RecoveryError('source_changed_during_export');
      const files: Record<string, FileDigest> = {
        'database.dump': await digestFile(dump),
        'checkpoint/accepted.json': await digestFile(checkpointFile),
      };
      manifest = {
        format: FORMAT, created_at: new Date().toISOString(), app: await appPins(after.info, after.migrations),
        state: {
          lab_id: after.cursor.lab_id, connector_id: after.cursor.connector_id,
          org_id: after.cursor.org_id, source: after.cursor.source,
          cursor: after.checkpoint.ack.accepted_cursor, ref: after.checkpoint.ack.observation.ref,
          counts: after.counts,
          checkpoint: { file: 'checkpoint/accepted.json', accepted_cursor: after.checkpoint.ack.accepted_cursor,
            observation_ref: after.checkpoint.ack.observation.ref, duplicate: after.checkpoint.ack.duplicate },
        },
        files,
      };
      observation = after.checkpoint.ack.observation;
      checkpointSha = files['checkpoint/accepted.json'].sha256;
    } else {
      // Full-stack profile: take one exported snapshot, read its state and pg_dump from that
      // exact snapshot while the live source keeps accepting new records, and derive the
      // connector checkpoint from the snapshot cursor and observation.
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const { rows: [{ snapshot }] } = await client.query<{ snapshot: string }>(
          'SELECT pg_export_snapshot() AS snapshot');
        const state = await snapshotFullState(client, options.db);
        await writePrivate(checkpointFile, Buffer.from(JSON.stringify(state.ack) + '\n'));
        run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--no-password',
          '--snapshot', snapshot,
          '--host', options.db.socket, '--port', String(options.db.port), '--username', options.db.user,
          '--dbname', options.db.database, '--file', dump], 'pg_dump_failed');
        await chmod(dump, 0o600);
        await client.query('COMMIT');
        const files: Record<string, FileDigest> = {
          'database.dump': await digestFile(dump),
          'checkpoint/accepted.json': await digestFile(checkpointFile),
        };
        manifest = {
          format: FORMAT, created_at: new Date().toISOString(), profile: 'full',
          app: await appPins(state.info, state.migrations),
          state: {
            lab_id: state.cursor.lab_id, connector_id: state.cursor.connector_id,
            org_id: state.cursor.org_id, source: state.cursor.source,
            cursor: state.ack.accepted_cursor, ref: state.ack.observation.ref,
            counts: state.counts,
            checkpoint: { file: 'checkpoint/accepted.json', accepted_cursor: state.ack.accepted_cursor,
              observation_ref: state.ack.observation.ref, duplicate: state.ack.duplicate },
          },
          files,
        };
        observation = state.ack.observation;
        checkpointSha = files['checkpoint/accepted.json'].sha256;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
        throw error;
      } finally {
        client.release(discard);
      }
    }
    await writePrivate(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const bundle = join(stage, 'bundle.tar');
    run('tar', ['-cf', bundle, '-C', stage, 'manifest.json', 'database.dump', 'checkpoint/accepted.json'], 'bundle_failed');
    await chmod(bundle, 0o600);
    const encrypted = join(stage, 'backup.gpg');
    runGpg(['--batch', '--yes', '--no-tty', '--no-symkey-cache', '--pinentry-mode', 'loopback',
      '--passphrase-file', options.passphraseFile, '--symmetric', '--cipher-algo', 'AES256',
      '--s2k-digest-algo', 'SHA512', '--output', encrypted, bundle], gnupg, 'encrypt_failed');
    await chmod(encrypted, 0o600);
    await copyFile(encrypted, options.output, constants.COPYFILE_EXCL);
    await chmod(options.output, 0o600);
    const encryptedDigest = await digestFile(options.output);
    return {
      status: 'ok', action: 'backup', backup_file: options.output,
      backup_bytes: encryptedDigest.bytes, backup_sha256: encryptedDigest.sha256,
      manifest, observation, checkpoint_sha256: checkpointSha,
    };
  } finally {
    await pool.end();
    await rm(stage, { recursive: true, force: true });
  }
}

export async function restoreBackup(options: RestoreOptions) {
  await privateDirectory(options.db.socket, 'untrusted_database_socket');
  await privateFile(options.passphraseFile, 'untrusted_passphrase', 4096);
  await privateFile(options.backupFile, 'backup_invalid');
  if (!isAbsolute(options.stateDir)) throw new RecoveryError('target_state_not_fresh');
  await privateDirectory(dirname(options.stateDir), 'target_state_not_fresh');
  if (await lstat(options.stateDir).then(() => true, () => false)) throw new RecoveryError('target_state_not_fresh');
  await mkdir(options.stateDir, { mode: 0o700 });
  const work = await mkdtemp(join(tmpdir(), 'ares-r-'));
  const gnupg = join(work, 'gnupg');
  const extract = join(work, 'extract');
  const pool = poolFor(options.db);
  try {
    await writeAvailability(options.stateDir, { available: false, reason: 'restore_started' });
    await mkdir(gnupg, { mode: 0o700 });
    await mkdir(extract, { mode: 0o700 });
    const bundle = join(work, 'bundle.tar');
    runGpg(['--batch', '--yes', '--no-tty', '--no-symkey-cache', '--pinentry-mode', 'loopback',
      '--passphrase-file', options.passphraseFile, '--decrypt', '--output', bundle, options.backupFile], gnupg, 'decrypt_failed');
    await chmod(bundle, 0o600);
    const listing = run('tar', ['-tf', bundle], 'bundle_invalid').split('\n').filter(Boolean).sort();
    if (!isDeepStrictEqual(listing, [...BUNDLE_FILES].sort())) throw new RecoveryError('bundle_invalid');
    run('tar', ['-xf', bundle, '-C', extract], 'bundle_invalid');
    for (const name of [...BUNDLE_FILES]) {
      const path = join(extract, name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new RecoveryError('bundle_invalid');
      await chmod(path, 0o600);
    }
    await chmod(join(extract, 'checkpoint'), 0o700);
    const manifestBytes = await readFile(join(extract, 'manifest.json'));
    let parsed: unknown;
    try { parsed = JSON.parse(manifestBytes.toString('utf8')); }
    catch { throw new RecoveryError('manifest_invalid'); }
    const manifest = validateManifest(parsed);
    const profile = manifest.profile === undefined ? 'p02' : manifest.profile;
    for (const name of ['database.dump', 'checkpoint/accepted.json']) {
      if (!isDeepStrictEqual(await digestFile(join(extract, name)), manifest.files[name])) {
        throw new RecoveryError('manifest_hash_mismatch');
      }
    }
    let ack: ConnectorAck | null;
    try { ack = await readCheckpoint(join(extract, 'checkpoint')); }
    catch { throw new RecoveryError('checkpoint_invalid'); }
    if (!ack || ack.accepted_cursor !== manifest.state.cursor || ack.observation.ref !== manifest.state.ref ||
        ack.duplicate !== manifest.state.checkpoint.duplicate) {
      throw new RecoveryError('manifest_state_mismatch');
    }
    const info = await inspectDb(pool, options.db);
    await assertPristineTarget(pool);
    run('pg_restore', ['--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges', '--no-password',
      '--host', options.db.socket, '--port', String(options.db.port), '--username', options.db.user,
      '--dbname', options.db.database, join(extract, 'database.dump')], 'pg_restore_failed');
    let migrations: number[];
    let counts: Counts;
    let cursorRows: CursorRow[];
    let observations: { ref: string; record: unknown; received_at: Date }[];
    try {
      migrations = await schemaVersions(pool);
      counts = await dbCounts(pool, profile);
      const result = await pool.query<CursorRow>(`SELECT
        lab_id, connector_id, org_id, source, cursor, ref::text AS ref
        FROM connector_cursors WHERE lab_id = $1 AND connector_id = $2 AND org_id = $3 AND source = $4`,
      [manifest.state.lab_id, manifest.state.connector_id, manifest.state.org_id, manifest.state.source]);
      cursorRows = result.rows;
      const obs = await pool.query<{ ref: string; record: unknown; received_at: Date }>(`
        SELECT ref::text AS ref, record, received_at FROM observations
        WHERE lab_id = $1 AND ref::text = $2`, [manifest.state.lab_id, manifest.state.ref]);
      observations = obs.rows;
    } catch {
      throw new RecoveryError('restored_database_invalid');
    }
    if (!isDeepStrictEqual(migrations, manifest.app.schema_migrations) ||
        !isDeepStrictEqual(counts, manifest.state.counts) || cursorRows.length !== 1 ||
        cursorRows[0].cursor !== manifest.state.cursor || cursorRows[0].ref !== manifest.state.ref ||
        observations.length !== 1) {
      throw new RecoveryError('restored_state_mismatch');
    }
    const [observationRow] = observations;
    const observation = typeof observationRow.record === 'object' && observationRow.record !== null
      ? { ...observationRow.record, ref: observationRow.ref, received_at: observationRow.received_at.toISOString() } : null;
    if (!isDeepStrictEqual(observation, ack.observation)) throw new RecoveryError('restored_state_mismatch');
    const checkpointBytes = await readFile(join(extract, 'checkpoint', CHECKPOINT_NAME));
    await writePrivate(join(options.stateDir, CHECKPOINT_NAME), checkpointBytes);
    let targetAck: ConnectorAck | null;
    try { targetAck = await readCheckpoint(options.stateDir); }
    catch { throw new RecoveryError('checkpoint_invalid'); }
    if (!targetAck || !isDeepStrictEqual(targetAck, ack)) throw new RecoveryError('checkpoint_invalid');
    const availability: Availability = {
      available: true, format: FORMAT, verified_at: new Date().toISOString(),
      cursor: ack.accepted_cursor, observation_ref: ack.observation.ref,
      checkpoint_sha256: manifest.files['checkpoint/accepted.json'].sha256,
      backup_sha256: sha256(await readFile(options.backupFile)),
    };
    await writeAvailability(options.stateDir, availability);
    return {
      status: 'ok', action: 'restore', availability, manifest,
      restored: {
        cursor: ack.accepted_cursor, observation: ack.observation, checkpoint: targetAck,
        counts, schema_migrations: migrations, db: info,
      },
    };
  } catch (error) {
    const reason = error instanceof RecoveryError ? error.reason : 'restore_failed';
    await writeAvailability(options.stateDir, { available: false, reason }).catch(() => {});
    throw error instanceof RecoveryError ? error : new RecoveryError(reason);
  } finally {
    await pool.end();
    await rm(work, { recursive: true, force: true });
  }
}

function parseCli(argv: string[]): { action: 'backup'; options: BackupOptions } | { action: 'restore'; options: RestoreOptions } {
  const [action, ...rest] = argv;
  if (action !== 'backup' && action !== 'restore') throw new RecoveryError('invalid_arguments');
  const allowed = action === 'backup'
    ? ['db-socket', 'db-port', 'db-user', 'db-name', 'checkpoint-dir', 'output', 'passphrase-file', 'profile']
    : ['backup', 'db-socket', 'db-port', 'db-user', 'db-name', 'state-dir', 'passphrase-file'];
  if (rest.length % 2 !== 0) throw new RecoveryError('invalid_arguments');
  const opts: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    if (!flag.startsWith('--')) throw new RecoveryError('invalid_arguments');
    const name = flag.slice(2);
    if (!allowed.includes(name) || Object.hasOwn(opts, name)) throw new RecoveryError('invalid_arguments');
    opts[name] = rest[index + 1];
  }
  const profileValue = opts.profile;
  if (profileValue !== undefined && profileValue !== 'p02' && profileValue !== 'full') {
    throw new RecoveryError('invalid_arguments');
  }
  const profile = profileValue as BackupProfile | undefined;
  const required = action === 'backup'
    ? ['db-socket', 'db-port', 'db-user', 'db-name', 'output', 'passphrase-file',
        ...(profile === 'full' ? [] : ['checkpoint-dir'])]
    : allowed;
  if (required.some((name) => !Object.hasOwn(opts, name) || !opts[name])) throw new RecoveryError('invalid_arguments');
  const port = Number(opts['db-port']);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RecoveryError('invalid_arguments');
  const db = { socket: opts['db-socket'], port, user: opts['db-user'], database: opts['db-name'] };
  if (action === 'backup') {
    return { action, options: { db, profile, checkpointDir: opts['checkpoint-dir'], output: opts.output,
      passphraseFile: opts['passphrase-file'] } };
  }
  return { action, options: { db, backupFile: opts.backup, passphraseFile: opts['passphrase-file'], stateDir: opts['state-dir'] } };
}

const invokedPath = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  try {
    const parsed = parseCli(process.argv.slice(2));
    const result = parsed.action === 'backup'
      ? await createBackup(parsed.options)
      : await restoreBackup(parsed.options);
    console.log(JSON.stringify(result));
  } catch (error) {
    const reason = error instanceof RecoveryError ? error.reason : 'failed';
    console.error(JSON.stringify({ status: 'failed', reason }));
    process.exitCode = 1;
  }
}
