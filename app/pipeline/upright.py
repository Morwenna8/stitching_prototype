"""Rewrite an image in place with its EXIF rotation applied to the pixels.

Usage: python3 upright.py <image>
Browsers honour the EXIF orientation tag but the viewers size themselves from
pixel dimensions, so published images must not rely on the tag.
"""
import sys

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = None
path = sys.argv[1]
im = Image.open(path)
if im.getexif().get(0x0112, 1) != 1 or im.format != "JPEG":
    ImageOps.exif_transpose(im).convert("RGB").save(path, "JPEG", quality=92)
