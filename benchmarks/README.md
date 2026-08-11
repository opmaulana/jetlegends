# Jet Legends benchmark captures

This directory is deliberately outside `public/` and the Vite production bundle.

In development, use a deterministic URL such as:

```text
/?liveQa=1&teleport=tokyo&altitude=610&time=0.82
&semanticManifest=/world/v1/2026-06-17.0/tokyo/manifest.json
&benchmark=PERF-TOKYO-2K-NIGHT&perfTarget=120&perfWarmup=5&perfDuration=15
```

The hidden `[data-jl-benchmark-result]` element contains the completed JSON capture. Warmup frames
are excluded. Save only results taken after shader, imagery, semantic geometry, and major Cesium
tiles settle, and record the reference hardware alongside them. Cold load and worst streaming hitch
are separate observations; do not blend them into steady-state FPS.
