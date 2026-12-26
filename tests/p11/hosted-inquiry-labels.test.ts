import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { FixtureAuthKitProvider, type VerifiedZoltraUser } from '../../apps/api/identity-route.js';
import { createHostedApp, HOSTED_LAB } from '../../apps/api/hosted.js';
import { manualApi } from '../../apps/api/manual.js';
import { connector, disposableLab } from '../../apps/api/synthetic.js';
import { SourceRecord } from '../../packages/contracts/v1.js';
import {
  InquiriesRead, InquirySynthesisView, InquiryView,
  type InquiryQuestionView, type InquirySynthesisView as ContractInquirySynthesis,
  type InquiryView as ContractInquiry,
} from '../../packages/contracts/p06.js';
import { Inquiries } from '../../packages/p06/inquiries.js';

const REDIRECT_URI = 'https://ares.zoltra.io/auth/callback';
const SESSION_SECRET = 'hosted-inquiry-labels-test-session-secret-at-least-thirty-two-bytes';

type Hosted = Awaited<ReturnType<typeof createHostedApp>>;
type Injected = Awaited<ReturnType<Hosted['inject']>>;
type HostedLabelSource = 'profile' | 'fallback';
type HostedQuestion = InquiryQuestionView & {
  answer_recorded_at: string | null; answer_source: 'zoltra' | 'ares' | null;
};
type HostedSynthesis = ContractInquirySynthesis & {
  recorded_by_label: string; recorded_by_label_source: HostedLabelSource;
};
type HostedInquiry = Omit<ContractInquiry, 'synthesis' | 'questions'> & {
  recorded_by_label: string; recorded_by_label_source: HostedLabelSource;
  questions: HostedQuestion[];
  synthesis: HostedSynthesis | null;
};
type HostedInquiriesRead = Omit<InquiriesRead, 'inquiries'> & {
  labels: Record<string, string>;
  inquiries: HostedInquiry[];
};

const CLOSED_INQUIRY_KEYS = [
  'case_id', 'case_refs', 'inquiry_id', 'questions', 'recorded_at', 'recorded_by',
  'status', 'synthesis',
];
const CLOSED_SYNTHESIS_KEYS = [
  'case_refs', 'question_ids', 'recorded_at', 'recorded_by', 'synthesis', 'synthesis_id',
];
const HOSTED_AUTHOR_KEYS = ['recorded_by_label', 'recorded_by_label_source'];

function setCookies(response: Injected): string[] {
  const raw = response.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieFor(response: Injected, name: string): string | null {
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
  assert.equal(started.statusCode, 302, started.body);
  const state = new URL(String(started.headers.location)).searchParams.get('state');
  assert.ok(state);
  const stateCookie = cookieFor(started, 'ares_auth_state');
  assert.ok(stateCookie);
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

function disputeRecord(nativeId: string, invoiceId: string): SourceRecord {
  return {
    v: '1.0',
    subject: { org_id: 'org-a', source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: '2026-12-20T08:00:00.000Z',
    actor: 'billing-clerk',
    actor_kind: 'human',
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: 18200, currency: 'USD' },
  };
}

function contractQuestion(question: HostedQuestion): InquiryQuestionView {
  const {
    answer_recorded_at: _answerRecordedAt, answer_source: _answerSource, ...contract
  } = question;
  return contract;
}

function contractInquiries(read: HostedInquiriesRead): InquiriesRead {
  return {
    v: read.v, case_id: read.case_id,
    inquiries: read.inquiries.map((inquiry) => {
      const {
        recorded_by_label: _inquiryLabel, recorded_by_label_source: _inquirySource,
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

// The Finding display-label fallback convention, repeated here so the fixture
// can assert the exact honest fallback for an unknown or nameless author.
function fallbackMemberLabel(principalId: string): string {
  if (principalId === 'admin') return 'Lab owner';
  if (principalId === 'analyst') return 'Analyst';
  if (principalId === 'viewer') return 'Viewer';
  const suffix = principalId.replace(/^analyst-/, '').replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 4).toUpperCase();
  return suffix ? `Analyst ${suffix}` : 'Analyst';
}

test('P16C hosted inquiry labels: exact recorded authors carry display labels without owning a case; manual v1 stays closed', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const ownerUser: VerifiedZoltraUser = {
        subject: 'zoltra-inquiry-owner-1', email: 'owen.inquiry@zoltra.test',
        email_verified: true, givenName: 'Owen', familyName: 'Owner',
      };
      const authorUser: VerifiedZoltraUser = {
        subject: 'zoltra-inquiry-author-2', email: 'ava.inquiry@zoltra.test',
        email_verified: true, givenName: 'Ava', familyName: 'Author',
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-inquiry-viewer-3', email: 'vic.inquiry@zoltra.test',
        email_verified: true, givenName: 'Vic', familyName: 'Viewer',
      };
      const owner = await signIn(hosted, provider, ownerUser);
      const author = await signIn(hosted, provider, authorUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const ownerMe = await meOf(owner);
      const authorMe = await meOf(author);
      const viewerMe = await meOf(viewer);
      assert.equal(ownerMe.role, 'operator');
      assert.equal(authorMe.role, 'operator');
      assert.equal(ownerMe.display_name, 'Owen O');
      assert.equal(authorMe.display_name, 'Ava A');
      assert.equal(viewerMe.display_name, 'Vic V');
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      // Fictional lab records: two separate cases; the author below opens none.
      const obsA = await store.ingest(connector, disputeRecord('inquiry-label-a-1', 'INV-INQ-A'));
      const obsB = await store.ingest(connector, disputeRecord('inquiry-label-b-1', 'INV-INQ-B'));
      const openedA = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'inquiry-label-open-a', evidence_ref: obsA.ref,
      });
      assert.equal(openedA.statusCode, 201, openedA.body);
      const caseA = openedA.json<{ case_id: string; owner: string }>();
      assert.equal(caseA.owner, ownerMe.principal_id);
      const openedB = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'inquiry-label-open-b', evidence_ref: obsB.ref,
      });
      assert.equal(openedB.statusCode, 201, openedB.body);
      const caseB = openedB.json<{ case_id: string }>().case_id;
      const authoredCases = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM cases WHERE lab_id=$1 AND owner=$2',
        [HOSTED_LAB, authorMe.principal_id]);
      assert.equal(authoredCases.rows[0]!.n, 0);

      // Anonymous reads stay 401 and a viewer still cannot start an inquiry.
      const anonymous = await get(`/api/v1/cases/${caseA.case_id}/inquiries`);
      assert.equal(anonymous.statusCode, 401, anonymous.body);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.deepEqual(anonymous.json(), { error: 'no_session' });
      const viewerStart = await post(`/api/v1/cases/${caseA.case_id}/inquiries`, viewer, {
        v: '1.0', request_id: 'inquiry-label-viewer-start', case_id: caseA.case_id,
        questions: [
          { question_id: 'q-viewer-a', question: 'Should a viewer inquiry be refused first?' },
          { question_id: 'q-viewer-b', question: 'Should a viewer inquiry be refused second?' },
        ],
      });
      assert.equal(viewerStart.statusCode, 403, viewerStart.body);
      assert.deepEqual(viewerStart.json(), { error: 'membership_required' });

      // The operator who owns no case records the inquiry through the existing
      // hosted write boundary; the manual-shaped POST response stays closed.
      const started = await post(`/api/v1/cases/${caseA.case_id}/inquiries`, author, {
        v: '1.0', request_id: 'inquiry-label-start-1', case_id: caseA.case_id,
        questions: [
          { question_id: 'q-label-a', question: 'What does the stored case record show first?' },
          { question_id: 'q-label-b', question: 'What does the stored case record leave uncertain second?' },
        ],
      });
      assert.equal(started.statusCode, 200, started.body);
      const created = started.json<ContractInquiry>();
      assert.ok(Value.Check(InquiryView, created));
      assert.equal(created.recorded_by, authorMe.principal_id);
      assert.equal(created.status, 'pending');
      assert.equal(Object.hasOwn(created, 'recorded_by_label'), false);
      assert.equal(created.questions.every((question) => question.status === 'completed'), true);

      // A different member records the synthesis, so inquiry and synthesis
      // attribution stay separate recorded authors.
      const synthesized = await post(`/api/v1/inquiries/${created.inquiry_id}/synthesis`, owner, {
        v: '1.0', request_id: 'inquiry-label-synth-1', inquiry_id: created.inquiry_id,
        case_id: caseA.case_id, case_refs: created.case_refs,
        question_ids: ['q-label-a', 'q-label-b'],
        synthesis: 'Read-only synthesis of the stored record; no action or authority is granted.',
      });
      assert.equal(synthesized.statusCode, 200, synthesized.body);
      const synthesis = synthesized.json<ContractInquirySynthesis>();
      assert.ok(Value.Check(InquirySynthesisView, synthesis));
      assert.equal(synthesis.recorded_by, ownerMe.principal_id);

      const listedResponse = await get(`/api/v1/cases/${caseA.case_id}/inquiries`, viewer);
      assert.equal(listedResponse.statusCode, 200, listedResponse.body);
      assert.equal(listedResponse.headers['cache-control'], 'no-store');
      const listed = listedResponse.json<HostedInquiriesRead>();
      const listedContract = contractInquiries(listed);
      assert.ok(Value.Check(InquiriesRead, listedContract),
        `inquiries contract: ${JSON.stringify(listedContract)}`);
      assert.deepEqual(Object.keys(listed).sort(), ['case_id', 'inquiries', 'labels', 'v']);
      assert.equal(listed.v, '1.0');
      assert.equal(listed.case_id, caseA.case_id);
      assert.equal(listed.inquiries.length, 1);
      const inquiry = listed.inquiries[0]!;
      assert.deepEqual(Object.keys(inquiry).sort(),
        [...CLOSED_INQUIRY_KEYS, ...HOSTED_AUTHOR_KEYS].sort());
      assert.equal(inquiry.inquiry_id, created.inquiry_id);
      assert.equal(inquiry.recorded_by, authorMe.principal_id);
      assert.equal(inquiry.recorded_at, created.recorded_at);
      assert.equal(inquiry.status, 'synthesized');
      assert.deepEqual(inquiry.questions.map(contractQuestion), created.questions);
      assert.equal(inquiry.recorded_by_label, 'Ava A');
      assert.equal(inquiry.recorded_by_label_source, 'profile');
      assert.ok(inquiry.synthesis);
      assert.deepEqual(Object.keys(inquiry.synthesis).sort(),
        [...CLOSED_SYNTHESIS_KEYS, ...HOSTED_AUTHOR_KEYS].sort());
      assert.deepEqual(inquiry.synthesis, {
        ...synthesis, recorded_by_label: 'Owen O', recorded_by_label_source: 'profile',
      });
      assert.deepEqual(listed.labels, {
        [authorMe.principal_id]: 'Ava A',
        [ownerMe.principal_id]: 'Owen O',
      });
      for (const secret of [
        ownerUser.email, ownerUser.subject, authorUser.email, authorUser.subject,
        viewerUser.email, viewerUser.subject,
      ]) {
        assert.equal(listedResponse.body.includes(secret), false, secret);
      }
      for (const label of Object.values(listed.labels)) {
        assert.match(label, /^[A-Za-z][A-Za-z .'-]*$/);
        assert.equal(label.includes('@'), false);
      }

      // Another case in the same lab keeps an empty hosted-shaped listing.
      const empty = await get(`/api/v1/cases/${caseB}/inquiries`, viewer);
      assert.equal(empty.statusCode, 200, empty.body);
      assert.deepEqual(empty.json(), { v: '1.0', case_id: caseB, labels: {}, inquiries: [] });

      // Malformed and unknown case IDs keep the existing JSON error contract.
      const malformed = await get(`/api/v1/cases/${encodeURIComponent('bad case id!')}/inquiries`, viewer);
      assert.equal(malformed.statusCode, 422, malformed.body);
      assert.equal(malformed.headers['cache-control'], 'no-store');
      assert.deepEqual(malformed.json(), { error: 'invalid_contract' });
      const missing = await get('/api/v1/cases/case-missing-inquiry/inquiries', viewer);
      assert.equal(missing.statusCode, 404, missing.body);
      assert.match(String(missing.headers['content-type'] ?? ''), /^application\/json\b/i);
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.deepEqual(missing.json(), { error: 'case_not_found' });

      // Renaming the author updates only the resolved labels; stored author,
      // recording time, content and synthesis attribution stay unchanged.
      const renamed = await hosted.inject({
        method: 'PATCH', url: '/api/v1/me', headers: { cookie: author },
        payload: { display_name: 'Ava Night' },
      });
      assert.equal(renamed.statusCode, 200, renamed.body);
      const renamedResponse = await get(`/api/v1/cases/${caseA.case_id}/inquiries`, viewer);
      assert.equal(renamedResponse.statusCode, 200, renamedResponse.body);
      const afterRename = renamedResponse.json<HostedInquiriesRead>();
      assert.equal(afterRename.inquiries[0]?.inquiry_id, created.inquiry_id);
      assert.equal(afterRename.inquiries[0]?.recorded_by, authorMe.principal_id);
      assert.equal(afterRename.inquiries[0]?.recorded_at, created.recorded_at);
      assert.equal(afterRename.inquiries[0]?.recorded_by_label, 'Ava Night');
      assert.equal(afterRename.inquiries[0]?.recorded_by_label_source, 'profile');
      assert.equal(afterRename.inquiries[0]?.synthesis?.recorded_by, ownerMe.principal_id);
      assert.equal(afterRename.inquiries[0]?.synthesis?.recorded_by_label, 'Owen O');
      assert.equal(afterRename.inquiries[0]?.synthesis?.recorded_by_label_source, 'profile');
      assert.deepEqual(afterRename.labels, {
        [authorMe.principal_id]: 'Ava Night',
        [ownerMe.principal_id]: 'Owen O',
      });

      // The unchanged manual v1 route returns only the closed InquiriesRead
      // fields, with no hosted labels map or per-author label keys.
      const manualInquiries = new Inquiries({
        pool, aresLabId: HOSTED_LAB,
        child: {
          async run(): Promise<never> {
            throw new Error('manual_read_must_not_execute_inquiry');
          },
        },
      });
      const manual = manualApi(
        store, { labId: HOSTED_LAB, principalId: viewerMe.principal_id },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, manualInquiries,
      );
      try {
        const manualResponse = await manual.inject({
          method: 'GET', url: `/api/v1/cases/${caseA.case_id}/inquiries`,
        });
        assert.equal(manualResponse.statusCode, 200, manualResponse.body);
        const manualBody = manualResponse.json<InquiriesRead>();
        assert.ok(Value.Check(InquiriesRead, manualBody), manualResponse.body);
        assert.deepEqual(Object.keys(manualBody).sort(), ['case_id', 'inquiries', 'v']);
        assert.equal(Object.hasOwn(manualBody, 'labels'), false);
        assert.equal(manualBody.inquiries.length, 1);
        assert.equal(Object.hasOwn(manualBody.inquiries[0]!, 'recorded_by_label'), false);
        assert.equal(Object.hasOwn(manualBody.inquiries[0]!, 'recorded_by_label_source'), false);
        assert.ok(manualBody.inquiries[0]!.synthesis);
        assert.equal(Object.hasOwn(manualBody.inquiries[0]!.synthesis!, 'recorded_by_label'), false);
        assert.equal(Object.hasOwn(manualBody.inquiries[0]!.synthesis!, 'recorded_by_label_source'), false);
        assert.deepEqual(manualBody, listedContract);
      } finally {
        await manual.close();
      }
    } finally {
      await hosted.close();
    }
  });
});

test('P16C hosted inquiry labels: unknown or missing authors keep honest fallback labels and other labs stay isolated', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      const ownerUser: VerifiedZoltraUser = {
        subject: 'zoltra-inquiry-owner-4', email: 'opal.fallback@zoltra.test',
        email_verified: true, givenName: 'Opal', familyName: 'Owner',
      };
      const namelessUser: VerifiedZoltraUser = {
        subject: 'zoltra-inquiry-nameless-5', email: 'nameless.fallback@zoltra.test',
        email_verified: true,
      };
      const viewerUser: VerifiedZoltraUser = {
        subject: 'zoltra-inquiry-viewer-6', email: 'vera.fallback@zoltra.test',
        email_verified: true, givenName: 'Vera', familyName: 'Viewer',
      };
      const owner = await signIn(hosted, provider, ownerUser);
      const nameless = await signIn(hosted, provider, namelessUser);
      const viewer = await signIn(hosted, provider, viewerUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const ownerMe = await meOf(owner);
      const namelessMe = await meOf(nameless);
      const viewerMe = await meOf(viewer);
      assert.equal(ownerMe.display_name, 'Opal O');
      assert.equal(namelessMe.display_name, fallbackMemberLabel(namelessMe.principal_id));
      await pool.query("UPDATE memberships SET role='viewer' WHERE lab_id=$1 AND principal_id=$2",
        [HOSTED_LAB, viewerMe.principal_id]);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      const obs = await store.ingest(connector, disputeRecord('inquiry-fallback-1', 'INV-INQ-FALLBACK'));
      const opened = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'inquiry-fallback-open', evidence_ref: obs.ref,
      });
      assert.equal(opened.statusCode, 201, opened.body);
      const caseId = opened.json<{ case_id: string }>().case_id;
      const caseRefs = [obs.ref];

      // A signed-in member with no stored name records a real inquiry; its
      // label follows the generic fallback convention, never the email/login.
      const started = await post(`/api/v1/cases/${caseId}/inquiries`, nameless, {
        v: '1.0', request_id: 'inquiry-fallback-nameless-1', case_id: caseId,
        questions: [
          { question_id: 'q-fallback-a', question: 'What does the record show for a nameless author?' },
          { question_id: 'q-fallback-b', question: 'What uncertainty remains for a nameless author?' },
        ],
      });
      assert.equal(started.statusCode, 200, started.body);
      const created = started.json<ContractInquiry>();
      assert.ok(Value.Check(InquiryView, created));
      assert.equal(created.recorded_by, namelessMe.principal_id);
      const synthesized = await post(`/api/v1/inquiries/${created.inquiry_id}/synthesis`, owner, {
        v: '1.0', request_id: 'inquiry-fallback-synth-1', inquiry_id: created.inquiry_id,
        case_id: caseId, case_refs: created.case_refs,
        question_ids: ['q-fallback-a', 'q-fallback-b'],
        synthesis: 'Read-only synthesis for the fallback-label fixture; no action is authorized.',
      });
      assert.equal(synthesized.statusCode, 200, synthesized.body);

      // A legacy/automated inquiry row recorded by an id with no membership,
      // profile or session. The trigger keeps recorded rows immutable, so the
      // fixture inserts the recorded inquiry directly with its task packets.
      const automatedId = 'automated-worker';
      const legacyInquiryId = 'inquiry-legacy-worker-1';
      const legacyRecordedAt = '2026-12-24T10:00:00.000Z';
      const legacyQuestionIds = ['q-legacy-a', 'q-legacy-b'];
      const legacyRequest = {
        v: '1.0', request_id: 'legacy-worker-request-1', case_id: caseId,
        questions: [
          { question_id: 'q-legacy-a', question: 'What did the automated read observe first?' },
          { question_id: 'q-legacy-b', question: 'What did the automated read leave uncertain second?' },
        ],
      };
      await pool.query(`
        INSERT INTO p06_inquiries(
          lab_id,inquiry_id,request_id,case_id,case_refs,request,recorded_by,recorded_at)
        VALUES ($1,$2,$3,$4::uuid,$5::jsonb,$6::jsonb,$7,$8)`, [
        HOSTED_LAB, legacyInquiryId, 'legacy-worker-request-1', caseId,
        JSON.stringify(caseRefs), JSON.stringify(legacyRequest), automatedId, legacyRecordedAt,
      ]);
      for (const [ordinal, spec] of legacyRequest.questions.entries()) {
        const task = {
          v: '1.0', lab_id: HOSTED_LAB, inquiry_id: legacyInquiryId, case_id: caseId,
          question_id: spec.question_id, question: spec.question,
          case_refs: caseRefs,
          available_operations: [
            'evidence.read', 'entity.history', 'bill.read', 'bill.eligibility', 'business.status',
          ],
          expected_response: 'read_only_finding',
        };
        await pool.query(`
          INSERT INTO p06_inquiry_questions(
            lab_id,inquiry_id,ordinal,question_id,question,task,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`, [
          HOSTED_LAB, legacyInquiryId, ordinal, spec.question_id, spec.question,
          JSON.stringify(task), legacyRecordedAt,
        ]);
      }

      const listedResponse = await get(`/api/v1/cases/${caseId}/inquiries`, viewer);
      assert.equal(listedResponse.statusCode, 200, listedResponse.body);
      assert.equal(listedResponse.headers['cache-control'], 'no-store');
      const listed = listedResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listed)),
        `inquiries contract: ${JSON.stringify(contractInquiries(listed))}`);
      assert.equal(listed.inquiries.length, 2);
      assert.deepEqual(listed.labels, {
        [namelessMe.principal_id]: fallbackMemberLabel(namelessMe.principal_id),
        [ownerMe.principal_id]: 'Opal O',
        [automatedId]: fallbackMemberLabel(automatedId),
      });
      const legacy = listed.inquiries.find((inquiry) => inquiry.inquiry_id === legacyInquiryId);
      assert.ok(legacy);
      assert.equal(legacy.recorded_by, automatedId);
      assert.equal(legacy.recorded_by_label, fallbackMemberLabel(automatedId));
      assert.equal(legacy.recorded_by_label_source, 'fallback');
      assert.equal(legacy.recorded_at, legacyRecordedAt);
      assert.equal(legacy.status, 'pending');
      assert.deepEqual(legacy.questions.map((question) => question.question_id), legacyQuestionIds);
      assert.equal(legacy.questions.every((question) => question.status === 'pending'), true);
      assert.equal(legacy.synthesis, null);
      const namelessInquiry = listed.inquiries.find((inquiry) => inquiry.inquiry_id === created.inquiry_id);
      assert.ok(namelessInquiry);
      assert.equal(namelessInquiry.recorded_by, namelessMe.principal_id);
      assert.equal(namelessInquiry.recorded_by_label, fallbackMemberLabel(namelessMe.principal_id));
      assert.equal(namelessInquiry.recorded_by_label_source, 'fallback');
      assert.equal(namelessInquiry.synthesis?.recorded_by, ownerMe.principal_id);
      assert.equal(namelessInquiry.synthesis?.recorded_by_label, 'Opal O');
      assert.equal(namelessInquiry.synthesis?.recorded_by_label_source, 'profile');
      for (const secret of [
        ownerUser.email, ownerUser.subject, namelessUser.email, namelessUser.subject,
        viewerUser.email, viewerUser.subject,
      ]) {
        assert.equal(listedResponse.body.includes(secret), false, secret);
      }

      // If the stored profile row is missing, the resolved label for that
      // recorded id falls back honestly while stored attribution and time stay.
      await pool.query('DELETE FROM hosted_profiles WHERE lab_id=$1 AND principal_id=$2',
        [HOSTED_LAB, ownerMe.principal_id]);
      const afterProfileLoss = await get(`/api/v1/cases/${caseId}/inquiries`, viewer);
      assert.equal(afterProfileLoss.statusCode, 200, afterProfileLoss.body);
      const afterLoss = afterProfileLoss.json<HostedInquiriesRead>();
      const afterLossInquiry = afterLoss.inquiries.find((inquiry) => inquiry.inquiry_id === created.inquiry_id);
      assert.ok(afterLossInquiry);
      assert.equal(afterLossInquiry.synthesis?.recorded_by, ownerMe.principal_id);
      assert.equal(afterLossInquiry.synthesis?.recorded_by_label, fallbackMemberLabel(ownerMe.principal_id));
      assert.equal(afterLossInquiry.synthesis?.recorded_by_label_source, 'fallback');
      assert.equal(afterLossInquiry.recorded_by_label_source, 'fallback');
      assert.equal(afterLossInquiry.synthesis?.recorded_at, synthesized.json<ContractInquirySynthesis>().recorded_at);
      assert.equal(afterLoss.labels[ownerMe.principal_id], fallbackMemberLabel(ownerMe.principal_id));
      assert.equal(afterLoss.labels[namelessMe.principal_id], fallbackMemberLabel(namelessMe.principal_id));
      assert.equal(afterLoss.labels[automatedId], fallbackMemberLabel(automatedId));

      // Another lab has a case with a recorded inquiry; the hosted lab session
      // cannot see it or its inquiry through the case inquiries route.
      const otherLabObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' },
        disputeRecord('inquiry-other-lab-1', 'INV-INQ-OTHERLAB'));
      const otherLabCase = await store.changeCase(
        { labId: 'other-lab', principalId: 'outsider' },
        { v: '1.0', request_id: 'inquiry-other-lab-open', evidence_ref: otherLabObs.ref });
      const otherLabInquiries = new Inquiries({
        pool, aresLabId: 'other-lab',
        child: {
          async run(task) {
            return {
              v: '1.0', lab_id: 'other-lab', inquiry_id: task.inquiry_id,
              question_id: task.question_id, evidence_refs: [task.case_refs[0]],
              finding: 'Read-only summary of the other lab stored record.',
              uncertainty: 'Other lab fixture record only.',
            };
          },
        },
      });
      const otherStarted = await otherLabInquiries.start(
        { labId: 'other-lab', principalId: 'outsider' }, {
          v: '1.0', request_id: 'inquiry-other-lab-start', case_id: otherLabCase.case_id,
          questions: [
            { question_id: 'q-other-a', question: 'What does the other lab record show first?' },
            { question_id: 'q-other-b', question: 'What does the other lab record leave open second?' },
          ],
        });
      assert.ok(Value.Check(InquiryView, otherStarted));
      const isolated = await get(`/api/v1/cases/${otherLabCase.case_id}/inquiries`, viewer);
      assert.equal(isolated.statusCode, 404, isolated.body);
      assert.match(String(isolated.headers['content-type'] ?? ''), /^application\/json\b/i);
      assert.equal(isolated.headers['cache-control'], 'no-store');
      assert.deepEqual(isolated.json(), { error: 'case_not_found' });
      assert.equal(isolated.body.includes(otherStarted.inquiry_id), false);
      assert.equal(isolated.body.includes('outsider'), false);
    } finally {
      await hosted.close();
    }
  });
});

test('P16C hosted inquiry label provenance: a saved display name equal to the generated fallback differs from a genuinely unnamed author', async () => {
  await disposableLab(async (store, pool: Pool) => {
    const provider = new FixtureAuthKitProvider();
    const hosted = await createHostedApp({
      pool, provider, sessionSecret: SESSION_SECRET,
      redirectUri: REDIRECT_URI, labId: HOSTED_LAB, seed: true,
    });
    try {
      // Two fictional subjects whose generated principal ids share the same
      // first four suffix characters, so both generated fallback labels are
      // identical ("Analyst 7868") whether or not a profile name is saved.
      const ownerUser: VerifiedZoltraUser = {
        subject: 'zoltra-provenance-owner-1', email: 'quinn.provenance@zoltra.test',
        email_verified: true, givenName: 'Quinn', familyName: 'Owner',
      };
      const savedUser: VerifiedZoltraUser = {
        subject: 'zoltra-provenance-subject-133', email: 'saved.provenance@zoltra.test',
        email_verified: true,
      };
      const unnamedUser: VerifiedZoltraUser = {
        subject: 'zoltra-provenance-subject-187', email: 'unnamed.provenance@zoltra.test',
        email_verified: true,
      };
      const owner = await signIn(hosted, provider, ownerUser);
      const saved = await signIn(hosted, provider, savedUser);
      const unnamed = await signIn(hosted, provider, unnamedUser);
      const meOf = async (cookie: string) => {
        const response = await hosted.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ principal_id: string; role: string; display_name: string }>();
      };
      const ownerMe = await meOf(owner);
      const savedMe = await meOf(saved);
      const unnamedMe = await meOf(unnamed);
      assert.equal(ownerMe.display_name, 'Quinn O');
      assert.notEqual(savedMe.principal_id, unnamedMe.principal_id);
      const fallbackLabel = fallbackMemberLabel(savedMe.principal_id);
      assert.equal(fallbackLabel, fallbackMemberLabel(unnamedMe.principal_id));
      assert.equal(savedMe.display_name, fallbackLabel);
      assert.equal(unnamedMe.display_name, fallbackLabel);

      // The ordinary profile editor saves the exact generated fallback text as
      // this member's display name. The label text is unchanged, but it is now
      // a saved profile name rather than a generated stand-in.
      const patched = await hosted.inject({
        method: 'PATCH', url: '/api/v1/me', headers: { cookie: saved },
        payload: { display_name: fallbackLabel },
      });
      assert.equal(patched.statusCode, 200, patched.body);
      const patchedMe = patched.json<{ display_name: string; display_name_override: string | null }>();
      assert.equal(patchedMe.display_name, fallbackLabel);
      assert.equal(patchedMe.display_name_override, fallbackLabel);

      const get = (url: string, cookie?: string) => hosted.inject({
        method: 'GET', url, headers: cookie ? { cookie } : {},
      });
      const post = (url: string, cookie: string | null, payload: unknown) => hosted.inject({
        method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as Record<string, unknown>,
      });

      const obsA = await store.ingest(connector, disputeRecord('inquiry-provenance-a-1', 'INV-PROV-A'));
      const obsB = await store.ingest(connector, disputeRecord('inquiry-provenance-b-1', 'INV-PROV-B'));
      const openedA = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'provenance-open-a', evidence_ref: obsA.ref,
      });
      assert.equal(openedA.statusCode, 201, openedA.body);
      const caseA = openedA.json<{ case_id: string }>();
      const openedB = await post('/api/v1/cases', owner, {
        v: '1.0', request_id: 'provenance-open-b', evidence_ref: obsB.ref,
      });
      assert.equal(openedB.statusCode, 201, openedB.body);
      const caseB = openedB.json<{ case_id: string }>();

      // Case A: the saved-name member records the inquiry; the genuinely unnamed
      // member records the synthesis. Both labels are the same text.
      const startedA = await post(`/api/v1/cases/${caseA.case_id}/inquiries`, saved, {
        v: '1.0', request_id: 'provenance-start-a', case_id: caseA.case_id,
        questions: [
          { question_id: 'q-prov-a1', question: 'What does the saved-name author record first?' },
          { question_id: 'q-prov-a2', question: 'What does the saved-name author leave uncertain second?' },
        ],
      });
      assert.equal(startedA.statusCode, 200, startedA.body);
      const createdA = startedA.json<ContractInquiry>();
      assert.ok(Value.Check(InquiryView, createdA));
      assert.equal(createdA.recorded_by, savedMe.principal_id);
      const synthesisA = await post(`/api/v1/inquiries/${createdA.inquiry_id}/synthesis`, unnamed, {
        v: '1.0', request_id: 'provenance-synth-a', inquiry_id: createdA.inquiry_id,
        case_id: caseA.case_id, case_refs: createdA.case_refs,
        question_ids: ['q-prov-a1', 'q-prov-a2'],
        synthesis: 'Read-only synthesis recorded by the unnamed member for provenance proof.',
      });
      assert.equal(synthesisA.statusCode, 200, synthesisA.body);
      assert.equal(synthesisA.json<ContractInquirySynthesis>().recorded_by, unnamedMe.principal_id);

      // Case B: the unnamed member records the inquiry; the saved-name member
      // records the synthesis, so both roles are covered in both directions.
      const startedB = await post(`/api/v1/cases/${caseB.case_id}/inquiries`, unnamed, {
        v: '1.0', request_id: 'provenance-start-b', case_id: caseB.case_id,
        questions: [
          { question_id: 'q-prov-b1', question: 'What does the unnamed author record first?' },
          { question_id: 'q-prov-b2', question: 'What does the unnamed author leave uncertain second?' },
        ],
      });
      assert.equal(startedB.statusCode, 200, startedB.body);
      const createdB = startedB.json<ContractInquiry>();
      assert.ok(Value.Check(InquiryView, createdB));
      assert.equal(createdB.recorded_by, unnamedMe.principal_id);
      const synthesisB = await post(`/api/v1/inquiries/${createdB.inquiry_id}/synthesis`, saved, {
        v: '1.0', request_id: 'provenance-synth-b', inquiry_id: createdB.inquiry_id,
        case_id: caseB.case_id, case_refs: createdB.case_refs,
        question_ids: ['q-prov-b1', 'q-prov-b2'],
        synthesis: 'Read-only synthesis recorded by the saved-name member for provenance proof.',
      });
      assert.equal(synthesisB.statusCode, 200, synthesisB.body);
      assert.equal(synthesisB.json<ContractInquirySynthesis>().recorded_by, savedMe.principal_id);

      const listedAResponse = await get(`/api/v1/cases/${caseA.case_id}/inquiries`, owner);
      assert.equal(listedAResponse.statusCode, 200, listedAResponse.body);
      assert.equal(listedAResponse.headers['cache-control'], 'no-store');
      const listedA = listedAResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listedA)));
      assert.deepEqual(Object.keys(listedA).sort(), ['case_id', 'inquiries', 'labels', 'v']);
      assert.equal(listedA.inquiries.length, 1);
      const inquiryA = listedA.inquiries[0]!;
      assert.deepEqual(Object.keys(inquiryA).sort(),
        [...CLOSED_INQUIRY_KEYS, ...HOSTED_AUTHOR_KEYS].sort());
      assert.equal(inquiryA.recorded_by, savedMe.principal_id);
      assert.equal(inquiryA.recorded_by_label, fallbackLabel);
      assert.equal(inquiryA.recorded_by_label_source, 'profile');
      assert.ok(inquiryA.synthesis);
      assert.deepEqual(Object.keys(inquiryA.synthesis).sort(),
        [...CLOSED_SYNTHESIS_KEYS, ...HOSTED_AUTHOR_KEYS].sort());
      assert.equal(inquiryA.synthesis.recorded_by, unnamedMe.principal_id);
      assert.equal(inquiryA.synthesis.recorded_by_label, fallbackLabel);
      assert.equal(inquiryA.synthesis.recorded_by_label_source, 'fallback');
      assert.equal(inquiryA.recorded_by_label, inquiryA.synthesis.recorded_by_label);
      assert.notEqual(inquiryA.recorded_by_label_source, inquiryA.synthesis.recorded_by_label_source);
      assert.deepEqual(listedA.labels, {
        [savedMe.principal_id]: fallbackLabel,
        [unnamedMe.principal_id]: fallbackLabel,
      });
      for (const secret of [
        ownerUser.email, ownerUser.subject, savedUser.email, savedUser.subject,
        unnamedUser.email, unnamedUser.subject,
      ]) {
        assert.equal(listedAResponse.body.includes(secret), false, secret);
      }

      const listedBResponse = await get(`/api/v1/cases/${caseB.case_id}/inquiries`, owner);
      assert.equal(listedBResponse.statusCode, 200, listedBResponse.body);
      assert.equal(listedBResponse.headers['cache-control'], 'no-store');
      const listedB = listedBResponse.json<HostedInquiriesRead>();
      assert.ok(Value.Check(InquiriesRead, contractInquiries(listedB)));
      assert.equal(listedB.inquiries.length, 1);
      const inquiryB = listedB.inquiries[0]!;
      assert.equal(inquiryB.recorded_by, unnamedMe.principal_id);
      assert.equal(inquiryB.recorded_by_label, fallbackLabel);
      assert.equal(inquiryB.recorded_by_label_source, 'fallback');
      assert.ok(inquiryB.synthesis);
      assert.equal(inquiryB.synthesis.recorded_by, savedMe.principal_id);
      assert.equal(inquiryB.synthesis.recorded_by_label, fallbackLabel);
      assert.equal(inquiryB.synthesis.recorded_by_label_source, 'profile');
      assert.equal(inquiryB.recorded_by_label, inquiryB.synthesis.recorded_by_label);
      assert.notEqual(inquiryB.recorded_by_label_source, inquiryB.synthesis.recorded_by_label_source);

      // Removing the saved profile row keeps the generated label text but flips
      // provenance to "fallback" for both entries written by that member.
      await pool.query('DELETE FROM hosted_profiles WHERE lab_id=$1 AND principal_id=$2',
        [HOSTED_LAB, savedMe.principal_id]);
      const lostAResponse = await get(`/api/v1/cases/${caseA.case_id}/inquiries`, owner);
      assert.equal(lostAResponse.statusCode, 200, lostAResponse.body);
      const lostA = lostAResponse.json<HostedInquiriesRead>().inquiries[0]!;
      assert.equal(lostA.recorded_by, savedMe.principal_id);
      assert.equal(lostA.recorded_by_label, fallbackLabel);
      assert.equal(lostA.recorded_by_label_source, 'fallback');
      const lostBResponse = await get(`/api/v1/cases/${caseB.case_id}/inquiries`, owner);
      assert.equal(lostBResponse.statusCode, 200, lostBResponse.body);
      const lostB = lostBResponse.json<HostedInquiriesRead>().inquiries[0]!;
      assert.ok(lostB.synthesis);
      assert.equal(lostB.synthesis.recorded_by, savedMe.principal_id);
      assert.equal(lostB.synthesis.recorded_by_label, fallbackLabel);
      assert.equal(lostB.synthesis.recorded_by_label_source, 'fallback');

      // Another lab's recorded inquiry is not readable from this lab session and
      // exposes no foreign inquiry id or principal.
      const otherLabObs = await store.ingest(
        { labId: 'other-lab', connectorId: 'stub' },
        disputeRecord('inquiry-provenance-other-lab-1', 'INV-PROV-OTHERLAB'));
      const otherLabCase = await store.changeCase(
        { labId: 'other-lab', principalId: 'outsider' },
        { v: '1.0', request_id: 'provenance-other-lab-open', evidence_ref: otherLabObs.ref });
      const otherLabInquiries = new Inquiries({
        pool, aresLabId: 'other-lab',
        child: {
          async run(task) {
            return {
              v: '1.0', lab_id: 'other-lab', inquiry_id: task.inquiry_id,
              question_id: task.question_id, evidence_refs: [task.case_refs[0]],
              finding: 'Read-only summary of the other lab stored record.',
              uncertainty: 'Other lab fixture record only.',
            };
          },
        },
      });
      const otherStarted = await otherLabInquiries.start(
        { labId: 'other-lab', principalId: 'outsider' }, {
          v: '1.0', request_id: 'provenance-other-lab-start', case_id: otherLabCase.case_id,
          questions: [
            { question_id: 'q-prov-other-a', question: 'What does the other lab record show first?' },
            { question_id: 'q-prov-other-b', question: 'What does the other lab record leave open second?' },
          ],
        });
      assert.ok(Value.Check(InquiryView, otherStarted));
      const isolated = await get(`/api/v1/cases/${otherLabCase.case_id}/inquiries`, owner);
      assert.equal(isolated.statusCode, 404, isolated.body);
      assert.match(String(isolated.headers['content-type'] ?? ''), /^application\/json\b/i);
      assert.equal(isolated.headers['cache-control'], 'no-store');
      assert.deepEqual(isolated.json(), { error: 'case_not_found' });
      assert.equal(isolated.body.includes(otherStarted.inquiry_id), false);
      assert.equal(isolated.body.includes('outsider'), false);
    } finally {
      await hosted.close();
    }
  });
});
