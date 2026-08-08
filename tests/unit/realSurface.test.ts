import { describe, expect, it } from "vitest";
import {
  surfaceImageryZoom,
  surfaceTileUrl,
  surfaceUvForLatLon
} from "../../src/world/RealSurfaceProvider";

describe("real surface imagery mapping", () => {
  it("builds the EOX WMTS z/y/x path correctly", () => {
    const template = "https://example.test/{z}/{y}/{x}.jpg";
    expect(surfaceTileUrl(template, 12, 2190, 1473)).toBe(
      "https://example.test/12/1473/2190.jpg"
    );
  });

  it("requests one imagery level beyond geometry and respects the source cap", () => {
    expect(surfaceImageryZoom(7)).toBe(8);
    expect(surfaceImageryZoom(12)).toBe(13);
    expect(surfaceImageryZoom(13)).toBe(14);
    expect(surfaceImageryZoom(14)).toBe(14);
  });

  it("maps geographic corners into Mercator-aware texture corners", () => {
    const bounds = { minLat: 40, maxLat: 50, minLon: 5, maxLon: 15 };
    expect(surfaceUvForLatLon(bounds, 50, 5)).toEqual({ u: 0, v: 1 });
    expect(surfaceUvForLatLon(bounds, 40, 15)).toEqual({ u: 1, v: 0 });

    const middle = surfaceUvForLatLon(bounds, 45, 10);
    expect(middle.u).toBeCloseTo(0.5, 8);
    expect(middle.v).toBeGreaterThan(0);
    expect(middle.v).toBeLessThan(1);
  });
});
