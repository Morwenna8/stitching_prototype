"""Control point finder for neighbouring photos with thin overlap.

Usage: python3 match.py <src_dir> <work_dir>

Photos in <src_dir> are taken in filename order and assumed to sweep to the
right. Writes upright copies to <work_dir>/img and <work_dir>/matches.json
holding control points for each adjacent pair (including last -> first).
"""
import json
import math
import struct
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps

# Frame fractions searched on each side of a join. Narrow strips win when the
# overlap is tiny, because there are fewer look-alike features to confuse the match.
STRIPS = (0.45, 0.3, 0.2, 0.12, 0.07)
MIN_INLIERS = 12   # below this a join is treated as having no usable overlap
MAX_POINTS = 40    # control points written per join
DEFAULT_FOCAL_35MM = 26.0  # phone main camera, used when EXIF has no focal length


def phone_tilt(exif_ifd):
    """Camera pitch and roll in degrees from the tilt sensor reading iPhones store.

    The Apple maker note holds the gravity reading at the moment of capture
    (tag 8, three signed rationals): x and y lie in the plane of the screen and
    z runs along the lens. Pitch is positive when the camera looks upward; roll
    is the lean of the upright photo. Returns None when the reading is missing.
    """
    note = exif_ifd.get(0x927C)
    if not isinstance(note, bytes) or not note.startswith(b"Apple iOS") or len(note) < 16:
        return None
    try:
        (count,) = struct.unpack(">H", note[14:16])
        for i in range(count):
            tag, kind, n, offset = struct.unpack(">HHII", note[16 + 12 * i:28 + 12 * i])
            if tag == 8 and kind == 10 and n == 3:
                parts = [struct.unpack(">ii", note[offset + 8 * k:offset + 8 * k + 8]) for k in range(3)]
                ax, ay, az = (num / den for num, den in parts)
                break
        else:
            return None
    except (struct.error, ZeroDivisionError):
        return None
    g = math.sqrt(ax * ax + ay * ay + az * az)
    if not 0.8 < g < 1.2:      # the phone was being moved; the reading is not just gravity
        return None
    # Roll: how far gravity leans away from the screen axis nearest to it.
    ex, ey = (math.copysign(1, ax), 0) if abs(ax) > abs(ay) else (0, math.copysign(1, ay))
    roll = math.degrees(math.atan2(ex * ay - ey * ax, ex * ax + ey * ay))
    return {"pitch": round(math.degrees(math.asin(az / g)), 3), "roll": round(roll, 3)}


def load_upright(src, dst):
    im = Image.open(src)
    ifd = im.getexif().get_ifd(0x8769)
    focal = ifd.get(41989)  # FocalLengthIn35mmFilm
    tilt = phone_tilt(ifd)
    im = ImageOps.exif_transpose(im).convert("RGB")
    im.save(dst, quality=95)
    return cv2.cvtColor(np.asarray(im), cv2.COLOR_RGB2GRAY), focal, tilt


def match_strip(a, b, sift, strip):
    """Match the right strip of a against the left strip of b -> Nx4 (xa, ya, xb, yb)."""
    w = a.shape[1]
    x0 = int(w * (1 - strip))
    x1 = int(b.shape[1] * strip)
    ka, da = sift.detectAndCompute(a[:, x0:], None)
    kb, db = sift.detectAndCompute(b[:, :x1], None)
    if da is None or db is None or len(ka) < 8 or len(kb) < 8:
        return np.empty((0, 4))
    knn = cv2.BFMatcher(cv2.NORM_L2).knnMatch(da, db, k=2)
    good = [p[0] for p in knn if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
    if len(good) < 8:
        return np.empty((0, 4))
    pa = np.float32([ka[m.queryIdx].pt for m in good]) + [x0, 0]
    pb = np.float32([kb[m.trainIdx].pt for m in good])
    H, mask = cv2.findHomography(pa, pb, cv2.USAC_MAGSAC, 6.0)
    if H is None:
        return np.empty((0, 4))
    pts = np.hstack([pa, pb])[mask.ravel().astype(bool)]
    pts = np.unique(pts.round(1), axis=0)
    # In a rightward sweep a feature sits further left in the second photo.
    return pts[pts[:, 2] < pts[:, 0]]


def match_pair(a, b, sift):
    best = np.empty((0, 4))
    for strip in STRIPS:
        pts = match_strip(a, b, sift, strip)
        if len(pts) > len(best):
            best = pts
    return best


def spread(pts, n):
    """Up to n points spread over the height of the frame."""
    if len(pts) <= n:
        return pts
    order = np.argsort(pts[:, 1])
    return pts[order[np.linspace(0, len(order) - 1, n).astype(int)]]


def main():
    src, work = Path(sys.argv[1]), Path(sys.argv[2])
    (work / "img").mkdir(parents=True, exist_ok=True)
    files = sorted(p for p in src.iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".tif", ".tiff"))
    if len(files) < 2:
        sys.exit("Need at least two photos to stitch.")
    grays, names, tilts, focal = [], [], [], None
    for i, f in enumerate(files):
        dst = work / "img" / f"{i:02d}.jpg"
        gray, fl, tilt = load_upright(f, dst)
        focal = focal or fl
        tilts.append(tilt)
        grays.append(gray)
        names.append(str(dst))
    if len({g.shape for g in grays}) > 1:
        sys.exit("Photos must all have the same size and orientation.")

    sift = cv2.SIFT_create(nfeatures=20000, contrastThreshold=0.02)
    n = len(grays)
    w = grays[0].shape[1]
    joins = []
    for i in range(n):
        j = (i + 1) % n
        if n == 2 and i == 1:
            break
        pts = match_pair(grays[i], grays[j], sift)
        ok = len(pts) >= MIN_INLIERS
        overlap = round(float(1 - np.median(pts[:, 0] - pts[:, 2]) / w), 3) if ok else None
        print(f"join {i + 1}-{j + 1}: {len(pts)} matches, "
              f"{'linked, overlap ~' + str(overlap) if ok else 'no link'}", flush=True)
        joins.append({"a": i, "b": j, "linked": ok, "matches": int(len(pts)), "overlap": overlap,
                      "points": spread(pts, MAX_POINTS).round(2).tolist() if ok else []})
    h, w = grays[0].shape
    json.dump({"images": names, "width": w, "height": h,
               "focal35": float(focal or DEFAULT_FOCAL_35MM), "focal_from_exif": bool(focal),
               "tilts": tilts, "joins": joins}, open(work / "matches.json", "w"))


if __name__ == "__main__":
    main()
