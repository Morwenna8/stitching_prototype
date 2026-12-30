"""Checks for how match.py picks a join's control points. Run: python3 test_match.py"""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import match as M


def points(n, y0, y1, rng, x0=3000, x1=4000):
    xa = rng.uniform(x0, x1, n)
    y = rng.uniform(y0, y1, n)
    return np.column_stack([xa, y, xa - 2800, y])


def test_spread_is_even():
    rng = np.random.default_rng(1)
    # 2000 matches packed into one tenth of the height, 60 over the rest.
    pts = np.vstack([points(2000, 1400, 1700, rng), points(60, 0, 3000, rng)])
    got = M.spread(pts, M.MAX_POINTS)
    assert len(got) == M.MAX_POINTS
    packed = ((got[:, 1] >= 1400) & (got[:, 1] <= 1700)).sum()
    assert packed <= 8, packed                    # by rank alone it would be about 38
    rows = np.unique((got[:, 1] / 300).astype(int))
    assert len(rows) >= 9, rows                   # nearly every tenth of the height has a point
    assert {tuple(r) for r in got} <= {tuple(r) for r in pts}


def test_spread_keeps_small_sets():
    pts = points(12, 0, 3000, np.random.default_rng(2))
    assert np.array_equal(M.spread(pts, M.MAX_POINTS), pts)


def test_spread_takes_the_distant_first():
    rng = np.random.default_rng(3)
    pts = points(800, 0, 3000, rng)
    near = rng.uniform(0, 1, 800)
    got = M.spread(pts, M.MAX_POINTS, near)
    index = {tuple(r): i for i, r in enumerate(pts)}
    assert near[[index[tuple(r)] for r in got]].mean() < 0.2


def test_far_only():
    rng = np.random.default_rng(4)
    # Distant matches over the whole height, near ones (a fence) low down.
    pts = np.vstack([points(100, 0, 3000, rng), points(300, 2000, 3000, rng)])
    near = np.concatenate([np.full(100, 0.1), np.full(300, 0.9)])
    keep, limit = M.far_only(pts, near)
    assert limit == M.NEAR_LIMITS[0] and keep.sum() == 100 and not keep[100:].any()
    # Distant matches only in a thin band at the top: the near ones are needed to hold
    # the join along its height, so everything is kept.
    pts = np.vstack([points(100, 0, 400, rng), points(300, 400, 3000, rng)])
    keep, limit = M.far_only(pts, near)
    assert limit is None and keep.all()
    # Too few distant matches to rely on.
    pts = np.vstack([points(10, 0, 3000, rng), points(300, 0, 3000, rng)])
    keep, limit = M.far_only(pts, np.concatenate([np.full(10, 0.1), np.full(300, 0.9)]))
    assert limit is None and keep.all()
    # Middling: the strict limit fails, a looser one passes.
    pts = points(200, 0, 3000, rng)
    keep, limit = M.far_only(pts, np.where(np.arange(200) < 150, 0.35, 0.9))
    assert limit == 0.4 and keep.sum() == 150


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
    print("all passed")
