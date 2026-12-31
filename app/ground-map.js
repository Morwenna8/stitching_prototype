// The ground map of a panorama: pipeline/depth.py's picture of how far away the ground is
// in every direction, which the viewer stands placed objects on.
//
// `make` runs depth.py in a work folder that holds pano.jpg and pano.json and puts the
// map beside the panorama's other files. `remake` does the same for a panorama stitched
// earlier, whose work folder is gone: a folder is set up again from the panorama itself.
// A map carries the number of the rules it was made by (RULES, from depth.py), so maps
// made by older rules can be found and made again.
//
// It is told how to run a program and where things are; it keeps no state of its own.
//   const groundMap = require('./ground-map')({ exec, python, pipeline, depthModel, segmentModel });
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

/** The rules the newest maps are made by: 2 = fences, railings, poles and vehicles are
 *  never ground, whatever their tops look like. Keep in step with depth.py. */
const RULES = 2;

module.exports = ({ exec, python, pipeline, depthModel, segmentModel }) => {
  const can = () => fs.existsSync(depthModel);

  /** Map the ground of the panorama in `work`, and put the map in `dir`. Resolves to what
   *  is kept about it, or to { error } with depth.py's last words. */
  async function make(work, dir, { onStart } = {}) {
    const labels = fs.existsSync(segmentModel) ? [`--segment=${segmentModel}`] : [];
    const depth = await exec(python, [path.join(pipeline, 'depth.py'), work, depthModel, ...labels], { onStart });
    if (depth.code !== 0) return { error: depth.out };
    const { width, height, tMin, tMax, cameraHeight, replaceable, rules } = JSON.parse(await fsp.readFile(path.join(work, 'ground.json'), 'utf8'));
    await fsp.copyFile(path.join(work, 'ground.png'), path.join(dir, 'ground.png'));
    return { width, height, tMin, tMax, cameraHeight, replaceable: !!replaceable, rules: rules || 1 };
  }

  /** Map again the ground of a finished panorama: `dir` holds its pano.jpg, `view` is how
   *  wide and tall it is ({ haov, vaov, voffset }). */
  async function remake(dir, view) {
    const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'ground-'));
    try {
      await fsp.copyFile(path.join(dir, 'pano.jpg'), path.join(work, 'pano.jpg'));
      await fsp.writeFile(path.join(work, 'pano.json'), JSON.stringify({ haov: view.haov, vaov: view.vaov, voffset: view.voffset || 0 }));
      return await make(work, dir);
    } finally {
      await fsp.rm(work, { recursive: true, force: true });
    }
  }

  /** Whether a panorama's map was made by older rules than today's. */
  const outdated = (ground) => !!ground && (ground.rules || 1) < RULES;

  return { can, make, remake, outdated, RULES };
};
