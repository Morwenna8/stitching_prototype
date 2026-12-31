"""Estimate how far away the scene is in every direction of a panorama.

Usage: python3 depth.py <work_dir> <model.onnx> [camera_height_m] [--segment=<labels.onnx>]

Reads <work_dir>/pano.jpg and pano.json (from build.py). Writes ground.png and
ground.json next to them: for each direction, the distance to whatever is seen
there and whether that surface is walkable ground. The viewer uses this to put
objects on the real terrain instead of on an imaginary flat plane.

How: the panorama is cut into ordinary perspective views, a depth model
(Depth Anything V2) estimates relative depth for each, and each view is scaled
to metres using the ground at the photographer's feet, where the camera height
is known. The views are then blended back into one map.

With --segment, a second model (SegFormer trained on ADE20K) names what is seen in
each direction. Trees, bushes and small street furniture are marked as replaceable:
the ground is carried on underneath them, as if they were not there, so the viewer
lets people put a new object where one of those stands. Fences, railings, poles and
vehicles are never ground: their tops can look level, but nothing is placed on them.
"""
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

TILE = 518            # model input size, a multiple of its 14 px patch
TILE_FOV = 90.0       # degrees, each perspective view
TILE_STEP = 45.0      # degrees of yaw between views, so neighbours overlap by half
CELLS_PER_DEG = 4     # resolution of the output map
NEAR_PITCH = -10.0    # ground steeper below the horizon than this is used for scale
T_MIN, T_MAX = 0.5, 300.0   # metres, range the output can encode
GROUND_SLOPE = 40.0   # degrees, steepest surface still counted as ground
GROUND_ABOVE_EYE = 1.0      # metres, highest ground (relative to the camera) accepted
GROUND_FAR = 150.0    # metres
SEGMENT_SIZE = 512    # input size of the labelling model
# ADE20K labels of things a new object may take the place of.
REPLACEABLE = {"tree", "plant", "palm", "flower", "bench", "chair", "seat", "armchair", "stool", "table",
               "coffee table", "pot", "vase", "ashcan", "barrel", "box", "basket", "bicycle", "minibike",
               "plaything", "sculpture", "swivel chair"}
# ADE20K labels of things that are never ground, however level their tops look: the
# curved-over top of a fence and the roof of a car both pass for ground by shape alone,
# and objects placed there sat on the fence or the car. Walls and buildings are left to
# their shape: brick paving is often labelled "wall", and it is ground.
UPRIGHT = {"fence", "railing", "bannister", "column", "pole", "streetlight", "traffic light", "signboard", "bulletin board",
           "trade name", "poster", "flag", "booth", "awning", "canopy", "tent", "tower",
           "car", "bus", "truck", "van", "boat", "ship", "airplane", "person", "animal", "sky"}
RULES = 2             # the rules this map is made by (2: fences, vehicles and the like are never ground); ground-map.js reads it


def basis(yaw, pitch):
    sy, cy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    sp, cp = math.sin(math.radians(pitch)), math.cos(math.radians(pitch))
    return (np.array([cy, 0, -sy]), np.array([-sp * sy, cp, -sp * cy]), np.array([cp * sy, sp, cp * cy]))


class Pano:
    def __init__(self, work):
        meta = json.load(open(work / "pano.json"))
        self.haov, self.vaov, self.voffset = meta["haov"], meta["vaov"], meta["voffset"]
        self.full = self.haov >= 359.5
        self.top = self.voffset + self.vaov / 2
        self.bottom = self.voffset - self.vaov / 2
        self.image = cv2.cvtColor(np.asarray(Image.open(work / "pano.jpg").convert("RGB")), cv2.COLOR_RGB2BGR)
        self.h, self.w = self.image.shape[:2]

    def sample(self, yaw, pitch):
        """Colour of the panorama in the given directions, and where it has any."""
        u = (yaw + self.haov / 2) / self.haov * self.w - 0.5
        v = (self.top - pitch) / self.vaov * self.h - 0.5
        valid = (v >= 0) & (v <= self.h - 1)
        if self.full:
            u = np.mod(u, self.w)
            padded = np.concatenate([self.image, self.image[:, :2]], axis=1)
        else:
            valid &= (u >= 0) & (u <= self.w - 1)
            padded = self.image
        out = cv2.remap(padded, u.astype(np.float32), v.astype(np.float32), cv2.INTER_AREA, borderMode=cv2.BORDER_REPLICATE)
        return out, valid


def tile_directions(yaw, pitch):
    right, up, forward = basis(yaw, pitch)
    f = TILE / 2 / math.tan(math.radians(TILE_FOV / 2))
    xs = (np.arange(TILE) + 0.5 - TILE / 2) / f
    a, b = np.meshgrid(xs, -xs)
    d = a[..., None] * right + b[..., None] * up + forward
    norm = np.linalg.norm(d, axis=2)
    return d / norm[..., None], 1 / norm      # unit rays, and cosine to the view axis


def infer(session, bgr):
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    rgb = (rgb - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    out = session.run(None, {session.get_inputs()[0].name: rgb.transpose(2, 0, 1)[None].astype(np.float32)})[0]
    return out.reshape(out.shape[-2], out.shape[-1]).astype(np.float64)


SKY_SHARE = 0.03      # a view's most distant point reads below this share of its near-ground reading when it is sky


def label_scores(session, bgr):
    """Probability of each label over a view, at the model's own (coarser) resolution."""
    small = cv2.resize(bgr, (SEGMENT_SIZE, SEGMENT_SIZE), interpolation=cv2.INTER_AREA)
    rgb = cv2.cvtColor(small, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    rgb = (rgb - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    logits = session.run(None, {session.get_inputs()[0].name: rgb.transpose(2, 0, 1)[None].astype(np.float32)})[0][0]
    logits -= logits.max(axis=0, keepdims=True)
    scores = np.exp(logits)
    return (scores / scores.sum(axis=0, keepdims=True)).astype(np.float32)


def ground_under(height, known, wrap):
    """Carry the height of the ground into the cells where it is hidden.

    Each hidden cell takes the average height of the ground around it, looking only as
    far as needed to find some.
    """
    filled = np.where(known, height, 0.0)
    done = known.copy()
    for sigma in (2, 4, 8, 16, 32, 64, 128):
        pad = int(3 * sigma)
        mode = "wrap" if wrap else "edge"
        blur = lambda a: cv2.GaussianBlur(np.pad(a.astype(np.float32), ((0, 0), (pad, pad)), mode=mode), (0, 0), sigma,
                                          borderType=cv2.BORDER_REPLICATE)[:, pad:-pad]
        weight = blur(known)
        value = blur(np.where(known, height, 0.0))
        take = ~done & (weight > 0.05)
        filled[take] = value[take] / weight[take]
        done |= take
    return filled, done


def fit_scale(m, inv_z, m_all, rng):
    """Turn the model's relative reading m into 1/depth in metres: inv_z = a * (m - m_far).

    The model's output is proportional to nearness up to an unknown offset. The scale a
    comes from the ground near the camera, whose true depth is known. The offset m_far is
    the reading of the most distant thing in view: when the view contains sky that reading
    belongs at infinity, which pins the far end of the range. Fitting scale and offset
    from the near ground alone left the far end loose, and distances beyond about 15 m
    came out up to twice too long or too short depending on the view.
    """
    if len(m) < 400:
        return None
    m_far = float(np.percentile(m_all, 0.5))
    if m_far > SKY_SHARE * float(np.median(m)):
        # Nothing distant in this view (a wall of trees, say). Fall back to a free offset.
        pick = rng.choice(len(m), size=min(len(m), 6000), replace=False)
        mm, zz = m[pick], inv_z[pick]
        a, b = np.polyfit(mm, zz, 1)
        for _ in range(4):                      # drop pixels that are not ground and refit
            keep = np.abs(a * mm + b - zz) < 0.1 * zz
            if keep.sum() < 200:
                return None
            a, b = np.polyfit(mm[keep], zz[keep], 1)
        return (a, -b / a, float(keep.mean())) if a > 0 else None
    ratio = inv_z / np.maximum(m - m_far, 1e-6)
    a = float(np.median(ratio))                 # median: trunks, cars and kerbs are outliers
    share = float((np.abs(ratio / a - 1) < 0.1).mean())
    return (a, m_far, share) if a > 0 and share > 0.25 else None


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    options = dict(a[2:].split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
    work, model = Path(args[0]).resolve(), Path(args[1]).resolve()
    cam_h = float(args[2]) if len(args) > 2 else 1.5
    pano = Pano(work)
    session = ort.InferenceSession(str(model), providers=["CPUExecutionProvider"])
    labeller, label_names = None, []
    if options.get("segment"):
        seg_path = Path(options["segment"]).resolve()
        names = json.load(open(seg_path.with_suffix(".json")))["id2label"]
        label_names = [names[str(i)].strip() for i in range(len(names))]
        labeller = ort.InferenceSession(str(seg_path), providers=["CPUExecutionProvider"])
    rng = np.random.default_rng(0)

    # Views are tilted so their lower edge meets the bottom of the panorama: the
    # ground matters, the sky above the panorama does not.
    tile_pitch = min(max(pano.bottom + TILE_FOV / 2 - 2, -30), 30)
    if pano.full:
        yaws = np.arange(-180, 180, TILE_STEP)
    else:
        half = max(0.0, pano.haov / 2 - TILE_FOV / 2)
        yaws = np.linspace(-half, half, max(1, math.ceil(2 * half / TILE_STEP) + 1))

    tiles, label_tiles = [], []
    for yaw in yaws:
        rays, cosine = tile_directions(yaw, tile_pitch)
        ray_yaw = np.degrees(np.arctan2(rays[..., 0], rays[..., 2]))
        ray_pitch = np.degrees(np.arcsin(np.clip(rays[..., 1], -1, 1)))
        image, valid = pano.sample(ray_yaw, ray_pitch)
        image[~valid] = 0
        if labeller:
            label_tiles.append((yaw, label_scores(labeller, image), valid))
        m = infer(session, image)
        # Scale to metres from the ground near the camera, which is cam_h below it.
        near = valid & (ray_pitch < NEAR_PITCH) & (ray_pitch > pano.bottom + 0.5)
        flat_z = cam_h / np.sin(np.radians(-ray_pitch[near])) * cosine[near]
        fit = fit_scale(m[near], 1 / flat_z, m[valid], rng)
        if fit is None:
            print(f"view at yaw {yaw:.0f}: could not find the scale, skipped", flush=True)
            continue
        a, m_far, share = fit
        inv = np.maximum(a * (m - m_far), 1e-4)
        t = np.clip(1 / inv / cosine, T_MIN, T_MAX)      # distance along each ray
        tiles.append((yaw, np.log(t).astype(np.float32), valid))
        print(f"view at yaw {yaw:.0f}: scale from {share:.0%} of the near ground", flush=True)
    if not tiles:
        sys.exit("Could not estimate depth for any part of the panorama.")

    # Blend the views into one map over the panorama's own grid of directions.
    gw, gh = round(pano.haov * CELLS_PER_DEG), round(pano.vaov * CELLS_PER_DEG)
    yaw_g = (np.arange(gw) + 0.5) / gw * pano.haov - pano.haov / 2
    pitch_g = pano.top - (np.arange(gh) + 0.5) / gh * pano.vaov
    yy, pp = np.meshgrid(np.radians(yaw_g), np.radians(pitch_g))
    dirs = np.stack([np.cos(pp) * np.sin(yy), np.sin(pp), np.cos(pp) * np.cos(yy)], axis=2)
    total = np.zeros((gh, gw))
    weight = np.zeros((gh, gw))
    f = TILE / 2 / math.tan(math.radians(TILE_FOV / 2))
    edge = math.tan(math.radians(TILE_FOV / 2))

    def onto_grid(yaw, valid):
        """Where each cell of the map falls in a view (in view pixels), and how much to trust it."""
        right, up, forward = basis(yaw, tile_pitch)
        z = dirs @ forward
        ok = z > 0.2
        x = np.where(ok, (dirs @ right) / np.where(ok, z, 1), 9)
        y = np.where(ok, (dirs @ up) / np.where(ok, z, 1), 9)
        px = (TILE / 2 + f * x - 0.5).astype(np.float32)
        py = (TILE / 2 - f * y - 0.5).astype(np.float32)
        seen = cv2.remap(valid.astype(np.float32), px, py, cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT)
        w = np.clip(1 - np.maximum(np.abs(x), np.abs(y)) / edge, 0, 1) ** 2 * (seen > 0.5) * ok
        return px, py, w

    for yaw, log_t, valid in tiles:
        px, py, w = onto_grid(yaw, valid)
        value = cv2.remap(log_t, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        total += w * value
        weight += w

    # What stands in each direction: the label the overlapping views agree on most.
    replaceable = np.zeros((gh, gw), bool)
    upright = np.zeros((gh, gw), bool)
    label = None
    if label_tiles:
        votes = np.zeros((len(label_names), gh, gw), np.float32)
        for yaw, scores, valid in label_tiles:
            px, py, w = onto_grid(yaw, valid)
            k = scores.shape[-1] / TILE
            sx, sy = (px + 0.5) * k - 0.5, (py + 0.5) * k - 0.5
            w = w.astype(np.float32)
            for i, layer in enumerate(scores):
                votes[i] += w * cv2.remap(layer, sx, sy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        label = votes.argmax(axis=0)
        wanted = np.array([name in REPLACEABLE for name in label_names])
        replaceable = wanted[label] & (votes.sum(axis=0) > 1e-6)
        upright = np.array([name in UPRIGHT for name in label_names])[label] & (votes.sum(axis=0) > 1e-6)
        del votes
    covered = weight > 1e-6
    log_t = np.where(covered, total / np.maximum(weight, 1e-6), math.log(T_MAX))

    # Walkable ground: surfaces that face upward and are not far above eye level.
    pad = 8
    padded = np.pad(log_t.astype(np.float32), ((0, 0), (pad, pad)), mode="wrap" if pano.full else "edge")
    smooth = cv2.GaussianBlur(padded, (0, 0), 1.5, borderType=cv2.BORDER_REPLICATE)[:, pad:-pad].astype(np.float64)
    points = dirs * np.exp(smooth)[..., None]
    left = np.roll(points, 1, axis=1)
    right_ = np.roll(points, -1, axis=1)
    du = right_ - left
    dv = np.zeros_like(points)
    dv[1:-1] = points[2:] - points[:-2]
    dv[0], dv[-1] = points[1] - points[0], points[-1] - points[-2]
    normal = np.cross(du, dv)
    normal /= np.maximum(np.linalg.norm(normal, axis=2, keepdims=True), 1e-9)
    t = np.exp(smooth)
    ground = (covered & (np.abs(normal[..., 1]) > math.cos(math.radians(GROUND_SLOPE)))
              & (points[..., 1] < GROUND_ABOVE_EYE) & (t < GROUND_FAR))
    if not pano.full:
        ground[:, [0, -1]] = False
    kernel = np.ones((3, 3), np.uint8)
    ground = cv2.morphologyEx(ground.astype(np.uint8), cv2.MORPH_OPEN, kernel)
    ground = cv2.morphologyEx(ground, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)).astype(bool)

    # The top of a bush can look like ground by its shape alone. It is not: the ground is underneath.
    # Neither is the top of a fence or a car, and there is no ground to carry on under those.
    ground &= ~replaceable & ~upright
    replaceable &= ~ground & covered
    if replaceable.any():
        # Under a replaceable thing the ground carries on. Its height there is taken from
        # the ground visible around the thing, and the distance stored for that direction
        # becomes the distance to that hidden ground. Directions that never reach it
        # (a tree top against the sky) or reach it in front of the thing are left out.
        sure = cv2.erode(ground.astype(np.uint8), kernel).astype(bool)
        height, found = ground_under(points[..., 1], sure if sure.any() else ground, pano.full)
        sin_pitch = dirs[..., 1]
        with np.errstate(divide="ignore", invalid="ignore"):
            reach = np.where(np.abs(sin_pitch) > 1e-3, height / sin_pitch, -1.0)
        replaceable &= found & (reach > 0) & (reach < GROUND_FAR) & (reach > 0.8 * t)
        replaceable = cv2.morphologyEx(replaceable.astype(np.uint8), cv2.MORPH_OPEN, kernel).astype(bool) & ~ground
        smooth = np.where(replaceable, np.log(np.clip(reach, T_MIN, T_MAX)), smooth)
    if options.get("debug") and label is not None:
        np.save(work / "labels.npy", label.astype(np.uint8))

    # Pack: 16-bit log distance in red+green; blue is 255 on ground, 128 where the ground
    # is hidden by something that may be replaced, 0 elsewhere.
    q = np.clip((smooth - math.log(T_MIN)) / (math.log(T_MAX) - math.log(T_MIN)), 0, 1)
    q = np.round(q * 65535).astype(np.uint16)
    rgba = np.dstack([(q >> 8).astype(np.uint8), (q & 255).astype(np.uint8), np.where(ground, 255, np.where(replaceable, 128, 0)).astype(np.uint8),
                      np.full((gh, gw), 255, np.uint8)])
    Image.fromarray(rgba, "RGBA").save(work / "ground.png")
    json.dump({"width": gw, "height": gh, "tMin": T_MIN, "tMax": T_MAX, "cameraHeight": cam_h,
               "views": len(tiles), "groundShare": round(float(ground.mean()), 3),
               "replaceable": bool(labeller), "replaceableShare": round(float(replaceable.mean()), 3),
               "rules": RULES if labeller else 1, "uprightShare": round(float(upright.mean()), 3)}, open(work / "ground.json", "w"))
    print(f"done ground map {gw}x{gh}, {ground.mean():.0%} ground, {replaceable.mean():.0%} replaceable", flush=True)


if __name__ == "__main__":
    main()
