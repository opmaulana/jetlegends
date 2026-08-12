import { describe, expect, it } from "vitest";
import {
  createRoadTrafficStreams,
  chooseTrafficContinuation,
  sampleTrafficStream,
  trafficActivityAt,
  type RoadGraphTile,
  type RoadSegment
} from "../../src/world/roads";
import {
  buildingObstructionProfile,
  obstructionLightIntensity,
  type SemanticBuilding
} from "../../src/world/buildings";

function road(
  id: string,
  direction: RoadSegment["direction"] = "both",
  connector = "junction",
  at = 0
): RoadSegment {
  return {
    id,
    geometry: [
      { longitude: -74.001, latitude: 40.71 },
      { longitude: -74, latitude: 40.711 }
    ],
    roadClass: "primary",
    sourceIds: [],
    connectorRefs: [{ connectorId: connector, at }],
    direction,
    widthConfidence: "inferred-class"
  };
}

function building(heightMeters: number, id = `tower-${heightMeters}`): SemanticBuilding {
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: 0, latitude: 0 },
            { longitude: 0.001, latitude: 0 },
            { longitude: 0.001, latitude: 0.001 },
            { longitude: 0, latitude: 0 }
          ]
        }
      ]
    },
    sources: [],
    archetype: "office",
    semanticConfidence: 0.8,
    heightMeters
  };
}

describe("procedural RoadGraph traffic", () => {
  it("is deterministic, time-dependent, and busiest around commute periods", () => {
    const tile: RoadGraphTile = {
      segments: [road("a", "forward", "junction", 1), road("b", "forward", "junction", 0)],
      connectors: [{ id: "junction", longitude: -74, latitude: 40.711 }]
    };
    const first = createRoadTrafficStreams(tile, 18, 1, 1, 100);
    const second = createRoadTrafficStreams(tile, 18, 1, 1, 100);
    expect(first).toEqual(second);
    expect(createRoadTrafficStreams(tile, 22, 0.21, 1, 100).length).toBeGreaterThan(0);
    expect(trafficActivityAt(18)).toBeGreaterThan(trafficActivityAt(3.5));
    if (first[0]) {
      expect(sampleTrafficStream(first[0], 0)).toEqual(sampleTrafficStream(first[0], 0));
      expect(sampleTrafficStream(first[0], 1)).not.toEqual(sampleTrafficStream(first[0], 0));
    }
  });

  it("continues through connector topology without entering against one-way", () => {
    const current = road("current", "forward", "junction", 1);
    const legal = road("legal", "forward", "junction", 0);
    const illegal = road("illegal", "forward", "junction", 1);
    const tile: RoadGraphTile = {
      segments: [current, legal, illegal],
      connectors: [{ id: "junction", longitude: -74, latitude: 40.711 }]
    };
    expect(chooseTrafficContinuation(current, "forward", tile, "stable")?.segment.id).toBe(
      "legal"
    );
  });

  it("scales logical streams monotonically through 500, 1k, 2.5k and 5k budgets", () => {
    const segments = Array.from({ length: 6_000 }, (_, index) => ({
      ...road(`scale-${index}`, "both", `connector-${index}`, 0),
      roadClass: "motorway" as const
    }));
    const tile: RoadGraphTile = { segments, connectors: [] };
    const counts = [500, 1_000, 2_500, 5_000].map(
      (maximum) => createRoadTrafficStreams(tile, 18, 1, 1, maximum).length
    );
    expect(counts).toEqual([...counts].sort((left, right) => left - right));
    expect(counts[0]).toBe(500);
    expect(counts.at(-1)).toBeGreaterThan(2_500);
  });
});

describe("building obstruction signatures", () => {
  it("excludes low-rise buildings and gives tall towers stable asynchronous phases", () => {
    expect(buildingObstructionProfile(building(80)).eligible).toBe(false);
    const tall = buildingObstructionProfile(building(220, "tower-a"));
    const same = buildingObstructionProfile(building(220, "tower-a"));
    const other = buildingObstructionProfile(building(220, "tower-b"));
    expect(tall).toEqual(same);
    expect(tall.lightCount).toBe(2);
    expect(tall.phaseSeconds).not.toBe(other.phaseSeconds);
    expect(obstructionLightIntensity(tall, 12)).toBeGreaterThanOrEqual(0);
  });
});
