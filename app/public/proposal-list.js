/* CityEdit panorama map: the list of proposals beside an open panorama.

   The square list button beside each show/hide button opens a panel at the right of the
   panorama, like the list of panoramas beside the map: your proposals (the objects you
   placed here) or others' (what was voted for and drawn here), newest first or A to Z,
   with a search box. With both buttons pressed it lists them all together. A button
   takes its own kind off again; the × in the panel's corner or Escape closes it.
   The proposal selected in the picture, or from the list, has its row marked.
   Clicking a row turns the view to that proposal and marks it, and
   switches its kind on if it was hidden.
   A row pointed at or marked has an eye button at its right: a struck-through eye hides
   that one proposal in the picture, and the open eye it turns into shows it again.

   It talks only to the planner of the open panorama (planner.js: lists(), focus(), hide()) and
   to its own markup (#plist, #own-list, #after-list). app.js tells it two things:
     ProposalList.use(planner)   a panorama's planner was made, or changed what it holds
     ProposalList.close()        the viewer was closed */
const ProposalList = (() => {
  const $ = (id) => document.getElementById(id);
  const panel = $('plist'), title = $('plist-title'), search = $('plist-text'), rows = $('plist-list');
  const sortNew = $('plist-new'), sortName = $('plist-name');
  const KINDS = {
    yours: { button: $('own-list'), toggle: $('own-toggle'), title: 'Your proposals', none: 'You have not placed anything in this panorama yet. Click the ground to place an object.' },
    others: { button: $('after-list'), toggle: $('after-toggle'), title: 'Other proposals', none: 'No proposals are drawn on this panorama.' },
  };
  let planner = null;
  const open = { yours: false, others: false };   // which kinds are listed; the panel is closed when neither is
  let lastMarked = '';      // the rows marked at the last drawing, to scroll to a new one only
  let sortBy = 'new';       // kept for both lists, as long as the page is open

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  // The eye as it stands on a row: struck through to hide the proposal, open to show it again.
  const EYE = '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>';
  const eye = (struck) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${EYE}${struck ? '<path d="M2.5 13.5l11-11"/>' : ''}</svg>`;
  const away = (m) => (m < 1000 ? `${Math.max(1, Math.round(m))} m away` : `${(m / 1000).toFixed(1)} km away`);
  const when = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

  // The panel takes room from the panorama, which has to be told its box changed.
  const resized = () => window.dispatchEvent(new Event('resize'));

  const shut = () => { open.yours = open.others = false; render(); };

  function render() {
    const kinds = Object.keys(KINDS).filter((name) => open[name]);
    for (const [name, k] of Object.entries(KINDS)) {
      k.button.setAttribute('aria-expanded', String(open[name]));
      // Its tip says what a press does now.
      const words = `${open[name] ? 'Hide' : 'Show'} list of ${name === 'yours' ? 'your' : 'other'} proposals`;
      k.button.title = words;
      k.button.setAttribute('aria-label', words);
    }
    if (panel.hidden !== !kinds.length) { panel.hidden = !kinds.length; resized(); }
    if (!kinds.length) return;
    const both = kinds.length > 1;
    title.textContent = both ? 'All proposals' : KINDS[kinds[0]].title;
    sortNew.setAttribute('aria-pressed', String(sortBy === 'new'));
    sortName.setAttribute('aria-pressed', String(sortBy === 'name'));
    const lists = planner ? planner.lists() : { yours: [], others: [] };
    // Listed together, each row says whose it is; yours come first, as the kinds are named on the buttons.
    const all = kinds.flatMap((name, rank) => lists[name].map((item) => ({ ...item, kind: name, rank, note: both && name === 'yours' ? 'Yours' : item.note })));
    const words = search.value.trim().toLowerCase();
    const found = all.filter((item) => item.name.toLowerCase().includes(words));
    // Newest first: by when it was proposed where that is known, otherwise the later made first.
    // Yours are dated by when they were placed or last changed. Of two with no date, yours stand first.
    found.sort(sortBy === 'name' ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.rank - b.rank || a.order - b.order
      : (a, b) => (b.at || 0) - (a.at || 0) || a.rank - b.rank || b.order - a.order);
    if (!found.length) {
      rows.replaceChildren(el('p', { className: 'side-help', textContent: all.length ? 'Nothing here matches that search.'
        : both ? 'There are no proposals in this panorama yet. Click the ground to place an object.' : KINDS[kinds[0]].none }));
      return;
    }
    rows.replaceChildren(...found.map((item) => {
      // The distance first: it is what tells two of the same name apart, and the end of a long line is cut off.
      const notes = [Number.isFinite(item.m) ? away(item.m) : '', item.note].filter(Boolean).join(' · ');
      // When, on a line of its own: yours when placed or last changed, others' when proposed.
      const dated = !item.at ? '' : item.kind === 'yours' ? `${item.edited ? 'Edited' : 'Added'} ${when(item.at)}` : `Proposed ${when(item.at)}`;
      const swatch = el('i', { className: 'plist-swatch' });
      swatch.style.background = `rgb(${item.colour.join(', ')})`;
      const row = el('button', { type: 'button', className: item.marked ? 'side-row current' : 'side-row' }, swatch,
        el('span', { className: 'side-words' }, el('span', { className: 'side-name', textContent: item.name }), el('small', { textContent: notes }), ...(dated ? [el('small', { textContent: dated })] : [])));
      if (item.hidden) row.classList.add('unseen');
      row.onclick = () => {
        // A proposal asked for by name is shown, even if its kind was switched off.
        if (KINDS[item.kind].toggle.getAttribute('aria-pressed') !== 'true') KINDS[item.kind].toggle.click();
        if (planner) planner.focus(item.kind, item.id);
      };
      const words = item.hidden ? `Show ${item.name}` : `Hide ${item.name}`;
      const hide = el('button', { type: 'button', className: 'plist-eye', title: words, innerHTML: eye(!item.hidden) });
      hide.setAttribute('aria-label', words);
      hide.onclick = () => { if (planner) planner.hide(item.kind, item.id, !item.hidden); };
      return el('div', { className: item.hidden ? 'plist-item unseen' : 'plist-item' }, row, hide);
    }));
    // What was just selected in the picture is brought into sight in the list, once.
    const marked = found.filter((item) => item.marked).map((item) => `${item.kind}:${item.id}`).join(' ');
    if (marked && marked !== lastMarked) reveal(rows.querySelector('.side-row.current')?.parentElement);
    lastMarked = marked;
  }

  // Scroll the list just far enough that a row shows whole, with the row above and the row
  // below it where there are any, so it is plain the list carries on. Where the three do not
  // fit, the row itself comes first.
  function reveal(item) {
    if (!item) return;
    const box = rows.getBoundingClientRect(), GAP = 6;
    const span = (from, to) => [from.getBoundingClientRect().top - box.top - GAP, to.getBoundingClientRect().bottom - box.top + GAP];
    let [top, bottom] = span(item.previousElementSibling || item, item.nextElementSibling || item);
    if (bottom - top > rows.clientHeight) [top, bottom] = span(item, item);
    const by = top < 0 ? top : bottom > rows.clientHeight ? Math.min(top, bottom - rows.clientHeight) : 0;
    if (by) rows.scrollBy({ top: by });
  }

  function press(name) {
    const was = open.yours || open.others;
    open[name] = !open[name];
    if (!was) search.value = '';
    render();
    if (!was) search.focus({ preventScroll: true });
  }
  for (const [name, k] of Object.entries(KINDS)) k.button.onclick = () => press(name);
  sortNew.onclick = () => { sortBy = 'new'; render(); };
  sortName.onclick = () => { sortBy = 'name'; render(); };
  search.oninput = render;
  $('plist-search').onsubmit = (e) => e.preventDefault();
  $('plist-close').onclick = shut;
  // Typing in the search box is not a command to the panorama behind it (arrow keys, undo).
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') shut(); e.stopPropagation(); }, true);

  return {
    use(p) { planner = p; render(); },
    close() { planner = null; shut(); },
  };
})();
