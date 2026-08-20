import { describe, expect, it } from "vitest";

import { roadAwareFallbackBuildings } from "../../src/world/buildings/RoadAwareBuildingFallback";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingSemantics";
import type { RoadGraphTile } from "../../src/world/roads/RoadGraph";

/** Deterministic pseudo-random so fixtures stay stable across runs. */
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

function realBuilding(id: string, latitude: number, longitude: number, size = 0.00012) {
  return {
    id,
    archetype: "residential",
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { latitude, longitude },
            { latitude: latitude + size, longitude },
            { latitude: latitude + size, longitude: longitude + size },
            { latitude, longitude: longitude + size },
            { latitude, longitude }
          ]
        }
      ]
    },
    sources: []
  } as unknown as SemanticBuilding;
}

/** Real buildings blanketing the same corridor the road segments occupy. */
function denseEnvironment(count: number, seed = 11): SemanticBuilding[] {
  const random = seeded(seed);
  const buildings: SemanticBuilding[] = [];
  for (let index = 0; index < count; index += 1) {
    buildings.push(
      realBuilding(
        `real-${index}`,
        51.468 + random() * 0.03,
        -0.452 + random() * 0.03
      )
    );
  }
  return buildings;
}

function generate(
  tile: RoadGraphTile,
  realBuildings: readonly SemanticBuilding[],
  overrides: Record<string, unknown> = {}
) {
  return roadAwareFallbackBuildings(tile, {
    populationDensity: 4_000,
    realBuildingCount: realBuildings.length,
    realBuildings,
    maximumBuildings: 96,
    placementAllowed: () => true,
    ...overrides
  } as never);
}

function signature(buildings: readonly SemanticBuilding[]) {
  return buildings.map((building) => ({
    id: building.id,
    archetype: building.archetype,
    numFloors: building.numFloors,
    outer: building.footprint.polygons[0].outer.map(
      (point) => `${point.latitude.toFixed(9)},${point.longitude.toFixed(9)}`
    )
  }));
}

describe("road-aware fallback generator", () => {
  it("produces no buildings when a real population exists without geometry", () => {
    const tile = roadTile(4, "residential");
    expect(
      roadAwareFallbackBuildings(tile, {
        populationDensity: 4_000,
        realBuildingCount: 500,
        maximumBuildings: 96,
        placementAllowed: () => true
      } as never)
    ).toEqual([]);
  });

  it("produces no buildings below the density floor", () => {
    const tile = roadTile(4, "residential");
    expect(generate(tile, [], { populationDensity: 10 })).toEqual([]);
  });

  it("is deterministic across repeated calls", () => {
    const tile = roadTile(6, "residential");
    const environment = denseEnvironment(400);
    expect(signature(generate(tile, environment))).toEqual(
      signature(generate(tile, environment))
    );
  });

  it("is unaffected by the ordering of the authoritative population", () => {
    const tile = roadTile(6, "residential");
    const environment = denseEnvironment(400);
    const reversed = [...environment].reverse();
    expect(signature(generate(tile, reversed))).toEqual(
      signature(generate(tile, environment))
    );
  });

  it("still rejects candidates that overlap an authoritative footprint", () => {
    const tile = roadTile(3, "residential");
    const empty = generate(tile, []);
    expect(empty.length).toBeGreaterThan(0);
    // Blanket the corridor densely enough that every candidate collides.
    const blanket: SemanticBuilding[] = [];
    for (let latIndex = 0; latIndex < 120; latIndex += 1) {
      for (let lonIndex = 0; lonIndex < 120; lonIndex += 1) {
        blanket.push(
          realBuilding(
            `blanket-${latIndex}-${lonIndex}`,
            51.468 + latIndex * 0.0004,
            -0.452 + lonIndex * 0.0004,
            0.0004
          )
        );
      }
    }
    expect(generate(tile, blanket).length).toBeLessThan(empty.length);
  });

  it("honours the maximumBuildings cap", () => {
    const tile = roadTile(20, "residential");
    expect(generate(tile, [], { maximumBuildings: 16 }).length).toBeLessThanOrEqual(16);
    expect(generate(tile, [], { maximumBuildings: 0 })).toEqual([]);
  });

  it("does not mutate the authoritative population", () => {
    const tile = roadTile(5, "residential");
    const environment = denseEnvironment(200);
    const before = environment.map((building) => building.id);
    generate(tile, environment);
    expect(environment.map((building) => building.id)).toEqual(before);
  });

  for (const roadClass of ["primary", "secondary", "tertiary", "service", "residential"]) {
    it(`produces stable output for ${roadClass} corridors`, () => {
      const tile = roadTile(5, roadClass);
      const environment = denseEnvironment(300);
      expect(signature(generate(tile, environment))).toEqual(
        signature(generate(tile, environment))
      );
    });
  }
});
