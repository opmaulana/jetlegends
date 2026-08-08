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
    turbulence: lerp(a.turbulence, b.turbulence, t)
  };
}

function shortestAngle(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  let delta = (to - from) % twoPi;
  if (delta > Math.PI) delta -= twoPi;
  if (delta < -Math.PI) delta += twoPi;
  return delta;
}
