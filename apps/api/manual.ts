import Fastify, { type InjectOptions } from 'fastify';
import { Type } from '@sinclair/typebox';
import { Id, OpenCase, ResolveCase, EvidenceQuery, EvidencePage, Observation, CaseDecisionConflict,
  ManualProfile, CaseRead, CaseSnapshot,
  type CaseRevisionConflict, type OpenCase as Open, type ResolveCase as Resolve,
  type EvidenceQuery as Query } from '../../packages/contracts/v1.js';
import { Rejection, StaleDecision, Store, type Member } from '../../packages/core/store.js';

const params = Type.Object({ id: Id }, { additionalProperties: false });

// Identity is selected by the local process owner, not a request header or payload.
// Only in-process injection is exposed; this is not a hosted authentication adapter.
export function manualApi(store: Store, actor: Member) {
  const identity = Object.freeze({ ...actor });
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof StaleDecision) {
      const body: CaseRevisionConflict = { error: 'case_revision_conflict', current: error.current };
      return reply.code(409).send(body);
    }
    if (error instanceof Rejection) return reply.code(error.status).send({ error: error.code });
    if (error instanceof Error && 'validation' in error && error.validation)
      return reply.code(422).send({ error: 'invalid_contract' });
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500)
      return reply.code(error.statusCode).send({ error: 'invalid_request' });
    return reply.code(500).send({ error: 'manual_operation_failed' });
  });
  app.get('/api/v1/me', { schema: { response: { 200: ManualProfile } } }, () => store.me(identity));
  app.get<{ Params: { id: string } }>('/api/v1/observations/:id',
    { schema: { params, response: { 200: Observation } } },
    (req) => store.observation(identity, req.params.id));
  app.get<{ Querystring: Query }>('/api/v1/evidence',
    { schema: { querystring: EvidenceQuery, response: { 200: EvidencePage } } },
    (req) => store.evidence(identity, req.query));
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id',
    { schema: { params, response: { 200: CaseRead } } },
    (req) => store.getCase(identity, req.params.id));
  app.post<{ Body: Open }>('/api/v1/cases', { schema: { body: OpenCase } },
    async (req, reply) => reply.code(201).send(await store.changeCase(identity, req.body)));
  app.post<{ Params: { id: string }; Body: Resolve }>('/api/v1/cases/:id/changes',
    { schema: { params, body: ResolveCase, response: { 200: CaseSnapshot, 409: CaseDecisionConflict } } },
    (req) => store.changeCase(identity, req.body, req.params.id));
  return {
    inject: (options: string | InjectOptions) => app.inject(options),
    close: () => app.close(),
  };
}
