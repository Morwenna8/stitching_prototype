/* CityEdit panorama map — client. */
(async function () {
  const config = await (await fetch('/api/config')).json();
  const MAX = config.maxPhotos;
  const b = config.bounds;
  const bounds = L.latLngBounds([b.south, b.west], [b.north, b.east]);
  // Pins may only go inside the city limits: outlines of [lng, lat] points, which the
  // server checks again on upload. A line running east from the spot
  // crosses an outline an odd number of times exactly when the spot is inside it.
  const limits = await fetch('/nyc-limits.json').then((res) => res.json()).then((file) => file.polygons).catch(() => []);
  const insideOutline = (lng, lat, outline) => {
    let inside = false;
    for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
      const [xi, yi] = outline[i], [xj, yj] = outline[j];
      if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const inCity = (latlng) => (limits.length ? limits.some((outline) => insideOutline(latlng.lng, latlng.lat, outline)) : bounds.contains(latlng));

  // A second picture of the ground: New York State's aerial photographs. They hold no
  // more detail past zoom 20, so closer views enlarge those. A map always opens on the
  // street map. The photographs load slowly, so they are fetched from the start, out of
  // sight underneath the street map; the button then only has to lift the street map off.
  const AERIAL_CREDIT = 'Aerial photos: <a href="https://gis.ny.gov/orthoimagery" target="_blank" rel="noopener">New York State ITS Geospatial Services</a>';
  const aerialLayer = () => L.tileLayer.wms('https://orthos.its.ny.gov/arcgis/services/wms/Latest/MapServer/WMSServer', {
    layers: '0,1,2,3', format: 'image/jpeg', version: '1.1.1', maxNativeZoom: 20, maxZoom: 22, zIndex: 0,
  });
  function groundToggle(onMap, streets, position) {
    const aerial = aerialLayer().addTo(onMap);   // underneath: the street map hides it
    const Button = L.Control.extend({
      onAdd() {
        const b = L.DomUtil.create('button', 'ground-toggle');
        b.type = 'button';
        L.DomEvent.disableClickPropagation(b);
        const show = (photo) => {
          if (photo) onMap.removeLayer(streets);
          else onMap.addLayer(streets);
          // The photographs are credited only while they can be seen.
          if (onMap.attributionControl) onMap.attributionControl[photo ? 'addAttribution' : 'removeAttribution'](AERIAL_CREDIT);
          b.textContent = photo ? 'Show street map' : 'Show aerial photos';
          b.setAttribute('aria-pressed', String(photo));
        };
        b.addEventListener('click', () => show(onMap.hasLayer(streets)));
        show(false);
        // In a box of its own, which on the linking map keeps a margin round the button (style.css).
        const box = L.DomUtil.create('div');
        box.append(b);
        return box;
      },
    });
    new Button({ position }).addTo(onMap);
    return aerial;
  }

  const map = L.map('map', {
    maxBounds: bounds, maxBoundsViscosity: 1, minZoom: 10, zoomControl: false,
    doubleClickZoom: false,     // two quick clicks no longer zoom in
    // Scroll zoom is handled by smoothWheelZoom below, which glides to any zoom level,
    // so Leaflet's own stepped version is off and zoom levels are not snapped to a grid.
    scrollWheelZoom: false, zoomSnap: 0,
  })
    .setView([40.7306, -73.9866], 12);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  // The page opens on the whole city, with a little room around its limits.
  // A whole zoom level is used, at which the map's tiles meet without hairlines: the one
  // just closer than a view of all of it, so the middle of the city fills the map.
  if (limits.length) {
    const city = L.latLngBounds(limits.flat().map(([lng, lat]) => [lat, lng]));
    map.setView(city.getCenter(), Math.max(map.getMinZoom(), Math.floor(map.getBoundsZoom(city)) + 1), { animate: false });
  }

  // Continuous scroll zoom. Each wheel or trackpad movement shifts a target zoom level,
  // and the map eases toward it a little every frame, keeping the spot under the
  // pointer fixed. Leaflet's built-in wheel zoom instead waits, then animates to the
  // next step, which is what made it feel snappy. (Uses Leaflet's internal _move calls,
  // as its own pinch zoom does, to change the view without ending the gesture.)
  (function smoothWheelZoom() {
    const PX_PER_LEVEL = 150;   // scroll distance for one zoom level; higher = slower
    const EASE = 0.22;          // share of the remaining distance covered each frame
    let goal = null, frame = null, pointer = null, under = null;
    const step = () => {
      const zoom = map.getZoom();
      const done = Math.abs(goal - zoom) < 0.003;
      const next = done ? goal : zoom + (goal - zoom) * EASE;
      // Centre that keeps the same place under the pointer at the new zoom.
      const fromCentre = pointer.subtract(map.getSize().divideBy(2));
      map._move(map.unproject(map.project(under, next).subtract(fromCentre), next), next);
      if (done) { frame = null; goal = null; delete map._getNewPixelOrigin; map._moveEnd(true); } else frame = requestAnimationFrame(step);
    };
    map.getContainer().addEventListener('wheel', (e) => {
      if (e.target.closest('.leaflet-popup, .leaflet-control')) return;
      e.preventDefault();
      if (goal === null) { map._stop(); map._moveStart(true, false); goal = map.getZoom(); map._getNewPixelOrigin = exactOrigin; }
      goal = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), goal + L.DomEvent.getWheelDelta(e) / PX_PER_LEVEL));
      pointer = map.mouseEventToContainerPoint(e);
      under = map.containerPointToLatLng(pointer);
      if (!frame) frame = requestAnimationFrame(step);
    }, { passive: false });
  })();
  // Credit links open in a new tab, so following one does not lose the map.
  map.attributionControl.setPrefix(map.attributionControl.options.prefix.replace('<a ', '<a target="_blank" rel="noopener" '));
  // The city limits, outlined so it is clear where pins can go.
  if (limits.length) {
    L.polygon(limits.map((outline) => [outline.map(([lng, lat]) => [lat, lng])]),
      { interactive: false, color: '#0b6e69', weight: 2.5, opacity: 0.85, fill: false }).addTo(map);
  }
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxNativeZoom: 19, maxZoom: 22,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(map);
  const photos = groundToggle(map, tiles, 'topright');

  // Leaflet rounds positions to whole pixels in three places: where the map's origin
  // is, where each sheet of tiles goes, and where each pin goes. During a continuous
  // zoom the three round differently from frame to frame, so pins wobbled by a pixel
  // or two against the streets. These overrides keep the exact positions instead.
  tiles._setZoomTransform = photos._setZoomTransform = function (level, center, zoom) {
    const scale = this._map.getZoomScale(zoom, level.zoom);
    L.DomUtil.setTransform(level.el, level.origin.multiplyBy(scale).subtract(this._map._getNewPixelOrigin(center, zoom)), scale);
  };
  const exactOrigin = function (center, zoom) {
    return this.project(center, zoom)._subtract(this.getSize()._divideBy(2))._add(this._getMapPanePos());
  };
  // For every pin: place it at its exact spot, not the nearest whole pixel.
  const steady = (marker) => {
    marker.update = function () {
      if (this._icon && this._map) {
        this._setPos(this._map.project(this._latlng)._subtract(this._map.getPixelOrigin()));   // latLngToLayerPoint would round
        // Leaflet stacks pins by their height on screen plus zIndexOffset. A height with
        // a fraction is not a stacking order a browser accepts, so it is made whole;
        // otherwise the pin carrying a stack's count can end up under its neighbours.
        this._zIndex = Math.round(this._zIndex);
        this._resetZIndex();
      }
      return this;
    };
    return marker;
  };

  // ---------- popup placement ----------
  // A popup normally opens above its pin. Where there is no room for it there (the pin
  // is near the top of the map), it opens below the pin instead, and failing that to
  // the right or left. Above or below, it also slides sideways to stay on the page.
  // Leaflet places a popup by its `offset` option, so the side is chosen by rewriting
  // that offset each time Leaflet is about to position the popup.
  const openPopups = new Set();
  let topPopup = 1;
  function fitOnPage(popup) {
    const base = L.point(popup.options.offset);   // the offset it was created with
    const position = popup._updatePosition;
    popup._updatePosition = function () {
      const box = this._container, wrap = this._wrapper;
      if (this._map && box && wrap) {
        const EDGE = 8, TIP = 20, GAP = TIP + 3;   // the pointer is TIP long and stops just short of the pin's centre
        const clamp = (v, lo, hi) => (hi < lo ? v : Math.max(lo, Math.min(hi, v)));
        const anchor = this._getAnchor(), size = map.getSize();
        const pt = map.latLngToContainerPoint(this._latlng);
        const w = box.offsetWidth, h = wrap.offsetHeight;
        let side = 'above';
        if (pt.y + anchor.y + base.y - TIP - h < EDGE) {
          if (pt.y + GAP + h <= size.y - EDGE) side = 'below';
          else if (pt.x + GAP + w <= size.x - EDGE) side = 'right';
          else if (pt.x - GAP - w >= EDGE) side = 'left';
        }
        let x = base.x, y = base.y, slide = 0, boxTop = 0;
        if (side === 'above' || side === 'below') {
          const left = pt.x + anchor.x + x - w / 2;
          slide = clamp(left, EDGE, size.x - EDGE - w) - left;
          x += slide;
          if (side === 'below') y = GAP + h - anchor.y;
        } else {
          x = (side === 'right' ? GAP + w / 2 : -GAP - w / 2) - anchor.x;
          boxTop = clamp(pt.y - h / 2, EDGE, size.y - EDGE - h);
          y = boxTop + h - pt.y - anchor.y;
        }
        this.options.offset = L.point(Math.round(x), Math.round(y));
        box.dataset.side = side;
        // The little pointer always points at the pin: on the popup's bottom edge when it
        // is above, its top edge when below, and its near edge when beside. Leaflet draws
        // it pointing down, so on the other sides it is moved and turned. It stays on the
        // pin when the popup has slid along the page edge.
        const tip = this._tipContainer.style;
        const along = `${-20 - clamp(slide, -(w / 2 - 28), w / 2 - 28)}px`;
        const down = `${Math.round(clamp(pt.y - boxTop, 24, h - 24)) - TIP / 2}px`;
        Object.assign(tip, {
          above: { top: '', left: '', right: '', marginLeft: along, marginTop: '', transform: '' },
          below: { top: `${1 - TIP}px`, left: '', right: '', marginLeft: along, marginTop: '0', transform: 'rotate(180deg)' },
          right: { top: down, left: `${1 - TIP - 10}px`, right: '', marginLeft: '0', marginTop: '0', transform: 'rotate(90deg)' },
          left: { top: down, left: 'auto', right: `${1 - TIP - 10}px`, marginLeft: '0', marginTop: '0', transform: 'rotate(-90deg)' },
        }[side]);
      }
      position.call(this);
    };
    // The popup opened or clicked most recently sits above the others. This uses
    // stacking order, not a move within the page, so a click on a button or a text
    // box inside the popup still lands normally.
    const raise = () => { if (popup._container) popup._container.style.zIndex = String(++topPopup); };
    popup.on('add', () => {
      popup._container.classList.remove('leaving');
      openPopups.add(popup);
      raise();
      if (!popup._raises) {
        popup._container.addEventListener('pointerdown', raise, true);
        popup._raises = true;
      }
    });
    popup.on('remove', () => openPopups.delete(popup));
    return popup;
  }
  // Moving or resizing the map changes how much room there is around an open popup.
  map.on('moveend zoomend resize', () => openPopups.forEach((popup) => popup._updatePosition()));

  const pinIcon = (state, count) => L.divIcon({ className: '', html: `<div class="pin ${state}">${count > 1 ? `<span class="pin-count">${count}</span>` : ''}</div>`, iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -10] });
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };

  // A question in a box in the middle of the screen, in place of the browser's own
  // popup. Resolves true when the action is chosen; Cancel, Escape and a click outside
  // the box all mean no. Cancel has the focus at first, so Enter does not delete.
  function ask(question, action) {
    return new Promise((resolve) => {
      const cancel = el('button', { className: 'btn quiet plain', type: 'button', textContent: 'Cancel' });
      const go = el('button', { className: 'btn danger', type: 'button', textContent: action });
      const box = el('dialog', { className: 'ask' }, el('p', { textContent: question }), el('div', { className: 'row' }, cancel, go));
      const back = document.activeElement;
      const done = (answer) => { box.close(); box.remove(); if (back && back.isConnected) back.focus(); resolve(answer); };
      cancel.onclick = () => done(false);
      go.onclick = () => done(true);
      box.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });   // Escape
      box.addEventListener('click', (e) => { if (e.target === box) done(false); });   // the dimmed surround
      document.body.append(box);
      box.showModal();
      cancel.focus();
    });
  }

  // ---------- existing panoramas ----------

  const markers = new Map(); // id -> { marker, pano }
  // When each panorama still being stitched should be ready, refreshed on every poll.
  const readyAt = new Map(); // id -> timestamp

  // "About 1 min 20 s left", counting down by itself between polls.
  function countdown(id) {
    const node = el('span', { className: 'eta' });
    const tick = () => {
      if (!readyAt.has(id)) return (node.textContent = '');
      const left = (readyAt.get(id) - Date.now()) / 1000;
      const rounded = left > 90 ? Math.round(left / 10) * 10 : left > 20 ? Math.round(left / 5) * 5 : left;
      node.textContent = left > 3 ? ` About ${duration(rounded)} left.` : ' Almost done.';
    };
    tick();
    const timer = setInterval(() => (node.isConnected ? tick() : clearInterval(timer)), 1000);
    return node;
  }
  let pollTimer = null;

  function describe(p) {
    if (p.method === 'single') return 'Single photo';
    const n = (p.assumedJoins || []).length;
    // Panoramas stitched before photos were chosen automatically used every photo.
    const base = p.photosUsed ? `${p.photosUsed} of ${p.photoCount} photos used` : `Stitched from ${p.photoCount} photos`;
    return n ? `${base}. ${n} ${n === 1 ? 'join' : 'joins'} had no overlap and ${n === 1 ? 'was' : 'were'} placed by estimate.` : base;
  }
  // Joins whose two photos disagree about what they share (pipeline/build.py, seam_check), or nothing to say.
  // Each join comes with the share of what its two photos have in common that sits
  // visibly apart. The seams are steered round most of that, so only joins where nearly
  // everything is apart, which leaves a seam nowhere clean to go, are remarked on.
  const MOVED_SEVERE = 0.75;
  function movedLine(p) {
    const n = (p.movedJoins || []).filter((join) => !(join[2] < MOVED_SEVERE)).length;
    return n ? `The camera moved between photos at ${n} ${n === 1 ? 'join' : 'joins'}, so nearby things may show double there.` : '';
  }
  const MOVED_TIP = 'For a cleaner panorama, turn the phone on the spot, close to your body, instead of sweeping it round at arm\'s length.';

  // How far the panorama is tied to the map (server.js, linkOf), in a line and a
  // longer explanation. Panoramas stitched before this was recorded say nothing.
  const UNLINKED_WHY = {
    'single-photo': 'A single photo cannot be placed on the map yet.',
    'no-position': 'The photos do not say where they were taken.',
    'no-heading': 'The photos do not say which way the camera pointed, so north is not known. Photos sent through some apps lose this; the originals from the phone keep it.',
    'headings-disagree': 'The photos disagree about which way the camera pointed, so north is not known.',
    'no-pose': 'Its place on the map could not be worked out.',
    'pin-moved': 'Its pin was moved, and the landmarks marked before do not fit from the new spot. Link it to the map again.',
  };
  // Why a roughly linked panorama's place could not be checked against the survey (pipeline/fit.py).
  const unsure = 'The surveyed streets could not be lined up with the picture surely enough, so proposals are not drawn on it.';
  const NOT_FITTED_WHY = {
    'not-fitted': 'Not yet checked against a survey, so things from the map cannot be drawn in place.',
    'fit-halves-disagree': unsure, 'fit-nothing-stands-out': unsure, 'fit-best-at-the-edge-of-the-search': unsure,
    'fit-too-little-surveyed': 'Too few surveyed street edges are near it to check its place, so proposals are not drawn on it.',
    'fit-too-little-in-view': 'Too few surveyed street edges are in view to check its place, so proposals are not drawn on it.',
    'fit-no-survey-here': 'There is no survey for this place, so proposals cannot be drawn on it.',
  };
  // Why there is no picture with proposals on a panorama whose place is known.
  // That the streets could not be lined up, or that too few are near or in view, is said only to someone who asked for the
  // proposals to be drawn ("Draw proposals"), once that drawing has been tried.
  const notFittedLine = (p) => {
    const line = NOT_FITTED_WHY[p.link.why] || NOT_FITTED_WHY['not-fitted'];
    const waits = line !== NOT_FITTED_WHY['fit-no-survey-here'];
    return waits && (!p.drawAsked || p.drawing) ? '' : line;
  };
  const NOT_DRAWN_WHY = {
    'nothing-in-view': 'Nothing voted in or voted away is near enough to see from here.',
    'all-hidden': 'Everything voted in or voted away near here is hidden behind the ground or a building.',
    'no-blender': 'Blender is not installed on the server, so proposals were not drawn.',
    failed: 'Drawing the proposals failed.',
  };
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  function afterLine(p) {
    const a = p.after;
    if (!a || a.why === 'votes-unavailable') return null;   // unread votes are passed over in silence
    return a.drawn ? `Proposals drawn from the votes on ${day(a.drawnAt)}.` : NOT_DRAWN_WHY[a.why] || NOT_DRAWN_WHY.failed;
  }
  function linkLines(p) {
    const link = p.link;
    if (!link) return null;
    if (link.status === 'unlinked') {
      const lines = [UNLINKED_WHY[link.why] || UNLINKED_WHY['no-pose'], 'You can still look around and place objects in it.'];
      if (p.canLink) lines.push('To link it yourself, open it and choose "Link to the map".');
      return { title: 'Not linked to the map', lines };
    }
    const lines = [];
    const within = link.positionErrorM ? ` to within about ${Math.max(1, Math.round(link.positionErrorM))} m` : '';
    // Where the photos were taken, and how far that is from the pin, read as one thought.
    const away = link.pinAwayM ? ` This indicates that the photos were taken ${distance(link.pinAwayM)} from this pin.` : '';
    lines.push(link.positionFrom === 'gps' ? `The photos recorded where they were taken${within ? `,${within}` : ''}.${away}`
      : 'The photos do not say where they were taken, so the position is taken from the pin.');
    if (link.headingSpreadDeg != null) lines.push(`The photos also recorded which way the camera was facing, which gives north to within about ${Math.max(1, Math.round(link.headingSpreadDeg))}°.`);
    if (link.sunAgrees === true) lines.push('The sun is where it should be for that time and place.');
    if (link.headingFrom === 'skyline') lines.push('North from its skyline, matched to the surveyed buildings.');
    if (link.headingFrom === 'tap') lines.push(link.landmarks > 1 ? `North from ${link.landmarks} landmarks someone marked in it and on the map.` : 'North from a landmark someone marked in it and on the map.');
    if (link.positionFrom === 'tap') { lines.shift(); lines.unshift('Position from the pin, shifted to where the marked landmarks agree.'); }
    if (link.status === 'linked' && link.by === 'tap') {
      lines.push('Linked on that match. It could not be checked against the surveyed streets, so things drawn from the map may sit a little off.');
      if (afterLine(p)) lines.push(afterLine(p));
    } else if (link.status === 'linked') {
      lines.length = 0;
      if (link.headingFrom === 'tap') lines.push(link.landmarks > 1 ? `North first from ${link.landmarks} landmarks someone marked.` : 'North first from a landmark someone marked.');
      lines.push('Its place and north were checked against the surveyed streets: their edges line up with the picture.');
      if (afterLine(p)) lines.push(afterLine(p));
    } else if (link.why !== 'fit-no-survey-here') {
      // Having no survey at a place is not something to act on, so the popup leaves it out.
      if (notFittedLine(p)) lines.push(notFittedLine(p));
    }
    return { title: link.status === 'linked' ? 'Linked to the map' : 'Roughly linked to the map', lines };
  }
  // 840 -> "840 m", 2400 -> "1.5 miles", 12400 -> "8 miles".
  const distance = (m) => {
    if (m < 20) return `${Math.max(1, Math.round(m))} m`;
    if (m < 1000) return `${Math.round(m / 10) * 10} m`;
    const miles = m / 1609.344;
    const shown = miles < 10 ? Math.round(miles * 10) / 10 : Math.round(miles);
    return `${shown.toLocaleString('en-US')} ${shown === 1 ? 'mile' : 'miles'}`;
  };

  // The uploaded photos in order, with a marked gap wherever neighbours share nothing.
  // closed: the last photo also fails to meet the first (a full circle with gaps).
  function gapStrip(p, closed) {
    const strip = el('div', { className: 'gap-strip' });
    const gap = () => el('span', { className: 'gap', title: 'No overlap here: photos are needed between these two' }, 'gap');
    p.gaps.forEach((group, i) => {
      if (i) strip.append(gap());
      strip.append(el('span', { className: 'run' }, ...group.map((photo) => el('img', { src: photo.url, alt: photo.name, title: photo.out ? `${photo.name} (not in the panorama)` : photo.name, className: photo.out ? 'out' : '', loading: 'lazy' }))));
    });
    if (closed) strip.append(gap());
    return strip;
  }

  // Why photos were left out of the panorama, one line per reason.
  const SKIP_REASONS = {
    repeat: 'same view as another photo',
    spare: 'view already covered by the photos either side',
    apart: 'no overlap with the other photos',
    size: 'different size or orientation',
  };
  function skippedLines(p) {
    const byReason = new Map();
    for (const { name, reason } of p.skipped || []) byReason.set(reason, [...(byReason.get(reason) || []), name]);
    return [...byReason].map(([reason, names]) => `${names.join(', ')}: ${SKIP_REASONS[reason] || 'not needed'}`);
  }

  // 8.4 -> "8 s", 75 -> "1 min 15 s".
  function duration(seconds) {
    const s = Math.max(1, Math.round(seconds));
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }

  // Give a panorama a new name, from its popup or from the bar above it when open:
  // true when the name was kept. The change can be undone like any other.
  async function rename(p, name) {
    const body = new FormData();
    body.append('title', name);
    const res = await fetch(`/api/panoramas/${p.id}`, { method: 'PATCH', body }).catch(() => null);
    if (!res || !res.ok) {
      const why = (res && (await res.json().catch(() => ({}))).error) || 'The name could not be saved.';
      if (viewer.hidden) hint(why, true); else alert(why);   // the hint line is behind an open panorama
      return false;
    }
    did(renameStep(p, p.title || '', name));
    p.title = name;
    refresh();
    return true;
  }

  function card(p, popup) {
    const title = p.title || 'Untitled panorama';
    const openEdit = () => {
      popup.setContent(editForm(p, popup));
      popup.getElement().querySelector('input[type="text"]').focus();
    };
    // The name can be edited where it stands (title-edit.js).
    const box = el('div', { className: 'card' }, el('h3', { className: 'titled' }, ...TitleEdit.make({ name: () => p.title || '', save: (name) => rename(p, name) })));
    guardClicks(box);
    const edit = el('button', { className: 'btn quiet plain', type: 'button', textContent: 'Edit' });
    edit.onclick = openEdit;
    const remove = el('button', { className: 'btn quiet', type: 'button', textContent: 'Delete' });
    remove.onclick = async () => {
      const midway = p.status === 'queued' || p.status === 'stitching';
      if (!await ask(`Delete "${title}" and its photos?${midway ? ' Its stitching will be stopped.' : ''}`, 'Delete')) return;
      if (await deletePano(p)) refresh();
    };

    if (p.status === 'done') {
      const preview = el('button', { className: 'preview', type: 'button', title: 'Open panorama' },
        el('img', { src: p.thumbUrl, alt: `Preview of ${title}` }));
      const open = el('button', { className: 'btn', type: 'button', textContent: 'Open panorama' });
      // The panorama loads out of sight first, so the buttons say so while they wait.
      preview.onclick = open.onclick = async () => {
        if (open.disabled) return;
        open.disabled = true;
        open.textContent = 'Opening…';
        preview.classList.add('opening');
        await openViewer(p, preview.querySelector('img'));
        open.disabled = false;
        open.textContent = 'Open panorama';
        preview.classList.remove('opening');
      };
      const placed = (p.objects || []).length;
      const note = el('p', { className: 'meta', textContent: describe(p) });
      if (movedLine(p)) {
        note.append(el('details', { className: 'skipped moved-note' }, el('summary', { textContent: movedLine(p) }), el('div', { textContent: MOVED_TIP })));
      }
      const skipped = skippedLines(p);
      if (skipped.length) {
        const shown = (p.skipped || []).filter((one) => one.url).map((one) => el('img', { src: one.url, alt: `${one.name}, left out`, title: one.name, loading: 'lazy' }));
        note.append(el('details', { className: 'skipped' }, el('summary', { textContent: 'Photos left out' }),
          ...skipped.map((line) => el('div', { textContent: line })),
          ...(shown.length ? [el('div', { className: 'left-out' }, ...shown)] : [])));
      }
      if (placed) {
        if (!skipped.length) note.append(el('br'));
        note.append(`${placed} ${placed === 1 ? 'object' : 'objects'} placed`);
      }
      box.append(preview);
      // Panoramas stitched before timing was recorded have no duration to show.
      if (p.stitchSeconds > 0) box.append(el('p', { className: 'took', textContent: `Stitched in ${duration(p.stitchSeconds)}` }));
      box.append(note);
      if (p.gaps) {
        // Black areas in the panorama are gaps whose width was guessed.
        const viewHere = el('button', { className: 'btn quiet plain view-here', type: 'button', textContent: 'View and edit here', title: 'Open the panorama on its Photos view, to see these full size and add the missing photos' });
        viewHere.onclick = async () => {
          if (viewHere.disabled) return;
          viewHere.disabled = true;
          await openViewer(p, preview.querySelector('img'), 'photos');
          viewHere.disabled = false;
        };
        if (p.gaps.length === 1 && p.notCircle) {
          // Nothing is missing between the photos; the view just stops short of a circle.
          viewHere.textContent = 'View photos and add more';
          viewHere.title = 'Open the panorama on its Photos view, to see its photos in order and add more for a full circle';
          box.append(el('p', { className: 'meta' }, viewHere));
        } else {
          box.append(el('details', { className: 'meta gaps-note' },
            el('summary', { textContent: 'Show where photos are missing' }), gapStrip(p, !p.partOnly && !p.notCircle), viewHere));
        }
      }
      const link = linkLines(p);
      if (link) {
        // While a marked landmark is being worked out, the popup says so; once linked it says so in green.
        const beingLinked = !!p.drawing && p.link.headingFrom === 'tap' && p.link.status !== 'linked';
        box.append(el('details', { className: `meta link-note ${beingLinked ? 'linking' : p.link.status}` }, el('summary', { textContent: beingLinked ? 'Linking to the map…' : link.title }),
          ...link.lines.map((line) => el('div', { textContent: line }))));
        if (p.link.photosAt && !p.drawing) box.append(toPhotosButton(p));
        if (locked(p) && !p.drawing) box.append(movePinButton(p, popup));
      }
      box.append(el('div', { className: 'row' }, el('div', { className: 'actions' }, remove), open));
    } else if (p.status === 'failed' && p.gaps) {
      // Some photos joined up but not all: show them in order with the gaps between.
      const joined = Math.max(...p.gaps.map((group) => group.length));
      const startOver = el('button', { className: 'btn quiet', type: 'button', textContent: 'Start over' });
      startOver.onclick = async () => {
        if (!confirm(`Discard these ${p.photoCount} photos and start again at this spot?`)) return;
        if (!await deletePano(p)) return;
        await refresh();
        offerPin(L.latLng(p.lat, p.lng), p.title);   // keep the name that was given
      };
      const viewPhotos = el('button', { className: 'linkish view-photos', type: 'button', textContent: 'View the photos and gaps full size' });
      viewPhotos.onclick = () => openViewer(p);
      const addMissing = el('button', { className: 'btn', type: 'button', textContent: 'Add missing photos' });
      addMissing.onclick = () => popup.setContent(editForm(p, popup));
      box.append(
        el('p', { className: 'error', textContent: 'Not all of these photos overlap.' }),
        el('p', { className: 'meta', textContent: 'A panorama needs every photo to share part of its view with the next. Your photos are shown in order below; each gap is where neighbouring photos share nothing, so that is where more photos are needed.' }),
        gapStrip(p, false), viewPhotos,
        // Three choices do not fit side by side: the main one gets a line of its own.
        el('div', { className: 'choices' }, addMissing, el('div', { className: 'actions' }, startOver, remove)));
      if (joined > 1) {
        const usePart = el('button', { className: 'linkish', type: 'button', textContent: `Or make a panorama from just the ${joined} photos that join up` });
        usePart.onclick = async () => {
          const res = await fetch(`/api/panoramas/${p.id}/restitch?partial=1`, { method: 'POST' });
          if (!res.ok) return alert((await res.json()).error);
          refresh();
        };
        box.append(usePart);
      }
    } else if (p.status === 'failed') {
      box.append(
        el('p', { className: 'error', textContent: 'These photos could not be stitched.' }),
        el('p', { className: 'meta', textContent: p.error || '' }),
        el('p', { className: 'meta', textContent: 'Try again with more overlap between neighbouring photos.' }),
        el('div', { className: 'row' }, el('div', { className: 'actions' }, remove, edit)));
    } else {
      box.append(el('p', {}, el('span', { className: 'spinner' }), p.stage || 'Working'),
        el('p', { className: 'meta' }, `${p.photoCount} ${p.photoCount === 1 ? 'photo' : 'photos'} uploaded.`, countdown(p.id),
          ' This pin updates when the panorama is ready.'),
        el('div', { className: 'row' }, el('div', { className: 'actions' }, remove)));
    }
    return box;
  }

  // Changes made on the map can be taken back and made again, several steps deep, with the
  // two arrows beside Drop pin or with Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z: moving a pin,
  // deleting a panorama, renaming one, pinning one that waited for a pin, and linking one
  // to the map by hand. Each step is { what, undo, redo }; undo and redo answer true when
  // done, false when it can no longer be done, and 'later' when it is worth trying again.
  const HISTORY_STEPS = 30;
  const past = [];     // steps that can be undone, the latest last
  const future = [];   // steps undone, which redo makes again
  const undoButton = document.getElementById('undo-move');
  const redoButton = document.getElementById('redo-move');
  let historyBusy = false;
  function showHistory() {
    const back = past[past.length - 1], again = future[future.length - 1];
    undoButton.disabled = historyBusy || !back;
    redoButton.disabled = historyBusy || !again;
    undoButton.title = `${back ? `Undo ${back.what}` : 'Nothing to undo'} (Ctrl+Z or ⌘Z)`;
    redoButton.title = `${again ? `Redo ${again.what}` : 'Nothing to redo'} (Ctrl+Shift+Z or ⇧⌘Z)`;
  }
  function did(step) {
    past.push(step);
    if (past.length > HISTORY_STEPS) past.shift();
    future.length = 0;   // a fresh change leaves nothing to redo
    showHistory();
  }
  // Drop the steps a later event has made meaningless (a link that was cancelled).
  function forget(test) {
    for (const list of [past, future]) for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) list.splice(i, 1);
    showHistory();
  }
  async function stepHistory(from, to, way) {
    if (historyBusy || !from.length) return;
    const step = from[from.length - 1];
    historyBusy = true; showHistory();
    let went = false;
    try { went = await step[way](); } catch { went = false; }
    historyBusy = false;
    if (went !== 'later') {
      from.splice(from.indexOf(step), 1);
      if (went) to.push(step);
    }
    showHistory();
  }
  const undoStep = () => stepHistory(past, future, 'undo');
  const redoStep = () => stepHistory(future, past, 'redo');
  showHistory();
  undoButton.onclick = undoStep;
  redoButton.onclick = redoStep;
  document.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    const redo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey);
    if (!(key === 'z' || key === 'y') || !(e.metaKey || e.ctrlKey) || e.altKey || !(redo ? future : past).length) return;
    // In a box being typed in, the keys undo the typing; with a panorama open, they are for what is placed in it.
    if (e.target.closest('input, textarea, select, [contenteditable]') || !document.getElementById('viewer').hidden) return;
    e.preventDefault();
    if (redo) redoStep(); else undoStep();
  });

  // Ask the server for a step of the history. Answers { ok, later, data }, having said what went wrong.
  async function request(url, body, method = 'POST') {
    const options = body instanceof FormData ? { method, body }
      : body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method };
    const res = await fetch(url, options).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res) hint('That could not be done. Is the server still running?', true);
    else if (!res.ok) hint(data.error || 'That could not be done.', true);
    return { ok: !!res && res.ok, later: !!data.later, data };
  }
  const named = (p) => `"${(p && p.title) || 'Untitled panorama'}"`;
  const now = (id) => latest.find((x) => x.id === id);
  const gone = () => { hint('That panorama is no longer there.', true); return false; };

  // A pin move, from one spot to another. Taking back the latest move of a panorama puts it
  // exactly as it was, its link included; an earlier one is a move like any other.
  function moveStep(p, from, to) {
    const go = async (at, said) => {
      const q = now(p.id);
      if (!q) return gone();
      const kept = said === 'Pin moved back.' && q.canUndoMove && q.moveUndoAt
        && Math.abs(q.moveUndoAt.lat - at.lat) < 1e-9 && Math.abs(q.moveUndoAt.lng - at.lng) < 1e-9;
      const answer = kept ? await request(`/api/panoramas/${p.id}/move/undo`)
        : await request(`/api/panoramas/${p.id}/move`, { lat: at.lat, lng: at.lng, unlink: locked(q) });
      if (!answer.ok) return false;
      hint(said);
      await refresh();
      return true;
    };
    return { what: `the pin move of ${named(p)}`, undo: () => go(from, 'Pin moved back.'), redo: () => go(to, 'Pin moved again.') };
  }
  const movedPin = (p, to) => did(moveStep(p, { lat: p.lat, lng: p.lng }, { lat: to.lat, lng: to.lng }));

  // Deleting a panorama. The server keeps the last few deleted, so they can be brought back.
  function deleteStep(p) {
    return {
      what: `deleting ${named(p)}`,
      undo: async () => {
        const answer = await request(`/api/panoramas/${p.id}/restore`);
        if (!answer.ok) return answer.later ? 'later' : false;
        hint(`${named(p)} is back.`);
        await refresh();
        markers.get(p.id)?.marker.openPopup();
        return true;
      },
      redo: async () => {
        const answer = await request(`/api/panoramas/${p.id}`, null, 'DELETE');
        if (!answer.ok) return false;
        hint(`${named(p)} deleted again.`);
        await refresh();
        return true;
      },
    };
  }
  // Delete a panorama so that the arrows can bring it back. True if it went.
  async function deletePano(p) {
    const answer = await request(`/api/panoramas/${p.id}`, null, 'DELETE');
    if (!answer.ok) return false;
    if (answer.data.canUndo) did(deleteStep(p));
    return true;
  }

  // A new name.
  function renameStep(p, before, after) {
    const go = async (name) => {
      if (!now(p.id)) return gone();
      const body = new FormData();
      body.append('title', name);
      const answer = await request(`/api/panoramas/${p.id}`, body, 'PATCH');
      if (!answer.ok) return false;
      hint(name ? `Named "${name}".` : 'Name removed.');
      await refresh();
      renderSide(latest, true);
      const entry = markers.get(p.id);
      if (entry && entry.marker.isPopupOpen()) entry.marker.getPopup().setContent(card(entry.p, entry.marker.getPopup()));
      return true;
    };
    return { what: `renaming "${before || 'Untitled panorama'}" to "${after || 'Untitled panorama'}"`, undo: () => go(before), redo: () => go(after) };
  }

  // A pin put down by hand for photos that did not say where they were taken.
  function pinStep(p, at) {
    return {
      what: `pinning ${named(p)}`,
      undo: async () => {
        const answer = await request(`/api/panoramas/${p.id}/unplace`);
        if (!answer.ok) return answer.later ? 'later' : false;
        hint(`${named(p)} waits for a pin again.`);
        await refresh();
        return true;
      },
      redo: async () => {
        const answer = await request(`/api/panoramas/${p.id}/place`, { lat: at.lat, lng: at.lng });
        if (!answer.ok) return false;
        hint('Pinned again. It is being stitched now.');
        await refresh();
        return true;
      },
    };
  }

  // A link to the map made by marking landmarks.
  function linkedStep(p, landmarks) {
    return {
      kind: 'link', id: p.id,
      what: `linking ${named(p)} to the map`,
      undo: async () => {
        const answer = await request(`/api/panoramas/${p.id}/link/undo`);
        if (!answer.ok) return false;
        hint(`${named(p)} is placed as it was before the link.`);
        await refresh();
        return true;
      },
      redo: async () => {
        const answer = await request(`/api/panoramas/${p.id}/link`, { landmarks });
        if (!answer.ok) return false;
        hint(`Linking ${named(p)} to the map again…`);
        await refresh();
        return true;
      },
    };
  }

  // A panorama's pin can be picked up and put down somewhere else at any time: while it
  // waits, while it is stitched, or after. The server works out what follows from the move.
  // Once a panorama is linked to the map its pin stays put, so a slip of the hand cannot
  // undo the link. "Move pin" in its popup unlocks it for one move.
  const locked = (p) => p.status === 'done' && !!p.link && p.link.status === 'linked';
  // The photos say they were taken somewhere other than the pin: offer to put the pin there.
  function toPhotosButton(p) {
    const at = p.link.photosAt;
    if (!at.inCity) return el('div', { className: 'meta', textContent: 'That is outside New York City, so the pin cannot be moved there.' });
    const b = el('button', { className: 'linkish to-photos', type: 'button', textContent: 'Move the pin to where the photos were taken' });
    b.onclick = async () => {
      b.disabled = true;
      const res = await fetch(`/api/panoramas/${p.id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lat: at.lat, lng: at.lng, unlink: locked(p) }) }).catch(() => null);
      const answer = res ? await res.json().catch(() => ({})) : {};
      if (!res || !res.ok) { b.disabled = false; return alert(answer.error || 'The pin could not be moved.'); }
      movedPin(p, at);   // Undo and Ctrl/Cmd+Z take it back
      await refresh();
      map.panTo([at.lat, at.lng]);
      markers.get(p.id)?.marker.openPopup();
    };
    return b;
  }
  function movePinButton(p, popup) {
    const b = el('button', { className: 'linkish move-pin', type: 'button', textContent: 'Move pin (pin will need to be relinked to map)' });
    b.onclick = () => {
      const entry = markers.get(p.id);
      if (!entry) return;
      entry.marker.dragging.enable();
      map.closePopup(popup);
      hint('Drag the pin to its new spot. Its link to the map will be worked out again from there.');
    };
    return b;
  }
  function movable(marker, p) {
    const home = L.latLng(p.lat, p.lng);
    let wasOpen = false;
    // Noted at the press: by the time the drag is reported, Leaflet has closed the card.
    marker.on('mousedown', () => { wasOpen = marker.isPopupOpen(); });
    marker.on('dragstart', () => {
      const entry = markers.get(p.id);
      if (entry) entry.carried = true;
      marker.closePopup();
    });
    marker.on('dragend', async () => {
      const to = marker.getLatLng();
      const entry = markers.get(p.id);
      const back = (why) => { marker.setLatLng(home); if (why) hint(why, true); };
      try {
        if (!inCity(to)) return back('Pins can only go inside New York City.');
        const res = await fetch(`/api/panoramas/${p.id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lat: to.lat, lng: to.lng, unlink: locked(p) }) });
        const answer = await res.json().catch(() => ({}));
        if (!res.ok) return back(answer.error || 'The pin could not be moved.');
        movedPin(p, to);   // the move that Undo and Ctrl/Cmd+Z take back
        hint(answer.drawing ? 'Pin moved. Working out its place on the map again…' : 'Pin moved.');
      } catch {
        back('The pin could not be moved.');
      } finally {
        if (locked(p)) marker.dragging.disable();      // unlocked for one move only
        if (entry) entry.carried = false;
        await refresh();
        const now = markers.get(p.id);
        if (wasOpen && now) now.marker.openPopup();
      }
    });
  }

  // Panoramas that finished stitching and have not been clicked on since: each wears a
  // small "Done!" bubble. Kept in the browser, so a reload does not lose them.
  const inProgress = new Set();
  const justDone = new Set(JSON.parse(localStorage.getItem('justDone') || '[]'));
  const keepDone = () => localStorage.setItem('justDone', JSON.stringify([...justDone]));
  // The same for panoramas whose link to the map has just been worked out: "Linked!".
  const linkingNow = new Set();
  const justLinked = new Set(JSON.parse(localStorage.getItem('justLinked') || '[]'));
  const keepLinked = () => localStorage.setItem('justLinked', JSON.stringify([...justLinked]));
  // What a panorama's bubble says, if it has one. A link is the later news of the two.
  const newsOf = (p) => (p.status !== 'done' ? '' : justLinked.has(p.id) ? 'Linked!' : justDone.has(p.id) ? 'Done!' : '');
  function seenNews(id) {
    const had = [justDone.delete(id), justLinked.delete(id)].some(Boolean);
    if (had) { keepDone(); keepLinked(); }
    return had;
  }
  function doneBubble(marker, p) {
    // Above the pin, or below it when the pin is too near the top of the map for that.
    const low = map.latLngToContainerPoint(marker.getLatLng()).y < 48;
    marker.bindTooltip(newsOf(p), { permanent: true, direction: low ? 'bottom' : 'top', offset: [0, low ? 12 : -12], className: 'done-tip', interactive: true });
    const clear = () => { if (!seenNews(p.id)) return; marker.unbindTooltip(); renderSide(latest, true); };   // its row in the list loses its bubble too
    marker.on('popupopen', clear);
    marker.getTooltip().on('click', () => { clear(); marker.openPopup(); });
  }

  // Pins that stand on top of each other (panoramas made at the same spot). The one on
  // top wears the number of pins there, and a click on any of them lists them all, so
  // each can be opened. Worked out again whenever the pins or the zoom change.
  const SAME_SPOT_PX = 14;
  let chooser = null;
  map.on('zoomend', () => restack());
  function stackOf(id) {
    const entry = markers.get(id);
    return entry && entry.stack && entry.stack.length > 1 ? entry.stack : [id];
  }
  function restack() {
    // A pin in someone's hand is left as it is: redrawing it would drop it.
    if ([...markers.values()].some((entry) => entry.carried)) return;
    const ids = [...markers.keys()];
    const at = new Map(ids.map((id) => [id, map.latLngToLayerPoint(markers.get(id).marker.getLatLng())]));
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      // Everything within reach of anything already in the stack belongs to it.
      const stack = [id];
      seen.add(id);
      for (let i = 0; i < stack.length; i++) {
        for (const other of ids) {
          if (!seen.has(other) && at.get(stack[i]).distanceTo(at.get(other)) <= SAME_SPOT_PX) { stack.push(other); seen.add(other); }
        }
      }
      // The pin on top is the one whose card is open, so that it is the one a drag picks
      // up; with no card open it is the last. It wears the count.
      const open = stack.find((member) => markers.get(member).marker.isPopupOpen());
      const top = open || stack[stack.length - 1];
      stack.forEach((member) => {
        const entry = markers.get(member);
        const count = member === top ? stack.length : 1;
        entry.stack = stack;
        entry.marker.setZIndexOffset(count > 1 ? 100000 : 0);   // the count is never under another pin
        if (entry.count !== count) { entry.count = count; entry.marker.setIcon(pinIcon(entry.p.status, count)); }
        const name = entry.p.title || 'Panorama';
        if (entry.marker._icon) entry.marker._icon.title = stack.length > 1 ? `${stack.length} panoramas here. Click to choose one.` : locked(entry.p) ? name : `${name} (drag to move this pin)`;
      });
    }
  }
  // The list of panoramas at one spot.
  function chooseFromStack(stack, latlng) {
    const rows = stack.map((id) => {
      const { p, marker } = markers.get(id);
      const working = p.status === 'queued' || p.status === 'stitching';
      const state = p.status === 'done' ? newsOf(p) : p.status === 'failed' ? 'Not stitched' : '';
      const b = el('button', { className: 'stack-row', type: 'button' },
        p.status === 'done' && p.thumbUrl ? el('img', { src: p.thumbUrl, alt: '' }) : el('span', { className: `pin ${p.status}` }),
        el('span', { className: 'stack-name', textContent: p.title || 'Untitled panorama' }),
        ...(state ? [el('small', { textContent: state })] : []),
        // One being stitched turns the bicycle wheel, as in the list at the side.
        ...(working ? [el('span', { className: 'spinner', title: 'Being stitched' })] : []));
      b.onclick = () => { map.closePopup(chooser); marker.openPopup(); };
      return b;
    });
    // The list keeps to a few rows' height and scrolls; turning the wheel over it moves
    // the list, not the map.
    const list = el('div', { className: 'stack-list' }, ...rows);
    L.DomEvent.disableScrollPropagation(list);
    const box = el('div', { className: 'card stack' }, el('h3', { textContent: `${stack.length} panoramas here` }), list);
    guardClicks(box);
    chooser = L.popup({ minWidth: 240, offset: [0, -10], autoPan: false }).setLatLng(latlng).setContent(box);
    fitOnPage(chooser);   // below the pin when there is no room above
    chooser.openOn(map);
  }

  function render(list) {
    const seen = new Set();
    readyAt.clear();
    for (const p of list) {
      if (p.readyAt) readyAt.set(p.id, p.readyAt);
      if (p.status === 'queued' || p.status === 'stitching') { inProgress.add(p.id); justDone.delete(p.id); }
      else if (inProgress.delete(p.id) && p.status === 'done') { justDone.add(p.id); keepDone(); }
      // A link being worked out, and one that has just come through. One cancelled or undone
      // leaves nothing to undo (canUndoLink).
      if (p.canCancelLink) { linkingNow.add(p.id); if (justLinked.delete(p.id)) keepLinked(); }
      else if (!p.drawing && linkingNow.delete(p.id) && p.status === 'done' && p.canUndoLink && p.link && p.link.status === 'linked') { justLinked.add(p.id); keepLinked(); }
      if (p.status !== 'done' && justLinked.delete(p.id)) keepLinked();
      if (p.status === 'pending') continue;   // no pin yet: it waits in the list at the side
      seen.add(p.id);
      const entry = markers.get(p.id);
      if (entry) entry.p = p;
      const signature = `${p.status}|${p.stage}|${p.title}|${p.rev}|${p.drawing || ''}|${p.link ? p.link.status : ''}|${p.lat},${p.lng}`;
      if (entry && (entry.signature === signature || entry.carried)) continue;   // a pin in someone's hand is left alone
      const wasOpen = entry && entry.marker.isPopupOpen();
      if (entry) entry.marker.remove();
      const marker = steady(L.marker([p.lat, p.lng], { icon: pinIcon(p.status), title: locked(p) ? p.title || 'Panorama' : `${p.title || 'Panorama'} (drag to move this pin)`, keyboard: true, draggable: !locked(p), autoPan: true })).addTo(map);
      movable(marker, p);
      marker.bindPopup('', { closeButton: true, minWidth: 300, autoPan: false });
      fitOnPage(marker.getPopup());
      // Rebuild on every open so a half-finished edit never lingers.
      marker.on('popupopen', (e) => e.popup.setContent(card(p, e.popup)));
      // A click opens the pin's own popup, or the list when other pins stand on the same spot.
      marker.off('click', marker._openPopup);
      marker.on('click', () => {
        const stack = stackOf(p.id);
        if (stack.length > 1) return chooseFromStack(stack, marker.getLatLng());
        if (marker.isPopupOpen()) marker.closePopup(); else marker.openPopup();
      });
      markers.set(p.id, { marker, signature, p });
      if (newsOf(p)) doneBubble(marker, p);
      if (wasOpen) marker.openPopup();   // already being looked at: opening it clears the bubble
    }
    for (const [id, entry] of markers) {
      if (!seen.has(id)) {
        entry.marker.remove();
        markers.delete(id);
        seenNews(id);
      }
    }
    restack();
    const ready = list.filter((p) => p.status === 'done').length;
    const working = list.filter((p) => p.status === 'queued' || p.status === 'stitching').length;
    renderSide(list);
    clearTimeout(pollTimer);
    // A panorama being linked or drawn on is watched too, so its popup changes when it is done.
    if (working || list.some((p) => p.drawing)) pollTimer = setTimeout(refresh, working ? 2000 : 4000);
  }

  async function refresh() {
    try {
      render(await (await fetch('/api/panoramas')).json());
    } catch {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(refresh, 5000);
    }
  }

  // ---------- new panorama ----------

  let draft = null;

  // Minimum photos for a full circle with a little under half of each frame
  // overlapping its neighbour, from the phone lens's field of view in each mode.
  const CAMERA_MODES = [
    ['1.0x portrait', 12],
    ['1.0x landscape', 10],
    ['0.5x portrait', 8],
    ['0.5x landscape', 6],
  ];

  // The word "here" as a link that reveals the table on hover or keyboard focus.
  function cameraGuide() {
    const table = el('table', {},
      el('thead', {}, el('tr', {}, el('th', { scope: 'col', textContent: 'Camera mode' }), el('th', { scope: 'col', textContent: 'Min. photos' }))),
      el('tbody', {}, ...CAMERA_MODES.map(([mode, count]) => el('tr', {}, el('td', { textContent: mode }), el('td', { textContent: count })))));
    const tip = el('span', { className: 'tip', id: 'camera-guide' },
      el('strong', { textContent: 'Photos needed for a full circle' }), table);
    tip.setAttribute('role', 'tooltip');
    const link = el('button', { type: 'button', className: 'link', textContent: 'here' });
    link.setAttribute('aria-describedby', 'camera-guide');
    const wrap = el('span', { className: 'info' }, link, tip);
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); link.blur(); }
    });
    return wrap;
  }

  // Photo chooser shared by the new-panorama and edit forms. `room` is how many
  // photos may still be added; `onChange` runs whenever the selection changes.
  function photoPicker({ room, hint, onChange }) {
    let files = [];
    const previews = new Map();   // file -> a preview made by the server, for formats the browser cannot show
    const input = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/heic,image/heif,image/tiff,.heic,.heif', multiple: true });
    const drop = el('label', { className: 'drop' }, input,
      el('strong', { textContent: 'Choose photos or drop them here' }), el('small', { textContent: hint }));
    const thumbs = el('ul', { className: 'thumbs' });
    const sync = () => {
      thumbs.replaceChildren(...files.map((file, i) => {
        const img = el('img', { alt: file.name });
        img.src = previews.get(file) || URL.createObjectURL(file);
        img.onload = () => { if (!previews.has(file)) URL.revokeObjectURL(img.src); };
        // A format this browser cannot show (HEIC outside Safari, TIFF): the server makes
        // a small JPEG of it. Until that arrives, and if it fails, the name stands in.
        img.onerror = async () => {
          img.onerror = null;
          const li = img.parentNode;
          li.classList.add('no-preview');
          li.dataset.name = file.name;
          const body = new FormData();
          body.append('photo', file);
          const res = await fetch('/api/preview', { method: 'POST', body }).catch(() => null);
          if (!res || !res.ok) return;
          previews.set(file, URL.createObjectURL(await res.blob()));
          if (!img.isConnected) return;
          img.onload = () => li.classList.remove('no-preview');
          img.src = previews.get(file);
        };
        const x = el('button', { type: 'button', textContent: '×', title: `Remove ${file.name}` });
        x.setAttribute('aria-label', `Remove ${file.name}`);
        x.onclick = () => { files.splice(i, 1); sync(); };
        return el('li', {}, img, x);
      }));
      onChange(files);
    };
    const add = (list) => {
      const images = [...list].filter((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
      const known = new Set(files.map((f) => f.name + f.size));
      files = files.concat(images.filter((f) => !known.has(f.name + f.size)));
      files.sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
      sync();
    };
    input.onchange = () => { add(input.files); input.value = ''; };
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); add(e.dataTransfer.files); };
    return { drop, thumbs, room, get files() { return files; } };
  }

  // Send a form with upload progress. Resolves with the parsed response, or
  // rejects with a message fit to show the user.
  // Photos sent to a panorama that already had them are left out by the server; say so.
  function saidAlready(answer) {
    const n = answer && answer.already;
    if (n) notice(`${n === 1 ? '1 of the photos was' : `${n} of the photos were`} already in this panorama, so ${n === 1 ? 'it was' : 'they were'} not added again.`, { warn: true });
  }

  function send(method, url, body, bar, onSent = null) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url);
      if (onSent) xhr.upload.onload = onSent;   // everything has left; the server is now working on it
      xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) bar.style.width = `${(ev.loaded / ev.total) * 100}%`; };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(data.error || 'Upload failed.');
      };
      xhr.onerror = () => reject('Upload failed. Is the server still running?');
      xhr.send(body);
    });
  }

  // Removing a thumbnail detaches the clicked button mid-event, which hides it from
  // Leaflet's own popup click guard; stop clicks at the form so they never reach the map.
  const guardClicks = (form) => form.addEventListener('click', (e) => e.stopPropagation());

  // name: a name to start the form with, when starting over on a spot that had one.
  // own: this form's pin and popup ({ marker, popup }); the form adds hasInput to it.
  function uploadForm(latlng, name, own) {
    const title = el('input', { type: 'text', maxLength: 80, value: name || '', placeholder: 'e.g. Washington Square, north side' });
    const tally = el('span', { className: 'tally' });
    const submit = el('button', { className: 'btn', type: 'submit', textContent: 'Upload', disabled: true });
    const remove = el('button', { className: 'btn quiet plain', type: 'button', textContent: 'Delete' });
    const bar = el('i');
    const progress = el('div', { className: 'progress', hidden: true }, bar);
    const message = el('p', { className: 'meta error', hidden: true });
    const picker = photoPicker({
      room: MAX,
      hint: `1 to ${MAX} photos, in the order you took them`,
      onChange: (files) => {
        const over = files.length > MAX;
        tally.textContent = files.length ? `${files.length} of ${MAX}${over ? ' — too many' : ''}` : '';
        tally.classList.toggle('bad', over);
        submit.disabled = files.length < 1 || over;
        own.popup.update();
      },
    });
    const form = el('form', { className: 'card' },
      el('h3', { textContent: 'Add new panorama here' }),
      el('p', { className: 'meta', textContent: 'Drag the grey pin to adjust location.' }),
      el('p', { className: 'guidance' },
        'For best results, stand in one spot and turn to the right, keeping the camera level. Overlap each photo with the last by about a third. More info ',
        cameraGuide(), '.'),
      el('label', { className: 'field' }, el('span', { textContent: 'Name (optional)' }), title),
      picker.drop, picker.thumbs, el('div', { className: 'row' }, remove, tally, submit), progress, message);
    guardClicks(form);

    // Something typed or chosen here is worth keeping when the popup is closed.
    own.hasInput = () => title.value.trim() !== (name || '').trim() || picker.files.length > 0;
    remove.onclick = async () => {
      if (own.hasInput()) {
        const n = picker.files.length;
        const what = title.value.trim() ? `"${title.value.trim()}"` : 'this new panorama';
        if (!await ask(`Delete ${what}${n ? ` and its ${n === 1 ? 'photo' : `${n} photos`}` : ''}?`, 'Delete')) return;
      }
      discardDraft(own);
    };

    form.onsubmit = async (e) => {
      e.preventDefault();
      const body = new FormData();
      body.append('lat', latlng.lat);
      body.append('lng', latlng.lng);
      body.append('title', title.value);
      picker.files.forEach((f) => body.append('photos', f, f.name));
      message.hidden = true;
      progress.hidden = false;
      submit.disabled = true;
      submit.textContent = 'Uploading…';
      try {
        const created = await send('POST', '/api/panoramas', body, bar);
        discardDraft(own);
        await refresh();
        markers.get(created.id)?.marker.openPopup();
      } catch (text) {
        message.textContent = text;
        message.hidden = false;
        progress.hidden = true;
        submit.disabled = false;
        submit.textContent = 'Upload';
      }
    };
    return form;
  }

  // ---------- edit panorama ----------

  // Shown in place of a pin's card: rename the panorama and/or add more photos.
  function editForm(p, popup) {
    const have = p.photoCount - (p.copies || 0);   // a photo held more than once counts once
    const room = MAX - have;
    const title = el('input', { type: 'text', maxLength: 80, value: p.title || '', placeholder: 'e.g. Washington Square, north side' });
    const tally = el('span', { className: 'tally' });
    const cancel = el('button', { className: 'btn quiet plain', type: 'button', textContent: 'Cancel' });
    const submit = el('button', { className: 'btn', type: 'submit', textContent: 'Save' });
    const bar = el('i');
    const progress = el('div', { className: 'progress', hidden: true }, bar);
    const message = el('p', { className: 'meta error', hidden: true });
    const picker = photoPicker({
      room,
      hint: `Up to ${room} more, taken from the same spot`,
      onChange: (files) => {
        const over = files.length > room;
        tally.textContent = files.length ? `${have + files.length} of ${MAX}${over ? ' — too many' : ''}` : '';
        tally.classList.toggle('bad', over);
        submit.disabled = over;
        submit.textContent = files.length ? 'Save and re-stitch' : 'Save';
        warning.hidden = !(files.length && (p.objects || []).length);
        popup.update();
      },
    });
    const warning = el('p', { className: 'meta error', hidden: true,
      textContent: 'Re-stitching changes the panorama, so the objects placed in it will be removed.' });
    const photos = room > 0
      ? [el('div', { className: 'field' }, el('span', { textContent: `Add more photos (${have} so far)` }), picker.drop), picker.thumbs]
      : [el('p', { className: 'meta', textContent: `This panorama already has the maximum of ${MAX} photos.` })];
    const form = el('form', { className: 'card' },
      el('h3', { textContent: 'Edit panorama' }),
      el('label', { className: 'field' }, el('span', { textContent: 'Name' }), title),
      ...photos, warning,
      el('div', { className: 'row' }, tally, el('div', { className: 'actions' }, cancel, submit)), progress, message);
    guardClicks(form);

    cancel.onclick = () => popup.setContent(card(p, popup));
    form.onsubmit = async (e) => {
      e.preventDefault();
      const body = new FormData();
      body.append('title', title.value);
      picker.files.forEach((f) => body.append('photos', f, f.name));
      const label = submit.textContent;
      message.hidden = true;
      progress.hidden = picker.files.length === 0;
      submit.disabled = cancel.disabled = true;
      submit.textContent = 'Saving…';
      try {
        saidAlready(await send('PATCH', `/api/panoramas/${p.id}`, body, bar));
        const name = title.value.trim().slice(0, 80);
        if (name !== (p.title || '')) did(renameStep(p, p.title || '', name));
        await refresh();
        markers.get(p.id)?.marker.openPopup();
      } catch (text) {
        message.textContent = text;
        message.hidden = false;
        progress.hidden = true;
        submit.disabled = cancel.disabled = false;
        submit.textContent = label;
      }
    };
    return form;
  }

  // Take a new-panorama pin off the map for good: the open one, or the one given.
  function discardDraft(d = draft) {
    if (!d) return;
    if (draft === d) draft = null;
    d.gone = true;
    d.marker.remove();
    d.popup.remove();
  }
  // The open new-panorama popup is being closed. With nothing typed or chosen in it the
  // pin goes too. Otherwise the pin stays, grey, with what was put in; a click on it
  // opens the popup again, and only its Delete button takes it away.
  function leaveDraft() {
    const d = draft;
    if (!d) return;
    if (!d.hasInput || !d.hasInput()) return discardDraft(d);
    draft = null;
    d.popup.remove();
    if (d.marker._icon) d.marker._icon.title = 'A new panorama not uploaded yet. Click to carry on, or drag to move it.';
  }

  // A click on the map while a popup is showing (a panorama's card or the new-panorama
  // form) only closes it. A new pin is offered only when nothing was open. Leaflet closes
  // a pin's popup just before it reports the click, so whether one was open is noted at
  // 'preclick', which comes first.
  let popupWasOpen = false;
  map.on('preclick', () => { popupWasOpen = !!draft || !!(map._popup && map._popup.isOpen()); });
  map.on('click', (e) => {
    leaveDraft();
    map.closePopup();
    if (popupWasOpen) { popupWasOpen = false; return; }
    if (!inCity(e.latlng)) return outsideCity();
    offerPin(e.latlng);
  });

  // Say briefly, in the top bar, why a click outside the city did nothing.
  const hintLine = document.getElementById('hint');
  const hintText = hintLine.textContent;
  let hintHome = hintText;   // what the line says when it has nothing else to say
  let hintTimer = null;
  function hint(text, warn = false) {
    hintLine.textContent = text;
    hintLine.classList.toggle('warn', warn);
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hintLine.textContent = hintHome; hintLine.classList.remove('warn'); }, 3000);
  }
  function hintRest(text) {
    hintHome = text || hintText;
    clearTimeout(hintTimer);
    hintLine.textContent = hintHome;
    hintLine.classList.remove('warn');
  }
  const outsideCity = () => hint('Pins can only go inside New York City.', true);

  // Put the new-panorama pin and its form at a spot on the map.
  function offerPin(latlng, name = '') {
    // A panorama waiting for its pin takes the spot: the click or the address is for it.
    if (placing) return placePending(placing, latlng);
    leaveDraft();
    map.closePopup();
    clearTimeout(hintTimer);
    hintLine.textContent = hintHome;
    hintLine.classList.remove('warn');
    // The form reads this spot when it uploads, so moving the pin moves the panorama.
    const spot = L.latLng(latlng.lat, latlng.lng);
    const marker = steady(L.marker(spot, { icon: pinIcon('draft'), draggable: true, autoPan: true, keyboard: false, title: 'Drag to move this pin' })).addTo(map);
    const popup = fitOnPage(L.popup({ closeOnClick: false, autoClose: false, autoPan: false, offset: [0, -10], minWidth: 300, className: 'draft-popup' }).setLatLng(spot));
    const own = draft = { marker, popup };
    popup.setContent(uploadForm(spot, name, own)).openOn(map);
    popup.on('remove', () => { if (draft === own) leaveDraft(); });   // closed by its x or Escape
    // A pin left on the map with something in its form: a click opens the form again.
    marker.on('click', () => {
      if (own.gone || draft === own) return;
      leaveDraft();
      map.closePopup();
      draft = own;
      if (marker._icon) marker._icon.title = 'Drag to move this pin';
      popup.setLatLng(spot).openOn(map);
    });

    // Pick the pin up and put it down somewhere else. The popup is hidden while the pin is
    // carried and comes back where it lands, with whatever had been typed or chosen in it.
    // A drop outside the city puts the pin back.
    const follow = (to) => {
      Object.assign(spot, { lat: to.lat, lng: to.lng });
      popup.setLatLng(to);
    };
    // The popup folds into, and unfolds from, the point where its tip meets the pin.
    const aimAtPin = () => {
      const box = popup.getElement();
      const wrap = box && box.querySelector('.leaflet-popup-content-wrapper');
      if (!wrap) return null;
      const pin = map.latLngToContainerPoint(spot), frame = map.getContainer().getBoundingClientRect(), at = box.getBoundingClientRect();
      wrap.style.transformOrigin = `${frame.left + pin.x - at.left - wrap.offsetLeft}px ${frame.top + pin.y - at.top - wrap.offsetTop}px`;
      return box;
    };
    marker.on('dragstart', () => { const box = aimAtPin(); if (box) box.classList.add('carried'); });
    marker.on('drag', () => { if (inCity(marker.getLatLng())) follow(marker.getLatLng()); });
    marker.on('dragend', () => {
      if (inCity(marker.getLatLng())) follow(marker.getLatLng());
      else { marker.setLatLng(L.latLng(spot.lat, spot.lng)); outsideCity(); }
      const box = aimAtPin();
      // Unfold on the next frame, once the popup has taken up its place at the new spot.
      if (box) requestAnimationFrame(() => box.classList.remove('carried'));
    });
  }

  // ---------- find an address or coordinates ----------
  // Typing an address or a pair of coordinates drops the new-panorama pin there, if
  // the place is inside New York City. Addresses are looked up with NYC Planning's
  // GeoSearch service, which only knows New York City and needs no key.
  const GEOSEARCH = 'https://geosearch.planninglabs.nyc/v2';
  const findText = document.getElementById('find-text');
  const findNote = document.getElementById('find-note');
  const findResults = document.getElementById('find-results');
  let lookups = 0;        // counts lookups, so a slow answer never replaces a newer one
  let suggestTimer = null;

  // "40.7128, -74.0060" (or with a space, or longitude first) -> a place, else null.
  function readCoordinates(text) {
    const m = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*$/.exec(text);
    if (!m) return null;
    let [lat, lng] = [Number(m[1]), Number(m[2])];
    if (Math.abs(lat) > 60 && Math.abs(lng) <= 60) [lat, lng] = [lng, lat];   // longitude was given first
    if (lng > 0) lng = -lng;                                                   // New York is west; the minus is often left off
    return L.latLng(lat, lng);
  }

  // Places in New York City matching the text: 'autocomplete' while typing, 'search' on Enter.
  async function lookUp(kind, text) {
    const res = await fetch(`${GEOSEARCH}/${kind}?size=6&text=${encodeURIComponent(text)}`);
    if (!res.ok) throw new Error();
    const places = (await res.json()).features
      .map((f) => ({
        // "350 5 AVENUE, Manhattan" reads better in a list than the service's "..., New York, NY, USA".
        label: [f.properties.name, f.properties.borough].filter(Boolean).join(', ') || f.properties.label,
        latlng: L.latLng(f.geometry.coordinates[1], f.geometry.coordinates[0]),
      }))
      .filter((place) => inCity(place.latlng));
    // The service lists the same place under alternative spellings; keep one per spot.
    return places.filter((place, i) => places.findIndex((other) => other.latlng.equals(place.latlng)) === i);
  }

  const hideResults = () => { findResults.hidden = true; findResults.replaceChildren(); };
  function showResults(places) {
    findResults.replaceChildren(...places.map((place) => {
      const pick = el('button', { type: 'button', textContent: place.label, tabIndex: -1 });
      pick.onclick = () => choose(place);
      return el('li', {}, pick);
    }));
    findResults.hidden = !places.length;
  }
  // The chosen address replaces whatever had been typed, and the pin drops there.
  function choose(place) {
    lookups++;
    clearTimeout(suggestTimer);
    findText.value = place.label;
    findNote.textContent = '';
    goTo(place.latlng);
  }

  function goTo(latlng) {
    hideResults();
    let dropped = false;
    const drop = () => { if (!dropped) { dropped = true; offerPin(latlng); } };
    map.once('moveend', drop);
    setTimeout(drop, 2500);   // in case the map was already there and never reports a move
    map.flyTo(latlng, Math.max(map.getZoom(), 17), { duration: 0.8 });
  }

  // Suggestions appear a moment after typing stops, from three characters on.
  findText.addEventListener('input', () => {
    clearTimeout(suggestTimer);
    findNote.textContent = '';
    const text = findText.value.trim();
    const turn = ++lookups;
    if (text.length < 3 || readCoordinates(text) || /^[-\d.,\s°]+$/.test(text)) return hideResults();
    suggestTimer = setTimeout(async () => {
      try {
        const places = await lookUp('autocomplete', text);
        if (turn === lookups) showResults(places);
      } catch { /* suggestions are a convenience; Enter still reports a failure */ }
    }, 180);
  });

  // Up and Down move through the suggestions, Enter takes the highlighted one.
  const highlighted = () => findResults.querySelector('.on');
  findText.addEventListener('keydown', (e) => {
    const items = [...findResults.querySelectorAll('button')];
    if (e.key === 'Escape') return hideResults();
    if (findResults.hidden || !items.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    const at = items.indexOf(highlighted());
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
    items.forEach((item, i) => item.classList.toggle('on', i === next));
  });

  document.getElementById('find').onsubmit = async (e) => {
    e.preventDefault();
    if (highlighted()) return highlighted().click();
    clearTimeout(suggestTimer);
    const text = findText.value.trim();
    const turn = ++lookups;
    findNote.textContent = '';
    if (!text) return hideResults();
    const typed = readCoordinates(text);
    if (typed) {
      hideResults();
      if (inCity(typed)) goTo(typed);
      else findNote.textContent = 'Those coordinates are outside New York City.';
      return;
    }
    findNote.textContent = 'Searching…';
    let places;
    try {
      places = await lookUp('search', text);
    } catch {
      findNote.textContent = 'The address search is not reachable right now.';
      return;
    }
    if (turn !== lookups) return;
    findNote.textContent = places.length ? '' : 'No address found in New York City.';
    if (places.length === 1) choose(places[0]);
    else showResults(places);
  };
  document.addEventListener('click', (e) => { if (!e.target.closest('#find')) hideResults(); });

  // ---------- searching the panoramas by name ----------
  // The Search box at the top of the list narrows the list to the panoramas whose name
  // holds the typed words. Enter or the Down arrow goes to the first one left.
  const seekText = document.getElementById('seek-text');
  // Move the map to a panorama's pin and open its card.
  function goToPano(id) {
    const entry = markers.get(id);
    if (!entry) return;
    leaveDraft();   // a new-panorama form that was open is put away, or kept as a grey pin
    // A card that is open goes at once: left to fade out, it would be seen sliding
    // about as the map moves under it.
    openPopups.forEach((popup) => { if (popup !== entry.marker.getPopup()) popup._container?.classList.add('leaving'); });
    map.closePopup();
    // The pin is put below the middle of the map, far enough down for its card to open
    // above it. Every panorama then opens in the same place, so stepping through the
    // list changes the card without moving it.
    const at = entry.marker.getLatLng();
    const zoom = Math.max(map.getZoom(), 17);
    const size = map.getSize();
    const pinY = Math.min(size.y - 70, Math.max(size.y / 2, 500));
    map.setView(map.unproject(map.project(at, zoom).subtract([0, pinY - size.y / 2]), zoom), zoom, { animate: false });
    restack();
    entry.marker.openPopup();
  }
  seekText.addEventListener('input', () => renderSide(latest, true));
  seekText.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { seekText.value = ''; renderSide(latest, true); return seekText.blur(); }
    if (e.key !== 'Enter' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    rowsInList()[0]?.click();
  });
  document.getElementById('seek').addEventListener('submit', (e) => e.preventDefault());

  // ---------- notices ----------
  // Short messages over the bottom left of the map. Ones that need something done stay
  // until they are dismissed; the others go by themselves.
  const notices = document.getElementById('notices');
  function notice(text, { warn = false, stay = warn, actions = [] } = {}) {
    const words = el('p', { textContent: text });
    const close = el('button', { type: 'button', className: 'notice-close', textContent: '×', title: 'Dismiss' });
    close.setAttribute('aria-label', 'Dismiss this notice');
    const box = el('div', { className: `notice${warn ? ' warn' : ''}` }, words, close);
    const remove = () => box.remove();
    close.onclick = remove;
    if (actions.length) {
      box.append(el('div', { className: 'notice-actions' }, ...actions.map(([label, run]) => {
        const b = el('button', { type: 'button', className: 'linkish', textContent: label });
        b.onclick = () => { remove(); run(); };
        return b;
      })));
    }
    notices.append(box);
    if (!stay) setTimeout(remove, 9000);
    return { box, remove, say: (now) => { words.textContent = now; } };
  }

  // ---------- photos that place themselves ----------
  // Photos given without a pin, with the Upload photos button or by dropping them (or
  // folders of them) anywhere on the page. The server asks each photo where it was taken
  // and pins a panorama there. Photos taken outside the city are turned away, and photos
  // that do not say where they were taken wait in the list at the side for a pin.
  const MAX_BULK = config.maxBulk || 120;
  const isPhoto = (f) => /^image\/(jpeg|png|heic|heif|tiff)$/.test(f.type) || /\.(jpe?g|png|heic|heif|tiff?)$/i.test(f.name);
  const photosOf = (n, title) => `${n === 1 ? 'The photo' : `The ${n} photos`}${title ? ` of "${title}"` : ''}`;
  let sending = Promise.resolve();   // one upload at a time
  const addPhotos = (groups) => { sending = sending.then(() => sendGroups(groups)).catch((err) => console.error(err)); };
  // groups: [{ title, files }], each a set of photos that came together (a dropped folder, or loose files).
  async function sendGroups(groups) {
    groups = groups.map((g) => ({ title: g.title, files: g.files.filter(isPhoto) })).filter((g) => g.files.length);
    if (!groups.length) return notice('There were no photos in that. Photos can be JPEG, PNG, HEIC or TIFF.', { warn: true });
    const added = [];
    for (const { title, files } of groups) {
      const n = files.length;
      if (n > MAX_BULK) {
        notice(`${photosOf(n, title)} are more than the ${MAX_BULK} that can be uploaded at once, so they were not added.`, { warn: true });
        continue;
      }
      const bar = el('i');
      const going = notice(`Uploading ${title ? `"${title}": ` : ''}${n} ${n === 1 ? 'photo' : 'photos'}…`, { stay: true });
      going.box.append(el('div', { className: 'progress' }, bar));
      const body = new FormData();
      body.append('title', title);
      files.forEach((file) => body.append('photos', file, file.name));
      let answer;
      try {
        answer = await send('POST', '/api/photos', body, bar, () => going.say(`Reading where ${n === 1 ? 'the photo was' : 'the photos were'} taken…`));
      } catch (text) {
        going.remove();
        notice(`${photosOf(n, title)} could not be uploaded. ${text}`, { warn: true });
        continue;
      }
      going.remove();
      added.push(...answer.added);
      await refresh();
      for (const p of answer.pending) {
        showSide(true);
        notice(`${p.photoCount === 1 ? 'The uploaded photo does' : 'The uploaded photos do'} not contain location data, so ${p.photoCount === 1 ? 'it' : 'they'} could not be placed on the map. Choose "Pin on map" in the panorama list, then click the spot on the map, or enter its location in the box at the top.`,
          { warn: true, actions: [['Pin on map now', () => arm(p.id)]] });
      }
      for (const o of answer.outside) {
        notice(`${photosOf(o.count, title)} ${o.count === 1 ? 'was' : 'were'} taken outside New York City (at ${o.lat.toFixed(4)}, ${o.lng.toFixed(4)}), so ${o.count === 1 ? 'it was' : 'they were'} not added. Panoramas can only be pinned inside the city limits.`, { warn: true });
      }
      for (const o of answer.tooMany) {
        notice(`${photosOf(o.count, title)} were taken at one spot. A panorama can have at most ${MAX}, so they were not added.`, { warn: true });
      }
    }
    if (!added.length) return;
    // The map moves to show the new pins.
    const spots = added.map((p) => L.latLng(p.lat, p.lng));
    if (spots.length === 1) map.setView(spots[0], Math.max(map.getZoom(), 16), { animate: false });
    else map.fitBounds(L.latLngBounds(spots).pad(0.3), { animate: false, maxZoom: 17 });
    restack();
    const one = added.length === 1 ? added[0] : null;
    notice(one ? `${one.title ? `"${one.title}"` : 'A new panorama'} was pinned where its ${one.photoCount === 1 ? 'photo was' : 'photos were'} taken and is being stitched.`
      : `${added.length} panoramas were pinned where their photos were taken and are being stitched.`,
    one ? { actions: [['Show it', () => goToPano(one.id)]] } : {});
  }

  const addButton = document.getElementById('add-photos');
  const addInput = document.getElementById('add-photos-input');
  addButton.onclick = () => addInput.click();
  addInput.onchange = () => { addPhotos([{ title: '', files: [...addInput.files] }]); addInput.value = ''; };

  // What was dropped, as groups: every folder that holds photos is a group named after
  // the folder, and files dropped loose are one group with no name.
  async function groupsFromDrop(transfer) {
    // The entries must be taken at once: the browser forgets a drop when its event ends.
    const entries = [...(transfer.items || [])].filter((item) => item.kind === 'file').map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null));
    const plain = [...transfer.files];
    if (!entries.some(Boolean)) return [{ title: '', files: plain }];
    const fileOf = (entry) => new Promise((done) => entry.file(done, () => done(null)));
    const inside = async (folder) => {
      const reader = folder.createReader();
      const all = [];
      for (;;) {   // a folder is read out a batch at a time
        const batch = await new Promise((done) => reader.readEntries(done, () => done([])));
        if (!batch.length) return all;
        all.push(...batch);
      }
    };
    const groups = [], loose = [];
    const walk = async (folder) => {
      const files = [];
      for (const entry of await inside(folder)) {
        if (entry.isDirectory) await walk(entry);
        else { const file = await fileOf(entry); if (file) files.push(file); }
      }
      if (files.some(isPhoto)) groups.push({ title: folder.name.slice(0, 80), files });
    };
    for (const entry of entries) {
      if (!entry) continue;
      if (entry.isDirectory) await walk(entry);
      else { const file = await fileOf(entry); if (file) loose.push(file); }
    }
    if (loose.length) groups.unshift({ title: '', files: loose });
    return groups;
  }

  // Photos dragged over the page: a veil says they can be dropped. A form's own photo
  // box still takes what is dropped on it, and nothing is taken while a panorama or a
  // question is open.
  const veil = document.getElementById('drop-veil');
  let veilTimer = null;
  const carriesFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const ownBox = (e) => e.target instanceof Element && !!e.target.closest('.drop');
  const noDrops = () => !viewer.hidden || !!document.querySelector('dialog[open]');
  document.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    if (ownBox(e)) { veil.hidden = true; return; }
    e.preventDefault();   // otherwise the browser would open the photo in place of the page
    if (noDrops()) { e.dataTransfer.dropEffect = 'none'; return; }
    e.dataTransfer.dropEffect = 'copy';
    veil.hidden = false;
    clearTimeout(veilTimer);
    veilTimer = setTimeout(() => { veil.hidden = true; }, 250);   // dragover stops coming when the photos leave
  });
  document.addEventListener('drop', async (e) => {
    if (!carriesFiles(e) || ownBox(e)) return;
    e.preventDefault();
    veil.hidden = true;
    if (noDrops()) return;
    addPhotos(await groupsFromDrop(e.dataTransfer));
  });

  // ---------- pinning a panorama that waits for a pin ----------
  // "Pin on map" in the list arms one waiting panorama: the next click on the map, or
  // the next address or coordinates entered, is where it goes. Escape or Cancel disarms.
  // A waiting panorama can also be dragged from the list onto the map.
  let placing = null;   // id of the panorama about to be pinned
  function arm(id) {
    const p = latest.find((x) => x.id === id);
    if (!p) return;
    leaveDraft();
    map.closePopup();
    placing = id;
    showSide(true);
    hintRest(`Click the map, or enter an address or coordinates, to pin ${p.title ? `"${p.title}"` : 'the waiting panorama'}. Escape cancels.`);
    renderSide(latest, true);
  }
  function disarm() {
    if (!placing) return;
    placing = null;
    hintRest();
    renderSide(latest, true);
  }
  async function placePending(id, latlng) {
    if (!inCity(latlng)) return outsideCity();
    const res = await fetch(`/api/panoramas/${id}/place`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lat: latlng.lat, lng: latlng.lng }) }).catch(() => null);
    const answer = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok) return hint(answer.error || 'The pin could not be placed. Is the server still running?', true);
    if (placing === id) disarm();
    did(pinStep(now(id) || { id }, latlng));
    await refresh();
    hint('Pinned. It is being stitched now.');
    markers.get(id)?.marker.openPopup();
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && placing && viewer.hidden && !document.querySelector('dialog[open]')) disarm(); });
  const PENDING_DRAG = 'application/x-waiting-panorama';
  map.getContainer().addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes(PENDING_DRAG)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  map.getContainer().addEventListener('drop', (e) => {
    const id = e.dataTransfer.getData(PENDING_DRAG);
    if (!id) return;
    e.preventDefault();
    placePending(id, map.mouseEventToLatLng(e));
  });

  // ---------- the list at the side ----------
  // Every panorama, down the right-hand side: first those waiting for a pin, then those
  // being stitched (soonest first, each with the time it still needs), then those on the
  // map. The first and last groups are newest first, or by name.
  const side = document.getElementById('side');
  const sideList = document.getElementById('side-list');
  const sideToggle = document.getElementById('side-toggle');
  const sortNew = document.getElementById('sort-new'), sortName = document.getElementById('sort-name');
  let sortBy = localStorage.getItem('sideSort') === 'name' ? 'name' : 'new';
  let latest = [];          // the panoramas as last heard from the server
  let sideSignature = '';   // what the list shows, so it is rebuilt only when that changes
  function showSide(open) {
    if (side.hidden === !open) return;
    side.hidden = !open;
    sideToggle.textContent = open ? 'Hide panorama list' : 'Show panorama list';
    sideToggle.setAttribute('aria-expanded', String(open));
    localStorage.setItem('sideOpen', open ? '1' : '0');
    map.invalidateSize({ pan: false });
  }
  sideToggle.onclick = () => showSide(side.hidden);
  if (localStorage.getItem('sideOpen') === '0') showSide(false);
  function setSort(by) {
    sortBy = by;
    localStorage.setItem('sideSort', by);
    sortNew.setAttribute('aria-pressed', String(by === 'new'));
    sortName.setAttribute('aria-pressed', String(by === 'name'));
    renderSide(latest, true);
  }
  sortNew.onclick = () => setSort('new');
  sortName.onclick = () => setSort('name');
  sortNew.setAttribute('aria-pressed', String(sortBy === 'new'));
  sortName.setAttribute('aria-pressed', String(sortBy === 'name'));

  // "2 min", "40 s", "soon": the time a panorama still needs, counting down by itself.
  function timeLeft(id) {
    const node = el('span', { className: 'side-eta' });
    const tick = () => {
      const left = readyAt.has(id) ? (readyAt.get(id) - Date.now()) / 1000 : 0;
      node.textContent = left >= 90 ? `${Math.round(left / 60)} min` : left >= 8 ? `${Math.round(left / 5) * 5} s` : 'soon';
      node.title = 'Estimated time until this panorama is ready';
    };
    tick();
    const timer = setInterval(() => (node.isConnected ? tick() : clearInterval(timer)), 1000);
    return node;
  }
  const shortDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  // A right click (or two-finger click) on a name in the list turns it into a box there:
  // Enter or a click elsewhere keeps the new name, Escape leaves the old one. The row is
  // swapped for a plain one while the box is open, since a box cannot sit inside a button.
  let sideEditing = false;
  function renameInList(row, p) {
    if (sideEditing) return;
    sideEditing = true;
    const input = el('input', { type: 'text', className: 'side-rename', maxLength: 80, value: p.title || '', placeholder: 'Name this panorama' });
    input.setAttribute('aria-label', 'Panorama name');
    const lead = row.firstElementChild && !row.firstElementChild.classList.contains('side-words') ? row.firstElementChild.cloneNode(true) : '';
    const editing = el('div', { className: 'side-row editing' }, lead, input);
    let over = false;
    const finish = async (keep) => {
      if (over) return;
      over = true;
      const name = input.value.trim();
      if (keep && name !== (p.title || '')) {
        const body = new FormData();
        body.append('title', name);
        const res = await fetch(`/api/panoramas/${p.id}`, { method: 'PATCH', body }).catch(() => null);
        if (res && res.ok) { did(renameStep(p, p.title || '', name)); p.title = name; }
        else hint((res && (await res.json().catch(() => ({}))).error) || 'The name could not be saved.', true);
      }
      sideEditing = false;
      renderSide(latest, true);
      refresh();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();   // the arrows move within the name, not through the list
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    row.replaceWith(editing);
    input.focus();
    input.select();
  }
  const renamable = (row, p) => {
    const name = row.querySelector('.side-name');
    name.title = 'Right-click to rename';
    name.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); renameInList(row, p); });
    return row;
  };
  function renderSide(list, force = false) {
    latest = list;
    if (sideEditing) return;   // a name being typed is not swept away by a refresh
    if (placing && !list.some((p) => p.id === placing && p.status === 'pending')) { placing = null; hintRest(); }
    const nameOf = (p) => p.title || 'Untitled panorama';
    const newest = (a, b) => (b.createdAt || '').localeCompare(a.createdAt || '');
    // By name, the unnamed ones come last.
    const order = sortBy === 'name'
      ? (a, b) => (!a.title - !b.title) || nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true, sensitivity: 'base' }) || newest(a, b)
      : newest;
    // Only the panoramas whose name holds every word typed in the Search box.
    const words = seekText.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const total = list.length;
    list = list.filter((p) => words.every((w) => nameOf(p).toLowerCase().includes(w)));
    const waiting = list.filter((p) => p.status === 'pending').sort(order);
    const queue = list.filter((p) => p.status === 'queued' || p.status === 'stitching').sort((a, b) => (a.readyAt || 0) - (b.readyAt || 0));
    const onMap = list.filter((p) => p.status === 'done' || p.status === 'failed').sort(order);
    const signature = JSON.stringify([sortBy, placing, words, waiting.map((p) => [p.id, p.title, p.photoCount]), queue.map((p) => [p.id, p.title, p.status]), onMap.map((p) => [p.id, p.title, p.status, p.rev, newsOf(p)])]);
    if (!force && signature === sideSignature) return;
    sideSignature = signature;
    const heading = (words, n) => el('h3', { className: 'side-section' }, words, el('span', { textContent: String(n) }));
    const parts = [];
    if (waiting.length) {
      parts.push(heading('Needs a pin', waiting.length),
        el('p', { className: 'side-help', textContent: 'These photos do not say where they were taken. Choose "Pin on map", then click the spot or enter its address or coordinates. Or drag one onto the map.' }),
        ...waiting.map((p) => {
          const armed = placing === p.id;
          const img = el('img', { src: `/api/panoramas/${p.id}/small/1`, alt: '', draggable: false });
          img.onerror = () => img.replaceWith(el('span', { className: 'pin draft' }));
          const pin = el('button', { type: 'button', className: `btn side-pin${armed ? ' quiet plain' : ''}`, textContent: armed ? 'Cancel' : 'Pin on map' });
          pin.onclick = () => (armed ? disarm() : arm(p.id));
          const remove = el('button', { type: 'button', className: 'side-x', textContent: '×', title: `Delete ${nameOf(p)}` });
          remove.setAttribute('aria-label', `Delete ${nameOf(p)}`);
          remove.onclick = async () => {
            if (!await ask(`Delete "${nameOf(p)}" and its ${p.photoCount === 1 ? 'photo' : `${p.photoCount} photos`}?`, 'Delete')) return;
            if (await deletePano(p)) refresh();
          };
          const row = el('div', { className: `side-row waiting${armed ? ' armed' : ''}`, draggable: true, title: 'Drag onto the map to pin it there' },
            img,
            el('span', { className: 'side-words' }, el('span', { className: 'side-name', textContent: nameOf(p) }),
              el('small', { textContent: armed ? 'Click the map to pin it' : `${p.photoCount} ${p.photoCount === 1 ? 'photo' : 'photos'}, no location` })),
            remove, pin);
          row.addEventListener('dragstart', (e) => { e.dataTransfer.setData(PENDING_DRAG, p.id); e.dataTransfer.effectAllowed = 'move'; });
          return renamable(row, p);
        }));
    }
    if (queue.length) {
      parts.push(heading('Stitching', queue.length), ...queue.map((p) => {
        const row = el('button', { type: 'button', className: 'side-row', title: 'Show on the map' },
          timeLeft(p.id), el('span', { className: 'side-words' }, el('span', { className: 'side-name', textContent: nameOf(p) })),
          ...(p.status === 'stitching' ? [el('span', { className: 'spinner' })] : []));
        return renamable(listed(row, p.id), p);
      }));
    }
    if (onMap.length) {
      parts.push(heading('On the map', onMap.length), ...onMap.map((p) => {
        const row = el('button', { type: 'button', className: 'side-row', title: 'Show on the map' },
          p.thumbUrl ? el('img', { src: p.thumbUrl, alt: '', loading: 'lazy' }) : el('span', { className: `pin ${p.status}` }),
          el('span', { className: 'side-words' }, el('span', { className: 'side-name', textContent: nameOf(p) }),
            el('small', { textContent: p.status === 'failed' ? 'Not stitched: needs photos' : shortDay(p.createdAt) })),
          // Finished since it was last looked at: the same Done! its pin wears.
          ...(newsOf(p) ? [el('span', { className: 'side-done', textContent: newsOf(p) })] : []));
        return renamable(listed(row, p.id), p);
      }));
    }
    if (!parts.length && total) parts.push(el('p', { className: 'side-help', textContent: 'No panorama has that name.' }));
    if (!parts.length) parts.push(el('p', { className: 'side-help', textContent: 'No panoramas yet. Click the map, or drop photos anywhere on the page.' }));
    const scrolled = sideList.scrollTop;
    const focused = sideList.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    sideList.replaceChildren(...parts);
    sideList.scrollTop = scrolled;
    if (focused) rowsInList().find((row) => row.dataset.id === focused)?.focus({ preventScroll: true });
  }
  // A row for a panorama that is on the map: a click shows it there and opens its card.
  // Clicking another row goes straight to that one, and the Up and Down arrows step
  // through the rows the same way. The row last opened stays marked.
  let sideCurrent = null;
  const rowsInList = () => [...sideList.querySelectorAll('button.side-row')];
  // The marked row is the panorama whose card is open, however it was opened; when the
  // card closes, no row is marked.
  const markRow = (id) => {
    sideCurrent = id;
    rowsInList().forEach((row) => row.classList.toggle('current', row.dataset.id === id));
  };
  const ownerOf = (popup) => { for (const [id, entry] of markers) if (entry.marker.getPopup() === popup) return id; return null; };
  map.on('popupopen', (e) => { const id = ownerOf(e.popup); if (id) { markRow(id); restack(); } });   // its pin comes to the top of its stack
  map.on('popupclose', (e) => { const id = ownerOf(e.popup); if (!id || id === sideCurrent) markRow(null); if (id) setTimeout(restack, 0); });
  function listed(row, id) {
    row.dataset.id = id;
    row.classList.toggle('current', id === sideCurrent);
    row.onclick = (e) => {
      // The second click of a double click finds the card already open: it is left as it is
      // (closing and opening it again showed as a flicker) and the double click opens the panorama.
      if (e.detail > 1 && markers.get(id)?.marker.isPopupOpen()) return;
      goToPano(id);
      row.focus({ preventScroll: true });
    };
    return row;
  }
  // A double click on a row opens the panorama itself: a stitched one to look around in,
  // one that could not be stitched on its Photos view, where its gaps are filled. Heard on
  // the list, since the first click can have the rows drawn again before the second lands.
  sideList.addEventListener('dblclick', (e) => {
    const row = e.target.closest && e.target.closest('button.side-row');
    const p = row && latest.find((x) => x.id === row.dataset.id);
    if (!p || !viewer.hidden || sideEditing) return;
    if (p.status === 'done') openViewer(p, row.querySelector('img'));
    else if (p.status === 'failed' && p.gaps) openViewer(p, row.querySelector('img'), 'photos');
  });
  sideList.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = rowsInList();
    if (!rows.length) return;
    e.preventDefault();
    const marked = rows.findIndex((row) => row.dataset.id === sideCurrent);
    const from = marked >= 0 ? marked : rows.indexOf(document.activeElement.closest('button.side-row'));
    const next = from < 0 ? (e.key === 'ArrowDown' ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, from + (e.key === 'ArrowDown' ? 1 : -1)));
    rows[next].click();
    rows[next].scrollIntoView({ block: 'nearest' });
  });

  // ---------- clicking off ----------
  // While something is open or selected (a pin's card, the new-panorama form, the list
  // of panoramas at one spot, a search box), a click on the map, on empty space or on
  // words that do nothing only puts it away: no pin is dropped. A click on something
  // with a job of its own either leaves what is open alone and does that job (see
  // KEEPS_OPEN) or puts it away and does the job too (CLOSES_AND_ACTS, and other pins).
  // Dragging the map is not a click: it moves the map and everything stays as it was.
  function openThings() {
    const things = [];
    if (draft) {
      things.push({
        holds: (t) => !!(draft.popup.getElement()?.contains(t) || draft.marker._icon?.contains(t)),
        close: leaveDraft,
      });
    }
    const popup = map._popup;
    if (popup && popup.isOpen() && !(draft && draft.popup === popup)) {
      things.push({
        // Its own pin counts as part of it, so the pin can still be dragged or clicked.
        holds: (t) => !!(popup.getElement()?.contains(t) || popup._source?._icon?.contains(t)),
        close: () => map.closePopup(popup),
      });
    }
    if (document.activeElement === findText || !findResults.hidden) {
      things.push({ holds: (t) => !!t.closest('#find'), close: () => { hideResults(); findText.blur(); } });
    }
    const renaming = document.querySelector('.side-rename');
    if (renaming) things.push({ holds: (t) => t === renaming, close: () => renaming.blur() });   // leaving it keeps the name
    if (document.activeElement === seekText) {
      things.push({ holds: (t) => !!t.closest('#seek'), close: () => seekText.blur() });
    }
    return things;
  }
  let swallowing = false, swallowTimer = null;
  // A press on the map that may turn out to be a drag: { x, y, things }. Dragging moves
  // the map and leaves what is open alone; only a press let go where it began is a click.
  let held = null, heldTimer = null;
  const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
  const KEEPS_OPEN = '#notices, #side-toggle, .bar h1 a, .undo-redo, .side-head, #seek, .side-row.waiting, #map .leaflet-control';
  const CLOSES_AND_ACTS = '#find, #add-photos, button.side-row';
  const pressed = (e) => {
    if (swallowing) return swallow(e);                    // the same press, reported a second way
    if (held) {
      if (e.type === 'mousedown') e.preventDefault();     // keeps a selected box selected
      return;
    }
    const t = e.target;
    if (!(t instanceof Element) || !viewer.hidden || document.querySelector('dialog[open]')) return;
    if (e.button) return;                                 // only the main button
    // These do their own job and leave what is open alone: the list's show/hide button
    // and its order and search, notices, the CityEdit link, and the map's own buttons and
    // credit links (zoom, aerial photos). So does a list's scroll bar.
    if (t.closest(KEEPS_OPEN)) return;
    if (t === sideList && e.offsetX >= t.clientWidth) return;
    const things = openThings();
    if (!things.length || things.some((x) => x.holds(t))) return;
    if (t.closest('#map') && e.clientX != null) {
      // Another pin (or its Done! bubble) is clicked through to once what is open is put away.
      held = { x: e.clientX, y: e.clientY, things, box: [findText, seekText].find((b) => b === document.activeElement), through: !!t.closest('.leaflet-marker-icon, .done-tip') };
      clearTimeout(heldTimer);
      if (e.type === 'mousedown') e.preventDefault();
      return;                                             // the map gets the press, to start a drag
    }
    // A press on the row of the panorama whose card is open leaves the card to the row's own
    // click: put away here, the second press of a double click would close it and open it again.
    const ownRow = t.closest('button.side-row');
    if (ownRow && ownRow.dataset.id === sideCurrent && markers.get(sideCurrent)?.marker.isPopupOpen()) return;
    things.forEach((x) => x.close());
    // These put away what is open and then do their own job as well: the address box and
    // Drop pin, Upload photos, and the panoramas in the list.
    if (t.closest(CLOSES_AND_ACTS)) return;
    // Anything else (empty space, words that do nothing) only puts away what is open.
    swallowing = true;
    clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => { swallowing = false; }, 1500);   // a press that never becomes a click
    swallow(e);
  };
  const released = (e) => {
    if (held) {
      clearTimeout(heldTimer);
      if (e.type !== 'click') { heldTimer = setTimeout(() => { held = null; }, 400); return; }
      const { x, y, things, box, through } = held;
      held = null;
      if (Math.hypot(e.clientX - x, e.clientY - y) > 5) {             // a drag: nothing is put away
        if (box && document.activeElement !== box) box.focus({ preventScroll: true });   // the map took the focus
        return;
      }
      things.forEach((thing) => thing.close());
      if (through) return;                                           // the pin that was clicked gets its click
      return swallow(e);
    }
    if (!swallowing) return;
    swallow(e);
    clearTimeout(swallowTimer);
    if (e.type === 'click') swallowing = false;
    else swallowTimer = setTimeout(() => { swallowing = false; }, 400);   // released without a click (a drag)
  };
  ['pointerdown', 'mousedown', 'touchstart'].forEach((type) => document.addEventListener(type, pressed, { capture: true, passive: false }));
  ['pointerup', 'mouseup', 'touchend', 'click', 'dblclick'].forEach((type) => document.addEventListener(type, released, { capture: true, passive: false }));

  // ---------- viewer ----------

  const viewer = document.getElementById('viewer');
  const stage = document.getElementById('viewer-stage');
  const modeSphere = document.getElementById('mode-sphere');
  const modeFlat = document.getElementById('mode-flat');
  const modePhotos = document.getElementById('mode-photos');
  const modeButtons = { sphere: modeSphere, flat: modeFlat, photos: modePhotos };
  // The views built for the open panorama: { sphere, flat }, each { show, hide, destroy }.
  // A view is built the first time its mode is chosen and then kept, hidden, while the
  // other one is showing, so switching back is instant. Both go when the viewer closes.
  let views = {};
  let current = null;

  // ---------- going from one panorama to those near it ----------
  const WAY_RANGE_M = 100;  // panoramas further off than this are not offered
  const WAY_SAME_M = 8;     // nearer than this the direction between two panoramas means little
  const WAY_SLICE = 30;     // arrows are at least this many degrees apart: the nearest panorama wins
  const COMPASS_NAMES = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  let arriving = null;      // the compass direction to face on arriving at the next panorama
  // A panorama stands where its pin is: that is what the map shows, and what a person can correct.
  const standsAt = (q) => ({ lat: q.lat, lng: q.lng });
  function waysFrom(p) {
    const from = standsAt(p);
    const found = [], here = [];
    if (!Number.isFinite(from.lat) || !Number.isFinite(from.lng)) return { ways: [], here };
    for (const q of latest) {
      if (q.id === p.id || q.status !== 'done') continue;
      const to = standsAt(q);
      if (!Number.isFinite(to.lat) || !Number.isFinite(to.lng)) continue;
      const m = L.latLng(from).distanceTo(L.latLng(to));
      if (m > WAY_RANGE_M) continue;
      if (m < WAY_SAME_M) { here.push({ q, m }); continue; }
      const bearing = ((Math.atan2((to.lng - from.lng) * Math.cos((from.lat * Math.PI) / 180), to.lat - from.lat) * 180) / Math.PI + 360) % 360;
      found.push({ q, m, bearing });
    }
    // The nearest first; one further off in nearly the same direction as one already kept is left out.
    const ways = [];
    const apart = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
    for (const way of found.sort((a, b) => a.m - b.m)) if (ways.every((kept) => apart(kept.bearing, way.bearing) >= WAY_SLICE)) ways.push(way);
    return { ways, here: here.sort((a, b) => a.m - b.m) };
  }
  // "Also here" or "Nearby": a chip in the corner
  // of a view. `over` says what they sit above: the compass, with or without arrows, or nothing.
  function wayChips(holder, near, go, over) {
    const compass = !!over;
    const listed = compass ? near.here : [...near.here, ...near.ways].sort((a, b) => a.m - b.m);
    if (listed.length) {
      const chips = el('div', { className: `ways-chips ${over}`.trim() });
      {
        const menu = el('div', { className: 'ways-menu', hidden: true });
        for (const way of listed) {
          const b = el('button', { type: 'button', textContent: `${way.q.title || 'Untitled panorama'} · ${way.m < 1 ? 'same spot' : `${Math.round(way.m)} m`}` });
          b.onclick = () => go(way.q);
          menu.append(b);
        }
        const chip = el('button', { type: 'button', className: 'ways-chip', textContent: `${compass ? 'Also here' : 'Nearby'} · ${listed.length}` });
        chip.setAttribute('aria-expanded', 'false');
        chip.onclick = () => { menu.hidden = !menu.hidden; chip.setAttribute('aria-expanded', String(!menu.hidden)); };
        chips.append(menu, chip);
      }
      ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick', 'wheel'].forEach((type) => chips.addEventListener(type, (e) => e.stopPropagation()));
      holder.append(chips);
    }
  }
  // Leave the open panorama for another, without closing the viewer in between.
  async function jumpTo(q, looking) {
    if (!current || linking) return;
    const focus = returnFocus;
    opening++;
    clearTimeout(drawTimer);
    Object.values(views).forEach((view) => view.destroy());   // saves what was placed, then lets go
    views = {};
    arriving = looking;
    const opened = openViewer(q);
    returnFocus = focus;     // closing still returns to where the viewer was opened from
    await opened;
  }
  let returnFocus = null;

  // Whether the open panorama is shown with the voted proposals drawn on it. Objects are
  // placed on the panorama as photographed only, so the planner is left out of that view.
  let showingAfter = false;
  // While a landmark is being marked, clicks in the panorama choose it, so the planner is left out too.
  let linking = null;
  const pictureOf = (p) => (showingAfter && p.afterUrl ? p.afterUrl : p.panoUrl);
  // The voted proposals as shapes for the planner to draw, fetched once per drawing.
  const proposalShapes = new Map();
  function shapesOf(p) {
    if (!proposalShapes.has(p.proposalsUrl)) {
      proposalShapes.set(p.proposalsUrl, fetch(p.proposalsUrl).then((r) => (r.ok ? r.json() : null)).catch(() => null));
    }
    return proposalShapes.get(p.proposalsUrl);
  }

  function showSphere(p, look = null) {
    const holder = el('div');
    stage.append(holder);
    // Without stored geometry, treat the image as a full-circle strip.
    const v = p.view.type === 'sphere' ? p.view : { haov: 360, vaov: Math.min(180, (360 * p.height) / p.width), voffset: 0 };
    const full = v.haov >= 359.5;
    // Arriving from a neighbouring panorama: keep looking in the same compass direction,
    // where this panorama knows its north and shows that way.
    if (!look && arriving != null && p.link && Number.isFinite(p.link.headingDeg)) {
      const yaw = ((((arriving - p.link.headingDeg) % 360) + 540) % 360) - 180;
      if (full || Math.abs(yaw) <= v.haov / 2 - 5) look = { yaw, pitch: v.voffset, hfov: 1000 };
    }
    arriving = null;
    // Widest view that still fits inside the panorama's height, so no background shows.
    const fit = () => {
      const aspect = stage.clientWidth / Math.max(1, stage.clientHeight);
      const widest = (2 * Math.atan(Math.tan((v.vaov * Math.PI) / 360) * aspect) * 180) / Math.PI;
      return Math.max(30, Math.min(100, v.haov, widest * 0.97));
    };
    const options = {
      type: 'equirectangular', panorama: pictureOf(p), autoLoad: true, showFullscreenCtrl: false,
      keyboardZoom: false,   // the viewer zooms on Shift and Ctrl, which fires on shortcuts like Cmd+Shift+4
      doubleClickZoom: false, // two quick clicks, common when placing or selecting objects, used to zoom in
      haov: v.haov, vaov: v.vaov, vOffset: v.voffset, pitch: v.voffset,
      minPitch: v.voffset - v.vaov / 2, maxPitch: v.voffset + v.vaov / 2,
      hfov: fit(), maxHfov: fit(), minHfov: 20, backgroundColor: [0.05, 0.07, 0.08],
    };
    if (!full) Object.assign(options, { minYaw: -v.haov / 2, maxYaw: v.haov / 2 });
    // Switching between the photo and the proposals keeps looking the same way.
    if (look) Object.assign(options, { yaw: look.yaw, pitch: look.pitch, hfov: Math.min(look.hfov, fit()) });
    const pano = pannellum.viewer(holder, options);
    const onResize = () => pano.setHfovBounds([20, fit()]);
    window.addEventListener('resize', onResize);
    // Placing objects needs to know where the horizon is, which only stitched panoramas record.
    const planner = p.view.type === 'sphere' && !(showingAfter && p.afterUrl) && !linking ? Planner.attach({
      holder, pano, view: { ...v, horizon: p.horizon }, ground: p.ground || null, objects: p.objects || [],
      showOwn: Layers.yours, onPlacedHidden: Layers.placed, onLists: () => ProposalList.use(planner),
      onChange: (objects) => {
        p.objects = objects;
        fetch(`/api/panoramas/${p.id}/objects`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ objects }) })
          .then((res) => { if (!res.ok) throw new Error(); })
          .catch(() => alert('Could not save the placed objects. Is the server still running?'));
      },
    }) : null;
    window.__planner = planner;   // handle for automated tests
    Layers.use(planner);
    ProposalList.use(planner);
    // The voted proposals are drawn by the planner, in the same way as placed objects.
    if (planner && p.proposalsUrl) shapesOf(p).then((shapes) => { if (shapes) planner.setProposals(shapes, showingAfter); });
    // A compass in the corner, for panoramas whose north is known. Its needle's red end
    // points north as seen on screen, so it turns as the view turns.
    const north = p.link && Number.isFinite(p.link.headingDeg) ? p.link.headingDeg : null;
    let compass = null, compassFrame = 0;
    if (north != null) {
      const rough = p.link.status !== 'linked';
      const facing = el('span', { className: 'compass-facing' });
      const rose = el('div', { className: 'compass-rose' });
      rose.innerHTML = '<svg viewBox="-50 -50 100 100" aria-hidden="true"><circle r="46" class="rim"/><path class="north" d="M0 -27 L8 0 L-8 0 Z"/><path class="south" d="M0 27 L8 0 L-8 0 Z"/><text y="-36" class="n">N</text><text x="36" class="l">E</text><text y="37" class="l">S</text><text x="-36" class="l">W</text></svg>';
      compass = el('div', { className: `compass${rough ? ' rough' : ''}`, role: 'img' }, rose, facing);
      holder.append(compass);
      const NAMES = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
      let last = null;
      const turn = () => {
        compassFrame = requestAnimationFrame(turn);
        if (holder.hidden) return;
        const looking = (((north + pano.getYaw()) % 360) + 360) % 360;
        if (last != null && Math.abs(looking - last) < 0.05) return;
        last = looking;
        rose.style.transform = `rotate(${-looking}deg)`;
        rose.querySelectorAll('text').forEach((t) => t.setAttribute('transform', `rotate(${looking} ${t.getAttribute('x') || 0} ${t.getAttribute('y') || 0})`));
        const name = NAMES[Math.round(looking / 45) % 8];
        facing.textContent = `${Math.round(looking) % 360}°`;
        compass.setAttribute('aria-label', `Compass: looking ${name}${rough ? ', roughly' : ''}`);
        compass.title = `Looking ${name}${rough ? ' (north is only roughly known for this panorama)' : ''}`;
      };
      turn();
    }
    // The panoramas near this one. Around the compass, a small arrow points to each one
    // (the nearest in each direction); a click goes there. Those standing on much the same
    // spot, whose direction means little, are listed under "Also here". A panorama that
    // does not know its north has no compass, and lists all of them under "Nearby".
    const near = linking ? { ways: [], here: [] } : waysFrom(p);
    const looking = () => (north == null ? null : (((north + pano.getYaw()) % 360) + 360) % 360);
    const go = (q) => jumpTo(q, looking());
    if (compass && near.ways.length) {
      compass.classList.add('has-ways');
      const ring = el('div', { className: 'compass-ways' });
      for (const way of near.ways) {
        const label = `Go to ${named(way.q)} · ${Math.round(way.m)} m ${COMPASS_NAMES[Math.round(way.bearing / 45) % 8]}`;
        const b = el('button', { type: 'button', className: 'compass-way', title: label });
        b.setAttribute('aria-label', label);
        b.style.transform = `rotate(${way.bearing}deg) translateY(-51px)`;
        b.onclick = () => go(way.q);
        ring.append(b);
      }
      compass.append(ring);
      // The ring turns with the rose, so each arrow stays on its compass direction.
      const spin = () => {
        if (!ring.isConnected) return;
        requestAnimationFrame(spin);
        if (!holder.hidden) ring.style.transform = `rotate(${-looking()}deg)`;
      };
      spin();
    }
    wayChips(holder, near, go, compass ? (near.ways.length ? 'over-ways' : 'over-compass') : '');
    return {
      ready: new Promise((resolve) => { pano.on('load', resolve); pano.on('error', resolve); }),
      look: () => ({ yaw: pano.getYaw(), pitch: pano.getPitch(), hfov: pano.getHfov() }),
      pano, holder, planner,
      hide: () => { holder.hidden = true; },
      // The window may have been resized while this view was hidden.
      show: () => { holder.hidden = false; pano.resize(); onResize(); },
      destroy: () => { cancelAnimationFrame(compassFrame); window.removeEventListener('resize', onResize); if (planner) planner.destroy(); pano.destroy(); holder.remove(); },
    };
  }

  function showFlat(p) {
    const holder = el('div');
    stage.append(holder);
    const box = [[0, 0], [p.height, p.width]];
    const flat = L.map(holder, { crs: L.CRS.Simple, minZoom: -6, zoomSnap: 0.25, attributionControl: false, maxBounds: box, maxBoundsViscosity: 0.8 });
    const image = L.imageOverlay(pictureOf(p), box).addTo(flat);
    flat.fitBounds(box);
    flat.setMinZoom(flat.getZoom() - 0.5);
    // The flat view has no compass; the panoramas nearby and the way back are listed all the same.
    if (p.status === 'done') wayChips(holder, waysFrom(p), (q) => jumpTo(q, null), '');
    return {
      ready: new Promise((resolve) => image.once('load error', resolve)),
      hide: () => { holder.hidden = true; },
      show: () => { holder.hidden = false; flat.invalidateSize(); },
      destroy: () => { flat.remove(); holder.remove(); },
    };
  }

  // The uploaded photos side by side in sweep order, with a box wherever neighbouring
  // photos share nothing. Offered when photos could not all be joined, or when gaps in
  // the panorama were placed by estimate, so it is plain where more photos are needed.
  function showPhotos(p) {
    // A finished circle also has a gap from the last photo back to the first. A panorama
    // made from only some of the photos is not a circle, and has no such gap.
    const closed = p.status === 'done' && !p.partOnly && !p.notCircle;
    // A finished panorama that stops short of a circle can be carried on at either end.
    const open = p.status === 'done' && p.notCircle && !p.partOnly;
    // Photos that did not all join: more may be missing beyond either end as well.
    const loose = p.status === 'failed' && p.gaps.length > 1;
    const row = el('div', { className: 'photo-row' });
    // Each box is a button: it takes the missing photos and stitches the panorama again with them.
    const picker = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/heic,image/heif,image/tiff,.heic,.heif', multiple: true, hidden: true });
    // Photos chosen here wait in the line, dashed, until Restitch sends them: nothing is
    // uploaded or stitched before that. `spot` is the box that was clicked.
    const pending = [];      // { file, figure }
    let spot = null;
    let fit = () => {};
    let moved = () => {};
    picker.onchange = () => {
      const files = [...picker.files];
      picker.value = '';
      if (!files.length) return;
      const have = p.photoCount - (p.copies || 0);   // a photo held more than once counts once
      const room = MAX - have - pending.length;
      if (files.length > room) return alert(room > 0 ? `This panorama has ${have + pending.length} photos, so you can add at most ${room} more.` : `This panorama already has the maximum of ${MAX} photos.`);
      // Photos for the left end go after its box, in order; the rest go before the box clicked.
      let after = spot && spot.isConnected && spot === row.firstElementChild ? spot : null;
      for (const file of files) {
        const img = el('img', { alt: file.name, draggable: false });
        const x = el('button', { className: 'unpick', type: 'button', textContent: '×', title: `Take ${file.name} out again` });
        x.setAttribute('aria-label', `Take ${file.name} out again`);
        const figure = el('figure', { className: 'pending no-preview', title: 'Not stitched yet' }, img, x,
          el('figcaption', { title: file.name }, el('span', { textContent: file.name })));
        figure.dataset.name = file.name;
        const entry = { file, figure };
        x.onclick = () => { pending.splice(pending.indexOf(entry), 1); figure.remove(); moved(); fit(); };
        img.onload = () => { figure.classList.remove('no-preview'); fit(); };
        // A format this browser cannot show (HEIC outside Safari): the server makes a small JPEG.
        img.onerror = async () => {
          img.onerror = null;
          const form = new FormData();
          form.append('photo', file);
          const res = await fetch('/api/preview', { method: 'POST', body: form }).catch(() => null);
          if (res && res.ok) img.src = URL.createObjectURL(await res.blob());
        };
        img.src = URL.createObjectURL(file);
        if (after) { after.after(figure); after = figure; }
        else if (spot && spot.isConnected) spot.before(figure);
        else row.append(figure);
        pending.push(entry);
      }
      moved();
      fit();
    };
    const gap = () => {
      const b = el('button', { className: 'gap', type: 'button' }, el('strong', { textContent: 'Missing' }), el('span', { textContent: 'No overlap between these photos. Click to add the missing photo.' }));
      b.onclick = () => { spot = b; picker.click(); };
      return b;
    };
    // The box at an open end: more of the view can be added there.
    const more = (side) => {
      const b = el('button', { className: 'gap more', type: 'button' }, el('strong', { textContent: 'Add photos' }), el('span', { textContent: `Click to add photos that carry the view on to the ${side}.` }));
      b.onclick = () => { spot = b; picker.click(); };
      return b;
    };
    // A photo left out says so first; its name follows and may be cut short (hovering shows it).
    // The dot and the name stay together: where they do not fit, the caption ends after the word
    // before, with a space kept before the "…" (a no-break space, then a place the line may break).
    const captionOf = (n, name, out) => (out ? [`${n}. Not in the panorama\u00A0\u200B`, el('span', { className: 'cap-name', textContent: `· ${name}` })] : [`${n}. ${name}`]);
    const loading = [];
    let number = 0;
    if (open || loose) row.append(more('left'));
    p.gaps.forEach((group, i) => {
      if (i) row.append(gap());
      for (const photo of group) {
        const img = el('img', { src: photo.url, alt: photo.name, draggable: false });
        loading.push(new Promise((resolve) => { img.onload = img.onerror = resolve; }));
        const figure = el('figure', { className: photo.out ? 'out' : '', draggable: true, tabIndex: 0, title: 'Drag to where this photo belongs in the line (or Alt + left or right arrow)' },
          img, el('figcaption', { title: photo.name }, el('span', {}, ...captionOf(++number, photo.name, photo.out))));
        Object.assign(figure.dataset, { index: photo.index, name: photo.name, out: photo.out ? '1' : '' });
        row.append(figure);
      }
    });
    if (closed) row.append(gap());
    if (open || loose) row.append(more('right'));
    const gaps = p.gaps.length - (closed ? 0 : 1);

    // Putting the photos in order by hand: drag one to where it belongs, then stitch again.
    const figures = () => [...row.querySelectorAll('figure:not(.pending)')];
    const orderNow = () => figures().map((f) => Number(f.dataset.index));
    const orderAtFirst = orderNow().join();
    const restitch = el('button', { className: 'bar-btn restitch', type: 'button', textContent: 'Restitch' });
    const orderNote = el('span', { className: 'order-note' });
    moved = () => {
      figures().forEach((f, i) => { f.querySelector('figcaption span').replaceChildren(...captionOf(i + 1, f.dataset.name, f.dataset.out)); });
      const changed = orderNow().join() !== orderAtFirst;
      const n = pending.length;
      orderNote.textContent = n ? `${n} ${n === 1 ? 'photo' : 'photos'} added but not stitched yet.`
        : changed ? 'Order changed. Restitch to join the photos in this order.' : '';
      restitch.classList.toggle('ready', changed || n > 0);
    };
    let dragged = null;
    const unmark = () => row.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    // The photo or gap box under the pointer, and whether the pointer is in its right half.
    const under = (e) => {
      const target = e.target.closest('figure, .gap');
      if (!target || !row.contains(target) || target === dragged || target.classList.contains('more') || target.classList.contains('pending')) return null;
      const box = target.getBoundingClientRect();
      return { target, after: e.clientX > box.left + box.width / 2 };
    };
    row.addEventListener('dragstart', (e) => {
      dragged = e.target.closest('figure:not(.pending)');
      if (!dragged) return;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragged.dataset.name);
      requestAnimationFrame(() => dragged && dragged.classList.add('dragging'));
    });
    row.addEventListener('dragover', (e) => {
      if (!dragged) return;
      e.preventDefault();
      unmark();
      const spot = under(e);
      if (spot) spot.target.classList.add(spot.after ? 'drop-after' : 'drop-before');
    });
    row.addEventListener('drop', (e) => {
      if (!dragged) return;
      e.preventDefault();
      const spot = under(e);
      if (spot) spot.target[spot.after ? 'after' : 'before'](dragged);
      moved();
    });
    row.addEventListener('dragend', () => { if (dragged) dragged.classList.remove('dragging'); dragged = null; unmark(); });
    // Without a mouse: Alt + arrow moves the photo in focus one place along.
    row.addEventListener('keydown', (e) => {
      const figure = e.target.closest('figure');
      if (!figure || !e.altKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === 'ArrowLeft' ? figure.previousElementSibling : figure.nextElementSibling;
      if (!next) return;
      if (next.classList.contains('more') || next.classList.contains('pending')) return;   // the end boxes stay at the ends
      next[e.key === 'ArrowLeft' ? 'before' : 'after'](figure);
      figure.focus();
      moved();
    });
    restitch.onclick = async () => {
      const order = orderNow();
      const changed = order.join() !== orderAtFirst;
      const n = pending.length;
      const placed = (p.objects || []).length;
      const question = n
        ? `Add ${n === 1 ? 'this photo' : `these ${n} photos`} and stitch "${p.title || 'Untitled panorama'}" again?${placed ? ' Stitching again changes the panorama, so the objects placed in it will be removed.' : ''}`
        : `Stitch "${p.title || 'Untitled panorama'}" again${changed ? ' with the photos in this order' : ''}?${placed ? ' Objects placed in it may no longer sit where they were.' : ''}`;
      if (!await ask(question, 'Restitch')) return;
      restitch.disabled = true;
      if (n) {
        // New photos: they are uploaded now, and the stitcher finds where each belongs.
        const form = new FormData();
        pending.forEach(({ file }) => form.append('photos', file, file.name));
        restitch.textContent = 'Uploading…';
        try {
          saidAlready(await send('PATCH', `/api/panoramas/${p.id}`, form, el('i')));   // no progress bar here
        } catch (text) {
          restitch.disabled = false;
          restitch.textContent = 'Restitch';
          return alert(text);
        }
      } else {
        const res = await fetch(`/api/panoramas/${p.id}/restitch`, changed
          ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }) }
          : { method: 'POST' }).catch(() => null);
        if (!res || !res.ok) {
          restitch.disabled = false;
          return alert((res && (await res.json().catch(() => ({}))).error) || 'Could not start stitching. Is the server still running?');
        }
      }
      closeViewer();
      await refresh();
      markers.get(p.id)?.marker.openPopup();   // its popup shows the stitching
    };
    const holder = el('div', { className: 'photo-view' },
      el('p', { textContent: 'Your photos in order, left to right.' + (gaps ? ` ${gaps} ${gaps === 1 ? 'box marks a spot' : 'boxes mark spots'} where neighbouring photos share nothing.` : '')
        + (open ? ` This panorama covers about ${Math.round(p.view.haov)}° of a full circle. To take it all the way round, add photos at either end; each should overlap its neighbour by about a third. Added photos wait here, dashed, until you press Restitch.` : '')
        + (loose ? ' Photos may be missing beyond either end too. New photos can go in at any box: each one is placed by what it shows, not by the box it was added at.' : '')
        + (p.partOnly && p.status === 'done' ? ' The panorama is made from the photos that join up; the dimmed ones are not in it. Fill a gap to bring them in.' : '')
        + ' If a photo is in the wrong place, drag it to where it belongs.' }), row, el('div', { className: 'photo-actions' }, orderNote, restitch), picker);
    stage.append(holder);
    // Pick the photo height at which the whole sequence fits across the screen, so every
    // gap is in sight at once. Very long sequences stop shrinking and scroll sideways.
    fit = () => {
      const photos = [...row.querySelectorAll('img')], boxes = row.querySelectorAll('.gap').length;
      const shapes = photos.reduce((sum, img) => sum + (img.naturalWidth || 3) / (img.naturalHeight || 4), 0);
      const room = holder.clientWidth - 40 - 6 * (photos.length + boxes - 1) - 130 * boxes;
      const tallest = Math.max(120, holder.clientHeight - 150);
      row.style.height = `${Math.round(Math.max(140, Math.min(tallest, room / shapes)) + 32)}px`;
    };
    const ready = Promise.all(loading).then(fit);
    window.addEventListener('resize', fit);
    return {
      ready,
      hide: () => { holder.hidden = true; },
      show: () => { holder.hidden = false; fit(); },
      destroy: () => { window.removeEventListener('resize', fit); holder.remove(); },
    };
  }

  // slide: whether the white marker glides to the chosen button or is simply put there.
  function setMode(mode, slide = true) {
    for (const [name, button] of Object.entries(modeButtons)) button.setAttribute('aria-pressed', String(name === mode));
    const chosen = modeButtons[mode];
    const group = chosen.parentElement, thumb = group.querySelector('.thumb');
    group.classList.toggle('still', !slide);
    thumb.style.transform = `translateX(${chosen.offsetLeft}px) scaleX(${chosen.offsetWidth / 100})`;
    if (!slide) { thumb.getBoundingClientRect(); group.classList.remove('still'); }
    // Swap the view on the next frame, so the marker starts moving before the work of
    // building the new view holds up the page.
    const swap = () => {
      for (const [name, view] of Object.entries(views)) if (name !== mode) view.hide();
      if (views[mode]) views[mode].show();
      else views[mode] = { sphere: showSphere, flat: showFlat, photos: showPhotos }[mode](current);
    };
    if (slide) requestAnimationFrame(() => requestAnimationFrame(() => { if (!viewer.hidden) swap(); }));
    else swap();
  }

  // ---------- the panorama with proposals ----------
  const afterTools = document.getElementById('after-tools');
  const afterToggle = document.getElementById('after-toggle');
  const afterRedraw = document.getElementById('after-redraw');
  let drawTimer = null;

  function viewerNote(p) {
    if (p.status !== 'done') return 'These photos do not all overlap, so they could not be joined into one panorama.';
    if (showingAfter && p.afterUrl) return `${afterLine(p)} A drawing of what was voted for, not a photograph. Objects you placed are on the photo only.`;
    if (showingAfter && p.proposalsUrl) return afterLine(p);
    const base = describe(p).replace(/\.$/, '');
    if (p.drawing) return `${base}. ${p.drawing}…`;
    if (p.canDraw && p.after && !p.after.drawn && afterLine(p)) return `${base}. ${afterLine(p)}`;
    // The votes not being readable is passed over in silence, except to someone who just asked for a drawing.
    if (p.canDraw && p.drawAsked && p.after && p.after.why === 'votes-unavailable') return `${base}. The votes could not be read just now, so proposals were not drawn. Try again in a little while.`;
    if (p.canDraw && p.link && p.link.status !== 'linked' && p.link.why !== 'not-fitted' && notFittedLine(p)) return `${base}. ${notFittedLine(p)}`;
    return describe(p);
  }
  function afterControls(p) {
    const drawn = !!(p.afterUrl || p.proposalsUrl);
    const can = p.status === 'done' && (p.canDraw || drawn || p.canLink);
    afterTools.hidden = !can;
    if (!can) return;
    afterToggle.hidden = !drawn;
    afterToggle.setAttribute('aria-pressed', String(showingAfter && drawn));
    afterToggle.textContent = showingAfter && drawn ? 'Hide other proposals' : 'Show other proposals';
    // Your own proposals are the objects placed in a panorama that can be looked around in (layers.js).
    Layers.offer(p.view && p.view.type === 'sphere' && !linking && !(showingAfter && p.afterUrl));
    afterRedraw.hidden = !p.canDraw || !!linking;
    if (linking) afterToggle.hidden = true;
    afterRedraw.disabled = !!p.drawing;
    afterRedraw.textContent = p.drawing ? 'Drawing…' : p.after ? 'Redraw' : 'Draw proposals';
    afterRedraw.title = p.after && p.after.drawnAt ? `Last drawn ${day(p.after.drawnAt)}` : '';
    linkStart.hidden = !p.canLink;
    linkStart.disabled = !!p.drawing || !!linking;
    linkStart.textContent = p.link && p.link.status === 'linked' ? 'Link again' : 'Link to the map';
    document.getElementById('viewer-note').textContent = viewerNote(p);
  }
  // Build the open views again with the other picture, looking the same way.
  function swapPicture() {
    const mode = Object.keys(modeButtons).find((name) => modeButtons[name].getAttribute('aria-pressed') === 'true');
    const look = views.sphere && views.sphere.look ? views.sphere.look() : null;
    Object.values(views).forEach((view) => view.destroy());
    views = {};
    if (mode === 'sphere') views.sphere = showSphere(current, look);
    else setMode(mode, false);
    afterControls(current);
  }
  afterToggle.onclick = () => {
    showingAfter = !showingAfter;
    // Shapes are switched on and off in place; an older drawing is another picture to load.
    if (current.proposalsUrl && !current.afterUrl) {
      if (views.sphere && views.sphere.planner) views.sphere.planner.showProposals(showingAfter);
      afterControls(current);
    } else swapPicture();
  };
  // Ask for a new drawing, then watch until it is finished and show the result.
  async function watchDrawing(id) {
    clearTimeout(drawTimer);
    const list = await fetch('/api/panoramas').then((r) => r.json()).catch(() => null);
    const fresh = list && list.find((x) => x.id === id);
    if (!current || current.id !== id || viewer.hidden) return;
    if (fresh) Object.assign(current, fresh);
    if (!fresh || fresh.drawing) {
      afterControls(current);
      drawTimer = setTimeout(() => watchDrawing(id), 3000);
      return;
    }
    showingAfter = !!(current.afterUrl || current.proposalsUrl);
    swapPicture();
    linkResult(current);
    refresh();
  }
  afterRedraw.onclick = async () => {
    const p = current;
    afterRedraw.disabled = true;
    const res = await fetch(`/api/panoramas/${p.id}/redraw`, { method: 'POST' }).catch(() => null);
    if (!res || !res.ok) {
      const body = res ? await res.json().catch(() => ({})) : {};
      alert(body.error || 'Could not ask for a new drawing. Is the server still running?');
      afterRedraw.disabled = false;
      return;
    }
    Object.assign(p, await res.json());
    p.drawAsked = true;      // so the reason is given here if the drawing cannot be made
    afterControls(p);
    drawTimer = setTimeout(() => watchDrawing(p.id), 2000);
  };

  // ---------- linking by landmarks ----------
  // The same thing is clicked in the panorama and on a map, in either order. With where the
  // panorama stands, that says which way is north in it. One landmark far away is enough;
  // two or more may be nearer. Objects already placed in the panorama stay: they are kept
  // relative to the camera.
  const linkStart = document.getElementById('link-start');
  const linkPanel = document.getElementById('link-panel');
  const linkStep = document.getElementById('link-step');
  const linkMarks = document.getElementById('link-marks');
  const linkMapBox = document.getElementById('link-map');
  const linkSave = document.getElementById('link-save');
  const linkMore = document.getElementById('link-more');
  const linkAgain = document.getElementById('link-again');
  const linkStatus = document.getElementById('link-status');
  const MAX_LANDMARKS = 5;
  let linkWaiting = null;   // the id of a panorama whose link has been sent and is being worked out
  function say(text, kind = '', button = null) {
    linkStatus.hidden = !text;
    linkStatus.replaceChildren(el('span', { textContent: text || '' }), ...(button ? [button] : []));
    linkStatus.className = `link-status ${kind}`.trim();
  }
  // The message shown while a link is worked out, with the way to call it off.
  const LINKING = 'Linking this panorama to the map. This will take about a minute, you can close the panorama.';
  function sayLinking(p) {
    const stop = el('button', { className: 'bar-btn', type: 'button', textContent: 'Cancel link' });
    stop.onclick = async () => {
      stop.disabled = true;
      const res = await fetch(`/api/panoramas/${p.id}/link/cancel`, { method: 'POST' }).catch(() => null);
      const answer = res ? await res.json().catch(() => ({})) : {};
      if (!res || !res.ok) {
        // Too late: the link has been worked out. Whatever came of it is shown as usual.
        if (res && res.status === 409) return watchDrawing(p.id);
        stop.disabled = false;
        return say(answer.error || 'Could not cancel the link. Is the server still running?', 'bad');
      }
      clearTimeout(drawTimer);
      linkWaiting = null;
      forget((step) => step.kind === 'link' && step.id === p.id);   // called off, so there is nothing to undo
      Object.assign(p, answer.panorama);
      if (!answer.panorama.link) delete p.link;
      linkBegin(answer.landmarks);         // back to the marks, as they were sent
      refresh();
    };
    say(LINKING, '', stop);
  }
  // A landmark is a pair of points: one in the panorama (yaw, pitch) and one on the map (at).
  // It is whole once it has both. Landmarks are numbered in the order they were begun.
  const whole = (mark) => mark.yaw != null && !!mark.at;
  const begun = (mark) => mark.yaw != null || !!mark.at;
  const has = (mark, side) => (side === 'pano' ? mark.yaw != null : !!mark.at);
  // Which landmark a click on one side ('pano' or 'map') belongs to: an earlier one that
  // lacks that side (its point was taken off to be placed again); else the latest one,
  // while it is still being marked; else, once every pair is complete, a new one.
  // Nothing when there are already as many as can be marked.
  function markFor(side) {
    const marks = linking.marks, last = marks[marks.length - 1];
    const gap = marks.slice(0, -1).find((mark) => !has(mark, side));
    if (gap) return gap;
    if (!whole(last)) return last;
    if (marks.length >= MAX_LANDMARKS) {
      say(`${MAX_LANDMARKS} landmarks is the most. Click one and choose Delete to mark a different one.`, 'bad');
      return null;
    }
    marks.push({ yaw: null, at: null });
    return marks[marks.length - 1];
  }
  // Take every marker off and put them back, numbered as the landmarks now stand.
  function redrawMarks() {
    closeMenu();
    const pano = views.sphere && views.sphere.pano;
    if (pano && pano.isLoaded()) for (let n = 1; n <= MAX_LANDMARKS; n++) pano.removeHotSpot(`landmark-${n}`);
    linking.marks.forEach((mark, i) => {
      if (mark.pin) { mark.pin.remove(); mark.pin = null; }
      if (mark.yaw != null && linking.panoSpot) linking.panoSpot(i + 1, mark);
      if (mark.at && linking.mapPin) linking.mapPin(i + 1, mark);
    });
  }
  // The two choices that open above a marker when it is clicked without being dragged.
  let markMenu = null;
  function closeMenu() {
    if (!markMenu) return;
    if (markMenu.parentNode) markMenu.parentNode.style.zIndex = '';
    markMenu.remove();
    markMenu = null;
  }
  function openMenu(holder, mark, side) {
    closeMenu();
    const n = linking.marks.indexOf(mark) + 1;
    const again = el('button', { type: 'button', textContent: 'Place again', title: `Take this point of landmark ${n} off; the next click ${side === 'pano' ? 'in the panorama' : 'on the map'} places it` });
    const gone = el('button', { type: 'button', textContent: 'Delete', title: `Delete landmark ${n}, in the panorama and on the map` });
    again.onclick = () => {
      closeMenu();
      if (side === 'pano') {
        views.sphere.pano.removeHotSpot(`landmark-${n}`);
        Object.assign(mark, { yaw: null, pitch: null });
      } else {
        if (mark.pin) mark.pin.remove();
        Object.assign(mark, { pin: null, at: null });
      }
      say('');
      linkShow();
    };
    gone.onclick = () => {
      closeMenu();
      if (mark.pin) mark.pin.remove();
      mark.pin = null;
      linking.marks.splice(n - 1, 1);
      if (!linking.marks.length) linking.marks.push({ yaw: null, at: null });
      redrawMarks();
      say('');
      linkShow();
    };
    markMenu = el('div', { className: 'mark-menu' }, again, gone);
    // Presses on the choices are not for the map or the panorama underneath, nor a drag of the marker.
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click']) markMenu.addEventListener(type, (e) => e.stopPropagation());
    holder.append(markMenu);
    holder.style.zIndex = '20';
  }
  document.addEventListener('pointerdown', (e) => { if (markMenu && !markMenu.contains(e.target)) closeMenu(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && markMenu) { closeMenu(); e.stopPropagation(); } }, true);

  function linkShow() {
    linkPanel.hidden = !linking;
    linkMapBox.hidden = !linking;
    viewer.classList.toggle('linking', !!linking);
    modeFlat.disabled = modePhotos.disabled = !!linking;   // the landmark is marked in the Look around view
    if (!linking) return;
    const marks = linking.marks;
    const done = marks.filter(whole).length;
    // The landmark that still needs a point, if any: that is the one the words are about.
    const now = marks.find((mark) => !whole(mark)) || marks[marks.length - 1];
    const n = marks.indexOf(now) + 1;
    const full = marks.length >= MAX_LANDMARKS;
    linkStep.textContent = whole(now)
      ? `${done === 1 ? 'One landmark is' : `${done} landmarks are`} marked. ${full ? '' : 'Click again, in the panorama or on the map, to start another. '}Drag a marker to adjust it, or click it to place it again or delete it. Then choose Link to map. A single landmark needs to be at least 30 m away; closer ones need a second in a different direction.`
      : !begun(now)
        ? `${marks.length > 1 ? `Landmark ${n}. ` : ''}Find something you can see in the panorama and also find on the map: the corner of a building, a tower, the end of a bridge. Far away is best. Click it where it meets the ground, in the panorama and on the map, in either order.`
        : `Landmark ${n}: now click the same thing ${now.yaw != null ? 'on the map' : 'in the panorama. Drag to look around first'}.`;
    linkMarks.replaceChildren(
      el('span', { className: now.yaw != null ? 'done' : '', textContent: now.yaw != null ? '✓ Marked in the panorama' : '○ Not yet marked in the panorama' }), '   ',
      el('span', { className: now.at ? 'done' : '', textContent: now.at ? '✓ Marked on the map' : '○ Not yet marked on the map' }));
    // Every landmark that has been begun must have both its points before the link is sent.
    linkSave.disabled = !done || marks.some((mark) => begun(mark) && !whole(mark));
    linkMore.hidden = true;                // a click starts the next landmark; no button is needed
    // Which landmark a click on each side would mark, so the pointer can wear its colour.
    const nextOn = (side) => {
      const gap = marks.slice(0, -1).findIndex((mark) => !has(mark, side));
      const last = marks[marks.length - 1];
      return gap >= 0 ? gap + 1 : !whole(last) ? marks.length : marks.length < MAX_LANDMARKS ? marks.length + 1 : 'none';
    };
    document.getElementById('viewer-stage').dataset.next = nextOn('pano');
    linkMapBox.dataset.next = nextOn('map');
    linkAgain.hidden = !marks.some(begun);
    setTimeout(() => { if (linking && linking.map) (linking.map.resize || linking.map.invalidateSize).call(linking.map); if (views.sphere && views.sphere.pano) views.sphere.pano.resize(); }, 0);
  }
  // The linking map is drawn by MapLibre from OpenFreeMap's vector tiles: sharp at any
  // zoom, and it can be tilted to show buildings raised to their heights. It is loaded
  // the first time someone links. Where it cannot run (no WebGL), the flat Leaflet map
  // below takes its place.
  let maplibre = null;
  const AERIAL_512 = 'https://orthos.its.ny.gov/arcgis/services/wms/Latest/MapServer/WMSServer?service=WMS&request=GetMap&version=1.1.1&layers=0,1,2,3&styles=&format=image/jpeg&srs=EPSG:3857&width=512&height=512&bbox={bbox-epsg-3857}';
  // One button on the map. `press` is told to switch; `shown(on)` words the button.
  const mapButton = (words, press) => {
    const b = el('button', { className: 'ground-toggle', type: 'button' });
    const box = el('div', { className: 'maplibregl-ctrl' }, b);
    const shown = (on) => { b.textContent = words[on ? 1 : 0]; b.setAttribute('aria-pressed', String(on)); };
    b.addEventListener('click', press);
    return { onAdd: () => box, onRemove: () => box.remove(), shown };
  };
  async function linkMap() {
    const mine = linking;
    let m;
    try {
      maplibre = maplibre || await import('/vendor/maplibre/maplibre-gl.mjs');
      if (linking !== mine) return;          // linking was left while the map was loading
      m = new maplibre.Map({
        container: linkMapBox, style: 'https://tiles.openfreemap.org/styles/liberty',
        center: [current.lng, current.lat], zoom: 17, maxZoom: 21, maxPitch: 70,
        attributionControl: false,   // added below, so the photographs' credit can come and go
      });
    } catch (e) {
      if (linking === mine) linkMapFlat();
      return;
    }
    linking.map = m;
    const zoomer = new maplibre.NavigationControl({ visualizePitch: true });
    const pinAt = (at, element) => new maplibre.Marker({ element }).setLngLat([at.lng, at.lat]).addTo(m);
    pinAt(current, el('span', { className: 'link-here', title: 'This panorama\'s pin' }));

    // Tilted, buildings stand up; flat, they are outlines, so a corner can be clicked exactly.
    const tilted = () => m.getPitch() > 5;
    const raise = mapButton(['3D', 'Flat'], () => m.easeTo({ pitch: tilted() ? 0 : 55, duration: 600 }));
    let photo = false;   // opens on the street map
    const ground = mapButton(['Show aerial photos', 'Show street map'], () => {
      photo = !photo;
      dress();
    });
    let ready = false;
    // The photographs are credited only while they can be seen.
    let credit = null, credited = null;
    function dress() {
      if (credited !== photo) {
        if (credit) { m.removeControl(credit); m.removeControl(zoomer); }
        credit = new maplibre.AttributionControl({ compact: false, customAttribution: photo ? AERIAL_CREDIT : undefined });
        m.addControl(credit, 'bottom-right');
        m.addControl(zoomer, 'bottom-right');   // after the credit, so the credit keeps the bottom edge
        credited = photo;
      }
      raise.shown(tilted());
      ground.shown(photo);
      if (!ready) return;
      m.setPaintProperty('aerial', 'raster-opacity', photo ? 1 : 0);   // unseen but loading until asked for
      if (m.getLayer('building-3d')) m.setLayoutProperty('building-3d', 'visibility', tilted() ? 'visible' : 'none');
    }
    m.addControl(ground, 'top-right');
    m.addControl(raise, 'top-right');
    dress();
    m.on('load', () => {
      m.addSource('aerial', {
        type: 'raster', tiles: [AERIAL_512], tileSize: 512, maxzoom: 19,
      });
      // Under the raised buildings and the names, over everything else.
      m.addLayer({ id: 'aerial', type: 'raster', source: 'aerial', paint: { 'raster-opacity': 0, 'raster-fade-duration': 0 } }, m.getLayer('building-3d') ? 'building-3d' : undefined);
      ready = true;
      dress();
    });
    m.on('pitch', dress);
    // The style names a few icons its own icon sheet lacks; draw nothing for those.
    m.setMissingStyleImageResolver((id) => { if (!m.hasImage(id)) m.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) }); });

    // A spot on the side or roof of a raised building would land on the ground behind it.
    const onBuilding = (point) => {
      if (!tilted() || !m.getLayer('building-3d') || !m.queryRenderedFeatures(point, { layers: ['building-3d'] }).length) return false;
      say('That spot is on a raised building, so its place on the ground is not clear. Use where the landmark meets the ground, or press Flat and mark it from above.', 'bad');
      return true;
    };
    // Every marker has its own number and colour, the same in the panorama and on the map.
    // It can be dragged to a better spot until Link to map is pressed; a click on it
    // without a drag opens its two choices.
    const mapPin = linking.mapPin = (n, mark) => {
      const face = el('span', { className: `landmark-number mark-${n}`, textContent: String(n), title: 'Drag to adjust, or click for more', role: 'img', ariaLabel: `Landmark ${n} on the map` });
      const pin = mark.pin = new maplibre.Marker({ draggable: true, element: face }).setLngLat([mark.at.lng, mark.at.lat]).addTo(m);
      let down = null;
      face.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
      face.addEventListener('pointerup', (e) => {
        if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) <= 3) openMenu(face, mark, 'map');
        down = null;
      });
      pin.on('dragstart', closeMenu);
      pin.on('dragend', () => {
        const to = pin.getLngLat();
        if (onBuilding(m.project(to))) { pin.setLngLat([mark.at.lng, mark.at.lat]); return; }
        say('');
        mark.at = { lat: to.lat, lng: to.lng };
        linkShow();
      });
    };
    linking.marks.forEach((mark, i) => { if (mark.at && !mark.pin) mapPin(i + 1, mark); });   // marks handed back by a cancelled link
    m.on('click', (e) => {
      if (linking !== mine || e.originalEvent.target.closest('.landmark-number')) return;
      if (onBuilding(e.point)) return;
      say('');
      const mark = markFor('map');
      if (!mark) return;
      mark.at = { lat: e.lngLat.lat, lng: e.lngLat.lng };
      if (mark.pin) mark.pin.setLngLat([mark.at.lng, mark.at.lat]);
      else mapPin(linking.marks.indexOf(mark) + 1, mark);
      linkShow();
    });
  }
  function linkMapFlat() {
    const here = [current.lat, current.lng];
    const m = linking.map = L.map(linkMapBox, { zoomSnap: 0.5 }).setView(here, 18);
    groundToggle(m, L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxNativeZoom: 19, maxZoom: 22, attribution: '&copy; OpenStreetMap contributors' }).addTo(m), 'topright');
    L.circleMarker(here, { radius: 7, color: '#fff', weight: 2, fillColor: '#1e6fd9', fillOpacity: 1 }).addTo(m).bindTooltip('This panorama\'s pin');
    // A click beside a button, in the margin each keeps round itself, is not a click on the map.
    linkMapBox.querySelectorAll('.leaflet-top .leaflet-control').forEach((corner) => {
      L.DomEvent.disableClickPropagation(corner);
      L.DomEvent.disableScrollPropagation(corner);
    });
    const mapPin = linking.mapPin = (n, mark) => {
      mark.pin = L.marker(mark.at, { draggable: true, title: 'Drag to adjust, or click for more', icon: L.divIcon({ className: '', html: `<span class="landmark-number mark-${n}">${n}</span>`, iconSize: [24, 24], iconAnchor: [12, 12] }), alt: `Landmark ${n} on the map` }).addTo(m);
      mark.pin.on('dragstart', closeMenu);
      mark.pin.on('dragend', () => { const to = mark.pin.getLatLng(); mark.at = { lat: to.lat, lng: to.lng }; linkShow(); });
      mark.pin.on('click', () => openMenu(mark.pin.getElement().firstChild, mark, 'map'));
    };
    linking.marks.forEach((mark, i) => { if (mark.at && !mark.pin) mapPin(i + 1, mark); });
    m.on('click', (e) => {
      say('');
      const mark = markFor('map');
      if (!mark) return;
      mark.at = { lat: e.latlng.lat, lng: e.latlng.lng };
      if (mark.pin) mark.pin.setLatLng(mark.at);
      else mapPin(linking.marks.indexOf(mark) + 1, mark);
      linkShow();
    });
  }
  // A click, not a drag, in the panorama marks a landmark's direction. Each numbered spot
  // can then be dragged to a better place until Link to map is pressed, and a click on
  // it without a drag opens its two choices.
  function watchPanorama() {
    const { pano, holder } = views.sphere;
    const spot = (n, mark) => ({
      id: `landmark-${n}`, pitch: mark.pitch, yaw: mark.yaw, cssClass: `pnlm-hotspot landmark-spot mark-${n}`,
      createTooltipFunc: (div) => {
        div.append(String(n));
        div.title = 'Drag to adjust, or click for more';
        for (const type of ['mousedown', 'touchstart']) div.addEventListener(type, (e) => e.stopPropagation());
        div.addEventListener('pointerdown', (e) => {
          e.stopPropagation();           // the panorama is not to turn, nor take this for a new click
          if (e.target.closest('.mark-menu')) return;
          e.preventDefault();
          let frame = null, last = e, dragged = false;
          const place = () => {
            frame = null;
            const [pitch, yaw] = pano.mouseEventToCoords(last);
            if (!linking || !Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
            Object.assign(mark, { yaw, pitch });
            pano.removeHotSpot(`landmark-${n}`);
            pano.addHotSpot(spot(n, mark));
          };
          const move = (ev) => {
            if (!dragged && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) <= 3) return;
            if (!dragged) closeMenu();
            dragged = true;
            last = ev;
            if (!frame) frame = requestAnimationFrame(place);
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', (ev) => {
            window.removeEventListener('pointermove', move);
            if (frame) cancelAnimationFrame(frame);
            if (dragged) { last = ev; place(); linkShow(); } else if (linking) openMenu(div, mark, 'pano');
          }, { once: true });
        });
      },
    });
    const mine = linking;
    linking.panoSpot = (n, mark) => pano.addHotSpot(spot(n, mark));
    // Marks handed back by a cancelled link go back on, once the panorama is there to hold them.
    const putBack = () => { if (linking === mine) mine.marks.forEach((mark, i) => { if (mark.yaw != null) pano.addHotSpot(spot(i + 1, mark)); }); };
    if (pano.isLoaded()) putBack();
    else pano.on('load', putBack);
    let down = null;
    holder.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
    holder.addEventListener('pointerup', (e) => {
      const from = down;
      down = null;
      if (!linking || !from || Math.hypot(e.clientX - from[0], e.clientY - from[1]) > 6 || e.target.closest('.pnlm-hotspot')) return;
      const [pitch, yaw] = pano.mouseEventToCoords(e);
      if (!Number.isFinite(yaw)) return;
      say('');
      const mark = markFor('pano');
      if (!mark) return;
      const n = linking.marks.indexOf(mark) + 1;
      if (mark.yaw != null) pano.removeHotSpot(`landmark-${n}`);
      Object.assign(mark, { yaw, pitch });
      pano.addHotSpot(spot(n, mark));
      linkShow();
    });
  }
  function clearMarks() {
    linking.marks = [{ yaw: null, at: null }].concat(linking.marks.map((mark) => ({ pin: mark.pin })));   // so their pins are taken off
    redrawMarks();
    linking.marks = [{ yaw: null, at: null }];
  }
  // `restore`: landmarks handed back by a cancelled link ([{yaw, pitch, lat, lng}]), put back as they were.
  function linkBegin(restore) {
    say('');
    linking = { marks: Array.isArray(restore) && restore.length
      ? restore.map((l) => ({ yaw: l.yaw, pitch: l.pitch || 0, at: { lat: l.lat, lng: l.lng } }))
      : [{ yaw: null, at: null }] };
    showingAfter = false;
    const look = views.sphere && views.sphere.look ? views.sphere.look() : null;
    Object.values(views).forEach((view) => view.destroy());
    views = {};
    linkShow();                            // the map takes its place beside the panorama before either is built
    setMode('sphere', false);              // builds the view without the planner; marks the button
    if (look) views.sphere.pano.lookAt(look.pitch, look.yaw, look.hfov, false);
    watchPanorama();
    linkMap();
    afterControls(current);
    linkShow();
  }
  function linkEnd() {
    if (!linking) return;
    closeMenu();
    if (linking.map) linking.map.remove();
    linking = null;
    linkShow();
    if (current && !viewer.hidden) swapPicture();   // back to the panorama with its planner
  }
  linkStart.onclick = () => linkBegin();
  document.getElementById('link-cancel').onclick = linkEnd;
  linkAgain.onclick = () => { clearMarks(); linkShow(); };
  linkMore.onclick = () => { linking.marks.push({ yaw: null, at: null }); linkShow(); };
  linkSave.onclick = async () => {
    const p = current;
    const landmarks = linking.marks.map((mark, i) => ({ mark, n: i + 1 })).filter(({ mark }) => whole(mark)).map(({ mark, n }) => ({ n, yaw: mark.yaw, pitch: mark.pitch, lat: mark.at.lat, lng: mark.at.lng }));
    linkSave.disabled = true;
    const res = await fetch(`/api/panoramas/${p.id}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ landmarks }) }).catch(() => null);
    if (!res || !res.ok) {
      const answer = res ? await res.json().catch(() => ({})) : {};
      linkSave.disabled = false;
      say(answer.error || 'Could not link the panorama. Is the server still running?', 'bad');
      return;
    }
    Object.assign(p, await res.json());
    did(linkedStep(p, landmarks));
    linkEnd();
    linkWaiting = p.id;
    sayLinking(p);
    afterControls(p);
    refresh();                             // the pin's popup follows the linking too
    drawTimer = setTimeout(() => watchDrawing(p.id), 2000);
  };
  // What to say in the panorama once the server has finished with a link that was sent.
  function linkResult(p) {
    if (linkWaiting !== p.id) return;
    linkWaiting = null;
    if (p.link && p.link.status === 'linked') {
      const drawn = p.afterUrl || p.proposalsUrl ? ' The proposals voted for here are now drawn on it.' : p.after && !p.after.drawn && afterLine(p) ? ` ${afterLine(p)}` : '';
      say(`Link successful!${drawn}`, 'ok');
    } else {
      say('The panorama could not be linked. Your landmarks are saved; try Link to the map again.', 'bad');
    }
  }

  // ---------- opening and closing with a bloom ----------
  // The panorama grows out of its preview in the popup and shrinks back into it on
  // closing. What moves is a copy of the small preview image laid over the page; it
  // also covers the moment the full panorama takes to load, then fades away.
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const BLOOM_MS = 460;
  let opening = 0;     // counts opens, so one that is closed while loading does not appear later
  let origin = null;   // the preview image the open panorama grew from
  let bloom = null;    // the copy currently on screen, if any
  const boxOf = (node) => {
    const r = node.getBoundingClientRect();
    return { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` };
  };
  function fly(from, to, ms) {
    if (bloom) bloom.remove();
    const node = bloom = el('img', { className: 'viewer-bloom', src: origin.currentSrc || origin.src, alt: '' });
    document.body.append(node);
    Object.assign(node.style, to);
    const move = node.animate([from, to], { duration: ms, easing: 'cubic-bezier(0.3, 0, 0.2, 1)' });
    return { node, moved: move.finished.catch(() => {}) };
  }
  const fadeAway = (node, ms) => node.animate({ opacity: [1, 0] }, { duration: ms, fill: 'forwards' }).finished
    .catch(() => {}).then(() => { node.remove(); if (bloom === node) bloom = null; });

  // The view is already loaded when this runs, so nothing competes with the animation:
  // the preview grows, and over its second half melts into the live view beneath it.
  function bloomOpen() {
    if (!origin || !origin.isConnected || calm.matches || !origin.animate) return;
    const { node } = fly({ ...boxOf(origin), borderRadius: '6px' }, { ...boxOf(stage), borderRadius: '0px' }, BLOOM_MS);
    node.animate({ opacity: [1, 1, 0] }, { duration: BLOOM_MS, easing: 'ease-in', fill: 'forwards' }).finished
      .catch(() => {}).then(() => { node.remove(); if (bloom === node) bloom = null; });
    viewer.animate({ opacity: [0, 0.6, 1] }, { duration: BLOOM_MS * 0.7 });
  }
  function bloomClose(stageBox) {
    if (!origin || !origin.isConnected || calm.matches || !origin.animate) return;
    const { node, moved } = fly({ ...stageBox, borderRadius: '0px' }, { ...boxOf(origin), borderRadius: '6px' }, 280);
    moved.then(() => fadeAway(node, 120));
  }

  // `start`: 'photos' opens on the Photos view, where the panorama has one.
  async function openViewer(p, from = null, start = null) {
    const turn = ++opening;
    current = p;
    origin = from;
    returnFocus = document.activeElement;
    document.getElementById('viewer-title').replaceChildren(...TitleEdit.make({ name: () => p.title || '', save: (name) => rename(p, name) }));
    // Whether others' proposals are showing is kept from the last panorama looked at
    // (as layers.js keeps whether yours are); one that has none drawn shows the photo.
    const beingLinked = !!p.drawing && p.link && p.link.headingFrom === 'tap' && p.link.status !== 'linked';
    if (beingLinked && p.canCancelLink) sayLinking(p);
    else say(beingLinked ? LINKING : '');
    if (beingLinked) linkWaiting = p.id;
    document.getElementById('viewer-note').textContent = viewerNote(p);
    afterControls(p);
    if (p.drawing) drawTimer = setTimeout(() => watchDrawing(p.id), 2000);
    // Build the view in place but out of sight, and show it only once it has loaded.
    viewer.classList.add('preparing');
    viewer.hidden = false;
    // Photos that would not stitch have no panorama to show, only the photos themselves.
    const stitched = p.status === 'done';
    modeSphere.hidden = modeFlat.hidden = !stitched;
    modePhotos.hidden = !p.gaps;
    const mode = !stitched || (start === 'photos' && p.gaps) ? 'photos' : p.view.type === 'sphere' ? 'sphere' : 'flat';
    setMode(mode, false);
    arriving = null;
    await Promise.race([views[mode].ready, new Promise((resolve) => setTimeout(resolve, 15000))]);
    // One more frame, so the loaded picture is actually drawn before it is revealed.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (turn !== opening || viewer.hidden) return;   // closed, or opened again, meanwhile
    viewer.classList.remove('preparing');
    bloomOpen();
    document.getElementById('viewer-close').focus();
  }

  function closeViewer() {
    if (viewer.hidden) return;
    opening++;
    clearTimeout(drawTimer);
    if (linking) { if (linking.map) linking.map.remove(); linking = null; linkShow(); }
    linkWaiting = null;
    say('');
    const preparing = viewer.classList.contains('preparing');
    viewer.classList.remove('preparing');
    const stageBox = boxOf(stage);
    Object.values(views).forEach((view) => view.destroy());
    views = {};
    ProposalList.close();
    viewer.hidden = true;
    if (!preparing) bloomClose(stageBox);
    origin = null;
    if (returnFocus) returnFocus.focus();
  }

  modeSphere.onclick = () => setMode('sphere');
  modeFlat.onclick = () => setMode('flat');
  modePhotos.onclick = () => setMode('photos');
  document.getElementById('viewer-close').onclick = closeViewer;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeViewer(); });

  refresh();
})();
