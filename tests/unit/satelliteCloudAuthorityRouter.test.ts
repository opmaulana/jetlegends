import { describe, expect, it, vi } from "vitest";
import {
  LiveEnvironmentManifestProvider,
  type LiveEnvironmentManifestDocument
} from "../../src/world/live/LiveEnvironmentManifest";
import {
  CloudObservationField,
  type CloudObservationGrid
} from "../../src/world/weather/CloudObservationField";
import { CloudStateField } from "../../src/world/weather/CloudStateField";
import { SatelliteCloudAuthorityRouter } from "../../src/world/weather/SatelliteCloudAuthorityRouter";
import type { WeatherSample } from "../../src/world/weather/WeatherTypes";

const NOW = new Date("2026-08-16T18:00:00Z").getTime();

function manifest(): LiveEnvironmentManifestDocument {
  const region = (
    id: string,
    bbox: readonly [number, number, number, number],
    provider: string,
    satellite: string
  ) => ({
    id,
    bbox,
    provider,
    satellite,
    product: "physical L2 cloud",
    validTime: "2026-08-16T17:50:00Z",
    updateTime: "2026-08-16T17:55:00Z",
    resolutionDegrees: 1,
    url: `/world/live/cloud/${id}.json`,
    confidence: 0.9,
    physicalFields: ["cloud-mask", "cloud-top-height"],
    featherDegrees: 2
  });
  return {
    schemaVersion: 1,
    revision: "cloud-router-test",
    generatedAt: "2026-08-16T17:55:00Z",
    weather: {
      regions: [
        region("west", [-10, 30, 2, 50], "Provider A", "Satellite A"),
        region("east", [-2, 30, 10, 50], "Provider B", "Satellite B")
      ]
    },
    ocean: { regions: [] }
  };
}

function grid(
  id: string,
  provider: string,
  satellite: string,
  coverage: readonly [number, number, number, number],
  observedAt: string,
  cloudCoverage: number,
  confidence = 0.9
): CloudObservationGrid {
  const [west, south, east, north] = coverage;
  return {
    schemaVersion: 1,
    regionId: id,
    provider,
    source: `${provider.toLowerCase()}-physical-l2`,
    observedAt,
    generatedAt: observedAt,
    coverage,
    gridStepDegrees: Math.max(east - west, north - south),
    cells: [
      [south, west],
      [south, east],
      [north, west],
      [north, east]
    ].map(([latitude, longitude]) => ({
      latitude,
      longitude,
      observedAt,
      lowCoverage: cloudCoverage,
      midCoverage: cloudCoverage * 0.5,
      highCoverage: cloudCoverage * 0.2,
      opticalThickness: cloudCoverage * 20,
      cloudTopHeightMetersMSL: 7_000 + cloudCoverage * 2_000,
      confidence,
      source: `${provider.toLowerCase()}-physical-l2`,
      provider,
      satellite,
      observedFields: ["cloud-mask", "cloud-top-height"]
    }))
  };
}

const weather: WeatherSample = {
  cloudiness: 0.25,
  rainIntensity: 0,
  fogDensity: 0,
  turbidity: 2,
  windSpeed: 10,
  windDirection: 0,
  lightning: 0,
  turbulence: 0.1,
  humidity: 0.5,
  lowCloudiness: 0.25,
  midCloudiness: 0.1,
  highCloudiness: 0.05
};

describe("satellite cloud authority routing", () => {
  it("selects one fresh physical provider and exposes provenance", () => {
    const provider = new LiveEnvironmentManifestProvider("");
    provider.installDocument(manifest());
    const field = new CloudObservationField();
    field.installGrid(
      grid("west", "Provider A", "Satellite A", [-10, 30, 2, 50], "2026-08-16T17:50:00Z", 0.8)
    );
    const selection = new SatelliteCloudAuthorityRouter(provider).route(field, 40, -6, NOW);
    expect(selection.mode).toBe("physical-satellite");
    expect(selection.sources[0]).toMatchObject({
      provider: "Provider A",
      satellite: "Satellite A"
    });
    expect(selection.observation?.lowCoverage).toBeCloseTo(0.8);
  });

  it("confidence-blends a compatible overlap without a hard provider wall", () => {
    const provider = new LiveEnvironmentManifestProvider("");
    provider.installDocument(manifest());
    const field = new CloudObservationField();
    field.installGrid(
      grid("west", "Provider A", "Satellite A", [-10, 30, 2, 50], "2026-08-16T17:50:00Z", 0.8)
    );
    field.installGrid(
      grid("east", "Provider B", "Satellite B", [-2, 30, 10, 50], "2026-08-16T17:55:00Z", 0.2)
    );
    const router = new SatelliteCloudAuthorityRouter(provider);
    const selection = router.route(field, 40, 0, NOW);
    expect(selection.mode).toBe("blended-transition");
    expect(selection.sources).toHaveLength(2);
    expect(selection.transitionWeight).toBeGreaterThan(0.15);
    expect(selection.observation!.lowCoverage).toBeGreaterThan(0.2);
    expect(selection.observation!.lowCoverage).toBeLessThan(0.8);
  });

  it("hands stale or absent physical observations to explicit NWP fallback", () => {
    const field = new CloudObservationField();
    field.installGrid(
      grid("west", "Provider A", "Satellite A", [-10, 30, 2, 50], "2026-08-15T00:00:00Z", 0.9)
    );
    const router = new SatelliteCloudAuthorityRouter();
    expect(router.route(field, 40, -6, NOW).mode).toBe("nwp-fallback");
    expect(router.route(new CloudObservationField(), 80, 0, NOW)).toMatchObject({
      mode: "nwp-fallback",
      fallbackReason: "outside loaded physical satellite coverage"
    });
  });

  it("does not use a resident grid after a newer manifest removes its authority", () => {
    const provider = new LiveEnvironmentManifestProvider("");
    provider.installDocument(manifest());
    const field = new CloudObservationField();
    field.installGrid(
      grid("west", "Provider A", "Satellite A", [-10, 30, 2, 50], "2026-08-16T17:50:00Z", 0.8)
    );
    const replacement = manifest();
    replacement.revision = "cloud-router-without-west";
    replacement.weather.regions = replacement.weather.regions.slice(1);
    provider.installDocument(replacement);

    expect(new SatelliteCloudAuthorityRouter(provider).route(field, 40, -6, NOW)).toMatchObject({
      mode: "nwp-fallback",
      fallbackReason: "outside loaded physical satellite coverage"
    });
  });

  it("keeps CloudState continuous while authority changes providers", () => {
    vi.useFakeTimers();
    const provider = new LiveEnvironmentManifestProvider("");
    provider.installDocument(manifest());
    const field = new CloudObservationField();
    field.installGrid(
      grid("west", "Provider A", "Satellite A", [-10, 30, 2, 50], "2026-08-16T17:50:00Z", 0.8)
    );
    field.installGrid(
      grid("east", "Provider B", "Satellite B", [-2, 30, 10, 50], "2026-08-16T17:55:00Z", 0.2)
    );
    const router = new SatelliteCloudAuthorityRouter(provider);
    const state = new CloudStateField();
    const west = state.sample(weather, router.sample(field, 40, -1, NOW), NOW, {
      latitude: 40,
      longitude: -1,
      terrainElevationMSL: 0
    });
    const east = state.sample(weather, router.sample(field, 40, 1, NOW + 1_000), NOW + 1_000, {
      latitude: 40,
      longitude: 1,
      terrainElevationMSL: 0
    });
    expect(east.lowCoverage).toBeGreaterThan(0);
    expect(Math.abs(east.lowCoverage - west.lowCoverage)).toBeLessThan(0.3);
    vi.useRealTimers();
  });

  it("evicts old cloud grids at the hard residency bound", () => {
    const field = new CloudObservationField(16, 16, 2);
    field.installGrid(grid("a", "A", "A", [0, 0, 1, 1], "2026-08-16T17:50:00Z", 0.2));
    field.installGrid(grid("b", "B", "B", [2, 0, 3, 1], "2026-08-16T17:50:00Z", 0.3));
    field.installGrid(grid("c", "C", "C", [4, 0, 5, 1], "2026-08-16T17:50:00Z", 0.4));
    expect(field.residentGridIds).toEqual(["b", "c"]);
    expect(field.gridCellCount).toBe(8);
  });
});
