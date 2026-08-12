import { describe, expect, it } from "vitest";
import { SemanticWaterField } from "../../src/world/hydrology/SemanticWaterField";

describe("Overture semantic water", () => {
  it("provides the geographic ocean authority used by the curved overlay mask", () => {
    const field = new SemanticWaterField();
    field.install({ z: 10, x: 301, y: 385 }, [
      {
        id: "overture:water:harbour",
        subtype: "ocean",
        geometry: {
          type: "Polygon",
          polygons: [
            {
              outer: [
                { longitude: -74.02, latitude: 40.7 },
                { longitude: -74, latitude: 40.7 },
                { longitude: -74, latitude: 40.705 },
                { longitude: -74.02, latitude: 40.705 },
                { longitude: -74.02, latitude: 40.7 }
              ],
              holes: []
            }
          ]
        }
      }
    ]);
    expect(field.sampleAt(40.702, -74.01)).toMatchObject({
      wet: true,
      kind: "ocean",
      source: "semantic",
      waterIdentity: "overture:water:harbour",
      saltFreshContext: "salt"
    });
    expect(field.sampleAt(40.72, -74.01)).toBeNull();
  });
});
