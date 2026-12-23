import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { operator, viewer } from '../../apps/api/synthetic.js';
import { Store } from '../../packages/core/store.js';
import {
  CaseLinkClaim, CaseLinksRead, InquiriesRead, InquiryChildResult, InquirySynthesisView,
  InquiryTask, InquiryView,
} from '../../packages/contracts/p06.js';
import {
  CaseRead, EvidencePage as EvidencePageSchema, SourceRecord,
  type CaseSnapshot, type Observation,
} from '../../packages/contracts/v1.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { CaseLinks } from '../../packages/p06/links.js';
import { Inquiries, type InquiryChildAdapter } from '../../packages/p06/inquiries.js';
import { disposableP04Db, p04Counts } from '../p04/fixture.js';
import {
  THIRTY_SIGNAL_ARRIVAL_COUNTS, THIRTY_SIGNAL_CONNECTOR, THIRTY_SIGNAL_LAB,
  THIRTY_SIGNAL_LATE_CORRECTION_KEY, THIRTY_SIGNAL_OBSERVATIONS, THIRTY_SIGNAL_SCOPES,
  THIRTY_SIGNAL_SUBJECTS, thirtySignalObservation, type ThirtySignalObservation,
} from './thirty-signal-fixture.js';

type Client = ReturnType<typeof manualApi>;
type EvidencePage = Static<typeof EvidencePageSchema>;

const READ_ONLY_OPERATIONS = [
  'evidence.read', 'entity.history', 'bill.read', 'bill.eligibility', 'business.status',
];

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function clock(start: string) {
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
  calls: InquiryTask[] = [];
  handler: (task: InquiryTask) => Promise<unknown> = async () => {
    throw new Error('test child handler is not configured');
  };
  async run(task: InquiryTask): Promise<unknown> {
    this.calls.push(task);
    return this.handler(task);
  }
}

test('P06 thirty-signal fixture: two arrival groups, lookalike refusal, urgent evidence during a pending inquiry and revised final synthesis', async (t) => {
  await disposableP04Db(async (pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    await pool.query(`
      INSERT INTO labs VALUES ('copperline'), ('other-lab');
      INSERT INTO memberships VALUES
        ('copperline','analyst','operator'), ('copperline','viewer','viewer'),
        ('copperline','admin','owner'), ('other-lab','outsider','operator');
    `);
    for (const scope of THIRTY_SIGNAL_SCOPES) {
      await pool.query(
        'INSERT INTO connector_scopes VALUES ($1,$2,$3,$4)',
        [THIRTY_SIGNAL_LAB, THIRTY_SIGNAL_CONNECTOR, scope.org_id, scope.source],
      );
    }
    await pool.query("INSERT INTO connector_scopes VALUES ('other-lab','stub','org-a','billing')");

    const store = new Store(pool);
    const child = new TestChild();
    const links = new CaseLinks({ pool, now: clock('2026-12-22T14:00:00.000Z') });
    const inquiries = new Inquiries({
      pool, aresLabId: THIRTY_SIGNAL_LAB, child, now: clock('2026-12-22T15:00:00.000Z'),
    });
    const clients: Client[] = [];
    const open = (actor: Parameters<typeof manualApi>[1]) => {
      const client = manualApi(store, actor, undefined, links, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, inquiries);
      clients.push(client);
      return client;
    };
    const api = open(operator);
    const reader = open(viewer);
    const owner = open({ labId: THIRTY_SIGNAL_LAB, principalId: 'admin' });
    const ingestConnector = { labId: THIRTY_SIGNAL_LAB, connectorId: THIRTY_SIGNAL_CONNECTOR };
    const mainEvidenceQuery = '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id='
      + THIRTY_SIGNAL_SUBJECTS.main.native_invoice_id;

    const firstGroup = THIRTY_SIGNAL_OBSERVATIONS.filter((entry) => entry.arrival === 'first-group');
    const secondGroup = THIRTY_SIGNAL_OBSERVATIONS.filter((entry) => entry.arrival === 'second-group');
    const secondGroupDuringPending = secondGroup.filter(
      (entry) => entry.key !== THIRTY_SIGNAL_LATE_CORRECTION_KEY,
    );
    const lateCorrectionEntry = thirtySignalObservation(THIRTY_SIGNAL_LATE_CORRECTION_KEY);
    assert.equal(secondGroup.at(-1)?.key, THIRTY_SIGNAL_LATE_CORRECTION_KEY);
    const ingested = new Map<string, Observation>();
    const observationOf = (key: string): Observation => {
      const observation = ingested.get(key);
      if (!observation) throw new Error(`fixture observation was not ingested: ${key}`);
      return observation;
    };
    const observationCount = async () => (await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM observations WHERE lab_id=$1',
      [THIRTY_SIGNAL_LAB])).rows[0].n;
    const ingest = async (entry: ThirtySignalObservation): Promise<Observation> => {
      assert.ok(Value.Check(SourceRecord, entry.record), `fixture record invalid: ${entry.key}`);
      const observation = await store.ingest(ingestConnector, entry.record);
      ingested.set(entry.key, observation);
      return observation;
    };
    const evidenceFor = async (subject: {
      readonly org_id: string; readonly source: string; readonly native_invoice_id: string;
    }) => {
      const page = await call<EvidencePage>(reader,
        `/api/v1/evidence?org_id=${subject.org_id}&source=${subject.source}`
        + `&native_invoice_id=${subject.native_invoice_id}`, 200);
      assert.ok(Value.Check(EvidencePageSchema, page));
      return page.observations;
    };

    let mainCaseId = '';
    let relatedCaseId = '';
    let lookalikeCaseId = '';
    let supportCaseId = '';
    let erpCaseId = '';
    let initialInquiryId = '';
    let finalInquiryId = '';
    let initialSynthesis!: InquirySynthesisView;
    let finalSynthesis!: InquirySynthesisView;
    let initialInquiryView!: InquiryView;
    let mainCaseBaseline!: CaseRead;
    let lookalikeCaseBaseline!: CaseRead;
    let supportCaseBaseline!: CaseRead;
    let erpCaseBaseline!: CaseRead;
    let mainLinksBaseline!: CaseLinksRead;

    try {
      await t.test('first arrival group of eighteen is accepted once and grouped into one linked pair, one lookalike and separate work', async () => {
        assert.equal(THIRTY_SIGNAL_OBSERVATIONS.length, 30);
        assert.deepEqual({
          'first-group': firstGroup.length,
          'second-group': secondGroup.length,
        }, THIRTY_SIGNAL_ARRIVAL_COUNTS);
        assert.equal(secondGroupDuringPending.length, 11);
        assert.equal(new Set(THIRTY_SIGNAL_OBSERVATIONS.map((entry) => entry.key)).size, 30);
        assert.equal(new Set(THIRTY_SIGNAL_OBSERVATIONS.map((entry) => {
          const { org_id, source } = entry.record.subject;
          return `${org_id}/${source}/${entry.record.native_id}`;
        })).size, 30);
        const sourcesOf = (entries: readonly ThirtySignalObservation[]) =>
          [...new Set(entries.map((entry) => entry.record.subject.source))].sort();
        const orgsOf = (entries: readonly ThirtySignalObservation[]) =>
          [...new Set(entries.map((entry) => entry.record.subject.org_id))].sort();
        // The mixed set spans three source IDs and two organizations, and both arrival
        // groups contain all three sources and both organizations.
        assert.deepEqual(sourcesOf(THIRTY_SIGNAL_OBSERVATIONS), ['billing', 'erp', 'support']);
        assert.deepEqual(orgsOf(THIRTY_SIGNAL_OBSERVATIONS), ['org-a', 'org-b']);
        assert.deepEqual(sourcesOf(firstGroup), ['billing', 'erp', 'support']);
        assert.deepEqual(orgsOf(firstGroup), ['org-a', 'org-b']);
        assert.deepEqual(sourcesOf(secondGroup), ['billing', 'erp', 'support']);
        assert.deepEqual(orgsOf(secondGroup), ['org-a', 'org-b']);

        for (const entry of firstGroup) await ingest(entry);
        assert.equal(await observationCount(), 18);

        const openCase = async (key: string, requestId: string): Promise<CaseSnapshot> =>
          call<CaseSnapshot>(api, {
            method: 'POST', url: '/api/v1/cases',
            payload: { v: '1.0', request_id: requestId, evidence_ref: observationOf(key).ref },
          }, 201);
        const mainCase = await openCase('g1-main-01', 'thirty-signal-open-main');
        const relatedCase = await openCase('g1-main-02', 'thirty-signal-open-related');
        const lookalikeCase = await openCase('g1-lookalike', 'thirty-signal-open-lookalike');
        const supportCase = await openCase('g1-support0031-01', 'thirty-signal-open-support');
        const erpCase = await openCase('g1-erp0055-01', 'thirty-signal-open-erp');
        mainCaseId = mainCase.case_id;
        relatedCaseId = relatedCase.case_id;
        lookalikeCaseId = lookalikeCase.case_id;
        supportCaseId = supportCase.case_id;
        erpCaseId = erpCase.case_id;

        assert.deepEqual(mainCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.main });
        assert.deepEqual(relatedCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.main });
        assert.deepEqual(lookalikeCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.lookalike });
        assert.deepEqual(supportCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.support0031 });
        assert.deepEqual(erpCase.scope, { ...THIRTY_SIGNAL_SUBJECTS.erp0055 });
        mainCaseBaseline = await call<CaseRead>(reader, `/api/v1/cases/${mainCaseId}`, 200);
        lookalikeCaseBaseline = await call<CaseRead>(reader, `/api/v1/cases/${lookalikeCaseId}`, 200);
        supportCaseBaseline = await call<CaseRead>(reader, `/api/v1/cases/${supportCaseId}`, 200);
        erpCaseBaseline = await call<CaseRead>(reader, `/api/v1/cases/${erpCaseId}`, 200);
        assert.deepEqual(mainCaseBaseline.case, mainCase);
        assert.equal(mainCaseBaseline.changes.length, 1);
        assert.equal(mainCaseBaseline.changes[0].revision, 0);

        const mainRef = observationOf('g1-main-01').ref;
        const relatedRef = observationOf('g1-main-02').ref;
        const lookalikeRef = observationOf('g1-lookalike').ref;
        const supportRef = observationOf('g1-support0031-01').ref;
        const erpRef = observationOf('g1-erp0055-01').ref;
        const establishedClaim = await links.recordClaim(operator, {
          v: '1.0', request_id: 'thirty-signal-link-main-related', from_case_id: mainCaseId,
          relation: 'same_business_object', candidate: { kind: 'case', case_id: relatedCaseId },
          source_refs: [mainRef, relatedRef],
        });
        assert.ok(Value.Check(CaseLinkClaim, establishedClaim));
        assert.equal(establishedClaim.recorded_by, 'analyst');
        const lookalikeClaim = await links.recordClaim(operator, {
          v: '1.0', request_id: 'thirty-signal-link-lookalike', from_case_id: mainCaseId,
          relation: 'same_business_object', candidate: { kind: 'case', case_id: lookalikeCaseId },
          source_refs: [mainRef, lookalikeRef],
        });
        const supportClaim = await links.recordClaim(operator, {
          v: '1.0', request_id: 'thirty-signal-link-support', from_case_id: mainCaseId,
          relation: 'same_business_object', candidate: { kind: 'case', case_id: supportCaseId },
          source_refs: [mainRef, supportRef],
        });
        const erpClaim = await links.recordClaim(operator, {
          v: '1.0', request_id: 'thirty-signal-link-erp', from_case_id: mainCaseId,
          relation: 'same_business_object', candidate: { kind: 'case', case_id: erpCaseId },
          source_refs: [mainRef, erpRef],
        });

        const mainLinks = await call<CaseLinksRead>(reader, `/api/v1/cases/${mainCaseId}/links`, 200);
        assert.ok(Value.Check(CaseLinksRead, mainLinks));
        assert.equal(mainLinks.links.length, 4);
        assert.equal(mainLinks.links.filter((link) => link.state === 'established').length, 1);
        const established = mainLinks.links.find((link) => link.link_id === establishedClaim.link_id);
        assert.ok(established);
        assert.equal(established.state, 'established');
        assert.equal(established.reason, 'same_business_object');
        assert.equal(established.linked_case_id, relatedCaseId);
        assert.deepEqual(established.source_refs, [mainRef, relatedRef]);
        assert.deepEqual(established.missing_refs, []);

        const refusedLookalike = mainLinks.links.find((link) => link.link_id === lookalikeClaim.link_id);
        assert.ok(refusedLookalike);
        assert.equal(refusedLookalike.state, 'refused');
        assert.equal(refusedLookalike.reason, 'invoice_number_not_identity');
        assert.equal(refusedLookalike.linked_case_id, null);
        assert.deepEqual(refusedLookalike.candidate, { kind: 'case', case_id: lookalikeCaseId });
        assert.deepEqual(refusedLookalike.source_refs, [mainRef, lookalikeRef]);
        // The lookalike is plausible: same display invoice number and amount, different business identity.
        const lookalikeObservation = observationOf('g1-lookalike');
        assert.equal(lookalikeObservation.facts.invoice_number,
          observationOf('g1-main-01').facts.invoice_number);
        assert.equal(lookalikeObservation.facts.amount_minor,
          observationOf('g1-main-01').facts.amount_minor);
        assert.notEqual(lookalikeObservation.subject.native_invoice_id,
          THIRTY_SIGNAL_SUBJECTS.main.native_invoice_id);
        assert.deepEqual(await call<Observation>(reader,
          `/api/v1/observations/${lookalikeRef}`, 200), lookalikeObservation);

        for (const [claim, caseId] of [
          [supportClaim, supportCaseId], [erpClaim, erpCaseId],
        ] as const) {
          const refused = mainLinks.links.find((link) => link.link_id === claim.link_id);
          assert.ok(refused);
          assert.equal(refused.state, 'refused');
          assert.equal(refused.reason, 'business_identity_mismatch');
          assert.equal(refused.linked_case_id, null);
          assert.deepEqual(refused.candidate, { kind: 'case', case_id: caseId });
        }

        const reciprocal = await call<CaseLinksRead>(reader,
          `/api/v1/cases/${relatedCaseId}/links`, 200);
        assert.equal(reciprocal.links.length, 1);
        assert.equal(reciprocal.links[0].state, 'established');
        assert.equal(reciprocal.links[0].linked_case_id, mainCaseId);
        for (const caseId of [lookalikeCaseId, supportCaseId, erpCaseId]) {
          const empty = await call<CaseLinksRead>(reader, `/api/v1/cases/${caseId}/links`, 200);
          assert.deepEqual(empty, { v: '1.0', case_id: caseId, links: [] });
        }

        const mainEvidence = await evidenceFor(THIRTY_SIGNAL_SUBJECTS.main);
        assert.deepEqual(mainEvidence.map((entry) => entry.ref), [mainRef, relatedRef]);
        assert.equal(mainEvidence.some((entry) => entry.ref === lookalikeRef), false);
        const lookalikeEvidence = await evidenceFor(THIRTY_SIGNAL_SUBJECTS.lookalike);
        assert.deepEqual(lookalikeEvidence.map((entry) => entry.ref), [lookalikeRef]);
        mainLinksBaseline = mainLinks;
      });

      await t.test('first inquiry stays pending while urgent second-arrival evidence remains visible', async () => {
        const bothArrived = deferred<void>();
        const resultResolvers = new Map<string, (raw: unknown) => void>();
        const blockedTasks: InquiryTask[] = [];
        child.handler = async (task) => {
          blockedTasks.push(task);
          if (blockedTasks.length === 2) bothArrived.resolve();
          return await new Promise<unknown>((resolve) => {
            resultResolvers.set(task.question_id, resolve);
          });
        };
        const initialInput = {
          v: '1.0' as const, request_id: 'thirty-signal-inquiry-1', case_id: mainCaseId,
          questions: [
            {
              question_id: 'q-initial-sequence',
              question: 'What dispute sequence does the case subject record, and is it consistent with the linked record?',
            },
            {
              question_id: 'q-initial-amount',
              question: 'What disputed amount and actor kind does the latest evidence for this subject record, and does it support urgent review?',
            },
          ],
        };
        const initialStart = inquiries.start(operator, initialInput);
        await withTimeout(bothArrived.promise, 3000, 'both initial inquiry children');
        assert.equal(blockedTasks.length, 2);
        assert.equal(child.calls.length, 2);
        assert.deepEqual(blockedTasks.map((task) => task.question_id).sort(),
          ['q-initial-amount', 'q-initial-sequence']);
        const mainRef = observationOf('g1-main-01').ref;
        for (const task of blockedTasks) {
          assert.ok(Value.Check(InquiryTask, task));
          assert.equal(task.lab_id, THIRTY_SIGNAL_LAB);
          assert.equal(task.case_id, mainCaseId);
          assert.deepEqual(task.case_refs, [mainRef]);
          assert.deepEqual(task.available_operations, READ_ONLY_OPERATIONS);
          assert.equal(task.available_operations.includes('bill.hold' as never), false);
          assert.equal(task.expected_response, 'read_only_finding');
        }
        assert.equal(blockedTasks[0].inquiry_id, blockedTasks[1].inquiry_id);
        initialInquiryId = blockedTasks[0].inquiry_id;

        const pendingRead = await call<InquiriesRead>(reader,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200);
        assert.ok(Value.Check(InquiriesRead, pendingRead));
        assert.equal(pendingRead.inquiries.length, 1);
        const pending = pendingRead.inquiries[0];
        assert.equal(pending.inquiry_id, initialInquiryId);
        assert.equal(pending.status, 'pending');
        assert.equal(pending.synthesis, null);
        assert.deepEqual(pending.case_refs, [mainRef]);
        assert.deepEqual(pending.questions.map((question) => question.status), ['pending', 'pending']);

        await assert.rejects(inquiries.recordSynthesis(operator, {
          v: '1.0', request_id: 'thirty-signal-synth-too-early', inquiry_id: initialInquiryId,
          case_id: mainCaseId, case_refs: [mainRef],
          question_ids: ['q-initial-sequence', 'q-initial-amount'],
          synthesis: 'Premature synthesis while urgent evidence is still arriving.',
        }), { status: 409, code: 'inquiry_still_pending' });

        // The first eleven records of the second arrival group land while both delegated
        // questions are still in flight; the late correction is the twelfth record.
        for (const entry of secondGroupDuringPending) await ingest(entry);
        assert.equal(await observationCount(), 29);
        const receivedAt = (entry: ThirtySignalObservation) => Date.parse(observationOf(entry.key).received_at);
        const firstGroupMax = Math.max(...firstGroup.map(receivedAt));
        const secondGroupMin = Math.min(...secondGroupDuringPending.map(receivedAt));
        assert.ok(firstGroupMax <= secondGroupMin);
        const urgent = observationOf('g2-urgent');
        assert.equal(urgent.source_revision, 3);
        assert.equal(urgent.facts.amount_minor, 250000);
        assert.deepEqual(urgent.subject, { ...THIRTY_SIGNAL_SUBJECTS.main });

        assert.deepEqual(await call<Observation>(reader,
          `/api/v1/observations/${urgent.ref}`, 200), urgent);
        const evidenceDuringFlight = await call<EvidencePage>(reader, mainEvidenceQuery, 200);
        assert.ok(Value.Check(EvidencePageSchema, evidenceDuringFlight));
        assert.deepEqual(evidenceDuringFlight.observations.map((entry) => entry.ref),
          [mainRef, observationOf('g1-main-02').ref, urgent.ref]);
        assert.equal(evidenceDuringFlight.observations.find(
          (entry) => entry.ref === urgent.ref)?.facts.amount_minor, 250000);
        assert.equal(evidenceDuringFlight.observations.some(
          (entry) => entry.ref === observationOf('g1-lookalike').ref), false);
        const caseDuringFlight = await call<CaseRead>(reader, `/api/v1/cases/${mainCaseId}`, 200);
        assert.deepEqual(caseDuringFlight, mainCaseBaseline);
        assert.deepEqual(caseDuringFlight.case.evidence_refs, [mainRef]);
        assert.equal(JSON.stringify(caseDuringFlight).includes(urgent.ref), false);
        const pendingAgain = await call<InquiriesRead>(reader,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200);
        assert.deepEqual(pendingAgain.inquiries, pendingRead.inquiries);
        assert.equal(pendingAgain.inquiries[0].status, 'pending');

        const resultForInitial = (task: InquiryTask) => ({
          v: '1.0', lab_id: THIRTY_SIGNAL_LAB, inquiry_id: task.inquiry_id,
          question_id: task.question_id, evidence_refs: [mainRef],
          finding: task.question_id === 'q-initial-sequence'
            ? 'Case evidence ref records human-actor revisions 1 and 2 of a duplicate supplier-invoice dispute on subject (org-a, billing, INV-2601-0042) at 18,200 minor units.'
            : 'A later service-actor entry in the case evidence record history raises the disputed amount to 250,000 minor units above the earlier 18,200 entries, supporting an elevated review.',
          uncertainty: 'Synthetic read-only fixture; no live ledger, payment or business-system read was performed.',
        });
        for (const task of blockedTasks) {
          const result = resultForInitial(task);
          assert.ok(Value.Check(InquiryChildResult, result));
          resultResolvers.get(task.question_id)!(result);
        }
        const initialCompleted = await initialStart;
        assert.ok(Value.Check(InquiryView, initialCompleted));
        assert.equal(initialCompleted.status, 'pending');
        assert.equal(initialCompleted.synthesis, null);
        assert.deepEqual(initialCompleted.questions.map((question) => question.status),
          ['completed', 'completed']);
        for (const question of initialCompleted.questions) {
          const task = blockedTasks.find((entry) => entry.question_id === question.question_id)!;
          assert.deepEqual(question.result, resultForInitial(task));
          assert.equal(question.rejection, null);
        }
        assert.equal(child.calls.length, 2);

        initialSynthesis = await inquiries.recordSynthesis(operator, {
          v: '1.0', request_id: 'thirty-signal-synth-1', inquiry_id: initialInquiryId,
          case_id: mainCaseId, case_refs: [mainRef],
          question_ids: ['q-initial-sequence', 'q-initial-amount'],
          synthesis: 'First synthesis before the late correction: the linked case records on subject (org-a, billing, INV-2601-0042) show human-recorded entries at 18,200 minor units followed by a service-recorded entry at 250,000 minor units that arrived while the inquiry was pending. Read-only conclusion: treat as an elevated duplicate-dispute review; INV-0042-LEGACY is excluded as invoice_number_not_identity and separate support/ERP work remains unlinked. No hold, permission, assignment or business action is authorized.',
        });
        assert.ok(Value.Check(InquirySynthesisView, initialSynthesis));
        assert.match(initialSynthesis.synthesis, /elevated duplicate-dispute review/);
        assert.match(initialSynthesis.synthesis, /250,000/);
        const afterInitial = await call<InquiriesRead>(reader,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200);
        assert.equal(afterInitial.inquiries.length, 1);
        assert.equal(afterInitial.inquiries[0].status, 'synthesized');
        assert.deepEqual(afterInitial.inquiries[0].synthesis, initialSynthesis);
        initialInquiryView = afterInitial.inquiries[0];
      });

      await t.test('late correction arrives and a second inquiry records a revised final synthesis while preserving the first', async () => {
        const correction = await ingest(lateCorrectionEntry);
        assert.equal(await observationCount(), 30);
        const priorReceived = Math.max(...[...firstGroup, ...secondGroupDuringPending]
          .map((entry) => Date.parse(observationOf(entry.key).received_at)));
        assert.ok(Date.parse(correction.received_at) >= priorReceived);
        assert.equal(correction.source_revision, 4);
        assert.equal(correction.facts.amount_minor, 18200);
        assert.equal(correction.actor_kind, 'human');
        assert.deepEqual(correction.subject, { ...THIRTY_SIGNAL_SUBJECTS.main });
        const mainRef = observationOf('g1-main-01').ref;
        const relatedRef = observationOf('g1-main-02').ref;
        const urgentRef = observationOf('g2-urgent').ref;
        assert.deepEqual(await call<Observation>(reader,
          `/api/v1/observations/${correction.ref}`, 200), correction);
        const correctedEvidence = await call<EvidencePage>(reader, mainEvidenceQuery, 200);
        assert.ok(Value.Check(EvidencePageSchema, correctedEvidence));
        assert.deepEqual(correctedEvidence.observations.map((entry) => entry.ref),
          [mainRef, relatedRef, urgentRef, correction.ref]);
        assert.equal(correctedEvidence.observations.at(-1)?.facts.amount_minor, 18200);
        assert.equal(correctedEvidence.observations.some(
          (entry) => entry.ref === observationOf('g1-lookalike').ref), false);
        assert.deepEqual(await call<CaseRead>(reader, `/api/v1/cases/${mainCaseId}`, 200),
          mainCaseBaseline);

        await assert.rejects(inquiries.recordSynthesis(operator, {
          v: '1.0', request_id: 'thirty-signal-synth-1-rewrite', inquiry_id: initialInquiryId,
          case_id: mainCaseId, case_refs: [mainRef],
          question_ids: ['q-initial-sequence', 'q-initial-amount'],
          synthesis: 'Attempt to rewrite the first synthesis with the corrected amount.',
        }), { status: 409, code: 'inquiry_already_synthesized' });

        child.handler = async (task) => {
          if (task.question_id === 'q-corrected-amount') {
            return {
              v: '1.0', lab_id: THIRTY_SIGNAL_LAB, inquiry_id: task.inquiry_id,
              question_id: task.question_id, evidence_refs: [mainRef],
              finding: 'The latest record is a human-actor correction at revision 4 recording 18,200 minor units, superseding the service-actor 250,000 entry at revision 3 on subject (org-a, billing, INV-2601-0042).',
              uncertainty: 'Synthetic read-only fixture; only recorded case evidence was read.',
            };
          }
          if (task.question_id === 'q-corrected-scope') {
            return {
              v: '1.0', lab_id: THIRTY_SIGNAL_LAB, inquiry_id: task.inquiry_id,
              question_id: task.question_id, evidence_refs: [mainRef],
              finding: 'The corrected 18,200 amount matches the earlier human entries and does not support an elevated review; the INV-0042-LEGACY lookalike and separate support/ERP subjects are not part of this business object.',
              uncertainty: 'Synthetic read-only fixture; no business action or permission is authorized.',
            };
          }
          throw new Error(`unexpected question in final inquiry: ${task.question_id}`);
        };
        const finalStartInput = {
          v: '1.0' as const, request_id: 'thirty-signal-inquiry-2', case_id: mainCaseId,
          questions: [
            {
              question_id: 'q-corrected-amount',
              question: 'After the late correction, what disputed amount is supported by the recorded evidence for this subject?',
            },
            {
              question_id: 'q-corrected-scope',
              question: 'Does the corrected record still support an elevated review, and which records remain separate?',
            },
          ],
        };
        const finalStarted = await inquiries.start(operator, finalStartInput);
        assert.ok(Value.Check(InquiryView, finalStarted));
        assert.equal(finalStarted.status, 'pending');
        assert.equal(finalStarted.synthesis, null);
        assert.deepEqual(finalStarted.case_refs, [mainRef]);
        assert.deepEqual(finalStarted.questions.map((question) => question.status),
          ['completed', 'completed']);
        assert.deepEqual(finalStarted.questions.map((question) => question.question_id),
          ['q-corrected-amount', 'q-corrected-scope']);
        finalInquiryId = finalStarted.inquiry_id;
        assert.notEqual(finalInquiryId, initialInquiryId);
        assert.equal(child.calls.length, 4);
        for (const task of child.calls) {
          assert.deepEqual(task.case_refs, [mainRef]);
          assert.deepEqual(task.available_operations, READ_ONLY_OPERATIONS);
          assert.equal(task.expected_response, 'read_only_finding');
        }

        finalSynthesis = await inquiries.recordSynthesis(operator, {
          v: '1.0', request_id: 'thirty-signal-synth-2', inquiry_id: finalInquiryId,
          case_id: mainCaseId, case_refs: [mainRef],
          question_ids: ['q-corrected-amount', 'q-corrected-scope'],
          synthesis: 'Revised synthesis after the late correction: the earlier elevated-review conclusion is withdrawn. The service-actor entry of 250,000 minor units at revision 3 was superseded by the late human-actor correction at revision 4, restoring 18,200 minor units for subject (org-a, billing, INV-2601-0042). The dispute reads as routine; INV-0042-LEGACY remains refused as invoice_number_not_identity and separate support/ERP work stays unlinked. No hold, permission, assignment or business action is authorized.',
        });
        assert.ok(Value.Check(InquirySynthesisView, finalSynthesis));
        assert.match(finalSynthesis.synthesis, /Revised synthesis/);
        assert.match(finalSynthesis.synthesis, /withdrawn/);
        assert.match(finalSynthesis.synthesis, /18,200/);
        assert.notEqual(finalSynthesis.synthesis_id, initialSynthesis.synthesis_id);
        assert.notEqual(finalSynthesis.synthesis, initialSynthesis.synthesis);

        const finalRead = await call<InquiriesRead>(reader,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200);
        assert.ok(Value.Check(InquiriesRead, finalRead));
        assert.equal(finalRead.inquiries.length, 2);
        assert.deepEqual(finalRead.inquiries.map((inquiry) => inquiry.inquiry_id),
          [initialInquiryId, finalInquiryId]);
        const preservedInitial = finalRead.inquiries[0];
        assert.deepEqual(preservedInitial, initialInquiryView);
        assert.equal(preservedInitial.status, 'synthesized');
        assert.deepEqual(preservedInitial.synthesis, initialSynthesis);
        assert.deepEqual(preservedInitial.case_refs, [mainRef]);
        const revised = finalRead.inquiries[1];
        assert.equal(revised.status, 'synthesized');
        assert.deepEqual(revised.case_refs, [mainRef]);
        assert.deepEqual(revised.synthesis, finalSynthesis);
        assert.deepEqual(revised.questions.map((question) => question.status),
          ['completed', 'completed']);
        assert.deepEqual((await call<InquiriesRead>(owner,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200)).inquiries, finalRead.inquiries);
        assert.deepEqual((await call<InquiriesRead>(api,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200)).inquiries, finalRead.inquiries);
        for (const caseId of [lookalikeCaseId, supportCaseId, erpCaseId]) {
          const empty = await call<InquiriesRead>(reader, `/api/v1/cases/${caseId}/inquiries`, 200);
          assert.deepEqual(empty, { v: '1.0', case_id: caseId, inquiries: [] });
        }
      });

      await t.test('thirty observations remain inspectable once and no case, P03/P04, staff or earlier synthesis changed', async () => {
        const urgentEntry = thirtySignalObservation('g2-urgent');
        const duplicate = await store.ingest(ingestConnector, urgentEntry.record);
        assert.equal(duplicate.ref, observationOf('g2-urgent').ref);
        assert.equal(await observationCount(), 30);
        await assert.rejects(store.ingest(ingestConnector, {
          ...urgentEntry.record,
          facts: { ...urgentEntry.record.facts, amount_minor: 250001 },
        }), { status: 409, code: 'source_record_conflict' });
        assert.equal(await observationCount(), 30);

        for (const entry of THIRTY_SIGNAL_OBSERVATIONS) {
          const expected = observationOf(entry.key);
          const read = await call<Observation>(reader, `/api/v1/observations/${expected.ref}`, 200);
          assert.deepEqual(read, expected);
          assert.equal(read.received_at.endsWith('Z'), true);
        }
        const mainRef = observationOf('g1-main-01').ref;
        const mainEvidence = await evidenceFor(THIRTY_SIGNAL_SUBJECTS.main);
        assert.deepEqual(mainEvidence.map((entry) => entry.ref),
          [mainRef, observationOf('g1-main-02').ref, observationOf('g2-urgent').ref,
            observationOf('late-correction').ref]);
        assert.equal(mainEvidence.some(
          (entry) => entry.ref === observationOf('g1-lookalike').ref), false);

        const caseRows = (await pool.query<{
          case_id: string; revision: number; status: string; evidence_ref: string;
        }>(`SELECT case_id::text AS case_id, revision, status, evidence_ref::text AS evidence_ref
          FROM cases ORDER BY lab_id, case_id`)).rows;
        assert.equal(caseRows.length, 5);
        assert.equal(caseRows.every((row) => row.revision === 0 && row.status === 'open'), true);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM case_changes')).rows[0].n, 5);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM p03_reviews')).rows[0].n, 0);
        assert.deepEqual(await p04Counts(pool, THIRTY_SIGNAL_LAB),
          { participants: 0, assignments: 0, messages: 0, commitments: 0, steps: 0 });
        assert.equal((await pool.query(
          'SELECT count(*)::int AS n FROM p04_responsibilities')).rows[0].n, 0);
        assert.equal((await pool.query(
          'SELECT count(*)::int AS n FROM p04_responsibility_obligations')).rows[0].n, 0);
        assert.deepEqual((await pool.query(`SELECT
          (SELECT count(*)::int FROM p06_staff_questions WHERE lab_id=$1) AS questions,
          (SELECT count(*)::int FROM p06_staff_question_deliveries WHERE lab_id=$1) AS deliveries,
          (SELECT count(*)::int FROM p06_staff_question_answers WHERE lab_id=$1) AS answers`,
        [THIRTY_SIGNAL_LAB])).rows[0], { questions: 0, deliveries: 0, answers: 0 });
        assert.deepEqual(await call<CaseRead>(reader, `/api/v1/cases/${mainCaseId}`, 200),
          mainCaseBaseline);
        for (const [caseId, baseline] of [
          [lookalikeCaseId, lookalikeCaseBaseline],
          [supportCaseId, supportCaseBaseline],
          [erpCaseId, erpCaseBaseline],
        ] as const) {
          assert.deepEqual(await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200), baseline);
          assert.deepEqual(await call<InquiriesRead>(reader,
            `/api/v1/cases/${caseId}/inquiries`, 200),
          { v: '1.0', case_id: caseId, inquiries: [] });
        }
        assert.deepEqual(await call<CaseLinksRead>(reader,
          `/api/v1/cases/${mainCaseId}/links`, 200), mainLinksBaseline);
        assert.deepEqual(await call<CaseLinksRead>(reader,
          `/api/v1/cases/${lookalikeCaseId}/links`, 200),
        { v: '1.0', case_id: lookalikeCaseId, links: [] });

        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_inquiries WHERE lab_id=$1',
          [THIRTY_SIGNAL_LAB])).rows[0].n, 2);
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_inquiry_questions')).rows[0].n, 4);
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_inquiry_question_results')).rows[0].n, 4);
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_inquiry_syntheses')).rows[0].n, 2);
        for (const [inquiryId, expected] of [
          [initialInquiryId, initialSynthesis.synthesis],
          [finalInquiryId, finalSynthesis.synthesis],
        ] as const) {
          const stored = (await pool.query<{ synthesis: string }>(
            `SELECT synthesis FROM p06_inquiry_syntheses WHERE lab_id=$1 AND inquiry_id=$2`,
          [THIRTY_SIGNAL_LAB, inquiryId])).rows[0];
          assert.equal(stored.synthesis, expected);
        }
        await assert.rejects(pool.query(
          'UPDATE p06_inquiry_syntheses SET synthesis=$3 WHERE lab_id=$1 AND inquiry_id=$2',
          [THIRTY_SIGNAL_LAB, initialInquiryId, 'Rewritten earlier explanation.']),
        (error: unknown) => error instanceof Error && error.message.includes('immutable'));
        await assert.rejects(pool.query(
          'DELETE FROM p06_inquiry_syntheses WHERE lab_id=$1 AND inquiry_id=$2',
          [THIRTY_SIGNAL_LAB, initialInquiryId]),
        (error: unknown) => error instanceof Error && error.message.includes('immutable'));

        const finalReadAgain = await call<InquiriesRead>(reader,
          `/api/v1/cases/${mainCaseId}/inquiries`, 200);
        assert.deepEqual(finalReadAgain.inquiries[0], initialInquiryView);
        assert.deepEqual(finalReadAgain.inquiries[1].synthesis, finalSynthesis);
      });
    } finally {
      await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    }
  });
});
