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

  it("keeps compiled-basic admissions parent-only while preserving source objects", () => {
    const buildings = Array.from({ length: 7_501 }, (_, index) => building(index, 3));
    const tile: BuildingGraphTile = {
      buildings,
      parts: buildings.flatMap((candidate) => candidate.parts ?? []),
      compiledUrban: { compilerVersion: "u1", mode: "compiled-basic" }
    };
    const jobs = splitBuildingAdmissions("14/4824/6158", tile, 0, false);

    expect(jobs).toHaveLength(2);
    expect(jobs[0].feature.buildings).toHaveLength(MAX_BUILDING_IDENTITIES_PER_ADMISSION);
    expect(jobs[1].feature.buildings).toHaveLength(1);
    expect(jobs.every((job) => job.feature.parts.length === 0)).toBe(true);
    expect(jobs.every((job) => job.feature.compiledUrban?.compilerVersion === "u1")).toBe(true);
    expect(jobs[0].feature.buildings[0]).toBe(buildings[0]);
    expect(jobs[0].feature.buildings[0].parts).toHaveLength(3);
  });
});
