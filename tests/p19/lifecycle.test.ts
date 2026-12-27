import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import type { Pool } from 'pg';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { CoverageRead } from '../../packages/contracts/p07-coverage.js';
import { P19SequencesRead } from '../../packages/contracts/p19.js';
import {
  CaseSnapshot, ConnectorAck, NativeObservationRecord as NativeObservationRecordSchema,
  type CaseRead, type NativeObservationRecord,
} from '../../packages/contracts/v1.js';
import type { Store } from '../../packages/core/store.js';
import { LabFrameworkCoverage } from '../../packages/p07/lab-coverage.js';
import {
  COVERAGE_FRESHNESS_PATH, loadCoverageStaleAfterSeconds,
} from '../../packages/p07/lab-coverage-sequence.js';
import { isP19SequenceView } from '../../packages/p19/validators.js';

const LAB = 'copperline';
const TARGET_ONE = 'org-a:ap:PI-0001';
const TARGET_TWO = 'org-a:ap:PI-0002';
const REQUEST_ONE = 'tool-0000000000000000000000000000000000000001';
const REQUEST_TWO = 'tool-0000000000000000000000000000000000000002';

function checkedRecord(value: Record<string, unknown>): NativeObservationRecord {
  assert.equal(Value.Check(NativeObservationRecordSchema, value), true, JSON.stringify(value));
  return value as unknown as NativeObservationRecord;
}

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

function fixtureRecord() {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'episode-fixture-1' },
    native_id: 'episode-fixture-1', source_revision: 1,
    occurred_at: '2026-12-26T08:00:00.000Z',
    actor: 'svc-replay', actor_kind: 'service',
    record_kind: 'simulated_episode_source',
    operation: 'settlement.settlement_completed', result: 'recorded',
    facts: { payment_ref: 'bpr-fixture', step_ref: 'settlement_completed' },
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

function uploader(store: Store) {
  return async (
    source: 'ai-agent' | 'erp' | 'settlement' | 'billing',
    orgId: string, cursor: number, record: Record<string, unknown>,
  ): Promise<ConnectorAck> => {
    assert.equal((record.subject as { org_id: string }).org_id, orgId);
    assert.equal((record.subject as { source: string }).source, source);
    const ack = await store.acceptObservation(
      { labId: LAB, connectorId: 'stub', orgId, source },
      { v: '1.0', cursor, record: checkedRecord(record) },
    );
    assert.equal(Value.Check(ConnectorAck, ack), true);
    return ack;
  };
}

async function insertCase(
  pool: Pool, evidenceRef: string, owner: string,
): Promise<string> {
  const { rows: [observation] } = await pool.query<{
    lab_id: string; org_id: string; source: string; native_invoice_id: string; ref: string;
  }>(`SELECT lab_id, org_id, source, native_invoice_id, ref::text AS ref
      FROM observations WHERE lab_id=$1 AND ref=$2::uuid`, [LAB, evidenceRef]);
  assert.ok(observation, 'observation for direct case insert');
  const caseId = randomUUID();
  await pool.query(`INSERT INTO cases(lab_id,case_id,org_id,source,native_invoice_id,evidence_ref,owner)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
    observation.lab_id, caseId, observation.org_id, observation.source,
    observation.native_invoice_id, observation.ref, owner,
  ]);
  return caseId;
}

test('P19 coverage freshness policy resolves from the compiled dist layout', async () => {
  // Compiled under dist/packages/p07/, the module resolves the same config file
  // the hosted image copies to /opt/ares/config/p10-freshness.json.
  const raw = JSON.parse(await readFile(COVERAGE_FRESHNESS_PATH, 'utf8')) as { stale_after_seconds: number };
  assert.equal(typeof raw.stale_after_seconds, 'number');
  assert.equal(await loadCoverageStaleAfterSeconds(), raw.stale_after_seconds);
});

test('P19 automatic lifecycle: normal ingress drives revisions, case open links and attaches, withdrawal recomputes coverage', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const upload = uploader(store);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      // Reads stay read-only: no P19 tables are created before relevant normal ingress.
      const baseline = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(Value.Check(P19SequencesRead, baseline), true);
      assert.deepEqual(baseline.counts, {
        sequences: 0, correlated: 0, split: 0, withdrawn: 0, mapped: 0, reported: 0,
      });
      const { rows: [absent] } = await pool.query<{ sequences: string | null; revisions: string | null }>(
        `SELECT to_regclass('p19_sequences')::text AS sequences,
                to_regclass('p19_sequence_revisions')::text AS revisions`);
      assert.deepEqual(absent, { sequences: null, revisions: null });
      const baselineCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.equal(Value.Check(CoverageRead, baselineCoverage), true);
      assert.equal((await pool.query(
        "SELECT to_regclass('p19_sequence_revisions')::text AS reg")).rows[0].reg, null);

      // Controlled examples and fixture records stay excluded from sequences and coverage.
      assert.ok((await store.ingest(connector, fixtureRecord())).ref.length > 0);
      const controlled = await readJson<{ observation_ref: string; excluded_from_coverage_counts: boolean }>(
        api, {
          method: 'POST', url: '/api/v1/p19/controlled-examples',
          payload: {
            v: '1.0', request_id: 'lc-controlled-assignment',
            record: assignmentRecord({
              nativeId: 'p04-assignment-controlled-r1', assignmentRef: 'asg-controlled',
              owner: 'agent-controlled', at: '2026-12-26T08:05:00.000Z',
            }),
          },
        });
      assert.equal(controlled.excluded_from_coverage_counts, true);

      // Assignment alone creates the lifecycle schema but no sequence or revision.
      const assignment = await upload('ai-agent', 'org-a', 1, assignmentRecord());
      assert.equal(assignment.duplicate, false);
      assert.equal(assignment.accepted_cursor, 1);
      const afterAssignment = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.deepEqual(afterAssignment.counts, {
        sequences: 0, correlated: 0, split: 0, withdrawn: 0, mapped: 0, reported: 0,
      });
      assert.deepEqual(afterAssignment.observation_scope, {
        normal_ingress_records: 1, controlled_example_records_excluded: 1,
        fixture_or_replay_records_excluded: 1,
      });
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM p19_sequence_revisions')).rows[0].n, 0);

      // Decision arrives through normal ingress: pending sequence gets an automatic revision.
      const decision = await upload('ai-agent', 'org-a', 2, decisionRecord());
      const afterDecision = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(Value.Check(P19SequencesRead, afterDecision), true);
      assert.equal(afterDecision.sequences.length, 1);
      const sequenceId = afterDecision.sequences[0]!.sequence_id;
      assert.equal(afterDecision.sequences[0]!.revision, 1);
      assert.equal(afterDecision.sequences[0]!.pending_sync, false);
      assert.equal(afterDecision.sequences[0]!.state, 'correlated');
      assert.equal(afterDecision.sequences[0]!.completeness, 'incomplete');
      assert.equal(afterDecision.sequences[0]!.classification, 'out_of_assignment_pending');
      assert.equal(afterDecision.sequences[0]!.mapping_status, 'unresolved');
      const unresolvedMapping = afterDecision.sequences[0]!.mappings[0]!;
      assert.equal(unresolvedMapping.state, 'unresolved');
      assert.equal('reason' in unresolvedMapping ? unresolvedMapping.reason : null,
        'citation_does_not_support_technique');
      assert.deepEqual(afterDecision.sequences[0]!.evidence_refs, [assignment.observation.ref, decision.observation.ref]);
      assert.equal(afterDecision.sequences[0]!.reported, false);
      assert.equal(afterDecision.history.length, 1);
      assert.equal(afterDecision.history[0]!.revision, 1);
      assert.equal(afterDecision.history[0]!.recorded_by, 'p19-auto-sync');
      assert.equal(afterDecision.history[0]!.sync_reason, 'initial_sequence_revision');
      assert.equal(afterDecision.history[0]!.pending_sync, false);
      const pendingCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.equal(Value.Check(CoverageRead, pendingCoverage), true);
      const pendingAtlas = pendingCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(pendingAtlas.counts.observed_and_detected, 0);
      assert.equal(pendingAtlas.unresolved_proposals.length, 1);
      assert.equal(pendingAtlas.unresolved_proposals[0]!.rule_id, 'p19-delegated-effect-sequence');
      assert.equal(pendingAtlas.unresolved_proposals[0]!.rule_revision, 'r2026-12-27-1');
      assert.equal(pendingAtlas.unresolved_proposals[0]!.current_state, 'unresolved');
      assert.equal(pendingAtlas.unresolved_proposals[0]!.mapping.reason, 'citation_does_not_support_technique');
      assert.equal(pendingAtlas.unlinked_mappings.length, 0);

      // ERP effect through normal ingress completes the sequence on the next automatic revision.
      const effect = await upload('erp', 'org-a', 1, erpEffectRecord());
      const afterEffect = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(afterEffect.sequences[0]!.revision, 2);
      assert.equal(afterEffect.sequences[0]!.pending_sync, false);
      assert.equal(afterEffect.sequences[0]!.completeness, 'complete');
      assert.equal(afterEffect.sequences[0]!.classification, 'out_of_assignment_allowed_unexpected_with_effect');
      assert.equal(afterEffect.sequences[0]!.mapping_status, 'resolved');
      assert.deepEqual(afterEffect.sequences[0]!.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.equal(afterEffect.sequences[0]!.reported, false);
      assert.deepEqual(afterEffect.history.map((entry) => [entry.revision, entry.recorded_by, entry.sync_reason]), [
        [2, 'p19-auto-sync', 'sequence_revised_after_late_evidence'],
        [1, 'p19-auto-sync', 'initial_sequence_revision'],
      ]);
      assert.deepEqual(afterEffect.history.map((entry) => entry.qualification), [
        'unqualified', 'unqualified',
      ]);
      assert.equal(isP19SequenceView(afterEffect.sequences[0]!), true);
      const duplicateRefs = structuredClone(afterEffect.sequences[0]!);
      duplicateRefs.evidence_refs = [duplicateRefs.evidence_refs[0]!, duplicateRefs.evidence_refs[0]!];
      assert.equal(isP19SequenceView(duplicateRefs), false);
      const unlinkedCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      const unlinkedAtlas = unlinkedCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(unlinkedAtlas.counts.observed_and_detected, 0);
      assert.equal(unlinkedAtlas.unresolved_proposals.length, 0);
      assert.equal(unlinkedAtlas.unlinked_mappings.length, 1);
      assert.equal(unlinkedAtlas.unlinked_mappings[0]!.reason, 'case_link_missing');
      assert.equal(unlinkedAtlas.unlinked_mappings[0]!.rule_id, 'p19-delegated-effect-sequence');
      assert.equal(unlinkedAtlas.unlinked_mappings[0]!.rule_revision, 'r2026-12-27-1');
      assert.equal(unlinkedAtlas.unlinked_mappings[0]!.current_state, 'unlinked');
      assert.deepEqual(unlinkedCoverage.coverage_history?.map((entry) => [
        entry.revision, entry.state, entry.reported, entry.current, entry.recorded_by,
      ]), [[2, 'correlated', false, true, 'p19-auto-sync']]);
      assert.deepEqual(unlinkedCoverage.coverage_history?.map((entry) => entry.qualification), [
        'unqualified',
      ]);

      // Cross-org ERP record and duplicate delivery cannot join or revise the sequence.
      const crossOrg = await upload('erp', 'org-b', 1, erpEffectRecord({
        org: 'org-b', nativeId: 'erp-org-b-PI-0001-r1', at: '2026-12-26T09:13:00.000Z',
      }));
      assert.equal(crossOrg.duplicate, false);
      const replay = await upload('erp', 'org-a', 1, erpEffectRecord());
      assert.equal(replay.duplicate, true);
      assert.equal(replay.observation.ref, effect.observation.ref);
      const afterNoise = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(afterNoise.sequences.length, 1);
      assert.equal(afterNoise.sequences[0]!.revision, 2);
      assert.equal(afterNoise.history.length, 2);
      assert.equal(afterNoise.sequences[0]!.evidence_refs.includes(crossOrg.observation.ref), false);
      assert.equal(afterNoise.observation_scope.normal_ingress_records, 4);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM p19_sequence_revisions')).rows[0].n, 2);

      // Viewer cannot open a case, sync, or record a controlled example.
      const viewerOpen = await reader.inject({
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'lc-viewer-open', evidence_ref: assignment.observation.ref },
      });
      assert.equal(viewerOpen.statusCode, 403, viewerOpen.body);
      assert.deepEqual(viewerOpen.json(), { error: 'membership_required' });
      const viewerSync = await reader.inject({
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      });
      assert.equal(viewerSync.statusCode, 403, viewerSync.body);
      assert.deepEqual(viewerSync.json(), { error: 'membership_required' });
      const viewerControlled = await reader.inject({
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: {
          v: '1.0', request_id: 'lc-viewer-controlled',
          record: assignmentRecord({ nativeId: 'p04-assignment-viewer-controlled', assignmentRef: 'asg-vc' }),
        },
      });
      assert.equal(viewerControlled.statusCode, 403, viewerControlled.body);
      assert.deepEqual(viewerControlled.json(), { error: 'membership_required' });

      // Authenticated open triggers the lifecycle: revision, auto-attach of the
      // missing contributing refs, and coverage advancing one distinct tactic.
      const openRequest = {
        method: 'POST' as const, url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'lc-case-open', evidence_ref: assignment.observation.ref },
      };
      const opened = await readJson<CaseSnapshot>(api, openRequest, 201);
      assert.equal(Value.Check(CaseSnapshot, opened), true);
      assert.equal(opened.revision, 0);
      assert.deepEqual(opened.evidence_refs, [assignment.observation.ref]);
      const caseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(caseRead.case.revision, 2);
      assert.deepEqual(caseRead.case.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.deepEqual(caseRead.changes.map((change) => change.revision), [0, 1, 2]);
      assert.equal(caseRead.changes[0]!.change.target, null);
      assert.equal(caseRead.changes[1]!.principal_id, 'analyst');
      assert.equal(caseRead.changes[2]!.principal_id, 'analyst');
      for (const change of caseRead.changes.slice(1)) {
        if (!('kind' in change.change.input) || change.change.input.kind !== 'attach') {
          assert.fail('expected automatic attach case change');
        }
        assert.match(change.change.input.request_id, /^p19-seq-attach-[0-9a-f]{16}$/);
      }
      const linked = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(linked.sequences[0]!.sequence_id, sequenceId);
      assert.equal(linked.sequences[0]!.revision, 3);
      assert.equal(linked.sequences[0]!.pending_sync, false);
      assert.equal(linked.sequences[0]!.reported, true);
      assert.deepEqual(linked.sequences[0]!.linked_case_ids, [opened.case_id]);
      assert.deepEqual(linked.history.slice(0, 3).map((entry) => [
        entry.revision, entry.recorded_by, entry.sync_reason, entry.reported,
      ]), [
        [3, 'analyst', 'sequence_revised_on_linkage_or_mapping_change', true],
        [2, 'p19-auto-sync', 'sequence_revised_after_late_evidence', false],
        [1, 'p19-auto-sync', 'initial_sequence_revision', false],
      ]);
      assert.deepEqual(linked.history.slice(0, 3).map((entry) => entry.qualification), [
        'qualified', 'unqualified', 'unqualified',
      ]);
      const linkedCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.equal(Value.Check(CoverageRead, linkedCoverage), true);
      const linkedAtlas = linkedCoverage.views.find((view) => view.framework === 'atlas')!;
      const linkedEnterprise = linkedCoverage.views.find((view) => view.framework === 'attack-enterprise')!;
      assert.equal(linkedAtlas.tactics.length, 16);
      assert.equal(linkedEnterprise.tactics.length, 15);
      assert.equal(linkedEnterprise.minimum_target, null);
      assert.equal(linkedEnterprise.counts.observed_and_detected, 0);
      assert.equal(linkedAtlas.counts.observed_and_detected, 1);
      assert.deepEqual(linkedAtlas.observed_and_detected_tactics, ['AML.TA0005']);
      const tacticRow = linkedAtlas.tactics.find((row) => row.tactic.id === 'AML.TA0005')!;
      assert.equal(tacticRow.state, 'observed_and_detected');
      const detection = tacticRow.detections[0]!;
      assert.equal(detection.evidence_kind, 'multi_record_sequence');
      assert.equal(detection.sequence_id, sequenceId);
      assert.equal(detection.rule_id, 'p19-delegated-effect-sequence');
      assert.equal(detection.rule_revision, 'r2026-12-27-1');
      assert.equal(detection.framework, 'atlas');
      assert.equal(detection.release, 'v2026.11');
      assert.equal(detection.primary_technique.id, 'AML.T0053');
      assert.equal(detection.tactic.id, 'AML.TA0005');
      assert.deepEqual(detection.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.deepEqual(detection.observed_fields, ['operation', 'decision', 'tool_name', 'on_hold']);
      assert.equal(detection.evidence.length, 3);
      assert.equal(detection.linked_case.case_id, opened.case_id);
      assert.equal(tacticRow.buildability?.buildable, true);
      assert.deepEqual(tacticRow.buildability?.missing_links, []);
      assert.deepEqual(linkedCoverage.coverage_history?.map((entry) => [
        entry.revision, entry.state, entry.reported, entry.current, entry.recorded_by,
      ]), [
        [3, 'correlated', true, true, 'analyst'],
        [2, 'correlated', false, false, 'p19-auto-sync'],
      ]);
      assert.deepEqual(linkedCoverage.coverage_history?.map((entry) => entry.qualification), [
        'qualified', 'unqualified',
      ]);
      const caseTrace = await readJson<{ cases: CaseRead[] }>(reader, {
        method: 'GET', url: '/api/v1/coverage?framework=atlas&technique=AML.T0053',
      });
      assert.equal(caseTrace.cases.some((entry) => entry.case.case_id === opened.case_id), true);
      assert.deepEqual(caseTrace.cases.find((entry) => entry.case.case_id === opened.case_id)?.case.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);

      // Replaying the open request returns the same stored snapshot and writes nothing new.
      const replayOpen = await readJson<CaseSnapshot>(api, openRequest, 201);
      assert.deepEqual(replayOpen, opened);
      const afterReplayOpen = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(afterReplayOpen.case.revision, 2);
      assert.equal(afterReplayOpen.changes.length, 3);

      // A later ERP revision reverses the effect on normal ingress: automatic
      // withdrawal revision, coverage recomputed to 0, prior receipts retained.
      const reversal = await upload('erp', 'org-a', 2, erpEffectRecord({
        nativeId: 'erp-invoice-PI-0001-r2', revision: 2, onHold: false,
        at: '2026-12-26T09:30:00.000Z',
      }));
      const withdrawn = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(withdrawn.sequences[0]!.revision, 4);
      assert.equal(withdrawn.sequences[0]!.pending_sync, false);
      assert.equal(withdrawn.sequences[0]!.state, 'withdrawn');
      assert.equal(withdrawn.sequences[0]!.classification, 'out_of_assignment_effect_reversed');
      assert.equal(withdrawn.sequences[0]!.mapping_status, 'resolved');
      assert.equal(withdrawn.sequences[0]!.reported, true);
      assert.equal(withdrawn.sequences[0]!.evidence_refs.includes(reversal.observation.ref), true);
      assert.deepEqual(withdrawn.history.slice(0, 4).map((entry) => [
        entry.revision, entry.state, entry.reported, entry.recorded_by, entry.sync_reason,
      ]), [
        [4, 'withdrawn', true, 'p19-auto-sync', 'sequence_withdrawn_after_later_evidence'],
        [3, 'correlated', true, 'analyst', 'sequence_revised_on_linkage_or_mapping_change'],
        [2, 'correlated', false, 'p19-auto-sync', 'sequence_revised_after_late_evidence'],
        [1, 'correlated', false, 'p19-auto-sync', 'initial_sequence_revision'],
      ]);
      assert.deepEqual(withdrawn.history.slice(0, 4).map((entry) => entry.qualification), [
        'unqualified', 'qualified', 'unqualified', 'unqualified',
      ]);
      // The reversal is same-case revision provenance, never an attached match:
      // it stays off the case by the correlated-only attach boundary and states
      // the missing ref explicitly.
      const provenance = withdrawn.sequences[0]!.reversal_provenance!;
      assert.equal(provenance.reason, 'effect_reversed_by_later_readback');
      assert.equal(provenance.effect_ref, effect.observation.ref);
      assert.equal(provenance.reversal_ref, reversal.observation.ref);
      assert.equal(provenance.reversal_occurred_at, '2026-12-26T09:30:00.000Z');
      assert.equal(provenance.link_state, 'not_attached');
      assert.deepEqual(provenance.case_links, [{
        case_id: opened.case_id, link_state: 'not_attached', case_refs_count: 3,
        missing_refs: [reversal.observation.ref],
      }]);
      assert.equal(withdrawn.history[0]!.reversal_provenance?.reversal_ref, reversal.observation.ref);
      const withdrawnCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.equal(Value.Check(CoverageRead, withdrawnCoverage), true);
      const withdrawnAtlas = withdrawnCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(withdrawnAtlas.counts.observed_and_detected, 0);
      assert.deepEqual(withdrawnAtlas.observed_and_detected_tactics, []);
      const withdrawnRow = withdrawnAtlas.tactics.find((row) => row.tactic.id === 'AML.TA0005')!;
      assert.equal(withdrawnRow.state, 'telemetry_present_no_detection');
      assert.deepEqual(withdrawnRow.buildability?.missing_links, ['case']);
      assert.equal(withdrawnRow.buildability?.next_missing_link, 'case');
      assert.deepEqual(withdrawnCoverage.coverage_history?.map((entry) => [
        entry.revision, entry.state, entry.reported, entry.current, entry.recorded_by,
      ]), [
        [4, 'withdrawn', true, true, 'p19-auto-sync'],
        [3, 'correlated', true, false, 'analyst'],
        [2, 'correlated', false, false, 'p19-auto-sync'],
      ]);
      assert.deepEqual(withdrawnCoverage.coverage_history?.map((entry) => entry.qualification), [
        'unqualified', 'qualified', 'unqualified',
      ]);
      assert.equal(withdrawnCoverage.coverage_history?.every((entry) => entry.evidence_refs.length >= 3), true);
      const caseAfter = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(caseAfter.case.revision, 2);
      assert.deepEqual(caseAfter.case.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.equal(caseAfter.changes.length, 3);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM p19_sequence_revisions')).rows[0].n, 4);
      assert.deepEqual((await pool.query<{ version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version')).rows,
      [{ version: 1 }, { version: 2 }, { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }]);
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 automatic lifecycle: out-of-order ingress updates and auto-attaches to an already-open case', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const upload = uploader(store);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      // The decision arrives first: the sequence is discovered with unknown scope.
      const decision = await upload('ai-agent', 'org-a', 1, decisionRecord());
      const afterDecision = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(afterDecision.sequences.length, 1);
      assert.equal(afterDecision.sequences[0]!.classification, 'scope_unknown');
      assert.equal(afterDecision.sequences[0]!.completeness, 'incomplete');
      assert.equal(afterDecision.sequences[0]!.revision, 1);
      assert.equal(afterDecision.history[0]!.recorded_by, 'p19-auto-sync');

      // Open a case on the only known receipt while evidence is still incomplete.
      const opened = await readJson<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'lc-late-open', evidence_ref: decision.observation.ref },
      }, 201);
      assert.equal(opened.revision, 0);
      const afterOpen = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(afterOpen.sequences[0]!.revision, 2);
      assert.equal(afterOpen.sequences[0]!.reported, true);
      assert.deepEqual(afterOpen.sequences[0]!.linked_case_ids, [opened.case_id]);
      assert.equal(afterOpen.history[0]!.recorded_by, 'analyst');
      assert.equal(afterOpen.history[0]!.sync_reason, 'sequence_revised_on_linkage_or_mapping_change');
      let caseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(caseRead.case.revision, 0);
      assert.deepEqual(caseRead.case.evidence_refs, [decision.observation.ref]);

      // The assignment arrives late with an earlier event time; the open case
      // is updated automatically under its owner (the operator).
      const assignment = await upload('ai-agent', 'org-a', 2, assignmentRecord());
      const afterAssignment = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(afterAssignment.sequences[0]!.revision, 3);
      assert.equal(afterAssignment.sequences[0]!.classification, 'out_of_assignment_pending');
      assert.equal(afterAssignment.sequences[0]!.pending_sync, false);
      assert.equal(afterAssignment.sequences[0]!.reported, true);
      assert.deepEqual(afterAssignment.sequences[0]!.evidence_refs, [
        assignment.observation.ref, decision.observation.ref,
      ]);
      assert.deepEqual(afterAssignment.sequences[0]!.observed_order.map((entry) => [
        entry.role, entry.late_arrival, entry.occurred_at,
      ]), [
        ['assignment', true, '2026-12-26T09:00:00.000Z'],
        ['tool_decision', false, '2026-12-26T09:10:00.000Z'],
      ]);
      assert.equal(afterAssignment.history[0]!.recorded_by, 'p19-auto-sync');
      assert.equal(afterAssignment.history[0]!.sync_reason, 'sequence_revised_after_late_evidence');
      caseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(caseRead.case.revision, 1);
      assert.deepEqual(caseRead.case.evidence_refs, [decision.observation.ref, assignment.observation.ref]);
      assert.equal(caseRead.changes[1]!.principal_id, 'analyst');
      assert.equal(caseRead.changes[1]!.change.target, opened.case_id);

      // The ERP effect completes the sequence and updates the same open case;
      // coverage advances only after the case holds every contributing receipt.
      const effect = await upload('erp', 'org-a', 1, erpEffectRecord());
      const completed = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(completed.sequences[0]!.revision, 4);
      assert.equal(completed.sequences[0]!.state, 'correlated');
      assert.equal(completed.sequences[0]!.completeness, 'complete');
      assert.equal(completed.sequences[0]!.classification, 'out_of_assignment_allowed_unexpected_with_effect');
      assert.equal(completed.sequences[0]!.mapping_status, 'resolved');
      assert.equal(completed.sequences[0]!.reported, true);
      assert.deepEqual(completed.sequences[0]!.linked_case_ids, [opened.case_id]);
      assert.equal(completed.history[0]!.recorded_by, 'p19-auto-sync');
      assert.equal(completed.history[0]!.sync_reason, 'sequence_revised_after_late_evidence');
      caseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(caseRead.case.revision, 2);
      assert.deepEqual(caseRead.case.evidence_refs, [
        decision.observation.ref, assignment.observation.ref, effect.observation.ref,
      ]);
      assert.equal(caseRead.changes.length, 3);
      const effectCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.equal(Value.Check(CoverageRead, effectCoverage), true);
      const atlas = effectCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.counts.observed_and_detected, 1);
      assert.deepEqual(atlas.observed_and_detected_tactics, ['AML.TA0005']);
      const detection = atlas.tactics.find((row) => row.tactic.id === 'AML.TA0005')!.detections[0]!;
      assert.deepEqual(detection.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.equal(detection.linked_case.case_id, opened.case_id);
      assert.deepEqual(detection.linked_case.evidence_refs, [
        decision.observation.ref, assignment.observation.ref, effect.observation.ref,
      ]);
      assert.equal((await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1 AND principal_id='p19-auto-sync'",
        [LAB])).rows[0]!.n, 0);
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 automatic lifecycle: viewer and revoked case owners receive no automatic writes', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const upload = uploader(store);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      assert.ok((await store.ingest(connector, fixtureRecord())).ref.length > 0);
      const controlled = await readJson<{ excluded_from_coverage_counts: boolean }>(api, {
        method: 'POST', url: '/api/v1/p19/controlled-examples',
        payload: {
          v: '1.0', request_id: 'lc-controlled-excluded',
          record: decisionRecord({
            nativeId: 'p08-decision-controlled', agent: 'agent-controlled',
            requestRef: 'tool-0000000000000000000000000000000000000009',
            at: '2026-12-26T08:05:00.000Z',
          }),
        },
      });
      assert.equal(controlled.excluded_from_coverage_counts, true);

      // First sequence: its only linked case is owned by a viewer.
      const assignment = await upload('ai-agent', 'org-a', 1, assignmentRecord());
      const decision = await upload('ai-agent', 'org-a', 2, decisionRecord());
      const viewerCase = await insertCase(pool, assignment.observation.ref, 'viewer');
      const effect = await upload('erp', 'org-a', 1, erpEffectRecord());
      const viewerCaseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${viewerCase}` });
      assert.equal(viewerCaseRead.case.revision, 0);
      assert.deepEqual(viewerCaseRead.case.evidence_refs, [assignment.observation.ref]);
      assert.equal(viewerCaseRead.changes.length, 0);
      const viewerSequence = (await readJson<P19SequencesRead>(reader, {
        method: 'GET', url: '/api/v1/p19/sequences',
      })).sequences.find((entry) => entry.identity.request_ref === REQUEST_ONE)!;
      assert.equal(viewerSequence.revision, 2);
      assert.equal(viewerSequence.state, 'correlated');
      assert.equal(viewerSequence.reported, true);
      assert.deepEqual(viewerSequence.linked_case_ids, [viewerCase]);
      assert.deepEqual(viewerSequence.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);

      // Second sequence: its only linked case is owned by a revoked operator.
      await pool.query(`INSERT INTO memberships(lab_id, principal_id, role)
        VALUES ($1,'former-analyst','operator')`, [LAB]);
      const secondAssignment = await upload('ai-agent', 'org-a', 3, assignmentRecord({
        assignmentRef: 'asg-2', owner: 'agent-b', at: '2026-12-26T09:05:00.000Z',
      }));
      const secondDecision = await upload('ai-agent', 'org-a', 4, decisionRecord({
        nativeId: 'p08-decision-2', requestRef: REQUEST_TWO, agent: 'agent-b',
        targetRef: TARGET_TWO, caseRef: 'case-2', at: '2026-12-26T09:15:00.000Z',
      }));
      const revokedCase = await insertCase(pool, secondAssignment.observation.ref, 'former-analyst');
      await pool.query(`UPDATE memberships SET revoked_at=clock_timestamp()
        WHERE lab_id=$1 AND principal_id='former-analyst'`, [LAB]);
      const secondEffect = await upload('erp', 'org-a', 2, erpEffectRecord({
        nativeId: 'erp-invoice-PI-0002-r1', invoiceRef: 'PI-0002',
        at: '2026-12-26T09:17:00.000Z',
      }));
      const revokedCaseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${revokedCase}` });
      assert.equal(revokedCaseRead.case.revision, 0);
      assert.deepEqual(revokedCaseRead.case.evidence_refs, [secondAssignment.observation.ref]);
      assert.equal(revokedCaseRead.changes.length, 0);
      const sequences = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      const secondSequence = sequences.sequences.find((entry) => entry.identity.request_ref === REQUEST_TWO)!;
      assert.equal(secondSequence.revision, 2);
      assert.equal(secondSequence.classification, 'out_of_assignment_allowed_unexpected_with_effect');
      assert.equal(secondSequence.reported, true);
      assert.deepEqual(secondSequence.linked_case_ids, [revokedCase]);
      assert.deepEqual(secondSequence.evidence_refs, [
        secondAssignment.observation.ref, secondDecision.observation.ref, secondEffect.observation.ref,
      ]);

      // No automatic case write happened anywhere, so coverage stays at 0 and
      // names the missing case evidence honestly.
      const coverageRead = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      const atlas = coverageRead.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.counts.observed_and_detected, 0);
      assert.equal(atlas.unlinked_mappings.length, 2);
      assert.equal(atlas.unlinked_mappings.every((entry) => entry.reason === 'case_evidence_mismatch'), true);
      const { rows: writes } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM case_changes
        WHERE lab_id=$1 AND case_id = ANY($2::uuid[])`, [LAB, [viewerCase, revokedCase]]);
      assert.equal(writes[0]!.n, 0);
      assert.deepEqual(sequences.observation_scope, {
        normal_ingress_records: 6, controlled_example_records_excluded: 1,
        fixture_or_replay_records_excluded: 1,
      });
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 automatic lifecycle: authenticated attach triggers linkage and auto-attaches with the actor principal', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const upload = uploader(store);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      const assignment = await upload('ai-agent', 'org-a', 1, assignmentRecord());
      const decision = await upload('ai-agent', 'org-a', 2, decisionRecord());
      const effect = await upload('erp', 'org-a', 1, erpEffectRecord());

      // A billing observation and case provide an unrelated original scope.
      const billingRef = (await store.ingest(connector, invoice('org-a', 777))).ref;
      const opened = await readJson<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'lc-attach-open', evidence_ref: billingRef },
      }, 201);
      const beforeAttach = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(beforeAttach.sequences.length, 1);
      assert.equal(beforeAttach.sequences[0]!.revision, 2);
      assert.equal(beforeAttach.sequences[0]!.reported, false);

      // Manual attach of one contributing receipt triggers linkage and
      // automatic attachment of the remaining receipts under the actor.
      const attachRequest = {
        method: 'POST' as const, url: `/api/v1/cases/${opened.case_id}/changes`,
        payload: {
          v: '1.0', kind: 'attach', request_id: 'lc-attach-assignment',
          expected_revision: 0, evidence_ref: assignment.observation.ref,
        },
      };
      const attached = await readJson<CaseSnapshot>(api, attachRequest);
      assert.equal(attached.revision, 1);
      assert.deepEqual(attached.evidence_refs, [billingRef, assignment.observation.ref]);
      const replayAttach = await readJson<CaseSnapshot>(api, attachRequest);
      assert.deepEqual(replayAttach, attached);
      const caseRead = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(caseRead.case.revision, 3);
      assert.deepEqual(caseRead.case.evidence_refs, [
        billingRef, assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.deepEqual(caseRead.changes.map((change) => change.revision), [0, 1, 2, 3]);
      for (const change of caseRead.changes.slice(1)) {
        assert.equal(change.principal_id, 'analyst');
      }
      const linked = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.equal(linked.sequences[0]!.revision, 3);
      assert.equal(linked.sequences[0]!.pending_sync, false);
      assert.equal(linked.sequences[0]!.reported, true);
      assert.deepEqual(linked.sequences[0]!.linked_case_ids, [opened.case_id]);
      assert.deepEqual(linked.history.slice(0, 3).map((entry) => [
        entry.revision, entry.recorded_by, entry.sync_reason,
      ]), [
        [3, 'analyst', 'sequence_revised_on_linkage_or_mapping_change'],
        [2, 'p19-auto-sync', 'sequence_revised_after_late_evidence'],
        [1, 'p19-auto-sync', 'initial_sequence_revision'],
      ]);
      const coverageRead = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      const atlas = coverageRead.views.find((view) => view.framework === 'atlas')!;
      assert.equal(atlas.counts.observed_and_detected, 1);
      assert.deepEqual(atlas.observed_and_detected_tactics, ['AML.TA0005']);
      assert.equal(atlas.tactics.find((row) => row.tactic.id === 'AML.TA0005')!.detections[0]!.linked_case.case_id,
        opened.case_id);
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 joined: rollback catches up a reversal on the next relevant native upload', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const upload = uploader(store);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      const assignment = await upload('ai-agent', 'org-a', 1, assignmentRecord());
      const decision = await upload('ai-agent', 'org-a', 2, decisionRecord());
      const effect = await upload('erp', 'org-a', 1, erpEffectRecord());
      const opened = await readJson<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'rb-open', evidence_ref: assignment.observation.ref },
      }, 201);
      const linkedCase = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.equal(linkedCase.case.revision, 2);
      assert.deepEqual(linkedCase.case.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);

      // Old image during a rollback accepts the reversal without the P19
      // lifecycle. Simulate that write path with Store.ingest, which writes
      // the observation and does not advance connector cursors or sync.
      const reversal = await store.ingest(connector, erpEffectRecord({
        nativeId: 'erp-invoice-PI-0001-r2', revision: 2, onHold: false,
        at: '2026-12-26T09:30:00.000Z',
      }));
      const pending = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      const pendingSequence = pending.sequences.find((entry) => entry.identity.request_ref === REQUEST_ONE)!;
      assert.equal(pendingSequence.revision, 3);
      assert.equal(pendingSequence.pending_sync, true);
      assert.equal(pendingSequence.state, 'withdrawn');
      assert.equal(pendingSequence.classification, 'out_of_assignment_effect_reversed');
      assert.equal(pendingSequence.reported, true);
      assert.equal(pendingSequence.evidence_refs.includes(reversal.ref), true);
      assert.equal(pendingSequence.reversal_provenance?.reversal_ref, reversal.ref);
      assert.equal(pendingSequence.reversal_provenance?.link_state, 'not_attached');
      assert.deepEqual(pending.history.slice(0, 3).map((entry) => [
        entry.revision, entry.state, entry.reported, entry.sync_reason, entry.qualification,
      ]), [
        [3, 'correlated', true, 'sequence_revised_on_linkage_or_mapping_change', 'qualified'],
        [2, 'correlated', false, 'sequence_revised_after_late_evidence', 'unqualified'],
        [1, 'correlated', false, 'initial_sequence_revision', 'unqualified'],
      ]);
      const revisionsBefore = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p19_sequence_revisions WHERE lab_id=$1', [LAB]);
      assert.equal(revisionsBefore.rows[0]!.n, 3);
      const pendingCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      const pendingAtlas = pendingCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(pendingAtlas.counts.observed_and_detected, 0);
      assert.equal(pendingCoverage.coverage_history?.[0]?.revision, 3);
      assert.equal(pendingCoverage.coverage_history?.[0]?.current, true);
      assert.equal(pendingCoverage.coverage_history?.[0]?.qualification, 'qualified');

      // Rolling forward, the next relevant native connector upload catches up
      // the pending reversal in the same transaction as that accepted record.
      const next = await upload('ai-agent', 'org-a', 3, assignmentRecord({
        assignmentRef: 'asg-rollboard', owner: 'agent-rollboard',
        nativeId: 'p04-assignment-asg-rollboard-r1',
        workItemRef: 'p04-assignment-asg-rollboard',
      }));
      assert.equal(next.duplicate, false);
      const caughtUp = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      const caughtSequence = caughtUp.sequences.find((entry) => entry.identity.request_ref === REQUEST_ONE)!;
      assert.equal(caughtSequence.revision, 4);
      assert.equal(caughtSequence.pending_sync, false);
      assert.equal(caughtSequence.state, 'withdrawn');
      assert.equal(caughtSequence.reported, true);
      assert.equal(caughtSequence.reversal_provenance?.link_state, 'not_attached');
      assert.deepEqual(caughtUp.history.slice(0, 4).map((entry) => [
        entry.revision, entry.state, entry.reported, entry.recorded_by, entry.sync_reason, entry.qualification,
      ]), [
        [4, 'withdrawn', true, 'p19-auto-sync', 'sequence_withdrawn_after_later_evidence', 'unqualified'],
        [3, 'correlated', true, 'analyst', 'sequence_revised_on_linkage_or_mapping_change', 'qualified'],
        [2, 'correlated', false, 'p19-auto-sync', 'sequence_revised_after_late_evidence', 'unqualified'],
        [1, 'correlated', false, 'p19-auto-sync', 'initial_sequence_revision', 'unqualified'],
      ]);
      const caughtCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      const caughtAtlas = caughtCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(caughtAtlas.counts.observed_and_detected, 0);
      assert.deepEqual(caughtCoverage.coverage_history?.map((entry) => [
        entry.revision, entry.state, entry.reported, entry.current, entry.qualification,
      ]), [
        [4, 'withdrawn', true, true, 'unqualified'],
        [3, 'correlated', true, false, 'qualified'],
        [2, 'correlated', false, false, 'unqualified'],
      ]);
      const caseAfter = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${opened.case_id}` });
      assert.deepEqual(caseAfter.case.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.equal(caseAfter.changes.length, 3);
    } finally {
      await api.close();
      await reader.close();
    }
  });
});

test('P19 joined: legacy qualification stays unknown and case attachment can qualify a reported current revision', async () => {
  await disposableLab(async (store, pool) => {
    await addScopes(pool);
    const coverage = new LabFrameworkCoverage({ pool, labId: LAB });
    const api = manualApi(store, operator, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const reader = manualApi(store, viewer, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, coverage);
    const upload = uploader(store);
    const readJson = async <T>(client: typeof api, options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
      const response = await client.inject(options);
      assert.equal(response.statusCode, status, response.body);
      return response.json() as T;
    };
    try {
      const assignment = await upload('ai-agent', 'org-a', 1, assignmentRecord());
      const decision = await upload('ai-agent', 'org-a', 2, decisionRecord());
      const effect = await upload('erp', 'org-a', 1, erpEffectRecord());

      // Simulate revisions saved before qualification was recorded.
      await pool.query('UPDATE p19_sequence_revisions SET qualification=NULL');
      await pool.query('UPDATE p19_sequences SET qualification=NULL');
      const legacy = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.deepEqual(legacy.history.map((entry) => entry.qualification), ['unknown', 'unknown']);
      const legacyCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.deepEqual(legacyCoverage.coverage_history?.map((entry) => entry.qualification), ['unknown']);

      // A sync with no new revision and no attachment never backfills legacy rows.
      const sync = await readJson<{ created_revisions: number }>(api, {
        method: 'POST', url: '/api/v1/p19/sequences/sync', payload: { v: '1.0' },
      });
      assert.equal(sync.created_revisions, 0);
      const stillLegacy = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      assert.deepEqual(stillLegacy.history.map((entry) => entry.qualification), ['unknown', 'unknown']);
      const nullRows = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM p19_sequence_revisions WHERE lab_id=$1 AND qualification IS NULL', [LAB]);
      assert.equal(nullRows.rows[0]!.n, 2);

      // A viewer-owned case links the decision ref without automatic attachment,
      // so the sequence is reported yet unqualified.
      const viewerCase = await insertCase(pool, decision.observation.ref, 'viewer');
      await upload('ai-agent', 'org-a', 3, assignmentRecord({
        assignmentRef: 'asg-viewer-other', owner: 'agent-viewer-other',
        nativeId: 'p04-assignment-asg-viewer-other-r1',
        workItemRef: 'p04-assignment-asg-viewer-other',
      }));
      const reported = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      const reportedSequence = reported.sequences.find((entry) => entry.identity.request_ref === REQUEST_ONE)!;
      assert.equal(reportedSequence.revision, 3);
      assert.equal(reportedSequence.pending_sync, false);
      assert.equal(reportedSequence.reported, true);
      assert.deepEqual(reportedSequence.linked_case_ids, [viewerCase]);
      assert.deepEqual(reportedSequence.evidence_refs, [
        assignment.observation.ref, decision.observation.ref, effect.observation.ref,
      ]);
      assert.deepEqual(reported.history.slice(0, 3).map((entry) => [
        entry.revision, entry.reported, entry.qualification,
      ]), [
        [3, true, 'unqualified'],
        [2, false, 'unknown'],
        [1, false, 'unknown'],
      ]);
      const reportedCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      assert.equal(reportedCoverage.views.find((view) => view.framework === 'atlas')!.counts.observed_and_detected, 0);
      assert.deepEqual(reportedCoverage.coverage_history?.map((entry) => [
        entry.revision, entry.reported, entry.current, entry.qualification,
      ]), [
        [3, true, true, 'unqualified'],
        [2, false, false, 'unknown'],
      ]);
      const caseBefore = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${viewerCase}` });
      assert.equal(caseBefore.case.revision, 0);
      assert.deepEqual(caseBefore.case.evidence_refs, [decision.observation.ref]);

      // The owner regains active operator authority. Attaching one missing ref
      // auto-attaches the last ref without changing the sequence view itself;
      // the recorded current revision qualification refreshes to qualified.
      await pool.query(
        "UPDATE memberships SET role='operator' WHERE lab_id=$1 AND principal_id='viewer'", [LAB]);
      const attachInput = {
        v: '1.0', kind: 'attach', request_id: 'joined-refresh-attach',
        expected_revision: 0, evidence_ref: assignment.observation.ref,
      };
      const attached = await readJson<CaseSnapshot>(reader, {
        method: 'POST', url: `/api/v1/cases/${viewerCase}/changes`, payload: attachInput,
      });
      assert.equal(attached.case_id, viewerCase);
      const caseAfter = await readJson<CaseRead>(reader, { method: 'GET', url: `/api/v1/cases/${viewerCase}` });
      assert.equal(caseAfter.case.revision, 2);
      assert.deepEqual(caseAfter.case.evidence_refs, [
        decision.observation.ref, assignment.observation.ref, effect.observation.ref,
      ]);
      const qualified = await readJson<P19SequencesRead>(reader, { method: 'GET', url: '/api/v1/p19/sequences' });
      const qualifiedSequence = qualified.sequences.find((entry) => entry.identity.request_ref === REQUEST_ONE)!;
      assert.equal(qualifiedSequence.revision, 3);
      assert.equal(qualifiedSequence.reported, true);
      assert.deepEqual(qualified.history.slice(0, 3).map((entry) => [
        entry.revision, entry.qualification,
      ]), [
        [3, 'qualified'],
        [2, 'unknown'],
        [1, 'unknown'],
      ]);
      const qualifiedCoverage = await readJson<CoverageRead>(reader, { method: 'GET', url: '/api/v1/coverage' });
      const qualifiedAtlas = qualifiedCoverage.views.find((view) => view.framework === 'atlas')!;
      assert.equal(qualifiedAtlas.counts.observed_and_detected, 1);
      assert.deepEqual(qualifiedCoverage.coverage_history?.map((entry) => [
        entry.revision, entry.reported, entry.current, entry.qualification,
      ]), [
        [3, true, true, 'qualified'],
        [2, false, false, 'unknown'],
      ]);
      const currentRows = await pool.query<{ qualification: string | null }>(
        'SELECT qualification FROM p19_sequences WHERE lab_id=$1 AND sequence_id=$2',
        [LAB, qualifiedSequence.sequence_id]);
      assert.equal(currentRows.rows[0]?.qualification, 'qualified');
    } finally {
      await api.close();
      await reader.close();
    }
  });
});
