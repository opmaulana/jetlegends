import { PerlinNoise } from "../../utils/noise";

const climateNoise = new PerlinNoise(91_337);

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
const smoothstep = (edge0: number, edge1: number, value: number): number => {
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

/** Mean sea-level temperature: about 27 C at the equator and -25 C at a pole. */
export function seaLevelTempC(latDeg: number): number {
  const latitude = Math.min(90, Math.abs(latDeg)) / 90;
  // A quadratic is a compact annual-mean insolation approximation and keeps
  // temperate snowlines close to observed Alpine values.
  return 27 - 52 * latitude * latitude;
}

/** Standard-atmosphere environmental lapse rate, in degrees C. */
export function temperatureC(latDeg: number, elevM: number): number {
  return seaLevelTempC(latDeg) - 6.5 * (elevM / 1000);
}

/** Climatic snowline in metres MSL, clamped to sea level at cold latitudes. */
export function snowLineM(latDeg: number): number {
  // Persistent snow tracks a summer/ablation balance rather than the instant
  // annual temperature. The -5 C annual isotherm approximates a -1 C summer
  // threshold and gives ~4.9 km equatorial / ~2.8 km Alpine snowlines.
  return Math.max(0, (seaLevelTempC(latDeg) + 5) / 0.0065);
}

/** Treeline in metres MSL, using a latitude-dependent warmest-month estimate. */
export function treeLineM(latDeg: number): number {
  const latitude = Math.min(90, Math.abs(latDeg));
  const summerBoost = 2 + 8 * smoothstep(15, 65, latitude);
  const warmestMonthSeaLevel = seaLevelTempC(latDeg) + summerBoost;
  return Math.max(0, (warmestMonthSeaLevel - 10) / 0.0065);
}

/**
 * Broad aridity approximation (0 wet .. 1 desert).
 *
 * This deliberately uses Hadley-cell latitude bands plus domain-warped noise;
 * without a land-cover or rainfall dataset it cannot know the Atacama from the
 * Pampas. It is stable in geographic coordinates, however, so LOD and floating
 * origin changes never move a biome patch.
 */
export function aridity(latDeg: number, lonDeg: number): number {
  const lat = Math.max(-90, Math.min(90, latDeg));
  const lon = ((((lonDeg + 180) % 360) + 360) % 360) - 180;
  const absLat = Math.abs(lat);

  const subtropicalDry = Math.exp(-Math.pow((absLat - 25) / 11, 2));
  const equatorialWet = Math.exp(-Math.pow(absLat / 10, 2));
  const stormTrackWet = Math.exp(-Math.pow((absLat - 55) / 12, 2));
  const polarDry = smoothstep(68, 88, absLat) * 0.45;
  let band = 0.32 + 0.7 * subtropicalDry - 0.3 * equatorialWet - 0.28 * stormTrackWet + polarDry;

  const scale = 0.035;
  const warpScale = 0.012;
  const warpLon = climateNoise.noise2D(lon * warpScale + 17.1, lat * warpScale - 4.3) * 9;
  const warpLat = climateNoise.noise2D(lon * warpScale - 8.7, lat * warpScale + 21.9) * 7;
  const warpedLon = lon + warpLon;
  const warpedLat = lat + warpLat;
  const variation =
    climateNoise.noise2D(warpedLon * scale, warpedLat * scale) * 0.18 +
    climateNoise.noise2D(warpedLon * scale * 2.07 + 5.2, warpedLat * scale * 2.07) * 0.09;

  band += variation;
  return clamp01(band);
}
