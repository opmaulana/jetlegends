# Performance Notes

Jet Legends Academy targets 120 FPS on capable desktop browsers, but browsers and devices vary.

Implemented performance tools:

- `requestAnimationFrame` loop
- delta-time clamping
- object pools for bullets, missiles, and explosions
- instanced trees
- lightweight procedural aircraft
- capped pixel ratio
- optional shadows
- quality presets: low, medium, high, ultra, auto
- throttled HUD state updates
- simple geometry for traffic, passengers, buildings, roads, and terrain

Future upgrades:

- geometry LOD for aircraft and buildings
- GPU particle trails
- terrain chunks with culling
- audio worklet engine synthesis
- optional WebGPU renderer when Three.js support is mature
