/* CityEdit panorama map: showing and hiding "your proposals" in an open panorama.

   Two kinds of thing are drawn over a panorama: others' proposals (what was voted for,
   which app.js switches with its own button) and yours (the objects you placed there).
   This file owns the button for yours and remembers the choice, so it stays the same
   from one panorama to the next for as long as the page is open.

   app.js tells it three things:
     Layers.use(planner)    a panorama's planner was made (or null): apply the choice to it
     Layers.offer(can)      whether the button has anything to act on just now
     Layers.yours           the choice, to hand a new planner as it is made
   and planner.js calls Layers.placed() when an object is put down while yours are hidden,
   which shows them again: a thing just placed is not left invisible. */
const Layers = (() => {
  const button = document.getElementById('own-toggle');
  let yours = true;
  let planner = null;

  function show() {
    button.setAttribute('aria-pressed', String(yours));
    button.textContent = yours ? 'Hide your proposals' : 'Show your proposals';
  }
  function set(on) {
    yours = !!on;
    if (planner) planner.showOwn(yours);
    show();
  }
  button.onclick = () => set(!yours);
  show();

  return {
    get yours() { return yours; },
    use(p) { planner = p; if (planner) planner.showOwn(yours); },
    offer(can) { button.hidden = !can; },
    placed() { if (!yours) set(true); },
  };
})();
