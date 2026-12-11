// CityEdit panorama map — local prototype server.
// Serves the map UI, accepts photo uploads for a map point, and stitches them:
// control points are found by pipeline/match.py and the panorama is aligned, rendered
// and blended with Hugin's command-line tools by pipeline/build.py.

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HUGIN = process.env.HUGIN || path.join(ROOT, 'tools/Hugin');
const PYTHON = process.env.PYTHON || 'python3';
const DEPTH_MODEL = process.env.DEPTH_MODEL || path.join(ROOT, 'tools/models/depth_anything_v2_small.onnx');
// Optional: names what is in the picture, so objects can replace trees, bushes and benches.
const SEGMENT_MODEL = process.env.SEGMENT_MODEL || path.join(ROOT, 'tools/models/segformer_b2_ade.onnx');
const DATA = path.join(__dirname, 'data');
const INCOMING = path.join(DATA, '_incoming');
const INDEX = path.join(DATA, 'panoramas.json');
const PORT = Number(process.env.PORT) || 4321;

const MAX_PHOTOS = 20;
const MAX_PANO_WIDTH = 12000;
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.tif', '.tiff']);
// Generous box around the five boroughs; the UI restricts clicks to the same area.
const NYC = { south: 40.45, north: 40.95, west: -74.3, east: -73.65 };

fs.mkdirSync(INCOMING, { recursive: true });

// ---------- store ----------

let panoramas = [];
try {
  panoramas = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
} catch {
  panoramas = [];
}
let saving = Promise.resolve();
function save() {
  const body = JSON.stringify(panoramas, null, 2);
  saving = saving.then(async () => {
    await fsp.writeFile(INDEX + '.tmp', body);
    await fsp.rename(INDEX + '.tmp', INDEX);
  });
  return saving;
}
function update(p, fields) {
  Object.assign(p, fields);
  return save();
}
const dirOf = (id) => path.join(DATA, id);

// ---------- helpers ----------

function exec(cmd, args, { timeoutMs = 10 * 60 * 1000, onLine } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const feed = (chunk) => {
      const text = chunk.toString();
      out += text;
      if (onLine) text.split(/[\r\n]+/).filter(Boolean).forEach(onLine);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: out + String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

const lastLine = (text) =>
  text.split(/[\r\n]+/).map((s) => s.trim()).filter((s) => s && !/^\[[|. ]*\]$/.test(s)).pop() || '';

async function imageSize(file) {
  const { out } = await exec('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file]);
  const w = Number(/pixelWidth: (\d+)/.exec(out)?.[1]);
  const h = Number(/pixelHeight: (\d+)/.exec(out)?.[1]);
  return { width: w, height: h };
}

// Copy the stitched result into place, capped to a size browsers can texture.
async function publish(p, source, view) {
  const dir = dirOf(p.id);
  const pano = path.join(dir, 'pano.jpg');
  await fsp.copyFile(source, pano);
  await exec(PYTHON, [path.join(__dirname, 'pipeline', 'upright.py'), pano]);
  let size = await imageSize(pano);
  if (size.width > MAX_PANO_WIDTH) {
    await exec('sips', ['--resampleWidth', String(MAX_PANO_WIDTH), pano]);
    size = await imageSize(pano);
  }
  await exec('sips', ['--resampleHeight', '240', pano, '--out', path.join(dir, 'thumb.jpg')]);
  // A 2:1 image with no other information is a full sphere.
  if (!view && Math.abs(size.width / size.height - 2) < 0.02) {
    view = { type: 'sphere', haov: 360, vaov: 180, voffset: 0 };
  }
  return { ...size, view: view || { type: 'flat' } };
}

// ---------- stitching ----------

async function stitchWithHugin(p) {
  const dir = dirOf(p.id);
  const work = path.join(dir, 'work');
  await fsp.rm(work, { recursive: true, force: true });
  await fsp.mkdir(work, { recursive: true });
  const pipeline = path.join(__dirname, 'pipeline');
  const match = await exec(PYTHON, [path.join(pipeline, 'match.py'), path.join(dir, 'originals'), work]);
  if (match.code !== 0) return { ok: false, reason: lastLine(match.out) };
  const build = await exec(PYTHON, [path.join(pipeline, 'build.py'), work, HUGIN], {
    onLine: (line) => {
      if (/^rendering/.test(line)) update(p, { stage: 'Rendering' });
      if (/^blending/.test(line)) update(p, { stage: 'Blending' });
    },
  });
  if (build.code !== 0) return { ok: false, reason: lastLine(build.out) };
  const meta = JSON.parse(await fsp.readFile(path.join(work, 'pano.json'), 'utf8'));

  // Terrain map for placing objects. Optional: without the model, or if this step
  // fails, the viewer falls back to a flat ground plane.
  let ground = null;
  if (fs.existsSync(DEPTH_MODEL)) {
    await update(p, { stage: 'Mapping the ground' });
    const labels = fs.existsSync(SEGMENT_MODEL) ? [`--segment=${SEGMENT_MODEL}`] : [];
    const depth = await exec(PYTHON, [path.join(pipeline, 'depth.py'), work, DEPTH_MODEL, ...labels]);
    if (depth.code === 0) {
      const { width, height, tMin, tMax, cameraHeight, replaceable } = JSON.parse(await fsp.readFile(path.join(work, 'ground.json'), 'utf8'));
      await fsp.copyFile(path.join(work, 'ground.png'), path.join(dir, 'ground.png'));
      ground = { width, height, tMin, tMax, cameraHeight, replaceable: !!replaceable };
    } else {
      console.warn(`Ground mapping failed for ${p.id}: ${lastLine(depth.out)}`);
    }
  }
  return { ok: true, output: path.join(work, 'pano.jpg'), meta, ground };
}

async function stitch(p, started) {
  // Recorded together with 'done', so the popup that announces the panorama has it.
  const took = () => ({ stitchSeconds: Math.round((Date.now() - started) / 100) / 10 });
  const originals = path.join(dirOf(p.id), 'originals');
  const photos = (await fsp.readdir(originals)).sort().map((f) => path.join(originals, f));

  if (photos.length === 1) {
    const result = await publish(p, photos[0]);
    return update(p, { status: 'done', stage: null, method: 'single', ...result, ...took() });
  }

  await update(p, { status: 'stitching', stage: 'Matching photos' });
  const hugin = await stitchWithHugin(p);
  if (!hugin.ok) {
    return update(p, { status: 'failed', stage: null, error: hugin.reason || 'The photos could not be stitched.' });
  }
  const { mode, haov, vaov, voffset, assumedJoins, horizon } = hugin.meta;
  const result = await publish(p, hugin.output, { type: 'sphere', haov, vaov, voffset });
  // The work folder holds full-size copies of every photo; only the result is kept.
  await fsp.rm(path.join(dirOf(p.id), 'work'), { recursive: true, force: true });
  return update(p, { status: 'done', stage: null, method: 'hugin', mode, assumedJoins, horizon, ground: hugin.ground, ...result, ...took() });
}

// One job at a time: matching and blending both use every core.
const queue = [];
let busy = false;
async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const id = queue.shift();
    const p = panoramas.find((x) => x.id === id);
    if (!p) continue;
    try {
      // How long the whole job took, from the first step to the finished panorama.
      await stitch(p, Date.now());
    } catch (err) {
      console.error(err);
      await update(p, { status: 'failed', stage: null, error: 'Unexpected error while stitching.' });
    }
  }
  busy = false;
}
function enqueue(id) {
  queue.push(id);
  pump();
}

// ---------- http ----------

const app = express();

const upload = multer({
  dest: INCOMING,
  limits: { files: MAX_PHOTOS, fileSize: 60 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_EXT.has(path.extname(file.originalname).toLowerCase())),
});

// Write photos into <id>/originals as 01.jpg, 02.jpg ... in shooting order and
// return their original names in that order. Shooting order matters to the
// stitcher; camera filenames preserve it. HEIC is converted to JPEG on the way in.
async function storePhotos(id, entries) {
  const originals = path.join(dirOf(id), 'originals');
  await fsp.mkdir(originals, { recursive: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const [i, entry] of entries.entries()) {
    const ext = (path.extname(entry.path) || path.extname(entry.name)).toLowerCase();
    const base = path.join(originals, String(i + 1).padStart(2, '0'));
    if (ext === '.heic' || ext === '.heif') {
      await exec('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', entry.path, '--out', base + '.jpg']);
      await fsp.rm(entry.path, { force: true });
    } else {
      await fsp.rename(entry.path, base + (ext === '.jpeg' ? '.jpg' : ext));
    }
  }
  return entries.map((e) => e.name);
}

const publicView = ({ photoNames, ...p }) => ({
  ...p,
  panoUrl: p.status === 'done' ? `/files/${p.id}/pano.jpg?v=${p.rev || 1}` : null,
  thumbUrl: p.status === 'done' ? `/files/${p.id}/thumb.jpg?v=${p.rev || 1}` : null,
  ground: p.status === 'done' && p.ground ? { ...p.ground, url: `/files/${p.id}/ground.png?v=${p.rev || 1}` } : null,
});

app.get('/api/config', (req, res) => res.json({ bounds: NYC, maxPhotos: MAX_PHOTOS }));

app.get('/api/panoramas', (req, res) => res.json(panoramas.map(publicView)));

app.post('/api/panoramas', upload.array('photos', MAX_PHOTOS), async (req, res) => {
  const files = req.files || [];
  const cleanup = () => Promise.all(files.map((f) => fsp.rm(f.path, { force: true })));
  const lat = Number(req.body.lat);
  const lng = Number(req.body.lng);
  const inNyc = lat >= NYC.south && lat <= NYC.north && lng >= NYC.west && lng <= NYC.east;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inNyc) {
    await cleanup();
    return res.status(400).json({ error: 'Pick a point inside New York City.' });
  }
  if (files.length < 1) {
    await cleanup();
    return res.status(400).json({ error: `Add between 1 and ${MAX_PHOTOS} photos (JPEG, PNG, HEIC or TIFF).` });
  }

  const id = crypto.randomUUID().slice(0, 8);
  const photoNames = await storePhotos(id, files.map((f) => ({ path: f.path, name: f.originalname })));

  const p = {
    id,
    lat,
    lng,
    title: String(req.body.title || '').trim().slice(0, 80),
    photoCount: files.length,
    photoNames,
    rev: 1,
    createdAt: new Date().toISOString(),
    status: 'queued',
    stage: 'Waiting to stitch',
  };
  panoramas.push(p);
  await save();
  enqueue(id);
  res.status(201).json(publicView(p));
});

// Rename a panorama and/or add more photos to it. New photos trigger a re-stitch
// of the whole set; a rename alone does not.
app.patch('/api/panoramas/:id', upload.array('photos', MAX_PHOTOS), async (req, res) => {
  const files = req.files || [];
  const cleanup = () => Promise.all(files.map((f) => fsp.rm(f.path, { force: true })));
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) {
    await cleanup();
    return res.status(404).json({ error: 'Not found.' });
  }
  if (p.status === 'queued' || p.status === 'stitching') {
    await cleanup();
    return res.status(409).json({ error: 'Wait for stitching to finish first.' });
  }
  if (p.photoCount + files.length > MAX_PHOTOS) {
    await cleanup();
    const room = MAX_PHOTOS - p.photoCount;
    return res.status(400).json({
      error: room > 0
        ? `This panorama has ${p.photoCount} photos, so you can add at most ${room} more.`
        : `This panorama already has the maximum of ${MAX_PHOTOS} photos.`,
    });
  }

  if (typeof req.body.title === 'string') p.title = req.body.title.trim().slice(0, 80);

  if (files.length) {
    // Merge with the existing photos and renumber the whole set in shooting order.
    const dir = dirOf(p.id);
    const previous = path.join(dir, 'originals_previous');
    await fsp.rm(previous, { recursive: true, force: true });
    await fsp.rename(path.join(dir, 'originals'), previous);
    const existing = (await fsp.readdir(previous)).sort();
    const entries = existing.map((f, i) => ({ path: path.join(previous, f), name: (p.photoNames || [])[i] || f }));
    entries.push(...files.map((f) => ({ path: f.path, name: f.originalname })));
    p.photoNames = await storePhotos(p.id, entries);
    await fsp.rm(previous, { recursive: true, force: true });
    // Placed objects are tied to the old panorama's geometry, so they go too.
    for (const key of ['method', 'mode', 'assumedJoins', 'horizon', 'ground', 'error', 'view', 'width', 'height', 'objects']) delete p[key];
    Object.assign(p, { photoCount: entries.length, status: 'queued', stage: 'Waiting to stitch', rev: (p.rev || 1) + 1 });
    await save();
    enqueue(p.id);
  } else {
    await save();
  }
  res.json(publicView(p));
});

// Stitch a panorama again from the photos it already has, for example after the
// stitching pipeline has changed. Placed objects are kept.
app.post('/api/panoramas/:id/restitch', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status === 'queued' || p.status === 'stitching') return res.status(409).json({ error: 'Already stitching.' });
  for (const key of ['method', 'mode', 'assumedJoins', 'horizon', 'ground', 'error', 'view', 'width', 'height']) delete p[key];
  Object.assign(p, { status: 'queued', stage: 'Waiting to stitch', rev: (p.rev || 1) + 1 });
  await save();
  enqueue(p.id);
  res.json(publicView(p));
});

// Replace the objects placed on the ground of a panorama. Positions are metres on the
// ground plane relative to the camera; the catalogue of types lives in the client.
app.put('/api/panoramas/:id/objects', express.json({ limit: '200kb' }), async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const list = req.body && req.body.objects;
  const valid = Array.isArray(list) && list.length <= 300 && list.every((o) =>
    o && typeof o.id === 'string' && o.id.length <= 20 && /^[a-z-]{1,40}$/.test(o.type) &&
    [o.x, o.z, o.rot].every(Number.isFinite) && Math.abs(o.x) <= 300 && Math.abs(o.z) <= 300 &&
    (o.y === undefined || (Number.isFinite(o.y) && Math.abs(o.y) <= 100)) &&
    (o.k === undefined || (Number.isFinite(o.k) && o.k >= 0.05 && o.k <= 20)) &&
    (o.len === undefined || (Number.isFinite(o.len) && o.len >= 0.1 && o.len <= 10)));
  if (!valid) return res.status(400).json({ error: 'Invalid objects.' });
  p.objects = list.map(({ id, type, x, y, z, rot, k, len }) => ({ id, type, x, y, z, rot, k, len }));
  await save();
  res.json({ ok: true, count: p.objects.length });
});

app.delete('/api/panoramas/:id', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status === 'stitching') return res.status(409).json({ error: 'Wait for stitching to finish first.' });
  panoramas = panoramas.filter((x) => x !== p);
  await save();
  await fsp.rm(dirOf(p.id), { recursive: true, force: true });
  res.json({ ok: true });
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
        ? `Upload at most ${MAX_PHOTOS} photos.`
        : err.code === 'LIMIT_FILE_SIZE'
          ? 'Each photo must be under 60 MB.'
          : 'Upload failed.';
    return res.status(400).json({ error: message });
  }
  next(err);
});

app.use('/files', express.static(DATA, { maxAge: '1h' }));
app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet/dist')));
app.use('/vendor/pannellum', express.static(path.join(__dirname, 'node_modules/pannellum/build')));
app.use(express.static(path.join(__dirname, 'public')));

// Jobs interrupted by a restart go back in the queue.
for (const p of panoramas) {
  if (p.status === 'queued' || p.status === 'stitching') {
    p.status = 'queued';
    p.stage = 'Waiting to stitch';
    enqueue(p.id);
  }
}

app.listen(PORT, '127.0.0.1', () => {
  console.log(`CityEdit panorama map: http://localhost:${PORT}`);
  if (!fs.existsSync(DEPTH_MODEL)) console.warn(`Depth model not found at ${DEPTH_MODEL}. Objects will be placed on a flat plane; see README.md.`);
  if (!fs.existsSync(HUGIN)) console.warn(`Hugin not found at ${HUGIN}. Stitching will fail until it is installed; see README.md.`);
});
