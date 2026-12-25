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

  it("resolves the identity schema once per tile and reads only identity properties", () => {
    const tileVisible = new CesiumEvent();
    const tileset = { tileVisible, tileUnload: new CesiumEvent() } as unknown as Cesium3DTileset;
    const index = new OsmBuildingCoverageIndex(tileset);
    const reads: string[] = [];
    let propertyListReads = 0;
    const tags = ["name", "building", "height", "roof:shape", "source", "start_date"];
    const feature = (id: number | string, properties = ["elementId", "elementType", ...tags]) => ({
      getPropertyIds: () => {
        propertyListReads += 1;
        return properties;
      },
      getProperty: (property: string) => {
        reads.push(property);
        if (!properties.includes(property)) return undefined;
        if (property === "elementType") return "way";
        if (property === "elementId" || property === "osm_id") return id;
        return "x";
      }
    });
    const features = [
      ...Array.from({ length: 50 }, (_, item) => feature(1_000 + item)),
      // A feature whose own schema differs is still identified, alone.
      feature("relation/77", ["osm_id", ...tags])
    ];
    tileVisible.raiseEvent({
      content: { featuresLength: features.length, getFeature: (item: number) => features[item] }
    });
    expect(index.matchedIdentityCount).toBe(51);
    expect(index.presentIds).toContain("w1000");
    expect(index.presentIds).toContain("r77");
    // Once for the tile's schema, once for the feature that needed its own, and
    // once for the development schema log; never per feature.
    expect(propertyListReads).toBeLessThanOrEqual(3);
    // No tag is ever read: only identities (and the element type of numeric ids).
    expect(
      reads.every((property) => ["elementId", "elementType", "osm_id"].includes(property))
    ).toBe(true);
    index.destroy();
  });
});
