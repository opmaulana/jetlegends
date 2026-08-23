import { describe, expect, it } from "vitest";

import { BuildingGraph } from "../../src/world/buildings/BuildingGraph";
import { buildingBlueprint } from "../../src/world/buildings/BuildingWorldLod";
import type { BuildingGraphTile, SemanticBuilding } from "../../src/world/buildings/BuildingGraph";

/**
 * Activation built one blueprint per accepted building - ~700,000 per 20 s
 * dense-London capture, ~87% of synchronous graph activation - and nothing read
 * the result. Deferring it must not change what a caller can obtain, only when
 * the work happens.
 */
function building(id: string, lat: number, lon: number): SemanticBuilding {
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
            { latitude: lat + 0.0004, longitude: lon },
            { latitude: lat + 0.0004, longitude: lon + 0.0004 },
            { latitude: lat, longitude: lon + 0.0004 },
            { latitude: lat, longitude: lon }
          ]
        }
      ]
    }
  } as unknown as SemanticBuilding;
}

function tile(buildings: SemanticBuilding[]): BuildingGraphTile {
  return { buildings, parts: [] } as unknown as BuildingGraphTile;
}

describe("blueprint construction is deferred, not lost", () => {
  it("materializes nothing during activation", () => {
    const graph = new BuildingGraph();
    graph.activateTile("A", tile([building("a", 51.47, -0.45), building("b", 51.48, -0.44)]));
    expect(graph.buildingCount).toBe(2);
    expect(graph.materializedBlueprintCount).toBe(0);
  });

  it("still reports a blueprint available for every resident building", () => {
    const graph = new BuildingGraph();
    graph.activateTile("A", tile([building("a", 51.47, -0.45), building("b", 51.48, -0.44)]));
    // Previously blueprintCount was blueprints.size, which equalled
    // buildingCount by construction; that meaning is preserved.
    expect(graph.blueprintCount).toBe(graph.buildingCount);
  });

  it("produces the same blueprint the eager path would have", () => {
    const graph = new BuildingGraph();
    const source = building("a", 51.47, -0.45);
    graph.activateTile("A", tile([source]));
    const lazy = graph.blueprintFor("a");
    const authoritative = graph.values().find((b) => b.id === "a")!;
    // The eager path passed the graph's transformed object and a regional
    // profile from an empty field, which is what the lazy path reproduces.
    const expected = buildingBlueprint(authoritative, undefined);
    expect(lazy).toEqual(expected);
  });

  it("does not synthesize an urban descriptor on the legacy runtime path", () => {
    const legacy = building("legacy", 51.47, -0.45);
    expect(buildingBlueprint(legacy).urban).toBeUndefined();

    const compiled = {
      ...legacy,
      urban: {
        descriptorVersion: 1,
        sourceId: legacy.id,
        archetype: "slab",
        morphology: "slab"
      }
    } as SemanticBuilding;
    expect(buildingBlueprint(compiled).urban).toBe(compiled.urban);
  });

  it("memoises so a second request rebuilds nothing", () => {
    const graph = new BuildingGraph();
    graph.activateTile("A", tile([building("a", 51.47, -0.45)]));
    const first = graph.blueprintFor("a");
    expect(graph.materializedBlueprintCount).toBe(1);
    const second = graph.blueprintFor("a");
    expect(second).toBe(first);
    expect(graph.materializedBlueprintCount).toBe(1);
  });

  it("returns undefined for a building that is not resident", () => {
    const graph = new BuildingGraph();
    expect(graph.blueprintFor("missing")).toBeUndefined();
  });

  it("drops the memo when the building leaves residency", () => {
    const graph = new BuildingGraph();
    graph.activateTile("A", tile([building("a", 51.47, -0.45)]));
    graph.blueprintFor("a");
    expect(graph.materializedBlueprintCount).toBe(1);
    graph.deactivateTile("A");
    expect(graph.materializedBlueprintCount).toBe(0);
    expect(graph.blueprintFor("a")).toBeUndefined();
  });

  it("rebuilds deterministically after deactivate and reactivate", () => {
    const graph = new BuildingGraph();
    const source = building("a", 51.47, -0.45);
    graph.activateTile("A", tile([source]));
    const before = graph.blueprintFor("a");
    graph.deactivateTile("A");
    graph.activateTile("A", tile([source]));
    expect(graph.blueprintFor("a")).toEqual(before);
  });

  it("materializes the whole population only when explicitly asked", () => {
    const graph = new BuildingGraph();
    graph.activateTile(
      "A",
      tile([building("a", 51.47, -0.45), building("b", 51.48, -0.44), building("c", 51.49, -0.43)])
    );
    expect(graph.materializedBlueprintCount).toBe(0);
    expect(graph.blueprintValues()).toHaveLength(3);
    expect(graph.materializedBlueprintCount).toBe(3);
  });
});
