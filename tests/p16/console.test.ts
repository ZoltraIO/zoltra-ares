// P16 console rules that decide what an analyst may rely on. The functions are
// taken from the shipped script by name, so this checks the code that is served.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { COLLECTOR_NOTICES } from '../../packages/contracts/v1.js';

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
// The later check of an invoice that was edited under a hold, and what it needs.
const EDITED = ['editedCheck', 'editedCleared', 'editedOpen', 'editedRead', 'editedFound', 'editedSaid'];
const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const sourceWords = () => vm.runInNewContext(`${between('const SOURCE_WORDS = {', '// Why the last try')}${between('const FAILURE_WORDS = {', '// Four separate facts')}({ SOURCE_WORDS, FAILURE_WORDS, NOTICE_WORDS })`) as object;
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
  // The summary has no time while any request waits for its first contact. That is
  // unknown, never a claim that Zoltra wasn't reached.
  for (const connection of ['connected', 'unknown', 'disconnected']) assert.deepEqual({ ...of({ connection, checked_at: null }) }, { text: 'Zoltra contact unknown', tone: 'warn' });
  assert.equal(of(undefined).text, 'Zoltra contact unknown');
  const { caseContact } = take(['contactOf', 'caseContact'], { ...words });
  const known = { defender_connection: 'connected', defender_checked_at: 'C' };
  assert.equal(caseContact!(known, { connection: 'connected', checked_at: 'C' }), 'Zoltra last reached 1h ago.');
  assert.match(caseContact!(known, { connection: 'unknown', checked_at: null }) as string, /^Zoltra last reached 1h ago\. That is the last contact on any request\. Other pages show it as unknown/);
  assert.equal(caseContact!({ ...known, defender_checked_at: null }, { connection: 'unknown', checked_at: null }), 'Zoltra contact unknown.');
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

test('the newest ERP read and later hold checks are told apart, and a missing or unread one is never called none', () => {
  const read = { name: 'PI-1' };
  const run = (kind: string, recheck: object, { at = 'T10', invoice = null, unread = false, latest = true, first = 'PI-1', done = 1 }: { at?: string; invoice?: object | null; unread?: boolean; latest?: boolean; first?: string; done?: number } = {}) => {
    const { stillUnknown } = take(['checkedInstead', 'holdChecks', 'holdDoubt', 'customerTold', 'standingFindings', 'stillUnknown'], { Date: { parse: (text: string) => (text ? Number(text.slice(1)) : NaN) }, formatTime: (text: string) => text,
      aboutInvoice: () => true, holdNames: () => [first], conflictIsAboutPeer: () => false, holdGone: () => false, repliesOf: () => [] });
    const action = { action_id: 'a1', impact: { recorded_at: 'T09' }, recheck };
    const entry = { org_id: 'o', native_invoice_id: 'PI-1', payment: { state: 'linked' }, work_items: Array.from({ length: done }, () => ({ kind: 'invoice.recheck', action_id: 'a1', status: 'completed' })), recheck: { independent: { invoice } } };
    return [...stillUnknown!(entry, { kind, action }, latest ? { read, at } : null, unread ? [{ unread: true, org_id: 'o', native_invoice_id: 'PI-1', case_id: 'case-two-2' }] : []) as string[]];
  };
  const after = (at: string) => `The invoice's ERP details after ${at}. ARES shows no newer ERP read of this invoice.`;
  const good = { last_result: 'held', last_checked_at: 'T20', last_confirmed_at: 'T20' }, lost = { last_result: 'unknown', last_checked_at: 'T30', last_confirmed_at: 'T20' };
  for (const kind of ['held', 'overdue']) assert.deepEqual(run(kind, good), [after('T10'), 'Whether the hold is still in place. The last check found it in place T20.']);
  assert.deepEqual(run('unknown', lost), [after('T10'), "Whether the hold is in place. A check found it in place T20. The last check, T30, couldn't confirm it."]);
  // An older good check is not said to be later than the read.
  assert.deepEqual(run('unknown', lost, { at: 'T25' }), [after('T25'), "Whether the hold is in place. The last check, T30, couldn't confirm it."]);
  // The read came from the newest check, no check finished, or the check read another invoice.
  for (const change of [{ at: 'T19', invoice: read }, { done: 0 }, { first: 'PI-9' }, { at: 'T20' }]) assert.deepEqual(run('held', good, change), [after(change.at ?? 'T10')]);
  assert.deepEqual(run('released', good), [after('T10')]);
  assert.deepEqual(run('none', good, { latest: false }), ["The invoice's state in the ERP. ARES shows no ERP read of this invoice."]);
  assert.deepEqual(run('overdue', good, { unread: true }), ["Whether another case holds or checked this invoice since. Case case-two couldn't be read.",
    "The invoice's ERP details after T10. ARES shows no newer ERP read in the cases that could be read.", 'Whether the hold is still in place. The last check found it in place T20.']);
  assert.equal(run('none', good, { unread: true, latest: false })[1], "The invoice's state in the ERP. ARES shows no ERP read in the cases that could be read.");
});

function handoffConsts(): Record<string, unknown> {
  const pick = (name: string) => source.slice(source.indexOf(`const ${name} = `), source.indexOf(';\n', source.indexOf(`const ${name} = `)) + 1);
  const names = ['CHECK_LIMIT', 'SNAPSHOT_CASES', 'QUESTION_LIMIT', 'BRIEF_LIMIT', 'LINK_LIMIT', 'EXCERPTS', 'CUT_LINE', 'BRIEF_PARTS', 'toAnyone'];
  return vm.runInNewContext(`${names.map(pick).join('\n')}({ ${names.join(', ')} })`) as Record<string, unknown>;
}

test('a prepared brief keeps every required fact inside the limits, marks what it cut and guesses nothing', () => {
  const consts = handoffConsts();
  const long = (word: string) => `${word} `.repeat(80);
  const finding = (id: string, severity: string, subject = `Subject ${id}`) => ({ finding_id: id, severity, subject, observed_behavior: long('seen'), why: long('why'), uncertainty: `Unsure ${id}`, contrary_evidence: ['Against.'], authored_by_label: 'Ann', recorded_at: 'T1', evidence_refs: ['cited'] });
  const check = (n: number, summary: string) => ({ next_check_owner_label: `Owner${n}`, next_check: { summary, due_at: `D${n}` } });
  const item = { case_id: 'case-main-1', finding_id: 'top', evidence_refs: ['obs', 'added'] };
  const at = '2026-12-23T13:25:00.123456Z';
  const build = (findings: object[] | null, checks: object[] | null, change: object = {}, simulated: boolean | null = false, waiting: object[] = []) => (take(['clip', 'fitField', 'leadFindings', 'findingLines', 'doubtLines', 'recordedLines', 'recheckLine', 'preparedBrief', 'isHold', 'holdNames', ...EDITED], {
    ...words, ...consts, serverNow: () => 0, handoffForm: { ctx: { cases: ['open cases'] } }, withUnread: (all: object[], cases: string[]) => [...all, ...cases], currentFindings: () => findings, recordedChecks: () => checks, recordedOwner: (entry: { next_check_owner_label: string }) => entry.next_check_owner_label,
    waitingRequests: () => waiting, readWords: () => 'Not on hold', boxTime: (text: string) => text, isSimulated: () => simulated,
    briefOf: (_item: object, _obligation: object, all: unknown[]) => (assert.equal(all[1], 'open cases'), { recorded: '', question: 'Was it intended?', stake: 'Stake.', wait: 'Waiting cost.', checked: ['ARES: two checks.', `Zoltra, T0: ${long('said')}`], unknown: ['Why it changed.'], recommend: 'Hold is waiting for your decision.', amounts: { textContent: 'Amounts warning.' },
      latest: { read: {}, by: 'Read by a check', at, caseId: 'case-main-1' }, protection: { kind: 'lapsed' }, ...change }),
  }).preparedBrief!(item, [{ case_id: 'case-main-1', observation: { ref: 'obs' } }])) as Record<string, string> & { refs: string[]; decisions: string[] };
  const busy = build([finding('new', 'low'), finding('mid', 'low', long('subject')), finding('top', 'critical', long('subject'))], [1, 2, 3, 4].map((n) => check(n, long('bank'))));
  assert.deepEqual([busy.question, busy.effect, busy.at], ['Was it intended?', `Not on hold. Read by a check, ${words.formatTime(at)}.\nARES: two checks.`, '2026-12-23T13:25:00.123Z']);
  for (const need of ['Stake. Waiting cost.', 'critical finding: subject', 'Zoltra, T0: said', 'Amounts warning.', 'in the case timeline', consts.CUT_LINE as string]) assert.ok(busy.risk!.includes(need), `${need}\n${busy.risk}`);
  for (const need of ['Why it changed.', 'Not sure: Unsure top.', 'Against.']) assert.ok(busy.unknowns!.includes(need), need);
  for (const need of ['Owner Owner1, due D1', 'Owner Owner3, due D3', '1 older check is', 'No ARES check is scheduled.', "doesn't record if it was done"]) assert.ok(busy.recommend!.includes(need), need);
  for (const name of ['effect', 'risk', 'unknowns', 'recommend']) assert.ok(busy[name]!.length <= 1000, name);
  // The receiver may not be the person who can decide.
  assert.doesNotMatch(`${busy.recommend}${busy.check}`, /your decision/);
  assert.deepEqual([...busy.refs], ['obs', 'cited', 'added']);
  // Nothing checked stays empty. A failed read is never "none".
  const quiet = build([], [], { latest: null }, true, [{ action_id: 'act-1' }]);
  assert.deepEqual([quiet.effect, quiet.at, [...quiet.decisions]], ['', '', ['act-1']]);
  assert.match(quiet.risk!, /^Simulated case from a test record, not real work\./);
  assert.match(quiet.unknowns!, /No person has recorded a finding/);
  assert.ok(!`${quiet.unknowns}${quiet.recommend}`.includes(consts.CUT_LINE as string));
  const unread = build(null, null, {}, null).unknowns!;
  assert.match(unread, /couldn't tell if this case is simulated[^]*Findings by people couldn't be read[^]*already handed over couldn't be read/);
  assert.doesNotMatch(unread, /No person has recorded/);
});

test('a missed ARES check is called overdue, a coming one scheduled, and one ARES will run is never called unscheduled', () => {
  const now = Date.parse('2026-12-26T10:00:00Z');
  const { recheckLine } = take(['recheckLine', 'isHold', 'holdNames', ...EDITED], { serverNow: () => now, formatTime: (text: string) => text });
  const line = (kind: string, next_at: string | null, status = 'executed') => recheckLine!({ kind, action: { status, recheck: { next_at } } });
  const past = '2026-12-26T09:59:59Z', coming = '2026-12-26T10:00:01Z', none = 'No ARES check is scheduled.';
  for (const kind of ['held', 'overdue', 'unknown', 'unchecked']) {
    assert.equal(line(kind, past), `ARES check overdue. It was due ${past}.`, kind);
    assert.equal(line(kind, coming), `ARES check scheduled for ${coming}.`, kind);
    assert.equal(line(kind, null), none, kind);
  }
  // ARES stops checking a hold that waits for a person, was lost or was released.
  for (const kind of ['unknown', 'unchecked']) assert.equal(line(kind, past, 'needs_investigation'), none, kind);
  for (const kind of ['lapsed', 'peer', 'released']) assert.equal(line(kind, past), none, kind);
  assert.equal(recheckLine!({ kind: 'none', action: null }), none);
  assert.equal(recheckLine!({ kind: 'unknown', action: null }), none);
});

const draft = (change: object = {}) => ({ receiver: 'bob', notes: '  Mine.\n', checks: [], brief: [{ case: 'c1', name: 'PI-1', question: ' Why? ', effect: '', at: '', risk: 'Risk.\n', unknowns: 'All.', decisions: ['a1'], recommend: 'Ask.', refs: ['r2', 'r1'], ...change }] });

test('a brief is sent exactly as typed, and what is missing or no longer true is named', () => {
  const storedTime = (text: string) => (/^\d{4}-/.test(text) ? '2026-12-02T10:00:00.000Z' : null);
  const { handoffInput } = take(['caseSources', 'handoffInput'], { ...handoffConsts(), storedTime, waitingRequests: (entry: { actions: object[] }) => entry.actions });
  const lists = { members: [{ principal_id: 'bob', active: true }], cases: [{ case_id: 'c1', evidence_refs: ['r1'] }], obligations: [{ case_id: 'c1', actions: [{ action_id: 'a1' }] }], found: new Map([['c1', [{ evidence_refs: ['r2'] }]]]) };
  const run = (change: object = {}, given: object | null = lists) => handoffInput!(draft(change), 'id-1', given) as { input: object; problems: Array<{ part: string }> };
  const parts = (change: object, given: object = lists) => run(change, given).problems.map((problem) => problem.part).join();
  const { input, problems } = run();
  assert.equal(problems.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(input)), { v: '1.0', request_id: 'id-1', receiver_principal_id: 'bob', notes: '  Mine.\n',
    brief: [{ case_id: 'c1', question: ' Why? ', last_effect: null, last_effect_at: null, risk: 'Risk.\n', unknowns: 'All.', decision_ids: ['a1'], recommendation: 'Ask.', source_refs: ['r2', 'r1'] }] });
  assert.equal(parts({ risk: ' \n' }), 'brief-0-risk');
  assert.equal(parts({ effect: 'Held.' }), 'brief-0-at');
  assert.equal(parts({ at: '2026-12-02 10:00' }), 'brief-0-effect');
  assert.equal(parts({ effect: 'Held.', at: 'noon' }), 'brief-0-at');
  assert.equal(parts({ decisions: ['gone'] }), 'brief-0-decisions');
  assert.equal(parts({ refs: ['other'] }), 'brief-0-refs');
  assert.equal(parts({ case: 'closed' }), 'brief-0-case');
  // A list that failed to load proves nothing wrong.
  assert.equal(parts({ decisions: ['gone'], refs: ['other'] }, { cases: lists.cases }), '');
  const many = Array.from({ length: 101 }, (_, index) => ({ case_id: index === 100 ? 'c1' : `x${index}`, evidence_refs: ['r1', 'r2'] }));
  assert.equal(parts({}, { cases: many }), 'brief-0-case');
});

test('a next check goes out exactly as it was carried or typed, and only a blank one is refused', () => {
  const { handoffInput } = take(['caseSources', 'handoffInput'], { ...handoffConsts(), storedTime: () => '2026-12-02T10:00:00.000Z' });
  const run = (summary: string) => handoffInput!({ receiver: 'bob', notes: 'n', brief: [], checks: [{ case: 'c1', summary, owner: 'bob', due: 'typed' }] }, 'id-1', null) as { input: { next_checks: Array<{ summary: string }> }; problems: Array<{ part: string }> };
  for (const text of ['  Ask Finance.  ', '\n\tAsk Finance.\r\n\n  Then  call.\n ']) {
    assert.equal(run(text).input.next_checks[0]!.summary, text);
    assert.equal(run(text).problems.length, 0);
  }
  for (const blank of ['', '  ', '\n\t ']) assert.deepEqual([...run(blank).problems].map((problem) => problem.part), ['check-0-summary']);
});

test('a receipt counts only when it matches, and new facts never replace what a person wrote', () => {
  const { sameHandoff } = take(['sameHandoff'], {});
  const sent = { receiver_principal_id: 'bob', notes: 'n ', brief: [{ case_id: 'c1', risk: 'r', source_refs: ['b', 'a'] }] };
  assert.equal(sameHandoff!({ ...sent, handoff_id: 'h', brief: [{ source_refs: ['b', 'a'], risk: 'r', case_id: 'c1' }] }, sent), true);
  for (const saved of [{ ...sent, notes: 'n' }, { ...sent, brief: [] }, { ...sent, brief: [{ ...sent.brief[0], source_refs: ['a', 'b'] }] }, { ...sent, next_checks: [{}] }]) assert.equal(sameHandoff!(saved, sent), false);
  const { renewBrief } = take(['briefChanges', 'renewBrief'], handoffConsts());
  const base = { question: 'q', effect: 'e', at: 't', risk: 'r', unknowns: 'u', decisions: ['a'], recommend: 'n', refs: ['x'] };
  const now = { ...base, effect: 'e2', at: 't2', risk: 'r2', unknowns: 'u2', decisions: [] };
  const entry = { ...base, risk: 'mine', at: 't9', base };
  assert.deepEqual([...(renewBrief!(entry, now) as string[])], ['last checked effect', 'risk']);
  assert.deepEqual([entry.risk, entry.effect, entry.at, entry.unknowns, entry.decisions.length], ['mine', 'e', 't9', 'u2', 0]);
});

test('a newer hold on the invoice is only called a hold while its own case confirms it', () => {
  const lost = (change: object = {}) => ({ kind: 'lapsed', conflict: { current_readback: { name: 'PI-1', on_hold: false, ...change } } });
  const of = (theirs: object) => (take(['newerHold', ...EDITED], { protectionOf: () => theirs }).newerHold!({ caseId: 'b' }, 'PI-1', [{ case_id: 'b' }]) as { state: string; label: string });
  assert.deepEqual([of({ kind: 'held' }).state, of({ kind: 'held' }).label], ['held', 'Newer hold']);
  assert.deepEqual([of(lost()).state, of(lost()).label], ['lapsed', 'Not on hold']);
  assert.equal(of({ kind: 'released' }).state, 'released');
  // A loss on another invoice, an edit under a hold, and every unconfirmed state prove neither.
  for (const theirs of [lost({ name: 'PI-2' }), lost({ on_hold: true }), { kind: 'lapsed' }, ...['peer', 'overdue', 'unknown', 'unchecked', 'none'].map((kind) => ({ kind }))]) {
    assert.deepEqual([of(theirs).state, of(theirs).label], ['unsure', 'Not confirmed'], JSON.stringify(theirs));
  }
});

test('simulated episodes never count as work that needs someone', () => {
  const entry = (id: string, record: unknown) => ({ case_id: id, observation: record === undefined ? null : { record } });
  const { isSimulated, casesNeedingYou } = take(['isSimulated', 'casesNeedingYou'], {
    byUrgency: (list: unknown) => list, caseFromObligation: (each: unknown) => each, queueEntry: (item: { case_id: string }) => ({ id: item.case_id, need: { rank: 0 } }),
  });
  const list = [entry('sim', { record_kind: 'simulated_episode_source' }), entry('native', { record_kind: 'native_observation' }), entry('dispute', {}), entry('unread', undefined)];
  // A record that couldn't be read is unknown, never "not simulated".
  assert.deepEqual(list.map((each) => isSimulated!(each)), [true, false, false, null]);
  assert.equal(isSimulated!(null), null);
  assert.deepEqual([...(casesNeedingYou!(list) as Array<{ id: string }>)].map((each) => each.id), ['native', 'dispute', 'unread']);
});

test('a source read and the newest record about an item are separate facts', () => {
  const say = (status: object, newest?: string | null) => take(['sourceFacts', 'sourceFreshness'], { ...words, ...sourceWords(), state: { status } }).sourceFreshness!('erp', newest) as string;
  const read = (state: string, at: string | null) => ({ at: 1, sources: { sources: [{ source: 'erp', state, source_read_at: at }] } });
  // An old record on a source read just now is quiet, not stale.
  assert.equal(say(read('fresh', 'NOW'), 'OLD'), 'erp: current, last read NOW. Newest record about this item came in OLD.');
  assert.equal(say(read('unknown', null), 'NEW'), 'erp: no confirmed read. Newest record about this item came in NEW.');
  assert.match(say({ at: 1, sources: null }, 'OLD'), /^Source reads couldn't be checked\./);
  assert.match(say({ at: 1, sources: { sources: [] } }, null), /no read status recorded\. No record about this item is stored\./);
  assert.match(say({}, undefined), /^Checking when .* couldn't be loaded\.$/);
});

test('a case the obligations answer left out stays, marked unread, and is never counted as fine', () => {
  const item = (case_id: string) => ({ case_id, revision: 0, status: 'open', owner: 'ann', scope: { org_id: 'org', source: 'erp', native_invoice_id: 'PI-1' }, opened_at: 'T', assessed_severity: 'high', finding_id: 'f' });
  const read = { case_id: 'a', observation: { record: {} } };
  const { withUnread, isSimulated, casesNeedingYou } = take(['withUnread', 'isSimulated', 'casesNeedingYou'], {
    byUrgency: (list: unknown) => list, caseFromObligation: (each: unknown) => each, queueEntry: (each: { case_id: string }) => ({ id: each.case_id, need: { rank: 0 } }),
  });
  const all = withUnread!([read], [item('a'), item('b'), item('b')]) as Array<{ case_id: string; unread?: boolean; assessed_severity?: string }>;
  assert.deepEqual([...all].map((each) => [each.case_id, each.unread]).flat(), ['a', undefined, 'b', true]);
  assert.equal(all[0], read);
  assert.equal(all[1]!.assessed_severity, 'high');
  assert.equal(isSimulated!(all[1]), null);
  assert.deepEqual([...(casesNeedingYou!(all) as Array<{ id: string }>)].map((each) => each.id), ['a']);
});

test('the spoken count is said once and never left behind when the count changes', () => {
  const nodes: Record<string, { textContent: string }> = {};
  const node = () => ({ textContent: '', title: '', hidden: true, classList: { toggle() {} }, setAttribute() {}, replaceChildren() {} });
  const items = (count: number) => Array.from({ length: count }, (_, index) => ({ need: null, keys: [`case|${index}`] }));
  const arrivals = { items: items(51), said: new Set<string>(), failed: null as string | null, gap: null, open: false };
  const { paintArrivals } = take(['paintArrivals'], {
    state: { arrivals }, document: { getElementById: (id: string) => (nodes[id] ||= node()) }, paintInterval() {}, paintStatus() {},
    carriedOver: () => arrivals.items, unseenKeys: (entry: { keys: string[] }) => entry.keys,
    arrivalsLabel: () => (arrivals.failed ? "Can't check new items" : arrivals.items.length ? `${arrivals.items.length} older unseen` : 'No new items'),
  });
  const paint = (change: object = {}) => { Object.assign(arrivals, change); paintArrivals!(); return [nodes.arrivals!.textContent, nodes['arrivals-live']!.textContent]; };
  assert.deepEqual(paint(), ['51 older unseen', '51 older unseen.']);
  assert.deepEqual(paint(), ['51 older unseen', '51 older unseen.']);
  assert.deepEqual(paint({ items: items(50) }), ['50 older unseen', '']);
  // Something new is still spoken, and so is a failure. Recovery leaves neither behind.
  assert.deepEqual(paint({ items: items(51) }), ['51 older unseen', '51 older unseen.']);
  assert.equal(paint({ failed: 'check' })[1], "Can't check new items.");
  assert.deepEqual(paint({ failed: null }), ['51 older unseen', '']);
  assert.deepEqual(paint({ items: [] }), ['No new items', '']);
});

test('a failed check keeps its count and its warning in separate parts, so a phone can show the warning whole', () => {
  type Part = { props: { class: string; text: string } };
  const parts: Part[] = [];
  const nodes: Record<string, object> = {};
  const node = () => ({ textContent: '', title: '', hidden: true, classList: { toggle() {} }, setAttribute() {}, replaceChildren(...given: Part[]) { parts.splice(0, parts.length, ...given); } });
  const arrivals = { items: [{ need: { rank: 1 } }], said: new Set<string>(), failed: 'check' as string | null, gap: null, open: true };
  let label = "2 need you, can't check";
  const { paintArrivals } = take(['paintArrivals'], {
    state: { arrivals }, document: { getElementById: (id: string) => (nodes[id] ||= id === 'arrivals' ? node() : { ...node(), replaceChildren() {}, contains: () => false }) },
    paintInterval() {}, paintStatus() {}, carriedOver: () => [], unseenKeys: () => [], arrivalsLabel: () => label, arrivalsPanel: () => [],
    el: (tag: string, props: Part['props']) => ({ tag, props, textContent: '', childNodes: [] }),
  });
  paintArrivals!();
  assert.deepEqual(parts.map((each) => [each.props.class, each.props.text]), [['arrivals-count', '2 need you, '], ['arrivals-cant', "can't check"]]);
  assert.equal((nodes.arrivals as { title: string }).title, "2 need you, can't check (F8)");
  // Any other label is one piece, even with a comma in it.
  for (const [failed, words] of [['check', "Can't check new items"], ['session', 'Your session ended'], [null, '1 new, 2 older unseen, 1 needs you']] as const) {
    parts.length = 0; arrivals.failed = failed; label = words; paintArrivals!();
    assert.equal(parts.length, 0);
    assert.equal((nodes.arrivals as { textContent: string }).textContent, words);
  }
});

test('only an invoice event, or stored invoice work, brings invoice facts into a brief', () => {
  const opened = source.slice(source.indexOf('const OPENED_BY = {'), source.indexOf('// Whether invoice and ERP facts apply'));
  const { OPENED_BY } = vm.runInNewContext(`${opened}({ OPENED_BY })`) as { OPENED_BY: object };
  const brief = take(['aboutInvoice', 'recordedWords', 'atStake', 'ifYouWait', 'customerTold', 'standingFindings', 'stillUnknown'], {
    ...words, OPENED_BY, RECORDED_FACTS: 8, formatAmount: () => '', outstanding: () => '', repliesOf: () => [], replySummary: () => '', NOT_LOADED: 'Not loaded.',
  });
  const of = (operation: string | null, change: object = {}) => ({ org_id: 'o', native_invoice_id: 'X-1', actions: [], payment: { state: 'unlinked' }, observation: operation === null ? null : { record: { operation, result: 'completed', actor: 'svc', occurred_at: 'T0', facts: { client_id: 'c-1' } } }, ...change });
  const about = (entry: object, latest: object | null = null) => brief.aboutInvoice!(entry, latest);
  const all = (entry: object) => [brief.atStake!({}, entry, null), brief.ifYouWait!(entry, { kind: 'none' }, null), ...(brief.stillUnknown!(entry, { kind: 'none' }, null, []) as string[])].join(' ');
  for (const operation of ['invoice.dispute.recorded', 'erp.purchase_invoice.revision_recorded', 'erp.invoice.amount_modified']) {
    assert.equal(about(of(operation)), true, operation);
    assert.match(all(of(operation)), /ERP.*payment/);
  }
  for (const operation of ['model.inference.requested', 'settlement.settlement_completed', 'vendor.widget.flipped']) {
    assert.equal(about(of(operation)), false, operation);
    assert.doesNotMatch(all(of(operation)), /ERP|invoice|payment/i, operation);
    assert.equal(brief.recordedWords!(of(operation)), `${operation}, completed, by svc, T0. client_id: c-1.`);
  }
  assert.equal(about(of(null)), null);
  assert.match(all(of(null)), /can't tell if it concerns an invoice/);
  assert.doesNotMatch(all(of(null)), /ERP|payment/);
  // Stored invoice work counts whatever opened the case.
  assert.deepEqual([about(of('model.inference.requested', { actions: [{}] })), about(of(null), {})], [true, true]);
  // A linked payment names no invoice.
  assert.deepEqual([about(of('settlement.settlement_completed', { payment: { state: 'linked' } })), about(of(null, { payment: { state: 'linked' } }))], [false, null]);
  assert.equal(brief.recordedWords!(of('invoice.dispute.recorded')), '');
});

test('Standing authority shows an invoice target only for invoice work or a grant that names it', () => {
  const text = (node: unknown): string => (Array.isArray(node) ? node.map(text).join(' ') : typeof node === 'string' ? node : '');
  const page = take(['caseAuthority', 'businessEffect', 'grantsNaming', 'byName', 'memberName'], {
    el: (_tag: string, props: { text?: string } | null, ...children: unknown[]) => [props?.text ?? '', ...children], section: (...parts: unknown[]) => parts,
    targetRef: () => 'o:ap:X-1', state: {}, formatTime: () => 'T1', grantState: (grant: { live: boolean }) => ({ live: grant.live, label: 'Eligible', note: '' }),
    CANT_TELL: "ARES can't tell.",
  });
  const grant = (target: string, live = true) => ({ grant_id: 'g-1', live, allowed_targets: [target], limit: { max_amount: 5 } });
  const read = (grants: object[], pauses: object = {}) => ({ grants, pauses, checked_at: 'T0' });
  const show = (about: boolean | null, answer: object | null) => text(page.caseAuthority!({ case_id: 'c-1' }, answer, about));
  assert.match(show(true, read([])), /No grant names this invoice.*o:ap:X-1/);
  for (const about of [false, null]) {
    for (const answer of [null, read([]), read([grant('o:ap:X-10')]), read([], { cases: [{ case_id: 'c-1', reason: 'Drill', paused_at: 'T0' }] })]) {
      assert.doesNotMatch(show(about, answer), /:ap:|this invoice/);
    }
    // A pause and a grant that really names this ID are facts, so they stay.
    assert.match(show(about, read([], { cases: [{ case_id: 'c-1', reason: 'Drill', paused_at: 'T0' }] })), /Paused.*This case is paused\..*nothing on this case by itself.*Drill/);
    assert.match(show(about, read([grant('o:ap:X-1')])), /Eligible.*may try a hold on the invoice this grant names.*g-1.*o:ap:X-1/);
  }
  assert.match(show(null, read([])), /can't tell.*Don't assume/);
  const effect = (about: boolean | null) => page.businessEffect!({}, {}, { kind: 'none' }, about);
  assert.equal(effect(true), 'No hold from this case is stopping payment.');
  assert.doesNotMatch(`${effect(false)} ${effect(null)}`, /hold|payment|invoice/);
});

test('last good read, failed try, last event and worker run stay four separate facts', () => {
  const { sourceFacts, sourcesWords, workerFact } = take(['sourceFacts', 'pastFailure', 'sourcesWords', 'workerFact'], { ...words, ...sourceWords() });
  const entry = (change: object = {}) => ({ source: 'erp', state: 'fresh', source_read_at: 'READ', last_attempt_at: 'READ', last_error: null, last_event_at: 'EVENT', ...change });
  const of = (change?: object) => ({ ...(sourceFacts!(entry(change)) as object) }) as { word: string; failing: boolean; read: string; failure: string; event: string; tone: string };
  // Quiet: read just now, nothing ever arrived.
  assert.deepEqual(of({ last_event_at: null }), { failing: false, word: 'Current', tone: '', read: 'READ', failure: '', event: 'none stored' });
  // A failure after a recent good read is not hidden by the server still calling it fresh.
  const failed = of({ last_attempt_at: 'TRY', last_error: 'source_unreachable' });
  assert.deepEqual([failed.word, failed.tone, failed.read, failed.event], ['Last try failed', 'warn-text', 'READ', 'EVENT']);
  assert.match(failed.failure, /^TRY, because ARES couldn't reach it$/);
  assert.equal(of({ state: 'unknown', source_read_at: null, last_error: 'source_timeout' }).word, 'No confirmed read, last try failed');
  assert.match(of({ last_error: 'something_new' }).failure, /doesn't know/);
  // A field the server never sent is not "none".
  assert.equal(of({ last_event_at: undefined }).event, 'not reported');
  const strip = (...sources: object[]) => ({ ...(sourcesWords!({ sources }) as object) });
  assert.deepEqual(strip(entry(), entry({ last_error: 'source_timeout' })), { text: '1 source failing, 1 of 2 current', tone: 'warn' });
  assert.deepEqual(strip(entry(), entry({ last_event_at: null })), { text: '2 of 2 sources current', tone: '' });
  const worker = (value: unknown) => (workerFact!(value) as { text: string }).text;
  assert.match(worker({ worker: { last_run_at: 'RUN', last_result: 'ok' } }), /last ran RUN\.$/);
  assert.match(worker({ worker: { last_run_at: 'RUN', last_result: 'error' } }), /that run failed/);
  assert.match(worker({ worker: { last_run_at: null, last_result: null } }), /No run .* recorded/);
  assert.match(worker(null), /couldn't be checked/);
});

test('recovery is said only when a later good read proves it, and missing history is never called no failures', () => {
  const { pastFailure, sourceRead } = take(['pastFailure', 'sourceRead', 'sourceFacts'], { ...words, ...sourceWords() });
  const base = { source: 'erp', state: 'fresh', source_read_at: '2026-12-24T11:00:00.000Z', last_error: null, last_event_at: 'EVENT', last_failure_at: '2026-12-24T10:00:00.000Z', last_failure_reason: 'source_unreachable' };
  const of = (change: object = {}) => ({ ...(pastFailure!({ ...base, ...change }) as object) }) as { kind: string; side: string; line: string };
  assert.equal(of().kind, 'recovered');
  assert.match(of().side, /^Recovered\. Last failed try: 2026-12-24T10:00:00\.000Z, because ARES couldn't reach it\. A later read succeeded\.$/);
  // The same moment, no read or an earlier read proves nothing.
  for (const at of [base.last_failure_at, null, '2026-12-24T09:00:00.000Z']) {
    assert.equal(of({ source_read_at: at }).kind, 'unproven');
    assert.doesNotMatch(of({ source_read_at: at }).side + of({ source_read_at: at }).line, /recovered|succeeded/i);
  }
  // A read that is old now did follow the failure, but the source isn't called recovered.
  assert.equal(of({ state: 'stale' }).kind, 'old');
  assert.doesNotMatch(of({ state: 'stale' }).side, /Recovered/);
  // An active failure is one failure, not a second one in the past.
  assert.deepEqual(of({ last_error: 'source_timeout' }), { kind: '', side: '', line: '' });
  assert.deepEqual([of({ last_failure_at: null, last_failure_reason: null }).side, of({ last_failure_at: undefined }).side], ['Past failures: none recorded.', 'Past failures: not reported.']);
  assert.match(of({ last_failure_reason: 'raw_code' }).side, /this page doesn't know/);
  assert.doesNotMatch(of({ last_failure_reason: 'raw_code' }).side, /raw_code/);
  assert.match(sourceRead!(base) as string, /^last good read .*; recovered after a failed try .*; last event EVENT$/);
  assert.match(sourceRead!({ ...base, last_error: 'source_timeout', last_attempt_at: 'TRY' }) as string, /^last try failed TRY, because it took too long to answer; last good read [^;]*; last event EVENT$/);
});

test('case links come only from the entry with the exact record reference, and an unreadable entry is unknown', async () => {
  const kase = (case_id: string) => ({ case_id, status: 'open', scope: { org_id: 'o', source: 'billing', native_invoice_id: 'PI-1' }, evidence_refs: ['other'], owner_display_name: 'Ann' });
  const page = (list: unknown) => ({ observation_case_links: list });
  let asked = '', answer: unknown = { ok: true, data: page([]) };
  const { linksIn, readLinks, caseLabel } = take(['linksIn', 'readLinks', 'caseLabel', 'casesForRecord', 'sameItem'], { onlyCorrected: () => false, URLSearchParams, Map, Date, api: async (path: string) => { asked = path; if (answer === null) throw new Error('lost'); return answer; } });
  const good = { ref: 'ref-1', opened_from: [], cited_by: [kase('a'), kase('b')] };
  assert.deepEqual([...(linksIn!(page([good])) as Map<string, unknown>).keys()], ['ref-1']);
  for (const bad of [undefined, null, {}, page(null), page([null]), page([{ ref: 'ref-1', opened_from: [] }]), page([{ ...good, cited_by: [{}] }])]) assert.equal((linksIn!(bad) as Map<string, unknown>).size, 0);
  const record = { ref: 'ref-1', received_at: '2026-12-24T10:00:00.000Z', subject: { org_id: 'o', source: 'erp', native_invoice_id: 'PI-1' } };
  const read = async (value: unknown) => { answer = value; return readLinks!(record); };
  assert.equal(await read({ ok: true, data: page([good]) }), good);
  assert.match(asked, /source=erp&item=PI-1&from=2026-12-24T10%3A00%3A00\.000Z&to=2026-12-24T10%3A00%3A00\.001Z$/);
  // A longer or shorter reference, a failed read and an older server all mean unknown.
  for (const value of [{ ok: true, data: page([{ ...good, ref: 'ref-12' }]) }, { ok: true, data: page([{ ...good, ref: 'ref-' }]) }, { ok: true, data: {} }, { ok: false, data: page([good]) }, null]) assert.equal(await read(value), null);
  const label = (links: unknown, cases: unknown = []) => ({ ...(caseLabel!(record, cases, links) as object) }) as { label: string; under: string };
  assert.deepEqual([label(good).label, label(good).under], ['No case', 'Cited by 2 cases']);
  assert.equal(label(undefined).under, 'Cited: unknown');
  assert.equal(label({ ...good, cited_by: [] }).under, '');
  assert.equal(label({ ...good, opened_from: [kase('c')] }).label, 'Open case');
  assert.equal(label(good, null).label, 'Unknown');
});

test('claiming stops when a citation is new to the reader or can no longer be checked', async () => {
  const kase = (case_id: string) => ({ case_id });
  const record = { ref: 'ref-1', subject: { native_invoice_id: 'PI-1' } };
  const run = async (links: unknown, ...shown: unknown[]) => {
    const did: string[] = [];
    const { claimRecord } = take(['claimRecord'], { setNotice: (text: string | null) => { if (text) did.push(text); }, readRecord: async () => ({ record, entity: { cases: [] }, links }), casesForRecord: () => ({ own: [] }),
      claimObservation: async () => { did.push('claimed'); }, repaintRecord: () => true, isEditableTarget: () => false, el: () => ({}), searchHash: () => '', state: { hunt: null }, document: { getElementById: () => ({ dataset: { page: 'search' }, append() {}, scrollIntoView() {}, focus() {} }) } });
    await claimRecord!(record, {}, ...shown);
    return did.join('|');
  };
  const none = { cited_by: [] }, one = { cited_by: [kase('a')] };
  assert.equal(await run(none, none), 'claimed');
  assert.equal(await run(one, one), 'claimed');
  assert.match(await run(one, none), /^A case's shared finding cites this record, so no case was opened/);
  assert.match(await run({ cited_by: [kase('a'), kase('b')] }, one), /cites this record, so no case was opened/);
  assert.match(await run(null, none), /couldn't check whether .* so no case was opened/);
  // The page already said it was unknown.
  assert.equal(await run(null, null), 'claimed');
  // Shift doesn't show citations, so any citation or a failed check stops there.
  assert.match(await run(one), /no case was opened/);
  assert.match(await run(null), /no case was opened/);
  assert.equal(await run(none), 'claimed');
});

test("Zoltra's open work is refused whole when it can't be trusted, and an unread list is never an empty one", () => {
  const states = vm.runInNewContext(`${between('const TURN_STATES = [', 'function activeOf(')}({ TURN_STATES })`) as object;
  const { activeOf } = take(['activeOf'], { ...states, Number });
  const turn = { turn_id: 't', kind: 'observe', state: 'running', case_ids: ['a'], evidence_refs: ['r'] };
  const inquiry = { inquiry_id: 'i', case_id: 'a', evidence_refs: ['r'], questions_pending: 0, questions_total: 2 };
  const of = (turns: unknown, inquiries: unknown = [], ok = true) => activeOf!({ ok, data: { turns, inquiries } }) as { turns: unknown[]; inquiries: unknown[] } | null;
  assert.deepEqual([of([])!.turns.length, of([])!.inquiries.length], [0, 0]);
  assert.equal(of([turn], [inquiry])!.turns.length, 1);
  for (const bad of [of([], [], false), of(undefined), of([], null), of([{ ...turn, state: 'odd' }]), of([], [{ ...inquiry, questions_pending: null }]), activeOf!(null), activeOf!({ ok: true, data: '' })]) assert.equal(bad, null);
  // A private chat turn must never reach shared work, even if a server sent one.
  assert.equal(of([turn, { ...turn, kind: 'message' }]), null);
});

test('open work is placed only by its exact case links, and counted once per listed case', () => {
  const { handlingOf } = take(['handlingOf'], {}) as { handlingOf: (...args: unknown[]) => unknown };
  const turn = (turn_id: string, case_ids: string[], state = 'running') => ({ turn_id, case_id: case_ids.length === 1 ? case_ids[0] : null, case_ids, state });
  const got = handlingOf({ turns: [turn('one', ['a']), turn('two', ['a', 'b'], 'failed'), turn('none', []), turn('closed', ['z']), turn('bad', ['c'], 'failed')], inquiries: [{ inquiry_id: 'q', case_id: 'b' }] }, new Set(['a', 'b', 'c', 'd'])) as
    { cases: Map<string, { turns: Array<{ turn_id: string }>; inquiries: unknown[] }>; rest: Array<{ entry: { turn_id: string } }>; failed: number; open: number };
  assert.deepEqual([...got.cases.keys()], ['a', 'b', 'c']);
  assert.deepEqual([...got.cases.get('a')!.turns].map((each) => each.turn_id), ['one', 'two']);
  assert.deepEqual([...got.rest].map((each) => each.entry.turn_id), ['none', 'closed']);
  // Only a case with nothing but failures counts as failed.
  assert.deepEqual([got.open, got.failed], [2, 1]);
});

test('a read limit is never a failed try, no activity, or a complete read', () => {
  const { readLimits, emptyMeans, sourceSummary } = take(['readLimits', 'emptyMeans', 'sourceSummary', 'searchSources', 'sourceRead', 'sourceFacts', 'pastFailure'], { ...words, ...sourceWords(), recoveredIn: () => 0, splitFilter: (value: string) => value.split(':') });
  const entry = (collector_notices: unknown, change: object = {}) => ({ source: 'ai-agent', state: 'fresh', source_read_at: 'READ', last_error: null, last_event_at: null, last_failure_at: null, collector_notices, ...change });
  const kind = (...args: Parameters<typeof entry>) => (readLimits!(entry(...args)) as { kind: string }).kind;
  const [gone, part, from] = ['agent_tool_decisions_unavailable_p08_tables_absent', 'erp_current_snapshot_only', 'agent_assignment_receipts_from_p04_work_steps'];
  assert.deepEqual([kind([gone, part]), kind([part]), kind([from]), kind([]), kind(undefined)], ['missing', 'partial', 'none', 'none', 'unsent']);
  // A code from a later server is a limit in plain words, never the raw code. Object names aren't codes.
  for (const code of ['later_code', 'constructor']) {
    assert.equal(kind([code]), 'partial');
    assert.doesNotMatch(JSON.stringify(readLimits!(entry([code]))), new RegExp(code));
  }
  // With no good read there is nothing to describe.
  assert.deepEqual([kind([gone], { state: 'unknown', source_read_at: null }), kind([], { state: 'unavailable', source_read_at: null })], ['', '']);
  const hunt = (...sources: object[]) => ({ source: '', only: [], not: [], sources: { stale_after_seconds: 900, sources } });
  const empty = (...sources: object[]) => emptyMeans!(hunt(...sources)) as string;
  assert.match(empty(entry([gone])), /couldn't get every log, so this doesn't show that nothing happened/);
  assert.match(empty(entry([part])), /leaves some things out, so this doesn't show that nothing happened/);
  assert.doesNotMatch(empty(entry([])), /log|leaves|nothing happened/);
  assert.match(empty(entry([part]), entry([gone])), /read recently.*Some logs were unavailable, so/);
  // A failed try keeps its own words and is not joined to a limit.
  const failed = empty(entry([gone], { last_error: 'source_timeout', last_attempt_at: 'TRY' }));
  assert.match(failed, /last try to read ai-agent failed/);
  assert.doesNotMatch(failed, /log/);
  assert.match(sourceSummary!(hunt(entry([gone]), entry([part]), entry([]))) as string, /1 with a log unavailable, 1 read in part\.$/);
});

test('every notice the server can send has words here', () => {
  const { NOTICE_WORDS } = sourceWords() as { NOTICE_WORDS: Record<string, string[]> };
  assert.deepEqual(Object.keys(NOTICE_WORDS).sort(), [...COLLECTOR_NOTICES].sort());
  for (const [group, text] of Object.values(NOTICE_WORDS)) assert.ok(['missing', 'partial', 'left', 'from'].includes(group!) && /^[A-Z][^_]*\.$/.test(text!), text);
});

test('Hunt keeps the worker apart from the source poll when one source is picked', () => {
  type Node = { props: { id?: string; class?: string; text?: string } };
  const { paintSources } = take(['paintSources', 'searchSources', 'sourceSummary', 'sourceRead', 'sourceFacts', 'pastFailure', 'workerFact', 'readLimits', 'limitsList'], { ...words, ...sourceWords(), recoveredIn: () => 0,
    el: (tag: string, props: object) => ({ tag, props: props || {} }), splitFilter: (value: string) => value.split(':'), NOTICE_GROUPS: [], limitsWords: () => '', document: { getElementById: () => null } });
  const shown = (last_result: string, last_error: string | null) => {
    const box = { hidden: false, contains: () => false, kids: [] as Node[], replaceChildren(...kids: Node[]) { this.kids = kids; } };
    const erp = { source: 'erp', state: 'fresh', source_read_at: 'READ', last_event_at: 'EVENT', last_attempt_at: 'TRY', last_error };
    paintSources!({ source: 'erp', only: [], not: [], sources: { stale_after_seconds: 900, worker: { last_run_at: 'RUN', last_result }, sources: [erp, { ...erp, source: 'billing' }] } }, box);
    return [...box.kids].map((node) => node.props);
  };
  const [poll, , worker] = shown('ok', 'source_timeout');
  assert.match(poll!.text!, /^Source erp: last try failed TRY.*last good read READ; last event EVENT\.$/);
  assert.deepEqual([worker!.id, worker!.class, worker!.text], ['hunt-worker', '', 'Background worker last ran RUN.']);
  // A failed worker run doesn't change what is said about the source.
  const [good, , failed] = shown('error', null);
  assert.equal(good!.text, 'Source erp: last good read READ; past failures not reported; last event EVENT.');
  assert.deepEqual([failed!.class, failed!.text], ['warn-text', 'Background worker last ran RUN, and that run failed.']);
});

test('asked, reached, running, lost and failed reviews read differently, and a rejected answer is not an answer', () => {
  const { turnWork, inquiryWork } = take(['turnWork', 'inquiryWork'], { ...words });
  const turn = (change: object) => (turnWork!({ state: 'running', connection: 'connected', checked_at: 'C', started_at: 'S', case_ids: ['a'], error_code: null, cancel_requested: false, ...change }) as { label: string; text: string; when: string });
  assert.equal(turn({}).label, 'Reviewing');
  assert.equal(turn({ connection: 'disconnected' }).label, 'No contact');
  assert.equal(turn({ state: 'accepted' }).label, 'Accepted');
  // A newer request with no contact doesn't take away an older review's own time.
  assert.deepEqual([turn({}).when, turn({ connection: 'disconnected' }).when, turn({ state: 'pending', connection: 'unknown', checked_at: null }).when],
    ['Asked S. Last contact C.', 'Asked S. Last tried C.', 'Asked S. No contact about this request yet.']);
  assert.equal(turn({ cancel_requested: true }).label, 'Stopping');
  assert.deepEqual([turn({ state: 'pending', connection: 'unknown', checked_at: null }).label, turn({ state: 'pending', connection: 'unknown' }).label], ['Not started', 'Unknown']);
  const failed = turn({ state: 'failed', connection: 'disconnected', error_code: 'defender_unavailable' });
  assert.equal(failed.label, 'Review failed');
  assert.match(failed.text, /defender_unavailable.*isn't running/);
  assert.match(turn({ case_ids: ['a', 'b'] }).text, /covers 2 cases/);
  const asked = (left: number, code: string | null) => inquiryWork!({ questions_pending: left, questions_total: 2, error_code: code, started_at: 'S' }) as { label: string; text: string };
  assert.match(asked(1, null).text, /^1 of 2 questions has no result yet\.$/);
  assert.equal(asked(0, 'child_error').label, 'No conclusion');
  assert.match(asked(0, 'child_error').text, /recorded result, but no conclusion is written\. The latest rejected answer: child_error\.$/);
  assert.doesNotMatch(asked(0, 'child_error').text, /answered/);
});

test('a found case is marked simulated or unknown from the server field alone, and live only on a plain no', () => {
  const start = source.indexOf('const typeWord = ');
  const { typeWord } = vm.runInNewContext(`${source.slice(start, source.indexOf(';\n', start) + 1)}({ typeWord })`) as { typeWord: (value: unknown) => string };
  assert.deepEqual([true, false, null, undefined, 'no'].map(typeWord), ['Simulated', '', 'Type unknown', 'Type unknown', 'Type unknown']);
});

test("one record that can't be read keeps its place and is never called live", () => {
  const { takeRecord } = take(['takeRecord'], { String });
  const row = { ref: 'abcdefgh-1', org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-1', received_at: 'T' };
  const got = takeRecord!(row) as { unread: boolean; native_id: string; subject: object };
  assert.deepEqual([got.unread, got.native_id, { ...got.subject }], [true, 'abcdefgh', { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-1' }]);
  const whole = { ...row, subject: { org_id: 'org-a' } };
  assert.equal(takeRecord!(whole), whole);
  const start = source.indexOf('const simulatedRecord = ');
  const { simulatedRecord } = vm.runInNewContext(`${source.slice(start, source.indexOf(';\n', start) + 1)}({ simulatedRecord })`, { isSimulated: () => false }) as { simulatedRecord: (record: unknown) => boolean | null };
  assert.deepEqual([simulatedRecord(got), simulatedRecord(whole)], [null, false]);
});

test('a decision counts as recorded only when the reply or the history shows this exact decision', () => {
  const { decisionSaid } = take(['decisionSaid', 'decisionRecorded', 'changeFailed', 'wasRefused', 'errorMessage', 'memberName'], { ...words,
    ERRORS: { action_not_awaiting_decision: 'No longer waiting.' }, state: { me: { principal_id: 'me' }, caseMembers: [{ principal_id: 'b', display_name: 'Dara' }] } });
  const action = { action_id: 'act-1', case_id: 'case-1' };
  const sent = { request_id: 'r-1', decision: 'approve', reason: 'Checked.' };
  const mine = { state: 'approved', request_id: 'r-1', principal_id: 'me', reason: 'Checked.', recorded_at: '09:00' };
  const view = (decision: object = {}, change: object = {}) => ({ ...action, status: 'dispatching', decision: { ...mine, ...decision }, ...change });
  const said = (result: object, stored: object | null) => ({ ...(decisionSaid!(result, action, sent, stored) as object) }) as { saved: boolean; text: string };
  const waiting = view({ state: 'awaiting_operator', request_id: null, principal_id: null, reason: null, recorded_at: null }, { status: 'awaiting_decision' });
  const lost = { ok: false, status: 0, data: null };
  const conflict = { ok: false, status: 409, data: { error: 'action_not_awaiting_decision' } };
  // A 200 nobody can read, or that describes something else, proves nothing.
  const wrong = [view({}, { action_id: 'act-2' }), view({}, { case_id: 'case-2' }), view({ request_id: 'r-9' }), view({ principal_id: 'b' }), view({ state: 'declined' }), view({ reason: 'Other.' }), waiting];
  const unread = [null, {}, '', '<html>', [], ...wrong].map((data) => ({ ok: true, status: 200, data }));
  for (const result of [...unread, lost, { ok: false, status: 503, data: { error: 'unavailable' } }]) {
    for (const stored of [null, waiting, view({ state: 'declined' }), view({ reason: 'Other.' }), view({ principal_id: 'b' })]) {
      assert.equal(said(result, stored).saved, false, JSON.stringify([result, stored]));
      assert.match(said(result, stored).text, /didn't confirm this, so it may have been saved/);
    }
    assert.equal(said(result, view()).saved, true, 'the history proves it');
  }
  assert.deepEqual([said({ ok: true, status: 200, data: view() }, null).saved, said({ ok: true, status: 200, data: view() }, null).text], [true, 'Request approved. The action is queued.']);
  assert.equal(said({ ok: true, status: 200, data: view({}, { status: 'refused' }) }, null).text, 'Request approved. Check Response for the result.');
  // The same outcome from another request is someone else's decision.
  for (const result of [conflict, unread[0]!]) {
    const theirs = said(result, view({ request_id: 'r-2', principal_id: 'b', recorded_at: '10:00' }));
    assert.deepEqual([theirs.saved, theirs.text], [false, "Dara already approved this request, 10:00. Your decision wasn't recorded. Your reason is kept."]);
  }
  assert.equal(said(conflict, null).text, 'No longer waiting.');
});

test('a change needs a readable reply that describes it, not only a success status', async () => {
  const reply = (result: object) => take(['send'], { state: { me: { principal_id: 'me' } }, api: async () => result }).send!('/x', {}, (data: { id?: string }) => data.id === 'mine') as Promise<{ ok: boolean; status: number }>;
  for (const data of [null, '', '<html>', {}, { id: 'other' }]) assert.equal((await reply({ ok: true, status: 200, data })).ok, false);
  assert.equal((await reply({ ok: false, status: 409, data: { id: 'mine' } })).ok, false);
  assert.deepEqual([(await reply({ ok: true, status: 200, data: { id: 'mine' } })).ok, (await reply({ ok: true, status: 200, data: null })).status], [true, 200]);
});

test('a hold request is confirmed only by a stored request that matches everything sent', async () => {
  type Sent = Record<string, unknown> & { target_ref: string; target_names?: string[]; target_revisions?: object[]; expected_target_revision: string };
  type View = Record<string, unknown> & { request: Record<string, unknown> };
  const item = { case_id: 'case-1', revision: 3, scope: { org_id: 'org-a', native_invoice_id: 'PI-1' } };
  const approval = { evidence: { invoice_revision: 'rev-1' } };
  const run = async (answer: (sent: Sent, stored: (change?: object, request?: object) => View) => { reply: object; history?: View[] }) => {
    const cleared: string[] = []; const said: string[] = []; const ids: unknown[] = [];
    let history: View[] = [];
    const api = async (path: string, options?: { body: Sent }) => {
      if (path === '/api/v1/obligations') return { ok: true, status: 200, data: { obligations: [{ case_id: 'case-1', actions: history }] } };
      const sent = options!.body; ids.push(sent.request_id);
      const { v: _v, request_id: _id, ...fields } = sent;
      const stored = (change: object = {}, request: object = {}): View => ({ action_id: 'act-1', case_id: 'case-1', status: 'awaiting_decision', requested: { by: 'me' }, decision: { state: 'awaiting_operator' }, ...change,
        request: { target_names: ['PI-1'], target_revisions: [{ invoice_name: 'PI-1', expected_revision: 'rev-1' }], ...fields, case_id: 'case-1', hold_action_id: null, ...request } });
      const { reply, history: kept = [] } = answer(sent, stored); history = kept;
      return reply;
    };
    let next = 0;
    const fields = vm.runInNewContext(`${between('const REQUEST_FIELDS = [', 'const sentRequests')}REQUEST_FIELDS`) as string[];
    const { requestHold } = take(['requestHold', 'sendRequest', 'requestRecorded', 'requestSaid', 'reasonWords', 'plainText', 'storedActions', 'send', 'changeFailed', 'wasRefused', 'errorMessage', 'afterRef', 'holdEffect', 'holdCost'], { ...words,
      HOLD_UNDO: 'Finance releases.', ERRORS: { case_not_open: 'Not open.', hold_already_exists: (vm.runInNewContext(`${between('const ERRORS = {', 'function el(')}ERRORS`) as Record<string, string>).hold_already_exists }, REQUEST_FIELDS: fields, sentRequests: new Map(), state: { me: { principal_id: 'me' } }, api, requestId: () => `r-${next += 1}`,
      setNotice: (text: string | null) => { if (text) said.push(text); }, clearDraft: (_draft: object, text: string) => cleared.push(text), rerender: async () => {} });
    const press = () => requestHold!(item, approval, 'NEW') as Promise<void>;
    await press();
    return { cleared, said, ids, press };
  };
  const ok = (data: unknown) => ({ ok: true, status: 200, data });
  const all = ['NEW'];
  const label = 'Hold';
  const good = await run((_sent, stored) => ({ reply: ok(stored()) }));
  assert.deepEqual([good.cleared, good.said], [all, [`${label} requested. Another lab member must approve it.`]]);
  // An older hold on this case, or anything else that differs from what was sent.
  const wrong: Array<[string, object, object]> = [
    ['older declined hold', { status: 'declined' }, { peer_ref: 'org-a:ap:OLD', recheck_at: '2026-01-01T00:00:00.000Z' }],
    ['peer', {}, { peer_ref: 'org-a:ap:OLD' }], ['check time', {}, { recheck_at: '2026-01-01T00:00:00.000Z' }], ['target', {}, { target_ref: 'org-a:ap:PI-9' }],
    ['names', {}, { target_names: ['PI-9'] }], ['fewer names', {}, { target_names: [] }], ['more names', {}, { target_names: ['PI-1', 'PI-2', 'PI-3'] }],
    ['revision', {}, { target_revisions: [{ invoice_name: 'PI-1', expected_revision: 'old' }] }],
    ['first revision', {}, { expected_target_revision: 'old' }], ['case revision', {}, { expected_case_revision: 2 }], ['purpose', {}, { purpose: 'Other.' }],
    ['capability', {}, { capability: 'bill.release' }], ['person', { requested: { by: 'b' } }, {}], ['case', { case_id: 'case-2' }, {}], ['no action', { action_id: '' }, {}], ['no status', { status: undefined }, {}],
  ];
  for (const [name, change, request] of wrong) {
    const got = await run((_sent, stored) => ({ reply: ok(stored(change, request)), history: [stored(change, request)] }));
    assert.deepEqual(got.cleared, [], `${label}: ${name}`);
    assert.match(got.said[0]!, /didn't confirm this/, `${label}: ${name}`);
  }
  for (const reply of [ok(null), ok('<html>'), ok({}), { ok: false, status: 503, data: null }]) {
    const none = await run(() => ({ reply }));
    assert.deepEqual(none.cleared, []);
    await none.press();
    assert.equal(none.ids[0], none.ids[1], 'the same request keeps its ID');
    const found = await run((_sent, stored) => ({ reply, history: [stored({ action_id: 'act-0', status: 'declined' }, { peer_ref: 'org-a:ap:OLD' }), stored()] }));
    assert.deepEqual([found.cleared, found.said], [all, [`${label} requested. Another lab member must approve it.`]]);
  }
  const refused = await run((_sent, stored) => ({ reply: { ok: false, status: 409, data: { error: 'case_not_open' } }, history: [stored()] }));
  assert.deepEqual([refused.cleared, refused.said], [[], ['Not open.']]);
  // Someone else's request got there first. Nothing of this one is stored, the text stays, and nobody is told the invoice is on hold.
  const second = await run(() => ({ reply: { ok: false, status: 409, data: { error: 'hold_already_exists' } } }));
  assert.deepEqual(second.cleared, []);
  assert.match(second.said[0]!, /Another hold request already covers this invoice, so this one wasn't recorded\. That doesn't mean the invoice is on hold\. What you typed is kept\./);
  // Trying the same thing again keeps its ID, so the server can still store it once the other request is out of the way.
  await second.press(); assert.equal(second.ids[0], second.ids[1]);
  // No approval was asked for in any of these, and the notice never says a grant allows the hold.
  const refusal = (code: string) => ({ status: 'refused', reason: code, refused: { at: '2026-01-01T00:00:00.000Z', code, detail: null }, authorization: null, decision: { state: 'not_required' } });
  const recorded: Array<[object, string]> = [
    [refusal('grant_revoked'), `${label} request recorded. Its status is refused. Reason: grant revoked. Check Response for details.`],
    [refusal('grant_expired'), `${label} request recorded. Its status is refused. Reason: grant expired. Check Response for details.`],
    [{ status: 'refused', reason: null, refused: null, decision: { state: 'not_required' } }, `${label} request recorded. Its status is refused. The reason isn't recorded. Check Response for details.`],
    [{ status: 'dispatching', reason: 'effect_queued', refused: null, decision: { state: 'not_required' } }, `${label} request recorded. Its status is dispatching. Check Response for details.`],
    [{}, `${label} requested. Another lab member must approve it.`],
  ];
  for (const [change, notice] of recorded) {
    const replied = await run((_sent, stored) => ({ reply: ok(stored(change)) }));
    const found = await run((_sent, stored) => ({ reply: ok(null), history: [stored(change)] }));
    assert.deepEqual([replied.cleared, replied.said], [all, [notice]]);
    assert.deepEqual([found.cleared, found.said], [all, [notice]]);
  }
});

test('advice after a refusal follows the stored reason', () => {
  const EVIDENCE_REFUSALS = vm.runInNewContext(`${between('const EVIDENCE_REFUSALS = [', '// Every grant check')}EVIDENCE_REFUSALS`) as string[];
  const { nextDecisionText } = take(['nextDecisionText', 'refusalStep', 'plainText', 'isBatch'], { ...words, EVIDENCE_REFUSALS, NO_BATCH: 'No batches.' });
  const advice = (reason?: string | null, state = 'not_required') => nextDecisionText!({ decision: { state }, effect: { status: 'refused', reason } });
  for (const code of ['grant_revoked', 'grant_expired', 'grant_missing', 'grant_stale', 'grant_invalid', 'grant_not_yet_valid', 'grant_scope_mismatch', 'grant_limit_exceeded']) {
    assert.equal(advice(code), `The action was refused. Reason: ${code.replaceAll('_', ' ')}. Check Authority for what is allowed now.`);
  }
  for (const code of ['approval_evidence_missing', 'approval_evidence_invalid', 'approval_target_mismatch', 'approval_revision_mismatch', 'approval_mismatch_missing', 'target_revision_stale', 'source_unhealthy', 'protected_label', 'ambiguous_owner']) {
    assert.equal(advice(code, 'approved'), `The action was refused. Reason: ${code.replaceAll('_', ' ')}. Check the evidence against the current invoice.`);
  }
  assert.match(String(advice('connector_scope_unavailable', 'approved')), /No batches\.$/);
  // The reason is known, but it is about neither the grant nor the evidence.
  for (const code of ['case_paused', 'native_denied', 'credential_unavailable', 'approval_class_mismatch', 'authorization_missing', 'never_seen_before']) {
    assert.equal(advice(code), `The action was refused. Reason: ${code.replaceAll('_', ' ')}. Check that before you choose the next step.`);
  }
  for (const none of [null, undefined, '']) assert.equal(advice(none), "The action was refused, but no reason is recorded. Review the case before you act, and don't assume the cause.");
});

test('a next check is due only for a hold that took effect', () => {
  const { recheckTiming } = take(['recheckTiming', 'isHold', 'holdNames', ...EDITED], words);
  const at = (status: string, outcome: string | null, capability = 'bill.hold') => recheckTiming!({ status, request: { capability }, targets: outcome ? [{ outcome, after: {} }] : [] }, '16:00');
  assert.deepEqual([at('executed', 'held'), at('partial', 'held_from_readback', 'bill.batch_hold')], ['Next due 16:00', 'Next due 16:00']);
  for (const status of ['awaiting_decision', 'requested', 'dispatching']) assert.equal(at(status, null), 'Proposed for 16:00, only if the hold takes effect');
  for (const status of ['declined', 'refused', 'unknown', 'needs_investigation']) assert.equal(at(status, null), 'No check is scheduled', status);
  assert.deepEqual([at('executed', 'released', 'bill.release'), at('awaiting_decision', null, 'bill.release'), at('executed', null), recheckTiming!(undefined, '16:00')], Array(4).fill('No check is scheduled'));
});

test('a request says who asked, its exact scope, cost and undo, and marks what is missing', () => {
  const { requestFacts } = take(['requestFacts', 'memberName', 'afterRef', 'recheckTiming', 'isHold', 'holdNames', ...EDITED], { ...words, state: { me: { principal_id: 'me' }, caseMembers: null } });
  const facts = (action: object) => Object.fromEntries(requestFacts!(action) as unknown as Array<[string, string]>);
  const full = facts({ reason: 'outside_standing_grant', requested: { by: 'b', kind: 'member', at: '09:00' }, recheck: { next_at: '12:30', last_checked_at: null },
    request: { purpose: 'Payee differs.', expected_effect: 'Hold one.', impact: 'Late payment.', undo: 'Finance releases.', peer_ref: 'org-a:ap:PI-2', target_names: ['PI-1'], target_revisions: [{ invoice_name: 'PI-1', expected_revision: '08:00' }] } });
  assert.deepEqual([full['Asked by'], full['Applies only to'], full.Cost, full['How to undo it'], full['Must not change']],
    ['b, 09:00', 'PI-1, as last changed 08:00', 'Late payment.', 'Finance releases.', 'PI-2']);
  assert.match(full.Authority!, /a person has to decide/);
  assert.match(full['So far']!, /Nothing has been sent, and nothing has been checked/);
  assert.equal(full['Next check'], 'No check is scheduled', 'no status, no promise');
  const bare = facts({});
  for (const key of ['Asked by', 'Applies only to', 'Why', 'What it does', 'Cost', 'How to undo it', 'Must not change', 'Authority']) assert.equal(bare[key], 'Not recorded', key);
});

const PI = 'PI-1';
const invoiceRead = (change: object = {}) => ({ name: PI, on_hold: false, is_paid: false, outstanding_amount: 240, supplier: 'Vendor', bill_no: 'B-1', modified_at: '2026-12-24T01:00:00.000000Z', observed_at: '2026-12-24T02:00:00.000Z', ...change });
const holdAction = (id: string, status: string, change: object = {}) => ({ action_id: id, status, case_id: 'case-1', created_at: '2026-12-24T01:30:00.000Z', requested: { at: '2026-12-24T01:30:00.000Z', by: 'b' }, recheck: {}, targets: [],
  request: { capability: 'bill.hold', target_names: [PI], target_revisions: [{ invoice_name: PI, expected_revision: '2026-12-24T01:00:00.000000Z' }] }, ...change });
const placed = (change: object = {}) => holdAction('act-held', 'executed', { targets: [{ invoice_name: PI, outcome: 'held', completed_at: '2026-12-24T03:00:00.000Z', after: invoiceRead({ on_hold: true, modified_at: '2026-12-24T03:00:00.000000Z' }) }], recheck: { last_result: 'held' }, ...change });
const lost = () => placed({ action_id: 'act-lost', status: 'needs_investigation', recheck: { last_result: 'conflict', conflict: { kind: 'released_by_finance', appeared_at: '2026-12-24T04:00:00.000000Z', observed_at: '2026-12-24T04:30:00.000Z', current_readback: invoiceRead({ modified_at: '2026-12-24T04:00:00.000000Z' }) } } });
const onCase = (actions: object[], change: object = {}) => ({ case_id: 'case-1', org_id: 'org-a', native_invoice_id: PI, actions, work_items: [], owner_notifications: [], ...change });
const evidenceFor = (revision: string, change: object = {}, entry: object = {}) => ({ approval_ref: 'ap-1', org_id: 'org-a', recorded_at: '2026-12-24T05:00:00.000Z', decision: { kind: 'attest_source_readback' },
  evidence: { invoice_name: PI, invoice_revision: revision, invoice_class: 'supplier_invoice', approved_payee: 'Other', approved_bill_no: 'B-1', source_health: 'healthy', protected_label: false, owner_ambiguous: false, ...change }, ...entry });
const FIRST = '2026-12-24T01:00:00.000000Z'; const AFTER_LOSS = '2026-12-24T04:00:00.000000Z';
const holdRules = () => take([...EDITED, 'holdOffer', 'holdDoubts', 'holdRoute', 'holdsOn', 'holdFreed', 'holdFoundText', 'evidenceGap', 'grantsNaming', 'latestInvoiceApproval', 'laterApproval', 'latestInvoiceRead', 'erpReads', 'foundChanges', 'protectionOf', 'newerHold', 'lossFoundElsewhere', 'explainedBy', 'releaseOf',
  'laterChange', 'targetOf', 'tookEffect', 'wasReleased', 'resultUnknown', 'isHold', 'isRelease', 'holdNames', 'requestedAt', 'checkedInstead', 'followsRelease', 'isBatch', 'memberName', 'byName', 'grantState', 'outstanding'], { ...words, whenAgo: (at: string) => at, serverNow: () => NOW, outstandingOf: () => '',
  ...(vm.runInNewContext(`${between('const HELD = [', 'function holdNames')}${between('const CONFLICT_TEXT = {', '// ERP revision times')}${between('const GRANT_STATES = {', '// The newest answer from the server')}${between('const GRANT_OVER = {', 'function holdRoute')}${between('const NO_BATCH', '// What approving')}({ HELD, RELEASED, IN_PROGRESS_MS, NO_EFFECT, CONFLICT_TEXT, GRANT_STATES, GRANT_ANSWER_MS, GRANT_OVER, NO_BATCH })`, { ...words }) as object),
  targetRef: () => `org-a:ap:${PI}`, state: { me: { principal_id: 'me' }, caseMembers: [{ principal_id: 'b', display_name: 'Dara' }] } });
const caseItem = { case_id: 'case-1', scope: { org_id: 'org-a', native_invoice_id: PI } };
type Offer = { stops: Array<{ text: string; caseId?: string }>; grantStop: string; grant: { grant_id: string } | null; key: string };

test('a single hold is offered only when the server would take it, and never beside another one', () => {
  const { holdOffer } = holdRules();
  const none = { grants: [], pauses: { global: null, cases: [] }, checked_at: '2026-12-24T11:00:00Z' };
  const offer = (all: object[] | null, approvals: object[] | null = [evidenceFor(FIRST)], read: object | null = none) => holdOffer!(caseItem, all, approvals, read) as unknown as Offer;
  const why = (...args: Parameters<typeof offer>) => { const got = offer(...args); return [...got.stops.map((entry) => entry.text), got.grantStop].filter(Boolean).join(' | '); };
  assert.equal(why([onCase([])]), '');
  // A refused, declined or lost hold does not use up the next one.
  for (const status of ['refused', 'declined']) assert.equal(why([onCase([holdAction('act-1', status)])]), '', status);
  assert.equal(why([onCase([lost()])], [evidenceFor(AFTER_LOSS)]), '');
  // Waiting, unsettled and working holds do, from any case and inside a batch.
  assert.match(why([onCase([holdAction('act-1', 'awaiting_decision')])]), /already waiting for a decision\. Dara asked/);
  for (const status of ['requested', 'dispatching', 'unknown']) assert.match(why([onCase([holdAction('act-1', status)])]), /result isn't known/, status);
  assert.match(why([onCase([placed()])]), /placed a hold.*nothing shows that it was lifted/);
  const batch = holdAction('act-1', 'awaiting_decision', { request: { capability: 'bill.batch_hold', target_names: ['PI-7', PI] } });
  const elsewhere = offer([onCase([]), onCase([batch], { case_id: 'case-2', native_invoice_id: 'PI-7' })]);
  assert.deepEqual(elsewhere.stops.map((entry) => entry.caseId), ['case-2']);
  assert.equal(why([onCase([]), onCase([placed()], { case_id: 'case-2', org_id: 'org-b' })]), '', 'another organization');
  // An invoice changed after the hold may still be on hold.
  const edited = lost(); (edited as unknown as { recheck: { conflict: { kind: string; current_readback: object } } }).recheck.conflict.kind = 'edited';
  (edited as unknown as { recheck: { conflict: { current_readback: object } } }).recheck.conflict.current_readback = invoiceRead({ on_hold: true, modified_at: AFTER_LOSS });
  assert.match(why([onCase([edited])], [evidenceFor(AFTER_LOSS)]), /nothing shows that it was lifted/);
  // Off hold is not enough. The server frees an invoice only when Finance took this hold off, or a confirmed release names it.
  for (const kind of ['edited', 'paid']) {
    const off = lost(); (off as unknown as { recheck: { conflict: { kind: string } } }).recheck.conflict.kind = kind;
    const said = why([onCase([off])], [evidenceFor(AFTER_LOSS)]);
    assert.match(said, /still counts the hold on PI-1.*refuses new hold requests/, kind); assert.doesNotMatch(said, /nothing shows that it was lifted/, kind);
  }
  const freed = (change: object = {}, request: object = {}) => holdAction('act-free', 'executed', { created_at: '2026-12-24T04:00:00.000Z', updated_at: '2026-12-24T04:00:00.000Z', requested: { at: '2026-12-24T04:00:00.000Z', by: 'b' }, release: { confirmed: true },
    targets: [{ invoice_name: PI, outcome: 'released', completed_at: '2026-12-24T04:00:00.000Z', after: invoiceRead({ modified_at: AFTER_LOSS }) }], request: { capability: 'bill.release', hold_action_id: 'act-held', target_names: [PI], ...request }, ...change });
  assert.equal(why([onCase([placed(), freed()])], [evidenceFor(AFTER_LOSS)]), '');
  assert.match(why([onCase([placed(), freed({ release: { confirmed: false } })])], [evidenceFor(AFTER_LOSS)]), /still counts the hold/);
  assert.match(why([onCase([placed(), freed({}, { hold_action_id: 'act-other' })])], [evidenceFor(AFTER_LOSS)]), /still counts the hold|nothing shows that it was lifted/);
  // Evidence.
  assert.match(why([onCase([lost()])]), /out of date.*01:00.*04:00.*New evidence/);
  for (const [change, text] of [[{ source_health: 'degraded' }, /not healthy/], [{ protected_label: true }, /protected/], [{ owner_ambiguous: true }, /owns/], [{ approved_payee: 'Vendor' }, /matches the invoice/]] as Array<[object, RegExp]>) {
    assert.match(why([onCase([lost()])], [evidenceFor(AFTER_LOSS, change)]), text);
  }
  // The approval recorded last counts, even if it is for an older version. One nobody decided never does.
  const older = evidenceFor(FIRST, {}, { approval_ref: 'ap-2', recorded_at: '2026-12-24T06:00:00.000Z' });
  assert.match(why([onCase([lost()])], [evidenceFor(AFTER_LOSS), older]), /out of date/);
  assert.equal(why([onCase([lost()])], [evidenceFor(AFTER_LOSS), { ...older, decision: null }]), '');
  // What couldn't be read is never treated as clear.
  assert.match(why(null), /couldn't be loaded/); assert.match(why([onCase([])], null), /couldn't be loaded/); assert.match(why([onCase([])], undefined, null), /couldn't be loaded/);
});

test('the newest grant that names the invoice decides, even after it ended', () => {
  const { holdOffer } = holdRules();
  const grant = (id: string, state: string, updated: string, change: object = {}) => ({ grant_id: id, revision: 1, action: 'bill.hold', org_id: 'org-a', status: 'active', invoice_class: 'supplier_invoice', allowed_targets: [`org-a:ap:${PI}`], limit: { max_amount: 5000, currency: 'USD' },
    updated_at: updated, valid_from: '2026-12-23T00:00:00Z', valid_until: '2026-12-25T00:00:00Z', effective_state: state, effective_until: state === 'eligible' ? '2026-12-25T00:00:00Z' : null, ...change });
  const offer = (grants: object[], pauses: object = { global: null, cases: [] }, actions: object[] = []) => holdOffer!(caseItem, [onCase(actions)], [evidenceFor(FIRST)], { grants, pauses, checked_at: '2026-12-24T11:00:00Z' }) as unknown as Offer;
  const live = grant('g-live', 'eligible', '2026-12-23T01:00:00Z');
  assert.deepEqual([offer([live]).grantStop, offer([live]).grant!.grant_id], ['', 'g-live']);
  for (const [state, text] of [['expired', /ended/], ['revoked', /was revoked/], ['not_yet_valid', /doesn't start until/], ['scope_restricted', /can't confirm/], ['new-word', /can't confirm/]] as Array<[string, RegExp]>) {
    const got = offer([live, grant('g-new', state, '2026-12-23T02:00:00Z')]);
    assert.match(got.grantStop, text); assert.match(got.grantStop, /g-new.*refuse it, without asking a person/);
    assert.equal(got.stops.length, 0, 'the evidence is not blamed');
  }
  assert.equal(offer([live, grant('g-old', 'expired', '2026-12-22T00:00:00Z')]).grantStop, '');
  for (const change of [{ allowed_targets: ['org-a:ap:PI-10'] }, { org_id: 'org-b' }, { action: 'bill.other' }]) assert.equal(offer([grant('g', 'expired', '2026-12-23T02:00:00Z', change)]).grant, null);
  assert.match(offer([grant('g', 'eligible', '2026-12-23T02:00:00Z', { limit: { max_amount: 100, currency: 'USD' } })], undefined, [lost()]).grantStop, /up to 100 USD/);
  assert.match(offer([grant('g', 'eligible', '2026-12-23T02:00:00Z', { invoice_class: 'credit_note' })]).grantStop, /credit note|credit_note/);
  // A pause stops a hold that goes through a grant. It doesn't stop one a person approves.
  const lab = { global: { paused_by: 'b', paused_at: 'P1' }, cases: [] };
  assert.match(offer([live], lab).grantStop, /The lab was paused by Dara P1/); assert.equal(offer([], lab).grantStop, '');
  assert.match(offer([live], { global: null, cases: [{ case_id: 'case-1', paused_by: 'me', paused_at: 'P1' }] }).grantStop, /This case was paused by you/);
  assert.equal(offer([live], { global: null, cases: [{ case_id: 'case-2', paused_by: 'b', paused_at: 'P1' }] }).grantStop, '');
  // The key changes with anything the person was shown, so an old form isn't sent.
  assert.equal(new Set([offer([]).key, offer([live]).key, offer([{ ...live, revision: 2 }]).key]).size, 3);
});

test('a waiting hold says what approving it would run into', () => {
  const { holdDoubts } = holdRules();
  const mine = holdAction('act-1', 'awaiting_decision');
  const doubts = (all: object[], approvals: object[] | null = [evidenceFor(FIRST)], action: object = mine) => (holdDoubts!(action, caseItem, all, approvals) as unknown as string[]).join(' | ');
  assert.equal(doubts([onCase([mine])]), '');
  assert.match(doubts([onCase([mine])], [evidenceFor(AFTER_LOSS)]), /now for the version changed.*refuse this hold if it were approved now/);
  assert.match(doubts([onCase([lost(), mine])]), /out of date.*refuse/);
  assert.match(doubts([onCase([mine, holdAction('act-2', 'awaiting_decision')])]), /Another request to hold PI-1/);
  assert.match(doubts([onCase([placed(), mine])]), /nothing shows that it was lifted/);
  assert.match(doubts([onCase([mine])], [evidenceFor(FIRST)], { ...mine, request: { ...mine.request, capability: 'bill.batch_hold' } }), /one invoice at a time.*can't be approved.*Decline it/);
  assert.equal(doubts([onCase([mine])], [], { ...mine, request: { ...mine.request, capability: 'bill.release' } }), '');
});

test('a refusal keeps who paused and when, apart from whether anything is paused now', () => {
  const { pauseWords } = take(['pauseWords', 'byName', 'memberName'], { ...words, state: { me: { principal_id: 'me' }, caseMembers: [{ principal_id: 'b', display_name: 'Maya' }] } });
  const refused = (code: string, detail: string | null = 'Paused at 2026-12-23T02:19:29.978Z by b; no autonomous write was sent.') => ({ case_id: 'case-1', refused: { code, detail } });
  const say = (action: object, pauses: object | null) => String(pauseWords!(action, pauses));
  const lab = (at: string) => ({ global: { paused_by: 'me', paused_at: at }, cases: [] });
  assert.equal(say(refused('global_paused'), { global: null, cases: [] }), "The lab was paused by Maya 2026-12-23T02:19:29.978Z. The lab isn't paused now.");
  assert.match(say(refused('global_paused'), lab('2026-12-23T02:19:29.978Z')), /That pause is still on/);
  assert.match(say(refused('global_paused'), lab('P2')), /was paused by Maya .* paused again now, by you P2/);
  assert.match(say(refused('global_paused'), null), /couldn't be read/);
  assert.match(say(refused('case_paused'), lab('P2')), /This case isn't paused now/);
  assert.match(say(refused('global_paused', null), { global: null, cases: [] }), /Who paused it isn't recorded/);
  assert.equal(say(refused('grant_expired'), { global: null, cases: [] }), ''); assert.equal(say({}, null), '');
});

test('approving a batch hold sends nothing, declining one does, and a single hold can be approved', async () => {
  const batch = { action_id: 'act-1', case_id: 'case-1', revision: 1, request: { capability: 'bill.batch_hold' } };
  const single = { ...batch, action_id: 'act-2', request: { capability: 'bill.hold' } };
  const run = async (action: object, decision: string) => {
    const sent: string[] = []; const said: string[] = [];
    const { decideAction } = take(['decideAction', 'isBatch'], { NO_BATCH: 'No batches.', ERRORS: {}, sentDecisions: new Map(), requestId: () => 'r-1', decisionRecorded: () => true, decisionSaid: () => ({ saved: true, text: 'Saved.' }),
      send: async (_path: string, body: { decision: string }) => { sent.push(body.decision); return { ok: true }; }, storedActions: async () => [], clearDraft: () => {}, rerender: async () => {}, setNotice: (text: string | null) => { if (text) said.push(text); } });
    await (decideAction!(action, decision, 'Because.') as unknown as Promise<void>);
    return [sent, said];
  };
  assert.deepEqual(await run(batch, 'approve'), [[], ['No batches. Nothing was sent.']]);
  assert.deepEqual(await run(batch, 'decline'), [['decline'], ['Saved.']]);
  assert.deepEqual(await run(single, 'approve'), [['approve'], ['Saved.']]);
  // Nothing on the page builds a batch request.
  assert.doesNotMatch(source, /capability: 'bill\.batch_hold'/);
});

test('a waiting batch points its own requester to Decline, a single hold still goes to someone else', () => {
  const see = (canWrite: boolean, by: string, capability: string) => {
    const page = take(['waitingRequests', 'waitingForMe', 'waitingDecision', 'waitingWords', 'needOf', 'standingFindings', 'nextStep', 'questionOf', 'isBatch', 'actionLabel'], {
      state: { me: { principal_id: 'me', can_write: canWrite } }, REQUEST_ASKS: { 'bill.hold': 'Hold?', 'bill.batch_hold': 'Decline?' }, lapseStep: () => 'Lapsed.' });
    const obligation = { actions: [{ status: 'awaiting_decision', requested: { by }, request: { capability } }] };
    const need = page.needOf!(obligation, { kind: 'none' }) as { text: string } | null;
    const step = (kind: string) => String(page.nextStep!({ status: 'open' }, obligation, { kind }));
    return { need: need && need.text, step: step('none'), lapsed: step('lapsed'), ask: (page.questionOf!({}, obligation, { kind: 'none' }) as string[])[0] };
  };
  const decline = "Batch hold can't run. Decline it with a reason.";
  for (const by of ['me', 'b']) assert.deepEqual(see(true, by, 'bill.batch_hold'), { need: decline, step: decline, lapsed: `Lapsed. ${decline}`, ask: 'Decline?' }, by);
  assert.deepEqual(see(true, 'me', 'bill.hold'), { need: null, step: 'Invoice hold is waiting for another lab member.', lapsed: 'Lapsed. Invoice hold is also waiting for another lab member.', ask: 'Invoice hold is waiting for another lab member. Who can decide it?' });
  assert.equal(see(true, 'b', 'bill.hold').need, 'Invoice hold is waiting for your decision.');
  // A viewer has nothing to act on, and is told who does.
  assert.equal(see(false, 'b', 'bill.hold').need, null);
  const viewer = see(false, 'b', 'bill.batch_hold');
  assert.equal(viewer.need, null); assert.match(viewer.step, /An operator or owner can decline it/); assert.doesNotMatch(viewer.ask, /Decline\?/);
});

const EDIT_AT = '2026-12-24T04:00:00.000000Z';
const FINDING = { kind: 'edited', appeared_at: EDIT_AT, observed_at: '2026-12-24T04:30:00.000Z', previous_readback: invoiceRead({ on_hold: true }), current_readback: invoiceRead({ site_id: 'org-a', on_hold: true, bill_no: 'B-2', modified_at: EDIT_AT }) };
const freshRead = (change: object = {}) => invoiceRead({ site_id: 'org-a', modified_at: '2026-12-24T06:00:00.000000Z', observed_at: '2026-12-24T07:00:00.000000Z', ...change });
const laterCheck = (outcome: string, change: object = {}) => ({ checked_at: '2026-12-24T07:00:01.000Z', outcome, lab_id: 'copperline', org_id: 'org-a', invoice_name: PI, observed_at: '2026-12-24T07:00:00.000000Z', readback: freshRead(), detail: `Server detail for ${outcome}.`, ...change });
const editedHold = (check: object | null, change: object = {}, conflict: object = FINDING) => placed({ action_id: 'act-edited', lab_id: 'copperline', status: 'needs_investigation', reason: 'edited',
  recheck: { last_result: 'conflict', last_checked_at: '2026-12-24T04:30:00.000Z', next_at: '2026-12-24T07:30:00.000Z', conflict, ...(check ? { edited_recheck: check } : {}) },
  request: { capability: 'bill.hold', target_ref: `org-a:ap:${PI}`, target_names: [PI], target_revisions: [{ invoice_name: PI, expected_revision: FIRST }] }, ...change });

test('an edited hold is freed only by a complete, matching off-hold check, and the latest result wins', () => {
  const { holdOffer, protectionOf, latestInvoiceRead } = holdRules();
  const none = { grants: [], pauses: { global: null, cases: [] }, checked_at: '2026-12-24T11:00:00Z' };
  const why = (hold: object, revision = '2026-12-24T06:00:00.000000Z') => (holdOffer!(caseItem, [onCase([hold])], [evidenceFor(revision)], none) as unknown as Offer).stops.map((entry) => entry.text).join(' | ');
  assert.equal(why(editedHold(laterCheck('not_held'))), '');
  // Off hold does not waive the evidence rule.
  assert.match(why(editedHold(laterCheck('not_held')), FIRST), /out of date/);
  assert.match(why(editedHold(null)), /nothing shows that it was lifted/);
  const blocked: Array<[string, object, RegExp]> = [['still_held', { readback: freshRead({ on_hold: true }) }, /still on hold/], ['paid', { readback: freshRead({ is_paid: true }) }, /paid.*can't stop a payment/],
    ['stale', {}, /no newer than the change/], ['mismatched', {}, /doesn't match an invoice ARES can hold/], ['missing', { readback: null, observed_at: null }, /couldn't read the invoice/]];
  for (const [outcome, change, said] of blocked) {
    const text = why(editedHold(laterCheck(outcome, change)));
    assert.match(text, said, outcome); assert.match(text, /still counts the hold on PI-1/, outcome); assert.ok(text.includes(`Server detail for ${outcome}.`), outcome);
  }
  // Every part of the proof is needed.
  for (const change of [{ lab_id: 'other' }, { org_id: 'org-b' }, { observed_at: null }, { readback: null }, { readback: freshRead({ on_hold: true }) }, { readback: freshRead({ name: 'PI-9' }) }, { readback: freshRead({ site_id: 'org-b' }) }, { invoice_name: 'PI-9' }]) {
    assert.notEqual(why(editedHold(laterCheck('not_held', change))), '', JSON.stringify(change));
  }
  for (const change of [{ reason: 'paid' }, { status: 'executed' }]) assert.notEqual(why(editedHold(laterCheck('not_held'), change)), '', JSON.stringify(change));
  // A changed peer never frees the held invoice.
  assert.notEqual(why(editedHold(laterCheck('not_held', { invoice_name: 'PI-PEER' }), {}, { ...FINDING, current_readback: freshRead({ name: 'PI-PEER' }) })), '');
  // The first finding stays, and the newer read is the one that speaks for the invoice.
  const all = [onCase([editedHold(laterCheck('not_held'))])];
  const now = protectionOf!(all[0], all) as unknown as { kind: string; at: string; conflict: { observed_at: string }; check: { outcome: string } };
  assert.deepEqual([now.kind, now.at, now.conflict.observed_at, now.check.outcome], ['lapsed', FINDING.observed_at, FINDING.observed_at, 'not_held']);
  assert.equal((latestInvoiceRead!(all[0], all) as unknown as { at: string }).at, '2026-12-24T07:00:00.000000Z');
  // A stale read never speaks for it.
  const old = [onCase([editedHold(laterCheck('stale'))])];
  assert.equal((latestInvoiceRead!(old[0], old) as unknown as { at: string }).at, FINDING.observed_at);
});

test('an edited invoice is read again until a check finds it off hold, and each later run is told apart from the first finding', () => {
  const { recheckTiming, recheckLine, editedRun } = take(['recheckTiming', 'recheckLine', 'editedRun', 'isHold', 'holdNames', ...EDITED], { ...words, serverNow: () => NOW });
  const time = (hold: object) => recheckTiming!(hold, '07:30');
  for (const check of [null, laterCheck('still_held'), laterCheck('missing', { readback: null }), laterCheck('paid')]) assert.equal(time(editedHold(check)), 'Next due 07:30');
  assert.equal(time(editedHold(laterCheck('not_held'))), 'No check is scheduled');
  assert.equal(time(editedHold(null, {}, { ...FINDING, current_readback: freshRead({ name: 'PI-PEER' }) })), 'No check is scheduled', 'a changed peer is not read again');
  assert.match(String(recheckLine!({ kind: 'lapsed', action: editedHold(null) })), /overdue/);
  assert.equal(recheckLine!({ kind: 'lapsed', action: editedHold(laterCheck('not_held')) }), 'No ARES check is scheduled.');
  const run = (change: object) => editedRun!({ action_id: 'act-edited', outcome: 'conflict', checked_at: FINDING.observed_at, recorded_at: '2026-12-24T05:00:00.000Z', notification_id: null, ...change }, editedHold(null));
  assert.equal(run({}), true);
  assert.equal(run({ notification_id: 'n-1' }), false, 'the run that found the change');
  assert.equal(run({ recorded_at: FINDING.observed_at }), false);
  assert.equal(run({ outcome: 'held', checked_at: '2026-12-24T04:00:00.000Z' }), false, 'an ordinary check');
});

test('a reply refused before it began is not sent, and an unknown one is never called unsent', () => {
  const { replyState } = take(['replyState'], words);
  const of = (reply: object) => replyState!({ ticket_id: 777, outcome: null, detail: null, reply_article: null, verified: false, ...reply }) as unknown as { label: string; text: string };
  assert.deepEqual({ ...of({ status: 'refused' }) }, { label: 'Not sent', tone: 'danger', text: 'Refused before it began; nothing was sent.' });
  assert.deepEqual([of({ status: 'completed', outcome: 'refused', detail: 'ticket_unavailable' }).label, of({ status: 'completed', outcome: 'refused', detail: 'ticket_unavailable' }).text], ['Not sent', 'Refused (ticket_unavailable).']);
  assert.equal(of({ status: 'queued' }).label, 'Queued');
  for (const status of ['claimed', 'begun']) assert.equal(of({ status }).label, 'In progress', status);
  for (const reply of [{ status: 'completed' }, { status: 'completed', outcome: 'unknown', detail: 'reply_result_unknown' }]) { assert.equal(of(reply).label, 'Result unknown'); assert.match(of(reply).text, /may have been sent, so check ticket 777/); }
});

test('a reply found on the ticket is a known fact whatever was refused before it, and only settles its own request', () => {
  const page = take(['repliesOf', 'replyState', 'laterFound', 'customerTold', 'toldBefore', 'replySummary', 'standingFindings', 'stillUnknown', 'checkedSoFar'], { ...words, aboutInvoice: () => false });
  const row = (change: object) => ({ action_id: 'act-1', ticket_id: 777, outcome: null, detail: null, reply_article: null, verified: false, ...change });
  const refused = row({ status: 'refused' }), late = row({ status: 'completed', outcome: 'refused', detail: 'reply_rejected' }), lost = row({ status: 'completed', outcome: 'unknown' });
  const sent = row({ status: 'completed', outcome: 'replied', reply_article: { id: 1, internal: false }, verified: true });
  // The old single-reply field stays on the first try, so it must not be read.
  const on = (replies: object[] | null) => ({ replies, response: { status: 'refused', verified: false }, defender_findings: [] });
  const known = (replies: object[] | null) => (page.checkedSoFar!({}, on(replies), { action: null, kind: 'none' }, null) as unknown as string[]).filter((line) => line.startsWith('Customer:'));
  const open = (replies: object[] | null) => (page.stillUnknown!(on(replies), { kind: 'none' }, null, []) as unknown as string[]).filter((line) => /customer/.test(line));
  const both = (replies: object[] | null) => [[...known(replies)], [...open(replies)]];
  assert.deepEqual(both([sent]), [['Customer: 1 reply found on the ticket.'], []]);
  assert.deepEqual(both([refused, sent]), [["Customer: 1 reply found on the ticket. 1 earlier try wasn't sent."], []]);
  assert.deepEqual(both([refused, refused, sent].map((entry) => ({ ...entry }))), [["Customer: 1 reply found on the ticket. 2 earlier tries weren't sent."], []]);
  assert.deepEqual(both([refused]), [[], ["Whether anyone else updated the customer. ARES's reply wasn't sent."]]);
  assert.deepEqual(both([refused, late]), [[], ["Whether anyone else updated the customer. ARES's replies weren't sent."]]);
  assert.deepEqual(both([lost]), [[], ['What the customer was told. Replies: 1 result unknown.']]);
  assert.deepEqual(both([refused, row({ status: 'queued' })]), [[], ['What the customer was told. Replies: 1 not sent, 1 queued.']]);
  // An unknown result stays open beside a verified one, even for the same request.
  assert.deepEqual(both([lost, sent]), [['Customer: 1 reply found on the ticket.'], ['What else the customer was told. Other replies: 1 result unknown.']]);
  // Another request's reply, or one sent before the refusal, settles nothing.
  for (const replies of [[{ ...refused, action_id: 'act-2' }, sent], [sent, refused]]) assert.deepEqual(both(replies), [['Customer: 1 reply found on the ticket.'], ['What else the customer was told. Other replies: 1 not sent.']]);
  assert.deepEqual(both([]), [[], []]);
  assert.deepEqual(both(null), [[], ["What the customer was told. The replies couldn't be read."]]);
});

test('a hold stopped before it began says so, and only that refusal does', () => {
  const NEVER_BEGAN = vm.runInNewContext(`${between('const NEVER_BEGAN = ', 'function reasonWords')}NEVER_BEGAN`) as string;
  const { refusalStep, stoppedHold, reasonWords } = take(['refusalStep', 'stoppedHold', 'neverBegan', 'reasonWords', 'isHold', 'requestedAt'], { ...words, NEVER_BEGAN, EVIDENCE_REFUSALS: [], NO_BATCH: '' });
  assert.match(String(refusalStep!('authority_changed')), /changed after this hold was approved, so ARES stopped it before it began\. Nothing was sent to the ERP\./);
  assert.doesNotMatch(String(refusalStep!('native_denied')), /Nothing was sent/);
  assert.deepEqual([reasonWords!('authority_changed'), reasonWords!('native_denied')], ['approval evidence changed before it began', 'native_denied']);
  const stopped = holdAction('act-1', 'refused', { reason: 'authority_changed', refused: { code: 'authority_changed' } });
  const found = (actions: object[]) => (stoppedHold!(onCase(actions)) as unknown as { action_id: string } | null)?.action_id ?? null;
  assert.equal(found([stopped]), 'act-1');
  assert.equal(found([holdAction('act-1', 'refused', { reason: 'native_denied', refused: { code: 'native_denied' } })]), null);
  assert.equal(found([stopped, holdAction('act-2', 'awaiting_decision', { requested: { at: '2026-12-24T02:30:00.000Z', by: 'b' } })]), null, 'a newer request took its place');
});

test('a case tab says Draft only while unsent text is kept for that case', () => {
  const kept = new Map<string, Array<{ kind: string }>>([['case-1', []], ['case-2', [{ kind: 'finding' }]]]);
  const tab = (id: string) => {
    const marks: Array<{ remove: () => void }> = [];
    return { dataset: { tab: id }, marks, querySelector: () => marks[0] ?? null,
      append: () => { marks.push({ remove: () => { marks.length = 0; } }); } };
  };
  const tabs = ['summary', 'actions', 'finding'].map(tab);
  const bar = { dataset: { case: 'case-1' }, querySelectorAll: () => tabs };
  const { markTabs } = take(['draftTabs', 'markTabs', 'tabMark'], {
    FINDING_KIND: 'finding', state: { me: {} }, document: { querySelector: () => bar }, el: () => ({}), draftsFor: (id: string) => kept.get(id),
  });
  const shown = () => { markTabs!(); return tabs.filter((each) => each.marks.length).map((each) => each.dataset.tab); };
  // Another case's draft never marks this one.
  assert.deepEqual(shown(), []);
  kept.set('case-1', [{ kind: 'finding' }, { kind: 'resolution reason' }, { kind: 'message' }]);
  assert.deepEqual(shown(), ['actions', 'finding']);
  assert.deepEqual([shown(), tabs[2]!.marks.length], [['actions', 'finding'], 1]);
  kept.set('case-1', [{ kind: 'resolution reason' }]);
  assert.deepEqual(shown(), ['actions']);
  kept.set('case-1', []);
  assert.deepEqual(shown(), []);
});

test('a change to a case, action or finding reads the counts again at once, dropping an older check', async () => {
  const rule = vm.runInNewContext(`${between('const MOVES_COUNTS = ', '\n')};MOVES_COUNTS`) as RegExp;
  const run = async (path: string, method?: string) => {
    let counted = 0;
    const { api } = take(['api'], { MOVES_COUNTS: rule, recount: () => { counted += 1; }, setTimeout: (go: () => void) => { go(); }, state: {}, Date, Number, JSON,
      fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) }) });
    await api!(path, method ? { method, body: {} } : {});
    return counted;
  };
  for (const path of ['/api/v1/cases', '/api/v1/cases/c-1/takeover', '/api/v1/actions/a-1/decisions', '/api/v1/findings/f-1/corrections']) assert.equal(await run(path, 'POST'), 1, path);
  assert.equal(await run('/api/v1/cases/c-1'), 0, 'reading a case never starts another check');
  for (const path of ['/api/v1/handoffs', '/api/v1/views', '/api/v1/casesx']) assert.equal(await run(path, 'POST'), 0, path);

  let dropped = 0;
  const arrivals = { run: { control: { abort: () => { dropped += 1; } } } as object | null };
  const seen: Array<object | null> = [];
  const { recount } = take(['recount'], { state: { arrivals }, checkArrivals: async () => { seen.push(arrivals.run); } });
  recount!();
  assert.deepEqual([dropped, seen], [1, [null]]);
  recount!();
  assert.equal(dropped, 1);
});

test('Refresh reads the counts, a late older answer never replaces them, and an old count says it is old', async () => {
  type Reply = { ok: boolean; status: number; data: unknown };
  type Arrivals = { run: object | null; asks: number; askUsed: number; behind: number; failed: string | null; checkedAt: number; data: { obligations: unknown[] } | null; visit: object; seen: Set<string> };
  const answer = (count: number): Reply => ({ ok: true, status: 200, data: { obligations: Array(count).fill({}), unclaimed: [], cases: [] } });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  const page = () => {
    const sent: Array<{ reply: (reply: Reply) => void; lost: () => void; signal: AbortSignal }> = [];
    const timers: Array<() => void> = [];
    const order: string[] = [];
    const arrivals: Arrivals = { run: null, asks: 0, askUsed: 0, behind: 0, failed: null, checkedAt: NOW, data: { obligations: [{}] }, visit: { handoffAt: null }, seen: new Set() };
    const state = { me: { principal_id: 'me' }, arrivals, renderToken: 0, status: { at: 1 as number | null } };
    const idle = () => {};
    const console_ = take(['refreshAll', 'recount', 'checkArrivals', 'takeNews', 'nextAsk', 'needsWords'], {
      state, performance, AbortController, ARRIVALS_EVERY_MS: 30000, document: { visibilityState: 'hidden' }, serverNow: () => NOW + 60000,
      // Aborting is not relied on here, so an answer that still arrives has to be refused by its order.
      api: (_path: string, { signal }: { signal: AbortSignal }) => { order.push('counts'); return new Promise((reply, lost) => { sent.push({ reply: reply as never, lost: () => { lost(new Error('no answer')); }, signal }); }); },
      rerender: async () => { order.push('page'); state.renderToken += 1; }, setTimeout: (go: () => void) => { timers.push(go); },
      seenOwner: () => 'me', unsureWho: () => false, samePerson: async () => true, startVisit: idle, endVisit: idle, readHandoff: idle, setFloor: idle, noteRecords: idle,
      storeSeen: idle, noteActive: idle, listNews: idle, moveFloor: idle, updatePageInPlace: () => { order.push('in place'); }, withUnread: idle, paintArrivals: idle, paintStatus: idle,
      needsCount: (count: number) => String(count),
    });
    const strip = () => console_.needsWords!(arrivals.data!.obligations.length, 0, []) as unknown as string;
    return { sent, timers, order, arrivals, state, strip, ...console_ } as typeof console_ & { sent: typeof sent; timers: typeof timers; order: string[]; arrivals: Arrivals; state: typeof state; strip: () => string };
  };

  // A background check is out when Refresh is pressed. Its older answer comes back last.
  let at = page();
  void at.checkArrivals!(); at.refreshAll!();
  assert.deepEqual([at.order, at.sent.length, at.sent[0]!.signal.aborted, at.state.status.at], [['counts', 'counts', 'page'], 2, true, null]);
  at.sent[1]!.reply(answer(2)); await settle();
  assert.equal(at.strip(), '2 need you');
  at.sent[0]!.reply(answer(1)); await settle();
  assert.equal(at.strip(), '2 need you', 'the older answer is not used');
  assert.equal(at.order.includes('in place'), false, 'the page being loaded keeps its own list');

  // The same with two presses, and with the older one failing instead.
  at = page(); at.refreshAll!(); at.refreshAll!();
  at.sent[1]!.reply(answer(3)); await settle(); at.sent[0]!.lost(); await settle();
  assert.deepEqual([at.strip(), at.arrivals.failed], ['3 need you', null]);

  // Shift asks for its own page after the count. If that answers first, a later failure of the older check changes nothing.
  at = page(); at.refreshAll!(); const later = at.nextAsk!(); at.takeNews!(answer(4).data, later);
  at.sent[0]!.reply({ ok: false, status: 503, data: null }); await settle();
  assert.deepEqual([at.strip(), at.arrivals.failed, at.arrivals.run], ['4 need you', null, null]);
  // An ended session still does.
  at = page(); at.refreshAll!(); at.takeNews!(answer(4).data, at.nextAsk!()); at.sent[0]!.reply({ ok: false, status: 401, data: null }); await settle();
  assert.equal(at.arrivals.failed, 'session');

  // A failed check keeps the last count but dates it. The next good one clears that.
  for (const fail of [(x: ReturnType<typeof page>) => { x.sent[0]!.lost(); }, (x: ReturnType<typeof page>) => { x.sent[0]!.reply({ ok: false, status: 503, data: null }); }]) {
    at = page(); at.refreshAll!(); fail(at); await settle();
    assert.equal(at.strip(), 'At 12:00 UTC: 1 needs you');
    at.refreshAll!(); at.sent[1]!.reply(answer(2)); await settle();
    assert.equal(at.strip(), '2 need you');
  }

  // A slow check says it is still checking, but only while it is.
  at = page(); at.refreshAll!(); at.timers[0]!();
  assert.equal(at.strip(), '1 needs you, checking');
  at.sent[0]!.reply(answer(2)); await settle();
  assert.equal(at.strip(), '2 need you');
  at = page(); at.refreshAll!(); at.sent[0]!.reply(answer(2)); await settle(); at.timers[0]!();
  assert.equal(at.strip(), '2 need you');
  assert.match(source, /getElementById\('refresh'\)\.addEventListener\('click', refreshAll\)/);
});

test('a redraw hands each text box its selection back without taking focus, and leaves changed text alone', () => {
  type Box = { id: string; value: string; selectionStart: number | null; selectionEnd: number | null; selectionDirection: string; setSelectionRange: (...range: [number, number, string]) => void };
  const set: string[] = [];
  const box = (id: string, value: string, start: number | null, end = start): Box => ({ id, value, selectionStart: start, selectionEnd: end, selectionDirection: 'backward',
    setSelectionRange(from, to, way) { set.push(id); this.selectionStart = from; this.selectionEnd = to; this.selectionDirection = way; },
    focus() { assert.fail('focus stays where it is'); } } as Box);
  let boxes = [box('why', 'Finance released this hold', 8, 16), box('title', 'Same', 4), box('observed', 'old words', 0, 3), box('tick', 'on', null), box('gone', 'text', 1, 2), box('', 'no name', 1, 2)];
  const root = { querySelectorAll: () => boxes, querySelector: (key: string) => boxes.find((item) => `#${item.id}` === key) ?? null };
  const { keepSelections } = take(['keepSelections'], { focusKey: (node: Box) => (node.id ? `#${node.id}` : null) });
  const reselect = keepSelections!(root) as unknown as () => void;
  // What a redraw leaves: new boxes with the cursor at the end.
  boxes = [box('why', 'Finance released this hold', 26), box('title', 'Same', 4), box('observed', 'new words', 9), box('tick', 'on', null)];
  reselect();
  assert.deepEqual([boxes[0]!.selectionStart, boxes[0]!.selectionEnd, boxes[0]!.selectionDirection], [8, 16, 'backward']);
  assert.deepEqual([boxes[2]!.selectionStart, boxes[2]!.selectionEnd], [9, 9], 'other words are never marked');
  assert.deepEqual(set, ['why'], 'a box that is already right is not touched');
  assert.match(source, /'keyup', \(event\) => \{ if \(event\.key === 'Tab'\) showBox\(event\.target\)/, 'a box reached with Tab is not left behind the tabs');
  assert.match(source, /'input', \(event\) => \{ keepBox\(event\.target\)/, 'nor is one being typed in');
  for (const name of ['rerender', 'drawFindings', 'drawHandoffForm']) {
    const body = source.slice(source.indexOf(`function ${name}(`)).split('\n}\n')[0]!;
    assert.match(body, /keepSelections\([\s\S]*replaceChildren\([\s\S]*reselect\(\)/, name);
  }
});

test('replies are placed before or after the change by recorded time, and a later one is never denied', () => {
  const { toldBefore } = take(['repliesOf', 'replyState', 'toldBefore'], words);
  const at = '2026-12-23T13:11:37.459822Z';
  const sent = (created_at: string, change: object = {}) => ({ verified: true, reply_article: { id: 1, created_at }, ...change });
  const early = sent('2026-12-22T23:54:17Z'), next = sent('2026-12-23T07:56:31Z'), late = sent('2026-12-23T14:00:00Z');
  const lost = (change: object = {}) => ({ kind: 'lapsed', conflict: { kind: 'released_by_finance', appeared_at: at, current_readback: { name: 'PI-1' }, ...change } });
  const said = (replies: object[] | null, protection: object = lost()) => (toldBefore!({ replies, native_invoice_id: 'PI-1' }, protection) as unknown as { said: string } | null)?.said ?? null;
  assert.equal(said([early]), ` It was sent before Finance released the hold, ${at}. No later reply is recorded.`);
  assert.equal(said([early, next]), ` Both were sent before Finance released the hold, ${at}. No later reply is recorded.`);
  assert.equal(said([early, next, early]), ` All 3 were sent before Finance released the hold, ${at}. No later reply is recorded.`);
  assert.equal(said([early, late]), ` 1 of them was sent before Finance released the hold, ${at}.`);
  // One that may have gone out stops the page from saying there was none.
  assert.equal(said([early, { status: 'queued' }]), ` It was sent before Finance released the hold, ${at}.`);
  assert.equal(said([early, { status: 'refused' }]), said([early]));
  assert.match(said([early], lost({ kind: 'edited' }))!, /before the invoice changed/);
  // Nothing is said without a lapse on this invoice, a time and an earlier reply.
  for (const [replies, protection] of [[[early], { kind: 'held' }], [[late], lost()], [[], lost()], [null, lost()], [[early], lost({ appeared_at: null })],
    [[early], lost({ current_readback: { name: 'PI-2' } })], [[sent('')], lost()]] as Array<[object[] | null, object]>) assert.equal(said(replies, protection), null);
});

test('a standing grant is named as what allowed a hold, and never as a decision by a person', () => {
  const { allowedText, grantOf } = take(['allowedText', 'grantOf'], words);
  const name = (id: string) => ({ d: 'Dara V' })[id];
  const grant = { authorization: { kind: 'standing_grant', grant_id: 'grant-1' } };
  assert.equal(allowedText!(grant, { state: 'not_required' }, name), 'Allowed by standing grant grant-1. No person decided it.');
  assert.equal(allowedText!({ authorization: { kind: 'operator_decision' } }, { state: 'approved', principal_id: 'd', recorded_at: 'T' }, name), 'approved by Dara V at T');
  assert.equal(allowedText!(null, {}, name), 'Not requested');
  assert.equal(grantOf!({ authorization: { kind: 'standing_grant' } }), 'standing grant (ID not recorded)');
  assert.equal(grantOf!({ authorization: null }), '');
});

test('a small window squeezes the case list only while it is small', () => {
  const queue = { clientWidth: 1236, style: { set: '', setProperty(_: string, value: string) { this.set = value; } } };
  const document = { getElementById: (id: string) => (id === 'queue' ? queue : { setAttribute() {} }) };
  const state = { queueWidth: 576 };
  const { fitList, setListWidth } = take(['fitList', 'setListWidth'], { document, state, LIST_MIN: 400 });
  const at = (width: number) => { queue.clientWidth = width; return fitList!(); };
  assert.deepEqual([at(1236), at(390), at(968), at(1236)], [576, 400, 528, 576]);
  assert.equal(queue.style.set, '576px');
  // A width someone picks is kept as it fitted then.
  queue.clientWidth = 968; setListWidth!(900);
  assert.equal(state.queueWidth, 528);
  assert.equal(at(1236), 528);
});

test('leaving by Tab keeps the place last used, and only on the page it was used on', () => {
  const place = { hash: '#/cases/1?tab=finding', focus: '#why', caret: [3, 9], y: 900 };
  const left = (key: string | null, change: object = {}, there = true) => take(['placeLeft'], { tabbed: true, usedPlace: place, window: { location: { hash: place.hash } },
    document: { querySelector: (query: string) => (there && query === '#view #why' ? {} : null) }, ...change }).placeLeft!(key);
  assert.equal(left(null), place);
  assert.equal(left('#link'), null, 'a control on the page is its own place');
  assert.equal(left(null, { tabbed: false }), null, 'the mouse keeps what is on screen');
  assert.equal(left(null, { window: { location: { hash: '#/shift' } } }), null);
  assert.equal(left(null, {}, false), null, 'a box that is gone is no place');
  assert.equal(left(null, { usedPlace: null }), null);
});

test('a selection is saved from the box focus is leaving, however it leaves', () => {
  class Box {
    id = 'why'; selectionStart = 8; selectionEnd = 25;
    closest() { return this; }
    getAttribute() { return null; }
  }
  const setup = () => {
    const on: Record<string, Array<(event: object) => void>> = {};
    const saved: Array<{ focus: string; caret: number[] }> = [];
    const box = new Box(); const link = {};
    const view = { getAttribute: () => null, contains: (node: unknown) => node === box };
    const document = { activeElement: box as unknown, getElementById: () => view, querySelector: () => null,
      addEventListener: (name: string, listener: (event: object) => void) => { (on[name] ??= []).push(listener); } };
    const timers: Array<() => void> = [];
    const scope = take(['watchPlace', 'typingPlace', 'focusKey', 'placeLeft', 'markUsed'], { document, inBox: (node: unknown) => node === box, Element: Box, CSS: { escape: (text: string) => text }, state: { lastHash: '#/a', hunt: null },
      window: { location: { hash: '#/a' }, scrollY: 0 }, place: () => ({ focus: '#title', caret: [5, 5] }), savePlace: (change: { focus: string; caret: number[] }) => { saved.push(change); },
      used: '#title', usedPlace: { hash: '#/a', focus: '#title', caret: [5, 5] }, tabbed: true, tabbing: false, PASSING_KEYS: ['Tab'],
      setTimeout: (run: () => void) => timers.push(run), clearTimeout: () => {} });
    scope.watchPlace!();
    const fire = (name: string, event: object = {}) => { for (const listener of on[name] ?? []) listener(event); };
    return { box, link, document, saved, timers, fire };
  };
  // A screen reader moves focus first. No key or pointer event comes before it.
  const reader = setup(); reader.document.activeElement = null;
  reader.fire('focusout', { target: reader.box });
  assert.deepEqual([reader.saved.at(-1)!.focus, ...reader.saved.at(-1)!.caret], ['#why', 8, 25]);
  // Only the window lost focus, so the box was not left.
  const away = setup(); away.fire('focusout', { target: away.box });
  assert.equal(away.saved.length, 0);
  // The browser's Back moves no focus at all, so the change itself is saved.
  const back = setup(); back.fire('selectionchange'); for (const run of back.timers) run();
  assert.deepEqual([...back.saved.at(-1)!.caret], [8, 25]);
  // Another selection on the page is not a place in a box.
  const other = setup(); other.document.activeElement = other.link; other.fire('selectionchange');
  assert.equal(other.timers.length, 0);
});

// ---------- What people found, how a case closed, and who cited a record ----------
const person = (id: string, change: object = {}) => ({ finding_id: id, subject: `Subject ${id}`, severity: 'low', uncertainty: `Doubt ${id}`, authored_by: 'p-1', authored_by_label: 'Nora F', recorded_at: '2026-12-27T19:00:00Z', ...change });
const NAMES = { routine_dispute: ['Routine dispute'], confirmed_incident: ['Confirmed incident'], benign: ['Benign'], inconclusive: ['Inconclusive'] };
// The small arrow helpers sit between the functions, so they are taken with them.
const arrows = (...names: string[]) => names.map((name) => { const at = source.indexOf(`const ${name} = `); assert.ok(at >= 0, name); return source.slice(at, source.indexOf(';\n', at) + 2); }).join('\n');
const plus = (names: string[], consts: string[], globals: Record<string, unknown>) => {
  const code = names.map((name) => { const start = source.search(new RegExp(`^function ${name}\\(`, 'm')); assert.ok(start >= 0, name); return source.slice(start, source.indexOf('\n}\n', start) + 3); }).join('\n');
  return vm.runInNewContext(`${arrows(...consts)}\n${code}\n({ ${[...names, ...consts].join(', ')} })`, { ...globals }) as Record<string, (...args: unknown[]) => unknown>;
};

test('a finding leads the guidance only when no hold or decision is waiting, and a missing list is never none', () => {
  const page = plus(['waitingRequests', 'waitingForMe', 'waitingDecision', 'waitingWords', 'standingFindings', 'closureOf', 'nextStep', 'questionOf', 'isBatch', 'actionLabel', 'dispositionName', 'clip'], ['resolvedAs', 'questionWhenClosed'], {
    DISPOSITIONS: NAMES, REQUEST_ASKS: { 'bill.hold': 'Should this invoice go on hold?' }, OPENED_BY: {}, NEVER_BEGAN: '', ACTION_LABELS: {}, stoppedHold: () => false, state: { me: { can_decide: true, principal_id: 'me' } }, plainText: (text: string) => text, capitalize: (text: string) => text });
  const open = { status: 'open' }, none = { kind: 'none' };
  const facts = (change: object = {}) => ({ actions: [], analyst_findings: [person('old'), person('new', { recorded_at: '2026-12-27T20:00:00Z' }), person('top', { severity: 'high', recorded_at: '2026-12-27T18:00:00Z' })], finding_id: 'top', closure: null, observation: { record: { operation: 'settlement_completed' } }, ...change });
  const ask = (item: object, entry: object, protection: object = none) => [...page.questionOf!(item, entry, protection) as string[]];
  // The finding behind the severity comes first, then the newest.
  assert.deepEqual([...page.standingFindings!(facts()) as Array<{ finding_id: string }>].map((each) => each.finding_id), ['top', 'new', 'old']);
  assert.deepEqual(ask(open, facts()), ['Nora F found: Subject top. What should happen next?', 'Finding: Subject top']);
  assert.match(page.nextStep!(open, facts(), none) as string, /what the finding means/);
  // No finding, and a list that never arrived, both keep the old question. Only one of them is "none".
  for (const analyst_findings of [[], undefined]) assert.match(ask(open, facts({ analyst_findings }))[0]!, /Does it need action\?$/);
  assert.deepEqual([[...page.standingFindings!(facts({ analyst_findings: [] })) as object[]].length, page.standingFindings!(facts({ analyst_findings: undefined })), page.standingFindings!(null)], [0, null, null]);
  // A waiting decision and a lost hold both keep the question.
  assert.match(ask(open, facts(), { kind: 'lapsed', conflict: { kind: 'released_by_finance' } })[0]!, /^Finance released the hold/);
  assert.match(ask(open, facts(), { kind: 'held' })[0]!, /^The hold is in place/);
});

test('a closed case says how it was closed from the stored closure, and never from its status', () => {
  const page = plus(['closureOf', 'dispositionName'], ['resolvedAs', 'questionWhenClosed'], { DISPOSITIONS: NAMES });
  const closure = { disposition: 'inconclusive', reason: 'No bank record.', actor_label: 'Nora F', recorded_at: 'T' };
  const said = (item: object, entry: unknown) => page.questionWhenClosed!(item, entry);
  assert.equal(said({ status: 'resolved' }, { closure }), 'Resolved as inconclusive.');
  assert.equal(said({ status: 'resolved' }, { closure: null }), 'This case is resolved.');
  // An open case shows no outcome, even beside an answer that carries one. Not read stays apart from not recorded.
  assert.equal(page.closureOf!({ status: 'open' }, { closure }), null);
  assert.deepEqual([page.closureOf!({ status: 'resolved' }, null), page.closureOf!({ status: 'resolved' }, {}), page.closureOf!({ status: 'resolved' }, { closure: null })], [undefined, undefined, null]);
});

test('a citation counts as current unless every finding behind it was corrected', () => {
  const page = plus(['caseLabel', 'casesForRecord', 'sameItem'], ['citationsIn', 'onlyCorrected'], {});
  const record = { ref: 'r', subject: {} };
  const cited = (...lists: Array<object[] | undefined>) => (page.caseLabel!(record, [], { opened_from: [], cited_by: lists.map((citations, index) => ({ case_id: `c${index}`, citations })) }) as { under: string }).under;
  const zoltra = { source: 'zoltra' }, standing = { source: 'analyst', standing: true }, old = { source: 'analyst', standing: false };
  assert.equal(cited([old, standing]), 'Cited by 1 case');
  assert.equal(cited([old, zoltra]), 'Cited by 1 case');
  assert.equal(cited([old, old]), 'Citation corrected');
  assert.equal(cited([old], [standing]), 'Cited by 1 case');
  // An answer without attribution still counts as a citation. It is never dropped.
  assert.equal(cited(undefined), 'Cited by 1 case');
  assert.equal(cited(), '');
});
