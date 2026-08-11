# Semantic Earth Phase 3.6 — frame stability and procedural infrastructure life

Date: 2026-08-11  
Branch / starting HEAD / final HEAD: `precombat-world-pass` / `062ee15b84aa882ed084064378b042cebbe796ad` / `062ee15b84aa882ed084064378b042cebbe796ad`  
Reference data: live Overture NYC semantic world, release `2026-06-17.0`, schema `v1.17.0`

Phase 3.6 is an execution pass over the existing shared semantic world. It does not add another
world, lighting, or quality architecture. The work turns the RoadGraph, BuildingGraph, airport
catalog, dynamic night state, and shared frame governor into a more stable and visibly alive
runtime while keeping every expensive layer independently measurable.

## A. Scope and repository state

The pass implements:

- staged semantic activation and bounded procedural-building admission;
- stage-level fetch/decode/activation/worker/upload telemetry;
- topology-aware procedural road traffic;
- class-aware street lamps, intersection lamps, and a cheap aggregate road-glow layer;
- airport runway, threshold, approach, and beacon lights using the existing airport authority;
- deterministic high-rise obstruction lighting;
- independent quality budgets and debug isolation for each new life layer;
- coordinate, triangle, and encoded-byte diagnostics in the Overture tiler.

No commit was created. The working tree already contained the preceding Semantic Earth phases and
remains intentionally dirty. The aircraft physics, flight controls, camera integration, semantic
graph ownership, premium/procedural resolver, and dynamic night authority were not replaced.

## B. Baseline and reference capture

The supplied failure image is a 2048 × 1280 NYC night flight at 2,721 feet AGL, 541 knots, with a
visible 58 FPS readout. Its important visual failure is not the number 58: the street network is
weak, isolated facade/window points dominate the city, and the world lacks coherent moving and
aviation infrastructure cues.

The initial accepted live-NYC instrumented capture contained 614 frames:

| Metric | Baseline |
|---|---:|
| Median / average FPS | 119.05 / 40.75 |
| P50 / P95 / P99 / max frame | 8.4 / 66.8 / 75.0 / 91.5 ms |
| Long frames | 197 |
| CPU median / P95 | 3.7 / 66.4 ms |
| GPU median / P95 | 19.88 / 26.24 ms |
| Cesium commands / triangles | 87 / 383,358 |

The high median came from a 120 Hz browser sampling surface and plainly did not describe the whole
run. The average, P95/P99, and 197 long frames prove the real problem: large frame-time tails during
world admission. FPS is therefore reported as an observation, never as a 60 FPS engine ceiling.

## C. Bottleneck attribution

The Phase 3 isolation tools already showed imagery-only at about 91 FPS, premium buildings at 76,
procedural buildings at 82, and the former terrain-classified near-road path at 30. Phase 3.6 adds
the stage evidence that was missing from that picture:

1. Before bounded building admission, a clean live capture measured a **184.6 ms** maximum
   main-thread building activation and CPU P95 of **79.3 ms**.
2. After admission was sliced, the maximum main-thread building activation was **4.4 ms** and CPU
   P95 was **14.6 ms** in the full life-layer capture.
3. A settled no-lighting capture measured 37.91 ms median GPU time. The matched life-layer capture
   measured 38.60 ms while holding more procedural geometry. The new life systems are not the
   dominant persistent GPU cost.
4. The remaining dense-scene floor is the combined full-screen Cesium terrain/imagery/premium and
   procedural building workload. The transparent Three aircraft/HUD pass is independently scaled
   and is not evidence for reducing HUD resolution.

Worker and upload timings are asynchronous promise elapsed times. They expose latency and queue
pressure; they are not reported as equivalent main-thread stalls.

## D. Frame-stability implementation

`SemanticTileStreamer` now records fetch, decode, and activation time and bytes separately. Decoded
tiles enter a staged activation queue, with at most one semantic activation admitted per update.
Promise continuations no longer synchronously mutate the live world.

Procedural roads defer primitive rebuilding and admit one rebuild per update. City-cluster changes
are coalesced until building arrivals have been quiet for 250 ms. Premium/procedural representation
reevaluation admits one render job per frame.

The decisive building fix keeps the loaded BuildingGraph authoritative but splits each render
feature into stable slices of at most 1,024 source buildings. One slice is admitted per frame.
Irregular worker chunks use the same 1,024-building ceiling. GLB upload remains at most one per
frame under ordinary pressure, with one admission every twelve frames at a zero-upload budget so
the world cannot starve permanently.

Candidate signatures are compact deterministic hashes rather than joined lists of every building
identity. This removes another source of size-dependent main-thread work.

## E. Post-optimization no-lighting control

The accepted no-lighting control used live semantic attribution and 444 frames:

| Metric | Result |
|---|---:|
| Median / average FPS | 40.16 / 44.34 |
| P50 / P95 / P99 / max frame | 24.9 / 25.8 / 28.3 / 33.4 ms |
| Long frames | 2 |
| CPU median / P95 | 3.0 / 3.3 ms |
| GPU median / P95 | 37.91 / 41.37 ms |
| Cesium commands / triangles | 101 / 348,958 |
| Building activation max | 4.0 ms |

This is the cleanest evidence that the giant CPU activation tail was removed. It is not a claim
that the Retina NYC scene now meets 60, 90, 120, or 144 FPS.

## F. Road lighting

Road illumination is deterministic and derived from the live RoadGraph:

- motorway, trunk, primary, secondary, tertiary, residential, and service classes receive distinct
  stable spacing and eligibility;
- class, width, bridge state, settlement intensity, and regional emission affect probability;
- tunnel, indoor, and abandoned segments are explicitly suppressed;
- lamps are sampled by arc length and offset to alternating road sides;
- major connectors with degree three or greater receive intersection lamps;
- rural roads are conservatively suppressed;
- a single non-terrain `PolylineCollection` supplies low-cost connected corridor glow while the
  existing ground-polyline/ribbon road geometry remains the authoritative surface.

The first implementation used a second terrain-classified glow pass. It looked correct but was
rejected because it recreated the known ground-classification GPU cost. The accepted aggregate
glow uses shared material state and no second terrain classification.

The governor protects major aggregate glow longer than individual lamps. Lamp density and lamp
detail radius are independent controls. A representative full capture contained 842 street and
intersection lamps and 5,986 aggregate-glow vertices.

## G. Procedural traffic

`RoadTrafficSystem` is a deterministic, low-frequency simulation authority over RoadGraph topology.
It pre-indexes connector adjacency, respects one-way direction, chooses stable continuations at
connectors, samples route distance by arc length, and varies density and speed by road class,
settlement intensity, local time, regional emission, and frame budget.

The far cue is the aggregate corridor glow. The individual cue is one batched Cesium billboard
collection per active tile containing paired white headlights and red taillights. Positions update
at 10 Hz; there are no per-vehicle entities or PointLights. Major corridors retain a small midnight
activity floor. Tests cover deterministic output, one-way continuation, time response, and
monotonic 500/1,000/2,500/5,000-segment scaling.

The accepted full capture contained 130 traffic streams. Detailed vehicle meshes are intentionally
not part of this pass.

## H. Airport lighting

The existing streamed airport catalog and `CesiumAirportLayer` remain authoritative. Each active
airport owns one `PointPrimitiveCollection`; only runways declared `lighted` receive fixtures.
Generated fixtures include:

- runway edge lights;
- restrained centerline lights;
- green threshold lights;
- conservative symmetric approach-light points;
- one airport beacon.

The layer creates no per-light PointLight and removes its collection when the airport unloads.
Night factor, debug visibility, and detail radius come from the existing dynamic night and shared
governor. The fixture count is deterministic and unit tested.

Taxiway and apron lights were not invented because the current airport catalog has no authoritative
taxiway/apron geometry. Existing imagery and runway markings remain the surface authority.

## I. Obstruction lighting

Procedural buildings at or above 120 metres receive deterministic profiles. Height controls the
number of red fixtures; very tall structures may receive a sparse white strobe. Stable identity
controls phase and period, so every client sees the same pattern. All fixtures for a render slice
share one `BillboardCollection`, update at 10 Hz, and use a governor-controlled detail radius.
Low-rise buildings receive none.

The full accepted capture contained 152 procedural obstruction lights. Premium-only towers are not
yet sampled by this system; it currently covers the procedural authority only.

## J. Final accepted performance comparison

| Capture | Frames | P50 | P95 | P99 | Max | Long | CPU P95 | GPU median | Commands |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Initial live NYC | 614 | 8.4 | 66.8 | 75.0 | 91.5 | 197 | 66.4 | 19.88 | 87 |
| Pre-staged clean NYC | 385 | 25.0 | 75.1 | 83.4 | 91.6 | 150 | 79.3 | 34.72 | 134 |
| No-lighting, staged | 444 | 24.9 | 25.8 | 28.3 | 33.4 | 2 | 3.3 | 37.91 | 101 |
| Full life, staged | 516 | 25.0 | 25.8 | 33.3 | 34.1 | 5 | 14.6 | 38.60 | 138 |

The last two captures are not pixel-identical: the full run had 564,181 procedural building
vertices resident versus 497,783 in the no-lighting control. The approximately 0.69 ms median GPU
difference is therefore an indicative upper bound, not a laboratory A/B attribution.

The earlier valid polyline-life run reached a 59.88 FPS median with P95 24.9 ms and zero long
frames on a different online-provider state. It is retained in the raw data as evidence, but is not
substituted for the more demanding final scene.

## K. NYC visual result

In the accepted live NYC view, amber corridor glow now traces connected road structure instead of
reading as isolated facade dots. Individual street/intersection lamps sit over that hierarchy;
traffic contributes paired moving direction cues; tall procedural buildings add sparse aviation
beacons. The result materially addresses the supplied image's weak-network failure without turning
every road vertex or building into a dynamic light.

The visual hierarchy remains altitude-dependent: aggregate glow survives first, individual traffic
and lamps are removed by distance/pressure, and detailed road surfaces continue to use the existing
RoadGraph LOD.

## L. Geographic QA status

Phase 3.5 already produced and validated twelve live Overture packs: Tokyo, Dubai, Mumbai, London,
Setagaya, Croydon, Marfa, Lititz, Zermatt, Monterey, Rotterdam, and Heathrow. They have zero skipped
malformed features and zero missing connector references.

For Phase 3.6, NYC is the only accepted end-to-end visual and performance proof. A fresh Tokyo run
activated real semantic data but the frozen browser camera showed only sky, so it was rejected as
visual evidence. A Dubai retry did not retain valid semantic attribution and was also rejected.
Consequently five-city/high-refresh visual acceptance is **not complete** in this pass.

## M. Streaming and complexity evidence

The full accepted capture reported:

| Stage | Road max | Building max |
|---|---:|---:|
| Fetch | 582.9 ms | 464.2 ms |
| Decode | 15.6 ms | 15.5 ms |
| Main-thread activation | 8.1 ms | 4.4 ms |
| Worker elapsed | — | 1,347.3 ms |
| Upload elapsed | — | 918.2 ms |

Fetch, worker, and upload elapsed time can overlap rendered frames. The bounded activation columns
are the relevant main-thread result.

The semantic tiler now accepts maximum-feature, maximum-coordinate, and maximum-estimated-triangle
budgets. Validation emits encoded bytes plus road vertices/connectors/triangles, building outer-ring
vertices, holes, multipolygons, parts, and estimated triangles. Subdivision occurs when any budget
is exceeded. The fixture build completes with zero skipped records and zero missing connector
references.

## N. Governor, telemetry, and isolation

The shared target-relative governor now controls road glow density/radius, street-lamp
density/radius, traffic flow/radius/count, airport-light radius, obstruction-light radius, building
detail, window detail, cluster density, SSE, and GPU-upload admission. Under proven GPU pressure,
Cesium's full-screen drawing buffer may reduce farther than the transparent Three aircraft layer.
The DOM HUD stays at CSS/device resolution and is never rendered into the reduced world buffer.

F2 telemetry exposes semantic queue depth, activation pending count, fetch/decode/activation
maxima, worker/upload maxima, transferred bytes, life-layer counts, actual CSS/DPR values, and both
Cesium and Three drawing-buffer sizes.

F4 can isolate the prior modes plus `road-glow-only`, `streetlamps-only`, `traffic-only`,
`airport-lights-only`, and `obstruction-lights-only`. Development URLs can set
`civilizationDebug=<mode>` for repeatable capture. Civilization startup failures also create a
hidden `data-jl-semantic-error` diagnostic instead of silently disappearing from automation.

## O. Verification and remaining limits

- Production build: pass.
- TypeScript no-emit check: pass.
- Changed-file lint: pass.
- New infrastructure and airport unit tests: pass.
- Full suite: 824 passed; the same two pre-existing `ZenAutopilot` assertions fail.
- Full repository lint: only the eleven known pre-existing `no-explicit-any` errors remain in
  `tests/unit/__probe.test.ts` and `tests/unit/visualPoseInvariance.test.ts`.
- Overture fixture build with complexity diagnostics: pass, zero skipped and zero missing refs.

Known limits:

- The accepted browser captures establish a 40 FPS-class dense Retina floor on this online scene,
  not 60/90/120/144 acceptance. A 120 Hz rAF surface does not prove sustained 120 FPS.
- Online Cesium provider state varied between runs. Captures without live Overture attribution or
  non-zero semantic/Cesium telemetry are explicitly rejected in the raw benchmark file.
- The latest larger Cesium-only dynamic-resolution range is implemented and unit/type verified, but
  its browser retry was rejected after the online world fell back to zero semantic telemetry.
- Aggregate road glow is not terrain-clamped; in steep terrain it may require sampled elevations.
- Taxiway/apron lighting and premium-only obstruction lights await authoritative geometry/identity
  inputs.
- Traffic is a batched light-stream model, not a close-up vehicle simulation.
- Numerical Black Marble / `NightEmissionField` remains outside this pass.

Raw accepted and rejected measurements are in `benchmarks/phase36-reference-raw.json`.
