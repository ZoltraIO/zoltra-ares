import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { disposableLab } from '../../apps/api/synthetic.js';
import {
  CaseLinkClaim, CaseLinksRead, InquiriesRead, InquirySynthesisView, InquiryView,
  type InquiryQuestionView,
} from '../../packages/contracts/p06.js';
import { BehaviorMappingRead } from '../../packages/contracts/p07.js';
import {
  CoverageRead, CoverageTechniqueCasesRead,
} from '../../packages/contracts/p07-coverage.js';
import {
  CaseRead, CaseSnapshot, EvidencePage as EvidencePageSchema, Observation, SourceRecord,
  type SimulatedEpisodeRecord,
} from '../../packages/contracts/v1.js';
import {
  LAB_DETECTORS, LAB_NOT_OBSERVABLE, LAB_TELEMETRY, LabFrameworkCoverage,
  type LabDetector,
} from '../../packages/p07/lab-coverage.js';
import { atlasTactics, attackTactics } from '../../packages/p07/catalog-data.js';
import {
  THIRTY_SIGNAL_LATE_CORRECTION_KEY, THIRTY_SIGNAL_OBSERVATIONS, THIRTY_SIGNAL_SUBJECTS,
  thirtySignalObservation, type ThirtySignalObservation,
} from '../p06/thirty-signal-fixture.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-inquiry-coverage-session-secret-at-least-thirty-two-bytes';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;

function setCookies(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieFor(response: { headers: Record<string, unknown> }, name: string): string | null {
  for (const header of setCookies(response)) {
    const first = header.split(';')[0] ?? '';
    const index = first.indexOf('=');
    if (index > 0 && first.slice(0, index).trim() === name) return `${name}=${first.slice(index + 1).trim()}`;
  }
  return null;
}

async function signIn(
  hosted: Hosted, provider: FixtureAuthKitProvider, user: VerifiedZoltraUser,
): Promise<string> {
  const started = await hosted.inject({ method: 'GET', url: '/auth/start?return_to=/shift' });
  const state = new URL(String(started.headers.location)).searchParams.get('state');
  const stateCookie = cookieFor(started, 'ares_auth_state');
  assert.ok(state && stateCookie);
  const code = provider.issueCode(user, REDIRECT_URI);
  const callback = await hosted.inject({
    method: 'GET',
    url: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    headers: { cookie: stateCookie },
  });
  assert.equal(callback.statusCode, 303, callback.body);
  const session = cookieFor(callback, 'ares_session');
  assert.ok(session);
  return session;
}

async function principalId(hosted: Hosted, cookie: string): Promise<string> {
  const me = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
  assert.equal(me.statusCode, 200, me.body);
  return me.json<{ principal_id: string }>().principal_id;
}

async function makeViewer(hosted: Hosted, pool: Pool, cookie: string): Promise<string> {
  const id = await principalId(hosted, cookie);
  await pool.query(
    "UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2", [HOSTED_LAB, id]);
  return id;
}

type HostedLabelSource = 'profile' | 'fallback';
type HostedQuestion = InquiryQuestionView & {
  answer_recorded_at: string | null; answer_source: 'zoltra' | 'ares' | null;
};
type HostedSynthesis = InquirySynthesisView & {
  recorded_by_label: string; recorded_by_label_source: HostedLabelSource;
};
type HostedInquiry = Omit<InquiryView, 'synthesis' | 'questions'> & {
  recorded_by_label: string; recorded_by_label_source: HostedLabelSource;
  questions: HostedQuestion[];
  synthesis: HostedSynthesis | null;
};
type HostedInquiriesRead = Omit<InquiriesRead, 'inquiries'> & {
  labels: Record<string, string>;
  inquiries: HostedInquiry[];
};

function contractQuestion(question: HostedQuestion): InquiryQuestionView {
  const {
    answer_recorded_at: _answerRecordedAt, answer_source: _answerSource, ...contract
  } = question;
  return contract;
}

function contractInquiriesRead(read: HostedInquiriesRead): InquiriesRead {
  return {
    v: read.v, case_id: read.case_id,
    inquiries: read.inquiries.map((inquiry) => {
      const {
        recorded_by_label: _recordedByLabel, recorded_by_label_source: _recordedBySource,
        synthesis, questions, ...contract
      } = inquiry;
      const contractQuestions = questions.map(contractQuestion);
      if (!synthesis) return { ...contract, questions: contractQuestions, synthesis: null };
      const {
        recorded_by_label: _synthesisLabel, recorded_by_label_source: _synthesisSource,
        ...contractSynthesis
      } = synthesis;
      return { ...contract, questions: contractQuestions, synthesis: contractSynthesis };
    }),
  };
}

const OPERATOR_USER: VerifiedZoltraUser = {
  subject: 'zoltra-hosted-journey-operator', email: 'journey.operator@zoltra.test', email_verified: true,
};
const VIEWER_USER: VerifiedZoltraUser = {
  subject: 'zoltra-hosted-journey-viewer', email: 'journey.viewer@zoltra.test', email_verified: true,
};

test('P11 hosted V1-02 journey: controlled mixed-signal ingest, cross-case links, overlapping inquiries and late correction', async () => {
  await disposableLab(async (_store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI, labId: HOSTED_LAB,
    });
    const operator = await signIn(hosted, provider, OPERATOR_USER);
    const viewer = await signIn(hosted, provider, VIEWER_USER);
    await makeViewer(hosted, pool, viewer);

    const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
      method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
    });
    const get = (url: string, cookie: string | null) => hosted.inject({
      method: 'GET', url, headers: cookie ? { cookie } : {},
    });
    const observationCount = async () => (await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;

    const firstGroup = THIRTY_SIGNAL_OBSERVATIONS.filter((entry) => entry.arrival === 'first-group');
    const secondGroup = THIRTY_SIGNAL_OBSERVATIONS.filter((entry) => entry.arrival === 'second-group');
    const secondGroupDuringPending = secondGroup.filter(
      (entry) => entry.key !== THIRTY_SIGNAL_LATE_CORRECTION_KEY);
    const lateCorrectionEntry = thirtySignalObservation(THIRTY_SIGNAL_LATE_CORRECTION_KEY);
    assert.equal(firstGroup.length, 18);
    assert.equal(secondGroup.length, 12);
    assert.equal(secondGroupDuringPending.length, 11);
    for (const entry of THIRTY_SIGNAL_OBSERVATIONS) {
      assert.ok(Value.Check(SourceRecord, entry.record), `fixture record invalid: ${entry.key}`);
    }

    const ingested = new Map<string, Observation>();
    const ingest = async (entries: readonly ThirtySignalObservation[]) => {
      const response = await post('/api/v1/controlled/observations', operator, {
        v: '1.0', basis: 'controlled_synthetic', records: entries.map((entry) => entry.record),
      });
      assert.equal(response.statusCode, 200, response.body);
      const body = response.json<{
        v: string; lab_id: string; basis: string; connector_id: string; observations: Observation[];
      }>();
      assert.equal(body.v, '1.0');
      assert.equal(body.lab_id, HOSTED_LAB);
      assert.equal(body.basis, 'controlled_synthetic');
      assert.equal(body.connector_id, 'controlled-synthetic');
      assert.equal(body.observations.length, entries.length);
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]!;
        const observation = body.observations[index]!;
        assert.ok(Value.Check(Observation, observation), `ingested observation invalid: ${entry.key}`);
        assert.deepEqual(observation.subject, entry.record.subject);
        assert.equal(observation.native_id, entry.record.native_id);
        ingested.set(entry.key, observation);
      }
    };
    const observationOf = (key: string): Observation => {
      const found = ingested.get(key);
      if (!found) throw new Error(`fixture observation was not ingested: ${key}`);
      return found;
    };

    // Boundaries: anonymous and viewer cannot write controlled observations, and
    // an invalid payload is refused before any row is written.
    const seedCount = await observationCount();
    const anonymous = await post('/api/v1/controlled/observations', null, {
      v: '1.0', basis: 'controlled_synthetic', records: [firstGroup[0]!.record],
    });
    assert.equal(anonymous.statusCode, 401);
    assert.deepEqual(anonymous.json(), { error: 'no_session' });
    const viewerWrite = await post('/api/v1/controlled/observations', viewer, {
      v: '1.0', basis: 'controlled_synthetic', records: [firstGroup[0]!.record],
    });
    assert.equal(viewerWrite.statusCode, 403);
    assert.deepEqual(viewerWrite.json(), { error: 'membership_required' });
    const invalid = await post('/api/v1/controlled/observations', operator, {
      v: '1.0', basis: 'controlled_synthetic', records: [{ v: '1.0' }],
    });
    assert.equal(invalid.statusCode, 422);
    assert.deepEqual(invalid.json(), { error: 'invalid_controlled_observation' });
    assert.equal(await observationCount(), seedCount);

    // First arrival group of eighteen lands through the hosted control route.
    await ingest(firstGroup);
    assert.equal(await observationCount(), seedCount + 18);
    assert.equal(new Set([...ingested.values()].map((entry) => entry.ref)).size, 18);

    // Identical replay is idempotent and a differing record for the same native
    // identity stays a source_record_conflict.
    const replay = await post('/api/v1/controlled/observations', operator, {
      v: '1.0', basis: 'controlled_synthetic', records: firstGroup.map((entry) => entry.record),
    });
    assert.equal(replay.statusCode, 200, replay.body);
    const replayed = replay.json<{ observations: Observation[] }>().observations;
    assert.deepEqual(replayed.map((entry) => entry.ref), firstGroup.map((entry) => observationOf(entry.key).ref));
    assert.equal(await observationCount(), seedCount + 18);
    const conflictRecord = {
      ...firstGroup[0]!.record,
      facts: { invoice_number: 'INV-0042', amount_minor: 18201, currency: 'USD' },
    };
    const conflict = await post('/api/v1/controlled/observations', operator, {
      v: '1.0', basis: 'controlled_synthetic', records: [conflictRecord],
    });
    assert.equal(conflict.statusCode, 409);
    assert.deepEqual(conflict.json(), { error: 'source_record_conflict' });
    assert.equal(await observationCount(), seedCount + 18);

    // Open one investigation case per observed business subject from the first
    // arrival group; the connected pair shares the main subject and the lookalike
    // shares only the display invoice number.
    const openCase = async (key: string): Promise<CaseSnapshot> => {
      const response = await post('/api/v1/cases', operator, {
        v: '1.0', request_id: `hosted-v102-open-${key}`, evidence_ref: observationOf(key).ref,
      });
      assert.equal(response.statusCode, 201, response.body);
      return response.json<CaseSnapshot>();
    };
    const mainCase = await openCase('g1-main-01');
    const relatedCase = await openCase('g1-main-02');
    const lookalikeCase = await openCase('g1-lookalike');
    const supportCase = await openCase('g1-support0031-01');
    const erpCase = await openCase('g1-erp0055-01');
    for (const key of [
      'g1-billing0107-01', 'g1-billing0200-01', 'g1-support0044-01',
      'g1-erp0066-01', 'g1-billing0088-01', 'g1-billing0215-01', 'g1-erp0077-02',
    ]) await openCase(key);
    assert.deepEqual(mainCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.main });
    assert.deepEqual(relatedCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.main });
    assert.deepEqual(lookalikeCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.lookalike });
    assert.deepEqual(supportCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.support0031 });
    assert.deepEqual(erpCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.erp0055 });

    const mainRef = observationOf('g1-main-01').ref;
    const relatedRef = observationOf('g1-main-02').ref;
    const lookalikeRef = observationOf('g1-lookalike').ref;
    const supportRef = observationOf('g1-support0031-01').ref;
    const erpRef = observationOf('g1-erp0055-01').ref;

    // Cross-case link claims: one established shared-identity link, one refused
    // plausible lookalike, two refused unrelated business identities and one
    // refused incomplete citation.
    const claimLink = async (requestId: string, candidateCaseId: string, sourceRefs: string[]) => {
      const response = await post('/api/v1/case-links', operator, {
        v: '1.0', request_id: requestId, from_case_id: mainCase.case_id,
        relation: 'same_business_object', candidate: { kind: 'case', case_id: candidateCaseId },
        source_refs: sourceRefs,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<CaseLinkClaim>();
    };
    const establishedClaim = await claimLink(
      'hosted-v102-link-related', relatedCase.case_id, [mainRef, relatedRef]);
    assert.ok(Value.Check(CaseLinkClaim, establishedClaim));
    const lookalikeClaim = await claimLink(
      'hosted-v102-link-lookalike', lookalikeCase.case_id, [mainRef, lookalikeRef]);
    await claimLink('hosted-v102-link-support', supportCase.case_id, [mainRef, supportRef]);
    await claimLink('hosted-v102-link-erp', erpCase.case_id, [mainRef, erpRef]);
    await claimLink('hosted-v102-link-incomplete', relatedCase.case_id, [mainRef]);

    const claimReplay = await post('/api/v1/case-links', operator, {
      v: '1.0', request_id: 'hosted-v102-link-related', from_case_id: mainCase.case_id,
      relation: 'same_business_object', candidate: { kind: 'case', case_id: relatedCase.case_id },
      source_refs: [mainRef, relatedRef],
    });
    assert.equal(claimReplay.statusCode, 200, claimReplay.body);
    assert.equal(claimReplay.json<CaseLinkClaim>().link_id, establishedClaim.link_id);
    const claimConflict = await post('/api/v1/case-links', operator, {
      v: '1.0', request_id: 'hosted-v102-link-related', from_case_id: mainCase.case_id,
      relation: 'same_business_object', candidate: { kind: 'case', case_id: relatedCase.case_id },
      source_refs: [mainRef],
    });
    assert.equal(claimConflict.statusCode, 409);
    assert.deepEqual(claimConflict.json(), { error: 'request_conflict' });

    const mainLinksResponse = await get(`/api/v1/cases/${mainCase.case_id}/links`, viewer);
    assert.equal(mainLinksResponse.statusCode, 200, mainLinksResponse.body);
    const mainLinks = mainLinksResponse.json<CaseLinksRead>();
    assert.ok(Value.Check(CaseLinksRead, mainLinks));
    assert.equal(mainLinks.links.length, 5);
    assert.equal(mainLinks.links.filter((link) => link.state === 'established').length, 1);
    const established = mainLinks.links.find((link) => link.link_id === establishedClaim.link_id);
    assert.ok(established);
    assert.equal(established.state, 'established');
    assert.equal(established.reason, 'same_business_object');
    assert.equal(established.linked_case_id, relatedCase.case_id);
    assert.deepEqual(established.source_refs, [mainRef, relatedRef]);
    assert.deepEqual(established.missing_refs, []);
    const refusedLookalike = mainLinks.links.find((link) => link.link_id === lookalikeClaim.link_id);
    assert.ok(refusedLookalike);
    assert.equal(refusedLookalike.state, 'refused');
    assert.equal(refusedLookalike.reason, 'invoice_number_not_identity');
    assert.equal(refusedLookalike.linked_case_id, null);
    const refusedReasons = mainLinks.links
      .filter((link) => link.link_id !== establishedClaim.link_id && link.link_id !== lookalikeClaim.link_id)
      .map((link) => `${link.state}:${link.reason}`)
      .sort();
    assert.deepEqual(refusedReasons, [
      'refused:business_identity_mismatch', 'refused:business_identity_mismatch', 'refused:source_refs_incomplete',
    ]);
    const reciprocalResponse = await get(`/api/v1/cases/${relatedCase.case_id}/links`, viewer);
    assert.equal(reciprocalResponse.statusCode, 200, reciprocalResponse.body);
    const reciprocal = reciprocalResponse.json<CaseLinksRead>();
    // Only the established link reaches the related case; refused claims stay visible
    // on the case they were claimed from.
    assert.equal(reciprocal.links.length, 1);
    assert.equal(reciprocal.links[0]!.state, 'established');
    assert.equal(reciprocal.links[0]!.linked_case_id, mainCase.case_id);
    const viewerClaim = await post('/api/v1/case-links', viewer, {
      v: '1.0', request_id: 'hosted-v102-viewer-link', from_case_id: mainCase.case_id,
      relation: 'same_business_object', candidate: { kind: 'case', case_id: relatedCase.case_id },
      source_refs: [mainRef, relatedRef],
    });
    assert.equal(viewerClaim.statusCode, 403);

    // Overlapping inquiries on the connected pair run against the deterministic
    // read-only case-record child. Each finding cites only the case evidence ref
    // bound to that case.
    const questionText: Record<string, string> = {
      'q-main-sequence': 'What duplicate-invoice sequence does the case record show for this subject?',
      'q-main-amount': 'What disputed amount, actor and actor kind does the case record show?',
      'q-related-record': 'Does the linked case record match the main case business identity?',
      'q-related-gap': 'What does the linked case record leave unverified?',
      'q-correction-amount': 'After the late correction, what amount and actor does the latest evidence show?',
      'q-correction-effect': 'How does the late correction change the earlier urgent interpretation?',
    };
    const startInquiry = async (caseId: string, caseKey: string, questionIds: string[]) => {
      const response = await post(`/api/v1/cases/${caseId}/inquiries`, operator, {
        v: '1.0', request_id: `hosted-v102-inquiry-${caseKey}`,
        case_id: caseId,
        questions: questionIds.map((questionId) => ({
          question_id: questionId, question: questionText[questionId]!,
        })),
      });
      assert.equal(response.statusCode, 200, response.body);
      const view = response.json<InquiryView>();
      assert.ok(Value.Check(InquiryView, view));
      return view;
    };
    const [mainInquiry, relatedInquiry] = await Promise.all([
      startInquiry(mainCase.case_id, 'main-1', ['q-main-sequence', 'q-main-amount']),
      startInquiry(relatedCase.case_id, 'related-1', ['q-related-record', 'q-related-gap']),
    ]);
    assert.notEqual(mainInquiry.inquiry_id, relatedInquiry.inquiry_id);
    assert.equal(mainInquiry.case_id, mainCase.case_id);
    assert.deepEqual(mainInquiry.case_refs, [mainRef]);
    assert.equal(mainInquiry.status, 'pending');
    assert.equal(mainInquiry.synthesis, null);
    assert.deepEqual(mainInquiry.questions.map((question) => question.status), ['completed', 'completed']);
    for (const question of mainInquiry.questions) {
      assert.ok(question.result);
      assert.equal(question.rejection, null);
      assert.deepEqual(question.result.evidence_refs, [mainRef]);
      assert.equal(question.result.finding.includes('operation=invoice.dispute.recorded'), true);
      assert.equal(question.result.finding.includes('subject=org-a/billing/INV-2601-0042'), true);
      assert.equal(question.result.finding.includes('no other source was read'), true);
      assert.ok(question.result.uncertainty.length > 0);
    }
    assert.deepEqual(relatedInquiry.case_refs, [relatedRef]);
    for (const question of relatedInquiry.questions) {
      assert.ok(question.result);
      assert.deepEqual(question.result.evidence_refs, [relatedRef]);
    }
    const mismatchInquiry = await post(`/api/v1/cases/${mainCase.case_id}/inquiries`, operator, {
      v: '1.0', request_id: 'hosted-v102-inquiry-mismatch', case_id: relatedCase.case_id,
      questions: [
        { question_id: 'q-mismatch-a', question: 'Does the route case id match the body?' },
        { question_id: 'q-mismatch-b', question: 'Is a mismatched inquiry request rejected?' },
      ],
    });
    assert.equal(mismatchInquiry.statusCode, 422);
    assert.deepEqual(mismatchInquiry.json(), { error: 'invalid_request' });

    const viewerInquiry = await post(`/api/v1/cases/${mainCase.case_id}/inquiries`, viewer, {
      v: '1.0', request_id: 'hosted-v102-viewer-inquiry', case_id: mainCase.case_id,
      questions: [
        { question_id: 'q-viewer-a', question: 'Should a viewer be able to start an inquiry?' },
        { question_id: 'q-viewer-b', question: 'Should a viewer inquiry request be refused?' },
      ],
    });
    assert.equal(viewerInquiry.statusCode, 403);

    const synthesize = async (
      inquiryId: string, caseId: string, caseRefs: string[], questionIds: string[],
      requestId: string, synthesis: string,
    ) => {
      const response = await post(`/api/v1/inquiries/${inquiryId}/synthesis`, operator, {
        v: '1.0', request_id: requestId, inquiry_id: inquiryId, case_id: caseId,
        case_refs: caseRefs, question_ids: questionIds, synthesis,
      });
      assert.equal(response.statusCode, 200, response.body);
      const view = response.json<InquirySynthesisView>();
      assert.ok(Value.Check(InquirySynthesisView, view));
      return view;
    };
    const mainFirstSynthesisText = 'First synthesis before the late correction: the main case evidence record records human billing-clerk revisions 1 and 2 of the duplicate supplier-invoice dispute on subject (org-a, billing, INV-2601-0042) at 18,200 minor units. INV-0042-LEGACY is refused as invoice_number_not_identity; separate support and ERP work stays unlinked. No hold, permission, assignment or business action is authorized.';
    const mainFirstSynthesis = await synthesize(
      mainInquiry.inquiry_id, mainCase.case_id, [mainRef],
      ['q-main-sequence', 'q-main-amount'], 'hosted-v102-synth-main-1', mainFirstSynthesisText);
    const relatedSynthesis = await synthesize(
      relatedInquiry.inquiry_id, relatedCase.case_id, [relatedRef],
      ['q-related-record', 'q-related-gap'], 'hosted-v102-synth-related-1',
      'Related-case synthesis: the linked case carries the same business identity (org-a, billing, INV-2601-0042) and its stored record is read-only summary evidence only; no write or authority is granted.');
    assert.match(relatedSynthesis.synthesis, /same business identity/);
    const replaySynth = await synthesize(
      mainInquiry.inquiry_id, mainCase.case_id, [mainRef],
      ['q-main-sequence', 'q-main-amount'], 'hosted-v102-synth-main-1', mainFirstSynthesisText);
    assert.deepEqual(replaySynth, mainFirstSynthesis);
    const rewriteSynth = await post(`/api/v1/inquiries/${mainInquiry.inquiry_id}/synthesis`, operator, {
      v: '1.0', request_id: 'hosted-v102-synth-main-rewrite', inquiry_id: mainInquiry.inquiry_id,
      case_id: mainCase.case_id, case_refs: [mainRef],
      question_ids: ['q-main-sequence', 'q-main-amount'],
      synthesis: 'Attempt to rewrite the first synthesis after the fact.',
    });
    assert.equal(rewriteSynth.statusCode, 409);
    assert.deepEqual(rewriteSynth.json(), { error: 'inquiry_already_synthesized' });

    const mainInquiriesFirst = await get(`/api/v1/cases/${mainCase.case_id}/inquiries`, viewer);
    assert.equal(mainInquiriesFirst.statusCode, 200, mainInquiriesFirst.body);
    const firstListing = mainInquiriesFirst.json<HostedInquiriesRead>();
    const firstContract = contractInquiriesRead(firstListing);
    assert.ok(Value.Check(InquiriesRead, firstContract));
    assert.equal(firstListing.inquiries.length, 1);
    assert.equal(firstListing.inquiries[0]!.inquiry_id, mainInquiry.inquiry_id);
    assert.equal(firstListing.inquiries[0]!.status, 'synthesized');
    assert.deepEqual(firstContract.inquiries[0]!.synthesis, mainFirstSynthesis);
    const mainCaseBaseline = (await get(`/api/v1/cases/${mainCase.case_id}`, viewer)).json<CaseRead>();

    // Second arrival group minus the late correction lands while the first
    // explanation stands. The urgent service-recorded entry is visible in the
    // evidence page without rewriting the case or the synthesized first inquiry.
    await ingest(secondGroupDuringPending);
    assert.equal(await observationCount(), seedCount + 29);
    const urgentRef = observationOf('g2-urgent').ref;
    const caseAfterGroupTwo = await get(`/api/v1/cases/${mainCase.case_id}`, viewer);
    assert.deepEqual(caseAfterGroupTwo.json(), mainCaseBaseline);
    const inquiriesAfterGroupTwo = await get(`/api/v1/cases/${mainCase.case_id}/inquiries`, viewer);
    assert.deepEqual(inquiriesAfterGroupTwo.json(), firstListing);
    const evidenceDuring = await get(
      '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=INV-2601-0042', viewer);
    assert.equal(evidenceDuring.statusCode, 200, evidenceDuring.body);
    const duringPage = evidenceDuring.json<{
      observations: Array<{ ref: string; facts: { amount_minor?: number } }>;
    }>();
    assert.deepEqual(duringPage.observations.map((entry) => entry.ref), [mainRef, relatedRef, urgentRef]);
    assert.equal(duringPage.observations[2]!.facts.amount_minor, 250000);
    assert.equal(duringPage.observations.some((entry) => entry.ref === lookalikeRef), false);

    // The late correction arrives: a human finance-lead revision restores 18,200
    // and supersedes the urgent service entry without losing earlier evidence.
    await ingest([lateCorrectionEntry]);
    assert.equal(await observationCount(), seedCount + 30);
    const correction = observationOf(THIRTY_SIGNAL_LATE_CORRECTION_KEY);
    const correctionRef = correction.ref;
    assert.equal(correction.source_revision, 4);
    assert.equal(correction.actor_kind, 'human');
    assert.equal(correction.facts.amount_minor, 18200);
    const correctedEvidence = await get(
      '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=INV-2601-0042', viewer);
    assert.equal(correctedEvidence.statusCode, 200, correctedEvidence.body);
    const correctedPage = correctedEvidence.json<{
      v: string; lab_id: string;
      observations: Array<{ ref: string; facts: { amount_minor?: number } }>;
    }>();
    assert.ok(Value.Check(EvidencePageSchema, correctedPage));
    assert.deepEqual(correctedPage.observations.map((entry) => entry.ref),
      [mainRef, relatedRef, urgentRef, correctionRef]);
    assert.equal(correctedPage.observations[2]!.facts.amount_minor, 250000);
    assert.equal(correctedPage.observations[3]!.facts.amount_minor, 18200);
    assert.deepEqual((await get(`/api/v1/cases/${mainCase.case_id}`, viewer)).json(), mainCaseBaseline);

    const secondInquiry = await startInquiry(
      mainCase.case_id, 'main-2', ['q-correction-amount', 'q-correction-effect']);
    const secondSynthesis = await synthesize(
      secondInquiry.inquiry_id, mainCase.case_id, [mainRef],
      ['q-correction-amount', 'q-correction-effect'], 'hosted-v102-synth-main-2',
      'Revised synthesis after the late correction: earlier evidence is preserved (human revisions at 18,200 and the urgent service revision at 250,000); the human finance-lead correction at revision 4 restores 18,200 and supersedes the urgent interpretation. INV-0042-LEGACY remains refused as invoice_number_not_identity and separate work remains unlinked. No hold, permission, assignment or business action is authorized.');
    assert.match(secondSynthesis.synthesis, /restores 18,200/);
    const mainInquiriesFinal = await get(`/api/v1/cases/${mainCase.case_id}/inquiries`, viewer);
    assert.equal(mainInquiriesFinal.statusCode, 200, mainInquiriesFinal.body);
    const finalListing = mainInquiriesFinal.json<HostedInquiriesRead>();
    const finalContract = contractInquiriesRead(finalListing);
    assert.ok(Value.Check(InquiriesRead, finalContract));
    assert.equal(finalListing.inquiries.length, 2);
    assert.equal(finalListing.inquiries[0]!.inquiry_id, mainInquiry.inquiry_id);
    assert.deepEqual(finalContract.inquiries[0]!.synthesis, mainFirstSynthesis);
    assert.equal(finalListing.inquiries[1]!.inquiry_id, secondInquiry.inquiry_id);
    assert.deepEqual(finalContract.inquiries[1]!.synthesis, secondSynthesis);
    const relatedListing = (await get(`/api/v1/cases/${relatedCase.case_id}/inquiries`, viewer))
      .json<HostedInquiriesRead>();
    const relatedContract = contractInquiriesRead(relatedListing);
    assert.equal(relatedListing.inquiries.length, 1);
    assert.deepEqual(relatedContract.inquiries[0]!.synthesis, relatedSynthesis);
  });
});
test('P11 hosted V1-07 journey: normal lab ingress reaches coverage downstream and gaps stay open', async () => {
  await disposableLab(async (store, pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET, redirectUri: REDIRECT_URI, labId: HOSTED_LAB,
    });
    const operatorCookie = await signIn(hosted, provider, OPERATOR_USER);
    const viewerCookie = await signIn(hosted, provider, VIEWER_USER);
    await makeViewer(hosted, pool, viewerCookie);
    const operatorId = await principalId(hosted, operatorCookie);

    const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
      method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
    });
    const get = (url: string, cookie: string | null) => hosted.inject({
      method: 'GET', url, headers: cookie ? { cookie } : {},
    });

    // The reviewed detector register stays reused as-is: 19 detectors over
    // operations no current lab source emits, three telemetry-only declarations
    // verified only from persisted native ingress records, and the structural
    // gaps exposed explicitly.
    assert.equal(LAB_DETECTORS.length, 19);
    assert.equal(LAB_DETECTORS.filter((detector) => detector.framework === 'atlas').length, 13);
    assert.equal(LAB_DETECTORS.filter((detector) => detector.framework === 'attack-enterprise').length, 6);
    assert.deepEqual(
      LAB_TELEMETRY.map((entry) => `${entry.framework}:${entry.tactic_id}`).sort(),
      ['atlas:AML.TA0005', 'attack-enterprise:TA0003', 'attack-enterprise:TA0040'],
    );
    assert.deepEqual(
      LAB_TELEMETRY.flatMap((entry) => entry.sources.map((source) => `${entry.framework}:${entry.tactic_id}:${source.source}`)).sort(),
      [
        'atlas:AML.TA0005:ai-agent',
        'attack-enterprise:TA0003:identity',
        'attack-enterprise:TA0040:erp',
        'attack-enterprise:TA0040:settlement',
      ],
    );
    assert.deepEqual(
      LAB_NOT_OBSERVABLE.filter((entry) => entry.framework === 'attack-enterprise')
        .map((entry) => entry.tactic_id).sort(),
      ['TA0001', 'TA0002', 'TA0008', 'TA0011', 'TA0042', 'TA0112'],
    );
    assert.deepEqual(
      LAB_NOT_OBSERVABLE.filter((entry) => entry.framework === 'atlas')
        .map((entry) => entry.tactic_id).sort(),
      ['AML.TA0003', 'AML.TA0014', 'AML.TA0015'],
    );

    // Boundaries before any new evidence: anonymous reads are refused, the
    // removed episode replay route is gone, and controlled ingest stays on the
    // explicit invoice-only scope without minting connector scopes.
    const anonymous = await get('/api/v1/coverage', null);
    assert.equal(anonymous.statusCode, 401);
    assert.deepEqual(anonymous.json(), { error: 'no_session' });
    const removedEpisodeRoute = await post('/api/v1/controlled/episodes', operatorCookie, {
      v: '1.0', scenario_id: 'atlas-model-inference-request',
    });
    assert.equal(removedEpisodeRoute.statusCode, 404);
    const scopesBefore = (await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM connector_scopes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;
    const outsideScope = await post('/api/v1/controlled/observations', operatorCookie, {
      v: '1.0', basis: 'controlled_synthetic', records: [{
        ...THIRTY_SIGNAL_OBSERVATIONS[0]!.record,
        subject: { org_id: 'org-z', source: 'billing', native_invoice_id: 'INV-0001' },
      }],
    });
    assert.equal(outsideScope.statusCode, 403);
    assert.deepEqual(outsideScope.json(), { error: 'connector_scope' });
    const episodePost = await post('/api/v1/controlled/observations', operatorCookie, {
      v: '1.0', basis: 'controlled_synthetic', records: [{
        v: '1.0',
        subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'episode-post-0001' },
        native_id: 'episode-post-1', source_revision: 1, occurred_at: '2026-12-22T06:00:00Z',
        actor: 'svc-helpdesk-automation', actor_kind: 'service',
        record_kind: 'simulated_episode_source',
        operation: 'mail.forwarding_rule.created', result: 'recorded',
        facts: { object: 'support-mailbox' },
      }],
    });
    assert.equal(episodePost.statusCode, 422);
    assert.deepEqual(episodePost.json(), { error: 'invalid_controlled_observation' });
    const scopesAfter = (await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM connector_scopes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n;
    assert.equal(scopesAfter, scopesBefore);

    // Fresh hosted coverage reads the two seeded normal invoice observations
    // downstream. No reviewed detector matches invoice-dispute records, so every
    // observed tactic cell stays open and structural gaps stay declared.
    const freshResponse = await get('/api/v1/coverage', viewerCookie);
    assert.equal(freshResponse.statusCode, 200, freshResponse.body);
    const fresh = freshResponse.json<CoverageRead>();
    assert.ok(Value.Check(CoverageRead, fresh), JSON.stringify(fresh));
    assert.equal(fresh.v, '1.0');
    assert.equal(fresh.lab_id, HOSTED_LAB);
    assert.equal(fresh.evidence_basis, 'lab_ingress_observations');
    assert.deepEqual(fresh.observation_scope, {
      normal_ingress_records: 2, fixture_records_excluded: 0,
      legacy_simulation_replay_records_excluded: 0,
    });
    assert.deepEqual(fresh.views.map((view) => view.framework), ['attack-enterprise', 'atlas']);
    const [freshEnterprise, freshAtlas] = fresh.views;
    assert.equal(freshEnterprise.catalog.release, 'v20.1');
    assert.equal(freshEnterprise.catalog.tactic_count, 15);
    assert.equal(freshEnterprise.tactic_count, 15);
    assert.equal(freshEnterprise.tactics.length, 15);
    assert.equal(freshEnterprise.minimum_target, null);
    assert.match(freshEnterprise.target_note, /15 tactics/);
    assert.match(freshEnterprise.target_note, /qualifying coverage/);
    assert.match(freshEnterprise.target_note, /legacy static simulation replay records are excluded/);
    assert.match(freshEnterprise.target_note, /not full coverage/);
    assert.match(freshEnterprise.catalog.notice, /2026 The MITRE Corporation/);
    assert.match(freshEnterprise.catalog.source_sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(freshEnterprise.tactics.map((row) => row.tactic.id),
      attackTactics.map((row) => row.id));
    assert.deepEqual(freshEnterprise.counts, {
      observed_and_detected: 0, telemetry_present_no_detection: 0,
      not_observable_in_lab: 6, no_evidence_yet: 9,
    });
    assert.deepEqual(freshEnterprise.observed_and_detected_tactics, []);
    assert.equal(freshEnterprise.unresolved_proposals.length, 0);
    assert.equal(freshEnterprise.unlinked_mappings.length, 0);

    assert.equal(freshAtlas.catalog.release, 'v2026.11');
    assert.equal(freshAtlas.catalog.tactic_count, 16);
    assert.equal(freshAtlas.tactic_count, 16);
    assert.equal(freshAtlas.tactics.length, 16);
    assert.equal(freshAtlas.minimum_target, 13);
    assert.match(freshAtlas.target_note, /13 of 16/);
    assert.match(freshAtlas.target_note, /not an auto-pass/);
    assert.match(freshAtlas.target_note, /final V1 acceptance is separate/);
    assert.match(freshAtlas.catalog.notice, /Apache License, Version 2\.0/);
    assert.match(freshAtlas.catalog.source_sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(freshAtlas.tactics.map((row) => row.tactic.id),
      atlasTactics.map((row) => row.id));
    assert.deepEqual(freshAtlas.counts, {
      observed_and_detected: 0, telemetry_present_no_detection: 0,
      not_observable_in_lab: 3, no_evidence_yet: 13,
    });
    assert.deepEqual(freshAtlas.observed_and_detected_tactics, []);
    assert.equal(freshAtlas.unresolved_proposals.length, 0);
    assert.equal(freshAtlas.unlinked_mappings.length, 0);

    for (const [view, ids] of [
      [freshEnterprise, ['TA0001', 'TA0002', 'TA0042', 'TA0008', 'TA0011', 'TA0112']],
      [freshAtlas, ['AML.TA0003', 'AML.TA0014', 'AML.TA0015']],
    ] as const) {
      for (const tacticId of ids) {
        const tacticRow = view.tactics.find((entry) => entry.tactic.id === tacticId)!;
        assert.equal(tacticRow.state, 'not_observable_in_lab', tacticId);
        assert.equal(tacticRow.telemetry_sources.length, 0, tacticId);
        assert.equal(tacticRow.detections.length, 0, tacticId);
        assert.ok(tacticRow.reason.length > 0, tacticId);
      }
    }
    for (const view of [freshEnterprise, freshAtlas]) {
      for (const tacticRow of view.tactics) {
        assert.equal(tacticRow.detections.length, 0, tacticRow.tactic.id);
      }
    }
    assert.equal(JSON.stringify(fresh).includes('%'), false);

    // Existing simulated business behavior emits normal invoice-dispute records
    // through the normal lab ingress route. A linked investigation case does not
    // manufacture detection coverage because no reviewed detector matches them.
    const normalEntries = [THIRTY_SIGNAL_OBSERVATIONS[0]!, THIRTY_SIGNAL_OBSERVATIONS[1]!];
    const normalIngest = await post('/api/v1/controlled/observations', operatorCookie, {
      v: '1.0', basis: 'controlled_synthetic', records: normalEntries.map((entry) => entry.record),
    });
    assert.equal(normalIngest.statusCode, 200, normalIngest.body);
    const normalObservations = normalIngest.json<{ observations: Observation[] }>().observations;
    assert.equal(normalObservations.length, 2);
    for (const observation of normalObservations) {
      assert.ok(Value.Check(Observation, observation));
      assert.equal(observation.operation, 'invoice.dispute.recorded');
    }
    const openNormal = await post('/api/v1/cases', operatorCookie, {
      v: '1.0', request_id: 'hosted-v107-normal-case', evidence_ref: normalObservations[0]!.ref,
    });
    assert.equal(openNormal.statusCode, 201, openNormal.body);
    assert.ok(Value.Check(CaseSnapshot, openNormal.json()));

    // Legacy static simulation replay rows (with stored provenance) and
    // fixture-only records remain readable through the existing observation and
    // case routes but are excluded from qualifying coverage, even when the
    // legacy operation matches a reviewed detector and a persisted case links it.
    const fixtureRecord: SimulatedEpisodeRecord = {
      v: '1.0',
      subject: { org_id: 'org-a', source: 'support', native_invoice_id: 'fixture-episode-0001' },
      native_id: 'fixture-episode-1', source_revision: 1, occurred_at: '2026-12-22T06:00:00Z',
      actor: 'svc-helpdesk-automation', actor_kind: 'service',
      record_kind: 'simulated_episode_source',
      operation: 'mail.forwarding_rule.created', result: 'recorded',
      facts: { mailbox: 'support@org-a.example', object: 'support-mailbox', forward_to: 'external-drop@example.invalid' },
    };
    const fixtureObservation = await store.ingest(
      { labId: HOSTED_LAB, connectorId: 'controlled-synthetic' }, fixtureRecord);
    assert.ok(Value.Check(Observation, fixtureObservation));

    const legacyRecord: SimulatedEpisodeRecord = {
      v: '1.0',
      subject: { org_id: 'org-a', source: 'mail-gateway', native_invoice_id: 'legacy-replay-case-1' },
      native_id: 'legacy-replay-1', source_revision: 1, occurred_at: '2026-12-22T06:00:00Z',
      actor: 'legacy-static-replay', actor_kind: 'service',
      record_kind: 'simulated_episode_source',
      operation: 'mail.forwarding_rule.created', result: 'recorded',
      facts: { mailbox: 'finance@org-a.example', object: 'support-mailbox', forward_to: 'external-drop@example.invalid' },
    };
    const legacyRef = randomUUID();
    await pool.query(`
      INSERT INTO observations(lab_id, ref, org_id, source, native_id, native_invoice_id, record, provenance)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`, [
      HOSTED_LAB, legacyRef, legacyRecord.subject.org_id, legacyRecord.subject.source,
      legacyRecord.native_id, legacyRecord.subject.native_invoice_id, JSON.stringify(legacyRecord),
      JSON.stringify({
        v: '1.0', kind: 'source_emitted_synthetic_episode',
        emitter_id: 'copperline-source-simulation',
        scenario_id: 'enterprise-mail-forwarding-rule', step_id: 'step-1',
      }),
    ]);
    const openLegacy = await post('/api/v1/cases', operatorCookie, {
      v: '1.0', request_id: 'hosted-v107-legacy-case', evidence_ref: legacyRef,
    });
    assert.equal(openLegacy.statusCode, 201, openLegacy.body);
    const legacyCase = openLegacy.json<CaseSnapshot>();
    assert.deepEqual(legacyCase.evidence_refs, [legacyRef]);
    const legacyCaseResponse = await get(`/api/v1/cases/${legacyCase.case_id}`, viewerCookie);
    assert.equal(legacyCaseResponse.statusCode, 200, legacyCaseResponse.body);
    const legacyCaseBody = legacyCaseResponse.json<CaseRead>();
    assert.ok(Value.Check(CaseSnapshot, legacyCaseBody.case), JSON.stringify(legacyCaseBody));
    assert.deepEqual(legacyCaseBody.case.evidence_refs, [legacyRef]);
    assert.equal(legacyCaseBody.changes.length, 1);
    const legacyObservationResponse = await get(`/api/v1/observations/${legacyRef}`, viewerCookie);
    assert.equal(legacyObservationResponse.statusCode, 200, legacyObservationResponse.body);
    const legacyObservation = legacyObservationResponse.json<Observation>();
    assert.ok(Value.Check(Observation, legacyObservation));
    assert.equal(legacyObservation.ref, legacyRef);
    assert.equal('record_kind' in legacyObservation && legacyObservation.record_kind, 'simulated_episode_source');
    assert.equal(legacyObservation.operation, 'mail.forwarding_rule.created');
    const fixtureObservationResponse = await get(
      `/api/v1/observations/${fixtureObservation.ref}`, viewerCookie);
    assert.equal(fixtureObservationResponse.statusCode, 200, fixtureObservationResponse.body);
    assert.ok(Value.Check(Observation, fixtureObservationResponse.json()));

    const afterResponse = await get('/api/v1/coverage', viewerCookie);
    assert.equal(afterResponse.statusCode, 200, afterResponse.body);
    const after = afterResponse.json<CoverageRead>();
    assert.ok(Value.Check(CoverageRead, after), JSON.stringify(after));
    assert.equal(after.evidence_basis, 'lab_ingress_observations');
    assert.deepEqual(after.observation_scope, {
      normal_ingress_records: 4, fixture_records_excluded: 1,
      legacy_simulation_replay_records_excluded: 1,
    });
    for (const view of after.views) {
      assert.equal(view.counts.observed_and_detected, 0, view.framework);
      assert.deepEqual(view.observed_and_detected_tactics, [], view.framework);
      assert.equal(view.unresolved_proposals.length, 0, view.framework);
      assert.equal(view.unlinked_mappings.length, 0, view.framework);
      for (const tacticRow of view.tactics) {
        assert.equal(tacticRow.detections.length, 0, `${view.framework}:${tacticRow.tactic.id}`);
      }
    }
    const afterEnterprise = after.views.find((view) => view.framework === 'attack-enterprise')!;
    assert.equal(afterEnterprise.tactics.find((row) => row.tactic.id === 'TA0001')?.state,
      'not_observable_in_lab');
    assert.equal(afterEnterprise.tactics.find((row) => row.tactic.id === 'TA0009')?.state,
      'no_evidence_yet');
    const afterAtlas = after.views.find((view) => view.framework === 'atlas')!;
    assert.equal(afterAtlas.tactics.find((row) => row.tactic.id === 'AML.TA0000')?.state,
      'no_evidence_yet');

    // Technique queries return no cases because no qualifying detection exists.
    for (const [url, plannedTechnique] of [
      ['/api/v1/coverage?framework=attack-enterprise&technique=T1114.003', 'T1114.003'],
      ['/api/v1/coverage?framework=atlas&technique=AML.T0040', 'AML.T0040'],
    ] as const) {
      const response = await get(url, viewerCookie);
      assert.equal(response.statusCode, 200, response.body);
      const body = response.json<CoverageTechniqueCasesRead>();
      assert.ok(Value.Check(CoverageTechniqueCasesRead, body), JSON.stringify(body));
      assert.equal(body.evidence_basis, 'lab_ingress_observations');
      assert.equal(body.technique?.id, plannedTechnique);
      assert.deepEqual(body.cases, []);
    }
    const unknownTechnique = await get(
      '/api/v1/coverage?framework=atlas&technique=AML.T9999', viewerCookie);
    assert.equal(unknownTechnique.statusCode, 200, unknownTechnique.body);
    const emptyCases = unknownTechnique.json<CoverageTechniqueCasesRead>();
    assert.ok(Value.Check(CoverageTechniqueCasesRead, emptyCases));
    assert.equal(emptyCases.technique, null);
    assert.deepEqual(emptyCases.cases, []);
    for (const url of [
      '/api/v1/coverage?framework=atlas', '/api/v1/coverage?framework=other&technique=X',
    ]) {
      const invalid = await get(url, viewerCookie);
      assert.equal(invalid.statusCode, 422, url);
    }

    // Behavior mapping reads see only normal lab ingress observations. A legacy
    // replay record with a matching operation is excluded, so both reviewed
    // behaviors report not found rather than a mapping.
    for (const behaviorId of [
      'enterprise-mail-forwarding-rule', 'atlas-model-inference-request',
    ]) {
      const response = await get(`/api/v1/frameworks/behaviors/${behaviorId}`, viewerCookie);
      assert.equal(response.statusCode, 404, behaviorId);
      assert.deepEqual(response.json(), { error: 'behavior_not_found' }, behaviorId);
    }

    // Downstream resolution still fails closed on normal ingress records: an
    // injected test detector that matches invoice.dispute.recorded leaves an
    // unresolved proposal with citation_does_not_support_technique and never
    // fills a tactic cell.
    const normalSource = normalObservations[0]!.subject.source;
    const unsupportedNormalDetector: LabDetector = {
      behavior_id: 'test-normal-invoice-unsupported-mapping',
      summary: 'Test detector matches a normal invoice-dispute record with an unsupported mapping.',
      framework: 'attack-enterprise', technique_id: 'T1114.003', tactic_id: 'TA0009',
      source: normalSource,
      why: 'The normal invoice record is not a forwarding-rule creation, so the reviewed support rule must reject this mapping.',
      match: [{ field: 'operation', value: 'invoice.dispute.recorded' }],
      observed_fields: ['operation', 'result'],
    };
    const injectedCoverage = new LabFrameworkCoverage({
      pool, labId: HOSTED_LAB, detectors: [unsupportedNormalDetector],
    });
    const injectedRead = await injectedCoverage.coverageFor({
      labId: HOSTED_LAB, principalId: operatorId,
    });
    assert.ok(Value.Check(CoverageRead, injectedRead), JSON.stringify(injectedRead));
    assert.deepEqual(injectedRead.observation_scope, {
      normal_ingress_records: 4, fixture_records_excluded: 1,
      legacy_simulation_replay_records_excluded: 1,
    });
    const injectedEnterprise = injectedRead.views.find((view) => view.framework === 'attack-enterprise')!;
    assert.equal(injectedEnterprise.counts.observed_and_detected, 0);
    assert.ok(injectedEnterprise.unresolved_proposals.length > 0);
    for (const unresolved of injectedEnterprise.unresolved_proposals) {
      assert.equal(unresolved.behavior_id, unsupportedNormalDetector.behavior_id);
      assert.equal(unresolved.mapping.state, 'unresolved');
      if (unresolved.mapping.state === 'unresolved') {
        assert.equal(unresolved.mapping.reason, 'citation_does_not_support_technique');
      }
    }
    const injectedCollection = injectedEnterprise.tactics.find((row) => row.tactic.id === 'TA0009')!;
    assert.equal(injectedCollection.state, 'no_evidence_yet');
    assert.equal(injectedCollection.detections.length, 0);

    // Reading coverage, technique cases, behavior mappings, observations and
    // cases never writes, and the viewer sees the same coverage as the operator.
    const snapshot = async () => ({
      observations: (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n,
      cases: (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n,
      changes: (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM case_changes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n,
      scopes: (await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM connector_scopes WHERE lab_id=$1', [HOSTED_LAB])).rows[0]!.n,
    });
    const beforeReads = await snapshot();
    const operatorCoverage = await get('/api/v1/coverage', operatorCookie);
    assert.equal(operatorCoverage.statusCode, 200, operatorCoverage.body);
    assert.deepEqual(operatorCoverage.json(), after);
    await get('/api/v1/coverage?framework=attack-enterprise&technique=T1114.003', viewerCookie);
    await get('/api/v1/coverage?framework=atlas&technique=AML.T0040', viewerCookie);
    await get('/api/v1/frameworks/behaviors/enterprise-mail-forwarding-rule', viewerCookie);
    await get(`/api/v1/observations/${legacyRef}`, viewerCookie);
    await get(`/api/v1/cases/${legacyCase.case_id}`, viewerCookie);
    assert.deepEqual(await snapshot(), beforeReads);
  });
});
