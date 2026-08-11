import { describe, expect, it } from "vitest";
import {
  AIRPORT_LIGHT_PROFILES,
  RUNWAY_SURFACE_LIGHT_OFFSET_METERS,
  runwayFixtureAnchor,
  runwayLightFixtureCount
} from "../../src/cesium/CesiumAirportLayer";
import type { CatalogRunway } from "../../src/data/AirportCatalog";

const runway: CatalogRunway = {
  id: "04/22",
  lengthM: 3_000,
  widthM: 45,
  surface: "asphalt",
  lighted: true,
  heading: 40,
  leLat: 40.63,
  leLon: -73.79,
  heLat: 40.65,
  heLon: -73.77,
  leElevationM: 4,
  heElevationM: 4
};

describe("airport lighting authority", () => {
  it("creates one deterministic fixture plan only for declared lighted runways", () => {
    const count = runwayLightFixtureCount(runway);
    expect(count).toBeGreaterThan(100);
    expect(runwayLightFixtureCount(runway)).toBe(count);
    expect(runwayLightFixtureCount({ ...runway, lighted: false })).toBe(0);
  });

  it("anchors surface fixtures to the same flat or sloped runway authority", () => {
    const flat = runwayFixtureAnchor(runway, 0.5, { leHeight: -28, heHeight: -28 });
    expect(flat.surfaceHeightMeters).toBe(-28);
    expect(flat.verticalDeltaMeters).toBeCloseTo(RUNWAY_SURFACE_LIGHT_OFFSET_METERS, 8);

    const sloped = runwayFixtureAnchor(runway, 0.25, { leHeight: 100, heHeight: 112 });
    expect(sloped.surfaceHeightMeters).toBe(103);
    expect(sloped.fixtureHeightMeters).toBeCloseTo(
      103 + RUNWAY_SURFACE_LIGHT_OFFSET_METERS,
      8
    );
  });

  it("keeps white, threshold green, and runway-end red profiles semantically distinct", () => {
    const edge = AIRPORT_LIGHT_PROFILES.edge;
    const threshold = AIRPORT_LIGHT_PROFILES.threshold;
    const end = AIRPORT_LIGHT_PROFILES["runway-end"];
    expect(threshold.color.green).toBeGreaterThan(threshold.color.red);
    expect(end.color.red).toBeGreaterThan(end.color.green);
    expect(edge.pixelSize).toBeLessThan(threshold.pixelSize);
    expect(edge.pixelSize).toBeLessThan(end.pixelSize);
  });
});
