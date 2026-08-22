import { describe, expect, it } from "vitest";

import { BuildingSpatialIndex } from "../../src/world/buildings/BuildingSpatialIndex";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingGraph";

/**
 * The fallback population query returns a count, but built and de-duplicated a
 * full identity array to get it - up to ~201,000 buildings for one road tile.
 * The aggregate query sums cardinalities for cells wholly inside the bounds and
 * keeps the exact predicate on boundary cells. These tests pin it to the old
 * result exactly, including the +/-1 guard cells.
 */
interface Bounds {
  minLongitude: number;
  maxLongitude: number;
  minLatitude: number;
  maxLatitude: number;
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function building(id: string, lat: number, lon: number, size = 0.0003): SemanticBuilding {
  return {
    id,
    archetype: "residential",
    sources: [],
    semanticConfidence: 0.9,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { latitude: lat, longitude: lon },
            { latitude: lat + size, longitude: lon },
            { latitude: lat + size, longitude: lon + size },
            { latitude: lat, longitude: lon + size },
            { latitude: lat, longitude: lon }
          ]
        }
      ]
    }
  } as unknown as SemanticBuilding;
}

/** Exactly the production predicate. */
function buildingIntersectsBounds(b: SemanticBuilding, bounds: Bounds): boolean {
  return b.footprint.polygons.some((polygon) =>
    polygon.outer.some(
      (p) =>
        p.longitude >= bounds.minLongitude &&
        p.longitude <= bounds.maxLongitude &&
        p.latitude >= bounds.minLatitude &&
        p.latitude <= bounds.maxLatitude
    )
  );
}

/** ORACLE: the original object-materializing query, verbatim. */
function referenceCount(index: BuildingSpatialIndex, bounds: Bounds): number {
  const result = new Map<string, SemanticBuilding>();
  for (
    let x = Math.floor(bounds.minLongitude * 100) - 1;
    x <= Math.floor(bounds.maxLongitude * 100) + 1;
    x += 1
  ) {
    for (
      let y = Math.floor(bounds.minLatitude * 100) - 1;
      y <= Math.floor(bounds.maxLatitude * 100) + 1;
      y += 1
    ) {
      for (const b of index.localityBucket(`${x}:${y}`)) {
        if (buildingIntersectsBounds(b, bounds)) result.set(b.id, b);
      }
    }
  }
  return [...result.values()].length;
}

/** CANDIDATE: mirrors the production aggregate algorithm. */
function aggregateCount(
  index: BuildingSpatialIndex,
  bounds: Bounds
): { total: number; interiorCells: number; boundaryCells: number; inspected: number } {
  const EPSILON = 1e-9;
  let total = 0;
  let interiorCells = 0;
  let boundaryCells = 0;
  let inspected = 0;
  const maxX = Math.floor(bounds.maxLongitude * 100) + 1;
  const maxY = Math.floor(bounds.maxLatitude * 100) + 1;
  for (let x = Math.floor(bounds.minLongitude * 100) - 1; x <= maxX; x += 1) {
    const cellMinLongitude = x / 100;
    const cellMaxLongitude = (x + 1) / 100;
    const longitudeInterior =
      cellMinLongitude - EPSILON >= bounds.minLongitude &&
      cellMaxLongitude + EPSILON <= bounds.maxLongitude;
    for (let y = Math.floor(bounds.minLatitude * 100) - 1; y <= maxY; y += 1) {
      const cell = `${x}:${y}`;
      const size = index.localityBucketSize(cell);
      if (size === 0) continue;
      const cellMinLatitude = y / 100;
      const cellMaxLatitude = (y + 1) / 100;
      const interior =
        longitudeInterior &&
        cellMinLatitude - EPSILON >= bounds.minLatitude &&
        cellMaxLatitude + EPSILON <= bounds.maxLatitude;
      if (interior) {
        interiorCells += 1;
        total += size;
        continue;
      }
      boundaryCells += 1;
      for (const b of index.localityBucket(cell)) {
        inspected += 1;
        if (buildingIntersectsBounds(b, bounds)) total += 1;
      }
    }
  }
  return { total, interiorCells, boundaryCells, inspected };
}

function indexOf(buildings: SemanticBuilding[]): BuildingSpatialIndex {
  const index = new BuildingSpatialIndex();
  index.applyMutation({ ops: buildings.map((b) => ({ kind: "add" as const, building: b })) });
  return index;
}

function expectExact(index: BuildingSpatialIndex, bounds: Bounds): void {
  expect(aggregateCount(index, bounds).total).toBe(referenceCount(index, bounds));
}

describe("aggregate fallback count equals the object query exactly", () => {
  it("handles an empty index", () => {
    expectExact(indexOf([]), {
      minLongitude: -0.5,
      maxLongitude: -0.4,
      minLatitude: 51.4,
      maxLatitude: 51.5
    });
  });

  it("handles a single building", () => {
    const index = indexOf([building("a", 51.47, -0.45)]);
    expectExact(index, {
      minLongitude: -0.46,
      maxLongitude: -0.44,
      minLatitude: 51.46,
      maxLatitude: 51.48
    });
  });

  // §2: the invariant the interior aggregation rests on.
  it("counts every building of a fully interior cell without inspecting any", () => {
    const buildings: SemanticBuilding[] = [];
    for (let i = 0; i < 40; i += 1) buildings.push(building(`i-${i}`, 51.475, -0.455 + i * 1e-5));
    const index = indexOf(buildings);
    // Bounds strictly containing the whole cell -0.46..-0.45 / 51.47..51.48.
    const bounds = {
      minLongitude: -0.47,
      maxLongitude: -0.44,
      minLatitude: 51.46,
      maxLatitude: 51.49
    };
    const result = aggregateCount(index, bounds);
    expect(result.total).toBe(referenceCount(index, bounds));
    expect(result.interiorCells).toBeGreaterThan(0);
    expect(result.inspected).toBe(0);
  });

  it("keeps the exact predicate on a boundary cell", () => {
    // A building whose first vertex is inside the cell but outside the bounds.
    const index = indexOf([building("edge", 51.4709, -0.4509, 0.0002)]);
    const bounds = {
      minLongitude: -0.4505,
      maxLongitude: -0.4495,
      minLatitude: 51.4705,
      maxLatitude: 51.4715
    };
    const result = aggregateCount(index, bounds);
    expect(result.total).toBe(referenceCount(index, bounds));
    expect(result.boundaryCells).toBeGreaterThan(0);
  });

  it("matches for a query aligned exactly to cell boundaries", () => {
    const buildings: SemanticBuilding[] = [];
    for (let i = 0; i < 30; i += 1) buildings.push(building(`b-${i}`, 51.47 + i * 1e-4, -0.45));
    const index = indexOf(buildings);
    expectExact(index, {
      minLongitude: -0.45,
      maxLongitude: -0.44,
      minLatitude: 51.47,
      maxLatitude: 51.48
    });
  });

  it("matches for negative and mixed-sign coordinates", () => {
    const index = indexOf([
      building("n1", -33.87, 151.21),
      building("n2", -33.86, 151.22),
      building("n3", 0.0005, -0.0005)
    ]);
    for (const bounds of [
      { minLongitude: 151.2, maxLongitude: 151.23, minLatitude: -33.88, maxLatitude: -33.85 },
      { minLongitude: -0.01, maxLongitude: 0.01, minLatitude: -0.01, maxLatitude: 0.01 }
    ]) {
      expectExact(index, bounds);
    }
  });

  it("matches across activation, replacement and removal", () => {
    const index = new BuildingSpatialIndex();
    const bounds = {
      minLongitude: -0.47,
      maxLongitude: -0.43,
      minLatitude: 51.45,
      maxLatitude: 51.49
    };
    const a = building("x", 51.47, -0.45);
    index.applyMutation({ ops: [{ kind: "add", building: a }] });
    expectExact(index, bounds);

    const replacement = building("x", 51.48, -0.44);
    index.applyMutation({ ops: [{ kind: "add", building: replacement }] });
    expectExact(index, bounds);

    index.applyMutation({ ops: [{ kind: "remove", building: replacement }] });
    expectExact(index, bounds);
  });

  // §5: aggregation is only valid if no building occupies two coarse cells.
  it("keeps every building in exactly one coarse cell", () => {
    const random = seeded(7);
    const buildings: SemanticBuilding[] = [];
    for (let i = 0; i < 500; i += 1) {
      buildings.push(
        building(`u-${i}`, 51.4 + random() * 0.2, -0.5 + random() * 0.3, 0.004)
      );
    }
    const index = indexOf(buildings);
    expect(index.eachBuildingInExactlyOneLocalityCell()).toBe(true);
  });

  it("matches across 1,200 randomized queries on randomized populations", () => {
    const random = seeded(20240607);
    let compared = 0;
    let sawInterior = 0;
    let sawBoundary = 0;
    for (let round = 0; round < 12; round += 1) {
      const buildings: SemanticBuilding[] = [];
      const count = 200 + Math.floor(random() * 400);
      for (let i = 0; i < count; i += 1) {
        buildings.push(
          building(
            `r-${round}-${i}`,
            51.3 + random() * 0.4,
            -0.6 + random() * 0.5,
            0.00005 + random() * 0.003
          )
        );
      }
      const index = indexOf(buildings);
      for (let probe = 0; probe < 100; probe += 1) {
        const minLongitude = -0.62 + random() * 0.5;
        const minLatitude = 51.28 + random() * 0.4;
        const bounds = {
          minLongitude,
          minLatitude,
          maxLongitude: minLongitude + 0.001 + random() * 0.08,
          maxLatitude: minLatitude + 0.001 + random() * 0.08
        };
        const result = aggregateCount(index, bounds);
        expect(result.total).toBe(referenceCount(index, bounds));
        if (result.interiorCells > 0) sawInterior += 1;
        if (result.boundaryCells > 0) sawBoundary += 1;
        compared += 1;
      }
    }
    expect(compared).toBe(1200);
    // Both code paths must actually have been exercised.
    expect(sawInterior).toBeGreaterThan(0);
    expect(sawBoundary).toBeGreaterThan(0);
  });

  /**
   * The saving is structural: interior population is aggregated from bucket
   * cardinalities while only the boundary ring is inspected per building. The
   * ratio therefore depends on query area versus the one-cell guard ring, so
   * this asserts the relationship rather than a flattering constant - with a
   * small query the ring is most of the area and there is little to gain.
   */
  it("aggregates interior population instead of inspecting it", () => {
    const random = seeded(31337);
    const buildings: SemanticBuilding[] = [];
    for (let i = 0; i < 20000; i += 1) {
      buildings.push(building(`d-${i}`, 51.30 + random() * 0.30, -0.60 + random() * 0.30));
    }
    const index = indexOf(buildings);
    const bounds = {
      minLongitude: -0.58,
      maxLongitude: -0.32,
      minLatitude: 51.32,
      maxLatitude: 51.58
    };
    const result = aggregateCount(index, bounds);
    expect(result.total).toBe(referenceCount(index, bounds));
    // Interior cells dominate a large query, and none of their buildings are
    // touched individually.
    expect(result.interiorCells).toBeGreaterThan(result.boundaryCells);
    expect(result.total - result.inspected).toBeGreaterThan(result.inspected);
  });
});
