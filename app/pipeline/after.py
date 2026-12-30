"""Work out the voted proposals as a panorama sees them.

Usage: python3 after.py <pano.jpg> <pose.json> <out_dir> --votes=<file or API address>
                        [--render] [--blender=<path>] [--models=<dir>] [--work=<dir>] [--offline]
                        [--width=<px>] [--depth=<depth model.onnx>]

Steps, each printed as `stage <name>` as it starts:
  1. Finding its place: when the photos do not say which way the camera pointed, the
     heading is looked for in the skyline (skyline.py, needs --depth). Then the
     surroundings about the rough pose (surroundings.py), and the pose fitted to them
     (fit.py). pose.json is rewritten with the answer. A pose that is not accepted stops
     here: nothing is drawn on a panorama whose place is not known. The exception is a
     heading a person gave by marking a landmark (`headingFrom: "tap"`): the fit may
     improve it, but when the fit is refused the person's heading stands and the
     panorama is linked on their word (`from: "tap"`, no measured error).
  2. Reading the votes: the map's submissions, tallied (proposals.py).
  3. Drawing proposals: what is voted in or away becomes shapes in the panorama's own
     frame (shapes.py), which the viewer draws over the photo in the same way as the
     objects people place. With --render, Blender also renders them as the panorama's
     camera sees them, hidden where the ground or a building stands in front
     (render_scene.py), and the result is laid over the panorama (composite.py).

Writes into out_dir:
  proposals.json  the shapes: boxes and ground outlines, in metres from the camera
  after.json      what was drawn, from which votes, and when. No positions.
  after.jpg       with --render only: the panorama with the proposals rendered on it
When nothing voted in or away is in view, only after.json is written, and it says so.

Exit codes: 0 done (see after.json's `drawn`), 3 the pose was not accepted or there is
no survey here, 4 the votes could not be read, 1 anything else.
"""
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import composite
import fit as fitting
import proposals
import shapes
import surroundings as S
import tilt

from PIL import Image

Image.MAX_IMAGE_PIXELS = None
BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender"
MODELS = HERE.parent / "models" / "furniture"
MAX_WIDTH = 6000          # pixels across the drawn layer; it is stretched to the panorama's size
REACH = 150.0             # metres from the camera that proposals are drawn


def stage(name):
    print("stage", name, flush=True)


def sun_of(pose):
    sun = (pose.get("checks") or {}).get("sun") or {}
    if sun.get("up") and sun.get("headingDeg") is not None and sun.get("heightDeg", 0) > 2:
        return {"azimuthDeg": sun["headingDeg"], "elevationDeg": sun["heightDeg"], "strength": 2.5}
    return None


def scene_for(pose, found, drawn, pano_size, environment=None, width=MAX_WIDTH):
    """render_scene.py's scene file for a fitted pose and what the votes put in view."""
    origin = (found["origin"]["lat"], found["origin"]["lon"]) if isinstance(found["origin"], dict) else tuple(found["origin"])
    x, y = (float(v) for v in S.to_local(pose["position"]["lat"], pose["position"]["lon"], origin))
    w = min(width, pano_size[0])
    light = {"environment": str(environment), "environmentStrength": 1.0} if environment else {"sky": [0.55, 0.7, 1.0]}
    sun = sun_of(pose)
    if sun:
        light["sun"] = sun
    return {"size": [w, max(2, round(w * pano_size[1] / pano_size[0]))], "window": pose["window"],
            "camera": {"eye": [x, y, S.height_at(found, x, y) + pose["eyeAboveGroundM"]], "headingDeg": pose["headingDeg"],
                       "pitchDeg": pose.get("pitchDeg") or 0, "rollDeg": pose.get("rollDeg") or 0},
            "light": light, **S.scene_parts(found), "objects": drawn["objects"], "zones": drawn["zones"], "samples": 48}


def run(pano_path, pose_path, out_dir, votes, blender=BLENDER, models=MODELS, work=None, offline=False, width=MAX_WIDTH, depth=None, render=False):
    pano_path, pose_path, out_dir = Path(pano_path), Path(pose_path), Path(out_dir)
    pose = json.loads(pose_path.read_text())
    started = time.time()
    stage("Finding its place")
    if pose.get("status") == "unlinked" and pose.get("position") and pose.get("why") in ("no-heading", "headings-disagree") and depth and Path(depth).exists():
        import onnxruntime
        import skyline
        pose = skyline.solve(pano_path, pose, onnxruntime.InferenceSession(str(depth), providers=["CPUExecutionProvider"]), offline=offline)
        pose_path.write_text(json.dumps(pose, indent=1))
    if pose.get("status") not in ("approximate", "linked"):
        print("not linked:", pose.get("why"))
        return 3

    def on_their_word(p):
        """A heading a person marked stands when the survey cannot confirm it."""
        if p["status"] != "linked" and p.get("headingFrom") == "tap":
            p.update(status="linked", why=None)
            p["from"] = "tap"
        return p

    origin = proposals.EXIT12N_ORIGIN
    place = pose["position"]
    try:
        if pose["status"] == "approximate":
            pose = on_their_word(fitting.fit(pano_path, pose, S.surroundings(place["lat"], place["lon"], origin=origin, offline=offline, survey=False)))
            pose_path.write_text(json.dumps(pose, indent=1))
        if pose["status"] != "linked":
            print("pose not accepted:", pose.get("why"))
            return 3
        found = S.surroundings(pose["position"]["lat"], pose["position"]["lon"], origin=origin, offline=offline)
        # How the picture leans, from where the marked landmarks sit above or below its horizon.
        pose = tilt.solve(pose, found, origin)
        pose_path.write_text(json.dumps(pose, indent=1))
    except S.Outside:
        pose["why"] = "fit-no-survey-here"
        pose.setdefault("checks", {})["fit"] = {"accepted": False, "why": "no-survey-here"}
        pose_path.write_text(json.dumps(on_their_word(pose), indent=1))
        print("no survey here")
        return 3

    stage("Reading the votes")
    try:
        subs = proposals.read_submissions(votes)
    except proposals.VotesUnavailable as e:
        print(str(e))
        return 4
    eye = tuple(float(v) for v in S.to_local(pose["position"]["lat"], pose["position"]["lon"], origin))
    drawn = proposals.build(subs, found, eye, reach=min(REACH, found["radiusM"]))
    note = {"drawnAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "tally": drawn["tally"],
            "objects": len(drawn["objects"]), "zones": len(drawn["zones"]), "report": drawn["report"],
            "votesFrom": "the votes API" if str(votes).startswith("http") else "a saved copy of the votes"}
    out_dir.mkdir(parents=True, exist_ok=True)
    after = out_dir / "after.jpg"
    if not drawn["objects"] and not drawn["zones"]:
        after.unlink(missing_ok=True)
        (out_dir / "proposals.json").unlink(missing_ok=True)
        (out_dir / "after.json").write_text(json.dumps({**note, "drawn": False, "why": "nothing-in-view"}, indent=1))
        print("nothing voted in or away is in view")
        return 0

    stage("Drawing proposals")
    camera = [eye[0], eye[1], S.height_at(found, eye[0], eye[1]) + pose["eyeAboveGroundM"]]
    (out_dir / "proposals.json").write_text(json.dumps(shapes.build(drawn, pose, camera, models, found), separators=(",", ":")))
    if not render:
        after.unlink(missing_ok=True)
        (out_dir / "after.json").write_text(json.dumps({**note, "drawn": True, "shapes": True, "seconds": round(time.time() - started, 1)}, indent=1))
        print("drawn as shapes", f"{len(drawn['objects'])} objects {len(drawn['zones'])} zones")
        return 0
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        tmp = Path(tmp)
        pano = Image.open(pano_path).convert("RGB")
        window = pose["window"]
        composite.environment(pano, window["haov"], window["vaov"], window["voffset"]).save(tmp / "environment.png")
        (tmp / "scene.json").write_text(json.dumps(scene_for(pose, found, drawn, pano.size, tmp / "environment.png", width)))
        done = subprocess.run([str(blender), "-b", "--factory-startup", "--python", str(HERE / "render_scene.py"), "--",
                               str(tmp / "scene.json"), str(models), "layer", str(tmp / "layer.png")],
                              capture_output=True, text=True, timeout=30 * 60)
        if done.returncode != 0 or not (tmp / "layer.png").exists():
            print("Blender could not draw the proposals:", (done.stdout + done.stderr).strip().splitlines()[-1:] or "")
            return 1
        layer = Image.open(tmp / "layer.png")
        seen = layer.getchannel("A").getbbox() is not None
        if seen:
            composite.over(pano, layer).save(tmp / "after.jpg", quality=90)
            (tmp / "after.jpg").replace(after)
        else:
            after.unlink(missing_ok=True)
    (out_dir / "after.json").write_text(json.dumps({**note, "drawn": True, "shapes": True, "rendered": seen, "seconds": round(time.time() - started, 1)}, indent=1))
    print("drawn" if seen else "everything voted in or away is hidden from here", f"{len(drawn['objects'])} objects {len(drawn['zones'])} zones")
    return 0


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    options = dict(a[2:].split("=", 1) if "=" in a else (a[2:], "1") for a in sys.argv[1:] if a.startswith("--"))
    if len(args) != 3 or "votes" not in options:
        sys.exit(__doc__.split("\n\n")[1])
    sys.exit(run(*args, options["votes"], blender=options.get("blender", BLENDER), models=options.get("models", MODELS),
                 work=options.get("work"), offline="offline" in options, width=int(options.get("width", MAX_WIDTH)), depth=options.get("depth"),
                 render="render" in options))


if __name__ == "__main__":
    main()
