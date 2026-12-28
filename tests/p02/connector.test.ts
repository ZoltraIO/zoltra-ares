import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import { connectorSocketName, listenConnector, observationPath, workClaimPath } from '../../apps/api/connector.js';
import { sourceFailurePath, sourceReadPath } from '../../apps/connector/boundary.js';
import { localConnector, readCheckpoint } from '../../apps/connector/local.js';
import { createHttpNative } from '../../apps/connector/native.js';
import { readPrivateFile } from '../../apps/connector/native-sources.js';
import { safeSourceFailureReason } from '../../apps/connector/source-failure.js';
import { connector, disposableLab, invoice, operator } from '../../apps/api/synthetic.js';
import { InvoiceObservation } from '../../packages/contracts/p03.js';
import { Store } from '../../packages/core/store.js';
import {
  COLLECTOR_NOTICES, ConnectorSourceFailure, SOURCE_FAILURE_REASONS,
  type ConnectorAck, type ConnectorUpload,
} from '../../packages/contracts/v1.js';
import { ERP_TOKENS, ErpFixture, baseConfig, makeErpDocuments } from '../p03/fixture.js';

const fixtureToken = 'fixture-only-p02';
const scope = { ...connector, orgId: 'org-a', source: 'billing' };
const upload: ConnectorUpload = { v: '1.0', cursor: 1, record: invoice('org-a', 18200) };

async function post(directory: string, path: string, body: unknown, token?: string) {
  const payload = JSON.stringify(body);
  return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    const req = request({ socketPath: join(directory, connectorSocketName), path, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) } }, async (res) => {
      try {
        let raw = '';
        res.setEncoding('utf8');
        for await (const chunk of res) raw += chunk;
        resolve({ status: res.statusCode, body: JSON.parse(raw) });
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.end(payload);
  });
}

test('private connector authenticates, survives a lost acknowledgment, and never issues effects', async () => {
  await disposableLab(async (store, pool) => {
    const socketDir = await mkdtemp('/tmp/ares-p02-sock-');
    const stateRoot = await mkdtemp('/tmp/ares-p02-state-');
    const stateDir = await mkdtemp(join(stateRoot, 'checkpoint-'));
    let receiver: Awaited<ReturnType<typeof listenConnector>> | undefined;
    const controller = new AbortController();
    let releaseResponse!: () => void;
    const disconnect = new Promise<void>((resolve) => { releaseResponse = resolve; });
    let firstAck: ConnectorAck | undefined;
    const snapshot = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM observations) AS observations,
      (SELECT count(*)::int FROM connector_cursors) AS checkpoints,
      (SELECT count(*)::int FROM cases) AS cases,
      (SELECT count(*)::int FROM case_changes) AS history`)).rows[0];
    const count = (records: number) => ({ observations: records, checkpoints: records, cases: 0, history: 0 });
    try {
      receiver = await listenConnector(socketDir, {
        checkConnector: store.checkConnector.bind(store),
        async acceptObservation(bound, input) {
          firstAck = await store.acceptObservation(bound, input);
          // Client disconnects only once the actual DB commit is visible, while the response is withheld.
          controller.abort();
          await disconnect;
          return firstAck;
        },
      }, { token: fixtureToken, scope });

      for (const path of [observationPath, workClaimPath]) {
        const body = path === observationPath ? upload : { v: '1.0' };
        for (const token of [undefined, 'fixture-only-bad']) {
          assert.deepEqual(await post(socketDir, path, body, token), {
            status: 401, body: { error: 'connector_auth' },
          });
        }
      }
      for (const subject of [{ ...upload.record.subject, org_id: 'org-b' },
        { ...upload.record.subject, source: 'unknown' }]) {
        assert.deepEqual(await post(socketDir, observationPath,
          { ...upload, record: { ...upload.record, subject } }, fixtureToken),
        { status: 403, body: { error: 'connector_scope' } });
      }
      assert.equal((await post(socketDir, observationPath, { ...upload, lab_id: 'other-lab' }, fixtureToken)).status, 422);
      assert.deepEqual(await snapshot(), count(0));
      const client = await localConnector(socketDir, stateDir, fixtureToken);
      try {
        await assert.rejects(client.upload(upload, controller.signal), { code: 'ABORT_ERR' });
        assert.ok(firstAck);
        assert.equal(firstAck.duplicate, false);
        assert.equal(firstAck.accepted_cursor, 1);
        assert.equal(await readCheckpoint(stateDir), null);
        assert.deepEqual(await snapshot(), count(1));
        assert.deepEqual(await store.observation(operator, firstAck.observation.ref), firstAck.observation);
      } finally {
        releaseResponse();
      }
      await receiver.close();
      receiver = undefined;

      // Restart the receiver and retry in a fresh client process with the original fixture input.
      receiver = await listenConnector(socketDir, new Store(pool), { token: fixtureToken, scope });
      const module = new URL('../../apps/connector/local.js', import.meta.url).href;
      const script = `
        import { localConnector } from ${JSON.stringify(module)};
        const [socketDir, stateDir, fixtureToken, input] = process.argv.slice(1);
        const client = await localConnector(socketDir, stateDir, fixtureToken);
        console.log(JSON.stringify(await client.upload(JSON.parse(input))));
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script,
        socketDir, stateDir, fixtureToken, JSON.stringify(upload)]);
      const ack: ConnectorAck = JSON.parse(stdout);
      const restarted = await localConnector(socketDir, stateDir, fixtureToken);
      assert.deepEqual(ack, { ...firstAck, duplicate: true });
      assert.deepEqual(await readCheckpoint(stateDir), ack);
      assert.deepEqual(await restarted.poll(), { v: '1.0', work: null });
      assert.equal((await post(socketDir, workClaimPath, { v: '1.0', work: 'unused' }, fixtureToken)).status, 422);

      await assert.rejects(restarted.upload({ ...upload, record: invoice('org-a', 18201) }),
        { message: 'Connector response: 409' });
      assert.deepEqual(await post(socketDir, observationPath,
        { ...upload, record: { ...upload.record, native_id: 'ticket-other' } }, fixtureToken),
      { status: 409, body: { error: 'connector_cursor_conflict' } });
      assert.equal((await post(socketDir, observationPath, { ...upload, cursor: 3 }, fixtureToken)).status, 409);
      assert.equal((await post(socketDir, observationPath, { ...upload, cursor: 2 }, fixtureToken)).status, 409);
      assert.deepEqual(await snapshot(), count(1));
      assert.deepEqual(await readCheckpoint(stateDir), ack);
      assert.deepEqual(await store.observation(operator, firstAck.observation.ref), firstAck.observation);
      assert.deepEqual((await pool.query('SELECT lab_id, org_id, source, cursor, ref FROM connector_cursors')).rows,
        [{ lab_id: 'copperline', org_id: 'org-a', source: 'billing', cursor: 1, ref: ack.observation.ref }]);

      await receiver.close();
      receiver = undefined;
      receiver = await listenConnector(socketDir, new Store(pool),
        { token: fixtureToken, scope: { ...scope, connectorId: 'unassigned' } });
      assert.equal((await post(socketDir, workClaimPath, { v: '1.0' }, fixtureToken)).status, 403);
      assert.equal((await post(socketDir, observationPath, upload, fixtureToken)).status, 403);
      assert.deepEqual(await snapshot(), count(1));
    } finally {
      releaseResponse();
      await receiver?.close();
      // Only the owned fixture state (including any assertion-failure leftovers).
      for (const name of await readdir(stateDir)) await unlink(join(stateDir, name));
      await rmdir(stateDir);
      await rmdir(stateRoot);
      await rmdir(socketDir);
    }
  });
});

test('connector reports a confirmed source read for its bound token', async () => {
  const directory = await mkdtemp('/tmp/ares-p02-read-');
  const state = await mkdtemp('/tmp/ares-p02-read-state-');
  const requests: Array<{ method?: string; url?: string; authorization?: string; body: unknown }> = [];
  let replySource = 'erp';
  let replyReadAt = '2026-12-23T01:02:03.000Z';
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method, url: req.url, authorization: req.headers.authorization,
        body: JSON.parse(raw),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ v: '1.0', source: replySource, read_at: replyReadAt }));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(join(directory, connectorSocketName), resolve));
    const client = await localConnector(directory, state, fixtureToken);
    const ack = await client.reportRead('erp');
    assert.deepEqual(ack, { v: '1.0', source: 'erp', read_at: replyReadAt });
    assert.deepEqual(requests, [{
      method: 'POST', url: sourceReadPath, authorization: `Bearer ${fixtureToken}`, body: { v: '1.0' },
    }]);
    await assert.rejects(client.reportRead('bad source'), { message: 'Invalid source identifier' });
    assert.equal(requests.length, 1);
    replySource = 'mail';
    await assert.rejects(client.reportRead('erp'), { message: 'Invalid source read acknowledgment' });
    assert.equal(requests.length, 2);
    replySource = 'erp';
    replyReadAt = 'not-a-time';
    await assert.rejects(client.reportRead('erp'), { message: 'Invalid source read acknowledgment' });
    assert.equal(requests.length, 3);
    replyReadAt = '2026-12-23T01:02:03.000Z';
    await client.reportRead('erp', [
      'erp_current_snapshot_only', 'mail_current_mailbox_only', 'erp_current_snapshot_only',
    ]);
    assert.deepEqual(requests[3], {
      method: 'POST', url: sourceReadPath, authorization: `Bearer ${fixtureToken}`,
      body: { v: '1.0', acknowledged: ['erp_current_snapshot_only', 'mail_current_mailbox_only'] },
    });
    await assert.rejects(client.reportRead('erp', ['not_a_collector_notice']),
      { message: 'Invalid collector notice' });
    await assert.rejects(client.reportRead('erp', COLLECTOR_NOTICES.slice(0, 21)),
      { message: 'Invalid collector notice' });
    assert.equal(requests.length, 4, 'invalid notices never reach the network');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())));
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    for (const name of await readdir(state)) await unlink(join(state, name));
    await rmdir(directory);
    await rmdir(state);
  }
});

test('connector reports a failed source attempt for its bound token', async () => {
  const directory = await mkdtemp('/tmp/ares-p02-failure-');
  const state = await mkdtemp('/tmp/ares-p02-failure-state-');
  const requests: Array<{ method?: string; url?: string; authorization?: string; body: unknown }> = [];
  let replySource = 'erp';
  let replyAttemptedAt = '2026-12-23T01:02:04.000Z';
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method, url: req.url, authorization: req.headers.authorization,
        body: JSON.parse(raw),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ v: '1.0', source: replySource, attempted_at: replyAttemptedAt }));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(join(directory, connectorSocketName), resolve));
    const client = await localConnector(directory, state, fixtureToken);
    const ack = await client.reportFailure('erp', 'source_unreachable');
    assert.deepEqual(ack, { v: '1.0', source: 'erp', attempted_at: replyAttemptedAt });
    assert.deepEqual(requests, [{
      method: 'POST', url: sourceFailurePath, authorization: `Bearer ${fixtureToken}`,
      body: { v: '1.0', reason: 'source_unreachable' },
    }]);
    await assert.rejects(client.reportFailure('bad source', 'source_unreachable'),
      { message: 'Invalid source identifier' });
    for (const reason of [
      '', '   ', 'erp_unreachable', 'ENOENT: no such file or directory, open /private/fictional/path',
      'Authorization: Bearer sk-live-fictional-secret', 'line\nbreak', 'x'.repeat(161),
      'nul\u0000byte', 'bell\u0007byte', 'esc\u001b[31mred', 'del\u007fbyte', 'c1\u0085byte',
      'line\u2028sep', 'SOURCE_UNREACHABLE', 'source_unreachable ',
    ]) {
      await assert.rejects(client.reportFailure('erp', reason), { message: 'Invalid source failure' });
    }
    assert.equal(requests.length, 1, 'invalid reasons never reach the network');
    replySource = 'mail';
    await assert.rejects(client.reportFailure('erp', 'source_unreachable'),
      { message: 'Invalid source failure acknowledgment' });
    assert.equal(requests.length, 2);
    replySource = 'erp';
    replyAttemptedAt = 'not-a-time';
    await assert.rejects(client.reportFailure('erp', 'source_unreachable'),
      { message: 'Invalid source failure acknowledgment' });
    assert.equal(requests.length, 3);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())));
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    for (const name of await readdir(state)) await unlink(join(state, name));
    await rmdir(directory);
    await rmdir(state);
  }
});

test('collector failures map to closed safe reason codes without leaking private paths or messages', async () => {
  const privatePath = '/private/fictional/copperline/erp-credential-do-not-share';
  const sensitive = 'Authorization: Bearer sk-live-fictional-secret-token';
  const missingFile = Object.assign(
    new Error(`ENOENT: no such file or directory, open '${privatePath}'`), { code: 'ENOENT' });
  const cases: Array<[unknown, string]> = [
    [new Error('source_not_configured'), 'source_not_configured'],
    [new Error('invalid_native_config'), 'config_invalid'],
    [new Error('invalid_private_file'), 'credential_unavailable'],
    [new Error('private_file_unavailable'), 'credential_unavailable'],
    [new Error('erp_timeout'), 'source_timeout'],
    [Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), 'source_timeout'],
    [new Error('erp_read_401'), 'source_auth_failed'],
    [new Error('zammad_read_403'), 'source_auth_failed'],
    [new Error('erp_read_503'), 'source_http_error'],
    [new Error('erp_invalid_json'), 'source_response_invalid'],
    [new Error('mail_response_too_large'), 'source_response_invalid'],
    [new Error('native_record_invalid'), 'source_data_invalid'],
    [Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }), 'source_unreachable'],
    [Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'source_unreachable'],
    [missingFile, 'source_unreachable'],
    [new Error(`ENOENT: no such file or directory, open '${privatePath}'`), 'source_read_failed'],
    [new Error(sensitive), 'source_read_failed'],
    [new Error(`failed reading ${privatePath}: ${sensitive}`), 'source_read_failed'],
    ['not an error', 'source_read_failed'],
    [null, 'source_read_failed'],
  ];
  for (const [error, expected] of cases) {
    const reason = safeSourceFailureReason(error);
    assert.equal(reason, expected);
    assert.ok((SOURCE_FAILURE_REASONS as readonly string[]).includes(reason));
    assert.equal(reason.includes(privatePath), false);
    assert.equal(reason.includes('sk-live-fictional'), false);
  }
  for (const reason of SOURCE_FAILURE_REASONS) {
    assert.equal(Value.Check(ConnectorSourceFailure, { v: '1.0', reason }), true, reason);
  }
  assert.equal(Value.Check(ConnectorSourceFailure, { v: '1.0', reason: 'erp_unreachable' }), false);
  assert.equal(Value.Check(ConnectorSourceFailure, { v: '1.0', error: 'source_unreachable' }), false);
  // A missing private file never propagates the OS error or its path.
  await assert.rejects(readPrivateFile(privatePath), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'private_file_unavailable');
    assert.equal(error.message.includes(privatePath), false);
    return true;
  });
});

test('checkpoint accepts the JSON wire value for negative zero, but not a changed acknowledgment', async () => {
  await disposableLab(async (store, pool) => {
    const directory = await mkdtemp('/tmp/ares-p02-zero-');
    const input = { ...upload, record: invoice('org-a', -0) };
    assert.ok(Object.is(input.record.facts.amount_minor, -0));
    let alterAck = true;
    const receiver = await listenConnector(directory, {
      checkConnector: store.checkConnector.bind(store),
      async acceptObservation(bound, body) {
        assert.equal(body.record.facts.amount_minor, 0);
        const ack = await store.acceptObservation(bound, body);
        if (!alterAck || 'record_kind' in ack.observation) return ack;
        return { ...ack, observation: { ...ack.observation,
          facts: { ...ack.observation.facts, amount_minor: 1 } } };
      },
    }, { token: fixtureToken, scope });
    try {
      const client = await localConnector(directory, directory, fixtureToken);
      await assert.rejects(client.upload(input), { message: 'Connector acknowledgment did not match the uploaded record' });
      assert.equal(await readCheckpoint(directory), null);

      alterAck = false;
      const ack = await client.upload(input);
      assert.equal(ack.accepted_cursor, 1);
      assert.equal(ack.observation.facts.amount_minor, 0);
      assert.equal(ack.duplicate, true);
      assert.deepEqual(await readCheckpoint(directory), ack);
      assert.deepEqual(await client.upload(input), ack);
      assert.deepEqual(await store.observation(operator, ack.observation.ref), ack.observation);
      assert.equal((await pool.query('SELECT ref FROM observations')).rowCount, 1);
    } finally {
      await receiver.close();
      for (const name of await readdir(directory)) await unlink(join(directory, name));
      await rmdir(directory);
    }
  });
});

test('native connector ERP read reads invoice and payable-account currencies distinctly', async () => {
  const company = 'Fixture Native Company';
  const docs = makeErpDocuments(company, 'workflow_state');
  const template = docs.find((doc) => doc.name === 'PI-DUP-0001');
  assert.ok(template);
  docs.push(
    { ...structuredClone(template), name: 'PI-NAT-0001', bill_no: 'SUP-NAT-0001',
      currency: 'EUR', party_account_currency: 'GBP', modified: '2026-12-19 09:35:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0002', bill_no: 'SUP-NAT-0002',
      currency: 'EUR', party_account_currency: 'gbp', modified: '2026-12-19 09:36:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0003', bill_no: 'SUP-NAT-0003',
      currency: 'EUR', party_account_currency: 'G1P', modified: '2026-12-19 09:37:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0004', bill_no: 'SUP-NAT-0004',
      currency: 'EUR', party_account_currency: 840, modified: '2026-12-19 09:38:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0005', bill_no: 'SUP-NAT-0005',
      currency: 'EUR', party_account_currency: '', modified: '2026-12-19 09:39:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0006', bill_no: 'SUP-NAT-0006',
      currency: 'EUR', modified: '2026-12-19 09:40:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0007', bill_no: 'SUP-NAT-0007',
      currency: 'euro', party_account_currency: 'CHF', modified: '2026-12-19 09:41:00.000000' },
    { ...structuredClone(template), name: 'PI-NAT-0008', bill_no: 'SUP-NAT-0008',
      modified: '2026-12-19 09:42:00.000000' },
  );
  const erp = new ErpFixture({
    siteName: 'org-a', company, timeZone: 'America/New_York',
    stateField: 'workflow_state', holdField: 'on_hold',
    eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
    action: 'Approve Hold', releaseAction: 'Release Hold',
    allowedRole: 'Accounts Manager', allowSelfApproval: false,
    financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
    billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
    documents: docs,
  });
  await erp.start();
  try {
    const base = baseConfig({
      labId: 'lab-p02-native-currency', zammadBaseUrl: 'http://127.0.0.1:1', zammadOrgId: 501,
      erpBaseUrl: erp.baseUrl, siteId: 'org-a', company, timeZone: 'America/New_York', staff: [],
    });
    const native = createHttpNative({
      site_id: 'org-a', host_header: 'org-a.ares.test',
      port: Number(new URL(erp.baseUrl).port),
      company, time_zone: 'America/New_York', workflow_state_field: 'workflow_state',
      workflow: base.workflow, action: 'Approve Hold',
      finance_user_id: 'fixture-finance', finance_credential: ERP_TOKENS.financeA,
      billing_user_id: 'fixture-billing-reader', billing_credential: ERP_TOKENS.billingA,
    }, {
      base_url: 'http://127.0.0.1:1', organization_id: 501, support_token: 'unused',
      support_user_id: 7, support_login: 'unused',
    });
    // The native invoice total is EUR while the payable account records GBP;
    // the outstanding balance currency comes only from party_account_currency.
    const recorded = await native.erp.readInvoice(ERP_TOKENS.billingA, 'PI-NAT-0001');
    assert.equal(recorded.currency, 'EUR');
    assert.equal(recorded.outstanding_currency, 'GBP');
    assert.equal(recorded.grand_total, 1200);
    assert.equal(recorded.outstanding_amount, 1200);
    assert.equal(Object.keys(recorded).length, 22);
    assert.ok(Value.Check(InvoiceObservation, recorded));
    // A valid invoice currency never supplies a missing or invalid payable-account currency.
    for (const name of ['PI-NAT-0002', 'PI-NAT-0003', 'PI-NAT-0004', 'PI-NAT-0005', 'PI-NAT-0006']) {
      const observation = await native.erp.readInvoice(ERP_TOKENS.billingA, name);
      assert.equal(observation.currency, 'EUR', name);
      assert.equal(Object.hasOwn(observation, 'outstanding_currency'), false, name);
      assert.equal(Object.keys(observation).length, 21, name);
      assert.equal(observation.grand_total, 1200, name);
      assert.ok(Value.Check(InvoiceObservation, observation), name);
    }
    // The payable-account currency stands alone when the invoice currency is invalid.
    const payableOnly = await native.erp.readInvoice(ERP_TOKENS.billingA, 'PI-NAT-0007');
    assert.equal(Object.hasOwn(payableOnly, 'currency'), false);
    assert.equal(payableOnly.outstanding_currency, 'CHF');
    assert.equal(Object.keys(payableOnly).length, 21);
    assert.ok(Value.Check(InvoiceObservation, payableOnly));
    const legacy = await native.erp.readInvoice(ERP_TOKENS.billingA, 'PI-NAT-0008');
    assert.equal(Object.hasOwn(legacy, 'currency'), false);
    assert.equal(Object.hasOwn(legacy, 'outstanding_currency'), false);
    assert.equal(Object.keys(legacy).length, 20);
    assert.ok(Value.Check(InvoiceObservation, legacy));
    assert.equal(await native.erp.readOptionalInvoice(ERP_TOKENS.billingA, 'PI-MISSING'), null);
    const optional = await native.erp.readOptionalInvoice(ERP_TOKENS.billingA, 'PI-NAT-0006');
    assert.ok(optional);
    assert.equal(optional.currency, 'EUR');
    assert.equal(Object.hasOwn(optional, 'outstanding_currency'), false);
  } finally {
    await erp.close();
  }
});
