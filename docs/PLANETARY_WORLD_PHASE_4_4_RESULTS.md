# Planetary World Phase 4.4 Results

Phase 4.4 expands the Phase 4.3.1 environment into a versioned live-region system. It keeps the
existing Cesium globe, Three overlay, `PlanetaryState`, `CloudLayer`, `OceanSystem` and
`FrameBudgetGovernor`; providers add normalized evidence, not parallel renderers or quality managers.

## Phase 4.4 status: BROWSER-VALIDATED and PHYSICALLY-VALIDATED; performance gate remains OPEN

| Item                              | Status                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------- |
| Live revision                     | `phase44-20260817-live`, generated `2026-08-16T18:51:18Z`                     |
| Physical satellite regions        | 3 (GOES-19 Americas, GOES-18 East Pacific, GOES-18 West Pacific)              |
| Marine regions                    | 8                                                                            |
| Browser                           | Google Chrome 151.0.7922.138, ANGLE Metal Renderer: Apple M1 Pro (hardware)   |
| WebGL lifecycle gate              | **PASS** — 10 launch/destroy cycles, no context accumulation                  |
| Long-route gate                   | **PASS** — 9 stops, bounded residency, 21 requests, bounded memory            |
| Marine handoff gate               | **PASS** — measured overlap blend, no colour/wave/current pop                 |
| Satellite handoff gate            | **PASS** — GOES-18/19 blend, physical ↔ NWP both directions, no sky reset     |
| Failure-recovery gate             | **PASS** — after fixing a Marine request storm found by this pass             |
| Cloud / ocean / unity visual gate | **PASS** — one sun authority, real reflectance and sea state visibly distinct |
| Verification gate                 | **PASS** — typecheck, ESLint, build, 927 Vitest, 13 Python                    |
| **Performance gate**              | **TEST-INFRASTRUCTURE-BLOCKED** — see "Performance" below                     |

Phase 4.4 is therefore **not** declared closed. Every functional, physical and visual gate is
certified against a real GPU browser, and three runtime defects found by this pass are fixed; the
single remaining gate is a reproducible performance matrix, which this host could not sustain.

## Browser and GPU host

The Phase 4.4 report previously recorded that the required browser failed before game initialization
with `WebGL disabled` and `BindToCurrentSequence failed`. That was a test-host limitation, and it is
resolved: certification now drives the real product in locally installed Google Chrome through
Playwright, using the system Chrome binary rather than a downloaded alternate browser.

| Probe                       | Result                                                    |
| --------------------------- | --------------------------------------------------------- |
| Trivial WebGL canvas        | Created; `readPixels` returns the written clear colour     |
| WebGL1 / WebGL2             | Both available                                             |
| Unmasked renderer           | `ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, ...)`   |
| Max texture size            | 16384                                                      |
| Headless hardware rendering | Same ANGLE/Metal renderer as headed; not a software fallback |
| Cesium context              | Initializes                                                |
| Three context               | Initializes                                                |
| Uncaught page errors        | 0 across every certification run                           |

Host/product attribution was established before any product judgement: a trivial WebGL canvas was
created inside the app origin first, so a host failure could never be attributed to Jet Legends.

### Host limitations that shaped the method

Four host effects were identified and are recorded because each one initially produced a false
product finding:

1. **ProMotion refresh quantisation.** The built-in Liquid Retina XDR panel varies its refresh rate.
   With vsync, every frame time collapses onto a multiple of 16.67 ms, so `nyc-night-38k` reported a
   46% median "regression" while its CPU was 6.8 ms and its busiest GPU timer 8.2 ms — roughly 9 ms
   of real work presented on a 16.6 ms cadence.
2. **Headed-window occlusion.** When the Chrome window is covered, macOS stalls its `rAF`. This
   produced 100 ms frames whose measured application CPU was 0.5 ms, and warmup gates that advanced
   for seconds at a time and then stopped. All certification therefore runs headless.
3. **GPU-process degradation across scenes.** After roughly a dozen scenes in one browser process the
   heaviest scenes stopped settling entirely, while the same scene passed immediately in a fresh
   process. The runner now recycles the browser every few scenes.
4. **Host resource exhaustion.** The machine reached 100% disk (152 MiB free) and later ~7 GB of
   swap. Disk exhaustion killed the dev server mid-run and produced a cascade of scene "failures"
   that were not product failures — one such run's screenshot is the app's own
   `Error creating WebGL context` panel, captured after the server had died.

None of these are Jet Legends defects, and no application quality setting was altered to work around
any of them.

## Defects found by browser certification, and fixed

These are the reason this pass existed: all three are invisible to unit, type and build verification.

### 1. The physical cloud observation texture could not be allocated

`CloudObservationField.macroPatchAt` produced an interleaved RGB coverage buffer, and `CloudLayer`
uploaded it as an RGB `DataTexture`. Three uploads data textures through `texStorage2D`, which accepts
only *sized* internal formats; the legacy `THREE.RGBFormat` constant resolves to unsized `GL_RGB`.
Every WebGL context therefore raised:

```
GL_INVALID_ENUM: glTexStorage2D: The <internalformat> is not a sized or compressed texture format
GL_INVALID_OPERATION: glTexSubImage2DRobustANGLE: Level of detail outside of range
```

and the macro cloud sampler read an incomplete texture. Traced to its exact JS call site by polling
`getError` after every texture entry point. The patch and both textures are now RGBA with an opaque
alpha; the deck shader still reads coverage from `.rgb`. Re-traced in-browser afterwards: **0 GL
errors**.

### 2. The ocean material aborted the entire Three render pass

`OceanSystem`'s water material declared `fog: true`, but its uniforms never carried three's fog block
and its GLSL never referenced one. `Atmosphere` always installs a `FogExp2`, so three's
`refreshFogUniforms` threw `Cannot read properties of undefined (reading 'value')` on **every frame
the ocean was visible**, and `GameLoop`'s guard swallowed the whole frame's rendering. Because that
guard de-duplicates by message, it logged once and looked like a single anomaly.

The flag is removed rather than the shader grown a fog path: distance and daylight response already
come from `uHorizonColour`, `uDayFactor` and the fragment shader's `rim` fade. After the fix, a
500 ft deep-ocean scene reports **0 `GameLoop` tick failures** and renders 27,648 ocean triangles
from `copernicus-marine` colour.

### 3. A failing Marine region produced a request storm

`CachedOceanDataProvider.fetchRegion` recorded failures but never throttled them, so an unreachable
region was refetched on every residency update. With an injected 503 on all ocean regions:

| Provider                        | Before fix                  | After fix              |
| ------------------------------- | --------------------------- | ---------------------- |
| Marine region (injected outage) | 1,293 requests, 1,292 retries | **1 request, 0 retries** |
| Satellite region (injected outage) | 1 request, 0 retries      | 1 request, 0 retries    |

Failed regions now back off for the same 60 s window the direct point cache has always used. A
regression test asserts that 200 further residency updates issue no additional request.

## WebGL lifecycle re-certification

Ten in-document launch → settle → destroy → relaunch cycles against the real `Game` constructor, with
double `dispose()` each cycle to prove idempotence.

| Measure                    | Result                                                          |
| -------------------------- | --------------------------------------------------------------- |
| Cycles completed           | 10 / 10, no launch or dispose errors                             |
| Canvases during each cycle | 2 (one Cesium, one Three)                                        |
| Canvases after each cycle  | 0                                                                |
| `webglcontextlost` events  | Exactly 1 per cycle (Three's explicit release)                   |
| Chrome context-limit warning | **None**                                                       |
| Uncaught page errors       | 0                                                                |
| Live revision each cycle   | `phase44-20260817-live`                                          |

Context release is proven rather than inferred. A deliberate control that holds 22 contexts alive
reproduces Chrome's cap exactly — 16 usable, 6 force-lost, 6 `Too many active WebGL contexts`
warnings. The lifecycle run created the same 22 contexts and emitted **zero** such warnings, so the
GPU-side contexts of destroyed `Game` instances are genuinely released.

(An earlier probe that held strong references to every context could not distinguish "leaked" from
"awaiting GC" and was discarded; the reported run uses `WeakRef` with forced GC plus the control
above.)

## Live routing, residency and memory

`runLongRouteQa(5000)` was executed in the real runtime, followed by an enriched sweep through the
same public `teleportTo` entry point.

| Stop           | Ocean authority          | Active region          | Resident regions                              |
| -------------- | ------------------------ | ---------------------- | --------------------------------------------- |
| New York       | copernicus-marine-cache  | north-atlantic         | north-atlantic                                 |
| North Atlantic | copernicus-marine-cache  | north-atlantic         | north-atlantic                                 |
| London         | copernicus-marine-cache  | north-sea              | north-atlantic, north-sea                      |
| Mediterranean  | copernicus-marine-cache  | mediterranean          | north-atlantic, north-sea, mediterranean       |
| Dubai          | copernicus-marine-cache  | arabian-sea, persian-gulf | mediterranean, arabian-sea, persian-gulf    |
| Mumbai         | copernicus-marine-cache  | arabian-sea            | mediterranean, arabian-sea, persian-gulf       |
| Singapore      | climatology-fallback     | —                      | mediterranean, arabian-sea, persian-gulf       |
| Tokyo          | copernicus-marine-cache  | west-pacific           | arabian-sea, persian-gulf, west-pacific        |
| North Pacific  | climatology-fallback     | —                      | arabian-sea, persian-gulf, west-pacific        |

- **Residency stays bounded at three regions** for the whole New York → North Pacific route, and
  visited regions evict: north-atlantic and north-sea are gone by Dubai, mediterranean by Tokyo.
- **No request storm**: 21 live HTTP requests for the entire route; most stops issue 0–2.
- **Memory bounded**: heap moved 628 → 652 MB across the route and settled at 603 MB; 2 canvases
  throughout.
- **Teleport prediction resets**: New York → Tokyo issued exactly **one** request
  (`west-pacific.json`) — no prefetch corridor through the Atlantic, Europe, the Gulf or Asia.
- Marine residency is bounded regardless of authority; cloud grids stay resident as last-valid data
  during a refresh but only a current manifest footprint can select them.

## Marine region handoff

Traversed the genuine Caribbean / North Atlantic overlap at longitude −70 (Caribbean
`[-90,8,-58,28]`, North Atlantic `[-80,25,-42,55]`, 2° feather) in 0.5° steps at 500 ft.

| Latitude band | Active regions             |
| ------------- | -------------------------- |
| 22.0 – 24.5   | caribbean                  |
| 25.0 – 27.5   | **north-atlantic + caribbean** |
| 28.0 – 32.0   | north-atlantic             |

Independent source times were preserved at every single sample — colour `2026-08-15T00:00:00Z`,
waves `2026-08-16T18:00:00Z`, currents `2026-08-16T18:00:00Z` — never merged into one validity.

Continuity at the two membership changes, against the ordinary within-region step as control:

| Transition                        | Δ RRS443 | Δ Hs      | Δ direction |
| --------------------------------- | -------- | --------- | ----------- |
| caribbean → overlap (24.5 → 25)   | 0.000194 | 0.100 m   | 2.4°        |
| overlap → north-atlantic (27.5 → 28) | 0.001430 | 0.041 m | 5.1°        |
| **Mean within-region step (18 samples)** | —  | **0.076 m** | —      |

The handoff steps are the same size as ordinary spatial variation inside a single region, so there is
no colour pop, no wave-orientation snap and no sea-state reset. Wave direction is circularly
interpolated (a 131.9° → −173.8° sample pair is a continuous 54° step, not a wrap discontinuity).
The traverse issued **0** new HTTP requests, so crossing a boundary does not thrash the cache.

## Satellite authority handoff

**GOES-19 / GOES-18 overlap** (latitude 35, longitude −85 → −140; footprints overlap −130 to −90 with
a 4° feather):

| Longitude band  | Mode                    | Sources                                   |
| --------------- | ----------------------- | ----------------------------------------- |
| −95 → −127.5    | **blended-transition** (16 samples) | e.g. GOES-18 0.4575 / GOES-19 0.4228, transition 0.48–0.50 |
| −130 → −140     | physical-satellite (7 samples)      | GOES-18 alone, transition 0               |

`CloudStateField` names both contributors during the blend (`noaa-goes18-abi-l2 +
noaa-goes19-abi-l2`), and assimilation stays in a 0.40–0.52 band across the whole traverse — the
persistent state absorbs the provider change rather than resetting. Both satellites share the same
scan time here, so blending is legitimate rather than a spatial blur.

**Physical → NWP → physical** (latitude 40, longitude −30 → −10 → −30, crossing GOES-19's −20 edge):
9 samples physical, 9 samples fallback, in both directions.

| Side                  | Mode               | Cloud state source     | Assimilation |
| --------------------- | ------------------ | ---------------------- | ------------ |
| Inside footprint      | physical-satellite | `noaa-goes19-abi-l2`   | 0.41 – 0.51  |
| Outside footprint     | nwp-fallback       | `weather-model`        | 0            |

The minimum total cloud coverage anywhere on the fallback side is **0.696** — the deck never
disappears at the footprint edge, there is no cloud wall and no sky reset, and re-entry regains
physical authority progressively rather than snapping.

**Date line** (latitude 30, longitude 176 → −176): authority stays `physical-satellite` across ±180
on GOES-18, with the weight dipping at the seam (0.3342 → 0.1676 → 0.0421 → 0.0582 → 0.2341 → 0.4685)
and recovering — the edge feather behaves symmetrically across the antimeridian, and no whole-world
corridor is created.

### Authority ages out correctly

Certification also observed the age policy in production. Physical weight decays as
`exp(-ageHours / 2.5)` and falls below the router's 0.04 floor about 7.6 h after the scan. The
published scan is `2026-08-16T18:50Z`, so partway through this pass every footprint handed off to
NWP on its own — cloud state moved to `weather-model` with coverage intact and no sky deletion. That
is the designed behaviour, and it is the same gate as the geographic fallback above, reached by time
instead of by position.

To exercise the *geographic* satellite gates against real deployed data after that point, the page's
`Date` was placed inside the published scan's authority window (`2026-08-16T20:05:00Z`). The caches,
the application code and the rendering are unmodified, and `performance.now()` was left alone. This
technique was **not** used for any performance measurement: Playwright's clock also drives
`performance.now()`, which quantises every frame time to a whole millisecond and pinned every scene
to exactly 62.50 FPS — that run was discarded.

## Failure recovery

Faults injected at the network layer only, so the code under test is the shipping code.

| Scenario                   | Result                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| Manifest refresh fails (6× 500) | Revision `phase44-20260817-live` retained, 3 weather + 8 ocean regions intact, 6 failures recorded, game continues, 2 canvases, 0 page errors |
| Marine region unavailable (503) | Retains `copernicus-marine-cache` with `north-atlantic` active, wave state preserved, **1 request, 0 retries** (was a 1,293-request storm), 0 page errors |
| Satellite region unavailable (503) | Falls to `nwp-fallback` / `weather-model`, coverage 0.317 low / 0.195 mid — sky not deleted, 1 request, 0 retries, 0 page errors |

No infinite retry, no crash, no empty world in any case.

## Debug maps

`?planetaryDebug=LIVE%20CACHE%20REGIONS` and `SATELLITE%20AUTHORITY` both report the same runtime
state as the game — revision `phase44-20260817-live`, 3 weather regions, 8 ocean regions — and the
route audit is bounded (`bounded: true`, max weather overlap 1, max ocean overlap 2). They are not a
separately hardcoded illustration.

The maps are DEV-only and carry no production render cost: without the query parameter the runtime
reports `debugMode: FINAL` and exactly 2 canvases, i.e. no map canvas or map data work is created.

## Visual acceptance

Captured with the physical satellite authority live, each screenshot paired with the physical state
it claims to show.

**One sun authority.** `sunDirection.y` is identical (0.53583) across every daylight capture
regardless of location or provider, moves coherently to 0.18738 at low sun (day factor 0.981) and
−0.80902 at night (day factor 0.000). Cesium terrain, the ocean shader and the cloud deck are lit
from one vector; there is no independent sun drift.

**Real reflectance drives visible colour.** Two real cells at matched altitude and sun:

| Cell                          | RRS443  | RRS560  | Source              |
| ----------------------------- | ------- | ------- | ------------------- |
| Deep Atlantic 35 N, 45 W      | 0.00560 | ~0.0011 | copernicus-marine   |
| Bahamas bank 25 N, 78.25 W    | 0.04824 | ~0.0629 | copernicus-marine   |

An 8.6× reflectance difference is visibly distinct and restrained, not exaggerated.

**Real sea state drives waves.** Hs 0.24 m (calm), 1.75 m (deep Atlantic), 2.41 m (regional maximum
at 30.75 N, 60.5 W); observed direction varies per cell (72°, −86°, 129°, −111°, 144°) rather than
following the current. The Gulf Stream cell (2.062 m/s east) shows current affecting detail
advection while wave direction stays observed.

**Cloud altitude ladder is continuous.** Through the same observed system, low/mid/high coverage
evolves smoothly FL380 → 25k → cloud top → inside → below (0.15/0.49/0.25 → 0.18/0.57/0.37) with no
reset, and inside-cloud state agrees with the physical `CloudState`. Night decks are not self-lit:
day factor 0.000 with the deck still present.

63 screenshots were captured with their scene, coordinates, altitude, provider and manifest revision
recorded in `tmp/phase44-cert/results/visual.json`, `handoff.json` and `matrix-*.json`. They are
retained as local QA artifacts (35 MB) and deliberately not committed; `tmp/phase44-cert/` is
gitignored, matching the existing `tmp/phase431-*` practice.

Screenshots produced by runs that failed for host reasons (dev server down, context creation
refused) are present in that directory and are **not** evidence; the accompanying JSON records which
rows errored.

## Performance

**This gate is not certified.** The host could not produce reproducible frame timing, and no Phase
4.4 FPS claim is made from it. Phase 4.3.1 figures remain references, never substituted for
measurements.

The same scene measured across this session spanned roughly 3× depending on host state
(`nyc-day-38k`: 36.76 / 89.29 / 90.09 / 94.34 / 101.01 / 119.05), driven by the four host effects
documented above rather than by the product. A same-host Phase 4.3.1 baseline — the only valid way
to separate host from regression — was attempted via a worktree and could not be created: the disk
was full at the time (`No space left on device`).

The best-quality dataset obtained is below: one headless hardware-GPU pass, Ultra, `perfTarget=120`,
queue-gated warmup, zero maximum streaming queue, each scene settled with the live revision installed.
GPU timers are reported independently and never summed.

| Scene            | 4.3.1 med | 4.4 med | Δ      | avg    | 1% low | P95 ms | P99 ms | CPU P95 | Cesium GPU P95 | Three GPU P95 | draws | frames | authority          |
| ---------------- | --------: | ------: | -----: | -----: | -----: | -----: | -----: | ------: | -------------: | ------------: | ----: | -----: | ------------------ |
| NYC day 38k      |    117.65 |  101.01 | −14.1% |  99.24 |  80.65 |   11.7 |   12.4 |     5.6 |           3.67 |          7.30 |   417 |    993 | physical-satellite |
| NYC night 38k    |    112.36 |   88.50 | −21.2% |  87.33 |  70.92 |   13.0 |   14.1 |     7.2 |           3.65 |          7.19 |   567 |    874 | physical-satellite |
| Manhattan day    |    116.28 |   79.37 | −31.7% |  78.07 |  62.11 |   14.8 |   16.1 |     7.3 |           7.42 |          4.85 |   373 |    781 | physical-satellite |
| Manhattan night  |     96.15 |   72.99 | −24.1% |  72.52 |  60.61 |   15.5 |   16.5 |     9.3 |          14.81 |         10.89 |   523 |    726 | physical-satellite |
| NYC night 2k     |     97.09 |   76.34 | −21.4% |  75.38 |  60.98 |   15.0 |   16.4 |     8.9 |          15.71 |         10.62 |   524 |    754 | physical-satellite |
| Rotterdam low    |    120.48 |  112.36 |  −6.7% | 107.05 |  66.67 |   10.9 |   15.0 |     4.5 |           5.11 |          4.59 |   208 |   1071 | nwp-fallback       |
| Lower Mississippi|    119.05 |  114.94 |  −3.5% | 109.23 |  68.49 |   10.2 |   14.6 |     4.1 |           3.81 |          5.25 |   239 |   1093 | blended-transition |
| Lake Superior    |    120.48 |  111.11 |  −7.8% | 109.98 |  84.75 |   10.3 |   11.8 |     4.2 |           2.96 |          5.62 |   256 |   1100 | physical-satellite |
| Cloudy GOES 38k  |    120.48 |  120.48 |   0.0% | 119.73 | 100.00 |    9.4 |   10.0 |     3.5 |           3.15 |          5.73 |   230 |   1198 | physical-satellite |
| Same system 25k  |    119.05 |  117.65 |  −1.2% | 115.40 |  96.15 |    9.5 |   10.4 |     3.7 |           3.41 |          5.64 |   229 |   1157 | physical-satellite |
| Same system 15k  |    119.05 |  116.28 |  −2.3% | 113.41 |  85.47 |    9.6 |   11.7 |     3.7 |           3.75 |          5.41 |   231 |   1142 | physical-satellite |
| Same system 10k  |    119.05 |  121.95 |  +2.4% | 116.30 |  75.76 |    9.4 |   13.2 |     3.8 |           3.84 |          5.34 |   234 |   1163 | physical-satellite |
| Same system 5k   |    120.48 |  114.94 |  −4.6% | 107.35 |  64.52 |    9.8 |   15.5 |     3.9 |           4.48 |          5.06 |   237 |   1075 | physical-satellite |
| Cloud top        |    120.48 |  116.28 |  −3.5% | 108.92 |  95.24 |    9.7 |   10.5 |     3.7 |           3.44 |          5.59 |   230 |   1091 | physical-satellite |
| Inside cloud     |    119.05 |  103.09 | −13.4% |  93.05 |  31.15 |   11.9 |   32.1 |     4.3 |           4.56 |          8.02 |   233 |    931 | physical-satellite |

Against the hard product gates, every scene above meets median ≥ 60, average ≥ 55, P95 < 25 ms and
P99 < 35 ms. One scene misses the 1%-low floor: **inside observed cloud, 31.15 vs 40**.

How much of this table to trust:

- The **cloud scenes are the meaningful signal**, because the cloud path is what Phase 4.4 changed
  most, and they land within ±5% of their Phase 4.3.1 references while running real physical
  GOES authority. That is strong evidence Phase 4.4 did not regress the cloud path.
- The **ocean and coast scenes are excluded entirely**. They were measured before the `fog: true`
  fix, while the Three pass was aborting on every ocean frame, so their FPS was inflated (up to
  212 FPS at `ocean-38k`). They must be re-measured. Land and cloud scenes are unaffected —
  their screenshots show the aircraft, terrain and atmosphere rendering normally, confirming the
  exception did not fire where the local ocean mesh does not draw.
- The **NYC/Manhattan deltas are not a controlled comparison.** Phase 4.3.1's medians were captured
  on a different host whose panel presented a steady ~120 Hz, so its medians sit at that ceiling;
  this pass measured headless and uncapped. The 4.3.1 reference and the 4.4 measurement are not the
  same experiment, which is precisely what the missing same-host baseline would have resolved.

The following scenes were never successfully measured and are not reported: open ocean 2k/500 ft,
coast 500 ft, strong-wave cell, clear GOES control, below cloud, Everest clear, Everest weather,
deterministic wake encounter, persistent contrail.

### To finish this gate

On a quiescent machine with free disk: run `tmp/phase44-cert/matrix.mjs` headless against a fresh dev
server, then repeat it against `9c2ece2` in a worktree for a same-host Phase 4.3.1 baseline. The
harness, scene anchors (all real cells in the published caches) and settle gating are already in
place.

## Verification

- TypeScript project typecheck: **pass**.
- ESLint over `src` and `tests`: **pass**.
- Vite production build: **pass**; the pre-existing large main-chunk warning remains (5,305.98 kB).
- Environment publisher: **5 tests pass**.
- Copernicus Marine worker: **4 tests pass**.
- NOAA/EUMETSAT cloud workers: **4 tests pass**.
- Full Vitest suite: **927 pass, 2 fail across 121 files / 929 tests**. The two failures are the
  freshly reproduced, untouched Zen Autopilot baseline: takeoff phase `approach` versus `climb`, and
  climb command step `0.17818` versus `< 0.012` — the identical value recorded before Phase 4.4. No
  Zen Autopilot code was modified to make Phase 4.4 appear green. The suite grew by one test (928 →
  929): the new Marine retry-throttle regression test.
- `git diff --check`: **pass**.
- Published revision integrity: no `_raw`, no temporary revision, no staging artifact; manifest URLs
  resolve; every region below its cell cap.

## Honest provider status

| Provider     | Status                                                                                 |
| ------------ | -------------------------------------------------------------------------------------- |
| GOES-19      | **LIVE PHYSICAL** — exercised in the browser; sole authority and blend contributor       |
| GOES-18      | **LIVE PHYSICAL** — exercised in the browser across both footprints and the date line    |
| EUMETSAT MTG | **IMPLEMENTED-BUT-CREDENTIAL-BLOCKED** — converter present; no registered scientific input |
| Himawari HCAI | **FALLBACK-ONLY** — real-time access restricted; no RGB imagery is converted to physics |

Phase 4.4 delivers a **globally extensible live environment routing architecture** with a
representative eight-region Marine deployment and multiple physical satellite footprints. It is not
a claim that every point on Earth has physical satellite cloud observation.

## Honest limits

- The performance gate is open; no Phase 4.4 FPS number should be quoted as certified, and the ocean
  performance scenes specifically must be re-measured after the render fix.
- A same-host Phase 4.3.1 performance baseline was not obtained (host disk exhaustion), so no
  quantitative regression verdict is available.
- The manifest is global infrastructure; deployed scientific truth remains the union of materialized
  regional footprints.
- Marine colour is daily NRT, waves three-hourly, currents six-hourly; independent timestamps are
  preserved rather than advertised as simultaneous.
- Physical satellite authority is valid only inside its footprints and only while the scan is recent:
  weight decays as `exp(-ageHours / 2.5)` and yields to NWP after roughly 7.6 h.
- Satellite products observe cloud top far more often than base; cloud base remains explicitly
  thermodynamic/NWP inferred.
- Terrain/convective flow, wakes and procedural meso/micro reconstruction remain bounded analytical
  models, not CFD.
- Icing remains a shared environmental risk state, not an airframe ice-accretion model.
- Long-run (15–30 minute) stability and rapid-teleport stress were scripted
  (`tmp/phase44-cert/stability.mjs`) but not executed; bounded residency and memory were instead
  evidenced across the long route and the 10 lifecycle cycles.
- Live caches and raw scientific inputs remain ignored deployment artifacts.
