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
  const build = (findings: object[], checks: object[]) => take(['clip', 'findingsLine', 'recordedLine', 'isSimulated', 'preparedFacts'], {
    ...words, FACT_SIZES, CUT_LINE, currentFindings: () => findings, recordedChecks: () => checks, recordedOwner: (entry: { next_check_owner_label: string }) => entry.next_check_owner_label,
    waitingRequests: () => [], actionLabel: () => '', readWords: () => 'Not on hold',
    briefOf: () => ({ recorded: long('fact'), never: 'Never.', question: 'Was it intended?', stake: 'Stake.', wait: 'Waiting cost.', checked: ['ARES: two checks.', `Zoltra, T0: ${long('said')}`], unknown: ['Why it changed.', 'Any payment.'], recommend: 'Ask Finance.', amounts: { textContent: 'Amounts warning.' }, latest: { read: {}, by: 'ARES', at: 'T2', caseId: 'case-other-1' }, protection: { kind: 'lapsed' } }),
  }).preparedFacts as unknown as (item: object, all: object[], size?: object) => { text: string };
  const item = { case_id: 'case-main-1', finding_id: 'top', owner_display_name: 'Case Owner', scope: { native_invoice_id: 'PI-1', org_id: 'org' }, evidence_refs: ['e1', 'e2', 'e3', 'e4'] };
  const from = (record?: object) => [{ case_id: 'case-main-1', observation: { ref: 'obs', record } }];
  const all = from({});
  const busy = build([finding('new', 'low'), finding('mid', 'low'), finding('top', 'critical')], [check(1, long('bank')), check(2, long('letter'))]);
  let last = Infinity;
  for (const size of FACT_SIZES) {
    const { text } = busy(item, all, size);
    for (const need of ['Question: Was it intended?', 'Recorded: fact', 'At risk: Stake. Waiting cost.', 'Not known: Why it changed. Any payment.', 'Case owner: Case Owner.', 'Next step: Ask Finance.', 'critical: Subject top.', 'Not sure: Unsure top.', '1 more is in the case timeline',
      'ARES: two checks.', 'Amounts warning.', 'Owner Owner1, due D1', 'Owner Owner2, due D2', 'case case-mai', 'case case-oth', 'record obs', 'on the case.', CUT_LINE]) assert.ok(text.includes(need), `${JSON.stringify(size)} lost ${need}\n${text}`);
    assert.ok(text.length <= last); last = text.length;
  }
  assert.ok(!build([], [])(item, all, FACT_SIZES[0]).text.includes('more is in'));
  // The receiver is told when a case is only a test, or when ARES can't tell.
  for (const size of FACT_SIZES) {
    const first = (record?: object) => busy(item, from(record), size).text.split('\n')[0]!;
    assert.equal(first({}), 'PI-1, org');
    assert.match(first({ record_kind: 'simulated_episode_source' }), /^PI-1, org\. Simulated case .* not real work\.$/);
    assert.match(first(), /couldn't tell if this case is simulated/);
  }
  const quiet = build([], [])(item, all, FACT_SIZES[FACT_SIZES.length - 1]).text;
  assert.ok(quiet.includes('None recorded: findings by people, decision waiting, next ARES check, checks already handed over.') && quiet.includes('Case owner: Case Owner.') && quiet.includes('Sources: '), quiet);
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
  const start = source.indexOf('const SOURCE_WORDS = {');
  const { SOURCE_WORDS } = vm.runInNewContext(`${source.slice(start, source.indexOf(';\n', start) + 1)}({ SOURCE_WORDS })`) as { SOURCE_WORDS: object };
  const say = (status: object, newest?: string | null) => take(['sourceFreshness'], { ...words, SOURCE_WORDS, state: { status } }).sourceFreshness!('erp', newest) as string;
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
