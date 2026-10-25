# perf-sim — headless frame-cost simulation

Runs the game's own world code and Cesium 1.129's own CPU paths against a scene with no GPU, on
deterministic NYC-density synthetic data, and reports where frame time goes. No browser, no
rendering, no screenshots.

```bash
npm run perf:sim   # ~30 s; writes tools/perf-sim/out/report.{md,json}
```

| Probe | What runs for real | What it answers |
| --- | --- | --- |
| P1 | `GlobeSurfaceTile.prototype.pick` on Cesium heightmap meshes | Cost of one `globe.getHeight` |
| P2 | `ProceduralBuildingRenderer.activateTile`, `buildBuildingChunkGlb` | One building admission (one per frame) |
| P3 | `BillboardCollection` + `Scene.getHeight/updateHeight` on a real `PrimitiveCollection` | Cost of `RELATIVE_TO_GROUND` lamps |
| P4 | `ProceduralRoadRenderer.updateTrafficPositions`, `createRoadTrafficStreams` | 10 Hz traffic tick |
| P5 | `OsmBuildingCoverageIndex` on Cesium `Event`s | `tileVisible` identity scans |
| P6 | `ProceduralRoadRenderer.rebuild(…, "full")` | One road tile rebuild |
| P7 | Game road policy (`roadLodFor`, relevance bands) + Cesium `ApproximateTerrainHeights` → software rasteriser | Classification-volume overdraw |
| P8 | Analytic, from `RenderPipeline` / `CloudLayer` configuration | Overlay post chain and clouds |
| P9 | P2–P7 costs on the code's own cadences | 60 s low-level flight: hitches, 1% low |

`harness/fakeScene.ts` is the GPU-less scene; `harness/cesiumInternals.ts` lists every Cesium
internal it binds to; `harness/gpuModel.ts` holds the only assumed constants (GPU throughput).
Findings and the recommended architecture: [`docs/PERFORMANCE_ROOT_CAUSES.md`](../../docs/PERFORMANCE_ROOT_CAUSES.md).

Use it as a regression guard: a change that reintroduces per-feature terrain sampling, oversized
classification volumes, or atomic multi-millisecond admissions shows up here without a GPU.
