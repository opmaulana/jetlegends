import { describe, expect, it } from "vitest";
import {
  buildingNightProfile,
  buildingOccupancy,
  civilizationLodWeights,
  windowIsLit
} from "../../src/world/night";
import type { BuildingArchetype, SemanticBuilding } from "../../src/world/buildings";

function building(id: string, archetype: BuildingArchetype): SemanticBuilding {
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
    sources: [{ dataset: "Overture" }],
    archetype,
    heightMeters: 40,
    semanticConfidence: 1
  };
}

describe("living night civilization", () => {
  it("matches the NYC cruise handoff without Earth-at-Night magnification", () => {
    const lod = civilizationLodWeights(12.4, { altitudeMeters: 38_000 * 0.3048 });
    expect(lod.earthNightWeight).toBe(0);
    expect(lod.cityClusterWeight).toBeGreaterThan(0.15);
    expect(lod.buildingProxyWeight).toBeGreaterThan(0.1);
    expect(lod.buildingAggregateWeight).toBeGreaterThan(0.6);
    expect(lod.floorWeight).toBeGreaterThan(0.1);
    expect(lod.windowWeight).toBeLessThan(0.25);
    expect(lod.streetLampWeight).toBeGreaterThan(0.05);
    expect(lod.trafficWeight).toBeGreaterThan(0.6);
  });

  it("keeps every curve smooth and bounded through the scale handoff", () => {
    for (let mpp = 0; mpp <= 300; mpp += 0.5) {
      for (const weight of Object.values(civilizationLodWeights(mpp))) {
        expect(weight).toBeGreaterThanOrEqual(0);
        expect(weight).toBeLessThanOrEqual(1);
      }
      const lod = civilizationLodWeights(mpp);
      // The mass family renders one city at four scales. Their total is what
      // must stay bounded; individually they are free to overlap.
      expect(
        lod.earthNightWeight +
          lod.cityClusterWeight +
          lod.buildingProxyWeight +
          lod.buildingAggregateWeight
      ).toBeLessThanOrEqual(1.000001);
      expect(lod.majorRoadGlowWeight + lod.localRoadGlowWeight).toBeLessThanOrEqual(1.000001);
    }
    expect(civilizationLodWeights(250).earthNightWeight).toBeGreaterThan(0.4);
    expect(civilizationLodWeights(0.5).windowWeight).toBe(1);
  });

  it("distinguishes office, residential, hotel, hospital and warehouse schedules", () => {
    const occupancy = (usage: BuildingArchetype, hour: number) =>
      buildingOccupancy(buildingNightProfile(building(usage, usage)), hour);
    expect(occupancy("office", 21.5)).toBeGreaterThan(occupancy("office", 3.5));
    expect(occupancy("residential", 21.5)).toBeGreaterThan(occupancy("residential", 12));
    expect(occupancy("hotel", 3.5)).toBeGreaterThan(occupancy("office", 3.5));
    expect(occupancy("hospital", 3.5)).toBeGreaterThan(occupancy("warehouse", 3.5));
    expect(occupancy("warehouse", 21.5)).toBeLessThan(occupancy("residential", 21.5));
  });

  it("keeps pane identities deterministic across time scrubs and LOD changes", () => {
    const profile = buildingNightProfile(building("stable-building", "residential"));
    const at2130 = windowIsLit(profile, 21.5, 4, 1, 8);
    expect(windowIsLit(profile, 21.5, 4, 1, 8)).toBe(at2130);
    void windowIsLit(profile, 3.5, 4, 1, 8);
    expect(windowIsLit(profile, 21.5, 4, 1, 8)).toBe(at2130);
  });
});
