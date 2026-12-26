import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod, lstat, mkdir, mkdtemp, readdir, rmdir, unlink, writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { safeCollectorFailure, safeCollectorReason } from '../../apps/connector/source-failure.js';
import { SOURCE_FAILURE_REASONS } from '../../packages/contracts/v1.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../../apps/p02/native-collect.js', import.meta.url));
const PRIVATE_PATH = '/private/fictional/copperline/erp-credential-do-not-share';
const SENSITIVE_MESSAGE = 'Authorization: Bearer sk-live-fictional-secret-token';
const SAFE_COLLECTOR_DETAILS = [
  'invalid_openrig_path', 'invalid_native_config', 'invalid_private_file',
  'invalid_secret_file', 'invalid_settings', 'private_file_unavailable',
];

type CliResult = { code: number; stdout: string; stderr: string };
type CapturedRequest = { method?: string; url?: string; body: string };

const PRELOAD = [
  "import http from 'node:http';",
  "import https from 'node:https';",
  "import { syncBuiltinESMExports } from 'node:module';",
  'const port = Number(process.env.CAPTURE_PORT);',
  "const injectedFailure = process.env.INJECT_HTTPS_FAILURE ?? '';",
  'const original = https.request;',
  'https.request = function patchedRequest(options, callback) {',
  "  if (options && options.hostname === 'ares.zoltra.io' && options.port === 443 &&",
  "      typeof options.path === 'string' && options.path.startsWith('/api/v1/lab/')) {",
  '    return http.request({',
  "      hostname: '127.0.0.1', port, path: options.path, method: options.method,",
  '      headers: options.headers, signal: options.signal,',
  '    }, callback);',
  '  }',
  '  if (injectedFailure) throw new Error(injectedFailure);',
  '  return original.call(https, options, callback);',
  '};',
  'syncBuiltinESMExports();',
  '',
].join('\n');

async function runCli(args: string[], env: NodeJS.ProcessEnv = {}, preload?: string): Promise<CliResult> {
  const nodeArgs = [
    ...(preload ? [`--import=${pathToFileURL(preload).href}`] : []),
    cliPath, ...args,
  ];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, nodeArgs, {
      env: { ...process.env, NODE_NO_WARNINGS: '1', ...env }, encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    assert.equal(typeof failure.code, 'number', `CLI did not exit normally: ${String(error)}`);
    return { code: failure.code as number, stdout: String(failure.stdout ?? ''), stderr: String(failure.stderr ?? '') };
  }
}

function jsonLines(stdout: string): unknown[] {
  return stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ares-p02-collect-'));
  await chmod(root, 0o700);
  const state = join(root, 'state');
  await mkdir(state, { mode: 0o700 });
  await chmod(state, 0o700);
  return root;
}

async function removeTree(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    if ((await lstat(path)).isDirectory()) await removeTree(path);
    else await unlink(path);
  }
  await rmdir(directory);
}

async function writePrivateFile(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function writeConfig(root: string, config: unknown): Promise<string> {
  const path = join(root, 'native-config.json');
  await writePrivateFile(path, JSON.stringify(config));
  return path;
}

function aiAgentConfig(root: string) {
  return {
    origin: 'https://ares.zoltra.io',
    sources: {
      'ai-agent': {
        org_id: 'org-copperline',
        token: 'fixture-only-collector-token',
        state_dir: join(root, 'state'),
        openrig: { sqlite_path: `${PRIVATE_PATH}/openrig.sqlite` },
        p04: {
          socket_dir: `${PRIVATE_PATH}/sock`, user: 'fixture_user',
          database: 'fixture_db', lab_id: 'lab-copperline',
        },
      },
    },
  };
}

function erpConfig(root: string) {
  return {
    origin: 'https://ares.zoltra.io',
    sources: {
      erp: {
        org_id: 'org-copperline',
        token: 'fixture-only-collector-token',
        state_dir: join(root, 'state'),
        site_id: 'site-copperline',
        host_header: 'erp.fictional.test',
        port: 443,
        time_zone: 'UTC',
        company: 'Copperline Fictional',
        credential_file: `${PRIVATE_PATH}.secret`,
      },
    },
  };
}

function mailConfig(root: string, passwordFile: string, caFile: string) {
  return {
    origin: 'https://ares.zoltra.io',
    sources: {
      mail: {
        org_id: 'org-copperline',
        token: 'fixture-only-collector-token',
        state_dir: join(root, 'state'),
        site_id: 'site-copperline',
        host: 'mail.fictional.test',
        port: 443,
        server_name: 'mail.fictional.test',
        ca_file: caFile,
        account: 'collector',
        password_file: passwordFile,
        org_addresses: ['alerts@fictional.test'],
      },
    },
  };
}

async function startCapture(ackSource: string) {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { raw += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ v: '1.0', source: ackSource, attempted_at: new Date().toISOString() }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('capture server has no port');
  return {
    port: address.port,
    requests,
    close: () => new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))),
  };
}

function assertNoLeak(output: string, ...needles: string[]): void {
  for (const needle of needles) assert.equal(output.includes(needle), false, `leaked ${needle}`);
  assert.equal(output.includes(SENSITIVE_MESSAGE), false, 'leaked sensitive message');
  assert.equal(output.includes('sk-live-fictional'), false, 'leaked sensitive token');
  assert.equal(output.includes(PRIVATE_PATH), false, 'leaked private path');
}

test('collector failure helpers bound local output to safe literals', () => {
  const arbitrary = new Error(SENSITIVE_MESSAGE);
  const unwrappedEacces = Object.assign(new Error(`EACCES: permission denied, open '${PRIVATE_PATH}'`), { code: 'EACCES' });
  const unwrappedEnoent = Object.assign(new Error(`connect ENOENT ${PRIVATE_PATH}/sock/.s.PGSQL.5432`), { code: 'ENOENT' });
  assert.equal(safeCollectorReason(new Error('private_file_unavailable')), 'private_file_unavailable');
  assert.equal(safeCollectorReason(new Error('invalid_native_config')), 'invalid_native_config');
  assert.equal(safeCollectorReason(new Error('source_not_configured')), 'source_not_configured');
  assert.equal(safeCollectorReason(arbitrary), 'source_read_failed');
  assert.equal(safeCollectorReason(unwrappedEacces), 'source_read_failed');
  assert.equal(safeCollectorReason(unwrappedEnoent), 'source_unreachable');
  assert.equal(safeCollectorReason(null), 'source_read_failed');
  const allowed = new Set<string>([...SOURCE_FAILURE_REASONS, ...SAFE_COLLECTOR_DETAILS]);
  for (const error of [arbitrary, unwrappedEacces, unwrappedEnoent, new Error(`failed ${PRIVATE_PATH} ${SENSITIVE_MESSAGE}`)]) {
    const reason = safeCollectorReason(error);
    assert.ok(allowed.has(reason), reason);
    assert.equal(/[\s/]/.test(reason), false, reason);
    assertNoLeak(reason, 'ENOENT', 'EACCES');
  }
  assert.deepEqual(safeCollectorFailure(new Error('private_file_unavailable')),
    { status: 'invalid_settings', reason: 'private_file_unavailable' });
  assert.deepEqual(safeCollectorFailure(new Error('invalid_native_config')),
    { status: 'invalid_settings', reason: 'invalid_native_config' });
  assert.deepEqual(safeCollectorFailure(new Error('invalid_settings')),
    { status: 'invalid_settings', reason: 'invalid_settings' });
  assert.deepEqual(safeCollectorFailure(arbitrary), { status: 'failed', reason: 'source_read_failed' });
  assert.deepEqual(safeCollectorFailure(unwrappedEacces), { status: 'failed', reason: 'source_read_failed' });
  assert.deepEqual(safeCollectorFailure(unwrappedEnoent), { status: 'failed', reason: 'source_unreachable' });
  for (const error of [arbitrary, unwrappedEacces, unwrappedEnoent]) {
    assertNoLeak(JSON.stringify(safeCollectorFailure(error)), 'ENOENT', 'EACCES');
  }
});

test('native collector CLI keeps missing-config output on the safe private_file_unavailable literal', async () => {
  const missing = `${PRIVATE_PATH}/native-config.json`;
  const result = await runCli([missing]);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  assert.deepEqual(jsonLines(result.stdout), [
    { status: 'invalid_settings', reason: 'private_file_unavailable' },
  ]);
  assertNoLeak(result.stdout, 'ENOENT');
  assertNoLeak(result.stderr, 'ENOENT');
});

test('native collector CLI keeps missing-credential output on the safe private_file_unavailable literal', async () => {
  const root = await makeRoot();
  try {
    const configPath = await writeConfig(root, erpConfig(root));
    const result = await runCli(['--dry-run', '--source', 'erp', configPath]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(jsonLines(result.stdout), [
      { status: 'source_failed', source: 'erp', reason: 'private_file_unavailable' },
      { status: 'failed', sources: ['erp'] },
    ]);
    assertNoLeak(result.stdout, 'ENOENT');
    assertNoLeak(result.stderr, 'ENOENT');
  } finally {
    await removeTree(root);
  }
});

test('native collector CLI keeps an unwrapped filesystem error with a private path out of stdout and stderr', async () => {
  const root = await makeRoot();
  try {
    const configPath = await writeConfig(root, aiAgentConfig(root));
    const result = await runCli(['--dry-run', '--source', 'ai-agent', configPath]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(jsonLines(result.stdout), [
      { status: 'source_failed', source: 'ai-agent', reason: 'source_unreachable' },
      { status: 'failed', sources: ['ai-agent'] },
    ]);
    assert.ok((SOURCE_FAILURE_REASONS as readonly string[]).includes('source_unreachable'));
    assertNoLeak(result.stdout, 'ENOENT');
    assertNoLeak(result.stderr, 'ENOENT');
  } finally {
    await removeTree(root);
  }
});

test('native collector CLI sends only a safe closed reason for an unwrapped filesystem error', async () => {
  const root = await makeRoot();
  const capture = await startCapture('ai-agent');
  try {
    const preload = join(root, 'preload.mjs');
    await writeFile(preload, PRELOAD);
    const configPath = await writeConfig(root, aiAgentConfig(root));
    const result = await runCli(['--source', 'ai-agent', configPath],
      { CAPTURE_PORT: String(capture.port) }, preload);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(jsonLines(result.stdout), [
      { status: 'source_failed', source: 'ai-agent', reason: 'source_unreachable', attempt_recorded: true },
      { status: 'failed', sources: ['ai-agent'] },
    ]);
    assert.equal(capture.requests.length, 1);
    const [request] = capture.requests;
    assert.equal(request?.method, 'POST');
    assert.equal(request?.url, '/api/v1/lab/source-failures');
    assert.deepEqual(JSON.parse(request?.body ?? ''), { v: '1.0', reason: 'source_unreachable' });
    assertNoLeak(request?.body ?? '', 'ENOENT', 'EACCES');
    assertNoLeak(result.stdout, 'ENOENT');
    assertNoLeak(result.stderr, 'ENOENT');
  } finally {
    await capture.close();
    await removeTree(root);
  }
});

test('native collector CLI keeps an arbitrary sensitive error out of stdout, stderr and the failure report', async () => {
  const root = await makeRoot();
  const capture = await startCapture('mail');
  try {
    const preload = join(root, 'preload.mjs');
    await writeFile(preload, PRELOAD);
    const passwordFile = join(root, 'mail-password');
    const caFile = join(root, 'mail-ca');
    await writePrivateFile(passwordFile, 'fixture-password');
    await writePrivateFile(caFile, 'fixture-ca\n');
    const configPath = await writeConfig(root, mailConfig(root, passwordFile, caFile));
    const result = await runCli(['--source', 'mail', configPath],
      { CAPTURE_PORT: String(capture.port), INJECT_HTTPS_FAILURE: SENSITIVE_MESSAGE }, preload);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(jsonLines(result.stdout), [
      { status: 'source_failed', source: 'mail', reason: 'source_read_failed', attempt_recorded: true },
      { status: 'failed', sources: ['mail'] },
    ]);
    assert.equal(capture.requests.length, 1);
    const [request] = capture.requests;
    assert.equal(request?.method, 'POST');
    assert.equal(request?.url, '/api/v1/lab/source-failures');
    assert.deepEqual(JSON.parse(request?.body ?? ''), { v: '1.0', reason: 'source_read_failed' });
    assertNoLeak(request?.body ?? '', 'Bearer');
    assertNoLeak(result.stdout, 'Bearer');
    assertNoLeak(result.stderr, 'Bearer');
  } finally {
    await capture.close();
    await removeTree(root);
  }
});
