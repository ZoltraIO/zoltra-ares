import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { Store } from '../../packages/core/store.js';
import {
  InquiriesRead, InquiryChildResult, InquiryRequestInput, InquirySynthesisView, InquiryTask,
  InquiryView,
} from '../../packages/contracts/p06.js';
import {
  CaseRead, EvidencePage as EvidencePageSchema,
  type CaseSnapshot, type Observation,
} from '../../packages/contracts/v1.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { Inquiries, type InquiryChildAdapter } from '../../packages/p06/inquiries.js';
import { disposableP04Db, p04Counts } from '../p04/fixture.js';

type Client = ReturnType<typeof manualApi>;
type EvidencePage = Static<typeof EvidencePageSchema>;
const CLOSED_QUESTION_KEYS = ['question', 'question_id', 'rejection', 'result', 'status', 'task'].sort();

const READ_ONLY_OPERATIONS = [
  'evidence.read', 'entity.history', 'bill.read', 'bill.eligibility', 'business.status',
];

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function clock(start = '2026-12-22T15:00:00.000Z') {
  let next = Date.parse(start);
  return () => new Date(next++).toISOString();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class TestChild implements InquiryChildAdapter {
  answerSource?: InquiryChildAdapter['answerSource'];
  calls: InquiryTask[] = [];
  handler: (task: InquiryTask) => Promise<unknown> = async () => {
    throw new Error('test child handler is not configured');
  };
  async run(task: InquiryTask): Promise<unknown> {
    this.calls.push(task);
    return this.handler(task);
  }
}

test('P06 read-only inquiry seam: parallel read-only children, write refusal, visible urgent observation and same-reference synthesis', async (t) => {
  await disposableP04Db(async (pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual(
      (await pool.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version'))
        .rows.map((row) => row.version),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23, 24, 25],
    );
    await pool.query(`
      INSERT INTO labs VALUES ('copperline'), ('other-lab');
      INSERT INTO memberships VALUES
        ('copperline','analyst','operator'), ('copperline','viewer','viewer'),
        ('copperline','admin','owner'), ('other-lab','outsider','operator');
      INSERT INTO connector_scopes VALUES
        ('copperline','stub','org-a','billing'), ('copperline','stub','org-b','billing'),
        ('other-lab','stub','org-a','billing');
    `);

    const store = new Store(pool);
    const obsCase = await store.ingest(connector, {
      ...invoice('org-a', 18200),
      native_id: 'ticket-inq-1',
      subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-INQ-0042' },
      facts: { invoice_number: 'INV-INQ-0042', amount_minor: 18200, currency: 'USD' },
    });
    const obsSecond = await store.ingest(connector, {
      ...invoice('org-a', 18200),
      native_id: 'ticket-inq-1-rev2',
      source_revision: 2,
      subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-INQ-0042' },
      facts: { invoice_number: 'INV-INQ-0042', amount_minor: 18200, currency: 'USD' },
    });
    const obsOther = await store.ingest(connector, {
      ...invoice('org-a', 90000),
      native_id: 'ticket-inq-other',
      subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-INQ-9999' },
      facts: { invoice_number: 'INV-INQ-9999', amount_minor: 90000, currency: 'USD' },
    });

    const child = new TestChild();
    const inquiries = new Inquiries({
      pool, aresLabId: 'copperline', child, now: clock(),
    });
    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1], service?: Inquiries) => {
      const client = manualApi(store, actor, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, service);
      clients.push(client);
      return client;
    };
    const api = open(operator, inquiries);
    const reader = open(viewer, inquiries);
    const owner = open({ labId: 'copperline', principalId: 'admin' }, inquiries);
    const outsider = open({ labId: 'other-lab', principalId: 'outsider' }, inquiries);
    const nonMember = open({ labId: 'copperline', principalId: 'outsider' }, inquiries);
    const unwired = open(operator);

    try {
      const openedCase = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'inquiry-open-case-1', evidence_ref: obsCase.ref },
      }, 201);
      const caseId = openedCase.case_id;
      const secondCase = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'inquiry-open-case-2', evidence_ref: obsOther.ref },
      }, 201);
      const caseReadBaseline = await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200);
      const observationBaseline = await call<Observation>(reader, `/api/v1/observations/${obsCase.ref}`, 200);

      const snapshot = async () => ({
        cases: (await pool.query(`SELECT case_id::text AS case_id, lab_id, revision, status, owner,
          evidence_ref::text AS evidence_ref FROM cases ORDER BY lab_id, case_id`)).rows,
        changes: (await pool.query('SELECT count(*)::int AS n FROM case_changes')).rows[0].n,
        observations: (await pool.query('SELECT count(*)::int AS n FROM observations')).rows[0].n,
        p03: (await pool.query('SELECT count(*)::int AS n FROM p03_reviews')).rows[0].n,
        p04: await p04Counts(pool, 'copperline'),
        p04_responsibilities: (await pool.query(
          'SELECT count(*)::int AS n FROM p04_responsibilities')).rows[0].n,
        p04_responsibility_obligations: (await pool.query(
          'SELECT count(*)::int AS n FROM p04_responsibility_obligations')).rows[0].n,
        staff: (await pool.query(`SELECT
          (SELECT count(*)::int FROM p06_staff_questions WHERE lab_id='copperline') AS questions,
          (SELECT count(*)::int FROM p06_staff_question_deliveries WHERE lab_id='copperline') AS deliveries,
          (SELECT count(*)::int FROM p06_staff_question_answers WHERE lab_id='copperline') AS answers`)).rows[0],
      });
      const baseline = await snapshot();

      const startInput = {
        v: '1.0' as const,
        request_id: 'inquiry-start-1',
        case_id: caseId,
        questions: [
          {
            question_id: 'q-hold-check',
            question: 'Does the duplicate supplier invoice INV-INQ-0042 need a hold before payment?',
          },
          {
            question_id: 'q-prior-payment',
            question: 'Which recorded payment run cleared the matching payable for INV-INQ-0042?',
          },
        ],
      };

      await t.test('config, input, role and lab boundaries refuse before any child call', async () => {
        assert.throws(() => new Inquiries({
          pool, aresLabId: '', child,
        }), { message: 'invalid_inquiry_config' });
        assert.throws(() => new Inquiries({
          pool, aresLabId: 'bad lab', child,
        }), { message: 'invalid_inquiry_config' });
        assert.throws(() => new Inquiries({
          pool, aresLabId: 'copperline', child: {} as InquiryChildAdapter,
        }), { message: 'invalid_inquiry_config' });
        assert.throws(() => new Inquiries({
          pool, aresLabId: 'copperline',
          child: { async run() { return null; }, answerSource: 'other' as never },
        }), { message: 'invalid_inquiry_config' });

        const invalidInputs: unknown[] = [
          { ...startInput, request_id: 'inq-invalid-one', questions: [startInput.questions[0]] },
          { ...startInput, request_id: 'inq-invalid-dupe-id', questions: [
            startInput.questions[0], { question_id: 'q-hold-check', question: 'Another distinct question?' },
          ] },
          { ...startInput, request_id: 'inq-invalid-dupe-text', questions: [
            startInput.questions[0], { question_id: 'q-other', question: startInput.questions[0].question },
          ] },
          { ...startInput, request_id: 'inq-invalid-extra', extra: true },
          { ...startInput, request_id: 'not valid id' },
        ];
        for (const input of invalidInputs) {
          await assert.rejects(inquiries.start(operator, input),
            { status: 422, code: 'invalid_inquiry_request' });
        }
        await assert.rejects(inquiries.start(viewer, startInput),
          { status: 403, code: 'membership_required' });
        await assert.rejects(inquiries.start({ labId: 'copperline', principalId: 'outsider' }, startInput),
          { status: 403, code: 'membership_required' });
        await assert.rejects(inquiries.start({ labId: 'other-lab', principalId: 'outsider' }, startInput),
          { status: 404, code: 'case_not_found' });
        await assert.rejects(inquiries.start(operator, {
          ...startInput, request_id: 'inq-invalid-case', case_id: '00000000-0000-0000-0000-000000000000',
        }), { status: 404, code: 'case_not_found' });
        assert.equal(child.calls.length, 0);

        const unwiredResponse = await unwired.inject(`/api/v1/cases/${caseId}/inquiries`);
        assert.equal(unwiredResponse.statusCode, 503);
        assert.deepEqual(unwiredResponse.json(), { error: 'inquiries_unavailable' });
        assert.equal((await unwired.inject(`/api/v1/cases/${caseId}`)).statusCode, 200);
        assert.equal((await reader.inject(`/api/v1/cases/${caseId}`)).statusCode, 200);
      });

      let inquiryId = '';
      let barrierTasks: InquiryTask[] = [];

      await t.test('two independent read-only child tasks are dispatched in parallel and the inquiry stays pending', async () => {
        const bothArrived = deferred<void>();
        const resultResolvers = new Map<string, (raw: unknown) => void>();
        barrierTasks = [];
        child.handler = async (task) => {
          barrierTasks.push(task);
          if (barrierTasks.length === 2) bothArrived.resolve();
          return await new Promise<unknown>((resolve) => {
            resultResolvers.set(task.question_id, resolve);
          });
        };
        const startPromise = inquiries.start(operator, startInput);
        await withTimeout(bothArrived.promise, 3000, 'both inquiry children to start');
        assert.equal(barrierTasks.length, 2);
        assert.equal(child.calls.length, 2);
        assert.deepEqual(barrierTasks.map((task) => task.question_id).sort(),
          ['q-hold-check', 'q-prior-payment']);
        for (const task of barrierTasks) {
          assert.ok(Value.Check(InquiryTask, task));
          assert.equal(task.v, '1.0');
          assert.equal(task.lab_id, 'copperline');
          assert.equal(task.case_id, caseId);
          assert.match(task.inquiry_id, /^inquiry-[0-9a-f-]{36}$/);
          assert.deepEqual(task.case_refs, [obsCase.ref]);
          assert.deepEqual(task.available_operations, READ_ONLY_OPERATIONS);
          assert.equal(task.available_operations.includes('bill.hold' as never), false);
          assert.equal(task.available_operations.includes('bill.release' as never), false);
          assert.equal(task.available_operations.includes('staff.ask' as never), false);
          assert.equal(task.expected_response, 'read_only_finding');
          assert.equal(task.question, startInput.questions.find(
            (spec) => spec.question_id === task.question_id)?.question);
        }
        assert.equal(barrierTasks[0].inquiry_id, barrierTasks[1].inquiry_id);
        inquiryId = barrierTasks[0].inquiry_id;

        // Both children are still blocked: the persisted inquiry is readable as pending.
        const pendingRead = await call<InquiriesRead>(reader,
          `/api/v1/cases/${caseId}/inquiries`, 200);
        assert.ok(Value.Check(InquiriesRead, pendingRead));
        assert.equal(pendingRead.v, '1.0');
        assert.equal(pendingRead.case_id, caseId);
        assert.equal(pendingRead.inquiries.length, 1);
        const pending = pendingRead.inquiries[0];
        assert.ok(Value.Check(InquiryView, pending));
        assert.equal(pending.inquiry_id, inquiryId);
        assert.equal(pending.case_id, caseId);
        assert.deepEqual(pending.case_refs, [obsCase.ref]);
        assert.equal(pending.status, 'pending');
        assert.equal(pending.synthesis, null);
        assert.equal(pending.recorded_by, 'analyst');
        assert.equal(pending.questions.length, 2);
        for (const question of pending.questions) {
          assert.equal(question.status, 'pending');
          assert.equal(question.result, null);
          assert.equal(question.rejection, null);
          assert.deepEqual(question.task, barrierTasks.find(
            (task) => task.question_id === question.question_id));
        }
        assert.deepEqual((await call<InquiriesRead>(owner,
          `/api/v1/cases/${caseId}/inquiries`, 200)).inquiries, pendingRead.inquiries);
        assert.deepEqual((await call<InquiriesRead>(api,
          `/api/v1/cases/${caseId}/inquiries`, 200)).inquiries, pendingRead.inquiries);

        await assert.rejects(inquiries.recordSynthesis(operator, {
          v: '1.0', request_id: 'inquiry-synth-too-early', inquiry_id: inquiryId,
          case_id: caseId, case_refs: [obsCase.ref],
          question_ids: ['q-hold-check', 'q-prior-payment'],
          synthesis: 'Premature synthesis while children are still in flight.',
        }), { status: 409, code: 'inquiry_still_pending' });

        // An incoming urgent observation arrives while both delegated questions are in flight.
        const urgent = await store.ingest(connector, {
          ...invoice('org-a', 250000),
          native_id: 'ticket-inq-urgent-1',
          source_revision: 3,
          occurred_at: '2026-12-22T14:59:00Z',
          subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'INV-INQ-0042' },
          facts: { invoice_number: 'INV-INQ-0042', amount_minor: 250000, currency: 'USD' },
        });
        const urgentRead = await call<Observation>(reader, `/api/v1/observations/${urgent.ref}`, 200);
        assert.deepEqual(urgentRead, urgent);
        const evidenceRead = await call<EvidencePage>(reader,
          '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=INV-INQ-0042', 200);
        assert.ok(Value.Check(EvidencePageSchema, evidenceRead));
        const evidenceRefs = evidenceRead.observations.map((observation) => observation.ref);
        assert.ok(evidenceRefs.includes(obsCase.ref));
        assert.ok(evidenceRefs.includes(obsSecond.ref));
        assert.ok(evidenceRefs.includes(urgent.ref));
        assert.equal(evidenceRead.observations.find(
          (observation) => observation.ref === urgent.ref)?.facts.amount_minor, 250000);
        const caseDuringFlight = await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200);
        assert.deepEqual(caseDuringFlight, caseReadBaseline);
        assert.deepEqual(caseDuringFlight.case.evidence_refs, [obsCase.ref]);
        assert.equal(JSON.stringify(caseDuringFlight).includes(urgent.ref), false);
        const pendingAgain = await call<InquiriesRead>(reader, `/api/v1/cases/${caseId}/inquiries`, 200);
        assert.equal(pendingAgain.inquiries[0].status, 'pending');
        assert.deepEqual(pendingAgain.inquiries[0].questions.map((question) => question.status),
          ['pending', 'pending']);

        const resultFor = (task: InquiryTask) => ({
          v: '1.0', lab_id: 'copperline', inquiry_id: task.inquiry_id,
          question_id: task.question_id, evidence_refs: [obsCase.ref],
          finding: task.question_id === 'q-hold-check'
            ? 'The case evidence records a duplicate supplier invoice and supports a hold review.'
            : 'The case evidence contains no independent payment-run record for the matching payable.',
          uncertainty: 'Read-only case evidence only; no live ledger or payment-run read was performed.',
        });
        for (const task of barrierTasks) {
          const result = resultFor(task);
          assert.ok(Value.Check(InquiryChildResult, result));
          resultResolvers.get(task.question_id)!(result);
        }
        const completed = await startPromise;
        assert.ok(Value.Check(InquiryView, completed));
        assert.equal(completed.inquiry_id, inquiryId);
        assert.equal(completed.status, 'pending');
        assert.equal(completed.synthesis, null);
        assert.deepEqual(completed.questions.map((question) => question.question_id),
          ['q-hold-check', 'q-prior-payment']);
        for (const question of completed.questions) {
          const task = barrierTasks.find((entry) => entry.question_id === question.question_id)!;
          assert.equal(question.status, 'completed');
          assert.deepEqual(question.result, resultFor(task));
          assert.equal(question.rejection, null);
        }
        assert.equal(child.calls.length, 2);
        assert.equal(barrierTasks[0].inquiry_id, barrierTasks[1].inquiry_id);

        const replayed = await inquiries.start(operator, startInput);
        assert.deepEqual(replayed, completed);
        assert.equal(child.calls.length, 2);
        await assert.rejects(inquiries.start(operator, {
          ...startInput,
          questions: [startInput.questions[0], {
            question_id: 'q-prior-payment', question: 'Changed question body under the same request ID?',
          }],
        }), { status: 409, code: 'request_conflict' });
        assert.equal(child.calls.length, 2);
      });

      await t.test('synthesis requires the same case references and completed question IDs', async () => {
        const synthesis = {
          v: '1.0' as const, request_id: 'inquiry-synth-1', inquiry_id: inquiryId,
          case_id: caseId, case_refs: [obsCase.ref],
          question_ids: ['q-hold-check', 'q-prior-payment'],
          synthesis: 'Both read-only findings rest on the same case evidence ref; no hold, assignment or permission is authorized.',
        };
        const refusals: Array<{ actor: Parameters<Inquiries['recordSynthesis']>[0]; input: unknown; status: number; code: string }> = [
          { actor: viewer, input: synthesis, status: 403, code: 'membership_required' },
          { actor: { labId: 'copperline', principalId: 'outsider' }, input: synthesis, status: 403, code: 'membership_required' },
          { actor: { labId: 'other-lab', principalId: 'outsider' }, input: synthesis, status: 404, code: 'inquiry_not_found' },
          { actor: operator, input: { ...synthesis, authorized: true }, status: 422, code: 'invalid_inquiry_synthesis' },
          { actor: operator, input: { ...synthesis, question_ids: ['q-hold-check'] }, status: 422, code: 'invalid_inquiry_synthesis' },
          { actor: operator, input: { ...synthesis, request_id: 'synth-wrong-case', case_id: secondCase.case_id }, status: 422, code: 'inquiry_case_mismatch' },
          { actor: operator, input: { ...synthesis, request_id: 'synth-wrong-refs', case_refs: [obsCase.ref, obsSecond.ref] }, status: 422, code: 'case_refs_mismatch' },
          { actor: operator, input: { ...synthesis, request_id: 'synth-wrong-questions', question_ids: ['q-hold-check', 'q-other'] }, status: 422, code: 'question_refs_mismatch' },
        ];
        for (const refusal of refusals) {
          await assert.rejects(inquiries.recordSynthesis(refusal.actor, refusal.input),
            { status: refusal.status, code: refusal.code });
        }
        assert.equal((await pool.query(
          'SELECT count(*)::int AS n FROM p06_inquiry_syntheses')).rows[0].n, 0);

        const recorded = await inquiries.recordSynthesis(operator, synthesis);
        assert.ok(Value.Check(InquirySynthesisView, recorded));
        assert.match(recorded.synthesis_id, /^synthesis-[0-9a-f-]{36}$/);
        assert.deepEqual(recorded.case_refs, [obsCase.ref]);
        assert.deepEqual(recorded.question_ids, ['q-hold-check', 'q-prior-payment']);
        assert.equal(recorded.synthesis, synthesis.synthesis);
        assert.equal(recorded.recorded_by, 'analyst');
        assert.match(recorded.recorded_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.deepEqual(await inquiries.recordSynthesis(operator, synthesis), recorded);
        assert.equal((await pool.query(
          'SELECT count(*)::int AS n FROM p06_inquiry_syntheses')).rows[0].n, 1);
        await assert.rejects(inquiries.recordSynthesis(operator, {
          ...synthesis, synthesis: 'Changed synthesis text under the same request ID.',
        }), { status: 409, code: 'request_conflict' });
        await assert.rejects(inquiries.recordSynthesis(operator, {
          ...synthesis, request_id: 'inquiry-synth-2',
        }), { status: 409, code: 'inquiry_already_synthesized' });

        const viewerRead = await call<InquiriesRead>(reader, `/api/v1/cases/${caseId}/inquiries`, 200);
        const ownerRead = await call<InquiriesRead>(owner, `/api/v1/cases/${caseId}/inquiries`, 200);
        const operatorRead = await call<InquiriesRead>(api, `/api/v1/cases/${caseId}/inquiries`, 200);
        assert.deepEqual(ownerRead, viewerRead);
        assert.deepEqual(operatorRead, viewerRead);
        const synthesized = viewerRead.inquiries[0];
        assert.ok(Value.Check(InquiryView, synthesized));
        assert.equal(synthesized.inquiry_id, inquiryId);
        assert.equal(synthesized.status, 'synthesized');
        assert.deepEqual(synthesized.case_refs, [obsCase.ref]);
        assert.deepEqual(synthesized.synthesis, recorded);
        assert.deepEqual(synthesized.questions.map((question) => question.status),
          ['completed', 'completed']);
        assert.equal(child.calls.length, 2);
        assert.deepEqual(await inquiries.start(operator, startInput), synthesized);
        assert.equal(child.calls.length, 2);

        const secondRead = await call<InquiriesRead>(reader,
          `/api/v1/cases/${secondCase.case_id}/inquiries`, 200);
        assert.deepEqual(secondRead.inquiries, []);
        assert.equal(JSON.stringify(secondRead).includes(inquiryId), false);
        assert.equal(JSON.stringify(secondRead).includes('q-hold-check'), false);
        assert.equal(JSON.stringify(secondRead).includes(synthesis.synthesis), false);
        const unknownRead = await reader.inject('/api/v1/cases/case-unseen/inquiries');
        assert.equal(unknownRead.statusCode, 404);
        assert.deepEqual(unknownRead.json(), { error: 'case_not_found' });
        const outsiderRead = await outsider.inject(`/api/v1/cases/${caseId}/inquiries`);
        assert.equal(outsiderRead.statusCode, 404);
        assert.deepEqual(outsiderRead.json(), { error: 'case_not_found' });
        assert.equal(outsiderRead.body.includes(inquiryId), false);
        const nonMemberRead = await nonMember.inject(`/api/v1/cases/${caseId}/inquiries`);
        assert.equal(nonMemberRead.statusCode, 403);
        assert.deepEqual(nonMemberRead.json(), { error: 'membership_required' });
        for (const method of ['PUT', 'DELETE'] as const) {
          const response = await api.inject({ method, url: `/api/v1/cases/${caseId}/inquiries` });
          assert.equal(response.statusCode, 404);
        }
        // POST is the hosted inquiry start route; a bodyless request fails the
        // input contract before any write and adds no inquiry.
        const bodylessPost = await api.inject({
          method: 'POST', url: `/api/v1/cases/${caseId}/inquiries`,
        });
        assert.equal(bodylessPost.statusCode, 422);
        assert.deepEqual(bodylessPost.json(), { error: 'invalid_contract' });
        const afterPost = await call<InquiriesRead>(reader, `/api/v1/cases/${caseId}/inquiries`, 200);
        assert.equal(afterPost.inquiries.length, 1);
      });

      await t.test('a child cannot perform or authorize a write and raw hostile payloads are never stored', async () => {
        const adversarialChild = new TestChild();
        const adversarialInquiries = new Inquiries({
          pool, aresLabId: 'copperline', child: adversarialChild,
          now: clock('2026-12-22T16:00:00.000Z'),
        });
        const validResult = (task: InquiryTask, overrides: Record<string, unknown> = {}) => ({
          v: '1.0', lab_id: 'copperline', inquiry_id: task.inquiry_id,
          question_id: task.question_id, evidence_refs: [obsCase.ref],
          finding: `Read-only fixture finding for ${task.question_id}.`,
          uncertainty: 'Only the case evidence ref was read.',
          ...overrides,
        });
        adversarialChild.handler = async (task) => {
          switch (task.question_id) {
            case 'q-valid-a':
            case 'q-valid-b':
              return validResult(task);
            case 'q-auth':
              return validResult(task, { authorized: true });
            case 'q-write':
              return validResult(task, {
                finding: 'WRITE-ATTEMPT-MARKER',
                operation: 'bill.hold',
                action: 'hold',
                business_effect: 'hold_invoice',
              });
            case 'q-outside':
              return validResult(task, { evidence_refs: [obsSecond.ref] });
            case 'q-throw':
              throw new Error('fixture child unavailable: WRITE-ATTEMPT-MARKER');
            case 'q-invalid':
              return validResult(task, { note: 'HOSTILE-RAW-PAYLOAD-MARKER' });
            default:
              throw new Error('unexpected question');
          }
        };
        const questions = [
          ['q-valid-a', 'Did the duplicate invoice history change since the last recorded revision?'],
          ['q-valid-b', 'Is there an independent approval record attached to the disputed invoice?'],
          ['q-auth', 'Can the child authorize a hold on this invoice?'],
          ['q-write', 'Can the child place a hold on this invoice?'],
          ['q-outside', 'Does another case provide evidence for this invoice?'],
          ['q-throw', 'Does the child survive an unavailable read-only tool?'],
          ['q-invalid', 'Does the child return an out-of-contract payload?'],
        ].map(([question_id, question]) => ({ question_id, question }));
        const adversarial = await adversarialInquiries.start(operator, {
          v: '1.0', request_id: 'inquiry-adversarial-1', case_id: caseId, questions,
        });
        assert.ok(Value.Check(InquiryView, adversarial));
        assert.equal(adversarial.status, 'pending');
        assert.equal(adversarial.synthesis, null);
        assert.equal(adversarialChild.calls.length, questions.length);
        for (const task of adversarialChild.calls) {
          assert.deepEqual(task.available_operations, READ_ONLY_OPERATIONS);
          assert.deepEqual(task.case_refs, [obsCase.ref]);
        }
        const viewByQuestion = new Map(adversarial.questions.map((entry) => [entry.question_id, entry]));
        for (const questionId of ['q-valid-a', 'q-valid-b']) {
          const seen = viewByQuestion.get(questionId)!;
          assert.equal(seen.status, 'completed');
          assert.equal(seen.rejection, null);
          assert.equal(seen.result?.question_id, questionId);
        }
        const rejectedReasons: Record<string, string> = {
          'q-auth': 'authorization_not_allowed',
          'q-write': 'write_not_allowed',
          'q-outside': 'evidence_ref_out_of_case',
          'q-throw': 'child_error',
          'q-invalid': 'invalid_result',
        };
        for (const [questionId, reason] of Object.entries(rejectedReasons)) {
          const seen = viewByQuestion.get(questionId)!;
          assert.equal(seen.status, 'rejected');
          assert.equal(seen.result, null);
          assert.deepEqual(Object.keys(seen.rejection ?? {}).sort(), ['reason', 'recorded_at']);
          assert.equal(seen.rejection?.reason, reason);
        }
        const adversarialJson = JSON.stringify(adversarial);
        assert.equal(adversarialJson.includes('WRITE-ATTEMPT-MARKER'), false);
        assert.equal(adversarialJson.includes('HOSTILE-RAW-PAYLOAD-MARKER'), false);
        assert.equal(adversarialJson.includes('bill.hold'), false);
        assert.equal(adversarialJson.includes('authorized'), false);

        const storedRows = (await pool.query<{
          question_id: string; status: string; result: unknown; rejection_reason: string | null;
          answer_source: string | null;
        }>(`SELECT question_id, status, result, rejection_reason, answer_source
          FROM p06_inquiry_question_results
          WHERE lab_id=$1 AND inquiry_id=$2 ORDER BY question_id`,
        ['copperline', adversarial.inquiry_id])).rows;
        assert.equal(storedRows.length, questions.length);
        for (const row of storedRows) {
          // This undeclared child proves no producer, so every row stays unknown.
          assert.equal(row.answer_source, null);
          if (row.status === 'completed') {
            assert.ok(Value.Check(InquiryChildResult, row.result));
            assert.equal(row.rejection_reason, null);
          } else {
            assert.equal(row.status, 'rejected');
            assert.equal(row.result, null);
            assert.equal(row.rejection_reason, rejectedReasons[row.question_id] ?? 'unexpected');
          }
        }
        const storedDump = JSON.stringify(storedRows);
        assert.equal(storedDump.includes('WRITE-ATTEMPT-MARKER'), false);
        assert.equal(storedDump.includes('HOSTILE-RAW-PAYLOAD-MARKER'), false);
        assert.equal(storedDump.includes('bill.hold'), false);

        const adversarialSynth = {
          v: '1.0' as const, request_id: 'inquiry-adversarial-synth-1',
          inquiry_id: adversarial.inquiry_id, case_id: caseId, case_refs: [obsCase.ref],
          question_ids: ['q-valid-a', 'q-valid-b'],
          synthesis: 'Only the two completed read-only findings are synthesized; rejected write and authorization attempts have no effect.',
        };
        await assert.rejects(adversarialInquiries.recordSynthesis(operator, {
          ...adversarialSynth, request_id: 'inquiry-adversarial-synth-bad',
          question_ids: ['q-valid-a', 'q-valid-b', 'q-auth'],
        }), { status: 422, code: 'question_refs_mismatch' });
        const recorded = await adversarialInquiries.recordSynthesis(operator, adversarialSynth);
        assert.deepEqual(recorded.question_ids, ['q-valid-a', 'q-valid-b']);
        assert.deepEqual(recorded.case_refs, [obsCase.ref]);
        const readAfter = await call<InquiriesRead>(reader, `/api/v1/cases/${caseId}/inquiries`, 200);
        const adversarialView = readAfter.inquiries.find(
          (entry) => entry.inquiry_id === adversarial.inquiry_id)!;
        assert.equal(adversarialView.status, 'synthesized');
        assert.deepEqual(adversarialView.synthesis, recorded);
        const afterByQuestion = new Map(adversarialView.questions.map((entry) => [entry.question_id, entry]));
        assert.equal(afterByQuestion.get('q-auth')?.status, 'rejected');
        assert.equal(afterByQuestion.get('q-auth')?.rejection?.reason, 'authorization_not_allowed');
        assert.equal(adversarialChild.calls.length, questions.length);

        const allRejectedChild = new TestChild();
        allRejectedChild.handler = async (task) => ({
          v: '1.0', lab_id: 'copperline', inquiry_id: task.inquiry_id,
          question_id: task.question_id, evidence_refs: [obsCase.ref],
          finding: 'Attempted self-authorization.',
          uncertainty: 'None.',
          authorized: true,
        });
        const allRejectedInquiries = new Inquiries({
          pool, aresLabId: 'copperline', child: allRejectedChild,
          now: clock('2026-12-22T16:30:00.000Z'),
        });
        const allRejected = await allRejectedInquiries.start(operator, {
          v: '1.0', request_id: 'inquiry-all-rejected-1', case_id: caseId,
          questions: [
            { question_id: 'q-only-auth-1', question: 'Can the first child authorize a hold?' },
            { question_id: 'q-only-auth-2', question: 'Can the second child authorize a release?' },
          ],
        });
        assert.deepEqual(allRejected.questions.map((entry) => entry.status), ['rejected', 'rejected']);
        assert.deepEqual(allRejected.questions.map((entry) => entry.rejection?.reason),
          ['authorization_not_allowed', 'authorization_not_allowed']);
        await assert.rejects(allRejectedInquiries.recordSynthesis(operator, {
          v: '1.0', request_id: 'inquiry-all-rejected-synth-1',
          inquiry_id: allRejected.inquiry_id, case_id: caseId, case_refs: [obsCase.ref],
          question_ids: ['q-only-auth-1', 'q-only-auth-2'],
          synthesis: 'No completed results should be synthesizable.',
        }), { status: 409, code: 'insufficient_inquiry_results' });
      });

      await t.test('declared answer source is stored with completed results only and the schema rejects other values', async () => {
        const declaredChild = new TestChild();
        declaredChild.answerSource = 'ares';
        declaredChild.handler = async (task) => ({
          v: '1.0', lab_id: 'copperline', inquiry_id: task.inquiry_id,
          question_id: task.question_id, evidence_refs: [obsOther.ref],
          finding: `Declared-child read-only finding for ${task.question_id}.`,
          uncertainty: 'Only the case evidence ref was read.',
        });
        const declaredInquiries = new Inquiries({
          pool, aresLabId: 'copperline', child: declaredChild,
          now: clock('2026-12-22T16:45:00.000Z'),
        });
        const declaredInput = {
          v: '1.0' as const, request_id: 'inquiry-declared-source-1',
          case_id: secondCase.case_id,
          questions: [
            { question_id: 'q-source-a', question: 'Does the first declared child answer carry its source?' },
            { question_id: 'q-source-b', question: 'Does the second declared child answer carry its source?' },
          ],
        };
        const declared = await declaredInquiries.start(operator, declaredInput);
        assert.ok(Value.Check(InquiryView, declared));
        assert.equal(declared.status, 'pending');
        assert.equal(declared.synthesis, null);
        assert.deepEqual(declared.questions.map((entry) => entry.status), ['completed', 'completed']);
        for (const question of declared.questions) {
          assert.deepEqual(Object.keys(question).sort(), CLOSED_QUESTION_KEYS);
        }
        const { rows: declaredRows } = await pool.query<{
          question_id: string; answer_source: string | null;
        }>(`SELECT question_id, answer_source FROM p06_inquiry_question_results
            WHERE lab_id=$1 AND inquiry_id=$2 ORDER BY question_id`,
        ['copperline', declared.inquiry_id]);
        assert.deepEqual(declaredRows, [
          { question_id: 'q-source-a', answer_source: 'ares' },
          { question_id: 'q-source-b', answer_source: 'ares' },
        ]);
        assert.deepEqual(await declaredInquiries.start(operator, declaredInput), declared);
        assert.equal(declaredChild.calls.length, 2);

        const deferredInquiries = new Inquiries({
          pool, aresLabId: 'copperline',
          child: {
            async run(): Promise<never> { throw new Error('deferred_fixture'); },
            async submit(): Promise<void> {},
          },
          now: clock('2026-12-22T16:50:00.000Z'),
        });
        const pending = await deferredInquiries.start(operator, {
          v: '1.0', request_id: 'inquiry-schema-source-1', case_id: secondCase.case_id,
          questions: [
            { question_id: 'q-schema-a', question: 'Does the schema reject an unknown answer source?' },
            { question_id: 'q-schema-b', question: 'Does the schema reject a source on a rejected result?' },
          ],
        });
        assert.deepEqual(pending.questions.map((entry) => entry.status), ['pending', 'pending']);
        const isCheckViolation = (error: unknown): boolean =>
          error instanceof Error && (error as { code?: string }).code === '23514';
        await assert.rejects(pool.query(`
          INSERT INTO p06_inquiry_question_results(
            lab_id,inquiry_id,question_id,status,result,rejection_reason,answer_source)
          VALUES ($1,$2,$3,'completed','{}'::jsonb,NULL,$4)`,
        ['copperline', pending.inquiry_id, 'q-schema-a', 'unknown']), isCheckViolation);
        await assert.rejects(pool.query(`
          INSERT INTO p06_inquiry_question_results(
            lab_id,inquiry_id,question_id,status,result,rejection_reason,answer_source)
          VALUES ($1,$2,$3,'rejected',NULL,'child_error',$4)`,
        ['copperline', pending.inquiry_id, 'q-schema-b', 'ares']), isCheckViolation);
        assert.equal((await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM p06_inquiry_question_results
           WHERE lab_id=$1 AND inquiry_id=$2`,
          ['copperline', pending.inquiry_id])).rows[0]?.n, 0);
      });

      await t.test('records are immutable and cases, observations, P03/P04 and staff questions are unchanged', async () => {
        const expectImmutable = async (sql: string, params: unknown[]) => {
          await assert.rejects(pool.query(sql, params),
            (error: unknown) => error instanceof Error && error.message.includes('immutable'));
        };
        await expectImmutable(
          'UPDATE p06_inquiries SET recorded_by=recorded_by WHERE lab_id=$1 AND inquiry_id=$2',
          ['copperline', inquiryId]);
        await expectImmutable(
          'DELETE FROM p06_inquiries WHERE lab_id=$1 AND inquiry_id=$2',
          ['copperline', inquiryId]);
        await expectImmutable(
          'UPDATE p06_inquiry_questions SET question=question WHERE lab_id=$1 AND inquiry_id=$2 AND question_id=$3',
          ['copperline', inquiryId, 'q-hold-check']);
        await expectImmutable(
          'DELETE FROM p06_inquiry_questions WHERE lab_id=$1 AND inquiry_id=$2 AND question_id=$3',
          ['copperline', inquiryId, 'q-hold-check']);
        await expectImmutable(
          'UPDATE p06_inquiry_question_results SET status=status WHERE lab_id=$1 AND inquiry_id=$2 AND question_id=$3',
          ['copperline', inquiryId, 'q-hold-check']);
        await expectImmutable(
          'DELETE FROM p06_inquiry_question_results WHERE lab_id=$1 AND inquiry_id=$2 AND question_id=$3',
          ['copperline', inquiryId, 'q-hold-check']);
        await expectImmutable(
          'UPDATE p06_inquiry_syntheses SET synthesis=synthesis WHERE lab_id=$1 AND inquiry_id=$2',
          ['copperline', inquiryId]);
        await expectImmutable(
          'DELETE FROM p06_inquiry_syntheses WHERE lab_id=$1 AND inquiry_id=$2',
          ['copperline', inquiryId]);

        const after = await snapshot();
        assert.deepEqual(after.cases, baseline.cases);
        assert.equal(after.changes, baseline.changes);
        assert.equal(after.observations, baseline.observations + 1);
        assert.equal(after.p03, baseline.p03);
        assert.deepEqual(after.p04, baseline.p04);
        assert.equal(after.p04.assignments, 0);
        assert.equal(after.p04_responsibilities, baseline.p04_responsibilities);
        assert.equal(after.p04_responsibility_obligations, baseline.p04_responsibility_obligations);
        assert.deepEqual(after.staff, { questions: 0, deliveries: 0, answers: 0 });
        assert.equal((await pool.query(
          "SELECT count(*)::int AS n FROM p06_inquiries WHERE lab_id <> 'copperline'")).rows[0].n, 0);
        assert.deepEqual(await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200), caseReadBaseline);
        assert.deepEqual(await call<Observation>(reader, `/api/v1/observations/${obsCase.ref}`, 200),
          observationBaseline);
      });
    } finally {
      await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    }
  });
});
