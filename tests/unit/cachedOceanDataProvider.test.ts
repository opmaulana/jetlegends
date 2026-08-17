import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CachedOceanDataProvider,
  type OceanCacheGridV2
} from "../../src/world/ocean/CachedOceanDataProvider";
import {
  LiveEnvironmentManifestProvider,
  type LiveEnvironmentManifestDocument
} from "../../src/world/live/LiveEnvironmentManifest";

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

  it("prefetches the route, caps residency, and replaces regions after a teleport", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    manifest.installDocument(regionalManifest());
    const fetchMock = vi.fn(async (input: URL) => {
      const id = /\/ocean\/(r\d)\.json/.exec(String(input))?.[1] ?? "r1";
      return {
        status: 200,
        ok: true,
        headers: { get: () => "512" },
        json: async () => constantCompactDocument(Number(id.slice(1)))
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    const provider = new CachedOceanDataProvider("", 1_000, 64, manifest, 3);

    provider.warm(0.5, 0.25, 220, 0);
    await vi.waitFor(() => expect(provider.telemetry.residentRegionCount).toBe(3));
    expect(provider.telemetry.nextRegion).not.toBeNull();
    expect(provider.telemetry.residentBytes).toBe(1_536);

    provider.warm(0.5, 3.4, 0, 0);
    await vi.waitFor(() => expect(provider.telemetry.residentRegions).toContain("r4"));
    expect(provider.telemetry.residentRegionCount).toBeLessThanOrEqual(3);
    expect(provider.telemetry.activeRegions).toContain("r4");
  });

  it("throttles a failing region instead of refetching it on every residency update", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    manifest.installDocument(regionalManifest());
    const fetchMock = vi.fn(async () => {
      throw new Error("injected region failure");
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    const provider = new CachedOceanDataProvider("", 1_000, 64, manifest, 3);

    provider.warm(0.5, 0.25, 220, 0);
    await vi.waitFor(() => expect(provider.telemetry.failed).toBeGreaterThan(0));
    const afterFirstFailure = fetchMock.mock.calls.length;

    // An unreachable region used to be requested again on every single update,
    // which produced a sustained request storm rather than a bounded retry.
    for (let update = 0; update < 200; update += 1) provider.warm(0.5, 0.25, 220, 0);
    await Promise.resolve();

    expect(fetchMock.mock.calls.length).toBe(afterFirstFailure);
    expect(provider.telemetry.failed).toBeLessThanOrEqual(afterFirstFailure);
  });

  it("blends geographic overlap while preserving independently missing physics fields", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    const document = regionalManifest();
    document.ocean.regions = document.ocean.regions.slice(0, 2);
    manifest.installDocument(document);
    const fetchMock = vi.fn(async (input: URL) => {
      const second = String(input).includes("r2.json");
      const cache = constantCompactDocument(second ? 3 : 1);
      if (second) {
        cache.fields.physics.significantWaveHeightMeters.fill(null);
        cache.fields.physics.meanPeriodSeconds.fill(null);
        cache.fields.physics.meanDirectionDegrees.fill(null);
      }
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
        json: async () => cache
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    const provider = new CachedOceanDataProvider("", 1_000, 64, manifest, 3);
    provider.warm(0.5, 0.95, 0, 0);
    await vi.waitFor(() => expect(provider.telemetry.residentRegionCount).toBe(2));

    const sample = provider.physicsSampler(0.5, 0.95, 0)!;
    expect(sample.significantWaveHeightMeters).toBeCloseTo(1);
    expect(sample.currentEastMetersPerSecond).toBeGreaterThan(1);
    expect(sample.currentEastMetersPerSecond).toBeLessThan(3);
  });

  it("replaces a stable region id when the manifest publishes a new versioned URL", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    const firstManifest = regionalManifest();
    firstManifest.ocean.regions = firstManifest.ocean.regions.slice(0, 1);
    manifest.installDocument(firstManifest);
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    const fetchMock = vi.fn(async (input: URL) => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: async () => constantCompactDocument(String(input).includes("next") ? 4 : 1)
    }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new CachedOceanDataProvider("", 1_000, 64, manifest, 2);
    provider.warm(0.5, 0.5);
    await vi.waitFor(() => expect(provider.telemetry.residentRegionCount).toBe(1));
    expect(provider.physicsSampler(0.5, 0.5, 0)?.significantWaveHeightMeters).toBe(1);

    const replacement = regionalManifest();
    replacement.revision = "regional-test-next";
    replacement.ocean.regions = replacement.ocean.regions.slice(0, 1);
    replacement.ocean.regions[0].url = "/ocean/next/r1.json";
    manifest.installDocument(replacement);
    provider.warm(0.5, 0.5);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(provider.physicsSampler(0.5, 0.5, 0)?.significantWaveHeightMeters).toBe(4)
    );
    expect(provider.telemetry.residentRegionCount).toBe(1);
  });
});

function regionalManifest(): LiveEnvironmentManifestDocument {
  const regions = [0, 0.8, 1.8, 2.8].map((west, index) => ({
    id: `r${index + 1}`,
    bbox: [west, 0, west + 1.2, 1] as const,
    provider: "Copernicus Marine Service",
    url: `/ocean/r${index + 1}.json`,
    confidence: 0.9,
    featherDegrees: 0.4,
    colour: {
      dataset: "colour",
      validTime: "2026-08-15T00:00:00Z",
      url: `/ocean/r${index + 1}.json`
    },
    waves: {
      dataset: "waves",
      validTime: "2026-08-16T15:00:00Z",
      url: `/ocean/r${index + 1}.json`
    },
    currents: {
      dataset: "currents",
      validTime: "2026-08-16T12:00:00Z",
      url: `/ocean/r${index + 1}.json`
    }
  }));
  return {
    schemaVersion: 1,
    revision: "regional-test",
    generatedAt: "2026-08-16T18:00:00Z",
    weather: { regions: [] },
    ocean: { regions }
  };
}

function constantCompactDocument(value: number) {
  const document = compactDocument();
  document.coverage = [0, 0, 4, 1];
  document.grid.west = 0;
  document.grid.east = 4;
  document.grid.width = 2;
  document.fields.appearance.rrs443.fill(value * 0.001);
  document.fields.appearance.rrs560.fill(value * 0.002);
  document.fields.appearance.rrs665.fill(value * 0.0001);
  document.fields.physics.significantWaveHeightMeters.fill(value);
  document.fields.physics.currentEastMetersPerSecond.fill(value);
  return document;
}

function compactDocument(): OceanCacheGridV2 {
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
