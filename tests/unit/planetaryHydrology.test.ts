import { describe, expect, it } from "vitest";
import { HydroGraph } from "../../src/world/hydrology/HydroGraph";
import { WaterStateField, type WaterStateSample } from "../../src/world/hydrology/WaterStateField";

function sample(source: WaterStateSample["source"], wet: boolean): WaterStateSample {
  return {
    wet,
    kind: wet ? "lake" : "none",
    surfaceElevationMeters: 10,
    depthMeters: wet ? 2 : 0,
    widthMeters: wet ? 40 : 0,
    flowDirectionRadians: 0,
    flowSpeedMetersPerSecond: 0,
    persistence: wet ? 1 : 0,
    confidence: 0.8,
    source
  };
}

describe("planetary water authority", () => {
  it("keeps JRC optional below semantic and above fallback terrain", () => {
    const field = new WaterStateField();
    field.setSampler("cesium-mask", () => sample("cesium-mask", true));
    field.setSampler("dem", () => sample("dem", false));
    field.setSampler("jrc-gsw", () => sample("jrc-gsw", true));
    expect(field.sampleAt(1, 2).source).toBe("jrc-gsw");
    field.setSampler("semantic", () => sample("semantic", false));
    expect(field.sampleAt(1, 2).source).toBe("semantic");
    expect(field.sampleAt(1, 2).wet).toBe(false);
  });

  it("reconnects boundary nodes and preserves downstream reach identity", () => {
    const graph = new HydroGraph();
    const generatedAt = "2026-08-12T00:00:00.000Z";
    graph.install({
      address: { z: 8, x: 127, y: 127 },
      source: "fixture",
      generatedAt,
      nodes: [
        { id: "a", latitude: 0.01, longitude: -0.01 },
        { id: "boundary", latitude: 0, longitude: 0 }
      ],
      reaches: [{
        id: "reach-a",
        fromNodeId: "a",
        toNodeId: "boundary",
        downstreamReachId: "reach-b",
        streamOrder: 5,
        coordinates: [
          { latitude: 0.01, longitude: -0.01 },
          { latitude: 0, longitude: 0 }
        ]
      }]
    });
    graph.install({
      address: { z: 8, x: 128, y: 127 },
      source: "fixture",
      generatedAt,
      nodes: [
        { id: "boundary", latitude: 0, longitude: 0 },
        { id: "b", latitude: -0.01, longitude: 0.01 }
      ],
      reaches: [{
        id: "reach-b",
        fromNodeId: "boundary",
        toNodeId: "b",
        streamOrder: 5,
        coordinates: [
          { latitude: 0, longitude: 0 },
          { latitude: -0.01, longitude: 0.01 }
        ]
      }]
    });
    expect(graph.reachCount).toBe(2);
    expect(graph.downstreamOf("reach-a")?.id).toBe("reach-b");
    expect(graph.upstreamOf("reach-b").map((reach) => reach.id)).toEqual(["reach-a"]);
    expect(graph.nearest(-0.004, 0.004, 100)?.reach.id).toBe("reach-b");
    graph.remove({ z: 8, x: 127, y: 127 });
    expect(graph.reachCount).toBe(1);
    expect(graph.nearest(-0.004, 0.004, 100)?.reach.fromNodeId).toBe("boundary");
  });

  it("preserves semantic river geometry while enriching it with HydroRIVERS flow", () => {
    const graph = new HydroGraph();
    graph.install({
      address: { z: 8, x: 75, y: 96 },
      source: "HydroRIVERS",
      generatedAt: "2026-08-13T00:00:00Z",
      nodes: [
        { id: "up", latitude: 40.71, longitude: -74.01 },
        { id: "down", latitude: 40.7, longitude: -74 }
      ],
      reaches: [{
        id: "hydrorivers:9",
        fromNodeId: "up",
        toNodeId: "down",
        streamOrder: 7,
        dischargeCubicMetersPerSecond: 900,
        coordinates: [
          { latitude: 40.71, longitude: -74.01 },
          { latitude: 40.7, longitude: -74 }
        ]
      }]
    });
    const field = new WaterStateField(graph);
    field.setSampler("semantic", () => ({
      ...sample("semantic", true),
      kind: "river",
      widthMeters: 0,
      waterIdentity: "overture:water:river-9"
    }));
    expect(field.sampleAt(40.705, -74.005)).toMatchObject({
      source: "semantic",
      waterIdentity: "overture:water:river-9",
      riverReachId: "hydrorivers:9",
      riverOrder: 7,
      dischargeCubicMetersPerSecond: 900
    });
  });
});
