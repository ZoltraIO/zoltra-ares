// Frozen explorer renderer. Reads one static exported snapshot and draws it with
// DOM text nodes only. It makes no requests, sets no cookies, has no form and
// offers no write control.
(function () {
  'use strict';

  const bundle = window.ARES_EXPLORER_SNAPSHOT;
  const main = document.getElementById('main');
  const frozenBar = document.getElementById('frozen');
  const tabsBox = document.getElementById('tabs');
  const foot = document.getElementById('foot');

  const SECTIONS = [
    { id: 'explore', label: 'Explore' },
    { id: 'evidence', label: 'Evidence' },
    { id: 'finding', label: 'Finding' },
    { id: 'actions', label: 'Actions' },
    { id: 'handoff', label: 'Handoff' },
  ];

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === null || value === undefined) continue;
        node.setAttribute(key, String(value));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function mono(value) { return el('span', { class: 'mono' }, String(value)); }
  function chip(text, extra) { return el('span', { class: 'chip' + (extra ? ' ' + extra : '') }, text); }

  function facts(rows) {
    const dl = el('dl', { class: 'facts' });
    for (const [term, value, style] of rows) {
      if (value === null || value === undefined) continue;
      const dd = el('dd');
      if (style === 'mono') dd.append(mono(value));
      else dd.append(String(value));
      dl.append(el('div', null, el('dt', null, term), dd));
    }
    return dl;
  }

  function labelReason(code) {
    const labels = {
      outside_standing_grant: 'Outside any standing grant',
      release_requires_operator: 'Release requires a human decision',
      awaiting_operator: 'Awaiting a human decision',
      approved: 'Approved',
      declined: 'Declined',
      not_required: 'Decision not required',
      executed: 'Executed',
      awaiting_decision: 'Waiting for a decision',
      operator_decision: 'Approved by a human decision',
      standing_grant: 'Standing grant',
      held: 'Held',
      released: 'Released',
    };
    return labels[code] || String(code || 'Not set');
  }

  function boolText(value) { return value === true ? 'Yes' : value === false ? 'No' : 'Unknown'; }

  function invoiceFacts(prefix, invoice) {
    if (!invoice) return [];
    return [
      [`${prefix} workflow state`, invoice.workflow_state],
      [`${prefix} on hold`, boolText(invoice.on_hold)],
      [`${prefix} outstanding`, `${invoice.outstanding_amount} ${bundle.evidence.currency}`],
      [`${prefix} modified at`, invoice.modified_at, 'mono'],
      [`${prefix} modified by`, invoice.modified_by, 'mono'],
    ];
  }

  function pageHead(section, title, lead) {
    const head = el('header', { class: 'page-head' },
      el('p', { class: 'crumbs' },
        el('a', { href: '#/explore' }, 'Explore'), ' / ', section),
      el('div', { class: 'title-line' },
        el('h1', null, title),
        chip(bundle.frozen.label, 'chip-frozen')));
    if (lead) head.append(el('p', { class: 'lead' }, lead));
    return head;
  }

  function nextLinks(links) {
    const nav = el('nav', { class: 'next-links', 'aria-label': 'Next section' });
    for (const [href, text] of links) nav.append(el('a', { href }, text));
    return nav;
  }

  function exploreSection() {
    const c = bundle.case;
    const hold = bundle.actions.find((item) => item.capability === 'bill.hold');
    const release = bundle.actions.find((item) => item.capability === 'bill.release');
    const outcome = el('dl', { class: 'outcome-grid' },
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Invoice hold placed'),
        el('dd', null, hold && hold.decided.after ? boolText(hold.decided.after.on_hold) : 'Not recorded')),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Release confirmed from readback'),
        el('dd', null, release && release.decided.release ? boolText(release.decided.release.confirmed) : 'Not recorded')),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Peer invoice untouched'),
        el('dd', null, boolText(bundle.outcome.peer_untouched))),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Native writes'),
        el('dd', null, mono(bundle.outcome.native_applies))),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Standing grants used'),
        el('dd', null, mono(bundle.outcome.standing_grants))));
    return el('div', { class: 'page' },
      pageHead('Explore', 'One invoice held, then released after human review',
        'A supplier invoice raised for review. A lab owner approved one narrow hold, then approved its release after Finance confirmed the payee.'),
      el('p', { class: 'muted' },
        'Approved frozen, redacted case. Exported ',
        mono(bundle.frozen.exported_date),
        '. Read-only snapshot with explorer aliases in place of live identifiers.'),
      facts([
        ['Invoice', c.invoice, 'mono'],
        ['Organization', c.org, 'mono'],
        ['Lab', c.lab, 'mono'],
        ['Case', c.alias, 'mono'],
        ['Status', c.status],
        ['Case owner', c.owner, 'mono'],
        ['Revision', String(c.revision), 'mono'],
        ['Opened at', c.opened_at, 'mono'],
      ]),
      outcome,
      el('section', { class: 'block' },
        el('h2', null, 'What was observed'),
        el('p', null, c.observed)),
      el('section', { class: 'block' },
        el('h2', null, 'Why related'),
        el('p', null, c.why_related)),
      el('section', { class: 'block' },
        el('h2', null, 'What changed'),
        el('p', null, c.what_changed)),
      el('section', { class: 'block' },
        el('h2', null, 'Business impact'),
        el('p', null, c.business_impact)),
      el('section', { class: 'block' },
        el('h2', null, 'Human decision'),
        el('p', null, c.human_decision)),
      nextLinks([
        ['#/evidence', 'Read the evidence'],
        ['#/finding', 'Read the finding'],
        ['#/actions', 'See the hold and release'],
      ]));
  }

  function evidenceSection() {
    const ev = bundle.evidence;
    return el('div', { class: 'page' },
      pageHead('Evidence', 'Evidence record',
        'One billing record, kept as received. Explorer aliases replace the live identifiers.'),
      el('div', { class: 'card' },
        facts([
          ['Record', ev.ref, 'mono'],
          ['Operation', ev.operation, 'mono'],
          ['Result', ev.result, 'mono'],
          ['Occurred at', ev.occurred_at, 'mono'],
          ['Received at', ev.received_at, 'mono'],
          ['Actor', ev.actor, 'mono'],
          ['Actor kind', ev.actor_kind],
          ['Legacy source record', ev.native_record, 'mono'],
          ['Source revision', String(ev.source_revision), 'mono'],
          ['Organization', ev.org, 'mono'],
          ['Source', ev.source, 'mono'],
          ['Invoice', ev.invoice, 'mono'],
          ['Amount', `${ev.amount_minor} minor units (${(ev.amount_minor / 100).toFixed(2)} ${ev.currency})`, 'mono'],
          ['Currency', ev.currency],
        ])),
      el('section', { class: 'block' },
        el('h2', null, 'What this record does not show'),
        el('p', { class: 'note' }, ev.gap)),
      nextLinks([
        ['#/finding', 'Read the finding'],
        ['#/actions', 'See the hold and release'],
      ]));
  }

  function findingSection() {
    const f = bundle.finding;
    const contrary = el('ul', { class: 'plain-list' },
      f.contrary_evidence.map((item) => el('li', null, item)));
    return el('div', { class: 'page' },
      pageHead('Finding', 'Recorded finding',
        'A finding written by the shift operator. It cites the evidence record and keeps its uncertainty visible.'),
      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('h2', null, f.subject),
          chip(`Severity: ${f.severity}`, 'chip-strong')),
        facts([
          ['Finding', f.alias, 'mono'],
          ['Authored by', f.authored_by, 'mono'],
          ['Recorded at', f.recorded_at, 'mono'],
          ['Evidence cited', f.evidence_refs.join(', '), 'mono'],
        ]),
        el('section', { class: 'block' },
          el('h3', null, 'Observed behavior'),
          el('p', null, f.observed_behavior)),
        el('section', { class: 'block' },
          el('h3', null, 'Why it matters'),
          el('p', null, f.why)),
        el('section', { class: 'block' },
          el('h3', null, 'Contrary evidence'),
          contrary),
        el('section', { class: 'block' },
          el('h3', null, 'Uncertainty'),
          el('p', null, f.uncertainty))),
      nextLinks([
        ['#/evidence', 'Back to the evidence'],
        ['#/actions', 'See the hold and release'],
      ]));
  }

  function actionCard(action) {
    const isHold = action.capability === 'bill.hold';
    const title = isHold ? 'Hold request' : 'Release request';
    const waiting = action.waiting;
    const decided = action.decided;
    const resultRows = invoiceFacts('Before', decided.before).concat(invoiceFacts('After', decided.after));
    const body = el('div', { class: 'card' });
    body.append(
      el('div', { class: 'card-head' },
        el('h2', null, title),
        el('div', { class: 'chips' },
          chip(isHold ? 'Bill hold' : 'Bill release', 'chip-mono'),
          chip(labelReason(decided.outcome), 'chip-strong'),
          chip(labelReason(decided.status)))),
      facts([
        ['Action', action.alias, 'mono'],
        ['Target', action.target_ref, 'mono'],
        ['Peer invoice', action.peer_ref, 'mono'],
        ['Prior hold', action.hold_action, 'mono'],
        ['Requested by', action.requested_by, 'mono'],
        ['Requested at', action.requested_at, 'mono'],
        ['Recheck at', action.recheck_at, 'mono'],
      ]));
    body.append(
      el('section', { class: 'block' },
        el('h3', null, 'Before the decision'),
        facts([
          ['Status', labelReason(waiting.status)],
          ['Reason', labelReason(waiting.reason)],
          ['Decision', labelReason(waiting.decision_state)],
          ['Authorization', 'None yet'],
        ]),
        el('blockquote', null, waiting.decision_gap)),
      el('section', { class: 'block' },
        el('h3', null, 'The request'),
        facts([
          ['Purpose', action.purpose],
          ['Expected effect', action.expected_effect],
          ['Impact', action.impact],
          ['Undo', action.undo],
          ['If no one replies', action.no_reply],
        ])),
      el('section', { class: 'block' },
        el('h3', null, 'Human decision'),
        facts([
          ['Decision', labelReason(decided.decision_state)],
          ['Decided by', decided.decided_by, 'mono'],
          ['Decided at', decided.decided_at, 'mono'],
          ['Authorization', labelReason(decided.authorization)],
        ]),
        el('blockquote', null, decided.reason)),
      el('section', { class: 'block' },
        el('h3', null, 'Recorded result'),
        facts([
          ['Status', labelReason(decided.status)],
          ['Target outcome', labelReason(decided.outcome)],
          ['Workflow action', decided.workflow_action],
          ['Approval evidence', decided.approval_ref, 'mono'],
          ['Detail', decided.detail],
        ].concat(resultRows))));
    if (decided.release) {
      const rel = decided.release;
      body.append(el('section', { class: 'block' },
        el('h3', null, 'Release readback'),
        facts([
          ['Released', boolText(rel.released)],
          ['Confirmed from readback', boolText(rel.confirmed)],
          ['On hold now', boolText(rel.on_hold)],
          ['Workflow state now', rel.workflow_state],
          ['Outstanding amount unchanged', boolText(rel.outstanding_unchanged)],
          ['Peer invoice', rel.peer_ref, 'mono'],
          ['Peer untouched', boolText(rel.peer_untouched)],
          ['Peer on hold', boolText(rel.peer_on_hold)],
          ['Checked at', rel.checked_at, 'mono'],
        ])));
    }
    return body;
  }

  function actionsSection() {
    return el('div', { class: 'page' },
      pageHead('Actions', 'Hold and release',
        'Nothing ran on its own. No standing grant covered either step, so both waited for a human decision and each native write was read back.'),
      ...bundle.actions.map(actionCard),
      nextLinks([
        ['#/handoff', 'Read the handoff'],
        ['#/explore', 'Back to the case'],
      ]));
  }

  function handoffSection() {
    const h = bundle.handoff;
    const o = bundle.outcome;
    return el('div', { class: 'page' },
      pageHead('Handoff', 'Shift handoff',
        'The operator handed the open case to the lab owner. The owner acknowledged it and the case stayed open.'),
      el('div', { class: 'card' },
        facts([
          ['Handoff', h.alias, 'mono'],
          ['Created by', h.created_by, 'mono'],
          ['Receiver', h.receiver, 'mono'],
          ['Created at', h.created_at, 'mono'],
          ['Open cases in handoff', String(h.open_cases), 'mono'],
          ['Waiting decisions', String(h.waiting_decisions), 'mono'],
          ['Acknowledged', boolText(h.acknowledged)],
          ['Acknowledged by', h.acknowledged_by, 'mono'],
          ['Acknowledged at', h.acknowledged_at, 'mono'],
        ]),
        el('section', { class: 'block' },
          el('h3', null, 'Notes'),
          el('blockquote', null, h.notes))),
      el('section', { class: 'block' },
        el('h2', null, 'Final readback'),
        facts([
          ['Invoice on hold', boolText(o.native_on_hold)],
          ['Workflow state', o.workflow_state],
          ['Peer invoice untouched', boolText(o.peer_untouched)],
          ['Native writes', String(o.native_applies), 'mono'],
          ['Standing grants used', String(o.standing_grants), 'mono'],
          ['Actions recorded', String(o.actions_recorded), 'mono'],
        ])),
      nextLinks([
        ['#/explore', 'Back to the case'],
        ['#/actions', 'Back to the actions'],
      ]));
  }

  function unknownSection() {
    return el('div', { class: 'page' },
      el('h1', null, 'Section not found'),
      el('p', { class: 'lead' }, 'That page is not part of this frozen case.'),
      nextLinks([['#/explore', 'Back to Explore']]));
  }

  const RENDERERS = {
    explore: exploreSection,
    evidence: evidenceSection,
    finding: findingSection,
    actions: actionsSection,
    handoff: handoffSection,
  };

  function currentRoute() {
    const hash = window.location.hash || '';
    if (!hash.startsWith('#/')) return 'explore';
    return hash.slice(2).replace(/\/+$/, '') || 'explore';
  }

  function renderTabs(active) {
    tabsBox.replaceChildren();
    for (const section of SECTIONS) {
      const link = el('a', {
        href: `#/${section.id}`,
        'aria-current': section.id === active ? 'page' : null,
      }, section.label);
      tabsBox.append(link);
    }
  }

  function render() {
    if (!bundle || typeof bundle !== 'object' || !bundle.frozen || !bundle.case) {
      frozenBar.replaceChildren(el('strong', null, 'Snapshot missing.'),
        el('span', null, 'This page needs its exported case file. No live data is loaded.'));
      main.replaceChildren(el('div', { class: 'page' },
        el('h1', null, 'The frozen case did not load'),
        el('p', { class: 'lead' }, 'The exported case file is missing or unreadable.')));
      return;
    }
    if (!frozenBar.childElementCount) {
      frozenBar.append(
        el('strong', null, bundle.frozen.label),
        el('span', null, 'Exported ', mono(bundle.frozen.exported_date), ' at ', mono(bundle.frozen.exported_at)),
        el('span', null, 'Read-only snapshot. No account, writes or model calls.'));
    }
    const route = currentRoute();
    const known = Object.prototype.hasOwnProperty.call(RENDERERS, route);
    const active = known ? route : '';
    renderTabs(active);
    document.title = `${known ? SECTIONS.find((s) => s.id === route).label : 'Not found'} · ARES frozen explorer`;
    main.replaceChildren(known ? RENDERERS[route]() : unknownSection());
  }

  function renderFooter() {
    const list = el('ul', null, bundle.limits.map((item) => el('li', null, item)));
    foot.replaceChildren(
      el('p', null, 'This page loads only its own static files. It has no form, no account and no live API.'),
      list);
  }

  window.addEventListener('hashchange', render);
  if (bundle) renderFooter();
  render();
})();
