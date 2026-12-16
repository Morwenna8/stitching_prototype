"""Say where a panorama stands and which way is north in it, from what the phone recorded.

Usage: python3 pose.py <work_dir> [--pin=<lat>,<lng>]

Reads <work_dir>/pano.json (from build.py) and, for the sun check, pano.jpg. Writes
<work_dir>/pose.json.

This is the first version of the pose: it is taken from the photos' own readings and
is not yet checked against a survey of the place, so it never claims to be exact.

  * Position: the middle of the photos' GPS positions, else the pin on the map.
  * North: each photo's compass heading, less where that photo sits in the stitched
    picture, says which way the middle of the picture looks. The photos' answers are
    averaged, and how far they disagree is the heading's error.
  * Sun check: from the time and place the sun's direction is known. Where that falls
    in the picture is recorded, with whether the brightest part of the sky is there.

The result is one of two states. "approximate": position and north are known roughly,
enough to say which way a thing on the map lies, not enough to draw it in place.
"unlinked": the panorama cannot be tied to the map yet, and the reason is given. A
third state, "linked", is for a pose that has been fitted to a survey and had its
error measured; nothing here can give it.

Angles are degrees. Headings run clockwise from north. A direction in the picture is
(yaw, pitch): yaw right of the picture's middle, pitch above the horizon.
"""
import datetime as dt
import json
import math
import sys
from pathlib import Path

EYE_ABOVE_GROUND = 1.5        # metres; a phone held at chest to eye level (as planner.js assumes)
MAX_HEADING_SPREAD = 10.0     # degrees; photos whose compasses disagree by more are not trusted
PIN_FAR = 100.0               # metres; a pin farther than this from the photos' GPS is remarked on
SUN_NEAR = 10.0               # degrees; the brightest sky this close to the sun's place agrees with it
EARTH = 111_320.0             # metres in a degree of latitude


def wrap(deg):
    """An angle as -180 to 180."""
    return (deg + 180) % 360 - 180


def mean_angle(angles):
    """The middle direction of some headings, or None when they cancel out."""
    s = sum(math.sin(math.radians(a)) for a in angles)
    c = sum(math.cos(math.radians(a)) for a in angles)
    return None if math.hypot(s, c) < 1e-9 else math.degrees(math.atan2(s, c)) % 360


def metres_between(lat1, lon1, lat2, lon2):
    """Distance on the ground between two nearby places."""
    north = (lat2 - lat1) * EARTH
    east = (lon2 - lon1) * EARTH * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(north, east)


def sun_direction(lat, lon, utc):
    """The sun's heading and height above the horizon at a place and a UTC time.

    The low-precision formulas of the Astronomical Almanac, good to a small fraction of
    a degree, which is far finer than anything here needs. Refraction is left out.
    """
    n = (utc - dt.datetime(2000, 1, 1, 12)).total_seconds() / 86400
    mean_longitude = (280.460 + 0.9856474 * n) % 360
    anomaly = math.radians((357.528 + 0.9856003 * n) % 360)
    ecliptic = math.radians(mean_longitude + 1.915 * math.sin(anomaly) + 0.020 * math.sin(2 * anomaly))
    tilt = math.radians(23.439 - 4e-7 * n)
    right_ascension = math.atan2(math.cos(tilt) * math.sin(ecliptic), math.cos(ecliptic))
    declination = math.asin(math.sin(tilt) * math.sin(ecliptic))
    sidereal = (18.697374558 + 24.06570982441908 * n) % 24
    hour_angle = math.radians((sidereal * 15 + lon) % 360) - right_ascension
    la = math.radians(lat)
    height = math.asin(math.sin(la) * math.sin(declination) + math.cos(la) * math.cos(declination) * math.cos(hour_angle))
    heading = math.atan2(-math.sin(hour_angle), math.tan(declination) * math.cos(la) - math.sin(la) * math.cos(hour_angle))
    return math.degrees(heading) % 360, math.degrees(height)


def utc_time(taken, offset):
    """A photo's "2026:12:01 15:20:22.123" and "-08:00" as a UTC time, or None without both."""
    try:
        local = dt.datetime.strptime(str(taken).split(".")[0], "%Y:%m:%d %H:%M:%S")
        sign = -1 if offset.strip()[0] == "-" else 1
        hours, minutes = offset.strip().lstrip("+-").split(":")
        return local - sign * dt.timedelta(hours=int(hours), minutes=int(minutes))
    except (ValueError, AttributeError, IndexError, TypeError):
        return None


def find_position(photos, pin):
    """(position, notes): the photos' GPS when they carry it, else the pin."""
    places = [p["place"] for p in photos if p.get("place")]
    if not places:
        if pin:
            return {"lat": pin[0], "lon": pin[1], "from": "pin", "errorM": None, "photos": 0}, []
        return None, []
    lat = sum(p["lat"] for p in places) / len(places)
    lon = sum(p["lon"] for p in places) / len(places)
    spread = max(metres_between(lat, lon, p["lat"], p["lon"]) for p in places)
    stated = [p["errorM"] for p in places if p.get("errorM")]
    # The phone's own figure, or the disagreement between photos when that is larger.
    error = max([spread] + ([sum(stated) / len(stated)] if stated else []))
    position = {"lat": round(lat, 7), "lon": round(lon, 7), "from": "gps", "errorM": round(error, 1),
                "spreadM": round(spread, 1), "photos": len(places)}
    notes = []
    if pin:
        away = metres_between(lat, lon, pin[0], pin[1])
        position["pinAwayM"] = round(away, 1)
        if away > PIN_FAR:
            notes.append("pin-far")
    return position, notes


def find_north(photos, assumed_joins):
    """Which way the middle of the picture looks, from the photos' compasses, or None."""
    answers = [(p["heading"] - p["yaw"]) % 360 for p in photos if p.get("heading") is not None]
    if not answers:
        return None
    middle = mean_angle(answers)
    if middle is None:
        return None
    off = [wrap(a - middle) for a in answers]
    rms = math.sqrt(sum(o * o for o in off) / len(off))
    return {"headingDeg": round(middle, 2), "from": "compass", "photos": len(answers),
            "spreadDeg": round(rms, 2), "worstDeg": round(max(abs(o) for o in off), 2),
            # Joins with no overlap were themselves placed by compass, so across them
            # the compass is being checked against itself.
            "joinsPlacedByCompass": assumed_joins}


def to_picture(meta, yaw, pitch):
    """A direction as a place in the picture, (u, v) fractions from its top-left corner,
    or None when the picture does not reach that way."""
    top = meta["voffset"] + meta["vaov"] / 2
    u = wrap(yaw) / meta["haov"] + 0.5
    v = (top - pitch) / meta["vaov"]
    return (u, v) if 0 <= u <= 1 and 0 <= v <= 1 else None


def brightest_sky(work, meta):
    """(yaw, pitch) of the brightest part of the picture above the horizon, or None.

    The sun itself, a glow behind leaves and a bright cloud all look alike to this, so
    it can agree with the sun's place but cannot find it alone.
    """
    try:
        import numpy as np
        from PIL import Image, ImageFilter
        Image.MAX_IMAGE_PIXELS = None
        im = Image.open(work / "pano.jpg").convert("L")
    except Exception:   # noqa: BLE001 - the check is optional, any failure just skips it
        return None
    im = im.resize((720, max(1, round(720 * im.height / im.width))))
    grey = np.asarray(im.filter(ImageFilter.GaussianBlur(6)), float)
    top = meta["voffset"] + meta["vaov"] / 2
    pitch = top - (np.arange(grey.shape[0]) + 0.5) / grey.shape[0] * meta["vaov"]
    sky = grey[pitch > 2]
    if not sky.size or sky.max() < 200:
        return None
    row, col = np.unravel_index(sky.argmax(), sky.shape)
    return ((col + 0.5) / grey.shape[1] - 0.5) * meta["haov"], float(pitch[pitch > 2][row])


def check_sun(work, meta, photos, position, north):
    """Where the sun should be in the picture, and whether the brightest sky is there."""
    timed = [utc_time(p.get("taken"), p.get("utcOffset")) for p in photos]
    timed = [t for t in timed if t]
    if not timed or not position:
        return None
    when = min(timed) + (max(timed) - min(timed)) / 2
    heading, height = sun_direction(position["lat"], position["lon"], when)
    sun = {"headingDeg": round(heading, 2), "heightDeg": round(height, 2), "utc": when.strftime("%Y-%m-%dT%H:%M:%SZ"), "up": height > 0}
    if not north or height <= 0:
        return sun
    yaw = wrap(heading - north["headingDeg"])
    place = to_picture(meta, yaw, height)
    sun["inPicture"] = bool(place)
    if place:
        sun["uv"] = [round(place[0], 4), round(place[1], 4)]
        bright = brightest_sky(work, meta)
        if bright:
            # Angle between the two directions on the sphere.
            a, b = (math.radians(yaw), math.radians(height)), (math.radians(bright[0]), math.radians(bright[1]))
            cos = math.sin(a[1]) * math.sin(b[1]) + math.cos(a[1]) * math.cos(b[1]) * math.cos(a[0] - b[0])
            sun["brightestSkyAwayDeg"] = round(math.degrees(math.acos(max(-1, min(1, cos)))), 1)
            sun["agrees"] = sun["brightestSkyAwayDeg"] <= SUN_NEAR
    return sun


def solve(meta, pin=None, work=None):
    """The pose of a stitched panorama from pano.json's contents."""
    photos = meta.get("photos") or []
    position, notes = find_position(photos, pin)
    north = find_north(photos, len(meta.get("assumedJoins") or []))
    sun = check_sun(work, meta, photos, position, north) if work else None

    if not position:
        status, why = "unlinked", "no-position"
    elif not north:
        status, why = "unlinked", "no-heading"
    elif north["spreadDeg"] > MAX_HEADING_SPREAD:
        status, why = "unlinked", "headings-disagree"
    else:
        status, why = "approximate", "not-fitted"

    return {
        "status": status, "why": why, "notes": notes,
        # The shape of 67-view-a-photo's CameraPose, as far as it can be filled in here.
        # A panorama is not a pinhole, so it says how it is laid out; and its position is
        # in degrees until a site gives it local metres.
        "projection": "equirect",
        "window": {"haov": meta["haov"], "vaov": meta["vaov"], "voffset": meta["voffset"]},
        "position": position,
        "eyeAboveGroundM": EYE_ABOVE_GROUND,
        "headingDeg": north["headingDeg"] if north else None,   # of the picture's middle
        "pitchDeg": 0.0, "rollDeg": 0.0,                        # the stitcher levels the picture
        "horizonFrom": meta.get("horizon"),
        "from": "given",          # taken from the phone's readings, not fitted to a survey
        "errorUV": None, "checkedOn": 0,
        "checks": {"compass": north, "sun": sun},
    }


def main():
    work = Path(sys.argv[1]).resolve()
    pin = None
    for arg in sys.argv[2:]:
        if arg.startswith("--pin="):
            try:
                lat, lng = (float(x) for x in arg[6:].split(","))
                pin = (lat, lng)
            except ValueError:
                sys.exit("--pin wants <lat>,<lng>")
    meta = json.load(open(work / "pano.json"))
    pose = solve(meta, pin, work)
    json.dump(pose, open(work / "pose.json", "w"), indent=1)
    north = pose["checks"]["compass"]
    print(f"pose {pose['status']} ({pose['why']})"
          + (f"; position from {pose['position']['from']}" if pose["position"] else "")
          + (f"; middle looks {north['headingDeg']:.1f} deg, photos within {north['spreadDeg']:.1f}" if north else ""), flush=True)


if __name__ == "__main__":
    main()
