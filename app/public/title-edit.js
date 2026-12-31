/* CityEdit panorama map: a name that can be edited where it stands.

   TitleEdit.make({ name, save }) gives the pieces of such a name, for a heading with the
   class "titled" to hold: [the name as shown, its Edit button]. Pointing at the heading
   (or reaching the button with the keyboard) brings the button up. It turns the name into
   a box right there, with a small Done beside it: Enter, Done or a click elsewhere keeps
   the new name, Escape leaves the old one.

     name()        the name as it stands now ('' when it has none)
     save(name)    keep a new name; resolves true when it was kept, false when it was not
                   (the caller says why to the person)

   The popup of a pin and the bar above an open panorama both use it (app.js). */
const TitleEdit = (() => {
  const UNNAMED = 'Untitled panorama';
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);

  function make({ name, save }) {
    const shown = el('span', { textContent: name() || UNNAMED });
    const edit = el('button', { className: 'title-edit', type: 'button', textContent: 'Edit', title: 'Rename this panorama' });
    edit.onclick = () => {
      const input = el('input', { type: 'text', className: 'title-input', maxLength: 80, value: name(), placeholder: 'Name this panorama' });
      input.setAttribute('aria-label', 'Panorama name');
      const done = el('button', { className: 'title-edit title-done', type: 'button', textContent: 'Done', title: 'Keep this name' });
      let over = false;
      const finish = async (keep) => {
        if (over) return;
        over = true;
        const wanted = input.value.trim();
        if (keep && wanted !== name() && await save(wanted)) shown.textContent = wanted || UNNAMED;
        input.replaceWith(shown);
        done.remove();
        edit.hidden = false;
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
      done.addEventListener('mousedown', (e) => e.preventDefault());   // the box keeps the focus until the click
      done.onclick = () => finish(true);
      shown.replaceWith(input, done);
      edit.hidden = true;
      input.focus();
      input.select();
    };
    return [shown, edit];
  }

  return { make };
})();
