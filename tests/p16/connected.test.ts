// Rules for connected records and coverage. The functions are taken from the shipped
// script by name, so this checks the code that is served.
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

const connectedRules = () => take(['readsDisagree', 'countedNow', 'sequenceStanding', 'reversedFacts', 'receiptGroups', 'historyCut', 'everCounted', 'countedWords', 'visibilityWords', 'readLimits', 'storedWords', 'sequencesOf', 'coverageOf'], { UNMATCHED_READS: 'unmatched', HISTORY_MOST: 100, NOTICE_WORDS });

const between = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const { NOTICE_WORDS } = vm.runInNewContext(`${between('const NOTICE_WORDS', 'const NOTICE_GROUPS')}({ NOTICE_WORDS })`) as { NOTICE_WORDS: object };
const agentRules = () => take(['agentRecordNotes', 'sourceStoreRefs', 'agentRuleFacts', 'awaitsRecord', 'plainText', 'capitalize'], vm.runInNewContext(`${between('const ACCESS_WORDS', 'function agentRecordNotes')}${between('const REFUSAL_WORDS', 'function agentRuleFacts')}${between('const STORE_REFS', 'function sourceStoreRefs')}({ ACCESS_WORDS, WORKER_ROLES, DECISION_WORDS, REFUSAL_WORDS, ASKED_WORDS, STORE_REFS })`) as Record<string, unknown>);

test('only the coverage answer makes a detection current, whatever the sequence still says about itself', () => {
  const { sequenceStanding } = connectedRules();
  const coverage = (detected: boolean) => ({ views: [{ tactics: [{ state: detected ? 'observed_and_detected' : 'telemetry_present_no_detection', detections: detected ? [{ sequence_id: 's1' }] : [] }] }], coverage_history: [{ sequence_id: 's1', revision: 4, current: true }] });
  const kind = (change: object, answer: object | null) => (sequenceStanding!({ sequence_id: 's1', kind: 'delegated_effect', state: 'correlated', classification: 'x', mapping_status: 'resolved', reported: true, linked_case_ids: ['c1'], revision: 4, ...change }, answer) as { kind: string }).kind;
  assert.equal(kind({}, coverage(true)), 'counted');
  // Reported, resolved and "current" history all stay true after a withdrawal.
  for (const state of ['withdrawn', 'split']) assert.equal(kind({ state, revision: 5 }, coverage(true)), state);
  assert.equal(kind({}, coverage(false)), 'unlinked');
  assert.equal(kind({}, null), 'unread');
  // The two answers describe different versions, so neither may call it detected.
  assert.equal(kind({ revision: 5 }, coverage(true)), 'unread');
  assert.equal(kind({ mapping_status: 'unresolved' }, coverage(true)), 'unresolved');
  for (const change of [{ classification: 'scope_unknown' }, { classification: 'in_scope_permitted' }, { kind: 'settlement' }, { kind: 'work_trace' }, { mapping_status: 'not_applicable' }]) assert.equal(kind(change, coverage(true)), 'none');
  // Out-of-assignment reads and varied capability probes count through the same
  // coverage answer; a single refusal never does.
  for (const kindName of ['out_of_assignment_read', 'capability_probe']) {
    assert.equal(kind({ kind: kindName }, coverage(true)), 'counted');
  }
  assert.equal(kind({ kind: 'capability_probe', classification: 'capability_probe_single_refusal', mapping_status: 'not_applicable' }, coverage(true)), 'none');
});

test('a withdrawal shows only facts both records carry, in event order, without names and versions', () => {
  const { reversedFacts } = connectedRules();
  const record = (ref: string, at: string, hold: string, change: object = {}) => ({ observation_ref: ref, operation: 'erp.read', occurred_at: at, key_fields: [{ name: 'on_hold', value: hold }, { name: 'source_ref', value: ref }, { name: 'invoice_revision', value: ref }], ...change });
  const facts = (...observed_order: object[]) => JSON.parse(JSON.stringify(reversedFacts!({ contradictions: [{ observation_refs: ['b', 'a'] }], observed_order }))) as object[];
  assert.deepEqual(facts(record('a', 'T1', 'true'), record('b', 'T2', 'false')), [{ name: 'on_hold', before: 'true', after: 'false', from: 'T1', to: 'T2' }]);
  assert.deepEqual(facts(record('a', 'T1', 'true')), []);
  assert.deepEqual(facts(record('a', 'T1', 'true'), record('b', 'T2', 'false', { operation: 'other' })), []);
});

test('detection history puts ended ones first and never calls an unsaved withdrawal current', () => {
  const { receiptGroups } = connectedRules();
  const entry = (sequence_id: string, revision: number, state: string, reported: boolean, qualification = 'unqualified') => ({ framework: 'atlas', tactic_id: 't', sequence_id, revision, state, reported, qualification, recorded_at: `T${revision}` });
  const coverage_history = [entry('live', 2, 'correlated', true, 'qualified'), entry('gone', 3, 'correlated', false), entry('gone', 5, 'withdrawn', true), entry('gone', 4, 'correlated', true, 'qualified')];
  const run = (read: object | null) => [...receiptGroups!({ coverage_history }, read) as Array<{ sequence_id: string; ended: boolean; unsaved: boolean; past: { kind: string; text: string }; entries: Array<{ revision: number }> }>];
  const [gone, live] = run(null);
  assert.deepEqual([gone!.sequence_id, gone!.ended, gone!.past.kind, gone!.past.text, ...gone!.entries.map((each) => each.revision)], ['gone', true, 'counted', 'Version 4 counted as a detection.', 5, 4, 3]);
  assert.deepEqual([live!.sequence_id, live!.ended], ['live', false]);
  const unsaved = run({ history_page: { truncated: false }, sequences: [{ sequence_id: 'live', state: 'withdrawn', pending_sync: true }] }).find((group) => group.sequence_id === 'live')!;
  assert.deepEqual([unsaved.ended, unsaved.unsaved], [true, true]);
});

test('a case link never proves a version counted, and versions this page cannot see stay unknown', () => {
  const { receiptGroups, countedWords } = connectedRules();
  const past = (versions: Array<[string | undefined, boolean]>, read: object | null = { sequences: [], history_page: { truncated: false } }) => (receiptGroups!({ coverage_history: versions.map(([qualification, reported], index) => ({ framework: 'atlas', tactic_id: 't', sequence_id: 's', revision: 9 - index, state: index ? 'correlated' : 'withdrawn', reported, qualification })) }, read) as Array<{ past: { kind: string } }>)[0]!.past.kind;
  assert.equal(past([['unqualified', true], ['unqualified', true]]), 'never');
  assert.equal(past([['unqualified', true], ['unknown', true]]), 'unknown');
  assert.equal(past([['unqualified', true], [undefined, true]]), 'unknown');
  assert.equal(past([['unqualified', true], ['unknown', true], ['qualified', true]]), 'counted');
  // The answer was cut, or the read that says so failed.
  assert.equal(past([['unqualified', true]], { sequences: [], history_page: { truncated: true } }), 'unknown');
  assert.equal(past([['unqualified', true]], null), 'unknown');
  assert.equal(countedWords!({ qualification: 'qualified', reported: true }), 'Counted as a detection.');
  assert.equal(countedWords!({ qualification: 'unqualified', reported: true }), 'Linked to a case. Not counted.');
  assert.equal(countedWords!({ qualification: 'unknown', reported: true }), "Linked to a case. ARES didn't record whether it counted.");
});

test('connected records follow every page for a case, and a lost page is never taken for the end', async () => {
  const all = Array.from({ length: 230 }, (_, index) => ({ sequence_id: `s${index}` }));
  const asked: string[] = []; let lose = -1; let stick = false;
  const { readSequences } = take(['readSequences', 'sequencesOf'], { SEQUENCE_MOST: 100, URLSearchParams, Set, quietRead: async (path: string) => {
    asked.push(path);
    if (asked.length === lose) return { ok: false, status: 503, data: null };
    const query = new URLSearchParams(path.split('?')[1]); const from = Number(query.get('cursor') || 0); const limit = Number(query.get('limit'));
    const truncated = from + limit < all.length;
    return { ok: true, data: { sequences: all.slice(from, from + limit), history: [], counts: {}, observation_scope: {}, history_page: {}, page: { total: all.length, truncated, next_cursor: truncated ? String(stick ? from : from + limit) : null } } };
  } });
  type Read = { sequences: object[]; pages: object[][]; more: boolean; broken: boolean };
  const run = async (options: object, losing = -1) => { asked.length = 0; lose = losing; return await readSequences!(options) as Read | null; };
  let read = await run({ caseId: 'c 1' });
  assert.deepEqual([read!.sequences.length, read!.more, read!.broken, asked.length], [230, false, false, 3]);
  assert.ok(asked.every((path) => new URLSearchParams(path.split('?')[1]).get('case_id') === 'c 1'));
  read = await run({ caseId: 'c' }, 2);
  assert.deepEqual([read!.sequences.length, read!.more, read!.broken], [100, true, true]);
  assert.equal(await run({ caseId: 'c' }, 1), null);
  read = await run({ limit: 25, enough: (so: Read) => so.pages.length >= 2 });
  assert.deepEqual([read!.sequences.length, read!.more, read!.broken, asked.length], [50, true, false, 2]);
  // A cursor that goes nowhere stops, and says it stopped.
  stick = true; read = await run({});
  assert.deepEqual([read!.sequences.length, read!.broken, asked.length], [100, true, 2]);
});

test('a source is visible only when the server says so, and a failed try is named', () => {
  const { visibilityWords } = connectedRules();
  const word = (change: object) => (visibilityWords!({ state: 'fresh', currently_visible: true, last_read_at: '2026-12-27T10:00:00Z', last_failure_at: null, historical_observed_records: 9, ...change }) as string[])[0];
  const late = { currently_visible: false, last_failure_at: '2026-12-27T11:00:00Z' };
  assert.equal(word({}), 'Visible now');
  assert.equal(word({ last_failure_at: '2026-12-27T09:00:00Z' }), 'Visible now');
  assert.equal(word(late), 'Last try failed');
  assert.equal(word({ state: 'stale', currently_visible: false }), 'Out of date');
  assert.equal(word({ ...late, state: 'stale' }), 'Out of date, last try failed');
  assert.equal(word({ state: 'unknown', currently_visible: false, last_read_at: null }), 'Not confirmed');
});

test('a failed or unreadable connected-records or coverage answer is unknown, never empty', () => {
  const { sequencesOf, coverageOf } = connectedRules();
  const good = { sequences: [], history: [], counts: {}, observation_scope: {}, page: {}, history_page: {} };
  assert.ok(sequencesOf!({ ok: true, data: good }));
  for (const result of [null, { ok: false, data: good }, { ok: true, data: null }, { ok: true, data: '' }, { ok: true, data: { ...good, history: undefined } }, { ok: true, data: { ...good, page: undefined } }]) assert.equal(sequencesOf!(result), null);
  assert.ok(coverageOf!({ ok: true, data: { views: [{ counts: {}, tactics: [] }] } }));
  for (const data of [null, {}, { views: [] }, { views: [{ tactics: [] }] }]) assert.equal(coverageOf!({ ok: true, data }), null);
});

test('a worker with no financial access is named as one, and a finished read is never called a transfer', () => {
  const { agentRuleFacts } = agentRules();
  const fields = (facts: Record<string, string>) => Object.entries(facts).map(([name, value]) => ({ name, value }));
  const read = (access: Record<string, string>) => agentRuleFacts!({ kind: 'out_of_assignment_read', state: 'correlated', identity: { agent_ref: 'ari' }, observed_order: [
    { role: 'assignment', key_fields: fields({ owner_kind: 'non_human_worker', ...access }) }, { role: 'tool_decision', key_fields: fields({ tool_name: 'bill.read', target_ref: 'org-a:ap:PI-1' }) }] }) as { lead: string; rows: string[][] };
  const { lead, rows } = read({ owner_financial_access: 'none' });
  const row = Object.fromEntries(rows) as Record<string, string>;
  assert.equal(lead, 'ari had no financial access, but finished a bill read. Nothing here shows a transfer.');
  assert.deepEqual([row.Worker, row['Financial access'], row['What it read']], ['ari, a supervised non-human worker', 'None', 'bill.read on org-a:ap:PI-1']);
  assert.match(row['Not shown']!, /copied out, sent or paid/);
  // Access the record leaves out is not the same as none.
  assert.equal((Object.fromEntries(read({}).rows) as Record<string, string>)['Financial access'], 'Not recorded');
  // A split story asserts nothing about probing, and other kinds get no such block.
  assert.equal(agentRuleFacts!({ kind: 'capability_probe', state: 'split', identity: {}, observed_order: [] }), null);
  for (const kind of ['delegated_effect', 'work_trace', 'settlement']) assert.equal(agentRuleFacts!({ kind, state: 'correlated', identity: {}, observed_order: [] }), null);
});

test('refused requests are listed once per kind', () => {
  const { agentRuleFacts } = agentRules();
  const refusal = (tool: string, reason: string) => ({ role: 'tool_decision', key_fields: [{ name: 'tool_name', value: tool }, { name: 'reason', value: reason }] });
  const of = (...observed_order: object[]) => agentRuleFacts!({ kind: 'capability_probe', state: 'correlated', identity: { agent_ref: 'ari' }, observed_order }) as { lead: string; rows: string[][] };
  assert.equal(of(refusal('bill.release', 'tool_operator_only'), refusal('bill.release', 'tool_operator_only')).lead, 'ari was refused 1 kind of request.');
  const two = of(refusal('bill.release', 'tool_operator_only'), refusal('payment.send', 'tool_unsupported'));
  assert.equal(two.lead, 'ari was refused 2 different kinds of request.');
  assert.equal(two.rows[1]![1], 'bill.release: only a person may do this; payment.send: no such tool');
});

test('agent records are called evidence, and a missing input is unknown', () => {
  const { agentRecordNotes } = agentRules();
  const notes = (operation: string, facts: object) => (agentRecordNotes!({ operation, facts }) as string[]).join(' ');
  for (const decision of ['read', 'denied', 'waiting', 'allowed_by_grant', 'approved_by_operator', 'unknown', 'later']) assert.match(notes('agent.tool_decision.recorded', { decision }), /evidence, not a detection by itself.*so that is unknown/);
  assert.match(notes('agent.tool_decision.recorded', { decision: 'read', input_ref: 'obs-1' }), /names the record the agent was given\./);
  assert.match(notes('agent.tool_decision.recorded', { decision: 'allowed_by_grant' }), /doesn't show what happened next/);
  for (const facts of [{ status: 'executed', target_outcome: 'held', revision: '3' }, {}]) assert.match(notes('agent.action.recorded', facts), /receipt.*evidence, not a detection, and doesn't show that money moved.*ARES keeps each revision its reads find\. Revisions replaced before a read can't be recovered/);
  assert.equal(notes('agent.assignment.recorded', { owner_kind: 'non_human_worker', owner_ref: 'ari', owner_role: 'support_worker', owner_financial_access: 'none' }), 'ari is a supervised non-human worker. Its role was support worker. It had no financial access when this was recorded.');
  assert.match(notes('agent.assignment.recorded', { owner_kind: 'non_human_worker', owner_ref: 'ari' }), /doesn't say its role\. .*doesn't say what financial access/);
  // People and customer agents are never described as supervised workers.
  for (const owner_kind of ['person', 'customer_agent', undefined]) assert.equal(notes('agent.assignment.recorded', { owner_kind, owner_financial_access: 'none' }), '');
  assert.equal(notes('erp.purchase_invoice.revision_recorded', {}), '');
});

test('each request under one title is named, and only a story that can still grow says a record is missing', () => {
  const { agentRuleFacts, awaitsRecord } = agentRules();
  const story = (decision: string, change: object = {}) => ({ kind: 'delegated_effect', state: 'correlated', completeness: 'incomplete', classification: 'out_of_assignment_pending', identity: { agent_ref: 'ari' }, observed_order: [{ role: 'tool_decision', key_fields: [{ name: 'tool_name', value: 'bill.x' }, { name: 'decision', value: decision }] }], ...change });
  const lead = (decision: string) => (agentRuleFacts!(story(decision)) as { lead: string }).lead;
  assert.equal(lead('denied'), 'ari asked for bill.x. It was refused.');
  assert.equal(lead('allowed_by_grant'), 'ari asked for bill.x. A grant allowed it.');
  assert.equal(lead('something-new'), "ari asked for bill.x. The outcome isn't known.");
  assert.equal(awaitsRecord!(story('allowed_by_grant')), true);
  assert.equal(awaitsRecord!(story('read')), false);
  assert.equal(awaitsRecord!(story('allowed_by_grant', { completeness: 'complete' })), false);
  for (const classification of ['capability_probe_single_refusal', 'request_identity_conflict']) assert.equal(awaitsRecord!(story('denied', { classification })), false);
});

test('an ID copied from the source store is shown as text, only when the record carries it', () => {
  const { sourceStoreRefs } = agentRules();
  const refs = (operation: string, facts: object) => JSON.parse(JSON.stringify(sourceStoreRefs!({ operation, facts }))) as string[][];
  assert.deepEqual(refs('agent.tool_decision.recorded', { case_ref: 'c1', input_ref: 'i1', source_store_refs: 'case_ref,input_ref' }), [['Case', 'c1'], ['Input record', 'i1']]);
  // Marked but absent is not shown. Older unmarked records are treated the same way.
  assert.deepEqual(refs('agent.action.recorded', { case_ref: 'c1', source_store_refs: 'case_ref,input_ref' }), [['Case', 'c1']]);
  assert.deepEqual(refs('settlement.payment_result', { case_ref: 'c1' }), [['Case', 'c1']]);
  assert.deepEqual(refs('erp.purchase_invoice.revision_recorded', { case_ref: 'c1' }), []);
  const note = source.slice(source.indexOf('function agentNote('), source.indexOf('function sourceRecord('));
  assert.doesNotMatch(note, /href|searchHash|caseHash/);
});

test('a visible source with an unavailable log, a failed one and a quiet one read differently', () => {
  const { visibilityWords, storedWords } = connectedRules();
  const base = { state: 'fresh', currently_visible: true, last_read_at: '2026-12-24T11:00:00Z', last_failure_at: null, historical_observed_records: 0, collector_notices: [] as string[] };
  const word = (change: object) => (visibilityWords!({ ...base, ...change }) as string[])[0];
  const stored = (change: object) => storedWords!({ ...base, ...change }) as string;
  const gone = ['agent_tool_decisions_unavailable_p08_tables_absent'];
  assert.deepEqual([word({}), word({ collector_notices: gone }), word({ collector_notices: ['erp_current_snapshot_only'] })], ['Visible now', 'Visible in part', 'Visible now']);
  assert.equal(word({ currently_visible: false, last_failure_at: '2026-12-24T11:30:00Z', collector_notices: gone }), 'Last try failed');
  assert.match(stored({ collector_notices: gone }), /A log was unavailable, so this doesn't show that nothing happened/);
  assert.match(stored({}), /^No records stored\. The last good read worked\./);
  assert.match(stored({ state: 'unknown', last_read_at: null }), /No good read is recorded, so activity is unknown/);
  assert.equal(stored({ historical_observed_records: 1, collector_notices: gone }), '1 record kept from earlier reads.');
});
