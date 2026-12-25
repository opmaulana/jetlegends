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
npm run play
```

Or double-click `play.command` in Finder (macOS), or run `./play.command`. It installs
dependencies when needed, builds the game when something changed since the last build, serves it
and opens it in your browser. Ctrl+C in the terminal stops it. Add `--dev` (`npm run play -- --dev`)
for the hot-reload dev server, or `--rebuild` to force a fresh build.

The dev server alone:

```bash
npm install
npm run dev
```

Then open the Vite URL, usually `http://127.0.0.1:5173`.

### Optional Google Photorealistic world

Set `VITE_CESIUM_ION_TOKEN` in `.env`, enable Google Photorealistic 3D Tiles for
that ion account, then choose **Google 3D** on the launch screen. The integration
uses Cesium's Google helper (ion asset `2275207`), keeps required on-screen
credits visible, and configures the Google ion geocoder. If the asset, token,
quota, or connection is unavailable, launch continues on the standard Cesium
world. The two pipelines are exclusive: Google mode does not create World
Terrain, World Imagery, OSM Buildings, or the OSM road layer. Instead, runway
and collision heights are sampled directly from the Google 3D Tiles surface.
Google mode is intentionally opt-in because its streamed city mesh has a higher
GPU, memory, and network cost; `.env.example` exposes conservative tile detail
and cache budgets.

### Real-time weather and procedural clouds

With Weather set to **Live**, the aircraft's coordinates request current
conditions from Open-Meteo: low/mid/high cloud cover, rain, visibility, CAPE,
steady wind, direction, and gusts. Observations refresh every five minutes or
25 km, are cached for 15 minutes, and crossfade without random preset cycling.
If the API is offline, the last stable conditions remain active.

The WebGL2 cloud volumes adapt the MIT-licensed
[`procedural-clouds-threejs`](https://github.com/CK42BB/procedural-clouds-threejs)
profiles: cached 3D shape/detail/erosion noise, Beer-Lambert absorption,
Beer-powder edges, two-lobe Henyey-Greenstein scattering, silver linings, and
independently observed low, middle, and high cloud decks. See
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for attribution. Open-Meteo's
public endpoint is intended for non-commercial use; configure the paid or
self-hosted endpoint variables in `.env.example` for production.

### Live planetary caches

The browser reads one indexed `/world/live/manifest.json` and keeps at most the current, predicted
next, and previous/overlap ocean or physical-cloud regions resident. Build a complete versioned
revision with:

```bash
python3 -m venv .venv-ocean
.venv-ocean/bin/pip install -r scripts/ocean/requirements.txt -r scripts/weather/requirements.txt
.venv-ocean/bin/python scripts/environment/update-live-world.py \
  --python .venv-ocean/bin/python
```

The worker uses the official Copernicus Marine credential store and NOAA's unsigned public GOES
buckets; credentials and raw NetCDF never enter browser JSON. EUMETSAT scientific CLM/CTTH/OCA files
can be supplied with `--eumetsat-source-root`. A failed refresh leaves the previous manifest active.
See [`docs/PLANETARY_ENVIRONMENT_ARCHITECTURE.md`](docs/PLANETARY_ENVIRONMENT_ARCHITECTURE.md) for
authority, fallback and coverage limits.

The regional HUD map does not start another globe or download a second imagery
layer. Every four seconds it sparsely samples the terrain surface already active
under the aircraft (Google 3D or Cesium), vectorises the local shoreline and
elevation boundaries, and displays them as a north-up tactical map.

Low-level haze adapts Three.js' official
[`webgpu_custom_fog`](https://github.com/mrdoob/three.js/blob/master/examples/webgpu_custom_fog.html)
design: a geographic two-octave triangular-noise field animates a terrain-bound
fog top, combines it with weather distance haze, and clears above the band. The
band density is shared with the separate Cesium world canvas so the terrain and
aircraft do not show contradictory fog.

### Live air traffic

Real aircraft stream from [The OpenSky Network](https://opensky-network.org)
through a provider abstraction (`src/traffic/`). Regional state snapshots are
polled at a low rate around the player, dead-reckoned along each aircraft's
reported track between updates, and blended smoothly onto every fresh sample —
remote traffic never teleports. Provider downtime and rate limits back off
exponentially and the sky keeps flying on prediction. While the player is
taking off or landing, their active runway and its approach corridor stay
sterile; airborne traffic elsewhere is untouched. OpenSky does not grant CORS
to arbitrary origins, so the dev server proxies `/opensky`; production sets
`VITE_OPENSKY_URL` to its own relay. Toggleable in Settings.

### Flight school

**Flight School** (main menu or pause menu) runs guided lessons through a
`TrainingDirector` (`src/game/TrainingDirector.ts`): takeoff, basic flight,
aileron roll, loop, high-G turn, stall recovery, Cobra, and landing. Aerobatic
lessons are demonstrated first — the director flies the same `FlightInput`
contract the player and the Zen autopilot use, through the real physics — then
control returns to the player for step-by-step practice with live corrective
hints and a debrief score.

## Quality checks

```bash
npm run build   # typecheck + production bundle
npm run test    # unit tests, including flight model and stunt detection
npm run lint
```

## Controls

| Key         | Action                                                             |
| ----------- | ------------------------------------------------------------------ |
| `↑` `↓`     | Pitch nose up / down                                               |
| `←` `→`     | Roll — bank left / right                                           |
| `A` `D`     | Rudder — yaw left / right (`Q` / `E` alias)                        |
| `W` `S`     | Throttle up / down — on the runway and in the air                  |
| `+` `−`     | Throttle (also `PageUp` / `PageDown`)                              |
| `Space`     | Afterburner on / off (latching) — also drives the throttle to full |
| `Shift`     | **Direct law**, while held — unlock the flight envelope            |
| `L`         | Cycle control law: Assisted → Realistic → Direct                   |
| `C`         | Change camera (chase, cinematic, cockpit, orbit)                   |
| `G`         | Landing gear                                                       |
| `B`         | Airbrake / wheel brakes                                            |
| `R`         | Restart the flight somewhere new                                   |
| `P` / `Esc` | Pause                                                              |
| `F3`        | Framerate                                                          |

Gamepads and touch controls are supported.

Each hand has its own job: the left flies the engine and the rudder (`W`/`S`,
`A`/`D`), the right flies the stick (arrow keys). No key drives two axes.

`W`/`S` is the throttle in every flight regime, and pitch is always the arrow
keys. The two never trade places — in particular nothing changes under your
fingers at the moment of liftoff, so holding `W` for thrust through the
takeoff roll cannot turn into a pitch command as the wheels leave the ground.

Reheat latches: press `Space` once for afterburner, again for military power.
Military power alone supercruises past Mach 1.4 at altitude but cannot break
Mach 1 down low — the burner is what takes the aircraft to its Mach 2.2 ceiling.

Drag with a mouse button held to look around; the view orbits the full sphere
and never moves the aeroplane. Scrolling only changes camera distance.

### Flying a Cobra

Get fast and level, cut the throttle, then **hold `Shift` and pull all the way back on `↑`**. The wing
stalls, the nose swings up past vertical, and the aircraft keeps sliding forward on momentum before
the nose drops back down. Release and fly away level to score it.

Other maneuvers the game recognises: inside and outside loops, aileron rolls, Immelmann turns,
Split-S, knife-edge flight and sustained inverted cruise.

## How it works

### Atmosphere (`src/game/Atmosphere.ts`)

One system owns the sky, the sun and moon, fog, stars and the renderer's exposure, all driven from a
single `timeOfDay` value. It is deliberately the _only_ thing allowed to touch `scene.background`,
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

The fly-by-wire control law commands _rates_, not surface deflections. With the stick centred it
holds 1 G (a C\* law) rather than holding an attitude — without that the nose stays put, alpha decays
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
