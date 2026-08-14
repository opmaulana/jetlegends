# Planetary World Phase 4.3 live environment pass

Captured 2026-08-14 on `precombat-world-pass`, starting from
`9cac20c9b7a152f6379b62706ada3cb1e5abe135`. This report separates real observed product content from
implemented provider paths and retains the Phase 4.2 performance capture wherever the browser host
could not create another WebGL context.

## Outcome

| Area                  | Activated result                                                                                                                                                                                                                                         | Honest boundary                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GOES physical clouds  | Real NOAA GOES-19 ABI L2 mask, top height, top temperature, top pressure, phase and optical depth were joined at one scan time, projected to a 13,741-cell North American grid and consumed through spatial CloudState and the broad cloud-deck texture. | Cloud base is not an ABI field in this pass; it is explicitly inferred from observed top/temperature and the model. The generated grid/raw files are deployment artifacts and remain ignored. |
| Copernicus ocean      | Official Toolbox subset worker, bounded regular cache schema, bilinear runtime sampling, stale-valid retention, current advection, spectral colour, depth/shoaling and foam are implemented.                                                             | No `COPERNICUSMARINE_SERVICE_USERNAME/PASSWORD`, configured cache URL, local Toolbox login or `copernicusmarine` CLI existed. No live Copernicus content is claimed.                          |
| Atmospheric flow      | Seven-level GFS flow now uses log-pressure interpolation, moist density, viscosity, speed of sound and vertical shear. Terrain and shared-cloud convection add separate bounded correction telemetry.                                                    | This is NWP plus bounded terrain/convection modelling, not CFD.                                                                                                                               |
| Aircraft environment  | Flight dynamics, wake, contrail and icing continue to consume the one canonical atmosphere; cloud liquid/ice path now constrains convective turbulence and phase.                                                                                        | Icing remains an environmental risk input; no new airframe ice-accretion model was invented.                                                                                                  |
| Hydrology performance | Cesium river/lake ground primitives now update command visibility only when crossing the 70/260 m-per-pixel LOD bands, eliminating per-frame primitive dirties while retaining exact tier geometry and source authority.                                 | The browser host still failed before launch with `Error creating WebGL context`, so the Phase 4.2 65.79 FPS Mississippi median is retained and no unmeasured 75/60+ claim is made.            |

## Real GOES-19 acceptance

NOAA's public unsigned `s3://noaa-goes19` bucket supplied one timestamp-aligned Full Disk scan:

- Observation time: `2026-08-14T14:20:21.5Z`.
- Products: `ABI-L2-ACMF`, `ABI-L2-ACHA2KMF`, `ABI-L2-ACHTF`, `ABI-L2-CTPF`,
  `ABI-L2-ACTPF`, and `ABI-L2-COD2KMF`.
- Output coverage: `[-130, 15, -55, 60]`, 0.5-degree macro grid, 13,741 visible cells,
  approximately 4.7 MiB compact JSON.
- NYC nearest cell (`40.5, -74.0`): high coverage 1.0, top 12,492.4 m MSL, 222.60 K,
  205.19 hPa, optical thickness 2.09, direct ABI phase `ice`.
- Lower Mississippi nearest cell (`32.5, -90.0`): clear across the physical mask for that scan.

The offline command is:

```bash
python -m pip install -r scripts/weather/requirements.txt
python scripts/weather/fetch-goes-cloud.py \
  --output public/world/live/goes19/latest.json \
  --bbox=-130,15,-55,60 --step=0.5
```

`CloudObservationField` caps the analysis at 20,000 cells and the transient broad-deck patch at
64×64 RGB bytes (32×32 by default). The grid is fetched once and retained for ten minutes. It is not
decoded or rebuilt per frame. The high-altitude deck remains one draw call.

## Copernicus production path

The official provider documentation specifies Toolbox `subset` for bounded variables/space/time and
the credential environment names `COPERNICUSMARINE_SERVICE_USERNAME` and
`COPERNICUSMARINE_SERVICE_PASSWORD`. The worker uses:

- currents: `cmems_mod_glo_phy-cur_anfc_0.083deg_PT6H-i` (`uo`, `vo`);
- waves: `cmems_mod_glo_wav_anfc_0.083deg_PT3H-i` (`VHM0`, `VTM10`, `VMDR`);
- reflectance: `cmems_obs-oc_glo_bgc-reflectance_nrt_l4-multi-4km_P1M` (`RRS443`, `RRS560`,
  `RRS665`). The product is monthly; it is not mislabeled as daily.

Deployment command:

```bash
python -m pip install -r scripts/ocean/requirements.txt
python scripts/ocean/fetch-copernicus-ocean.py \
  --output public/world/live/copernicus/latest.json \
  --bbox=-100,10,-30,60 --step=0.5
```

Credentials belong only on that cache worker. Vite/browser code receives the compact JSON path via
`VITE_OCEAN_STATE_CACHE_URL`; it never receives credentials or raw NetCDF.

Official references: [Copernicus Toolbox FAQ](https://help.marine.copernicus.eu/en/articles/8630590-copernicus-marine-toolbox-f-a-q), [programmatic access](https://help.marine.copernicus.eu/en/articles/4794731-which-programmatic-access-services-are-available), [global physics services](https://data.marine.copernicus.eu/product/GLOBAL_ANALYSISFORECAST_PHY_001_024/services), [global wave services](https://data.marine.copernicus.eu/product/GLOBAL_ANALYSISFORECAST_WAV_001_027/services), and [ocean-colour services](https://data.marine.copernicus.eu/product/OCEANCOLOUR_GLO_BGC_L4_NRT_009_102/services).

GOES references: [NOAA GOES on AWS](https://registry.opendata.aws/noaa-goes/), [NOAA Cloud Products](https://www.star.nesdis.noaa.gov/goesr/product_cp_cloud.php), and [GOES-R product overview](https://goes-r.noaa.gov/products/overview.html).

## Performance evidence

| Scene                                                            |  Median / average / 1% low |      P95 / P99 | Phase 4.3 status                                     |
| ---------------------------------------------------------------- | -------------------------: | -------------: | ---------------------------------------------------- |
| Lower Mississippi, 1,500 m, Ultra, real HydroRIVERS + HydroLAKES |  65.79 / 78.67 / 56.18 FPS | 17.4 / 17.8 ms | Phase 4.2 accepted baseline; no fresh WebGL capture. |
| NYC dense night, real Overture pack, Ultra                       | 119.05 / 95.61 / 57.14 FPS | 16.9 / 17.5 ms | Phase 4.2 accepted baseline; no fresh WebGL capture. |

The new hydrology LOD-band guard is structurally verified and preserves geometry, but it is not
presented as a measured FPS uplift. Two fresh in-app browser launches at the Mississippi QA URL both
failed before the game initialized with `Error creating WebGL context`. Closing/recreating the tab did
not release a context. Consequently no altitude/weather matrix cell, open-ocean visual, or 75 FPS
Mississippi target is inferred.

## Verification

- GOES NetCDF normalization: pass, six aligned physical products, 13,741 output cells.
- New Phase 4.3 cloud/ocean/flow tests: 4 files / 7 tests pass; focused integrated environment
  verification: 8 files / 37 tests pass.
- TypeScript project build/typecheck: pass.
- ESLint: pass.
- Vite production build: pass; existing 5.27 MB main-chunk warning remains.
- Full suite: 903 pass, 2 fail. Both are the reproduced untouched `zenAutopilot.test.ts` baseline
  failures: takeoff phase `approach` versus `climb`, and climb command step 0.178 versus `< 0.012`.
- `git diff --check`: pass.

## Remaining limitations

- Provision Copernicus Marine credentials on a deployment cache worker, generate the first real
  cache, then validate Atlantic shelf/deep-ocean timestamps and colours in browser telemetry.
- Re-run the full browser performance/visual matrix on a host that can allocate fresh Cesium and
  Three WebGL contexts. The requested 75 FPS Mississippi target and 60+ Ultra low-altitude target
  remain open rather than being certified from unit or structural evidence.
- GOES-19 provides North American physical authority in this pass. Other satellite footprints still
  use weather/NWP state until equivalent physical converters are provisioned.
- Full worldwide hydrology/building materialization remains a deployment-data operation, not a
  browser-resident global layer.
