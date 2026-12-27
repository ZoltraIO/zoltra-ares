// Frozen explorer renderer. Reads one static exported snapshot and draws it with
// DOM text nodes only. It draws the approved human example or an approved delegated
// export, and nothing else. It makes no requests, sets no cookies, has no form and
// offers no write control.
(function () {
  'use strict';

  const bundle = window.ARES_EXPLORER_SNAPSHOT;
  const main = document.getElementById('main');
  const frozenBar = document.getElementById('frozen');
  const tabsBox = document.getElementById('tabs');
  const foot = document.getElementById('foot');

  const SECTIONS = [
    { id: 'explore', label: 'Overview' },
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
      outside_standing_grant: 'Not covered by a standing grant',
      release_requires_operator: 'Release needs approval',
      awaiting_operator: 'Waiting for a decision',
      approved: 'Approved',
      declined: 'Declined',
      not_required: 'Decision not required',
      executed: 'Executed',
      awaiting_decision: 'Waiting for a decision',
      operator_decision: 'Approved by the lab owner',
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
      section === 'Overview' ? null : el('p', { class: 'crumbs' },
        el('a', { href: '#/explore' }, 'Overview'), ' / ', section),
      el('div', { class: 'title-line' },
        el('h1', { tabindex: '-1' }, title),
        chip('Demo data', 'chip-frozen')));
    if (lead) head.append(el('p', { class: 'lead' }, lead));
    return head;
  }

  function nextLinks(links) {
    const nav = el('nav', { class: 'next-links', 'aria-label': 'Next section' });
    for (const [href, text] of links) nav.append(el('a', { href }, text));
    return nav;
  }

  // The recorded times show a script, not how long a person takes to review.
  function scriptedTime() {
    const ms = Date.parse(bundle.handoff.acknowledged_at) - Date.parse(bundle.case.opened_at);
    return ms >= 0 && ms < 60000
      ? `A script played those roles: ${(ms / 1000).toFixed(1)} seconds from opening the case to the finished handoff. The times don't show how long a review takes.` : null;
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
        el('dt', null, 'Release confirmed'),
        el('dd', null, release && release.decided.release ? boolText(release.decided.release.confirmed) : 'Not recorded')),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Peer invoice unchanged'),
        el('dd', null, boolText(bundle.outcome.peer_untouched))),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Invoice updates'),
        el('dd', null, mono(bundle.outcome.native_applies))),
      el('div', { class: 'outcome-item' },
        el('dt', null, 'Standing grants used'),
        el('dd', null, mono(bundle.outcome.standing_grants))));
    return el('div', { class: 'page' },
      pageHead('Overview', 'One invoice held, then released',
        'A billing dispute flagged a supplier invoice with a changed payee. The lab owner approved the hold and then the release. The release reason says Finance confirmed the payee. This example includes no Finance record of that.'),
      el('section', { class: 'block', id: 'about' },
        el('h2', null, 'About this example'),
        el('p', null, 'Every decision is recorded under a human role, the operator or the lab owner. Zoltra took no action in it.'),
        scriptedTime() ? el('p', null, scriptedTime()) : null,
        el('ul', { class: 'plain-list' }, (bundle.limits || []).map((item) => el('li', null, item)))),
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
        el('h2', null, 'Why it is related'),
        el('p', null, c.why_related)),
      el('section', { class: 'block' },
        el('h2', null, 'What changed'),
        el('p', null, c.what_changed)),
      el('section', { class: 'block' },
        el('h2', null, 'Business impact'),
        el('p', null, c.business_impact)),
      el('section', { class: 'block' },
        el('h2', null, 'Decision'),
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
        'The billing record behind this case.'),
      el('div', { class: 'card' },
        facts([
          ['Record', ev.ref, 'mono'],
          ['Operation', ev.operation, 'mono'],
          ['Result', ev.result, 'mono'],
          ['Occurred at', ev.occurred_at, 'mono'],
          ['Received at', ev.received_at, 'mono'],
          ['Actor', ev.actor, 'mono'],
          ['Actor kind', ev.actor_kind],
          ['Source record', ev.native_record, 'mono'],
          ['Source revision', String(ev.source_revision), 'mono'],
          ['Organization', ev.org, 'mono'],
          ['Source', ev.source, 'mono'],
          ['Invoice', ev.invoice, 'mono'],
          ['Amount', `${(ev.amount_minor / 100).toFixed(2)} ${ev.currency}`, 'mono'],
          ['Currency', ev.currency],
        ])),
      el('section', { class: 'block' },
        el('h2', null, 'Still unknown'),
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
      pageHead('Finding', 'Finding',
        'The shift operator\'s assessment, with the evidence for and against it.'),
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
        el('h3', null, 'Decision'),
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
        el('h3', null, 'Release check'),
        facts([
          ['Released', boolText(rel.released)],
          ['Confirmed', boolText(rel.confirmed)],
          ['On hold now', boolText(rel.on_hold)],
          ['Workflow state now', rel.workflow_state],
          ['Outstanding amount unchanged', boolText(rel.outstanding_unchanged)],
          ['Peer invoice', rel.peer_ref, 'mono'],
          ['Peer unchanged', boolText(rel.peer_untouched)],
          ['Peer on hold', boolText(rel.peer_on_hold)],
          ['Checked at', rel.checked_at, 'mono'],
        ])));
    }
    return body;
  }

  function actionsSection() {
    return el('div', { class: 'page' },
      pageHead('Actions', 'Hold and release',
        'Both steps needed approval from the lab owner. After each change, the invoice was read again in the example\'s test finance system.'),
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
        el('h2', null, 'Final invoice state'),
        facts([
          ['Invoice on hold', boolText(o.native_on_hold)],
          ['Workflow state', o.workflow_state],
          ['Peer invoice unchanged', boolText(o.peer_untouched)],
          ['Invoice updates', String(o.native_applies), 'mono'],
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
      el('p', { class: 'lead' }, 'This case has no page at that address.'),
      nextLinks([['#/explore', 'Back to overview']]));
  }

  const RENDERERS = {
    explore: exploreSection,
    evidence: evidenceSection,
    finding: findingSection,
    actions: actionsSection,
    handoff: handoffSection,
  };

  let shown = 'explore';
  let followed = false;

  function currentRoute() {
    const hash = window.location.hash || '';
    // "Skip to content" is a place on this page, not another page.
    if (!hash.startsWith('#/')) return hash ? shown : 'explore';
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

  function refuse(reason) {
    frozenBar.replaceChildren(el('strong', null, 'Case unavailable.'),
      el('span', null, 'The demo data could not be loaded.'));
    tabsBox.replaceChildren();
    foot.replaceChildren();
    main.replaceChildren(el('div', { class: 'page' },
      el('h1', null, 'This case did not load'),
      el('p', { class: 'lead' }, reason)));
  }

  // The label alone isn't enough: a delegated file relabelled as the example has other parts.
  function isHumanExample() {
    return Boolean(bundle && bundle.frozen && bundle.frozen.kind === 'approved_frozen_case' &&
      bundle.case && bundle.evidence && bundle.finding && Array.isArray(bundle.actions) &&
      bundle.handoff && bundle.outcome);
  }

  // Nothing from the file is drawn until its approval matches its exact contents.
  async function renderDelegated() {
    const shared = window.ARES_DELEGATED_CASE;
    try {
      if (!shared || !await shared.isApproved(bundle)) throw new Error('not approved');
      const { approval, frozen, provenance } = bundle;
      const page = shared.draw(bundle, 'export', [
        ['Approved by', approval.approved_by],
        ['Approved at', shared.when(approval.approved_at)],
        ['Approved file SHA-256', mono(approval.candidate_sha256)],
        ['Source file SHA-256', [mono(provenance.source_candidate_sha256), '. This page rebuilt that file from this export and the hash matched']],
        ['Built by', mono(provenance.builder)],
      ]);
      frozenBar.replaceChildren(el('strong', null, `${frozen.label}.`),
        el('span', null, 'Exported ', mono(frozen.exported_date)),
        el('span', null, 'Read only'),
        el('span', null, 'Approved for publication ', shared.when(approval.approved_at), ` by ${approval.approved_by}`));
      tabsBox.replaceChildren(...shared.links());
      foot.replaceChildren(el('p', null, 'Names and IDs are redacted.'));
      document.title = 'Delegated hold · ARES demo case';
      main.replaceChildren(page);
    } catch {
      refuse('The case file is damaged or does not match its publication approval. Nothing from it is shown.');
      return;
    }
    shared.followLinks();
  }

  function render() {
    if (!isHumanExample()) {
      refuse('The case file is missing, unreadable or not approved for publication.');
      return;
    }
    if (!frozenBar.childElementCount) {
      frozenBar.append(
        el('strong', null, 'Demo case'),
        el('span', null, 'Exported ', mono(bundle.frozen.exported_date)),
        el('span', null, 'Read only'));
    }
    const route = currentRoute();
    shown = route;
    const known = Object.prototype.hasOwnProperty.call(RENDERERS, route);
    const active = known ? route : '';
    renderTabs(active);
    document.title = `${known ? SECTIONS.find((s) => s.id === route).label : 'Not found'} · ARES demo case`;
    main.replaceChildren(known ? RENDERERS[route]() : unknownSection());
  }

  function renderFooter() {
    foot.replaceChildren(
      el('p', null, 'Demo data from a synthetic invoice case. Names and IDs are redacted.'));
  }

  if (bundle && bundle.frozen && bundle.frozen.kind === 'approved_frozen_delegated_export') {
    void renderDelegated();
    return;
  }

  // A followed link starts at the top of its page. Back keeps the reader's place.
  document.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#/"]') : null;
    followed = Boolean(link) && link.getAttribute('href') !== window.location.hash && !(event.metaKey || event.ctrlKey || event.shiftKey);
  });
  window.addEventListener('hashchange', () => {
    if (!window.location.hash.startsWith('#/') && window.location.hash) return;
    render();
    if (!followed) return;
    followed = false;
    window.scrollTo(0, 0);
    const title = main.querySelector('h1');
    if (title) title.focus({ preventScroll: true });
  });
  if (bundle) renderFooter();
  render();
})();
