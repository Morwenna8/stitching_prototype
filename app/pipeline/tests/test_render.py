"""Check the Blender stage on a made-up place whose camera is known exactly.

Run: python3 app/pipeline/tests/test_render.py [--keep=<dir>]

It draws a sloping checkerboard with one wall as the "photo", draws four proposals as
a layer, lays the layer over the photo, and checks the picture against arithmetic and
against the same scene drawn all at once. Takes a minute or two. Needs Blender
(BLENDER, or the copy in /Applications) and the furniture models (FURNITURE, or
app/models/furniture); without either it says so and checks nothing.
--keep leaves the pictures in a folder to look at.
"""
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
PIPELINE = HERE.parent
ROOT = PIPELINE.parent.parent
sys.path.insert(0, str(PIPELINE))
import composite

BLENDER = os.environ.get("BLENDER", "/Applications/Blender.app/Contents/MacOS/Blender")
FURNITURE = Path(os.environ.get("FURNITURE", ROOT / "app/models/furniture"))
EYE = (0.0, 0.0, 1.6)
HEADING = 20.0
CREST = (30.0, 0.9)        # the ground rises to here (metres north, metres up), then falls away
WALL = {"x": (9.0, 15.0), "y": (9.75, 10.25), "z": (-1.0, 8.0)}


def ground_height(y):
    """Flat south of the camera, rising to the crest, then falling."""
    if y <= 0:
        return 0.0
    return CREST[1] * y / CREST[0] if y <= CREST[0] else CREST[1] - 0.15 * (y - CREST[0])


def make_scene(size=(2048, 1024), window=None, light=None):
    (x0, x1), (y0, y1), (z0, z1) = WALL["x"], WALL["y"], WALL["z"]
    scene = {
        "size": list(size),
        "camera": {"eye": list(EYE), "headingDeg": HEADING},
        "light": light or {"sky": [0.55, 0.7, 1.0], "sun": {"azimuthDeg": 215, "elevationDeg": 40}},
        "ground": {"x0": -60, "y0": -60, "step": 1, "heights": [[ground_height(-60 + j)] * 121 for j in range(121)]},
        "buildings": [{"vertices": [[x, y, z] for z in (z0, z1) for y in (y0, y1) for x in (x0, x1)],
                       "faces": [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]}],
        "objects": [
            {"id": "bench", "model": "bench", "x": -6, "y": 5, "rotationDeg": 30},        # in the open
            {"id": "table", "model": "picnic-table", "x": 14.0, "y": 16},                  # half behind the wall
            {"id": "lamp", "model": "lamp", "x": 19, "y": 16},                             # wholly behind the wall
            {"id": "bollard", "model": "bollard", "x": 0, "y": 34},                        # its foot behind the crest
        ],
    }
    if window:
        scene["window"] = window
    return scene


def render(work, name, scene, mode):
    path = work / f"{name}.json"
    path.write_text(json.dumps(scene))
    out = work / f"{name}-{mode}.png"
    run = subprocess.run([BLENDER, "-b", "--factory-startup", "--python", str(PIPELINE / "render_scene.py"), "--",
                          str(path), str(FURNITURE), mode, str(out)], capture_output=True, text=True)
    if run.returncode != 0 or not out.exists():
        sys.exit(f"Blender failed on {name} {mode}:\n{(run.stdout + run.stderr)[-2000:]}")
    return out


def load(path):
    return np.asarray(Image.open(path)).astype(np.float64) / 255


class View:
    """The arithmetic of the picture: a direction's place in it, in pixels."""

    def __init__(self, scene):
        self.W, self.H = scene["size"]
        w = scene.get("window") or {"haov": 360, "vaov": 180, "voffset": 0}
        self.haov, self.vaov, self.top = w["haov"], w["vaov"], w["voffset"] + w["vaov"] / 2

    def u(self, heading):
        return (0.5 + ((heading - HEADING + 180) % 360 - 180) / self.haov) * self.W

    def v(self, pitch):
        return (self.top - pitch) / self.vaov * self.H

    def box(self, points):
        """The pixel box (left, right, top, bottom) around some points in the world."""
        p = np.asarray(points, float) - EYE
        u = self.u(np.degrees(np.arctan2(p[:, 0], p[:, 1])))
        v = self.v(np.degrees(np.arctan2(p[:, 2], np.hypot(p[:, 0], p[:, 1]))))
        return u.min(), u.max(), v.min(), v.max()


def drawn(ids, notes, name, solid=0.5):
    """Where an object is drawn in the ids picture, and the pixel box around it (None when nowhere)."""
    colour = np.array(notes[name]["colour"])
    mask = (ids[..., 3] > solid) & (np.abs(ids[..., :3] - colour).max(-1) < 0.1)
    if not mask.any():
        return mask, None
    ys, xs = np.nonzero(mask)
    return mask, (xs.min(), xs.max() + 1, ys.min(), ys.max() + 1)


def main():
    if not Path(BLENDER).exists():
        print(f"SKIPPED: Blender not found at {BLENDER}")
        return 0
    if not (FURNITURE / "bench.glb").exists():
        print(f"SKIPPED: furniture models not found in {FURNITURE}")
        return 0
    keep = next((Path(a[7:]) for a in sys.argv[1:] if a.startswith("--keep=")), None)
    work = Path(tempfile.mkdtemp(prefix="render-test-"))
    results = []

    def check(name, good, detail):
        results.append(bool(good))
        print(("PASS  " if good else "FAIL  ") + name + ": " + detail, flush=True)

    scene = make_scene()
    view = View(scene)
    ids = load(render(work, "whole", scene, "ids"))
    notes = json.loads((work / "whole-ids.png.json").read_text())
    photo_path = render(work, "whole", scene, "photo")
    layer_path = render(work, "whole", scene, "layer")
    layer = load(layer_path)
    truth = load(render(work, "whole", scene, "truth"))[..., :3]
    photo = load(photo_path)[..., :3]

    # 1. In the open: where and how big.
    want, (_, got) = view.box(notes["bench"]["points"]), drawn(ids, notes, "bench")
    worst = max(abs(a - b) for a, b in zip(want, got))
    check("bench stands where arithmetic puts it", worst <= 1.5, f"worst edge {worst:.2f} px off")

    # 2. Half behind the wall: cut at the wall's near silhouette. Its far end is a plank
    #    thinner than a pixel, so that end is read from any trace of it.
    edge = view.u(math.degrees(math.atan2(WALL["x"][0] - EYE[0], WALL["y"][1] - EYE[1])))
    want, (_, got), (_, faint) = view.box(notes["table"]["points"]), drawn(ids, notes, "table"), drawn(ids, notes, "table", solid=0.05)
    check("table is cut by the wall", abs(got[1] - edge) <= 1.5 and abs(faint[0] - want[0]) <= 1.5 and want[1] > edge + 5,
          f"wall edge at {edge:.1f}, table drawn {faint[0]} to {got[1]}, uncut it would reach {want[1]:.1f}")

    # 3. Wholly behind the wall.
    mask, _ = drawn(ids, notes, "lamp", solid=0.05)
    check("lamp behind the wall is not drawn", not mask.any(), f"{int(mask.sum())} px")

    # 4. Its foot behind the crest of the ground.
    crest = view.v(math.degrees(math.atan2(CREST[1] - EYE[2], CREST[0] - EYE[1])))
    want, (_, got) = view.box(notes["bollard"]["points"]), drawn(ids, notes, "bollard")
    check("bollard is cut by the ground's crest", abs(got[3] - crest) <= 1.5 and abs(got[2] - want[2]) <= 1.5 and want[3] > crest + 3,
          f"crest at {crest:.1f}, bollard drawn {got[2]} to {got[3]}, uncut it would reach {want[3]:.1f}")

    # 5. The layer holds the objects and their shadows and nothing else. (One faint
    #    pixel straight overhead, 5% solid, comes from Blender; it is allowed for.)
    alpha, objects = layer[..., 3], ids[..., 3] > 0.5
    outside = int(((alpha > 0.98) & ~objects).sum())
    missing = int(((alpha < 0.5) & (ids[..., 3] > 0.98)).sum())
    sky = slice(0, int(view.v(0)) - 40)
    stray = (alpha[sky] > 0.02) & ~objects[sky]
    check("layer holds the objects and nothing else", outside < 60 and missing == 0 and stray.sum() <= 4 and alpha[sky][stray].max(initial=0) < 0.1,
          f"solid px outside objects {outside}, object px missing {missing}, faint px in the sky {int(stray.sum())}")

    # 6. The models' own colours came through.
    bench = layer[..., :3][drawn(ids, notes, "bench")[0] & (alpha > 0.98)]
    check("models keep their colours", bench.std(0).mean() > 0.02 and bench.max(1).mean() - bench.min(1).mean() > 0.03,
          f"bench mean colour {np.round(bench.mean(0), 2).tolist()}")

    # 7. The layer over the photo is the scene drawn all at once.
    comp_image = composite.over(Image.open(photo_path), Image.open(layer_path))
    comp_image.save(work / "whole-composite.png")
    diff = np.abs(np.asarray(comp_image).astype(np.float64) / 255 - truth).max(-1) * 255
    changed = np.abs(photo - truth).max(-1) * 255 > 8
    check("layer over photo matches the scene drawn at once", diff.mean() < 1.0 and np.percentile(diff[changed], 90) < 12,
          f"mean {diff.mean():.2f}/255; where proposals show, median {np.median(diff[changed]):.1f} and 90% under {np.percentile(diff[changed], 90):.1f}")

    # 8. The same scene gives the same picture.
    again = load(render(work, "whole", scene, "layer"))
    check("same scene, same picture", np.array_equal(layer, again), "identical" if np.array_equal(layer, again) else f"differ by up to {np.abs(layer - again).max() * 255:.0f}/255")

    # 9. A panorama that covers part of the sphere: things land in the same directions.
    part = make_scene(size=(2000, 600), window={"haov": 200, "vaov": 60, "voffset": 5})
    pview = View(part)
    pids = load(render(work, "part", part, "ids"))
    pnotes = json.loads((work / "part-ids.png.json").read_text())
    want, (_, got) = pview.box(pnotes["bench"]["points"]), drawn(pids, pnotes, "bench")
    worst = max(abs(a - b) for a, b in zip(want, got))
    pcrest = pview.v(math.degrees(math.atan2(CREST[1] - EYE[2], CREST[0] - EYE[1])))
    _, bollard = drawn(pids, pnotes, "bollard")
    check("a partial panorama puts things in the same directions", worst <= 1.5 and abs(bollard[3] - pcrest) <= 1.5,
          f"bench worst edge {worst:.2f} px off; bollard cut at {bollard[3]}, crest at {pcrest:.1f}")

    # 10. A panorama used as the light is turned the right way: lit by the stand-in
    #     photo, the light's own picture seen through the camera is that photo again.
    env_path = work / "environment.png"
    composite.environment(Image.open(photo_path), 360, 180, 0, 2048).save(env_path)
    lit = make_scene(light={"environment": str(env_path)})
    back = load(render(work, "lit", lit, "backdrop"))[..., :3]
    def away(picture):
        return float(np.abs(picture - photo).max(-1).mean() * 255)
    here = away(back)
    # Turned either way by half a degree or by two, or mirrored, it must match worse.
    turned = {deg: away(np.roll(back, round(deg / 360 * back.shape[1]), axis=1)) for deg in (-2, -0.5, 0.5, 2)}
    check("a panorama as the light is turned the right way", here < 4 and here < min(turned.values()) and here < away(back[:, ::-1]) / 2,
          f"mean {here:.2f}/255 from the photo; half a degree out {min(turned[-0.5], turned[0.5]):.2f}, mirrored {away(back[:, ::-1]):.2f}")
    layer_lit = load(render(work, "lit", lit, "layer"))
    bench_lit = layer_lit[..., :3][drawn(ids, notes, "bench")[0] & (layer_lit[..., 3] > 0.98)]
    check("objects are lit by the panorama", len(bench_lit) > 100 and 0.08 < bench_lit.mean() < 0.95,
          f"bench mean brightness {bench_lit.mean():.2f}")

    # --- surfaces the votes ask for, hatching for what is voted away, and a model given a size ---
    def square(x0, x1, y0, y1, lift=0.05):
        return [[x, y, ground_height(y) + lift] for x, y in [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]]
    zoned = make_scene()
    zoned["objects"] = [{"id": "tree", "model": "city-tree", "x": -2, "y": 14, "widthM": 6.0}]
    zoned["zones"] = [{"id": "lawn", "vertices": square(-12, -6, 10, 16), "faces": [[0, 1, 2, 3]], "colour": [0.2, 0.6, 0.3]},
                      {"id": "gone", "vertices": square(3, 8, 4, 9), "faces": [[0, 1, 2, 3]], "colour": [0, 0, 0], "hatch": True}]
    zview = View(zoned)
    zids_path = render(work, "zoned", zoned, "ids")
    zids, znotes = load(zids_path), json.loads(Path(str(zids_path) + ".json").read_text())
    zlayer = load(render(work, "zoned", zoned, "layer"))
    lawn_mask, lawn_box = drawn(zids, znotes, "lawn", solid=0.05)   # its far corners taper to less than a pixel
    want = zview.box(zoned["zones"][0]["vertices"])
    lawn = zlayer[lawn_mask & (zlayer[..., 3] > 0.98)]
    miss = max(abs(a - b) for a, b in zip(lawn_box, want)) if lawn_box else 999
    check("a surface lies where its corners are, in its colour", miss < 3.5 and len(lawn) > 500 and lawn[:, 1].mean() > 1.3 * max(lawn[:, 0].mean(), lawn[:, 2].mean()),
          f"box out by {miss:.1f} px; mean colour {np.round(lawn[:, :3].mean(0), 2).tolist() if len(lawn) else None}")
    gone_mask, _ = drawn(zids, znotes, "gone")
    alpha = zlayer[..., 3][gone_mask]
    clear, dark = float((alpha < 0.1).mean()), float((alpha > 0.9).mean())
    stripes = zlayer[gone_mask & (zlayer[..., 3] > 0.9)][:, :3]
    check("what is voted away is hatched: dark stripes with the photo between them", clear > 0.2 and dark > 0.2 and stripes.mean() < 0.25,
          f"{dark:.0%} striped, {clear:.0%} clear, stripes' brightness {stripes.mean():.2f}")
    _, tree_box = drawn(zids, znotes, "tree", solid=0.05)
    crown = [[-2 + dx, 14 + dy, ground_height(14)] for dx, dy in [(-3, 0), (3, 0), (0, -3), (0, 3)]]
    wide = zview.box(crown)
    width_px, want_px = tree_box[1] - tree_box[0], wide[1] - wide[0]
    foot = zview.v(np.degrees(np.arctan2(ground_height(14) - EYE[2], 14.14)))
    check("a model given a width is scaled to it (its wider side) and stands on the ground", 0.65 < width_px / want_px < 1.05 and abs(tree_box[3] - foot) < 4,
          f"{width_px} px wide for {want_px:.0f}; foot {tree_box[3] - foot:+.1f} px from the ground")

    if keep:
        keep.mkdir(parents=True, exist_ok=True)
        for f in work.iterdir():
            shutil.copy(f, keep / f.name)
        print(f"pictures kept in {keep}")
    shutil.rmtree(work, ignore_errors=True)
    print(f"{sum(results)} of {len(results)} passed")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
