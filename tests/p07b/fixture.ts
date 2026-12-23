// Browser-test fixture for the local coverage screen. It seeds the P05B manual invoice case so the
// console loads, plus local synthetic P07 fixture records, cases and behavior fixtures (fixture-only,
// not qualifying coverage), and serves an allowlisted subset of the manual API. Only reads reach the
// API: the coverage route, its framework/technique query and the P05B routes the console already uses.
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator } from '../../apps/api/synthetic.js';
import { CaseSnapshot, Subject, type SimulatedEpisodeRecord } from '../../packages/contracts/v1.js';
import type { CoverageFixture } from '../../packages/contracts/p07-coverage.js';
import type { ObservedBehaviorFixture } from '../../packages/contracts/p07.js';
import { FrameworkCoverage } from '../../packages/p07/coverage.js';

const Request = Type.Object({
  method: Type.Union([Type.Literal('GET'), Type.Literal('POST')]),
  path: Type.String({ minLength: 1, maxLength: 512 }),
  body: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });
const fixedIdentity = Object.freeze({ ...operator });
const coveragePath = '/api/v1/coverage';
const evidencePath = '/api/v1/evidence';
const allowedSearchKeys = ['org_id', 'source', 'native_invoice_id'] as const;
const allowedCoverageKeys = ['framework', 'technique'] as const;

export type FixtureReply = { status: number; body: unknown };
const badRequest = () => ({ status: 422, body: { error: 'fixture_invalid_request' } });
const notAllowed = () => ({ status: 404, body: { error: 'fixture_route_not_allowed' } });

export interface Fixture {
  dispatch(request: unknown): Promise<FixtureReply>;
}

const episode = (base: Omit<SimulatedEpisodeRecord, 'v' | 'source_revision' | 'record_kind'>): SimulatedEpisodeRecord =>
  ({ v: '1.0', source_revision: 1, record_kind: 'simulated_episode_source', ...base });

const mailRecord = episode({
  subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'episode-mail-0001' },
  native_id: 'episode-mail-1', occurred_at: '2026-12-22T06:00:00Z',
  actor: 'svc-helpdesk-automation', actor_kind: 'service',
  operation: 'mail.forwarding_rule.created', result: 'recorded',
  facts: { object: 'support-mailbox', forward_to: 'external-drop@example.invalid' },
});
const modelRecord = episode({
  subject: { org_id: 'org-a', source: 'gateway', native_invoice_id: 'episode-model-0001' },
  native_id: 'episode-model-1', occurred_at: '2026-12-22T06:05:00Z',
  actor: 'svc-agent', actor_kind: 'service',
  operation: 'model.inference.requested', result: 'completed',
  facts: { object: 'model-endpoint' },
});
const commandRecord = episode({
  subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'episode-command-0001' },
  native_id: 'episode-command-1', occurred_at: '2026-12-22T06:20:00Z',
  actor: 'svc-agent', actor_kind: 'service',
  operation: 'command.requested', result: 'recorded',
  facts: { object: 'support-host' },
});

function behaviorsFor(mail: string, model: string, command: string): ObservedBehaviorFixture[] {
  const forwardingFields = [
    { name: 'operation', value: 'mail.forwarding_rule.created' },
    { name: 'actor', value: 'svc-helpdesk-automation' },
    { name: 'object', value: 'support-mailbox' },
    { name: 'result', value: 'recorded' },
    { name: 'forward_to', value: 'external-drop@example.invalid' },
  ];
  const forwardingCitations = (ref: string) => [
    { evidence_ref: ref, field: 'operation', value: 'mail.forwarding_rule.created' },
    { evidence_ref: ref, field: 'object', value: 'support-mailbox' },
    { evidence_ref: ref, field: 'result', value: 'recorded' },
    { evidence_ref: ref, field: 'forward_to', value: 'external-drop@example.invalid' },
  ];
  const forwardingProposal = {
    framework: 'attack-enterprise' as const, release: 'v20.1',
    technique_id: 'T1114.003', tactic_id: 'TA0009',
    evidence_refs: [mail], observed_fields: ['operation', 'object', 'result', 'forward_to'],
    citations: forwardingCitations(mail),
    why: 'The record shows a forwarding rule created on the support mailbox, matching Email Forwarding Rule under Collection.',
  };
  const commandEvidence = {
    ref: command, source: 'support', occurred_at: commandRecord.occurred_at,
    fields: [{ name: 'operation', value: 'command.requested' }, { name: 'result', value: 'recorded' }],
  };
  const commandCitations = [
    { evidence_ref: command, field: 'operation', value: 'command.requested' },
    { evidence_ref: command, field: 'result', value: 'recorded' },
  ];
  return [{
    behavior_id: 'behavior-support-mail-forwarding',
    summary: 'A new external forwarding rule was recorded on the support mailbox.',
    evidence: [{ ref: mail, source: 'support', occurred_at: mailRecord.occurred_at, fields: forwardingFields }],
    proposals: [forwardingProposal, {
      framework: 'atlas', release: 'v2026.11', technique_id: 'AML.T0040', tactic_id: 'AML.TA0000',
      evidence_refs: [mail], observed_fields: ['model_endpoint_access'],
      citations: [{ evidence_ref: mail, field: 'model_endpoint_access', value: 'declared' }],
      why: 'Proposed AI model access mapping; the record has no observed model access field.',
    }],
  }, {
    behavior_id: 'behavior-model-endpoint-access',
    summary: 'A service identity called the model inference endpoint and received a completion.',
    evidence: [{
      ref: model, source: 'gateway', occurred_at: modelRecord.occurred_at,
      fields: [
        { name: 'operation', value: 'model.inference.requested' },
        { name: 'actor', value: 'svc-agent' },
        { name: 'object', value: 'model-endpoint' },
        { name: 'result', value: 'completed' },
      ],
    }],
    proposals: [{
      framework: 'atlas', release: 'v2026.11', technique_id: 'AML.T0040', tactic_id: 'AML.TA0000',
      evidence_refs: [model], observed_fields: ['operation', 'object', 'result'],
      citations: [
        { evidence_ref: model, field: 'operation', value: 'model.inference.requested' },
        { evidence_ref: model, field: 'object', value: 'model-endpoint' },
        { evidence_ref: model, field: 'result', value: 'completed' },
      ],
      why: 'The gateway record shows an inference request completing against the model endpoint.',
    }],
  }, {
    behavior_id: 'behavior-mail-forwarding-unlinked',
    summary: 'A resolved forwarding-rule mapping that has no persisted investigation case link.',
    evidence: [{ ref: mail, source: 'support', occurred_at: mailRecord.occurred_at, fields: forwardingFields }],
    proposals: [structuredClone(forwardingProposal)],
  }, {
    behavior_id: 'behavior-execution-unresolved',
    summary: 'A service command was recorded without a confirmed technique match.',
    evidence: [commandEvidence],
    proposals: [{
      framework: 'atlas', release: 'v2026.11', technique_id: 'AML.T0040', tactic_id: 'AML.TA0005',
      evidence_refs: [command], observed_fields: ['operation', 'result'], citations: commandCitations,
      why: 'Proposed Execution mapping; AML.T0040 does not achieve AML.TA0005 in the pinned catalog.',
    }],
  }, {
    behavior_id: 'behavior-unrelated-citation',
    summary: 'A service command citation proposed as an Email Forwarding Rule mapping.',
    evidence: [structuredClone(commandEvidence)],
    proposals: [{
      framework: 'attack-enterprise', release: 'v20.1', technique_id: 'T1114.003', tactic_id: 'TA0009',
      evidence_refs: [command], observed_fields: ['operation', 'result'], citations: structuredClone(commandCitations),
      why: 'The cited fields exist, but the observed operation is not a forwarding-rule creation.',
    }],
  }, {
    behavior_id: 'behavior-forwarding-wrong-record',
    summary: 'A forwarding-rule fixture pointing at a persisted record with different fields.',
    evidence: [{
      ref: command, source: 'support', occurred_at: commandRecord.occurred_at,
      fields: forwardingFields.map((field) => field.name === 'actor' ? { ...field, value: 'svc-agent' } : field),
    }],
    proposals: [{
      ...structuredClone(forwardingProposal), evidence_refs: [command], citations: forwardingCitations(command),
      why: 'The fixture claims a forwarding-rule creation, but the persisted record is a command request.',
    }],
  }];
}

export async function withCoverageFixture<T>(run: (fixture: Fixture) => Promise<T>): Promise<T> {
  return disposableLab(async (store, pool) => {
    const seeded = await store.ingest(connector, invoice('org-a', 18200));
    await pool.query(`
      INSERT INTO connector_scopes VALUES
        ('copperline','p07-fixture','org-a','support'),
        ('copperline','p07-fixture','org-a','gateway')`);
    const episodes = { labId: 'copperline', connectorId: 'p07-fixture' };
    const mail = await store.ingest(episodes, mailRecord);
    const model = await store.ingest(episodes, modelRecord);
    const command = await store.ingest(episodes, commandRecord);
    const open = async (request_id: string, evidence_ref: string) =>
      store.changeCase(operator, { v: '1.0', request_id, evidence_ref });
    const mailCase = await open('p07b-mail-case', mail.ref);
    const modelCase = await open('p07b-model-case', model.ref);
    const commandCase = await open('p07b-command-case', command.ref);

    const behaviors = behaviorsFor(mail.ref, model.ref, command.ref);
    const coverage: CoverageFixture = {
      telemetry: [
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
        { behavior_id: 'behavior-support-mail-forwarding', case_id: mailCase.case_id },
        { behavior_id: 'behavior-model-endpoint-access', case_id: modelCase.case_id },
        { behavior_id: 'behavior-forwarding-wrong-record', case_id: commandCase.case_id },
      ],
    };
    const api = manualApi(store, fixedIdentity, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      new FrameworkCoverage({ pool, labId: 'copperline', behaviors, coverage }));
    try {
      const opened = await api.inject({ method: 'POST', url: '/api/v1/cases', payload: {
        v: '1.0', request_id: 'harness-open', evidence_ref: seeded.ref,
      } });
      const snapshot: unknown = opened.json();
      if (opened.statusCode !== 201 || !Value.Check(CaseSnapshot, snapshot))
        throw new Error('Could not seed the manual case');
      const casePath = `/api/v1/cases/${snapshot.case_id}`;
      const observationPath = `/api/v1/observations/${seeded.ref}`;

      const send = async (options: Parameters<typeof api.inject>[0]): Promise<FixtureReply> => {
        const reply = await api.inject(options);
        return { status: reply.statusCode, body: reply.json<unknown>() };
      };

      // Driver-only row counts, so a run can show the coverage screen wrote nothing. The browser
      // harness never forwards this path from the page.
      const counts = async (): Promise<FixtureReply> => {
        const { rows: [row] } = await pool.query(`
          SELECT (SELECT count(*) FROM cases)::int AS cases,
                 (SELECT count(*) FROM observations)::int AS observations,
                 (SELECT count(*) FROM case_changes)::int AS changes`);
        return { status: 200, body: row };
      };

      return await run({ async dispatch(request) {
        if (!Value.Check(Request, request)) return badRequest();
        const { method, path } = request;
        // The coverage screen only reads. No write route is served here.
        if (method !== 'GET' || Object.hasOwn(request, 'body')) return notAllowed();
        if (path === '/__p05b/bootstrap') return {
          status: 200, body: { v: '1.0', profile: 'p05b-manual', case_id: snapshot.case_id },
        };
        if (path === '/__p07b/counts') return counts();
        if (path === '/api/v1/me') return send('/api/v1/me');
        if (path === casePath) return send(casePath);
        if (path === observationPath) return send(observationPath);
        if (path === coveragePath) return send(coveragePath);
        if (path.startsWith(`${coveragePath}?`) && !path.includes('#')) {
          const params = new URLSearchParams(path.slice(coveragePath.length + 1));
          if (params.size !== allowedCoverageKeys.length ||
            allowedCoverageKeys.some((key) => params.getAll(key).length !== 1)) return badRequest();
          // The API validates the values and answers 422 for anything it doesn't accept.
          return send({ url: coveragePath, query: Object.fromEntries(allowedCoverageKeys.map((key) => [key, params.get(key) ?? ''])) });
        }
        if (path.startsWith(`${evidencePath}?`) && !path.includes('#')) {
          const params = new URLSearchParams(path.slice(evidencePath.length + 1));
          if (params.size !== allowedSearchKeys.length ||
            allowedSearchKeys.some((key) => params.getAll(key).length !== 1)) return badRequest();
          const tuple = Object.fromEntries(allowedSearchKeys.map((key) => [key, params.get(key)]));
          if (!Value.Check(Subject, tuple)) return badRequest();
          if (allowedSearchKeys.some((key) => tuple[key] !== seeded.subject[key])) return {
            status: 200, body: { v: '1.0', observations: [], next_after: null },
          };
          return send({ url: evidencePath, query: seeded.subject });
        }
        return notAllowed();
      } });
    } finally {
      await api.close();
    }
  });
}
