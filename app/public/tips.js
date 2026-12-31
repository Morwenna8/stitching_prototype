/* CityEdit panorama map: quick tooltips.

   The browser's own tooltip (an element's `title`) waits a second or more before it
   shows, and that wait cannot be changed. This file shows the same words itself, a
   moment after the pointer arrives. It needs nothing from the rest of the page: any
   element with a `title`, now or later, is picked up as the pointer reaches it. The
   title is moved to `data-tip` so the browser does not show its own as well, and kept
   as the element's `aria-label` where it had no other name. */
(() => {
  const WAIT = 500;   // milliseconds the pointer rests on something before its tip shows
  const tip = Object.assign(document.createElement('div'), { className: 'quick-tip', hidden: true });
  tip.setAttribute('role', 'tooltip');
  document.addEventListener('DOMContentLoaded', () => document.body.append(tip));
  if (document.body) document.body.append(tip);
  let over = null, timer = 0;

  // Take over an element's title, so that only this tip shows for it.
  function adopt(el) {
    const words = el.getAttribute('title');
    if (words === null) return;
    el.removeAttribute('title');
    if (!words.trim()) { delete el.dataset.tip; return; }
    el.dataset.tip = words;
    if (!el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby') && !el.textContent.trim()) el.setAttribute('aria-label', words);
  }
  function hide() {
    clearTimeout(timer);
    over = null;
    tip.hidden = true;
  }
  function show(el) {
    if (over !== el || !el.isConnected || !el.dataset.tip) return;
    tip.textContent = el.dataset.tip;
    tip.hidden = false;
    // Under the element and centred on it; above when there is no room below; never off the page.
    const box = el.getBoundingClientRect(), mine = tip.getBoundingClientRect();
    const left = Math.max(6, Math.min(window.innerWidth - mine.width - 6, box.left + box.width / 2 - mine.width / 2));
    const below = box.bottom + 8;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(below + mine.height + 6 <= window.innerHeight ? below : Math.max(6, box.top - mine.height - 8))}px`;
  }
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('[title], [data-tip]');
    if (el && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;   // an SVG's own <title> is left alone
    if (el) adopt(el);
    if (el === over) return;
    hide();
    if (!el || !el.dataset.tip) return;
    over = el;
    timer = setTimeout(() => show(el), WAIT);
  }, true);
  // Gone as soon as the pointer leaves the page, or anything is pressed, typed or scrolled.
  document.addEventListener('mouseleave', hide);
  ['mousedown', 'keydown', 'wheel', 'scroll', 'touchstart'].forEach((type) => document.addEventListener(type, hide, { capture: true, passive: true }));
  window.addEventListener('blur', hide);
})();
