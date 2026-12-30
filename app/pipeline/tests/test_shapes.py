"""Checks for shapes.py: the voted proposals as shapes in a panorama's frame. Run: python3 test_shapes.py"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import shapes

MODELS = Path(__file__).resolve().parents[2] / "models" / "furniture"


def drawn(objects=(), zones=()):
    return {"objects": list(objects), "zones": list(zones),
            "report": [{"id": "a", "typeId": "add-bench", "label": "Bench by the gate"}, {"id": "z", "typeId": "add-bike-lane", "label": None}]}


def test_model_box():
    w, d, h = shapes.model_box(MODELS / "bench.glb")
    assert 1.5 < w < 2.1 and 0.4 < d < 0.9 and 0.6 < h < 1.1, (w, d, h)


def test_outlines():
    square = [[0, 0, 0], [4, 0, 0], [4, 4, 0], [0, 4, 0]]
    rings = shapes.outlines(square, [[0, 1, 2], [0, 2, 3]])
    assert len(rings) == 1 and sorted(map(tuple, rings[0])) == sorted(map(tuple, square))   # the shared diagonal is not an edge
    # Two separate triangles give two rings.
    far = square + [[10, 0, 0], [12, 0, 0], [11, 2, 0]]
    assert len(shapes.outlines(far, [[0, 1, 2], [4, 5, 6]])) == 2


def test_frame():
    bench = {"id": "a:0", "of": "a", "model": "bench", "x": 100.0, "y": 210.0, "z": 5.0, "rotationDeg": 30, "scale": 2.0}
    eye = [100.0, 200.0, 6.5]
    # Looking north: something 10 m north is straight ahead, 1.5 m below the camera.
    o = shapes.build(drawn([bench]), {"headingDeg": 0}, eye, MODELS)["objects"][0]
    assert abs(o["x"]) < 0.01 and abs(o["z"] - 10) < 0.01 and abs(o["y"] + 1.5) < 0.01, o
    assert o["rot"] == 30 and o["name"] == "Bench by the gate" and o["colour"] == list(shapes.SEATING)
    assert abs(o["parts"][0]["w"] - 2 * shapes.model_box(MODELS / "bench.glb")[0]) < 0.02      # twice the model's size
    # Looking east: the same thing is 10 m to the left, and turned the other way round the picture.
    o = shapes.build(drawn([bench]), {"headingDeg": 90}, eye, MODELS)["objects"][0]
    assert abs(o["x"] + 10) < 0.01 and abs(o["z"]) < 0.01 and o["rot"] == 300, o
    # A picture tipped up 5 degrees shows it lower: further below the picture's level.
    o = shapes.build(drawn([bench]), {"headingDeg": 0, "pitchDeg": 5, "rollDeg": 0}, eye, MODELS)["objects"][0]
    assert o["y"] < -2.2 and abs(o["x"]) < 0.01, o


def test_tree_and_zone():
    tree = {"id": "t:0", "of": "t", "model": "city-tree", "x": 100.0, "y": 205.0, "z": 5.0, "widthM": 4.0}
    lane = {"id": "z", "vertices": [[98, 203, 5], [102, 203, 5], [102, 230, 5], [98, 230, 5]], "faces": [[0, 1, 2], [0, 2, 3]], "colour": [0.2, 0.7, 0.4]}
    gone = dict(lane, id="g", hatch=True, colour=[0, 0, 0])
    out = shapes.build(drawn([tree], [lane, gone]), {"headingDeg": 0}, [100.0, 200.0, 6.5], MODELS)
    trunk, crown = out["objects"][0]["parts"]
    assert trunk["w"] == 0.4 and crown["w"] == 4.0 and crown["y"] == trunk["h"] and out["objects"][0]["colour"] == list(shapes.GREENERY)
    z, g = out["zones"]
    assert z["name"] == "Add bike lane" and z["colour"] == [51, 178, 102] and not z["away"] and len(z["rings"][0]) == 4
    assert all(abs(p[1] + 1.5) < 0.01 and p[2] > 0 for p in z["rings"][0]) and g["away"]


def test_hidden_behind_a_hill():
    # Level ground at 5 m with a ridge 6 m high across it, 40 to 50 m north of the camera.
    heights = [[11.0 if 40 <= r <= 50 else 5.0 for _ in range(61)] for r in range(121)]
    found = {"ground": {"x0": 70.0, "y0": 200.0, "step": 1.0, "heights": heights}}
    eye = [100.0, 200.0, 6.5]
    near = {"id": "n:0", "of": "n", "model": "bench", "x": 100.0, "y": 220.0, "z": 5.0}
    behind = dict(near, id="b:0", of="b", y=280.0)
    lane = {"id": "z", "vertices": [[98, 203 + 2 * i, 11.05 if 40 <= 3 + 2 * i <= 50 else 5.05] for i in range(56)] + [[102, 203 + 2 * i, 11.05 if 40 <= 3 + 2 * i <= 50 else 5.05] for i in range(56)],
            "faces": [f for i in range(55) for f in ([i, 56 + i, 57 + i], [i, 57 + i, i + 1])], "colour": [0.2, 0.7, 0.4]}
    out = shapes.build(drawn([near, behind], [lane]), {"headingDeg": 0}, eye, MODELS, found)
    assert [o["id"] for o in out["objects"]] == ["n:0"]                 # the bench beyond the ridge is left out
    far = max(p[2] for r in out["zones"][0]["rings"] for p in r)
    assert 30 < far < 52, far                                           # the lane is drawn up to the ridge, not beyond
    plain = shapes.build(drawn([near, behind], [lane]), {"headingDeg": 0}, eye, MODELS)
    assert len(plain["objects"]) == 2 and max(p[2] for r in plain["zones"][0]["rings"] for p in r) > 100


def test_hidden_behind_a_building():
    found = {"ground": {"x0": 70.0, "y0": 190.0, "step": 1.0, "heights": [[5.0] * 61 for _ in range(131)]},
             # A wall 20 m wide and 10 m tall, 30 m north of the camera.
             "buildings": [{"id": "w", "vertices": [[90, 230, 5], [110, 230, 5], [110, 230, 15], [90, 230, 15]], "faces": [[0, 1, 2], [0, 2, 3]]}]}
    eye = [100.0, 200.0, 6.5]
    behind = {"id": "b:0", "of": "b", "model": "bench", "x": 100.0, "y": 260.0, "z": 5.0}
    beside = dict(behind, id="s:0", of="s", x=125.0)
    front = dict(behind, id="f:0", of="f", y=215.0)
    out = shapes.build(drawn([behind, beside, front]), {"headingDeg": 0}, eye, MODELS, found)
    assert sorted(o["id"] for o in out["objects"]) == ["f:0", "s:0"]
    # A canopy over the camera's head hides nothing.
    found["buildings"].append({"id": "c", "vertices": [[95, 195, 9], [105, 195, 9], [105, 205, 9], [95, 205, 9], [95, 205, 5], [105, 205, 5]],
                               "faces": [[0, 1, 2], [0, 2, 3], [3, 2, 5], [3, 5, 4]]})
    out = shapes.build(drawn([front]), {"headingDeg": 0}, eye, MODELS, found)
    assert [o["id"] for o in out["objects"]] == ["f:0"]


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
    print("all passed")
