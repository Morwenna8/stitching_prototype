"""Lay what Blender drew over a panorama, and make a panorama into a light for Blender.

Usage:
  python3 composite.py over <pano.jpg> <layer.png> <out.jpg>
  python3 composite.py environment <pano.jpg> <haov> <vaov> <voffset> <out.png> [width]

`over` lays render_scene.py's `layer` picture (the proposals and their shadows, on a
transparent ground) over the panorama it was drawn for. The mixing is done in linear
light, as Blender itself works, so a half-dark shadow darkens the photo as much as it
would in a picture drawn all at once. A layer of another size is fitted to the panorama.

`environment` fills a whole sphere from a panorama that covers part of one, for
render_scene.py to light its objects with: the panorama goes where it belongs, the sky
above it takes the colour of its top edge and the ground below the colour of its bottom
edge, and any directions it does not reach sideways take its average colour.
"""
import sys

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None


def to_linear(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def over(pano, layer):
    """A panorama (RGB image) with a layer (RGBA image) laid over it, as an RGB image."""
    pano = pano.convert("RGB")
    if layer.size != pano.size:
        # Fitted with its colours weighted by how solid they are, so edges keep no fringe.
        layer = layer.convert("RGBa").resize(pano.size, Image.LANCZOS).convert("RGBA")
    out = np.empty((pano.height, pano.width, 3), np.uint8)
    # In bands, so a 12,000 pixel wide panorama does not need gigabytes.
    for top in range(0, pano.height, 512):
        box = (0, top, pano.width, min(top + 512, pano.height))
        under = np.asarray(pano.crop(box), np.float32) / 255
        above = np.asarray(layer.convert("RGBA").crop(box), np.float32) / 255
        alpha = above[..., 3:]
        mixed = to_srgb(to_linear(above[..., :3]) * alpha + to_linear(under) * (1 - alpha))
        out[top:box[3]] = (mixed * 255 + 0.5).astype(np.uint8)
    return Image.fromarray(out)


def environment(pano, haov, vaov, voffset, width=2048):
    """A whole-sphere picture (2:1) with the panorama in its place, its middle at the middle."""
    pano = pano.convert("RGB")
    height = width // 2
    w = max(1, min(width, round(width * haov / 360)))
    top = round(height * (90 - (voffset + vaov / 2)) / 180)
    bottom = round(height * (90 - (voffset - vaov / 2)) / 180)
    top, bottom = max(0, top), min(height, bottom)
    small = np.asarray(pano.resize((w, max(1, bottom - top)), Image.LANCZOS), np.uint8)
    full = np.empty((height, width, 3), np.uint8)
    full[:] = small.reshape(-1, 3).mean(0)
    left = (width - w) // 2
    edge = max(1, small.shape[0] // 20)
    full[:top, left:left + w] = small[:edge].reshape(-1, 3).mean(0)
    full[bottom:, left:left + w] = small[-edge:].reshape(-1, 3).mean(0)
    full[top:bottom, left:left + w] = small
    return Image.fromarray(full)


def main():
    args = sys.argv[1:]
    if len(args) == 4 and args[0] == "over":
        over(Image.open(args[1]), Image.open(args[2])).save(args[3], quality=92)
    elif len(args) in (6, 7) and args[0] == "environment":
        haov, vaov, voffset = (float(x) for x in args[2:5])
        environment(Image.open(args[1]), haov, vaov, voffset, *(int(x) for x in args[6:7])).save(args[5])
    else:
        sys.exit(__doc__.split("Usage:")[1].split("\n\n")[0])


if __name__ == "__main__":
    main()
