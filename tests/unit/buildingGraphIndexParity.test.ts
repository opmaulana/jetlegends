import { describe, expect, it } from "vitest";

import { BuildingGraph, buildingActivationProfile } from "../../src/world/buildings/BuildingGraph";
import { BuildingSpatialIndex } from "../../src/world/buildings/BuildingSpatialIndex";
import type { BuildingGraphTile, SemanticBuilding } from "../../src/world/buildings/BuildingGraph";

/**
 * The extracted-index golden tests compare incremental maintenance against a
 * full rescan of the same input, which is internally consistent but says
 * nothing about whether that input matches the authority. It did not: feeding
 * the index from tile feature lists left it holding 2,109 duplicate-id objects
 * and 173 graph-rejected buildings in a live dense-London capture.
 *
 * These tests use BuildingGraph itself as the oracle, so the index is pinned to
 * the population the generator has always consumed via graph.values().
 */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function building(id: string, lat: number, lon: number, size = 0.0004): SemanticBuilding {
  return {
    id,
    archetype: "residential",
    sources: [],
    // isSemanticBuilding requires a confidence in [0,1]; without it every
    // building is rejected and the test would prove nothing.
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

function graphTile(buildings: SemanticBuilding[], parts: unknown[] = []): BuildingGraphTile {
  return { buildings, parts } as unknown as BuildingGraphTile;
}

function compiledGraphTile(
  buildings: SemanticBuilding[],
  parts: unknown[] = []
): BuildingGraphTile {
  return {
    buildings,
    parts,
    compiledUrban: { compilerVersion: "u1", mode: "compiled-basic" }
  } as unknown as BuildingGraphTile;
}

/** Drive both the graph and the index from the same mutation, as production does. */
function activate(
  graph: BuildingGraph,
  index: BuildingSpatialIndex,
  key: string,
  tile: BuildingGraphTile
): void {
  index.applyMutation(graph.activateTile(key, tile));
}

function deactivate(graph: BuildingGraph, index: BuildingSpatialIndex, key: string): void {
  index.applyMutation(graph.deactivateTile(key));
}

function expectParity(graph: BuildingGraph, index: BuildingSpatialIndex): void {
  const graphValues = graph.values();
  const graphIds = new Set(graphValues.map((b) => b.id));
  const indexIds = index.authoritativeIds();
  expect([...indexIds].sort()).toEqual([...graphIds].sort());
  expect(index.authoritativeCount).toBe(graph.buildingCount);
  // Referential identity, not merely id equality: the graph stores transformed
  // objects and the index must hold those same instances.
  for (const authoritative of graphValues) {
    expect(index.authoritativeObject(authoritative.id)).toBe(authoritative);
  }
}

describe("spatial index mirrors BuildingGraph authority", () => {
  it("matches after a single activation", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    activate(
      graph,
      index,
      "A",
      graphTile([building("a", 51.47, -0.45), building("b", 51.48, -0.44)])
    );
    expectParity(graph, index);
  });

  // §11: the live divergence came from ids shared across overlapping tiles.
  it("matches the graph's actual duplicate-id aliasing behaviour", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const objectA = building("X", 51.47, -0.45);
    const objectB = building("X", 51.52, -0.4);

    activate(graph, index, "A", graphTile([objectA]));
    expectParity(graph, index);
    expect(index.authoritativeObject("X")).toBe(graph.values().find((b) => b.id === "X"));

    // Tile B replaces id X in the authoritative map.
    activate(graph, index, "B", graphTile([objectB]));
    expectParity(graph, index);
    expect(graph.buildingCount).toBe(1);

    // Deactivating A deletes id X even though tile B still lists it. That is
    // existing graph behaviour; the index must mirror it, not correct it.
    deactivate(graph, index, "A");
    expectParity(graph, index);

    deactivate(graph, index, "B");
    expectParity(graph, index);
    expect(index.authoritativeCount).toBe(0);
  });

  it("keeps c2 authority stable when a coverage tile activates or unloads", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const coverage = Object.assign(building("X", 51.52, -0.4), {
      authoritative: false,
      authorityTile: "13/4084/2722"
    });
    const authoritative = Object.assign(building("X", 51.47, -0.45), {
      authoritative: true,
      authorityTile: "13/4084/2722"
    });

    activate(graph, index, "13/4084/2723:0", compiledGraphTile([coverage]));
    activate(graph, index, "13/4084/2722:0", compiledGraphTile([authoritative]));
    expectParity(graph, index);
    expect(graph.values()[0].authoritative).toBe(true);

    deactivate(graph, index, "13/4084/2723:0");
    expectParity(graph, index);
    expect(graph.values()[0].authoritative).toBe(true);

    deactivate(graph, index, "13/4084/2722:0");
    expectParity(graph, index);
    expect(graph.buildingCount).toBe(0);
  });

  it("falls back to a resident c2 coverage copy when the authority tile unloads", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const authoritative = Object.assign(building("X", 51.47, -0.45), {
      authoritative: true,
      authorityTile: "13/4084/2722"
    });
    const coverage = Object.assign(building("X", 51.52, -0.4), {
      authoritative: false,
      authorityTile: "13/4084/2722"
    });

    activate(graph, index, "13/4084/2722:0", compiledGraphTile([authoritative]));
    activate(graph, index, "13/4084/2723:0", compiledGraphTile([coverage]));
    expectParity(graph, index);
    expect(graph.values()[0].authoritative).toBe(true);

    deactivate(graph, index, "13/4084/2722:0");
    expectParity(graph, index);
    expect(graph.values()[0].authoritative).toBe(false);

    deactivate(graph, index, "13/4084/2723:0");
    expectParity(graph, index);
    expect(graph.buildingCount).toBe(0);
  });

  it("retains c2 part membership until its final owning tile unloads", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const authoritative = Object.assign(building("X", 51.47, -0.45), {
      authoritative: true,
      authorityTile: "13/4084/2722"
    });
    const coverage = Object.assign(building("X", 51.47, -0.45), {
      authoritative: false,
      authorityTile: "13/4084/2722"
    });
    const part = {
      id: "X:spire",
      buildingId: "X",
      footprint: authoritative.footprint,
      sources: []
    };

    activate(graph, index, "13/4084/2722:0", compiledGraphTile([authoritative], [part]));
    activate(graph, index, "13/4084/2723:0", compiledGraphTile([coverage], [{ ...part }]));
    expect(graph.partCount).toBe(1);
    expect(graph.hasPart(part.id)).toBe(true);

    deactivate(graph, index, "13/4084/2722:0");
    expectParity(graph, index);
    expect(graph.hasBuilding("X")).toBe(true);
    expect(graph.hasPart(part.id)).toBe(true);

    deactivate(graph, index, "13/4084/2723:0");
    expectParity(graph, index);
    expect(graph.hasBuilding("X")).toBe(false);
    expect(graph.hasPart(part.id)).toBe(false);
  });

  it("counts fallback add operations produced while replacing a c2 authority tile", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const authority = Object.assign(building("X", 51.47, -0.45), {
      authoritative: true,
      authorityTile: "13/4084/2722"
    });
    const coverage = Object.assign(building("X", 51.52, -0.4), {
      authoritative: false,
      authorityTile: "13/4084/2722"
    });
    activate(graph, index, "13/4084/2722:0", compiledGraphTile([authority]));
    activate(graph, index, "13/4084/2723:0", compiledGraphTile([coverage]));
    const before = buildingActivationProfile.opAdds;

    const mutation = graph.activateTile(
      "13/4084/2722:0",
      compiledGraphTile([{ ...authority, heightMeters: 99 }])
    );

    expect(mutation.ops.filter((op) => op.kind === "add")).toHaveLength(2);
    expect(buildingActivationProfile.opAdds - before).toBe(2);
  });

  // §12: protects against the 173 index-only ids seen live.
  it("never indexes a building the graph rejects", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    // Structurally present but rejected: a ring with fewer than four points.
    const invalid = {
      id: "bad",
      archetype: "residential",
      sources: [],
      semanticConfidence: 0.9,
      footprint: {
        type: "Polygon",
        polygons: [{ outer: [{ latitude: 51.47, longitude: -0.45 }] }]
      }
    } as unknown as SemanticBuilding;
    activate(graph, index, "A", graphTile([building("good", 51.47, -0.45), invalid]));
    expectParity(graph, index);
    expect(index.authoritativeIds().has("bad")).toBe(false);
    expect(index.authoritativeIds().has("good")).toBe(true);
  });

  // §13: the graph stores {...building, parts}, a different object.
  it("indexes the graph's transformed object, not the raw tile entry", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const raw = building("p", 51.47, -0.45);
    activate(graph, index, "A", graphTile([raw]));
    const authoritative = graph.values().find((b) => b.id === "p");
    expect(authoritative).toBeDefined();
    expect(authoritative).not.toBe(raw);
    expect(index.authoritativeObject("p")).toBe(authoritative);
  });

  // §5: replacement must move memberships even when cardinality is unchanged.
  it("moves spatial membership when an id is replaced at a new location", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    activate(graph, index, "A", graphTile([building("m", 51.47, -0.45)]));
    const before = index.authoritativeObject("m");
    activate(graph, index, "A", graphTile([building("m", 52.1, 0.3)]));
    const after = index.authoritativeObject("m");
    expect(after).not.toBe(before);
    expectParity(graph, index);
    // The old cell must no longer carry it.
    const stale = [...index.localityBucket("-45:5147")].map((b) => b.id);
    expect(stale).not.toContain("m");
  });

  it("stays in parity across a randomized lifecycle", () => {
    const graph = new BuildingGraph();
    const index = new BuildingSpatialIndex();
    const random = seeded(4242);
    const tiles = new Map<string, BuildingGraphTile>();
    for (let t = 0; t < 8; t += 1) {
      const buildings: SemanticBuilding[] = [];
      for (let i = 0; i < 15; i += 1) {
        // Deliberate id overlap across tiles to exercise aliasing.
        const id = `b-${Math.floor(random() * 60)}`;
        buildings.push(building(id, 51.4 + random() * 0.2, -0.5 + random() * 0.3));
      }
      tiles.set(`T${t}`, graphTile(buildings));
    }
    for (let step = 0; step < 300; step += 1) {
      const key = `T${Math.floor(random() * 8)}`;
      if (random() < 0.55) activate(graph, index, key, tiles.get(key)!);
      else deactivate(graph, index, key);
      expectParity(graph, index);
    }
  });
});
