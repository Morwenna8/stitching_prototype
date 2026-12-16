"""Checks of surroundings.py that ask no service anything: the tiles are made up here.
Run: python3 app/pipeline/tests/test_surroundings.py    (add --live to also fetch one real tile)"""
import math
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import surroundings as s

PLACE = (40.7005, -73.9995)       # well inside one tile, so 100 m of reach stays in it
calls = []


def degrees(x, y, origin=PLACE):
    lat, lon = s.to_degrees(x, y, origin)
    return [round(float(lon), 7), round(float(lat), 7)]


def fake_tile(row, col):
    """A tile whose ground rises 1 m for every 10 m north of PLACE, with one L-shaped
    building, one stretch of roadbed and two trees (one a stump)."""
    calls.append((row, col))
    south, west, north, east = s.tile_box(row, col)
    h, w = 501, 668
    lat = north - (np.arange(h) + 0.5) / h * (north - south)
    heights = np.repeat(((lat - PLACE[0]) * s.M_PER_DEG / 10)[:, None], w, axis=1).astype(np.float32)
    L = [(10, 10), (30, 10), (30, 20), (20, 20), (20, 30), (10, 30)]
    meta = {"tile": [row, col], "box": [south, west, north, east], "heightsBox": [south, west, north, east], "fetched": "2026-01-01",
            "sources": {"ground": "made up"},
            "buildings": [{"id": "B1", "rings": [[degrees(x, y) for x, y in L]], "groundFt": 2 / s.FEET, "roofFt": 12 / s.FEET}],
            "surfaces": [{"kind": "roadbed", "id": "R1", "rings": [[degrees(x, y) for x, y in [(-50, -5), (50, -5), (50, 5), (-50, 5)]]]}],
            "trees": [{"lon": degrees(5, 5)[0], "lat": degrees(5, 5)[1], "dbhIn": 12.0, "species": "Quercus - oak"}]}
    return meta, heights


def read(radius=100, **kw):
    return s.surroundings(*PLACE, radius=radius, fetch=fake_tile, survey=False, **kw)


def test_tiles_are_fixed_squares_of_about_500_m():
    row, col = s.tile_of(*PLACE)
    south, west, north, east = s.tile_box(row, col)
    assert south <= PLACE[0] < north and west <= PLACE[1] < east
    assert 495 < (north - south) * s.M_PER_DEG < 505
    assert 495 < (east - west) * s.M_PER_DEG * math.cos(math.radians(PLACE[0])) < 512
    # Two places in the same square ask for the same square: the request does not give the spot away.
    assert s.tile_of(PLACE[0] + 0.001, PLACE[1] + 0.001) == (row, col)


def test_reach_decides_how_many_tiles():
    assert len(s.tiles_around(*PLACE, 100)) == 1
    assert len(s.tiles_around(*PLACE, 400)) >= 4


def test_ear_clipping_covers_an_l_shape_exactly():
    L = [(0, 0), (20, 0), (20, 10), (10, 10), (10, 20), (0, 20)]
    for ring in (L, L[::-1]):                                  # either way round
        tris = s.triangulate(ring)
        area = sum(abs(s._area([ring[a], ring[b], ring[c]])) for a, b, c in tris)
        assert len(tris) == 4 and abs(area - 300) < 1e-9, (tris, area)


def test_a_prism_has_walls_and_a_roof():
    vertices, faces = s.prism([(0, 0), (4, 0), (4, 3), (0, 3)], 1.0, 9.0)
    assert len(vertices) == 8 and len(faces) == 4 + 2
    assert {v[2] for v in vertices} == {1.0, 9.0}


def test_the_answer_is_in_metres_around_the_place():
    with tempfile.TemporaryDirectory() as cache:
        found = read(cache=cache)
    g = found["ground"]
    assert (g["x0"], g["y0"], g["step"]) == (-100.0, -100.0, 1.0) and len(g["heights"]) == 201 and len(g["heights"][0]) == 201
    assert abs(s.height_at(found, 0, 0)) < 0.06 and abs(s.height_at(found, 0, 50) - 5) < 0.06 and abs(s.height_at(found, 30, -50) + 5) < 0.06
    assert found["groundKnown"] == 1.0 and found["source"] == "tiles"
    (b,) = found["buildings"]
    assert all(abs(p[0] - q[0]) < 0.02 and abs(p[1] - q[1]) < 0.02 for p, q in zip(b["ring"], [(10, 10), (30, 10), (30, 20), (20, 20), (20, 30), (10, 30)]))
    assert abs(b["baseZ"] - 1.0) < 0.06          # the lowest ground under it (its south edge, 10 m north)
    assert abs(b["topZ"] - 14.0) < 0.02          # its own ground level, 2 m, and 12 m of building
    assert min(v[2] for v in b["vertices"]) < b["baseZ"] and max(v[2] for v in b["vertices"]) == b["topZ"]
    (road,) = found["surfaces"]
    assert road["kind"] == "roadbed" and len(road["rings"][0]) == 4
    assert found["trees"] == [{"x": 5.0, "y": 5.0, "dbhIn": 12.0, "species": "Quercus - oak"}]
    parts = s.scene_parts(found)
    assert set(parts) == {"ground", "buildings"} and set(parts["buildings"][0]) == {"vertices", "faces"}


def test_another_origin_moves_everything_together():
    origin = (PLACE[0] - 100 / s.M_PER_DEG, PLACE[1])           # 100 m south of the place
    with tempfile.TemporaryDirectory() as cache:
        found = read(cache=cache, origin=origin)
    assert found["ground"]["y0"] == 0.0 and abs(found["trees"][0]["y"] - 105) < 0.02
    assert abs(s.height_at(found, 0, 100)) < 0.06


def test_a_tile_is_fetched_once_and_then_kept():
    with tempfile.TemporaryDirectory() as cache:
        calls.clear()
        first = read(cache=cache)
        again = read(cache=cache, offline=True)
        assert len(calls) == 1 and again["ground"] == first["ground"] and again["buildings"] == first["buildings"]


def test_things_on_two_tiles_are_counted_once():
    with tempfile.TemporaryDirectory() as cache:
        found = read(radius=400, cache=cache)       # the made-up building and road come back from every tile
    assert len(found["tiles"]) >= 4 and len(found["buildings"]) == 1 and len(found["surfaces"]) == 1


def test_offline_without_the_tile_says_what_is_missing():
    with tempfile.TemporaryDirectory() as cache:
        found = read(cache=cache, offline=True)
    assert found["missingTiles"] == [list(s.tile_of(*PLACE))] and found["groundKnown"] == 0.0 and found["buildings"] == []


def test_outside_the_city_is_refused():
    try:
        s.surroundings(38.55, -121.77, fetch=fake_tile)
    except s.Outside:
        return
    raise AssertionError("a place in California was read")


def live_one_real_tile():
    """Not run by default: asks USGS and NYC Open Data for the tile at Grand Army Plaza, Brooklyn."""
    with tempfile.TemporaryDirectory() as cache:
        found = s.surroundings(40.6740, -73.9700, radius=100, cache=cache, survey=False)
    h = np.asarray(found["ground"]["heights"])
    assert found["groundKnown"] > 0.99 and 20 < h.mean() < 60, h.mean()
    assert found["surfaces"] and any(x["kind"] == "roadbed" for x in found["surfaces"])


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    if "--live" in sys.argv:
        tests.append(("live_one_real_tile", live_one_real_tile))
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print("PASS ", name)
        except Exception as e:   # noqa: BLE001
            failed += 1
            print("FAIL ", name, "->", repr(e)[:300])
    print(f"{len(tests) - failed} of {len(tests)} passed")
    sys.exit(1 if failed else 0)
