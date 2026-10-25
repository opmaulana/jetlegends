# Why Ultra city flight cannot hold 60–120 fps, and the approach that can

Scope: `codex/world-city-v1-urban-grammar` @ `94edc4f` (Overture roads/buildings, living night,
Cesium globe + Three.js overlay). Evidence comes from a headless simulation of the game's own world
code plus Cesium 1.129's own CPU paths, with no rendering and no screenshots:
[`tools/perf-sim`](../tools/perf-sim/README.md), run with `npm run perf:sim`.

## Verdict

The frame drops are not a tuning problem. Four structural choices each break the budget on their
own, and they stack:

1. **Terrain is sampled at runtime, on the main thread, once per feature.** Every building, every
   street lamp, every road-ribbon vertex and every car calls Cesium `globe.getHeight`. In Cesium
   1.129 that call ray-tests *every triangle* of the deepest loaded terrain tile, at about 275 µs a
   call. A single building-tile admission therefore freezes one frame for **2.2 s**, and a single
   road-tile rebuild for **313 ms**. This is the stutter.
2. **Roads are drawn as terrain-classification volumes.** Each road vertex pair becomes a
   `GroundPolylinePrimitive` wall. Cesium sizes the wall from its global heights table, which over
   Manhattan spans **−4,566 m to +1,242 m**, a 5.8 km tall wall per street. It is drawn with no
   depth test and blending on, twice (once for terrain, once for 3D Tiles). At 2,000 ft that is
   **22–110× full-screen overdraw**. This is the "too heavy" GPU cost, and it is why the frame rate
   collapses below 2,500 m but holds at 10,000 ft and above.
3. **Two renderers, each paying for a full-resolution pipeline.** Cesium runs HDR, FXAA and terrain
   at SSE 2.5. Three.js runs a second WebGL context with 4× MSAA, bloom, vignette, SMAA and
   full-resolution volumetric clouds over a mostly transparent canvas, and the browser then
   alpha-composites the two. The project's own measurement for terrain + imagery alone, with no
   city, is 91 fps (11 ms), which is already over the 8.33 ms budget for 120 Hz.
4. **The acceptance test excludes the problem.** The recorded Phase 3 and 4.1.1 captures settle or
   freeze the pose, and start sampling only after every streaming queue has been empty for two
   seconds. Every stall above
   happens while tiles stream, during real flight, so the gates passed while gameplay did not.

## Evidence

All CPU figures come from real code (`ProceduralBuildingRenderer`, `ProceduralRoadRenderer`,
`OsmBuildingCoverageIndex`, Cesium `GlobeSurfaceTile.pick`, `Scene.getHeight/updateHeight`,
`BillboardCollection`). They ran in V8 on a cloud Xeon vCPU; a current gaming CPU will be about
1.5–2.5× faster, which changes no conclusion. The data is synthetic Manhattan at Overture density,
because the real NYC pack is a build artifact outside Git.

| # | What the shipping code does | Measured | Budget at 120 Hz |
| --- | --- | ---: | ---: |
| P1 | One `globe.getHeight` (2.3k-triangle leaf; range 640–8.7k → 98–1,039 µs) | 275 µs | — |
| P2 | Admit one 7,500-building tile (one per frame; 7,501 height picks) | **2,208 ms** | 8.33 ms |
| P2 | …the same admission if height were free | 50 ms | |
| P3 | Create 1,257 night lamps with `HeightReference.RELATIVE_TO_GROUND` | **373 ms** | |
| P3 | …the same lamps with a precomputed height | 1.8 ms | |
| P4 | Traffic tick, first second after tile activation (10 Hz) | 31 ms | |
| P5 | First `tileVisible` sighting of a 1,500-feature OSM tile, inside `scene.render()` | 2.9 ms | |
| P6 | Rebuild one 790-segment near road tile (1,000 height picks; one per frame) | **313 ms** | |
| P6 | …the same rebuild if height were free | 13 ms | |
| P7 | Road classification fill, Midtown 2,000 ft, 1440p, calibrated to the F2 count of 1,477 segments | 21.7× overdraw, 2.0 ms per pass ×2 passes | |
| P7 | …the same roads if the volume spanned only real relief (−10…+120 m) | 3.0×, 0.28 ms | |
| P8 | Overlay post chain at 1440p / 4K (8.9 full-screen-equivalent passes) | 1.2 / 2.7 ms | |
| P8 | Clouds while flying through cumulus, 1440p / 4K | **13.4 / 30.1 ms** | |

Composite (P9): 60 s at 2,000 ft and 250 m/s over Manhattan, Ultra, night, 120 Hz target. The
measured costs are placed on the cadences the code actually uses, with steady-state values only, so
this is a lower bound.

| | As shipped | Heights baked, lamps unclamped, volumes bounded |
| --- | ---: | ---: |
| CPU frame p50 / p99 / max | 6.0 / 317 / **1,207 ms** | 4.0 / 16.9 / 41 ms |
| Hitches over 50 ms per minute | **80** | 0 |
| 1% low | **1.8 fps** | 43 fps |
| GPU frame (11 ms base + roads) | 14.0 ms → 71 fps ceiling | 11.4 ms → 88 fps ceiling |

The right-hand column is not the goal. It shows that removing runtime terrain sampling and the
oversized volumes ends the freezes, but it still leaves 13–50 ms atomic work items, and a GPU base
that cannot reach 120 Hz.

## What you are doing, and what the state of the art does instead

| You do | Why it fails | Do instead |
| --- | --- | --- |
| Ask Cesium for terrain height per building, lamp, ribbon vertex and car at runtime (`globe.getHeight`, `RELATIVE_TO_GROUND`) | O(triangles) per call, on the main thread, ×10⁴ per tile. Clamped billboards also walk every scene primitive and leave two scene-wide listeners and a terrain callback each (2,514 listeners, 1,257 callbacks re-run in Cesium's 2 ms height slice). | **Bake elevation in the world compiler.** You already process the DEM (Copernicus GLO-30), and JLST already has a versioned schema. Store base elevation per building, lamp and road vertex. Runtime does zero picks; at most a per-tile height offset uniform corrects datum drift. Interim fix: one height grid per semantic tile, built once in a worker from `terrainProvider.requestTileGeometry`, with O(1) bilinear lookups. |
| Draw roads as `GroundPolylinePrimitive` / classification volumes | The volume spans Cesium's coarse heights table, not your terrain. No depth test, blending on, two passes, and fragment cost proportional to wall height on screen. | **Roads are terrain imagery.** Rasterise Overture roads into imagery tiles, either pre-baked or rendered by a worker-side `OffscreenCanvas` `ImageryProvider`. The globe shader drapes them for free with exact LOD and zero extra draw calls. Night road glow is a second emissive imagery layer with `dayAlpha = 0`, the pattern you already use for Earth at Night. Keep 3D meshes only for bridges and overpasses near the camera. This is how flight simulators texture road networks. |
| Lamps, traffic and obstruction lights as one `BillboardCollection` per tile, rebuilt on lighting bands, with traffic moved on the CPU at 10 Hz | Height-clamping cost (P3). 10 Hz motion judders at 120 Hz and lands as a periodic spike. Every lighting band change rebuilds collections. | **One static GPU light field per tile.** Bake positions (with elevation), colour and phase into one vertex buffer. Drive intensity, schedule and flicker from time/night uniforms in the vertex shader. A car is a segment index plus a phase, and the shader moves it along the segment. Per-frame CPU cost is two uniform writes, and motion stays smooth at any refresh rate. |
| Build building GLBs in JS (the massing tier on the main thread), wrap them in a Blob URL, and parse them back with `Model.fromGltfAsync`. Massing bypasses the upload throttle. | Serialise, then deserialise, then glTF pipeline setup per chunk, on the main thread. Heights are sampled per building. Admission is atomic (P2). | **Prebuilt render tiles.** The compiler emits per-tile instanced vertex data, the planned JLUB, with heights baked in. A worker fetches and decodes it, then hands typed arrays to one instanced primitive per tile, uploaded in slices of ≤1 ms per frame, including massing. |
| Decide premium vs procedural at runtime by scanning every OSM feature on `tileVisible` (inside `scene.render()`) and re-queueing every building tile on each revision | First-sight scans and admission storms while flying, every time OSM coverage changes. | **Decide representation offline.** Overture already carries OSM record ids. Compile an "OSM-covered" flag per building, and hide procedural copies by id range or a feature-ID mask. No runtime feature scan. |
| Atomic units of work (a 2.2 s admission, a 313 ms rebuild); the frame budget is checked *between* units | A budget cannot pre-empt one long unit. | **Nothing on the main thread may take more than ~1 ms.** Anything O(N features) runs in workers. The main thread only uploads, with a hard streaming budget of about 1.5 ms per frame at 120 Hz. |
| Two WebGL contexts: Cesium HDR+FXAA, plus Three with MSAA, bloom, SMAA, vignette and clouds at DPR 2, plus browser compositing | Two full-resolution pipelines and an alpha composite for a mostly empty overlay. Bloom misses the city lights it should affect. No shared depth, so effects cannot be occluded by buildings. | **One context, one post chain.** Long-term: one renderer for world and aircraft. Near-term, keeping Cesium: overlay `antialias: false`; no bloom, SMAA or vignette on the overlay; overlay pixel ratio tied to Cesium's `resolutionScale`; a single bloom and AA for the whole frame. |
| 24 cloud boxes × 44 steps at full resolution, no reprojection | Up to 2–5 G texture fetches per frame inside cloud (P8). | **One cloud-layer raymarch at ¼ resolution** with blue-noise jitter, temporal reprojection and upsample, distance-scaled step count, and early exit on opacity. This is the standard approach (Horizon/Frostbite-style); it costs about 1/10 as much. |
| Accept on settled, frozen poses after queues drain | Excludes streaming, which is exactly where the stalls are. | **Accept on moving flight.** A fixed 250 m/s route over the densest pack, streaming active, gated on p99 frame time and hitches (frames over 2× budget). Run `npm run perf:sim` in CI as the headless guard. |

Smaller findings from the same pass:

- `roadPixelWidth(width, mpp)` uses the nadir metres-per-pixel (0.49 m/px at 2,000 ft) for roads
  up to 8 km away. A distant avenue is therefore drawn tens of pixels wide, which is wrong visually
  and multiplies fill.
- Night glow adds 16,245 classification walls on top of the 19,034 surface walls in P7, almost
  doubling the classified fill at night.
- `CesiumFlightPerformanceController.updateFlightState` calls `setCesiumLocalTime` every frame (two
  `Date` allocations), although `Game.renderCesium` already gates the same call per minute.
- `ProceduralRoadRenderer.refreshVisibilityStats` walks every lamp billboard four times a second in
  production, for telemetry only.
- This branch does not typecheck. `tsc -b` fails in `ProceduralBuildingRenderer.ts:764` and
  `BuildingHeightRanking.ts:2`, both pre-existing, so `npm run build` fails before Vite runs.

## Refined plan, in order of gain per effort

1. **Kill runtime terrain sampling.** Interim: a per-tile worker height grid. Final: compiler-baked
   elevation. Also stop using `RELATIVE_TO_GROUND`. Sim result: hitches over 50 ms drop from 80 to
   0 per minute, and the 1% low rises from 1.8 to 43 fps.
2. **Roads into imagery** (day colour plus night emissive layers). This removes the classification
   pass entirely: about 3 ms of GPU per frame at the assumed fast-GPU rate, and it is consistent with
   most of the 10.7 ms the Phase 3 reference machine lost between imagery-only (91 fps) and ULTRA
   night (46 fps).
3. **GPU light field** for lamps, traffic and obstruction. This removes per-tile billboard churn
   and 10 Hz judder.
4. **Overlay and clouds.** Strip the overlay post chain and render clouds at ¼ resolution. This
   frees about 1–3 ms of post-processing, and 10–25 ms while inside cloud.
5. **Prebuilt building render tiles** with sliced upload, and offline premium/procedural decision.
6. **Then tune the base.** Terrain SSE, HDR and imagery layer count need to fit the 120 Hz budget
   only once the layers above are bounded.

## What is measured and what is modelled

- **Exact:** call counts, triangles tested, listeners created, wall counts, fragment counts for the
  given geometry, and pass lists.
- **Measured on this machine:** every CPU millisecond in P1–P6.
- **Assumed:** GPU throughput (40 G fragments/s, 160 G volume fetches/s, 450 GB/s), chosen to
  favour the game; the synthetic grid density (the calibrated column uses your own F2 segment
  count); and the terrain leaf triangle count (P1 gives the linear range). Even the sparsest leaf
  (640 triangles) still makes a 7,500-building admission take about 0.8 s.
- **Modelled:** P9 cadences, taken from the code (one admission and one road rebuild per frame,
  10 Hz traffic) and from flight geometry, with the project's own measured CPU and GPU bases.
