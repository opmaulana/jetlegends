import {
  Cartesian3,
  Cartesian4,
  Material,
  Matrix3,
  Matrix4,
  Simon1994PlanetaryPositions,
  Transforms,
  type Viewer
} from "cesium";
import { CLOUD_SHADOW_SLOTS, GROUND_SHADING_GLSL } from "./GroundShadingShaders";
import {
  FOAM_WAVELENGTH_METERS,
  WAVE_OCTAVES,
  octaveBase,
  phaseSpeed,
  seaState
} from "./WaterModel";

type Vector3Like = { x: number; y: number; z: number };

/** A cumulus volume that shades the ground, in Earth-fixed metres. */
export interface CloudShadowCaster {
  centerECEF: Vector3Like;
  /** The cloud's horizontal axes, unit Earth-fixed vectors. */
  axisX: Vector3Like;
  axisZ: Vector3Like;
  /** Half extents along those axes, metres. */
  halfX: number;
  halfZ: number;
  /** 0..1 share of direct sun it blocks at its centre. */
  opacity: number;
}

export interface GroundShadingFrame {
  /** Seconds since the session started; waves travel with it. */
  timeSeconds: number;
  /** Surface wind speed, m/s. */
  windSpeed: number;
  /** Meteorological wind direction: where the wind blows from, radians clockwise from north. */
  windFromRadians: number;
  /** 0..1 how wet the ground is. */
  wetness?: number;
  /** Nearest cumulus volumes first; beyond the slot count they are ignored. */
  cloudShadows?: readonly CloudShadowCaster[];
}

export interface GroundShadingTelemetry {
  water: boolean;
  windSpeed: number;
  whitecapCoverage: number;
  /** Microfacet roughness left after the resolved octaves. */
  residualRoughness: number;
  moonGlitter: number;
  wetness: number;
  shadowCasters: number;
}

/** Artistic radiance of the analytic sky; calibrated against Cesium's sky near the horizon. */
const SKY_RADIANCE = 16;
const NIGHT_SKY_RADIANCE = 0.0015;
/** Peak radiance of the moon's glitter path at full moon. */
const MOON_GLITTER = 0.45;
/** Scale of the raggedness at a cloud shadow's edge, metres. */
const SHADOW_EDGE_WAVELENGTH = 340;
/** Near-ground detail: field-scale relief and surface grain, metres (not multiples, so they never align). */
const DETAIL_WAVELENGTHS = [23, 5.5] as const;
const STILL = { x: 0, y: 0, z: 0 };
/** How far the wave field evolves vertically, relative to its phase speed. */
const WAVE_EVOLUTION = 0.3;

const scratchInertial = new Cartesian3();
const scratchFixed = new Cartesian3();
const scratchSun = new Cartesian3();
const scratchMoon = new Cartesian3();
const scratchMatrix = new Matrix3();
const scratchEnu = new Matrix4();
const scratchEast = new Cartesian3();
const scratchNorth = new Cartesian3();
const scratchUp = new Cartesian3();
const scratchDrift = new Cartesian3();
const scratchBase = { x: 0, y: 0, z: 0 };

/**
 * The globe material: water shaded from the wind, the sky and the sun on the
 * terrain's water mask, and the slope/altitude land tint. Replaces Cesium's
 * own ocean effect while water shading is on.
 */
export class CesiumGroundShading {
  readonly telemetry: GroundShadingTelemetry = {
    water: false,
    windSpeed: 0,
    whitecapCoverage: 0,
    residualRoughness: 0,
    moonGlitter: 0,
    wetness: 0,
    shadowCasters: 0
  };
  private readonly material: Material;
  private readonly octaves = WAVE_OCTAVES.map(() => new Cartesian4());
  private readonly foamOctave = new Cartesian4();
  /** Noise lattice that roughens cloud shadow edges; still air, no stretch. */
  private readonly shadowOctave = new Cartesian4();
  /** Lattices of the near-ground detail: coarse and fine. */
  private readonly detailOctaves = [new Cartesian4(), new Cartesian4()];
  private readonly wind = new Cartesian4(1, 0, 0, 0);
  private readonly slopes = new Cartesian4(0, 0, 0, 0.01);
  private readonly foam = new Cartesian4(1, 0, 0.75, 0);
  private readonly lighting = new Cartesian4(0.9, 0.3, 0, 0);
  private readonly sky = new Cartesian4(5.5e-6, 13e-6, 28.4e-6, 21e-6);
  private readonly skyParams = new Cartesian4(0.9, SKY_RADIANCE, NIGHT_SKY_RADIANCE, 1);
  private readonly moon = new Cartesian4(0, 0, 1, 0);
  /** x wetness, y 1 while any cloud casts a shadow, z near-ground detail influence. */
  private readonly weather = new Cartesian4(0, 0, 0, 0);
  /** Per shadow slot: (centre from camera, opacity), axis X / half, axis Z / half. */
  private readonly cloudSlots = Array.from({ length: CLOUD_SHADOW_SLOTS }, () => ({
    a: new Cartesian4(),
    b: new Cartesian4(),
    c: new Cartesian4()
  }));
  private readonly waterEffectBefore: boolean;
  private waterEnabled = true;

  constructor(private readonly viewer: Viewer) {
    const live: Record<string, Cartesian4> = {
      jlOctave0: this.octaves[0],
      jlOctave1: this.octaves[1],
      jlOctave2: this.octaves[2],
      jlFoamOctave: this.foamOctave,
      jlShadowOctave: this.shadowOctave,
      jlDetail0: this.detailOctaves[0],
      jlDetail1: this.detailOctaves[1],
      jlWind: this.wind,
      jlSlopes: this.slopes,
      jlFoam: this.foam,
      jlLighting: this.lighting,
      jlSky: this.sky,
      jlSkyParams: this.skyParams,
      jlMoon: this.moon,
      jlWeather: this.weather
    };
    this.cloudSlots.forEach((slot, index) => {
      live[`jlCloud${index}a`] = slot.a;
      live[`jlCloud${index}b`] = slot.b;
      live[`jlCloud${index}c`] = slot.c;
    });
    this.material = new Material({
      translucent: true,
      fabric: {
        type: "JetLegendsGroundShading",
        uniforms: { detailStrength: 0.34, ...live },
        source: GROUND_SHADING_GLSL
      }
    });
    // Cesium deep-copies the fabric; hand it the live objects this class updates.
    Object.assign(this.material.uniforms, live);
    const globe = viewer.scene.globe;
    this.waterEffectBefore = globe.showWaterEffect;
    globe.material = this.material;
    this.setWater(true);
  }

  /** Land tint strength from the near-field blend (0 far away, 1 near the ground). */
  setInfluence(nearFieldInfluence: number): void {
    const influence = Math.max(0, Math.min(1, nearFieldInfluence));
    this.material.uniforms.detailStrength = influence * 0.34;
    this.weather.z = influence;
  }

  /** Water shading costs a few hundred ALU per water pixel; low quality keeps Cesium's ocean. */
  setWater(enabled: boolean): void {
    this.waterEnabled = enabled;
    // Cesium's own reflective ocean would add its highlights under ours.
    this.viewer.scene.globe.showWaterEffect = enabled ? false : this.waterEffectBefore;
    this.foam.w = enabled ? 1 : 0;
  }

  update(frame: GroundShadingFrame): void {
    const { scene, camera } = this.viewer;
    const globe = scene.globe;
    const cameraWC = camera.positionWC;
    // Column-major: east, north and up are the first three columns.
    const enu = Transforms.eastNorthUpToFixedFrame(cameraWC, undefined, scratchEnu);
    const east = Cartesian3.fromElements(enu[0], enu[1], enu[2], scratchEast);
    const north = Cartesian3.fromElements(enu[4], enu[5], enu[6], scratchNorth);
    const up = Cartesian3.fromElements(enu[8], enu[9], enu[10], scratchUp);

    // Waves travel downwind: toward the meteorological heading plus half a turn.
    const towardEast = -Math.sin(frame.windFromRadians);
    const towardNorth = -Math.cos(frame.windFromRadians);
    const windSpeed = Math.max(0, frame.windSpeed);
    const state = seaState(windSpeed);
    this.wind.x = east.x * towardEast + north.x * towardNorth;
    this.wind.y = east.y * towardEast + north.y * towardNorth;
    this.wind.z = east.z * towardEast + north.z * towardNorth;
    this.wind.w = state.windStretch;

    WAVE_OCTAVES.forEach((octave, index) => {
      this.setOctave(this.octaves[index], octave.wavelengthMeters, frame.timeSeconds, up, cameraWC);
    });
    this.setOctave(this.foamOctave, FOAM_WAVELENGTH_METERS, frame.timeSeconds, up, cameraWC);
    this.setStillOctave(this.shadowOctave, SHADOW_EDGE_WAVELENGTH, cameraWC);
    this.setStillOctave(this.detailOctaves[0], DETAIL_WAVELENGTHS[0], cameraWC);
    this.setStillOctave(this.detailOctaves[1], DETAIL_WAVELENGTHS[1], cameraWC);
    this.slopes.x = state.octaveSlopeScales[0];
    this.slopes.y = state.octaveSlopeScales[1];
    this.slopes.z = state.octaveSlopeScales[2];
    this.slopes.w = state.residualMeanSquareSlope;
    this.foam.x = state.foamThreshold;
    this.foam.y = state.whitecapCoverage;

    // Mirror Cesium's globe lighting so the material can divide it back out.
    this.lighting.x = globe.lambertDiffuseMultiplier;
    this.lighting.y = globe.vertexShadowDarkness;
    const cameraDistance = Cartesian3.magnitude(cameraWC);
    this.lighting.w = Math.min(
      1,
      Math.max(
        0,
        (cameraDistance - globe.lightingFadeOutDistance) /
          (globe.lightingFadeInDistance - globe.lightingFadeOutDistance)
      )
    );

    // Reflect the sky Cesium draws: its own scattering coefficients.
    const atmosphere = scene.atmosphere;
    this.sky.x = atmosphere.rayleighCoefficient.x;
    this.sky.y = atmosphere.rayleighCoefficient.y;
    this.sky.z = atmosphere.rayleighCoefficient.z;
    this.sky.w = atmosphere.mieCoefficient.x;
    this.skyParams.x = atmosphere.mieAnisotropy;

    this.updateMoon(up);
    this.updateClouds(cameraWC, frame.cloudShadows ?? []);
    const wetness = Math.min(1, Math.max(0, frame.wetness ?? 0));
    this.weather.x = wetness;
    this.telemetry.wetness = wetness;

    this.telemetry.water = this.waterEnabled;
    this.telemetry.windSpeed = windSpeed;
    this.telemetry.whitecapCoverage = state.whitecapCoverage;
    this.telemetry.residualRoughness = Math.sqrt(state.residualMeanSquareSlope);
  }

  destroy(): void {
    const globe = this.viewer.isDestroyed() ? undefined : this.viewer.scene.globe;
    if (globe && globe.material === this.material) {
      globe.material = undefined;
      globe.showWaterEffect = this.waterEffectBefore;
    }
    if (!this.material.isDestroyed()) this.material.destroy();
  }

  /** A lattice fixed to the ground: no drift, no stretch. */
  private setStillOctave(target: Cartesian4, wavelength: number, cameraWC: Cartesian3): void {
    octaveBase(cameraWC, STILL, 0, STILL, 0, wavelength, scratchBase);
    target.x = scratchBase.x;
    target.y = scratchBase.y;
    target.z = scratchBase.z;
    target.w = 1 / wavelength;
  }

  private setOctave(
    target: Cartesian4,
    wavelength: number,
    seconds: number,
    up: Cartesian3,
    cameraWC: Cartesian3
  ): void {
    const speed = phaseSpeed(wavelength);
    // Translate downwind at the phase speed and through the third noise axis,
    // so the sea evolves instead of sliding like a texture.
    scratchDrift.x = this.wind.x * speed + up.x * speed * WAVE_EVOLUTION;
    scratchDrift.y = this.wind.y * speed + up.y * speed * WAVE_EVOLUTION;
    scratchDrift.z = this.wind.z * speed + up.z * speed * WAVE_EVOLUTION;
    octaveBase(cameraWC, scratchDrift, seconds, this.wind, this.wind.w, wavelength, scratchBase);
    target.x = scratchBase.x;
    target.y = scratchBase.y;
    target.z = scratchBase.z;
    target.w = 1 / wavelength;
  }

  /** Pack the nearest casters into the shader's slots, relative to the camera. */
  private updateClouds(cameraWC: Cartesian3, casters: readonly CloudShadowCaster[]): void {
    let used = 0;
    for (const slot of this.cloudSlots) {
      const caster = casters[used];
      if (!caster || caster.opacity <= 0 || caster.halfX <= 0 || caster.halfZ <= 0) {
        slot.a.w = 0;
        continue;
      }
      used += 1;
      slot.a.x = caster.centerECEF.x - cameraWC.x;
      slot.a.y = caster.centerECEF.y - cameraWC.y;
      slot.a.z = caster.centerECEF.z - cameraWC.z;
      slot.a.w = Math.min(1, caster.opacity);
      slot.b.x = caster.axisX.x / caster.halfX;
      slot.b.y = caster.axisX.y / caster.halfX;
      slot.b.z = caster.axisX.z / caster.halfX;
      slot.c.x = caster.axisZ.x / caster.halfZ;
      slot.c.y = caster.axisZ.y / caster.halfZ;
      slot.c.z = caster.axisZ.z / caster.halfZ;
    }
    this.weather.y = used > 0 ? 1 : 0;
    this.telemetry.shadowCasters = used;
  }

  /** The moon's direction in eye space and how bright its glitter path is (phase, altitude). */
  private updateMoon(up: Cartesian3): void {
    const time = this.viewer.clock.currentTime;
    // TEME is good to about 0.1 degree, plenty for a glitter path, and unlike
    // the ICRF transform needs no Earth-orientation data fetched first.
    const toFixed = Transforms.computeTemeToPseudoFixedMatrix(time, scratchMatrix);
    const moonInertial = Simon1994PlanetaryPositions.computeMoonPositionInEarthInertialFrame(
      time,
      scratchInertial
    );
    const moon = Cartesian3.normalize(
      Matrix3.multiplyByVector(toFixed, moonInertial, scratchFixed),
      scratchMoon
    );
    const sunInertial = Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(
      time,
      scratchInertial
    );
    const sun = Cartesian3.normalize(
      Matrix3.multiplyByVector(toFixed, sunInertial, scratchSun),
      scratchSun
    );
    // Illuminated fraction from the sun-Earth-moon angle.
    const phase = (1 - Cartesian3.dot(sun, moon)) / 2;
    const darkness = 1 - Math.min(1, Math.max(0, (Cartesian3.dot(sun, up) + 0.1) / 0.12));
    const glitter = MOON_GLITTER * phase * darkness;
    const view = this.viewer.camera.viewMatrix;
    const moonEC = Matrix4.multiplyByPointAsVector(view, moon, scratchFixed);
    Cartesian3.normalize(moonEC, moonEC);
    this.moon.x = moonEC.x;
    this.moon.y = moonEC.y;
    this.moon.z = moonEC.z;
    this.moon.w = glitter;
    this.telemetry.moonGlitter = glitter;
  }
}
