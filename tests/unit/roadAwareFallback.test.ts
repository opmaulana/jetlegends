import { describe, expect, it } from "vitest";
import {
  footprintClearsRoadGraph,
  roadAwareFallbackBuildings,
  roadExclusionHalfWidth
} from "../../src/world/buildings";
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
    expect(
      first.every((building) =>
        building.footprint.polygons.every((polygon) =>
          footprintClearsRoadGraph(polygon.outer, tile)
        )
      )
    ).toBe(true);
  });

  it("rejects a footprint whose edge enters the pavement corridor even when its center is safe", () => {
    expect(roadExclusionHalfWidth(road)).toBeGreaterThan(3);
    expect(
      footprintClearsRoadGraph(
        [
          { longitude: 0.004, latitude: 0.0002 },
          { longitude: 0.006, latitude: 0.0002 },
          { longitude: 0.006, latitude: -0.00001 },
          { longitude: 0.004, latitude: -0.00001 },
          { longitude: 0.004, latitude: 0.0002 }
        ],
        tile
      )
    ).toBe(false);
  });

  it("fills only local gaps when real footprint geometry is available", () => {
    const known = {
      id: "known",
      footprint: {
        type: "Polygon" as const,
        polygons: [
          {
            outer: [
              { longitude: 0.001, latitude: 0.0001 },
              { longitude: 0.003, latitude: 0.0001 },
              { longitude: 0.003, latitude: -0.0001 },
              { longitude: 0.001, latitude: -0.0001 },
              { longitude: 0.001, latitude: 0.0001 }
            ]
          }
        ]
      },
      sources: [{ dataset: "Overture" }],
      archetype: "residential" as const,
      semanticConfidence: 1
    };
    const generated = roadAwareFallbackBuildings(tile, {
      populationDensity: 5_000,
      realBuildingCount: 1,
      realBuildings: [known],
      placementAllowed: () => true
    });
    const before = JSON.stringify(known);
    expect(generated.length).toBeGreaterThan(0);
    expect(
      roadAwareFallbackBuildings(tile, {
        populationDensity: 5_000,
        realBuildingCount: 1,
        realBuildings: [known],
        placementAllowed: () => true
      })
    ).toEqual(generated);
    expect(generated.every((building) => building.id.startsWith("jl:fallback:street:"))).toBe(true);
    expect(JSON.stringify(known)).toBe(before);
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
