// ARES hosted console. Real same-origin API only; no fixture data and no
// client-side principal or role selection. Every read and write carries the
// host-only session cookie and the server enforces membership and role.
'use strict';

const state = {
  me: null,
  renderToken: 0,
  serverOffset: 0,
  lastHash: '',
  arrivals: { seen: new Set(), floor: null, shownFloor: null, visit: null, holding: false, handoffFailed: false, blocked: false, verify: false, asks: 0, askUsed: 0, behind: 0, data: null, gap: null, items: [], checkedAt: null, failed: null, run: null, open: false, opening: null, said: new Set(), overlayCaret: null },
  shiftRecords: null,
  queue: null,
  queueWidth: 576,
  queuePreviewHidden: false,
  signOutWarned: false,
  shownDrafts: null,
  openSources: new Set(),
  lastMe: null,
  allObligations: null,
  hunt: null,
  lastSearch: null,
  huntSources: new Set(),
  huntTimes: null,
  huntSaving: null,
  attach: { open: new Map(), said: new Map(), sent: new Map(), busy: new Set() },
  huntMore: false,
  huntPages: null,
  caseEvidence: null,
  caseDrafts: [],
  resolving: false,
  loadedAt: null,
  arrived: false,
  overlay: null,
  overlayReturnFocus: null,
  openCases: null,
  chatDrafts: {},
  chatDraftMeta: {},
  precedentCheck: null,
  precedentCheckInput: '',
  authority: null,
  status: { pauses: null, sources: null, at: null, run: null },
  // Zoltra's open work. Undefined is not read yet, and null is a read that failed.
  active: { data: undefined, asks: 0, used: 0 },
  inspect: null,
};

const ROLE_LABELS = { viewer: 'Viewer', operator: 'Operator', owner: 'Owner' };

const ERRORS = {
  no_session: 'Sign in to continue.',
  membership_required: 'Your lab role does not allow that change.',
  owner_required: 'Only the lab owner can manage membership.',
  invalid_display_name: 'Choose a name without an email address, account ID or link.',
  invalid_profile_update: 'Only your display name can be changed here.',
  observation_not_found: 'That evidence record is no longer available.',
  case_not_found: 'That case was not found in your lab.',
  case_owner_required: 'Only the case owner can resolve this case.',
  case_revision_conflict: 'This case changed. Reload it and try again.',
  evidence_already_attached: 'That record is already in this case.',
  evidence_limit_reached: 'That case already has 20 records, the most it can hold. Pick another case.',
  request_conflict: 'This request conflicts with an earlier one. Reload and try again.',
  invalid_contract: 'Some of the information is missing or invalid. Check it and try again.',
  invalid_request: 'The request could not be processed. Check it and try again.',
  entity_not_found: 'No record was found for that entity.',
  defender_unavailable: 'No defender is connected to this lab.',
  batches_unavailable: 'Defender status is unavailable.',
  invalid_takeover: 'Enter a reason before taking over the case.',
  hold_already_exists: "Another hold request already covers this invoice, so this one wasn't recorded. That doesn't mean the invoice is on hold. What you typed is kept. See Response for the other request and where it stands.",
  action_not_awaiting_decision: 'That request is no longer waiting for a decision.',
  invalid_action_decision: 'Enter a reason before recording the decision.',
  invalid_pause_change: 'Enter a reason before changing the pause.',
  invalid_reason: 'Enter a reason.',
  invalid_chat_message: 'Write a message before sending.',
  invalid_draft: 'The draft could not be saved.',
  draft_revision_conflict: 'The draft changed elsewhere. Reload and try again.',
  invalid_precedent: 'Complete the precedent fields with a valid start and end.',
  invalid_precedent_check: 'Enter at least one identity to check the saved precedent.',
  invalid_precedent_revocation: 'Enter a reason before revoking the precedent.',
  invalid_authority_change: 'Enter a reason before changing authority.',
  authority_revision_conflict: 'Authority changed. Reload and try again.',
  grant_not_active: 'That grant is already revoked.',
  invalid_handoff: 'Enter handoff notes before recording the handoff.',
  invalid_receiver: 'Choose another active lab member.',
  invalid_next_check: 'A next check has a due time that is not valid, or two checks name the same case.',
  invalid_next_check_case: 'A next check names a case that is not open now.',
  invalid_brief: "A case brief has a check time that isn't valid, or two briefs name the same case.",
  invalid_brief_case: "A case brief names a case that isn't open now. Go back to editing and remove it.",
  invalid_brief_decision: 'A case brief names a decision that is no longer waiting. Go back to editing and untick it.',
  invalid_brief_source: "A case brief names a record that isn't linked to its case. Go back to editing and untick it.",
  receiver_required: 'Only the person this handoff was sent to can acknowledge it.',
  handoff_not_found: 'That handoff is no longer available.',
  finding_not_found: 'The finding you are correcting was not found in your lab.',
  invalid_evidence_ref: 'One of the records is no longer available. Pick the records again.',
  invalid_time_window: 'The start or end time is not valid. Check both.',
  invalid_mapping: "A technique doesn't match its tactic, or isn't in the version ARES uses. Check the technique ID and tactic.",
  invalid_action_ref: 'One of the actions is not on this case. Pick the actions again.',
  invalid_obligation: 'A due time is not valid. Check what is still to do.',
  invalid_owner: 'Everyone you name must be an active lab member. Pick someone else.',
};

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'value' && tag === 'textarea') node.value = String(value);
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function setNotice(message, kind = 'info') {
  const notice = document.getElementById('notice');
  delete notice.dataset.about;
  if (!message) {
    notice.hidden = true;
    notice.textContent = '';
    notice.className = 'notice';
    return;
  }
  notice.hidden = false;
  notice.textContent = message;
  notice.className = `notice ${kind}`;
}

function errorMessage(result, fallback) {
  const code = result && result.data && typeof result.data === 'object' ? result.data.error : null;
  if (code && ERRORS[code]) return ERRORS[code];
  if (code === 'membership_required') return ERRORS.membership_required;
  return fallback;
}

// A change whose reply never arrives may still have been saved. A reply counts
// only when it can be read and describes this exact change, whatever its status.
async function send(path, body, proves) {
  const result = await api(path, { method: 'POST', body }).catch(() => ({ ok: false, status: 0, data: null }));
  const { data } = result;
  return { ...result, ok: Boolean(result.ok && state.me && data && typeof data === 'object' && proves(data)) };
}

// Only a named refusal proves that nothing was saved. Anything else is unconfirmed.
function wasRefused(result) {
  return Boolean(result.status >= 400 && result.status < 500 && result.data && typeof result.data.error === 'string');
}

function changeFailed(result, fallback, check) {
  return wasRefused(result) ? errorMessage(result, fallback) : `ARES didn't confirm this, so it may have been saved. ${check}`;
}

// These can change who needs what, so the counts are read again at once and not on the next timer.
const MOVES_COUNTS = /^\/api\/v1\/(?:cases|actions|findings)(?:\/|$)/;

async function api(path, options = {}) {
  const headers = { accept: 'application/json' };
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers,
    body,
    signal: options.signal,
  });
  if (options.method === 'POST' && MOVES_COUNTS.test(path)) setTimeout(recount, 0);
  const served = Date.parse(response.headers.get('date') || '');
  if (Number.isFinite(served)) state.serverOffset = served - Date.now();
  let data = null;
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) data = await response.json().catch(() => null);
  else data = await response.text().catch(() => '');
  // A background check must not take the page away while someone is typing.
  if (response.status === 401 && !options.quiet) {
    endVisit(state.me && state.arrivals.visit ? state.arrivals.visit.id : undefined);
    state.me = null;
    renderSignedOut();
  }
  return { ok: response.ok, status: response.status, data };
}

function requestId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatTime(iso) {
  if (typeof iso !== 'string') return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
    year: date.getUTCFullYear() === new Date(serverNow()).getUTCFullYear() ? undefined : 'numeric',
  })} UTC`;
}

// The server's clock, taken from its last response. Expiry and overdue checks
// must not depend on the analyst's computer.
function serverNow() {
  return Date.now() + state.serverOffset;
}

function ageText(iso) {
  const minutes = Math.floor((serverNow() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(minutes)) return 'Unknown';
  if (minutes < 1) return 'Now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

// Most currencies have two decimal places, but yen has none and some have three.
function minorDigits(currency) {
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency }).resolvedOptions().maximumFractionDigits; } catch { return 2; }
}

// The connector stores ERP invoice totals in hundredths for every currency.
// Other records count in the currency's own smallest unit.
function isErpTotal(record) {
  return record.operation === 'erp.purchase_invoice.revision_recorded' && Boolean(record.subject) && record.subject.source === 'erp';
}

function storedDigits(record, currency) {
  return isErpTotal(record) ? 2 : minorDigits(currency);
}

function formatAmount(record) {
  const facts = record && typeof record === 'object' ? record.facts : null;
  if (!facts || typeof facts !== 'object') return '';
  const raw = facts.amount_minor;
  const minor = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
  if (minor === null || !Number.isSafeInteger(minor) || minor < 0) return '';
  const currency = typeof facts.currency === 'string' ? facts.currency : 'USD';
  try {
    const stored = storedDigits(record, currency);
    // Show every stored digit, so two different totals never read the same.
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: Math.max(stored, minorDigits(currency)) }).format(minor / 10 ** stored);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

function observationSummary(obs) {
  const record = obs.record && typeof obs.record === 'object' ? obs.record : {};
  const parts = [obs.org_id, obs.source];
  if (record.record_kind === 'native_observation') {
    parts.push(record.operation || 'activity');
    parts.push(record.actor ? `actor ${record.actor}` : `actor unknown (${record.actor_kind || 'unknown'})`);
    if (record.delegated_by) parts.push(`delegated by ${record.delegated_by}`);
    const sourceRef = record.facts && record.facts.source_ref;
    if (typeof sourceRef === 'string' && sourceRef) parts.push(sourceRef);
  } else {
    parts.push(obs.native_id);
  }
  const amount = formatAmount(record);
  if (amount) parts.push(amount);
  parts.push(`received ${formatTime(obs.received_at)}`);
  return parts.join(' · ');
}

function roleLabel(role) {
  return ROLE_LABELS[role] || role || '';
}

function isEditableTarget(target) {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

function currentCaseId() {
  const route = parseHash();
  return route.id || null;
}

function isoFromNow(hours) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

function splitList(value) {
  return String(value || '').split(',').map((part) => part.trim()).filter(Boolean);
}

function shownTime(iso, missing = 'never') {
  const text = formatTime(iso);
  return text || missing;
}

// Turns a stored code such as awaiting_decision into readable text. Display only.
function plainText(value) {
  return String(value ?? '').replaceAll('_', ' ');
}

function capitalize(text) {
  return text ? text[0].toUpperCase() + text.slice(1) : '';
}

// ---------- Unsaved text ----------
// What an analyst types is kept in this tab until it is submitted, discarded
// or they sign out. It is keyed by lab, person, case (or lab), kind and object,
// and carries what it was written against where the page knows it: the record's
// revision, its protection and the saved draft. It never leaves the browser.
const DRAFT_PREFIX = 'ares.unsaved.v1|';
const STALE_DRAFT = 'Something changed after you wrote this. Review the change, then keep or discard your text.';
const HANDOFF_DRAFT = { scope: 'lab', kind: 'handoff notes', ref: 'shift' };
const NOT_LOADED = "Unknown. Couldn't be loaded.";
const memoryDrafts = new Map();

function draftOwner() {
  // An expired session clears state.me while a text box can still be open.
  const me = state.me || state.lastMe;
  return `${DRAFT_PREFIX}${encodeURIComponent(me.lab_id)}|${encodeURIComponent(me.principal_id)}|`;
}

function draftKey(draft) {
  return draftOwner() + [draft.scope, draft.kind, draft.ref].map(encodeURIComponent).join('|');
}

function draftKeys() {
  const keys = new Set(memoryDrafts.keys());
  try {
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (key && key.startsWith(DRAFT_PREFIX)) keys.add(key);
    }
  } catch { /* Storage is blocked; the in-memory copy still covers this page. */ }
  return [...keys];
}

function readKey(key) {
  if (memoryDrafts.has(key)) return memoryDrafts.get(key);
  try {
    const value = JSON.parse(sessionStorage.getItem(key));
    return value && typeof value.text === 'string' ? value : null;
  } catch { return null; }
}

function storeKey(key, value) {
  if (value) memoryDrafts.set(key, value); else memoryDrafts.delete(key);
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key);
  } catch { /* See draftKeys. */ }
  markTabs();
}

function readDraft(draft) {
  return readKey(draftKey(draft));
}

// A resolution draft also keeps the disposition its author picked, and the
// exact request last sent from it until that request is found in the history.
function writeDraft(draft, text, pick) {
  const key = draftKey(draft);
  const prior = readKey(key);
  state.signOutWarned = false;
  const choice = pick ?? (prior ? prior.choice : undefined);
  storeKey(key, text || choice ? {
    text,
    choice,
    sent: prior ? prior.sent : undefined,
    base: prior ? prior.base : draft.base ?? null,
    saved: prior ? prior.saved : draft.saved ?? null,
    protection: prior ? prior.protection : draft.protection ?? null,
  } : null);
}

// Pass the submitted text to keep anything typed after the request was sent.
function clearDraft(draft, submitted, saved) {
  const kept = readDraft(draft);
  if (submitted !== undefined && kept && kept.text.trim() !== submitted.trim()) {
    if (saved !== undefined) storeKey(draftKey(draft), { ...kept, saved });
    return;
  }
  storeKey(draftKey(draft), null);
}

// The case history is the only proof of a save: this exact request, by me.
function resolutionRecorded(data, caseId, sent) {
  if (!state.me || !data || !data.case || data.case.case_id !== caseId || data.case.status !== 'resolved' || !Array.isArray(data.changes)) return false;
  return data.changes.some((entry) => entry && entry.principal_id === state.me.principal_id && entry.change && entry.change.input
    && Object.keys(sent).every((name) => entry.change.input[name] === sent[name]));
}

// This exact decision is recorded. Anything changed since it was sent, even
// only the disposition, is a newer draft and stays.
function settleResolution(draft, sent) {
  const kept = readDraft(draft);
  if (!kept) return;
  const same = kept.choice === sent.disposition && kept.text.trim() === sent.reason;
  storeKey(draftKey(draft), same ? null : { ...kept, sent: undefined });
}

// What moved since the text was written: the record, its protection, or a
// draft saved from another tab. Undefined means the page could not tell.
function draftChanges(draft) {
  const kept = readDraft(draft);
  const moved = (name) => Boolean(kept) && draft[name] !== undefined && kept[name] !== null && kept[name] !== undefined
    && kept[name] !== draft[name];
  // Text written while saved drafts could not be read may hide one.
  const unseen = Boolean(kept) && kept.saved === null && draft.saved > 0;
  return { kept, base: moved('base'), protection: moved('protection'), saved: moved('saved') || unseen };
}

function draftIsStale(draft) {
  const changes = draftChanges(draft);
  return changes.base || changes.protection || changes.saved;
}

function draftField(node, draft) {
  const kept = readDraft(draft);
  if (state.shownDrafts) state.shownDrafts.add(draftKey(draft));
  if (kept) node.value = kept.text;
  node.addEventListener('input', () => { writeDraft(draft, node.value); });
  return node;
}

function draftNote(draft, thing, { savedText = '', baseText = '', redraw = rerender } = {}) {
  const { kept, base, protection, saved } = draftChanges(draft);
  if (!base && !protection && !saved) return null;
  return el('div', { class: 'draft-note', role: 'status' },
    protection ? el('p', { text: `Protection changed from "${kept.protection}" to "${draft.protection}" after you wrote this.` }) : null,
    base ? el('p', { text: baseText || `This ${thing} changed after you wrote this. You wrote it at revision ${kept.base}. It is now at revision ${draft.base}.` }) : null,
    saved ? el('p', { text: savedText ? 'You also have a different saved draft:' : 'Your saved draft was cleared from another tab.' }) : null,
    saved && savedText ? el('p', { class: 'saved-draft', text: savedText }) : null,
    el('div', { class: 'decision-actions' },
      el('button', {
        class: 'button secondary', type: 'button', text: 'Keep my text',
        onclick: () => {
          const now = readDraft(draft);
          if (now) storeKey(draftKey(draft), {
            ...now, base: draft.base ?? now.base, saved: draft.saved ?? now.saved, protection: draft.protection ?? now.protection,
          });
          void redraw();
        },
      }),
      el('button', {
        class: 'button secondary', type: 'button', text: saved && savedText ? 'Use the saved draft' : 'Discard my text',
        onclick: () => { clearDraft(draft); void redraw(); },
      }),
    ),
  );
}

function draftsFor(scope) {
  const owner = draftOwner();
  return draftKeys().filter((key) => key.startsWith(owner)).map((key) => {
    const [caseId, kind, ref] = key.slice(owner.length).split('|').map(decodeURIComponent);
    return { scope: caseId, kind, ref, ...readKey(key) };
  }).filter((entry) => (entry.text || entry.choice) && !['handoff receiver', 'attach case'].includes(entry.kind) && (!scope || entry.scope === scope)
    && (entry.kind !== HANDOFF_DRAFT.kind || ((parseHandoff(entry.text).notes || parseHandoff(entry.text).checks.length || parseHandoff(entry.text).brief.length) && handoffTouched(parseHandoff(entry.text)))));
}

// Text whose form is not on this page, for example because a colleague took
// the case. Call it after the page's own fields have been built.
function keptDraftsSection(caseId, formsLoaded) {
  const kept = draftsFor(null).filter((entry) => (entry.scope === caseId || (entry.scope === 'lab' && entry.ref === 'global'))
    && !state.shownDrafts.has(draftKey(entry)));
  if (!kept.length) return null;
  const words = (entry) => (entry.kind === FINDING_KIND ? findingWords(entry.text) : entry.text);
  const why = (entry) => (entry.kind === FINDING_KIND ? "This can't be saved from this page now. Refresh to try again, or copy anything you still need." : formsLoaded || ['resolution reason', 'takeover reason'].includes(entry.kind)
    ? "The case changed and you can't submit this now. Copy anything you still need."
    : "Part of this page couldn't be loaded. Your text is still in this tab. Refresh to try again.");
  return section('Your unsent text', 'Not recorded', kept.map((entry) => (entry.kind === 'message' ? el('div', { class: 'kept-draft' },
    el('p', { class: 'row-title', text: 'Message' }),
    el('p', { class: 'row-sub', text: "You have an unsent message in this case's conversation." }),
    el('div', { class: 'decision-actions' },
      el('a', { class: 'button secondary', href: `#/cases/${encodeURIComponent(caseId)}/conversation`, text: 'Finish message' })),
  ) : el('div', { class: 'kept-draft' },
    el('p', { class: 'row-title', text: capitalize(entry.kind) }),
    el('p', { class: 'row-sub', text: why(entry) }),
    entry.choice ? el('p', { text: `You had chosen: ${dispositionName(entry.choice)}` }) : null,
    entry.text ? el('textarea', { readonly: 'readonly', 'aria-label': `Unsent ${entry.kind}`, value: words(entry) }) : null,
    el('div', { class: 'decision-actions' },
      entry.text && el('button', {
        class: 'button secondary', type: 'button', text: 'Copy text',
        onclick: async (event) => {
          const box = event.currentTarget.closest('.kept-draft').querySelector('textarea');
          try { await navigator.clipboard.writeText(words(entry)); setNotice('Text copied.', 'ok'); }
          catch { box.focus(); box.select(); setNotice('Select Copy from your browser menu. The text is selected.'); }
        },
      }),
      el('button', {
        class: 'button secondary', type: 'button', text: 'Discard text',
        onclick: () => { clearDraft(entry); void rerender(); },
      }),
    ),
  ))));
}

function dropOthersDrafts() {
  const owner = draftOwner();
  for (const key of draftKeys()) if (!key.startsWith(owner)) storeKey(key, null);
}

function confirmSignOut(event) {
  const count = state.me ? draftsFor(null).length : 0;
  if (count && !state.signOutWarned) {
    event.preventDefault();
    state.signOutWarned = true;
    setNotice(`You have unsent text in ${count === 1 ? '1 place' : `${count} places`}. Signing out deletes it. Select Sign out again to continue.`, 'error');
    return;
  }
  for (const key of draftKeys()) storeKey(key, null);
  endVisit();
}

function chatDraft(caseId) {
  const meta = state.chatDraftMeta[caseId];
  return { scope: caseId, kind: 'message', ref: caseId, saved: meta ? meta.draft_revision : undefined };
}

function announceChatSave(saved) {
  if (saved) setNotice('Your draft was saved on the previous case.', 'ok');
  else setNotice("Your draft couldn't be saved to the previous case. It's still in this tab.", 'error');
}

// ---------- Return to place ----------
// Each history entry remembers where it came from, its scroll and its focus.
const PLACE_NAMES = {
  shift: 'Shift', queue: 'queue', actions: 'Actions', search: 'Hunt', case: 'case', conversation: 'conversation', authority: 'Authority',
  coverage: 'coverage', handoffs: 'handoffs', members: 'members', profile: 'profile',
};

function place() {
  return history.state && history.state.ares ? history.state : null;
}

function savePlace(change, hash) {
  history.replaceState({ ares: true, ...(place() || {}), ...change }, '', hash || window.location.hash || '#/shift');
  state.lastHash = window.location.hash;
}

function focusKey(node) {
  if (!(node instanceof Element) || !node.closest('#view')) return null;
  if (node.id) return `#${CSS.escape(node.id)}`;
  const href = node.getAttribute('href');
  if (href) return `[href="${CSS.escape(href)}"]`;
  const label = node.getAttribute('aria-label');
  return label ? `${node.tagName.toLowerCase()}[aria-label="${CSS.escape(label)}"]` : null;
}

// The control someone last used, and the place it was used in. Tab only passes over things
// on its way out of the page, so it never counts as using them.
let used = null;
let usedPlace = null;
let tabbed = false;
let tabbing = false;
const PASSING_KEYS = ['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'F8'];
const inBox = (node) => node instanceof Element && node.matches('#view :is(textarea, input)');

function markUsed(node) {
  const control = node instanceof Element ? node.closest('#view :is(a, button, input, select, textarea, summary)') : null;
  used = (control && focusKey(control)) || used;
}

// Where to come back to when Tab led out of the page, such as to the side menu.
function placeLeft(key) {
  return !key && tabbed && usedPlace && usedPlace.hash === window.location.hash && document.querySelector(`#view ${usedPlace.focus}`) ? usedPlace : null;
}

function watchPlace() {
  let timer = null;
  const save = (from) => {
    clearTimeout(timer);
    timer = null;
    if (window.location.hash !== state.lastHash || document.getElementById('view').getAttribute('aria-busy') === 'true') return;
    // A search that failed, or is only partly back, must not replace the place to return to.
    if (state.hunt && (state.hunt.problem || state.hunt.resuming || scopeKey(state.hunt) !== scopeKey(parseHash()))) return;
    const list = document.querySelector('#view .q-rows');
    const here = place() || {};
    const { key, caret } = typingPlace(document.getElementById('view'), from);
    const now = { y: window.scrollY, listY: list ? list.scrollTop : 0, focus: key || here.focus || null, caret: key ? caret : here.caret || null };
    if (key && key === used) usedPlace = { ...now, hash: window.location.hash };
    const { y, listY, focus, caret: at } = placeLeft(key) || now;
    savePlace({ y, listY, focus, caret: at });
  };
  const soon = () => { if (!timer) timer = setTimeout(() => save(), 120); };
  document.addEventListener('scroll', soon, { capture: true, passive: true });
  document.addEventListener('focusin', soon);
  // The browser's own Back leaves a box without moving focus, so its selection is kept as it changes.
  document.addEventListener('selectionchange', () => { if (inBox(document.activeElement)) soon(); });
  // Screen readers and voice control can move focus to a link with no key or pointer event
  // first, so the caret is also read from the box as focus leaves it.
  document.addEventListener('focusout', (event) => {
    const byTab = tabbing;
    tabbing = false;
    // The box is still the active one when only the window lost focus.
    if (!inBox(event.target) || document.activeElement === event.target) return;
    if (!byTab) { tabbed = false; markUsed(event.target); }
    save(event.target);
  });
  // The caret is read before focus leaves a text box for a link or button.
  document.addEventListener('pointerdown', (event) => { save(); tabbed = false; markUsed(event.target); }, { capture: true });
  document.addEventListener('wheel', () => { tabbed = false; }, { capture: true, passive: true });
  document.addEventListener('input', (event) => { markUsed(event.target); soon(); });
  // Links and Enter leave at once, so record the place before the move.
  document.addEventListener('click', () => save(), { capture: true });
  document.addEventListener('keydown', (event) => {
    if (!PASSING_KEYS.includes(event.key)) markUsed(event.target);
    if (['Enter', 'Tab', 'F8'].includes(event.key)) save();
    tabbing = event.key === 'Tab';
    if (tabbing) tabbed = true;
  }, { capture: true });
}

function enterHistoryEntry() {
  const from = state.lastHash;
  state.lastHash = window.location.hash;
  if (!place()) savePlace({ from: from || '#/shift' });
}

function backLink() {
  const here = place();
  const from = here && here.from ? here.from : null;
  const name = from ? parseHash(from).name : null;
  if (!name) return el('a', { class: 'back', href: '#/queue', text: 'Go to queue' });
  return el('a', {
    class: 'back', href: from, text: `Back to ${PLACE_NAMES[name] || name}`,
    onclick: (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      history.back();
    },
  });
}

// ---------- One current protection state ----------
// Uses the latest hold that took effect, with that hold's own recheck. Later
// refused, declined or waiting requests sit beside it and never replace it.
const HELD = ['held', 'held_from_readback'];
const RELEASED = ['released', 'released_from_readback'];
const IN_PROGRESS_MS = 10 * 60 * 1000;
const NO_EFFECT = ['denied', 'rejected', 'ineligible', 'not_attempted'];

function holdNames(action) {
  const request = action.request || {};
  return (Array.isArray(request.target_names) ? request.target_names : []);
}

function isHold(action) {
  return Boolean(action.request) && ['bill.hold', 'bill.batch_hold'].includes(action.request.capability);
}

function tookEffect(action, invoice) {
  return isHold(action) && (action.targets || []).some((target) => HELD.includes(target.outcome)
    && (!invoice || target.invoice_name === invoice));
}

function isRelease(action) {
  return Boolean(action.request) && action.request.capability === 'bill.release';
}

function wasReleased(action, invoice) {
  return isRelease(action) && (action.targets || []).some((target) => RELEASED.includes(target.outcome)
    && target.invoice_name === invoice);
}

// Unknown unless the server recorded that this hold or release did, or did
// not, change the invoice.
function resultUnknown(action, invoice) {
  if (!isHold(action) && !isRelease(action)) return false;
  if (tookEffect(action, invoice) || wasReleased(action, invoice)) return false;
  // Until the work settles, "not attempted" is only the server's placeholder.
  if (['requested', 'dispatching', 'unknown'].includes(action.status)) return true;
  const target = (action.targets || []).find((entry) => entry.invoice_name === invoice);
  // A refusal recorded after the work began may follow a real change. Only
  // these two reasons are checked against the invoice before any write.
  if (target && target.outcome === 'ineligible'
    && (target.after || (target.before && !['target_revision_stale', 'invoice_ineligible'].includes(action.reason)))) return true;
  if (['awaiting_decision', 'refused', 'declined'].includes(action.status)) return false;
  return !(target && NO_EFFECT.includes(target.outcome));
}

function requestedAt(action) {
  return Date.parse((action.requested && action.requested.at) || action.created_at || '') || 0;
}

const CONFLICT_TEXT = {
  released_by_finance: 'Finance released the hold.',
  paid: 'The invoice was paid after the hold.',
  edited: 'The invoice was edited after the hold. The hold is no longer confirmed.',
};

// ERP revision times can differ by less than a millisecond.
function laterChange(a, b) {
  const [x, y] = [Date.parse(a), Date.parse(b)];
  return x > y || (x === y && String(a).length === String(b).length && a > b);
}

// Every change a check recorded, with the hold whose check found it.
function foundChanges(obligation) {
  const found = (obligation.owner_notifications || []).filter((note) => note.kind === 'protection_lapsed' && note.payload && note.payload.conflict)
    .map((note) => ({ actionId: note.action_id, noticeId: note.notification_id, conflict: note.payload.conflict }));
  for (const action of (obligation.actions || []).filter((entry) => entry.request)) {
    const { conflict } = action.recheck || {};
    if (conflict && !found.some((entry) => entry.actionId === action.action_id && entry.conflict.appeared_at === conflict.appeared_at)) {
      found.push({ actionId: action.action_id, conflict });
    }
  }
  return found;
}

function targetOf(action, invoice) {
  return ((action && action.targets) || []).find((entry) => entry.invoice_name === invoice) || null;
}

function releaseOf(obligation, holdId) {
  return (obligation.actions || []).find((other) => wasReleased(other, obligation.native_invoice_id) && other.request.hold_action_id === holdId) || null;
}

// Why a recorded change is not a loss: 'release' when the check found only what
// an ARES release had done, even a later release of a newer hold, 'newer' when a released hold's check found the exact
// ERP change that placed a newer ARES hold. Anything else stays a loss.
function explainedBy(obligation, conflict, holdId) {
  const invoice = obligation.native_invoice_id;
  const release = releaseOf(obligation, holdId);
  if (!conflict || !release) return null;
  if (followsRelease(conflict, release, invoice)) return 'release';
  // The same exact match, for a newer ARES hold that was released as well.
  if ((obligation.actions || []).some((other) => wasReleased(other, invoice) && (obligation.actions || []).some((hold) => tookEffect(hold, invoice)
    && hold.action_id === other.request.hold_action_id) && followsRelease(conflict, other, invoice))) return 'release';
  const freed = targetOf(release, invoice).after;
  const read = conflict.current_readback;
  if (!freed || freed.name !== invoice || freed.on_hold !== false || !read || read.name !== invoice || read.on_hold !== true) return null;
  return (obligation.actions || []).some((other) => {
    const after = tookEffect(other, invoice) && other.action_id !== holdId ? targetOf(other, invoice).after : null;
    return after && after.name === invoice && after.on_hold === true && after.modified_at === conflict.appeared_at
      && laterChange(after.modified_at, freed.modified_at);
  }) ? 'newer' : null;
}

// A change to this invoice that another hold's check found after this hold was
// placed. The older hold may have been released long ago, but its check still
// read the invoice, so what it found is a loss of the hold in place by then.
function lossFoundElsewhere(obligation, action) {
  const invoice = obligation.native_invoice_id;
  const target = targetOf(action, invoice);
  const placed = target && ((target.after && target.after.modified_at) || target.completed_at);
  if (!placed) return null;
  return foundChanges(obligation).filter(({ actionId, conflict }) => actionId !== action.action_id
    && (conflict.current_readback || {}).name === invoice && laterChange(conflict.appeared_at, placed)
    // Not a loss if it is exactly what a release of either hold had done.
    && !explainedBy(obligation, conflict, action.action_id) && !explainedBy(obligation, conflict, actionId))
    .reduce((last, entry) => (!last || laterChange(entry.conflict.appeared_at, last.conflict.appeared_at) ? entry : last), null);
}

// What became of the hold a newer case placed on the same invoice. Only the
// newest one is followed, so this never leads back to the case that asked.
function newerHold(newer, invoice, all) {
  const theirs = protectionOf((all || []).find((entry) => entry.case_id === newer.caseId) || null, all);
  const read = editedRead(theirs.finder, invoice) || (theirs.conflict || {}).current_readback;
  if (theirs.kind === 'held') return { state: 'held', label: 'Newer hold', also: '' };
  if (theirs.kind === 'released') return { state: 'released', label: 'Not on hold', also: ', and that hold was released' };
  if (theirs.kind === 'lapsed' && read && read.name === invoice && read.on_hold === false) return { state: 'lapsed', label: 'Not on hold', also: ', and a check found that hold gone too' };
  return { state: 'unsure', label: 'Not confirmed', also: ", but that hold isn't confirmed now" };
}

const NEWER_ASKS = {
  held: ['Another case has held this invoice since. Does this case still need work?', 'Held by a newer case'],
  lapsed: ['A newer hold on this invoice was lost too. Does this case still need work?', 'Newer hold also lost'],
  released: ['A newer hold on this invoice was released. Does this case still need work?', 'Newer hold released'],
  unsure: ["A newer hold on this invoice isn't confirmed. Does this case still need work?", 'Newer hold not confirmed'],
};

// ARES reads an invoice again after a check found it edited under a hold. The first
// finding stays stored. Only the newest of these later checks comes with it.
function editedCheck(action, invoice) {
  const { conflict, edited_recheck: check } = (action && action.recheck) || {};
  return action && action.status === 'needs_investigation' && action.reason === 'edited' && conflict && conflict.kind === 'edited'
    && (conflict.current_readback || {}).name === invoice && check && check.invoice_name === invoice ? check : null;
}

// Off hold, by the same proof the server asks for. Anything missing or different keeps
// the invoice blocked. It never says who took the hold off.
function editedCleared(action, invoice) {
  const check = editedCheck(action, invoice);
  const read = check && check.readback;
  return Boolean(read && check.outcome === 'not_held' && check.observed_at && check.lab_id === action.lab_id
    && String((action.request || {}).target_ref).split(':ap:')[0] === check.org_id && holdNames(action).includes(invoice)
    && read.name === invoice && read.on_hold === false && read.site_id === action.recheck.conflict.current_readback.site_id);
}

// ARES keeps reading an edited invoice until a read shows it off hold. It never does
// this for a peer invoice.
function editedOpen(action) {
  const { conflict } = (action && action.recheck) || {};
  const name = conflict && (conflict.current_readback || {}).name;
  return Boolean(name) && isHold(action) && action.status === 'needs_investigation' && action.reason === 'edited' && conflict.kind === 'edited'
    && holdNames(action).includes(name) && !editedCleared(action, name);
}

// A later check's read, when it says something about the invoice as it is now.
function editedRead(action, invoice) {
  const check = editedCheck(action, invoice);
  const read = check && check.readback;
  return read && check.outcome !== 'stale' && read.name === invoice && read.site_id === action.recheck.conflict.current_readback.site_id ? read : null;
}

function editedFound(check) {
  return { not_held: 'found the invoice off hold', still_held: 'found the invoice still on hold', paid: 'found the invoice paid',
    stale: "got a read no newer than the change, so it doesn't show whether the invoice is on hold",
    mismatched: "got a read that doesn't match an invoice ARES can hold", missing: "couldn't read the invoice" }[check.outcome] || 'has a result this page doesn\'t know';
}

function editedSaid(check) {
  return `The newest check, ${formatTime(check.checked_at) || 'at a time not recorded'}, ${editedFound(check)}.`;
}

// The newest hold request, when ARES stopped it after approval and before it began.
function stoppedHold(obligation) {
  const last = ((obligation && obligation.actions) || []).filter(isHold).sort((a, b) => requestedAt(a) - requestedAt(b)).at(-1);
  return last && neverBegan(last) ? last : null;
}

// The server records this code on a hold only when no work on it had begun.
function neverBegan(action) {
  return action.status === 'refused' && ((action.refused && action.refused.code) || action.reason) === 'authority_changed';
}

const NEVER_BEGAN = 'The approval evidence changed after this hold was approved, so ARES stopped it before it began. Nothing was sent to the ERP.';

function reasonWords(reason) {
  return reason === 'authority_changed' ? 'approval evidence changed before it began' : plainText(reason);
}

function protectionOf(obligation, all) {
  if (!obligation) return { kind: 'unknown', label: 'Unknown', tone: 'warn', action: null, others: [], text: "Protection couldn't be loaded." };
  const invoice = obligation.native_invoice_id;
  const actions = (Array.isArray(obligation.actions) ? obligation.actions : []).slice()
    .sort((a, b) => requestedAt(a) - requestedAt(b));
  const action = actions.filter((entry) => tookEffect(entry, invoice)).at(-1) || null;
  const later = actions.filter((entry) => entry !== action && (!action || requestedAt(entry) > requestedAt(action)));
  // A release of an older hold says nothing about a hold placed after it.
  const endsHold = (entry) => wasReleased(entry, invoice) && (!action || entry.request.hold_action_id === action.action_id
    || Date.parse(targetOf(entry, invoice).completed_at) >= Date.parse(targetOf(action, invoice).completed_at));
  const last = later.filter((entry) => resultUnknown(entry, invoice) || endsHold(entry)).at(-1) || null;
  const elsewhere = action ? lossFoundElsewhere(obligation, action) : null;
  const released = last && wasReleased(last, invoice) ? last : null;
  const base = { action, others: later };
  if (last && !released) {
    return { ...base, kind: 'unknown', label: 'Unknown', tone: 'warn', at: last.updated_at,
      // A person is needed once it is not simply in progress, or if the hold
      // before it had already lapsed.
      stuck: !['requested', 'dispatching'].includes(last.status) || !(serverNow() - Date.parse(last.updated_at) < IN_PROGRESS_MS)
        || Boolean(elsewhere || (action && action.recheck && action.recheck.conflict)),
      text: `A ${isRelease(last) ? 'release' : action ? 'newer hold' : 'hold'} was requested and its result isn't known.` };
  }
  if (!action) return { ...base, kind: 'none', label: 'No hold', tone: '', text: 'No hold has taken effect on this case.' };
  if (released) {
    const freed = targetOf(released, invoice).after;
    const since = freed ? foundChanges(obligation).filter(({ conflict }) => (conflict.current_readback || {}).name === invoice
      && laterChange(conflict.appeared_at, freed.modified_at)).at(-1) : null;
    return { ...base, kind: 'released', label: 'Released', tone: '', at: released.updated_at,
      text: `The hold was released through ARES.${since ? ` The invoice changed again after that. A check found the change ${formatTime(since.conflict.observed_at)}.` : ''}` };
  }
  const recheck = action.recheck || {};
  const own = recheck.conflict || null;
  const ownIsMine = own && ((own.current_readback || {}).name || invoice) === invoice;
  const moved = elsewhere && (!ownIsMine || laterChange(elsewhere.conflict.appeared_at, own.appeared_at)) ? elsewhere : null;
  const conflict = moved ? moved.conflict : own;
  const newer = (all || []).flatMap((entry) => (entry.case_id !== obligation.case_id && entry.org_id === obligation.org_id
    ? (entry.actions || []).filter((other) => tookEffect(other, invoice) && requestedAt(other) > requestedAt(action))
      .map((other) => ({ other, caseId: entry.case_id })) : []))
    .sort((a, b) => requestedAt(a.other) - requestedAt(b.other)).at(-1) || null;
  // A conflict can be about this invoice, another invoice in the same batch
  // hold, or the peer that must stay payable. Only the first two are lost holds.
  const changed = conflict ? (conflict.current_readback && conflict.current_readback.name) || invoice : null;
  if (conflict && changed !== invoice && !holdNames(action).includes(changed)) {
    if (!newer) {
      return { ...base, kind: 'peer', label: 'Peer changed', tone: 'warn', at: conflict.observed_at, changedAt: conflict.appeared_at,
        text: `The hold was in place at this check. The peer invoice, ${changed}, has changed.` };
    }
  } else if (conflict) {
    if (changed !== invoice) {
      return { ...base, conflict, kind: 'lapsed', label: 'Lapsed', tone: 'danger', at: conflict.observed_at, changedAt: conflict.appeared_at,
        text: `The batch hold no longer covers ${changed} (${plainText(conflict.kind)}).` };
    }
    if (newer) {
      const now = newerHold(newer, invoice, all);
      return { ...base, newer, newerNow: now.state, kind: 'superseded', label: now.label, tone: 'warn', at: conflict.observed_at,
        text: `A check found this hold gone. Another case has held the invoice since${now.also}. Use that case for its current state.` };
    }
    const finder = moved ? actions.find((entry) => entry.action_id === moved.actionId) : action;
    return { ...base, conflict, finder, check: editedCheck(finder, invoice), foundBy: finder ? finder.action_id : moved.actionId, kind: 'lapsed', label: 'Lapsed', tone: 'danger', at: conflict.observed_at, changedAt: conflict.appeared_at,
      text: CONFLICT_TEXT[conflict.kind] || `The hold no longer matches the invoice (${plainText(conflict.kind) || 'reason not recorded'}).` };
  }
  if (newer) {
    const now = newerHold(newer, invoice, all);
    return { ...base, newer, newerNow: now.state, kind: 'superseded', label: now.label, tone: 'warn', at: recheck.last_checked_at,
      text: `Another case has held this invoice since${now.also}. Use that case for its current state.` };
  }
  const checked = !checkedInstead(action, invoice) && (obligation.work_items || []).some((work) => work.kind === 'invoice.recheck'
    && work.action_id === action.action_id && work.status === 'completed');
  if (recheck.last_result === 'held' && checked) {
    const due = Date.parse(recheck.next_at || '');
    if (Number.isFinite(due) && due < serverNow()) {
      return { ...base, kind: 'overdue', label: 'Check overdue', tone: 'warn', at: recheck.last_confirmed_at,
        text: `The hold was in place when last checked. The next check was due ${formatTime(recheck.next_at)}.` };
    }
    return { ...base, kind: 'held', label: 'Held', tone: 'ok', at: recheck.last_confirmed_at,
      text: `An independent check found the hold in place.${recheck.next_at ? ` Next check due ${formatTime(recheck.next_at)}.` : ''}` };
  }
  if (recheck.last_result === 'held') {
    return { ...base, kind: 'unchecked', label: 'Not checked', tone: 'warn', at: action.updated_at,
      stuck: action.status === 'needs_investigation',
      text: action.reason === 'peer_not_payable' ? "The hold was placed, but the peer invoice couldn't be confirmed as payable."
        : 'The hold was placed. No independent check has confirmed it.' };
  }
  return { ...base, kind: 'unknown', label: 'Unknown', tone: 'warn', at: recheck.last_checked_at, stuck: action.status === 'needs_investigation',
    text: recheck.last_result === 'not_held' ? 'The last check did not find the hold.' : "The last check couldn't confirm the hold." };
}

// A recheck conflict can be about the peer invoice while the hold is still there.
function conflictIsAboutPeer(obligation, conflict, actionId) {
  const name = conflict && conflict.current_readback && conflict.current_readback.name;
  const action = (obligation.actions || []).find((entry) => entry.action_id === actionId);
  return Boolean(name) && name !== obligation.native_invoice_id && !(action && holdNames(action).includes(name));
}

function noticeIsAboutPeer(obligation, notice) {
  const payload = notice.payload || {};
  return conflictIsAboutPeer(obligation, payload.conflict, payload.action_id);
}

function waitingRequests(obligation) {
  return ((obligation && obligation.actions) || []).filter((action) => action.status === 'awaiting_decision');
}

// Requests this person can act on. Nobody approves their own. A batch hold can
// only be declined, and the person who asked for it may do that too.
function waitingForMe(obligation) {
  return state.me.can_write
    ? waitingRequests(obligation).filter((action) => isBatch(action) || !(action.requested && action.requested.by === state.me.principal_id)) : [];
}

function waitingDecision(obligation) {
  return { forMe: waitingForMe(obligation)[0] || null, any: waitingRequests(obligation)[0] || null };
}

// Who has to act on the waiting request, and what they can do with it.
function waitingWords({ forMe, any }, also = '') {
  if (isBatch(forMe || any)) return `Batch hold can't run. ${forMe ? 'Decline it with a reason.' : 'An operator or owner can decline it.'}`;
  return `${actionLabel(forMe || any)} is${also} waiting for ${forMe ? 'your decision' : 'another lab member'}.`;
}

// Why a case needs a person, or null. Lapses come first because loss is live.
// Closing a case changes neither the hold nor a waiting request, so the case
// status is not considered here.
function needOf(obligation, protection) {
  if (protection.kind === 'lapsed') return { rank: 0, label: 'Lapsed', text: protection.text };
  const { forMe } = waitingDecision(obligation);
  if (forMe) return { rank: 1, label: 'Decision', text: waitingWords({ forMe }) };
  // Scheduled checks stop here until someone looks, so it needs a person.
  if (protection.stuck || protection.kind === 'peer') return { rank: 2, label: protection.label, text: protection.text };
  return null;
}

// Test episodes stored with a simulated source record. They are real rows, not
// real work, so they are marked and never counted with it. Null means the
// source record couldn't be read. That case stays listed and is never guessed.
function isSimulated(obligation) {
  const { record } = (obligation && obligation.observation) || {};
  return record ? record.record_kind === 'simulated_episode_source' : null;
}

const simulatedRecord = (record) => (record && record.unread ? null : isSimulated({ observation: { record } }));

// A stored record whose contents can't be read comes back with only its address. It
// keeps its place in the list, marked unread, so it can't hide or break the others.
function takeRecord(row) {
  if (!row || row.subject || !row.org_id) return row;
  return { ...row, unread: true, native_id: row.native_id || String(row.ref || '').slice(0, 8), subject: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id } };
}

// Live work carries no mark. Anything that isn't a plain yes or no is unknown.
const typeWord = (simulated) => (simulated === false ? '' : simulated === true ? 'Simulated' : 'Type unknown');
const typeMark = (simulated) => (simulated === false ? null : el('span', { class: 'sim-mark', text: typeWord(simulated) }));

// Adds each case the obligations answer left out, marked unread, so a short
// answer can't make a case, or the doubt about it, disappear.
function withUnread(obligations, items) {
  const read = new Set(obligations.map((entry) => entry.case_id));
  return [...obligations, ...(items || []).filter((item) => !read.has(item.case_id) && read.add(item.case_id)).map((item) => ({
    unread: true, case_id: item.case_id, case_revision: item.revision, case_status: item.status, owner: item.owner, owner_display_name: item.owner_display_name || item.owner,
    org_id: item.scope.org_id, source: item.scope.source, native_invoice_id: item.scope.native_invoice_id, opened_at: item.opened_at,
    assessed_severity: item.assessed_severity, finding_id: item.finding_id, observation: null, actions: [],
  }))];
}

const unreadIn = (obligations) => obligations.filter((entry) => entry.unread).length;
// "2+" when some cases couldn't be read, because more of them may need someone.
const needsCount = (count, obligations) => `${count}${unreadIn(obligations) ? '+' : ''}`;
function needsEmpty(obligations) {
  const unread = unreadIn(obligations);
  return unread ? `Nothing found in the cases that could be read. ${unread} couldn't be.` : QUEUE_EMPTY.needs;
}

// The one list behind Needs you in the queue, its count and Shift.
function casesNeedingYou(obligations) {
  return byUrgency(obligations.filter((entry) => !entry.unread && !isSimulated(entry)).map((entry) => queueEntry(caseFromObligation(entry), entry, obligations)).filter((entry) => entry.need));
}

// What to do once ARES has read an edited invoice again.
function editedStep(protection, any) {
  const { check, finder } = protection;
  const again = finder && editedOpen(finder) && finder.recheck.next_at ? ` ARES is due to read it again ${formatTime(finder.recheck.next_at)}.` : '';
  if (check.outcome === 'not_held' && !editedOpen(finder)) return `${editedSaid(check)} Closing the case won't restore the hold.${any ? '' : ' If the invoice still needs one, see Response for whether a new hold can be requested. The usual evidence and approval rules apply.'}`;
  if (check.outcome === 'still_held') return `Ask Finance whether the change was intended. That step is outside ARES. ${editedSaid(check)} ARES refuses another hold until a check finds it off hold.${again}`;
  if (check.outcome === 'paid') return "Ask Finance whether the payment was right. That step is outside ARES. A new hold can't stop it.";
  return `Ask Finance to check the invoice in the ERP. That step is outside ARES. ${editedSaid(check)} ARES refuses another hold until a check finds it off hold.${again}`;
}

function lapseStep(isOpen) {
  return isOpen ? "Ask Finance whether this change was intended, then check the invoice again in the ERP. Both steps are outside ARES. Closing the case won't restore the hold."
    : "Closing this case didn't restore the hold. Ask Finance what should happen to this invoice next. That step is outside ARES.";
}

function nextStep(item, obligation, protection) {
  if (!obligation) return "Refresh to try again. Don't rely on a hold until this loads.";
  const isOpen = item.status === 'open';
  const { forMe, any } = waitingDecision(obligation);
  const { kind, stuck } = protection;
  if (kind === 'lapsed') {
    return `${isOpen && protection.check ? editedStep(protection, any) : lapseStep(isOpen)}${any ? ` ${waitingWords({ forMe, any }, ' also')}` : ''}`;
  }
  const alsoWaiting = any ? ` ${waitingWords({ any }, ' also')}` : '';
  if (kind === 'peer' && !forMe) return `Check why the peer invoice changed. The hold isn't confirmed after this check.${alsoWaiting}`;
  if (stuck && !forMe) return `Don't rely on the hold. Ask Finance to check the invoice. That step is outside ARES.${alsoWaiting}`;
  if (any) {
    return `${waitingWords({ forMe, any })}${
      kind === 'superseded' ? ` Another case has held this invoice since.${protection.newerNow === 'held' ? '' : " Don't rely on that hold."}`
        : stuck || ['peer', 'overdue', 'unknown', 'unchecked'].includes(kind) ? " Don't rely on the current hold until someone checks it." : ''}`;
  }
  if (kind === 'superseded') {
    return { held: 'Another case has held this invoice since. Use that case for its current state.',
      lapsed: "Follow up on the case with the newer hold. That hold was lost too. Closing this case won't restore either one.",
      released: 'Read the case with the newer hold first. That hold was released through ARES.',
      unsure: "Don't rely on the newer hold until a check confirms it. Follow it up on that case." }[protection.newerNow];
  }
  if (['overdue', 'unknown', 'unchecked'].includes(kind)) return "Don't rely on the hold until a new check confirms it.";
  if (isOpen && stoppedHold(obligation)) return `${NEVER_BEGAN} See Response for whether a new hold can be requested.`;
  if (!isOpen) return 'This case is resolved.';
  return (standingFindings(obligation) || []).length ? 'Decide what the finding means for this case. Resolve it, hand it off or keep investigating.' : 'Review the evidence and choose the next step.';
}

function attemptText(action) {
  const result = action.status === 'awaiting_decision' ? 'waiting for a decision' : plainText(action.status) || 'result not recorded';
  const detail = ['refused', 'declined'].includes(action.status) && action.reason && action.reason !== 'operator_declined'
    ? ` (${reasonWords(action.reason)})` : '';
  return `${actionLabel(action)} requested ${formatTime(action.requested && action.requested.at)}: ${result}${detail}`;
}

const SOURCE_WORDS = { fresh: ['Current', ''], stale: ['Out of date', 'warn-text'], unknown: ['No confirmed read', 'warn-text'], unavailable: ['Not collected', ''] };

// Why the last try to read a source failed. The server sends only these codes.
const FAILURE_WORDS = {
  source_not_configured: "it isn't set up", config_invalid: "its settings aren't valid", credential_unavailable: "its sign-in details couldn't be read",
  source_unreachable: "ARES couldn't reach it", source_timeout: 'it took too long to answer', source_auth_failed: 'it refused the sign-in',
  source_http_error: 'it answered with an error', source_response_invalid: "its answer couldn't be read", source_data_invalid: "its records didn't make sense", source_read_failed: 'no reason was recorded',
};

// What a source's last good read couldn't show, as its collector reported it. The server
// sends only these codes. A log the collector couldn't read is "missing". "partial" is a
// log it read but that doesn't hold everything, "left" is outside what it collects, and
// "from" says where records came from, which is not a limit. None of them is a failed try.
const NOTICE_WORDS = {
  agent_tool_decisions_unavailable_p08_tables_absent: ['missing', 'The log of tool requests.'],
  agent_action_receipts_unavailable_p08_tables_absent: ['missing', 'The log of actions agents asked for.'],
  agent_tool_decision_input_provenance_unavailable_p08_tables_absent: ['missing', 'What an agent was given before it asked for a tool.'],
  mail_envelope_unavailable: ['missing', 'Details for some mail.'],
  agent_action_prior_revision_history_unavailable: ['partial', "Agent actions: only the revision each read finds. Earlier ones can't be recovered."],
  product_http_route_and_session_not_recorded_by_p04: ['partial', "Work steps: the web route and session aren't recorded."],
  erp_current_snapshot_only: ['partial', 'Invoices: only as they stood at each read.'],
  erp_prior_revision_history_unavailable: ['partial', "Invoices: earlier revisions aren't available."],
  identity_current_account_state_only: ['partial', 'Accounts: only as they stood at each read.'],
  identity_site_local_role_state_partial: ['partial', 'Roles set inside each app: only part of them.'],
  keycloak_current_realm_roles_not_historical: ['partial', 'Sign-in roles: only as they stood at each read, not when they changed.'],
  keycloak_retained_events_only: ['partial', 'Sign-in events: only those the sign-in service still keeps.'],
  mail_current_mailbox_only: ['partial', 'Mail: only what was in the mailbox at each read.'],
  settlement_result_steps_only: ['partial', 'Settlements: only the steps that record a result.'],
  ticketing_public_articles_only: ['partial', 'Tickets: only public messages.'],
  agent_non_business_queue_items_excluded: ['left', "Queue items that aren't business work."],
  operator_action_receipts_excluded: ['left', 'Actions people asked for.'],
  mail_envelope_metadata_only: ['left', 'Everything in a message except who, when and its ID.'],
  mail_message_content_excluded: ['left', 'What messages say.'],
  mail_non_org_messages_excluded: ['left', 'Mail with nobody from the organization on it.'],
  ticketing_internal_notes_excluded: ['left', 'Internal notes on tickets.'],
  agent_action_receipts_from_persisted_p08_actions: ['from', 'Agent actions come from the saved action log.'],
  agent_assignment_receipts_from_p04_work_steps: ['from', 'Assignments come from work steps.'],
  agent_tool_decision_input_provenance_from_turn_packet: ['from', 'What an agent was given comes from the packet sent with its turn.'],
  agent_tool_decisions_from_persisted_p08_receipts: ['from', 'Tool requests come from the saved request log.'],
};
const NOTICE_GROUPS = [['missing', 'Unavailable'], ['partial', 'Partial'], ['left', 'Not collected'], ['from', 'Where records come from']];

// "none" is a read with no recorded limit, "unsent" an answer that has no such field, and
// "" a source with no good read to speak of. A code this page doesn't know is still a limit.
function readLimits(entry) {
  const at = entry.source_read_at || entry.last_read_at;
  if (!at || entry.state === 'unavailable') return { kind: '', items: {} };
  if (!Array.isArray(entry.collector_notices)) return { kind: 'unsent', items: {} };
  const items = {};
  let unknown = false;
  for (const code of new Set(entry.collector_notices)) {
    const known = Object.hasOwn(NOTICE_WORDS, code) ? NOTICE_WORDS[code] : null;
    if (known) (items[known[0]] ||= []).push(known[1]); else unknown = true;
  }
  if (unknown) (items.left ||= []).push("Something this page doesn't have words for.");
  return { kind: items.missing ? 'missing' : items.partial || items.left ? 'partial' : 'none', items };
}

const limitsWords = (entry) => ({ missing: 'a log was unavailable', partial: 'some things are left out', none: 'none recorded', unsent: 'not known' })[readLimits(entry).kind];

function limitsList(entry) {
  const { kind, items } = readLimits(entry);
  if (!kind) return null;
  return el('div', { class: 'read-limits', dataset: { limits: kind } },
    kind === 'unsent' ? el('p', { text: "This answer doesn't say what the last good read left out." })
      : kind === 'none' ? el('p', { text: "No limits were recorded for the last good read. That doesn't prove it was complete." })
        : el('p', { text: 'Limits of the last good read. These are not failed tries.' }),
    NOTICE_GROUPS.filter(([name]) => items[name]).map(([name, label]) => el('p', {}, el('strong', { class: name === 'missing' ? 'warn-text' : '', text: `${label}:` }), ` ${items[name].join(' ')}`)));
}

// Four separate facts: the last good read, a failed try since then, the last event,
// and the server's own verdict on age. A quiet source is not a failed one, and a
// recent good read doesn't hide a failure after it.
function sourceFacts(entry) {
  const [word, tone] = SOURCE_WORDS[entry.state] || [capitalize(plainText(entry.state)), 'warn-text'];
  const failing = Boolean(entry.last_error);
  const never = entry.state === 'unavailable';
  return {
    failing, word: !failing ? word : entry.state === 'fresh' ? 'Last try failed' : `${word}, last try failed`, tone: failing ? 'warn-text' : tone,
    read: never ? '' : entry.source_read_at ? whenAgo(entry.source_read_at) : 'none recorded',
    failure: failing ? `${whenAgo(entry.last_attempt_at)}, because ${FAILURE_WORDS[entry.last_error] || 'of a reason this page doesn\'t know'}` : '',
    event: never ? '' : entry.last_event_at ? whenAgo(entry.last_event_at) : entry.last_event_at === null ? 'none stored' : 'not reported',
  };
}

// The newest failed try, once it is no longer the current state. Only that one is stored,
// so this never says when trouble began, how long it lasted or how often it happened.
// Recovery needs a good read that is later than the failure.
function pastFailure(entry) {
  if (entry.state === 'unavailable' || entry.last_error) return { kind: '', side: '', line: '' };
  const { last_failure_at: at } = entry;
  if (at === undefined) return { kind: 'unknown', side: 'Past failures: not reported.', line: 'past failures not reported' };
  if (at === null) return { kind: 'none', side: 'Past failures: none recorded.', line: 'no past failure recorded' };
  const tried = `${whenAgo(at)}, because ${FAILURE_WORDS[entry.last_failure_reason] || "of a reason this page doesn't know"}`;
  if (!(Date.parse(entry.source_read_at) > Date.parse(at))) return { kind: 'unproven', side: `Last failed try: ${tried}. No later good read is confirmed.`, line: `last failed try ${tried}, with no later good read confirmed` };
  if (entry.state !== 'fresh') return { kind: 'old', side: `Last failed try: ${tried}. A later read succeeded, but it's out of date now.`, line: `last failed try ${tried}, before that good read` };
  return { kind: 'recovered', side: `Recovered. Last failed try: ${tried}. A later read succeeded.`, line: `recovered after a failed try ${tried}` };
}

const recoveredIn = (list) => list.filter((entry) => pastFailure(entry).kind === 'recovered').length;

// The background worker hands work to Zoltra. Its run says nothing about any source.
function workerFact(sources) {
  const worker = sources && sources.worker;
  if (!worker) return { text: "The background worker's last run couldn't be checked.", tone: 'warn-text' };
  if (!worker.last_run_at) return { text: 'No run of the background worker is recorded.', tone: 'warn-text' };
  const failed = worker.last_result !== 'ok';
  return { text: `Background worker last ran ${whenAgo(worker.last_run_at)}${failed ? worker.last_result === 'error' ? ', and that run failed' : ', result not recorded' : ''}.`, tone: failed ? 'warn-text' : '' };
}

// When a source was read and when this item last had a record are separate facts.
function sourceFreshness(name, newest) {
  const { sources, at } = state.status;
  const list = sources && Array.isArray(sources.sources) ? sources.sources : null;
  const entry = (list || []).find((each) => each.source === name);
  const facts = entry ? sourceFacts(entry) : null;
  const read = facts ? facts.failing ? `${name}: ${facts.word.toLowerCase()}, ${facts.failure}. Last good read: ${facts.read}.`
    : `${name}: ${facts.word.toLowerCase()}${entry.source_read_at ? `, last read ${facts.read}` : ''}.`
    : !at ? 'Checking when this source was last read.' : list ? `${name}: no read status recorded.` : "Source reads couldn't be checked.";
  return `${read} ${newest === undefined ? "The newest record about this item couldn't be loaded." : newest ? `Newest record about this item came in ${formatTime(newest)}.` : 'No record about this item is stored.'}`;
}

// The source reads can arrive after the page, so this line is filled in again.
function sourceFact(item, caseState) {
  const name = item.scope.source;
  const newest = caseState ? caseState.source_read_at || null : undefined;
  const node = el('dd', { class: 'source-fact', text: sourceFreshness(name, newest) });
  node.repaint = () => { const text = sourceFreshness(name, newest); if (node.textContent !== text) node.textContent = text; };
  return node;
}

// Defender text can misstate an amount. The stored record is what counts.
const TEXT_CURRENCIES = 'USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|CNY|INR|SEK|NOK|DKK|MXN|BRL|SGD|HKD|ZAR';
const SYMBOL_CURRENCIES = { $: ['USD', 'CAD', 'AUD', 'NZD', 'MXN', 'SGD', 'HKD'], '€': ['EUR'], '£': ['GBP'], '¥': ['JPY', 'CNY'] };

function amountNote(text, record) {
  const amount = formatAmount(record);
  if (!amount || typeof text !== 'string') return null;
  const { currency = 'USD', amount_minor: raw } = record.facts;
  const digits = minorDigits(currency);
  const stored = storedDigits(record, currency);
  const number = '\\d[\\d,]*(?:\\.\\d+)?';
  const found = text.matchAll(new RegExp(`([$€£¥])\\s?(${number})|\\b(${TEXT_CURRENCIES})\\s?(${number})|(${number})\\s?(minor units|cents|dollars|${TEXT_CURRENCIES})\\b`, 'g'));
  const agrees = (match) => {
    const value = Number((match[2] || match[4] || match[5]).replace(/,/g, ''));
    const unit = match[6];
    if (unit === 'cents') return value === Number(raw);
    if (unit === 'minor units') return value * 10 ** stored === Number(raw) * 10 ** digits;
    const named = match[1] ? SYMBOL_CURRENCIES[match[1]] : unit === 'dollars' ? SYMBOL_CURRENCIES.$ : [match[3] || unit];
    return named.includes(currency) && Math.round(value * 10 ** stored) === Number(raw);
  };
  if ([...found].every(agrees)) return null;
  return el('p', { class: 'fact-note', text: `Amounts in this text aren't checked. The source record says ${amount}.` });
}

function afterRef(ref) {
  const text = typeof ref === 'string' ? ref : '';
  return text.includes(':ap:') ? text.slice(text.indexOf(':ap:') + 4) : text;
}

// Every reply recorded for this case, or null when they couldn't be read.
function repliesOf(obligation) {
  return Array.isArray(obligation.replies) ? obligation.replies : null;
}

// Only the server's own match against the ticket counts as verified. Work that
// is queued, or finished without a matching receipt, is never shown as sent.
function replyState(reply) {
  const check = `so check ${reply.ticket_id ? `ticket ${reply.ticket_id}` : 'the ticket'} before you reply.`;
  if (reply.verified && reply.reply_article) return { label: 'Verified', tone: 'ok', text: 'Found on the ticket, posted by the support account with this text.' };
  if (reply.reply_article) return { label: 'Not verified', tone: 'warn', text: `${reply.reply_article.internal ? "An internal note is on the ticket, which the customer can't see." : 'A reply is on the ticket.'} ARES couldn't confirm it as the queued customer reply.` };
  if (reply.outcome === 'refused') return { label: 'Not sent', tone: 'danger', text: `Refused${reply.detail ? ` (${plainText(reply.detail)})` : ''}.` };
  if (!reply.outcome && reply.status === 'refused') return { label: 'Not sent', tone: 'danger', text: 'Refused before it began; nothing was sent.' };
  if (!reply.outcome && reply.status === 'queued') return { label: 'Queued', tone: 'warn', text: 'Waiting to be sent.' };
  if (!reply.outcome && ['claimed', 'begun'].includes(reply.status)) return { label: 'In progress', tone: 'warn', text: `No result yet. It may already be on the ticket, ${check}` };
  return { label: 'Result unknown', tone: 'warn', text: `It may have been sent, ${check}` };
}

// Whether a refused try was followed by one for the same request that was found
// on the ticket. The refusal stays in the history, but leaves nothing open.
// Nothing settles a try whose result is unknown.
function laterFound(replies, reply) {
  return Boolean(reply.action_id) && replyState(reply).label === 'Not sent'
    && replies.slice(replies.indexOf(reply) + 1).some((later) => later.action_id === reply.action_id && replyState(later).label === 'Verified');
}

const LATER_FOUND = ' A later try was found on the ticket.';

// What was found on the ticket, and the replies that still leave a question.
function customerTold(replies) {
  const found = replies.filter((reply) => replyState(reply).label === 'Verified').length;
  const before = replies.filter((reply) => laterFound(replies, reply)).length;
  return { open: replies.filter((reply) => replyState(reply).label !== 'Verified' && !laterFound(replies, reply)),
    said: !found ? '' : `${found === 1 ? '1 reply' : `${found} replies`} found on the ticket.${!before ? '' : before === 1 ? " 1 earlier try wasn't sent." : ` ${before} earlier tries weren't sent.`}` };
}

// The replies already on the ticket when a check's finding ended the hold. It compares
// recorded times only. What a reply says is shown word for word and never judged here.
function toldBefore(obligation, { kind, conflict }) {
  const at = Date.parse((conflict || {}).appeared_at);
  if (kind !== 'lapsed' || !Number.isFinite(at) || (conflict.current_readback || {}).name !== obligation.native_invoice_id) return null;
  const replies = repliesOf(obligation) || [];
  const found = replies.filter((reply) => replyState(reply).label === 'Verified');
  const before = found.filter((reply) => Date.parse(reply.reply_article.created_at) < at);
  if (!before.length) return null;
  const what = `${{ released_by_finance: 'Finance released the hold', paid: 'the invoice was paid' }[conflict.kind] || 'the invoice changed'}, ${formatTime(conflict.appeared_at)}`;
  const who = before.length < found.length ? `${before.length} of them ${before.length === 1 ? 'was' : 'were'}` : ['It was', 'Both were'][found.length - 1] || `All ${found.length} were`;
  // A reply that may have gone out later is never called missing.
  const none = replies.every((reply) => before.includes(reply) || replyState(reply).label === 'Not sent');
  return { before, what, said: ` ${who} sent before ${what}.${none ? ' No later reply is recorded.' : ''}` };
}

function replyBlock(reply, action, replies, early) {
  const { label, tone, text } = replyState(reply);
  const sent = reply.reply_article;
  const where = [reply.ticket_id ? `Ticket ${reply.ticket_id}` : 'Ticket not recorded', sent ? `${sent.internal ? 'note' : 'reply'} ${sent.id}` : null, sent && sent.created_at ? formatTime(sent.created_at) : null].filter(Boolean).join(', ');
  const said = (title, words) => [el('p', { class: 'row-sub', text: title }), el('blockquote', { text: words })];
  return el('div', { class: 'reply' },
    el('p', {}, el('span', { class: `pill ${tone}`, text: label }), ` ${where}`),
    el('p', { class: 'row-sub', text: `${text}${laterFound(replies, reply) ? LATER_FOUND : ''}` }),
    early && early.before.includes(reply) ? el('p', { class: 'fact-note', text: `Sent before ${early.what}.` }) : null,
    action && reply.action_id !== action.action_id ? el('p', { class: 'row-sub', text: 'For a different request on this case.' }) : null,
    reply.body ? said(reply.verified ? 'Text posted' : label === 'Not sent' ? 'Text not sent' : 'Text queued', reply.body) : null,
    sent && sent.body && sent.body !== reply.body ? said('Text on the ticket', sent.body) : null);
}

function replySummary(replies) {
  if (!replies) return 'unknown';
  const counts = new Map();
  for (const reply of replies) { const { label } = replyState(reply); counts.set(label, (counts.get(label) || 0) + 1); }
  return [...counts].map(([label, count]) => `${count} ${label.toLowerCase()}`).join(', ') || 'none recorded';
}

// The payment systems' last recorded states, in plain words.
const PAYMENT_WORDS = {
  charge: { NOT_STARTED: 'not started', PENDING: 'pending', SUCCESS: 'succeeded', PAYMENT_FAILURE: 'failed', PLUGIN_FAILURE: 'provider error', UNKNOWN: 'unknown' },
  settlement: { NONE: 'none recorded', PENDING_SETTLEMENT: 'pending', SETTLED: 'settled', NEEDS_RECONCILIATION: 'needs a check' },
  erp: { NOT_MIRRORED: 'not copied', OPEN: 'open', RECONCILED: 'matched', NEEDS_RECONCILIATION: 'needs a check' },
};

// Only a recorded link counts. The case source, invoice number and amount never do.
function paymentFact(payment) {
  const links = payment && Array.isArray(payment.links) ? payment.links : [];
  if (payment && payment.state === 'unlinked') return el('p', { text: 'Not linked. ARES has no recorded link from this case to a payment.' });
  if (!payment || payment.state !== 'linked' || !links.length) return el('p', { text: "Unknown. The payment records couldn't be read, so this case may have a payment." });
  const word = (kind, value) => PAYMENT_WORDS[kind][value] || plainText(value).toLowerCase() || 'unknown';
  return links.map((link) => el('div', { class: 'reply' },
    el('p', { text: `${formatAmount({ facts: link }) || 'Amount not recorded'}, payment ${link.business_payment_ref}` }),
    el('p', { class: 'row-sub', text: `Overall: ${plainText(link.workflow_status) || 'unknown'}. Charge: ${word('charge', link.kill_bill_payment_status)}. Settlement: ${word('settlement', link.formance_settlement_status)}. ERP copy: ${word('erp', link.erpnext_mirror_status)}.` }),
    link.needs_reconciliation ? el('p', { class: 'fact-note', text: `Marked for a check${link.reconciliation_reason ? `: ${plainText(link.reconciliation_reason)}` : ''}.` }) : null,
    el('p', { class: 'row-sub', text: `As recorded ${formatTime(link.updated_at)}. This isn't a live check.` })));
}

// A batch hold's check reads only the first invoice in the batch. Returns that
// invoice when it isn't this one.
function checkedInstead(action, invoice) {
  const [first] = holdNames(action);
  return first && first !== invoice ? first : null;
}

// What the checks on one hold found.
function holdChecks(obligation, action) {
  const invoice = obligation.native_invoice_id;
  const recheck = action.recheck || {};
  const checks = (obligation.work_items || []).filter((work) => work.kind === 'invoice.recheck'
    && work.action_id === action.action_id && work.status === 'completed');
  // The account that placed the hold also reads it back. That is not an
  // independent check, so only a later confirmation counts here.
  const ownRead = action.impact && action.impact.recorded_at;
  const confirmed = Boolean(checks.length && (recheck.last_result === 'held' || Date.parse(recheck.last_confirmed_at) > Date.parse(ownRead)));
  return { recheck, checks, confirmed, aboutPeer: conflictIsAboutPeer(obligation, recheck.conflict, action.action_id), gone: holdGone(recheck.conflict, invoice) };
}

function holdGone(conflict, invoice) {
  const read = conflict && conflict.current_readback;
  return Boolean(conflict && (conflict.kind === 'released_by_finance' || (read && read.name === invoice && read.on_hold === false)));
}

// Names the server sent with this lab's cases.
function ownerNames(all) {
  return Object.fromEntries((all || []).map((entry) => [entry.owner, entry.owner_display_name]));
}

// What this case's own records tie together. Each line comes from a recorded
// reference. A missing link is named, never filled in from a matching number.
function joinedFacts(item, obligation, all, labels = {}) {
  if (!obligation) return el('p', { class: 'empty', text: "These records couldn't be loaded. Refresh to try again." });
  const invoice = item.scope.native_invoice_id;
  const observation = obligation.observation;
  const record = observation ? observation.record : null;
  const protection = protectionOf(obligation, all);
  const holds = (obligation.actions || []).filter(isHold).sort((a, b) => requestedAt(a) - requestedAt(b));
  const action = protection.action || holds.at(-1) || null;
  const names = { ...ownerNames(all), ...labels };
  const person = (id) => names[id] || (id === obligation.owner ? obligation.owner_display_name : null)
    || (id === state.me.principal_id ? state.me.display_name : null) || 'another lab member';
  const line = (label, text, ...more) => [el('dt', { text: label }), el('dd', {}, el('p', { text }), more)];
  const quiet = (text) => (text ? el('p', { class: 'row-sub', text }) : null);
  const about = aboutInvoice(obligation, latestInvoiceRead(obligation, all));
  const facts = [];
  facts.push(...(observation
    ? line('Source record', `${observation.native_id}${formatAmount(record) ? `, ${formatAmount(record)}` : ''}`,
      quiet(`${obligation.org_id} / ${obligation.source}. Received ${formatTime(observation.received_at)}.`),
      el('a', { id: 'facts-record', class: 'state-link', href: searchHash({ q: invoice, record: observation.ref }), text: 'Open this record' }))
    : line('Source record', "Unknown. The record this case was opened from couldn't be loaded.")));
  if (!action && !about) {
    if (about === null) facts.push(...line('About', CANT_TELL));
    facts.push(...line('Actions', 'None requested.'));
  } else if (!action) {
    facts.push(...line('ERP invoice', 'Not linked. No hold request on this case names an ERP invoice.'),
      ...line('Hold', 'None requested.'));
  } else {
    const request = action.request;
    const target = (action.targets || []).find((entry) => entry.invoice_name === invoice) || null;
    const names = holdNames(action).length ? holdNames(action) : [afterRef(request.target_ref)];
    const revision = target ? target.expected_revision : null;
    const took = tookEffect(action, invoice);
    const asked = action.requested || {};
    const decided = action.decision || {};
    facts.push(...line('ERP invoice', names.join(', '),
      quiet(`Named in the hold request${revision ? `, at the revision saved ${formatTime(revision)}` : ''}.${target && target.approval_ref ? ` Compared with approval ${target.approval_ref}.` : ''}`)));
    facts.push(...line('Hold requested', `${formatTime(asked.at) || 'Time not recorded'}${asked.by ? ` by ${asked.kind === 'agent' ? `agent ${asked.by}` : person(asked.by)}` : ''}`,
      quiet(grantOf(action) ? allowedText(action) : decided.recorded_at ? `${capitalize(plainText(decided.state)) || 'Decided'} ${formatTime(decided.recorded_at)}${decided.principal_id ? ` by ${person(decided.principal_id)}` : ''}.` : null)));
    const by = target && target.after ? target.after.modified_by : null;
    facts.push(...line('Hold carried out', took ? `Yes, ${formatTime(target && target.completed_at) || 'time not recorded'}`
      : resultUnknown(action, invoice) ? "Unknown. The result isn't recorded."
        : action.status === 'awaiting_decision' ? 'No. It is waiting for a decision.'
          : `No. ${capitalize(plainText(action.status))}${action.reason && action.reason !== 'operator_declined' ? ` (${reasonWords(action.reason)})` : ''}.`,
    quiet(took && by ? `ERP account ${by}.` : null)));
    if (took) {
      const { recheck, checks, confirmed, aboutPeer, gone } = holdChecks(obligation, action);
      facts.push(...line('Independent check', confirmed && !checkedInstead(action, invoice) ? `Found the hold in place ${formatTime(recheck.last_confirmed_at)}` : 'None has found the hold in place.'));
      const { conflict } = recheck;
      // The latest check may be a scheduled batch check that the timeline shows.
      const batchRun = isBatch(action) && (scheduledRuns(obligation) || []).find((run) => run.action_id === action.action_id
        && run.outcome && run.outcome === recheck.last_result && run.checked_at && run.checked_at === recheck.last_checked_at);
      if (batchRun) {
        const change = batchRun.outcome === 'conflict' ? namedChange(conflict, aboutPeer) : null;
        facts.push(...line('Latest check', `Scheduled batch check result: ${plainText(batchRun.outcome)}, ${formatTime(batchRun.checked_at)}`, quiet(batchScope(false)), quiet(change)));
      } else facts.push(...line(protection.check && protection.finder === action ? 'Change found' : 'Latest check', !checks.length ? 'None recorded'
        : checkedInstead(action, invoice) && !conflict ? `It read ${checkedInstead(action, invoice)}, not this invoice, ${formatTime(recheck.last_checked_at)}`
        : recheck.last_result === 'held' ? `Hold in place, ${formatTime(recheck.last_checked_at)}`
          : conflict ? `${aboutPeer ? 'Hold in place, but the peer invoice changed' : gone ? 'Hold not in place' : 'The invoice changed, so the hold is no longer confirmed'}, ${formatTime(conflict.observed_at)}`
            : `${recheck.last_result === 'not_held' ? 'Hold not found' : "Couldn't tell"}, ${formatTime(recheck.last_checked_at) || 'time not recorded'}`,
      quiet(explainedBy(obligation, conflict, action.action_id) === 'release' ? 'The release through ARES had already taken it off hold.' : conflict && !aboutPeer ? `${capitalize(plainText(conflict.kind))}${conflict.appeared_at ? `, ${formatTime(conflict.appeared_at)}` : ''}.` : null)));
    }
    if (took && protection.check) facts.push(...line('Newest check', `${capitalize(editedFound(protection.check))}, ${formatTime(protection.check.checked_at)}`, quiet(editedReadWords(protection))));
    if (took && protection.kind === 'lapsed' && protection.foundBy && protection.foundBy !== action.action_id) {
      const { conflict } = protection;
      facts.push(...line("Earlier hold's check", `${holdGone(conflict, invoice) ? 'Hold not in place' : 'The invoice changed, so the hold is no longer confirmed'}, ${formatTime(conflict.observed_at)}`,
        quiet(`It read this same invoice after the newer hold was placed. ${capitalize(plainText(conflict.kind))}, ${formatTime(conflict.appeared_at)}.`)));
    }
    const peer = afterRef(request.peer_ref);
    const impact = action.impact || {};
    facts.push(...line('Peer invoice', peer || 'Not linked. The request names no peer invoice.',
      quiet(!peer ? null : took && conflictIsAboutPeer(obligation, (action.recheck || {}).conflict, action.action_id) ? 'It has changed since the hold.'
        : impact.peer_state === 'unpaid_and_payable' ? `Unpaid and payable when the hold was made, ${formatTime(impact.recorded_at)}.` : "Its state when the hold was made isn't confirmed.")));
  }
  const replies = repliesOf(obligation);
  facts.push(...(!replies ? line('Customer reply', "Unknown. The replies couldn't be read.")
    : !replies.length ? line('Customer reply', 'None recorded')
      : [el('dt', { text: replies.length === 1 ? 'Customer reply' : 'Customer replies' }), el('dd', {}, replies.map((reply) => replyBlock(reply, action, replies, toldBefore(obligation, protection))),
        action && !replies.some((reply) => reply.action_id === action.action_id) ? quiet('No reply is recorded for this hold.') : null)]));
  // A linked payment or a failed read is always said. "Not linked" only means something for an invoice.
  if (about || (obligation.payment || {}).state !== 'unlinked') facts.push(el('dt', { text: 'Payment' }), el('dd', {}, paymentFact(obligation.payment)));
  return el('dl', { class: 'facts joined' }, facts);
}

// What the current protection means for the money, from the last ERP read.
function businessEffect(item, obligation, protection, about) {
  if (!obligation) return "Unknown. Don't assume payment is stopped.";
  const { kind, action } = protection;
  const conflict = protection.conflict || (action && action.recheck ? action.recheck.conflict : null);
  const later = protection.check ? editedRead(protection.finder, item.scope.native_invoice_id) : null;
  const read = later || (conflict && conflict.current_readback);
  const found = later ? 'at the newest check' : 'when that was found';
  if (kind === 'none' && !about) return about === null ? "Unknown. The record that opened this case couldn't be read." : "The source record doesn't assess the impact.";
  if (kind === 'none') return 'No hold from this case is stopping payment.';
  if (kind === 'released') return 'The hold no longer stops payment.';
  if (kind === 'superseded') {
    if (protection.newerNow === 'held') return "This case's hold doesn't decide whether payment is stopped. The newer one does.";
    return protection.newerNow === 'unsure' ? "Unknown. The newer hold isn't confirmed. Don't assume payment is stopped." : "Neither this case's hold nor the newer one is stopping payment.";
  }
  if (kind === 'held') return 'The hold was stopping payment at the last check.';
  if (kind === 'peer') return `This invoice was still on hold at that check. The peer invoice was meant to stay payable${read && read.status ? `, and its status was ${read.status}` : ''}.`;
  if (kind !== 'lapsed') return "Unknown. Don't assume payment is stopped.";
  if (!read) return "Don't assume payment is stopped.";
  if (protection.check && !later) return `Unknown. The newest check ${editedFound(protection.check)}. Don't assume payment is stopped.`;
  if (read.name !== item.scope.native_invoice_id) return `Don't assume payment of ${read.name} is stopped. That check was about ${read.name}, not this invoice.`;
  if (read.is_paid || conflict.kind === 'paid') return "The ERP shows this invoice as paid. A hold can't stop that payment now.";
  const left = outstanding(read);
  if (read.on_hold === false) return `Nothing was holding this invoice ${found}. ${left ? `It had ${left} left to pay, so it could still be paid.` : 'It could still be paid.'}`;
  return `The invoice still showed a hold ${found}, but its details had changed. Don't assume payment is stopped.`;
}

// An ERP read records two currencies: one for the invoice total and one for the
// amount left to pay. They can differ, so neither ever stands in for the other.
const READ_CURRENCY = { outstanding_amount: 'outstanding_currency', grand_total: 'currency' };

// An amount with the currency code recorded for it, or a plain note that none was.
function amountIn(value, currency) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'not recorded';
  const digits = currency ? minorDigits(currency) : 2;
  const number = value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 3) });
  return currency ? `${number} ${currency}` : `${number} (currency not recorded)`;
}

function readAmount(read, key) {
  return amountIn(read[key], read[READ_CURRENCY[key]]);
}

function outstanding(read) {
  return read && read.outstanding_amount > 0 ? readAmount(read, 'outstanding_amount') : '';
}

// What the newest check read, or that it read nothing.
function editedReadWords({ check, finder }) {
  const read = editedRead(finder, check.invoice_name) || null;
  return read ? `Read ${whenAgo(check.observed_at)}: ${readWords(read).toLowerCase()}, last changed ${formatTime(read.modified_at)}${read.modified_by ? ` by ${read.modified_by}` : ''}.`
    : check.readback && check.outcome === 'stale' ? `That read is from ${formatTime(check.observed_at)}. It isn't used for the invoice's current state.` : 'It has no read of this invoice to show.';
}

// The change that ended the hold's proof, beside what the invoice looked like last.
// The newest check never replaces the first finding.
function changeAndCheck(protection) {
  const { conflict, check, finder } = protection;
  const before = conflict.previous_readback;
  const read = conflict.current_readback || {};
  return el('dl', { class: 'facts change-check' },
    el('dt', { text: 'Change found' }), el('dd', {}, el('p', { text: `${formatTime(conflict.observed_at)}: ${readWords(read).toLowerCase()}, changed ${formatTime(conflict.appeared_at)}${read.modified_by ? ` by ${read.modified_by}` : ''}.` }),
      before ? readChanges(before, read).map((text) => el('p', { class: 'row-sub', text })) : null),
    el('dt', { text: 'Newest check' }), el('dd', {}, el('p', { text: `${formatTime(check.checked_at)}: ${editedFound(check)}.` }), el('p', { class: 'row-sub', text: editedReadWords(protection) }),
      el('p', { class: 'row-sub', text: `${recheckTiming(finder, (finder.recheck || {}).next_at)}.` })));
}

function currentStateBlock(item, obligation, all, caseState, { owner = null } = {}) {
  const protection = protectionOf(obligation, all);
  const about = aboutInvoice(obligation, latestInvoiceRead(obligation, all));
  const { record } = (obligation && obligation.observation) || {};
  const amount = record ? formatAmount(record) : '';
  // Without invoice work there is no hold to report on, only that nothing was asked for.
  const quiet = protection.kind === 'none' && !about;
  return el('div', { class: `state-block ${protection.tone}` },
    el('div', { class: 'state-head' },
      el('span', { class: `pill ${protection.tone}`, text: quiet ? 'No action requested' : protection.kind === 'lapsed' ? 'Protection lapsed' : protection.label }),
      protection.at ? el('span', { class: 'state-time', text: `${protection.kind === 'lapsed' ? 'Found' : 'As of'} ${formatTime(protection.at)}` }) : null,
    ),
    el('p', { class: 'state-text', text: quiet ? 'No action is recorded on this case.' : protection.text }),
    protection.changedAt ? el('p', { class: 'row-sub', text: `${protection.kind === 'peer' ? 'The peer' : 'The'} invoice changed ${formatTime(protection.changedAt)}.` }) : null,
    protection.check ? changeAndCheck(protection) : null,
    protection.newer ? el('a', { class: 'state-link', href: `#/cases/${encodeURIComponent(protection.newer.caseId)}`, text: 'Open the case with the newer hold' }) : null,
    el('dl', { class: 'facts' },
      owner ? [el('dt', { text: 'Business effect' }), el('dd', { id: 'business-effect', text: businessEffect(item, obligation, protection, about) })] : null,
      el('dt', { text: 'Next step' }), el('dd', { text: nextStep(item, obligation, protection) }),
      owner ? [el('dt', { text: 'Owner' }), el('dd', { text: item.status === 'open' ? owner : `${owner}. The case is resolved.` })] : null,
      about === false && !amount ? null : [el('dt', { text: record && record.operation === 'invoice.dispute.recorded' ? 'Disputed amount' : 'Recorded amount' }),
        el('dd', { class: amount ? 'mono' : '', text: amount || (record ? 'Not recorded' : 'Unknown') })],
      el('dt', { text: 'Source data' }), sourceFact(item, caseState),
      protection.others.length ? el('dt', { text: protection.action ? 'Requests since this hold' : 'Requests' }) : null,
      protection.others.length ? el('dd', {}, protection.others.map((action) => el('p', { text: attemptText(action) }))) : null,
    ),
  );
}

// ---------- One brief for every page ----------
// Shift, the queue preview, the case and a prepared handoff all read this one
// account, so they can't disagree. Every line comes from a stored field. What
// isn't stored is named as missing, never filled in.

// Every ERP read of this exact invoice that a hold or a check stored.
function erpReads(obligation) {
  const invoice = obligation.native_invoice_id;
  const reads = [];
  const add = (read, at, actionId, anchor, by) => {
    if (read && read.name === invoice && typeof read.on_hold === 'boolean' && Number.isFinite(Date.parse(at))) reads.push({ read, at, actionId, anchor, by, caseId: obligation.case_id });
  };
  for (const action of (obligation.actions || []).filter((entry) => entry.request)) {
    const target = targetOf(action, invoice);
    if (target) {
      add(target.before, (target.before || {}).observed_at, action.action_id, `event-done-${action.action_id}`, 'Read just before a hold request ran');
      add(target.after, target.completed_at || (target.after || {}).observed_at, action.action_id, `event-done-${action.action_id}`, 'Read right after the action ran');
    }
  }
  for (const { actionId, conflict } of foundChanges(obligation)) add(conflict.current_readback, conflict.observed_at, actionId, `event-found-${actionId}-${conflict.appeared_at}`, 'Read by an ARES check');
  for (const action of obligation.actions || []) {
    const read = editedRead(action, invoice);
    if (read) add(read, action.recheck.edited_recheck.observed_at, action.action_id, `event-edited-${action.action_id}`, 'Read by an ARES check');
  }
  const last = obligation.recheck && obligation.recheck.independent;
  if (last) add(last.invoice, last.finished_at, null, null, 'Read by an ARES check');
  return reads;
}

// The newest one across every case on the same invoice in the same organization.
// It is a fact about the invoice, and never evidence of what one action did.
function latestInvoiceRead(obligation, all) {
  if (!obligation) return null;
  const same = [obligation, ...(all || []).filter((entry) => entry.case_id !== obligation.case_id
    && entry.org_id === obligation.org_id && entry.native_invoice_id === obligation.native_invoice_id)];
  return same.flatMap(erpReads).reduce((best, entry) => {
    const [a, b] = [Date.parse(entry.at), best ? Date.parse(best.at) : -Infinity];
    // The same moment can be stored twice. Keep the one a reader can open.
    return a > b || (a - b > -1500 && !best.anchor && entry.anchor && entry.caseId === best.caseId) ? entry : best;
  }, null);
}

function readWords(read) {
  const left = outstanding(read);
  return `${read.is_paid ? 'Paid' : read.on_hold ? 'On hold' : 'Not on hold'}${left ? `, with ${left} left to pay` : ''}`;
}

function agoText(iso) {
  const age = ageText(iso);
  return age === 'Unknown' ? '' : age === 'Now' ? 'less than a minute ago' : `${age} ago`;
}

function whenAgo(iso) {
  const ago = agoText(iso);
  return `${formatTime(iso) || 'at a time not recorded'}${ago ? ` (${ago})` : ''}`;
}

const REQUEST_ASKS = {
  'bill.hold': 'Should this invoice go on hold?', 'bill.batch_hold': "This batch hold can't run. Should it be declined?", 'bill.release': 'Should this hold be released?',
};

const OPENED_BY = {
  'invoice.dispute.recorded': ['A dispute was recorded on this invoice. Is it valid?', 'Dispute recorded'],
  'erp.purchase_invoice.revision_recorded': ['This invoice was changed in the ERP. Was that authorized?', 'Invoice changed in the ERP'],
};

// Whether invoice and ERP facts apply to a case. True when the recorded event is an
// invoice event, or ARES stored a hold request or an ERP read for it. A linked payment
// is shown as its own fact, but it names no invoice. Null means the source record
// couldn't be read, so nobody can tell.
function aboutInvoice(obligation, latest) {
  if (!obligation) return null;
  if (latest || (obligation.actions || []).length) return true;
  const { operation } = (obligation.observation && obligation.observation.record) || {};
  return operation ? operation.split(/[._]/).includes('invoice') : null;
}

const CANT_TELL = "The source record couldn't be read, so ARES can't tell if this case is about an invoice.";

// What the source recorded, for events without a question of their own.
const RECORDED_FACTS = 8;
function recordedWords(obligation) {
  const { record } = (obligation && obligation.observation) || {};
  if (!record || !record.operation || OPENED_BY[record.operation]) return '';
  const facts = Object.entries(record.facts || {}).filter(([key]) => !['amount_minor', 'currency'].includes(key));
  const rest = facts.length - RECORDED_FACTS;
  return [`${record.operation}, ${plainText(record.result) || 'result not recorded'}, by ${record.actor || 'an actor not recorded'}, ${formatTime(record.occurred_at) || 'time not recorded'}.`,
    facts.length ? `${facts.slice(0, RECORDED_FACTS).map(([key, value]) => `${capitalize(plainText(key))}: ${value}`).join('; ')}.` : '',
    rest > 0 ? `${rest} more ${rest === 1 ? 'detail is' : 'details are'} in the source record.` : ''].filter(Boolean).join(' ');
}

// ---------- What people found, and how a case was closed ----------
// Both come from the same answer as the holds and decisions, and stay apart from
// them: a finding is never a decision, and saving one changes no request.

// Findings nobody has corrected. The one that sets the severity comes first, then
// the newest. Null means they couldn't be read, which is never shown as none.
function standingFindings(obligation) {
  if (!obligation || !Array.isArray(obligation.analyst_findings)) return null;
  const rank = (finding) => (finding.finding_id === obligation.finding_id ? 0 : 1);
  return obligation.analyst_findings.slice().sort((a, b) => rank(a) - rank(b) || Date.parse(b.recorded_at) - Date.parse(a.recorded_at));
}

// The stored closure of a resolved case. Null means ARES has no record of how it was
// closed. Undefined means that wasn't read. Neither is worked out from the status.
function closureOf(item, obligation) {
  if (item.status === 'open') return null;
  return obligation ? obligation.closure : undefined;
}

const resolvedAs = (closure) => (closure ? `Resolved as ${dispositionName(closure.disposition).toLowerCase()}` : 'Resolved');

// The question a person has to answer, and a short name for a list row.
function questionOf(item, obligation, protection) {
  if (!obligation) return ["This case's protection and decisions couldn't be loaded.", 'State not loaded'];
  const { kind, conflict, stuck } = protection;
  const { forMe, any } = waitingDecision(obligation);
  if (kind === 'lapsed') {
    const changed = (conflict.current_readback || {}).name;
    if (changed && changed !== item.scope.native_invoice_id) return [`The batch hold no longer covers ${changed}. Was that intended?`, `Hold lost on ${changed}`];
    if (conflict.kind === 'released_by_finance') return ['Finance released the hold. Was that intended?', 'Finance released the hold'];
    if (conflict.kind === 'paid') return ['This invoice was paid after the hold. Was that payment right?', 'Paid after the hold'];
    const { check } = protection;
    if (check) {
      return { not_held: ['This invoice changed after the hold. The newest check found it off hold. Does it need a new hold?', 'Changed, now off hold'],
        still_held: ['This invoice changed after the hold. The newest check found it still on hold. Does the hold still apply?', 'Changed, still on hold'],
        paid: ['This invoice changed after the hold, then was paid. Was that payment right?', 'Changed, then paid'],
      }[check.outcome] || [`This invoice changed after the hold. The newest check ${editedFound(check)}. Does the hold still apply?`, 'Changed, hold not known'];
    }
    if (conflict.kind === 'edited') return ['This invoice changed after the hold. Does the hold still apply?', 'Invoice changed after the hold'];
    return ['The hold no longer matches the invoice. Was that intended?', 'Hold no longer matches'];
  }
  if (forMe) return [REQUEST_ASKS[forMe.request.capability] || `${actionLabel(forMe)} needs a decision.`, `${actionLabel(forMe)} needs you`];
  if (kind === 'peer') return ['The peer invoice changed. Should it still be payable?', 'Peer invoice changed'];
  if (kind === 'unknown') return ['Is the hold in place? The last result is unknown.', 'Hold result unknown'];
  if (stuck) return ["The hold was placed, but a check of it didn't pass. Is it safe to rely on?", 'Hold needs a check'];
  if (any && isBatch(any)) return ["This batch hold can't run. An operator or owner can decline it.", "Batch hold can't run"];
  if (any) return [`${actionLabel(any)} is waiting for another lab member. Who can decide it?`, `${actionLabel(any)} waiting`];
  if (kind === 'superseded') return NEWER_ASKS[protection.newerNow];
  if (kind === 'overdue') return ['The next check of this hold is late. Is it still in place?', 'Hold check is late'];
  if (kind === 'unchecked') return ['No independent check has confirmed this hold. Is it in place?', 'Hold not checked'];
  if (item.status !== 'open') return [questionWhenClosed(item, obligation), resolvedAs(closureOf(item, obligation))];
  if (['none', 'released'].includes(kind) && stoppedHold(obligation)) return ['An approved hold was stopped before it began. Is a hold still needed?', 'Hold stopped before it began'];
  if (kind === 'held') return ['The hold is in place. Is the question behind it settled?', 'Hold in place'];
  if (kind === 'released') return ['The hold was released through ARES. Is anything left to do?', 'Hold released'];
  const [found] = standingFindings(obligation) || [];
  if (found) return [`${found.authored_by_label} found: ${clip(found.subject, 90)} What should happen next?`, `Finding: ${found.subject}`];
  const { operation } = (obligation.observation && obligation.observation.record) || {};
  return OPENED_BY[operation] || [operation ? `${operation} was recorded. Does it need action?` : 'What this case was opened from is not recorded.', operation || 'Opened from a record'];
}

function atStake(item, obligation, latest) {
  if (!obligation) return NOT_LOADED;
  const amount = obligation.observation ? formatAmount(obligation.observation.record) : '';
  const { operation } = (obligation.observation && obligation.observation.record) || {};
  const words = operation === 'invoice.dispute.recorded' ? 'disputed' : 'in the record that opened this case';
  const about = aboutInvoice(obligation, latest);
  if (about === null) return "Unknown. The record that opened this case couldn't be read.";
  if (!about) return `${amount ? `${amount} ${words}. ` : ''}The source record doesn't assess the impact.`;
  const left = latest && !latest.read.is_paid ? outstanding(latest.read) : '';
  return [amount ? `${amount} ${words}.` : 'No amount is recorded in the record that opened this case.',
    latest && latest.read.is_paid ? 'The newest ERP read showed the invoice as paid.' : left ? `${left} was left to pay at the newest ERP read.` : ''].filter(Boolean).join(' ');
}

// What leaving it alone can cost, as far as the last read supports.
function ifYouWait(obligation, protection, latest) {
  const deadline = 'No payment deadline is recorded.';
  if (!obligation) return "Unknown. Don't assume payment is stopped.";
  if (!aboutInvoice(obligation, latest)) return 'Unknown. ARES has no deadline or cost of waiting for this case.';
  if (!latest) return `Unknown. ARES shows no ERP read of this invoice. ${deadline}`;
  if (latest.read.is_paid) return "The invoice was already paid at that read, so a hold can't stop it.";
  if (!latest.read.on_hold) return `If nothing changed since that read, this invoice can be paid at any time. ${deadline}`;
  if (protection.kind === 'held') return 'The hold was stopping payment at the last check. The supplier may be paid late while it stays on.';
  return "The invoice showed a hold at that read. Don't assume payment is still stopped.";
}

function checkedSoFar(item, obligation, protection, latest) {
  if (!obligation) return [];
  const { action, kind } = protection;
  const lines = [];
  if (action) {
    const { recheck, checks, confirmed } = holdChecks(obligation, action);
    const good = confirmed && !checkedInstead(action, item.scope.native_invoice_id) ? `last found the hold in place ${formatTime(recheck.last_confirmed_at)}` : 'none found the hold in place';
    lines.push(!checks.length ? 'ARES: no finished check of this hold.'
      : `ARES: ${checks.length === 1 ? '1 finished check' : `${checks.length} finished checks`} of this hold, ${good}${kind === 'lapsed' ? `, then found the change ${formatTime(protection.at)}` : ''}.${protection.check ? ` ${editedSaid(protection.check)}` : ''}`);
  }
  const found = (Array.isArray(obligation.defender_findings) ? obligation.defender_findings : [])[0];
  const said = found && Array.isArray(found.outputs) ? found.outputs[0] : null;
  if (said && (said.observed_behavior || said.why)) {
    const early = kind === 'lapsed' && Date.parse(found.recorded_at) < Date.parse(protection.at);
    lines.push(`Zoltra, ${formatTime(found.recorded_at) || 'time not recorded'}: ${said.observed_behavior || said.why}${/[.!?]$/.test(said.observed_behavior || said.why) ? '' : '.'}${early ? ' That was before this change was found.' : ''}`);
  } else lines.push(`Zoltra: no statement about this ${aboutInvoice(obligation, latest) ? 'invoice' : 'case'} in the latest results.`);
  const { said: told } = customerTold(repliesOf(obligation) || []);
  if (told) lines.push(`Customer: ${told}${(toldBefore(obligation, protection) || { said: '' }).said}`);
  return lines;
}

// An ERP read and a hold check are separate facts. ARES sends the page only the
// newest check's read, so a check can be newer than the newest read shown here.
function holdDoubt(obligation, { kind, action }, latest) {
  if (!action || !['held', 'overdue', 'unknown'].includes(kind) || checkedInstead(action, obligation.native_invoice_id)) return [];
  const { recheck, checks, confirmed } = holdChecks(obligation, action);
  const after = (at) => Date.parse(at) > Date.parse(latest.at);
  const { invoice } = (obligation.recheck && obligation.recheck.independent) || {};
  const good = confirmed && after(recheck.last_confirmed_at) ? `found it in place ${formatTime(recheck.last_confirmed_at)}.` : '';
  if (checks.length && recheck.last_result === 'unknown') return [`Whether the hold is in place. ${good ? `A check ${good} ` : ''}The last check, ${formatTime(recheck.last_checked_at)}, couldn't confirm it.`];
  // The newest check is not a later one when the read came from it.
  return recheck.last_result === 'held' && good && latest.read !== invoice ? [`Whether the hold is still in place. The last check ${good}`] : [];
}

function stillUnknown(obligation, protection, latest, all) {
  if (!obligation) return ['Everything about holds, checks and decisions on this case. Refresh to try again.'];
  const { kind, conflict } = protection;
  const about = aboutInvoice(obligation, latest);
  const open = [];
  if (about === null) open.push("What this case is about. ARES can't tell if it concerns an invoice.");
  // Once a person has recorded a finding, their own doubt is shown in its place.
  if (about === false && !(standingFindings(obligation) || []).length) open.push('Whether this was expected, and what it affected. ARES has no check of that.');
  if (kind === 'lapsed') {
    const by = (conflict.current_readback || {}).modified_by;
    open.push(`Why the invoice changed. The ERP names ${by || 'no one'} and gives no reason.`);
    const { check } = protection;
    if (check && check.outcome === 'not_held') open.push("Who took the invoice off hold. The check doesn't show that.");
    else if (check && !['still_held', 'paid'].includes(check.outcome)) open.push(`Whether the invoice is on hold. ${editedSaid(check)}`);
  }
  const unread = (all || []).filter((entry) => entry.unread && entry.org_id === obligation.org_id && entry.native_invoice_id === obligation.native_invoice_id);
  if (unread.length) open.push(`${about ? 'Whether another case holds or checked this invoice since' : 'What other cases with this ID show'}. Case ${unread.map((entry) => entry.case_id.slice(0, 8)).join(', ')} couldn't be read.`);
  const where = unread.length ? 'in the cases that could be read' : 'of this invoice';
  if (latest) open.push(`The invoice's ERP details after ${formatTime(latest.at)}. ARES shows no newer ERP read ${where}.`, ...holdDoubt(obligation, protection, latest));
  else if (about) open.push(`The invoice's state in the ERP. ARES shows no ERP read ${where}.`);
  const replies = repliesOf(obligation);
  const told = customerTold(replies || []);
  if (!replies) open.push("What the customer was told. The replies couldn't be read.");
  else if (told.said && told.open.length) open.push(`What else the customer was told. Other replies: ${replySummary(told.open)}.`);
  else if (replies.length && replies.every((reply) => replyState(reply).label === 'Not sent')) open.push(`Whether anyone else updated the customer. ${replies.length === 1 ? "ARES's reply wasn't" : "ARES's replies weren't"} sent.`);
  else if (told.open.length) open.push(`What the customer was told. Replies: ${replySummary(replies)}.`);
  if (!about) return open;
  const payment = obligation.payment || {};
  if (payment.state === 'unlinked') open.push('Whether a payment is in progress. None is linked to this case.');
  else if (payment.state !== 'linked') open.push("Payments. Those records couldn't be read.");
  return open;
}

const FINDINGS_SHOWN = 2;
const questionWhenClosed = (item, obligation) => { const closure = closureOf(item, obligation); return closure ? `${resolvedAs(closure)}.` : 'This case is resolved.'; };

function briefOf(item, obligation, all) {
  const protection = protectionOf(obligation, all);
  const latest = latestInvoiceRead(obligation, all);
  const about = aboutInvoice(obligation, latest);
  const [question, short] = questionOf(item, obligation, protection);
  const { forMe } = waitingDecision(obligation);
  const { conflict, foundBy } = protection;
  const [newest] = (obligation && Array.isArray(obligation.defender_findings) ? obligation.defender_findings : []);
  const said = newest && Array.isArray(newest.outputs) ? newest.outputs[0] : null;
  const findings = standingFindings(obligation);
  const closed = item.status !== 'open';
  // Nothing about a hold or a decision is left to answer on this closed case.
  const settled = Boolean(closed && obligation && question === questionWhenClosed(item, obligation));
  const event = protection.kind === 'lapsed' && foundBy ? `event-found-${foundBy}-${conflict.appeared_at}` : null;
  const next = protection.kind !== 'lapsed' && forMe ? { text: 'Review decision', tab: 'actions', at: `decide-${forMe.action_id}` }
    : event ? { text: 'See what changed', tab: 'timeline', at: event }
      : protection.action ? { text: 'See the hold history', tab: 'timeline', at: `event-done-${protection.action.action_id}` }
        : findings && findings.length ? { text: 'Read the finding', tab: 'timeline', at: `event-finding-${findings[0].finding_id}` }
          : { text: 'Review the evidence', tab: 'evidence', at: null };
  return { item, obligation, protection, latest, question, short, next, findings, closed, settled, closure: closureOf(item, obligation), recorded: recordedWords(obligation),
    doubts: (findings || []).slice(0, FINDINGS_SHOWN).map((finding) => `${finding.authored_by_label}, not sure about: ${finding.uncertainty}`),
    never: about ? 'ARES shows no ERP read of this invoice.' : 'No check of this case is recorded.',
    tone: protection.tone || (forMe ? 'warn' : ''), label: protection.kind === 'lapsed' ? 'Protection lapsed' : forMe ? 'Decision needed' : settled ? 'Resolved' : about || !obligation ? protection.label : about === null ? 'Source not read' : 'Recorded event',
    stake: atStake(item, obligation, latest), wait: ifYouWait(obligation, protection, latest),
    checked: checkedSoFar(item, obligation, protection, latest), unknown: stillUnknown(obligation, protection, latest, all),
    amounts: said ? amountNote(`${said.observed_behavior || ''} ${said.why || ''}`, obligation.observation && obligation.observation.record) : null,
    recommend: `${nextStep(item, obligation, protection)}${protection.kind !== 'lapsed' && forMe && !isBatch(forMe) ? ' Compare the request with the evidence, then approve it or decline it with a reason.' : ''}` };
}

function caseHash(caseId, { tab, at } = {}) {
  const query = new URLSearchParams();
  if (tab && tab !== 'summary') query.set('tab', tab);
  if (at) query.set('at', at);
  const text = query.toString();
  return `#/cases/${encodeURIComponent(caseId)}${text ? `?${text}` : ''}`;
}

function caseTitle(item) {
  return `${item.scope.native_invoice_id} · ${item.scope.org_id} · case ${item.case_id.slice(0, 8)}`;
}

// How a resolved case was closed, first on the page.
function closureFacts({ closed, closure, obligation, settled }) {
  if (!closed) return null;
  const line = (name, ...value) => [el('dt', { text: name }), el('dd', {}, value)];
  if (!obligation || closure === undefined) return line('Resolution', NOT_LOADED);
  if (!closure) return line('Resolution', 'ARES has no record of how it was closed, why or by whom.');
  return [settled ? null : line('Resolved as', dispositionName(closure.disposition)),
    line('Reason', el('p', { class: 'clamp', title: closure.reason, text: closure.reason })),
    line('Resolved by', `${closure.actor_label}, ${formatTime(closure.recorded_at)}`)];
}

// What people found, in their words, with who and when. Any decision that is waiting
// keeps the question above and the first button below.
function findingFacts({ item, obligation, findings }, spot) {
  if (!obligation || (findings && !findings.length)) return null;
  const name = findings && findings.length > 1 ? 'Findings' : 'Finding';
  if (!findings) return [el('dt', { text: name }), el('dd', { text: "Unknown. Findings by people couldn't be read." })];
  const rest = findings.length - FINDINGS_SHOWN;
  return [el('dt', { text: name }), el('dd', { id: `${spot}-findings` }, findings.slice(0, FINDINGS_SHOWN).map((finding) => el('div', { class: 'finding-line' },
    el('p', { class: 'clamp', title: finding.subject }, el('a', { id: `${spot}-finding-${finding.finding_id}`, class: 'link', href: caseHash(item.case_id, { tab: 'timeline', at: `event-finding-${finding.finding_id}` }), text: finding.subject })),
    el('p', { class: 'row-sub', text: `${capitalize(plainText(finding.severity))} severity. ${finding.authored_by_label}, ${formatTime(finding.recorded_at)}` }))),
  rest > 0 ? el('p', { class: 'row-sub', text: `${rest} more ${rest === 1 ? 'finding is' : 'findings are'} in the case timeline.` }) : null)];
}

// The decision, in the same words wherever it is shown.
function decisionBlock(brief, { spot, heading = 'h2', actions = [], line = null }) {
  const { item, latest, protection, settled } = brief;
  const unknown = [...brief.doubts.map((text) => el('p', { class: 'clamp', title: text, text })), ...brief.unknown.map((text) => el('p', { text }))];
  const elsewhere = latest && latest.caseId !== item.case_id;
  return el('section', { class: `decide ${brief.tone}`, 'aria-label': 'The decision', dataset: { case: item.case_id } },
    el('p', { class: 'decide-top' },
      el('span', { class: `decide-label ${brief.tone}`, text: brief.label }),
      severityNode(item, spot),
      typeMark(isSimulated(brief.obligation)),
      line,
      protection.changedAt ? el('span', { class: 'decide-age', title: formatTime(protection.changedAt), text: `Changed ${agoText(protection.changedAt)}` }) : null),
    el(heading, { id: `${spot}-question`, class: 'decide-question', text: brief.question }),
    el('dl', { class: 'facts decide-facts' },
      closureFacts(brief),
      findingFacts(brief, spot),
      brief.recorded ? [el('dt', { text: 'What was recorded' }), el('dd', {}, el('p', { class: 'clamp', title: brief.recorded, text: brief.recorded }))] : null,
      el('dt', { text: 'At stake' }), el('dd', { text: brief.stake }),
      // On a closed case with no ERP read, both would only say that nothing is known.
      settled && !latest ? null : [el('dt', { text: 'If you wait' }), el('dd', { text: brief.wait }),
      el('dt', { text: 'Last checked' }), el('dd', {}, latest
        ? [`${readWords(latest.read)}. ${latest.by}, ${whenAgo(latest.at)}. `, latest.anchor ? el('a', { id: `${spot}-check`, class: 'state-link', href: caseHash(latest.caseId, { tab: 'timeline', at: latest.anchor }), text: elsewhere ? `See it on case ${latest.caseId.slice(0, 8)}` : 'See this check' }) : elsewhere ? `From case ${latest.caseId.slice(0, 8)}.` : '']
        : brief.obligation ? `Never. ${brief.never}` : NOT_LOADED)],
      el('dt', { text: 'Already checked' }), el('dd', {}, brief.checked.length ? [...brief.checked.map((text) => el('p', { class: 'clamp', title: text, text })), brief.amounts] : NOT_LOADED),
      unknown.length ? [el('dt', { text: 'Not known' }), el('dd', {}, unknown)] : null),
    settled ? null : el('p', { class: 'decide-next' }, el('strong', { text: 'Recommended' }), ` ${brief.recommend}`),
    actions.some(Boolean) ? el('div', { class: 'decide-actions' }, actions) : null);
}

// ---------- Severity ----------
// The server sends the highest severity on a finding a person recorded that
// nobody has corrected, with that finding's ID. Null means nobody has assessed
// the case. A value that never arrived is a failed read, which is not the same.
function severityOf(item) {
  const value = item ? item.assessed_severity : undefined;
  if (value === null) return { value: 'none', word: 'Unassessed', title: 'No person has recorded a finding with a severity on this case', finding: null };
  if (!SEVERITIES.includes(value)) return { value: 'failed', word: 'Not read', title: "This case's severity couldn't be read. Refresh to try again.", finding: null };
  return { value, word: capitalize(value), title: 'The highest severity on a finding a person recorded on this case', finding: item.finding_id || null };
}

const severityFields = (from) => ({ assessed_severity: from ? from.assessed_severity : undefined, finding_id: from ? from.finding_id : undefined });

// With a spot, the word links to the finding behind it.
function severityNode(item, spot = null) {
  const { value, word, title, finding } = severityOf(item);
  return spot && finding ? el('a', { id: `${spot}-severity`, class: `sev sev-${value}`, title: `${title}. Open it.`, href: caseHash(item.case_id, { tab: 'timeline', at: `event-finding-${finding}` }), text: word })
    : el('span', { class: `sev sev-${value}`, title, text: word });
}

// ---------- Contact, sources and pauses ----------
// "Connected" is what the last contact found. It is always shown with its age,
// and a quiet source is not a failed one. The server's summary has no time when any
// request is still waiting for its first contact, so no time doesn't mean no contact.
function contactOf(status) {
  if (!status || typeof status !== 'object' || !status.checked_at) return { text: 'Zoltra contact unknown', tone: 'warn' };
  const ago = agoText(status.checked_at);
  if (status.connection !== 'connected') return { text: `Zoltra ${plainText(status.connection) || 'contact unknown'} when tried ${ago}`, tone: 'warn' };
  return { text: `Zoltra last reached ${ago}`, tone: '' };
}

// The case's own answer keeps the last contact on any request. The lab summary
// can have no time at that moment, so the case says why the two differ.
function caseContact(caseState, summary) {
  const { text } = contactOf(caseState ? { connection: caseState.defender_connection, checked_at: caseState.defender_checked_at } : summary);
  return `${text}.${caseState && caseState.defender_checked_at && summary && !summary.checked_at ? ' That is the last contact on any request. Other pages show it as unknown while the lab summary has no contact time.' : ''}`;
}

function zoltraStatus() {
  const { data } = state.arrivals;
  return data && data.defender ? data.defender.status : null;
}

// Pauses and source reads, then Zoltra's open work. A read that gets no answer is
// given up and shown as unknown, so an old answer never stays up as a current one.
async function readStatus() {
  if (!state.me) return;
  const { status } = state;
  if (status.run) {
    if (performance.now() - status.run.at < ARRIVALS_EVERY_MS / 2) return;
    status.run.control.abort();
    Object.assign(status, { at: Date.now(), pauses: null, sources: null });
    state.active.data = null;
    state.active.used = state.active.asks;
    paintStatus();
  }
  const run = { control: new AbortController(), at: performance.now() };
  status.run = run;
  const read = (path) => api(path, { quiet: true, signal: run.control.signal }).catch(() => ({ ok: false }));
  const work = readActive(run.control.signal).then(() => { if (state.me && status.run === run) paintStatus(); });
  const [pauses, search] = await Promise.all([read('/api/v1/pauses'), read('/api/v1/search?last=1')]);
  if (status.run !== run) return;
  Object.assign(status, { at: Date.now(), pauses: pauses.ok ? pauses.data : null, sources: search.ok && search.data ? search.data.source_freshness || null : null });
  if (state.me) paintStatus();
  await work;
  if (status.run === run) status.run = null;
}

// ---------- Zoltra's open work ----------
// One read for the whole lab: reviews and questions that aren't finished. It holds
// shared work only, so an answer with anything else in it, such as a private chat,
// is refused whole. Null means it couldn't be read, which is never "nothing open".
const TURN_STATES = ['pending', 'accepted', 'running', 'cancelling', 'failed'];

function activeOf(result) {
  const data = result && result.ok ? result.data : null;
  if (!data || !Array.isArray(data.turns) || !Array.isArray(data.inquiries)) return null;
  const ids = (list) => Array.isArray(list) && list.every((id) => typeof id === 'string');
  const fine = data.turns.every((turn) => turn && turn.kind === 'observe' && typeof turn.turn_id === 'string' && TURN_STATES.includes(turn.state) && ids(turn.case_ids) && ids(turn.evidence_refs))
    && data.inquiries.every((inquiry) => inquiry && typeof inquiry.inquiry_id === 'string' && typeof inquiry.case_id === 'string' && ids(inquiry.evidence_refs)
      && Number.isInteger(inquiry.questions_pending) && Number.isInteger(inquiry.questions_total));
  return fine ? { turns: data.turns, inquiries: data.inquiries } : null;
}

async function readActive(signal) {
  const { active } = state;
  const ask = ++active.asks;
  const result = await api('/api/v1/defender/active', { quiet: true, signal }).catch(() => null);
  // An answer asked for before the one already used is out of date.
  if (ask > active.used) Object.assign(active, { used: ask, data: activeOf(result) });
  return active.data;
}

// Splits open work into the listed cases it is linked to and the rest. The links are
// the server's exact ones. A review of several cases is shown on each, and one with
// no case is never matched to one by its invoice.
function handlingOf(active, listed) {
  const cases = new Map();
  const rest = [];
  const add = (key, entry, linked) => {
    const on = linked.filter((id) => listed.has(id));
    if (!on.length) rest.push({ key, entry, linked });
    for (const id of on) {
      if (!cases.has(id)) cases.set(id, { turns: [], inquiries: [] });
      cases.get(id)[key].push(entry);
    }
  };
  for (const turn of active.turns) add('turns', turn, turn.case_ids);
  for (const inquiry of active.inquiries) add('inquiries', inquiry, [inquiry.case_id]);
  const failed = [...cases.values()].filter(({ turns, inquiries }) => !inquiries.length && turns.every((turn) => turn.state === 'failed')).length;
  return { cases, rest, failed, open: cases.size - failed };
}

const liveOpen = (obligations) => obligations.filter((entry) => entry.case_status === 'open' && !isSimulated(entry));
const handlingIn = (active, obligations) => handlingOf(active, new Set(liveOpen(obligations).map((entry) => entry.case_id)));
const handlingWords = ({ open, failed }) => [open || !failed ? `${open} unfinished` : '', failed ? `${failed} failed` : ''].filter(Boolean).join(', ');

// Being asked is not the same as working on it, and no contact is not a failure.
function turnWork(turn) {
  const lost = turn.connection === 'disconnected' || (turn.state !== 'pending' && turn.connection !== 'connected');
  const [rank, label, tone, text] = turn.state === 'failed' ? [5, 'Review failed', 'warn', `Zoltra's review failed${turn.error_code ? ` (${plainText(turn.error_code)})` : ''}. It isn't running.`]
    : lost ? [0, 'No contact', 'warn', "Zoltra was asked to review this, but ARES can't reach her."]
      : turn.state === 'cancelling' || turn.cancel_requested ? [2, 'Stopping', '', 'This review is being stopped.']
        : turn.state === 'running' ? [1, 'Reviewing', '', 'Zoltra was reviewing this evidence at the last contact.']
          : turn.state === 'accepted' ? [3, 'Accepted', '', "Zoltra accepted this review. ARES hasn't seen it start."]
            : turn.checked_at ? [4, 'Unknown', 'warn', "Zoltra was asked to review this. ARES doesn't know if she started."]
              : [4, 'Not started', '', "Zoltra was asked to review this and hasn't been sent it yet."];
  const several = turn.case_ids.length > 1 ? ` This review covers ${turn.case_ids.length} cases.` : '';
  return { rank, label, tone, text: `${text}${several}`, when: `Asked ${formatTime(turn.started_at) || 'at an unknown time'}. ${turn.checked_at ? `${turn.connection === 'connected' ? 'Last contact' : 'Last tried'} ${whenAgo(turn.checked_at)}.` : 'No contact about this request yet.'}` };
}

// A rejected answer is a result, but it isn't an answer.
function inquiryWork({ questions_pending: left, questions_total: total, error_code: code, started_at: at }) {
  const refused = code ? ` The latest rejected answer: ${plainText(code)}.` : '';
  return { rank: 6, label: left ? 'Question open' : 'No conclusion', tone: '', when: `Asked ${formatTime(at) || 'at an unknown time'}.`,
    text: `${left ? `${left} of ${total} ${total === 1 ? 'question' : 'questions'} ${left === 1 ? 'has' : 'have'} no result yet.` : `${total === 1 ? 'The question has' : `All ${total} questions have`} a recorded result, but no conclusion is written.`}${refused}` };
}

// Every open piece of work on one case, with the one to read first at the front.
function workParts({ turns, inquiries }) {
  return [...turns.map((turn) => ({ ...turnWork(turn), id: turn.turn_id, refs: turn.evidence_refs, checked: turn.checked_at ? `${turn.connection === 'connected' ? 'Contact' : 'Tried'}: ${ageText(turn.checked_at)}` : '' })),
    ...inquiries.map((inquiry) => ({ ...inquiryWork(inquiry), id: inquiry.inquiry_id, refs: inquiry.evidence_refs, checked: '' }))].sort((a, b) => a.rank - b.rank);
}

// What a queue row says about a case's open work.
function workNote(work) {
  const [first, ...more] = workParts(work);
  return { label: first.label, tone: first.tone, under: more.length ? `and ${more.length} more` : first.checked, detail: `${first.text} ${first.when}` };
}

function workNodes(work, spot, evidenceRefs) {
  return workParts(work).map((part) => el('div', { class: 'side-item' },
    el('p', { class: `row-title ${part.tone ? 'warn-text' : ''}`, text: part.label }),
    el('p', { text: part.text }), el('p', { class: 'row-sub', text: part.when }),
    citeLine(part.refs, `${spot}-${part.id}`, evidenceRefs)));
}

// The same account on the case and in the queue preview. It is filled in again
// after each background read.
function zoltraNow(item, spot) {
  const node = el('section', { id: `${spot}-zoltra`, class: `zoltra-now ${spot === 'preview' ? 'p-part' : 'section'}` });
  const draw = () => {
    const { data } = state.active;
    const work = data ? handlingOf(data, new Set([item.case_id])).cases.get(item.case_id) : null;
    const line = (text, tone = '') => el('p', { class: `side-item ${tone}`, text });
    const body = data === undefined ? line('Checking for open work.') : !data ? line("Zoltra's open work couldn't be read. There may be some.", 'warn-text')
      : work ? workNodes(work, spot, item.evidence_refs || []) : line('No review or question is open on this case.');
    const title = el(spot === 'preview' ? 'h3' : 'h2', { text: 'What Zoltra is doing' });
    return el('div', {}, spot === 'preview' ? title : el('div', { class: 'section-head' }, title), body);
  };
  node.append(...draw().childNodes);
  node.repaint = () => {
    const fresh = draw();
    if (fresh.innerHTML === node.innerHTML) return;
    const focus = node.contains(document.activeElement) ? document.activeElement.id : null;
    const pane = node.closest('.q-preview');
    if (pane) node.replaceChildren(...fresh.childNodes); else holdPlace(() => { node.replaceChildren(...fresh.childNodes); });
    if (focus && document.getElementById(focus)) document.getElementById(focus).focus({ preventScroll: true });
  };
  return node;
}

// Swaps one part of a page for its newer self without moving the reader, closing
// what they opened or taking their focus.
function swapPart(id, fresh) {
  const node = document.getElementById(id);
  if (!node || !fresh || node.outerHTML === fresh.outerHTML) return;
  const focus = node.contains(document.activeElement) ? document.activeElement.id : null;
  const open = [...node.querySelectorAll('details[open][id]')].map((each) => each.id);
  for (const each of fresh.querySelectorAll('details[id]')) each.open = open.includes(each.id);
  if (node.outerHTML === fresh.outerHTML) return;
  holdPlace(() => { node.replaceWith(fresh); });
  if (focus && document.getElementById(focus)) document.getElementById(focus).focus({ preventScroll: true });
}

function sourcesWords(sources) {
  if (!sources || !Array.isArray(sources.sources)) return { text: 'Source reads unknown', tone: 'warn' };
  const collected = sources.sources.filter((entry) => entry.state !== 'unavailable');
  const failing = collected.filter((entry) => entry.last_error).length;
  const fresh = collected.filter((entry) => entry.state === 'fresh' && !entry.last_error).length;
  if (!collected.length) return { text: 'No collected sources', tone: '' };
  return { text: failing ? `${failing} ${failing === 1 ? 'source' : 'sources'} failing, ${fresh} of ${collected.length} current` : `${fresh} of ${collected.length} sources current`, tone: fresh < collected.length ? 'warn' : '' };
}

function paintStatus() {
  const facts = document.getElementById('strip-facts');
  if (!facts || !state.me) return;
  const { data } = state.arrivals;
  const obligations = data && Array.isArray(data.obligations) ? withUnread(data.obligations, data.cases) : null;
  const link = (id, href, text, tone) => el('a', { id, class: tone || '', href, text });
  const nodes = [];
  if (obligations) {
    const needing = casesNeedingYou(obligations);
    const lapsed = needing.filter(({ need }) => need.rank === 0).length;
    const free = obligations.filter((entry) => entry.case_status === 'open' && entry.owner === 'admin' && !isSimulated(entry)).length;
    const late = obligations.filter((entry) => protectionOf(entry, obligations).kind === 'overdue').length;
    nodes.push(link('strip-needs', '#/queue?view=needs', needsWords(needing.length, unreadIn(obligations), obligations), state.arrivals.failed ? 'warn' : needing.length ? 'danger' : unreadIn(obligations) ? 'warn' : ''));
    if (lapsed) nodes.push(el('span', { text: `${lapsed} lapsed` }));
    nodes.push(link('strip-unassigned', '#/queue?view=unassigned', `${free} unassigned`));
    if (late) nodes.push(link('strip-late', '#/actions', `${late} ${late === 1 ? 'check' : 'checks'} late`, 'warn'));
  } else nodes.push(el('span', { text: 'Counts not loaded' }));
  const contact = contactOf(zoltraStatus());
  const sources = sourcesWords(state.status.sources);
  const { data: active } = state.active;
  if (active === null) nodes.push(link('strip-active', '#/queue?view=zoltra', "Zoltra's work unknown", 'warn'));
  else if (active && obligations) {
    const handling = handlingIn(active, obligations);
    nodes.push(link('strip-active', '#/queue?view=zoltra', `Zoltra: ${handlingWords(handling)}`, handling.failed ? 'warn' : ''));
  }
  // Zoltra's contact goes last because the menu shows it too. It is what a narrow strip cuts.
  if (state.status.at) nodes.push(el('span', { class: `strip-sources ${sources.tone}`, text: sources.text }));
  nodes.push(el('span', { class: `strip-contact ${contact.tone}`, text: contact.text, title: contact.text }));
  if (facts.textContent !== nodes.map((node) => node.textContent).join('')) facts.replaceChildren(...nodes);
  const rail = document.getElementById('rail-contact');
  rail.textContent = contact.text;
  rail.className = `rail-contact ${contact.tone}`;
  const paused = Boolean(state.status.pauses && state.status.pauses.global);
  const button = document.getElementById('pause-toggle');
  button.textContent = paused ? 'Paused' : 'Pause';
  button.classList.toggle('paused', paused);
  for (const node of document.querySelectorAll('.source-fact')) node.repaint();
  for (const node of document.querySelectorAll('.zoltra-now')) node.repaint();
  swapPart('shift-sources', sourcesSection(obligations));
  if (obligations) {
    swapPart('work-zoltra', handlingLine(obligations));
    swapPart('shift-active', shiftActive(obligations));
  }
  repaintHandling();
}

function paintClock() {
  const node = document.getElementById('clock');
  if (node && state.me) node.textContent = `${new Date(serverNow()).toISOString().slice(11, 16)} UTC`;
}

// Opens over the page, so what someone was typing stays where it is.
function drawPausePanel() {
  const panel = document.getElementById('pause-panel');
  if (panel.hidden) { panel.replaceChildren(); return; }
  panel.replaceChildren(state.status.pauses ? shiftPauseSection(state.status.pauses)
    : section('Automation', 'Unknown', el('p', { class: 'empty', text: "Pauses couldn't be read. Refresh to try again." })));
}

function togglePause(open, back = true) {
  const panel = document.getElementById('pause-panel');
  const button = document.getElementById('pause-toggle');
  panel.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  drawPausePanel();
  if (open) { const first = panel.querySelector('input, button'); if (first) first.focus(); } else if (back) button.focus();
}

// ---------- What a grant allows now ----------
// The server decides this on its own clock. "Eligible" only means the time window,
// the lab pause and the grant's own scope pass. The invoice, its approval record
// and the amount are still checked when an action runs, and can refuse it.
const GRANT_STATES = {
  eligible: ['Eligible', 'ok'], paused: ['Paused', 'warn'], revoked: ['Revoked', ''], expired: ['Expired', 'warn'],
  not_yet_valid: ['Not started', ''], scope_restricted: ['No target left', 'warn'], invalid: ['Unknown', 'warn'],
};
// How long past its end an open page may wait for the server's own answer.
const GRANT_ANSWER_MS = 3000;

// The newest answer from the server, or what is known when it can't be reached.
function grantState(grant, read = {}, now = serverNow()) {
  const [label, tone] = GRANT_STATES[grant.effective_state] || ['Unknown', 'warn'];
  const until = Date.parse(grant.valid_until);
  const ended = Number.isFinite(until) && Date.parse(read.checked_at) >= until;
  const asOf = formatTime(read.checked_at) || 'an unknown time';
  const say = (note, live = false) => ({ label, tone, live, ended, note });
  if (grant.effective_state === 'eligible') {
    if (read.failed || now >= Date.parse(grant.effective_until) + GRANT_ANSWER_MS) return { label: 'Not confirmed', tone: 'warn', live: false, ended: now >= until, note: `It was eligible at ${asOf}, and ARES couldn't check it again. Don't rely on it.` };
    return say(`Ends ${formatTime(grant.effective_until)}. ARES still checks each action before it runs.`, true);
  }
  if (grant.effective_state === 'paused') return say(`All automated work is paused, so this grant starts nothing now.${ended ? ` Its time also ran out ${formatTime(grant.valid_until)}, so lifting the pause won't bring it back.` : ''}`);
  if (grant.effective_state === 'expired') return say(`Ended ${whenAgo(grant.valid_until)}. It can't start new actions.`);
  if (grant.effective_state === 'not_yet_valid') return say(`Starts ${formatTime(grant.valid_from)}.`);
  if (grant.effective_state === 'scope_restricted') return say('A saved precedent or its own scope leaves it with no invoice it may act on.');
  if (grant.effective_state === 'revoked') return say('');
  return say("The server couldn't confirm what it allows, so don't rely on it.");
}

// Precedents are guidance with dates. No action reads them as permission.
function precedentState(precedent, now = serverNow()) {
  if (precedent.status === 'revoked' || precedent.revoked) return { label: 'Revoked', tone: '' };
  if (now >= Date.parse(precedent.valid_until)) return { label: 'Expired', tone: 'warn' };
  if (now < Date.parse(precedent.valid_from)) return { label: 'Not started', tone: '' };
  return { label: 'Current', tone: 'ok' };
}

// The exact target a hold on this case's invoice would name.
const targetRef = (item) => `${item.scope.org_id}:ap:${item.scope.native_invoice_id}`;

const authorityOf = (result) => (result.ok && result.data && Array.isArray(result.data.grants)
  ? { grants: result.data.grants, pauses: result.data.pauses || null, checked_at: result.data.checked_at || null } : null);

function parseHash(hash = window.location.hash) {
  const raw = hash.replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts[0] === 'queue') {
    const query = new URLSearchParams(queryPart);
    const view = query.get('view');
    return { name: 'queue', view: view === SIMULATED_VIEW || QUEUE_VIEWS.some(([id]) => id === view) ? view : 'open', selected: query.get('case') || null };
  }
  if (parts[0] === 'cases' && parts[1] && parts[2] === 'conversation') {
    return { name: 'conversation', id: decodeURIComponent(parts[1]) };
  }
  if (parts[0] === 'cases' && parts[1]) {
    const query = new URLSearchParams(queryPart);
    const tab = query.get('tab');
    return { name: 'case', id: decodeURIComponent(parts.slice(1).join('/')), tab: CASE_TABS.some(([id]) => id === tab) ? tab : 'summary', at: query.get('at') || null };
  }
  if (parts[0] === 'actions') return { name: 'actions' };
  if (parts[0] === 'search') {
    const query = new URLSearchParams(queryPart);
    const view = query.get('view');
    const when = (key) => { const at = Date.parse(query.get(key) || ''); return at >= 0 && at < Date.UTC(10000, 0) ? new Date(at).toISOString() : ''; };
    const filters = (key) => [...new Set(query.getAll(key).filter((text) => /^[\w.-]+:/.test(text)))];
    return { name: 'search', org: query.get('org') || '', source: query.get('source') || '', item: query.get('item') || '', only: filters('only'), not: filters('not'),
      last: ['1', '24', '168'].includes(query.get('last')) ? query.get('last') : '', from: when('from'), to: when('to'), by: query.get('by') === 'occurred' ? 'occurred' : 'received', q: (query.get('q') || '').trim(), view: HUNT_VIEWS.some(([id]) => id === view) ? view : 'records', record: query.get('record') || null };
  }
  if (parts[0] === 'coverage') return { name: 'coverage', sequence: new URLSearchParams(queryPart).get('sequence') || null };
  if (parts[0] === 'authority') return { name: 'authority' };
  if (parts[0] === 'handoffs') return { name: 'handoffs', caseId: new URLSearchParams(queryPart).get('case') || null, read: new URLSearchParams(queryPart).get('read') || null };
  if (parts[0] === 'members') return { name: 'members' };
  if (parts[0] === 'profile') return { name: 'profile' };
  return { name: 'shift' };
}

function renderSignedOut() {
  setNotice(null);
  document.getElementById('app').hidden = true;
  const mount = document.getElementById('signed-out');
  mount.hidden = false;
  mount.replaceChildren(
    el('p', { class: 'eyebrow', text: 'ARES console' }),
    el('h1', { text: 'Sign in to your shift' }),
    el('p', {
      text: 'Use your Zoltra account. New accounts join the Copperline lab as operators.',
    }),
    el('div', { class: 'actions' },
      el('a', { class: 'button', href: '/auth/start?return_to=%2Fshift', text: 'Sign in with Zoltra' }),
      el('a', { class: 'ghost', href: '/explore', text: 'View demo case' }),
    ),
  );
}

function renderShell() {
  document.getElementById('signed-out').hidden = true;
  document.getElementById('app').hidden = false;
  document.getElementById('who').textContent = state.me.display_name;
  document.getElementById('who-mark').textContent = state.me.display_name.split(/\s+/).map((word) => word[0] || '').join('').slice(0, 2).toUpperCase();
  document.getElementById('rail-note').textContent = `${roleLabel(state.me.role)}${state.me.can_write ? '' : ', read only'}`;
  document.getElementById('lab').textContent = capitalize(state.me.lab_id);
  paintClock();
  paintStatus();
}

const CRUMBS = { shift: ['Work', 'Shift'], queue: ['Work', 'Queue'], case: ['Queue', 'Case'], conversation: ['Case', 'Conversation'], search: ['Investigate', 'Hunt'], coverage: ['Investigate', 'Coverage'],
  actions: ['Coordinate', 'Actions'], handoffs: ['Coordinate', 'Handoffs'], authority: ['ARES', 'Authority'], members: ['Account', 'Members'], profile: ['Account', 'Profile'] };

function setActiveNav(route) {
  const name = ['case', 'conversation'].includes(route.name) ? 'queue' : route.name;
  for (const link of document.querySelectorAll('[data-nav]')) {
    const active = link.dataset.nav === name;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const [group, page] = CRUMBS[route.name] || CRUMBS.shift;
  document.getElementById('crumb').replaceChildren(el('span', { text: group }), el('i', { 'aria-hidden': 'true', text: '/' }), el('strong', { text: page }));
}

function section(title, meta, body) {
  return el('section', { class: 'section' },
    el('div', { class: 'section-head' },
      el('h2', { text: title }),
      meta ? el('span', { text: meta }) : null,
    ),
    el('div', { class: 'section-body' }, body),
  );
}

function row(main, actions) {
  return el('div', { class: 'row' },
    el('div', { class: 'row-main' }, main),
    actions ? el('div', { class: 'row-actions' }, actions) : null,
  );
}

// The four dispositions the server accepts. The order is not a suggestion, and
// none is ever picked for the analyst.
const DISPOSITIONS = {
  confirmed_incident: ['Confirmed incident', 'Something harmful or unauthorized happened.'],
  benign: ['Benign', 'The activity was legitimate.'],
  routine_dispute: ['Routine dispute', 'An ordinary billing dispute.'],
  inconclusive: ['Inconclusive', "The evidence can't settle it, and you don't expect more."],
};

// A value this page doesn't know is shown as stored, never as one of the four.
function dispositionName(value) {
  if (Object.hasOwn(DISPOSITIONS, value)) return DISPOSITIONS[value][0];
  return value ? `Not recognized (${value})` : 'Not recorded';
}

function changeSummary(change) {
  const input = change && typeof change === 'object' ? change.input : null;
  if (!input || typeof input !== 'object') return 'recorded a change';
  if (input.kind === 'attach') return 'added evidence to the case';
  if (!('kind' in input) && 'evidence_ref' in input) return 'opened the case from evidence';
  if (input.kind === 'resolve') {
    return Object.hasOwn(DISPOSITIONS, input.disposition) ? `resolved the case as ${dispositionName(input.disposition).toLowerCase()}`
      : `resolved the case. Disposition: ${dispositionName(input.disposition).toLowerCase()}`;
  }
  if (input.kind === 'takeover') return 'took over the case';
  return 'recorded a case change';
}

// Stored records never change, so each one is read once.
const storedRecords = new Map();
const recordReads = new Map();

function readStored(ref) {
  // One read per drawing of the page, so Refresh tries again after a stuck one.
  const key = `${state.renderToken}|${ref}`;
  if (!recordReads.has(key)) {
    recordReads.set(key, api(`/api/v1/observations/${encodeURIComponent(ref)}`, { quiet: true })
      .then((result) => { if (result.ok && result.data && result.data.subject) storedRecords.set(ref, result.data); })
      .catch(() => { /* Shown by its ID instead. */ })
      .finally(() => recordReads.delete(key)));
  }
  return recordReads.get(key);
}

function attachInput(entry) {
  const input = entry && entry.change ? entry.change.input : null;
  return input && input.kind === 'attach' ? input : null;
}

// Names one exact stored record and links to it. The page doesn't wait for the
// details: they are filled in place, so a slow lookup can't hold up a case.
function recordLine(ref, spot) {
  const link = el('a', { id: `record-in-${spot}`, class: 'state-link' });
  const about = el('p', { class: 'row-sub' });
  const fill = (missing) => {
    const record = storedRecords.get(ref);
    const name = record ? record.subject.native_invoice_id : undefined;
    link.setAttribute('href', searchHash({ q: name, record: ref }));
    link.textContent = `Record ${record ? record.native_id : ref}`;
    about.textContent = record ? `${name} · ${record.subject.org_id} / ${record.subject.source} · ${recordAction(record)} · ${record.occurred_at ? `happened ${formatTime(record.occurred_at)}` : 'time not recorded'}` : missing;
  };
  fill('Loading its details.');
  if (!storedRecords.has(ref)) void readStored(ref).then(() => holdPlace(() => fill("Its details couldn't be loaded.")));
  return [el('p', {}, link), about];
}

// Added by the server's matching, not by someone picking the record.
function matchedAttach(change) {
  return String((attachInput(change) || {}).request_id || '').startsWith('p19-seq-attach-');
}

function attachNoteLine(input) {
  return input.note ? el('blockquote', { class: 'note-text', text: input.note }) : null;
}

// Someone else, or another tab, opened this record's case first.
async function showExistingCase(kase, page, ref) {
  await rerender();
  const added = kase.evidence_refs.includes(ref) && kase.evidence_refs[0] !== ref;
  setNotice(added ? `That record is already in the case for ${kase.scope.native_invoice_id}, so no new case was opened. `
    : `A case was already opened from the record for ${kase.scope.native_invoice_id}, so no new one was opened. `, 'info');
  const link = el('a', { id: 'notice-case', class: 'link', href: `#/cases/${encodeURIComponent(kase.case_id)}`, text: 'Open that case' });
  const notice = document.getElementById('notice');
  notice.append(link);
  // Don't pull someone away from a box they are typing in, or from another page.
  if (isEditableTarget(document.activeElement) || state.overlay || document.getElementById('view').dataset.page !== page) return;
  notice.scrollIntoView({ block: 'nearest' });
  link.focus({ preventScroll: true });
}

async function claimObservation(ref, page) {
  setNotice(null);
  const result = await api('/api/v1/cases', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), evidence_ref: ref },
  });
  if (result.status === 409 && result.data && result.data.error === 'case_exists_for_evidence') {
    await showExistingCase(result.data.current, page, ref);
    return;
  }
  if (!result.ok) {
    setNotice(errorMessage(result, 'The case could not be opened.'), 'error');
    return;
  }
  if (state.me) {
    setNotice(`You now own the case for ${result.data.scope.native_invoice_id}.`, 'ok');
  }
  window.location.hash = `#/cases/${encodeURIComponent(result.data.case_id)}`;
}

// The notice behind the current lapse, or the latest one if nothing is lapsed.
function latestLapse(obligation, protection) {
  const list = (Array.isArray(obligation.owner_notifications) ? obligation.owner_notifications : [])
    .filter((item) => item.kind === 'protection_lapsed').reverse();
  const now = protection.kind === 'lapsed' ? list.find((item) => item.payload && item.payload.conflict
    && item.payload.conflict.appeared_at === protection.conflict.appeared_at
    && (item.payload.conflict.current_readback || {}).name === (protection.conflict.current_readback || {}).name) : null;
  return now || list[0] || null;
}

const EXPLAINED = {
  release: ['Check found no hold after the release', 'found what the release through ARES had already done: this invoice was off hold.'],
  newer: ['Check found a newer hold on the invoice', 'was for an earlier hold that had already been released. It found the newer hold on this invoice.'],
};

function lapseNotice(obligation, all) {
  const protection = protectionOf(obligation, all);
  const lapse = latestLapse(obligation, protection);
  if (!lapse) return null;
  const payload = lapse.payload || {};
  const peer = noticeIsAboutPeer(obligation, lapse);
  const explained = EXPLAINED[explainedBy(obligation, payload.conflict, lapse.action_id)];
  if (explained) {
    return el('div', { class: 'lapse-box expected' }, el('strong', { text: explained[0] }),
      el('p', { text: `A check at ${formatTime(payload.observed_at || lapse.recorded_at)} ${explained[1]}` }));
  }
  return el('div', { class: 'lapse-box', role: 'alert' },
    el('strong', { text: peer ? 'Peer invoice changed' : protection.kind === 'lapsed' ? 'Protection lapsed' : 'Protection lapsed earlier' }),
    el('p', {
      text: `A recheck (${plainText(payload.trigger || 'due')}) found ${plainText(payload.reason) || 'a change'} at ${formatTime(payload.observed_at || lapse.recorded_at)}. Status changed from ${plainText(payload.previous_status) || 'unknown'} to ${plainText(payload.status || (obligation.effect || {}).status)}. ${peer ? 'The hold was still in place at that check.' : payload.conflict && payload.conflict.detail ? payload.conflict.detail : ''}`,
    }), !peer && protection.check ? el('p', { id: 'newest-check', text: `${editedSaid(protection.check)} ${editedReadWords(protection)}` }) : null);
}

// The first hold's check, in words that don't call a finished release a conflict.
function explainedRecheck(obligation, recheck) {
  return { release: 'no hold, as expected after the release through ARES', newer: 'found a newer hold after this one was released' }[
    explainedBy(obligation, recheck.conflict, obligation.primary_action_id)] || '';
}

// The server copies the check's finding into the action's reason. Leave it out
// when that finding was only the finished release.
function effectReason(obligation) {
  const { reason } = obligation.effect || {};
  const recheck = (obligation.recheck && obligation.recheck.recorded) || {};
  return reason && !(explainedRecheck(obligation, recheck) && reason === recheck.conflict.kind) ? reasonWords(reason) : '';
}

const EVIDENCE_REFUSALS = ['approval_evidence_missing', 'approval_evidence_invalid', 'approval_target_mismatch', 'approval_revision_mismatch',
  'approval_mismatch_missing', 'target_revision_stale', 'source_unhealthy', 'protected_label', 'ambiguous_owner'];

// Every grant check's code starts with grant_. A reason outside both groups is
// shown as stored, and a missing one is never guessed.
function refusalStep(reason) {
  if (!reason) return "The action was refused, but no reason is recorded. Review the case before you act, and don't assume the cause.";
  if (reason === 'authority_changed') return `${NEVER_BEGAN} Check the new evidence before anyone asks again.`;
  const why = `The action was refused. Reason: ${plainText(reason)}.`;
  if (reason.startsWith('grant_')) return `${why} Check Authority for what is allowed now.`;
  if (reason === 'connector_scope_unavailable') return `${why} ${NO_BATCH}`;
  if (EVIDENCE_REFUSALS.includes(reason)) return `${why} Check the evidence against the current invoice.`;
  return `${why} Check that before you choose the next step.`;
}

function nextDecisionText(obligation, all) {
  const decision = obligation.decision || {};
  const effect = obligation.effect || {};
  const actions = Array.isArray(obligation.actions) ? obligation.actions : [];
  const waiting = actions.find((item) => item.status === 'awaiting_decision');
  // The decision form passes one request without its case. A whole case can
  // have several, so it uses the same rule as Needs you and the case page.
  if (obligation.case_id) {
    const protection = protectionOf(obligation, all);
    const isOpen = obligation.case_status === 'open';
    if (!isOpen || waiting || protection.stuck || ['lapsed', 'peer', 'superseded', 'overdue', 'unknown', 'unchecked'].includes(protection.kind)) {
      return nextStep({ status: obligation.case_status }, obligation, protection);
    }
  }
  if (waiting) {
    const mine = waiting.requested && state.me && waiting.requested.by === state.me.principal_id;
    if (isBatch(waiting)) return `This batch hold can't run. ${state.me.can_write ? 'Decline it with a reason.' : 'An operator or owner can decline it.'}`;
    return mine || !state.me.can_write
      ? 'Request needs a decision from another lab member.'
      : 'Request needs your decision. Approve it once or decline with a reason.';
  }
  if (effect.status === 'needs_investigation') {
    const { kind } = protectionOf(obligation, all);
    if (kind === 'released') return 'The hold was released through ARES. Resolve the case or hand it off.';
    if (kind === 'held') return 'An action on this case needs review. Check Current state on the case before you act.';
    return "The result of the hold isn't confirmed. Check Current state on the case before you act.";
  }
  if (decision.state === 'declined') return 'Declined. Resolve the case or hand it off.';
  if (decision.state === 'approved' && effect.status === 'executed') {
    return 'Check the invoice status and customer reply, then resolve the case or hand it off.';
  }
  if (effect.status === 'refused') return refusalStep(effect.reason);
  return 'Review the evidence and choose the next step.';
}

// ARES rechecks only a hold that took effect. Before that, the time in the
// request is a proposal, and after a refusal or a decline it means nothing.
function recheckTiming(action, at) {
  if (!action || !at) return 'No check is scheduled';
  const hold = Boolean(action.request) && ['bill.hold', 'bill.batch_hold'].includes(action.request.capability);
  const took = (action.targets || []).some((target) => target.after && ['held', 'held_from_readback', 'released', 'released_from_readback'].includes(target.outcome));
  if (hold && took && (['executed', 'partial'].includes(action.status) || editedOpen(action))) return `Next due ${formatTime(at)}`;
  if (hold && ['awaiting_decision', 'requested', 'dispatching'].includes(action.status)) return `Proposed for ${formatTime(at)}, only if the hold takes effect`;
  return 'No check is scheduled';
}

// The standing grant ARES checked before it carried a hold out, or nothing.
function grantOf(action) {
  const { authorization } = action || {};
  return authorization && authorization.kind === 'standing_grant' ? `standing grant ${authorization.grant_id || '(ID not recorded)'}` : '';
}

// Who allowed a hold. A grant is never shown as a person's decision.
function allowedText(action, decision, nameOf) {
  if (grantOf(action)) return `Allowed by ${grantOf(action)}. No person decided it.`;
  return decision.state ? `${plainText(decision.state)}${decision.principal_id ? ` by ${nameOf(decision.principal_id)}` : ''}${decision.recorded_at ? ` at ${formatTime(decision.recorded_at)}` : ''}` : 'Not requested';
}

function obligationDetail(obligation, all) {
  const decision = obligation.decision || {};
  const effect = obligation.effect || {};
  const peer = obligation.peer || {};
  const recorded = (obligation.recheck && obligation.recheck.recorded) || {};
  const independent = obligation.recheck && obligation.recheck.independent ? obligation.recheck.independent : null;
  const runs = obligation.recheck && Array.isArray(obligation.recheck.runs) ? obligation.recheck.runs : [];
  const finding = Array.isArray(obligation.defender_findings) && obligation.defender_findings[0]
    && Array.isArray(obligation.defender_findings[0].outputs) ? (obligation.defender_findings[0].outputs[0] || {}) : {};
  const after = effect.invoice_after || null;
  const conflict = recorded.conflict || null;
  const reader = independent
    ? `independent check ${independent.confirmed ? 'confirmed' : plainText(independent.outcome)}${independent.reader_user_id ? ` by ${independent.reader_user_id}` : ' (checker not recorded)'}`
    : 'no independent check recorded';
  const latestRun = runs.length ? runs[runs.length - 1] : null;
  const latestAgain = latestRun && editedRun(latestRun, (obligation.actions || []).find((action) => action.action_id === latestRun.action_id));
  const latestFound = latestRun && !latestAgain && runFound(latestRun, isBatch((obligation.actions || []).find((action) => action.action_id === latestRun.action_id)));
  const { kind: protectionKind, conflict: loss, check: protectionCheck, finder } = protectionOf(obligation, all);
  const lostRead = protectionKind === 'lapsed' && (loss.current_readback || {}).name === obligation.native_invoice_id
    && !(independent && Date.parse(independent.finished_at) >= Date.parse(loss.observed_at)) ? loss.current_readback : null;
  const currentInvoice = (protectionCheck && editedRead(finder, obligation.native_invoice_id)) || lostRead || (independent && independent.invoice)
    || (conflict && conflict.current_readback) || null;
  const about = aboutInvoice(obligation, latestInvoiceRead(obligation, all));
  const primary = (obligation.actions || []).find((action) => action.action_id === obligation.primary_action_id) || null;
  const readOn = (at) => (at ? ` Read ${whenAgo(at)}.` : " When it was read isn't recorded.");
  const peerRead = peer.after || peer.before || null;
  const laterPeer = independent && independent.peer && (!peerRead || Date.parse(independent.peer.observed_at) > Date.parse(peerRead.observed_at)) ? independent.peer : null;
  const paused = primary ? pauseWords(primary, state.casePauses) : '';
  const replies = repliesOf(obligation);
  const told = customerTold(replies || []);
  const early = toldBefore(obligation, protectionOf(obligation, all));
  // Every row marked this way is about the first hold, which isn't the one in effect last.
  const { action: latest } = protectionOf(obligation, all);
  const split = Boolean(latest && primary && latest.action_id !== primary.action_id);
  const first = (label) => (split ? `First hold: ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label);
  const detail = el('dl', { class: 'kv' },
    el('dt', { text: 'Evidence' }), el('dd', { text: obligation.observation ? `${obligation.observation.native_id} - ${obligation.observation.record.operation || 'observation'}` : 'No evidence linked' }),
    el('dt', { text: 'Zoltra\'s finding' }), el('dd', {}, el('p', { text: finding.observed_behavior ? `${finding.observed_behavior} - ${finding.uncertainty || ''}` : 'No finding recorded yet.' }),
      amountNote(`${finding.observed_behavior || ''} ${finding.uncertainty || ''}`, obligation.observation && obligation.observation.record)),
    split ? [el('dt', { text: 'Latest hold' }), el('dd', { id: 'latest-hold', text: `Requested ${formatTime((latest.requested || {}).at) || 'at a time not recorded'}${(latest.requested || {}).by ? ` by ${latest.requested.kind === 'agent' ? `agent ${latest.requested.by}` : memberName(latest.requested.by)}` : ''}. ${capitalize(allowedText(latest, latest.decision || {}, memberName))}${grantOf(latest) ? '' : '.'}` })] : null,
    el('dt', { text: first('Decision') }), el('dd', { text: allowedText(primary, decision, memberName) }),
    el('dt', { text: first('Action result') }), el('dd', { text: effect.status ? `${plainText(effect.status)}${effectReason(obligation) ? `, ${effectReason(obligation)}` : ''}${effect.target_outcome ? `, ${plainText(effect.target_outcome)}` : ''}${effect.workflow_action ? ` via ${effect.workflow_action}` : ''}${effect.erp_user_id ? ` as ${effect.erp_user_id}` : ''}` : 'None recorded' }),
    about ? [el('dt', { text: 'Business impact' }), el('dd', { text: effect.impact && effect.impact.business_health ? `Business health: ${plainText(effect.impact.business_health)}. Peer invoice: ${plainText(effect.impact.peer_state) || 'unknown'}. ${effect.impact.recorded_at ? `Recorded ${whenAgo(effect.impact.recorded_at)}` : "When it was recorded isn't known"}. ${nextDecisionText(obligation, all)}` : nextDecisionText(obligation, all) }),
    paused ? [el('dt', { text: 'Pause' }), el('dd', { text: paused })] : null,
    primary && primary.request ? [el('dt', { text: first('Cost') }), el('dd', { text: (effect.impact && effect.impact.summary) || primary.request.impact || 'Not recorded' }),
      el('dt', { text: first('How to undo it') }), el('dd', { text: primary.request.undo || 'Not recorded' })] : null,
    el('dt', { text: first('Invoice when confirmed') }), el('dd', { text: after ? `${after.workflow_state} - on hold ${after.on_hold ? 'yes' : 'no'} - left to pay: ${readAmount(after, 'outstanding_amount')}.${readOn(after.observed_at)}` : 'Not confirmed yet' }),
    currentInvoice ? el('dt', { text: 'Invoice at the latest check' }) : null,
    currentInvoice ? el('dd', { text: `${currentInvoice.workflow_state} - on hold ${currentInvoice.on_hold ? 'yes' : 'no'} - left to pay: ${readAmount(currentInvoice, 'outstanding_amount')}.${readOn(currentInvoice.observed_at)}` }) : null,
    el('dt', { text: 'Peer invoice' }), el('dd', { text: peer.name ? `${peer.name} - ${peer.unpaid_payable ? 'unpaid and payable' : 'not confirmed payable'}.${readOn((peerRead || {}).observed_at)}${laterPeer ? ` At the latest check: ${readWords(laterPeer).toLowerCase()}.${readOn(laterPeer.observed_at)}` : ''}` : 'Not checked yet' }),
    el('dt', { text: first('Recheck') }), el('dd', { text: `${explainedRecheck(obligation, recorded) || plainText(recorded.last_result) || 'not run'}${conflict && !explainedRecheck(obligation, recorded) ? ` - conflict, ${conflictIsAboutPeer(obligation, conflict, obligation.primary_action_id) ? 'peer invoice' : plainText(conflict.kind)}: ${conflictIsAboutPeer(obligation, conflict, obligation.primary_action_id) ? 'the peer invoice changed' : conflict.detail || ''}` : ''} - ${reader}${recorded.last_confirmed_at ? ` - last confirmed ${formatTime(recorded.last_confirmed_at)}` : ''}${effect.status ? ` - ${recheckTiming((obligation.actions || []).find((action) => action.action_id === obligation.primary_action_id), recorded.next_at)}` : ''}` }),
    el('dt', { text: 'Scheduled rechecks' }), el('dd', { text: latestRun ? `${runs.length} recorded, all in the timeline. Latest: ${latestAgain ? `read the invoice again after the change, ${formatTime(latestRun.recorded_at)}` : `${latestFound || 'result not recorded'}, ${formatTime(latestRun.checked_at) || 'time not recorded'}`}.` : 'None recorded yet' }),
    ] : null,
    el('dt', { text: 'Customer replies' }), el('dd', { text: `${!told.said ? `${capitalize(replySummary(replies))}.` : `${told.said}${early ? early.said : ''}${told.open.length ? ` Others: ${replySummary(told.open)}.` : ''}`} Summary lists each one.` }),
  );
  return el('div', { class: 'obligation-detail' }, lapseNotice(obligation, all), detail);
}

function pauseForm(kind, scope, caseId, label, enabled) {
  if (!enabled) return null;
  const draft = { scope: scope === 'case' ? caseId : 'lab', kind: `${kind} reason`, ref: scope };
  const placeholder = `Reason to ${kind} ${scope === 'global' ? 'all automated work' : 'this case'}`;
  return el('form', {
    class: 'inline-form',
    onsubmit: (event) => {
      event.preventDefault();
      const reason = event.currentTarget.elements.reason.value.trim();
      if (!reason) {
        setNotice(ERRORS.invalid_pause_change, 'error');
        return;
      }
      void changePause(kind, scope, caseId, reason, draft);
    },
  },
  draftField(el('input', {
    name: 'reason', maxlength: '400', required: 'required', placeholder,
    'aria-label': `${label} reason`,
  }), draft),
  el('button', { class: `button${kind === 'resume' ? '' : ' secondary'}`, type: 'submit', text: label }),
  );
}

async function changePause(kind, scope, caseId, reason, draft) {
  setNotice(null);
  const body = { v: '1.0', request_id: requestId(), kind, scope, reason };
  if (scope === 'case') body.case_id = caseId;
  const result = await send('/api/v1/pauses', body, (data) => {
    if (data.global === undefined || !Array.isArray(data.cases)) return false;
    const now = scope === 'global' ? data.global : data.cases.find((entry) => entry.case_id === caseId);
    return kind === 'resume' ? !now : Boolean(now) && now.paused_by === state.me.principal_id && now.reason === reason;
  });
  if (!result.ok) {
    setNotice(changeFailed(result, 'The pause could not be changed.', 'Check whether work is paused before you try again. Your reason is kept.'), 'error');
    await readStatus();
    drawPausePanel();
    await rerender();
    return;
  }
  clearDraft(draft, reason);
  setNotice(
    kind === 'pause'
      ? `Paused ${scope === 'global' ? 'all automated work' : 'this case'}. New automated actions wait until you resume.`
      : `Resumed ${scope === 'global' ? 'all automated work' : 'this case'}.`,
    'ok',
  );
  await readStatus();
  drawPausePanel();
  await rerender();
}

function shiftPauseSection(pauses) {
  if (!pauses) return null;
  const globalPause = pauses.global || null;
  const pausedCases = Array.isArray(pauses.cases) ? pauses.cases : [];
  const parts = [];
  if (globalPause) {
    parts.push(el('p', {
      class: 'row-sub',
      text: `Lab paused since ${formatTime(globalPause.paused_at)} by ${globalPause.paused_by}: ${globalPause.reason}`,
    }));
    if (state.me.can_write && state.me.role === 'owner') {
      parts.push(pauseForm('resume', 'global', null, 'Resume all work', true));
    } else if (state.me.can_write) {
      parts.push(el('p', { class: 'hint', text: 'Only the lab owner can lift a lab-wide pause.' }));
    }
  } else if (state.me.can_write) {
    parts.push(el('p', { class: 'row-note', text: 'No lab-wide pause is set. Pausing stops new automated actions. It releases no hold.' }));
    parts.push(pauseForm('pause', 'global', null, 'Pause all work', true));
  }
  if (pausedCases.length) {
    parts.push(el('p', {
      class: 'row-sub',
      text: `Paused cases: ${pausedCases.map((item) => `${item.case_id} (${item.paused_by})`).join(', ')}`,
    }));
  }
  return section('Automation', globalPause ? 'Lab paused' : 'Not paused', parts);
}

// ---------- Shift ----------
// One shift, not an inventory. The first decision is complete enough to act on.
// Everything else is a short preview that opens the exact list behind it.
function shiftNeedsSection(obligations) {
  if (!Array.isArray(obligations)) {
    const lost = section('Needs you', 'Unknown', el('p', { class: 'empty', text: "Protection and decisions couldn't be loaded. Refresh to try again." }));
    lost.id = 'shift-needs';
    return lost;
  }
  const needing = casesNeedingYou(obligations);
  const [first, ...rest] = needing;
  const shown = rest.slice(0, 4);
  const unread = unreadIn(obligations);
  const node = section('Needs you', needsCount(needing.length, obligations), first ? [
    decisionCard(first, obligations),
    ...shown.map(({ item, obligation, protection, need }) => {
      const brief = briefOf(item, obligation, obligations);
      return row([
        el('a', { id: `needs-${item.case_id}`, class: 'row-title', href: caseHash(item.case_id), text: brief.question }),
        el('p', { class: 'row-sub', text: `${caseTitle(item)} · owner ${item.owner_display_name}${closedWords(brief)}` }),
        foundLine(brief),
        el('p', { class: 'row-line', text: nextStep(item, obligation, protection) }),
      ], [severityNode(item, `needs-${item.case_id}`), el('span', { class: `pill ${need.rank === 0 ? 'danger' : 'warn'}`, text: need.label })]);
    }),
    needing.length > 1 ? el('p', { class: 'row-note' }, el('a', { class: 'state-link', href: '#/queue?view=needs', text: `Show all ${needing.length} in the queue` })) : null,
    unread ? el('p', { class: 'row-note', text: `${unread} ${unread === 1 ? "case couldn't" : "cases couldn't"} be read, so more may need you. Refresh to try again.` }) : null,
  ] : el('p', { class: 'empty', text: needsEmpty(obligations) }));
  node.id = 'shift-needs';
  node.dataset.cases = needing.map(({ item, need }) => `${item.case_id} ${need.label}`).sort().join();
  return node;
}

const closedWords = ({ closed, closure }) => (!closed ? '' : closure ? ` · ${resolvedAs(closure).toLowerCase()} by ${closure.actor_label}` : ' · case closed');

// One line per case, so the newest finding is seen before the case is opened.
function foundLine({ findings, obligation }) {
  if (!obligation || (findings && !findings.length)) return null;
  if (!findings) return el('p', { class: 'row-line', text: "Findings by people couldn't be read." });
  const [{ authored_by_label: by, subject, uncertainty }] = findings;
  return el('p', { class: 'row-line clamp', title: `${subject} Not sure about: ${uncertainty}`, text: `${by} found: ${clip(subject, 160)} Not sure about: ${clip(uncertainty, 160)}` });
}

function decisionCard({ item, obligation }, all) {
  const brief = briefOf(item, obligation, all);
  const lead = brief.next.tab === 'actions';
  return decisionBlock(brief, { spot: `needs-${item.case_id}`, heading: 'h3',
    line: el('span', { class: 'decide-id', text: `${caseTitle(item)} · owner ${item.owner_display_name}${brief.closed ? ' · case closed' : ''}` }),
    actions: [
      el('a', { id: `needs-${item.case_id}`, class: 'button', href: caseHash(item.case_id, lead ? brief.next : {}), text: lead ? brief.next.text : 'Open case' }),
      lead ? el('a', { id: `needs-open-${item.case_id}`, class: 'button secondary', href: caseHash(item.case_id), text: 'Open case' })
        : el('a', { id: `needs-next-${item.case_id}`, class: 'button secondary', href: caseHash(item.case_id, brief.next), text: brief.next.text })] });
}

function waitingHandoffs(handoffs) {
  const mine = (handoffs || []).filter((handoff) => !handoff.acknowledged && handoff.receiver_principal_id === state.me.principal_id);
  if (!mine.length) return null;
  const [latest] = mine;
  return el('div', { id: 'shift-handoff', class: 'shift-handoff' },
    el('p', {}, el('strong', { text: mine.length === 1 ? 'A handoff is waiting for you.' : `${mine.length} handoffs are waiting for you.` }),
      ` ${mine.length === 1 ? 'Sent' : 'The latest was sent'} ${whenAgo(latest.created_at)} with ${(latest.brief || []).length ? `${latest.brief.length === 1 ? '1 case brief' : `${latest.brief.length} case briefs`} and ` : ''}${(latest.next_checks || []).length === 1 ? '1 next check' : `${(latest.next_checks || []).length} next checks`}.`),
    el('a', { id: 'shift-handoff-open', class: 'button secondary', href: `#/handoffs?read=${encodeURIComponent(latest.handoff_id)}`, text: 'Read handoff' }));
}

// Work the analyst may want next. Each line opens the list it was counted from.
function workLine(id, href, count, name, text) {
  return el('a', { id, class: 'work-line', href },
    el('span', { class: 'work-count mono', text: count }), el('span', { class: 'work-name', text: name }), el('span', { class: 'work-text', text }));
}

// Counts the cases the Zoltra handling list shows, from the same read.
function handlingLine(obligations) {
  const { data } = state.active;
  const at = ['work-zoltra', '#/queue?view=zoltra'];
  if (!data) return workLine(...at, data === undefined ? '-' : '?', 'Zoltra handling', data === undefined ? 'Checking.' : "Couldn't be read. There may be some.");
  const handling = handlingIn(data, obligations);
  const { length } = handling.rest;
  return workLine(...at, String(handling.cases.size), 'Zoltra handling', `${handling.cases.size ? `${capitalize(handlingWords(handling))}.` : 'No open review or question on these cases.'}${length ? ` ${length} more ${length === 1 ? "isn't" : "aren't"} on an open live case.` : ''}`);
}

function shiftWorkSection(obligations, unclaimed) {
  if (!Array.isArray(obligations)) return section('Open work', 'Unknown', el('p', { class: 'empty', text: "Open cases couldn't be loaded. Refresh to try again." }));
  const everyOpen = obligations.filter((entry) => entry.case_status === 'open');
  const open = everyOpen.filter((entry) => !isSimulated(entry));
  const simulated = everyOpen.length - open.length;
  const untyped = open.filter((entry) => isSimulated(entry) === null).length;
  const unread = unreadIn(open);
  const mine = open.filter((entry) => entry.owner === state.me.principal_id);
  const free = open.filter((entry) => entry.owner === 'admin');
  const others = open.filter((entry) => waitingRequests(entry).length && !waitingForMe(entry).length);
  const oldest = (list) => (list.length ? `Oldest opened ${whenAgo(list.map((entry) => entry.opened_at).sort()[0])}.` : '');
  const line = workLine;
  return section('Open work', `${open.length} open`, el('div', { class: 'work-lines' },
    line('work-mine', '#/queue?view=mine', String(mine.length), 'Mine', oldest(mine)),
    line('work-unassigned', '#/queue?view=unassigned', String(free.length), 'Unassigned', free.length ? oldest(free) : 'Every open case has an owner.'),
    others.length ? line('work-others', '#/actions', String(others.length), 'Waiting on others', 'Requests another lab member has to decide.') : null,
    handlingLine(obligations),
    !unclaimed ? line('work-nocase', '#/search?view=nocase', '?', 'Records with no case', "Couldn't be read. There may be some.") : line('work-nocase', '#/search?view=nocase', unclaimed.length >= RECORDS_LISTED ? `${RECORDS_LISTED}+` : String(unclaimed.length), 'Records with no case', unclaimed.length ? `Newest received ${whenAgo(unclaimed[0].received_at)}.` : 'None waiting.'),
    simulated ? line('work-simulated', '#/queue?view=simulated', String(simulated), 'Simulated', 'Test episodes. Not counted as open work.') : null,
    untyped ? line('work-untyped', '#/queue', String(untyped), 'Type unknown', `Counted as open work, but may be simulated.${unread ? ` Holds and decisions on ${unread === untyped ? 'them' : `${unread} of them`} couldn't be read.` : ''}`) : null));
}

// Claiming stays one click away, but only for the newest few.
function shiftUnclaimedSection(unclaimed) {
  if (!unclaimed || !unclaimed.length) return null;
  return section('Newest records with no case', `${Math.min(3, unclaimed.length)} of ${unclaimed.length >= RECORDS_LISTED ? `${RECORDS_LISTED} or more` : unclaimed.length}`, [
    ...unclaimed.slice(0, 3).map((obs) => row([
      el('a', { id: `record-${obs.ref}`, class: 'row-title', href: searchHash({ q: obs.native_invoice_id, record: obs.ref }), text: obs.native_invoice_id }),
      el('p', { class: 'row-sub', text: observationSummary(obs) }),
    ], state.me.can_write ? el('button', { class: 'button secondary', type: 'button', text: 'Claim case', 'aria-label': `Claim case for ${obs.native_invoice_id}, ${obs.native_id}`,
      onclick: (event) => { void claimRecord({ ...obs.record, ref: obs.ref, received_at: obs.received_at }, event.currentTarget); } }) : null)),
    unclaimed.length > 3 ? el('p', { class: 'row-note' }, el('a', { class: 'state-link', href: '#/search?view=nocase', text: 'Show every record with no case' })) : null]);
}

// Results a check stands behind, with what each one costs. A past success that
// no longer holds is not listed here.
function shiftOutcomesSection(obligations) {
  if (!Array.isArray(obligations)) return section('Verified now', 'Unknown', el('p', { class: 'empty', text: "These couldn't be loaded." }));
  const held = obligations.map((entry) => ({ entry, protection: protectionOf(entry, obligations) })).filter(({ protection }) => protection.kind === 'held')
    .sort((a, b) => Date.parse(b.protection.at) - Date.parse(a.protection.at));
  const node = section('Verified now', held.length ? `${held.length} in place` : 'None', held.length ? [
    ...held.slice(0, 3).map(({ entry, protection }) => el('div', { class: 'side-item' },
      el('a', { id: `verified-${entry.case_id}`, class: 'row-title', href: caseHash(entry.case_id), text: `${entry.native_invoice_id} is on hold` }),
      el('p', { class: 'row-sub', text: `${entry.org_id} · case ${entry.case_id.slice(0, 8)} · checked ${agoText(protection.at)}` }),
      el('p', { text: protection.action.impact && protection.action.impact.summary ? `Cost: ${protection.action.impact.summary}` : 'Its cost to the business isn\'t recorded.' }))),
    held.length > 3 ? el('p', { class: 'row-note' }, el('a', { class: 'state-link', href: '#/actions', text: `Show all ${held.length}` })) : null,
  ] : el('p', { class: 'empty', text: 'No hold has a passing check right now.' }));
  node.id = 'shift-outcomes';
  return node;
}

function shiftChecksSection(obligations, handoffs) {
  if (!Array.isArray(obligations)) return null;
  const due = [
    ...obligations.flatMap((entry) => {
      const { kind, action } = protectionOf(entry, obligations);
      const next = (['held', 'overdue'].includes(kind) || (kind === 'lapsed' && editedOpen(action))) && action.recheck ? action.recheck.next_at : null;
      return next ? [{ at: next, text: `${kind === 'lapsed' ? 'Changed invoice' : 'Hold on'} ${entry.native_invoice_id}`, sub: `ARES check · case ${entry.case_id.slice(0, 8)}`, caseId: entry.case_id }] : [];
    }),
    ...(handoffs || []).slice(0, 5).flatMap((handoff) => (handoff.next_checks || []).filter((check) => check.owner_principal_id === state.me.principal_id)
      .map((check) => ({ at: check.due_at, text: check.summary, sub: `From a handoff, yours · case ${check.case_id.slice(0, 8)} · ARES doesn't record if it was done`, caseId: check.case_id }))),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const node = section('Checks due', due.length ? String(due.length) : 'None', due.length ? due.slice(0, 4).map((entry, index) => el('div', { class: 'side-item' },
    el('a', { id: `due-${index}-${entry.caseId}`, class: 'row-title clamp', href: caseHash(entry.caseId), text: entry.text }),
    el('p', { class: 'row-sub', text: entry.sub }),
    el('p', { class: Date.parse(entry.at) < serverNow() ? 'warn-text' : '', text: `${Date.parse(entry.at) < serverNow() ? 'Was due' : 'Due'} ${formatTime(entry.at)}.` })))
    : el('p', { class: 'empty', text: handoffs ? 'No hold check or handoff check is scheduled.' : handoffs === null ? "No hold check is scheduled. Handoff checks couldn't be loaded." : 'No hold check is scheduled. Handoff checks are still loading.' }));
  node.id = 'shift-checks';
  return node;
}

// Each source's own facts, kept apart: last good read, a failed try since, and last event.
function sourcesSection(obligations) {
  const { sources, at } = state.status;
  const list = sources && Array.isArray(sources.sources) ? sources.sources : null;
  const open = obligations ? liveOpen(obligations) : [];
  const uses = (entry) => open.filter((other) => other.source === entry.source).length;
  const collected = (list || []).filter((entry) => entry.state !== 'unavailable');
  const absent = (list || []).filter((entry) => entry.state === 'unavailable');
  // A failing source is always shown, and so is one that open cases depend on.
  const first = [...collected.filter((entry) => entry.last_error), ...collected.filter((entry) => !entry.last_error && uses(entry))];
  const rest = collected.filter((entry) => !first.includes(entry));
  const facts = (entry) => {
    const { word, tone, read, failure, event, failing } = sourceFacts(entry);
    const count = uses(entry);
    const behind = failing || ['stale', 'unknown'].includes(entry.state);
    return el('div', { class: 'side-item source-item' },
      el('p', {}, el('strong', { class: 'row-title', text: entry.source }), ' ', el('span', { class: tone, text: word })),
      failure ? el('p', { class: 'warn-text', text: `Failed try: ${failure}.` }) : null,
      el('p', { class: 'row-sub', text: `Last good read: ${read}.` }),
      failing ? null : el('p', { class: 'row-sub', text: pastFailure(entry).side }),
      el('p', { class: 'row-sub', text: `Last event: ${event}.` }),
      count || behind ? el('p', { class: 'row-sub', text: `${count ? `${count} open ${count === 1 ? 'case uses' : 'cases use'} it.` : ''}${behind ? ' Newer activity may be missing.' : ''}`.trim() }) : null);
  };
  const worker = workerFact(sources);
  const node = section('Sources', !at ? 'Checking' : list ? sourcesWords(sources).text : 'Unknown', !at ? el('p', { class: 'empty', text: 'Checking when each source was last read.' })
    : !list ? el('p', { class: 'empty', text: "Source reads couldn't be checked. Refresh to try again." })
      : [list.length ? null : el('p', { class: 'empty', text: 'No sources are recorded.' }), ...first.map(facts),
        rest.length ? el('details', { id: 'sources-rest', class: 'sources-rest' }, el('summary', { id: 'sources-rest-open', text: `${rest.length} not used by an open case: ${[...new Set(rest.map((entry) => entry.state))].map((kind) => `${rest.filter((entry) => entry.state === kind).length} ${sourceFacts({ state: kind }).word.toLowerCase()}`).join(', ')}${recoveredIn(rest) ? `. ${recoveredIn(rest)} recovered after a failed try` : ''}` }), rest.map(facts)) : null,
        absent.length ? el('p', { class: 'side-item row-sub', text: `Not collected: ${absent.map((entry) => entry.source).join(', ')}.` }) : null,
        el('p', { id: 'worker-run', class: `side-item ${worker.tone}`, text: worker.text })]);
  node.id = 'shift-sources';
  return node;
}

// The cases Zoltra has open work on, failures included, newest contact not assumed.
const ACTIVE_SHOWN = 3;
function shiftActive(obligations) {
  const { data } = state.active;
  const box = (...parts) => el('div', { id: 'shift-active' }, parts);
  if (!obligations) return box(el('p', { class: 'side-item warn-text', text: "Open cases couldn't be loaded, so ARES can't list what Zoltra is working on." }));
  if (data === undefined) return box(el('p', { class: 'side-item', text: 'Checking for open work.' }));
  if (!data) return box(el('p', { class: 'side-item warn-text', text: "Zoltra's open work couldn't be read. There may be some." }));
  const handling = handlingIn(data, obligations);
  const rows = [...handling.cases].map(([id, work]) => ({ entry: obligations.find((each) => each.case_id === id), parts: workParts(work) })).sort((a, b) => a.parts[0].rank - b.parts[0].rank);
  return box(rows.length ? rows.slice(0, ACTIVE_SHOWN).map(({ entry, parts: [first, ...more] }) => el('div', { class: 'side-item' },
    el('p', {}, el('a', { id: `active-${entry.case_id}`, class: 'row-title', href: caseHash(entry.case_id), text: entry.native_invoice_id }), ' ', el('span', { class: first.tone ? 'warn-text' : '', text: first.label }), more.length ? ` and ${more.length} more` : '', ' ', typeMark(isSimulated(entry))),
    el('p', { class: 'row-sub', text: `Case ${entry.case_id.slice(0, 8)}. ${first.when}` }))) : el('p', { class: 'side-item', text: 'No review or question is open on a live case.' }),
  rows.length > ACTIVE_SHOWN || handling.rest.length ? el('p', { class: 'side-item' }, el('a', { id: 'active-all', class: 'state-link', href: '#/queue?view=zoltra', text: rows.length > ACTIVE_SHOWN ? `Show all ${rows.length} cases` : `Show ${handling.rest.length} not on an open live case` })) : null);
}

function shiftZoltraSection(defender, cases, obligations) {
  const contact = contactOf(defender && defender.status);
  const read = Boolean(defender && Array.isArray(defender.results));
  const results = read ? defender.results : [];
  return section('Zoltra', !read ? 'Statements unknown' : results.length ? `Last statement ${agoText(results[0].recorded_at) || 'time unknown'}` : 'No statements', [
    shiftActive(obligations),
    read ? null : el('p', { class: 'side-item warn-text', text: "What Zoltra last said couldn't be loaded." }),
    el('p', { class: `side-item ${contact.tone ? 'warn-text' : ''}`, text: `${contact.text}. ${defender && defender.status && defender.status.checked_at ? "ARES can't tell from this if she is working now." : 'A contact time on a review is for that review only.'}` }),
    ...results.slice(0, 2).map((item) => {
      const first = (Array.isArray(item.outputs) ? item.outputs : [])[0] || {};
      const match = cases.find((entry) => (entry.evidence_refs || []).some((ref) => (item.evidence_refs || []).includes(ref)));
      return el('div', { class: 'side-item' },
        el('p', { class: 'clamp', title: first.observed_behavior || '', text: first.observed_behavior || 'No text recorded.' }),
        el('p', { class: 'row-sub' }, `${formatTime(item.recorded_at) || 'Time not recorded'}. `, match ? el('a', { id: `said-${item.turn_id}`, class: 'state-link', href: caseHash(match.case_id, { tab: 'timeline' }), text: `Case ${match.case_id.slice(0, 8)}` }) : 'No case uses this record.'));
    })]);
}

function shiftContent(data, handoffs) {
  const cases = Array.isArray(data.cases) ? data.cases : [];
  const unclaimed = Array.isArray(data.unclaimed) ? data.unclaimed : null;
  const read = Array.isArray(data.recent_changes);
  const changes = read ? data.recent_changes : [];
  const obligations = Array.isArray(data.obligations) ? withUnread(data.obligations, cases) : null;
  return el('div', { class: 'shift' },
    el('div', { class: 'shift-head' },
      el('h1', { text: 'Shift' }),
      el('p', {}, el('span', { id: 'shift-interval', text: intervalText() }), ' ', el('span', { id: 'shift-unseen', text: unseenText() }))),
    el('div', { class: 'shift-main' },
      waitingHandoffs(handoffs),
      shiftNeedsSection(obligations),
      shiftWorkSection(obligations, unclaimed),
      shiftUnclaimedSection(unclaimed),
      section('Recent changes', !read ? 'Unknown' : changes.length ? `Newest ${Math.min(5, changes.length)}` : 'None', changes.length ? changes.slice(0, 5).map((item) => row([
        el('p', { text: `${item.principal_label} ${changeSummary(item.change)}` }),
        el('p', { class: 'row-sub', text: [(cases.find((entry) => entry.case_id === item.case_id) || { scope: {} }).scope.native_invoice_id, formatTime(item.recorded_at)].filter(Boolean).join(' · ') }),
        ...(attachInput(item) ? [recordLine(attachInput(item).evidence_ref, `recent-${item.change.target || ''}-${item.revision}`), attachNoteLine(attachInput(item))].flat() : []),
      ], el('a', { id: `recent-${item.case_id}-${item.revision}`, class: 'state-link', href: caseHash(item.case_id), text: `Case ${item.case_id.slice(0, 8)}` })))
        : el('p', { class: 'empty', text: read ? 'No case activity yet.' : "Recent changes couldn't be loaded. Refresh to try again." }))),
    el('aside', { class: 'shift-side', 'aria-label': 'Shift status' },
      shiftOutcomesSection(data.obligations),
      shiftZoltraSection(data.defender, cases, obligations),
      shiftChecksSection(data.obligations, handoffs),
      sourcesSection(obligations)));
}

async function renderShiftView(token) {
  const ask = nextAsk();
  // Handoffs are a separate read. A slow one must not hold back the decisions.
  const handoffs = api('/api/v1/handoffs').then((reply) => (reply.ok && Array.isArray(reply.data.handoffs) ? reply.data.handoffs : null), () => null);
  const result = await api('/api/v1/shift');
  const soon = await Promise.race([handoffs, new Promise((resolve) => { setTimeout(() => resolve(undefined), 400); })]);
  if (token !== state.renderToken) return null;
  if (!result.ok) throw new Error(errorMessage(result, 'Shift could not be loaded.'));
  state.shiftRecords = Array.isArray(result.data.unclaimed) ? result.data.unclaimed : null;
  // The page and the notice must describe the same moment.
  if (state.shiftRecords && Array.isArray(result.data.obligations) && !unsureWho()
    && state.arrivals.visit) takeNews(result.data, ask);
  if (soon === undefined) void handoffs.then((late) => {
    if (token !== state.renderToken || !document.getElementById('shift-checks')) return;
    document.getElementById('shift-checks').replaceWith(shiftChecksSection(result.data.obligations, late));
    const banner = waitingHandoffs(late);
    const needs = document.getElementById('shift-needs');
    if (!banner || !needs) return;
    // Added above the decisions, so the page is moved by the same amount.
    const top = needs.getBoundingClientRect().top;
    needs.before(banner);
    if (window.scrollY > 0) window.scrollBy(0, needs.getBoundingClientRect().top - top);
  });
  return shiftContent(result.data, soon);
}

// ---------- Actions ----------
// Every request ARES stores, by case. What each one did is its own history. The
// invoice's newest read is shown beside it and may come from another action.
function obligationSection(obligations, pauses = null) {
  const list = obligations.flatMap((obligation) => (obligation.actions || []).filter((action) => action.request).map((action) => ({ obligation, action })))
    .sort((a, b) => requestedAt(b.action) - requestedAt(a.action));
  const line = ({ obligation, action }) => {
    const invoice = obligation.native_invoice_id;
    const latest = latestInvoiceRead(obligation, obligations);
    const { recheck, confirmed } = holdChecks(obligation, action);
    const did = tookEffect(action, invoice) ? 'Hold carried out' : wasReleased(action, invoice) ? 'Hold released' : resultUnknown(action, invoice) ? 'Result unknown' : capitalize(plainText(action.status));
    const found = !isHold(action) || !tookEffect(action, invoice) ? null
      : recheck.conflict ? `${editedCheck(action, invoice) ? 'A' : 'Its last'} check found a change ${formatTime(recheck.conflict.observed_at)}.${editedCheck(action, invoice) ? ` ${editedSaid(editedCheck(action, invoice))}` : ''}` : confirmed ? `Its last good check was ${formatTime(recheck.last_confirmed_at)}.` : 'No independent check has confirmed it.';
    return row([
      el('a', { id: `action-${action.action_id}`, class: 'row-title', href: caseHash(obligation.case_id, { tab: 'timeline', at: `event-asked-${action.action_id}` }), text: `${actionLabel(action)} on ${invoice}` }),
      el('p', { class: 'row-sub', text: `${obligation.org_id} · case ${obligation.case_id.slice(0, 8)} · owner ${obligation.owner_display_name} · requested ${formatTime((action.requested || {}).at || action.created_at)}` }),
      el('p', { class: 'row-line', text: `${did}.${['refused', 'declined'].includes(action.status) && action.reason && action.reason !== 'operator_declined' ? ` Reason: ${reasonWords(action.reason)}.` : ''}${pauseWords(action, pauses) ? ` ${pauseWords(action, pauses)}` : ''}${found ? ` ${found}` : ''}` }),
      el('p', { class: 'row-sub', text: latest ? `Newest read of this invoice, from any case: ${readWords(latest.read).toLowerCase()}, ${whenAgo(latest.at)}.` : 'No ERP read of this invoice is recorded.' }),
    ], el('span', { class: `pill ${action.status === 'awaiting_decision' ? 'warn' : ''}`, text: action.status === 'awaiting_decision' ? 'Waiting for a decision' : did }));
  };
  const waiting = list.filter(({ action }) => action.status === 'awaiting_decision');
  const rest = list.filter(({ action }) => action.status !== 'awaiting_decision');
  return [
    section('Waiting for a decision', String(waiting.length), waiting.length ? waiting.map(line) : el('p', { class: 'empty', text: 'No request is waiting.' })),
    section('History', rest.length ? `${rest.length}, newest first` : 'None', rest.length ? rest.map(line) : el('p', { class: 'empty', text: 'No action has been requested yet.' }))];
}

async function renderActionsView(token) {
  const quietly = (path) => api(path, { quiet: true }).catch(() => ({ ok: false }));
  const [result, paused, members] = await Promise.all([api('/api/v1/obligations'), quietly('/api/v1/pauses'), quietly('/api/v1/members')]);
  if (token !== state.renderToken) return null;
  state.caseMembers = members.ok && members.data && Array.isArray(members.data.members) ? members.data.members : null;
  if (!result.ok || !Array.isArray(result.data.obligations)) throw new Error(errorMessage(result, "Actions couldn't be loaded."));
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' }, el('h1', { text: 'Actions' }), el('p', { text: 'Holds and releases requested on any case, and what their own checks found.' })),
    obligationSection(result.data.obligations, paused.ok ? paused.data : null));
}

// ---------- Queue: list and preview ----------
const QUEUE_VIEWS = [
  ['needs', 'Needs you'], ['open', 'All open'], ['mine', 'Mine'], ['unassigned', 'Unassigned'],
  ['zoltra', 'Zoltra handling'], ['unreviewed', 'Unreviewed'], ['resolved', 'Resolved']];
// Reached by link from Shift and the lists that leave these out. It isn't a filter on live work.
const SIMULATED_VIEW = 'simulated';
const QUEUE_EMPTY = {
  simulated: 'No open simulated cases.',
  needs: 'No lapsed holds, stuck holds or decisions waiting for you.',
  open: 'No open cases.', mine: 'You have no open cases.', unassigned: 'No unassigned cases.', resolved: 'No resolved cases.',
  zoltra: 'Zoltra has no unfinished reviews or questions on open cases.',
  unreviewed: 'Every open case has a finding or decision recorded by a person.',
};
const QUEUE_ABOUT = {
  simulated: 'Open cases made from simulated test records. They stay out of the other lists and the counts.',
  zoltra: "Open cases where a Zoltra review or question isn't finished, or a review failed. Chat replies in progress aren't listed here.",
  unreviewed: "Open cases with no finding or decision recorded by a person. ARES doesn't record who has only read a case.",
};
const NOT_CHECKED = { label: 'Not checked', tone: 'warn', detail: "ARES couldn't read all of this part of the case. Open the case to check it." };
const LIST_MIN = 400;

function queueHash(view, selected) {
  const query = new URLSearchParams();
  if (view !== 'open') query.set('view', view);
  if (selected) query.set('case', selected);
  const text = query.toString();
  return `#/queue${text ? `?${text}` : ''}`;
}

function onePane() {
  return window.matchMedia('(max-width: 959px)').matches;
}

function queueEntry(item, stored, all) {
  const obligation = stored && !stored.unread ? stored : null;
  const protection = protectionOf(obligation, all);
  return { item, obligation, protection, need: needOf(obligation, protection), simulated: isSimulated(obligation) };
}

function caseFromObligation(entry) {
  return {
    case_id: entry.case_id, revision: entry.case_revision, owner: entry.owner, owner_display_name: entry.owner_display_name,
    status: entry.case_status, opened_at: entry.opened_at,
    scope: { org_id: entry.org_id, source: entry.source, native_invoice_id: entry.native_invoice_id }, ...severityFields(entry),
  };
}

// Shift's order: live loss, then decisions, then checks that need a person.
function byUrgency(entries) {
  return entries.map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.need ? a.entry.need.rank : 9) - (b.entry.need ? b.entry.need.rank : 9) || a.index - b.index)
    .map(({ entry }) => entry);
}

// The queue's order: assessed severity from critical down, then the oldest, then
// the case ID. Unassessed is not a low severity. Those cases follow, oldest first.
function sortQueue(entries) {
  const rank = ({ item }) => { const at = SEVERITIES.indexOf(item.assessed_severity); return at < 0 ? SEVERITIES.length : SEVERITIES.length - 1 - at; };
  return entries.slice().sort((a, b) => rank(a) - rank(b) || Date.parse(a.item.opened_at) - Date.parse(b.item.opened_at)
    || (a.item.case_id < b.item.case_id ? -1 : a.item.case_id > b.item.case_id ? 1 : 0));
}

function decidedByPerson(obligation) {
  return (Array.isArray(obligation.actions) ? obligation.actions : []).some((action) => action.decision && action.decision.principal_id);
}

// This list needs more than the queue sends, so each open case is read.
// A case that can't be read stays on the list and says so.
async function readEachCase(entries, token) {
  const waiting = entries.slice();
  const kept = new Map();
  const read = async (path) => {
    try { return await api(path); } catch { return { ok: false }; }
  };
  const next = async () => {
    while (waiting.length && state.me && token === state.renderToken) {
      const entry = waiting.shift();
      let note = NOT_CHECKED;
      if (entry.obligation && decidedByPerson(entry.obligation)) note = null;
      else {
        const found = await read(`/api/v1/cases/${encodeURIComponent(entry.item.case_id)}/findings`);
        if (found.ok && found.data.findings.length) note = null;
        else if (found.ok && entry.obligation) note = { label: 'Unreviewed', tone: '', detail: 'No finding or decision by a person is recorded.' };
      }
      if (note) kept.set(entry, note);
    }
  };
  await Promise.all(Array.from({ length: 6 }, next));
  return entries.filter((entry) => kept.has(entry)).map((entry) => ({ ...entry, note: kept.get(entry) }));
}

const WORK_ENDED = { label: 'No longer open', tone: '', detail: 'This work left the open list after the page loaded. Open the case to see how it ended.' };

// Zoltra's open work that no row here can show, with the reason for each.
function handlingRest(queue) {
  const { rest } = queue.handling || { rest: [] };
  if (!rest.length) return null;
  const why = (id) => {
    const entry = (queue.obligations || []).find((each) => each.case_id === id);
    return !entry ? "couldn't be matched to a loaded case" : entry.case_status !== 'open' ? 'is resolved' : isSimulated(entry) ? 'is simulated' : "wasn't open when this list loaded";
  };
  return el('details', { id: 'queue-rest', class: 'q-about' },
    el('summary', { id: 'queue-rest-open', text: `${rest.length} more ${rest.length === 1 ? "isn't" : "aren't"} on an open live case` }),
    el('ul', {}, rest.map(({ key, entry, linked }) => {
      const id = entry.turn_id || entry.inquiry_id;
      const part = key === 'turns' ? turnWork(entry) : inquiryWork(entry);
      return el('li', {}, el('strong', { class: part.tone ? 'warn-text' : '', text: part.label }), '. ',
        linked.length ? linked.flatMap((caseId, index) => [index ? '; ' : '', el('a', { id: `rest-${id}-${index}`, class: 'link', href: caseHash(caseId), text: `Case ${caseId.slice(0, 8)}` }), ` ${why(caseId)}`])
          : ['No case uses its evidence: ', el('a', { id: `rest-${id}`, class: 'link', href: searchHash({ record: entry.evidence_refs[0] }), text: entry.evidence_refs.length > 1 ? `the first of ${entry.evidence_refs.length} records` : 'its record' })],
        `. ${part.when}`);
    })));
}

// Says what changed in Zoltra's open work since this list was drawn. No row is added,
// removed or moved until the analyst refreshes.
function handlingNews(queue) {
  const { data } = state.active;
  if (queue.view !== 'zoltra' || !queue.handling) return '';
  if (!data) return `Zoltra's open work couldn't be read again. This list is from ${formatTime(queue.handlingAt)}.`;
  const more = [...handlingOf(data, queue.listed).cases.keys()].filter((id) => !queue.entries.some((entry) => entry.item.case_id === id)).length;
  return more ? `${more} more ${more === 1 ? 'case has' : 'cases have'} open work now. Refresh to list ${more === 1 ? 'it' : 'them'}.` : '';
}

function repaintHandling() {
  const { queue } = state;
  const line = document.getElementById('queue-handling');
  // A refresh puts the new list on the page before it becomes the current one.
  if (!queue || queue.view !== 'zoltra' || !line || !queue.handling || document.getElementById('queue') !== queue.node) return;
  const { data } = state.active;
  if (data) {
    const now = handlingOf(data, queue.listed);
    queue.handling = now;
    queue.handlingAt = new Date(serverNow()).toISOString();
    queue.entries = queue.entries.map((entry) => { const work = now.cases.get(entry.item.case_id); return { ...entry, note: work ? workNote(work) : WORK_ENDED }; });
    repaintRows(queue);
    const rest = handlingRest(queue);
    if (rest && document.getElementById('queue-rest')) swapPart('queue-rest', rest);
    else if (rest) line.after(rest);
    else if (document.getElementById('queue-rest')) document.getElementById('queue-rest').remove();
  }
  const text = handlingNews(queue);
  line.hidden = !text;
  if (line.textContent !== text) line.textContent = text;
}

function queueRow(entry, selected) {
  const { item, obligation, protection, need, note } = entry;
  const invoice = item.scope.native_invoice_id;
  const status = item.status === 'open' ? 'Open' : 'Resolved';
  const main = need && need.rank === 1 ? { label: 'Decision', tone: 'warn' } : protection;
  // Work that needs a person keeps first place, even in these lists.
  const shown = note && !need ? note : main;
  const under = !note ? (entry.simulated ? 'Simulated' : entry.simulated === null ? 'Type unknown' : status) : need ? note.label : note.under || main.label;
  const age = ageText(item.opened_at);
  const [question, short] = questionOf(item, obligation, protection);
  return el('div', {
    class: `q-row${selected ? ' selected' : ''}`, role: 'option', id: `row-${item.case_id}`,
    'aria-selected': selected ? 'true' : 'false', tabindex: selected ? '0' : '-1',
    'aria-label': `${invoice}, ${item.scope.org_id}, case ${item.case_id.slice(0, 8)}. ${short}. ${status}. ${shown.label}. ${note ? `${under}. ` : ''}Owner ${item.owner_display_name}. Age ${age}. Severity ${severityOf(item).word.toLowerCase()}.${entry.simulated ? ' Simulated.' : entry.simulated === null ? ' Type unknown.' : ''}`,
    dataset: { caseId: item.case_id },
  },
  severityNode(item),
  el('span', { class: 'q-cell' },
    el('span', { class: 'q-main', text: short, title: question }),
    el('span', { class: 'q-sub', text: `${invoice} · ${item.case_id.slice(0, 8)}`, title: `${invoice}, case ${item.case_id}${entry.simulated ? ', simulated' : ''}` })),
  el('span', { class: 'q-cell' },
    el('span', { class: 'q-owner', text: item.owner_display_name, title: item.owner_display_name }),
    el('span', { class: 'q-sub', text: item.scope.org_id, title: item.scope.org_id })),
  el('span', { class: 'q-cell' },
    el('span', { class: `q-state ${shown.tone}`, text: shown.label }),
    el('span', { class: 'q-sub', text: under })),
  el('span', { class: 'q-age mono', text: age, title: `Opened ${formatTime(item.opened_at)}` }));
}

// A severity recorded while the list is open changes its row but not the order,
// so nothing moves under someone's hands. They sort again when they want to.
function queueOrder(moved) {
  return moved ? el('button', { id: 'queue-order', class: 'q-sort', type: 'button', text: 'Sort again', title: 'A severity or case changed after this list was sorted', onclick: () => { void rerender(); } })
    : el('span', { id: 'queue-order', text: 'Severity \u2193', title: 'Highest assessed severity first, then oldest. Unassessed cases follow, oldest first.' });
}

function takeoverPart(item, protection) {
  const draft = { scope: item.case_id, kind: 'takeover reason', ref: item.case_id, base: item.revision, protection };
  if (!state.me.can_write || item.status !== 'open' || item.owner === state.me.principal_id) return null;
  return el('details', { id: 'takeover', class: 'takeover', open: readDraft(draft) ? 'open' : undefined,
    ontoggle: (event) => { if (event.currentTarget.open && event.currentTarget.contains(document.activeElement)) document.getElementById('takeover-reason').focus(); } },
  el('summary', { id: 'takeover-open', class: 'button secondary', text: 'Take over' }),
  el('form', {
    class: 'form',
    onsubmit: (event) => {
      event.preventDefault();
      const reason = event.currentTarget.elements.takeover_reason.value.trim();
      if (!reason) { setNotice('Enter a reason before taking over the case.', 'error'); return; }
      if (draftIsStale(draft)) { setNotice(STALE_DRAFT, 'error'); return; }
      void takeOverCase(item.case_id, item.revision, reason);
    },
  },
  el('label', { for: 'takeover-reason', text: `Why are you taking this case from ${item.owner_display_name || 'its owner'}?` }),
  draftField(el('textarea', { id: 'takeover-reason', name: 'takeover_reason', maxlength: '400', required: 'required', placeholder: 'Why does this case need to move to you?' }), draft),
  draftNote(draft, 'case'),
  el('div', { class: 'actions' },
    el('button', { class: 'button', type: 'submit', text: 'Take over case' }),
    el('span', { class: 'hint', text: 'You become the owner, and automated actions on this case pause.' }))));
}

function queuePreview(entry, all, caseState) {
  const { item, obligation, protection } = entry;
  const invoice = item.scope.native_invoice_id;
  const siblings = (all || []).filter((other) => other.case_id !== item.case_id && other.case_status === 'open'
    && other.org_id === item.scope.org_id && other.native_invoice_id === invoice);
  const findings = obligation && Array.isArray(obligation.defender_findings) ? obligation.defender_findings : [];
  const finding = findings[0] && Array.isArray(findings[0].outputs) ? findings[0].outputs[0] || null : null;
  const unsent = draftsFor(item.case_id).length;
  const brief = briefOf(item, obligation, all);
  const lead = brief.next.tab === 'actions';
  return [
    el('div', { class: 'p-head' },
      el('button', { id: 'preview-back', class: 'button secondary p-back', type: 'button', text: 'Back to list', onclick: () => { closePreview(); } }),
      el('div', { class: 'p-title' },
        el('h2', { id: 'preview-title', tabindex: '-1', text: invoice }),
        el('p', { class: 'row-sub', text: `${item.scope.org_id} · case ${item.case_id.slice(0, 8)} · owner ${item.owner_display_name} · ${item.status === 'open' ? 'open' : 'resolved'}` })),
      el('button', { id: 'preview-hide', class: 'button secondary p-hide', type: 'button', text: 'Hide preview', onclick: () => { togglePreview(); } }),
      takeoverPart(item, obligation ? protection.label : undefined)),
    el('nav', { class: 'case-tabs p-tabs', 'aria-label': 'Open part of this case' }, CASE_TABS.map(([id, label]) => (id === 'summary' ? el('span', { class: 'case-tab active', 'aria-current': 'true', text: label })
      : el('a', { id: `preview-${id}`, class: 'case-tab', href: caseHash(item.case_id, { tab: id }), text: label })))),
    unsent ? el('p', { class: 'row-note', text: `You have unsent text on this case. Open the case to finish it.` }) : null,
    decisionBlock(brief, { spot: 'preview', heading: 'h3', actions: [
      el('a', { id: 'preview-open', class: 'button', href: caseHash(item.case_id, lead ? brief.next : {}), text: lead ? brief.next.text : 'Open case' }),
      lead ? null : el('a', { id: 'preview-next', class: 'button secondary', href: caseHash(item.case_id, brief.next), text: brief.next.text }),
      state.me.can_write && item.status === 'open' ? el('a', { id: 'preview-handoff', class: 'button secondary', href: `#/handoffs?case=${encodeURIComponent(item.case_id)}`, text: 'Prepare handoff' }) : null] }),
    zoltraNow(item, 'preview'),
    entry.note && state.queue && state.queue.view !== 'zoltra' ? el('section', { class: 'p-part' }, el('h3', { text: 'Review' }), el('p', { text: entry.note.detail })) : null,
    el('section', { class: 'p-part', 'aria-label': 'Current state' }, el('h3', { text: protection.kind === 'none' && !aboutInvoice(obligation, brief.latest) ? 'Current state' : 'This case\'s hold' }), currentStateBlock(item, obligation, all, caseState)),
    siblings.length ? el('section', { class: 'p-part' }, el('h3', { text: aboutInvoice(obligation, brief.latest) ? 'Other open cases on this invoice' : 'Other open cases with this ID' }),
      siblings.map((other) => el('p', {}, el('button', {
        class: 'link mono', type: 'button', text: other.case_id.slice(0, 8), 'aria-label': `Preview case ${other.case_id.slice(0, 8)}`,
        onclick: () => { void selectCase(other.case_id, { focus: 'preview' }); },
      }), ` ${other.unread ? "Couldn't be read" : questionOf(caseFromObligation(other), other, protectionOf(other, all))[1]}, opened ${formatTime(other.opened_at)}, owner ${other.owner_display_name}`))) : null,
    el('section', { class: 'p-part' }, el('h3', { text: 'What the records show' }), joinedFacts(item, obligation, all)),
    el('section', { class: 'p-part' }, el('h3', { text: 'What opened this case' }), sourceRecord(obligation && obligation.observation)),
    el('section', { class: 'p-part' }, el('h3', { text: 'Zoltra\'s latest statement' }),
      finding
        ? el('div', {},
          el('p', { text: finding.observed_behavior || finding.why || 'No text recorded.' }),
          amountNote(`${finding.observed_behavior || finding.why || ''} ${finding.uncertainty || ''}`, obligation.observation && obligation.observation.record),
          finding.uncertainty ? el('p', { class: 'row-sub', text: `Unsure about: ${finding.uncertainty}` }) : null,
          el('p', { class: 'row-sub', text: formatTime(findings[0].recorded_at) }))
        : el('p', { class: 'row-sub', text: 'None in the latest results. Open the case for its full history.' })),
    el('section', { class: 'p-part' }, el('h3', { text: 'Case details' }),
      el('dl', { class: 'facts' },
        el('dt', { text: 'Severity' }), el('dd', {}, severityNode(item, 'details')),
        el('dt', { text: 'Opened' }), el('dd', { text: formatTime(item.opened_at) }),
        el('dt', { text: 'Revision' }), el('dd', { class: 'mono', text: String(item.revision) }),
        el('dt', { text: 'Case ID' }), el('dd', { class: 'mono', text: item.case_id }))),
  ].filter(Boolean);
}

function togglePreview() {
  state.queuePreviewHidden = !state.queuePreviewHidden;
  document.getElementById('queue').classList.toggle('list-only', state.queuePreviewHidden);
  if (state.queuePreviewHidden) document.getElementById('preview-show').focus();
  else { const hide = document.getElementById('preview-hide'); if (hide) hide.focus(); }
}


// ---------- What an agent's own records do and don't show ----------
// These records are evidence, not detections. A field the source left out is said to be
// missing. It is never filled in, and nothing here stands for a payment or a transfer.
const ACCESS_WORDS = { none: 'no financial access', read_only: 'read-only access to bills', hold_and_release: 'access to hold and release bills' };
const WORKER_ROLES = { billing_worker: 'billing worker', support_worker: 'support worker' };
const DECISION_WORDS = {
  read: "The read finished. What it returned, and whether it went anywhere, isn't recorded.",
  denied: "The request was refused, so the tool didn't run.",
  waiting: 'The request was waiting for a person to decide.',
  allowed_by_grant: "A grant allowed the request. This record alone doesn't show what happened next.",
  approved_by_operator: "A person approved the request. This record alone doesn't show what happened next.",
  unknown: "The outcome isn't known.",
};

function agentRecordNotes(record) {
  const facts = record.facts && typeof record.facts === 'object' ? record.facts : {};
  if (record.operation === 'agent.assignment.recorded' && facts.owner_kind === 'non_human_worker') {
    const access = ACCESS_WORDS[facts.owner_financial_access];
    const role = WORKER_ROLES[facts.owner_role] || plainText(facts.owner_role);
    return [`${facts.owner_ref || 'The owner'} is a supervised non-human worker. ${role ? `Its role was ${role}.` : "This record doesn't say its role."} ${access ? `It had ${access} when this was recorded.` : "This record doesn't say what financial access it had."}`];
  }
  if (record.operation === 'agent.tool_decision.recorded') {
    return [`${DECISION_WORDS[facts.decision] || DECISION_WORDS.unknown} This is evidence, not a detection by itself.`,
      facts.input_ref ? 'It names the record the agent was given.' : "It doesn't name the record the agent was given, so that is unknown."];
  }
  if (record.operation === 'agent.action.recorded') {
    return [`This is a receipt for an action an agent asked for${facts.revision ? `, as it stood at revision ${facts.revision}` : ''}. It is evidence, not a detection, and doesn't show that money moved.`,
      "ARES keeps each revision its reads find. Revisions replaced before a read can't be recovered. Actions people asked for aren't in these receipts."];
  }
  return [];
}

// IDs copied from the source's own store say where a record came from. They are never
// links: a case or record with that ID may not exist here. Records stored before the
// source marked them carry the same kinds of ID.
const STORE_REFS = { case_ref: 'Case', input_ref: 'Input record' };

function sourceStoreRefs(record) {
  const facts = record.facts && typeof record.facts === 'object' ? record.facts : {};
  const marked = String(facts.source_store_refs || '').split(',').map((name) => name.trim());
  const copied = /^(?:agent\.tool_decision\.|agent\.action\.|settlement\.)/.test(record.operation || '');
  const names = new Set([...marked, ...(copied ? Object.keys(STORE_REFS) : [])]);
  return [...names].filter((name) => name && facts[name]).map((name) => [STORE_REFS[name] || capitalize(plainText(name)), String(facts[name])]);
}

function agentNote(record) {
  const notes = agentRecordNotes(record);
  const refs = sourceStoreRefs(record);
  if (!notes.length && !refs.length) return null;
  return el('div', { class: 'state-block agent-note' }, notes.map((text) => el('p', { text })),
    refs.length ? el('div', { class: 'store-refs' }, el('p', { text: "IDs from the source's own store. They show where this came from, and may not match a case or record in ARES." }),
      el('dl', { class: 'facts' }, refs.map(([name, value]) => [el('dt', { text: name }), el('dd', { class: 'mono', text: value })]))) : null);
}

function sourceRecord(observation) {
  if (!observation || !observation.record) return el('p', { class: 'empty', text: "The source record couldn't be loaded." });
  const record = observation.record;
  const amount = formatAmount(record);
  return el('div', {},
    el('dl', { class: 'facts' },
      el('dt', { text: 'Who' }), el('dd', { text: record.actor ? `${record.actor} (${plainText(record.actor_kind) || 'type not recorded'})` : 'Not recorded' }),
      el('dt', { text: 'What' }), el('dd', { text: `${record.operation || 'Not recorded'}${record.result ? `, ${plainText(record.result)}` : ''}${amount ? `, ${amount}` : ''}` }),
      el('dt', { text: 'Happened' }), el('dd', { text: formatTime(record.occurred_at) || (record.unread ? 'Unknown' : 'Not recorded') }),
      el('dt', { text: 'Received' }), el('dd', { text: formatTime(observation.received_at) || 'Not recorded' }),
      el('dt', { text: 'Record' }), el('dd', { class: 'mono', text: `${record.subject ? `${record.subject.org_id} / ${record.subject.source} / ` : ''}${observation.native_id}` }),
    ),
    agentNote(record),
    storedRecord(record),
  );
}

function storedRecord(record) {
  return el('details', { class: 'original' },
    el('summary', { id: 'stored-summary', text: 'Show stored record' }),
    el('pre', { id: 'stored-record', class: 'record', tabindex: '0', text: JSON.stringify(record, null, 2) }));
}


function findQueueEntry(caseId) {
  const queue = state.queue;
  if (!queue || !caseId) return null;
  const listed = queue.entries.find((entry) => entry.item.case_id === caseId);
  if (listed) return listed;
  const obligation = (queue.obligations || []).find((entry) => entry.case_id === caseId);
  return obligation ? queueEntry(caseFromObligation(obligation), obligation, queue.obligations) : null;
}

function closePreview() {
  document.getElementById('queue').classList.remove('previewing');
  savePlace({ previewing: false });
  focusSelectedRow();
}

function focusSelectedRow() {
  const rows = document.getElementById('queue-rows');
  const target = rows && (rows.querySelector('.q-row.selected') || rows.querySelector('.q-row'));
  if (target) target.focus();
  return Boolean(target) && document.activeElement === target;
}

// Selecting never redraws the list, so rows, scroll and focus stay put.
async function selectCase(caseId, { focus = null } = {}) {
  const queue = state.queue;
  const pane = document.getElementById('queue-preview');
  if (!queue || !pane) return;
  const entry = findQueueEntry(caseId);
  queue.selected = caseId;
  const load = ++queue.load;
  const rows = document.getElementById('queue-rows');
  for (const node of rows.querySelectorAll('.q-row')) {
    const on = node.dataset.caseId === caseId;
    node.classList.toggle('selected', on);
    node.setAttribute('aria-selected', String(on));
    node.tabIndex = on ? 0 : -1;
    if (on) node.scrollIntoView({ block: 'nearest' });
    if (on && focus === 'row') node.focus({ preventScroll: true });
  }
  if (!rows.querySelector('.q-row.selected') && rows.querySelector('.q-row')) rows.querySelector('.q-row').tabIndex = 0;
  savePlace({}, queueHash(queue.view, caseId));
  const away = document.getElementById('queue-away');
  away.hidden = !caseId || queue.entries.some((item) => item.item.case_id === caseId);
  if (!caseId) {
    pane.replaceChildren(el('p', { class: 'empty', text: queue.entries.length ? 'Select a case to preview it.' : 'Nothing to preview.' }));
    return;
  }
  if (!entry) {
    pane.replaceChildren(el('p', { class: 'empty', text: queue.obligations ? "That case isn't in this lab." : "That case isn't in this list, and its details couldn't be loaded. Refresh to try again." }));
    return;
  }
  const paint = (caseState) => {
    const inside = pane.contains(document.activeElement);
    const { key, caret } = inside ? typingPlace(pane) : { key: null, caret: null };
    const takeover = pane.dataset.caseId === caseId && pane.querySelector('#takeover') ? pane.querySelector('#takeover').open : false;
    const again = pane.dataset.caseId === caseId;
    const top = again ? pane.scrollTop : 0;
    const stored = again ? pane.querySelector('details.original') : null;
    const storedTop = stored ? stored.querySelector('pre').scrollTop : 0;
    const fresh = el('div', {}, queuePreview(findQueueEntry(caseId) || entry, queue.obligations, caseState));
    if (again && fresh.textContent === pane.textContent) return;
    pane.dataset.caseId = caseId;
    pane.replaceChildren(...fresh.childNodes);
    if (stored && stored.open && pane.querySelector('details.original')) {
      pane.querySelector('details.original').open = true;
      pane.querySelector('pre').scrollTop = storedTop;
    }
    pane.scrollTop = top;
    if (takeover && pane.querySelector('#takeover')) pane.querySelector('#takeover').open = true;
    if (inside && key) restoreFocus(pane, { key, caret });
  };
  queue.repaint = null;
  const known = queue.states.get(caseId);
  if (known) paint(known);
  else {
    pane.dataset.caseId = caseId;
    pane.scrollTop = 0;
    pane.replaceChildren(el('p', { class: 'empty', role: 'status', text: 'Loading case...' }));
    // Holding an arrow key should not send one request per row passed.
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (queue !== state.queue || load !== queue.load) return;
    let result = null;
    try { result = await api(`/api/v1/cases/${encodeURIComponent(caseId)}/state`); } catch { /* Shown as unknown. */ }
    if (queue !== state.queue || load !== queue.load || !pane.isConnected) return;
    if (result && result.ok) queue.states.set(caseId, result.data);
    paint(result && result.ok ? result.data : null);
  }
  queue.repaint = () => { paint(queue.states.get(caseId) || null); };
  if (focus === 'preview') {
    const title = document.getElementById('preview-title');
    if (title) title.focus({ preventScroll: true });
  }
}

function openPreview(caseId) {
  if (onePane()) {
    document.getElementById('queue').classList.add('previewing');
    savePlace({ previewing: true });
    void selectCase(caseId, { focus: 'preview' });
  } else void selectCase(caseId, { focus: 'row' });
}

function listKeys(event, pick, open) {
  if (event.altKey || event.ctrlKey || event.metaKey || !(event.target instanceof Element)) return;
  const node = event.target.closest('.q-row');
  if (!node) return;
  const nodes = [...event.currentTarget.querySelectorAll('.q-row')];
  const index = nodes.indexOf(node);
  const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: nodes.length - 1, PageDown: Math.min(index + 10, nodes.length - 1), PageUp: Math.max(index - 10, 0) }[event.key];
  if (next !== undefined) {
    event.preventDefault();
    if (nodes[next]) pick(nodes[next]);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    open(node);
  }
}

function queueKeys(event) {
  listKeys(event, (node) => { void selectCase(node.dataset.caseId, { focus: 'row' }); },
    (node) => { window.location.hash = `#/cases/${encodeURIComponent(node.dataset.caseId)}`; });
}

// Fits the list to this window. The width someone chose is kept, so a small window
// squeezes the list only while it is small. Returns the width in use.
function fitList() {
  const queue = document.getElementById('queue');
  const max = Math.max(LIST_MIN, queue.clientWidth - 440);
  const width = Math.round(Math.min(max, Math.max(LIST_MIN, state.queueWidth)));
  queue.style.setProperty('--list', `${width}px`);
  const divider = document.getElementById('queue-divider');
  divider.setAttribute('aria-valuenow', String(width));
  divider.setAttribute('aria-valuemax', String(max));
  return width;
}

function setListWidth(width) {
  state.queueWidth = width;
  state.queueWidth = fitList();
}

function queueDivider() {
  return el('div', {
    id: 'queue-divider', class: 'q-divider', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical',
    'aria-label': 'List width', 'aria-valuemin': String(LIST_MIN), 'aria-valuenow': String(state.queueWidth),
    title: 'Drag to resize. Double-click to reset.',
    onkeydown: (event) => {
      const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
      if (step) { event.preventDefault(); setListWidth(fitList() + step); }
    },
    ondblclick: () => { setListWidth(576); },
    onpointerdown: (event) => {
      const node = event.currentTarget;
      event.preventDefault();
      node.focus();
      node.setPointerCapture(event.pointerId);
      const left = document.getElementById('queue').getBoundingClientRect().left;
      const move = (moved) => { setListWidth(moved.clientX - left); };
      const stop = () => { node.removeEventListener('pointermove', move); };
      node.addEventListener('pointermove', move);
      node.addEventListener('pointerup', stop, { once: true });
      node.addEventListener('pointercancel', stop, { once: true });
    },
  });
}


// What this list couldn't read, and where that leaves the cases in it.
function queueUnread(queue) {
  const { view, entries, obligations } = queue;
  const workLost = view === 'zoltra' && !queue.handling;
  const allOpen = () => el('a', { id: 'queue-all', class: 'state-link', href: queueHash('open'), text: 'Show all open cases' });
  const node = (...parts) => el('p', { id: 'queue-unread', class: 'q-warn', role: 'status' }, parts);
  if (workLost) return node("Zoltra's open work couldn't be read, so this list can't show what she is handling. Refresh to try again. ", allOpen());
  if (!obligations) {
    const lost = "Protection and decisions couldn't be loaded. This list can't show what needs you. ";
    return view === 'needs' ? node(lost, 'Refresh to try again. ', allOpen())
      : node(lost, "ARES can't tell which cases are simulated, so none are left out. Refresh to try again.");
  }
  const cases = (count, one, many) => `${count} ${count === 1 ? `case ${one}` : `cases ${many}`}`;
  if (view === 'needs') {
    const unread = unreadIn(obligations);
    return unread ? node(`${cases(unread, "couldn't", "couldn't")} be read, so more may need you. Refresh to try again. `, allOpen()) : null;
  }
  const unread = entries.filter((entry) => !entry.obligation).length;
  const untyped = entries.filter((entry) => entry.obligation && entry.simulated === null).length;
  if (!unread && !untyped) return null;
  return node([unread ? `${cases(unread, "couldn't", "couldn't")} be read. Holds, decisions and type are unknown.` : '',
    untyped ? `${cases(untyped, 'has', 'have')} no source record, so the type is unknown.` : '',
    view === SIMULATED_VIEW ? 'Listed here because they may be simulated.' : 'They may be simulated.', 'Refresh to try again.'].filter(Boolean).join(' '));
}

function renderQueue(queue) {
  const needs = queue.needs === null ? '?' : needsCount(queue.needs, queue.obligations);
  const tabs = el('nav', { class: 'q-tabs', 'aria-label': 'Queue filters' }, QUEUE_VIEWS.map(([id, label]) => el('a', {
    id: `filter-${id}`, class: `q-tab${queue.view === id ? ' active' : ''}`, href: queueHash(id, queue.selected),
    'aria-current': queue.view === id ? 'true' : undefined,
    'aria-label': id === 'needs' ? (queue.needs === null ? 'Needs you, count unknown' : `Needs you, ${needs}`) : undefined,
    onclick: (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      if (parseHash().view === id) return;
      savePlace({ listY: 0 }, queueHash(id, state.queue ? state.queue.selected : null));
      void rerender();
    },
  }, label, id === 'needs' ? el('span', { id: 'queue-count', class: `q-count${queue.needs ? ' some' : ''}`, text: needs }) : null)));
  const unread = queue.entries.filter((entry) => entry.note === NOT_CHECKED).length;
  const rows = queue.entries.map((entry) => queueRow(entry, entry.item.case_id === queue.selected));
  return el('div', { id: 'queue', class: `queue${state.queuePreviewHidden ? ' list-only' : ''}` },
    el('section', { class: 'q-list', 'aria-labelledby': 'queue-title' },
      el('div', { class: 'q-tools' },
        el('h1', { id: 'queue-title', class: 'sr-only', tabindex: '-1', text: 'Queue' }), tabs,
        el('button', { id: 'preview-show', class: 'strip-button q-hide', type: 'button', text: 'Show preview', onclick: () => { togglePreview(); } })),
      queueUnread(queue),
      queue.view === 'zoltra' ? el('p', { id: 'queue-handling', class: 'q-warn', role: 'status', hidden: 'hidden' }) : null,
      handlingRest(queue),
      queue.left ? el('p', { id: 'queue-left', class: 'q-about' }, `${queue.left} simulated ${queue.left === 1 ? "case isn't" : "cases aren't"} listed here. `, queue.view === 'resolved' ? null : el('a', { id: 'queue-simulated', class: 'state-link', href: queueHash(SIMULATED_VIEW), text: 'Show simulated cases' })) : null,
      QUEUE_ABOUT[queue.view] && (queue.obligations || queue.view !== SIMULATED_VIEW) ? el('p', { id: 'queue-about', class: 'q-about', text: `${QUEUE_ABOUT[queue.view]}${unread ? ` ${unread} ${unread === 1 ? "case couldn't" : "cases couldn't"} be checked.` : ''}` }) : null,
      el('p', { id: 'queue-away', class: 'q-warn', hidden: 'hidden', text: "The case you're previewing isn't in this list. It stays open until you pick another." }),
      el('div', { class: 'q-head' }, queueOrder(false), ['Case', 'Owner', queue.view === 'zoltra' ? 'Zoltra' : queue.view === 'unreviewed' ? 'Review' : 'Protection', 'Age'].map((text) => el('span', { text }))),
      el('div', {
        id: 'queue-rows', class: 'q-rows', role: rows.length ? 'listbox' : undefined, 'aria-label': 'Cases, highest severity first, then oldest',
        onkeydown: queueKeys,
        onclick: (event) => {
          const node = event.target.closest('.q-row');
          if (node) openPreview(node.dataset.caseId);
        },
        ondblclick: (event) => {
          const node = event.target.closest('.q-row');
          if (node) window.location.hash = `#/cases/${encodeURIComponent(node.dataset.caseId)}`;
        },
      }, rows.length ? rows : el('p', { class: 'empty', text: queue.view === 'zoltra' && !queue.handling ? "Can't tell what Zoltra is handling right now." : queue.view === 'needs' ? (queue.obligations ? needsEmpty(queue.obligations) : "Can't tell what needs you right now.") : queue.noneOpen ? QUEUE_EMPTY.open : QUEUE_EMPTY[queue.view] })),
    ),
    queueDivider(),
    el('section', {
      id: 'queue-preview', class: 'q-preview', 'aria-label': 'Case preview',
      onkeydown: (event) => {
        if (event.key !== 'Escape' || state.overlay) return;
        event.preventDefault();
        if (onePane()) closePreview(); else focusSelectedRow();
      },
    }),
  );
}

async function renderQueueView(token) {
  const route = parseHash();
  const simulatedOnly = route.view === SIMULATED_VIEW;
  const deep = Boolean(QUEUE_ABOUT[route.view]) && !simulatedOnly;
  const listed = route.view === 'needs' || deep || simulatedOnly ? 'open' : route.view;
  const [result, obligationsResult, active] = await Promise.all([
    api(`/api/v1/queue?view=${encodeURIComponent(listed)}`), api('/api/v1/obligations').catch(() => ({ ok: false })),
    route.view === 'zoltra' ? readActive() : null,
  ]);
  if (token !== state.renderToken) return null;
  if (!result.ok || !result.data || !Array.isArray(result.data.items)) throw new Error(errorMessage(result, 'Queue could not be loaded.'));
  const { items } = result.data;
  const obligations = obligationsResult.ok && obligationsResult.data && Array.isArray(obligationsResult.data.obligations)
    ? withUnread(obligationsResult.data.obligations, [...items, ...((state.arrivals.data && state.arrivals.data.cases) || [])]) : null;
  const byCase = new Map((obligations || []).map((entry) => [entry.case_id, entry]));
  const needing = casesNeedingYou(obligations || []);
  let entries = route.view === 'needs' ? sortQueue(needing)
    : sortQueue(items.map((item) => queueEntry(item, byCase.get(item.case_id) || null, obligations))).filter((entry) => entry.simulated === null || entry.simulated === simulatedOnly);
  const left = route.view === 'needs' || simulatedOnly ? 0 : items.length - entries.length;
  const listedIds = new Set(entries.map((entry) => entry.item.case_id));
  const handling = active ? handlingOf(active, listedIds) : null;
  if (route.view === 'zoltra') {
    entries = handling ? entries.filter((entry) => handling.cases.has(entry.item.case_id)).map((entry) => ({ ...entry, note: workNote(handling.cases.get(entry.item.case_id)) })) : [];
  } else if (deep) {
    entries = await readEachCase(entries, token);
    if (token !== state.renderToken) return null;
  }
  // The selection is read again here because it can change while loading.
  const chosen = parseHash().selected;
  const selected = chosen || (entries.length && !onePane() ? entries[0].item.case_id : null);
  const queue = { view: route.view, entries, obligations, needs: obligations ? needing.length : null, selected, load: 0, states: new Map(), noneOpen: deep && items.length === left, left, handling, listed: listedIds, handlingAt: new Date(serverNow()).toISOString() };
  const node = renderQueue(queue);
  queue.node = node;
  return { node, after: () => {
    const arriving = !state.queue;
    state.queue = queue;
    fitList();
    const here = place();
    const previewing = onePane() && here && here.previewing;
    if (previewing) node.classList.add('previewing');
    void selectCase(selected, { focus: previewing && arriving ? 'preview' : null });
  } };
}

// ---------- New items ----------
// Reads the existing Shift data in the background and says what is new in one
// reserved control. The list, selection, focus and text on the page stay put.
const ARRIVALS_EVERY_MS = 30 * 1000;
const ARRIVALS_SHOWN = 6;
const SEEN_LIMIT = 5000;
const RECORDS_LISTED = 20;
const VISITS_KEY = 'ares.visits.v1';
const VISIT_KEY = 'ares.visit.v1';
const JOINED_VISIT = 'ares.visit.joined.v1';
const PERSON_KEY = 'ares.person.v1';
const NEEDS_BEHIND = 'New items need you. Refresh to list them.';

function seenOwner() {
  const me = state.me || state.lastMe;
  return `${encodeURIComponent(me.lab_id)}|${encodeURIComponent(me.principal_id)}`;
}

// ---------- Visits ----------
// What this person has seen, and when they were last here. Kept in this
// browser for each person, so every tab and the next visit share it. It holds
// IDs, times and the kind of each change, never what anyone typed. ARES has no server record of
// visits, so another browser starts from the last handoff or a first visit.
let visitsInMemory = null;

// The person whose page loaded last. If it is someone else, this tab's page
// may be running on their session.
function lastPerson(owner) {
  try {
    if (owner) localStorage.setItem(PERSON_KEY, owner);
    return localStorage.getItem(PERSON_KEY);
  } catch { return null; }
}

// Nothing is saved for a person until it is clear they are still signed in.
function unsureWho() {
  const { arrivals } = state;
  const last = lastPerson();
  if (last && last !== seenOwner()) arrivals.verify = true;
  return arrivals.verify;
}

function readVisits(owner = seenOwner()) {
  const empty = { seen: [], floor: null, visit: null, lastActive: null, recordsTo: '', waiting: {}, gap: null, notedAt: 0 };
  try {
    const kept = JSON.parse(localStorage.getItem(`${VISITS_KEY}|${owner}`));
    if (kept && Array.isArray(kept.seen)) return { ...empty, ...kept };
    return empty;
  } catch (error) {
    if (error instanceof SyntaxError) return empty;
    state.arrivals.blocked = true;
    return visitsInMemory || empty;
  }
}

function changeVisits(change, owner = seenOwner()) {
  const kept = readVisits(owner);
  change(kept);
  visitsInMemory = kept;
  try { localStorage.setItem(`${VISITS_KEY}|${owner}`, JSON.stringify(kept)); } catch { state.arrivals.blocked = true; }
  return kept;
}

function tabVisit(id) {
  try {
    if (id === null) sessionStorage.removeItem(VISIT_KEY);
    else if (id) sessionStorage.setItem(VISIT_KEY, id);
    return sessionStorage.getItem(VISIT_KEY);
  } catch { return null; }
}

// The visit this tab joined because another tab already had it open. It can be
// older than the sign-in, so the page says where it began.
function joinedVisit(id) {
  try {
    if (id) sessionStorage.setItem(JOINED_VISIT, id);
    return sessionStorage.getItem(JOINED_VISIT);
  } catch { return null; }
}

// A visit lasts until sign-out, the end of the session, or the last tab
// closing. Every open tab holds a shared lock, which is how a new tab knows.
async function startVisit() {
  const { arrivals } = state;
  const lock = `${VISITS_KEY}|${seenOwner()}`;
  let running = null;
  const begin = () => { running = running || setUp(); return running; };
  const setUp = async () => {
    const mine = tabVisit();
    let open = false;
    if (navigator.locks) {
      try { open = (await navigator.locks.query()).held.some((entry) => entry.name === lock); } catch { /* Only this tab is known. */ }
    }
    let began = false;
    const kept = changeVisits((data) => {
      if (data.visit && !data.visit.ended && (open || data.visit.id === mine)) return;
      began = true;
      data.visit = { id: requestId(), startedAt: serverNow(), prior: data.lastActive };
      data.lastActive = serverNow();
    });
    lastPerson(seenOwner());
    arrivals.verify = false;
    arrivals.visit = kept.visit;
    arrivals.floor = kept.floor;
    arrivals.gap = kept.gap;
    for (const key of kept.seen) arrivals.seen.add(key);
    if (!began && kept.visit.id !== mine) joinedVisit(kept.visit.id);
    tabVisit(kept.visit.id);
    if (navigator.locks && !arrivals.holding) {
      arrivals.holding = true;
      await new Promise((resolve) => {
        navigator.locks.request(lock, { mode: 'shared' }, () => { resolve(); return new Promise(() => {}); }).catch(resolve);
      });
    }
  };
  if (navigator.locks) {
    // One tab at a time, but never wait on another tab for long.
    await Promise.race([
      navigator.locks.request(`${lock}|start`, begin).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
  await begin();
}

// Without an id, whichever visit is open ends. A late answer may only end the
// visit it belongs to.
function endVisit(id) {
  const owner = state.me || state.lastMe ? seenOwner() : lastPerson();
  if (owner) changeVisits((data) => { if (data.visit && (!id || data.visit.id === id)) data.visit.ended = true; }, owner);
  tabVisit(null);
}

function noteActive() {
  const { arrivals } = state;
  if (state.me && arrivals.visit && !arrivals.failed && !unsureWho()) changeVisits((data) => { data.lastActive = serverNow(); });
}

// Another tab opened a case, marked items seen, began a visit or ended one.
function syncVisits() {
  const { arrivals } = state;
  if (!state.me || !arrivals.visit) return;
  const kept = readVisits();
  for (const key of kept.seen) arrivals.seen.add(key);
  if (kept.floor) arrivals.floor = kept.floor;
  arrivals.gap = kept.gap;
  if (kept.visit && kept.visit.ended) {
    arrivals.failed = 'session';
    arrivals.verify = true;
  } else if (kept.visit && kept.visit.id !== arrivals.visit.id) {
    arrivals.verify = true;
    if (document.visibilityState === 'visible') void checkArrivals();
  } else if (kept.visit) arrivals.visit = kept.visit;
  arrivals.items = arrivals.items.filter((entry) => unseenKeys(entry).length);
  paintArrivals();
}

// The last handoff this person acknowledged before the visit began.
async function readHandoff() {
  const { arrivals } = state;
  const { id, startedAt } = arrivals.visit;
  let result = null;
  try { result = await api('/api/v1/handoffs', { quiet: true }); } catch { /* Tried again on the next check. */ }
  if (!state.me || arrivals.visit.id !== id) return;
  const list = result && result.ok && result.data && Array.isArray(result.data.handoffs) ? result.data.handoffs : null;
  arrivals.handoffFailed = !list;
  if (!list) return;
  const last = list.filter((handoff) => handoff.acknowledgement && handoff.acknowledgement.acknowledged_by === state.me.principal_id
    && Date.parse(handoff.acknowledgement.acknowledged_at) <= startedAt)
    .sort((a, b) => Date.parse(a.acknowledgement.acknowledged_at) - Date.parse(b.acknowledgement.acknowledged_at)).at(-1);
  arrivals.visit.handoffAt = last ? Date.parse(last.acknowledgement.acknowledged_at) : null;
  arrivals.visit.handoffWritten = last ? last.created_at : null;
  const { handoffAt, handoffWritten } = arrivals.visit;
  changeVisits((data) => { if (data.visit && data.visit.id === id) Object.assign(data.visit, { handoffAt, handoffWritten }); });
}

// Where "new" begins for work this browser has never listed. After that the
// seen list carries on from visit to visit.
function setFloor(data) {
  const { arrivals } = state;
  if (arrivals.floor) return;
  const { handoffAt, handoffWritten } = arrivals.visit;
  const first = (times) => times.slice().sort()[0] || '';
  // A handoff lists the open cases at the moment it was written, not when it
  // was acknowledged, and it never lists unclaimed records.
  const shown = arrivals.shownFloor || {};
  const floor = {
    cases: handoffWritten || shown.cases || first(data.obligations.map((entry) => entry.opened_at)),
    records: shown.records ?? first(data.unclaimed.map((record) => record.received_at)),
    handoff: Boolean(handoffWritten),
  };
  arrivals.shownFloor = floor;
  if (handoffAt === undefined) return;
  arrivals.floor = changeVisits((kept) => { kept.floor = kept.floor || floor; }).floor;
}

function intervalStart() {
  const { visit } = state.arrivals;
  return visit ? Math.max(visit.prior || 0, visit.handoffAt || 0) : 0;
}

function intervalText() {
  const { arrivals } = state;
  const { visit } = arrivals;
  if (arrivals.blocked) return "This browser is blocking storage, so ARES can't tell when you were last here.";
  if (!visit || (visit.handoffAt === undefined && !arrivals.handoffFailed)) return 'Checking when you were last here.';
  const at = (time) => formatTime(new Date(time).toISOString());
  const { prior, handoffAt } = visit;
  const where = joinedVisit() === visit.id ? ' in another ARES tab' : '';
  const started = `This visit started ${at(visit.startedAt)}${where}.`;
  const recordsFrom = (arrivals.floor || arrivals.shownFloor || {}).records;
  const missing = arrivals.handoffFailed ? " Handoffs couldn't be checked." : '';
  if (handoffAt && handoffAt >= (prior || 0)) return `Since you acknowledged a handoff, ${at(handoffAt)}. ${started}${prior ? '' : ` It is your first in this browser.${recordsFrom ? ` It covers unclaimed records since ${formatTime(recordsFrom)}.` : ''}`}`;
  if (prior) return `Since your last visit in this browser, which ended ${at(prior)}. ${started}${missing}`;
  const floor = arrivals.floor || arrivals.shownFloor;
  const from = floor ? [floor.cases ? `cases since ${formatTime(floor.cases)}` : '', floor.records ? `unclaimed records since ${formatTime(floor.records)}` : ''].filter(Boolean).join(' and ') : '';
  return `First visit in this browser, started ${at(visit.startedAt)}${where}.${from ? ` It covers ${from}.` : ''}${missing}`;
}

// Unseen work from before this visit's interval began is carried over, not new.
function carriedOver() {
  const { arrivals } = state;
  const start = intervalStart() || (arrivals.visit ? arrivals.visit.startedAt : 0);
  return arrivals.items.filter((entry) => unseenKeys(entry).every((key) => Date.parse(entry.at[key]) < start));
}

function unseenText() {
  const { arrivals } = state;
  if (arrivals.failed) return "Can't check for unseen work right now.";
  if (!arrivals.checkedAt) return 'Checking for unseen work.';
  const count = arrivals.items.length;
  const more = arrivals.gap ? ` ${gapText()}` : '';
  if (!count) return `No unseen items.${(arrivals.floor || arrivals.shownFloor || {}).handoff ? ' Routine cases from before your first handoff here are not counted.' : ''}${more}`;
  const older = carriedOver().length;
  return `${count - older} new since then, ${older} older ${older === 1 ? 'item' : 'items'} you haven't seen.${more}`;
}

function paintInterval() {
  const node = document.getElementById('shift-interval');
  if (!node) return;
  node.textContent = intervalText();
  document.getElementById('shift-unseen').textContent = unseenText();
}

// One entry per case, or per record that has no case. The keys name each
// change, so a change is announced once and not on every check.
function newsOf(obligations, unclaimed) {
  const cases = obligations.filter((obligation) => !isSimulated(obligation)).map((obligation) => {
    const item = caseFromObligation(obligation);
    const protection = protectionOf(obligation, obligations);
    const need = needOf(obligation, protection);
    const { action } = protection;
    const conflict = protection.conflict || (action && action.recheck && action.recheck.conflict) || {};
    const at = {};
    if (protection.kind === 'lapsed' || protection.kind === 'peer') {
      at[`${protection.kind}|${item.case_id}|${action.action_id}|${conflict.kind}|${conflict.appeared_at}`] = conflict.observed_at;
    } else if (protection.stuck) {
      const last = protection.others.filter((entry) => resultUnknown(entry, obligation.native_invoice_id)).at(-1) || action;
      at[`stuck|${item.case_id}|${last && last.action_id}`] = last && last.updated_at;
    }
    for (const waiting of waitingForMe(obligation)) at[`decision|${waiting.action_id}|${waiting.revision}`] = (waiting.requested && waiting.requested.at) || waiting.created_at;
    if (item.status === 'open' && item.owner !== state.me.principal_id) at[`case|${item.case_id}`] = item.opened_at;
    return { caseId: item.case_id, item, obligation, protection, need, keys: Object.keys(at), at };
  }).filter((entry) => entry.keys.length);
  const records = unclaimed.map((record) => ({ caseId: null, record, need: null, keys: [`record|${record.ref}`], at: { [`record|${record.ref}`]: record.received_at } }));
  return [...cases, ...records];
}

// Work that needs someone stays unseen however old it is. Other cases and
// records count from where this browser began.
function unseenKeys(entry) {
  const { seen, floor, shownFloor } = state.arrivals;
  const from = floor || shownFloor || { cases: '', records: '' };
  return entry.keys.filter((key) => !seen.has(key)
    && !(key.startsWith('case|') && entry.at[key] < from.cases)
    && !(key.startsWith('record|') && entry.at[key] < from.records));
}

function storeSeen() {
  const { arrivals } = state;
  if (unsureWho()) return;
  const kept = changeVisits((data) => { data.seen = [...new Set([...data.seen, ...arrivals.seen])].slice(-SEEN_LIMIT); });
  for (const key of kept.seen) arrivals.seen.add(key);
}

function markSeen(entries) {
  const { arrivals } = state;
  for (const entry of entries) for (const key of entry.keys) arrivals.seen.add(key);
  arrivals.items = arrivals.items.filter((entry) => unseenKeys(entry).length);
  storeSeen();
  paintArrivals();
}

// A check already on its way may have been answered before the change, so it is dropped.
function recount() {
  const { arrivals } = state;
  if (arrivals.run) { arrivals.run.control.abort(); arrivals.run = null; }
  void checkArrivals();
}

// Refresh reads the counts as well as the page. The counts are asked for first, so
// the page being loaded keeps its own newer list.
function refreshAll() {
  const { arrivals } = state;
  state.status.at = null;
  recount();
  const asked = arrivals.asks;
  // The page can finish first. Until the counts answer, the old ones say so.
  setTimeout(() => {
    if (!arrivals.run || arrivals.askUsed >= asked) return;
    arrivals.behind = asked;
    paintStatus();
  }, 400);
  void rerender();
}

// The count in the strip. An old one never reads as the current one.
function needsWords(count, unread, obligations) {
  const { arrivals } = state;
  const words = `${needsCount(count, obligations)} ${count === 1 && !unread ? 'needs' : 'need'} you`;
  if (arrivals.failed) return `At ${new Date(arrivals.checkedAt).toISOString().slice(11, 16)} UTC: ${words}`;
  return arrivals.behind > arrivals.askUsed ? `${words}, checking` : words;
}

async function checkArrivals() {
  const { arrivals } = state;
  if (!state.me || !arrivals.visit) return;
  if (arrivals.run) {
    // No answer since the last check. Say so, and ask again.
    if (performance.now() - arrivals.run.at < ARRIVALS_EVERY_MS / 2) return;
    arrivals.run.control.abort();
    arrivals.askUsed = Math.max(arrivals.askUsed, arrivals.run.ask.nth);
    arrivals.failed = 'check';
    paintArrivals();
  }
  const run = { control: new AbortController(), at: performance.now(), ask: nextAsk(), token: state.renderToken };
  arrivals.run = run;
  const who = seenOwner();
  let result = null;
  try { result = await api('/api/v1/shift', { quiet: true, signal: run.control.signal }); } catch { /* Shown as a failed check. */ }
  if (arrivals.run !== run) return;
  if (!state.me || seenOwner() !== who) { arrivals.run = null; return; }
  const data = result && result.ok ? result.data : null;
  if (!data || !Array.isArray(data.obligations) || !Array.isArray(data.unclaimed)) {
    arrivals.run = null;
    // Shift can answer a later question first. This older failure says nothing about that.
    if (run.ask.nth < arrivals.askUsed && !(result && result.status === 401)) return;
    // A page answer asked for before this failure can't undo it.
    arrivals.askUsed = Math.max(arrivals.askUsed, run.ask.nth);
    arrivals.failed = result && result.status === 401 ? 'session' : 'check';
    if (arrivals.failed === 'session') {
      arrivals.verify = true;
      endVisit(arrivals.visit.id);
    }
    paintArrivals();
    return;
  }
  if (unsureWho()) {
    const same = await samePerson();
    if (arrivals.run !== run) return;
    if (!same) {
      arrivals.run = null;
      if (arrivals.failed !== 'session') arrivals.failed = 'check';
      paintArrivals();
      return;
    }
    await startVisit();
  }
  // News does not wait long for the handoff list.
  let handoff = null;
  if (arrivals.visit.handoffAt === undefined) {
    handoff = readHandoff();
    await Promise.race([handoff, new Promise((resolve) => setTimeout(resolve, 1500))]);
  }
  if (arrivals.run !== run) return;
  arrivals.run = null;
  if (!state.me || seenOwner() !== who) return;
  const used = takeNews(data, run.ask);
  if (!used) moveFloor();
  // A late handoff only changes where "new" begins. It says nothing about
  // whether the checks since then worked.
  if (handoff && arrivals.visit.handoffAt === undefined) void handoff.then(moveFloor);
  if (!used) return;
  // A page loaded after this check was sent is newer than its answer.
  if (run.token === state.renderToken) updatePageInPlace(withUnread(data.obligations, data.cases));
  paintArrivals();
}

function nextAsk() {
  state.arrivals.asks += 1;
  return { nth: state.arrivals.asks, at: Date.now() };
}

function moveFloor() {
  const { data } = state.arrivals;
  if (!state.me || !data || unsureWho()) return;
  setFloor(data);
  listNews(data);
  paintArrivals();
}

function listNews(data) {
  const { arrivals } = state;
  arrivals.items = newsOf(data.obligations, data.unclaimed)
    .filter((entry) => unseenKeys(entry).length)
    .sort((a, b) => (a.need ? a.need.rank : a.caseId ? 8 : 9) - (b.need ? b.need.rank : b.caseId ? 8 : 9));
}

// The server lists only the newest 20 unclaimed records, so one can drop off
// the list before anyone here has seen it. `waiting` holds the listed records
// not seen yet. A gap is a stretch of time that may hold records like that.
function noteRecords({ unclaimed, cases, generated_at: answeredAt }, askedAt) {
  if (unsureWho()) return;
  const listed = new Map(unclaimed.map((record) => [record.ref, record.received_at]));
  const times = [...listed.values()].sort();
  const oldest = times[0] || '';
  const newest = times.at(-1) || '';
  const full = unclaimed.length >= RECORDS_LISTED;
  const claimed = new Set((Array.isArray(cases) ? cases : []).flatMap((entry) => entry.evidence_refs || []));
  state.arrivals.gap = changeVisits((kept) => {
    // Another tab has already noted a newer answer.
    if (kept.notedAt > askedAt && kept.notedAt <= Date.now()) return;
    const seen = new Set([...kept.seen, ...state.arrivals.seen]);
    const missed = Object.entries(kept.waiting)
      .filter(([ref, at]) => full && at <= oldest && !listed.has(ref) && !claimed.has(ref) && !seen.has(`record|${ref}`))
      .map(([, at]) => at);
    if (full && kept.recordsTo && oldest > kept.recordsTo) missed.push(kept.recordsTo);
    if (missed.length) kept.gap = { from: [...missed, ...(kept.gap ? [kept.gap.from] : [])].sort()[0], to: oldest };
    // The list reaches back over the whole gap again, so nothing is hidden.
    else if (kept.gap && (!full || oldest < kept.gap.from)) kept.gap = null;
    kept.waiting = Object.fromEntries([...listed].filter(([ref]) => !seen.has(`record|${ref}`)));
    if (newest > kept.recordsTo) kept.recordsTo = newest;
    // An empty list is a known point too: nothing was waiting at that time.
    if (!kept.recordsTo) kept.recordsTo = answeredAt || '';
    kept.notedAt = askedAt;
  }).gap;
}

function gapText() {
  const { gap } = state.arrivals;
  return gap ? `Unclaimed records from between ${formatTime(gap.from)} and ${formatTime(gap.to)} may be waiting that you haven't seen. ARES lists only the newest ${RECORDS_LISTED}.` : '';
}

// Takes one Shift answer. An answer asked for before the one already used is
// out of date.
function takeNews(data, ask) {
  const { arrivals } = state;
  if (ask.nth < arrivals.askUsed) return false;
  arrivals.askUsed = ask.nth;
  arrivals.data = data;
  arrivals.failed = null;
  arrivals.checkedAt = serverNow();
  setFloor(data);
  noteRecords(data, ask.at);
  // A case of yours is not news, even if a colleague takes it later.
  for (const entry of data.obligations) if (entry.owner === state.me.principal_id) arrivals.seen.add(`case|${entry.case_id}`);
  storeSeen();
  if (document.visibilityState === 'visible') noteActive();
  listNews(data);
  return true;
}

// After signing in again, this page is only good for the same person.
async function samePerson() {
  let me = null;
  try { me = await api('/api/v1/me', { quiet: true }); } catch { /* Checked again next time. */ }
  if (!me || !me.ok || !state.me) return false;
  if (me.data.principal_id === state.me.principal_id && me.data.lab_id === state.me.lab_id) return true;
  window.location.reload();
  return false;
}

// What is already on screen shows its latest state. Nothing is added, removed
// or moved until the analyst refreshes.
function updatePageInPlace(obligations) {
  if (document.getElementById('view').getAttribute('aria-busy') === 'true') return;
  const needing = casesNeedingYou(obligations).map(({ item, need }) => `${item.case_id} ${need.label}`).sort();
  const shift = document.getElementById('shift-needs');
  if (shift) {
    const changed = shift.dataset.cases !== needing.join();
    const shown = shift.dataset.cases ? shift.dataset.cases.split(',').length : 0;
    shift.querySelector('.section-head span').textContent = changed ? `${needsCount(needing.length, obligations)} now. Refresh to update this list.` : needsCount(shown, obligations);
    const empty = shift.querySelector('.empty');
    if (empty) empty.textContent = needing.length ? NEEDS_BEHIND : needsEmpty(obligations);
  }
  const queue = state.queue;
  const rows = document.getElementById('queue-rows');
  if (!queue || !queue.obligations || !rows) return;
  const byCase = new Map(obligations.map((entry) => [entry.case_id, entry]));
  queue.obligations = obligations;
  queue.needs = needing.length;
  const count = document.getElementById('queue-count');
  count.textContent = needsCount(needing.length, obligations);
  count.classList.toggle('some', needing.length > 0);
  document.getElementById('filter-needs').setAttribute('aria-label', `Needs you, ${needsCount(needing.length, obligations)}`);
  const empty = rows.querySelector('.empty');
  if (empty && queue.view === 'needs') empty.textContent = needing.length ? NEEDS_BEHIND : needsEmpty(obligations);
  queue.entries = queue.entries.map((entry) => {
    const latest = byCase.get(entry.item.case_id);
    return latest ? { ...queueEntry(latest.unread ? entry.item : caseFromObligation(latest), latest, obligations), note: entry.note } : entry;
  });
  const [was, now] = [document.getElementById('queue-unread'), queueUnread(queue)];
  if (was && now) was.replaceWith(now); else if (was) was.remove(); else if (now) document.querySelector('.q-tools').after(now);
  repaintRows(queue);
  const order = document.getElementById('queue-order');
  const moved = sortQueue(queue.entries).some((entry, index) => entry !== queue.entries[index]);
  if (order && moved !== (order.tagName === 'BUTTON')) order.replaceWith(queueOrder(moved));
  if (queue.repaint) queue.repaint();
}

function repaintRows(queue) {
  const label = (node) => node.getAttribute('aria-label').replace(/ Age [^.]*\./, '');
  for (const entry of queue.entries) {
    const node = document.getElementById(`row-${entry.item.case_id}`);
    if (!node) continue;
    const fresh = queueRow(entry, node.classList.contains('selected'));
    if (label(fresh) === label(node)) continue;
    node.setAttribute('aria-label', fresh.getAttribute('aria-label'));
    node.replaceChildren(...fresh.childNodes);
  }
}

// Clears only what the page that was just drawn could show.
function showedNews(route, opened) {
  const { arrivals } = state;
  // A tab opened in the background has not been looked at yet.
  if (document.visibilityState !== 'visible') { if (opened) arrivals.opening = route.id; return; }
  const asked = arrivals.opening;
  arrivals.opening = null;
  if (route.name === 'case' && (opened || asked === route.id) && state.allObligations) {
    markSeen(newsOf(state.allObligations, []).filter((entry) => entry.caseId === route.id));
  }
  if (route.name === 'shift' && asked === 'records' && state.shiftRecords) markSeen(newsOf([], state.shiftRecords));
  paintArrivals();
}

function arrivalsLabel() {
  const { arrivals } = state;
  const count = arrivals.items.length;
  const needing = arrivals.items.filter((entry) => entry.need).length;
  if (arrivals.failed === 'session') return 'Your session ended';
  if (arrivals.failed) return needing ? `${needing} ${needing === 1 ? 'needs' : 'need'} you, can't check` : "Can't check new items";
  if (!arrivals.checkedAt) return 'Checking for new items';
  if (!count) return arrivals.gap ? 'There may be more records' : 'No new items';
  const older = carriedOver().length;
  if (older) {
    const parts = [count > older ? `${count - older} new` : '', `${older} older unseen`, needing ? `${needing} ${needing === 1 ? 'needs' : 'need'} you` : ''];
    return parts.filter(Boolean).join(', ');
  }
  if (!needing) return `${count} new ${count === 1 ? 'item' : 'items'}`;
  return count > needing ? `${count} new, ${needing} ${needing === 1 ? 'needs' : 'need'} you`
    : `${needing} new ${needing === 1 ? 'item needs' : 'items need'} you`;
}

function openArrival(entry, event) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
  const target = event.currentTarget.getAttribute('href');
  state.arrivals.opening = entry.caseId || 'records';
  closeArrivals(false);
  if (target !== window.location.hash) return;
  // Already on this page: bring it up to date and go back to the same spot.
  event.preventDefault();
  returnToWork();
  void rerender();
}

function arrivalRow(entry) {
  const route = parseHash();
  const { item, obligation, protection, need } = entry;
  const here = route.name === 'case' && route.id === entry.caseId;
  const step = need ? nextStep(item, obligation, protection) : '';
  return el('div', { class: 'arrivals-item' },
    el('p', { class: 'row-title', text: `${need ? need.label : 'New case'}: ${item.scope.native_invoice_id}` }),
    el('p', { class: 'row-sub', text: `${here ? 'The case on this page' : `Case ${item.case_id.slice(0, 8)}`} · ${item.scope.org_id} · owner ${item.owner_display_name}` }),
    need ? el('p', { text: need.text }) : null,
    step && step !== need.text ? el('p', { class: 'row-sub', text: step }) : null,
    el('a', {
      id: `arrival-${item.case_id}`, class: 'button secondary', href: `#/cases/${encodeURIComponent(item.case_id)}`,
      'aria-label': `${here ? 'Update this page' : 'Open case'}, ${item.scope.native_invoice_id}`,
      text: here ? 'Update this page' : 'Open case', onclick: (event) => { openArrival(entry, event); },
    }));
}

function arrivalsPanel() {
  const { arrivals } = state;
  const cases = arrivals.items.filter((entry) => entry.caseId);
  const records = arrivals.items.filter((entry) => !entry.caseId);
  const checked = arrivals.checkedAt ? `Last checked ${new Date(arrivals.checkedAt).toISOString().slice(11, 19)} UTC.` : 'Not checked yet.';
  return [
    arrivals.failed ? el('div', { class: 'arrivals-item' },
      el('p', { text: arrivals.failed === 'session' ? 'Sign in again in a new tab, then come back here. This page and your text stay as they are.' : `The last check failed, so there may be items that aren't shown here. ${checked}` }),
      arrivals.failed === 'session' ? el('a', { id: 'arrivals-sign-in', class: 'button secondary', href: '/auth/start?return_to=%2Fshift', target: '_blank', rel: 'noopener', text: 'Sign in (new tab)' }) : null) : null,
    ...cases.slice(0, ARRIVALS_SHOWN).map(arrivalRow),
    cases.length > ARRIVALS_SHOWN ? el('div', { class: 'arrivals-item' }, el('p', { text: `${cases.length - ARRIVALS_SHOWN} more. Refresh the queue to see them all.` })) : null,
    records.length ? el('div', { class: 'arrivals-item' },
      el('p', { class: 'row-title', text: `${records.length >= RECORDS_LISTED ? `At least ${RECORDS_LISTED}` : records.length} new ${records.length === 1 ? 'record' : 'records'} with no case` }),
      el('p', { class: 'row-sub', text: `Latest: ${records[0].record.native_invoice_id}, ${records[0].record.org_id}.${records.length >= RECORDS_LISTED ? ` Shift lists only the newest ${RECORDS_LISTED}, so there may be more.` : ''}` }),
      el('a', { id: 'arrival-records', class: 'button secondary', href: '#/shift', text: 'See on Shift', onclick: (event) => { openArrival(records[0], event); } })) : null,
    arrivals.gap ? el('div', { class: 'arrivals-item' },
      el('p', { class: 'row-title', text: 'There may be more records' }),
      el('p', { text: `${gapText()} You can look for them in Hunt.` }),
      el('button', {
        id: 'arrivals-gap', class: 'button secondary', type: 'button', text: 'I have checked these',
        onclick: () => {
          if (!unsureWho()) changeVisits((kept) => { kept.gap = null; });
          arrivals.gap = null;
          paintArrivals();
        },
      })) : null,
    !arrivals.items.length && !arrivals.failed && !arrivals.gap ? el('div', { class: 'arrivals-item' }, el('p', { text: `Nothing new. ${checked}` })) : null,
    el('div', { class: 'arrivals-foot' },
      el('button', { id: 'arrivals-close', class: 'button secondary', type: 'button', text: 'Back to your work', onclick: () => { closeArrivals(true); } }),
      arrivals.items.length ? el('button', {
        id: 'arrivals-clear', class: 'button secondary', type: 'button', text: 'Mark all as seen',
        onclick: () => { markSeen(state.arrivals.items); closeArrivals(true); },
      }) : null),
  ].filter(Boolean);
}

function paintArrivals() {
  const { arrivals } = state;
  const button = document.getElementById('arrivals');
  const panel = document.getElementById('arrivals-panel');
  const label = arrivalsLabel();
  const needing = arrivals.items.filter((entry) => entry.need);
  button.textContent = label;
  // A phone has no room for both halves. The strip beside it already has the count.
  const [count, cant] = arrivals.failed ? label.split(', ') : [];
  if (cant) button.replaceChildren(el('span', { class: 'arrivals-count', text: `${count}, ` }), el('span', { class: 'arrivals-cant', text: cant }));
  button.title = `${label} (F8)`;
  button.classList.toggle('some', (needing.length > 0 || arrivals.items.length > carriedOver().length || Boolean(arrivals.gap)) && !arrivals.failed);
  button.classList.toggle('lapsed', needing.some((entry) => entry.need.rank === 0) && !arrivals.failed);
  button.classList.toggle('failed', Boolean(arrivals.failed));
  button.setAttribute('aria-expanded', String(arrivals.open));
  panel.hidden = !arrivals.open;
  paintInterval();
  paintStatus();
  // Speak once for each thing that is new, and once when checks start failing.
  const unseen = new Set(arrivals.items.flatMap((entry) => unseenKeys(entry)));
  if (arrivals.failed) unseen.add(`failed|${arrivals.failed}`);
  else if (arrivals.gap) unseen.add(`gap|${arrivals.gap.to}`);
  // Otherwise words that are no longer true are cleared. That says nothing aloud,
  // and the button beside them has the current count.
  const live = document.getElementById('arrivals-live');
  if ([...unseen].some((key) => !arrivals.said.has(key))) live.textContent = `${label}.`;
  else if (!unseen.size || live.textContent !== `${label}.`) live.textContent = '';
  // A failed check has not shown that anything went away.
  arrivals.said = arrivals.failed ? new Set([...arrivals.said, ...unseen]) : unseen;
  if (!arrivals.open) { panel.replaceChildren(); return; }
  const fresh = el('div', {}, arrivalsPanel());
  if (fresh.textContent === panel.textContent) return;
  const focused = panel.contains(document.activeElement) ? document.activeElement.id : null;
  const top = panel.scrollTop;
  panel.replaceChildren(...fresh.childNodes);
  panel.scrollTop = top;
  if (focused) (document.getElementById(focused) || document.getElementById('arrivals-close')).focus({ preventScroll: true });
}

function returnToWork() {
  const message = state.overlay && state.arrivals.overlayCaret ? document.querySelector('#conversation-overlay textarea') : null;
  if (message) {
    message.focus({ preventScroll: true });
    message.setSelectionRange(...state.arrivals.overlayCaret);
    return true;
  }
  const here = place() || {};
  return restoreFocus(document.getElementById('view'), { key: here.focus || null, caret: here.caret || null });
}

// The conversation sits outside the page, so its caret is kept separately.
function noteOverlayCaret(node = document.activeElement) {
  if (node && node.matches('#conversation-overlay textarea')) state.arrivals.overlayCaret = [node.selectionStart, node.selectionEnd];
  else if (node && node.closest('#view')) state.arrivals.overlayCaret = null;
}

function closeArrivals(back) {
  if (!state.arrivals.open) return;
  state.arrivals.open = false;
  paintArrivals();
  if (back && !returnToWork()) document.getElementById('arrivals').focus();
}

function watchArrivals() {
  const button = document.getElementById('arrivals');
  const panel = document.getElementById('arrivals-panel');
  const toggle = () => {
    if (state.arrivals.open) { closeArrivals(true); return; }
    state.arrivals.open = true;
    paintArrivals();
    const first = panel.querySelector('a, button');
    if (first) first.focus({ preventScroll: true });
  };
  button.addEventListener('click', toggle);
  // Works while typing, so nobody has to tab out of a draft to look.
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'F8' || event.repeat || !state.me) return;
    event.preventDefault();
    noteOverlayCaret();
    toggle();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeArrivals(true);
  });
  panel.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !panel.contains(event.relatedTarget) && event.relatedTarget !== button) closeArrivals(false);
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Tab') noteOverlayCaret(); }, { capture: true });
  document.addEventListener('focusout', (event) => { if (event.target !== document.activeElement) noteOverlayCaret(event.target); });
  document.addEventListener('pointerdown', (event) => {
    noteOverlayCaret();
    if (state.arrivals.open && !panel.contains(event.target) && !button.contains(event.target)) closeArrivals(false);
  });
  setInterval(() => { if (document.visibilityState === 'visible') { void checkArrivals(); void checkNewer(); void readStatus(); } }, ARRIVALS_EVERY_MS);
  // A hidden tab stops asking, then catches up when it is shown again.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { noteActive(); return; }
    if (state.me && state.arrivals.opening) showedNews(parseHash(), false);
    void checkArrivals();
    void readStatus();
    void checkNewer();
  });
  window.addEventListener('pagehide', () => { if (document.visibilityState === 'visible') noteActive(); });
  window.addEventListener('storage', (event) => { if (state.me && [PERSON_KEY, `${VISITS_KEY}|${seenOwner()}`].includes(event.key)) syncVisits(); });
}

// The server uses the approval recorded last, whichever version of the invoice it is for.
function laterApproval(candidate, current) {
  if (!current) return true;
  const [a, b] = [Date.parse(candidate.recorded_at) || 0, Date.parse(current.recorded_at) || 0];
  return a === b ? String(candidate.approval_ref) > String(current.approval_ref) : a > b;
}

function latestInvoiceApproval(approvals, orgId, invoice) {
  let best = null;
  for (const entry of Array.isArray(approvals) ? approvals : []) {
    if (!entry.evidence || !entry.decision || entry.org_id !== orgId || entry.evidence.invoice_name !== invoice) continue;
    if (laterApproval(entry, best)) best = entry;
  }
  return best;
}

// ---------- Whether a hold can be requested ----------
// The server refuses a second hold on an invoice, from any case, until the first
// was refused, declined or proven released. The page shows what is in the way, and
// reads this again just before sending.
// Proven means the same here as on the server: Finance took this hold off, or a
// confirmed release through ARES names it, or the newest check of an edited invoice
// found it off hold. A paid invoice proves none of these.
function holdFreed(action, invoice, actions) {
  const { conflict } = action.recheck || {};
  if (action.status === 'needs_investigation' && conflict && conflict.kind === 'released_by_finance'
    && (conflict.current_readback || {}).name === invoice) return true;
  if (editedCleared(action, invoice)) return true;
  return actions.some((entry) => wasReleased(entry, invoice) && entry.status === 'executed'
    && entry.request.hold_action_id === action.action_id && Boolean(entry.release) && entry.release.confirmed === true);
}

function holdsOn(invoice, orgId, all) {
  const cases = (all || []).filter((entry) => entry.org_id === orgId);
  const actions = cases.flatMap((entry) => entry.actions || []);
  return cases.flatMap((entry) => {
    const holds = (entry.actions || []).filter((action) => isHold(action) && holdNames(action).includes(invoice));
    if (!holds.length) return [];
    const found = holds.filter((action) => action.status === 'awaiting_decision').map((action) => ({ kind: 'waiting', action, caseId: entry.case_id }));
    const protection = protectionOf({ ...entry, native_invoice_id: invoice }, all);
    const read = editedRead(protection.finder, invoice) || (protection.conflict || {}).current_readback;
    const freed = Boolean(protection.action) && holdFreed(protection.action, invoice, actions);
    if (protection.kind === 'unknown') found.push({ kind: 'unknown', action: protection.action, caseId: entry.case_id, text: protection.text });
    else if (['held', 'unchecked', 'overdue', 'peer'].includes(protection.kind)
      || (protection.kind === 'lapsed' && !freed && !(read && read.name === invoice && read.on_hold === false))) found.push({ kind: 'active', action: protection.action, caseId: entry.case_id });
    else {
      const counted = holds.filter((action) => !['awaiting_decision', 'refused', 'declined'].includes(action.status) && !holdFreed(action, invoice, actions)).at(-1);
      if (counted) found.push({ kind: 'counted', action: counted, caseId: entry.case_id });
    }
    return found;
  });
}

function holdFoundText({ kind, action, text }, invoice) {
  const check = editedCheck(action, invoice);
  if (check && ['active', 'counted'].includes(kind)) {
    const { next_at: next } = action.recheck;
    return `ARES still counts the hold on ${invoice} requested ${formatTime((action.requested || {}).at || action.created_at)}, because the invoice was edited after it. ${editedSaid(check)} ARES recorded: ${check.detail} ${check.outcome === 'paid' ? "A hold can't stop a payment already made." : `New hold requests are refused until a check finds the invoice off hold.${editedOpen(action) && next ? ` Next check due ${formatTime(next)}.` : ''}`}`;
  }
  if (kind === 'waiting') return `A ${isBatch(action) ? `batch hold that includes ${invoice}` : `hold on ${invoice}`} is already waiting for a decision. ${memberName((action.requested || {}).by)} asked for it ${formatTime((action.requested || {}).at || action.created_at)}.${isBatch(action) ? " It can't run, so it has to be declined first." : ''}`;
  if (kind === 'active') return `ARES placed a hold on ${invoice} ${formatTime((targetOf(action, invoice) || {}).completed_at)}, and nothing shows that it was lifted.`;
  if (kind === 'counted') return `ARES still counts the hold on ${invoice} requested ${formatTime((action.requested || {}).at || action.created_at)}, because no check or release proves that hold was taken off. It refuses new hold requests for this invoice until one does.`;
  return `${text} Find out what happened to ${invoice} before another hold is requested.`;
}

// Why the server would refuse a hold over its evidence, or ''. With a revision,
// this is about a request that already names one.
function evidenceGap(approval, latest, revision) {
  const read = (latest && latest.read) || null;
  if (read && read.is_paid) return `The newest read shows this invoice is paid. Read ${whenAgo(latest.at)}.`;
  if (!approval) return 'No approval evidence is recorded for this invoice.';
  const { evidence } = approval;
  if (revision && evidence.invoice_revision !== revision) return `The request is for the invoice as last changed ${formatTime(revision)}. The approval evidence is now for the version changed ${formatTime(evidence.invoice_revision)}.`;
  if (read && laterChange(read.modified_at, evidence.invoice_revision)) return `The approval evidence is out of date. It is for the invoice as last changed ${formatTime(evidence.invoice_revision)}, and the invoice changed again ${formatTime(read.modified_at)}.`;
  if (evidence.source_health !== 'healthy') return 'The source of the approval evidence was not healthy when it was recorded.';
  if (evidence.protected_label) return 'The approval evidence says this invoice is protected.';
  if (evidence.owner_ambiguous) return "The approval evidence doesn't say clearly who owns this invoice.";
  if (read && evidence.approved_payee === read.supplier && evidence.approved_bill_no === read.bill_no) return 'The approval evidence matches the invoice, so there is no difference to hold it for.';
  return '';
}

// The one grant the server would go by: the newest that names this invoice, even
// if it has ended. It never falls back to an older grant or to a person.
function grantsNaming(read, target) {
  return ((read && read.grants) || []).filter((grant) => (grant.allowed_targets || []).includes(target))
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || (a.grant_id < b.grant_id ? 1 : -1));
}

const GRANT_OVER = {
  expired: (grant) => `ended ${whenAgo(grant.valid_until)}`, revoked: () => 'was revoked', not_yet_valid: (grant) => `doesn't start until ${formatTime(grant.valid_from)}`,
};

function holdRoute(item, read, latest, approval) {
  if (!read || read.failed) return { block: "Grants and pauses couldn't be loaded, so this page can't tell what would happen to a request. Refresh to try again." };
  const grant = grantsNaming(read, targetRef(item)).find((entry) => entry.action === 'bill.hold' && entry.org_id === item.scope.org_id) || null;
  if (!grant) return { grant: null, block: '' };
  const say = (block) => ({ grant, block });
  const pauses = read.pauses || {};
  const local = (pauses.cases || []).find((entry) => entry.case_id === item.case_id);
  const pause = local || pauses.global;
  if (pause) return say(`${local ? 'This case' : 'The lab'} was paused by ${byName(pause.paused_by)} ${formatTime(pause.paused_at)}. Grant ${grant.grant_id} names this invoice, and ARES refuses holds that go through a grant during a pause.`);
  if (!grantState(grant, read).live) {
    const over = GRANT_OVER[grant.effective_state];
    return say(`Grant ${grant.grant_id} names this invoice and ${over ? over(grant) : "ARES can't confirm what it allows"}. ARES would check a new hold against that grant and refuse it, without asking a person. Only an owner can record a new grant, and this page has no control for that.`);
  }
  if (latest && latest.read.outstanding_amount > grant.limit.max_amount) return say(`Grant ${grant.grant_id} covers up to ${grant.limit.max_amount} ${grant.limit.currency}. This invoice has more left to pay, so ARES would refuse the hold.`);
  if (approval && approval.evidence.invoice_class !== grant.invoice_class) return say(`Grant ${grant.grant_id} covers ${plainText(grant.invoice_class)} only, and the approval evidence says ${plainText(approval.evidence.invoice_class)}.`);
  return say('');
}

// What stops any new hold here, what stops only a single one, and who would decide.
function holdOffer(item, all, approvals, read) {
  const { org_id: org, native_invoice_id: invoice } = item.scope;
  const latest = latestInvoiceRead({ case_id: null, org_id: org, native_invoice_id: invoice }, all);
  const approval = latestInvoiceApproval(approvals, org, invoice);
  const found = holdsOn(invoice, org, all);
  const stops = found.map((entry) => ({ text: holdFoundText(entry, invoice), caseId: entry.caseId }));
  if (!all) stops.push({ text: "Holds and requests couldn't be loaded, so this page can't tell if one is already waiting. Refresh to try again." });
  if (!found.length && latest && latest.read.on_hold) stops.push({ text: `The newest read shows this invoice already on hold. Read ${whenAgo(latest.at)}.` });
  if (!approvals) stops.push({ text: "Approval evidence couldn't be loaded. Refresh to try again." });
  // While a hold is in place, its own change makes the evidence older. That is expected.
  const gap = approvals && approval && !found.length && !(latest && latest.read.on_hold) ? evidenceGap(approval, latest) : '';
  if (gap) stops.push({ text: `${gap}${latest && latest.read.is_paid ? '' : ' New evidence has to be recorded before a hold can be requested.'}` });
  const route = holdRoute(item, read, latest, approval);
  return { approval, stops, grant: route.grant || null, grantStop: route.block,
    key: approval ? [approval.approval_ref, approval.evidence.invoice_revision, route.grant ? `${route.grant.grant_id} ${route.grant.revision}` : 'person'].join('|') : '' };
}

// Read again just before sending. Someone may have asked for the same hold since
// this page loaded, or the evidence or grant behind it may have changed.
async function holdStillOpen(item, shown) {
  const [stored, evidence, authority] = await Promise.all(['/api/v1/obligations', '/api/v1/approvals', '/api/v1/authority'].map((path) => api(path).catch(() => ({ ok: false }))));
  const all = stored.ok && stored.data && Array.isArray(stored.data.obligations) ? stored.data.obligations : null;
  const approvals = evidence.ok && evidence.data && Array.isArray(evidence.data.approvals) ? evidence.data.approvals : null;
  const read = authorityOf(authority);
  if (!all || !approvals || !read) return "ARES couldn't check for another hold, so nothing was sent. What you typed is kept. Try again.";
  const now = holdOffer(item, all, approvals, read);
  if (now.stops.length || now.grantStop || now.key !== shown.key) return 'Something changed after this page loaded, so nothing was sent. What you typed is kept. Review Response before you try again.';
  return '';
}

async function askForHold(form, item, offer, ask) {
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  setNotice(null);
  button.disabled = true;
  const asked = window.location.hash;
  const stop = await holdStillOpen(item, offer);
  if (stop) { setNotice(stop, 'error'); await rerender(); } else await ask();
  // The form is far down the page and the result is at the top.
  const notice = document.getElementById('notice');
  if (window.location.hash === asked && !notice.hidden) notice.scrollIntoView({ block: 'center' });
}

const EXPIRY_WORDS = { stop_new_holds_keep_applied_hold_until_released: 'ARES starts no new holds under it. A hold already in place stays until someone releases it.' };

function grantTerms(grant) {
  const words = (value) => value || 'Not recorded';
  return [
    ['Cost', words(grant.allowed_impact)], ['How to undo it', words(grant.reversal)],
    ['End date', formatTime(grant.valid_until) || 'Not recorded'],
    ['When it ends', EXPIRY_WORDS[grant.expiry_behavior] || capitalize(plainText(grant.expiry_behavior)) || 'Not recorded'],
  ];
}

// The hosted server refuses every batch hold after approval, so the page offers
// neither the request nor the approval. A waiting one can still be declined.
const NO_BATCH = 'Batch holds are not available. ARES carries out a hold on one invoice at a time.';

// What approving a waiting hold would run into now. The server has the last word.
function holdDoubts(action, item, all, approvals) {
  if (!isHold(action)) return [];
  const org = item.scope.org_id;
  if (isBatch(action)) return [`${NO_BATCH} This request can't be approved. Decline it to free its invoices for single holds.`];
  const doubts = [];
  for (const name of holdNames(action)) {
    const at = (action.request.target_revisions || []).find((entry) => entry.invoice_name === name);
    const others = holdsOn(name, org, all).filter((entry) => !(entry.kind === 'waiting' && entry.action.action_id === action.action_id));
    const latest = latestInvoiceRead({ case_id: null, org_id: org, native_invoice_id: name }, all);
    for (const entry of others) doubts.push(entry.kind === 'waiting' ? `Another request to hold ${name} is waiting too. Only one of them is needed.` : holdFoundText(entry, name));
    if (!others.some((entry) => entry.kind !== 'waiting') && approvals) {
      const gap = evidenceGap(latestInvoiceApproval(approvals, org, name), latest, at && at.expected_revision);
      if (gap) doubts.push(`${gap} ARES would refuse this hold if it were approved now.`);
    }
  }
  return doubts;
}

function actionLabel(action) {
  const capability = action.request && action.request.capability;
  if (capability === 'bill.batch_hold') return 'Batch hold';
  if (capability === 'bill.release') return 'Hold release';
  if (capability === 'bill.hold') return 'Invoice hold';
  return capability || 'Action';
}

function decisionDraft(action, drafts) {
  return (Array.isArray(drafts) ? drafts : []).find((draft) => draft.object_kind === 'action_decision'
    && draft.object_ref === action.action_id) || null;
}

function memberName(id) {
  if (state.me && id === state.me.principal_id) return 'You';
  const member = (state.caseMembers || []).find((entry) => entry.principal_id === id);
  return (member && member.display_name) || id || 'Not recorded';
}

// The same name inside a sentence.
function byName(id) {
  const name = memberName(id);
  return name === 'You' ? 'you' : id ? name : 'someone not recorded';
}

// The server keeps who paused, and when, in the refusal's own sentence. What
// stopped a request then is separate from whether anything is paused now.
function pauseWords(action, pauses) {
  const { code, detail } = action.refused || {};
  if (!['global_paused', 'case_paused'].includes(code)) return '';
  const [, at, by] = /^Paused at (\S+) by ([^;]+);/.exec(detail || '') || [];
  const lab = code === 'global_paused';
  const what = lab ? 'The lab' : 'This case';
  const now = pauses ? (lab ? pauses.global : (pauses.cases || []).find((entry) => entry.case_id === action.case_id)) || null : undefined;
  return `${at ? `${what} was paused by ${byName(by)} ${formatTime(at)}.` : "Who paused it isn't recorded."} ${now === undefined ? "Whether it is paused now couldn't be read."
    : !now ? `${what} isn't paused now.` : now.paused_at === at ? 'That pause is still on.' : `${what} is paused again now, by ${byName(now.paused_by)} ${formatTime(now.paused_at)}.`}`;
}

// What the choice does, before the buttons. The wording is the requester's own.
function requestFacts(action) {
  const request = action.request || {};
  const asked = action.requested || {};
  const words = (value) => value || 'Not recorded';
  const revisions = Array.isArray(request.target_revisions) ? request.target_revisions : [];
  const targets = Array.isArray(request.target_names) ? request.target_names : [];
  const recheck = action.recheck || {};
  return [
    ['Asked by', `${memberName(asked.by)}${asked.kind === 'member' || !asked.kind ? '' : ` (${plainText(asked.kind)})`}${asked.at ? `, ${formatTime(asked.at)}` : ''}`],
    ['Applies only to', targets.map((name) => {
      const at = revisions.find((entry) => entry.invoice_name === name);
      return `${name}${at ? `, as last changed ${formatTime(at.expected_revision)}` : ''}`;
    }).join('; ') || afterRef(request.target_ref) || 'Not recorded'],
    ['Why', words(request.purpose)],
    ['What it does', words(request.expected_effect)],
    ['Cost', words(request.impact)],
    ['How to undo it', words(request.undo)],
    ['Must not change', afterRef(request.peer_ref) || 'Not recorded'],
    ['Authority', action.reason === 'outside_standing_grant' ? 'No standing grant covers this, so a person has to decide.'
      : action.reason === 'release_requires_operator' ? 'Lifting a hold always needs a person to decide.' : capitalize(plainText(action.reason)) || 'Not recorded'],
    ['So far', `Nothing has been sent${recheck.last_checked_at ? `. Last checked ${formatTime(recheck.last_checked_at)}` : ', and nothing has been checked for this request'}.`],
    ['Next check', recheckTiming(action, recheck.next_at)],
  ];
}

function decisionSheet(action, item, drafts, doubts = []) {
  const mine = action.requested && state.me && action.requested.by === state.me.principal_id;
  const batch = isBatch(action);
  const draft = decisionDraft(action, drafts);
  const reasonId = `decision-reason-${action.action_id}`;
  const textarea = el('textarea', {
    id: reasonId, maxlength: '400',
    placeholder: batch ? 'Reason for declining the batch hold' : 'Reason for your decision',
    'aria-label': 'Decision reason',
  });
  textarea.value = draft && typeof draft.body.reason === 'string' ? draft.body.reason : '';
  const local = { scope: item.case_id, kind: 'decision reason', ref: action.action_id, base: action.revision,
    saved: Array.isArray(drafts) ? (draft ? draft.draft_revision : 0) : undefined };
  const savedText = textarea.value;
  if (state.me.can_write) draftField(textarea, local);
  const decide = (decision) => {
    if (draftIsStale(local)) { setNotice(STALE_DRAFT, 'error'); return; }
    void decideAction(action, decision, textarea.value);
  };
  const parts = [
    el('p', { class: 'row-title', text: `${actionLabel(action)} - ${plainText(action.status)}` }),
    el('p', {
      class: 'row-sub',
      text: nextDecisionText({ actions: [action] }),
    }),
    statement(requestFacts(action)),
    el('p', { class: 'hint', text: 'Why, what it does, cost and undo are in the requester\'s words.' }),
    el('p', { class: 'hint', text: 'The request stays pending until someone decides.' }),
    ...doubts.map((text) => el('p', { class: 'fact-note', text })),
  ];
  if (state.me.can_write && !Array.isArray(drafts)) {
    parts.push(el('p', { class: 'hint', text: "Your saved draft couldn't be loaded. Refresh before you write." }));
  }
  // The server lets a person decline their own request, but never approve it.
  if (state.me.can_write && (!mine || batch)) {
    parts.push(el('label', { for: reasonId, text: 'Decision reason' }));
    parts.push(textarea);
    parts.push(draftNote(local, 'request', { savedText }));
    parts.push(el('div', { class: 'decision-actions' },
      batch ? null : el('button', { class: 'button', type: 'button', text: 'Approve once', onclick: () => { decide('approve'); } }),
      el('button', { class: 'button danger', type: 'button', text: 'Decline with reason', onclick: () => { decide('decline'); } }),
      el('button', { class: 'button secondary', type: 'button', text: 'Save draft', onclick: () => { void saveDecisionDraft(action, textarea.value, local); } }),
      draft ? el('span', { class: 'hint', text: `Draft saved, revision ${draft.draft_revision}${draft.object_changed ? ', request changed since' : ''}` }) : null,
    ));
  } else if (mine) {
    parts.push(el('p', { class: 'empty', text: 'You requested this, so another lab member has to decide.' }));
    if (state.me.can_write) {
      parts.push(el('label', { for: reasonId, text: 'Your notes' }));
      parts.push(textarea);
      parts.push(draftNote(local, 'request', { savedText }));
      parts.push(el('div', { class: 'decision-actions' },
        el('button', { class: 'button secondary', type: 'button', text: 'Save draft', onclick: () => { void saveDecisionDraft(action, textarea.value, local); } }),
        draft ? el('span', { class: 'hint', text: `Draft saved, revision ${draft.draft_revision}${draft.object_changed ? ', request changed since' : ''}` }) : null,
      ));
    }
  } else {
    parts.push(el('p', { class: 'empty', text: `Your role is read only. An operator or owner can ${batch ? 'decline it' : 'decide'}.` }));
  }
  return el('div', { id: `decide-${action.action_id}`, class: 'decision-sheet', tabindex: '-1' }, parts);
}

async function saveDecisionDraft(action, text, local) {
  setNotice(null);
  const prior = decisionDraft(action, state.caseDrafts);
  if (draftIsStale(local)) {
    setNotice(STALE_DRAFT, 'error');
    return;
  }
  const result = await api('/api/v1/drafts', {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), case_id: action.case_id,
      object_kind: 'action_decision', object_ref: action.action_id,
      expected_draft_revision: local.saved ?? (prior ? prior.draft_revision : 0),
      base_revision: action.revision,
      body: { reason: String(text || '') },
    },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The decision draft could not be saved.'), 'error');
    return;
  }
  // The box stays live until the redraw, so later typing belongs to this save.
  local.saved = result.data.draft_revision;
  clearDraft(local, String(text || ''), local.saved);
  setNotice('Draft saved. Only you can see it.', 'ok');
  await rerender();
}

async function decideAction(action, decision, reason) {
  setNotice(null);
  if (decision === 'approve' && isBatch(action)) {
    setNotice(`${NO_BATCH} Nothing was sent.`, 'error');
    return;
  }
  const trimmed = String(reason || '').trim();
  if (!trimmed) {
    setNotice(ERRORS.invalid_action_decision, 'error');
    return;
  }
  // The same decision sent again is the same request, so it can't be recorded twice.
  const prior = sentDecisions.get(action.action_id);
  const same = prior && prior.expected_revision === action.revision && prior.decision === decision && prior.reason === trimmed;
  const body = same ? prior : { v: '1.0', request_id: requestId(), expected_revision: action.revision, decision, reason: trimmed };
  sentDecisions.set(action.action_id, body);
  const proof = (view) => decisionRecorded(view, action, body);
  const result = await send(`/api/v1/actions/${encodeURIComponent(action.action_id)}/decisions`, body, proof);
  const said = decisionSaid(result, action, body, result.ok ? null
    : (await storedActions(action.case_id)).find((entry) => entry.action_id === action.action_id) || null);
  if (said.saved) clearDraft({ scope: action.case_id, kind: 'decision reason', ref: action.action_id }, trimmed);
  setNotice(said.text, said.saved ? 'ok' : 'error');
  await rerender();
}

const sentDecisions = new Map();

async function storedActions(caseId) {
  const read = await api('/api/v1/obligations').catch(() => null);
  const list = read && read.ok && read.data && Array.isArray(read.data.obligations) ? read.data.obligations : [];
  const item = list.find((entry) => entry.case_id === caseId);
  return (item && item.actions) || [];
}

// The only proof that a decision was recorded: this action, this request, by
// me, with the same choice and reason. It may come from the reply or the history.
function decisionRecorded(view, action, sent) {
  const decision = view && view.decision;
  return Boolean(decision && state.me) && view.action_id === action.action_id && view.case_id === action.case_id
    && decision.request_id === sent.request_id && decision.principal_id === state.me.principal_id
    && decision.state === (sent.decision === 'decline' ? 'declined' : 'approved') && decision.reason === sent.reason;
}

function decisionSaid(result, action, sent, stored) {
  const view = [result.data, stored].find((entry) => decisionRecorded(entry, action, sent));
  if (view) {
    return { saved: true, text: sent.decision === 'decline' ? 'Request declined.'
      : ['requested', 'dispatching'].includes(view.status) ? 'Request approved. The action is queued.' : 'Request approved. Check Response for the result.' };
  }
  const other = stored && stored.decision;
  if (other && other.request_id !== sent.request_id && ['approved', 'declined'].includes(other.state)) {
    return { saved: false, text: `${memberName(other.principal_id)} already ${other.state} this request${other.recorded_at ? `, ${formatTime(other.recorded_at)}` : ''}. Your decision wasn't recorded. Your reason is kept.` };
  }
  return { saved: false, text: changeFailed(result, sent.decision === 'decline' ? 'The request could not be declined.' : 'The request could not be approved.',
    "Check the request before you try again. Your reason is kept, and sending the same decision again won't record it twice.") };
}

async function approveAction(action) {
  await decideAction(action, 'approve', 'Approved once pending native connector execution and independent readback.');
}

const REQUEST_FIELDS = ['expected_case_revision', 'capability', 'target_ref', 'peer_ref', 'expected_target_revision',
  'purpose', 'expected_effect', 'impact', 'undo', 'no_reply', 'recheck_at'];
const sentRequests = new Map();

// The server doesn't return the request's own ID, so the stored request has to
// match everything that was sent, down to its proposed check time.
function requestRecorded(view, caseId, sent) {
  const stored = view && view.request;
  if (!stored || !state.me || !view.action_id || typeof view.status !== 'string' || view.case_id !== caseId || stored.case_id !== caseId
    || !view.requested || view.requested.by !== state.me.principal_id || stored.hold_action_id) return false;
  const names = [afterRef(sent.target_ref)];
  const revisions = [{ invoice_name: names[0], expected_revision: sent.expected_target_revision }];
  const same = (list, want, equal) => Array.isArray(list) && list.length === want.length && want.every((entry, index) => equal(list[index], entry));
  return REQUEST_FIELDS.every((name) => stored[name] === sent[name])
    && same(stored.target_names, names, (one, two) => one === two)
    && same(stored.target_revisions, revisions, (one, two) => Boolean(one) && one.invoice_name === two.invoice_name && one.expected_revision === two.expected_revision);
}

// The stored request, from the reply or else the history. Null means unconfirmed or refused.
async function sendRequest(caseId, fields) {
  const key = `${caseId}|${fields.capability}`;
  const prior = sentRequests.get(key);
  // The same request sent again keeps its ID, so it can't be recorded twice.
  const again = prior && Date.parse(prior.recheck_at) > Date.now() && Object.keys(fields).every((name) => JSON.stringify(prior[name]) === JSON.stringify(fields[name]));
  const body = again ? prior : { v: '1.0', request_id: requestId(), ...fields, recheck_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
  sentRequests.set(key, body);
  const result = await send(`/api/v1/cases/${encodeURIComponent(caseId)}/requests`, body, (view) => requestRecorded(view, caseId, body));
  const view = result.ok ? result.data : wasRefused(result) ? null : (await storedActions(caseId)).find((entry) => requestRecorded(entry, caseId, body)) || null;
  if (view) sentRequests.delete(key);
  return { result, view };
}

// Says only what is stored. A decision state of not_required means nobody was
// asked to approve it. It doesn't show that a grant still allows the hold.
function requestSaid(label, view) {
  if (view.status === 'awaiting_decision') return `${label} requested. Another lab member must approve it.`;
  const refused = view.status === 'refused';
  const why = (view.refused && view.refused.code) || (refused && view.reason) || null;
  const reason = why ? ` Reason: ${reasonWords(why)}.` : refused ? " The reason isn't recorded." : '';
  return `${label} request recorded. Its status is ${plainText(view.status)}.${reason} Check Response for details.`;
}

const HOLD_UNDO = 'Finance review and release under its own authorized identity.';

// The form shows these words before anything is sent, and they are what is stored.
function holdEffect(invoice) {
  return `Exclude only ${invoice} from the next eligible payment run until Finance reviews.`;
}

function holdCost(invoice) {
  return `One supplier payment may be delayed while Finance reviews ${invoice}; legitimate peer invoices stay payable.`;
}

// A single hold when the server would take one, or else why not.
function holdArea(item, obligation, approvals, read) {
  const offer = holdOffer(item, state.allObligations, approvals, read);
  const { approval, grant } = offer;
  const about = aboutInvoice(obligation, latestInvoiceRead(obligation, state.allObligations));
  if (approvals && !approval && !offer.stops.length) {
    return el('p', { class: 'empty', text: about ? 'This invoice needs independent approval evidence before you can request a hold.'
      : about === null ? `${CANT_TELL} No hold can be requested from here.` : "ARES can only request holds on invoices. The recorded event isn't an invoice event, so there is nothing to request here." });
  }
  const invoice = item.scope.native_invoice_id;
  const stops = [...offer.stops, ...(offer.grantStop ? [{ text: offer.grantStop }] : [])];
  const terms = grant ? [el('p', { class: 'row-title', text: `What grant ${grant.grant_id} says` }), statement(grantTerms(grant))] : null;
  return el('div', { id: 'hold-area', class: 'stack' }, stops.length ? el('div', { id: 'hold-unavailable', class: 'decision-sheet' },
    el('p', { class: 'row-title', text: "A single hold can't be requested now" }),
    stops.map(({ text, caseId }) => el('p', {}, `${text} `, caseId && caseId !== item.case_id ? el('a', { class: 'state-link', href: caseHash(caseId, { tab: 'actions' }), text: `Open case ${caseId.slice(0, 8)}` }) : null)),
    terms) : el('form', {
    class: 'form',
    onsubmit: (event) => {
      event.preventDefault();
      const peerName = event.currentTarget.elements.peer_name.value.trim();
      if (!peerName || peerName === invoice) {
        setNotice(peerName ? 'The peer has to be a different invoice.' : 'Enter a peer invoice.', 'error');
        return;
      }
      void askForHold(event.currentTarget, item, offer, () => requestHold(item, approval, peerName));
    },
  },
  statement([
    ['What it does', holdEffect(invoice)], ['Cost', holdCost(invoice)], ['How to undo it', HOLD_UNDO],
    ['Evidence', `Approval ${approval.approval_ref}, for the invoice as last changed ${formatTime(approval.evidence.invoice_revision)}`],
    ['Who decides', grant ? `Nobody else. Grant ${grant.grant_id} names this invoice, so ARES tries the hold as soon as you ask.` : 'Another lab member has to approve it. No grant names this invoice.'],
  ]),
  terms,
  el('label', { for: 'hold-peer', text: 'Peer invoice' }),
  draftField(el('input', { id: 'hold-peer', name: 'peer_name', maxlength: '140', required: 'required', placeholder: 'Invoice that must stay payable' }),
    { scope: item.case_id, kind: 'peer invoice', ref: 'hold' }),
  el('div', { class: 'actions' }, el('button', { class: 'button', type: 'submit', text: 'Request invoice hold' }))),
  el('p', { id: 'batch-unavailable', class: 'row-note', text: `${NO_BATCH} Request each one from its own case.` }));
}

function caseActionSection(item, obligation, approvals, drafts, read) {
  if (!obligation) return null;
  const actions = Array.isArray(obligation.actions) ? obligation.actions : [];
  const hold = actions.find((action) => action.request && action.request.capability === 'bill.hold') || null;
  const waiting = actions.filter((action) => action.status === 'awaiting_decision');
  const canWrite = state.me.can_write && item.status === 'open';
  const parts = [];
  const effective = protectionOf(obligation).action;
  if (effective && obligation.primary_action_id && effective.action_id !== obligation.primary_action_id) {
    parts.push(el('p', { class: 'row-note', text: 'This case has more than one hold. Rows marked First hold are about the first one. Current state, at the top of the page, uses the latest hold that took effect.' }));
  }
  parts.push(obligationDetail(obligation, state.allObligations));
  for (const action of waiting) parts.push(decisionSheet(action, item, drafts, holdDoubts(action, item, state.allObligations, approvals)));
  if (canWrite) parts.push(holdArea(item, obligation, approvals, read));
  return section('Response', hold ? capitalize(plainText(hold.status)) : (waiting.length ? capitalize(plainText(waiting[waiting.length - 1].status)) : 'No action requested'), parts);
}

async function requestHold(item, approval, peerName) {
  setNotice(null);
  const invoiceName = item.scope.native_invoice_id;
  const { result, view } = await sendRequest(item.case_id, {
    expected_case_revision: item.revision,
    capability: 'bill.hold',
    target_ref: `${item.scope.org_id}:ap:${invoiceName}`,
    peer_ref: `${item.scope.org_id}:ap:${peerName}`,
    expected_target_revision: approval.evidence.invoice_revision,
    purpose: `Customer dispute and approval evidence differ from the current invoice record for ${invoiceName}.`,
    expected_effect: holdEffect(invoiceName),
    impact: holdCost(invoiceName),
    undo: HOLD_UNDO,
    no_reply: 'Customer receives a factual status reply after the hold is confirmed.',
  });
  if (!view) {
    setNotice(changeFailed(result, 'The hold request could not be created.', "Check Response for the request before you try again. What you typed is kept."), 'error');
    await rerender();
    return;
  }
  clearDraft({ scope: item.case_id, kind: 'peer invoice', ref: 'hold' }, peerName);
  setNotice(requestSaid('Hold', view), view.status === 'awaiting_decision' ? 'ok' : view.status === 'refused' ? 'warn' : 'info');
  await rerender();
}

function caseStateSection(item, caseState, pausesState) {
  const stateData = caseState || {};
  const pausedCases = pausesState && Array.isArray(pausesState.cases) ? pausesState.cases : [];
  const local = pausedCases.find((entry) => entry.case_id === item.case_id) || null;
  const globalPause = pausesState && pausesState.global ? pausesState.global : null;
  const incident = stateData.incident || {};
  const waiting = Array.isArray(stateData.waiting_action_ids) ? stateData.waiting_action_ids : [];
  const contact = el('dd', { id: 'case-contact', class: 'source-fact' });
  contact.repaint = () => {
    const text = caseContact(caseState, zoltraStatus());
    if (contact.textContent !== text) contact.textContent = text;
  };
  contact.repaint();
  const rows = [
    el('dt', { text: 'Source data' }), sourceFact(item, caseState),
    el('dt', { text: 'Zoltra' }), contact,
    el('dt', { text: 'Waiting on decision' }), el('dd', { text: !caseState ? NOT_LOADED : stateData.worker_waiting_on_decision ? `Yes - ${waiting.join(', ') || 'action pending'}` : 'No' }),
    el('dt', { text: 'Incident' }), el('dd', { text: !caseState ? NOT_LOADED : incident.sustained ? `Ongoing (${(incident.basis || []).map(plainText).join(', ')})` : 'No ongoing incident' }),
    el('dt', { text: 'Case automation' }), el('dd', { text: local ? `Paused by ${byName(local.paused_by)} at ${formatTime(local.paused_at)} - ${local.reason}` : pausesState ? 'Not paused' : NOT_LOADED }),
    el('dt', { text: 'Lab automation' }), el('dd', { text: globalPause ? `Paused by ${byName(globalPause.paused_by)} at ${formatTime(globalPause.paused_at)} - ${globalPause.reason}` : pausesState ? 'Not paused' : NOT_LOADED }),
  ];
  const controls = [];
  if (!pausesState) {
    controls.push(el('p', { class: 'hint', text: 'Refresh to pause or resume work.' }));
  } else if (state.me.can_write) {
    controls.push(el('div', { class: 'row-actions' },
      local
        ? pauseForm('resume', 'case', item.case_id, 'Resume case', true)
        : pauseForm('pause', 'case', item.case_id, 'Pause case', true),
    ));
  } else if (local || globalPause) {
    controls.push(el('p', { class: 'hint', text: 'Your role is read only. An operator or owner can change this.' }));
  }
  return section('Case state', caseState ? `Checked ${formatTime(stateData.checked_at)}` : "Couldn't be loaded", [el('dl', { class: 'kv' }, rows), ...controls]);
}

function precedentCheckView(check) {
  if (!check) return el('p', { class: 'empty', text: 'Check whether an earlier decision applies to this case.' });
  const matched = Array.isArray(check.matched) ? check.matched : [];
  const invalidated = Array.isArray(check.invalidated) ? check.invalidated : [];
  return el('div', { class: 'stack' },
    matched.length
      ? el('div', {},
        el('p', { class: 'row-title', text: `Matched precedents (${matched.length})` }),
        matched.map((entry) => el('p', { class: 'row-sub', text: `${entry.precedent_id} revision ${entry.revision}: ${entry.instruction} Exception: ${entry.exception}` })))
      : el('p', { class: 'empty', text: 'No matching precedents.' }),
    invalidated.length
      ? el('div', {},
        el('p', { class: 'row-title', text: `No longer apply (${invalidated.length})` }),
        invalidated.map((entry) => el('p', { class: 'row-sub', text: `${entry.precedent_id} revision ${entry.revision}: ${plainText(entry.reason)} (${(entry.changed_facts || []).map(plainText).join(', ')}) - ${entry.detail}` })))
      : null,
    el('p', { class: 'hint', text: 'Use precedents as guidance. Permissions come from standing grants.' }),
  );
}

async function runPrecedentCheck(caseId, identities) {
  setNotice(null);
  const result = await api('/api/v1/precedents/checks', {
    method: 'POST',
    body: { v: '1.0', case_id: caseId, operation: 'bill.hold', identities },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The saved precedents could not be checked.'), 'error');
    return;
  }
  state.precedentCheck = result.data;
  setNotice(`Precedent check: ${result.data.matched.length} matched, ${result.data.invalidated.length} no longer apply.`, 'ok');
  await rerender();
}

function casePrecedentSection(item) {
  const form = el('form', {
    class: 'inline-form',
    onsubmit: (event) => {
      event.preventDefault();
      const raw = event.currentTarget.elements.identities.value;
      state.precedentCheckInput = raw;
      const identities = splitList(raw);
      if (!identities.length) {
        setNotice(ERRORS.invalid_precedent_check, 'error');
        return;
      }
      void runPrecedentCheck(item.case_id, identities);
    },
  },
  el('input', { name: 'identities', maxlength: '300', placeholder: 'Identities, comma separated (e.g. vendor:changed-payee)', value: state.precedentCheckInput || '', 'aria-label': 'Precedent check identities' }),
  el('button', { class: 'button secondary', type: 'submit', text: 'Check saved precedents' }),
  );
  const relevant = state.precedentCheck && state.precedentCheck.case_id === item.case_id ? state.precedentCheck : null;
  return section('Saved precedents', item.scope.org_id, [form, precedentCheckView(relevant)]);
}

// ---------- Findings written by a person ----------
// A finding or its correction is a new entry under the writer's name. Nothing
// here edits an earlier finding or anything Zoltra wrote. What is typed is one
// draft per case and target, kept like other unsent text.
const SEVERITIES = ['informational', 'low', 'medium', 'high', 'critical'];
const FINDING_KIND = 'finding';
const ELEVATION = {
  impact: 'Business impact', time_window: 'Time window', affected_parties: 'Who is affected', supported_mappings: 'Techniques',
  response: 'Response', remaining_obligations: 'Still to do', owner_principal_id: 'Owner of this finding',
};
const FINDING_PARTS = {
  subject: 'Title', observed_behavior: 'What happened', why: 'Why it matters', contrary_evidence: 'What goes against it',
  uncertainty: 'What is uncertain', severity: 'Severity', evidence_refs: 'Records used', ...ELEVATION,
};
const LISTED = ['affected_parties', 'supported_mappings', 'remaining_obligations'];
const findingForms = { open: new Set(), busy: new Set(), details: new Map(), said: new Map(), sure: new Set(), ctx: null, members: null, catalog: null, loading: null };

const findingKey = (caseId, ref) => `${caseId}|${ref}`;
const findingId = (ref, part) => `finding-${ref}-${part}`;

function blankFinding() {
  return { subject: '', observed: '', why: '', against: [''], unsure: '', refs: [], severity: '',
    impact: '', start: '', end: '', parties: [], techniques: [], response: '', actions: [], todo: [], owner: '', none: [] };
}

function findingToModel(finding) {
  const window = finding.time_window || {};
  const response = finding.response || {};
  return { subject: finding.subject, observed: finding.observed_behavior, why: finding.why,
    against: finding.contrary_evidence.length ? [...finding.contrary_evidence] : [''], unsure: finding.uncertainty,
    refs: [...finding.evidence_refs], severity: finding.severity, impact: finding.impact || '',
    start: window.start || '', end: window.end || '',
    parties: (finding.affected_parties || []).map((party) => ({ name: party.name, kind: party.kind || '', detail: party.detail || '' })),
    techniques: (finding.supported_mappings || []).map((mapping) => ({ id: mapping.technique_id, tactic: `${mapping.framework}:${mapping.tactic_id}`, why: mapping.why, refs: [...mapping.evidence_refs] })),
    response: response.summary || '', actions: [...(response.action_ids || [])],
    todo: (finding.remaining_obligations || []).map((entry) => ({ summary: entry.summary, owner: entry.owner_principal_id || '', due: entry.due_at || '' })),
    owner: finding.owner_principal_id || '', hadTodo: Boolean((finding.remaining_obligations || []).length),
    // Recorded as an empty list, which is not the same as not recorded.
    none: LISTED.filter((field) => finding[field] && !finding[field].length) };
}

function readFindingText(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? { ...blankFinding(), ...value } : null;
  } catch { return null; }
}

// The draft as plain words, for the places that only show or copy it.
function findingWords(text) {
  const model = readFindingText(text);
  if (!model) return text;
  const lines = [['Title', model.subject], ['What happened', model.observed], ['Why it matters', model.why],
    ...model.against.map((entry) => ['What goes against it', entry]), ['What is uncertain', model.unsure], ['Severity', capitalize(model.severity)],
    ['Records used', model.refs.map((ref) => (storedRecords.has(ref) ? storedRecords.get(ref).native_id : ref)).join(', ')],
    ['Business impact', model.impact], ['Started', boxTime(model.start)], ['Ended', boxTime(model.end)],
    ...model.parties.map((party) => ['Affected', [party.name, party.kind, party.detail].filter(Boolean).join(', ')]),
    ...model.techniques.map((entry) => ['Technique', [entry.id, entry.tactic, entry.why].filter(Boolean).join(', ')]),
    ['Response', model.response], ...model.todo.map((entry) => ['Still to do', [entry.summary, boxTime(entry.due)].filter(Boolean).join(', due ')])];
  return lines.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`).join('\n');
}

// Times are typed as text, in UTC. A browser's own date box forgets a
// half-typed date whenever the form is drawn again; text is kept as it is.
// An untouched stored time keeps its exact value.
const boxTime = (value) => (/T.*Z$/.test(value) && storedTime(value) === value ? value.slice(0, -1).replace('T', ' ').replace(/\.0+$/, '').replace(/(:\d{2}):00$/, '$1') : value);

function storedTime(value) {
  const typed = value.trim();
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?(\.\d{1,3})?(Z?)$/.exec(typed);
  if (!parts || (parts[4] && !parts[3])) return null;
  const [, day, minute, second, fraction, zone] = parts;
  const real = new Date(`${day}T${minute}${second || ':00'}${fraction || '.000'}Z`);
  if (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 16) !== `${day}T${minute}`) return null;
  return second && zone && typed[10] === 'T' ? typed : real.toISOString();
}

function findingToInput(model, id) {
  const problems = [];
  const need = (part, text) => { problems.push({ part, text }); };
  const when = (part, value) => {
    if (!text(value)) return null;
    const time = storedTime(value);
    if (!time) need(part, 'Write this time like 2026-12-02 10:00, or clear it.');
    return time;
  };
  const text = (value) => String(value || '').trim();
  const input = { v: '1.0', request_id: id, subject: text(model.subject), observed_behavior: text(model.observed), severity: model.severity,
    why: text(model.why), contrary_evidence: model.against.map(text).filter(Boolean), uncertainty: text(model.unsure), evidence_refs: model.refs };
  if (!input.subject) need('subject', 'Add a title.');
  if (!input.observed_behavior) need('observed', 'Say what happened.');
  if (!input.why) need('why', 'Say why it matters.');
  if (!model.refs.length) need('records', 'Pick at least one record.');
  if (model.refs.length > 20) need('records', 'Pick 20 records or fewer.');
  if (!input.uncertainty) need('unsure', "Say what you're not sure about.");
  if (!model.severity) need('severity', 'Pick a severity.');
  if (text(model.impact)) input.impact = text(model.impact);
  const [start, end] = [when('start', model.start), when('end', model.end)];
  if (start) {
    input.time_window = { start, end };
    if (end && Date.parse(end) < Date.parse(start)) need('end', 'The end is before the start.');
  } else if (end && !text(model.start)) need('start', 'Add when it started, or clear the end.');
  const parties = [];
  model.parties.forEach((party, index) => {
    const [name, kind, detail] = [party.name, party.kind, party.detail].map(text);
    if (name) parties.push({ name, ...(kind ? { kind } : {}), ...(detail ? { detail } : {}) });
    else if (kind || detail) need(`party-${index}-name`, 'Name who is affected, or remove that entry.');
  });
  if (parties.length) input.affected_parties = parties;
  const techniques = [];
  model.techniques.forEach((entry, index) => {
    const [name, why] = [entry.id, entry.why].map(text);
    const refs = entry.refs.filter((ref) => model.refs.includes(ref));
    if (!name && !entry.tactic && !why && !refs.length) return;
    const [framework, tactic] = [entry.tactic.slice(0, entry.tactic.indexOf(':')), entry.tactic.slice(entry.tactic.indexOf(':') + 1)];
    const known = (findingForms.catalog || {})[framework];
    if (!name) need(`technique-${index}-id`, 'Add the technique ID, or remove that technique.');
    if (!entry.tactic) need(`technique-${index}-tactic`, 'Pick a tactic for the technique.');
    else if (!known) need(`technique-${index}-tactic`, "The list of tactics couldn't be loaded. Refresh, or remove the technique.");
    if (!why) need(`technique-${index}-why`, 'Say why the technique fits.');
    if (!refs.length) need(`technique-${index}-records`, 'Pick a record that shows the technique.');
    if (refs.length > 5) need(`technique-${index}-records`, 'Pick 5 records or fewer for the technique.');
    if (known) techniques.push({ framework, release: known.release, technique_id: name, tactic_id: tactic, evidence_refs: refs, why });
  });
  if (techniques.length) input.supported_mappings = techniques;
  if (text(model.response)) input.response = { summary: text(model.response), action_ids: model.actions };
  else if (model.actions.length) need('response', 'Say what was done with the actions you picked.');
  if (model.actions.length > 20) need('actions', 'Pick 20 actions or fewer.');
  const todo = [];
  model.todo.forEach((entry, index) => {
    const summary = text(entry.summary);
    const due = when(`todo-${index}-due`, entry.due);
    if (summary) todo.push({ summary, owner_principal_id: entry.owner || null, due_at: due });
    else if (entry.owner || entry.due) need(`todo-${index}-summary`, 'Say what is still to do, or remove that entry.');
  });
  // Taking every entry off a correction is a recorded change, not silence.
  if (todo.length || model.hadTodo) input.remaining_obligations = todo;
  if (model.owner) input.owner_principal_id = model.owner;
  for (const field of model.none) if (input[field] === undefined) input[field] = [];
  return { input, problems };
}

// Lab members and the tactic names. Neither one holds up the case.
function loadFindingLists() {
  if (findingForms.loading) return findingForms.loading;
  const read = async (path) => { try { const result = await api(path, { quiet: true }); return result.ok ? result.data : null; } catch { return null; } };
  findingForms.loading = Promise.all([read('/api/v1/members'), findingForms.catalog ? null : read('/api/v1/coverage')]).then(([members, coverage]) => {
    findingForms.loading = null;
    findingForms.members = members && Array.isArray(members.members) ? members.members.filter((member) => member.active) : findingForms.members || false;
    if (coverage && Array.isArray(coverage.views)) {
      findingForms.catalog = Object.fromEntries(coverage.views.map((view) => [view.framework, {
        name: view.catalog.name, release: view.catalog.release, tactics: view.tactics.map((entry) => entry.tactic) }]));
    }
  });
  return findingForms.loading;
}

function findingDraft(caseId, ref, original, protection) {
  // Records added to a case don't make a finding out of date. A change in
  // protection does, and so does someone else's correction of the same finding.
  return { scope: caseId, kind: FINDING_KIND, ref, protection, base: original ? original.correction_ids.length : undefined };
}

// True when a stored correction can only be this draft's own unanswered save:
// it wasn't there when that save was first sent, it was recorded after that,
// and it is by the same person with exactly the same content. Any doubt means
// no, and the writer is asked to read it. The page's estimate of the server's
// clock never runs ahead, so a real save isn't mistaken for an earlier one.
function isPendingSave(finding, model) {
  const { sent, sentWith } = model;
  return Boolean(sent && sentWith && Array.isArray(sentWith.seen)) && !sentWith.seen.includes(finding.finding_id)
    && Date.parse(finding.recorded_at) >= sentWith.at && finding.authored_by === state.me.principal_id && sameAsDraft(finding, model);
}

function sameAsDraft(finding, model) {
  const { input } = findingToInput(model, 'check');
  const plain = (value) => JSON.stringify(value, (name, entry) => (entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1))) : entry));
  return Object.keys(FINDING_PARTS).every((field) => plain(input[field]) === plain(finding[field]));
}

function findingTargets(caseId) {
  const kept = draftsFor(caseId).filter((entry) => entry.kind === FINDING_KIND).map((entry) => entry.ref);
  const open = [...findingForms.open].filter((key) => key.startsWith(`${caseId}|`)).map((key) => key.slice(caseId.length + 1));
  return [...new Set([...kept, ...open])].sort((a, b) => (a === 'new' ? -1 : b === 'new' ? 1 : a.localeCompare(b)));
}

function openFinding(caseId, ref) {
  const id = findingId(ref, 'section');
  if (document.getElementById('finding-forms')) revealPart(document.getElementById('finding-forms'));
  if (!document.getElementById(id)) {
    findingForms.open.add(findingKey(caseId, ref));
    drawFindings();
    needFindingLists(findingForms.ctx);
  }
  const node = document.getElementById(id);
  if (!node) return;
  node.scrollIntoView({ block: 'start' });
  document.getElementById(findingId(ref, 'subject')).focus({ preventScroll: true });
}

// Draws the forms again from what is stored, without loading the case again.
function drawFindings() {
  const { ctx } = findingForms;
  const spot = document.getElementById('finding-forms');
  if (!ctx || !spot || !state.me) return;
  const view = document.getElementById('view');
  const typing = typingPlace(view);
  holdPlace(() => {
    const reselect = keepSelections(spot);
    spot.replaceChildren(...findingSections(ctx));
    reselect();
    if (typing.key) restoreFocus(view, typing);
  });
}

function findingSections(ctx) {
  if (!state.me || !state.me.can_write) return [];
  const targets = findingTargets(ctx.item.case_id);
  return targets.map((ref) => findingSection(ctx, ref)).filter(Boolean);
}

function findingArea(ctx) {
  findingForms.ctx = ctx;
  const area = el('div', { id: 'finding-forms', class: 'finding-forms' }, findingSections(ctx));
  const needed = area.children.length || (ctx.findings || []).some((finding) => finding.supported_mappings && !findingForms.catalog);
  if (needed) needFindingLists(ctx);
  return area;
}

function needFindingLists(ctx) {
  void loadFindingLists().then(() => { if (findingForms.ctx === ctx) { drawFindings(); fillTactics(); } });
}

function findingSection(ctx, ref) {
  const { item, obligation, person, protection } = ctx;
  const caseId = item.case_id;
  const key = findingKey(caseId, ref);
  const fixing = ref !== 'new';
  const original = fixing ? (ctx.findings || []).find((finding) => finding.finding_id === ref) || null : null;
  const draft = findingDraft(caseId, ref, original, protection);
  const kept = readDraft(draft);
  // Without the finding it corrects, the kept text is shown to copy instead.
  if (fixing && !original) return null;
  if (state.shownDrafts) state.shownDrafts.add(draftKey(draft));
  const first = original ? findingToModel(original) : blankFinding();
  const later = original ? (ctx.findings || []).filter((finding) => original.correction_ids.includes(finding.finding_id)) : [];
  // A correction whose reply was lost may be stored already. The writer's own
  // text isn't someone else's change, so it must not stand in the way of a retry.
  const sent = kept && readFindingText(kept.text);
  if (sent && later.some((finding) => isPendingSave(finding, sent))) draft.base -= 1;
  const same = JSON.stringify({ ...first, sent: undefined });
  const model = (kept && readFindingText(kept.text)) || first;
  const at = (part) => findingId(ref, part);
  const busy = findingForms.busy.has(key);
  const said = findingForms.said.get(key) || null;
  const wrong = new Set(((said && said.problems) || []).map((problem) => problem.part));

  const quiet = () => {
    findingForms.said.delete(key);
    const node = document.getElementById(at('said'));
    if (node) { node.replaceChildren(); node.className = 'finding-said'; }
  };
  const keep = () => {
    if (findingForms.sure.delete(key)) quiet();
    writeDraft(draft, JSON.stringify({ ...model, sent: undefined }) === same && !model.sent ? '' : JSON.stringify(model));
    const button = document.getElementById(at('discard'));
    if (button) button.textContent = readDraft(draft) ? 'Discard' : 'Close';
  };
  // A change can fix what was wrong here or in a related part. Problems that no
  // longer apply go away. New ones are only shown on Save.
  const settle = (changed) => {
    if (!said || !said.problems || findingForms.said.get(key) !== said) return;
    const left = findingToInput(model, 'check').problems;
    said.problems = said.problems.filter((problem) => problem.part !== changed && left.some((entry) => entry.part === problem.part && entry.text === problem.text));
    for (const part of [...wrong].filter((entry) => !said.problems.some((problem) => problem.part === entry))) {
      wrong.delete(part);
      document.querySelectorAll(`[id="${at(`${part}-wrong`)}"], [data-fix="${at(part)}"]`).forEach((entry) => entry.remove());
      const field = document.getElementById(at(part));
      if (field) field.removeAttribute('aria-invalid');
    }
    if (!said.problems.length) quiet();
  };
  const redraw = (focus) => { keep(); findingForms.open.add(key); drawFindings(); if (focus) { const node = document.getElementById(at(focus)); if (node) node.focus({ preventScroll: true }); } };
  const describe = (part, hint) => [hint ? at(`${part}-hint`) : null, wrong.has(part) ? at(`${part}-wrong`) : null].filter(Boolean).join(' ') || undefined;
  const wrongText = (part) => ((said && said.problems) || []).filter((problem) => problem.part === part).map((problem) => el('p', { id: at(`${part}-wrong`), class: 'field-wrong', text: problem.text }));
  const box = (part, holder, name, label, max, { tag = 'textarea', hint, placeholder, required } = {}) => [
    el('label', { for: at(part), text: label }),
    hint ? el('p', { id: at(`${part}-hint`), class: 'hint', text: hint }) : null,
    el(tag, { id: at(part), maxlength: String(max), placeholder, value: holder[name], 'aria-required': required ? 'true' : undefined,
      'aria-invalid': wrong.has(part) ? 'true' : undefined, 'aria-describedby': describe(part, hint),
      oninput: (event) => { holder[name] = event.target.value; settle(part); keep(); } }),
    wrongText(part)];
  const time = (part, holder, name, label) => el('div', {},
    el('label', { for: at(part), text: label }),
    el('input', { id: at(part), maxlength: '40', autocomplete: 'off', placeholder: '2026-12-02 10:00', value: boxTime(holder[name]), 'aria-invalid': wrong.has(part) ? 'true' : undefined, 'aria-describedby': describe(part),
      oninput: (event) => { holder[name] = event.target.value; settle(part); keep(); } }),
    wrongText(part));
  const checks = (part, legend, choices, holder, name, { hint, empty, onpick } = {}) => el('fieldset', { id: at(part), class: 'fieldset', tabindex: '-1', 'aria-describedby': describe(part, hint) },
    el('legend', { text: legend }),
    hint ? el('p', { id: at(`${part}-hint`), class: 'hint', text: hint }) : null,
    choices.length ? choices.map(({ value, text }) => el('label', { class: 'check' },
      el('input', { id: at(`${part}-${value}`), type: 'checkbox', checked: holder[name].includes(value) ? 'checked' : undefined,
        onchange: (event) => {
          holder[name] = event.target.checked ? [...holder[name], value] : holder[name].filter((entry) => entry !== value);
          settle(part);
          if (onpick) redraw(); else keep();
        } }), text)) : el('p', { class: 'hint', text: empty }),
    wrongText(part));
  const members = findingForms.members || [];
  const people = (part, holder, name, label, none) => {
    const unknown = holder[name] && !members.some((member) => member.principal_id === holder[name]);
    const node = el('select', { id: at(part), onchange: (event) => { holder[name] = event.target.value; settle(part); keep(); } },
      el('option', { value: '', text: none }),
      members.map((member) => el('option', { value: member.principal_id, text: member.display_name })),
      unknown ? el('option', { value: holder[name], text: `${person(holder[name])}${findingForms.members ? ' (not an active member)' : ''}` }) : null);
    node.value = holder[name];
    return el('div', {}, el('label', { for: at(part), text: label }), node,
      findingForms.members === false ? el('p', { class: 'hint', text: "Lab members couldn't be loaded. Refresh to pick one." }) : null);
  };
  // A list whose entries can be added and removed.
  const FIRST_BOX = { against: (index) => `against-${index}`, parties: (index) => `party-${index}-name`, techniques: (index) => `technique-${index}-id`, todo: (index) => `todo-${index}-summary` };
  const list = (name, title, max, blank, add, one) => el('fieldset', { class: 'fieldset' },
    el('legend', { text: title }),
    model[name].map((entry, index) => el('div', { class: 'finding-entry' }, one(entry, index),
      el('button', { id: at(`${name}-${index}-remove`), class: 'link', type: 'button', text: 'Remove', 'aria-label': `Remove entry ${index + 1} from ${title.toLowerCase()}`,
        onclick: () => { model[name].splice(index, 1); findingForms.said.delete(key); redraw(`${name}-add`); } }))),
    model[name].length < max ? el('button', { id: at(`${name}-add`), class: 'button secondary', type: 'button', text: add,
      onclick: () => { model[name].push(blank()); redraw(FIRST_BOX[name](model[name].length - 1)); } }) : el('p', { id: at(`${name}-add`), class: 'hint', tabindex: '-1', text: `This holds up to ${max}.` }));

  const refs = [...new Set([...(item.evidence_refs || []), ...first.refs, ...model.refs])];
  const recordName = (entry) => {
    const about = el('span', {});
    const fill = () => {
      const record = storedRecords.get(entry);
      about.textContent = record ? `${record.native_id}: ${recordAction(record)}${record.occurred_at ? `, ${formatTime(record.occurred_at)}` : ''}${(item.evidence_refs || []).includes(entry) ? '' : ' (not added to this case)'}` : `Record ${entry}`;
    };
    fill();
    if (!storedRecords.has(entry)) void readStored(entry).then(() => holdPlace(fill));
    return about;
  };
  const cited = refs.filter((entry) => model.refs.includes(entry));
  const catalog = findingForms.catalog || {};
  const tacticSelect = (entry, index) => {
    const part = `technique-${index}-tactic`;
    const unknown = entry.tactic && !Object.entries(catalog).some(([framework, known]) => known.tactics.some((tactic) => `${framework}:${tactic.id}` === entry.tactic));
    const node = el('select', { id: at(part), 'aria-invalid': wrong.has(part) ? 'true' : undefined, 'aria-describedby': describe(part), onchange: (event) => { entry.tactic = event.target.value; settle(part); keep(); } },
      el('option', { value: '', text: 'Pick a tactic' }),
      Object.entries(catalog).map(([framework, known]) => el('optgroup', { label: `${known.name} ${known.release}` },
        known.tactics.map((tactic) => el('option', { value: `${framework}:${tactic.id}`, text: `${tactic.name} (${tactic.id})` })))),
      unknown ? el('option', { value: entry.tactic, text: entry.tactic.replace(':', ' ') }) : null);
    node.value = entry.tactic;
    return [el('label', { for: at(part), text: 'Tactic' }), node, wrongText(part)];
  };
  const actions = ((obligation && obligation.actions) || []).filter((action) => action.request);
  const actionChoices = [...actions.map((action) => ({ value: action.action_id, text: `${actionLabel(action)}, requested ${formatTime((action.requested || {}).at || action.created_at)}, now ${plainText(action.status)}` })),
    ...model.actions.filter((id) => !actions.some((action) => action.action_id === id)).map((id) => ({ value: id, text: `Action ${id}` }))];
  const severity = el('select', { id: at('severity'), 'aria-required': 'true', 'aria-invalid': wrong.has('severity') ? 'true' : undefined, 'aria-describedby': describe('severity'), onchange: (event) => { model.severity = event.target.value; settle('severity'); keep(); } },
    el('option', { value: '', text: 'Pick one' }), SEVERITIES.map((level) => el('option', { value: level, text: capitalize(level) })));
  severity.value = model.severity;

  const extra = Boolean(model.impact || model.start || model.end || model.parties.length || model.techniques.length || model.response || model.actions.length || model.todo.length || model.owner);
  const open = findingForms.details.has(key) ? findingForms.details.get(key) : extra;

  const form = el('form', {
    class: 'form finding-form', novalidate: 'novalidate', 'aria-labelledby': at('title'),
    // Enter in a one-line box must not save something that can't be edited.
    onkeydown: (event) => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault(); },
    onsubmit: (event) => {
      event.preventDefault();
      if (findingForms.busy.has(key)) return;
      const { problems } = findingToInput(model, 'check');
      void saveFinding(ctx, ref, draft, model, problems);
    },
  },
  el('p', { class: 'hint', text: fixing ? "This adds your correction as a new entry under your name. The finding it corrects stays as it is." : "This is saved under your name as its own entry. It doesn't change anything Zoltra wrote." }),
  fixing ? el('p', { class: 'row-sub' }, `Correcting "${original.subject}" by ${person(original.authored_by)}, ${formatTime(original.recorded_at)}. `, jumpTo(`event-finding-${ref}`, 'Go to it', `form-${ref}`)) : null,
  later.map((other) => el('p', { class: 'row-sub' }, `Already corrected by ${person(other.authored_by)}, ${formatTime(other.recorded_at)}. `, jumpTo(`event-finding-${other.finding_id}`, 'Go to that correction', `form-${ref}`))),
  draftNote(draft, 'finding', { baseText: 'This finding was corrected after you started. Read that correction first.', redraw: async () => { findingForms.said.delete(key); await rerender(); } }),
  box('subject', model, 'subject', 'Title', 300, { tag: 'input', required: true }),
  box('observed', model, 'observed', 'What happened', 1000, { hint: 'Only what the records show.', required: true }),
  box('why', model, 'why', 'Why it matters', 1000, { required: true }),
  checks('records', 'Records you used', refs.map((entry) => ({ value: entry, text: recordName(entry) })), model, 'refs', {
    hint: 'Include records that go against your finding. To use a record from another case, add it to this one from Hunt first.', empty: 'No record is linked to this case. Add one from Hunt first.', onpick: true }),
  list('against', 'What goes against it', 10, () => '', 'Add another', (entry, index) => el('textarea', { id: at(`against-${index}`), maxlength: '500', value: entry, 'aria-label': `What goes against it, ${index + 1}`,
    placeholder: index ? undefined : 'If you found nothing, leave this empty.', oninput: (event) => { model.against[index] = event.target.value; keep(); } })),
  box('unsure', model, 'unsure', "What you're not sure about", 600, { required: true }),
  el('label', { for: at('severity'), text: 'Severity' }), severity, wrongText('severity'),
  el('details', { class: 'original finding-more', open: open || [...wrong].some((part) => /^(start|end|party|technique|response|todo)/.test(part)) ? 'open' : undefined,
    ontoggle: (event) => { findingForms.details.set(key, event.currentTarget.open); } },
  el('summary', { id: at('more'), text: 'Incident details' }),
  el('div', { class: 'finding-more-body' },
    el('p', { class: 'hint', text: 'Impact, times, who is affected, techniques, response, what is left and who owns it. Anything you leave empty is shown as not recorded.' }),
    box('impact', model, 'impact', 'Business impact', 1000),
    el('div', { class: 'finding-pair' }, time('start', model, 'start', 'Started (UTC)'), time('end', model, 'end', 'Ended (UTC)')),
    el('p', { class: 'hint', text: "Write times like 2026-12-02 10:00, in UTC. If you don't know the end, leave it empty." }),
    list('parties', 'Who is affected', 20, () => ({ name: '', kind: '', detail: '' }), 'Add someone', (entry, index) => [
      box(`party-${index}-name`, entry, 'name', 'Name', 200, { tag: 'input' }),
      box(`party-${index}-kind`, entry, 'kind', 'What they are', 80, { tag: 'input', placeholder: 'For example: supplier' }),
      box(`party-${index}-detail`, entry, 'detail', 'How they are affected', 400, { tag: 'input' })]),
    list('techniques', 'Techniques', 8, () => ({ id: '', tactic: '', why: '', refs: [] }), 'Add a technique', (entry, index) => [
      box(`technique-${index}-id`, entry, 'id', 'Technique ID', 80, { tag: 'input', placeholder: 'For example: T1565', hint: 'From MITRE ATT&CK or ATLAS.' }),
      tacticSelect(entry, index),
      box(`technique-${index}-why`, entry, 'why', 'Why it fits', 400),
      checks(`technique-${index}-records`, 'Records that show it', cited.map((value) => ({ value, text: recordName(value) })), entry, 'refs', { empty: 'Pick the records you used first, above.' })]),
    box('response', model, 'response', 'Response so far', 1000),
    obligation || model.actions.length ? checks('actions', 'Actions on this case', actionChoices, model, 'actions', { hint: "Picking an action here doesn't run it, and doesn't show that it worked.", empty: 'No action has been requested on this case.' })
      : el('p', { class: 'hint', text: "Actions on this case couldn't be loaded. Refresh to pick one." }),
    list('todo', 'Still to do', 10, () => ({ summary: '', owner: '', due: '' }), 'Add something to do', (entry, index) => [
      box(`todo-${index}-summary`, entry, 'summary', 'What is left', 400, { tag: 'input' }),
      people(`todo-${index}-owner`, entry, 'owner', 'Who', 'Not recorded'),
      time(`todo-${index}-due`, entry, 'due', 'Due (UTC)')]),
    people('owner', model, 'owner', 'Who owns this finding', 'Not recorded'))),
  el('div', { id: at('said'), class: `finding-said ${said ? said.kind : ''}`, role: 'alert', tabindex: '-1' }, said ? [el('p', { text: said.text }),
    said.problems && said.problems.length ? el('ul', {}, said.problems.map((problem) => el('li', { 'data-fix': at(problem.part) }, el('button', { class: 'link', type: 'button', text: problem.text,
      onclick: () => { const node = document.getElementById(at(problem.part)); if (node) { node.scrollIntoView({ block: 'center' }); node.focus({ preventScroll: true }); } } })))) : null] : null),
  el('div', { class: 'actions' },
    el('button', { id: at('save'), class: 'button', type: 'submit', disabled: busy ? 'disabled' : undefined, text: busy ? 'Saving...' : fixing ? 'Save correction' : 'Save finding' }),
    el('button', { id: at('discard'), class: 'button secondary', type: 'button', disabled: busy ? 'disabled' : undefined, text: !readDraft(draft) ? 'Close' : findingForms.sure.has(key) ? 'Discard all of it' : 'Discard',
      onclick: () => {
        if (readDraft(draft) && !findingForms.sure.has(key)) {
          findingForms.sure.add(key);
          findingForms.said.set(key, { kind: 'warn', text: 'This deletes everything you wrote here. Select Discard all of it to continue.' });
          drawFindings();
          return;
        }
        closeFinding(key, draft);
        drawFindings();
        const back = document.getElementById(fixing ? `correct-${ref}` : 'record-finding');
        if (back) back.focus();
      } }),
    el('span', { class: 'hint', text: "Once saved, it can't be edited. You can add a correction." })));
  const node = section(fixing ? 'Correct a finding' : 'Record a finding', 'Not saved yet', form);
  node.id = at('section');
  node.querySelector('h2').id = at('title');
  return node;
}

function closeFinding(key, draft) {
  clearDraft(draft);
  findingForms.open.delete(key);
  findingForms.details.delete(key);
  findingForms.said.delete(key);
  findingForms.sure.delete(key);
}

// A success status alone doesn't confirm a save: the reply can be cut off after
// its headers. The receipt must be readable and name this case and target.
function isFindingReceipt(result, caseId, ref) {
  const data = result && result.ok ? result.data : null;
  return Boolean(data) && typeof data === 'object' && typeof data.finding_id === 'string' && data.finding_id !== ''
    && data.case_id === caseId && data.corrects_finding_id === (ref === 'new' ? null : ref);
}

async function saveFinding(ctx, ref, draft, model, problems) {
  const caseId = ctx.item.case_id;
  const key = findingKey(caseId, ref);
  const here = () => parseHash().name === 'case' && parseHash().id === caseId;
  // A reply must not take the cursor from someone who has moved on.
  const idle = () => { const node = document.activeElement; return !node || node === document.body || node.id === findingId(ref, 'save'); };
  const say = (kind, text, more) => {
    findingForms.said.set(key, { kind, text, problems: more });
    drawFindings();
    if (!here()) { if (state.me) setNotice(`About your finding on another case page: ${text} Open that case to see it.`, 'error'); return; }
    const node = document.getElementById(findingId(ref, 'said'));
    if (node && idle()) { node.scrollIntoView({ block: 'nearest' }); node.focus({ preventScroll: true }); }
  };
  findingForms.open.add(key);
  findingForms.sure.delete(key);
  if (draftIsStale(draft)) { say('error', `${STALE_DRAFT} The change is described at the top of this form.`); return; }
  if (problems.length) { say('error', 'Not saved yet. Fix these first:', problems); return; }
  // One request ID stays with this text until the server says it was saved, so
  // trying again after a lost reply can't save it twice. A refusal clears it
  // only when nothing sent earlier is still unanswered.
  const unanswered = Boolean(model.sent);
  model.sent = model.sent || requestId();
  if (!unanswered) {
    const original = (ctx.findings || []).find((finding) => finding.finding_id === ref);
    model.sentWith = { at: serverNow(), seen: original ? original.correction_ids : [] };
  }
  const { input } = findingToInput(model, model.sent);
  const sentText = JSON.stringify(model);
  writeDraft(draft, sentText);
  findingForms.busy.add(key);
  findingForms.said.delete(key);
  // An earlier "saved" message must not look like the answer to this save.
  setNotice(null);
  drawFindings();
  let result = null;
  try {
    result = await api(ref === 'new' ? `/api/v1/cases/${encodeURIComponent(caseId)}/findings` : `/api/v1/findings/${encodeURIComponent(ref)}/corrections`, { method: 'POST', body: input });
  } catch { /* No reply. It may or may not be saved. */ }
  findingForms.busy.delete(key);
  const kept = readDraft(draft);
  const typedSince = Boolean(kept) && kept.text !== sentText;
  const forget = () => {
    const now = readDraft(draft);
    const words = now && readFindingText(now.text);
    if (words) { delete words.sent; delete words.sentWith; writeDraft(draft, JSON.stringify(words)); }
  };
  if (isFindingReceipt(result, caseId, ref)) {
    if (typedSince) {
      forget();
      findingForms.said.set(key, { kind: 'warn', text: 'Saved. What you typed after that is still here and is not saved.' });
    } else closeFinding(key, draft);
    setNotice(ref === 'new' ? 'Finding saved under your name.' : 'Correction saved under your name. The finding it corrects is unchanged.', 'ok');
    // Drawn at once, so nothing can be typed into a form that is already saved.
    drawFindings();
    if (!here()) return;
    await rerender();
    const entry = document.getElementById(`event-finding-${result.data.finding_id}`);
    if (entry && !typedSince && here() && idle()) showEntry(entry);
    return;
  }
  const lost = !result || result.ok || result.status >= 500 || result.status === 408 || result.status === 429;
  const conflict = !lost && result.status === 409;
  if (conflict || (!lost && !unanswered)) forget();
  say('error', conflict ? "An earlier version of this was already saved. Look for it in the timeline. What you changed since is still here. To change what was saved, correct that entry."
    : lost ? "We don't know if this was saved. Your text is still here. Save again to find out. It won't be saved twice."
      : `${errorMessage(result, 'This was not saved.')} Your text is still here.`);
  if (conflict && here()) await rerender();
}

const tacticName = (framework, id) => {
  const known = (findingForms.catalog || {})[framework];
  const tactic = known && known.tactics.find((entry) => entry.id === id);
  return tactic ? `${tactic.name} (${id})` : id;
};

function fillTactics() {
  for (const node of document.querySelectorAll('[data-tactic]')) node.textContent = tacticName(node.dataset.framework, node.dataset.tactic);
}

// The incident part of a saved finding. A part nobody filled in is named as
// not recorded. It is never worked out from the text or from the case.
function elevationParts(finding, ctx, person) {
  const { item, obligation } = ctx;
  const spot = `finding-${finding.finding_id}`;
  const parts = [];
  const add = (field, value) => { if (finding[field] !== undefined) parts.push([ELEVATION[field], value(finding[field])]); };
  const each = (field, one) => add(field, (entries) => (entries.length ? entries.map(one) : 'None listed.'));
  add('impact', (text) => text);
  add('time_window', ({ start, end }) => `${formatTime(start)} to ${end ? formatTime(end) : 'an end not recorded'}`);
  each('affected_parties', (party) => el('p', { text: `${party.name}${party.kind ? ` (${party.kind})` : ''}${party.detail ? `. ${party.detail}` : ''}` }));
  each('supported_mappings', (mapping, index) => el('div', { class: 'finding-part' },
    el('p', {}, `${mapping.technique_id}, under `, el('span', { 'data-tactic': mapping.tactic_id, 'data-framework': mapping.framework, text: tacticName(mapping.framework, mapping.tactic_id) }), `, ${mapping.framework === 'atlas' ? 'MITRE ATLAS' : 'MITRE ATT&CK'} ${mapping.release}`),
    el('p', { text: mapping.why }), citeLine(mapping.evidence_refs, `${spot}-technique-${index}`, item.evidence_refs)));
  add('response', (response) => [el('p', { text: response.summary }), response.action_ids.map((id) => {
    const action = ((obligation && obligation.actions) || []).find((entry) => entry.action_id === id);
    return el('p', {}, action ? jumpTo(`event-asked-${id}`, `${actionLabel(action)}, requested ${formatTime((action.requested || {}).at || action.created_at)}`, spot) : `Action ${id}`);
  }), response.action_ids.length ? el('p', { class: 'row-sub', text: "The writer listed these. Their results and checks are separate entries." }) : null]);
  each('remaining_obligations', (entry) => el('div', { class: 'finding-part' }, el('p', { text: entry.summary }),
    el('p', { class: 'row-sub', text: `${entry.owner_principal_id ? `For ${person(entry.owner_principal_id)}` : 'No one named'}. ${entry.due_at ? `Due ${formatTime(entry.due_at)}` : 'No due time recorded'}.` })));
  if ((finding.remaining_obligations || []).length) parts.push(['', el('p', { class: 'row-sub', text: "ARES doesn't record when these are done." })]);
  add('owner_principal_id', (id) => person(id));
  const gaps = Object.keys(ELEVATION).filter((field) => finding[field] === undefined).map((field) => ELEVATION[field].toLowerCase());
  if (gaps.length) parts.push(['Not recorded', capitalize(`${gaps.join(', ')}.`)]);
  return parts;
}

function findingChanges(finding, before) {
  // The order of picked records and actions means nothing.
  const plain = (value) => JSON.stringify(value, (name, entry) => (name === 'evidence_refs' || name === 'action_ids' ? [...entry].sort() : entry));
  const same = (field) => plain({ [field]: finding[field] }) === plain({ [field]: before[field] });
  const changed = Object.keys(FINDING_PARTS).filter((field) => !same(field)).map((field) => FINDING_PARTS[field].toLowerCase());
  return changed.length ? `Changed from the earlier one: ${changed.join(', ')}.` : 'The words are the same as the earlier one.';
}

// ---------- Case timeline ----------
// One dated account of the case, built only from what the server recorded.
// Every entry says who it comes from, so a person's note, a Zoltra statement
// and a system's record can't be taken for each other.
const VOICES = {
  record: 'Source record', erp: 'ERP', ares: 'ARES', check: 'ARES check', person: 'Analyst', zoltra: 'Zoltra', reply: 'Customer reply',
  unnamed: 'No name saved', unknown: 'Author unknown', unsourced: 'Source not recorded',
};

function showEntry(node) {
  revealPart(node);
  // A long entry starts at its title, so its name and time are in view.
  node.scrollIntoView({ block: node.offsetHeight > window.innerHeight / 2 ? 'start' : 'center' });
  node.focus({ preventScroll: true });
  node.classList.add('landed');
  node.addEventListener('blur', () => node.classList.remove('landed'), { once: true });
}

function jumpTo(id, text, spot = 'to') {
  return el('button', {
    id: `go-${spot}-${id}`, class: 'link', type: 'button', text,
    onclick: () => {
      const node = document.getElementById(id);
      if (node) showEntry(node);
    },
  });
}

// Links to exact stored records by name. Names fill in when they load.
function citeLine(refs, spot, evidenceRefs) {
  if (!Array.isArray(refs) || !refs.length) return 'No record named.';
  return refs.map((ref, index) => {
    const link = el('a', { id: `cite-${spot}-${index}`, class: 'state-link' });
    const fill = () => {
      const record = storedRecords.get(ref);
      link.setAttribute('href', searchHash({ q: record ? record.subject.native_invoice_id : undefined, record: ref }));
      link.textContent = `Record ${record ? record.native_id : ref}`;
    };
    fill();
    if (!storedRecords.has(ref)) void readStored(ref).then(() => holdPlace(fill));
    return el('p', {}, link, evidenceRefs.includes(ref) ? null : ' (not added to this case)');
  });
}

// One statement by a person or by Zoltra, with its limits beside it.
function statement(parts) {
  return el('dl', { class: 'facts' }, parts.filter(Boolean).map(([label, value]) => [el('dt', { text: label }), el('dd', {}, value)]));
}

const READ_FIELDS = {
  on_hold: 'On hold', workflow_state: 'Step', status: 'Status', is_paid: 'Paid', outstanding_amount: 'Left to pay',
  grand_total: 'Total', supplier: 'Supplier', bill_no: 'Supplier bill',
};

// What differs between two ERP reads of the same invoice.
function readChanges(before, after) {
  if (!before || !after) return [];
  const shown = (value) => (value === true ? 'yes' : value === false ? 'no' : value === null || value === undefined || value === '' ? 'not recorded' : String(value));
  return Object.keys(READ_FIELDS).map((key) => {
    const unit = READ_CURRENCY[key];
    if (before[key] === after[key] && (!unit || before[unit] === after[unit])) return null;
    if (!unit) return `${READ_FIELDS[key]}: ${shown(before[key])}, then ${shown(after[key])}.`;
    // The same number with one currency missing doesn't show that anything changed.
    if (before[key] === after[key] && !(before[unit] && after[unit])) {
      return `${READ_FIELDS[key]}: ${amountIn(after[key], after[unit] || before[unit])} in the ${after[unit] ? 'later' : 'earlier'} read. The ${after[unit] ? 'earlier' : 'later'} read has the same number, but its currency wasn't recorded.`;
    }
    return `${READ_FIELDS[key]}: ${readAmount(before, key)}, then ${readAmount(after, key)}.`;
  }).filter(Boolean);
}

function spanText(from, to) {
  const minutes = Math.round((Date.parse(to) - Date.parse(from)) / 60000);
  if (!Number.isFinite(minutes) || minutes < 1) return '';
  if (minutes < 60) return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

// Whether a check found only what a finished release through ARES had already
// done. The release must name this hold, its own ERP read must show this invoice
// off hold, and the check must come after it and find that exact ERP change. An
// earlier or later change may be a real loss, even of a newer hold. A request is
// not a release. If anything is missing or unclear, the lapse stays a lapse.
function followsRelease(conflict, release, invoice) {
  const target = release && (release.targets || []).find((entry) => entry.invoice_name === invoice && RELEASED.includes(entry.outcome));
  const after = target && target.after;
  const read = conflict.current_readback;
  if (!after || !read || conflict.kind !== 'released_by_finance') return false;
  if (after.name !== invoice || read.name !== invoice || after.on_hold !== false || read.on_hold !== false) return false;
  return Boolean(after.modified_at) && conflict.appeared_at === after.modified_at
    && Date.parse(conflict.observed_at) >= Date.parse(target.completed_at);
}

// Every scheduled check the server saved for this case, or null if it sent none.
function scheduledRuns(obligation) {
  const runs = obligation && obligation.recheck && obligation.recheck.runs;
  return Array.isArray(runs) ? runs : null;
}

const RUN_WHY = {
  grant_expired: 'It ran because the standing grant had expired.',
  due_and_grant_expired: 'It was due, and the standing grant had expired.',
};
const RUN_FOUND = {
  held: 'hold in place', conflict: 'a change', not_held: 'hold not found', unknown: "couldn't tell",
};

// A batch hold's saved check has one result for the action. The request lists
// invoices, but some may never have been held, so the list says nothing about
// which ones were held or checked.
function isBatch(action) {
  return Boolean(action && action.request && action.request.capability === 'bill.batch_hold');
}

const batchScope = (many) => `${many ? 'Recorded results' : 'Recorded result'} for the batch hold. No result is listed for each invoice, so this doesn't show which requested invoices were held or checked.`;

// Only a saved change names an invoice.
function namedChange(conflict, peer) {
  const name = conflict && conflict.current_readback && conflict.current_readback.name;
  if (name && peer) return `The saved change names only the peer invoice, ${name}.`;
  return name ? `The saved change names only ${name}. It doesn't say what was found on the rest of the batch.` : null;
}

// A saved run of a later check on an edited invoice. The server stores the first
// finding's time and result with it, so only its own saved time tells it apart.
function editedRun(run, action) {
  const { conflict } = (action && action.recheck) || {};
  return Boolean(conflict && conflict.kind === 'edited' && action.reason === 'edited' && run.action_id === action.action_id && !run.notification_id
    && run.outcome === 'conflict' && Date.parse(run.recorded_at) > Date.parse(conflict.observed_at) && !(Date.parse(run.checked_at) > Date.parse(conflict.observed_at)));
}

function runFound(run, batch) {
  if (batch) return run.outcome ? `batch result: ${plainText(run.outcome)}` : '';
  return RUN_FOUND[run.outcome] || plainText(run.outcome);
}

// One scheduled check, as history. It says what the check found at that time and
// never what is true now. Good checks in a row can be shown as one entry.
function runEvent(run, context) {
  const { batch, change, after, extra, many } = context;
  const quiet = (text) => el('p', { class: 'row-sub', text });
  const [title, tone, text] = batch && run.outcome ? [`Scheduled batch check result: ${plainText(run.outcome)}`, run.outcome === 'held' ? '' : 'warn', null] : {
    held: ['Scheduled check found the hold in place', '', null],
    conflict: ['Scheduled check found a change', 'warn', "What changed isn't recorded. Don't assume the hold was still in place."],
    not_held: ['Scheduled check did not find the hold', 'warn', null],
    unknown: ["Scheduled check couldn't confirm the hold", 'warn', "This doesn't show whether the hold was in place."],
  }[run.outcome] || (run.outcome ? [`Scheduled check result: ${plainText(run.outcome)}`, 'warn', null]
    : ['Scheduled check: result not recorded', 'warn', "Don't read this as a good check or a lapse."]);
  return { id: `event-run-${run.run_id}`, at: run.checked_at, near: run.recorded_at, voice: 'check', tone, title, run,
    batch, again: () => runEvent(run, { ...context, many: true }), fold: run.outcome === 'held' && run.checked_at ? run.action_id : null, body: [
      text ? el('p', { text }) : null,
      batch && run.outcome ? el('p', { text: batchScope(many) }) : null,
      batch && change ? el('p', { text: change }) : null,
      batch && run.outcome === 'conflict' && !change ? el('p', { text: "What changed isn't recorded. Don't assume any hold was still in place." }) : null,
      run.outcome === 'held' ? after(run.checked_at, many) : null,
      run.checked_at && run.outcome ? null : quiet(`ARES saved this entry ${formatTime(run.recorded_at) || 'at a time not recorded'}.`),
      RUN_WHY[run.trigger] && !many ? quiet(RUN_WHY[run.trigger]) : null,
      extra ? extra(many) : null] };
}

// Good checks of one hold with nothing else between them. Every time stays
// listed, so a gap between checks can still be seen.
function foldedRuns(events) {
  const first = events[0];
  // Built again, because the single entry keeps its own parts.
  const last = events.at(-1).again();
  const key = `checks-${first.run.run_id}`;
  return { ...last, id: `event-${key}`, at: first.at, when: `${formatTime(first.at)} to ${formatTime(last.at)}`,
    title: first.batch ? `${events.length} scheduled batch checks in a row, each with the result: ${plainText(first.run.outcome)}`
      : last.title.replace('Scheduled check', `${events.length} scheduled checks in a row`), body: [
      last.body,
      el('details', { class: 'original', ontoggle: (event) => { state.openSources[event.currentTarget.open ? 'add' : 'delete'](key); }, open: state.openSources.has(key) ? 'open' : undefined },
        el('summary', { id: `source-${key}`, text: 'Show each check' }),
        el('ol', { class: 'run-list' }, events.map(({ run, batch }) => el('li', { text: `${formatTime(run.checked_at)}: ${runFound(run, batch)}${RUN_WHY[run.trigger] ? `. ${RUN_WHY[run.trigger]}` : ''}` })))),
    ] };
}

// Requests, decisions, results and checks for each hold or release. A request
// never reads as a result, and a result never reads as an independent check.
function actionEvents({ obligation }, person) {
  if (!obligation) return [];
  const invoice = obligation.native_invoice_id;
  const events = [];
  const quiet = (text) => el('p', { class: 'row-sub', text });
  const actions = (obligation.actions || []).filter((action) => action.request);
  const conflicts = foundChanges(obligation);
  const { action: newest } = protectionOf(obligation);
  const elsewhere = newest ? lossFoundElsewhere(obligation, newest) : null;
  // What ended a hold: a loss its own check found or, for the newest hold, one
  // that an earlier hold's check found.
  const lossesOf = (id) => [...conflicts.filter((entry) => entry.actionId === id && !conflictIsAboutPeer(obligation, entry.conflict, id)
    && !explainedBy(obligation, entry.conflict, id)), ...(elsewhere && newest.action_id === id ? [elsewhere] : [])];
  for (const action of actions) {
    const id = action.action_id;
    const name = actionLabel(action);
    const asked = action.requested || {};
    const agent = asked.kind === 'agent';
    const decided = action.decision || {};
    const target = (action.targets || []).find((entry) => entry.invoice_name === invoice) || null;
    const held = tookEffect(action, invoice);
    const released = wasReleased(action, invoice);
    const release = held ? releaseOf(obligation, id) : null;
    events.push({ id: `event-asked-${id}`, at: asked.at || action.created_at, voice: agent ? 'zoltra' : 'person', title: `${name} requested`, body: [
      el('p', { text: `${asked.by ? (agent ? `Agent ${asked.by}` : person(asked.by)) : 'Name not recorded'}. ${action.status === 'awaiting_decision' ? 'It is waiting for a decision.' : 'A request alone changes nothing on the invoice.'}` }),
      action.request.purpose ? el('blockquote', { class: 'note-text', text: action.request.purpose }) : null] });
    const grant = action.authorization && action.authorization.kind === 'standing_grant' ? action.authorization : null;
    if (grant) {
      events.push({ id: `event-allowed-${id}`, at: grant.checked_at, voice: 'ares', title: `${name} allowed by a standing grant`, body: [quiet(`${capitalize(grantOf(action))}. Nobody decided this one by hand.`)] });
    } else if (decided.recorded_at && ['approved', 'declined'].includes(decided.state)) {
      events.push({ id: `event-decided-${id}`, at: decided.recorded_at, voice: 'person', title: `${name} ${decided.state}`, body: [
        el('p', { text: `${decided.principal_id ? person(decided.principal_id) : 'Name not recorded'}.` }),
        decided.reason ? el('blockquote', { class: 'note-text', text: decided.reason }) : null] });
    }
    if (held || released) {
      const lost = held ? lossesOf(id).find((entry) => (entry.conflict.current_readback || {}).name === invoice) : null;
      const after = target.after || {};
      events.push({ id: `event-done-${id}`, at: target.completed_at, voice: 'erp', title: held ? 'Hold carried out' : 'Hold released through ARES', body: [
        el('p', { text: `The ERP showed the invoice ${held ? 'on hold' : 'off hold'} right after${after.modified_by ? `, changed by ${after.modified_by}` : ''}.` }),
        lost ? el('p', { class: 'fact-note' }, `This hold worked at the time. It ${holdGone(lost.conflict, invoice) ? 'was gone' : 'could no longer be confirmed'} by ${formatTime(lost.conflict.observed_at)}. `, jumpTo(`event-found-${lost.actionId}-${lost.conflict.appeared_at}`, 'Go to the lapse', lost.actionId === id ? 'to' : id))
          : release ? el('p', { class: 'fact-note', text: 'This hold was released later.' }) : null] });
    } else if (resultUnknown(action, invoice)) {
      events.push({ id: `event-done-${id}`, at: action.updated_at, voice: 'ares', tone: 'warn', title: `${name}: result not known`, body: [
        quiet('The invoice may or may not have changed. The time shown is the last update.')] });
    } else if (['refused', 'needs_investigation', 'partial', 'executed'].includes(action.status)) {
      const why = (action.refused && action.refused.code) || action.reason || (target && target.outcome);
      events.push({ id: `event-done-${id}`, at: (action.refused && action.refused.at) || action.updated_at, voice: 'ares', title: `${name} not carried out`, body: [
        neverBegan(action) ? el('p', { text: NEVER_BEGAN }) : quiet(why ? `Reason: ${plainText(why)}.` : 'The reason isn\'t recorded.'), pauseWords(action, state.casePauses) ? el('p', { text: pauseWords(action, state.casePauses) }) : null] });
    }
    const { recheck, checks, confirmed } = holdChecks(obligation, action);
    const elsewhere = checkedInstead(action, invoice);
    const batch = isBatch(action);
    const mineOnly = conflicts.filter((entry) => entry.actionId === id);
    // A good check says what was true then. If the hold was lost or released
    // after it, the entry says so too. For a batch it names the invoice the saved
    // conflict names, which may not be this case's.
    const afterCheck = (at, many) => {
      const lost = lossesOf(id).find((entry) => (batch || (entry.conflict.current_readback || {}).name === invoice)
        && Date.parse(entry.conflict.observed_at) > Date.parse(at));
      const freed = release && release.targets.find((entry) => entry.invoice_name === invoice);
      return el('p', { class: lost ? 'fact-note' : 'row-sub', text: lost
        ? `${batch ? 'That was the result then' : 'That was true then'}. The hold ${batch ? `on ${(lost.conflict.current_readback || {}).name || invoice} ` : ''}${holdGone(lost.conflict, (lost.conflict.current_readback || {}).name || invoice) ? 'was gone' : 'could no longer be confirmed'} by ${formatTime(lost.conflict.observed_at)}.`
        : freed && Date.parse(freed.completed_at) > Date.parse(at) ? `That was ${batch ? 'the result' : 'true'} then. The hold ${batch ? `on ${invoice} ` : ''}was released later.`
          : `This is what the ${many ? 'checks' : 'check'} found then. Current state, above, says what is known now.` });
    };
    const saved = (scheduledRuns(obligation) || []).filter((run) => run.action_id === id);
    const again = saved.filter((run) => editedRun(run, action));
    const runs = saved.filter((run) => !again.includes(run));
    const check = editedCheck(action, invoice);
    // The page gets only the newest result, so an older check is listed without one.
    const newest = check ? again.filter((run) => Date.parse(run.recorded_at) >= Date.parse(check.checked_at)).at(-1) : null;
    for (const run of again.filter((entry) => entry !== newest)) {
      events.push({ id: `event-run-${run.run_id}`, at: run.recorded_at, voice: 'check', title: 'Check read the changed invoice again', body: [
        quiet("What this one found isn't listed. ARES sends this page only the newest result.")] });
    }
    if (check) {
      events.push({ id: `event-edited-${id}`, at: check.checked_at, voice: 'check', tone: check.outcome === 'not_held' ? '' : 'warn', title: `Newest check ${editedFound(check)}`, body: [
        el('p', { text: editedReadWords({ check, finder: action }) }), quiet(`ARES recorded: ${check.detail}`),
        quiet("The first finding stays on record. This check doesn't show who changed the hold, and it doesn't approve a new one.")] });
    }
    // A check that found a change already has its own entry below, so the saved
    // run is noted there instead of being counted twice.
    const foundBy = (conflict, noticeId) => runs.find((run) => (noticeId && run.notification_id === noticeId)
      || (run.outcome === 'conflict' && run.checked_at === conflict.observed_at));
    const changeOf = (run) => {
      const { conflict } = mineOnly.find((entry) => foundBy(entry.conflict, entry.noticeId) === run) || {};
      return namedChange(conflict, conflict && conflictIsAboutPeer(obligation, conflict, id));
    };
    const merged = held ? mineOnly.map((entry) => foundBy(entry.conflict, entry.noticeId)) : [];
    const latestGood = confirmed ? runs.find((run) => run.outcome === 'held' && run.checked_at === recheck.last_confirmed_at) : null;
    const others = checks.length - runs.length - (confirmed && !latestGood ? 1 : 0);
    // A batch check doesn't say which account read it, and isn't counted as
    // connector work, so neither is claimed.
    const goodCheck = (many) => (batch && latestGood ? [quiet("Other checks of this hold may have finished. Any without a saved result isn't listed here.")] : [
      quiet(`A different ERP account did ${many ? 'the latest one' : 'this check'}.`),
      others > 0 ? quiet(`${others === 1 ? '1 other check' : `${others} other checks`} of this hold also finished. What ${others === 1 ? 'it' : 'they'} found isn't listed here.`) : null]);
    for (const run of runs.filter((entry) => !merged.includes(entry))) {
      events.push(runEvent(run, { batch, change: changeOf(run), after: afterCheck, extra: run === latestGood ? goodCheck : null }));
    }
    if (!held) continue;
    if (confirmed && !latestGood) {
      events.push({ id: `event-checked-${id}`, at: recheck.last_confirmed_at, voice: 'check', title: `Independent check found the hold ${elsewhere ? `on ${elsewhere} ` : ''}in place`, body: [
        elsewhere ? el('p', { class: 'fact-note', text: 'This check was about that invoice, not the one in this case.' }) : null,
        afterCheck(recheck.last_confirmed_at), goodCheck()] });
    }
    if (checks.length && !runs.some((run) => run.checked_at === recheck.last_checked_at && run.outcome === recheck.last_result) && !(Date.parse((recheck.conflict || {}).observed_at) >= Date.parse(recheck.last_checked_at)) && ['unknown', 'not_held'].includes(recheck.last_result)) {
      events.push({ id: `event-unsure-${id}`, at: recheck.last_checked_at, voice: 'check', tone: 'warn', title: recheck.last_result === 'not_held' ? 'Check did not find the hold' : "Check couldn't confirm the hold", body: [] });
    }
    for (const { conflict, noticeId } of mineOnly) {
      const read = conflict.current_readback || {};
      const peer = conflictIsAboutPeer(obligation, conflict, id);
      const mine = !read.name || read.name === invoice;
      const gone = holdGone(conflict, invoice);
      const expected = explainedBy(obligation, conflict, id);
      const about = mine ? 'The invoice' : `Invoice ${read.name}`;
      events.push({ id: `event-changed-${id}-${conflict.appeared_at}`, at: conflict.appeared_at, voice: 'erp', tone: expected ? '' : peer ? 'warn' : 'danger',
        title: conflict.kind === 'released_by_finance' && mine ? 'Hold released in the ERP' : `${peer ? `Peer invoice ${read.name}` : about} ${conflict.kind === 'paid' ? 'was paid' : 'changed'}`, body: [
          el('p', { text: `${read.modified_by ? `Changed by ${read.modified_by}` : 'Who changed it isn\'t recorded'}. The reason isn't recorded.` }),
          readChanges(conflict.previous_readback, read).map(quiet)] });
      const late = spanText(conflict.appeared_at, conflict.observed_at);
      const run = foundBy(conflict, noticeId);
      events.push({ id: `event-found-${id}-${conflict.appeared_at}`, at: conflict.observed_at, voice: 'check', tone: expected ? '' : peer ? 'warn' : 'danger',
        title: expected ? EXPLAINED[expected][0] : peer ? 'Check found the peer invoice had changed' : 'Protection lapsed', body: [
          el('p', { text: peer ? 'The hold on this invoice was still in place.'
            : expected === 'newer' ? 'This check was for an earlier hold that had already been released.'
            : !mine ? `A check found the batch hold no longer covers ${read.name}.`
              : gone ? 'A check found the hold gone.' : "A check found the invoice no longer matches what was held, so the hold can't be relied on." }),
          late ? quiet(`Found ${late} after the change.`) : null,
          run && batch && !peer && read.name ? quiet(namedChange(conflict)) : null,
          run ? quiet(`This was a scheduled check.${RUN_WHY[run.trigger] ? ` ${RUN_WHY[run.trigger]}` : ''}${run.outcome ? '' : " The check's own result: not recorded."}`) : null] });
    }
  }
  const replies = repliesOf(obligation) || [];
  for (const [index, reply] of replies.entries()) {
    const { label, tone, text } = replyState(reply);
    const work = (obligation.work_items || []).find((entry) => entry.work_id === reply.work_id);
    const sent = reply.reply_article;
    const words = (sent && sent.body) || reply.body;
    const over = [...conflicts.filter((entry) => entry.actionId === reply.action_id && !conflictIsAboutPeer(obligation, entry.conflict, reply.action_id)),
      ...lossesOf(reply.action_id)].some((entry) => sent && Date.parse(entry.conflict.observed_at) > Date.parse(sent.created_at));
    events.push({ id: `event-reply-${index}`, at: (sent && sent.created_at) || reply.finished_at || (work && work.created_at), voice: 'reply', tone: tone === 'ok' ? '' : tone,
      title: `Customer reply: ${label.toLowerCase()}`, body: [
        el('p', { text: `${reply.ticket_id ? `Ticket ${reply.ticket_id}. ` : ''}${text}${laterFound(replies, reply) ? LATER_FOUND : ''}` }),
        words ? el('blockquote', { class: 'note-text', text: words }) : null,
        over ? el('p', { class: 'fact-note', text: 'The hold behind this reply is no longer confirmed. Check what the customer was told.' }) : null] });
  }
  return events;
}

function changeEvents({ item, changes, labels }) {
  return changes.map((change) => {
    const input = (change.change && change.change.input) || {};
    const refs = input.evidence_ref ? [input.evidence_ref] : null;
    return { id: `event-change-${change.revision}`, at: change.recorded_at, voice: 'person',
      title: `${change.principal_label || labels[change.principal_id] || 'Lab member'} ${changeSummary(change.change)}`, body: [
        refs ? citeLine(refs, `change-${change.revision}`, item.evidence_refs) : null,
        input.note || input.reason ? el('blockquote', { class: 'note-text', text: input.note || input.reason }) : null,
        el('p', { class: 'row-sub', text: `Case revision ${change.revision}` })] };
  });
}

function findingEvents({ item, findings, obligation }, person) {
  const byId = new Map((findings || []).map((finding) => [finding.finding_id, finding]));
  return (findings || []).map((finding) => {
    const id = `event-finding-${finding.finding_id}`;
    const fixes = finding.corrects_finding_id;
    const later = (finding.correction_ids || []).map((other) => byId.get(other)).filter(Boolean);
    return { id, at: finding.recorded_at, voice: 'person', contrary: (finding.contrary_evidence || []).length > 0,
      title: `${person(finding.authored_by)} recorded a ${fixes ? 'correction' : 'finding'}: ${finding.subject}`, body: [
        fixes ? el('p', {}, 'It corrects an earlier finding. ', byId.has(fixes) ? jumpTo(`event-finding-${fixes}`, 'Go to the one it corrects', finding.finding_id) : null) : null,
        later.map((other) => el('p', { class: 'fact-note' }, `Corrected ${formatTime(other.recorded_at)} by ${person(other.authored_by)}. The text here is unchanged. `, jumpTo(`event-finding-${other.finding_id}`, 'Go to the correction', finding.finding_id))),
        statement([
          ['Saw', finding.observed_behavior], ['Why it matters', finding.why],
          ['Against it', (finding.contrary_evidence || []).length ? finding.contrary_evidence.map((text) => el('p', { text })) : 'Nothing written.'],
          ['Not sure about', finding.uncertainty], ['Severity', capitalize(plainText(finding.severity))],
          ['Based on', citeLine(finding.evidence_refs, `finding-${finding.finding_id}`, item.evidence_refs)],
          ...elevationParts(finding, { item, obligation }, person)]),
        fixes && byId.has(fixes) ? el('p', { class: 'row-sub', text: findingChanges(finding, byId.get(fixes)) }) : null,
        state.me.can_write ? el('p', {}, el('button', { id: `correct-${finding.finding_id}`, class: 'link', type: 'button', text: 'Correct this finding', 'aria-label': `Correct this finding: ${finding.subject}`,
          onclick: () => { openFinding(item.case_id, finding.finding_id); } })) : null] };
  });
}

// Handoffs whose saved next check names this exact case, newest first. The writer,
// the receiver, the check's owner and an acknowledgement are separate facts. None
// is worked out from another, and none shows that the check was done.
function handoffEvents({ handoffs }, person) {
  return (handoffs || []).map((entry, index) => {
    const id = `event-handoff-${entry.handoff_id}`;
    const check = entry.next_check;
    const from = entry.created_by_label || person(entry.created_by);
    const to = entry.receiver_label || person(entry.receiver_principal_id);
    const owner = entry.next_check_owner_label || person(check.owner_principal_id);
    const ack = entry.acknowledgement;
    const newer = index ? handoffs[0] : null;
    return { id, at: entry.created_at, voice: 'person', tone: entry.acknowledged || newer ? '' : 'warn',
      title: `${from} handed off to ${to}, with a next check for this case`, body: [
        newer ? el('p', { class: 'fact-note' }, 'A newer handoff also names a next check for this case. ', jumpTo(`event-handoff-${newer.handoff_id}`, 'Go to the newest', entry.handoff_id)) : null,
        statement([
          ['Next check', el('span', { class: 'check-text', text: check.summary })],
          ['Who owns it', `${owner}.${check.owner_principal_id === entry.receiver_principal_id ? '' : ` ${to} received the handoff but doesn't own this check.`}`],
          ['Due', `${formatTime(check.due_at)}.${Date.parse(check.due_at) < serverNow() ? ' That time has passed.' : ''}`],
          ['Acknowledged', entry.acknowledged
            ? (ack ? `By ${person(ack.acknowledged_by)}, ${formatTime(ack.acknowledged_at)}.` : "Yes. Who did it and when isn't recorded.")
            : 'Not yet.']]),
        el('p', { class: 'row-sub', text: "ARES doesn't record whether this check was done." }),
        el('p', {}, el('a', { id: `handoffs-from-${entry.handoff_id}`, class: 'state-link', href: '#/handoffs', text: 'Open Handoffs' }))] };
  });
}

// One review can cover several records. Only what it said about this case belongs here.
function outputsAbout(item, turn) {
  const { scope } = item;
  return (Array.isArray(turn.outputs) ? turn.outputs : []).filter((output) => (output.evidence_refs || []).some((ref) => item.evidence_refs.includes(ref))
    || (output.subject && output.subject.org_id === scope.org_id && output.subject.source === scope.source && output.subject.native_invoice_id === scope.native_invoice_id));
}

const TURN_TITLES = { running: 'Zoltra was reviewing at the last contact. No answer yet', cancelling: 'A Zoltra review is being stopped', accepted: 'Zoltra accepted a review. No answer yet' };

function zoltraEvents({ item, turns, obligation }) {
  const source = obligation && obligation.observation && obligation.observation.record;
  return (turns || []).flatMap((turn) => {
    const id = `event-turn-${turn.turn_id}`;
    const outputs = outputsAbout(item, turn);
    const at = (turn.result && turn.result.recorded_at) || turn.created_at;
    if (!outputs.length) {
      const failed = turn.status === 'failed' || turn.status === 'cancelled';
      return [{ id, at: turn.created_at, voice: 'zoltra', tone: failed ? 'warn' : '',
        title: failed ? `Zoltra review ${plainText(turn.status)}` : turn.status === 'completed' ? 'Zoltra finished a review with nothing about this case' : TURN_TITLES[turn.status] || 'Zoltra was asked to review. No answer yet', body: [
          failed && turn.error && turn.error.summary ? el('p', { text: turn.error.summary }) : null,
          failed || turn.status === 'completed' ? null : el('p', { class: 'row-sub', text: `Zoltra's connection was ${plainText(turn.connection) || 'unknown'}${turn.checked_at ? ` when checked ${formatTime(turn.checked_at)}` : ''}.` })] }];
    }
    return outputs.map((output, index) => ({ id: `${id}-${index}`, at, voice: 'zoltra', contrary: (output.contrary_evidence || []).length > 0,
      title: 'Zoltra stated', body: [
        turn.result && turn.result.state === 'stale' ? el('p', { class: 'fact-note', text: 'The records had changed by the time this was saved.' }) : null,
        statement([
          ['Saw', [output.observed_behavior || 'No text recorded.', amountNote(`${output.observed_behavior || ''} ${output.why || ''} ${output.uncertainty || ''}`, source)]],
          output.why ? ['Why it matters', output.why] : null,
          ['Against it', (output.contrary_evidence || []).length ? output.contrary_evidence.map((text) => el('p', { text: String(text) })) : 'Nothing written.'],
          ['Not sure about', output.uncertainty || 'Nothing written.'],
          ['Based on', citeLine(output.evidence_refs, `${turn.turn_id}-${index}`, item.evidence_refs)]])] }));
  });
}

// Who recorded an inquiry or its conclusion, from that entry's own author. The
// case owner and the other entry's author are never used in its place. Only the
// server knows if a label is a saved name or a stand-in, because the two can read
// the same. If it doesn't say, the author is unknown and no name is shown.
function recordedAuthor(entry) {
  const name = entry.recorded_by_label;
  const source = name ? entry.recorded_by_label_source : null;
  const quiet = (text) => el('p', { class: 'row-sub', text });
  if (source === 'profile') return { name, voice: 'person', note: null };
  if (source === 'fallback') {
    return { name, voice: 'unnamed', note: quiet(`No name is saved for this author. "${name}" is a stand-in, so it doesn't show who this was, or whether it was a person.`) };
  }
  return { name: 'An unknown author', voice: 'unknown', note: quiet("ARES couldn't confirm who recorded this.") };
}

// When an answer was saved and what wrote it, from that answer's own fields. The
// question's and conclusion's times and authors are never used in their place.
function answerFacts(question) {
  const at = Number.isFinite(Date.parse(question.answer_recorded_at)) ? question.answer_recorded_at : null;
  const voice = ['zoltra', 'ares'].includes(question.answer_source) ? question.answer_source : 'unsourced';
  const gaps = [
    at ? null : "The time of this answer isn't recorded, so it's shown with its question.",
    voice === 'unsourced' ? "The record doesn't say whether Zoltra or ARES itself wrote this answer." : null].filter(Boolean);
  return { at, voice, note: gaps.length ? el('p', { class: 'row-sub', text: gaps.join(' ') }) : null };
}

function inquiryEvents({ item, inquiries }) {
  return (inquiries || []).flatMap((inquiry) => {
    const id = `event-inquiry-${inquiry.inquiry_id}`;
    const questions = Array.isArray(inquiry.questions) ? inquiry.questions : [];
    const asker = recordedAuthor(inquiry);
    const asked = { id, at: inquiry.recorded_at, voice: asker.voice, title: `${asker.name} asked ${questions.length === 1 ? '1 question' : `${questions.length} questions`}`, body: [
      asker.note,
      questions.map((question) => el('p', { text: `${question.question}${question.result ? '' : question.rejection ? (question.rejection.reason === 'child_error' ? ' The answer failed.' : ` No answer was accepted (${plainText(question.rejection.reason)}).`) : ' No answer yet.'}` }))] };
    const answers = questions.flatMap((question, index) => {
      if (!question.result) return [];
      const { at, voice, note } = answerFacts(question);
      return [{ id: `${id}-${index}`, at, near: inquiry.recorded_at, voice, title: `Answer: ${question.question}`, body: [
        note,
        statement([['Answer', question.result.finding], ['Not sure about', question.result.uncertainty],
          ['Based on', citeLine(question.result.evidence_refs, `${inquiry.inquiry_id}-${index}`, item.evidence_refs)]])] }];
    });
    const { synthesis } = inquiry;
    const writer = synthesis ? recordedAuthor(synthesis) : null;
    return [asked, ...answers, synthesis ? { id: `${id}-end`, at: synthesis.recorded_at, voice: writer.voice, title: `${writer.name} wrote a conclusion from the answers`, body: [
      writer.note,
      el('blockquote', { class: 'note-text', text: synthesis.synthesis }),
      statement([['Covers', questions.filter((question) => (synthesis.question_ids || []).includes(question.question_id)).map((question) => el('p', { text: question.question }))],
        ['Based on', citeLine(synthesis.case_refs, `${inquiry.inquiry_id}-end`, item.evidence_refs)]])] } : null].filter(Boolean);
  });
}

// Facts that describe the item itself. Others, such as a message's sender,
// are meant to differ from record to record.
const ITEM_FACTS = ['payee', 'supplier', 'vendor', 'bill_no', 'bill_ref', 'status', 'workflow_state', 'on_hold', 'is_paid', 'outstanding_amount_minor'];

// Values that differ between records on this case about the same item. It only
// compares what was stored. It never picks a winner or joins on a number alone.
function recordDifferences(records) {
  const found = [];
  const groups = new Map();
  for (const record of records) {
    const key = JSON.stringify([record.subject.org_id, record.subject.source, record.subject.native_invoice_id]);
    groups.set(key, [...(groups.get(key) || []), record]);
  }
  for (const group of groups.values()) {
    const seen = new Map();
    const note = (label, value, record) => {
      if (!seen.has(label)) seen.set(label, new Map());
      const values = seen.get(label);
      values.set(value, [...(values.get(value) || []), record]);
    };
    for (const record of group) {
      const amount = formatAmount(record);
      if (amount) note('amount', amount, record);
      for (const [key, value] of Object.entries(record.facts && typeof record.facts === 'object' ? record.facts : {})) {
        if (!ITEM_FACTS.includes(key) || !['string', 'number', 'boolean'].includes(typeof value)) continue;
        // Stored in hundredths. The record's currency is for the invoice total, not for this.
        if (key === 'outstanding_amount_minor') note('left to pay', /^\d+$/.test(value) ? amountIn(Number(value) / 100) : String(value), record);
        else note(plainText(key), String(value), record);
      }
    }
    for (const [label, values] of seen) if (values.size > 1) found.push({ label, item: group[0].subject.native_invoice_id, values: [...values] });
  }
  return found;
}

function differencesBlock(records, contrary) {
  const found = recordDifferences(records);
  if (!found.length && !contrary.length) return null;
  return el('div', { id: 'case-differences', class: 'state-block warn' },
    el('h3', { text: 'Where the evidence differs' }),
    found.length ? [
      el('dl', { class: 'facts' }, found.map(({ label, item, values }) => [
        el('dt', { text: capitalize(label) }),
        el('dd', {}, values.map(([value, from]) => el('p', {}, `${value}: `,
          from.map((record, index) => [index ? ', ' : '', jumpTo(`event-record-${record.ref}`, `record ${record.native_id}`, label.replaceAll(' ', '-')), record.occurred_at ? ` (${formatTime(record.occurred_at)})` : ' (time not recorded)']))),
        found.some((other) => other.item !== item) ? el('p', { class: 'row-sub', text: `For ${item}.` }) : null)])),
      el('p', { class: 'row-sub', text: "It may have changed over time, or one may be wrong. ARES hasn't decided which." }),
    ] : null,
    contrary.map((event) => el('p', {}, 'Evidence against a finding: ', jumpTo(event.id, event.title, 'against'))),
  );
}

function missingBlock(input, records, failed) {
  const { item, obligation, turns, findings, inquiries, links, handoffs, all } = input;
  const missing = [];
  const lost = [[turns, "Zoltra's reviews"], [findings, "Analysts' findings"], [inquiries, 'Questions and answers'], [links, 'Related cases'], [handoffs, 'Handoffs']].filter(([part]) => !part).map(([, name]) => name);
  if (!obligation) lost.unshift('Holds, checks and customer replies');
  for (const name of lost) missing.push(`${name} couldn't be loaded. There may be some.`);
  if (failed) missing.push(`${failed === 1 ? "1 record couldn't" : `${failed} records couldn't`} be loaded, so ${failed === 1 ? "it isn't" : "they aren't"} compared with the others.`);
  for (const record of records) {
    const gaps = [record.actor ? null : 'who did it', record.occurred_at ? null : 'when it happened'].filter(Boolean);
    if (gaps.length) missing.push(`Record ${record.native_id} doesn't say ${gaps.join(' or ')}.`);
  }
  if (obligation) {
    const protection = protectionOf(obligation, all);
    const { action } = protection;
    if (action && (!holdChecks(obligation, action).confirmed || checkedInstead(action, item.scope.native_invoice_id))) missing.push('No independent check has found the hold in place.');
    if (['unknown', 'unchecked', 'overdue'].includes(protection.kind)) missing.push("We don't know if the hold is in place now.");
    if (protection.kind === 'lapsed') {
      const last = action.recheck.last_checked_at;
      if (protection.check) { if (!['not_held', 'still_held', 'paid'].includes(protection.check.outcome)) missing.push(editedSaid(protection.check)); }
      else missing.push(Date.parse(last) > Date.parse(protection.at) ? `A later check, ${formatTime(last)}, didn't settle whether the hold is back.` : `ARES has no newer read of this invoice than ${formatTime(protection.at)}.`);
    }
    const runs = scheduledRuns(obligation);
    const blank = (runs || []).filter((run) => !run.outcome || !run.checked_at).length;
    if (!runs) missing.push("Scheduled checks couldn't be read.");
    if (blank) missing.push(`${blank === 1 ? '1 scheduled check is' : `${blank} scheduled checks are`} missing a time or a result.`);
    if (!repliesOf(obligation)) missing.push("Customer replies couldn't be read.");
    const payment = obligation.payment || {};
    if (payment.state === 'unlinked') { if (aboutInvoice(obligation, latestInvoiceRead(obligation, all))) missing.push('No payment is linked to this case.'); }
    else if (payment.state !== 'linked') missing.push("Payment records couldn't be read.");
  }
  if (handoffs && !handoffs.length) missing.push('No handoff names a next check for this case.');
  if (handoffs && handoffs.length >= 100) missing.push('Only the newest 100 handoffs for this case are shown. There may be older ones.');
  if (findings && !findings.length) missing.push('No analyst finding is recorded.');
  if (findings && findings.length >= 100) missing.push('Only the first 100 findings are shown. There may be newer ones.');
  if (turns && !turns.some((turn) => outputsAbout(item, turn).length)) missing.push('No Zoltra statement about this item is shown.');
  // The server leaves these states of a review of an added record out of this list.
  if (turns && item.evidence_refs.length > 1) missing.push("A Zoltra review of a record added later isn't in this timeline before it starts, or if it was cancelled. What Zoltra is doing shows the ones still open.");
  if (turns && turns.length >= 50) missing.push('Only the newest 50 Zoltra reviews are shown. There may be older ones.');
  if (!item.evidence_refs.length) missing.push('No record is linked to this case.');
  if (!missing.length) return null;
  return el('div', { id: 'case-missing', class: 'missing' }, el('h3', { text: "What we don't know" }), el('ul', {}, missing.map((text) => el('li', { text }))));
}

// What someone is reading or typing in: the focused part if it is in view,
// otherwise the first named part in view.
function readingMark(view) {
  if (window.scrollY <= 0) return null;
  const inView = (node) => { const { top, bottom } = node.getBoundingClientRect(); return bottom > 0 && top >= 0 && top < window.innerHeight; };
  const active = view.contains(document.activeElement) && focusKey(document.activeElement) && inView(document.activeElement) ? document.activeElement : null;
  const node = active || [...view.querySelectorAll('[id]')].find(inView);
  return node ? { key: focusKey(node), top: node.getBoundingClientRect().top } : null;
}

// Content that arrives late on a case must not push away what someone is
// reading. Every late change goes through here.
function holdPlace(change) {
  const list = document.getElementById('case-timeline');
  if (!list || window.scrollY <= 0) { change(); return; }
  const view = document.getElementById('view');
  const started = window.scrollY;
  const active = document.activeElement;
  const at = view.contains(active) ? active.getBoundingClientRect().top : -1;
  const mark = at >= 0 && at < window.innerHeight ? active : [...view.querySelectorAll('.event, .section')].find((node) => node.getClientRects().length && node.getBoundingClientRect().top >= 0);
  const key = mark ? focusKey(mark) : null;
  const from = mark ? mark.getBoundingClientRect().top : 0;
  change();
  // The part itself may have been drawn again.
  const now = mark && mark.isConnected ? mark : key ? view.querySelector(key) : null;
  if (now) window.scrollBy(0, now.getBoundingClientRect().top - from);
  if (list.shifted) list.shifted(window.scrollY - started);
}

const personIn = (labels) => (id) => labels[id] || (id === state.me.principal_id ? state.me.display_name : null) || `Lab member ${String(id || '').slice(0, 8) || '(not recorded)'}`;

function timelineSection(input, control) {
  const { item, obligation, labels } = input;
  const person = personIn(labels);
  const known = (ref) => {
    if (storedRecords.has(ref)) return storedRecords.get(ref);
    const first = obligation && obligation.observation;
    return first && first.ref === ref && first.record && first.record.subject ? { ...first.record, ref, native_id: first.native_id, received_at: first.received_at } : null;
  };
  const refs = item.evidence_refs || [];
  const failed = new Set();
  const list = el('ol', { id: 'case-timeline', class: 'timeline' });
  const above = el('div', { class: 'timeline-notes' });
  const count = el('span', {});
  const recordEvent = (ref) => {
    const record = known(ref);
    const id = `event-record-${ref}`;
    if (!record) {
      return { id, voice: 'record', ref, tone: failed.has(ref) ? 'warn' : '', when: failed.has(ref) ? 'Time unknown' : 'Loading', title: `Record ${ref}`, body: [
        el('p', { class: 'row-sub', text: failed.has(ref) ? "Its details couldn't be loaded. Refresh to try again." : 'Loading its details.' })] };
    }
    const { subject } = record;
    const other = subject.org_id !== item.scope.org_id || subject.source !== item.scope.source || subject.native_invoice_id !== item.scope.native_invoice_id;
    return { id, at: record.occurred_at, voice: 'record', ref, title: recordAction(record), body: [
      el('p', { text: `${record.actor ? `${record.actor} (${plainText(record.actor_kind) || 'type not recorded'})` : "Who did it isn't recorded"}. ${record.result ? `Result: ${plainText(record.result)}. ` : ''}About ${subject.native_invoice_id} in ${subject.org_id} / ${subject.source}.` }),
      other ? el('p', { class: 'fact-note', text: 'This record is about a different item than the case.' }) : null,
      el('p', { class: 'row-sub', text: `Received ${formatTime(record.received_at) || 'at a time not recorded'}.` }),
      el('p', {}, el('a', { id: `record-in-event-${ref}`, class: 'state-link', href: searchHash({ q: subject.native_invoice_id, record: ref }), text: `Record ${record.native_id}` })),
      el('details', { class: 'original', ontoggle: (event) => { state.openSources[event.currentTarget.open ? 'add' : 'delete'](ref); }, open: state.openSources.has(ref) ? 'open' : undefined },
        el('summary', { id: `source-${ref}`, text: 'Show stored record' }),
        el('pre', { class: 'record', tabindex: '0', text: JSON.stringify(record, null, 2) }))] };
  };
  const draw = (event) => {
    const time = event.when || formatTime(event.at) || 'Time not recorded';
    return el('li', { id: event.id, class: `event ${event.tone || ''}`, tabindex: '-1' },
      el('p', { class: 'event-when', text: time }),
      el('div', { class: 'event-main' },
        el('p', { class: 'event-head' }, el('span', { class: `pill voice voice-${event.voice}`, text: VOICES[event.voice] }), el('strong', { text: event.title })),
        event.body));
  };
  const events = [...refs.map(recordEvent), ...changeEvents(input), ...actionEvents(input, person),
    ...findingEvents(input, person), ...handoffEvents(input, person), ...zoltraEvents(input), ...inquiryEvents(input)];
  for (const event of events) event.node = draw(event);
  // Three or more good checks with nothing between them share one entry.
  const folds = new Map();
  const fold = (sorted) => {
    const rows = [];
    for (const { event } of sorted) {
      const row = rows.at(-1);
      if (event.fold && row && row[0].fold === event.fold) row.push(event);
      else rows.push([event]);
    }
    return rows.flatMap((row) => {
      if (row.length < 3) return row.map((event) => event.node);
      const key = `${row[0].id} ${row.length}`;
      if (!folds.has(key)) folds.set(key, draw(foldedRuns(row)));
      return [folds.get(key)];
    });
  };
  const arrange = () => {
    const at = (event) => { const time = Date.parse(event.at || event.near || ''); return Number.isFinite(time) ? time : Infinity; };
    const sorted = events.map((event, index) => ({ event, index }))
      .sort((a, b) => (at(a.event) === at(b.event) ? a.index - b.index : at(a.event) - at(b.event)));
    // Moves only what is out of place, so the rest keeps its position on screen.
    const nodes = fold(sorted);
    const focused = list.contains(document.activeElement) ? document.activeElement.id : '';
    nodes.forEach((node, index) => { if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null); });
    while (list.children.length > nodes.length) list.lastChild.remove();
    // A record that lands between two checks splits their entry. Keep the keyboard there.
    if (focused && document.activeElement.id !== focused && document.getElementById(focused)) document.getElementById(focused).focus({ preventScroll: true });
    const loaded = refs.map(known).filter(Boolean);
    above.replaceChildren(...[
      differencesBlock(loaded, events.filter((event) => event.contrary)),
      missingBlock(input, loaded, failed.size),
    ].filter(Boolean));
    count.textContent = `${nodes.length} ${nodes.length === 1 ? 'entry' : 'entries'}, oldest first`;
  };
  arrange();
  const late = refs.filter((entry) => !known(entry));
  // After a reload, the saved place fits the page only once every record is
  // back, and again once the connected records are. It is used then, unless the
  // reader has moved in the meantime. A refresh of the page on screen keeps its
  // own place, or takes over a restore that hadn't finished.
  const shown = document.getElementById('case-timeline');
  const saved = shown ? (shown.unrestored ? shown.unrestored() : {}) : { ...((typeof history.state === 'object' && history.state) || {}) };
  let waiting = late.length;
  let connecting = true;
  let restY = null;
  let restTab = null;
  const still = () => restY === null || (shownTab() === restTab && Math.abs(window.scrollY - restY) < 2);
  list.shifted = (by) => { if (restY !== null) restY += by; };
  list.unrestored = () => ((waiting || connecting) && still() ? saved : {});
  setTimeout(() => { restY = window.scrollY; restTab = shownTab(); }, 0);
  const land = (change) => {
    const typing = typingPlace(above.parentNode || above);
    const untouched = still();
    holdPlace(change);
    if (!list.isConnected) return;
    const view = document.getElementById('view');
    if (typing.key) restoreFocus(view, typing);
    if (!waiting && untouched && saved.y !== undefined && (!view.contains(document.activeElement) || focusKey(document.activeElement) === saved.focus)) {
      window.scrollTo(0, saved.y);
      restY = window.scrollY;
      // Never take the keyboard from the conversation or another open panel, or
      // move the caret of someone already typing here.
      const holder = document.activeElement;
      if (holder === document.body || holder.id === 'refresh') restoreFocus(view, { key: saved.focus, caret: saved.caret });
    }
  };
  list.connect = (change) => { connecting = false; land(change); };
  for (const ref of late) {
    void readStored(ref).then(() => {
      if (!known(ref)) failed.add(ref);
      const index = events.findIndex((event) => event.ref === ref);
      const next = recordEvent(ref);
      next.node = draw(next);
      waiting -= 1;
      land(() => {
        events[index].node.replaceWith(next.node);
        events[index] = next;
        arrange();
      });
    });
  }
  const node = section('Timeline', null, [above, list, control]);
  node.querySelector('.section-head').append(count);
  return node;
}

// Open items from findings. Only a correction that records its own list, even an
// empty one, changes an earlier list. A correction that says nothing about open
// items leaves them standing. An item copied along unchanged stays its first writer's.
function openFindingItems(findings) {
  const byId = new Map(findings.map((finding) => [finding.finding_id, finding]));
  const key = (entry) => JSON.stringify([entry.summary, entry.owner_principal_id, entry.due_at]);
  const replaced = (finding) => (finding.correction_ids || []).map((id) => byId.get(id)).filter(Boolean)
    .some((later) => later.remaining_obligations !== undefined || replaced(later));
  const items = new Map();
  for (const finding of findings) {
    if (!(finding.remaining_obligations || []).length || replaced(finding)) continue;
    for (const entry of finding.remaining_obligations) {
      let from = finding;
      for (let at = byId.get(finding.corrects_finding_id); at; at = byId.get(at.corrects_finding_id)) {
        if (at.remaining_obligations === undefined) continue;
        if (!at.remaining_obligations.some((earlier) => key(earlier) === key(entry))) break;
        from = at;
      }
      items.set(`${from.finding_id}|${key(entry)}`, { from, entry });
    }
  }
  return [...items.values()];
}

// What people wrote down as still to do. Resolving finishes none of it, so it
// stays listed beside the resolution.
function stillToDo({ findings, handoffs, isOpen, person }) {
  const items = [
    ...openFindingItems(findings || []).map(({ from, entry }) => ({ to: `event-finding-${from.finding_id}`, link: 'Go to the finding', by: person(from.authored_by),
      text: entry.summary, owner: entry.owner_principal_id ? person(entry.owner_principal_id) : '', due: entry.due_at })),
    ...(handoffs || []).map((entry) => ({ to: `event-handoff-${entry.handoff_id}`, link: 'Go to the handoff', by: entry.created_by_label || person(entry.created_by), text: entry.next_check.summary,
      owner: entry.next_check_owner_label || person(entry.next_check.owner_principal_id), due: entry.next_check.due_at })),
  ];
  const missing = !findings || !handoffs;
  if (!items.length && !missing) return null;
  return el('div', { id: 'still-to-do', class: 'still-to-do' },
    items.length ? el('p', { text: `Recorded as still to do. Resolving the case ${isOpen ? "doesn't" : "didn't"} finish these, and ARES doesn't record when they are done.` }) : null,
    items.length ? el('ul', {}, items.map((item, index) => el('li', {}, `${item.text} `,
      el('span', { class: 'row-sub', text: `${item.owner ? `For ${item.owner}` : 'No one named'}. ${item.due ? `Due ${formatTime(item.due)}` : 'No due time recorded'}. Written by ${item.by}. ` }),
      jumpTo(item.to, item.link, `todo-${index}`)))) : null,
    missing ? el('p', { text: "Findings or handoffs couldn't be loaded, so there may be more to do. Refresh to try again." }) : null);
}

// ---------- Case: one decision, stable tabs, sources beside them ----------
// Every tab stays on the page while another is shown, so half-typed text, a
// chosen option and an open section are never rebuilt by looking elsewhere.
const CASE_TABS = [['summary', 'Summary'], ['timeline', 'Timeline'], ['evidence', 'Evidence'], ['entities', 'Entities'], ['actions', 'Actions'], ['notes', 'Notes'], ['finding', 'Finding']];
const tabScroll = new Map();

function shownTab() {
  const tab = document.querySelector('#view .case-tab[aria-selected="true"]');
  return tab ? tab.dataset.tab : null;
}

function showCaseTab(name, { focus = false } = {}) {
  const view = document.getElementById('view');
  const from = shownTab();
  const bar = view.querySelector('.case-tabs');
  if (!from || !bar) return;
  const { id } = parseHash();
  if (from !== name) tabScroll.set(`${id}|${from}`, window.scrollY);
  for (const tab of bar.querySelectorAll('.case-tab')) {
    const on = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(on));
    tab.classList.toggle('active', on);
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(`panel-${tab.dataset.tab}`).hidden = !on;
    if (on && focus) tab.focus({ preventScroll: true });
    if (on) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  if (from === name) return;
  savePlace({}, caseHash(id, { tab: name }));
  // Back to where this tab was left, or to its top if the bar has been passed.
  const top = Math.max(0, bar.parentElement.getBoundingClientRect().top + window.scrollY + bar.offsetTop - 84);
  if (window.scrollY > top || tabScroll.has(`${id}|${name}`)) window.scrollTo(0, tabScroll.get(`${id}|${name}`) ?? top);
}

// Anything can ask for a part of the case by its element, whatever tab holds it.
function revealPart(node) {
  const panel = node.closest('[role="tabpanel"]');
  if (panel && panel.hidden) showCaseTab(panel.dataset.tab);
}

// The tabs of a case that hold this person's unsent text.
function draftTabs(caseId) {
  return new Set(draftsFor(caseId).map((entry) => (entry.kind === FINDING_KIND ? 'finding'
    : ['takeover reason', 'message', 'pause reason', 'resume reason'].includes(entry.kind) ? '' : 'actions')).filter(Boolean));
}

function tabMark() {
  return el('span', { class: 'tab-mark', text: ' Draft' });
}

// Runs whenever unsent text is kept or cleared, so a tab never says Draft after
// the text was sent or discarded, or stays silent while it is being written.
function markTabs() {
  const bar = state.me ? document.querySelector('#view .case-tabs') : null;
  if (!bar) return;
  const marks = draftTabs(bar.dataset.case);
  for (const tab of bar.querySelectorAll('.case-tab')) {
    const mark = tab.querySelector('.tab-mark');
    if (Boolean(mark) === marks.has(tab.dataset.tab)) continue;
    if (mark) mark.remove(); else tab.append(tabMark());
  }
}

function caseTabs(caseId, active, marks) {
  return el('div', { class: 'case-tabs', dataset: { case: caseId }, role: 'tablist', 'aria-label': 'Parts of this case',
    onkeydown: (event) => {
      const names = CASE_TABS.map(([id]) => id);
      const at = names.indexOf(shownTab());
      const next = { ArrowRight: (at + 1) % names.length, ArrowLeft: (at + names.length - 1) % names.length, Home: 0, End: names.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      showCaseTab(names[next], { focus: true });
    } },
  CASE_TABS.map(([id, label]) => el('button', { id: `tab-${id}`, class: `case-tab${id === active ? ' active' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(id === active), 'aria-controls': `panel-${id}`,
    tabindex: id === active ? '0' : '-1', dataset: { tab: id }, onclick: () => { showCaseTab(id); } }, label, marks.has(id) ? tabMark() : null)));
}

function casePanel(id, active, ...body) {
  return el('div', { id: `panel-${id}`, class: 'stack case-panel', role: 'tabpanel', 'aria-labelledby': `tab-${id}`, dataset: { tab: id }, hidden: id === active ? undefined : 'hidden' }, body);
}

// Names as the records wrote them. ARES doesn't decide that two names are the
// same person or company, so none are merged here.
function entitiesSection(item, obligation, all) {
  const { org_id: org, source, native_invoice_id: invoice } = item.scope;
  const rows = [];
  const seen = new Set();
  const add = (kind, name, from, href) => {
    if (!name || seen.has(`${kind}|${name}`)) return;
    seen.add(`${kind}|${name}`);
    rows.push(row([el('p', { class: 'row-title', text: name }), el('p', { class: 'row-sub', text: `${kind}. ${from}` })],
      el('a', { id: `entity-${rows.length}`, class: 'state-link', href: href || searchHash({ q: name }), text: 'Find records', 'aria-label': `Find records for ${name}` })));
  };
  const latest = latestInvoiceRead(obligation, all);
  add(aboutInvoice(obligation, latest) ? 'Invoice' : 'Subject', invoice, `The item this case is about, in ${org} / ${source}.`, searchHash({ org, source, item: invoice }));
  add('Organization', org, 'Named by the case.', searchHash({ org }));
  if (latest) {
    add('Supplier', latest.read.supplier, `From the ERP read ${formatTime(latest.at)}.`);
    add('Supplier bill', latest.read.bill_no, `From the ERP read ${formatTime(latest.at)}.`);
  }
  for (const action of (obligation && obligation.actions) || []) {
    if (!action.request) continue;
    add('Peer invoice', afterRef(action.request.peer_ref), `Named in the ${actionLabel(action).toLowerCase()} requested ${formatTime((action.requested || {}).at)}.`);
    const target = targetOf(action, invoice);
    add('ERP account', target && target.after && target.after.modified_by, `Changed the invoice ${formatTime((target && target.after && target.after.modified_at) || '')}.`);
  }
  for (const { conflict } of obligation ? foundChanges(obligation) : []) add('ERP account', (conflict.current_readback || {}).modified_by, `Changed ${(conflict.current_readback || {}).name || 'an invoice'} ${formatTime(conflict.appeared_at)}.`);
  const list = el('div', {}, rows);
  const first = obligation && obligation.observation;
  const fill = (record, native) => { if (record && record.actor) { add(record.actor_kind === 'human' ? 'Person in a record' : 'Account in a record', record.actor, `From record ${native}.`); list.replaceChildren(...rows); } };
  if (first) fill(first.record, first.native_id);
  for (const ref of item.evidence_refs || []) {
    if (first && first.ref === ref) continue;
    if (storedRecords.has(ref)) fill(storedRecords.get(ref), storedRecords.get(ref).native_id);
    else void readStored(ref).then(() => { const record = storedRecords.get(ref); if (record) holdPlace(() => fill(record, record.native_id)); });
  }
  return section('Entities', 'As the records name them', [obligation ? null : el('p', { class: 'row-note', text: "Holds and checks couldn't be loaded, so names from them are missing." }), list,
    el('p', { class: 'row-note', text: "ARES doesn't check whether two names are the same person or company." })]);
}

// What people wrote on this case, word for word, in one place.
function notesSection(changes, handoffs, person) {
  const written = changes.map((change) => ({ change, input: (change.change && change.change.input) || {} })).filter(({ input }) => input.note || input.reason)
    .map(({ change, input }) => ({ id: `event-change-${change.revision}`, at: change.recorded_at, who: change.principal_label || person(change.principal_id), did: changeSummary(change.change), text: input.note || input.reason }));
  for (const entry of handoffs || []) written.push({ id: `event-handoff-${entry.handoff_id}`, at: entry.created_at, who: entry.created_by_label || person(entry.created_by), did: 'wrote a next check in a handoff', text: entry.next_check.summary });
  written.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return section('Notes', written.length ? `${written.length}, newest first` : 'None', [
    written.length ? written.map((entry) => el('div', { class: 'row' }, el('div', { class: 'row-main' },
      el('p', { class: 'row-title', text: `${entry.who} ${entry.did}` }), el('blockquote', { class: 'note-text', text: entry.text }),
      el('p', { class: 'row-sub' }, `${formatTime(entry.at)}. `, jumpTo(entry.id, 'Go to it in the timeline', 'note')))))
      : el('p', { class: 'empty', text: handoffs ? 'No one has written a note, takeover reason or resolution on this case.' : "No notes were found, but handoffs couldn't be loaded." }),
    handoffs || !written.length ? null : el('p', { class: 'row-note', text: "Handoffs couldn't be loaded, so there may be more." })]);
}

function findingsSection(findings, person, control) {
  const list = (findings || []).slice().reverse();
  return section('Findings by people', findings ? (list.length ? `${list.length} recorded` : 'None') : 'Unknown', [
    !findings ? el('p', { class: 'empty', text: "These couldn't be loaded. Refresh to try again." })
      : list.length ? list.map((finding) => row([
        el('p', { class: 'row-title', text: finding.subject }),
        el('p', { class: 'row-line', text: finding.why }),
        el('p', { class: 'row-sub' }, `${person(finding.authored_by)}, ${formatTime(finding.recorded_at)}.${(finding.correction_ids || []).length ? ' Corrected since.' : ''} `, jumpTo(`event-finding-${finding.finding_id}`, 'Read it in full', 'finding')),
      ], el('span', { class: `sev sev-${finding.severity}`, text: capitalize(plainText(finding.severity)) })))
        : el('p', { class: 'empty', text: 'No person has recorded a finding, so this case has no assessed severity.' }), control]);
}

// ---------- Source inspector ----------
// Shows one exact record beside the claim that cites it. The tabs, the scroll
// and anything being typed stay as they are.
async function inspectRecord(ref, opener, back = opener ? focusKey(opener) : state.inspect && state.inspect.back) {
  const box = document.getElementById('inspector');
  if (!box) return;
  const { id } = parseHash();
  savePlace({ inspect: ref, inspectBack: back });
  state.inspect = { ref, caseId: id, back };
  const frame = (title, sub, body, hash) => {
    box.replaceChildren(
      el('div', { class: 'inspect-head' },
        el('div', {}, el('h2', { id: 'inspect-title', tabindex: '-1', text: title }), sub ? el('p', { class: 'row-sub', text: sub }) : null),
        el('button', { id: 'inspect-close', class: 'button secondary', type: 'button', text: 'Close', 'aria-label': 'Close the record', onclick: () => { closeInspector(); } })),
      el('div', { class: 'inspect-body' }, hash ? el('p', {}, el('a', { id: 'inspect-hunt', class: 'state-link', href: hash, text: 'Open in Hunt' })) : null, body));
  };
  const side = box.parentElement;
  side.classList.add('inspecting');
  box.hidden = false;
  frame('Record', 'Loading', el('p', { class: 'empty', role: 'status', text: 'Loading record...' }));
  if (opener) document.getElementById('inspect-title').focus({ preventScroll: true });
  const detail = await readRecord(ref, storedRecords.get(ref), false);
  if (!box.isConnected || !state.inspect || state.inspect.ref !== ref) return;
  const hadFocus = box.contains(document.activeElement);
  if (detail.failed) frame('Record not shown', null, el('p', { class: 'empty', text: detail.failed === 'missing' ? "That record isn't in this lab. Nothing else is shown in its place." : "That record couldn't be loaded. Close this, then select it again." }));
  else {
    const { record, entity } = detail;
    const { org_id: org, source, native_invoice_id: name } = record.subject;
    const amount = formatAmount(record);
    const facts = Object.entries(record.facts && typeof record.facts === 'object' ? record.facts : {}).filter(([key]) => !amount || !['amount_minor', 'currency'].includes(key));
    const others = entity ? entity.cases.filter((item) => item.case_id !== id) : [];
    frame(`Record ${record.native_id}`, `${name} · ${org} / ${source}`, [
      record.unread ? null : agentNote(record),
      record.unread ? el('p', { class: 'warn-text', text: UNREAD_RECORD }) : el('dl', { class: 'facts' },
        el('dt', { text: 'What' }), el('dd', { text: record.operation || 'Not recorded' }),
        el('dt', { text: 'Result' }), el('dd', { text: record.result ? plainText(record.result) : 'Not recorded' }),
        el('dt', { text: 'Who' }), el('dd', { text: record.actor ? `${record.actor} (${plainText(record.actor_kind) || 'type not recorded'})` : 'Not recorded' }),
        amount ? [el('dt', { text: 'Amount' }), el('dd', { class: 'mono', text: amount })] : null,
        el('dt', { text: 'Happened' }), el('dd', { text: formatTime(record.occurred_at) || (record.unread ? 'Unknown' : 'Not recorded') }),
        el('dt', { text: 'Received' }), el('dd', { text: formatTime(record.received_at) || 'Not recorded' }),
        facts.map(([key, value]) => [el('dt', { text: capitalize(plainText(key)) }), el('dd', { class: 'mono', text: typeof value === 'object' ? JSON.stringify(value) : String(value) })])),
      el('p', { class: 'p-note', text: "This is the cleaned-up copy ARES stores. The source's original isn't kept here." }),
      el('div', { class: 'p-part' }, el('h3', { text: 'Other cases on this item' }), !entity ? el('p', { class: 'row-sub', text: "Unknown. These couldn't be loaded." })
        : others.length ? el('ul', { class: 'p-list' }, others.map((item) => caseLine(item, [record, ...entity.observations], record))) : el('p', { class: 'row-sub', text: 'None.' })),
      el('details', { class: 'original' }, el('summary', { text: 'Show stored record' }), el('pre', { class: 'record', tabindex: '0', text: JSON.stringify(record, null, 2) }))],
    searchHash({ q: name, record: ref }));
  }
  if (hadFocus) document.getElementById('inspect-title').focus({ preventScroll: true });
}

function closeInspector() {
  const box = document.getElementById('inspector');
  const { back } = state.inspect || {};
  state.inspect = null;
  savePlace({ inspect: null, inspectBack: null });
  if (!box) return;
  box.hidden = true;
  box.replaceChildren();
  box.parentElement.classList.remove('inspecting');
  // The link may be on a tab that is hidden now. Its tab bar is the nearest thing in view.
  const opener = back ? document.querySelector(`#view ${back}`) : null;
  const near = opener && opener.getClientRects().length ? opener : document.querySelector('#view .case-tab.active');
  if (near) near.focus({ preventScroll: true });
}

// A plain click on a record link opens it here. A click with a modifier key, or
// Open in Hunt, still goes to the full page.
function caseClicks(event) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
  const link = event.target instanceof Element ? event.target.closest('a[href^="#/search"], a[href^="#/cases/"]') : null;
  if (!link || link.id === 'inspect-hunt') return;
  const route = parseHash(link.getAttribute('href'));
  if (route.name === 'search' && route.record) {
    event.preventDefault();
    void inspectRecord(route.record, link);
  } else if (route.name === 'case' && route.id === parseHash().id && route.at) {
    // The same case: go to the exact entry without loading the page again.
    const node = document.getElementById(route.at);
    if (!node) return;
    event.preventDefault();
    showEntry(node);
  }
}

// ---------- Beside the case ----------
// Whether ARES could act on this exact invoice without asking. A pause comes
// first, because the server checks it before any grant.
// Without invoice work, the case ID is not taken for an invoice. A target is shown
// only if a grant itself names it.
function caseAuthority(item, read, about) {
  const target = targetRef(item);
  const pauses = (read && read.pauses) || {};
  const local = (pauses.cases || []).find((entry) => entry.case_id === item.case_id) || null;
  const naming = grantsNaming(read, target).map((grant) => ({ grant, now: grantState(grant, read) }));
  // The server goes by the newest one only.
  const live = naming.slice(0, 1).filter(({ now }) => now.live);
  const stopped = pauses.global ? 'All automated work is paused.' : local ? 'This case is paused.' : '';
  const why = pauses.global || local;
  const shown = state.caseGrants && state.caseGrants.pauses;
  const paused = (from) => Boolean(from && (from.global || (from.cases || []).some((entry) => entry.case_id === item.case_id)));
  const known = about || naming.length > 0;
  const what = about ? 'this invoice' : naming.length ? 'the invoice this grant names' : 'this case';
  const word = !read ? 'Unknown' : read.failed ? 'Not confirmed' : stopped ? 'Paused' : live.length ? 'Eligible' : known ? 'None now' : about === null ? 'Unknown' : 'None apply';
  return el('div', { id: 'case-authority' }, section('Standing authority', word, el('div', { class: 'side-item' },
    !read ? el('p', { text: "Grants and pauses couldn't be loaded. Don't assume any action can run without approval." })
      : stopped ? el('p', { text: `${stopped} ARES starts nothing on ${about ? 'this invoice' : 'this case'} by itself${live.length ? ', even though a grant covers it' : ''}. Paused by ${byName(why.paused_by)} ${formatTime(why.paused_at)}: ${why.reason}` })
        : live.length ? el('p', { text: `ARES may try a hold on ${what} without asking, up to ${live[0].grant.limit.max_amount} USD. It checks the invoice, its approval record and the amount first, so the hold can still be refused.` })
          : el('p', { text: naming.length ? `No grant can act on ${what} now. ARES checks a single hold against the newest grant that names the invoice, so it would refuse one now without asking a person.`
            : about ? 'No grant names this invoice. A person has to approve a hold.'
              : about === null ? `${CANT_TELL} Don't assume any action can run without approval.`
                : "Grants name exact invoices. The recorded event isn't an invoice event, so none is matched to this case." }),
    !about && naming.length ? el('p', { class: 'fact-note', text: `${about === null ? CANT_TELL : "The recorded event isn't an invoice event."} A grant names this case's ID as an invoice. Check that before relying on it.` }) : null,
    naming.map(({ grant, now }) => el('p', { class: 'row-sub', text: `${grant.grant_id}: ${now.label.toLowerCase()}. ${now.note}` })),
    known ? el('p', { class: 'row-sub' }, 'Exact target ', el('span', { class: 'mono', text: target })) : null,
    read && shown && paused(read.pauses) !== paused(shown) ? el('p', { class: 'fact-note', text: 'A pause changed after this page loaded. Refresh to update the rest of it.' }) : null,
    read ? el('p', { class: 'row-sub', id: 'case-authority-at', text: read.failed ? `Couldn't check again. This was read ${formatTime(read.checked_at)}.` : `Read ${formatTime(read.checked_at)}.` }) : null,
    el('a', { id: 'case-to-authority', class: 'state-link', href: '#/authority', text: 'Open Authority' }))));
}

function caseContext(item, obligation, all, { caseState, pauses, authority }) {
  const latest = latestInvoiceRead(obligation, all);
  const invoice = item.scope.native_invoice_id;
  const actions = ((obligation && obligation.actions) || []).filter((action) => action.request).slice().sort((a, b) => requestedAt(b) - requestedAt(a));
  const did = (action) => {
    if (tookEffect(action, invoice)) {
      const { recheck, confirmed } = holdChecks(obligation, action);
      const lost = foundChanges(obligation).find((entry) => entry.actionId === action.action_id && !conflictIsAboutPeer(obligation, entry.conflict, action.action_id) && !explainedBy(obligation, entry.conflict, action.action_id));
      return `Worked ${formatTime(targetOf(action, invoice).completed_at)}.${confirmed ? ` Last good check ${formatTime(recheck.last_confirmed_at)}.` : ' Never confirmed by an independent check.'}${lost ? ` Lost by ${formatTime(lost.conflict.observed_at)}.` : ''}${editedCheck(action, invoice) ? ` ${editedSaid(editedCheck(action, invoice))}` : ''}`;
    }
    if (wasReleased(action, invoice)) return `Released ${formatTime(targetOf(action, invoice).completed_at)}.`;
    if (resultUnknown(action, invoice)) return 'Result unknown.';
    return `${capitalize(plainText(action.status))}${action.reason && action.reason !== 'operator_declined' ? `, ${reasonWords(action.reason)}` : ''}. ${pauseWords(action, state.casePauses)}`.trim();
  };
  const about = aboutInvoice(obligation, latest);
  state.caseGrants = { item, read: authority, pauses, about };
  return el('div', { id: 'case-context', class: 'stack' },
    zoltraNow(item, 'case'),
    about === false ? null : about === null ? section('What this case is about', null, el('div', { class: 'side-item' }, el('p', { text: obligation ? CANT_TELL : NOT_LOADED }))) : section('The invoice now', null, el('div', { class: 'side-item' }, latest ? [
      el('p', { class: 'row-title', text: `${readWords(latest.read)}.` }),
      el('p', { text: `${latest.by}, ${whenAgo(latest.at)}.` }),
      el('p', { class: 'row-sub', text: latest.caseId === item.case_id ? 'Newest read across every case on this invoice.' : `Newest read across every case. It came from case ${latest.caseId.slice(0, 8)}.` }),
    ] : el('p', { text: 'No ERP read is recorded, so its state is unknown.' }))),
    section('This case\'s actions', obligation ? String(actions.length) : 'Unknown', !obligation ? el('p', { class: 'empty', text: NOT_LOADED }) : actions.length ? actions.slice(0, 5).map((action) => el('div', { class: 'side-item' },
      el('p', { class: 'row-title', text: `${actionLabel(action)}, ${formatTime((action.requested || {}).at || action.created_at)}` }),
      el('p', { text: did(action) }), jumpTo(`event-asked-${action.action_id}`, 'Go to it in the timeline', 'side'))) : el('p', { class: 'empty', text: 'None requested.' })),
    caseAuthority(item, authority, about),
    caseStateSection(item, caseState, pauses));
}

function renderCase(data, ctx) {
  state.shownDrafts = new Set();
  const item = { ...data.case, ...severityFields(ctx.obligation) };
  const labels = { ...ownerNames(ctx.allObligations), ...ctx.findingLabels, ...(data.labels || {}) };
  const owner = data.owner_display_name || labels[item.owner] || 'Lab member';
  const changes = Array.isArray(data.changes) ? data.changes : [];
  const canResolve = state.me.can_write && item.owner === state.me.principal_id && item.status === 'open';
  const evidenceRef = Array.isArray(item.evidence_refs) ? item.evidence_refs[0] : null;
  const observation = ctx.observation || null;
  const resolving = ctx.resolving === true;
  const obligation = ctx.obligation;
  const approvals = ctx.approvals;
  const caseState = ctx.caseState;
  const pausesState = ctx.pauses;
  const drafts = ctx.drafts;
  const links = ctx.links;

  const resolvedBy = item.status === 'resolved' ? changes.findLast((change) => change.change && change.change.input && change.change.input.kind === 'resolve') : null;
  const resolution = resolvedBy ? resolvedBy.change.input : null;

  const summary = el('dl', { class: 'kv' },
    el('dt', { text: 'Subject' }), el('dd', { text: item.scope.native_invoice_id }),
    el('dt', { text: 'Organization' }), el('dd', { text: item.scope.org_id }),
    el('dt', { text: 'Source' }), el('dd', { text: item.scope.source }),
    el('dt', { text: 'Status' }), el('dd', {}, el('span', { class: `pill ${item.status}`, text: item.status === 'open' ? 'Open' : 'Resolved' })),
    item.status === 'resolved' ? [el('dt', { text: 'Disposition' }), el('dd', { text: resolution ? dispositionName(resolution.disposition) : NOT_LOADED })] : null,
    el('dt', { text: 'Owner' }), el('dd', { text: owner }),
    el('dt', { text: 'Revision' }), el('dd', { text: String(item.revision) }),
    el('dt', { text: 'Case ID' }), el('dd', { class: 'mono', text: item.case_id }),
  );

  const attached = new Map(changes.filter(attachInput).map((change) => [attachInput(change).evidence_ref, change]));
  const who = (change) => change.principal_label || labels[change.principal_id] || 'Lab member';
  const several = evidenceRef && item.evidence_refs.length > 1;
  const evidenceSection = section('Evidence', evidenceRef ? `${item.evidence_refs.length} linked` : 'None linked',
    evidenceRef
      ? [
        ...item.evidence_refs.map((ref, index) => {
          const change = attached.get(ref);
          return row([...recordLine(ref, `evidence-${index}`),
            el('p', { class: 'row-sub', text: index === 0 ? 'The case was opened from this record.'
              : change ? matchedAttach(change) ? `ARES matched this to a record already on the case and added it under ${who(change)}'s name, ${formatTime(change.recorded_at)}.`
                : `Added by ${who(change)}, ${formatTime(change.recorded_at)}.` : 'Added later.' }),
            change ? attachNoteLine(attachInput(change)) : null]);
        }),
        el('div', { class: 'inline-form' },
          el('button', {
            class: 'button secondary', type: 'button', text: `${observation ? 'Hide' : 'Show'} ${several ? 'original record' : 'evidence'}`,
            onclick: () => {
              if (observation) {
                state.caseEvidence = null;
                void rerender();
              } else {
                void loadCaseEvidence(item.case_id, evidenceRef);
              }
            },
          }),
        ),
        observation
          ? el('pre', { class: 'record', text: JSON.stringify(observation, null, 2) })
          : null,
      ]
      : el('p', { class: 'empty', text: 'No evidence linked.' }),
  );

  const protection = obligation ? protectionOf(obligation, ctx.allObligations).label : undefined;
  const resolveDraft = { scope: item.case_id, kind: 'resolution reason', ref: item.case_id, base: item.revision, protection };
  const written = readDraft(resolveDraft);
  // An earlier save was never confirmed. This read may settle it.
  const sent = written && written.sent;
  if (sent && resolutionRecorded(data, item.case_id, sent)) {
    settleResolution(resolveDraft, sent);
    setNotice(`Case resolved as ${dispositionName(sent.disposition).toLowerCase()}.`, 'ok');
  }
  const todo = stillToDo({ findings: ctx.findings, handoffs: Array.isArray(data.handoff_next_checks) ? data.handoff_next_checks : null,
    isOpen: item.status === 'open', person: personIn(labels) });
  const resolveForm = canResolve
    ? el('form', {
      class: 'form',
      onsubmit: (event) => {
        event.preventDefault();
        const { disposition: picked, reason: reasonInput } = event.currentTarget.elements;
        const disposition = picked.value;
        const reason = reasonInput.value.trim();
        if (!disposition) {
          setNotice('Choose a disposition before resolving the case.', 'error');
          return;
        }
        if (!reason) {
          setNotice('Enter a reason before resolving the case.', 'error');
          return;
        }
        if (draftIsStale(resolveDraft)) { setNotice(STALE_DRAFT, 'error'); return; }
        void resolveCase(item.case_id, item.revision, disposition, reason);
      },
    },
    el('fieldset', {
      class: 'fieldset',
      // Enter on a choice must not resolve the case. That takes the button.
      onkeydown: (event) => { if (event.key === 'Enter') event.preventDefault(); },
    },
    el('legend', { text: 'Disposition' }),
    Object.entries(DISPOSITIONS).map(([value, [name, hint]]) => el('label', { class: 'check' },
      el('input', { id: `resolve-as-${value}`, type: 'radio', name: 'disposition', value, required: 'required', checked: written && written.choice === value ? 'checked' : undefined,
        onchange: () => { writeDraft(resolveDraft, document.getElementById('resolve-reason').value, value); } }),
      el('span', {}, name, el('span', { class: 'hint', text: hint }))))),
    el('label', { for: 'resolve-reason', text: 'Resolution reason' }),
    draftField(el('textarea', { id: 'resolve-reason', name: 'reason', maxlength: '400', required: 'required', placeholder: aboutInvoice(obligation, latestInvoiceRead(obligation, ctx.allObligations)) ? 'For example: Payee change confirmed with the supplier.' : 'For example: Expected activity, confirmed with its owner.' }), resolveDraft),
    draftNote(resolveDraft, 'case'),
    el('div', { class: 'actions' },
      el('button', { class: 'button', type: 'submit', text: resolving ? 'Resolving...' : 'Resolve case', disabled: resolving ? 'disabled' : undefined }),
      el('span', { class: 'hint', text: 'Your name, disposition and reason are saved in the case history.' }),
    ),
    protection === 'Lapsed' ? el('p', { class: 'hint', text: "The hold has lapsed. Closing the case won't restore it, so it stays in Needs you." }) : null,
  )
    : item.status === 'resolved'
      ? resolution
        ? el('dl', { id: 'resolution', class: 'kv' },
          el('dt', { text: 'Disposition' }), el('dd', { text: dispositionName(resolution.disposition) }),
          el('dt', { text: 'Reason' }), el('dd', { text: resolution.reason }),
          el('dt', { text: 'Resolved by' }), el('dd', { text: resolvedBy.principal_label || labels[resolvedBy.principal_id] || 'Lab member' }),
          el('dt', { text: 'When' }), el('dd', {}, `${formatTime(resolvedBy.recorded_at)} `, jumpTo(`event-change-${resolvedBy.revision}`, 'Go to it in the timeline', 'resolution')))
        : el('p', { class: 'empty', text: "This case is resolved, but its disposition couldn't be read. Refresh to try again." })
      : !state.me.can_write
        ? el('p', { class: 'empty', text: 'Your role is read only.' })
        : el('p', { class: 'empty', text: 'Only the case owner can resolve it. An operator can take it over.' });

  const observeControl = state.me.can_write
    ? el('div', { class: 'inline-form' },
      el('button', { id: 'record-finding', class: 'button', type: 'button', text: 'Record a finding', onclick: () => { openFinding(item.case_id, 'new'); } }),
      canWriteObserve(evidenceRef, resolving) && el('button', {
        id: 'ask-defender', class: 'button secondary', type: 'button', text: 'Ask Zoltra to review',
        onclick: () => { void requestObserveTurn(evidenceRef); },
      }))
    : null;

  const localPause = pausesState && Array.isArray(pausesState.cases)
    ? pausesState.cases.find((entry) => entry.case_id === item.case_id) || null : null;
  const resolutionParts = [];
  if (localPause) {
    resolutionParts.push(el('p', {
      class: 'hint',
      text: `This case is paused (${localPause.reason}). Resume it under Case state, beside the case, to restart automated actions.`,
    }));
  }
  resolutionParts.push(todo);
  resolutionParts.push(resolveForm);
  const actionSection = caseActionSection(item, obligation, approvals, drafts, ctx.authority);
  const findingForm = findingArea({ item, obligation, findings: ctx.findings, protection, person: personIn(labels) });

  const handoffs = Array.isArray(data.handoff_next_checks) ? data.handoff_next_checks : null;
  const person = personIn(labels);
  const brief = briefOf(item, obligation, ctx.allObligations);
  const { tab } = ctx;
  const takeover = takeoverPart({ ...item, owner_display_name: owner }, protection);
  const head = el('div', { class: 'case-head' },
    el('div', { class: 'case-id' }, backLink(), el('h1', { text: item.scope.native_invoice_id }),
      el('p', { text: `${item.scope.org_id} · case ${item.case_id.slice(0, 8)} · owner ${owner} · ${item.status === 'open' ? 'open' : 'resolved'}` })),
    decisionBlock(brief, { spot: 'case', actions: [
      el('a', { id: 'case-next', class: 'button', href: caseHash(item.case_id, { ...brief.next, tab: brief.next.tab }), text: brief.next.text,
        onclick: (event) => { if (!brief.next.at) { event.preventDefault(); showCaseTab(brief.next.tab, { focus: true }); } } }),
      state.me.can_write && item.status === 'open' ? el('a', { id: 'case-handoff', class: 'button secondary', href: `#/handoffs?case=${encodeURIComponent(item.case_id)}`, text: 'Prepare handoff' }) : null,
      takeover] }));
  const actionsPanel = casePanel('actions', tab, actionSection || section('Response', 'Unknown', el('p', { class: 'empty', text: "Holds and requests couldn't be loaded. Refresh to try again." })),
    section('Resolution', canResolve ? 'Owner decision' : item.status === 'resolved' ? 'Recorded' : 'Read only', resolutionParts), casePrecedentSection(item));
  const kept = keptDraftsSection(item.case_id, ctx.formsLoaded);
  const names = { ...Object.fromEntries((state.caseMembers || []).map((member) => [member.principal_id, member.display_name])), ...labels };
  const node = el('div', { class: 'case', onclick: caseClicks },
    el('div', { class: 'case-main' },
      head, kept,
      caseTabs(item.case_id, tab, draftTabs(item.case_id)),
      casePanel('summary', tab,
        section('Current state', null, currentStateBlock(item, obligation, ctx.allObligations, caseState, { owner })),
        connectedPlace('summary', item.case_id),
        section('What the records show', null, joinedFacts(item, obligation, ctx.allObligations, labels)),
        caseLinksSection(links, sameItemCases(item, obligation, ctx.allObligations)),
        section('Case details', `Revision ${item.revision}`, summary)),
      casePanel('timeline', tab, timelineSection({
        item, changes, labels, obligation, all: ctx.allObligations, links,
        turns: ctx.turns, findings: ctx.findings, inquiries: ctx.inquiries, caseState, handoffs,
      }, observeControl)),
      casePanel('evidence', tab, connectedPlace('evidence', item.case_id), evidenceSection),
      casePanel('entities', tab, entitiesSection(item, obligation, ctx.allObligations)),
      actionsPanel,
      casePanel('notes', tab, notesSection(changes, handoffs, person)),
      casePanel('finding', tab, findingsSection(ctx.findings, person, state.me.can_write ? el('div', { class: 'inline-form' },
        el('button', { id: 'write-finding', class: 'button secondary', type: 'button', text: 'Write a finding', onclick: () => { openFinding(item.case_id, 'new'); } })) : null), findingForm)),
    el('aside', { class: 'case-side', 'aria-label': 'Beside this case' },
      el('div', { id: 'inspector', class: 'inspector', role: 'region', 'aria-label': 'Source record', hidden: 'hidden',
        onkeydown: (event) => { if (event.key === 'Escape' && !state.overlay) { event.preventDefault(); event.stopPropagation(); closeInspector(); } } }),
      caseContext(item, obligation, ctx.allObligations, { caseState, pauses: pausesState, authority: ctx.authority })));
  return { node, late: () => {
    const { at } = parseHash();
    const filled = ctx.connected.then((connected) => fillConnected(node, item, { ...connected, names }));
    if (at && at.startsWith('sequence-')) {
      savePlace({}, caseHash(item.case_id, { tab }));
      void filled.then((drawn) => {
        if (drawn && !showSequence(at.slice(9))) setNotice("Those connected records couldn't be shown on this case.", 'info');
      });
    } else if (at) {
      savePlace({}, caseHash(item.case_id, { tab }));
      const target = document.getElementById(at);
      if (target) showEntry(target); else setNotice("That entry isn't in this case's timeline. It may be listed under another check.", 'info');
    }
    // An open record is part of the place, so Back and Refresh bring it back.
    const { inspect, inspectBack, focus } = place() || {};
    if (inspect) void inspectRecord(inspect, null, inspectBack).then(() => {
      const link = focus === '#inspect-hunt' ? document.getElementById('inspect-hunt') : null;
      if (link && (document.activeElement === document.body || document.activeElement.tagName === 'H1')) link.focus({ preventScroll: true });
    });
  } };
}

function canWriteObserve(evidenceRef, resolving) {
  return Boolean(state.me && state.me.can_write && evidenceRef && !resolving);
}

// Other cases that name the same item in the same organization. A shared number is a
// place to look, never a link, so these are listed apart from the recorded ones.
function sameItemCases(item, obligation, all) {
  const word = aboutInvoice(obligation, latestInvoiceRead(obligation, all)) ? 'invoice' : 'item';
  if (!all) return el('p', { id: 'same-item', class: 'row-note', text: "Other cases with this number couldn't be loaded. Refresh to try again." });
  const others = all.filter((entry) => entry.case_id !== item.case_id && entry.org_id === item.scope.org_id && entry.native_invoice_id === item.scope.native_invoice_id);
  if (!others.length) return el('p', { id: 'same-item', class: 'row-note', text: `No other case on this ${word} was found.` });
  return el('div', { id: 'same-item', class: 'row' }, el('div', { class: 'row-main' },
    el('p', { class: 'row-title', text: `Other cases on this ${word}: ${others.length}` }),
    el('p', { class: 'row-sub', text: `They name the same ${word} in ${item.scope.org_id}. That alone isn't a recorded link.` }),
    others.map((entry) => el('p', {}, el('a', { id: `same-item-${entry.case_id.slice(0, 8)}`, class: 'state-link', href: caseHash(entry.case_id), text: `Case ${entry.case_id.slice(0, 8)}` }),
      `, ${entry.case_status === 'open' ? 'open' : 'resolved'}, owner ${entry.owner_display_name || 'not recorded'}, opened ${formatTime(entry.opened_at) || 'at a time not recorded'}`))));
}

function caseLinksSection(linksData, others) {
  const list = linksData && Array.isArray(linksData.links) ? linksData.links : [];
  const body = list.length
    ? list.map((link) => {
      const candidate = link.candidate && link.candidate.kind === 'case'
        ? `case ${link.candidate.case_id}`
        : link.candidate && link.candidate.kind === 'source_record'
          ? `evidence ${link.candidate.org_id}/${link.candidate.source}/${link.candidate.native_id}`
          : 'candidate';
      return row([
        el('p', { class: 'row-title', text: `${capitalize(plainText(link.state))} - ${plainText(link.reason)}` }),
        el('p', { class: 'row-sub', text: `${capitalize(plainText(link.relation))}: case ${link.from_case_id} to ${candidate}${link.linked_case_id ? ` (linked case ${link.linked_case_id})` : ''}` }),
        el('p', { class: 'row-sub', text: `Sources: ${(link.source_refs || []).join(', ') || 'none'}${(link.missing_refs || []).length ? ` - missing ${link.missing_refs.join(', ')}` : ''}` }),
        el('p', { class: 'row-sub', text: `Recorded ${formatTime(link.recorded_at)}` }),
      ]);
    })
    : el('p', { class: 'empty', text: linksData ? 'No recorded links.' : "These couldn't be loaded. Refresh to try again." });
  return section('Related cases', linksData ? `${list.length} recorded ${list.length === 1 ? 'link' : 'links'}` : 'Links unknown', [body, others]);
}

async function renderCaseView(token) {
  const route = parseHash();
  const id = route.id || '';
  const encoded = encodeURIComponent(id);
  state.allObligations = null;
  // These two get slower as the lab grows, so the case never waits for them.
  const connected = Promise.all([readSequences({ caseId: id }), quietRead('/api/v1/coverage')])
    .then(([sequences, coverage]) => ({ sequences, coverage: coverageOf(coverage) }));
  const [result, turnsResult, obligationsResult, approvalsResult, stateResult, pausesResult, findingsResult, draftsResult, linksResult, inquiriesResult, grantsResult, membersResult] = await Promise.all([
    api(`/api/v1/cases/${encoded}`),
    api(`/api/v1/cases/${encoded}/observe-turns`),
    api('/api/v1/obligations'),
    api('/api/v1/approvals'),
    api(`/api/v1/cases/${encoded}/state`),
    api('/api/v1/pauses'),
    api(`/api/v1/cases/${encoded}/findings`),
    api(`/api/v1/drafts?case_id=${encoded}`),
    api(`/api/v1/cases/${encoded}/links`),
    api(`/api/v1/cases/${encoded}/inquiries`),
    api('/api/v1/authority').catch(() => ({ ok: false })),
    api('/api/v1/members', { quiet: true }).catch(() => ({ ok: false })),
  ]);
  if (token !== state.renderToken) return null;
  state.caseMembers = membersResult.ok && membersResult.data && Array.isArray(membersResult.data.members) ? membersResult.data.members : null;
  if (!result.ok) {
    if (result.status >= 500) throw new Error('The case could not be loaded.');
    return el('div', { class: 'stack' },
      backLink(),
      section('Case', 'Unavailable', el('p', { class: 'empty', text: errorMessage(result, 'Case could not be loaded.') })),
    );
  }
  // Null means the part didn't load, which is never shown as empty.
  const listOf = (part, key) => (part.ok && part.data && Array.isArray(part.data[key]) ? part.data[key] : null);
  const allObligations = obligationsResult.ok && Array.isArray(obligationsResult.data.obligations)
    ? obligationsResult.data.obligations : null;
  const obligations = (allObligations || []).filter((entry) => entry.case_id === id);
  const approvals = approvalsResult.ok && Array.isArray(approvalsResult.data.approvals)
    ? approvalsResult.data.approvals : null;
  const caseState = stateResult.ok ? stateResult.data : null;
  const pauses = pausesResult.ok ? pausesResult.data : null;
  const drafts = draftsResult.ok && Array.isArray(draftsResult.data.drafts)
    ? draftsResult.data.drafts : null;
  state.caseDrafts = drafts;
  state.casePauses = pauses;
  state.allObligations = allObligations;
  return renderCase(result.data, {
    tab: parseHash().tab || 'summary', authority: authorityOf(grantsResult),
    observation: state.caseEvidence || null,
    resolving: state.resolving === true,
    turns: listOf(turnsResult, 'turns'), findings: listOf(findingsResult, 'findings'), findingLabels: (findingsResult.ok && findingsResult.data && findingsResult.data.labels) || {}, inquiries: listOf(inquiriesResult, 'inquiries'),
    obligation: obligations[0] || null, allObligations, approvals,
    caseState, pauses, drafts, formsLoaded: Boolean(allObligations && approvalsResult.ok && pauses),
    links: listOf(linksResult, 'links') ? linksResult.data : null,
    connected,
  });
}

async function loadCaseEvidence(caseId, evidenceRef) {
  setNotice(null);
  const result = await api(`/api/v1/observations/${encodeURIComponent(evidenceRef)}`);
  if (!result.ok) {
    setNotice(errorMessage(result, 'The evidence record could not be loaded.'), 'error');
    return;
  }
  if (parseHash().name !== 'case' || parseHash().id !== caseId) return;
  state.caseEvidence = result.data;
  await rerender();
}

async function resolveCase(caseId, revision, disposition, reason) {
  if (state.resolving) return;
  state.resolving = true;
  const draft = { scope: caseId, kind: 'resolution reason', ref: caseId, base: revision };
  const kept = readDraft(draft) || { text: reason, choice: disposition, base: revision, saved: null, protection: null };
  // The same decision sent again is the same request, so it can't be recorded twice.
  const again = kept.sent && kept.sent.expected_revision === revision && kept.sent.disposition === disposition && kept.sent.reason === reason;
  const body = again ? kept.sent : { v: '1.0', request_id: requestId(), expected_revision: revision, kind: 'resolve', disposition, reason };
  storeKey(draftKey(draft), { ...kept, sent: body });
  const path = `/api/v1/cases/${encodeURIComponent(caseId)}`;
  const lost = () => ({ ok: false, status: 0, data: null });
  const result = await api(`${path}/changes`, { method: 'POST', body }).catch(lost);
  const { data } = result;
  const refused = result.status >= 400 && result.status < 500 && data && typeof data.error === 'string';
  // Whatever the reply says, the history decides whether it was saved.
  const read = refused ? null : await api(path).catch(lost);
  state.resolving = false;
  if (read && read.ok && resolutionRecorded(read.data, caseId, body)) {
    settleResolution(draft, body);
    setNotice(`Case resolved as ${dispositionName(disposition).toLowerCase()}.`, 'ok');
  } else if (refused) {
    setNotice(data.error === 'case_revision_conflict'
      ? 'This case changed before you resolved it, so nothing was recorded. Your disposition and reason are kept.'
      : errorMessage(result, 'The case could not be resolved.'), 'error');
  } else {
    setNotice("ARES didn't confirm this. Check the case's status before you try again. Your disposition and reason are kept, and trying again won't record it twice.", 'error');
  }
  await rerender();
}

function takeoverRecorded(data, caseId, sent) {
  if (!state.me || !data || !data.case || data.case.case_id !== caseId || data.case.owner !== state.me.principal_id || !Array.isArray(data.changes)) return false;
  return data.changes.some((entry) => entry && entry.principal_id === state.me.principal_id && entry.change && entry.change.input
    && Object.keys(sent).every((name) => entry.change.input[name] === sent[name]));
}

async function takeOverCase(caseId, revision, reason) {
  setNotice(null);
  const path = `/api/v1/cases/${encodeURIComponent(caseId)}`;
  const body = { v: '1.0', request_id: requestId(), expected_revision: revision, kind: 'takeover', reason };
  const result = await send(`${path}/takeover`, body,
    (data) => Boolean(data.case && data.takeover) && data.case.case_id === caseId && data.case.owner === state.me.principal_id
      && data.takeover.case_id === caseId && data.takeover.taken_over_by === state.me.principal_id && data.takeover.reason === reason);
  // Without a usable reply, the case and its history say who owns it and why.
  const read = result.ok || wasRefused(result) ? null : await api(path).catch(() => null);
  if (!result.ok && !(read && read.ok && takeoverRecorded(read.data, caseId, body))) {
    // The page below is read again here, so telling the reader to reload would send them in a circle.
    const moved = result.data && result.data.error === 'case_revision_conflict';
    setNotice(moved ? "This case changed while you were writing, so you haven't taken it over. The latest version is below. Check it, select Keep my text, then take over the case."
      : changeFailed(result, 'The case could not be taken over.', "Check the case's owner before you try again. Your reason is kept."), 'error');
    await rerender();
    return;
  }
  clearDraft({ scope: caseId, kind: 'takeover reason', ref: caseId }, reason);
  setNotice('You now own this case.', 'ok');
  await rerender();
}

async function requestObserveTurn(evidenceRef) {
  setNotice(null);
  const result = await api('/api/v1/defender/turns', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), evidence_ref: evidenceRef },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, "Zoltra's review couldn't be requested."), 'error');
    return;
  }
  setNotice('Defender review requested.', 'ok');
  await rerender();
}

function applyConversation(caseId, conversation) {
  const draft = conversation && conversation.draft;
  const kept = readDraft(chatDraft(caseId));
  state.chatDrafts[caseId] = kept ? kept.text : savedChatText(conversation);
  state.chatDraftMeta[caseId] = { draft_revision: draft ? draft.draft_revision : 0 };
}

function savedChatText(conversation) {
  const body = conversation && conversation.draft && conversation.draft.body;
  return body && typeof body.text === 'string' ? body.text : '';
}

function conversationThread(conversation, caseInfo) {
  const messages = conversation && Array.isArray(conversation.messages) ? conversation.messages : [];
  if (!messages.length) {
    return el('p', { class: 'empty', text: 'No messages yet. Question a finding or ask what the evidence shows.' });
  }
  return el('div', { class: 'stack' }, messages.map((message) => {
    const ref = message.object_ref;
    const cited = ref
      ? el('a', {
        class: 'ghost',
        href: `#/cases/${encodeURIComponent(message.case_id)}`,
        text: `About ${caseInfo && caseInfo.case_id === ref ? `case ${caseInfo.scope.native_invoice_id}` : ref}`,
      })
      : null;
    const author = message.author_id === 'lab-defender' ? 'Lab defender'
      : message.author_id === state.me.principal_id ? 'You' : message.author_id;
    return el('div', { class: 'conv-msg' },
      el('div', { class: 'conv-meta', text: `${author} - ${formatTime(message.created_at)}` }),
      el('div', { class: 'conv-body', text: message.body }),
      cited,
    );
  }));
}

function conversationComposer(caseId, conversation, caseInfo) {
  const draft = conversation && conversation.draft ? conversation.draft : null;
  const textarea = el('textarea', {
    'aria-label': 'Message to Zoltra', maxlength: '2000',
    placeholder: 'Question a finding or ask about the evidence',
    oninput: (event) => {
      state.chatDrafts[caseId] = event.target.value;
      writeDraft(chatDraft(caseId), event.target.value);
    },
  });
  textarea.value = state.chatDrafts[caseId] || '';
  return el('div', { class: 'conv-compose' },
    draft && draft.object_changed
      ? el('p', { class: 'hint', text: `Your draft is kept. The case has changed since revision ${draft.base_revision}. Review it before sending.` })
      : null,
    textarea,
    draftNote(chatDraft(caseId), 'case', { savedText: savedChatText(conversation), redraw: () => refreshConversation(caseId) }),
    el('div', { class: 'decision-actions' },
      el('span', { class: 'hint', text: `About ${caseInfo ? caseInfo.scope.native_invoice_id : caseId}. Approvals are made on the case page.` }),
      el('div', { class: 'decision-actions' },
        el('button', { class: 'button secondary', type: 'button', text: 'Save draft', onclick: () => { void saveChatDraft(caseId, textarea.value); } }),
        el('button', { class: 'button', type: 'button', text: 'Send message', onclick: () => { void sendChatMessage(caseId, textarea.value); } }),
      ),
    ),
  );
}

function caseChoice(entry) {
  return `${entry.scope.native_invoice_id} (${entry.scope.org_id}), case ${entry.case_id.slice(0, 8)}`;
}

function scopeSelect(cases, current, onChange) {
  const select = el('select', { 'aria-label': 'Conversation case', onchange: (event) => { onChange(event.target.value); } },
    el('option', { value: '', text: 'Choose a case...' }),
    ...(Array.isArray(cases) ? cases : []).map((entry) => el('option', {
      value: entry.case_id,
      text: caseChoice(entry),
    })),
  );
  select.value = current || '';
  return select;
}

async function saveChatDraft(caseId, text, silent) {
  if (!silent) setNotice(null);
  if (draftIsStale(chatDraft(caseId))) {
    if (!silent) setNotice(STALE_DRAFT, 'error');
    return false;
  }
  const caseResult = await api(`/api/v1/cases/${encodeURIComponent(caseId)}`);
  const baseRevision = caseResult.ok ? caseResult.data.case.revision : 0;
  const meta = state.chatDraftMeta[caseId] || { draft_revision: 0 };
  const result = await api('/api/v1/drafts', {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), case_id: caseId,
      object_kind: 'chat', object_ref: caseId,
      expected_draft_revision: meta.draft_revision || 0,
      base_revision: baseRevision,
      body: { text: String(text || '') },
    },
  });
  if (!result.ok) {
    if (!silent) setNotice(errorMessage(result, 'The draft could not be saved.'), 'error');
    return false;
  }
  state.chatDraftMeta[caseId] = { draft_revision: result.data.draft_revision };
  if (state.chatDrafts[caseId] === undefined || !silent) state.chatDrafts[caseId] = String(text || '');
  clearDraft(chatDraft(caseId), String(text || ''), result.data.draft_revision);
  if (!silent) setNotice('Draft saved.', 'ok');
  return true;
}

async function sendChatMessage(caseId, text) {
  setNotice(null);
  if (!text.trim()) {
    setNotice(ERRORS.invalid_chat_message, 'error');
    return;
  }
  if (draftIsStale(chatDraft(caseId))) { setNotice(STALE_DRAFT, 'error'); return; }
  const result = await api('/api/v1/conversations/messages', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), case_id: caseId, body: text, object_ref: caseId },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The message could not be sent.'), 'error');
    return;
  }
  clearDraft(chatDraft(caseId), text);
  const typedSince = readDraft(chatDraft(caseId));
  state.chatDrafts[caseId] = typedSince ? typedSince.text : '';
  if (state.chatDraftMeta[caseId] && state.chatDraftMeta[caseId].draft_revision > 0) {
    await saveChatDraft(caseId, '', true);
  }
  setNotice('Message sent.', 'ok');
  await refreshConversation(caseId);
  void watchDefenderReply(caseId);
}

// The defender answer is produced by the durable worker from the persisted
// message turn, so it arrives after the send returns. Poll only while the same
// conversation stays open and refresh once the thread shows a defender reply.
async function watchDefenderReply(caseId) {
  const watch = { caseId };
  state.chatReplyWatch = watch;
  for (let attempt = 0; attempt < 45; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    if (state.chatReplyWatch !== watch) return;
    const route = parseHash();
    const visible = (state.overlay && state.overlay.caseId === caseId)
      || (route.name === 'conversation' && route.id === caseId);
    if (!visible) { state.chatReplyWatch = null; return; }
    const encoded = encodeURIComponent(caseId);
    const conv = await api(`/api/v1/conversations?case_id=${encoded}&object_ref=${encoded}`, { quiet: true });
    if (state.chatReplyWatch !== watch) return;
    const messages = conv.ok && Array.isArray(conv.data.messages) ? conv.data.messages : null;
    if (!messages) continue;
    const last = messages[messages.length - 1];
    if (last && last.author_id === 'lab-defender') {
      state.chatReplyWatch = null;
      await refreshConversation(caseId);
      return;
    }
  }
  if (state.chatReplyWatch === watch) state.chatReplyWatch = null;
}

async function refreshConversation(caseId) {
  if (state.overlay) {
    await loadOverlayConversation();
    return;
  }
  if (parseHash().name === 'conversation' && parseHash().id === caseId) await rerender();
}

function openConversationOverlay(caseId, returnFocusEl) {
  if (!state.me) return;
  if (state.overlay) {
    const existing = document.querySelector('#conversation-overlay textarea');
    if (existing) existing.focus();
    return;
  }
  state.overlayReturnFocus = returnFocusEl || document.activeElement || null;
  const scoped = caseId || currentCaseId() || null;
  state.overlay = {
    caseId: scoped,
    cases: state.openCases || null,
    conversation: null,
    caseInfo: null,
    loading: Boolean(scoped),
    loadingCases: !state.openCases,
    error: null,
    focus: true,
  };
  renderConversationOverlay();
  void hydrateOverlay();
}

async function hydrateOverlay() {
  const overlay = state.overlay;
  if (!overlay) return;
  if (!overlay.cases) {
    const casesResult = await api('/api/v1/queue?view=open');
    if (state.overlay !== overlay) return;
    if (casesResult.ok && Array.isArray(casesResult.data.items)) {
      state.openCases = casesResult.data.items;
      overlay.cases = state.openCases;
    }
    overlay.loadingCases = false;
  }
  if (!overlay.caseId) {
    overlay.loading = false;
    renderConversationOverlay();
    return;
  }
  await loadOverlayConversation();
}

async function loadOverlayConversation() {
  const overlay = state.overlay;
  if (!overlay || !overlay.caseId) return;
  const caseId = overlay.caseId;
  overlay.loading = overlay.conversation === null;
  renderConversationOverlay();
  const [convResult, caseResult] = await Promise.all([
    api(`/api/v1/conversations?case_id=${encodeURIComponent(caseId)}&object_ref=${encodeURIComponent(caseId)}`),
    api(`/api/v1/cases/${encodeURIComponent(caseId)}`),
  ]);
  if (state.overlay !== overlay || overlay.caseId !== caseId) return;
  overlay.loading = false;
  if (!convResult.ok) {
    overlay.error = errorMessage(convResult, 'Conversation could not be loaded.');
    overlay.conversation = null;
    renderConversationOverlay();
    return;
  }
  overlay.error = null;
  overlay.conversation = convResult.data;
  overlay.caseInfo = caseResult.ok ? caseResult.data.case : null;
  applyConversation(caseId, convResult.data);
  renderConversationOverlay();
  if (overlay.focus) {
    overlay.focus = false;
    const input = document.querySelector('#conversation-overlay textarea');
    if (input) input.focus();
  }
}

function renderConversationOverlay() {
  let root = document.getElementById('conversation-overlay');
  if (!state.overlay) {
    if (root) root.remove();
    return;
  }
  if (!root) {
    root = el('aside', {
      id: 'conversation-overlay', class: 'conv-overlay', role: 'dialog',
      'aria-label': 'Conversation', 'aria-modal': 'false',
    });
    document.body.append(root);
  }
  const overlay = state.overlay;
  const chipText = overlay.caseInfo
    ? `${overlay.caseInfo.scope.native_invoice_id} · case`
    : (overlay.caseId ? `Case ${overlay.caseId.slice(0, 8)}` : 'No case selected');
  const head = el('div', { class: 'conv-head' },
    el('div', {},
      el('span', { class: 'conv-chip', text: chipText }),
      el('span', { class: 'hint', text: ' Space + /' }),
    ),
    el('div', { class: 'conv-head-actions' },
      overlay.caseId
        ? el('a', {
          class: 'ghost', href: `#/cases/${encodeURIComponent(overlay.caseId)}/conversation`, text: 'Full screen',
          onclick: () => { closeConversationOverlay(false); },
        })
        : null,
      el('button', {
        class: 'button secondary', type: 'button', text: 'Close', 'aria-label': 'Close conversation',
        onclick: () => { closeConversationOverlay(true); },
      }),
    ),
  );
  const scope = el('div', { class: 'conv-scope' },
    el('span', { class: 'hint', text: 'Case' }),
    scopeSelect(overlay.cases, overlay.caseId, (value) => { void switchConversationScope(value); }),
  );
  const body = [];
  if (overlay.loading) {
    body.push(el('div', { class: 'conv-thread' }, el('p', { class: 'empty', text: 'Loading conversation...' })));
  } else if (overlay.error) {
    body.push(el('div', { class: 'conv-thread' }, el('p', { class: 'empty', text: overlay.error })));
  } else if (!overlay.caseId) {
    body.push(el('div', { class: 'conv-thread' }, el('p', {
      class: 'empty',
      text: 'Choose a case to open its conversation.',
    })));
  } else {
    body.push(el('div', { class: 'conv-thread' }, conversationThread(overlay.conversation, overlay.caseInfo)));
    body.push(conversationComposer(overlay.caseId, overlay.conversation, overlay.caseInfo));
  }
  root.replaceChildren(head, scope, ...body);
}

function closeConversationOverlay(restoreFocus = true) {
  const root = document.getElementById('conversation-overlay');
  if (root) root.remove();
  state.overlay = null;
  if (!restoreFocus) return;
  const target = state.overlayReturnFocus;
  if (target && target instanceof Element && target.isConnected) target.focus();
  else {
    const toggle = document.getElementById('conversation-toggle');
    if (toggle && typeof toggle.focus === 'function') toggle.focus();
  }
}

async function switchConversationScope(newCaseId) {
  const overlay = state.overlay;
  if (!overlay) return;
  const next = newCaseId || null;
  if (next === overlay.caseId) return;
  if (overlay.caseId && state.chatDrafts[overlay.caseId] && state.chatDrafts[overlay.caseId].trim()) {
    announceChatSave(await saveChatDraft(overlay.caseId, state.chatDrafts[overlay.caseId], true));
  }
  overlay.caseId = next;
  overlay.conversation = null;
  overlay.caseInfo = null;
  overlay.error = null;
  overlay.loading = Boolean(next);
  renderConversationOverlay();
  if (next) await loadOverlayConversation();
}

async function renderConversationView(token) {
  const route = parseHash();
  const caseId = route.id || '';
  const encoded = encodeURIComponent(caseId);
  const [convResult, caseResult, queueResult] = await Promise.all([
    api(`/api/v1/conversations?case_id=${encoded}&object_ref=${encoded}`),
    api(`/api/v1/cases/${encoded}`),
    api('/api/v1/queue?view=open'),
  ]);
  if (token !== state.renderToken) return null;
  const openCases = queueResult.ok && Array.isArray(queueResult.data.items) ? queueResult.data.items : [];
  state.openCases = openCases;
  const back = el('a', { class: 'back', href: `#/cases/${encoded}`, text: 'Back to case' });
  if (!convResult.ok) {
    return el('div', { class: 'stack' }, back, section('Conversation', 'Unavailable',
      el('p', { class: 'empty', text: errorMessage(convResult, 'Conversation could not be loaded.') })));
  }
  const caseInfo = caseResult.ok ? caseResult.data.case : null;
  applyConversation(caseId, convResult.data);
  const chipText = caseInfo ? `${caseInfo.scope.native_invoice_id} · case` : `Case ${caseId.slice(0, 8)}`;
  const scope = el('div', { class: 'conv-scope' },
    el('span', { class: 'hint', text: 'Case' }),
    scopeSelect(openCases, caseId, (value) => {
      if (!value || value === caseId) return;
      void (async () => {
        if (state.chatDrafts[caseId] && state.chatDrafts[caseId].trim()) {
          announceChatSave(await saveChatDraft(caseId, state.chatDrafts[caseId], true));
        }
        window.location.hash = `#/cases/${encodeURIComponent(value)}/conversation`;
      })();
    }),
  );
  return el('div', { class: 'stack conv-full' },
    back,
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Conversation' }),
      el('h1', { text: caseInfo ? caseInfo.scope.native_invoice_id : 'Case conversation' }),
      el('p', { text: 'Your private conversation with Zoltra about this case.' }),
      el('div', { class: 'row-actions' },
        el('span', { class: 'conv-chip', text: chipText }),
        el('a', { class: 'button secondary', href: `#/cases/${encoded}`, text: 'Open case' }),
        el('a', { class: 'button secondary', href: '#/shift', text: 'Back to Shift' }),
      ),
    ),
    section('Thread', `${convResult.data.messages.length} messages`, scope),
    el('div', { class: 'conv-thread-page' }, conversationThread(convResult.data, caseInfo)),
    conversationComposer(caseId, convResult.data, caseInfo),
  );
}

// ---------- Search filters ----------
// These live in the address. The server applies them to every stored record.
const FIELD_NAMES = {
  org: 'Organization', source: 'Source', item: 'Item', native_id: 'Record', operation: 'What', actor: 'Who',
  actor_kind: 'Actor type', result: 'Outcome', acting_as: 'Acting as', delegated_by: 'On behalf of',
  'fact.case_ref': 'Case ID in the source', 'fact.input_ref': 'Input ID in the source', 'fact.source_store_refs': "IDs from the source's store", 'fact.owner_role': 'Worker role',
};
const MINUTE = 60 * 1000;
const TIME_PRESETS = [['', 'Any time'], ['1', 'Last hour'], ['24', 'Last 24 hours'], ['168', 'Last 7 days'], ['custom', 'Set times']];

function scopeOf({ q = '', org = '', source = '', item = '', only = [], not = [], last = '', from = '', to = '', by = 'received' } = {}) {
  return { q, org, source, item, only, not, last, from, to, by };
}

function scopeKey(scope) {
  return JSON.stringify(scopeOf(scope));
}

function hasFilter(scope) {
  return filterCount(scope) > 0;
}

function filterCount(scope) {
  return ['org', 'source', 'item'].filter((field) => scope[field]).length + scope.only.length + scope.not.length + (scope.last || scope.from || scope.to ? 1 : 0);
}

function fieldName(field) {
  return FIELD_NAMES[field] || capitalize(plainText(field.replace(/^fact\./, '')));
}

function fieldValue(record, field) {
  const value = field === 'org' ? record.subject.org_id : field === 'source' ? record.subject.source
    : field === 'item' ? record.subject.native_invoice_id
      : field.startsWith('fact.') ? (record.facts || {})[field.slice(5)] : record[field];
  return value === undefined || value === null ? '' : String(value);
}

function splitFilter(text) {
  const at = text.indexOf(':');
  return [text.slice(0, at), text.slice(at + 1)];
}

function goHunt(change, { keep = true, focus = null } = {}) {
  const now = parseHash();
  const next = { ...scopeOf(now), view: now.view, ...('from' in change ? { last: '' } : {}), ...change };
  if ('from' in change) state.huntTimes = null;
  if (scopeKey(next) === scopeKey(now)) { void searchAgain(); return; }
  const here = place() || {};
  // Each change is its own step, so Back or Undo returns to the one before.
  // On a small screen it also shows the list, because that is what changed.
  history.pushState({ ares: true, from: here.from || '#/shift', listY: 0, focus, step: true, previewing: false }, '',
    searchHash({ ...next, record: keep && state.hunt ? state.hunt.selected : null }));
  state.lastHash = window.location.hash;
  state.renderToken += 1;
  setNotice(null);
  void rerender();
}

function filterBy(field, value, wanted) {
  const now = scopeOf(parseHash());
  const text = `${field}:${value}`;
  const only = now.only.filter((entry) => entry !== text);
  const not = now.not.filter((entry) => entry !== text);
  if (wanted && value && ['org', 'source', 'item'].includes(field)) goHunt({ only, not, [field]: value });
  else if (wanted) goHunt({ only: [...only, text], not });
  else goHunt({ only, not: [...not, text], ...(now[field] === value ? { [field]: '' } : {}) });
}

function filterChips(hunt) {
  const chip = (label, change) => el('button', {
    class: 'chip', type: 'button', 'aria-label': `Remove filter: ${label}`, title: label,
    // Read the filters now, in case another one was just added.
    onclick: () => { goHunt(typeof change === 'function' ? change(parseHash()) : change); },
  }, el('span', { text: label }), el('span', { class: 'chip-x', 'aria-hidden': 'true', text: '×' }));
  const named = (entry) => { const [field, value] = splitFilter(entry); return `${fieldName(field)}: ${value || 'not recorded'}`; };
  const chips = [
    ...['org', 'source', 'item'].filter((field) => hunt[field]).map((field) => chip(`${fieldName(field)}: ${hunt[field]}`, { [field]: '' })),
    ...hunt.only.map((entry) => chip(named(entry), (now) => ({ only: now.only.filter((other) => other !== entry) }))),
    ...hunt.not.map((entry) => chip(`Hiding ${splitFilter(entry)[1] || 'not recorded'} (${fieldName(splitFilter(entry)[0])})`, (now) => ({ not: now.not.filter((other) => other !== entry) }))),
    hunt.last ? chip(`${hunt.by === 'occurred' ? 'Happened' : 'Received'} in the ${TIME_PRESETS.find(([value]) => value === hunt.last)[1].toLowerCase()}`, { last: '' }) : null,
    !hunt.last && (hunt.from || hunt.to) ? chip(`${hunt.by === 'occurred' ? 'Happened' : 'Received'} ${hunt.from && hunt.to ? `${formatTime(hunt.from).replace(/ UTC$/, '')} to ${formatTime(hunt.to)}` : hunt.from ? `from ${formatTime(hunt.from)}` : `before ${formatTime(hunt.to)}`}`, { from: '', to: '' }) : null,
  ].filter(Boolean);
  const undo = (place() || {}).step;
  return el('div', { class: 'h-chips', role: 'group', 'aria-label': 'Filters and saved searches' }, savedPicker(hunt), chips,
    chips.length ? el('button', { id: 'hunt-clear', class: 'link', type: 'button', text: 'Clear filters', onclick: () => { goHunt({ ...scopeOf(), q: parseHash().q, by: hunt.by }); } }) : null,
    undo ? el('button', { id: 'hunt-undo', class: 'link', type: 'button', text: 'Undo', title: 'Go back to the search before this change', onclick: () => { if ((place() || {}).step) history.back(); } }) : null);
}

function bucketText(bucket) {
  return `${formatTime(new Date(bucket.from).toISOString()).replace(/ UTC$/, '')} to ${formatTime(new Date(bucket.to).toISOString())}`;
}

// One bar per slice of time. Click one, or drag across several, to keep only that time.
function timeBars(hunt) {
  const buckets = ((hunt.buckets && hunt.buckets.observations) || []).map(({ from, to, count }) => ({ from: Date.parse(from), to: Date.parse(to), count }));
  if (buckets.length < 2) return null;
  const most = Math.max(1, ...buckets.map((bucket) => bucket.count));
  const what = hunt.by === 'occurred' ? 'happened' : 'received';
  const count = (first, last) => {
    const total = buckets.slice(first, last + 1).reduce((sum, bucket) => sum + bucket.count, 0);
    return `${total} ${total === 1 ? 'record' : 'records'}`;
  };
  const span = (first, last) => bucketText({ from: buckets[first].from, to: buckets[last].to });
  const rest = `All matches, ${span(0, buckets.length - 1)}, by time ${what}`;
  const readout = el('p', { id: 'hunt-bars-text', class: 'h-bars-text', text: rest });
  const say = (a, b = a) => {
    const [first, last] = a < b ? [a, b] : [b, a];
    readout.replaceChildren(el('strong', { text: count(first, last) }), `, ${what} ${span(first, last)}`);
  };
  const pick = (a, b) => {
    const [first, last] = a < b ? [a, b] : [b, a];
    // Never reach past the times already chosen.
    const from = Math.max(buckets[first].from, hunt.window.from);
    const to = Math.min(buckets[last].to, hunt.window.to);
    goHunt({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
  };
  // A drag follows the pointer anywhere on the page, by mouse or touch.
  const drag = (start, pointer) => {
    let end = start;
    const nodes = [...bars.children];
    const move = (event) => {
      if (event.pointerId !== pointer) return;
      if (!event.buttons) { stop(event); return; }
      const { left, width } = bars.getBoundingClientRect();
      end = Math.min(nodes.length - 1, Math.max(0, Math.floor(((event.clientX - left) / width) * nodes.length)));
      nodes.forEach((node, index) => node.classList.toggle('picked', end !== start && index >= Math.min(start, end) && index <= Math.max(start, end)));
      say(start, end);
    };
    const stop = (event) => {
      if (event.pointerId !== pointer) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      for (const node of nodes) node.classList.remove('picked');
      if (event.type === 'pointerup' && end !== start && bars.isConnected) pick(start, end);
      else readout.textContent = rest;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };
  const bars = el('div', {
    id: 'hunt-bars', class: 'h-bars', role: 'group', 'aria-label': `Records over time. ${rest}. Arrow keys move between times.`,
    onpointerleave: () => { readout.textContent = rest; },
    onkeydown: (event) => {
      const nodes = [...event.currentTarget.children];
      const index = nodes.indexOf(event.target);
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: nodes.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      if (!nodes[next]) return;
      nodes[index].tabIndex = -1;
      nodes[next].tabIndex = 0;
      nodes[next].focus();
    },
  }, buckets.map((bucket, index) => el('button', {
    id: `bar-${bucket.from}`, class: 'h-bar', type: 'button', tabindex: index === buckets.length - 1 ? '0' : '-1',
    'aria-label': `${span(index, index)}, ${count(index, index)}`,
    onpointerdown: (event) => { if (event.button === 0) drag(index, event.pointerId); },
    onpointerenter: (event) => { if (!event.buttons) say(index); },
    onfocus: () => { say(index); },
    onblur: () => { readout.textContent = rest; },
    onclick: () => { pick(index, index); },
  }, el('span', { class: 'h-bar-fill' }))));
  buckets.forEach((bucket, index) => { const { style } = bars.children[index].firstChild; style.height = `${(bucket.count / most) * 100}%`; if (bucket.count) style.minHeight = '3px'; });
  return el('div', { class: 'h-time' }, bars, readout);
}

function utcInput(iso) {
  return iso ? new Date(iso).toISOString().slice(0, 16) : '';
}

function savedMatch(hunt) {
  return (hunt.saved || []).find((view) => scopeKey(savedScope(view)) === scopeKey(hunt)) || null;
}

function savedPicker(hunt) {
  const { saved } = hunt;
  const match = savedMatch(hunt);
  return [
    el('label', {}, el('span', { text: 'Saved' }), el('select', {
      id: 'hunt-saved', disabled: saved ? undefined : 'disabled',
      onchange: (event) => { const view = saved.find((entry) => entry.view_id === event.currentTarget.value); if (view) goHunt(savedScope(view), { keep: false }); },
    },
    el('option', { value: '', text: !saved ? "Couldn't load" : saved.length ? 'Choose a search' : 'None yet' }),
    (saved || []).map((view) => el('option', { value: view.view_id, text: view.name, selected: view === match })))),
    match ? el('button', { id: 'hunt-forget', class: 'link', type: 'button', text: 'Delete saved', 'aria-label': `Delete saved search ${match.name}`, onclick: (event) => { void forgetSearch(match, event.currentTarget); } })
      : saved && (hunt.q || hasFilter(hunt)) ? el('button', { id: 'hunt-save', class: 'link', type: 'button', text: 'Save search', 'aria-expanded': state.huntSaving === null ? 'false' : 'true', onclick: () => { state.huntSaving = state.huntSaving === null ? '' : null; void rerender().then(() => { const box = document.getElementById('hunt-save-name'); if (box) box.focus(); }); } }) : null,
  ];
}

function huntControls(hunt) {
  // Half-typed times survive a refresh.
  const typed = state.huntTimes;
  const custom = Boolean(typed || (!hunt.last && (hunt.from || hunt.to)));
  const sources = [...state.huntSources].sort();
  const current = hunt.org && hunt.source ? `${hunt.org} / ${hunt.source}` : '';
  const pickSource = (text) => { const [org = '', source = ''] = text ? text.split(' / ') : []; goHunt({ org, source, not: parseHash().not.filter((entry) => !source || entry !== `source:${source}`) }); };
  return [
    el('div', { class: 'h-controls' },
      el('label', {}, el('span', { text: 'Time' }), el('select', {
        id: 'hunt-time',
        onchange: (event) => {
          const { value } = event.currentTarget;
          state.huntTimes = value === 'custom' ? { from: '', to: '' } : null;
          if (value === 'custom') void rerender();
          else goHunt({ from: '', to: '', last: value });
        },
      }, TIME_PRESETS.map(([value, label]) => el('option', { value, text: label, selected: value === (custom ? 'custom' : hunt.last) })))),
      el('label', {}, el('span', { text: 'Order by' }), el('select', { id: 'hunt-by', onchange: (event) => { goHunt({ by: event.currentTarget.value }); } },
        [['received', 'Received'], ['occurred', 'Happened']].map(([value, label]) => el('option', { value, text: label, selected: value === hunt.by })))),
      el('label', {}, el('span', { text: 'Source' }), el('select', { id: 'hunt-source', onchange: (event) => { pickSource(event.currentTarget.value); } },
        el('option', { value: '', text: hunt.org || hunt.source ? (current ? 'Any source' : 'Set by filter') : 'Any source' }),
        sources.map((name) => el('option', { value: name, text: name, selected: name === current })),
        el('option', { disabled: 'disabled', value: '-', text: 'Only sources seen so far are listed' })))),
    custom ? el('form', {
      id: 'hunt-times', class: 'h-sub', onsubmit: (event) => {
        event.preventDefault();
        const box = event.currentTarget.elements;
        const iso = (key) => (box[key].value === utcInput(hunt[key]) ? hunt[key] : new Date(`${box[key].value}Z`).toISOString());
        const from = box.from.value && iso('from');
        const to = box.to.value && iso('to');
        if (from && to && from >= to) { setNotice('The start time must be before the end time.', 'error'); return; }
        state.huntTimes = null;
        goHunt({ from, to });
      },
      oninput: (event) => { const box = event.currentTarget.elements; state.huntTimes = { from: box.from.value, to: box.to.value }; },
    },
    el('label', {}, el('span', { text: 'From (UTC)' }), el('input', { id: 'hunt-from', name: 'from', type: 'datetime-local', min: '1970-01-01T00:00', max: '9999-12-31T23:59', value: typed ? typed.from : utcInput(hunt.from) })),
    el('label', {}, el('span', { text: 'Before (UTC)' }), el('input', { id: 'hunt-to', name: 'to', type: 'datetime-local', min: '1970-01-01T00:00', max: '9999-12-31T23:59', value: typed ? typed.to : utcInput(hunt.to) })),
    el('button', { class: 'button secondary', type: 'submit', text: 'Apply' })) : null,
    state.huntSaving !== null && !savedMatch(hunt) ? el('form', { class: 'h-sub', onsubmit: (event) => { event.preventDefault(); void saveSearch(hunt, event.submitter); } },
      el('label', { class: 'grow' }, el('span', { text: 'Name' }), el('input', { id: 'hunt-save-name', maxlength: '80', required: 'required', value: state.huntSaving, oninput: (event) => { state.huntSaving = event.currentTarget.value; } })),
      el('button', { class: 'button secondary', type: 'submit', text: 'Save' }),
      el('span', { class: 'hint', text: 'Only you can see it.' })) : null,
  ];
}

// Saved searches use the personal views the server already keeps.
function savedScope(view) {
  const filters = view.filters || {};
  const text = (key) => (typeof filters[key] === 'string' ? filters[key] : undefined);
  const list = (key) => (Array.isArray(filters[key]) ? filters[key].filter((entry) => typeof entry === 'string') : undefined);
  return scopeOf({ q: text('q'), org: text('org'), source: text('source'), item: text('item'), last: text('last'), from: text('from'), to: text('to'), by: text('by'), only: list('only'), not: list('not') });
}

function focusSaved() {
  const box = document.getElementById('hunt-saved');
  if (box) box.focus();
}

async function saveSearch(hunt, button) {
  const name = state.huntSaving.trim();
  if (!name) { setNotice('Enter a name for this search.', 'error'); return; }
  const filters = { kind: 'hunt', ...Object.fromEntries(Object.entries(scopeOf(hunt)).filter(([, value]) => value.length)) };
  if ([hunt.q, ...hunt.only, ...hunt.not].some((text) => [...text].length > 120) || hunt.only.length > 20 || hunt.not.length > 20) {
    setNotice('This search is too long to save. Shorten the text or remove a filter.', 'error');
    return;
  }
  button.disabled = true;
  const result = await api('/api/v1/views', { method: 'POST', body: { name, filters } }).catch(() => null);
  if (button.isConnected) button.disabled = false;
  if (!result) setNotice("The connection dropped, so ARES can't tell whether this was saved. Refresh to check.", 'error');
  else if (!result.ok) setNotice(errorMessage(result, "The search couldn't be saved."), 'error');
  else { state.huntSaving = null; await rerender(); focusSaved(); setNotice(`Saved "${name}".`, 'ok'); }
}

async function forgetSearch(view, button) {
  button.disabled = true;
  const result = await api(`/api/v1/views/${encodeURIComponent(view.view_id)}`, { method: 'DELETE' }).catch(() => null);
  if (button.isConnected) button.disabled = false;
  if (result && (result.ok || result.status === 404)) { await rerender(); focusSaved(); setNotice(`Deleted the saved search "${view.name}".`, 'ok'); } else setNotice("The saved search couldn't be deleted. Refresh and try again.", 'error');
}

// Every stored field, with a way to keep it, hide it or look for it elsewhere.
function fieldInspector(record) {
  const amount = formatAmount(record);
  const line = (field) => {
    const value = fieldValue(record, field);
    const name = fieldName(field);
    const say = value || 'not recorded';
    // The server searches the stored text, where quotes, slashes and line breaks are written differently.
    const plain = value.length > 2 && !/["\\\u0000-\u001f]/.test(value);
    const act = (id, label, title, run) => el('button', { id: `${id}-${field}`, class: 'link', type: 'button', text: label, 'aria-label': `${label} ${name} ${say}`, title, onclick: run });
    return el('tr', {}, el('th', { scope: 'row', text: name }), el('td', { class: value ? 'mono' : 'row-sub', text: value || 'Not recorded' }),
      value.length > 200 ? el('td', { class: 'f-acts row-sub', text: 'Too long to filter' }) : el('td', { class: 'f-acts' }, act('only', 'Only', 'Show only this value', () => { filterBy(field, value, true); }),
        act('not', 'Hide', 'Hide this value', () => { filterBy(field, value, false); }),
        plain ? act('find', 'Find', 'Search all records for this value', () => { goHunt({ ...scopeOf(), q: value }, { keep: false }); }) : null));
  };
  const time = (name, iso, by) => el('tr', {}, el('th', { scope: 'row', text: name }), el('td', { class: 'mono', text: formatTime(iso) || 'Not recorded' }),
    el('td', { class: 'f-acts' }, Number.isFinite(Date.parse(iso)) ? el('button', {
      id: `near-${by}`, class: 'link', type: 'button', text: '±30 min', 'aria-label': `±30 min around when this ${by === 'occurred' ? 'happened' : 'was received'}`,
      onclick: () => { const at = Date.parse(iso); goHunt({ by, from: new Date(at - 30 * MINUTE).toISOString(), to: new Date(at + 30 * MINUTE).toISOString() }); },
    }) : null));
  const facts = Object.keys(record.facts || {}).sort();
  const optional = ['acting_as', 'delegated_by'].filter((field) => field in record);
  return el('div', {},
    el('table', { class: 'fields' }, el('tbody', {},
      ['actor', 'actor_kind', ...optional, 'operation', 'result'].map(line),
      amount ? el('tr', {}, el('th', { scope: 'row', text: 'Amount' }), el('td', { class: 'mono', text: amount }), el('td', {})) : null,
      time('Happened', record.occurred_at, 'occurred'), time('Received', record.received_at, 'received'),
      ['org', 'source', 'item', 'native_id'].map(line))),
    facts.length ? el('h4', { class: 'f-head', text: 'Details from the source' }) : null,
    facts.length ? el('table', { class: 'fields' }, el('tbody', {}, facts.map((key) => line(`fact.${key}`)))) : null,
    el('p', { class: 'p-note', text: "This is the cleaned-up copy ARES stores. The source's original isn't kept here." }),
    storedRecord(record));
}

// ---------- Search ----------
// Finds stored records whether or not anyone has opened a case, and opens the
// exact record that was picked.
function searchHash({ view = 'records', record = null, selected = null, ...rest } = {}) {
  const { q, org, source, item, only, not, last, from, to, by } = scopeOf(rest);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ q, org, source, item, last, from, to })) if (value) query.set(key, value);
  for (const text of only) query.append('only', text);
  for (const text of not) query.append('not', text);
  if (by !== 'received') query.set('by', by);
  if (view !== 'records') query.set('view', view);
  if (record || selected) query.set('record', record || selected);
  const text = query.toString();
  return `#/search${text ? `?${text}` : ''}`;
}

function sameItem(a, b) {
  return a.org_id === b.org_id && a.source === b.source && a.native_invoice_id === b.native_invoice_id;
}

// Cases opened from this exact record, then other cases on the same item in
// the same organization and source. Nothing is matched on a number alone.
function casesForRecord(record, cases) {
  const own = cases.filter((item) => (item.evidence_refs || []).includes(record.ref));
  return { own, related: cases.filter((item) => !own.includes(item) && sameItem(item.scope, record.subject)) };
}

// The cases opened from each record of one search answer, and the cases whose shared
// findings cite it. The server matches the full reference. A record without a readable
// entry is left out, which means unknown, never none.
function linksIn(data) {
  const cases = (list) => Array.isArray(list) && list.every((item) => item && typeof item.case_id === 'string' && item.scope && Array.isArray(item.evidence_refs));
  const list = data && Array.isArray(data.observation_case_links) ? data.observation_case_links : [];
  return new Map(list.filter((entry) => entry && typeof entry.ref === 'string' && cases(entry.opened_from) && cases(entry.cited_by)).map((entry) => [entry.ref, entry]));
}

// One record's links, read now. The search is narrowed to the moment the record came in.
async function readLinks(record) {
  const at = Date.parse(record.received_at);
  if (!Number.isFinite(at)) return null;
  const { org_id: org, source, native_invoice_id: item } = record.subject;
  const query = new URLSearchParams({ org, source, item, from: new Date(at).toISOString(), to: new Date(at + 1).toISOString() });
  const result = await api(`/api/v1/search?${query}`, { quiet: true }).catch(() => null);
  return (result && result.ok && linksIn(result.data).get(record.ref)) || null;
}

// Who cited a record in one case. Null means the answer didn't say.
const citationsIn = (item) => (Array.isArray(item.citations) && item.citations.length ? item.citations : null);
// Every finding there that cites the record has been corrected since.
const onlyCorrected = (item) => Boolean(citationsIn(item)) && citationsIn(item).every((entry) => entry.source === 'analyst' && entry.standing === false);

function caseLabel(record, cases, links) {
  const { own: listed, related } = casesForRecord(record, cases || []);
  const own = listed.length ? listed : links ? links.opened_from : [];
  if (!cases && !own.length) return { label: 'Unknown', tone: 'warn', under: "Case list didn't load" };
  if (own.length) {
    const open = own.some((item) => item.status === 'open');
    return { label: open ? 'Open case' : 'Resolved', tone: '', under: own.length > 1 ? `${own.length} cases` : own[0].owner_display_name };
  }
  const cited = links ? links.cited_by.length : 0;
  const current = links ? links.cited_by.filter((item) => !onlyCorrected(item)).length : 0;
  return { label: 'No case', tone: '', under: current ? `Cited by ${current} ${current === 1 ? 'case' : 'cases'}` : cited ? 'Citation corrected' : !links ? 'Cited: unknown' : related.length ? `${related.length} on this item` : '' };
}

function shortTime(iso) {
  return formatTime(iso).replace(/ UTC$/, '');
}

function recordAction(record) {
  if (record.unread) return "Contents couldn't be read";
  const amount = formatAmount(record);
  return `${record.operation || 'Not recorded'}${amount ? `, ${amount}` : ''}`;
}

function recordRow(record, cases, selected, links) {
  const found = caseLabel(record, cases, links);
  const happened = shortTime(record.occurred_at) || (record.unread ? 'Unknown' : 'Not recorded');
  const received = shortTime(record.received_at);
  const name = record.subject.native_invoice_id;
  const type = typeWord(simulatedRecord(record));
  const from = `${type ? `${type} · ` : ''}${record.subject.org_id} / ${record.subject.source}`;
  const amount = formatAmount(record);
  return el('div', {
    class: `q-row${selected ? ' selected' : ''}`, role: 'option', id: `hit-${record.ref}`,
    'aria-selected': selected ? 'true' : 'false', tabindex: selected ? '0' : '-1',
    'aria-label': `${name}, record ${record.native_id}, ${from}. ${recordAction(record)}. Happened ${happened}, received ${received}. ${found.label}${found.under ? `, ${found.under}` : ''}.`,
    dataset: { ref: record.ref },
  },
  el('span', { class: 'q-cell' },
    el('span', { class: 'mono', text: happened, title: `Happened ${happened} UTC` }),
    received !== happened ? el('span', { class: 'q-sub', text: `Got ${received.slice(0, -5) === happened.slice(0, -5) ? received.slice(-5) : received}`, title: `Received ${received} UTC` }) : null),
  el('span', { class: 'q-cell' },
    el('span', { class: 'q-main', text: name, title: name }),
    el('span', { class: 'q-sub mono', text: record.native_id, title: record.native_id })),
  el('span', { class: 'q-cell' },
    el('span', { class: record.unread ? 'warn-text' : '', text: record.unread ? "Couldn't be read" : record.operation || 'Not recorded', title: record.operation || '' }),
    el('span', { class: 'q-sub', text: `${amount ? `${amount} · ` : ''}${from}`, title: from })),
  el('span', { class: 'q-cell' },
    el('span', { class: `q-state ${found.tone}`, text: found.label }),
    found.under ? el('span', { class: 'q-sub', text: found.under, title: found.under }) : null));
}

function caseResult(item) {
  const invoice = item.scope.native_invoice_id;
  const status = item.status === 'open' ? 'Open' : 'Resolved';
  const type = typeWord(item.simulated);
  return el('a', { id: `found-${item.case_id}`, class: 'q-row', href: `#/cases/${encodeURIComponent(item.case_id)}`,
    'aria-label': `${invoice}, case ${item.case_id.slice(0, 8)}. ${status}.${type ? ` ${type}.` : ''} Owner ${item.owner_display_name}. ${item.scope.org_id} / ${item.scope.source}. Opened ${shortTime(item.opened_at)}.` },
    el('span', { class: 'q-cell' }, el('span', { class: 'mono', text: shortTime(item.opened_at) })),
    el('span', { class: 'q-cell' },
      el('span', { class: 'q-main', text: invoice }),
      el('span', { class: 'q-sub mono', text: item.case_id.slice(0, 8) })),
    el('span', { class: 'q-cell' },
      el('span', { text: `Owner ${item.owner_display_name}` }),
      el('span', { class: 'q-sub', text: `${item.scope.org_id} / ${item.scope.source}` })),
    el('span', { class: 'q-cell' }, el('span', { class: 'q-state', text: status }), typeMark(item.simulated)));
}

// The type of a case listed beside a record: the server's answer for a found case,
// otherwise the record the case was opened from. Undefined means neither is here.
function caseType(item, records) {
  if ('simulated' in item) return item.simulated;
  const found = ((state.hunt && state.hunt.foundCases) || []).find((each) => each.case_id === item.case_id);
  if (found) return found.simulated;
  const opening = records.find((record) => record.ref === item.evidence_refs[0]);
  return opening ? simulatedRecord(opening.record || opening) : undefined;
}

const UNREAD_RECORD = "ARES stores this record, but its contents couldn't be read. What it says is unknown.";
const HUNT_VIEWS = [['records', 'Records'], ['nocase', 'No case'], ['cases', 'Cases']];
const SEARCH_LIMIT = 50;

// Reads the record and everything filed under the same item. The record comes
// from its own address, so a link still opens it after the results change.
async function readRecord(ref, listed, tied = true) {
  try {
    let record = listed || null;
    if (!record) {
      const result = await api(`/api/v1/observations/${encodeURIComponent(ref)}`);
      if (!result.ok) return { failed: result.status === 404 ? 'missing' : 'record' };
      record = takeRecord(result.data);
      if (!record || !record.subject) return { failed: 'record' };
    }
    const { org_id: org, source, native_invoice_id: name } = record.subject;
    const [entity, links] = await Promise.all([api(`/api/v1/entities/${encodeURIComponent(`${org}:${source}:${name}`)}`).catch(() => ({ ok: false })), tied ? readLinks(record) : null]);
    if (entity.ok && entity.data && Array.isArray(entity.data.observations)) entity.data.observations = entity.data.observations.map(takeRecord);
    return { record, entity: entity.ok ? entity.data : null, links };
  } catch { return { failed: 'record' }; }
}

const CITATIONS_SHOWN = 4;

// Each citation keeps its own author. A corrected finding stays listed and says so,
// and standing findings come first.
function citationLines(item) {
  const list = citationsIn(item);
  if (!list) return el('p', { class: 'row-sub', text: "Who cited it couldn't be read." });
  const person = (entry) => entry.source === 'analyst';
  const line = (entry) => {
    const when = formatTime(entry.recorded_at) || 'time not recorded';
    if (entry.source === 'zoltra') return el('li', { class: 'citation' }, el('p', {}, `Zoltra${entry.defender_label ? ` (${entry.defender_label})` : ''}, `, el('a', { id: `cite-${item.case_id}-${entry.output_id || ''}-${entry.turn_id}`, class: 'link', href: caseHash(item.case_id, { tab: 'timeline' }), text: 'in a review' }), `. ${when}`));
    if (!person(entry)) return el('li', { class: 'citation' }, el('p', { text: `Author not recognized. ${when}` }));
    const old = entry.standing === false;
    return el('li', { class: `citation${old ? ' old' : ''}` },
      el('p', { class: 'clamp', title: entry.subject }, old ? el('strong', { text: 'Corrected since. ' }) : null, el('a', { id: `cite-${item.case_id}-${entry.finding_id}`, class: 'link', href: caseHash(item.case_id, { tab: 'timeline', at: `event-finding-${entry.finding_id}` }), text: entry.subject })),
      el('p', { class: 'row-sub', text: `${entry.authored_by_label}, ${when}. ${capitalize(plainText(entry.severity))} severity${old ? ' at the time' : ''}` }),
      old ? null : el('p', { class: 'row-sub clamp', title: entry.uncertainty, text: `Not sure about: ${entry.uncertainty}` }));
  };
  const order = [...list.filter((entry) => person(entry) && entry.standing !== false), ...list.filter((entry) => !person(entry)), ...list.filter((entry) => person(entry) && entry.standing === false)];
  const rest = order.slice(CITATIONS_SHOWN);
  return [el('ul', { class: 'citations' }, order.slice(0, CITATIONS_SHOWN).map(line)),
    rest.length ? el('details', { class: 'citations-rest' }, el('summary', { id: `cite-more-${item.case_id}`, text: `Show ${rest.length} more` }), el('ul', { class: 'citations' }, rest.map(line))) : null];
}

function caseLine(item, records, record, id = 'linked') {
  // A case about another item or source says which one.
  const about = sameItem(item.scope, record.subject) ? '' : `, about ${item.scope.native_invoice_id} from ${item.scope.source}`;
  return el('li', {},
    el('a', { id: `${id}-${item.case_id}`, class: 'link mono', href: `#/cases/${encodeURIComponent(item.case_id)}`, text: item.case_id.slice(0, 8), 'aria-label': `Open case ${item.case_id.slice(0, 8)}` }),
    ` ${item.status === 'open' ? 'open' : 'resolved'}, owner ${item.owner_display_name}, opened ${formatTime(item.opened_at)}${about} `, typeMark(caseType(item, records)), id === 'cited' ? citationLines(item) : null);
}

function recordPreview(detail) {
  const back = el('button', { id: 'record-back', class: 'button secondary p-back', type: 'button', text: 'Back to list', onclick: () => { closeRecord(); } });
  if (detail.failed) {
    return [el('div', { class: 'p-head' }, back, el('div', { class: 'p-title' }, el('h2', { id: 'record-title', tabindex: '-1', text: 'Record not shown' }))),
      el('p', { class: 'empty', text: detail.failed === 'missing' ? "That record isn't in this lab. Nothing else is shown in its place." : "That record couldn't be loaded. Refresh to try again." })];
  }
  const { record, entity, links } = detail;
  const { org_id: org, source, native_invoice_id: name } = record.subject;
  const known = entity ? knownCases(record, entity.cases) : [];
  const { own: holding, related: about } = casesForRecord(record, known);
  // Three separate ties: opened from this exact record, added to a case, or only cited.
  const openedIds = (links ? links.opened_from : []).map((item) => item.case_id);
  const opened = [...(links ? links.opened_from : []), ...holding.filter((item) => item.evidence_refs[0] === record.ref && !openedIds.includes(item.case_id))];
  const added = holding.filter((item) => item.evidence_refs[0] !== record.ref);
  const own = [...opened, ...added];
  const cited = links ? links.cited_by : [];
  const related = about.filter((item) => !cited.some((other) => other.case_id === item.case_id));
  const listed = Boolean(state.hunt && state.hunt.cases);
  const near = [record, ...(entity ? entity.observations : [])];
  const lines = (list, id) => el('ul', { class: 'p-list' }, list.map((item) => caseLine(item, near, record, id)));
  const head = (text) => el('h4', { class: 'f-head', text });
  const apart = related.length || cited.length || !links;
  const others = entity ? entity.observations.filter((other) => other.ref !== record.ref) : [];
  const claim = entity && !own.length && state.me.can_write
    ? el('button', {
      id: 'record-claim', class: `button${apart ? ' secondary' : ''}`, type: 'button', text: related.length || cited.length ? 'Open a separate case' : 'Claim case',
      onclick: (event) => { void claimRecord(record, event.currentTarget, links); },
    }) : null;
  return [
    el('div', { class: 'p-head' }, back,
      el('div', { class: 'p-title' },
        el('h2', { id: 'record-title', tabindex: '-1', text: name }),
        el('p', { class: 'row-sub' }, typeMark(simulatedRecord(record)), simulatedRecord(record) === false ? null : ' ', `Record ${record.native_id} · ${org} / ${source}`)),
      own.length === 1 ? el('a', { class: 'button', href: `#/cases/${encodeURIComponent(own[0].case_id)}`, text: 'Open case' }) : null),
    el('section', { id: 'record-cases', class: `state-block case-ties${entity && links ? '' : ' warn'}`, 'aria-label': 'Case' },
      head('Opened from this record'),
      opened.length ? lines(opened, 'linked') : el('p', { text: entity || links ? 'No case has been opened from this record.' : "Unknown. ARES couldn't check for cases." }),
      head('Cited by shared findings'),
      cited.length ? lines(cited, 'cited') : el('p', { text: links ? "No case's shared findings cite this record." : "Unknown. ARES couldn't check whether a case's shared findings cite this record." }),
      added.length ? [head('This record was added to'), lines(added, 'linked')] : null,
      related.length ? [head('Opened from other records about this item'), lines(related, 'linked')] : null,
      !entity && links ? el('p', { class: 'p-note', text: "ARES couldn't check for other cases about this item." }) : null,
      entity && !listed && !added.length ? el('p', { class: 'p-note', text: "ARES couldn't check whether this record was added to a case about another item." }) : null,
      claim ? el('div', { class: 'p-actions' }, claim, el('span', { class: 'hint', text: 'You become the owner.' }))
        : !entity ? own.length ? null : el('p', { class: 'p-note', text: 'Refresh before opening a case, so you don\'t open a second one.' })
          : !own.length ? el('p', { class: 'p-note', text: 'Your role is read only, so you can\'t open a case.' }) : null,
      entity && state.me.can_write ? attachPart(record, own, related, cited) : null),
    el('section', { class: 'p-part' }, el('h3', { text: 'Source record' }), record.unread ? el('p', { class: 'warn-text', text: UNREAD_RECORD }) : [agentNote(record), fieldInspector(record)]),
    el('section', { class: 'p-part' }, el('h3', { text: 'Other records about this item' }),
      !entity ? el('p', { class: 'row-sub', text: "Unknown. These couldn't be loaded." })
        : others.length ? el('ul', { class: 'p-list' }, others.slice(-10).reverse().map((other) => el('li', {},
          el('button', { id: `other-${other.ref}`, class: 'link mono', type: 'button', text: other.native_id, onclick: () => { void selectRecord(other.ref, { focus: 'preview' }); } }),
          ` ${recordAction(other)}, ${formatTime(other.occurred_at) || 'time not recorded'}`)))
          : el('p', { class: 'row-sub', text: 'None.' }),
      others.length > 10 ? el('p', { class: 'p-note', text: `Showing the newest 10 of ${others.length}.` }) : null,
      el('p', { class: 'p-note', text: `Only records with this exact ID from ${org} / ${source}. A matching number in another system isn't proof that it's the same item.` })),
  ];
}

// ---------- Add a record to an existing case ----------
// A record can sit in a case about another item, so the full case list is used too.
function knownCases(record, cases) {
  const more = state.hunt && state.hunt.cases ? state.hunt.cases : [];
  return [...cases, ...more.filter((item) => (item.evidence_refs || []).includes(record.ref) && !cases.some((known) => known.case_id === item.case_id))];
}

const attachNoteDraft = (ref) => ({ scope: 'lab', kind: 'attach note', ref });
const attachCaseDraft = (ref) => ({ scope: 'lab', kind: 'attach case', ref });

// The last add sent for a record, until its answer is known. It outlives a
// reload, so a lost answer can still be matched to the case history.
const attachSentDraft = (ref) => ({ scope: 'lab', kind: 'attach case', ref: `sent ${ref}` });

function lastSent(ref) {
  const { sent } = state.attach;
  const kept = sent.has(ref) ? null : readDraft(attachSentDraft(ref));
  if (kept) try { sent.set(ref, JSON.parse(kept.text)); } catch { /* Treated as never sent. */ }
  return sent.get(ref);
}

function keepSent(ref, entry) {
  if (entry) state.attach.sent.set(ref, entry); else state.attach.sent.delete(ref);
  storeKey(draftKey(attachSentDraft(ref)), entry ? { text: JSON.stringify(entry) } : null);
}

// Results for records that are no longer on screen. Each keeps its own line, so
// one can't hide another, and they stay in view until closed.
function noteResult(ref, text, tone) {
  const notice = document.getElementById('notice');
  if (!notice.querySelector('[data-record]')) {
    // Something already said here, such as a link to a case, stays above the result.
    const focused = notice.contains(document.activeElement) ? document.activeElement : null;
    const earlier = notice.hidden ? [] : [...notice.childNodes];
    const tone0 = notice.classList.contains('error') ? 'warn' : 'ok';
    notice.hidden = false;
    notice.replaceChildren(...(earlier.length ? [el('span', { class: 'result', 'data-record': notice.dataset.about || '', 'data-tone': tone0 }, earlier)] : []), el('button', {
      id: 'notice-close', class: 'link', type: 'button', text: 'Close',
      onclick: () => {
        setNotice(null);
        const row = document.querySelector('#hunt-rows .q-row.selected');
        if (row) row.focus({ preventScroll: true });
      },
    }));
    if (focused) focused.focus({ preventScroll: true });
  }
  for (const line of notice.querySelectorAll('[data-record]')) if (line.dataset.record === ref) line.remove();
  notice.insertBefore(el('span', { class: 'result', 'data-record': ref, 'data-tone': tone, text }), document.getElementById('notice-close'));
  markResults();
}

function markResults() {
  const notice = document.getElementById('notice');
  notice.className = `notice results ${notice.querySelector('[data-tone="warn"]') ? 'warn' : 'ok'}`;
  // On a phone the results stay on top, so a focused row must stop below them.
  document.getElementById('main').style.setProperty('--results', `${notice.offsetHeight}px`);
}

// A newer answer replaces that record's earlier result. Other results stay.
function dropResult(ref) {
  const lines = [...document.querySelectorAll('#notice [data-record]')];
  const old = lines.filter((line) => line.dataset.record === ref);
  if (!old.length) return;
  if (old.length === lines.length) { setNotice(null); return; }
  for (const line of old) line.remove();
  markResults();
}

const hasResults = () => Boolean(document.querySelector('#notice [data-record]'));

// The revision is the one on screen when the case was picked. The server
// refuses the change if the case has moved since.
function pickCase(ref, item) {
  clearDraft(attachCaseDraft(ref));
  if (item) writeDraft({ ...attachCaseDraft(ref), base: item.revision }, item.case_id);
}

function caseTag(item) {
  return `${item.scope.native_invoice_id}, case ${item.case_id.slice(0, 8)}`;
}

function attachPart(record, own, related, cited = []) {
  const { ref } = record;
  const { open, said, busy } = state.attach;
  const cases = state.hunt ? state.hunt.cases : null;
  const picked = readDraft(attachCaseDraft(ref));
  const free = (cases || []).filter((item) => item.status === 'open' && !own.some((mine) => mine.case_id === item.case_id))
    .sort((a, b) => a.scope.native_invoice_id.localeCompare(b.scope.native_invoice_id) || String(a.opened_at).localeCompare(String(b.opened_at)));
  if (cases && picked && !free.some((item) => item.case_id === picked.text)) {
    // It was resolved, or it already has this record. The note stays.
    clearDraft(attachCaseDraft(ref));
    picked.gone = true;
    const kept = readDraft(attachNoteDraft(ref)) ? ' Your note is kept.' : '';
    const holder = own.find((mine) => mine.case_id === picked.text);
    said.set(ref, { text: holder ? `This record is now in the case for ${caseTag(holder)}.${kept}` : `The case you picked is no longer open.${kept} Choose another case.`, tone: 'warn', caseId: picked.text });
  }
  const lost = busy.has(ref) ? null : lastSent(ref);
  const landed = lost && own.find((item) => item.case_id === lost.caseId);
  if (landed && !lost.checking) {
    said.set(ref, { text: `This record is now in the case for ${caseTag(landed)}. Checking whether that was your add.`, tone: 'warn', caseId: landed.case_id });
    void settleLost(ref, lost, landed);
  }
  const said0 = said.get(ref);
  const message = said0 ? el('div', { id: 'attach-said', class: `attach-said ${said0.tone}`, role: 'status', tabindex: '-1' },
    el('p', { text: said0.text }),
    said0.caseId ? el('a', { class: 'state-link', href: `#/cases/${encodeURIComponent(said0.caseId)}`, text: 'Open that case' }) : null) : null;
  if (!cases) return el('div', { class: 'attach' }, message, el('p', { class: 'p-note', text: "The case list couldn't be loaded, so you can't add this to a case. Refresh to try again." }));
  const showing = open.has(ref) ? open.get(ref) : Boolean((picked && !picked.gone) || readDraft(attachNoteDraft(ref)));
  const toggle = el('button', {
    id: 'record-attach', class: `button${own.length || !(related.length || cited.length) || showing ? ' secondary' : ''}`, type: 'button', 'aria-expanded': String(showing),
    text: showing ? 'Close' : own.length ? 'Add to another case' : 'Add to a case', disabled: busy.has(ref) ? 'disabled' : undefined,
    onclick: () => { open.set(ref, !showing); repaintRecord(ref, showing ? 'record-attach' : 'attach-case'); },
  });
  const head = el('div', { class: 'p-actions' }, toggle, showing ? el('span', { class: 'hint', text: 'Closing keeps your note.' }) : null);
  if (!showing) return el('div', { class: 'attach' }, message, head);
  const citing = free.filter((item) => cited.some((other) => other.case_id === item.case_id));
  const near = free.filter((item) => related.some((other) => other.case_id === item.case_id));
  const far = free.filter((item) => !near.includes(item) && !citing.includes(item));
  const option = (item) => el('option', {
    value: item.case_id, selected: picked && !picked.gone && picked.text === item.case_id ? 'selected' : undefined,
    text: `${item.scope.native_invoice_id} · ${item.case_id.slice(0, 8)} · ${item.owner_display_name} · opened ${shortTime(item.opened_at)}`,
  });
  const select = el('select', {
    id: 'attach-case', name: 'case', required: 'required', disabled: busy.has(ref) ? 'disabled' : undefined,
    onchange: (event) => { pickCase(ref, free.find((item) => item.case_id === event.currentTarget.value)); said.delete(ref); repaintRecord(ref, 'attach-case'); },
  }, el('option', { value: '', text: free.length ? 'Choose an open case' : 'No other open cases' }),
  citing.length ? el('optgroup', { label: 'Shared findings cite this record' }, citing.map(option)) : null,
  near.length ? el('optgroup', { label: 'About the same item' }, near.map(option)) : null,
  far.length ? el('optgroup', { label: near.length || citing.length ? 'Other open cases' : 'Open cases' }, far.map(option)) : null);
  const note = draftField(el('textarea', { id: 'attach-note', name: 'note', maxlength: '400', placeholder: 'Why does this record belong in that case?', disabled: busy.has(ref) ? 'disabled' : undefined }), attachNoteDraft(ref));
  return el('div', { class: 'attach' }, message, head,
    el('form', {
      class: 'form', onsubmit: (event) => { event.preventDefault(); void attachRecord(record, own); },
    },
    el('label', { for: 'attach-case', text: 'Case' }), select,
    el('label', { for: 'attach-note', text: 'Note (optional)' }), note,
    el('div', { class: 'actions' },
      el('button', { id: 'attach-send', class: 'button', type: 'submit', text: busy.has(ref) ? 'Adding...' : 'Add record', disabled: busy.has(ref) ? 'disabled' : undefined }),
      el('span', { class: 'hint', text: "The case keeps its owner. Your name and note go in its history." }))));
}

// An add whose answer was lost has turned up in the case. The case history says
// whether it was this add, by its request ID, or a separate one.
async function settleLost(ref, lost, kase) {
  const { attach } = state;
  lost.checking = true;
  let changes = null;
  try {
    const result = await api(`/api/v1/cases/${encodeURIComponent(kase.case_id)}`, { quiet: true });
    if (result.ok && result.data && Array.isArray(result.data.changes)) changes = result.data.changes;
  } catch { /* Can't tell yet. */ }
  lost.checking = false;
  if (!state.me || attach.sent.get(ref) !== lost || attach.busy.has(ref)) return;
  lost.checking = true;
  const mine = changes && changes.some((change) => attachInput(change) && attachInput(change).request_id === lost.id);
  if (mine) clearDraft(attachNoteDraft(ref), lost.note);
  const left = readDraft(attachNoteDraft(ref));
  const text = !changes ? `This record is in the case for ${caseTag(kase)}. ARES couldn't check whether your add went through.${left ? ' Your note is kept.' : ''} Refresh to check again.`
    : mine ? `Added to the case for ${caseTag(kase)}.${lost.note ? ` ${left ? 'The note you sent first' : 'Your note'} is in its history.` : ''}${left ? " Your newer text is kept here, but it isn't in the case." : ''}`
      : `This record was added to the case for ${caseTag(kase)} separately, so your add wasn't needed.${left ? ' Your note is kept, but it isn\'t in the case.' : ''}`;
  attach.said.set(ref, { text, tone: mine ? 'ok' : 'warn', caseId: kase.case_id });
  if (changes) { keepSent(ref, null); dropResult(ref); }
  if (mine && !left) attach.open.delete(ref);
  repaintRecord(ref);
  lost.checking = false;
}

// Redraws only the open record, so the list, its scroll and the page stay put.
function repaintRecord(ref, focus) {
  const { hunt } = state;
  const pane = document.getElementById('hunt-preview');
  if (!hunt || !pane || hunt.selected !== ref || !hunt.details.has(ref)) return false;
  const top = pane.scrollTop;
  const stored = pane.querySelector('details');
  const wasOpen = stored && stored.open ? pane.querySelector('pre').scrollTop : null;
  const active = pane.contains(document.activeElement) ? document.activeElement : null;
  const key = active && (focusKey(active) || active.tagName.toLowerCase());
  const caret = active && active.tagName === 'TEXTAREA' ? [active.selectionStart, active.selectionEnd] : null;
  paintRecord(hunt.details.get(ref));
  if (wasOpen !== null && pane.querySelector('details')) {
    pane.querySelector('details').open = true;
    pane.querySelector('pre').scrollTop = wasOpen;
  }
  pane.scrollTop = top;
  const node = focus && document.getElementById(focus);
  if (node) { node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'nearest' }); } else if (key) {
    const again = pane.querySelector(key);
    if (again) again.focus({ preventScroll: true });
    if (again && caret) again.setSelectionRange(...caret);
  }
  return true;
}

// Every case, read again. Null means the page can't tell.
async function readCases() {
  const lists = await Promise.all(['open', 'resolved'].map((view) => api(`/api/v1/queue?view=${view}`).catch(() => ({ ok: false }))));
  return lists.every((list) => list.ok && list.data && Array.isArray(list.data.items)) ? lists.flatMap((list) => list.data.items) : null;
}

async function attachRecord(record, shownIn) {
  const { ref } = record;
  const { attach } = state;
  if (attach.busy.has(ref)) return;
  const picked = readDraft(attachCaseDraft(ref));
  const note = ((readDraft(attachNoteDraft(ref)) || {}).text || '').trim();
  const typed = note ? ' Your note is kept.' : '';
  const name = `Record ${record.native_id}`;
  // The answer belongs to this record. If the analyst has moved on, say it at the top instead.
  const tell = async (text, tone, { caseId = null, reload = true } = {}) => {
    attach.busy.delete(ref);
    attach.said.set(ref, { text, tone, caseId });
    // On a phone the record is hidden while the list is showing.
    const here = () => parseHash().name === 'search' && state.hunt && state.hunt.selected === ref && state.hunt.view !== 'cases'
      && scopeKey(state.hunt) === scopeKey(parseHash()) && Boolean(document.getElementById('hunt-preview')?.offsetParent);
    // Someone who has started doing something else keeps their focus.
    const idle = () => document.activeElement === document.body || document.activeElement.closest('.attach');
    const mine = idle();
    if (reload && parseHash().name === 'search') await rerender();
    // Always redrawn, so its button works again even when the answer goes to the top.
    const shown = here();
    if (repaintRecord(ref, shown && mine && idle() ? 'attach-said' : null) && shown) return;
    if (state.me) noteResult(ref, `${name}: ${text}`, tone);
  };
  if (!picked) { attach.said.set(ref, { text: 'Choose a case first.', tone: 'warn' }); repaintRecord(ref, 'attach-case'); return; }
  // A failed search is still true while this sends.
  if (hasResults()) dropResult(ref); else if (document.getElementById('notice').dataset.about !== 'search') setNotice(null);
  attach.busy.add(ref);
  attach.said.delete(ref);
  repaintRecord(ref);
  const body = { v: '1.0', expected_revision: picked.base, kind: 'attach', evidence_ref: ref, ...(note ? { note } : {}) };
  const same = JSON.stringify([picked.text, body]);
  const before = lastSent(ref);
  // After a dropped connection the same request goes out with the same ID, so it can't be recorded twice.
  const again = before && before.same === same ? before.id : null;
  if (!again) {
    const latest = await readCases();
    if (!latest) { await tell(`ARES couldn't check this record's cases, so nothing was added.${typed} Try again.`, 'warn', { reload: false }); return; }
    const other = latest.find((item) => item.evidence_refs.includes(ref) && !shownIn.some((known) => known.case_id === item.case_id));
    if (other) {
      await tell(`This record is now in the case for ${caseTag(other)}. That happened after this page loaded, so nothing more was added.${typed}`, 'warn', { caseId: other.case_id });
      return;
    }
  }
  const id = again || requestId();
  keepSent(ref, { same, id, caseId: picked.text, note });
  let result = null;
  try { result = await api(`/api/v1/cases/${encodeURIComponent(picked.text)}/changes`, { method: 'POST', body: { ...body, request_id: id } }); } catch { /* No answer. */ }
  // A cut-off reply is no answer either: the add may have been saved.
  if (!result || result.status >= 500 || (result.ok && !(result.data && result.data.case_id))) {
    await tell(`The connection dropped, so ARES can't tell whether this was added.${typed} Select Add record again. It won't be added twice.`, 'warn', { reload: false });
    return;
  }
  keepSent(ref, null);
  const error = result.data && result.data.error;
  if (result.ok) {
    clearDraft(attachNoteDraft(ref), note);
    clearDraft(attachCaseDraft(ref));
    attach.open.delete(ref);
    await tell(`Added to the case for ${caseTag(result.data)}.${note ? ' Your note is in its history.' : ''}`, 'ok', { caseId: result.data.case_id });
  } else if (error === 'case_revision_conflict' && result.data.current) {
    const now = result.data.current;
    if (now.status === 'resolved') {
      clearDraft(attachCaseDraft(ref));
      await tell(`The case for ${caseTag(now)} has been resolved, so nothing was added.${typed} Choose another case.`, 'warn', { caseId: now.case_id });
    } else {
      pickCase(ref, now);
      await tell(`The case for ${caseTag(now)} changed after you picked it. It was at revision ${picked.base} and is now at revision ${now.revision}. Nothing was added.${typed} Check the case, then select Add record again.`, 'warn', { caseId: now.case_id });
    }
  } else await tell(`${errorMessage(result, "The record couldn't be added.")} Nothing was added.${typed}`, 'warn', { caseId: error === 'evidence_already_attached' ? picked.text : null });
}

// A case may have been opened, or a shared finding may have cited this record, since the
// page loaded. `shown` is what the page said about citations: the links, null for unknown,
// or nothing where the page doesn't show them. Anything new is shown before a case opens.
async function claimRecord(record, button, shown) {
  button.disabled = true;
  setNotice(null);
  const { page } = document.getElementById('view').dataset;
  try {
    const { entity, links } = await readRecord(record.ref, record);
    const news = links ? links.cited_by.filter((item) => !(shown ? shown.cited_by : []).some((other) => other.case_id === item.case_id)) : [];
    if (!entity) setNotice("ARES couldn't check for existing cases, so no case was opened. Try again.", 'error');
    else if (casesForRecord(record, entity.cases).own.length) {
      const { own } = casesForRecord(record, entity.cases);
      await showExistingCase(own.find((item) => item.status === 'open') || own[0], page, record.ref);
    } else if (news.length || (!links && shown !== null)) {
      const { hunt } = state;
      if (hunt && hunt.details.has(record.ref)) hunt.details.set(record.ref, { record, entity, links });
      const listed = hunt && links ? hunt.found.find((each) => each.ref === record.ref) : null;
      const line = listed && document.getElementById(`hit-${record.ref}`);
      if (listed) hunt.links.set(record.ref, links);
      if (line) line.replaceWith(recordRow(listed, hunt.cases, hunt.selected === record.ref, links));
      const here = repaintRecord(record.ref, news.length ? `cited-${news[0].case_id}` : null);
      setNotice(`${!links ? "ARES couldn't check whether a case's shared findings cite this record" : news.length === 1 ? "A case's shared finding cites this record" : `Shared findings on ${news.length} cases cite this record`}, so no case was opened. ${here ? 'Read the record again before you open one.' : ''}`, 'info');
      if (!here) document.getElementById('notice').append(el('a', { id: 'notice-record', class: 'link', href: searchHash({ q: record.subject.native_invoice_id, record: record.ref }), text: 'Open the record in Hunt' }));
      // The reason sits above the page, which may be scrolled past it.
      if (!here && !isEditableTarget(document.activeElement) && !state.overlay && document.getElementById('view').dataset.page === page) {
        document.getElementById('notice').scrollIntoView({ block: 'center' });
        document.getElementById('notice-record').focus({ preventScroll: true });
      }
    } else await claimObservation(record.ref, page);
  } catch {
    setNotice("The connection dropped, so ARES can't tell whether the case was opened. Refresh before you try again.", 'error');
  } finally { button.disabled = false; }
}

function closeRecord() {
  document.getElementById('hunt').classList.remove('previewing');
  savePlace({ previewing: false });
  const row = document.querySelector('#hunt-rows .q-row.selected') || document.querySelector('#hunt-rows .q-row');
  if (row) row.focus(); else document.getElementById('search-q').focus();
}

function paintRecord(detail) {
  const pane = document.getElementById('hunt-preview');
  pane.replaceChildren(...recordPreview(detail).filter(Boolean));
}

function markAway(hunt, away = document.getElementById('hunt-away')) {
  away.hidden = !hunt.selected || hunt.rows.some((record) => record.ref === hunt.selected);
}

// Selecting never redraws the list, so rows, scroll and focus stay put.
async function selectRecord(ref, { focus = null } = {}) {
  const { hunt } = state;
  if (!hunt) return;
  hunt.selected = ref;
  const load = ++hunt.load;
  const rows = document.getElementById('hunt-rows');
  for (const node of rows.querySelectorAll('.q-row')) {
    const on = node.dataset.ref === ref;
    node.classList.toggle('selected', on);
    node.setAttribute('aria-selected', String(on));
    node.tabIndex = on ? 0 : -1;
    if (on) node.scrollIntoView({ block: 'nearest' });
    if (on && focus === 'row') node.focus({ preventScroll: true });
  }
  if (!rows.querySelector('.q-row.selected') && rows.querySelector('.q-row')) rows.querySelector('.q-row').tabIndex = 0;
  if (hunt.resuming) {
    // Picking a record makes this the place to come back to.
    hunt.resuming = false;
    savePlace({ y: window.scrollY, listY: rows.scrollTop, focus: `#${CSS.escape(`hit-${ref}`)}`, caret: null });
  }
  // Only the record changes here. A search that is loading or failed keeps its
  // place in the address, so it can still land or be tried again.
  state.lastSearch = searchHash({ ...parseHash(), record: ref });
  savePlace({}, state.lastSearch);
  markAway(hunt);
  let detail = hunt.details.get(ref);
  if (!detail) {
    const pane = document.getElementById('hunt-preview');
    pane.scrollTop = 0;
    pane.replaceChildren(el('p', { class: 'empty', role: 'status', text: 'Loading record...' }));
    // Holding an arrow key should not send one request per row passed.
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (hunt !== state.hunt || load !== hunt.load) return;
    detail = await readRecord(ref, hunt.found.find((record) => record.ref === ref));
    if (hunt !== state.hunt || load !== hunt.load || !pane.isConnected) return;
    if (!detail.failed && detail.entity) hunt.details.set(ref, detail);
  }
  paintRecord(detail);
  document.getElementById('hunt-preview').scrollTop = 0;
  if (focus === 'preview') document.getElementById('record-title').focus({ preventScroll: true });
}

function openRecord(ref) {
  if (onePane()) {
    document.getElementById('hunt').classList.add('previewing');
    savePlace({ previewing: true });
    void selectRecord(ref, { focus: 'preview' });
  } else void selectRecord(ref, { focus: 'row' });
}

function startSearch(q) {
  goHunt({ q }, { keep: false, focus: '#search-q' });
}

// The box can hold newer text than the list, so the list names its own search.
function searchAbout(hunt) {
  if (hunt.problem) return 'Nothing is shown for this search.';
  return `${hunt.q ? `Results for "${hunt.q}".` : hasFilter(hunt) ? 'No search text.' : 'All stored records.'} ${searchScope(hunt)}`;
}

// Asks for one page of a search. The server does all the filtering, counting and
// sorting. A pin keeps the list as it was when the search was first run.
async function searchPage(scope, place = {}, options = {}) {
  const query = new URLSearchParams();
  // "Last" is kept in hours here and sent in minutes. It replaces set times.
  const sent = scope.last ? { last: String(Number(scope.last) * 60) } : { from: scope.from, to: scope.to };
  for (const [key, value] of Object.entries({ q: scope.q, org: scope.org, source: scope.source, item: scope.item, ...sent, by: scope.by, ...place })) if (value) query.set(key, value);
  for (const text of scope.only) query.append('only', text);
  for (const text of scope.not) query.append('not', text);
  const result = await api(`/api/v1/search?${query}`, options);
  if (result.ok && result.data && Array.isArray(result.data.observations)) result.data.observations = result.data.observations.map(takeRecord);
  return result;
}

// A place that no longer works, a filter the server can't use, or a failed read.
function searchProblem(result) {
  const field = result && result.data && result.data.field;
  if (result && (result.status === 400 || (result.status === 422 && field === 'pin'))) return 'expired';
  return result && result.status === 422 ? 'filter' : 'failed';
}

function searchedAt(hunt) {
  const at = new Date(hunt.pin).toISOString();
  return at.slice(0, 10) === new Date(serverNow()).toISOString().slice(0, 10) ? `${at.slice(11, 16)} UTC` : formatTime(at);
}

function howMany({ count, exact }) {
  return exact ? String(count) : `at least ${count}`;
}

function things(total, word) {
  return `${howMany(total)} ${word}${total.count === 1 && total.exact ? '' : 's'}`;
}

function searchScope(hunt) {
  const { view, found, cases, rows, next, total, caseTotal, foundCases } = hunt;
  const at = `Searched at ${searchedAt(hunt)}.`;
  if (!(view === 'cases' ? foundCases : found).length) return `No matching ${view === 'cases' ? 'cases' : 'records'}. ${at}`;
  if (view === 'cases') {
    const more = !caseTotal.exact || caseTotal.count > foundCases.length;
    const kinds = [['live', false], ['simulated', true], ['type unknown', null]].map(([word, type]) => [foundCases.filter((item) => (type === null ? typeof item.simulated !== 'boolean' : item.simulated === type)).length, word]).filter(([number]) => number);
    const types = ` ${kinds.length > 1 ? `Shown here: ${kinds.map(([number, word]) => `${number} ${word}`).join(', ')}.` : `${foundCases.length === 1 ? 'It is' : 'All shown are'} ${kinds[0][1] === 'type unknown' ? 'of unknown type' : kinds[0][1]}.`}`;
    return `${more ? `The first ${foundCases.length} of ${things(caseTotal, 'matching case')}. Narrow the search to see the rest.` : `${things(caseTotal, 'matching case')}.`}${types} A case matches on its ID, the record it was opened from or a record added to it. ${at}`;
  }
  if (view === 'nocase') {
    return !cases ? "The case list couldn't be loaded, so ARES can't tell which records have no case."
      : `${rows.length} of the ${found.length} records loaded ${rows.length === 1 ? 'has' : 'have'} no case.${next ? ` ${capitalize(things(total, 'record'))} match, so load older ones to check more.` : ' Every match was checked.'} ${at}`;
  }
  const kind = hunt.q || hasFilter(hunt) ? 'matching record' : 'stored record';
  const order = hunt.by === 'occurred' ? 'latest event first' : 'newest received first';
  // Counting stops at the server's limit, but loading can go past it.
  const beyond = !total.exact && found.length >= total.count;
  if (next) return `Showing ${found.length} of ${beyond ? `more than ${found.length} ${kind}s` : things(total, kind)}, ${order}. ${at}`;
  return `${found.length === 1 ? `1 ${kind}` : `All ${found.length} ${kind}s, ${order}`}. ${at}`;
}

const SEARCH_PARTS = { q: 'the search text', org: 'the organization', source: 'the source', item: 'the item', only: 'a value you chose to keep', not: 'a value you chose to hide', by: 'the order', from: 'the start time', to: 'the end time', last: 'the time range' };

function searchTrouble(hunt) {
  if (hunt.problem === 'filter') return `ARES can't search with ${SEARCH_PARTS[hunt.badField] || 'one of these filters'}. It may be too long or not a field ARES stores. Change or remove it to search again.`;
  if (hunt.problem === 'expired') return 'Your place in this search no longer works. Your filters are kept.';
  return "This search didn't load, so ARES can't tell whether anything matches. Your filters are kept.";
}

// The sources this search looks at, with the server's own check of each.
function searchSources(hunt) {
  const all = (hunt.sources && hunt.sources.sources) || [];
  const values = (list) => list.map(splitFilter).filter(([field, value]) => field === 'source' && value).map(([, value]) => value);
  const named = hunt.source ? [hunt.source] : values(hunt.only);
  const hidden = values(hunt.not);
  return all.filter(({ source }) => !hidden.includes(source) && (!named.length || named.includes(source)));
}

function sourceRead(entry) {
  const { state: read, source_read_at: at } = entry;
  if (read === 'unavailable') return 'not collected by ARES';
  const { failure, event } = sourceFacts(entry);
  const good = read === 'fresh' ? `last good read ${formatTime(at)}` : read === 'stale' ? `last good read ${formatTime(at)}, out of date` : 'no confirmed read';
  const { line } = pastFailure(entry);
  return `${failure ? `last try failed ${failure}; ` : ''}${good}${line ? `; ${line}` : ''}; last event ${event}`;
}

function sourceSummary(hunt) {
  if (!hunt.sources) return "ARES couldn't check when sources were last read.";
  const list = searchSources(hunt);
  if (!list.length) return '';
  if (list.length === 1) return `Source ${list[0].source}: ${sourceRead(list[0])}.`;
  const count = (read) => list.filter((entry) => entry.state === read).length;
  const minutes = Math.round(hunt.sources.stale_after_seconds / 60);
  const parts = [[list.filter((entry) => entry.last_error).length, 'failed the last try'], [count('stale'), 'out of date'], [count('unknown'), 'with no confirmed read'], [count('unavailable'), 'not collected'], [recoveredIn(list), 'recovered after a failed try'],
    [list.filter((entry) => readLimits(entry).kind === 'missing').length, 'with a log unavailable'], [list.filter((entry) => readLimits(entry).kind === 'partial').length, 'read in part']].filter(([number]) => number);
  return `Sources: ${count('fresh')} of ${list.length} read in the last ${minutes} minutes${parts.length ? `, ${parts.map(([number, text]) => `${number} ${text}`).join(', ')}` : ''}.`;
}

// Redrawn by the background check, so the read times stay current.
function paintSources(hunt, box = document.getElementById('hunt-sources')) {
  if (!box) return;
  const list = searchSources(hunt);
  const text = hunt.problem ? '' : sourceSummary(hunt);
  box.hidden = !text;
  if (!text) { box.replaceChildren(); return; }
  const worker = workerFact(hunt.sources);
  const line = hunt.sources ? el('p', { id: 'hunt-worker', class: worker.tone, text: worker.text }) : '';
  const limits = list.length === 1 ? limitsList(list[0]) : null;
  // The worker runs for every source, so its last run stays here when one is picked.
  if (list.length < 2 && !limits) { box.replaceChildren(el('p', { text }), line); return; }
  const id = limits ? 'hunt-limits' : 'hunt-sources-more';
  const summary = document.getElementById(id);
  const open = Boolean(summary && summary.parentElement.open);
  const focused = box.contains(document.activeElement);
  const { scrollTop } = box;
  const details = limits ? el('details', {}, el('summary', { id, text: `Limits of that read: ${limitsWords(list[0])}` }), limits)
    : el('details', {}, el('summary', { id, text }),
      el('ul', {}, list.map((entry) => el('li', {}, el('span', { class: entry.last_error ? 'warn-text' : '' }, el('strong', { text: entry.source }), ` ${sourceRead(entry)}`), limitsList(entry))), el('li', { id: 'hunt-worker', class: worker.tone, text: worker.text })));
  details.open = open;
  if (limits) box.replaceChildren(el('p', { text }), details, line); else box.replaceChildren(details);
  box.scrollTop = scrollTop;
  if (focused) details.querySelector('summary').focus({ preventScroll: true });
}

// What an empty result can and can't mean.
function emptyMeans(hunt) {
  const list = searchSources(hunt);
  const unsure = "so this doesn't show that nothing happened.";
  if (!list.length && hunt.sources && hunt.sources.sources.length) return 'These filters leave out every source.';
  if (!list.length) return `ARES can't tell when its sources were last read, ${unsure}`;
  if (list.length === 1) {
    const [{ source, state: read, source_read_at: at }] = list;
    if (read === 'unavailable') return `ARES doesn't collect ${source}, ${unsure}`;
    if (list[0].last_error) return `ARES's last try to read ${source} failed ${sourceFacts(list[0]).failure}. ${at ? `The last good read was ${formatTime(at)}` : 'No good read is recorded'}, ${unsure}`;
    if (read === 'unknown') return `ARES has no confirmed read of ${source}, ${unsure}`;
    const { kind } = readLimits(list[0]);
    const gap = kind === 'missing' ? ` That read couldn't get every log, ${unsure}` : kind === 'partial' ? ` That read leaves some things out, ${unsure}` : '';
    return `ARES last read ${source} at ${formatTime(at)}${read === 'stale' ? ', which is out of date' : ''}. Anything after that isn't here yet.${gap}`;
  }
  if (list.some((entry) => entry.last_error)) return `ARES couldn't read some sources on its last try, ${unsure}`;
  const limited = list.map((entry) => readLimits(entry).kind);
  const gap = limited.includes('missing') ? ` Some logs were unavailable, ${unsure}` : limited.includes('partial') ? ` Some reads leave things out, ${unsure}` : '';
  return list.every((entry) => entry.state === 'fresh') ? `Every source searched was read recently. Anything after its last read isn't here yet.${gap}`
    : `Some sources are out of date, not collected or have no confirmed read, ${unsure}`;
}

function searchEmpty(hunt) {
  if (hunt.problem) {
    return [el('p', { role: 'status', text: searchTrouble(hunt) }),
      hunt.problem === 'filter' ? null : el('button', { id: 'hunt-again', class: 'button secondary', type: 'button', text: hunt.problem === 'expired' ? 'Start this search again' : 'Try again', onclick: () => { void (hunt.problem === 'expired' ? searchAgain() : rerender()); } })];
  }
  if (hunt.view === 'nocase' && !hunt.cases) return ['Refresh to try again.'];
  if (hunt.view === 'nocase' && hunt.found.length) return [hunt.next ? `Each of the ${hunt.found.length} records loaded so far has a case.` : 'Every matching record has a case.'];
  const what = hunt.view === 'cases' ? 'case' : 'record';
  const where = hunt.source ? ` from ${hunt.source}` : '';
  // Changing tabs keeps the search as it was, so a case can be missing here.
  const later = hunt.view === 'cases' ? el('p', { id: 'hunt-later', text: `Records added to a case after ${searchedAt(hunt)} aren't included here. Select Search to run it again.` }) : null;
  if (hasFilter(hunt)) return [`No stored ${what}${where} matches this search and its filters. Remove a filter to see more. ${emptyMeans(hunt)}`, later];
  return [`No stored ${what} matches. ${emptyMeans(hunt)}`, later];
}

// Runs the search on screen from the start, so newer records can come in.
async function searchAgain() {
  state.huntPages = null;
  savePlace({ pin: null, loaded: 0, listY: 0, y: 0 });
  setNotice(null);
  const before = state.hunt;
  if (before) before.resuming = false;
  const run = rerender();
  const token = state.renderToken;
  await run;
  // A later click or Refresh speaks for itself.
  if (token !== state.renderToken) return;
  if (state.hunt && state.hunt === before) {
    setNotice("The search didn't run again. You're still looking at the same list.", 'error');
    return;
  }
  // On a small screen the page scrolls, not the list.
  window.scrollTo(0, 0);
  const about = document.getElementById('hunt-about');
  if (about) about.focus({ preventScroll: true });
}

// Newer matches are offered. They never move the list being read.
function paintNewer(hunt, box = document.getElementById('hunt-newer')) {
  if (!box) return;
  const { count, exact } = hunt.view === 'cases' ? hunt.newerCases : hunt.newer;
  // With nothing new yet, a range that ended when the search ran says so.
  const ends = !count && hunt.by === 'occurred' && hunt.last;
  const text = hunt.problem ? '' : ends ? `This search stops at ${searchedAt(hunt)}.`
    : count ? `${exact ? count : `At least ${count}`} new ${hunt.view === 'cases' ? 'matching case' : 'matching record'}${count === 1 ? '' : 's'} since ${searchedAt(hunt)}.` : '';
  if (box.dataset.text === text) return;
  const had = box.contains(document.activeElement);
  box.dataset.text = text;
  box.replaceChildren(...(text ? [el('span', { text }), el('button', { id: 'hunt-newer-show', class: 'link', type: 'button', text: ends ? 'Search again' : 'Show new', onclick: () => { void searchAgain(); } })] : []));
  if (had && text) box.querySelector('button').focus({ preventScroll: true });
}

async function checkNewer() {
  const { hunt } = state;
  if (!hunt || hunt.problem || scopeKey(parseHash()) !== scopeKey(hunt)) return;
  if (hunt.checking) {
    // No answer since the last check. Say so, and ask again.
    if (performance.now() - hunt.checking.at < ARRIVALS_EVERY_MS / 2) return;
    hunt.checking.control.abort();
    hunt.sources = null;
    paintReads(hunt);
  }
  const run = { control: new AbortController(), at: performance.now() };
  hunt.checking = run;
  const result = await searchPage(hunt, { pin: hunt.pin }, { quiet: true, signal: run.control.signal }).catch(() => null);
  if (hunt.checking !== run) return;
  hunt.checking = null;
  if (hunt !== state.hunt) return;
  if (result && result.ok) Object.assign(hunt, { newer: result.data.totals.newer, newerCases: result.data.totals.newer_cases, sources: result.data.source_freshness || null });
  else hunt.sources = null;
  paintNewer(hunt);
  paintReads(hunt);
}

function paintReads(hunt) {
  if (!document.getElementById('hunt-list')) return;
  paintSources(hunt);
  // What an empty result can mean changes when a source is read.
  if (!(hunt.view === 'cases' ? hunt.foundCases : hunt.found).length) document.getElementById('hunt-list').replaceChildren(emptyNote(hunt));
}

function searchFoot(hunt) {
  if (hunt.problem || hunt.view === 'cases') return [];
  if (hunt.stopped === 'expired') {
    return [el('p', { role: 'status', text: "ARES can't load older records from this place any more. The records above and your filters are kept." }),
      el('button', { id: 'hunt-again', class: 'button secondary', type: 'button', text: 'Start this search again', onclick: () => { void searchAgain(); } })];
  }
  const left = hunt.total.exact ? Math.min(SEARCH_LIMIT, hunt.total.count - hunt.found.length) : SEARCH_LIMIT;
  if (hunt.next) {
    return [hunt.stopped ? el('p', { role: 'status', text: "Older records didn't load. The records above are kept." }) : null,
      el('button', { id: 'hunt-older', class: 'button secondary', type: 'button', 'aria-disabled': hunt.busy ? 'true' : undefined, text: hunt.busy ? 'Loading older records...' : hunt.stopped ? 'Try again' : `Load ${left} older`, onclick: () => { void loadOlder(); } })];
  }
  return hunt.found.length > SEARCH_LIMIT ? [el('p', { text: `That's every match ARES had received by ${searchedAt(hunt)}.` })] : [];
}

function paintFoot(hunt) {
  const foot = document.getElementById('hunt-foot');
  const parts = searchFoot(hunt).filter(Boolean);
  foot.replaceChildren(...parts);
  foot.hidden = !parts.length;
}

function rowsFor(hunt) {
  return hunt.view === 'nocase' ? hunt.withoutCase : hunt.found;
}

function withoutCases(records, cases) {
  return cases ? records.filter((record) => !casesForRecord(record, cases).own.length) : [];
}

function searchCounts(hunt) {
  const total = (value) => `${value.count}${value.exact ? '' : '+'}`;
  if (hunt.problem) return { records: '?', nocase: '?', cases: '?' };
  return {
    records: hunt.next ? total({ ...hunt.total, count: Math.max(hunt.total.count, hunt.found.length) }) : String(hunt.found.length),
    nocase: hunt.cases ? `${hunt.withoutCase.length}${hunt.next ? '+' : ''}` : '?',
    cases: total(hunt.caseTotal),
  };
}

// The loaded pages are kept in the history entry, so Back and reload return to them.
function keepPages(hunt) {
  if (hunt.problem || scopeKey(parseHash()) !== scopeKey(hunt)) return;
  state.huntPages = { key: scopeKey(hunt), pin: hunt.pin, found: hunt.found, next: hunt.next, links: hunt.links };
  // A page that failed to load again is still wanted next time.
  savePlace({ pin: hunt.pin, loaded: hunt.next ? Math.max(hunt.found.length, hunt.wanted) : hunt.found.length });
}

// Adds a page under the rows on screen, which stay where they are.
async function loadOlder() {
  const { hunt } = state;
  if (!hunt || !hunt.next || hunt.busy) return;
  const mine = () => document.activeElement && document.activeElement.id === 'hunt-older';
  const had = mine();
  hunt.busy = true;
  paintFoot(hunt);
  if (had) document.getElementById('hunt-older').focus({ preventScroll: true });
  let result = await searchPage(hunt, { cursor: hunt.next }).catch(() => null);
  let stopped = null;
  const older = result && result.ok ? [...result.data.observations] : [];
  const links = linksIn(result && result.ok ? result.data : null);
  // After a partly failed reload, carry on to where the list was before.
  while (result && result.ok && result.data.next_cursor && hunt === state.hunt && hunt.found.length + older.length < hunt.wanted) {
    const more = await searchPage(hunt, { cursor: result.data.next_cursor }).catch(() => null);
    if (!more || !more.ok) { stopped = searchProblem(more); break; }
    result = more;
    older.push(...more.data.observations);
    for (const [ref, entry] of linksIn(more.data)) links.set(ref, entry);
  }
  hunt.busy = false;
  // A redraw during the load has its own button and its own pages.
  if (hunt !== state.hunt) return;
  const onButton = mine();
  let first = null;
  if (result && result.ok) {
    Object.assign(hunt, { found: [...hunt.found, ...older], next: result.data.next_cursor, stopped, newer: result.data.totals.newer, newerCases: result.data.totals.newer_cases, sources: result.data.source_freshness || null });
    noteSources(older);
    for (const [ref, entry] of links) hunt.links.set(ref, entry);
    hunt.withoutCase = withoutCases(hunt.found, hunt.cases);
    const added = rowsFor(hunt).slice(hunt.rows.length).map((record) => recordRow(record, hunt.cases, record.ref === hunt.selected, hunt.links.get(record.ref)));
    const list = document.getElementById('hunt-list');
    if (!hunt.rows.length && added.length) { list.replaceChildren(); list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', 'Records'); }
    hunt.rows = rowsFor(hunt);
    if (!hunt.rows.length) list.replaceChildren(emptyNote(hunt));
    list.append(...added);
    [first = null] = added;
    const stops = [...list.querySelectorAll('.q-row[tabindex="0"]')];
    if (first && !stops.length) first.tabIndex = 0;
    if (stops.length > 1) for (const node of stops) node.tabIndex = node.classList.contains('selected') ? 0 : -1;
    document.getElementById('hunt-about').textContent = searchAbout(hunt);
    const counts = searchCounts(hunt);
    for (const [id] of HUNT_VIEWS) document.querySelector(`#hunt-${id} .q-count`).textContent = counts[id];
    markAway(hunt);
    paintNewer(hunt);
    paintSources(hunt);
    keepPages(hunt);
  } else hunt.stopped = result ? searchProblem(result) : 'failed';
  paintFoot(hunt);
  if (hunt.resuming && !hunt.stopped) {
    // Everything that was on screen before is back, so return to the same spot.
    hunt.resuming = false;
    const here = place() || {};
    document.getElementById('hunt-rows').scrollTop = here.listY || 0;
    window.scrollTo(0, here.y || 0);
    if (onButton && !restoreFocus(document.getElementById('view'), { key: here.focus, caret: null })) document.getElementById('hunt-about').focus({ preventScroll: true });
    return;
  }
  // Carry on reading at the first new record.
  if (onButton) (first || document.querySelector('#hunt-foot button') || document.getElementById('hunt-about')).focus({ preventScroll: true });
}

function noteSources(records) {
  for (const { org_id: org, source } of records.map((record) => record.subject || record.scope)) state.huntSources.add(`${org} / ${source}`);
}

function emptyNote(hunt) {
  return el('div', { class: 'empty' }, searchEmpty(hunt));
}

function renderSearch(hunt, typed) {
  const counts = searchCounts(hunt);
  const inCases = hunt.view === 'cases';
  const tabs = el('nav', { class: 'q-tabs', 'aria-label': 'Search results' }, HUNT_VIEWS.map(([id, label]) => el('a', {
    id: `hunt-${id}`, class: `q-tab${hunt.view === id ? ' active' : ''}`, href: searchHash({ ...hunt, view: id }),
    'aria-current': hunt.view === id ? 'true' : undefined,
    onclick: (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      if (parseHash().view === id && state.hunt.view === id) return;
      savePlace({ listY: 0 }, searchHash({ ...parseHash(), view: id, record: state.hunt.selected }));
      void rerender();
    },
  }, label, el('span', { class: 'q-count', text: counts[id] }))));
  const list = inCases ? hunt.foundCases.map(caseResult) : hunt.rows.map((record) => recordRow(record, hunt.cases, record.ref === hunt.selected, hunt.links.get(record.ref)));
  if (!inCases && list.length && !list.some((node) => node.tabIndex === 0)) list[0].tabIndex = 0;
  return el('div', { id: 'hunt', class: `queue${inCases ? ' list-only' : ''}` },
    el('section', { class: 'q-list h-list', 'aria-labelledby': 'hunt-title' },
      el('div', { class: 'q-tools' },
        el('h1', { id: 'hunt-title', tabindex: '-1', text: 'Hunt' }),
        el('form', {
          class: 'h-form', role: 'search',
          onsubmit: (event) => { event.preventDefault(); startSearch(event.currentTarget.elements.q.value.trim()); },
        },
        el('input', { id: 'search-q', type: 'search', name: 'q', maxlength: '256', placeholder: 'Invoice, record, organization', value: typed, 'aria-label': 'Search evidence and cases' }),
        el('button', { class: 'button', type: 'submit', text: 'Search' })),
        tabs),
      hunt.cases || hunt.problem || hunt.view !== 'records' ? null : el('p', { class: 'q-warn', role: 'status', text: "The case list couldn't be loaded. These records may have cases." }),
      el('button', {
        id: 'hunt-more', class: 'h-more', type: 'button', 'aria-expanded': String(state.huntMore), 'aria-controls': 'hunt-filters', text: `Filters${filterCount(hunt) ? ` (${filterCount(hunt)})` : ''}`,
        onclick: (event) => {
          state.huntMore = !state.huntMore;
          event.currentTarget.setAttribute('aria-expanded', String(state.huntMore));
          document.getElementById('hunt-filters').classList.toggle('open', state.huntMore);
        },
      }),
      el('div', { id: 'hunt-filters', class: `h-filters${state.huntMore ? ' open' : ''}` }, huntControls(hunt), filterChips(hunt)),
      inCases ? null : timeBars(hunt),
      el('p', { id: 'hunt-about', class: 'q-about', tabindex: '-1', text: searchAbout(hunt) }),
      el('p', { id: 'hunt-away', class: 'q-warn', hidden: 'hidden', text: "The record you're reading isn't in this list. It stays open until you pick another." }),
      el('div', { class: 'q-head', 'aria-hidden': 'true' }, (inCases ? ['Opened (UTC)', 'Case', 'Owner', 'Status'] : ['Happened (UTC)', 'Record', 'What', 'Case']).map((text) => el('span', { text }))),
      el('div', {
        id: 'hunt-rows', class: 'q-rows',
        onkeydown: (event) => {
          if (!inCases) listKeys(event, (node) => { void selectRecord(node.dataset.ref, { focus: 'row' }); }, (node) => { if (onePane()) openRecord(node.dataset.ref); else void selectRecord(node.dataset.ref, { focus: 'preview' }); });
        },
        onclick: (event) => {
          const node = event.target.closest('.q-row');
          if (node && node.dataset.ref) openRecord(node.dataset.ref);
        },
      },
      el('div', { id: 'hunt-list', role: list.length && !inCases ? 'listbox' : undefined, 'aria-label': list.length && !inCases ? 'Records' : undefined }, list.length ? list : emptyNote(hunt)),
      el('div', { id: 'hunt-foot', class: 'h-foot', hidden: searchFoot(hunt).length ? undefined : 'hidden' }, searchFoot(hunt))),
      el('div', { id: 'hunt-sources', class: 'h-sources', hidden: 'hidden' }),
      el('p', { id: 'hunt-newer', class: 'h-newer', role: 'status' }),
    ),
    el('section', {
      id: 'hunt-preview', class: 'q-preview', 'aria-label': 'Record preview',
      onkeydown: (event) => {
        if (event.key !== 'Escape' || state.overlay) return;
        event.preventDefault();
        closeRecord();
      },
    }, el('p', { class: 'empty', text: list.length ? 'Select a record to read it.' : 'Nothing to preview.' })),
  );
}

async function renderSearchView(token) {
  const route = parseHash();
  const read = (path) => api(path).catch(() => ({ ok: false }));
  const key = scopeKey(route);
  const here = place() || {};
  // The menu opens a new entry. It picks up the last list, unless this is a new search.
  const last = !here.pin && !here.step && here.pin !== null && state.huntPages && state.huntPages.key === key ? state.huntPages : null;
  const pin = here.pin || (last && last.pin) || null;
  const wanted = last ? last.found.length : here.loaded || 0;
  const [first, open, closed, views] = await Promise.all([
    searchPage(route, { pin }).catch(() => null), read('/api/v1/queue?view=open'), read('/api/v1/queue?view=resolved'), read('/api/v1/views')]);
  if (token !== state.renderToken) return null;
  const problem = first && first.ok ? null : searchProblem(first);
  // A list already on screen stays there when a read fails.
  if (problem === 'failed' && state.hunt && !state.hunt.problem) throw new Error('Search could not be completed.');
  const data = problem ? { observations: [], cases: [], next_cursor: null, buckets: null } : first.data;
  const none = { count: 0, exact: true };
  const totals = data.totals || { observations: none, cases: none, newer: none, newer_cases: none };
  let { observations: found, next_cursor: next } = data;
  // Each record keeps the entry from its own page. Opening a record reads its links again.
  let links = linksIn(data);
  let stopped = null;
  // The same pin gives the same pages, so pages already read are used again.
  const reuse = () => {
    const kept = state.huntPages;
    if (!problem && kept && kept.key === key && kept.pin === data.pinned_at && kept.found.length > found.length) { ({ found, next } = kept); links = new Map([...kept.links, ...links]); stopped = null; }
  };
  reuse();
  while (next && found.length < wanted) {
    const page = await searchPage(route, { cursor: next }).catch(() => null);
    if (token !== state.renderToken) return null;
    if (!page || !page.ok) { stopped = searchProblem(page); break; }
    found = [...found, ...page.data.observations];
    for (const [ref, entry] of linksIn(page.data)) links.set(ref, entry);
    next = page.data.next_cursor;
  }
  const cases = open.ok && closed.ok ? [...open.data.items, ...closed.data.items] : null;
  noteSources([...found, ...(cases || [])]);
  if (route.org && route.source) state.huntSources.add(`${route.org} / ${route.source}`);
  const saved = views.ok && Array.isArray(views.data.views) ? views.data.views.filter((view) => view.filters && view.filters.kind === 'hunt') : null;
  // The selection is read again here because it can change while loading.
  const picked = parseHash().record;
  const top = (route.view === 'nocase' ? withoutCases(found, cases) : found)[0];
  const selected = route.view === 'cases' ? picked : picked || (top && !onePane() ? top.ref : null);
  const detail = selected && route.view !== 'cases' ? await readRecord(selected, found.find((record) => record.ref === selected)) : null;
  if (token !== state.renderToken) return null;
  // Older records may have been added while this was loading.
  reuse();
  const { from, to } = data.window || {};
  const hunt = {
    ...scopeOf(route), view: route.view, problem, wanted, resuming: Boolean(stopped === 'failed' && found.length < wanted), badField: problem === 'filter' ? first.data.field : null, stopped, busy: false,
    pin: data.pinned_at, next, found, links, cases, withoutCase: withoutCases(found, cases), foundCases: data.cases,
    total: totals.observations, caseTotal: totals.cases, newer: totals.newer, newerCases: totals.newer_cases, sources: data.source_freshness || null,
    buckets: data.buckets, window: { from: from ? Date.parse(from) : -Infinity, to: to ? Date.parse(to) : Infinity },
    saved, selected, load: 0, details: new Map(),
  };
  hunt.rows = rowsFor(hunt);
  if (detail && detail.entity) hunt.details.set(selected, detail);
  // Text typed after the search began is not thrown away by the redraw.
  const box = document.getElementById('search-q');
  const typed = box && state.hunt && ![route.q, state.hunt.q].includes(box.value.trim()) ? box.value : route.q;
  // A refresh keeps your place in the record you are reading.
  const pane = document.getElementById('hunt-preview');
  const reading = pane && state.hunt && state.hunt.selected === selected
    ? { top: pane.scrollTop, stored: pane.querySelector('details') && pane.querySelector('details').open ? pane.querySelector('pre').scrollTop : null } : null;
  const node = renderSearch(hunt, typed);
  // These lines take up room, so they must be in place before the scroll is put back.
  paintNewer(hunt, node.querySelector('#hunt-newer'));
  paintSources(hunt, node.querySelector('#hunt-sources'));
  if (route.view !== 'cases') markAway(hunt, node.querySelector('#hunt-away'));
  return { node, failed: problem === 'failed', after: () => {
    const old = state.hunt;
    // A row picked during the load wins over the one this load began with.
    const now = parseHash().record;
    state.hunt = hunt;
    keepPages(hunt);
    const here = place();
    if (onePane() && selected && route.view !== 'cases' && here && (here.previewing || (!old && here.previewing === undefined && picked))) {
      node.classList.add('previewing');
      savePlace({ previewing: true });
    }
    if (route.view === 'cases') { state.lastSearch = searchHash(hunt); return; }
    if (now && now !== selected) { void selectRecord(now); return; }
    markAway(hunt);
    if (detail) paintRecord(detail);
    const fresh = document.getElementById('hunt-preview');
    if (reading && reading.stored !== null && fresh.querySelector('details')) {
      fresh.querySelector('details').open = true;
      fresh.querySelector('pre').scrollTop = reading.stored;
    }
    if (reading) fresh.scrollTop = reading.top;
    state.lastSearch = searchHash(hunt);
    savePlace({}, state.lastSearch);
  } };
}

// ---------- Shift handoffs ----------
// One draft holds the receiver, the case briefs, the notes and every next check, so
// none of it is lost by opening a case, going back, reloading or a failed save. The
// exact reviewed handoff and its request ID stay with the draft until the server
// answers, so asking again after a lost reply can't record it twice.
const CHECK_LIMIT = 20;
// The server's handoff snapshot holds this many open cases, oldest first.
const SNAPSHOT_CASES = 100;
const NOTES_LIMIT = 2000;
const QUESTION_LIMIT = 400;
const BRIEF_LIMIT = 1000;
// Decisions or records one brief can name.
const LINK_LIMIT = 20;
// Refusals the server only gives after looking for an earlier save of the same request.
const AFTER_LOOKUP = ['invalid_receiver', 'invalid_next_check', 'invalid_next_check_case', 'invalid_owner', 'invalid_brief', 'invalid_brief_case', 'invalid_brief_decision', 'invalid_brief_source'];
const handoffForm = { ctx: null, busy: false, said: null, prep: null, review: null, confirmed: false, opened: new Map(), acks: new Map() };
const handoffAt = (part) => `handoff-${part}`;

function parseHandoff(text) {
  const blank = { receiver: '', notes: '', checks: [], brief: [] };
  if (!text) return blank;
  try {
    const value = JSON.parse(text);
    if (value && Array.isArray(value.checks)) return { ...blank, ...value };
  } catch { /* Plain notes, kept before next checks could be added. */ }
  return { ...blank, notes: text };
}

const keptHandoff = () => parseHandoff((readDraft(HANDOFF_DRAFT) || {}).text);

function keepHandoff(model) {
  writeDraft(HANDOFF_DRAFT, model.receiver || model.notes || model.checks.length || model.brief.length || model.sent ? JSON.stringify(model) : '');
}

// Every record the server accepts as a source for this case. Null means the findings
// couldn't be read, so nobody can say a record is wrong.
function caseSources(item, found) {
  const findings = found && found.get(item.case_id);
  return findings ? [...new Set([...(item.evidence_refs || []), ...findings.flatMap((finding) => finding.evidence_refs || [])])] : null;
}

// Without lists, only what was typed is checked. Briefs, notes and checks go out exactly
// as typed. An empty effect and time are sent as null, never filled in.
function handoffInput(model, id, lists) {
  const problems = [];
  const need = (part, text, about = '') => { problems.push({ part, text, about }); };
  const { members, cases, obligations, found } = lists || {};
  const active = (who) => !members || members.some((member) => member.active && member.principal_id === who);
  const place = (caseId) => (cases ? cases.findIndex((item) => item.case_id === caseId) : 0);
  if (!model.receiver) need('receiver', 'Choose who receives this handoff.');
  else if (!active(model.receiver)) need('receiver', 'This person is no longer an active lab member. Choose someone else.');
  const brief = model.brief.map((entry, index) => {
    const part = (name) => `brief-${index}-${name}`;
    const spot = place(entry.case);
    if (spot < 0) need(part('case'), "This case is no longer open, so a handoff can't include its brief. Copy what you still need, then remove the brief.", entry.name);
    else if (spot >= SNAPSHOT_CASES) need(part('case'), `A handoff can only include the ${SNAPSHOT_CASES} oldest open cases, and this one is newer. Put it in the shift notes, then remove the brief.`, entry.name);
    if (!entry.question.trim()) need(part('question'), 'Write the question the next analyst has to answer.', entry.name);
    const effect = entry.effect.trim() ? entry.effect : null;
    const at = entry.at.trim() ? storedTime(entry.at) : null;
    if (!effect && entry.at.trim()) need(part('effect'), 'Say what was checked at that time, or clear the time.', entry.name);
    if (effect && !entry.at.trim()) need(part('at'), 'Add when this was checked, or clear the effect.', entry.name);
    else if (entry.at.trim() && !at) need(part('at'), 'Write this time like 2026-12-02 10:00.', entry.name);
    if (!entry.risk.trim()) need(part('risk'), "Say what is at risk, or that you don't know.", entry.name);
    if (!entry.unknowns.trim()) need(part('unknowns'), 'Say what is not known.', entry.name);
    if (!entry.recommend.trim()) need(part('recommend'), 'Say what you recommend next.', entry.name);
    const obligation = (obligations || []).find((other) => other.case_id === entry.case);
    const waiting = obligation ? waitingRequests(obligation).map((action) => action.action_id) : null;
    if (waiting && entry.decisions.some((ref) => !waiting.includes(ref))) need(part('decisions'), 'A decision you ticked is no longer waiting. Untick it.', entry.name);
    if (entry.decisions.length > LINK_LIMIT) need(part('decisions'), `Tick up to ${LINK_LIMIT} decisions.`, entry.name);
    const known = cases && spot >= 0 ? caseSources(cases[spot], found) : null;
    if (known && entry.refs.some((ref) => !known.includes(ref))) need(part('refs'), "A record you ticked isn't linked to this case. Untick it.", entry.name);
    if (entry.refs.length > LINK_LIMIT) need(part('refs'), `Tick up to ${LINK_LIMIT} records.`, entry.name);
    return { case_id: entry.case, question: entry.question, last_effect: effect, last_effect_at: at, risk: entry.risk, unknowns: entry.unknowns,
      decision_ids: [...entry.decisions], recommendation: entry.recommend, source_refs: [...entry.refs] };
  });
  if (!model.notes.trim()) need('notes', 'Write what the next analyst should know.');
  const used = new Map();
  const checks = model.checks.map((check, index) => {
    const part = (name) => `check-${index}-${name}`;
    const about = `Check ${index + 1}`;
    const due = check.due.trim() ? storedTime(check.due) : null;
    const spot = place(check.case);
    if (!check.case) need(part('case'), 'Choose a case, or remove this check.', about);
    else if (used.has(check.case)) need(part('case'), `Check ${used.get(check.case) + 1} is already about this case. Choose another case, or remove one of the two.`, about);
    else if (spot < 0) need(part('case'), 'This case is no longer open. Choose another case, or remove this check.', about);
    else if (spot >= SNAPSHOT_CASES) need(part('case'), `A handoff can only include the ${SNAPSHOT_CASES} oldest open cases, and this one is newer. Put it in the shift notes instead, and remove this check.`, about);
    if (check.case && !used.has(check.case)) used.set(check.case, index);
    if (!check.summary.trim()) need(part('summary'), 'Say what to check.', about);
    if (!check.owner) need(part('owner'), 'Choose who owns this check.', about);
    else if (!active(check.owner)) need(part('owner'), 'This person is no longer an active lab member. Choose someone else.', about);
    if (!check.due.trim()) need(part('due'), "Add when it's due.", about);
    else if (!due) need(part('due'), 'Write this time like 2026-12-02 10:00.', about);
    return { case_id: check.case, summary: check.summary, owner_principal_id: check.owner, due_at: due };
  });
  const input = { v: '1.0', request_id: id, receiver_principal_id: model.receiver, notes: model.notes,
    ...(checks.length ? { next_checks: checks } : {}), ...(brief.length ? { brief } : {}) };
  return { input, problems };
}

// The server may return stored fields in another order. Lists must keep theirs.
function sameHandoff(saved, sent) {
  const plain = (value) => JSON.stringify(value, (name, entry) => (entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]])) : entry));
  const parts = (from) => plain([from.receiver_principal_id, from.notes, from.next_checks || [], from.brief || []]);
  return parts(saved) === parts(sent);
}

// Whether the draft still says what was last sent.
const editedSince = (model) => Boolean(model.body) && !sameHandoff(handoffInput(model, 'check', null).input, model.body);

// Null means a list couldn't be loaded, which is not the same as empty.
async function handoffLists() {
  const read = async (path, key) => {
    try {
      const result = await api(path, { quiet: true });
      return result.ok && result.data && Array.isArray(result.data[key]) ? result.data[key] : null;
    } catch { return null; }
  };
  const [members, cases, obligations] = await Promise.all([read('/api/v1/members', 'members'), read('/api/v1/queue?view=open', 'items'), read('/api/v1/obligations', 'obligations')]);
  return { members, cases, obligations };
}

// ---------- Prepared briefs ----------
// Each brief is copied from what ARES already stores, with the time of each fact.
// It is ordinary text in an ordinary draft: nothing is sent until someone has
// read the exact handoff and confirmed it.
function recordedChecks(caseId) {
  const { recorded } = handoffForm.ctx;
  return recorded && recorded.has(caseId) ? recorded.get(caseId) : null;
}

// What people already wrote about these cases: findings, and every next check a
// sent handoff names. The checks stay obligations, because ARES never records
// that one was done.
async function readRecorded(ids) {
  const known = handoffForm.ctx.recorded || new Map();
  const found = handoffForm.ctx.found || new Map();
  const read = async (path, key) => {
    const result = await api(path, { quiet: true }).catch(() => ({ ok: false }));
    return result.ok && result.data && Array.isArray(result.data[key]) ? result.data[key] : null;
  };
  await Promise.all([...new Set(ids)].map(async (id) => {
    const path = `/api/v1/cases/${encodeURIComponent(id)}`;
    const [checks, findings] = await Promise.all([read(path, 'handoff_next_checks'), read(`${path}/findings`, 'findings')]);
    known.set(id, checks);
    found.set(id, findings);
  }));
  Object.assign(handoffForm.ctx, { recorded: known, found });
}

// Cut at a word, and marked where it was cut.
function clip(text, most) {
  const said = String(text || '').trim().replace(/\s+/g, ' ');
  if (said.length <= most) return said && !/[.!?]$/.test(said) ? `${said}.` : said;
  return `${said.slice(0, most).replace(/\s+\S*$/, '').replace(/[.,;:!?]+$/, '')}...`;
}

const currentFindings = (caseId) => {
  const { found } = handoffForm.ctx;
  const list = found && found.get(caseId);
  return list ? list.filter((finding) => !(finding.correction_ids || []).length).sort((a, b) => Date.parse(b.recorded_at) - Date.parse(a.recorded_at)) : null;
};

// How much of each excerpt one field may hold, from roomy to tight. Only excerpts
// shrink. What isn't known, the risk, owners and due times are in every size.
const EXCERPTS = [{ room: 400, show: 2 }, { room: 200, show: 2 }, { room: 100, show: 2 }, { room: 0, show: 2 }, { room: 0, show: 1 }];
const CUT_LINE = 'Some text was shortened. Full text is in the case timeline.';

// The roomiest version of one field that fits.
function fitField(build) {
  let text = '';
  for (const size of EXCERPTS) {
    let cut = false;
    const trim = (words, most) => {
      if (String(words || '').trim().replace(/\s+/g, ' ').length > most) cut = true;
      return clip(words, most);
    };
    const lines = build(size, trim, () => { cut = true; }).filter(Boolean);
    text = [...lines, ...(cut ? [CUT_LINE] : [])].join('\n');
    if (text.length <= BRIEF_LIMIT) return text;
  }
  return `${text.slice(0, BRIEF_LIMIT - CUT_LINE.length - 5).replace(/\s+\S*$/, '')}...\n${CUT_LINE}`;
}

// The finding that sets the case's severity comes first, then the newest.
function leadFindings(item) {
  const list = currentFindings(item.case_id) || [];
  const lead = list.filter((finding) => finding.finding_id === item.finding_id);
  return [...lead, ...list.filter((finding) => !lead.includes(finding))];
}

// The analyst's own conclusion goes over in their words, so nobody writes it twice.
function findingLines(item, { room, show }, trim, cut) {
  const list = leadFindings(item);
  const lines = list.slice(0, show).map((finding) => {
    const parts = [`${capitalize(plainText(finding.severity))} finding: ${trim(finding.subject, 120)}`];
    if (room) parts.push(trim(finding.observed_behavior, room), `Why it matters: ${trim(finding.why, room)}`);
    else cut();
    return `${parts.join(' ')} Written by ${finding.authored_by_label || 'a lab member'}, ${formatTime(finding.recorded_at)}.`;
  });
  const rest = list.length - show;
  return rest > 0 ? [...lines, `${rest} more ${rest === 1 ? 'finding is' : 'findings are'} in the case timeline.`] : lines;
}

function doubtLines(item, { room, show }, trim, cut) {
  return leadFindings(item).slice(0, show).flatMap((finding) => {
    const against = finding.contrary_evidence || [];
    if (against.length && !room) cut();
    return [finding.uncertainty ? `Not sure: ${trim(finding.uncertainty, Math.max(room, 120))}` : null,
      against.length ? (room ? `Evidence against it: ${trim(against.join(' '), room)}` : 'Evidence against it is in the case timeline.') : null];
  });
}

const recordedOwner = (entry) => entry.next_check_owner_label || 'Lab member';

function recordedLines(item, { room }, trim) {
  const list = recordedChecks(item.case_id) || [];
  const rest = list.length - 3;
  return [...list.slice(0, 3).map((entry) => `Already handed over: ${trim(entry.next_check.summary, Math.max(room, 80))} Owner ${recordedOwner(entry)}, due ${formatTime(entry.next_check.due_at)}. ARES doesn't record if it was done.`),
    rest > 0 ? `${rest} older ${rest === 1 ? 'check is' : 'checks are'} in the case timeline.` : null];
}

// The page's own words speak to whoever is reading them. The receiver is someone
// else, and may even have made the request.
const toAnyone = (text) => text.replace(/waiting for (?:your decision|another lab member)/g, 'waiting for a decision');

// When ARES checks the hold again. A sent brief never changes, so neither line may
// become untrue once its time passes. ARES also checks a hold it couldn't confirm
// again, unless that hold is waiting for a person.
function recheckLine({ kind, action }) {
  const planned = ['held', 'overdue'].includes(kind) || (['unknown', 'unchecked'].includes(kind) && action && action.status === 'executed') || (kind === 'lapsed' && editedOpen(action));
  const due = planned && action.recheck ? action.recheck.next_at : null;
  if (!due) return 'No ARES check is scheduled.';
  return Date.parse(due) < serverNow() ? `ARES check overdue. It was due ${formatTime(due)}.` : `ARES check scheduled for ${formatTime(due)}.`;
}

// One case's brief from stored facts, or null when its state couldn't be loaded.
function preparedBrief(item, all) {
  const obligation = all.find((entry) => entry.case_id === item.case_id);
  if (!obligation) return null;
  // An open case the answer left out may hold or have checked the same invoice.
  const brief = briefOf(item, obligation, withUnread(all, handoffForm.ctx.cases));
  const { latest, protection } = brief;
  const simulated = isSimulated(obligation);
  const findings = currentFindings(item.case_id);
  const said = brief.checked.find((line) => line.startsWith('Zoltra, '));
  const silent = brief.checked.find((line) => line.startsWith('Zoltra: '));
  const checked = brief.checked.filter((line) => line !== said && line !== silent);
  const cited = (findings || []).flatMap((finding) => finding.evidence_refs || []);
  return {
    question: clip(toAnyone(brief.question), QUESTION_LIMIT - 3),
    effect: latest ? fitField(() => [`${readWords(latest.read)}. ${latest.by}, ${formatTime(latest.at)}${latest.caseId === item.case_id ? '' : `, on case ${latest.caseId.slice(0, 8)}`}.`, ...checked]) : '',
    at: latest ? boxTime(new Date(latest.at).toISOString()) : '',
    risk: fitField((size, trim, cut) => [
      simulated ? 'Simulated case from a test record, not real work.' : null,
      brief.recorded ? `Recorded: ${trim(brief.recorded, Math.max(size.room, 160))}` : null,
      `${brief.stake} ${brief.wait}`,
      ...(latest ? [] : checked),
      ...findingLines(item, size, trim, cut),
      said ? `${trim(said, Math.max(size.room, 80))}${brief.amounts ? ` ${brief.amounts.textContent}` : ''}` : null]),
    unknowns: fitField((size, trim, cut) => [
      simulated === null ? "ARES couldn't tell if this case is simulated." : null,
      ...brief.unknown,
      findings ? (findings.length ? null : 'No person has recorded a finding.') : "Findings by people couldn't be read in full. Look in the case timeline.",
      ...(findings ? [] : (brief.doubts || []).map((text) => trim(text, Math.max(size.room, 120)))),
      recordedChecks(item.case_id) ? null : "Checks already handed over couldn't be read. Look under Recorded handoffs.",
      silent || null,
      ...doubtLines(item, size, trim, cut)]),
    decisions: waitingRequests(obligation).map((action) => action.action_id).slice(0, LINK_LIMIT),
    recommend: fitField((size, trim) => [toAnyone(brief.recommend), recheckLine(protection), ...recordedLines(item, size, trim)]),
    refs: [...new Set([obligation.observation && obligation.observation.ref, ...cited, ...(item.evidence_refs || [])].filter(Boolean))].slice(0, LINK_LIMIT),
    check: toAnyone(brief.recommend).slice(0, 400),
  };
}

const handoffTouched = (model) => !model.prepared || Boolean(model.receiver) || model.notes !== model.prepared.notes
  || JSON.stringify(model.checks) !== model.prepared.checks || JSON.stringify(model.brief) !== (model.prepared.brief || '[]');

const markPrepared = (model) => { model.prepared = { notes: model.notes, checks: JSON.stringify(model.checks), brief: JSON.stringify(model.brief) }; };

// The parts of a brief, and what each is called. An effect and its time move together.
const BRIEF_PARTS = [[['question'], 'question'], [['effect', 'at'], 'last checked effect'], [['risk'], 'risk'], [['unknowns'], 'what is not known'],
  [['decisions'], 'decisions'], [['recommend'], 'recommendation'], [['refs'], 'sources']];

// Which parts a person changed, and which facts moved since they were copied.
function briefChanges(entry, now) {
  const differ = (names, a, b) => names.some((name) => JSON.stringify(a[name]) !== JSON.stringify(b[name]));
  return BRIEF_PARTS.map(([names, label]) => ({ names, label, edited: differ(names, entry, entry.base), moved: Boolean(now) && differ(names, entry.base, now) }));
}

// New facts replace only the parts nobody changed. Returns the parts that stay.
function renewBrief(entry, now) {
  const kept = [];
  for (const { names, label, edited, moved } of briefChanges(entry, now)) {
    if (edited && moved) kept.push(label);
    if (!edited) for (const name of names) entry[name] = now[name];
  }
  entry.base = now;
  return kept;
}

// Adds one case's brief and a check, or changes nothing and returns why. If a sent
// handoff already names a check for this case, that exact check is carried over with
// its owner and due time. If not, ARES knows neither, and the person fills them in.
function addFacts(model, item) {
  if (model.brief.some((entry) => entry.case === item.case_id)) return '';
  const now = preparedBrief(item, handoffForm.ctx.obligations);
  if (!now) return `The holds and checks on ${caseTag(item)} couldn't be loaded, so its brief wasn't added. Refresh to try again.`;
  if (model.brief.length >= SNAPSHOT_CASES) return `${caseTag(item)} wasn't added. A handoff holds up to ${SNAPSHOT_CASES} briefs.`;
  const { check, ...facts } = now;
  model.brief.push({ case: item.case_id, name: caseTag(item), ...facts, base: facts });
  if (model.checks.some((other) => other.case === item.case_id)) return '';
  if (model.checks.length >= CHECK_LIMIT) {
    handoffForm.prep = `${caseTag(item)} was added without a next check, because a handoff holds up to ${CHECK_LIMIT}. Say in the brief who follows it up.`;
    return '';
  }
  const [prior] = recordedChecks(item.case_id) || [];
  model.checks.push(prior ? { case: item.case_id, name: caseTag(item), summary: prior.next_check.summary, owner: prior.next_check.owner_principal_id, due: boxTime(storedTime(prior.next_check.due_at) || ''), from: prior.created_at }
    : { case: item.case_id, name: caseTag(item), summary: check, owner: '', due: '' });
  return '';
}

// Prepares an empty handoff from the case the page was opened from. A prepared
// handoff nobody has changed is prepared again, so it never shows old facts. Every
// case in it comes along, or the handoff stays as it was and the page says why.
function prepareHandoff(caseId) {
  const { cases, obligations, found } = handoffForm.ctx;
  const kept = keptHandoff();
  const empty = !kept.receiver && !kept.notes && !kept.checks.length && !kept.brief.length && !kept.sent;
  if (!cases || !obligations || (!empty && (kept.sent || handoffTouched(kept)))) return;
  const ids = empty ? [caseId] : kept.brief.map((entry) => entry.case);
  if (!ids.length) return;
  const items = ids.map((id) => cases.find((entry) => entry.case_id === id));
  const stay = (why) => { handoffForm.prep = empty ? why : `${why} This handoff is as it was.`; };
  if (items.includes(undefined)) { if (!empty) stay('A case in this handoff is no longer open.'); return; }
  if (!empty && ids.some((id) => !recordedChecks(id) || !(found && found.get(id)))) { stay("Some findings or checks couldn't be read again."); return; }
  const model = parseHandoff('');
  for (const item of items) {
    const why = addFacts(model, item);
    if (why) { stay(why); return; }
  }
  markPrepared(model);
  keepHandoff(model);
}

// Case and record references open what they name. Only a case this handoff carries
// can be linked, so a short number never opens the wrong one. The words never change.
function linkedText(text, cases, spot) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(/\b(case|record) ([0-9a-zA-Z:_.-]{7,}[0-9a-zA-Z])/g)) {
    const [whole, kind, ref] = match;
    const found = kind === 'case' ? cases.filter((item) => item.case_id.startsWith(ref)) : null;
    if (found ? found.length !== 1 : !/\d/.test(ref)) continue;
    parts.push(text.slice(last, match.index), el('a', { id: `${spot}-link-${match.index}`, class: 'state-link', href: found ? caseHash(found[0].case_id) : searchHash({ record: ref }), text: whole }));
    last = match.index + whole.length;
  }
  return [...parts, text.slice(last)];
}

const briefTime = (at) => `${whenAgo(at)}.`;

// One card per case, with the saved words and nothing worked out from them.
function caseBriefs(handoff, nameOf, spot) {
  const cases = handoff.open_cases || [];
  const checks = handoff.next_checks || [];
  return el('div', { class: 'handoff-cases' }, handoff.brief.map((entry, index) => {
    const item = cases.find((other) => other.case_id === entry.case_id);
    const at = `${spot}-brief-${index}`;
    const exact = (name, text) => el('div', { class: 'exact', dataset: { field: name } }, linkedText(text, cases, `${at}-${name}`));
    const check = checks.findIndex((other) => other.case_id === entry.case_id);
    return el('section', { class: 'handoff-case', 'aria-label': `Brief ${index + 1} of ${handoff.brief.length}`, dataset: { case: entry.case_id } },
      el('p', { class: 'decide-top' }, handoff.brief.length > 1 ? el('span', { text: `Case ${index + 1} of ${handoff.brief.length}` }) : null,
        el('a', { id: `${at}-case`, class: 'state-link', href: caseHash(entry.case_id), text: item ? `${item.native_invoice_id}, ${item.org_id}, case ${entry.case_id.slice(0, 8)}` : `Case ${entry.case_id.slice(0, 8)}` }),
        el('span', { text: item ? `Case owner: ${nameOf(item.owner)}` : 'Case owner not recorded' })),
      el('div', { class: 'handoff-question' }, exact('question', entry.question)),
      statement([
        ['Last checked', entry.last_effect === null ? 'No effect recorded.' : [exact('last_effect', entry.last_effect), el('p', { class: 'row-sub' }, 'Checked ', el('time', { datetime: entry.last_effect_at, title: entry.last_effect_at, text: briefTime(entry.last_effect_at) }))]],
        ['At risk', exact('risk', entry.risk)],
        ['Not known', exact('unknowns', entry.unknowns)],
        ['Decisions waiting', entry.decision_ids.length ? entry.decision_ids.map((id, order) => {
          const waiting = (handoff.waiting_decisions || []).find((other) => other.action_id === id);
          return el('p', {}, el('a', { id: `${at}-decision-${order}`, class: 'state-link', dataset: { decision: id }, href: caseHash(entry.case_id, { tab: 'timeline', at: `event-asked-${id}` }),
            text: waiting ? `${actionLabel({ request: { capability: waiting.capability } })}, requested ${formatTime(waiting.requested_at)}` : `Decision ${id}` }));
        }) : 'None named.'],
        ['Recommended', exact('recommendation', entry.recommendation)],
        ['Next check', check < 0 ? 'None handed over for this case.' : `${checks.length === 1 ? 'Next check' : `Next check ${check + 1}`} below. Owner ${nameOf(checks[check].owner_principal_id)}, due ${formatTime(checks[check].due_at)}.`],
        ['Sources', citeLine(entry.source_refs, at, entry.source_refs)]]));
  }));
}

// What the receiver gets. The review and the saved handoff use the same view. A long
// list of older handoffs keeps its briefs closed until someone opens one.
function handoffBrief(handoff, nameOf, spot, open = null) {
  const decisions = handoff.waiting_decisions || [];
  const pauses = handoff.pauses || {};
  const briefs = handoff.brief || [];
  const about = briefs.length === 1 ? '1 case brief' : `${briefs.length} case briefs`;
  let node = null;
  if (!briefs.length) node = el('p', { class: 'row-sub', text: 'No case briefs were recorded.' });
  else if (open === null) node = caseBriefs(handoff, nameOf, spot);
  else {
    const fill = () => { if (node.open && node.children.length === 1) node.append(caseBriefs(handoff, nameOf, spot)); };
    node = el('details', { class: 'handoff-briefs', open: open ? 'open' : undefined, ontoggle: () => { handoffForm.opened.set(handoff.handoff_id, node.open); fill(); } }, el('summary', { id: `${spot}-briefs`, text: about }));
    fill();
  }
  return el('div', { class: 'handoff-brief' },
    el('p', { class: 'handoff-part', text: 'Shift notes' }),
    el('div', { class: 'handoff-notes' }, linkedText(handoff.notes, handoff.open_cases || [], spot)),
    el('p', { class: 'handoff-part', text: 'Case briefs' }), node,
    el('p', { class: 'handoff-part', text: 'Next checks' }), savedChecks(handoff, nameOf),
    decisions.length ? el('div', { class: 'handoff-waiting' }, el('p', { class: 'handoff-part', text: 'Decisions waiting when this was sent' }),
      el('ul', {}, decisions.map((item) => {
        const found = (handoff.open_cases || []).find((other) => other.case_id === item.case_id);
        const about = found ? `${found.native_invoice_id}, case ${item.case_id.slice(0, 8)}` : `case ${item.case_id.slice(0, 8)}`;
        return el('li', {}, el('a', { id: `${spot}-waiting-${item.action_id}`, class: 'state-link', dataset: { decision: item.action_id }, href: caseHash(item.case_id, { tab: 'timeline', at: `event-asked-${item.action_id}` }),
          text: `${actionLabel({ request: { capability: item.capability } })} on ${about}, requested ${formatTime(item.requested_at)}` }));
      }))) : null,
    pauses.global || (pauses.cases || []).length ? el('p', { class: 'row-line', text: `Pauses when this was sent: ${pauses.global ? 'all automated work' : 'no lab-wide pause'}. Paused cases: ${(pauses.cases || []).map((item) => item.case_id.slice(0, 8)).join(', ') || 'none'}.` }) : null);
}

function handoffMissing(model) {
  return handoffInput(model, 'check', handoffForm.ctx).problems;
}

function handoffReview(model, said) {
  const { cases, members, obligations } = handoffForm.ctx;
  const { busy } = handoffForm;
  const nameOf = (id) => ((members || []).find((member) => member.principal_id === id) || {}).display_name || 'Lab member';
  // After a lost reply this is what went out, not what the draft says now.
  const input = model.lost && model.body ? model.body : handoffInput(model, 'check', null).input;
  const attached = Math.min((cases || []).length, SNAPSHOT_CASES);
  const owners = [...new Set((input.next_checks || []).map((check) => check.owner_principal_id))].filter((id) => id !== input.receiver_principal_id);
  const loose = (input.brief || []).filter((entry) => !(input.next_checks || []).some((check) => check.case_id === entry.case_id));
  const waiting = (obligations || []).flatMap((entry) => waitingRequests(entry).map((action) => ({ action_id: action.action_id, case_id: entry.case_id, capability: (action.request || {}).capability, requested_at: (action.requested || {}).at || action.created_at, by: (action.requested || {}).by })));
  const preview = { notes: input.notes, next_checks: input.next_checks, brief: input.brief, open_cases: (cases || []).map((item) => ({ ...item, native_invoice_id: item.scope.native_invoice_id, org_id: item.scope.org_id })) };
  const view = handoffBrief(preview, nameOf, 'review');
  // Only the names of the decisions each brief cites. The full list is attached at send.
  for (const link of view.querySelectorAll('[data-decision]')) {
    const action = waiting.find((entry) => entry.action_id === link.dataset.decision);
    if (action) link.textContent = `${actionLabel({ request: { capability: action.capability } })}, requested ${formatTime(action.requested_at)}`;
  }
  const cited = (input.brief || []).flatMap((entry) => entry.decision_ids);
  const own = waiting.filter((entry) => cited.includes(entry.action_id) && entry.by === input.receiver_principal_id && entry.capability !== 'bill.batch_hold');
  const what = [input.brief ? 'briefs' : null, 'notes', input.next_checks ? 'owners and due times' : null].filter(Boolean);
  const node = el('form', { class: 'form handoff-review', novalidate: 'novalidate', onsubmit: (event) => { event.preventDefault(); void sendHandoff(); } },
    el('h3', { id: 'handoff-review-title', tabindex: '-1', text: `This is what ${nameOf(input.receiver_principal_id)} will get` }),
    view,
    el('p', { class: 'hint', text: `ARES also attaches ${cases ? `${attached} open ${attached === 1 ? 'case' : 'cases'}${cases.length > SNAPSHOT_CASES ? `, the oldest of ${cases.length},` : ''}` : 'the open cases'} and any decision still waiting when you send it.` }),
    loose.length ? el('p', { id: handoffAt('loose'), class: 'row-line warn-text', text: `No next check goes with ${loose.map((entry) => `case ${entry.case_id.slice(0, 8)}`).join(', ')}. No one is assigned to look at ${loose.length === 1 ? 'it' : 'them'} again.` }) : null,
    own.length ? el('p', { id: handoffAt('own'), class: 'row-line warn-text', text: `${nameOf(input.receiver_principal_id)} requested ${own.map((entry) => `the ${actionLabel({ request: { capability: entry.capability } }).toLowerCase()} on case ${entry.case_id.slice(0, 8)}`).join(' and ')}, so someone else has to approve ${own.length === 1 ? 'it' : 'them'}.` }) : null,
    owners.length ? el('p', { class: 'row-line', text: `${owners.map(nameOf).join(' and ')} ${owners.length === 1 ? 'owns' : 'own'} a check and ${owners.length === 1 ? "isn't" : "aren't"} the receiver. ARES doesn't notify ${owners.length === 1 ? 'them' : 'any of them'}, so tell them yourself.` }) : null,
    el('label', { class: 'check' },
      el('input', { id: 'handoff-confirm', type: 'checkbox', checked: handoffForm.confirmed ? 'checked' : undefined, onchange: (event) => { handoffForm.confirmed = event.target.checked; } }),
      el('span', { text: `The ${what.length > 2 ? `${what[0]}, ${what[1]}, ${what[2]}` : what.join(what[1] === 'owners and due times' ? ', ' : ' and ')} are right${input.next_checks ? '' : ', and there is no next check to hand over'}.` })),
    handoffSaid(said),
    el('div', { class: 'actions' },
      el('button', { id: 'handoff-save', class: 'button', type: 'submit', text: busy ? 'Sending...' : model.lost ? 'Send handoff again' : 'Send handoff' }),
      el('button', { id: 'handoff-edit', class: 'button secondary', type: 'button', text: 'Back to editing', onclick: () => { handoffForm.review = null; handoffForm.confirmed = false; handoffForm.said = null; drawHandoffForm('notes'); } }),
      el('span', { class: 'hint', text: "Once sent, it can't be edited." })));
  if (busy) for (const field of node.querySelectorAll('input, button')) field.disabled = true;
  return node;
}

function openHandoffReview() {
  const model = keptHandoff();
  const problems = handoffMissing(model);
  if (problems.length) {
    handoffForm.said = { kind: 'error', text: 'Fill these in first:', problems };
    drawHandoffForm('said');
    return;
  }
  handoffForm.said = null;
  handoffForm.confirmed = false;
  handoffForm.review = JSON.stringify(model);
  drawHandoffForm('review-title');
}

// A typed due time read back, so a time meant for another time zone stands out.
function dueWords(text) {
  const time = storedTime(text);
  if (!time) return '';
  const date = new Date(time);
  const local = date.getTimezoneOffset() ? `, which is ${date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} on this computer's clock` : '';
  return `${formatTime(time)}${local}.${date.getTime() < serverNow() ? ' That time has already passed.' : ''}`;
}

// Draws the form again from what is kept, without loading the page again.
function drawHandoffForm(focus) {
  const spot = document.getElementById('handoff-form');
  if (!spot || !state.me) return;
  const view = document.getElementById('view');
  const typing = typingPlace(view);
  const reselect = keepSelections(spot);
  spot.replaceChildren(handoffFormNode());
  reselect();
  if (!focus || !showField(focus, 'nearest')) restoreFocus(view, typing);
}

// A field can sit in a brief that is closed.
function showField(part, block) {
  const node = document.getElementById(handoffAt(part));
  if (!node) return false;
  const box = node.closest('details.handoff-edit');
  if (box) box.open = true;
  node.focus({ preventScroll: true });
  node.scrollIntoView({ block });
  return true;
}

function handoffSaid(said) {
  return el('div', { id: handoffAt('said'), class: `finding-said ${said ? said.kind : ''}`, role: 'alert', tabindex: '-1' }, said ? [el('p', { text: said.text }),
    said.problems && said.problems.length ? el('ul', {}, said.problems.map((problem) => el('li', { 'data-fix': problem.part }, el('button', {
      class: 'link', type: 'button', text: `${problem.about ? `${problem.about}: ` : ''}${problem.text}`,
      onclick: () => { showField(problem.part, 'center'); },
    })))) : null] : null);
}

function handoffFormNode() {
  const { members, cases } = handoffForm.ctx;
  const { busy } = handoffForm;
  const model = keptHandoff();
  const said = handoffForm.said || (model.lost && !busy
    ? { kind: 'warn', text: `We don't know if this handoff was sent. Select Send handoff again to find out. It won't be sent twice.${editedSince(model) ? " That sends the version you reviewed. What you changed since stays here." : ''}` } : null);
  if (handoffForm.review && handoffForm.review !== JSON.stringify(model) && !model.lost) handoffForm.review = null;
  if (handoffForm.review) return handoffReview(model, said);
  const wrong = (part) => ((said && said.problems) || []).filter((problem) => problem.part === part);
  const wrongText = (part) => wrong(part).map((problem) => el('p', { id: handoffAt(`${part}-wrong`), class: 'field-wrong', text: problem.text }));
  const marks = (part, ...about) => ({
    id: handoffAt(part), 'aria-required': 'true', 'aria-invalid': wrong(part).length ? 'true' : undefined,
    'aria-describedby': [...about, wrong(part).length ? `${part}-wrong` : null].filter(Boolean).map(handoffAt).join(' ') || undefined,
  });
  // A change can fix a problem here or in another check. Fixed ones go away.
  // New ones are only shown on Review handoff.
  const need = el('div', { id: handoffAt('need'), class: 'handoff-need' });
  const drawNeed = () => {
    const left = handoffMissing(model).map((problem) => ({ ...problem, check: /^check-(\d+)-(owner|due|summary|case)$/.exec(problem.part), brief: /^brief-(\d+)-(\w+)$/.exec(problem.part) }));
    const fields = { case: 'an open case', question: 'the question', effect: 'what was checked', at: 'when it was checked', risk: 'the risk', unknowns: 'what is not known', decisions: 'a decision to untick', recommend: 'your recommendation', refs: 'a record to untick' };
    const names = { owner: 'who owns it', due: "when it's due", summary: 'what to check', case: 'which case it is about' };
    const lines = [left.some((entry) => entry.part === 'receiver') ? 'Who receives this' : '', ...model.brief.map((entry, index) => {
      const parts = left.filter((problem) => problem.brief && Number(problem.brief[1]) === index).map((problem) => fields[problem.brief[2]]);
      return parts.length ? `${entry.name}: ${parts.join(' and ')}` : '';
    }), left.some((entry) => entry.part === 'notes') ? 'Shift notes' : '',
      ...model.checks.map((check, index) => {
        const parts = left.filter((entry) => entry.check && Number(entry.check[1]) === index).map((entry) => names[entry.check[2]]);
        return parts.length ? `Check ${index + 1}: ${parts.join(' and ')}` : '';
      })].filter(Boolean);
    need.replaceChildren(...(lines.length ? [el('p', { class: 'row-title', text: 'Still needed from you' }), el('ul', {}, lines.map((text) => el('li', { text })))] : []));
  };
  const changed = (part) => {
    keepHandoff(model);
    drawNeed();
    count.textContent = `${model.notes.length} of ${NOTES_LIMIT} characters`;
    if (!said || !said.problems) return;
    const left = handoffInput(model, 'check', handoffForm.ctx).problems;
    const gone = said.problems.filter((problem) => problem.part === part || !left.some((entry) => entry.part === problem.part && entry.text === problem.text));
    said.problems = said.problems.filter((problem) => !gone.includes(problem));
    for (const problem of gone) {
      const field = document.getElementById(handoffAt(problem.part));
      if (field) field.removeAttribute('aria-invalid');
      document.querySelectorAll(`#${handoffAt(`${problem.part}-wrong`)}, [data-fix="${problem.part}"]`).forEach((node) => node.remove());
    }
    if (said.problems.length) return;
    handoffForm.said = null;
    const line = document.getElementById(handoffAt('said'));
    if (line) { line.replaceChildren(); line.className = 'finding-said'; }
  };
  const person = (part, holder, name, label, none, choices, ...about) => {
    const known = choices.some((member) => member.principal_id === holder[name]);
    const old = !known && holder[name] ? (members || []).find((member) => member.principal_id === holder[name]) : null;
    const node = el('select', { ...marks(part, ...about), onchange: (event) => { holder[name] = event.target.value; changed(part); } },
      el('option', { value: '', text: none }),
      choices.map((member) => el('option', { value: member.principal_id, text: `${member.display_name} (${member.principal_id === state.me.principal_id ? 'you' : roleLabel(member.role)})` })),
      holder[name] && !known ? el('option', { value: holder[name], text: `${old ? old.display_name : 'The person you chose'}${members ? ' (not an active member)' : ''}` }) : null);
    node.value = holder[name];
    return [el('label', { for: handoffAt(part), text: label }), node, wrongText(part)];
  };
  const active = (members || []).filter((member) => member.active);
  const add = (item) => {
    model.checks.push({ case: item ? item.case_id : '', name: item ? caseTag(item) : '', summary: '', owner: '', due: '' });
    keepHandoff(model);
    drawHandoffForm(`check-${model.checks.length - 1}-${item ? 'summary' : 'case'}`);
  };

  const checkFields = (check, index) => {
    const part = (name) => `check-${index}-${name}`;
    const known = (cases || []).some((item) => item.case_id === check.case);
    const pick = el('select', {
      ...marks(part('case')),
      onchange: (event) => {
        const item = (cases || []).find((entry) => entry.case_id === event.target.value);
        if (item || !event.target.value) { check.case = item ? item.case_id : ''; check.name = item ? caseTag(item) : ''; }
        changed(part('case'));
        drawHandoffForm(part('case'));
      },
    },
    el('option', { value: '', text: cases && !cases.length ? 'No open cases' : 'Choose an open case' }),
    (cases || []).map((item) => el('option', { value: item.case_id, text: `${item.scope.native_invoice_id} · ${item.case_id.slice(0, 8)} · opened ${shortTime(item.opened_at)}` })),
    check.case && !known ? el('option', { value: check.case, text: `${check.name}${cases ? ' (no longer open)' : ''}` }) : null);
    pick.value = check.case;
    const echo = el('p', { id: handoffAt(part('due-read')), class: 'hint', text: dueWords(check.due) });
    return el('div', { class: 'finding-entry', role: 'group', 'aria-label': `Check ${index + 1}` },
      el('p', { class: 'row-title', text: `Check ${index + 1}` }),
      check.from ? el('p', { class: 'hint', text: `Carried over from the handoff sent ${formatTime(check.from)}. ARES doesn't record if it was done. Keep it, change it or remove it.` }) : null,
      el('label', { for: handoffAt(part('case')), text: 'Case' }), pick, wrongText(part('case')),
      check.case ? el('p', {}, el('a', { id: handoffAt(part('open')), class: 'state-link', href: caseHash(check.case), text: 'Open this case', 'aria-label': `Open the case for check ${index + 1}` }), el('span', { class: 'hint', text: ' Your handoff stays here.' })) : null,
      el('label', { for: handoffAt(part('summary')), text: 'What to check' }),
      el('textarea', { ...marks(part('summary')), maxlength: '400', value: check.summary, oninput: (event) => { check.summary = event.target.value; changed(part('summary')); } }),
      wrongText(part('summary')),
      person(part('owner'), check, 'owner', 'Who owns this check', 'Choose an owner', active),
      el('label', { for: handoffAt(part('due')), text: 'Due (UTC)' }),
      el('input', {
        ...marks(part('due'), part('due-hint'), part('due-read')), maxlength: '40', autocomplete: 'off', value: check.due,
        oninput: (event) => { check.due = event.target.value; echo.textContent = dueWords(check.due); changed(part('due')); },
      }),
      el('p', { id: handoffAt(part('due-hint')), class: 'hint', text: 'In UTC, like 2026-12-02 10:00.' }), echo, wrongText(part('due')),
      el('button', {
        id: handoffAt(part('remove')), class: 'link', type: 'button', text: 'Remove this check', 'aria-label': `Remove check ${index + 1}`,
        // The numbers of later checks move, so earlier messages no longer fit.
        onclick: () => { model.checks.splice(index, 1); keepHandoff(model); handoffForm.said = null; drawHandoffForm('add'); },
      }));
  };

  const include = async (entry, button) => {
    button.disabled = true;
    await readRecorded([entry.case_id]);
    // The form was drawn again while this loaded, so it isn't this one's to change.
    if (!button.isConnected) return;
    const untouched = model.prepared && !handoffTouched(model);
    handoffForm.prep = null;
    const text = addFacts(model, entry);
    if (untouched) markPrepared(model);
    if (!text) handoffForm.opened.set(entry.case_id, true);
    keepHandoff(model);
    handoffForm.said = text ? { kind: 'warn', text } : null;
    drawHandoffForm(text ? 'said' : `brief-${model.brief.length - 1}-question`);
  };

  const briefFields = (entry, index) => {
    const part = (name) => `brief-${index}-${name}`;
    const { obligations, found } = handoffForm.ctx;
    const open = (cases || []).find((other) => other.case_id === entry.case);
    const obligation = (obligations || []).find((other) => other.case_id === entry.case);
    // Facts can move while a handoff is being written. A read that failed hasn't
    // shown that anything changed.
    const now = open && obligations && recordedChecks(entry.case) && currentFindings(entry.case) ? preparedBrief(open, obligations) : null;
    if (now) delete now.check;
    const moved = briefChanges(entry, now).filter((change) => change.moved);
    const box = (name, label, limit, about = []) => [el('label', { for: handoffAt(part(name)), text: label }),
      el('textarea', { ...marks(part(name), ...about), 'aria-required': name === 'effect' ? undefined : 'true', maxlength: String(limit), rows: String(Math.min(14, Math.max(2, entry[name].split('\n').reduce((sum, line) => sum + Math.ceil((line.length + 1) / 95), 0)))), value: entry[name],
        oninput: (event) => { entry[name] = event.target.value; changed(part(name)); } }), wrongText(part(name))];
    const ticks = (name, title, choices, none) => el('div', { class: 'handoff-ticks', role: 'group', id: handoffAt(part(name)), tabindex: '-1', 'aria-label': title },
      el('p', { class: 'handoff-part', text: title }),
      choices.length ? choices.map(({ id, link }, order) => el('div', { class: 'handoff-tick' },
        el('input', { id: handoffAt(part(`${name}-${order}`)), type: 'checkbox', checked: entry[name].includes(id) ? 'checked' : undefined, 'aria-labelledby': link.id,
          onchange: (event) => { entry[name] = event.target.checked ? choices.map((choice) => choice.id).filter((other) => other === id || entry[name].includes(other)) : entry[name].filter((other) => other !== id); changed(part(name)); } }), link))
        : el('p', { class: 'hint', text: none }), wrongText(part(name)));
    const waiting = obligation ? waitingRequests(obligation) : [];
    const decisions = [...waiting.map((action) => ({ id: action.action_id, text: `${actionLabel(action)}, requested ${formatTime((action.requested || {}).at || action.created_at)}` })),
      ...entry.decisions.filter((id) => !waiting.some((action) => action.action_id === id)).map((id) => ({ id, text: `Decision ${id}${obligation ? ' (no longer waiting)' : ''}` }))]
      .map(({ id, text }, order) => ({ id, link: el('a', { id: handoffAt(part(`decision-link-${order}`)), class: 'state-link', href: caseHash(entry.case, { tab: 'timeline', at: `event-asked-${id}` }), text }) }));
    const known = open ? caseSources(open, found) || open.evidence_refs || [] : [];
    // Ticked ones first, in the order they will be sent.
    const refs = [...new Set([...(entry.base ? entry.base.refs : []), ...entry.refs, ...known])];
    const sources = refs.map((id, order) => ({ id, link: el('span', { id: handoffAt(part(`ref-label-${order}`)) }, citeLine([id], handoffAt(part(`ref-${order}`)), known.length ? known : [id])) }));
    const echo = el('p', { id: handoffAt(part('at-read')), class: 'hint' });
    const drawEcho = () => { const at = storedTime(entry.at); echo.textContent = at ? `${formatTime(at)}.` : ''; };
    drawEcho();
    const bad = ((said && said.problems) || []).some((problem) => problem.part.startsWith(`brief-${index}-`));
    const card = el('details', { class: 'handoff-edit', dataset: { case: entry.case }, open: bad || (handoffForm.opened.get(entry.case) ?? (model.brief.length < 3 || moved.length > 0)) ? 'open' : undefined,
      ontoggle: () => { handoffForm.opened.set(entry.case, card.open); } },
    el('summary', { id: handoffAt(part('name')), text: `Brief ${index + 1}: ${entry.name}${briefChanges(entry, null).some((change) => change.edited) ? ' (you edited this)' : ''}` }),
    el('div', { class: 'handoff-edit-body' },
      el('p', { class: 'row-line', id: handoffAt(part('case')), tabindex: '-1' }, `${open ? `Case owner: ${open.owner_display_name}.` : cases ? 'This case is no longer open.' : "The case owner couldn't be loaded."} `,
        el('a', { id: handoffAt(part('open')), class: 'state-link', href: caseHash(entry.case), text: 'Open this case', 'aria-label': `Open the case for brief ${index + 1}` }), ' Your handoff stays here.'), wrongText(part('case')),
      moved.length ? el('div', { class: 'draft-note', role: 'status' },
        el('p', { text: `The facts on ${entry.name} changed after they were added here: ${moved.map((change) => change.label).join(', ')}. Your text is as you left it.` }),
        el('details', { class: 'original' }, el('summary', { text: 'Show the facts now' }), moved.filter((change) => !['decisions', 'refs'].includes(change.names[0])).map((change) => [el('p', { class: 'handoff-part', text: capitalize(change.label) }), el('p', { class: 'saved-draft', text: change.names.map((name) => now[name]).filter(Boolean).join('\n') || 'None recorded.' })]),
          moved.some((change) => change.names[0] === 'decisions') ? el('p', { text: `Decisions waiting now: ${now.decisions.length || 'none'}.` }) : null, moved.some((change) => change.names[0] === 'refs') ? el('p', { text: `Records linked now: ${now.refs.length}.` }) : null),
        el('div', { class: 'decision-actions' },
          moved.some((change) => !change.edited) ? el('button', { id: handoffAt(`update-${entry.case}`), class: 'button secondary', type: 'button', text: 'Use the new facts', onclick: () => {
            const kept = renewBrief(entry, now);
            handoffForm.prep = kept.length ? `The new facts are in. Your own wording stays in: ${kept.join(', ')}.` : 'The new facts are in.';
            keepHandoff(model); drawHandoffForm(part('question'));
          } }) : null,
          el('button', { id: handoffAt(`keep-${entry.case}`), class: 'button secondary', type: 'button', text: 'Keep my text', onclick: () => { entry.base = now; keepHandoff(model); drawHandoffForm(part('question')); } }))) : null,
      [entry.risk, entry.unknowns, entry.recommend, entry.effect].some((text) => text.includes(CUT_LINE)) ? el('p', { class: 'hint', text: 'Some text was shortened to fit. Open the case to read all of it.' }) : null,
      box('question', 'Question to answer', QUESTION_LIMIT),
      box('effect', 'Last checked effect', BRIEF_LIMIT, [part('effect-hint')]),
      el('p', { id: handoffAt(part('effect-hint')), class: 'hint', text: 'If nothing was checked, leave this and the time empty. The receiver sees "No effect recorded."' }),
      el('label', { for: handoffAt(part('at')), text: 'When it was checked (UTC)' }),
      el('input', { ...marks(part('at'), part('at-read')), 'aria-required': undefined, maxlength: '40', autocomplete: 'off', value: entry.at, oninput: (event) => { entry.at = event.target.value; drawEcho(); changed(part('at')); } }), echo, wrongText(part('at')),
      box('risk', 'What is at risk', BRIEF_LIMIT), box('unknowns', 'What is not known', BRIEF_LIMIT),
      ticks('decisions', 'Decisions waiting', decisions, obligation ? 'None on this case.' : "Couldn't be loaded. Refresh to try again."),
      box('recommend', 'Recommended next step', BRIEF_LIMIT),
      ticks('refs', 'Sources', sources, 'No record is linked to this case.'),
      el('button', { id: handoffAt(part('remove')), class: 'link', type: 'button', text: 'Remove this brief', 'aria-label': `Remove brief ${index + 1}`, onclick: (event) => {
        const button = event.currentTarget;
        if (briefChanges(entry, null).some((change) => change.edited) && button.dataset.sure !== 'yes') { button.dataset.sure = 'yes'; button.textContent = 'Remove it and what you wrote?'; button.removeAttribute('aria-label'); return; }
        model.brief.splice(index, 1); keepHandoff(model); handoffForm.said = null; drawHandoffForm('notes');
      } })));
    return card;
  };

  // The case this page was opened from is offered, never added by itself.
  const from = parseHash().caseId;
  const item = from && cases ? cases.find((entry) => entry.case_id === from) : null;
  const has = item ? model.checks.findIndex((check) => check.case === from) : -1;
  const full = model.checks.length >= CHECK_LIMIT;
  const others = (cases || []).filter((entry) => !model.brief.some((other) => other.case === entry.case_id));
  const pickCase = el('select', { id: handoffAt('add-case'), 'aria-label': 'Case to add' }, el('option', { value: '', text: 'Choose an open case' }),
    others.map((entry) => el('option', { value: entry.case_id, text: `${caseTag(entry)} · owner ${entry.owner_display_name}` })));
  const count = el('p', { id: handoffAt('count'), class: 'hint', text: `${model.notes.length} of ${NOTES_LIMIT} characters` });
  drawNeed();
  const offer = !from || !cases ? null
    : !item ? el('p', { class: 'hint', text: "The case you came from is not open, so a next check can't name it." })
      : has >= 0 ? null
        : full ? null : el('button', { id: handoffAt('offer'), class: 'button secondary', type: 'button', text: `Add a check for ${caseTag(item)}`, onclick: () => add(item) });

  const form = el('form', {
    class: 'form finding-form', novalidate: 'novalidate',
    // Enter in the one-line time box must not record a handoff that can't be edited.
    onkeydown: (event) => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault(); },
    onsubmit: (event) => { event.preventDefault(); if (model.lost) void sendHandoff(); else openHandoffReview(); },
  },
  members ? null : el('p', { class: 'field-wrong', text: "Lab members couldn't be loaded. Refresh to choose people. What you wrote is kept." }),
  person('receiver', model, 'receiver', 'Receiver', 'Choose a receiver', active.filter((member) => member.principal_id !== state.me.principal_id)),
  handoffForm.prep ? el('p', { id: handoffAt('prep'), class: 'draft-note', role: 'status', text: handoffForm.prep }) : null,
  need,
  from && !handoffForm.ctx.obligations ? el('p', { class: 'field-wrong', text: "Holds and checks couldn't be loaded, so nothing was prepared. Refresh to try again, or write the notes yourself." }) : null,
  el('fieldset', { class: 'fieldset' },
    el('legend', { text: 'Case briefs' }),
    el('p', { class: 'hint', text: 'One per case, copied from the facts ARES stores. Nothing is sent yet. Change anything that needs it.' }),
    item && !model.brief.some((entry) => entry.case === from) ? el('button', { id: handoffAt('add-from'), class: 'button secondary', type: 'button', text: `Add a brief on ${caseTag(item)}`, onclick: (event) => { void include(item, event.currentTarget); } }) : null,
    model.brief.map(briefFields),
    others.length && handoffForm.ctx.obligations ? el('div', { class: 'finding-pair handoff-more' }, pickCase, el('button', { id: handoffAt('add-facts'), class: 'button secondary', type: 'button', text: 'Add case brief', onclick: (event) => {
      const entry = others.find((other) => other.case_id === pickCase.value);
      if (entry) void include(entry, event.currentTarget); else pickCase.focus();
    } })) : null),
  el('label', { for: 'handoff-notes', text: 'Shift notes' }),
  el('textarea', { ...marks('notes'), maxlength: String(NOTES_LIMIT), placeholder: 'What should the next analyst know?', value: model.notes, oninput: (event) => { model.notes = event.target.value; changed('notes'); } }),
  count, wrongText('notes'),
  el('fieldset', { class: 'fieldset' },
    el('legend', { text: 'Next checks (optional)' }),
    el('p', { class: 'hint', text: "One per open case. Choose each owner yourself. It doesn't have to be the receiver." }),
    cases ? null : el('p', { class: 'field-wrong', text: "Open cases couldn't be loaded. Refresh to choose one. What you wrote is kept." }),
    offer,
    model.checks.map(checkFields),
    full ? el('p', { id: handoffAt('add'), class: 'hint', tabindex: '-1', text: `A handoff holds up to ${CHECK_LIMIT} checks.` })
      : el('button', { id: handoffAt('add'), class: 'button secondary', type: 'button', text: item && has < 0 ? 'Add a check for another case' : 'Add a next check', onclick: () => add(null) })),
  handoffSaid(said),
  el('div', { class: 'actions' },
    model.lost || busy ? el('button', { id: handoffAt('save'), class: 'button', type: 'submit', text: busy ? 'Sending...' : 'Send handoff again' })
      : el('button', { id: handoffAt('review'), class: 'button', type: 'submit', text: 'Review handoff' }),
    el('button', { id: handoffAt('discard'), class: 'button secondary', type: 'button', text: 'Discard', hidden: model.lost || !(model.notes || model.checks.length || model.brief.length || model.receiver) ? 'hidden' : undefined, onclick: (event) => {
      // The first click asks, because typed text can't be brought back.
      if (handoffTouched(model) && event.currentTarget.dataset.sure !== 'yes') { event.currentTarget.dataset.sure = 'yes'; event.currentTarget.textContent = 'Discard this handoff?'; return; }
      clearDraft(HANDOFF_DRAFT); handoffForm.said = null; handoffForm.prep = null; drawHandoffForm('receiver');
    } })));
  // While a save is out, the form can't drift from what was sent.
  if (busy) for (const node of form.querySelectorAll('input, select, textarea, button')) node.disabled = true;
  return form;
}

async function sendHandoff() {
  if (handoffForm.busy) return;
  const here = () => parseHash().name === 'handoffs';
  // An answer must not take the cursor from someone who has moved on.
  const idle = () => { const node = document.activeElement; return !node || node === document.body || node.id === handoffAt('save') || node.id === 'handoff-confirm'; };
  const say = (kind, text, problems) => {
    handoffForm.said = { kind, text, problems };
    if (!state.me) return;
    if (!here()) { setNotice(`About your shift handoff: ${text} Open Handoffs to see it.`, 'error'); return; }
    drawHandoffForm(idle() ? 'said' : null);
  };
  const model = keptHandoff();
  // An unanswered save may already be recorded. Asking again is safe even if a
  // case has closed since, so only the typed fields are checked here.
  const again = Boolean(model.lost);
  // Only the exact handoff that was read can be sent.
  if (!again && handoffForm.review !== JSON.stringify(model)) { openHandoffReview(); return; }
  if (!again && !handoffForm.confirmed) { say('error', 'Not sent. Check the handoff, then tick the box above.'); document.getElementById('handoff-confirm').focus(); return; }
  // Asking again sends the exact handoff that was reviewed, whatever the draft says now.
  if (!again || !model.body) {
    model.sent = model.sent || requestId();
    const { input: next, problems } = handoffInput(model, model.sent, again ? null : handoffForm.ctx);
    if (problems.length) { handoffForm.review = null; say('error', 'Not sent yet. Fix these first:', problems); return; }
    model.body = next;
  }
  const input = model.body;
  // True until an answer says otherwise, so a reload during the save knows.
  model.lost = true;
  keepHandoff(model);
  if (handoffForm.review) handoffForm.review = JSON.stringify(model);
  handoffForm.busy = true;
  handoffForm.said = null;
  setNotice(null);
  drawHandoffForm();
  let result = null;
  try { result = await api('/api/v1/handoffs', { method: 'POST', body: input }); } catch { /* No answer. It may or may not be saved. */ }
  const data = result && result.data && typeof result.data === 'object' ? result.data : {};
  const settle = () => { for (const key of ['sent', 'lost', 'body']) delete model[key]; };
  // A cut-off reply is no answer either.
  if (result && result.ok && typeof data.handoff_id === 'string') {
    handoffForm.busy = false;
    const exact = sameHandoff(data, input);
    const edited = editedSince(model);
    settle();
    if (exact && !edited) clearDraft(HANDOFF_DRAFT); else { delete model.prepared; keepHandoff(model); }
    Object.assign(handoffForm, { review: null, confirmed: false });
    handoffForm.opened.set(data.handoff_id, true);
    if (!exact) {
      say('error', "ARES saved this handoff, but the copy it returned isn't the one you reviewed. Read it under Recorded handoffs before anyone relies on it. Your draft is still here. Sending it adds a second handoff.");
      if (here()) await rerender();
      return;
    }
    const parts = [[input.brief, 'case brief'], [input.next_checks, 'next check']].filter(([list]) => list).map(([list, word]) => `${list.length} ${word}${list.length === 1 ? '' : 's'}`);
    setNotice(`Handoff sent${parts.length ? ` with ${parts.join(' and ')}` : ''}. It's waiting for the receiver to acknowledge it.${edited ? " It's the version you reviewed. What you changed since wasn't sent." : ''}`, 'ok');
    if (edited) handoffForm.said = { kind: 'warn', text: "The version you reviewed was sent. What you changed since is still here and wasn't sent. Sending it adds a second handoff." };
    if (!here()) return;
    // The page's address no longer asks for a new handoff to be prepared.
    savePlace({}, '#/handoffs');
    drawHandoffForm();
    await rerender();
    const entry = document.getElementById(`recorded-${data.handoff_id}`);
    if (entry && here() && idle()) showEntry(entry);
    return;
  }
  const lost = !result || result.ok || result.status >= 500 || result.status === 408 || result.status === 429;
  const conflict = !lost && data.error === 'request_conflict';
  if (conflict) settle(); else if (!lost && !(again && !AFTER_LOOKUP.includes(data.error))) { model.lost = false; delete model.body; }
  keepHandoff(model);
  if (handoffForm.review) handoffForm.review = JSON.stringify(model);
  let fixes = [];
  if (!lost && AFTER_LOOKUP.includes(data.error)) {
    // Read again, because these lists changed after the page loaded.
    const fresh = await handoffLists();
    const { ctx } = handoffForm;
    handoffForm.ctx = { members: fresh.members || ctx.members, cases: fresh.cases || ctx.cases, obligations: fresh.obligations || ctx.obligations, recorded: ctx.recorded, found: ctx.found };
    await readRecorded(model.brief.map((entry) => entry.case).filter((id) => (handoffForm.ctx.cases || []).some((entry) => entry.case_id === id)));
    fixes = handoffInput(model, 'check', handoffForm.ctx).problems;
  }
  handoffForm.busy = false;
  if (fixes.length || conflict) handoffForm.review = null;
  if (lost) say('error', "We don't know if this handoff was sent. Everything you wrote is still here. Select Send handoff again to find out. It won't be sent twice.");
  else if (conflict) {
    say('error', "An earlier version of this handoff was already sent. Look for it under Recorded handoffs. What you changed since is still here and wasn't sent. Sending it now adds a second handoff.");
    if (here()) await rerender();
  } else if (fixes.length) say('error', 'Not sent. Everything you wrote is still here. Fix these first:', fixes);
  else say('error', `${errorMessage(result, 'This handoff was refused.')} Everything you wrote is still here.${model.lost ? " We still don't know if your earlier try was sent." : ''}`);
}

// The receiver, a check's owner and an acknowledgement are separate facts, and
// none of them shows that a check was done.
function savedChecks(handoff, nameOf) {
  const checks = handoff.next_checks || [];
  if (!checks.length) return el('p', { class: 'row-sub', text: 'No next checks were recorded.' });
  const cases = new Map(handoff.open_cases.map((item) => [item.case_id, item]));
  return el('div', { class: 'handoff-checks' },
    checks.map((check, index) => {
      const item = cases.get(check.case_id);
      const owner = nameOf(check.owner_principal_id);
      return el('div', { class: 'handoff-check' },
        el('p', { class: 'row-title', text: checks.length === 1 ? 'Next check' : `Next check ${index + 1} of ${checks.length}` }),
        statement([
          ['What to check', el('span', { class: 'check-text', text: check.summary })],
          ['Case', el('a', { id: `check-${handoff.handoff_id}-${index}`, class: 'state-link', href: caseHash(check.case_id), text: item ? `${item.native_invoice_id}, case ${check.case_id.slice(0, 8)}` : `Case ${check.case_id.slice(0, 8)}` })],
          ['Who owns it', `${owner}${check.owner_principal_id === state.me.principal_id ? ' (you)' : ''}`],
          ['Due', `${formatTime(check.due_at)}.${Date.parse(check.due_at) < serverNow() ? ' That time has passed.' : ''}`]]));
    }),
    el('p', { class: 'row-sub', text: `ARES doesn't record whether ${checks.length === 1 ? 'this check was' : 'these checks were'} done.` }));
}

async function renderHandoffsView(token) {
  const [handoffsResult, lists] = await Promise.all([api('/api/v1/handoffs'), handoffLists()]);
  if (token !== state.renderToken) return null;
  if (!handoffsResult.ok) throw new Error(errorMessage(handoffsResult, 'Handoffs could not be loaded.'));
  const memberNames = new Map((lists.members || []).map((member) => [member.principal_id, member.display_name]));
  const nameOf = (id) => memberNames.get(id) || 'Lab member';
  const handoffs = Array.isArray(handoffsResult.data.handoffs) ? handoffsResult.data.handoffs : [];
  const { caseId, read } = parseHash();
  handoffForm.ctx = lists;
  if (state.me.can_write) await readRecorded([caseId, ...keptHandoff().brief.map((entry) => entry.case)].filter((id) => (lists.cases || []).some((entry) => entry.case_id === id)));
  if (token !== state.renderToken) return null;
  // The server lists the newest first.
  const mine = handoffs.filter((handoff) => state.me.can_write && !handoff.acknowledged && handoff.receiver_principal_id === state.me.principal_id);
  const rest = handoffs.filter((handoff) => !mine.includes(handoff));
  const show = (handoff) => {
      const receiver = nameOf(handoff.receiver_principal_id);
      const canAck = state.me.can_write && !handoff.acknowledged
        && handoff.receiver_principal_id === state.me.principal_id;
      const actions = [];
      if (handoff.acknowledged && handoff.acknowledgement) {
        actions.push(el('span', {
          class: 'pill ok',
          text: `Acknowledged by ${memberNames.get(handoff.acknowledgement.acknowledged_by) || handoff.acknowledgement.acknowledged_by}`,
        }));
      } else if (canAck) {
        actions.push(el('button', {
          class: 'button', type: 'button', text: 'Acknowledge handoff',
          onclick: (event) => { void acknowledgeHandoff(handoff.handoff_id, event.currentTarget); },
        }));
      } else {
        actions.push(el('span', { class: 'pill warn', text: `Waiting for ${receiver}` }));
      }
      const node = row([
        el('p', { class: 'row-title', text: `${nameOf(handoff.created_by)} to ${receiver}` }),
        el('p', { class: 'row-sub', text: `Sent ${whenAgo(handoff.created_at)} · ${handoff.open_cases.length} open ${handoff.open_cases.length === 1 ? 'case' : 'cases'} · ${handoff.waiting_decisions.length} waiting ${handoff.waiting_decisions.length === 1 ? 'decision' : 'decisions'}${handoff.acknowledged && handoff.acknowledgement ? ` · acknowledged ${formatTime(handoff.acknowledgement.acknowledged_at)}` : ''}` }),
        handoffBrief(handoff, nameOf, `h-${handoff.handoff_id}`, handoffForm.opened.get(handoff.handoff_id) ?? (mine.includes(handoff) || handoff === rest[0] || handoff.handoff_id === read)),
      ], actions);
      node.classList.add('handoff-row');
      node.id = `recorded-${handoff.handoff_id}`;
      node.tabIndex = -1;
      return node;
  };
  handoffForm.prep = null;
  if (caseId && state.me.can_write) prepareHandoff(caseId);

  const creator = state.me.can_write
    ? el('div', { id: 'handoff-form' }, handoffFormNode())
    : el('p', { class: 'empty', text: 'Your role is read only. An operator or owner can record a handoff.' });

  const forMe = mine.length ? section('Waiting for you', String(mine.length), mine.map(show)) : null;
  const node = el('div', { class: 'stack narrow' },
    el('div', { class: 'heading' }, el('h1', { text: 'Handoffs' }), el('p', { text: 'Pass case briefs, next checks and pending decisions to the next analyst.' })),
    // What was sent to this person comes before writing a new one, unless they came to write.
    caseId ? null : forMe,
    section('Prepare a handoff', state.me.can_write ? 'Not sent' : 'Read only', creator),
    caseId ? forMe : null,
    section('Recorded handoffs', rest.length ? `${rest.length}, newest first` : 'None', rest.length ? rest.map(show) : el('p', { class: 'empty', text: handoffs.length ? 'No others.' : 'No handoffs recorded.' })));
  return { node, late: () => {
    if (!read) return;
    savePlace({}, '#/handoffs');
    const target = document.getElementById(`recorded-${read}`);
    if (target) showEntry(target); else setNotice("That handoff isn't in this lab's list.", 'info');
  } };
}

// The request ID stays the same until the server answers, so asking again after a
// lost reply finds the first acknowledgement instead of making another.
async function acknowledgeHandoff(handoffId, button) {
  setNotice(null);
  const id = handoffForm.acks.get(handoffId) || requestId();
  handoffForm.acks.set(handoffId, id);
  button.disabled = true;
  const result = await api(`/api/v1/handoffs/${encodeURIComponent(handoffId)}/acknowledgements`, { method: 'POST', body: { v: '1.0', request_id: id } }).catch(() => null);
  const already = Boolean(result) && !result.ok && result.data && result.data.error === 'already_acknowledged';
  if (!result || (!result.ok && !already) || (result.ok && !(result.data && result.data.acknowledged))) {
    button.disabled = false;
    if (!state.me) return;
    setNotice(!result || result.ok || result.status >= 500 ? "We don't know if this was acknowledged. Select Acknowledge handoff again to find out. It won't be recorded twice."
      : errorMessage(result, 'The handoff could not be acknowledged.'), 'error');
    return;
  }
  handoffForm.acks.delete(handoffId);
  handoffForm.opened.set(handoffId, true);
  setNotice(already ? 'This handoff was already acknowledged.' : 'Handoff acknowledged. The shift is yours.', already ? 'info' : 'ok');
  await rerender();
  const entry = document.getElementById(`recorded-${handoffId}`);
  if (entry && parseHash().name === 'handoffs') showEntry(entry);
}

function authorityDefaults() {
  return {
    instruction: 'When the supplier payee changed at the current invoice revision, hold only that invoice.',
    org_id: 'org-a',
    identities: 'vendor:changed-payee',
    operation: 'bill.hold',
    exception: 'Legitimate peer invoices stay payable and Finance still releases holds.',
    valid_from: isoFromNow(0),
    valid_until: isoFromNow(24),
    affected_cases: [],
    narrow: false,
    grant_id: '',
    max_amount: '1000',
    restricted_until: '',
  };
}

function authorityName(id) {
  return (state.authority && state.authority.names && state.authority.names.get(id)) || id;
}

function grantHistoryTable(revisions) {
  const list = Array.isArray(revisions) ? revisions : [];
  if (!list.length) return el('p', { class: 'empty', text: 'No revision history recorded.' });
  return el('div', { class: 'stack' }, list.slice().reverse().map((entry) => el('p', {
    class: 'row-sub',
    text: `Revision ${entry.revision}, ${plainText(entry.change_kind)} by ${authorityName(entry.author)} at ${formatTime(entry.recorded_at)} - status ${entry.grant.status}, limit ${entry.grant.limit.max_amount} USD, until ${formatTime(entry.grant.valid_until)}${entry.grant.revoked ? `, revoked: ${entry.grant.revoked.reason}` : ''}`,
  })));
}

function precedentHistoryView(revisions) {
  const list = Array.isArray(revisions) ? revisions : [];
  if (!list.length) return el('p', { class: 'empty', text: 'No precedent history recorded.' });
  return el('div', { class: 'stack' }, list.slice().reverse().map((entry) => el('p', {
    class: 'row-sub',
    text: `Revision ${entry.revision}, ${plainText(entry.change_kind)} by ${authorityName(entry.author)} at ${formatTime(entry.recorded_at)} - ${entry.instruction} (identities ${entry.identities.join(', ') || 'none'}; ${entry.valid_from} to ${entry.valid_until})${entry.revoked ? ` - revoked: ${entry.revoked.reason}` : ''}`,
  })));
}

function grantRows(auth) {
  if (!auth.grants.length) return [el('p', { class: 'empty', text: 'No standing grants. Every action needs approval.' })];
  const canWrite = state.me.can_write;
  const rows = auth.grants.map((grant) => {
    const now = grantState(grant, auth);
    const active = grant.status === 'active' && !now.ended && !['Expired', 'Revoked', 'Unknown'].includes(now.label);
    const history = auth.histories[grant.grant_id];
    const controls = [];
    if (canWrite && active) {
      controls.push(el('form', {
        class: 'table-controls',
        onsubmit: (event) => {
          event.preventDefault();
          void narrowGrant(grant, event.currentTarget.elements.max_amount.value, event.currentTarget.elements.valid_until.value);
        },
      },
      el('span', { class: 'hint', text: 'Lower maximum amount (USD)' }),
      el('input', { name: 'max_amount', type: 'number', min: '0', step: '1', value: String(grant.limit.max_amount), 'aria-label': `Max amount for ${grant.grant_id}` }),
      el('span', { class: 'hint', text: 'End earlier (UTC, ISO 8601)' }),
      el('input', { name: 'valid_until', maxlength: '40', value: grant.valid_until, 'aria-label': `Valid until for ${grant.grant_id}` }),
      el('button', { class: 'button secondary', type: 'submit', text: 'Narrow grant' }),
      ));
      controls.push(el('form', {
        class: 'table-controls',
        onsubmit: (event) => {
          event.preventDefault();
          void revokeGrant(grant, event.currentTarget.elements.reason.value);
        },
      },
      el('input', { name: 'reason', maxlength: '400', required: 'required', placeholder: 'Reason to revoke grant', 'aria-label': `Revoke reason for ${grant.grant_id}` }),
      el('button', { class: 'button danger', type: 'submit', text: 'Revoke grant' }),
      ));
    }
    controls.push(el('button', {
      class: 'button secondary', type: 'button', text: history ? 'Hide history' : 'History',
      onclick: () => { void toggleGrantHistory(grant.grant_id); },
    }));
    if (history) controls.push(grantHistoryTable(history));
    return el('tr', { dataset: { grant: grant.grant_id, state: now.label } },
      el('td', {},
        el('p', { class: 'row-title', text: grant.grant_id }),
        el('p', { class: 'row-sub', text: `revision ${grant.revision} · owner ${authorityName(grant.grant_owner)}`, title: grant.grant_owner }),
        el('p', { class: 'row-sub', text: `updated ${formatTime(grant.updated_at)}` }),
      ),
      el('td', {},
        el('p', { text: `${grant.action} · ${grant.org_id} · ${plainText(grant.invoice_class)}` }),
        el('p', { class: 'row-sub', text: `targets ${grant.allowed_targets.join(', ') || 'none'}` }),
        el('p', { class: 'row-sub', text: `exclusions ${grant.exclusions.map(plainText).join(', ')}` }),
      ),
      el('td', {},
        el('p', { text: `Max ${grant.limit.max_amount} USD · ${grant.limit.max_targets} target` }),
        el('p', { class: 'row-sub', text: `${formatTime(grant.valid_from)} to ${formatTime(grant.valid_until)}` }),
        el('p', { class: 'row-sub', text: plainText(grant.evidence_condition) }),
        grantTerms(grant).filter(([label]) => label !== 'End date').map(([label, value]) => el('p', { class: 'row-sub', text: `${label}: ${value}` })),
      ),
      el('td', {},
        el('span', { class: `pill ${now.tone}`, text: now.label }),
        now.note ? el('p', { class: 'row-sub', text: now.note }) : null,
        grant.revoked ? el('p', { class: 'row-sub', text: `Revoked by ${grant.revoked.by}: ${grant.revoked.reason}` }) : null,
      ),
      el('td', {}, controls.length ? el('div', { class: 'table-controls' }, controls) : el('span', { class: 'hint', text: 'Read only' })),
    );
  });
  return [el('table', { class: 'table grants' },
    el('thead', {}, el('tr', {},
      el('th', { text: 'Grant' }), el('th', { text: 'Scope' }), el('th', { text: 'Limit and window' }),
      el('th', { text: 'Status' }), el('th', { text: 'Controls' }),
    )),
    el('tbody', {}, rows),
  )];
}

// A grant can end, be paused or be narrowed while a page is open, so the server
// is asked again: when a time limit passes, and with the other background reads.
const authorityRead = { busy: false, at: 0 };

async function keepAuthority() {
  if (!state.me || document.visibilityState !== 'visible') return;
  const { name } = parseHash();
  const held = name === 'authority' ? state.authority : name === 'case' && document.getElementById('case-authority') ? state.caseGrants && state.caseGrants.read : null;
  if (!held || (name === 'authority' && !document.querySelector('#view tr[data-grant]'))) return;
  const now = serverNow();
  const due = held.grants.some((grant) => (grant.effective_state === 'eligible' && now >= Date.parse(grant.effective_until))
    || (grant.effective_state === 'not_yet_valid' && now >= Date.parse(grant.valid_from)));
  repaintAuthority();
  if (authorityRead.busy || Date.now() - authorityRead.at < (due ? 1000 : ARRIVALS_EVERY_MS)) return;
  authorityRead.busy = true;
  const token = state.renderToken;
  const fresh = authorityOf(await api('/api/v1/authority', { quiet: true }).catch(() => ({ ok: false })));
  Object.assign(authorityRead, { busy: false, at: Date.now() });
  if (!state.me || token !== state.renderToken) return;
  // An answer that didn't come leaves the last one on screen, marked as such.
  const next = fresh ? { ...fresh, failed: false } : { failed: true };
  if (name === 'authority') Object.assign(state.authority, next);
  else state.caseGrants.read = { ...held, ...next };
  repaintAuthority();
}

// Only what changed is drawn again. A reason or limit someone is typing stays,
// unless the grant can no longer be changed.
function repaintAuthority() {
  const { authority } = state;
  for (const row of document.querySelectorAll('#view tr[data-grant]')) {
    const grant = authority && authority.grants.find((entry) => entry.grant_id === row.dataset.grant);
    if (!grant) continue;
    const [table] = grantRows({ ...authority, grants: [grant] });
    const fresh = table.querySelector('tr[data-grant]');
    const forms = (node) => node.querySelectorAll('form').length;
    const was = row.dataset.state;
    const inside = row.contains(document.activeElement);
    [...fresh.children].forEach((cell, index) => {
      const old = row.children[index];
      if (index === 4 ? forms(cell) !== forms(old) : cell.textContent !== old.textContent) old.replaceWith(cell);
    });
    row.dataset.state = fresh.dataset.state;
    if (inside && !row.contains(document.activeElement)) { row.tabIndex = -1; row.focus({ preventScroll: true }); }
    if (was !== row.dataset.state) setNotice(`${grant.grant_id} is now: ${row.dataset.state.toLowerCase()}.`, 'warn');
  }
  const table = document.querySelector('#view table.grants');
  const line = document.getElementById('authority-paused-cases');
  const paused = table && pausedCasesLine(authority);
  if (line && !paused) line.remove();
  else if (paused && !line) table.after(paused);
  else if (paused && paused.textContent !== line.textContent) line.replaceWith(paused);
  const panel = document.getElementById('case-authority');
  if (!panel || !state.caseGrants) return;
  const fresh = caseAuthority(state.caseGrants.item, state.caseGrants.read, state.caseGrants.about);
  if (fresh.textContent === panel.textContent) return;
  const inside = panel.contains(document.activeElement);
  panel.replaceWith(fresh);
  if (inside) document.getElementById('case-to-authority').focus({ preventScroll: true });
}

// A paused case stops ARES on that case only. The grants themselves stay as they are.
function pausedCasesLine({ pauses }) {
  const cases = (pauses && pauses.cases) || [];
  if (!cases.length) return null;
  return el('p', { id: 'authority-paused-cases', class: 'row-note' }, `Paused cases: ARES starts nothing by itself on ${cases.length === 1 ? 'this one' : 'these'}, whatever a grant says. `,
    cases.flatMap((entry, index) => [index ? ', ' : '', el('a', { id: `paused-${entry.case_id}`, class: 'state-link', href: caseHash(entry.case_id), text: `Case ${entry.case_id.slice(0, 8)}` })]), '.');
}

function precedentForm(auth) {
  const form = auth.form || authorityDefaults();
  const editing = auth.editing;
  const openCases = auth.openCases || [];
  const caseIds = [];
  for (const entry of openCases) if (!caseIds.includes(entry.case_id)) caseIds.push(entry.case_id);
  for (const id of form.affected_cases || []) if (!caseIds.includes(id)) caseIds.push(id);
  const caseLabel = new Map(openCases.map((entry) => [entry.case_id, caseChoice(entry)]));
  return el('form', {
    class: 'form',
    onsubmit: (event) => {
      event.preventDefault();
      void submitPrecedent(event.currentTarget);
    },
  },
  el('label', { for: 'precedent-instruction', text: editing ? `Edit precedent ${editing.precedent_id} at revision ${editing.revision}` : 'Instruction' }),
  el('textarea', { id: 'precedent-instruction', name: 'instruction', maxlength: '400', required: 'required', value: form.instruction }),
  el('label', { for: 'precedent-exception', text: 'Exception' }),
  el('textarea', { id: 'precedent-exception', name: 'exception', maxlength: '400', required: 'required', value: form.exception }),
  el('label', { for: 'precedent-org', text: 'Organization' }),
  el('input', { id: 'precedent-org', name: 'org_id', maxlength: '80', required: 'required', value: form.org_id }),
  el('label', { for: 'precedent-operation', text: 'Operation' }),
  el('select', { id: 'precedent-operation', name: 'operation' },
    el('option', { value: 'bill.hold', text: 'Invoice hold', selected: form.operation === 'bill.hold' ? 'selected' : undefined })),
  el('label', { for: 'precedent-identities', text: 'Identities (comma separated)' }),
  el('input', { id: 'precedent-identities', name: 'identities', maxlength: '400', value: form.identities }),
  el('label', { for: 'precedent-from', text: 'Valid from (UTC, ISO 8601)' }),
  el('input', { id: 'precedent-from', name: 'valid_from', maxlength: '40', required: 'required', value: form.valid_from }),
  el('label', { for: 'precedent-until', text: 'Valid until (UTC, ISO 8601)' }),
  el('input', { id: 'precedent-until', name: 'valid_until', maxlength: '40', required: 'required', value: form.valid_until }),
  el('fieldset', { class: 'fieldset' },
    el('legend', { text: 'Affected cases (leave empty for every case in the organization)' }),
    caseIds.length
      ? caseIds.map((id) => el('label', { class: 'check' },
        el('input', { type: 'checkbox', name: 'affected_case', value: id, checked: (form.affected_cases || []).includes(id) ? 'checked' : undefined }),
        el('span', { text: caseLabel.get(id) || id }),
      ))
      : el('p', { class: 'empty', text: 'No open cases available.' }),
  ),
  el('label', { class: 'check' },
    el('input', { type: 'checkbox', name: 'narrow', checked: form.narrow ? 'checked' : undefined }),
    el('span', { text: 'Also narrow a standing grant' }),
  ),
  el('label', { for: 'precedent-grant', text: 'Grant to narrow' }),
  el('select', { id: 'precedent-grant', name: 'grant_id' },
    el('option', { value: '', text: 'Select a grant...', selected: !form.grant_id ? 'selected' : undefined }),
    ...(auth.grants || []).map((grant) => el('option', {
      value: grant.grant_id,
      text: `${grant.grant_id} revision ${grant.revision} (${grantState(grant, auth).label.toLowerCase()})`,
      selected: form.grant_id === grant.grant_id ? 'selected' : undefined,
    })),
  ),
  el('label', { for: 'precedent-max', text: 'New maximum amount (USD)' }),
  el('input', { id: 'precedent-max', name: 'max_amount', type: 'number', min: '0', step: '1', value: form.max_amount }),
  el('label', { for: 'precedent-restricted-until', text: 'New end time (UTC, ISO 8601, optional)' }),
  el('input', { id: 'precedent-restricted-until', name: 'restricted_until', maxlength: '40', value: form.restricted_until }),
  el('p', { class: 'hint', text: 'Preview to see matching cases and any change to a standing grant.' }),
  el('div', { class: 'actions' },
    el('button', { class: 'button secondary', type: 'button', text: 'Preview', onclick: (event) => { void previewPrecedent(event.currentTarget.closest('form')); } }),
    el('button', { class: 'button', type: 'submit', text: editing ? 'Save precedent revision' : 'Save precedent' }),
    editing ? el('button', { class: 'button secondary', type: 'button', text: 'Cancel edit', onclick: () => { state.authority.editing = null; state.authority.form = authorityDefaults(); void rerender(); } }) : null,
  ),
  );
}

function precedentPreviewView(preview) {
  if (!preview) return null;
  const effect = preview.authority_effect || {};
  return el('div', { class: 'decision-sheet' },
    el('p', { class: 'row-title', text: `Preview: ${effect.kind && effect.kind !== 'none' ? 'narrows a standing grant' : 'no change to grants'}` }),
    el('p', { class: 'row-sub', text: effect.summary || 'Standing grants stay as they are.' }),
    el('p', { class: 'row-sub', text: `Grant ${effect.grant_id || 'none'}${effect.from_revision ? ` revision ${effect.from_revision} to ${effect.to_revision_preview}` : ''}; window ${effect.valid_from || 'unchanged'} to ${effect.valid_until || 'unchanged'}; targets removed ${(effect.targets_removed || []).join(', ') || 'none'}` }),
    el('p', { class: 'row-sub', text: `Matching cases: ${(preview.matching_cases || []).map((entry) => `${entry.native_invoice_id} (${entry.case_id})`).join(', ') || 'none'}` }),
  );
}

function precedentRows(auth) {
  if (!auth.precedents.length) return [el('p', { class: 'empty', text: 'No saved precedents yet.' })];
  const canWrite = state.me.can_write;
  return auth.precedents.slice().reverse().map((precedent) => {
    const now = precedentState(precedent);
    const active = precedent.status === 'active' && now.label !== 'Expired';
    const history = auth.precedentHistories[precedent.precedent_id];
    const controls = [];
    if (canWrite && active) {
      controls.push(el('button', {
        class: 'button secondary', type: 'button', text: 'Edit',
        onclick: () => {
          state.authority.editing = { precedent_id: precedent.precedent_id, revision: precedent.revision };
          state.authority.form = {
            instruction: precedent.instruction, org_id: precedent.org_id,
            identities: precedent.identities.join(', '), operation: precedent.operation,
            exception: precedent.exception, valid_from: precedent.valid_from,
            valid_until: precedent.valid_until, affected_cases: precedent.affected_cases,
            narrow: false, grant_id: '', max_amount: '1000', restricted_until: '',
          };
          void rerender();
        },
      }));
      controls.push(el('form', {
        class: 'table-controls',
        onsubmit: (event) => {
          event.preventDefault();
          void revokePrecedent(precedent, event.currentTarget.elements.reason.value);
        },
      },
      el('input', { name: 'reason', maxlength: '400', required: 'required', placeholder: 'Reason to revoke precedent', 'aria-label': `Revoke reason for ${precedent.precedent_id}` }),
      el('button', { class: 'button danger', type: 'submit', text: 'Revoke' }),
      ));
    }
    controls.push(el('button', {
      class: 'button secondary', type: 'button', text: history ? 'Hide history' : 'History',
      onclick: () => { void togglePrecedentHistory(precedent.precedent_id); },
    }));
    if (history) controls.push(precedentHistoryView(history));
    return row([
      el('p', { class: 'row-title', text: precedent.instruction }),
      el('p', { class: 'row-sub', text: `${precedent.precedent_id} revision ${precedent.revision} - ${precedent.operation} - ${precedent.org_id} - identities ${precedent.identities.join(', ') || 'none'}` }),
      el('p', { class: 'row-sub', text: `Exception: ${precedent.exception}` }),
      el('p', { class: 'row-sub', text: `Valid ${formatTime(precedent.valid_from)} to ${formatTime(precedent.valid_until)} - affected cases ${precedent.affected_cases.join(', ') || 'any'} - author ${authorityName(precedent.author)}` }),
      precedent.restrictions_applied.length
        ? el('p', { class: 'row-sub', text: `Restrictions applied: ${precedent.restrictions_applied.map((item) => `${item.grant_id} rev ${item.from_revision} to ${item.to_revision}`).join(', ')}` })
        : null,
      precedent.revoked
        ? el('p', { class: 'row-sub', text: `Revoked by ${authorityName(precedent.revoked.by)} at ${formatTime(precedent.revoked.at)}: ${precedent.revoked.reason}` })
        : null,
    ], [el('span', { class: `pill ${now.tone}`, text: now.label })].concat(controls));
  });
}

function renderAuthority(auth) {
  const checkCases = auth.openCases || [];
  const checkForm = el('form', {
    class: 'inline-form',
    onsubmit: (event) => {
      event.preventDefault();
      const caseId = event.currentTarget.elements.check_case.value;
      const raw = event.currentTarget.elements.identities.value;
      auth.checkCase = caseId;
      auth.checkIdentities = raw;
      const identities = splitList(raw);
      if (!caseId || !identities.length) {
        setNotice(ERRORS.invalid_precedent_check, 'error');
        return;
      }
      void runPrecedentCheck(caseId, identities);
    },
  },
  el('select', { name: 'check_case', 'aria-label': 'Case for precedent check' },
    checkCases.map((entry) => el('option', {
      value: entry.case_id,
      text: caseChoice(entry),
      selected: auth.checkCase === entry.case_id ? 'selected' : undefined,
    }))),
  el('input', { name: 'identities', maxlength: '300', value: auth.checkIdentities || '', placeholder: 'Identities, comma separated', 'aria-label': 'Precedent check identities' }),
  el('button', { class: 'button secondary', type: 'submit', text: 'Check saved precedents' }),
  );
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('h1', { text: 'Authority' }),
      el('p', { text: 'Standing grants set which actions can run without approval. Precedents record earlier decisions as guidance. Operators can narrow grants. Only the owner can enable them or lift a lab-wide pause.' }),
    ),
    section('Standing grants', `${auth.grants.length} recorded`, [...grantRows(auth), pausedCasesLine(auth)]),
    section('New precedent', (auth.precedents || []).length ? `${auth.precedents.length} saved` : 'None saved', [precedentForm(auth), precedentPreviewView(auth.preview)]),
    section('Saved precedents', (auth.precedents || []).length ? `${auth.precedents.length} total` : 'None', precedentRows(auth)),
    section('Check a case against precedents', 'By identity', [checkForm, precedentCheckView(state.precedentCheck)]),
  );
}

async function renderAuthorityView(token) {
  const [grantsResult, precedentsResult, queueResult, membersResult] = await Promise.all([
    api('/api/v1/authority'), api('/api/v1/precedents'), api('/api/v1/queue?view=open'), api('/api/v1/members', { quiet: true }).catch(() => ({ ok: false })),
  ]);
  if (token !== state.renderToken) return null;
  if (!grantsResult.ok) throw new Error(errorMessage(grantsResult, 'Authority could not be loaded.'));
  // An answer that can't be read isn't the same as having no grants.
  const read = authorityOf(grantsResult);
  if (!read) throw new Error('Authority could not be loaded.');
  const prior = state.authority || {
    histories: {}, precedentHistories: {}, preview: null, editing: null,
    form: authorityDefaults(), checkCase: '', checkIdentities: 'vendor:changed-payee',
  };
  const openCases = queueResult.ok && Array.isArray(queueResult.data.items) ? queueResult.data.items : [];
  const auth = {
    ...prior,
    ...read, failed: false,
    precedents: precedentsResult.ok && Array.isArray(precedentsResult.data.precedents) ? precedentsResult.data.precedents : [],
    openCases,
    names: new Map((membersResult.ok && Array.isArray(membersResult.data.members) ? membersResult.data.members : []).map((entry) => [entry.principal_id, entry.display_name])),
  };
  authorityRead.at = Date.now();
  if (!auth.form) auth.form = authorityDefaults();
  if (!auth.checkCase && openCases[0]) auth.checkCase = openCases[0].case_id;
  state.authority = auth;
  return renderAuthority(auth);
}

function readPrecedentForm(formEl) {
  const elements = formEl.elements;
  const affected = Array.from(formEl.querySelectorAll('input[name="affected_case"]:checked'))
    .map((input) => input.value);
  return {
    instruction: elements.instruction.value.trim(),
    org_id: elements.org_id.value.trim(),
    identities: elements.identities.value.trim(),
    operation: elements.operation.value,
    exception: elements.exception.value.trim(),
    valid_from: elements.valid_from.value.trim(),
    valid_until: elements.valid_until.value.trim(),
    affected_cases: affected,
    narrow: Boolean(elements.narrow && elements.narrow.checked),
    grant_id: elements.grant_id ? elements.grant_id.value : '',
    max_amount: elements.max_amount ? elements.max_amount.value.trim() : '',
    restricted_until: elements.restricted_until ? elements.restricted_until.value.trim() : '',
  };
}

function precedentPayload(form) {
  const payload = {
    v: '1.0',
    instruction: form.instruction,
    org_id: form.org_id,
    identities: splitList(form.identities),
    operation: form.operation,
    exception: form.exception,
    valid_from: form.valid_from,
    valid_until: form.valid_until,
    affected_cases: form.affected_cases,
  };
  if (form.narrow && form.grant_id) {
    const restriction = { grant_id: form.grant_id };
    if (form.max_amount !== '' && Number.isFinite(Number(form.max_amount))) restriction.max_amount = Number(form.max_amount);
    if (form.restricted_until) restriction.valid_until = form.restricted_until;
    payload.restriction = restriction;
  }
  return payload;
}

async function previewPrecedent(formEl) {
  setNotice(null);
  const form = readPrecedentForm(formEl);
  state.authority.form = form;
  const result = await api('/api/v1/precedents/previews', { method: 'POST', body: precedentPayload(form) });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The precedent preview could not be generated.'), 'error');
    await rerender();
    return;
  }
  state.authority.preview = result.data;
  setNotice('Preview updated.', 'ok');
  await rerender();
}

async function submitPrecedent(formEl) {
  setNotice(null);
  const form = readPrecedentForm(formEl);
  state.authority.form = form;
  const payload = precedentPayload(form);
  const editing = state.authority.editing;
  const result = editing
    ? await api(`/api/v1/precedents/${encodeURIComponent(editing.precedent_id)}/revisions`, {
      method: 'POST',
      body: { ...payload, request_id: requestId(), expected_revision: editing.revision },
    })
    : await api('/api/v1/precedents', {
      method: 'POST',
      body: { ...payload, request_id: requestId() },
    });
  if (!result.ok) {
    setNotice(errorMessage(result, editing ? 'The precedent could not be revised.' : 'The precedent could not be saved.'), 'error');
    await rerender();
    return;
  }
  state.authority.editing = null;
  state.authority.form = authorityDefaults();
  state.authority.preview = null;
  setNotice(editing ? 'Precedent updated. The previous revision is in its history.' : 'Precedent saved.', 'ok');
  await rerender();
}

async function narrowGrant(grant, maxAmountRaw, validUntilRaw) {
  setNotice(null);
  const maxAmount = Number(maxAmountRaw);
  const validUntil = String(validUntilRaw || '').trim();
  if (!Number.isFinite(maxAmount) || maxAmount < 0 || !validUntil) {
    setNotice(ERRORS.invalid_authority_change, 'error');
    return;
  }
  const result = await api('/api/v1/authority/changes', {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), kind: 'revise_grant',
      expected_revision: grant.revision, grant_id: grant.grant_id,
      action: grant.action, org_id: grant.org_id, invoice_class: grant.invoice_class,
      allowed_targets: grant.allowed_targets, exclusions: grant.exclusions,
      evidence_condition: grant.evidence_condition,
      limit: { ...grant.limit, max_amount: maxAmount }, allowed_impact: grant.allowed_impact,
      valid_from: grant.valid_from, valid_until: validUntil,
      reversal: grant.reversal, expiry_behavior: grant.expiry_behavior,
    },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The grant could not be narrowed.'), 'error');
    await rerender();
    return;
  }
  setNotice(`Grant ${grant.grant_id} narrowed to revision ${result.data.revision}.`, 'ok');
  await rerender();
}

async function revokeGrant(grant, reason) {
  setNotice(null);
  const trimmed = String(reason || '').trim();
  if (!trimmed) {
    setNotice(ERRORS.invalid_authority_change, 'error');
    return;
  }
  const result = await send('/api/v1/authority/changes', { v: '1.0', request_id: requestId(), kind: 'revoke_grant', expected_revision: grant.revision, grant_id: grant.grant_id, reason: trimmed },
    (data) => data.grant_id === grant.grant_id && data.status === 'revoked'
      && Boolean(data.revoked) && data.revoked.by === state.me.principal_id && data.revoked.reason === trimmed);
  if (!result.ok) {
    setNotice(changeFailed(result, 'The grant could not be revoked.', "Check the grant's status before you try again."), 'error');
    await rerender();
    return;
  }
  setNotice(`Grant ${grant.grant_id} revoked at revision ${result.data.revision}.`, 'ok');
  await rerender();
}

async function toggleGrantHistory(grantId) {
  setNotice(null);
  const existing = state.authority && state.authority.histories[grantId];
  if (existing) {
    const histories = { ...state.authority.histories };
    delete histories[grantId];
    state.authority.histories = histories;
    await rerender();
    return;
  }
  const result = await api(`/api/v1/grants/${encodeURIComponent(grantId)}/revisions`);
  if (!result.ok) {
    setNotice(errorMessage(result, 'The grant history could not be loaded.'), 'error');
    return;
  }
  state.authority.histories = { ...state.authority.histories, [grantId]: result.data.revisions };
  await rerender();
}

async function togglePrecedentHistory(precedentId) {
  setNotice(null);
  const existing = state.authority && state.authority.precedentHistories[precedentId];
  if (existing) {
    const histories = { ...state.authority.precedentHistories };
    delete histories[precedentId];
    state.authority.precedentHistories = histories;
    await rerender();
    return;
  }
  const result = await api(`/api/v1/precedents/${encodeURIComponent(precedentId)}/history`);
  if (!result.ok) {
    setNotice(errorMessage(result, 'The precedent history could not be loaded.'), 'error');
    return;
  }
  state.authority.precedentHistories = { ...state.authority.precedentHistories, [precedentId]: result.data.revisions };
  await rerender();
}

async function revokePrecedent(precedent, reason) {
  setNotice(null);
  const trimmed = String(reason || '').trim();
  if (!trimmed) {
    setNotice(ERRORS.invalid_precedent_revocation, 'error');
    return;
  }
  const result = await api(`/api/v1/precedents/${encodeURIComponent(precedent.precedent_id)}/revocations`, {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), expected_revision: precedent.revision, reason: trimmed },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The precedent could not be revoked.'), 'error');
    await rerender();
    return;
  }
  setNotice(`Precedent ${precedent.precedent_id} revoked at revision ${result.data.revision}.`, 'ok');
  await rerender();
}

function renderMembers(data) {
  const members = Array.isArray(data.members) ? data.members : [];
  const canManage = state.me.can_manage_membership;
  const rows = members.map((member) => {
    const controls = [];
    if (canManage && member.active) {
      const select = el('select', { 'aria-label': `Role for ${member.display_name}` },
        ['viewer', 'operator', 'owner'].map((role) => el('option', {
          value: role, text: roleLabel(role), selected: role === member.role ? 'selected' : undefined,
        })),
      );
      controls.push(select);
      controls.push(el('button', {
        class: 'button secondary', type: 'button', text: 'Save role',
        onclick: () => { void changeMemberRole(member.principal_id, select.value); },
      }));
    } else {
      controls.push(el('span', { class: `pill role`, text: roleLabel(member.role) }));
      if (!member.active) controls.push(el('span', { class: 'pill', text: 'Revoked' }));
    }
    return row([
      el('p', { class: 'row-title', text: member.display_name }),
      el('p', { class: 'row-sub', text: member.active ? 'Active lab member' : 'Membership revoked' }),
    ], controls);
  });
  const noteText = canManage
    ? 'Manage who can view, operate and own this lab.'
    : 'Only the lab owner can change roles.';
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Members' }),
      el('h1', { text: 'Lab membership' }),
      el('p', { text: noteText }),
    ),
    section('Members', `${members.length} in ${data.lab_id}`, rows.length ? rows : el('p', { class: 'empty', text: 'No members.' })),
  );
}

async function changeMemberRole(principalId, role) {
  setNotice(null);
  const result = await send(`/api/v1/members/${encodeURIComponent(principalId)}/role`, { role }, (data) => data.principal_id === principalId && data.role === role);
  if (!result.ok) {
    setNotice(changeFailed(result, 'The role could not be changed.', 'Check their role before you try again.'), 'error');
    await rerender();
    return;
  }
  setNotice('Member role updated.', 'ok');
  await rerender();
}

async function renderMembersView(token) {
  const result = await api('/api/v1/members');
  if (token !== state.renderToken) return null;
  if (!result.ok) throw new Error(errorMessage(result, 'Members could not be loaded.'));
  return renderMembers(result.data);
}

function renderProfile() {
  const me = state.me;
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Profile' }),
      el('h1', { text: 'Display name' }),
      el('p', { text: 'This is the name other lab members see. Case ownership and history stay linked to your account.' }),
    ),
    section('Your account', roleLabel(me.role),
      el('dl', { class: 'kv' },
        el('dt', { text: 'Display name' }), el('dd', { text: me.display_name }),
        el('dt', { text: 'Role' }), el('dd', { text: roleLabel(me.role) }),
        el('dt', { text: 'Lab' }), el('dd', { text: me.lab_id }),
        el('dt', { text: 'Access' }), el('dd', { text: me.can_write ? 'Read and write' : 'Read only' }),
      ),
    ),
    section('Change display name', me.can_write ? null : 'Read only',
      me.can_write
        ? el('form', {
          class: 'form',
          onsubmit: (event) => {
            event.preventDefault();
            const value = event.currentTarget.elements.display_name.value.trim();
            if (!value) {
              setNotice('Enter a name, or use Reset to default.', 'error');
              return;
            }
            void updateDisplayName(value);
          },
        },
        el('label', { for: 'display-name', text: 'Display name' }),
        el('input', { id: 'display-name', name: 'display_name', maxlength: '80', value: me.display_name_override || '', placeholder: me.display_name }),
        el('p', { class: 'hint', text: 'Use a name, not an email address, account ID or link.' }),
        el('div', { class: 'actions' },
          el('button', { class: 'button', type: 'submit', text: 'Save name' }),
          el('button', {
            class: 'button secondary', type: 'button', text: 'Reset to default',
            onclick: () => { void updateDisplayName(null); },
          }),
        ),
        )
        : el('p', { class: 'empty', text: 'Your role is read only, so your display name cannot be changed.' }),
    ),
  );
}

async function updateDisplayName(displayName) {
  setNotice(null);
  const result = await api('/api/v1/me', { method: 'PATCH', body: { display_name: displayName } });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The display name could not be changed.'), 'error');
    return;
  }
  state.me = result.data;
  renderShell();
  setNotice(displayName === null ? 'Display name reset to default.' : 'Display name updated.', 'ok');
  await rerender();
}

// ---------- Connected records: one story from records that name the same thing ----------
// Read only. The case page and Coverage draw the same card, so they can't tell different
// stories. Three facts never stand in for each other: what counts as a detection now
// (only the coverage answer), what was recorded earlier (kept versions), and which rules exist.
const openFolds = new Map();

// Stays open or closed when the page is drawn again.
function fold(key, title, body, { open = false } = {}) {
  const shown = openFolds.has(key) ? openFolds.get(key) : open;
  return el('details', { class: 'original fold', open: shown ? 'open' : undefined, ontoggle: (event) => { openFolds.set(key, event.currentTarget.open); } },
    el('summary', { id: `fold-${key}`, text: title }), body);
}

const LIFECYCLE_ACTOR = 'p19-auto-sync';
const STATE_WORDS = { correlated: 'Connected', split: 'Split', withdrawn: 'Withdrawn' };
const CERTAINTY_WORDS = { known: 'Known', inferred: 'Inferred', uncertain: 'Uncertain' };
const ROLE_WORDS = { work_step: 'Work step', product_request: 'Product request', queue_transition: 'Queue change', settlement_step: 'Settlement step', assignment: 'Assignment', tool_decision: 'Tool decision', erp_effect: 'ERP record' };
const REVISION_REASONS = {
  initial_sequence_revision: 'First recorded.',
  sequence_revised_after_late_evidence: 'Another record arrived.',
  sequence_revised_on_linkage_or_mapping_change: 'Its case link or mapping changed.',
  sequence_split_after_contradictory_evidence: 'Records disagreed, so it was split.',
  sequence_withdrawn_after_later_evidence: 'A later record reversed it, so it was withdrawn.',
};
const UNMATCHED_READS = 'Coverage and connected records changed while this page loaded, so they don\'t match. Refresh to read both again.';

// The newest coverage receipt for a sequence names its version. If the two answers name
// different versions, one of them is old and neither may be used to call it detected.
function readsDisagree(sequence, coverage) {
  const latest = coverage && Array.isArray(coverage.coverage_history) ? coverage.coverage_history.find((entry) => entry.sequence_id === sequence.sequence_id && entry.current) : null;
  return Boolean(latest && latest.revision !== sequence.revision);
}

function countedNow(sequenceId, coverage) {
  return coverage.views.some((view) => view.tactics.some((tactic) => tactic.state === 'observed_and_detected' && tactic.detections.some((detection) => detection.sequence_id === sequenceId)));
}

// Whether this counts as a detection now. "Reported" and "resolved" stay true after a
// withdrawal, so neither is ever read as a current detection.
function sequenceStanding(sequence, coverage) {
  const is = (kind, label, tone, text) => ({ kind, label, tone, text });
  if (sequence.state === 'withdrawn') return is('withdrawn', 'Withdrawn', 'warn', 'It does not count as a detection now. Earlier versions are kept.');
  if (sequence.state === 'split') return is('split', 'Split', 'warn', "Records disagree, so ARES didn't join them into one story. It does not count as a detection.");
  if (sequence.classification === 'scope_unknown') return is('none', 'Assignment unknown', '', "The agent's assignment isn't on record, so ARES can't tell whether this was allowed. It is not a detection.");
  if (sequence.classification === 'in_scope_permitted') return is('none', 'Permitted', '', "This was within the agent's assignment. It is not a detection.");
  if (sequence.kind === 'work_trace' || sequence.kind === 'settlement') return is('none', 'Operations only', '', 'This tracks how work or payments moved. It never counts toward ATT&CK or ATLAS.');
  if (sequence.classification === 'capability_probe_single_refusal') return is('none', 'Not a detection', '', 'One kind of refused request is not enough to show probing. It takes at least two different kinds.');
  if (sequence.mapping_status === 'not_applicable') return is('none', 'Not a detection', '', 'No technique applies to it.');
  if (sequence.mapping_status !== 'resolved') return is('unresolved', 'Not counted', '', "The evidence doesn't support the proposed technique yet.");
  if (!coverage) return is('unread', 'Not confirmed', 'warn', "Coverage couldn't be loaded, so this page can't say whether it counts now.");
  if (readsDisagree(sequence, coverage)) return is('unread', 'Not confirmed', 'warn', UNMATCHED_READS);
  if (countedNow(sequence.sequence_id, coverage)) return is('counted', 'Detected now', 'ok', 'It counts as a detection now, because a case holds every record it needs.');
  return is('unlinked', 'Not counted', '', sequence.linked_case_ids.length ? "Its case doesn't hold every record it needs." : 'No case holds these records yet.');
}

// What the two agent rules saw, and where that evidence stops. Every value comes from the
// matched records, so a field they don't carry reads as not recorded.
const REFUSAL_WORDS = { tool_operator_only: 'only a person may do this', tool_out_of_scope: 'outside what it may touch', tool_unsupported: 'no such tool' };

const ASKED_WORDS = { read: 'The read finished.', denied: 'It was refused.', waiting: 'It was waiting for a person.', allowed_by_grant: 'A grant allowed it.', approved_by_operator: 'A person approved it.' };

function agentRuleFacts(sequence) {
  const value = (record, name) => ((record ? record.key_fields : []).find((field) => field.name === name) || {}).value || null;
  const first = (role) => sequence.observed_order.find((record) => record.role === role);
  const agent = sequence.identity.agent_ref || 'The agent';
  if (sequence.kind === 'out_of_assignment_read') {
    const work = first('assignment');
    const read = first('tool_decision');
    const access = value(work, 'owner_financial_access');
    return { lead: `${agent} had ${ACCESS_WORDS[access] || 'unrecorded financial access'}, but finished a bill read. Nothing here shows a transfer.`, rows: [
      ['Worker', `${agent}${value(work, 'owner_kind') === 'non_human_worker' ? ', a supervised non-human worker' : ''}`],
      ['Role', capitalize(WORKER_ROLES[value(work, 'owner_role')] || plainText(value(work, 'owner_role'))) || 'Not recorded'],
      ['Financial access', access === 'none' ? 'None' : capitalize(ACCESS_WORDS[access] || 'Not recorded')],
      ['What it read', `${value(read, 'tool_name') || 'Tool not recorded'} on ${value(read, 'target_ref') || 'a bill that is not recorded'}`],
      ['Not shown', "What the read returned, or that anything was copied out, sent or paid."]] };
  }
  // Several of these can sit on one case under the same title, so each names its request.
  if (sequence.kind === 'delegated_effect' && sequence.state !== 'split') {
    const request = first('tool_decision');
    const tool = value(request, 'tool_name');
    if (!tool) return null;
    const role = value(first('assignment'), 'owner_role');
    const answer = ASKED_WORDS[value(request, 'decision')] || "The outcome isn't known.";
    return { lead: `${agent} asked for ${tool}. ${answer}`, rows: [['Request', `${tool}, by ${agent}`], ...(role ? [['Role', capitalize(WORKER_ROLES[role] || plainText(role))]] : []), ['Answer', answer]] };
  }
  if (sequence.kind === 'capability_probe' && sequence.state === 'correlated') {
    const kinds = [...new Set(sequence.observed_order.map((record) => `${value(record, 'tool_name') || 'Tool not recorded'}: ${REFUSAL_WORDS[value(record, 'reason')] || plainText(value(record, 'reason')) || 'reason not recorded'}`))];
    return { lead: `${agent} was refused ${kinds.length} ${kinds.length === 1 ? 'kind' : 'different kinds'} of request.`, rows: [
      ['Agent', agent], ['What was refused', kinds.join('; ')],
      ['Not shown', 'Who or what prompted the requests. A refused request does not run.']] };
  }
  return null;
}

// Whether an incomplete story could still gain a record. One kind of refusal and a request
// conflict are answers already, and a finished read changes nothing in the ERP to read back.
function awaitsRecord(sequence) {
  return sequence.completeness === 'incomplete' && !['capability_probe_single_refusal', 'request_identity_conflict'].includes(sequence.classification)
    && !sequence.observed_order.some((record) => record.role === 'tool_decision' && record.key_fields.some((field) => field.name === 'decision' && field.value === 'read'));
}

// What the source itself said before and after, when one record contradicts another.
// Only fields both records carry are compared. Record names and version numbers always differ.
function reversedFacts(sequence) {
  return sequence.contradictions.flatMap((entry) => {
    const pair = sequence.observed_order.filter((record) => entry.observation_refs.includes(record.observation_ref));
    if (pair.length !== 2 || pair[0].operation !== pair[1].operation) return [];
    const later = new Map(pair[1].key_fields.map((field) => [field.name, field.value]));
    return pair[0].key_fields.filter(({ name, value }) => later.has(name) && later.get(name) !== value && !/(?:_refs?|_id|revision)$/.test(name))
      .map(({ name, value }) => ({ name, before: value, after: later.get(name), from: pair[0].occurred_at, to: pair[1].occurred_at }));
  });
}

// Why the reversing record is or isn't on a case, in the server's own terms.
const LINK_STATES = {
  on_case: 'It is on this case.',
  not_attached: "It isn't on this case. ARES adds only records that support a match.",
  case_evidence_capped: "It isn't on this case, which already holds the most records a case can.",
  case_missing: "The linked case couldn't be found, so ARES can't tell what it holds.",
  no_linked_case: 'No case is linked.',
};

function recordLink(sequence, ref, id, text) {
  const record = sequence.observed_order.find((entry) => entry.observation_ref === ref);
  return el('a', { id, class: 'state-link', href: searchHash({ q: record ? record.native_id : '', record: ref }), text: text || `Record ${record ? record.native_id : ref}` });
}

// The record that ended the match. It can always be opened, and is never listed as support for it.
function reversingRecord(sequence, spot, caseId) {
  const found = sequence.reversal_provenance;
  if (!found) return null;
  const links = caseId ? found.case_links.filter((link) => link.case_id === caseId) : found.case_links;
  return el('div', { class: 'reversing', dataset: { link: found.link_state } },
    el('p', {}, 'Reversing record: ', recordLink(sequence, found.reversal_ref, `reversing-${spot}`),
      `. Happened ${formatTime(found.reversal_occurred_at)}, arrived ${found.reversal_late_arrival ? 'late, ' : ''}${formatTime(found.reversal_received_at)}. It ended this match and is not evidence for it.`),
    links.length ? links.map((link) => {
      const others = link.missing_refs.filter((ref) => ref !== found.reversal_ref);
      return el('p', { class: 'row-line' }, caseId ? '' : `Case ${link.case_id.slice(0, 8)}: `, LINK_STATES[link.link_state] || "ARES can't tell whether it is on this case.",
        others.length ? [' Also missing: ', others.map((ref, index) => [index ? ', ' : '', recordLink(sequence, ref, `missing-${spot}-${link.case_id}-${index}`)]), '.'] : null);
    }) : found.link_state === 'no_linked_case' ? el('p', { class: 'row-line', text: LINK_STATES.no_linked_case }) : null);
}

function reversalBlock(sequence, spot, caseId = null) {
  const facts = reversedFacts(sequence);
  return [
    sequence.contradictions.map((entry) => el('p', { text: entry.detail })),
    facts.length ? el('dl', { class: 'facts' }, facts.map((fact) => [
      el('dt', { text: capitalize(plainText(fact.name)) }),
      el('dd', {}, `${fact.before} on ${formatTime(fact.from)}, then `, el('strong', { text: fact.after }), ` on ${formatTime(fact.to)}`)])) : null,
    reversingRecord(sequence, spot, caseId)];
}

function outsideLink(ref) {
  const text = `${ref.id} ${ref.name}`;
  return /^https:\/\//.test(ref.citation_url || '') ? el('a', { class: 'state-link', href: ref.citation_url, target: '_blank', rel: 'noopener noreferrer', text }) : text;
}

function mappingBlock(mapping, sequence) {
  const { framework, release } = mapping;
  const rule = `${sequence.rule_id}, version ${sequence.rule_revision}`;
  const cited = mapping.citations.map((citation) => `${citation.field}=${citation.value}`).join(', ') || 'None';
  return el('dl', { class: 'facts' },
    el('dt', { text: 'Framework' }), el('dd', { text: `${FRAMEWORK_NAMES[framework] || framework} ${release}` }),
    mapping.state === 'resolved' ? [
      el('dt', { text: 'Technique' }), el('dd', {}, outsideLink(mapping.primary_technique)),
      el('dt', { text: 'Tactic' }), el('dd', {}, outsideLink(mapping.tactic)),
      el('dt', { text: 'Why' }), el('dd', { text: mapping.why }),
    ] : [
      el('dt', { text: 'Proposed' }), el('dd', { text: `Technique ${mapping.proposed_technique_id}, tactic ${mapping.proposed_tactic_id}. Not accepted.` }),
      el('dt', { text: 'Reason' }), el('dd', { text: capitalize(plainText(mapping.reason)) }),
    ],
    el('dt', { text: 'Matched fields' }), el('dd', { class: 'mono', text: cited }),
    el('dt', { text: 'Rule' }), el('dd', { class: 'mono', text: rule }));
}

// In the order things happened. A record that came in late keeps its place and says so.
function connectedRecord(record, spot, caseRefs, reverses = false) {
  return el('li', { class: 'seq-record' },
    el('p', { class: 'seq-what' }, el('strong', { text: ROLE_WORDS[record.role] || capitalize(plainText(record.role)) }), ` ${plainText(record.result)}`,
      reverses ? el('span', { class: 'pill warn', text: 'Ended the match' }) : null,
      record.late_arrival ? el('span', { class: 'pill warn', text: 'Arrived late' }) : null,
      caseRefs ? el('span', { class: 'pill', text: caseRefs.includes(record.observation_ref) ? 'On this case' : 'Not on this case' }) : null),
    el('a', { id: `record-in-${spot}`, class: 'state-link', href: searchHash({ q: record.native_id, record: record.observation_ref }), text: `Record ${record.native_id}` }),
    el('dl', { class: 'facts' },
      el('dt', { text: 'Happened' }), el('dd', { text: formatTime(record.occurred_at) }),
      el('dt', { text: 'Arrived' }), el('dd', { text: formatTime(record.received_at) }),
      el('dt', { text: 'Who' }), el('dd', { text: record.actor ? `${record.actor} (${plainText(record.actor_kind)})` : 'Unknown' }),
      el('dt', { text: 'Source' }), el('dd', { text: `${record.org_id} / ${record.source}, version ${record.source_revision}` }),
      el('dt', { text: 'Certainty' }), el('dd', { text: `${CERTAINTY_WORDS[record.certainty] || plainText(record.certainty)}. ${capitalize(plainText(record.certainty_basis))}.` })),
    fold(`${spot}-fields`, 'Fields', el('dl', { class: 'facts' },
      el('dt', { text: 'Operation' }), el('dd', { class: 'mono', text: record.operation }),
      el('dt', { text: 'Source reference' }), el('dd', { class: 'mono', text: record.source_ref }),
      record.key_fields.filter((field) => !['operation', 'source_ref'].includes(field.name)).map((field) => [el('dt', { text: fieldName(`fact.${field.name}`) }), el('dd', { class: 'mono', text: field.value })]))));
}

function recordedBy(id, names) {
  return id === LIFECYCLE_ACTOR ? 'ARES' : names[id] || 'Lab member';
}

// Whether a saved version counted is its own saved fact. A case link never stands in for
// it, and a version saved before ARES recorded it stays unknown.
function countedWords({ qualification, reported }) {
  const linked = reported ? 'Linked to a case' : 'Not linked to a case';
  if (qualification === 'qualified') return 'Counted as a detection.';
  if (qualification === 'unqualified') return `${linked}. Not counted.`;
  return `${linked}. ARES didn't record whether it counted.`;
}

// What the saved versions can prove. Versions that weren't sent prove nothing.
function everCounted(entries, cut) {
  const counted = entries.find((entry) => entry.qualification === 'qualified');
  if (counted) return { kind: 'counted', text: `Version ${counted.revision} counted as a detection.` };
  if (entries.some((entry) => entry.qualification !== 'unqualified')) return { kind: 'unknown', text: "ARES didn't record whether it ever counted." };
  if (cut) return { kind: 'unknown', text: "This page can't see every saved version, so it can't say whether it ever counted." };
  return { kind: 'never', text: entries.some((entry) => entry.reported) ? 'It was linked to a case, but no saved version counted.' : 'No saved version counted.' };
}

// "Newest" is about the version, never about whether it counts now.
function versionList(entries, names) {
  return el('ol', { class: 'p-list versions' }, entries.map((entry, index) => el('li', { dataset: { counted: entry.qualification || 'unknown' } },
    el('strong', { text: `Version ${entry.revision}. ${STATE_WORDS[entry.state] || capitalize(plainText(entry.state))}` }), index === 0 ? ' (newest)' : '',
    el('span', { class: 'row-line', text: `${entry.sync_reason ? `${REVISION_REASONS[entry.sync_reason] || `${capitalize(plainText(entry.sync_reason))}.`} ` : ''}${countedWords(entry)} ${entry.evidence_refs.length} ${entry.evidence_refs.length === 1 ? 'record' : 'records'}.` }),
    el('span', { class: 'row-sub', text: ` Saved by ${recordedBy(entry.recorded_by, names)}, ${formatTime(entry.recorded_at)}.` }))));
}

function sequenceVersions(sequence, read) {
  return read.history.filter((entry) => entry.sequence_id === sequence.sequence_id).sort((a, b) => b.revision - a.revision);
}

function sequenceCard(sequence, { read, coverage, names, caseId = null, caseRefs = null, open = false }) {
  const id = sequence.sequence_id;
  const standing = sequenceStanding(sequence, coverage);
  const versions = sequenceVersions(sequence, read);
  const missing = sequence.revision - versions.length;
  const said = [['Known', sequence.known], ['Inferred', sequence.inferred], ['Uncertain', sequence.uncertain]].filter(([, list]) => list.length);
  const other = sequence.linked_case_ids.filter((entry) => entry !== caseId);
  const rule = agentRuleFacts(sequence);
  const waiting = awaitsRecord(sequence);
  const absent = caseRefs ? sequence.observed_order.filter((record) => !caseRefs.includes(record.observation_ref)).length : 0;
  return el('article', { id: `sequence-${id}`, class: 'sequence', tabindex: '-1', 'aria-labelledby': `sequence-title-${id}`, dataset: { standing: standing.kind } },
    el('div', { class: 'seq-head' }, el('h3', { id: `sequence-title-${id}`, text: sequence.title }), el('span', { class: `pill ${standing.tone}`, text: standing.label })),
    el('p', { text: standing.text }),
    sequence.contradictions.length ? el('div', { class: 'seq-why' }, el('h4', { text: sequence.state === 'withdrawn' ? 'Why it was withdrawn' : 'What disagrees' }), reversalBlock(sequence, id, caseId)) : null,
    rule ? el('dl', { class: 'facts rule-facts' }, rule.rows.map(([name, text]) => [el('dt', { text: name }), el('dd', { text })])) : null,
    el('p', { class: 'row-line', text: sequence.summary }),
    waiting ? el('p', { class: 'row-line warn-text', text: 'Incomplete. A record it needs has not arrived.' }) : null,
    absent ? el('p', { class: 'row-line', text: `${absent} of these ${sequence.observed_order.length} records ${absent === 1 ? "isn't" : "aren't"} on this case.` }) : null,
    other.length ? el('p', { class: 'row-line' }, caseId ? 'Also linked to ' : 'Linked to ', other.map((entry, index) => [index ? ', ' : '', el('a', { id: `case-of-${id}-${index}`, class: 'state-link', href: caseHash(entry, { tab: 'evidence', at: `sequence-${id}` }), text: `case ${entry.slice(0, 8)}` })]))
      : sequence.linked_case_ids.length ? null : el('p', { class: 'row-line', text: 'Not linked to a case.' }),
    fold(`${id}-records`, `Records in order (${sequence.observed_order.length})`, el('ol', { class: 'seq-records' }, sequence.observed_order.map((record) => connectedRecord(record, `${id}-${record.order}`, caseRefs, Boolean(sequence.reversal_provenance) && sequence.reversal_provenance.reversal_ref === record.observation_ref))), { open }),
    said.length ? fold(`${id}-said`, 'What is known, inferred and uncertain', said.map(([label, list]) => [el('h4', { text: label }), el('ul', { class: 'p-list' }, list.map((text) => el('li', { text })))])) : null,
    sequence.mappings.length ? fold(`${id}-mapping`, sequence.mapping_status === 'resolved' ? 'Technique' : 'Proposed technique, not accepted', sequence.mappings.map((mapping) => mappingBlock(mapping, sequence))) : null,
    sequence.pending_sync ? el('p', { class: 'row-line', text: "The newest change isn't in the saved versions yet." }) : null,
    fold(`${id}-versions`, `Saved versions (${sequence.revision})`, versions.length ? [versionList(versions, names),
      missing > 0 ? el('p', { class: 'row-line', text: `${missing} older ${missing === 1 ? "version isn't" : "versions aren't"} shown here.` }) : null] : el('p', { class: 'row-line', text: read.history_page.truncated ? `Only the newest ${read.history_page.returned} saved versions ${caseId ? 'for this case' : 'in the lab'} are loaded here, and none are from this one.${!caseId && sequence.linked_case_ids.length ? ' Its case may show them.' : ''}` : "Saved versions weren't included in this answer." })),
    fold(`${id}-names`, 'What joins them', el('dl', { class: 'facts' },
      el('dt', { text: 'Organization' }), el('dd', { text: sequence.org_id }),
      Object.entries(sequence.identity).map(([key, value]) => [el('dt', { text: capitalize(plainText(key.replace(/_ref$/, ''))) }), el('dd', { class: 'mono', text: value })]),
      el('dt', { text: 'Sequence ID' }), el('dd', { class: 'mono', text: id }))));
}

// A failed or unreadable answer is null, which is never drawn as "none".
function sequencesOf(result) {
  const data = result && result.ok ? result.data : null;
  return data && Array.isArray(data.sequences) && Array.isArray(data.history) && data.observation_scope && data.counts && data.page && data.history_page ? data : null;
}

function coverageOf(result) {
  const data = result && result.ok ? result.data : null;
  return data && Array.isArray(data.views) && data.views.length && data.views.every((view) => view.counts && Array.isArray(view.tactics)) ? data : null;
}

const quietRead = (path) => api(path, { quiet: true }).catch(() => ({ ok: false, status: 0, data: null }));
const STANDING_ORDER = ['withdrawn', 'split', 'counted', 'unread', 'unlinked', 'unresolved', 'none'];

function byStanding(sequences, coverage) {
  const rank = (sequence) => STANDING_ORDER.indexOf(sequenceStanding(sequence, coverage).kind);
  return [...sequences].sort((a, b) => rank(a) - rank(b));
}

const SEQUENCE_PAGE = 25;
const SEQUENCE_MOST = 100;

// Follows the server's pages until `enough` or the end. A page that fails keeps the ones
// before it and marks the list broken, so a short list is never taken for the whole one.
async function readSequences({ caseId = null, limit = SEQUENCE_MOST, enough = () => false } = {}) {
  let read = null;
  let cursor = null;
  do {
    const query = new URLSearchParams({ limit: String(limit) });
    if (caseId) query.set('case_id', caseId);
    if (cursor) query.set('cursor', cursor);
    const answer = sequencesOf(await quietRead(`/api/v1/p19/sequences?${query}`));
    if (!answer) return read ? { ...read, more: true, broken: true } : null;
    const { page } = answer;
    const seen = new Set(read ? read.sequences.map((sequence) => sequence.sequence_id) : []);
    const fresh = answer.sequences.filter((sequence) => !seen.has(sequence.sequence_id));
    const stuck = page.truncated && (!page.next_cursor || !fresh.length);
    read = { ...answer, sequences: [...(read ? read.sequences : []), ...fresh], pages: [...(read ? read.pages : []), fresh], more: page.truncated, broken: stuck };
    cursor = page.truncated && !stuck ? page.next_cursor : null;
  } while (cursor && !enough(read));
  return read;
}

const holds = (read, id) => read.sequences.some((sequence) => sequence.sequence_id === id);

const CONNECTED_UNREAD = "Connected records couldn't be loaded, so this page can't say whether anything changed. Refresh to try again.";

const PART_UNREAD = "Some connected records couldn't be loaded, so there may be more than this. Refresh to try again.";

// Holds the room the last answer took, so a refresh doesn't move the page.
function connectedPlace(part, caseId) {
  const old = document.getElementById(`connected-${part}`);
  const box = el('div', { id: `connected-${part}`, class: 'stack', dataset: { case: caseId } }, section('Connected records', 'Loading', el('p', { class: 'empty', role: 'status', text: 'Loading connected records...' })));
  if (old && old.dataset.case === caseId && old.offsetHeight) box.style.minHeight = `${old.offsetHeight}px`;
  return box;
}

function fillConnected(page, item, connected) {
  if (!page.isConnected) return false;
  const { focus } = place() || {};
  page.querySelector('#case-timeline').connect(() => {
    for (const [part, body] of [['summary', connectedSummary(item, connected)], ['evidence', connectedSection(item, connected)]]) {
      const box = page.querySelector(`#connected-${part}`);
      box.style.minHeight = '';
      box.hidden = !body;
      box.replaceChildren(...(body ? [body] : []));
      // The control in use was redrawn with the rest.
      if (focus && document.activeElement === document.body) restoreFocus(box, { key: focus, caret: null });
    }
  });
  return true;
}

const SUMMARY_MOST = 5;

// Said on Summary only when there is something to say, so a withdrawal can't hide behind a tab.
function connectedSummary(item, { sequences: read, coverage }) {
  if (!read) return section('Connected records', 'Unknown', el('p', { class: 'empty', text: CONNECTED_UNREAD }));
  const list = byStanding(read.sequences, coverage);
  if (!list.length) return null;
  return section('Connected records', null, [list.slice(0, SUMMARY_MOST).map((sequence) => {
    const standing = sequenceStanding(sequence, coverage);
    const why = sequence.contradictions[0];
    const rule = agentRuleFacts(sequence);
    return row([el('p', { class: 'row-title', text: sequence.title }), rule ? el('p', { text: rule.lead }) : null, el('p', { class: 'row-line', text: why ? why.detail : standing.text }),
      el('button', { id: `see-sequence-${sequence.sequence_id}`, class: 'link seq-link', type: 'button', text: 'See the records in order', 'aria-label': `See the records in order: ${sequence.title}`,
        onclick: () => { showSequence(sequence.sequence_id); } }),
      sequence.reversal_provenance ? el('p', {}, recordLink(sequence, sequence.reversal_provenance.reversal_ref, `reversing-summary-${sequence.sequence_id}`, 'Open the record that ended it')) : null],
    el('span', { class: `pill ${standing.tone}`, text: standing.label }));
  }), list.length > SUMMARY_MOST ? row(el('button', { id: 'see-more-sequences', class: 'link seq-link', type: 'button', text: `See ${list.length - SUMMARY_MOST} more in Evidence`, onclick: () => { showSequence(list[SUMMARY_MOST].sequence_id); } })) : null,
  read.broken ? el('p', { class: 'row-note warn-text', text: PART_UNREAD }) : null]);
}

function connectedSection(item, { sequences: read, coverage, names }) {
  if (!read) return section('Connected records', 'Unknown', el('p', { class: 'empty', text: CONNECTED_UNREAD }));
  const list = byStanding(read.sequences, coverage);
  return section('Connected records', read.broken ? `${list.length} of ${read.page.total} loaded` : list.length ? `${list.length} found` : 'None found', list.length
    ? [read.broken ? el('p', { class: 'row-note warn-text', text: PART_UNREAD }) : null,
      list.map((sequence) => sequenceCard(sequence, { read, coverage, names, caseId: item.case_id, caseRefs: item.evidence_refs, open: list.length === 1 }))]
    : el('p', { class: 'empty', text: "No connected records include this case's evidence." }));
}

function showSequence(id) {
  const card = document.getElementById(`sequence-${id}`);
  if (card) showEntry(card);
  return Boolean(card);
}

function sequenceLink(id, spot, text = 'See the records in order') {
  return el('a', { id: `sequence-link-${spot}`, class: 'state-link', href: `#/coverage?sequence=${encodeURIComponent(id)}`, text,
    onclick: (event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.button && showSequence(id)) event.preventDefault(); } });
}

const FRAMEWORK_NAMES = { atlas: 'MITRE ATLAS', 'attack-enterprise': 'MITRE ATT&CK Enterprise' };

// The server's four states, in its own words.
const COVERAGE_STATE_LABELS = {
  observed_and_detected: 'Observed and detected',
  telemetry_present_no_detection: 'Telemetry present, no detection',
  not_observable_in_lab: 'Not observable in lab',
  no_evidence_yet: 'No evidence yet',
};

// not_observable_in_lab keeps the server's reason, which names the missing source.
const COVERAGE_STATE_REASONS = {
  observed_and_detected: 'Detections are linked to investigation cases.',
  telemetry_present_no_detection: 'Records are arriving, but nothing is detected for this tactic now.',
  no_evidence_yet: 'No matching activity recorded.',
};

const COVERAGE_BASIS_LABELS = {
  controlled_synthetic_fixture: 'Demo data',
  lab_ingress_observations: 'Lab telemetry',
};

function coverageDetectionBlock(detection) {
  const cited = Array.isArray(detection.citations) ? detection.citations : [];
  const citedText = cited.map((citation) => `${citation.field}=${citation.value} (ref ${citation.evidence_ref})`).join('; ');
  const caseInfo = detection.linked_case || {};
  return el('div', { class: 'coverage-detection' },
    el('p', { class: 'row-title' }, outsideLink(detection.primary_technique)),
    el('p', { class: 'row-sub', text: `${detection.framework} ${detection.release} - tactic ${detection.tactic.id} ${detection.tactic.name}` }),
    detection.evidence_kind === 'multi_record_sequence' ? el('p', { class: 'row-sub' }, 'Found by connecting several records. ', detection.sequence_id ? sequenceLink(detection.sequence_id, `detection-${detection.framework}-${detection.tactic.id}-${detection.sequence_id}`) : null) : null,
    detection.rule_id ? el('p', { class: 'row-sub', text: `Rule: ${detection.rule_id}, version ${detection.rule_revision || 'not reported'}` }) : null,
    el('p', { class: 'row-sub', text: `Activity: ${detection.behavior_summary}` }),
    el('p', { class: 'row-sub', text: `Why: ${detection.why}` }),
    el('p', { class: 'row-sub', text: `Matched fields: ${citedText || 'none'}` }),
    el('p', { class: 'row-sub', text: `Source: ${COVERAGE_BASIS_LABELS[detection.evidence_basis] || detection.evidence_basis}` }),
    el('p', { class: 'row-sub' },
      'Case: ',
      el('a', {
        href: `#/cases/${encodeURIComponent(caseInfo.case_id || '')}`,
        text: `${caseInfo.case_id || 'case'} (${caseInfo.status || 'unknown'}, revision ${caseInfo.revision ?? 0})`,
      }),
    ),
    el('pre', { class: 'record', text: JSON.stringify({
      citations: detection.citations,
      observed_fields: detection.observed_fields,
      source_record: detection.source_record,
    }, null, 2) }),
  );
}

const LINK_WORDS = { source: 'Source', required_fields: 'Required fields', rule: 'Rule', occurrence: 'Matching activity', supported_mapping: 'Supported technique', case: 'Linked case' };

// What a detection needs, and which part is missing. Having the parts is not a detection.
function buildabilityBlock(build) {
  const { candidate_technique: technique, producer } = build;
  return el('div', { class: 'coverage-links' },
    el('h4', { text: 'What a detection needs' }),
    el('ul', { class: 'p-list' }, build.links.map((link) => el('li', {},
      el('span', { class: `pill ${link.present ? '' : 'warn'}`, text: link.present ? 'Present' : link.link === build.next_missing_link ? 'Missing, next' : 'Missing' }),
      el('span', {}, el('strong', { text: LINK_WORDS[link.link] || capitalize(plainText(link.link)) }), ` ${link.detail}`)))),
    el('dl', { class: 'facts' },
      el('dt', { text: 'Technique' }), el('dd', {}, outsideLink(technique)),
      el('dt', { text: 'Record needed' }), el('dd', { class: 'mono', text: producer ? `${producer.source} ${producer.operation}${producer.mode === 'prefix' ? '*' : ''}` : 'No source produces it' }),
      el('dt', { text: 'Fields needed' }), el('dd', { class: 'mono', text: build.required_fields.join(', ') || 'None listed' }),
      el('dt', { text: 'Note' }), el('dd', { text: build.note })));
}

function coverageTacticBlock(tactic, framework) {
  const detections = Array.isArray(tactic.detections) ? tactic.detections : [];
  const label = COVERAGE_STATE_LABELS[tactic.state] || tactic.state;
  const detailChildren = [];
  if (detections.length) {
    for (const detection of detections) detailChildren.push(coverageDetectionBlock(detection));
  } else {
    detailChildren.push(el('p', { class: 'row-sub', text: 'No detections for this tactic.' }));
  }
  const telemetry = Array.isArray(tactic.telemetry_sources) ? tactic.telemetry_sources : [];
  if (telemetry.length) {
    detailChildren.push(el('p', {
      class: 'row-sub',
      text: `Telemetry sources: ${telemetry.map((source) => `${source.source} (${source.fields.join(', ')})`).join('; ')}`,
    }));
  }
  if (tactic.buildability) detailChildren.push(buildabilityBlock(tactic.buildability));
  const key = `tactic-${framework}-${tactic.tactic.id}`;
  const shown = openFolds.get(key) === true;
  const detail = el('div', { id: `${key}-detail`, class: 'coverage-detail', hidden: shown ? undefined : 'hidden' }, detailChildren);
  let toggle;
  const onClick = () => {
    const opening = detail.hidden;
    detail.hidden = !opening;
    openFolds.set(key, opening);
    toggle.setAttribute('aria-expanded', String(opening));
  };
  toggle = el('button', {
    id: key, class: 'coverage-tactic-button', type: 'button', 'aria-expanded': String(shown), 'aria-controls': `${key}-detail`,
    title: 'Show detections, cases and what is missing for this tactic',
    onclick: onClick,
  },
  el('span', { class: 'row-title', text: `${tactic.tactic.id} - ${tactic.tactic.name}` }),
  el('span', { class: 'row-sub', text: COVERAGE_STATE_REASONS[tactic.state] || tactic.reason }),
  );
  return el('div', {
    class: 'coverage-tactic', dataset: { tacticId: tactic.tactic.id, state: tactic.state },
  },
  el('div', { class: 'row' },
    el('div', { class: 'row-main' }, toggle),
    el('div', { class: 'row-actions' }, el('span', { class: `pill ${tactic.state === 'observed_and_detected' ? 'ok' : ''}`, text: label })),
  ),
  detail,
  );
}

function coverageFrameworkSection(view) {
  const catalog = view.catalog || {};
  const counts = view.counts || {};
  const detected = Array.isArray(view.observed_and_detected_tactics) ? view.observed_and_detected_tactics : [];
  const observedCount = counts.observed_and_detected || 0;
  const headerMeta = `${observedCount} of ${view.tactic_count} tactics observed and detected`;
  const summary = el('div', { class: 'coverage-summary' },
    el('p', { class: 'row-sub', text: Object.entries(COVERAGE_STATE_LABELS).map(([key, label]) => `${label}: ${counts[key] || 0}`).join(' · ') }),
    el('p', { class: 'row-sub', text: `Detected tactics now: ${detected.length ? detected.join(', ') : 'none'}` }),
    view.current_visibility ? el('p', { class: 'row-sub', text: `Sources its rules use. Visible now: ${view.current_visibility.fresh_sources.join(', ') || 'none'}. Out of date: ${view.current_visibility.stale_sources.join(', ') || 'none'}. Not confirmed: ${view.current_visibility.unknown_sources.join(', ') || 'none'}.` }) : null,
  );
  const tacticBlocks = (Array.isArray(view.tactics) ? view.tactics : []).map((tactic) => coverageTacticBlock(tactic, view.framework));
  const unresolved = Array.isArray(view.unresolved_proposals) ? view.unresolved_proposals : [];
  const unlinked = Array.isArray(view.unlinked_mappings) ? view.unlinked_mappings : [];
  const gapBlocks = [];
  if (unresolved.length) {
    gapBlocks.push(el('p', { class: 'row-title', text: `Unconfirmed mappings (not counted): ${unresolved.length}` }));
    for (const item of unresolved) gapBlocks.push(gapLine(item, `${item.mapping.proposed_technique_id} for ${item.mapping.proposed_tactic_id}`, item.mapping.reason));
  }
  if (unlinked.length) {
    gapBlocks.push(el('p', { class: 'row-title', text: `Mappings without a verified case (not counted): ${unlinked.length}` }));
    for (const item of unlinked) gapBlocks.push(gapLine(item, `${item.mapping.primary_technique.id} for ${item.mapping.tactic.id}`, item.reason));
  }
  const pins = el('div', { class: 'coverage-pins' },
    el('p', { class: 'row-sub', text: `Catalog: ${catalog.name} ${catalog.release} (${catalog.format}) - ${catalog.tactic_count} tactics, ${catalog.technique_count} techniques` }),
    el('p', { class: 'row-sub', text: `Source ${catalog.source_url} - sha256 ${catalog.source_sha256} - commit ${catalog.pin_commit}` }),
    el('p', { class: 'row-sub', text: `Release ${catalog.release_url} - license ${catalog.license_url}` }),
    el('p', { class: 'row-sub', text: catalog.notice }),
  );
  return section(`${catalog.name || view.framework} ${catalog.release || ''}`, headerMeta,
    [summary, ...tacticBlocks, gapBlocks.length ? el('div', { class: 'coverage-summary' }, gapBlocks) : null, rulesBlock(view), pins]);
}

function gapLine(item, what, reason) {
  return el('p', { class: 'row-sub', text: `${what}: ${plainText(reason)}. Activity ${item.behavior_id}.${item.rule_id ? ` Rule ${item.rule_id}, version ${item.rule_revision || 'not reported'}.` : ''}` });
}

// Rules that exist. Kept apart from every count of what was seen.
function rulesBlock(view) {
  const built = view.implemented_capability;
  if (!built) return null;
  return el('div', { class: 'coverage-summary' }, fold(`rules-${view.framework}`, `Rules built (${built.reviewed_single_record_detectors + built.reviewed_sequence_rules})`, [
    el('p', { class: 'row-line', text: `${built.reviewed_single_record_detectors} look at one record. ${built.reviewed_sequence_rules} ${built.reviewed_sequence_rules === 1 ? 'connects' : 'connect'} several records. ${built.note}` }),
    built.sequence_rules.map((rule) => el('dl', { class: 'facts' },
      el('dt', { text: 'Rule' }), el('dd', { class: 'mono', text: `${rule.rule_id}, version ${rule.rule_revision}` }),
      el('dt', { text: 'Technique' }), el('dd', { text: `${rule.technique_id}, tactic ${rule.tactic_id}` }),
      el('dt', { text: 'Sources' }), el('dd', { text: rule.sources.join(', ') }),
      el('dt', { text: 'Looks for' }), el('dd', { text: rule.summary }),
      el('dt', { text: 'Leaves alone' }), el('dd', { text: rule.contrasting_example })))]));
}

const HISTORY_MOST = 100;

// Coverage history is read from the lab's newest saved versions, and only the other answer
// says when there are more of those. Without it, older versions may be missing.
function historyCut(coverage, read) {
  return !read || read.history_page.truncated || coverage.coverage_history.length >= HISTORY_MOST;
}

// One entry per sequence that ever had a supported technique, newest version first.
// A withdrawal can be read before it is saved, for example after another release was
// running. The sequence's own state then decides, not its last saved version.
function receiptGroups(coverage, read) {
  const groups = new Map();
  for (const entry of coverage.coverage_history || []) {
    const key = `${entry.framework}|${entry.tactic_id}|${entry.sequence_id}`;
    groups.set(key, [...(groups.get(key) || []), entry]);
  }
  return [...groups.values()].map((entries) => {
    const list = [...entries].sort((a, b) => b.revision - a.revision);
    const sequence = read ? read.sequences.find((entry) => entry.sequence_id === list[0].sequence_id) || null : null;
    const unsaved = Boolean(sequence && sequence.pending_sync && sequence.state !== list[0].state);
    const state = unsaved ? sequence.state : list[0].state;
    return { ...list[0], state, unsaved, sequence, entries: list, ended: state !== 'correlated', past: everCounted(list, historyCut(coverage, read)) };
  }).sort((a, b) => Number(b.ended) - Number(a.ended));
}

function coverageOverview(coverage, read) {
  const groups = Array.isArray(coverage.coverage_history) ? receiptGroups(coverage, read) : null;
  return section('At a glance', null, coverage.views.map((view) => {
    const now = view.counts.observed_and_detected;
    const { minimum_target: target, implemented_capability: built } = view;
    const ended = groups ? groups.filter((group) => group.framework === view.framework && group.ended) : null;
    const past = ended ? [['counted', 'had counted'], ['never', 'never counted'], ['unknown', 'unknown']].map(([kind, words]) => [ended.filter((group) => group.past.kind === kind).length, words]).filter(([count]) => count).map((part) => part.join(' ')).join(', ') : '';
    const fact = (name, value, note) => el('div', { class: 'glance-fact', dataset: { fact: name } }, el('dt', { text: name }), el('dd', {}, el('strong', { text: value }), el('span', { class: 'row-sub', text: note })));
    return el('div', { class: 'glance', dataset: { framework: view.framework } }, el('h3', { text: `${FRAMEWORK_NAMES[view.framework] || view.framework} ${view.catalog ? view.catalog.release : ''}` }),
      el('dl', {},
        fact('Detected now', `${now} of ${view.tactic_count} tactics`, target === null || target === undefined ? 'No target is set.' : now >= target ? `Target of ${target} met.` : `Target is ${target}. ${target - now} more needed.`),
        fact('Withdrawn', ended === null ? 'Not reported' : String(ended.length), ended === null ? 'This answer has no history.' : past ? `Not counted now. ${past}.` : historyCut(coverage, read) ? 'None in the newest saved versions.' : 'None in the saved history.'),
        fact('Rules built', built ? String(built.reviewed_single_record_detectors + built.reviewed_sequence_rules) : 'Not reported', 'A rule is not a detection.')));
  }));
}

function changesSection(coverage, read, names) {
  if (!Array.isArray(coverage.coverage_history)) return section('What changed', 'Unknown', el('p', { class: 'empty', text: 'This answer has no detection history.' }));
  const groups = receiptGroups(coverage, read);
  if (!groups.length) return section('What changed', 'No history', el('p', { class: 'empty', text: historyCut(coverage, read) ? 'No detection in the newest saved versions. Older ones are not loaded here.' : 'No detection history yet.' }));
  return section('What changed', `${groups.filter((group) => group.ended).length} withdrawn`, [groups.map((group) => {
    const view = coverage.views.find((entry) => entry.framework === group.framework);
    const tactic = view ? view.tactics.find((entry) => entry.tactic.id === group.tactic_id) : null;
    const { sequence } = group;
    // A saved version carries the same facts, for one that isn't on a loaded page.
    const known = sequence || (read && read.history.find((entry) => entry.sequence_id === group.sequence_id && entry.revision === group.revision)) || null;
    const stale = sequence && readsDisagree(sequence, coverage);
    const counted = countedNow(group.sequence_id, coverage);
    const key = `${group.framework}-${group.tactic_id}-${group.sequence_id}`;
    return el('div', { class: 'sequence', dataset: { change: group.state } },
      el('div', { class: 'seq-head' }, el('h3', { text: `${group.tactic_id} ${tactic ? tactic.tactic.name : ''}`.trim() }), el('span', { class: `pill ${group.ended ? 'warn' : counted ? 'ok' : ''}`, text: group.ended ? STATE_WORDS[group.state] : counted ? 'Detected now' : 'Not counted' })),
      group.ended ? [
        el('p', { text: `${group.unsaved ? `${STATE_WORDS[group.state]}. This change isn't in the saved versions yet.` : `${STATE_WORDS[group.state]} ${formatTime(group.recorded_at)}.`} It doesn't count now. ${group.past.text}` }),
        stale ? el('p', { class: 'warn-text', text: UNMATCHED_READS }) : known ? reversalBlock(known, `change-${key}`) : el('p', { class: 'warn-text', text: "The reason couldn't be loaded. Refresh to try again." }),
      ] : el('p', { text: counted ? 'Its case holds every record it needs.' : group.qualification === 'qualified' ? `Version ${group.revision} counted when it was saved, but coverage doesn't count it now.` : group.reported ? "Its case doesn't hold every record it needs." : 'No case holds these records yet.' }),
      known ? sequenceLink(group.sequence_id, `change-${key}`) : null,
      fold(`receipts-${key}`, `Saved versions (${group.entries.length})`, versionList(group.entries, names)));
  }), historyCut(coverage, read) ? el('p', { class: 'row-note', text: 'This comes from the newest saved versions. Older history may be missing here.' }) : null]);
}

// "Visible" is the server's own verdict. Records kept from before never make a source visible.
function visibilityWords(entry) {
  const failed = entry.last_failure_at && !(Date.parse(entry.last_read_at) >= Date.parse(entry.last_failure_at));
  if (entry.currently_visible && entry.state === 'fresh') return readLimits(entry).kind === 'missing' ? ['Visible in part', 'warn'] : ['Visible now', 'ok'];
  if (entry.state === 'stale') return [failed ? 'Out of date, last try failed' : 'Out of date', 'warn'];
  if (failed) return ['Last try failed', 'warn'];
  return ['Not confirmed', 'warn'];
}

// No stored records is not the same as no activity, and the reason differs.
function storedWords(entry) {
  const count = entry.historical_observed_records;
  if (count) return `${count} ${count === 1 ? 'record' : 'records'} kept from earlier reads.`;
  const { kind } = readLimits(entry);
  return `No records stored. ${{ '': 'No good read is recorded, so activity is unknown.', missing: "A log was unavailable, so this doesn't show that nothing happened.",
    partial: "The last good read leaves things out, so this doesn't show that nothing happened." }[kind] || "The last good read worked. Anything it didn't report isn't known here."}`;
}

function coverageSources(coverage) {
  const list = coverage.source_visibility;
  if (!Array.isArray(list)) return section('Sources', 'Unknown', el('p', { class: 'empty', text: "This answer doesn't say which sources are visible." }));
  if (!list.length) return section('Sources', 'None', el('p', { class: 'empty', text: 'No sources are set up.' }));
  const visible = list.filter((entry) => entry.currently_visible && entry.state === 'fresh');
  const minutes = Math.round(list[0].stale_after_seconds / 60);
  return section('Sources', `${visible.length} of ${list.length} visible now`, [
    el('p', { class: 'row-note', text: `${coverage.visibility_note || ''} A source counts as visible for ${minutes} minutes after a good read. Visible doesn't mean complete.`.trim() }),
    [...list].sort((a, b) => Number(visible.includes(b)) - Number(visible.includes(a))).map((entry) => {
      const [word, tone] = visibilityWords(entry);
      return el('div', { class: 'row source-row', dataset: { source: entry.source } }, el('div', { class: 'row-main' },
        el('p', { class: 'row-title', text: entry.source }),
        el('p', { class: 'row-line', text: `Last good read: ${entry.last_read_at ? whenAgo(entry.last_read_at) : 'none recorded'}.` }),
        entry.last_failure_at ? el('p', { class: 'row-line', text: `Last failed try: ${whenAgo(entry.last_failure_at)}, because ${FAILURE_WORDS[entry.last_failure_reason] || "of a reason this page doesn't know"}.` }) : null,
        el('p', { class: 'row-sub', text: storedWords(entry) }),
        limitsList(entry)),
      el('div', { class: 'row-actions' }, el('span', { class: `pill ${tone}`, text: word })));
    })]);
}

function connectedList(read, coverage, names, linked = null) {
  if (!read) return section('Connected records', 'Unknown', el('p', { class: 'empty', text: "Connected records couldn't be loaded. Refresh to try again." }));
  const { controlled_example_records_excluded: examples, fixture_or_replay_records_excluded: replays } = read.observation_scope;
  const { total } = read.page;
  const shown = read.sequences.length;
  const card = (sequence) => sequenceCard(sequence, { read, coverage, names });
  // The totals cover every page, so a withdrawal further down is still announced.
  const ended = read.counts.withdrawn - read.sequences.filter((sequence) => sequence.state === 'withdrawn').length;
  const further = ended > 0 ? ` ${ended} of them ${ended === 1 ? 'is' : 'are'} withdrawn.` : '';
  return section('Connected records', read.more ? `${shown} of ${total} loaded` : `${shown} found`, [
    el('p', { class: 'row-note', text: `Records that name the same request, agent, work item or payment. Left out: ${examples} controlled ${examples === 1 ? 'example' : 'examples'} and ${replays} demo or replay ${replays === 1 ? 'record' : 'records'}.` }),
    linked && !holds(read, linked.sequence_id) ? [el('p', { class: 'row-note', text: 'From the link you opened:' }), card(linked)] : null,
    // Sorted within each page, so loading more never moves what is already being read.
    shown ? read.pages.map((page) => byStanding(page, coverage).map(card)) : el('p', { class: 'empty', text: 'No connected records yet.' }),
    read.more ? el('div', { class: 'inline-form' },
      el('p', { class: read.broken ? 'warn-text' : 'row-sub', role: 'status', text: read.broken ? `The next ones couldn't be loaded. ${Math.max(total - shown, 0)} not shown.${further}` : `${total - shown} more.${further}` }),
      el('button', { id: 'connected-more', class: 'button secondary', type: 'button', text: read.broken ? 'Try again' : `Show ${Math.min(SEQUENCE_PAGE, total - shown)} more`,
        onclick: (event) => { event.currentTarget.disabled = true; Object.assign(state.connectedList, { pages: read.pages.length + 1, grew: true }); void rerender(); } })) : null]);
}

// A detection that counted when saved but doesn't count now may have an unsaved change.
// Those, and one opened from a link, are looked up even when their page isn't loaded.
function sequencesToFind(coverage, read, pinned) {
  const groups = coverage && Array.isArray(coverage.coverage_history) ? coverage.coverage_history : [];
  const changed = groups.filter((entry) => entry.current && entry.state === 'correlated' && entry.qualification !== 'unqualified' && !countedNow(entry.sequence_id, coverage)).map((entry) => entry.sequence_id);
  return [...new Set([...(pinned ? [pinned] : []), ...changed])].filter((id) => !holds(read, id));
}

async function renderCoverageView(token) {
  const { sequence: wanted } = parseHash();
  // Refresh keeps the pages already loaded. Coming back from another page starts again.
  if (!state.connectedList || !document.querySelector('#view .coverage')) state.connectedList = { pages: 1, pinned: null, grew: false };
  const list = state.connectedList;
  if (wanted) list.pinned = wanted;
  const [result, read, membersResult] = await Promise.all([quietRead('/api/v1/coverage'),
    readSequences({ limit: SEQUENCE_PAGE, enough: (so) => so.pages.length >= list.pages }), quietRead('/api/v1/members')]);
  if (token !== state.renderToken) return null;
  // The session ended. This read shows the sign-in page.
  if (result.status === 401) { await api('/api/v1/coverage'); return null; }
  const data = coverageOf(result);
  const find = read && read.more ? sequencesToFind(data, read, list.pinned) : [];
  const search = find.length ? await readSequences({ enough: (so) => find.every((id) => holds(so, id)) }) : null;
  if (token !== state.renderToken) return null;
  const extra = search ? search.sequences.filter((sequence) => find.includes(sequence.sequence_id)) : [];
  const known = read ? { ...read, sequences: [...read.sequences, ...extra] } : null;
  const linked = extra.find((sequence) => sequence.sequence_id === list.pinned) || null;
  const searched = Boolean(read) && (find.length ? Boolean(search) && !search.broken : !read.broken);
  const names = membersResult.ok && membersResult.data && Array.isArray(membersResult.data.members)
    ? Object.fromEntries(membersResult.data.members.map((member) => [member.principal_id, member.display_name])) : {};
  const heading = el('div', { class: 'heading' },
    el('h1', { text: 'Detection coverage' }),
    el('p', { text: 'What ARES detects now, what was withdrawn, and which sources it can see.' }),
  );
  const show = (...body) => ({ failed: !data, node: el('div', { class: 'stack coverage' }, heading, body),
    late: () => {
      if (list.grew) {
        list.grew = false;
        const next = read && read.pages.length >= list.pages ? byStanding(read.pages.at(-1), data)[0] : null;
        if (next) showSequence(next.sequence_id);
      }
      if (!wanted) return;
      savePlace({}, '#/coverage');
      if (!showSequence(wanted)) setNotice(searched ? "Those connected records aren't in this list any more." : "Those connected records couldn't be loaded. Refresh to try again.", 'info');
    } });
  // Old coverage could pass for current coverage, so a failed read shows none.
  if (!data) {
    state.loadedAt = null;
    return show(section('Coverage', 'Unavailable', el('p', { class: 'empty', text: `${errorMessage(result, "Coverage couldn't be loaded.")} Nothing here is a count of zero. Refresh to try again.` })),
      connectedList(read, null, names, linked));
  }
  const basis = COVERAGE_BASIS_LABELS[data.evidence_basis] || data.evidence_basis;
  const scope = data.observation_scope;
  const scopeText = scope
    ? ` Records analyzed: ${scope.normal_ingress_records}. Left out: ${scope.fixture_records_excluded} demo, ${scope.legacy_simulation_replay_records_excluded} simulation replay, ${scope.controlled_example_records_excluded || 0} controlled example.`
    : '';
  return show(
    el('p', { class: 'notice', text: `Source: ${basis}.${scopeText} A tactic counts only when its detection is linked to a case. Tests run outside this lab are never counted here.` }),
    known && known.sequences.some((sequence) => readsDisagree(sequence, data)) ? el('p', { class: 'notice warn', text: UNMATCHED_READS }) : null,
    coverageOverview(data, known), changesSection(data, known, names), coverageSources(data), connectedList(read, data, names, linked),
    data.views.map((view) => coverageFrameworkSection(view)));
}

function markLoaded(failed) {
  const label = document.getElementById('loaded');
  if (!failed) state.loadedAt = serverNow();
  const at = state.loadedAt ? `${new Date(state.loadedAt).toISOString().slice(11, 19)} UTC` : null;
  label.classList.toggle('failed', Boolean(failed));
  label.textContent = failed
    ? (at ? `Couldn't refresh. Showing data loaded ${at}.` : "Couldn't load this page.")
    : `Loaded ${at}`;
}

function typingPlace(view, node = document.activeElement) {
  const key = view.contains(node) ? focusKey(node) : null;
  const caret = key && typeof node.selectionStart === 'number' ? [node.selectionStart, node.selectionEnd] : null;
  return { key, caret };
}

// A text box remembers its selection while another control has the keyboard, but the
// box drawn in its place doesn't. This hands each selection on without moving focus.
// A box whose text changed is left alone, because the same positions would mark other words.
function keepSelections(root) {
  const saved = [...root.querySelectorAll('textarea, input')].filter((node) => typeof node.selectionStart === 'number' && focusKey(node))
    .map((node) => ({ key: focusKey(node), value: node.value, range: [node.selectionStart, node.selectionEnd, node.selectionDirection] }));
  return () => {
    for (const { key, value, range } of saved) {
      const node = root.querySelector(key);
      if (node && node.value === value && (node.selectionStart !== range[0] || node.selectionEnd !== range[1])) node.setSelectionRange(...range);
    }
  };
}

function restoreFocus(view, { key, caret }) {
  const node = key ? view.querySelector(key) : null;
  if (!node) return false;
  node.focus({ preventScroll: true });
  if (document.activeElement !== node) return false;
  // Coming back to a control is still using it, even before the next key.
  used = key;
  if (caret) try { node.setSelectionRange(...caret); } catch { /* Not a text control. */ }
  return true;
}

// A slow list keeps the old rows on screen, so mark them as the old ones.
function showSwitching(route) {
  const view = document.getElementById('view');
  const shown = state.queue || state.hunt;
  const moving = Boolean(route && shown && (route.view !== shown.view || (state.hunt && scopeKey(route) !== scopeKey(shown))));
  const tab = moving ? document.getElementById(`${state.hunt ? 'hunt' : 'filter'}-${route.view}`) : null;
  view.classList.toggle('switching', moving);
  for (const node of view.querySelectorAll('.q-tab.pending')) node.classList.remove('pending');
  if (tab) tab.classList.add('pending');
  if (moving) document.getElementById('loaded').textContent = state.hunt && scopeKey(route) !== scopeKey(shown) ? 'Searching...' : `Loading ${tab ? tab.firstChild.textContent : 'list'}...`;
}

// Redrawing the page you are on keeps its content on screen until the new
// content is ready, then puts scroll, focus and caret back.
async function rerender() {
  if (!state.me) {
    renderSignedOut();
    return;
  }
  renderShell();
  if (!state.status.at || Date.now() - state.status.at > 5000) void readStatus();
  const token = ++state.renderToken;
  const route = parseHash();
  const view = document.getElementById('view');
  const main = document.getElementById('main');
  const page = `${route.name}|${route.id || ''}`;
  const same = view.dataset.page === page && !view.dataset.failed;
  // Opening a case shows its news. Coming back to it or refreshing does not
  // count, because the reader may be further down the page.
  const opened = route.name === 'case' && (place() || {}).y === undefined;
  setActiveNav(route);
  view.setAttribute('aria-busy', 'true');
  main.classList.toggle('full', ['queue', 'search'].includes(route.name));
  if (!same) {
    state.queue = null;
    state.hunt = null;
    state.loadedAt = null;
    delete view.dataset.failed;
    view.dataset.page = page;
    view.replaceChildren(el('p', { class: 'empty', text: 'Loading...' }));
    document.getElementById('loaded').textContent = 'Loading';
  }
  const newSearch = same && state.hunt && scopeKey(state.hunt) !== scopeKey(route);
  if (newSearch && ['last', 'from', 'to'].some((key) => state.hunt[key] !== route[key])) state.huntTimes = null;
  // A search run again starts at the top.
  const again = (place() || {}).pin === null;
  showSwitching(same ? route : null);
  try {
    let node = null;
    if (route.name === 'shift') node = await renderShiftView(token);
    else if (route.name === 'queue') node = await renderQueueView(token);
    else if (route.name === 'case') node = await renderCaseView(token);
    else if (route.name === 'conversation') node = await renderConversationView(token);
    else if (route.name === 'actions') node = await renderActionsView(token);
    else if (route.name === 'authority') node = await renderAuthorityView(token);
    else if (route.name === 'search') node = await renderSearchView(token);
    else if (route.name === 'coverage') node = await renderCoverageView(token);
    else if (route.name === 'handoffs') node = await renderHandoffsView(token);
    else if (route.name === 'members') node = await renderMembersView(token);
    else if (route.name === 'profile') node = renderProfile();
    if (!node || token !== state.renderToken) return;
    const here = place() || {};
    const list = view.querySelector('.q-rows');
    // Read now, because a record can be picked while this loads.
    const recovering = Boolean(same && !newSearch && state.hunt && (state.hunt.problem || state.hunt.resuming));
    const typing = same ? typingPlace(view) : { key: here.focus || null, caret: here.caret || null };
    const y = again ? 0 : same && !newSearch && !recovering ? window.scrollY : here.y || 0;
    const listY = again ? 0 : same && !newSearch && !recovering && list && here.listY !== 0 ? list.scrollTop : here.listY || 0;
    const mark = same && route.name === 'case' ? readingMark(view) : null;
    const reselect = same ? keepSelections(view) : null;
    view.replaceChildren(node.node || node);
    if (reselect) reselect();
    showSwitching(null);
    dropResult('search');
    if (newSearch && !hasResults()) setNotice(null);
    showedNews(route, opened);
    if (view.querySelector('.q-rows')) view.querySelector('.q-rows').scrollTop = listY;
    if (node.after) node.after();
    const focused = restoreFocus(view, typing) || Boolean((newSearch || recovering) && (restoreFocus(view, { key: here.focus, caret: null }) || restoreFocus(view, { key: '#hunt-about', caret: null })));
    // The preview loads after the list, so its link may not be back yet.
    const onRow = !same && !focused && typing.key && route.name === 'queue' && focusSelectedRow();
    if (!same && !focused && !onRow && state.arrived) {
      const title = view.querySelector('h1');
      if (title) { title.tabIndex = -1; title.focus({ preventScroll: true }); }
    }
    state.arrived = true;
    window.scrollTo(0, y);
    const marked = mark ? view.querySelector(mark.key) : null;
    if (marked) window.scrollBy(0, marked.getBoundingClientRect().top - mark.top);
    if (node.late) node.late();
    markLoaded(Boolean(node.failed));
  } catch (error) {
    if (token !== state.renderToken) return;
    markLoaded(true);
    if (same) {
      showSwitching(null);
      // Keep the address in step with the list that is still on screen.
      if (state.queue) savePlace({}, queueHash(state.queue.view, state.queue.selected));
      if (state.hunt) {
        // A failed search keeps its address, so Refresh tries it again.
        if (newSearch) {
          const text = `That search didn't load. You're still looking at ${state.hunt.q === route.q ? 'the list from before that change' : state.hunt.q ? `results for "${state.hunt.q}"` : 'the newest records'}. Refresh to try again.`;
          if (hasResults()) noteResult('search', text, 'warn'); else {
            setNotice(text, 'error');
            document.getElementById('notice').dataset.about = 'search';
          }
        } else {
          const rows = view.querySelector('.q-rows');
          savePlace(state.hunt.resuming ? {} : { y: window.scrollY, listY: rows ? rows.scrollTop : 0 }, searchHash(state.hunt));
          keepPages(state.hunt);
        }
      }
      return;
    }
    view.dataset.failed = 'true';
    view.replaceChildren(section('Unavailable', null,
      el('p', { class: 'empty', text: error instanceof TypeError || !(error instanceof Error) ? "This page couldn't be loaded. Check your connection, then refresh." : error.message }),
    ));
  } finally {
    if (token === state.renderToken) view.removeAttribute('aria-busy');
  }
}

// On a small screen the navigation opens over the page.
function openMenu(open) {
  document.getElementById('app').classList.toggle('menu-open', open);
  document.getElementById('menu').setAttribute('aria-expanded', String(open));
  if (open) document.querySelector('#rail .rail-nav a').focus();
}

function closeMenus() {
  openMenu(false);
  document.getElementById('account').open = false;
  if (!document.getElementById('pause-panel').hidden) togglePause(false, false);
}

async function boot() {
  history.scrollRestoration = 'manual';
  state.lastHash = window.location.hash;
  watchPlace();
  window.addEventListener('hashchange', () => {
    enterHistoryEntry();
    state.caseEvidence = null;
    state.resolving = false;
    state.renderToken += 1;
    setNotice(null);
    if (state.overlay) closeConversationOverlay(false);
    state.inspect = null;
    closeMenus();
    void rerender();
  });
  let spaceHeld = false;
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.getElementById('pause-panel').hidden) { event.preventDefault(); togglePause(false); return; }
    if (event.key === 'Escape' && document.getElementById('app').classList.contains('menu-open')) { openMenu(false); document.getElementById('menu').focus(); return; }
    if (event.key === 'Escape' && state.overlay) {
      event.preventDefault();
      closeConversationOverlay(true);
      return;
    }
    if (event.isComposing) return;
    if (event.code === 'Space' && !isEditableTarget(event.target)) {
      spaceHeld = true;
      return;
    }
    if ((event.key === '/' || event.code === 'Slash') && spaceHeld && !isEditableTarget(event.target)) {
      event.preventDefault();
      spaceHeld = false;
      openConversationOverlay(currentCaseId());
    }
  });
  window.addEventListener('keyup', (event) => {
    if (event.code === 'Space') spaceHeld = false;
  });
  window.addEventListener('blur', () => { spaceHeld = false; });
  window.addEventListener('resize', () => { if (document.getElementById('queue') && document.getElementById('queue-divider')) fitList(); });
  // The browser scrolls a text box only until some of it is on screen, which can leave the
  // words behind the tabs. This brings the box out, using the offset the page already sets.
  // A box too tall to fit is left to the browser, which follows the cursor.
  const showBox = (node) => { if (inBox(node) && document.activeElement === node && node.offsetHeight < window.innerHeight - 160) node.scrollIntoView({ block: 'nearest' }); };
  document.addEventListener('keyup', (event) => { if (event.key === 'Tab') showBox(event.target); });
  // On a Mac, Home, End and the Page keys only slide the page. That is left alone until the
  // cursor moves. If it moves during the slide, the box is brought back when the slide stops.
  // Any other scroll is the reader's own and is never pulled back.
  const SLIDE_MS = 1000;
  let slidAt = -Infinity;
  let wroteAt = -Infinity;
  const keepBox = (node) => {
    if (performance.now() - slidAt < SLIDE_MS) wroteAt = performance.now();
    requestAnimationFrame(() => { showBox(node); });
  };
  document.addEventListener('input', (event) => { keepBox(event.target); });
  document.addEventListener('keydown', (event) => {
    const node = event.target;
    if (!/^(Arrow|Home|End|Page)/.test(event.key) || !inBox(node)) return;
    if (!event.key.startsWith('Arrow')) slidAt = performance.now();
    const [start, end] = [node.selectionStart, node.selectionEnd];
    requestAnimationFrame(() => { if (node.selectionStart !== start || node.selectionEnd !== end) keepBox(node); });
  });
  for (const kind of ['wheel', 'pointerdown', 'touchmove']) document.addEventListener(kind, () => { slidAt = -Infinity; wroteAt = -Infinity; }, { capture: true, passive: true });
  document.addEventListener('scrollend', () => { if (performance.now() - wroteAt < SLIDE_MS) showBox(document.activeElement); });
  document.getElementById('refresh').addEventListener('click', refreshAll);
  document.getElementById('pause-toggle').addEventListener('click', () => { togglePause(document.getElementById('pause-panel').hidden); });
  document.getElementById('menu').addEventListener('click', () => { openMenu(!document.getElementById('app').classList.contains('menu-open')); });
  document.getElementById('top-search').addEventListener('submit', (event) => {
    event.preventDefault();
    const box = document.getElementById('top-search-text');
    const q = box.value.trim();
    if (!q) { box.focus(); return; }
    box.value = '';
    window.location.hash = searchHash({ q });
  });
  document.addEventListener('pointerdown', (event) => {
    const pause = document.getElementById('pause-panel');
    if (!pause.hidden && !pause.contains(event.target) && event.target.id !== 'pause-toggle') togglePause(false, false);
    const account = document.getElementById('account');
    if (account.open && !account.contains(event.target)) account.open = false;
    if (!document.getElementById('rail').contains(event.target) && event.target.id !== 'menu') openMenu(false);
  });
  setInterval(() => { paintClock(); void keepAuthority(); }, 1000);
  document.getElementById('sign-out').addEventListener('click', confirmSignOut);
  watchArrivals();
  // Coming back to Search from another page returns to the last search.
  document.querySelector('.rail a[data-nav="search"]').addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button || !state.lastSearch || parseHash().name === 'search') return;
    event.preventDefault();
    window.location.hash = state.lastSearch;
  });
  const toggle = document.getElementById('conversation-toggle');
  if (toggle) {
    toggle.addEventListener('click', (event) => {
      openConversationOverlay(currentCaseId(), event.currentTarget);
    });
  }
  const result = await api('/api/v1/me');
  if (!result.ok || !result.data) {
    renderSignedOut();
    return;
  }
  state.me = result.data;
  state.lastMe = result.data;
  dropOthersDrafts();
  renderShell();
  await startVisit();
  void checkArrivals();
  await rerender();
}

boot().catch(() => {
  renderSignedOut();
});
