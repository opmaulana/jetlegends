# Visual systems: image, water, night, weather, ground

How the world is lit, graded and textured, what each part costs, what guards it, and where to tune
it. Everything here runs inside the 60–120 fps budget and is held there by the gates in
[`tools/perf-sim`](../tools/perf-sim/README.md).

## Image pipeline

`src/cesium/post/CesiumImagePipeline.ts`, `src/game/postfx/LookGrade.ts`

Cesium tone-maps before any added post stage, so nothing after it could tell a street lamp from white
paint. The pipeline bypasses Cesium's tone stage (one typed hook in `CesiumRendererInternals`) and
runs its own chain on scene radiance:

- **Bloom.** A half-float downsample/upsample chain (Jimenez, SIGGRAPH 2014): 13-tap downsample,
  Karis average on the first level against flicker, soft-knee threshold, tent upsample through five
  levels.
- **Finalize.** Exposure, Cesium's own PBR Neutral curve and gamma, then the grade. A neutral look
  renders bit-identical to Cesium's own stage.
- **Grade** (display space): saturation, an S-curve contrast that keeps black and white fixed, and
  the Purkinje shift. At night, dim tones move toward rod-vision blue-grey while lights keep their
  colour. `lookFor()` derives all of it from sun elevation, cloud cover and rain, smoothly. The cloud
  composite applies the same grade.

Cost: 105 M texel reads per 4K frame with bloom (gate 120 M); Cesium's own stage reads 8.3 M.

## Water

`src/cesium/ground/` (globe material), `WaterModel.ts`

Every water-mask pixel is shaded from the wind, the sky and the sun:

- **Waves:** three Earth-anchored octaves (52 m, 15 m, 4.4 m) of gradient noise with analytic
  derivatives. Crests run across the wind and travel downwind at deep-water phase speed. The camera
  is folded into each octave's lattice in double precision, so a 4 m wave is exact anywhere on Earth.
- **Glitter:** GGX sun highlight in HDR (it blooms), with Cox–Munk roughness from wind speed. Octaves
  too fine for a pixel fold into roughness instead of shimmering.
- **Reflection:** Fresnel-weighted single-scattering sky from Cesium's own Rayleigh/Mie coefficients.
  A full moon lays a glitter path at night.
- **Whitecaps:** Monahan coverage from wind speed, thresholded on swell crests.

The noise statistics that scale slopes and foam are measured from a CPU mirror of the shader noise
and tested against it.

## Night

`src/cesium/lights/` (`CityLightField`, `CityLightShaders`)

Street lamps light the ground under them. Each lamp draws an instanced quad lying in the ground plane,
and the fragment shader rebuilds the ground from Cesium's terrain depth. The pool is lit by a lamp
9 m up (h/d³ falloff, windowed at 26 m) on a typical street albedo, so the street grid glows. Pools
follow the lamps' night intensity, density and extinction, and are the first thing a saturated GPU
declines.

Cost: 0.27 fragments per screen pixel of city at Manhattan lamp density (gate 1).

## Weather

- **Cloud shadows.** The twelve nearest cumulus volumes shade the ground. Each ground pixel steps
  toward the sun to a cloud's mid-height plane and takes a soft footprint with ragged edges. Only
  direct sun is removed (skylight remains), and glitter vanishes under a cloud.
  (`CloudLayer.shadowCasters`, ground material.)
- **Wet ground.** In rain the land darkens and takes a Fresnel sky sheen at grazing angles. It wets
  within about a minute and dries over a quarter of an hour. (`Game.groundWetness`)
- **Terrain hides clouds.** `TerrainCloudOccluder` keeps a 60 km polar terrain proxy from the world's
  elevation grids on the cloud compositor's occluder layer, so clouds stop at mountains. Heights are
  read at each vertex's true geodetic position to second order: within 15 m of design 60 km out.
  Unknown terrain is sunk, so it never hides a cloud wrongly. Cost: 0.12 ms a frame (gate 0.3).

## Ground detail

The ground material adds world-anchored micro-relief, shaded by the real sun, and albedo grain where
satellite pixels are magnified: low over the ground, where each octave fits in a pixel. Cesium's
blend can only darken imagery, so this is a detail map in its darkening form (about 1–5% mean
darkening).

## The ground material

Every surface is described as `L r (w·imagery + c) + e + (1 − s) g`:

- **L:** Cesium's globe lighting, replicated and divided back out.
- **r:** that lighting with only its direct term shadowed.
- **w:** how much imagery is still seen.
- **c:** extra lit colour.
- **e:** sky reflections and moonlight.
- **g:** sun glitter.

Land, water, cloud shadow, rain and detail compose exactly through Cesium's blend.

## Tuning by eye

These values were tuned on synthetic scenes in headless Chromium. Check them against real imagery on
your machine:

| What                       | Where                     | Constant                                               |
| -------------------------- | ------------------------- | ------------------------------------------------------ |
| Grade strength             | `LookGrade.ts`            | `lookFor({ strength })`, saturation and contrast terms |
| Night blue shift           | `LookGrade.ts`            | `purkinje`, `JL_ROD_TINT`                              |
| Bloom amount and threshold | `LookGrade.ts`            | `bloomIntensity`, `threshold`                          |
| Sky brightness in water    | `CesiumGroundShading.ts`  | `SKY_RADIANCE`                                         |
| Moon glitter               | `CesiumGroundShading.ts`  | `MOON_GLITTER`                                         |
| Wave sizes, slope shares   | `WaterModel.ts`           | `WAVE_OCTAVES`                                         |
| Street-light pools         | `CityLightField.ts`       | `poolIntensity`, `poolRadius`, `lampHeight`            |
| Cloud shadow darkness      | `CloudLayer.ts`           | `SHADOW_DENSITY`, `SHADOW_FOOTPRINT`                   |
| Ground detail              | `GroundShadingShaders.ts` | `jl_groundDetail` weights                              |
