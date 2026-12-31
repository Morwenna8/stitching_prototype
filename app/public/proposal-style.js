/* How the voted proposals look: the same as what people place.
 *
 * The drawing of the votes (pipeline/shapes.py) gives each piece of furniture as one box
 * of the model's size, and each area as an outline. Here a piece of furniture takes the
 * shape the catalogue has for its model, made the size of that box, and both take the
 * colour of the section their proposal's type is in: a voted bench is a placed bench's
 * shape in the Seating colour.
 *
 *   ProposalStyle.object(o) -> { parts, colour, name }
 *   ProposalStyle.zone(z)   -> { colour, name }
 * The name is the thing itself, or "Remove ..." for a proposal that takes something away.
 * Drawings made before the type and the model were sent along are matched by name, and
 * keep their one box where the model is not known.
 */
window.ProposalStyle = (function () {
  const byName = {};
  for (const item of Object.values(Catalog.types)) if (!item.retired) byName[item.name.toLowerCase()] = item;
  const plain = Catalog.plain;
  // The catalogue's type for a proposal: by its type's id, else by its name ("Picnic area").
  const typeOf = (it) => Catalog.types[it.type] && !Catalog.types[it.type].retired ? Catalog.types[it.type] : byName[plain(it.name || '').toLowerCase()] || null;
  const colourOf = (it) => { const type = typeOf(it); return type ? type.color : it.colour; };

  const span = (parts) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of parts) {
      x0 = Math.min(x0, (p.dx || 0) - p.w / 2); x1 = Math.max(x1, (p.dx || 0) + p.w / 2);
      z0 = Math.min(z0, (p.dz || 0) - p.d / 2); z1 = Math.max(z1, (p.dz || 0) + p.d / 2);
    }
    return [x1 - x0, z1 - z0];
  };

  function object(o) {
    const colour = colourOf(o);
    const shape = o.model && Catalog.models[o.model];
    if (!shape || o.parts.length !== 1) return { parts: o.parts, colour, name: name(o) };   // a tree comes as trunk and crown already
    // The model's shape at the size of the box it was drawn as: its longer side to the box's
    // longer side, turned a quarter where the box runs the other way.
    const box = o.parts[0], [w, d] = span(shape);
    const turned = (box.w >= box.d) !== (w >= d);
    const k = Math.max(box.w, box.d) / Math.max(w, d, 1e-6);
    const parts = shape.map((p) => (turned
      ? { w: p.d * k, d: p.w * k, h: p.h * k, dx: (p.dz || 0) * k, dz: (p.dx || 0) * k, y: (p.y || 0) * k }
      : { w: p.w * k, d: p.d * k, h: p.h * k, dx: (p.dx || 0) * k, dz: (p.dz || 0) * k, y: (p.y || 0) * k }));
    return { parts, colour, name: name(o) };
  }

  // What a proposal is called: the thing itself ("Bench", not "Add bench"), and for one that
  // takes something away, "Remove" and what it takes ("Remove road", from its type remove-road).
  // A removal drawn before its type was sent along keeps its own words after "Remove:".
  function name(it) {
    if (!it.away) return plain(it.name || 'Proposal');
    const kind = /^remove-(.+)$/.exec(it.type || '');
    if (kind) return `Remove ${kind[1].replace(/-/g, ' ')}`;
    return /^remove\b/i.test(it.name || '') ? it.name : `Remove: ${it.name || 'something here'}`;
  }

  const zone = (z) => ({ colour: colourOf(z), name: name(z) });

  return { object, zone, name };
})();
