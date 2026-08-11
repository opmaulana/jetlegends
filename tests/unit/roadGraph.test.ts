import { describe, expect, it } from "vitest";
import {
  RoadGraph,
  ROAD_SURFACE_BIAS_METERS,
  activeRoadFlags,
  deterministicRoadLightSamples,
  deterministicRoadLightFixtures,
  roadLightingProfile,
  resolveRoadWidth,
  roadLightingProbability,
  roadLodFor,
  roadPixelWidth,
  roadSurfaceEnabledAt,
  roadSurfaceAt,
  surfaceAnchoredHeight,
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
  speedRules: [{ value: 50, unit: "km/h", kind: "maximum" }],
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
    expect(
      roadSurfaceAt({
        ...road,
        surfaceRules: [{ value: "cobblestone" as never }]
      })
    ).toBe("unknown");
  });

  it("uses projected road width rather than altitude", () => {
    expect(roadLodFor("motorway", 16, 100)).toBe("far");
    expect(roadLodFor("motorway", 16, 17.3)).not.toBe("hidden");
    expect(roadLodFor("service", 4, 17.3)).toBe("hidden");
    expect(roadLodFor("residential", 6, 1)).toBe("near");
  });

  it("never lets refresh pressure erase locally resolvable drivable roads", () => {
    expect(roadSurfaceEnabledAt("residential", 0.2, "low", 0.35)).toBe(true);
    expect(roadSurfaceEnabledAt("service", 0.2, "high", 0.35)).toBe(true);
    expect(roadSurfaceEnabledAt("service", 20, "high", 0.35)).toBe(false);
    expect(roadSurfaceEnabledAt("path", 0.2, "high", 1)).toBe(false);
  });

  it("preserves meaningful class width differences at the 0.2 m/px regression pose", () => {
    expect(roadPixelWidth(16, 0.2)).toBe(64);
    expect(roadPixelWidth(11, 0.2)).toBe(55);
    expect(roadPixelWidth(6, 0.2)).toBe(30);
    expect(roadPixelWidth(4, 0.2)).toBe(20);
  });

  it("uses a centimetre-scale surface bias on sampled terrain", () => {
    expect(ROAD_SURFACE_BIAS_METERS).toBeLessThan(0.1);
    expect(surfaceAnchoredHeight(4, -28)).toBeCloseTo(-28 + ROAD_SURFACE_BIAS_METERS, 8);
    expect(surfaceAnchoredHeight(4, undefined)).toBeCloseTo(4 + ROAD_SURFACE_BIAS_METERS, 8);
  });

  it("places stable road lights by arc length and keeps rural tracks dark", () => {
    const urban = segment("lit-road", "junction", "motorway");
    const first = deterministicRoadLightSamples(urban, 1, 1);
    const second = deterministicRoadLightSamples(urban, 1, 1);
    expect(first).toEqual(second);
    expect(roadLightingProbability(urban, 1, 1)).toBeGreaterThan(0.7);
    expect(deterministicRoadLightSamples(segment("track", "none", "track"), 1, 1)).toEqual([]);
    expect(
      deterministicRoadLightSamples(
        { ...urban, id: "tunnel", flagRules: [{ value: ["tunnel"] }] },
        1,
        1
      )
    ).toEqual([]);
    expect(roadLightingProbability(urban, 1, 1)).toBeGreaterThan(
      roadLightingProbability({ ...urban, id: "rural" }, 0, 0)
    );
  });

  it("uses coherent corridor profiles with class ranges and non-uniform fixture spacing", () => {
    const motorway = segment("profile-motorway", "junction", "motorway");
    const residential = segment("profile-residential", "junction", "residential");
    const motorwayProfile = roadLightingProfile(motorway, 1, 1);
    const residentialProfile = roadLightingProfile(residential, 1, 1);
    expect(motorwayProfile.spacingMaxMeters).toBeLessThan(
      residentialProfile.spacingMaxMeters
    );
    expect(motorwayProfile.family).toBe("highway-neutral");

    const lit = Array.from({ length: 50 }, (_, index) =>
      deterministicRoadLightFixtures(
        {
          ...motorway,
          id: `fixture-road-${index}`,
          roadClass: "primary",
          geometry: [
            { longitude: -74.02, latitude: 40.71 },
            { longitude: -73.97, latitude: 40.71 }
          ]
        },
        1,
        1
      )
    ).find((fixtures) => fixtures.length >= 6)!;
    expect(lit).toBeDefined();
    expect(lit.every((fixture) => fixture.roadSegmentId.startsWith("fixture-road-"))).toBe(true);
    const positions = [...new Set(lit.map((fixture) => fixture.arcLengthPosition))];
    const gaps = positions.slice(1).map((position, index) => position - positions[index]);
    expect(new Set(gaps.map((gap) => gap.toFixed(2))).size).toBeGreaterThan(1);
    expect(lit.some((fixture) => fixture.side !== 0)).toBe(true);
  });
});
