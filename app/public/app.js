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

  const map = L.map('map', {
    maxBounds: bounds, maxBoundsViscosity: 1, minZoom: 10, zoomControl: false,
    doubleClickZoom: false,     // two quick clicks no longer zoom in
    // Scroll zoom is handled by smoothWheelZoom below, which glides to any zoom level,
    // so Leaflet's own stepped version is off and zoom levels are not snapped to a grid.
    scrollWheelZoom: false, zoomSnap: 0,
  })
    .setView([40.7306, -73.9866], 12);
  L.control.zoom({ position: 'bottomright' }).addTo(map);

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
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(map);

  // Leaflet rounds positions to whole pixels in three places: where the map's origin
  // is, where each sheet of tiles goes, and where each pin goes. During a continuous
  // zoom the three round differently from frame to frame, so pins wobbled by a pixel
  // or two against the streets. These overrides keep the exact positions instead.
  tiles._setZoomTransform = function (level, center, zoom) {
    const scale = this._map.getZoomScale(zoom, level.zoom);
    L.DomUtil.setTransform(level.el, level.origin.multiplyBy(scale).subtract(this._map._getNewPixelOrigin(center, zoom)), scale);
  };
  const exactOrigin = function (center, zoom) {
    return this.project(center, zoom)._subtract(this.getSize()._divideBy(2))._add(this._getMapPanePos());
  };
  // For every pin: place it at its exact spot, not the nearest whole pixel.
  const steady = (marker) => {
    marker.update = function () {
      if (this._icon && this._map) this._setPos(this._map.project(this._latlng)._subtract(this._map.getPixelOrigin()));   // latLngToLayerPoint would round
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

  const pinIcon = (state) => L.divIcon({ className: '', html: `<div class="pin ${state}"></div>`, iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -10] });
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };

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
    return n ? `${base}. ${n} ${n === 1 ? 'join' : 'joins'} had no overlap and ${n === 1 ? 'was' : 'were'} placed by estimate. Add more overlapping photos there for a more accurate panorama.` : base;
  }

  // The uploaded photos in order, with a marked gap wherever neighbours share nothing.
  // closed: the last photo also fails to meet the first (a full circle with gaps).
  function gapStrip(p, closed) {
    const strip = el('div', { className: 'gap-strip' });
    const gap = () => el('span', { className: 'gap', title: 'No overlap here: photos are needed between these two' }, 'gap');
    p.gaps.forEach((group, i) => {
      if (i) strip.append(gap());
      strip.append(el('span', { className: 'run' }, ...group.map((photo) => el('img', { src: photo.url, alt: photo.name, title: photo.name, loading: 'lazy' }))));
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

  function card(p, popup) {
    const title = p.title || 'Untitled panorama';
    const box = el('div', { className: 'card' }, el('h3', { textContent: title }));
    guardClicks(box);
    const edit = el('button', { className: 'btn quiet plain', type: 'button', textContent: 'Edit' });
    edit.onclick = () => {
      popup.setContent(editForm(p, popup));
      popup.getElement().querySelector('input[type="text"]').focus();
    };
    const remove = el('button', { className: 'btn quiet', type: 'button', textContent: 'Delete' });
    remove.onclick = async () => {
      if (!confirm(`Delete "${title}" and its photos?`)) return;
      const res = await fetch(`/api/panoramas/${p.id}`, { method: 'DELETE' });
      if (!res.ok) return alert((await res.json()).error);
      refresh();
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
      const skipped = skippedLines(p);
      if (skipped.length) {
        note.append(el('details', { className: 'skipped' }, el('summary', { textContent: 'Photos left out' }),
          ...skipped.map((line) => el('div', { textContent: line }))));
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
        box.append(el('details', { className: 'meta gaps-note' },
          el('summary', { textContent: 'Show where photos are missing' }), gapStrip(p, true),
          el('span', { textContent: 'Open the panorama and choose Photos to see these full size.' })));
      }
      box.append(el('div', { className: 'row' }, el('div', { className: 'actions' }, remove, edit), open));
    } else if (p.status === 'failed' && p.gaps) {
      // Some photos joined up but not all: show them in order with the gaps between.
      const joined = Math.max(...p.gaps.map((group) => group.length));
      const startOver = el('button', { className: 'btn quiet', type: 'button', textContent: 'Start over' });
      startOver.onclick = async () => {
        if (!confirm(`Discard these ${p.photoCount} photos and start again at this spot?`)) return;
        const res = await fetch(`/api/panoramas/${p.id}`, { method: 'DELETE' });
        if (!res.ok) return alert((await res.json()).error);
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
          ' This pin updates when the panorama is ready.'));
    }
    return box;
  }

  function render(list) {
    const seen = new Set();
    readyAt.clear();
    for (const p of list) {
      seen.add(p.id);
      if (p.readyAt) readyAt.set(p.id, p.readyAt);
      const entry = markers.get(p.id);
      const signature = `${p.status}|${p.stage}|${p.title}|${p.rev}`;
      if (entry && entry.signature === signature) continue;
      const wasOpen = entry && entry.marker.isPopupOpen();
      if (entry) entry.marker.remove();
      const marker = steady(L.marker([p.lat, p.lng], { icon: pinIcon(p.status), title: p.title || 'Panorama', keyboard: true })).addTo(map);
      marker.bindPopup('', { closeButton: true, minWidth: 300, autoPan: false });
      fitOnPage(marker.getPopup());
      // Rebuild on every open so a half-finished edit never lingers.
      marker.on('popupopen', (e) => e.popup.setContent(card(p, e.popup)));
      markers.set(p.id, { marker, signature });
      if (wasOpen) marker.openPopup();
    }
    for (const [id, entry] of markers) {
      if (!seen.has(id)) {
        entry.marker.remove();
        markers.delete(id);
      }
    }
    const ready = list.filter((p) => p.status === 'done').length;
    const working = list.filter((p) => p.status === 'queued' || p.status === 'stitching').length;
    document.getElementById('count').textContent =
      `${ready} ${ready === 1 ? 'panorama' : 'panoramas'}` + (working ? ` · ${working} stitching` : '');
    clearTimeout(pollTimer);
    if (working) pollTimer = setTimeout(refresh, 2000);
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
    const input = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/heic,image/heif,image/tiff,.heic,.heif', multiple: true });
    const drop = el('label', { className: 'drop' }, input,
      el('strong', { textContent: 'Choose photos or drop them here' }), el('small', { textContent: hint }));
    const thumbs = el('ul', { className: 'thumbs' });
    const sync = () => {
      thumbs.replaceChildren(...files.map((file, i) => {
        const img = el('img', { alt: file.name });
        img.src = URL.createObjectURL(file);
        img.onload = () => URL.revokeObjectURL(img.src);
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
  function send(method, url, body, bar) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url);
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
  function uploadForm(latlng, name = '') {
    const title = el('input', { type: 'text', maxLength: 80, value: name || '', placeholder: 'e.g. Washington Square, north side' });
    const tally = el('span', { className: 'tally' });
    const submit = el('button', { className: 'btn', type: 'submit', textContent: 'Upload', disabled: true });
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
        draft.popup.update();
      },
    });
    const form = el('form', { className: 'card' },
      el('h3', { textContent: 'Add new panorama here' }),
      el('p', { className: 'meta', textContent: 'Drag the grey pin to adjust location.' }),
      el('p', { className: 'guidance' },
        'For best results, stand in one spot and turn to the right, keeping the camera level. Overlap each photo with the last by about a third. More info ',
        cameraGuide(), '.'),
      el('label', { className: 'field' }, el('span', { textContent: 'Name (optional)' }), title),
      picker.drop, picker.thumbs, el('div', { className: 'row' }, tally, submit), progress, message);
    guardClicks(form);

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
        discardDraft();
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
    const room = MAX - p.photoCount;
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
        tally.textContent = files.length ? `${p.photoCount + files.length} of ${MAX}${over ? ' — too many' : ''}` : '';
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
      ? [el('div', { className: 'field' }, el('span', { textContent: `Add more photos (${p.photoCount} so far)` }), picker.drop), picker.thumbs]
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
        await send('PATCH', `/api/panoramas/${p.id}`, body, bar);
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

  function discardDraft() {
    if (!draft) return;
    const d = draft;
    draft = null;
    d.marker.remove();
    d.popup.remove();
  }

  // A click on the map while a popup is showing (a panorama's card or the new-panorama
  // form) only closes it. A new pin is offered only when nothing was open. Leaflet closes
  // a pin's popup just before it reports the click, so whether one was open is noted at
  // 'preclick', which comes first.
  let popupWasOpen = false;
  map.on('preclick', () => { popupWasOpen = !!draft || !!(map._popup && map._popup.isOpen()); });
  map.on('click', (e) => {
    discardDraft();
    map.closePopup();
    if (popupWasOpen) { popupWasOpen = false; return; }
    if (!inCity(e.latlng)) return outsideCity();
    offerPin(e.latlng);
  });

  // Say briefly, in the top bar, why a click outside the city did nothing.
  const hintLine = document.getElementById('hint');
  const hintText = hintLine.textContent;
  let hintTimer = null;
  function outsideCity() {
    hintLine.textContent = 'Pins can only go inside New York City.';
    hintLine.classList.add('warn');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hintLine.textContent = hintText; hintLine.classList.remove('warn'); }, 3000);
  }

  // Put the new-panorama pin and its form at a spot on the map.
  function offerPin(latlng, name = '') {
    discardDraft();
    map.closePopup();
    clearTimeout(hintTimer);
    hintLine.textContent = hintText;
    hintLine.classList.remove('warn');
    // The form reads this spot when it uploads, so moving the pin moves the panorama.
    const spot = L.latLng(latlng.lat, latlng.lng);
    const marker = steady(L.marker(spot, { icon: pinIcon('draft'), draggable: true, autoPan: true, keyboard: false, title: 'Drag to move this pin' })).addTo(map);
    const popup = fitOnPage(L.popup({ closeOnClick: false, autoClose: false, autoPan: false, offset: [0, -10], minWidth: 300, className: 'draft-popup' }).setLatLng(spot));
    draft = { marker, popup };
    popup.setContent(uploadForm(spot, name)).openOn(map);
    popup.on('remove', () => { if (draft && draft.popup === popup) discardDraft(); });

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
  let returnFocus = null;

  function showSphere(p) {
    const holder = el('div');
    stage.append(holder);
    // Without stored geometry, treat the image as a full-circle strip.
    const v = p.view.type === 'sphere' ? p.view : { haov: 360, vaov: Math.min(180, (360 * p.height) / p.width), voffset: 0 };
    const full = v.haov >= 359.5;
    // Widest view that still fits inside the panorama's height, so no background shows.
    const fit = () => {
      const aspect = stage.clientWidth / Math.max(1, stage.clientHeight);
      const widest = (2 * Math.atan(Math.tan((v.vaov * Math.PI) / 360) * aspect) * 180) / Math.PI;
      return Math.max(30, Math.min(100, v.haov, widest * 0.97));
    };
    const options = {
      type: 'equirectangular', panorama: p.panoUrl, autoLoad: true, showFullscreenCtrl: false,
      keyboardZoom: false,   // the viewer zooms on Shift and Ctrl, which fires on shortcuts like Cmd+Shift+4
      doubleClickZoom: false, // two quick clicks, common when placing or selecting objects, used to zoom in
      haov: v.haov, vaov: v.vaov, vOffset: v.voffset, pitch: v.voffset,
      minPitch: v.voffset - v.vaov / 2, maxPitch: v.voffset + v.vaov / 2,
      hfov: fit(), maxHfov: fit(), minHfov: 20, backgroundColor: [0.05, 0.07, 0.08],
    };
    if (!full) Object.assign(options, { minYaw: -v.haov / 2, maxYaw: v.haov / 2 });
    const pano = pannellum.viewer(holder, options);
    const onResize = () => pano.setHfovBounds([20, fit()]);
    window.addEventListener('resize', onResize);
    // Placing objects needs to know where the horizon is, which only stitched panoramas record.
    const planner = p.view.type === 'sphere' ? Planner.attach({
      holder, pano, view: { ...v, horizon: p.horizon }, ground: p.ground || null, objects: p.objects || [],
      onChange: (objects) => {
        p.objects = objects;
        fetch(`/api/panoramas/${p.id}/objects`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ objects }) })
          .then((res) => { if (!res.ok) throw new Error(); })
          .catch(() => alert('Could not save the placed objects. Is the server still running?'));
      },
    }) : null;
    window.__planner = planner;   // handle for automated tests
    return {
      ready: new Promise((resolve) => { pano.on('load', resolve); pano.on('error', resolve); }),
      hide: () => { holder.hidden = true; },
      // The window may have been resized while this view was hidden.
      show: () => { holder.hidden = false; pano.resize(); onResize(); },
      destroy: () => { window.removeEventListener('resize', onResize); if (planner) planner.destroy(); pano.destroy(); holder.remove(); },
    };
  }

  function showFlat(p) {
    const holder = el('div');
    stage.append(holder);
    const box = [[0, 0], [p.height, p.width]];
    const flat = L.map(holder, { crs: L.CRS.Simple, minZoom: -6, zoomSnap: 0.25, attributionControl: false, maxBounds: box, maxBoundsViscosity: 0.8 });
    const image = L.imageOverlay(p.panoUrl, box).addTo(flat);
    flat.fitBounds(box);
    flat.setMinZoom(flat.getZoom() - 0.5);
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
    const closed = p.status === 'done';   // a finished circle also has a gap from the last photo back to the first
    const row = el('div', { className: 'photo-row' });
    const gap = () => el('div', { className: 'gap' }, el('strong', { textContent: 'Missing' }), el('span', { textContent: 'No overlap between these photos. Take more here.' }));
    const loading = [];
    let number = 0;
    p.gaps.forEach((group, i) => {
      if (i) row.append(gap());
      for (const photo of group) {
        const img = el('img', { src: photo.url, alt: photo.name });
        loading.push(new Promise((resolve) => { img.onload = img.onerror = resolve; }));
        row.append(el('figure', {}, img, el('figcaption', { textContent: `${++number}. ${photo.name}` })));
      }
    });
    if (closed) row.append(gap());
    const gaps = p.gaps.length - (closed ? 0 : 1);
    const holder = el('div', { className: 'photo-view' },
      el('p', { textContent: `Your photos in order, left to right. ${gaps} ${gaps === 1 ? 'box marks a spot' : 'boxes mark spots'} where neighbouring photos share nothing.` }), row);
    stage.append(holder);
    // Pick the photo height at which the whole sequence fits across the screen, so every
    // gap is in sight at once. Very long sequences stop shrinking and scroll sideways.
    const fit = () => {
      const photos = [...row.querySelectorAll('img')], boxes = row.querySelectorAll('.gap').length;
      const shapes = photos.reduce((sum, img) => sum + (img.naturalWidth || 3) / (img.naturalHeight || 4), 0);
      const room = holder.clientWidth - 40 - 6 * (photos.length + boxes - 1) - 130 * boxes;
      const tallest = Math.max(120, holder.clientHeight - 90);
      row.style.height = `${Math.round(Math.max(140, Math.min(tallest, room / shapes)) + 23)}px`;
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

  async function openViewer(p, from = null) {
    const turn = ++opening;
    current = p;
    origin = from;
    returnFocus = document.activeElement;
    document.getElementById('viewer-title').textContent = p.title || 'Untitled panorama';
    const note = document.getElementById('viewer-note');
    note.textContent = p.status === 'done' ? describe(p) : 'These photos do not all overlap, so they could not be joined into one panorama.';
    // Build the view in place but out of sight, and show it only once it has loaded.
    viewer.classList.add('preparing');
    viewer.hidden = false;
    // Photos that would not stitch have no panorama to show, only the photos themselves.
    const stitched = p.status === 'done';
    modeSphere.hidden = modeFlat.hidden = !stitched;
    modePhotos.hidden = !p.gaps;
    const mode = !stitched ? 'photos' : p.view.type === 'sphere' ? 'sphere' : 'flat';
    setMode(mode, false);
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
    const preparing = viewer.classList.contains('preparing');
    viewer.classList.remove('preparing');
    const stageBox = boxOf(stage);
    Object.values(views).forEach((view) => view.destroy());
    views = {};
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
