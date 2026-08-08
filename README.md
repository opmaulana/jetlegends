# Jet Legends — Zen Flight

An endless procedural sky. No targets, no timers, no fail state — just weather rolling in, light
changing across the day, and an aircraft that rewards a gentle hand.

Built with TypeScript, React and Three.js. Aircraft and effects are generated in code; the globe
streams real elevation and satellite surface tiles with procedural offline fallbacks.

The self-hosted CesiumJS migration path, Copernicus processing commands, flight-tuned viewer, and
GPU-instanced city system are documented in
[`docs/CESIUM_FLIGHT_ARCHITECTURE.md`](docs/CESIUM_FLIGHT_ARCHITECTURE.md).

## Run

```bash
npm install
npm run dev
```

Then open the Vite URL, usually `http://127.0.0.1:5173`.

## Quality checks

```bash
npm run build   # typecheck + production bundle
npm run test    # unit tests, including flight model and stunt detection
npm run lint
```

## Controls

| Key        | Action                                     |
| ---------- | ------------------------------------------ |
| `↑` `↓`    | Pitch nose up / down                       |
| `←` `→`    | Roll (also `A` / `D`)                      |
| `Q` `E`    | Rudder                                     |
| `W` `S`    | Throttle up / down                         |
| `Shift`    | Afterburner                                |
| `Space`    | **Direct law** — unlock the flight envelope |
| `C`        | Change camera (chase, cinematic, cockpit, orbit) |
| `G`        | Landing gear                               |
| `R`        | Restart the flight somewhere new           |
| `P` / `Esc`| Pause                                      |
| `F3`       | Framerate                                  |

Gamepads and touch controls are supported.

### Flying a Cobra

Get fast and level, cut the throttle, then **hold `Space` and pull all the way back**. The wing
stalls, the nose swings up past vertical, and the aircraft keeps sliding forward on momentum before
the nose drops back down. Release and fly away level to score it.

Other maneuvers the game recognises: inside and outside loops, aileron rolls, Immelmann turns,
Split-S, knife-edge flight and sustained inverted cruise.

## How it works

### Atmosphere (`src/game/Atmosphere.ts`)

One system owns the sky, the sun and moon, fog, stars and the renderer's exposure, all driven from a
single `timeOfDay` value. It is deliberately the *only* thing allowed to touch `scene.background`,
`scene.fog` and the light colours — the previous build had a day/night system stamping a flat colour
over the procedural sky every frame, which is why the world looked like grey card.

Image-based lighting is baked from the sky itself with a `PMREMGenerator`, re-baked only when the
sun has visibly moved.

### Weather (`src/world/weather/`)

`WeatherDirector` crossfades between presets (clear, fair, cloudy, sea mist, rain, thunderstorm).
Nothing reads the presets directly — every system reads one blended `WeatherSample`, so a transition
is a numeric lerp and light, fog, cloud cover, rain and wind all move together.

- `CloudLayer` — instanced, view-facing puffs shaded from the sun direction, so cloud tops catch the
  light and undersides sit in shadow. Coverage fades in with `cloudiness` rather than popping.
- `RainSystem` — 14 000 streaks simulated entirely in the vertex shader, so falling rain costs no
  CPU time per frame.

### Flight model (`src/aircraft/FlightDynamics.ts`)

Attitude is a quaternion integrated from body rates, so there are no Euler limits and the aircraft
can point anywhere — loops and sustained high-alpha attitudes both work.

Past the stall angle the wing blends to a flat-plate model: lift collapses and drag rises steeply.
That is exactly the physics that makes a Cobra work, and it is why the maneuver bleeds so much speed.

The fly-by-wire control law commands *rates*, not surface deflections. With the stick centred it
holds 1 G (a C* law) rather than holding an attitude — without that the nose stays put, alpha decays
to zero and the aircraft mushes into a sink while looking perfectly level. Direct law removes the
alpha and G protections and hands the whole envelope to the player.

### Stunt detection (`src/aircraft/StuntDetector.ts`)

Maneuvers are recognised from accumulated rotation arcs rather than snapshots of attitude, so a loop
is "one full 2π of pitch rotation" however it was flown. A Cobra is only scored once the aircraft
settles back to level — otherwise the same high-alpha phase is just the first quarter of a loop.

### World (`src/world/`)

`GlobeQuadtree` streams WGS84 terrain using AWS Terrarium elevation. Mesh density and maximum LOD
increase with decreasing height above ground, so cruise stays fast while low passes resolve down to
near-field terrain spacing. EOX Sentinel-2 Cloudless 2024 tiles provide observed surface colour;
climate classification remains underneath as the loading/offline fallback. Both DEM and compressed
surface tiles persist in IndexedDB after they have been flown over.

Observed imagery is treated as altitude-dependent macro colour: it is prepared before the final DEM
LOD handoff, fades in over stable geometry, and recedes close to the ground where its native 10 m
pixels would otherwise look blurry. Near the surface, procedural rock, soil, snow and canopy detail
therefore dominate while the collision and visible shape continue to come from the real DEM.

The default EOX imagery is licensed for non-commercial use under CC BY-NC-SA 4.0 and requires the
attribution rendered by `App.tsx`. For commercial distribution, set `VITE_REAL_SURFACE_URL` to a
licensed compatible `{z}/{y}/{x}` JPEG WMTS template and update the attribution, or set
`VITE_DISABLE_REAL_SURFACE=true` to run only the procedural surface.

## Project structure

- `src/game` — engine loop, renderer, post-processing, atmosphere, camera, input, audio, store
- `src/aircraft` — flight dynamics, stunt detection, procedural aircraft construction
- `src/world` — procedural terrain streaming, biomes, ocean, weather
- `src/effects` — contrails and wingtip vortices
- `src/ui` — React menu, HUD, settings, hangar
- `legacy` — the original single-file prototype, preserved
