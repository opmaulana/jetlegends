import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import type { WeatherSample } from "../world/weather/WeatherTypes";
import { CelestialSphere } from "./CelestialSphere";
import { customFogState } from "./CustomFog";
import { SpaceEnvironment } from "./SpaceEnvironment";
import { evaluateSkyModel, type SkyModelState } from "./SkyModel";

/** Seconds of real time for one full in-game day. */
export const DAY_LENGTH_SECONDS = 480;

/** Compass direction the sun arcs along, in radians. */
const SUN_AZIMUTH = 2.1;

/** Half-width of the sun's shadow box, in metres. */
const SHADOW_EXTENT = 1400;
/** Tight aircraft-only box used when the Cesium globe owns the ground. */
const AIRCRAFT_SHADOW_EXTENT = 55;
/** How far up the sun axis the shadow camera sits above its focus point. */
const SHADOW_DISTANCE = 3000;

/** Fixed axes for building the shadow's light-space snapping basis. */
const UNIT_Y = new THREE.Vector3(0, 1, 0);
const UNIT_Z = new THREE.Vector3(0, 0, 1);

/**
 * Colour of direct sunlight at the horizon vs. overhead. The horizon tint is
 * deliberately deep — combined with ACES tone mapping it gives the golden-hour
 * look without needing a colour-grading LUT.
 */
const SUN_HORIZON = new THREE.Color(0xff7433);
const SUN_HIGH = new THREE.Color(0xfff4e2);
const MOON_COLOR = new THREE.Color(0x9ab6ff);

/** Horizon haze colour at various sun elevations, used for fog + hemisphere. */
const HORIZON_NIGHT = new THREE.Color(0x0a1020);
const HORIZON_DAWN = new THREE.Color(0xff9d5c);
const HORIZON_DAY = new THREE.Color(0xbcd9f0);
const GROUND_BOUNCE = new THREE.Color(0x2c3a2a);
/** Fog is pulled toward this deeper blue so distance doesn't wash out white. */
const FOG_DEEP = new THREE.Color(0x5b7d96);
/**
 * Tone-mapping exposure used while Cesium is drawing the world behind this
 * layer, chosen to sit alongside Cesium's own HDR output rather than under it.
 */
const COMPOSITED_EXPOSURE = 0.95;

/**
 * Owns everything that makes the sky look like a sky: the procedural `Sky`
 * shader, the sun/moon lights, image-based lighting, fog, stars and the
 * renderer's exposure.
 *
 * Crucially this is the *only* system allowed to touch `scene.background`,
 * `scene.fog` and the light colours. The previous split between `Environment`
 * and `DayNightSystem` had them fighting each other — DayNightSystem stamped a
 * flat HSL colour over `scene.background` every frame, which hid the procedural
 * sky entirely and left the world looking like flat grey card.
 */
export class Atmosphere {
  readonly sky: Sky;
  readonly sun: THREE.DirectionalLight;
  readonly moon: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;

  /** 0..1 through the day. 0.25 = sunrise, 0.5 = noon, 0.75 = sunset. */
  timeOfDay = 0.32;
  /** Set false to hold a fixed time of day. */
  cycleEnabled = true;

  /** 0 = night, 1 = full day. Read by other systems for tinting. */
  dayFactor = 1;
  /** Peaks at sunrise/sunset. Read by post-processing for warm grading. */
  goldenFactor = 0;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly skyScene: THREE.Scene;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  private readonly celestial = new CelestialSphere();
  /** True while Cesium draws the sky, stars and atmosphere on its own canvas. */
  private externalSky = false;
  private readonly spaceEnv = new SpaceEnvironment();
  private readonly sunDirection = new THREE.Vector3(0, 1, 0);
  private readonly fogColor = new THREE.Color();
  private readonly horizonColor = new THREE.Color();
  private skyModel: SkyModelState = {
    turbidity: 10,
    rayleigh: 3,
    mieCoefficient: 0.005,
    mieDirectionalG: 0.7,
    cloudCoverage: 0.4,
    cloudDensity: 0.4,
    cloudElevation: 0.5,
    showSunDisc: true
  };

  /** Point the shadow frustum is centred on — normally the player. */
  private readonly shadowFocus = new THREE.Vector3();
  /** World units per shadow-map texel this frame, for texel-snapping. */
  private shadowExtent = SHADOW_EXTENT;
  private shadowMapSize = 2048;
  /** Scratch for the light-space basis used to snap the shadow focus. */
  private readonly snapRight = new THREE.Vector3();
  private readonly snapUp = new THREE.Vector3();
  private readonly snapFocus = new THREE.Vector3();
  /** Camera altitude, used to thin the haze with height. */
  private viewAltitude = 0;
  /** Terrain under the aircraft, used as the custom fog band's datum. */
  private terrainElevation = 0;
  private fogElapsed = 0;
  private fogDensity = 0;
  private fogBandTopMSL = 0;
  private fogLatitude = 0;
  private fogLongitude = 0;

  /** Guards the (expensive) PMREM re-bake so it only runs on real change. */
  private lastBakeKey = Number.NaN;
  /** Extra brightness added by a lightning flash this frame. */
  private flash = 0;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
    this.renderer = renderer;
    this.scene = scene;

    this.sky = new Sky();
    // The flight camera's far plane is 30 km. A 45 km dome sits outside that
    // clip volume, so the renderer showed its pale clear colour instead of the
    // atmospheric shader across most of the sky. Keep the dome safely inside
    // the far plane; it does not write depth, so distant terrain still renders
    // over it correctly.
    this.sky.scale.setScalar(26000);
    // The Sky mesh IS the background. `scene.background` stays null so nothing
    // can paint over it.
    scene.background = null;
    scene.add(this.sky);

    this.sun = new THREE.DirectionalLight(0xffffff, 3);
    this.sun.castShadow = true;
    // 2048 is the sweet spot: 4096 quadruples the shadow-pass cost for detail
    // that a fast-moving aircraft never resolves.
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 10;
    this.sun.shadow.camera.far = SHADOW_DISTANCE * 3;
    this.sun.shadow.camera.left = -SHADOW_EXTENT;
    this.sun.shadow.camera.right = SHADOW_EXTENT;
    this.sun.shadow.camera.top = SHADOW_EXTENT;
    this.sun.shadow.camera.bottom = -SHADOW_EXTENT;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.9;
    scene.add(this.sun);
    scene.add(this.sun.target);

    this.moon = new THREE.DirectionalLight(MOON_COLOR, 0);
    scene.add(this.moon);

    this.hemi = new THREE.HemisphereLight(0xbfd9ff, 0x2c3a2a, 0.6);
    scene.add(this.hemi);

    scene.fog = new THREE.FogExp2(0x9fc4de, 0.00012);

    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileEquirectangularShader();
    // PMREM needs the sky in isolation (no fog, no terrain). Sharing the
    // material means sun-position updates apply to both copies for free.
    this.skyScene = new THREE.Scene();
    const proxy = new Sky();
    proxy.scale.setScalar(45000);
    proxy.material = this.sky.material;
    this.skyScene.add(proxy);

    scene.add(this.celestial.group);
    scene.add(this.spaceEnv.group);
  }

  /** Advance the clock and push every derived value into the scene. */
  update(dt: number, weather: WeatherSample): void {
    if (this.cycleEnabled) {
      this.timeOfDay = (this.timeOfDay + dt / DAY_LENGTH_SECONDS) % 1;
    }
    this.flash = Math.max(0, this.flash - dt * 3.2);
    this.fogElapsed += dt;
    this.applyWeather(weather);
  }

  /**
   * Centre the shadow frustum here, typically slightly ahead of the aircraft so
   * the shadowed region covers what the player is flying toward.
   */
  setShadowFocus(position: THREE.Vector3): void {
    this.shadowFocus.copy(position);
  }

  /** Tell the atmosphere how high the viewpoint is, for height-based haze. */
  setViewAltitude(altitude: number): void {
    this.viewAltitude = altitude;
  }

  /** Anchor the animated height-fog band to real terrain and geography. */
  setFogLocation(terrainElevation: number, latitude: number, longitude: number): void {
    this.terrainElevation = terrainElevation;
    this.fogLatitude = latitude;
    this.fogLongitude = longitude;
  }

  /** Density shared with Cesium so both canvases keep one coherent haze. */
  getFogDensity(): number {
    return this.fogDensity;
  }

  /** Physical top retained for the visible fog sheet after climb-out. */
  getFogBandTopMSL(): number {
    return this.fogBandTopMSL;
  }

  /** Three.js WebGPU-Sky-compatible parameters for the external globe sky. */
  getSkyModel(): Readonly<SkyModelState> {
    return this.skyModel;
  }

  /**
   * Hand the sky over to an external renderer, or take it back.
   *
   * Cesium draws its own star box and atmosphere on the canvas *behind* this
   * one, which makes every Three sky object both redundant and wrong. The
   * starfield relies on depth testing to stay above the horizon — the comment
   * in `CelestialSphere.buildStars` says as much — but Cesium's terrain never
   * writes to this canvas's depth buffer, so there was nothing to test against
   * and stars painted straight over the ocean in broad daylight.
   *
   * Hiding them is the fix rather than reinstating a depth clip, because the
   * sky underneath is already a better one: Cesium's is lit by the same sun
   * that lights its globe.
   */
  setExternalSky(external: boolean): void {
    const changed = this.externalSky !== external;
    this.externalSky = external;
    this.sky.visible = !external;
    this.celestial.group.visible = !external;
    this.spaceEnv.group.visible = !external;
    if (changed) this.configureShadowMap(external);
  }

  /**
   * Spend the shadow budget on the aircraft instead of kilometres of invisible
   * Three terrain while Cesium is active. A 1024² map over 110 m resolves gear,
   * fins and wing edges at roughly 11 cm/texel and costs one quarter of the old
   * 2048² pass.
   */
  private configureShadowMap(aircraftOnly: boolean): void {
    const extent = aircraftOnly ? AIRCRAFT_SHADOW_EXTENT : SHADOW_EXTENT;
    const mapSize = aircraftOnly ? 1024 : 2048;
    this.shadowExtent = extent;
    this.shadowMapSize = mapSize;
    const camera = this.sun.shadow.camera;
    camera.left = -extent;
    camera.right = extent;
    camera.top = extent;
    camera.bottom = -extent;
    camera.updateProjectionMatrix();
    this.sun.shadow.bias = aircraftOnly ? -0.00008 : -0.0004;
    this.sun.shadow.normalBias = aircraftOnly ? 0.035 : 0.9;

    if (this.sun.shadow.mapSize.x !== mapSize) {
      this.sun.shadow.mapSize.set(mapSize, mapSize);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
    this.renderer.shadowMap.needsUpdate = true;
  }

  /**
   * Snap a shadow-frustum focus point to whole shadow-map texels, in place.
   *
   * The map covers `2·extent` metres across `mapSize` texels, so one texel is
   * `2·extent / mapSize` metres. Rounding the focus to that grid, measured in
   * the plane perpendicular to the sun, is what stops the projected shadow from
   * swimming as the aircraft moves — the single most visible shadow artefact at
   * the tight aircraft-only frustum.
   */
  private snapShadowFocus(focus: THREE.Vector3): void {
    const texel = (2 * this.shadowExtent) / this.shadowMapSize;
    if (!(texel > 0)) return;
    // Light-space basis: two axes perpendicular to the sun direction. Pick a
    // reference up that is never parallel to the sun so the cross product is
    // well defined even with the sun near the zenith.
    const reference = Math.abs(this.sunDirection.y) > 0.99 ? UNIT_Z : UNIT_Y;
    this.snapRight.crossVectors(reference, this.sunDirection).normalize();
    this.snapUp.crossVectors(this.sunDirection, this.snapRight).normalize();
    // Project onto the basis, round to the texel grid, and reconstruct.
    const along = focus.dot(this.snapRight);
    const up = focus.dot(this.snapUp);
    const snappedAlong = Math.round(along / texel) * texel;
    const snappedUp = Math.round(up / texel) * texel;
    focus
      .addScaledVector(this.snapRight, snappedAlong - along)
      .addScaledVector(this.snapUp, snappedUp - up);
  }

  /**
   * Position the stars, Milky Way, moon and sun for this frame. Called with the
   * camera position so the celestial sphere rides along with the viewer.
   */
  updateSky(cameraPosition: THREE.Vector3, cloudiness: number, elapsed: number): void {
    // Nothing below is visible when Cesium owns the sky, and all of it costs
    // per-frame shader uniform churn and a starfield rotation.
    if (this.externalSky) return;
    this.celestial.update(
      cameraPosition,
      this.sunDirection,
      this.sun.color,
      1 - this.dayFactor,
      cloudiness,
      elapsed
    );
    this.spaceEnv.update(cameraPosition, this.sunDirection, this.dayFactor, this.viewAltitude);
  }

  /** Punch the sky brightness for a lightning strike. `power` is 0..1. */
  strikeLightning(power: number): void {
    this.flash = Math.max(this.flash, power);
  }

  /** Current sun direction (unit vector), for water/shader systems. */
  getSunDirection(target: THREE.Vector3): THREE.Vector3 {
    return target.copy(this.sunDirection);
  }

  /** Current horizon colour, for UI theming and cloud tinting. */
  getHorizonColor(target: THREE.Color): THREE.Color {
    return target.copy(this.horizonColor);
  }

  /** Human-readable clock, e.g. "06:45". */
  getClockLabel(): string {
    const totalMinutes = Math.floor(this.timeOfDay * 24 * 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  }

  private applyWeather(weather: WeatherSample): void {
    // ── Sun position ────────────────────────────────────────────────────────
    const angle = (this.timeOfDay - 0.25) * Math.PI * 2;
    const elevation = Math.sin(angle);
    const horizontal = Math.cos(angle);
    this.sunDirection
      .set(horizontal * Math.cos(SUN_AZIMUTH), elevation, horizontal * Math.sin(SUN_AZIMUTH))
      .normalize();

    // Day/twilight weighting. `dayFactor` fades light out below the horizon;
    // `goldenFactor` peaks while the sun sits just above it.
    this.dayFactor = THREE.MathUtils.smoothstep(elevation, -0.18, 0.22);
    this.goldenFactor = Math.max(0, 1 - Math.abs(elevation - 0.04) / 0.3) * this.dayFactor;

    const overcast = weather.cloudiness;

    // ── Sky shader ──────────────────────────────────────────────────────────
    const uniforms = this.sky.material.uniforms;
    // The lower atmosphere carries the pale aerosol halo. Keeping the same
    // Mie scattering at airliner/stratospheric height turned every view toward
    // the sun into a white wall and erased the satellite colour underneath.
    // Thin that component with absolute MSL altitude so the sky graduates to a
    // deeper blue as the aircraft climbs, including across origin rebases.
    this.skyModel = evaluateSkyModel(weather, this.viewAltitude, elevation);
    (uniforms.sunPosition.value as THREE.Vector3).copy(this.sunDirection);
    uniforms.turbidity.value = this.skyModel.turbidity;
    uniforms.rayleigh.value = this.skyModel.rayleigh;
    uniforms.mieCoefficient.value = this.skyModel.mieCoefficient;
    uniforms.mieDirectionalG.value = this.skyModel.mieDirectionalG;

    // ── Horizon / fog colour ────────────────────────────────────────────────
    // Night → dawn → day, then desaturated toward slate as cloud builds.
    this.horizonColor.copy(HORIZON_NIGHT).lerp(HORIZON_DAWN, THREE.MathUtils.smoothstep(elevation, -0.25, 0.06));
    this.horizonColor.lerp(HORIZON_DAY, THREE.MathUtils.smoothstep(elevation, 0.02, 0.35));
    this.horizonColor.lerp(new THREE.Color(0x6b7480), overcast * 0.75);

    // Fog is deliberately *deeper* than the raw horizon colour. Tinting it with
    // the pale sky directly turned every distant view into a white wall, which
    // is most of what read as "glowy".
    this.fogColor.copy(this.horizonColor).lerp(FOG_DEEP, 0.42);
    if (this.flash > 0) {
      this.fogColor.lerp(new THREE.Color(0xdfe8ff), this.flash * 0.8);
    }
    const fog = this.scene.fog as THREE.FogExp2;
    fog.color.copy(this.fogColor);

    // The linked Three.js example combines a fixed-height band, animated
    // two-octave tri-noise and distance haze. Evaluate that band at the flight
    // camera so it can be shared by this WebGL canvas and Cesium's separate
    // world canvas: valleys hold moving wisps while climbs break cleanly above
    // the layer instead of carrying uniform FogExp2 murk into the stratosphere.
    const customFog = customFogState({
      cameraAltitudeMSL: this.viewAltitude,
      terrainElevationMSL: this.terrainElevation,
      latitude: this.fogLatitude,
      longitude: this.fogLongitude,
      elapsed: this.fogElapsed,
      cloudiness: weather.cloudiness,
      rainIntensity: weather.rainIntensity,
      weatherFogDensity: weather.fogDensity
    });
    this.fogDensity = customFog.density;
    this.fogBandTopMSL = customFog.bandTopMSL;
    fog.density = this.fogDensity;

    // ── Lights ──────────────────────────────────────────────────────────────
    const cloudLoss = 1 - overcast * 0.78;
    this.sun.color.copy(SUN_HORIZON).lerp(SUN_HIGH, THREE.MathUtils.smoothstep(elevation, 0.0, 0.4));
    this.sun.intensity = (0.12 + 2.6 * this.dayFactor) * cloudLoss + this.flash * 2.2;
    this.sun.visible = this.sun.intensity > 0.02;
    // The shadow frustum follows the player. A directional light's shadow camera
    // is a fixed-size box, so anchoring it to the world origin meant shadows
    // simply stopped existing once you flew a couple of kilometres away — which,
    // in an endless world, is almost immediately.
    // ── Texel snapping ────────────────────────────────────────────────────────
    // A directional light's shadow map is a fixed grid in light space. If the
    // frustum centre follows the aircraft continuously, that grid slides by a
    // fraction of a texel every frame and the cast shadow crawls and shimmers —
    // the "racing/shaking" shadow. Snapping the focus to whole-texel increments
    // in the light's own view plane pins the grid to the world, so a shadow that
    // is stationary relative to the aircraft renders rock-steady.
    this.snapShadowFocus(this.snapFocus.copy(this.shadowFocus));
    this.sun.target.position.copy(this.snapFocus);
    this.sun.target.updateMatrixWorld();
    this.sun.position.copy(this.snapFocus).addScaledVector(this.sunDirection, SHADOW_DISTANCE);

    const nightFactor = 1 - this.dayFactor;
    this.moon.intensity = 0.35 * nightFactor * cloudLoss;
    this.moon.visible = this.moon.intensity > 0.01;
    this.moon.position.copy(this.sunDirection).multiplyScalar(-3000);

    this.hemi.color.copy(this.horizonColor);
    this.hemi.groundColor.copy(GROUND_BOUNCE);
    // Kept deliberately low: the PMREM sky already provides full image-based
    // ambient. Stacking a bright hemisphere light on top of it was washing all
    // the shading out of the terrain and leaving the world looking like paper.
    this.hemi.intensity = 0.07 + 0.16 * this.dayFactor + overcast * 0.16 + this.flash * 0.5;

    // ── Exposure ────────────────────────────────────────────────────────────
    // Slightly under 1 keeps ACES from blowing the sky out to white, which was
    // the main reason the old build looked bleached.
    //
    // That value is chosen to suit *this* renderer's own sky. When Cesium owns
    // the sky, the globe behind is tone-mapped by Cesium's separate HDR pass at
    // its own exposure, and the two layers share no depth or colour pipeline —
    // so driving this layer down to a third of a stop left the aircraft and the
    // contrails sitting in visibly different light from the terrain under them,
    // right down to the aeroplane reading as a black silhouette against a still
    // sunlit world. Compositing therefore holds a fixed, near-neutral exposure
    // and lets the sun colour alone carry the time of day.
    this.renderer.toneMappingExposure = this.externalSky
      ? COMPOSITED_EXPOSURE * THREE.MathUtils.lerp(1, 0.92, overcast)
      : THREE.MathUtils.lerp(0.26, 0.46, this.dayFactor) * THREE.MathUtils.lerp(1, 0.88, overcast);

    this.bakeEnvironmentIfNeeded(elevation, overcast);
  }

  /**
   * Re-bake image-based lighting only when the sky has visibly changed. PMREM
   * costs several milliseconds, so quantising sun elevation + cloudiness into a
   * coarse key keeps it to a handful of bakes per in-game day instead of 60/s.
   */
  private bakeEnvironmentIfNeeded(elevation: number, overcast: number): void {
    // Cesium supplies the visible sky, while the PMREM is only a soft aircraft
    // reflection. Coarser quantisation there avoids a multi-millisecond cube-map
    // bake every few seconds without a perceptible lighting step.
    const elevationSteps = this.externalSky ? 8 : 40;
    const cloudSteps = this.externalSky ? 4 : 10;
    const key = Math.round(elevation * elevationSteps) * 100 + Math.round(overcast * cloudSteps);
    if (key === this.lastBakeKey) return;
    this.lastBakeKey = key;

    const target = this.pmrem.fromScene(this.skyScene);
    this.envTarget?.dispose();
    this.envTarget = target;
    this.scene.environment = target.texture;
  }

  dispose(): void {
    this.envTarget?.dispose();
    this.pmrem.dispose();
    this.sky.geometry.dispose();
    (this.sky.material as THREE.Material).dispose();
    this.celestial.dispose();
    this.spaceEnv.dispose();
  }
}
