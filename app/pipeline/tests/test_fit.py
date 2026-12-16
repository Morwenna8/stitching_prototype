"""Checks of fit.py on a made-up survey and pictures drawn from it. Run: python3 app/pipeline/tests/test_fit.py

The pictures are the survey's own edges drawn as a known camera sees them, so the right
answer is known. This shows the search finds a known camera and refuses pictures that are
not of the place. It does not show how real photographs behave: trees, cars and shadows
are not in these pictures.
"""
import math
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import fit as F
import surroundings as S

ORIGIN = (40.7, -74.0)
WINDOW = {"haov": 360, "vaov": 60, "voffset": 0}
TRUE = {"x": 3.0, "y": -2.0, "eye": 1.6, "heading": 75.0}


def box(cx, cy, w, d, turn):
    a = math.radians(turn)
    return [[cx + x * math.cos(a) - y * math.sin(a), cy + x * math.sin(a) + y * math.cos(a)] for x, y in [(-w / 2, -d / 2), (w / 2, -d / 2), (w / 2, d / 2), (-w / 2, d / 2)]]


def survey():
    """Flat ground with streets and buildings that do not repeat."""
    n = 121
    surfaces = [{"kind": "roadbed", "rings": [box(0, 6, 140, 9, 4)]}, {"kind": "roadbed", "rings": [box(-22, 0, 8, 130, -7)]},
                {"kind": "sidewalk", "rings": [box(10, 14, 60, 3, 4)]}, {"kind": "sidewalk", "rings": [box(31, -18, 5, 40, 21)]},
                {"kind": "median", "rings": [box(14, -9, 11, 6, 33)]}, {"kind": "median", "rings": [box(-9, 22, 7, 15, -18)]}]
    buildings = [{"ring": box(25, 34, 22, 14, 9), "baseZ": 0, "topZ": 17}, {"ring": box(-44, 28, 16, 20, -12), "baseZ": 0, "topZ": 31},
                 {"ring": box(38, -44, 30, 12, 27), "baseZ": 0, "topZ": 11}, {"ring": box(-30, -40, 14, 14, 40), "baseZ": 0, "topZ": 24}]
    return {"origin": ORIGIN, "radiusM": 120, "surfaces": surfaces, "buildings": buildings,
            "ground": {"x0": -120.0, "y0": -120.0, "step": 2.0, "heights": [[0.0] * n for _ in range(n)]}}


def picture(found, cam, path, width=3600, noise=0):
    """The survey's edges as a camera sees them: light lines on a dark picture."""
    height = round(width * WINDOW["vaov"] / WINDOW["haov"])
    eye = np.array([cam["x"], cam["y"], cam["eye"]])
    points, _ = F.edge_points(found, eye, reach=110, step=0.05)
    u, v, inside = F.project(points, eye, cam["heading"], WINDOW)
    im = np.full((height, width), 40, np.uint8)
    im[(v[inside] * height).astype(int), (u[inside] * width).astype(int)] = 230
    im = cv2.dilate(im, np.ones((2, 2), np.uint8))
    if noise:
        im = np.clip(im + np.random.default_rng(1).normal(0, noise, im.shape), 0, 255).astype(np.uint8)
    cv2.imwrite(str(path), im)
    return path


def rough(dx, dy, dh, error=5):
    lat, lon = S.to_degrees(TRUE["x"] + dx, TRUE["y"] + dy, ORIGIN)
    return {"status": "approximate", "why": "not-fitted", "window": WINDOW, "position": {"lat": float(lat), "lon": float(lon), "from": "gps", "errorM": error},
            "eyeAboveGroundM": 1.5, "headingDeg": TRUE["heading"] + dh, "from": "given", "errorUV": None, "checkedOn": 0, "checks": {}}


def off(pose):
    x, y = (float(v) for v in S.to_local(pose["position"]["lat"], pose["position"]["lon"], ORIGIN))
    return math.hypot(x - TRUE["x"], y - TRUE["y"]), abs((pose["headingDeg"] - TRUE["heading"] + 180) % 360 - 180)


FOUND = survey()
TMP = Path(tempfile.mkdtemp())
RIGHT = picture(FOUND, TRUE, TMP / "right.jpg", noise=12)


def test_a_point_due_north_at_eye_height_is_in_the_middle_when_facing_north():
    u, v, inside = F.project(np.array([[0.0, 50.0, 1.6], [50.0, 0.0, 1.6]]), np.array([0, 0, 1.6]), 0, WINDOW)
    assert abs(u[0] - 0.5) < 1e-9 and abs(v[0] - 0.5) < 1e-9 and inside[0]
    assert abs(u[1] - 0.75) < 1e-9                                       # east is a quarter turn to the right


def test_a_known_camera_is_found_from_a_rough_start():
    for dx, dy, dh in [(2.0, -1.5, 6.0), (-3.0, 2.5, -11.0)]:
        pose = F.fit(RIGHT, rough(dx, dy, dh), FOUND)
        assert pose["status"] == "linked", pose["checks"]["fit"]
        metres, degrees = off(pose)
        assert metres <= 0.4 and degrees <= 0.3, (metres, degrees)
        assert pose["from"] == "fitted" and pose["errorUV"] <= F.MAX_POSE_ERROR_UV and pose["checkedOn"] > 100
        assert pose["checks"]["rough"]["headingDeg"] == TRUE["heading"] + dh      # what the phone said is kept


def test_a_picture_with_nothing_of_the_survey_in_it_is_refused():
    noise = TMP / "noise.jpg"
    cv2.imwrite(str(noise), np.random.default_rng(2).integers(0, 255, (600, 3600), dtype=np.uint8))
    pose = F.fit(noise, rough(1, 1, 3), FOUND)
    assert pose["status"] == "approximate" and pose["why"].startswith("fit-") and pose["errorUV"] is None, pose["checks"]["fit"]
    assert pose["headingDeg"] == TRUE["heading"] + 3                        # left as rough as it was


def test_a_picture_of_another_place_is_refused():
    elsewhere = picture(FOUND, {"x": -48.0, "y": 51.0, "eye": 1.6, "heading": 200.0}, TMP / "elsewhere.jpg", noise=12)
    pose = F.fit(elsewhere, rough(0, 0, 0), FOUND)
    assert pose["status"] == "approximate", pose["checks"]["fit"]


def test_too_little_surveyed_is_refused_without_looking():
    bare = {**FOUND, "surfaces": [], "buildings": []}
    pose = F.fit(RIGHT, rough(0, 0, 0), bare)
    assert pose["status"] == "approximate" and pose["why"] == "fit-too-little-surveyed"


def test_a_pose_that_is_not_rough_is_left_alone():
    unlinked = {"status": "unlinked", "why": "no-heading", "position": None, "headingDeg": None}
    assert F.fit(RIGHT, unlinked, FOUND) == unlinked


def test_edges_behind_a_rise_are_left_out():
    hilly = survey()
    rows = np.zeros((121, 121))
    rows[:, 75:80] = 12.0                                                   # a ridge 30 to 40 m east
    hilly["ground"]["heights"] = rows.tolist()
    eye = np.array([0.0, 0.0, 1.6])
    flat_points, _ = F.edge_points(FOUND, eye)
    points, _ = F.edge_points(hilly, eye)
    beyond = lambda pts: int((pts[:, 0] > 45).sum())
    assert beyond(flat_points) > 20 and beyond(points) == 0


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print("PASS ", name)
        except Exception as e:   # noqa: BLE001
            failed += 1
            print("FAIL ", name, "->", repr(e)[:500])
    print(f"{len(tests) - failed} of {len(tests)} passed")
    sys.exit(1 if failed else 0)
