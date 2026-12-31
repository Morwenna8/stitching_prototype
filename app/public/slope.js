/* The slope of the ground under a placed object, so that it lies on a hillside rather than
 * standing level with one half buried and the other in the air.
 *
 * The terrain map says, for a direction from the camera, how far away the ground is. From
 * that, the ground's height is read at a grid of spots under the object's footprint, and
 * the plane that best fits those heights gives the slope: [east, north], metres of rise
 * per metre. Only ground the camera sees is known, so past a crest or behind a wall the
 * fit uses the spots it has; with too few, or on ground nearly level, there is no slope.
 *
 *   Slope.fit(distanceAlong, obj, bounds) -> [gx, gz] or null
 *     distanceAlong(d): metres to the ground along the unit ray d = [x, y, z], or null
 *     obj: { x, z, rot, k } as the planner keeps it; bounds: its footprint { x0, x1, z0, z1 }
 *   Slope.flat(part) -> whether a box lies along the slope (a slab, a fence, a seat) rather
 *     than standing level on it (a post, a wall, a tree)
 *
 * It knows nothing of the page: the planner gives it the terrain and draws with the answer.
 */
window.Slope = (function () {
  const RAD = Math.PI / 180;
  const LEVEL = Math.tan(3 * RAD);      // gentler than this is drawn level: the terrain map is not that exact
  const STEEPEST = Math.tan(35 * RAD);  // a steeper fit is drawn at this
  const REACH = 1.5;                    // metres to each side read at least, however small the object
  const GRID = 4;                       // spots read along each side of the footprint
  const PITCH_FROM = -85, PITCH_TO = 25, PITCH_STEP = 0.5;   // degrees, the sight lines tried for one spot
  const TALLEST_FLAT = 1.5;             // metres; a taller box always stands level

  // The ground's height (metres from the camera, up) at a spot east and north of the camera,
  // or null where the camera does not see ground there. Sight lines toward the spot are
  // tried from the steepest up: the ground is where one lands at the spot's distance.
  function heightAt(distanceAlong, east, north) {
    const far = Math.hypot(east, north);
    if (far < 1e-6) return null;
    const sa = east / far, ca = north / far;
    let before = null;
    for (let pitch = PITCH_FROM; pitch <= PITCH_TO; pitch += PITCH_STEP) {
      const sp = Math.sin(pitch * RAD), cp = Math.cos(pitch * RAD);
      const t = distanceAlong([sa * cp, sp, ca * cp]);
      if (t === null) { before = null; continue; }
      const here = [t * cp, t * sp];
      if (before && (before[0] - far) * (here[0] - far) <= 0) {
        const span = here[0] - before[0];
        const f = Math.abs(span) < 1e-9 ? 0 : (far - before[0]) / span;
        return before[1] + (here[1] - before[1]) * f;
      }
      before = here;
    }
    return null;
  }

  // The plane y = a + gx * x + gz * z nearest the spots [x, z, y]; null when they do not span a plane.
  function plane(spots) {
    const n = spots.length;
    if (n < 4) return null;
    let sx = 0, sz = 0, sy = 0;
    for (const [x, z, y] of spots) { sx += x; sz += z; sy += y; }
    const mx = sx / n, mz = sz / n, my = sy / n;
    let xx = 0, xz = 0, zz = 0, xy = 0, zy = 0;
    for (const [x, z, y] of spots) {
      const dx = x - mx, dz = z - mz, dy = y - my;
      xx += dx * dx; xz += dx * dz; zz += dz * dz; xy += dx * dy; zy += dz * dy;
    }
    const det = xx * zz - xz * xz;
    if (det < 1e-6 * (xx + zz) ** 2 || det <= 0) return null;   // the spots lie along one line
    const gx = (xy * zz - zy * xz) / det, gz = (zy * xx - xy * xz) / det;
    return { gx, gz, at: (x, z) => my + gx * (x - mx) + gz * (z - mz) };
  }

  function fit(distanceAlong, obj, bounds) {
    const k = obj.k > 0 ? obj.k : 1;   // the person's own correction to the distance: the terrain is read uncorrected
    const s = Math.sin(obj.rot * RAD), c = Math.cos(obj.rot * RAD);
    const x0 = Math.min(bounds.x0, -REACH), x1 = Math.max(bounds.x1, REACH), z0 = Math.min(bounds.z0, -REACH), z1 = Math.max(bounds.z1, REACH);
    let spots = [];
    for (let i = 0; i < GRID; i++) {
      for (let j = 0; j < GRID; j++) {
        const lx = x0 + ((x1 - x0) * i) / (GRID - 1), lz = z0 + ((z1 - z0) * j) / (GRID - 1);
        const ox = lx * c + lz * s, oz = -lx * s + lz * c;
        const y = heightAt(distanceAlong, (obj.x + ox) / k, (obj.z + oz) / k);
        if (y !== null) spots.push([ox, oz, y * k]);
      }
    }
    let found = plane(spots);
    if (!found) return null;
    // One spot read off a tree trunk or a kerb should not tip the whole object: the spots
    // farthest from the first fit are left out of a second.
    const off = spots.map(([x, z, y]) => Math.abs(y - found.at(x, z)));
    const typical = [...off].sort((a, b) => a - b)[Math.floor(off.length / 2)];
    const kept = spots.filter((_, i) => off[i] <= Math.max(0.3, 2.5 * typical));
    if (kept.length < spots.length) found = plane(kept) || found;
    const steep = Math.hypot(found.gx, found.gz);
    if (steep < LEVEL) return null;
    const scale = Math.min(1, STEEPEST / steep);
    return [found.gx * scale, found.gz * scale];
  }

  const flat = (part) => part.h <= TALLEST_FLAT && Math.max(part.w, part.d) > 2 * part.h;

  return { fit, flat, heightAt };
})();
