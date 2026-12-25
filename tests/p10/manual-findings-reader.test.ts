import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  FindingsReadV1, FindingView, type FindingInput,
} from '../../packages/contracts/p10.js';
import type { CaseSnapshot, SourceRecord } from '../../packages/contracts/v1.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { Intervene } from '../../packages/p10/intervene.js';

const ELEVATION_KEYS = [
  'impact', 'time_window', 'supported_mappings', 'affected_parties',
  'response', 'remaining_obligations', 'owner_principal_id',
] as const;

type ManualFindingsResult =
  | { ok: true; value: { findings: Array<{ finding_id: string }> } }
  | { ok: false; kind: string };
type ManualClient = {
  findings(caseId: string, signal?: AbortSignal): Promise<ManualFindingsResult>;
};

function record(invoiceName: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceName },
    native_id: `ticket-${invoiceName}`,
    source_revision: 1,
    occurred_at: '2026-12-22T04:30:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceName, amount_minor: 120000, currency: 'USD' },
  };
}

test('P10 manual v1 findings reader reads both legacy and elevated findings on one mixed case', async () => {
  await disposableLab(async (store, pool) => {
    await migrateP08(pool);
    await migrateP09(pool);
    await migrateP10(pool);
    const intervene = new Intervene({ pool });
    const apiFor = (actor: typeof operator) => manualApi(
      store, actor,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      intervene,
    );
    const analyst = apiFor(operator);
    const reader = apiFor(viewer);
    try {
      const observation = await store.ingest(connector, record('INV-MANUAL-READER'));
      const opened = await analyst.inject({
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'manual-reader-open', evidence_ref: observation.ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<CaseSnapshot>().case_id;

      const legacyInput: FindingInput = {
        v: '1.0', request_id: 'manual-reader-legacy',
        subject: 'Changed supplier payee on INV-MANUAL-READER',
        observed_behavior: 'Approval evidence names a different payee than the current invoice record.',
        severity: 'medium',
        why: 'Paying the changed payee could divert a supplier payment.',
        contrary_evidence: [],
        uncertainty: 'The invoice may be legitimately updated after the approval was recorded.',
        evidence_refs: [observation.ref],
      };
      const legacyResponse = await analyst.inject({
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`, payload: legacyInput,
      });
      assert.equal(legacyResponse.statusCode, 200, legacyResponse.body);
      const legacy = legacyResponse.json<FindingView>();
      assert.ok(Value.Check(FindingView, legacy));

      const elevatedInput: FindingInput = {
        ...legacyInput,
        request_id: 'manual-reader-elevated',
        subject: 'Elevated: changed supplier payee on INV-MANUAL-READER',
        severity: 'high',
        impact: 'One supplier payment could be misdirected while Finance reviews the changed payee.',
        time_window: { start: '2026-12-22T04:15:00.000Z', end: null },
        supported_mappings: [{
          framework: 'attack-enterprise', release: 'v20.1',
          technique_id: 'T1565', tactic_id: 'TA0040',
          evidence_refs: [observation.ref],
          why: 'Finance readback shows the invoice amount was changed after approval.',
        }],
        affected_parties: [{ name: 'Copperline Org A', kind: 'organization', detail: 'Invoice owner' }],
        response: { summary: 'Recorded the response that was requested.', action_ids: [] },
        remaining_obligations: [{
          summary: 'Finance confirms whether the payee change request was approved.',
          owner_principal_id: 'admin',
          due_at: '2026-12-22T06:00:00.000Z',
        }],
        owner_principal_id: 'admin',
      };
      const elevatedResponse = await analyst.inject({
        method: 'POST', url: `/api/v1/cases/${caseId}/findings`, payload: elevatedInput,
      });
      assert.equal(elevatedResponse.statusCode, 200, elevatedResponse.body);
      const elevated = elevatedResponse.json<FindingView>();
      assert.ok(Value.Check(FindingView, elevated));
      for (const key of ELEVATION_KEYS) {
        assert.equal(Object.hasOwn(elevated, key), true, key);
      }

      // One stored history: both records are rows in p10_findings and the
      // elevated stored body keeps every elevation fact.
      const rows = await pool.query<{ finding_id: string; body: Record<string, unknown> }>(`
        SELECT finding_id, body FROM p10_findings
        WHERE lab_id=$1 AND case_id=$2::uuid ORDER BY recorded_at, finding_id`,
      ['copperline', caseId]);
      assert.equal(rows.rows.length, 2);
      const storedElevated = rows.rows.find((row) => row.finding_id === elevated.finding_id);
      assert.ok(storedElevated);
      for (const key of ELEVATION_KEYS) {
        assert.equal(Object.hasOwn(storedElevated.body, key), true, key);
      }

      // The manual v1 read returns only the original closed Finding shape on
      // the mixed case, with both IDs present.
      const mixedResponse = await reader.inject({
        method: 'GET', url: `/api/v1/cases/${caseId}/findings`,
      });
      assert.equal(mixedResponse.statusCode, 200, mixedResponse.body);
      const mixedBody = mixedResponse.json<unknown>();
      assert.ok(Value.Check(FindingsReadV1, mixedBody));
      if (!Value.Check(FindingsReadV1, mixedBody)) return;
      assert.equal(mixedBody.findings.length, 2);
      assert.deepEqual(mixedBody.findings.map((item) => item.finding_id).sort(),
        [legacy.finding_id, elevated.finding_id].sort());
      for (const item of mixedBody.findings) {
        assert.equal(Object.keys(item).length, 15);
        for (const key of ELEVATION_KEYS) assert.equal(Object.hasOwn(item, key), false, key);
      }

      // Drive the existing browser manual reader unchanged against that reply.
      const manualClientSource = readFileSync(
        new URL('../../../apps/web/manual-client.js', import.meta.url), 'utf8');
      const requested: string[] = [];
      const fetchStub = async (path: string, init?: Record<string, unknown>) => {
        requested.push(path);
        const reply = await reader.inject({
          method: init?.method === 'POST' ? 'POST' : 'GET',
          url: path,
          ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
        });
        return { status: reply.statusCode, json: async () => reply.json<unknown>() };
      };
      const createManualClient = runInNewContext(
        `${manualClientSource}\n;createManualClient`,
        {
          document: {
            head: {
              querySelectorAll: (selector: string) => selector === 'meta[name="ares-test-profile"]'
                ? [{ content: 'p05b-manual' }] : [],
            },
          },
          location: { origin: 'http://ares.p05b.test' },
          fetch: fetchStub,
          URLSearchParams,
          crypto: globalThis.crypto,
        },
      ) as () => ManualClient | null;
      const manual = createManualClient();
      assert.ok(manual);
      const read = await manual.findings(caseId);
      if (!read.ok) assert.fail(`manual reader rejected the mixed case: ${read.kind}`);
      assert.deepEqual(requested, [`/api/v1/cases/${caseId}/findings`]);
      assert.deepEqual(read.value.findings.map((item) => item.finding_id).sort(),
        [legacy.finding_id, elevated.finding_id].sort());
    } finally {
      await analyst.close();
      await reader.close();
    }
  });
});
