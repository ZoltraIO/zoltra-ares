import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { disposableLab, operator, viewer } from '../../apps/api/synthetic.js';
import { BehaviorMappingRead, type ObservedBehaviorFixture } from '../../packages/contracts/p07.js';
import {
  atlasTactics, atlasTechniques, attackTactics, attackTechniques, pinnedCatalogs,
} from '../../packages/p07/catalog-data.js';
import { FrameworkMappings } from '../../packages/p07/mappings.js';

const forwardingBehavior: ObservedBehaviorFixture = {
  behavior_id: 'behavior-support-mail-forwarding',
  summary: 'A new external forwarding rule was recorded on the support mailbox.',
  evidence: [{
    ref: 'ev-mail-forwarding-rule-1', source: 'support', occurred_at: '2026-12-22T06:00:00Z',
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
    evidence_refs: ['ev-mail-forwarding-rule-1'],
    observed_fields: ['operation', 'object', 'result', 'forward_to'],
    citations: [
      { evidence_ref: 'ev-mail-forwarding-rule-1', field: 'operation', value: 'mail.forwarding_rule.created' },
      { evidence_ref: 'ev-mail-forwarding-rule-1', field: 'object', value: 'support-mailbox' },
      { evidence_ref: 'ev-mail-forwarding-rule-1', field: 'result', value: 'recorded' },
      { evidence_ref: 'ev-mail-forwarding-rule-1', field: 'forward_to', value: 'external-drop@example.invalid' },
    ],
    why: 'The record shows a forwarding rule created on the support mailbox, matching Email Forwarding Rule under Collection.',
  }, {
    framework: 'atlas', release: 'v2026.11',
    technique_id: 'AML.T0040', tactic_id: 'AML.TA0000',
    evidence_refs: ['ev-mail-forwarding-rule-1'], observed_fields: ['model_endpoint_access'],
    citations: [
      { evidence_ref: 'ev-mail-forwarding-rule-1', field: 'model_endpoint_access', value: 'declared' },
    ],
    why: 'Proposed AI model access mapping; the record has no observed model access field.',
  }],
};

const atlasBehavior: ObservedBehaviorFixture = {
  behavior_id: 'behavior-model-endpoint-access',
  summary: 'A service identity called the model inference endpoint and received a completion.',
  evidence: [{
    ref: 'ev-model-access-1', source: 'gateway', occurred_at: '2026-12-22T06:05:00Z',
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
    evidence_refs: ['ev-model-access-1'], observed_fields: ['operation', 'object', 'result'],
    citations: [
      { evidence_ref: 'ev-model-access-1', field: 'operation', value: 'model.inference.requested' },
      { evidence_ref: 'ev-model-access-1', field: 'object', value: 'model-endpoint' },
      { evidence_ref: 'ev-model-access-1', field: 'result', value: 'completed' },
    ],
    why: 'The gateway record shows an inference request completing against the model endpoint.',
  }],
};

const noProposalBehavior: ObservedBehaviorFixture = {
  behavior_id: 'behavior-unmapped-note',
  summary: 'An informational mailbox setting change was recorded with no catalog mapping proposed.',
  evidence: [{
    ref: 'ev-info-note-1', source: 'support', occurred_at: '2026-12-22T06:10:00Z',
    fields: [{ name: 'operation', value: 'mailbox.setting.changed' }],
  }],
  proposals: [],
};

type Client = ReturnType<typeof manualApi>;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

test('P07 pinned catalog index and local read-only mapping view', async (t) => {
  await t.test('pinned official catalog releases derive the expected active tactics and techniques', () => {
    assert.equal(pinnedCatalogs.length, 2);
    const attack = pinnedCatalogs.find((entry) => entry.framework === 'attack-enterprise');
    const atlas = pinnedCatalogs.find((entry) => entry.framework === 'atlas');
    assert.ok(attack && atlas);
    assert.equal(attack.release, 'v20.1');
    assert.equal(attack.format, 'STIX 2.1');
    assert.equal(attack.source_sha256, '539a843a7b53ed9749740b2123dddae3726b1a4831841c32aca740b011b910b5');
    assert.equal(attack.source_bytes, 55277605);
    assert.equal(attack.tactic_count, 15);
    assert.equal(attack.technique_count, 718);
    assert.equal(attack.collection_version, '20.1');
    assert.equal(atlas.release, 'v2026.11');
    assert.equal(atlas.format, '6.2.0');
    assert.equal(atlas.source_sha256, 'e35c866d6a8758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce');
    assert.equal(atlas.source_bytes, 1277908);
    assert.equal(atlas.tactic_count, 16);
    assert.equal(atlas.technique_count, 235);
    assert.equal(atlas.collection_version, '2026.11');
    assert.equal(attackTactics.length, 15);
    assert.equal(atlasTactics.length, 16);
    assert.match(attack.notice,
      /© 2026 The MITRE Corporation\. This work is reproduced and distributed with the permission of The MITRE Corporation\./);
    assert.match(atlas.notice, /Apache License, Version 2\.0/);
    // Citation links resolve to the pinned release: ATT&CK's versioned v20
    // pages (labeled v20.1) and the ATLAS release commit file.
    assert.ok(attackTactics.every((entry) =>
      entry.citation_url?.startsWith('https://attack.mitre.org/versions/v20/')));
    assert.ok(attackTechniques.every((entry) =>
      entry.citation_url?.startsWith('https://attack.mitre.org/versions/v20/')));
    assert.ok(atlasTactics.every((entry) =>
      entry.citation_url?.includes('/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/')));
    assert.ok(atlasTechniques.every((entry) =>
      entry.citation_url?.includes('/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/')));

    const forwarding = attackTechniques.find((entry) => entry.id === 'T1114.003');
    assert.deepEqual(forwarding, {
      id: 'T1114.003', name: 'Email Forwarding Rule',
      catalog_object_id: 'attack-pattern--7d77a07d-02fe-4e88-8bd9-e9c008c01bf0',
      citation_url: 'https://attack.mitre.org/versions/v20/techniques/T1114/003/',
      tactics: ['TA0009'],
    });
    assert.deepEqual(attackTactics.find((entry) => entry.id === 'TA0009'), {
      id: 'TA0009', name: 'Collection', shortname: 'collection',
      catalog_object_id: 'x-mitre-tactic--d108ce10-2419-4cf9-a774-46161d6c6cfe',
      citation_url: 'https://attack.mitre.org/versions/v20/tactics/TA0009/',
    });
    const modelAccess = atlasTechniques.find((entry) => entry.id === 'AML.T0040');
    assert.equal(modelAccess?.name, 'AI Model Inference API Access');
    assert.equal(modelAccess?.catalog_object_id, '5ac1f849-523e-51bf-a1e9-1a97ab91cc91');
    assert.deepEqual(modelAccess?.tactics, ['AML.TA0000']);
    assert.equal(atlasTactics.find((entry) => entry.id === 'AML.TA0000')?.name, 'AI Model Access');
    assert.equal(atlasTechniques.find((entry) => entry.id === 'AML.T9999'), undefined);
    assert.equal(attackTechniques.find((entry) => entry.id === 'T1114.999'), undefined);
  });

  await disposableLab(async (store, pool) => {
    const mappings = new FrameworkMappings({
      pool, labId: 'copperline', behaviors: [forwardingBehavior, atlasBehavior, noProposalBehavior],
    });
    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1], service?: FrameworkMappings) => {
      const client = manualApi(store, actor, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, service);
      clients.push(client);
      return client;
    };
    const api = open(operator, mappings);
    const reader = open(viewer, mappings);
    const outsider = open({ labId: 'other-lab', principalId: 'outsider' }, mappings);
    const noMembership = open({ labId: 'copperline', principalId: 'outsider' }, mappings);
    const manual = open(operator);

    try {
      await t.test('one observed behavior returns one resolved mapping with version, object IDs and evidence and one unresolved mapping', async () => {
        const before = {
          cases: Number((await pool.query('SELECT count(*)::int AS n FROM cases')).rows[0].n),
          observations: Number((await pool.query('SELECT count(*)::int AS n FROM observations')).rows[0].n),
        };
        const view = await call<BehaviorMappingRead>(api,
          '/api/v1/frameworks/behaviors/behavior-support-mail-forwarding', 200);
        assert.ok(Value.Check(BehaviorMappingRead, view), JSON.stringify(view));
        assert.equal(view.v, '1.0');
        assert.equal(view.lab_id, 'copperline');
        assert.equal(view.behavior_id, 'behavior-support-mail-forwarding');
        assert.equal(view.summary, forwardingBehavior.summary);
        assert.deepEqual(view.evidence, forwardingBehavior.evidence);
        assert.deepEqual(view.catalogs.map((entry) => [entry.framework, entry.release, entry.source_sha256]), [
          ['attack-enterprise', 'v20.1', '539a843a7b53ed9749740b2123dddae3726b1a4831841c32aca740b011b910b5'],
          ['atlas', 'v2026.11', 'e35c866d6a8758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce'],
        ]);
        assert.equal(view.mappings.length, 2);

        const [supportedView, unsupportedView] = view.mappings;
        assert.equal(supportedView.state, 'resolved');
        assert.equal(unsupportedView.state, 'unresolved');
        if (supportedView.state !== 'resolved' || unsupportedView.state !== 'unresolved')
          throw new Error('unexpected mapping states');
        const supported = supportedView;
        const unsupported = unsupportedView;
        assert.equal(supported.framework, 'attack-enterprise');
        assert.equal(supported.release, 'v20.1');
        assert.deepEqual(supported.primary_technique, {
          id: 'T1114.003', name: 'Email Forwarding Rule',
          catalog_object_id: 'attack-pattern--7d77a07d-02fe-4e88-8bd9-e9c008c01bf0',
          citation_url: 'https://attack.mitre.org/versions/v20/techniques/T1114/003/',
        });
        assert.deepEqual(supported.tactic, {
          id: 'TA0009', name: 'Collection',
          catalog_object_id: 'x-mitre-tactic--d108ce10-2419-4cf9-a774-46161d6c6cfe',
          citation_url: 'https://attack.mitre.org/versions/v20/tactics/TA0009/',
        });
        assert.deepEqual(supported.evidence_refs, ['ev-mail-forwarding-rule-1']);
        assert.deepEqual(supported.observed_fields, ['operation', 'object', 'result', 'forward_to']);
        assert.deepEqual(supported.citations, forwardingBehavior.proposals[0].citations);
        assert.match(supported.why, /forwarding rule/i);

        assert.equal(unsupported.framework, 'atlas');
        assert.equal(unsupported.release, 'v2026.11');
        assert.deepEqual(unsupported, {
          state: 'unresolved', framework: 'atlas', release: 'v2026.11',
          reason: 'observed_field_missing',
          proposed_technique_id: 'AML.T0040', proposed_tactic_id: 'AML.TA0000',
          evidence_refs: ['ev-mail-forwarding-rule-1'], observed_fields: ['model_endpoint_access'],
          citations: forwardingBehavior.proposals[1].citations,
        });

        const viewerView = await call<BehaviorMappingRead>(reader,
          '/api/v1/frameworks/behaviors/behavior-support-mail-forwarding', 200);
        assert.deepEqual(viewerView, view);
        assert.deepEqual({
          cases: Number((await pool.query('SELECT count(*)::int AS n FROM cases')).rows[0].n),
          observations: Number((await pool.query('SELECT count(*)::int AS n FROM observations')).rows[0].n),
        }, before);
      });

      await t.test('a supported ATLAS proposal resolves against the pinned ATLAS release and its achieves tactic relation', async () => {
        const atlasView = await call<BehaviorMappingRead>(api,
          '/api/v1/frameworks/behaviors/behavior-model-endpoint-access', 200);
        assert.ok(Value.Check(BehaviorMappingRead, atlasView));
        assert.equal(atlasView.mappings.length, 1);
        const [mappingView] = atlasView.mappings;
        assert.equal(mappingView.state, 'resolved');
        if (mappingView.state !== 'resolved') throw new Error('unexpected mapping state');
        const mapping = mappingView;
        assert.equal(mapping.framework, 'atlas');
        assert.equal(mapping.release, 'v2026.11');
        assert.equal(mapping.primary_technique.id, 'AML.T0040');
        assert.equal(mapping.primary_technique.name, 'AI Model Inference API Access');
        assert.equal(mapping.primary_technique.catalog_object_id, '5ac1f849-523e-51bf-a1e9-1a97ab91cc91');
        assert.match(mapping.primary_technique.citation_url, /^https:\/\/github\.com\/mitre-atlas\/atlas-data\/blob\/1d789c/);
        assert.equal(mapping.tactic.id, 'AML.TA0000');
        assert.equal(mapping.tactic.name, 'AI Model Access');
        assert.deepEqual(mapping.observed_fields, ['operation', 'object', 'result']);
        assert.deepEqual(mapping.citations, atlasBehavior.proposals[0].citations);
      });

      await t.test('a behavior with no proposed mapping returns both catalog pins and no mappings', async () => {
        const none = await call<BehaviorMappingRead>(api,
          '/api/v1/frameworks/behaviors/behavior-unmapped-note', 200);
        assert.ok(Value.Check(BehaviorMappingRead, none), JSON.stringify(none));
        assert.equal(none.mappings.length, 0);
        assert.equal(none.catalogs.length, 2);
        assert.deepEqual(none.evidence, noProposalBehavior.evidence);
      });

      await t.test('membership, foreign lab, unknown behavior, invalid id and unwired service fail closed', async () => {
        assert.equal((await noMembership.inject('/api/v1/frameworks/behaviors/behavior-support-mail-forwarding')).statusCode, 403);
        assert.equal((await outsider.inject('/api/v1/frameworks/behaviors/behavior-support-mail-forwarding')).statusCode, 404);
        assert.equal((await api.inject('/api/v1/frameworks/behaviors/behavior-missing')).statusCode, 404);
        assert.equal((await api.inject('/api/v1/frameworks/behaviors/bad.id')).statusCode, 422);
        const unavailable = await manual.inject('/api/v1/frameworks/behaviors/behavior-support-mail-forwarding');
        assert.equal(unavailable.statusCode, 503);
        assert.deepEqual(unavailable.json(), { error: 'mappings_unavailable' });
        assert.equal((await manual.inject({
          method: 'POST', url: '/api/v1/frameworks/behaviors/behavior-support-mail-forwarding',
        })).statusCode, 404);
      });

      await t.test('resolver leaves each unsupported mapping unresolved without a resolved technique or tactic', async () => {
        const variant = (
          proposal: ObservedBehaviorFixture['proposals'][number],
          base: ObservedBehaviorFixture = forwardingBehavior,
        ): ObservedBehaviorFixture => ({
          ...base, behavior_id: 'behavior-variant', proposals: [proposal],
        });
        const forwardingProposal = forwardingBehavior.proposals[0];
        const unrelatedEvidence: ObservedBehaviorFixture = {
          behavior_id: 'behavior-unrelated-evidence',
          summary: 'A service command was recorded.',
          evidence: [{
            ref: 'ev-command-unrelated-1', source: 'gateway', occurred_at: '2026-12-22T06:20:00Z',
            fields: [
              { name: 'operation', value: 'command.requested' },
              { name: 'result', value: 'recorded' },
            ],
          }],
          proposals: [],
        };
        const unrelatedProposal: ObservedBehaviorFixture['proposals'][number] = {
          framework: 'attack-enterprise', release: 'v20.1',
          technique_id: 'T1114.003', tactic_id: 'TA0009',
          evidence_refs: ['ev-command-unrelated-1'], observed_fields: ['operation', 'result'],
          citations: [
            { evidence_ref: 'ev-command-unrelated-1', field: 'operation', value: 'command.requested' },
            { evidence_ref: 'ev-command-unrelated-1', field: 'result', value: 'recorded' },
          ],
          why: 'The record has an operation and result field, but not a forwarding-rule creation.',
        };
        const ruleMissingProposal: ObservedBehaviorFixture['proposals'][number] = {
          framework: 'attack-enterprise', release: 'v20.1',
          technique_id: 'T1566', tactic_id: 'TA0001',
          evidence_refs: ['ev-mail-forwarding-rule-1'], observed_fields: ['operation'],
          citations: [
            { evidence_ref: 'ev-mail-forwarding-rule-1', field: 'operation', value: 'mail.forwarding_rule.created' },
          ],
          why: 'A plausible catalog pair with no reviewed local support predicate in this slice.',
        };
        const cases: Array<[string, ObservedBehaviorFixture['proposals'][number], string,
          ObservedBehaviorFixture?]> = [
          ['release', { ...forwardingProposal, release: 'v19.0' }, 'catalog_release_mismatch'],
          ['technique', { ...forwardingProposal, technique_id: 'T9999' }, 'technique_not_in_pinned_catalog'],
          ['tactic', { ...forwardingProposal, tactic_id: 'TA9999' }, 'tactic_not_in_pinned_catalog'],
          ['mismatch', { ...forwardingProposal, tactic_id: 'TA0010' }, 'tactic_technique_mismatch'],
          ['evidence', { ...forwardingProposal, evidence_refs: ['ev-missing'] }, 'evidence_ref_missing'],
          ['field', { ...forwardingBehavior.proposals[1], observed_fields: ['model_endpoint_access'] }, 'observed_field_missing'],
          ['citation proposal mismatch', {
            ...forwardingProposal,
            citations: forwardingProposal.citations.filter((entry) => entry.field !== 'forward_to'),
          }, 'citation_proposal_mismatch'],
          ['cited value mismatch', {
            ...forwardingProposal,
            citations: forwardingProposal.citations.map((entry) => entry.field === 'operation'
              ? { ...entry, value: 'mail.forwarding_rule.deleted' } : entry),
          }, 'cited_value_mismatch'],
          ['citation support rule missing', ruleMissingProposal, 'citation_support_rule_missing'],
          ['citation does not support technique', unrelatedProposal, 'citation_does_not_support_technique',
            unrelatedEvidence],
        ];
        for (const [name, proposal, reason, base] of cases) {
          const service = new FrameworkMappings({ pool, labId: 'copperline', behaviors: [variant(proposal, base)] });
          const response = await open(operator, service).inject('/api/v1/frameworks/behaviors/behavior-variant');
          assert.equal(response.statusCode, 200, name);
          const view = response.json<BehaviorMappingRead>();
          assert.ok(Value.Check(BehaviorMappingRead, view), name);
          assert.equal(view.mappings[0].state, 'unresolved', name);
          if (view.mappings[0].state === 'unresolved') {
            assert.equal(view.mappings[0].reason, reason, name);
            assert.equal('primary_technique' in view.mappings[0], false, name);
            assert.equal('tactic' in view.mappings[0], false, name);
          }
        }
      });

      await t.test('invalid local mapping fixture is rejected at construction', () => {
        assert.throws(() => new FrameworkMappings({
          pool, labId: 'copperline',
          behaviors: [{ ...forwardingBehavior, proposals: [forwardingBehavior.proposals[0], forwardingBehavior.proposals[0]] }],
        }), /invalid_mapping_fixture/);
        assert.throws(() => new FrameworkMappings({
          pool, labId: 'copperline', behaviors: [forwardingBehavior, forwardingBehavior],
        }), /invalid_mapping_fixture/);
        assert.throws(() => new FrameworkMappings({
          pool, labId: 'bad.lab', behaviors: [forwardingBehavior],
        }), /invalid_mapping_fixture/);
        assert.throws(() => new FrameworkMappings({
          pool, labId: 'copperline',
          behaviors: [{ ...forwardingBehavior, evidence: [] }],
        }), /invalid_mapping_fixture/);
        assert.throws(() => new FrameworkMappings({
          pool, labId: 'copperline',
          behaviors: [{
            ...forwardingBehavior,
            proposals: [{
              ...forwardingBehavior.proposals[0],
              citations: [forwardingBehavior.proposals[0].citations[0], forwardingBehavior.proposals[0].citations[0]],
            }],
          }],
        }), /invalid_mapping_fixture/);
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
