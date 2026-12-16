"""Find which way a panorama faces from its skyline, when the photos do not say.

Usage: python3 skyline.py <pano.jpg> <pose.json> <depth_model.onnx> [--offline]
       rewrites pose.json with the heading found, or with the reason none was

The survey knows the ground and every building's outline and roof height. From where
the panorama stands, that gives the height of the skyline (the top of whatever stands
against the sky) in every compass direction. The picture has a skyline of its own. One
is turned against the other through the whole circle, and the camera is also moved a
few metres about, to find the heading at which they match best.

The picture's sky is found with the depth model the app already uses (Depth Anything
V2): sky is what reads as endlessly far. Thin things against the sky, such as bare
branches and wires, are looked past.

The match forgives things the survey does not hold: a tree, a billboard or a bridge
in the picture where the survey has open sky costs little, because such things are
everywhere. Open sky in the picture where the survey has a building costs more.

A heading is given only when it stands out: the best heading must match clearly better
than every heading more than CLEAR_OF degrees away from it (MIN_LEAD), and the survey's
skyline must have enough shape to match at all (MIN_RELIEF). Otherwise the pose is left
as it was. A heading from here is rough (a few degrees) and is recorded as such
(`headingFrom: "skyline"`); fit.py then checks it against the streets.

When the photos did give a compass heading, the skyline is used only as a second
opinion: `checks.skyline.agreesWithCompass` says whether the two are within 15 degrees.
"""
import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import surroundings as S

REACH = 500.0          # metres of survey read about the camera: far towers make skylines
BIN = 1.0              # degrees of compass to one reading of the skyline
THIN = 1.5             # degrees: anything thinner than this against the sky is looked past
MOVES = (-12, -6, 0, 6, 12)   # metres the camera is tried east and north of where it is said to be
EXTRA_COST, EXTRA_CAP = 0.3, 6.0     # the picture has something the survey has not (a tree): cheap
MISSING_COST, MISSING_CAP = 1.0, 12.0  # the survey has a building where the picture has sky: dear
CLEAR_OF = 20.0        # degrees from the best heading beyond which another heading is a rival
MIN_LEAD = 0.25        # the best heading's cost must be this share lower than its best rival's
MIN_RELIEF = 3.0       # degrees: how much the surveyed skyline must rise and fall to be matched
EYE = 1.6


def sky_mask(pano_bgr, session):
    """Where the picture shows sky (True), at about a quarter of a degree a pixel across."""
    import cv2
    from depth import infer
    h0, w0 = pano_bgr.shape[:2]
    w = min(w0, 1440)
    h = max(28, round(h0 * w / w0))
    small = cv2.resize(pano_bgr, (w, h), interpolation=cv2.INTER_AREA)
    piece = min(w, max(h, 200))                 # square pieces, half overlapping, wrapping round
    total, count = np.zeros((h, w)), np.zeros((h, w))
    for x0 in range(0, w, max(1, piece // 2)):
        cols = np.arange(x0, x0 + piece) % w
        d = infer(session, cv2.resize(small[:, cols], (518, 518)))
        d = cv2.resize(d, (piece, h))
        total[:, cols] += d / max(float(np.percentile(d, 90)), 1e-9)
        count[:, cols] += 1
    return (total / np.maximum(count, 1)) < 0.03


def picture_skyline(sky, window, bin_deg=BIN):
    """The picture's skyline: for each direction across it, how high (degrees above level)
    the top of the solid things stands. NaN where the picture's edge cuts them off above.

    Returns (yaw of each reading from the picture's middle, height of each).
    """
    h, w = sky.shape
    thin = max(1, round(THIN / window["vaov"] * h))
    solid = ~sky
    # a solid run from the top down counts once it is thicker than THIN
    run = np.zeros(w, int)
    first = np.full(w, h)                       # the row where the first thick solid run starts
    for r in range(h):
        run = np.where(solid[r], run + 1, 0)
        hit = (run == thin) & (first == h)
        first[hit] = r - thin + 1
    top = window["voffset"] + window["vaov"] / 2
    height = top - first / h * window["vaov"]
    height[first == 0] = np.nan                  # solid at the very top: cut off, real height unknown
    height[first == h] = top - window["vaov"]    # sky all the way down
    yaw = (np.arange(w) + 0.5) / w * window["haov"] - window["haov"] / 2
    edges = np.arange(-window["haov"] / 2, window["haov"] / 2 + 1e-9, bin_deg)
    which = np.clip(np.digitize(yaw, edges) - 1, 0, len(edges) - 2)
    out = np.full(len(edges) - 1, np.nan)
    for k in range(len(out)):
        got = height[which == k]
        if len(got) and np.isfinite(got).mean() > 0.5:
            out[k] = np.nanmedian(got)
    return (edges[:-1] + edges[1:]) / 2, out


def survey_points(found):
    """Everything in the survey that can stand against the sky, as points (x, y, z)."""
    g = found["ground"]
    rows = np.asarray(g["heights"], float)
    skip = max(1, round(4 / g["step"]))
    ys, xs = np.mgrid[0:rows.shape[0]:skip, 0:rows.shape[1]:skip]
    parts = [np.column_stack([g["x0"] + xs.ravel() * g["step"], g["y0"] + ys.ravel() * g["step"], rows[ys.ravel(), xs.ravel()]])]
    for b in found.get("buildings") or []:
        if b.get("ring") and b.get("topZ") is not None:
            ring = np.asarray(b["ring"], float)[:, :2]
            closed = np.vstack([ring, ring[:1]])
            seg = np.hypot(*np.diff(closed, axis=0).T)
            s = np.r_[0, np.cumsum(seg)]
            t = np.arange(0, s[-1], 0.5)
            parts.append(np.column_stack([np.interp(t, s, closed[:, 0]), np.interp(t, s, closed[:, 1]), np.full(len(t), b["topZ"])]))
        else:                                    # a surveyed shape with no outline: its corners and the middles of its edges
            v = np.asarray(b["vertices"], float)
            parts.append(v)
            for f in b["faces"]:
                f = list(f)
                parts.append((v[f] + v[f[1:] + f[:1]]) / 2)
    return np.vstack(parts)


def survey_skyline(points, eye, bin_deg=BIN):
    """The surveyed skyline from an eye (x, y, z): height in degrees for each compass direction."""
    d = points - eye
    dist = np.hypot(d[:, 0], d[:, 1])
    keep = dist > 3.0
    bearing = np.degrees(np.arctan2(d[keep, 0], d[keep, 1])) % 360
    height = np.degrees(np.arctan2(d[keep, 2], dist[keep]))
    n = round(360 / bin_deg)
    out = np.full(n, -90.0)
    np.maximum.at(out, (bearing / bin_deg).astype(int) % n, height)
    # a near wall is wider than the gaps between its points: fill single empty directions from their neighbours
    empty = out < -80
    out[empty] = np.maximum(np.roll(out, 1), np.roll(out, -1))[empty]
    out[out < -80] = 0.0
    return out


def costs(seen, seen_yaw, surveyed, window, bin_deg=BIN):
    """How badly the picture's skyline fits the survey's at each whole heading of the circle."""
    top = window["voffset"] + window["vaov"] / 2
    bottom = top - window["vaov"]
    ok = np.isfinite(seen)
    n = len(surveyed)
    out = np.empty(n)
    for k in range(n):                           # heading of the picture's middle = k * bin
        at = np.round((k * bin_deg + seen_yaw) / bin_deg).astype(int) % n
        want = np.clip(surveyed[at], bottom, top)
        # where the survey's skyline leaves the picture above, the picture should be cut off too
        cut = (surveyed[at] >= top)
        gap = np.where(ok, seen - want, np.where(cut, 0.0, EXTRA_CAP))
        cost = np.where(gap >= 0, np.minimum(gap, EXTRA_CAP) * EXTRA_COST, np.minimum(-gap, MISSING_CAP) * MISSING_COST)
        out[k] = cost.mean()
    return out


def find_heading(seen_yaw, seen, found, start_xy, window, moves=MOVES):
    """The heading of the picture's middle at which the skylines match best.

    Returns {accepted, headingDeg, lead, relief, movedM, ...}; accepted False with `why`.
    """
    if np.isfinite(seen).mean() < 0.5:
        return {"accepted": False, "why": "skyline-cut-off"}
    points = survey_points(found)
    best = None
    for dx in moves:
        for dy in moves:
            x, y = start_xy[0] + dx, start_xy[1] + dy
            surveyed = survey_skyline(points, np.array([x, y, S.height_at(found, x, y) + EYE]))
            c = costs(seen, seen_yaw, surveyed, window)
            k = int(np.argmin(c))
            if best is None or c[k] < best["cost"]:
                best = {"cost": float(c[k]), "k": k, "all": c, "moved": math.hypot(dx, dy), "surveyed": surveyed}
    c, k, n = best["all"], best["k"], len(best["all"])
    away = np.abs((np.arange(n) - k + n / 2) % n - n / 2) * BIN
    rival = float(c[away > CLEAR_OF].min())
    lead = (rival - best["cost"]) / max(rival, 1e-9)
    relief = float(np.percentile(best["surveyed"], 90) - np.percentile(best["surveyed"], 10))
    seen_relief = float(np.nanpercentile(seen, 90) - np.nanpercentile(seen, 10))
    out = {"headingDeg": round(k * BIN % 360, 1), "lead": round(lead, 3), "reliefDeg": round(relief, 1), "seenReliefDeg": round(seen_relief, 1),
           "costDeg": round(best["cost"], 2), "movedM": round(best["moved"], 1)}
    if relief < MIN_RELIEF:
        return {"accepted": False, "why": "skyline-too-flat", **out}
    if lead < MIN_LEAD:
        return {"accepted": False, "why": "skyline-not-clear", **out}
    return {"accepted": True, **out}


def solve(pano_path, pose, session, found=None, offline=False):
    """The pose with a heading from the skyline, or as it was with the reason in checks.skyline."""
    import cv2
    pose = json.loads(json.dumps(pose))
    place = pose.get("position")
    if not place:
        return pose
    checks = pose.setdefault("checks", {})
    try:
        found = found or S.surroundings(place["lat"], place["lon"], radius=REACH, offline=offline, survey=False)
    except S.Outside:
        checks["skyline"] = {"accepted": False, "why": "no-survey-here"}
        return pose
    origin = (found["origin"]["lat"], found["origin"]["lon"]) if isinstance(found["origin"], dict) else tuple(found["origin"])
    x, y = (float(v) for v in S.to_local(place["lat"], place["lon"], origin))
    im = cv2.imread(str(pano_path))
    if im is None:
        raise ValueError(f"The panorama could not be read: {pano_path}")
    yaw, seen = picture_skyline(sky_mask(im, session), pose["window"])
    result = find_heading(yaw, seen, found, (x, y), pose["window"])
    checks["skyline"] = result
    if pose.get("headingDeg") is not None and pose.get("headingFrom", "compass") == "compass":
        if result.get("accepted"):
            result["agreesWithCompass"] = bool(abs((result["headingDeg"] - pose["headingDeg"] + 180) % 360 - 180) <= 15)
        if pose.get("status") != "unlinked":
            return pose                          # a compass heading that holds is kept; the skyline only comments
    if result.get("accepted") and pose.get("status") == "unlinked" and pose.get("why") in ("no-heading", "headings-disagree"):
        result["whyBefore"] = pose.get("why")   # so the question can be asked again if the pin is moved
        pose.update(status="approximate", why="not-fitted", headingDeg=result["headingDeg"], headingFrom="skyline")
    return pose


def main():
    import onnxruntime as ort
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 3:
        sys.exit(__doc__.split("\n\n")[1])
    pose = json.loads(Path(args[1]).read_text())
    session = ort.InferenceSession(args[2], providers=["CPUExecutionProvider"])
    pose = solve(args[0], pose, session, offline="--offline" in sys.argv)
    Path(args[1]).write_text(json.dumps(pose, indent=1))
    print("pose", pose["status"], pose.get("why") or "", json.dumps(pose.get("checks", {}).get("skyline")))


if __name__ == "__main__":
    main()
