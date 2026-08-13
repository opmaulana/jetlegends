# Planetary World Phase 4.2 production activation

Captured 2026-08-13 on `precombat-world-pass`, starting from `95a5636`. This report distinguishes
full-archive import, regional materialization, live runtime validation and provider contracts. It does
not turn a configured adapter into a claim that its upstream product was observed.

## Production datasets

| Dataset                  | Version/source and purpose                                                                                                                                         | Local input / command / output                                                                                                          | Runtime authority and fallback                                                                           | Verified state                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| HydroRIVERS              | v1.0, HydroSHEDS; directed river identity, hierarchy, discharge and basin topology. Attribution: HydroRIVERS / HydroSHEDS.                                         | `/Users/op_maulana/Downloads/HydroRIVERS_v10_shp.zip`; `npm run data:hydrology:rivers`; ignored `public/world/v1/hydro-v1/mississippi/` | Below precise Overture water; above DEM drainage.                                                        | Full archive streamed; 8,477,883 records scanned, 35,185 regional reaches, 43 z8 tiles, 152.066 s, 193,232,896-byte peak RSS. Runtime validated. |
| HydroLAKES               | v1.0, HydroSHEDS; stable lake polygons and physical attributes. Attribution: HydroLAKES / HydroSHEDS.                                                              | `/Users/op_maulana/Downloads/HydroLAKES_polys_v10_shp.zip`; `npm run data:hydrology:lakes`; same ignored regional pack                  | Below Overture water; above rivers/JRC/DEM for polygon identity.                                         | Full archive streamed; 1,427,688 records scanned, 4,912 regional lakes, 44 z8 tiles, 84.489 s, 229,785,600-byte peak RSS. Runtime validated.     |
| Overture Maps            | release `2026-06-17.0`, schema v1.17.0; transportation, buildings, water and regional semantic evidence. Overture/OpenStreetMap attribution retained in manifests. | `scripts/overture/extract-overture.mjs` and `build-semantic-tiles.mjs`; ignored `public/world/v1/2026-06-17.0/{nyc,rotterdam}-phase42/` | Precise local water and explicit regional character evidence; neutral deterministic grammar when absent. | Real NYC and Rotterdam regional packs materialized and validated.                                                                                |
| Cesium World Bathymetry  | ion asset 2426648; terrain depth and terrain water mask. Credits remain in Cesium display.                                                                         | Asynchronous runtime request; no raw data committed.                                                                                    | Semantic bathymetry first; climatological abyss only when no real depth is resident.                     | Live NYC sample returned 19.5 m with source `cesium-world-bathymetry`; bounded caches and request telemetry verified.                            |
| Open-Meteo GFS           | `gfs_seamless`; seven native pressure levels for wind, temperature, humidity, geopotential height and vertical velocity.                                           | Runtime `/v1/gfs`, 15-minute/64-cell cache; configured deployment cache remains preferred.                                              | NWP pressure column above altitude-adjusted surface-weather fallback.                                    | Actual response and browser flow timestamp validated; the broker did not expose a model-run timestamp, which telemetry states explicitly.        |
| NASA GIBS GOES imagery   | GOES East/West Band 13 imagery selection; NASA GIBS attribution.                                                                                                   | Runtime imagery URL registry.                                                                                                           | Visual provider selection only; physical cloud analysis requires `VITE_CLOUD_OBSERVATION_CACHE_URL`.     | Provider selection validated. **Actual GOES cloud observations were not assimilated.**                                                           |
| Copernicus Marine        | intended ocean colour, waves and currents through a server-side subset/cache. Copernicus attribution/product metadata required.                                    | Raw root convention `data/copernicus-marine/`; runtime `VITE_OCEAN_STATE_CACHE_URL`.                                                    | Latitude colour, wind-derived macro waves and zero current when absent.                                  | Provider/cache contract hardened, but no credentials or cache were configured. **No live Copernicus claim.**                                     |
| JRC Global Surface Water | optional persistence/seasonality refinement. Attribution: Source: EC JRC/Google.                                                                                   | `JRC_GSW_ROOT=... npm run data:hydrology:surface-water`                                                                                 | Below Overture/HydroLAKES/HydroRIVERS.                                                                   | **DEFERRED — NOT REQUIRED.**                                                                                                                     |

Generated production packs and raw archives remain ignored; compact counts and performance evidence
are tracked under `benchmarks/`.

## Overture production extractions

NYC (`[-74.03, 40.70, -73.97, 40.78]`) extracted 25,432 roads, 41,001 connectors, 28,523 buildings,
13,131 parts, 199 water, 49,985 infrastructure, 120,779 places, 8,765 land-use and 72 land-cover
records. The 107 MB pack uses adaptive road/building leaves and offline category histograms rather
than retaining 120,779 POIs in browser memory.

Rotterdam (`[4.35, 51.88, 4.43, 51.94]`) extracted 10,204 roads, 15,098 connectors, 40,451 buildings,
380 parts, 591 water, 12,765 infrastructure, 3,831 places, 3,074 land-use and 142 land-cover records.
Its normalized 39 MB pack contains one road tile, 14 adaptive building tiles and one owned tile for
each evidence theme. Regional-bound clamping prevents a valid North Sea polygon from duplicating its
full geometry into irrelevant tiles.

## Runtime activation

- The Lower Mississippi browser run held 10 river tiles / 910 reaches and 10 lake tiles / 48 lakes in
  six batches. `CesiumHydroRenderer` uses discharge/order-aware widths and shared materials; the
  spatial `HydroGraph` retains downstream identity and bounded nearest-reach lookup.
- Overture water invalidates the settled ocean mask when asynchronous semantic tiles arrive. In NYC,
  the mask changed from fail-closed zero coverage to `overture-water` with about 15.6–17.1% coverage.
  Cesium terrain water masks now provide a second real, bounded mask source.
- Bathymetry, ocean-state and terrain-mask requests deduplicate by cell/tile, retain stale valid cache
  values during refresh, and never fetch per frame. Shelf/deep-ocean teleport presets expose the
  source, depth, mask, requests, cache hits, pending work and failures in development telemetry.
- Real Overture infrastructure, places, land use and land cover drive continuous port, tank-storage,
  manufacturing, village, resort, civic, commercial, airport and park scores. No city-name switches
  exist. Stable seeds preserve building identity while the grammar varies industrial modules, tanks,
  hangars, civic symmetry and resort balconies.
- Open-Meteo GFS supplies the production pressure-column fallback. `AtmosphericState` propagates flow
  validity and model-run provenance into the same wind/thermodynamic field consumed by flight,
  contrails, wake and icing. The analytic aerodynamic model remains authoritative; no CFD table was
  invented.

## Performance evidence

| Scene                                                            |  Median / average / 1% low |      P95 / P99 | Queue / long frames | Result |
| ---------------------------------------------------------------- | -------------------------: | -------------: | ------------------: | ------ |
| Lower Mississippi, 1,500 m, Ultra, real HydroRIVERS + HydroLAKES |  65.79 / 78.67 / 56.18 FPS | 17.4 / 17.8 ms |               0 / 0 | Pass   |
| NYC dense night, real Overture pack, Ultra                       | 119.05 / 95.61 / 57.14 FPS | 16.9 / 17.5 ms |               0 / 0 | Pass   |

NYC used 461 draw calls, 568,997 triangles, CPU P95 8.7 ms, Cesium GPU P95 8.01 ms and Three GPU P95
6.70 ms. The accepted capture was from a fresh browser context after warmup. A later attempt to add
open-ocean visual evidence exhausted the browser host's available WebGL contexts and failed before the
application launched; it is not counted as a product regression or acceptance sample.

## Verification

- TypeScript project build/typecheck: pass.
- ESLint: pass.
- Vite production build: pass; the existing 5.26 MB main-chunk warning remains.
- Focused hydrology, ocean, character, weather, atmosphere and flight verification: 92 pass.
- Full suite: 895 pass, 2 fail. Both are the reproduced, untouched `zenAutopilot.test.ts` baseline
  failures: takeoff phase `approach` versus expected `climb`, and climb-command step 0.178 versus the
  `< 0.012` assertion. No unrelated autopilot code was changed.
- `git diff --check`: pass at each production commit checkpoint and final verification.

## Remaining limitations

- The full requested worldwide/altitude/weather matrix was not captured. The two settled scenes above
  are the performance evidence; no unmeasured matrix cell is inferred.
- Copernicus credentials and a subset cache were absent, so real ocean colour, observed macro waves
  and surface currents did not reach runtime. Existing fallbacks remain visibly and physically honest.
- NASA GIBS GOES imagery selection is live-capable, but no physical GOES-derived cloud-analysis cache
  was configured. The actual observation timestamp and satellite-constrained CloudState acceptance
  therefore remain open.
- Cesium bathymetry was live-validated in NYC. The newly added terrain water-mask and Atlantic
  shelf/deep presets passed unit/type validation, but the final browser-host WebGL exhaustion prevented
  a fresh open-ocean visual capture.
- This pass proves full-archive hydrology import and regional runtime packs, not worldwide runtime
  coverage. It does not claim real-time CFD, and icing remains an environmental state rather than an
  aircraft-performance modifier.
