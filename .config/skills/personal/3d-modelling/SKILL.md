---
name: 3d-modelling
description: >-
  Builds, inspects, and prepares 3D character busts, creatures, and hard-surface
  props as .blend and .glb assets using single-sheet orthographic turnarounds,
  fal.ai multiview 3D generators (Meshy 7.5, Tripo H3.5), and headless Blender.
  Use when creating 3D game assets from concept art, turning turnaround sheets
  into meshes, decimating high-poly sculpts for web or engines, or setting up a
  3D visual review preview. Not for real-person video-to-head likenesses (use
  building-likeness-heads), 2D art only, or skeletal rigging and animation.
---

# 3D Modelling

Answer this before touching Blender or an API:

> **Does this asset need an organic 3D generator or procedural geometry - and
> does the held-out 3/4 view pass human inspection?**

Agents left unaided try to hand-code stylised characters in `bpy` and trust
relative metrics that hide unusable faces. Route by asset class first, then put
real multi-angle renders and a live 3D orbit view in front of the user.

## Route by asset class

```text
Brief or concept art
  ├── Organic character, face, creature, sculpted asset
  │     -> Single-sheet 4-view turnaround (head/bust separate from body)
  │     -> fal.ai multiview 3D (Meshy 7.5 default; Tripo H3.5 for finer hair/detail)
  │     -> Blender prep: orientation fix, decimate to budget, 5-view render
  └── Hard-surface prop, architecture, mechanical part
        -> Single-sheet turnaround (audit N-gon symmetry)
        -> Procedural bpy / bmesh in Blender (true analytic symmetry, bevels, quads)
        -> Blender 5-view clay + textured render
```

- **Never hand-sculpt or visual-hull stylised human faces in `bpy`.** Even with
  orthographic turnarounds, clay-diff loops or bare parametric heads, hand-coded
  hair, eyes and facial hair fail human inspection. Use a multiview 3D generator.
- **Generate character heads separately from full bodies.** Close-up
  head-and-shoulders views keep the generator's mesh and 2K UV budget on the
  face and hair instead of spreading it across a full figure.
- **Do not use 4-view visual hulls for organic volumes.** Intersecting front,
  side and back silhouettes looks plausible on cardinal axes and breaks into
  square phantom flaps at 45 degrees.

## Stage 1 - Single-sheet orthographic turnaround

Generate all orthographic angles on **one horizontal sheet** (flat `#E5E5E5`
background, neutral flat studio lighting, no text labels, neutral expression,
matching eye/chin/base lines) before generating geometry. Multi-image prompts
drift in scale and identity.

Slice and check vertical alignment with `scripts/slice_turnaround.py` (EXECUTE):

```sh
scripts/slice_turnaround.py \
  --sheet turnaround.jpg \
  --views front,right,left,back \
  --out-dir views/
```

Verify three things before moving on:

1. **Vertical drift <= 2%** (`top_drift_pct`, `bottom_drift_pct`,
   `height_spread_pct` in `alignment.json`).
2. **Geometric consistency across angles.** Image generators routinely draw
   impossible polyhedra (such as a flat hexagonal face centred in both 0° and
   90° views). When views conflict, declare one authoritative view and enforce
   true 3D symmetry in Blender.
3. **Asymmetric details survive every panel.** Inspect `alignment_diagnostic.png`
   for dropped earrings, scars, straps or knobs before sending views to 3D.

## Stage 2A - Organic assets via fal.ai multiview

Default to **Meshy 7.5** (`meshy/v7.5/multi-image-to-3d`) for faster turnaround
and matte PBR skin; use **Tripo H3.5** (`tripo3d/h3.5/multiview-to-3d`) when
finer hair strands or crisp micro-details matter more than speed. Both endpoints
and their input fields were verified against fal's live OpenAPI schema as of
2026-12-30; re-check `--help` or fal OpenAPI if an endpoint changes.

Confirm spend with the user before submitting paid jobs. Pass `FAL_KEY` through
the environment (for example `fnox exec --`), never on the command line.

Run `scripts/fal_multiview_3d.py` (EXECUTE):

```sh
fnox exec -- scripts/fal_multiview_3d.py \
  --provider meshy \
  --front views/front.png --right views/right.png \
  --back views/back.png --left views/left.png \
  --out out/model_raw.glb
```

Pass `--provider tripo` to compare Tripo H3.5 side by side. The script enforces
each provider's required view ordering (`[front, right, back, left]` for Meshy;
`[front, left, back, right]` for Tripo) and keeps `image_enhancement=false` and
`should_remesh=false` on Meshy so the sculpt preserves full reference fidelity.

## Stage 2B - Hard-surface props in procedural Blender

Check `command -v blender` first (Blender 5.3+ expected). Build directly with
`bpy` and `bmesh` using analytic symmetry, clean quad caps, bevels and PBR
materials.

Standing Blender and glTF traps:

- **Cloth sheen whiteout.** Set `Sheen Weight = 0.0` on fabric `Principled BSDF`
  materials unless explicitly tinted and checked in a GLB render; non-zero
  values export white `KHR_materials_sheen`.
- **No piecewise smoothstep lofting.** Piecewise smoothstep leaves horizontal
  terracing under raking light; use C1-continuous splines or subdivision.
- **Measure manifoldness on `.blend` or welded vertices.** Raw glTF/GLB exports
  duplicate vertices along UV and sharp-normal seams, inflating boundary-edge
  counts on clean meshes.

## Stage 3 - Prep, decimate, and inspect

Raw Meshy 7.5 and Tripo H3.5 sculpts arrive at **3M-5M triangles (110-160 MB)**
and Tripo exports rotated **-90°** around Y relative to standard `+Z` front.
Normalise orientation, create a game/web-ready copy (**60k tris**, ~8 MB) and
render 5 fixed views (clay and textured) with `scripts/prep_and_render.py`
(EXECUTE):

```sh
blender --background --python scripts/prep_and_render.py -- \
  --input out/model_raw.glb \
  --out-glb out/model_60k.glb \
  --out-dir out/eval \
  --decimate-tris 60000 \
  --rot-y-deg 0 \
  --mode both --res 512
```

Pass `--rot-y-deg -90` for Tripo H3.5 exports. If Tripo skin renders too glossy
under studio lights, raise the skin material's `Roughness` in Blender before
re-exporting.

## Stage 4 - Verification and human review

- **Inspect the held-out 3/4 view first** (`textured_three_quarter.png` and
  `clay_three_quarter.png`). Cardinal orthographic views hide off-axis failure.
- **Never ship on silhouette IoU or relative AI ranking alone.** Silhouette IoU
  only catches gross proportion errors (below ~0.93) and cannot tell a crisp
  face from a mushy one. Relative AI rankings happily pick a "#1" from bad
  candidates.
- **Always hand the user a real 3D check.** Serve the decimated `.glb` in a
  local Three.js orbit viewer bound to `127.0.0.1` (with Textured, Matte Clay
  and Wireframe toggles beside the reference sheet) and ask for a direct
  ship / polish / reject verdict.

## Boundaries

- **Real-person likenesses from video.** Use `building-likeness-heads` instead.
- **Rigging, skinning and animation-ready retopology.** Out of scope here;
  decimated GLBs are static display or static prop assets, not rigged game
  characters.
- **Bundled scripts.** `scripts/slice_turnaround.py`,
  `scripts/fal_multiview_3d.py`, and `scripts/prep_and_render.py` live beside
  this file and are designed to be executed directly.
