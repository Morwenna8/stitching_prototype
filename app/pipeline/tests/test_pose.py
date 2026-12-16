"""Checks of pose.py that need no photos. Run: python3 app/pipeline/tests/test_pose.py"""
import datetime as dt
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import pose

FULL = {"haov": 360.0, "vaov": 60.0, "voffset": 0.0, "horizon": "tilt sensor", "assumedJoins": []}


def photos(north, yaws, noise=(), place=(40.8, -73.96), taken="2026:06:21 12:00:00.0", offset="-04:00"):
    """Photos of a panorama whose middle looks `north`, each off by its `noise`."""
    noise = list(noise) + [0] * len(yaws)
    return [{"upload": i, "yaw": y, "pitch": 0, "heading": None if north is None else (north + y + noise[i]) % 360,
             "place": place and {"lat": place[0], "lon": place[1], "errorM": 5.0, "altitudeM": 10.0},
             "taken": taken, "utcOffset": offset} for i, y in enumerate(yaws)]


def close(a, b, tol):
    return abs((a - b + 180) % 360 - 180) <= tol


def test_sun_at_summer_noon_in_new_york():
    # Solar noon on the June solstice: due south, 90 - latitude + 23.44 degrees up.
    heading, height = pose.sun_direction(40.7128, -74.0060, dt.datetime(2026, 6, 21, 16, 58))
    assert close(heading, 180, 1.5), heading
    assert abs(height - (90 - 40.7128 + 23.44)) < 0.3, height


def test_sun_overhead_at_the_equator_at_the_equinox():
    _, height = pose.sun_direction(0.0, 0.0, dt.datetime(2026, 3, 20, 12, 7))
    assert height > 89, height


def test_sun_is_down_at_midnight():
    _, height = pose.sun_direction(40.7128, -74.0060, dt.datetime(2026, 6, 21, 4, 58))
    assert height < -20, height


def test_utc_time_reads_the_offset():
    assert pose.utc_time("2026:12:01 15:20:22.41", "-08:00") == dt.datetime(2026, 12, 1, 23, 20, 22)
    assert pose.utc_time("2026:12:01 15:20:22", "+05:30") == dt.datetime(2026, 12, 1, 9, 50, 22)
    assert pose.utc_time("2026:12:01 15:20:22", None) is None
    assert pose.utc_time(None, "-08:00") is None


def test_north_is_found_across_the_wrap():
    # The middle looks 350; photos either side of north must not average to nonsense.
    p = pose.solve({**FULL, "photos": photos(350, [-150, -60, 0, 60, 150], noise=[2, -2, 1, -1, 0])})
    assert p["status"] == "approximate" and p["why"] == "not-fitted"
    assert close(p["headingDeg"], 350, 0.5), p["headingDeg"]
    assert 1 < p["checks"]["compass"]["spreadDeg"] < 2
    assert p["from"] == "given" and p["errorUV"] is None      # never claims a measured error


def test_position_is_the_middle_of_the_photos():
    ps = photos(90, [-90, 0, 90])
    ps[0]["place"]["lat"] += 9e-6      # one metre north
    p = pose.solve({**FULL, "photos": ps}, pin=(40.8, -73.96))
    assert p["position"]["from"] == "gps" and p["position"]["photos"] == 3
    assert p["position"]["errorM"] == 5.0                      # the phone's figure, larger than the spread
    assert p["position"]["pinAwayM"] < 1 and p["notes"] == []


def test_a_far_pin_is_remarked_on_and_gps_wins():
    p = pose.solve({**FULL, "photos": photos(90, [-90, 0, 90])}, pin=(40.9, -73.96))
    assert p["position"]["from"] == "gps" and p["notes"] == ["pin-far"]
    assert 11_000 < p["position"]["pinAwayM"] < 11_300


def test_no_gps_falls_back_to_the_pin():
    p = pose.solve({**FULL, "photos": photos(90, [-90, 0, 90], place=None)}, pin=(40.8, -73.96))
    assert p["status"] == "approximate" and p["position"] == {"lat": 40.8, "lon": -73.96, "from": "pin", "errorM": None, "photos": 0}


def test_stripped_photos_are_unlinked_with_the_reason():
    stripped = photos(None, [-90, 0, 90], place=None, taken=None, offset=None)
    assert pose.solve({**FULL, "photos": stripped})["why"] == "no-position"
    p = pose.solve({**FULL, "photos": stripped}, pin=(40.8, -73.96))
    assert (p["status"], p["why"], p["headingDeg"]) == ("unlinked", "no-heading", None)


def test_compasses_that_disagree_are_not_trusted():
    p = pose.solve({**FULL, "photos": photos(90, [-90, 0, 90], noise=[25, -25, 20])})
    assert (p["status"], p["why"]) == ("unlinked", "headings-disagree")


def test_a_panorama_from_before_photos_were_recorded_is_unlinked():
    assert pose.solve(dict(FULL))["why"] == "no-position"


def test_the_sun_lands_where_the_heading_puts_it():
    # Summer noon in New York: the sun is due south and 72.7 degrees up, above a 60-degree-tall picture.
    meta = {**FULL, "photos": photos(180, [-90, 0, 90], place=(40.7128, -74.0060), taken="2026:06:21 12:58:00", offset="-04:00")}
    sun = pose.check_sun(Path("/nonexistent"), meta, meta["photos"], *pose.find_position(meta["photos"], None)[:1], pose.find_north(meta["photos"], 0))
    assert sun["up"] and sun["inPicture"] is False
    # A full sphere holds it: dead centre across, 72.7 degrees above the horizon.
    tall = {**meta, "vaov": 180.0}
    sun = pose.check_sun(Path("/nonexistent"), tall, tall["photos"], *pose.find_position(tall["photos"], None)[:1], pose.find_north(tall["photos"], 0))
    assert sun["inPicture"] and abs(sun["uv"][0] - 0.5) < 0.005 and abs(sun["uv"][1] - (90 - 72.73) / 180) < 0.003, sun
    assert "agrees" not in sun          # no picture to look at, so no claim either way


def test_to_picture_respects_a_partial_window():
    meta = {"haov": 120.0, "vaov": 60.0, "voffset": 10.0}
    assert pose.to_picture(meta, 0, 10) == (0.5, 0.5)
    assert pose.to_picture(meta, 70, 10) is None and pose.to_picture(meta, 0, 45) is None


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print("PASS ", name)
        except Exception as e:   # noqa: BLE001
            failed += 1
            print("FAIL ", name, "->", repr(e))
    print(f"{len(tests) - failed} of {len(tests)} passed")
    sys.exit(1 if failed else 0)
