# Where parts of this pipeline come from

Three files here follow code written for the Exit 12N project
(`github.com/edbltn/exit12n`). They were rewritten for panoramas, not copied whole, on
2026-12-15, so they do not follow later changes there.

| File here | Follows | Read at |
|---|---|---|
| `proposals.py`: the tally (`tally`, `same_spot`, `counts`), outlines (`footprint`, `turned`, `circle`, `resample`, `smooth`) | `65-render-the-votes/15-tally-the-votes.py` | branch `renders-round-3-2026-11-10`, commit `2810ef0cf97663546d2d73a7553016563fafad3d` (2026-11-10) |
| `proposals.py`: surfaces on the ground (`drape`, `strip`) | `65-render-the-votes/25-shape-the-items.py` (`pad`, `strip`) | the same commit |
| `proposals.py`: what each type stands as (`SINGLE`, `arrangement`, `COURTS`, `SOFT`, `PAVED`, `PAVING`, `lane_colour`, `DEFAULT_WIDTH`) | `40-vote-on-proposals/15-model-each-proposal.ts` (`pointShape`, `COURTS`, `PAVING`, `lanePaint`) and `10-define-proposal-types.ts` (`TYPE_DEFAULTS`) | `main`, commit `2a98d76a7d881123140326ff66c340d519203f57` (2026-11-22) |
| `fit.py`: scoring surveyed edges against the picture's gradient, nearer edges counting for more | `65-render-the-votes/35-check-the-camera.py` (`fit_pose`, `score`) | branch `renders-round-3-2026-11-10`, the same commit as above |

What differs from the originals:

- Step 65 planned each view's zones by hand (`40-plan-the-views.py`). Here every type is
  drawn by one rule, the map's own.
- Shapes the map builds in code with no model (pergola, shade sail, overlook,
  amphitheatre, kayak launch, footbridge, elevator, public art) are a plain slab of
  their footprint here. Courts have their surface and net but no painted lines or
  fences; lanes have their fill but no markings; meadows and rain gardens have no tufts.
- Step 65's fit trusted the heading and searched position and eye height for a flat
  photo. `fit.py` also searches the heading, projects into a panorama, and refuses a
  fit whose two halves disagree.
