"""Align, place and render a panorama with Hugin from match.py's control points.

Usage: python3 build.py <work_dir> <hugin_dir> [full_circle_width]

Runs of linked neighbours are aligned by Hugin's optimiser. Then either:
  * everything is linked in a ring            -> 360 panorama
  * one run that does not reach all the way   -> partial panorama
  * several runs that together span a circle  -> 360 panorama, with the unlinked
    joins sharing the leftover angle equally (placed by estimate, not matching)

Writes <work_dir>/pano.jpg and <work_dir>/pano.json.
"""
import json
import math
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
FULL_CIRCLE_MIN = 330.0   # degrees a single run must cover to be closed into a 360
RING_COVERAGE_MIN = 0.9   # photos must cover this share of 360 for gaps to be estimated


def run(cmd):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if r.returncode != 0:
        tail = (r.stderr or r.stdout).strip().splitlines()[-3:]
        sys.exit(f"{Path(str(cmd[0])).name} failed: {' | '.join(tail)}")
    return r.stdout


def blend(enblend, options, out, layers):
    """Blend the rendered photos into one image.

    Where joins were placed by estimate, neighbouring photos can touch along a strip
    only a pixel or two wide, or not at all. enblend's usual way of finding seams
    stops with an error on such strips, so there are two fallbacks: its slower
    full-size seam search, and failing that the photos simply laid over one another.
    """
    for extra in ([], ["--fine-mask"]):
        out.unlink(missing_ok=True)
        r = subprocess.run([str(c) for c in [enblend] + options + extra + ["-o", out] + layers],
                           capture_output=True, text=True)
        if r.returncode == 0 and out.exists():
            return
        print("blending again with full-size seams" if not extra else "laying photos over one another", flush=True)
    canvas = None
    for layer in layers:
        im = Image.open(layer).convert("RGBA")
        canvas = im if canvas is None else Image.alpha_composite(canvas, im)
    canvas.save(out)


def lens_hfov(w, h, focal35):
    side = 43.27 * w / math.hypot(w, h)
    return 2 * math.degrees(math.atan(side / 2 / focal35))


def split_runs(n, joins):
    """Split the ring of n photos into ordered runs of linked neighbours."""
    linked = {j["a"]: j["linked"] for j in joins}
    breaks = [i for i in range(n) if not linked.get(i, False)]
    if not breaks:
        return [list(range(n))], True
    runs = []
    for k, b in enumerate(breaks):
        i = (b + 1) % n
        end = breaks[(k + 1) % len(breaks)]
        r = [i]
        while i != end:
            i = (i + 1) % n
            r.append(i)
        runs.append(r)
    return runs, False


def read_poses(pto):
    poses = []
    for line in open(pto):
        if line.startswith("i "):
            poses.append({k: float(re.search(rf" {k}(-?[\d.]+(?:e[+-]?\d+)?)", line).group(1)) for k in "ypr"})
    return poses


def read_fov(pto):
    for line in open(pto):
        if line.startswith("i "):
            return float(re.search(r" v(-?[\d.]+(?:e[+-]?\d+)?)", line).group(1))


def align_run(work, hbin, data, imgs, fov, closed, fit_lens=False):
    """Optimise yaw/pitch/roll of one linked run; return poses with yaw rising along the sweep.

    With fit_lens the lens angle is optimised as well. That is only sound for a closed
    circle, where the photos have to add up to exactly 360 degrees.
    """
    pto = work / ("run_" + "_".join(str(i + 1) for i in imgs) + ".pto")
    run([hbin / "pto_gen", "-o", pto, "-f", f"{fov:.3f}", "-p", "0"] + [data["images"][i] for i in imgs])
    local = {g: l for l, g in enumerate(imgs)}
    lines = []
    for j in data["joins"]:
        if j["linked"] and j["a"] in local and j["b"] in local:
            if not closed and local[j["b"]] != local[j["a"]] + 1:
                continue
            lines += [f"c n{local[j['a']]} N{local[j['b']]} x{xa} y{ya} X{xb} Y{yb} t0\n"
                      for xa, ya, xb, yb in j["points"]]
    with open(pto, "a") as f:
        f.writelines(lines)
    if len(imgs) > 1:
        opt = ",".join(f"{v}{k}" for k in range(1, len(imgs)) for v in "ypr")
        run([hbin / "pto_var", "--opt", opt, "-o", pto, pto])
        run([hbin / "autooptimiser", "-n", "-o", pto, pto])
        if fit_lens:
            fitted = pto.with_name(pto.stem + "_lens.pto")
            run([hbin / "pto_var", "--opt", opt + ",v0", "-o", fitted, pto])
            run([hbin / "autooptimiser", "-n", "-o", fitted, fitted])
            v = read_fov(fitted)
            # Keep the result only if it is a modest correction, not a runaway fit.
            if v and abs(v / fov - 1) < 0.15:
                pto, fov = fitted, v
    tilts = [data.get("tilts", [None] * len(data["images"]))[i] for i in imgs]
    if all(tilts):
        poses = level(read_poses(pto), tilts)
        how = "tilt sensor"
    else:
        # No sensor reading: let Hugin level the run from the photos alone, which is
        # only a guess at where the horizon is.
        if len(imgs) > 1:
            run([hbin / "pano_modify", "--straighten", "-o", pto, pto])
        poses = read_poses(pto)
        how = "estimate"
    yaws = [((p["y"] - poses[0]["y"] + 180) % 360) - 180 for p in poses]
    for k in range(1, len(yaws)):
        while yaws[k] < yaws[k - 1]:
            yaws[k] += 360
    return [{"y": y, "p": p["p"], "r": p["r"]} for y, p in zip(yaws, poses)], how, fov


# Sign conventions for roll, chosen as the pair under which the photos of a linked
# run agree best about which way is up (2-3 degrees of disagreement on a real
# eight-photo set, against 3-9 degrees with Hugin's sign flipped).
HUGIN_ROLL_SIGN = -1
SENSOR_ROLL_SIGN = -1


def rot_y(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def rot_x(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[1, 0, 0], [0, c, s], [0, -s, c]])


def rot_z(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


def camera_matrix(pose):
    """Camera-to-panorama rotation: x right, y up, z toward yaw 0."""
    return rot_y(pose["y"]) @ rot_x(pose["p"]) @ rot_z(HUGIN_ROLL_SIGN * pose["r"])


def sensed_up(tilt):
    """True 'up' in the camera's own frame, from the phone's tilt sensor."""
    p, r = math.radians(tilt["pitch"]), math.radians(SENSOR_ROLL_SIGN * tilt["roll"])
    return np.array([math.sin(r) * math.cos(p), math.cos(r) * math.cos(p), math.sin(p)])


def up_spread(poses, tilts):
    """How much the photos of a run disagree about which way is up, in degrees."""
    ups = np.array([camera_matrix(q) @ sensed_up(t) for q, t in zip(poses, tilts)])
    mean = ups.mean(axis=0)
    mean /= np.linalg.norm(mean)
    return float(np.degrees(np.arccos(np.clip(ups @ mean, -1, 1))).mean()), mean


def level(poses, tilts):
    """Rotate a run of aligned photos as one piece so the sensed 'up' is vertical.

    Hugin fixes how the photos sit relative to each other; the tilt sensor says
    where the true horizon is. Each photo's sensed up-direction is carried into
    panorama space, the directions are averaged, and the whole run is tilted so
    that average points straight up.
    """
    _, up = up_spread(poses, tilts)
    axis = np.cross(up, [0, 1, 0])
    sin, cos = np.linalg.norm(axis), float(up[1])
    if sin < 1e-9:
        fix = np.eye(3)
    else:
        k = axis / sin
        K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
        fix = np.eye(3) + sin * K + (1 - cos) * (K @ K)
    out = []
    for pose in poses:
        R = fix @ camera_matrix(pose)
        yaw = math.degrees(math.atan2(R[0, 2], R[2, 2]))
        pitch = math.degrees(math.asin(max(-1, min(1, R[1, 2]))))
        M = rot_x(pitch).T @ rot_y(yaw).T @ R
        out.append({"y": yaw, "p": pitch, "r": HUGIN_ROLL_SIGN * math.degrees(math.atan2(M[1, 0], M[0, 0]))})
    # A tilt of the whole run cannot remove an offset shared by photos facing different
    # ways (it shows up when the lens angle is slightly off). Take that out too, so on
    # average each photo sits at exactly the pitch its sensor reported.
    offset = sum(q["p"] - t["pitch"] for q, t in zip(out, tilts)) / len(out)
    for q in out:
        q["p"] -= offset
    return out


def clean_rows(alpha, left, right):
    """Rows where nearly every column is covered, so ragged edges are trimmed."""
    cover = (alpha[:, left:right] > 0).mean(axis=1)
    rows = np.flatnonzero(cover >= 0.985)
    any_rows = np.flatnonzero(cover > 0)
    if len(rows) and (rows[-1] - rows[0]) >= 0.6 * (any_rows[-1] - any_rows[0]):
        return int(rows[0]), int(rows[-1]) + 1
    return int(any_rows[0]), int(any_rows[-1]) + 1


def main():
    work, hugin = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    out_w = int(sys.argv[3]) if len(sys.argv) > 3 else 8000
    hbin, tbin = hugin / "Hugin.app/Contents/MacOS", hugin / "tools_mac"
    data = json.load(open(work / "matches.json"))
    n = len(data["images"])
    fov = lens_hfov(data["width"], data["height"], data["focal35"])
    runs, closed = split_runs(n, data["joins"])
    print(f"lens {fov:.1f} deg wide; linked runs {[[i + 1 for i in r] for r in runs]}", flush=True)

    # A lens length that was worked out from the photos is refined on a closed circle.
    fit_lens = closed and not data.get("focal_from_exif", True)
    results = [align_run(work, hbin, data, r, fov, closed, fit_lens) for r in runs]
    aligned = [poses for poses, _, _ in results]
    horizon = "tilt sensor" if all(how == "tilt sensor" for _, how, _ in results) else "estimate"
    if fit_lens and results[0][2] != fov:
        fov = results[0][2]
        print(f"lens refined to {fov:.1f} deg wide", flush=True)
    print(f"horizon from {horizon}", flush=True)
    spans = [a[-1]["y"] for a in aligned]
    assumed = []

    if closed:
        mode = "360"
    elif len(runs) == 1 and spans[0] + fov < FULL_CIRCLE_MIN:
        mode = "partial"
        for p in aligned[0]:
            p["y"] -= spans[0] / 2
    elif n * fov >= 360 * RING_COVERAGE_MIN:
        mode = "360"
        # The turn across each unlinked join is not known from matching. The angle left
        # over after the linked runs is shared out: in proportion to the compass
        # headings stored in the photos when those are there and believable, and
        # otherwise equally.
        left_over = max(0.0, 360 - sum(spans))
        gaps = [left_over / len(runs)] * len(runs)
        how = "shared equally"
        headings = data.get("headings") or []
        if len(headings) == n and all(h is not None for h in headings):
            turns = [(headings[runs[(k + 1) % len(runs)][0]] - headings[r[-1]]) % 360 for k, r in enumerate(runs)]
            if left_over > 0 and 0.6 <= sum(turns) / left_over <= 1.6 and min(turns) > 0.25 * fov:
                gaps = [t * left_over / sum(turns) for t in turns]
                how = "by compass heading"
        offset = 0.0
        for r, a, span, gap in zip(runs, aligned, spans, gaps):
            for p in a:
                p["y"] += offset
            offset += span + gap
            assumed.append([r[-1] + 1, (r[-1] + 1) % n + 1])
        print(f"{len(runs)} unlinked join(s) placed by estimate, {how}: {', '.join(f'{g:.1f}' for g in gaps)} deg", flush=True)
    else:
        sys.exit("Not enough overlap: some neighbouring photos share nothing to match, "
                 "and the set is too small to assume a full circle.")

    pose = {g: p for r, a in zip(runs, aligned) for g, p in zip(r, a)}
    final = work / "final.pto"
    run([hbin / "pto_gen", "-o", final, "-f", f"{fov:.3f}", "-p", "2"] + data["images"])
    sets = ",".join(f"y{g}={((pose[g]['y'] + 180) % 360) - 180:.4f},p{g}={pose[g]['p']:.4f},r{g}={pose[g]['r']:.4f}"
                    for g in range(n))
    run([hbin / "pto_var", "--set", sets, "-o", final, final])
    run([hbin / "pano_modify", f"--canvas={out_w}x{out_w // 2}", "--fov=360x180", "-o", final, final])
    # full-canvas layers so crops below are measured on the whole sphere
    final.write_text(final.read_text().replace(" r:CROP", ""))

    print("rendering", flush=True)
    for old in work.glob("layer*.tif"):
        old.unlink()
    run([tbin / "nona", "-m", "TIFF_m", "-o", work / "layer", final])
    layers = sorted(work.glob("layer*.tif"))
    blended = work / "blended.tif"
    print("blending", flush=True)
    blend(tbin / "enblend", ["-w"] if mode == "360" else [], blended, layers)

    im = Image.open(blended).convert("RGBA")
    alpha = np.asarray(im.getchannel("A"))
    cols = np.flatnonzero((alpha > 0).any(axis=0))
    left, right = (0, im.width) if mode == "360" else (int(cols[0]), int(cols[-1]) + 1)
    top, bottom = clean_rows(alpha, left, right)
    pano = Image.new("RGB", im.size, (0, 0, 0))
    pano.paste(im, mask=im.getchannel("A"))
    pano = pano.crop((left, top, right, bottom))
    pano.save(work / "pano.jpg", quality=90)
    # Which way the middle of the finished picture looks, in the stitch's own turn: a
    # panorama that is not a full circle is cut to what the photos cover, so its middle
    # is not always turn 0.
    centre = 360 * ((left + right) / 2 / im.width - 0.5)

    json.dump({
        "mode": mode, "width": pano.width, "height": pano.height,
        "haov": round(360 * pano.width / im.width, 2),
        "vaov": round(180 * pano.height / im.height, 2),
        "voffset": round(90 - 180 * (top + bottom) / 2 / im.height, 2),
        "assumedJoins": assumed,
        "horizon": horizon,
        "linkedJoins": sum(1 for j in data["joins"] if j["linked"]),
        "photosTotal": data.get("total", n), "photosUsed": n,
        # Runs of joined photos, by their numbers among the uploads; gaps lie between runs.
        "runs": [[data.get("used", list(range(n)))[i] for i in r] for r in runs],
        "used": data.get("used", list(range(n))), "dropped": data.get("dropped", []),
        "lens": {"hfov": round(fov, 2), "from": data.get("focal_from", "exif" if data.get("focal_from_exif") else "default")},
        # Each photo used, in sweep order: where it sits in the finished picture (degrees
        # right of its middle, and above the horizon) and what the phone recorded with
        # it. pose.py works out from these where the panorama stands and which way is north.
        "photos": [{
            "upload": data.get("used", list(range(n)))[g],
            "yaw": round(((pose[g]["y"] - centre + 180) % 360) - 180, 3),
            "pitch": round(pose[g]["p"], 3),
            "heading": (data.get("headings") or [None] * n)[g],
            "place": (data.get("places") or [None] * n)[g],
            "taken": (data.get("taken") or [None] * n)[g],
            "utcOffset": (data.get("utcOffsets") or [None] * n)[g],
        } for g in range(n)],
    }, open(work / "pano.json", "w"))
    for f in layers + [blended]:
        f.unlink()
    print(f"done {mode} {pano.width}x{pano.height}", flush=True)


if __name__ == "__main__":
    main()
