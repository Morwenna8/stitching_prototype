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
 * of the panorama. An object is { id, type, x, y, z, rot, k }: (x, y, z) is the centre of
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
  // optionally offset by dx / dz and lifted by y. Sizes in metres.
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
      { type: 'bike-path', name: 'Bike path', parts: [{ w: 2, d: 12, h: 0.03 }] },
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

  // Terrain map: an image whose red+green hold log distance and blue marks ground.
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
          isGround[i] = px[4 * i + 2] > 127 ? 1 : 0;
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
    return weight > 0 ? Math.exp(sum / weight) : null;
  }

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
  function place(obj, lx, lz, y = 0) {
    const s = Math.sin(obj.rot * RAD), c = Math.cos(obj.rot * RAD);
    return [obj.x + lx * c + lz * s, obj.y + y, obj.z - lx * s + lz * c];
  }

  // The faces of an object's boxes in world space, each with a shade and a depth.
  function facesOf(obj) {
    const faces = [];
    for (const part of CATALOG[obj.type].parts) {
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
    const b = CATALOG[obj.type].bounds;
    return [[b.x0 - margin, b.z0 - margin], [b.x1 + margin, b.z0 - margin], [b.x1 + margin, b.z1 + margin], [b.x0 - margin, b.z1 + margin]]
      .map(([lx, lz]) => place(obj, lx, lz, 0.01));
  }

  // The rotate handle sits on the ground just in front of the object.
  const handlePoint = (obj) => place(obj, 0, CATALOG[obj.type].bounds.z1 + 0.8, 0.01);

  // Radius of the rotate handle in pixels. It shrinks with the object's apparent size
  // (0.2 m on the ground, between 3 and 8 px) so that it does not cover a distant object.
  const handleRadius = (cam, depth) => Math.max(3, Math.min(8, (0.2 * cam.focal) / depth));

  // Where the rotate handle is drawn: the front edge of the object, the handle centre
  // and its radius, in screen pixels. Far away, the 0.8 m between object and handle
  // shrinks to almost nothing, so the handle is pushed out along the same screen
  // direction until there is a clear gap. Returns null when it is behind the camera.
  function handleOnScreen(cam, obj) {
    const a = toCamera(cam, place(obj, 0, CATALOG[obj.type].bounds.z1, 0.01));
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
      objects: objects.filter((o) => CATALOG[o.type]).map((o) => ({ ...o, y: Number.isFinite(o.y) ? o.y : -CAMERA_HEIGHT, k: o.k > 0 ? o.k : 1 })),
      selected: null,   // object id
      hover: null,      // { kind: 'object', id } | { kind: 'handle' } | { kind: 'ground', x, y, z }
      drag: null,       // { kind: 'move', dx, dy } (screen offset to the object's base) | { kind: 'rotate' }
      press: null,      // pointer down that may turn out to be a click
      menu: null,       // { x, y, z } while the place menu is open
      terrain: null,    // loaded terrain map, or null for the flat-plane fallback
      shapes: [],       // per-object screen polygons from the last frame, near to far
    };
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
        if (moved) changed();
      });
    }

    // The ground point seen at a screen position, or null where there is no ground.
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
    const status = el('p', { className: 'planner-status' });
    status.setAttribute('aria-live', 'polite');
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

    // Saves are batched so a drag or a run of rotate clicks is one request.
    let saveTimer = null;
    const flush = () => {
      if (saveTimer === null) return;
      clearTimeout(saveTimer);
      saveTimer = null;
      onChange(state.objects.map(({ id, type, x, y, z, rot, k }) => ({ id, type, x: +x.toFixed(3), y: +y.toFixed(3), z: +z.toFixed(3), rot: +rot.toFixed(1), k: +k.toFixed(4) })));
    };
    const changed = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 400);
      updateStatus();
    };
    function updateStatus() {
      const n = state.objects.length;
      status.textContent = n
        ? `${n} ${n === 1 ? 'object' : 'objects'} placed. Click the ground to add another, or click an object to move it.`
        : 'Click the ground to place an object.';
      if (view.horizon === 'estimate') status.textContent += ' The horizon here is estimated, so sizes are approximate.';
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
      const obj = { id: Math.random().toString(36).slice(2, 10), type, x: point.x * k, y: point.y * k, z: point.z * k, rot, k };
      state.objects.push(obj);
      closeMenu();
      state.selected = obj.id;
      changed();
      syncToolbar();
    }

    // ----- selected-object toolbar -----

    function syncToolbar() {
      const obj = selectedObject();
      toolbar.hidden = !obj;
      if (!obj) return;
      const turn = (deg, label, text) => {
        const b = el('button', { type: 'button', textContent: text, title: label });
        b.setAttribute('aria-label', label);
        b.onclick = () => { obj.rot = (obj.rot + deg + 360) % 360; changed(); };
        return b;
      };
      // Slide the object along the line of sight: it keeps its place on screen and
      // changes apparent size, for where the estimated distance looks wrong.
      const slide = (factor, label, text) => {
        const b = el('button', { type: 'button', textContent: text, title: label });
        b.setAttribute('aria-label', label);
        b.onclick = () => {
          const k = Math.max(0.1, Math.min(10, obj.k * factor));
          const f = k / obj.k;
          obj.x *= f; obj.y *= f; obj.z *= f; obj.k = k;
          changed();
          away.textContent = distanceLabel(obj);
        };
        return b;
      };
      const away = el('span', { className: 'away', textContent: distanceLabel(obj) });
      const remove = el('button', { type: 'button', className: 'danger', textContent: 'Delete' });
      remove.onclick = () => removeSelected();
      const done = el('button', { type: 'button', textContent: 'Done' });
      done.onclick = () => { state.selected = null; syncToolbar(); };
      toolbar.replaceChildren(
        el('strong', { textContent: CATALOG[obj.type].name }), away,
        slide(1 / 1.15, 'Bring closer, so it looks bigger', 'Closer'), slide(1.15, 'Push farther, so it looks smaller', 'Farther'),
        turn(-15, 'Rotate left 15 degrees', '⟲'), turn(15, 'Rotate right 15 degrees', '⟳'), remove, done);
    }
    function distanceLabel(obj) {
      const d = Math.hypot(obj.x, obj.y, obj.z);
      return `${d < 10 ? d.toFixed(1) : Math.round(d)} m away`;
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
        if (shape.polygons.some((poly) => inPolygon(poly, sx, sy))) return { kind: 'object', id: shape.id };
      }
      const g = surfaceAt(cam, sx, sy);
      return g ? { kind: 'ground', ...g } : null;
    }

    const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
    const inUi = (e) => menu.contains(e.target) || toolbar.contains(e.target);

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
            const away = toolbar.querySelector('.away');
            if (away) away.textContent = distanceLabel(sel);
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

    function onKey(e) {
      if (e.key === 'Escape' && (state.menu || state.selected)) {
        e.stopPropagation();     // close the menu or deselect before the viewer itself closes
        closeMenu();
        state.selected = null;
        syncToolbar();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected && !state.menu) {
        e.preventDefault();
        removeSelected();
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
    [menu, toolbar].forEach((node) => ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'dblclick'].forEach((type) => node.addEventListener(type, (e) => e.stopPropagation())));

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
      const item = CATALOG[obj.type];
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
        const [r, g, b] = item.color.map((c) => Math.min(255, Math.round(c * face.shade)));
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

    function drawLabel(cam, obj) {
      const item = CATALOG[obj.type];
      const c = toCamera(cam, place(obj, 0, 0, item.bounds.top + 0.25));
      if (c[2] <= NEAR) return;
      const [x, y] = toScreen(cam, c);
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const w = ctx.measureText(item.name).width + 14;
      ctx.fillStyle = 'rgba(13, 17, 20, 0.85)';
      ctx.beginPath();
      ctx.roundRect(x - w / 2, y - 22, w, 20, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(item.name, x, y - 12);
    }

    let frame = null;
    function draw() {
      frame = requestAnimationFrame(draw);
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

      // Far objects first, so nearer ones are drawn over them.
      const ordered = [...state.objects].sort((a, b) => Math.hypot(b.x, b.y, b.z) - Math.hypot(a.x, a.y, a.z));
      const shapes = [];
      for (const obj of ordered) {
        const emphasis = sel === obj ? 'selected' : hover && hover.kind === 'object' && hover.id === obj.id ? 'hover' : null;
        shapes.push({ id: obj.id, polygons: drawObject(cam, obj, emphasis) });
      }
      state.shapes = shapes.reverse();   // nearest first, for picking

      if (hover && hover.kind === 'object' && byId(hover.id) && byId(hover.id) !== sel) drawLabel(cam, byId(hover.id));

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
        // Toolbar floats above the object, kept on screen.
        const top = toCamera(cam, place(sel, 0, 0, CATALOG[sel.type].bounds.top + 0.3));
        const visible = top[2] > NEAR;
        toolbar.style.visibility = visible ? 'visible' : 'hidden';
        if (visible) {
          const [tx, ty] = toScreen(cam, top);
          const w = toolbar.offsetWidth, h = toolbar.offsetHeight;
          toolbar.style.left = `${Math.max(8, Math.min(tx - w / 2, width - w - 8))}px`;
          toolbar.style.top = `${Math.max(8, Math.min(ty - h - 8, height - h - 8))}px`;
        }
      }

      holder.dataset.cursor = state.drag ? (state.drag.kind === 'rotate' ? 'rotate' : 'move')
        : !hover ? '' : hover.kind === 'handle' ? 'rotate'
          : hover.kind === 'object' ? (sel && hover.id === sel.id ? 'move' : 'pointer') : 'ground';
    }

    updateStatus();
    draw();

    return {
      destroy() {
        cancelAnimationFrame(frame);
        flush();   // do not lose a change made just before closing
        events.forEach(([type, fn]) => holder.removeEventListener(type, fn, true));
        ['mousedown', 'mousemove', 'mouseup'].forEach((type) => holder.removeEventListener(type, holdMouse, true));
        holder.removeEventListener('pointerleave', onLeave);
        document.removeEventListener('keydown', onKey, true);
        [canvas, menu, toolbar, status].forEach((node) => node.remove());
        delete holder.dataset.cursor;
      },
      // For tests: where a ground point appears on screen, and what the camera sees.
      debug: { state, camera, pano, groundAt: (sx, sy) => surfaceAt(camera(), sx, sy), rayAt: (sx, sy) => rayAt(camera(), sx, sy),
        screenOf: (point) => screenOfPoint(camera(), point) },
    };
  }

  return { attach, CATEGORIES, CAMERA_HEIGHT };
})();
