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

The renderer batches one ground-polyline primitive and one connector-patch primitive per active
tile. Surface roads conform through Cesium ground geometry. Bridge flags select a separate elevated
deck batch; tunnels are suppressed rather than painted on terrain. Screen-space projected meter
width chooses hidden/far/mid/near representation. Road lights are deterministic arc-length samples
rendered as one GPU sprite collection, not point lights or per-source-vertex objects.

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

The code and schemas are global-capable through explicit regional batches. This repository contains
only deterministic NYC, suburban, small-town and rural fixtures. No full-planet Overture artifacts
were generated or committed. The extraction CLI requires DuckDB Spatial/httpfs; DuckDB was not
installed in the implementation environment, so live GeoParquet extraction was not executed here.

## Known first-generation limits

The v1 road renderer uses Cesium ground-polyline batches rather than a bespoke near-field ribbon and
marking mesh. Bridge decks preserve separation but are deliberately plain; tunnels are suppressed.
The building schema retains five roof families, but the current procedural GPU output is flat-roofed.
Irregular runtime geometry is tile-batched, although its richer pure polygon generator is not yet
wired into the existing worker GLB upload path. Debug telemetry is implemented; the full requested
set of isolation/debug render modes is not. Premium/procedural suppression is provenance-first and
only approximately spatial where provenance is missing, so feature-level Cesium coverage gaps can
still suppress a procedural candidate. Black Marble remains visual imagery; no numerical radiance
dataset was built in this pass.
