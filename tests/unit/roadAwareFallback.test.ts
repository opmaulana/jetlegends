import { describe, expect, it } from "vitest";
import { roadAwareFallbackBuildings } from "../../src/world/buildings";
import type { RoadGraphTile, RoadSegment } from "../../src/world/roads";

const road: RoadSegment = {
  id: "street",
  geometry: [
    { longitude: 0, latitude: 0 },
    { longitude: 0.01, latitude: 0 }
  ],
  roadClass: "residential",
  sourceIds: [{ dataset: "Overture" }],
  connectorRefs: [],
  widthConfidence: "inferred-class"
};
const tile: RoadGraphTile = { segments: [road], connectors: [] };

describe("road-aware synthetic fallback", () => {
  it("never duplicates a real-footprint district", () => {
    expect(
      roadAwareFallbackBuildings(tile, {
        populationDensity: 10_000,
        realBuildingCount: 1,
        placementAllowed: () => true
      })
    ).toEqual([]);
  });

  it("is deterministic, street-aligned and obeys the combined exclusion mask", () => {
    const context = {
      populationDensity: 5_000,
      realBuildingCount: 0,
      placementAllowed: () => true
    };
    const first = roadAwareFallbackBuildings(tile, context);
    expect(first.length).toBeGreaterThan(0);
    expect(roadAwareFallbackBuildings(tile, context)).toEqual(first);
    expect(roadAwareFallbackBuildings(tile, { ...context, placementAllowed: () => false })).toEqual(
      []
    );
  });

  it("does not place frontage beside motorways, tracks or paths", () => {
    for (const roadClass of ["motorway", "track", "path"] as const) {
      expect(
        roadAwareFallbackBuildings(
          { ...tile, segments: [{ ...road, roadClass }] },
          {
            populationDensity: 5_000,
            realBuildingCount: 0,
            placementAllowed: () => true
          }
        )
      ).toEqual([]);
    }
  });
});
