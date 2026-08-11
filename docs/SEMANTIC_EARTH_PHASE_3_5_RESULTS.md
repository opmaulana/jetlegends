# Semantic Earth Phase 3.5 — diversity and refresh-aware performance

Date: 2026-08-11  
Starting branch / HEAD: `precombat-world-pass` / `062ee15b84aa882ed084064378b042cebbe796ad`  
Overture release / schema: `2026-06-17.0` / `v1.17.0`

This pass keeps the existing semantic graphs, arbitrary-footprint worker path, representation state
machine, and dynamic night model. It adds no competing world or quality architecture.

## Frame contract

Frame rate and graphics quality are independent persisted settings. The player can select Auto,
60, 90, 120, 144, or Unlimited. Auto observes stable rAF intervals, chooses a 60/90/120/144
class, downshifts only after eight seconds at the visual floor, and restores a higher class only
after fifteen seconds of strong headroom. Explicit targets are never silently changed.

The shared `FrameBudgetGovernor` measures raw rAF frame time separately from the simulation's
existing clamped delta. It tracks short/long averages and P95/P99, degrades after 0.35 seconds of
sustained pressure, restores after 2.5 seconds of headroom, classifies CPU/GPU/streaming/balanced
pressure, and reports a target as unsustainable after two seconds at its floor.

GPU pressure favors Three/Cesium resolution and SSE changes. CPU pressure favors semantic road and
building detail; streaming pressure additionally stops low-priority GLB uploads. The resulting
continuous budget also controls shoulders, markings, road-light density, window emission, city
clusters, procedural-building draw distance, and uploads per frame. Road budget changes rebuild at
most one non-urgent tile per frame. Flight integration, controls, aerodynamics, and camera physics
were not changed.

## Reference environment

- Apple M1 Pro, 8 CPU cores (6 performance + 2 efficiency)
- Integrated 14-core Apple GPU
- 16 GB unified memory
- Google Chrome 151.0.7922.77
- Primary raw matrix: Chrome viewport 1512 × 754 CSS pixels at DPR 2
- Additional fixed-viewport QA: 612 × 819 CSS pixels at DPR 1
- Effective test rAF class: 60 Hz; 90/120/144 throughput therefore cannot be claimed from this display

## Mandatory live regions

All values below come from bounded public Overture GeoParquet, not fixtures. Extract and built
world packs are ignored operator artifacts under `tmp/phase35` and `public/world`.

| Region | Exact bbox | Extract s | Roads | Connectors | Buildings | Parts | Skipped | JLST road/building tiles | Levels | Bytes |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| Tokyo | 139.73,35.66,139.79,35.72 | 1283.0 | 30,705 | 47,126 | 72,372 | 499 | 0 | 3 / 9 | 11–14 | 73,245,311 |
| Dubai | 55.25,25.18,55.31,25.24 | 1293.3 | 13,394 | 17,987 | 18,473 | 449 | 0 | 1 / 1 | 11 | 25,937,281 |
| Mumbai | 72.82,18.93,72.88,18.99 | 1243.7 | 5,615 | 5,664 | 23,639 | 35 | 0 | 2 / 2 | 11 | 18,000,871 |
| London | -0.15,51.49,-0.09,51.55 | 1284.7 | 31,799 | 48,119 | 35,506 | 6,801 | 0 | 6 / 5 | 11–13 | 65,216,117 |

Tokyo required 37 and Mumbai two connector positions reconstructed from Overture's own
`connectors[].at` position on unusually long road segments whose endpoints were outside the bounded
connector halo. Connectivity was not guessed; every published graph reports zero missing refs.

## Building metadata coverage

Percentages use normalized buildings as denominator. “Parts” is the share of parent buildings with
one or more attached part records.

| Region | Explicit height | Explicit floors | Neither | Roof metadata | Buildings with parts | OSM-sourced | Non-OSM |
|---|---:|---:|---:|---:|---:|---:|---:|
| Tokyo | 0.99% | 11.30% | 88.34% | 0.74% | 0.19% | 98.40% | 1.60% |
| Dubai | 6.77% | 7.64% | 92.11% | 0.02% | 0.89% | 92.71% | 7.29% |
| Mumbai | 0.05% | 1.87% | 98.12% | 0.08% | 0.04% | 21.43% | 78.57% |
| London | 12.83% | 34.48% | 56.15% | 4.50% | 3.43% | 98.31% | 1.69% |

This is a material geographic finding: Mumbai procedural fill is overwhelmingly inference-driven,
whereas London has far more floor, height, roof, and part structure. No country lookup table was
introduced; inference continues to use feature semantics and deterministic geometry.

## Non-metro morphology packs

These are separately extracted live Overture regions, not subsets copied from the primary-city
packs. Every row has zero malformed features and zero missing connector references.

| Archetype / region | Exact bbox | Roads | Connectors | Buildings | Parts | Road/building tiles | Levels | Bytes | Height | Floors | Roof | OSM source |
|---|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|
| Dense suburb / Setagaya | 139.62,35.63,139.66,35.67 | 8,448 | 10,580 | 51,535 | 11 | 1 / 6 | 11–14 | 37,750,874 | 1.29% | 2.36% | 0.10% | 56.55% |
| London suburb / Croydon | -0.12,51.35,-0.08,51.39 | 4,394 | 6,264 | 13,734 | 56 | 1 / 1 | 11 | 13,940,728 | 60.54% | 4.03% | 0.09% | 54.15% |
| Rural/desert / Marfa | -104.04,30.29,-104.01,30.32 | 714 | 907 | 1,723 | 0 | 4 / 2 | 11 | 1,733,654 | 45.85% | 0.17% | 1.74% | 51.25% |
| Small town / Lititz | -76.33,40.13,-76.27,40.18 | 2,379 | 3,262 | 7,602 | 0 | 4 / 4 | 11 | 7,575,290 | 70.24% | 0.07% | 0.17% | 53.51% |
| Mountain / Zermatt | 7.72,46.00,7.77,46.04 | 803 | 1,247 | 2,123 | 6 | 2 / 2 | 11 | 2,499,465 | 45.50% | 1.88% | 0.75% | 96.14% |
| Coastal / Monterey | -121.91,36.58,-121.86,36.62 | 5,212 | 8,384 | 8,292 | 602 | 2 / 2 | 11 | 13,513,820 | 79.25% | 3.33% | 0.39% | 97.23% |
| Industrial port / Rotterdam | 4.35,51.88,4.43,51.94 | 10,204 | 15,098 | 40,451 | 380 | 3 / 6 | 11–13 | 38,247,412 | 0.12% | 5.30% | 4.35% | 97.13% |
| Airport outskirts / Heathrow | -0.48,51.45,-0.40,51.51 | 9,687 | 14,538 | 18,024 | 43 | 2 / 2 | 11 | 21,290,935 | 75.92% | 2.33% | 0.36% | 36.63% |

Marfa required 15 connector positions reconstructed from Overture's own segment-relative
connector positions. The other seven packs required none. All eight publish closed RoadGraphs.

## Benchmark capture

Development URLs can request a warm, fixed capture with `benchmark`, `perfTarget`, `perfWarmup`,
and `perfDuration`. Warmup and sample duration are elapsed seconds, independent of target FPS.
Results are emitted outside the production bundle and include median/average,
1%/0.1% low, P50/P95/P99/max, CPU/GPU, heap, draw/triangle/geometry counts, queue maximum,
unsustainable state, and averaged governor/SSE/detail values. Shader/provider warmup is excluded.

The raw Chrome matrix in `benchmarks/phase35-reference-raw.json` is intentionally labelled by
validity. Tokyo and London reached a zero semantic queue during their short captures. Dubai retained
a small queue. Mumbai and NYC contain multi-second streaming hitches and are evidence of unresolved
teleport/streaming behavior, not steady-state FPS claims. Background-tab captures were rejected
after the harness exposed browser rAF throttling. The 60 Hz reference display cannot validate
greater-than-60 throughput, so 90/120/144 are verified as target-relative governor contracts only.

## Verification

- Production build: pass.
- Changed-file lint: pass.
- Targeted governor/benchmark/streaming tests: 36 passed.
- Full suite: 819 passed; the same two pre-existing `ZenAutopilot` assertions fail.
- Full repository lint remains blocked by eleven pre-existing `no-explicit-any` errors in
  `tests/unit/__probe.test.ts` and `tests/unit/visualPoseInvariance.test.ts`; no changed file has a
  lint error.

Numerical Black Marble / `NightEmissionField` was intentionally not implemented in this pass.

## Acceptance status

The semantic data and geographic-diversity objectives are complete. The high-refresh architecture
is implemented and is not capped at 60 FPS, but high-refresh performance acceptance is **not**
complete on this reference environment: the display is 60 Hz, and the measured dense scenes do not
sustain even the explicit 60 target at the tested Retina surface. Dubai is the clearest persistent
GPU/combined-workload bottleneck; Mumbai and NYC additionally expose large streaming/CPU tail
spikes. Phase 4 night art direction should not be used to hide these unresolved performance facts.
