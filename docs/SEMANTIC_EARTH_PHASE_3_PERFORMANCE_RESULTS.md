# Semantic Earth Phase 3 — Performance and Representation Handoff

## Scope

This execution pass addressed the measured 2,000-foot Manhattan bottleneck before adding more
facade or night geometry. It used the live Overture NYC build at
`/world/v1/2026-06-17.0/nyc/manifest.json`, not the semantic fixture.

The pass also formalized the loaded-premium/procedural representation handoff. Geographic diversity,
the numerical Black Marble field, and regional production remain separate Phase 3 data passes.

## Runtime profiler

The F2 panel now reports the quantities needed to attribute a frame:

- whole-frame, Cesium-pass, and Three-pass CPU time;
- non-blocking `EXT_disjoint_timer_query_webgl2` GPU time for both WebGL contexts;
- Cesium commands, active primitives, OSM tiles selected/ready, and selected OSM triangles;
- Three draw calls and triangles;
- semantic road vertices plus the subset actually submitted at the active quality tier;
- worker-produced building vertices, triangles, GLB bytes, and resident/pending chunks;
- road/building draw batches and premium handoff state counts.

GPU timers are read asynchronously to avoid a profiling stall. Because Cesium and Three use separate
contexts on the same GPU, their timer values are useful as pass trends and must not be summed as if
the contexts were an independent serial pipeline.

## Bottleneck proof

The first stabilized F4 isolation run at about 2,000 feet found:

| Isolation                      | FPS |               CPU frame | Cesium commands | Result                                            |
| ------------------------------ | --: | ----------------------: | --------------: | ------------------------------------------------- |
| imagery only                   |  91 |                  7.6 ms |              30 | base terrain/imagery was not the 30 fps lock      |
| premium buildings only         |  76 |                  5.2 ms |              52 | OSM Buildings was not dominant                    |
| procedural buildings only      |  82 |                  4.6 ms |              44 | arbitrary building GLBs/shaders were not dominant |
| near procedural roads, settled |  30 |              3.8–4.2 ms |             117 | GPU-bound road draping path                       |
| final, before optimization     |  33 | 19.5 ms during settling |             137 | combined frame inherited the road limit           |

Day and night had previously reached the same 30 fps plateau. The isolation result explains why:
the main thread had ample time, while thousands of terrain-classified `CorridorGeometry` and junction
patches dominated the Cesium GPU pass.

## Optimization

The renderer now has quality-aware road submission:

- HIGH uses batched `GroundPolylinePrimitive` surface and marking layers, keeps all ordinary drivable
  streets, and omits foot/service micro-network geometry and the separate shoulder pass.
- ULTRA uses the same performant batch path, restores service/pedestrian/track coverage and a separate
  shoulder layer, but omits non-drivable footway/path/step/cycle/bridleway geometry at aircraft scale.
- Rounded overlapping ribbons form junction coverage without a separate terrain-classified circle for
  every connector.
- LOW/MEDIUM retain progressively smaller road-class sets.
- Night road lights use the same quality mask, so invisible micro-network geometry cannot keep emitting
  billboards.

This retains Overture road semantics and actual ribbon widths while preventing several thousand
sub-pixel paths from consuming the near-field frame budget.

## Post-change acceptance

Settled frozen captures used the same Midtown position, altitude, live semantic tiles, premium OSM
Buildings, procedural fill, roof/facade shaders, terrain, and imagery.

| Mode  | Lighting    | FPS samples                            | Median | CPU frame after settle | Cesium commands |                 Submitted roads | Road lights |
| ----- | ----------- | -------------------------------------- | -----: | ---------------------: | --------------: | ------------------------------: | ----------: |
| HIGH  | daylight    | 56, 63, 60, 60, 61, 59, 60, 60, 60, 60 |     60 |             2.6–3.9 ms |           65–66 | 1,078 segments / 5,986 vertices |           0 |
| HIGH  | 22:48 local | 60, 61, 58, 64, 60, 60, 61, 60, 60, 63 |     60 |             2.8–4.2 ms |           71–72 | 1,078 segments / 5,986 vertices |       1,108 |
| ULTRA | 22:48 local | 47, 46, 47, 43, 45, 49, 43, 43, 43, 47 |     46 |             3.1–4.8 ms |           81–83 | 1,477 segments / 8,158 vertices |       1,257 |

The Phase 3 targets are therefore met on the current reference machine:

- HIGH Phase 3 reference result: measured median 60 fps by day and night. This is a measured tier,
  not an engine ceiling; Phase 3.5 adds independent 60/90/120/144/Unlimited frame budgets.
- ULTRA: acceptable initial 40–50 fps target, with a measured median of 46 fps at night.

## Premium/procedural representation state machine

Premium coverage is now a loaded-content identity index rather than an accumulate-only set:

1. `tileVisible` reference-counts stable OSM identities for each Cesium tile content object.
2. `tileUnload` removes those references; the procedural renderer is eligible again immediately.
3. A matched identity enters `premium-pending` for 750 ms while procedural geometry remains visible.
4. Stable coverage then becomes `premium` and suppresses the procedural copy.
5. Coverage loss enters `procedural-recovery` immediately, then applies a 1,200 ms re-admission
   cooldown before premium can take ownership again.

Candidate signatures prevent a coverage revision from rebuilding a tile unless its actual
procedural/premium membership changed. Pending and recovery counts are exposed in F2 telemetry.

This gives the handoff asymmetric hysteresis: conservative premium admission, immediate procedural
recovery, and no provenance-only suppression.
