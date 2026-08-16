# Planetary World Phase 4.4 Results

Phase 4.4 expands the Phase 4.3.1 environment into a versioned live-region system. It keeps the
existing Cesium globe, Three overlay, `PlanetaryState`, `CloudLayer`, `OceanSystem` and
`FrameBudgetGovernor`; providers add normalized evidence, not parallel renderers or quality managers.

## Production architecture

`/world/live/manifest.json` is now the small deployment contract for weather and ocean regions.
`LiveEnvironmentManifestIndex` validates and clones one revision, freezes the installed document, and
indexes footprints into 15° buckets. Runtime point and predicted-route lookups therefore remain
bounded as deployment coverage grows. Credential-bearing URLs, invalid timestamps/bounds,
duplicated IDs and oversized manifests are rejected. A failed fetch or invalid replacement leaves the
last valid revision active.

`scripts/environment/update-live-world.py` performs the deployment in this order:

1. validate the configuration and normalized cell budgets before network work;
2. run official scientific-source workers into an unpublished staging directory;
3. validate schema, coverage, physical-field provenance and independent valid times;
4. rename the complete immutable revision into place;
5. atomically replace `manifest.json` last; and
6. retain a bounded number of prior complete revisions.

Unit tests prove that a failed refresh leaves the previous manifest byte-for-byte intact. Raw NetCDF,
provider credentials and worker staging files are absent from the published browser contract.

## Live production materialization

The production activation completed atomically as revision `phase44-20260817-live`. The published
manifest contains eight Copernicus Marine regions and three physical satellite regions. The complete
revision is 36,002,096 bytes (35,992,403 bytes estimated by the manifest), with no `_raw`, temporary
revision or credential-bearing artifact under the published revision. The manifest was exposed only
after every output validated.

All Marine documents preserve independent source times: colour `2026-08-15T00:00:00Z`, waves
`2026-08-16T18:00:00Z` and currents `2026-08-16T18:00:00Z`.

| Marine region  | Bbox (west, south, east, north) | Grid cells | Normalized step | Browser bytes |
| -------------- | ------------------------------- | ---------: | --------------: | ------------: |
| North Atlantic | -80, 25, -42, 55                |     18,513 |           0.25° |     2,160,853 |
| North Sea      | -12, 47, 16, 67                 |      9,153 |           0.25° |       851,855 |
| Mediterranean  | -8, 29, 38, 47                  |     13,505 |           0.25° |     1,169,410 |
| Arabian Sea    | 42, 5, 78, 28                   |     13,485 |           0.25° |     1,227,481 |
| Persian Gulf   | 46, 20, 60, 31                  |      3,976 |           0.20° |       250,137 |
| Bay of Bengal  | 76, 5, 101, 26                  |      8,585 |           0.25° |       722,234 |
| West Pacific   | 110, -10, 155, 38               |     24,311 |           0.30° |     3,017,520 |
| Caribbean      | -90, 8, -58, 28                 |     10,449 |           0.25° |     1,320,886 |

The physical satellite documents all contain mask, cloud-top height, temperature, pressure, phase
and optical depth from one aligned scan. They are normalized observations consumed by the same
authority router and `CloudStateField`; none has a provider-specific renderer.

| Status                          | Region                    | Footprint                               |  Cells | Valid time             | Browser bytes |
| ------------------------------- | ------------------------- | --------------------------------------- | -----: | ---------------------- | ------------: |
| Live validated                  | GOES-19 Americas          | -130, 5, -20, 65                        | 18,584 | 2026-08-16 18:50:21.5Z |    10,064,661 |
| Live validated                  | GOES-18 East Pacific      | -180, -10, -90, 65                      | 19,026 | 2026-08-16 18:50:22.7Z |    10,503,516 |
| Live validated                  | GOES-18 West Pacific      | 120, -10, 180, 50                       |  9,082 | 2026-08-16 18:50:22.7Z |     4,703,850 |
| Implemented, credential-blocked | EUMETSAT MTG CLM/CTTH/OCA | Europe/Africa deployment input          |      — | —                      |             — |
| Fallback only                   | Himawari HCAI             | Asia/West Pacific outside GOES-18 truth |      — | —                      |             — |

## Regional ocean

The default deployment describes eight large representative Copernicus Marine regions: North
Atlantic, North Sea, Mediterranean, Arabian Sea, Persian Gulf, Bay of Bengal, West Pacific and
Caribbean. Every normalized grid is below the existing 25,000-cell browser ceiling. The current
position and movement-predicted 5/15/30-minute positions select at most three resident regions.
Teleport-sized movement resets prediction. LRU eviction protects current/planned regions and never
expands compact schema-v2 arrays into per-cell objects.

Overlap blending uses geographic feather weight and source confidence. Appearance, waves and currents
are filtered against their own valid times and compatibility windows before blending. A region with
missing waves can still provide current; a region with missing current can still provide waves. The
`OceanPhysicsField` fills only missing components from weather/NWP. Stable region IDs refresh when the
manifest publishes a new versioned URL, while the previous resident remains usable until the new
document validates.

The existing curved annular ocean remains the sole near renderer. Its micro normals now rotate into
the observed wave frame; observed period affects scale and speed; significant height, period,
shoaling and steepness bound foam; current advects detail; and the canonical horizon colour/day factor
controls Fresnel reflection, glint and night luminance. There is no second water plane.

## Multi-satellite physical cloud authority

The NOAA worker now accepts GOES-18 and GOES-19 and still joins one timestamp common to all six ABI
Level-2 physical products: mask, top height, top temperature, top pressure, phase and optical depth.
Writes are fsync + atomic replace. A new EUMETSAT worker accepts scientific, geographically reprojected
CLM + CTTH and optional OCA NetCDF. It rejects RGB/WMS imagery, undocumented mask codes and misaligned
grids rather than guessing physics.

`SatelliteCloudAuthorityRouter` is the only provider-selection policy. It scores observation age,
confidence, documented field completeness, manifest confidence and distance from footprint edges.
Compatible overlap candidates blend; stale, low-confidence, absent or de-authorized residents hand
off to the NWP/weather fallback. The selected observation drives `CloudStateField`, the macro cloud
patch and telemetry. `CloudLayer` remains the sole renderer, with its existing deterministic 3D
texture, domain warp, band morphology, Beer/Powder extinction, two-lobe phase response and governor
caps. Night illumination was reduced so decks no longer behave as self-lit white sheets.

EUMETSAT MTG physical cache materialization is conditional on registered Data Store/Data Tailor input.
JMA Himawari HCAI is a real physical product, but real-time access requires an authorized NMHS, JDDS
or HimawariCloud account. No RGB image is converted into cloud physics, and missing official access is
reported as fallback.

## Telemetry and deterministic QA

The F2 development panel and `window.__JL_PLANETARY__` now expose:

- manifest revision/time, region counts, failures and resident bytes;
- cloud authority mode, source weights, transition weight and fallback reason;
- cloud request/hit/failure/pending counts, resident regions, predicted next region and bytes;
- ocean request/hit/failure/pending counts, active/resident/predicted regions and bytes; and
- independent colour, wave and current valid times/freshness.

`telemetry().liveRouteQa()` audits a fixed New York → North Atlantic → London → Mediterranean → Dubai
→ Mumbai → Singapore → Tokyo → North Pacific route. It performs only indexed debug lookups and reports
physical/regional authority or honest fallback at each point. Focused tests cover overlap, date-line
lookup, stale handoff, removed authority, manifest revision refresh, request failure retention,
missing independent fields, route prediction, hard eviction and teleport replacement.

`?planetaryDebug=LIVE%20CACHE%20REGIONS` and `SATELLITE%20AUTHORITY` add a DEV-only equirectangular
map showing physical satellite footprints, Marine coverage, active/resident/predicted tiles, stale
footprints, uncovered fallback space, the certification route and current observer. The map reads
the same manifest and telemetry as the runtime; it has no production render path. The debug bridge's
`runLongRouteQa()` performs the actual sequential teleports, waits for bounded cache settlement and
records authority, atmosphere, residency, bytes and canvas count at each stage.

## Verification

- TypeScript project typecheck: pass.
- Focused ESLint over every changed TypeScript source/test: pass.
- Vite production build: pass; the pre-existing large main-chunk warning remains.
- Environment publisher: 5 tests pass.
- Copernicus Marine worker: 4 tests pass.
- NOAA/EUMETSAT cloud workers: 4 tests pass.
- Focused live manifest/ocean/cloud/runtime suites: pass.
- Full Vitest suite: 926 pass, 2 unchanged Zen Autopilot failures across 121 files / 928 tests. The
  same failures were documented before Phase 4.4: takeoff phase `approach` versus `climb`, and climb
  command step `0.17818` versus `< 0.012`.
- Production revision: eight Marine and three physical satellite regions published; every region is
  below its 25,000/20,000-cell cap, the total browser contract is about 36 MB, and the secret scan is
  clean.
- Standalone Playwright smoke command: not runnable because its optional Chromium binary is not
  installed. No browser was downloaded merely to make that secondary runner green.

## Browser and performance gate

The required in-app browser was exercised against the current development build after the production
manifest was published. Three fresh launches, including a visible active tab, failed before game
initialization because the browser host reported WebGL disabled and `BindToCurrentSequence failed`.
The failure occurred while constructing the first Three context, before Phase 4.4 code could render;
the same exhausted-host condition is already documented at the end of Phase 4.3.1 QA. Consequently:

- no current Phase 4.4 screenshot path is claimed;
- no current Phase 4.4 FPS value or before/after delta is fabricated;
- the long-route runtime bridge and map are unit/type/build verified, but rendered route, transition,
  lifecycle and performance certification still require a fresh GPU-capable browser host; and
- Phase 4.3.1 figures remain regression references, not Phase 4.4 measurements.

This is an explicit open certification gate, not a product pass. The deterministic rerun entry point
is the Ultra `liveQa=1&qaFreeze=1` URL plus `telemetry().runLongRouteQa()`. The debug footprints use
`planetaryDebug=LIVE%20CACHE%20REGIONS` or `SATELLITE%20AUTHORITY`.

## Git handoff

- Starting HEAD and fetched remote: `9c2ece2f37fbe4b3330ad45e049931d4bcf4102d`.
- Branch: `precombat-world-pass`.
- Ending and remote HEAD are recorded by the final handoff after the commits are created; a commit
  cannot embed its own SHA without changing that SHA.

## Honest limits

- The manifest is global infrastructure; deployed scientific truth remains the union of materialized
  regional footprints, not a claim of uniform worldwide observation.
- Marine colour is daily NRT, waves are three-hourly and currents six-hourly. Independent timestamps
  are preserved rather than advertised as simultaneous.
- GOES-18/19 provide real physical authority only inside their useful footprints. EUMETSAT is
  conditional on licensed/registered scientific input, and Himawari real-time HCAI is restricted.
- Satellite products observe cloud top much more commonly than base. Cloud base remains explicitly
  thermodynamic/NWP inferred when not supplied.
- Terrain/convective flow, wakes and procedural meso/micro reconstruction remain bounded analytical
  models, not CFD or direct satellite geometry.
- Live caches and raw scientific inputs remain ignored deployment artifacts; the repository contains
  the workers, manifest configuration, runtime and deterministic evidence.
