import * as THREE from "three";
import { DEFAULT_HUMIDITY, humidityAtAltitude, type WeatherSample } from "./WeatherTypes";
import type { AtmosphericFlowSample } from "./AtmosphericFlowField";
import type { CloudStateSample } from "./CloudStateField";

/**
 * One canonical description of the atmosphere the aircraft is currently in.
 *
 * ## Why this exists
 *
 * `WeatherSample` is an *observation*: cloudiness, rain, wind, surface
 * humidity. It is deliberately raw. But almost nothing renders from raw
 * weather — effects need derived quantities, and every consumer was deriving
 * its own. The moisture actually available to condense at the aircraft's
 * altitude was computed in `Game` for the transonic cone; cloud base was
 * recomputed inside `CloudLayer`; sun direction and day factor lived on
 * `Atmosphere` and were threaded through fourteen positional parameters to get
 * to the clouds.
 *
 * Each of those is individually reasonable and collectively a problem, because
 * the moment two systems derive "how humid is it here" slightly differently,
 * the vapour cone and the clouds it is supposed to be forming near stop
 * agreeing — and no amount of tuning either one fixes it, because they are
 * answering different questions.
 *
 * So: weather is data, atmosphere is one system. This struct is that system's
 * output, computed once per frame, and it is the only place these derivations
 * are allowed to live.
 *
 * ## What it deliberately is not
 *
 * It is not a renderer, it holds no GPU resources, and it is a pure function of
 * its inputs — so it can be tested without a canvas, and a given set of
 * conditions always produces the same atmosphere. It also does not *replace*
 * `WeatherSample`; the observation is still the observation, and it is carried
 * through so consumers that genuinely want the raw value can have it.
 */

/** Everything the derivation needs. All inputs, no hidden globals. */
export interface AtmosphericInputs {
  weather: WeatherSample;
  /** Unit vector toward the sun, world space. From `Atmosphere` — the only one. */
  sunDirection: THREE.Vector3;
  /** Sun disc colour, already reddened by extinction at low elevation. */
  sunColor: THREE.Color;
  /** 0 below the horizon, 1 in full day. `Atmosphere`'s twilight weighting. */
  dayFactor: number;
  /** Aircraft/camera height above local terrain, metres. */
  altitudeAGL: number;
  /** Aircraft/camera altitude above mean sea level, metres. */
  altitudeMSL: number;
  /** Local terrain elevation, metres MSL. */
  terrainElevationMSL: number;
  /** Optional assimilated 3D flow; standard weather remains the fallback. */
  flow?: AtmosphericFlowSample;
  /** Shared satellite/NWP cloud state; weather remains the fallback. */
  cloudState?: CloudStateSample;
}

export interface AtmosphericState {
  /** The observation this was derived from. Unmodified. */
  weather: WeatherSample;

  // ── Light ────────────────────────────────────────────────────────────────
  sunDirection: THREE.Vector3;
  sunColor: THREE.Color;
  /** 0 at night, 1 in full day. */
  dayFactor: number;
  /** 1 near sunrise/sunset, 0 at noon and at night. Drives warm scattering. */
  goldenHour: number;
  /**
   * How much direct sunlight survives the cloud deck, 0..1.
   *
   * The quantity god rays, cloud shadows and surface lighting all need, and the
   * one most likely to be invented three different ways if it is not here.
   */
  directSunlight: number;

  // ── Moisture ─────────────────────────────────────────────────────────────
  /** Surface relative humidity, 0..1. */
  surfaceHumidity: number;
  /** Relative humidity at the aircraft's altitude, 0..1. */
  humidity: number;
  /**
   * How readily the air here will produce *visible* condensation, 0..1.
   *
   * Not the same as humidity. Condensation needs moisture and a pressure or
   * temperature drop to act on it, and the air near the condensation level is
   * primed in a way that the same relative humidity in the deep dry
   * stratosphere is not. Wingtip vortices, leading-edge vapour, high-G blooms
   * and the transonic cone all key off this rather than off raw humidity.
   */
  moistureAvailableForCondensation: number;
  /**
   * 0..1 plausibility that exhaust here forms a persistent contrail.
   *
   * A thermodynamic proxy, not the Schmidt-Appleman criterion: contrails need
   * air that is both cold and moist enough, which in practice means high, and
   * this rises with altitude and falls again where there is no moisture left.
   */
  contrailProbability: number;

  // ── Cloud ────────────────────────────────────────────────────────────────
  cloudCoverage: number;
  /** Cloud base, metres MSL. */
  cloudBaseMSL: number;
  /** Cloud top, metres MSL. Thicker decks in stormier weather. */
  cloudTopMSL: number;
  /** True when the viewer is between cloud base and top. */
  insideCloud: boolean;
  /** True when the viewer is above the deck. */
  aboveCloudDeck: boolean;

  // ── Visibility ───────────────────────────────────────────────────────────
  /** FogExp2 density units, already including the altitude thinning. */
  fogDensity: number;
  /** Mie/haze thickness. Higher is milkier. */
  turbidity: number;
  /** Rough horizontal visibility, metres. */
  visibilityMeters: number;
  /**
   * 0..1 how much scattering medium the air holds here.
   *
   * God rays are light scattering through occluded atmosphere, so they need to
   * know how much atmosphere there is to scatter in. Near-zero in the thin dry
   * stratosphere, high in humid hazy air near the surface.
   */
  atmosphericDensity: number;

  // ── Motion ───────────────────────────────────────────────────────────────
  /** World-space wind, m/s. Effects advect their products with this. */
  wind: THREE.Vector3;
  turbulence: number;
  precipitation: number;
  temperatureKelvin: number;
  pressurePascals: number;
  densityKilogramsPerCubicMeter: number;
  dynamicViscosityPascalSeconds: number;
  speedOfSoundMetersPerSecond: number;
  verticalWindShearPerSecond: number;
  terrainVerticalCorrectionMetersPerSecond: number;
  convectiveVerticalCorrectionMetersPerSecond: number;
  icingRisk: number;
  flowSource: AtmosphericFlowSample["source"] | "weather-surface";
  flowValidAt?: string;
  flowModelRunAt?: string;
}

/** Height above the cloud base at which a deck is considered fully overcast. */
const DECK_THICKNESS_BASE = 900;
const DECK_THICKNESS_STORM = 4_500;
/** Scale height over which haze and scattering thin out with altitude, metres. */
const HAZE_SCALE_HEIGHT = 3_200;
/** Horizontal visibility in clean air, metres. */
const CLEAR_AIR_VISIBILITY = 120_000;
/** Visibility in the thickest conditions the model represents, metres. */
const MINIMUM_VISIBILITY = 60;

/**
 * Derive the current atmosphere. Pure: same inputs, same output, every time.
 */
export function deriveAtmosphericState(inputs: AtmosphericInputs): AtmosphericState {
  const { weather, altitudeAGL, altitudeMSL, terrainElevationMSL } = inputs;
  const clamp = THREE.MathUtils.clamp;
  const smoothstep = THREE.MathUtils.smoothstep;

  const surfaceHumidity = clamp(weather.humidity ?? DEFAULT_HUMIDITY, 0, 1);
  const cloudBaseAGL = inputs.cloudState?.cloudBaseAGL ?? weather.cloudBaseAGL ?? 1_500;

  // The single moisture derivation. Every consumer reads this rather than
  // calling `humidityAtAltitude` with its own idea of the arguments.
  const humidity = clamp(
    inputs.flow?.relativeHumidity ?? humidityAtAltitude(surfaceHumidity, altitudeAGL, cloudBaseAGL),
    0,
    1
  );

  const cloudBaseMSL = terrainElevationMSL + cloudBaseAGL;
  const storminess = clamp(weather.cloudiness * 0.6 + weather.rainIntensity * 0.4, 0, 1);
  const cloudTopMSL = inputs.cloudState
    ? terrainElevationMSL + inputs.cloudState.cloudTopAGL
    : cloudBaseMSL + THREE.MathUtils.lerp(DECK_THICKNESS_BASE, DECK_THICKNESS_STORM, storminess);
  const cloudCoverage = inputs.cloudState
    ? Math.max(
        inputs.cloudState.lowCoverage,
        inputs.cloudState.midCoverage,
        inputs.cloudState.highCoverage
      )
    : weather.cloudiness;

  const insideCloud = altitudeMSL >= cloudBaseMSL && altitudeMSL <= cloudTopMSL;
  const aboveCloudDeck = altitudeMSL > cloudTopMSL;

  // Sunlight reaching the viewer. Overcast blocks most of it; being *inside*
  // the deck blocks nearly all of it, which is what makes flying into cloud
  // read as flying into cloud rather than as a fog colour change.
  const deckLoss = smoothstep(cloudCoverage, 0.25, 0.95);
  const directSunlight = clamp(
    inputs.dayFactor * (1 - deckLoss * 0.85) * (insideCloud ? 0.12 : 1),
    0,
    1
  );

  // Warm low-angle light. Peaks as the sun crosses the horizon band and is zero
  // both at noon and at night — `dayFactor` alone cannot express that.
  const elevation = inputs.sunDirection.y;
  const goldenHour = clamp(
    (1 - smoothstep(Math.abs(elevation), 0.02, 0.35)) * smoothstep(elevation, -0.15, 0.05),
    0,
    1
  );

  // Condensation readiness. Moisture, weighted by how close the air is to its
  // condensation level — primed near the cloud base, useless in the dry upper
  // air even at the same relative humidity.
  const nearCondensationLevel =
    1 - smoothstep(Math.abs(altitudeAGL - cloudBaseAGL), 0, cloudBaseAGL * 2 + 1_200);
  const moistureAvailableForCondensation = clamp(
    humidity * (0.45 + 0.55 * nearCondensationLevel),
    0,
    1
  );

  // Cold *and* moist. Rises through the altitudes where jets actually leave
  // trails and falls away where the air has nothing left to freeze.
  const coldEnough = smoothstep(altitudeMSL, 7_000, 9_500);
  const contrailProbability = clamp(coldEnough * smoothstep(humidity, 0.12, 0.55), 0, 1);

  // Haze thins with height. This is why the horizon sharpens as you climb and
  // why high-altitude shafts are weak.
  const altitudeThinning = Math.exp(-Math.max(0, altitudeMSL) / HAZE_SCALE_HEIGHT);
  const fogDensity = weather.fogDensity * altitudeThinning;
  const atmosphericDensity = clamp(
    altitudeThinning * (0.25 + 0.45 * surfaceHumidity + 0.3 * clamp(weather.turbidity / 8, 0, 1)),
    0,
    1
  );

  // Rough horizontal visibility. Rain and fog dominate; clear dry air at
  // altitude runs to the far end.
  const obscuration = clamp(
    weather.rainIntensity * 0.55 + fogDensity * 900 + (insideCloud ? 0.9 : 0),
    0,
    1
  );
  // Geometric, not linear. Extinction is exponential in the amount of medium
  // the light passes through, and interpolating linearly leaves 12 km of
  // visibility at nine-tenths obscuration — i.e. an aircraft inside a cloud
  // that can still see the next county. Each increment of obscuration has to
  // multiply what is left, not subtract a fixed slice of the clear-air figure.
  const visibilityMeters =
    CLEAR_AIR_VISIBILITY * Math.pow(MINIMUM_VISIBILITY / CLEAR_AIR_VISIBILITY, obscuration);

  const flow = inputs.flow;
  const wind = flow
    ? new THREE.Vector3(
        -flow.windEastMetersPerSecond,
        flow.windUpMetersPerSecond,
        flow.windNorthMetersPerSecond
      )
    : new THREE.Vector3(
        Math.sin(weather.windDirection) * weather.windSpeed,
        0,
        Math.cos(weather.windDirection) * weather.windSpeed
      );
  const standardTemperature = Math.max(216.65, 288.15 - Math.max(0, altitudeMSL) * 0.0065);
  const standardPressure =
    101_325 * Math.pow(Math.max(0.01, standardTemperature / 288.15), 5.25588);
  const temperatureKelvin = flow?.temperatureKelvin ?? standardTemperature;
  const pressurePascals = flow?.pressurePascals ?? standardPressure;
  const densityKilogramsPerCubicMeter =
    flow?.densityKilogramsPerCubicMeter ?? pressurePascals / (287.05 * temperatureKelvin);
  const dynamicViscosityPascalSeconds =
    flow?.dynamicViscosityPascalSeconds ??
    1.716e-5 *
      Math.pow(temperatureKelvin / 273.15, 1.5) *
      ((273.15 + 110.4) / (temperatureKelvin + 110.4));
  const speedOfSoundMetersPerSecond =
    flow?.speedOfSoundMetersPerSecond ?? Math.sqrt(1.4 * 287.05 * temperatureKelvin);
  const icingTemperature =
    (1 - smoothstep(temperatureKelvin, 268.15, 273.15)) *
    smoothstep(temperatureKelvin, 248.15, 253.15);
  const icingRisk = clamp(
    icingTemperature * smoothstep(humidity, 0.72, 0.98) * (0.35 + weather.rainIntensity * 0.65),
    0,
    1
  );

  return {
    weather,
    sunDirection: inputs.sunDirection.clone(),
    sunColor: inputs.sunColor.clone(),
    dayFactor: inputs.dayFactor,
    goldenHour,
    directSunlight,
    surfaceHumidity,
    humidity,
    moistureAvailableForCondensation,
    contrailProbability,
    cloudCoverage: clamp(cloudCoverage, 0, 1),
    cloudBaseMSL,
    cloudTopMSL,
    insideCloud,
    aboveCloudDeck,
    fogDensity,
    turbidity: weather.turbidity,
    visibilityMeters,
    atmosphericDensity,
    wind,
    turbulence: flow?.turbulence ?? weather.turbulence,
    precipitation: clamp(weather.rainIntensity, 0, 1),
    temperatureKelvin,
    pressurePascals,
    densityKilogramsPerCubicMeter,
    dynamicViscosityPascalSeconds,
    speedOfSoundMetersPerSecond,
    verticalWindShearPerSecond: flow?.verticalWindShearPerSecond ?? 0,
    terrainVerticalCorrectionMetersPerSecond: flow?.terrainVerticalCorrectionMetersPerSecond ?? 0,
    convectiveVerticalCorrectionMetersPerSecond:
      flow?.convectiveVerticalCorrectionMetersPerSecond ?? 0,
    icingRisk,
    flowSource: flow?.source ?? "weather-surface",
    ...(flow?.validAt ? { flowValidAt: flow.validAt } : {}),
    ...(flow?.modelRunAt ? { flowModelRunAt: flow.modelRunAt } : {})
  };
}
