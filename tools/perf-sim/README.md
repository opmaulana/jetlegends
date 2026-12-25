# perf-sim — frame-cost gates

Runs the game's own world code headless, with no browser, GPU or screenshots, on deterministic
New York-density synthetic data (`harness/nyc.ts`). Each hot path is measured and fails the run
when it exceeds its budget.

```bash
npm run perf:sim   # ~5 s; writes tools/perf-sim/out/report.{md,json}
```

| Gate                                | Thread | What runs for real                                                                   |      Budget |
| ----------------------------------- | ------ | ------------------------------------------------------------------------------------ | ----------: |
| Ground height sample                | render | `ElevationStore.sample` over 1,920 resident grids, z10–z16                           |        2 µs |
| Dense tile to every tier            | worker | `BuildingWorldHost`: fetch, decode, ground, admit and build GLBs for 7,500 buildings |    1,000 ms |
| Longest building-world step         | worker | The same run, its longest single tick                                                |      600 ms |
| Road raster tile, z16 / z14         | worker | `WorldWorkerRuntime` `roads:paint` from a packed leaf                                |    2 / 4 ms |
| City light-field cell               | worker | `lights:build`: lamps and vehicle paths as GPU buffers                               |       80 ms |
| Hydrology raster tile, z9 / z12     | worker | `hydro:paint`: 3,000 reaches and 400 lakes                                           |    4 / 1 ms |
| OSM coverage, first sight / steady  | render | `OsmBuildingCoverageIndex` on Cesium `Event`s, OSM Buildings schema                  | 4 / 0.15 ms |
| Cloud ray-march samples, Ultra 4K   | GPU    | Counted from `CLOUD_QUALITY.ultra`                                                   |        80 M |
| Image pipeline reads, 4K with bloom | GPU    | Counted from the bloom chain and finalize stage layout                               |       120 M |
| Light pool fragments per city pixel | GPU    | Real lamp density from `lights:build`, pool quad size from the shader                |         1 x |
| Terrain cloud occluder, per frame   | render | `TerrainCloudOccluder` over 7,215 resident elevation grids                           |      0.3 ms |

Timed budgets leave several times the headroom over what the code measures on a development
container and, where the replaced approach was measured, sit below its cost. Timings vary by
machine, so each regression also has a deterministic guard that runs with `npm test`:

- `tests/unit/architectureGates.test.ts`: no terrain-classification primitives; terrain picks,
  ground-clamped entities and height references only at their listed call sites; every worker
  bundle listed, kept under `src/world`, without barrels, DOM globals or unlisted packages.
- `tests/unit/osmBuildingCoverage.test.ts`: identities are read without scanning every property
  of every feature.
- `tests/unit/buildingWorld.test.ts`: chunk GLBs reach the render thread as transferred buffers.

Raster gates measure path geometry only (Node has no canvas), so they bound the work a tile
asks of the worker rather than the cost of filling pixels.

Findings and status: [`docs/PERFORMANCE_ROOT_CAUSES.md`](../../docs/PERFORMANCE_ROOT_CAUSES.md).
Visual systems and what they cost: [`docs/VISUAL_SYSTEMS.md`](../../docs/VISUAL_SYSTEMS.md).
