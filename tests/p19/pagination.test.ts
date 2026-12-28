import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import type { Pool } from 'pg';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { P19SequencesRead } from '../../packages/contracts/p19.js';
import { type CaseSnapshot } from '../../packages/contracts/v1.js';
import { LabFrameworkCoverage } from '../../packages/p07/lab-coverage.js';

const LAB = 'copperline';
const TARGET_ONE = 'org-a:ap:PI-0001';
const REQUEST_ONE = 'tool-0000000000000000000000000000000000000001';

function assignmentRecord(opts: {
  nativeId?: string; assignmentRef?: string; owner?: string; access?: string;
  status?: string; org?: string; at?: string; revision?: number; workItemRef?: string;
} = {}) {
  const assignmentRef = opts.assignmentRef ?? 'asg-1';
  const revision = opts.revision ?? 1;
  const org = opts.org ?? 'org-a';
  const status = opts.status ?? 'accepted';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: `p04-assignment-${assignmentRef}` },
    native_id: opts.nativeId ?? `p04-assignment-${assignmentRef}-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-26T09:00:00.000Z',
    actor: 'imani-reed', actor_kind: 'human',
    record_kind: 'native_observation',
    operation: 'agent.assignment.recorded', result: status,
    facts: {
      site_id: 'p04', tool_name: 'p04.assignment', assignment_ref: assignmentRef,
      work_item_ref: opts.workItemRef ?? `p04-assignment-${assignmentRef}`,
      subject_ref: `assignment:${assignmentRef}`, operation_name: 'assign',
      owner_ref: opts.owner ?? 'agent-a', created_by_ref: 'imani-reed',
      actor_ref: 'imani-reed', owner_kind: 'non_human_worker', owner_role: 'billing_worker',
      owner_financial_access: opts.access ?? 'read_only',
      observed_outcome: status, revision: String(revision), org_scope: org,
      source_ref: `p04:assignment:${assignmentRef}:rev:${revision}`,
    },
  };
}

function decisionRecord(opts: {
  nativeId?: string; requestRef?: string; agent?: string; tool?: string; decision?: string;
  reason?: string; org?: string; at?: string; targetRef?: string; caseRef?: string;
} = {}) {
  const decision = opts.decision ?? 'allowed_by_grant';
  const org = opts.org ?? 'org-a';
  const targetRef = opts.targetRef === undefined ? TARGET_ONE : opts.targetRef;
  const nativeId = opts.nativeId ?? 'p08-decision-1';
  return {
    v: '1.0',
    subject: { org_id: org, source: 'ai-agent', native_invoice_id: opts.caseRef ?? 'case-1' },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: opts.at ?? '2026-12-26T09:10:00.000Z',
    actor: opts.agent ?? 'agent-a', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'agent.tool_decision.recorded', result: decision,
    facts: {
      site_id: 'p08', tool_name: opts.tool ?? 'bill.hold',
      request_ref: opts.requestRef ?? REQUEST_ONE,
      agent_ref: opts.agent ?? 'agent-a', decision,
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(targetRef ? { target_ref: targetRef } : {}),
      case_ref: opts.caseRef ?? 'case-1', org_scope: org,
      source_ref: `p08:tool_call:turn-1:${nativeId}`,
    },
  };
}

function erpEffectRecord(opts: {
  nativeId?: string; invoiceRef?: string; onHold?: boolean; at?: string;
  revision?: number; org?: string;
} = {}) {
  const revision = opts.revision ?? 1;
  const org = opts.org ?? 'org-a';
  const invoiceRef = opts.invoiceRef ?? 'PI-0001';
  const onHold = opts.onHold ?? true;
  return {
    v: '1.0',
    subject: { org_id: org, source: 'erp', native_invoice_id: invoiceRef },
    native_id: opts.nativeId ?? `erp-invoice-${invoiceRef}-r${revision}`,
    source_revision: revision,
    occurred_at: opts.at ?? '2026-12-26T09:12:00.000Z',
    actor: 'erpnext-user-fixture-finance', actor_kind: 'service',
    record_kind: 'native_observation',
    operation: 'erp.purchase_invoice.revision_recorded', result: 'recorded',
    facts: {
      site_id: org, invoice_ref: invoiceRef, invoice_revision: String(revision),
      workflow_state: onHold ? 'Approved Hold' : 'Approved',
      on_hold: onHold ? 'true' : 'false', docstatus: '1',
      status: onHold ? 'Unpaid' : 'Paid', amount_minor: '32100', currency: 'USD',
      org_scope: org,
      source_ref: `erp-${org}:purchase_invoice:${invoiceRef}:modified:${revision}`,
    },
  };
}

async function addScopes(pool: Pool, extra: Array<[string, string]> = []): Promise<void> {
  const rows: Array<[string, string, string, string]> = [
    [LAB, 'stub', 'org-a', 'ai-agent'],
    [LAB, 'stub', 'org-a', 'erp'],
    [LAB, 'stub', 'org-b', 'erp'],
    ...extra.map(([org, source]) => [LAB, 'stub', org, source] as [string, string, string, string]),
  ];
  await pool.query(
    `INSERT INTO connector_scopes VALUES ${rows.map((_, index) => `($${index * 4 + 1},$${index * 4 + 2},$${index * 4 + 3},$${index * 4 + 4})`).join(',')}`,
    rows.flat(),
  );
}

test('P19 joined: sequences paginate past 100 with explicit truncation and case lookup before limits', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool, [['org-b', 'ai-agent']]);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      const effects: Array<Record<string, unknown>> = [];
      for (let n = 0; n < 105; n += 1) {
        await store.ingest(connector, assignmentRecord({
          assignmentRef: `asg-page-${n}`, owner: `agent-page-${n}`,
          nativeId: `p04-assignment-asg-page-${n}-r1`,
          workItemRef: `p04-assignment-asg-page-${n}`,
        }));
        await store.ingest(connector, decisionRecord({
          nativeId: `p08-decision-page-${n}`,
          requestRef: `tool-${String(n).padStart(40, '0')}`,
          agent: `agent-page-${n}`, targetRef: `org-a:ap:PI-${n}`, caseRef: `case-page-${n}`,
        }));
        effects.push(erpEffectRecord({
          nativeId: `erp-invoice-PI-${n}-r1`, invoiceRef: `PI-${n}`,
        }));
      }
      for (let b = 0; b < 2; b += 1) {
        await store.ingest(connector, assignmentRecord({
          org: 'org-b', assignmentRef: `asg-page-b${b}`, owner: `agent-page-b${b}`,
          nativeId: `p04-assignment-asg-page-b${b}-r1`,
          workItemRef: `p04-assignment-asg-page-b${b}`,
        }));
        await store.ingest(connector, decisionRecord({
          org: 'org-b', nativeId: `p08-decision-page-b${b}`,
          requestRef: `tool-${String(200 + b).padStart(40, '0')}`,
          agent: `agent-page-b${b}`, targetRef: `org-b:ap:PIB-${b}`, caseRef: `case-page-b${b}`,
        }));
        effects.push(erpEffectRecord({
          org: 'org-b', nativeId: `erp-invoice-PIB-${b}-r1`, invoiceRef: `PIB-${b}`,
        }));
      }
      await readJson(api, {
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      });
      for (const effect of effects) await store.ingest(connector, effect);
      const secondSync = await readJson<{ evaluated_sequences: number; created_revisions: number }>(api, {
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      });
      assert.equal(secondSync.evaluated_sequences, 107);
      assert.equal(secondSync.created_revisions, 107);

      // Global read truncates at 100 sequences and 200 history rows explicitly.
      const first = await readJson<P19SequencesRead>(reader, {
        method: 'GET', url: '/api/v1/p19/sequences?limit=100',
      });
      assert.equal(Value.Check(P19SequencesRead, first), true);
      assert.deepEqual(first.page.case_id, null);
      assert.equal(first.page.limit, 100);
      assert.equal(first.page.returned, 100);
      assert.equal(first.page.total, 107);
      assert.equal(first.page.truncated, true);
      assert.equal(typeof first.page.next_cursor, 'string');
      assert.equal(first.counts.sequences, 107);
      assert.equal(first.sequences.length, 100);
      assert.equal(first.history_page.returned, 200);
      assert.equal(first.history_page.total, 214);
      assert.equal(first.history_page.truncated, true);

      const all: P19SequencesRead['sequences'] = [...first.sequences];
      let cursor = first.page.next_cursor;
      let pages = 1;
      while (cursor) {
        const next = await readJson<P19SequencesRead>(reader, {
          method: 'GET', url: `/api/v1/p19/sequences?limit=100&cursor=${encodeURIComponent(cursor)}`,
        });
        pages += 1;
        assert.equal(next.page.limit, 100);
        assert.equal(next.page.total, 107);
        assert.equal(next.page.returned, next.sequences.length);
        all.push(...next.sequences);
        cursor = next.page.next_cursor;
        if (!cursor) assert.equal(next.page.truncated, false);
      }
      assert.equal(pages, 2);
      assert.equal(all.length, 107);
      assert.equal(new Set(all.map((entry) => entry.sequence_id)).size, 107);
      assert.equal(all.filter((entry) => entry.org_id === 'org-b').length, 2);

      // A sequence beyond the first global page is found by case lookup before
      // the page limit is applied.
      const beyond = all.slice(100).find((entry) => entry.org_id === 'org-a')!;
      assert.ok(beyond);
      assert.equal(first.sequences.some((entry) => entry.sequence_id === beyond.sequence_id), false);
      const opened = await readJson<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: {
          v: '1.0', request_id: 'joined-page-case',
          evidence_ref: beyond.evidence_refs[0]!,
        },
      }, 201);
      const scoped = await readJson<P19SequencesRead>(reader, {
        method: 'GET', url: `/api/v1/p19/sequences?case_id=${opened.case_id}&limit=1`,
      });
      assert.equal(Value.Check(P19SequencesRead, scoped), true);
      assert.equal(scoped.page.case_id, opened.case_id);
      assert.equal(scoped.page.limit, 1);
      assert.equal(scoped.page.returned, 1);
      assert.equal(scoped.page.total, 1);
      assert.equal(scoped.page.truncated, false);
      assert.equal(scoped.page.next_cursor, null);
      assert.equal(scoped.counts.sequences, 1);
      assert.equal(scoped.sequences[0]!.sequence_id, beyond.sequence_id);
      assert.equal(scoped.sequences[0]!.reported, true);
      assert.equal(scoped.sequences[0]!.linked_case_ids.includes(opened.case_id), true);
      assert.equal(scoped.history.length, 2);
      assert.equal(scoped.history.every((entry) => entry.sequence_id === beyond.sequence_id), true);
      assert.equal(scoped.history_page.total, 2);
      assert.equal(scoped.history_page.truncated, false);

      // Cross-org: an org-b case lookup returns only the org-b sequence.
      const orgB = all.find((entry) => entry.org_id === 'org-b')!;
      const orgBCase = await readJson<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'joined-page-orgb', evidence_ref: orgB.evidence_refs[0]! },
      }, 201);
      const orgBScoped = await readJson<P19SequencesRead>(reader, {
        method: 'GET', url: `/api/v1/p19/sequences?case_id=${orgBCase.case_id}`,
      });
      assert.equal(orgBScoped.page.total, 1);
      assert.equal(orgBScoped.sequences.length, 1);
      assert.equal(orgBScoped.sequences[0]!.sequence_id, orgB.sequence_id);
      assert.equal(orgBScoped.sequences[0]!.org_id, 'org-b');
      assert.equal(orgBScoped.sequences.some((entry) => entry.org_id === 'org-a'), false);

      // Invalid limits, cursors, unknown query fields and unknown cases fail closed.
      for (const [url, status, error] of [
        ['/api/v1/p19/sequences?limit=0', 422, 'invalid_contract'],
        ['/api/v1/p19/sequences?limit=101', 422, 'invalid_contract'],
        ['/api/v1/p19/sequences?cursor=bad%20cursor', 422, 'invalid_contract'],
        ['/api/v1/p19/sequences?cursor=abc', 422, 'invalid_cursor'],
        ['/api/v1/p19/sequences?unknown=1', 422, 'invalid_contract'],
        ['/api/v1/p19/sequences?case_id=missing-case', 404, 'case_not_found'],
      ] as const) {
        const response = await reader.inject({ method: 'GET', url });
        assert.equal(response.statusCode, status, url);
        assert.deepEqual(response.json(), { error }, url);
      }
    } finally {
      await api.close();
      await reader.close();
    }
  });
});
