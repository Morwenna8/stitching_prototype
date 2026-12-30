"""Draw a scene's proposals as a panorama picture, with Blender. Runs inside Blender:

  Blender -b --factory-startup --python render_scene.py -- <scene.json> <models_dir> <mode> <out.png>

The scene file says where the camera stands, what the place is like (the ground and
the buildings) and what is proposed (objects, each a model from <models_dir>). Nothing
else is read, so the same file always gives the same picture.

Modes:
  layer     what the proposals add: the objects and the shadows they cast, on a
            transparent picture to lay over the real panorama (composite.py). The
            ground and the buildings are not drawn, but they hide whatever stands
            behind them and the ground takes the shadows.
  ids       each object in its own flat colour on a transparent picture, hidden where
            the place hides it: which proposal is at a place in the picture. Also
            writes <out.png>.json, each object's colour and its corner points.
  photo     the place alone, drawn: a stand-in photo for tests.
  truth     the place and the proposals drawn together: what `layer` laid over
            `photo` should look like, for tests.
  backdrop  the light's own picture with nothing in front of it, for tests.

The scene file, in metres east (x), north (y) and up (z) of any origin:
  size      [width, height] of the picture in pixels
  window    the part of the sphere the picture covers, as the stitcher records it:
            {haov, vaov, voffset} in degrees (left out: the whole sphere)
  camera    {eye: [x, y, z], headingDeg, pitchDeg, rollDeg}: the heading of the picture's middle,
            clockwise from north, and how the picture leans (left out: level).
  light     {sky: [r, g, b]} a plain sky, or {environment: <file>} a whole-sphere
            picture (2:1, its middle at the camera's heading; composite.py makes one
            from a panorama), and optionally {sun: {azimuthDeg, elevationDeg, strength}}
  ground    {x0, y0, step, heights}: rows of heights from south to north, each from
            west to east, the first at (x0, y0)
  buildings [{vertices: [[x, y, z], ...], faces: [[i, j, k, ...], ...]}, ...]
  objects   [{id, model, x, y, z?, rotationDeg?, scale?, widthM?, heightM?}, ...]: the
            model stands with its base's centre at (x, y), on the ground unless z is
            given, turned clockwise from north. widthM or heightM sizes a model that
            is not in metres already: it is centred, stood on its base and scaled so
            its wider side, or its height, is that many metres.
  zones     [{id, vertices, faces, colour: [r, g, b], hatch?}, ...]: surfaces the votes
            ask for (a lawn, a path), as meshes already laid on the ground, in a flat
            colour (0 to 1, as on screen). hatch: dark stripes with the photo showing
            between them, for something voted away.
  samples   rays per pixel (left out: 64)
"""
import json
import math
import sys
from pathlib import Path

import bpy

# Colours for the ids picture, as they come out on screen: every mix of five levels of
# red, green and blue but black, the strongest first, so 124 things can be told apart.
LEVELS = (1.0, 0.0, 0.5, 0.25, 0.75)
ID_COLOURS = [(r, g, b) for r in LEVELS for g in LEVELS for b in LEVELS if (r, g, b) != (0.0, 0.0, 0.0)]


def to_linear(c):
    """A colour as on screen to the light Blender works in."""
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
MODES = ("layer", "ids", "photo", "truth", "backdrop")


def height_at(ground, x, y):
    """The ground's height at a place, between the four heights around it."""
    rows = ground["heights"]
    c = min(max((x - ground["x0"]) / ground["step"], 0), len(rows[0]) - 1)
    r = min(max((y - ground["y0"]) / ground["step"], 0), len(rows) - 1)
    c0, r0 = min(int(c), len(rows[0]) - 2), min(int(r), len(rows) - 2)
    fc, fr = c - c0, r - r0
    return (rows[r0][c0] * (1 - fr) * (1 - fc) + rows[r0][c0 + 1] * (1 - fr) * fc
            + rows[r0 + 1][c0] * fr * (1 - fc) + rows[r0 + 1][c0 + 1] * fr * fc)


def matte(name, colour, checker=False):
    """A plain rough surface, for the stand-in place."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*colour, 1)
    bsdf.inputs["Roughness"].default_value = 0.9
    if hasattr(m, "use_backface_culling"):
        m.use_backface_culling = False
    if checker:
        coords = nt.nodes.new("ShaderNodeTexCoord")
        squares = nt.nodes.new("ShaderNodeTexChecker")
        squares.inputs["Scale"].default_value = 0.5
        squares.inputs["Color1"].default_value = (*colour, 1)
        squares.inputs["Color2"].default_value = (*(c * 0.7 for c in colour), 1)
        nt.links.new(coords.outputs["Object"], squares.inputs["Vector"])
        nt.links.new(squares.outputs["Color"], bsdf.inputs["Base Color"])
    return m


def flat(colour):
    """A colour that ignores the light, for the ids picture."""
    m = bpy.data.materials.new("id")
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    glow = nt.nodes.new("ShaderNodeEmission")
    glow.inputs["Color"].default_value = (*(to_linear(c) for c in colour), 1)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(glow.outputs[0], out.inputs["Surface"])
    return m


def add_mesh(scene, name, vertices, faces, material):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.materials.append(material)
    ob = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(ob)
    return ob


def build_place(scene, S):
    """The ground and the buildings: what the photo already shows."""
    place = []
    g = S.get("ground")
    if g:
        rows = g["heights"]
        nx, ny = len(rows[0]), len(rows)
        vertices = [(g["x0"] + i * g["step"], g["y0"] + j * g["step"], rows[j][i]) for j in range(ny) for i in range(nx)]
        faces = [(j * nx + i, j * nx + i + 1, (j + 1) * nx + i + 1, (j + 1) * nx + i) for j in range(ny - 1) for i in range(nx - 1)]
        place.append(add_mesh(scene, "ground", vertices, faces, matte("ground", (0.35, 0.5, 0.25), checker=True)))
    wall = matte("building", (0.55, 0.55, 0.55))
    for k, b in enumerate(S.get("buildings") or []):
        place.append(add_mesh(scene, f"building{k}", [tuple(v) for v in b["vertices"]], [tuple(f) for f in b["faces"]], wall))
    return place


def striped():
    """Dark stripes with gaps between them: laid over something voted away."""
    m = bpy.data.materials.new("hatch")
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    try:
        coords = nt.nodes.new("ShaderNodeTexCoord")
        waves = nt.nodes.new("ShaderNodeTexWave")
        waves.inputs["Scale"].default_value = 0.2          # a stripe about every 1.5 m
        waves.inputs["Distortion"].default_value = 0.0
        cut = nt.nodes.new("ShaderNodeMath")
        cut.operation = "GREATER_THAN"
        cut.inputs[1].default_value = 0.55
        clear = nt.nodes.new("ShaderNodeBsdfTransparent")
        dark = nt.nodes.new("ShaderNodeBsdfDiffuse")
        dark.inputs["Color"].default_value = (0.02, 0.02, 0.02, 1)
        mix = nt.nodes.new("ShaderNodeMixShader")
        nt.links.new(coords.outputs["Object"], waves.inputs["Vector"])
        nt.links.new(waves.outputs["Fac"], cut.inputs[0])
        nt.links.new(cut.outputs[0], mix.inputs[0])
        nt.links.new(clear.outputs[0], mix.inputs[1])
        nt.links.new(dark.outputs[0], mix.inputs[2])
        nt.links.new(mix.outputs[0], out.inputs["Surface"])
    except Exception as e:   # noqa: BLE001 - a Blender whose nodes differ still gets a plain dark veil
        print("HATCH plain:", e)
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        clear, dark, mix = nt.nodes.new("ShaderNodeBsdfTransparent"), nt.nodes.new("ShaderNodeBsdfDiffuse"), nt.nodes.new("ShaderNodeMixShader")
        dark.inputs["Color"].default_value = (0.02, 0.02, 0.02, 1)
        mix.inputs[0].default_value = 0.45
        nt.links.new(clear.outputs[0], mix.inputs[1])
        nt.links.new(dark.outputs[0], mix.inputs[2])
        nt.links.new(mix.outputs[0], out.inputs["Surface"])
    return m


def build_zones(scene, S, mode, first_colour):
    """The surfaces the votes ask for. Returns what the ids picture's notes need."""
    notes, hatch = {}, None
    for k, z in enumerate(S.get("zones") or []):
        colour = ID_COLOURS[(first_colour + k) % len(ID_COLOURS)]
        if mode == "ids":
            material = flat(colour)
        elif z.get("hatch"):
            material = hatch = hatch or striped()
        else:
            material = matte("zone", tuple(to_linear(c) for c in z["colour"]))
        add_mesh(scene, z["id"], [tuple(v) for v in z["vertices"]], [tuple(f) for f in z["faces"]], material)
        notes[z["id"]] = {"colour": colour, "points": [z["vertices"][i] for i in range(0, len(z["vertices"]), max(1, len(z["vertices"]) // 200))]}
    return notes


def fit(new, o):
    """Centre a model on its base and scale it to the size asked for; returns the scale."""
    from mathutils import Vector
    bpy.context.view_layer.update()
    corners = [x.matrix_world @ Vector(c) for x in new if x.type == "MESH" for c in x.bound_box]
    if not corners:
        return 1.0
    lo = [min(c[i] for c in corners) for i in range(3)]
    hi = [max(c[i] for c in corners) for i in range(3)]
    for x in new:
        if x.parent is None:
            x.location = (x.location[0] - (lo[0] + hi[0]) / 2, x.location[1] - (lo[1] + hi[1]) / 2, x.location[2] - lo[2])
    if o.get("widthM"):
        return o["widthM"] / max(hi[0] - lo[0], hi[1] - lo[1], 1e-6)
    return o["heightM"] / max(hi[2] - lo[2], 1e-6)


def build_objects(scene, S, models, mode):
    """The proposals, each from its model. Returns what the ids picture's notes need."""
    notes = {}
    for k, o in enumerate(S.get("objects") or []):
        before = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=str(Path(models) / (o["model"] + ".glb")))
        new = [x for x in bpy.data.objects if x not in before]
        size = fit(new, o) if o.get("widthM") or o.get("heightM") else 1.0
        root = bpy.data.objects.new(o["id"], None)
        scene.collection.objects.link(root)
        z = o["z"] if o.get("z") is not None else (height_at(S["ground"], o["x"], o["y"]) if S.get("ground") else 0.0)
        root.location = (o["x"], o["y"], z)
        root.rotation_euler = (0, 0, -math.radians(o.get("rotationDeg", 0)))   # clockwise from north
        root.scale = (o.get("scale", 1) * size,) * 3
        for x in new:
            if x.parent is None:
                x.parent = root
        bpy.context.view_layer.update()
        colour = ID_COLOURS[k % len(ID_COLOURS)]
        points = []
        for x in new:
            if x.type != "MESH":
                continue
            points += [[round(c, 4) for c in x.matrix_world @ v.co] for v in x.data.vertices]
            if mode == "ids":
                x.data.materials.clear()
                x.data.materials.append(flat(colour))
        notes[o["id"]] = {"colour": colour, "points": points}
    return notes


def build_light(scene, S, mode):
    light = S.get("light") or {}
    heading = S["camera"]["headingDeg"]
    world = bpy.data.worlds.new("world")
    world.use_nodes = True
    nt = world.node_tree
    back = next(n for n in nt.nodes if n.type == "BACKGROUND")
    back.inputs["Strength"].default_value = light.get("environmentStrength", 1.0)
    if mode == "ids":
        back.inputs["Color"].default_value = (0, 0, 0, 1)
    elif light.get("environment"):
        # A whole-sphere picture lights the scene. Blender puts such a picture's middle
        # to the west, so it is turned to put the middle at the camera's heading.
        coords = nt.nodes.new("ShaderNodeTexCoord")
        turn = nt.nodes.new("ShaderNodeMapping")
        turn.inputs["Rotation"].default_value = (0, 0, math.radians(heading - 270))
        picture = nt.nodes.new("ShaderNodeTexEnvironment")
        picture.image = bpy.data.images.load(str(Path(light["environment"]).resolve()))
        nt.links.new(coords.outputs["Generated"], turn.inputs["Vector"])
        nt.links.new(turn.outputs["Vector"], picture.inputs["Vector"])
        nt.links.new(picture.outputs["Color"], back.inputs["Color"])
    else:
        back.inputs["Color"].default_value = (*light.get("sky", (0.55, 0.7, 1.0)), 1)
    scene.world = world
    sun = light.get("sun")
    if sun and mode not in ("ids", "backdrop"):
        lamp = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
        lamp.data.energy = sun.get("strength", 3.0)
        lamp.data.angle = math.radians(0.53)
        # A sun lamp shines down its own -z: tipped over from straight down, then turned to its heading.
        lamp.rotation_euler = (math.radians(90 - sun["elevationDeg"]), 0, math.pi - math.radians(sun["azimuthDeg"]))
        scene.collection.objects.link(lamp)


def build_camera(scene, S):
    """A panorama camera whose picture covers exactly the scene's window."""
    w = S.get("window") or {"haov": 360, "vaov": 180, "voffset": 0}
    data = bpy.data.cameras.new("camera")
    data.type = "PANO"
    data.panorama_type = "EQUIRECTANGULAR"
    data.longitude_min, data.longitude_max = -math.radians(w["haov"] / 2), math.radians(w["haov"] / 2)
    data.latitude_min = math.radians(w["voffset"] - w["vaov"] / 2)
    data.latitude_max = math.radians(w["voffset"] + w["vaov"] / 2)
    data.clip_start, data.clip_end = 0.05, 5000
    cam = bpy.data.objects.new("camera", data)
    cam.location = S["camera"]["eye"]
    # Level, facing its heading; then leaned as the picture leans (tilt.py): pitchDeg tips its
    # middle up, rollDeg turns it clockwise. The lean is applied in the camera's own level frame.
    from mathutils import Matrix
    c = S["camera"]
    cam.matrix_world = (Matrix.Translation(c["eye"]) @ Matrix.Rotation(-math.radians(c["headingDeg"]), 4, "Z")
                        @ Matrix.Rotation(math.radians(c.get("pitchDeg", 0)), 4, "X") @ Matrix.Rotation(math.radians(c.get("rollDeg", 0)), 4, "Y")
                        @ Matrix.Rotation(math.pi / 2, 4, "X"))
    scene.collection.objects.link(cam)
    scene.camera = cam


def main():
    args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if len(args) != 4 or args[2] not in MODES:
        sys.exit(f"usage: Blender -b --factory-startup --python render_scene.py -- <scene.json> <models_dir> <{'|'.join(MODES)}> <out.png>")
    scene_path, models, mode, out = args
    S = json.load(open(scene_path))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.seed = 0               # the same scene gives the same picture
    scene.cycles.samples = 16 if mode == "ids" else S.get("samples", 64)
    scene.cycles.use_denoising = mode != "ids"
    scene.render.resolution_x, scene.render.resolution_y = S["size"]
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = mode in ("layer", "ids")
    scene.view_settings.view_transform = "Standard"     # plain sRGB, which composite.py undoes
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA" if scene.render.film_transparent else "RGB"

    if mode != "backdrop":
        for ob in build_place(scene, S):
            # In the layer, the place is what the photo shows: it takes shadows and hides
            # what is behind it, and is not drawn. In the ids picture it only hides.
            if mode == "layer":
                ob.is_shadow_catcher = True
            elif mode == "ids":
                ob.is_holdout = True
    if mode in ("layer", "ids", "truth"):
        notes = build_objects(scene, S, models, mode)
        notes.update(build_zones(scene, S, mode, len(notes)))
        if mode == "ids":
            json.dump(notes, open(str(out) + ".json", "w"))
    build_light(scene, S, mode)
    build_camera(scene, S)

    scene.render.filepath = str(out)
    bpy.ops.render.render(write_still=True)
    print("RENDERED", mode, out, flush=True)


if __name__ == "__main__":
    main()
