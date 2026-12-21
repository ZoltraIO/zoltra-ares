import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab, invoice, operator } from '../../apps/api/synthetic.js';
import { CaseSnapshot, ResolveCase, Subject } from '../../packages/contracts/v1.js';

const Request = Type.Object({
  method: Type.Union([Type.Literal('GET'), Type.Literal('POST')]),
  path: Type.String({ minLength: 1, maxLength: 512 }),
  body: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });
const fixedIdentity = Object.freeze({ ...operator });
const evidencePath = '/api/v1/evidence';
const allowedSearchKeys = ['org_id', 'source', 'native_invoice_id'] as const;

export type FixtureReply = { status: number; body: unknown };
const badRequest = () => ({ status: 422, body: { error: 'fixture_invalid_request' } });
const notAllowed = () => ({ status: 404, body: { error: 'fixture_route_not_allowed' } });

export interface Fixture {
  dispatch(request: unknown): Promise<FixtureReply>;
  readPersistedCase(): Promise<FixtureReply>;
}

export async function withManualFixture<T>(run: (fixture: Fixture) => Promise<T>): Promise<T> {
  return disposableLab(async (store) => {
    const seeded = await store.ingest(connector, invoice('org-a', 18200));
    const api = manualApi(store, fixedIdentity);
    try {
      const opened = await api.inject({ method: 'POST', url: '/api/v1/cases', payload: {
        v: '1.0', request_id: 'harness-open', evidence_ref: seeded.ref,
      } });
      const snapshot: unknown = opened.json();
      if (opened.statusCode !== 201 || !Value.Check(CaseSnapshot, snapshot))
        throw new Error('Could not seed the manual case');
      const casePath = `/api/v1/cases/${snapshot.case_id}`;
      const observationPath = `/api/v1/observations/${seeded.ref}`;
      const decisionPath = `${casePath}/changes`;

      const send = async (options: Parameters<typeof api.inject>[0]): Promise<FixtureReply> => {
        const reply = await api.inject(options);
        return { status: reply.statusCode, body: reply.json<unknown>() };
      };

      return await run({ async readPersistedCase() {
        // Driver-only verification via a new inject client on the same scratch DB.
        const fresh = manualApi(store, fixedIdentity);
        try {
          const reply = await fresh.inject(casePath);
          return { status: reply.statusCode, body: reply.json<unknown>() };
        } finally {
          await fresh.close();
        }
      }, async dispatch(request) {
        if (!Value.Check(Request, request)) return badRequest();
        const { method, path, body } = request;
        if (method === 'GET') {
          if (Object.hasOwn(request, 'body')) return badRequest();
          if (path === '/__p05b/bootstrap') return {
            status: 200, body: { v: '1.0', profile: 'p05b-manual', case_id: snapshot.case_id },
          };
          if (path === '/api/v1/me') return send('/api/v1/me');
          if (path === casePath) return send(casePath);
          if (path === observationPath) return send(observationPath);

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
        } else if (path === decisionPath) {
          if (!Value.Check(ResolveCase, body)) return badRequest();
          return send({ method: 'POST', url: decisionPath, payload: body });
        }
        return notAllowed();
      } });
    } finally {
      await api.close();
    }
  });
}
