// Unapproved export candidate page. Checks that the supplied file is still an
// unapproved candidate, then draws it with the renderer app.js shares
// with the public page.
(function () {
  'use strict';

  const data = window.ARES_FROZEN_EXPORT_CANDIDATE;
  const { el, mono, draw, links, followLinks } = window.ARES_DELEGATED_CASE;
  const main = document.getElementById('main');
  const banner = document.getElementById('banner');
  const tabs = document.getElementById('tabs');

  // Only an unapproved, read-only candidate for an agent's hold under a grant can be drawn.
  function drawable() {
    const p = data && data.frozen;
    return Boolean(p && p.kind === 'unapproved_frozen_export_candidate' && p.approval_status === 'not_approved' &&
      p.publication_allowed === false && p.read_only === true && p.gate_status === 'OPEN' &&
      data.action && data.action.requester_kind === 'agent' &&
      data.authority && data.authority.action_decision.state === 'not_required');
  }

  function refuse() {
    banner.replaceChildren(el('strong', null, 'Candidate unavailable'));
    tabs.replaceChildren();
    main.replaceChildren(el('div', { class: 'page' }, el('h1', null, 'This candidate did not load'),
      el('p', { class: 'lead' }, 'The file is missing, damaged or not an unapproved export candidate. Nothing from it is shown.')));
  }

  try {
    if (!drawable()) { refuse(); return; }
    const page = draw(data, 'candidate');
    banner.replaceChildren(el('strong', null, `${data.frozen.label}.`),
      el('span', null, 'Private. Not approved for publication'),
      el('span', null, 'Exported ', mono(data.frozen.exported_date)), el('span', null, 'Read only'),
      el('span', null, 'Gate OPEN: approval not given'));
    tabs.replaceChildren(...links());
    main.replaceChildren(page);
  } catch {
    refuse();
    return;
  }
  followLinks();
})();
