"""Checks of proposals.py on made-up votes and made-up ground. Run: python3 app/pipeline/tests/test_proposals.py"""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import proposals as p


def ground(slope=0.0, half=100):
    """Ground 2*half metres square about (0, 0), rising `slope` metres for every metre north."""
    n = 2 * half + 1
    return {"radiusM": half, "ground": {"x0": -half, "y0": -half, "step": 1.0, "heights": [[slope * (j - half)] * n for j in range(n)]}}


def votes(up, down=0):
    return [{"voterId": f"u{i}", "dir": 1} for i in range(up)] + [{"voterId": f"d{i}", "dir": -1} for i in range(down)]


def drawing(id, type_id, x, y, kind="point", width=2.0, up=1, down=0, **more):
    return {"id": id, "typeId": type_id, "kind": kind, "widthM": width, "shape": "square", "color": "#336699",
            "coords": [[x, y, 0]] if kind == "point" else more.pop("coords"), "votes": votes(up, down), "createdAt": len(id), **more}


def made_up_votes(cx=0.0, cy=0.0):
    """A little of everything, about a centre: used here and by the after test."""
    return [
        drawing("bench1", "add-bench", cx + 4, cy + 8, width=1.8, up=3, rotationDeg=200),
        drawing("lawn1", "lawn", cx - 10, cy + 18, width=12, up=2, down=1),
        drawing("picnic1", "picnic-area", cx - 10, cy + 18, width=8, up=2),
        drawing("court1", "basketball-court", cx + 25, cy + 30, width=20, up=4, rotationDeg=30),
        drawing("path1", "add-a-path", 0, 0, kind="line", width=2.0, up=2, coords=[[cx - 30, cy + 6, 0], [cx, cy + 10, 0], [cx + 30, cy + 6, 0]]),
        drawing("trees1", "add-tree-lined-street", 0, 0, kind="line", width=1.5, up=2, coords=[[cx - 30, cy + 12, 0], [cx + 30, cy + 12, 0]]),
        drawing("tree1", "add-tree", cx - 4, cy + 14, width=6, up=1),
        drawing("art1", "public-art", cx + 8, cy + 16, width=4, up=1),
        drawing("down1", "food-truck", cx, cy + 20, width=7, up=1, down=3),          # voted down
        drawing("level1", "add-bench", cx + 2, cy + 20, width=1.8, up=1, down=1),    # no lead
        drawing("gone1", "remove-road", 0, 0, kind="line", width=8, up=3,
                coords=[[cx - 40, cy + 25, 0], [cx + 40, cy + 25, 0]],
                existing={"kind": "road", "id": "road:1:0", "footprint": {"x": cx, "y": cy + 25, "radiusM": 4, "path": [[cx - 40, cy + 25], [cx + 40, cy + 25]]}}),
        drawing("kept1", "remove-tree", cx + 12, cy + 4, up=1, down=2,
                existing={"kind": "tree", "id": "tree:9", "footprint": {"x": cx + 12, "y": cy + 4, "radiusM": 3}}),
    ]


def test_the_tally_sorts_by_the_lead():
    t = p.tally(made_up_votes())
    assert {k: len(v) for k, v in t.items()} == {"voted_in": 8, "voted_down": 1, "voted_away": 1, "kept": 1, "no_lead": 1}


def test_copies_on_one_spot_are_one_item_with_the_best_copys_votes():
    subs = [drawing("a", "add-bench", 0, 0, up=1), drawing("bb", "add-bench", 3, 0, up=4, down=1), drawing("ccc", "add-bench", 30, 0, up=1)]
    t = p.tally(subs)
    assert len(t["voted_in"]) == 2
    joined = next(i for i in t["voted_in"] if len(i["ids"]) == 2)
    assert (joined["up"], joined["down"], joined["main"]["id"]) == (4, 1, "bb")


def test_only_what_is_voted_in_or_away_is_drawn():
    out = p.build(made_up_votes(), ground(), (0, 0))
    drawn = {r["id"]: r["drawnAs"] for r in out["report"]}
    assert drawn == {"gone1": "hatched", "bench1": "model", "lawn1": "surface", "picnic1": "arrangement", "court1": "court",
                     "path1": "strip", "trees1": "trees along a line", "tree1": "model", "art1": "simplified"}, drawn
    assert not any(o["of"] in ("down1", "level1") for o in out["objects"])


def test_a_model_stands_where_it_was_drawn_and_turned():
    out = p.build(made_up_votes(), ground(slope=0.1), (0, 0))
    bench = next(o for o in out["objects"] if o["of"] == "bench1")
    assert (bench["model"], bench["x"], bench["y"], bench["rotationDeg"], bench["scale"]) == ("bench", 4, 8, 200, 1.0)
    assert abs(bench["z"] - 0.8) < 1e-6                                   # on the slope, at its own feet
    tree = next(o for o in out["objects"] if o["of"] == "tree1")
    assert tree["model"] == "city-tree" and tree["widthM"] == 6
    assert sum(1 for o in out["objects"] if o["of"] == "trees1") == 9     # every 8 m along 60 m, both ends


def test_an_arrangement_grows_by_having_more():
    small = p.arrangement("picnic-area", 4)
    large = p.arrangement("picnic-area", 16)
    assert [m for m, *_ in small].count("picnic-table") == 1 and [m for m, *_ in large].count("picnic-table") == 4
    assert all(abs(e) <= 8 and abs(n) <= 8 for _, e, n, *_ in large)       # inside the drawing


def test_a_draped_surface_follows_the_ground():
    out = p.build([drawing("lawn1", "lawn", 0, 0, width=20, up=1)], ground(slope=0.1), (0, 0))
    (zone,) = out["zones"]
    v = np.array(zone["vertices"])
    assert np.abs(v[:, 2] - (0.1 * v[:, 1] + p.LIFT)).max() < 1e-3       # 5 cm over the ground everywhere
    assert v[:, 0].min() == -10 and v[:, 0].max() == 10 and zone["colour"] == p.rgb(p.PAVING["lawn"])
    area = sum(0.5 * abs((v[b, 0] - v[a, 0]) * (v[c, 1] - v[a, 1]) - (v[b, 1] - v[a, 1]) * (v[c, 0] - v[a, 0])) for a, b, c in zone["faces"])
    assert abs(area - 400) < 0.5, area


def test_a_court_is_level_with_a_skirt_down_the_slope():
    out = p.build([drawing("c", "basketball-court", 0, 0, width=20, up=1)], ground(slope=0.1), (0, 0))
    (zone,) = out["zones"]
    v = np.array(zone["vertices"])
    top = v[:, 2].max()
    assert abs(top - p.LIFT) < 0.05                                       # the median ground under it
    assert v[:, 2].min() < -0.5                                           # the skirt reaches the lower ground
    assert abs(np.ptp(v[:, 1]) - 20 * 16.5 / 28) < 1e-3                   # as deep as a court is for its length


def test_what_is_voted_away_is_hatched_and_lies_under_what_replaces_it():
    out = p.build(made_up_votes() + [drawing("meadow1", "pollinator-meadow", 0, 25, width=10, up=2)], ground(), (0, 0))
    hatch = next(z for z in out["zones"] if z["id"] == "gone1")
    meadow = next(z for z in out["zones"] if z["id"] == "meadow1")
    assert hatch.get("hatch") and not meadow.get("hatch")
    assert max(v[2] for v in hatch["vertices"]) < min(v[2] for v in meadow["vertices"])
    assert out["zones"].index(hatch) < out["zones"].index(meadow)
    assert not any(z["id"] == "kept1" for z in out["zones"])              # voted to keep: nothing drawn


def test_only_what_is_within_reach_is_drawn():
    far = [drawing("far", "add-bench", 500, 500, up=1), drawing("near", "add-bench", 5, 5, up=1)]
    out = p.build(far, ground(), (0, 0), reach=60)
    assert [o["of"] for o in out["objects"]] == ["near"]


def test_votes_that_cannot_be_read_say_so():
    try:
        p.read_submissions("/nonexistent/votes.json")
    except p.VotesUnavailable as e:
        assert "could not be read" in str(e)
        return
    raise AssertionError("no error")


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print("PASS ", name)
        except Exception as e:   # noqa: BLE001
            failed += 1
            print("FAIL ", name, "->", repr(e)[:400])
    print(f"{len(tests) - failed} of {len(tests)} passed")
    sys.exit(1 if failed else 0)
