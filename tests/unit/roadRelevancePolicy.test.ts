import { describe, expect, it } from "vitest";

import {
  roadSegmentVisibleInPolicy,
  roadVisualPolicyForBand
} from "../../src/world/roads/RoadRelevancePolicy";
import type { RoadClass, RoadSegment } from "../../src/world/roads/RoadGraph";
import { RoadGraph } from "../../src/world/roads/RoadGraph";
import type { WorldRelevanceBand } from "../../src/world/relevance";

function segment(
  roadClass: RoadClass,
  transportSubtype: RoadSegment["transportSubtype"] = "road"
): Pick<RoadSegment, "roadClass" | "transportSubtype"> {
  return { roadClass, transportSubtype };
}

describe("road relevance representation policy", () => {
  it("progressively removes expensive detail across relevance bands", () => {
    expect(roadVisualPolicyForBand("CORE")).toMatchObject({
      tier: "FULL_METRIC",
      shoulders: true,
      markings: true,
      lamps: true,
      traffic: true
    });
    expect(roadVisualPolicyForBand("NEAR_GUARD")).toMatchObject({
      tier: "SURFACE",
      shoulders: false,
      markings: false,
      lamps: false,
      traffic: false
    });
    expect(roadVisualPolicyForBand("MID_GUARD")).toMatchObject({
      tier: "CORRIDOR",
      expensive: false,
      lamps: false,
      traffic: false
    });
    expect(roadVisualPolicyForBand("BACKGROUND").tier).toBe("MAJOR_NETWORK");
    expect(roadVisualPolicyForBand("OUTSIDE").tier).toBe("NONE");
  });

  it.each<[WorldRelevanceBand, RoadClass, boolean]>([
    ["CORE", "motorway", true],
    ["CORE", "service", true],
    ["NEAR_GUARD", "primary", true],
    ["NEAR_GUARD", "footway", false],
    ["MID_GUARD", "secondary", true],
    ["MID_GUARD", "residential", false],
    ["BACKGROUND", "primary", true],
    ["BACKGROUND", "secondary", false]
  ])("applies authoritative hierarchy in %s for %s", (band, roadClass, expected) => {
    expect(roadSegmentVisibleInPolicy(segment(roadClass), roadVisualPolicyForBand(band))).toBe(
      expected
    );
  });

  it("never converts ferry, rail, or unknown transport into pavement", () => {
    for (const band of ["CORE", "NEAR_GUARD", "MID_GUARD", "BACKGROUND"] as const) {
      const policy = roadVisualPolicyForBand(band);
      expect(roadSegmentVisibleInPolicy(segment("primary", "water"), policy)).toBe(false);
      expect(roadSegmentVisibleInPolicy(segment("primary", "rail"), policy)).toBe(false);
      expect(roadSegmentVisibleInPolicy(segment("primary", "unknown"), policy)).toBe(false);
    }
  });

  it("uses a structural CORE network at 10,000 ft and major corridors at cruise", () => {
    const medium = roadVisualPolicyForBand("CORE", 3_048);
    expect(medium.tier).toBe("CORRIDOR");
    expect(roadSegmentVisibleInPolicy(segment("secondary"), medium)).toBe(true);
    expect(roadSegmentVisibleInPolicy(segment("residential"), medium)).toBe(false);

    const cruise = roadVisualPolicyForBand("CORE", 9_144);
    expect(cruise.tier).toBe("MAJOR_NETWORK");
    expect(roadSegmentVisibleInPolicy(segment("primary"), cruise)).toBe(true);
    expect(roadSegmentVisibleInPolicy(segment("secondary"), cruise)).toBe(false);
  });

  it("retains bridge-class roads without changing their semantic identity", () => {
    const bridge = segment("primary");
    expect(roadSegmentVisibleInPolicy(bridge, roadVisualPolicyForBand("CORE"))).toBe(true);
    expect(roadSegmentVisibleInPolicy(bridge, roadVisualPolicyForBand("BACKGROUND"))).toBe(true);
    expect(bridge).toEqual({ roadClass: "primary", transportSubtype: "road" });
  });

  it("changes visual bands without changing authoritative RoadGraph membership", () => {
    const graph = new RoadGraph();
    const authoritative: RoadSegment = {
      id: "semantic-primary",
      geometry: [
        { longitude: -0.2, latitude: 51.5 },
        { longitude: -0.19, latitude: 51.51 }
      ],
      roadClass: "primary",
      transportSubtype: "road",
      sourceIds: [{ dataset: "test", recordId: "primary" }],
      connectorRefs: [],
      widthConfidence: "source"
    };
    graph.activateTile("resident", { segments: [authoritative], connectors: [] });

    for (const band of ["CORE", "MID_GUARD", "BACKGROUND", "OUTSIDE"] as const) {
      roadSegmentVisibleInPolicy(authoritative, roadVisualPolicyForBand(band));
      expect(graph.segmentCount).toBe(1);
      expect(authoritative.id).toBe("semantic-primary");
    }
  });
});
