# Semantic Earth and civilization architecture

Jet Legends does not infer civilization from imagery. Cesium World Terrain owns physical height;
Sentinel-2 and local satellite providers are photography; Overture-derived versioned static tiles
own road/building semantics; Cesium OSM Buildings and Jet Legends procedural geometry are alternate
render representations; one simulation-time `NightLightingSystem` owns human activity.

## Data contract

The browser loads `SemanticWorldManifest` before any tile. It rejects unknown schema/tile versions,
the word `latest`, and non-Web-Mercator addressing. Both `RoadGraphStreamer` and
`BuildingGraphStreamer` use the same bounded fetch/decode/LRU engine. URLs are `z/x/y`, compatible
with the existing globe and imagery partition. Predictive positions are capped to three samples
from the aircraft corridor; the streamer never preloads a complete intercontinental route.
The tiler begins at the configured base level and recursively subdivides cells whose normalized
feature count exceeds the build budget. A parent or its children are emitted, never both; the
runtime probes every level advertised by the manifest so dense leaves and sparse parents can share
one release without duplicate geometry. Missing CDN tiles, including a development server's HTML
SPA fallback, are negatively cached for the life of the manifest.

`SemanticTileCodec` uses a deterministic `JLST` binary header plus canonical compact payload. The
header is worker-checkable before parsing. JSON is supported only for checked-in development
fixtures. A later packed-array payload can increment `tileFormatVersion` without exposing Overture
records to gameplay code.

The checked-in fixture uses Overture release `2026-06-17.0`; this is fixture metadata, not a runtime
constant. Production operators must provide `OVERTURE_RELEASE`. The ETL command refuses `latest`,
requires an explicit bounded extraction box, and records release, Overture schema, generation time,
Jet Legends schema, themes, validation counts, and attribution.

## RoadGraph

RoadGraph v1 accepts Overture transportation `subtype=road`. Stable Overture/GERS identity and source
provenance survive normalization. Intersections exist only through connector references; geometric
crossing alone never creates adjacency. Linear width, surface, speed, access, flag, and level rules
are preserved. Missing widths use conservative class inference with a non-authoritative confidence
tag.

The renderer batches ground-polyline surface, shoulder and marking layers per active tile. Rounded
overlapping ribbons cover junctions without a separate terrain-classified circle for every
connector. Bridge flags select a separate elevated deck batch; tunnels are suppressed rather than
painted on terrain. Screen-space projected meter width chooses hidden/far/mid/near representation.
Road lights are deterministic arc-length samples rendered as one GPU sprite collection, not point
lights or per-source-vertex objects.

## BuildingGraph

BuildingGraph retains Polygon/MultiPolygon rings, courtyards, parts, min height/floor, height/floors,
roof/facade fields, semantic class, confidence, and source identity. Parts attach by stable parent
ID. The representation policy prefers healthy Cesium OSM geometry for OSM-sourced records and uses
procedural geometry for non-OSM sources. If the OSM tileset fails, all suitable records become
procedural candidates. Approximate footprint overlap exists as an activation-time fallback, never a
per-frame matcher.

Rectangular slabs retain the existing worker-generated `EXT_mesh_gpu_instancing` fast path, now with
stable seed/archetype/floor/style instance parameters. Irregular footprints use one asynchronous
Cesium polygon batch per tile; the worker-safe pure generator also triangulates holes and emits wall
strips, facade coordinates, normals and feature IDs for the richer GLB stage. Buildings use a stable
foundation elevation and remain vertical to local gravity.

The GPW settlement code remains fallback-only. `roadAwareFallbackBuildings` refuses to run in a tile
with real footprints or without a caller-provided combined water/slope/runway/airport/pavement mask.
It ignores motorways, paths and tracks and creates deterministic frontage only where population and
road evidence agree.

## Living night

The game passes the existing simulation day fraction and canonical atmospheric darkness into one
`NightLightingSystem`. It never calls `Date.now()` for activity. Stable per-building profiles drive
aggregate, floor and window representations, with distinct residential, office, hotel, hospital,
retail, industrial and warehouse curves. Whole-building darkness, schedule offsets, floor grouping
and per-pane hashes prevent synchronized or uniformly lit cities without allocating window objects.

Black Marble is visual far imagery only: full above roughly 200 m/px and zero by 90 m/px. GPU city
clusters overlap its fade. Building aggregate, floors and windows resolve from the same state as MPP
falls. At the NYC 17.3 m/px acceptance point the pure LOD contract yields Black Marble `0`, strong
building aggregate/floors, moderate clusters and emerging windows. Cesium OSM night shading is
attached only when no tileset style is present, respecting Cesium's style/custom-shader warning.

## World modes and lifecycle

- Cesium Standard and Google Satellite Hybrid: terrain + imagery + semantic roads/buildings + OSM
  premium buildings + procedural fill + shared night.
- Google Photorealistic 3D: independent; no globe semantic geometry is overlaid.
- Google Roadmap and OSM cartographic imagery: absent from production paths.

All tile streamers abort requests and clear caches on destroy. Renderers remove/destroy tile
primitives, worker building models, shaders, sprite collections and attribution DOM. Telemetry reports
release, active tile/feature/connector counts, procedural/premium state, vertices, light instances,
clusters, and every civilization LOD weight.

## Current data-build status

The code and schemas remain global-capable through explicit regional batches, but production builds
are deliberately regional. DuckDB Spatial/httpfs was installed and the pinned Overture
`2026-06-17.0` / schema `v1.17.0` release was extracted live for the Manhattan proof box. The first
bounded run produced 25,432 roads, 41,001 connectors, 28,523 buildings, and 13,131 building parts;
the ignored `public/world/` output emitted adaptive JLST road/building tiles at levels 11–14 with
zero malformed-feature skips. Only deterministic fixtures belong in Git; live extracts and runtime
tiles remain build artifacts.

## Phase 2 runtime status

Real Polygon/MultiPolygon footprints, holes, courtyards, building parts, and flat/gabled/hipped/
pyramidal/skillion roofs now enter the same worker-built GLB and bounded GPU upload path as the
instanced rectangular fast path. Dense irregular tiles are deterministically split below the worker
safety cap. Near roads use batched ground-conforming ribbons, optional shoulders, center markings,
and rounded overlap at junctions; the GPU path remains tile-batched at every LOD. Bridge decks remain
deliberately plain and tunnels stay suppressed.

Premium suppression now waits for stable loaded Cesium OSM `elementType + elementId` matches;
unknown or unloaded coverage stays procedural, preferring a duplicate over a hole. The NYC live run
observed 13,134 loaded premium identities. F4 exposes final, imagery, RoadGraph, procedural roads,
footprints, premium, procedural fill, fallback, cluster, aggregate, floor, window, road-light, and
no-lighting isolation modes. Both premium and procedural buildings consume the same dynamic night
state. Black Marble remains visual imagery; a separately preprocessed numerical NASA radiance field
is still future data work and is not inferred from displayed pixels.

## Phase 3 performance and representation status

F2 now exposes asynchronous WebGL GPU queries, whole-frame/Cesium/Three CPU timing, Cesium commands,
primitives, selected/ready OSM tiles and triangles, Three draw calls/triangles, submitted road
geometry, and worker-produced building GLB chunks/bytes/vertices/triangles. The stabilized F4 matrix
identified near-road terrain classification as the 2,000-foot GPU bottleneck; premium-only and
procedural-building-only modes both remained above 75 fps.

Quality-aware batched road submission held HIGH at a measured 60 fps median by day and night in
the Phase 3 reference capture,
and ULTRA at a 46 fps nighttime median on the reference machine. HIGH keeps ordinary drivable
streets; ULTRA restores service/pedestrian/track coverage and a separate shoulder layer. Both omit
sub-pixel non-drivable micro-network geometry at aircraft scale.

Premium identity coverage is reference-counted per loaded Cesium content and removed on
`tileUnload`. Per-feature state moves procedural → premium-pending → premium, and immediately back
to procedural-recovery when premium coverage disappears. Admission delay and re-admission cooldown
provide asymmetric hysteresis. Candidate signatures prevent unchanged coverage revisions from
rebuilding a procedural tile. Detailed measurements are recorded in
`docs/SEMANTIC_EARTH_PHASE_3_PERFORMANCE_RESULTS.md`.
