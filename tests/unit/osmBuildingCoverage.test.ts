import { Event as CesiumEvent, type Cesium3DTileset } from "cesium";
import { describe, expect, it } from "vitest";
import { OsmBuildingCoverageIndex } from "../../src/cesium/buildings/OsmBuildingCoverageIndex";
import type { SemanticBuilding } from "../../src/world/buildings";

const osmBuilding: SemanticBuilding = {
  id: "overture:building:test",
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
  sources: [{ dataset: "OpenStreetMap", recordId: "w123" }],
  archetype: "residential",
  semanticConfidence: 1
};

describe("OsmBuildingCoverageIndex", () => {
  it("removes premium identities when their Cesium tile unloads", () => {
    const tileVisible = new CesiumEvent();
    const tileUnload = new CesiumEvent();
    const tileset = { tileVisible, tileUnload } as unknown as Cesium3DTileset;
    const index = new OsmBuildingCoverageIndex(tileset);
    const content = {
      featuresLength: 1,
      getFeature: () => ({
        getPropertyIds: () => ["elementType", "elementId"],
        getProperty: (property: string) => (property === "elementType" ? "way" : 123)
      })
    };
    const tile = { content };

    tileVisible.raiseEvent(tile);
    expect(index.matches(osmBuilding)).toBe(true);
    expect(index.matchedIdentityCount).toBe(1);
    expect(index.revision).toBe(1);

    tileUnload.raiseEvent(tile);
    expect(index.matches(osmBuilding)).toBe(false);
    expect(index.matchedIdentityCount).toBe(0);
    expect(index.revision).toBe(2);
    index.destroy();
  });
});
