/* CityEdit panorama map — client. */
(async function () {
  const config = await (await fetch('/api/config')).json();
  const MAX = config.maxPhotos;
  const b = config.bounds;
  const bounds = L.latLngBounds([b.south, b.west], [b.north, b.east]);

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
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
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
    popup.on('add', () => openPopups.add(popup));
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
  let pollTimer = null;

  function describe(p) {
    if (p.method === 'single') return 'Single photo';
    const n = (p.assumedJoins || []).length;
    const base = `Stitched from ${p.photoCount} photos`;
    return n ? `${base}. ${n} ${n === 1 ? 'join' : 'joins'} had no overlap and ${n === 1 ? 'was' : 'were'} placed by estimate.` : base;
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
      preview.onclick = open.onclick = () => openViewer(p);
      const placed = (p.objects || []).length;
      const note = el('p', { className: 'meta', textContent: describe(p) });
      if (placed) note.append(el('br'), `${placed} ${placed === 1 ? 'object' : 'objects'} placed`);
      box.append(preview);
      // Panoramas stitched before timing was recorded have no duration to show.
      if (p.stitchSeconds > 0) box.append(el('p', { className: 'took', textContent: `Stitched in ${duration(p.stitchSeconds)}` }));
      box.append(note, el('div', { className: 'row' }, el('div', { className: 'actions' }, remove, edit), open));
    } else if (p.status === 'failed') {
      box.append(
        el('p', { className: 'error', textContent: 'These photos could not be stitched.' }),
        el('p', { className: 'meta', textContent: p.error || '' }),
        el('p', { className: 'meta', textContent: 'Try again with more overlap between neighbouring photos.' }),
        el('div', { className: 'row' }, el('div', { className: 'actions' }, remove, edit)));
    } else {
      box.append(el('p', {}, el('span', { className: 'spinner' }), p.stage || 'Working'),
        el('p', { className: 'meta', textContent: `${p.photoCount} ${p.photoCount === 1 ? 'photo' : 'photos'} uploaded. This pin updates when the panorama is ready.` }));
    }
    return box;
  }

  function render(list) {
    const seen = new Set();
    for (const p of list) {
      seen.add(p.id);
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

  function uploadForm(latlng) {
    const title = el('input', { type: 'text', maxLength: 80, placeholder: 'e.g. Washington Square, north side' });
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
      el('p', { className: 'guidance' },
        'Stand in one spot and turn to the right, keeping the camera level steady. Overlap each photo with the last by about a third. The more photos, the more accurate the panorama. More info ',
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
    if (!bounds.contains(e.latlng)) return;
    const marker = steady(L.marker(e.latlng, { icon: pinIcon('draft'), interactive: false })).addTo(map);
    const popup = fitOnPage(L.popup({ closeOnClick: false, autoClose: false, autoPan: false, offset: [0, -10], minWidth: 300 }).setLatLng(e.latlng));
    draft = { marker, popup };
    popup.setContent(uploadForm(e.latlng)).openOn(map);
    popup.on('remove', () => { if (draft && draft.popup === popup) discardDraft(); });
  });

  // ---------- viewer ----------

  const viewer = document.getElementById('viewer');
  const stage = document.getElementById('viewer-stage');
  const modeSphere = document.getElementById('mode-sphere');
  const modeFlat = document.getElementById('mode-flat');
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
    L.imageOverlay(p.panoUrl, box).addTo(flat);
    flat.fitBounds(box);
    flat.setMinZoom(flat.getZoom() - 0.5);
    return {
      hide: () => { holder.hidden = true; },
      show: () => { holder.hidden = false; flat.invalidateSize(); },
      destroy: () => { flat.remove(); holder.remove(); },
    };
  }

  // slide: whether the white marker glides to the chosen button or is simply put there.
  function setMode(mode, slide = true) {
    modeSphere.setAttribute('aria-pressed', String(mode === 'sphere'));
    modeFlat.setAttribute('aria-pressed', String(mode === 'flat'));
    const chosen = mode === 'sphere' ? modeSphere : modeFlat;
    const group = chosen.parentElement, thumb = group.querySelector('.thumb');
    group.classList.toggle('still', !slide);
    thumb.style.transform = `translateX(${chosen.offsetLeft}px) scaleX(${chosen.offsetWidth / 100})`;
    if (!slide) { thumb.getBoundingClientRect(); group.classList.remove('still'); }
    // Swap the view on the next frame, so the marker starts moving before the work of
    // building the new view holds up the page.
    const swap = () => {
      for (const [name, view] of Object.entries(views)) if (name !== mode) view.hide();
      if (views[mode]) views[mode].show();
      else views[mode] = mode === 'sphere' ? showSphere(current) : showFlat(current);
    };
    if (slide) requestAnimationFrame(() => requestAnimationFrame(() => { if (!viewer.hidden) swap(); }));
    else swap();
  }

  function openViewer(p) {
    current = p;
    returnFocus = document.activeElement;
    document.getElementById('viewer-title').textContent = p.title || 'Untitled panorama';
    document.getElementById('viewer-note').textContent = describe(p);
    viewer.hidden = false;
    setMode(p.view.type === 'sphere' ? 'sphere' : 'flat', false);
    document.getElementById('viewer-close').focus();
  }

  function closeViewer() {
    if (viewer.hidden) return;
    Object.values(views).forEach((view) => view.destroy());
    views = {};
    viewer.hidden = true;
    if (returnFocus) returnFocus.focus();
  }

  modeSphere.onclick = () => setMode('sphere');
  modeFlat.onclick = () => setMode('flat');
  document.getElementById('viewer-close').onclick = closeViewer;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeViewer(); });

  refresh();
})();
