import { describe, expect, it } from "vitest";

import {
  BuildingSpatialIndex,
  obstacleCellsFor,
  spatialCellKey
} from "../../src/world/buildings/BuildingSpatialIndex";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingGraph";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function building(id: string, lat: number, lon: number, h = 0.0004, w = 0.0004): SemanticBuilding {
  return {
    id,
    archetype: "residential",
    sources: [],
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { latitude: lat, longitude: lon },
            { latitude: lat + h, longitude: lon },
            { latitude: lat + h, longitude: lon + w },
            { latitude: lat, longitude: lon + w },
            { latitude: lat, longitude: lon }
          ]
        }
      ]
    }
  } as unknown as SemanticBuilding;
}

function tile(prefix: string, count: number, seed: number): SemanticBuilding[] {
  const random = seeded(seed);
  return Array.from({ length: count }, (_, i) =>
    building(`${prefix}-${i}`, 51.46 + random() * 0.04, -0.48 + random() * 0.06)
  );
}

/**
 * Brute-force oracle: the authoritative answer the previous full rebuild
 * produced, computed directly from the resident population with no index.
 */
function bruteLocality(all: SemanticBuilding[], cell: string): Set<string> {
  const out = new Set<string>();
  for (const b of all) if (spatialCellKey(b) === cell) out.add(b.id);
  return out;
}

function bruteObstacles(all: SemanticBuilding[], cell: string): Set<string> {
  const out = new Set<string>();
  for (const b of all) if (obstacleCellsFor(b).includes(cell)) out.add(b.id);
  return out;
}

function localityIds(index: BuildingSpatialIndex, cell: string): Set<string> {
  return new Set([...index.localityBucket(cell)].map((b) => b.id));
}

function obstacleIds(index: BuildingSpatialIndex, cell: string): Set<string> {
  return new Set([...(index.obstacleBucket(cell) ?? [])].map((b) => b.id));
}

/** Every cell either structure could possibly file these buildings under. */
function allCells(all: SemanticBuilding[]): { locality: string[]; obstacles: string[] } {
  const loc = new Set<string>();
  const obs = new Set<string>();
  for (const b of all) {
    const c = spatialCellKey(b);
    if (c) loc.add(c);
    for (const k of obstacleCellsFor(b)) obs.add(k);
  }
  return { locality: [...loc], obstacles: [...obs] };
}

function expectMatchesBruteForce(index: BuildingSpatialIndex, resident: SemanticBuilding[]): void {
  const cells = allCells(resident);
  for (const cell of cells.locality) {
    expect(localityIds(index, cell)).toEqual(bruteLocality(resident, cell));
  }
  for (const cell of cells.obstacles) {
    expect(obstacleIds(index, cell)).toEqual(bruteObstacles(resident, cell));
  }
  expect(index.indexedBuildingCount).toBe(new Set(resident.map((b) => b.id)).size);
}

describe("incremental building spatial index equals a full rescan", () => {
  it("matches brute force for an empty index", () => {
    const index = new BuildingSpatialIndex();
    expect(index.indexedBuildingCount).toBe(0);
    expect([...index.localityBucket("0:0")]).toEqual([]);
  });

  it("matches brute force for a single tile", () => {
    const index = new BuildingSpatialIndex();
    const a = tile("a", 60, 11);
    index.addTile("A", a);
    expectMatchesBruteForce(index, a);
  });

  it("matches brute force for overlapping tiles", () => {
    const index = new BuildingSpatialIndex();
    const a = tile("a", 80, 3);
    const b = tile("b", 80, 4);
    index.addTile("A", a);
    index.addTile("B", b);
    expectMatchesBruteForce(index, [...a, ...b]);
  });

  it("files a large footprint into every intersected obstacle bin", () => {
    const index = new BuildingSpatialIndex();
    // Far larger than one 0.002-degree cell, so it must occupy many bins.
    const sprawling = building("sprawl", 51.47, -0.45, 0.03, 0.03);
    index.addTile("S", [sprawling]);
    const cells = obstacleCellsFor(sprawling);
    expect(cells.length).toBeGreaterThan(100);
    for (const cell of cells) expect(obstacleIds(index, cell).has("sprawl")).toBe(true);
  });

  // The lifecycle sequence from the brief.
  it("removes exactly one tile's identities on deactivation", () => {
    const index = new BuildingSpatialIndex();
    const a = tile("a", 70, 21);
    const b = tile("b", 70, 22);
    index.addTile("A", a);
    index.addTile("B", b);
    expectMatchesBruteForce(index, [...a, ...b]);

    index.removeTile("A");
    expectMatchesBruteForce(index, b);

    index.addTile("A", a);
    expectMatchesBruteForce(index, [...a, ...b]);
  });

  it("does not grow from repeated activation of the same tile", () => {
    const index = new BuildingSpatialIndex();
    const a = tile("a", 50, 31);
    index.addTile("A", a);
    const after1 = index.indexedBuildingCount;
    index.addTile("A", a);
    index.addTile("A", a);
    expect(index.indexedBuildingCount).toBe(after1);
    expect(index.indexedTileCount).toBe(1);
    expectMatchesBruteForce(index, a);
  });

  it("tolerates repeated removal", () => {
    const index = new BuildingSpatialIndex();
    const a = tile("a", 40, 41);
    index.addTile("A", a);
    index.removeTile("A");
    index.removeTile("A");
    expect(index.indexedBuildingCount).toBe(0);
    expect(index.indexedTileCount).toBe(0);
  });

  it("handles tile replacement with different contents", () => {
    const index = new BuildingSpatialIndex();
    index.addTile("A", tile("a", 40, 51));
    const replacement = tile("r", 40, 52);
    index.addTile("A", replacement);
    expectMatchesBruteForce(index, replacement);
  });

  it("is independent of tile arrival order", () => {
    const a = tile("a", 60, 61);
    const b = tile("b", 60, 62);
    const c = tile("c", 60, 63);
    const forward = new BuildingSpatialIndex();
    forward.addTile("A", a);
    forward.addTile("B", b);
    forward.addTile("C", c);
    const reverse = new BuildingSpatialIndex();
    reverse.addTile("C", c);
    reverse.addTile("B", b);
    reverse.addTile("A", a);
    const cells = allCells([...a, ...b, ...c]);
    for (const cell of cells.locality) {
      expect(localityIds(reverse, cell)).toEqual(localityIds(forward, cell));
    }
    for (const cell of cells.obstacles) {
      expect(obstacleIds(reverse, cell)).toEqual(obstacleIds(forward, cell));
    }
  });

  it("equals a full rebuild after a long randomized lifecycle", () => {
    const index = new BuildingSpatialIndex();
    const random = seeded(999);
    const tiles = new Map<string, SemanticBuilding[]>();
    for (let i = 0; i < 12; i += 1) tiles.set(`T${i}`, tile(`t${i}`, 25 + i, 100 + i));
    const live = new Map<string, SemanticBuilding[]>();
    for (let step = 0; step < 200; step += 1) {
      const key = `T${Math.floor(random() * 12)}`;
      if (random() < 0.5) {
        index.addTile(key, tiles.get(key)!);
        live.set(key, tiles.get(key)!);
      } else {
        index.removeTile(key);
        live.delete(key);
      }
    }
    const resident = [...live.values()].flat();
    expectMatchesBruteForce(index, resident);

    // And a genuine full rebuild of the same residency must agree exactly.
    const rebuilt = new BuildingSpatialIndex();
    rebuilt.rebuildFrom([...live.entries()]);
    const cells = allCells(resident);
    for (const cell of cells.locality) {
      expect(localityIds(index, cell)).toEqual(localityIds(rebuilt, cell));
    }
    for (const cell of cells.obstacles) {
      expect(obstacleIds(index, cell)).toEqual(obstacleIds(rebuilt, cell));
    }
  });

  // Cold start: a freshly constructed index must reach a correct state purely
  // through activation hooks, with no full-population bootstrap scan. If a
  // resident tile could exist in the graph but not the index, generated fallback
  // would silently stop seeing authoritative buildings there.
  it("reaches a correct state from activation hooks alone, with no full rebuild", () => {
    const index = new BuildingSpatialIndex();
    expect(index.stats.fullRebuilds).toBe(0);
    expect(index.indexedBuildingCount).toBe(0);

    const resident: SemanticBuilding[] = [];
    for (let i = 0; i < 6; i += 1) {
      const t = tile(`cold${i}`, 30, 700 + i);
      index.addTile(`C${i}`, t);
      resident.push(...t);
      // Correct after every single activation, not just at the end.
      expectMatchesBruteForce(index, resident);
    }
    expect(index.stats.fullRebuilds).toBe(0);
    expect(index.stats.fullRebuildBuildingsScanned).toBe(0);
    expect(index.indexedTileCount).toBe(6);
  });

  it("counts maintenance work proportional to the changed tile only", () => {
    const index = new BuildingSpatialIndex();
    for (let i = 0; i < 10; i += 1) index.addTile(`T${i}`, tile(`t${i}`, 200, 200 + i));
    const before = index.stats.buildingsRemoved;
    index.removeTile("T3");
    // 200 buildings removed, not the 2,000 resident.
    expect(index.stats.buildingsRemoved - before).toBe(200);
    expect(index.stats.fullRebuilds).toBe(0);
  });
});
