// ARES hosted console. Real same-origin API only; no fixture data and no
// client-side principal or role selection. Every read and write carries the
// host-only session cookie and the server enforces membership and role.
'use strict';

const state = {
  me: null,
  renderToken: 0,
  queueView: 'open',
  searchQuery: '',
  caseEvidence: null,
  caseDrafts: [],
  resolving: false,
  showEvidence: false,
  overlay: null,
  overlayReturnFocus: null,
  openCases: null,
  chatDrafts: {},
  chatDraftMeta: {},
  precedentCheck: null,
  precedentCheckInput: '',
  authority: null,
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
  request_conflict: 'That request ID was already used for different input.',
  invalid_contract: 'The server rejected the request shape.',
  invalid_request: 'The server rejected the request.',
  entity_not_found: 'No record was found for that entity.',
  defender_unavailable: 'The defender service is not configured for this lab.',
  batches_unavailable: 'Defender source status is not available.',
  invalid_takeover: 'The case could not be taken over with that input.',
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
  handoff_not_found: 'That handoff is no longer available.',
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
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function setNotice(message, kind = 'info') {
  const notice = document.getElementById('notice');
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
  });
  let data = null;
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) data = await response.json().catch(() => null);
  else data = await response.text().catch(() => '');
  if (response.status === 401) {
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
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function formatAmount(record) {
  const facts = record && typeof record === 'object' ? record.facts : null;
  if (!facts || typeof facts !== 'object') return '';
  const raw = facts.amount_minor;
  const minor = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
  if (minor === null || !Number.isSafeInteger(minor) || minor < 0) return '';
  const currency = typeof facts.currency === 'string' ? facts.currency : 'USD';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

function observationSummary(obs) {
  const record = obs.record && typeof obs.record === 'object' ? obs.record : {};
  const parts = [obs.org_id, obs.source];
  if (record.record_kind === 'native_observation') {
    parts.push(record.operation || 'native observation');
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

function statusTone(status) {
  if (status === 'needs_investigation' || status === 'refused' || status === 'declined') return 'danger';
  if (status === 'awaiting_decision' || status === 'requested' || status === 'dispatching' || status === 'partial' || status === 'unknown') return 'warn';
  if (status === 'executed') return 'ok';
  return '';
}

function parseHash() {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [pathPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts[0] === 'queue') return { name: 'queue' };
  if (parts[0] === 'cases' && parts[1] && parts[2] === 'conversation') {
    return { name: 'conversation', id: decodeURIComponent(parts[1]) };
  }
  if (parts[0] === 'cases' && parts[1]) return { name: 'case', id: decodeURIComponent(parts.slice(1).join('/')) };
  if (parts[0] === 'search') return { name: 'search' };
  if (parts[0] === 'coverage') return { name: 'coverage' };
  if (parts[0] === 'authority') return { name: 'authority' };
  if (parts[0] === 'handoffs') return { name: 'handoffs' };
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
    el('p', { class: 'eyebrow', text: 'ARES hosted console' }),
    el('h1', { text: 'Sign in to your shift' }),
    el('p', {
      text: 'Use your Zoltra account. A new account joins Copperline as an operator with no invitation or workspace setup. You return straight to Shift.',
    }),
    el('div', { class: 'actions' },
      el('a', { class: 'button', href: '/auth/start?return_to=%2Fshift', text: 'Sign in with Zoltra' }),
      el('a', { class: 'ghost', href: '/explore', text: 'Open frozen explorer' }),
    ),
  );
}

function renderShell() {
  document.getElementById('signed-out').hidden = true;
  document.getElementById('app').hidden = false;
  document.getElementById('who').textContent = `${state.me.display_name} · ${roleLabel(state.me.role)}`;
  document.getElementById('rail-note').textContent = state.me.can_write
    ? `Signed in as ${roleLabel(state.me.role)} in lab ${state.me.lab_id}.`
    : `Read-only ${roleLabel(state.me.role)} in lab ${state.me.lab_id}.`;
}

function setActiveNav(name) {
  for (const link of document.querySelectorAll('[data-nav]')) {
    const active = link.dataset.nav === name;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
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

function changeSummary(change) {
  const input = change && typeof change === 'object' ? change.input : null;
  if (!input || typeof input !== 'object') return 'recorded a change';
  if ('evidence_ref' in input) return 'opened the case from evidence';
  if (input.kind === 'resolve') return 'resolved the case';
  if (input.kind === 'takeover') return 'took over the case';
  return 'recorded a case change';
}

async function claimObservation(ref) {
  setNotice(null);
  const result = await api('/api/v1/cases', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), evidence_ref: ref },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The case could not be opened.'), 'error');
    return;
  }
  if (state.me) {
    setNotice(`Claimed case for ${result.data.scope.native_invoice_id}.`, 'ok');
  }
  window.location.hash = `#/cases/${encodeURIComponent(result.data.case_id)}`;
}

function money(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(value); }
  catch { return `${value.toFixed(2)} USD`; }
}

function latestLapse(obligation) {
  const list = Array.isArray(obligation.owner_notifications) ? obligation.owner_notifications : [];
  return list.slice().reverse().find((item) => item.kind === 'protection_lapsed') || null;
}

function nextDecisionText(obligation) {
  const decision = obligation.decision || {};
  const effect = obligation.effect || {};
  const actions = Array.isArray(obligation.actions) ? obligation.actions : [];
  const waiting = actions.find((item) => item.status === 'awaiting_decision');
  if (waiting) {
    const mine = waiting.requested && state.me && waiting.requested.by === state.me.principal_id;
    const wider = waiting.request && waiting.request.capability === 'bill.batch_hold';
    const label = wider ? 'Wider request' : 'Request';
    return mine
      ? `${label} waits for a different lab member to approve once or decline with a reason.`
      : `${label} waits for a decision: approve once or decline with a reason.`;
  }
  if (effect.status === 'needs_investigation') {
    return 'Protection lapsed: review the changed invoice and decide whether to re-hold or close.';
  }
  if (decision.state === 'declined') return 'Declined with reason. No action was sent; resolve or hand off.';
  if (decision.state === 'approved' && effect.status === 'executed') {
    return 'Confirm the independent readback and attributed reply, then resolve or hand off.';
  }
  if (effect.status === 'refused') return 'Refused. Correct the evidence or close the case.';
  return 'Review the evidence and choose the next step.';
}

function obligationLine(obligation) {
  const decision = obligation.decision || {};
  const effect = obligation.effect || {};
  const recheck = (obligation.recheck && obligation.recheck.recorded) || {};
  const response = obligation.response || {};
  const lapse = latestLapse(obligation);
  return [
    `Decision ${decision.state || 'not requested'}`,
    `Effect ${effect.status || 'none'}${effect.reason ? ` (${effect.reason})` : ''}${effect.target_outcome ? ` / ${effect.target_outcome}` : ''}`,
    `Recheck ${recheck.last_result || 'not run'}${recheck.conflict && recheck.conflict.kind ? ` (${recheck.conflict.kind})` : ''}`,
    lapse ? 'Protection lapsed' : null,
    `Reply ${response.outcome || 'pending'}${response.verified ? ' verified' : ''}`,
  ].filter(Boolean).join(' - ');
}

function obligationSection(obligations) {
  const list = Array.isArray(obligations) ? obligations : [];
  const body = list.length
    ? list.map((obligation) => row([
      el('a', {
        class: 'row-title',
        href: `#/cases/${encodeURIComponent(obligation.case_id)}`,
        text: `${obligation.native_invoice_id} - ${obligation.org_id}`,
      }),
      el('p', { class: 'row-sub', text: obligationLine(obligation) }),
      el('p', { class: 'row-sub', text: nextDecisionText(obligation) }),
    ], [
      el('button', {
        class: 'button secondary', type: 'button', text: 'Conversation',
        onclick: (event) => { openConversationOverlay(obligation.case_id, event.currentTarget); },
      }),
      el('span', {
        class: `pill ${statusTone(obligation.effect && obligation.effect.status)}`,
        text: obligation.effect && obligation.effect.status ? obligation.effect.status : 'pending',
      }),
    ]))
    : el('p', { class: 'empty', text: 'No live invoice obligations yet.' });
  return section('Live obligations', `${list.length} tracked`, body);
}

function obligationDetail(obligation) {
  const decision = obligation.decision || {};
  const effect = obligation.effect || {};
  const peer = obligation.peer || {};
  const recorded = (obligation.recheck && obligation.recheck.recorded) || {};
  const independent = obligation.recheck && obligation.recheck.independent ? obligation.recheck.independent : null;
  const runs = obligation.recheck && Array.isArray(obligation.recheck.runs) ? obligation.recheck.runs : [];
  const response = obligation.response || {};
  const finding = Array.isArray(obligation.defender_findings) && obligation.defender_findings[0]
    && Array.isArray(obligation.defender_findings[0].outputs) ? (obligation.defender_findings[0].outputs[0] || {}) : {};
  const after = effect.invoice_after || null;
  const lapse = latestLapse(obligation);
  const lapsePayload = lapse ? lapse.payload || {} : {};
  const conflict = recorded.conflict || null;
  const reader = independent
    ? `independent readback ${independent.confirmed ? 'confirmed' : independent.outcome}${independent.reader_user_id ? ` by ${independent.reader_user_id}` : ' (no reader identity recorded)'}`
    : 'no independent readback recorded';
  const latestRun = runs.length ? runs[runs.length - 1] : null;
  const currentInvoice = (independent && independent.invoice)
    || (conflict && conflict.current_readback) || null;
  const detail = el('dl', { class: 'kv' },
    el('dt', { text: 'Evidence' }), el('dd', { text: obligation.observation ? `${obligation.observation.native_id} - ${obligation.observation.record.operation || 'observation'}` : 'No observation linked' }),
    el('dt', { text: 'Defender finding' }), el('dd', { text: finding.observed_behavior ? `${finding.observed_behavior} - ${finding.uncertainty || ''}` : 'No finding recorded yet.' }),
    el('dt', { text: 'Decision' }), el('dd', { text: decision.state ? `${decision.state} by ${decision.principal_id || 'requester'}${decision.recorded_at ? ` at ${formatTime(decision.recorded_at)}` : ''}` : 'Not requested' }),
    el('dt', { text: 'Effect' }), el('dd', { text: effect.status ? `${effect.status}${effect.reason ? ` / ${effect.reason}` : ''}${effect.target_outcome ? ` / ${effect.target_outcome}` : ''}${effect.workflow_action ? ` via ${effect.workflow_action}` : ''}${effect.erp_user_id ? ` as ${effect.erp_user_id}` : ''}` : 'None recorded' }),
    el('dt', { text: 'Business cost' }), el('dd', { text: effect.impact && effect.impact.business_health ? `Business health ${effect.impact.business_health}; peer ${effect.impact.peer_state || 'unknown'}. ${nextDecisionText(obligation)}` : nextDecisionText(obligation) }),
    el('dt', { text: 'Native invoice at confirmation' }), el('dd', { text: after ? `${after.workflow_state} - on hold ${after.on_hold ? 'yes' : 'no'} - outstanding ${money(after.outstanding_amount)}` : 'No native readback yet' }),
    currentInvoice ? el('dt', { text: 'Native invoice now' }) : null,
    currentInvoice ? el('dd', { text: `${currentInvoice.workflow_state} - on hold ${currentInvoice.on_hold ? 'yes' : 'no'} - outstanding ${money(currentInvoice.outstanding_amount)}` }) : null,
    el('dt', { text: 'Peer' }), el('dd', { text: peer.name ? `${peer.name} - ${peer.unpaid_payable ? 'unpaid and payable' : 'not confirmed payable'}` : 'No peer readback yet' }),
    el('dt', { text: 'Recheck' }), el('dd', { text: `${recorded.last_result || 'not run'}${conflict ? ` - conflict ${conflict.kind}: ${conflict.detail || ''}` : ''} - ${reader}${recorded.last_confirmed_at ? ` - last confirmed ${formatTime(recorded.last_confirmed_at)}` : ''}${recorded.next_at ? ` - next due ${formatTime(recorded.next_at)}` : ''}` }),
    el('dt', { text: 'Scheduled recheck runs' }), el('dd', { text: latestRun ? `${runs.length} recorded - latest trigger ${latestRun.trigger} at ${formatTime(latestRun.recorded_at)}` : 'None recorded yet' }),
    el('dt', { text: 'Customer reply' }), el('dd', { text: response.reply_article ? `Ticket ${response.ticket_id} article ${response.reply_article.id} by ${response.acted_by ? response.acted_by.login : 'unknown'} - ${response.verified ? 'attributed and verified' : 'unverified'}` : (response.status ? `Work ${response.status}` : 'Pending') }),
    response.body ? el('dt', { text: 'Reply body' }) : null,
    response.body ? el('dd', { text: response.body }) : null,
  );
  const lapseBox = lapse
    ? el('div', { class: 'lapse-box', role: 'alert' },
      el('strong', { text: 'Protection lapsed' }),
      el('p', {
        text: `Scheduled recheck (trigger ${lapsePayload.trigger || 'due'}) found ${lapsePayload.reason || 'a change'} at ${formatTime(lapsePayload.observed_at || lapse.recorded_at)}. Effect is now ${lapsePayload.status || effect.status}; previous status ${lapsePayload.previous_status || 'unknown'}. ${lapsePayload.conflict && lapsePayload.conflict.detail ? lapsePayload.conflict.detail : 'No new write or customer promise was sent.'}`,
      }),
    )
    : null;
  return el('div', { class: 'obligation-detail' }, lapseBox, detail);
}

function pauseForm(kind, scope, caseId, label, enabled) {
  if (!enabled) return null;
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
      void changePause(kind, scope, caseId, reason);
    },
  },
  el('input', {
    name: 'reason', maxlength: '400', required: 'required', placeholder,
    'aria-label': `${label} reason`,
  }),
  el('button', { class: `button${kind === 'resume' ? '' : ' secondary'}`, type: 'submit', text: label }),
  );
}

async function changePause(kind, scope, caseId, reason) {
  setNotice(null);
  const body = { v: '1.0', request_id: requestId(), kind, scope, reason };
  if (scope === 'case') body.case_id = caseId;
  const result = await api('/api/v1/pauses', { method: 'POST', body });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The pause could not be changed.'), 'error');
    return;
  }
  setNotice(
    kind === 'pause'
      ? `Paused ${scope === 'global' ? 'all automated work' : 'this case'}. New automated writes wait until resumed.`
      : `Resumed ${scope === 'global' ? 'all automated work' : 'this case'}.`,
    'ok',
  );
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
      text: `Global pause active since ${formatTime(globalPause.paused_at)} by ${globalPause.paused_by}: ${globalPause.reason}`,
    }));
    if (state.me.can_write && state.me.role === 'owner') {
      parts.push(pauseForm('resume', 'global', null, 'Resume global pause', true));
    } else if (state.me.can_write) {
      parts.push(el('p', { class: 'hint', text: 'Only the lab owner can resume a global pause.' }));
    }
  } else if (state.me.can_write) {
    parts.push(el('p', { class: 'row-sub', text: 'No global pause. New automated work can dispatch.' }));
    parts.push(pauseForm('pause', 'global', null, 'Pause all work', true));
  }
  if (pausedCases.length) {
    parts.push(el('p', {
      class: 'row-sub',
      text: `Case pauses: ${pausedCases.map((item) => `${item.case_id} (${item.paused_by})`).join(', ')}`,
    }));
  }
  return section('Pause state', globalPause ? 'Global pause active' : 'Running', parts);
}

function shiftContent(data, pauses) {
  const labels = data.labels || {};
  const cases = Array.isArray(data.cases) ? data.cases : [];
  const unclaimed = Array.isArray(data.unclaimed) ? data.unclaimed : [];
  const changes = Array.isArray(data.recent_changes) ? data.recent_changes : [];

  const openCases = cases.filter((item) => item.status === 'open');
  const openBody = openCases.length
    ? openCases.map((item) => row(
      [
        el('a', { class: 'row-title', href: `#/cases/${encodeURIComponent(item.case_id)}`, text: item.scope.native_invoice_id }),
        el('p', { class: 'row-sub', text: `${item.scope.org_id} · owner ${labels[item.owner] || 'Lab member'} · opened ${formatTime(item.opened_at)}` }),
      ],
      [
        el('button', {
          class: 'button secondary', type: 'button', text: 'Conversation',
          onclick: (event) => { openConversationOverlay(item.case_id, event.currentTarget); },
        }),
        el('span', { class: 'pill open', text: 'Open' }),
      ],
    ))
    : el('p', { class: 'empty', text: 'No open cases. Claim an evidence record to begin.' });

  const unclaimedBody = unclaimed.length
    ? unclaimed.map((obs) => {
      const actions = [];
      if (state.me.can_write) {
        actions.push(el('button', {
          class: 'button', type: 'button', text: 'Claim case',
          onclick: () => { void claimObservation(obs.ref); },
        }));
      } else {
        actions.push(el('span', { class: 'pill', text: 'Read only' }));
      }
      return row([
        el('p', { class: 'row-title', text: obs.native_invoice_id }),
        el('p', { class: 'row-sub', text: observationSummary(obs) }),
      ], actions);
    })
    : el('p', { class: 'empty', text: 'No unclaimed evidence.' });

  const changeBody = changes.length
    ? changes.map((item) => row(
      [
        el('p', { class: 'row-title', text: `${item.principal_label} ${changeSummary(item.change)}` }),
        el('p', { class: 'row-sub', text: `Revision ${item.revision} · ${formatTime(item.recorded_at)}` }),
      ],
      item.change && item.change.target
        ? [el('a', { class: 'ghost', href: `#/cases/${encodeURIComponent(item.change.target)}`, text: 'Open case' })]
        : null,
    ))
    : el('p', { class: 'empty', text: 'No case activity yet.' });

  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Shift' }),
      el('h1', { text: `Welcome, ${state.me.display_name}` }),
      el('p', { text: 'Review the briefing, claim an evidence record, and keep every decision attributed in the lab.' }),
    ),
    shiftPauseSection(pauses),
    section('Open cases', `${openCases.length} in ${data.lab_id}`, openBody),
    section('Unclaimed evidence', `${unclaimed.length} waiting`, unclaimedBody),
    defenderShiftSection(data.defender, cases),
    obligationSection(data.obligations),
    section('Recent activity', 'Server-resolved names', changeBody),
  );
}

function defenderStatusText(status) {
  if (!status || typeof status !== 'object') return 'Defender status unavailable.';
  const connection = status.connection || 'unknown';
  const checked = status.checked_at ? `checked ${formatTime(status.checked_at)}` : 'not checked yet';
  return `Connection ${connection} - ${checked}`;
}

function defenderShiftSection(defender, cases) {
  const status = defender && defender.status ? defender.status : null;
  const results = defender && Array.isArray(defender.results) ? defender.results : [];
  const body = [el('p', { class: 'row-sub', text: defenderStatusText(status) })];
  if (!results.length) {
    body.push(el('p', { class: 'empty', text: 'No defender results recorded yet. New evidence wakes the lab defender.' }));
  } else {
    for (const item of results) {
      const outputs = Array.isArray(item.outputs) ? item.outputs : [];
      const first = outputs[0] || {};
      const matchingCase = cases.find((entry) => Array.isArray(item.evidence_refs)
        && entry.evidence_refs && entry.evidence_refs.some((ref) => item.evidence_refs.includes(ref)));
      body.push(row([
        el('p', { class: 'row-title', text: first.observed_behavior || 'Defender finding' }),
        el('p', { class: 'row-sub', text: `${item.defender_label || 'Lab defender'} - ${first.why || 'No explanation recorded'} - ${item.state || 'unrecorded'} - ${formatTime(item.recorded_at)}` }),
        el('p', { class: 'row-sub', text: `Uncertainty: ${first.uncertainty || 'not stated'}` }),
      ], matchingCase
        ? [el('a', { class: 'ghost', href: `#/cases/${encodeURIComponent(matchingCase.case_id)}`, text: 'Open case' })]
        : null));
    }
  }
  return section('Lab defender', status ? `Connection ${status.connection || 'unknown'}` : 'Unavailable', body);
}

async function renderShiftView(token) {
  const [result, pausesResult] = await Promise.all([api('/api/v1/shift'), api('/api/v1/pauses')]);
  if (token !== state.renderToken) return null;
  if (!result.ok) throw new Error(errorMessage(result, 'Shift could not be loaded.'));
  return shiftContent(result.data, pausesResult.ok ? pausesResult.data : null);
}

function renderQueue(data) {
  const tabs = ['open', 'mine', 'unassigned', 'resolved'];
  const tabBar = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Queue filters' },
    tabs.map((viewName) => el('button', {
      class: `tab${state.queueView === viewName ? ' active' : ''}`,
      type: 'button',
      role: 'tab',
      'aria-selected': state.queueView === viewName ? 'true' : 'false',
      text: viewName[0].toUpperCase() + viewName.slice(1),
      onclick: () => {
        state.queueView = viewName;
        void rerender();
      },
    })),
  );
  const items = Array.isArray(data.items) ? data.items : [];
  const body = items.length
    ? items.map((item) => row(
      [
        el('a', { class: 'row-title', href: `#/cases/${encodeURIComponent(item.case_id)}`, text: item.scope.native_invoice_id }),
        el('p', { class: 'row-sub', text: `${item.scope.org_id} · owner ${item.owner_display_name} · revision ${item.revision}` }),
      ],
      [el('span', { class: `pill ${item.status}`, text: item.status === 'open' ? 'Open' : 'Resolved' })],
    ))
    : el('p', { class: 'empty', text: 'Nothing in this queue view.' });
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Queue' }),
      el('h1', { text: 'Case queue' }),
      el('p', { text: 'The same cases and owner labels as Shift, filtered by assignment.' }),
    ),
    tabBar,
    section('Cases', `${items.length} shown`, body),
  );
}

async function renderQueueView(token) {
  const result = await api(`/api/v1/queue?view=${encodeURIComponent(state.queueView)}`);
  if (token !== state.renderToken) return null;
  if (!result.ok) throw new Error(errorMessage(result, 'Queue could not be loaded.'));
  return renderQueue(result.data);
}

function laterApproval(candidate, current) {
  if (!current) return true;
  const a = String(candidate.evidence && candidate.evidence.invoice_revision || '');
  const b = String(current.evidence && current.evidence.invoice_revision || '');
  if (a !== b) return a > b;
  return String(candidate.recorded_at || '') > String(current.recorded_at || '');
}

function latestInvoiceApproval(approvals, item) {
  let best = null;
  for (const entry of Array.isArray(approvals) ? approvals : []) {
    if (!entry.evidence || entry.org_id !== item.scope.org_id) continue;
    if (entry.evidence.invoice_name !== item.scope.native_invoice_id) continue;
    if (laterApproval(entry, best)) best = entry;
  }
  return best;
}

function distinctApprovalsByInvoice(approvals, orgId) {
  const byInvoice = new Map();
  for (const entry of Array.isArray(approvals) ? approvals : []) {
    if (!entry.evidence || entry.org_id !== orgId) continue;
    const name = entry.evidence.invoice_name;
    if (laterApproval(entry, byInvoice.get(name) || null)) byInvoice.set(name, entry);
  }
  return [...byInvoice.values()];
}

function actionLabel(action) {
  const capability = action.request && action.request.capability;
  if (capability === 'bill.batch_hold') return 'Wider batch hold';
  if (capability === 'bill.release') return 'Release hold';
  if (capability === 'bill.hold') return 'Invoice hold';
  return capability || 'Action';
}

function decisionDraft(action, drafts) {
  return (Array.isArray(drafts) ? drafts : []).find((draft) => draft.object_kind === 'action_decision'
    && draft.object_ref === action.action_id) || null;
}

function decisionSheet(action, item, drafts) {
  const mine = action.requested && state.me && action.requested.by === state.me.principal_id;
  const wider = action.request && action.request.capability === 'bill.batch_hold';
  const draft = decisionDraft(action, drafts);
  const reasonId = `decision-reason-${action.action_id}`;
  const textarea = el('textarea', {
    id: reasonId, maxlength: '400',
    placeholder: wider ? 'Reason for approving or declining the wider request' : 'Reason for your decision',
    'aria-label': 'Decision reason',
  });
  textarea.value = draft && typeof draft.body.reason === 'string' ? draft.body.reason : '';
  const targets = action.request && Array.isArray(action.request.target_names)
    ? action.request.target_names.join(', ') : 'unknown';
  const parts = [
    el('p', { class: 'row-title', text: `${actionLabel(action)} - ${action.status}` }),
    el('p', {
      class: 'row-sub',
      text: `${wider ? `Wider targets: ${targets}. A wider request never auto-runs.` : `Target: ${targets}.`}${action.reason ? ` Reason: ${action.reason}.` : ''} ${nextDecisionText({ actions: [action] })}`,
    }),
    el('p', { class: 'hint', text: 'One decision only. Silence grants nothing and sends no write.' }),
  ];
  if (state.me.can_write && !mine) {
    parts.push(el('label', { for: reasonId, text: 'Decision reason' }));
    parts.push(textarea);
    parts.push(el('div', { class: 'decision-actions' },
      el('button', { class: 'button', type: 'button', text: 'Approve once', onclick: () => { void decideAction(action, 'approve', textarea.value); } }),
      el('button', { class: 'button danger', type: 'button', text: 'Decline with reason', onclick: () => { void decideAction(action, 'decline', textarea.value); } }),
      el('button', { class: 'button secondary', type: 'button', text: 'Save draft', onclick: () => { void saveDecisionDraft(action, textarea.value); } }),
      draft ? el('span', { class: 'hint', text: `Saved draft revision ${draft.draft_revision}${draft.object_changed ? ' - object changed since saved' : ''}` }) : null,
    ));
  } else if (mine) {
    parts.push(el('p', { class: 'empty', text: 'Requested by you. A different lab member must approve once or decline with a reason.' }));
    if (state.me.can_write) {
      parts.push(el('label', { for: reasonId, text: 'Your decision draft' }));
      parts.push(textarea);
      parts.push(el('div', { class: 'decision-actions' },
        el('button', { class: 'button secondary', type: 'button', text: 'Save draft', onclick: () => { void saveDecisionDraft(action, textarea.value); } }),
        draft ? el('span', { class: 'hint', text: `Saved draft revision ${draft.draft_revision}${draft.object_changed ? ' - object changed since saved' : ''}` }) : null,
      ));
    }
  } else {
    parts.push(el('p', { class: 'empty', text: 'Read-only role cannot decide.' }));
  }
  return el('div', { class: 'decision-sheet' }, parts);
}

async function saveDecisionDraft(action, text) {
  setNotice(null);
  const prior = decisionDraft(action, state.caseDrafts);
  const result = await api('/api/v1/drafts', {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), case_id: action.case_id,
      object_kind: 'action_decision', object_ref: action.action_id,
      expected_draft_revision: prior ? prior.draft_revision : 0,
      base_revision: action.revision,
      body: { reason: String(text || '') },
    },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The decision draft could not be saved.'), 'error');
    return;
  }
  setNotice('Decision reason saved as your private draft.', 'ok');
  await rerender();
}

async function decideAction(action, decision, reason) {
  setNotice(null);
  const trimmed = String(reason || '').trim();
  if (!trimmed) {
    setNotice(ERRORS.invalid_action_decision, 'error');
    return;
  }
  const result = await api(`/api/v1/actions/${encodeURIComponent(action.action_id)}/decisions`, {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), expected_revision: action.revision, decision, reason: trimmed },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, decision === 'decline' ? 'The request could not be declined.' : 'The request could not be approved.'), 'error');
    return;
  }
  setNotice(
    decision === 'decline'
      ? 'Request declined with reason. No action was sent.'
      : 'Request approved once. Authorized work is queued for the Copperline connector.',
    'ok',
  );
  await rerender();
}

async function approveAction(action) {
  await decideAction(action, 'approve', 'Approved once pending native connector execution and independent readback.');
}

function widerRequestForm(item, firstApproval, approvals) {
  const peerNames = distinctApprovalsByInvoice(approvals, item.scope.org_id)
    .map((entry) => entry.evidence.invoice_name)
    .filter((name) => name !== item.scope.native_invoice_id);
  const peerDefault = peerNames[0] || '';
  return el('details', { class: 'decision-sheet' },
    el('summary', { text: 'Request wider batch hold (waits for another operator)' }),
    el('form', {
      class: 'form',
      onsubmit: (event) => {
        event.preventDefault();
        const secondName = event.currentTarget.elements.second_name.value.trim();
        const secondRevision = event.currentTarget.elements.second_revision.value.trim();
        const peerName = event.currentTarget.elements.peer_name.value.trim();
        if (!secondName || !secondRevision || !peerName) {
          setNotice('Enter the second target, its revision and a separate legitimate peer invoice.', 'error');
          return;
        }
        if (secondName === item.scope.native_invoice_id || peerName === secondName || peerName === item.scope.native_invoice_id) {
          setNotice('The wider targets and peer must be distinct invoice names.', 'error');
          return;
        }
        void requestWiderHold(item, firstApproval, secondName, secondRevision, peerName);
      },
    },
    el('label', { for: 'wider-second', text: 'Second target invoice' }),
    el('input', { id: 'wider-second', name: 'second_name', maxlength: '140', required: 'required', placeholder: 'Second invoice under the same changed payee' }),
    el('label', { for: 'wider-second-revision', text: 'Second target revision' }),
    el('input', { id: 'wider-second-revision', name: 'second_revision', maxlength: '120', required: 'required', value: firstApproval.evidence.invoice_revision }),
    el('label', { for: 'wider-peer', text: 'Legitimate peer invoice (not a target)' }),
    el('input', { id: 'wider-peer', name: 'peer_name', maxlength: '140', required: 'required', value: peerDefault, placeholder: 'Invoice that must stay payable' }),
    el('p', { class: 'hint', text: 'A wider request never runs by itself. It waits at awaiting decision with reason wider_scope_requires_operator until another operator approves once or declines with a reason.' }),
    el('div', { class: 'actions' }, el('button', { class: 'button secondary', type: 'submit', text: 'Request wider batch hold' })),
    ),
  );
}

async function requestWiderHold(item, firstApproval, secondName, secondRevision, peerName) {
  setNotice(null);
  const org = item.scope.org_id;
  const invoiceName = item.scope.native_invoice_id;
  const result = await api(`/api/v1/cases/${encodeURIComponent(item.case_id)}/requests`, {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), expected_case_revision: item.revision,
      capability: 'bill.batch_hold', target_ref: `${org}:ap:batch`,
      target_names: [invoiceName, secondName],
      target_revisions: [
        { invoice_name: invoiceName, expected_revision: firstApproval.evidence.invoice_revision },
        { invoice_name: secondName, expected_revision: secondRevision },
      ],
      peer_ref: `${org}:ap:${peerName}`,
      expected_target_revision: firstApproval.evidence.invoice_revision,
      purpose: `${invoiceName} and ${secondName} share the same disputed payee approval and need one wider decision.`,
      expected_effect: `Hold only ${invoiceName} and ${secondName} if another operator approves; nothing is sent while it waits.`,
      impact: `Two supplier payments may be delayed while Finance reviews; peer ${peerName} stays payable.`,
      undo: 'Finance review and release under its own authorized identity.',
      no_reply: 'No customer reply is sent while the wider request waits or if it is declined.',
      recheck_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The wider request could not be created.'), 'error');
    return;
  }
  setNotice('Wider request waits for another operator. Nothing was sent.', 'ok');
  await rerender();
}

function caseActionSection(item, obligation, approvals, drafts) {
  if (!obligation) return null;
  const actions = Array.isArray(obligation.actions) ? obligation.actions : [];
  const hold = actions.find((action) => action.request && action.request.capability === 'bill.hold') || null;
  const waiting = actions.filter((action) => action.status === 'awaiting_decision');
  const canWrite = state.me.can_write && item.status === 'open';
  const parts = [obligationDetail(obligation)];
  for (const action of waiting) parts.push(decisionSheet(action, item, drafts));
  if (!hold && canWrite) {
    const approval = latestInvoiceApproval(approvals, item);
    if (!approval) {
      parts.push(el('p', { class: 'empty', text: 'Record independent approval evidence for this invoice before requesting a hold.' }));
    } else {
      parts.push(el('form', {
        class: 'form',
        onsubmit: (event) => {
          event.preventDefault();
          const peerName = event.currentTarget.elements.peer_name.value.trim();
          if (!peerName) {
            setNotice('Enter the legitimate peer invoice name.', 'error');
            return;
          }
          void requestHold(item, approval, peerName);
        },
      },
      el('label', { for: 'hold-peer', text: 'Legitimate peer invoice' }),
      el('input', { id: 'hold-peer', name: 'peer_name', maxlength: '140', required: 'required', placeholder: 'Invoice that must stay payable' }),
      el('p', { class: 'hint', text: `Approval evidence ${approval.approval_ref} at revision ${approval.evidence.invoice_revision}. The request waits for a different lab member to approve before any work is queued.` }),
      el('div', { class: 'actions' }, el('button', { class: 'button', type: 'submit', text: 'Request invoice hold' })),
      ));
    }
  }
  const firstApproval = latestInvoiceApproval(approvals, item);
  if (canWrite && firstApproval) {
    parts.push(widerRequestForm(item, firstApproval, approvals));
  }
  return section('Obligation', hold ? `Action ${hold.status}` : (waiting.length ? `Action ${waiting[waiting.length - 1].status}` : 'Awaiting request'), parts);
}

async function requestHold(item, approval, peerName) {
  setNotice(null);
  const invoiceName = item.scope.native_invoice_id;
  const result = await api(`/api/v1/cases/${encodeURIComponent(item.case_id)}/requests`, {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), expected_case_revision: item.revision,
      capability: 'bill.hold',
      target_ref: `${item.scope.org_id}:ap:${invoiceName}`,
      peer_ref: `${item.scope.org_id}:ap:${peerName}`,
      expected_target_revision: approval.evidence.invoice_revision,
      purpose: `Customer dispute and approval evidence differ from the current invoice record for ${invoiceName}.`,
      expected_effect: `Exclude only ${invoiceName} from the next eligible payment run until Finance reviews.`,
      impact: `One supplier payment may be delayed while Finance reviews ${invoiceName}; legitimate peer invoices stay payable.`,
      undo: 'Finance review and release under its own authorized identity.',
      no_reply: 'Customer receives a factual status reply after the hold is confirmed.',
      recheck_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The hold request could not be created.'), 'error');
    return;
  }
  setNotice('Hold requested. A different lab member must approve it.', 'ok');
  await rerender();
}

function caseStateSection(item, caseState, pausesState) {
  const stateData = caseState || {};
  const pausedCases = pausesState && Array.isArray(pausesState.cases) ? pausesState.cases : [];
  const local = pausedCases.find((entry) => entry.case_id === item.case_id) || null;
  const globalPause = pausesState && pausesState.global ? pausesState.global : null;
  const incident = stateData.incident || {};
  const waiting = Array.isArray(stateData.waiting_action_ids) ? stateData.waiting_action_ids : [];
  const rows = [
    el('dt', { text: 'Freshness' }), el('dd', { text: stateData.stale ? `Stale - source last read ${shownTime(stateData.source_read_at)}` : `Fresh - source read ${shownTime(stateData.source_read_at)}` }),
    el('dt', { text: 'Defender' }), el('dd', { text: `${stateData.defender_connection || 'unknown'}${stateData.defender_down ? ' - down' : ''}` }),
    el('dt', { text: 'Waiting on decision' }), el('dd', { text: stateData.worker_waiting_on_decision ? `Yes - ${waiting.join(', ') || 'action pending'}` : 'No' }),
    el('dt', { text: 'Incident' }), el('dd', { text: incident.sustained ? `Sustained (${(incident.basis || []).join(', ')})` : 'Not sustained' }),
    el('dt', { text: 'Local pause' }), el('dd', { text: local ? `Paused by ${local.paused_by} at ${formatTime(local.paused_at)} - ${local.reason}` : 'Not paused' }),
    el('dt', { text: 'Global pause' }), el('dd', { text: globalPause ? `Paused by ${globalPause.paused_by} at ${formatTime(globalPause.paused_at)} - ${globalPause.reason}` : 'Not paused' }),
  ];
  const controls = [];
  if (state.me.can_write) {
    controls.push(el('div', { class: 'row-actions' },
      local
        ? pauseForm('resume', 'case', item.case_id, 'Resume case', true)
        : pauseForm('pause', 'case', item.case_id, 'Pause case', true),
      globalPause
        ? (state.me.role === 'owner'
          ? pauseForm('resume', 'global', null, 'Resume global pause', true)
          : el('span', { class: 'hint', text: 'Only the lab owner can resume a global pause.' }))
        : pauseForm('pause', 'global', null, 'Pause all work', true),
    ));
  } else if (local || globalPause) {
    controls.push(el('p', { class: 'hint', text: 'Read-only role cannot change pauses.' }));
  }
  return section('Case state', `Checked ${formatTime(stateData.checked_at)}`, [el('dl', { class: 'kv' }, rows), ...controls]);
}

function precedentCheckView(check) {
  if (!check) return el('p', { class: 'empty', text: 'No precedent check run yet. A saved precedent helps on a match, not after a material change.' });
  const matched = Array.isArray(check.matched) ? check.matched : [];
  const invalidated = Array.isArray(check.invalidated) ? check.invalidated : [];
  return el('div', { class: 'stack' },
    matched.length
      ? el('div', {},
        el('p', { class: 'row-title', text: `Matched precedents (${matched.length})` }),
        matched.map((entry) => el('p', { class: 'row-sub', text: `${entry.precedent_id} revision ${entry.revision}: ${entry.instruction} Exception: ${entry.exception}` })))
      : el('p', { class: 'empty', text: 'No precedent matched.' }),
    invalidated.length
      ? el('div', {},
        el('p', { class: 'row-title', text: `Invalidated by changed facts (${invalidated.length})` }),
        invalidated.map((entry) => el('p', { class: 'row-sub', text: `${entry.precedent_id} revision ${entry.revision}: ${entry.reason} (${(entry.changed_facts || []).join(', ')}) - ${entry.detail}` })))
      : null,
    el('p', { class: 'hint', text: 'Precedents are saved context only. They never grant authority.' }),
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
  setNotice(`Precedent check: ${result.data.matched.length} matched, ${result.data.invalidated.length} invalidated by changed facts.`, 'ok');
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

function findingsSection(findings) {
  const list = Array.isArray(findings) ? findings : [];
  const body = list.length
    ? list.map((finding) => row([
      el('p', { class: 'row-title', text: `${finding.subject} - ${finding.severity}` }),
      el('p', { class: 'row-sub', text: `${finding.observed_behavior} Why: ${finding.why} Uncertainty: ${finding.uncertainty}` }),
      el('p', { class: 'row-sub', text: `By ${finding.authored_by} at ${formatTime(finding.recorded_at)}${finding.corrects_finding_id ? ` - corrects ${finding.corrects_finding_id}` : ''}` }),
    ]))
    : el('p', { class: 'empty', text: 'No analyst findings recorded for this case yet.' });
  return section('Analyst findings', `${list.length} recorded`, body);
}

function renderCase(data, ctx) {
  const item = data.case;
  const labels = data.labels || {};
  const owner = data.owner_display_name || labels[item.owner] || 'Lab member';
  const changes = Array.isArray(data.changes) ? data.changes : [];
  const canResolve = state.me.can_write && item.owner === state.me.principal_id && item.status === 'open';
  const evidenceRef = Array.isArray(item.evidence_refs) ? item.evidence_refs[0] : null;
  const observation = ctx.observation || null;
  const resolving = ctx.resolving === true;
  const defenderTurns = ctx.defenderTurns;
  const obligation = ctx.obligation;
  const approvals = ctx.approvals;
  const caseState = ctx.caseState;
  const pausesState = ctx.pauses;
  const findings = ctx.findings;
  const drafts = ctx.drafts;
  const links = ctx.links;
  const inquiries = ctx.inquiries;

  const summary = el('dl', { class: 'kv' },
    el('dt', { text: 'Subject' }), el('dd', { text: item.scope.native_invoice_id }),
    el('dt', { text: 'Organization' }), el('dd', { text: item.scope.org_id }),
    el('dt', { text: 'Source' }), el('dd', { text: item.scope.source }),
    el('dt', { text: 'Status' }), el('dd', {}, el('span', { class: `pill ${item.status}`, text: item.status === 'open' ? 'Open' : 'Resolved' })),
    el('dt', { text: 'Owner' }), el('dd', { text: owner }),
    el('dt', { text: 'Revision' }), el('dd', { text: String(item.revision) }),
    el('dt', { text: 'Case ID' }), el('dd', { class: 'mono', text: item.case_id }),
  );

  const evidenceSection = section('Evidence', evidenceRef ? 'Linked observation' : 'None linked',
    evidenceRef
      ? [
        el('div', { class: 'inline-form' },
          el('button', {
            class: 'button secondary', type: 'button', text: observation ? 'Hide evidence record' : 'Show evidence record',
            onclick: () => {
              if (observation) {
                state.showEvidence = false;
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
      : el('p', { class: 'empty', text: 'No evidence record is linked.' }),
  );

  const historyBody = changes.length
    ? changes.map((change) => row([
      el('p', { class: 'row-title', text: `${change.principal_label || labels[change.principal_id] || 'Lab member'} ${changeSummary(change)}` }),
      el('p', { class: 'row-sub', text: `Revision ${change.revision} · ${formatTime(change.recorded_at)}` }),
    ]))
    : el('p', { class: 'empty', text: 'No recorded changes.' });

  const resolveForm = canResolve
    ? el('form', {
      class: 'form',
      onsubmit: (event) => {
        event.preventDefault();
        const reasonInput = event.currentTarget.elements.reason;
        const reason = reasonInput.value.trim();
        if (!reason) {
          setNotice('Enter a reason before resolving the case.', 'error');
          return;
        }
        void resolveCase(item.case_id, item.revision, reason);
      },
    },
    el('label', { for: 'resolve-reason', text: 'Resolution reason' }),
    el('textarea', { id: 'resolve-reason', name: 'reason', maxlength: '400', required: 'required', placeholder: 'For example: Reviewed in the hosted shift and confirmed the evidence.' }),
    el('div', { class: 'actions' },
      el('button', { class: 'button', type: 'submit', text: resolving ? 'Resolving...' : 'Resolve case', disabled: resolving ? 'disabled' : undefined }),
      el('span', { class: 'hint', text: 'Only the case owner can resolve it. The decision is attributed to your local analyst ID.' }),
    ),
  )
    : item.status === 'resolved'
      ? el('p', { class: 'empty', text: 'This case is resolved. Its history stays attributed to the original analyst account.' })
      : !state.me.can_write
        ? el('p', { class: 'empty', text: 'Viewers cannot change cases.' })
        : el('p', { class: 'empty', text: 'Only the case owner can resolve this open case. Another operator may take it over or hand it off.' });

  const canTakeOver = state.me.can_write && item.status === 'open' && item.owner !== state.me.principal_id;
  const takeoverForm = canTakeOver
    ? el('form', {
      class: 'form',
      onsubmit: (event) => {
        event.preventDefault();
        const reason = event.currentTarget.elements.takeover_reason.value.trim();
        if (!reason) {
          setNotice('Enter a reason before taking over the case.', 'error');
          return;
        }
        void takeOverCase(item.case_id, item.revision, reason);
      },
    },
    el('label', { for: 'takeover-reason', text: 'Takeover reason' }),
    el('textarea', { id: 'takeover-reason', name: 'takeover_reason', maxlength: '400', required: 'required', placeholder: 'Why does this case need to move to you?' }),
    el('div', { class: 'actions' },
      el('button', { class: 'button secondary', type: 'submit', text: 'Take over case' }),
      el('span', { class: 'hint', text: 'Taking over pauses automated work on this case and attributes the change to you.' }),
    ))
    : null;

  const turns = defenderTurns && Array.isArray(defenderTurns.turns) ? defenderTurns.turns : [];
  const turnRows = turns.length
    ? turns.map((turn) => {
      const outputs = Array.isArray(turn.outputs) ? turn.outputs : [];
      const first = outputs[0] || {};
      return row([
        el('p', { class: 'row-title', text: `${turn.defender_label || 'Lab defender'} - ${turn.status || 'requested'}` }),
        el('p', { class: 'row-sub', text: `${first.observed_behavior || 'No finding text yet'} - ${formatTime(turn.created_at)} - connection ${turn.connection || 'unknown'}` }),
        first.why ? el('p', { class: 'row-sub', text: `Why: ${first.why}` }) : null,
        first.uncertainty ? el('p', { class: 'row-sub', text: `Uncertainty: ${first.uncertainty}` }) : null,
      ]);
    })
    : el('p', { class: 'empty', text: 'No defender turns for this case yet.' });
  const observeControl = canWriteObserve(evidenceRef, resolving)
    ? el('div', { class: 'inline-form' },
      el('button', {
        class: 'button secondary', type: 'button', text: 'Ask defender to observe',
        onclick: () => { void requestObserveTurn(evidenceRef); },
      }))
    : null;

  const localPause = pausesState && Array.isArray(pausesState.cases)
    ? pausesState.cases.find((entry) => entry.case_id === item.case_id) || null : null;
  const resolutionParts = [];
  if (localPause) {
    resolutionParts.push(el('p', {
      class: 'hint',
      text: `This case is paused (${localPause.reason}). Resume the case in Case state to restore automated dispatch.`,
    }));
  }
  resolutionParts.push(takeoverForm);
  resolutionParts.push(resolveForm);

  return el('div', { class: 'stack' },
    el('a', { class: 'back', href: '#/shift', text: 'Back to Shift' }),
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Case' }),
      el('h1', { text: item.scope.native_invoice_id }),
      el('p', { text: `${item.scope.org_id} · owner ${owner}` }),
      el('div', { class: 'row-actions' },
        el('button', {
          class: 'button secondary', type: 'button', text: 'Open conversation',
          title: 'Open conversation overlay (Space + /)',
          onclick: (event) => { openConversationOverlay(item.case_id, event.currentTarget); },
        }),
        el('a', { class: 'button secondary', href: `#/cases/${encodeURIComponent(item.case_id)}/conversation`, text: 'Full screen conversation' }),
        el('a', { class: 'button secondary', href: '#/handoffs', text: 'Hand off shift' }),
      ),
    ),
    section('Summary', `Revision ${item.revision}`, summary),
    caseStateSection(item, caseState, pausesState),
    evidenceSection,
    caseLinksSection(links),
    caseInquiriesSection(inquiries),
    caseActionSection(item, obligation, approvals, drafts),
    casePrecedentSection(item),
    section('Lab defender turns', `${turns.length} recorded`, [].concat(turnRows, observeControl)),
    findingsSection(findings),
    section('Resolution', canResolve ? 'Owner decision' : 'Read only', resolutionParts),
    section('History', `${changes.length} changes`, historyBody),
  );
}

function canWriteObserve(evidenceRef, resolving) {
  return Boolean(state.me && state.me.can_write && evidenceRef && !resolving);
}

function caseLinksSection(linksData) {
  const list = linksData && Array.isArray(linksData.links) ? linksData.links : [];
  const body = list.length
    ? list.map((link) => {
      const candidate = link.candidate && link.candidate.kind === 'case'
        ? `case ${link.candidate.case_id}`
        : link.candidate && link.candidate.kind === 'source_record'
          ? `record ${link.candidate.org_id}/${link.candidate.source}/${link.candidate.native_id}`
          : 'candidate';
      return row([
        el('p', { class: 'row-title', text: `${link.state} - ${link.reason}` }),
        el('p', { class: 'row-sub', text: `Relation ${link.relation} from ${link.from_case_id} to ${candidate}${link.linked_case_id ? ` (linked case ${link.linked_case_id})` : ''}` }),
        el('p', { class: 'row-sub', text: `Source refs: ${(link.source_refs || []).join(', ') || 'none'}${(link.missing_refs || []).length ? ` - missing ${link.missing_refs.join(', ')}` : ''}` }),
        el('p', { class: 'row-sub', text: `Recorded ${formatTime(link.recorded_at)}` }),
      ]);
    })
    : el('p', { class: 'empty', text: 'No cross-case link claims recorded for this case.' });
  return section('Cross-case links', `${list.length} recorded`, body);
}

function caseInquiriesSection(inquiriesData) {
  const list = inquiriesData && Array.isArray(inquiriesData.inquiries) ? inquiriesData.inquiries : [];
  const body = list.length
    ? list.map((inquiry) => {
      const parts = [
        el('p', { class: 'row-title', text: `Inquiry ${inquiry.inquiry_id} - ${inquiry.status}` }),
        el('p', { class: 'row-sub', text: `Recorded ${formatTime(inquiry.recorded_at)} by ${inquiry.recorded_by}` }),
      ];
      for (const question of Array.isArray(inquiry.questions) ? inquiry.questions : []) {
        parts.push(el('p', { class: 'row-sub', text: `Question ${question.question_id}: ${question.question} (${question.status})` }));
        if (question.result) {
          parts.push(el('p', { class: 'row-sub', text: `Finding: ${question.result.finding}` }));
          parts.push(el('p', { class: 'row-sub', text: `Uncertainty: ${question.result.uncertainty}` }));
          parts.push(el('p', { class: 'row-sub', text: `Evidence refs: ${(question.result.evidence_refs || []).join(', ')}` }));
        } else if (question.rejection) {
          parts.push(el('p', { class: 'row-sub', text: `Rejected: ${question.rejection.reason}` }));
        }
      }
      if (inquiry.synthesis) {
        parts.push(el('p', { class: 'row-title', text: 'Synthesis' }));
        parts.push(el('p', { class: 'row-sub', text: inquiry.synthesis.synthesis }));
        parts.push(el('p', { class: 'row-sub', text: `Synthesized ${formatTime(inquiry.synthesis.recorded_at)} for ${(inquiry.synthesis.question_ids || []).join(', ')}` }));
      }
      return row(parts);
    })
    : el('p', { class: 'empty', text: 'No inquiries recorded for this case.' });
  return section('Inquiries', `${list.length} recorded`, body);
}

async function renderCaseView(token) {
  const route = parseHash();
  const id = route.id || '';
  const encoded = encodeURIComponent(id);
  const [result, turnsResult, obligationsResult, approvalsResult, stateResult, pausesResult, findingsResult, draftsResult, linksResult, inquiriesResult] = await Promise.all([
    api(`/api/v1/cases/${encoded}`),
    api(`/api/v1/cases/${encoded}/observe-turns`),
    api(`/api/v1/obligations?case_id=${encoded}`),
    api('/api/v1/approvals'),
    api(`/api/v1/cases/${encoded}/state`),
    api('/api/v1/pauses'),
    api(`/api/v1/cases/${encoded}/findings`),
    api(`/api/v1/drafts?case_id=${encoded}`),
    api(`/api/v1/cases/${encoded}/links`),
    api(`/api/v1/cases/${encoded}/inquiries`),
  ]);
  if (token !== state.renderToken) return null;
  if (!result.ok) {
    return el('div', { class: 'stack' },
      el('a', { class: 'back', href: '#/shift', text: 'Back to Shift' }),
      section('Case', 'Unavailable', el('p', { class: 'empty', text: errorMessage(result, 'Case could not be loaded.') })),
    );
  }
  const defenderTurns = turnsResult.ok ? turnsResult.data : { turns: [] };
  const obligations = obligationsResult.ok && Array.isArray(obligationsResult.data.obligations)
    ? obligationsResult.data.obligations : [];
  const approvals = approvalsResult.ok && Array.isArray(approvalsResult.data.approvals)
    ? approvalsResult.data.approvals : [];
  const caseState = stateResult.ok ? stateResult.data : null;
  const pauses = pausesResult.ok ? pausesResult.data : null;
  const findings = findingsResult.ok && Array.isArray(findingsResult.data.findings)
    ? findingsResult.data.findings : [];
  const drafts = draftsResult.ok && Array.isArray(draftsResult.data.drafts)
    ? draftsResult.data.drafts : [];
  state.caseDrafts = drafts;
  return renderCase(result.data, {
    observation: state.caseEvidence || null,
    resolving: state.resolving === true,
    defenderTurns, obligation: obligations[0] || null, approvals,
    caseState, pauses, findings, drafts,
    links: linksResult.ok ? linksResult.data : null,
    inquiries: inquiriesResult.ok ? inquiriesResult.data : null,
  });
}

async function loadCaseEvidence(caseId, evidenceRef) {
  setNotice(null);
  const result = await api(`/api/v1/observations/${encodeURIComponent(evidenceRef)}`);
  if (!result.ok) {
    setNotice(errorMessage(result, 'The evidence record could not be loaded.'), 'error');
    return;
  }
  state.caseEvidence = result.data;
  if (parseHash().name === 'case' && parseHash().id === caseId) await rerender();
}

async function resolveCase(caseId, revision, reason) {
  state.resolving = true;
  const result = await api(`/api/v1/cases/${encodeURIComponent(caseId)}/changes`, {
    method: 'POST',
    body: {
      v: '1.0', request_id: requestId(), expected_revision: revision,
      kind: 'resolve', disposition: 'routine_dispute', reason,
    },
  });
  state.resolving = false;
  if (!result.ok) {
    setNotice(errorMessage(result, 'The case could not be resolved.'), 'error');
    await rerender();
    return;
  }
  setNotice('Case resolved and attributed to your analyst account.', 'ok');
  await rerender();
}

async function takeOverCase(caseId, revision, reason) {
  setNotice(null);
  const result = await api(`/api/v1/cases/${encodeURIComponent(caseId)}/takeover`, {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), expected_revision: revision, kind: 'takeover', reason },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The case could not be taken over.'), 'error');
    return;
  }
  setNotice('Case taken over and attributed to your analyst account.', 'ok');
  await rerender();
}

async function requestObserveTurn(evidenceRef) {
  setNotice(null);
  const result = await api('/api/v1/defender/turns', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), evidence_ref: evidenceRef },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The defender turn could not be requested.'), 'error');
    return;
  }
  setNotice('Defender turn requested for the linked evidence.', 'ok');
  await rerender();
}

function applyConversation(caseId, conversation) {
  if (state.chatDrafts[caseId] === undefined) {
    const draftText = conversation && conversation.draft && conversation.draft.body
      && typeof conversation.draft.body.text === 'string' ? conversation.draft.body.text : '';
    state.chatDrafts[caseId] = draftText;
  }
  state.chatDraftMeta[caseId] = conversation && conversation.draft
    ? { draft_revision: conversation.draft.draft_revision }
    : { draft_revision: 0 };
}

function conversationThread(conversation, caseInfo) {
  const messages = conversation && Array.isArray(conversation.messages) ? conversation.messages : [];
  if (!messages.length) {
    return el('p', { class: 'empty', text: 'No messages yet. Challenge the finding or ask what the evidence shows.' });
  }
  return el('div', { class: 'stack' }, messages.map((message) => {
    const ref = message.object_ref;
    const cited = ref
      ? el('a', {
        class: 'ghost',
        href: `#/cases/${encodeURIComponent(message.case_id)}`,
        text: `Cited object: ${caseInfo && caseInfo.case_id === ref ? `case ${caseInfo.scope.native_invoice_id}` : ref}`,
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
    placeholder: 'Challenge the finding or ask about the evidence. Message only.',
    oninput: (event) => { state.chatDrafts[caseId] = event.target.value; },
  });
  textarea.value = state.chatDrafts[caseId] || '';
  return el('div', { class: 'conv-compose' },
    draft && draft.object_changed
      ? el('p', { class: 'hint', text: `Your draft is kept. The case changed since it was saved (base revision ${draft.base_revision}). Review before sending.` })
      : null,
    textarea,
    el('div', { class: 'decision-actions' },
      el('span', { class: 'hint', text: `Scope: ${caseInfo ? caseInfo.scope.native_invoice_id : caseId}. Message only; no hidden approvals.` }),
      el('div', { class: 'decision-actions' },
        el('button', { class: 'button secondary', type: 'button', text: 'Save draft', onclick: () => { void saveChatDraft(caseId, textarea.value); } }),
        el('button', { class: 'button', type: 'button', text: 'Send message', onclick: () => { void sendChatMessage(caseId, textarea.value); } }),
      ),
    ),
  );
}

function scopeSelect(cases, current, onChange) {
  const select = el('select', { 'aria-label': 'Conversation scope', onchange: (event) => { onChange(event.target.value); } },
    el('option', { value: '', text: 'Choose a case...' }),
    ...(Array.isArray(cases) ? cases : []).map((entry) => el('option', {
      value: entry.case_id,
      text: `${entry.scope.native_invoice_id} (${entry.scope.org_id})`,
    })),
  );
  select.value = current || '';
  return select;
}

async function saveChatDraft(caseId, text, silent) {
  if (!silent) setNotice(null);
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
  state.chatDrafts[caseId] = String(text || '');
  if (!silent) setNotice('Draft saved to this case and object.', 'ok');
  return true;
}

async function sendChatMessage(caseId, text) {
  setNotice(null);
  if (!text.trim()) {
    setNotice(ERRORS.invalid_chat_message, 'error');
    return;
  }
  const result = await api('/api/v1/conversations/messages', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), case_id: caseId, body: text, object_ref: caseId },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The message could not be sent.'), 'error');
    return;
  }
  state.chatDrafts[caseId] = '';
  if (state.chatDraftMeta[caseId] && state.chatDraftMeta[caseId].draft_revision > 0) {
    await saveChatDraft(caseId, '', true);
  }
  setNotice('Message sent to your private case thread. It grants no approval.', 'ok');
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
    const conv = await api(`/api/v1/conversations?case_id=${encoded}&object_ref=${encoded}`);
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
        class: 'button secondary', type: 'button', text: 'Close', 'aria-label': 'Close conversation overlay',
        onclick: () => { closeConversationOverlay(true); },
      }),
    ),
  );
  const scope = el('div', { class: 'conv-scope' },
    el('span', { class: 'hint', text: 'Scope' }),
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
      text: 'Choose a case to open its conversation thread. Changing scope is explicit and never retargets an unsent question.',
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
    await saveChatDraft(overlay.caseId, state.chatDrafts[overlay.caseId], true);
    setNotice('Saved your draft on the previous case before changing scope.', 'ok');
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
    el('span', { class: 'hint', text: 'Scope' }),
    scopeSelect(openCases, caseId, (value) => {
      if (!value || value === caseId) return;
      void (async () => {
        if (state.chatDrafts[caseId] && state.chatDrafts[caseId].trim()) {
          await saveChatDraft(caseId, state.chatDrafts[caseId], true);
          setNotice('Saved your draft on the previous case before changing scope.', 'ok');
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
      el('p', { text: 'Private thread for this case. Both chat views share the thread, unsent draft and cited-object links. Scope changes are explicit.' }),
      el('div', { class: 'row-actions' },
        el('span', { class: 'conv-chip', text: chipText }),
        el('a', { class: 'button secondary', href: `#/cases/${encoded}`, text: 'Pivot back to case' }),
        el('a', { class: 'button secondary', href: '#/shift', text: 'Back to Shift' }),
      ),
    ),
    section('Thread', `${convResult.data.messages.length} messages`, scope),
    el('div', { class: 'conv-thread-page' }, conversationThread(convResult.data, caseInfo)),
    conversationComposer(caseId, convResult.data, caseInfo),
  );
}

function renderSearch(data) {
  const observations = Array.isArray(data.observations) ? data.observations : [];
  const cases = Array.isArray(data.cases) ? data.cases : [];
  const obsBody = observations.length
    ? observations.map((obs) => row([
      el('p', { class: 'row-title', text: `${obs.native_invoice_id} · ${obs.org_id}` }),
      el('p', { class: 'row-sub', text: `${obs.native_id} · ${obs.operation || 'observation'} · ${formatTime(obs.received_at)}` }),
    ]))
    : el('p', { class: 'empty', text: 'No matching evidence.' });
  const caseBody = cases.length
    ? cases.map((item) => row([
      el('a', { class: 'row-title', href: `#/cases/${encodeURIComponent(item.case_id)}`, text: item.scope.native_invoice_id }),
      el('p', { class: 'row-sub', text: `${item.scope.org_id} · owner ${item.owner_display_name}` }),
    ]))
    : el('p', { class: 'empty', text: 'No matching cases.' });
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Search' }),
      el('h1', { text: 'Find evidence and cases' }),
      el('p', { text: 'Search stays inside your lab. Results show highlights and provenance.' }),
    ),
    el('form', {
      class: 'inline-form',
      onsubmit: (event) => {
        event.preventDefault();
        state.searchQuery = event.currentTarget.elements.q.value.trim();
        void rerender();
      },
    },
    el('input', { type: 'search', name: 'q', placeholder: 'Invoice, record, organization', value: state.searchQuery, 'aria-label': 'Search evidence and cases' }),
    el('button', { class: 'button', type: 'submit', text: 'Search' }),
    ),
    section('Evidence', `${observations.length} results`, obsBody),
    section('Cases', `${cases.length} results`, caseBody),
  );
}

async function renderSearchView(token) {
  let data = { observations: [], cases: [] };
  if (state.searchQuery) {
    const result = await api(`/api/v1/search?q=${encodeURIComponent(state.searchQuery)}`);
    if (token !== state.renderToken) return null;
    if (!result.ok) throw new Error(errorMessage(result, 'Search could not be completed.'));
    data = result.data;
  }
  return renderSearch(data);
}

async function renderHandoffsView(token) {
  const [handoffsResult, membersResult] = await Promise.all([api('/api/v1/handoffs'), api('/api/v1/members')]);
  if (token !== state.renderToken) return null;
  if (!handoffsResult.ok) throw new Error(errorMessage(handoffsResult, 'Handoffs could not be loaded.'));
  const members = membersResult.ok && Array.isArray(membersResult.data.members) ? membersResult.data.members : [];
  const memberNames = new Map(members.map((member) => [member.principal_id, member.display_name]));
  const handoffs = Array.isArray(handoffsResult.data.handoffs) ? handoffsResult.data.handoffs : [];
  const listBody = handoffs.length
    ? handoffs.slice().reverse().map((handoff) => {
      const receiver = memberNames.get(handoff.receiver_principal_id) || 'Lab member';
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
          onclick: () => { void acknowledgeHandoff(handoff.handoff_id); },
        }));
      } else {
        actions.push(el('span', { class: 'pill warn', text: `Waiting for ${receiver}` }));
      }
      return row([
        el('p', { class: 'row-title', text: handoff.notes }),
        el('p', {
          class: 'row-sub',
          text: `${memberNames.get(handoff.created_by) || 'Lab member'} to ${receiver} · ${handoff.open_cases.length} open cases · ${handoff.waiting_decisions.length} waiting decisions · ${formatTime(handoff.created_at)}${handoff.acknowledged && handoff.acknowledgement ? ` · acknowledged ${formatTime(handoff.acknowledgement.acknowledged_at)}` : ''}`,
        }),
        (handoff.waiting_decisions || []).length
          ? el('p', { class: 'row-sub', text: `Waiting decisions: ${handoff.waiting_decisions.map((item) => `${item.capability} ${item.action_id}`).join(', ')}` })
          : null,
        (handoff.pauses && (handoff.pauses.global || (handoff.pauses.cases || []).length))
          ? el('p', { class: 'row-sub', text: `Pauses: global ${handoff.pauses.global ? 'active' : 'none'}; cases ${(handoff.pauses.cases || []).map((item) => item.case_id).join(', ') || 'none'}` })
          : null,
      ], actions);
    })
    : el('p', { class: 'empty', text: 'No handoffs recorded.' });

  const creator = state.me.can_write
    ? el('form', {
      class: 'form',
      onsubmit: (event) => {
        event.preventDefault();
        const receiver = event.currentTarget.elements.receiver_principal_id.value;
        const notes = event.currentTarget.elements.notes.value.trim();
        if (!receiver || !notes) {
          setNotice('Choose a receiver and enter handoff notes.', 'error');
          return;
        }
        void createHandoff(receiver, notes);
      },
    },
    el('label', { for: 'handoff-receiver', text: 'Receiver' }),
    el('select', { id: 'handoff-receiver', name: 'receiver_principal_id', required: 'required' },
      members.filter((member) => member.active && member.principal_id !== state.me.principal_id).map((member) => el('option', {
        value: member.principal_id, text: `${member.display_name} (${roleLabel(member.role)})`,
      })),
    ),
    el('label', { for: 'handoff-notes', text: 'Shift notes' }),
    el('textarea', { id: 'handoff-notes', name: 'notes', maxlength: '2000', required: 'required', placeholder: 'What should the next analyst know?' }),
    el('div', { class: 'actions' }, el('button', { class: 'button', type: 'submit', text: 'Record handoff' })),
    )
    : el('p', { class: 'empty', text: 'Viewers cannot create handoffs.' });

  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Handoffs' }),
      el('h1', { text: 'Shift handoffs' }),
      el('p', { text: 'Handoffs keep the open cases and waiting decisions with the next analyst.' }),
    ),
    section('Record a handoff', state.me.can_write ? 'Operator or owner' : 'Read only', creator),
    section('Recorded handoffs', `${handoffs.length} total`, listBody),
  );
}

async function createHandoff(receiverPrincipalId, notes) {
  setNotice(null);
  const result = await api('/api/v1/handoffs', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), receiver_principal_id: receiverPrincipalId, notes },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The handoff could not be recorded.'), 'error');
    return;
  }
  setNotice('Handoff recorded. The receiver can acknowledge it from Handoffs.', 'ok');
  await rerender();
}

async function acknowledgeHandoff(handoffId) {
  setNotice(null);
  const result = await api(`/api/v1/handoffs/${encodeURIComponent(handoffId)}/acknowledgements`, {
    method: 'POST',
    body: { v: '1.0', request_id: requestId() },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The handoff could not be acknowledged.'), 'error');
    return;
  }
  setNotice('Handoff acknowledged. Open cases, waiting decisions and pauses are yours now.', 'ok');
  await rerender();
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

function grantHistoryTable(revisions) {
  const list = Array.isArray(revisions) ? revisions : [];
  if (!list.length) return el('p', { class: 'empty', text: 'No revision history recorded.' });
  return el('div', { class: 'stack' }, list.slice().reverse().map((entry) => el('p', {
    class: 'row-sub',
    text: `Rev ${entry.revision} ${entry.change_kind} by ${entry.author} at ${formatTime(entry.recorded_at)} - status ${entry.grant.status}, limit ${entry.grant.limit.max_amount} USD, until ${formatTime(entry.grant.valid_until)}${entry.grant.revoked ? `, revoked: ${entry.grant.revoked.reason}` : ''}`,
  })));
}

function precedentHistoryView(revisions) {
  const list = Array.isArray(revisions) ? revisions : [];
  if (!list.length) return el('p', { class: 'empty', text: 'No precedent history recorded.' });
  return el('div', { class: 'stack' }, list.slice().reverse().map((entry) => el('p', {
    class: 'row-sub',
    text: `Rev ${entry.revision} ${entry.change_kind} by ${entry.author} at ${formatTime(entry.recorded_at)} - ${entry.instruction} (identities ${entry.identities.join(', ') || 'none'}; ${entry.valid_from} to ${entry.valid_until})${entry.revoked ? ` - revoked: ${entry.revoked.reason}` : ''}`,
  })));
}

function grantRows(auth) {
  if (!auth.grants.length) return [el('p', { class: 'empty', text: 'No standing grants recorded.' })];
  const canWrite = state.me.can_write;
  const rows = auth.grants.map((grant) => {
    const active = grant.status === 'active';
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
      el('span', { class: 'hint', text: 'Narrow max amount (USD)' }),
      el('input', { name: 'max_amount', type: 'number', min: '0', step: '1', value: String(grant.limit.max_amount), 'aria-label': `Max amount for ${grant.grant_id}` }),
      el('span', { class: 'hint', text: 'Narrow valid until (UTC ISO)' }),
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
    return el('tr', {},
      el('td', {},
        el('p', { class: 'row-title', text: grant.grant_id }),
        el('p', { class: 'row-sub', text: `revision ${grant.revision} - owner ${grant.grant_owner}` }),
        el('p', { class: 'row-sub', text: `updated ${formatTime(grant.updated_at)}` }),
      ),
      el('td', {},
        el('p', { text: `${grant.action} - ${grant.org_id} - class ${grant.invoice_class}` }),
        el('p', { class: 'row-sub', text: `targets ${grant.allowed_targets.join(', ') || 'none'}` }),
        el('p', { class: 'row-sub', text: `exclusions ${grant.exclusions.join(', ')}` }),
      ),
      el('td', {},
        el('p', { text: `Max ${grant.limit.max_amount} USD - ${grant.limit.max_targets} target` }),
        el('p', { class: 'row-sub', text: `${formatTime(grant.valid_from)} to ${formatTime(grant.valid_until)}` }),
        el('p', { class: 'row-sub', text: grant.evidence_condition }),
      ),
      el('td', {},
        el('span', { class: `pill ${active ? 'ok' : 'danger'}`, text: grant.status }),
        grant.revoked ? el('p', { class: 'row-sub', text: `Revoked by ${grant.revoked.by}: ${grant.revoked.reason}` }) : null,
      ),
      el('td', {}, controls.length ? el('div', { class: 'table-controls' }, controls) : el('span', { class: 'hint', text: 'Read only' })),
    );
  });
  return [el('table', { class: 'table' },
    el('thead', {}, el('tr', {},
      el('th', { text: 'Grant' }), el('th', { text: 'Scope' }), el('th', { text: 'Limit and window' }),
      el('th', { text: 'Status' }), el('th', { text: 'Controls' }),
    )),
    el('tbody', {}, rows),
  )];
}

function precedentForm(auth) {
  const form = auth.form || authorityDefaults();
  const editing = auth.editing;
  const openCases = auth.openCases || [];
  const caseIds = [];
  for (const entry of openCases) if (!caseIds.includes(entry.case_id)) caseIds.push(entry.case_id);
  for (const id of form.affected_cases || []) if (!caseIds.includes(id)) caseIds.push(id);
  const caseLabel = new Map(openCases.map((entry) => [entry.case_id, `${entry.scope.native_invoice_id} (${entry.scope.org_id})`]));
  return el('form', {
    class: 'form',
    onsubmit: (event) => {
      event.preventDefault();
      void submitPrecedent(event.currentTarget);
    },
  },
  el('label', { for: 'precedent-instruction', text: editing ? `Edit precedent ${editing.precedent_id} at revision ${editing.revision}` : 'Saved context instruction' }),
  el('textarea', { id: 'precedent-instruction', name: 'instruction', maxlength: '400', required: 'required', value: form.instruction }),
  el('label', { for: 'precedent-exception', text: 'Exception' }),
  el('textarea', { id: 'precedent-exception', name: 'exception', maxlength: '400', required: 'required', value: form.exception }),
  el('label', { for: 'precedent-org', text: 'Organization' }),
  el('input', { id: 'precedent-org', name: 'org_id', maxlength: '80', required: 'required', value: form.org_id }),
  el('label', { for: 'precedent-operation', text: 'Operation' }),
  el('select', { id: 'precedent-operation', name: 'operation' },
    el('option', { value: 'bill.hold', text: 'bill.hold', selected: form.operation === 'bill.hold' ? 'selected' : undefined })),
  el('label', { for: 'precedent-identities', text: 'Identities (comma separated)' }),
  el('input', { id: 'precedent-identities', name: 'identities', maxlength: '400', value: form.identities }),
  el('label', { for: 'precedent-from', text: 'Valid from (UTC ISO)' }),
  el('input', { id: 'precedent-from', name: 'valid_from', maxlength: '40', required: 'required', value: form.valid_from }),
  el('label', { for: 'precedent-until', text: 'Valid until (UTC ISO)' }),
  el('input', { id: 'precedent-until', name: 'valid_until', maxlength: '40', required: 'required', value: form.valid_until }),
  el('fieldset', { class: 'fieldset' },
    el('legend', { text: 'Affected cases (empty means any case in the organization)' }),
    caseIds.length
      ? caseIds.map((id) => el('label', { class: 'check' },
        el('input', { type: 'checkbox', name: 'affected_case', value: id, checked: (form.affected_cases || []).includes(id) ? 'checked' : undefined }),
        el('span', { text: caseLabel.get(id) || id }),
      ))
      : el('p', { class: 'empty', text: 'No open cases available.' }),
  ),
  el('label', { class: 'check' },
    el('input', { type: 'checkbox', name: 'narrow', checked: form.narrow ? 'checked' : undefined }),
    el('span', { text: 'Also narrow an existing grant (restriction)' }),
  ),
  el('label', { for: 'precedent-grant', text: 'Grant to narrow' }),
  el('select', { id: 'precedent-grant', name: 'grant_id' },
    el('option', { value: '', text: 'Select a grant...', selected: !form.grant_id ? 'selected' : undefined }),
    ...(auth.grants || []).map((grant) => el('option', {
      value: grant.grant_id,
      text: `${grant.grant_id} revision ${grant.revision} (${grant.status})`,
      selected: form.grant_id === grant.grant_id ? 'selected' : undefined,
    })),
  ),
  el('label', { for: 'precedent-max', text: 'Restriction max amount (USD)' }),
  el('input', { id: 'precedent-max', name: 'max_amount', type: 'number', min: '0', step: '1', value: form.max_amount }),
  el('label', { for: 'precedent-restricted-until', text: 'Restriction valid until (UTC ISO, optional)' }),
  el('input', { id: 'precedent-restricted-until', name: 'restricted_until', maxlength: '40', value: form.restricted_until }),
  el('p', { class: 'hint', text: 'Preview shows matching cases and any authority narrowing before saving. A precedent never grants rights.' }),
  el('div', { class: 'actions' },
    el('button', { class: 'button secondary', type: 'button', text: 'Preview', onclick: (event) => { void previewPrecedent(event.currentTarget.closest('form')); } }),
    el('button', { class: 'button', type: 'submit', text: editing ? 'Save precedent revision' : 'Save context as precedent' }),
    editing ? el('button', { class: 'button secondary', type: 'button', text: 'Cancel edit', onclick: () => { state.authority.editing = null; state.authority.form = authorityDefaults(); void rerender(); } }) : null,
  ),
  );
}

function precedentPreviewView(preview) {
  if (!preview) return null;
  const effect = preview.authority_effect || {};
  return el('div', { class: 'decision-sheet' },
    el('p', { class: 'row-title', text: `Preview: authority effect ${effect.kind || 'none'}` }),
    el('p', { class: 'row-sub', text: effect.summary || 'No authority changes from saving this context.' }),
    el('p', { class: 'row-sub', text: `Grants rights: no; grant ${effect.grant_id || 'none'}${effect.from_revision ? ` revision ${effect.from_revision} to ${effect.to_revision_preview}` : ''}; window ${effect.valid_from || 'unchanged'} to ${effect.valid_until || 'unchanged'}; targets removed ${(effect.targets_removed || []).join(', ') || 'none'}` }),
    el('p', { class: 'row-sub', text: `Matching cases: ${(preview.matching_cases || []).map((entry) => `${entry.native_invoice_id} (${entry.case_id})`).join(', ') || 'none'}` }),
  );
}

function precedentRows(auth) {
  if (!auth.precedents.length) return [el('p', { class: 'empty', text: 'No saved precedents yet.' })];
  const canWrite = state.me.can_write;
  return auth.precedents.slice().reverse().map((precedent) => {
    const active = precedent.status === 'active';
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
      el('p', { class: 'row-sub', text: `Valid ${formatTime(precedent.valid_from)} to ${formatTime(precedent.valid_until)} - affected cases ${precedent.affected_cases.join(', ') || 'any'} - author ${precedent.author}` }),
      precedent.restrictions_applied.length
        ? el('p', { class: 'row-sub', text: `Restrictions applied: ${precedent.restrictions_applied.map((item) => `${item.grant_id} rev ${item.from_revision} to ${item.to_revision}`).join(', ')}` })
        : null,
      precedent.revoked
        ? el('p', { class: 'row-sub', text: `Revoked by ${precedent.revoked.by} at ${formatTime(precedent.revoked.at)}: ${precedent.revoked.reason}` })
        : null,
    ], [el('span', { class: `pill ${active ? 'ok' : 'danger'}`, text: precedent.status })].concat(controls));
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
      text: `${entry.scope.native_invoice_id} (${entry.scope.org_id})`,
      selected: auth.checkCase === entry.case_id ? 'selected' : undefined,
    }))),
  el('input', { name: 'identities', maxlength: '300', value: auth.checkIdentities || '', placeholder: 'Identities, comma separated', 'aria-label': 'Precedent check identities' }),
  el('button', { class: 'button secondary', type: 'submit', text: 'Check saved precedents' }),
  );
  return el('div', { class: 'stack' },
    el('div', { class: 'heading' },
      el('p', { class: 'eyebrow', text: 'Authority' }),
      el('h1', { text: 'Grant and saved context' }),
      el('p', { text: 'Standing grants decide what may run without a click. Precedents only save context; they never grant rights. Operators may narrow; the owner controls enabling and global resume.' }),
    ),
    section('Standing grants', `${auth.grants.length} recorded`, grantRows(auth)),
    section('Save context as precedent', (auth.precedents || []).length ? `${auth.precedents.length} saved` : 'None saved', [precedentForm(auth), precedentPreviewView(auth.preview)]),
    section('Saved precedents', (auth.precedents || []).length ? `${auth.precedents.length} total` : 'None', precedentRows(auth)),
    section('Recurrence check', 'Matched or invalidated by changed fact', [checkForm, precedentCheckView(state.precedentCheck)]),
  );
}

async function renderAuthorityView(token) {
  const [grantsResult, precedentsResult, queueResult] = await Promise.all([
    api('/api/v1/authority'), api('/api/v1/precedents'), api('/api/v1/queue?view=open'),
  ]);
  if (token !== state.renderToken) return null;
  if (!grantsResult.ok) throw new Error(errorMessage(grantsResult, 'Authority could not be loaded.'));
  const prior = state.authority || {
    histories: {}, precedentHistories: {}, preview: null, editing: null,
    form: authorityDefaults(), checkCase: '', checkIdentities: 'vendor:changed-payee',
  };
  const openCases = queueResult.ok && Array.isArray(queueResult.data.items) ? queueResult.data.items : [];
  const auth = {
    ...prior,
    grants: Array.isArray(grantsResult.data.grants) ? grantsResult.data.grants : [],
    precedents: precedentsResult.ok && Array.isArray(precedentsResult.data.precedents) ? precedentsResult.data.precedents : [],
    openCases,
  };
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
  setNotice('Precedent preview updated. Preview grants no authority.', 'ok');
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
  setNotice(editing ? 'Precedent revised; previous revision kept in history.' : 'Precedent saved. It records context and grants no authority.', 'ok');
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
  const result = await api('/api/v1/authority/changes', {
    method: 'POST',
    body: { v: '1.0', request_id: requestId(), kind: 'revoke_grant', expected_revision: grant.revision, grant_id: grant.grant_id, reason: trimmed },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The grant could not be revoked.'), 'error');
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
    ? 'As lab owner you can change local ARES roles. Role changes take precedence over a new analyst default.'
    : 'Only the lab owner can manage membership. Your controls are read-only.';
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
  const result = await api(`/api/v1/members/${encodeURIComponent(principalId)}/role`, {
    method: 'POST', body: { role },
  });
  if (!result.ok) {
    setNotice(errorMessage(result, 'The role could not be changed.'), 'error');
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
      el('p', { text: 'Peers see this name across the lab. Changing it never changes who owns a case or who is recorded in audit history.' }),
    ),
    section('Current identity', 'Server resolved',
      el('dl', { class: 'kv' },
        el('dt', { text: 'Display name' }), el('dd', { text: me.display_name }),
        el('dt', { text: 'Role' }), el('dd', { text: roleLabel(me.role) }),
        el('dt', { text: 'Lab' }), el('dd', { text: me.lab_id }),
        el('dt', { text: 'Access' }), el('dd', { text: me.can_write ? 'Read and write within your role' : 'Read only' }),
      ),
    ),
    section('Change display name', me.can_write ? 'Name only' : 'Read only',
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
        el('label', { for: 'display-name', text: 'ARES display name' }),
        el('input', { id: 'display-name', name: 'display_name', maxlength: '80', value: me.display_name_override || '', placeholder: me.display_name }),
        el('p', { class: 'hint', text: 'Email addresses, account IDs and links are rejected. Role and lab cannot be changed here.' }),
        el('div', { class: 'actions' },
          el('button', { class: 'button', type: 'submit', text: 'Save name' }),
          el('button', {
            class: 'button secondary', type: 'button', text: 'Reset to default',
            onclick: () => { void updateDisplayName(null); },
          }),
        ),
        )
        : el('p', { class: 'empty', text: 'Viewers cannot change their profile in this slice.' }),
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

const COVERAGE_STATE_LABELS = {
  observed_and_detected: 'Observed and detected',
  telemetry_present_no_detection: 'Telemetry present but no detection',
  not_observable_in_lab: 'Not observable in this lab',
  no_evidence_yet: 'No evidence yet',
};

const COVERAGE_BASIS_LABELS = {
  controlled_synthetic_fixture: 'Fixture-only controlled synthetic fixture evidence, not naturally observed production activity and not qualifying coverage',
  lab_ingress_observations: 'Qualifying coverage over normal persisted lab ingress observations linked to investigation cases, not naturally observed production activity',
};

function coverageDetectionBlock(detection) {
  const cited = Array.isArray(detection.citations) ? detection.citations : [];
  const citedText = cited.map((citation) => `${citation.field}=${citation.value} (ref ${citation.evidence_ref})`).join('; ');
  const caseInfo = detection.linked_case || {};
  return el('div', { class: 'coverage-detection' },
    el('p', { class: 'row-title', text: `${detection.primary_technique.id} - ${detection.primary_technique.name}` }),
    el('p', { class: 'row-sub', text: `${detection.framework} ${detection.release} - tactic ${detection.tactic.id} ${detection.tactic.name}` }),
    el('p', { class: 'row-sub', text: `Behavior: ${detection.behavior_summary}` }),
    el('p', { class: 'row-sub', text: `Why: ${detection.why}` }),
    el('p', { class: 'row-sub', text: `Cited observed fields: ${citedText || 'none'}` }),
    el('p', { class: 'row-sub', text: `Evidence basis: ${COVERAGE_BASIS_LABELS[detection.evidence_basis] || detection.evidence_basis}` }),
    el('p', { class: 'row-sub' },
      'Linked investigation case: ',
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

function coverageTacticBlock(tactic) {
  const detections = Array.isArray(tactic.detections) ? tactic.detections : [];
  const label = COVERAGE_STATE_LABELS[tactic.state] || tactic.state;
  const detailChildren = [];
  if (detections.length) {
    for (const detection of detections) detailChildren.push(coverageDetectionBlock(detection));
  } else {
    detailChildren.push(el('p', { class: 'row-sub', text: 'No resolved detections are linked to this tactic.' }));
  }
  const telemetry = Array.isArray(tactic.telemetry_sources) ? tactic.telemetry_sources : [];
  if (telemetry.length) {
    detailChildren.push(el('p', {
      class: 'row-sub',
      text: `Telemetry sources: ${telemetry.map((source) => `${source.source} (${source.fields.join(', ')})`).join('; ')}`,
    }));
  }
  const detail = el('div', { class: 'coverage-detail', hidden: 'hidden' }, detailChildren);
  let toggle;
  const onClick = () => {
    const opening = detail.hidden;
    detail.hidden = !opening;
    toggle.setAttribute('aria-expanded', String(opening));
  };
  toggle = el('button', {
    class: 'coverage-tactic-button', type: 'button', 'aria-expanded': 'false',
    title: 'Show the detections, cases and source fields for this tactic',
    onclick: onClick,
  },
  el('span', { class: 'row-title', text: `${tactic.tactic.id} - ${tactic.tactic.name}` }),
  el('span', { class: 'row-sub', text: `${label}: ${tactic.reason}` }),
  );
  return el('div', {
    class: 'coverage-tactic', dataset: { tacticId: tactic.tactic.id, state: tactic.state },
  },
  el('div', { class: 'row' },
    el('div', { class: 'row-main' }, toggle),
    el('div', { class: 'row-actions' }, el('span', { class: 'pill', text: label })),
  ),
  detail,
  );
}

function coverageFrameworkSection(view) {
  const catalog = view.catalog || {};
  const counts = view.counts || {};
  const detected = Array.isArray(view.observed_and_detected_tactics) ? view.observed_and_detected_tactics : [];
  const observedCount = counts.observed_and_detected || 0;
  const minimum = view.minimum_target === null || view.minimum_target === undefined
    ? 'No minimum target applies to this catalog.'
    : observedCount >= view.minimum_target
      ? `Qualifying minimum target ${view.minimum_target}/${view.tactic_count} met; final V1 acceptance is recorded separately.`
      : `Qualifying minimum target ${view.minimum_target}/${view.tactic_count} not met (${observedCount} qualifying tactics); final V1 acceptance remains open.`;
  const headerMeta = `${observedCount}/${view.tactic_count} tactics observed and detected (qualifying coverage)`;
  const summary = el('div', {},
    el('p', { class: 'hint', text: view.target_note }),
    el('p', { class: 'row-sub', text: `Denominator ${view.tactic_count} tactics - ${minimum}` }),
    el('p', { class: 'row-sub', text: `Observed and detected ${observedCount} - Telemetry present but no detection ${counts.telemetry_present_no_detection || 0} - Not observable in this lab ${counts.not_observable_in_lab || 0} - No evidence yet ${counts.no_evidence_yet || 0}` }),
    el('p', { class: 'row-sub', text: `Represented tactics: ${detected.length ? detected.join(', ') : 'none'}` }),
  );
  const tacticBlocks = (Array.isArray(view.tactics) ? view.tactics : []).map(coverageTacticBlock);
  const unresolved = Array.isArray(view.unresolved_proposals) ? view.unresolved_proposals : [];
  const unlinked = Array.isArray(view.unlinked_mappings) ? view.unlinked_mappings : [];
  const gapBlocks = [];
  if (unresolved.length) {
    gapBlocks.push(el('p', { class: 'row-title', text: `Unresolved proposals (not counted): ${unresolved.length}` }));
    for (const item of unresolved) gapBlocks.push(el('p', { class: 'row-sub', text: `${item.behavior_id}: ${item.mapping.reason}` }));
  }
  if (unlinked.length) {
    gapBlocks.push(el('p', { class: 'row-title', text: `Unlinked mappings (not counted): ${unlinked.length}` }));
    for (const item of unlinked) gapBlocks.push(el('p', { class: 'row-sub', text: `${item.behavior_id}: ${item.reason}` }));
  }
  const pins = el('div', { class: 'coverage-pins' },
    el('p', { class: 'row-sub', text: `Catalog pin: ${catalog.name} ${catalog.release} (${catalog.format}) - ${catalog.tactic_count} tactics, ${catalog.technique_count} techniques` }),
    el('p', { class: 'row-sub', text: `Source ${catalog.source_url} - sha256 ${catalog.source_sha256} - pin commit ${catalog.pin_commit}` }),
    el('p', { class: 'row-sub', text: `Release ${catalog.release_url} - license ${catalog.license_url}` }),
    el('p', { class: 'row-sub', text: `Notice: ${catalog.notice}` }),
  );
  return section(`${catalog.name || view.framework} ${catalog.release || ''}`, headerMeta,
    [summary, ...tacticBlocks, ...gapBlocks, pins]);
}

async function renderCoverageView(token) {
  const result = await api('/api/v1/coverage');
  if (token !== state.renderToken) return null;
  const heading = el('div', { class: 'heading' },
    el('p', { class: 'eyebrow', text: 'Coverage' }),
    el('h1', { text: 'Framework coverage' }),
    el('p', { text: 'Two separate pinned-catalog views. Counts never combine frameworks and never equate taxonomy labels with full defense.' }),
  );
  if (!result.ok || !result.data) {
    return el('div', { class: 'stack' }, heading,
      section('Coverage', 'Unavailable', el('p', { class: 'empty', text: errorMessage(result, 'Coverage could not be loaded.') })));
  }
  const data = result.data;
  const basis = COVERAGE_BASIS_LABELS[data.evidence_basis] || data.evidence_basis;
  const scope = data.observation_scope;
  const scopeText = scope
    ? ` Normal lab ingress records considered ${scope.normal_ingress_records}; fixture-only records excluded ${scope.fixture_records_excluded}; legacy static simulation replay records excluded ${scope.legacy_simulation_replay_records_excluded}.`
    : '';
  const views = Array.isArray(data.views) ? data.views : [];
  return el('div', { class: 'stack' }, heading,
    el('p', { class: 'notice', text: `Evidence basis: ${basis}.${scopeText} Qualifying coverage counts only resolved detections over normal lab ingress records linked to a persisted investigation case. Earlier static simulation replay scores, fixture-only records and taxonomy labels are not qualifying coverage or final V1 acceptance; gaps stay open.` }),
    views.map((view) => coverageFrameworkSection(view)),
  );
}

async function rerender() {
  if (!state.me) {
    renderSignedOut();
    return;
  }
  renderShell();
  const token = ++state.renderToken;
  const route = parseHash();
  const view = document.getElementById('view');
  setActiveNav(route.name === 'case' || route.name === 'conversation' ? 'shift' : route.name);
  view.replaceChildren(el('p', { class: 'empty', text: 'Loading...' }));
  try {
    let node = null;
    if (route.name === 'shift') node = await renderShiftView(token);
    else if (route.name === 'queue') node = await renderQueueView(token);
    else if (route.name === 'case') node = await renderCaseView(token);
    else if (route.name === 'conversation') node = await renderConversationView(token);
    else if (route.name === 'authority') node = await renderAuthorityView(token);
    else if (route.name === 'search') node = await renderSearchView(token);
    else if (route.name === 'coverage') node = await renderCoverageView(token);
    else if (route.name === 'handoffs') node = await renderHandoffsView(token);
    else if (route.name === 'members') node = await renderMembersView(token);
    else if (route.name === 'profile') node = renderProfile();
    if (node && token === state.renderToken) view.replaceChildren(node);
  } catch (error) {
    if (token !== state.renderToken) return;
    view.replaceChildren(section('Unavailable', null,
      el('p', { class: 'empty', text: error instanceof Error ? error.message : 'The view could not be loaded.' }),
    ));
  }
}

async function boot() {
  window.addEventListener('hashchange', () => {
    state.caseEvidence = null;
    state.resolving = false;
    state.renderToken += 1;
    setNotice(null);
    if (state.overlay) closeConversationOverlay(false);
    void rerender();
  });
  let spaceHeld = false;
  window.addEventListener('keydown', (event) => {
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
  renderShell();
  await rerender();
}

boot().catch(() => {
  renderSignedOut();
});
