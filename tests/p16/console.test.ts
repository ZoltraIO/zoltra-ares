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
const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const sourceWords = () => vm.runInNewContext(`${between('const SOURCE_WORDS = {', '// Why the last try')}${between('const FAILURE_WORDS = {', '// Four separate facts')}({ SOURCE_WORDS, FAILURE_WORDS })`) as object;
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
    const { stillUnknown } = take(['checkedInstead', 'holdChecks', 'holdDoubt', 'stillUnknown'], { Date: { parse: (text: string) => (text ? Number(text.slice(1)) : NaN) }, formatTime: (text: string) => text,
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
  const build = (findings: object[] | null, checks: object[] | null, change: object = {}, simulated: boolean | null = false, waiting: object[] = []) => (take(['clip', 'fitField', 'leadFindings', 'findingLines', 'doubtLines', 'recordedLines', 'recheckLine', 'preparedBrief'], {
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
  const { recheckLine } = take(['recheckLine'], { serverNow: () => now, formatTime: (text: string) => text });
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
  const of = (theirs: object) => (take(['newerHold'], { protectionOf: () => theirs }).newerHold!({ caseId: 'b' }, 'PI-1', [{ case_id: 'b' }]) as { state: string; label: string });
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

test('only an invoice event, or stored invoice work, brings invoice facts into a brief', () => {
  const opened = source.slice(source.indexOf('const OPENED_BY = {'), source.indexOf('// Whether invoice and ERP facts apply'));
  const { OPENED_BY } = vm.runInNewContext(`${opened}({ OPENED_BY })`) as { OPENED_BY: object };
  const brief = take(['aboutInvoice', 'recordedWords', 'atStake', 'ifYouWait', 'stillUnknown'], {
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
  const page = take(['caseAuthority', 'businessEffect'], {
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
  const { sourceFacts, sourcesWords, workerFact } = take(['sourceFacts', 'sourcesWords', 'workerFact'], { ...words, ...sourceWords() });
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

test('Hunt keeps the worker apart from the source poll when one source is picked', () => {
  type Node = { props: { id?: string; class?: string; text?: string } };
  const { paintSources } = take(['paintSources', 'searchSources', 'sourceSummary', 'sourceRead', 'sourceFacts', 'workerFact'], { ...words, ...sourceWords(),
    el: (tag: string, props: object) => ({ tag, props }), splitFilter: (value: string) => value.split(':'), document: {} });
  const shown = (last_result: string, last_error: string | null) => {
    const box = { hidden: false, kids: [] as Node[], replaceChildren(...kids: Node[]) { this.kids = kids; } };
    const erp = { source: 'erp', state: 'fresh', source_read_at: 'READ', last_event_at: 'EVENT', last_attempt_at: 'TRY', last_error };
    paintSources!({ source: 'erp', only: [], not: [], sources: { stale_after_seconds: 900, worker: { last_run_at: 'RUN', last_result }, sources: [erp, { ...erp, source: 'billing' }] } }, box);
    return [...box.kids].map((node) => node.props);
  };
  const [poll, worker] = shown('ok', 'source_timeout');
  assert.match(poll!.text!, /^Source erp: last try failed TRY.*last good read READ; last event EVENT\.$/);
  assert.deepEqual([worker!.id, worker!.class, worker!.text], ['hunt-worker', '', 'Background worker last ran RUN.']);
  // A failed worker run doesn't change what is said about the source.
  const [good, failed] = shown('error', null);
  assert.equal(good!.text, 'Source erp: last good read READ; last event EVENT.');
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
  const run = async (batch: boolean, answer: (sent: Sent, stored: (change?: object, request?: object) => View) => { reply: object; history?: View[] }) => {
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
    const { requestHold, requestWiderHold } = take(['requestHold', 'requestWiderHold', 'sendRequest', 'requestRecorded', 'requestSaid', 'plainText', 'storedActions', 'send', 'changeFailed', 'wasRefused', 'errorMessage', 'afterRef'], { ...words,
      ERRORS: { case_not_open: 'Not open.' }, REQUEST_FIELDS: fields, sentRequests: new Map(), state: { me: { principal_id: 'me' } }, api, requestId: () => `r-${next += 1}`,
      setNotice: (text: string | null) => { if (text) said.push(text); }, clearDraft: (_draft: object, text: string) => cleared.push(text), rerender: async () => {} });
    const press = () => (batch ? requestWiderHold!(item, approval, 'PI-2', 'rev-2', 'NEW') : requestHold!(item, approval, 'NEW')) as Promise<void>;
    await press();
    return { cleared, said, ids, press };
  };
  const ok = (data: unknown) => ({ ok: true, status: 200, data });
  for (const batch of [false, true]) {
    const all = batch ? ['PI-2', 'NEW', 'rev-2'] : ['NEW'];
    const label = batch ? 'Batch hold' : 'Hold';
    const good = await run(batch, (_sent, stored) => ({ reply: ok(stored()) }));
    assert.deepEqual([good.cleared, good.said], [all, [`${label} requested. Another lab member must approve it.`]]);
    // An older hold on this case, or anything else that differs from what was sent.
    const wrong: Array<[string, object, object]> = [
      ['older declined hold', { status: 'declined' }, { peer_ref: 'org-a:ap:OLD', recheck_at: '2026-01-01T00:00:00.000Z' }],
      ['peer', {}, { peer_ref: 'org-a:ap:OLD' }], ['check time', {}, { recheck_at: '2026-01-01T00:00:00.000Z' }], ['target', {}, { target_ref: 'org-a:ap:PI-9' }],
      ['names', {}, { target_names: batch ? ['PI-1', 'PI-9'] : ['PI-9'] }], ['fewer names', {}, { target_names: [] }], ['more names', {}, { target_names: ['PI-1', 'PI-2', 'PI-3'] }],
      ['revision', {}, { target_revisions: batch ? [{ invoice_name: 'PI-1', expected_revision: 'rev-1' }, { invoice_name: 'PI-2', expected_revision: 'old' }] : [{ invoice_name: 'PI-1', expected_revision: 'old' }] }],
      ['first revision', {}, { expected_target_revision: 'old' }], ['case revision', {}, { expected_case_revision: 2 }], ['purpose', {}, { purpose: 'Other.' }],
      ['capability', {}, { capability: 'bill.release' }], ['person', { requested: { by: 'b' } }, {}], ['case', { case_id: 'case-2' }, {}], ['no action', { action_id: '' }, {}], ['no status', { status: undefined }, {}],
    ];
    for (const [name, change, request] of wrong) {
      const got = await run(batch, (_sent, stored) => ({ reply: ok(stored(change, request)), history: [stored(change, request)] }));
      assert.deepEqual(got.cleared, [], `${label}: ${name}`);
      assert.match(got.said[0]!, /didn't confirm this/, `${label}: ${name}`);
    }
    for (const reply of [ok(null), ok('<html>'), ok({}), { ok: false, status: 503, data: null }]) {
      const none = await run(batch, () => ({ reply }));
      assert.deepEqual(none.cleared, []);
      await none.press();
      assert.equal(none.ids[0], none.ids[1], 'the same request keeps its ID');
      const found = await run(batch, (_sent, stored) => ({ reply, history: [stored({ action_id: 'act-0', status: 'declined' }, { peer_ref: 'org-a:ap:OLD' }), stored()] }));
      assert.deepEqual([found.cleared, found.said], [all, [`${label} requested. Another lab member must approve it.`]]);
    }
    const refused = await run(batch, (_sent, stored) => ({ reply: { ok: false, status: 409, data: { error: 'case_not_open' } }, history: [stored()] }));
    assert.deepEqual([refused.cleared, refused.said], [[], ['Not open.']]);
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
      const replied = await run(batch, (_sent, stored) => ({ reply: ok(stored(change)) }));
      const found = await run(batch, (_sent, stored) => ({ reply: ok(null), history: [stored(change)] }));
      assert.deepEqual([replied.cleared, replied.said], [all, [notice]]);
      assert.deepEqual([found.cleared, found.said], [all, [notice]]);
    }
  }
});

test('advice after a refusal follows the stored reason', () => {
  const EVIDENCE_REFUSALS = vm.runInNewContext(`${between('const EVIDENCE_REFUSALS = [', '// Every grant check')}EVIDENCE_REFUSALS`) as string[];
  const { nextDecisionText } = take(['nextDecisionText', 'refusalStep', 'plainText'], { ...words, EVIDENCE_REFUSALS });
  const advice = (reason?: string | null, state = 'not_required') => nextDecisionText!({ decision: { state }, effect: { status: 'refused', reason } });
  for (const code of ['grant_revoked', 'grant_expired', 'grant_missing', 'grant_stale', 'grant_invalid', 'grant_not_yet_valid', 'grant_scope_mismatch', 'grant_limit_exceeded']) {
    assert.equal(advice(code), `The action was refused. Reason: ${code.replaceAll('_', ' ')}. Check Authority for what is allowed now.`);
  }
  for (const code of ['approval_evidence_missing', 'approval_evidence_invalid', 'approval_target_mismatch', 'approval_revision_mismatch', 'approval_mismatch_missing', 'target_revision_stale', 'source_unhealthy', 'protected_label', 'ambiguous_owner']) {
    assert.equal(advice(code, 'approved'), `The action was refused. Reason: ${code.replaceAll('_', ' ')}. Check the evidence against the current invoice.`);
  }
  // The reason is known, but it is about neither the grant nor the evidence.
  for (const code of ['case_paused', 'native_denied', 'credential_unavailable', 'approval_class_mismatch', 'authorization_missing', 'never_seen_before']) {
    assert.equal(advice(code), `The action was refused. Reason: ${code.replaceAll('_', ' ')}. Check that before you choose the next step.`);
  }
  for (const none of [null, undefined, '']) assert.equal(advice(none), "The action was refused, but no reason is recorded. Review the case before you act, and don't assume the cause.");
});

test('a next check is due only for a hold that took effect', () => {
  const { recheckTiming } = take(['recheckTiming'], words);
  const at = (status: string, outcome: string | null, capability = 'bill.hold') => recheckTiming!({ status, request: { capability }, targets: outcome ? [{ outcome, after: {} }] : [] }, '16:00');
  assert.deepEqual([at('executed', 'held'), at('partial', 'held_from_readback', 'bill.batch_hold')], ['Next due 16:00', 'Next due 16:00']);
  for (const status of ['awaiting_decision', 'requested', 'dispatching']) assert.equal(at(status, null), 'Proposed for 16:00, only if the hold takes effect');
  for (const status of ['declined', 'refused', 'unknown', 'needs_investigation']) assert.equal(at(status, null), 'No check is scheduled', status);
  assert.deepEqual([at('executed', 'released', 'bill.release'), at('awaiting_decision', null, 'bill.release'), at('executed', null), recheckTiming!(undefined, '16:00')], Array(4).fill('No check is scheduled'));
});

test('a request says who asked, its exact scope, cost and undo, and marks what is missing', () => {
  const { requestFacts } = take(['requestFacts', 'memberName', 'afterRef', 'recheckTiming'], { ...words, state: { me: { principal_id: 'me' }, caseMembers: null } });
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
