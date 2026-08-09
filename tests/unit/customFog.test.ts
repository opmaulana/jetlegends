import { describe, expect, it } from "vitest";
import {
  cesiumFogDensityForAltitude,
  customFogState,
  geographicTriNoise
} from "../../src/game/CustomFog";

describe("custom height fog", () => {
  const base = {
    terrainElevationMSL: 120,
    latitude: 40.64,
    longitude: -73.78,
    elapsed: 20,
    cloudiness: 0.7,
    rainIntensity: 0.3,
    weatherFogDensity: 0.00018
  };

  it("pools near terrain and clears above its noisy top", () => {
    const low = customFogState({ ...base, cameraAltitudeMSL: 180 });
    const high = customFogState({ ...base, cameraAltitudeMSL: 12_000 });
    expect(low.bandFactor).toBeGreaterThan(0.5);
    expect(high.bandFactor).toBe(0);
    expect(high.density).toBeLessThan(low.density * 0.1);
  });

  it("keeps two-octave geographic noise finite and animated", () => {
    const first = geographicTriNoise(27.98, 86.92, 0);
    const later = geographicTriNoise(27.98, 86.92, 80);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(1);
    expect(later).not.toBe(first);
  });

  it("clears Cesium haze for a satellite-like upper view", () => {
    const low = cesiumFogDensityForAltitude(0.0002, 500);
    const orbital = cesiumFogDensityForAltitude(0.0002, 80_000);
    expect(low).toBeGreaterThan(0.001);
    expect(orbital).toBe(0.0000001);
  });
});
