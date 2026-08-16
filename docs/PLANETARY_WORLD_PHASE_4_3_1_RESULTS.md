# Planetary World Phase 4.3.1 live-environment certification

Captured 2026-08-16 on `precombat-world-pass`, starting from
`31e0ead20abbed2bd6bab00ed3f5b7b3531db980`. This report distinguishes live source
content, runtime consumption, browser evidence and bounded fallbacks. Scientific caches,
raw subsets and the Python environment remain local deployment artifacts.

## Outcome

Phase 4.3.1 activated real Copernicus Marine colour, waves and currents; refreshed the
six-product GOES-19 analysis; freshly sampled the seven-level GFS column; fixed wake shear
propagation; expanded shared-environment telemetry; hardened WebGL lifecycle ownership; and
completed a queue-settled Ultra/120 acceptance matrix. Every accepted matrix scene met the
hard product gates. The late deep-ocean-mask browser rerun is explicitly excluded because the
QA host exhausted its WebGL contexts after repeated launches.

## Git boundary

| Item                        | Value                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| Starting local/remote HEAD  | `31e0ead20abbed2bd6bab00ed3f5b7b3531db980`                                                     |
| Branch                      | `precombat-world-pass`                                                                         |
| Delivery HEAD / remote HEAD | Recorded by the final push verification; a commit cannot embed its own SHA without changing it |
| Worktree                    | Required clean after push                                                                      |

## Python ABI and reproducible worker

The original `(base)` environment was Python 3.10.9 with NumPy 2.2.6. The first failing
compiled extensions were stale `numexpr`/`bottleneck` wheels imported through pandas/xarray;
they had been built against the NumPy 1.x C API and emitted `_ARRAY_API not found` under NumPy 2. `netCDF4` was also absent. Authentication still succeeded, so ABI and authentication were
treated as separate problems. The base Conda environment was not modified.

A project-local ignored `.venv-ocean` was validated with warnings promoted to errors:

| Component                 | Validated version |
| ------------------------- | ----------------: |
| Python                    |            3.10.9 |
| NumPy                     |             2.2.6 |
| xarray                    |          2025.6.1 |
| netCDF4                   |             1.7.4 |
| pandas                    |             2.3.3 |
| h5py                      |            3.16.0 |
| Copernicus Marine Toolbox |             2.4.1 |

`scripts/ocean/requirements.txt` pins the directly required compatible stack. `pip check`,
individual imports, aggregate imports and the Toolbox command run without the ABI traceback.
ESLint ignores `.venv*`; Git ignores virtual environments and scientific archives.

## Marine authentication and catalogue

`copernicusmarine login --check-credentials-valid` returned **Valid credentials from
configuration file**. The worker no longer checks for username/password environment variables
and never parses, logs or copies the Toolbox credential store. No credential, credential path,
authorization header, cookie or token appears in the generated JSON.

The installed official catalogue and subset help established these current products:

| Field    | Dataset and variables                                                                 | Cadence / native grid      | Selected valid time    |
| -------- | ------------------------------------------------------------------------------------- | -------------------------- | ---------------------- |
| Colour   | `cmems_obs-oc_glo_bgc-reflectance_nrt_l3-multi-4km_P1D`; `RRS443`, `RRS555`, `RRS670` | Daily NRT / about 0.04167° | `2026-08-15T00:00:00Z` |
| Waves    | `cmems_mod_glo_wav_anfc_0.083deg_PT3H-i`; `VHM0`, `VTM10`, `VMDR`                     | 3 h / about 0.08333°       | `2026-08-16T15:00:00Z` |
| Currents | `cmems_mod_glo_phy-cur_anfc_0.083deg_PT6H-i`; `uo`, `vo`, surface 0–1 m               | 6 h / about 0.08334°       | `2026-08-16T12:00:00Z` |

The old monthly L4 reflectance choice and unavailable `RRS560`/`RRS665` names were replaced
with the operational daily L3 multisensor product. Runtime names remain representative
`rrs560`/`rrs665`, while metadata records the real 555/670 nm source bands.

## Real bounded Marine cache

The authenticated worker downloaded `[-75, 34, -60, 45]`, covering deep North Atlantic,
shelf and coast. It normalized to 0.25°, 61 × 45 = 2,745 row-major cells. The compact JSON was
358 KiB; it and the raw files are ignored deployment artifacts.

| Product  | Requested UTC range                       | Raw bytes |    Fetch | Normalize |  Missing |
| -------- | ----------------------------------------- | --------: | -------: | --------: | -------: |
| Colour   | 2026-08-12 16:28:45 → 2026-08-16 16:28:45 | 3,467,024 | 57.975 s |   0.206 s | 34.6448% |
| Waves    | 2026-08-15 16:28:45 → 2026-08-16 16:28:45 | 1,183,626 | 30.777 s |   0.005 s | 15.8834% |
| Currents | 2026-08-15 16:28:45 → 2026-08-16 16:28:45 |   798,383 | 32.274 s |   0.004 s | 15.1548% |

Observed ranges were RRS443 −0.001299–0.016368, RRS555 0.000388–0.012750,
RRS670 −0.002067–0.006296, wave height 0.03–1.95 m, period 1.94–9.44 s,
direction 0.38–359.94°, east current −1.187–1.852 m/s and north current
−1.085–1.544 m/s. Runtime clamps negative reflectance retrieval noise to zero.

Schema v2 preserves independent product times, validates all array lengths/timestamps and a
25,000-cell cap, samples compact arrays without object expansion, renormalizes bilinear weights
around null pixels, and circularly interpolates direction. The initial cache request is immediate;
retry throttling begins only after a real attempt. Fresh/stale/expired status is per product.

At 35.75° N, 61.75° W, browser telemetry read:

- cache `v2`, 2,745 cells, all three fields fresh;
- RRS443/555/670 `0.01372 / 0.00282 / 0.00060`;
- wave `1.51 m / 5.4 s / 22.3°`;
- current east/north `−0.36 / −0.06 m/s`;
- live Cesium bathymetry previously sampled 4,948.5 m at the same deep-ocean point.

`OceanAppearanceField` drives the curved local shader and is blended against the Cesium globe rather
than switching to an unrelated near-water palette. Real wave height/direction/period drive macro
displacement; real current drives bounded micro-pattern drift; bathymetry bounds shoaling and foam.
The far globe remains provider imagery, not a fabricated claim that the bounded RRS cache recolours
global Cesium imagery. Missing colour at a valid wave/current cell falls back only for appearance and
truthfully reports colour unavailable.

The optional Cesium water mask was absent in the deep acceptance cell even though bathymetry
succeeded. A conservative fallback therefore marks only points within 30 km of a resident,
high-confidence depth deeper than 1,200 m. Shelf/coastal/unknown points remain fail-closed, preserving
the Overture/Cesium water-mask authority and preventing a global ocean sheet over land.

## GOES-19 cloud authority

The worker was corrected to choose the newest scan common to every required product, rather than
joining the newest mask to older companions. The fresh complete scan was
`2026-08-16T16:20:21.7Z`, 13,741 cells over `[-130, 15, -55, 60]`:

`ABI-L2-ACMF`, `ABI-L2-ACHA2KMF`, `ABI-L2-ACHTF`, `ABI-L2-ACTPF`,
`ABI-L2-COD2KMF`, `ABI-L2-CTPF`.

The locked descent location was 39.5° N, 88° W. Its source cell reported low/mid/high
coverage `0.00 / 0.64 / 0.36`, top 7,467.5 m MSL, 262.41 K, 447.15 hPa,
optical depth 158.489 and mixed phase. Inside-cloud runtime telemetry reported the same
262.4 K / 447.1 hPa top state, 6,492 m AGL top, 2,269 m AGL
temperature-lapse-inferred base, 0.88 observation confidence, 58.5% assimilation and mixed icing.
The observation survived the FL380 → 25k → 15k → 10k → 5k → top → inside → below sequence.

GOES constrains macro geography, top, temperature, pressure, phase and integrated optical depth.
The persistent CloudState and altitude-dependent NWP flow supply smooth meso/micro reconstruction;
cloud base remains explicitly inferred because these ABI products do not observe it.

## GFS and shared aircraft environment

A fresh Open-Meteo `gfs_seamless` response at 40° N, 70° W exposed seven pressure levels and
valid time `2026-08-16T16:00:00Z` (runtime later advanced to 17:00 UTC). The provider does not
expose a model-run timestamp, which telemetry states rather than inventing one. Log-pressure
interpolation, moist density, Sutherland viscosity, sound speed, ENU wind and vertical shear remain
one canonical path.

At the locked GOES in-cloud scene telemetry recorded 0.674 kg/m³ density,
1.70e−5 Pa·s viscosity, 329.7 m/s sound speed, ENU wind `12.4 / −3.7 / 1.8 m/s`,
0.0024 s⁻¹ shear, 1.76 m/s convective correction and 0.278 turbulence. Terrain and convection
modifiers remain bounded analytical corrections, not CFD.

Wind is subtracted from ground velocity exactly once in `AeroEnvironmentSample`. Wake emission and
evolution now consume the same vertical shear instead of a hardcoded zero. The deterministic QA hook
seeds a non-player vortex; induced velocity enters local air flow and the analytic FlightDynamics,
never a direct roll/camera impulse. Contrail QA supplies cold humid upper air; contrail formation,
advection, spread and decay remain atmospheric. Icing remains a shared environmental risk state and
does not invent airframe lift/drag penalties. Reynolds number and analytic-aero authority are exposed.

## WebGL lifecycle

The earlier `Error creating WebGL context` had two contributors:

1. A real setup leak existed if Cesium Viewer construction succeeded and a later asynchronous
   initialization step rejected before the runtime was returned. The constructor now owns and
   destroys that orphan. `Game.dispose`, Cesium runtime destruction and `Renderer.dispose` are
   idempotent; Three explicitly releases its context.
2. An inactive browser pane can transiently expose zero CSS/canvas/scene drawing-buffer dimensions.
   Manual Cesium rendering now skips that non-drawable frame, preventing a zero-width globe-depth
   framebuffer allocation.

Ten fresh launch/destroy cycles completed with exactly two intended canvases per launch, no growing
context count, no context errors and no uncaught application errors. The healthy in-app Chromium path
then produced the accepted matrix below. After many additional late QA launches, the host itself
reported `BindToCurrentSequence failed` and could no longer allocate a Three context; that exhausted
host state is excluded from product performance and is retained as a test-infrastructure limitation.

## Fresh Ultra/120 performance matrix

All accepted captures used Ultra, target 120, deterministic URLs, queue-gated warmup and zero maximum
semantic/road/building queue. FPS columns are median / average / 1% low; frame columns are P95 / P99.
The compact recovery log retained the hard-gate percentiles below; 0.1% low and detailed CPU/GPU/draw
breakdowns were not persisted for every short cell after the interrupted session, so they are not
fabricated. Representative long-run workload metrics follow the table.

| Scene                        |         Altitude |    FPS median / avg / 1% | Frame P95 / P99 ms | Status |
| ---------------------------- | ---------------: | -----------------------: | -----------------: | ------ |
| NYC day                      |        38,000 ft |   117.65 / 93.97 / 57.80 |        16.8 / 17.3 | Pass   |
| NYC night                    |        38,000 ft |   112.36 / 89.33 / 55.25 |        17.0 / 18.1 | Pass   |
| Manhattan day                |            610 m |   116.28 / 94.99 / 54.95 |        17.0 / 18.2 | Pass   |
| Manhattan night              |            610 m |    96.15 / 79.12 / 54.05 |        17.8 / 18.5 | Pass   |
| NYC night                    |         2,000 ft |    97.09 / 80.22 / 55.25 |        17.4 / 18.1 | Pass   |
| Rotterdam low, 10 s rerun    |              low |  120.48 / 112.81 / 59.88 |        16.1 / 16.7 | Pass   |
| Lower Mississippi            |          1,500 m |   119.05 / 90.60 / 57.47 |        16.8 / 17.4 | Pass   |
| Lake Superior, 10 s rerun    |              low |  120.48 / 104.91 / 59.52 |        16.7 / 16.8 | Pass   |
| Open ocean                   |        38,000 ft |   119.05 / 91.40 / 58.14 |        16.7 / 17.2 | Pass   |
| Open ocean                   |        10,000 ft |   119.05 / 89.05 / 58.14 |        16.7 / 17.2 | Pass   |
| Open ocean                   |         2,000 ft |   119.05 / 94.64 / 58.82 |        16.7 / 17.0 | Pass   |
| Open ocean                   |           500 ft | 120.48 / 120.01 / 107.53 |          8.9 / 9.3 | Pass   |
| Coast                        |           500 ft |  120.48 / 106.22 / 58.82 |        16.7 / 17.0 | Pass   |
| Real 1.95 m wave cell        |           500 ft |  120.48 / 114.62 / 59.52 |        10.3 / 16.8 | Pass   |
| Clear GOES control           |        38,000 ft |  120.48 / 113.27 / 59.17 |        15.5 / 16.9 | Pass   |
| Cloudy GOES                  |        38,000 ft |  120.48 / 108.63 / 59.52 |        16.6 / 16.8 | Pass   |
| Same GOES system             |        25,000 ft |   119.05 / 99.04 / 55.25 |        16.7 / 18.1 | Pass   |
| Same GOES system             |        15,000 ft |   119.05 / 96.44 / 59.17 |        16.7 / 16.9 | Pass   |
| Same GOES system             |        10,000 ft |   119.05 / 94.80 / 56.82 |        16.8 / 17.6 | Pass   |
| Same GOES system             |         5,000 ft |  120.48 / 106.24 / 58.82 |        16.7 / 17.0 | Pass   |
| Cloud-top approach           | near 7,468 m MSL |  120.48 / 108.23 / 59.17 |        16.7 / 16.9 | Pass   |
| Inside observed cloud        |      5,500 m MSL |  119.05 / 102.64 / 58.14 |        16.7 / 17.2 | Pass   |
| Below observed cloud         |       below base |   119.05 / 91.14 / 56.82 |        16.9 / 17.6 | Pass   |
| Everest clear                |    high mountain |  120.48 / 116.37 / 59.88 |        10.0 / 16.7 | Pass   |
| Everest weather/wind         |    high mountain |  120.48 / 115.02 / 58.82 |        10.1 / 17.0 | Pass   |
| Deterministic wake encounter |           flight |   117.65 / 87.46 / 55.25 |        17.0 / 18.1 | Pass   |
| Persistent contrail          |        upper air |  120.48 / 111.63 / 58.82 |        16.6 / 17.0 | Pass   |

The definitive Rotterdam run sampled 1,129 frames with GPU P95 6.675 ms. Lake Superior sampled
1,050 frames with GPU P95 8.272 ms. The accepted Lower Mississippi result is materially above the
Phase 4.2 baseline 65.79 / 78.67 / 56.18 FPS, so the stop rule applied and no river truth was removed.
The visible hydrology set remained the real 10-tile/910-reach river and 10-tile/48-lake pack.

Short first Rotterdam/Lake captures contained isolated streaming/rAF pauses; the required 10-second
settled reruns passed and are the results above. An actual independent convective verification is not
claimed: the selected ABI products do not expose precipitation or vertical velocity, so convection
remains the bounded GFS/CloudState inference.

## Verification

- TypeScript project typecheck: pass.
- ESLint: pass after excluding the intentionally local `.venv*` and `tmp` roots.
- Vite production build: pass; existing 5.28 MB main-chunk warning remains.
- Focused shared environment: 5 files / 37 tests pass.
- Marine worker with warnings-as-errors: 4 tests pass.
- Full suite: 906 pass, 2 fail across 117 files / 908 tests. The two freshly reproduced,
  untouched failures are `zenAutopilot.test.ts`: takeoff phase `approach` versus `climb`, and
  climb-command step 0.17818 versus `< 0.012`.
- `git diff --check`: pass.

## Precise limitations

- The materialized Marine cache covers only the bounded North Atlantic acceptance region. A
  deployment refresh job must regenerate ignored runtime cache artifacts.
- The optical authority is daily NRT; waves are three-hourly and currents six-hourly. They are not
  presented as simultaneous observations.
- GOES-19 physical coverage is North America. Other footprints retain NWP/weather fallback until an
  equivalent physical converter is provisioned.
- GOES cloud base is thermodynamic/NWP inferred. No observed-base claim is made.
- Open-Meteo exposes GFS valid time but not model-run time.
- Terrain/convective flow and wakes are bounded analytical models, not CFD. Icing is not yet an
  airframe ice-accretion model.
- The late post-mask browser rerun was invalidated by QA-host WebGL exhaustion and is not substituted
  for the earlier accepted ocean matrix. The new deep-ocean mask is bounded and statically verified,
  but a fresh healthy-host screenshot/performance recapture remains desirable.
- The bounded RRS field colours the near curved ocean; far-globe water is still the configured Cesium
  imagery. A worldwide spectral recolouring pass is not claimed.
- Full worldwide hydrology, semantic and building pack materialization remains a deployment-data
  operation; the browser retains bounded regional residency.
