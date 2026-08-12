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
| Regional style   | `RegionalCharacterField`                    | tiled GHSL/land-use/land-cover/places signals                                     | neutral latitude profile                    |
| Weather          | `WeatherObservationField`                   | surface/Open-Meteo plus configured NWP cache                                      | manual preset                               |
| Clouds           | `CloudObservationField` + `CloudStateField` | configured satellite analysis cache + weather/NWP                                 | existing weather-driven volume field        |
| Atmosphere       | `AtmosphericFlowField`                      | configured GFS/ECMWF column cache                                                 | altitude-adjusted surface weather           |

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
geographic mask texture. Overture water or an authoritative Cesium ocean sample may mark ocean;
unknown samples fail closed. The fragment shader discards land/unknown cells, so the local curved
surface never uses an unmasked annulus to cover terrain. Mask updates occur only after meaningful
movement, not per frame.

Cesium World Bathymetry asset `2426648` is sampled asynchronously into a maximum 512-cell cache when
the ion account can access it. The render/physics field remains synchronous. No claim is made that the
asset was available during automated unit tests.

Copernicus Marine ocean colour, wave and current data use `VITE_OCEAN_STATE_CACHE_URL`, a
deployment-owned spatial subset endpoint. Provider credentials and NetCDF decoding stay on the
server. Expected response values include spectral `rrs443`, `rrs560`, `rrs665`, optional chlorophyll
and suspended matter, current east/north components, significant wave height, period, direction and
valid time.

## Regional character and building grammar

`RegionalCharacterField` consumes continuous evidence: climate, precipitation, elevation,
ruggedness, GHSL-style population/built-area/night-light signals, land cover/use, road intersection
density, industrial fraction and distance to rivers/coast. It produces probabilities for materials,
roofs, density, glazing, greenery, setbacks, signage and flood adaptation. It contains no city or
country names.

The Overture extractor and semantic builder now retain bounded `water`, `infrastructure`, `places`,
`landUse`, and `landCover` themes. `RegionalEvidenceStreamer` converts their categories and geometry
into city-name-free regional signals. Overture evidence improves the field when present; absent GHSL
or WorldCover values retain their neutral/fallback provenance.

`BuildingGrammar` preserves source facade/roof values and deterministically fills only missing
attributes. The grammar is part of the stable `BuildingBlueprint`, so identity and personality persist
through settlement, cluster, massing, structural, full and facade LODs. Actual GHSL/WorldCover/Base/
Places tiles were not supplied for this workspace; their signal field and manifest contracts are
implemented, while current checked-in fixtures exercise neutral/explicit sample profiles.

## Weather and clouds

Open-Meteo remains the keyless current-weather fallback with a 15-minute browser cache and a five-
minute/25 km refresh rule. Optional scientific providers use bounded deployment endpoints:

| Variable                 | Environment setting                | Browser cadence                           |
| ------------------------ | ---------------------------------- | ----------------------------------------- |
| GFS column               | `VITE_GFS_NWP_CACHE_URL`           | movement/weather refresh, never per frame |
| ECMWF column             | `VITE_ECMWF_NWP_CACHE_URL`         | preferred when configured                 |
| satellite cloud analysis | `VITE_CLOUD_OBSERVATION_CACHE_URL` | movement/weather refresh                  |
| EUMETView MTG tiles      | `VITE_EUMETVIEW_MTG_TILE_URL`      | provider product cadence                  |

`SatelliteProviderRegistry` also declares NASA GIBS GOES-East, GOES-West, Himawari and global VIIRS
adapters and selects the lowest-latency enabled footprint. The imagery registry does not infer physical
clouds from RGB in the browser. A deployment analysis service must provide low/mid/high masks,
optical thickness, cloud-top temperature and optional motion vectors. `CloudStateField` age/confidence
weights observations and exponentially assimilates them instead of replacing the sky. The existing
raymarched `CloudLayer` remains the renderer; macro coverage, optical density, phase, motion and broad
decks now come from that shared state, while meso/micro erosion remains procedural.

## Atmospheric flow and aircraft environment

`AtmosphericFlowField` interpolates cached NWP pressure levels and exposes east/north/up wind,
temperature, pressure, density, humidity and turbulence. Without NWP it uses a bounded altitude veer
and speed profile over current weather. `applyTerrainFlowModifier` adds boundary-layer friction,
orographic vertical motion, roughness turbulence and coastal/urban hooks. This is an evidence-
constrained terrain-flow approximation, not a real-time Navier-Stokes solver.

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
ocean data are bounded cache cells. The curved ocean has a fixed triangle count; cloud raymarch steps,
hydrology geometry, building geometry and wake segments all have hard caps.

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
```

`?planetaryDebug=...` accepts the required Phase-4 isolation labels. Individual renderers opt into
applicable views; the controller and telemetry provide one development-only authority instead of a
shipping debug path. World telemetry includes DEM-water regions, river reach/tile counts, ocean
triangles, bathymetry source/cache size, ocean-colour/wave/current source and timestamps. Semantic
civilization telemetry adds character cells, river reaches and JRC/river tile counts.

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

The checked-in tests validate contracts, ZIP/fixture tiling, authority precedence, graph seams,
masked curved ocean, wave determinism, character determinism, observation aging, cloud assimilation,
terrain flow, thermodynamic contrails, traffic wake injection and encounter decay. The downloaded
HydroRIVERS and HydroLAKES archives were inspected and their real schemas drive the importers, but a
multi-gigabyte worldwide generated tile pack is deliberately not committed and was not fully imported
during this pass. Fixture production runs prove both streaming pipelines; they do not prove global
visual coverage or a global tile count.

No live Overture S3 extraction, GHSL/WorldCover pack, Copernicus Marine cache, GFS cache or satellite
analysis endpoint was configured for this workspace. The runtime contracts and fail-closed fallbacks
are implemented, but this state does not claim live provider validation, real worldwide regional
character, real ocean colour/current/waves, or CFD accuracy. The masked local ocean is now composited
over Cesium, but it remains invisible where neither semantic water nor the Cesium mask supplies
authoritative ocean evidence. See `docs/PLANETARY_WORLD_PHASE_4_1_RESULTS.md` for measured performance
and the remaining acceptance gaps.
