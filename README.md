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
    The points handed to Hugin are picked evenly over each overlap. With
    `--depth=<model>` it also prefers points on distant things; on the three test
    sets that made no measurable difference, so the server does not pass it.
    When the photos carry no lens data it works out the lens angle from the photos.
  - `build.py` aligns the photos with Hugin, places any photos that share nothing
    with their neighbours by estimate, then renders and blends the panorama.
    A gap between photos up to 20 degrees wide is filled with pieces of the picture
    on either side of it, so fences, kerbs and branches carry on across. That strip
    looks like the scene but is made up; `paintedShare` in `pano.json` says how much
    of the picture it is.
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
    says so. With three or more landmarks spread at least 60° apart, `tilt.py` also
    works out how the picture leans (a hand-held sweep is often a degree or three off
    level) from how far above or below the horizon each was marked, taking each to be
    marked where it meets the ground; the proposals are then drawn through a camera
    leaning the same way. Landmarks that disagree, or ask for more than 6°, leave the
    picture level. While the server works, the viewer and the pin's popup say it is linking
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
  - When some photos share nothing with the rest, a panorama can be made from just the
    ones that join up. It keeps a **Photos** view showing every upload in order, the
    gaps between the groups, and which photos are not in the panorama; a gap box takes
    more photos and stitches again, and there is still a panorama if a gap remains.
  - Where the camera moved between two photos, near things and far things cannot both
    line up, and one of them shows double at the seam. After rendering, the stitcher
    checks each join (`seam_check` in `build.py`): it matches what the two rendered
    photos share and counts how much of it sits too far apart for a blend to hide. The
    pin's popup says at how many joins that happened (`movedJoins`; every join's
    figures are in `pano.json` under `seams`).
  - A join that disagrees badly is bent to agree (`bend.py`, used by `bend_bad_joins`
    in `build.py`): where half or more of what two photos share sits too far apart,
    the disagreement across their overlap is measured point by point and each photo
    is bent by its share of it, so near and far things both meet. The join is then
    checked again, and the bend is kept only if it at least halved the disagreement;
    otherwise the photos are left as rendered. Other joins are not touched. The bent
    joins are listed in `pano.json` under `bentJoins`, and `movedJoins` and `seams`
    hold the figures after bending. A thin thing close to the camera (a pole) in a
    bent join can come out slightly wavy. Test: `python3 app/pipeline/tests/test_bend.py`.
  - Photos to spare are used, not left out (`match.py`): one that lies between two
    chosen photos, joins both and shows a view of its own goes back in between them.
    The camera then moves less across each join, so something close to it (a pole)
    sits nearer the same place in both photos and a seam can go round it. Only
    photos repeating a view already covered are left out.
  - A pair with 60 or more matches at reduced size is joined on those alone; only
    weaker pairs are matched again at full size. That cut matching to about a quarter
    of the time on test sets, with joins as well placed or better.
  - Every photo starts the alignment turned by what its shared points say
    (`align_run` in `build.py`). Started all facing one way, a circle of many heavily
    overlapping photos could settle into a tangle.
  - The stitcher chooses the seams itself (`steer` in `build.py`): for each join, the
    path down the overlap along which the two photos differ least. It runs round
    things the photos put in different places, such as a pole a metre from the camera,
    so each comes whole from one photo. The blender is given those lines
    (`--load-masks`) and only blends across them; if that fails it finds its own.
  - Where one join of a circle could not be matched, the circle cannot fix the lens
    angle, so the compass does: the lens is scaled until the matched turns agree with
    the compass turns over the linked photos (at most 7%, and only when they span half
    a circle or more). Without that the unmatched pair is laid too far over one another.
  - A full circle fixes the lens angle: the turns between photos must add up to 360
    degrees. The stitcher always fits the angle to that, since a phone's stated lens
    length is nominal and a degree or two out squeezes every join. The sensed horizon
    is applied by tilting the whole panorama as one piece, never photo by photo.
  - In the Photos view a photo that is in the wrong place can be dragged to where it
    belongs (or moved with Alt + left or right arrow), and **Restitch** below the
    photos stitches again. With a changed order the photos are joined exactly as laid
    out, with a gap wherever neighbours share nothing, until photos are added, when
    the matcher orders them all again.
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
- **Drawing proposals in** — `app/pipeline/shapes.py`. What the votes put in view is
  turned into the same kind of shape as the objects people place: each model becomes a
  box of the model's size, and each surface (a lane, a court, something voted away) the
  outline of its area on the ground, all in metres from the camera in the panorama's
  own frame. What the surveyed ground hides from the camera is left out (`sight` in
  `shapes.py`): an object when neither its foot nor its top can be seen past a hill
  or a surveyed building, and of a surface the parts that cannot. Trees hide nothing,
  and a building the camera stands in or under is passed over.
  `after.py` runs the chain for one panorama (fit, votes, shapes) and
  writes `proposals.json`; it takes a few seconds.
- **Before and after** — after stitching, the server runs `after.py`. The viewer opens
  on the photo; **Show proposals** draws the shapes over it and takes them away again,
  and **Redraw** works them out again from the votes as they stand (the button says
  when it was last drawn). Pointing at a shape, or clicking it, shows what it is and
  "proposal drawn from votes"; a click keeps the label up. Proposals cannot be moved.
  Unlike a rendering, shapes are not hidden behind fences, trees or buildings. Nothing
  is drawn on a panorama that is not linked: a wrong place is worse than none.
- **Rendering proposals** (optional) — `app/pipeline/render_scene.py` and
  `composite.py`. With `AFTER_RENDER=1` set for the server (or `after.py --render`),
  Blender also draws the proposals from the camera's own position, lit by the panorama
  and hidden wherever the ground or a building stands in front, and lays that over a
  copy of the panorama as `after.jpg`. This takes minutes, and the viewer does not show
  it; panoramas drawn before shapes were used still show theirs until redrawn.
- **Placing objects** — `app/public/planner.js`. In the Look around view, click the
  ground to place a placeholder object, drag to move it, and rotate it. The ground
  carries on underneath trees, bushes and benches, so objects can be placed where
  those stand; buildings and fences cannot be replaced.
- **How voted proposals look** — `app/public/proposal-style.js`. The proposals drawn from
  the votes use the same plain shapes and section colours as what people place: each piece
  of furniture takes the catalogue's shape for its model, at the size the votes drew it,
  and each takes the colour of its type's section. A panorama drawn before this was added
  shows the new colours at once and the new shapes after **Redraw**.
- **Curving a path** — `app/public/path-curve.js`. A selected path shows square
  handles along its middle line, one about every 2 m (more as it is made longer); dragging one sideways bends the path tightly at
  that spot. The curve is kept with the object as one sideways offset in metres per handle. Double-clicking
  the selected path adds a handle there, and double-clicking a handle (not an end) takes it
  away; the path then keeps where its handles stand as `joints`, fractions of its length.
- **Duplicate and keys** — `app/public/planner.js`. A selected object's bar has **Duplicate**
  (also Ctrl or ⌘ D), which places a copy beside it. Delete or Backspace removes the selected
  object, the arrow keys nudge it (Shift for bigger steps), and Escape deselects.
- **Several at once** — `app/public/planner.js`. Ctrl-click (⌘-click on a Mac) adds an object
  to the selection or takes it out; Ctrl or ⌘ A selects all of yours. Dragging one moves
  them all, the rotate handle and buttons turn them as a group about their middle, and the
  bar, the arrow keys and Delete act on them all. **Group** in the bar keeps them together,
  so a click on one selects them all (each carries the same `group` name); **Ungroup** sets
  them loose.
- **Copy and paste** — `app/public/planner.js`. **Copy** in the bar (or Ctrl or ⌘ C) copies what
  is selected; Ctrl or ⌘ V pastes it on the ground under the pointer, and the place menu
  offers **Paste … here** at a clicked spot. What was copied can be pasted into another
  panorama until the page is reloaded.
  Long boxes are cut into short slices that follow the line; posts, trees and stripes
  ride along it whole. Straighten, in the object's bar, takes the curve out.
- **Objects on a slope** — `app/public/slope.js`. A placed object lies on the hillside under
  it: the ground's height is read from the terrain map at a grid of spots under the
  footprint and a plane is fitted to them. Slabs, seats and fences lie along the slope;
  posts, walls and trees stay plumb and stand on it. Under 3° is drawn level and the
  steepest drawn is 35°. The slope is worked out from the map each time, not saved.
- **Ground maps** — `app/ground-map.js` runs `pipeline/depth.py` when a panorama is
  stitched. Fences, railings, poles and vehicles are never ground, even where their tops
  look level (rules 2). Maps made before that rule are made again, without re-stitching,
  by `curl -X POST localhost:4321/api/ground/remake` (about 15 s a panorama;
  `curl localhost:4321/api/ground` says how far it has got; `?id=<id>` remakes one).
- **What can be placed** — `app/public/catalog.js` and `app/public/place-menu.js`. The
  menu offers the options of Exit 12N's "Add a proposal" menu, by the names in Exit 12N's
  own files (`40-vote-on-proposals`: `nyc-proposal-types.json`, `proposal-families.json`).
  They are sorted into this project's own sections of things alike (paths, seating,
  courts and so on), each section in a colour of its own, and the shapes are this
  project's, plain boxes. Exit 12N's paths are placed as a 12 m strip that the length
  slider makes longer or shorter. The types offered before this list are kept in the
  catalogue as retired, so what was placed with them still shows.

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

6. **Blender** (optional, free, https://www.blender.org; version 5.2 was used). Only
   for rendering proposals into a picture (`AFTER_RENDER=1`); the shapes the viewer
   draws do not need it. The copy in `/Applications` is found by itself; to use
   one elsewhere, set the `BLENDER` environment variable to the program itself.

The furniture models (their sizes give the shapes; Blender draws them in full) are in `app/models/furniture` and need no setup;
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
python3 app/pipeline/tests/test_tilt.py
python3 app/pipeline/tests/test_shapes.py
python3 app/pipeline/tests/test_match.py
python3 app/pipeline/tests/test_render.py
```

The first three need nothing and take a second (`test_surroundings.py --live` also
fetches one real square from the public services). `test_fit.py` takes about twenty
seconds: it draws a made-up survey as a known camera sees it and checks that the camera
is found again, and that pictures of somewhere else are refused. `test_tilt.py` checks that a known lean is found again from landmarks and that Blender's
camera leans the same way (about ten seconds, the Blender part skipped without Blender).
`test_render.py` needs Blender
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
