/* Curving a placed path: a bike lane, a crosswalk, a flight of stairs.
 *
 * A path is placed straight, running front to back. Its curve is a list of numbers, one for
 * each of the handles spread along it, one every two metres or so (a longer path has more): how far, in metres, the path's middle line
 * is pushed sideways there. The middle line runs smoothly through all of them. A dragged
 * handle takes the one next to it on each side a quarter of the way, so the path turns
 * tightly at that spot and the rest stays where it was.
 * A path with no curve (or all zeros) is straight.
 *
 * Shapes stay boxes: a long box is cut into short slices that each follow the line, and
 * a short one (a post, a tree, a stripe) rides along it whole, turned to face the way the
 * path runs there.
 *
 * The planner keeps the curve on the object (obj.curve), draws through `bend`, and moves
 * handles; nothing here knows about the page.
 *   PathCurve.can(item)                       whether a catalogue type can be curved
 *   PathCurve.slices(parts)                   the parts, long ones cut up
 *   PathCurve.bend(curve, bounds, lx, lz, about) -> [lx, lz]   where a spot of the straight shape goes
 *   PathCurve.handles(bounds)                 the spots of the handles on the straight shape, [[0, lz] ...]
 *   PathCurve.moved(curve, i, offset, long)   the curve with handle i pushed to offset (null when straight)
 *   PathCurve.fitted(curve, long)             the curve for a path whose length is now `long`
 *   PathCurve.added(curve, joints, long, f)   a joint added a fraction f of the way along
 *   PathCurve.removed(curve, joints, long, i) joint i taken away
 * `joints` (the last argument of the others) is where a path's own handles stand, once any was
 * added or taken away; without it they are spread evenly.
 */
window.PathCurve = (function () {
  const SPACING = 2;      // metres between one handle and the next, as near as the path's length allows
  const FEWEST = 3, MOST = 61;   // handles along a path, ends included
  const SLICE = 0.35;     // metres; the longest a slice of a long box is
  const LONG = 1.5;       // metres; a box longer than this is cut into slices
  const SNAP = 0.15;      // metres; a handle left this near the straight line is put on it
  const FARTHEST = 60;    // metres; the farthest a handle can be pushed

  const can = (item) => !!item && item.stretch === 'd';

  /** How many handles a path of this length has: one every SPACING metres, so a path made longer gains handles. */
  const count = (long) => Math.max(FEWEST, Math.min(MOST, Math.round(long / SPACING) + 1));

  // Where the handles stand along the path, as fractions of its length (0 at one end, 1 at
  // the other): evenly spread, unless the path has joints of its own (`at`), added or taken
  // away by hand.
  const even = (n) => Array.from({ length: n }, (_, i) => i / (n - 1));
  const spots = (n, at) => (at && at.length === n ? at : even(n));

  // The middle line's sideways offset and its rate of change, a fraction f (0..1) of the way along:
  // a smooth curve through the handles' offsets, leaving each handle in the direction from the
  // handle before it to the one after. (Evenly spread, this is a Catmull-Rom curve.)
  function offsetAt(curve, f, at = null) {
    const n = curve.length - 1, t = spots(n + 1, at);
    const u = Math.max(0, Math.min(1, f));
    let i = 0;
    while (i < n - 1 && u > t[i + 1]) i++;
    // Past each end the line runs straight on, as its last stretch does.
    const lean = (k) => { const a = Math.max(0, k - 1), b = Math.min(n, k + 1); return ((curve[b] || 0) - (curve[a] || 0)) / (t[b] - t[a]); };
    const h = t[i + 1] - t[i], s = (u - t[i]) / h;
    const p1 = curve[i] || 0, p2 = curve[i + 1] || 0, m1 = lean(i) * h, m2 = lean(i + 1) * h;
    const s2 = s * s, s3 = s2 * s;
    return [(2 * s3 - 3 * s2 + 1) * p1 + (s3 - 2 * s2 + s) * m1 + (-2 * s3 + 3 * s2) * p2 + (s3 - s2) * m2,
      ((6 * s2 - 6 * s) * p1 + (3 * s2 - 4 * s + 1) * m1 + (-6 * s2 + 6 * s) * p2 + (3 * s2 - 2 * s) * m2) / h];
  }

  // Where the spot (lx, lz) of the straight shape lies once curved. With `about` (the middle
  // of a short box), the box is carried whole: moved and turned with the line at its middle.
  function bend(curve, bounds, lx, lz, about = null, at = null) {
    const long = bounds.z1 - bounds.z0;
    if (!(long > 1e-6)) return [lx, lz];
    const [ax, az] = about || [lx, lz];
    const zc = Math.max(bounds.z0, Math.min(bounds.z1, az));   // past an end the line runs on straight
    const [off, perF] = offsetAt(curve, (zc - bounds.z0) / long, at);
    const lean = perF / long;                                  // sideways metres per metre along
    const norm = Math.hypot(lean, 1);
    const tx = lean / norm, tz = 1 / norm;                     // along the line; across it is (tz, -tx)
    const across = about ? ax + (lx - ax) : lx, more = (az - zc) + (about ? lz - az : 0);
    return [off + across * tz + more * tx, zc - across * tx + more * tz];
  }

  const slices = (parts) => parts.flatMap((part) => {
    if (part.fixed || part.d <= LONG) return [part];
    const n = Math.ceil(part.d / SLICE), d = part.d / n, from = (part.dz || 0) - part.d / 2;
    // `sliced` says which end of the whole box a slice is, if either: 'first', 'last', or 'middle'.
    return Array.from({ length: n }, (_, i) => ({ ...part, d, dz: from + d * (i + 0.5), sliced: i === 0 ? 'first' : i === n - 1 ? 'last' : 'middle' }));
  });

  const handles = (bounds, at = null) => (at || even(count(bounds.z1 - bounds.z0))).map((f) => [0, bounds.z0 + (bounds.z1 - bounds.z0) * f]);

  // A curve for a path that has changed length: the same line, read off at the handles the
  // path has now. The curve itself when it already has that many.
  // A path with joints of its own keeps them: they spread out with it.
  function fitted(curve, long, at = null) {
    const n = count(long);
    if (!curve || at || curve.length === n) return curve;
    const next = Array.from({ length: n }, (_, i) => +offsetAt(curve, i / (n - 1))[0].toFixed(2));
    return next.some((v) => v) ? next : null;
  }

  // A dragged handle takes the one next to it on each side a little of the way, enough to
  // round the bend without spreading it: the path turns tightly at the handle. The
  // neighbours can then be dragged on their own.
  const CARRIES = [1, 0.25];
  function moved(curve, i, offset, long, at = null) {
    const n = at ? at.length : curve ? curve.length : count(long);
    const next = Array.from({ length: n }, (_, k) => (curve && curve[k]) || 0);
    const by = Math.max(-FARTHEST, Math.min(FARTHEST, offset)) - next[i];
    for (let k = 0; k < n; k++) {
      const v = next[k] + by * (CARRIES[Math.abs(k - i)] || 0);
      next[k] = Math.abs(v) < SNAP ? 0 : +v.toFixed(2);
    }
    return next.some((v) => v) ? next : null;
  }

  // ----- joints of the path's own -----
  // A handle can be added anywhere along a path, for a tighter bend than the even ones give,
  // and any but the two ends taken away. From then on the path keeps its own list of where
  // they stand (`joints`, fractions of its length), next to its curve.
  const CLOSEST = 0.3;    // metres; a joint is not added nearer than this to another
  const flat = (curve) => (curve.some((v) => v) ? curve : null);

  /** A joint added a fraction f of the way along, on the line as it is: { curve, joints, i }, or null where one stands already. */
  function added(curve, at, long, f) {
    const joints = [...(at || even(curve ? curve.length : count(long)))];
    const offsets = curve ? [...curve] : joints.map(() => 0);
    if (!(f > 0 && f < 1) || joints.length >= MOST || joints.some((t) => Math.abs(t - f) * long < CLOSEST)) return null;
    const i = joints.findIndex((t) => t > f);
    const here = +offsetAt(offsets, f, joints)[0].toFixed(2);
    joints.splice(i, 0, +f.toFixed(4));
    offsets.splice(i, 0, here);
    return { curve: flat(offsets), joints, i };
  }

  /** Joint i taken away: { curve, joints }, or null for an end, which stays. */
  function removed(curve, at, long, i) {
    const joints = [...(at || even(curve ? curve.length : count(long)))];
    if (!(i > 0 && i < joints.length - 1)) return null;
    const offsets = curve ? [...curve] : joints.map(() => 0);
    joints.splice(i, 1);
    offsets.splice(i, 1);
    return { curve: flat(offsets), joints };
  }

  return { can, count, bend, slices, handles, fitted, moved, added, removed, offsetAt };
})();
