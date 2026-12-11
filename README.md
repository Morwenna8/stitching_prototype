# CityEdit panorama map

A local prototype: a map of New York City where you click a point, upload 1 to 20
photos taken from that spot, and get back a stitched panorama pinned to the map.

## How it works

- **Map and upload** — `app/public/` (Leaflet map, upload popup, panorama viewer).
- **Server** — `app/server.js` (Express). Stores uploads in `app/data/` and runs one
  stitching job at a time.
- **Stitching** — `app/pipeline/`:
  - `match.py` finds matching points between neighbouring photos, including very
    thin overlaps.
  - `build.py` aligns the photos with Hugin, places any photos that share nothing
    with their neighbours by estimate, then renders and blends the panorama.
    The horizon comes from the tilt sensor reading that iPhones store in each photo.
  - `depth.py` estimates the distance to the scene in every direction and marks
    walkable ground, so objects can be placed on the real terrain. With the labelling
    model it also marks trees, bushes and small street furniture as replaceable.
- **Placing objects** — `app/public/planner.js`. In the Look around view, click the
  ground to place a placeholder object, drag to move it, and rotate it. The ground
  carries on underneath trees, bushes and benches, so objects can be placed where
  those stand; buildings and fences cannot be replaced.

Photos are assumed to be taken in order from one spot, turning to the right.

## Setup (macOS)

1. **Node.js** 18 or newer, then:

   ```
   cd app
   npm install
   ```

2. **Python 3** with the imaging packages:

   ```
   pip3 install -r app/requirements.txt
   ```

3. **Hugin** (free, https://hugin.sourceforge.io). Download the macOS disk image and
   copy the `Hugin` folder from it to `tools/Hugin` in this project, so that
   `tools/Hugin/Hugin.app` and `tools/Hugin/tools_mac` exist. To use a copy elsewhere,
   set the `HUGIN` environment variable to that folder.

4. **Depth model** (optional, about 100 MB, Apache 2.0). Lets placed objects follow the
   real terrain; without it they sit on a flat plane.

   ```
   mkdir -p tools/models
   curl -L -o tools/models/depth_anything_v2_small.onnx \
     https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model.onnx
   ```

5. **Labelling model** (optional, about 110 MB). Lets objects be placed where a tree,
   bush or bench already stands. Needs the depth model. SegFormer-B2 trained on ADE20K;
   its weights are under NVIDIA's licence for non-commercial research and evaluation
   use, so replace it before any commercial deployment.

   ```
   curl -L -o tools/models/segformer_b2_ade.onnx \
     https://huggingface.co/Xenova/segformer-b2-finetuned-ade-512-512/resolve/main/onnx/model.onnx
   curl -L -o tools/models/segformer_b2_ade.json \
     https://huggingface.co/Xenova/segformer-b2-finetuned-ade-512-512/resolve/main/config.json
   ```

## Run

```
cd app
npm start
```

Then open http://localhost:4321.

## Not in this repository

Hugin, installed packages, uploaded photos and stitched panoramas are left out on
purpose (see `.gitignore`). Photos from phones usually carry GPS coordinates, so
think before publishing any.
