import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  HandoffV1View, HandoffView, HandoffsReadV1, type HandoffBrief, type HandoffInput,
} from '../../packages/contracts/p10.js';
import type { CaseSnapshot, SourceRecord } from '../../packages/contracts/v1.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { Intervene } from '../../packages/p10/intervene.js';

type ManualHandoffsResult =
  | { ok: true; value: { handoffs: HandoffV1View[] } }
  | { ok: false; kind: string };
type ManualHandoffChange =
  | { kind: 'done'; value: HandoffV1View }
  | { kind: 'refused'; status: number; code: string }
  | { kind: 'unknown' };
type ManualClient = {
  handoffs(signal?: AbortSignal): Promise<ManualHandoffsResult>;
  createHandoff(
    input: { receiver_principal_id: string; notes: string }, signal?: AbortSignal,
  ): Promise<ManualHandoffChange>;
  acknowledgeHandoff(handoffId: string, signal?: AbortSignal): Promise<ManualHandoffChange>;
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

test('P10 manual v1 handoff reader reads mixed legacy, next-check and brief handoffs', async () => {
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
    const receiver = apiFor({ labId: 'copperline', principalId: 'admin' });
    const reader = apiFor(viewer);
    try {
      const observation = await store.ingest(connector, record('INV-MANUAL-HANDOFF'));
      const opened = await analyst.inject({
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'manual-handoff-open', evidence_ref: observation.ref },
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<CaseSnapshot>().case_id;

      const legacyInput: HandoffInput = {
        v: '1.0', request_id: 'manual-handoff-legacy', receiver_principal_id: 'admin',
        notes: 'Legacy handoff without a structured next check.',
      };
      const legacyResponse = await analyst.inject({
        method: 'POST', url: '/api/v1/handoffs', payload: legacyInput,
      });
      assert.equal(legacyResponse.statusCode, 200, legacyResponse.body);
      const legacy = legacyResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, legacy));
      assert.equal(Object.keys(legacy).length, 14);
      assert.equal(Object.hasOwn(legacy, 'next_checks'), false);

      const check = {
        case_id: caseId,
        summary: 'Confirm Finance received the supplier callback and check the hold readback.',
        owner_principal_id: 'admin',
        due_at: '2026-12-22T06:00:00.000Z',
      };
      const extendedInput: HandoffInput = {
        ...legacyInput,
        request_id: 'manual-handoff-next',
        notes: 'Extended handoff with one exact-case next check.',
        next_checks: [check],
      };
      const extendedResponse = await analyst.inject({
        method: 'POST', url: '/api/v1/handoffs', payload: extendedInput,
      });
      assert.equal(extendedResponse.statusCode, 200, extendedResponse.body);
      const extended = extendedResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, extended));
      assert.equal(Object.keys(extended).length, 15);
      assert.deepEqual(extended.next_checks, [check]);

      const brief: HandoffBrief = {
        case_id: caseId,
        question: 'Did Finance confirm the supplier callback for the held invoice?',
        last_effect: 'Hold recorded on the invoice at the last stored read.',
        last_effect_at: '2026-12-22T05:30:00.000Z',
        risk: 'Release may pay a changed supplier payee before Finance confirms the callback.',
        unknowns: 'Callback receipt is not recorded.',
        decision_ids: [],
        recommendation: 'Confirm the callback before releasing the hold.',
        source_refs: [observation.ref],
      };
      const briefInput: HandoffInput = {
        ...legacyInput,
        request_id: 'manual-handoff-brief',
        notes: 'Extended handoff with one edited per-case brief and no next check.',
        brief: [brief],
      };
      const briefResponse = await analyst.inject({
        method: 'POST', url: '/api/v1/handoffs', payload: briefInput,
      });
      assert.equal(briefResponse.statusCode, 200, briefResponse.body);
      const briefHandoff = briefResponse.json<HandoffView>();
      assert.ok(Value.Check(HandoffView, briefHandoff));
      assert.equal(Object.keys(briefHandoff).length, 15);
      assert.deepEqual(briefHandoff.brief, [brief]);
      assert.equal(Object.hasOwn(briefHandoff, 'next_checks'), false);

      // One immutable stored handoff history keeps the recorded next checks
      // and brief; legacy records never gain either optional key.
      const rows = await pool.query<{
        handoff_id: string; request: Record<string, unknown>; result: Record<string, unknown>;
      }>(`
        SELECT handoff_id, request, result FROM p10_handoffs
        WHERE lab_id=$1 ORDER BY recorded_at, handoff_id`, ['copperline']);
      assert.equal(rows.rows.length, 3);
      const storedExtended = rows.rows.find((row) => row.handoff_id === extended.handoff_id);
      assert.ok(storedExtended);
      assert.deepEqual(storedExtended.result.next_checks, [check]);
      assert.deepEqual(storedExtended.request.next_checks, [check]);
      const storedBrief = rows.rows.find((row) => row.handoff_id === briefHandoff.handoff_id);
      assert.ok(storedBrief);
      assert.deepEqual(storedBrief.result.brief, [brief]);
      assert.deepEqual(storedBrief.request.brief, [brief]);
      assert.equal(storedBrief.result.notes, briefInput.notes);
      const storedLegacy = rows.rows.find((row) => row.handoff_id === legacy.handoff_id);
      assert.ok(storedLegacy);
      assert.equal(Object.hasOwn(storedLegacy.result, 'next_checks'), false);
      assert.equal(Object.hasOwn(storedLegacy.result, 'brief'), false);

      // Manual v1 reads project legacy, next-check and brief handoffs to the
      // original closed 14-key shape.
      const listResponse = await reader.inject({ method: 'GET', url: '/api/v1/handoffs' });
      assert.equal(listResponse.statusCode, 200, listResponse.body);
      const mixedBody = listResponse.json<unknown>();
      assert.ok(Value.Check(HandoffsReadV1, mixedBody));
      if (!Value.Check(HandoffsReadV1, mixedBody)) return;
      assert.equal(mixedBody.handoffs.length, 3);
      assert.deepEqual(mixedBody.handoffs.map((item) => item.handoff_id).sort(),
        [legacy.handoff_id, extended.handoff_id, briefHandoff.handoff_id].sort());
      for (const item of mixedBody.handoffs) {
        assert.equal(Object.keys(item).length, 14);
        assert.equal(Object.hasOwn(item, 'next_checks'), false);
        assert.equal(Object.hasOwn(item, 'brief'), false);
      }
      const getResponse = await receiver.inject({
        method: 'GET', url: `/api/v1/handoffs/${extended.handoff_id}`,
      });
      assert.equal(getResponse.statusCode, 200, getResponse.body);
      const manualGet = getResponse.json<unknown>();
      assert.ok(Value.Check(HandoffV1View, manualGet));
      if (!Value.Check(HandoffV1View, manualGet)) return;
      assert.equal(Object.keys(manualGet).length, 14);
      assert.equal(Object.hasOwn(manualGet, 'next_checks'), false);
      assert.equal(manualGet.acknowledged, false);
      const briefGetResponse = await receiver.inject({
        method: 'GET', url: `/api/v1/handoffs/${briefHandoff.handoff_id}`,
      });
      assert.equal(briefGetResponse.statusCode, 200, briefGetResponse.body);
      const manualBriefGet = briefGetResponse.json<unknown>();
      assert.ok(Value.Check(HandoffV1View, manualBriefGet));
      if (!Value.Check(HandoffV1View, manualBriefGet)) return;
      assert.equal(Object.keys(manualBriefGet).length, 14);
      assert.equal(Object.hasOwn(manualBriefGet, 'brief'), false);
      assert.equal(manualBriefGet.notes, briefInput.notes);

      // The complete P10 receiver readback still exposes the exact case check
      // and the exact per-case brief.
      const fullRead = await intervene.getHandoff(
        { labId: 'copperline', principalId: 'admin' }, extended.handoff_id);
      assert.ok(Value.Check(HandoffView, fullRead));
      assert.deepEqual(fullRead, extended);
      const fullBriefRead = await intervene.getHandoff(
        { labId: 'copperline', principalId: 'admin' }, briefHandoff.handoff_id);
      assert.ok(Value.Check(HandoffView, fullBriefRead));
      assert.deepEqual(fullBriefRead, briefHandoff);

      // Drive the existing browser manual reader unchanged against mixed
      // histories: legacy create, list read and acknowledgement all succeed
      // through the strict exact-key validators.
      const manualClientSource = readFileSync(
        new URL('../../../apps/web/manual-client.js', import.meta.url), 'utf8');
      const clientFor = (api: typeof analyst) => {
        const requested: string[] = [];
        const fetchStub = async (path: string, init?: Record<string, unknown>) => {
          requested.push(path);
          const reply = await api.inject({
            method: init?.method === 'POST' ? 'POST' : 'GET',
            url: path,
            headers: (init?.headers as Record<string, string> | undefined) ?? {},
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
        const client = createManualClient();
        assert.ok(client);
        return { client, requested };
      };

      const analystClient = clientFor(analyst);
      const createdByOldClient = await analystClient.client.createHandoff({
        receiver_principal_id: 'admin',
        notes: 'Old manual client handoff for the next analyst.',
      });
      if (createdByOldClient.kind !== 'done') {
        assert.fail(`manual client rejected its own legacy handoff: ${createdByOldClient.kind}`);
      }
      assert.equal(Object.keys(createdByOldClient.value).length, 14);
      assert.equal(Object.hasOwn(createdByOldClient.value, 'next_checks'), false);
      assert.equal(Object.hasOwn(createdByOldClient.value, 'brief'), false);
      assert.equal(createdByOldClient.value.receiver_principal_id, 'admin');
      assert.equal(analystClient.requested.includes('/api/v1/handoffs'), true);

      const receiverClient = clientFor(receiver);
      const listed = await receiverClient.client.handoffs();
      if (!listed.ok) assert.fail(`manual reader rejected the mixed handoff list: ${listed.kind}`);
      assert.equal(listed.value.handoffs.length, 4);
      assert.deepEqual(listed.value.handoffs.map((item) => item.handoff_id).sort(), [
        legacy.handoff_id, extended.handoff_id, briefHandoff.handoff_id,
        createdByOldClient.value.handoff_id,
      ].sort());
      for (const item of listed.value.handoffs) {
        assert.equal(Object.keys(item).length, 14);
        assert.equal(Object.hasOwn(item, 'next_checks'), false);
        assert.equal(Object.hasOwn(item, 'brief'), false);
      }

      const acknowledged = await receiverClient.client.acknowledgeHandoff(extended.handoff_id);
      if (acknowledged.kind !== 'done') {
        assert.fail(`manual client rejected the projected acknowledgement: ${acknowledged.kind}`);
      }
      assert.equal(acknowledged.value.acknowledged, true);
      assert.equal(acknowledged.value.acknowledgement?.acknowledged_by, 'admin');
      assert.equal(Object.keys(acknowledged.value).length, 14);
      assert.equal(Object.hasOwn(acknowledged.value, 'next_checks'), false);
      assert.equal(Object.hasOwn(acknowledged.value, 'brief'), false);
      const briefAck = await receiverClient.client.acknowledgeHandoff(briefHandoff.handoff_id);
      if (briefAck.kind !== 'done') {
        assert.fail(`manual client rejected the projected brief acknowledgement: ${briefAck.kind}`);
      }
      assert.equal(briefAck.value.acknowledged, true);
      assert.equal(Object.keys(briefAck.value).length, 14);
      assert.equal(Object.hasOwn(briefAck.value, 'brief'), false);
      assert.equal(Object.hasOwn(briefAck.value, 'next_checks'), false);

      const afterAck = await intervene.getHandoff(
        { labId: 'copperline', principalId: 'admin' }, extended.handoff_id);
      assert.equal(afterAck.acknowledged, true);
      assert.deepEqual(afterAck.next_checks, [check]);
      const afterBriefAck = await intervene.getHandoff(
        { labId: 'copperline', principalId: 'admin' }, briefHandoff.handoff_id);
      assert.equal(afterBriefAck.acknowledged, true);
      assert.deepEqual(afterBriefAck.brief, [brief]);
      const storedAfterAck = await pool.query<{ result: Record<string, unknown> }>(`
        SELECT result FROM p10_handoffs
        WHERE lab_id='copperline' AND handoff_id=$1`, [extended.handoff_id]);
      assert.deepEqual(storedAfterAck.rows[0]?.result.next_checks, [check]);
      const storedBriefAfterAck = await pool.query<{ result: Record<string, unknown> }>(`
        SELECT result FROM p10_handoffs
        WHERE lab_id='copperline' AND handoff_id=$1`, [briefHandoff.handoff_id]);
      assert.deepEqual(storedBriefAfterAck.rows[0]?.result.brief, [brief]);
      await assert.rejects(pool.query(`
        UPDATE p10_handoffs
        SET result = jsonb_set(result, '{next_checks,0,summary}', '"rewritten"')
        WHERE lab_id='copperline' AND handoff_id=$1`, [extended.handoff_id]), /immutable/);
      await assert.rejects(pool.query(`
        UPDATE p10_handoffs
        SET result = jsonb_set(result, '{brief,0,question}', '"rewritten"')
        WHERE lab_id='copperline' AND handoff_id=$1`, [briefHandoff.handoff_id]), /immutable/);
    } finally {
      await analyst.close();
      await receiver.close();
      await reader.close();
    }
  });
});
