import { describe, expect, it } from "vitest";
import { HydroLakeField, type HydroLakeTile } from "../../src/world/hydrology/HydroLakeField";

const tile: HydroLakeTile = {
  address: { z: 8, x: 75, y: 96 },
  source: "HydroLAKES",
  generatedAt: "2026-08-12T00:00:00Z",
  lakes: [
    {
      id: "hydrolakes:42",
      sourceRecordId: "42",
      reservoir: true,
      areaSquareKilometers: 2.5,
      elevationMeters: 315,
      averageDepthMeters: 8.2,
      polygons: [
        {
          outer: [
            { latitude: 40.71, longitude: -74.01 },
            { latitude: 40.71, longitude: -74 },
            { latitude: 40.72, longitude: -74 },
            { latitude: 40.72, longitude: -74.01 },
            { latitude: 40.71, longitude: -74.01 }
          ]
        }
      ]
    }
  ]
};

describe("HydroLakeField", () => {
  it("preserves real lake identity and values while sampling polygons", () => {
    const field = new HydroLakeField();
    field.install(tile);
    expect(field.sampleAt(40.715, -74.005)).toMatchObject({
      wet: true,
      kind: "reservoir",
      source: "hydrolakes",
      lakeId: "hydrolakes:42",
      surfaceElevationMeters: 315,
      depthMeters: 8.2
    });
    expect(field.sampleAt(40.8, -74.005)).toBeNull();
  });

  it("keeps duplicated cross-tile identity until its final owner leaves", () => {
    const field = new HydroLakeField();
    field.install(tile);
    field.install({ ...tile, address: { z: 8, x: 76, y: 96 } });
    field.remove(tile.address);
    expect(field.lakeCount).toBe(1);
    field.remove({ z: 8, x: 76, y: 96 });
    expect(field.lakeCount).toBe(0);
  });
});
