import * as THREE from "three";

/**
 * A single, fully-blended description of the sky right now.
 *
 * Every visual system (atmosphere, clouds, rain, water, flight model wind)
 * reads from this one struct rather than from the weather state machine
 * directly, so a transition between two weather presets is just a numeric lerp
 * and nothing needs to know about "storms" as a discrete concept.
 */
export interface WeatherSample {
  /** 0 = empty blue sky, 1 = fully overcast. Drives cloud cover + light loss. */
  cloudiness: number;
  /** 0 = dry, 1 = torrential. Drives rain particle count and opacity. */
  rainIntensity: number;
  /** Extra fog on top of the atmospheric baseline, in FogExp2 density units. */
  fogDensity: number;
  /** Mie/haze thickness handed to the sky shader. Higher = milkier horizon. */
  turbidity: number;
  /** Metres/second of horizontal wind. */
  windSpeed: number;
  /** Wind heading in radians. */
  windDirection: number;
  /** 0..1 chance-per-second weighting for lightning strikes. */
  lightning: number;
  /** 0..1 low-frequency gustiness, used to buffet the aircraft. */
  turbulence: number;
  /** Optional observed low/mid/high cloud fractions from a forecast model. */
  lowCloudiness?: number;
  midCloudiness?: number;
  highCloudiness?: number;
  /** Observed maximum gust in metres/second. */
  windGust?: number;
  /** Estimated condensation height above local terrain from live T/Td data. */
  cloudBaseAGL?: number;
  /**
   * Surface relative humidity, 0..1.
   *
   * This is what decides whether the air can actually produce visible
   * condensation — the Prandtl–Glauert cone, wingtip vapour and contrail
   * persistence all key off it. Presets that predate live data leave it unset
   * and fall back to a mild default.
   */
  humidity?: number;
  /** WMO weather interpretation code when sourced from live data. */
  weatherCode?: number;
}

/** A named weather preset the director can transition between. */
export interface WeatherPreset extends WeatherSample {
  id: string;
  label: string;
}

export function blendWeather(a: WeatherSample, b: WeatherSample, t: number): WeatherSample {
  const lerp = THREE.MathUtils.lerp;
  return {
    cloudiness: lerp(a.cloudiness, b.cloudiness, t),
    rainIntensity: lerp(a.rainIntensity, b.rainIntensity, t),
    fogDensity: lerp(a.fogDensity, b.fogDensity, t),
    turbidity: lerp(a.turbidity, b.turbidity, t),
    windSpeed: lerp(a.windSpeed, b.windSpeed, t),
    // Angles are blended the short way round so a 350°→10° shift doesn't spin
    // the wind all the way back through 180°.
    windDirection: a.windDirection + shortestAngle(a.windDirection, b.windDirection) * t,
    lightning: lerp(a.lightning, b.lightning, t),
    turbulence: lerp(a.turbulence, b.turbulence, t),
    lowCloudiness: lerp(a.lowCloudiness ?? a.cloudiness, b.lowCloudiness ?? b.cloudiness, t),
    midCloudiness: lerp(a.midCloudiness ?? a.cloudiness * 0.45, b.midCloudiness ?? b.cloudiness * 0.45, t),
    highCloudiness: lerp(a.highCloudiness ?? a.cloudiness * 0.3, b.highCloudiness ?? b.cloudiness * 0.3, t),
    windGust: lerp(a.windGust ?? a.windSpeed, b.windGust ?? b.windSpeed, t),
    cloudBaseAGL: lerp(a.cloudBaseAGL ?? 1_500, b.cloudBaseAGL ?? 1_500, t),
    humidity: lerp(a.humidity ?? DEFAULT_HUMIDITY, b.humidity ?? DEFAULT_HUMIDITY, t),
    weatherCode: t < 0.5 ? a.weatherCode : b.weatherCode
  };
}

/** Humidity assumed for hand-authored presets that carry no observation. */
export const DEFAULT_HUMIDITY = 0.55;

/**
 * How much of the surface humidity is available to condense at altitude.
 *
 * Moisture is not evenly mixed through the atmosphere. Most of it sits in the
 * boundary layer, and the air is close to saturated around the cloud base —
 * which is exactly where transonic vapour cones are most often photographed.
 * Above the cloud deck the mixing ratio falls away quickly, and by the
 * tropopause there is very little left, which is why high-altitude
 * supersonic passes do not produce a shroud even though they are far more
 * supersonic than a low-level one.
 */
export function humidityAtAltitude(
  surfaceHumidity: number,
  altitudeAGL: number,
  cloudBaseAGL = 1_500
): number {
  const surface = THREE.MathUtils.clamp(surfaceHumidity, 0, 1);
  const base = Math.max(200, cloudBaseAGL);
  // Rises toward saturation approaching the condensation level…
  const towardBase = THREE.MathUtils.lerp(
    surface,
    Math.min(1, surface * 1.25 + 0.12),
    THREE.MathUtils.smoothstep(altitudeAGL, 0, base)
  );
  // …then dries out with height above it.
  const aloft = 1 - THREE.MathUtils.smoothstep(altitudeAGL, base, base + 7_000);
  return THREE.MathUtils.clamp(towardBase * (0.15 + 0.85 * aloft), 0, 1);
}

function shortestAngle(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  let delta = (to - from) % twoPi;
  if (delta > Math.PI) delta -= twoPi;
  if (delta < -Math.PI) delta += twoPi;
  return delta;
}
