"""Choose, order and link the photos of a panorama.

Usage: python3 match.py <src_dir> <work_dir> [--partial] [--order=<n,n,...>] [--depth=<depth model.onnx>]

Photos in <src_dir> may be in any order and may include more than the panorama
needs. Every photo is compared with every other at reduced size to learn how they
sit relative to each other; that gives the order of the sweep and shows which
photos repeat a view or add nothing. The photos that make the cleanest chain are
kept, and neighbouring ones are then linked with control points found at full
size, including across very thin overlaps.

Groups of photos that share nothing with each other cannot be ordered by matching.
They are put in order by the compass heading the phone stored in each photo, failing
that by the time each was taken, and only failing that by filename.

When the photos fall into groups that share nothing with each other, and there are
too few to suppose a full circle with gaps, nothing is stitched: the groups are
written to <work_dir>/gaps.json so the gaps can be shown, and the run ends with an
error. With --partial the largest group is stitched on its own instead; gaps.json is
still written, so the photos left out and the gaps can be shown beside the panorama.

Writes upright copies to <work_dir>/img and <work_dir>/matches.json, which lists
the chosen photos from left to right with control points for each adjacent pair
(including last -> first), and the photos left out with the reason.

With --order (upload numbers from 1, left to right) nothing is chosen or reordered:
the photos listed are joined in exactly that order, with a gap wherever neighbours
share nothing, and photos not listed are left out.

A join usually has far more matches than it needs. The control points are picked
evenly over the overlap, and with --depth from distant things in preference to near
ones, which shift between hand-held shots and pull a join out of line.
"""
import json
import math
import struct
import sys
from collections import Counter
from pathlib import Path

import os

import cv2
import numpy as np
from PIL import Image, ImageOps

DEBUG = bool(os.environ.get("MATCH_DEBUG"))


def debug(*args):
    if DEBUG:
        print("  .", *args, file=sys.stderr, flush=True)

# Frame fractions searched on each side of a join. Narrow strips win when the
# overlap is tiny, because there are fewer look-alike features to confuse the match.
STRIPS = (0.45, 0.3, 0.2, 0.12, 0.07)
MIN_INLIERS = 12   # below this a join is treated as having no usable overlap
MAX_POINTS = 40    # control points written per join
GRID_ROWS, GRID_COLS = 10, 2   # squares the overlap is cut into when its points are chosen
DEPTH_SIDE = 518   # long side in pixels of the copy the depth model reads
# Nearness (0 farthest, 1 nearest in the photo) above which a match is left out. The
# strictest limit that leaves enough matches, reaching far enough up and down, is used.
NEAR_LIMITS = (0.25, 0.4, 0.6)
FAR_MIN = 24       # matches that must remain
FAR_REACH = 0.6    # share of the overlap's height they must still span
DEFAULT_FOCAL_35MM = 26.0  # phone main camera, used when nothing better is known
FOCAL_RANGE_35MM = (9.0, 90.0)  # lens lengths accepted when worked out from the photos
# Lens lengths tried when the photos carry none: phone cameras from ultra-wide to telephoto.
FOCAL_GRID_35MM = (10, 11.5, 13, 15, 18, 22, 26, 32, 40, 52, 77)
FOCAL_EVIDENCE = 60      # matches needed before a lens length is taken from the photos
TURN_TOLERANCE = 12.0    # pixels a match may sit from where a pure turn of the camera puts it


# Comparing every pair of photos.
COARSE_SIDE = 1600       # long side in pixels of the copies compared
COARSE_STRONG = 30       # matches at which a pair counts as overlapping outright
COARSE_WEAK = 10         # fewer than strong: checked at full size before it counts
COARSE_ENOUGH = 60       # matches at which a pair is joined on these alone, with no full-size match
MAX_RISE = 0.3           # pairs further apart vertically than this share of the frame are not neighbours

# Choosing photos. Costs are in units of "one more photo in the panorama".
GOOD_OVERLAP = 0.3       # joins overlapping less than this are penalised...
THIN_COST = 10.0         # ...by this much per unit of missing overlap
RISE_COST = 1.5          # per frame height of vertical offset across a join
WEAK_COST = 0.3          # for a join with few matches
EDGE_COST = 10.0         # per frame width of view lost at an end of a partial panorama
MAX_STEP = 0.97          # widest step between neighbours tried without a known link
SAME_VIEW = 0.25         # photos closer than this share of a frame show the same view
RING_GAP = 1.5           # disagreement, in frame widths, that means the sweep has come full circle


class Progress:
    """Prints how far the work has got, as 'progress <done> <expected total>', for the
    server's time estimate. Units are rough seconds; only their proportions matter."""
    LOAD, FEATURES, PAIR, LINK = 0.3, 0.3, 0.07, 6.5   # as measured; full-size comparisons dominate

    def __init__(self, photos):
        self.done = 0.0
        self.links = photos + 1      # full-size comparisons expected; grows if more are needed
        self.rest = photos * (self.LOAD + self.FEATURES) + photos * (photos - 1) / 2 * self.PAIR

    def tick(self, cost, link=False):
        self.done += cost
        if link:
            self.links = max(self.links - 1, 1)
        else:
            self.rest = max(self.rest - cost, 0.0)
        print(f"progress {self.done:.1f} {self.done + self.rest + self.links * self.LINK:.1f}", flush=True)


def phone_tilt(exif_ifd):
    """Camera pitch and roll in degrees from the tilt sensor reading iPhones store.

    The Apple maker note holds the gravity reading at the moment of capture
    (tag 8, three signed rationals): x and y lie in the plane of the screen and
    z runs along the lens. Pitch is positive when the camera looks upward; roll
    is the lean of the upright photo. Returns None when the reading is missing.
    """
    note = exif_ifd.get(0x927C)
    if not isinstance(note, bytes) or not note.startswith(b"Apple iOS") or len(note) < 16:
        return None
    try:
        (count,) = struct.unpack(">H", note[14:16])
        for i in range(count):
            tag, kind, n, offset = struct.unpack(">HHII", note[16 + 12 * i:28 + 12 * i])
            if tag == 8 and kind == 10 and n == 3:
                parts = [struct.unpack(">ii", note[offset + 8 * k:offset + 8 * k + 8]) for k in range(3)]
                ax, ay, az = (num / den for num, den in parts)
                break
        else:
            return None
    except (struct.error, ZeroDivisionError):
        return None
    g = math.sqrt(ax * ax + ay * ay + az * az)
    if not 0.8 < g < 1.2:      # the phone was being moved; the reading is not just gravity
        return None
    # Roll: how far gravity leans away from the screen axis nearest to it.
    ex, ey = (math.copysign(1, ax), 0) if abs(ax) > abs(ay) else (0, math.copysign(1, ay))
    roll = math.degrees(math.atan2(ex * ay - ey * ax, ex * ax + ey * ay))
    return {"pitch": round(math.degrees(math.asin(az / g)), 3), "roll": round(roll, 3)}


def photo_place(gps):
    """Where the phone says a photo was taken: latitude and longitude in degrees, how far
    off they may be in metres, and the altitude. None when the photo carries no position.
    pose.py uses it to say where the panorama stands."""
    try:
        def degrees(value, ref):
            d = float(value[0]) + float(value[1]) / 60 + float(value[2]) / 3600
            return -d if str(ref).strip().upper() in ("S", "W") else d
        lat, lon = degrees(gps[2], gps[1]), degrees(gps[4], gps[3])
    except (KeyError, TypeError, ValueError, IndexError, ZeroDivisionError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon) and abs(lat) <= 90 and abs(lon) <= 180) or (lat == 0 and lon == 0):
        return None

    def number(tag):
        try:
            value = float(gps.get(tag))
            return round(value, 2) if math.isfinite(value) else None
        except (TypeError, ValueError, ZeroDivisionError):
            return None
    return {"lat": round(lat, 7), "lon": round(lon, 7), "errorM": number(31), "altitudeM": number(6)}   # GPSHPositioningError, GPSAltitude


def load_upright(src, dst):
    im = Image.open(src)
    exif = im.getexif()
    ifd = exif.get_ifd(0x8769)
    gps = exif.get_ifd(0x8825)
    focal = ifd.get(41989)  # FocalLengthIn35mmFilm
    tilt = phone_tilt(ifd)
    # Clues to where a photo belongs when it shares nothing with the others: which way
    # the camera pointed (degrees clockwise from north) and when the photo was taken.
    try:
        heading = float(gps.get(17))   # GPSImgDirection
        heading = heading % 360 if math.isfinite(heading) else None
    except (TypeError, ValueError, ZeroDivisionError):
        heading = None
    taken = f"{ifd.get(36867)}.{ifd.get(37521) or 0}" if ifd.get(36867) else None   # DateTimeOriginal + fraction
    # Where and when, for pose.py: the position, and the clock's offset from UTC ("-08:00").
    place = photo_place(gps)
    offset = ifd.get(36881) if isinstance(ifd.get(36881), str) else None   # OffsetTimeOriginal
    im = ImageOps.exif_transpose(im).convert("RGB")
    im.save(dst, quality=95)
    return cv2.cvtColor(np.asarray(im), cv2.COLOR_RGB2GRAY), focal, tilt, heading, taken, place, offset


def order_groups(chains, headings, taken):
    """Put groups of photos that share nothing with each other in sweep order.

    Each group is already in left-to-right order. By compass heading, groups follow
    each other clockwise. By time, they follow the order they were shot in, reversed
    if the photos inside the groups show the camera was being turned to the left.
    """
    photos = [i for c in chains for i in c["order"]]
    if all(headings[i] is not None for i in photos):
        return sorted(chains, key=lambda c: headings[c["order"][0]]), "compass"
    if all(taken[i] is not None for i in photos):
        steps = [taken[b] > taken[a] for c in chains for a, b in zip(c["order"], c["order"][1:])]
        leftward = steps.count(False) > steps.count(True)
        return sorted(chains, key=lambda c: min(taken[i] for i in c["order"]), reverse=leftward), "time taken"
    return sorted(chains, key=lambda c: min(c["order"])), "filename"


# ---------- matches that fit a turn of the camera ----------

def rays(p, w, h, f):
    r = np.column_stack([p[:, 0] - w / 2, p[:, 1] - h / 2, np.full(len(p), f)])
    return r / np.linalg.norm(r, axis=1, keepdims=True)


def rotation(a, b):
    """Rotation R that best carries directions a onto b (b ~ R a); works on stacks."""
    U, _, Vt = np.linalg.svd(np.einsum("...ni,...nj->...ij", b, a))
    D = np.zeros(U.shape)
    D[..., 0, 0] = D[..., 1, 1] = 1
    D[..., 2, 2] = np.sign(np.linalg.det(U @ Vt))
    return U @ D @ Vt


def turn_fit(qa, qb, w, h, f, iters=400):
    """Which candidate matches agree with one turn of a camera of focal length f pixels.

    Photos taken from one spot differ only by a rotation, which ties how far things
    shift to how much they change size. A looser fit would also accept look-alikes at
    another scale, such as one arch of a viaduct matched to the next. Returns a mask.
    """
    n = len(qa)
    if n < 8:
        return np.zeros(n, bool)
    a, b = rays(qa, w, h, f), rays(qb, w, h, f)
    rng = np.random.default_rng(n)
    idx = np.array([rng.choice(n, 2, replace=False) for _ in range(iters)])
    near = math.cos(math.atan(TURN_TOLERANCE / f))
    agree = np.einsum("kij,nj,ni->kn", rotation(a[idx], b[idx]), a, b) > near
    inl = agree[agree.sum(axis=1).argmax()]
    for _ in range(3):
        if inl.sum() < 3:
            break
        inl = np.einsum("ij,nj,ni->n", rotation(a[inl], b[inl]), a, b) > near
    return inl


# ---------- full-size matching of neighbours ----------

class Strips:
    """Full-size matching of the right edge of one photo against the left edge of another."""

    def __init__(self, grays, f, progress):
        self.grays = grays
        self.f = f
        self.progress = progress
        self.sift = cv2.SIFT_create(nfeatures=20000, contrastThreshold=0.02)
        self.features = {}
        self.results = {}

    def strip(self, i, side, strip):
        key = (i, side, strip)
        if key not in self.features:
            g = self.grays[i]
            w = g.shape[1]
            x0 = int(w * (1 - strip)) if side == "right" else 0
            x1 = w if side == "right" else int(w * strip)
            kp, desc = self.sift.detectAndCompute(g[:, x0:x1], None)
            pts = np.float32([k.pt for k in kp]).reshape(-1, 2) + [x0, 0]
            # SIFT descriptors are whole numbers up to 255; bytes keep the cache small.
            self.features[key] = (pts, None if desc is None else desc.astype(np.uint8))
        return self.features[key]

    def match_strip(self, a, b, strip):
        """Match the right strip of a against the left strip of b -> Nx4 (xa, ya, xb, yb)."""
        pa, da = self.strip(a, "right", strip)
        pb, db = self.strip(b, "left", strip)
        if da is None or db is None or len(pa) < 8 or len(pb) < 8:
            return np.empty((0, 4))
        knn = cv2.BFMatcher(cv2.NORM_L2).knnMatch(da.astype(np.float32), db.astype(np.float32), k=2)
        good = [p[0] for p in knn if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
        if len(good) < 8:
            return np.empty((0, 4))
        qa = np.float32([pa[m.queryIdx] for m in good])
        qb = np.float32([pb[m.trainIdx] for m in good])
        # A feature sits further left in the photo to the right.
        keep = qb[:, 0] < qa[:, 0]
        qa, qb = qa[keep], qb[keep]
        h, w = self.grays[a].shape
        pts = np.hstack([qa, qb])[turn_fit(qa, qb, w, h, self.f)]
        return np.unique(pts.round(1), axis=0)

    def match(self, a, b):
        """Best control points with a to the left of b."""
        if (a, b) not in self.results:
            best = np.empty((0, 4))
            for strip in STRIPS:
                pts = self.match_strip(a, b, strip)
                if len(pts) > len(best):
                    best = pts
            self.results[(a, b)] = best
            self.progress.tick(Progress.LINK, link=True)
        return self.results[(a, b)]


# ---------- comparing every pair ----------

def coarse_features(grays, progress):
    sift = cv2.SIFT_create(nfeatures=6000, contrastThreshold=0.02)
    out = []
    for g in grays:
        progress.tick(Progress.FEATURES)
        s = COARSE_SIDE / max(g.shape)
        small = cv2.resize(g, None, fx=s, fy=s, interpolation=cv2.INTER_AREA) if s < 1 else g
        kp, desc = sift.detectAndCompute(small, None)
        out.append((np.float32([k.pt for k in kp]).reshape(-1, 2) / min(s, 1), desc))
    return out


def coarse_candidates(fa, fb):
    """Look-alike points of two whole photos in full-size pixels, before any check of geometry."""
    (pa, da), (pb, db) = fa, fb
    if da is None or db is None or len(pa) < 8 or len(pb) < 8:
        return None
    knn = cv2.BFMatcher(cv2.NORM_L2).knnMatch(da, db, k=2)
    good = [p[0] for p in knn if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
    if len(good) < COARSE_WEAK:
        return None
    return np.float32([pa[m.queryIdx] for m in good]), np.float32([pb[m.trainIdx] for m in good])


def lens_from_photos(candidates, w, h, per_mm):
    """35 mm-equivalent lens length under which the photos agree best, or None if unclear.

    With the right lens length the most matches fit a pure turn of the camera, so
    each length is scored by how many matches fit across all pairs of photos.
    """
    # The pairs with most in common say the most, and keep this quick for large sets.
    candidates = sorted(candidates, key=lambda c: -len(c[0]))[:30]

    def score(mm):
        counts = [int(turn_fit(qa, qb, w, h, mm * per_mm).sum()) for qa, qb in candidates]
        return sum(c for c in counts if c >= COARSE_STRONG)

    scores = [score(mm) for mm in FOCAL_GRID_35MM]
    k = int(np.argmax(scores))
    if scores[k] < FOCAL_EVIDENCE:
        return None
    lo, hi = FOCAL_GRID_35MM[max(k - 1, 0)], FOCAL_GRID_35MM[min(k + 1, len(FOCAL_GRID_35MM) - 1)]
    finer = list(np.linspace(lo, hi, 9))
    scores = [score(mm) for mm in finer]
    # Centre of the best-scoring stretch, which is steadier than the single best value.
    top = [mm for mm, sc in zip(finer, scores) if sc >= 0.97 * max(scores)]
    return float(np.mean(top))


class Links:
    """Matching points between pairs of photos, whichever way round they are asked for."""

    def __init__(self, w, h):
        self.w, self.h = w, h
        self.pts = {}

    def add(self, i, j, pts):
        """Record points (xi, yi, xj, yj), keeping the larger set for the pair."""
        if i > j:
            i, j, pts = j, i, pts[:, [2, 3, 0, 1]]
        if len(pts) > len(self.pts.get((i, j), ())):
            self.pts[(i, j)] = pts

    def get(self, i, j):
        pts = self.pts.get((min(i, j), max(i, j)))
        if pts is None:
            return None
        return pts if i < j else pts[:, [2, 3, 0, 1]]

    def count(self, i, j):
        pts = self.pts.get((min(i, j), max(i, j)))
        return 0 if pts is None else len(pts)

    def step(self, i, j):
        """How far j sits to the right of i, in frame widths."""
        p = self.get(i, j)
        return float(np.median(p[:, 0] - p[:, 2])) / self.w

    def rise(self, i, j):
        p = self.get(i, j)
        return float(np.median(p[:, 1] - p[:, 3])) / self.h

    def turn(self, i, j, f):
        """Angle in degrees from i round to j, for a lens of focal length f pixels."""
        p = self.get(i, j)
        cx = self.w / 2
        return float(np.degrees(np.median(np.arctan((p[:, 0] - cx) / f) - np.arctan((p[:, 2] - cx) / f))))


def groups(n, pairs):
    """Sets of photos joined to each other, directly or through others."""
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, j in pairs:
        parent[find(i)] = find(j)
    out = {}
    for i in range(n):
        out.setdefault(find(i), []).append(i)
    return sorted(out.values(), key=lambda g: g[0])


def spanning_tree(nodes, links):
    """Strongest links that join the photos into one piece, as (known, new) steps from nodes[0]."""
    nodes = set(nodes)
    placed, tree = {min(nodes)}, []
    while len(placed) < len(nodes):
        best = max(((links.count(i, j), i, j) for i in placed for j in nodes - placed if links.count(i, j)),
                   default=None)
        if best is None:
            break
        tree.append((best[1], best[2]))
        placed.add(best[2])
    return tree


def place(nodes, tree, measure):
    pos = {min(nodes): 0.0}
    for i, j in tree:
        pos[j] = pos[i] + measure(i, j)
    return pos


# ---------- choosing photos ----------

def choose(order, u, v, links, failed, period=None):
    """Cheapest chain of photos across the view. order is left to right; u, v are positions
    in frame widths and heights. With a period the chain runs all the way round and closes."""

    def join(i, j, step):
        if step <= 0.02 or (i, j) in failed:
            return None
        known = links.count(i, j)
        if step > MAX_STEP and not known:
            return None
        return (1 + THIN_COST * max(0.0, GOOD_OVERLAP - (1 - step)) + RISE_COST * abs(v[j] - v[i])
                + WEAK_COST * (1 - min(1.0, known / 150)))

    def run(seq, pos, start_cost, end_cost):
        best = {0: (start_cost(0), None)} if period else {k: (start_cost(k), None) for k in range(len(seq))}
        for b in range(1, len(seq)):
            for a in range(b):
                if a not in best:
                    continue
                c = join(seq[a], seq[b], pos[b] - pos[a])
                if c is not None and (b not in best or best[a][0] + c < best[b][0]):
                    best[b] = (best[a][0] + c, a)
        ends = [len(seq) - 1] if period else list(best)
        ends = [k for k in ends if k in best]
        if not ends:
            return None
        k = min(ends, key=lambda k: best[k][0] + end_cost(k))
        total, chain = best[k][0] + end_cost(k), []
        while k is not None:
            chain.append(seq[k])
            k = best[k][1]
        return total, chain[::-1]

    if period is None:
        lo, hi = u[order[0]], u[order[-1]]
        pos = [u[i] for i in order]
        return run(order, pos, lambda k: 1 + EDGE_COST * (pos[k] - lo), lambda k: EDGE_COST * (hi - pos[k]))[1]

    best = None
    for s in range(len(order)):
        seq = order[s:] + order[:s] + [order[s]]
        pos = [u[i] + (period if k >= len(order) - s else 0) for k, i in enumerate(seq)]
        found = run(seq, pos, lambda k: 0.0, lambda k: 0.0)
        if found and len(found[1]) >= 4 and (best is None or found[0] < best[0]):
            best = found
    return best[1][:-1] if best else None


def nearness(session, path):
    """How near the scene is across one photo: 0 at its farthest point, 1 at its nearest.

    From the depth model the app already uses for the ground. It reads relative depth
    only, which is enough to tell a fence at arm's length from the buildings behind it.
    """
    bgr = cv2.imread(str(path))
    h, w = bgr.shape[:2]
    k = DEPTH_SIDE / max(h, w)
    size = (max(14, round(w * k / 14) * 14), max(14, round(h * k / 14) * 14))
    rgb = cv2.cvtColor(cv2.resize(bgr, size, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    rgb = (rgb - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    out = session.run(None, {session.get_inputs()[0].name: rgb.transpose(2, 0, 1)[None].astype(np.float32)})[0]
    m = out.reshape(out.shape[-2], out.shape[-1]).astype(np.float64)
    lo, hi = float(m.min()), float(np.percentile(m, 98))
    return np.clip((m - lo) / max(hi - lo, 1e-9), 0, 1)


def near_at(maps, i, xy, w, h):
    m = maps[i]
    u = np.clip((xy[:, 0] / w * m.shape[1]).astype(int), 0, m.shape[1] - 1)
    v = np.clip((xy[:, 1] / h * m.shape[0]).astype(int), 0, m.shape[0] - 1)
    return m[v, u]


def far_only(pts, near):
    """Which matches to keep so that distant things decide how two photos line up.

    A hand-held phone moves a little between shots, so near things shift against what
    is behind them and no turn of the camera lines up both. Matches on near things are
    left out, as long as the distant ones are plentiful and still reach most of the way
    up and down the overlap; otherwise more of the near ones are let back in. Returns a
    mask and the limit used (None when every match is kept).
    """
    reach = np.ptp(pts[:, 1])
    for limit in NEAR_LIMITS:
        keep = near <= limit
        if keep.sum() >= FAR_MIN and np.ptp(pts[keep, 1]) >= FAR_REACH * reach:
            return keep, limit
    return np.ones(len(pts), bool), None


def spread(pts, n, near=None):
    """Up to n points spread evenly over the overlap, the most distant first.

    The overlap is cut into a grid and each square gives a point in turn, so a patch
    thick with matches (a tree, a brick wall) gets no more say than a sparse one and
    the join is held along its whole height.
    """
    if len(pts) <= n:
        return pts
    y0, x0 = pts[:, 1].min(), pts[:, 0].min()
    row = np.minimum(((pts[:, 1] - y0) / max(np.ptp(pts[:, 1]), 1e-9) * GRID_ROWS).astype(int), GRID_ROWS - 1)
    col = np.minimum(((pts[:, 0] - x0) / max(np.ptp(pts[:, 0]), 1e-9) * GRID_COLS).astype(int), GRID_COLS - 1)
    cell = row * GRID_COLS + col
    # Within a square: the most distant first, or failing that from the top down.
    rank = np.lexsort((pts[:, 0], pts[:, 1]) if near is None else (pts[:, 1], near))
    turn = np.empty(len(pts), int)
    seen = Counter()
    for i in rank:
        turn[i] = seen[cell[i]]
        seen[cell[i]] += 1
    order = np.lexsort((cell, turn))[:n]
    return pts[np.sort(order)]


def main():
    src, work = Path(sys.argv[1]), Path(sys.argv[2])
    (work / "img").mkdir(parents=True, exist_ok=True)
    files = sorted(p for p in src.iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".tif", ".tiff"))
    if len(files) < 2:
        sys.exit("Need at least two photos to stitch.")
    total = len(files)
    grays, names, tilts, headings, taken, places, offsets, focal = [], [], [], [], [], [], [], None
    progress = Progress(total)
    for i, f in enumerate(files):
        progress.tick(Progress.LOAD)
        dst = work / "img" / f"in{i:02d}.jpg"
        gray, fl, tilt, heading, when, where, utc_offset = load_upright(f, dst)
        places.append(where)
        offsets.append(utc_offset)
        focal = focal or fl
        tilts.append(tilt)
        headings.append(heading)
        taken.append(when)
        grays.append(gray)
        names.append(str(dst))
    dropped = {}   # photo -> why it is left out

    # Photos of another size or orientation cannot share a lens setting with the rest.
    shape = Counter(g.shape for g in grays).most_common(1)[0][0]
    for i, g in enumerate(grays):
        if g.shape != shape:
            dropped[i] = "size"
    live = [i for i in range(total) if i not in dropped]
    if len(live) < 2:
        sys.exit("Photos must all have the same size and orientation.")
    h, w = shape
    per_mm = math.hypot(w, h) / 43.27   # pixels of focal length per mm of 35 mm-equivalent
    f_px = float(focal or DEFAULT_FOCAL_35MM) * per_mm
    focal_from = "exif" if focal else "default"

    # 1. Compare every pair at reduced size.
    feats = coarse_features(grays, progress)
    candidates = {}
    for a, b in ((a, b) for a in live for b in live if a < b):
        found = coarse_candidates(feats[a], feats[b])
        if found is not None:
            candidates[(a, b)] = found
        progress.tick(Progress.PAIR)
    del feats
    if not focal:
        mm = lens_from_photos(list(candidates.values()), w, h, per_mm)
        if mm:
            f_px, focal_from = mm * per_mm, "photos"
    coarse = Links(w, h)
    for (a, b), (qa, qb) in candidates.items():
        pts = np.unique(np.hstack([qa, qb])[turn_fit(qa, qb, w, h, f_px)].round(1), axis=0)
        if len(pts) >= COARSE_WEAK and abs(np.median(pts[:, 1] - pts[:, 3])) <= MAX_RISE * h:
            coarse.add(a, b, pts)
    debug("pairs", " ".join(f"{a + 1}-{b + 1}:{len(p)}@{coarse.step(a, b):+.2f}" for (a, b), p in coarse.pts.items()))

    fine = Strips(grays, f_px, progress)
    links = Links(w, h)
    failed = set()   # (left, right) pairs that turned out to share nothing usable
    tried = set()    # (left, right) pairs a link has been attempted for

    def link(a, b):
        """Try to link a to b on its right at full size; True if they join."""
        if (a, b) in failed:
            return False
        tried.add((a, b))
        rough = coarse.get(a, b)
        if rough is not None and len(rough) >= COARSE_ENOUGH:
            # The reduced copies are still finer than the finished panorama, and their
            # matches cover the whole overlap. With plenty of them, matching again at
            # full size takes most of the stitching time and places the join no better.
            pts = rough
            debug(f"link {a + 1}->{b + 1}: reduced {len(rough)}, full size not needed")
        else:
            pts = fine.match(a, b)
            debug(f"link {a + 1}->{b + 1}: full size {len(pts)}, reduced {0 if rough is None else len(rough)}")
            if rough is not None and len(rough) >= COARSE_STRONG and len(rough) > len(pts):
                pts = rough
        if len(pts) < MIN_INLIERS:
            failed.add((a, b))
            return False
        links.add(a, b, pts)
        return True

    # The order a person gave, as upload numbers from 1 (--order=3,1,2): the sweep is taken
    # to run exactly so. Each photo is joined to the next where they overlap; where they do
    # not, there is a gap. Photos not listed are left out. Nothing is chosen or reordered.
    given = next((a.split("=", 1)[1] for a in sys.argv[3:] if a.startswith("--order=")), None)
    if given:
        final = [i for i in dict.fromkeys(int(x) - 1 for x in given.split(",") if x.strip().isdigit()) if i in live]
        if len(final) < 2:
            sys.exit("Need at least two photos to stitch.")
        dropped.update({i: "spare" for i in live if i not in final})
        holds = [link(a, b) for a, b in zip(final, final[1:])]
        runs = [[final[0]]]
        for i, ok in zip(final[1:], holds):
            runs.append([i]) if not ok else runs[-1].append(i)
        fov = 2 * math.degrees(math.atan(w / 2 / f_px))
        if len(runs) > 1 and len(final) * fov < 360 * 0.9:
            # Too few photos to suppose a full circle with gaps: say where the gaps are.
            json.dump({"groups": runs}, open(work / "gaps.json", "w"))
            main_run = max(runs, key=len)
            if "--partial" not in sys.argv or len(main_run) < 2:
                sys.exit("Some of these photos do not overlap, so they cannot be joined into one panorama.")
            dropped.update({i: "apart" for i in final if i not in main_run})
            final = main_run
        print(f"photos taken in the order given: {[i + 1 for i in final]}", flush=True)
        chains = [None]      # one sweep: every join in it is tried below
    else:
        for (a, b), pts in coarse.pts.items():
            if len(pts) >= COARSE_STRONG:
                links.add(a, b, pts)
        # Weaker pairs count only if they hold up at full size, and only where they would
        # join photos that are not already connected.
        for (a, b), pts in sorted(coarse.pts.items(), key=lambda kv: -len(kv[1])):
            if len(pts) < COARSE_STRONG and len({tuple(g) for g in groups(total, links.pts) if a in g or b in g}) > 1:
                link(a, b) if coarse.step(a, b) > 0 else link(b, a)

        def layout(nodes):
            tree = spanning_tree(nodes, links)
            return tree, place(nodes, tree, links.step), place(nodes, tree, links.rise)

        # 2. Groups that share nothing at reduced size may still touch along a thin edge.
        #    Try the right end of each against the left end of the others, filename
        #    neighbours first, since that is the usual shooting order.
        while True:
            parts = [g for g in groups(total, links.pts) if g[0] in live]
            if len(parts) < 2:
                break
            ends = []
            for g in parts:
                _, u, _ = layout(g)
                ends.append((min(g, key=u.get), max(g, key=u.get)))
            k = len(parts)
            tries = [(x, x + 1) for x in range(k - 1)] + [(k - 1, 0)]
            if k <= 6:
                tries += [(x, y) for x in range(k) for y in range(k) if x != y and (x, y) not in tries]
            if not any(link(ends[x][1], ends[y][0]) for x, y in tries):
                break

        # 3. Within each group: order the photos, see whether they come full circle, and
        #    keep the cheapest chain whose joins all hold at full size.
        parts = [g for g in groups(total, links.pts) if g[0] in live]
        chains = []   # per group: dict(order, ring, u)
        for g in parts:
            wrap_tried = False
            while True:
                tree, u, v = layout(g)
                period = None
                # A link that disagrees with the layout by more than a frame or so means the
                # two photos meet the long way round: the sweep comes full circle.
                gaps = [(abs(u[a] + links.step(a, b) - u[b]), a, b) for (a, b) in links.pts
                        if a in u and b in u and (a, b) not in tree and (b, a) not in tree]
                gaps = [x for x in gaps if x[0] > RING_GAP]
                if gaps:
                    gap, a, b = min(gaps)

                    def closure(f):
                        ang = place(g, tree, lambda i, j: links.turn(i, j, f))
                        return abs(ang[a] + links.turn(a, b, f) - ang[b])

                    if focal_from == "exif":
                        ok = 0.8 <= closure(f_px) / 360 <= 1.2
                    else:
                        # No lens data: the circle itself says how wide the lens is, because
                        # the turns between photos must add up to 360 degrees.
                        lo, hi = (x * per_mm for x in FOCAL_RANGE_35MM)
                        ok = closure(lo) > 360 > closure(hi)
                        if ok:
                            for _ in range(40):
                                mid = (lo + hi) / 2
                                lo, hi = (mid, hi) if closure(mid) > 360 else (lo, mid)
                            f_px, focal_from = (lo + hi) / 2, "circle"
                            fine.f = f_px
                    if not ok:         # not a believable circle: a false link
                        failed.update([(a, b), (b, a)])
                        del links.pts[(a, b)]
                        continue
                    period = gap
                    u = {i: x % period for i, x in u.items()}
                order = sorted(g, key=lambda i: (u[i], i))
                chain = choose(order, u, v, links, failed, period)
                if chain is None:      # cannot get all the way round after all
                    chain, period = choose(order, u, v, links, failed), None
                debug("layout", {i + 1: round(u[i], 2) for i in order}, "period", period,
                      "tree", [(a + 1, b + 1) for a, b in tree], "chain", [i + 1 for i in chain])
                pairs = list(zip(chain, chain[1:])) + ([(chain[-1], chain[0])] if period else [])
                if not all([link(a, b) for a, b in pairs]):
                    continue           # a join did not hold: choose again without it
                if period is None and not wrap_tried and len(chain) > 2:
                    # Does the right end meet the left end? Photos repeating an end view count too.
                    wrap_tried = True
                    rights = [chain[-1]] + [i for i in order[::-1] if i != chain[-1] and u[chain[-1]] - u[i] < SAME_VIEW][:1]
                    lefts = [chain[0]] + [i for i in order if i != chain[0] and u[i] - u[chain[0]] < SAME_VIEW][:1]
                    if any(link(a, b) for a in rights for b in lefts if a != b):
                        continue
                chains.append({"order": chain, "ring": bool(period), "u": u, "period": period, "all": g})
                break

        # 4. Decide which groups make the panorama.
        fov = 2 * math.degrees(math.atan(w / 2 / f_px))
        main_part = max(chains, key=lambda c: (len(c["all"]), -c["all"][0]))
        reach = sum((c["u"][c["order"][-1]] - c["u"][c["order"][0]] + 1) * fov for c in chains)
        if len(chains) > 1 and not main_part["ring"] and reach < 360 * 0.9 and not (
                "--partial" in sys.argv and len(main_part["order"]) > 1):
            # The photos do not all join up and there are too few to suppose a full circle
            # with gaps. Say where the gaps are, so the missing views can be photographed.
            json.dump({"groups": [c["order"] for c in order_groups(chains, headings, taken)[0]]},
                      open(work / "gaps.json", "w"))
            sys.exit("Some of these photos do not overlap, so they cannot be joined into one panorama.")
        if len(chains) > 1 and (main_part["ring"] or reach < 360 * 0.9):
            # The main group is a full circle already, or was asked for on its own. The
            # groups are noted all the same, so every photo and the gaps between them can
            # still be shown beside the panorama.
            json.dump({"groups": [c["order"] for c in order_groups(chains, headings, taken)[0]]},
                      open(work / "gaps.json", "w"))
            for c in chains:
                if c is not main_part:
                    dropped.update({i: "apart" for i in c["all"]})
            chains = [main_part]
        for c in chains:
            # The cheapest chain uses as few photos as will cover the view. The camera
            # moves a little between hand-held shots, and the fewer the photos, the
            # further it moved across each join: something close, like a pole, then sits
            # far apart in the two photos and no seam can keep it whole. So a photo left
            # over is put back between the two it lies between, when it joins both and
            # shows a view of its own. Each join then spans less movement.
            used, u, period = c["order"], c["u"], c["period"]
            between = (lambda a, b: (u[b] - u[a]) % period) if period else (lambda a, b: u[b] - u[a])
            for i in sorted((i for i in c["all"] if i not in used), key=lambda i: u[i]):
                pairs = list(zip(range(len(used)), range(1, len(used)))) + ([(len(used) - 1, 0)] if period else [])
                for ka, kb in pairs:
                    a, b = used[ka], used[kb]
                    if (SAME_VIEW <= between(a, i) <= between(a, b) - SAME_VIEW
                            and between(a, i) + between(i, b) <= between(a, b) + 1e-6
                            and link(a, i) and link(i, b)):
                        used.insert(ka + 1, i)
                        debug(f"photo {i + 1} put back between {a + 1} and {b + 1}")
                        break
            for i in c["all"]:
                if i not in used:
                    gaps = [abs(c["u"][i] - c["u"][j]) for j in used]
                    if c["period"]:
                        gaps = [min(x, c["period"] - x) for x in gaps]
                    dropped[i] = "repeat" if min(gaps) < SAME_VIEW else "spare"

        # Groups that share nothing are ordered by other clues; the builder places the gaps by estimate.
        ordered, clue = order_groups(chains, headings, taken)
        if len(chains) > 1:
            print(f"{len(chains)} groups share nothing with each other; ordered by {clue}", flush=True)
        final = [i for c in ordered for i in c["order"]]
        if len(chains) > 1 or chains[0]["ring"]:
            # A circle has no left end. Start it at the earliest photo, which the builder puts
            # at the centre, so photos uploaded in shooting order face the way they always did.
            k = final.index(min(final))
            final = final[k:] + final[:k]
    n = len(final)
    joins = []
    depth = next((Path(a.split("=", 1)[1]) for a in sys.argv[3:] if a.startswith("--depth=")), None)
    near_maps = {}
    if depth and depth.exists():
        try:
            import onnxruntime
            session = onnxruntime.InferenceSession(str(depth), providers=["CPUExecutionProvider"])
            near_maps = {i: nearness(session, names[i]) for i in final}
        except Exception as e:   # the points are then chosen by position alone
            print(f"depth model not used: {e}", file=sys.stderr, flush=True)
            near_maps = {}
    for k in range(n):
        a, b = final[k], final[(k + 1) % n]
        if n == 2 and k == 1:
            break
        ok = (a, b) not in failed and ((a, b) in tried or len(chains) == 1) and link(a, b)
        pts = links.get(a, b) if ok else np.empty((0, 4))
        overlap = round(float(1 - np.median(pts[:, 0] - pts[:, 2]) / w), 3) if ok else None
        chosen_pts, near, limit = pts, None, None
        if ok and near_maps:
            near = np.maximum(near_at(near_maps, a, pts[:, :2], w, h), near_at(near_maps, b, pts[:, 2:], w, h))
            keep, limit = far_only(pts, near)
            chosen_pts, near = pts[keep], near[keep]
        print(f"join {a + 1}-{b + 1}: {len(pts)} matches, "
              f"{'linked, overlap ~' + str(overlap) if ok else 'no link'}"
              + (f", {len(chosen_pts)} on distant things" if limit else ""), flush=True)
        joins.append({"a": k, "b": (k + 1) % n, "linked": ok, "matches": int(len(pts)), "overlap": overlap,
                      # Nearness above which matches were left out; None when all could be used.
                      "nearLimit": limit,
                      "points": spread(chosen_pts, MAX_POINTS, near).round(2).tolist() if ok else []})

    print(f"using {n} of {total} photos: {[i + 1 for i in final]}"
          + (f"; left out {({i + 1: why for i, why in sorted(dropped.items())})}" if dropped else "")
          + f"; lens {f_px / per_mm:.1f} mm from {focal_from}", flush=True)
    # Hugin's tools take photos in filename order whatever order they are given in, so
    # the chosen photos are named by their place in the sweep. The rest are not needed.
    chosen = []
    for k, i in enumerate(final):
        chosen.append(str(Path(names[i]).with_name(f"{k:02d}.jpg")))
        Path(names[i]).rename(chosen[-1])
    for i in dropped:
        Path(names[i]).unlink()
    json.dump({"images": chosen, "width": w, "height": h,
               "focal35": round(f_px / per_mm, 3), "focal_from_exif": focal_from == "exif", "focal_from": focal_from,
               "tilts": [tilts[i] for i in final], "headings": [headings[i] for i in final], "joins": joins,
               "places": [places[i] for i in final], "taken": [taken[i] for i in final],
               "utcOffsets": [offsets[i] for i in final],
               "total": total, "used": final,
               "dropped": [{"index": i, "reason": why} for i, why in sorted(dropped.items())]},
              open(work / "matches.json", "w"))


if __name__ == "__main__":
    main()
