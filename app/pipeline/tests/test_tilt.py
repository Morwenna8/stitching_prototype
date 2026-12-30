"""Check the lean of a panorama: that tilt.py recovers a known lean from landmarks, that
it refuses what it should, and that Blender's camera leans the same way as the arithmetic.

Run: python3 app/pipeline/tests/test_tilt.py
The Blender part needs Blender (BLENDER, or the copy in /Applications); without it that
part says so and is skipped.
"""
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

PIPELINE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PIPELINE))
import fit
import surroundings as S
import tilt

BLENDER = os.environ.get("BLENDER", "/Applications/Blender.app/Contents/MacOS/Blender")
ORIGIN = (40.7128, -74.0060)
FOUND = {"ground": {"x0": -100.0, "y0": -100.0, "step": 1.0, "heights": [[0.02 * i for i in range(201)] for _ in range(201)]}}   # rises to the east
HEADING = 70.0


def pose_with(landmarks, pitch, roll, noise=0.0):
    """A level pose whose landmarks were marked in a picture leaning by (pitch, roll)."""
    lat, lon = S.to_degrees(3.0, -4.0, ORIGIN)
    eye = np.array([3.0, -4.0, S.height_at(FOUND, 3.0, -4.0) + 1.5])
    rng = np.random.default_rng(1)
    marks = []
    for bearing, dist in landmarks:
        x, y = 3.0 + dist * math.sin(math.radians(bearing)), -4.0 + dist * math.cos(math.radians(bearing))
        yaw, up = tilt.seen(np.array([[x, y, S.height_at(FOUND, x, y)]]), eye, HEADING, pitch, roll)
        la, lo = S.to_degrees(x, y, ORIGIN)
        marks.append({"yawDeg": float(yaw[0]), "pitchDeg": float(up[0] + rng.normal(0, noise)), "lat": float(la), "lon": float(lo)})
    return {"position": {"lat": float(lat), "lon": float(lon)}, "eyeAboveGroundM": 1.5, "headingDeg": HEADING, "pitchDeg": 0.0, "rollDeg": 0.0,
            "checks": {"tap": {"landmarks": marks}}}


def check(name, ok, said=""):
    print(("ok   " if ok else "FAIL ") + name + (f"  ({said})" if said else ""))
    return ok


def arithmetic():
    good = True
    p = tilt.solve(pose_with([(20, 22), (95, 30), (200, 18), (290, 25)], 1.4, -2.2), FOUND, ORIGIN)
    t = p["checks"]["tilt"]
    good &= check("a known lean is recovered from four landmarks", t["accepted"] and abs(p["pitchDeg"] - 1.4) < 0.05 and abs(p["rollDeg"] + 2.2) < 0.05, json.dumps(t))
    p = tilt.solve(pose_with([(20, 22), (95, 30), (200, 18), (290, 25)], 1.4, -2.2, noise=0.3), FOUND, ORIGIN)
    good &= check("and within half a degree when the marks are 0.3 degrees rough", p["checks"]["tilt"]["accepted"] and abs(p["pitchDeg"] - 1.4) < 0.5 and abs(p["rollDeg"] + 2.2) < 0.5,
                  f"{p['pitchDeg']}, {p['rollDeg']}")
    p = tilt.solve(pose_with([(20, 22), (95, 30), (200, 18)], 0, 0), FOUND, ORIGIN)
    good &= check("a level picture is left level", p["checks"]["tilt"]["accepted"] and abs(p["pitchDeg"]) < 0.02 and abs(p["rollDeg"]) < 0.02)
    p = tilt.solve(pose_with([(20, 22), (95, 30)], 1, 1), FOUND, ORIGIN)
    good &= check("two landmarks are too few", not p["checks"]["tilt"]["accepted"] and p["checks"]["tilt"]["why"] == "too-few-landmarks" and p["pitchDeg"] == 0)
    p = tilt.solve(pose_with([(20, 22), (40, 30), (55, 18)], 1, 1), FOUND, ORIGIN)
    good &= check("landmarks close together are refused", p["checks"]["tilt"]["why"] == "landmarks-too-close")
    p = tilt.solve(pose_with([(20, 22), (95, 30), (200, 18), (290, 25)], 6, 7), FOUND, ORIGIN)
    good &= check("a lean too large to be a lean is refused", p["checks"]["tilt"]["why"] == "tilt-too-large" and p["rollDeg"] == 0)
    q = pose_with([(20, 22), (95, 30), (200, 18), (290, 25)], 1, 1)
    q["checks"]["tap"]["landmarks"][1]["pitchDeg"] += 6          # one marked well off the ground
    p = tilt.solve(q, FOUND, ORIGIN)
    good &= check("landmarks that disagree are refused", p["checks"]["tilt"]["why"] == "landmarks-disagree")
    q = pose_with([(20, 22), (95, 30), (200, 18)], 1, 1)
    for l in q["checks"]["tap"]["landmarks"]:
        l["pitchDeg"] = 0                                         # links made before the height of a click was kept
    good &= check("landmarks with no height marked are too few", tilt.solve(q, FOUND, ORIGIN)["checks"]["tilt"]["why"] == "too-few-landmarks")
    q = {"position": q["position"], "eyeAboveGroundM": 1.5, "headingDeg": 1, "pitchDeg": 2.0, "rollDeg": 1.0, "checks": {"tilt": {"accepted": True}}}
    p = tilt.solve(q, FOUND, ORIGIN)
    good &= check("a lean whose landmarks are gone is dropped", p["pitchDeg"] == 0 and "tilt" not in p["checks"])
    pts = np.array([[10.0, 5.0, 3.0], [-7.0, 2.0, 0.5]])
    u0, v0, _ = fit.project(pts, np.zeros(3), 30.0, {"haov": 360, "vaov": 100, "voffset": 2})
    u1, v1, _ = fit.project(pts, np.zeros(3), 30.0, {"haov": 360, "vaov": 100, "voffset": 2}, tilt=(0.0, 0.0))
    good &= check("no lean projects as before", np.allclose(u0, u1) and np.allclose(v0, v1))
    return good


def blender():
    """Four small panels round a leaning camera must show where the arithmetic puts them."""
    if not Path(BLENDER).exists():
        print("skip the Blender check: Blender is not installed")
        return True
    eye, heading, lean, window, size = [0.0, 0.0, 1.5], 40.0, (2.5, -3.5), {"haov": 360, "vaov": 100, "voffset": 3}, (2000, 556)
    centres = [(12, 3, 2.5), (-9, 8, 1.0), (-6, -11, 3.5), (8, -9, 0.6)]
    zones = []
    for i, (x, y, z) in enumerate(centres):       # a small flat panel facing up and a twin facing down, so it shows from either side
        s = 0.25
        zones.append({"id": f"p{i}", "colour": [1, 0, 0], "vertices": [[x - s, y - s, z], [x + s, y - s, z], [x + s, y + s, z], [x - s, y + s, z], [x, y, z + 0.5], [x, y, z - 0.5]],
                      "faces": [[0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4], [1, 0, 5], [2, 1, 5], [3, 2, 5], [0, 3, 5]]})
    scene = {"size": list(size), "window": window, "camera": {"eye": eye, "headingDeg": heading, "pitchDeg": lean[0], "rollDeg": lean[1]},
             "light": {"sky": [0.55, 0.7, 1.0]}, "ground": {"x0": -40, "y0": -40, "step": 1, "heights": [[-3.0] * 81 for _ in range(81)]},
             "buildings": [], "objects": [], "zones": zones, "samples": 4}
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / "scene.json").write_text(json.dumps(scene))
        done = subprocess.run([BLENDER, "-b", "--factory-startup", "--python", str(PIPELINE / "render_scene.py"), "--",
                               str(Path(tmp) / "scene.json"), str(PIPELINE.parent / "models/furniture"), "layer", str(Path(tmp) / "layer.png")], capture_output=True, text=True, timeout=600)
        if done.returncode != 0 or not (Path(tmp) / "layer.png").exists():
            return check("Blender drew the leaning scene", False, (done.stdout + done.stderr).strip()[-300:])
        alpha = np.asarray(Image.open(Path(tmp) / "layer.png").getchannel("A"), float) / 255
    good = True
    u, v, _ = fit.project(np.array(centres, float), np.array(eye), heading, window, tilt=lean)
    ul, vl, _ = fit.project(np.array(centres, float), np.array(eye), heading, window)
    for i in range(len(centres)):
        px, py = u[i] * size[0], v[i] * size[1]
        ys, xs = np.nonzero(alpha[max(0, int(py) - 40):int(py) + 40, max(0, int(px) - 40):int(px) + 40] > 0.5)
        if not len(xs):
            good &= check(f"panel {i} shows where the leaning arithmetic puts it", False, "nothing drawn there")
            continue
        cx, cy = xs.mean() + max(0, int(px) - 40), ys.mean() + max(0, int(py) - 40)
        level_off = math.hypot(ul[i] * size[0] - cx, vl[i] * size[1] - cy)
        good &= check(f"panel {i} shows where the leaning arithmetic puts it", math.hypot(cx - px, cy - py) < 3.0,
                      f"{math.hypot(cx - px, cy - py):.1f} px off; a level camera would be {level_off:.0f} px off")
    return good


if __name__ == "__main__":
    ok = arithmetic()
    ok &= blender()
    print("all passed" if ok else "FAILED")
    sys.exit(0 if ok else 1)
