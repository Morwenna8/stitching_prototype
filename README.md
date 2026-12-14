# CityEdit panorama map

A local prototype: a map of New York City where you click a point, upload 1 to 20
photos taken from that spot, and get back a stitched panorama pinned to the map.

## How it works

- **Map and upload** — `app/public/` (Leaflet map, upload popup, panorama viewer).
- **Server** — `app/server.js` (Express). Stores uploads in `app/data/` and runs one
  stitching job at a time.
- **Stitching** — `app/pipeline/`:
  - `match.py` compares every photo with every other to work out the order of the
    sweep, leaves out photos that repeat a view or add nothing, and finds matching
    points between the neighbours that remain, including across very thin overlaps.
    When the photos carry no lens data it works out the lens angle from the photos.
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

Photos should be taken from one spot. They can be uploaded in any order and can
include more than the panorama needs; the pin's popup says how many were used and
why any were left out. Filename order only matters for photos that share nothing
with the rest, which are placed by estimate in that order.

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

## Licensing

A first pass over the licences of everything the app uses, written in December 2026
for a nonprofit running the app as a public website. It is not legal advice. The
licences of the installed JavaScript and Python packages were read from the packages
themselves; the others are from each project's own statements and should be confirmed
at the source before relying on them.

For each piece, three things matter: whether the licence limits who may use it or what
for, what it asks in return (credit, sharing code), and whether that changes when the
app is distributed to others and not only run as a website.

### What the app uses

| Piece | Licence | Position |
|---|---|---|
| Express, multer, Pannellum and their dependencies | MIT / ISC / BSD | Fine for any use. Keep the licence notices if the app is redistributed. |
| Leaflet | BSD-2-Clause | Fine for any use. Keep the notice. |
| NumPy, Pillow, OpenCV, ONNX Runtime | BSD / MIT-CMU / Apache 2.0 / MIT | Fine for any use. |
| Hugin and its tools (nona, enblend) | GPL | Fine to run on the server. If Hugin is ever shipped to others, for example inside an installer, its licence and an offer of its source code must go with it. |
| Depth Anything V2 Small (depth model) | Apache 2.0 | Fine for any use. Only the Small model is; the larger versions are non-commercial. |
| SegFormer-B2 trained on ADE20K (labelling model) | NVIDIA licence: non-commercial research and evaluation only | **Problem.** See below. |
| NYC Planning GeoSearch (address search) | Free public service, no key | Fine to use. Addresses people type are sent to it. It promises no uptime, so check its terms before a public launch. |
| NYC city limits outline (`app/public/nyc-limits.json`) | NYC Open Data, Borough Boundaries (water areas included) | Public city data, free to use. Check the NYC Open Data terms of use before a public launch. |
| OpenStreetMap map tiles | Data is open with credit; the tile server has its own usage policy | **Needs attention.** See below. |

**The labelling model.** Being a nonprofit does not by itself make use "non-commercial
research or evaluation", and running a public service is arguably neither. The model
is optional: without it, objects simply cannot be placed where a tree, bush or bench
stands. Leave it out for a public launch, or replace it with a permissively licensed
model.

**Map tiles.** The credit line shown on the map covers the map data. The tile server
the app uses, `tile.openstreetmap.org`, runs on donated resources, promises no uptime,
and its usage policy rules out heavy use. Before a public launch, read that policy and
consider a tile provider with a free or nonprofit tier.

### Blurring faces and license plates

The app does not blur anything yet. When choosing models for it, check both the model
weights and the data they were trained on, since the two can carry different terms.

- **Candidate:** Meta's EgoBlur detects faces and license plates and is understood to be
  released under Apache 2.0. Confirm on its repository.
- **Trap:** the widely used YOLO models from Ultralytics are AGPL, which would require
  publishing the whole app's source code or buying a licence.
- **Grey area:** many face detectors have permissive code but were trained on datasets
  limited to non-commercial research.

### Beyond software licences

- **Privacy law** covers publishing identifiable people and license plates in
  street-level photos, separately from any software licence.
- **Uploaders' rights:** the terms people agree to when uploading should give the
  organisation the right to publish their photos.
- **Location data:** uploaded photos keep whatever location data the phone embedded.
  They are stored on the server and not shown in the app.

Before a public launch, have a lawyer review this list. Many areas have pro bono legal
clinics for nonprofits.
