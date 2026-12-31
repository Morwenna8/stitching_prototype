"""The voted proposals as plain shapes in a panorama's own frame.

The viewer draws the objects people place in a panorama as coloured boxes laid over
the photo (public/planner.js). Here the proposals that proposals.py builds for the
renderer are turned into the same kind of thing: each model becomes a box of the
model's size, and each surface (a lane, a court, a patch voted away) the outline of
its area lying on the ground. Positions are metres from the camera in the panorama's
frame, as the viewer uses them: x to the right of the picture's middle, y up, z ahead.
They say where things are from the camera, not where the camera is on the map.
"""
import json
import math
import struct
from pathlib import Path

import numpy as np

import tilt

# The viewer's colours for what people place, by kind of thing (planner.js, CATEGORIES).
SEATING, GREENERY, RECREATION, GETTING_AROUND, STREET = (201, 120, 40), (46, 140, 70), (150, 80, 190), (30, 120, 210), (95, 105, 120)
COLOURS = {
    **dict.fromkeys(["bench", "picnic-table", "seating-set", "chess-table", "parasol"], SEATING),
    **dict.fromkeys(["city-tree", "planter", "raised-bed"], GREENERY),
    **dict.fromkeys(["playground", "swings", "ring-trek", "fitness-rig", "boulder", "ping-pong", "quarter-pipe", "skate-ledge", "skate-rail",
                     "pickleball-net", "volleyball-net", "performance-stage", "grill"], RECREATION),
    **dict.fromkeys(["bike-rack", "bike-dock", "bus-shelter", "repair-stand", "traffic-light", "wayfinding-sign", "cone", "barrier", "bollard"], GETTING_AROUND),
}
MAX_RING = 400     # corners kept in one outline; longer ones are thinned


def model_box(path):
    """A model's size in metres: (across, front to back, tall), from the file's own record of its extent."""
    data = Path(path).read_bytes()
    doc = json.loads(data[20:20 + struct.unpack("<I", data[12:16])[0]])
    lo, hi = [math.inf] * 3, [-math.inf] * 3
    for m in doc["meshes"]:
        for p in m["primitives"]:
            a = doc["accessors"][p["attributes"]["POSITION"]]
            lo, hi = [min(*v) for v in zip(lo, a["min"])], [max(*v) for v in zip(hi, a["max"])]
    return hi[0] - lo[0], hi[2] - lo[2], hi[1]


def outlines(vertices, faces):
    """The edges of a surface, as closed rings of its corners: the sides no two triangles share."""
    count = {}
    for f in faces:
        for a, b in ((f[0], f[1]), (f[1], f[2]), (f[2], f[0])):
            count[(min(a, b), max(a, b))] = count.get((min(a, b), max(a, b)), 0) + 1
    after = {}
    for f in faces:
        for a, b in ((f[0], f[1]), (f[1], f[2]), (f[2], f[0])):
            if count[(min(a, b), max(a, b))] == 1:
                after.setdefault(a, []).append(b)
    rings = []
    while after:
        start = next(iter(after))
        ring, at = [start], start
        while True:
            nxt = after[at].pop()
            if not after[at]:
                del after[at]
            if nxt == start or nxt not in after:
                break
            ring.append(nxt)
            at = nxt
        if len(ring) >= 3:
            step = max(1, math.ceil(len(ring) / MAX_RING))
            rings.append([vertices[i] for i in ring[::step]])
    return rings


SIGHT_STEP = 1.5   # metres between the places a line of sight is checked against the ground
SIGHT_FROM = 4.0   # metres from the camera where checking starts: the ground at its feet hides nothing
SIGHT_SHORT = 3.0  # metres before the thing looked at where checking stops: it lies on the ground itself
SIGHT_OVER = 0.5   # metres the ground must stand above the line to hide what is beyond,
SIGHT_GROWS = 0.01 # and more with distance, since the surveyed ground is not exact


def crossed(origins, steps, corner, side1, side2, start, stop):
    """Whether each line (from origins[i], along steps[i]) passes through any triangle
    between the shares `start` and `stop` of its length (one each, or one for all)."""
    hit = np.zeros(len(origins), bool)
    start, stop = np.broadcast_to(start, len(origins)), np.broadcast_to(stop, len(origins))
    for i in range(0, len(origins), 256):                    # in pieces, to keep the arithmetic small
        o, d = origins[i:i + 256, None, :], steps[i:i + 256, None, :]
        h = np.cross(d, side2[None])
        det = (side1[None] * h).sum(-1)
        ok = np.abs(det) > 1e-9
        inv = 1.0 / np.where(ok, det, 1.0)
        s = o - corner[None]
        u = (s * h).sum(-1) * inv
        q = np.cross(s, side1[None])
        v = (d * q).sum(-1) * inv
        t = (side2[None] * q).sum(-1) * inv
        hit[i:i + 256] = (ok & (u >= 0) & (v >= 0) & (u + v <= 1) & (t > start[i:i + 256, None]) & (t < stop[i:i + 256, None])).any(axis=1)
    return hit


def sight(found, eye):
    """A test of which points the camera can see past the ground: f(points) -> one True or False each.

    The line from the camera to each point is walked, and a point is hidden when the
    surveyed ground stands clearly above that line somewhere along it: a hill, a bank,
    the edge of a terrace seen from below. It is hidden too when the line passes through
    a surveyed building. Trees hide nothing here.
    """
    g = found["ground"]
    rows = np.asarray(g["heights"], float)
    x0, y0, step = g["x0"], g["y0"], g["step"]
    eye = np.asarray(eye, float)

    def ground_at(x, y):
        c = np.clip((x - x0) / step, 0, rows.shape[1] - 1.001)
        r = np.clip((y - y0) / step, 0, rows.shape[0] - 1.001)
        c0, r0 = c.astype(int), r.astype(int)
        fc, fr = c - c0, r - r0
        return rows[r0, c0] * (1 - fr) * (1 - fc) + rows[r0, c0 + 1] * (1 - fr) * fc + rows[r0 + 1, c0] * fr * (1 - fc) + rows[r0 + 1, c0 + 1] * fr * fc

    # The buildings' walls and roofs as triangles: a corner and two sides each.
    corner, side1, side2 = (np.zeros((0, 3)),) * 3
    walls = []
    for b in found.get("buildings") or []:
        v, faces = np.asarray(b.get("vertices") or [], float).reshape(-1, 3), np.asarray(b.get("faces") or [], int).reshape(-1, 3)
        if not len(faces):
            continue
        a, e1, e2 = v[faces[:, 0]], v[faces[:, 1]] - v[faces[:, 0]], v[faces[:, 2]] - v[faces[:, 0]]
        # A building the camera stands in or under (its pin a little out, or a canopy overhead)
        # would hide everything, so it hides nothing: found by looking straight up.
        if crossed(eye[None, :], np.array([[0.0, 0.0, 1000.0]]), a, e1, e2, 0.0, np.ones(1)).any():
            continue
        walls.append((a, e1, e2))
    if walls:
        corner, side1, side2 = (np.concatenate([w[k] for w in walls]) for k in range(3))

    def visible(points):
        p = np.asarray(points, float).reshape(-1, 3)
        d = p - eye
        far = np.hypot(d[:, 0], d[:, 1])
        seen = np.ones(len(p), bool)
        if len(corner):
            length = np.maximum(np.linalg.norm(d, axis=1), 1e-9)
            seen &= ~crossed(np.broadcast_to(eye, p.shape), d, corner, side1, side2, 0.5 / length, 1 - SIGHT_SHORT / length)
        for along in np.arange(SIGHT_FROM, float(far.max(initial=0)) - SIGHT_SHORT, SIGHT_STEP):
            on = far - SIGHT_SHORT > along                    # the lines that reach this far
            if not on.any():
                break
            t = along / far[on]
            line = eye[2] + d[on, 2] * t
            over = ground_at(eye[0] + d[on, 0] * t, eye[1] + d[on, 1] * t) - line
            seen[np.nonzero(on)[0][over > SIGHT_OVER + SIGHT_GROWS * along]] = False
        return seen

    return visible


def build(drawn, pose, eye, models, found=None):
    """{objects, zones} for the viewer, from proposals.build's answer and the fitted pose.

    eye is the camera in the survey's metres (east, north, up). With found
    (surroundings.py's answer) what the ground hides from the camera is left out:
    an object when neither its foot nor its top can be seen, and of a surface the
    parts that cannot.
    """
    visible = sight(found, eye) if found else None
    heading = math.radians(pose["headingDeg"])
    lean = tilt.matrix(pose.get("pitchDeg") or 0, pose.get("rollDeg") or 0)
    names = {r["id"]: r.get("label") or r["typeId"].replace("-", " ").capitalize() for r in drawn["report"]}
    # The type of each proposal and the model of each piece: the viewer draws them in the
    # shapes and colours of what people place there (public/proposal-style.js).
    kinds = {r["id"]: r["typeId"] for r in drawn["report"]}
    # When each was proposed (milliseconds), for lists that put the newest first.
    when = {r["id"]: r["createdAt"] for r in drawn["report"] if isinstance(r.get("createdAt"), (int, float))}

    def seen(points):
        d = np.asarray(points, float).reshape(-1, 3) - np.asarray(eye, float)
        level = np.column_stack([d[:, 0] * math.cos(heading) - d[:, 1] * math.sin(heading),
                                 d[:, 0] * math.sin(heading) + d[:, 1] * math.cos(heading), d[:, 2]])
        c = level @ lean                              # right, ahead, up in the picture
        return np.column_stack([c[:, 0], c[:, 2], c[:, 1]]).round(2)

    boxes = {}
    objects = []
    for o in drawn["objects"]:
        model = o["model"]
        if model not in boxes:
            boxes[model] = model_box(Path(models) / f"{model}.glb")
        w, d, h = boxes[model]
        if model == "city-tree":
            # A trunk and a crown, as the viewer draws a tree someone places.
            crown = o.get("widthM") or 6.0
            tall = crown * 1.05
            parts = [{"w": 0.4, "d": 0.4, "h": round(tall * 0.4, 2)}, {"w": round(crown, 2), "d": round(crown, 2), "h": round(tall * 0.6, 2), "y": round(tall * 0.4, 2)}]
        else:
            k = o.get("scale", 1.0) * (o["widthM"] / max(w, d, 1e-6) if o.get("widthM") else 1.0)
            parts = [{"w": round(w * k, 2), "d": round(d * k, 2), "h": round(h * k, 2)}]
        if visible is not None and not visible([[o["x"], o["y"], o["z"] + 0.3], [o["x"], o["y"], o["z"] + sum(p["h"] for p in parts[-1:]) + parts[-1].get("y", 0)]]).any():
            continue                                  # behind a hill
        x, y, z = seen([o["x"], o["y"], o["z"]])[0].tolist()
        objects.append({"id": o["id"], "of": o["of"], "name": names.get(o["of"], model.replace("-", " ").capitalize()),
                        "model": model, **({"type": kinds[o["of"]]} if o["of"] in kinds else {}),
                        "colour": list(COLOURS.get(model, STREET)), "x": x, "y": y, "z": z,
                        "rot": round((o.get("rotationDeg", 0) - pose["headingDeg"]) % 360, 1), "parts": parts,
                        **({"at": when[o["of"]]} if o["of"] in when else {})})
    zones = []
    for zn in drawn["zones"]:
        faces = zn["faces"]
        if visible is not None and len(faces):
            # A triangle is kept when the camera can see its middle.
            v = np.asarray(zn["vertices"], float)
            faces = [f for f, ok in zip(faces, visible(v[np.asarray(faces)].mean(axis=1))) if ok]
        cut = len(faces) < len(zn["faces"])
        # Of a surface partly hidden, scraps of a triangle or two are not worth an outline.
        rings = [seen(r).tolist() for r in outlines(zn["vertices"], faces) if not (cut and len(r) < 5)]
        if rings:
            of = next((k for k in names if zn["id"].startswith(k)), zn["id"])   # a proposal drawn as several areas
            zones.append({"id": zn["id"], "of": of, "name": names.get(of, "Proposal"),
                          "colour": [round(255 * c) for c in zn["colour"][:3]], "away": bool(zn.get("hatch")), "rings": rings,
                          **({"type": kinds[of]} if of in kinds else {}),
                          **({"at": when[of]} if of in when else {})})
    return {"objects": objects, "zones": zones}
