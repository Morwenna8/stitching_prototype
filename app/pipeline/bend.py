"""Bend two neighbouring rendered photos so that near and far things both meet.

When the camera moves between two photos, things close by and things far off cannot
both be lined up by turning the photos: wherever the join is cut, something comes out
broken or double. Here the disagreement across the overlap is measured point by point
(dense optical flow at reduced size, kept only where it checks out both ways, then
smoothed), and each photo is bent by its share of it: nothing at its own side of the
overlap, all of it at the far side. The two then agree wherever the seam is cut.

build.py uses this only for joins that disagree badly, and keeps a bend only if it helped.
"""
import numpy as np
import cv2
from PIL import Image

SCALE = 0.5        # size the disagreement is measured at
SMOOTH = 10        # reduced pixels the field of disagreement is smoothed over
CHECK = 1.5        # reduced pixels the there-and-back check may be off by
MAX_SHIFT = 0.012  # of the panorama's width: further apart than this is a look-alike, not the same thing
TAPER = 60         # pixels at the top and bottom of an overlap over which the bend fades out
MIN_OVERLAP = 5000 # pixels two photos must share for a bend to be tried


def smoothstep(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def field(ga, gb, both, width):
    """Where each point of a is found in b: (dx, dy) for each pixel of the overlap's box."""
    h, w = ga.shape
    small = (max(8, round(w * SCALE)), max(8, round(h * SCALE)))
    a, b = (cv2.resize(g, small, interpolation=cv2.INTER_AREA) for g in (ga, gb))
    m = cv2.resize(both.astype(np.uint8), small, interpolation=cv2.INTER_NEAREST)
    m = cv2.erode(m, np.ones((5, 5), np.uint8)) > 0
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    dis.setFinestScale(1)
    ab = dis.calc(a, b, None)
    ba = dis.calc(b, a, None)
    ys, xs = np.mgrid[0:small[1], 0:small[0]].astype(np.float32)
    back = cv2.remap(ba, xs + ab[..., 0], ys + ab[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    there = cv2.remap(m.astype(np.uint8), xs + ab[..., 0], ys + ab[..., 1], cv2.INTER_NEAREST) > 0
    # Trusted where going there and back returns to the start, and the step is not absurd.
    sure = m & there & (np.hypot(ab[..., 0] + back[..., 0], ab[..., 1] + back[..., 1]) < CHECK) \
        & (np.hypot(ab[..., 0], ab[..., 1]) < MAX_SHIFT * width * SCALE)
    c = sure.astype(np.float32)
    weight = cv2.GaussianBlur(c, (0, 0), SMOOTH)
    smooth = np.dstack([cv2.GaussianBlur(ab[..., k] * c, (0, 0), SMOOTH) / np.maximum(weight, 1e-3) for k in (0, 1)])
    smooth *= np.clip(weight / 0.05, 0, 1)[..., None]   # fades out where nothing nearby could be trusted
    return cv2.resize(smooth, (w, h), interpolation=cv2.INTER_LINEAR) / SCALE


def bend_join(layer_a, layer_b):
    """Rewrite two rendered layers (full-canvas RGBA files), bent to agree where they overlap.

    Returns the median distance, in pixels, things were apart, or None when the two
    share too little to tell.
    """
    A = np.asarray(Image.open(layer_a).convert("RGBA")).copy()
    B = np.asarray(Image.open(layer_b).convert("RGBA")).copy()
    W = A.shape[1]
    both = (A[..., 3] > 0) & (B[..., 3] > 0)
    cols = both.any(axis=0)
    rolled = bool(cols[0] and cols[-1])                  # the overlap straddles the picture's edge
    if rolled:
        A, B, both = (np.roll(x, W // 2, axis=1) for x in (A, B, both))
    ys, xs = np.nonzero(both)
    if len(ys) < MIN_OVERLAP:
        return None
    y0, y1, x0, x1 = int(ys.min()), int(ys.max()) + 1, int(xs.min()), int(xs.max()) + 1
    box = (slice(y0, y1), slice(x0, x1))
    ga = cv2.cvtColor(np.ascontiguousarray(A[box][..., :3]), cv2.COLOR_RGB2GRAY)
    gb = cv2.cvtColor(np.ascontiguousarray(B[box][..., :3]), cv2.COLOR_RGB2GRAY)
    F = field(ga, gb, both[box], W)
    # Which photo lies to the left: its own side of the overlap is where it is left unbent.
    centre = lambda X: np.average(np.arange(W), weights=(X[..., 3] > 0).sum(axis=0) + 1e-9)
    t = smoothstep((np.arange(x1 - x0, dtype=np.float32) + 0.5) / (x1 - x0))[None, :]
    if centre(A) > centre(B):
        t = 1 - t
    rows = np.arange(y1 - y0, dtype=np.float32)
    fade = smoothstep(np.minimum(rows, (y1 - y0 - 1) - rows) / TAPER)[:, None]
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    for X, share, layer in ((A, -t, layer_a), (B, 1 - t, layer_b)):
        mx = (xx + share * fade * F[..., 0]).astype(np.float32)
        my = (yy + share * fade * F[..., 1]).astype(np.float32)
        bent = cv2.remap(X, mx, my, cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        bent[bent[..., 3] < 255] = 0                     # a pixel not fully the photo's own is not shown at all
        X[box] = bent
        Image.fromarray(np.roll(X, -(W // 2), axis=1) if rolled else X).save(layer, compression="tiff_lzw")
    return float(np.median(np.hypot(F[..., 0], F[..., 1])[both[box]]))
