import { describe, expect, it } from "vitest";
import {
  MAX_BUILDING_IDENTITIES_PER_ADMISSION,
  splitBuildingAdmissions
} from "../../src/cesium/SemanticCivilizationSystem";
import type { BuildingGraphTile, SemanticBuilding } from "../../src/world/buildings";

function building(index: number, partCount: number): SemanticBuilding {
  return {
    id: `building-${index}`,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: -74, latitude: 40.7 },
            { longitude: -73.9999, latitude: 40.7 },
            { longitude: -73.9999, latitude: 40.7001 },
            { longitude: -74, latitude: 40.7 }
          ]
        }
      ]
    },
    sources: [{ dataset: "OpenStreetMap", recordId: `w${index}` }],
    archetype: "residential",
    semanticConfidence: 1,
    parts: Array.from({ length: partCount }, (_, partIndex) => ({
      id: `building-${index}:part-${partIndex}`,
      buildingId: `building-${index}`,
      footprint: {
        type: "Polygon" as const,
        polygons: [
          {
            outer: [
              { longitude: -74, latitude: 40.7 },
              { longitude: -73.9999, latitude: 40.7 },
              { longitude: -73.9999, latitude: 40.7001 },
              { longitude: -74, latitude: 40.7 }
            ]
          }
        ]
      },
      sources: [{ dataset: "OpenStreetMap", recordId: `w${index}` }]
    }))
  };
}

describe("building render batching", () => {
  it("batches by expanded parent and part identities", () => {
    const buildings = Array.from({ length: 7_000 }, (_, index) => building(index, index % 3));
    const tile: BuildingGraphTile = { buildings, parts: [] };
    const jobs = splitBuildingAdmissions("14/4824/6158", tile, 0);

    expect(jobs.length).toBeGreaterThan(1);
    expect(
      jobs.every(
        (job) =>
          job.feature.buildings.reduce(
            (sum, candidate) => sum + Math.max(1, candidate.parts?.length ?? 0),
            0
          ) <= MAX_BUILDING_IDENTITIES_PER_ADMISSION
      )
    ).toBe(true);
    expect(jobs.flatMap((job) => job.feature.buildings.map((candidate) => candidate.id))).toEqual(
      buildings.map((candidate) => candidate.id)
    );
  });
});
