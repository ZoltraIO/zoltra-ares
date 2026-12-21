import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { connector, disposableLab, invoice, operator } from '../../apps/api/synthetic.js';
import { readCheckpoint } from '../../apps/connector/local.js';

type Receipt =
  { status: 'ready'; address: { address: string; family: string; port: number } } |
  { status: 'accepted'; ref: string; cursor: number; duplicate: boolean; work: unknown } |
  { status: 'unavailable' | 'invalid_settings' | 'not_ready' | 'unconfirmed' };

function start(role: 'receiver' | 'connector', directory?: string) {
  const entrypoint = fileURLToPath(new URL(`../../apps/p02/${role}.js`, import.meta.url));
  const child = spawn(process.execPath, [entrypoint, ...(directory ? [directory] : [])],
    { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, 'close');
  const receipt = Promise.race([
    once(lines, 'line').then(([line]) => JSON.parse(line) as Receipt),
    exited.then(() => { throw new Error('P02 entrypoint exited before reporting'); }),
  ]);
  return { pid: child.pid, receipt, exited, async stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    lines.close();
  } };
}

async function clear(directory: string) {
  for (const file of await readdir(directory)) await unlink(join(directory, file));
  await rmdir(directory);
}

function makeFixtureCertificates(directory: string) {
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: directory, stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1', '-subj', '/CN=ARES test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign',
    '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=ARES loopback fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', 'leaf.key', '-out', 'leaf.csr');
  openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-days', '1', '-copy_extensions', 'copy', '-out', 'leaf.pem');
  openssl('verify', '-purpose', 'sslserver', '-verify_ip', '127.0.0.1', '-CAfile', 'ca.pem', 'leaf.pem');
}

test('packaged P02 entrypoints keep one observation across verified HTTPS restart', async (t) => {
  await disposableLab(async (store, pool) => {
    const { rows: [db] } = await pool.query<{ socket: string; addresses: string; unix: boolean }>(`
      SELECT current_setting('unix_socket_directories') AS socket,
        current_setting('listen_addresses') AS addresses, inet_server_addr() IS NULL AS unix`);
    assert.equal(db.addresses, '');
    assert.equal(db.unix, true);

    const receiverDir = await mkdtemp('/tmp/ares-p02-receiver-');
    const connectorDir = await mkdtemp('/tmp/ares-p02-client-');
    const state = await mkdtemp('/tmp/ares-p02-state-');
    const children: ReturnType<typeof start>[] = [];
    const launch = (role: 'receiver' | 'connector', directory?: string) => {
      const child = start(role, directory);
      children.push(child);
      return child;
    };
    const runOnce = async (role: 'receiver' | 'connector', directory: string | undefined, code: number) => {
      const child = launch(role, directory);
      const reply = await child.receipt;
      assert.deepEqual(await child.exited, [code, null]);
      return { reply, pid: child.pid };
    };
    const file = (dir: string, name: string, contents: string | Buffer) =>
      writeFile(join(dir, name), contents, { mode: 0o600 });
    const receiverSettings = { db: { socket: db.socket, port: 5432, database: 'postgres', user: 'ares_fixture' },
      scope: { ...connector, orgId: 'org-a', source: 'billing' } };
    try {
      for (const role of ['connector', 'receiver'] as const)
        assert.deepEqual((await runOnce(role, undefined, 1)).reply, { status: 'invalid_settings' });
      makeFixtureCertificates(receiverDir);
      const token = randomUUID();
      await file(receiverDir, 'token', token);
      await file(connectorDir, 'token', token);
      await file(receiverDir, 'tls-key.pem', await readFile(join(receiverDir, 'leaf.key')));
      await file(receiverDir, 'tls-cert.pem', await readFile(join(receiverDir, 'leaf.pem')));
      await file(connectorDir, 'ca.pem', await readFile(join(receiverDir, 'ca.pem')));
      await file(connectorDir, 'observation.json', JSON.stringify({ v: '1.0', cursor: 1, record: invoice('org-a', 18200) }));

      await file(receiverDir, 'settings.json', JSON.stringify({ ...receiverSettings, port: 0, host: '127.0.0.1' }));
      assert.deepEqual((await runOnce('receiver', receiverDir, 1)).reply, { status: 'invalid_settings' });
      await file(receiverDir, 'settings.json', JSON.stringify({ ...receiverSettings, port: 0 }));
      const receiver = launch('receiver', receiverDir);
      const ready = await receiver.receipt;
      assert.equal(ready.status, 'ready');
      const { port } = ready.address;
      assert.deepEqual(ready.address, { address: '127.0.0.1', family: 'IPv4', port });

      await file(connectorDir, 'settings.json', JSON.stringify({ port, state }));
      await chmod(join(connectorDir, 'token'), 0o644);
      assert.deepEqual((await runOnce('connector', connectorDir, 1)).reply, { status: 'invalid_settings' });
      await chmod(join(connectorDir, 'token'), 0o600);
      assert.equal(await readCheckpoint(state), null);

      const first = await runOnce('connector', connectorDir, 0);
      assert.notEqual(first.pid, receiver.pid);
      assert.equal(first.reply.status, 'accepted');
      assert.equal(first.reply.cursor, 1);
      assert.equal(first.reply.duplicate, false);
      assert.equal(first.reply.work, null);
      const accepted = await readCheckpoint(state);
      assert.ok(accepted);
      assert.equal(accepted.observation.ref, first.reply.ref);
      await receiver.stop();
      assert.deepEqual(await receiver.exited, [0, null]);

      assert.deepEqual((await runOnce('connector', connectorDir, 1)).reply, { status: 'unavailable' });
      assert.deepEqual(await readCheckpoint(state), accepted);

      await file(receiverDir, 'settings.json', JSON.stringify({ ...receiverSettings, port }));
      const restarted = launch('receiver', receiverDir);
      assert.notEqual(restarted.pid, receiver.pid);
      assert.deepEqual(await restarted.receipt, ready);
      const retry = await runOnce('connector', connectorDir, 0);
      assert.notEqual(retry.pid, first.pid);
      assert.notEqual(retry.pid, restarted.pid);
      assert.deepEqual(retry.reply, { ...first.reply, duplicate: true });
      assert.deepEqual(await readCheckpoint(state), { ...accepted, duplicate: true });
      assert.deepEqual(await store.observation(operator, first.reply.ref), accepted.observation);
      assert.deepEqual((await pool.query(`SELECT
        (SELECT count(*)::int FROM observations) AS observations,
        (SELECT count(*)::int FROM connector_cursors) AS checkpoints,
        (SELECT count(*)::int FROM cases) AS cases,
        (SELECT count(*)::int FROM case_changes) AS history`)).rows[0],
      { observations: 1, checkpoints: 1, cases: 0, history: 0 });
      await restarted.stop();
      assert.deepEqual(await restarted.exited, [0, null]);
      t.diagnostic(`127.0.0.1:${port}; receiver ${receiver.pid} -> ${restarted.pid}; connector ${first.pid} -> ${retry.pid}`);
      t.diagnostic(`original observation ${first.reply.ref}; cursor 1; 1 observation; 0 cases/history; no work`);
    } finally {
      try { await Promise.all(children.map((child) => child.stop())); }
      finally { await Promise.all([receiverDir, connectorDir, state].map(clear)); }
    }
  });
});
