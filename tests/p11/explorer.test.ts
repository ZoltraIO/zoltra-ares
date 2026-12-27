import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { withP11Scenario } from '../../apps/api/scenario.js';
import {
  buildExplorerBundle, exportedDateLabel, serializeBundleJson, type ExplorerBundle,
} from '../../apps/explorer/bundle.js';
import {
  assertApprovedDelegatedFrozenExportClean, serializeApprovedDelegatedFrozenJson,
  serializeApprovedDelegatedFrozenScript, type ApprovedDelegatedFrozenExport,
} from '../../apps/explorer/delegated-public-export.js';
import { createExplorerServer, EXPLORER_CSP } from '../../apps/explorer/serve.js';

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function rawRequest(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.end(`${requestLine}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}
// Compiled tests live in dist/tests/p11; the static explorer files live in apps/explorer.
const STATIC_DIR = new URL('../../../apps/explorer/', import.meta.url);
const LIVE_TOKENS = [
  'analyst', 'admin', 'viewer', 'copperline', 'org-a', 'billing-clerk',
  'fixture-finance', 'fixture-billing-reader', 'fixture-support', 'fixture-maker',
  'ticket-PI-', 'approval-PI-', 'bpr-',
];

function assertNoLiveTokens(text: string, label: string): void {
  assert.equal(UUID_PATTERN.test(text), false, `${label} contains a UUID`);
  for (const token of LIVE_TOKENS) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = token.endsWith('-')
      ? new RegExp(escaped)
      : new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`);
    assert.equal(pattern.test(text), false, `${label} contains live token ${token}`);
  }
}

test('P11 anonymous frozen explorer: redacted export, read-only static UI and server', async (t) => {
  let scenarioBundle: ExplorerBundle | undefined;
  let scenarioLiveTokens: string[] = [];

  await t.test('export redacts every live identifier from a fresh synthetic case', async () => {
    const exportedAt = '2026-12-22T19:00:00Z';
    await withP11Scenario((scenario) => {
      const bundle = buildExplorerBundle(scenario, exportedAt);
      scenarioBundle = bundle;
      const json = serializeBundleJson(bundle);
      const liveJson = JSON.stringify(scenario);
      const liveUuids = [...new Set(liveJson.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [])];
      assert.ok(liveUuids.length >= 6, 'scenario carries live UUIDs to redact');
      scenarioLiveTokens = liveUuids;
      for (const uuid of liveUuids) {
        assert.equal(json.toLowerCase().includes(uuid.toLowerCase()), false, `UUID leaked: ${uuid}`);
      }
      for (const live of [
        scenario.actors.operator.labId,
        scenario.actors.operator.principalId,
        scenario.actors.owner.principalId,
        String(scenario.observation.native_id),
        scenario.finding.finding_id,
        scenario.holdRequested.action_id,
        scenario.releaseRequested.action_id,
        scenario.handoff.handoff_id,
      ]) {
        assert.equal(json.includes(live), false, `live value leaked: ${live}`);
      }
      assertNoLiveTokens(json, 'fresh bundle');
      assert.deepEqual(buildExplorerBundle(scenario, exportedAt), bundle, 'aliases are stable for the same scenario');
      assert.equal(bundle.frozen.label, 'Approved frozen, redacted case');
      assert.equal(bundle.frozen.exported_date, '22 December 2026');
      assert.equal(bundle.frozen.read_only, true);
      assert.equal(bundle.case.lab, 'lab-explorer');
      assert.equal(bundle.case.org, 'org-north');
      assert.equal(bundle.case.owner, 'operator-1');
      assert.equal(bundle.case.evidence_ref, 'ref-001');
      assert.equal(bundle.evidence.ref, 'ref-001');
      assert.equal(bundle.evidence.native_record, 'source-record-1');
      assert.equal(bundle.evidence.actor, 'source-actor-1');
      assert.equal(bundle.evidence.amount_minor, 21000);
      assert.equal(bundle.finding.authored_by, 'operator-1');
      assert.equal(bundle.finding.evidence_refs[0], 'ref-001');
      assert.equal(bundle.actions.length, 2);
      const [hold, release] = bundle.actions;
      assert.equal(hold?.capability, 'bill.hold');
      assert.equal(hold?.waiting.status, 'awaiting_decision');
      assert.equal(hold?.waiting.reason, 'outside_standing_grant');
      assert.equal(hold?.decided.decided_by, 'owner-1');
      assert.equal(hold?.decided.authorization, 'operator_decision');
      assert.equal(hold?.decided.outcome, 'held');
      assert.equal(hold?.decided.approval_ref, 'approval-record-1');
      assert.equal(hold?.decided.after?.on_hold, true);
      assert.equal(release?.capability, 'bill.release');
      assert.equal(release?.waiting.reason, 'release_requires_operator');
      assert.equal(release?.hold_action, hold?.alias);
      assert.equal(release?.decided.outcome, 'released');
      assert.equal(release?.decided.release?.confirmed, true);
      assert.equal(release?.decided.release?.peer_untouched, true);
      assert.equal(release?.decided.release?.on_hold, false);
      assert.equal(bundle.handoff.acknowledged, true);
      assert.equal(bundle.handoff.acknowledged_by, 'owner-1');
      assert.equal(bundle.outcome.native_on_hold, false);
      assert.equal(bundle.outcome.peer_untouched, true);
      assert.equal(bundle.outcome.native_applies, 2);
      assert.equal(bundle.outcome.standing_grants, 0);
      assert.equal(bundle.outcome.actions_recorded, 2);
      assert.equal(exportedDateLabel('2026-01-05T00:00:00Z'), '5 January 2026');
      return undefined;
    });
    assert.ok(scenarioBundle);
  });

  await t.test('free-text export scrubs live identifiers and rejects email, URL and hostname notes', async () => {
    const exportedAt = '2026-12-22T19:00:00Z';
    await withP11Scenario((scenario) => {
      const liveLab = scenario.actors.operator.labId;
      const livePrincipal = scenario.actors.operator.principalId;
      const liveUuid = scenario.handoff.handoff_id;
      const unknownUuid = '00000000-0000-4000-8000-000000000000';
      const live = structuredClone(scenario);
      live.handoff.notes = `Handoff for ${liveLab} by ${livePrincipal} under ${liveUuid} and ${unknownUuid}.`;
      const scrubbed = buildExplorerBundle(live, exportedAt);
      assert.equal(scrubbed.handoff.notes.includes(liveLab), false, 'lab token is scrubbed from handoff notes');
      assert.equal(scrubbed.handoff.notes.includes(livePrincipal), false, 'principal token is scrubbed from handoff notes');
      assert.equal(scrubbed.handoff.notes.toLowerCase().includes(liveUuid.toLowerCase()), false,
        'UUID is scrubbed from handoff notes');
      assert.equal(scrubbed.handoff.notes.toLowerCase().includes(unknownUuid), false,
        'any UUID in free text is scrubbed from handoff notes');
      assert.match(scrubbed.handoff.notes, /lab-explorer/);
      assert.match(scrubbed.handoff.notes, /operator-1/);
      assert.match(scrubbed.handoff.notes, /ref-\d{3}/);
      assertNoLiveTokens(JSON.stringify(scrubbed), 'scrubbed handoff bundle');

      for (const leaky of [
        'Email analyst@zoltra.test for the handoff.',
        'See https://zoltra.example/handoff for details.',
        'Vendor portal.vendor.test holds the record.',
        'Handoff mentions Copperline by name.',
      ]) {
        const copy = structuredClone(scenario);
        copy.handoff.notes = leaky;
        assert.throws(() => buildExplorerBundle(copy, exportedAt), /explorer bundle is not clean/, leaky);
      }
      return undefined;
    });
  });

  await t.test('committed static files are clean, static and free of write or network affordances', async () => {
    const snapshotJson = await readFile(new URL('snapshot.json', STATIC_DIR), 'utf8');
    const snapshotJs = await readFile(new URL('snapshot.js', STATIC_DIR), 'utf8');
    const html = await readFile(new URL('index.html', STATIC_DIR), 'utf8');
    const css = await readFile(new URL('styles.css', STATIC_DIR), 'utf8');
    const app = await readFile(new URL('app.js', STATIC_DIR), 'utf8');
    const committed = JSON.parse(snapshotJson) as ApprovedDelegatedFrozenExport;
    assertApprovedDelegatedFrozenExportClean(committed, scenarioLiveTokens);
    assertNoLiveTokens(snapshotJson, 'snapshot.json');
    assertNoLiveTokens(snapshotJs, 'snapshot.js');
    assertNoLiveTokens(html, 'index.html');
    assertNoLiveTokens(app, 'app.js');
    assertNoLiveTokens(css, 'styles.css');
    assert.equal(snapshotJson, serializeApprovedDelegatedFrozenJson(committed));
    assert.equal(snapshotJs, serializeApprovedDelegatedFrozenScript(committed));
    assert.equal(
      snapshotJs,
      `// Generated by npm run explorer:export. Do not edit by hand.\nwindow.ARES_EXPLORER_SNAPSHOT = ${JSON.stringify(committed, null, 2)};\n`);
    assert.equal(committed.frozen.kind, 'approved_frozen_delegated_export');
    assert.equal(committed.frozen.exported_date, exportedDateLabel(committed.frozen.exported_at));
    assert.equal(committed.approval.decision, 'approved');
    assert.equal(committed.approval.candidate_sha256, committed.provenance.source_candidate_sha256);
    assert.equal(committed.case.opening_event_ref, committed.evidence.ref);
    assert.equal(committed.limits.length, 8);

    for (const [name, text] of [['index.html', html], ['app.js', app], ['styles.css', css], ['snapshot.json', snapshotJson], ['snapshot.js', snapshotJs]] as const) {
      assert.equal(text.includes('\u2014'), false, `${name} contains an em dash`);
      assert.equal(/\bscore/i.test(text), false, `${name} mentions a score`);
    }
    for (const banned of ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource',
      'localStorage', 'sessionStorage', 'document.cookie', 'innerHTML', 'outerHTML',
      'insertAdjacentHTML', 'eval(', 'new Function']) {
      assert.equal(app.includes(banned), false, `app.js contains ${banned}`);
    }
    assert.equal(/<form\b|<input\b|<button\b|<textarea\b|<select\b/i.test(html), false, 'index has no form controls');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'index has no inline event handler');
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false, 'index has no inline script');
    assert.equal(/style\s*=/i.test(html), false, 'index has no inline style');
    assert.match(html, /default-src 'self'/);
    assert.match(html, /connect-src 'none'/);
    assert.match(html, /form-action 'none'/);
    assert.match(html, /script-src 'self'/);
    assert.match(html, /style-src 'self'/);
    assert.match(app, /replaceChildren/);
    assert.equal(/\bhttps?:\/\//.test(html), false, 'index has no external URL');
    assert.equal(/\bhttps?:\/\//.test(app), false, 'app has no external URL');
    // The page must show the example's own limits, and never a more precise export
    // time than the committed file can support.
    assert.match(app, /bundle\.limits/);
    assert.match(app, /Zoltra took no action in it/);
    assert.equal(app.includes('bundle.frozen.exported_at'), false);
    const files = await readdir(STATIC_DIR);
    assert.ok(files.includes('README.md'));
    assert.ok(files.includes('export.ts'));
  });

  await t.test('static server exposes only GET/HEAD static routes with no cookies or live path', async () => {
    await assert.rejects(createExplorerServer({ port: 3101 }), /reserved/);
    await assert.rejects(createExplorerServer({ port: 3102 }), /reserved/);
    await assert.rejects(createExplorerServer({ host: '0.0.0.0' }), /loopback only/);

    const log: string[] = [];
    const running = await createExplorerServer({ port: 0, log: (line) => log.push(line) });
    try {
      assert.notEqual(running.port, 3101);
      assert.notEqual(running.port, 3102);
      assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const get = (path: string, init?: RequestInit) => fetch(`${running.url}${path}`, init);
      const snapshotJson = await readFile(new URL('snapshot.json', STATIC_DIR), 'utf8');

      const page = await get('/explore');
      assert.equal(page.status, 200);
      assert.match(String(page.headers.get('content-type')), /^text\/html/);
      assert.equal(page.headers.get('content-security-policy'), EXPLORER_CSP);
      assert.equal(page.headers.get('set-cookie'), null);
      assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      const pageHtml = await page.text();
      assert.match(pageHtml, /src="snapshot\.js"/);
      assert.match(pageHtml, /href="styles\.css"/);
      assert.match(pageHtml, /id="frozen"/);

      const root = await get('/');
      assert.equal(root.status, 200);
      assert.equal(await root.text(), pageHtml);

      const slash = await get('/explore/', { redirect: 'manual' });
      assert.equal(slash.status, 308);
      assert.equal(slash.headers.get('location'), '/explore');
      assert.equal(slash.headers.get('content-security-policy'), EXPLORER_CSP);
      assert.equal(slash.headers.get('set-cookie'), null);
      assert.equal(await slash.text(), '');
      const slashQuery = await get('/explore/?case_id=PI-WIDE-0001', { redirect: 'manual' });
      assert.equal(slashQuery.status, 308);
      assert.equal(slashQuery.headers.get('location'), '/explore?case_id=PI-WIDE-0001');
      const slashHead = await get('/explore/', { method: 'HEAD', redirect: 'manual' });
      assert.equal(slashHead.status, 308);
      assert.equal(slashHead.headers.get('location'), '/explore');

      const showcase = await get('/showcase');
      assert.equal(showcase.status, 200);
      assert.match(String(showcase.headers.get('content-type')), /^application\/json/);
      assert.equal(showcase.headers.get('set-cookie'), null);
      assert.equal(showcase.headers.get('content-security-policy'), EXPLORER_CSP);
      const showcaseText = await showcase.text();
      assert.deepEqual(JSON.parse(showcaseText), JSON.parse(snapshotJson));
      assertNoLiveTokens(showcaseText, '/showcase');
      assert.equal((await get('/showcase?case_id=PI-WIDE-0001&lab=copperline')).status, 200);

      for (const [path, type] of [
        ['/styles.css', /^text\/css/], ['/app.js', /^text\/javascript/], ['/snapshot.js', /^text\/javascript/],
      ] as const) {
        const asset = await get(path);
        assert.equal(asset.status, 200, path);
        assert.match(String(asset.headers.get('content-type')), type);
        assert.equal(asset.headers.get('set-cookie'), null);
      }
      const head = await get('/explore', { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');

      for (const path of ['/api/v1/cases', '/snapshot.json', '/index.html', '/README.md',
        '/../package.json', '/cases/abc', '/showcase/extra']) {
        const missing = await get(path);
        assert.equal(missing.status, 404, path);
        assert.equal(missing.headers.get('set-cookie'), null);
        const body = await missing.text();
        assert.equal(UUID_PATTERN.test(body), false);
        assert.equal(body.includes('analyst'), false);
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const path of ['/explore', '/explore/', '/showcase', '/api/v1/cases']) {
          const refused = await get(path, { method, body: '{}', headers: { 'content-type': 'application/json' } });
          assert.equal(refused.status, 405, `${method} ${path}`);
          assert.equal(refused.headers.get('allow'), 'GET, HEAD');
          assert.equal(refused.headers.get('set-cookie'), null);
        }
      }
      const malformed = await rawRequest(running.port, 'GET //[ HTTP/1.1');
      assert.match(malformed, /^HTTP\/1\.1 400 /);
      assert.match(malformed, /\{"error":"bad_request"\}/);
      assert.match(malformed, /Content-Security-Policy: default-src 'self'/);
      assert.ok(log.some((line) => line.startsWith('GET /explore 200')));
      assert.ok(log.some((line) => line.startsWith('GET /explore/ 308')));
      assert.ok(log.some((line) => line.startsWith('GET /showcase 200')));
      assert.ok(log.some((line) => line.startsWith('POST /explore 405')));
      assert.ok(log.some((line) => line.startsWith('GET //[ 400')));
    } finally {
      await running.close();
    }
  });
});
