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


def align_run(work, hbin, data, imgs, fov, closed):
    """Optimise yaw/pitch/roll of one linked run; return poses with yaw rising along the sweep."""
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
        run([hbin / "pano_modify", "--straighten", "-o", pto, pto])
    poses = read_poses(pto)
    yaws = [((p["y"] - poses[0]["y"] + 180) % 360) - 180 for p in poses]
    for k in range(1, len(yaws)):
        while yaws[k] < yaws[k - 1]:
            yaws[k] += 360
    return [{"y": y, "p": p["p"], "r": p["r"]} for y, p in zip(yaws, poses)]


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

    aligned = [align_run(work, hbin, data, r, fov, closed) for r in runs]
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
        gap = max(0.0, (360 - sum(spans)) / len(runs))
        offset = 0.0
        for r, a, span in zip(runs, aligned, spans):
            for p in a:
                p["y"] += offset
            offset += span + gap
            assumed.append([r[-1] + 1, (r[-1] + 1) % n + 1])
        print(f"{len(runs)} unlinked join(s) placed by estimate, {gap:.1f} deg each", flush=True)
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
    run([tbin / "enblend"] + (["-w"] if mode == "360" else []) + ["-o", blended] + layers)

    im = Image.open(blended).convert("RGBA")
    alpha = np.asarray(im.getchannel("A"))
    cols = np.flatnonzero((alpha > 0).any(axis=0))
    left, right = (0, im.width) if mode == "360" else (int(cols[0]), int(cols[-1]) + 1)
    top, bottom = clean_rows(alpha, left, right)
    pano = Image.new("RGB", im.size, (0, 0, 0))
    pano.paste(im, mask=im.getchannel("A"))
    pano = pano.crop((left, top, right, bottom))
    pano.save(work / "pano.jpg", quality=90)

    json.dump({
        "mode": mode, "width": pano.width, "height": pano.height,
        "haov": round(360 * pano.width / im.width, 2),
        "vaov": round(180 * pano.height / im.height, 2),
        "voffset": round(90 - 180 * (top + bottom) / 2 / im.height, 2),
        "assumedJoins": assumed,
        "linkedJoins": sum(1 for j in data["joins"] if j["linked"]),
    }, open(work / "pano.json", "w"))
    for f in layers + [blended]:
        f.unlink()
    print(f"done {mode} {pano.width}x{pano.height}", flush=True)


if __name__ == "__main__":
    main()
