import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import {
  CoverageRead, CoverageTechniqueCasesRead, type CoverageFixture, type FrameworkCoverageView,
} from '../../packages/contracts/p07-coverage.js';
import type {
  CaseRead, CaseSnapshot, Observation, SimulatedEpisodeRecord,
} from '../../packages/contracts/v1.js';
import type { ObservedBehaviorFixture } from '../../packages/contracts/p07.js';
import {
  atlasTactics, attackTactics, pinnedCatalogs,
} from '../../packages/p07/catalog-data.js';
import { FrameworkCoverage } from '../../packages/p07/coverage.js';

type Client = ReturnType<typeof manualApi>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function row(view: FrameworkCoverageView, tacticId: string) {
  const found = view.tactics.find((entry) => entry.tactic.id === tacticId);
  assert.ok(found, tacticId);
  return found;
}

const mailRecord: SimulatedEpisodeRecord = {
  v: '1.0',
  subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'episode-mail-0001' },
  native_id: 'episode-mail-1', source_revision: 1, occurred_at: '2026-12-22T06:00:00Z',
  actor: 'svc-helpdesk-automation', actor_kind: 'service',
  record_kind: 'simulated_episode_source',
  operation: 'mail.forwarding_rule.created', result: 'recorded',
  facts: { object: 'support-mailbox', forward_to: 'external-drop@example.invalid' },
};

const modelRecord: SimulatedEpisodeRecord = {
  ...mailRecord,
  subject: { org_id: 'org-a', source: 'gateway', native_invoice_id: 'episode-model-0001' },
  native_id: 'episode-model-1', occurred_at: '2026-12-22T06:05:00Z',
  actor: 'svc-agent', actor_kind: 'service',
  operation: 'model.inference.requested', result: 'completed',
  facts: { object: 'model-endpoint' },
};

const commandRecord: SimulatedEpisodeRecord = {
  ...mailRecord,
  subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'episode-command-0001' },
  native_id: 'episode-command-1', occurred_at: '2026-12-22T06:20:00Z',
  actor: 'svc-agent', actor_kind: 'service',
  operation: 'command.requested', result: 'recorded',
  facts: { object: 'support-host' },
};

test('P07 local fixture-only read-only two-framework coverage view with linked case evidence', async (t) => {
  await disposableLab(async (store, pool) => {
    await pool.query(`
      INSERT INTO connector_scopes VALUES
        ('copperline','p07-fixture','org-a','support'),
        ('copperline','p07-fixture','org-a','gateway')`);
    const fixtureConnector = { labId: 'copperline', connectorId: 'p07-fixture' };
    const mailObs = await store.ingest(fixtureConnector, mailRecord);
    const modelObs = await store.ingest(fixtureConnector, modelRecord);
    const commandObs = await store.ingest(fixtureConnector, commandRecord);
    const mailCase: CaseSnapshot = await store.changeCase(operator, {
      v: '1.0', request_id: 'p07-coverage-mail-case', evidence_ref: mailObs.ref,
    });
    const modelCase: CaseSnapshot = await store.changeCase(operator, {
      v: '1.0', request_id: 'p07-coverage-model-case', evidence_ref: modelObs.ref,
    });
    const commandCase: CaseSnapshot = await store.changeCase(operator, {
      v: '1.0', request_id: 'p07-coverage-command-case', evidence_ref: commandObs.ref,
    });

    const forwardingBehavior: ObservedBehaviorFixture = {
      behavior_id: 'behavior-support-mail-forwarding',
      summary: 'A new external forwarding rule was recorded on the support mailbox.',
      evidence: [{
        ref: mailObs.ref, source: 'support', occurred_at: mailRecord.occurred_at,
        fields: [
          { name: 'operation', value: 'mail.forwarding_rule.created' },
          { name: 'actor', value: 'svc-helpdesk-automation' },
          { name: 'object', value: 'support-mailbox' },
          { name: 'result', value: 'recorded' },
          { name: 'forward_to', value: 'external-drop@example.invalid' },
        ],
      }],
      proposals: [{
        framework: 'attack-enterprise', release: 'v20.1',
        technique_id: 'T1114.003', tactic_id: 'TA0009',
        evidence_refs: [mailObs.ref],
        observed_fields: ['operation', 'object', 'result', 'forward_to'],
        citations: [
          { evidence_ref: mailObs.ref, field: 'operation', value: 'mail.forwarding_rule.created' },
          { evidence_ref: mailObs.ref, field: 'object', value: 'support-mailbox' },
          { evidence_ref: mailObs.ref, field: 'result', value: 'recorded' },
          { evidence_ref: mailObs.ref, field: 'forward_to', value: 'external-drop@example.invalid' },
        ],
        why: 'The record shows a forwarding rule created on the support mailbox, matching Email Forwarding Rule under Collection.',
      }, {
        framework: 'atlas', release: 'v2026.11',
        technique_id: 'AML.T0040', tactic_id: 'AML.TA0000',
        evidence_refs: [mailObs.ref], observed_fields: ['model_endpoint_access'],
        citations: [{ evidence_ref: mailObs.ref, field: 'model_endpoint_access', value: 'declared' }],
        why: 'Proposed AI model access mapping; the record has no observed model access field.',
      }],
    };

    const atlasBehavior: ObservedBehaviorFixture = {
      behavior_id: 'behavior-model-endpoint-access',
      summary: 'A service identity called the model inference endpoint and received a completion.',
      evidence: [{
        ref: modelObs.ref, source: 'gateway', occurred_at: modelRecord.occurred_at,
        fields: [
          { name: 'operation', value: 'model.inference.requested' },
          { name: 'actor', value: 'svc-agent' },
          { name: 'object', value: 'model-endpoint' },
          { name: 'result', value: 'completed' },
        ],
      }],
      proposals: [{
        framework: 'atlas', release: 'v2026.11',
        technique_id: 'AML.T0040', tactic_id: 'AML.TA0000',
        evidence_refs: [modelObs.ref], observed_fields: ['operation', 'object', 'result'],
        citations: [
          { evidence_ref: modelObs.ref, field: 'operation', value: 'model.inference.requested' },
          { evidence_ref: modelObs.ref, field: 'object', value: 'model-endpoint' },
          { evidence_ref: modelObs.ref, field: 'result', value: 'completed' },
        ],
        why: 'The gateway record shows an inference request completing against the model endpoint.',
      }],
    };

    const unlinkedBehavior: ObservedBehaviorFixture = {
      behavior_id: 'behavior-mail-forwarding-unlinked',
      summary: 'A resolved forwarding-rule mapping that has no persisted investigation case link.',
      evidence: [structuredClone(forwardingBehavior.evidence[0])],
      proposals: [structuredClone(forwardingBehavior.proposals[0])],
    };

    const unresolvedExecBehavior: ObservedBehaviorFixture = {
      behavior_id: 'behavior-execution-unresolved',
      summary: 'A service command was recorded without a confirmed technique match.',
      evidence: [{
        ref: commandObs.ref, source: 'support', occurred_at: commandRecord.occurred_at,
        fields: [
          { name: 'operation', value: 'command.requested' },
          { name: 'result', value: 'recorded' },
        ],
      }],
      proposals: [{
        framework: 'atlas', release: 'v2026.11',
        technique_id: 'AML.T0040', tactic_id: 'AML.TA0005',
        evidence_refs: [commandObs.ref], observed_fields: ['operation', 'result'],
        citations: [
          { evidence_ref: commandObs.ref, field: 'operation', value: 'command.requested' },
          { evidence_ref: commandObs.ref, field: 'result', value: 'recorded' },
        ],
        why: 'Proposed Execution mapping; AML.T0040 does not achieve AML.TA0005 in the pinned catalog.',
      }],
    };

    const unrelatedCitationBehavior: ObservedBehaviorFixture = {
      behavior_id: 'behavior-unrelated-citation',
      summary: 'A service command citation proposed as an Email Forwarding Rule mapping.',
      evidence: [structuredClone(unresolvedExecBehavior.evidence[0])],
      proposals: [{
        framework: 'attack-enterprise', release: 'v20.1',
        technique_id: 'T1114.003', tactic_id: 'TA0009',
        evidence_refs: [commandObs.ref], observed_fields: ['operation', 'result'],
        citations: [
          { evidence_ref: commandObs.ref, field: 'operation', value: 'command.requested' },
          { evidence_ref: commandObs.ref, field: 'result', value: 'recorded' },
        ],
        why: 'The cited fields exist, but the observed operation is not a forwarding-rule creation.',
      }],
    };

    const wrongRecordBehavior: ObservedBehaviorFixture = {
      behavior_id: 'behavior-forwarding-wrong-record',
      summary: 'A forwarding-rule fixture pointing at a persisted record with different fields.',
      evidence: [{
        ref: commandObs.ref, source: 'support', occurred_at: commandRecord.occurred_at,
        fields: [
          { name: 'operation', value: 'mail.forwarding_rule.created' },
          { name: 'actor', value: 'svc-agent' },
          { name: 'object', value: 'support-mailbox' },
          { name: 'result', value: 'recorded' },
          { name: 'forward_to', value: 'external-drop@example.invalid' },
        ],
      }],
      proposals: [{
        framework: 'attack-enterprise', release: 'v20.1',
        technique_id: 'T1114.003', tactic_id: 'TA0009',
        evidence_refs: [commandObs.ref],
        observed_fields: ['operation', 'object', 'result', 'forward_to'],
        citations: [
          { evidence_ref: commandObs.ref, field: 'operation', value: 'mail.forwarding_rule.created' },
          { evidence_ref: commandObs.ref, field: 'object', value: 'support-mailbox' },
          { evidence_ref: commandObs.ref, field: 'result', value: 'recorded' },
          { evidence_ref: commandObs.ref, field: 'forward_to', value: 'external-drop@example.invalid' },
        ],
        why: 'The fixture claims a forwarding-rule creation, but the persisted record is a command request.',
      }],
    };

    const behaviors = [
      forwardingBehavior, atlasBehavior, unlinkedBehavior, unresolvedExecBehavior,
      unrelatedCitationBehavior,
    ];

    const coverageFixture: CoverageFixture = {
      telemetry: [
        // Coexists with a resolved linked detection for TA0009: observed_and_detected wins.
        { framework: 'attack-enterprise', tactic_id: 'TA0009',
          sources: [{ source: 'support', fields: ['operation', 'forward_to'] }] },
        { framework: 'attack-enterprise', tactic_id: 'TA0001',
          sources: [{ source: 'gateway', fields: ['operation', 'actor'] }] },
        { framework: 'atlas', tactic_id: 'AML.TA0009',
          sources: [{ source: 'gateway', fields: ['object', 'result'] }] },
      ],
      not_observable: [
        { framework: 'attack-enterprise', tactic_id: 'TA0008',
          reason: 'No lateral movement telemetry is generated in this isolated local lab.' },
        { framework: 'atlas', tactic_id: 'AML.TA0015',
          reason: 'No cross-app lateral movement telemetry is available in this local fixture.' },
      ],
      case_links: [
        { behavior_id: forwardingBehavior.behavior_id, case_id: mailCase.case_id },
        { behavior_id: atlasBehavior.behavior_id, case_id: modelCase.case_id },
      ],
    };

    const minimalCoverage = (caseLinks: CoverageFixture['case_links']): CoverageFixture => ({
      telemetry: [], not_observable: [], case_links: caseLinks,
    });

    const service = new FrameworkCoverage({
      pool, labId: 'copperline', behaviors, coverage: coverageFixture,
    });
    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1], coverage?: FrameworkCoverage) => {
      const client = manualApi(store, actor, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, coverage);
      clients.push(client);
      return client;
    };
    const api = open(operator, service);
    const reader = open(viewer, service);
    const outsider = open({ labId: 'other-lab', principalId: 'outsider' }, service);
    const noMembership = open({ labId: 'copperline', principalId: 'outsider' }, service);
    const manual = open(operator);

    try {
      await t.test('two separate views cover all 15 ATT&CK and 16 ATLAS tactics in pinned catalog order', async () => {
        const read = await call<CoverageRead>(api, '/api/v1/coverage', 200);
        assert.ok(Value.Check(CoverageRead, read), JSON.stringify(read));
        assert.equal(read.v, '1.0');
        assert.equal(read.lab_id, 'copperline');
        assert.equal(read.evidence_basis, 'controlled_synthetic_fixture');
        assert.deepEqual(read.views.map((view) => view.framework), ['attack-enterprise', 'atlas']);

        const [attackView, atlasView] = read.views;
        assert.equal(attackView.framework, 'attack-enterprise');
        assert.equal(atlasView.framework, 'atlas');
        assert.deepEqual(attackView.catalog, pinnedCatalogs[0]);
        assert.deepEqual(atlasView.catalog, pinnedCatalogs[1]);
        assert.deepEqual(attackView.tactics.map((entry) => entry.tactic.id),
          attackTactics.map((entry) => entry.id));
        assert.deepEqual(atlasView.tactics.map((entry) => entry.tactic.id),
          atlasTactics.map((entry) => entry.id));

        assert.equal(attackView.tactic_count, 15);
        assert.equal(attackView.minimum_target, null);
        assert.match(attackView.target_note, /15 tactics/);
        assert.match(attackView.target_note, /13\/16 target does not apply/);
        assert.match(attackView.target_note, /persisted synthetic source record and investigation case/);
        assert.match(attackView.target_note, /not full coverage/);
        assert.equal(atlasView.tactic_count, 16);
        assert.equal(atlasView.minimum_target, 13);
        assert.match(atlasView.target_note, /13 of 16/);
        assert.match(atlasView.target_note, /not an auto-pass/);
        assert.match(atlasView.target_note, /13\/16 floor is not met or claimed/);

        assert.deepEqual(attackView.counts, {
          observed_and_detected: 1, telemetry_present_no_detection: 1,
          not_observable_in_lab: 1, no_evidence_yet: 12,
        });
        assert.deepEqual(atlasView.counts, {
          observed_and_detected: 1, telemetry_present_no_detection: 1,
          not_observable_in_lab: 1, no_evidence_yet: 13,
        });
        for (const view of [attackView, atlasView]) {
          const total = Object.values(view.counts).reduce((sum, count) => sum + count, 0);
          assert.equal(total, view.tactic_count);
          assert.equal(view.tactics.length, view.tactic_count);
          assert.equal(view.counts.observed_and_detected, view.observed_and_detected_tactics.length);
          // No single coverage percentage or quality score is reported.
          assert.equal('percentage' in view, false);
          assert.equal('score' in view, false);
        }
        assert.deepEqual(attackView.observed_and_detected_tactics, ['TA0009']);
        assert.deepEqual(atlasView.observed_and_detected_tactics, ['AML.TA0000']);
        assert.equal(attackView.unlinked_mappings.length, 1);
        assert.equal(atlasView.unlinked_mappings.length, 0);
        assert.equal(JSON.stringify(read).includes('%'), false);
      });

      await t.test('observed_and_detected needs resolved citations, the exact linked case and the exact persisted source record', async () => {
        const read = await call<CoverageRead>(api, '/api/v1/coverage', 200);
        const [attackView, atlasView] = read.views;
        const collection = row(attackView, 'TA0009');
        assert.deepEqual(collection.tactic, {
          id: 'TA0009', name: 'Collection',
          catalog_object_id: 'x-mitre-tactic--d108ce10-2419-4cf9-a774-46161d6c6cfe',
          citation_url: 'https://attack.mitre.org/versions/v20/tactics/TA0009/',
        });
        assert.equal(collection.state, 'observed_and_detected');
        assert.match(collection.reason, /1 controlled synthetic fixture detection/);
        assert.match(collection.reason, /link a persisted source record and investigation case/);
        // Telemetry declared for the same tactic stays visible; the linked detection wins.
        assert.deepEqual(collection.telemetry_sources,
          [{ source: 'support', fields: ['operation', 'forward_to'] }]);
        assert.deepEqual(collection.detections, [{
          behavior_id: 'behavior-support-mail-forwarding',
          behavior_summary: forwardingBehavior.summary,
          framework: 'attack-enterprise',
          release: 'v20.1',
          primary_technique: {
            id: 'T1114.003', name: 'Email Forwarding Rule',
            catalog_object_id: 'attack-pattern--7d77a07d-02fe-4e88-8bd9-e9c008c01bf0',
            citation_url: 'https://attack.mitre.org/versions/v20/techniques/T1114/003/',
          },
          tactic: {
            id: 'TA0009', name: 'Collection',
            catalog_object_id: 'x-mitre-tactic--d108ce10-2419-4cf9-a774-46161d6c6cfe',
            citation_url: 'https://attack.mitre.org/versions/v20/tactics/TA0009/',
          },
          evidence_refs: [mailObs.ref],
          observed_fields: ['operation', 'object', 'result', 'forward_to'],
          citations: forwardingBehavior.proposals[0].citations,
          evidence: forwardingBehavior.evidence,
          source_record: mailObs,
          linked_case: mailCase,
          why: forwardingBehavior.proposals[0].why,
          evidence_basis: 'controlled_synthetic_fixture',
        }]);
        assert.equal(collection.detections[0].source_record.ref,
          collection.detections[0].linked_case.evidence_refs[0]);
        assert.equal(collection.detections[0].linked_case.case_id, mailCase.case_id);
        assert.equal(collection.detections[0].source_record.subject.native_invoice_id,
          'episode-mail-0001');
        // The coverage entry leads to the exact case and source record through the existing manual reads.
        const linkedCaseRead = await call<CaseRead>(api,
          `/api/v1/cases/${collection.detections[0].linked_case.case_id}`, 200);
        assert.deepEqual(linkedCaseRead.case, collection.detections[0].linked_case);
        const linkedObservationRead = await call<Observation>(api,
          `/api/v1/observations/${collection.detections[0].source_record.ref}`, 200);
        assert.deepEqual(linkedObservationRead, collection.detections[0].source_record);

        const modelAccess = row(atlasView, 'AML.TA0000');
        assert.equal(modelAccess.state, 'observed_and_detected');
        assert.equal(modelAccess.detections.length, 1);
        const [detection] = modelAccess.detections;
        assert.equal(detection.behavior_id, 'behavior-model-endpoint-access');
        assert.equal(detection.framework, 'atlas');
        assert.equal(detection.release, 'v2026.11');
        assert.equal(detection.primary_technique.id, 'AML.T0040');
        assert.equal(detection.primary_technique.name, 'AI Model Inference API Access');
        assert.equal(detection.primary_technique.catalog_object_id, '5ac1f849-523e-51bf-a1e9-1a97ab91cc91');
        assert.match(detection.primary_technique.citation_url, /^https:\/\/github\.com\/mitre-atlas\/atlas-data\/blob\/1d789c/);
        assert.equal(detection.tactic.id, 'AML.TA0000');
        assert.equal(detection.tactic.name, 'AI Model Access');
        assert.deepEqual(detection.observed_fields, ['operation', 'object', 'result']);
        assert.deepEqual(detection.citations, atlasBehavior.proposals[0].citations);
        assert.deepEqual(detection.evidence, atlasBehavior.evidence);
        assert.deepEqual(detection.source_record, modelObs);
        assert.deepEqual(detection.linked_case, modelCase);
        assert.equal(detection.evidence_basis, 'controlled_synthetic_fixture');
        const modelCaseRead = await call<CaseRead>(api,
          `/api/v1/cases/${detection.linked_case.case_id}`, 200);
        assert.deepEqual(modelCaseRead.case, detection.linked_case);
        const modelObservationRead = await call<Observation>(api,
          `/api/v1/observations/${detection.source_record.ref}`, 200);
        assert.deepEqual(modelObservationRead, detection.source_record);
      });

      await t.test('telemetry, not-observable and no-evidence rows explain the state without inventing detections', async () => {
        const read = await call<CoverageRead>(api, '/api/v1/coverage', 200);
        const [attackView, atlasView] = read.views;

        const initialAccess = row(attackView, 'TA0001');
        assert.equal(initialAccess.state, 'telemetry_present_no_detection');
        assert.deepEqual(initialAccess.telemetry_sources,
          [{ source: 'gateway', fields: ['operation', 'actor'] }]);
        assert.deepEqual(initialAccess.detections, []);
        assert.match(initialAccess.reason, /Telemetry is declared present/);

        const lateralMovement = row(attackView, 'TA0008');
        assert.equal(lateralMovement.state, 'not_observable_in_lab');
        assert.equal(lateralMovement.reason,
          'No lateral movement telemetry is generated in this isolated local lab.');
        assert.deepEqual(lateralMovement.telemetry_sources, []);
        assert.deepEqual(lateralMovement.detections, []);

        const execution = row(attackView, 'TA0002');
        assert.equal(execution.state, 'no_evidence_yet');
        assert.match(execution.reason, /No observed evidence/);
        assert.deepEqual(execution.telemetry_sources, []);
        assert.deepEqual(execution.detections, []);

        const atlasCollection = row(atlasView, 'AML.TA0009');
        assert.equal(atlasCollection.state, 'telemetry_present_no_detection');
        assert.deepEqual(atlasCollection.telemetry_sources,
          [{ source: 'gateway', fields: ['object', 'result'] }]);
        assert.deepEqual(atlasCollection.detections, []);

        const atlasLateral = row(atlasView, 'AML.TA0015');
        assert.equal(atlasLateral.state, 'not_observable_in_lab');
        assert.equal(atlasLateral.reason,
          'No cross-app lateral movement telemetry is available in this local fixture.');
        assert.deepEqual(atlasLateral.detections, []);

        const atlasExecution = row(atlasView, 'AML.TA0005');
        assert.equal(atlasExecution.state, 'no_evidence_yet');
        assert.deepEqual(atlasExecution.telemetry_sources, []);
        assert.deepEqual(atlasExecution.detections, []);
      });

      await t.test('unresolved proposals remain visible and never fill a tactic cell', async () => {
        const read = await call<CoverageRead>(api, '/api/v1/coverage', 200);
        const [attackView, atlasView] = read.views;
        assert.equal(attackView.unresolved_proposals.length, 1);
        const unrelated = attackView.unresolved_proposals[0];
        assert.deepEqual(unrelated, {
          behavior_id: 'behavior-unrelated-citation',
          mapping: {
            state: 'unresolved', framework: 'attack-enterprise', release: 'v20.1',
            reason: 'citation_does_not_support_technique',
            proposed_technique_id: 'T1114.003', proposed_tactic_id: 'TA0009',
            evidence_refs: [commandObs.ref], observed_fields: ['operation', 'result'],
            citations: unrelatedCitationBehavior.proposals[0].citations,
          },
        });
        assert.equal(atlasView.unresolved_proposals.length, 2);

        const forwardingUnresolved = atlasView.unresolved_proposals.find(
          (entry) => entry.behavior_id === 'behavior-support-mail-forwarding');
        assert.deepEqual(forwardingUnresolved, {
          behavior_id: 'behavior-support-mail-forwarding',
          mapping: {
            state: 'unresolved', framework: 'atlas', release: 'v2026.11',
            reason: 'observed_field_missing',
            proposed_technique_id: 'AML.T0040', proposed_tactic_id: 'AML.TA0000',
            evidence_refs: [mailObs.ref], observed_fields: ['model_endpoint_access'],
            citations: forwardingBehavior.proposals[1].citations,
          },
        });
        const execUnresolved = atlasView.unresolved_proposals.find(
          (entry) => entry.behavior_id === 'behavior-execution-unresolved');
        assert.deepEqual(execUnresolved, {
          behavior_id: 'behavior-execution-unresolved',
          mapping: {
            state: 'unresolved', framework: 'atlas', release: 'v2026.11',
            reason: 'tactic_technique_mismatch',
            proposed_technique_id: 'AML.T0040', proposed_tactic_id: 'AML.TA0005',
            evidence_refs: [commandObs.ref], observed_fields: ['operation', 'result'],
            citations: unresolvedExecBehavior.proposals[0].citations,
          },
        });
        // The unresolved Execution proposal targets AML.TA0005; the cell stays empty.
        assert.equal(row(atlasView, 'AML.TA0005').state, 'no_evidence_yet');
        assert.deepEqual(row(atlasView, 'AML.TA0005').detections, []);
        // AML.TA0000 is detected only from its one resolved linked behavior, not the unrelated citation.
        assert.equal(row(atlasView, 'AML.TA0000').detections.length, 1);
        assert.equal(row(atlasView, 'AML.TA0000').detections[0].behavior_id, 'behavior-model-endpoint-access');
        assert.equal(row(attackView, 'TA0009').detections.length, 1);
        assert.equal(row(attackView, 'TA0009').detections[0].behavior_id, 'behavior-support-mail-forwarding');
      });

      await t.test('unlinked, missing, mismatched and unrelated case links never fill a tactic cell', async () => {
        const read = await call<CoverageRead>(api, '/api/v1/coverage', 200);
        const [attackView] = read.views;
        assert.equal(attackView.unlinked_mappings.length, 1);
        const unlinked = attackView.unlinked_mappings[0];
        assert.equal(unlinked.behavior_id, 'behavior-mail-forwarding-unlinked');
        assert.equal(unlinked.reason, 'case_link_missing');
        assert.equal(unlinked.mapping.state, 'resolved');
        assert.equal(row(attackView, 'TA0009').detections.length, 1);

        const unlinkedOnly = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [unlinkedBehavior],
          coverage: minimalCoverage([]),
        });
        const unlinkedRead = await unlinkedOnly.coverageFor(operator);
        const unlinkedAttack = unlinkedRead.views[0];
        assert.equal(row(unlinkedAttack, 'TA0009').state, 'no_evidence_yet');
        assert.deepEqual(row(unlinkedAttack, 'TA0009').detections, []);
        assert.equal(unlinkedAttack.unlinked_mappings.length, 1);
        assert.equal(unlinkedAttack.unlinked_mappings[0].reason, 'case_link_missing');
        assert.deepEqual(unlinkedAttack.observed_and_detected_tactics, []);

        const missingCase = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [atlasBehavior],
          coverage: minimalCoverage([{
            behavior_id: atlasBehavior.behavior_id,
            case_id: '00000000-0000-4000-8000-000000000000',
          }]),
        });
        const missingRead = await missingCase.coverageFor(operator);
        const missingAtlas = missingRead.views[1];
        assert.equal(row(missingAtlas, 'AML.TA0000').state, 'no_evidence_yet');
        assert.deepEqual(row(missingAtlas, 'AML.TA0000').detections, []);
        assert.equal(missingAtlas.unlinked_mappings[0].reason, 'case_not_found');

        const wrongEvidenceCase = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [atlasBehavior],
          coverage: minimalCoverage([{
            behavior_id: atlasBehavior.behavior_id, case_id: mailCase.case_id,
          }]),
        });
        const wrongEvidenceRead = await wrongEvidenceCase.coverageFor(operator);
        const wrongEvidenceAtlas = wrongEvidenceRead.views[1];
        assert.equal(row(wrongEvidenceAtlas, 'AML.TA0000').state, 'no_evidence_yet');
        assert.deepEqual(row(wrongEvidenceAtlas, 'AML.TA0000').detections, []);
        assert.equal(wrongEvidenceAtlas.unlinked_mappings[0].reason, 'case_evidence_mismatch');

        const wrongRecord = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [wrongRecordBehavior],
          coverage: minimalCoverage([{
            behavior_id: wrongRecordBehavior.behavior_id, case_id: commandCase.case_id,
          }]),
        });
        const wrongRecordRead = await wrongRecord.coverageFor(operator);
        const wrongRecordAttack = wrongRecordRead.views[0];
        assert.equal(row(wrongRecordAttack, 'TA0009').state, 'no_evidence_yet');
        assert.deepEqual(row(wrongRecordAttack, 'TA0009').detections, []);
        assert.equal(wrongRecordAttack.unlinked_mappings[0].reason, 'source_record_mismatch');

        const unrelatedLinked = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [unrelatedCitationBehavior],
          coverage: minimalCoverage([{
            behavior_id: unrelatedCitationBehavior.behavior_id, case_id: commandCase.case_id,
          }]),
        });
        const unrelatedRead = await unrelatedLinked.coverageFor(operator);
        const unrelatedAttack = unrelatedRead.views[0];
        assert.equal(row(unrelatedAttack, 'TA0009').state, 'no_evidence_yet');
        assert.deepEqual(row(unrelatedAttack, 'TA0009').detections, []);
        assert.equal(unrelatedAttack.unresolved_proposals.length, 1);
        assert.equal(unrelatedAttack.unresolved_proposals[0].mapping.state, 'unresolved');
        if (unrelatedAttack.unresolved_proposals[0].mapping.state === 'unresolved') {
          assert.equal(unrelatedAttack.unresolved_proposals[0].mapping.reason,
            'citation_does_not_support_technique');
        }
        assert.deepEqual(unrelatedAttack.unlinked_mappings, []);
      });

      await t.test('coverage query returns the exact case reads behind one technique', async () => {
        const attack = await call<CoverageTechniqueCasesRead>(api,
          '/api/v1/coverage?framework=attack-enterprise&technique=T1114.003', 200);
        assert.ok(Value.Check(CoverageTechniqueCasesRead, attack), JSON.stringify(attack));
        assert.equal(attack.v, '1.0');
        assert.equal(attack.lab_id, 'copperline');
        assert.equal(attack.evidence_basis, 'controlled_synthetic_fixture');
        assert.equal(attack.framework, 'attack-enterprise');
        assert.equal(attack.release, 'v20.1');
        assert.deepEqual(attack.technique, {
          id: 'T1114.003', name: 'Email Forwarding Rule',
          catalog_object_id: 'attack-pattern--7d77a07d-02fe-4e88-8bd9-e9c008c01bf0',
          citation_url: 'https://attack.mitre.org/versions/v20/techniques/T1114/003/',
        });
        assert.equal(attack.cases.length, 1);
        const mailCaseRead = await call<CaseRead>(api,
          `/api/v1/cases/${mailCase.case_id}`, 200);
        assert.deepEqual(attack.cases[0], mailCaseRead);
        assert.deepEqual(attack.cases[0].case, mailCase);
        assert.equal(attack.cases[0].changes.length, 1);
        assert.equal(attack.cases.some((entry) => entry.case.case_id === commandCase.case_id), false);

        const atlas = await call<CoverageTechniqueCasesRead>(api,
          '/api/v1/coverage?framework=atlas&technique=AML.T0040', 200);
        assert.ok(Value.Check(CoverageTechniqueCasesRead, atlas), JSON.stringify(atlas));
        assert.equal(atlas.framework, 'atlas');
        assert.equal(atlas.release, 'v2026.11');
        assert.deepEqual(atlas.technique, {
          id: 'AML.T0040', name: 'AI Model Inference API Access',
          catalog_object_id: '5ac1f849-523e-51bf-a1e9-1a97ab91cc91',
          citation_url: 'https://github.com/mitre-atlas/atlas-data/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/dist/v6/ATLAS-2026.11.yaml',
        });
        assert.equal(atlas.cases.length, 1);
        const modelCaseRead = await call<CaseRead>(api,
          `/api/v1/cases/${modelCase.case_id}`, 200);
        assert.deepEqual(atlas.cases[0], modelCaseRead);
        assert.deepEqual(atlas.cases[0].case, modelCase);
        assert.equal(atlas.cases[0].changes.length, 1);

        // A known technique with no fixture evidence returns an empty case list.
        const noEvidence = await call<CoverageTechniqueCasesRead>(api,
          '/api/v1/coverage?framework=attack-enterprise&technique=T1566', 200);
        assert.ok(Value.Check(CoverageTechniqueCasesRead, noEvidence), JSON.stringify(noEvidence));
        assert.equal(noEvidence.technique?.id, 'T1566');
        assert.deepEqual(noEvidence.cases, []);

        // A technique from the other catalog has no reference and no cases.
        for (const url of [
          '/api/v1/coverage?framework=atlas&technique=T1114.003',
          '/api/v1/coverage?framework=attack-enterprise&technique=AML.T0040',
        ]) {
          const cross = await call<CoverageTechniqueCasesRead>(api, url, 200);
          assert.ok(Value.Check(CoverageTechniqueCasesRead, cross), JSON.stringify(cross));
          assert.equal(cross.technique, null);
          assert.deepEqual(cross.cases, []);
        }
      });

      await t.test('coverage query returns nothing for unresolved, unlinked or unrelated mappings', async () => {
        const queryThroughApi = async (service: FrameworkCoverage,
          framework: 'attack-enterprise' | 'atlas', technique: string) => {
          const client = open(operator, service);
          return call<CoverageTechniqueCasesRead>(client,
            `/api/v1/coverage?framework=${framework}&technique=${technique}`, 200);
        };

        const unlinkedOnly = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [unlinkedBehavior],
          coverage: minimalCoverage([]),
        });
        const unlinked = await queryThroughApi(unlinkedOnly, 'attack-enterprise', 'T1114.003');
        assert.ok(Value.Check(CoverageTechniqueCasesRead, unlinked), JSON.stringify(unlinked));
        assert.equal(unlinked.technique?.id, 'T1114.003');
        assert.deepEqual(unlinked.cases, []);

        const unrelatedLinked = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [unrelatedCitationBehavior],
          coverage: minimalCoverage([{
            behavior_id: unrelatedCitationBehavior.behavior_id, case_id: commandCase.case_id,
          }]),
        });
        const unrelated = await queryThroughApi(unrelatedLinked, 'attack-enterprise', 'T1114.003');
        assert.deepEqual(unrelated.cases, []);
        const unrelatedCoverage = await unrelatedLinked.coverageFor(operator);
        assert.equal(row(unrelatedCoverage.views[0], 'TA0009').state, 'no_evidence_yet');
        assert.equal(unrelatedCoverage.views[0].unresolved_proposals.length, 1);

        const unresolvedLinked = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [unresolvedExecBehavior],
          coverage: minimalCoverage([{
            behavior_id: unresolvedExecBehavior.behavior_id, case_id: commandCase.case_id,
          }]),
        });
        const unresolved = await queryThroughApi(unresolvedLinked, 'atlas', 'AML.T0040');
        assert.equal(unresolved.technique?.id, 'AML.T0040');
        assert.deepEqual(unresolved.cases, []);

        const wrongRecordLinked = new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: [wrongRecordBehavior],
          coverage: minimalCoverage([{
            behavior_id: wrongRecordBehavior.behavior_id, case_id: commandCase.case_id,
          }]),
        });
        const wrongRecord = await queryThroughApi(wrongRecordLinked, 'attack-enterprise', 'T1114.003');
        assert.deepEqual(wrongRecord.cases, []);
      });

      await t.test('membership, foreign lab, unwired service, invalid query and writes fail closed; reads write nothing and viewer matches', async () => {
        const queryUrl = '/api/v1/coverage?framework=attack-enterprise&technique=T1114.003';
        const before = {
          cases: Number((await pool.query('SELECT count(*)::int AS n FROM cases')).rows[0].n),
          observations: Number((await pool.query('SELECT count(*)::int AS n FROM observations')).rows[0].n),
        };
        const view = await call<CoverageRead>(api, '/api/v1/coverage', 200);
        const viewerView = await call<CoverageRead>(reader, '/api/v1/coverage', 200);
        assert.deepEqual(viewerView, view);
        const queryView = await call<CoverageTechniqueCasesRead>(api, queryUrl, 200);
        const viewerQueryView = await call<CoverageTechniqueCasesRead>(reader, queryUrl, 200);
        assert.deepEqual(viewerQueryView, queryView);

        const forbidden = await noMembership.inject('/api/v1/coverage');
        assert.equal(forbidden.statusCode, 403);
        assert.deepEqual(forbidden.json(), { error: 'membership_required' });
        const forbiddenQuery = await noMembership.inject(queryUrl);
        assert.equal(forbiddenQuery.statusCode, 403);
        assert.deepEqual(forbiddenQuery.json(), { error: 'membership_required' });
        const foreign = await outsider.inject('/api/v1/coverage');
        assert.equal(foreign.statusCode, 404);
        assert.deepEqual(foreign.json(), { error: 'coverage_not_found' });
        const foreignQuery = await outsider.inject(queryUrl);
        assert.equal(foreignQuery.statusCode, 404);
        assert.deepEqual(foreignQuery.json(), { error: 'coverage_not_found' });
        const unavailable = await manual.inject('/api/v1/coverage');
        assert.equal(unavailable.statusCode, 503);
        assert.deepEqual(unavailable.json(), { error: 'coverage_unavailable' });
        const unavailableQuery = await manual.inject(queryUrl);
        assert.equal(unavailableQuery.statusCode, 503);
        assert.deepEqual(unavailableQuery.json(), { error: 'coverage_unavailable' });
        for (const url of [
          '/api/v1/coverage?framework=attack-enterprise',
          '/api/v1/coverage?technique=T1114.003',
          '/api/v1/coverage?framework=mitre&technique=T1114.003',
          '/api/v1/coverage?framework=attack-enterprise&technique=bad%20id',
          '/api/v1/coverage?framework=attack-enterprise&technique=T1114.003&extra=1',
        ]) {
          const invalid = await api.inject(url);
          assert.equal(invalid.statusCode, 422, url);
          assert.deepEqual(invalid.json(), { error: 'invalid_contract' }, url);
        }
        assert.equal((await manual.inject({ method: 'POST', url: '/api/v1/coverage' })).statusCode, 404);
        assert.equal((await api.inject({ method: 'PUT', url: '/api/v1/coverage' })).statusCode, 404);
        assert.equal((await api.inject({ method: 'POST', url: queryUrl })).statusCode, 404);
        assert.equal((await api.inject({ method: 'PUT', url: queryUrl })).statusCode, 404);
        assert.deepEqual({
          cases: Number((await pool.query('SELECT count(*)::int AS n FROM cases')).rows[0].n),
          observations: Number((await pool.query('SELECT count(*)::int AS n FROM observations')).rows[0].n),
        }, before);
      });

      await t.test('invalid local coverage fixture is rejected at construction', () => {
        const build = (coverage: unknown, fixtureBehaviors = behaviors) => new FrameworkCoverage({
          pool, labId: 'copperline', behaviors: fixtureBehaviors,
          coverage: coverage as CoverageFixture,
        });
        assert.throws(() => build(coverageFixture, [forwardingBehavior, forwardingBehavior]),
          /invalid_coverage_fixture/);
        assert.throws(() => new FrameworkCoverage({
          pool, labId: 'bad.lab', behaviors, coverage: coverageFixture,
        }), /invalid_coverage_fixture/);

        const badCases: Array<[string, unknown]> = [
          ['unknown telemetry tactic',
            { ...coverageFixture, telemetry: [{ framework: 'attack-enterprise', tactic_id: 'TA9999',
              sources: [{ source: 'gateway', fields: ['operation'] }] }] }],
          ['tactic from the other framework',
            { ...coverageFixture, telemetry: [{ framework: 'atlas', tactic_id: 'TA0009',
              sources: [{ source: 'gateway', fields: ['operation'] }] }] }],
          ['duplicate telemetry tactic', {
            ...coverageFixture,
            telemetry: [...coverageFixture.telemetry, coverageFixture.telemetry[1]],
          }],
          ['duplicate telemetry source',
            { ...coverageFixture, telemetry: [{ framework: 'attack-enterprise', tactic_id: 'TA0001',
              sources: [
                { source: 'gateway', fields: ['operation'] },
                { source: 'gateway', fields: ['result'] },
              ] }] }],
          ['duplicate telemetry field',
            { ...coverageFixture, telemetry: [{ framework: 'attack-enterprise', tactic_id: 'TA0001',
              sources: [{ source: 'gateway', fields: ['operation', 'operation'] }] }] }],
          ['unknown not-observable tactic',
            { ...coverageFixture, not_observable: [{ framework: 'atlas', tactic_id: 'AML.TA9999',
              reason: 'No telemetry.' }] }],
          ['duplicate not-observable tactic', {
            ...coverageFixture,
            not_observable: [...coverageFixture.not_observable, coverageFixture.not_observable[1]],
          }],
          ['telemetry and not-observable overlap', {
            ...coverageFixture,
            not_observable: [...coverageFixture.not_observable,
              { framework: 'attack-enterprise', tactic_id: 'TA0001', reason: 'Conflicts with telemetry.' }],
          }],
          ['not-observable conflicts with linked resolved detection', {
            ...coverageFixture,
            not_observable: [...coverageFixture.not_observable,
              { framework: 'attack-enterprise', tactic_id: 'TA0009', reason: 'Conflicts with detection.' }],
          }],
          ['duplicate case link behavior', {
            ...coverageFixture,
            case_links: [...coverageFixture.case_links, coverageFixture.case_links[0]],
          }],
          ['case link for unknown behavior', {
            ...coverageFixture,
            case_links: [{ behavior_id: 'behavior-missing', case_id: mailCase.case_id }],
          }],
          ['invalid case link id', {
            ...coverageFixture,
            case_links: [{ behavior_id: forwardingBehavior.behavior_id, case_id: 'bad.id' }],
          }],
          ['blank not-observable reason',
            { ...coverageFixture, not_observable: [{ framework: 'attack-enterprise', tactic_id: 'TA0001',
              reason: '   ' }] }],
          ['missing not-observable field', { telemetry: [] }],
          ['extra fixture property', { ...coverageFixture, note: 'extra' }],
          ['null coverage', null],
        ];
        for (const [name, bad] of badCases) {
          assert.throws(() => build(bad), /invalid_coverage_fixture/, name);
        }
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
