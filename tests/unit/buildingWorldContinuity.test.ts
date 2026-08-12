import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUILDING_WORLD_RADII,
  buildingBlueprint,
  buildingResidencyDecision,
  buildingVisualTier,
  semanticBuildingTileRadius,
  type SemanticBuilding
} from "../../src/world/buildings";

const source: SemanticBuilding = {
  id: "jl:fallback:tile-10:road-42:frontage-7:left",
  footprint: {
    type: "Polygon",
    polygons: [
      {
        outer: [
          { longitude: -74.001, latitude: 40.71 },
          { longitude: -74, latitude: 40.71 },
          { longitude: -74, latitude: 40.711 },
          { longitude: -74.001, latitude: 40.711 },
          { longitude: -74.001, latitude: 40.71 }
        ]
      }
    ]
  },
  sources: [{ dataset: "Jet Legends road-aware synthetic fallback" }],
  archetype: "residential",
  heightMeters: 31,
  numFloors: 9,
  facadeMaterial: "brick",
  roof: { shape: "gabled", inferred: true },
  semanticConfidence: 0.25
};

describe("360-degree building world continuity", () => {
  it("keeps procedural identity, geometry, style and night profile stable across LOD", () => {
    const first = buildingBlueprint(source);
    const second = buildingBlueprint(structuredClone(source));
    expect(second).toEqual(first);
    expect(first.id).toBe(source.id);
    expect(first.heightMeters).toBe(31);
    expect(first.styleSeed).toBe(second.styleSeed);
    expect(first.roofSeed).toBe(second.roofSeed);
    expect(first.nightProfileSeed).toBe(second.nightProfileSeed);
  });

  it("keeps a rear building resident while visibility changes only draw and refinement", () => {
    const behind = buildingResidencyDecision(80_000, false);
    const ahead = buildingResidencyDecision(80_000, true);
    expect(behind.resident).toBe(true);
    expect(ahead.resident).toBe(true);
    expect(behind.drawEligible).toBe(false);
    expect(ahead.drawEligible).toBe(true);
    expect(behind.refineEligible).toBe(false);
    expect(semanticBuildingTileRadius()).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_BUILDING_WORLD_RADII.massingRadius).toBeGreaterThan(
      DEFAULT_BUILDING_WORLD_RADII.structuralRadius
    );
  });

  it("uses hysteresis while refining cluster to massing to structural to full", () => {
    expect(buildingVisualTier(0.2, "settlement")).toBe("cluster");
    expect(buildingVisualTier(2, "cluster")).toBe("massing");
    expect(buildingVisualTier(12, "massing")).toBe("structural");
    expect(buildingVisualTier(35, "structural")).toBe("full");
    expect(buildingVisualTier(28, "full")).toBe("full");
    expect(buildingVisualTier(20, "full")).toBe("structural");
  });
});
