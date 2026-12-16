"""Checks of skyline.py on a made-up survey. Run: python3 app/pipeline/tests/test_skyline.py

The picture's skyline is made from the survey's own, turned by a known heading, with
"trees" added that the survey does not hold. This shows the search finds a known heading
and refuses when the skyline cannot say. The sky is not found by the depth model here,
and no real photograph is used.
"""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import skyline as K
from test_fit import box

WINDOW = {"haov": 360, "vaov": 100, "voffset": 5}
YAW = np.arange(-179.5, 180, 1.0)


def survey(buildings=True):
    n = 201
    b = [{"ring": box(40, 60, 30, 20, 9), "baseZ": 0, "topZ": 45}, {"ring": box(-90, 20, 25, 40, -12), "baseZ": 0, "topZ": 70},
         {"ring": box(70, -80, 50, 18, 27), "baseZ": 0, "topZ": 22}, {"ring": box(-30, -120, 20, 20, 40), "baseZ": 0, "topZ": 95},
         {"ring": box(150, 30, 30, 60, 3), "baseZ": 0, "topZ": 60}] if buildings else []
    return {"origin": (40.7, -74.0), "radiusM": 400, "buildings": b,
            "ground": {"x0": -400.0, "y0": -400.0, "step": 4.0, "heights": [[0.0] * n for _ in range(n)]}}


def seen_from(found, x, y, heading, trees=0.35, seed=3):
    rng = np.random.default_rng(seed)
    surveyed = K.survey_skyline(K.survey_points(found), np.array([x, y, K.EYE]))
    seen = surveyed[np.round(heading + YAW).astype(int) % 360].copy()
    grown = rng.random(360) < trees
    seen[grown] += rng.uniform(3, 25, grown.sum())
    return np.minimum(seen + rng.normal(0, 0.7, 360), 54.9)


def test_a_building_due_east_stands_in_the_east_of_the_surveyed_skyline():
    found = survey()
    found["buildings"] = [{"ring": box(100, 0, 10, 40, 0), "baseZ": 0, "topZ": 50}]
    sky = K.survey_skyline(K.survey_points(found), np.array([0.0, 0.0, K.EYE]))
    assert 80 <= int(np.argmax(sky)) <= 100 and 24 < sky.max() < 28 and sky[270] < 1     # atan(48.4 / 95) is 27 degrees


def test_a_known_heading_is_found_through_trees_and_a_pin_some_metres_off():
    found = survey()
    for heading, off in [(200, (5, -4)), (35, (-7, 3)), (310, (0, 9))]:
        r = K.find_heading(YAW, seen_from(found, 0, 0, heading), found, off, WINDOW)
        assert r["accepted"], r
        assert abs((r["headingDeg"] - heading + 180) % 360 - 180) <= 5, (heading, r)


def test_open_ground_all_round_is_refused():
    found = survey(buildings=False)
    r = K.find_heading(YAW, np.random.default_rng(1).uniform(0, 20, 360), found, (0, 0), WINDOW)
    assert not r["accepted"] and r["why"] == "skyline-too-flat", r


def test_a_skyline_that_is_all_trees_is_refused():
    r = K.find_heading(YAW, np.random.default_rng(2).uniform(15, 50, 360), survey(), (0, 0), WINDOW)
    assert not r["accepted"] and r["why"] == "skyline-not-clear", r


def test_a_picture_cut_off_above_most_of_the_way_round_is_refused():
    seen = seen_from(survey(), 0, 0, 90)
    seen[:250] = np.nan
    r = K.find_heading(YAW, seen, survey(), (0, 0), WINDOW)
    assert not r["accepted"] and r["why"] == "skyline-cut-off"


def test_the_pictures_skyline_looks_past_thin_things_and_stops_at_solid_ones():
    sky = np.ones((400, 1440), bool)             # 100 degrees tall: 4 rows a degree
    sky[200:, :] = False                         # solid from 5 degrees above level down (top is 55)
    sky[100:103, :] = False                      # a wire, under a degree thick
    sky[40:, 360:400] = False                    # a tower 10 degrees wide, up to 45 degrees
    sky[:, 800:900] = False                      # something overhead, cut off by the picture's top
    yaw, height = K.picture_skyline(sky, WINDOW)
    assert abs(height[10] - 5) < 0.6, height[10]                   # the wire is looked past
    assert abs(height[int(380 / 4)] - 45) < 0.6
    assert np.isnan(height[int(850 / 4)])
    assert abs(yaw[0] + 179.5) < 1e-9


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f) and f.__module__ == "__main__"]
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
