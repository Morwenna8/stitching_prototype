# Where these models came from

The 36 furniture models here were built on 2026-12-14 by the `exit12n` project's
script, `35-model-the-furniture/10-build-the-models.py`, with Blender 5.2.1.

- Repository: `github.com/edbltn/exit12n`, branch `main`, at commit
  `c1f20e39b3590617a303896067ac13410df722f4`.
- The script itself was last changed on 2026-11-03, in commit
  `25cff825eccd6ce5c271b5599a908d016f6f46f1`.

They are the same models the Exit 12N map shows for proposals, but not the same
files: the copies in `exit12n/40-vote-on-proposals/models` are packed for the web
viewer, and these are the script's output as it comes. Each is in metres at its real
size, stands on its base's centre, and faces north.

This is a copy, so it does not follow changes made in `exit12n`. To rebuild, with that
repository beside this one, run from this repository's top folder:

```
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup \
  --python ../exit12n/35-model-the-furniture/10-build-the-models.py -- \
  --out "$PWD/app/models/furniture"
```

Then update the date and commits above.

## The tree

`city-tree.glb` is not built by that script. It is `tree5_cityedit.glb`, the tree the
Exit 12N map draws (`20-show-the-ground/models/trees/tree5_cityedit.glb` there, last
changed 2026-10-24 in `ea67368b27c82f249972bc550e3446e2bda83b98`), copied on 2026-12-15
from `blender_projects/tree5_cityedit.glb`; the two files are identical. It is not in
metres or centred, so scenes give it a width (`widthM`) and `render_scene.py` centres
and scales it.
