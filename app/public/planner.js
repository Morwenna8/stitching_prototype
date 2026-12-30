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

  // Placeholder shapes. Each part is a box: w (across), d (front to back), h (tall),
  // optionally offset by dx / dz and lifted by y. Sizes in metres. `stretch` names the
  // axis ('w' or 'd') along which the object can be made longer or shorter.
  const CATEGORIES = [
    { name: 'Seating', color: [201, 120, 40], items: [
      { type: 'bench', name: 'Bench', parts: [{ w: 1.8, d: 0.55, h: 0.45 }, { w: 1.8, d: 0.1, h: 0.85, dz: -0.28 }] },
      { type: 'picnic-table', name: 'Picnic table', parts: [{ w: 1.8, d: 0.8, h: 0.75 }, { w: 1.8, d: 0.3, h: 0.45, dz: 0.7 }, { w: 1.8, d: 0.3, h: 0.45, dz: -0.7 }] },
    ] },
    { name: 'Greenery', color: [46, 140, 70], items: [
      { type: 'tree', name: 'Tree', parts: [{ w: 0.4, d: 0.4, h: 2.5 }, { w: 3.5, d: 3.5, h: 3.5, y: 2.5 }] },
      { type: 'planter', name: 'Planter', parts: [{ w: 1.2, d: 1.2, h: 0.6 }, { w: 1.0, d: 1.0, h: 0.5, y: 0.6 }] },
      { type: 'garden', name: 'Community garden', parts: [{ w: 6, d: 4, h: 0.4 }] },
    ] },
    { name: 'Recreation', color: [150, 80, 190], items: [
      { type: 'playground', name: 'Playground', parts: [{ w: 8, d: 8, h: 0.05 }, { w: 3, d: 3, h: 2.5 }] },
      { type: 'half-court', name: 'Basketball half court', parts: [{ w: 15, d: 14, h: 0.03 }, { w: 0.3, d: 0.3, h: 3.05, dz: -6.5 }, { w: 1.8, d: 0.1, h: 1.05, y: 2.9, dz: -6.2 }] },
      { type: 'dog-run', name: 'Dog run', parts: [{ w: 10, d: 0.08, h: 1.2, dz: 3 }, { w: 10, d: 0.08, h: 1.2, dz: -3 }, { w: 0.08, d: 6, h: 1.2, dx: 5 }, { w: 0.08, d: 6, h: 1.2, dx: -5 }] },
    ] },
    { name: 'Getting around', color: [30, 120, 210], items: [
      { type: 'bike-path', name: 'Bike path', stretch: 'd', parts: [{ w: 2, d: 12, h: 0.03 }] },
      { type: 'bike-rack', name: 'Bike rack', parts: [{ w: 2, d: 0.6, h: 0.9 }] },
      { type: 'bus-shelter', name: 'Bus shelter', parts: [{ w: 4, d: 0.1, h: 2.4, dz: -0.7 }, { w: 4, d: 1.5, h: 0.12, y: 2.4 }] },
    ] },
    { name: 'Street furniture', color: [95, 105, 120], items: [
      { type: 'street-light', name: 'Street light', parts: [{ w: 0.25, d: 0.25, h: 5 }, { w: 0.3, d: 1.0, h: 0.2, y: 5, dz: 0.4 }] },
      { type: 'bin', name: 'Litter bin', parts: [{ w: 0.6, d: 0.6, h: 1.0 }] },
    ] },
  ];
  const CATALOG = {};
  for (const cat of CATEGORIES) {
    for (const item of cat.items) {
      // Footprint: the box on the ground that encloses every part.
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, top = 0;
      for (const p of item.parts) {
        x0 = Math.min(x0, (p.dx || 0) - p.w / 2); x1 = Math.max(x1, (p.dx || 0) + p.w / 2);
        z0 = Math.min(z0, (p.dz || 0) - p.d / 2); z1 = Math.max(z1, (p.dz || 0) + p.d / 2);
        top = Math.max(top, (p.y || 0) + p.h);
      }
      CATALOG[item.type] = { ...item, color: cat.color, bounds: { x0, x1, z0, z1, top } };
    }
  }

  // An object's parts and footprint at its own length. obj.len multiplies the size
  // along the type's stretch axis (1 = as listed); other types ignore it.
  function shapeOf(obj) {
    if (obj.shape) return obj.shape;       // a voted proposal carries its own boxes
    const item = CATALOG[obj.type];
    const f = item.stretch && obj.len > 0 ? obj.len : 1;
    if (f === 1) return item;
    const b = item.bounds;
    if (item.stretch === 'd') {
      return { parts: item.parts.map((p) => ({ ...p, d: p.d * f, dz: (p.dz || 0) * f })), bounds: { ...b, z0: b.z0 * f, z1: b.z1 * f } };
    }
    return { parts: item.parts.map((p) => ({ ...p, w: p.w * f, dx: (p.dx || 0) * f })), bounds: { ...b, x0: b.x0 * f, x1: b.x1 * f } };
  }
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
  const TILT_PER_M = 0.08, TILT_MAX = 5;
  function place(obj, lx, lz, y = 0) {
    const s = Math.sin(obj.rot * RAD), c = Math.cos(obj.rot * RAD);
    const ox = lx * c + lz * s, oz = -lx * s + lz * c;
    const flat = Math.hypot(obj.x, obj.z);
    const tilt = Math.min(TILT_MAX, TILT_PER_M * flat) * RAD;
    if (flat < 1e-6 || tilt === 0) return [obj.x + ox, obj.y + y, obj.z + oz];
    // Turn the offset about the level axis that lies across the line of sight.
    const ux = obj.x / flat, uz = obj.z / flat;
    const along = ox * ux + oz * uz;
    const shift = along * Math.cos(tilt) - y * Math.sin(tilt) - along;
    return [obj.x + ox + shift * ux, obj.y + y * Math.cos(tilt) + along * Math.sin(tilt), obj.z + oz + shift * uz];
  }

  // The faces of an object's boxes in world space, each with a shade and a depth.
  function facesOf(obj) {
    const faces = [];
    for (const part of shapeOf(obj).parts) {
      const dx = part.dx || 0, dz = part.dz || 0, y0 = part.y || 0, y1 = y0 + part.h;
      const corner = (ix, iz, y) => place(obj, dx + (ix * part.w) / 2, dz + (iz * part.d) / 2, y);
      const ring = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      faces.push({ shade: 1.12, points: ring.map(([ix, iz]) => corner(ix, iz, y1)) });
      if (y0 > 0) faces.push({ shade: 0.6, points: ring.map(([ix, iz]) => corner(ix, iz, y0)) });
      ring.forEach(([ix, iz], i) => {
        const [jx, jz] = ring[(i + 1) % 4];
        faces.push({ shade: i % 2 ? 0.74 : 0.9, points: [corner(ix, iz, y0), corner(jx, jz, y0), corner(jx, jz, y1), corner(ix, iz, y1)] });
      });
    }
    for (const f of faces) {
      const c = [0, 1, 2].map((i) => f.points.reduce((s, p) => s + p[i], 0) / f.points.length);
      f.depth = Math.hypot(c[0], c[1], c[2]);
    }
    return faces.sort((a, b) => b.depth - a.depth);
  }

  function footprint(obj, margin = 0) {
    const b = shapeOf(obj).bounds;
    return [[b.x0 - margin, b.z0 - margin], [b.x1 + margin, b.z0 - margin], [b.x1 + margin, b.z1 + margin], [b.x0 - margin, b.z1 + margin]]
      .map(([lx, lz]) => place(obj, lx, lz, 0.01));
  }

  // The rotate handle sits on the ground just in front of the object.
  const handlePoint = (obj) => place(obj, 0, shapeOf(obj).bounds.z1 + 0.8, 0.01);

  // Radius of the rotate handle in pixels. It shrinks with the object's apparent size
  // (0.2 m on the ground, between 3 and 8 px) so that it does not cover a distant object.
  const handleRadius = (cam, depth) => Math.max(3, Math.min(8, (0.2 * cam.focal) / depth));

  // Where the rotate handle is drawn: the front edge of the object, the handle centre
  // and its radius, in screen pixels. Far away, the 0.8 m between object and handle
  // shrinks to almost nothing, so the handle is pushed out along the same screen
  // direction until there is a clear gap. Returns null when it is behind the camera.
  function handleOnScreen(cam, obj) {
    const a = toCamera(cam, place(obj, 0, shapeOf(obj).bounds.z1, 0.01));
    const b = toCamera(cam, handlePoint(obj));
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
  function attach({ holder, pano, view, ground, objects, onChange }) {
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
      pinned: null,     // the proposal last clicked: its label stays up
    };
    function setProposals(data, visible) {
      state.proposals = {
        objects: ((data && data.objects) || []).map((o) => ({ ...o, proposal: true, shape: boxed(o.parts) })),
        zones: ((data && data.zones) || []).map((z) => ({ ...z, proposal: true })),
      };
      state.pinned = null;
      state.showProposals = !!visible;
    }
    function showProposals(visible) {
      state.showProposals = !!visible;
      if (!visible) state.pinned = null;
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
    const local = (e) => {
      const r = holder.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    // Saves are batched so a drag or a run of rotate clicks is one request, and one step
    // of the history below.
    let saveTimer = null;
    const stored = () => JSON.stringify(state.objects.map(({ id, type, x, y, z, rot, k, len }) => ({ id, type, x: +x.toFixed(3), y: +y.toFixed(3), z: +z.toFixed(3), rot: +rot.toFixed(1), k: +k.toFixed(4), len: +len.toFixed(4) })));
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
    };
    // Go one step back (from `before`) or forward again (from `after`).
    function travel(from, to) {
      flush();   // a change still waiting to be saved is a step of its own first
      if (!from.length) return;
      to.push(saved);
      saved = from.pop();
      state.objects = JSON.parse(saved).filter((o) => CATALOG[o.type]);
      state.drag = state.press = null;
      if (!byId(state.selected)) state.selected = null;
      closeMenu();
      syncToolbar();
      onChange(JSON.parse(saved));
      updateStatus();
      showSteps();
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
      statusText.textContent = n
        ? `${n} ${n === 1 ? 'object' : 'objects'} placed. Click ${where} to add another, or click an object to move it.`
        : `Click ${where} to place an object.`;
      if (view.horizon === 'estimate') statusText.textContent += ' The horizon here is estimated, so sizes are approximate.';
    }

    // ----- place menu -----

    function openMenu(point, sx, sy) {
      state.menu = point;
      state.selected = null;
      menu.replaceChildren(el('h3', { textContent: 'Place here' }), ...CATEGORIES.map((cat) => el('div', { className: 'place-group' },
        el('h4', { textContent: cat.name }),
        ...cat.items.map((item) => {
          const b = CATALOG[item.type].bounds;
          const swatch = el('i');
          swatch.style.background = `rgb(${cat.color})`;
          const button = el('button', { type: 'button' }, swatch, el('span', { textContent: item.name }),
            el('small', { textContent: `${metres(b.x1 - b.x0)} × ${metres(b.z1 - b.z0)} m` }));
          button.setAttribute('role', 'menuitem');
          button.onclick = () => addObject(item.type, point);
          return button;
        }))));
      menu.hidden = false;
      // Keep the menu inside the viewer, beside the clicked spot.
      const w = menu.offsetWidth, h = menu.offsetHeight;
      const left = sx + 16 + w > holder.clientWidth ? sx - 16 - w : sx + 16;
      menu.style.left = `${Math.max(8, left)}px`;
      menu.style.top = `${Math.max(8, Math.min(sy - 40, holder.clientHeight - h - 8))}px`;
      menu.querySelector('button').focus();
      syncToolbar();
    }
    function closeMenu() {
      if (!state.menu) return;
      state.menu = null;
      menu.hidden = true;
    }
    menu.addEventListener('keydown', (e) => {
      const buttons = [...menu.querySelectorAll('button')];
      const i = buttons.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
      }
    });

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
      closeMenu();
      state.selected = obj.id;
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

    function syncToolbar() {
      const obj = selectedObject();
      toolbar.hidden = !obj;
      if (!obj) return;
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
      done.onclick = () => { state.selected = null; syncToolbar(); };
      toolbar.replaceChildren(
        Object.assign(el('strong', { textContent: titleOf(obj) }), { style: `color: ${titleColor(obj)}` }),
        sizer, longer,
        turn(-15, 'Rotate left 15 degrees', '⟲'), turn(15, 'Rotate right 15 degrees', '⟳'), remove, done);
    }
    function lengthLabel(obj) {
      const m = lengthOf(obj);
      return `apx. ${m < 10 ? m.toFixed(1) : Math.round(m)} m long`;
    }
    function removeSelected() {
      state.objects = state.objects.filter((o) => o.id !== state.selected);
      state.selected = null;
      changed();
      syncToolbar();
    }

    // ----- pointer -----

    // What is under a screen point: the rotate handle, an object, or the ground.
    function pick(cam, sx, sy) {
      const sel = selectedObject();
      if (sel) {
        const h = handleOnScreen(cam, sel);
        if (h && Math.hypot(h.at[0] - sx, h.at[1] - sy) <= h.radius + 5) return { kind: 'handle' };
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

    function onDown(e) {
      if (inUi(e) || e.button !== 0) return;
      const [sx, sy] = local(e);
      const cam = camera();
      const hit = pick(cam, sx, sy);
      state.press = { sx, sy, hit, moved: false };
      const sel = selectedObject();
      if (hit && hit.kind === 'handle') {
        state.drag = { kind: 'rotate' };
      } else if (hit && hit.kind === 'object' && sel && hit.id === sel.id) {
        // Keep the grabbed spot under the pointer rather than snapping to the centre.
        const base = screenOfPoint(cam, sel) || [sx, sy];
        state.drag = { kind: 'move', dx: base[0] - sx, dy: base[1] - sy };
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
          if (g) {
            sel.x = g.x * sel.k; sel.y = g.y * sel.k; sel.z = g.z * sel.k;
          }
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

    function onUp(e) {
      const press = state.press;
      state.press = null;
      if (state.drag) {
        stop(e);
        const wasClick = press && !press.moved;
        state.drag = null;
        if (!wasClick) changed();
        return;
      }
      if (!press || press.moved || inUi(e)) return;
      // A click, not a pan.
      const hit = press.hit;
      if (state.menu) {
        closeMenu();
      } else if (hit && hit.kind === 'proposal') {
        // A proposal cannot be moved or changed: a click only keeps its label up.
        state.selected = null;
        state.pinned = state.pinned === hit.id ? null : hit.id;
      } else if (state.pinned) {
        state.pinned = null;
        if (hit && hit.kind === 'object') state.selected = hit.id;
      } else if (hit && hit.kind === 'object') {
        state.selected = hit.id;
      } else if (state.selected) {
        state.selected = null;
      } else if (hit && hit.kind === 'ground') {
        openMenu({ x: hit.x, y: hit.y, z: hit.z }, press.sx, press.sy);
        return;
      }
      syncToolbar();
    }

    // Arrow keys: [away from the camera, to the right as seen from the camera].
    const ARROWS = { ArrowUp: [1, 0], ArrowDown: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };

    // Move an object one step along the ground: 3% of its distance, at least 10 cm.
    // It follows the terrain, and stays put where the next step is not ground.
    function nudge(obj, away, across, times) {
      const flat = Math.hypot(obj.x, obj.z);
      if (flat < 1e-6) return;
      const step = Math.max(0.1, 0.03 * flat) * times;
      const ux = obj.x / flat, uz = obj.z / flat;
      const x = obj.x + step * (away * ux + across * uz), z = obj.z + step * (away * uz - across * ux);
      if (!state.terrain) {
        if (Math.hypot(x, z) > MAX_DISTANCE) return;
        obj.x = x; obj.z = z;
      } else {
        // Look toward the new spot and take the ground the terrain map has there.
        const len = Math.hypot(x, obj.y, z);
        const d = [x / len, obj.y / len, z / len];
        const t = terrainDistance(state.terrain, d);
        if (t === null) return;
        obj.x = d[0] * t * obj.k; obj.y = d[1] * t * obj.k; obj.z = d[2] * t * obj.k;
      }
      changed();
    }

    function onKey(e) {
      if (!holder.offsetParent) return;   // hidden behind the Flat view: keys are not for the planner
      const key = e.key.toLowerCase();
      if ((key === 'z' || key === 'y') && (e.metaKey || e.ctrlKey) && !e.altKey && !(e.target instanceof HTMLInputElement)) {
        // Undo and redo here are for the placed objects, not for the map behind.
        e.preventDefault();
        e.stopPropagation();
        if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)) travel(after, before); else travel(before, after);
      } else if (e.key === 'Escape' && (state.menu || state.selected)) {
        e.stopPropagation();     // close the menu or deselect before the viewer itself closes
        closeMenu();
        state.selected = null;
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

    function drawObject(cam, obj, emphasis) {
      const colour = colourOf(obj);
      const polygons = [];
      const base = projectPolygon(cam, footprint(obj));
      if (base) {
        path(base);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
        ctx.fill();
      }
      for (const face of facesOf(obj)) {
        const poly = projectPolygon(cam, face.points);
        if (!poly) continue;
        polygons.push(poly);
        path(poly);
        const [r, g, b] = colour.map((c) => Math.min(255, Math.round(c * face.shade)));
        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.82)`;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.stroke();
      }
      if (emphasis) {
        const outline = projectPolygon(cam, footprint(obj, 0.15));
        if (outline) {
          path(outline);
          ctx.setLineDash(emphasis === 'selected' ? [] : [6, 5]);
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = '#fff';
          ctx.stroke();
          ctx.setLineDash([]);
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
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${zone.away ? 0.5 : 0.6})`;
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
      const title = `${item.away ? `${item.name} (voted away)` : item.name} · ${FROM_VOTES}`;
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
      const cam = camera();
      const sel = selectedObject();
      const hover = state.hover;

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
        const polygons = drawZone(cam, zone, marked(zone.id));
        if (polygons.length) shapes.push({ id: zone.id, proposal: true, polygons });
      }
      // Far objects first, so nearer ones are drawn over them.
      const ordered = [...shown.objects, ...state.objects].sort((a, b) => Math.hypot(b.x, b.y, b.z) - Math.hypot(a.x, a.y, a.z));
      for (const obj of ordered) {
        const emphasis = obj.proposal ? marked(obj.id)
          : sel === obj ? 'selected' : hover && hover.kind === 'object' && hover.id === obj.id ? 'hover' : null;
        shapes.push({ id: obj.id, proposal: !!obj.proposal, polygons: drawObject(cam, obj, emphasis) });
      }
      state.shapes = shapes.reverse();   // nearest first, for picking; areas on the ground last

      if (hover && hover.kind === 'object' && byId(hover.id) && byId(hover.id) !== sel) drawLabel(cam, byId(hover.id));
      for (const id of new Set([state.pinned, pointed])) {
        const item = id && state.showProposals && proposalById(id);
        if (item) drawProposalLabel(cam, item, shapes);
      }

      if (sel) {
        // Rotate handle with a line back to the object.
        const h = handleOnScreen(cam, sel);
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

      holder.dataset.cursor = state.drag ? (state.drag.kind === 'rotate' ? 'rotate' : 'move')
        : !hover ? '' : hover.kind === 'handle' ? 'rotate'
          : hover.kind === 'object' ? (sel && hover.id === sel.id ? 'move' : 'pointer')
            : hover.kind === 'proposal' ? 'pointer' : 'ground';
    }

    updateStatus();
    draw();

    return {
      setProposals, showProposals,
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

  return { attach, CATEGORIES, CAMERA_HEIGHT };
})();
