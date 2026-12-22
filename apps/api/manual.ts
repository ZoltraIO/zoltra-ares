import Fastify, { type InjectOptions } from 'fastify';
import { Type } from '@sinclair/typebox';
import { Id, OpenCase, ResolveCase, EvidenceQuery, EvidencePage, Observation, CaseDecisionConflict,
  ManualProfile, CaseRead, CaseSnapshot,
  type CaseRevisionConflict, type OpenCase as Open, type ResolveCase as Resolve,
  type EvidenceQuery as Query } from '../../packages/contracts/v1.js';
import { Rejection, StaleDecision, Store, type Member } from '../../packages/core/store.js';
import {
  CaseLinksRead, DefenderStatus, DefenderTurnView, JobChainsRead, ObservationTurnRequest,
  StaffQuestionsRead,
} from '../../packages/contracts/p06.js';
import type { DefenderTurns } from '../../packages/p06/turns.js';
import type { CaseLinks } from '../../packages/p06/links.js';
import type { JobChains } from '../../packages/p06/job-chain.js';
import type { StaffQuestions } from '../../packages/p06/staff-questions.js';

const params = Type.Object({ id: Id }, { additionalProperties: false });

// Identity is selected by the local process owner, not a request header or payload.
// Only in-process injection is exposed; this is not a hosted authentication adapter.
export function manualApi(
  store: Store, actor: Member, defenderTurns?: DefenderTurns, caseLinks?: CaseLinks,
  jobChains?: JobChains, staffQuestions?: StaffQuestions,
) {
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
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/links',
    { schema: { params, response: { 200: CaseLinksRead } } },
    (req) => {
      if (!caseLinks) throw new Rejection(503, 'links_unavailable');
      return caseLinks.linksForCase(identity, req.params.id);
    });
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/job-chain',
    { schema: { params, response: { 200: JobChainsRead } } },
    (req) => {
      if (!jobChains) throw new Rejection(503, 'job_chain_unavailable');
      return jobChains.chainsForCase(identity, req.params.id);
    });
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/staff-questions',
    { schema: { params, response: { 200: StaffQuestionsRead } } },
    (req) => {
      if (!staffQuestions) throw new Rejection(503, 'staff_questions_unavailable');
      return staffQuestions.questionsForCase(identity, req.params.id);
    });
  app.post<{ Body: Open }>('/api/v1/cases', { schema: { body: OpenCase } },
    async (req, reply) => reply.code(201).send(await store.changeCase(identity, req.body)));
  app.post<{ Params: { id: string }; Body: Resolve }>('/api/v1/cases/:id/changes',
    { schema: { params, body: ResolveCase, response: { 200: CaseSnapshot, 409: CaseDecisionConflict } } },
    (req) => store.changeCase(identity, req.body, req.params.id));
  app.get('/api/v1/defender/status', { schema: { response: { 200: DefenderStatus } } }, async () => {
    if (defenderTurns) return defenderTurns.status(identity);
    await store.me(identity);
    return { v: '1.0' as const, lab_id: identity.labId, mode: 'manual' as const, live: false as const,
      connection: 'disconnected' as const, checked_at: null };
  });
  app.post<{ Body: ObservationTurnRequest }>('/api/v1/defender/turns',
    { schema: { body: ObservationTurnRequest, response: { 202: DefenderTurnView } } },
    async (req, reply) => {
      if (!defenderTurns) throw new Rejection(503, 'defender_unavailable');
      return reply.code(202).send(await defenderTurns.createObservationTurn(identity, req.body));
    });
  app.get<{ Params: { id: string } }>('/api/v1/defender/turns/:id',
    { schema: { params, response: { 200: DefenderTurnView } } },
    (req) => {
      if (!defenderTurns) throw new Rejection(503, 'defender_unavailable');
      return defenderTurns.pollTurn(identity, req.params.id);
    });
  app.delete<{ Params: { id: string } }>('/api/v1/defender/turns/:id',
    { schema: { params, response: { 200: DefenderTurnView, 202: DefenderTurnView } } },
    async (req, reply) => {
      if (!defenderTurns) throw new Rejection(503, 'defender_unavailable');
      const result = await defenderTurns.cancelTurn(identity, req.params.id);
      return reply.code(result.status).send(result.view);
    });
  return {
    inject: (options: string | InjectOptions) => app.inject(options),
    close: () => app.close(),
  };
}
