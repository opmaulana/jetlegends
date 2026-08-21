import { describe, expect, it } from "vitest";

import {
  fallbackQueryStats,
  resetFallbackQueryStats,
  roadAwareFallbackBuildings,
  type GeoBounds
} from "../../src/world/buildings/RoadAwareBuildingFallback";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingSemantics";
import type { RoadGraphTile } from "../../src/world/roads/RoadGraph";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function roadTile(segmentCount: number, roadClass: string, seed = 7): RoadGraphTile {
  const random = seeded(seed);
  const segments = [];
  for (let index = 0; index < segmentCount; index += 1) {
    const baseLatitude = 51.47 + index * 0.0015;
    const baseLongitude = -0.45 + index * 0.0011;
    segments.push({
      id: `seg-${index}`,
      roadClass,
      connectorRefs: [],
      levelRules: [],
      geometry: [
        { latitude: baseLatitude, longitude: baseLongitude },
        {
          latitude: baseLatitude + 0.004 + random() * 0.001,
          longitude: baseLongitude + 0.003 + random() * 0.001
        }
      ]
    });
  }
  return { segments, connectors: [] } as unknown as RoadGraphTile;
}

function realBuilding(
  id: string,
  latitude: number,
  longitude: number,
  height = 0.00012,
  width = height
): SemanticBuilding {
  return {
    id,
    archetype: "residential",
    sources: [],
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { latitude, longitude },
            { latitude: latitude + height, longitude },
            { latitude: latitude + height, longitude: longitude + width },
            { latitude, longitude: longitude + width },
            { latitude, longitude }
          ]
        }
      ]
    }
  } as unknown as SemanticBuilding;
}

function population(count: number, seed = 11): SemanticBuilding[] {
  const random = seeded(seed);
  const out: SemanticBuilding[] = [];
  for (let index = 0; index < count; index += 1) {
    out.push(realBuilding(`real-${index}`, 51.468 + random() * 0.03, -0.452 + random() * 0.03));
  }
  return out;
}

/** Complete bbox-overlap query, the contract the runtime index must satisfy. */
function referenceQuery(buildings: readonly SemanticBuilding[]) {
  return (bounds: GeoBounds): readonly SemanticBuilding[] =>
    buildings.filter((building) => {
      let minLatitude = Infinity;
      let maxLatitude = -Infinity;
      let minLongitude = Infinity;
      let maxLongitude = -Infinity;
      for (const polygon of building.footprint.polygons) {
        for (const point of polygon.outer) {
          minLatitude = Math.min(minLatitude, point.latitude);
          maxLatitude = Math.max(maxLatitude, point.latitude);
          minLongitude = Math.min(minLongitude, point.longitude);
          maxLongitude = Math.max(maxLongitude, point.longitude);
        }
      }
      return (
        minLatitude <= bounds.maxLatitude &&
        maxLatitude >= bounds.minLatitude &&
        minLongitude <= bounds.maxLongitude &&
        maxLongitude >= bounds.minLongitude
      );
    });
}

const BASE = {
  populationDensity: 4_000,
  maximumBuildings: 96,
  placementAllowed: () => true
};

/** OLD: linear scan over the whole authoritative array. */
function oldPath(tile: RoadGraphTile, buildings: readonly SemanticBuilding[]) {
  return roadAwareFallbackBuildings(tile, {
    ...BASE,
    realBuildingCount: buildings.length,
    realBuildings: buildings
  } as never);
}

/** NEW: candidate-local query. */
function newPath(tile: RoadGraphTile, buildings: readonly SemanticBuilding[]) {
  return roadAwareFallbackBuildings(tile, {
    ...BASE,
    realBuildingCount: buildings.length,
    queryRealBuildings: referenceQuery(buildings)
  } as never);
}

function signature(buildings: readonly SemanticBuilding[]) {
  return buildings.map((b) => ({
    id: b.id,
    archetype: b.archetype,
    numFloors: b.numFloors,
    facadeMaterial: (b as { facadeMaterial?: string }).facadeMaterial,
    roof: (b as { roof?: unknown }).roof,
    outer: b.footprint.polygons[0].outer.map(
      (p) => `${p.latitude.toFixed(12)},${p.longitude.toFixed(12)}`
    )
  }));
}

describe("generated obstacle query equivalence with the linear scan", () => {
  const cases: [string, SemanticBuilding[]][] = [
    ["zero authoritative buildings", []],
    ["sparse population", population(50)],
    ["dense population", population(4_000)],
    ["very dense population", population(20_000, 23)]
  ];

  for (const [name, buildings] of cases) {
    it(`produces identical output for ${name}`, () => {
      const tile = roadTile(8, "residential");
      expect(signature(newPath(tile, buildings))).toEqual(signature(oldPath(tile, buildings)));
    });
  }

  it("is identical across every road class", () => {
    const buildings = population(2_000);
    for (const roadClass of ["primary", "secondary", "tertiary", "service", "residential"]) {
      const tile = roadTile(6, roadClass);
      expect(signature(newPath(tile, buildings))).toEqual(signature(oldPath(tile, buildings)));
    }
  });

  it("is identical when a large footprint spans many obstacle cells", () => {
    const tile = roadTile(6, "residential");
    // A single footprint far larger than one 0.002-degree cell, whose first
    // vertex sits well away from the corridor the candidates occupy. A
    // first-point index would file it in the wrong cell and miss the overlap.
    const sprawling = realBuilding("sprawl", 51.4, -0.5, 0.12, 0.12);
    const buildings = [sprawling, ...population(500)];
    expect(signature(newPath(tile, buildings))).toEqual(signature(oldPath(tile, buildings)));
  });

  it("is identical for footprints sitting exactly on a cell boundary", () => {
    const tile = roadTile(6, "residential");
    const onEdge = [
      realBuilding("edge-a", 51.47, -0.45, 0.0005, 0.0005),
      realBuilding("edge-b", 51.472, -0.448, 0.0005, 0.0005),
      realBuilding("edge-c", 51.474, -0.446, 0.0005, 0.0005)
    ];
    const buildings = [...onEdge, ...population(300)];
    expect(signature(newPath(tile, buildings))).toEqual(signature(oldPath(tile, buildings)));
  });

  it("is unaffected by the order of the authoritative population", () => {
    const tile = roadTile(6, "residential");
    const buildings = population(1_500);
    expect(signature(newPath(tile, [...buildings].reverse()))).toEqual(
      signature(newPath(tile, buildings))
    );
  });

  it("examines dramatically fewer obstacle candidates than the population", () => {
    const tile = roadTile(8, "residential");
    const buildings = population(20_000, 23);
    resetFallbackQueryStats();
    newPath(tile, buildings);
    const { placementCandidatesChecked, obstacleQueryCalls, obstacleCandidatesReturned } =
      fallbackQueryStats;
    expect(obstacleQueryCalls).toBeGreaterThan(0);
    const perQuery = obstacleCandidatesReturned / obstacleQueryCalls;
    // The linear path examined the entire population per candidate.
    expect(perQuery).toBeLessThan(buildings.length / 100);
    expect(placementCandidatesChecked).toBeGreaterThan(0);
  });
});
