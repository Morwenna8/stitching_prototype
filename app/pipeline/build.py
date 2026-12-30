"""Align, place and render a panorama with Hugin from match.py's control points.

Usage: python3 build.py <work_dir> <hugin_dir> [full_circle_width]

Runs of linked neighbours are aligned by Hugin's optimiser. Then either:
  * everything is linked in a ring            -> 360 panorama
  * one run that does not reach all the way   -> partial panorama
  * several runs that together span a circle  -> 360 panorama, with the unlinked
    joins sharing the leftover angle equally (placed by estimate, not matching)

Writes <work_dir>/pano.jpg and <work_dir>/pano.json.
"""
import json
import math
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
FULL_CIRCLE_MIN = 330.0   # degrees a single run must cover to be closed into a 360
MAX_LOST = 0.003    # share of what the photos show that a blend may leave black
MAX_MEND = 0.05     # up to this share lost, the blend is kept and only the loss is laid in from the photos
MAX_FILL_DEG = 20.0       # widest gap between photos that is painted over; wider ones stay black
PATCH = 10                # half the side, in pixels, of the pieces of picture copied into a gap
REACH = (380, 60)         # how far sideways, and up or down, a piece may be copied from
RING_COVERAGE_MIN = 0.9   # photos must cover this share of 360 for gaps to be estimated
COMPASS_SPAN_MIN = 180.0  # degrees the linked runs must cover for the compass to set the lens angle
COMPASS_LENS_MAX = 0.07   # largest share the compass may change the lens angle by


def run(cmd):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if r.returncode != 0:
        tail = (r.stderr or r.stdout).strip().splitlines()[-3:]
        sys.exit(f"{Path(str(cmd[0])).name} failed: {' | '.join(tail)}")
    return r.stdout


def lit(path):
    """Where a rendered picture has something to show: covered, and not plain black."""
    im = np.asarray(Image.open(path).convert("RGBA"))
    return (im[..., 3] > 0) & (im[..., :3].max(axis=2) >= 8)


def blend(enblend, options, out, layers, steered=None):
    """Blend the rendered photos into one image.

    Where joins were placed by estimate, neighbouring photos can touch along a strip
    only a pixel or two wide, or not at all. enblend's usual way of finding seams
    stops with an error on such strips, or finishes with part of a photo painted
    black. So the result is checked against what the photos show, and there are two
    fallbacks: enblend's slower full-size seam search, and failing that the photos
    simply laid over one another.
    """
    shown = None
    for layer in layers:
        shown = lit(layer) if shown is None else shown | lit(layer)

    def overlaid():
        canvas = None
        for layer in layers:
            im = Image.open(layer).convert("RGBA")
            canvas = im if canvas is None else Image.alpha_composite(canvas, im)
        return canvas

    def mend(lost, picture):
        """Keep the blend, and lay the photos in only where it came out black."""
        print(f"mending the {lost:.1%} the blend lost from the photos themselves", flush=True)
        got = np.asarray(picture)
        hole = shown & ~((got[..., 3] > 0) & (got[..., :3].max(axis=2) >= 8))
        mended = got.copy()
        mended[hole] = np.asarray(overlaid())[hole]
        Image.fromarray(mended).save(out)

    best = None            # (share lost, the blended picture) of the better attempt
    tries = ([[steered]] if steered else []) + [[], ["--fine-mask"]]
    for extra in tries:
        out.unlink(missing_ok=True)
        r = subprocess.run([str(c) for c in [enblend] + options + extra + ["-o", out] + layers],
                           capture_output=True, text=True)
        if r.returncode == 0 and out.exists():
            lost = (shown & ~lit(out)).sum() / max(shown.sum(), 1)
            if lost <= MAX_LOST:
                return
            print(f"blend blacked out {lost:.1%} of what the photos show", flush=True)
            if extra == [steered] and lost <= MAX_MEND:
                # Steered seams are worth keeping: what they lose is slivers at the ragged
                # top and bottom, where a photo's seam runs past the photo's own edge.
                return mend(lost, Image.open(out).convert("RGBA"))
            if best is None or lost < best[0]:
                best = (lost, Image.open(out).convert("RGBA"))
        print("blending again with the blender's own seams" if extra == [steered]
              else "blending again with full-size seams" if not extra else "blend not clean", flush=True)
    if best is not None and best[0] <= MAX_MEND:
        return mend(*best)
    print("laying photos over one another", flush=True)
    overlaid().save(out)


# ---------- seam steering ----------
#
# Where two photos overlap, either could be shown. The seam is the line where the
# panorama switches from one to the other. Left to itself the blender keeps that line
# near the middle of the overlap, and cuts through whatever stands there: a pole a
# metre from the camera sits in a different place in each photo, and comes out in
# offset pieces. So the line is chosen here: for each join, the path from the top of
# the overlap to the bottom along which the two photos differ least, which runs round
# such things and leaves each whole, from one photo. The blender is then given those
# lines and only blends across them.
STEER_SCALE = 4          # the photos are compared at a quarter of the panorama's size
STEER_STEP = 2           # columns the line may move sideways from one row to the next
STEER_EDGE = 8           # reduced pixels from the overlap's sides the line prefers to keep


def seam_path(ga, ma, gb, mb):
    """The least-different path down the overlap of two reduced photos.

    ga, gb: grey pictures (float32); ma, mb: where each has something to show.
    Returns the path's column for every row, or None when they do not overlap.
    """
    import cv2
    both = ma & mb
    rows = np.flatnonzero(both.sum(axis=1) >= 6)
    if len(rows) < 20:
        return None
    y0, y1 = rows[0], rows[-1] + 1
    gain = ga[both].mean() / max(gb[both].mean(), 1.0)          # even out exposure

    def detail(g, m):
        g = np.where(m, g, 0).astype(np.float32)
        return g - cv2.GaussianBlur(g, (0, 0), 6)

    diff = np.abs(detail(ga, ma) - detail(gb * gain, mb)) + 0.25 * np.abs(ga - gb * gain)
    diff = cv2.GaussianBlur(diff, (0, 0), 1.5)
    # Near the overlap's own sides there is no room left to blend: dearer there.
    inside = cv2.distanceTransform(both.astype(np.uint8), cv2.DIST_L2, 3)
    cost = diff + 1.0 + 30.0 * np.clip(1 - inside / STEER_EDGE, 0, 1)
    cost[~both] = 1e6
    cost = cost[y0:y1].astype(np.float64)
    h, w = cost.shape
    total = np.empty_like(cost)
    came = np.zeros((h, w), np.int8)
    total[0] = cost[0]
    steps = range(-STEER_STEP, STEER_STEP + 1)
    for y in range(1, h):
        best = None
        for d in steps:
            prev = np.full(w, np.inf)
            if d >= 0:
                prev[: w - d] = total[y - 1, d:]
            else:
                prev[-d:] = total[y - 1, : w + d]
            prev = prev + 0.4 * abs(d)
            if best is None:
                best, arg = prev, np.full(w, d, np.int8)
            else:
                better = prev < best
                best, arg = np.where(better, prev, best), np.where(better, d, arg)
        total[y] = cost[y] + best
        came[y] = arg
    x = int(total[-1].argmin())
    path = np.empty(h, int)
    for y in range(h - 1, -1, -1):
        path[y] = x
        x += int(came[y, x])
    full = np.empty(ga.shape[0], float)
    full[y0:y1] = path
    full[:y0], full[y1:] = path[0], path[-1]
    return full


def steer(layers, closed, out_dir):
    """Choose every seam and write them as the masks enblend loads; returns its option.

    layers: the rendered photos in the panorama's order, left to right. closed: the
    last also meets the first. Returns None when the seams cannot be laid out this way
    (the blender then finds its own).
    """
    import cv2
    n = len(layers)
    if n < 2:
        return None
    alphas, greys, smalls = [], [], []
    rows = None
    for f in layers:
        im = np.asarray(Image.open(f).convert("RGBA"))
        a = im[..., 3] > 0
        rows = a.any(axis=1) if rows is None else rows | a.any(axis=1)
        alphas.append(a)
        g = cv2.cvtColor(im[..., :3], cv2.COLOR_RGB2GRAY)
        greys.append(cv2.resize(g, None, fx=1 / STEER_SCALE, fy=1 / STEER_SCALE, interpolation=cv2.INTER_AREA).astype(np.float32))
        smalls.append(cv2.resize(a.astype(np.uint8), None, fx=1 / STEER_SCALE, fy=1 / STEER_SCALE, interpolation=cv2.INTER_AREA) > 0)
    H, W = alphas[0].shape
    r0, r1 = np.flatnonzero(rows)[[0, -1]]
    r1 += 1
    alphas = [np.ascontiguousarray(a[r0:r1]) for a in alphas]
    h = r1 - r0
    wraps = [bool(a[:, 0].any() and a[:, -1].any()) for a in alphas]
    if not closed and any(wraps):
        return None

    def centre(a):                                  # the middle column of a photo, round the circle
        cols = np.flatnonzero(a.any(axis=0))
        ang = cols * 2 * math.pi / W
        return (math.atan2(np.sin(ang).mean(), np.cos(ang).mean()) % (2 * math.pi)) * W / (2 * math.pi)

    mids = [centre(a) for a in alphas]
    sw = greys[0].shape[1]
    ys = (np.arange(r0, r1) + 0.5) / STEER_SCALE - 0.5        # each band row, in reduced rows
    seams = []                                                   # per join: its column on every band row
    for k in range(n if closed else n - 1):
        j = (k + 1) % n
        # Turn the picture so this join sits in the middle, clear of the picture's edge.
        gap = (mids[j] - mids[k]) % W
        middle = (mids[k] + gap / 2) % W
        shift = int(round((W / 2 - middle) / STEER_SCALE))
        ga, gb, ma, mb = (np.roll(x, shift, axis=1) for x in (greys[k], greys[j], smalls[k], smalls[j]))
        path = seam_path(ga, ma, gb, mb)
        if path is None:
            path = np.full(ga.shape[0], sw / 2.0)                # nothing shared: halfway between the two
        cols = np.interp(ys, np.arange(len(path)), path)
        seams.append(((cols - shift + 0.5) * STEER_SCALE) % W)

    # Which photo each pixel comes from: the one between the seam on its left and the
    # seam on its right.
    x = np.arange(W)[None, :]
    meant = [_meant(k, seams, x, W, n, closed) for k in range(n)]
    anything = np.zeros((h, W), bool)
    for a in alphas:
        anything |= a
    label = np.full((h, W), -1, np.int16)
    have = ~anything                                             # nothing to settle where no photo shows anything
    for k in range(n):
        take = ~have & meant[k] & alphas[k]
        label[take] = k
        have |= take
    # A photo cannot give what it does not show: such pixels go to a neighbour that does,
    # the nearest in the sweep first.
    for d in (1, 2):
        for sign in (1, -1):
            for k in range(n):
                src = (k + sign * d) % n if closed else k + sign * d
                if not 0 <= src < n or have.all():
                    continue
                take = ~have & meant[k] & alphas[src]
                label[take] = src
                have |= take
    for k in range(n):                                           # anything still unclaimed that some photo shows
        if have.all():
            break
        take = ~have & alphas[k]
        label[take] = k
        have |= take
    del meant

    out_dir.mkdir(exist_ok=True)
    for old in out_dir.glob("mask-*.tif"):
        old.unlink()
    shown = alphas[0].copy()
    for k in range(1, n):
        union = shown | alphas[k]
        ys_, xs_ = np.nonzero(union)
        box = (slice(ys_.min(), ys_.max() + 1), slice(xs_.min(), xs_.max() + 1))
        # White: take the new photo. Also where it alone shows something for now.
        white = (label == k) | (alphas[k] & ~shown)
        tif = Image.fromarray((white[box] * 255).astype(np.uint8))
        for digits in (1, 2, 3):                                 # enblend pads the number to the count's width
            tif.save(out_dir / f"mask-{k:0{digits}d}.tif")
        shown = union
    return f"--load-masks={out_dir}/mask-%n.tif"


def _meant(k, seams, x, W, n, closed):
    """Where photo k was meant to be shown, by the seams alone."""
    if closed:
        left, right = seams[k - 1][:, None], seams[k][:, None]
        width = (right - left) % W
        width = np.where(width > W / 2, 0, width)
        return ((x - left) % W) < width
    mine = np.ones((len(seams[0]), W), bool)
    if k > 0:
        mine &= x > seams[k - 1][:, None]
    if k < n - 1:
        mine &= x <= seams[k][:, None]
    return mine


# Where two photos overlap, the same things should sit in the same place. They do not
# when the camera moved between the two shots: near things shift against far ones, and
# no turn of the camera lines up both. A join is called out when a good part of what
# its two photos share sits apart by more than a blend can hide.
SEAM_APART = 0.0025     # of the panorama's width: further apart than this shows as a double
SEAM_SHARE = 0.25       # share of the matched things that must be that far apart
BEND_FROM = 0.5         # joins with at least this share too far apart are bent to agree (bend.py)
BEND_HELPS = 0.5        # a bend is kept only if it leaves at most this much of that share


def seam_check(layers, pairs):
    """How well neighbouring rendered photos agree where they overlap.

    pairs: (a, b) indices into layers. Returns {(a, b): {"matches", "medianPx",
    "apartShare"}} for the pairs that overlap enough to tell.
    """
    import cv2
    sift = cv2.SIFT_create(3000)
    cache, found = {}, {}

    def load(i):
        if i not in cache:
            cache.clear() if len(cache) > 2 else None
            cache[i] = np.asarray(Image.open(layers[i]).convert("RGBA"))
        return cache[i]

    for a, b in pairs:
        A, B = load(a), load(b)
        both = (A[..., 3] > 0) & (B[..., 3] > 0)
        cols = both.any(axis=0)
        if cols[0] and cols[-1]:                     # the overlap straddles the picture's edge
            A, B, both = (np.roll(x, A.shape[1] // 2, axis=1) for x in (A, B, both))
        ys, xs = np.nonzero(both)
        if len(ys) < 5000:
            continue
        box = (slice(ys.min(), ys.max() + 1), slice(xs.min(), xs.max() + 1))
        ga = cv2.cvtColor(np.ascontiguousarray(A[box][..., :3]), cv2.COLOR_RGB2GRAY)
        gb = cv2.cvtColor(np.ascontiguousarray(B[box][..., :3]), cv2.COLOR_RGB2GRAY)
        ka, da = sift.detectAndCompute(ga, both[box].astype(np.uint8))
        kb, db = sift.detectAndCompute(gb, both[box].astype(np.uint8))
        if da is None or db is None or len(ka) < 20 or len(kb) < 20:
            continue
        knn = cv2.BFMatcher(cv2.NORM_L2).knnMatch(da, db, k=2)
        apart = np.array([math.dist(ka[m[0].queryIdx].pt, kb[m[0].trainIdx].pt)
                          for m in knn if len(m) == 2 and m[0].distance < 0.7 * m[1].distance])
        # Matches very far apart are look-alikes, not the same thing seen twice.
        apart = apart[apart < 0.012 * A.shape[1]]
        if len(apart) < 30:
            continue
        found[(a, b)] = {"matches": int(len(apart)), "medianPx": round(float(np.median(apart)), 1),
                         "apartShare": round(float((apart > SEAM_APART * A.shape[1]).mean()), 3)}
    return found


def bend_bad_joins(layers, seams):
    """Bend the joins whose photos disagree badly, keeping each bend only if it helped.

    seams: seam_check's findings, updated here for the joins that stay bent. Returns
    [[left photo, right photo, share before, share after]], photos numbered from 1.
    A bend that fails for any reason leaves the two photos as they were.
    """
    import shutil
    import bend
    kept_bends = []
    for (a, b), q in list(seams.items()):
        if q["apartShare"] < BEND_FROM:
            continue
        spare = {i: Path(str(layers[i]) + ".unbent") for i in (a, b)}
        for i, copy in spare.items():
            shutil.copy(layers[i], copy)
        helped, now = False, None
        try:
            if bend.bend_join(layers[a], layers[b]) is not None:
                now = seam_check(layers, [(a, b)]).get((a, b))
                helped = now is not None and now["apartShare"] <= q["apartShare"] * BEND_HELPS
        except Exception as e:
            print(f"join {a + 1}-{b + 1} could not be bent: {e}", flush=True)
        if helped:
            seams[(a, b)] = now
            kept_bends.append([a + 1, b + 1, q["apartShare"], now["apartShare"]])
        for i, copy in spare.items():
            if not helped:
                shutil.copy(copy, layers[i])
            copy.unlink()
        print(f"join {a + 1}-{b + 1}: {q['apartShare']:.0%} too far apart, "
              + (f"{now['apartShare']:.0%} once bent, so the bend is kept" if helped else "and bending did not help, so it is left as it was"), flush=True)
    return kept_bends


def lens_hfov(w, h, focal35):
    side = 43.27 * w / math.hypot(w, h)
    return 2 * math.degrees(math.atan(side / 2 / focal35))


def split_runs(n, joins):
    """Split the ring of n photos into ordered runs of linked neighbours."""
    linked = {j["a"]: j["linked"] for j in joins}
    breaks = [i for i in range(n) if not linked.get(i, False)]
    if not breaks:
        return [list(range(n))], True
    runs = []
    for k, b in enumerate(breaks):
        i = (b + 1) % n
        end = breaks[(k + 1) % len(breaks)]
        r = [i]
        while i != end:
            i = (i + 1) % n
            r.append(i)
        runs.append(r)
    return runs, False


def read_poses(pto):
    poses = []
    for line in open(pto):
        if line.startswith("i "):
            poses.append({k: float(re.search(rf" {k}(-?[\d.]+(?:e[+-]?\d+)?)", line).group(1)) for k in "ypr"})
    return poses


def read_fov(pto):
    for line in open(pto):
        if line.startswith("i "):
            return float(re.search(r" v(-?[\d.]+(?:e[+-]?\d+)?)", line).group(1))


def align_run(work, hbin, data, imgs, fov, closed, fit_lens=False):
    """Optimise yaw/pitch/roll of one linked run; return poses with yaw rising along the sweep.

    With fit_lens the lens angle is optimised as well. That is only sound for a closed
    circle, where the photos have to add up to exactly 360 degrees.
    """
    pto = work / ("run_" + "_".join(str(i + 1) for i in imgs) + ".pto")
    run([hbin / "pto_gen", "-o", pto, "-f", f"{fov:.3f}", "-p", "0"] + [data["images"][i] for i in imgs])
    local = {g: l for l, g in enumerate(imgs)}
    lines = []
    for j in data["joins"]:
        if j["linked"] and j["a"] in local and j["b"] in local:
            if not closed and local[j["b"]] != local[j["a"]] + 1:
                continue
            lines += [f"c n{local[j['a']]} N{local[j['b']]} x{xa} y{ya} X{xb} Y{yb} t0\n"
                      for xa, ya, xb, yb in j["points"]]
    with open(pto, "a") as f:
        f.writelines(lines)
    if len(imgs) > 1:
        # Start each photo roughly where it belongs: turned from the one before by what
        # their shared points say. Starting them all facing the same way, the optimiser
        # can settle on a tangle instead of a circle when many photos overlap heavily.
        focal = data["width"] / 2 / math.tan(math.radians(fov) / 2)
        cx, turns = data["width"] / 2, {}
        for j in data["joins"]:
            if j["linked"] and j["points"] and j["a"] in local and j["b"] in local:
                pts = np.array(j["points"])
                turns[(local[j["a"]], local[j["b"]])] = float(np.median(
                    np.degrees(np.arctan((pts[:, 0] - cx) / focal) - np.arctan((pts[:, 2] - cx) / focal))))
        steps = [turns.get((k, k + 1)) for k in range(len(imgs) - 1)]
        if all(t is not None and t > 0 for t in steps):
            last = turns.get((len(imgs) - 1, 0)) if closed else None
            scale = 360 / (sum(steps) + last) if last and last > 0 else 1.0
            yaws = np.cumsum(steps) * scale
            start = ",".join(f"y{k + 1}={((y + 180) % 360) - 180:.3f}" for k, y in enumerate(yaws))
            run([hbin / "pto_var", "--set", start, "-o", pto, pto])
        opt = ",".join(f"{v}{k}" for k in range(1, len(imgs)) for v in "ypr")
        run([hbin / "pto_var", "--opt", opt, "-o", pto, pto])
        run([hbin / "autooptimiser", "-n", "-o", pto, pto])
        if fit_lens:
            fitted = pto.with_name(pto.stem + "_lens.pto")
            run([hbin / "pto_var", "--opt", opt + ",v0", "-o", fitted, pto])
            run([hbin / "autooptimiser", "-n", "-o", fitted, fitted])
            v = read_fov(fitted)
            # Keep the result only if it is a modest correction, not a runaway fit.
            if v and abs(v / fov - 1) < 0.15:
                pto, fov = fitted, v
    tilts = [data.get("tilts", [None] * len(data["images"]))[i] for i in imgs]
    if all(tilts):
        poses = level(read_poses(pto), tilts)
        how = "tilt sensor"
    else:
        # No sensor reading: let Hugin level the run from the photos alone, which is
        # only a guess at where the horizon is.
        if len(imgs) > 1:
            run([hbin / "pano_modify", "--straighten", "-o", pto, pto])
        poses = read_poses(pto)
        how = "estimate"
    yaws = [((p["y"] - poses[0]["y"] + 180) % 360) - 180 for p in poses]
    for k in range(1, len(yaws)):
        while yaws[k] < yaws[k - 1]:
            yaws[k] += 360
    return [{"y": y, "p": p["p"], "r": p["r"]} for y, p in zip(yaws, poses)], how, fov


# Sign conventions for roll, chosen as the pair under which the photos of a linked
# run agree best about which way is up (2-3 degrees of disagreement on a real
# eight-photo set, against 3-9 degrees with Hugin's sign flipped).
HUGIN_ROLL_SIGN = -1
SENSOR_ROLL_SIGN = -1


def rot_y(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def rot_x(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[1, 0, 0], [0, c, s], [0, -s, c]])


def rot_z(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


def camera_matrix(pose):
    """Camera-to-panorama rotation: x right, y up, z toward yaw 0."""
    return rot_y(pose["y"]) @ rot_x(pose["p"]) @ rot_z(HUGIN_ROLL_SIGN * pose["r"])


def sensed_up(tilt):
    """True 'up' in the camera's own frame, from the phone's tilt sensor."""
    p, r = math.radians(tilt["pitch"]), math.radians(SENSOR_ROLL_SIGN * tilt["roll"])
    return np.array([math.sin(r) * math.cos(p), math.cos(r) * math.cos(p), math.sin(p)])


def up_spread(poses, tilts):
    """How much the photos of a run disagree about which way is up, in degrees."""
    ups = np.array([camera_matrix(q) @ sensed_up(t) for q, t in zip(poses, tilts)])
    mean = ups.mean(axis=0)
    mean /= np.linalg.norm(mean)
    return float(np.degrees(np.arccos(np.clip(ups @ mean, -1, 1))).mean()), mean


def level(poses, tilts):
    """Rotate a run of aligned photos as one piece so the sensed 'up' is vertical.

    Hugin fixes how the photos sit relative to each other; the tilt sensor says
    where the true horizon is. Each photo's sensed up-direction is carried into
    panorama space, the directions are averaged, and the whole run is tilted so
    that average points straight up.
    """
    _, up = up_spread(poses, tilts)
    axis = np.cross(up, [0, 1, 0])
    sin, cos = np.linalg.norm(axis), float(up[1])
    if sin < 1e-9:
        fix = np.eye(3)
    else:
        k = axis / sin
        K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
        fix = np.eye(3) + sin * K + (1 - cos) * (K @ K)
    out = []
    for pose in poses:
        R = fix @ camera_matrix(pose)
        yaw = math.degrees(math.atan2(R[0, 2], R[2, 2]))
        pitch = math.degrees(math.asin(max(-1, min(1, R[1, 2]))))
        M = rot_x(pitch).T @ rot_y(yaw).T @ R
        out.append({"y": yaw, "p": pitch, "r": HUGIN_ROLL_SIGN * math.degrees(math.atan2(M[1, 0], M[0, 0]))})
    # The run is only ever tilted as one piece. Shifting each photo's pitch to its own
    # sensor reading as well would move the photos against each other and pull their
    # joins apart (measured: a third to a half more disagreement at the seams).
    return out


def clean_rows(alpha, left, right):
    """Rows covered nearly as fully as the best row, so ragged edges are trimmed.

    Measured against the best row, not the full width, so that a gap between photos,
    which no row covers, does not stop the scalloped top and bottom being trimmed.
    """
    cover = (alpha[:, left:right] > 0).mean(axis=1)
    rows = np.flatnonzero(cover >= 0.985 * cover.max())
    any_rows = np.flatnonzero(cover > 0)
    if len(rows) and (rows[-1] - rows[0]) >= 0.6 * (any_rows[-1] - any_rows[0]):
        return int(rows[0]), int(rows[-1]) + 1
    return int(any_rows[0]), int(any_rows[-1]) + 1


def copy_into(rgb, hole):
    """Fill hole (a mask) in rgb, in place, with pieces of the picture on either side.

    Works inwards from the rim of the hole. Each time, the spot on the rim with the
    most picture round it, and the strongest line running into it, is taken; the piece
    of real picture nearby that best matches what surrounds the spot is found, and
    the missing part is copied from it. So a rail, a kerb or a branch is carried on
    across the hole instead of fading out. What it paints looks like the scene but is
    made up. Spots with nothing suitable nearby keep what they had.
    """
    import cv2
    h, w = hole.shape
    side = 2 * PATCH + 1
    img = rgb.astype(np.float32)
    conf = (~hole).astype(np.float32)
    left = hole.copy()
    # Whole pieces may be copied only from the picture as photographed.
    source = cv2.erode((~hole).astype(np.uint8), np.ones((side, side), np.uint8), borderValue=0) > 0
    while left.any():
        rim = left & (cv2.dilate((~left).astype(np.uint8), np.ones((3, 3), np.uint8)) > 0)
        ys, xs = np.nonzero(rim)
        sure = cv2.boxFilter(conf, -1, (side, side), normalize=True)
        grey = cv2.cvtColor(np.clip(img, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32)
        grey[left] = 0
        lines = np.hypot(cv2.Sobel(grey, cv2.CV_32F, 1, 0), cv2.Sobel(grey, cv2.CV_32F, 0, 1))
        lines = cv2.dilate(np.where(left, 0, lines), np.ones((5, 5), np.uint8))
        k = int(np.argmax(sure[ys, xs] * (lines[ys, xs] + 20)))
        py, px = int(ys[k]), int(xs[k])
        ya, yb, xa, xb = max(py - PATCH, 0), min(py + PATCH + 1, h), max(px - PATCH, 0), min(px + PATCH + 1, w)
        here = img[ya:yb, xa:xb]
        missing = left[ya:yb, xa:xb].copy()
        left[ya:yb, xa:xb] = False
        sy, sx = max(ya - REACH[1], 0), max(xa - REACH[0], 0)
        around = img[sy:min(yb + REACH[1], h), sx:min(xb + REACH[0], w)]
        score = cv2.matchTemplate(around, here, cv2.TM_SQDIFF, mask=np.dstack([(~missing).astype(np.float32)] * 3))
        usable = source[sy + (py - ya):sy + (py - ya) + score.shape[0], sx + (px - xa):sx + (px - xa) + score.shape[1]]
        score = np.where(usable & np.isfinite(score), score, np.inf)
        if not np.isfinite(score).any():
            continue
        by, bx = np.unravel_index(int(np.argmin(score)), score.shape)
        here[missing] = around[by:by + (yb - ya), bx:bx + (xb - xa)][missing]
        conf[ya:yb, xa:xb][missing] = sure[py, px]
    rgb[:] = np.clip(img, 0, 255).astype(np.uint8)


def inpaint(rgb, gap, wrap):
    """Fill each gap in the panorama from the picture beside it; see copy_into."""
    import cv2
    h, w = gap.shape
    turn = 0
    if wrap and gap[:, 0].any() | gap[:, -1].any():
        clear = np.flatnonzero(~gap.any(axis=0))
        if not len(clear):
            return
        # Turn the picture so that no gap runs off one side and on at the other.
        runs = np.split(clear, np.flatnonzero(np.diff(clear) > 1) + 1)
        turn = -int(max(runs, key=len)[len(max(runs, key=len)) // 2])
        rgb[:], gap = np.roll(rgb, turn, axis=1), np.roll(gap, turn, axis=1)
    count, labels = cv2.connectedComponents(gap.astype(np.uint8), connectivity=8)
    for k in range(1, count):
        one = labels == k
        cols = np.flatnonzero(one.any(axis=0))
        rows = np.flatnonzero(one.any(axis=1))
        x0, x1 = max(cols[0] - REACH[0] - 2 * PATCH, 0), min(cols[-1] + 1 + REACH[0] + 2 * PATCH, w)
        y0, y1 = max(rows[0] - REACH[1] - 2 * PATCH, 0), min(rows[-1] + 1 + REACH[1] + 2 * PATCH, h)
        piece = rgb[y0:y1, x0:x1].copy()
        # Every gap in view counts as missing, so one gap is never filled from another.
        copy_into(piece, gap[y0:y1, x0:x1])
        rgb[y0:y1, x0:x1][one[y0:y1, x0:x1]] = piece[one[y0:y1, x0:x1]]
    if turn:
        rgb[:] = np.roll(rgb, -turn, axis=1)


def fill_gaps(rgb, covered, wrap, max_width):
    """Paint over gaps between photos with picture made up from either side.

    rgb is the trimmed panorama and covered says where the photos reach. Each gap is
    first given a blur that fades its left edge into its right, and is then filled
    with pieces of the picture beside it (copy_into); the blur stays only where no
    piece fitted. Nothing real is there: it replaces black with something that looks
    like the scene. Gaps wider than max_width pixels, and gaps open on one side, are
    left as they are. Returns the share of the picture painted.
    """
    h, w = covered.shape
    if covered.all():
        return 0.0
    import cv2
    # The blend can leave a black border along a gap. It counts as part of the gap.
    empty = (~covered | (rgb.max(axis=2) < 8)).astype(np.uint8)
    _, labels = cv2.connectedComponents(empty, connectivity=8)
    covered = ~np.isin(labels, np.unique(labels[~covered]))
    # Colour near each point, taken from covered pixels only and softened.
    weight = cv2.GaussianBlur(covered.astype(np.float32), (0, 0), 5)
    soft = cv2.GaussianBlur(rgb.astype(np.float32) * covered[..., None], (0, 0), 5) / np.maximum(weight, 1e-3)[..., None]
    reps = 3 if wrap else 1
    m = np.tile(covered, (1, reps))
    cols = np.arange(w * reps)
    left = np.maximum.accumulate(np.where(m, cols, -1), axis=1)
    right = np.minimum.accumulate(np.where(m, cols, w * reps)[:, ::-1], axis=1)[:, ::-1]
    mid = slice(w, 2 * w) if wrap else slice(0, w)
    left, right, at = left[:, mid], right[:, mid], cols[mid]
    gap = ~covered & (left >= 0) & (right < w * reps) & (right - left - 1 <= max_width)
    if not gap.any():
        return 0.0
    ys = np.nonzero(gap)[0]
    l, r, x = left[gap], right[gap], np.broadcast_to(at, gap.shape)[gap]
    # A few pixels inside each edge, clear of the dark rim a blend can leave.
    inset = 6
    a = soft[ys, np.clip(l - inset, 0, None) % w if wrap else np.clip(l - inset, 0, w - 1)]
    b = soft[ys, (r + inset) % w if wrap else np.clip(r + inset, 0, w - 1)]
    t = ((x - l) / (r - l))[:, None]
    t = t * t * (3 - 2 * t)
    filled = rgb.astype(np.float32)
    filled[gap] = a * (1 - t) + b * t
    blurred = cv2.GaussianBlur(filled, (0, 0), 4)
    # Fade the paint into the photos over a few pixels so no hard line is left.
    edge = cv2.GaussianBlur(gap.astype(np.float32), (0, 0), 3)[..., None]
    edge = np.where(gap[..., None], 1.0, np.clip(edge * 2, 0, 1) * 0.6)
    rgb[:] = np.clip(blurred * edge + rgb * (1 - edge), 0, 255).astype(np.uint8)
    # The blend's edge is a little dark for a few pixels in; those are made up again too.
    wide = cv2.dilate(gap.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
    inpaint(rgb, wide, wrap)
    return float(gap.mean())


def main():
    work, hugin = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    out_w = int(sys.argv[3]) if len(sys.argv) > 3 else 8000
    hbin, tbin = hugin / "Hugin.app/Contents/MacOS", hugin / "tools_mac"
    data = json.load(open(work / "matches.json"))
    n = len(data["images"])
    fov = lens_hfov(data["width"], data["height"], data["focal35"])
    runs, closed = split_runs(n, data["joins"])
    print(f"lens {fov:.1f} deg wide; linked runs {[[i + 1 for i in r] for r in runs]}", flush=True)

    # On a closed circle the turns between photos have to add up to exactly 360 degrees,
    # which fixes the lens angle better than the photos' own figure does: a phone's
    # stated lens length is nominal, and a degree or two out squeezes or stretches
    # every join to close the circle. So the angle is always fitted there.
    fit_lens = closed
    results = [align_run(work, hbin, data, r, fov, closed, fit_lens) for r in runs]
    aligned = [poses for poses, _, _ in results]
    horizon = "tilt sensor" if all(how == "tilt sensor" for _, how, _ in results) else "estimate"
    fitted = fit_lens and results[0][2] != fov
    if fitted:
        fov = results[0][2]
        print(f"lens refined to {fov:.1f} deg wide", flush=True)
    print(f"horizon from {horizon}", flush=True)
    spans = [a[-1]["y"] for a in aligned]
    assumed = []
    by_compass_fit = False

    if closed:
        mode = "360"
    elif len(runs) == 1 and spans[0] + fov < FULL_CIRCLE_MIN:
        mode = "partial"
        for p in aligned[0]:
            p["y"] -= spans[0] / 2
    elif n * fov >= 360 * RING_COVERAGE_MIN:
        mode = "360"
        # The turn across each unlinked join is not known from matching. The angle left
        # over after the linked runs is shared out: in proportion to the compass
        # headings stored in the photos when those are there and believable, and
        # otherwise equally.
        headings = data.get("headings") or []
        compass = len(headings) == n and all(h is not None for h in headings)
        # The circle is not closed by matching, so it cannot fix the lens angle. The
        # compass can, roughly: if the photos' stated lens is too wide, every matched
        # turn comes out too large by the same share, the linked runs take up too much
        # of the circle, and the unlinked joins are left too little, so photos that
        # barely touch are laid well over one another. Over the runs the compass turns
        # are steadier than that error (within 1-2% of the closed-circle fit on test
        # sets), so the lens is scaled to agree with them, when the correction is modest.
        # Only for one long run with one unlinked join: over short runs the compass is
        # too rough, and it made a two-run test set worse.
        if compass and len(runs) == 1 and spans[0] >= COMPASS_SPAN_MIN:
            for _ in range(2):
                by_compass = sum((headings[b] - headings[a]) % 360 for r in runs for a, b in zip(r, r[1:]))
                scale = by_compass / sum(spans)
                if not (1 - COMPASS_LENS_MAX <= scale <= 1 + COMPASS_LENS_MAX) or abs(scale - 1) < 0.004:
                    break
                fov *= scale
                results = [align_run(work, hbin, data, r, fov, False, False) for r in runs]
                aligned = [poses for poses, _, _ in results]
                spans = [a[-1]["y"] for a in aligned]
                by_compass_fit = True
                print(f"lens set to {fov:.1f} deg wide, where the matched turns agree with the compass", flush=True)
        left_over = max(0.0, 360 - sum(spans))
        gaps = [left_over / len(runs)] * len(runs)
        how = "shared equally"
        if compass:
            turns = [(headings[runs[(k + 1) % len(runs)][0]] - headings[r[-1]]) % 360 for k, r in enumerate(runs)]
            if left_over > 0 and 0.6 <= sum(turns) / left_over <= 1.6 and min(turns) > 0.25 * fov:
                gaps = [t * left_over / sum(turns) for t in turns]
                how = "by compass heading"
        offset = 0.0
        for r, a, span, gap in zip(runs, aligned, spans, gaps):
            for p in a:
                p["y"] += offset
            offset += span + gap
            assumed.append([r[-1] + 1, (r[-1] + 1) % n + 1])
        print(f"{len(runs)} unlinked join(s) placed by estimate, {how}: {', '.join(f'{g:.1f}' for g in gaps)} deg", flush=True)
    else:
        sys.exit("Not enough overlap: some neighbouring photos share nothing to match, "
                 "and the set is too small to assume a full circle.")

    pose = {g: p for r, a in zip(runs, aligned) for g, p in zip(r, a)}
    final = work / "final.pto"
    # -p is the lens, and must be the one the photos were aligned with: 0, an ordinary
    # (rectilinear) lens. The panorama's own projection is set by pano_modify below.
    run([hbin / "pto_gen", "-o", final, "-f", f"{fov:.3f}", "-p", "0"] + data["images"])
    sets = ",".join(f"y{g}={((pose[g]['y'] + 180) % 360) - 180:.4f},p{g}={pose[g]['p']:.4f},r{g}={pose[g]['r']:.4f}"
                    for g in range(n))
    run([hbin / "pto_var", "--set", sets, "-o", final, final])
    run([hbin / "pano_modify", f"--canvas={out_w}x{out_w // 2}", "--fov=360x180", "-o", final, final])
    # full-canvas layers so crops below are measured on the whole sphere
    final.write_text(final.read_text().replace(" r:CROP", ""))

    print("rendering", flush=True)
    for old in work.glob("layer*.tif"):
        old.unlink()
    run([tbin / "nona", "-m", "TIFF_m", "-o", work / "layer", final])
    layers = sorted(work.glob("layer*.tif"))
    blended = work / "blended.tif"
    # How well each join's two photos agree, and the joins where they do not.
    linked = [(j["a"], j["b"]) for j in data["joins"] if j["linked"]]
    seams = seam_check(layers, linked)
    bent = bend_bad_joins(layers, seams)
    print("blending", flush=True)
    steered = None
    try:
        steered = steer(layers, mode == "360", work / "seams")
    except Exception as e:                       # the blender then finds its own seams
        print(f"seams not steered: {e}", flush=True)
    print("seams steered round what the photos disagree on" if steered else "seams left to the blender", flush=True)
    blend(tbin / "enblend", ["-w"] if mode == "360" else [], blended, layers, steered)
    for (a, b), q in seams.items():
        print(f"seam {a + 1}-{b + 1}: {q['matches']} things matched, {q['medianPx']} px apart in the middle, "
              f"{q['apartShare']:.0%} further than a blend hides", flush=True)

    im = Image.open(blended).convert("RGBA")
    alpha = np.asarray(im.getchannel("A"))
    cols = np.flatnonzero((alpha > 0).any(axis=0))
    left, right = (0, im.width) if mode == "360" else (int(cols[0]), int(cols[-1]) + 1)
    top, bottom = clean_rows(alpha, left, right)
    pano = Image.new("RGB", im.size, (0, 0, 0))
    pano.paste(im, mask=im.getchannel("A"))
    pano = pano.crop((left, top, right, bottom))
    picture = np.asarray(pano).copy()
    painted = fill_gaps(picture, alpha[top:bottom, left:right] > 0, mode == "360", MAX_FILL_DEG / 360 * im.width)
    if painted:
        print(f"gaps between photos painted over: {painted:.1%} of the picture", flush=True)
        pano = Image.fromarray(picture)
    pano.save(work / "pano.jpg", quality=90)
    # Which way the middle of the finished picture looks, in the stitch's own turn: a
    # panorama that is not a full circle is cut to what the photos cover, so its middle
    # is not always turn 0.
    centre = 360 * ((left + right) / 2 / im.width - 0.5)

    json.dump({
        "mode": mode, "width": pano.width, "height": pano.height,
        "haov": round(360 * pano.width / im.width, 2),
        "vaov": round(180 * pano.height / im.height, 2),
        "voffset": round(90 - 180 * (top + bottom) / 2 / im.height, 2),
        "assumedJoins": assumed,
        # Joins where the two photos do not agree about what they share (seam_check):
        # the camera moved between them, and nearby things may show double there.
        # [left photo, right photo, share of matched things too far apart], photos
        # numbered from 1 in the panorama's order.
        "movedJoins": [[a + 1, b + 1, q["apartShare"]] for (a, b), q in seams.items() if q["apartShare"] >= SEAM_SHARE],
        "seams": [[a + 1, b + 1, q["medianPx"], q["apartShare"]] for (a, b), q in seams.items()],
        # Joins that were bent to make near and far things meet (bend.py):
        # [left photo, right photo, share too far apart before, and after].
        "bentJoins": bent,
        # Share of the picture that is paint over a gap between photos, not photograph.
        "paintedShare": round(painted, 4),
        "horizon": horizon,
        "linkedJoins": sum(1 for j in data["joins"] if j["linked"]),
        "photosTotal": data.get("total", n), "photosUsed": n,
        # Runs of joined photos, by their numbers among the uploads; gaps lie between runs.
        "runs": [[data.get("used", list(range(n)))[i] for i in r] for r in runs],
        "used": data.get("used", list(range(n))), "dropped": data.get("dropped", []),
        "lens": {"hfov": round(fov, 2), "from": data.get("focal_from", "exif" if data.get("focal_from_exif") else "default"),
                 # True when the angle was fitted to the full circle, not taken as stated.
                 "fittedToCircle": bool(fitted), "fittedToCompass": by_compass_fit},
        # Each photo used, in sweep order: where it sits in the finished picture (degrees
        # right of its middle, and above the horizon) and what the phone recorded with
        # it. pose.py works out from these where the panorama stands and which way is north.
        "photos": [{
            "upload": data.get("used", list(range(n)))[g],
            "yaw": round(((pose[g]["y"] - centre + 180) % 360) - 180, 3),
            "pitch": round(pose[g]["p"], 3),
            "heading": (data.get("headings") or [None] * n)[g],
            "place": (data.get("places") or [None] * n)[g],
            "taken": (data.get("taken") or [None] * n)[g],
            "utcOffset": (data.get("utcOffsets") or [None] * n)[g],
        } for g in range(n)],
    }, open(work / "pano.json", "w"))
    for f in layers + [blended]:
        f.unlink()
    print(f"done {mode} {pano.width}x{pano.height}", flush=True)


if __name__ == "__main__":
    main()
