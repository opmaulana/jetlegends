import * as THREE from "three";
import type { WeatherSample } from "../world/weather/WeatherTypes";

/** Parameter contract mirrored from Three.js' WebGPU SkyMesh example. */
export interface SkyModelState {
  turbidity: number;
  rayleigh: number;
  mieCoefficient: number;
  mieDirectionalG: number;
  cloudCoverage: number;
  cloudDensity: number;
  cloudElevation: number;
  showSunDisc: boolean;
}

/**
 * Convert live weather and viewpoint altitude into one coherent scattering
 * model used by the Three sky, Cesium atmosphere and volumetric cloud layer.
 */
export function evaluateSkyModel(
  weather: WeatherSample,
  viewAltitudeMSL: number,
  sunElevation: number
): SkyModelState {
  const overcast = THREE.MathUtils.clamp(weather.cloudiness, 0, 1);
  const highAltitude = THREE.MathUtils.smoothstep(viewAltitudeMSL, 2_500, 18_000);
  const turbidity = THREE.MathUtils.lerp(
    weather.turbidity,
    1.45,
    highAltitude * 0.82
  );
  const baseRayleigh = THREE.MathUtils.lerp(2.4, 0.35, overcast);
  const low = weather.lowCloudiness ?? overcast;
  const mid = weather.midCloudiness ?? overcast * 0.45;
  const high = weather.highCloudiness ?? overcast * 0.3;

  return {
    turbidity,
    rayleigh: THREE.MathUtils.lerp(baseRayleigh, 1.28, highAltitude * 0.72),
    mieCoefficient: THREE.MathUtils.lerp(0.005, 0.021, overcast)
      * THREE.MathUtils.lerp(1, 0.18, highAltitude),
    mieDirectionalG: THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(0.83, 0.62, overcast),
      0.46,
      highAltitude * 0.88
    ),
    cloudCoverage: THREE.MathUtils.clamp(Math.max(low, mid * 0.82, high * 0.68), 0, 1),
    cloudDensity: THREE.MathUtils.clamp(0.22 + overcast * 0.7 + weather.rainIntensity * 0.18, 0, 1),
    cloudElevation: THREE.MathUtils.clamp((mid * 0.55 + high * 0.9) / Math.max(0.1, low + mid + high), 0, 1),
    showSunDisc: sunElevation > -0.12 && overcast < 0.94
  };
}
