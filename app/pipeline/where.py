"""Where photos were taken, from the position the camera recorded in each.

usage: where.py photo [photo ...]

Prints one line of JSON: a list with one entry per photo, in the order given, each
{"lat": ..., "lon": ...} or null when the photo carries no position (or cannot be read).
The server uses it to put photos uploaded without a pin on the map by themselves.
"""
import json
import sys

from PIL import Image

from match import photo_place


def place_of(path):
    try:
        with Image.open(path) as im:
            place = photo_place(im.getexif().get_ifd(0x8825))
    except Exception:
        return None
    return {"lat": place["lat"], "lon": place["lon"]} if place else None


if __name__ == "__main__":
    print(json.dumps([place_of(p) for p in sys.argv[1:]]))
