/* The menu that opens where the ground is clicked in Look around: what to place there.
 *
 * It lists Catalog.menu: the sections of things alike, each opening to its options. A
 * search at the top narrows it to the options whose name, or whose section's name, holds
 * what was typed.
 *
 * The planner owns the box the menu is in, where it stands and when it shows; this
 * fills it:
 *   PlaceMenu.fill(box, { pick(type), size(type) -> 'w × d m', close(), resized() })
 * `resized` is called whenever the list changes height, so the planner can keep the box in view.
 * The section left open is remembered for the next time the menu opens.
 */
window.PlaceMenu = (function () {
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const swatch = (color) => {
    const i = el('i');
    i.style.background = `rgb(${color})`;
    return i;
  };
  let opened = null;   // the section whose options are showing

  function fill(box, { pick, size, close, resized = () => {} }) {
    const search = el('input', { type: 'search', className: 'place-search', placeholder: 'Search objects and paths…', autocomplete: 'off', spellcheck: false });
    search.setAttribute('aria-label', 'Search objects and paths');
    const list = el('div', { className: 'place-list' });

    const option = (it, trail = '') => {
      const button = el('button', { type: 'button', className: 'place-option' }, swatch(it.color),
        el('span', {}, it.name, ...(trail ? [el('em', { textContent: trail })] : [])),
        el('small', { textContent: it.path ? `path · ${size(it.type)}` : size(it.type) }));
      button.setAttribute('role', 'menuitem');
      button.onclick = () => pick(it.type);
      return button;
    };
    const section = (node) => {
      const isOpen = opened === node.section;
      const head = el('button', { type: 'button', className: 'place-section' }, swatch(node.color), el('span', { textContent: node.section }),
        el('small', { textContent: String(node.items.length) }), el('b', { textContent: '›' }));
      head.setAttribute('role', 'menuitem');
      head.setAttribute('aria-expanded', String(isOpen));
      head.onclick = () => {
        opened = isOpen ? null : node.section;
        draw();
        const again = [...list.querySelectorAll('.place-section')].find((b) => b.firstChild.nextSibling.textContent === node.section);
        if (again) again.focus();
      };
      return isOpen ? [head, el('div', { className: 'place-under' }, ...node.items.map((it) => option(it)))] : [head];
    };
    function draw() {
      fresh();
      resized();   // the list is another height now: the planner seats the box again
    }
    function fresh() {
      const q = search.value.trim().toLowerCase();
      if (!q) return list.replaceChildren(...Catalog.menu.flatMap((node) => section(node)));
      // A search is one flat list: the options named so first, then those of a section named so.
      const all = Catalog.menu.flatMap((node) => node.items);
      const named = all.filter((it) => it.name.toLowerCase().includes(q));
      const theirs = all.filter((it) => !named.includes(it) && it.section.toLowerCase().includes(q));
      const found = [...named, ...theirs];
      list.replaceChildren(...(found.length ? found.map((it) => option(it, it.section)) : [el('p', { className: 'place-none', textContent: 'Nothing by that name.' })]));
    }
    search.oninput = draw;

    box.replaceChildren(el('h3', { textContent: 'Place here' }), search, list);
    draw();
    // Keys typed here are for the menu, not for the view behind it: arrows walk the rows,
    // Right and Left open and close a section, Escape puts the menu away.
    box.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      e.stopPropagation();
      const rows = [search, ...list.querySelectorAll('button')];
      const i = rows.indexOf(document.activeElement);
      const at = document.activeElement;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        rows[(i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length].focus();
      } else if (e.key === 'Enter' && at === search) {
        const first = list.querySelector('.place-option');
        if (first && search.value.trim()) first.click();
      } else if (at !== search && at.classList.contains('place-section') && (e.key === 'ArrowRight') === (at.getAttribute('aria-expanded') === 'false') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        e.preventDefault();
        at.click();
      }
    };
    return { focus: () => search.focus({ preventScroll: true }) };
  }

  return { fill };
})();
