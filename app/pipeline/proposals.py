"""Turn the votes into what Blender draws: objects (furniture models) and zones (surfaces
laid on the ground), for the part of the map a panorama can see.

Usage: python3 proposals.py <votes.json | https://.../api> [--summary]

The votes are the Exit 12N map's submissions: a saved copy of them, or the address of
its votes API (read only). Positions are metres east and north of that map's origin.

Where this comes from, in the exit12n project (see SOURCES.md beside this file):
  * The tally (what is voted in, voted down, voted away; drawings on one spot joined)
    and the footprints are step 65's, `65-render-the-votes/15-tally-the-votes.py`.
  * Draped and level surfaces and strips follow step 65's `25-shape-the-items.py`.
  * What each type of proposal stands as (which model, how many, on what surface) and
    its colours follow the map's own `40-vote-on-proposals/15-model-each-proposal.ts`
    and `10-define-proposal-types.ts`, so a panorama shows what the map shows.

What is drawn, by the user's decisions of December 2026:
  * A proposal voted in (more up than down) is drawn. One voted down, or with no lead,
    is not.
  * Something voted away is hatched. Where a proposal voted in lies over it, that
    proposal covers the hatching, so only what has no replacement shows as hatched.
  * Nothing is erased from the photo.

Some of the map's shapes are built in its own code rather than from a model (a pergola,
an amphitheatre, a footbridge). Those are drawn here as a plain slab of their footprint
and are listed as "simplified" in the report.
"""
import json
import math
import ssl
import sys
import urllib.request
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from surroundings import triangulate

EXIT12N_ORIGIN = (40.81765, -73.961037)     # the Exit 12N map's origin: its positions are metres from here
LIFT = 0.05                                 # metres a draped surface lies above the ground
MAX_OBJECTS = 250                           # the nearest are kept when a view holds more
TREE_EVERY = 8.0                            # metres between the trees of a tree-lined street
TREE_CROWN = 5.0                            # metres across, as the map draws them


class VotesUnavailable(Exception):
    """The votes could not be read, with the reason."""


# ---------- reading and tallying (step 65, 15-tally-the-votes.py) ----------

def read_submissions(source):
    """The submissions from a saved copy or from the votes API's address. Read only."""
    source = str(source)
    if not source.startswith(("http://", "https://")):
        try:
            return json.loads(Path(source).read_text())
        except (OSError, ValueError) as e:
            raise VotesUnavailable(f"The saved votes could not be read: {e}") from e
    ctx = ssl.create_default_context()
    try:
        import certifi
        ctx.load_verify_locations(certifi.where())
    except Exception:   # noqa: BLE001
        pass
    req = urllib.request.Request(source.rstrip("/") + "/submissions", headers={"User-Agent": "panorama-map/0.1", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30, context=ctx) as r:
            return json.loads(r.read())
    except Exception as e:   # noqa: BLE001
        raise VotesUnavailable(f"The votes API did not answer: {e}") from e


def turned(x, y, deg, cx, cy):
    """A local offset (east, north) turned clockwise by deg about (cx, cy): the map's own turned()."""
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return cx + x * c + y * s, cy - x * s + y * c


def circle(cx, cy, r, n=32):
    return [(cx + r * math.cos(t), cy + r * math.sin(t)) for t in np.linspace(0, 2 * math.pi, n, endpoint=False)]


def resample(pts, step=1.0):
    """A line at even spacing, repeated points dropped."""
    pts = np.asarray(pts, float)[:, :2]
    seg = np.hypot(*np.diff(pts, axis=0).T)
    pts = pts[np.r_[True, seg > 1e-6]]
    if len(pts) < 2:
        return pts
    seg = np.hypot(*np.diff(pts, axis=0).T)
    s = np.r_[0, np.cumsum(seg)]
    t = np.r_[np.arange(0, s[-1], step), s[-1]]
    return np.column_stack([np.interp(t, s, pts[:, 0]), np.interp(t, s, pts[:, 1])])


def smooth(pts, win=9):
    """A moving average that keeps both ends: a hand-drawn line without its wobble."""
    pts = np.asarray(pts, float)
    if len(pts) <= win:
        return pts
    k = np.ones(win) / win
    out = np.column_stack([np.convolve(np.pad(pts[:, i], win // 2, mode="edge"), k, mode="valid") for i in (0, 1)])
    out[0], out[-1] = pts[0], pts[-1]
    return out


def footprint(s):
    """A point drawing's outline: a turned rectangle or a circle."""
    x, y = s["coords"][0][0], s["coords"][0][1]
    r = s["widthM"] / 2
    half = (s.get("lengthM") or s["widthM"]) / 2
    if s.get("shape") == "square":
        return [turned(px, py, s.get("rotationDeg") or 0, x, y) for px, py in [(-r, half), (r, half), (r, -half), (-r, -half)]]
    return circle(x, y, r)


def counts(s):
    dirs = [v.get("dir", v.get("value")) for v in s.get("votes") or []]
    return sum(1 for d in dirs if d == 1), sum(1 for d in dirs if d == -1)


def same_spot(a, b, tol=8.0):
    if a["typeId"] != b["typeId"] or a["kind"] != b["kind"] or (a.get("existing") or {}).get("id") != (b.get("existing") or {}).get("id"):
        return False
    if a["kind"] == "point":
        return math.dist(a["coords"][0][:2], b["coords"][0][:2]) < (40.0 if a["typeId"] == "add-pedestrian-bridge" else tol)
    pa, pb = resample(a["coords"]), resample(b["coords"])
    d = np.hypot(pa[:, None, 0] - pb[None, :, 0], pa[:, None, 1] - pb[None, :, 1])
    return bool(np.median(d.min(1)) < tol / 2 and np.median(d.min(0)) < tol / 2)


def tally(subs):
    """The drawings sorted by their votes, copies on one spot joined into one item.

    Each item is {main, ids, up, down}: the best-supported drawing, every copy's id and
    the best copy's votes (the same voters back each copy).
    """
    items = []
    for s in sorted(subs, key=lambda s: s.get("createdAt", 0)):
        up, down = counts(s)
        for it in items:
            if any(same_spot(s, o) for o in it["drawings"]):
                it["ids"].append(s["id"])
                it["drawings"].append(s)
                it["up"], it["down"] = max(it["up"], up), max(it["down"], down)
                break
        else:
            items.append({"ids": [s["id"]], "drawings": [s], "up": up, "down": down})
    out = {"voted_in": [], "voted_down": [], "voted_away": [], "kept": [], "no_lead": []}
    for it in items:
        it["main"] = max(it["drawings"], key=lambda s: (len(s.get("votes") or []), -s.get("createdAt", 0)))
        removal = it["main"]["typeId"].startswith("remove-")
        lead = it["up"] - it["down"]
        key = ("voted_away" if lead > 0 else "kept" if lead < 0 else "no_lead") if removal else \
              ("voted_in" if lead > 0 else "voted_down" if lead < 0 else "no_lead")
        out[key].append(it)
    return out


# ---------- what each type stands as (the map's 15-model-each-proposal.ts) ----------

PAVING = {"plaza": "#ded9cf", "skate": "#cbc5b9", "play": "#cdb9a3", "island": "#d2ccc1", "lawn": "#a5b787", "meadow": "#a3a86e",
          "rain": "#7f9468", "gravel": "#cfc2aa", "sand": "#d9c6a0", "wet": "#b9c4c9", "granite": "#9d9a94", "timber": "#b48f6a"}
# The width each type is drawn at when new (10-define-proposal-types.ts, TYPE_DEFAULTS): a model grows with its drawing from here.
DEFAULT_WIDTH = {"add-planter-boxes": 1.0, "add-bench": 1.8, "add-bus-shelter": 4.0, "add-bike-parking": 1.0, "add-citibike-station": 8.0,
                 "food-truck": 7.0, "performance-stage": 10.0}
# One model. "grows": with the drawing from its default width. A number: the model's real size, whatever the drawing.
# ("whole", m): one structure, real size when the drawing is m wide.
SINGLE = {
    "add-planter-boxes": ("planter", "grows"), "add-bench": ("bench", "grows"), "food-truck": ("food-truck", "grows"),
    "add-bus-shelter": ("bus-shelter", "grows"), "add-bike-parking": ("bike-rack", "grows"), "add-citibike-station": ("bike-dock", "grows"),
    "performance-stage": ("performance-stage", "grows"),
    "add-intersection-lighting": ("lamp", 1.0), "add-pedestrian-signal": ("traffic-light", 1.0), "add-audible-pedestrian-signal": ("traffic-light", 1.0),
    "fix-signal-timing": ("traffic-light", 1.0), "extend-crossing-time": ("traffic-light", 1.0), "ban-turn-on-red": ("traffic-light", 1.0),
    "clear-sidewalk-obstruction": ("barrier", 1.2), "bike-repair-stand": ("repair-stand", 1.0), "wayfinding-sign": ("wayfinding-sign", 1.0),
    "drinking-fountain": ("drinking-fountain", 1.0),
    "playground": ("playground", ("whole", 15)), "ring-trek": ("ring-trek", ("whole", 5)), "fitness-station": ("fitness-rig", ("whole", 10)),
    "swings": ("swings", ("whole", 6.5)), "climbing-boulder": ("boulder", ("whole", 4)), "cafe-kiosk": ("kiosk", ("whole", 5)),
    "comfort-station": ("comfort-station", ("whole", 10)),
}
# A soft surface draped on the ground, in the map's colour for it.
SOFT = {"lawn": "lawn", "rain-garden": "rain", "pollinator-meadow": "meadow", "dog-run": "gravel", "community-garden": "lawn"}
# A paved surface under an arrangement.
PAVED = {"add-pedestrian-plaza": "plaza", "street-redesign": "plaza", "skate-park": "skate", "add-curb-extension": "island",
         "add-pedestrian-refuge-island": "island", "add-raised-crosswalk": "island", "spray-shower": "wet"}
PLAIN = {"add-curb-cut": "#e0b000", "fix-curb-cut": "#e0b000", "add-tactile-paving": "#e0b000", "add-accessible-parking-space": "#1e88e5"}
# A court: a level pad of its surface, its long side the drawing's width; (how wide for its length, colour, net model).
COURTS = {"tennis-court": (0.5, "#447eaf", "pickleball-net"), "clay-tennis-court": (0.5, "#b5573a", "pickleball-net"),
          "basketball-court": (16.5 / 28, "#af6745", None), "pickleball-court": (0.5, "#447eaf", "pickleball-net"),
          "handball-court": (6.1 / 10.36, PAVING["skate"], None), "sand-volleyball-court": (0.6, PAVING["sand"], "volleyball-net"),
          "mini-pitch": (0.64, "#98b27c", None), "bocce-court": (3.66 / 18.29, "#d2c7b4", None)}
# Built in the map's own code, with no model: drawn here as a slab of the footprint.
SIMPLIFIED = {"pergola", "shade-sail", "scenic-overlook", "amphitheater", "kayak-launch", "add-pedestrian-bridge", "add-subway-elevator",
              "fix-broken-elevator", "public-art", "create-your-own"}


def arrangement(type_id, w):
    """The models of a type that is several things: [(model, east, north, turn clockwise, scale)], about its centre."""
    out = []

    def ring(n, r, model, scale=1.0):
        return [(model, math.cos(2 * math.pi * i / n) * r, -math.sin(2 * math.pi * i / n) * r, 360 * i / n + 90, scale) for i in range(n)]

    def row(n, pitch, model, fit=1.0, turn=0):
        return [(model, (i - (n - 1) / 2) * pitch * min(1, fit), 0.0, turn, min(1, fit)) for i in range(n)]

    if type_id == "add-seating":                      # a café set and its parasol per 4 m of width
        n = max(1, min(4, round(w / 4)))
        for i in range(n):
            a, r = 2 * math.pi * i / n, (w * 0.25 if n > 1 else 0)
            out += [("seating-set", math.cos(a) * r, -math.sin(a) * r, -math.degrees(a), 1.0), ("parasol", math.cos(a) * r, -math.sin(a) * r, 0, 1.0)]
    elif type_id == "market-stalls":                  # a row, about one per 3 m
        n = max(1, min(6, round(w / 3.2)))
        out = row(n, 2.9, "market-stall", w / (n * 2.9))
    elif type_id == "chess-tables":
        n = max(1, min(6, round(w / 2)))
        out = row(n, 1.9, "chess-table", w / (n * 1.9), turn=90)
    elif type_id == "litter-and-recycling-bins":
        out = [("trash-can", -0.45, 0, 0, 1.0), ("trash-can", 0.45, 0, 0, 1.0)]
    elif type_id == "picnic-area":
        n = max(1, min(6, round(w / 4)))
        r = w * 0.3 if n > 1 else 0
        out = [("picnic-table", math.cos(2 * math.pi * i / n) * r, -math.sin(2 * math.pi * i / n) * r, -360 * i / n, 1.0) for i in range(n)]
        out.append(("trash-can", w * 0.42, -w * 0.42, 0, 1.0))
    elif type_id == "barbecue-area":
        n = max(1, min(4, round(w / 3)))
        out = [("grill", (i - (n - 1) / 2) * 3, w * 0.3, 0, 1.0) for i in range(n)] + [("picnic-table", 0, -w * 0.2, 0, 1.0)]
    elif type_id == "fix-dangerous-intersection":
        out = ring(8, w / 2 - 1, "cone", 1.4) + [("traffic-light", 0, 0, 0, 1.2)]
    elif type_id == "daylight-this-corner":
        out = ring(5, w / 3, "bollard")
    elif type_id == "granite-blocks":
        n = max(2, min(6, round(w / 1.5)))
        out = [("bollard", (i - (n - 1) / 2) * (w / n), 0, 0, 1.0) for i in range(n)]
    elif type_id in ("add-pedestrian-plaza", "street-redesign"):
        out = ring(4, w * 0.3, "bench") + [("picnic-table", 0, 0, 0, 1.0), ("parasol", 0, 0, 0, 1.0), ("trash-can", w * 0.21, -w * 0.21, 0, 1.0)]
    elif type_id == "community-garden":
        cols, rows = max(1, int((w - 1.5) // 3.2)), max(1, int((w - 1.5) // 2.0))
        out = [("raised-bed", (i - (cols - 1) / 2) * 3.2, (j - (rows - 1) / 2) * 2.0, 0, 1.0) for i in range(cols) for j in range(rows)]
    elif type_id == "dog-run":
        out = [("bench", -w * 0.3, w * 0.3, 0, 1.0), ("drinking-fountain", w * 0.3, -w * 0.3, 0, 1.0), ("trash-can", w * 0.42, w * 0.42, 0, 1.0)]
    elif type_id == "add-curb-extension":
        out = [("planter", 0, 0, 0, 1.0)] + [("bollard", side * (w / 2 - 0.4), -(w / 2 - 0.4), 0, 1.0) for side in (-1, 1)]
    elif type_id == "add-pedestrian-refuge-island":
        out = [("bollard", side * max(0, w / 2 - 0.3), 0, 0, 1.0) for side in (-1, 1)]
    elif type_id == "skate-park":
        out = [("quarter-pipe", 0, w * 0.35, 180, 1.0), ("skate-ledge", -w * 0.2, -w * 0.1, 0, 1.0), ("skate-rail", w * 0.2, -w * 0.2, 90, 1.0)]
    elif type_id == "ping-pong-table":
        out = [("ping-pong", 0, 0, 0, min(1, w / 3))]
    return out


def lane_colour(type_id, colour):
    """A line's fill, as the map paints it (lanePaint)."""
    if "crosswalk" in type_id:
        return "#4d5156"
    if "calming" in type_id or "speed" in type_id:
        return "#5a5e63"
    return {"add-stairs": "#cfc9bd", "boardwalk": "#b48f6a", "jogging-loop": "#b5604f"}.get(type_id, colour)


def rgb(colour):
    """'#a5b787' as [r, g, b] from 0 to 1. Anything unreadable is a mid grey."""
    try:
        c = colour.lstrip("#")
        return [round(int(c[i:i + 2], 16) / 255, 4) for i in (0, 2, 4)]
    except (AttributeError, ValueError, IndexError):
        return [0.62, 0.62, 0.62]


# ---------- shapes on the ground (step 65, 25-shape-the-items.py) ----------

class Ground:
    """The ground's height at places, from surroundings.py's answer."""

    def __init__(self, found):
        g = found["ground"]
        self.rows = np.asarray(g["heights"], float)
        self.x0, self.y0, self.step = g["x0"], g["y0"], g["step"]
        self.x1 = self.x0 + (self.rows.shape[1] - 1) * self.step
        self.y1 = self.y0 + (self.rows.shape[0] - 1) * self.step

    def holds(self, x, y):
        return (np.asarray(x) >= self.x0) & (np.asarray(x) <= self.x1) & (np.asarray(y) >= self.y0) & (np.asarray(y) <= self.y1)

    def at(self, x, y):
        c = np.clip((np.asarray(x, float) - self.x0) / self.step, 0, self.rows.shape[1] - 1.001)
        r = np.clip((np.asarray(y, float) - self.y0) / self.step, 0, self.rows.shape[0] - 1.001)
        c0, r0 = c.astype(int), r.astype(int)
        fc, fr = c - c0, r - r0
        z = self.rows
        return z[r0, c0] * (1 - fr) * (1 - fc) + z[r0, c0 + 1] * (1 - fr) * fc + z[r0 + 1, c0] * fr * (1 - fc) + z[r0 + 1, c0 + 1] * fr * fc


def split(tris, step):
    """Split flat triangles at the middle of their longest side until none is longer than step,
    so a draped surface follows the ground between its edges as well as along them."""
    out, todo = [], [np.asarray(t, float) for t in tris]
    while todo:
        t = todo.pop()
        e = [np.hypot(*(t[(i + 1) % 3] - t[i])) for i in range(3)]
        i = int(np.argmax(e))
        if e[i] <= step:
            out.append(t)
            continue
        a, b, c = t[i], t[(i + 1) % 3], t[(i + 2) % 3]
        m = (a + b) / 2
        todo += [np.array([a, m, c]), np.array([m, b, c])]
    return out


def mesh(tris3):
    """Triangles of [x, y, z] as a scene mesh (corners shared where they coincide)."""
    index, vertices, faces = {}, [], []
    for t in tris3:
        face = []
        for p in t:
            key = (round(float(p[0]), 3), round(float(p[1]), 3), round(float(p[2]), 3))
            if key not in index:
                index[key] = len(vertices)
                vertices.append(list(key))
            face.append(index[key])
        if len(set(face)) == 3:
            faces.append(face)
    return vertices, faces


def drape(ring, ground, lift=LIFT, step=2.0, level=False):
    """An area as triangles on the ground, or level at the median height under it with a
    skirt down to the ground (a court on a slope is a terrace, not a tilted box)."""
    ring = [tuple(map(float, p[:2])) for p in ring]
    flat = split([[ring[a], ring[b], ring[c]] for a, b, c in triangulate(ring)], step)
    flat = [t for t in flat if ground.holds(*t.mean(0))]
    if not flat:
        return []
    if not level:
        return [np.column_stack([t, ground.at(t[:, 0], t[:, 1]) + lift]) for t in flat]
    pts = np.concatenate(flat)
    z = float(np.median(ground.at(pts[:, 0], pts[:, 1]))) + lift
    tris = [np.column_stack([t, np.full(3, z)]) for t in flat]
    edge = resample(ring + ring[:1], 1.0)
    low = np.minimum(ground.at(edge[:, 0], edge[:, 1]), z)
    for (a, b), (za, zb) in zip(zip(edge[:-1], edge[1:]), zip(low[:-1], low[1:])):
        if z - min(za, zb) > 0.02:
            tris += [np.array([[*a, za], [*b, zb], [*b, z]]), np.array([[*a, za], [*b, z], [*a, z]])]
    return tris


def strip(line, width, ground, lift=LIFT):
    """A line with a width, draped: a path, a lane, a boardwalk."""
    c = smooth(resample(line, 1.0))
    if len(c) < 2:
        return []
    d = np.gradient(c, axis=0)
    d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)
    n = np.column_stack([-d[:, 1], d[:, 0]]) * width / 2
    left, right = c + n, c - n
    L = np.column_stack([left, ground.at(left[:, 0], left[:, 1]) + lift])
    R = np.column_stack([right, ground.at(right[:, 0], right[:, 1]) + lift])
    keep = ground.holds(c[:-1, 0], c[:-1, 1]) & ground.holds(c[1:, 0], c[1:, 1])
    return [t for i in np.nonzero(keep)[0] for t in (np.array([L[i], R[i], R[i + 1]]), np.array([L[i], R[i + 1], L[i + 1]]))]


# ---------- the scene's objects and zones ----------

def build(subs, found, eye_xy, reach=None):
    """What the votes put within reach of a camera: {objects, zones, report}.

    `found` is surroundings.py's answer in the Exit 12N map's own metres (its origin
    given as the origin), so the votes' positions need no conversion. `reach` is how far
    from the camera things are drawn (by default as far as the ground is known).
    """
    ground = Ground(found)
    reach = reach or found["radiusM"]
    t = tally(subs)
    objects, zones, report = [], [], []

    def near(points):
        p = np.asarray(points, float)[:, :2]
        return bool((np.hypot(p[:, 0] - eye_xy[0], p[:, 1] - eye_xy[1]) <= reach).any())

    def note(it, drawn, **more):
        s = it["main"]
        report.append({"id": s["id"], "typeId": s["typeId"], "label": s.get("label"), "up": it["up"], "down": it["down"], "drawnAs": drawn,
                       "createdAt": s.get("createdAt"), **more})

    def zone(s, tris, colour, suffix="", hatch=False):
        if not tris:
            return False
        vertices, faces = mesh(tris)
        zones.append({"id": s["id"] + suffix, "vertices": vertices, "faces": faces, "colour": rgb(colour), **({"hatch": True} if hatch else {})})
        return True

    def stand(s, parts, lift=0.0):
        """Models about the drawing's centre, each on the ground at its own feet."""
        cx, cy, turn = s["coords"][0][0], s["coords"][0][1], s.get("rotationDeg") or 0
        made = 0
        for k, (model, east, north, extra, scale) in enumerate(parts):
            x, y = turned(east, north, turn, cx, cy)
            if not ground.holds(x, y):
                continue
            objects.append({"id": f"{s['id']}:{k}", "of": s["id"], "model": model, "x": round(x, 3), "y": round(y, 3),
                            "z": round(float(ground.at(x, y)) + lift, 3), "rotationDeg": round((turn + extra) % 360, 2), "scale": round(scale, 4)})
            made += 1
        return made

    # Things voted away first: whatever is voted in over them is laid on top.
    for it in t["voted_away"]:
        s = it["main"]
        fp = (s.get("existing") or {}).get("footprint") or {}
        if fp.get("ring"):
            outline, tris = fp["ring"], drape(fp["ring"], ground, lift=LIFT / 2)
        elif fp.get("path"):
            outline, tris = fp["path"], strip(fp["path"], 2 * fp.get("radiusM", 1.5), ground, lift=LIFT / 2)
        elif "x" in fp:
            outline = circle(fp["x"], fp["y"], fp.get("radiusM", 2))
            tris = drape(outline, ground, lift=LIFT / 2)
        else:
            outline = [p[:2] for p in s["coords"]]
            tris = strip(outline, s.get("widthM", 3), ground, lift=LIFT / 2) if s["kind"] == "line" else drape(footprint(s), ground, lift=LIFT / 2)
        if near(outline) and zone(s, tris, "#000000", hatch=True):
            note(it, "hatched")

    for it in t["voted_in"]:
        s = it["main"]
        tid, w = s["typeId"], float(s.get("widthM") or 1)
        if tid.startswith("move-"):
            note(it, "not drawn", why="moving something that is there is not drawn yet")
            continue
        if s["kind"] == "line":
            line = [p[:2] for p in s["coords"]]
            if not near(line):
                continue
            if tid == "add-tree-lined-street":
                spots = resample(line, TREE_EVERY)
                before = len(objects)
                for k, (x, y) in enumerate(spots):
                    if ground.holds(x, y):
                        objects.append({"id": f"{s['id']}:{k}", "of": s["id"], "model": "city-tree", "x": round(float(x), 3), "y": round(float(y), 3),
                                        "z": round(float(ground.at(x, y)), 3), "rotationDeg": (k * 67) % 360, "widthM": TREE_CROWN})
                note(it, "trees along a line", count=len(objects) - before)
            elif zone(s, strip(line, w, ground), lane_colour(tid, s.get("color"))):
                note(it, "strip")
            continue
        if not near(footprint(s)):
            continue
        if tid == "add-tree":
            x, y = s["coords"][0][:2]
            if ground.holds(x, y):
                objects.append({"id": s["id"] + ":0", "of": s["id"], "model": "city-tree", "x": round(x, 3), "y": round(y, 3),
                                "z": round(float(ground.at(x, y)), 3), "rotationDeg": s.get("rotationDeg") or 0, "widthM": max(1.0, w)})
                note(it, "model", model="city-tree")
        elif tid in SINGLE:
            model, rule = SINGLE[tid]
            scale = w / DEFAULT_WIDTH.get(tid, w) if rule == "grows" else w / rule[1] if isinstance(rule, tuple) else rule
            if stand(s, [(model, 0, 0, 0, scale)]):
                note(it, "model", model=model)
        elif tid in COURTS:
            ratio, colour, net = COURTS[tid]
            cx, cy = s["coords"][0][:2]
            pad = [turned(px, py, s.get("rotationDeg") or 0, cx, cy) for px, py in [(-w / 2, w * ratio / 2), (w / 2, w * ratio / 2), (w / 2, -w * ratio / 2), (-w / 2, -w * ratio / 2)]]
            tris = drape(pad, ground, level=True)
            if zone(s, tris, colour):
                level = max(p[2] for tri in tris for p in tri)
                if net and ground.holds(cx, cy):
                    objects.append({"id": s["id"] + ":0", "of": s["id"], "model": net, "x": round(cx, 3), "y": round(cy, 3), "z": round(float(level), 3),
                                    "rotationDeg": ((s.get("rotationDeg") or 0) + 90) % 360, "scale": 1.0})
                note(it, "court")
        else:
            surface = PAVING[SOFT[tid]] if tid in SOFT else PAVING[PAVED[tid]] if tid in PAVED else PLAIN.get(tid)
            parts = arrangement(tid, w)
            if surface:
                zone(s, drape(footprint(s), ground), surface)
            made = stand(s, parts, lift=LIFT if surface else 0.0) if parts else 0
            if surface or made:
                note(it, "arrangement" if made else "surface", count=made)
            else:
                # No object of its own: a slab three quarters of the drawing across, in the type's colour.
                slab = dict(s, widthM=w * 0.75, lengthM=(s.get("lengthM") or w) * 0.75)
                if zone(s, drape(footprint(slab), ground), s.get("color")):
                    note(it, "simplified" if tid in SIMPLIFIED else "slab")

    if len(objects) > MAX_OBJECTS:
        objects.sort(key=lambda o: math.hypot(o["x"] - eye_xy[0], o["y"] - eye_xy[1]))
        del objects[MAX_OBJECTS:]
    counts_ = {k: len(v) for k, v in t.items()}
    return {"objects": objects, "zones": zones, "report": report, "tally": counts_}


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__.split("\n\n")[1])
    try:
        subs = read_submissions(sys.argv[1])
    except VotesUnavailable as e:
        sys.exit(str(e))
    t = tally(subs)
    print(f"{len(subs)} drawings: " + ", ".join(f"{k.replace('_', ' ')} {len(v)}" for k, v in t.items()))
    if "--summary" in sys.argv:
        for key in ("voted_in", "voted_away"):
            for it in t[key]:
                s = it["main"]
                print(f"  {key.replace('_', ' ')}: {s['typeId']} +{it['up']} -{it['down']} at ({s['coords'][0][0]:.0f}, {s['coords'][0][1]:.0f})")


if __name__ == "__main__":
    main()
