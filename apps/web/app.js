'use strict';

const $ = (selector) => document.querySelector(selector);
const main = $('#main');
// The page has one source for its whole life: the offline fixture, or the API in the isolated
// browser test. A failed API read never falls back to the fixture.
const manual = createManualClient();
const store = manual ? null : createFixtureStore();
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const REASON_MAX = 400;
const TITLE = 'Invoice dispute at Copperline';

const words = manual ? {
  source: 'Lab data',
  strip: 'Synthetic records from the Copperline lab.',
  noDisposition: 'No disposition yet.',
  allResolved: 'No open cases.',
  latest: 'Latest disposition',
  added: 'Receipt details',
  opened: 'Opened from one evidence record.',
  receipt: 'The invoice itself was not changed.',
  missing: "We couldn't find a record for this link.",
  invoiceHint: 'This case is about',
} : {
  source: 'Demo data',
  strip: 'No live sources connected.',
  noDisposition: 'No disposition yet.',
  allResolved: 'No open cases.',
  latest: 'Latest disposition',
  added: 'Receipt details',
  opened: 'Opened from one evidence record.',
  receipt: 'Demo case. Reloading the page resets it.',
  missing: "We couldn't find a record for this link.",
  invoiceHint: 'This case is about',
};

// Set once the source has been read. In the browser test these are the IDs the API returned.
let who = manual ? null : { principal_id: FIXTURE.principalId };
let caseId = manual ? null : FIXTURE.caseId;
let observation;
let record;
let subject;

// Records added to the case later, by ref. Stored records never change. A missing one shows by its ID.
const addedRecords = new Map();

function setObservation(value) {
  observation = value;
  ({ record } = value);
  ({ subject } = record);
}
if (!manual) setObservation(store.readObservation());

const links = {
  shift: '#/shift',
  queue: (view = 'open', selected) => `#/queue?view=${view}${selected ? `&selected=${selected}` : ''}`,
  investigation: (tab = 'summary') => `#/cases/${caseId}?tab=${tab}`,
  get evidence() { return `#/cases/${caseId}?tab=evidence&observation=${observation.ref}`; },
  get entity() { return `#/entities/${subject.org_id}/${subject.source}/${subject.native_invoice_id}`; },
  search: (query) => query ? `#/search?${new URLSearchParams(query)}` : '#/search',
};

// ---------- Draft and unfinished decision: kept per author and case, in this tab only ----------

let draftKey = null;
let outstandingKey = null;
let draft = '';
let draftSurvivesReload = true;
let openedRevision = manual ? null : 0;
// The analyst's choice in the disposition form. Only the analyst sets it, on this screen. A reload, a new
// case or a demo reset starts blank, even when a reason draft is kept; the draft stays readable instead.
let choice = null;
// The disposition last chosen with the kept draft. Shown beside the draft, never selected from it.
let draftChoice = null;
// Set when the analyst chose to leave the case open. It records nothing and lives only on this screen.
let keptOpen = null;
const chosen = () => choice;
// The four dispositions the API accepts. A value this page doesn't know is shown as stored.
const DISPOSITIONS = {
  confirmed_incident: ['Confirmed incident', 'Something harmful or unauthorized happened.'],
  benign: ['Benign', 'The activity was legitimate.'],
  routine_dispute: ['Routine dispute', 'An ordinary billing dispute.'],
  inconclusive: ['Inconclusive', "The evidence can't settle it, and you don't expect more."],
};
const isDisposition = (value) => Object.hasOwn(DISPOSITIONS, value ?? '');
const dispositionName = (value) => isDisposition(value) ? DISPOSITIONS[value][0] : `Not recognized (${esc(value)})`;
const dispositionOf = (item) => dispositionName(item.change.input.disposition);
// What the dispute record does not contain. These come from the record's shape, not from a guess.
const GAPS = ['Why the dispute was raised', 'Whether a payment or approval changed'];
// A decision that was sent and not yet read back: { input, phase, attempts, refused, checkedAt, snapshot }.
// `phase` is sending, unknown or committed. `input` never changes, so a retry is the same request.
let outstanding = null;
let outstandingSurvivesReload = true;

function loadSaved() {
  const key = `ares-draft:${who.principal_id}:${caseId}`;
  // A later read of the same case must not replace what is already on screen.
  if (key === draftKey) return;
  draftKey = key;
  outstandingKey = `ares-outstanding:${who.principal_id}:${caseId}`;
  draft = '';
  draftChoice = null;
  choice = null;
  keptOpen = null;
  outstanding = null;
  openedRevision = manual ? null : 0;
  draftSurvivesReload = true;
  try {
    const saved = sessionStorage.getItem(draftKey);
    // The demo keeps its reason as plain text, so a draft from an earlier version of this page still opens.
    const { text, revision, disposition } = manual ? parseSaved(saved) ?? {}
      : { text: saved, disposition: sessionStorage.getItem(`${draftKey}:disposition`) };
    if (typeof text === 'string') draft = text;
    if (draft && isDisposition(disposition)) draftChoice = disposition;
    if (manual) {
      if (Number.isInteger(revision)) openedRevision = revision;
      outstanding = restoreOutstanding(parseSaved(sessionStorage.getItem(outstandingKey)));
    }
  } catch { draftSurvivesReload = false; }
}

function parseSaved(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// A reload cuts off a request in flight, so its result is unknown until the case is read.
function restoreOutstanding(saved) {
  if (!manual.isDecision(saved?.input)) return null;
  const committed = saved.phase === 'committed' && manual.isCase(saved.snapshot) && saved.snapshot.case_id === caseId;
  return {
    input: Object.freeze(saved.input), phase: committed ? 'committed' : 'unknown', snapshot: committed ? saved.snapshot : null,
    attempts: Number.isInteger(saved.attempts) ? saved.attempts : 1, refused: false, checkedAt: null,
  };
}

function setDraft(value) {
  draft = value;
  draftChoice = !value ? null : isDisposition(choice) ? choice : draftChoice;
  try {
    if (value) sessionStorage.setItem(draftKey, manual ? JSON.stringify({ text: value, revision: openedRevision, disposition: draftChoice }) : value);
    else sessionStorage.removeItem(draftKey);
    if (!manual && draftChoice) sessionStorage.setItem(`${draftKey}:disposition`, draftChoice);
    else if (!manual) sessionStorage.removeItem(`${draftKey}:disposition`);
    draftSurvivesReload = true;
  } catch { draftSurvivesReload = false; }
}

function setOutstanding(value) {
  outstanding = value;
  try {
    if (value) sessionStorage.setItem(outstandingKey, JSON.stringify(value));
    else sessionStorage.removeItem(outstandingKey);
    outstandingSurvivesReload = true;
  } catch { outstandingSurvivesReload = false; }
}

const draftStatus = () => !draft ? '' : draftSurvivesReload ? 'Draft kept in this tab' : 'Draft kept until you reload';

// ---------- What the analyst last read. The store can move ahead of it. ----------

let view;
let readAt;
let inspectorOpen = false;
let demoOpen = false;
let demoNote = '';
let lastSearch = null;

function readCase() {
  view = store.readCase();
  readAt = new Date().toISOString();
  if (view.case.status === 'open') openedRevision = view.case.revision;
}
if (!manual) {
  loadSaved();
  readCase();
}

const isOpen = () => view.case.status === 'open';
const decision = () => view.changes.find((item) => item.change.input.kind === 'resolve');
// A 200 or 409 reply carries the current case but not its history.
const historyBehind = () => view.changes.at(-1).revision !== view.case.revision;
const isMine = () => isOpen() && view.case.owner === who.principal_id;
const mayDecide = () => !manual || (who.role !== 'viewer' && view.case.owner === who.principal_id);

// ---------- Formatting ----------

const esc = (value) => String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const mono = (value) => `<span class="mono">${esc(value)}</span>`;
const stamp = (iso) => `<time class="mono" datetime="${esc(iso)}">${esc(iso.slice(0, 10))} ${esc(iso.slice(11, 19))} UTC</time>`;
const clockTime = (iso) => `<time class="mono" datetime="${esc(iso)}">${esc(iso.slice(11, 19))} UTC</time>`;
const chip = (label, kind = '') => `<span class="chip ${kind}">${esc(label)}</span>`;
const simulated = manual ? '' : chip('Simulated', 'chip-sim');
const simulatedLine = simulated && `<p>${simulated}</p>`;
const statusChip = () => chip(isOpen() ? 'Open' : 'Resolved', isOpen() ? 'chip-open' : '');
const amountOf = ({ facts: { amount_minor: minor, currency } }) => `${(minor / 100).toFixed(2)} ${currency}`;
const missing = '<span class="missing">Not in the evidence</span>';
const actorOf = ({ actor, actor_kind: kind }) => actor === null ? missing
  : `${mono(actor)}${{ human: ', a person', service: ', a service' }[kind] ?? ''}`;
const notReadBack = 'The case is resolved. Refresh to load its disposition.';
const facts = (rows) => `<dl class="facts">${rows.map(([name, value]) =>
  `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')}</dl>`;

function age() {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(view.changes[0].recorded_at)) / 60000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}

// ---------- Routes and returns ----------

// Each history entry remembers its focused control and scroll, so Return and the browser's
// Back button both land where the analyst left.
// The browser keeps each entry's run and position across a reload. This tab's storage keeps the trail.
const trailKey = 'ares-trail';
let run = null;
let trail = [];
let at = -1;
let clickedKey = null;
let returningFrom = null;
let clickedTarget = null;
// A place to restore once a read brings it back: { key, scroll, holder }.
let wanted = null;
// This page restores scroll itself. The browser's own restore could land after ours.
history.scrollRestoration = 'manual';

function parse(hash) {
  const [path, query = ''] = hash.replace(/^#/, '').split('?');
  const [screen = 'shift', ...rest] = path.split('/').filter(Boolean);
  return { screen, rest, params: new URLSearchParams(query) };
}

// History, trail and screen change together in one synchronous step, so the next key press
// can never act on a half-finished route.
function go(hash, { replace = false, focus = null } = {}) {
  if (location.hash === hash) {
    refresh(focus);
    return;
  }
  remember();
  const n = replace ? at : at + 1;
  history[replace ? 'replaceState' : 'pushState']({ run, n }, '', hash);
  enter(n);
  render();
  settle(focus);
}

// Going back is the one move the browser finishes later. A repeated press must not skip an entry.
function goBack() {
  if (returningFrom === at) return;
  returningFrom = at;
  history.back();
}

function enter(n) {
  if (n !== at) trail.length = n;
  at = n;
  trail[at] = { hash: location.hash, listedIn: trail[at]?.listedIn };
  clickedKey = null;
  returningFrom = null;
  wanted = null;
  saveTrail();
}

// `listedIn` is left out because a reload starts from a fresh read of the case it describes.
function saveTrail() {
  try {
    // Remove first, so a failed write can't leave an older trail behind.
    sessionStorage.removeItem(trailKey);
    sessionStorage.setItem(trailKey, JSON.stringify({ run, trail },
      (key, value) => key === 'listedIn' ? undefined : value));
  } catch { /* Without storage, an origin from before a reload is unknown and the control says Go to queue. */ }
}

// Picks up an entry stamped before this page loaded. Its position is always right. What came
// before it is used only if the saved trail belongs to the same run and agrees on this entry.
function resume(known) {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(trailKey)); } catch { /* Treated as unknown. */ }
  run = known.run;
  at = known.n;
  trail = saved?.run === run && saved.trail[at]?.hash === location.hash ? saved.trail : [];
  trail[at] ??= { hash: location.hash };
}

function settle(key) {
  if (!key) {
    main.scrollTop = 0;
    window.scrollTo(0, 0);
  }
  focusOn(key);
  // The control may belong to a screen that is still loading.
  if (key && phase !== 'ready') wanted = { key, scroll: null, holder: document.activeElement };
}

function remember() {
  if (!trail[at]) return;
  trail[at].focus = clickedKey ?? document.activeElement?.closest('[data-key]')?.dataset.key ?? null;
  trail[at].scroll = [main.scrollTop, window.scrollY];
}

// Moves the browser makes: Back, Forward, or an edited address.
function onBrowserMove() {
  const known = history.state;
  // `hashchange` follows `popstate` for the same move, so the second event has nothing to do.
  if (known?.run === run && known.n === at) return;
  remember();
  // Every entry this page has shown is stamped, so an unstamped one is a newly entered address.
  if (!known?.run) {
    // Entering the current address again replaces its entry instead of adding one.
    const n = location.hash === trail[at].hash ? at : at + 1;
    history.replaceState({ run, n }, '');
    enter(n);
    render();
    settle(null);
    return;
  }
  if (known.run === run) {
    at = known.n;
    trail[at] ??= { hash: location.hash };
  } else {
    resume(known);
  }
  clickedKey = null;
  returningFrom = null;
  saveTrail();
  const { focus, scroll } = trail[at];
  render();
  focusOn(focus);
  main.scrollTop = scroll?.[0] ?? 0;
  window.scrollTo(0, scroll?.[1] ?? 0);
  const holder = document.activeElement;
  wanted = focus && holder?.dataset.key !== focus ? { key: focus, scroll, holder } : null;
}

function start() {
  const known = history.state;
  if (known?.run) {
    resume(known);
    saveTrail();
  } else {
    run = `${Date.now()}-${Math.random()}`;
    history.replaceState({ run, n: 0 }, '');
    enter(0);
  }
  render();
}

const shown = (element) => element.getClientRects().length > 0;
const findKey = (key) => key ? [...document.querySelectorAll(`[data-key="${CSS.escape(key)}"]`)].find(shown) : null;

function focusOn(key) {
  const byKey = findKey(key);
  const target = byKey ?? [...main.querySelectorAll('[data-start]')].find(shown) ?? main;
  target.focus({ preventScroll: !byKey });
}

function refresh(key) {
  const scroll = main.scrollTop;
  render();
  main.scrollTop = scroll;
  if (key) focusOn(key);
}

// Redraws after a reply, at a moment the analyst didn't choose. Focus, caret, scroll and anything
// typed into Search stay put. If the focused control is gone, focus goes to `fallback` or the heading.
function repaint(fallback = null) {
  const active = document.activeElement;
  const inPage = main.contains(active) || $('#strip').contains(active);
  const restore = wanted && active === wanted.holder ? wanted : null;
  const key = active?.closest('[data-key]')?.dataset.key ?? null;
  const caret = active?.matches('input, textarea') ? [active.selectionStart, active.selectionEnd] : null;
  const typed = [...main.querySelectorAll('#search-form input')].map((field) => [field.id, field.value]);
  const scroll = [main.scrollTop, window.scrollY];
  render();
  for (const [id, value] of typed) {
    const field = document.getElementById(id);
    if (field) field.value = value;
  }
  let place = scroll;
  if (restore && findKey(restore.key)) {
    findKey(restore.key).focus({ preventScroll: true });
    place = restore.scroll ?? scroll;
    wanted = null;
  } else if (inPage) {
    const target = active === main ? main
      : findKey(key) ?? (key && findKey(fallback)) ?? [...main.querySelectorAll('[data-start]')].find(shown) ?? main;
    target.focus({ preventScroll: true });
    if (caret && target.dataset.key === key && target.matches('input, textarea')) target.setSelectionRange(...caret);
    if (restore) restore.holder = document.activeElement;
  }
  main.scrollTop = place[0];
  window.scrollTo(0, place[1]);
}

function returnControl() {
  const origin = trail[at - 1];
  if (!origin) return `<a class="return" href="${links.queue()}" data-key="return">Go to queue</a>`;
  const { screen, rest, params } = parse(origin.hash);
  const tab = params.get('tab');
  const place = screen === 'cases' ? (['evidence', 'timeline', 'response', 'findings'].includes(tab) ? tab : 'investigation')
    : screen === 'search' ? (params.has('native_invoice_id') ? 'results' : 'search')
      : screen === 'entities' ? 'entity' : screen === 'queue' ? 'queue' : screen === 'authority' ? (rest[0] === 'grants' ? 'grant' : 'authority')
        : screen === 'handoffs' ? (rest[0] ? 'handoff' : 'handoffs') : screen === 'context' ? 'saved context'
          : screen === 'conversation' ? 'messages'
        : screen === 'coverage' ? (rest.length === 3 ? 'technique' : rest.length === 2 ? 'tactic' : 'coverage') : 'shift';
  return `<button type="button" class="return" data-action="return" data-key="return">
    <span aria-hidden="true">←</span> Back to ${place}</button>`;
}

// ---------- API reads and the one write (browser test only) ----------

let phase = manual ? 'loading' : 'ready'; // loading, ready or failed
let failure = null;    // The last read failed: { kind, what, at }
let conflict = false;  // A decision was refused because the case had moved on, and it hasn't been read since
let refusal = '';      // Why the API refused a decision outright
let reading = false;
let readStop = null;
let sendStop = null;
let search = null;

const capital = (text) => text[0].toUpperCase() + text.slice(1);

function problem({ kind, what }) {
  return {
    denied: `You don't have access to ${what}.`,
    missing: `Couldn't find ${what}.`,
    older: 'The server returned an older revision of this case.',
  }[kind] ?? `The server didn't return a valid response for ${what}.`;
}

// Reads the case, and its evidence unless only the case could have changed. A newer read replaces
// an older one. Resolves to true only if this read is the one now on screen.
async function load({ evidence = true } = {}) {
  readStop?.abort();
  const { signal } = readStop = new AbortController();
  const before = phase === 'ready' ? view.case.revision : null;
  reading = true;
  if (phase === 'failed') phase = 'loading';
  repaint('outcome');

  const result = await fetchWorkspace(signal, evidence);
  if (signal.aborted) return false;
  reading = false;
  if (result.ok) {
    if (result.observation) setObservation(result.observation);
    const news = adoptCase(result.read);
    phase = 'ready';
    // A live refresh reads the response state and the open thread too. Neither moves a draft.
    if (response) readResponse(true);
    if (chat.read) readChat();
    repaint('outcome');
    announce(news || (before === null ? `Case loaded at revision ${view.case.revision}.`
      : before === view.case.revision ? `No changes. The case is at revision ${before}.`
        : `The case is now at revision ${view.case.revision}.`));
    return true;
  }
  failure = { ...result, at: new Date().toISOString() };
  // Without access, what was read earlier comes off the screen too.
  if (phase !== 'ready' || result.kind === 'denied' || result.kind === 'missing') {
    phase = 'failed';
    search?.stop.abort();
    search = null;
  }
  repaint('outcome');
  announce(`${problem(result)} ${phase === 'ready' ? 'Showing the last loaded data.' : ''}`);
  return false;
}

async function fetchWorkspace(signal, evidence) {
  const first = phase !== 'ready';
  if (first) {
    const handle = await manual.bootstrap(signal);
    if (!handle.ok) return { ...handle, what: 'the case' };
    const profile = await manual.profile(signal);
    if (!profile.ok) return { ...profile, what: 'your profile' };
    if (signal.aborted) return { ok: false };
    who = profile.value;
    caseId = handle.value.case_id;
    loadSaved();
  }
  const read = await manual.readCase(caseId, signal);
  if (!read.ok) return { ...read, what: 'this case' };
  // The case still loads if one of these can't be read.
  await Promise.all(read.value.case.evidence_refs.slice(1).filter((ref) => !addedRecords.has(ref)).map(async (ref) => {
    const extra = await manual.readRecord(ref, signal);
    if (extra.ok) addedRecords.set(ref, extra.value);
  }));
  const known = Math.max(view?.case.case_id === caseId ? view.case.revision : 0, outstanding?.snapshot?.revision ?? 0);
  if (read.value.case.revision < known) return { ok: false, kind: 'older', what: 'this case' };
  if (!first && !evidence) return { ok: true, read: read.value };
  const { evidence_refs: [ref], scope } = read.value.case;
  const seen = await manual.readObservation(ref, scope, signal);
  if (!seen.ok) return { ...seen, what: 'the linked evidence' };
  return { ok: true, read: read.value, observation: seen.value };
}

function adoptCase(read) {
  view = read;
  readAt = new Date().toISOString();
  if (isOpen()) openedRevision = view.case.revision;
  failure = null;
  conflict = false;
  refusal = '';
  return outstanding ? reconcile() : '';
}

// The audit history decides what happened to a decision whose reply was lost.
function reconcile() {
  const { input, phase: sent } = outstanding;
  const entry = view.changes.find((item) => item.principal_id === who.principal_id
    && item.change.input.request_id === input.request_id);
  if (entry && Object.keys(input).every((key) => entry.change.input[key] === input[key])) {
    if (draft.trim() === input.reason) setDraft('');
    setOutstanding(null);
    return `Your decision is recorded at revision ${entry.revision}.`;
  }
  if (sent === 'committed') return 'Your decision was saved, but the timeline does not show it yet.';
  if (isOpen() && view.case.revision === input.expected_revision) {
    outstanding.checkedAt = readAt;
    return 'The case is still open and your decision is not in its timeline. The result is unconfirmed.';
  }
  // The case has moved past the revision this request needs, so it can no longer be recorded.
  keepDraft(input);
  setOutstanding(null);
  return `The case is now at revision ${view.case.revision}. Your decision was not recorded.`;
}

function keepDraft(input) {
  if (draft.trim() && draft.trim() !== input.reason) return;
  draftChoice = input.disposition;
  setDraft(input.reason);
}

// Called only from the Record disposition and Send the same request again buttons.
async function send() {
  readStop?.abort();
  reading = false;
  const sent = outstanding;
  Object.assign(sent, { phase: 'sending', attempts: sent.attempts + 1, refused: false, checkedAt: null });
  // Saved before it goes out, so a reload knows about it.
  setOutstanding(sent);
  refusal = '';
  failure = null;
  sendStop = new AbortController();
  refresh('outcome');

  const reply = await manual.decide(caseId, sent.input, sendStop.signal);
  if (reply.kind === 'recorded') {
    Object.assign(sent, { phase: 'committed', snapshot: reply.snapshot });
    setOutstanding(sent);
    if (draft.trim() === sent.input.reason) setDraft('');
    view = { ...view, case: reply.snapshot };
    await load({ evidence: false });
    return;
  }
  let message;
  if (reply.kind === 'stale') {
    keepDraft(sent.input);
    setOutstanding(null);
    conflict = true;
    view = { ...view, case: reply.current };
    message = 'This case changed before you saved. Your draft was not recorded.';
  } else if (reply.kind === 'reused' || (reply.kind === 'refused' && (sent.attempts === 1 || reply.status === 422))) {
    keepDraft(sent.input);
    setOutstanding(null);
    refusal = reply.kind === 'reused' ? 'This conflicts with an earlier decision. Refresh the case before you decide.'
      : reply.status === 403 ? "You don't have permission to record a disposition on this case."
        : reply.status === 404 ? 'This case could not be found.' : 'The request was invalid.';
    message = `Not recorded. ${refusal}`;
  } else {
    // A refused retry says nothing about the attempt before it.
    Object.assign(sent, { phase: 'unknown', refused: reply.kind === 'refused' });
    setOutstanding(sent);
    message = 'No response from the server. Your decision is unconfirmed.';
  }
  repaint('outcome');
  announce(message);
}

// One search is kept, so returning to its results doesn't send it again.
function searchFor(query) {
  const key = links.search(query);
  if (search?.key !== key) runSearch(key, query);
  return search;
}

async function runSearch(key, query) {
  search?.stop.abort();
  const mine = search = { key, state: 'loading', items: [], stop: new AbortController() };
  const result = await manual.findEvidence(query, mine.stop.signal);
  if (search !== mine) return;
  Object.assign(mine, result.ok ? { state: 'done', ...result.value } : { state: 'failed', kind: result.kind },
    { at: new Date().toISOString() });
  if (phase !== 'ready' || parse(location.hash).screen !== 'search') return;
  repaint('results');
  announce(!result.ok ? problem({ kind: result.kind, what: 'this search' })
    : mine.items.length ? `${mine.items.length} evidence ${mine.items.length === 1 ? 'record' : 'records'} found.` : 'No evidence matches.');
}

// Shown on Shift and in the queue, so an unfinished decision is visible away from its case.
function unfinished() {
  const text = conflict ? 'This case changed before you saved. Your draft was not recorded.'
    : outstanding ? { sending: 'Sending your decision.', unknown: 'A decision you sent is unconfirmed.',
      committed: 'Your decision is recorded. The timeline has not refreshed yet.' }[outstanding.phase] : '';
  return text && `<p class="alert">${text}</p>`;
}

// ---------- Screens ----------

// Stands in for every screen until the API has returned the case.
function waitingScreen() {
  const failed = phase === 'failed';
  const title = !failed ? 'Loading the case' : failure.kind === 'denied' ? 'Access denied'
    : failure.kind === 'missing' ? 'Not found' : `Couldn't load ${failure.what}`;
  const left = outstanding?.phase === 'committed' ? '<p>Your decision was saved, but the case could not be reloaded.</p>'
    : outstanding ? '<p>A decision you sent is unconfirmed. You can check it once the case loads.</p>'
      : draft ? '<p>Your draft is kept.</p>' : '';
  return {
    name: title, crumbs: [title],
    html: `<div class="page"><h1 tabindex="-1" data-start>${title}</h1>
      <p class="lead">${failed ? problem(failure) : 'This should only take a moment.'}</p>
      ${failed ? left : ''}
      ${failed ? '<div class="actions"><button type="button" class="primary" data-action="read" data-key="retry-read">Try again</button></div>' : ''}</div>`,
  };
}

// What Shift's Needs you and the Queue list are based on: the last successful read, and whether checking
// again failed. A denied or missing read never gets here; it takes the case off screen instead.
function readState(key) {
  const last = clockTime(readAt);
  if (reading) return `<p class="read-state quiet" data-key="${key}">Refreshing. Showing data from ${last}.</p>`;
  if (failure) return `<p class="read-state alert" data-key="${key}">Refresh failed at ${clockTime(failure.at)}. ${problem(failure)}
    Showing data from ${last}.</p>`;
  return `<p class="read-state quiet" data-key="${key}">Updated ${last}</p>`;
}

function shiftScreen() {
  const done = decision();
  const brief = isOpen()
    ? `One invoice dispute is open. ${record.actor === null ? 'An unnamed actor' : mono(record.actor)} recorded it against ${mono(subject.native_invoice_id)} for ${mono(amountOf(record))}. ${words.noDisposition}`
    : words.allResolved;
  return {
    name: 'Shift', crumbs: ['Shift'],
    html: `<div class="page columns columns-shift">
      <div>
        <h1 tabindex="-1" data-start>Shift</h1>
        <p class="lead">${brief}</p>
        ${unfinished()}
        <section class="block" aria-labelledby="needs">
          <h2 id="needs">Needs you</h2>
          ${readState('shift-read')}
          ${isOpen() ? `<article class="decision">
            <div class="decision-head"><h3>${TITLE}</h3>${statusChip()}</div>
            <p class="question">Decide whether the evidence is enough to resolve it.</p>
            <p class="quiet">The case stays open until you record a disposition.</p>
            <div class="actions">
              <a class="button primary" href="${links.investigation()}" data-key="open-case">Open case</a>
              <a class="text-link" href="${links.evidence}" data-key="shift-evidence">Read the evidence</a>
            </div>
          </article>` : `<p class="empty" data-key="shift-empty">${failure
    ? `Nothing needed your attention at ${clockTime(readAt)}. This may be out of date.`
    : 'Nothing needs your attention.'}</p>`}
        </section>
      </div>
      <aside aria-label="Shift context">
        ${shiftHandoff()}
        <section class="side">
          <h2>Data source</h2>
          <p>${chip(words.source)}</p>
          ${facts([['Updated', clockTime(readAt)], ['Organization', mono(subject.org_id)], ['Evidence records', mono(view.case.evidence_refs.length)]])}
        </section>
        <section class="side">
          <h2>${words.latest}</h2>
          ${done ? `${simulatedLine}
            ${facts([['Disposition', dispositionOf(done)], ['Recorded', clockTime(done.recorded_at)], ['Revision', mono(done.revision)]])}
            <p><a class="text-link" href="${links.investigation()}" data-key="open-case">Open case</a></p>`
      : `<p class="quiet">${!isOpen() ? notReadBack : 'None yet.'}</p>
            ${isOpen() ? '' : `<p><a class="text-link" href="${links.investigation()}" data-key="open-case">Open case</a></p>`}`}
        </section>
      </aside>
    </div>`,
  };
}

const queueViews = { open: 'All open', mine: 'Mine', unassigned: 'Unassigned', resolved: 'Resolved' };

function queueScreen({ params }) {
  const current = Object.hasOwn(queueViews, params.get('view')) ? params.get('view') : 'open';
  const matches = { open: isOpen(), mine: isMine(), unassigned: false, resolved: !isOpen() }[current];
  // A case that closes while this view is in use stays put until the filter changes.
  const kept = !matches && trail[at].listedIn === current;
  const listed = matches || kept;
  if (listed) trail[at].listedIn = current;
  const selected = listed && params.get('selected') === caseId;
  const item = view.case;
  const done = decision();

  const row = `<li><a class="row" href="${links.queue(current, item.case_id)}" data-replace
      data-key="row-${item.case_id}" aria-current="true">
    <span class="c-sev"><span class="k">Severity </span>Not set</span>
    <span class="c-subject"><strong>Invoice dispute</strong><span class="mono">${esc(subject.native_invoice_id)} · ${esc(subject.org_id)}</span></span>
    <span class="c-owner"><span class="k">Owner </span>${mono(item.owner)}</span>
    <span class="c-status"><span class="sr">Status </span>${statusChip()}</span>
    <span class="c-age"><span class="k">Age </span><span class="mono" data-age>${age()}</span></span>
  </a></li>`;

  const preview = `<button type="button" class="return narrow-only" data-action="close-preview" data-key="close-preview">
      <span aria-hidden="true">←</span> Back to queue</button>
    <div class="narrow-block">${readState('queue-read')}</div>
    <div class="title-line"><h2 class="case-title" tabindex="-1" data-start>${TITLE}</h2>${statusChip()}</div>
    ${facts([
    ['Case', mono(item.case_id)], ['Organization', mono(subject.org_id)], ['Invoice ID', mono(subject.native_invoice_id)],
    ['Severity', 'Not set'], ['Owner', mono(item.owner)], ['Revision', mono(item.revision)],
  ])}
    <section class="block"><h3>Disposition</h3>
      ${done ? `<p>${dispositionOf(done)} ${simulated}</p><p class="quiet breakable">${esc(done.change.input.reason)}</p>`
    : `<p class="quiet">${!isOpen() ? notReadBack : 'None yet.'}</p>`}${unfinished()}</section>
    <section class="block"><h3>Linked evidence</h3>${evidenceLink('preview-evidence')}</section>
    <div class="actions"><a class="button primary" href="${links.investigation()}" data-key="open-case">Open investigation</a></div>`;

  return {
    name: 'Queue', crumbs: ['Queue'],
    html: `<div class="split" data-detail="${selected ? 'open' : 'closed'}">
      <section class="list-pane" aria-labelledby="queue-title">
        <div class="tools">
          <h1 id="queue-title" tabindex="-1" data-start>Queue</h1>
          <nav class="filters" aria-label="Queue filters">${Object.entries(queueViews).map(([id, label]) =>
    `<a href="${links.queue(id)}" data-replace data-key="filter-${id}" ${id === current ? 'aria-current="true"' : ''}>${label}</a>`).join('')}</nav>
        </div>
        ${readState('queue-read')}
        ${listed ? `<div class="row row-head" aria-hidden="true"><span>Severity</span><span>Subject</span><span>Owner</span><span>Status</span><span>Age</span></div>
          <ul class="rows" data-arrows>${row}</ul>
          ${kept ? `<p class="list-note">This case ${isOpen() ? 'was reopened by the demo reset' : 'was resolved'} since you opened this view. It leaves the list when you change filters.</p>` : ''}`
    : `<div class="empty-pane"><p data-key="queue-empty">${failure
      ? `No cases matched at ${clockTime(readAt)}. This may be out of date.`
      : 'No cases match this filter.'}</p>
            ${current === 'open' ? '' : `<a class="button" href="${links.queue()}" data-replace data-key="clear-filters">Clear filters</a>`}</div>`}
      </section>
      <section class="detail-pane" aria-label="Case preview">${listed ? preview : '<p class="quiet">No case selected.</p>'}</section>
    </div>`,
  };
}

function evidenceLink(key, item = observation) {
  const body = `<span><strong>Invoice dispute recorded</strong><span class="mono">${esc(item.record.native_id)} · ${esc(amountOf(item.record))}</span></span>
    ${stamp(item.record.occurred_at)}`;
  // Only the case's own evidence has a page here.
  return item.ref === observation.ref ? `<a class="evidence-link" href="${links.evidence}" data-key="${key}">
    ${body}</a>` : `<div class="evidence-link">${body}</div>`;
}

const tabs = { summary: 'Summary', timeline: 'Timeline', evidence: 'Evidence', entities: 'Entities', response: 'Response', findings: 'Findings' };

function caseScreen({ rest, params }) {
  if (rest.length !== 1 || rest[0] !== caseId) return missingScreen();
  const tab = Object.hasOwn(tabs, params.get('tab')) ? params.get('tab') : 'summary';
  const wanted = params.get('observation');
  const body = tab === 'timeline' ? timelinePanel()
    : tab === 'evidence' ? evidencePanel(!wanted || wanted === observation.ref)
      : tab === 'entities' ? entitiesPanel() : tab === 'response' ? responsePanel()
        : tab === 'findings' ? findingsPanel(params) : summaryPanel();
  const takeover = takeoverOf();
  // On Response, the aside is the 440px decision sheet whenever an action is chosen or waiting.
  const aside = tab === 'response' ? decisionSheet(params) : dispositionPanel();
  const sheet = aside.includes('class="sheet"');
  return {
    name: `${tabs[tab]}, ${TITLE}`,
    crumbs: ['Investigation', caseId],
    html: `<div class="page">
      ${returnControl()}
      <header class="case-head">
        <div>
          <h1 class="case-title" tabindex="-1" ${tab === 'summary' ? 'data-start' : ''}>${TITLE}</h1>
          <p class="id-line">${mono(view.case.case_id)}</p>
        </div>
        <div class="chips">${statusChip()}${chip(`Revision ${view.case.revision}`, 'chip-mono')}${takeover
    ? `<span class="chip chip-pause" data-key="takeover-chip">Taken over by ${esc(takeover.principal_id)}</span>` : ''}</div>
        <button type="button" class="jump" data-action="jump" data-key="jump">${sheet ? 'Go to decision' : 'Go to disposition'}</button>
      </header>
      <nav class="tabs" aria-label="Investigation sections">${Object.entries(tabs).map(([id, label]) =>
    `<a href="${links.investigation(id)}" data-replace data-key="tab-${id}" ${id === tab ? 'aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
      <div class="columns ${sheet ? 'columns-sheet' : 'columns-case'}">
        <div>${body}</div>
        <aside aria-label="${sheet ? 'Decision' : 'Ownership and disposition'}">${aside}</aside>
      </div>
    </div>`,
  };
}

function summaryPanel() {
  const cite = (id) => `<a class="cite" href="${links.evidence}" data-key="cite-${id}"
    aria-label="Evidence for ${id}: ${esc(record.native_id)}">${esc(record.native_id)}</a>`;
  const claim = (label, value, id) => `<div><dt>${label}</dt><dd><span>${value}</span>${id ? cite(id) : ''}</dd></div>`;
  return `<section class="state-line">
      <h2>Current state</h2>
      <p>${isOpen() ? `Open. ${mono(view.case.owner)} owns this case.` : `Resolved at revision ${mono(view.case.revision)}${decision() ? `. Disposition: ${dispositionOf(decision())}.` : `. ${notReadBack}`}`}</p>
    </section>
    <section class="block"><h2>What the source recorded</h2>
      <p class="quiet">From billing record ${mono(record.native_id)}.</p>
      <dl class="ledger">
        ${claim('Who', actorOf(record), 'who')}
        ${claim('What', `Recorded a dispute on <a class="text-link mono" href="${links.entity}" data-key="summary-entity">${esc(subject.native_invoice_id)}</a> for ${mono(amountOf(record))}`, 'what')}
        ${claim('When', stamp(record.occurred_at), 'when')}
        ${claim('Where', `${mono(subject.source)} at ${mono(subject.org_id)}`, 'where')}
      </dl>
    </section>
    <section class="block"><h2>Still unknown</h2>
      <ul class="gaps">${GAPS.map((gap) => `<li>${gap}</li>`).join('')}</ul>
    </section>
    <section class="block"><h2>Contrary evidence</h2><p>No contrary evidence is linked.</p></section>
    <section class="block finding"><h2>Analyst's finding</h2>${findingSummary()}</section>
    ${isOpen() ? '<section class="block"><h2>Next step</h2><p>Decide whether the evidence is enough to resolve this case. If it isn\'t, leave it open.</p></section>' : ''}`;
}

// The analyst's conclusion, kept apart from what the source recorded.
function findingSummary() {
  const done = decision();
  if (done) return `<p><strong>${dispositionOf(done)}</strong>. Resolved by ${mono(done.principal_id)} at revision ${mono(done.revision)}. ${simulated}</p>
    <p class="quiet">Their reason, in their words:</p><blockquote>${esc(done.change.input.reason)}</blockquote>`;
  if (!isOpen()) return `<p class="quiet">${notReadBack}</p>`;
  if (keptOpen?.revision === view.case.revision) return `<p>None recorded. You chose to leave the case open at ${clockTime(keptOpen.at)}.</p>`;
  return '<p>None recorded.</p>';
}

// An opening has no kind. Anything this page doesn't know is never called an opening.
function changeTitle(input) {
  if (!Object.hasOwn(input, 'kind')) return 'Case opened';
  return { resolve: 'Case resolved', takeover: 'Case taken over', attach: 'Evidence attached' }[input.kind] ?? 'Case changed';
}

// The exact record that was added, and the note left with it.
function attachedRecord({ evidence_ref: ref, note }) {
  const item = addedRecords.get(ref);
  return `${item ? `<p>Record ${mono(item.native_id)} · invoice ${mono(item.subject.native_invoice_id)} · ${mono(item.subject.org_id)} · ${mono(item.subject.source)}</p>
      <p class="quiet">${esc(item.operation)}, ${stamp(item.occurred_at)}</p>` : ''}
    <p class="quiet">Evidence ID <span class="mono breakable">${esc(ref)}</span></p>
    ${note ? `<blockquote>${esc(note)}</blockquote>` : ''}`;
}

const attachments = () => view.changes.filter((item) => item.change.input.kind === 'attach');

// Case changes and the source event, newest first by when each happened. A tie keeps the case's own
// order, and a case change at the same instant as the source event is shown above it.
function timelinePanel() {
  const second = (iso) => iso.slice(0, 19);
  const received = observation.received_at;
  const changes = view.changes.map(({ revision, principal_id: by, change: { input }, recorded_at: when }) => ({
    at: when, rank: revision + 1, html: `<li data-at="${esc(when)}">
        <div class="timeline-mark mono">r${revision}</div>
        <div>
          <p class="timeline-title"><strong>${changeTitle(input)}</strong>${simulated}</p>
          <p class="quiet">${mono(by)} · ${stamp(when)}</p>
          ${input.kind === 'resolve' ? `<p>Disposition: ${dispositionName(input.disposition)}</p><blockquote>${esc(input.reason)}</blockquote>`
    : input.kind === 'takeover' ? `<p>Taken over by ${mono(by)}</p><blockquote>${esc(input.reason)}</blockquote>`
      : input.kind === 'attach' ? attachedRecord(input)
        : Object.hasOwn(input, 'kind') ? '' : `<p>${words.opened}</p>
          <p class="quiet">Record ${mono(record.native_id)}</p>`}
          ${manual ? `<p class="quiet">Request ${mono(input.request_id)}</p>` : ''}
        </div></li>`,
  }));
  const source = { at: record.occurred_at, rank: 0, html: `<li data-at="${esc(record.occurred_at)}" data-key="timeline-source">
        <div class="timeline-mark mono">src</div><div>
        <p class="timeline-title"><strong>Invoice dispute recorded</strong></p>
        <p class="quiet">${record.actor === null ? missing : mono(record.actor)} · ${stamp(record.occurred_at)}</p>
        ${second(received) === second(record.occurred_at) ? ''
    : `<p class="quiet" data-key="timeline-received">Received ${stamp(received)}.</p>`}
        <p><a class="text-link" href="${links.evidence}" data-key="timeline-evidence">Read the evidence</a></p>
      </div></li>` };
  const entries = [...changes, source].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.rank - a.rank);
  return `<section><h2 tabindex="-1" data-start data-key="timeline">Timeline</h2>
    <p class="quiet">Newest first. Times are UTC.</p>
    ${historyBehind() ? `<p class="alert">This timeline stops at revision ${mono(view.changes.at(-1).revision)}. The case is now at revision ${mono(view.case.revision)}.</p>` : ''}
    <ol class="timeline">
      ${entries.map((entry) => entry.html).join('')}
    </ol></section>`;
}

// Only relationships the loaded case itself proves: the record in its evidence_refs, and the invoice
// its scope names. Nothing is inferred from names, amounts or other cases.
function entitiesPanel() {
  const linked = view.case.evidence_refs.includes(observation.ref);
  const scope = view.case.scope;
  const scoped = Object.keys(subject).every((key) => scope?.[key] === subject[key]);
  const row = (key, href, title, detail, why) => `<li><a class="evidence-link" href="${href}" data-key="${key}">
      <span><strong>${title}</strong><span class="mono">${detail}</span></span><span class="quiet">${why}</span></a></li>`;
  return `<section><h2 tabindex="-1" data-start data-key="entities">Entities</h2>
    <p class="quiet">Records and invoices linked to this case.</p>
    <ul class="entity-links">
      ${linked ? row('entities-evidence', links.evidence, 'Source record',
    `${esc(record.native_id)} · ${esc(subject.source)} revision ${esc(record.source_revision)}`, 'Listed as this case\'s evidence') : ''}
      ${scoped ? row('entities-invoice', links.entity, `Invoice ${esc(subject.native_invoice_id)}`,
    `${esc(subject.org_id)} · ${esc(subject.source)}`, 'Named in this case\'s scope') : ''}
    </ul>
    ${linked || scoped ? '' : '<p>No linked records or invoices.</p>'}
    <section class="block"><h3>Not linked</h3>
      ${facts([['Payment or approval', missing]])}</section>
  </section>`;
}

function evidencePanel(found) {
  if (!found) return `<h2 tabindex="-1" data-start>Evidence</h2>
    <p>Couldn't load this record. The case is unchanged.</p>
    <a class="button" href="${links.evidence}" data-replace data-key="linked-evidence">Show linked evidence</a>`;
  const added = attachments();
  return `<section>
    <div class="title-line"><h2 tabindex="-1" data-start>Invoice dispute recorded</h2>${chip(words.source)}</div>
    ${facts([
    ['Invoice ID', `<a class="text-link mono" href="${links.entity}" data-key="evidence-entity">${esc(subject.native_invoice_id)}</a>`],
    ['Organization', mono(subject.org_id)],
    ['Amount', mono(amountOf(record))],
    ['Recorded by', actorOf(record)],
    ['Occurred', stamp(record.occurred_at)],
    ['Source', mono(subject.source)],
    ['Source record', `${mono(record.native_id)}, source revision ${mono(record.source_revision)}`],
    ['Operation', mono(record.operation)],
    ['Result', mono(record.result)],
  ])}
    <section class="block"><h3>${words.added}</h3>
      ${facts([['Evidence ID', mono(observation.ref)], ['Received', stamp(observation.received_at)]])}</section>
    <section class="block" data-key="evidence-gaps"><h3>Still unknown</h3>
      <ul class="gaps">${GAPS.map((gap) => `<li>${gap}</li>`).join('')}</ul>
      <p class="quiet">Analyst findings are on the Summary tab.</p></section>
    <section class="block">
      <div class="title-line">
        <button type="button" data-action="inspect" data-key="inspect" aria-expanded="${inspectorOpen}" aria-controls="original">${inspectorOpen ? 'Hide' : 'Show'} original record</button>
        <span class="quiet">Read only</span>
      </div>
      <pre id="original" tabindex="0" role="region" aria-label="Original record" ${inspectorOpen ? '' : 'hidden'}>${esc(JSON.stringify(record, null, 2))}</pre>
    </section>
    ${added.length ? `<section class="block" data-key="evidence-added"><h3>Added to this case later</h3>
      <p class="quiet">The case was opened from the record above. These were added after that.</p>
      ${added.map((item) => `<div class="added-record">${attachedRecord(item.change.input)}
        <p class="quiet">Added by ${mono(item.principal_id)} · ${stamp(item.recorded_at)}</p></div>`).join('')}</section>` : ''}
  </section>`;
}

const savedDraft = (text, disposition = draftChoice) => `${disposition ? `<p data-key="draft-choice">You chose: <strong>${dispositionName(disposition)}</strong></p>` : ''}<label for="saved-draft">Your draft</label>
      <textarea id="saved-draft" data-key="saved-draft" rows="4" readonly>${esc(text)}</textarea>
      <p class="quiet" id="copy-status" role="status"></p>`;
const copyButton = '<button type="button" data-action="copy" data-key="copy">Copy draft</button>';

// A decision that was sent and has not been read back.
function outstandingPanel() {
  const { input, phase: sent, refused, checkedAt, snapshot } = outstanding;
  const request = [['Request', mono(input.request_id)], ['Sent against', `Revision ${mono(input.expected_revision)}`],
    ['Disposition', dispositionName(input.disposition)]];
  const noStorage = outstandingSurvivesReload ? ''
    : "<p>This browser can't save the request. Keep this tab open until the result is confirmed.</p>";
  if (sent === 'sending') return `<div class="receipt">
      <h3 tabindex="-1" data-key="outcome">Sending your decision</h3>
      <p>Waiting for confirmation.</p>
      ${facts(request)}${noStorage}
      ${savedDraft(input.reason, null)}
      <p class="quiet">If you stop waiting, the request may still be recorded.</p>
      <div class="actions"><button type="button" data-action="stop" data-key="stop">Stop waiting</button></div></div>`;
  if (sent === 'committed') return `<div class="receipt">
      <h3 tabindex="-1" data-key="outcome">Disposition recorded. Case resolved at revision ${snapshot.revision}.</h3>
      <p>${reading ? 'Refreshing the timeline.' : failure ? `${problem(failure)} Your decision is saved.`
    : 'Your decision is saved, but the timeline does not show it yet.'}</p>
      ${facts([...request, ['Reason', `<span class="breakable">${esc(input.reason)}</span>`]])}
      <div class="actions"><button type="button" class="primary" data-action="check" data-key="check">Refresh timeline</button></div></div>`;
  const known = reading ? 'Checking the case.'
    : failure ? `${problem(failure)} The result is still unknown.`
      : checkedAt ? `At ${clockTime(checkedAt)} the case was still open and this request was not in its timeline. It may still arrive.`
        : refused ? 'The retry was refused. The first attempt may still have been recorded.'
          : 'The server did not respond. Your decision may or may not have been recorded.';
  return `<div class="conflict">
      <h3 tabindex="-1" data-key="outcome">This decision is unconfirmed</h3>
      <p>${known}</p>
      ${facts(request)}${noStorage}
      ${savedDraft(input.reason, null)}
      <div class="actions">
        <button type="button" class="primary" data-action="check" data-key="check">Check the case</button>
        <button type="button" data-action="retry" data-key="retry">Retry</button>
        ${copyButton}
      </div>
      <p class="quiet">Retrying won't record the decision twice.</p></div>`;
}

function dispositionPanel() {
  const done = decision();
  const blocked = conflict || (done && draft.trim());
  let body;
  if (outstanding) {
    body = outstandingPanel();
  } else if (blocked) {
    const explain = done && done.change.input.reason === draft.trim() && manual
      && (!draftChoice || draftChoice === done.change.input.disposition)
      ? 'This case is already resolved. The recorded disposition and reason are the same as your draft.'
      : `This case is ${isOpen() ? 'at a newer revision' : 'already resolved'}. Your draft was not recorded.`;
    body = `<div class="conflict">
      <h3 tabindex="-1" data-key="outcome">This case changed before you saved</h3>
      <p>${explain}</p>
      ${conflict && failure ? `<p>${problem(failure)}</p>` : ''}
      ${facts([
    ['You opened', openedRevision === null ? 'Not known' : `Revision ${mono(openedRevision)}`],
    ['Latest', `Revision ${mono(view.case.revision)}${done ? `, ${clockTime(done.recorded_at)}` : ''}`],
    ['What changed', done ? `Status: open to resolved<br>Disposition: ${dispositionOf(done)}`
      : isOpen() ? 'Not read yet' : 'Status: open to resolved<br>Disposition: not read yet'],
  ])}
      ${draft ? savedDraft(draft) : ''}
      <div class="actions">
        <button type="button" class="primary" data-action="review" data-key="review">Review latest revision</button>
        ${draft ? `${copyButton}
        <button type="button" data-action="discard" data-key="discard">Discard draft</button>` : ''}
      </div></div>`;
  } else if (done) {
    body = `<div class="receipt">
      ${simulatedLine}
      <h3 tabindex="-1" data-key="outcome">Disposition recorded. Case resolved at revision ${done.revision}.</h3>
      ${facts([
    ['Disposition', dispositionOf(done)], ['Reason', `<span class="breakable">${esc(done.change.input.reason)}</span>`],
    ['Recorded by', mono(done.principal_id)], ['Recorded', stamp(done.recorded_at)], ['Request', mono(done.change.input.request_id)],
  ])}
      <p class="quiet">${words.receipt}</p>
      </div>`;
  } else if (!mayDecide()) {
    body = `<p>${who.role === 'viewer' ? 'You can read this case. Recording a disposition takes the operator role.'
      : `Only ${mono(view.case.owner)} can record a disposition on this case.`}</p>${draft ? savedDraft(draft) : ''}`;
  } else {
    body = `${refusal ? `<div class="conflict refusal"><h3 tabindex="-1" data-key="outcome">Not recorded</h3><p>${refusal} Your draft is kept.</p></div>` : ''}
    ${keptOpen?.revision === view.case.revision ? `<div class="receipt">
      <h3 tabindex="-1" data-key="outcome">Left open. Nothing was recorded.</h3>
      ${facts([['Status', 'Open'], ['Owner', mono(view.case.owner)], ['Revision', mono(view.case.revision)]])}
      <p class="quiet">You can come back to it at any time.</p></div>` : ''}
    <form id="disposition-form" novalidate>
      <fieldset class="choices">
        <legend>Your finding</legend>
        ${[['open', 'Leave open', "The evidence isn't enough yet."],
    ...Object.entries(DISPOSITIONS).map(([value, [name, hint]]) => [value, `Resolve as ${name.toLowerCase()}`, hint])].map(([value, label, hint]) =>
    `<label class="choice"><input type="radio" name="choice" value="${value}" data-key="choice-${value}" ${chosen() === value ? 'checked' : ''}>
          <span><strong>${label}</strong><span class="quiet">${hint}</span></span></label>`).join('')}
      </fieldset>
      ${isDisposition(chosen()) ? resolveFields() : chosen() === 'open' ? `<div class="open-note">
        <p>The case stays open with ${mono(view.case.owner)}.</p>
        <p>Still unknown:</p>
        <ul class="gaps">${GAPS.map((gap) => `<li>${gap}</li>`).join('')}</ul>
        ${draft.trim() ? `<p class="quiet">Your reason draft is kept. ${draftStatus()}.</p>` : ''}
        <button type="submit" class="primary wide" data-key="keep-open">Keep open</button></div>`
    : draft.trim() ? `<div class="kept-draft" data-key="kept-draft">
        <p>Your reason draft is kept.${draftChoice ? ` You had chosen ${dispositionName(draftChoice)}.` : ''} Choose how to resolve the case to use it.</p>
        <blockquote>${esc(draft)}</blockquote></div>` : ''}
    </form>`;
  }
  return `<section class="side">
      ${facts([['Owner', mono(view.case.owner)], ['Revision', mono(view.case.revision)], ['Updated', clockTime(readAt)]])}
    </section>
    <section class="side"><h2 tabindex="-1" data-key="disposition">Disposition</h2>${body}</section>
    ${manual ? '' : demoPanel()}`;
}

function resolveFields() {
  return `<label for="reason">Reason</label>
      <p class="quiet" id="reason-help">Explain what in the evidence supports resolving it.</p>
      <textarea id="reason" data-key="reason" rows="5" maxlength="${REASON_MAX}" required
        aria-describedby="reason-help reason-error">${esc(draft)}</textarea>
      <p class="field-error" id="reason-error" role="alert"></p>
      <p class="draft-line quiet"><span id="draft-status">${draftStatus()}</span><span class="mono" id="reason-count">${draft.length}/${REASON_MAX}</span></p>
      <p>This closes the case. The invoice and its payment status stay the same.</p>
      <button type="submit" class="primary wide" data-key="record">Record disposition</button>
      <p class="sim-note">${simulated}<span>${manual ? 'Saved to the case history.' : 'Demo case. Reloading the page resets it.'}</span></p>`;
}

function demoPanel() {
  return `<details class="side demo" id="demo" ${demoOpen ? 'open' : ''}>
      <summary data-key="demo">Demo controls</summary>
      <p class="quiet">See how ARES handles two analysts working the same case. Write a reason, simulate the other change, then record your disposition.</p>
      ${demoNote ? `<p tabindex="-1" data-key="demo-note">${esc(demoNote)}</p>` : ''}
      <div class="actions">
        ${isOpen() ? '<button type="button" data-action="simulate" data-key="simulate">Simulate a change elsewhere</button>' : ''}
        <button type="button" data-action="reset" data-key="reset">Reset demo case</button>
      </div>
    </details>`;
}

const searchFields = [
  ['org_id', 'Organization', 'Enter an organization.'],
  ['source', 'Source', 'Enter a source.'],
  ['native_invoice_id', 'Invoice ID', 'Enter an invoice ID.'],
];

// The fixture answers at once; it is kept per query like an API search, so its read time stays true on return.
let fixtureSearch = null;

function searchResults(query) {
  let result;
  if (!manual) {
    const key = links.search(query);
    if (fixtureSearch?.key !== key) {
      fixtureSearch = { key, state: 'done', items: store.findEvidence(query).length ? [observation] : [], at: new Date().toISOString() };
    }
    result = fixtureSearch;
  }
  else if (!searchFields.every(([name]) => ID.test(query[name]))) result = { state: 'invalid' };
  else result = searchFor(query);
  const { state, items } = result;
  const again = '<p><button type="button" data-action="search-again" data-key="search-again">Search again</button></p>';
  if (state === 'invalid') return "<p>Check your search. Use letters, numbers, hyphens and underscores in each field.</p>";
  if (state === 'loading') return `<p class="quiet">Searching.</p>${again}`;
  const read = clockTime(result.at);
  if (state === 'failed') return `<p class="alert" data-key="results-read">Couldn't search at ${read}. ${problem({ kind: result.kind, what: 'this search' })}
    There may still be matching evidence.</p>${again}`;
  if (!items.length) return `<p data-key="results-read">No evidence matches this organization, source and invoice ID. Checked at ${read}.</p>`;
  const linked = Object.keys(subject).every((key) => subject[key] === query[key]);
  return `<p class="quiet" data-key="results-read">${items.length} evidence ${items.length === 1 ? 'record' : 'records'}${result.more ? '. Showing the first page' : ''}. Checked at ${read}.</p>${items.map((item, index) => evidenceLink(index ? `result-evidence-${index}` : 'result-evidence', item)).join('')}
          ${linked ? `<p><a class="text-link" href="${links.entity}" data-key="result-entity">Open ${esc(subject.native_invoice_id)}</a></p>` : ''}`;
}

function searchScreen({ params }) {
  const searched = searchFields.every(([name]) => params.get(name));
  const initial = { org_id: subject.org_id, source: subject.source, native_invoice_id: '' };
  const query = Object.fromEntries(searchFields.map(([name]) => [name, params.get(name) ?? initial[name]]));
  if (searched) lastSearch = query;
  return {
    name: 'Find evidence', crumbs: ['Search'],
    html: `<div class="page narrow-page">
      ${returnControl()}
      <h1 tabindex="-1" data-start>Find evidence</h1>
      <p class="quiet" id="search-help">All three fields must match exactly. ${words.invoiceHint} ${mono(subject.native_invoice_id)}.</p>
      <form id="search-form" class="search-form" role="search" novalidate>
        ${searchFields.map(([name, label]) => `<div>
          <label for="f-${name}">${label}</label>
          <input id="f-${name}" name="${name}" data-key="f-${name}" class="mono" value="${esc(query[name])}" maxlength="80"
            autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="search-help e-${name}">
          <p class="field-error" id="e-${name}"></p></div>`).join('')}
        <button type="submit" class="primary" data-key="search-submit">Find evidence</button>
      </form>
      ${searched ? `<section class="block"><h2 tabindex="-1" data-key="results">Results</h2>
        ${searchResults(query)}</section>` : ''}
    </div>`,
  };
}

function entityScreen({ rest }) {
  const path = [subject.org_id, subject.source, subject.native_invoice_id];
  if (rest.length !== path.length || rest.some((part, index) => part !== path[index])) return missingScreen();
  return {
    name: `${subject.native_invoice_id} at ${subject.org_id}`, crumbs: ['Entity', subject.native_invoice_id],
    html: `<div class="page narrow-page">
      ${returnControl()}
      <div class="title-line"><h1 tabindex="-1" data-start>${esc(subject.native_invoice_id)} at ${esc(subject.org_id)}</h1>${chip(words.source)}</div>
      ${facts([
    ['Type', 'Invoice'], ['Organization', mono(subject.org_id)], ['Source', mono(subject.source)],
    ['Disputed amount', mono(amountOf(record))], ['Payment status', missing],
  ])}
      <section class="block"><h2>Linked evidence</h2>${evidenceLink('entity-evidence')}</section>
      <section class="block"><h2>Linked cases</h2>
        <a class="evidence-link" href="${links.investigation()}" data-key="entity-case">
          <span><strong>${TITLE}</strong><span class="mono">${esc(view.case.case_id)}</span></span>${statusChip()}</a>
      </section></div>`,
  };
}

function missingScreen() {
  return {
    name: 'Not found', crumbs: ['Not found'],
    html: `<div class="page"><h1 tabindex="-1" data-start>Nothing at this address</h1>
      <p>${words.missing}</p>
      <div class="actions"><a class="button" href="${links.queue()}" data-key="missing-queue">Go to queue</a></div></div>`,
  };
}

// ---------- Bounded response (browser test only: the P08 routes in apps/api/manual.ts) ----------

// Agent requests inside a standing grant act without waiting. This screen never adds an approval step;
// it shows what happened and asks for a decision only on actions the API holds for one.
const CAPABILITY_WORDS = { 'bill.hold': 'Hold one invoice', 'bill.batch_hold': 'Hold several invoices', 'bill.release': 'Release a hold' };
const STATUS_WORDS = {
  requested: 'Requested', awaiting_decision: 'Waiting for a decision', dispatching: 'Sending to Finance now',
  unknown: 'Result unknown', executed: 'Done', refused: 'Refused', declined: 'Declined', partial: 'Partly done',
  needs_investigation: 'Needs investigation',
};
const OUTCOME_WORDS = {
  held: 'Held, confirmed in Finance', held_from_readback: 'Held, confirmed in Finance after a failed reply',
  released: 'Released, confirmed in Finance', released_from_readback: 'Released, confirmed in Finance after a failed reply',
  denied: 'Denied by Finance', rejected: 'Rejected by Finance', unknown: 'Unknown', ineligible: 'Not eligible',
  not_attempted: 'Not attempted',
};
// After a conflicting recheck the hold is no longer current, so its line reads as a past
// confirmation rather than a fresh "Held, confirmed by readback".
function outcomeWords(action, item) {
  const conflict = action.recheck.conflict;
  if (conflict && (item.outcome === 'held' || item.outcome === 'held_from_readback')) {
    const at = action.recheck.last_confirmed_at ?? action.protection?.checked_at ?? item.completed_at;
    return at ? `Held at ${stamp(at)}; a later check found a change`
      : 'Held earlier; a later check found a change';
  }
  return OUTCOME_WORDS[item.outcome];
}
const DECISION_WORDS = {
  read: 'Read only', allowed_by_grant: 'Allowed by a standing grant', approved_by_operator: 'Approved by an operator',
  waiting: 'Waiting for a decision', denied: 'Denied', unknown: 'Unknown',
};
const CONFLICT_WORDS = { released_by_finance: 'Finance released it', paid: 'It was paid', edited: 'It was edited in Finance' };
const CHANGED_FIELDS = ['on_hold', 'workflow_state', 'status', 'is_paid', 'outstanding_amount', 'grand_total', 'bill_no',
  'supplier', 'modified_by', 'modified_at'];
const ERP_NOTE = 'Demo invoices and payments.';
const RELEASE_TEXT = {
  expected_effect: (name) => `Return ${name} to its prior payable workflow state without moving money.`,
  impact: 'The supplier invoice becomes payable again. No payment is created.',
  undo: 'Finance may place its own hold under its own authorized identity.',
  no_reply: 'Silence never authorizes a release.',
};

let response = null;      // { state, kind, at, actions, grants, pauses, turns, containment, stop }
let responseNote = '';    // What the last write did, in words
let writing = null;       // The control whose write is on its way
const drafts = { sheet: '', sheetFor: null, choice: null, pause: '', release: '', revoke: {} };

const canWrite = () => manual && who?.role !== 'viewer';
const isOwner = () => manual && who?.role === 'owner';
const statusChipFor = (status) => chip(STATUS_WORDS[status], status === 'awaiting_decision' ? 'chip-open' : `status-${status}`);
const targetsOf = (action) => action.request.target_names.map(mono).join(', ');
const actionLink = (id, extra = '') => `${links.investigation('response')}&action=${encodeURIComponent(id)}${extra}`;

function readResponse(force = false) {
  if (response && !force) return response;
  response?.stop.abort();
  // A read again keeps the last picture on screen until the new one is complete, so open forms stay put.
  const last = response?.state === 'done' ? response : null;
  const mine = response = last ? { ...last, refreshing: true, stop: new AbortController() } : { state: 'loading', stop: new AbortController() };
  const { signal } = mine.stop;
  Promise.all([manual.actions(caseId, signal), manual.authority(signal), manual.pauses(signal), manual.caseTurns(caseId, signal),
    manual.caseState(caseId, signal), manual.findings(caseId, signal), manual.precedents(signal), manual.handoffs(signal),
    manual.drafts(caseId, signal)])
    .then(async (replies) => {
      if (response !== mine) return;
      const [actions, authority, pauses, turns, caseState, findings, precedents, handoffs, drafts] = replies;
      let failed = replies.find((item) => !item.ok);
      let checks = [];
      if (!failed) {
        // Recurrence: each operation on this case, with the identities that asked for it.
        const groups = new Map();
        for (const item of actions.value.actions.filter((one) => one.case_id === caseId)) {
          groups.set(item.request.capability, (groups.get(item.request.capability) ?? new Set()).add(item.requested.by));
        }
        const results = await Promise.all([...groups].map(([operation, ids]) =>
          manual.checkPrecedents({ case_id: caseId, operation, identities: [...ids].sort() }, signal)));
        if (response !== mine) return;
        if (results.some((item) => item.kind !== 'done')) failed = { kind: 'unavailable' };
        else checks = results.map((item) => item.value);
      }
      // One failed read shows none of it. A partial picture could hide a pause or a waiting decision.
      Object.assign(mine, failed ? { state: 'failed', kind: failed.kind } : {
        state: 'done', actions: actions.value.actions.filter((item) => item.case_id === caseId), allActions: actions.value.actions,
        grants: authority.value.grants, pauses: pauses.value, turns: turns.value.turns, containment: turns.value.containment,
        caseState: caseState.value, findings: findings.value.findings, precedents: precedents.value.precedents,
        handoffs: handoffs.value.handoffs, checks,
      }, { at: new Date().toISOString(), refreshing: false });
      if (!failed) adoptDrafts(drafts.value.drafts);
      if (showsResponse()) repaint('response-read');
      paintChat();
    });
  return mine;
}

function responseReadLine(read) {
  const again = '<button type="button" data-action="response-again" data-key="response-again">Refresh</button>';
  if (read.state === 'loading') return `<p class="quiet read-state" data-key="response-read" tabindex="-1">Loading actions, pauses and grants.</p>`;
  if (read.state === 'failed') return `<p class="alert read-state" data-key="response-read" tabindex="-1">Couldn't load actions, pauses
    and grants at ${clockTime(read.at)}. ${problem({ kind: read.kind, what: 'the response status' })}</p>
    <div class="actions">${again}</div>`;
  return `<div class="coverage-read"><p class="quiet" data-key="response-read" tabindex="-1">${read.refreshing ? 'Refreshing. Showing data from'
    : 'Updated'} ${clockTime(read.at)}.</p>${again}</div>`;
}

function offlineResponse() {
  return `<section><h2 tabindex="-1" data-start data-key="response">Response</h2>
    <p class="lead">Response actions aren't available in the demo case.</p></section>`;
}

// Four states that must never look alike: a pause here, a pause everywhere, a defender that is down
// or out of touch, and a live action waiting for someone.
function stateBlock(read) {
  const { pauses, actions, caseState: state } = read;
  const casePause = pauses.cases.find((item) => item.case_id === caseId);
  const waiting = actions.filter((item) => item.status === 'awaiting_decision');
  const pauseLine = (pause) => `Paused by ${mono(pause.paused_by)} at ${stamp(pause.paused_at)}. ${esc(pause.reason)}`;
  const checked = state.defender_checked_at;
  const latest = { connection: state.defender_connection };
  const defender = {
    connected: `Connected at the last check, ${checked ? stamp(checked) : 'time not recorded'}.`,
    disconnected: `Down. The last check${checked ? ` at ${stamp(checked)}` : ''} couldn't reach it.`,
    unknown: 'No status received yet.',
    manual: 'No defender is connected. Cases are worked manually.' }[state.defender_connection];
  const rows = [
    ['state-case', 'This case', casePause ? chip('Paused here', 'chip-pause') : chip('Running', ''), casePause ? pauseLine(casePause) : 'Automated actions can run on this case.'],
    ['state-global', 'Whole lab', pauses.global ? chip('Paused everywhere', 'chip-pause-global') : chip('Running', ''),
      pauses.global ? pauseLine(pauses.global) : 'No lab-wide pause.'],
    ['state-defender', 'Defender', chip({ connected: 'Connected', disconnected: 'Down', unknown: 'Not reached', manual: 'Manual' }[latest.connection],
      latest.connection === 'connected' ? '' : 'chip-down'), defender],
    ['state-waiting', 'Waiting on a person', chip(waiting.length ? `${waiting.length} waiting` : 'None', waiting.length ? 'chip-open' : ''),
      waiting.length ? waiting.map((item) => `<a class="text-link" href="${actionLink(item.action_id)}" data-replace
        data-key="waiting-${esc(item.action_id)}">${esc(CAPABILITY_WORDS[item.request.capability] ?? item.request.capability)}</a>`).join(', ')
        : 'No decisions pending on this case.'],
    ...freshnessRows(state),
  ];
  return `<dl class="state-grid">${rows.map(([key, label, badge, text]) => `<div data-key="${key}"><dt>${label}</dt>
    <dd>${badge}<span>${text}</span></dd></div>`).join('')}</dl>
    ${pauseControls(casePause, pauses.global)}`;
}

function disabled(label, reason, key) {
  return `<span class="disabled-control"><button type="button" disabled aria-describedby="${key}-why" data-key="${key}">${label}</button>
    <span class="quiet" id="${key}-why">${reason === 'owner_required' ? 'Owner only' : `Not available: ${mono(reason)}`}</span></span>`;
}

function pauseControls(casePause, globalPause) {
  if (!canWrite()) return '<p class="quiet">Only an operator or owner can pause or resume.</p>';
  const busy = writing?.startsWith('pause');
  const button = (kind, scope, label) => `<button type="submit" name="pause" value="${kind}:${scope}" data-key="pause-${kind}-${scope}" ${busy ? 'disabled' : ''}>${label}</button>`;
  return `<form id="pause-form" class="pause-form" novalidate data-no-enter>
    <label for="pause-reason">Reason for pausing or resuming</label>
    <input id="pause-reason" data-key="pause-reason" maxlength="400" autocomplete="off" value="${esc(drafts.pause)}" aria-describedby="pause-error pause-note">
    <p class="field-error" id="pause-error"></p>
    <div class="actions">
      ${casePause ? button('resume', 'case', 'Resume this case') : button('pause', 'case', 'Pause this case')}
      ${!globalPause ? button('pause', 'global', 'Pause all automated actions')
    : isOwner() ? button('resume', 'global', 'Resume everywhere') : disabled('Resume everywhere', 'owner_required', 'pause-resume-global')}
    </div>
    <p class="quiet" id="pause-note">A pause stops new automated actions. Actions already sent can't be recalled.</p>
  </form>`;
}

// A hold this system placed on the case's invoice, confirmed from readback.
function confirmedHold(action) {
  if (!['bill.hold', 'bill.batch_hold'].includes(action.request.capability) || !['executed', 'partial'].includes(action.status)) return null;
  const name = view.case.scope.native_invoice_id;
  return action.protection?.targets.find((item) => item.invoice_name === name && item.held) ?? null;
}

function releaseOf(read, hold) {
  return read.actions.filter((item) => item.request.capability === 'bill.release' && item.request.hold_action_id === hold.action_id).at(-1) ?? null;
}

function recheckLine(action) {
  const { recheck } = action;
  if (!recheck.last_checked_at && recheck.last_result === 'not_executed') return '';
  const at = recheck.last_checked_at ? stamp(recheck.last_checked_at) : 'an unrecorded time';
  if (recheck.last_result === 'conflict' && recheck.conflict) {
    const { previous_readback: before, current_readback: now } = recheck.conflict;
    const changed = CHANGED_FIELDS.filter((key) => before[key] !== now[key]);
    return `<div class="conflict-box" data-key="recheck-${esc(action.action_id)}"><p><strong>Changed since it was confirmed.</strong>
      ${CONFLICT_WORDS[recheck.conflict.kind]} at ${stamp(recheck.conflict.appeared_at)}. Seen at ${stamp(recheck.conflict.observed_at)}.</p>
      <dl class="citations">${changed.map((key) => `<div><dt class="mono">${key}</dt><dd class="mono breakable">${esc(before[key])} → ${esc(now[key])}</dd></div>`).join('')}</dl>
      <p class="quiet">${esc(recheck.conflict.detail)}</p></div>`;
  }
  const words = {
    held: `Still held at the last check, ${at}. No changes since it was confirmed.`,
    released: `Still released at the last check, ${at}. No changes since it was confirmed.`,
    unknown: `Couldn't read Finance at ${at}. The state is unknown since ${recheck.unknown_since ? stamp(recheck.unknown_since) : at}.`,
    not_held: `Not held at ${at}.`, not_released: `Not released at ${at}.`, not_executed: 'Not executed, so there is nothing to recheck.',
  }[recheck.last_result];
  return `<p class="recheck-line" data-key="recheck-${esc(action.action_id)}">${words}</p>`;
}

function actionCard(read, action) {
  const hold = confirmedHold(action);
  const release = hold && releaseOf(read, action);
  const auth = action.authorization;
  const by = action.requested.kind === 'agent' ? `defender agent ${mono(action.requested.by)}` : mono(action.requested.by);
  const busy = writing === `recheck-${action.action_id}`;
  const controls = [];
  if (action.status === 'awaiting_decision') controls.push(`<a class="button" href="${actionLink(action.action_id)}" data-replace data-key="open-${esc(action.action_id)}">Open decision</a>`);
  if (canWrite() && (action.recheck.last_checked_at || action.targets.some((item) => item.after)))
    controls.push(`<button type="button" data-action="recheck" data-id="${esc(action.action_id)}" data-key="recheck-now-${esc(action.action_id)}" ${busy ? 'disabled' : ''}>${busy ? 'Rechecking' : 'Recheck now'}</button>`);
  if (hold && !release && canWrite()) controls.push(`<a class="button" href="${actionLink(action.action_id, '&release=1')}" data-replace data-key="release-${esc(action.action_id)}">Request release</a>`);
  return `<article class="action-card" data-key="action-${esc(action.action_id)}">
    <div class="title-line"><h3>${esc(CAPABILITY_WORDS[action.request.capability] ?? action.request.capability)}</h3>${statusChipFor(action.status)}</div>
    <p>${targetsOf(action)} at ${mono(action.request.target_ref.split(':')[0])}. Requested by ${by} at ${stamp(action.requested.at)}.</p>
    <p class="quiet">${auth?.kind === 'standing_grant' ? `Ran under standing grant ${mono(auth.grant_id)} revision ${mono(auth.grant_revision)}, checked at ${stamp(auth.checked_at)}.`
    : auth ? `Approved once by ${mono(auth.decided_by)} at ${stamp(auth.decided_at)}.` : action.decision.state === 'declined'
      ? `Declined by ${mono(action.decision.principal_id)}. ${esc(action.decision.reason ?? '')}` : 'Not approved yet.'}
      ${action.reason ? ` Reason: ${mono(action.reason)}.` : ''}</p>
    ${action.targets.length ? `<ul class="plain-list">${action.targets.map((item) => `<li>${mono(item.invoice_name)}: ${outcomeWords(action, item)}${item.detail ? ` (${mono(item.detail)})` : ''}</li>`).join('')}</ul>` : ''}
    ${action.refused ? `<p class="alert">Refused: ${mono(action.refused.code)}${action.refused.detail ? `. ${esc(action.refused.detail)}` : ''}</p>` : ''}
    ${action.interruption ? `<p class="alert">Interrupted by a ${action.interruption.kind === 'case_paused' ? 'case' : 'lab-wide'} pause at ${mono(action.interruption.phase)}: ${mono(action.interruption.outcome)}.
      ${action.interruption.in_flight ? 'The action had already been sent and may still complete.' : ''}</p>` : ''}
    ${release ? `<p>Release ${release.status === 'executed' ? `confirmed in Finance at ${release.release?.checked_at ? stamp(release.release.checked_at) : 'an unrecorded time'}`
      : `requested: ${esc(STATUS_WORDS[release.status])}`}. <a class="text-link" href="${actionLink(release.action_id)}" data-replace data-key="see-release-${esc(action.action_id)}">See the release</a></p>` : ''}
    ${recheckLine(action)}
    ${controls.length ? `<div class="actions">${controls.join('')}</div>` : ''}
  </article>`;
}

function turnsBlock(read) {
  const { containment, turns } = read;
  const contained = containment.confirmed
    ? `<p data-key="containment"><strong>Invoice held.</strong> Confirmed by action ${mono(containment.action_id)}${containment.checked_at ? `, checked at ${stamp(containment.checked_at)}` : ''}. Business health ${mono(containment.business_health)}.</p>`
    : `<p data-key="containment"><strong>Not contained.</strong> There is no confirmed hold on this invoice. Business health ${mono(containment.business_health)}.</p>`;
  return `<section class="block"><h2>Containment</h2>${contained}</section>
    <section class="block"><h2>Defender activity (${turns.length})</h2>
    ${turns.length ? turns.map((turn) => {
      const prose = turn.document?.status === 'completed' ? turn.document.prose : '';
      return `<article class="action-card" data-key="turn-${esc(turn.turn_id)}">
        <div class="title-line"><h3>Review ${mono(turn.turn_id)}</h3>${chip(turn.result?.state === 'stale' ? 'Out of date, not applied' : turn.document ? capital(turn.document.status) : 'No report')}</div>
        <p class="quiet">Agent ${mono(turn.agent_id)} · started ${stamp(turn.created_at)} · defender ${esc(turn.connection)}</p>
        <table class="calls"><thead><tr><th scope="col">Tool</th><th scope="col">Decision</th><th scope="col">Reason</th><th scope="col">Result</th></tr></thead>
        <tbody>${turn.calls.map((item) => `<tr data-key="call-${esc(item.call_id)}"><td>${mono(item.tool)}</td><td>${DECISION_WORDS[item.decision]}</td>
          <td>${item.reason ? mono(item.reason) : '<span class="missing">None</span>'}</td>
          <td>${item.action ? `${esc(STATUS_WORDS[item.action.status])}${item.action.readback_confirmed ? ', confirmed' : ''}` : '<span class="missing">No action</span>'}</td></tr>`).join('')}</tbody></table>
        ${prose ? `<div class="prose"><p class="title-line"><strong>Defender summary</strong>${chip('Unverified', 'chip-sim')}</p>
          <blockquote data-key="prose-${esc(turn.turn_id)}">${esc(prose)}</blockquote></div>` : ''}
      </article>`;
    }).join('') : '<p class="quiet">No defender activity on this case.</p>'}</section>`;
}

function responsePanel() {
  if (!manual) return offlineResponse();
  const read = readResponse();
  return `<section><h2 tabindex="-1" data-start data-key="response">Response</h2>
    <p class="lab-note">${chip('Demo data', 'chip-sim')}<span>${ERP_NOTE}</span></p>
    ${responseReadLine(read)}
    ${responseNote ? `<p class="note" data-key="response-note" role="status">${responseNote}</p>` : ''}
    ${read.state === 'done' ? `<section class="block"><h2>Automation</h2>${stateBlock(read)}</section>
      ${takeoverBlock(read)}
      <section class="block"><h2>Actions on this case (${read.actions.length})</h2>
      ${read.actions.length ? [...read.actions].reverse().map((item) => actionCard(read, item)).join('') : '<p class="quiet">No actions on this case.</p>'}</section>
      ${recurrenceBlock(read)}
      ${turnsBlock(read)}` : ''}
  </section>`;
}

// The 440px sheet beside the case. Nothing is chosen for the analyst and Enter never decides.
function decisionSheet(params) {
  if (!manual || response?.state !== 'done') return dispositionPanel();
  const wanted = params.get('action');
  const action = wanted ? response.actions.find((item) => item.action_id === wanted)
    : response.actions.find((item) => item.status === 'awaiting_decision');
  if (!action) return dispositionPanel();
  if (params.get('release') === '1') return releaseSheet(action);
  if (drafts.sheetFor !== action.action_id) Object.assign(drafts, { sheetFor: action.action_id, sheet: '', choice: null });
  // The reason is kept on the server per action. The choice is never kept, so nothing is ever chosen for the analyst.
  const keptReason = keptDraft('action_decision', action.action_id);
  if (keptReason && !keptReason.dirty && !keptReason.saving) drafts.sheet = keptReason.body.reason ?? '';
  const changed = changedNote('action_decision', action.action_id, action.revision, 'decision');
  const { request } = action;
  const org = request.target_ref.split(':')[0];
  const waiting = action.status === 'awaiting_decision';
  const rows = [
    ['Target', `${targetsOf(action)} at ${mono(org)}`],
    ['Exact change', `${mono(request.capability)} on ${request.target_revisions.map((item) => `${mono(item.invoice_name)} at revision ${mono(item.expected_revision)}`).join(', ')}. ${esc(request.expected_effect)}`],
    ['Who is affected', esc(request.impact)],
    ['Undo', esc(request.undo)],
    ['Deadline', `Recheck at ${stamp(request.recheck_at)}`],
    ['If no one responds', esc(request.no_reply)],
    ['Current state', `${esc(STATUS_WORDS[action.status])}${action.reason ? `, ${mono(action.reason)}` : ''}. Revision ${mono(action.revision)}.`],
    ['Requested by', `${action.requested.kind === 'agent' ? 'Defender agent ' : ''}${mono(action.requested.by)} at ${stamp(action.requested.at)}`],
    ['Purpose', esc(request.purpose)],
  ];
  const busy = writing === `decide-${action.action_id}`;
  const label = { approve: 'Approve this scope once', decline: 'Decline', takeover: 'Take over and pause this case' }[drafts.choice];
  const form = !waiting ? `<p data-key="sheet-status">Status: ${statusChipFor(action.status)}</p>
      ${action.targets.length ? `<ul class="plain-list">${action.targets.map((item) => `<li>${mono(item.invoice_name)}: ${outcomeWords(action, item)}${item.detail ? ` (${mono(item.detail)})` : ''}</li>`).join('')}</ul>` : ''}
      ${action.decision.state === 'approved' || action.decision.state === 'declined' ? `<p class="quiet">${capital(action.decision.state)} by ${mono(action.decision.principal_id)}: ${esc(action.decision.reason ?? '')}</p>` : ''}
      ${action.refused ? `<p class="alert">Refused: ${mono(action.refused.code)}</p>` : ''}
      ${changed}${drafts.sheet.trim() && canWrite() ? `<p data-key="sheet-kept">Your unsent reason is kept:</p><blockquote>${esc(drafts.sheet)}</blockquote>` : ''}`
    : !canWrite() ? '<p class="quiet" data-key="sheet-readonly">Only an operator or owner can decide.</p>'
      : `<form id="decision-form" novalidate>
      <fieldset class="choices"><legend>Your decision</legend>
        ${[['approve', 'Approve this scope once', 'Runs this change one time.'],
    ['decline', 'Decline', 'Rejects the request and records your reason.'],
    ['takeover', 'Take over', 'Assigns the case to you and pauses its automated actions. Actions already sent can\'t be recalled.']].map(([value, title, help]) =>
    `<label class="choice"><input type="radio" name="sheet-choice" value="${value}" data-key="sheet-${value}" ${drafts.choice === value ? 'checked' : ''}>
          <span><strong>${title}</strong><span class="quiet">${help}</span></span></label>`).join('')}
      </fieldset>
      <label for="sheet-reason">Reason (required)</label>
      <textarea id="sheet-reason" data-key="sheet-reason" maxlength="400" aria-describedby="sheet-error">${esc(drafts.sheet)}</textarea>
      <p class="field-error" id="sheet-error"></p>
      ${changed}${draftLine('action_decision', action.action_id)}
      ${label ? `<button type="submit" class="primary" data-key="sheet-submit" ${busy ? 'disabled' : ''}>${busy ? 'Sending' : label}</button>`
    : '<p class="quiet" data-key="sheet-pick">Choose a decision to continue.</p>'}
    </form>`;
  return `<section class="sheet" aria-labelledby="sheet-title">
    <h2 id="sheet-title" tabindex="-1" data-key="sheet">${waiting ? 'Decision needed' : 'Action status'}: ${esc(CAPABILITY_WORDS[request.capability] ?? request.capability)}</h2>
    <p class="sheet-target">${targetsOf(action)} at ${mono(org)}</p>
    ${facts(rows)}
    ${form}
  </section>`;
}

function releaseSheet(hold) {
  const target = confirmedHold(hold);
  if (!target || !canWrite() || releaseOf(response, hold)) return `<section class="sheet"><h2 tabindex="-1" data-key="sheet">Release</h2>
    <p>${!canWrite() ? 'Only an operator or owner can request a release.' : 'There is no confirmed hold here that can be released.'}</p></section>`;
  const name = target.invoice_name;
  const busy = writing === `release-${hold.action_id}`;
  return `<section class="sheet" aria-labelledby="sheet-title">
    <h2 id="sheet-title" tabindex="-1" data-key="sheet">Request release of ${esc(name)}</h2>
    <p class="sheet-target">${mono(name)} at ${mono(view.case.scope.org_id)}</p>
    ${facts([
    ['Hold', `${mono(hold.action_id)}, placed by ARES`],
    ['Invoice now', `${esc(target.workflow_state)}, on hold ${mono(target.on_hold)}, revision ${mono(target.readback.modified_at)}`],
    ['Exact change', `${mono('bill.release')} on ${mono(name)}. ${esc(RELEASE_TEXT.expected_effect(name))}`],
    ['Who is affected', esc(RELEASE_TEXT.impact)], ['Undo', esc(RELEASE_TEXT.undo)], ['If no one responds', esc(RELEASE_TEXT.no_reply)],
  ])}
    <p>An operator must approve the release.</p>
    <form id="release-form" novalidate>
      <label for="release-reason">Why release it (required)</label>
      <textarea id="release-reason" data-key="release-reason" maxlength="400" aria-describedby="release-error">${esc(drafts.release)}</textarea>
      <p class="field-error" id="release-error"></p>
      <button type="submit" class="primary" data-key="release-submit" data-id="${esc(hold.action_id)}" ${busy ? 'disabled' : ''}>${busy ? 'Sending' : 'Send release request'}</button>
    </form>
  </section>`;
}

function grantState(grant) {
  if (grant.status === 'revoked') return chip('Revoked');
  const now = Date.now();
  if (now < Date.parse(grant.valid_from)) return chip('Not valid yet');
  if (now > Date.parse(grant.valid_until)) return chip('Expired');
  return chip('Active', 'chip-open');
}

function authorityScreen() {
  const crumbs = ['Authority'];
  if (!manual) return { name: 'Authority', crumbs, html: `<div class="page narrow-page"><h1 tabindex="-1" data-start>Authority</h1>
    <p class="lead">Standing grants aren't available in the demo case.</p></div>` };
  const read = readResponse();
  const lastUse = (grant) => (read.allActions ?? []).filter((item) => item.authorization?.kind === 'standing_grant'
    && item.authorization.grant_id === grant.grant_id).at(-1);
  const control = (grant) => {
    if (!canWrite()) return '<span class="quiet">Read only</span>';
    if (grant.status === 'active') return `<form class="revoke-form" data-grant="${esc(grant.grant_id)}" novalidate data-no-enter>
      <label for="revoke-${esc(grant.grant_id)}">Reason</label>
      <input id="revoke-${esc(grant.grant_id)}" data-key="revoke-reason-${esc(grant.grant_id)}" maxlength="400" value="${esc(drafts.revoke[grant.grant_id] ?? '')}">
      <p class="field-error" id="revoke-error-${esc(grant.grant_id)}"></p>
      <button type="submit" data-key="revoke-${esc(grant.grant_id)}" ${writing === `revoke-${grant.grant_id}` ? 'disabled' : ''}>Revoke</button></form>`;
    return isOwner() ? `<button type="button" data-action="enable" data-id="${esc(grant.grant_id)}" data-key="enable-${esc(grant.grant_id)}"
      ${writing === `enable-${grant.grant_id}` ? 'disabled' : ''}>Enable again for 4 hours</button>`
      : disabled('Enable again', 'owner_required', `enable-${esc(grant.grant_id)}`);
  };
  const rows = read.state !== 'done' ? '' : read.grants.map((grant) => {
    const used = lastUse(grant);
    return `<tr data-key="grant-${esc(grant.grant_id)}">
      <td data-label="Action"><div>${mono(grant.action)}<br>${grantState(grant)}<br><span class="quiet mono">${esc(grant.grant_id)} r${grant.revision}</span><br>
        <a class="text-link" href="${grantLink(grant.grant_id)}" data-key="grant-open-${esc(grant.grant_id)}">History${canWrite() && grant.status === 'active' ? ' and revise' : ''}</a></div></td>
      <td data-label="Scope"><div>${mono(grant.org_id)}, ${mono(grant.invoice_class)}<br>${grant.allowed_targets.map(mono).join(', ')}<br>
        <span class="quiet">At most ${grant.limit.max_targets} invoice, up to ${mono(grant.limit.max_amount)} ${mono(grant.limit.currency)}</span></div></td>
      <td data-label="Exclusions"><div>${grant.exclusions.map(mono).join('<br>')}</div></td>
      <td data-label="Evidence conditions"><div>${mono(grant.evidence_condition)}</div></td>
      <td data-label="Validity"><div>${stamp(grant.valid_from)}<br>to ${stamp(grant.valid_until)}<br><span class="quiet">${esc(grant.reversal)}</span></div></td>
      <td data-label="Allowed impact"><div>${esc(grant.allowed_impact)}</div></td>
      <td data-label="Grant owner"><div>${mono(grant.grant_owner)}</div></td>
      <td data-label="Last use"><div>${used ? `${mono(used.action_id)}<br>${esc(STATUS_WORDS[used.status])} at ${stamp(used.authorization.checked_at)}` : '<span class="missing">Not used</span>'}</div></td>
      <td data-label="Revoke"><div>${grant.revoked ? `<p class="quiet">Revoked by ${mono(grant.revoked.by)} at ${stamp(grant.revoked.at)}. ${esc(grant.revoked.reason)}</p>` : ''}${control(grant)}</div></td>
    </tr>`;
  }).join('');
  return {
    name: 'Authority', crumbs,
    html: `<div class="page">
      ${returnControl()}
      <h1 tabindex="-1" data-start>Authority</h1>
      <p class="lead">Standing grants let the defender act within a set scope without approval. Anything else needs an operator.</p>
      <p class="lab-note">${chip('Demo data', 'chip-sim')}<span>${ERP_NOTE}</span></p>
      ${responseReadLine(read)}
      ${responseNote ? `<p class="note" data-key="response-note" role="status">${responseNote}</p>` : ''}
      <p class="quiet">${!canWrite() ? 'Only an operator or owner can change grants.'
    : isOwner() ? 'As owner you can enable, revise and revoke grants.' : 'As operator you can narrow or revoke a grant. Only an owner can enable or widen one.'}</p>
      ${read.state === 'done' ? (read.grants.length ? `<table class="authority"><thead><tr>${['Action', 'Scope', 'Exclusions', 'Evidence conditions', 'Validity',
    'Allowed impact', 'Grant owner', 'Last use', 'Revoke'].map((head) => `<th scope="col">${head}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`
    : '<p data-key="no-grants">No standing grants. Every action needs approval from an operator.</p>') : ''}
      ${read.state === 'done' ? precedentsBlock(read) : ''}
    </div>`,
  };
}

// ---------- Coverage (browser test only: GET /api/v1/coverage and its framework/technique query) ----------

// Two separate views. Each tactic has one of four states, and nothing here adds them into one score.
const FRAMEWORK_NAMES = { 'attack-enterprise': 'ATT&CK Enterprise', atlas: 'ATLAS' };
const STATE_WORDS = {
  observed_and_detected: ['Observed and detected', 'state-detected'],
  telemetry_present_no_detection: ['Telemetry available', 'state-telemetry'],
  not_observable_in_lab: ['No telemetry', 'state-blind'],
  no_evidence_yet: ['No detections yet', 'state-none'],
};
// not_observable_in_lab keeps the API's reason, which names the missing source.
const STATE_REASONS = {
  observed_and_detected: 'Detections are linked to investigation cases.',
  telemetry_present_no_detection: 'Telemetry is available, but nothing has been detected for this tactic.',
  no_evidence_yet: 'No matching activity recorded.',
};
const UNRESOLVED_WORDS = {
  catalog_release_mismatch: 'It uses a different catalog release.',
  technique_not_in_pinned_catalog: "The technique isn't in this catalog release.",
  tactic_not_in_pinned_catalog: "The tactic isn't in this catalog release.",
  tactic_technique_mismatch: "This technique doesn't belong to this tactic.",
  evidence_ref_missing: "It cites evidence that isn't attached to the behavior.",
  citation_proposal_mismatch: "Its citations don't match the evidence it names.",
  observed_field_missing: "A field it cites isn't in the evidence.",
  cited_value_mismatch: "A value it cites doesn't match the evidence.",
  citation_support_rule_missing: 'No detection rule links these fields to this technique.',
  citation_does_not_support_technique: "The cited values don't show this technique.",
};
const UNLINKED_WORDS = {
  case_link_missing: 'No investigation case is linked to it.',
  case_not_found: "The linked case isn't in this lab.",
  case_evidence_mismatch: 'The linked case was opened on different evidence.',
  source_record_mismatch: "The stored source record doesn't match the evidence it cites.",
};
const LAB_DATA = 'Synthetic records created for this lab.';
const notCounted = chip('Not counted', 'chip-sim');

const coverageLinks = {
  home: '#/coverage',
  tactic: (framework, id) => `#/coverage/${framework}/${encodeURIComponent(id)}`,
  technique: (framework, id) => `#/coverage/${framework}/techniques/${encodeURIComponent(id)}`,
};

// One coverage read and one technique read are kept, so going back doesn't read again.
let coverageRead = null;
let techniqueRead = null;

function readCoverage(force = false) {
  if (coverageRead && !force) return coverageRead;
  coverageRead?.stop.abort();
  const mine = coverageRead = { state: 'loading', value: coverageRead?.value ?? null, stop: new AbortController() };
  manual.coverage(mine.stop.signal).then((result) => {
    if (coverageRead !== mine) return;
    // A failed read keeps nothing from before on screen. Old coverage could pass for current coverage.
    Object.assign(mine, result.ok ? { state: 'done', value: result.value } : { state: 'failed', kind: result.kind, value: null },
      { at: new Date().toISOString() });
    if (parse(location.hash).screen !== 'coverage') return;
    repaint('coverage-read');
    announce(result.ok ? 'Coverage read.' : problem({ kind: result.kind, what: 'coverage' }));
  });
  return mine;
}

function readTechnique(framework, technique, force = false) {
  const key = `${framework} ${technique}`;
  if (techniqueRead?.key === key && !force) return techniqueRead;
  techniqueRead?.stop.abort();
  const mine = techniqueRead = { key, state: 'loading', stop: new AbortController() };
  manual.coverageCases(framework, technique, mine.stop.signal).then((result) => {
    if (techniqueRead !== mine) return;
    Object.assign(mine, result.ok ? { state: 'done', value: result.value } : { state: 'failed', kind: result.kind },
      { at: new Date().toISOString() });
    if (parse(location.hash).screen !== 'coverage') return;
    repaint('coverage-read');
    announce(!result.ok ? problem({ kind: result.kind, what: 'the cases for this technique' })
      : `${result.value.cases.length} ${result.value.cases.length === 1 ? 'case' : 'cases'} read.`);
  });
  return mine;
}

const stateChip = (state) => chip(...STATE_WORDS[state]);
const refLink = (ref, label = 'MITRE entry') => `<a class="text-link" href="${esc(ref.citation_url)}" target="_blank"
  rel="noopener noreferrer">${label}<span class="sr"> for ${esc(ref.id)} (opens a new tab)</span></a>`;
const lab = `<p class="lab-note">${chip('Demo data', 'chip-sim')}<span>${LAB_DATA}</span></p>`;

// The read line and its button. A failed read says so and shows no coverage at all.
function coverageReadLine(read, what) {
  const again = `<button type="button" data-action="coverage-again" data-key="coverage-again">Refresh</button>`;
  if (read.state === 'loading') return `<p class="quiet read-state" data-key="coverage-read" tabindex="-1">Loading ${what}.</p>`;
  if (read.state === 'failed') {
    const why = read.kind === 'invalid' ? `This address doesn't match a framework and technique.`
      : problem({ kind: read.kind, what });
    return `<p class="alert read-state" data-key="coverage-read" tabindex="-1">Couldn't load ${what} at ${clockTime(read.at)}. ${why}</p><div class="actions">${again}</div>`;
  }
  return `<div class="coverage-read"><p class="quiet" data-key="coverage-read" tabindex="-1">Updated ${clockTime(read.at)}.</p>${again}</div>`;
}

function offlineCoverage(crumbs) {
  return {
    name: 'Coverage', crumbs,
    html: `<div class="page narrow-page">
      <h1 tabindex="-1" data-start>Coverage</h1>
      <p class="lead">Coverage isn't available in the demo case.</p>
    </div>`,
  };
}

// Runs one write, shows what came back in words, then reads everything again. Never retries by itself.
async function responseWrite(key, run, done) {
  if (writing) return;
  writing = key;
  responseNote = '';
  repaint(key);
  const reply = await run();
  writing = null;
  responseNote = reply.kind === 'done' ? done(reply.value)
    : reply.kind === 'refused' ? `The request was refused: ${mono(reply.code)}.`
      : 'No response from the server. The change may or may not have been made. Refresh to check.';
  readResponse(true);
  repaint('response-note');
  announce(responseNote.replace(/<[^>]+>/g, ''));
  return reply;
}

// A malformed escape in an edited address stays as typed, so it reads as not found.
function readablePart(part) {
  try { return decodeURIComponent(part); } catch { return part; }
}

function coverageScreen({ rest }) {
  const [framework, second, third] = rest;
  if (rest.length === 0) return coverageHome();
  if (!Object.hasOwn(FRAMEWORK_NAMES, framework)) return missingScreen();
  if (rest.length === 2) return tacticScreen(framework, readablePart(second));
  if (rest.length === 3 && second === 'techniques') return techniqueScreen(framework, readablePart(third));
  return missingScreen();
}

function coverageHome() {
  if (!manual) return offlineCoverage(['Coverage']);
  const read = readCoverage();
  return {
    name: 'Coverage', crumbs: ['Coverage'],
    html: `<div class="page">
      <h1 tabindex="-1" data-start>Coverage</h1>
      <p class="lead">Detections and available telemetry by MITRE ATT&amp;CK and ATLAS tactic.</p>
      ${lab}
      ${coverageReadLine(read, 'coverage')}
      ${read.state === 'done' ? `<div class="framework-grid">${read.value.views.map(frameworkView).join('')}</div>` : ''}
    </div>`,
  };
}

function frameworkView(view) {
  const { framework, catalog, counts } = view;
  const detected = counts.observed_and_detected;
  const target = view.minimum_target === null ? ''
    : `<p class="target" data-key="target-${framework}"><strong>Target: ${view.minimum_target} of ${view.tactic_count} tactics (not met).</strong>
      ${detected} ${detected === 1 ? 'tactic is' : 'tactics are'} observed and detected.</p>`;
  return `<section class="framework" aria-labelledby="fw-${framework}">
    <div class="title-line"><h2 id="fw-${framework}">${esc(FRAMEWORK_NAMES[framework])} ${esc(catalog.release)}</h2>${chip('MITRE catalog', 'chip-mono')}</div>
    <p class="score" data-key="count-${framework}"><span class="mono">${detected}</span> of <span class="mono">${view.tactic_count}</span> tactics observed and detected</p>
    ${target}
    <ul class="state-counts">${Object.keys(STATE_WORDS).map((state) =>
    `<li>${stateChip(state)}<span class="mono">${counts[state]}</span></li>`).join('')}</ul>
    <ol class="tactics" data-arrows>${view.tactics.map((row) => `<li><a class="tactic-row" href="${coverageLinks.tactic(framework, row.tactic.id)}"
      data-key="tactic-${esc(row.tactic.id)}"><span class="tactic-name"><strong>${esc(row.tactic.name)}</strong>${mono(row.tactic.id)}</span>
      ${stateChip(row.state)}</a></li>`).join('')}</ol>
    ${proposalsBlock(view, view.unresolved_proposals, view.unlinked_mappings)}
    <details class="pin"><summary>Catalog source and license</summary>${facts([
    ['Catalog', esc(catalog.name)], ['Release', mono(catalog.release)],
    ['Source', `<a class="text-link" href="${esc(catalog.release_url)}" target="_blank" rel="noopener noreferrer">Release page</a>`],
    ['License', `<a class="text-link" href="${esc(catalog.license_url)}" target="_blank" rel="noopener noreferrer">License text</a>`],
    ['Notice', esc(catalog.notice)],
  ])}</details>
  </section>`;
}

// Mappings that never fill a tactic. They stay visible so nobody mistakes them for coverage.
function proposalsBlock(view, unresolved, unlinked) {
  const { framework } = view;
  const tacticName = (id) => view.tactics.find((row) => row.tactic.id === id)?.tactic.name;
  const where = (technique, tactic) => `${mono(technique)} under ${tacticName(tactic) ? esc(tacticName(tactic)) : ''} ${mono(tactic)}`;
  const items = [
    ...unresolved.map(({ behavior_id: id, mapping }) => `<li class="uncounted" data-key="unresolved-${esc(id)}">
      <p class="title-line"><strong>Unconfirmed mapping</strong>${notCounted}</p>
      <p>${where(mapping.proposed_technique_id, mapping.proposed_tactic_id)} for behavior ${mono(id)}.</p>
      <p class="quiet">${UNRESOLVED_WORDS[mapping.reason]}</p></li>`),
    ...unlinked.map(({ behavior_id: id, mapping, reason }) => `<li class="uncounted" data-key="unlinked-${esc(id)}">
      <p class="title-line"><strong>Mapping without a verified case</strong>${notCounted}</p>
      <p>${where(mapping.primary_technique.id, mapping.tactic.id)} for behavior ${mono(id)}.</p>
      <p class="quiet">${UNLINKED_WORDS[reason]}</p></li>`),
  ];
  return `<div class="block"><h3>Not counted (${items.length})</h3>
    ${items.length ? `<ul class="uncounted-list" data-key="uncounted-${framework}">${items.join('')}</ul>`
    : '<p class="quiet">No unconfirmed mappings.</p>'}</div>`;
}

function coverageView(framework) {
  const read = readCoverage();
  return { read, view: read.state === 'done' ? read.value.views.find((item) => item.framework === framework) : null };
}

function tacticScreen(framework, tacticId) {
  const crumbs = ['Coverage', tacticId];
  if (!manual) return offlineCoverage(crumbs);
  const { read, view } = coverageView(framework);
  const row = view?.tactics.find((item) => item.tactic.id === tacticId);
  if (read.state === 'done' && !row) return missingScreen();
  const heading = row ? `${row.tactic.name} (${tacticId})` : tacticId;
  return {
    name: `${heading}, ${FRAMEWORK_NAMES[framework]} coverage`, crumbs,
    html: `<div class="page narrow-page">
      ${returnControl()}
      <div class="title-line"><h1 tabindex="-1" data-start>${esc(heading)}</h1>${row ? stateChip(row.state) : ''}</div>
      <p class="quiet">${esc(FRAMEWORK_NAMES[framework])} ${view ? `${esc(view.catalog.release)} tactic. ${refLink(row.tactic)}` : 'tactic'}</p>
      ${lab}
      ${coverageReadLine(read, 'coverage')}
      ${row ? tacticBody(framework, view, row) : ''}
    </div>`,
  };
}

function tacticBody(framework, view, row) {
  const telemetry = row.telemetry_sources.length ? `<ul class="plain-list">${row.telemetry_sources.map(({ source, fields }) =>
    `<li>Source ${mono(source)} records ${fields.map(mono).join(', ')}</li>`).join('')}</ul>`
    : '<p class="quiet">No telemetry for this tactic.</p>';
  const unresolved = view.unresolved_proposals.filter((item) => item.mapping.proposed_tactic_id === row.tactic.id);
  const unlinked = view.unlinked_mappings.filter((item) => item.mapping.tactic.id === row.tactic.id);
  return `<section class="block"><h2>Why this state</h2><p>${esc(STATE_REASONS[row.state] ?? row.reason)}</p></section>
    <section class="block"><h2>Telemetry</h2>${telemetry}</section>
    <section class="block"><h2>Detections (${row.detections.length})</h2>
      ${row.detections.length ? row.detections.map((item, index) => detectionCard(framework, item, index)).join('')
    : '<p class="quiet">No detections for this tactic.</p>'}</section>
    ${unresolved.length || unlinked.length ? proposalsBlock(view, unresolved, unlinked) : ''}`;
}

// What the detection cites, the record it came from and the case opened on that record.
function detectionCard(framework, item, index) {
  const record = item.source_record;
  const technique = item.primary_technique;
  const kase = item.linked_case;
  return `<article class="detection" data-key="detection-${index}">
    <div class="title-line"><h3>${esc(technique.name)} ${mono(technique.id)}</h3>${refLink(technique)}</div>
    <p>${esc(item.behavior_summary)}</p>
    <p class="quiet">${esc(item.why)}</p>
    <h4>Matched fields</h4>
    <dl class="citations">${item.citations.map(({ field, value }) =>
    `<div><dt class="mono">${esc(field)}</dt><dd class="mono breakable">${esc(value)}</dd></div>`).join('')}</dl>
    <h4>Source record</h4>
    ${facts([
    ['Kind', `Source record ${chip('Demo data', 'chip-sim')}`],
    ['Record', mono(record.native_id)], ['Operation', mono(record.operation)], ['Result', mono(record.result)],
    ['Actor', actorOf(record)], ['Organization', mono(record.subject.org_id)], ['Source', mono(record.subject.source)],
    ['Record key', mono(record.subject.native_invoice_id)], ['Happened', stamp(record.occurred_at)],
    ['Received', stamp(record.received_at)], ['Evidence ref', `<span class="mono breakable">${esc(record.ref)}</span>`],
  ])}
    <h4>Linked case</h4>
    <a class="evidence-link" href="${coverageLinks.technique(framework, technique.id)}" data-key="technique-${index}">
      <span><strong>Open cases for ${esc(technique.id)}</strong><span class="mono breakable">${esc(kase.case_id)}</span></span>
      <span class="chips">${chip(kase.status === 'open' ? 'Open' : 'Resolved', kase.status === 'open' ? 'chip-open' : '')}${chip(`Revision ${kase.revision}`, 'chip-mono')}</span></a>
  </article>`;
}

function techniqueScreen(framework, techniqueId) {
  const crumbs = ['Coverage', techniqueId];
  if (!manual) return offlineCoverage(crumbs);
  const read = readTechnique(framework, techniqueId);
  const done = read.state === 'done' ? read.value : null;
  const heading = done?.technique ? `${done.technique.name} (${techniqueId})` : techniqueId;
  const body = !done ? '' : !done.technique
    ? `<p>${mono(techniqueId)} isn't in the ${esc(FRAMEWORK_NAMES[framework])} ${esc(done.release)} catalog. No cases are linked.</p>`
    : !done.cases.length ? '<p>No cases for this technique.</p>'
      : done.cases.map(fixtureCase).join('');
  return {
    name: `${heading}, cases`, crumbs,
    html: `<div class="page narrow-page">
      ${returnControl()}
      <h1 tabindex="-1" data-start>${esc(heading)}</h1>
      <p class="quiet">${esc(FRAMEWORK_NAMES[framework])} ${done ? esc(done.release) : ''} technique. ${done?.technique ? refLink(done.technique) : ''}</p>
      ${lab}
      ${coverageReadLine(read, 'the cases for this technique')}
      ${done ? `<p class="quiet">Cases with a verified detection.</p>` : ''}
      ${body}
    </div>`,
  };
}

// The case header and timeline from the case view, read only. This console records dispositions
// only on the invoice dispute it loaded, so these cases show no disposition form.
function fixtureCase({ case: kase, changes }) {
  const { scope } = kase;
  return `<article class="fixture-case" data-key="case-${esc(kase.case_id)}">
    <header class="case-head">
      <div><h2 class="case-title">Coverage case</h2><p class="id-line mono breakable">${esc(kase.case_id)}</p></div>
      <div class="chips">${chip(kase.status === 'open' ? 'Open' : 'Resolved', kase.status === 'open' ? 'chip-open' : '')}${chip(`Revision ${kase.revision}`, 'chip-mono')}${chip('Demo data', 'chip-sim')}</div>
    </header>
    ${facts([
    ['Owner', mono(kase.owner)], ['Organization', mono(scope.org_id)], ['Source', mono(scope.source)],
    ['Record key', mono(scope.native_invoice_id)],
    ['Evidence', kase.evidence_refs.map((ref) => `<span class="mono breakable">${esc(ref)}</span>`).join('<br>')],
  ])}
    <ol class="timeline">${[...changes].reverse().map(({ revision, principal_id: by, change: { input }, recorded_at: when }) => `<li>
      <div class="timeline-mark mono">r${revision}</div><div>
        <p class="timeline-title"><strong>${changeTitle(input)}</strong></p>
        <p class="quiet">${mono(by)} · ${stamp(when)}</p>
        ${input.kind === 'resolve' ? `<p>Disposition: ${dispositionName(input.disposition)}</p><blockquote>${esc(input.reason)}</blockquote>`
    : input.kind === 'takeover' ? `<p>Taken over by ${mono(by)}</p><blockquote>${esc(input.reason)}</blockquote>`
      : input.kind === 'attach' ? attachedRecord(input)
        : Object.hasOwn(input, 'kind') ? '' : `<p>Opened from one evidence record.</p>
          <p class="quiet">Evidence ID <span class="mono breakable">${esc(input.evidence_ref)}</span></p>`}
        <p class="quiet">Request ${mono(input.request_id)}</p></div></li>`).join('')}</ol>
    <p class="quiet">Read only</p>
  </article>`;
}

// ---------- Intervene, save context, hand off (browser test only: the P10 routes in apps/api/manual.ts) ----------

// Saved context is an expectation and never grants anything. Only a narrowing restriction changes a grant,
// and it does that through the grant control itself. Findings and handoffs are never edited in place.
const OPERATIONS = ['bill.hold', 'bill.batch_hold', 'bill.release'];
const SEVERITIES = ['informational', 'low', 'medium', 'high', 'critical'];
const FACT_WORDS = { identity: 'identity', time: 'time window', scope: 'affected cases', revocation: 'revoked',
  operation: 'operation', org: 'organization' };
const capabilityWords = (capability) => CAPABILITY_WORDS[capability] ?? capability;
const minutesOf = (seconds) => `${Math.round(seconds / 60)} minutes`;
const toInput = (iso) => iso ? iso.slice(0, 16) : '';
const fromInput = (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}:00.000Z`))
  ? `${value}:00.000Z` : null;
const value = (state, name, fallback = '') => esc(state?.[name] ?? fallback);
const isBlank = (body) => !body || Object.values(body).every((item) => item === '' || item === null);
const precedentLink = (id) => `#/context/${encodeURIComponent(id)}`;
const grantLink = (id) => `#/authority/grants/${encodeURIComponent(id)}`;
const noteLine = () => responseNote ? `<p class="note" data-key="response-note" role="status">${responseNote}</p>` : '';

// Form fields kept across redraws, keyed by the form's data-state.
const forms = {};
function collect(form) {
  const out = {};
  for (const field of form.elements) {
    if (!field.name || field.type === 'submit') continue;
    if (field.type === 'checkbox') {
      out[field.name] ??= [];
      if (field.checked) out[field.name].push(field.value);
    } else if (field.type === 'radio') {
      if (field.checked) out[field.name] = field.value;
    } else out[field.name] = field.value;
  }
  return out;
}

// Keeps what is typed in a stateful form. A finding is also saved as a server draft.
function keepForm(field) {
  if (field.id === 'chat-scope') {
    chat.pick = field.value;
    return;
  }
  const form = field.closest('form');
  if (!form) return;
  if (form.id === 'finding-form') {
    const { evidence = [], ...rest } = collect(form);
    noteDraft('finding', form.dataset.ref, { ...rest, evidence: evidence.join(',') }, view.case.revision);
    return;
  }
  if (!form.dataset.state) return;
  forms[form.dataset.state] = collect(form);
  if (form.id === 'context-form') {
    // Any change after a preview takes the Save button away until the next preview.
    const save = form.querySelector('[data-key="cx-save"]');
    const preview = forms[`${form.dataset.state}:preview`];
    if (save && preview && preview.sig !== JSON.stringify(contextInput(forms[form.dataset.state], response).input)) {
      save.outerHTML = '<p class="quiet" data-key="cx-save-wait" id="cx-save-wait">The form changed after the preview. Preview again to save.</p>';
    }
  }
}

// ---------- Drafts kept on the server, per analyst and object ----------

// The revision an analyst started from stays with the draft until they choose to continue from a newer one,
// so a change underneath is visible and the draft itself is never moved or rewritten.
const kept = new Map();
const keptKey = (kind, ref) => `${kind}:${ref}`;
const keptDraft = (kind, ref) => kept.get(keptKey(kind, ref)) ?? null;

function adoptDrafts(list) {
  for (const item of list) {
    const key = keptKey(item.object_kind, item.object_ref);
    const mine = kept.get(key);
    if (mine && (mine.dirty || mine.saving)) continue;
    kept.set(key, { kind: item.object_kind, ref: item.object_ref, body: item.body, base: item.base_revision,
      revision: item.draft_revision, savedAt: item.updated_at, dirty: false, saving: false, failed: '' });
  }
}

function noteDraft(kind, ref, body, base) {
  if (!canWrite()) return;
  const key = keptKey(kind, ref);
  const item = kept.get(key) ?? { kind, ref, body: {}, base, revision: 0, savedAt: null, dirty: false, saving: false, failed: '' };
  if (isBlank(item.body)) item.base = base;
  item.body = { ...item.body, ...body };
  item.dirty = true;
  kept.set(key, item);
  clearTimeout(item.timer);
  item.timer = setTimeout(() => flushDraft(key), 500);
  paintDraftStatus();
}

async function flushDraft(key) {
  const item = kept.get(key);
  if (!item || !canWrite()) return;
  clearTimeout(item.timer);
  if (item.saving) {
    item.again = true;
    return;
  }
  Object.assign(item, { saving: true, dirty: false, again: false });
  paintDraftStatus();
  let reply = await manual.saveDraft({ case_id: caseId, object_kind: item.kind, object_ref: item.ref,
    expected_draft_revision: item.revision, base_revision: item.base, body: item.body });
  if (reply.kind === 'refused' && reply.code === 'draft_revision_conflict') {
    // Another tab saved this draft. Take its revision number and keep what is typed here.
    const list = await manual.drafts(caseId);
    const there = list.ok && list.value.drafts.find((draft) => keptKey(draft.object_kind, draft.object_ref) === key);
    if (there) {
      item.revision = there.draft_revision;
      reply = await manual.saveDraft({ case_id: caseId, object_kind: item.kind, object_ref: item.ref,
        expected_draft_revision: item.revision, base_revision: item.base, body: item.body });
    }
  }
  item.saving = false;
  if (reply.kind === 'done') Object.assign(item, { revision: reply.value.draft_revision, savedAt: reply.value.updated_at, failed: '' });
  else Object.assign(item, { failed: reply.kind === 'refused' ? reply.code : 'no_reply', dirty: true });
  if (item.again) flushDraft(key);
  paintDraftStatus();
}

function clearDraft(kind, ref, base) {
  const item = keptDraft(kind, ref);
  if (!item) return;
  Object.assign(item, { body: {}, base, dirty: true });
  flushDraft(keptKey(kind, ref));
}

function draftLine(kind, ref) {
  return `<p class="quiet draft-line" data-draft-status="${esc(keptKey(kind, ref))}" aria-live="polite"></p>`;
}

function paintDraftStatus() {
  for (const line of document.querySelectorAll('[data-draft-status]')) {
    const item = kept.get(line.dataset.draftStatus);
    line.innerHTML = !item || (isBlank(item.body) && !item.dirty) ? ''
      : item.saving || item.dirty && !item.failed ? 'Saving your draft.'
        : item.failed ? `Couldn't save your draft (${mono(item.failed)}). It is still here in this tab.`
          : `Draft saved at ${clockTime(item.savedAt)}. Only you can see it.`;
  }
}

// Shown when the object moved after the analyst started. The draft stays exactly as written.
function changedNote(kind, ref, current, key) {
  const item = keptDraft(kind, ref);
  if (!item || isBlank(item.body) || item.base === current) return '';
  return `<div class="changed-note" data-key="changed-${key}" role="status">
    <p><strong>This changed since you started.</strong> You started this draft at revision ${mono(item.base)}. It is now at revision ${mono(current)}.
    Your draft is kept as you wrote it.</p>
    ${canWrite() ? `<button type="button" data-action="rebase" data-kind="${kind}" data-ref="${esc(ref)}" data-current="${current}"
      data-key="rebase-${key}">Continue from revision ${current}</button>` : ''}</div>`;
}

// ---------- Reads that only some screens need ----------

const histories = new Map();
function readHistory(kind, id, force = false) {
  const key = `${kind}:${id}`;
  const known = histories.get(key);
  if (known && !force) return known;
  known?.stop.abort();
  const mine = { state: 'loading', stop: new AbortController() };
  histories.set(key, mine);
  (kind === 'grant' ? manual.grantHistory(id, mine.stop.signal) : manual.precedentHistory(id, mine.stop.signal)).then((reply) => {
    if (histories.get(key) !== mine) return;
    Object.assign(mine, reply.ok ? { state: 'done', value: reply.value } : { state: 'failed', kind: reply.kind },
      { at: new Date().toISOString() });
    if (showsResponse()) repaint(`history-${kind}`);
  });
  return mine;
}

function showsResponse() {
  const { screen, params } = parse(location.hash);
  return ['authority', 'shift', 'handoffs', 'context', 'conversation'].includes(screen)
    || (screen === 'cases' && ['response', 'findings'].includes(params.get('tab')));
}

function historyLine(read, what) {
  if (read.state === 'loading') return `<p class="quiet" data-key="history-read">Reading the history of this ${what}.</p>`;
  if (read.state === 'failed') return `<p class="alert" data-key="history-read">Couldn't read the history at ${clockTime(read.at)}.
    ${problem({ kind: read.kind, what: `this ${what}'s history` })}</p>`;
  return '';
}

// One row per field that differs between two revisions.
function diffList(before, after, fields) {
  const show = (item) => item === null || item === undefined || (Array.isArray(item) && !item.length) ? 'none'
    : Array.isArray(item) ? item.map((part) => typeof part === 'object' ? JSON.stringify(part) : part).join(', ')
      : typeof item === 'object' ? JSON.stringify(item) : String(item);
  const rows = fields.map(([label, pick]) => [label, pick(before), pick(after)])
    .filter(([, one, other]) => JSON.stringify(one) !== JSON.stringify(other));
  return rows.length ? `<dl class="citations diff">${rows.map(([label, one, other]) => `<div><dt>${label}</dt>
    <dd class="mono breakable">${esc(show(one))} → ${esc(show(other))}</dd></div>`).join('')}</dl>` : '<p class="quiet">No field changed.</p>';
}

// ---------- Takeover, stale and sustained ----------

const takeoverOf = () => view.changes.filter((item) => item.change.input.kind === 'takeover').at(-1) ?? null;

function takeoverBlock(read) {
  const last = takeoverOf();
  const casePause = read.pauses.cases.find((item) => item.case_id === caseId);
  const moving = read.actions.filter((item) => ['requested', 'dispatching', 'unknown'].includes(item.status));
  const waitingNow = read.actions.filter((item) => item.status === 'awaiting_decision');
  const record = !last ? '' : `<div class="takeover" data-key="takeover-record">
    <p><strong>Taken over by ${mono(last.principal_id)} at ${stamp(last.recorded_at)}.</strong> The case is assigned to ${mono(view.case.owner)}.
    ${casePause ? 'Automated actions on this case are paused.' : 'Automated actions have since resumed.'}</p>
    <p class="quiet">Reason: ${esc(last.change.input.reason)}</p>
    ${moving.length ? `<p>Still in progress: ${moving.map((item) => `${esc(capabilityWords(item.request.capability))} ${statusChipFor(item.status)}`).join(', ')}.
      Actions already sent can't be recalled.</p>` : '<p class="quiet">No actions in progress.</p>'}
    ${waitingNow.length ? `<p>Still waiting: ${waitingNow.map((item) => `${esc(capabilityWords(item.request.capability))} ${statusChipFor(item.status)}`).join(', ')}.
      ${casePause ? 'Approved actions will not run while the case is paused.' : ''}</p>` : ''}</div>`;
  const mineAndPaused = view.case.owner === who.principal_id && casePause;
  const form = !canWrite() || !isOpen() || mineAndPaused ? '' : `<form id="takeover-form" class="pause-form" novalidate data-no-enter>
    <label for="takeover-reason">Reason for taking over</label>
    <input id="takeover-reason" data-key="takeover-reason" maxlength="400" autocomplete="off" value="${esc(drafts.takeover ?? '')}" aria-describedby="takeover-error takeover-help">
    <p class="field-error" id="takeover-error"></p>
    <div class="actions"><button type="submit" data-key="takeover-submit" ${writing === 'takeover' ? 'disabled' : ''}>Take over and pause this case</button></div>
    <p class="quiet" id="takeover-help">Assigns the case to you and pauses its automated actions. Actions already sent can't be recalled.</p>
  </form>`;
  return record || form ? `<section class="block"><h2>Takeover</h2>${record}${form}</section>` : '';
}

function freshnessRows(state) {
  const fresh = state.source_read_at
    ? `Last updated ${stamp(state.source_read_at)}. Data is marked stale after ${minutesOf(state.stale_after_seconds)}.`
    : 'No source data received for this invoice.';
  const basis = { recurring_scope: 'Another case is open on the same invoice.',
    active_past_threshold: `Open since ${state.incident.active_since ? stamp(state.incident.active_since) : 'an unrecorded time'}, longer than ${minutesOf(state.incident.sustained_after_seconds)}.` };
  return [
    ['state-stale', 'Source freshness', state.stale ? chip('Stale', 'chip-stale') : chip('Fresh'),
      `${state.stale ? 'What you see may be out of date. ' : ''}${fresh}`],
    ['state-sustained', 'Incident', state.incident.sustained ? chip('Ongoing', 'chip-sustained') : chip('None'),
      state.incident.sustained ? state.incident.basis.map((item) => basis[item]).join(' ') : 'No repeated or long-running activity on this invoice.'],
  ];
}

function recurrenceBlock(read) {
  const items = read.checks.flatMap((check) => [
    ...check.matched.map((item) => ({ ...item, operation: check.operation, matches: true })),
    ...check.invalidated.map((item) => ({ ...item, operation: check.operation, matches: false }))]);
  if (!items.length) return '';
  return `<section class="block"><h2>Saved context for this case</h2>
    <ul class="plain-list context-list">${items.map((item) => `<li data-key="recur-${esc(item.precedent_id)}">
      ${item.matches ? chip('Matches') : chip('No longer matches', 'chip-stale')}
      <a class="text-link" href="${precedentLink(item.precedent_id)}" data-key="recur-link-${esc(item.precedent_id)}">${esc(item.instruction)}</a>
      <span class="quiet">${item.matches ? `Same ${mono(item.operation)} operation, identities, case and time window. Exception: ${esc(item.exception)}`
    : `Changed: ${item.changed_facts.map((fact) => FACT_WORDS[fact] ?? fact).join(', ')}. ${esc(item.detail)}`}</span></li>`).join('')}</ul></section>`;
}

// ---------- Findings ----------

const findingsLink = (extra = '') => `${links.investigation('findings')}${extra}`;

function evidenceRef(ref) {
  return ref === observation.ref ? `<a class="text-link mono" href="${links.evidence}" data-key="cite-ev-${esc(ref)}">${esc(ref)}</a>` : mono(ref);
}

function findingCard(item, byId) {
  const corrects = item.corrects_finding_id;
  return `<article class="finding-card" data-key="finding-${esc(item.finding_id)}" tabindex="-1">
    <div class="title-line"><h3>${esc(item.subject)}</h3>${chip(`${capital(item.severity)} severity`)}
      ${item.correction_ids.length ? chip('Corrected', 'chip-stale') : ''}${corrects ? chip('Correction') : ''}</div>
    <p class="quiet">Recorded by ${mono(item.authored_by)} at ${stamp(item.recorded_at)}. Finding ${mono(item.finding_id)}.
      ${corrects ? `It corrects <button type="button" class="text-button" data-action="show-finding" data-id="${esc(corrects)}"
        data-key="goto-${esc(item.finding_id)}-${esc(corrects)}">${byId.has(corrects) ? esc(byId.get(corrects).subject) : mono(corrects)}</button>.` : ''}</p>
    ${facts([
    ['What was seen', esc(item.observed_behavior)], ['Why it matters', esc(item.why)],
    ['Contrary evidence', item.contrary_evidence.length ? `<ul class="plain-list">${item.contrary_evidence.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` : 'None recorded'],
    ['What is uncertain', esc(item.uncertainty)], ['Evidence', item.evidence_refs.map(evidenceRef).join(', ')],
  ])}
    ${item.correction_ids.length ? `<p>Corrected by ${item.correction_ids.map((id) => `<button type="button" class="text-button" data-action="show-finding"
      data-id="${esc(id)}" data-key="goto-${esc(item.finding_id)}-${esc(id)}">${mono(id)}</button>`).join(', ')}. The original stays in the case.</p>` : ''}
    ${canWrite() ? `<div class="actions"><a class="button" href="${findingsLink(`&correct=${encodeURIComponent(item.finding_id)}`)}" data-replace
      data-key="correct-${esc(item.finding_id)}">Correct this finding</a>
      ${corrects ? `<a class="button" href="#/context/new?finding=${encodeURIComponent(item.finding_id)}" data-key="context-from-${esc(item.finding_id)}">Save context from this correction</a>` : ''}</div>` : ''}
  </article>`;
}

function findingBody(basis) {
  return basis ? { subject: basis.subject, observed: basis.observed_behavior, severity: basis.severity, why: basis.why,
    contrary: basis.contrary_evidence.join('\n'), uncertainty: basis.uncertainty, evidence: basis.evidence_refs.join(',') } : {};
}

function findingForm(basis) {
  if (!canWrite()) return '<p class="quiet" data-key="finding-readonly">Only an operator or owner can record a finding.</p>';
  const ref = basis ? basis.finding_id : caseId;
  const item = keptDraft('finding', ref);
  const body = item && !isBlank(item.body) ? item.body : findingBody(basis);
  const picked = (body.evidence ?? '').split(',').filter(Boolean);
  const field = (name, label, control) => `<div class="field"><label for="fd-${name}">${label}</label>${control}
    <p class="field-error" id="fd-${name}-error"></p></div>`;
  const area = (name, max, rows = 3) => `<textarea id="fd-${name}" name="${name}" data-key="fd-${name}" maxlength="${max}" rows="${rows}"
    aria-describedby="fd-${name}-error">${value(body, name)}</textarea>`;
  return `<form id="finding-form" class="stack-form" data-ref="${esc(ref)}" data-corrects="${esc(basis?.finding_id ?? '')}" novalidate data-no-enter>
    <h3 tabindex="-1" data-key="finding-form-title">${basis ? `Correct “${esc(basis.subject)}”` : 'Record a finding'}</h3>
    <p class="quiet">${basis ? 'Your correction is linked to the original, which stays in the case.'
    : 'You can record a correction later if something changes.'}</p>
    ${changedNote('finding', ref, view.case.revision, 'finding')}
    ${field('subject', 'Subject', `<input id="fd-subject" name="subject" data-key="fd-subject" maxlength="300" autocomplete="off" value="${value(body, 'subject')}" aria-describedby="fd-subject-error">`)}
    ${field('observed', 'What was seen', area('observed', 1000))}
    ${field('severity', 'Severity', `<select id="fd-severity" name="severity" data-key="fd-severity" aria-describedby="fd-severity-error">
      <option value="">Choose a severity</option>${SEVERITIES.map((level) => `<option value="${level}" ${body.severity === level ? 'selected' : ''}>${capital(level)}</option>`).join('')}</select>`)}
    ${field('why', 'Why it matters', area('why', 1000))}
    ${field('contrary', 'Contrary evidence, one per line (optional)', area('contrary', 4000, 2))}
    ${field('uncertainty', 'What is uncertain', area('uncertainty', 600, 2))}
    <fieldset class="field"><legend>Evidence it cites</legend>
      ${view.case.evidence_refs.map((ref2) => `<label class="check"><input type="checkbox" name="evidence" value="${esc(ref2)}" data-key="fd-ev-${esc(ref2)}"
        ${picked.includes(ref2) ? 'checked' : ''}> ${mono(ref2)}</label>`).join('')}
      <p class="field-error" id="fd-evidence-error"></p></fieldset>
    ${draftLine('finding', ref)}
    <div class="actions"><button type="submit" class="primary" data-key="finding-submit" ${writing === 'finding' ? 'disabled' : ''}>${basis ? 'Record correction' : 'Record finding'}</button>
      ${basis ? `<a class="button" href="${findingsLink()}" data-replace data-key="finding-cancel">Stop correcting</a>` : ''}</div>
  </form>`;
}

function findingsPanel(params) {
  if (!manual) return `<section><h2 tabindex="-1" data-start data-key="findings">Findings</h2>
    <p class="lead">Findings aren't available in the demo case.</p></section>`;
  const read = readResponse();
  const head = `<h2 tabindex="-1" data-start data-key="findings">Findings</h2>${responseReadLine(read)}${noteLine()}`;
  if (read.state !== 'done') return `<section>${head}</section>`;
  const byId = new Map(read.findings.map((item) => [item.finding_id, item]));
  const basis = byId.get(params.get('correct')) ?? null;
  return `<section>${head}
    <section class="block"><h2>Recorded (${read.findings.length})</h2>
      ${read.findings.length ? read.findings.map((item) => findingCard(item, byId)).join('') : '<p class="quiet" data-key="no-findings">No finding is recorded on this case.</p>'}</section>
    <section class="block">${findingForm(basis)}</section></section>`;
}

// ---------- Save context ----------

const identitiesOf = (text) => text.split(/[\s,]+/).filter(Boolean);

function knownCases(read, extra = []) {
  const latest = [...read.handoffs].sort((one, other) => other.created_at.localeCompare(one.created_at))[0];
  const known = new Map([[caseId, view.case.scope.native_invoice_id]]);
  for (const item of latest?.open_cases ?? []) known.set(item.case_id, item.native_invoice_id);
  for (const id of extra) if (!known.has(id)) known.set(id, null);
  return [...known];
}

function contextDefaults(read, params, precedent) {
  if (precedent) return { instruction: precedent.instruction, org_id: precedent.org_id, identities: precedent.identities.join(', '),
    operation: precedent.operation, exception: precedent.exception, valid_from: toInput(precedent.valid_from),
    valid_until: toInput(precedent.valid_until), cases: [...precedent.affected_cases], grant: '', remove: [], max_amount: '', r_from: '', r_until: '' };
  const finding = read.findings.find((item) => item.finding_id === params.get('finding'));
  const agents = [...new Set(read.actions.filter((item) => item.requested.kind === 'agent').map((item) => item.requested.by))];
  const now = Date.now();
  return { instruction: finding ? finding.observed_behavior.slice(0, 400) : '', org_id: view.case.scope.org_id,
    identities: agents.join(', '), operation: 'bill.hold', exception: '', valid_from: toInput(new Date(now).toISOString()),
    valid_until: toInput(new Date(now + 24 * 3_600_000).toISOString()), cases: [caseId], grant: params.get('grant') ?? '',
    remove: [], max_amount: '', r_from: '', r_until: '' };
}

// The exact input the API gets, or the first problem with it.
function contextInput(state, read) {
  const problems = {};
  const input = { instruction: state.instruction.trim(), org_id: state.org_id.trim(), identities: identitiesOf(state.identities),
    operation: state.operation, exception: state.exception.trim(), valid_from: fromInput(state.valid_from),
    valid_until: fromInput(state.valid_until), affected_cases: [...(state.cases ?? [])] };
  if (!input.instruction) problems.instruction = 'Enter the instruction.';
  if (!ID.test(input.org_id)) problems.org_id = 'Enter one organization ID.';
  if (input.identities.length > 12) problems.identities = 'Name at most 12 identities.';
  if (!input.exception) problems.exception = 'Enter the exception, or write that there is none.';
  if (!input.valid_from) problems.valid_from = 'Enter a start time.';
  if (!input.valid_until) problems.valid_until = 'Enter an end time.';
  else if (input.valid_from && input.valid_until <= input.valid_from) problems.valid_until = 'The end must come after the start.';
  if (state.grant) {
    const grant = read.grants.find((item) => item.grant_id === state.grant);
    const restriction = { grant_id: state.grant };
    if ((state.remove ?? []).length && grant) restriction.remove_targets = [grant.allowed_targets[0]];
    if (state.max_amount !== '') {
      const amount = Number(state.max_amount);
      if (!Number.isFinite(amount) || amount < 0) problems.max_amount = 'Enter an amount in USD, or leave it empty.';
      else restriction.max_amount = amount;
    }
    for (const [name, key] of [['r_from', 'valid_from'], ['r_until', 'valid_until']]) {
      if (!state[name]) continue;
      if (fromInput(state[name])) restriction[key] = fromInput(state[name]);
      else problems[name] = 'Enter a full date and time, or leave it empty.';
    }
    input.restriction = restriction;
  }
  return { input, problems };
}

function previewBlock(preview, input) {
  if (!preview) return '';
  if (preview.state === 'loading') return '<p class="quiet" data-key="preview-state">Checking which cases this covers.</p>';
  if (preview.state === 'refused') return `<p class="alert" data-key="preview-state">Preview refused: ${mono(preview.code)}.
    ${preview.code === 'restriction_not_enforceable' ? 'A restriction can only remove the target, lower the amount limit, start later or end earlier.' : ''}</p>`;
  if (preview.state !== 'done') return '<p class="alert" data-key="preview-state">Couldn\'t load the preview. Try again.</p>';
  const { matching_cases: cases, authority_effect: effect } = preview.value;
  return `<section class="preview" data-key="preview-state" tabindex="-1" aria-labelledby="preview-title">
    <h3 id="preview-title">Preview</h3>
    <p>${input.affected_cases.length ? `Cases it names (${cases.length})` : `It names no case, so it applies to every case at ${mono(input.org_id)}. These match now (${cases.length})`}:</p>
    ${cases.length ? `<table class="calls"><thead><tr><th scope="col">Case</th><th scope="col">Invoice</th><th scope="col">Owner</th><th scope="col">Status</th><th scope="col">Revision</th></tr></thead>
      <tbody>${cases.map((item) => `<tr data-key="preview-case-${esc(item.case_id)}"><td class="mono breakable">${esc(item.case_id)}</td><td>${mono(item.native_invoice_id)}</td>
        <td>${mono(item.owner)}</td><td>${capital(item.status)}</td><td>${mono(item.revision)}</td></tr>`).join('')}</tbody></table>` : '<p class="quiet">No case matches.</p>'}
    ${effect.kind === 'none' ? `<p class="grants-nothing" data-key="preview-effect"><strong>No change to standing grants.</strong>
        ${effect.grant_id ? ` Grant ${mono(effect.grant_id)} is missing or revoked, so nothing about it changes.` : ''}</p>`
    : `<div class="enforced" data-key="preview-effect"><p><strong>Narrows grant ${mono(effect.grant_id)}</strong>, revision ${mono(effect.from_revision)} to ${mono(effect.to_revision_preview)}.</p>
      ${facts([['Targets removed', effect.targets_removed.length ? effect.targets_removed.map(mono).join(', ') : 'None'],
    ['New amount limit', `${mono(effect.max_amount)} ${mono('USD')}`],
    ['New time window', `${stamp(effect.valid_from)} to ${stamp(effect.valid_until)}`]])}</div>`}
  </section>`;
}

function contextForm(mode, read, params, precedent) {
  const key = mode === 'edit' ? `ctx:${precedent.precedent_id}` : 'ctx:new';
  forms[key] ??= contextDefaults(read, params, precedent);
  const state = forms[key];
  const { input, problems } = contextInput(state, read);
  const preview = forms[`${key}:preview`];
  const current = JSON.stringify(input);
  const ready = preview?.state === 'done' && preview.sig === current && !Object.keys(problems).length;
  const shown = forms[`${key}:errors`] ?? {};
  const error = (name) => `<p class="field-error" id="cx-${name}-error">${esc(shown[name] ?? '')}</p>`;
  const text = (name, label, max, help = '') => `<div class="field"><label for="cx-${name}">${label}</label>${help}
    <input id="cx-${name}" name="${name}" data-key="cx-${name}" maxlength="${max}" autocomplete="off" value="${value(state, name)}" aria-describedby="cx-${name}-error">${error(name)}</div>`;
  const when = (name, label) => `<div class="field"><label for="cx-${name}">${label}</label>
    <input id="cx-${name}" name="${name}" type="datetime-local" data-key="cx-${name}" value="${value(state, name)}" aria-describedby="cx-${name}-error">${error(name)}</div>`;
  const active = read.grants.filter((item) => item.status === 'active');
  const grant = active.find((item) => item.grant_id === state.grant);
  return `<form id="context-form" class="stack-form" data-state="${esc(key)}" data-mode="${mode}" novalidate data-no-enter>
    <div class="field"><label for="cx-instruction">Instruction, in your words</label>
      <textarea id="cx-instruction" name="instruction" data-key="cx-instruction" maxlength="400" rows="3" aria-describedby="cx-instruction-error">${value(state, 'instruction')}</textarea>${error('instruction')}</div>
    <div class="two">${text('org_id', 'Organization', 80)}
      <div class="field"><label for="cx-operation">Operation</label><select id="cx-operation" name="operation" data-key="cx-operation">
        ${OPERATIONS.map((item) => `<option value="${item}" ${state.operation === item ? 'selected' : ''}>${esc(capabilityWords(item))} (${item})</option>`).join('')}</select></div></div>
    ${text('identities', 'Identities it covers, separated by commas', 1700, '<p class="quiet">The defender or people whose actions this is about.</p>')}
    <div class="field"><label for="cx-exception">Exception</label>
      <textarea id="cx-exception" name="exception" data-key="cx-exception" maxlength="400" rows="2" aria-describedby="cx-exception-error">${value(state, 'exception')}</textarea>${error('exception')}</div>
    <div class="two">${when('valid_from', 'Start (UTC)')}${when('valid_until', 'End (UTC)')}</div>
    <fieldset class="field"><legend>Affected cases</legend><p class="quiet">Leave all unticked to cover every case at the organization.</p>
      ${knownCases(read, state.cases).map(([id, invoice]) => `<label class="check"><input type="checkbox" name="cases" value="${esc(id)}" data-key="cx-case-${esc(id)}"
        ${(state.cases ?? []).includes(id) ? 'checked' : ''}> <span class="mono breakable">${esc(id)}</span>${invoice ? ` ${mono(invoice)}` : ''}${id === caseId ? ' (this case)' : ''}</label>`).join('')}</fieldset>
    <fieldset class="field restriction"><legend>Narrow a standing grant (optional)</legend>
      <p class="quiet">Use this to reduce what the defender can do without approval.</p>
      <div class="field"><label for="cx-grant">Grant</label><select id="cx-grant" name="grant" data-key="cx-grant">
        <option value="">No grant change</option>${active.map((item) => `<option value="${esc(item.grant_id)}" ${state.grant === item.grant_id ? 'selected' : ''}>${esc(item.grant_id)}</option>`).join('')}</select></div>
      ${grant ? `<label class="check"><input type="checkbox" name="remove" value="target" data-key="cx-remove" ${(state.remove ?? []).length ? 'checked' : ''}>
          Remove its target ${mono(grant.allowed_targets[0])}</label>
        ${text('max_amount', `New amount limit in USD, now ${esc(grant.limit.max_amount)} (optional)`, 20)}
        <div class="two">${when('r_from', 'Start the grant later (UTC, optional)')}${when('r_until', 'End the grant earlier (UTC, optional)')}</div>` : ''}
    </fieldset>
    <div class="actions"><button type="submit" name="go" value="preview" data-key="cx-preview">Preview</button>
      ${ready ? `<button type="submit" name="go" value="save" class="primary" data-key="cx-save" ${writing === 'context' ? 'disabled' : ''}>${mode === 'edit' ? 'Save this edit' : 'Save context'}</button>`
    : `<p class="quiet" data-key="cx-save-wait" id="cx-save-wait">${preview?.state === 'done' ? 'The form changed after the preview. Preview again to save.' : 'Preview what it covers before you save.'}</p>`}</div>
    ${previewBlock(preview, input)}
  </form>`;
}

function contextScreen({ rest, params }) {
  const crumbs = ['Saved context', ...(rest[0] ? [rest[0]] : [])];
  if (!manual) return { name: 'Saved context', crumbs, html: `<div class="page narrow-page"><h1 tabindex="-1" data-start>Saved context</h1>
    <p class="lead">Saved context isn't available in the demo case.</p></div>` };
  const read = readResponse();
  const head = (title) => `${returnControl()}<h1 tabindex="-1" data-start>${title}</h1>${responseReadLine(read)}${noteLine()}`;
  if (rest[0] === 'new' || !rest[0]) {
    return { name: 'Save context', crumbs: ['Saved context', 'new'], html: `<div class="page narrow-page">${head('Save context')}
      <p class="lead">Record what's expected, who it covers and how long it applies, so it's on hand for later cases.</p>
      ${!canWrite() ? '<p class="quiet" data-key="context-readonly">Only an operator or owner can save context.</p>'
    : read.state === 'done' ? contextForm('new', read, params, null) : ''}</div>` };
  }
  const precedent = read.state === 'done' ? read.precedents.find((item) => item.precedent_id === rest[0]) : null;
  if (read.state === 'done' && !precedent) return { name: 'Saved context', crumbs, html: `<div class="page narrow-page">${head('Saved context')}
    <p data-key="context-missing">No saved context has this ID.</p></div>` };
  if (!precedent) return { name: 'Saved context', crumbs, html: `<div class="page narrow-page">${head('Saved context')}</div>` };
  const history = readHistory('precedent', precedent.precedent_id);
  const fields = [['Instruction', (item) => item.instruction], ['Organization', (item) => item.org_id], ['Identities', (item) => item.identities],
    ['Operation', (item) => item.operation], ['Exception', (item) => item.exception], ['Start', (item) => item.valid_from],
    ['End', (item) => item.valid_until], ['Affected cases', (item) => item.affected_cases], ['Status', (item) => item.status],
    ['Grant changes', (item) => item.restrictions_applied.map((one) => `${one.grant_id} r${one.from_revision}→r${one.to_revision}`)]];
  const revisions = history.state === 'done' ? history.value.revisions : [];
  const editing = params.get('edit') === '1' && canWrite() && precedent.status === 'active';
  return {
    name: 'Saved context', crumbs,
    html: `<div class="page narrow-page">${head(esc(precedent.instruction))}
      <p>${precedent.status === 'active' ? chip('Active') : chip('Revoked', 'chip-stale')} <span class="quiet">Revision ${mono(precedent.revision)}</span></p>
      ${precedent.revoked ? `<p class="alert">Revoked by ${mono(precedent.revoked.by)} at ${stamp(precedent.revoked.at)}. ${esc(precedent.revoked.reason)}</p>` : ''}
      ${facts([['Organization', mono(precedent.org_id)], ['Identities', precedent.identities.length ? precedent.identities.map(mono).join(', ') : 'None named'],
    ['Operation', `${esc(capabilityWords(precedent.operation))} ${mono(precedent.operation)}`], ['Exception', esc(precedent.exception)],
    ['Valid', `${stamp(precedent.valid_from)} to ${stamp(precedent.valid_until)}`],
    ['Affected cases', precedent.affected_cases.length ? precedent.affected_cases.map((id) => `<span class="mono breakable">${esc(id)}</span>`).join(', ') : 'Every case at the organization'],
    ['Saved by', `${mono(precedent.author)} at ${stamp(precedent.created_at)}`],
    ['Grant changes', precedent.restrictions_applied.length ? precedent.restrictions_applied.map((item) => `<a class="text-link" href="${grantLink(item.grant_id)}"
      data-key="ctx-grant-${esc(item.grant_id)}">${esc(item.grant_id)}</a> narrowed from revision ${mono(item.from_revision)} to ${mono(item.to_revision)}`).join('<br>') : 'None']])}
      ${canWrite() && precedent.status === 'active' ? `<div class="actions">${editing ? `<a class="button" href="${precedentLink(precedent.precedent_id)}" data-replace data-key="ctx-edit-stop">Stop editing</a>`
    : `<a class="button" href="${precedentLink(precedent.precedent_id)}?edit=1" data-replace data-key="ctx-edit">Edit</a>`}</div>` : ''}
      ${editing ? `<section class="block"><h2>Edit</h2><p class="quiet">Saving makes a new revision. Earlier revisions stay in the history.</p>${contextForm('edit', read, params, precedent)}</section>` : ''}
      ${canWrite() && precedent.status === 'active' && !editing ? `<section class="block"><h2>Revoke</h2>
        <form id="precedent-revoke-form" class="pause-form" data-id="${esc(precedent.precedent_id)}" novalidate data-no-enter>
          <label for="pr-reason">Reason</label><input id="pr-reason" data-key="pr-reason" maxlength="400" autocomplete="off" value="${esc(drafts.precedentRevoke ?? '')}" aria-describedby="pr-error">
          <p class="field-error" id="pr-error"></p>
          <div class="actions"><button type="submit" data-key="pr-submit" ${writing === 'precedent-revoke' ? 'disabled' : ''}>Revoke this context</button></div>
          <p class="quiet">Revoking leaves any grant change it made in place. Revise the grant to change that.</p></form></section>` : ''}
      <section class="block"><h2 data-key="history-precedent" tabindex="-1">History (${revisions.length})</h2>${historyLine(history, 'context')}
        <ol class="history">${[...revisions].reverse().map((item) => {
    const before = revisions.find((other) => other.revision === item.revision - 1);
    return `<li data-key="ctx-rev-${item.revision}"><p><strong>Revision ${item.revision}</strong>, ${esc(item.change_kind)} by ${mono(item.author)} at ${stamp(item.recorded_at)}</p>
            ${before ? diffList(before, item, fields) : '<p class="quiet">First version.</p>'}</li>`;
  }).join('')}</ol></section>
    </div>`,
  };
}

// ---------- Grant history and revision ----------

const GRANT_FIELDS = [['Target', (item) => item.allowed_targets], ['Amount limit', (item) => item.limit.max_amount],
  ['Start', (item) => item.valid_from], ['End', (item) => item.valid_until], ['Exclusions', (item) => item.exclusions],
  ['Status', (item) => item.status], ['Allowed impact', (item) => item.allowed_impact], ['Revoked', (item) => item.revoked?.reason ?? null]];

function reviseForm(grant) {
  if (!canWrite()) return '<p class="quiet" data-key="revise-readonly">Only an operator or owner can revise this grant.</p>';
  if (grant.status !== 'active') return '<p class="quiet" data-key="revise-revoked">This grant is revoked, so it can’t be revised.</p>';
  const key = `rev:${grant.grant_id}:${grant.revision}`;
  forms[key] ??= { target: grant.allowed_targets[0], max_amount: String(grant.limit.max_amount), valid_from: toInput(grant.valid_from),
    valid_until: toInput(grant.valid_until), exclusion: '' };
  const state = forms[key];
  const shown = forms[`${key}:errors`] ?? {};
  const error = (name) => `<p class="field-error" id="rv-${name}-error">${esc(shown[name] ?? '')}</p>`;
  const owner = isOwner();
  return `<form id="revise-form" class="stack-form" data-state="${esc(key)}" data-grant="${esc(grant.grant_id)}" novalidate data-no-enter>
    <p class="quiet">${owner ? 'As owner you can widen or narrow this grant.' : 'As operator you can narrow this grant: lower the limit, shorten the window or add an exclusion.'}</p>
    ${owner ? `<div class="field"><label for="rv-target">Target</label><input id="rv-target" name="target" data-key="rv-target" maxlength="220" autocomplete="off" value="${value(state, 'target')}" aria-describedby="rv-target-error">${error('target')}</div>`
    : `<div class="widen" data-key="widen-controls"><p>Widening needs the owner.</p>
        ${disabled('Raise the limit', 'owner_required', 'widen-limit')}${disabled('Extend the window', 'owner_required', 'widen-window')}${disabled('Change the target', 'owner_required', 'widen-target')}</div>`}
    <div class="field"><label for="rv-max_amount">${owner ? 'Amount limit in USD' : `Amount limit in USD, at most ${esc(grant.limit.max_amount)}`}</label>
      <input id="rv-max_amount" name="max_amount" inputmode="decimal" data-key="rv-max_amount" value="${value(state, 'max_amount')}" aria-describedby="rv-max_amount-error">${error('max_amount')}</div>
    <div class="two"><div class="field"><label for="rv-valid_from">Start (UTC)</label><input id="rv-valid_from" name="valid_from" type="datetime-local" data-key="rv-valid_from" value="${value(state, 'valid_from')}" aria-describedby="rv-valid_from-error">${error('valid_from')}</div>
      <div class="field"><label for="rv-valid_until">End (UTC)</label><input id="rv-valid_until" name="valid_until" type="datetime-local" data-key="rv-valid_until" value="${value(state, 'valid_until')}" aria-describedby="rv-valid_until-error">${error('valid_until')}</div></div>
    <div class="field"><label for="rv-exclusion">Add an exclusion code (optional)</label><input id="rv-exclusion" name="exclusion" data-key="rv-exclusion" maxlength="120" autocomplete="off" value="${value(state, 'exclusion')}" aria-describedby="rv-exclusion-error">${error('exclusion')}</div>
    <div class="actions"><button type="submit" class="primary" data-key="rv-submit" ${writing === `revise-${grant.grant_id}` ? 'disabled' : ''}>Save revision</button></div>
    <p class="quiet">Saving makes revision ${grant.revision + 1}. Holds already placed stay in place.</p>
  </form>`;
}

// The full revise input from the form, or the problems with it. An operator's widening is caught here and by the API.
function reviseInput(grant, state) {
  const problems = {};
  const amount = Number(state.max_amount);
  // The time fields show minutes. A field left as it was keeps the grant's exact time.
  const timeOf = (field, exact) => state[field] === toInput(exact) ? exact : fromInput(state[field]);
  const from = timeOf('valid_from', grant.valid_from);
  const until = timeOf('valid_until', grant.valid_until);
  const exclusion = state.exclusion.trim();
  const target = isOwner() ? state.target.trim() : grant.allowed_targets[0];
  if (!/^[a-z0-9][a-z0-9_-]{0,63}:ap:[A-Za-z0-9][A-Za-z0-9_.-]{0,139}$/.test(target)) problems.target = 'Enter one target like org-a:ap:INVOICE.';
  if (state.max_amount.trim() === '' || !Number.isFinite(amount) || amount < 0) problems.max_amount = 'Enter an amount in USD.';
  if (!from) problems.valid_from = 'Enter a start time.';
  if (!until) problems.valid_until = 'Enter an end time.';
  else if (from && until <= from) problems.valid_until = 'The end must come after the start.';
  if (exclusion && !/^[a-z][a-z0-9_]{0,119}$/.test(exclusion)) problems.exclusion = 'Use lowercase letters, numbers and underscores.';
  if (!isOwner()) {
    if (!problems.max_amount && amount > grant.limit.max_amount) problems.max_amount = 'Raising the limit widens the grant. Only the owner can do that.';
    if (from && Date.parse(from) < Date.parse(grant.valid_from)) problems.valid_from = 'Starting earlier widens the grant. Only the owner can do that.';
    if (until && Date.parse(until) > Date.parse(grant.valid_until)) problems.valid_until = 'Ending later widens the grant. Only the owner can do that.';
  }
  const exclusions = exclusion && !grant.exclusions.includes(exclusion) ? [...grant.exclusions, exclusion] : [...grant.exclusions];
  const { v: _v, lab_id: _l, revision, status: _s, grant_owner: _o, revoked: _r, created_at: _c, updated_at: _u, ...policy } = grant;
  const input = { ...policy, kind: 'revise_grant', expected_revision: revision, allowed_targets: [target], exclusions,
    limit: { ...grant.limit, max_amount: amount }, valid_from: from, valid_until: until };
  const same = target === grant.allowed_targets[0] && amount === grant.limit.max_amount && from === grant.valid_from
    && until === grant.valid_until && exclusions.length === grant.exclusions.length;
  if (same && !Object.keys(problems).length) problems.max_amount = 'Nothing changed. Change a field to make a revision.';
  return { input, problems };
}

function grantScreen(id) {
  const crumbs = ['Authority', id];
  if (!manual) return { name: 'Grant', crumbs, html: `<div class="page narrow-page"><h1 tabindex="-1" data-start>Grant <span class="mono breakable">${esc(id)}</span></h1>
    <p class="lead">Standing grants aren't available in the demo case.</p></div>` };
  const read = readResponse();
  const grant = read.state === 'done' ? read.grants.find((item) => item.grant_id === id) : null;
  const head = `${returnControl()}<h1 tabindex="-1" data-start>Grant <span class="mono breakable">${esc(id)}</span></h1>${responseReadLine(read)}${noteLine()}`;
  if (!grant) return { name: 'Grant', crumbs, html: `<div class="page narrow-page">${head}
    ${read.state === 'done' ? '<p data-key="grant-missing">No grant has this ID.</p>' : ''}</div>` };
  const history = readHistory('grant', id);
  const revisions = history.state === 'done' ? history.value.revisions : [];
  return {
    name: 'Grant', crumbs,
    html: `<div class="page narrow-page">${head}
      <p>${grantState(grant)} <span class="quiet">Revision ${mono(grant.revision)}. Owner ${mono(grant.grant_owner)}.</span></p>
      ${facts([['Action', mono(grant.action)], ['Target', grant.allowed_targets.map(mono).join(', ')],
    ['Amount limit', `${mono(grant.limit.max_amount)} ${mono(grant.limit.currency)}, at most ${grant.limit.max_targets} invoice`],
    ['Valid', `${stamp(grant.valid_from)} to ${stamp(grant.valid_until)}`], ['Exclusions', grant.exclusions.map(mono).join(', ')],
    ['Allowed impact', esc(grant.allowed_impact)]])}
      <p><a class="text-link" href="#/context/new?grant=${encodeURIComponent(id)}" data-key="grant-context">Save context that narrows this grant</a></p>
      <section class="block"><h2>Revise</h2>${reviseForm(grant)}</section>
      <section class="block"><h2 data-key="history-grant" tabindex="-1">History (${revisions.length})</h2>${historyLine(history, 'grant')}
        <ol class="history">${[...revisions].reverse().map((item) => {
    const before = revisions.find((other) => other.revision === item.revision - 1);
    return `<li data-key="grant-rev-${item.revision}"><p><strong>Revision ${item.revision}</strong>, ${esc(item.change_kind)} by ${mono(item.author)} at ${stamp(item.recorded_at)}</p>
            ${before ? diffList(before.grant, item.grant, GRANT_FIELDS) : `<p class="quiet">First version: ${mono(item.grant.allowed_targets[0])}, up to ${mono(item.grant.limit.max_amount)} USD.</p>`}</li>`;
  }).join('')}</ol></section>
    </div>`,
  };
}

function precedentsBlock(read) {
  return `<section class="block"><div class="title-line"><h2>Saved context (${read.precedents.length})</h2>
      ${canWrite() ? '<a class="button" href="#/context/new?from=authority" data-key="authority-context">Save context</a>' : ''}</div>
    <p class="quiet">Expected activity, used as guidance on later cases.</p>
    ${read.precedents.length ? `<ul class="plain-list context-list">${read.precedents.map((item) => `<li data-key="precedent-${esc(item.precedent_id)}">
      ${item.status === 'active' ? chip('Active') : chip('Revoked', 'chip-stale')}
      <a class="text-link" href="${precedentLink(item.precedent_id)}" data-key="precedent-link-${esc(item.precedent_id)}">${esc(item.instruction)}</a>
      <span class="quiet">${mono(item.operation)} at ${mono(item.org_id)}, revision ${item.revision}, until ${stamp(item.valid_until)}.</span></li>`).join('')}</ul>`
    : '<p class="quiet">No context is saved.</p>'}</section>`;
}

// ---------- Shift handoff ----------

const handoffLink = (id) => `#/handoffs/${encodeURIComponent(id)}`;
const newestFirst = (list) => [...list].sort((one, other) => other.created_at.localeCompare(one.created_at));
const ackChip = (item) => item.acknowledged ? chip('Acknowledged') : chip(`Waiting for ${item.receiver_principal_id}`, 'chip-open');

function handoffForm() {
  if (!canWrite()) return '<p class="quiet" data-key="handoff-readonly">Only an operator or owner can leave a handoff.</p>';
  const state = forms.handoff ?? {};
  const shown = forms['handoff:errors'] ?? {};
  return `<form id="handoff-form" class="stack-form" data-state="handoff" novalidate data-no-enter>
    <div class="field"><label for="hd-receiver">Who takes over next</label>
      <input id="hd-receiver" name="receiver" data-key="hd-receiver" maxlength="80" autocomplete="off" value="${value(state, 'receiver')}" aria-describedby="hd-receiver-error">
      <p class="field-error" id="hd-receiver-error">${esc(shown.receiver ?? '')}</p></div>
    <div class="field"><label for="hd-notes">Notes: the risk that is still open and the next step</label>
      <textarea id="hd-notes" name="notes" data-key="hd-notes" maxlength="2000" rows="4" aria-describedby="hd-notes-error">${value(state, 'notes')}</textarea>
      <p class="field-error" id="hd-notes-error">${esc(shown.notes ?? '')}</p></div>
    <div class="actions"><button type="submit" class="primary" data-key="hd-submit" ${writing === 'handoff' ? 'disabled' : ''}>Record handoff</button></div>
    <p class="quiet">Includes your notes and the current open cases, pending decisions, pauses, active grants and payment reconciliations.</p>
  </form>`;
}

function snapshotBlock(item) {
  const table = (heads, rows) => `<table class="calls"><thead><tr>${heads.map((head) => `<th scope="col">${head}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
  const none = (what) => `<p class="quiet">No ${what}.</p>`;
  const pauses = [...(item.pauses.global ? [['Whole lab', item.pauses.global]] : []), ...item.pauses.cases.map((pause) => [`Case ${pause.case_id}`, pause])];
  return `<section class="block"><h2>Open cases (${item.open_cases.length})</h2>
      ${item.open_cases.length ? table(['Case', 'Invoice', 'Owner', 'Revision', 'Opened'], item.open_cases.map((one) => `<tr>
        <td class="mono breakable">${esc(one.case_id)}</td><td>${mono(one.native_invoice_id)}</td><td>${mono(one.owner)}</td><td>${mono(one.revision)}</td><td>${stamp(one.opened_at)}</td></tr>`).join('')) : none('open case')}</section>
    <section class="block"><h2>Waiting decisions (${item.waiting_decisions.length})</h2>
      ${item.waiting_decisions.length ? table(['Action', 'Case', 'What', 'Requested'], item.waiting_decisions.map((one) => `<tr>
        <td class="mono breakable">${esc(one.action_id)}</td><td class="mono breakable">${esc(one.case_id)}</td><td>${esc(capabilityWords(one.capability))}</td>
        <td>${mono(one.requested_by)} at ${stamp(one.requested_at)}</td></tr>`).join('')) : none('waiting decision')}</section>
    <section class="block"><h2>Pauses (${pauses.length})</h2>
      ${pauses.length ? `<ul class="plain-list">${pauses.map(([where, pause]) => `<li>${esc(where)}: paused by ${mono(pause.paused_by)} at ${stamp(pause.paused_at)}. ${esc(pause.reason)}</li>`).join('')}</ul>` : none('pause')}</section>
    <section class="block"><h2>Active grants (${item.active_grants.length})</h2>
      ${item.active_grants.length ? table(['Grant', 'Target', 'Limit', 'Until'], item.active_grants.map((one) => `<tr>
        <td class="mono breakable">${esc(one.grant_id)} r${one.revision}</td><td>${one.allowed_targets.map(mono).join(', ')}</td>
        <td>${mono(one.limit.max_amount)} ${mono(one.limit.currency)}</td><td>${stamp(one.valid_until)}</td></tr>`).join('')) : none('active grant')}</section>
    <section class="block"><h2>Open payment reconciliations (${item.unresolved_reconciliations.length})</h2>
      ${item.unresolved_reconciliations.length ? table(['Payment', 'Case', 'Amount', 'State', 'Updated'], item.unresolved_reconciliations.map((one) => `<tr>
        <td class="mono breakable">${esc(one.business_payment_ref)}</td><td class="mono breakable">${one.case_id ? esc(one.case_id) : 'None'}</td>
        <td>${mono((one.amount_minor / 100).toFixed(2))} ${mono(one.currency)}</td>
        <td>${mono(one.workflow_status)}${one.reconciliation_reason ? `<br><span class="quiet mono">${esc(one.reconciliation_reason)}</span>` : ''}</td><td>${stamp(one.updated_at)}</td></tr>`).join('')) : none('open reconciliation')}</section>`;
}

function handoffsScreen({ rest }) {
  const crumbs = ['Handoffs', ...(rest[0] ? [rest[0]] : [])];
  if (!manual) return { name: 'Handoffs', crumbs, html: `<div class="page narrow-page"><h1 tabindex="-1" data-start>Handoffs</h1>
    <p class="lead">Handoffs aren't available in the demo case.</p></div>` };
  const read = readResponse();
  const head = (title) => `${returnControl()}<h1 tabindex="-1" data-start>${title}</h1>${responseReadLine(read)}${noteLine()}`;
  if (rest[0]) {
    const item = read.state === 'done' ? read.handoffs.find((one) => one.handoff_id === rest[0]) : null;
    if (!item) return { name: 'Handoff', crumbs, html: `<div class="page narrow-page">${head('Handoff')}
      ${read.state === 'done' ? '<p data-key="handoff-missing">No handoff has this ID.</p>' : ''}</div>` };
    const mine = item.receiver_principal_id === who.principal_id;
    return {
      name: 'Handoff', crumbs,
      html: `<div class="page narrow-page">${head(`Handoff from ${esc(item.created_by)} to ${esc(item.receiver_principal_id)}`)}
        <p>${ackChip(item)} <span class="quiet">Lab status at ${stamp(item.created_at)}</span></p>
        <section class="block"><h2>Notes</h2><blockquote data-key="handoff-notes">${esc(item.notes)}</blockquote></section>
        ${item.acknowledged ? `<p class="takeover" data-key="handoff-ack">Acknowledged by ${mono(item.acknowledgement.acknowledged_by)} at ${stamp(item.acknowledgement.acknowledged_at)}. This handoff is read-only now.</p>`
    : mine && canWrite() ? `<form id="ack-form" data-id="${esc(item.handoff_id)}" novalidate><div class="actions">
          <button type="submit" class="primary" data-key="ack-submit" ${writing === 'ack' ? 'disabled' : ''}>Acknowledge handoff</button></div>
          <p class="quiet">Acknowledge once you've read it and are ready to take the shift.</p></form>`
      : `<p class="quiet" data-key="handoff-waiting">Only ${mono(item.receiver_principal_id)} can acknowledge it.</p>`}
        ${snapshotBlock(item)}
      </div>`,
    };
  }
  const list = read.state === 'done' ? newestFirst(read.handoffs) : [];
  return {
    name: 'Handoffs', crumbs,
    html: `<div class="page narrow-page">${head('Handoffs')}
      <section class="block"><h2>Leave a handoff</h2>${handoffForm()}</section>
      <section class="block"><h2>Recorded (${list.length})</h2>
        ${list.length ? `<ul class="plain-list handoff-list" data-arrows>${list.map((item) => `<li>${ackChip(item)}
          <a class="text-link" href="${handoffLink(item.handoff_id)}" data-key="handoff-${esc(item.handoff_id)}">From ${esc(item.created_by)} to ${esc(item.receiver_principal_id)}</a>
          <span class="quiet">at ${stamp(item.created_at)}. ${item.open_cases.length} open cases, ${item.waiting_decisions.length} waiting decisions.</span></li>`).join('')}</ul>`
    : read.state === 'done' ? '<p class="quiet">No handoff is recorded.</p>' : ''}</section>
    </div>`,
  };
}

// Shown once the response state has been read on another screen. Shift itself starts no extra reads.
function shiftHandoff() {
  if (!manual || response?.state !== 'done') return '';
  const read = response;
  const item = newestFirst(read.handoffs).find((one) => one.receiver_principal_id === who.principal_id);
  return `<section class="side"><h2>Handoff for you</h2>${item ? `<p>${ackChip(item)}</p>
    <p>From ${mono(item.created_by)} at ${stamp(item.created_at)}.</p><blockquote>${esc(item.notes)}</blockquote>
    <p><a class="text-link" href="${handoffLink(item.handoff_id)}" data-key="shift-handoff">Open handoff</a></p>` : '<p class="quiet">No handoff is addressed to you.</p>'}</section>`;
}

// ---------- Private chat: a 408px overlay and a full-screen view of the same thread ----------

// The topic changes only when the analyst picks a new one. A refresh never moves an unsent draft.
const chat = { open: false, scope: null, pick: null, read: null, back: null, note: '' };

function chatScope() {
  chat.scope ??= caseId;
  return chat.scope;
}

function scopeLabel(ref) {
  if (ref === caseId) return `This case <span class="mono breakable">${esc(caseId)}</span>`;
  const action = response?.actions?.find((item) => item.action_id === ref);
  return action ? `${esc(capabilityWords(action.request.capability))} <span class="mono breakable">${esc(ref)}</span>` : mono(ref);
}

function readChat() {
  if (!manual || phase !== 'ready') return;
  chat.read?.stop.abort();
  const ref = chatScope();
  const mine = chat.read = { state: chat.read?.state === 'done' && chat.read.ref === ref ? 'done' : 'loading', ref,
    messages: chat.read?.ref === ref ? chat.read.messages : [], stop: new AbortController() };
  manual.conversation(caseId, ref, mine.stop.signal).then((reply) => {
    if (chat.read !== mine) return;
    Object.assign(mine, reply.ok ? { state: 'done', messages: reply.value.messages } : { state: 'failed', kind: reply.kind },
      { at: new Date().toISOString() });
    const draft = reply.ok && reply.value.draft;
    if (draft) adoptDrafts([{ object_kind: 'chat', object_ref: draft.object_ref, body: draft.body, base_revision: draft.base_revision,
      draft_revision: draft.draft_revision, updated_at: draft.updated_at }]);
    paintChat();
    if (parse(location.hash).screen === 'conversation') repaint('chat-title');
  });
}

function chatPanel(full) {
  const ref = chatScope();
  const read = chat.read?.ref === ref ? chat.read : null;
  const messages = read?.messages ?? [];
  const shown = full ? messages : messages.slice(-6);
  const options = [caseId, ...(response?.actions ?? []).map((item) => item.action_id)];
  const pick = chat.pick ?? ref;
  const text = keptDraft('chat', ref)?.body.text ?? '';
  return `<div class="chat-head"><h2 id="chat-title" tabindex="-1" data-key="chat-title">Messages</h2>
      ${full ? '' : `<a class="button" href="#/conversation" data-key="chat-full">Full screen</a>
      <button type="button" class="icon-button" data-action="chat-close" data-key="chat-close" aria-label="Close messages" title="Close messages (Escape)">×</button>`}</div>
    <p class="private-line" data-key="chat-private">Only you can see this thread.</p>
    <p class="chip-line">About <span class="object-chip" data-key="chat-object">${scopeLabel(ref)}</span></p>
    <form id="scope-form" class="scope-form" novalidate>
      <label for="chat-scope">Talk about</label>
      <select id="chat-scope" data-key="chat-scope">${options.map((item) => `<option value="${esc(item)}" ${item === pick ? 'selected' : ''}>${item === caseId ? 'This case' : esc(item)}</option>`).join('')}</select>
      <button type="submit" data-key="chat-scope-apply">Change topic</button>
    </form>
    ${chat.note ? `<p class="note" data-key="chat-note" role="status">${chat.note}</p>` : ''}
    ${!read || read.state === 'loading' ? '<p class="quiet" data-key="chat-read">Loading messages.</p>'
    : read.state === 'failed' ? `<p class="alert" data-key="chat-read">Couldn't load messages at ${clockTime(read.at)}. ${problem({ kind: read.kind, what: 'your messages' })}</p>` : ''}
    ${read?.state === 'done' ? (shown.length ? `<ol class="messages" data-key="chat-messages">${messages.length > shown.length ? `<li class="quiet">${messages.length - shown.length} earlier messages are in the full-screen view.</li>` : ''}
      ${shown.map((item) => `<li data-key="msg-${esc(item.message_id)}"><p class="msg-meta">${mono(item.author_id)} at ${clockTime(item.created_at)}</p>
        <p class="msg-body">${esc(item.body)}</p>${item.object_ref ? `<a class="object-link" href="${item.object_ref === caseId ? links.investigation('response') : actionLink(item.object_ref)}"
          data-key="msg-ref-${esc(item.message_id)}">About ${scopeLabel(item.object_ref)}</a>` : ''}</li>`).join('')}</ol>`
      : '<p class="quiet" data-key="chat-empty">No messages about this yet.</p>') : ''}
    ${canWrite() ? `<form id="chat-form" novalidate>
      <label for="chat-body">Message</label>
      <textarea id="chat-body" data-key="chat-body" maxlength="2000" rows="${full ? 5 : 3}" aria-describedby="chat-error">${esc(text)}</textarea>
      <p class="field-error" id="chat-error"></p>
      ${changedNote('chat', ref, view.case.revision, 'chat')}
      ${draftLine('chat', ref)}
      <div class="actions"><button type="submit" class="primary" data-key="chat-send" ${chat.sending ? 'disabled' : ''}>Send</button></div>
      <p class="quiet">Approvals are made on the case, under Response.</p></form>`
    : '<p class="quiet" data-key="chat-readonly">Only an operator or owner can send messages.</p>'}`;
}

let chatHtml = '';
function paintChat() {
  const box = $('#chat');
  const hidden = !chat.open || phase !== 'ready' || parse(location.hash).screen === 'conversation';
  if (hidden) {
    box.hidden = true;
    box.innerHTML = chatHtml = '';
    return;
  }
  const html = chatPanel(false);
  box.hidden = false;
  if (html === chatHtml) return;
  const active = box.contains(document.activeElement) ? document.activeElement : null;
  const key = active?.closest('[data-key]')?.dataset.key;
  const caret = active?.matches('textarea, input') ? [active.selectionStart, active.selectionEnd] : null;
  box.innerHTML = chatHtml = html;
  const again = key && box.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (again) {
    again.focus({ preventScroll: true });
    if (caret && again.matches('textarea, input')) again.setSelectionRange(...caret);
  }
  paintDraftStatus();
}

function openChat(fromButton = false) {
  // Offline there is no thread. The button goes to the page that says so; the shortcut does nothing.
  if (!manual) {
    if (fromButton) go('#/conversation');
    return;
  }
  if (phase !== 'ready') return;
  if (parse(location.hash).screen === 'conversation') return $('#chat-body')?.focus();
  if (!chat.open) chat.back = document.activeElement?.closest('[data-key]')?.dataset.key ?? null;
  chat.open = true;
  readResponse();
  readChat();
  paintChat();
  ($('#chat #chat-body') ?? $('#chat-title')).focus();
}

function closeChat(restore = true) {
  const inside = $('#chat').contains(document.activeElement);
  chat.open = false;
  paintChat();
  if (restore || inside) (findKey(chat.back) ?? main).focus();
}

function conversationScreen() {
  const crumbs = ['Messages'];
  if (!manual) return { name: 'Messages', crumbs, html: `<div class="page narrow-page"><h1 tabindex="-1" data-start>Messages</h1>
    <p class="lead">Messages aren't available in the demo case.</p></div>` };
  readResponse();
  if (!chat.read) readChat();
  return { name: 'Messages', crumbs, html: `<div class="page narrow-page">${returnControl()}
    <h1 class="sr" tabindex="-1" data-start>Messages</h1><section class="chat chat-full">${chatPanel(true)}</section></div>` };
}

const screens = { shift: shiftScreen, queue: queueScreen, cases: caseScreen, search: searchScreen, entities: entityScreen,
  authority: (route) => route.rest[0] === 'grants' && route.rest[1] ? grantScreen(route.rest[1]) : authorityScreen(route),
  coverage: coverageScreen, context: contextScreen, handoffs: handoffsScreen, conversation: conversationScreen };

// The page ships with the fixture's rail links and names. In the browser test, these come from
// the API, and until it answers the links that need a case lead nowhere.
function showSource() {
  const ready = phase === 'ready';
  const targets = { investigation: ready && links.investigation(), evidence: ready && links.investigation('evidence'),
    entity: ready && links.entity };
  for (const [name, href] of Object.entries(targets)) {
    const link = $(`[data-nav="${name}"]`);
    if (href) link.setAttribute('href', href);
    else link.removeAttribute('href');
  }
  const person = who?.role ? `<span class="mono">${esc(who.principal_id)}</span><br>${capital(who.role)}` : 'Not loaded';
  $('.rail-person').innerHTML = person;
  $('.top-facts .mono').textContent = who?.lab_id ?? 'not loaded';
}

function render() {
  const route = parse(location.hash);
  if (manual) showSource();
  const screen = phase !== 'ready' ? waitingScreen()
    : (Object.hasOwn(screens, route.screen) ? screens[route.screen] : missingScreen)(route);
  main.innerHTML = screen.html;
  document.title = `${screen.name} | ARES console`;
  $('#crumbs').innerHTML = screen.crumbs.map((part, index) => index ? mono(part) : `<span>${esc(part)}</span>`)
    .join('<span class="slash" aria-hidden="true">/</span>');

  paintChat();
  paintDraftStatus();
  const active = route.screen === 'cases' ? (route.params.get('tab') === 'evidence' ? 'evidence' : 'investigation')
    : route.screen === 'entities' ? 'entity' : route.screen === 'context' ? 'authority' : route.screen;
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const link of document.querySelectorAll('[data-nav="search"], .find')) link.href = links.search(lastSearch);

  const ready = phase === 'ready';
  const readState = !ready ? (reading ? 'Loading' : 'Not loaded')
    : `${reading ? 'Refreshing. ' : failure ? "Couldn't refresh. " : historyBehind() ? 'Out of date. ' : ''}Updated ${clockTime(readAt)}`;
  $('#strip').innerHTML = `${chip(words.source)}
    <span class="strip-detail">${words.strip}</span>
    <span class="strip-counts">${ready ? `<a href="${links.queue('open')}" data-key="count-open">Open ${mono(isOpen() ? 1 : 0)}</a>
    <a href="${links.queue('mine')}" data-key="count-mine">Yours ${mono(isMine() ? 1 : 0)}</a>` : ''}</span>
    <span class="strip-read">${readState}
    <button type="button" data-action="read" data-key="read">Refresh</button></span>`;
}

// ---------- Actions ----------

function showError(field, error, message) {
  error.textContent = message;
  if (message) field.setAttribute('aria-invalid', 'true');
  else field.removeAttribute('aria-invalid');
}

function announce(message) {
  $('#announce').textContent = '';
  requestAnimationFrame(() => { $('#announce').textContent = message; });
}

const actions = {
  skip: () => main.focus(),
  return: goBack,
  find: () => go(links.search(lastSearch), { focus: 'f-native_invoice_id' }),
  'close-preview': () => go(links.queue(parse(location.hash).params.get('view') ?? 'open'),
    { replace: true, focus: `row-${caseId}` }),
  jump() {
    const heading = $('[data-key="sheet"]') ?? $('[data-key="disposition"]');
    heading.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
  },
  inspect() {
    inspectorOpen = !inspectorOpen;
    refresh('inspect');
  },
  read() {
    if (manual) {
      // A read that overlaps the write could show the case from before it.
      if (outstanding?.phase === 'sending') announce('Your decision is still being sent. Stop waiting to refresh the case.');
      else load();
      return;
    }
    const before = view.case.revision;
    readCase();
    demoNote = '';
    refresh('read');
    announce(before === view.case.revision ? `No changes. The case is at revision ${before}.`
      : `The case is now at revision ${view.case.revision}.`);
  },
  check: () => load({ evidence: false }),
  retry: () => send(),
  stop: () => sendStop.abort(),
  'response-again'() {
    readResponse(true);
    responseNote = '';
    refresh('response-read');
  },
  recheck() {
    const id = clickedTarget?.dataset.id;
    const action = response?.actions?.find((item) => item.action_id === id);
    if (!action) return;
    responseWrite(`recheck-${id}`, () => manual.recheck(action), (value) =>
      `Rechecked at ${clockTime(value.recheck.last_checked_at ?? value.updated_at)}. Result: ${mono(value.recheck.last_result)}.`);
  },
  enable() {
    const grant = response?.grants?.find((item) => item.grant_id === clickedTarget?.dataset.id);
    if (!grant || !isOwner()) return;
    const { v, lab_id: _lab, revision, status: _s, grant_owner: _o, revoked: _r, created_at: _c, updated_at: _u, ...policy } = grant;
    const now = Date.now();
    responseWrite(`enable-${grant.grant_id}`, () => manual.changeAuthority({ ...policy, kind: 'enable_grant', expected_revision: revision,
      valid_from: new Date(now).toISOString(), valid_until: new Date(now + 4 * 3_600_000).toISOString() }),
    (value) => `Grant ${mono(value.grant_id)} is active again at revision ${mono(value.revision)}, until ${stamp(value.valid_until)}.`);
  },
  chat: () => openChat(true),
  'chat-close': () => closeChat(),
  // Keeps the draft text and moves its starting point to the object as it is now.
  rebase() {
    const { kind, ref, current } = clickedTarget.dataset;
    const item = keptDraft(kind, ref);
    if (!item || !canWrite()) return;
    Object.assign(item, { base: Number(current), dirty: true });
    flushDraft(keptKey(kind, ref));
    if (kind === 'chat') paintChat();
    refresh(kind === 'chat' ? null : kind === 'finding' ? 'fd-subject' : 'sheet-reason');
  },
  'show-finding'() {
    const card = findKey(`finding-${clickedTarget.dataset.id}`);
    if (!card) return;
    card.scrollIntoView({ block: 'start' });
    card.focus({ preventScroll: true });
  },
  'coverage-again'() {
    const { rest } = parse(location.hash);
    if (rest.length === 3) readTechnique(rest[0], readablePart(rest[2]), true);
    else readCoverage(true);
    refresh('coverage-read');
  },
  'search-again'() {
    search?.stop.abort();
    search = null;
    refresh('results');
  },
  async review() {
    if (manual) {
      const from = history.state?.n;
      const hash = location.hash;
      // Stay put if the read failed or the analyst has moved on.
      if (!await load({ evidence: false }) || history.state?.n !== from || location.hash !== hash) return;
    }
    go(links.investigation('timeline'), { replace: true, focus: 'timeline' });
  },
  async copy() {
    const field = $('#saved-draft');
    const status = $('#copy-status');
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = 'Draft copied.';
    } catch {
      field.focus();
      field.select();
      status.textContent = "Couldn't copy automatically. The draft is selected so you can copy it.";
    }
  },
  discard() {
    const dialog = $('#discard');
    dialog.returnValue = '';
    dialog.showModal();
  },
  simulate() {
    const result = store.resolve('simulated-elsewhere', view.case.revision, 'routine_dispute', 'Simulated change made from the demo controls.');
    demoNote = result.status === 200
      ? `Change simulated. This view still shows revision ${view.case.revision}.`
      : 'The case has already changed. Record your disposition or refresh to see it.';
    refresh('demo-note');
  },
  reset() {
    store.reset();
    readCase();
    keptOpen = null;
    choice = null; // a fresh case never inherits a conclusion; a kept draft stays readable until a disposition is chosen
    demoNote = 'Case reset to revision 0. Your draft is kept.';
    refresh('demo-note');
  },
};

document.addEventListener('click', (event) => {
  const target = event.target.closest('a, button');
  if (!target || event.defaultPrevented) return;
  // Leave new-tab and new-window clicks to the browser.
  if (target.matches('a') && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
  clickedKey = target.dataset.key ?? null;
  clickedTarget = target;
  const action = target.dataset.action;
  if (action) {
    event.preventDefault();
    actions[action]();
  } else if (target.matches('a[data-replace]')) {
    event.preventDefault();
    go(target.getAttribute('href'), { replace: true, focus: clickedKey });
  } else if (target.matches('a[href^="#/"]')) {
    event.preventDefault();
    const hash = target.getAttribute('href');
    if (hash !== location.hash) go(hash);
  }
});

// A click matters only until focus moves. Some browsers don't focus a clicked link, so it is tracked separately.
document.addEventListener('focusin', () => { clickedKey = null; });

document.addEventListener('change', (event) => {
  keepForm(event.target);
  // Picking a grant shows the narrowing fields for it.
  if (event.target.id === 'cx-grant') {
    refresh('cx-grant');
    return;
  }
  if (event.target.name === 'sheet-choice') {
    drafts.choice = event.target.value;
    refresh(`sheet-${drafts.choice}`);
    return;
  }
  if (event.target.name !== 'choice') return;
  choice = event.target.value;
  if (isDisposition(choice) && draft) setDraft(draft);
  refresh(`choice-${choice}`);
});

document.addEventListener('input', (event) => {
  // Typed reasons survive a redraw after a read.
  const { id, value } = event.target;
  keepForm(event.target);
  if (id === 'sheet-reason') {
    drafts.sheet = value;
    const action = response?.actions?.find((item) => item.action_id === drafts.sheetFor);
    if (action) noteDraft('action_decision', action.action_id, { reason: value }, action.revision);
  } else if (id === 'release-reason') drafts.release = value;
  else if (id === 'pause-reason') drafts.pause = value;
  else if (id === 'takeover-reason') drafts.takeover = value;
  else if (id === 'pr-reason') drafts.precedentRevoke = value;
  else if (id === 'chat-body') noteDraft('chat', chatScope(), { text: value }, view.case.revision);
  else if (id.startsWith('revoke-')) drafts.revoke[id.slice('revoke-'.length)] = value;
  if (id !== 'reason') return;
  setDraft(event.target.value);
  $('#draft-status').textContent = draftStatus();
  $('#reason-count').textContent = `${draft.length}/${REASON_MAX}`;
  showError(event.target, $('#reason-error'), '');
});

// Points the current history entry at one action without adding an entry.
function stayOn(actionId) {
  history.replaceState(history.state, '', actionLink(actionId));
  trail[at].hash = location.hash;
  saveTrail();
}

// Bounded response forms. Each needs a reason, and only its button sends it.
function responseSubmit(event) {
  const form = event.target;
  const need = (field, error, text) => {
    if (text.trim()) return false;
    showError(field, error, 'Enter a reason.');
    field.focus();
    return true;
  };
  if (form.id === 'decision-form') {
    const action = response?.actions?.find((item) => item.action_id === drafts.sheetFor);
    if (!action || !drafts.choice || need($('#sheet-reason'), $('#sheet-error'), drafts.sheet)) return;
    const choice = drafts.choice;
    const reason = drafts.sheet.trim().slice(0, 400);
    if (choice === 'takeover') {
      // Takeover is its own route: it pauses the case and assigns it, and never claims to undo an in-flight call.
      responseWrite(`decide-${action.action_id}`, () => manual.takeOver(caseId, {
        expected_revision: view.case.revision, kind: 'takeover', reason,
      }), () => {
        Object.assign(drafts, { sheet: '', choice: null });
        clearDraft('action_decision', action.action_id, action.revision);
        stayOn(action.action_id);
        load({ evidence: false });
        return 'You now own this case. Its automated actions are paused; any already sent can\'t be recalled.';
      });
      return;
    }
    responseWrite(`decide-${action.action_id}`, () => manual.decideAction(action, choice === 'approve' ? 'approve' : 'decline',
      reason), (value) => {
      Object.assign(drafts, { sheet: '', choice: null });
      clearDraft('action_decision', action.action_id, value.revision);
      // The sheet stays on this action so its in-flight status stays in view.
      stayOn(action.action_id);
      return `${choice === 'approve' ? 'Approved once' : 'Declined'}. The action is now ${esc(STATUS_WORDS[value.status].toLowerCase())}.`;
    });
  } else if (form.id === 'release-form') {
    const hold = response?.actions?.find((item) => item.action_id === event.submitter?.dataset.id);
    const target = hold && confirmedHold(hold);
    if (!target || need($('#release-reason'), $('#release-error'), drafts.release)) return;
    const name = target.invoice_name;
    responseWrite(`release-${hold.action_id}`, () => manual.requestAction(caseId, {
      expected_case_revision: view.case.revision, capability: 'bill.release', target_ref: target.target_ref,
      hold_action_id: hold.action_id, peer_ref: hold.request.peer_ref, expected_target_revision: target.readback.modified_at,
      purpose: drafts.release.trim(), expected_effect: RELEASE_TEXT.expected_effect(name), impact: RELEASE_TEXT.impact,
      undo: RELEASE_TEXT.undo, no_reply: RELEASE_TEXT.no_reply, recheck_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    }), (value) => {
      drafts.release = '';
      // The sheet moves to the new request, which waits for a decision.
      stayOn(value.action_id);
      return `Release requested. It is ${esc(STATUS_WORDS[value.status].toLowerCase())}${value.reason ? ` (${mono(value.reason)})` : ''}.`;
    });
  } else if (form.id === 'pause-form') {
    const [kind, scope] = (event.submitter?.value ?? '').split(':');
    if (!['pause', 'resume'].includes(kind) || need($('#pause-reason'), $('#pause-error'), drafts.pause)) return;
    responseWrite(`pause-${kind}-${scope}`, () => manual.changePause({ kind, scope, ...(scope === 'case' ? { case_id: caseId } : {}),
      reason: drafts.pause.trim() }), () => {
      drafts.pause = '';
      return `${kind === 'pause' ? 'Paused' : 'Resumed'} automated actions ${scope === 'case' ? 'on this case' : 'across the lab'}.${kind === 'pause' ? ' Any already sent can\'t be recalled.' : ''}`;
    });
  } else if (form.matches('.revoke-form')) {
    const grant = response?.grants?.find((item) => item.grant_id === form.dataset.grant);
    const text = drafts.revoke[form.dataset.grant] ?? '';
    if (!grant || need(form.querySelector('input'), form.querySelector('.field-error'), text)) return;
    responseWrite(`revoke-${grant.grant_id}`, () => manual.changeAuthority({ kind: 'revoke_grant', expected_revision: grant.revision,
      grant_id: grant.grant_id, reason: text.trim() }), (value) => {
      delete drafts.revoke[grant.grant_id];
      return `Grant ${mono(value.grant_id)} is revoked. New holds under it will be refused.`;
    });
  } else return false;
  return true;
}

const P10_FORMS = ['takeover-form', 'finding-form', 'context-form', 'precedent-revoke-form', 'revise-form', 'handoff-form', 'ack-form', 'chat-form'];

function fieldErrors(form, prefix, problems) {
  let first = null;
  for (const field of form.querySelectorAll('[id]')) {
    const error = document.getElementById(`${field.id}-error`);
    if (!field.id.startsWith(prefix) || !error) continue;
    const message = problems[field.id.slice(prefix.length)] ?? '';
    showError(field, error, message);
    if (message) first ??= field;
  }
  first?.focus();
  return Boolean(first);
}

// The P10 writes. Each sends only from its own button and never retries by itself.
function p10Submit(event) {
  const form = event.target;
  const need = (field, error, text) => {
    if (text.trim()) return false;
    showError(field, error, 'Enter a reason.');
    field.focus();
    return true;
  };
  if (form.id === 'takeover-form') {
    const reason = (drafts.takeover ?? '').trim();
    if (need($('#takeover-reason'), $('#takeover-error'), reason)) return;
    responseWrite('takeover', () => manual.takeOver(caseId, { expected_revision: view.case.revision, kind: 'takeover', reason: reason.slice(0, 400) }),
      (value) => {
        drafts.takeover = '';
        load({ evidence: false });
        return `Taken over at ${clockTime(value.takeover.recorded_at)}. You now own this case. Its automated actions are paused; any already sent can't be recalled.`;
      });
  } else if (form.id === 'finding-form') {
    const ref = form.dataset.ref;
    const corrects = form.dataset.corrects;
    const body = keptDraft('finding', ref)?.body ?? findingBody(response.findings.find((item) => item.finding_id === corrects));
    const input = { subject: (body.subject ?? '').trim(), observed_behavior: (body.observed ?? '').trim(), severity: body.severity ?? '',
      why: (body.why ?? '').trim(), contrary_evidence: (body.contrary ?? '').split('\n').map((line) => line.trim()).filter(Boolean),
      uncertainty: (body.uncertainty ?? '').trim(), evidence_refs: (body.evidence ?? '').split(',').filter(Boolean) };
    const problems = {};
    if (!input.subject) problems.subject = 'Enter a subject.';
    if (!input.observed_behavior) problems.observed = 'Say what was seen.';
    if (!SEVERITIES.includes(input.severity)) problems.severity = 'Choose a severity.';
    if (!input.why) problems.why = 'Say why it matters.';
    if (!input.uncertainty) problems.uncertainty = 'Say what is uncertain, or that nothing is.';
    if (input.contrary_evidence.length > 10 || input.contrary_evidence.some((line) => line.length > 500)) problems.contrary = 'Use at most 10 lines of 500 characters.';
    if (fieldErrors(form, 'fd-', problems)) return;
    if (!input.evidence_refs.length) {
      showError(form.querySelector('[name="evidence"]'), $('#fd-evidence-error'), 'Choose the evidence it cites.');
      form.querySelector('[name="evidence"]').focus();
      return;
    }
    responseWrite('finding', () => corrects ? manual.correctFinding(corrects, input) : manual.createFinding(caseId, input), (value) => {
      clearDraft('finding', ref, view.case.revision);
      wanted = null;
      if (corrects) history.replaceState(history.state, '', findingsLink());
      trail[at].hash = location.hash;
      saveTrail();
      return `${corrects ? 'Correction' : 'Finding'} ${mono(value.finding_id)} recorded at ${clockTime(value.recorded_at)}.${corrects ? ' The original stays as it was.' : ''}`;
    });
  } else if (form.id === 'context-form') {
    const key = form.dataset.state;
    const state = forms[key];
    const { input, problems } = contextInput(state, response);
    forms[`${key}:errors`] = problems;
    if (fieldErrors(form, 'cx-', problems)) return;
    const sig = JSON.stringify(input);
    if (event.submitter?.value === 'preview') {
      const { restriction, ...rest } = input;
      const mine = forms[`${key}:preview`] = { state: 'loading', sig };
      refresh('cx-preview');
      manual.previewPrecedent(restriction ? { ...rest, restriction } : rest).then((reply) => {
        if (forms[`${key}:preview`] !== mine) return;
        Object.assign(mine, reply.kind === 'done' ? { state: 'done', value: reply.value }
          : reply.kind === 'refused' ? { state: 'refused', code: reply.code } : { state: 'unknown' });
        repaint('preview-state');
      });
      return;
    }
    const preview = forms[`${key}:preview`];
    if (event.submitter?.value !== 'save' || preview?.state !== 'done' || preview.sig !== sig) return;
    const precedent = form.dataset.mode === 'edit' ? response.precedents.find((item) => `ctx:${item.precedent_id}` === key) : null;
    responseWrite('context', () => precedent ? manual.revisePrecedent(precedent, input) : manual.createPrecedent(input), (value) => {
      for (const name of [key, `${key}:preview`, `${key}:errors`]) delete forms[name];
      histories.delete(`precedent:${value.precedent_id}`);
      for (const item of value.restrictions_applied) histories.delete(`grant:${item.grant_id}`);
      go(precedentLink(value.precedent_id), { replace: true, focus: 'response-note' });
      return `Context ${precedent ? 'edited' : 'saved'} at revision ${mono(value.revision)}.${value.restrictions_applied.length
        ? ` Grant ${mono(value.restrictions_applied.at(-1).grant_id)} is narrowed to revision ${mono(value.restrictions_applied.at(-1).to_revision)}.` : ''}`;
    });
  } else if (form.id === 'precedent-revoke-form') {
    const precedent = response?.precedents?.find((item) => item.precedent_id === form.dataset.id);
    const reason = (drafts.precedentRevoke ?? '').trim();
    if (!precedent || need($('#pr-reason'), $('#pr-error'), reason)) return;
    responseWrite('precedent-revoke', () => manual.revokePrecedent(precedent, reason.slice(0, 400)), () => {
      drafts.precedentRevoke = '';
      histories.delete(`precedent:${precedent.precedent_id}`);
      return 'Context revoked. It no longer matches any case. Any grant change it made stays in place.';
    });
  } else if (form.id === 'revise-form') {
    const grant = response?.grants?.find((item) => item.grant_id === form.dataset.grant);
    const key = form.dataset.state;
    if (!grant) return;
    const { input, problems } = reviseInput(grant, forms[key]);
    forms[`${key}:errors`] = problems;
    if (fieldErrors(form, 'rv-', problems)) return;
    responseWrite(`revise-${grant.grant_id}`, () => manual.changeAuthority(input), (value) => {
      histories.delete(`grant:${grant.grant_id}`);
      return `Grant ${mono(value.grant_id)} is at revision ${mono(value.revision)}: up to ${mono(value.limit.max_amount)} USD, until ${stamp(value.valid_until)}.`;
    });
  } else if (form.id === 'handoff-form') {
    const state = forms.handoff ?? {};
    const receiver = (state.receiver ?? '').trim();
    const notes = (state.notes ?? '').trim();
    const problems = { ...(ID.test(receiver) ? {} : { receiver: 'Enter the ID of the person who takes over.' }),
      ...(notes ? {} : { notes: 'Write the open risk and the next step.' }) };
    forms['handoff:errors'] = problems;
    if (fieldErrors(form, 'hd-', problems)) return;
    responseWrite('handoff', () => manual.createHandoff({ receiver_principal_id: receiver, notes }), (value) => {
      delete forms.handoff;
      delete forms['handoff:errors'];
      go(handoffLink(value.handoff_id), { focus: 'response-note' });
      return `Handoff to ${mono(value.receiver_principal_id)} recorded at ${clockTime(value.created_at)}. It waits for them to acknowledge it.`;
    });
  } else if (form.id === 'ack-form') {
    responseWrite('ack', () => manual.acknowledgeHandoff(form.dataset.id), (value) =>
      `Acknowledged at ${clockTime(value.acknowledgement.acknowledged_at)}. The shift is yours and this handoff is read-only.`);
  } else if (form.id === 'chat-form') {
    const ref = chatScope();
    const text = (keptDraft('chat', ref)?.body.text ?? '').trim();
    if (!text) {
      showError($('#chat-body'), $('#chat-error'), 'Write a message first.');
      $('#chat-body').focus();
      return;
    }
    chat.sending = true;
    chat.note = '';
    paintChat();
    if (parse(location.hash).screen === 'conversation') repaint('chat-body');
    manual.postMessage(caseId, text.slice(0, 2000), ref).then((reply) => {
      chat.sending = false;
      if (reply.kind === 'done') clearDraft('chat', ref, view.case.revision);
      chat.note = reply.kind === 'done' ? `Sent at ${clockTime(reply.value.created_at)}.`
        : reply.kind === 'refused' ? `Not sent: ${mono(reply.code)}. Your message is still here.`
          : 'No response from the server. Your message may or may not have been sent. It is still here.';
      readChat();
      paintChat();
      if (parse(location.hash).screen === 'conversation') repaint('chat-body');
    });
  }
}

document.addEventListener('submit', (event) => {
  if (event.target.id === 'scope-form') {
    event.preventDefault();
    // The topic changes only here. The draft about the old topic stays with it.
    const next = chat.pick ?? chatScope();
    if (next !== chatScope()) {
      const before = chatScope();
      const left = !isBlank(keptDraft('chat', before)?.body);
      chat.scope = next;
      chat.note = `Now talking about ${scopeLabel(next)}.${left ? ' Your unsent draft stayed with the previous topic.' : ''}`;
      readChat();
    }
    chat.pick = null;
    paintChat();
    if (parse(location.hash).screen === 'conversation') repaint('chat-scope');
    return;
  }
  if (P10_FORMS.includes(event.target.id)) {
    event.preventDefault();
    if (canWrite()) p10Submit(event);
    return;
  }
  if (['decision-form', 'release-form', 'pause-form'].includes(event.target.id) || event.target.matches('.revoke-form')) {
    event.preventDefault();
    if (canWrite()) responseSubmit(event);
    return;
  }
  if (event.target.id === 'disposition-form') {
    event.preventDefault();
    if (event.submitter?.dataset.key === 'keep-open') {
      keptOpen = { revision: view.case.revision, at: new Date().toISOString() };
      refresh('outcome');
      announce('Left open. Nothing was recorded.');
      return;
    }
    // Only the Record disposition button records. It exists only once Resolve is chosen.
    if (event.submitter?.dataset.key !== 'record') return;
    if (!isDisposition(choice)) return;
    const reason = draft.trim();
    if (!reason) {
      showError($('#reason'), $('#reason-error'), 'Enter a reason.');
      $('#reason').focus();
      return;
    }
    if (manual) {
      // The revision on screen when the button was pressed, and a new request ID for this decision.
      outstanding = { input: manual.newDecision(view.case.revision, choice, reason), phase: 'sending', attempts: 0,
        refused: false, checkedAt: null, snapshot: null };
      send();
      return;
    }
    const result = store.resolve(`local-${Date.now()}`, view.case.revision, choice, reason);
    if (result.status === 200) setDraft('');
    demoNote = '';
    readCase();
    refresh('outcome');
  } else if (event.target.id === 'search-form') {
    event.preventDefault();
    const query = {};
    let invalid = null;
    for (const [name, , message] of searchFields) {
      const field = $(`#f-${name}`);
      query[name] = field.value.trim();
      const problem = !query[name] ? message
        : ID.test(query[name]) ? '' : 'Use letters, numbers, hyphens and underscores. Start with a letter or number.';
      showError(field, $(`#e-${name}`), problem);
      if (problem) invalid ??= field;
    }
    if (invalid) {
      invalid.focus();
      return;
    }
    // Submitting always asks again, even for the same three values.
    search?.stop.abort();
    search = null;
    go(links.search(query), { replace: true, focus: 'results' });
  }
});

// `toggle` does not bubble, so listen while it is captured.
document.addEventListener('toggle', (event) => {
  if (event.target.id === 'demo') demoOpen = event.target.open;
}, true);

$('#discard').addEventListener('close', (event) => {
  if (event.target.returnValue !== 'discard') return;
  setDraft('');
  refresh('disposition');
});

// No shortcut records a disposition. That takes the Record disposition button.
// Hold Space and press / to open messages. A plain Space keeps its default (scrolling, pressing a button),
// and nothing here runs while someone types in a field or composes text.
let spaceHeld = false;
let chordUsed = false;
const typing = (target) => target.matches?.('input, textarea, select, [contenteditable]');
document.addEventListener('keyup', (event) => {
  if (event.key !== ' ') return;
  spaceHeld = false;
  // The chord used Space, so it must not also press the focused button.
  if (chordUsed) event.preventDefault();
  chordUsed = false;
});
window.addEventListener('blur', () => { spaceHeld = false; chordUsed = false; });

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || $('#discard').open) return;
  if (event.key === ' ' && !typing(event.target)) {
    if (!event.repeat) { spaceHeld = true; chordUsed = false; }
    if (chordUsed) event.preventDefault();
    return;
  }
  if (event.key === '/' && spaceHeld && !typing(event.target)) {
    event.preventDefault();
    chordUsed = true;
    openChat();
    return;
  }
  // Escape closes the overlay first, one layer at a time.
  if (event.key === 'Escape' && chat.open && !$('#chat').hidden) {
    event.preventDefault();
    closeChat($('#chat').contains(event.target));
    return;
  }
  // Enter on a choice must not submit the form. Recording takes the button.
  if (event.key === 'Enter' && (event.target.matches('input[type="radio"]') || (event.target.matches('input') && event.target.closest('[data-no-enter]')))) {
    event.preventDefault();
    return;
  }
  if (event.target.matches('input, textarea')) return;
  if (event.key === '/') {
    event.preventDefault();
    clickedKey = document.activeElement?.closest('[data-key]')?.dataset.key ?? null;
    actions.find();
  } else if (event.key === 'Escape') {
    const close = $('[data-action="close-preview"]');
    if (close?.getClientRects().length) actions['close-preview']();
    else if (trail[at - 1] && ['cases', 'search', 'entities', 'authority', 'coverage', 'handoffs', 'context', 'conversation'].includes(parse(location.hash).screen)) goBack();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = [...(event.target.closest('[data-arrows]')?.querySelectorAll('a') ?? [])];
    const next = items[items.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)];
    if (items.includes(event.target) && next) {
      event.preventDefault();
      next.focus();
    }
  }
});

function tick() {
  $('#clock').textContent = `${new Date().toISOString().slice(11, 16)} UTC`;
  for (const item of document.querySelectorAll('[data-age]')) item.textContent = age();
}

window.addEventListener('popstate', onBrowserMove);
window.addEventListener('hashchange', onBrowserMove);
start();
tick();
setInterval(tick, 5000);
if (manual) load();
