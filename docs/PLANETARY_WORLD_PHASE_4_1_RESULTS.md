# Planetary World Phase 4.1 production and performance pass

Captured 2026-08-12. This report separates implemented contracts from live-provider or worldwide
coverage claims.

## Git baseline

- Starting branch: `precombat-world-pass`
- Starting HEAD: `c29d5f4aba7ae7ebaa86f0a59de77bc1b7a057b0` (`DOCS`)
- Starting state: clean, six local commits ahead of `origin/precombat-world-pass`
- No reset or push was performed.

The ending commit IDs belong in the final handoff after the verified changes are committed.

## Performance result and root cause

The previous Phase-4 settled panel showed 39 FPS with Cesium/Three GPU timers of 24.7/10.9 ms. The
principal limitation was full-screen Retina fill and dual-renderer composition, amplified by cloud,
transparent/night detail, terrain/3D-tile SSE and overdraw. The old telemetry added timers from two
independent WebGL contexts, although those queries do not establish a serial wall-time relationship.
That sum was useful as an alarm but not a defensible frame-budget number.

Phase 4.1 reports each context and feeds the slower timer to the one shared governor. Under sustained
GPU or balanced pressure the governor sheds cloud micro detail and reflections first, then allows the
Cesium/Three resolution budget to reach its protected floor. CPU, streaming and memory paths keep
different levers. Cloud ray steps and active volumes now actually consume that budget; previously the
cloud budget existed only on paper.

Accepted settled NYC high-altitude daylight result:

| Metric                  |      Phase 4 reference |             Phase 4.1 |
| ----------------------- | ---------------------: | --------------------: |
| FPS                     |    39 visible snapshot |          60.24 median |
| Average FPS             |           not captured |                 45.11 |
| 1% low                  |           not captured |                 16.86 |
| P50 / P95 / P99         |           not captured | 16.6 / 58.3 / 59.3 ms |
| CPU median / P95        |  9.9 ms snapshot / n/a |         9.3 / 54.3 ms |
| Cesium GPU median / P95 | 24.7 ms snapshot / n/a |        7.71 / 9.73 ms |
| Three GPU median / P95  | 10.9 ms snapshot / n/a |      13.45 / 16.04 ms |
| Resolution scale        |           not captured |         0.932 average |
| Draw calls / triangles  |           not captured |         425 / 228,490 |
| Streaming queue         |       zero at snapshot |          zero maximum |

This meets the requested settled median floor for that one measured context and materially improves
the earlier 39 FPS snapshot. It does **not** meet a production-quality tail-latency standard: average,
1% low and P95 show recurring ~58 ms CPU-side stalls. The observed load diagnostics include multi-
second fetch/upload maxima before warmup. No per-subsystem additive saving is claimed because the
available isolation captures did not settle at identical governor pressure, and independent renderer
GPU timers cannot be summed into wall time.

The NYC 10k/night/mixed-cloud run reached 57.80 median but remained streaming-contaminated (queue 7
and premium representations pending), so it is not acceptance evidence. The complete raw records and
unmeasured matrix are in `benchmarks/phase41-reference-raw.json`.

## Production hydrology

### HydroRIVERS

- Source present: HydroRIVERS v1.0 shapefile ZIP, 519 MB.
- DBF record count observed from its header: 8,477,371.
- The importer streams ZIP/shapefile/GeoJSON input without GDAL, spools bounded batches, duplicates
  cross-tile reaches for continuity and preserves `HYRIV_ID`, downstream/main-river identity, orders,
  discharge, upstream/catchment area, basin, and outlet/headwater distance.
- Fixture verification: two reaches emitted to two z8 tiles.
- Worldwide generated tile count and browser resident count: not measured; the global pack was not
  materialized into the repository.

### HydroLAKES

- Source present: HydroLAKES polygon v1.0 shapefile ZIP, 782 MB.
- DBF record count observed from its header: 1,427,688.
- The importer preserves real ID, name, area, elevation, mean depth, volume, shoreline, lake type and
  discharge. Runtime polygon sampling uses stable duplicate ownership and has higher authority than
  HydroRIVERS without requiring JRC GSW.
- Fixture verification: one lake emitted to one z8 tile and passed identity/containment tests.
- Worldwide generated tile count and browser resident count: not measured.

Overture water is a fine local geometry authority above HydroLAKES/HydroRIVERS. JRC remains optional;
DEM and Cesium remain lower-confidence refinement/fallback sources.

## Overture and regional character

The bounded Overture extractor, normalizer and builder now retain Base water/infrastructure plus
Places/LandUse/LandCover themes. The final fixture build emitted one water, infrastructure, places and
land-cover tile and two land-use tiles (the polygon crossed a z10 boundary), in addition to
roads/buildings. `RegionalEvidenceStreamer` turns categories and sources into continuous,
city-name-free regional signals.

No live DuckDB/S3 Overture extraction, GHSL or WorldCover pack was available, so schema/endpoint
contracts and fixture behavior are verified while live regional examples and global counts are not.

## Ocean

- Curved near ocean: fixed four-ring Earth-aware geometry remains.
- Visibility: moved into a Cesium overlay group, so it is no longer hidden with the Three terrain tree.
- Mask: bounded 64×64 moving geographic texture; Overture/Cesium evidence may mark ocean and unknown
  fails closed. The shader discards land/unknown fragments.
- Bathymetry: existing asynchronous Cesium World Bathymetry cache contract remains; access was not
  live-validated.
- Copernicus colour, currents and wave state: cache/provider contracts remain, but no endpoint was
  configured. The workspace therefore used documented fallbacks and makes no live Copernicus claim.

## Weather, clouds, atmosphere and flight physics

Existing Open-Meteo, GFS/ECMWF column-cache, satellite-analysis and regional satellite registry
contracts remain. No GOES-analysis or GFS endpoint was configured in this run, so provider timestamps
and live assimilation cannot be reported. Macro cloud state is never removed; the shared governor
now bounds meso detail, shadows, active volumes and ray steps (16–72).

The atmospheric model remains NWP interpolation plus an evidence-constrained terrain-flow
approximation, not real-time CFD. Bounded traffic now emits wake vortices. Encounter sampling excludes
the player emitter, combines induced vertical flow with ambient wind once, and applies a bounded
asymmetric wake roll moment in flight dynamics. No aerodynamic CFD surrogate table was supplied;
the analytic flight model remains authoritative. Icing remains environment telemetry, not an aircraft
performance modifier.

## Verification

- TypeScript project build/typecheck: pass.
- ESLint: pass.
- Vite production build: pass; existing 5.23 MB main-chunk size warning remains.
- Focused Phase-4.1 tests: 29 pass after the deterministic budget-cap test was added.
- Full suite: 872 pass, 2 fail, both in untouched `zenAutopilot.test.ts`; isolated rerun reproduces
  both failures (`approach` versus expected `climb`, and climb-command step 0.178 versus <0.012).
- HydroRIVERS fixture importer: pass (2 reaches / 2 tiles).
- HydroLAKES fixture importer: pass (1 lake / 1 tile).
- Overture fixture builder: pass (water/infrastructure/places/land-use/land-cover all emitted).
- `git diff --check`: pass before final commit; rerun in final verification.

## Remaining limitations

The complete requested scene/isolation matrix, 90/120/144/Unlimited browser matrix, live-provider QA,
worldwide Hydro tile materialization, worldwide resident counts, river-lake connectivity visual QA,
Copernicus state, GOES/GFS assimilation, coast transition and low-level ocean acceptance remain
unverified. The one accepted performance scene meets median but not tail-latency quality. These are
measured gaps, not deferred claims of completion.
