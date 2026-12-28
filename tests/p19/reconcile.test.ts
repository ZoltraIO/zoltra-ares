import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { P19ReconciliationRead } from '../../packages/contracts/p19.js';
import { reconciliationRead } from '../../packages/p19/reconcile.js';
import {
  DEPLOYED_OPERATIONS, TACTIC_BUILDABILITY, buildabilityFor, isDeployedOperation,
  producerMatches, validateBuildability,
} from '../../packages/p07/buildability.js';
import { LAB_DETECTORS } from '../../packages/p07/lab-coverage.js';
import { atlasTactics, attackTactics } from '../../packages/p07/catalog-data.js';

test('P19 predicate reconciliation covers all 19 reviewed detectors with deployed-source facts', () => {
  const read = reconciliationRead();
  assert.equal(Value.Check(P19ReconciliationRead, read), true);
  assert.equal(read.rows.length, 19);
  assert.equal(read.rows.length, LAB_DETECTORS.length);
  const counts = read.counts;
  assert.equal(counts.total, 19);
  assert.equal(counts.source_absent + counts.missing_field + counts.incompatible_predicate +
    counts.disconnected_consumer, counts.total);
  assert.deepEqual(counts, {
    source_absent: 9, missing_field: 9, incompatible_predicate: 1, disconnected_consumer: 0, total: 19,
  });
  const behaviorIds = read.rows.map((row) => row.behavior_id);
  assert.equal(new Set(behaviorIds).size, behaviorIds.length);
  assert.deepEqual(behaviorIds, LAB_DETECTORS.map((detector) => detector.behavior_id));
  for (const row of read.rows) {
    const detector = LAB_DETECTORS.find((entry) => entry.behavior_id === row.behavior_id)!;
    assert.equal(row.framework, detector.framework);
    assert.equal(row.technique_id, detector.technique_id);
    assert.equal(row.tactic_id, detector.tactic_id);
    assert.equal(row.source, detector.source);
    assert.deepEqual(row.match, detector.match);
    assert.ok(row.gaps.length >= 1);
    assert.ok(row.detail.length > 0 && row.detail.includes('%') === false);
    assert.equal(row.deployed_source_present, row.deployed_operations.length > 0);
    for (const operation of row.deployed_operations) {
      assert.ok(DEPLOYED_OPERATIONS.some((entry) =>
        entry.source === operation.source && entry.operation === operation.operation &&
        entry.mode === operation.mode));
    }
    if (row.classification === 'source_absent') {
      assert.equal(row.deployed_source_present, false);
    } else {
      assert.equal(row.deployed_source_present, true);
    }
  }
  const erp = read.rows.find((row) => row.behavior_id === 'enterprise-data-manipulation')!;
  assert.equal(erp.classification, 'incompatible_predicate');
  assert.equal(erp.deployed_operations.some((entry) =>
    entry.source === 'erp' && entry.operation === 'erp.purchase_invoice.revision_recorded'), true);
  assert.ok(erp.gaps.some((gap) => gap.kind === 'predicate_semantics' && gap.name === 'snapshot_not_change_event'));
  assert.ok(erp.gaps.some((gap) => gap.name === 'erp.invoice.amount_modified'));
  assert.ok(erp.gaps.some((gap) => gap.name === 'readback'));
  const agentRows = read.rows.filter((row) => row.source === 'ai-agent');
  assert.ok(agentRows.length > 0);
  for (const row of agentRows) {
    assert.equal(row.deployed_operations.some((entry) => entry.operation === 'agent.work_step.'), true);
  }
});

test('P19 buildable floor names a producer and required fields for every pinned tactic without filling cells', () => {
  validateBuildability();
  assert.equal(TACTIC_BUILDABILITY.length, 31);
  for (const framework of ['attack-enterprise', 'atlas'] as const) {
    const tactics = framework === 'attack-enterprise' ? attackTactics : atlasTactics;
    const rows = TACTIC_BUILDABILITY.filter((entry) => entry.framework === framework);
    assert.equal(rows.length, tactics.length);
    assert.deepEqual(rows.map((entry) => entry.tactic_id).sort(), tactics.map((tactic) => tactic.id).sort());
  }
  assert.equal(TACTIC_BUILDABILITY.filter((entry) => entry.framework === 'attack-enterprise').length, 15);
  assert.equal(TACTIC_BUILDABILITY.filter((entry) => entry.framework === 'atlas').length, 16);
  for (const spec of TACTIC_BUILDABILITY) {
    assert.equal(buildabilityFor(spec.framework, spec.tactic_id), spec);
    assert.ok(!spec.note.includes('%'));
    if (spec.producer === null) {
      assert.deepEqual(spec.required_fields, []);
      continue;
    }
    assert.ok(spec.required_fields.length > 0);
    assert.ok(isDeployedOperation(spec.producer.source, spec.producer.operation) ||
      DEPLOYED_OPERATIONS.some((entry) => entry.source === spec.producer!.source &&
        producerMatches(spec.producer, entry.operation)));
  }
  assert.equal(producerMatches({ operation: 'agent.work_step.', mode: 'prefix' }, 'agent.work_step.resolve'), true);
  assert.equal(producerMatches({ operation: 'agent.work_step.', mode: 'prefix' }, 'agent.tool_decision.recorded'), false);
  assert.equal(isDeployedOperation('erp', 'erp.purchase_invoice.revision_recorded'), true);
  assert.equal(isDeployedOperation('erp', 'erp.invoice.amount_modified'), false);
  assert.equal(isDeployedOperation('ai-gateway', 'model.inference.requested'), false);
  assert.equal(isDeployedOperation('ai-agent', 'agent.product_request.recorded'), true);
  assert.equal(isDeployedOperation('ai-agent', 'agent.assignment.recorded'), true);
  assert.equal(isDeployedOperation('ai-agent', 'agent.tool_decision.recorded'), true);
  assert.equal(isDeployedOperation('ai-agent', 'agent.action.recorded'), true);
  assert.equal(isDeployedOperation('settlement', 'settlement.payment_result'), true);
  const atlasNull = TACTIC_BUILDABILITY.filter((entry) => entry.framework === 'atlas' && entry.producer === null)
    .map((entry) => entry.tactic_id).sort();
  assert.deepEqual(atlasNull, [
    'AML.TA0000', 'AML.TA0001', 'AML.TA0002', 'AML.TA0003', 'AML.TA0006', 'AML.TA0007',
    'AML.TA0013', 'AML.TA0014', 'AML.TA0015',
  ]);
  assert.throws(() => buildabilityFor('atlas', 'AML.TA9999'));
});
