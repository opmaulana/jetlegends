import { describe, expect, it } from "vitest";
import {
  RoadGraph,
  activeRoadFlags,
  deterministicRoadLightSamples,
  resolveRoadWidth,
  roadLightingProbability,
  roadLodFor,
  roadSurfaceAt,
  type RoadSegment
} from "../../src/world/roads";

const segment = (
  id: string,
  connectorId: string,
  roadClass: RoadSegment["roadClass"] = "primary"
): RoadSegment => ({
  id,
  geometry: [
    { longitude: -74.01, latitude: 40.71 },
    { longitude: -74, latitude: 40.72 }
  ],
  roadClass,
  sourceIds: [{ dataset: "OpenStreetMap", recordId: id }],
  connectorRefs: [{ connectorId, at: 0.5 }],
  widthRules: [{ value: 11.5 }],
  surfaceRules: [{ value: "concrete" }],
  flagRules: [{ value: ["bridge"], between: [0.2, 0.8] }],
  speedRules: [{ value: 50 }],
  accessRules: [{ value: "allowed" }],
  levelRules: [{ value: 2 }],
  widthConfidence: "source"
});

describe("RoadGraph", () => {
  it("connects segments only through Overture connector references", () => {
    const graph = new RoadGraph();
    graph.activateTile("10/301/385", {
      segments: [segment("a", "shared"), segment("b", "shared"), segment("crossing", "other")],
      connectors: [
        { id: "shared", longitude: -74.006, latitude: 40.713 },
        { id: "other", longitude: -74.006, latitude: 40.713 }
      ]
    });
    expect(
      graph
        .connectedSegments("shared")
        .map((road) => road.id)
        .sort()
    ).toEqual(["a", "b"]);
    expect(graph.connectedSegments("other").map((road) => road.id)).toEqual(["crossing"]);
    expect(graph.segmentCount).toBe(3);
    graph.deactivateTile("10/301/385");
    expect(graph.segmentCount).toBe(0);
  });

  it("preserves and resolves width, surface, flags, speed, access and level", () => {
    const road = segment("semantic", "junction");
    expect(resolveRoadWidth(road)).toBe(11.5);
    expect(roadSurfaceAt(road)).toBe("concrete");
    expect(activeRoadFlags(road).has("bridge")).toBe(true);
    expect(road.speedRules?.[0].value).toBe(50);
    expect(road.accessRules?.[0].value).toBe("allowed");
    expect(road.levelRules?.[0].value).toBe(2);
  });

  it("uses projected road width rather than altitude", () => {
    expect(roadLodFor("motorway", 16, 100)).toBe("far");
    expect(roadLodFor("motorway", 16, 17.3)).not.toBe("hidden");
    expect(roadLodFor("service", 4, 17.3)).toBe("hidden");
    expect(roadLodFor("residential", 6, 1)).toBe("near");
  });

  it("places stable road lights by arc length and keeps rural tracks dark", () => {
    const urban = segment("lit-road", "junction", "motorway");
    const first = deterministicRoadLightSamples(urban, 1, 1);
    const second = deterministicRoadLightSamples(urban, 1, 1);
    expect(first).toEqual(second);
    expect(roadLightingProbability(urban, 1, 1)).toBeGreaterThan(0.7);
    expect(deterministicRoadLightSamples(segment("track", "none", "track"), 1, 1)).toEqual([]);
  });
});
