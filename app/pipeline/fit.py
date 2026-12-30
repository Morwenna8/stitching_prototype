"""Fit a panorama's rough pose to the surveyed streets, and measure how far the fit can
be trusted.

Usage: python3 fit.py <pano.jpg> <pose.json> [--offline]
       rewrites pose.json with the fitted pose, or with the reason it was refused

pose.py gives a rough pose from the phone's readings: within some metres, within some
degrees. This moves the camera about that pose (position, eye height and heading) and
keeps the place where the surveyed edges (the road's, the sidewalk's and the median's
edges on the ground, the buildings' roof lines) fall on the picture's own edges best.

The idea and the scoring are step 65's (`65-render-the-votes/35-check-the-camera.py` in
the exit12n project): project the surveyed edges within 80 m, add up the picture's
gradient under them, nearer edges counting for more. Step 65 trusted the heading and
searched position and eye height for one flat photo; this searches the heading too and
projects into a panorama.

How the fit is measured. Nobody has marked where things really are in the picture, so
the error cannot be measured against the truth. What is measured is whether the survey
agrees with itself: the edges are dealt into two halves, each half is fitted on its own,
and the two answers are compared by how far apart they put the same points in the
picture (as a fraction of the picture, "UV"). A picture whose edges really are the
survey's gives two answers that agree. The fit is accepted when
  * the two halves agree within MAX_POSE_ERROR_UV (0.004, the exit12n photo view's limit),
  * and the best place stands out from the rest of the search (MIN_PEAK).
Otherwise the pose stays as rough as it was, because a wrong pose is worse than none.
This is a weaker promise than marked matches: two halves can agree on the same wrong
answer in a street of repeating edges. The pose says so (`from: "fitted"`,
`checks.fit.measuredBy: "split-halves"`).
"""
import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import surroundings as S

MAX_POSE_ERROR_UV = 0.004     # the exit12n photo view's limit (67-view-a-photo)
MIN_PEAK = 4.0                # the best place's score, in spreads above the search's mean
MIN_POINTS = 200              # fewer surveyed points in view than this is too little to go on
EDGE_REACH = 80.0             # metres: farther edges are too thin in the picture to help
EYE_HEIGHTS = (1.3, 1.6, 1.9)
CANDIDATES = 8                # of the first pass's best places, how many are looked at closely
TURN = 15.0                   # degrees either way the heading is searched: a phone's compass in a street


def edge_points(found, eye, reach=EDGE_REACH, step=1.0):
    """Surveyed edges near the camera as points: (xyz N×3, which edge each belongs to).

    Edges the ground hides from the rough camera position (behind a rise) are left out.
    """
    points, owner, k = [], [], 0

    def along(ring, z=None):
        nonlocal k
        ring = np.asarray(ring, float)[:, :2]
        closed = np.vstack([ring, ring[:1]])
        seg = np.hypot(*np.diff(closed, axis=0).T)
        s = np.r_[0, np.cumsum(seg)]
        if s[-1] < step:
            return
        t = np.arange(0, s[-1], step)
        x, y = np.interp(t, s, closed[:, 0]), np.interp(t, s, closed[:, 1])
        near = np.hypot(x - eye[0], y - eye[1]) <= reach
        # an edge is dealt to a half in runs of 10 m, so both halves reach all round the camera
        for run in np.unique((t // 10).astype(int)[near]):
            pick = near & ((t // 10).astype(int) == run)
            zs = np.full(pick.sum(), z) if z is not None else np.array([S.height_at(found, a, b) for a, b in zip(x[pick], y[pick])])
            points.append(np.column_stack([x[pick], y[pick], zs]))
            owner.append(np.full(pick.sum(), k))
            k += 1

    for surface in found.get("surfaces") or []:
        for ring in surface["rings"]:
            along(ring)
    for b in found.get("buildings") or []:
        if b.get("ring") and b.get("topZ") is not None:
            along(b["ring"], z=b["topZ"])
    if not points:
        return np.zeros((0, 3)), np.zeros(0, int)
    points, owner = np.vstack(points), np.concatenate(owner)
    seen = visible(found, eye, points)
    return points[seen], owner[seen]


def visible(found, eye, points, samples=8, clear=0.5):
    """Which points the ground does not hide from the eye (x, y, z)."""
    g = found["ground"]
    rows = np.asarray(g["heights"], float)
    ok = np.ones(len(points), bool)
    for f in np.linspace(0.15, 0.9, samples):
        p = eye + (points - eye) * f
        c = np.clip(((p[:, 0] - g["x0"]) / g["step"]).round().astype(int), 0, rows.shape[1] - 1)
        r = np.clip(((p[:, 1] - g["y0"]) / g["step"]).round().astype(int), 0, rows.shape[0] - 1)
        ok &= rows[r, c] < p[:, 2] + clear
    return ok


def picture_edges(pano_path, window, width=None):
    """The picture's edges: how fast it changes at each place, smoothed, mean 1."""
    import cv2
    im = cv2.imread(str(pano_path), cv2.IMREAD_GRAYSCALE)
    if im is None:
        raise ValueError(f"The panorama could not be read: {pano_path}")
    width = width or int(min(im.shape[1], max(1200, window["haov"] * 10)))     # about a tenth of a degree a pixel
    im = cv2.resize(im, (width, max(2, round(im.shape[0] * width / im.shape[1]))), interpolation=cv2.INTER_AREA).astype(np.float32)
    im = cv2.GaussianBlur(im, (0, 0), 1.2)
    g = np.hypot(cv2.Sobel(im, cv2.CV_32F, 1, 0), cv2.Sobel(im, cv2.CV_32F, 0, 1))
    sharp = cv2.GaussianBlur(g, (0, 0), 2.5)
    # The first pass steps a metre at a time, which moves a near edge by degrees: it reads a
    # picture blurred that wide, so the right place is not stepped over.
    wide = cv2.GaussianBlur(g, (0, 0), 14)
    return {"sharp": sharp / max(float(sharp.mean()), 1e-9), "wide": wide / max(float(wide.mean()), 1e-9)}


def project(points, eye, heading, window, tilt=None):
    """Surveyed points as places in the picture: (u, v, inside). `tilt` is the picture's
    lean, (pitchDeg, rollDeg), where it is known (tilt.py); level without it."""
    d = points - eye
    if tilt and (tilt[0] or tilt[1]):
        import tilt as leaning
        yaw, pitch = leaning.seen(points, eye, heading, tilt[0], tilt[1])
    else:
        bearing = np.degrees(np.arctan2(d[:, 0], d[:, 1]))
        pitch = np.degrees(np.arctan2(d[:, 2], np.hypot(d[:, 0], d[:, 1])))
        yaw = (bearing - heading + 180) % 360 - 180
    u = yaw / window["haov"] + 0.5
    v = (window["voffset"] + window["vaov"] / 2 - pitch) / window["vaov"]
    return u, v, (u >= 0) & (u < 1) & (v >= 0) & (v < 1)


def scores(grad, points, eye, headings, window):
    """How well the surveyed edges fall on the picture's, for each heading, from one eye."""
    d = points - eye
    dist = np.hypot(d[:, 0], d[:, 1])
    weight = 1 / np.sqrt(np.maximum(dist, 2.0))
    bearing = np.degrees(np.arctan2(d[:, 0], d[:, 1]))
    pitch = np.degrees(np.arctan2(d[:, 2], dist))
    v = (window["voffset"] + window["vaov"] / 2 - pitch) / window["vaov"]
    h, w = grad.shape
    row = np.clip((v * h).astype(int), 0, h - 1)
    yaw = (bearing[None, :] - np.asarray(headings, float)[:, None] + 180) % 360 - 180
    u = yaw / window["haov"] + 0.5
    inside = (u >= 0) & (u < 1) & ((v >= 0) & (v < 1))[None, :]
    col = np.clip((u * w).astype(int), 0, w - 1)
    got = grad[row[None, :], col] * inside * weight[None, :]
    seen = (inside * weight[None, :]).sum(1)
    count = inside.sum(1)
    return np.where(count >= MIN_POINTS / 2, got.sum(1) / np.maximum(seen, 1e-9), 0.0), count


def search(grads, points, found, start, heading, window, reach_m):
    """The best camera for these points: coarse over the whole doubt, then fine about the best.

    Returns {x, y, eye (above ground), heading, score, peak, count} or None with too little in view.
    """
    def sweep(grad, xs, ys, eyes, headings):
        """Every place tried, best first: one entry for each position, at its best eye and heading."""
        places, every = [], []
        for x in xs:
            for y in ys:
                ground, best = S.height_at(found, x, y), None
                for e in eyes:
                    sc, count = scores(grad, points, np.array([x, y, ground + e]), headings, window)
                    every.append(sc)
                    i = int(np.argmax(sc))
                    if best is None or sc[i] > best["score"]:
                        best = {"x": float(x), "y": float(y), "eye": float(e), "heading": float(headings[i]) % 360, "score": float(sc[i]), "count": int(count[i])}
                places.append(best)
        return sorted(places, key=lambda c: -c["score"]), np.concatenate(every)

    step = 1.0 if reach_m <= 6 else 2.0
    offsets = np.arange(-reach_m, reach_m + 1e-6, step)
    coarse, every = sweep(grads["wide"], start[0] + offsets, start[1] + offsets, EYE_HEIGHTS, heading + np.arange(-TURN, TURN + 1e-6, 1.0))
    if not coarse or coarse[0]["count"] < MIN_POINTS / 2 or coarse[0]["score"] <= 0:
        return None
    # The blurred picture's best places are each looked at closely on the sharp one: the
    # right place is among them even when blur makes another look a little better.
    near = np.arange(-step / 2, step / 2 + 1e-6, 0.25)
    fine, sharp = None, []
    for c in coarse[:CANDIDATES]:
        found_here, tried = sweep(grads["sharp"], c["x"] + near, c["y"] + near, c["eye"] + np.array([-0.15, 0, 0.15]), c["heading"] + np.arange(-1.5, 1.5 + 1e-6, 0.1))
        sharp.append(tried)
        if fine is None or found_here[0]["score"] > fine["score"]:
            fine = found_here[0]
    tried = np.concatenate(sharp)
    tried = tried[tried > 0]
    fine["peak"] = round(float((fine["score"] - tried.mean()) / max(float(tried.std()), 1e-9)), 2)
    return fine


def apart(a, b, points, found, window):
    """How far apart two cameras put the same surveyed points in the picture: the mean, in UV."""
    def eye(c):
        return np.array([c["x"], c["y"], S.height_at(found, c["x"], c["y"]) + c["eye"]])
    ua, va, ia = project(points, eye(a), a["heading"], window)
    ub, vb, ib = project(points, eye(b), b["heading"], window)
    both = ia & ib
    if both.sum() < 20:
        return None, 0
    du = np.abs(ua - ub)[both]
    if window["haov"] >= 359.5:
        du = np.minimum(du, 1 - du)          # the picture closes on itself
    return float(np.hypot(du, (va - vb)[both]).mean()), int(both.sum())


def fit(pano_path, pose, found, grad=None):
    """The pose fitted to the survey, or the pose as it was with the reason the fit was refused.

    `found` is surroundings.py's answer about the rough position; its origin is the frame.
    """
    pose = json.loads(json.dumps(pose))
    if pose.get("status") != "approximate" or not pose.get("position") or pose.get("headingDeg") is None:
        return pose
    checks = pose.setdefault("checks", {})

    def refused(why, **more):
        checks["fit"] = {"accepted": False, "why": why, **more}
        if pose.get("status") == "approximate":
            pose["why"] = "fit-" + why
        return pose

    window = pose["window"]
    origin = (found["origin"]["lat"], found["origin"]["lon"]) if isinstance(found["origin"], dict) else tuple(found["origin"])
    x0, y0 = (float(v) for v in S.to_local(pose["position"]["lat"], pose["position"]["lon"], origin))
    rough_eye = np.array([x0, y0, S.height_at(found, x0, y0) + pose.get("eyeAboveGroundM", 1.5)])
    points, owner = edge_points(found, rough_eye)
    if len(points) < MIN_POINTS:
        return refused("too-little-surveyed", points=int(len(points)))
    grad = picture_edges(pano_path, window) if grad is None else grad
    reach = float(min(10.0, max(4.0, pose["position"].get("errorM") or 6.0)))

    whole = search(grad, points, found, (x0, y0), pose["headingDeg"], window, reach)
    if whole is None:
        return refused("too-little-in-view")
    halves = [search(grad, points[owner % 2 == k], found, (x0, y0), pose["headingDeg"], window, reach) for k in (0, 1)]
    if None in halves:
        return refused("too-little-in-view")
    error, checked = apart(halves[0], halves[1], points, found, window)
    for half in halves:                       # and neither half may sit far from the answer given
        e, _ = apart(whole, half, points, found, window)
        error = None if error is None or e is None else max(error, e)
    summary = {"measuredBy": "split-halves", "halvesApartUV": None if error is None else round(error, 5), "peak": whole["peak"],
               "points": int(len(points)), "movedM": round(math.hypot(whole["x"] - x0, whole["y"] - y0), 2),
               "turnedDeg": round((whole["heading"] - pose["headingDeg"] + 180) % 360 - 180, 2), "searchedM": reach, "searchedDeg": TURN}
    if error is None:
        return refused("too-little-in-view", **summary)
    if error > MAX_POSE_ERROR_UV:
        return refused("halves-disagree", **summary)
    if whole["peak"] < MIN_PEAK:
        return refused("nothing-stands-out", **summary)
    at_edge = abs(abs(summary["turnedDeg"]) - TURN) < 0.3 or max(abs(whole["x"] - x0), abs(whole["y"] - y0)) > reach + 0.9
    if at_edge:
        return refused("best-at-the-edge-of-the-search", **summary)

    lat, lon = S.to_degrees(whole["x"], whole["y"], origin)
    checks["fit"] = {"accepted": True, **summary}
    checks["rough"] = {"position": pose["position"], "headingDeg": pose["headingDeg"]}
    pose.update(status="linked", why=None, headingDeg=round(whole["heading"], 2), eyeAboveGroundM=round(whole["eye"], 2),
                errorUV=round(error, 5), checkedOn=checked)
    pose["position"] = {"lat": round(float(lat), 7), "lon": round(float(lon), 7), "from": "fitted", "errorM": None}
    pose["from"] = "fitted"
    return pose


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 2:
        sys.exit(__doc__.split("\n\n")[1])
    pose = json.loads(Path(args[1]).read_text())
    if pose.get("status") == "approximate":
        try:
            found = S.surroundings(pose["position"]["lat"], pose["position"]["lon"], offline="--offline" in sys.argv, survey=False)
            pose = fit(args[0], pose, found)
        except S.Outside:
            pose["why"] = "fit-no-survey-here"
            pose.setdefault("checks", {})["fit"] = {"accepted": False, "why": "no-survey-here"}
    Path(args[1]).write_text(json.dumps(pose, indent=1))
    print("pose", pose["status"], pose.get("why") or "", json.dumps(pose.get("checks", {}).get("fit")))


if __name__ == "__main__":
    main()
