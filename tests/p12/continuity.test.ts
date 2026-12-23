// P12 Part B2: local continuity under pressure with synthetic fixtures only.
// A separate source process keeps producing records through the real local
// connector while the API and worker restart, PostgreSQL is backed up and
// restored with P02's full profile, and a worker is killed mid-dispatch and
// recovered from native readback with no new native attempt.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { Intervene } from '../../packages/p10/intervene.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import {
  FRESHNESS_STALE_AFTER_SECONDS, FRESHNESS_SUSTAINED_AFTER_SECONDS,
  P12_AGENT_INVOICE, P12_CASE_INVOICE, P12_CONNECTOR_ID, P12_CONNECTOR_SCOPE,
  P12_CONNECTOR_TOKEN, P12_LAB, P12_OPERATOR, P12_ORG, disputeRecord,
  grantInput, holdInput, makeErp, p09FixtureConfig, writeApprovalsMap, writeJsonPrivate,
  gitBranch, gitRevision, gitTree,
  type ActivityProcessConfig, type ApiProcessConfig, type WorkerProcessConfig,
} from '../../apps/p12/common.js';
import { readCheckpoint } from '../../apps/connector/local.js';
import {
  isPidAlive, killProcess, requestJson, sleep, spawnReady, stopProcess, waitFor, waitForMarker,
  type SpawnedProcess,
} from './harness.js';

const API_SCRIPT = fileURLToPath(new URL('../../apps/p12/api-process.js', import.meta.url));
const WORKER_SCRIPT = fileURLToPath(new URL('../../apps/p12/worker-process.js', import.meta.url));
const ACTIVITY_SCRIPT = fileURLToPath(new URL('../../apps/p12/activity-process.js', import.meta.url));
const BACKUP_CLI = fileURLToPath(new URL('../../apps/p02/backup.js', import.meta.url));
const WORKER_CONTROL_TOKEN = 'p12-worker-control-token';
const API_CONTROL_TOKEN = 'p12-api-control-token';
const EXPECTED_MIGRATIONS = [1, 2, 12, 13, 14, 15, 16, 17, 20, 21, 22, 23];
const APPLY_PATH = '/api/method/frappe.model.workflow.apply_workflow';

type Json = Record<string, any>;

function isApplyCall(entry: { method: string; path: string }): boolean {
  return entry.method === 'POST' && entry.path === APPLY_PATH;
}

function applyCallCount(erp: ReturnType<typeof makeErp>): number {
  return erp.callLog.filter(isApplyCall).length;
}

function parseActivityLog(path: string): Json[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0);
  const entries: Json[] = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line) as Json); } catch { /* partial trailing line while writing */ }
  }
  return entries;
}

function parseTicketLog(path: string): Json[] {
  return parseActivityLog(path);
}

function acceptedCursors(entries: Json[]): number[] {
  return entries.filter((entry) => entry.event === 'accepted')
    .map((entry) => Number(entry.cursor));
}

function retryEventsAfter(entries: Json[], sinceMs: number): Json[] {
  return entries.filter((entry) => entry.event === 'retry' &&
    typeof entry.at === 'string' && Date.parse(entry.at) >= sinceMs);
}

function activityNativeId(cursor: number): string {
  return `p12-activity-${String(cursor).padStart(8, '0')}`;
}

function runBackupCli(args: string[]): Json {
  const result = spawnSync(process.execPath, [BACKUP_CLI, ...args], {
    env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, `backup cli failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as Json;
}

async function callJson(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Json> {
  const response = await requestJson(method, url, {
    body: body === undefined ? undefined : body,
  });
  assert.ok(response.status >= 200 && response.status < 300,
    `${method} ${url} -> ${response.status} ${response.text}`);
  return response.body as Json;
}

test('P12 continuity: process restarts, PostgreSQL restore, pause gates and mid-dispatch worker recovery', async (t) => {
  const revision = gitRevision();
  const tree = gitTree();
  const branch = gitBranch();
  const receiptPath = process.env.ARES_P12_CONTINUITY_RECEIPT ?? '';
  const scratch = mkdtempSync('/tmp/ares-p12-');
  chmodSync(scratch, 0o700);
  const logsDir = join(scratch, 'logs');
  const configDir = join(scratch, 'config');
  const connDir = join(scratch, 'conn');
  const connRestoredDir = join(scratch, 'conn-restored');
  const checkpointDir = join(scratch, 'checkpoint');
  const restoredStateDir = join(scratch, 'restored-state');
  for (const dir of [logsDir, configDir, connDir, connRestoredDir, checkpointDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const activityLogInitial = join(logsDir, 'activity-initial.jsonl');
  const activityLogRestored = join(logsDir, 'activity-restored.jsonl');
  const tickLogPath = join(logsDir, 'recheck-ticks.jsonl');
  const markerPath = join(scratch, 'marker-native-call.json');
  const passphrasePath = join(scratch, 'passphrase');
  writeFileSync(passphrasePath, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  chmodSync(passphrasePath, 0o600);

  const spawned: SpawnedProcess[] = [];
  const cleanup: Json = {
    git_revision: revision,
    processes_stopped: [] as Json[],
    ports_used: [] as number[],
    reserved_ports_used: false,
    erp_fixture_closed: false,
    all_children_exited: false,
    scratch_removed: false,
    scratch_socket_removed: false,
    database_cluster_stopped_by_disposable_lab: false,
  };
  let receipt: Json | undefined;
  let erp: ReturnType<typeof makeErp> | undefined;
  let dbSocket = '';

  function recordPort(url: string): void {
    const parsed = new URL(url);
    const port = Number(parsed.port);
    assert.ok(Number.isInteger(port) && port > 0, `invalid port in ${url}`);
    assert.notEqual(port, 3101, `reserved port in ${url}`);
    assert.notEqual(port, 3102, `reserved port in ${url}`);
    cleanup.ports_used.push(port);
  }

  try {
    await disposableLab(async (store, pool) => {
      dbSocket = String(pool.options.host ?? '');
      assert.match(dbSocket, /^\/tmp\/ares-p01-[A-Za-z0-9]+$/);
      const dbBase = { socket: dbSocket, port: 5432, user: 'ares_fixture' };
      const approvalsPath = join(configDir, 'approvals.json');
      const freshnessPath = join(configDir, 'freshness.json');
      const p09ConfigPath = join(configDir, 'p09-config.json');
      writeJsonPrivate(freshnessPath, {
        v: '1.0', stale_after_seconds: FRESHNESS_STALE_AFTER_SECONDS,
        sustained_after_seconds: FRESHNESS_SUSTAINED_AFTER_SECONDS,
      });
      const parentIntervene = new Intervene({ pool, freshnessPath: pathToFileURL(freshnessPath) });

      async function launchApi(name: string, database: string, connectorDir: string): Promise<SpawnedProcess> {
        assertNoReserved(connectorDir);
        const config: ApiProcessConfig = {
          db: { ...dbBase, database }, controlToken: API_CONTROL_TOKEN,
          erpBaseUrl: erp!.baseUrl, approvalsPath, freshnessPath, p09ConfigPath, connectorDir,
        };
        const configPath = join(configDir, `${name}.json`);
        writeJsonPrivate(configPath, config);
        const proc = await spawnReady({
          name, script: API_SCRIPT, configPath,
          logPath: join(logsDir, `${name}.log`), readyPrefix: 'P12_API_READY',
        });
        spawned.push(proc);
        assert.equal(proc.ready.git_revision, revision);
        assert.equal(proc.ready.git_tree, tree);
        assert.equal(proc.ready.pid, proc.pid);
        recordPort(String(proc.ready.operator_url));
        recordPort(String(proc.ready.owner_url));
        assert.equal(proc.ready.database, database);
        return proc;
      }

      async function launchWorker(name: string, database: string): Promise<SpawnedProcess> {
        const config: WorkerProcessConfig = {
          db: { ...dbBase, database }, controlToken: WORKER_CONTROL_TOKEN,
          erpBaseUrl: erp!.baseUrl, approvalsPath,
          recheckIntervalMs: 700, tickLogPath,
        };
        const configPath = join(configDir, `${name}.json`);
        writeJsonPrivate(configPath, config);
        const proc = await spawnReady({
          name, script: WORKER_SCRIPT, configPath,
          logPath: join(logsDir, `${name}.log`), readyPrefix: 'P12_WORKER_READY',
        });
        spawned.push(proc);
        assert.equal(proc.ready.git_revision, revision);
        assert.equal(proc.ready.pid, proc.pid);
        recordPort(String(proc.ready.control_url));
        assert.equal(proc.ready.database, database);
        return proc;
      }

      async function launchActivity(
        name: string, socketDir: string, stateDir: string, logPath: string, label: string,
      ): Promise<SpawnedProcess> {
        const config: ActivityProcessConfig = {
          socketDir, checkpointDir: stateDir, token: P12_CONNECTOR_TOKEN,
          intervalMs: 150, logPath, label,
        };
        const configPath = join(configDir, `${name}.json`);
        writeJsonPrivate(configPath, config);
        const proc = await spawnReady({
          name, script: ACTIVITY_SCRIPT, configPath,
          logPath: join(logsDir, `${name}.log`), readyPrefix: 'P12_ACTIVITY_READY',
        });
        spawned.push(proc);
        assert.equal(proc.ready.git_revision, revision);
        assert.equal(proc.ready.pid, proc.pid);
        return proc;
      }

      function assertNoReserved(url: string): void {
        if (/:(3101|3102)/.test(url)) throw new Error(`reserved live-proof port in ${url}`);
      }

      async function workerCall(
        worker: SpawnedProcess, method: 'GET' | 'POST', path: string, body?: unknown,
      ): Promise<{ status: number; body: Json; text: string }> {
        return requestJson(method, `${String(worker.ready.control_url)}${path}`, {
          token: WORKER_CONTROL_TOKEN, body,
        });
      }

      async function observationRowsForSubject(invoiceName: string, prefix?: string): Promise<Array<{
        native_id: string | null; revision: number | null; received_at: Date;
      }>> {
        const params: unknown[] = [P12_LAB, P12_ORG, invoiceName];
        let filter = '';
        if (prefix) {
          params.push(`${prefix}%`);
          filter = ` AND record->>'native_id' LIKE $4`;
        }
        const { rows } = await pool.query<{
          native_id: string | null; revision: number | null; received_at: Date;
        }>(`
          SELECT record->>'native_id' AS native_id,
                 (record->>'source_revision')::int AS revision,
                 received_at
          FROM observations
          WHERE lab_id=$1 AND org_id=$2 AND source='billing' AND native_invoice_id=$3${filter}
          ORDER BY received_at, ref`, params);
        return rows;
      }

      async function subjectStats(invoiceName: string): Promise<{
        count: number; latest: string | null; earliest: string | null;
      }> {
        const { rows: [row] } = await pool.query<{
          count: number; latest: Date | null; earliest: Date | null;
        }>(`
          SELECT count(*)::int AS count, max(received_at) AS latest, min(received_at) AS earliest
          FROM observations
          WHERE lab_id=$1 AND org_id=$2 AND source='billing' AND native_invoice_id=$3`,
        [P12_LAB, P12_ORG, invoiceName]);
        return {
          count: row.count,
          latest: row.latest ? row.latest.toISOString() : null,
          earliest: row.earliest ? row.earliest.toISOString() : null,
        };
      }

      try {
        // -------- Setup --------
        await migrateP08(pool);
        await migrateP09(pool);
        await migrateP10(pool);
        const migrations = (await pool.query<{ version: number }>(
          'SELECT version FROM schema_migrations ORDER BY version')).rows.map((row) => row.version);
        assert.deepEqual(migrations, EXPECTED_MIGRATIONS);
        await pool.query('INSERT INTO connector_scopes VALUES ($1,$2,$3,$4)', [
          P12_CONNECTOR_SCOPE.labId, P12_CONNECTOR_SCOPE.connectorId,
          P12_CONNECTOR_SCOPE.orgId, P12_CONNECTOR_SCOPE.source,
        ]);
        erp = makeErp();
        await erp.start();
        recordPort(erp.baseUrl);
        writeApprovalsMap(approvalsPath, erp);
        writeJsonPrivate(p09ConfigPath, p09FixtureConfig());

        const api1 = await launchApi('api-initial', 'postgres', connDir);
        const worker1 = await launchWorker('worker-initial', 'postgres');
        const activity1 = await launchActivity('activity-initial', connDir, checkpointDir, activityLogInitial, 'initial');
        const operatorUrl1 = String(api1.ready.operator_url);
        const ownerUrl1 = String(api1.ready.owner_url);

        await waitFor(() => acceptedCursors(parseActivityLog(activityLogInitial)).length >= 2,
          { timeoutMs: 20000, intervalMs: 100, label: 'initial activity accepts' });
        const movingObservation = await store.ingest(
          { labId: P12_LAB, connectorId: P12_CONNECTOR_ID },
          disputeRecord(P12_CASE_INVOICE, 'p12-moving-seed', 21000, '2026-12-22T18:00:00.000Z'));
        const agentObservation = await store.ingest(
          { labId: P12_LAB, connectorId: P12_CONNECTOR_ID },
          disputeRecord(P12_AGENT_INVOICE, 'p12-agent-seed', 31000, '2026-12-22T18:00:00.000Z'));

        const openMovingRes = await requestJson('POST', `${operatorUrl1}/api/v1/cases`, {
          body: { v: '1.0', request_id: 'p12-open-moving', evidence_ref: movingObservation.ref },
        });
        assert.equal(openMovingRes.status, 201, openMovingRes.text);
        const movingCase = openMovingRes.body as Json;
        assert.equal(movingCase.status, 'open');
        const openAgentRes = await requestJson('POST', `${operatorUrl1}/api/v1/cases`, {
          body: { v: '1.0', request_id: 'p12-open-agent', evidence_ref: agentObservation.ref },
        });
        assert.equal(openAgentRes.status, 201, openAgentRes.text);
        const agentCase = openAgentRes.body as Json;
        assert.equal(agentCase.status, 'open');

        const draftRes = await requestJson('POST', `${operatorUrl1}/api/v1/drafts`, {
          body: {
            v: '1.0', request_id: 'p12-draft-1', case_id: movingCase.case_id,
            object_kind: 'finding', object_ref: 'p12-draft-obj-1',
            expected_draft_revision: 0, base_revision: movingCase.revision,
            body: {
              note: 'Draft kept open while the source keeps moving',
              severity: 'high', confidence: 0.8,
            },
          },
        });
        assert.equal(draftRes.status, 200, draftRes.text);
        const draftView = draftRes.body as Json;
        assert.equal(draftView.draft_revision, 1);
        assert.equal(draftView.object_changed, false);

        const nowMs = Date.now();
        const validFrom = new Date(nowMs - 5 * 60_000).toISOString();
        const validUntil = new Date(nowMs + 6 * 3600_000).toISOString();
        const grantAgentRes = await callJson('POST', `${ownerUrl1}/api/v1/authority/changes`,
          grantInput('p12-grant-agent', 'p12-grant-agent-enable',
            `${P12_ORG}:ap:${P12_AGENT_INVOICE}`, validFrom, validUntil));
        const grantMovingRes = await callJson('POST', `${ownerUrl1}/api/v1/authority/changes`,
          grantInput('p12-grant-moving', 'p12-grant-moving-enable',
            `${P12_ORG}:ap:${P12_CASE_INVOICE}`, validFrom, validUntil));
        assert.equal(grantAgentRes.status, 'active');
        assert.equal(grantMovingRes.status, 'active');

        const pauseCaseRes = await callJson('POST', `${ownerUrl1}/api/v1/pauses`, {
          v: '1.0', request_id: 'p12-pause-case', kind: 'pause', scope: 'case',
          case_id: movingCase.case_id,
          reason: 'Case paused while the source keeps moving and the stack restarts.',
        });
        const pauseGlobalRes = await callJson('POST', `${ownerUrl1}/api/v1/pauses`, {
          v: '1.0', request_id: 'p12-pause-global', kind: 'pause', scope: 'global',
          reason: 'Lab paused while the API and worker processes restart.',
        });
        assert.ok(pauseGlobalRes.global);
        assert.ok(pauseGlobalRes.cases.some((item: Json) => item.case_id === movingCase.case_id));
        const pauseStateInitial = pauseGlobalRes;

        const initialFreshState = await waitFor(async () => {
          const state = await parentIntervene.caseState(P12_OPERATOR, movingCase.case_id);
          return state.stale === false && state.incident.sustained === true &&
            state.incident.active_past_threshold === true &&
            state.local_pause !== null && state.global_pause !== null ? state : null;
        }, { timeoutMs: 15000, intervalMs: 100, label: 'initial fresh and sustained case state' });
        assert.equal(initialFreshState.local_pause?.case_id, movingCase.case_id);
        assert.ok(initialFreshState.global_pause);

        const initialAcceptedBeforeOutage = acceptedCursors(parseActivityLog(activityLogInitial));
        assert.ok(initialAcceptedBeforeOutage.length >= 2);

        // -------- Process restarts and outage observation --------
        const apiStop = await stopProcess(api1, 'SIGTERM', 5000);
        assert.equal(apiStop.forced_kill, false);
        assert.equal(apiStop.code, 0);
        const outageStartMs = Date.now();
        const worker1Stop = await stopProcess(worker1, 'SIGTERM', 5000);
        assert.equal(worker1Stop.forced_kill, false);
        assert.equal(worker1Stop.code, 0);

        const worker2 = await launchWorker('worker-after-api-down', 'postgres');
        assert.notEqual(worker2.pid, worker1.pid);
        assert.equal(worker2.ready.git_revision, revision);

        const statsAtOutageStart = await subjectStats(P12_CASE_INVOICE);
        assert.ok(statsAtOutageStart.latest);
        const outageState = await waitFor(async () => {
          const state = await parentIntervene.caseState(P12_OPERATOR, movingCase.case_id);
          return state.stale === true && state.incident.sustained === true &&
            state.incident.active_past_threshold === true ? state : null;
        }, { timeoutMs: 12000, intervalMs: 100, label: 'stale and sustained during API outage' });
        assert.equal(outageState.source_read_at, statsAtOutageStart.latest);
        assert.ok(outageState.checked_at > outageState.source_read_at!);
        assert.equal(outageState.local_pause?.case_id, movingCase.case_id);
        assert.ok(outageState.global_pause);

        await waitFor(() => retryEventsAfter(parseActivityLog(activityLogInitial), outageStartMs).length >= 1,
          { timeoutMs: 8000, intervalMs: 100, label: 'activity retries during API outage' });
        const retryEntries = retryEventsAfter(parseActivityLog(activityLogInitial), outageStartMs);
        assert.ok(retryEntries.some((entry) => entry.error));

        const api2 = await launchApi('api-after-restart', 'postgres', connDir);
        assert.notEqual(api2.pid, api1.pid);
        assert.equal(api2.ready.git_revision, revision);
        const operatorUrl2 = String(api2.ready.operator_url);
        const ownerUrl2 = String(api2.ready.owner_url);

        const recoveredState = await waitFor(async () => {
          const response = await requestJson('GET', `${operatorUrl2}/api/v1/cases/${movingCase.case_id}/state`);
          if (response.status !== 200) return null;
          const state = response.body as Json;
          return state.stale === false && state.source_read_at &&
            statsAtOutageStart.latest &&
            Date.parse(state.source_read_at) > Date.parse(statsAtOutageStart.latest) &&
            state.local_pause !== null && state.global_pause !== null ? state : null;
        }, { timeoutMs: 15000, intervalMs: 100, label: 'fresh state after API restart' });
        assert.equal(recoveredState.incident.sustained, true);

        const acceptedAfterOutage = acceptedCursors(parseActivityLog(activityLogInitial));
        assert.ok(acceptedAfterOutage.length > initialAcceptedBeforeOutage.length);
        acceptedAfterOutage.forEach((cursor, index) => assert.equal(cursor, index + 1,
          `activity cursor gap or duplicate at position ${index}`));
        const latestAcceptedCursor = Math.max(...acceptedAfterOutage);
        const activityRows = await observationRowsForSubject(P12_CASE_INVOICE, 'p12-activity-');
        const rowByNativeId = new Map<string, number>();
        for (const row of activityRows) {
          if (row.native_id) rowByNativeId.set(row.native_id, (rowByNativeId.get(row.native_id) ?? 0) + 1);
        }
        for (let cursor = 1; cursor <= latestAcceptedCursor; cursor += 1) {
          assert.equal(rowByNativeId.get(activityNativeId(cursor)), 1,
            `accepted cursor ${cursor} must have exactly one observation`);
        }
        for (const count of rowByNativeId.values()) assert.equal(count, 1, 'no duplicate observation rows');
        const cursorRow = (await pool.query<{ cursor: number }>(
          'SELECT cursor FROM connector_cursors')).rows;
        assert.equal(cursorRow.length, 1);
        assert.ok(cursorRow[0]!.cursor >= latestAcceptedCursor);
        const worker2Health = await waitFor(async () => {
          const res = await workerCall(worker2, 'GET', '/health');
          return res.status === 200 && res.body.ok === true && res.body.pid === worker2.pid ? res.body : null;
        }, { timeoutMs: 5000, intervalMs: 100, label: 'restarted worker health' });
        assert.equal(worker2Health.git_revision, revision);
        await waitFor(() => parseTicketLog(tickLogPath).some(
          (entry) => entry.event === 'recheck_tick' && entry.pid === worker2.pid),
        { timeoutMs: 8000, intervalMs: 100, label: 'restarted worker recheck tick' });

        // -------- Full-profile PostgreSQL backup and restore --------
        const backupPath = join(scratch, 'p12-full.p02backup');
        const backupResult = runBackupCli(['backup', '--profile', 'full',
          '--db-socket', dbSocket, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'postgres',
          '--output', backupPath, '--passphrase-file', passphrasePath]);
        assert.equal(backupResult.status, 'ok');
        assert.equal(backupResult.manifest.profile, 'full');
        assert.deepEqual(backupResult.manifest.app.schema_migrations, EXPECTED_MIGRATIONS);
        assert.equal(backupResult.manifest.state.counts.cases, 2);
        assert.equal(backupResult.manifest.state.counts.p10_drafts, 1);
        assert.equal(backupResult.manifest.state.counts.p08_authority_grants, 2);
        assert.equal(backupResult.manifest.state.counts.p08_pauses, 2);
        assert.ok(backupResult.manifest.state.cursor >= latestAcceptedCursor);
        const snapshotCursor = Number(backupResult.manifest.state.cursor);
        const snapshotObservationCount = Number(backupResult.manifest.state.counts.observations);
        // The activity process keeps accepting new records after the snapshot while the source stays live.
        await waitFor(async () => {
          const rows = (await pool.query<{ cursor: number }>('SELECT cursor FROM connector_cursors')).rows;
          return rows.length === 1 && rows[0]!.cursor > snapshotCursor;
        }, { timeoutMs: 8000, intervalMs: 100, label: 'activity continues past snapshot cursor' });
        const cursorAfterBackup = (await pool.query<{ cursor: number }>(
          'SELECT cursor FROM connector_cursors')).rows[0]!.cursor;
        assert.ok(activity1.exit === null, 'source process remained alive during backup');

        const activity1Stop = await stopProcess(activity1, 'SIGTERM', 5000);
        assert.equal(activity1Stop.forced_kill, false);
        assert.equal(activity1Stop.code, 0);
        const worker2Stop = await stopProcess(worker2, 'SIGTERM', 5000);
        assert.equal(worker2Stop.forced_kill, false);
        assert.equal(worker2Stop.code, 0);
        const api2Stop = await stopProcess(api2, 'SIGTERM', 5000);
        assert.equal(api2Stop.forced_kill, false);
        assert.equal(api2Stop.code, 0);
        const oldStackStopped = { activity: activity1Stop, worker: worker2Stop, api: api2Stop };

        await pool.query('CREATE DATABASE ares_restore');
        const restoreResult = runBackupCli(['restore',
          '--backup', backupPath, '--passphrase-file', passphrasePath,
          '--db-socket', dbSocket, '--db-port', '5432', '--db-user', 'ares_fixture', '--db-name', 'ares_restore',
          '--state-dir', restoredStateDir]);
        assert.equal(restoreResult.status, 'ok');
        assert.equal(restoreResult.availability.available, true);
        assert.equal(restoreResult.availability.cursor, snapshotCursor);
        assert.equal(restoreResult.availability.observation_ref, backupResult.manifest.state.ref);
        assert.deepEqual(restoreResult.restored.schema_migrations, EXPECTED_MIGRATIONS);
        assert.deepEqual(restoreResult.restored.counts, backupResult.manifest.state.counts);
        const restoredCheckpoint = await readCheckpoint(restoredStateDir);
        assert.equal(restoredCheckpoint?.accepted_cursor, snapshotCursor);

        const api3 = await launchApi('api-restored', 'ares_restore', connRestoredDir);
        const worker3 = await launchWorker('worker-restored', 'ares_restore');
        const activity3 = await launchActivity('activity-restored', connRestoredDir, restoredStateDir,
          activityLogRestored, 'restored');
        assert.equal(activity3.ready.start_cursor, snapshotCursor + 1);
        assert.equal(api3.ready.git_revision, revision);
        const operatorUrl3 = String(api3.ready.operator_url);
        const ownerUrl3 = String(api3.ready.owner_url);
        // Parent pool is still connected to the source database; use a second pool for restored reads.
        const restoredPool = new pg.Pool({
          host: dbSocket, port: 5432, user: 'ares_fixture', database: 'ares_restore',
          password: '', ssl: false, options: '-c search_path=public -c timezone=UTC',
        });
        try {
          const restoredIntervene = new Intervene({ pool: restoredPool, freshnessPath: pathToFileURL(freshnessPath) });
          const restoredFreshState = await waitFor(async () => {
            const state = await restoredIntervene.caseState(P12_OPERATOR, movingCase.case_id);
            return state.stale === false && state.incident.sustained === true &&
              state.local_pause !== null && state.global_pause !== null ? state : null;
          }, { timeoutMs: 15000, intervalMs: 100, label: 'restored case freshness and pauses' });

          const restoredDraft = await callJson('GET',
            `${operatorUrl3}/api/v1/drafts?case_id=${movingCase.case_id}`);
          assert.equal(restoredDraft.drafts.length, 1);
          assert.equal(restoredDraft.drafts[0].draft_revision, draftView.draft_revision);
          assert.deepEqual(restoredDraft.drafts[0].body, draftView.body);
          assert.equal(restoredDraft.drafts[0].updated_by, draftView.updated_by);

          const restoredPauses = await callJson('GET', `${operatorUrl3}/api/v1/pauses`);
          assert.ok(restoredPauses.global);
          assert.equal(restoredPauses.global.paused_at, pauseStateInitial.global.paused_at);
          const restoredCasePause = restoredPauses.cases.find(
            (item: Json) => item.case_id === movingCase.case_id);
          assert.ok(restoredCasePause);
          assert.equal(restoredCasePause.paused_at, pauseCaseRes.cases.find(
            (item: Json) => item.case_id === movingCase.case_id).paused_at);

          const restoredAuthority = await callJson('GET', `${operatorUrl3}/api/v1/authority`);
          assert.equal(restoredAuthority.grants.length, 2);
          for (const expectedGrant of [grantAgentRes, grantMovingRes]) {
            const found = restoredAuthority.grants.find((g: Json) => g.grant_id === expectedGrant.grant_id);
            assert.ok(found, `restored grant ${expectedGrant.grant_id}`);
            assert.equal(found.status, 'active');
            assert.deepEqual(found.allowed_targets, expectedGrant.allowed_targets);
            assert.deepEqual(found.limit, expectedGrant.limit);
          }
          const restoredMovingCase = await callJson('GET',
            `${operatorUrl3}/api/v1/cases/${movingCase.case_id}`);
          assert.equal(restoredMovingCase.case.revision, movingCase.revision);
          assert.equal(restoredMovingCase.case.owner, movingCase.owner);
          assert.equal(restoredMovingCase.case.status, 'open');

          const acceptedRestored = await waitFor(() => {
            const cursors = acceptedCursors(parseActivityLog(activityLogRestored));
            return cursors.length >= 2 ? cursors : null;
          }, { timeoutMs: 15000, intervalMs: 100, label: 'restored activity accepts' });
          assert.equal(acceptedRestored[0], snapshotCursor + 1);
          acceptedRestored.forEach((cursor, index) => assert.equal(cursor, snapshotCursor + 1 + index));
          const restoredObservationRows = (await restoredPool.query<{
            native_id: string | null; count: number;
          }>(`
            SELECT record->>'native_id' AS native_id, count(*)::int AS count
            FROM observations
            WHERE lab_id=$1 AND org_id=$2 AND source='billing' AND native_invoice_id=$3
              AND record->>'native_id' LIKE 'p12-activity-%'
            GROUP BY 1 ORDER BY 1`, [P12_LAB, P12_ORG, P12_CASE_INVOICE])).rows;
          const restoredCursorByNativeId = new Map(
            restoredObservationRows.map((row) => [row.native_id, row.count]));
          for (const cursor of acceptedRestored) {
            assert.equal(restoredCursorByNativeId.get(activityNativeId(cursor)), 1,
              `restored accepted cursor ${cursor} present exactly once`);
          }
          for (const count of restoredCursorByNativeId.values()) {
            assert.equal(count, 1, 'no duplicate restored observation rows');
          }
          const restoredCursorRow = (await restoredPool.query<{ cursor: number }>(
            'SELECT cursor FROM connector_cursors')).rows;
          assert.equal(restoredCursorRow.length, 1);
          assert.ok(restoredCursorRow[0]!.cursor >= Math.max(...acceptedRestored));

          // -------- Pause gates and worker kill/recovery --------
          const recheckAt = new Date(Date.now() + 30 * 60_000).toISOString();
          const applyAttemptsBeforeGates = erp!.applyAttempts;
          const agentCaseBefore = await callJson('GET', `${operatorUrl3}/api/v1/cases/${agentCase.case_id}`);
          assert.equal(agentCaseBefore.case.revision, agentCase.revision);

          const globalPausedDispatch = await workerCall(worker3, 'POST', '/dispatch', {
            kind: 'agent', case_id: agentCase.case_id,
            input: holdInput(erp!, 'p12-agent-global-paused',
              agentCaseBefore.case.revision, P12_AGENT_INVOICE, recheckAt),
          });
          assert.equal(globalPausedDispatch.status, 200, globalPausedDispatch.text);
          assert.equal(globalPausedDispatch.body.ok, true);
          const globalPausedView = globalPausedDispatch.body.view as Json;
          assert.equal(globalPausedView.status, 'refused');
          assert.equal(globalPausedView.reason, 'global_paused');
          assert.equal(globalPausedView.interruption?.kind, 'global_paused');
          assert.equal(globalPausedView.interruption?.phase, 'before_dispatch');
          assert.equal(globalPausedView.interruption?.outcome, 'blocked');
          assert.equal(globalPausedView.targets.length, 0);
          assert.equal(erp!.applyAttempts, applyAttemptsBeforeGates);
          const globalPausedAction = await callJson('GET',
            `${operatorUrl3}/api/v1/actions/${globalPausedView.action_id}`);
          assert.equal(globalPausedAction.status, 'refused');

          const resumeGlobalRes = await callJson('POST', `${ownerUrl3}/api/v1/pauses`, {
            v: '1.0', request_id: 'p12-resume-global', kind: 'resume', scope: 'global',
            reason: 'Global pause lifted; the local case pause remains active.',
          });
          assert.equal(resumeGlobalRes.global, null);
          assert.ok(resumeGlobalRes.cases.some((item: Json) => item.case_id === movingCase.case_id));

          const movingCaseBefore = await callJson('GET', `${operatorUrl3}/api/v1/cases/${movingCase.case_id}`);
          const casePausedDispatch = await workerCall(worker3, 'POST', '/dispatch', {
            kind: 'agent', case_id: movingCase.case_id,
            input: holdInput(erp!, 'p12-moving-case-paused',
              movingCaseBefore.case.revision, P12_CASE_INVOICE, recheckAt),
          });
          assert.equal(casePausedDispatch.status, 200, casePausedDispatch.text);
          assert.equal(casePausedDispatch.body.ok, true);
          const casePausedView = casePausedDispatch.body.view as Json;
          assert.equal(casePausedView.status, 'refused');
          assert.equal(casePausedView.reason, 'case_paused');
          assert.equal(casePausedView.interruption?.kind, 'case_paused');
          assert.equal(casePausedView.interruption?.phase, 'before_dispatch');
          assert.equal(casePausedView.interruption?.outcome, 'blocked');
          assert.equal(casePausedView.targets.length, 0);
          assert.equal(erp!.applyAttempts, applyAttemptsBeforeGates);

          const resumeCaseRes = await callJson('POST', `${ownerUrl3}/api/v1/pauses`, {
            v: '1.0', request_id: 'p12-resume-case', kind: 'resume', scope: 'case',
            case_id: movingCase.case_id,
            reason: 'Local case pause lifted for the worker recovery proof.',
          });
          assert.equal(resumeCaseRes.global, null);
          assert.ok(!resumeCaseRes.cases.some((item: Json) => item.case_id === movingCase.case_id));

          const agentCaseForKill = await callJson('GET',
            `${operatorUrl3}/api/v1/cases/${agentCase.case_id}`);
          const agentRevision = agentCaseForKill.case.revision;
          const killRequestId = 'p12-agent-kill';
          const pendingDispatch = workerCall(worker3, 'POST', '/dispatch', {
            kind: 'agent', case_id: agentCase.case_id,
            input: holdInput(erp!, killRequestId, agentRevision, P12_AGENT_INVOICE, recheckAt),
            stop_at: 'native_call', marker_path: markerPath,
          }).then((result) => ({ settled: 'response', status: result.status, body: result.body }))
            .catch((error) => ({ settled: 'error', error: String(error) }));

          const marker = await waitForMarker(markerPath, 15000);
          assert.equal(marker.stop_at, 'native_call');
          assert.equal(marker.action_status, 'dispatching');
          assert.equal(marker.pid, worker3.pid);
          assert.equal(marker.request_id, killRequestId);
          assert.equal(marker.git_revision, revision);
          assert.equal(marker.git_tree, tree);
          const killedActionId = String(marker.action_id);
          assert.equal(erp!.applyAttempts, 1);
          const heldDocDuringKill = erp!.docs.get(P12_AGENT_INVOICE)!;
          assert.equal(heldDocDuringKill.on_hold, 1);
          assert.equal(heldDocDuringKill.workflow_state, 'Approved Hold');
          const rowBeforeKill = (await restoredPool.query<{ status: string; write_intent: unknown }>(`
            SELECT status, write_intent FROM p08_actions WHERE lab_id=$1 AND action_id=$2`,
          [P12_LAB, killedActionId])).rows[0];
          assert.equal(rowBeforeKill?.status, 'dispatching');
          assert.ok(rowBeforeKill?.write_intent);
          const parkedHealth = await workerCall(worker3, 'GET', '/health');
          assert.equal(parkedHealth.body.parked, true);

          const killResult = await killProcess(worker3);
          assert.equal(killResult.signal_received, 'SIGKILL');
          const settledDispatch = await Promise.race([pendingDispatch, sleep(2000).then(() => null)]);
          assert.ok(settledDispatch !== null, 'parked dispatch request settled after worker kill');

          const rowAfterKill = (await restoredPool.query<{ status: string; write_intent: unknown }>(`
            SELECT status, write_intent FROM p08_actions WHERE lab_id=$1 AND action_id=$2`,
          [P12_LAB, killedActionId])).rows[0];
          assert.equal(rowAfterKill?.status, 'dispatching');
          assert.ok(rowAfterKill?.write_intent);
          assert.equal(erp!.applyAttempts, 1);
          assert.equal(applyCallCount(erp!), 1);

          const worker4 = await launchWorker('worker-restored-after-kill', 'ares_restore');
          assert.notEqual(worker4.pid, worker3.pid);
          assert.equal(worker4.ready.git_revision, revision);
          const applyAttemptsBeforeRecovery = erp!.applyAttempts;
          const applyCallsBeforeRecovery = applyCallCount(erp!);
          const recoveryRequestId = 'p12-recover-agent';
          const recoveryRes = await callJson('POST',
            `${operatorUrl3}/api/v1/actions/${killedActionId}/recovery`,
            { v: '1.0', request_id: recoveryRequestId });
          assert.equal(recoveryRes.status, 'executed');
          assert.equal(recoveryRes.reason, null);
          assert.equal(recoveryRes.recovery?.result, 'confirmed_from_readback');
          assert.equal(recoveryRes.recovery?.detail, 'hold_intent_readback_matched');
          assert.equal(recoveryRes.recovery?.previous_status, 'dispatching');
          assert.ok(Array.isArray(recoveryRes.recovery?.target_readbacks));
          assert.ok(recoveryRes.recovery.target_readbacks.length >= 1);
          assert.equal(recoveryRes.targets.length, 1);
          assert.equal(recoveryRes.targets[0].outcome, 'held_from_readback');
          assert.equal(recoveryRes.targets[0].workflow_action, 'Approve Hold');
          assert.equal(erp!.applyAttempts, applyAttemptsBeforeRecovery);
          assert.equal(applyCallCount(erp!), applyCallsBeforeRecovery);
          const applyCallsDuringRecovery = applyCallCount(erp!) - applyCallsBeforeRecovery;
          assert.equal(applyCallsDuringRecovery, 0);
          const docAfterRecovery = erp!.docs.get(P12_AGENT_INVOICE)!;
          assert.equal(docAfterRecovery.on_hold, 1);

          const replayRes = await callJson('POST',
            `${operatorUrl3}/api/v1/actions/${killedActionId}/recovery`,
            { v: '1.0', request_id: recoveryRequestId });
          assert.deepEqual(replayRes, recoveryRes);
          assert.equal(erp!.applyAttempts, applyAttemptsBeforeRecovery);
          assert.equal(applyCallCount(erp!), applyCallsBeforeRecovery);

          const finalAction = await callJson('GET', `${operatorUrl3}/api/v1/actions/${killedActionId}`);
          assert.equal(finalAction.status, 'executed');

          // Recheck worker loop performs no native write and the future recheck is not due.
          const recheckResponse = await workerCall(worker4, 'POST', '/recheck');
          assert.equal(recheckResponse.status, 200, recheckResponse.text);
          const explicitTick = recheckResponse.body.tick as Json;
          assert.equal(explicitTick.due, 0);
          assert.equal(explicitTick.processed, 0);
          const worker4Tick = await waitFor(() => {
            const ticks = parseTicketLog(tickLogPath);
            return ticks.some((entry) => entry.event === 'recheck_tick' && entry.pid === worker4.pid)
              ? ticks : null;
          }, { timeoutMs: 8000, intervalMs: 100, label: 'restored worker recheck tick' });
          const worker4Ticks = worker4Tick.filter(
            (entry) => entry.event === 'recheck_tick' && entry.pid === worker4.pid);
          for (const tickEntry of worker4Ticks) {
            assert.equal(tickEntry.due, 0);
            assert.equal(tickEntry.processed, 0);
            assert.equal(tickEntry.git_revision, revision);
          }
          assert.equal(erp!.applyAttempts, applyAttemptsBeforeRecovery);
          assert.equal(applyCallCount(erp!), applyCallsBeforeRecovery);

          const finalDraft = await callJson('GET',
            `${operatorUrl3}/api/v1/drafts?case_id=${movingCase.case_id}`);
          assert.equal(finalDraft.drafts.length, 1);
          assert.deepEqual(finalDraft.drafts[0].body, draftView.body);
          const finalPauses = await callJson('GET', `${operatorUrl3}/api/v1/pauses`);
          assert.equal(finalPauses.global, null);
          assert.ok(!finalPauses.cases.some((item: Json) => item.case_id === movingCase.case_id));
          const finalAuthority = await callJson('GET', `${operatorUrl3}/api/v1/authority`);
          assert.equal(finalAuthority.grants.filter((grant: Json) => grant.status === 'active').length, 2);
          const finalState = await callJson('GET', `${operatorUrl3}/api/v1/cases/${movingCase.case_id}/state`);
          assert.equal(finalState.stale, false);
          assert.equal(finalState.incident.sustained, true);

          receipt = {
            v: '1.0', kind: 'p12_continuity', status: 'PASS',
            git_revision: revision, git_tree: tree, git_branch: branch,
            generated_at: new Date().toISOString(),
            synthetic_only: true, hosted_inference_used: false,
            environment: {
              database_socket: dbSocket,
              database_engine: 'scratch socket-only PostgreSQL 16 cluster from disposableLab',
              database_source: 'postgres', database_restored: 'ares_restore',
              erp_fixture_url: erp!.baseUrl,
              connector_transport: 'unix socket through listenConnector and localConnector',
              manual_api_transport: 'loopback fixture-only listeners around pinned manualApi actors',
              activity_process: 'separate child process streaming cursor records on its own timer',
              schema_migrations: migrations,
            },
            setup: {
              git_revision: revision,
              moving_case: { case_id: movingCase.case_id, revision: movingCase.revision, owner: movingCase.owner,
                evidence_ref: movingObservation.ref },
              agent_case: { case_id: agentCase.case_id, revision: agentCase.revision, owner: agentCase.owner,
                evidence_ref: agentObservation.ref },
              draft: draftView,
              grants: [grantAgentRes, grantMovingRes],
              pauses: pauseStateInitial,
              initial_case_state: initialFreshState,
              initial_processes: {
                api: { pid: api1.pid, ready: api1.ready },
                worker: { pid: worker1.pid, ready: worker1.ready },
                activity: { pid: activity1.pid, ready: activity1.ready },
              },
            },
            restart_and_outage: {
              git_revision: revision,
              api_stop: apiStop,
              worker_stop: worker1Stop,
              api_restart_ready: api2.ready,
              worker_restart_ready: worker2.ready,
              outage_state: outageState,
              outage_source_read_at_unchanged: true,
              outage_latest_observation_at: statsAtOutageStart.latest,
              outage_stale_after_seconds: FRESHNESS_STALE_AFTER_SECONDS,
              outage_sustained_after_seconds: FRESHNESS_SUSTAINED_AFTER_SECONDS,
              activity_retry_count_during_outage: retryEntries.length,
              activity_retry_sample: retryEntries.slice(0, 3),
              state_after_api_restart: recoveredState,
              activity_accepted_cursors_before_outage: initialAcceptedBeforeOutage,
              activity_accepted_cursors_after_restart: acceptedAfterOutage,
              activity_cursors_contiguous: true,
              activity_observations_exactly_once: true,
              latest_accepted_cursor: latestAcceptedCursor,
              connector_cursor_after_restart: cursorRow[0]!.cursor,
              worker_restart_health: worker2Health,
            },
            backup_and_restore: {
              git_revision: revision,
              backup_file: backupResult.backup_file,
              backup_sha256: backupResult.backup_sha256,
              backup_bytes: backupResult.backup_bytes,
              manifest: backupResult.manifest,
              activity_continued_past_snapshot: { snapshot_cursor: snapshotCursor,
                source_cursor_after_backup: cursorAfterBackup,
                snapshot_observation_count: snapshotObservationCount },
              source_stack_stopped: oldStackStopped,
              restore: {
                availability: restoreResult.availability,
                schema_migrations: restoreResult.restored.schema_migrations,
                counts: restoreResult.restored.counts,
                checkpoint_cursor: restoredCheckpoint?.accepted_cursor,
                checkpoint_matches_manifest: restoredCheckpoint?.accepted_cursor === snapshotCursor,
              },
              restored_processes: {
                api: { pid: api3.pid, ready: api3.ready },
                worker: { pid: worker3.pid, ready: worker3.ready },
                activity: { pid: activity3.pid, ready: activity3.ready },
              },
              restored_state: restoredFreshState,
              restored_draft: restoredDraft,
              restored_pauses: restoredPauses,
              restored_authority: restoredAuthority,
              restored_case: restoredMovingCase,
              activity_resumed_at_cursor: activity3.ready.start_cursor,
              restored_activity_cursors: acceptedRestored,
              restored_activity_cursors_contiguous: true,
              restored_activity_observations_exactly_once: true,
              restored_connector_cursor: restoredCursorRow[0]!.cursor,
            },
            pause_gates: {
              git_revision: revision,
              global_paused: { action_id: globalPausedView.action_id, status: globalPausedView.status,
                reason: globalPausedView.reason, interruption: globalPausedView.interruption,
                native_apply_attempts_unchanged: true },
              resume_global: resumeGlobalRes,
              case_paused: { action_id: casePausedView.action_id, status: casePausedView.status,
                reason: casePausedView.reason, interruption: casePausedView.interruption,
                native_apply_attempts_unchanged: true },
              resume_case: resumeCaseRes,
            },
            worker_kill_recovery: {
              git_revision: revision,
              marker,
              held_document_at_kill: { name: heldDocDuringKill.name, on_hold: heldDocDuringKill.on_hold,
                workflow_state: heldDocDuringKill.workflow_state },
              row_before_kill: { status: rowBeforeKill!.status, write_intent_present: true },
              parked_health: parkedHealth.body,
              kill: killResult,
              row_after_kill: { status: rowAfterKill!.status, write_intent_present: true },
              erp_apply_attempts_at_kill: 1,
              erp_apply_calls_at_kill: 1,
              restart_worker_ready: worker4.ready,
              recovery: {
                request_id: recoveryRequestId, action_id: killedActionId,
                status: recoveryRes.status, reason: recoveryRes.reason,
                result: recoveryRes.recovery.result, detail: recoveryRes.recovery.detail,
                previous_status: recoveryRes.recovery.previous_status,
                target_outcome: recoveryRes.targets[0].outcome,
                workflow_action: recoveryRes.targets[0].workflow_action,
                target_readback_count: recoveryRes.recovery.target_readbacks.length,
                peer_readback_present: recoveryRes.recovery.peer_readback !== null,
                erp_apply_attempts_before: applyAttemptsBeforeRecovery,
                erp_apply_attempts_after: erp!.applyAttempts,
                erp_apply_calls_before: applyCallsBeforeRecovery,
                erp_apply_calls_after: applyCallCount(erp!),
                native_apply_calls_during_recovery: applyCallsDuringRecovery,
                replay_same_request_id_identical: true,
                replay_apply_attempts_unchanged: true,
              },
              final_action_status: finalAction.status,
            },
            recheck_loop: {
              git_revision: revision,
              explicit_tick: explicitTick,
              timer_ticks: worker4Ticks,
              erp_apply_attempts_unchanged: erp!.applyAttempts === applyAttemptsBeforeRecovery,
              erp_apply_calls_unchanged: applyCallCount(erp!) === applyCallsBeforeRecovery,
            },
            final: {
              git_revision: revision,
              draft: finalDraft.drafts[0],
              pauses: finalPauses,
              grants_active: finalAuthority.grants.filter((grant: Json) => grant.status === 'active').length,
              moving_case_state: finalState,
            },
            not_run: [
              { gate: 'Gate G', status: 'NOT RUN',
                reason: 'Hosted inference permission and the agents.md client smoke are Kail-only and not part of this local synthetic proof.' },
              { gate: 'hosted deploy', status: 'NOT RUN',
                reason: 'Deploying the stack to a hosted environment needs Gate G and Kail publish authorization; this run uses only local loopback fixtures and a scratch PostgreSQL cluster.' },
              { gate: 'publish', status: 'NOT RUN',
                reason: 'Pushing the branch or publishing artifacts to a remote is not authorized in this pass.' },
            ],
            cleanup,
          };
          t.diagnostic(`continuity ok api=${api1.pid}->${api2.pid}->${api3.pid} worker=${worker1.pid}->${worker2.pid}->${worker3.pid}->${worker4.pid} snapshot_cursor=${snapshotCursor} action=${killedActionId}`);
        } finally {
          await restoredPool.end();
        }
      } finally {
        for (const proc of [...spawned].reverse()) {
          if (!proc.exitedFlag) {
            const stopResult = await stopProcess(proc, 'SIGTERM', 4000);
            cleanup.processes_stopped.push({
              ...stopResult,
              exited_cleanly: stopResult.code === 0 && !stopResult.forced_kill,
            });
          }
        }
        if (erp) {
          await erp.close();
          cleanup.erp_fixture_closed = true;
        }
      }
    });
  } finally {
    cleanup.all_children_exited = spawned.every((proc) => proc.exitedFlag && !isPidAlive(proc.pid));
    cleanup.scratch_socket_removed = dbSocket ? !existsSync(dbSocket) : true;
    cleanup.database_cluster_stopped_by_disposable_lab = cleanup.scratch_socket_removed;
    if (receipt) receipt.cleanup = cleanup;
    rmSync(scratch, { recursive: true, force: true });
    cleanup.scratch_removed = !existsSync(scratch);
    if (receipt) receipt.cleanup = cleanup;
    if (receiptPath) {
      assert.ok(receipt, 'continuity receipt was produced');
      writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    }
  }
  assert.equal(spawned.every((proc) => proc.exitedFlag), true, 'all spawned processes exited');
  assert.equal(receipt?.git_revision, revision);
});
