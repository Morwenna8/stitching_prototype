"""Read what stands around a place in New York City: the ground, the buildings, the
streets' surfaces and the trees, in metres around that place.

Usage: python3 surroundings.py <lat> <lon> [--radius=250] [--cache=<dir>] [--out=<file.json>] [--offline]

Two sources, one answer:

  * Anywhere in the city, public data fetched in tiles: the ground from the USGS 3DEP
    1 m elevation model, and from NYC Open Data the building footprints with their
    roof heights, the planimetric roadbeds, sidewalks and medians, and the Parks tree
    points. Buildings are their footprints raised to the roof height; trees are points.
  * Around Exit 12N, the exit12n project's own survey where its data folder is found
    (EXIT12N_REPO, or an `exit12n` folder beside this project): its cleaned ground, the
    city's detailed building models and the trees measured from LiDAR, with crowns.
    The streets' surfaces still come from the tiles.

Tiles. The city is cut into fixed squares of about 500 m (0.0045 degrees of latitude
by 0.006 of longitude). To learn about a place, the whole squares within reach of it
are asked for, never a box around the place itself, so the services are told a block
and not a spot. Each square is fetched once and kept in the cache folder.

The answer is in metres east (x) and north (y) of an origin, by default the place
asked about, and metres up (z) in the elevation model's own datum (NAVD88):

  ground     {x0, y0, step, heights}: rows from south to north, as render_scene.py takes
  buildings  [{id, vertices, faces, ring?, baseZ?, topZ?}]: a mesh each; a footprint
             building also keeps its outline and heights
  surfaces   [{kind: roadbed|sidewalk|median, rings}]: outlines, the outer ring first
  trees      [{x, y, dbhIn, species, groundZ?, heightM?, crownRadiusM?}]
"""
import gzip
import io
import json
import math
import os
import ssl
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CACHE = HERE.parent / "data" / "_surroundings"
EXIT12N = Path(os.environ.get("EXIT12N_REPO", ROOT.parent / "exit12n"))

M_PER_DEG = 111_320.0                 # metres in a degree of latitude, as the exit12n project uses
TILE_LAT, TILE_LON = 0.0045, 0.006    # degrees: about 500 m each way at New York's latitude
DEM_SIZE = (668, 501)                 # pixels across and down a tile: about 0.76 m by 1 m
NYC = {"south": 40.45, "north": 40.95, "west": -74.3, "east": -73.65}
FEET = 1200 / 3937                    # a US survey foot in metres

DEM_SERVICE = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"
OPEN_DATA = "https://data.cityofnewyork.us/resource/{}"
FOOTPRINTS = "5zhs-2jue.geojson"
SURFACES = {"roadbed": "i36f-5ih7.geojson", "sidewalk": "52n9-sdep.geojson", "median": "ees7-4ufv.geojson"}
TREES = "hn5i-inap.json"
PAGE = 20000
USER_AGENT = "panorama-map/0.1"       # names no person and no project


class Outside(Exception):
    """The place is not in New York City, so there is nothing to read."""


# ---------- the frame ----------

def to_local(lat, lon, origin):
    """Degrees to metres east and north of the origin (lat, lon). Takes arrays."""
    return ((np.asarray(lon, float) - origin[1]) * M_PER_DEG * math.cos(math.radians(origin[0])),
            (np.asarray(lat, float) - origin[0]) * M_PER_DEG)


def to_degrees(x, y, origin):
    return (origin[0] + np.asarray(y, float) / M_PER_DEG,
            origin[1] + np.asarray(x, float) / (M_PER_DEG * math.cos(math.radians(origin[0]))))


# ---------- tiles ----------

def tile_of(lat, lon):
    return math.floor(lat / TILE_LAT), math.floor(lon / TILE_LON)


def tile_box(row, col):
    """(south, west, north, east) in degrees."""
    return (round(row * TILE_LAT, 6), round(col * TILE_LON, 6), round((row + 1) * TILE_LAT, 6), round((col + 1) * TILE_LON, 6))


def tiles_around(lat, lon, radius):
    """The tiles that come within `radius` metres of a place."""
    dlat, dlon = radius / M_PER_DEG, radius / (M_PER_DEG * math.cos(math.radians(lat)))
    (r0, c0), (r1, c1) = tile_of(lat - dlat, lon - dlon), tile_of(lat + dlat, lon + dlon)
    return [(r, c) for r in range(r0, r1 + 1) for c in range(c0, c1 + 1)]


def _context():
    """Certificates to check the services against: Python's own, plus the bundles that
    are usually present when Python's own list is empty (as it is on a fresh macOS install)."""
    ctx = ssl.create_default_context()
    try:
        import certifi
        ctx.load_verify_locations(certifi.where())
    except Exception:   # noqa: BLE001
        pass
    if Path("/etc/ssl/cert.pem").exists():
        ctx.load_verify_locations("/etc/ssl/cert.pem")
    return ctx


def _get(url, params=None, tries=5):
    full = url + ("?" + urllib.parse.urlencode(params) if params else "")
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(full, headers={"User-Agent": USER_AGENT}), timeout=180, context=_context()) as r:
                return r.read()
        except Exception:   # noqa: BLE001 - these services are often briefly busy
            if attempt == tries - 1:
                raise
            time.sleep(3 * 2 ** attempt)      # 3, 6, 12, 24 seconds


def _paged(dataset, where, extra=None):
    rows = []
    while True:
        page = json.loads(_get(OPEN_DATA.format(dataset), {"$where": where, "$order": ":id", "$limit": PAGE, "$offset": len(rows), **(extra or {})}))
        page = page["features"] if isinstance(page, dict) else page
        rows += page
        if len(page) < PAGE:
            return rows


def _rings(geometry):
    """A GeoJSON (Multi)Polygon as polygons, each a list of rings of [lon, lat], the closing point dropped."""
    if not geometry or geometry.get("type") not in ("Polygon", "MultiPolygon"):
        return []
    polys = geometry["coordinates"] if geometry["type"] == "MultiPolygon" else [geometry["coordinates"]]
    out = []
    for poly in polys:
        rings = [[[round(p[0], 7), round(p[1], 7)] for p in (ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring)] for ring in poly]
        if rings and len(rings[0]) >= 3:
            out.append(rings)
    return out


def _number(value):
    try:
        v = float(value)
        return v if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def fetch_tile(row, col):
    """One tile from the services: (what it holds in degrees, its ground heights, the box they cover)."""
    south, west, north, east = tile_box(row, col)
    info = json.loads(_get(DEM_SERVICE, {"bbox": f"{west},{south},{east},{north}", "bboxSR": 4326, "imageSR": 4326,
                                         "size": f"{DEM_SIZE[0]},{DEM_SIZE[1]}", "format": "tiff", "pixelType": "F32",
                                         "interpolation": "RS_BilinearInterpolation", "f": "json"}))
    if "href" not in info:
        raise RuntimeError(f"the elevation service gave no picture: {str(info)[:200]}")
    heights = np.asarray(Image.open(io.BytesIO(_get(info["href"]))), np.float32).copy()
    heights[heights < -1000] = np.nan      # the service's mark for "no data", as over water
    ext = info["extent"]                   # the service may cover a little more than was asked

    box = f"within_box(the_geom,{north},{west},{south},{east})"
    wkt = f"POLYGON(({west} {south},{east} {south},{east} {north},{west} {north},{west} {south}))"
    buildings = []
    for f in _paged(FOOTPRINTS, box):
        p = f.get("properties") or {}
        for rings in _rings(f.get("geometry")):
            buildings.append({"id": p.get("bin") or p.get("doitt_id"), "rings": rings,
                              "groundFt": _number(p.get("ground_elevation")), "roofFt": _number(p.get("height_roof"))})
    surfaces = []
    for kind, dataset in SURFACES.items():
        for f in _paged(dataset, f"intersects(the_geom,'{wkt}')"):
            for rings in _rings(f.get("geometry")):
                surfaces.append({"kind": kind, "id": (f.get("properties") or {}).get("source_id"), "rings": rings})
    trees = []
    for t in _paged(TREES, f"within_box(location,{north},{west},{south},{east})", {"$select": "dbh,genusspecies,tpstructure,location"}):
        at = (t.get("location") or {}).get("coordinates")
        if at and t.get("tpstructure") in (None, "Full"):      # stumps and empty pits are not trees
            trees.append({"lon": round(at[0], 7), "lat": round(at[1], 7), "dbhIn": _number(t.get("dbh")), "species": t.get("genusspecies")})
    meta = {"tile": [row, col], "box": [south, west, north, east],
            "heightsBox": [ext["ymin"], ext["xmin"], ext["ymax"], ext["xmax"]],
            "fetched": time.strftime("%Y-%m-%d"),
            "sources": {"ground": "USGS 3DEP 1 m bare earth (3DEPElevation ImageServer)",
                        "buildings": "NYC Open Data building footprints (5zhs-2jue)",
                        "surfaces": "NYC Open Data planimetrics: roadbed i36f-5ih7, sidewalk 52n9-sdep, median ees7-4ufv",
                        "trees": "NYC Parks tree points (hn5i-inap)"},
            "buildings": buildings, "surfaces": surfaces, "trees": trees}
    return meta, heights


def load_tile(row, col, cache=CACHE, offline=False, fetch=fetch_tile):
    """A tile from the cache, fetched first when it is not there. None when offline and not kept."""
    folder = Path(cache) / f"r{row}c{col}"
    if (folder / "tile.json.gz").exists() and (folder / "heights.npy").exists():
        return json.loads(gzip.open(folder / "tile.json.gz").read()), np.load(folder / "heights.npy")
    if offline:
        return None
    meta, heights = fetch(row, col)
    folder.mkdir(parents=True, exist_ok=True)
    # Written under other names first, so a tile cut short is never taken for a whole one.
    np.save(folder / "heights.tmp.npy", heights)
    (folder / "tile.tmp").write_bytes(gzip.compress(json.dumps(meta).encode()))
    (folder / "heights.tmp.npy").rename(folder / "heights.npy")
    (folder / "tile.tmp").rename(folder / "tile.json.gz")
    return meta, heights


# ---------- shapes ----------

def _sample(grid, box, lat, lon):
    """Heights at places in degrees from a north-first grid over box (south, west, north, east); NaN outside it."""
    h, w = grid.shape
    south, west, north, east = box
    r = (north - lat) / (north - south) * h - 0.5
    c = (lon - west) / (east - west) * w - 0.5
    inside = (r >= -0.5) & (r <= h - 0.5) & (c >= -0.5) & (c <= w - 0.5)
    r, c = np.clip(r, 0, h - 1), np.clip(c, 0, w - 1)
    r0, c0 = np.minimum(r.astype(int), h - 2), np.minimum(c.astype(int), w - 2)
    fr, fc = r - r0, c - c0
    z = (grid[r0, c0] * (1 - fr) * (1 - fc) + grid[r0, c0 + 1] * (1 - fr) * fc
         + grid[r0 + 1, c0] * fr * (1 - fc) + grid[r0 + 1, c0 + 1] * fr * fc)
    return np.where(inside, z, np.nan)


def _area(ring):
    return 0.5 * sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:] + ring[:1]))


def triangulate(ring):
    """A simple polygon's inside as triangles of its corners' numbers (ear clipping)."""
    idx = list(range(len(ring)))
    if _area(ring) < 0:
        idx.reverse()

    def turn(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    triangles, guard = [], 0
    while len(idx) > 3 and guard < 10 * len(ring):
        guard += 1
        for k in range(len(idx)):
            i, j, l = idx[k - 1], idx[k], idx[(k + 1) % len(idx)]
            a, b, c = ring[i], ring[j], ring[l]
            if turn(a, b, c) <= 1e-12:
                continue                                   # a reflex or flat corner is not an ear
            if any(turn(a, b, ring[m]) >= 0 and turn(b, c, ring[m]) >= 0 and turn(c, a, ring[m]) >= 0
                   for m in idx if m not in (i, j, l) and tuple(ring[m]) not in (tuple(a), tuple(b), tuple(c))):
                continue                                   # another corner lies inside it, or on its edge
            triangles.append((i, j, l))
            del idx[k]
            break
        else:
            del idx[0]                                     # a degenerate outline: give up on one corner
    if len(idx) == 3:
        triangles.append(tuple(idx))
    return triangles


def prism(ring, base, top):
    """A footprint raised from base to top as a mesh: walls all round and a roof."""
    n = len(ring)
    vertices = [[x, y, base] for x, y in ring] + [[x, y, top] for x, y in ring]
    faces = [[i, (i + 1) % n, n + (i + 1) % n, n + i] for i in range(n)]
    faces += [[n + a, n + b, n + c] for a, b, c in triangulate(ring)]
    return vertices, faces


# ---------- the two sources ----------

def _from_tiles(lat, lon, radius, origin, cache, offline, fetch):
    tiles, missing = [], []
    for row, col in tiles_around(lat, lon, radius):
        got = load_tile(row, col, cache, offline, fetch)
        (tiles if got else missing).append(got or [row, col])
    cx, cy = (float(v) for v in to_local(lat, lon, origin))
    n = int(2 * radius) + 1
    xs, ys = cx - radius + np.arange(n), cy - radius + np.arange(n)
    gx, gy = np.meshgrid(xs, ys)
    glat, glon = to_degrees(gx, gy, origin)
    heights = np.full(gx.shape, np.nan)
    for meta, grid in tiles:
        z = _sample(grid, meta["heightsBox"], glat, glon)
        heights = np.where(np.isnan(heights), z, heights)

    def ground_at(x, y):
        la, lo = to_degrees(np.asarray(x, float), np.asarray(y, float), origin)
        out = np.full(np.shape(la), np.nan)
        for meta, grid in tiles:
            out = np.where(np.isnan(out), _sample(grid, meta["heightsBox"], la, lo), out)
        return out

    def near(xy):
        return bool((np.hypot(xy[:, 0] - cx, xy[:, 1] - cy) <= radius).any()) or _holds(xy, cx, cy)

    buildings, surfaces, trees, seen = [], [], [], set()
    for meta, _ in tiles:
        for b in meta["buildings"]:
            outer = b["rings"][0]
            key = ("b", b["id"], len(outer), outer[0][0], outer[0][1])
            ring = np.column_stack(to_local([p[1] for p in outer], [p[0] for p in outer], origin))
            if key in seen or not near(ring):
                continue
            seen.add(key)
            under = ground_at(ring[:, 0], ring[:, 1])
            floor = float(np.nanmin(under)) if np.isfinite(under).any() else (b["groundFt"] or 0) * FEET
            # The city gives the roof's height above the building's own ground level.
            level = b["groundFt"] * FEET if b["groundFt"] is not None else float(np.nanmean(under)) if np.isfinite(under).any() else floor
            top = level + (b["roofFt"] if b["roofFt"] else 10) * FEET
            pts = [[round(float(x), 2), round(float(y), 2)] for x, y in ring]
            vertices, faces = prism(pts, round(floor - 1, 2), round(top, 2))      # a metre into the ground, so no gap shows on a slope
            buildings.append({"id": b["id"], "ring": pts, "baseZ": round(floor, 2), "topZ": round(top, 2),
                              "heightKnown": bool(b["roofFt"]), "vertices": vertices, "faces": faces})
        for s in meta["surfaces"]:
            key = ("s", s["kind"], s["id"], len(s["rings"][0]), s["rings"][0][0][0])
            rings = [np.column_stack(to_local([p[1] for p in ring], [p[0] for p in ring], origin)) for ring in s["rings"]]
            if key in seen or not near(rings[0]):
                continue
            seen.add(key)
            surfaces.append({"kind": s["kind"], "rings": [[[round(float(x), 2), round(float(y), 2)] for x, y in ring] for ring in rings]})
        for t in meta["trees"]:
            x, y = (float(v) for v in to_local(t["lat"], t["lon"], origin))
            if math.hypot(x - cx, y - cy) <= radius:
                trees.append({"x": round(x, 2), "y": round(y, 2), "dbhIn": t["dbhIn"], "species": t["species"]})
    return {"ground": {"x0": round(float(xs[0]), 3), "y0": round(float(ys[0]), 3), "step": 1.0, "heights": heights},
            "buildings": buildings, "surfaces": surfaces, "trees": trees,
            "tiles": [m["tile"] for m, _ in tiles], "missingTiles": missing,
            "sources": tiles[0][0]["sources"] if tiles else {}}


def _holds(ring, x, y):
    """Is the point inside the outline? For a big outline whose corners are all far away."""
    inside = False
    for (x1, y1), (x2, y2) in zip(ring, np.roll(ring, -1, axis=0)):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def _exit12n(lat, lon, radius, origin):
    """The exit12n survey around a place, or None when its data is not here or does not reach."""
    ground_dir, scan_dir = EXIT12N / "10-fetch-the-ground" / "data", EXIT12N / "15-scan-the-structures" / "data"
    try:
        meta = json.loads((ground_dir / "heights.json").read_text())
        west, south, east, north = meta["bbox"]
        dlat, dlon = radius / M_PER_DEG, radius / (M_PER_DEG * math.cos(math.radians(lat)))
        if not (south + dlat <= lat <= north - dlat and west + dlon <= lon <= east - dlon):
            return None                                    # the survey does not cover the whole reach
        q = meta["int16"]
        raw = np.frombuffer(gzip.decompress((ground_dir / (q["file"] + ".gz")).read_bytes()), "<i2").reshape(meta["height"], meta["width"])
        dem = np.where(raw == q["noData"], np.nan, raw * q["scale"] + q["offset"])
        home = (meta["origin"]["lat"], meta["origin"]["lon"])      # the survey's own origin
        bweb = json.loads((scan_dir / "buildings-web.json").read_text())
        braw = np.frombuffer(gzip.decompress((scan_dir / (bweb["file"] + ".gz")).read_bytes()), "<i2").reshape(-1, 3)
        tweb = json.loads((scan_dir / "trees-web.json").read_text())
        traw = np.frombuffer(gzip.decompress((scan_dir / (tweb["file"] + ".gz")).read_bytes()), "<i2").reshape(-1, len(tweb["fields"]))
    except (OSError, KeyError, ValueError):
        return None

    def rehome(x, y):
        """The survey's metres to this answer's."""
        return to_local(*to_degrees(x, y, home), origin)

    cx, cy = (float(v) for v in to_local(lat, lon, origin))
    n = int(2 * radius) + 1
    xs, ys = cx - radius + np.arange(n), cy - radius + np.arange(n)
    gx, gy = np.meshgrid(xs, ys)
    heights = _sample(dem, (south, west, north, east), *to_degrees(gx, gy, origin))

    buildings = []
    for k, (offset, count, _roof, ox, oy, oz, scale) in enumerate(bweb["spans"]):
        v = braw[offset:offset + count].astype(float) * scale + (ox, oy, oz)
        x, y = rehome(v[:, 0], v[:, 1])
        if not (np.hypot(x - cx, y - cy) <= radius).any():
            continue
        buildings.append({"id": f"exit12n-{k}", "vertices": np.column_stack([x, y, v[:, 2]]).round(2).tolist(),
                          "faces": [[i, i + 1, i + 2] for i in range(0, count - count % 3, 3)]})
    scales, fields, nodata = np.array(tweb["scales"]), tweb["fields"], tweb["noData"]
    trees = []
    for row in traw:
        t = {f: (None if v == nodata else float(v * s)) for f, v, s in zip(fields, row, scales)}
        x, y = (float(v) for v in rehome(t["x"], t["y"]))
        if math.hypot(x - cx, y - cy) > radius:
            continue
        species = tweb["species"][int(row[fields.index("species")])] if row[fields.index("species")] != nodata else None
        trees.append({"x": round(x, 2), "y": round(y, 2), "dbhIn": t["dbhIn"], "species": species,
                      "groundZ": t["groundZ"], "heightM": t["heightM"], "crownRadiusM": t["crownRadiusM"]})
    return {"ground": {"x0": round(float(xs[0]), 3), "y0": round(float(ys[0]), 3), "step": 1.0, "heights": heights}, "buildings": buildings, "trees": trees,
            "sources": {"ground": "exit12n survey: " + meta["sources"]["dem"] + ", cleaned",
                        "buildings": "exit12n survey: the city's LOD2 building models",
                        "trees": "exit12n survey: crowns from the 2021 LiDAR, with the Parks inventory"}}


# ---------- the answer ----------

def surroundings(lat, lon, radius=250, origin=None, cache=CACHE, offline=False, fetch=fetch_tile, survey=True):
    """What stands within `radius` metres of a place, in metres around `origin` (the place itself by default)."""
    if not (NYC["south"] <= lat <= NYC["north"] and NYC["west"] <= lon <= NYC["east"]):
        raise Outside("The place is outside New York City.")
    origin = tuple(origin) if origin else (lat, lon)
    out = _from_tiles(lat, lon, radius, origin, cache, offline, fetch)
    local = _exit12n(lat, lon, radius, origin) if survey else None
    out["source"] = "tiles"
    if local:
        out["source"] = "exit12n survey, with the streets' surfaces from tiles"
        out["sources"] = {**out["sources"], **local["sources"]}
        out.update(ground=local["ground"], buildings=local["buildings"], trees=local["trees"])
    # Gaps in the ground (water, or a tile that could not be had) take the lowest height known.
    h = np.asarray(out["ground"]["heights"], float)
    out["groundKnown"] = round(float(np.isfinite(h).mean()), 4)
    h = np.where(np.isfinite(h), h, np.nanmin(h) if np.isfinite(h).any() else 0.0)
    out["ground"]["heights"] = np.round(h, 2).tolist()
    out.update(origin={"lat": origin[0], "lon": origin[1]}, place={"lat": lat, "lon": lon}, radiusM=radius)
    return out


def height_at(found, x, y):
    """The ground's height at a place in the answer's metres."""
    g = found["ground"]
    rows = np.asarray(g["heights"], float)
    c = min(max((x - g["x0"]) / g["step"], 0), rows.shape[1] - 1.001)
    r = min(max((y - g["y0"]) / g["step"], 0), rows.shape[0] - 1.001)
    c0, r0 = int(c), int(r)
    fc, fr = c - c0, r - r0
    return float(rows[r0, c0] * (1 - fr) * (1 - fc) + rows[r0, c0 + 1] * (1 - fr) * fc + rows[r0 + 1, c0] * fr * (1 - fc) + rows[r0 + 1, c0 + 1] * fr * fc)


def scene_parts(found):
    """The answer's ground and buildings as render_scene.py's scene file takes them."""
    return {"ground": found["ground"], "buildings": [{"vertices": b["vertices"], "faces": b["faces"]} for b in found["buildings"]]}


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    options = dict(a[2:].split("=", 1) if "=" in a else (a[2:], "1") for a in sys.argv[1:] if a.startswith("--"))
    if len(args) != 2:
        sys.exit(__doc__.split("\n\n")[1])
    try:
        found = surroundings(float(args[0]), float(args[1]), radius=float(options.get("radius", 250)),
                             cache=options.get("cache", CACHE), offline="offline" in options)
    except Outside as e:
        sys.exit(str(e))
    if options.get("out"):
        Path(options["out"]).write_text(json.dumps(found))
    h = np.asarray(found["ground"]["heights"])
    kinds = {k: sum(1 for s in found["surfaces"] if s["kind"] == k) for k in SURFACES}
    print(f"source: {found['source']}; tiles {found['tiles']}" + (f"; missing {found['missingTiles']}" if found["missingTiles"] else ""))
    print(f"ground {h.shape[1]} x {h.shape[0]} m, {h.min():.1f} to {h.max():.1f} m up, {found['groundKnown']:.0%} known; "
          f"{len(found['buildings'])} buildings; surfaces {kinds}; {len(found['trees'])} trees", flush=True)


if __name__ == "__main__":
    main()
