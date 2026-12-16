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
  - `pose.py` says where the panorama stands and which way is north in it, from the
    GPS position, compass heading and time the phone stored in each photo. The result
    is rough, and says so: the popup shows a panorama as roughly linked to the map, or
    as not linked with the reason (photos sent through some apps lose these readings).
  - `skyline.py` looks for north when the photos do not give it. The survey's
    buildings and ground give the height of the skyline in every compass direction
    from where the panorama stands; the picture's own skyline (found with the depth
    model: sky is what reads as endlessly far) is turned against it through the whole
    circle. A heading is taken only when it clearly beats every other. It needs
    buildings against the sky: where trees or a bridge the survey does not hold cover
    most of the skyline it refuses, as it does on the Exit 12N test photos. It has
    found known headings in made-up skylines, and has not yet found one in a real
    photograph.
  - **Landmarks marked by a person.** In the viewer, **Link to the map** opens a map
    beside the panorama. The person clicks the same thing in both, in either order:
    something they can see and also find on the map. With the panorama's position (from
    its photos, else its pin) that gives north. One landmark must be at least 30 m
    away, because a few metres of error in the position turn into many degrees for a
    near one. Where nothing that far is easy to find, two or more nearer ones (8 m or
    more) in clearly different directions do instead: the position is then shifted, by
    at most 10 m, to where they agree on north. Landmarks that agree only after a
    longer shift are refused as a mis-click. `fit.py` then tries to confirm and sharpen
    the result; when it cannot, the panorama is linked on the person's marks alone and
    says so. While the server works, the viewer and the pin's popup say it is linking
    (the viewer can be closed meanwhile); when done the viewer says "Link successful"
    and the popup's "Linked to the map" turns green. Any stitched panorama can be
    linked or linked again this way, and objects already placed in it stay where they
    are. Each landmark has its own number and colour. Once a landmark has both its
    points, the next click starts another. Until **Link to map** is pressed a marker
    can be dragged to adjust it, or clicked for **Place again** (takes that point off,
    and the next click on that side puts it back) and **Delete** (removes the pair). While a link is being worked out,
    **Cancel link** beside the message stops it at once, puts the panorama back as it
    was, and returns to the marked landmarks. The clicks need a pointer; there is no
    keyboard way to mark a landmark yet.
  - **Moving a pin.** A panorama's pin can be dragged to a new spot while it waits,
    while it is stitched, and afterwards. Once a panorama is linked to the map its pin
    is locked, so a slip cannot undo the link; **Move pin** in its popup unlocks it for
    one move. Where the pin is what places the panorama (its photos carry no GPS), a
    move drops the fit made from the old spot and works the place out again: a compass
    heading is kept, marked landmarks are tried again from the new spot (and dropped,
    to be marked again, if they no longer fit), and proposals are redrawn. Where the
    photos carry GPS the pin is only a marker and nothing else changes. Objects placed
    in the panorama stay.
    The last move can be undone with **Undo pin move** beside Drop pin, or Ctrl/Cmd+Z:
    the pin goes back, and a panorama that was linked is linked exactly as before, with
    its drawing of proposals, without being worked out again. Only the most recent move
    is kept, for the sitting it was made in.
  - `fit.py` checks that rough pose against the surveyed streets. It moves the camera
    about (position, eye height, heading) to where the surveyed road, sidewalk and roof
    edges fall best on the picture's own edges. Nobody has marked where things really
    are in the picture, so the fit is measured by whether the survey agrees with
    itself: the edges are dealt into two halves, each is fitted alone, and the two
    answers must put the same points within 0.004 of the picture of each other. A fit
    that passes makes the panorama "linked"; one that does not leaves it roughly
    linked, with the reason. This is a weaker promise than hand-marked matches, and it
    has only been tried on pictures drawn from the survey, not on real photographs.
- **What stands around a place** — `app/pipeline/surroundings.py`. For any place in
  New York City it reads the ground, the buildings, the roadbeds and sidewalks and the
  trees, in metres around that place, from public data (see Licensing). The city is
  cut into fixed squares of about 500 m and whole squares are asked for, so the
  services are told a block, not a spot; each square is fetched once and kept in
  `app/data/_surroundings`. Around Exit 12N it uses the `exit12n` project's richer
  survey instead, when that project's folder sits beside this one (or `EXIT12N_REPO`
  names it).
- **What the votes ask for** — `app/pipeline/proposals.py`. Reads the Exit 12N map's
  submissions (read only), tallies them, and turns what is voted in into furniture
  models and surfaces laid on the ground, as the map itself draws each type. What is
  voted away is hatched, and anything voted in over it covers the hatching; nothing is
  erased from the photo. `app/pipeline/SOURCES.md` records which Exit 12N code this
  follows and what is simplified.
- **Drawing proposals in** — `app/pipeline/render_scene.py` and `composite.py`. Blender
  draws a scene's objects from the camera's own position as a transparent picture,
  lit by the panorama and hidden wherever the ground or a building stands in front,
  and that picture is laid over the panorama. `after.py` runs the whole chain for one
  panorama: fit, votes, Blender, overlay.
- **Before and after** — after stitching, the server runs `after.py`. A linked panorama
  with proposals in view gets a second picture, `after.jpg`. The viewer opens on the
  photo; **Show proposals** switches to the drawing and back, looking the same way, and
  **Redraw** draws it again from the votes as they stand (the button says when it was
  last drawn). Objects placed by hand stay on the photo only. Nothing is drawn on a
  panorama that is not linked: a wrong place is worse than none.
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

6. **Blender** (optional, free, https://www.blender.org; version 5.2 was used). Draws
   proposals into panoramas. The copy in `/Applications` is found by itself; to use
   one elsewhere, set the `BLENDER` environment variable to the program itself.

The furniture models Blender draws are in `app/models/furniture` and need no setup;
`app/models/furniture/SOURCE.md` says where they came from and how to rebuild them.

## Run

```
cd app
npm start
```

Then open http://localhost:4321.

To draw proposals, the server must be able to read the votes. `VOTES` names where
from: the votes API's address (the default), or a saved copy of its `/submissions`
answer as a `.json` file. The default is Exit 12N's public front address, the one its
own site uses; it limits how fast one address may ask (600 requests in 10 seconds),
far above what this app sends. The `run.app` address behind it answers 403 to
everyone else, by design. To work from a saved copy instead:

```
VOTES=/path/to/submissions.json npm start
```

## Tests

```
python3 app/pipeline/tests/test_pose.py
python3 app/pipeline/tests/test_surroundings.py
python3 app/pipeline/tests/test_proposals.py
python3 app/pipeline/tests/test_fit.py
python3 app/pipeline/tests/test_skyline.py
python3 app/pipeline/tests/test_render.py
```

The first three need nothing and take a second (`test_surroundings.py --live` also
fetches one real square from the public services). `test_fit.py` takes about twenty
seconds: it draws a made-up survey as a known camera sees it and checks that the camera
is found again, and that pictures of somewhere else are refused. The last needs Blender
and takes about four minutes: it draws a made-up place whose camera is known
exactly and checks the picture against arithmetic. Add `--keep=<folder>` to look at
the pictures it makes.

## Not in this repository

Hugin, Blender, installed packages, uploaded photos and stitched panoramas are left out
on purpose (see `.gitignore`). Photos from phones usually carry GPS coordinates, so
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
| Blender | GPL | Fine to run on the server, as with Hugin: its licence and an offer of its source code must go with it only if Blender itself is shipped to others. |
| Depth Anything V2 Small (depth model) | Apache 2.0 | Fine for any use. Only the Small model is; the larger versions are non-commercial. |
| SegFormer-B2 trained on ADE20K (labelling model) | NVIDIA licence: non-commercial research and evaluation only | **Problem.** See below. |
| USGS 3DEP elevation (the ground around a place) | US government work, public domain | Fine for any use. A free public service with no promise of uptime; it is sometimes briefly busy. |
| NYC Open Data: building footprints, planimetrics, Parks tree points (around a place) | Public city data | Free to use. Check the NYC Open Data terms of use before a public launch. |
| NYC Planning GeoSearch (address search) | Free public service, no key | Fine to use. Addresses people type are sent to it. It promises no uptime, so check its terms before a public launch. |
| NYC city limits outline (`app/public/nyc-limits.json`) | NYC Open Data, Borough Boundaries (water areas included) | Public city data, free to use. Check the NYC Open Data terms of use before a public launch. |
| OpenStreetMap map tiles | Data is open with credit; the tile server has its own usage policy | **Needs attention.** See below. |
| MapLibre GL JS (draws the landmark-linking map) | BSD 3-Clause | Fine for any use. Keep its licence notice, which is in the file it ships. |
| OpenFreeMap vector tiles and "Liberty" style (the landmark-linking map) | Free, no key; map data is OpenStreetMap's, open with credit | Credited on the map. Run on donations with no promise of uptime; check its terms before a public launch, or host the tiles yourself. |
| New York State aerial photographs (the map's "Show aerial photos" view) | Public state imagery from NYS ITS Geospatial Services, served free with no key | Credited on the map while shown. It covers New York State only. A free public service with no promise of uptime; check its terms before a public launch. |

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
- **Asking about a place:** reading what stands around a panorama tells the USGS and
  NYC Open Data which squares of about 500 m it lies in or beside, and when. This
  happens for every stitched panorama in the city whose photos say where they were
  taken. Say so in the site's privacy notice. Reading the votes sends no location. Looking for north in a skyline reads the nine squares around the panorama, not four.
- **Location data:** uploaded photos keep whatever location data the phone embedded.
  They are stored on the server and not shown in the app. The position worked out for
  each panorama is kept in `app/data/panoramas.json` and is left out of what the app
  sends to browsers. The local server does, however, serve the whole `app/data` folder
  under `/files`, originals included, so close that before any public launch.

Before a public launch, have a lawyer review this list. Many areas have pro bono legal
clinics for nonprofits.
