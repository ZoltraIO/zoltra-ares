// Draws the recorded facts of one delegated hold with DOM text nodes. The private
// candidate page and the public explorer share it, so both show the same facts.
// Each page decides which file it may draw before calling page(). No requests,
// cookies, storage, forms or controls, and no case facts are written here.
(function () {
  'use strict';

  let data;

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value !== null && value !== undefined) node.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const mono = (value) => el('span', { class: 'mono' }, value);
  const missing = (text) => el('span', { class: 'missing' }, text);
  const NOT_RECORDED = 'Not recorded in this file';
  const yesNo = (value) => (value === true ? 'Yes' : value === false ? 'No' : missing(NOT_RECORDED));

  // Machine values keep their exact stored time in the datetime attribute.
  function when(iso) {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) return missing(NOT_RECORDED);
    const text = date.toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
    });
    return el('time', { class: 'mono', datetime: iso }, `${text} UTC`);
  }

  function span(from, to) {
    const minutes = Math.floor((Date.parse(to) - Date.parse(from)) / 60000);
    const part = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
    if (!Number.isFinite(minutes) || minutes < 0) return null;
    if (minutes < 60) return part(minutes, 'minute');
    return [part(Math.floor(minutes / 60), 'hour'), minutes % 60 ? part(minutes % 60, 'minute') : null]
      .filter(Boolean).join(' ');
  }

  const money = (value, currency) => (typeof value === 'number'
    ? `${value.toFixed(2)} ${currency}` : missing(NOT_RECORDED));

  function facts(rows) {
    return el('dl', { class: 'facts' }, rows.map(([term, value]) => el('div', null,
      el('dt', null, term),
      el('dd', null, value === null || value === undefined ? missing(NOT_RECORDED) : value))));
  }

  function table(caption, heads, rows) {
    return el('table', { class: 'grid' },
      el('caption', { class: 'sr' }, caption),
      el('thead', null, el('tr', null, heads.map((head) => el('th', { scope: 'col' }, head)))),
      el('tbody', null, rows.map(([first, ...cells]) => el('tr', null,
        el('th', { scope: 'row' }, first),
        cells.map((cell, i) => el('td', { 'data-label': heads[i + 1] }, cell))))));
  }

  const KINDS = { human: 'Person', agent: 'Agent', service: 'Service' };
  const EXCLUDED = {
    release_other_hold: 'Release another hold',
    batch_action: 'Hold several invoices at once',
    transfer: 'Transfer money',
    deletion: 'Delete records',
    new_privilege: 'Gain a new permission',
    autonomous_grant_change: 'Change its own grant',
  };
  const CONDITION = {
    approval_payee_mismatch_at_current_revision: 'The approved payee must differ from the finance system\'s payee on the current version of the invoice',
  };
  const EXPIRY = {
    stop_new_holds_keep_applied_hold_until_released: 'No new holds. A hold already placed stays until it is released',
  };
  const REFUSED = { global_paused: 'Actions were paused across the lab' };
  // The file can say only that no confirmation was recorded. The page never implies one.
  const payeeConfirmed = (lapse) => missing(lapse.finance_payee_confirmation === 'none_recorded'
    ? 'None recorded from Finance' : NOT_RECORDED);
  // A stored sentence that names a time shows it the way the rest of the page does.
  function withTime(text, iso) {
    const [before, ...after] = String(text).split(iso);
    return after.length === 1 ? [before, when(iso), after[0]] : text;
  }
  const list = (items) => el('ul', { class: 'plain-list' }, items.map((item) => el('li', null, item)));
  const invoiceOf = (ref) => String(ref).split(':').pop();

  const SECTIONS = [
    ['summary', 'Summary'],
    ['holds', 'Two holds'],
    ['who', 'Who did what'],
    ['approval', 'Evidence and approval'],
    ['release', 'Hold, check, release'],
    ['authority', 'Authority'],
    ['gaps', 'What is missing'],
    ['source', 'Source'],
  ];
  function section(id, title, ...body) {
    return el('section', { class: 'block', id, 'aria-labelledby': `${id}-title` },
      el('h2', { id: `${id}-title`, tabindex: '-1' }, title), ...body);
  }

  function step(title, who, kind, at, ...what) {
    return el('li', null, el('h2', null, title), el('p', { class: 'who' }, who),
      el('p', { class: 'kind' }, kind), el('p', { class: 'what' }, ...what), when(at));
  }

  function summary() {
    const { attribution: a, action, authority } = data;
    const lapse = action.own_later_lapse;
    const execution = action.execution;
    const check = action.independent_check;
    const heldFor = span(execution.completed_at, lapse.appeared_at);
    const setupLead = span(authority.grant.setup_at, action.requested_at);
    return el('section', { id: 'summary', 'aria-labelledby': 'summary-title' },
      el('header', { class: 'page-head' },
        el('h1', { id: 'summary-title', tabindex: '-1' },
          'An agent held one invoice. Finance later released it.'),
        el('p', { class: 'lead' },
          'A customer disputed ', mono(data.case.invoice), ' for ',
          money(data.evidence.amount_minor / 100, data.evidence.currency),
          `. The hold used a standing grant the lab owner set up ${setupLead || ''} earlier. No person approved this hold on its own.`)),
      el('ol', { class: 'chain block', 'aria-label': 'Who chose, authorized, executed and checked the hold' },
        step('Chose the hold', a.chose_response.actor, KINDS[a.chose_response.actor_kind], action.requested_at,
          'Asked to hold one invoice.', missing('What started the agent\'s turn is unknown.')),
        step('Authorized it', a.authorized.actor, 'Person, lab owner', a.authorized.granted_at,
          'Set up standing grant ', mono(a.authorized.record_ref), ' in advance. The hold needed no separate decision.'),
        step('Executed it', a.executed.actor, `Service, writing as ${execution.erp_writer}`, execution.completed_at,
          'Placed the hold in the finance system.'),
        step('Checked it', a.independently_checked.actor, `Service, reading as ${check.reader}`, check.completed_at,
          'A separate billing account read the invoice again. It used the same connector service that placed the hold, so this is not a check by a separate service.')),
      el('div', { class: 'now block' },
        el('p', null, el('strong', null, lapse.current_on_hold ? 'Last reading: held.' : 'The hold is no longer in place.'),
          ` Finance released it${heldFor ? ` after ${heldFor}` : ''}.`),
        el('p', null, 'Last reading: ', money(lapse.current_outstanding_amount, data.evidence.currency),
          ` left to pay, ${lapse.current_status}, ${lapse.current_on_hold ? 'held' : 'not held'}. `,
          when(lapse.current_observed_at), '. This file has no newer reading.'),
        el('p', null, missing('Not recorded: why Finance released it, or any confirmation of the payee.')),
        el('p', null, 'An earlier hold on this case was a separate action. ',
          el('a', { href: '#holds' }, 'Compare the two holds'), '.')));
  }

  function who() {
    const a = data.attribution;
    const at = (iso, ref) => [when(iso), ' ', mono(ref)];
    const actor = (x, extra) => [mono(x.actor), `, ${extra || `${KINDS[x.actor_kind].toLowerCase()}, ${x.role}`}`];
    const manual = {
      grant_setup: 'Set up the standing grant',
      comparison_attestation: 'Compared the payee records and attested to the difference',
      finance_release: 'Released the hold. No reason or payee confirmation is recorded',
      customer_reply_context: 'Customer reply sent under the support account. Context only',
    };
    return section('who', 'Who did what',
      table('Each step, who did it and when', ['Step', 'Who', 'What', 'When and record'], [
        ['Created the activity', actor(a.created_activity), 'Recorded a billing dispute', at(a.created_activity.occurred_at, a.created_activity.record_ref)],
        ['Detected it', actor(a.detected_surfaced), ['Opened the case', missing(`Unknown: ${a.detected_surfaced.unknown}.`)], at(a.detected_surfaced.case_opened_at, a.detected_surfaced.record_ref)],
        ['Chose the inquiry', actor(a.chose_inquiry), [a.chose_inquiry.summary, missing(`Unknown: ${a.chose_inquiry.unknown}.`)],
          [missing('No separate time recorded'), ' ', mono(a.chose_inquiry.record_ref)]],
        ['Chose the response', actor(a.chose_response, 'agent'), ['Asked for the hold. An earlier turn failed at ', when(a.chose_response.prior_failed_turn_at), '.'], at(a.chose_response.completed_at, a.chose_response.record_ref)],
        ['Authorized it', actor(a.authorized), 'Standing grant, set up before the action', at(a.authorized.granted_at, a.authorized.record_ref)],
        ['Executed it', actor(a.executed, `service, writing as ${a.executed.erp_writer}`), 'Placed the hold', at(a.executed.completed_at, a.executed.work_ref)],
        ['Checked the effect', actor(a.independently_checked, `service, reading as ${a.independently_checked.erp_reader}`), 'Read the invoice and the comparison invoice with a separate account, through the same connector service', at(a.independently_checked.completed_at, a.independently_checked.work_ref)],
      ]),
      el('h3', null, 'Steps people took outside the agent\'s work'),
      table('Manual steps', ['Step', 'Who', 'When and record'], a.off_screen_manual_steps.map((item) => [
        manual[item.step] || item.step, [mono(item.actor), `, ${item.role}`], at(item.at, item.record_ref)])),
      a.authorized.setup_director_is_not_executing_account
        ? el('p', null, mono(a.authorized.actor), ' set up the grant but did not place the hold. The connector did, writing as ', mono(a.executed.erp_writer), '.') : null);
  }

  function approval() {
    const f = data.fresh_evidence;
    const { action_decision: decision, action_authorization: auth } = data.authority;
    return section('approval', 'The evidence check was not an approval',
      el('p', null, 'An operator confirmed what two records said. That is separate from permission to place the hold.'),
      el('div', { class: 'pair' },
        el('div', { class: 'card', id: 'attestation' },
          el('h3', null, 'Evidence attestation'),
          facts([
            ['Attested by', [mono(f.decided_by), `, ${f.decided_role}`]],
            ['When', when(f.decided_at)],
            ['Approved payee', f.approved_payee],
            ['Finance system', f.erp_payee],
            ['Invoice version', [when(f.invoice_revision), f.invoice_revision === data.action.execution.before.modified_at ? ', the version the hold was placed on' : '']],
            ['Record', mono(f.attestation_ref)],
          ])),
        el('div', { class: 'card', id: 'approval-state' },
          el('h3', null, 'Approval of this hold'),
          facts([
            ['Decision', decision.state === 'not_required' ? 'None. The grant did not require one' : decision.state],
            ['Decided by', decision.principal_id || 'Nobody'],
            ['Decisions stored', String(data.authority.per_action_decision_rows)],
            ['Permission used', ['Standing grant ', mono(auth.grant_ref), `, revision ${auth.grant_revision}`]],
            ['Grant checked', when(auth.checked_at)],
          ]))));
  }

  function release() {
    const { action } = data;
    const { before, after } = action.execution;
    const lapse = action.own_later_lapse;
    const check = action.independent_check;
    const peer = action.peer;
    const currency = data.evidence.currency;
    const { authorized } = data.attribution;
    return section('release', 'The agent\'s hold and the later release',
      el('div', { class: 'pair' },
        el('div', { class: 'card', id: 'original-hold' },
          el('h3', null, 'Hold, chosen by the agent'),
          facts([
            ['Allowed by', [mono(authorized.actor), `, ${authorized.role}, through standing grant `, mono(authorized.record_ref), '. No separate approval']],
            ['Placed', when(action.execution.completed_at)],
            ['Left to pay', [money(after.outstanding_amount, currency), ', read ', when(after.observed_at)]],
            ['Account used', mono(action.execution.erp_writer)],
          ])),
        el('div', { class: 'card', id: 'finance-release' },
          el('h3', null, 'Later release, by Finance'),
          facts([
            ['Released by', [mono(lapse.released_by), `, ${KINDS[lapse.released_by_kind].toLowerCase()}`]],
            ['Account used', [mono(lapse.released_under_account),
              lapse.released_under_account === action.execution.erp_writer ? ', the same account that placed the hold' : '']],
            ['Released', when(lapse.appeared_at)],
            ['What changed', `On hold went from ${after.on_hold ? 'Yes' : 'No'} to ${lapse.current_on_hold ? 'Yes' : 'No'}. Workflow went from ${after.workflow_state} to ${lapse.current_workflow_state}`],
            ['Left to pay', [money(lapse.current_outstanding_amount, currency), ', read ', when(lapse.current_observed_at)]],
            ['ARES noticed', [when(lapse.observed_at), ` (${span(lapse.appeared_at, lapse.observed_at)} later)`]],
            ['Status', lapse.status_label],
            ['Reason', missing(NOT_RECORDED)],
            ['Payee confirmation', payeeConfirmed(lapse)],
            ['Afterward', `${lapse.owner_notified ? 'The lab owner was notified. ' : ''}${lapse.no_new_write_sent ? 'No new hold was sent.' : ''}`],
          ]))),
      el('h3', { id: 'billing-check' }, 'What the billing reader checked'),
      el('p', null, mono(check.reader), ' read both invoices again, ', when(check.completed_at), '. It is a separate account from the one that placed the hold. Both used the same connector service.'),
      table('What the billing reader found on each invoice', ['Invoice', 'On hold', 'Status', 'Workflow', 'Invoice last changed'], [
        [mono(data.case.invoice), yesNo(check.invoice_on_hold), missing('Not recorded for this check'), check.invoice_workflow_state, when(check.invoice_modified_at)],
        [mono(peer.invoice), yesNo(check.peer_on_hold), check.peer_status, check.peer_workflow_state, when(check.peer_modified_at)],
      ]),
      el('p', null, `${check.due_rechecks_executed} later scheduled checks found the hold in place. The last was `, when(check.last_confirmed_at), '.'),
      el('h3', null, 'The disputed invoice at each reading'),
      table('Invoice state before the hold, after the hold and after the release',
        [mono(data.case.invoice), 'Before', 'Held', 'After release'], [
          ['On hold', yesNo(before.on_hold), yesNo(after.on_hold), yesNo(lapse.current_on_hold)],
          ['Status', before.status, after.status, lapse.current_status],
          ['Workflow', before.workflow_state, after.workflow_state, lapse.current_workflow_state],
          ['Left to pay', money(before.outstanding_amount, currency), money(after.outstanding_amount, currency), money(lapse.current_outstanding_amount, currency)],
          ['Reading taken', when(before.observed_at), when(after.observed_at), when(lapse.current_observed_at)],
          ['Invoice changed', when(before.modified_at), when(after.modified_at), when(lapse.current_revision)],
        ]),
      el('p', { class: 'note' }, withTime(lapse.payment_claim_limit, lapse.current_observed_at)),
      el('h3', null, 'Cost, and what was left alone'),
      facts([
        ['Expected cost', action.business_impact.summary],
        ['Business check', [action.business_impact.business_health === 'healthy' ? 'Healthy' : action.business_impact.business_health, ', recorded ', when(action.business_impact.recorded_at)]],
        ['Invoice affected', action.business_impact.affected_target_refs.map((ref) => mono(invoiceOf(ref)))],
        ['Left alone', [mono(peer.invoice), `, ${money(peer.outstanding_amount, currency)}. ${peer.status}, ${peer.on_hold ? 'held' : 'not held'}, and ${peer.unchanged_across_rechecks ? 'unchanged at every check' : 'changed at a later check'}`]],
      ]));
  }

  // Two holds with the same amount are easy to confuse, so each keeps its own approval, reading and time.
  function holds() {
    const { action } = data;
    const { authorized } = data.attribution;
    const lapse = action.own_later_lapse;
    const { prior_human_hold: prior, refused_test_hold: refused } = data.not_attributed;
    const currency = data.evidence.currency;
    const check = action.independent_check;
    return section('holds', 'Two holds on this case, kept apart',
      el('p', null, 'These are separate actions. The earlier hold is not evidence for the agent\'s hold.'),
      table('The agent\'s hold and the earlier hold, side by side', ['', 'Agent\'s hold', 'Earlier hold, by a person'], [
        ['Action', mono(action.alias), mono(prior.alias)],
        ['Requested by', [mono(action.requester), ', ', when(action.requested_at)], [mono(prior.requested_by), ', ', when(prior.requested_at)]],
        ['Allowed by', [mono(authorized.actor), ', standing grant set up ', when(authorized.granted_at), '. No separate approval'],
          [mono(prior.approved_by), ', approved that hold ', when(prior.approved_at)]],
        ['Checked by the billing reader', [`${check.invoice_on_hold ? 'Yes, found held' : 'Yes, found not held'}, `, when(check.completed_at)], missing(NOT_RECORDED)],
        ['How it ended', [`${lapse.reason_label}, `, when(lapse.appeared_at)], [`${prior.reason_label}, `, when(prior.appeared_at)]],
        ['Left to pay after release', money(lapse.current_outstanding_amount, currency), money(prior.current_outstanding_amount, currency)],
        ['Reading taken', when(lapse.current_observed_at), when(prior.current_observed_at)],
        ['Status', lapse.status_label, prior.status_label],
        ['Still unknown', missing('Why Finance released it. No payee confirmation is recorded'), missing('Why Finance released it. This file holds no reason or payee record for it')],
      ]),
      el('h3', null, 'A request that was refused'),
      facts([
        ['Action', mono(refused.alias)],
        ['Requested by', [mono(refused.requested_by), ', ', when(refused.requested_at)]],
        ['Refused', [when(refused.refused_at), `. ${REFUSED[refused.refused_code] || refused.refused_code}`]],
      ]));
  }

  function authority() {
    const g = data.authority.grant;
    const edge = data.action.intervention_boundary;
    return section('authority', 'What the agent was allowed to do',
      facts([
        ['Grant', [mono(g.alias), `, revision ${g.revision}`]],
        ['Set up by', [mono(g.granted_by), `, ${g.granted_by_role}, `, when(g.setup_at)]],
        ['Status when read', g.effective_status_at_read === 'expired_by_time'
          ? ['Expired. The stored record still says ', g.stored_status, '. Read ', when(g.read_at)] : g.stored_status],
        ['Valid', [when(g.valid_from), ' to ', when(g.valid_until)]],
        ['Allowed action', ['Hold ', g.allowed_targets.map((ref) => mono(invoiceOf(ref)))]],
        ['Limit', `${g.limit.max_targets} invoice, up to ${money(g.limit.max_amount, g.limit.currency)}`],
        ['Condition', CONDITION[g.evidence_condition] || mono(g.evidence_condition)],
        ['Not allowed', g.exclusions.map((x) => EXCLUDED[x] || x).join('. ')],
        ['When it ends', EXPIRY[g.expiry_behavior] || mono(g.expiry_behavior)],
        ['Where a person can step in', edge.reversal],
        ['What people did', [mono(edge.actual_release_by), ' released the hold, ', when(edge.actual_release_at),
          edge.no_takeovers_on_case ? '. Nobody took over the case' : '']],
      ]));
  }

  function gaps() {
    const absent = data.absent_records;
    return section('gaps', 'What is missing',
      el('h3', null, 'Unknown'),
      list(data.attribution.unknowns.map((item) => item.charAt(0).toUpperCase() + item.slice(1))),
      el('h3', null, 'No record exists'),
      facts([
        ['Reason for release', missing('None recorded from Finance')],
        ['Payee confirmation', payeeConfirmed(data.action.own_later_lapse)],
        ['Finding', absent.case_scoped_finding === null ? missing('None recorded by a person for this case') : null],
        ['Handoff', absent.case_scoped_handoff === null
          ? missing(`None covers this action. ${absent.lab_wide_handoffs} other handoffs in the lab are not used here`) : null],
      ]));
  }

  function source(kind, approvalRows) {
    const p = data.provenance;
    return section('source', 'Source and limits',
      el('h3', null, `${data.limits.length} limits on this ${kind}`),
      el('ol', { class: 'limits' }, data.limits.map((item) => el('li', null, item))),
      el('h3', null, 'Source records'),
      facts([
        ['Evidence file', [p.evidence_label, ', ', when(p.evidence_generated_at)]],
        ['Evidence SHA-256', mono(p.evidence_sha256)],
        ...Object.entries(p.receipt_sha256).map(([name, hash]) => [name, mono(hash)]),
        ['Built on commit', mono(p.public_base_commit)],
        ['Built', p.built_offline && !p.live_read ? 'Offline, from saved records. Nothing was read live' : missing(NOT_RECORDED)],
        ['Publication approval', p.publication_approval === 'none_recorded' ? missing('None recorded') : p.publication_approval],
        ...approvalRows,
        ['Redaction', p.redaction],
      ]));
  }

  // kind names the file in the source section; approvalRows are the page's own approval facts.
  function draw(bundle, kind, approvalRows) {
    data = bundle;
    return el('div', { class: 'page delegated' }, summary(), holds(), who(), approval(), release(), authority(), gaps(),
      source(kind, approvalRows || []));
  }

  // The sections exist only after drawing, so a link opened directly to one is followed here.
  function followLinks() {
    const follow = () => {
      const title = document.getElementById(`${window.location.hash.slice(1)}-title`);
      if (!title) return;
      title.closest('section').scrollIntoView();
      title.focus({ preventScroll: true });
    };
    window.addEventListener('hashchange', follow);
    // After load, so the browser's own handling of the address doesn't take the focus back.
    if (document.readyState === 'complete') setTimeout(follow, 0);
    else window.addEventListener('load', () => { setTimeout(follow, 0); });
  }

  // An approval names one exact file by its SHA-256. The approved export differs from
  // that file only in the fixed header text below, so the page puts the original text
  // back, hashes it and compares. Any changed, missing or added fact stops the match.
  const APPROVED_HEADER = {
    kind: 'approved_frozen_delegated_export',
    label: 'Approved frozen, redacted delegated case',
    approval_status: 'approved',
    publication_allowed: true,
    read_only: true,
    gate_status: 'APPROVED_FOR_PUBLICATION',
  };
  const APPROVED_NOTICE = 'Approved frozen export of one real delegated action, built offline from reviewed records. Read-only; approval is recorded for this exact redacted artifact.';
  const APPROVED_LIMIT = 'Approved frozen delegated export. Approval is recorded for this exact redacted artifact; the public explorer example is replaced only by publishing this approved export.';
  const ORIGINAL_HEADER = {
    kind: 'unapproved_frozen_export_candidate',
    label: 'Unapproved frozen export candidate',
    approval_status: 'not_approved',
    publication_allowed: false,
    read_only: true,
    gate_status: 'OPEN',
  };
  const ORIGINAL_NOTICE = 'Private frozen export candidate built offline from reviewed records. Not approved for publication; public example unchanged; gate OPEN.';
  const ORIGINAL_LIMIT = 'Unapproved frozen export candidate. Not published or an approved frozen export; the public explorer example is unchanged and the P16 gate remains OPEN.';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function originalText(bundle) {
    const { approval: _approval, ...original } = bundle;
    const { source_candidate_sha256: _hash, ...provenance } = bundle.provenance;
    const { exported_at, exported_date } = bundle.frozen;
    return `${JSON.stringify({
      ...original,
      frozen: { ...ORIGINAL_HEADER, exported_at, exported_date, notice: ORIGINAL_NOTICE },
      provenance: { ...provenance, builder: 'delegated-export-candidate-v1', publication_approval: 'none_recorded' },
      limits: [ORIGINAL_LIMIT, ...bundle.limits.slice(1)],
    }, null, 2)}\n`;
  }

  // A real UTC time, not one the browser rolled over from an impossible date.
  function utc(value) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return NaN;
    const time = Date.parse(value);
    return Number.isNaN(time) || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19) ? NaN : time;
  }

  async function isApproved(bundle) {
    try {
      const { frozen, approval: record, provenance, limits } = bundle;
      const { exported_at, exported_date } = frozen;
      const hash = record.candidate_sha256;
      if (!same(frozen, { ...APPROVED_HEADER, exported_at, exported_date, notice: APPROVED_NOTICE }) ||
          !same(Object.keys(record), ['kind', 'decision', 'candidate_sha256', 'approved_at', 'approved_by']) ||
          record.kind !== 'delegated_export_publication_approval' || record.decision !== 'approved' ||
          typeof record.approved_by !== 'string' || !record.approved_by.trim() ||
          !(utc(record.approved_at) >= utc(exported_at)) ||
          !/^[0-9a-f]{64}$/.test(hash) || provenance.source_candidate_sha256 !== hash ||
          provenance.builder !== 'delegated-approved-export-v1' || provenance.publication_approval !== 'approved' ||
          limits[0] !== APPROVED_LIMIT ||
          bundle.action.requester_kind !== 'agent' || bundle.authority.action_decision.state !== 'not_required') return false;
      const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(originalText(bundle)));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('') === hash;
    } catch {
      return false;
    }
  }

  window.ARES_DELEGATED_CASE = {
    el, mono, when, draw, followLinks, isApproved,
    links: () => SECTIONS.map(([id, label]) => el('a', { href: `#${id}` }, label)),
  };
})();
