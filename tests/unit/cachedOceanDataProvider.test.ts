import { afterEach, describe, expect, it, vi } from "vitest";
import { CachedOceanDataProvider } from "../../src/world/ocean/CachedOceanDataProvider";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Copernicus ocean cache grid", () => {
  it("does not throttle its first cache request", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ status: 204, ok: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    const provider = new CachedOceanDataProvider("/ocean.json", 1_000, 16);
    provider.warm(35.75, -61.75);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(String(fetchMock.mock.calls[0][0])).toContain("latitude=35.7500");
  });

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

  it("consumes compact schema-v2 arrays with independent valid times and freshness", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-16T16:00:00Z"));
    const provider = new CachedOceanDataProvider("", 1_000, 16);
    provider.installDocument({
      schemaVersion: 2,
      provider: "Copernicus Marine Service",
      generatedAt: "2026-08-16T15:05:00Z",
      coverage: [0, 0, 1, 1],
      grid: {
        west: 0,
        south: 0,
        east: 1,
        north: 1,
        stepDegrees: 1,
        width: 2,
        height: 2,
        order: "south-to-north rows, west-to-east columns"
      },
      products: {
        colour: {
          dataset: "daily-reflectance",
          variables: ["RRS443", "RRS555", "RRS670"],
          validAt: "2026-08-15T00:00:00Z"
        },
        waves: {
          dataset: "three-hour-waves",
          variables: ["VHM0", "VTM10", "VMDR"],
          validAt: "2026-08-16T15:00:00Z"
        },
        currents: {
          dataset: "six-hour-currents",
          variables: ["uo", "vo"],
          validAt: "2026-08-16T12:00:00Z"
        }
      },
      fields: {
        appearance: {
          validAt: "2026-08-15T00:00:00Z",
          rrs443: [0.001, 0.002, 0.003, 0.004],
          rrs560: [0.002, 0.004, 0.006, 0.008],
          rrs665: [0.0001, 0.0002, 0.0003, 0.0004]
        },
        physics: {
          waveValidAt: "2026-08-16T15:00:00Z",
          currentValidAt: "2026-08-16T12:00:00Z",
          significantWaveHeightMeters: [1, 2, 3, 4],
          meanPeriodSeconds: [8, 8, 8, 8],
          meanDirectionDegrees: [10, 10, 10, 10],
          currentEastMetersPerSecond: [0.1, 0.2, 0.3, 0.4],
          currentNorthMetersPerSecond: [0, 0, 0, 0]
        }
      }
    });

    expect(provider.appearanceSampler(0.5, 0.5, 0)?.rrs443).toBeCloseTo(0.0025);
    const physics = provider.physicsSampler(0.5, 0.5, 0)!;
    expect(physics.significantWaveHeightMeters).toBeCloseTo(2.5);
    expect(physics.currentEastMetersPerSecond).toBeCloseTo(0.25);
    expect(physics.waveValidTime).toBe("2026-08-16T15:00:00Z");
    expect(physics.currentValidTime).toBe("2026-08-16T12:00:00Z");
    expect(provider.telemetry).toMatchObject({
      schemaVersion: 2,
      gridCells: 4,
      appearanceFreshness: "fresh",
      waveFreshness: "fresh",
      currentFreshness: "fresh"
    });
  });

  it("renormalizes around missing satellite pixels without inventing a sample", () => {
    const provider = new CachedOceanDataProvider("", 1_000, 16);
    const document = compactDocument();
    document.fields.appearance.rrs443 = [null, 0.002, null, null];
    document.fields.appearance.rrs560 = [null, 0.004, null, null];
    document.fields.appearance.rrs665 = [null, 0.0002, null, null];
    provider.installDocument(document);
    expect(provider.appearanceSampler(0.5, 0.5, 0)?.rrs443).toBeCloseTo(0.002);
    expect(provider.appearanceSampler(0, 0, 0)).toBeNull();
  });
});

function compactDocument() {
  return {
    schemaVersion: 2 as const,
    provider: "Copernicus Marine Service",
    generatedAt: "2026-08-16T15:05:00Z",
    coverage: [0, 0, 1, 1] as const,
    grid: {
      west: 0,
      south: 0,
      east: 1,
      north: 1,
      stepDegrees: 1,
      width: 2,
      height: 2,
      order: "south-to-north rows, west-to-east columns"
    },
    products: {
      colour: { dataset: "colour", variables: ["RRS443"], validAt: "2026-08-15T00:00:00Z" },
      waves: { dataset: "waves", variables: ["VHM0"], validAt: "2026-08-16T15:00:00Z" },
      currents: { dataset: "currents", variables: ["uo"], validAt: "2026-08-16T12:00:00Z" }
    },
    fields: {
      appearance: {
        validAt: "2026-08-15T00:00:00Z",
        rrs443: [0.001, 0.002, 0.003, 0.004] as Array<number | null>,
        rrs560: [0.002, 0.004, 0.006, 0.008] as Array<number | null>,
        rrs665: [0.0001, 0.0002, 0.0003, 0.0004] as Array<number | null>
      },
      physics: {
        waveValidAt: "2026-08-16T15:00:00Z",
        currentValidAt: "2026-08-16T12:00:00Z",
        significantWaveHeightMeters: [1, 2, 3, 4] as Array<number | null>,
        meanPeriodSeconds: [8, 8, 8, 8] as Array<number | null>,
        meanDirectionDegrees: [10, 10, 10, 10] as Array<number | null>,
        currentEastMetersPerSecond: [0.1, 0.2, 0.3, 0.4] as Array<number | null>,
        currentNorthMetersPerSecond: [0, 0, 0, 0] as Array<number | null>
      }
    }
  };
}
