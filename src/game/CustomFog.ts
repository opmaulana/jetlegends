import * as THREE from "three";

export interface CustomFogInput {
  cameraAltitudeMSL: number;
  terrainElevationMSL: number;
  latitude: number;
  longitude: number;
  elapsed: number;
  cloudiness: number;
  rainIntensity: number;
  weatherFogDensity: number;
}

export interface CustomFogState {
  density: number;
  bandFactor: number;
  bandTopMSL: number;
}

function triangle(value: number): number {
  const wrapped = value - Math.floor(value);
  return 1 - Math.abs(wrapped * 2 - 1);
}

/**
 * Cheap CPU counterpart to the two-octave `triNoise3D` field in Three.js'
 * WebGPU custom-fog example. Geographic coordinates keep the pattern stable
 * through floating-origin rebases.
 */
export function geographicTriNoise(
  latitude: number,
  longitude: number,
  elapsed: number
): number {
  const x = longitude * 3.7;
  const y = latitude * 4.9;
  const first = triangle(x + triangle(y * 0.73 + elapsed * 0.004));
  const second = triangle(x * 2.03 - triangle(y * 1.91 - elapsed * 0.006));
  return first * 0.64 + second * 0.36;
}

/**
 * Height-banded, animated fog inspired by `webgpu_custom_fog.html`.
 *
 * The source example evaluates the band per fragment with TSL/WebGPU. This
 * simulator composites a WebGL aircraft layer over a separate Cesium canvas,
 * so the equivalent band is evaluated at the camera and the resulting density
 * is shared by both renderers. Fog pools below the noisy top and clears rapidly
 * once the aircraft climbs above it.
 */
export function customFogState(input: CustomFogInput): CustomFogState {
  const noise = geographicTriNoise(input.latitude, input.longitude, input.elapsed);
  const weatherDepth = THREE.MathUtils.clamp(
    input.cloudiness * 0.55 + input.rainIntensity * 0.85 + input.weatherFogDensity * 1_700,
    0,
    1
  );
  const fogBase = input.terrainElevationMSL - 90;
  const bandHeight = THREE.MathUtils.lerp(220, 1_650, weatherDepth);
  const bandTopMSL = input.terrainElevationMSL
    + bandHeight
    + (noise - 0.55) * THREE.MathUtils.lerp(90, 420, weatherDepth);
  const bandFactor = THREE.MathUtils.clamp(
    (bandTopMSL - input.cameraAltitudeMSL) / Math.max(1, bandTopMSL - fogBase),
    0,
    1
  );
  const distanceHaze = 0.0000085 + Math.max(0, input.weatherFogDensity) * 0.6;
  const density = THREE.MathUtils.clamp(
    distanceHaze * (0.035 + bandFactor * 0.965),
    0,
    0.0006
  );

  return { density, bandFactor, bandTopMSL };
}

/** Cesium density after the camera rises above the aerosol weather layer. */
export function cesiumFogDensityForAltitude(
  weatherDensity: number,
  altitudeAGL: number
): number {
  const upperAtmosphereClear = 1 - THREE.MathUtils.smoothstep(altitudeAGL, 6_000, 42_000);
  return THREE.MathUtils.clamp(weatherDensity * 18 * upperAtmosphereClear, 0.0000001, 0.003);
}
