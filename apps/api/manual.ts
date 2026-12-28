import Fastify, { type InjectOptions } from 'fastify';
import { Type } from '@sinclair/typebox';
import { Id, OpenCase, ResolveCase, AttachEvidence, EvidenceQuery, EvidencePage, Observation, CaseDecisionConflict,
  CaseOpenConflict, ManualProfile, CaseRead, CaseSnapshot,
  type CaseExistsConflict, type CaseRevisionConflict, type OpenCase as Open, type ResolveCase as Resolve,
  type AttachEvidence as Attach, type EvidenceQuery as Query } from '../../packages/contracts/v1.js';
import { ExistingCase, Rejection, StaleDecision, Store, type Member } from '../../packages/core/store.js';
import {
  CaseLinkClaim, CaseLinkClaimInput, CaseLinksRead, DefenderSourceBatchView, DefenderStatus,
  DefenderTurnView, InquiriesRead, InquiryRequestInput, InquirySynthesisInput, InquirySynthesisView,
  InquiryView, JobChainsRead, ObservationTurnRequest, StaffQuestionsRead,
} from '../../packages/contracts/p06.js';
import type { DefenderTurns } from '../../packages/p06/turns.js';
import type { DefenderBatches } from '../../packages/p06/batches.js';
import type { CaseLinks } from '../../packages/p06/links.js';
import type { JobChains } from '../../packages/p06/job-chain.js';
import type { StaffQuestions } from '../../packages/p06/staff-questions.js';
import { BehaviorMappingRead } from '../../packages/contracts/p07.js';
import {
  CoverageQuery, CoverageRead, CoverageTechniqueCasesRead,
} from '../../packages/contracts/p07-coverage.js';
import type { FrameworkMappings } from '../../packages/p07/mappings.js';
import type { FrameworkCoverage } from '../../packages/p07/coverage.js';
import type {
  LabFrameworkCoverage, LabFrameworkMappings,
} from '../../packages/p07/lab-coverage.js';
import {
  ActionDecisionInput, ActionRequestInput, ActionView, ActionsRead, AuthorityChangeInput,
  AuthorityView, DefenderCaseTurnsRead, DefenderToolCatalog, DefenderToolTurnView,
  PauseChangeInput, PauseStateView, RecheckInput, RecoveryInput, StandingGrant, ToolTurnRequest,
} from '../../packages/contracts/p08.js';
import type { BoundedActions } from '../../packages/p08/actions.js';
import type { ToolTurns } from '../../packages/p08/tool-turns.js';
import { CaseBillingRead, ChargeInput, ChargeView, P09Id } from '../../packages/contracts/p09.js';
import type { PaymentBridge } from '../../packages/p09/bridge.js';
import {
  ActionStateView, CaseStateView, ChatMessageInput, ChatMessageView, ConversationQuery,
  ConversationRead, DraftInput, DraftsQuery, DraftsRead, DraftView, FindingInput,
  FindingV1View, FindingView, FindingsReadV1, GrantHistoryRead, HandoffAckInput, HandoffInput,
  HandoffV1View, HandoffView, HandoffsReadV1,
  PrecedentCheckInput, PrecedentHistoryRead, PrecedentInput, PrecedentMatchView, PrecedentPreview,
  PrecedentPreviewInput, PrecedentRevisionInput, PrecedentRevokeInput, PrecedentView, PrecedentsRead,
  TakeoverInput, TakeoverView,
} from '../../packages/contracts/p10.js';
import type { Intervene } from '../../packages/p10/intervene.js';
import type { Inquiries } from '../../packages/p06/inquiries.js';
import type { InvoiceObservation } from '../../packages/contracts/p03.js';
import {
  P19ControlledExampleAck, P19ControlledExampleInput, P19ReconciliationRead,
  P19SequenceSyncAck, P19SequenceSyncInput, P19SequencesQuery, P19SequencesRead, P19SignalsRead,
} from '../../packages/contracts/p19.js';
import { P19Service } from '../../packages/p19/service.js';

const params = Type.Object({ id: Id }, { additionalProperties: false });
const CaseChange = Type.Union([ResolveCase, AttachEvidence]);

// Manual v1 reads keep the original closed Finding shape. Elevation facts stay
// on the stored record and FindingView; projecting them out here keeps old
// exact-key manual clients readable across mixed legacy and elevated histories.
function findingV1View(finding: FindingView): FindingV1View {
  return {
    v: finding.v, lab_id: finding.lab_id, finding_id: finding.finding_id, case_id: finding.case_id,
    subject: finding.subject, observed_behavior: finding.observed_behavior, severity: finding.severity,
    why: finding.why, contrary_evidence: finding.contrary_evidence,
    uncertainty: finding.uncertainty, evidence_refs: finding.evidence_refs,
    authored_by: finding.authored_by, recorded_at: finding.recorded_at,
    corrects_finding_id: finding.corrects_finding_id, correction_ids: finding.correction_ids,
  };
}

// Manual v1 reads keep the original closed 14-key handoff shape. Structured
// next-check and per-case brief facts stay on the stored record and
// HandoffView; projecting them out here keeps old exact-key manual clients
// readable across mixed histories.
function handoffV1View(handoff: HandoffView): HandoffV1View {
  return {
    v: handoff.v, lab_id: handoff.lab_id, handoff_id: handoff.handoff_id,
    created_by: handoff.created_by, receiver_principal_id: handoff.receiver_principal_id,
    created_at: handoff.created_at, open_cases: handoff.open_cases,
    waiting_decisions: handoff.waiting_decisions, pauses: handoff.pauses,
    active_grants: handoff.active_grants,
    unresolved_reconciliations: handoff.unresolved_reconciliations,
    notes: handoff.notes, acknowledged: handoff.acknowledged,
    acknowledgement: handoff.acknowledgement,
  };
}

// Manual v1 reads keep the original closed 20-key invoice observation shape.
// Recorded native invoice and payable-account currencies stay on the stored
// records and the hosted obligation read; projecting them out here keeps old
// exact-key manual clients readable across mixed legacy and currency-bearing
// histories.
function legacyInvoice(invoice: InvoiceObservation): InvoiceObservation {
  const { currency: _currency, outstanding_currency: _outstandingCurrency, ...legacy } = invoice;
  return legacy;
}

function legacyInvoiceOrNull(invoice: InvoiceObservation | null): InvoiceObservation | null {
  return invoice === null ? null : legacyInvoice(invoice);
}

function legacyTargets(targets: ActionView['targets']): ActionView['targets'] {
  return targets.map((target) => ({
    ...target,
    before: legacyInvoiceOrNull(target.before),
    after: legacyInvoiceOrNull(target.after),
  }));
}

function legacyProtection(protection: ActionView['protection']): ActionView['protection'] {
  if (protection === null) return null;
  return {
    ...protection,
    targets: protection.targets.map((item) => ({ ...item, readback: legacyInvoice(item.readback) })),
    peer_readback: legacyInvoiceOrNull(protection.peer_readback),
  };
}

function legacyRelease(release: ActionView['release']): ActionView['release'] {
  if (release === null) return null;
  return {
    ...release,
    readback: legacyInvoice(release.readback),
    peer_readback: legacyInvoiceOrNull(release.peer_readback),
  };
}

function legacyActionView(view: ActionView): ActionView {
  return {
    ...view,
    targets: legacyTargets(view.targets),
    protection: legacyProtection(view.protection),
    release: legacyRelease(view.release),
    recovery: view.recovery === null ? null : {
      ...view.recovery,
      target_readbacks: view.recovery.target_readbacks.map(legacyInvoice),
      peer_readback: legacyInvoiceOrNull(view.recovery.peer_readback),
    },
    recheck: {
      ...view.recheck,
      ...(view.recheck.edited_recheck ? {
        edited_recheck: {
          ...view.recheck.edited_recheck,
          readback: legacyInvoiceOrNull(view.recheck.edited_recheck.readback),
        },
      } : {}),
      conflict: view.recheck.conflict === null ? null : {
        ...view.recheck.conflict,
        previous_readback: legacyInvoice(view.recheck.conflict.previous_readback),
        current_readback: legacyInvoice(view.recheck.conflict.current_readback),
      },
    },
  };
}

function legacyCommittedAction(
  action: NonNullable<DefenderToolTurnView['calls'][number]['action']>,
): NonNullable<DefenderToolTurnView['calls'][number]['action']> {
  return {
    ...action,
    targets: legacyTargets(action.targets),
    protection: legacyProtection(action.protection),
    release: legacyRelease(action.release),
  };
}

function legacyReadResult(
  result: DefenderToolTurnView['calls'][number]['read_result'],
): DefenderToolTurnView['calls'][number]['read_result'] {
  if (result === null) return null;
  if (result.kind === 'bill_read' || result.kind === 'bill_eligibility') {
    return { ...result, invoice: legacyInvoiceOrNull(result.invoice) };
  }
  return { ...result, peer_readback: legacyInvoiceOrNull(result.peer_readback) };
}

function legacyToolTurn(turn: DefenderToolTurnView): DefenderToolTurnView {
  return {
    ...turn,
    calls: turn.calls.map((call) => ({
      ...call,
      read_result: legacyReadResult(call.read_result),
      action: call.action === null ? null : legacyCommittedAction(call.action),
    })),
  };
}

function legacyCaseTurns(read: DefenderCaseTurnsRead): DefenderCaseTurnsRead {
  return { ...read, turns: read.turns.map(legacyToolTurn) };
}

// Identity is selected by the local process owner, not a request header or payload.
// Only in-process injection is exposed; this is not a hosted authentication adapter.
export function manualApi(
  store: Store, actor: Member, defenderTurns?: DefenderTurns, caseLinks?: CaseLinks,
  jobChains?: JobChains, staffQuestions?: StaffQuestions, boundedActions?: BoundedActions,
  toolTurns?: ToolTurns, paymentBridge?: PaymentBridge,
  frameworkMappings?: FrameworkMappings | LabFrameworkMappings,
  frameworkCoverage?: FrameworkCoverage | LabFrameworkCoverage,
  intervene?: Intervene, inquiries?: Inquiries,
  defenderBatches?: DefenderBatches,
) {
  const identity = Object.freeze({ ...actor });
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof StaleDecision) {
      const body: CaseRevisionConflict = { error: 'case_revision_conflict', current: error.current };
      return reply.code(409).send(body);
    }
    if (error instanceof ExistingCase) {
      const body: CaseExistsConflict = { error: 'case_exists_for_evidence', current: error.current };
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
  app.post<{ Body: CaseLinkClaimInput }>('/api/v1/case-links',
    { schema: { body: CaseLinkClaimInput, response: { 200: CaseLinkClaim } } },
    (req) => {
      if (!caseLinks) throw new Rejection(503, 'links_unavailable');
      return caseLinks.recordClaim(identity, req.body);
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
  app.get('/api/v1/authority', { schema: { response: { 200: AuthorityView } } }, () => {
    if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
    return boundedActions.authority(identity);
  });
  app.post<{ Body: AuthorityChangeInput }>('/api/v1/authority/changes',
    { schema: { body: AuthorityChangeInput, response: { 200: StandingGrant } } },
    (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return boundedActions.changeAuthority(identity, req.body);
    });
  app.get('/api/v1/actions', { schema: { response: { 200: ActionsRead } } }, async () => {
    if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
    const read = await boundedActions.listActions(identity);
    return { ...read, actions: read.actions.map(legacyActionView) };
  });
  app.get<{ Params: { id: string } }>('/api/v1/actions/:id',
    { schema: { params, response: { 200: ActionView } } },
    async (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return legacyActionView(await boundedActions.getAction(identity, req.params.id));
    });
  app.post<{ Params: { id: string }; Body: ActionRequestInput }>('/api/v1/cases/:id/requests',
    { schema: { params, body: ActionRequestInput, response: { 200: ActionView } } },
    async (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return legacyActionView(await boundedActions.requestAction(identity, req.params.id, req.body));
    });
  app.post<{ Params: { id: string }; Body: ActionDecisionInput }>('/api/v1/actions/:id/decisions',
    { schema: { params, body: ActionDecisionInput, response: { 200: ActionView } } },
    async (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return legacyActionView(await boundedActions.decideAction(identity, req.params.id, req.body));
    });
  app.get('/api/v1/pauses', { schema: { response: { 200: PauseStateView } } }, () => {
    if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
    return boundedActions.pauseState(identity);
  });
  app.post<{ Body: PauseChangeInput }>('/api/v1/pauses',
    { schema: { body: PauseChangeInput, response: { 200: PauseStateView } } },
    (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return boundedActions.changePause(identity, req.body);
    });
  app.post<{ Params: { id: string }; Body: RecheckInput }>('/api/v1/actions/:id/rechecks',
    { schema: { params, body: RecheckInput, response: { 200: ActionView } } },
    async (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return legacyActionView(await boundedActions.recheckAction(identity, req.params.id, req.body));
    });
  app.post<{ Params: { id: string }; Body: RecoveryInput }>('/api/v1/actions/:id/recovery',
    { schema: { params, body: RecoveryInput, response: { 200: ActionView } } },
    async (req) => {
      if (!boundedActions) throw new Rejection(503, 'bounded_actions_unavailable');
      return legacyActionView(await boundedActions.recoverAction(identity, req.params.id, req.body));
    });
  app.get<{ Params: { id: string } }>('/api/v1/frameworks/behaviors/:id',
    { schema: { params, response: { 200: BehaviorMappingRead } } },
    (req) => {
      if (!frameworkMappings) throw new Rejection(503, 'mappings_unavailable');
      return frameworkMappings.mappingFor(identity, req.params.id);
    });
  app.get<{ Querystring: CoverageQuery }>('/api/v1/coverage',
    {
      schema: {
        querystring: CoverageQuery,
        response: { 200: Type.Union([CoverageRead, CoverageTechniqueCasesRead]) },
      },
    },
    (req) => {
      if (!frameworkCoverage) throw new Rejection(503, 'coverage_unavailable');
      if ('framework' in req.query) {
        return frameworkCoverage.casesFor(identity, req.query);
      }
      return frameworkCoverage.coverageFor(identity);
    });
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/inquiries',
    { schema: { params, response: { 200: InquiriesRead } } },
    (req) => {
      if (!inquiries) throw new Rejection(503, 'inquiries_unavailable');
      return inquiries.inquiriesForCase(identity, req.params.id);
    });
  app.post<{ Params: { id: string }; Body: InquiryRequestInput }>('/api/v1/cases/:id/inquiries',
    { schema: { params, body: InquiryRequestInput, response: { 200: InquiryView } } },
    (req) => {
      if (!inquiries) throw new Rejection(503, 'inquiries_unavailable');
      if (req.body.case_id !== req.params.id) throw new Rejection(422, 'invalid_request');
      return inquiries.start(identity, req.body);
    });
  app.post<{ Params: { id: string }; Body: InquirySynthesisInput }>('/api/v1/inquiries/:id/synthesis',
    { schema: { params, body: InquirySynthesisInput, response: { 200: InquirySynthesisView } } },
    (req) => {
      if (!inquiries) throw new Rejection(503, 'inquiries_unavailable');
      if (req.body.inquiry_id !== req.params.id) throw new Rejection(422, 'invalid_request');
      return inquiries.recordSynthesis(identity, req.body);
    });
  app.post<{ Body: Open }>('/api/v1/cases',
    { schema: { body: OpenCase, response: { 201: CaseSnapshot, 409: CaseOpenConflict } } },
    async (req, reply) => reply.code(201).send(await store.changeCase(identity, req.body)));
  app.post<{ Params: { id: string }; Body: Resolve | Attach }>('/api/v1/cases/:id/changes',
    { schema: { params, body: CaseChange, response: { 200: CaseSnapshot, 409: CaseDecisionConflict } } },
    (req) => store.changeCase(identity, req.body, req.params.id));
  app.get('/api/v1/defender/status', { schema: { response: { 200: DefenderStatus } } }, async () => {
    if (defenderTurns) return defenderTurns.status(identity);
    await store.me(identity);
    return { v: '1.0' as const, lab_id: identity.labId, mode: 'manual' as const, live: false as const,
      connection: 'disconnected' as const, checked_at: null };
  });
  app.get<{ Params: { id: string } }>('/api/v1/defender/sources/:id',
    { schema: { params, response: { 200: DefenderSourceBatchView } } },
    (req) => {
      if (!defenderBatches) throw new Rejection(503, 'batches_unavailable');
      return defenderBatches.view(identity, req.params.id);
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
  app.get('/api/v1/defender/tools', { schema: { response: { 200: DefenderToolCatalog } } }, () => {
    if (!toolTurns) throw new Rejection(503, 'tool_turns_unavailable');
    return toolTurns.catalog(identity);
  });
  app.post<{ Body: ToolTurnRequest }>('/api/v1/defender/tool-turns',
    { schema: { body: ToolTurnRequest, response: { 202: DefenderToolTurnView } } },
    async (req, reply) => {
      if (!toolTurns) throw new Rejection(503, 'tool_turns_unavailable');
      return reply.code(202).send(legacyToolTurn(await toolTurns.createToolTurn(identity, req.body)));
    });
  app.get<{ Params: { id: string } }>('/api/v1/defender/tool-turns/:id',
    { schema: { params, response: { 200: DefenderToolTurnView } } },
    async (req) => {
      if (!toolTurns) throw new Rejection(503, 'tool_turns_unavailable');
      return legacyToolTurn(await toolTurns.pollToolTurn(identity, req.params.id));
    });
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/defender-turns',
    { schema: { params, response: { 200: DefenderCaseTurnsRead } } },
    async (req) => {
      if (!toolTurns) throw new Rejection(503, 'tool_turns_unavailable');
      return legacyCaseTurns(await toolTurns.caseTurns(identity, req.params.id));
    });
  app.post<{ Body: ChargeInput }>('/api/v1/charges',
    { schema: { body: ChargeInput, response: { 200: ChargeView } } },
    (req) => {
      if (!paymentBridge) throw new Rejection(503, 'billing_unavailable');
      return paymentBridge.createCharge(identity, req.body);
    });
  const chargeParams = Type.Object({ ref: P09Id }, { additionalProperties: false });
  app.get<{ Params: { ref: string } }>('/api/v1/charges/:ref',
    { schema: { params: chargeParams, response: { 200: ChargeView } } },
    (req) => {
      if (!paymentBridge) throw new Rejection(503, 'billing_unavailable');
      return paymentBridge.getCharge(identity, req.params.ref);
    });
  app.post<{ Params: { ref: string } }>('/api/v1/charges/:ref/refreshes',
    { schema: { params: chargeParams, response: { 200: ChargeView } } },
    (req) => {
      if (!paymentBridge) throw new Rejection(503, 'billing_unavailable');
      return paymentBridge.refreshCharge(identity, req.params.ref);
    });
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/billing',
    { schema: { params, response: { 200: CaseBillingRead } } },
    (req) => {
      if (!paymentBridge) throw new Rejection(503, 'billing_unavailable');
      return paymentBridge.caseBilling(identity, req.params.id);
    });
  // ---------- P10: intervene, save context, hand off ----------
  const needIntervene = () => {
    if (!intervene) throw new Rejection(503, 'intervene_unavailable');
    return intervene;
  };
  app.post<{ Params: { id: string }; Body: TakeoverInput }>('/api/v1/cases/:id/takeover',
    { schema: { params, body: TakeoverInput, response: { 200: TakeoverView } } },
    (req) => needIntervene().takeOver(identity, req.params.id, req.body));
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/state',
    { schema: { params, response: { 200: CaseStateView } } },
    (req) => needIntervene().caseState(identity, req.params.id));
  app.get<{ Params: { id: string } }>('/api/v1/actions/:id/state',
    { schema: { params, response: { 200: ActionStateView } } },
    (req) => needIntervene().actionState(identity, req.params.id));
  const grantParams = Type.Object({ id: Id }, { additionalProperties: false });
  app.get<{ Params: { id: string } }>('/api/v1/grants/:id/revisions',
    { schema: { params: grantParams, response: { 200: GrantHistoryRead } } },
    (req) => needIntervene().grantHistory(identity, req.params.id));
  app.post<{ Body: PrecedentPreviewInput }>('/api/v1/precedents/previews',
    { schema: { body: PrecedentPreviewInput, response: { 200: PrecedentPreview } } },
    (req) => needIntervene().previewPrecedent(identity, req.body));
  app.post<{ Body: PrecedentInput }>('/api/v1/precedents',
    { schema: { body: PrecedentInput, response: { 200: PrecedentView } } },
    (req) => needIntervene().createPrecedent(identity, req.body));
  app.get('/api/v1/precedents', { schema: { response: { 200: PrecedentsRead } } },
    () => needIntervene().listPrecedents(identity));
  app.get<{ Params: { id: string } }>('/api/v1/precedents/:id/history',
    { schema: { params: grantParams, response: { 200: PrecedentHistoryRead } } },
    (req) => needIntervene().precedentHistory(identity, req.params.id));
  app.post<{ Params: { id: string }; Body: PrecedentRevisionInput }>('/api/v1/precedents/:id/revisions',
    { schema: { params: grantParams, body: PrecedentRevisionInput, response: { 200: PrecedentView } } },
    (req) => needIntervene().revisePrecedent(identity, req.params.id, req.body));
  app.post<{ Params: { id: string }; Body: PrecedentRevokeInput }>('/api/v1/precedents/:id/revocations',
    { schema: { params: grantParams, body: PrecedentRevokeInput, response: { 200: PrecedentView } } },
    (req) => needIntervene().revokePrecedent(identity, req.params.id, req.body));
  app.post<{ Body: PrecedentCheckInput }>('/api/v1/precedents/checks',
    { schema: { body: PrecedentCheckInput, response: { 200: PrecedentMatchView } } },
    (req) => needIntervene().checkPrecedents(identity, req.body));
  app.post<{ Params: { id: string }; Body: FindingInput }>('/api/v1/cases/:id/findings',
    { schema: { params, body: FindingInput, response: { 200: FindingView } } },
    (req) => needIntervene().createFinding(identity, req.params.id, req.body));
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/findings',
    { schema: { params, response: { 200: FindingsReadV1 } } },
    async (req) => {
      const read = await needIntervene().findingsForCase(identity, req.params.id);
      return {
        v: read.v, lab_id: read.lab_id, case_id: read.case_id,
        findings: read.findings.map(findingV1View),
      };
    });
  app.post<{ Params: { id: string }; Body: FindingInput }>('/api/v1/findings/:id/corrections',
    { schema: { params: grantParams, body: FindingInput, response: { 200: FindingView } } },
    (req) => needIntervene().correctFinding(identity, req.params.id, req.body));
  app.get<{ Querystring: ConversationQuery }>('/api/v1/conversations',
    { schema: { querystring: ConversationQuery, response: { 200: ConversationRead } } },
    (req) => needIntervene().conversation(identity, req.query));
  app.post<{ Body: ChatMessageInput }>('/api/v1/conversations/messages',
    { schema: { body: ChatMessageInput, response: { 200: ChatMessageView } } },
    (req) => needIntervene().postMessage(identity, req.body));
  app.post<{ Body: DraftInput }>('/api/v1/drafts',
    { schema: { body: DraftInput, response: { 200: DraftView } } },
    (req) => needIntervene().saveDraft(identity, req.body));
  app.get<{ Querystring: DraftsQuery }>('/api/v1/drafts',
    { schema: { querystring: DraftsQuery, response: { 200: DraftsRead } } },
    (req) => needIntervene().listDrafts(identity, req.query));
  app.post<{ Body: HandoffInput }>('/api/v1/handoffs',
    { schema: { body: HandoffInput, response: { 200: HandoffView } } },
    (req) => needIntervene().createHandoff(identity, req.body));
  app.get('/api/v1/handoffs', { schema: { response: { 200: HandoffsReadV1 } } },
    async () => {
      const read = await needIntervene().listHandoffs(identity);
      return {
        v: read.v, lab_id: read.lab_id,
        handoffs: read.handoffs.map(handoffV1View),
      };
    });
  app.get<{ Params: { id: string } }>('/api/v1/handoffs/:id',
    { schema: { params: grantParams, response: { 200: HandoffV1View } } },
    async (req) => handoffV1View(await needIntervene().getHandoff(identity, req.params.id)));
  app.post<{ Params: { id: string }; Body: HandoffAckInput }>('/api/v1/handoffs/:id/acknowledgements',
    { schema: { params: grantParams, body: HandoffAckInput, response: { 200: HandoffV1View } } },
    async (req) => handoffV1View(
      await needIntervene().acknowledgeHandoff(identity, req.params.id, req.body)));
  // ---------- P19: predicate reconciliation, trace findings, controlled examples ----------
  const p19 = new P19Service(store);
  app.get('/api/v1/p19/reconciliation',
    { schema: { response: { 200: P19ReconciliationRead } } },
    () => p19.reconciliation(identity));
  app.get('/api/v1/p19/signals',
    { schema: { response: { 200: P19SignalsRead } } },
    () => p19.signals(identity));
  app.post<{ Body: P19ControlledExampleInput }>('/api/v1/p19/controlled-examples',
    { schema: { body: P19ControlledExampleInput, response: { 200: P19ControlledExampleAck } } },
    (req) => p19.recordControlledExample(identity, req.body));
  app.get<{ Querystring: P19SequencesQuery }>('/api/v1/p19/sequences',
    { schema: { querystring: P19SequencesQuery, response: { 200: P19SequencesRead } } },
    (req) => p19.sequences(identity, req.query));
  app.post<{ Body: P19SequenceSyncInput }>('/api/v1/p19/sequences/sync',
    { schema: { body: P19SequenceSyncInput, response: { 200: P19SequenceSyncAck } } },
    (req) => p19.syncSequences(identity, req.body));
  return {
    inject: (options: string | InjectOptions) => app.inject(options),
    close: () => app.close(),
  };
}
