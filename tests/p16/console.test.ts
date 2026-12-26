// P16 console rules that decide what an analyst may rely on. The functions are
// taken from the shipped script by name, so this checks the code that is served.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../../apps/web-hosted/console.js', import.meta.url), 'utf8');

function take(names: string[], globals: Record<string, unknown>): Record<string, (...args: unknown[]) => unknown> {
  const code = names.map((name) => {
    const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `missing ${name}`);
    return source.slice(start, source.indexOf('\n}\n', start) + 3);
  }).join('\n');
  return vm.runInNewContext(`${code}\n({ ${names.join(', ')} })`, { ...globals }) as never;
}

const words = {
  whenAgo: (at: string) => at, formatTime: (at: string) => at, agoText: () => '1h ago',
  plainText: (text: string) => text, capitalize: (text: string) => text,
};
const NOW = Date.parse('2026-12-24T12:00:00Z');
const LEVELS = ['informational', 'low', 'medium', 'high', 'critical'];

test('a grant is shown as the server decided it, and never outlives the answer', () => {
  const consts = source.slice(source.indexOf('const GRANT_STATES = {'), source.indexOf('// The newest answer from the server'));
  const { grantState } = take(['grantState'], { ...words, serverNow: () => NOW, ...(vm.runInNewContext(`${consts}({ GRANT_STATES, GRANT_ANSWER_MS })`) as object) });
  const until = '2026-12-24T12:00:00Z';
  const at = (state: string, change: object = {}, read: object = {}, now = NOW - 1) => grantState!(
    { status: 'active', valid_from: '2026-12-23T00:00:00Z', valid_until: until, effective_state: state, effective_until: state === 'eligible' ? until : null, ...change },
    { checked_at: '2026-12-24T11:00:00Z', ...read }, now) as { label: string; live: boolean; ended: boolean; note: string };
  assert.deepEqual([at('eligible').label, at('eligible').live], ['Eligible', true]);
  assert.match(at('eligible').note, /still checks each action/);
  // The stored status says active in every case here. Only the server's answer counts.
  for (const state of ['paused', 'revoked', 'expired', 'not_yet_valid', 'scope_restricted', 'invalid', 'something-new', '']) assert.equal(at(state).live, false, state);
  assert.equal(at('something-new').label, 'Unknown');
  // A failed or missing answer after the end is never shown as eligible.
  assert.deepEqual([at('eligible', {}, { failed: true }).label, at('eligible', {}, { failed: true }).live], ['Not confirmed', false]);
  assert.equal(at('eligible', {}, {}, NOW + 3000).live, false);
  // A pause hides an expiry in the state, so the note has to say it.
  assert.match(at('paused', {}, { checked_at: '2026-12-24T12:00:00Z' }).note, /also ran out/);
  assert.doesNotMatch(at('paused').note, /also ran out/);
});

test('severity is the server value, and a missing value is not unassessed', () => {
  const { severityOf } = take(['severityOf'], { ...words, SEVERITIES: LEVELS });
  const of = (item: unknown) => ({ ...(severityOf!(item) as object) }) as { word: string; finding: string | null };
  assert.equal(of({ assessed_severity: null, finding_id: null }).word, 'Unassessed');
  assert.deepEqual([of({ assessed_severity: 'high', finding_id: 'f-1' }).word, of({ assessed_severity: 'high', finding_id: 'f-1' }).finding], ['high', 'f-1']);
  for (const item of [null, {}, { assessed_severity: undefined }, { assessed_severity: 'urgent' }]) assert.equal(of(item).word, 'Not read');
});

test('the queue sorts by severity, then oldest, then case ID, and Shift keeps its own order', () => {
  const { sortQueue, byUrgency } = take(['sortQueue', 'byUrgency'], { SEVERITIES: LEVELS });
  const entry = (case_id: string, assessed_severity: string | null, opened_at: string, rank?: number) => ({ item: { case_id, assessed_severity, opened_at }, need: rank === undefined ? null : { rank } });
  const list = [entry('u-new', null, '2026-12-24T09:00:00Z', 0), entry('low', 'low', '2026-12-20T00:00:00Z'), entry('high-b', 'high', '2026-12-22T00:00:00Z'),
    entry('u-old', null, '2026-12-01T00:00:00Z'), entry('high-a', 'high', '2026-12-22T00:00:00.000Z', 1), entry('high-old', 'high', '2026-12-21T00:00:00Z'),
    entry('critical', 'critical', '2026-12-24T00:00:00Z'), entry('info', 'informational', '2026-12-01T00:00:00Z'), entry('medium', 'medium', '2026-12-24T00:00:00Z')];
  const ids = (sorted: unknown) => [...(sorted as Array<{ item: { case_id: string } }>)].map((each) => each.item.case_id);
  const want = ['critical', 'high-old', 'high-a', 'high-b', 'medium', 'low', 'info', 'u-old', 'u-new'];
  assert.deepEqual(ids(sortQueue!(list)), want);
  assert.deepEqual(ids(sortQueue!(list.slice().reverse())), want);
  assert.deepEqual(ids(byUrgency!(list)).slice(0, 2), ['u-new', 'high-a']);
});

test('contact with Zoltra is shown with its age and no made-up limit for how old is too old', () => {
  const { contactOf } = take(['contactOf'], { ...words, serverNow: () => NOW });
  const of = (status: unknown) => contactOf!(status) as { text: string; tone: string };
  assert.deepEqual({ ...of({ connection: 'connected', checked_at: '2026-12-23T12:00:00Z' }) }, { text: 'Zoltra last reached 1h ago', tone: '' });
  assert.equal(of({ connection: 'disconnected', checked_at: '2026-12-24T11:59:00Z' }).tone, 'warn');
  assert.equal(of({ connection: 'connected', checked_at: null }).tone, 'warn');
  assert.equal(of(undefined).text, 'Zoltra contact unknown');
});

test('the newest read of an invoice is used, whichever of its cases stored it', () => {
  const reads: Record<string, object[]> = {
    a: [{ at: '2026-12-23T10:00:00Z', caseId: 'a', anchor: 'x' }], b: [{ at: '2026-12-23T13:00:00Z', caseId: 'b', anchor: 'y' }],
    other: [{ at: '2026-12-24T09:00:00Z', caseId: 'other', anchor: 'z' }],
  };
  const { latestInvoiceRead } = take(['latestInvoiceRead'], { erpReads: (entry: { case_id: string }) => reads[entry.case_id] });
  const entry = (id: string, org = 'org-a') => ({ case_id: id, org_id: org, native_invoice_id: 'PI-1' });
  const latest = (all: object[]) => (latestInvoiceRead!(entry('a'), all) as { caseId: string }).caseId;
  assert.equal(latest([entry('a'), entry('b')]), 'b');
  // The same invoice name in another organization is another invoice.
  assert.equal(latest([entry('a'), entry('other', 'org-b')]), 'a');
  assert.equal(latestInvoiceRead!(null, []), null);
});

test('a prepared handoff keeps every required fact at every size, and marks what it cut', () => {
  const start = source.indexOf('const FACT_SIZES = [');
  const { FACT_SIZES, CUT_LINE } = vm.runInNewContext(`${source.slice(start, source.indexOf('// The analyst\'s own conclusion', start))}({ FACT_SIZES, CUT_LINE })`) as { FACT_SIZES: object[]; CUT_LINE: string };
  const long = (word: string) => `${word} `.repeat(80);
  const finding = (id: string, severity: string) => ({ finding_id: id, severity, subject: `Subject ${id}`, observed_behavior: long('seen'), why: long('why'), uncertainty: `Unsure ${id}`, contrary_evidence: ['Against.'], authored_by_label: 'Ann', recorded_at: 'T1', evidence_refs: [`ref-${id}`] });
  const check = (n: number, summary: string) => ({ next_check_owner_label: `Owner${n}`, created_at: `S${n}`, next_check: { summary, due_at: `D${n}` } });
  const build = (findings: object[], checks: object[]) => take(['clip', 'findingsLine', 'recordedLine', 'preparedFacts'], {
    ...words, FACT_SIZES, CUT_LINE, currentFindings: () => findings, recordedChecks: () => checks, recordedOwner: (entry: { next_check_owner_label: string }) => entry.next_check_owner_label,
    waitingRequests: () => [], actionLabel: () => '', readWords: () => 'Not on hold',
    briefOf: () => ({ question: 'Was it intended?', stake: 'Stake.', wait: 'Waiting cost.', checked: ['ARES: two checks.', `Zoltra, T0: ${long('said')}`], unknown: ['Why it changed.', 'Any payment.'], recommend: 'Ask Finance.', amounts: { textContent: 'Amounts warning.' }, latest: { read: {}, by: 'ARES', at: 'T2', caseId: 'case-other-1' }, protection: { kind: 'lapsed' } }),
  }).preparedFacts as unknown as (item: object, all: object[], size?: object) => { text: string };
  const item = { case_id: 'case-main-1', finding_id: 'top', owner_display_name: 'Case Owner', scope: { native_invoice_id: 'PI-1', org_id: 'org' }, evidence_refs: ['e1', 'e2', 'e3', 'e4'] };
  const all = [{ case_id: 'case-main-1', observation: { ref: 'obs' } }];
  const busy = build([finding('new', 'low'), finding('mid', 'low'), finding('top', 'critical')], [check(1, long('bank')), check(2, long('letter'))]);
  let last = Infinity;
  for (const size of FACT_SIZES) {
    const { text } = busy(item, all, size);
    for (const need of ['Question: Was it intended?', 'At risk: Stake. Waiting cost.', 'Not known: Why it changed. Any payment.', 'Case owner: Case Owner.', 'Next step: Ask Finance.', 'critical: Subject top.', 'Not sure: Unsure top.', '1 more is in the case timeline',
      'ARES: two checks.', 'Amounts warning.', 'Owner Owner1, due D1', 'Owner Owner2, due D2', 'case case-mai', 'case case-oth', 'record obs', 'on the case.', CUT_LINE]) assert.ok(text.includes(need), `${JSON.stringify(size)} lost ${need}\n${text}`);
    assert.ok(text.length <= last); last = text.length;
  }
  assert.ok(!build([], [])(item, all, FACT_SIZES[0]).text.includes('more is in'));
  const quiet = build([], [])(item, all, FACT_SIZES[FACT_SIZES.length - 1]).text;
  assert.ok(quiet.includes('None recorded: findings by people, decision waiting, next ARES check, checks already handed over.') && quiet.includes('Case owner: Case Owner.') && quiet.includes('Sources: '), quiet);
});
