import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LiveEnvironmentManifestProvider,
  type LiveEnvironmentManifestDocument
} from "../../src/world/live/LiveEnvironmentManifest";
import { CachedCloudObservationProvider } from "../../src/world/weather/CachedCloudObservationProvider";

afterEach(() => vi.unstubAllGlobals());

describe("regional physical cloud cache", () => {
  it("prefetches predicted regions, annotates provenance, and caps residency", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    manifest.installDocument(cloudManifest());
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL) => ({
        status: 200,
        ok: true,
        headers: { get: () => "256" },
        json: async () => cloudDocument(String(input))
      }))
    );
    const provider = new CachedCloudObservationProvider("", manifest, 2);

    const first = await provider.load(0.5, 0.25, 220, 0);
    expect(first).toHaveLength(2);
    expect(provider.telemetry.residentRegionCount).toBe(2);
    expect(provider.telemetry.nextRegion).toBe("c2");
    const firstGrid = first[0];
    expect("cells" in firstGrid && firstGrid.cells[0].provider).toBe("NOAA");

    await provider.load(0.5, 2.4, 0, 0);
    expect(provider.telemetry.residentRegions).toContain("c3");
    expect(provider.telemetry.residentRegionCount).toBeLessThanOrEqual(2);
  });

  it("retains a resident document when a later region request fails", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    const value = cloudManifest();
    value.weather.regions = value.weather.regions.slice(0, 2);
    manifest.installDocument(value);
    let fails = false;
    vi.stubGlobal("window", {
      location: { href: "http://localhost/" },
      setTimeout,
      clearTimeout
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL) => {
        if (fails) throw new Error("offline");
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          json: async () => cloudDocument(String(input))
        };
      })
    );
    const provider = new CachedCloudObservationProvider("", manifest, 2);
    expect(await provider.load(0.5, 0.5)).toHaveLength(1);
    fails = true;
    expect(await provider.load(0.5, 1.7)).toHaveLength(0);
    expect(provider.telemetry.residentRegionCount).toBe(1);
    expect(provider.telemetry.residentRegions).toEqual(["c1"]);
    expect(provider.telemetry.failures).toBe(1);
    fails = false;
    expect(await provider.load(0.5, 1.7)).toHaveLength(1);
    expect(provider.telemetry.retries).toBe(1);
    expect(provider.telemetry.residentRegions).toEqual(["c1", "c2"]);
  });

  it("refreshes a stable region id when a new manifest revision changes its URL", async () => {
    const manifest = new LiveEnvironmentManifestProvider("");
    const firstManifest = cloudManifest();
    firstManifest.weather.regions = firstManifest.weather.regions.slice(0, 1);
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
      json: async () => cloudDocument(String(input))
    }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new CachedCloudObservationProvider("", manifest, 2);
    await provider.load(0.5, 0.5);

    const replacement = cloudManifest();
    replacement.revision = "cloud-regions-next";
    replacement.weather.regions = replacement.weather.regions.slice(0, 1);
    replacement.weather.regions[0].url = "/cloud/revision-next/c1.json";
    replacement.weather.regions[0].validTime = "2026-08-16T18:00:00Z";
    manifest.installDocument(replacement);
    await provider.load(0.5, 0.5);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain("revision-next");
    expect(provider.telemetry.residentRegionCount).toBe(1);
  });
});

function cloudManifest(): LiveEnvironmentManifestDocument {
  const regions = [0, 0.8, 1.8].map((west, index) => ({
    id: `c${index + 1}`,
    bbox: [west, 0, west + 1.2, 1] as const,
    provider: "NOAA",
    satellite: index === 2 ? "GOES-18" : "GOES-19",
    product: "ABI-L2 physical cloud composite",
    validTime: "2026-08-16T17:50:00Z",
    updateTime: "2026-08-16T18:00:00Z",
    resolutionDegrees: 0.5,
    url: `/cloud/c${index + 1}.json`,
    confidence: 0.9,
    physicalFields: ["cloud-mask", "cloud-top-height"]
  }));
  return {
    schemaVersion: 1,
    revision: "cloud-regions",
    generatedAt: "2026-08-16T18:00:00Z",
    weather: { regions },
    ocean: { regions: [] }
  };
}

function cloudDocument(url: string) {
  return {
    schemaVersion: 1 as const,
    provider: "",
    observedAt: "2026-08-16T17:50:00Z",
    generatedAt: "2026-08-16T18:00:00Z",
    coverage: [0, 0, 4, 1] as const,
    gridStepDegrees: 0.5,
    products: { mask: { product: "ABI-L2-ACMF" } },
    cells: [
      {
        latitude: 0.5,
        longitude: url.includes("c3") ? 2.4 : url.includes("c2") ? 1 : 0.5,
        observedAt: "2026-08-16T17:50:00Z",
        lowCoverage: 0.4,
        midCoverage: 0.2,
        highCoverage: 0.1,
        confidence: 0.9,
        source: "noaa-abi-l2"
      }
    ]
  };
}
