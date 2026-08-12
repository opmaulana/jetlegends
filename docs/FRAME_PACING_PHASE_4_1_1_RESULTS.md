# Phase 4.1.1 frame-pacing results

Date: 2026-08-13  
Reference browser: Chrome through the Codex in-app browser  
Reference scene: checked-in real NYC Overture pack, 38,000 ft, high quality

## Root causes and corrections

The original accepted run had a 60.24 FPS median but a 58.3 ms P95 and 16.86 FPS 1% low.
Stage attribution found three independent main-thread problems:

1. The governor and benchmark sampler requested the full civilization telemetry object every frame.
   That snapshot scans resident maps and renderer statistics and allocates active URL arrays. The hot
   path now reads constant-time queue counters. The deep snapshot is captured once during warm-up.
2. Road render materialization rebuilt a complete dense RoadGraph tile in one frame, and fine-grained
   governor changes could requeue every resident road batch. Render-only road tiles are now bounded,
   while the authoritative RoadGraph remains whole. Coarse pressure bands prevent bottleneck
   attribution changes from rematerializing the layer.
3. Three and Cesium resolution changes repeatedly reallocated drawing buffers. Both scales are now
   quantized and rate-limited; the governor is no longer reset by its own Three resolution change.

The benchmark now records exact CPU and civilization stages, per-frame heap deltas, inferred GC
frames, and dominant-stage attribution for every frame over 25 ms. Its GPU pressure remains the
maximum of the independent Cesium and Three timer queries, never their sum. Warm-up is a minimum and
sampling cannot start until semantic, road-render and building-upload queues have remained empty for
two continuous seconds.

## Accepted NYC result

The final 12-second sustained-settle acceptance used the 59 MB NYC pack (25,432 roads, 41,001
connectors, 28,523 source buildings and 13,131 parts; 39,619 runtime procedural identities in the
deep snapshot).

| Metric | Result | Gate |
| --- | ---: | ---: |
| Median FPS | 117.65 | >= 60 |
| Average FPS | 88.06 | > 55 |
| 1% low | 57.14 | > 40 |
| P50 frame | 8.5 ms | informational |
| P95 frame | 16.8 ms | < 25 ms |
| P99 frame | 17.5 ms | < 35 ms |
| CPU P95 | 9.1 ms | materially below 54.3 ms |
| GPU P95 | 11.29 ms | within target |
| Civilization P95 | 0.8 ms | bounded |
| Road renderer P95 | 0.7 ms | bounded |
| Maximum queue | 0 | 0 |

A shorter post-correction confirmation produced median 120.48, average 107.51, 1% low 57.80,
P95 16.7 ms, P99 17.3 ms, CPU P95 10.4 ms, GPU P95 10.61 ms and queue 0.

## Settled matrix

These are short three-second diagnostic captures after queue-gated warm-up. `Pass` below applies the
Phase 4.1.1 tail gates; a high median does not override a failed tail.

| Scene | Median | Average | 1% low | P95 | P99 | Queue | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| NYC 38k night | 117.65 | 84.33 | 56.82 | 17.0 | 17.6 | 0 | Pass |
| NYC 10k night | 63.29 | 76.89 | 56.82 | 17.5 | 17.6 | 0 | Pass |
| NYC 2k night | 112.36 | 72.82 | 29.85 | 25.4 | 33.5 | 0 | Tail miss |
| JFK 500 ft night / low coast | 59.88 | 56.03 | 39.06 | 25.1 | 25.6 | 0 | Near miss |
| JFK coast 38k day | 59.88 | 55.52 | 39.06 | 25.1 | 25.6 | 0 | Near miss |
| Everest mountain day | 120.48 | 115.98 | 60.24 | 9.3 | 16.6 | 0 | Pass |
| NYC 38k storm + mixed heavy clouds | 120.48 | 105.44 | 58.82 | 16.7 | 17.0 | 0 | Pass |
| NYC 38k, 90 target | 114.94 | 73.57 | 38.76 | 25.1 | 25.8 | 0 | Near miss |
| NYC 38k, 120 target | 120.48 | 101.72 | 58.14 | 16.7 | 17.2 | 0 | Pass |

The low-city/coast and 90-target near misses remain open performance evidence. A deterministic wake
encounter was not available through the live-QA pose controls, so normal bounded wake simulation was
covered by tests but a browser encounter capture is still pending.

## Production-data boundary

The checked-in NYC pack is a real Overture roads/buildings region and was exercised end-to-end here.
It does not yet prove live extraction of the newer water, infrastructure, places, land-use or
land-cover themes. No HydroRIVERS/HydroLAKES source archive is present in the workspace, and no
Copernicus or GOES/GFS cache endpoint is configured. Consequently this pass does not claim a serious
regional hydro materialization, live Copernicus ocean state, or live weather assimilation. Those
activation tasks remain blocked on production source/cache inputs rather than being represented by
fixtures.

## Verification

- ESLint: pass.
- TypeScript and Vite production build: pass; the existing 5.24 MB main-chunk warning remains.
- Focused adaptive-quality/frame-pacing tests: 19/19 pass.
- Full test run: after the focused governor correction, only the two pre-existing untouched
  `zenAutopilot.test.ts` failures remain (climb phase and climb-command step).
- `git diff --check`: pass.
