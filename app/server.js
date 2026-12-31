// CityEdit panorama map — local prototype server.
// Serves the map UI, accepts photo uploads for a map point, and stitches them:
// pipeline/match.py works out the order of the photos, leaves out any that would not
// help, and finds control points; pipeline/build.py aligns, renders and blends the
// panorama with Hugin's command-line tools; pipeline/pose.py says where the panorama
// stands and which way is north in it, from what the phone recorded with the photos.

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HUGIN = process.env.HUGIN || path.join(ROOT, 'tools/Hugin');
const PYTHON = process.env.PYTHON || 'python3';
const DEPTH_MODEL = process.env.DEPTH_MODEL || path.join(ROOT, 'tools/models/depth_anything_v2_small.onnx');
// Optional: names what is in the picture, so objects can replace trees, bushes and benches.
const SEGMENT_MODEL = process.env.SEGMENT_MODEL || path.join(ROOT, 'tools/models/segformer_b2_ade.onnx');
// Optional: draws proposals into a panorama (pipeline/render_scene.py). Not yet run by
// the server; the path is checked at start-up so a missing copy is known early.
const BLENDER = process.env.BLENDER || '/Applications/Blender.app/Contents/MacOS/Blender';
// Where the votes are read from when proposals are drawn on a panorama: the address of
// the Exit 12N votes API, or a saved copy of its submissions (a .json file).
// Exit 12N's votes, through its public front address (exit12n: 70-deploy-the-prototype/50-shield-the-api/
// production-endpoint.json). The run.app address behind it answers only that front, with 403 for anyone else.
const VOTES = process.env.VOTES || 'https://exit12n-api-shield.eric-72c.workers.dev/api';
const DATA = path.join(__dirname, 'data');
const INCOMING = path.join(DATA, '_incoming');
const INDEX = path.join(DATA, 'panoramas.json');
const PORT = Number(process.env.PORT) || 4321;

const MAX_PHOTOS = 30;
// Photos sent without a pin (they say themselves where they were taken) may be for
// several panoramas at once, so one such upload can hold more than one panorama's worth.
const MAX_BULK = 120;
// Photos taken within this many metres of each other belong to one panorama.
const SAME_SPOT_M = 60;
const MAX_PANO_WIDTH = 12000;
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.tif', '.tiff']);
// Generous box around the five boroughs: how far the map can be moved.
const NYC = { south: 40.45, north: 40.95, west: -74.3, east: -73.65 };
// The city limits themselves, as outlines of [lng, lat] points (see the file for the
// source). Pins are only accepted inside them; the UI applies the same test.
const LIMITS = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'nyc-limits.json'), 'utf8')).polygons;
// Is the point inside the outline? Counts how many edges a line running east from the
// point crosses: an odd number means inside.
function insideOutline(lng, lat, outline) {
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [xi, yi] = outline[i], [xj, yj] = outline[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const inCity = (lat, lng) => LIMITS.some((outline) => insideOutline(lng, lat, outline));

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

function exec(cmd, args, { timeoutMs = 10 * 60 * 1000, onLine, onStart } = {}) {
  return new Promise((resolve) => {
    // With onStart the program gets a group of its own, so it can be stopped together with
    // whatever it started (after.py starts Blender); onStart is handed the way to stop it.
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: !!onStart });
    if (onStart) onStart(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } });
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

// The ground maps (ground-map.js): made when a panorama is stitched, and made again on request.
const groundMap = require('./ground-map')({ exec, python: PYTHON, pipeline: path.join(__dirname, 'pipeline'), depthModel: DEPTH_MODEL, segmentModel: SEGMENT_MODEL });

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

// ---------- time estimates ----------

// How long each step takes on a typical laptop, in seconds, before this machine's own
// record is taken into account: matching grows with the photos uploaded, rendering
// and blending with the photos actually used, and mapping the ground is about fixed.
const STEPS = ['match', 'build', 'ground'];
const baseline = (photos, used) => ({
  match: 6.3 * photos,
  build: 3.6 * used,
  ground: fs.existsSync(DEPTH_MODEL) ? 14 : 0,
});
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// Expected seconds per step for a job. Each baseline figure is scaled by how recent
// jobs on this machine compared with it, so the estimate learns the machine's speed.
function expected(photos, used) {
  const base = baseline(photos, used);
  const recent = panoramas.filter((x) => x.timing).slice(-8);
  for (const step of STEPS) {
    const ratios = recent
      .map((x) => x.timing[step] / baseline(x.photoCount, x.photosUsed || x.photoCount)[step])
      .filter((r) => Number.isFinite(r) && r > 0);
    if (ratios.length) base[step] *= median(ratios);
  }
  return base;
}

// The job being stitched: which step it is on, when that step began and, once
// matching has finished, how many photos it is using.
let running = null; // { id, step, since, used, share }
function enter(step, used) {
  if (running) Object.assign(running, { step, since: Date.now(), share: 0 }, used ? { used } : {});
}

function secondsLeft(p) {
  if (p.photoCount < 2) return 0;
  const active = running && running.id === p.id ? running : null;
  const plan = expected(p.photoCount, (active && active.used) || p.photoCount);
  if (!active) return STEPS.reduce((sum, step) => sum + plan[step], 0);
  const at = STEPS.indexOf(active.step);
  const spent = (Date.now() - active.since) / 1000;
  // Matching reports what share of its work is done, which says how fast this job is
  // really going. Early on that is noisy, so it is phased in against the plan.
  let whole = plan[active.step];
  if (active.share > 0.02) {
    const trust = Math.min(active.share / 0.3, 1);
    whole = trust * ((active.shareAt - active.since) / 1000 / active.share) + (1 - trust) * whole;
  }
  // A step that overruns its estimate is treated as nearly finished.
  const current = Math.max(whole - spent, 2);
  return STEPS.slice(at + 1).reduce((sum, step) => sum + plan[step], current);
}

// When a queued or stitching panorama should be ready, as a timestamp. One job runs
// at a time, so jobs ahead in the queue are counted too.
function readyAt(p) {
  if (p.status !== 'queued' && p.status !== 'stitching') return null;
  const ahead = [];
  if (running && running.id !== p.id) ahead.push(running.id);
  if (!(running && running.id === p.id)) {
    const place = queue.indexOf(p.id);
    ahead.push(...queue.slice(0, place < 0 ? queue.length : place));
  }
  const jobs = ahead.map((id) => panoramas.find((x) => x.id === id)).filter(Boolean).concat(p);
  return Math.round(Date.now() + 1000 * jobs.reduce((sum, job) => sum + secondsLeft(job), 0));
}

// ---------- stitching ----------

const FULL_CIRCLE = 359.5;   // degrees across; anything less is not a whole circle
async function stitchWithHugin(p) {
  const dir = dirOf(p.id);
  const work = path.join(dir, 'work');
  await fsp.rm(work, { recursive: true, force: true });
  await fsp.rm(path.join(dir, 'small'), { recursive: true, force: true });   // small copies of photos that may since have changed
  await fsp.mkdir(work, { recursive: true });
  const pipeline = path.join(__dirname, 'pipeline');
  const timing = {};
  let began = Date.now();
  const lap = (step) => {
    timing[step] = Math.round((Date.now() - began) / 100) / 10;
    began = Date.now();
  };
  enter('match');
  const partial = p.partial ? ['--partial'] : [];
  // The order a person put the photos in (Photos view), as upload numbers from 1.
  if (Array.isArray(p.order) && p.order.length > 1) partial.push(`--order=${p.order.map((i) => i + 1).join(',')}`);
  // Each step can be stopped part-way, for a panorama deleted while it is being stitched.
  const match = await exec(PYTHON, [path.join(pipeline, 'match.py'), path.join(dir, 'originals'), work, ...partial], {
    onStart: (stop) => { if (running) running.stop = stop; },
    onLine: (line) => {
      const m = /^progress ([\d.]+) ([\d.]+)/.exec(line);
      // Measured from the last report, so the figure does not drift between reports.
      if (m && running) Object.assign(running, { share: Number(m[1]) / Number(m[2]), shareAt: Date.now() });
    },
  });
  if (running && running.cancelled) return { ok: false, reason: 'Deleted while it was being stitched.' };
  if (match.code !== 0) {
    // The matcher leaves a note of the groups it found when the photos do not all join up.
    const gaps = await fsp.readFile(path.join(work, 'gaps.json'), 'utf8').then(JSON.parse).catch(() => null);
    return { ok: false, reason: lastLine(match.out), groups: gaps && gaps.groups };
  }
  lap('match');
  enter('build', Number(/using (\d+) of \d+ photos/.exec(match.out)?.[1]) || p.photoCount);
  const build = await exec(PYTHON, [path.join(pipeline, 'build.py'), work, HUGIN], {
    onStart: (stop) => { if (running) running.stop = stop; },
    onLine: (line) => {
      if (/^rendering/.test(line)) update(p, { stage: 'Rendering' });
      if (/^blending/.test(line)) update(p, { stage: 'Blending' });
    },
  });
  if (running && running.cancelled) return { ok: false, reason: 'Deleted while it was being stitched.' };
  if (build.code !== 0) return { ok: false, reason: lastLine(build.out) };
  lap('build');
  const meta = JSON.parse(await fsp.readFile(path.join(work, 'pano.json'), 'utf8'));

  // Where the panorama stands and which way is north in it. Optional: when this step
  // fails the panorama is simply not linked to the map.
  let pose = null;
  const pin = { lat: p.lat, lng: p.lng };   // the pin may be moved while the rest runs
  const posed = await exec(PYTHON, [path.join(pipeline, 'pose.py'), work, `--pin=${pin.lat},${pin.lng}`], { onStart: (stop) => { if (running) running.stop = stop; } });
  if (running && running.cancelled) return { ok: false, reason: 'Deleted while it was being stitched.' };
  if (posed.code === 0) {
    pose = await fsp.readFile(path.join(work, 'pose.json'), 'utf8').then(JSON.parse).catch(() => null);
  } else {
    console.warn(`Pose failed for ${p.id}: ${lastLine(posed.out)}`);
  }

  // Terrain map for placing objects. Optional: without the model, or if this step
  // fails, the viewer falls back to a flat ground plane.
  let ground = null;
  if (groundMap.can()) {
    enter('ground');
    await update(p, { stage: 'Mapping the ground' });
    const made = await groundMap.make(work, dir, { onStart: (stop) => { if (running) running.stop = stop; } });
    if (running && running.cancelled) return { ok: false, reason: 'Deleted while it was being stitched.' };
    if (made.error) console.warn(`Ground mapping failed for ${p.id}: ${lastLine(made.error)}`);
    else ground = made;
    lap('ground');
  }
  // When only some of the photos made the panorama, the matcher notes every group it found.
  const apart = await fsp.readFile(path.join(work, 'gaps.json'), 'utf8').then(JSON.parse).catch(() => null);
  return { ok: true, output: path.join(work, 'pano.jpg'), meta, ground, pose, pin, timing, groups: apart && apart.groups };
}

// ---------- proposals drawn on the panorama ----------

// Fit the panorama's pose to the survey and draw the voted proposals on it
// (pipeline/after.py). Returns the pose as it now stands and a note of what was drawn.
// The pose holds where the photos were taken, so it is handed over in a private
// folder outside the served data, never written beside the panorama.
// What a drawing of proposals leaves beside a panorama: the shapes the viewer draws, a
// note of what they are, and (only when Blender rendering is asked for) a picture.
const AFTER_FILES = ['after.jpg', 'after.json', 'proposals.json'];
// AFTER_RENDER=1 also has Blender render the proposals onto a copy of the panorama
// (after.jpg). The viewer does not use it: it draws the shapes itself.
const AFTER_RENDER = !!process.env.AFTER_RENDER;
async function drawAfter(p, pose) {
  const dir = dirOf(p.id);
  // A panorama whose photos give no heading can still be tried: its skyline may say which way it faces.
  const noHeading = pose && pose.status === 'unlinked' && pose.position && ['no-heading', 'headings-disagree'].includes(pose.why);
  if (!pose || !(['approximate', 'linked'].includes(pose.status) || (noHeading && fs.existsSync(DEPTH_MODEL)))) return { pose, after: null };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'panorama-after-'));
  try {
    const poseFile = path.join(tmp, 'pose.json');
    await fsp.writeFile(poseFile, JSON.stringify(pose));
    const run = await exec(PYTHON, [path.join(__dirname, 'pipeline', 'after.py'), path.join(dir, 'pano.jpg'), poseFile, dir,
      `--votes=${VOTES}`, `--blender=${BLENDER}`, `--work=${tmp}`, `--depth=${DEPTH_MODEL}`, ...(AFTER_RENDER ? ['--render'] : [])], {
      timeoutMs: 40 * 60 * 1000,
      onStart: (stop) => drawers.set(p.id, stop),
      onLine: (line) => {
        const m = /^stage (.+)/.exec(line);
        if (m) update(p, p.status === 'done' ? { drawing: m[1] } : { stage: m[1] });
      },
    });
    const fitted = await fsp.readFile(poseFile, 'utf8').then(JSON.parse).catch(() => pose);
    const note = await fsp.readFile(path.join(dir, 'after.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (run.code === 0 && note) {
      const { drawn, why, drawnAt, objects, zones, tally, votesFrom, report, shapes } = note;
      const simplified = (report || []).filter((r) => r.drawnAs === 'simplified' || r.drawnAs === 'not drawn').length;
      return { pose: fitted, after: { drawn: !!drawn, shapes: !!shapes, why, drawnAt, objects, zones, tally, votesFrom, simplified } };
    }
    // Nothing from an earlier drawing may stay beside a pose that no longer backs it.
    for (const f of AFTER_FILES) await fsp.rm(path.join(dir, f), { force: true });
    if (run.code === 3) return { pose: fitted, after: null };
    if (AFTER_RENDER && !fs.existsSync(BLENDER)) return { pose: fitted, after: { drawn: false, why: 'no-blender' } };
    if (run.code !== 4 && run.code !== null) console.warn(`Drawing proposals failed for ${p.id}: ${lastLine(run.out)}`);   // null: it was stopped
    return { pose: fitted, after: { drawn: false, why: run.code === 4 ? 'votes-unavailable' : 'failed' } };
  } finally {
    drawers.delete(p.id);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}
// The drawings under way, by panorama, each as the way to stop it at once.
const drawers = new Map();
const jobs = new Map();      // the redraw under way for a panorama, as a promise of its end
const stopDrawing = (p) => { const stop = drawers.get(p.id); if (stop) stop(); };
const waitingToDraw = (p) => queue.some((job) => job.redraw && job.id === p.id);

// Draw the proposals again on a finished panorama, from the votes as they stand now.
async function redraw(p) {
  if (!canPlace(p.pose)) { delete p.linkUndo; return update(p, { drawing: null }); }
  await update(p, { drawing: p.drawing || 'Finding its place' });
  const given = p.pose;
  try {
    const { pose, after } = await drawAfter(p, given);
    if (p.pose !== given) {
      // The pose was replaced meanwhile (the pin moved, or a link was sent or cancelled), so
      // this drawing is of a place no longer claimed. Whoever replaced it may have queued
      // another; if not, a panorama that had a drawing before gets one made again.
      if (!waitingToDraw(p)) {
        const had = !!(p.after && p.after.drawn);
        for (const f of AFTER_FILES) await fsp.rm(path.join(dirOf(p.id), f), { force: true });
        const again = had && canPlace(p.pose);
        await update(p, { after: null, drawing: again ? 'Finding its place' : null, rev: (p.rev || 1) + 1 });
        if (again) enqueue({ id: p.id, redraw: true });
      }
      return;
    }
    delete p.linkUndo;   // a link that has been worked out can no longer be cancelled
    await update(p, { pose, link: linkOf(pose), after, drawing: null, rev: (p.rev || 1) + 1 });
  } catch (err) {
    console.error(err);
    delete p.linkUndo;
    await update(p, { drawing: null, after: { drawn: false, why: 'failed' } });
  }
}

// Small copies of the uploaded photos, for showing which ones joined up and where the
// gaps are. Named like the originals: photos/01.jpg, 02.jpg ...
async function photoThumbs(p) {
  const dir = dirOf(p.id);
  const out = path.join(dir, 'photos');
  await fsp.rm(out, { recursive: true, force: true });
  await fsp.mkdir(out, { recursive: true });
  for (const f of (await fsp.readdir(path.join(dir, 'originals'))).sort()) {
    await exec('sips', ['-s', 'format', 'jpeg', '--resampleHeight', '640', path.join(dir, 'originals', f), '--out', path.join(out, path.parse(f).name + '.jpg')]);
  }
}

// How far a panorama is tied to the map, for the popup: 'approximate' (position and
// north known roughly, from the phone's readings), 'unlinked' (not tied to the map,
// with the reason), and later 'linked' (fitted to a survey, its error measured). The
// pose itself holds where the photos were taken, so only this summary is sent out.
function linkOf(pose) {
  if (!pose) return { status: 'unlinked', why: 'no-pose' };
  // Whether the pin stands apart from the photos' own position. Judged from the distance
  // where it was kept, so panoramas stitched under an older, wider limit are held to this one.
  const pinFar = (pose.notes || []).includes('pin-far') || (pose.position && pose.position.from === 'gps' && pose.position.pinAwayM > PIN_FAR_M);
  const compass = pose.checks && pose.checks.compass;
  const sun = pose.checks && pose.checks.sun;
  return {
    status: pose.status,
    why: pose.why,
    positionFrom: pose.position ? pose.position.from : null,
    positionErrorM: pose.position ? pose.position.errorM : null,
    pinAwayM: pose.position && pinFar ? pose.position.pinAwayM : null,
    // Where the photos say they were taken, when the pin stands somewhere else, so the pin
    // can be offered a move there. Pins only go inside the city.
    photosAt: pose.position && pose.position.from === 'gps' && pinFar
      ? { lat: pose.position.lat, lng: pose.position.lon, inCity: inCity(pose.position.lat, pose.position.lon) } : null,
    headingSpreadDeg: compass ? compass.spreadDeg : null,
    sunAgrees: sun && typeof sun.agrees === 'boolean' ? sun.agrees : null,
    // The fit to the survey (pipeline/fit.py): how far its two halves put the same
    // points apart, as a fraction of the picture, and how many points that was measured on.
    // Where north comes from ('compass', 'skyline' or 'tap': a landmark a person marked), and
    // whether the survey confirmed the pose ('fitted') or it stands on a person's word ('tap').
    headingFrom: pose.headingDeg == null ? null : pose.headingFrom || 'compass',
    // The compass direction of the picture's middle, for the viewer's compass. A direction says nothing of where.
    headingDeg: pose.headingDeg == null || pose.status === 'unlinked' ? null : pose.headingDeg,
    by: pose.status === 'linked' ? pose.from : null,
    // Whether moving the pin changes where the panorama is taken to stand (photos with GPS say so themselves).
    followsPin: !(((pose.checks && pose.checks.tap && pose.checks.tap.positionBefore) || (pose.checks && pose.checks.rough && pose.checks.rough.position) || pose.position || {}).from === 'gps'),
    landmarks: pose.checks && pose.checks.tap ? (pose.checks.tap.landmarks || [1]).length : null,   // links made before several could be marked hold one
    fitErrorUV: pose.status === 'linked' ? pose.errorUV : null,
    fitCheckedOn: pose.status === 'linked' ? pose.checkedOn : null,
  };
}

async function stitch(p, started) {
  // Recorded together with 'done', so the popup that announces the panorama has it.
  const took = () => ({ stitchSeconds: Math.round((Date.now() - started) / 100) / 10 });
  const originals = path.join(dirOf(p.id), 'originals');
  const photos = (await fsp.readdir(originals)).sort().map((f) => path.join(originals, f));

  if (photos.length === 1) {
    const result = await publish(p, photos[0]);
    return update(p, { status: 'done', stage: null, method: 'single', link: { status: 'unlinked', why: 'single-photo' }, ...result, ...took() });
  }

  await update(p, { status: 'stitching', stage: 'Matching photos' });
  for (const f of AFTER_FILES) await fsp.rm(path.join(dirOf(p.id), f), { force: true });
  const hugin = await stitchWithHugin(p);
  if (!hugin.ok) {
    await fsp.rm(path.join(dirOf(p.id), 'work'), { recursive: true, force: true });
    if (hugin.groups) await photoThumbs(p);
    return update(p, { status: 'failed', stage: null, error: hugin.reason || 'The photos could not be stitched.', gaps: hugin.groups || undefined });
  }
  const { mode, haov, vaov, voffset, assumedJoins, horizon, photosUsed } = hugin.meta;
  const movedJoins = (hugin.meta.movedJoins || []).length ? hugin.meta.movedJoins : undefined;
  // Where joins were placed by estimate, keep the runs of joined photos so the gaps can be shown.
  // A panorama made from only some of the photos keeps every group the photos fell into,
  // so the photos left out and the gaps between the groups can still be seen and filled.
  // A panorama with no gaps that is not a full circle keeps its photos as one group, so
  // they can be seen in order and more added to take the view further round.
  const gaps = hugin.groups && hugin.groups.length > 1 ? hugin.groups
    : (assumedJoins || []).length && hugin.meta.runs ? hugin.meta.runs
    : haov < FULL_CIRCLE && (hugin.meta.used || []).length ? [hugin.meta.used] : undefined;
  // The uploads that are in the panorama; the rest of those shown were left out of it.
  const used = hugin.groups && hugin.groups.length > 1 ? hugin.meta.used : undefined;
  if (gaps) await photoThumbs(p);
  // Photos the stitcher left out, by the names they were uploaded under.
  const skipped = (hugin.meta.dropped || []).map(({ index, reason }) => ({ name: (p.photoNames || [])[index] || `Photo ${index + 1}`, reason, index }));
  const result = await publish(p, hugin.output, { type: 'sphere', haov, vaov, voffset });
  // The work folder holds full-size copies of every photo; only the result is kept.
  await fsp.rm(path.join(dirOf(p.id), 'work'), { recursive: true, force: true });
  // Its place checked against the survey, and the voted proposals drawn on it. Optional:
  // when any of it fails the panorama is still there, as it was photographed.
  // A pin moved during stitching is caught up with before the drawing, and again after it.
  let pin = hugin.pin;
  const caughtUp = (pose) => {
    if (p.lat === pin.lat && p.lng === pin.lng) return pose;
    pin = { lat: p.lat, lng: p.lng };
    return repose(pose, pin.lat, pin.lng);
  };
  const start = caughtUp(hugin.pose);
  let placed = { pose: start, after: null };
  try {
    placed = await drawAfter(p, start);
  } catch (err) {
    console.warn(`Drawing proposals failed for ${p.id}: ${err.message}`);
  }
  const late = caughtUp(placed.pose);
  let again = null;
  if (late !== placed.pose) {
    for (const f of AFTER_FILES) await fsp.rm(path.join(dirOf(p.id), f), { force: true });
    placed = { pose: late, after: null };
    if (canPlace(late)) {
      enqueue({ id: p.id, redraw: true });
      again = 'Finding its place';
    }
  }
  return update(p, { status: 'done', stage: null, drawing: again, method: 'hugin', mode, assumedJoins, movedJoins, horizon, photosUsed, skipped, gaps, used, timing: hugin.timing, ground: hugin.ground, pose: placed.pose, link: linkOf(placed.pose), after: placed.after, ...result, ...took() });
}

// One job at a time: matching and blending both use every core.
const queue = [];
let busy = false;
async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    const id = job.id || job;
    const p = panoramas.find((x) => x.id === id);
    if (!p) continue;
    if (job.redraw) {
      const work = redraw(p);
      jobs.set(p.id, work);
      await work.catch((err) => console.error(err));
      jobs.delete(p.id);
      continue;
    }
    running = { id, step: 'match', since: Date.now() };
    try {
      // How long the whole job took, from the first step to the finished panorama.
      await stitch(p, Date.now());
    } catch (err) {
      console.error(err);
      await update(p, { status: 'failed', stage: null, error: 'Unexpected error while stitching.' });
    }
    running = null;
    // Deleted while it was being stitched: its files go now that nothing is writing them.
    if (!panoramas.includes(p)) {
      const mine = binned.get(id);
      if (mine && mine.p === p) await putAside(id).then(() => { mine.moving = false; }, () => { binned.delete(id); });
      else await fsp.rm(dirOf(id), { recursive: true, force: true }).catch(() => {});
    }
  }
  busy = false;
}
function enqueue(job) {
  queue.push(job);
  pump();
}

// ---------- http ----------

const app = express();

const upload = multer({
  dest: INCOMING,
  limits: { files: MAX_PHOTOS, fileSize: 60 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_EXT.has(path.extname(file.originalname).toLowerCase())),
});

// Write photos into <id>/originals as 01.jpg, 02.jpg ... in filename order and
// return their original names in that order. The stitcher works out the real order
// from the photos themselves; filename order is only its fallback for photos that
// share nothing with the rest. HEIC is converted to JPEG on the way in.
// A photo's contents as a short code, the same for two copies of one photo.
const fingerprint = (file) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha1');
  fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
});

// Turn an uploaded HEIC into the JPEG it is stored as, in place. Converting one photo
// twice gives the same file, so copies can be told by their contents afterwards.
async function asJpeg(file) {
  const ext = (path.extname(file.path) || path.extname(file.originalname)).toLowerCase();
  if (ext !== '.heic' && ext !== '.heif') return;
  const out = file.path + '.jpg';
  await exec('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', file.path, '--out', out]);
  await fsp.rm(file.path, { force: true });
  file.path = out;
}

// The stored photos of a panorama that repeat an earlier one of its photos, as file names.
// Only files of the same size are read, so this is quick.
async function copiesIn(id) {
  const originals = path.join(dirOf(id), 'originals');
  const names = (await fsp.readdir(originals).catch(() => [])).sort();
  const sizes = await Promise.all(names.map((f) => fsp.stat(path.join(originals, f)).then((st) => st.size)));
  const seen = new Set();
  const copies = new Set();
  for (const [i, name] of names.entries()) {
    if (sizes.indexOf(sizes[i]) === sizes.lastIndexOf(sizes[i])) continue;
    const print = await fingerprint(path.join(originals, name));
    if (seen.has(print)) copies.add(name);
    seen.add(print);
  }
  return copies;
}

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

const publicView = ({ photoNames, timing, gaps, used, pose, linkUndo, linkBack, moveUndo, ...p }) => ({
  ...p,
  // Each photo left out comes with a small picture of it. Panoramas stitched before the
  // photo's number was kept are matched by name, where the name is the only one like it.
  skipped: p.skipped && p.skipped.map(({ index, ...one }) => {
    const names = photoNames || [];
    const i = Number.isInteger(index) ? index : (names.indexOf(one.name) === names.lastIndexOf(one.name) ? names.indexOf(one.name) : -1);
    return i >= 0 ? { ...one, url: `/api/panoramas/${p.id}/small/${i + 1}?v=${p.rev || 1}` } : one;
  }),
  // Groups of photos that joined up, in order, with a gap between each group and the next.
  // `out` marks a photo that is not in the panorama, when it was made from only some of them.
  gaps: gaps ? gaps.map((group) => group.map((i) => ({
    name: (photoNames || [])[i] || `Photo ${i + 1}`,
    url: `/files/${p.id}/photos/${String(i + 1).padStart(2, '0')}.jpg?v=${p.rev || 1}`,
    index: i,   // which upload it is, for sending back an order
    out: !!used && !used.includes(i),
  }))) : null,
  // Whether the panorama was made from only some of the photos, the rest sharing nothing with them.
  partOnly: !!used,
  // The panorama does not go all the way round: its two ends are open.
  notCircle: !!(p.status === 'done' && p.view && p.view.type === 'sphere' && p.view.haov < FULL_CIRCLE),
  readyAt: readyAt(p),
  panoUrl: p.status === 'done' ? `/files/${p.id}/pano.jpg?v=${p.rev || 1}` : null,
  thumbUrl: p.status === 'done' ? `/files/${p.id}/thumb.jpg?v=${p.rev || 1}` : null,
  ground: p.status === 'done' && p.ground ? { ...p.ground, url: `/files/${p.id}/ground.png?v=${p.rev || 1}` } : null,
  // The panorama with the voted proposals drawn on it, when there is one.
  // Drawings made before the viewer drew proposals itself are a picture (after.jpg).
  afterUrl: p.status === 'done' && p.after && p.after.drawn && !p.after.shapes ? `/files/${p.id}/after.jpg?v=${p.rev || 1}` : null,
  // The voted proposals as shapes for the viewer to draw over the photo, when there are any.
  proposalsUrl: p.status === 'done' && p.after && p.after.drawn && p.after.shapes ? `/files/${p.id}/proposals.json?v=${p.rev || 1}` : null,
  // Whether proposals can be drawn (again): its place is known at least roughly.
  // Made afresh from the pose, so panoramas stitched before a field was added have it too.
  link: pose ? linkOf(pose) : p.link,
  canDraw: p.status === 'done' && !!pose && ['approximate', 'linked'].includes(pose.status),
  // Whether a person can link it by marking a landmark: any stitched panorama, linked or not.
  canLink: p.status === 'done' && !!p.view && p.view.type === 'sphere',
  // A link being worked out can be cancelled, which puts the panorama back as it was.
  canCancelLink: !!linkUndo && !!p.drawing,
  canUndoMove: !!moveUndo,
  moveUndoAt: moveUndo ? { lat: moveUndo.lat, lng: moveUndo.lng } : undefined,   // where undoing the move puts the pin
  canUndoLink: !!linkBack,
});

app.get('/api/config', (req, res) => res.json({ bounds: NYC, maxPhotos: MAX_PHOTOS, maxBulk: MAX_BULK }));

app.get('/api/panoramas', (req, res) => res.json(panoramas.map(publicView)));

// A small JPEG of one chosen photo, for the upload form: browsers other than Safari
// cannot show HEIC (or TIFF) themselves. Nothing is kept.
app.post('/api/preview', upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No photo.' });
  const out = `${req.file.path}.preview.jpg`;
  try {
    await exec('sips', ['-s', 'format', 'jpeg', '--resampleHeight', '240', req.file.path, '--out', out]);
    res.type('jpeg').send(await fsp.readFile(out));
  } catch {
    res.status(415).json({ error: 'This photo could not be read.' });
  } finally {
    await fsp.rm(req.file.path, { force: true });
    await fsp.rm(out, { force: true });
  }
});

app.post('/api/panoramas', upload.array('photos', MAX_PHOTOS), async (req, res) => {
  const files = req.files || [];
  const cleanup = () => Promise.all(files.map((f) => fsp.rm(f.path, { force: true })));
  const lat = Number(req.body.lat);
  const lng = Number(req.body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inCity(lat, lng)) {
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

// ---------- photos that place themselves ----------

// Photos uploaded without a pin. Each photo is asked where it was taken (pipeline/where.py).
// Those taken at one spot become a panorama pinned there and are stitched; photos taken
// at spots well apart become one panorama per spot. Photos that do not say where they
// were taken are kept as a panorama waiting for a pin ('pending'), which a person places
// with /place below. A few such photos among others that do say go with those. Photos
// taken outside the city are not kept: pins only go inside it.
// Answers { added, pending, outside: [{ count, lat, lng }], tooMany: [{ count }] }.
const bulk = multer({
  dest: INCOMING,
  limits: { files: MAX_BULK, fileSize: 60 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_EXT.has(path.extname(file.originalname).toLowerCase())),
});
const metresBetween = (a, b) => {
  const rad = Math.PI / 180;
  return 6371000 * Math.hypot((b.lat - a.lat) * rad, (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad));
};
app.post('/api/photos', bulk.array('photos', MAX_BULK), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Add photos (JPEG, PNG, HEIC or TIFF).' });
  const title = String(req.body.title || '').trim().slice(0, 80);
  // HEIC is made into JPEG first, which keeps what the camera recorded and can be read.
  const entries = [];
  for (const f of files) {
    const ext = path.extname(f.originalname).toLowerCase();
    if (ext === '.heic' || ext === '.heif') {
      const jpeg = `${f.path}.jpg`;
      await exec('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', f.path, '--out', jpeg]);
      await fsp.rm(f.path, { force: true });
      if (fs.existsSync(jpeg)) entries.push({ path: jpeg, name: f.originalname });
    } else {
      entries.push({ path: f.path, name: f.originalname });
    }
  }
  let places = [];
  if (entries.length) {
    const { out } = await exec(PYTHON, [path.join(__dirname, 'pipeline', 'where.py'), ...entries.map((e) => e.path)], { timeoutMs: 2 * 60 * 1000 });
    try { places = JSON.parse(lastLine(out)); } catch { places = []; }
  }
  entries.forEach((e, i) => { const at = places[i]; e.at = at && Number.isFinite(at.lat) && Number.isFinite(at.lon) ? { lat: at.lat, lng: at.lon } : null; });

  // Photos within reach of any photo already in a group join that group.
  const located = entries.filter((e) => e.at);
  const groups = [];
  const taken = new Set();
  for (const first of located) {
    if (taken.has(first)) continue;
    const group = [first];
    taken.add(first);
    for (let i = 0; i < group.length; i++) {
      for (const other of located) {
        if (!taken.has(other) && metresBetween(group[i].at, other.at) <= SAME_SPOT_M) { group.push(other); taken.add(other); }
      }
    }
    groups.push({ entries: group, spot: { lat: median(group.map((e) => e.at.lat)), lng: median(group.map((e) => e.at.lng)) } });
  }
  const silent = entries.filter((e) => !e.at);
  if (silent.length && groups.length === 1) groups[0].entries.push(...silent);
  else if (silent.length) groups.push({ entries: silent, spot: null });

  const answer = { added: [], pending: [], outside: [], tooMany: [] };
  for (const { entries: photos, spot } of groups) {
    const drop = () => Promise.all(photos.map((e) => fsp.rm(e.path, { force: true })));
    if (photos.length > MAX_PHOTOS) { await drop(); answer.tooMany.push({ count: photos.length }); continue; }
    if (spot && !inCity(spot.lat, spot.lng)) {
      await drop();
      answer.outside.push({ count: photos.length, lat: Math.round(spot.lat * 1e4) / 1e4, lng: Math.round(spot.lng * 1e4) / 1e4 });
      continue;
    }
    const id = crypto.randomUUID().slice(0, 8);
    const photoNames = await storePhotos(id, photos.map((e) => ({ path: e.path, name: e.name })));
    const p = {
      id,
      lat: spot ? spot.lat : null,
      lng: spot ? spot.lng : null,
      title,
      photoCount: photos.length,
      photoNames,
      rev: 1,
      createdAt: new Date().toISOString(),
      status: spot ? 'queued' : 'pending',
      stage: spot ? 'Waiting to stitch' : 'Waiting for a pin',
      pinFrom: spot ? 'photos' : undefined,
    };
    panoramas.push(p);
    await save();
    if (spot) enqueue(id);
    answer[spot ? 'added' : 'pending'].push(publicView(p));
  }
  res.status(201).json(answer);
});

// Pin a panorama that was waiting for one, which starts its stitching.
app.post('/api/panoramas/:id/place', express.json({ limit: '1kb' }), async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status !== 'pending') return res.status(409).json({ error: 'This panorama already has a pin.' });
  const { lat, lng } = req.body || {};
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inCity(lat, lng)) return res.status(400).json({ error: 'Pick a point inside New York City.' });
  Object.assign(p, { lat, lng, status: 'queued', stage: 'Waiting to stitch', pinFrom: 'person' });
  await save();
  enqueue(p.id);
  res.json(publicView(p));
});

// Take back a pin put down by hand for photos that did not say where they were taken: the
// panorama waits for a pin again. Stitching under way is stopped; what had been stitched is
// let go, and it is stitched afresh when it is next pinned.
app.post('/api/panoramas/:id/unplace', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status === 'pending' || p.pinFrom !== 'person') return res.status(409).json({ error: 'This panorama was not pinned by hand.' });
  for (let i = queue.length - 1; i >= 0; i--) if ((queue[i].id || queue[i]) === p.id) queue.splice(i, 1);
  stopDrawing(p);
  await (jobs.get(p.id) || Promise.resolve()).catch(() => {});
  if (running && running.id === p.id) {
    running.cancelled = true;
    if (running.stop) running.stop();
    for (let i = 0; i < 300 && running && running.id === p.id; i++) await new Promise((done) => setTimeout(done, 100));
    if (running && running.id === p.id) return res.status(409).json({ error: 'Its stitching is still being stopped. Try again in a moment.', later: true });
  }
  if (!panoramas.includes(p)) return res.status(404).json({ error: 'Not found.' });
  await dropMoveUndo(p);
  for (const key of ['method', 'mode', 'assumedJoins', 'movedJoins', 'horizon', 'photosUsed', 'skipped', 'gaps', 'used', 'ground', 'pose', 'link', 'linkUndo', 'linkBack', 'drawAsked', 'after', 'drawing', 'error', 'view', 'width', 'height', 'objects', 'timing', 'pinFrom']) delete p[key];
  Object.assign(p, { lat: null, lng: null, status: 'pending', stage: 'Waiting for a pin', rev: (p.rev || 1) + 1 });
  await save();
  res.json(publicView(p));
});

// Rename a panorama and/or add more photos to it. New photos trigger a re-stitch
// of the whole set; a rename alone does not.
app.patch('/api/panoramas/:id', upload.array('photos', MAX_PHOTOS), async (req, res) => {
  let files = req.files || [];
  const sent = files;
  const cleanup = () => Promise.all(sent.map((f) => fsp.rm(f.path, { force: true })));
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) {
    await cleanup();
    return res.status(404).json({ error: 'Not found.' });
  }
  // A rename is fine at any time; photos cannot be added while it is being stitched.
  if ((p.status === 'queued' || p.status === 'stitching') && files.length) {
    await cleanup();
    return res.status(409).json({ error: 'Wait for stitching to finish first.' });
  }
  if (p.status === 'pending' && files.length) {
    await cleanup();
    return res.status(409).json({ error: 'Pin this panorama on the map first.' });
  }
  // Photos the panorama already has are not added a second time: a copy shows nothing new,
  // and the stitcher would only have to leave it out again.
  let already = 0;
  if (files.length) {
    const originals = path.join(dirOf(p.id), 'originals');
    const have = new Set(await Promise.all((await fsp.readdir(originals).catch(() => [])).map((f) => fingerprint(path.join(originals, f)))));
    const fresh = [];
    for (const file of files) {
      await asJpeg(file);
      const print = await fingerprint(file.path);
      if (have.has(print)) continue;
      have.add(print);
      fresh.push(file);
    }
    already = files.length - fresh.length;
    files = fresh;
    if (!files.length) {
      await cleanup();
      return res.status(400).json({ error: already === 1 ? 'That photo is already in this panorama, so there is nothing to add.' : `Those ${already} photos are already in this panorama, so there is nothing to add.` });
    }
  }
  // A photo the panorama holds more than once counts once: its copies go when photos are added.
  const copies = files.length ? await copiesIn(p.id) : new Set();
  const different = p.photoCount - copies.size;
  if (different + files.length > MAX_PHOTOS) {
    await cleanup();
    const room = MAX_PHOTOS - different;
    return res.status(400).json({
      error: room > 0
        ? `This panorama has ${different} photos, so you can add at most ${room} more.`
        : `This panorama already has the maximum of ${MAX_PHOTOS} photos.`,
    });
  }

  if (typeof req.body.title === 'string') p.title = req.body.title.trim().slice(0, 80);

  if (files.length) {
    // Merge with the existing photos and renumber the whole set in filename order.
    const dir = dirOf(p.id);
    const previous = path.join(dir, 'originals_previous');
    await fsp.rm(previous, { recursive: true, force: true });
    await fsp.rename(path.join(dir, 'originals'), previous);
    const existing = (await fsp.readdir(previous)).sort();
    const entries = existing.map((f, i) => ({ path: path.join(previous, f), name: (p.photoNames || [])[i] || f })).filter((e) => !copies.has(path.basename(e.path)));
    entries.push(...files.map((f) => ({ path: f.path, name: f.originalname })));
    p.photoNames = await storePhotos(p.id, entries);
    await fsp.rm(previous, { recursive: true, force: true });
    // Placed objects are tied to the old panorama's geometry, so they go too. A panorama
    // that was made from only the photos that join up stays that way (`partial` is kept):
    // if the added photos still leave a gap, there is a panorama all the same. An order
    // given by hand does not cover the new photos, so the matcher orders them all again.
    for (const key of ['order', 'method', 'mode', 'assumedJoins', 'movedJoins', 'horizon', 'photosUsed', 'skipped', 'gaps', 'used', 'ground', 'pose', 'link', 'linkUndo', 'linkBack', 'drawAsked', 'moveUndo', 'after', 'drawing', 'error', 'view', 'width', 'height', 'objects']) delete p[key];
    Object.assign(p, { photoCount: entries.length, copies: 0, status: 'queued', stage: 'Waiting to stitch', rev: (p.rev || 1) + 1 });
    await save();
    enqueue(p.id);
  } else {
    await save();
  }
  res.json({ ...publicView(p), already });
});

// Stitch a panorama again from the photos it already has, for example after the
// stitching pipeline has changed. Placed objects are kept.
// Body { order: [upload indices from 0, left to right] }: the photos are joined in
// exactly that order from now on, and photos not listed are left out. { order: null }
// hands the ordering back to the matcher. Without a body the order stays as it was.
app.post('/api/panoramas/:id/restitch', express.json(), async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status === 'queued' || p.status === 'stitching') return res.status(409).json({ error: 'Already stitching.' });
  if (p.status === 'pending') return res.status(409).json({ error: 'Pin this panorama on the map first.' });
  const order = req.body && req.body.order;
  if (order !== undefined && order !== null) {
    const ok = Array.isArray(order) && order.length >= 2 && order.every((i) => Number.isInteger(i) && i >= 0 && i < p.photoCount) && new Set(order).size === order.length;
    if (!ok) return res.status(400).json({ error: 'That order does not match this panorama\'s photos.' });
    p.order = order;
  } else if (order === null) {
    delete p.order;
  }
  for (const key of ['method', 'mode', 'assumedJoins', 'movedJoins', 'horizon', 'photosUsed', 'skipped', 'gaps', 'used', 'ground', 'pose', 'link', 'linkUndo', 'linkBack', 'drawAsked', 'moveUndo', 'after', 'drawing', 'error', 'view', 'width', 'height']) delete p[key];
  // ?partial=1: stitch only the largest group of photos that join up, leaving the rest out.
  if (req.query.partial) p.partial = true;
  Object.assign(p, { status: 'queued', stage: 'Waiting to stitch', rev: (p.rev || 1) + 1 });
  await save();
  enqueue(p.id);
  res.json(publicView(p));
});

// Draw the voted proposals on a panorama again, from the votes as they stand now.
app.post('/api/panoramas/:id/redraw', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status !== 'done' || !p.pose || !['approximate', 'linked'].includes(p.pose.status)) {
    return res.status(409).json({ error: 'This panorama is not linked to the map, so proposals cannot be drawn on it.' });
  }
  if (p.drawing) return res.status(409).json({ error: 'Already drawing.' });
  p.drawing = 'Waiting to draw';
  p.drawAsked = true;   // a person asked for the drawing, so they are told if it cannot be made
  await save();
  enqueue({ id: p.id, redraw: true });
  res.json(publicView(p));
});



// Move a panorama's pin, at any time: while it waits, while it is stitched, or after.
// Objects placed in it are kept. A finished panorama whose place depends on the pin has
// that place worked out again and its proposals drawn again; one still being stitched
// is caught up when the stitching ends.
app.post('/api/panoramas/:id/move', express.json({ limit: '1kb' }), async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status === 'pending') return res.status(409).json({ error: 'This panorama has no pin to move yet.' });
  const { lat, lng } = req.body || {};
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inCity(lat, lng)) return res.status(400).json({ error: 'Pick a point inside New York City.' });
  // A linked panorama's pin is locked; the popup's "Move pin" sends unlink to say it is meant.
  if (p.status === 'done' && p.pose && p.pose.status === 'linked' && !req.body.unlink) {
    return res.status(409).json({ error: 'This panorama is linked to the map, so its pin is locked. Use "Move pin" in its popup to move it.' });
  }
  // How it stood, so the move can be undone: back where it was, its link and its drawing intact.
  await dropMoveUndo(p);
  const undo = { lat: p.lat, lng: p.lng, status: p.status, pose: p.pose || null, link: p.link || null, after: p.after || null, drawing: p.drawing || null };
  const stashed = await applyMove(p, lat, lng, true);
  p.moveUndo = { ...undo, stashed };
  await save();
  res.json(publicView(p));
});

// Put a pin at (lat, lng) and work out what follows for the panorama's place on the map.
// With `stash`, a drawing the move makes out of date is set aside rather than deleted, so
// undoing the move can put it back; returns whether one was set aside.
const STASH = { 'after.jpg': 'after.undo.jpg', 'after.json': 'after.undo.json', 'proposals.json': 'proposals.undo.json' };
async function applyMove(p, lat, lng, stash = false) {
  Object.assign(p, { lat, lng });
  if (p.status !== 'done' || !p.pose) return false;
  const before = JSON.stringify(p.pose);
  const pose = repose(p.pose, lat, lng);
  p.pose = pose;                                   // a drawing under way sees the pose replaced and lets its own go
  p.link = linkOf(pose);
  const same = (text) => { const q = JSON.parse(text); return JSON.stringify({ ...q, notes: 0, position: { ...q.position, pinAwayM: 0 } }); };
  if (same(JSON.stringify(pose)) === same(before)) return false;
  // The drawing is set aside first, so that stopping a drawing under way, which tidies
  // up after itself, cannot take it.
  let stashed = false;
  for (const [f, kept] of Object.entries(STASH)) {
    const from = path.join(dirOf(p.id), f);
    if (stash && fs.existsSync(from)) { await fsp.rename(from, path.join(dirOf(p.id), kept)); stashed = true; }
    else await fsp.rm(from, { force: true });
  }
  p.after = null;
  stopDrawing(p);                                  // a drawing of the old place is not waited for
  await (jobs.get(p.id) || Promise.resolve()).catch(() => {});
  p.rev = (p.rev || 1) + 1;
  if (canPlace(pose)) {
    p.drawing = pose.headingFrom === 'tap' ? 'Linking to the map' : 'Finding its place';
    if (!waitingToDraw(p)) enqueue({ id: p.id, redraw: true });
  } else if (!waitingToDraw(p)) p.drawing = null;
  return stashed;
}
// Forget how a panorama stood before its pin was last moved, and the drawing set aside with it.
async function dropMoveUndo(p) {
  delete p.moveUndo;
  for (const kept of Object.values(STASH)) await fsp.rm(path.join(dirOf(p.id), kept), { force: true });
}

// Undo the last move of a panorama's pin: the pin goes back, and a panorama that was
// finished when it was moved is exactly as it was, link and drawing included.
app.post('/api/panoramas/:id/move/undo', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const u = p.moveUndo;
  if (!u) return res.status(409).json({ error: 'There is no pin move to undo here.' });
  delete p.moveUndo;
  if (u.status !== 'done' || p.status !== 'done') {
    // Moved before it was finished: nothing was known of its place then, so going back is
    // a move like any other (a stitch still running catches up with the pin when it ends).
    await applyMove(p, u.lat, u.lng);
    await dropMoveUndo(p);
  } else {
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].redraw && queue[i].id === p.id) queue.splice(i, 1);
    Object.assign(p, { lat: u.lat, lng: u.lng, after: null });
    if (u.pose) p.pose = u.pose; else delete p.pose;
    stopDrawing(p);                                // the drawing of the moved place sees the pose replaced and tidies up
    await (jobs.get(p.id) || Promise.resolve()).catch(() => {});
    if (u.stashed) {
      for (const [f, kept] of Object.entries(STASH)) {
        const back = path.join(dirOf(p.id), kept);
        if (fs.existsSync(back)) await fsp.rename(back, path.join(dirOf(p.id), f));
      }
    }
    await dropMoveUndo(p);
    for (const [key, value] of Object.entries({ link: u.pose ? linkOf(u.pose) : u.link, after: u.after })) {
      if (value == null) delete p[key];
      else p[key] = value;
    }
    Object.assign(p, { drawing: null, rev: (p.rev || 1) + 1 });
    // A drawing that was still being made when the pin was moved is made again.
    if (u.drawing && canPlace(p.pose)) {
      p.drawing = u.drawing;
      enqueue({ id: p.id, redraw: true });
    }
  }
  await save();
  res.json(publicView(p));
});

// Set a pose's heading (and, with several landmarks, its position) from marked landmarks:
// [{yaw, lat, lng}]. Returns nothing when it did, or { error } saying why they were refused,
// with the pose as it was.
function byLandmarks(pose, landmarks) {
  const found = solveLandmarks(pose.position, landmarks);
  // Which landmarks a complaint is about, by the numbers their markers wear: "Landmark 3 is", "Landmarks 2 and 5 are".
  const named = (test) => {
    const ns = found.distances.map((d, i) => (test(d) ? (Number.isInteger(landmarks[i].n) ? landmarks[i].n : i + 1) : 0)).filter(Boolean);
    return ns.length === 1 ? `Landmark ${ns[0]} is` : `Landmarks ${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]} are`;
  };
  if (Math.max(...found.distances) > 3 * 1609.344) return { error: `${named((d) => d > 3 * 1609.344)} more than 3 miles from the panorama. Check the clicks.` };
  if (landmarks.length === 1 && found.distances[0] < FAR_M) {
    return { error: `That landmark is about ${Math.round(found.distances[0])} m from where the panorama stands. One landmark needs to be at least ${FAR_M} m away. If nothing that far is easy to find, mark a second landmark in a clearly different direction instead.` };
  }
  if (landmarks.length > 1 && Math.min(...found.distances) < NEAR_M) return { error: `${named((d) => d < NEAR_M)} less than ${NEAR_M} m from where the panorama stands, too close to tell a direction by. Pick one a little farther off.` };
  if (landmarks.length > 1 && Math.max(...found.distances) < FAR_M && found.apart < APART_DEG) {
    return { error: `These landmarks are close by and in nearly the same direction, so they cannot correct each other. Mark one in a clearly different direction, or one at least ${FAR_M} m away.` };
  }
  // Two landmarks can always be made to agree by moving the camera far enough, so a set that
  // starts far apart, or agrees only after a long move, is taken as a mis-click, not a correction.
  const moved = Math.hypot(found.dx, found.dy);
  if (found.worst > 12 || found.worstBefore > 25 || moved > 10) {
    return { error: 'These landmarks do not agree with each other about which way is north. Check that each click in the panorama and on the map is the same thing. If they are right, the pin may be more than 10 m from where the photos were taken.' };
  }
  const positionBefore = pose.position;
  if (moved > 0.4) pose.position = { lat: Math.round(found.lat * 1e7) / 1e7, lon: Math.round(found.lon * 1e7) / 1e7, from: 'tap', errorM: null };
  Object.assign(pose, { status: 'approximate', why: 'not-fitted', from: 'given', errorUV: null, checkedOn: 0, headingDeg: Math.round(found.heading * 100) / 100, headingFrom: 'tap' });
  pose.checks.tap = {
    landmarks: landmarks.map((l, i) => ({ yawDeg: l.yaw, pitchDeg: Number.isFinite(l.pitch) ? l.pitch : 0, lat: l.lat, lon: l.lng, distanceM: Math.round(found.distances[i]) })),
    disagreeDeg: Math.round(found.worst * 10) / 10, disagreedDeg: Math.round(found.worstBefore * 10) / 10, movedM: Math.round(moved * 10) / 10,
    positionBefore, at: new Date().toISOString(),
  };
  delete pose.checks.fit;
  delete pose.checks.rough;
  return null;
}

// The pose as it stands once the pin has been moved to (lat, lng). Photos that carry GPS
// say where they were taken themselves, so the pin only changes a remark. Otherwise the
// pin is the position: a fit made from the old pin is dropped, a compass heading still
// holds, marked landmarks are worked through again from the new pin, and a heading read
// from the skyline has to be read again.
// A pin farther than this from where the photos say they were taken is remarked on, and
// offered a move there (the same figure as PIN_FAR in pipeline/pose.py).
const PIN_FAR_M = 5;
function repose(pose, lat, lng) {
  if (!pose) return pose;
  pose = JSON.parse(JSON.stringify(pose));
  pose.checks = pose.checks || {};
  const first = (pose.checks.tap && pose.checks.tap.positionBefore) || (pose.checks.rough && pose.checks.rough.position) || pose.position;
  if (first && first.from === 'gps') {
    const away = Math.hypot((lat - first.lat) * 111320, (lng - first.lon) * 111320 * Math.cos(first.lat * Math.PI / 180));
    pose.notes = (pose.notes || []).filter((n) => n !== 'pin-far');
    for (const at of [pose.position, first]) if (at) delete at.pinAwayM;
    if (away > PIN_FAR_M) {
      pose.notes.push('pin-far');
      if (pose.position) pose.position.pinAwayM = Math.round(away);
    }
    return pose;
  }
  const from = pose.headingDeg == null ? null : pose.headingFrom || 'compass';
  const rough = pose.checks.rough;
  pose.position = { lat, lon: lng, from: 'pin', errorM: null };
  delete pose.checks.fit;
  delete pose.checks.rough;
  const unfitted = { status: 'approximate', why: 'not-fitted', from: 'given', errorUV: null, checkedOn: 0 };
  if (from === 'compass') {
    if (pose.status !== 'unlinked') Object.assign(pose, unfitted, rough ? { headingDeg: rough.headingDeg } : {});
  } else if (from === 'tap') {
    const marks = (pose.checks.tap.landmarks || []).map((l) => ({ yaw: l.yawDeg, pitch: l.pitchDeg, lat: l.lat, lng: l.lon }));
    Object.assign(pose, unfitted);
    if (!marks.length || byLandmarks(pose, marks)) {
      // The landmarks no longer fit from where the pin now is: it has to be linked again.
      Object.assign(pose, { status: 'unlinked', why: 'pin-moved', headingDeg: null });
      delete pose.headingFrom;
      delete pose.checks.tap;
    }
  } else if (from === 'skyline') {
    Object.assign(pose, { status: 'unlinked', why: (pose.checks.skyline && pose.checks.skyline.whyBefore) || 'no-heading', headingDeg: null });
    delete pose.headingFrom;
    delete pose.checks.skyline;
  }
  return pose;
}
// Whether the survey fit and the drawing of proposals can be tried on a pose (as drawAfter decides).
const canPlace = (pose) => !!pose && (['approximate', 'linked'].includes(pose.status)
  || (pose.status === 'unlinked' && !!pose.position && ['no-heading', 'headings-disagree'].includes(pose.why) && fs.existsSync(DEPTH_MODEL)));

// Link a panorama to the map by landmarks a person marked: for each, the direction it was
// clicked at in the panorama (yaw, degrees right of the picture's middle) and where it is
// on the map. With the panorama's position that fixes north. Objects placed in the
// panorama are kept: they are stored relative to the camera, which does not move.
//
// One landmark must be far away (FAR_M), because the position is only roughly known and a
// near landmark turns a few metres of that into many degrees. Two or more may be nearer
// (NEAR_M) when they lie in clearly different directions (APART_DEG): then the position
// is also shifted, as little as possible from where it was said to be, to where the
// landmarks agree on north.
const FAR_M = 30, NEAR_M = 8, APART_DEG = 40, MAX_LANDMARKS = 5;
const wrap180 = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
function solveLandmarks(position, landmarks) {
  const k = Math.PI / 180, mLat = 6371000 * k, mLng = mLat * Math.cos(position.lat * k);
  const spots = landmarks.map((l) => ({ yaw: l.yaw, east: (l.lng - position.lon) * mLng, north: (l.lat - position.lat) * mLat }));
  // North as each landmark gives it from a camera moved (dx, dy) metres, their mean, and how far they are from it.
  const at = (dx, dy) => {
    const each = spots.map((s) => (Math.atan2(s.east - dx, s.north - dy) / k) - s.yaw);
    const mean = Math.atan2(each.reduce((t, h) => t + Math.sin(h * k), 0), each.reduce((t, h) => t + Math.cos(h * k), 0)) / k;
    const off = each.map((h) => Math.abs(wrap180(h - mean)));
    return { heading: ((mean % 360) + 360) % 360, worst: Math.max(...off), cost: off.reduce((t, o) => t + (o / 2) ** 2, 0) + (dx * dx + dy * dy) / 64 };
  };
  const distances = spots.map((s) => Math.hypot(s.east, s.north));
  const bearings = spots.map((s) => Math.atan2(s.east, s.north) / k);
  let apart = 0;
  for (const a of bearings) for (const b of bearings) apart = Math.max(apart, Math.abs(wrap180(a - b)));
  const before = at(0, 0);
  let best = { ...before, dx: 0, dy: 0 };
  if (spots.length > 1) {
    // Disagreement counts two degrees to a unit, distance from the said position eight metres to a unit.
    for (let dx = -20; dx <= 20; dx += 0.5) for (let dy = -20; dy <= 20; dy += 0.5) {
      const here = at(dx, dy);
      if (here.cost < best.cost) best = { ...here, dx, dy };
    }
  }
  return { ...best, distances, apart, worstBefore: before.worst, lat: position.lat + best.dy / mLat, lon: position.lon + best.dx / mLng };
}
app.post('/api/panoramas/:id/link', express.json({ limit: '10kb' }), async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (p.status !== 'done' || !p.view || p.view.type !== 'sphere') return res.status(409).json({ error: 'Only a stitched panorama can be linked this way.' });
  const body = req.body || {};
  const landmarks = Array.isArray(body.landmarks) ? body.landmarks : [body];
  const valid = landmarks.length >= 1 && landmarks.length <= MAX_LANDMARKS && landmarks.every((l) => l && [l.yaw, l.lat, l.lng].every(Number.isFinite) && Math.abs(l.yaw) <= 180 && Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180);
  if (!valid) return res.status(400).json({ error: 'Invalid landmarks.' });
  // Panoramas stitched before poses were recorded, or whose photos gave no position, stand at their pin.
  const { haov, vaov, voffset } = p.view;
  const pose = p.pose ? JSON.parse(JSON.stringify(p.pose)) : { notes: [], projection: 'equirect', window: { haov, vaov, voffset }, eyeAboveGroundM: 1.5, pitchDeg: 0, rollDeg: 0, checks: {} };
  pose.checks = pose.checks || {};
  // Linking again starts from the position first said, not one a fit or earlier landmarks moved.
  const first = (pose.checks.tap && pose.checks.tap.positionBefore) || (pose.checks.rough && pose.checks.rough.position);
  if (first) pose.position = first;
  if (!pose.position) pose.position = { lat: p.lat, lon: p.lng, from: 'pin', errorM: null };
  const refused = byLandmarks(pose, landmarks);
  if (refused) return res.status(400).json(refused);
  await dropMoveUndo(p);                           // a link made since a pin move is not to be undone with it
  // How the panorama stood before, so the link can be cancelled while it is worked out.
  const linkUndo = p.linkUndo || { pose: p.pose || null, link: p.link || null, after: p.after || null };
  stopDrawing(p);                                  // a drawing of the old place is not waited for
  Object.assign(p, { pose, link: linkOf(pose), drawing: 'Linking to the map', linkUndo });
  // Kept after the link has been worked out too, so that it can be undone later.
  if (!p.linkBack) p.linkBack = { pose: linkUndo.pose };
  await save();
  if (!waitingToDraw(p)) enqueue({ id: p.id, redraw: true });
  res.json(publicView(p));
});

// Cancel a link that is still being worked out: the work stops at once and the panorama
// is as it was before. The landmarks that were sent are handed back, so they can be
// adjusted and sent again.
app.post('/api/panoramas/:id/link/cancel', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (!p.linkUndo || !p.drawing) return res.status(409).json({ error: 'This link has already been worked out, so it can no longer be cancelled.' });
  const tap = p.pose && p.pose.checks && p.pose.checks.tap;
  const landmarks = ((tap && tap.landmarks) || []).map((l) => ({ yaw: l.yawDeg, pitch: l.pitchDeg || 0, lat: l.lat, lng: l.lon }));
  const { pose, link, after } = p.linkUndo;
  delete p.linkUndo;
  delete p.linkBack;
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].redraw && queue[i].id === p.id) queue.splice(i, 1);
  for (const [key, value] of Object.entries({ pose, link: pose ? linkOf(pose) : link, after })) {
    if (value == null) delete p[key];
    else p[key] = value;
  }
  p.drawing = null;
  stopDrawing(p);                                  // the stopped drawing sees the pose replaced and tidies up
  await save();
  res.json({ panorama: publicView(p), landmarks });
});

// Undo a link made by hand, whether it is still being worked out or already has been: the
// panorama's place is what it was before, and its proposals are drawn again from there.
app.post('/api/panoramas/:id/link/undo', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (!p.linkBack) return res.status(409).json({ error: 'There is no link to undo here.' });
  const { pose } = p.linkBack;
  delete p.linkBack;
  delete p.linkUndo;
  await dropMoveUndo(p);
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].redraw && queue[i].id === p.id) queue.splice(i, 1);
  if (pose) Object.assign(p, { pose, link: linkOf(pose) }); else { delete p.pose; delete p.link; }
  stopDrawing(p);                                  // a drawing of the linked place sees the pose replaced and tidies up
  await (jobs.get(p.id) || Promise.resolve()).catch(() => {});
  for (const f of AFTER_FILES) await fsp.rm(path.join(dirOf(p.id), f), { force: true });
  Object.assign(p, { after: null, drawing: null, rev: (p.rev || 1) + 1 });
  if (pose && canPlace(pose)) {
    p.drawing = 'Finding its place';
    enqueue({ id: p.id, redraw: true });
  }
  await save();
  res.json(publicView(p));
});

// Replace the objects placed on the ground of a panorama. Positions are metres on the
// ground plane relative to the camera; the catalogue of types lives in the client.
// Ground maps made by older rules are made again, one panorama at a time, while the
// server carries on: POST starts it (all that are out of date, or ?id= for one whatever
// its rules), GET says how far it has got. What people placed is left where it is.
const remap = { waiting: [], doing: null, done: 0, failed: [] };
async function remapNext() {
  if (remap.doing || !remap.waiting.length) return;
  const id = remap.doing = remap.waiting.shift();
  try {
    const p = panoramas.find((x) => x.id === id);
    if (p && p.status === 'done' && p.view) {
      const made = await groundMap.remake(dirOf(id), p.view);
      const still = panoramas.find((x) => x.id === id);
      if (made.error) { remap.failed.push(id); console.warn(`Ground mapping failed for ${id}: ${lastLine(made.error)}`); }
      else if (still && still.status === 'done') { await update(still, { ground: made, rev: (still.rev || 1) + 1 }); remap.done++; }
    }
  } catch (err) {
    remap.failed.push(id);
    console.warn(`Ground mapping failed for ${id}: ${err.message}`);
  }
  remap.doing = null;
  remapNext();
}
const remapState = () => ({
  outdated: panoramas.filter((p) => p.status === 'done' && groundMap.outdated(p.ground)).length,
  waiting: remap.waiting.length, doing: remap.doing, done: remap.done, failed: remap.failed,
});
app.get('/api/ground', (req, res) => res.json(remapState()));
app.post('/api/ground/remake', (req, res) => {
  if (!groundMap.can()) return res.status(409).json({ error: 'The depth model is not installed, so no ground map can be made.' });
  const one = typeof req.query.id === 'string' ? req.query.id : null;
  const ids = panoramas.filter((p) => p.status === 'done' && p.view && (one ? p.id === one : groundMap.outdated(p.ground))).map((p) => p.id);
  if (one && !ids.length) return res.status(404).json({ error: 'Not found.' });
  for (const id of ids) if (id !== remap.doing && !remap.waiting.includes(id)) remap.waiting.push(id);
  remapNext();
  res.json(remapState());
});

app.put('/api/panoramas/:id/objects', express.json({ limit: '200kb' }), async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const list = req.body && req.body.objects;
  const valid = Array.isArray(list) && list.length <= 300 && list.every((o) =>
    o && typeof o.id === 'string' && o.id.length <= 20 && /^[a-z-]{1,40}$/.test(o.type) &&
    [o.x, o.z, o.rot].every(Number.isFinite) && Math.abs(o.x) <= 300 && Math.abs(o.z) <= 300 &&
    (o.y === undefined || (Number.isFinite(o.y) && Math.abs(o.y) <= 100)) &&
    (o.k === undefined || (Number.isFinite(o.k) && o.k >= 0.05 && o.k <= 20)) &&
    (o.len === undefined || (Number.isFinite(o.len) && o.len >= 0.1 && o.len <= 10)) &&
    // When it was placed and last changed, in milliseconds: kept for the list of proposals.
    [o.added, o.at].every((t) => t === undefined || (Number.isFinite(t) && t > 0)) &&
    // A path's curve: how far its middle line is pushed sideways at each of its handles (path-curve.js).
    (o.curve === undefined || (Array.isArray(o.curve) && o.curve.length >= 2 && o.curve.length <= 61 && o.curve.every((v) => Number.isFinite(v) && Math.abs(v) <= 60))) &&
    // Where the handles stand along it (fractions, 0 to 1 in order) once any was added or taken away; as many as the curve has.
    (o.joints === undefined || (Array.isArray(o.joints) && o.joints.length >= 2 && o.joints.length <= 61 && o.joints[0] === 0 && o.joints[o.joints.length - 1] === 1 &&
      o.joints.every((v, i) => Number.isFinite(v) && (i === 0 || v > o.joints[i - 1])) && (o.curve === undefined || o.curve.length === o.joints.length))) &&
    // Objects kept together carry the same group name.
    (o.group === undefined || (typeof o.group === 'string' && /^[a-z0-9]{1,16}$/.test(o.group))));
  if (!valid) return res.status(400).json({ error: 'Invalid objects.' });
  p.objects = list.map(({ id, type, x, y, z, rot, k, len, added, at, curve, joints, group }) => ({ id, type, x, y, z, rot, k, len, added, at, curve, joints, group }));
  await save();
  res.json({ ok: true, count: p.objects.length });
});

// Deleting can be undone: the panoramas deleted last are kept aside, photos and all, until
// more than BIN_KEEPS have been deleted since or the server stops. `moving` is set while a
// panorama's stitching is still being stopped and its folder has not yet been put aside.
const BIN = path.join(DATA, '_deleted');
const BIN_KEEPS = 10;
const binned = new Map();   // id -> { p, moving, working }, oldest first
const putAside = async (id) => {
  await fsp.mkdir(BIN, { recursive: true });
  await fsp.rm(path.join(BIN, id), { recursive: true, force: true });
  await fsp.rename(dirOf(id), path.join(BIN, id));
};

app.delete('/api/panoramas/:id', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  panoramas = panoramas.filter((x) => x !== p);
  await save();
  const kept = { p, moving: false, working: p.status === 'queued' || p.status === 'stitching' };
  binned.set(p.id, kept);
  // The oldest ones kept are now gone for good.
  for (const [id, old] of binned) {
    if (binned.size <= BIN_KEEPS) break;
    if (old.moving) continue;
    binned.delete(id);
    await fsp.rm(path.join(BIN, id), { recursive: true, force: true }).catch(() => {});
  }
  stopDrawing(p);
  if (running && running.id === p.id) {
    // Being stitched right now: the step under way is stopped, and the stitcher puts
    // the files aside once it has let go of them (see pump).
    kept.moving = true;
    running.cancelled = true;
    if (running.stop) running.stop();
  } else {
    await (jobs.get(p.id) || Promise.resolve()).catch(() => {});   // a drawing under way lets go first
    await putAside(p.id).catch(() => { binned.delete(p.id); return fsp.rm(dirOf(p.id), { recursive: true, force: true }); });
  }
  res.json({ ok: true, canUndo: binned.has(p.id) });
});

// Bring back a deleted panorama that is still kept. One that was waiting or being stitched
// is stitched from the start.
app.post('/api/panoramas/:id/restore', async (req, res) => {
  const kept = binned.get(req.params.id);
  if (!kept) return res.status(409).json({ error: 'That panorama can no longer be brought back.' });
  if (kept.moving) return res.status(409).json({ error: 'Its stitching is still being stopped. Try again in a moment.', later: true });
  const { p, working } = kept;
  binned.delete(p.id);
  await fsp.rm(dirOf(p.id), { recursive: true, force: true });
  await fsp.rename(path.join(BIN, p.id), dirOf(p.id));
  // Stopping its stitching marked it as failed; it was not, so it waits to be stitched again.
  if (working) { Object.assign(p, { status: 'queued', stage: 'Waiting to stitch' }); delete p.error; delete p.gaps; }
  panoramas.push(p);
  await save();
  if (p.status === 'queued') {
    for (let i = queue.length - 1; i >= 0; i--) if ((queue[i].id || queue[i]) === p.id) queue.splice(i, 1);
    enqueue(p.id);
  }
  res.json(publicView(p));
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
        ? `Upload at most ${req.path === '/api/photos' ? MAX_BULK : MAX_PHOTOS} photos${req.path === '/api/photos' ? ' at a time' : ''}.`
        : err.code === 'LIMIT_FILE_SIZE'
          ? 'Each photo must be under 60 MB.'
          : 'Upload failed.';
    return res.status(400).json({ error: message });
  }
  next(err);
});

// A small copy of one uploaded photo (numbered from 1 in upload order), made when first
// asked for and kept beside the originals.
app.get('/api/panoramas/:id/small/:n', async (req, res) => {
  const p = panoramas.find((x) => x.id === req.params.id);
  const n = Number(req.params.n);
  if (!p || !Number.isInteger(n) || n < 1 || n > (p.photoCount || 0)) return res.status(404).end();
  const name = `${String(n).padStart(2, '0')}.jpg`;
  const small = path.join(dirOf(p.id), 'small', name);
  try {
    if (!fs.existsSync(small)) {
      await fsp.mkdir(path.dirname(small), { recursive: true });
      await exec('sips', ['-s', 'format', 'jpeg', '--resampleHeight', '160', path.join(dirOf(p.id), 'originals', name), '--out', small]);
    }
    res.set('Cache-Control', 'max-age=3600').sendFile(small);
  } catch {
    res.status(404).end();
  }
});

app.use('/files', express.static(DATA, { maxAge: '1h' }));
app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet/dist')));
app.use('/vendor/maplibre', express.static(path.join(__dirname, 'node_modules/maplibre-gl/dist')));
app.use('/vendor/pannellum', express.static(path.join(__dirname, 'node_modules/pannellum/build')));
app.use(express.static(path.join(__dirname, 'public')));

// Jobs interrupted by a restart go back in the queue.
for (const p of panoramas) {
  if (p.drawing) p.drawing = null;   // a drawing cut short is simply asked for again
  delete p.linkUndo;
  delete p.linkBack;
  delete p.moveUndo;                 // undo is for the sitting in which the pin was moved
  if (p.status === 'queued' || p.status === 'stitching') {
    p.status = 'queued';
    p.stage = 'Waiting to stitch';
    enqueue(p.id);
  }
}

app.listen(PORT, '127.0.0.1', () => {
  console.log(`CityEdit panorama map: http://localhost:${PORT}`);
  fsp.rm(BIN, { recursive: true, force: true }).catch(() => {});   // deleted panoramas kept for undo last only while the server runs
  // Panoramas stored before copies were counted: note how many of each one's photos are copies.
  (async () => {
    let noted = false;
    for (const p of panoramas) {
      if (p.copies !== undefined || p.status === 'queued' || p.status === 'stitching') continue;
      p.copies = (await copiesIn(p.id)).size;
      noted = true;
    }
    if (noted) await save();
  })().catch((err) => console.warn('Could not count copied photos:', err.message));
  if (!fs.existsSync(DEPTH_MODEL)) console.warn(`Depth model not found at ${DEPTH_MODEL}. Objects will be placed on a flat plane; see README.md.`);
  if (!fs.existsSync(HUGIN)) console.warn(`Hugin not found at ${HUGIN}. Stitching will fail until it is installed; see README.md.`);
  if (AFTER_RENDER && !fs.existsSync(BLENDER)) console.warn(`Blender not found at ${BLENDER}. Proposals cannot be rendered into panoramas until it is installed; see README.md.`);
});
