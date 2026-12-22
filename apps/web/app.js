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
  source: 'Local test API',
  strip: 'Fictional data, scratch database.',
  noDisposition: 'The last read shows no disposition.',
  allResolved: 'The one case loaded here is resolved.',
  latest: 'Latest disposition',
  added: 'Added on receipt',
  opened: 'Opened on one evidence record.',
  receipt: 'Read back from the local scratch database. The invoice was not part of this change.',
  missing: "The link doesn't match the case loaded here.",
  invoiceHint: 'The linked invoice is',
} : {
  source: 'Local fixture',
  strip: 'Fictional data. No hosted sources are connected.',
  noDisposition: 'No disposition has been recorded.',
  allResolved: 'The fixture has one case, and it is resolved.',
  latest: 'Recorded this run',
  added: 'Added by this fixture',
  opened: 'Opened by this page on one evidence record.',
  receipt: 'This receipt exists only in this page. Nothing was sent or saved to a database. Reloading resets the case.',
  missing: "The link doesn't match a record in this fixture.",
  invoiceHint: 'The fixture invoice is',
};

// Set once the source has been read. In the browser test these are the IDs the API returned.
let who = manual ? null : { principal_id: FIXTURE.principalId };
let caseId = manual ? null : FIXTURE.caseId;
let observation;
let record;
let subject;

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
// Set when the analyst chose to leave the case open. It records nothing and lives only on this screen.
let keptOpen = null;
const chosen = () => choice;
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
  choice = null;
  keptOpen = null;
  outstanding = null;
  openedRevision = manual ? null : 0;
  draftSurvivesReload = true;
  try {
    const saved = sessionStorage.getItem(draftKey);
    if (manual) {
      const { text, revision } = parseSaved(saved) ?? {};
      if (typeof text === 'string') draft = text;
      if (Number.isInteger(revision)) openedRevision = revision;
      outstanding = restoreOutstanding(parseSaved(sessionStorage.getItem(outstandingKey)));
    } else {
      draft = saved ?? '';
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
  try {
    if (value) sessionStorage.setItem(draftKey, manual ? JSON.stringify({ text: value, revision: openedRevision }) : value);
    else sessionStorage.removeItem(draftKey);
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
const notReadBack = 'The case is resolved. Its disposition has not been read back yet.';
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
  const { screen, params } = parse(origin.hash);
  const tab = params.get('tab');
  const place = screen === 'cases' ? (['evidence', 'timeline'].includes(tab) ? tab : 'investigation')
    : screen === 'search' ? (params.has('native_invoice_id') ? 'results' : 'search')
      : screen === 'entities' ? 'entity' : screen === 'queue' ? 'queue' : 'shift';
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
    denied: `The local API refused access to ${what}.`,
    missing: `The local API has no record of ${what}.`,
    older: 'The local API returned an older revision than the one it already confirmed.',
  }[kind] ?? `The local API didn't return a usable reply for ${what}.`;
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
  announce(`${problem(result)} ${phase === 'ready' ? 'Still showing the last read.' : ''}`);
  return false;
}

async function fetchWorkspace(signal, evidence) {
  const first = phase !== 'ready';
  if (first) {
    const handle = await manual.bootstrap(signal);
    if (!handle.ok) return { ...handle, what: 'the test case' };
    const profile = await manual.profile(signal);
    if (!profile.ok) return { ...profile, what: 'your profile' };
    if (signal.aborted) return { ok: false };
    who = profile.value;
    caseId = handle.value.case_id;
    loadSaved();
  }
  const read = await manual.readCase(caseId, signal);
  if (!read.ok) return { ...read, what: 'this case' };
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
  if (sent === 'committed') return 'The API confirmed your decision, but this read does not show it.';
  if (isOpen() && view.case.revision === input.expected_revision) {
    outstanding.checkedAt = readAt;
    return 'The case is still open and your request is not in its timeline. The result is still unconfirmed.';
  }
  // The case has moved past the revision this request needs, so it can no longer be recorded.
  keepDraft(input);
  setOutstanding(null);
  return `The case is now at revision ${view.case.revision}. Your decision was not recorded.`;
}

function keepDraft(input) {
  if (!draft.trim()) setDraft(input.reason);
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
    refusal = reply.kind === 'reused' ? 'The API already has a different decision under this request ID. Read the case again before you decide.'
      : reply.status === 403 ? "The API says you can't record a disposition on this case."
        : reply.status === 404 ? 'The API has no record of this case.' : 'The API rejected the request as invalid.';
    message = `Not recorded. ${refusal}`;
  } else {
    // A refused retry says nothing about the attempt before it.
    Object.assign(sent, { phase: 'unknown', refused: reply.kind === 'refused' });
    setOutstanding(sent);
    message = 'No usable reply. Your decision is unconfirmed.';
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
    : outstanding ? { sending: 'Your decision is on its way to the API.', unknown: 'A decision you sent is unconfirmed.',
      committed: 'Your decision is recorded. The timeline has not been read back yet.' }[outstanding.phase] : '';
  return text && `<p class="alert">${text}</p>`;
}

// ---------- Screens ----------

// Stands in for every screen until the API has returned the case.
function waitingScreen() {
  const failed = phase === 'failed';
  const title = !failed ? 'Loading the case' : failure.kind === 'denied' ? 'Access denied'
    : failure.kind === 'missing' ? 'Not found' : `Couldn't load ${failure.what}`;
  const left = outstanding?.phase === 'committed' ? '<p>The API confirmed your decision before this. Only reading it back failed.</p>'
    : outstanding ? '<p>A decision you sent is unconfirmed. Its request is kept in this tab.</p>'
      : draft ? '<p>Your draft is kept.</p>' : '';
  return {
    name: title, crumbs: [title],
    html: `<div class="page"><h1 tabindex="-1" data-start>${title}</h1>
      <p class="lead">${failed ? `${problem(failure)} No case data is shown, so this can't tell you whether anything needs you.` : 'Reading from the local API.'}</p>
      ${failed ? left : ''}
      ${failed ? '<div class="actions"><button type="button" class="primary" data-action="read" data-key="retry-read">Try again</button></div>' : ''}</div>`,
  };
}

// What Shift's Needs you and the Queue list are based on: the last successful read, and whether checking
// again failed. A denied or missing read never gets here; it takes the case off screen instead.
function readState(key) {
  const last = clockTime(readAt);
  if (reading) return `<p class="read-state quiet" data-key="${key}">Checking now. Showing the last successful read at ${last}.</p>`;
  if (failure) return `<p class="read-state alert" data-key="${key}">Couldn't check at ${clockTime(failure.at)}. ${problem(failure)}
    Showing the last successful read at ${last}.</p>`;
  return `<p class="read-state quiet" data-key="${key}">Based on the last successful read at ${last}. Only the one case loaded here is checked.</p>`;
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
            <p class="quiet">The case stays open until you record a disposition. Leaving it open records nothing.</p>
            <div class="actions">
              <a class="button primary" href="${links.investigation()}" data-key="open-case">Open case</a>
              <a class="text-link" href="${links.evidence}" data-key="shift-evidence">Read the evidence</a>
            </div>
          </article>` : `<p class="empty" data-key="shift-empty">${failure
    ? `Nothing needed you in the last successful read at ${clockTime(readAt)}. It may be out of date.`
    : `Nothing needs you in the last successful read at ${clockTime(readAt)}.`}</p>`}
        </section>
      </div>
      <aside aria-label="Shift context">
        <section class="side">
          <h2>Data source</h2>
          <p>${chip(words.source)}</p>
          ${facts([['Last successful read', clockTime(readAt)], ['Organization', mono(subject.org_id)], ['Evidence records', mono(view.case.evidence_refs.length)]])}
          <p class="quiet">This console reads one case. It doesn't show whether the rest of the lab is healthy.</p>
        </section>
        <section class="side">
          <h2>${words.latest}</h2>
          ${done ? `${simulatedLine}
            ${facts([['Disposition', 'Routine dispute'], ['Recorded', clockTime(done.recorded_at)], ['Revision', mono(done.revision)]])}
            <p><a class="text-link" href="${links.investigation()}" data-key="open-case">Open case</a></p>`
      : `<p class="quiet">${!isOpen() ? notReadBack : manual ? 'None in the last read.' : 'No dispositions recorded.'}</p>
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
      ${done ? `<p>Routine dispute ${simulated}</p><p class="quiet breakable">${esc(done.change.input.reason)}</p>`
    : `<p class="quiet">${!isOpen() ? notReadBack : manual ? 'None in the last read.' : 'None recorded.'}</p>`}${unfinished()}</section>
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
      ? `No case matched these filters in the last successful read at ${clockTime(readAt)}. It may be out of date.`
      : `No case matches these filters in the last successful read at ${clockTime(readAt)}.`}</p>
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

const tabs = { summary: 'Summary', timeline: 'Timeline', evidence: 'Evidence', entities: 'Entities' };

function caseScreen({ rest, params }) {
  if (rest.length !== 1 || rest[0] !== caseId) return missingScreen();
  const tab = Object.hasOwn(tabs, params.get('tab')) ? params.get('tab') : 'summary';
  const wanted = params.get('observation');
  const body = tab === 'timeline' ? timelinePanel()
    : tab === 'evidence' ? evidencePanel(!wanted || wanted === observation.ref)
      : tab === 'entities' ? entitiesPanel() : summaryPanel();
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
        <div class="chips">${statusChip()}${chip(`Revision ${view.case.revision}`, 'chip-mono')}</div>
        <button type="button" class="jump" data-action="jump" data-key="jump">Go to disposition</button>
      </header>
      <nav class="tabs" aria-label="Investigation sections">${Object.entries(tabs).map(([id, label]) =>
    `<a href="${links.investigation(id)}" data-replace data-key="tab-${id}" ${id === tab ? 'aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
      <div class="columns columns-case">
        <div>${body}</div>
        <aside aria-label="Ownership and disposition">${dispositionPanel()}</aside>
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
      <p>${isOpen() ? `Open. ${mono(view.case.owner)} owns this case.` : `Resolved at revision ${mono(view.case.revision)}${decision() ? ' as a routine dispute.' : `. ${notReadBack}`}`}</p>
    </section>
    <section class="block"><h2>What the source recorded</h2>
      <p class="quiet">From billing record ${mono(record.native_id)}. These are source facts, not anyone's conclusion.</p>
      <dl class="ledger">
        ${claim('Who', actorOf(record), 'who')}
        ${claim('What', `Recorded a dispute on <a class="text-link mono" href="${links.entity}" data-key="summary-entity">${esc(subject.native_invoice_id)}</a> for ${mono(amountOf(record))}`, 'what')}
        ${claim('When', stamp(record.occurred_at), 'when')}
        ${claim('Where', `${mono(subject.source)} at ${mono(subject.org_id)}`, 'where')}
      </dl>
    </section>
    <section class="block"><h2>What the evidence doesn't show</h2>
      <ul class="gaps">${GAPS.map((gap) => `<li>${gap}</li>`).join('')}</ul>
    </section>
    <section class="block"><h2>Contrary evidence</h2><p>No contrary evidence is linked.</p></section>
    <section class="block finding"><h2>Analyst's finding</h2>${findingSummary()}</section>
    ${isOpen() ? '<section class="block"><h2>Next step</h2><p>Decide whether the evidence is enough to resolve this case. If it isn\'t, leave it open.</p></section>' : ''}`;
}

// The analyst's conclusion, kept apart from what the source recorded.
function findingSummary() {
  const done = decision();
  if (done) return `<p>Resolved as a routine dispute by ${mono(done.principal_id)} at revision ${mono(done.revision)}. ${simulated}</p>
    <p class="quiet">Their reason, in their words:</p><blockquote>${esc(done.change.input.reason)}</blockquote>`;
  if (!isOpen()) return `<p class="quiet">${notReadBack}</p>`;
  if (keptOpen?.revision === view.case.revision) return `<p>None recorded. You chose to leave the case open at ${clockTime(keptOpen.at)}.</p>`;
  return '<p>None recorded. Nothing is chosen for you.</p>';
}

// Case changes and the source event, newest first by when each happened. A tie keeps the case's own
// order, and a case change at the same instant as the source event is shown above it.
function timelinePanel() {
  const second = (iso) => iso.slice(0, 19);
  const received = observation.received_at;
  const changes = view.changes.map(({ revision, principal_id: by, change: { input }, recorded_at: when }) => ({
    at: when, rank: revision + 1, html: `<li data-at="${esc(when)}">
        <div class="timeline-mark mono">r${revision}</div>
        <div>
          <p class="timeline-title"><strong>${input.kind === 'resolve' ? 'Case resolved' : 'Case opened'}</strong>${simulated}</p>
          <p class="quiet">${mono(by)} · ${stamp(when)}</p>
          ${input.kind === 'resolve' ? `<p>Routine dispute</p><blockquote>${esc(input.reason)}</blockquote>` : `<p>${words.opened}</p>`}
          ${manual ? `<p class="quiet">Request ${mono(input.request_id)}</p>` : ''}
        </div></li>`,
  }));
  const source = { at: record.occurred_at, rank: 0, html: `<li data-at="${esc(record.occurred_at)}" data-key="timeline-source">
        <div class="timeline-mark mono">src</div><div>
        <p class="timeline-title"><strong>Invoice dispute recorded</strong></p>
        <p class="quiet">${record.actor === null ? missing : mono(record.actor)} · ${stamp(record.occurred_at)}</p>
        ${second(received) === second(record.occurred_at) ? ''
    : `<p class="quiet" data-key="timeline-received">The evidence arrived here ${stamp(received)}.</p>`}
        <p><a class="text-link" href="${links.evidence}" data-key="timeline-evidence">Read the evidence</a></p>
      </div></li>` };
  const entries = [...changes, source].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.rank - a.rank);
  return `<section><h2 tabindex="-1" data-start data-key="timeline">Timeline</h2>
    <p class="quiet">Newest first, by when each event happened. Times are UTC.</p>
    ${historyBehind() ? `<p class="alert">This timeline was read at revision ${mono(view.changes.at(-1).revision)}. The case is now at revision ${mono(view.case.revision)}.</p>` : ''}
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
    <p class="quiet">Only what this case links to. Nothing here is inferred.</p>
    <ul class="entity-links">
      ${linked ? row('entities-evidence', links.evidence, 'Source record',
    `${esc(record.native_id)} · ${esc(subject.source)} revision ${esc(record.source_revision)}`, 'Listed as this case\'s evidence') : ''}
      ${scoped ? row('entities-invoice', links.entity, `Invoice ${esc(subject.native_invoice_id)}`,
    `${esc(subject.org_id)} · ${esc(subject.source)}`, 'Named in this case\'s scope') : ''}
    </ul>
    ${linked || scoped ? '' : '<p>This case links to no record or invoice in the last read.</p>'}
    <section class="block"><h3>Not linked by this case</h3>
      ${facts([['Payment or approval', missing]])}</section>
  </section>`;
}

function evidencePanel(found) {
  if (!found) return `<h2 tabindex="-1" data-start>Evidence</h2>
    <p>Couldn't load this record. The case is unchanged.</p>
    <a class="button" href="${links.evidence}" data-replace data-key="linked-evidence">Show linked evidence</a>`;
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
    <section class="block" data-key="evidence-gaps"><h3>What this record doesn't show</h3>
      <ul class="gaps">${GAPS.map((gap) => `<li>${gap}</li>`).join('')}</ul>
      <p class="quiet">Any reason or finding from an analyst is kept on the Summary tab. It is not part of this record.</p></section>
    <section class="block">
      <div class="title-line">
        <button type="button" data-action="inspect" data-key="inspect" aria-expanded="${inspectorOpen}" aria-controls="original">${inspectorOpen ? 'Hide' : 'Show'} original record</button>
        <span class="quiet">Original records can't be edited.</span>
      </div>
      <pre id="original" tabindex="0" role="region" aria-label="Original record" ${inspectorOpen ? '' : 'hidden'}>${esc(JSON.stringify(record, null, 2))}</pre>
    </section></section>`;
}

const savedDraft = (text) => `<label for="saved-draft">Your draft</label>
      <textarea id="saved-draft" data-key="saved-draft" rows="4" readonly>${esc(text)}</textarea>
      <p class="quiet" id="copy-status" role="status"></p>`;
const copyButton = '<button type="button" data-action="copy" data-key="copy">Copy draft</button>';

// A decision that was sent and has not been read back.
function outstandingPanel() {
  const { input, phase: sent, refused, checkedAt, snapshot } = outstanding;
  const request = [['Request', mono(input.request_id)], ['Sent against', `Revision ${mono(input.expected_revision)}`],
    ['Disposition', 'Routine dispute']];
  const noStorage = outstandingSurvivesReload ? ''
    : "<p>This tab can't store the request. Don't reload until you know the result.</p>";
  if (sent === 'sending') return `<div class="receipt">
      <h3 tabindex="-1" data-key="outcome">Sending your decision</h3>
      <p>Waiting for the local API to reply. Nothing is confirmed yet.</p>
      ${facts(request)}${noStorage}
      ${savedDraft(input.reason)}
      <p class="quiet">If you stop waiting, the request may still be recorded.</p>
      <div class="actions"><button type="button" data-action="stop" data-key="stop">Stop waiting</button></div></div>`;
  if (sent === 'committed') return `<div class="receipt">
      <h3 tabindex="-1" data-key="outcome">Disposition recorded. Case resolved at revision ${snapshot.revision}.</h3>
      <p>${reading ? 'Reading the timeline back.' : failure ? `${problem(failure)} Your decision is saved. Only this page is behind.`
    : 'The API confirmed this decision, but the last read does not show it.'}</p>
      ${facts([...request, ['Reason', `<span class="breakable">${esc(input.reason)}</span>`]])}
      <div class="actions"><button type="button" class="primary" data-action="check" data-key="check">Read the timeline</button></div></div>`;
  const known = reading ? 'Checking the case.'
    : failure ? `${problem(failure)} The result is still unknown.`
      : checkedAt ? `At ${clockTime(checkedAt)} the case was still open and this request was not in its timeline. It could still arrive.`
        : refused ? "The API refused the retry. That doesn't settle the first attempt."
          : 'The request went out, but no usable reply came back. It may or may not have been recorded.';
  return `<div class="conflict">
      <h3 tabindex="-1" data-key="outcome">This decision is unconfirmed</h3>
      <p>${known}</p>
      ${facts(request)}${noStorage}
      ${savedDraft(input.reason)}
      <div class="actions">
        <button type="button" class="primary" data-action="check" data-key="check">Check the case</button>
        <button type="button" data-action="retry" data-key="retry">Send the same request again</button>
        ${copyButton}
      </div>
      <p class="quiet">Sending it again reuses the request ID, so it can't be recorded twice.</p></div>`;
}

function dispositionPanel() {
  const done = decision();
  const blocked = conflict || (done && draft.trim());
  let body;
  if (outstanding) {
    body = outstandingPanel();
  } else if (blocked) {
    const explain = done && done.change.input.reason === draft.trim() && manual
      ? 'This case is already resolved. The recorded reason is the same as your draft.'
      : `This case is ${isOpen() ? 'at a newer revision' : 'already resolved'}. Your draft was not recorded.`;
    body = `<div class="conflict">
      <h3 tabindex="-1" data-key="outcome">This case changed before you saved</h3>
      <p>${explain}</p>
      ${conflict && failure ? `<p>${problem(failure)}</p>` : ''}
      ${facts([
    ['You opened', openedRevision === null ? 'Not known' : `Revision ${mono(openedRevision)}`],
    ['Latest', `Revision ${mono(view.case.revision)}${done ? `, ${clockTime(done.recorded_at)}` : ''}`],
    ['What changed', done ? 'Status: open to resolved<br>Disposition: routine dispute'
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
    ['Disposition', 'Routine dispute'], ['Reason', `<span class="breakable">${esc(done.change.input.reason)}</span>`],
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
      <p class="quiet">The case is unchanged. This note is only on this screen and a reload forgets it.</p></div>` : ''}
    <form id="disposition-form" novalidate>
      <fieldset class="choices">
        <legend>Your finding</legend>
        <p class="quiet">Nothing is chosen for you.</p>
        ${[['open', 'Leave open', "The evidence isn't enough yet. Nothing is recorded."],
    ['resolve', 'Resolve as a routine dispute', 'Records your finding and closes the case.']].map(([value, label, hint]) =>
    `<label class="choice"><input type="radio" name="choice" value="${value}" data-key="choice-${value}" ${chosen() === value ? 'checked' : ''}>
          <span><strong>${label}</strong><span class="quiet">${hint}</span></span></label>`).join('')}
      </fieldset>
      ${chosen() === 'resolve' ? resolveFields() : chosen() === 'open' ? `<div class="open-note">
        <p>The case stays open with ${mono(view.case.owner)}. Nothing is sent or saved.</p>
        <p>Still missing from the evidence:</p>
        <ul class="gaps">${GAPS.map((gap) => `<li>${gap}</li>`).join('')}</ul>
        ${draft.trim() ? `<p class="quiet">Your reason draft is kept. ${draftStatus()}.</p>` : ''}
        <button type="submit" class="primary wide" data-key="keep-open">Keep open</button></div>`
    : draft.trim() ? `<div class="kept-draft" data-key="kept-draft">
        <p>Your reason draft is kept. Choose Resolve as a routine dispute to use it.</p>
        <blockquote>${esc(draft)}</blockquote></div>` : ''}
    </form>`;
  }
  return `<section class="side">
      ${facts([['Owner', mono(view.case.owner)], ['Revision', mono(view.case.revision)], ['Last read', clockTime(readAt)]])}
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
      <p>This resolves the case. It does not change the invoice or approve a payment.</p>
      <button type="submit" class="primary wide" data-key="record">Record disposition</button>
      <p class="sim-note">${simulated}<span>${manual ? 'Saved to the local scratch database.' : 'Saved only in this page. Reloading resets the case.'}</span></p>`;
}

function demoPanel() {
  return `<details class="side demo" id="demo" ${demoOpen ? 'open' : ''}>
      <summary data-key="demo">Demo controls</summary>
      <p class="quiet">See what happens when the case is resolved in another window before you save. Write a reason, simulate the change, then record your disposition.</p>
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
  if (state === 'invalid') return "<p>This search wasn't sent. Use letters, numbers, hyphens and underscores in each field.</p>";
  if (state === 'loading') return `<p class="quiet">Searching.</p>${again}`;
  const read = clockTime(result.at);
  if (state === 'failed') return `<p class="alert" data-key="results-read">Couldn't search at ${read}. ${problem({ kind: result.kind, what: 'this search' })}
    There may still be matching evidence.</p>${again}`;
  if (!items.length) return `<p data-key="results-read">No evidence matches this organization, source and invoice ID. Read at ${read}.</p>`;
  const linked = Object.keys(subject).every((key) => subject[key] === query[key]);
  return `<p class="quiet" data-key="results-read">${items.length} evidence ${items.length === 1 ? 'record' : 'records'}${result.more ? '. There are more than this page shows' : ''}. Read at ${read}.</p>${items.map((item, index) => evidenceLink(index ? `result-evidence-${index}` : 'result-evidence', item)).join('')}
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

const screens = { shift: shiftScreen, queue: queueScreen, cases: caseScreen, search: searchScreen, entities: entityScreen };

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
  const person = who?.role ? `<span class="mono">${esc(who.principal_id)}</span><br>${capital(who.role)}, manual mode` : 'Not loaded';
  $('.rail-person').innerHTML = person;
  $('.top-facts .mono').textContent = who?.lab_id ?? 'not loaded';
}

function render() {
  const route = parse(location.hash);
  if (manual) showSource();
  const screen = phase !== 'ready' ? waitingScreen()
    : (Object.hasOwn(screens, route.screen) ? screens[route.screen] : missingScreen)(route);
  main.innerHTML = screen.html;
  document.title = `${screen.name} | ARES local console`;
  $('#crumbs').innerHTML = screen.crumbs.map((part, index) => index ? mono(part) : `<span>${esc(part)}</span>`)
    .join('<span class="slash" aria-hidden="true">/</span>');

  const active = route.screen === 'cases' ? (route.params.get('tab') === 'evidence' ? 'evidence' : 'investigation')
    : route.screen === 'entities' ? 'entity' : route.screen;
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const link of document.querySelectorAll('[data-nav="search"], .find')) link.href = links.search(lastSearch);

  const ready = phase === 'ready';
  const readState = !ready ? (reading ? 'Reading' : 'Not loaded')
    : `${reading ? 'Reading again. ' : failure ? "Couldn't refresh. " : historyBehind() ? 'Out of date. ' : ''}Last read ${clockTime(readAt)}`;
  $('#strip').innerHTML = `${chip(words.source)}
    <span class="strip-detail">${words.strip}</span>
    <span class="strip-counts">${ready ? `<a href="${links.queue('open')}" data-key="count-open">Open ${mono(isOpen() ? 1 : 0)}</a>
    <a href="${links.queue('mine')}" data-key="count-mine">Yours ${mono(isMine() ? 1 : 0)}</a>` : ''}</span>
    <span class="strip-read">${readState}
    <button type="button" data-action="read" data-key="read">Read again</button></span>`;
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
    const heading = $('[data-key="disposition"]');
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
      if (outstanding?.phase === 'sending') announce('Your decision is still being sent. Stop waiting to read the case.');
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
    const result = store.resolve('simulated-elsewhere', view.case.revision, 'Simulated change made from the demo controls.');
    demoNote = result.status === 200
      ? `Change simulated. This view still shows revision ${view.case.revision}.`
      : 'The case has already changed. Record your disposition or read again to see it.';
    refresh('demo-note');
  },
  reset() {
    store.reset();
    readCase();
    keptOpen = null;
    choice = null; // a fresh case never inherits a conclusion; a kept draft stays readable until Resolve is chosen
    demoNote = 'Case reset to revision 0. Your draft was left alone.';
    refresh('demo-note');
  },
};

document.addEventListener('click', (event) => {
  const target = event.target.closest('a, button');
  if (!target || event.defaultPrevented) return;
  // Leave new-tab and new-window clicks to the browser.
  if (target.matches('a') && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
  clickedKey = target.dataset.key ?? null;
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
  if (event.target.name !== 'choice') return;
  choice = event.target.value;
  refresh(`choice-${choice}`);
});

document.addEventListener('input', (event) => {
  if (event.target.id !== 'reason') return;
  setDraft(event.target.value);
  $('#draft-status').textContent = draftStatus();
  $('#reason-count').textContent = `${draft.length}/${REASON_MAX}`;
  showError(event.target, $('#reason-error'), '');
});

document.addEventListener('submit', (event) => {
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
    const reason = draft.trim();
    if (!reason) {
      showError($('#reason'), $('#reason-error'), 'Enter a reason.');
      $('#reason').focus();
      return;
    }
    if (manual) {
      // The revision on screen when the button was pressed, and a new request ID for this decision.
      outstanding = { input: manual.newDecision(view.case.revision, reason), phase: 'sending', attempts: 0,
        refused: false, checkedAt: null, snapshot: null };
      send();
      return;
    }
    const result = store.resolve(`local-${Date.now()}`, view.case.revision, reason);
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
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || $('#discard').open) return;
  // Enter on a choice must not submit the form. Recording takes the button.
  if (event.key === 'Enter' && event.target.matches('input[type="radio"]')) {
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
    else if (trail[at - 1] && ['cases', 'search', 'entities'].includes(parse(location.hash).screen)) goBack();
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
