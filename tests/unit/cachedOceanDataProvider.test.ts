import { describe, expect, it } from "vitest";
import { CachedOceanDataProvider } from "../../src/world/ocean/CachedOceanDataProvider";

describe("Copernicus ocean cache grid", () => {
  it("spatially interpolates reflectance, waves, and currents", () => {
    const provider = new CachedOceanDataProvider("", 1_000, 16);
    const cells = [
      [0, 0, 1],
      [0, 1, 2],
      [1, 0, 3],
      [1, 1, 4]
    ].map(([latitude, longitude, value]) => ({
      latitude,
      longitude,
      validAt: "2026-08-14T12:00Z",
      appearance: {
        rrs443: value * 0.001,
        rrs560: value * 0.002,
        rrs665: value * 0.0001,
        confidence: 0.9,
        source: "copernicus-marine" as const,
        validTime: "2026-08-01T00:00Z"
      },
      physics: {
        significantWaveHeightMeters: value,
        meanPeriodSeconds: 8,
        meanDirectionRadians: 0.2,
        windSpeedMetersPerSecond: 0,
        currentEastMetersPerSecond: value * 0.1,
        currentNorthMetersPerSecond: 0,
        validTime: "2026-08-14T12:00Z",
        source: "copernicus-marine" as const
      }
    }));
    provider.installDocument({
      schemaVersion: 1,
      provider: "Copernicus Marine Service",
      generatedAt: "2026-08-14T12:05Z",
      coverage: [0, 0, 1, 1],
      gridStepDegrees: 1,
      cells
    });
    expect(provider.appearanceSampler(0.5, 0.5, 0)?.rrs443).toBeCloseTo(0.0025);
    expect(provider.physicsSampler(0.5, 0.5, 0)?.significantWaveHeightMeters).toBeCloseTo(2.5);
    expect(provider.physicsSampler(0.5, 0.5, 0)?.currentEastMetersPerSecond).toBeCloseTo(0.25);
    expect(provider.telemetry.gridCells).toBe(4);
  });
});
