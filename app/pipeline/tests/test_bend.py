"""Check the bend: two rendered photos that disagree across their overlap, the way a
moved camera makes them, agree after bend.py has bent them, and stay as they were
where they do not overlap.

Run: python3 app/pipeline/tests/test_bend.py
"""
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

PIPELINE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PIPELINE))
import bend


def scene(w, h, seed=3):
    """A picture with plenty to match: blurred noise with a few hard shapes on it."""
    rng = np.random.default_rng(seed)
    base = cv2.GaussianBlur(rng.uniform(0, 255, (h, w, 3)).astype(np.float32), (0, 0), 4)
    base = cv2.normalize(base, None, 20, 235, cv2.NORM_MINMAX).astype(np.uint8)
    for _ in range(60):
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        cv2.rectangle(base, (x, y), (x + int(rng.integers(8, 40)), y + int(rng.integers(8, 40))), [int(v) for v in rng.integers(0, 255, 3)], -1)
    return base


def layer(canvas, picture, x0, x1):
    out = np.zeros(canvas + (4,), np.uint8)
    out[:, x0:x1, :3] = picture[:, x0:x1]
    out[:, x0:x1, 3] = 255
    return out


def apart(a, b):
    """Mean difference between two layers where both show something."""
    both = (a[..., 3] > 0) & (b[..., 3] > 0)
    return float(np.abs(a[..., :3].astype(float) - b[..., :3].astype(float))[both].mean())


def main():
    W, H = 1600, 500
    world = scene(W, H)
    # The right-hand photo sees the lower half of the scene (the near ground) shifted
    # sideways, more the lower it is, as from a camera that moved; the far half agrees.
    ys, xs = np.mgrid[0:H, 0:W].astype(np.float32)
    shift = np.clip((ys - H / 2) / (H / 2), 0, 1) * 14
    moved = cv2.remap(world, xs + shift, ys, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    left, right = layer((H, W), world, 100, 900), layer((H, W), moved, 600, 1500)
    ok = True
    with tempfile.TemporaryDirectory() as tmp:
        pa, pb = Path(tmp) / "a.tif", Path(tmp) / "b.tif"
        Image.fromarray(left).save(pa)
        Image.fromarray(right).save(pb)
        before = apart(left, right)
        size = bend.bend_join(pa, pb)
        a, b = (np.asarray(Image.open(p).convert("RGBA")) for p in (pa, pb))
        after = apart(a, b)
        print(f"things were {size:.1f} px apart in the middle; difference where they overlap {before:.1f} -> {after:.1f}")
        if not after < before * 0.5:
            print("FAILED: the bend did not bring the two photos into agreement"); ok = False
        # Away from the overlap each photo is untouched.
        if not (np.array_equal(a[:, 100:600], left[:, 100:600]) and np.array_equal(b[:, 900:1500], right[:, 900:1500])):
            print("FAILED: a photo changed outside the overlap"); ok = False
        # Photos that share nothing are left alone.
        far = layer((H, W), world, 1000, 1500)
        Image.fromarray(left).save(pa)
        Image.fromarray(far).save(pb)
        if bend.bend_join(pa, pb) is not None or not np.array_equal(np.asarray(Image.open(pa).convert("RGBA")), left):
            print("FAILED: photos that do not overlap were changed"); ok = False
    print("all passed" if ok else "FAILED")
    return ok


if __name__ == "__main__":
    sys.exit(0 if main() else 1)
