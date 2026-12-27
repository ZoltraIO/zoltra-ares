// Hosted ARES console and API (same-origin Fastify service).
// Real WorkOS AuthKit identity, signed host-only session cookie, PostgreSQL
// persistence, server-side role/membership checks and the frozen anonymous
// explorer mounted at /explore and /showcase. No offline fixture is loaded here.
import Fastify, { type FastifyReply, type FastifyRequest, type InjectOptions } from 'fastify';
import { Store, type ConnectorScope } from '../../packages/core/store.js';
import type { RecheckReceipt } from '../../packages/contracts/connector-work.js';
import { BoundedActions } from '../../packages/p08/actions.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { parseConfig } from '../../packages/p03/config.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { CaseLinks } from '../../packages/p06/links.js';
import { DefenderTurns, type DefenderAdapter } from '../../packages/p06/turns.js';
import { Inquiries } from '../../packages/p06/inquiries.js';
import { LabFrameworkCoverage, LabFrameworkMappings } from '../../packages/p07/lab-coverage.js';
import { Intervene, loadFreshness } from '../../packages/p10/intervene.js';
import { HttpDefenderAdapter } from './defender-http.js';
import { manualApi } from './manual.js';
import {
  createIdentityRoute, type IdentityRecord, type SessionActor, type VerifiedZoltraUser,
} from './identity-route.js';
import {
  HOSTED_CSP, HOSTED_CONNECTOR_ID, HOSTED_CONTROLLED_CONNECTOR_ID, HOSTED_CONTROLLED_SCOPES,
  HOSTED_LAB, HOSTED_NATIVE_CONNECTOR_ID, HOSTED_NATIVE_SCOPES, type HostedAppOptions,
} from './hosted-constants.js';
import { HostedApprovals } from './hosted-approvals.js';
import { enqueueHostedDueRechecks, hostedConnectorDelivery } from './hosted-connector-work.js';
import { hostedInquiryChild } from './hosted-inquiry-child.js';
import { applyHostedMigrations, seedHostedLab } from './hosted-schema.js';
import { createHostedLabels, namesFromUser } from './hosted-labels.js';
import {
  assessedSeverityByCase as assessedSeverityByCaseForPool, createHostedCaseStore,
  obligationsFor as obligationsForForCaseStore, paymentFactFor as paymentFactForForPool,
} from './hosted-read-models.js';
import { independentRecheckConfirmed as independentRecheckConfirmedFor } from './hosted-confirmation.js';
import { registerHostedIdentityRoutes } from './hosted-routes-identity.js';
import { registerHostedLabRoutes, type HostedConnectorCredential } from './hosted-routes-lab.js';
import { registerHostedCasesRoutes } from './hosted-routes-cases.js';
import { registerHostedMiscRoutes, registerHostedMiscTailRoutes } from './hosted-routes-misc.js';
import { registerHostedSearchRoute } from './hosted-search.js';
import { registerHostedStaticRoutes } from './hosted-routes-static.js';

export {
  HOSTED_CSP, HOSTED_CONNECTOR_ID, HOSTED_CONTROLLED_CONNECTOR_ID, HOSTED_CONTROLLED_SCOPES,
  HOSTED_LAB, HOSTED_NATIVE_CONNECTOR_ID, HOSTED_NATIVE_SCOPES, HostedApprovals,
  applyHostedMigrations, enqueueHostedDueRechecks, hostedConnectorDelivery, seedHostedLab,
};
export type { HostedAppOptions };
export { defaultDisplayName, workosLogoutTarget } from './hosted-labels.js';
export { ensureHostedSchema } from './hosted-schema.js';

export async function createHostedApp(options: HostedAppOptions) {
  const labId = options.labId ?? HOSTED_LAB;
  const nowMs = options.nowMs ?? (() => Date.now());
  if (options.migrations !== false) await applyHostedMigrations(options.pool);
  if (options.seed !== false) await seedHostedLab(options.pool, labId);
  const store = new Store(options.pool);
  const hostedNow = () => new Date(nowMs()).toISOString();
  const freshness = loadFreshness(new URL('../../../config/p10-freshness.json', import.meta.url));
  const intervene = new Intervene({ pool: options.pool, now: hostedNow });
  const defenderAdapter: DefenderAdapter | undefined = options.defender
    ? new HttpDefenderAdapter(options.defender) : undefined;
  const defenderTurns = new DefenderTurns({
    pool: options.pool, ...(defenderAdapter ? { adapter: defenderAdapter } : {}),
    commanderId: 'lab-defender', contextId: 'copperline-lab',
  });
  const defenderBatches = new DefenderBatches({
    pool: options.pool, turns: defenderTurns, labId,
    commanderId: 'lab-defender', contextId: 'copperline-lab',
  });
  const caseLinks = new CaseLinks({ pool: options.pool });
  const inquiries = new Inquiries({
    pool: options.pool, aresLabId: labId,
    child: hostedInquiryChild(options.pool, labId, options.defender ? defenderTurns : undefined),
    now: hostedNow,
  });
  const frameworkMappings = new LabFrameworkMappings({ pool: options.pool, labId });
  const frameworkCoverage = new LabFrameworkCoverage({ pool: options.pool, labId });
  const connectorScope: ConnectorScope = Object.freeze({
    labId, connectorId: HOSTED_CONNECTOR_ID, orgId: 'org-a', source: 'billing',
  });
  const bearerPattern = /^[A-Za-z0-9._~+/-]+=*$/;
  const connectorCredentials: HostedConnectorCredential[] = [];
  if (options.connectorToken) {
    if (!bearerPattern.test(options.connectorToken)) throw new Error('invalid_connector_token');
    connectorCredentials.push({
      token: Buffer.from(options.connectorToken, 'utf8'),
      scope: connectorScope, work: true,
    });
  }
  for (const entry of options.nativeConnectors ?? []) {
    if (!bearerPattern.test(entry.token) ||
        !HOSTED_NATIVE_SCOPES.some((known) => known.org_id === entry.orgId && known.source === entry.source))
      throw new Error('invalid_native_connector');
    if (connectorCredentials.some((item) => item.token.equals(Buffer.from(entry.token, 'utf8'))))
      throw new Error('duplicate_connector_token');
    connectorCredentials.push({
      token: Buffer.from(entry.token, 'utf8'),
      scope: Object.freeze({
        labId, connectorId: HOSTED_NATIVE_CONNECTOR_ID, orgId: entry.orgId, source: entry.source,
      }),
      work: false,
    });
  }
  const hostedApprovals = new HostedApprovals(options.pool, labId);
  const p03Config = options.p03Config ? parseConfig(options.p03Config) : undefined;
  let boundedActions: BoundedActions | undefined;
  if (options.p03Config) {
    boundedActions = new BoundedActions({
      pool: options.pool, config: options.p03Config, now: hostedNow,
      // Connector mode never calls native ERP or Zammad from the hosted process.
      credentials: { zammadToken: () => undefined, erpToken: () => undefined },
      approvals: hostedApprovals,
      connector: hostedConnectorDelivery(labId),
    });
  }
  const toolTurns = boundedActions ? new ToolTurns({
    pool: options.pool, actions: boundedActions, now: hostedNow,
    ...(defenderAdapter ? { adapter: defenderAdapter } : {}),
  }) : undefined;

  function independentRecheckConfirmed(
    actionStatus: string, view: Record<string, unknown>,
    work: { work_id?: string; attempt_id?: string; status?: string } | null,
    receipt: RecheckReceipt | null,
  ): boolean {
    return independentRecheckConfirmedFor(p03Config, actionStatus, view, work, receipt);
  }

  async function enqueueDueRechecks(): Promise<void> {
    if (!p03Config || !boundedActions) return;
    await enqueueHostedDueRechecks(options.pool, labId, nowMs);
  }

  async function caseTicketId(lab: string, caseId: string): Promise<number | null> {
    const { rows: [row] } = await options.pool.query<{ native_id: string }>(`
      SELECT o.native_id FROM cases c
      JOIN observations o ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
      WHERE c.lab_id=$1 AND c.case_id=$2::uuid`, [lab, caseId]);
    const match = row ? /^ticket-(\d+)$/.exec(row.native_id) : null;
    return match ? Number(match[1]) : null;
  }

  async function caseOrgId(lab: string, caseId: string): Promise<string | null> {
    const { rows: [row] } = await options.pool.query<{ org_id: string }>(
      'SELECT org_id FROM cases WHERE lab_id=$1 AND case_id=$2::uuid', [lab, caseId]);
    return row?.org_id ?? null;
  }

  async function upsertIdentityProfile(user: VerifiedZoltraUser, identity: IdentityRecord): Promise<void> {
    const { given, family } = namesFromUser(user);
    await options.pool.query(`
      INSERT INTO hosted_profiles (lab_id, principal_id, given_name, family_name)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT (lab_id, principal_id) DO UPDATE SET
        given_name = COALESCE(EXCLUDED.given_name, hosted_profiles.given_name),
        family_name = COALESCE(EXCLUDED.family_name, hosted_profiles.family_name),
        updated_at = clock_timestamp()`,
    [identity.labId, identity.principalId, given, family]);
  }

  const identity = createIdentityRoute({
    pool: options.pool, provider: options.provider, labId,
    redirectUri: options.redirectUri, nowMs,
    sessionSecret: options.sessionSecret,
    ...(options.providerLogoutUrl ? { providerLogoutUrl: options.providerLogoutUrl } : {}),
    ...(options.signOutReturnTo ? { signOutReturnTo: options.signOutReturnTo } : {}),
    onIdentityResolved: upsertIdentityProfile,
  });

  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  const actorApis = new Map<string, ReturnType<typeof manualApi>>();

  function actorApi(actor: SessionActor) {
    const key = `${actor.labId}:${actor.principalId}`;
    let api = actorApis.get(key);
    if (!api) {
      // Wired: defender turns/batches (real configured defender origin or honest
      // manual status), cross-case links, P10 intervene/findings/handoffs,
      // P11 inquiries (deterministic read-only case-record child or deferred
      // defender message turns), bounded actions plus named defender tool turns
      // when P03/P08 config is present, and live framework mappings/coverage
      // over normal persisted lab ingress observations.
      // Left unavailable (503) until composed business systems exist in the lab:
      // job chains, staff questions, payment bridge.
      api = manualApi(
        store, { labId: actor.labId, principalId: actor.principalId },
        defenderTurns, caseLinks, undefined, undefined, boundedActions, toolTurns, undefined,
        frameworkMappings, frameworkCoverage,
        intervene, inquiries, defenderBatches,
      );
      actorApis.set(key, api);
    }
    return api;
  }

  async function activeActor(req: FastifyRequest): Promise<SessionActor | null> {
    return identity.resolveActor(req.headers.cookie);
  }

  async function requireActor(req: FastifyRequest, reply: FastifyReply): Promise<SessionActor | null> {
    const actor = await activeActor(req);
    if (!actor) {
      reply.code(401).header('Cache-Control', 'no-store').send({ error: 'no_session' });
      return null;
    }
    return actor;
  }

  const { profileRow, resolvedLabelsFor, labelsFor } = createHostedLabels(options.pool);
  const { caseRows, observationCaseLinkRows } = createHostedCaseStore(options.pool);
  const assessedSeverityByCase = (lab: string, caseIds: string[]) =>
    assessedSeverityByCaseForPool(options.pool, lab, caseIds);
  const paymentFactFor = (lab: string, caseId: string) =>
    paymentFactForForPool(options.pool, lab, caseId);
  const obligationsFor = (lab: string, onlyCaseId?: string) => obligationsForForCaseStore({
    pool: options.pool, p03Config, nowMs, labelsFor, caseRows,
    assessedSeverityByCase, paymentFactFor,
    independentRecheckConfirmed: (actionStatus, view, work, receipt) =>
      independentRecheckConfirmed(actionStatus, view, work, receipt),
  }, lab, onlyCaseId);

  registerHostedIdentityRoutes(app, {
    options, identity, requireActor, actorApi, profileRow, defenderTurns,
  });
  registerHostedLabRoutes(app, {
    options, labId, nowMs, store, connectorCredentials, hostedApprovals, boundedActions,
    requireActor, enqueueDueRechecks, independentRecheckConfirmed, caseTicketId, caseOrgId,
  });
  registerHostedCasesRoutes(app, {
    options, requireActor, actorApi, labelsFor, resolvedLabelsFor, profileRow, defenderTurns,
    caseRows, assessedSeverityByCase, obligationsFor, intervene, inquiries, nowMs,
  });
  registerHostedMiscRoutes(app, { options, requireActor, actorApi, labelsFor, caseRows });
  registerHostedSearchRoute(app, {
    options, requireActor, hostedNow, freshness, observationCaseLinkRows, labelsFor,
  });
  registerHostedMiscTailRoutes(app, { options, requireActor, actorApi, store, labId, boundedActions });
  registerHostedStaticRoutes(app, { options, labId, nowMs });

  return {
    app,
    identity,
    store,
    migrations: () => applyHostedMigrations(options.pool),
    labelsFor: (ids: string[]) => labelsFor(labId, ids),
    close: async () => {
      await Promise.allSettled([...actorApis.values()].map((api) => api.close()));
      actorApis.clear();
      await app.close();
      await identity.close();
    },
    inject: (input: string | InjectOptions) => app.inject(input),
  };
}

export type HostedApp = Awaited<ReturnType<typeof createHostedApp>>;
