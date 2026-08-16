# Planetary Environment Architecture

Jet Legends Phase 4 evolves the existing globe, semantic world, volumetric cloud renderer,
flight model and performance governor around one shared `PlanetaryState`. It does not create a
second world stack. The state is a set of bounded, synchronously sampled fields fed by offline
tiles or asynchronous cache providers.

## Authority graph

| Domain           | Runtime field                               | Authority order                                                                   | Honest fallback                             |
| ---------------- | ------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------- |
| Inland water     | `WaterStateField`                           | Overture water → HydroLAKES → HydroRIVERS → JRC GSW → DEM hydrology → Cesium mask | dry/unknown                                 |
| Bathymetry       | `BathymetryField`                           | semantic → Cesium World Bathymetry 2426648 → optional GEBCO sampler contract      | 3,800 m estimated abyss                     |
| Ocean appearance | `OceanAppearanceField`                      | configured Copernicus Marine cache → semantic                                     | broad latitude climatology                  |
| Waves/currents   | `OceanPhysicsField`                         | configured Copernicus Marine cache → NWP                                          | wind-derived compact spectrum, zero current |
| Regional style   | `RegionalCharacterField`                    | Overture infrastructure/places/land-use/land-cover evidence                       | neutral latitude profile                    |
| Weather          | `WeatherObservationField`                   | surface/Open-Meteo plus configured NWP cache                                      | manual preset                               |
| Clouds           | `CloudObservationField` + `CloudStateField` | configured satellite analysis cache + weather/NWP                                 | existing weather-driven volume field        |
| Atmosphere       | `AtmosphericFlowField`                      | configured cache → keyless Open-Meteo GFS pressure columns                        | altitude-adjusted surface weather           |

An unavailable source produces no authoritative tile or observation. A fallback always reports its
own provenance; it is never relabelled as the missing real product.

## Static data pipeline

Large static products are not browser inputs. The repository provides importers that emit compact
Web-Mercator z/x/y JSON/JLST-compatible tiles:

```text
HYDRORIVERS_SOURCE=/absolute/source \
HYDRO_OUTPUT_ROOT=public/data/hydrology npm run data:hydrology:rivers

HYDROLAKES_SOURCE=/absolute/HydroLAKES_polys_v10_shp.zip \
HYDRO_OUTPUT_ROOT=public/data/hydrology npm run data:hydrology:lakes

JRC_GSW_ROOT=/absolute/export \
HYDRO_OUTPUT_ROOT=public/data/hydrology npm run data:hydrology:surface-water
```

The HydroRIVERS and HydroLAKES importers accept a `.shp`, directory, GeoJSON/NDJSON, or the downloaded
ZIP directly. ZIP archives are extracted into a temporary directory and shapefiles are streamed with
the `shapefile` package; GDAL is no longer a production prerequisite. Features are spooled into
bounded per-tile batches instead of accumulating the global dataset in memory. Import reports record
the actual resolved DBF fields and counts, and no field is invented. `import-jrc-gsw.mjs` accepts a
pipeline-produced JSON point export containing `occurrence` and `seasonality`. If it sees only raw
GeoTIFFs it stops with preprocessing instructions; raw global rasters are never sent to the browser.

The semantic manifest remains backward compatible. Optional endpoints are `water`, `bathymetry`,
`infrastructure`, `landUse`, `landCover`, `places`, `hydroRivers`, `hydroLakes`, and `surfaceWater`. Exact adaptive
leaf indexes can be supplied under the existing `tileIndex`. Absence means unavailable, not empty
worldwide coverage.

Recommended local source roots (all ignored by Git):

```text
data/hydrorivers/
data/jrc-gsw/
data/ghsl/
data/worldcover/
data/copernicus-marine/
```

## Hydrology

`HydroGraph` keeps globally stable reach and boundary-node IDs across resident tiles. It provides
nearest-reach, direction, discharge-derived width and flow estimates. `HydrologySystem` continues to
stream and render its tested DEM drainage field as a refinement/fallback, but gameplay consumers can
now use the fused `sampleWaterAt` result. `HydroLakeField` preserves HydroLAKES identity, name, area,
elevation, mean depth, volume, shoreline, type and discharge when those DBF values exist. Stable tile
ownership removes duplicate polygon identities while retaining cross-tile coverage. JRC occurrence
supplies persistence and seasonality. The existing semantic residency loop streams river, lake and
JRC leaves around the aircraft and predicted corridor; there is no global in-memory water layer.

## Ocean

The former translated 60 km square plane is gone. The Three-world near ocean is four concentric
annular clipmap rings (up to 92 km) whose vertices follow Earth curvature and whose outer edge can
fade into the global globe representation. The local shader reads the same appearance and macro wave state as `OceanState`.
Depth changes a bounded shoaling term. `OceanWaveState` converts an observed significant height,
period and direction into five deterministic components.

The ring is composited in a dedicated overlay group above Cesium and samples a bounded 64×64
geographic mask texture. Overture water or an authoritative Cesium terrain water mask may mark ocean;
unknown samples fail closed. When the optional Cesium water-mask payload is absent but a live depth
sample proves deep ocean (at least 1,200 m, confidence at least 0.75), a 30 km maximum-radius
`cesium-bathymetry` mask may fill only that offshore neighbourhood. It is deliberately unavailable on
shelves and coasts. The fragment shader discards land/unknown cells, so the local curved surface never
uses an unmasked annulus to cover terrain. Mask updates occur only after meaningful movement or a
source revision, not per frame.

Cesium World Bathymetry asset `2426648` is sampled asynchronously into a maximum 512-cell depth cache
when the ion account can access it. The same terrain provider warms a bounded 36-tile water-mask cache.
Both paths deduplicate in-flight requests and invalidate the settled ocean mask only when new evidence
arrives; render and physics sampling remain synchronous.

Copernicus Marine ocean colour, wave and current data are discovered through the indexed
`/world/live/manifest.json`. `VITE_OCEAN_STATE_CACHE_URL` and the legacy
`/world/live/copernicus/latest.json` remain a compatibility fallback when no manifest region exists. Provider credentials and NetCDF decoding
stay on the worker. `scripts/ocean/fetch-copernicus-ocean.py` calls the official Toolbox and lets it
discover its stored credentials; Jet Legends never reads credential files. The validated worker uses
the current daily L3 multisensor reflectance product (`RRS443`, `RRS555`, `RRS670`), three-hour wave
analysis and six-hour surface-current analysis. It emits schema-v2 row-major arrays with per-product
valid times, source/native resolutions, requested ranges, timings and missing fractions. Runtime
validates a 25,000-cell residency ceiling, does not expand compact arrays into objects, bilinearly
renormalizes around missing pixels, circularly interpolates direction, and reports fresh/stale/expired
state independently for colour, waves and currents. The first cache warm is immediate; the one-minute
backoff applies only after an actual attempt. The local annular shader consumes the same state for
spectral colour, macro-wave height/direction/period, current advection, depth, shoaling and foam.

## Regional character and building grammar

`RegionalCharacterField` consumes continuous evidence: climate, precipitation, elevation,
ruggedness, GHSL-style population/built-area/night-light signals, land cover/use, road intersection
density, industrial fraction and distance to rivers/coast. It produces probabilities for materials,
roofs, density, glazing, greenery, setbacks, signage and flood adaptation. It contains no city or
country names.

The production Overture extractor and semantic builder retain bounded `water`, `infrastructure`,
`places`, `landUse`, and `landCover` themes from pinned releases. Large character themes are reduced
offline to per-leaf category histograms; precise water geometry remains intact. Regional extraction
bounds clamp ownership for large intersecting polygons, preventing irrelevant regional tile fan-out.
`RegionalEvidenceStreamer` converts the evidence into city-name-free port, tank-storage,
manufacturing, village, resort, civic, commercial, airport and park signals.

`BuildingGrammar` preserves source facade/roof values and deterministically fills only missing
attributes. The grammar is part of the stable `BuildingBlueprint`, so identity and personality persist
through settlement, cluster, massing, structural, full and facade LODs. Actual GHSL/WorldCover/Base/
Real NYC and Rotterdam Overture packs were materialized from release `2026-06-17.0`; the large packs
remain ignored raw/generated data while compact acceptance evidence is checked in.

## Weather and clouds

Open-Meteo current weather remains keyless with a 15-minute browser cache and a five-minute/25 km
refresh rule. The atmosphere can also request seven real GFS pressure levels from Open-Meteo's GFS
endpoint. Both use bounded coordinate-cell caches and in-flight request deduplication. Configured
deployment caches retain priority:

| Variable                 | Environment setting                                    | Browser cadence                                   |
| ------------------------ | ------------------------------------------------------ | ------------------------------------------------- |
| GFS column               | `VITE_GFS_NWP_CACHE_URL`                               | preferred cache, then Open-Meteo GFS              |
| ECMWF column             | `VITE_ECMWF_NWP_CACHE_URL`                             | preferred when configured                         |
| satellite cloud analysis | live manifest, then `VITE_CLOUD_OBSERVATION_CACHE_URL` | current + predicted, maximum three resident grids |
| EUMETView MTG tiles      | `VITE_EUMETVIEW_MTG_TILE_URL`                          | provider product cadence                          |

`SatelliteProviderRegistry` also declares NASA GIBS GOES-East, GOES-West, Himawari and global VIIRS
adapters and selects the lowest-latency enabled footprint. The imagery registry does not infer physical
clouds from RGB in the browser. `scripts/weather/fetch-goes-cloud.py` instead joins one timestamp-
aligned GOES-18 or GOES-19 ABI Full Disk clear-sky mask, cloud-top height, temperature, pressure, phase and
optical-depth scan from NOAA's public unsigned AWS bucket. It projects those physical L2 products to
a bounded geographic grid; raw NetCDF remains offline. The worker selects the newest scan common to
all six products, not the newest mask with mismatched or missing companions. `CloudObservationField` bilinearly samples the
grid and produces one capped macro texture. `CloudStateField` keeps spatially separate persistent
cells, confidence/age assimilates the observation, uses observed phase/top directly, and clearly marks
cloud base as inferred. The existing raymarched `CloudLayer` remains the renderer; its one-draw-call
broad deck receives the physical macro texture while meso/micro erosion remains procedural.

### Phase 4.4 live manifest and satellite authority

`LiveEnvironmentManifestProvider` owns one immutable manifest revision and retains the last valid
revision if a request, parse or validation fails. `LiveEnvironmentManifestIndex` assigns regions to
15° geographic buckets when a revision is installed. Frame-time weather and ocean lookup touches only
the current bucket; it never scans a planet-wide region array. URLs containing credential-like query
parameters are rejected. Region count, timestamps, bounds, confidence, field metadata and estimated
resident bytes are validated before the index becomes visible.

`scripts/environment/update-live-world.py` is the deployment entry point. It stages normalized
Copernicus Marine and physical satellite products below a private revision directory, validates every
cache, atomically renames the complete revision, and replaces the small manifest last. Any worker
failure removes only unpublished staging data and leaves the previous manifest intact. The default
configuration defines eight representative large Marine regions with overlap at important handoff
areas. Normalized grids are preflighted against the browser's 25,000-cell cap. Only three ocean
regions are resident: current, next predicted and the most recently useful overlap/previous region.
Aircraft motion predicts 5, 15 and, at high speed, 30 minutes ahead. Teleports reset motion rather
than constructing a request corridor across the planet. Colour, waves and currents retain separate
valid times, missing masks, compatibility windows and blend weights.

`SatelliteCloudAuthorityRouter` is the only policy layer for physical cloud observations. It scores
age, confidence, documented field completeness and geographic edge weight, blends compatible overlap
sources, and hands authority smoothly back to NWP/weather when a physical observation is stale,
unavailable or removed by a newer manifest. A resident grid can remain as last-valid refresh data,
but cannot stay authoritative after its manifest footprint disappears. The same routed observation
feeds `CloudStateField`, macro-patch reconstruction, cloud physics and telemetry; there is no provider
renderer. Placeholder schema values are not counted as observed fields and therefore cannot suppress
model optical depth.

The NOAA worker uses public unsigned Level-2 scientific products for GOES-18 and GOES-19. The
EUMETSAT converter accepts geographically reprojected Data Store/Data Tailor CLM + CTTH and optional
OCA scientific NetCDF only; it refuses RGB/WMS pixels, undocumented class codes and misaligned
grids. MTG physical products are conditional on deployment credentials. JMA Himawari HCAI is
runtime-compatible with the normalized schema, but its real-time distribution requires an
authorized account; the public build reports NWP fallback rather than pretending imagery is cloud
physics.

Provider contracts were checked against the official
[EUMETSAT CLM/CLA guide](https://user.eumetsat.int/resources/user-guides/mtg-fci-l2-clm-and-cla-data-guide),
[EUMETSAT OCA guide](https://user.eumetsat.int/resources/user-guides/mtg-fci-l2-oca-data-guide),
[EUMETSAT Data Store guide](https://user.eumetsat.int/resources/user-guides/data-store-detailed-guide),
and [JMA HCAI product page](https://www.data.jma.go.jp/mscweb/en/product/product_HCAI.html).

## Atmospheric flow and aircraft environment

`AtmosphericFlowField` log-interpolates pressure between cached NWP levels and exposes east/north/up
wind, vertical shear, temperature, moist-air density, Sutherland viscosity, speed of sound, humidity
and turbulence. Without NWP it uses a bounded altitude veer and speed profile over current weather.
`applyTerrainFlowModifier` adds boundary-layer friction, orographic vertical motion, roughness
turbulence and coastal/urban hooks. `applyConvectiveFlowModifier` adds a bounded updraft/turbulence
term only inside the shared cloud layer, using its liquid/ice path and precipitation. This is an
evidence-constrained terrain/convection approximation, not a real-time Navier-Stokes solver.

One `AeroEnvironmentSample` enters `FlightDynamics`. Ground velocity minus its world wind vector is
still calculated exactly once. Density and speed of sound come from the same sample used by effects.
`AerodynamicSurrogate` is a validated-data interface only: no CFD response table was supplied or
invented, so the existing analytic aerodynamics remains authoritative. Documentation and telemetry
must call this NWP flow, terrain-flow approximation and wake-vortex modelling—not “full CFD”.

`WakeVortexField` is independent of visual smoke. It derives circulation from lift, density, airspeed
and span, then models pair placement, advection, descent, core growth, shear and turbulence decay with
a hard segment bound. Bounded nearest airborne traffic now injects wakes at a governor-controlled
cadence. The player samples encounters while excluding its own emitter, and wake-induced vertical
flow and roll moment enter the environment/flight model exactly once. Contrails use ambient
temperature, humidity, pressure-context, wind and turbulence; their existing ribbons remain bounded
and advect in the same flow. `IcingEnvironmentState` exposes temperature, humidity, precipitation,
phase, liquid-water proxy and icing potential without yet modifying aircraft performance.

## Performance and cadence

`FrameBudgetGovernor` is the only visual quality manager. It now budgets river detail/radius, ocean
surface/wave/reflection detail, regional character, cloud macro/meso/raymarch/shadows, flow/terrain
detail, and wake counts. Semantic water identity, macro cloud state, current/wave authority, flow and
aircraft physics do not disappear under visual pressure.

Cesium and Three GPU timer queries are reported separately. Because they are independent WebGL
contexts without a proven serial timeline, governor pressure uses the slower context rather than the
mathematically invalid sum. Cloud ray steps and visible volume count now consume the shared render
budget. Resolution remains a late GPU lever, but reaches its visual floor under sustained GPU or
balanced overload; CPU-only pressure does not reduce fill resolution.

Network work occurs only on spatial/cadence changes. Static sources are tiled. NWP, satellite and
ocean data are bounded cache cells. The curved ocean has a fixed triangle count; its micro normals
rotate with observed wave direction, wave period controls scale/speed, steepness and shoaling bound
foam, and the canonical horizon/day state controls reflection and night luminance. Cloud raymarch steps,
hydrology geometry, building geometry and wake segments all have hard caps.

Cesium and Three each own exactly one intended runtime WebGL context. Viewer construction retains
ownership until every asynchronous setup stage succeeds, destroying the viewer on any rejected setup.
`Game`, the Cesium runtime and the Three renderer have idempotent destruction. Manual Cesium rendering
also skips transient zero-area CSS, canvas or scene drawing buffers, avoiding invalid globe-depth
framebuffer allocation while an inactive browser pane is collapsed.

The raw Phase-4 browser capture is in `benchmarks/phase4-reference-raw.json`; the Phase-4.1 capture is
in `benchmarks/phase41-reference-raw.json`. Its automated NYC
sample is explicitly marked streaming-contaminated; the later zero-queue frame is a telemetry
snapshot, not a percentile benchmark. The other requested altitude/weather contexts remain
unmeasured in this environment and are listed in that file rather than silently inferred.

## Debugging and telemetry

Development builds expose `window.__JL_PLANETARY__`:

```text
state                 shared PlanetaryState
debug.mode            active isolation name
debug.cycle()         next isolation mode
telemetry()           water/ocean/weather/cloud/flow/icing/wake snapshot
telemetry().liveRouteQa()  fixed intercontinental cache/fallback audit
```

`?planetaryDebug=...` accepts the required Phase-4 isolation labels, including `SATELLITE AUTHORITY`
and `LIVE CACHE REGIONS`. Individual renderers opt into
applicable views; the controller and telemetry provide one development-only authority instead of a
shipping debug path. World telemetry includes DEM-water regions, river reach/tile counts, ocean
triangles, bathymetry source/cache size, ocean-colour/wave/current source and timestamps. Semantic
civilization telemetry adds character cells, river reaches and JRC/river tile counts.

The two Phase 4.4 modes also mount a DEV-only equirectangular map of physical satellite footprints,
Marine coverage, active/resident/predicted regions, stale sources, uncovered fallback space, the fixed
certification route and the current observer. `runLongRouteQa()` on the debug bridge sequentially
teleports that route and records cache/authority/atmosphere/canvas lifecycle snapshots.

## Licensing and policy

- Overture tiles retain Overture and OpenStreetMap attribution from the manifest.
- HydroRIVERS/HydroSHEDS attribution must accompany imported river packs.
- JRC GSW outputs use `Source: EC JRC/Google` attribution.
- NASA GIBS imagery uses NASA GIBS attribution.
- EUMETSAT products use EUMETSAT attribution and configured terms.
- Copernicus Marine cache content retains its product metadata and valid time.
- Cesium ion provider credits remain owned by Cesium's credit display.
- Google imagery is display-only. It is never downloaded for analysis, used to derive geometry/style,
  or used to train/generate procedural palettes.

## Verified limits of this repository state

The checked-in tests validate contracts, full-archive importer behavior, authority precedence, graph
seams, masked curved ocean, terrain-water-mask sampling, wave determinism, character determinism,
observation aging, cloud assimilation, terrain flow, thermodynamic contrails, traffic wake injection
and encounter decay. The full HydroRIVERS and HydroLAKES archives were streamed and a Lower
Mississippi pack was materialized and runtime-validated. This proves bounded full-archive import plus
one regional runtime, not worldwide runtime coverage. Real NYC and Rotterdam Overture extractions were
also materialized.

Cesium bathymetry and Open-Meteo GFS were live-validated in browser. Phase 4.3.1 materialized a fresh,
timestamp-aligned six-product GOES-19 physical analysis and a real 2,745-cell Copernicus Marine North
Atlantic cache. Browser telemetry proved the real reflectance, wave, current, bathymetry, GOES and GFS
values reached their shared runtime fields. The Marine cache, raw scientific files and isolated Python
environment are deployment artifacts and remain ignored. JRC GSW is deferred and not required.
Phase 4.4 adds the atomic global manifest, bounded regional prefetch/residency and multiple physical
satellite authority contract. It does not turn the representative materialized regions into a claim
of literal worldwide scientific coverage or CFD. See
`docs/PLANETARY_WORLD_PHASE_4_4_RESULTS.md` for exact evidence and remaining limits.
