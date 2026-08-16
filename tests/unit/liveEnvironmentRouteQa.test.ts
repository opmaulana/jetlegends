import { describe, expect, it } from "vitest";
import { LiveEnvironmentManifestIndex } from "../../src/world/live/LiveEnvironmentManifest";
import {
  auditLiveEnvironmentRoute,
  PHASE_44_CERTIFICATION_ROUTE
} from "../../src/world/live/LiveEnvironmentRouteQa";

describe("long-range live-environment certification route", () => {
  it("reports deterministic cache authority and honest fallback without unbounded overlap", () => {
    const index = new LiveEnvironmentManifestIndex({
      schemaVersion: 1,
      revision: "route-test",
      generatedAt: "2026-08-16T18:00:00Z",
      weather: {
        regions: [weather("goes19", [-130, 5, -20, 65]), weather("eumetsat", [-65, -60, 65, 70])]
      },
      ocean: {
        regions: [ocean("atlantic", [-80, 25, -42, 55]), ocean("med", [-8, 29, 38, 47])]
      }
    });

    const result = auditLiveEnvironmentRoute(index);

    expect(result.revision).toBe("route-test");
    expect(result.route).toHaveLength(PHASE_44_CERTIFICATION_ROUTE.length);
    expect(result.route.find((point) => point.name === "New York")?.weatherMode).toBe(
      "physical-cache"
    );
    expect(result.route.find((point) => point.name === "Singapore")?.weatherMode).toBe(
      "nwp-fallback"
    );
    expect(result.route.find((point) => point.name === "North Atlantic")?.oceanMode).toBe(
      "regional-cache"
    );
    expect(result.bounded).toBe(true);
  });
});

function weather(id: string, bbox: readonly [number, number, number, number]) {
  return {
    id,
    bbox,
    provider: "physical-provider",
    satellite: id,
    product: "physical L2",
    validTime: "2026-08-16T17:50:00Z",
    updateTime: "2026-08-16T18:00:00Z",
    resolutionDegrees: 0.5,
    url: `/weather/${id}.json`,
    confidence: 0.9,
    physicalFields: ["cloud-mask", "cloud-top-height"]
  };
}

function ocean(id: string, bbox: readonly [number, number, number, number]) {
  return {
    id,
    bbox,
    provider: "Copernicus Marine Service",
    url: `/ocean/${id}.json`,
    confidence: 0.9,
    waves: { dataset: "waves", validTime: "2026-08-16T15:00:00Z", url: `/ocean/${id}.json` }
  };
}
