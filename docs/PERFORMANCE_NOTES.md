# Performance contract

Jet Legends does not have a universal 60 or 120 FPS ceiling. Rendering follows browser
`requestAnimationFrame`; players independently select Auto, 60, 90, 120, 144, or Unlimited while
graphics quality remains a separate choice. Auto classifies the display from stable rAF intervals
and selects the highest useful 60/90/120/144 budget it can sustain.

`FrameBudgetGovernor` compares rolling frame time with the selected target (16.67, 11.11, 8.33,
or 6.94 ms), degrades quickly, restores slowly, and reports when the target is unsustainable at a
preset's visual floor. GPU pressure first trades renderer resolution and Cesium refinement; CPU or
streaming pressure first reduces bounded semantic detail and defers GLB uploads. Roads and
buildings continue to exist at every tier—the representation gets cheaper, not the semantic world.

The governor never changes flight integration, input sampling, aircraft state, or camera physics.
`GameLoop` passes an unclamped rAF interval only to performance measurement while simulation keeps
its existing clamped delta.

Development benchmark capture starts with a `jla-benchmark-start` event and returns a
`jla-benchmark-complete` result containing median/average/low FPS, P50/P95/P99 frame time,
CPU/GPU timing, long frames, draw/geometry/streaming counts, and the average admitted detail.
Warmup frames are excluded. `jla-governor-debug` supports profiling-only disable, freeze, forced
pressure, and forced target overrides.

Implemented cost controls include batched semantic roads, worker-built building GLBs, bounded GPU
uploads, dynamic Cesium terrain/building SSE, renderer resolution scaling, shader-based night
emission, object pools, instancing, optional shadows, and throttled React telemetry.
