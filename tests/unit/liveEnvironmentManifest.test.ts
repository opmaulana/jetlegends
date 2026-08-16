import { describe, expect, it } from "vitest";
import {
  LiveEnvironmentManifestIndex,
  LiveEnvironmentManifestProvider,
  edgeWeight,
  predictGeographicPositions,
  type LiveEnvironmentManifestDocument
} from "../../src/world/live/LiveEnvironmentManifest";

function manifest(): LiveEnvironmentManifestDocument {
  return {
    schemaVersion: 1,
    revision: "phase44-test",
    generatedAt: "2026-08-16T18:00:00Z",
    weather: {
      regions: [
        {
          id: "goes-east",
          bbox: [-130, 15, -55, 60],
          provider: "NOAA",
          satellite: "GOES-19",
          product: "ABI-L2 physical cloud composite",
          validTime: "2026-08-16T17:50:00Z",
          updateTime: "2026-08-16T18:00:00Z",
          resolutionDegrees: 0.5,
          url: "/world/live/cloud/goes-east.json",
          confidence: 0.9,
          physicalFields: ["cloud-mask", "cloud-top-height"]
        },
        {
          id: "dateline-cloud",
          bbox: [160, -60, -160, 60],
          provider: "NOAA",
          satellite: "GOES-18",
          product: "ABI-L2 physical cloud composite",
          validTime: "2026-08-16T17:50:00Z",
          updateTime: "2026-08-16T18:00:00Z",
          resolutionDegrees: 0.5,
          url: "/world/live/cloud/goes-west.json",
          confidence: 0.85,
          physicalFields: ["cloud-mask", "cloud-top-height"]
        }
      ]
    },
    ocean: {
      regions: [
        {
          id: "atlantic-west",
          bbox: [-75, 30, -55, 50],
          provider: "Copernicus Marine Service",
          url: "/world/live/ocean/atlantic-west.json",
          confidence: 0.88,
          colour: {
            dataset: "colour",
            validTime: "2026-08-15T00:00:00Z",
            url: "/world/live/ocean/atlantic-west.json"
          },
          waves: {
            dataset: "waves",
            validTime: "2026-08-16T15:00:00Z",
            url: "/world/live/ocean/atlantic-west.json"
          }
        },
        {
          id: "atlantic-east",
          bbox: [-60, 30, -40, 50],
          provider: "Copernicus Marine Service",
          url: "/world/live/ocean/atlantic-east.json",
          confidence: 0.88,
          currents: {
            dataset: "currents",
            validTime: "2026-08-16T12:00:00Z",
            url: "/world/live/ocean/atlantic-east.json"
          }
        }
      ]
    }
  };
}

describe("global live environment manifest", () => {
  it("uses indexed spatial lookup across normal and date-line footprints", () => {
    const index = new LiveEnvironmentManifestIndex(manifest());
    expect(index.weatherAt(40, -74).map((region) => region.id)).toEqual(["goes-east"]);
    expect(index.weatherAt(20, 175).map((region) => region.id)).toEqual(["dateline-cloud"]);
    expect(index.weatherAt(20, -175).map((region) => region.id)).toEqual(["dateline-cloud"]);
    expect(index.weatherAt(75, 0)).toEqual([]);
  });

  it("returns overlap and a bounded, de-duplicated prefetch corridor", () => {
    const index = new LiveEnvironmentManifestIndex(manifest());
    expect(
      index
        .oceanAt(40, -57.5)
        .map((region) => region.id)
        .sort()
    ).toEqual(["atlantic-east", "atlantic-west"]);
    expect(
      index
        .alongRoute(
          "ocean",
          [
            { latitude: 40, longitude: -70 },
            { latitude: 40, longitude: -50 }
          ],
          2
        )
        .map((region) => region.id)
    ).toEqual(["atlantic-west", "atlantic-east"]);
  });

  it("predicts movement-based positions and provides geographic edge weights", () => {
    const positions = predictGeographicPositions(40, -70, 250, 0, [0, 300, 900]);
    expect(positions[2].longitude).toBeGreaterThan(positions[0].longitude);
    expect(edgeWeight([-75, 30, -55, 50], 40, -65, 2)).toBe(1);
    expect(edgeWeight([-75, 30, -55, 50], 40, -74.9, 2)).toBeLessThan(0.1);
  });

  it("retains the last valid manifest when a replacement is invalid", () => {
    const provider = new LiveEnvironmentManifestProvider("");
    provider.installDocument(manifest());
    expect(() =>
      provider.installDocument({ ...manifest(), revision: "", weather: { regions: [] } })
    ).toThrow(/invalid/i);
    expect(provider.index?.revision).toBe("phase44-test");
  });

  it("installs an immutable clone rather than exposing deployment state for mutation", () => {
    const source = manifest();
    const index = new LiveEnvironmentManifestIndex(source);
    source.weather.regions[0].provider = "mutated input";
    expect(index.document.weather.regions[0].provider).toBe("NOAA");
    expect(Object.isFrozen(index.document)).toBe(true);
    expect(Object.isFrozen(index.document.weather.regions[0])).toBe(true);
    expect(Object.isFrozen(index.document.weather.regions[0].bbox)).toBe(true);
    expect(Object.isFrozen(index.document.weather.regions[0].physicalFields)).toBe(true);
  });

  it("rejects secret-bearing URLs and invalid source metadata", () => {
    const document = manifest();
    document.weather.regions[0].url = "/cloud.json?token=should-never-ship";
    expect(() => new LiveEnvironmentManifestIndex(document)).toThrow(/invalid/i);
    document.weather.regions[0].url = "/cloud.json?to%6ben=encoded-secret";
    expect(() => new LiveEnvironmentManifestIndex(document)).toThrow(/invalid/i);
  });
});
