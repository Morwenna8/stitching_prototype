"""How far a panorama leans, worked out from the landmarks a person marked.

  python3 tilt.py <pose.json>      prints what was found (reads the surroundings from the cache)

The stitcher levels a panorama by estimate, and a hand-held sweep is often a degree or
three off: the picture's horizon then sits too high on one side and too low on the
other, and everything drawn into it floats or sinks by the same amount. Each marked
landmark says where a point of the map shows in the picture. Its left-to-right place
gave the heading; its up-and-down place, unused until here, says how the picture leans
there. A landmark is taken to be marked where the thing meets the ground, so the survey's
ground at its map point gives how far below the horizon it should show.

The lean is two numbers, as in the pose: pitchDeg (the middle of the picture tipped up)
and rollDeg (the picture turned clockwise, its right side down). They are accepted only
when at least MIN_MARKS landmarks, spread at least SPREAD_DEG apart, agree on them to
within MAX_LEFT_DEG, and the lean is no more than MAX_TILT_DEG: more than that is not a
lean but landmarks marked off the ground. A pose keeps what was decided in checks.tilt.
"""
import json
import math
import sys

import numpy as np

import surroundings as S

MIN_MARKS = 3
SPREAD_DEG = 60        # the landmarks must look at least this far apart, or the lean is a guess
MAX_TILT_DEG = 6
MAX_LEFT_DEG = 1.2     # how far any landmark may still be off, up or down, with the lean taken out


def matrix(pitch_deg, roll_deg):
    """The lean as a turn of the level camera's own frame (x right, y ahead, z up)."""
    a, b = math.radians(pitch_deg), math.radians(roll_deg)
    rx = np.array([[1, 0, 0], [0, math.cos(a), -math.sin(a)], [0, math.sin(a), math.cos(a)]])
    ry = np.array([[math.cos(b), 0, math.sin(b)], [0, 1, 0], [-math.sin(b), 0, math.cos(b)]])
    return rx @ ry


def seen(points, eye, heading, pitch_deg=0.0, roll_deg=0.0):
    """Where surveyed points show in a leaning panorama: (yaw from its middle, pitch), in degrees."""
    d = np.asarray(points, float) - np.asarray(eye, float)
    h = math.radians(heading)
    level = np.column_stack([d[:, 0] * math.cos(h) - d[:, 1] * math.sin(h), d[:, 0] * math.sin(h) + d[:, 1] * math.cos(h), d[:, 2]])
    c = level @ matrix(pitch_deg, roll_deg)          # each row turned by the lean's inverse
    return np.degrees(np.arctan2(c[:, 0], c[:, 1])), np.degrees(np.arctan2(c[:, 2], np.hypot(c[:, 0], c[:, 1])))


def solve(pose, found, origin):
    """The pose with its lean set from its landmarks, or level where they cannot say."""
    tap = (pose.get("checks") or {}).get("tap") or {}
    marks = [l for l in tap.get("landmarks") or [] if l.get("pitchDeg") not in (None, 0, 0.0)]

    def decided(accepted, **more):
        if not accepted:
            pose.update(pitchDeg=0.0, rollDeg=0.0)
        pose.setdefault("checks", {})["tilt"] = {"accepted": accepted, **more}
        return pose

    if not tap.get("landmarks"):
        if (pose.get("checks") or {}).get("tilt"):      # a lean from landmarks that are gone
            pose.update(pitchDeg=0.0, rollDeg=0.0)
            pose["checks"].pop("tilt")
        return pose
    if len(marks) < MIN_MARKS:
        return decided(False, why="too-few-landmarks", landmarks=len(marks))
    yaws = np.array([l["yawDeg"] for l in marks], float)
    gaps = np.diff(np.sort(np.r_[yaws, yaws.min() + 360]))
    spread = 360 - gaps.max()
    if spread < SPREAD_DEG:
        return decided(False, why="landmarks-too-close", spreadDeg=round(float(spread), 1))
    x, y = (float(v) for v in S.to_local(pose["position"]["lat"], pose["position"]["lon"], origin))
    eye = np.array([x, y, S.height_at(found, x, y) + pose["eyeAboveGroundM"]])
    points = []
    for l in marks:
        px, py = (float(v) for v in S.to_local(l["lat"], l["lon"], origin))
        points.append([px, py, S.height_at(found, px, py)])
    points, marked = np.array(points), np.array([l["pitchDeg"] for l in marks], float)

    def off(t):
        return seen(points, eye, pose["headingDeg"], t[0], t[1])[1] - marked

    t = np.zeros(2)
    for _ in range(8):                                # the lean that leaves the landmarks least off, up and down
        r = off(t)
        jac = np.column_stack([(off(t + step) - r) / 0.01 for step in (np.array([0.01, 0]), np.array([0, 0.01]))])
        t = t - np.linalg.lstsq(jac, r, rcond=None)[0]
    before, left = off(np.zeros(2)), off(t)
    lean = float(np.hypot(*t))
    told = {"landmarks": len(marks), "spreadDeg": round(float(spread), 1), "pitchDeg": round(float(t[0]), 2), "rollDeg": round(float(t[1]), 2),
            "tiltDeg": round(lean, 2), "offBeforeDeg": round(float(np.abs(before).max()), 2), "offAfterDeg": round(float(np.abs(left).max()), 2)}
    if lean > MAX_TILT_DEG:
        return decided(False, why="tilt-too-large", **told)
    if np.abs(left).max() > MAX_LEFT_DEG:
        return decided(False, why="landmarks-disagree", **told)
    pose.update(pitchDeg=told["pitchDeg"], rollDeg=told["rollDeg"], horizonFrom="landmarks")
    return decided(True, **told)


def main():
    import proposals
    pose = json.loads(open(sys.argv[1]).read())
    found = S.surroundings(pose["position"]["lat"], pose["position"]["lon"], origin=proposals.EXIT12N_ORIGIN, offline=True)
    print(json.dumps(solve(pose, found, proposals.EXIT12N_ORIGIN)["checks"]["tilt"], indent=1))


if __name__ == "__main__":
    main()
