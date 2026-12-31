/* Ground planner: place, move and rotate objects on the ground of a panorama.
 *
 * Each panorama comes with a terrain map made at stitch time (pipeline/depth.py): for
 * every direction, the distance to the surface seen there and whether it is walkable
 * ground. A point under the pointer therefore becomes a real position in metres, and
 * objects stand on the terrain, including slopes. Without a terrain map the ground is
 * taken to be a flat plane CAMERA_HEIGHT metres below the camera.
 *
 * Objects are drawn in perspective on a canvas laid over the panorama viewer, which
 * keeps their real-world size at any distance.
 *
 * Coordinates are metres from the camera: x east, y up, z north, where "north" is yaw 0
 * of the panorama. An object is { id, type, x, y, z, rot, k, len }: (x, y, z) is the centre of
 * its base and rot is in degrees, 0 = facing yaw 0. k is the person's own correction to
 * the estimated distance at that spot (1 = as estimated, 0.5 = half as far): far-away
 * ground is where the estimate is weakest, so they can pull an object closer or push it
 * farther along the line of sight until its size looks right.
 */
window.Planner = (function () {
  const CAMERA_HEIGHT = 1.5;   // metres; a phone held at chest to eye level
  const MAX_DISTANCE = 120;    // metres; flat-plane fallback only, about 0.7 degrees below the horizon
  const NEAR = 0.2;            // metres; near clipping distance
  const RAD = Math.PI / 180;

  // What can be placed, and the shape of each as boxes, comes from catalog.js: a box is w
  // (across), d (front to back), h (tall), optionally offset by dx / dz and lifted by y, in
  // metres. `stretch` names the axis ('w' or 'd') along which a type can be made longer or
  // shorter; a box marked `fixed` keeps its own size then and only moves.
  const CATALOG = {};
  for (const item of Object.values(Catalog.types)) {
    // Footprint: the box on the ground that encloses every part.
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, top = 0;
    for (const p of item.parts) {
      x0 = Math.min(x0, (p.dx || 0) - p.w / 2); x1 = Math.max(x1, (p.dx || 0) + p.w / 2);
      z0 = Math.min(z0, (p.dz || 0) - p.d / 2); z1 = Math.max(z1, (p.dz || 0) + p.d / 2);
      top = Math.max(top, (p.y || 0) + p.h);
    }
    CATALOG[item.type] = { ...item, bounds: { x0, x1, z0, z1, top } };
  }

  // An object's parts and footprint at its own length. obj.len multiplies the size
  // along the type's stretch axis (1 = as listed); other types ignore it.
  function straightShapeOf(obj) {
    if (obj.shape) return obj.shape;       // a voted proposal carries its own boxes
    const item = CATALOG[obj.type];
    const f = item.stretch && obj.len > 0 ? obj.len : 1;
    if (f === 1) return item;
    const b = item.bounds;
    if (item.stretch === 'd') {
      return { parts: item.parts.map((p) => ({ ...p, d: p.fixed ? p.d : p.d * f, dz: (p.dz || 0) * f })), bounds: { ...b, z0: b.z0 * f, z1: b.z1 * f } };
    }
    return { parts: item.parts.map((p) => ({ ...p, w: p.fixed ? p.w : p.w * f, dx: (p.dx || 0) * f })), bounds: { ...b, x0: b.x0 * f, x1: b.x1 * f } };
  }
  // A curved path's long boxes are cut into slices that each follow its line (path-curve.js).
  function shapeOf(obj) {
    const shape = straightShapeOf(obj);
    return obj.curve ? { parts: PathCurve.slices(shape.parts), bounds: shape.bounds } : shape;
  }
  // Where a spot of an object's straight shape lies: the same spot, or along its curve.
  const bent = (obj, lx, lz, about = null) => (obj.curve ? PathCurve.bend(obj.curve, straightShapeOf(obj).bounds, lx, lz, about, obj.joints) : [lx, lz]);
  const colourOf = (obj) => obj.colour || CATALOG[obj.type].color;
  // A voted proposal's boxes, with the footprint that encloses them (see CATALOG above).
  function boxed(parts) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, top = 0;
    for (const p of parts) {
      x0 = Math.min(x0, (p.dx || 0) - p.w / 2); x1 = Math.max(x1, (p.dx || 0) + p.w / 2);
      z0 = Math.min(z0, (p.dz || 0) - p.d / 2); z1 = Math.max(z1, (p.dz || 0) + p.d / 2);
      top = Math.max(top, (p.y || 0) + p.h);
    }
    return { parts, bounds: { x0, x1, z0, z1, top } };
  }
  // What a voted proposal says when it is pointed at or clicked.
  const FROM_VOTES = 'proposal drawn from votes';
  const lengthOf = (obj) => {
    const b = shapeOf(obj).bounds;
    return CATALOG[obj.type].stretch === 'd' ? b.z1 - b.z0 : b.x1 - b.x0;
  };

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const metres = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

  // ---------- geometry ----------

  // Camera looking along (yaw, pitch) with a horizontal field of view of hfov degrees.
  function makeCamera(yaw, pitch, hfov, width, height) {
    const sy = Math.sin(yaw * RAD), cy = Math.cos(yaw * RAD);
    const sp = Math.sin(pitch * RAD), cp = Math.cos(pitch * RAD);
    return {
      width, height,
      focal: width / 2 / Math.tan((hfov * RAD) / 2),
      forward: [cp * sy, sp, cp * cy],
      right: [cy, 0, -sy],
      up: [-sp * sy, cp, -sp * cy],
    };
  }
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const toCamera = (cam, p) => [dot(p, cam.right), dot(p, cam.up), dot(p, cam.forward)];
  const toScreen = (cam, c) => [cam.width / 2 + (cam.focal * c[0]) / c[2], cam.height / 2 - (cam.focal * c[1]) / c[2]];

  // World direction of the ray through a screen point.
  function rayAt(cam, sx, sy) {
    const a = (sx - cam.width / 2) / cam.focal;
    const b = -(sy - cam.height / 2) / cam.focal;
    const d = [0, 1, 2].map((i) => cam.right[i] * a + cam.up[i] * b + cam.forward[i]);
    const len = Math.hypot(d[0], d[1], d[2]);
    return d.map((v) => v / len);
  }

  // Where the ray through a screen point meets the ground, or null above the horizon,
  // too far away, or outside the pictured part of the panorama.
  function groundAt(cam, sx, sy, minPitch) {
    const d = rayAt(cam, sx, sy);
    if (d[1] >= -0.005) return null;
    if (Math.asin(d[1]) / RAD < minPitch) return null;
    const t = -CAMERA_HEIGHT / d[1];
    const x = d[0] * t, z = d[2] * t;
    return Math.hypot(x, z) <= MAX_DISTANCE ? { x, y: -CAMERA_HEIGHT, z } : null;
  }

  // Terrain map: an image whose red+green hold log distance to the ground. Blue is 255
  // on visible ground and 128 where the ground is hidden by something an object may take
  // the place of (a tree, a bush, a bench); the distance there is to that hidden ground.
  function loadTerrain(ground, view) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const px = g.getImageData(0, 0, c.width, c.height).data;
        const n = c.width * c.height;
        const dist = new Float32Array(n), isGround = new Uint8Array(n);
        const lo = Math.log(ground.tMin), span = Math.log(ground.tMax) - lo;
        for (let i = 0; i < n; i++) {
          dist[i] = Math.exp(lo + ((px[4 * i] * 256 + px[4 * i + 1]) / 65535) * span);
          isGround[i] = px[4 * i + 2] > 64 ? 1 : 0;
        }
        resolve({ w: c.width, h: c.height, dist, isGround, full: view.haov >= 359.5,
          haov: view.haov, vaov: view.vaov, top: view.voffset + view.vaov / 2 });
      };
      img.onerror = () => resolve(null);
      img.src = ground.url;
    });
  }

  // Distance to the ground along a unit ray, or null where the ray does not meet ground.
  function terrainDistance(terrain, d) {
    const yaw = Math.atan2(d[0], d[2]) / RAD, pitch = Math.asin(Math.max(-1, Math.min(1, d[1]))) / RAD;
    const u = ((yaw + terrain.haov / 2) / terrain.haov) * terrain.w - 0.5;
    const v = ((terrain.top - pitch) / terrain.vaov) * terrain.h - 0.5;
    if (v < 0 || v > terrain.h - 1) return null;
    if (!terrain.full && (u < 0 || u > terrain.w - 1)) return null;
    const u0 = Math.floor(u), v0 = Math.floor(v), fu = u - u0, fv = v - v0;
    const cell = (iu, iv) => Math.min(terrain.h - 1, iv) * terrain.w + (terrain.full ? ((iu % terrain.w) + terrain.w) % terrain.w : Math.min(terrain.w - 1, iu));
    if (!terrain.isGround[cell(Math.round(u), Math.round(v))]) return null;
    // Blend the surrounding cells, but only those that are ground, so a fence or the
    // sky next to the pointer does not drag the distance away.
    let sum = 0, weight = 0;
    for (const [iu, iv, w] of [[u0, v0, (1 - fu) * (1 - fv)], [u0 + 1, v0, fu * (1 - fv)], [u0, v0 + 1, (1 - fu) * fv], [u0 + 1, v0 + 1, fu * fv]]) {
      const i = cell(iu, iv);
      if (terrain.isGround[i]) { sum += w * Math.log(terrain.dist[i]); weight += w; }
    }
    return weight > 0 ? temper(Math.exp(sum / weight)) : null;
  }

  // The terrain map's distances run long far from the camera: near the horizon a small
  // error in the ground's angle becomes a large error in distance, and objects placed
  // there came out about half the size they should be. Beyond FAR_START metres the
  // distance is therefore pulled in, so objects shrink more slowly as they move away
  // (20 m becomes 16 m, 55 m becomes 33 m, 150 m becomes 67 m). Nearer ground, where
  // the map is reliable, is left as it is.
  const FAR_START = 10, FAR_POWER = 0.7;
  const temper = (t) => (t <= FAR_START ? t : FAR_START * (t / FAR_START) ** FAR_POWER);

  // Project a world-space polygon to the screen, clipped to in front of the camera.
  function projectPolygon(cam, points) {
    const cs = points.map((p) => toCamera(cam, p));
    const out = [];
    for (let i = 0; i < cs.length; i++) {
      const a = cs[i], b = cs[(i + 1) % cs.length];
      if (a[2] >= NEAR) out.push(a);
      if ((a[2] >= NEAR) !== (b[2] >= NEAR)) {
        const t = (NEAR - a[2]) / (b[2] - a[2]);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, NEAR]);
      }
    }
    return out.length >= 3 ? out.map((c) => toScreen(cam, c)) : null;
  }

  // Object-local offset (lx across, lz front-back, y above its base) -> world position.
  // Far objects lean very slightly toward the camera: the far edge lifts and the top
  // tips forward, about its base, so a little more of the top shows. Seen almost
  // edge-on, a perfectly level object looks flatter than the ground around it in the
  // photo. The lean grows with distance (TILT_PER_M degrees per metre) up to TILT_MAX.
  //
  // On a hillside the object lies on the slope found under it (obj.slope, from slope.js: the
  // rise per metre east and north). A spot is lifted by the slope's rise where it is, or,
  // given `stands` (the local middle of an upright box), by the rise there: a post stays
  // plumb and stands on the slope, a slab lies along it.
  const TILT_PER_M = 0.08, TILT_MAX = 5;
  function place(obj, lx, lz, y = 0, stands = null) {
    const s = Math.sin(obj.rot * RAD), c = Math.cos(obj.rot * RAD);
    const ox = lx * c + lz * s, oz = -lx * s + lz * c;
    let rise = 0;
    if (obj.slope) {
      const [ax, az] = stands || [lx, lz];
      rise = obj.slope[0] * (ax * c + az * s) + obj.slope[1] * (-ax * s + az * c);
    }
    const flat = Math.hypot(obj.x, obj.z);
    const tilt = Math.min(TILT_MAX, TILT_PER_M * flat) * RAD;
    if (flat < 1e-6 || tilt === 0) return [obj.x + ox, obj.y + y + rise, obj.z + oz];
    // Turn the offset about the level axis that lies across the line of sight.
    const ux = obj.x / flat, uz = obj.z / flat;
    const along = ox * ux + oz * uz;
    const shift = along * Math.cos(tilt) - y * Math.sin(tilt) - along;
    return [obj.x + ox + shift * ux, obj.y + y * Math.cos(tilt) + along * Math.sin(tilt) + rise, obj.z + oz + shift * uz];
  }

  const RISES = 0.3;   // metres; a box with its top above this hides what is drawn behind it
  // The faces of an object's boxes in world space, each with a shade and a depth.
  function facesOf(obj) {
    const faces = [];
    for (const part of shapeOf(obj).parts) {
      const dx = part.dx || 0, dz = part.dz || 0, y0 = part.y || 0, y1 = y0 + part.h;
      const about = part.sliced ? null : [dx, dz];   // a short box rides a curved path whole
      const stands = obj.slope && !Slope.flat(part) ? bent(obj, dx, dz) : null;
      const corner = (ix, iz, y) => place(obj, ...bent(obj, dx + (ix * part.w) / 2, dz + (iz * part.d) / 2, about), y, stands);
      const ring = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      const from = faces.length;
      // A slice of a curved path's long box: `outer` lists the sides of a face (each from one
      // point to the next) that are the box's own edges, and `inner` marks a wall that only
      // divides one slice from the next. Drawn as one piece, the path shows the first and not the second.
      const cut = part.sliced, back = cut && cut !== 'first', front = cut && cut !== 'last';   // joined to another slice there
      const flatSides = cut ? [...(back ? [] : [0]), 1, ...(front ? [] : [2]), 3] : null;
      faces.push({ shade: 1.12, points: ring.map(([ix, iz]) => corner(ix, iz, y1)), outer: flatSides });
      if (y0 > 0) faces.push({ shade: 0.6, points: ring.map(([ix, iz]) => corner(ix, iz, y0)), outer: flatSides });
      ring.forEach(([ix, iz], i) => {
        const [jx, jz] = ring[(i + 1) % 4];
        const wall = { shade: i % 2 ? 0.74 : 0.9, points: [corner(ix, iz, y0), corner(jx, jz, y0), corner(jx, jz, y1), corner(ix, iz, y1)] };
        if (cut) {
          if ((i === 0 && back) || (i === 2 && front)) wall.inner = true;
          else if (i % 2) wall.outer = [0, 2, ...(back ? [] : [i === 1 ? 3 : 1]), ...(front ? [] : [i === 1 ? 1 : 3])];   // a long side: its foot and top, and an upright where the box ends
        }
        faces.push(wall);
      });
      // A box that rises off the ground can stand in front of the outline drawn round the object's foot.
      if (y1 > RISES) for (let i = from; i < faces.length; i++) faces[i].rises = true;
    }
    for (const f of faces) {
      const c = [0, 1, 2].map((i) => f.points.reduce((s, p) => s + p[i], 0) / f.points.length);
      f.depth = Math.hypot(c[0], c[1], c[2]);
    }
    return faces.sort((a, b) => b.depth - a.depth);
  }

  function footprint(obj, margin = 0) {
    const b = shapeOf(obj).bounds;
    const corners = [[b.x0 - margin, b.z0 - margin], [b.x1 + margin, b.z0 - margin], [b.x1 + margin, b.z1 + margin], [b.x0 - margin, b.z1 + margin]];
    if (!obj.curve) return corners.map(([lx, lz]) => place(obj, lx, lz, 0.01));
    // Round a curved path: up one side and back down the other.
    const STEPS = 16, z0 = b.z0 - margin, z1 = b.z1 + margin, at = (i) => z0 + ((z1 - z0) * i) / STEPS;
    const ring = [];
    for (let i = 0; i <= STEPS; i++) ring.push([b.x1 + margin, at(i)]);
    for (let i = STEPS; i >= 0; i--) ring.push([b.x0 - margin, at(i)]);
    return ring.map(([lx, lz]) => place(obj, ...bent(obj, lx, lz), 0.01));
  }

  // The rotate handle sits on the ground just in front of the object.
  const HANDLE_GAP = 0.8;   // metres from the front edge to the handle
  const handlePoint = (obj) => place(obj, ...bent(obj, 0, shapeOf(obj).bounds.z1 + HANDLE_GAP), 0.01);

  // Radius of the rotate handle in pixels. It shrinks with the object's apparent size
  // (0.2 m on the ground, between 3 and 8 px) so that it does not cover a distant object.
  const handleRadius = (cam, depth) => Math.max(3, Math.min(8, (0.2 * cam.focal) / depth));

  // Where the rotate handle is drawn: the front edge of the object, the handle centre
  // and its radius, in screen pixels. Far away, the 0.8 m between object and handle
  // shrinks to almost nothing, so the handle is pushed out along the same screen
  // direction until there is a clear gap. Returns null when it is behind the camera.
  function handleOnScreen(cam, obj) {
    return handleBetween(cam, place(obj, ...bent(obj, 0, shapeOf(obj).bounds.z1), 0.01), handlePoint(obj));
  }
  // The handle for several objects together: out from the middle of them all, in front of
  // the foremost of them, the front being the way the first one selected faces. It goes
  // round with them as they turn.
  function groupHandleOnScreen(cam, objs, lead) {
    const cx = objs.reduce((sum, o) => sum + o.x, 0) / objs.length, cz = objs.reduce((sum, o) => sum + o.z, 0) / objs.length;
    const fx = Math.sin(lead.rot * RAD), fz = Math.cos(lead.rot * RAD);
    let reach = 0;
    for (const o of objs) for (const [x, , z] of footprint(o)) reach = Math.max(reach, (x - cx) * fx + (z - cz) * fz);
    const y = objs.reduce((sum, o) => sum + o.y, 0) / objs.length + 0.01;
    return handleBetween(cam, [cx + fx * reach, y, cz + fz * reach], [cx + fx * (reach + HANDLE_GAP), y, cz + fz * (reach + HANDLE_GAP)]);
  }
  function handleBetween(cam, edge, knob) {
    const a = toCamera(cam, edge);
    const b = toCamera(cam, knob);
    if (a[2] <= NEAR || b[2] <= NEAR) return null;
    const from = toScreen(cam, a);
    let at = toScreen(cam, b);
    const radius = handleRadius(cam, b[2]);
    const dx = at[0] - from[0], dy = at[1] - from[1], len = Math.hypot(dx, dy), gap = radius + 6;
    if (len < gap) at = len > 0.5 ? [from[0] + (dx / len) * gap, from[1] + (dy / len) * gap] : [from[0], from[1] + gap];
    return { from, at, radius };
  }

  function inPolygon(poly, x, y) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // ---------- planner ----------

  // holder: the element the panorama viewer renders into. pano: the Pannellum viewer.
  // view: { haov, vaov, voffset, horizon }. ground: terrain map description or null.
  // objects: saved objects. onChange(objects): persist.
  // What was last copied (Ctrl or ⌘ C): the objects as kept, each with how far it stood from
  // the middle of them. It outlives the panorama it was copied in, so it can be pasted into another.
  let clipboard = null;

  function attach({ holder, pano, view, ground, objects, onChange, showOwn = true, onPlacedHidden = null, onLists = null }) {
    const state = {
      // Objects saved before terrain maps existed have no height: they sit on the flat plane.
      objects: objects.filter((o) => CATALOG[o.type]).map((o) => ({ ...o, y: Number.isFinite(o.y) ? o.y : -CAMERA_HEIGHT, k: o.k > 0 ? o.k : 1, len: o.len > 0 ? o.len : 1 })),
      selected: null,   // object id
      hover: null,      // { kind: 'object', id } | { kind: 'handle' } | { kind: 'ground', x, y, z }
      drag: null,       // { kind: 'move', dx, dy } (screen offset to the object's base) | { kind: 'rotate' }
      press: null,      // pointer down that may turn out to be a click
      menu: null,       // { x, y, z } while the place menu is open
      terrain: null,    // loaded terrain map, or null for the flat-plane fallback
      shapes: [],       // per-object screen polygons from the last frame, near to far
      // The voted proposals, drawn like placed objects but not to be moved: boxes
      // ({ id, name, colour, x, y, z, rot, shape }) and areas on the ground
      // ({ id, name, colour, away, rings }). Shown only while `showProposals` is set.
      proposals: { objects: [], zones: [] },
      showProposals: false,
      showOwn: !!showOwn,   // whether the objects placed here are drawn; hidden, they cannot be picked either
      pinned: null,     // the proposal last clicked: its label stays up
    };
    function setProposals(data, visible) {
      state.proposals = {
        // In the shapes and colours of what people place (proposal-style.js).
        objects: ((data && data.objects) || []).map((o) => { const { parts, colour, name } = ProposalStyle.object(o); return { ...o, colour, name, proposal: true, shape: boxed(parts) }; }),
        zones: ((data && data.zones) || []).map((z) => ({ ...z, ...ProposalStyle.zone(z), proposal: true })),
      };
      state.pinned = null;
      state.showProposals = !!visible;
      listsChanged();
    }
    function showProposals(visible) {
      state.showProposals = !!visible;
      if (!visible) state.pinned = null;
    }
    // Show or hide the objects placed here. Hidden, none is selected and the undo buttons are put away.
    function setShowOwn(visible) {
      state.showOwn = !!visible;
      if (!state.showOwn) { select(null); state.drag = null; syncToolbar(); }
      steps.style.display = state.showOwn ? '' : 'none';
      updateStatus();
    }
    // ----- for the list of proposals beside the panorama (proposal-list.js) -----

    // Nothing is told while the planner is still being set up: whoever made it does not hold it yet.
    let ready = false;
    const listsChanged = () => { if (ready && onLists) onLists(); };
    // What the list marks: the object selected, and the proposal whose label is up.
    const marksNow = () => `${state.showOwn ? [state.selected, ...also].join(' ') : ''}|${state.showProposals ? state.pinned : ''}`;
    let lastMarks = null;
    const afar = (o) => Math.hypot(o.x, o.z);
    // Where an area on the ground is, for turning to it and saying how far off: its nearest corner.
    const nearestOf = (zone) => zone.rings.flat().reduce((best, q) => (!best || Math.hypot(q[0], q[2]) < Math.hypot(best[0], best[2]) ? q : best), null);
    // Hidden one at a time from the list: 'yours:<object id>' or 'others:<proposal id>'. Only
    // out of sight: it stays in the list, is not saved, and comes back when the panorama is opened again.
    const hidden = new Set();
    const isHidden = (item) => hidden.has(item.proposal ? `others:${item.of || item.id}` : `yours:${item.id}`);
    function setHidden(kind, id, on) {
      const key = `${kind}:${id}`;
      if (on === hidden.has(key)) return;
      if (on) hidden.add(key); else hidden.delete(key);
      if (on && kind === 'yours' && isChosen(id)) { unselect(id); state.drag = null; syncToolbar(); }
      if (on && kind === 'others' && state.pinned) { const p = proposalById(state.pinned); if (p && (p.of || p.id) === id) state.pinned = null; }
      draw();
      listsChanged();
    }
    // Yours: each object placed here. Others': each proposal drawn here, however many boxes or areas it is made of.
    function lists() {
      // `marked`: the one selected (yours) or whose label is up (others'), in the picture or from the list.
      const yours = state.objects.map((o, order) => ({ id: o.id, name: titleOf(o), colour: CATALOG[o.type].color, m: afar(o), order, note: '', at: o.at, edited: !!o.at && o.at !== o.added, marked: state.showOwn && isChosen(o.id), hidden: hidden.has(`yours:${o.id}`) }));
      const by = new Map();
      const add = (of, more) => {
        const item = by.get(of) || { id: of, order: by.size, count: 0, m: Infinity };
        by.set(of, Object.assign(item, more(item)));
      };
      for (const o of state.proposals.objects) add(o.of || o.id, (it) => ({ name: o.name, colour: o.colour, at: o.at, count: it.count + 1, m: Math.min(it.m, afar(o)) }));
      for (const z of state.proposals.zones) {
        const q = nearestOf(z);
        add(z.of || z.id, (it) => ({ name: z.name, colour: z.away ? [25, 25, 25] : z.colour, at: z.at, away: !!z.away, m: Math.min(it.m, q ? Math.hypot(q[0], q[2]) : Infinity) }));
      }
      const pinned = state.showProposals && state.pinned ? proposalById(state.pinned) : null;
      const marked = pinned ? pinned.of || pinned.id : null;
      const others = [...by.values()].map((it) => ({ ...it, marked: it.id === marked, hidden: hidden.has(`others:${it.id}`), note: ['Voted in', it.count > 1 ? `${it.count} objects` : ''].filter(Boolean).join(' · ') }));
      return { yours, others };
    }
    // Turn the view to one of them and mark it: an object of yours is selected, a proposal's label is put up.
    function focus(kind, id) {
      setHidden(kind, id, false);   // asked for by name, it is shown
      let at = null;
      if (kind === 'yours') {
        const obj = byId(id);
        if (!obj) return;
        closeMenu();
        select(obj.id);
        syncToolbar();
        at = [obj.x, obj.y + CATALOG[obj.type].bounds.top / 2, obj.z];
      } else {
        const boxes = state.proposals.objects.filter((o) => (o.of || o.id) === id).sort((a, b) => afar(a) - afar(b));
        const zone = state.proposals.zones.find((z) => (z.of || z.id) === id);
        if (boxes.length) { state.pinned = boxes[0].id; at = [boxes[0].x, boxes[0].y, boxes[0].z]; }
        else if (zone) { state.pinned = zone.id; at = nearestOf(zone); }
      }
      if (!at) return;
      const yaw = Math.atan2(at[0], at[2]) / RAD;
      const pitch = Math.max(minPitch, Math.min(maxPitch, Math.atan2(at[1], Math.hypot(at[0], at[2])) / RAD));
      pano.lookAt(pitch, yaw, pano.getHfov(), 600);
    }

    const proposalById = (id) => state.proposals.objects.find((o) => o.id === id) || state.proposals.zones.find((z) => z.id === id);
    const minPitch = view.voffset - view.vaov / 2;
    const maxPitch = view.voffset + view.vaov / 2;
    if (ground) {
      loadTerrain(ground, view).then((terrain) => {
        state.terrain = terrain;
        if (!terrain) return;
        // Objects were positioned by eye, so what must survive a new or improved terrain
        // map is where they appear, not the distance once estimated for that spot. Each
        // one is put back on the terrain along its own line of sight.
        let moved = false;
        for (const obj of state.objects) {
          const len = Math.hypot(obj.x, obj.y, obj.z);
          const t = len > 0 ? terrainDistance(terrain, [obj.x / len, obj.y / len, obj.z / len]) : null;
          if (t !== null && Math.abs(t * obj.k - len) > 0.02 * len) {
            const f = (t * obj.k) / len;
            obj.x *= f; obj.y *= f; obj.z *= f;
            moved = true;
          }
        }
        if (moved) { quiet = true; changed(); }
      });
    }

    // The ground point seen at a screen position, or null where there is no ground.
    // The terrain map carries the ground on underneath trees, bushes and benches, so an
    // object moves across them as it does over open ground.
    function surfaceAt(cam, sx, sy) {
      if (!state.terrain) return groundAt(cam, sx, sy, minPitch);
      const d = rayAt(cam, sx, sy);
      const t = terrainDistance(state.terrain, d);
      return t === null ? null : { x: d[0] * t, y: d[1] * t, z: d[2] * t };
    }
    const screenOfPoint = (cam, p) => {
      const c = toCamera(cam, [p.x, p.y, p.z]);
      return c[2] > NEAR ? toScreen(cam, c) : null;
    };

    const canvas = el('canvas', { className: 'planner-canvas' });
    const ctx = canvas.getContext('2d');
    const menu = el('div', { className: 'place-menu', hidden: true });
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Place an object here');
    const toolbar = el('div', { className: 'object-bar', hidden: true });
    toolbar.setAttribute('role', 'toolbar');
    // The line of help at the bottom, with a small x that puts it away until the
    // panorama is next opened.
    const statusText = el('span');
    statusText.setAttribute('aria-live', 'polite');
    const statusClose = el('button', { type: 'button', className: 'planner-status-close', textContent: '×', title: 'Hide this' });
    statusClose.setAttribute('aria-label', 'Hide this help');
    const status = el('p', { className: 'planner-status' }, statusText, statusClose);
    statusClose.onclick = () => { status.hidden = true; };
    ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach((type) => statusClose.addEventListener(type, (e) => e.stopPropagation()));
    holder.append(canvas, menu, toolbar, status);

    // The orientation the viewer will actually draw. While the view is being dragged the
    // viewer holds the raw pointer position and only pulls it back inside the panorama's
    // edges when it renders, so reading it directly would make objects slide against the
    // picture. The same limits are applied here.
    const clampTo = (value, lo, hi, span, size) => {
      if (span < size) lo = hi = (lo + hi) / 2;
      return Math.max(lo, Math.min(hi, value));
    };
    function camera() {
      const width = holder.clientWidth, height = holder.clientHeight;
      const hfov = pano.getHfov();
      const vfov = (2 * Math.atan(Math.tan((hfov * RAD) / 2) / (width / Math.max(1, height)))) / RAD;
      const pitch = clampTo(pano.getPitch(), minPitch + vfov / 2, maxPitch - vfov / 2, maxPitch - minPitch, vfov);
      const yaw = view.haov >= 359.5 ? pano.getYaw()
        : clampTo(pano.getYaw(), -view.haov / 2 + hfov / 2, view.haov / 2 - hfov / 2, view.haov, hfov);
      return makeCamera(yaw, pitch, hfov, width, height);
    }
    const byId = (id) => state.objects.find((o) => o.id === id);
    const selectedObject = () => byId(state.selected);
    // ----- several selected at once -----
    // Ctrl-click (⌘-click on a Mac) adds an object to the selection or takes it out again.
    // One of them is the selected object as ever (state.selected); the rest are in `also`.
    // Together they are moved, turned, resized and deleted as one; a path's joints are for
    // one object alone.
    const also = new Set();
    const many = () => also.size > 0;
    const chosen = () => [state.selected, ...also].map(byId).filter(Boolean);
    const isChosen = (id) => id === state.selected || also.has(id);
    // Objects grouped together (the same `group` on each) are selected together: a click on
    // one selects them all, so they move, turn and are deleted as one until ungrouped.
    const mates = (id) => { const o = byId(id); return o && o.group ? state.objects.filter((m) => m.group === o.group && m.id !== id && !isHidden(m)).map((m) => m.id) : []; };
    function select(id) { state.selected = id; also.clear(); for (const m of mates(id)) also.add(m); }
    function unselect(id) {
      if (also.delete(id) || state.selected !== id) return;
      const [next] = also;
      also.delete(next);
      state.selected = next || null;
    }
    function toggleChosen(id) {
      const ids = [id, ...mates(id)];
      if (isChosen(id)) ids.forEach(unselect);
      else if (!byId(state.selected)) select(id);
      else ids.forEach((m) => also.add(m));
    }
    // Turning them as a group: each goes round the middle of them all and turns as far itself,
    // so they keep their arrangement. `group` is how they stood before the turn.
    function groupNow() {
      const all = chosen();
      return { from: new Map(all.map((o) => [o.id, { x: o.x, z: o.z, rot: o.rot }])),
        cx: all.reduce((sum, o) => sum + o.x, 0) / all.length, cz: all.reduce((sum, o) => sum + o.z, 0) / all.length };
    }
    function turnGroup(group, deg) {
      for (const o of chosen()) {
        const was = group.from.get(o.id);
        if (!was) continue;
        const r = Math.hypot(was.x - group.cx, was.z - group.cz), to = Math.atan2(was.x - group.cx, was.z - group.cz) + deg * RAD;
        if (r > 1e-6) moveTo(o, group.cx + r * Math.sin(to), group.cz + r * Math.cos(to));   // one with no ground to go to turns where it is
        o.rot = (((was.rot + deg) % 360) + 360) % 360;
      }
    }
    // After the objects themselves changed (undo, a delete): only what is still there stays selected.
    function prune() {
      for (const id of [...also]) if (!byId(id)) also.delete(id);
      if (!byId(state.selected)) { const [next] = also; also.delete(next); state.selected = next || null; }
    }
    const local = (e) => {
      const r = holder.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    // Saves are batched so a drag or a run of rotate clicks is one request, and one step
    // of the history below.
    let saveTimer = null;
    // An object as it is kept, without its times: what makes it this object, here, this size.
    const kept = ({ id, type, x, y, z, rot, k, len, curve, joints, group }) => ({ id, type, x: +x.toFixed(3), y: +y.toFixed(3), z: +z.toFixed(3), rot: +rot.toFixed(1), k: +k.toFixed(4), len: +len.toFixed(4), ...(curve ? { curve } : {}), ...(joints ? { joints } : {}), ...(group ? { group } : {}) });
    // `added` and `at` are when it was placed and when it was last changed (milliseconds); objects placed before times were kept have neither.
    const stored = () => JSON.stringify(state.objects.map((o) => ({ ...kept(o), ...(o.added ? { added: o.added } : {}), ...(o.at ? { at: o.at } : {}) })));
    // What each object looked like when last saved, to tell which ones a change touched.
    const known = new Map();
    const learn = () => { known.clear(); state.objects.forEach((o) => known.set(o.id, JSON.stringify(kept(o)))); };
    learn();
    const stamp = () => {
      const now = Date.now();
      for (const o of state.objects) {
        const as = JSON.stringify(kept(o));
        if (!known.has(o.id)) o.added = o.at = now;
        else if (known.get(o.id) !== as) o.at = now;
      }
    };
    // Undo and redo for what is placed in this panorama, separate from the map's: each
    // step is the whole set of objects as it was saved. It lasts while the panorama is open.
    const HISTORY_STEPS = 50;
    const before = [], after = [];
    let saved = stored();
    let quiet = false;   // the next save is an adjustment of the page's own, not a step to undo
    const arrow = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M9 14 4 9l5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const undoButton = el('button', { type: 'button', className: 'planner-step', disabled: true });
    const redoButton = el('button', { type: 'button', className: 'planner-step flip', disabled: true });
    undoButton.innerHTML = redoButton.innerHTML = arrow;
    undoButton.setAttribute('aria-label', 'Undo the last change to the placed objects');
    redoButton.setAttribute('aria-label', 'Redo the change to the placed objects');
    const steps = el('div', { className: 'planner-steps' }, undoButton, redoButton);
    holder.append(steps);
    const showSteps = () => {
      undoButton.disabled = !before.length;
      redoButton.disabled = !after.length;
      undoButton.title = `${before.length ? 'Undo the last change to the placed objects' : 'Nothing to undo'} (Ctrl+Z or ⌘Z)`;
      redoButton.title = `${after.length ? 'Redo the change to the placed objects' : 'Nothing to redo'} (Ctrl+Shift+Z or ⇧⌘Z)`;
    };
    showSteps();
    const flush = () => {
      if (saveTimer === null) return;
      clearTimeout(saveTimer);
      saveTimer = null;
      if (!quiet) stamp();   // the page's own adjustments (a better terrain map) are not edits
      learn();
      const here = stored();
      const step = !quiet;
      quiet = false;
      if (here === saved) return;
      if (step) {
        before.push(saved);
        if (before.length > HISTORY_STEPS) before.shift();
        after.length = 0;   // a fresh change leaves nothing to redo
      }
      saved = here;
      onChange(JSON.parse(here));
      showSteps();
      listsChanged();
    };
    // Go one step back (from `before`) or forward again (from `after`).
    function travel(from, to) {
      flush();   // a change still waiting to be saved is a step of its own first
      if (!from.length) return;
      to.push(saved);
      saved = from.pop();
      state.objects = JSON.parse(saved).filter((o) => CATALOG[o.type]);
      learn();
      state.drag = state.press = null;
      prune();
      closeMenu();
      syncToolbar();
      onChange(JSON.parse(saved));
      updateStatus();
      showSteps();
      listsChanged();
    }
    undoButton.onclick = () => travel(before, after);
    redoButton.onclick = () => travel(after, before);
    const changed = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 400);
      updateStatus();
    };
    function updateStatus() {
      const n = state.objects.length;
      const where = ground && ground.replaceable ? 'the ground, including where a tree, bush or bench stands,' : 'the ground';
      statusText.textContent = n && !state.showOwn
        ? `Your ${n === 1 ? 'object is' : `${n} objects are`} hidden. Click ${where} to place another, which shows ${n === 1 ? 'it' : 'them'} again.`
        : n ? `${n} ${n === 1 ? 'object' : 'objects'} placed. Click ${where} to add another, or click an object to move it.`
        : `Click ${where} to place an object.`;
      if (view.horizon === 'estimate') statusText.textContent += ' The horizon here is estimated, so sizes are approximate.';
    }

    // ----- place menu -----

    function openMenu(point, sx, sy) {
      state.menu = point;
      select(null);
      const MENU_GAP = 36;   // pixels between the clicked spot and the menu's near side
      const filled = PlaceMenu.fill(menu, {
        pick: (type) => addObject(type, point),
        size: (type) => { const b = CATALOG[type].bounds; return `${metres(+(b.x1 - b.x0).toFixed(1))} × ${metres(+(b.z1 - b.z0).toFixed(1))} m`; },
        close: () => { closeMenu(); draw(); },
        resized: () => seat(),
      });
      // With something copied, the menu offers to paste it here.
      if (clipboard && clipboard.length) {
        const what = clipboard.length === 1 ? (CATALOG[clipboard[0].type] || {}).name || 'object' : `${clipboard.length} objects`;
        const b = el('button', { type: 'button', className: 'place-paste', textContent: `Paste ${what} here` });
        b.onclick = () => paste(point);
        menu.querySelector('h3').after(b);
      }
      menu.hidden = false;
      // Keep the menu inside the viewer, beside the clicked spot.
      // It is seated again whenever its list grows or shrinks (a section opened, a search typed),
      // so that it moves up rather than run off the bottom; taller than the view, it scrolls.
      function seat() {
        const w = menu.offsetWidth, h = menu.offsetHeight;
        const left = sx + MENU_GAP + w > holder.clientWidth ? sx - MENU_GAP - w : sx + MENU_GAP;
        menu.style.left = `${Math.max(8, left)}px`;
        menu.style.top = `${Math.max(8, Math.min(sy - 40, holder.clientHeight - h - 8))}px`;
      }
      seat();
      filled.focus();
      syncToolbar();
    }
    function closeMenu() {
      if (!state.menu) return;
      state.menu = null;
      menu.hidden = true;
    }
    function addObject(type, point) {
      // Face the viewer: the object's front points back toward the camera.
      const rot = (Math.atan2(point.x, point.z) / RAD + 180) % 360;
      // Start from the distance correction of an object already placed close by on
      // screen, so one adjustment carries over to its neighbours.
      const len = Math.hypot(point.x, point.y, point.z);
      let k = 1, closest = Math.cos(6 * RAD);
      for (const o of state.objects) {
        const cos = (o.x * point.x + o.y * point.y + o.z * point.z) / (Math.hypot(o.x, o.y, o.z) * len);
        if (o.k !== 1 && cos > closest) { closest = cos; k = o.k; }
      }
      const obj = { id: Math.random().toString(36).slice(2, 10), type, x: point.x * k, y: point.y * k, z: point.z * k, rot, k, len: 1 };
      state.objects.push(obj);
      if (!state.showOwn) { setShowOwn(true); if (onPlacedHidden) onPlacedHidden(); }   // a thing just placed is not left invisible
      closeMenu();
      select(obj.id);
      changed();
      syncToolbar();
    }

    // ----- selected-object toolbar -----

    // The name shown for an object. When the panorama holds several of the same type
    // they are numbered in the order they were placed: "Bench 1", "Bench 2".
    function titleOf(obj) {
      const same = state.objects.filter((o) => o.type === obj.type);
      const name = CATALOG[obj.type].name;
      return same.length > 1 ? `${name} ${same.indexOf(obj) + 1}` : name;
    }
    // The object's own colour, lightened a little so it reads on the dark bar.
    const titleColor = (obj) => `rgb(${CATALOG[obj.type].color.map((c) => Math.round(c + (255 - c) * 0.3)).join(', ')})`;

    // The bar for several objects at once: what can be done to them all together.
    function groupTools() {
      const all = chosen();
      const turn = (deg, label, text) => {
        const b = el('button', { type: 'button', className: 'turn', title: label }, el('span', { textContent: text }), el('small', { textContent: `${Math.abs(deg)}°` }));
        b.setAttribute('aria-label', label);
        b.onclick = () => { turnGroup(groupNow(), deg); changed(); };
        return b;
      };
      // Each grows or shrinks from the size it has, as its own slider would make it.
      const size = el('input', { type: 'range', min: -2, max: 2, step: 0.05, value: 0, title: 'Make them all look smaller or larger' });
      size.setAttribute('aria-label', 'Size of them all, from smaller to larger');
      let last = 0;
      size.oninput = () => {
        const f = 2 ** -(Number(size.value) - last);
        last = Number(size.value);
        for (const o of chosen()) {
          const k = Math.max(0.25, Math.min(4, o.k * f)), g = k / o.k;
          o.x *= g; o.y *= g; o.z *= g; o.k = k;
        }
        changed();
      };
      size.onpointerup = () => size.blur();
      const sizer = el('label', { className: 'sizer' });
      sizer.append(el('small', { textContent: 'Smaller' }), size, el('small', { textContent: 'Larger' }));
      const remove = el('button', { type: 'button', className: 'danger', textContent: `Delete ${all.length}` });
      remove.onclick = () => removeSelected();
      // One group already, all of it: nothing more to group. Any of them grouped: they can be set loose.
      const clip = el('button', { type: 'button', textContent: 'Copy', title: 'Copy these, to paste here or in another panorama (Ctrl or ⌘ C, then V)' });
      clip.onclick = () => copySelected();
      const one = all[0].group && all.every((o) => o.group === all[0].group) && state.objects.filter((o) => o.group === all[0].group).length === all.length;
      const group = el('button', { type: 'button', textContent: 'Group', title: 'Keep these together: a click on one selects them all' });
      group.onclick = () => { const name = Math.random().toString(36).slice(2, 10); for (const o of chosen()) o.group = name; changed(); syncToolbar(); };
      const ungroup = el('button', { type: 'button', textContent: 'Ungroup', title: 'Set these loose again, each selected on its own' });
      ungroup.onclick = () => { for (const o of chosen()) delete o.group; changed(); syncToolbar(); };
      const done = el('button', { type: 'button', textContent: 'Done' });
      done.onclick = () => { select(null); syncToolbar(); };
      return [el('strong', { textContent: one ? `Group of ${all.length}` : `${all.length} objects selected` }), sizer,
        turn(-15, 'Rotate them left 15 degrees, as a group', '⟲'), turn(15, 'Rotate them right 15 degrees, as a group', '⟳'),
        ...(one ? [] : [group]), ...(all.some((o) => o.group) ? [ungroup] : []), clip, remove, done];
    }

    function syncToolbar() {
      const obj = selectedObject();
      toolbar.hidden = !obj;
      if (!obj) return;
      if (many()) { toolbar.style.borderColor = 'rgba(255, 255, 255, 0.6)'; toolbar.replaceChildren(...groupTools()); return; }
      toolbar.style.borderColor = titleColor(obj);
      const turn = (deg, label, text) => {
        const b = el('button', { type: 'button', className: 'turn', title: label }, el('span', { textContent: text }), el('small', { textContent: `${Math.abs(deg)}°` }));
        b.setAttribute('aria-label', label);
        b.onclick = () => { obj.rot = (obj.rot + deg + 360) % 360; changed(); };
        return b;
      };
      // Size slider. It slides the object along the line of sight, so it keeps its
      // place on screen and changes apparent size, for where the estimated distance
      // looks wrong. The middle is the size as estimated; each end is four times
      // smaller or larger.
      const size = el('input', { type: 'range', min: -2, max: 2, step: 0.05, title: 'Make the object look smaller or larger' });
      size.value = Math.max(-2, Math.min(2, -Math.log2(obj.k)));
      size.setAttribute('aria-label', 'Size, from smaller to larger');
      size.oninput = () => {
        const k = 2 ** -Number(size.value);
        const f = k / obj.k;
        obj.x *= f; obj.y *= f; obj.z *= f; obj.k = k;
        changed();
      };
      // After a slider is dragged with the mouse, give the arrow keys back to the object.
      size.onpointerup = () => size.blur();
      const sizer = el('label', { className: 'sizer' });
      sizer.append(el('small', { textContent: 'Smaller' }), size, el('small', { textContent: 'Larger' }));
      // Length slider, for the types that can be stretched (the bike path): from a
      // quarter of the listed length to eight times it.
      let longer = '';
      if (CATALOG[obj.type].stretch) {
        const long = el('input', { type: 'range', min: -2, max: 3, step: 0.05, title: 'Make the object shorter or longer' });
        long.value = Math.max(-2, Math.min(3, Math.log2(obj.len)));
        long.setAttribute('aria-label', 'Length, from shorter to longer');
        const reading = el('span', { className: 'long', textContent: lengthLabel(obj) });
        long.oninput = () => {
          obj.len = 2 ** Number(long.value);
          changed();
          reading.textContent = lengthLabel(obj);
        };
        long.onpointerup = () => long.blur();
        longer = el('label', { className: 'sizer' });
        longer.append(el('small', { textContent: 'Shorter' }), long, el('small', { textContent: 'Longer' }), reading);
      }
      const remove = el('button', { type: 'button', className: 'danger', textContent: 'Delete' });
      remove.onclick = () => removeSelected();
      const done = el('button', { type: 'button', textContent: 'Done' });
      done.onclick = () => { select(null); syncToolbar(); };
      // A curved path can be put straight again in one go.
      const straighten = el('button', { type: 'button', textContent: 'Straighten', title: 'Take the curves out of this path' });
      straighten.onclick = () => { delete obj.curve; delete obj.joints; changed(); syncToolbar(); };
      const copy = el('button', { type: 'button', textContent: 'Duplicate', title: 'Place another one like this beside it (Ctrl or ⌘ D)' });
      copy.onclick = () => duplicateSelected();
      const clip = el('button', { type: 'button', textContent: 'Copy', title: 'Copy this, to paste here or in another panorama (Ctrl or ⌘ C, then V)' });
      clip.onclick = () => copySelected();
      // A path is lined up with a street or a kerb, which takes finer turns than a bench does.
      const step = CATALOG[obj.type].path ? 5 : 15;
      toolbar.replaceChildren(
        Object.assign(el('strong', { textContent: titleOf(obj) }), { style: `color: ${titleColor(obj)}` }),
        sizer, longer,
        turn(-step, `Rotate left ${step} degrees`, '⟲'), turn(step, `Rotate right ${step} degrees`, '⟳'), ...(obj.curve || obj.joints ? [straighten] : []), copy, clip, remove, done);
    }
    function lengthLabel(obj) {
      const m = lengthOf(obj);
      return `apx. ${m < 10 ? m.toFixed(1) : Math.round(m)} m long`;
    }
    // Another like the selected one, beside it (to its right or left, clear of the others),
    // standing on the ground there; none where there is no room. The copy is selected, ready to be dragged into place.
    function duplicateSelected() {
      const from = selectedObject();
      if (!from) return;
      const obj = { ...JSON.parse(JSON.stringify(kept(from))), id: Math.random().toString(36).slice(2, 10) };
      delete obj.group;   // a copy stands on its own
      const b = straightShapeOf(from).bounds, step = b.x1 - b.x0 + 0.3;
      const c = Math.cos(from.rot * RAD), s = Math.sin(from.rot * RAD);
      // The nearest free place: one, two or three widths to either side, not where another object stands.
      const taken = (x, z) => state.objects.some((o) => Math.hypot(o.x - x, o.z - z) < step / 2);
      const found = [1, -1, 2, -2, 3, -3].some((n) => {
        const x = from.x + n * step * c, z = from.z - n * step * s;
        return !taken(x, z) && moveTo(obj, x, z);
      });
      // No copy is made where it could only lie on top of another, out of sight.
      if (!found) { statusText.textContent = 'There is no free ground beside this to put a copy on. Move it, or place one from the menu.'; return; }
      state.objects.push(obj);
      select(obj.id);
      changed();
      syncToolbar();
    }
    // ----- copy and paste -----
    function copySelected() {
      const all = chosen();
      if (!all.length) return;
      const cx = all.reduce((sum, o) => sum + o.x, 0) / all.length, cz = all.reduce((sum, o) => sum + o.z, 0) / all.length;
      clipboard = all.map((o) => ({ ...JSON.parse(JSON.stringify(kept(o))), dx: o.x - cx, dz: o.z - cz }));
      statusText.textContent = `Copied ${all.length === 1 ? titleOf(all[0]) : `${all.length} objects`}. Point at the ground and press Ctrl or ⌘ V, or click the ground and choose Paste.`;
    }
    // The copies go down round a spot on the ground (the one pointed at, or `point` from the
    // place menu), arranged as the originals were, each on the ground where it lands. Those
    // that were grouped are a new group of their own. The copies are left selected.
    function paste(point = null) {
      if (!clipboard || !clipboard.length) return;
      const spot = point || (state.hover && state.hover.kind === 'ground' ? state.hover : null);
      if (!spot) { statusText.textContent = 'Point at the ground where the copy should go, then paste. Or click the ground and choose Paste.'; return; }
      const groups = new Map();
      const made = [];
      for (const { dx, dz, ...from } of clipboard) {
        if (!CATALOG[from.type]) continue;
        const obj = { ...JSON.parse(JSON.stringify(from)), id: Math.random().toString(36).slice(2, 10), y: spot.y * from.k };
        if (obj.group) { if (!groups.has(obj.group)) groups.set(obj.group, Math.random().toString(36).slice(2, 10)); obj.group = groups.get(obj.group); }
        if (moveTo(obj, spot.x * from.k + dx, spot.z * from.k + dz)) made.push(obj);
      }
      if (!made.length) { statusText.textContent = 'There is no ground there to paste onto.'; return; }
      closeMenu();
      state.objects.push(...made);
      if (!state.showOwn) { setShowOwn(true); if (onPlacedHidden) onPlacedHidden(); }
      select(made[0].id);
      made.slice(1).forEach((o) => also.add(o.id));
      changed();
      syncToolbar();
      if (made.length < clipboard.length) statusText.textContent = `Pasted ${made.length} of ${clipboard.length}: the rest had no ground to stand on there.`;
    }

    function removeSelected() {
      state.objects = state.objects.filter((o) => !isChosen(o.id));
      select(null);
      changed();
      syncToolbar();
    }

    // ----- pointer -----

    // A selected path has a handle at each of the spots its curve is set by (path-curve.js):
    // where they are on screen, null for one behind the camera; none for what cannot curve.
    const BEND_HANDLE = 5;   // pixels, its radius
    function bendHandles(cam, obj) {
      if (!PathCurve.can(CATALOG[obj.type])) return [];
      return PathCurve.handles(straightShapeOf(obj).bounds, obj.joints).map(([lx, lz]) => {
        const c = toCamera(cam, place(obj, ...bent(obj, lx, lz), 0.05));
        return c[2] > NEAR ? toScreen(cam, c) : null;
      });
    }

    // The pointer over a curve handle: a two-way arrow square to the path as it lies on
    // screen there, which is square to the line from the handle before to the handle after
    // (at an end, from the end to the one next to it). One of the four the browser has.
    function bendCursor(cam, obj, i) {
      const all = bendHandles(cam, obj);
      const p = all[Math.max(0, i - 1)], q = all[Math.min(all.length - 1, i + 1)];
      if (!p || !q || Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.5) return 'bend-ew';
      const turn = ((Math.atan2(q[1] - p[1], q[0] - p[0]) / RAD + 90) % 180 + 180) % 180;   // square to that line: 0 = level, 90 = up and down
      return turn < 22.5 || turn >= 157.5 ? 'bend-ew' : turn < 67.5 ? 'bend-nwse' : turn < 112.5 ? 'bend-ns' : 'bend-nesw';
    }

    // What is under a screen point: the rotate handle, a path's curve handle, an object, or the ground.
    function pick(cam, sx, sy) {
      const sel = selectedObject();
      if (sel) {
        const h = many() ? groupHandleOnScreen(cam, chosen(), sel) : handleOnScreen(cam, sel);
        if (h && Math.hypot(h.at[0] - sx, h.at[1] - sy) <= h.radius + 5) return { kind: 'handle' };
      }
      if (sel && !many()) {
        // The nearest handle within reach: far along a path they stand close together on screen.
        let i = -1, near = BEND_HANDLE + 5;
        bendHandles(cam, sel).forEach((p, k) => { const d = p ? Math.hypot(p[0] - sx, p[1] - sy) : Infinity; if (d <= near) { near = d; i = k; } });
        if (i >= 0) return { kind: 'bend', i };
      }
      for (const shape of state.shapes) {
        if (shape.polygons.some((poly) => inPolygon(poly, sx, sy))) return { kind: shape.proposal ? 'proposal' : 'object', id: shape.id };
      }
      const g = surfaceAt(cam, sx, sy);
      return g ? { kind: 'ground', ...g } : null;
    }

    const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
    // Over a control, the ground is not being pointed at: no marker there, and a click places nothing.
    // The compass, its arrows to nearby panoramas and the chips above it belong to the viewer.
    const inUi = (e) => menu.contains(e.target) || toolbar.contains(e.target) || statusClose.contains(e.target) || steps.contains(e.target)
      || !!(e.target.closest && e.target.closest('.compass, .ways-chips'));

    // The direction (degrees) from a group's middle to where the pointer is, on the level the object stands at.
    function bearingFrom(group, cam, sx, sy, obj) {
      const d = rayAt(cam, sx, sy);
      const t = Math.abs(d[1]) > 1e-4 ? obj.y / d[1] : -1;
      return t > 0 ? Math.atan2(d[0] * t - group.cx, d[2] * t - group.cz) / RAD : null;
    }

    function onDown(e) {
      if (inUi(e) || e.button !== 0) return;
      const [sx, sy] = local(e);
      const cam = camera();
      const hit = pick(cam, sx, sy);
      const adding = e.metaKey || e.ctrlKey;   // adding to the selection, or taking out of it: no drag starts
      state.press = { sx, sy, hit, moved: false, adding };
      const sel = selectedObject();
      if (hit && hit.kind === 'handle') {
        // Several selected: they turn together about their middle, by the angle the pointer goes round it.
        const group = many() ? groupNow() : null;
        if (group) group.a0 = bearingFrom(group, cam, sx, sy, sel);
        state.drag = { kind: 'rotate', group: group && group.a0 !== null ? group : null };
      } else if (hit && hit.kind === 'bend') {
        state.drag = { kind: 'bend', i: hit.i, from: sel.curve ? [...sel.curve] : null };   // the curve as the drag found it
      } else if (hit && hit.kind === 'object' && isChosen(hit.id) && !adding) {
        // Keep the grabbed spot under the pointer rather than snapping to the centre.
        const base = screenOfPoint(cam, byId(hit.id)) || [sx, sy];
        // The one grabbed follows the pointer; any others selected keep their places beside it (`from`: where each began).
        state.drag = { kind: 'move', id: hit.id, dx: base[0] - sx, dy: base[1] - sy, from: new Map(chosen().map((o) => [o.id, { x: o.x, z: o.z }])) };
      }
      if (state.drag) {
        stop(e);          // keep the panorama from panning while an object is dragged
        holder.setPointerCapture?.(e.pointerId);
      }
    }

    function onMove(e) {
      const [sx, sy] = local(e);
      const cam = camera();
      if (state.press && Math.hypot(sx - state.press.sx, sy - state.press.sy) > 4) state.press.moved = true;
      const sel = selectedObject();
      if (state.drag && sel) {
        stop(e);
        if (state.drag.kind === 'move') {
          // The object follows the terrain under the pointer; over anything that is not
          // ground it stays where it last was.
          const g = surfaceAt(cam, sx + state.drag.dx, sy + state.drag.dy);
          const held = byId(state.drag.id) || sel;
          if (g) {
            held.x = g.x * held.k; held.y = g.y * held.k; held.z = g.z * held.k;
            // The rest go as far and the same way along the ground; one with no ground to go to waits where it is.
            const was = state.drag.from.get(held.id);
            for (const o of chosen()) {
              const began = state.drag.from.get(o.id);
              if (o !== held && began && was) moveTo(o, began.x + held.x - was.x, began.z + held.z - was.z);
            }
          }
        } else if (state.drag.kind === 'bend') {
          // The handle follows the pointer sideways: the path's middle line is pushed to where
          // the pointer is on the ground, measured across the path.
          const g = surfaceAt(cam, sx, sy);
          if (g) {
            const s = Math.sin(sel.rot * RAD), c = Math.cos(sel.rot * RAD);
            const across = (g.x * sel.k - sel.x) * c - (g.z * sel.k - sel.z) * s;
            const b = straightShapeOf(sel).bounds;
            const next = PathCurve.moved(state.drag.from, state.drag.i, across, b.z1 - b.z0, sel.joints);
            if (next) sel.curve = next; else delete sel.curve;
          }
        } else if (state.drag.group) {
          const a = bearingFrom(state.drag.group, cam, sx, sy, sel);
          if (a !== null) turnGroup(state.drag.group, a - state.drag.group.a0);
        } else {
          // Turn to face the pointer, measured on the level plane the object stands on.
          const d = rayAt(cam, sx, sy);
          const t = Math.abs(d[1]) > 1e-4 ? sel.y / d[1] : -1;
          if (t > 0) sel.rot = (Math.atan2(d[0] * t - sel.x, d[2] * t - sel.z) / RAD + 360) % 360;
        }
        return;
      }
      // While the panorama is being panned there is nothing to hover.
      state.hover = inUi(e) || (state.press && state.press.moved) ? null : pick(cam, sx, sy);
    }

    // Two clicks on the same spot, one straight after the other.
    let lastClick = null;
    function twice(press) {
      const now = performance.now(), was = lastClick;
      lastClick = { at: now, sx: press.sx, sy: press.sy };
      if (!was || now - was.at > 450 || Math.hypot(press.sx - was.sx, press.sy - was.sy) > 6) return false;
      lastClick = null;
      return true;
    }
    // A double click on the selected path: on a joint, that joint is taken away (not an end);
    // elsewhere on the path, one is added there, on the line as it is (path-curve.js).
    function jointAt(press) {
      const sel = selectedObject(), hit = press.hit;
      if (!sel || !hit || !PathCurve.can(CATALOG[sel.type])) return;
      const b = straightShapeOf(sel).bounds, long = b.z1 - b.z0;
      let next = null;
      if (hit.kind === 'bend') next = PathCurve.removed(sel.curve, sel.joints, long, hit.i);
      else if (hit.kind === 'object') {
        const g = surfaceAt(camera(), press.sx, press.sy);
        if (!g) return;
        const s = Math.sin(sel.rot * RAD), c = Math.cos(sel.rot * RAD);
        const along = (g.x * sel.k - sel.x) * s + (g.z * sel.k - sel.z) * c;
        next = PathCurve.added(sel.curve, sel.joints, long, (along - b.z0) / long);
      }
      if (!next) return;
      sel.joints = next.joints;
      if (next.curve) sel.curve = next.curve; else delete sel.curve;
      state.hover = null;
      changed();
      syncToolbar();
    }

    function onUp(e) {
      const press = state.press;
      state.press = null;
      if (state.drag) {
        stop(e);
        const wasClick = press && !press.moved;
        state.drag = null;
        if (!wasClick) { changed(); syncToolbar(); }   // a path just curved gains its Straighten button
        else if (many()) { if (press.hit && press.hit.kind === 'object') { select(press.hit.id); syncToolbar(); } }   // a plain click on one of several: that one alone, with its group
        else if (twice(press)) jointAt(press);
        return;
      }
      if (!press || press.moved || inUi(e)) return;
      // A click, not a pan.
      const hit = press.hit;
      if (state.menu) {
        closeMenu();
      } else if (press.adding && hit && hit.kind === 'object') {
        state.pinned = null;
        toggleChosen(hit.id);
      } else if (hit && hit.kind === 'proposal') {
        // A proposal cannot be moved or changed: a click only keeps its label up.
        select(null);
        state.pinned = state.pinned === hit.id ? null : hit.id;
      } else if (state.pinned) {
        state.pinned = null;
        if (hit && hit.kind === 'object') select(hit.id);
      } else if (hit && hit.kind === 'object') {
        select(hit.id);
      } else if (state.selected) {
        select(null);
      } else if (hit && hit.kind === 'ground') {
        openMenu({ x: hit.x, y: hit.y, z: hit.z }, press.sx, press.sy);
        return;
      }
      syncToolbar();
    }

    // Arrow keys: [away from the camera, to the right as seen from the camera].
    const ARROWS = { ArrowUp: [1, 0], ArrowDown: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };

    // Put an object at a spot (x, z as seen from above), standing on the ground there. False,
    // and nothing moved, where that is not ground or is too far off.
    function moveTo(obj, x, z) {
      if (!state.terrain) {
        if (Math.hypot(x, z) > MAX_DISTANCE) return false;
        obj.x = x; obj.z = z;
        return true;
      }
      // The ground that far off in that direction: looking that way, from straight down up
      // toward the horizon, the first place the terrain map's ground is as far out as the spot.
      // (Looking instead at the spot as if the ground were level put things in the air beyond
      // a slope, and on whatever lay behind: each copy of a copy climbed further off.)
      const want = Math.hypot(x, z), ux = x / want, uz = z / want;
      const out = (pitch) => {
        const c = Math.cos(pitch * RAD), d = [ux * c, Math.sin(pitch * RAD), uz * c];
        const t = terrainDistance(state.terrain, d);
        return t === null ? null : { far: c * t * obj.k, y: d[1] * t * obj.k };
      };
      let last = null;
      for (let pitch = -89; pitch <= 30; pitch += 0.25) {
        const now = out(pitch);
        if (now && last && last.far <= want && now.far >= want) {
          const f = now.far > last.far ? (want - last.far) / (now.far - last.far) : 0;
          obj.x = x; obj.z = z; obj.y = last.y + f * (now.y - last.y);
          return true;
        }
        last = now;
      }
      return false;
    }

    // Move an object one step along the ground: 3% of its distance, at least 10 cm.
    // It follows the terrain, and stays put where the next step is not ground.
    function nudge(obj, away, across, times) {
      const flat = Math.hypot(obj.x, obj.z);
      if (flat < 1e-6) return;
      const step = Math.max(0.1, 0.03 * flat) * times;
      const ux = obj.x / flat, uz = obj.z / flat;
      const was = { x: obj.x, z: obj.z };
      if (!moveTo(obj, obj.x + step * (away * ux + across * uz), obj.z + step * (away * uz - across * ux))) return;
      // Any others selected with it take the same step.
      for (const o of chosen()) if (o !== obj) moveTo(o, o.x + obj.x - was.x, o.z + obj.z - was.z);
      changed();
    }

    function onKey(e) {
      if (!holder.offsetParent) return;   // hidden behind the Flat view: keys are not for the planner
      // Typing in a box (a search, a name) is not a command to the objects: Backspace there must not delete one.
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const key = e.key.toLowerCase();
      if ((key === 'z' || key === 'y') && (e.metaKey || e.ctrlKey) && !e.altKey && !(e.target instanceof HTMLInputElement)) {
        // Undo and redo here are for the placed objects, not for the map behind.
        e.preventDefault();
        e.stopPropagation();
        if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)) travel(after, before); else travel(before, after);
      } else if (key === 'd' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && state.selected && !many() && !state.menu) {
        e.preventDefault();      // not the browser's bookmark
        e.stopPropagation();
        if (!e.repeat) duplicateSelected();   // one copy a press: a key held down does not pour them out
      } else if (key === 'c' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && state.selected && !state.menu && !String(window.getSelection()).trim()) {
        e.preventDefault();
        e.stopPropagation();
        copySelected();
      } else if (key === 'v' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && clipboard) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) paste(state.menu || null);
      } else if (key === 'a' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && state.showOwn && !state.menu && state.objects.some((o) => !isHidden(o))) {
        // All of yours that are showing.
        e.preventDefault();
        e.stopPropagation();
        const [first, ...rest] = state.objects.filter((o) => !isHidden(o)).map((o) => o.id);
        select(first);
        rest.forEach((id) => also.add(id));
        state.pinned = null;
        syncToolbar();
      } else if (e.key === 'Escape' && (state.menu || state.selected)) {
        e.stopPropagation();     // close the menu or deselect before the viewer itself closes
        closeMenu();
        select(null);
        syncToolbar();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected && !state.menu) {
        e.preventDefault();
        removeSelected();
      } else if (ARROWS[e.key] && state.selected && !state.menu && !(e.target instanceof HTMLInputElement)) {
        // Arrow keys move the selected object instead of turning the view.
        e.preventDefault();
        e.stopPropagation();
        nudge(selectedObject(), ...ARROWS[e.key], e.shiftKey ? 4 : 1);
      }
    }

    // Capture phase, so these run before the panorama viewer's own handlers.
    const events = [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]];
    events.forEach(([type, fn]) => holder.addEventListener(type, fn, true));
    // The viewer also listens for mouse events; hold those back during an object drag.
    const holdMouse = (e) => { if (state.drag) stop(e); };
    ['mousedown', 'mousemove', 'mouseup'].forEach((type) => holder.addEventListener(type, holdMouse, true));
    const onLeave = () => { state.hover = null; };
    holder.addEventListener('pointerleave', onLeave);
    document.addEventListener('keydown', onKey, true);
    // Menu and toolbar clicks must not start a pan or reach the viewer.
    [menu, toolbar, steps].forEach((node) => ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'dblclick'].forEach((type) => node.addEventListener(type, (e) => e.stopPropagation())));

    // ----- drawing -----

    function path(poly) {
      ctx.beginPath();
      poly.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
    }

    function ring(cam, centre, radius) {
      const pts = [];
      for (let i = 0; i < 40; i++) {
        const a = (i / 40) * 2 * Math.PI;
        pts.push([centre.x + Math.cos(a) * radius, centre.y + 0.01, centre.z + Math.sin(a) * radius]);
      }
      return projectPolygon(cam, pts);
    }

    const aside = document.createElement('canvas');   // where a selection outline is drawn before the parts in front are cut out of it
    function drawObject(cam, obj, emphasis) {
      const colour = colourOf(obj);
      const polygons = [], risen = [];
      const base = projectPolygon(cam, footprint(obj));
      if (base) {
        path(base);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
        ctx.fill();
      }
      // A curved path is made of slices. Selected, it shows them; otherwise it is drawn as
      // one piece: no walls between slices, and lines only along the path's own edges.
      const whole = emphasis !== 'selected';
      for (const face of facesOf(obj)) {
        if (whole && face.inner) continue;
        const poly = projectPolygon(cam, face.points);
        if (!poly) continue;
        polygons.push(poly);
        if (face.rises) risen.push(poly);
        path(poly);
        const [r, g, b] = colour.map((c) => Math.min(255, Math.round(c * face.shade)));
        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.82)`;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
        if (!whole || !face.outer) { ctx.stroke(); continue; }
        // Only the listed sides, and only when no corner was clipped away at the camera (the sides then no longer match).
        if (poly.length !== face.points.length) continue;
        ctx.beginPath();
        for (const k of face.outer) { ctx.moveTo(poly[k][0], poly[k][1]); ctx.lineTo(poly[(k + 1) % poly.length][0], poly[(k + 1) % poly.length][1]); }
        ctx.stroke();
      }
      if (emphasis) {
        const outline = projectPolygon(cam, footprint(obj, 0.15));
        if (outline) {
          // Where the object's own upright parts stand in front of the outline it is drawn
          // faint, as seen through them. The full-strength line is drawn aside, the upright
          // parts are cut out of it, and what is left is laid over the faint one.
          const stroke = (g, alpha) => {
            g.beginPath();
            outline.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
            g.closePath();
            g.setLineDash(emphasis === 'selected' ? [] : [6, 5]);
            g.lineWidth = 2.5;
            g.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
            g.stroke();
            g.setLineDash([]);
          };
          if (!risen.length) stroke(ctx, 1);
          else {
            stroke(ctx, 0.3);
            if (aside.width !== canvas.width || aside.height !== canvas.height) { aside.width = canvas.width; aside.height = canvas.height; }
            const g = aside.getContext('2d');
            g.setTransform(1, 0, 0, 1, 0, 0);
            g.clearRect(0, 0, aside.width, aside.height);
            g.setTransform(ctx.getTransform());
            g.globalCompositeOperation = 'source-over';
            stroke(g, 1);
            g.globalCompositeOperation = 'destination-out';
            for (const poly of risen) {
              g.beginPath();
              poly.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
              g.closePath();
              g.fill();
            }
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(aside, 0, 0);
            ctx.restore();
          }
        }
      }
      return polygons;
    }

    // An area on the ground voted in (a lane, a court) or voted away (dark, dashed).
    function drawZone(cam, zone, emphasis) {
      const polygons = zone.rings.map((ring) => projectPolygon(cam, ring)).filter(Boolean);
      if (!polygons.length) return polygons;
      ctx.beginPath();
      for (const poly of polygons) {
        poly.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
      }
      const [r, g, b] = zone.away ? [25, 25, 25] : zone.colour;
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${zone.away ? 0.5 : 0.82})`;   // as solid as a placed slab
      ctx.fill('evenodd');
      ctx.setLineDash(zone.away ? [7, 5] : []);
      ctx.lineWidth = emphasis ? 2.5 : 1;
      ctx.strokeStyle = emphasis ? '#fff' : 'rgba(255, 255, 255, 0.85)';
      ctx.stroke();
      ctx.setLineDash([]);
      return polygons;
    }
    // Where an area's label goes: over the part of it that is on screen. The outline is cut
    // to the screen, and the label sits in the widest stretch of the area at the height of
    // that part's middle, so it is on the area itself and never off to one side of the view.
    function clipToScreen(poly, w, h) {
      const sides = [[(q) => q[0] >= 0, 0, 0], [(q) => q[0] <= w, 0, w], [(q) => q[1] >= 0, 1, 0], [(q) => q[1] <= h, 1, h]];
      let pts = poly;
      for (const [inside, axis, at] of sides) {
        const out = [];
        pts.forEach((q, i) => {
          const prev = pts[(i + pts.length - 1) % pts.length];
          if (inside(q) !== inside(prev)) {
            const t = (at - prev[axis]) / (q[axis] - prev[axis]);
            out.push([prev[0] + t * (q[0] - prev[0]), prev[1] + t * (q[1] - prev[1])]);
          }
          if (inside(q)) out.push(q);
        });
        pts = out;
        if (pts.length < 3) return null;
      }
      return pts;
    }
    function zoneLabelAt(polygons, title) {
      const W = holder.clientWidth, H = holder.clientHeight;
      const seen = polygons.map((poly) => clipToScreen(poly, W, H)).filter(Boolean);
      // The middle of what is seen, by area. Each piece counts for its size whichever way
      // round its outline runs, so two pieces cannot cancel each other out.
      let area = 0, cy = 0;
      for (const poly of seen) {
        let a = 0, c = 0;
        poly.forEach((q, i) => {
          const n = poly[(i + 1) % poly.length];
          const cross = q[0] * n[1] - n[0] * q[1];
          a += cross;
          c += (q[1] + n[1]) * cross;
        });
        if (Math.abs(a) < 1e-6) continue;
        area += Math.abs(a) / 2;
        cy += (c / (3 * a)) * (Math.abs(a) / 2);
      }
      if (!seen.length) return null;
      // An area seen so nearly edge-on that it has no size to speak of is labelled at its middle all the same.
      const ys = seen.flat().map((q) => q[1]);
      // An outline seen edge-on can cross itself, which throws its worked-out middle off; the height is kept within it.
      const y = area > 1 ? Math.max(Math.min(...ys), Math.min(Math.max(...ys), cy / area)) : (Math.min(...ys) + Math.max(...ys)) / 2;
      // The stretches of the area crossed by a level line at that height; the widest takes the label.
      let best = null;
      for (const poly of seen) {
        const xs = [];
        poly.forEach((q, i) => {
          const n = poly[(i + 1) % poly.length];
          if ((q[1] > y) !== (n[1] > y)) xs.push(q[0] + ((y - q[1]) / (n[1] - q[1])) * (n[0] - q[0]));
        });
        xs.sort((a, b) => a - b);
        for (let i = 0; i + 1 < xs.length; i += 2) if (!best || xs[i + 1] - xs[i] > best[1] - best[0]) best = [xs[i], xs[i + 1]];
      }
      if (!best) { const xs = seen.flat().map((q) => q[0]); best = [Math.min(...xs), Math.max(...xs)]; }
      ctx.font = '600 12px "Courier New", Courier, monospace';
      const half = ctx.measureText(title).width / 2 + 7 + 6;
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(Math.max(lo, hi), v));
      // labelAt draws its box just above the point given, so the point is a little below the middle.
      return [clamp((best[0] + best[1]) / 2, half, W - half), clamp(y + 12, 28, H - 6)];
    }
    function labelAt(x, y, title) {
      ctx.font = '600 12px "Courier New", Courier, monospace';
      const w = ctx.measureText(title).width + 14;
      ctx.fillStyle = 'rgba(13, 17, 20, 0.85)';
      ctx.beginPath();
      ctx.roundRect(x - w / 2, y - 22, w, 20, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(title, x, y - 12);
    }
    function drawProposalLabel(cam, item, shapes) {
      const title = `${item.name} · ${FROM_VOTES}`;
      if (item.rings) {
        const shape = shapes.find((sh) => sh.id === item.id);
        const at = shape && zoneLabelAt(shape.polygons, title);
        if (at) labelAt(at[0], at[1], title);
        return;
      }
      const c = toCamera(cam, place(item, 0, 0, shapeOf(item).bounds.top + 0.25));
      if (c[2] <= NEAR) return;
      const [x, y] = toScreen(cam, c);
      labelAt(x, y, title);
    }

    function drawLabel(cam, obj) {
      const item = CATALOG[obj.type];
      const c = toCamera(cam, place(obj, 0, 0, item.bounds.top + 0.25));
      if (c[2] <= NEAR) return;
      const [x, y] = toScreen(cam, c);
      ctx.font = '600 12px "Courier New", Courier, monospace';
      const title = titleOf(obj);
      const w = ctx.measureText(title).width + 14;
      ctx.fillStyle = 'rgba(13, 17, 20, 0.85)';
      ctx.beginPath();
      ctx.roundRect(x - w / 2, y - 22, w, 20, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(title, x, y - 12);
    }

    let frame = null;
    // Each placed object lies on the slope of the ground under it (slope.js). The slope is
    // found again only when the object has moved, turned or changed size, or the terrain map
    // has arrived; it is worked out from the map, so it is not saved with the object.
    function settle() {
      for (const obj of state.objects) {
        const b = shapeOf(obj).bounds;
        // A curved path made longer or shorter keeps its line, with a handle every two metres or so.
        if (obj.curve) { const fit = PathCurve.fitted(obj.curve, b.z1 - b.z0, obj.joints); if (fit) obj.curve = fit; else delete obj.curve; }
        const as = `${state.terrain ? 1 : 0} ${obj.x} ${obj.z} ${obj.rot} ${obj.k} ${b.x0} ${b.x1} ${b.z0} ${b.z1}`;
        if (obj.sloped === as) continue;
        obj.sloped = as;
        obj.slope = state.terrain ? Slope.fit((d) => terrainDistance(state.terrain, d), obj, b) : null;
      }
    }

    function draw() {
      frame = requestAnimationFrame(draw);
      if (!holder.offsetParent) return;   // hidden behind the Flat view: nothing to draw
      const width = holder.clientWidth, height = holder.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      settle();
      const cam = camera();
      const sel = selectedObject();
      const hover = state.hover;
      // The list beside the panorama marks what is selected here, so it is told when that changes.
      if (marksNow() !== lastMarks) { lastMarks = marksNow(); listsChanged(); }

      // Ground cursor: a one-metre disc lying on the ground under the pointer.
      const spot = state.menu || (hover && hover.kind === 'ground' && !state.drag ? hover : null);
      if (spot) {
        const disc = ring(cam, spot, 0.5);
        if (disc) {
          path(disc);
          ctx.fillStyle = state.menu ? 'rgba(255, 255, 255, 0.5)' : 'rgba(255, 255, 255, 0.28)';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
          ctx.stroke();
        }
      }

      // The voted proposals lie under what people place: areas on the ground first.
      const shown = state.showProposals ? state.proposals : { objects: [], zones: [] };
      const pointed = hover && hover.kind === 'proposal' ? hover.id : null;
      const marked = (id) => (id === state.pinned ? 'selected' : id === pointed ? 'hover' : null);
      const shapes = [];
      for (const zone of shown.zones) {
        if (isHidden(zone)) continue;
        const polygons = drawZone(cam, zone, marked(zone.id));
        if (polygons.length) shapes.push({ id: zone.id, proposal: true, polygons });
      }
      // Far objects first, so nearer ones are drawn over them.
      const ordered = [...shown.objects, ...(state.showOwn ? state.objects : [])].filter((o) => !isHidden(o)).sort((a, b) => Math.hypot(b.x, b.y, b.z) - Math.hypot(a.x, a.y, a.z));
      for (const obj of ordered) {
        const emphasis = obj.proposal ? marked(obj.id)
          : isChosen(obj.id) ? 'selected' : hover && hover.kind === 'object' && hover.id === obj.id ? 'hover' : null;
        shapes.push({ id: obj.id, proposal: !!obj.proposal, polygons: drawObject(cam, obj, emphasis) });
      }
      state.shapes = shapes.reverse();   // nearest first, for picking; areas on the ground last

      if (hover && hover.kind === 'object' && byId(hover.id) && byId(hover.id) !== sel) drawLabel(cam, byId(hover.id));
      for (const id of new Set([state.pinned, pointed])) {
        const item = id && state.showProposals && proposalById(id);
        if (item) drawProposalLabel(cam, item, shapes);
      }

      if (sel && !many()) {
        // A path's curve handles: small squares along its middle line, to drag sideways.
        bendHandles(cam, sel).forEach((p, i) => {
          if (!p) return;
          const hot = (hover && hover.kind === 'bend' && hover.i === i) || (state.drag && state.drag.kind === 'bend' && state.drag.i === i);
          ctx.beginPath();
          ctx.rect(p[0] - BEND_HANDLE, p[1] - BEND_HANDLE, 2 * BEND_HANDLE, 2 * BEND_HANDLE);
          ctx.fillStyle = hot ? '#ffd23f' : '#fff';
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = '#16202a';
          ctx.stroke();
        });
        // Pointed at, a curve handle says what it is for. Not while it is being dragged.
        if (hover && hover.kind === 'bend' && !state.drag) {
          const p = bendHandles(cam, sel)[hover.i];
          const ends = hover.i === 0 || hover.i === bendHandles(cam, sel).length - 1;
          if (p) labelAt(p[0], p[1] - BEND_HANDLE - 4, ends ? 'Drag sideways to curve the path here' : 'Drag sideways to curve · double-click to remove');
        }
      }
      if (sel) {
        // Rotate handle with a line back to the object. With several selected it turns them all.
        const h = many() ? groupHandleOnScreen(cam, chosen(), sel) : handleOnScreen(cam, sel);
        if (h) {
          ctx.beginPath();
          ctx.moveTo(h.from[0], h.from[1]);
          ctx.lineTo(h.at[0], h.at[1]);
          ctx.lineWidth = h.radius < 5 ? 1 : 2;
          ctx.strokeStyle = '#fff';
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(h.at[0], h.at[1], h.radius, 0, 2 * Math.PI);
          ctx.fillStyle = hover && hover.kind === 'handle' ? '#ffd23f' : '#fff';
          ctx.fill();
          ctx.lineWidth = h.radius < 5 ? 1 : 2;
          ctx.strokeStyle = '#16202a';
          ctx.stroke();
        }
      }

      holder.dataset.cursor = state.drag ? (state.drag.kind === 'rotate' ? 'rotate' : state.drag.kind === 'bend' && sel ? bendCursor(cam, sel, state.drag.i) : 'move')
        : !hover ? '' : hover.kind === 'handle' ? 'rotate' : hover.kind === 'bend' && sel ? bendCursor(cam, sel, hover.i)
          : hover.kind === 'object' ? (isChosen(hover.id) ? 'move' : 'pointer')
            : hover.kind === 'proposal' ? 'pointer' : 'ground';
    }

    setShowOwn(state.showOwn);
    draw();
    ready = true;

    return {
      setProposals, showProposals, showOwn: setShowOwn, lists, focus, hide: setHidden,
      destroy() {
        cancelAnimationFrame(frame);
        flush();   // do not lose a change made just before closing
        events.forEach(([type, fn]) => holder.removeEventListener(type, fn, true));
        ['mousedown', 'mousemove', 'mouseup'].forEach((type) => holder.removeEventListener(type, holdMouse, true));
        holder.removeEventListener('pointerleave', onLeave);
        document.removeEventListener('keydown', onKey, true);
        [canvas, menu, toolbar, status, steps].forEach((node) => node.remove());
        delete holder.dataset.cursor;
      },
      // For tests: where a ground point appears on screen, and what the camera sees.
      debug: { state, camera, pano, groundAt: (sx, sy) => surfaceAt(camera(), sx, sy), rayAt: (sx, sy) => rayAt(camera(), sx, sy),
        screenOf: (point) => screenOfPoint(camera(), point) },
    };
  }

  return { attach, CAMERA_HEIGHT };
})();
