# Planetary World Phase 4.4 Results

Phase 4.4 expands the Phase 4.3.1 environment into a versioned live-region system. It keeps the
existing Cesium globe, Three overlay, `PlanetaryState`, `CloudLayer`, `OceanSystem` and
`FrameBudgetGovernor`; providers add normalized evidence, not parallel renderers or quality managers.

## Phase 4.4 status: CLOSED — BROWSER-VALIDATED, PHYSICALLY-VALIDATED and PERFORMANCE-CERTIFIED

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
| **Performance gate**              | **PERFORMANCE-CERTIFIED** — same-host A/B, median of 3, 27 scenes, 0 gate failures |

Phase 4.4 is therefore **declared closed**. Every functional, physical and visual gate is certified
against a real GPU browser, three runtime defects found by this pass are fixed, and the final gate —
a reproducible same-host performance matrix — is now certified: 27 scenes, three repetitions each,
Phase 4.3.1 and Phase 4.4 measured back to back on one quiescent host, with **0 absolute-gate
failures and 0 regressions beyond 10%**. No application quality setting was reduced to reach that
result, and no product code was changed by this performance pass.

### Closure checklist

| Requirement                                | Status | Evidence                                                          |
| ------------------------------------------ | ------ | ----------------------------------------------------------------- |
| Real Chrome hardware GPU works             | **✔**  | ANGLE Metal M1 Pro, `readPixels` verified, 2 canvases every scene   |
| Cloud GL error remains fixed               | **✔**  | 0 GL errors under 4.4; RGB failure reproduced under 4.3.1 only       |
| Ocean frame-abort remains fixed            | **✔**  | 0 tick failures under 4.4 on all 5 ocean scenes; 1 each under 4.3.1  |
| Marine retry storm remains fixed           | **✔**  | 1 request / 0 retries under injected 503; regression test asserts it |
| Lifecycle remains leak-free                | **✔**  | 10 cycles, 0 canvases after each, no context-limit warning           |
| Long route remains bounded                 | **✔**  | 9 stops, residency capped at 3 regions, 21 requests                  |
| Provider handoffs remain continuous        | **✔**  | Marine and GOES-18/19 overlaps within ordinary spatial variation      |
| Same-host A/B performance passes           | **✔**  | 27 scenes, median of 3, 0 gate failures, 0 regressions >10%           |
| Freshly fixed ocean scenes pass            | **✔**  | Re-measured post-fix; real Copernicus colour/wave/current live        |
| Freshly fixed cloud scenes pass            | **✔**  | Re-measured on complete 32×32 RGBA texture, GOES-19 authority active  |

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

Six host effects were identified and are recorded because each one initially produced a false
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
5. **Progressive swap growth within a run.** Even with ample disk, swap climbed 0.9 → 3.5 GB across a
   single matrix pass, and isolated ~100–125 ms frames appeared in *both* versions with 3–6 ms of
   application CPU. Phase 4.3.1 itself failed the 1%-low floor on two scenes under that pressure. The
   host is now quiesced before benchmarking and its state recorded per run; the certification pass held
   2.0–3.5 GB swap and 81% free memory.
6. **A fresh worktree has no `.env`.** `.env` is gitignored, so a comparison worktree silently lacks
   `VITE_CESIUM_ION_TOKEN` and Cesium never initialises at all — one canvas, one draw call, and a
   fictitious 131–147 FPS that looks like a plausible result. Any A/B built from worktrees must copy
   `.env` into both and assert 2 canvases before trusting a number.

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

**This gate is certified.** 27 control scenes, three repetitions each, Phase 4.3.1 and Phase 4.4
measured back to back on one quiescent host: **0 absolute-gate failures and 0 regressions beyond
10%**. No quality setting was reduced and no product code was changed to reach it.

### Three families of number, never mixed

The previous pass reported deltas as large as −31.7% by comparing a Phase 4.4 measurement against a
Phase 4.3.1 median captured on a different host on a different day. This report keeps three distinct
things apart:

| Family                              | What it is                                                            | Used for            |
| ----------------------------------- | --------------------------------------------------------------------- | ------------------- |
| **Historical 4.3.1 reference**      | `scenes.mjs` `ref`, from the Phase 4.3.1 pass on its own host/method    | Context only        |
| **New same-host 4.3.1 control**     | 9c2ece2 measured in this session, same host, same method, interleaved   | The regression base |
| **New Phase 4.4 measurement**       | 8890d31 measured in the same session, alternating within each pair      | The certified value |

The historical reference is *not* a valid base for this host, and the same-host control proves it by
how far it moved on identical code:

| Scene                      | Historical 4.3.1 ref | New same-host 4.3.1 control | Shift  |
| -------------------------- | -------------------: | --------------------------: | -----: |
| NYC day 38k                |               117.65 |                       107.5 |  −8.6% |
| NYC night 38k              |               112.36 |                        92.6 | −17.6% |
| Manhattan day 610 m        |               116.28 |                        97.1 | −16.5% |
| Manhattan night 610 m      |                96.15 |                        78.1 | −18.7% |
| NYC night 2k               |                97.09 |                        76.3 | −21.4% |
| Rotterdam low              |               120.48 |                       117.6 |  −2.4% |
| Lower Mississippi 1,500 m  |               119.05 |                       117.6 |  −1.2% |
| Cloudy GOES 38k            |               120.48 |                       112.4 |  −6.7% |
| Inside observed cloud      |               119.05 |                       116.3 |  −2.3% |

Phase 4.3.1's own medians land up to 21% below their historical references on this host under this
stricter settle policy (land/cloud mean −5.9%). That shift is a property of host and method, not of
either version — which is exactly why the previous pass's NYC/Manhattan "regressions" were artefacts.
Against the control that shares its host and method, Phase 4.4 sits within ±5%.

### A/B design

| Control                | How it was held equal                                                              |
| ---------------------- | ---------------------------------------------------------------------------------- |
| Source                 | Two **detached worktrees** — 9c2ece2 and 8890d31. `precombat-world-pass` never reset |
| Dependencies           | `node_modules` APFS-cloned from one tree, so both resolve byte-identical packages     |
| Data                   | The same `public/world` live caches, cloned; both serve `phase44-20260817-live`       |
| Environment            | `.env` copied byte-identically (verified by SHA-256) — same ion token and Cesium knobs |
| Dev server             | Identical invocation, adjacent ports (5191 = 4.3.1, 5190 = 4.4)                     |
| Browser / GPU          | One **fresh browser process per A/B pair**, so neither inherits the other's state     |
| Order                  | Swapped every repetition (rep 1/3 A→B, rep 2 B→A) so second-position bias cancels    |
| Quality                | Ultra, `perfTarget` 120, `pixelRatioCap` 2, shadows on, resolution scale 0.600 both  |
| Camera / time / weather | Same query pose, `dayCycle` off, fixed `timeOfDay`, `worldSeed` 42007                |
| Sample                 | 10 s after settle, identical warm-up policy, median of 3 repetitions                 |

A and B are measured within roughly two minutes of each other inside one browser, so host drift
affects both nearly equally rather than accruing to whichever ran first.

### Host conditions

| Item                | Value                                                                   |
| ------------------- | ----------------------------------------------------------------------- |
| Browser             | Google Chrome 151.0.7922.138 (system binary), headless                   |
| Renderer            | `ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro)` — hardware, verified  |
| WebGL1 / WebGL2     | Both; `EXT_disjoint_timer_query_webgl2` present                          |
| Max texture size    | 16384                                                                    |
| Free disk           | 58.6 – 60.4 GiB throughout (the blocked pass ran at 152 MiB)              |
| Swap used           | 2.0 – 3.5 GB (the blocked pass reached ~7 GB)                             |
| Memory free         | 81% after quiescing; unrelated heavy applications closed                  |
| Display             | Built-in Liquid Retina XDR, 3024 × 1964                                   |

**Refresh behaviour was measured, not assumed.** ProMotion cannot be pinned without changing the
user's system display settings, so instead the panel was removed from the loop entirely and the
result verified three ways:

| Configuration                          | Median rAF | On the 16.67 ms grid | Meaning                          |
| -------------------------------------- | ---------: | -------------------: | -------------------------------- |
| Headless, vsync off, idle page          |    17.7 ms |                  45% | Idle BeginFrame source — not the game |
| Headless, vsync off, **real draw loop** |     0.2 ms |     0% (uncapped)    | **Used**: no display in the loop   |
| Headless, vsync on, real draw loop      |     8.3 ms |                   0% | Synthetic 120 Hz, *not* the panel  |

Frame timing is therefore free of the refresh quantisation that produced the earlier false 46%
"regression", and the reported cadence is the product's own cost.

### Method corrections this pass had to make first

Three harness faults were found and fixed before any number was trusted. Each one had already
produced a plausible-looking but fictitious result.

1. **Cesium was not initialising at all.** `.env` is gitignored, so a fresh worktree has no
   `VITE_CESIUM_ION_TOKEN`. Runs reported `canvases: 1` and average `drawCalls: 1` while claiming
   131–147 FPS — a Three-only scene with no globe. Fixed by copying `.env` identically into both
   trees; runs now report 2 canvases and 185–381 Cesium commands. A guard now **rejects any sample
   averaging ≤ 8 draw calls** instead of recording it.
2. **The product's warm-up does not gate Cesium.** `Game`'s benchmark warm-up waits on the semantic
   road/building queues only, leaving Cesium free to stream terrain, imagery and OSM buildings into
   the measured window. Phase 4.3.1 measured **86.96 FPS and then 135.14 FPS** on `manhattan-day-610`
   with 185 vs 126 Cesium commands — a 55% swing on identical code that no amount of repetition would
   have fixed. The harness now loads the scene *without* the `benchmark` parameter, holds until
   `globe.tilesLoaded`, `osmBuildings.tilesLoaded` and `googlePhotorealistic.tilesLoaded` are all true
   **and** every semantic/road/building-upload queue is zero, continuously for 3 s, then dispatches
   `jla-benchmark-start` itself. Content became deterministic (185 / 184 / 184 commands) and the
   spread collapsed to 5%.
3. **Cloud authority had aged out.** The published scan is `2026-08-16T18:50Z` and physical weight
   decays below the router's floor after ~7.6 h, so every cloud scene would have certified
   `nwp-fallback` — not the path Phase 4.4 changed. Playwright's clock cannot be used because it also
   drives `performance.now()` (that pins every scene to 62.50 FPS). Only wall-clock `Date` is shifted;
   `performance.now()` was verified still fractional and unquantised, and the shift is applied
   identically to A and B.

### Same-host A/B result, median of three repetitions

Gates: median ≥ 60, average ≥ 55, 1% low ≥ 40, P95 < 25 ms, P99 < 35 ms.

| Scene                        | 4.3.1 same-host median | 4.4 same-host median | Δ      | 4.4 average | 4.4 1% low | P95 ms | P99 ms | Result |
| ---------------------------- | ---------------------: | -------------------: | -----: | ----------: | ---------: | -----: | -----: | ------ |
| NYC day 38k | 107.5 | 107.5 | +0.0% | 104.8 | 79.4 | 11.3 | 12.6 | **PASS** |
| NYC night 38k | 92.6 | 88.5 | −4.4% | 87.2 | 58.5 | 12.9 | 17.1 | **PASS** |
| Manhattan day 610 m | 97.1 | 95.2 | −1.9% | 94.1 | 72.5 | 12.2 | 13.8 | **PASS** |
| Manhattan night 610 m | 78.1 | 76.3 | −2.3% | 75.8 | 63.7 | 14.6 | 15.7 | **PASS** |
| NYC night 2k | 76.3 | 74.6 | −2.2% | 74.2 | 60.6 | 15.5 | 16.5 | **PASS** |
| Rotterdam low | 117.6 | 116.3 | −1.2% | 111.4 | 78.7 | 10.1 | 12.7 | **PASS** |
| Lower Mississippi 1,500 m | 117.6 | 112.4 | −4.5% | 107.1 | 64.1 | 10.5 | 15.6 | **PASS** |
| Lake Superior low | 117.6 | 114.9 | −2.3% | 113.6 | 87.7 | 10.1 | 11.4 | **PASS** |
| Open ocean 38k | 222.2 † | 122.0 | n/c † | 116.0 | 71.4 | 9.7 | 14.0 | **PASS** (gates) |
| Open ocean 10k | 200.0 † | 120.5 | n/c † | 114.5 | 87.7 | 10.2 | 11.4 | **PASS** (gates) |
| Open ocean 2k | 217.4 † | 113.6 | n/c † | 111.7 | 81.3 | 10.3 | 12.3 | **PASS** (gates) |
| Open ocean 500 ft | 212.8 † | 122.0 | n/c † | 114.5 | 76.3 | 10.0 | 13.1 | **PASS** (gates) |
| Coast 500 ft | 123.5 | 114.9 | −6.9% | 112.5 | 73.0 | 10.7 | 13.7 | **PASS** |
| Real 2.41 m wave cell 500 ft | 200.0 † | 112.4 | n/c † | 111.1 | 85.5 | 10.4 | 11.7 | **PASS** (gates) |
| Clear GOES control 38k | 113.6 | 108.7 | −4.3% | 102.9 | 78.7 | 11.2 | 12.7 | **PASS** |
| Cloudy GOES 38k | 112.4 | 112.4 | +0.0% | 111.1 | 84.7 | 10.7 | 11.8 | **PASS** |
| Same system 25k | 119.0 | 119.0 | +0.0% | 113.4 | 83.3 | 10.2 | 12.0 | **PASS** |
| Same system 15k | 117.6 | 116.3 | −1.2% | 110.7 | 87.7 | 10.1 | 11.4 | **PASS** |
| Same system 10k | 117.6 | 114.9 | −2.3% | 114.3 | 91.7 | 9.9 | 10.9 | **PASS** |
| Same system 5k | 120.5 | 112.4 | −6.7% | 111.2 | 71.4 | 10.4 | 14.0 | **PASS** |
| Cloud top | 117.6 | 114.9 | −2.3% | 113.8 | 89.3 | 10.1 | 11.2 | **PASS** |
| Inside observed cloud | 116.3 | 114.9 | −1.1% | 114.1 | 90.1 | 10.2 | 11.1 | **PASS** |
| Below observed cloud | 105.3 | 105.3 | +0.0% | 99.1 | 68.0 | 12.0 | 14.7 | **PASS** |
| Everest clear | 106.4 | 104.2 | −2.1% | 99.7 | 60.6 | 11.5 | 16.5 | **PASS** |
| Everest weather | 107.5 | 105.3 | −2.1% | 101.2 | 64.5 | 11.2 | 15.5 | **PASS** |
| Deterministic wake encounter | 123.5 | 120.5 | −2.4% | 116.8 | 74.6 | 9.9 | 13.4 | **PASS** |
| Persistent contrail | 126.6 | 126.6 | +0.0% | 118.7 | 71.4 | 9.6 | 14.0 | **PASS** |

† **The Phase 4.3.1 ocean baseline does not exist, and no re-run can create it.** Phase 4.3.1's water
material declares `fog: true` without fog uniforms, so `refreshFogUniforms` throws and `GameLoop`'s
guard discards the whole frame's rendering on every ocean-visible frame. Measured in this session,
Phase 4.3.1 on those five scenes shows all three symptoms simultaneously:

| Signal                    | 4.3.1 (ocean scenes) | 4.4 (ocean scenes) |
| ------------------------- | -------------------: | -----------------: |
| `GameLoop` tick failures  |     1 (deduplicated) |              **0** |
| Application CPU P95       |         0.4 – 1.7 ms |      3.6 – 4.2 ms  |
| Three draw calls          |                  171 |            185–191 |

200–222 FPS is the speed of *not drawing the ocean*. The delta is therefore marked **n/c** (not
comparable) rather than reported as a −44% regression, and those scenes are certified against the
absolute gates alone. This is a fresh in-session reproduction of the defect Phase 4.4 fixed, not a
citation of the earlier finding.

### Full recorded metrics, Phase 4.4, median of three

GPU timers are per-context and **never summed**; `gpuTimingModel` is `concurrent-context-max`.

| Scene | 0.1% low | P50 ms | max ms | CPU P95 | Cesium GPU P95 | Three GPU P95 | res scale | Cesium cmds | Three draws | max queue | authority |
| ----- | -------: | -----: | -----: | ------: | -------------: | ------------: | --------: | ----------: | ----------: | --------: | --------- |
| NYC day 38k | 60.2 | 9.3 | 28 | 5.7 | 3.41 | 6.57 | 0.600 | 231 | 187 | 0 | physical-satellite |
| NYC night 38k | 17.5 | 11.3 | 118 | 7.2 | 3.85 | 7.00 | 0.600 | 381 | 187 | 0 | physical-satellite |
| Manhattan day 610 m | 37.3 | 10.5 | 31 | 6.3 | 6.31 | 3.71 | 0.600 | 185 | 187 | 0 | physical-satellite |
| Manhattan night 610 m | 34.1 | 13.1 | 31 | 8.9 | 13.50 | 10.12 | 0.600 | 338 | 187 | 0 | physical-satellite |
| NYC night 2k | 33.0 | 13.4 | 34 | 9.2 | 12.82 | 9.56 | 0.600 | 339 | 187 | 0 | physical-satellite |
| Rotterdam low | 59.5 | 8.6 | 27 | 4.3 | 5.69 | 5.57 | 0.600 | 21 | 187 | 0 | nwp-fallback |
| Lower Mississippi 1,500 m | 9.4 | 8.9 | 123 | 4.4 | 4.13 | 5.76 | 0.600 | 53 | 186 | 0 | blended-transition |
| Lake Superior low | 63.3 | 8.7 | 17 | 4.1 | 3.00 | 5.89 | 0.600 | 68 | 187 | 0 | physical-satellite |
| Open ocean 38k | 11.0 | 8.2 | 122 | 3.6 | 4.41 | 6.10 | 0.600 | 29 | 188 | 0 | physical-satellite |
| Open ocean 10k | 55.6 | 8.3 | 25 | 3.7 | 4.63 | 6.48 | 0.600 | 28 | 191 | 0 | physical-satellite |
| Open ocean 2k | 55.6 | 8.8 | 26 | 3.9 | 5.03 | 6.81 | 0.600 | 36 | 191 | 0 | physical-satellite |
| Open ocean 500 ft | 9.6 | 8.2 | 113 | 3.9 | 4.74 | 6.70 | 0.600 | 41 | 191 | 0 | physical-satellite |
| Coast 500 ft | 11.1 | 8.7 | 117 | 4.1 | 3.10 | 6.69 | 0.600 | 50 | 185 | 0 | physical-satellite |
| Real 2.41 m wave cell 500 ft | 11.3 | 8.9 | 115 | 4.2 | 3.23 | 7.14 | 0.600 | 49 | 190 | 0 | physical-satellite |
| Clear GOES control 38k | 35.1 | 9.2 | 96 | 4.5 | 3.14 | 7.34 | 0.600 | 44 | 189 | 0 | blended-transition |
| Cloudy GOES 38k | 74.6 | 8.9 | 17 | 4.1 | 3.29 | 6.75 | 0.600 | 42 | 188 | 0 | physical-satellite |
| Same system 25k | 56.8 | 8.4 | 25 | 4.0 | 3.59 | 6.42 | 0.600 | 41 | 189 | 0 | physical-satellite |
| Same system 15k | 9.6 | 8.6 | 115 | 4.0 | 4.14 | 5.84 | 0.600 | 43 | 189 | 0 | physical-satellite |
| Same system 10k | 74.6 | 8.7 | 16 | 4.1 | 4.43 | 5.44 | 0.600 | 47 | 188 | 0 | physical-satellite |
| Same system 5k | 34.0 | 8.9 | 32 | 4.4 | 4.90 | 5.54 | 0.604 | 51 | 188 | 0 | physical-satellite |
| Cloud top | 76.3 | 8.7 | 15 | 4.0 | 3.65 | 6.24 | 0.600 | 41 | 190 | 0 | physical-satellite |
| Inside observed cloud | 66.2 | 8.7 | 16 | 4.4 | 4.36 | 6.08 | 0.600 | 44 | 190 | 0 | physical-satellite |
| Below observed cloud | 9.5 | 9.5 | 121 | 4.7 | 4.67 | 6.58 | 0.600 | 49 | 188 | 0 | physical-satellite |
| Everest clear | 10.1 | 9.6 | 115 | 5.1 | 2.99 | 6.22 | 0.600 | 16 | 188 | 0 | nwp-fallback |
| Everest weather | 13.9 | 9.5 | 115 | 4.9 | 3.04 | 6.40 | 0.600 | 16 | 190 | 0 | nwp-fallback |
| Deterministic wake encounter | 36.0 | 8.3 | 62 | 4.2 | 2.87 | 6.05 | 0.600 | 42 | 188 | 0 | physical-satellite |
| Persistent contrail | 10.0 | 7.9 | 115 | 3.3 | 2.92 | 6.04 | 0.600 | 37 | 185 | 0 | nwp-fallback |

Every Phase 4.4 row settled with **maximum streaming queue 0**, every settle-time semantic, road and
building-upload queue at 0, **0 `GameLoop` tick failures**, 2 canvases and revision
`phase44-20260817-live`. Resolution scale is 0.600 on both versions (0.604 once), so no scene bought
its result by rendering smaller.

### Freshly re-measured, as required

- **Ocean scenes are all new measurements** taken after the fog/material fix. Before benchmarking, an
  integrity pass on a fresh GPU process confirmed for each of 38k / 10k / 500 ft / coast / real wave
  cell: ocean renders (27,648 triangles), **0 tick failures, 0 GL errors, 0 page errors**, no context
  loss, and live `copernicus-marine` colour *and* waves *and* currents with genuinely distinct
  per-cell values — Hs 1.75 m deep / 0.62 m coast / **2.41 m** wave cell, periods 6.82 / 7.15 / 6.28 s,
  directions −111° / 144° / −86°, currents 0.302 / 0.108 / 0.243 m s⁻¹. The pre-fix ocean numbers
  (up to 212 FPS) are superseded and are not quoted as Phase 4.4 results anywhere.
- **Cloud scenes are all new measurements** on the RGBA observation texture. The integrity pass
  confirmed a complete **32 × 32 RGBA** patch (4,096 bytes, `format` 1023, non-zero coverage), **0 GL
  errors** from any texture entry point, and GOES-19 physical authority active.
- The RGB `glTexStorage2D` failure was reproduced **only under Phase 4.3.1** during this pass and
  **never once under Phase 4.4** — independent confirmation that the texture fix holds.

### Honest reading of this table

- **Residual ~115–123 ms single-frame host stalls remain** on some scenes, visible in the 0.1% low
  column (as low as 9.4) and in `max`. They are host, not product: application CPU during them is
  3–5 ms, and the same-session Phase 4.3.1 control shows the same stalls on the same host. They are
  reported rather than smoothed away. The 0.1% low is not one of the acceptance gates; the 1% low is,
  and every scene clears it with margin (lowest 58.5 vs the 40 floor).
- **Run-to-run spread** on Phase 4.4 medians is mostly under 15%, worst 20% (`clear-goes-38k`);
  Phase 4.3.1 worst is 23%. Median-of-three is therefore reported rather than any single run.
- **Cesium occasionally fails to construct a viewer at all** (~6% of runs early on, a different scene
  each time, both versions equally). Such a run yields no measurement and is retried up to three
  times; the retry trigger is strictly "no valid measurement of a settled world", never a disliked
  value, and attempt counts are recorded per run. Two of 162 runs needed a retry.
- **Two earlier attempts at this matrix were discarded**, not merged: one where Cesium never
  initialised, and one where Cesium was still streaming during the sample. Their data is retained
  under `tmp/phase44-cert/results/contaminated/` as the evidence for both diagnoses.
- Cloud authority per scene is reported **as observed** at capture time; scenes outside a current
  GOES footprint legitimately certify on `nwp-fallback`.

### Reproducing this

```
node tmp/phase44-cert/host-probe.mjs          # host, GL and refresh conditions
node tmp/phase44-cert/raf-ceiling.mjs         # is rAF capped by the panel?
JL_ORIGIN=<4.4 origin> node tmp/phase44-cert/integrity.mjs   # ocean/cloud pre-gate
bash tmp/phase44-cert/run-ab.sh               # 3 interleaved A/B repetitions
node tmp/phase44-cert/aggregate.mjs           # median-of-3 + gate evaluation
```

## Verification

- TypeScript project typecheck: **pass**.
- ESLint over `src` and `tests`: **pass**.
- Vite production build: **pass**; the pre-existing large main-chunk warning remains (5,305.98 kB).
- Environment publisher: **5 tests pass**.
- Copernicus Marine worker: **4 tests pass**.
- NOAA/EUMETSAT cloud workers: **4 tests pass**.
- Focused Phase 4.4 unit suites (live manifest, cached ocean provider, cached cloud provider,
  satellite authority router, cloud observation field, cloud state field, route QA): **29 tests pass
  across 7 files**.
- Full Vitest suite: **927 pass, 2 fail across 121 files / 929 tests**. The two failures are the
  Zen Autopilot baseline: takeoff phase `approach` versus `climb`, and climb command step `0.17818`
  versus `< 0.012`. This pass proved they predate Phase 4.4 rather than asserting it — the same test
  file was executed in the 9c2ece2 worktree and fails identically there, with the byte-identical value
  `0.178180099303435`. No Zen Autopilot code was modified to make Phase 4.4 appear green.
- `git diff --check`: **pass**.
- **No source churn**: the performance certification changed no product code. `git status --porcelain`
  is empty apart from this document; all harness work lives in gitignored `tmp/phase44-cert/`.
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

- The performance gate is certified on **one** host (M1 Pro, macOS, Chrome 151, headless, hardware
  ANGLE/Metal). It is not a claim about every GPU, and the absolute FPS values are specific to this
  machine; the *relative* A/B verdict is the transferable result.
- Certification measures an uncapped frame loop with the display removed from the loop. It therefore
  reports the product's frame cost, not what a vsync-limited player would observe.
- Residual ~115–123 ms single-frame host stalls remain and depress the 0.1% low on some scenes. They
  are demonstrably host (3–5 ms application CPU, identical in the same-session Phase 4.3.1 control) but
  they are not eliminated, only attributed.
- No same-host Phase 4.3.1 ocean baseline exists or can exist: Phase 4.3.1 aborts its Three render
  pass on every ocean frame, so those five scenes are certified against absolute gates only and their
  deltas are marked not-comparable.
- Cloud scenes are certified with wall-clock `Date` shifted into the published scan's authority window
  (`performance.now()` untouched, verified). Certifying the physical path against today's real clock
  would require a freshly published GOES scan.
- Long-run (15–30 minute) stability under the new settle-gated harness was not re-executed; bounded
  residency and memory remain evidenced by the long route and the 10 lifecycle cycles.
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
