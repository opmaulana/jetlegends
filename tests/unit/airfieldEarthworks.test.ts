import { describe, expect, it } from "vitest";
import type { EarthTileProvider, TerrainTileData, TileKey } from "../../src/world/EarthTileProvider";
import { FlattenedElevationProvider } from "../../src/world/FlattenedElevationProvider";

class ConstantTerrain implements EarthTileProvider {
  readonly name = "constant";
  getHeightAt(): number { return 1_000; }
  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    return {
      key,
      bounds: { minLat: -1, maxLat: 1, minLon: -1, maxLon: 1 },
      width: 2,
      height: 2,
      elevations: new Float32Array([1_000, 1_000, 1_000, 1_000])
    };
  }
}

describe("surveyed runway earthworks", () => {
  function provider(): FlattenedElevationProvider {
    const flattened = new FlattenedElevationProvider(new ConstantTerrain());
    flattened.setAirfields([{
      latitude: 0,
      longitude: 0,
      elevationMSL: 150,
      flatRadiusMeters: 10,
      blendRadiusMeters: 20,
      facilityPads: [{
        latitude: 0.01,
        longitude: 0.01,
        elevationMSL: 175,
        flatRadiusMeters: 80,
        blendRadiusMeters: 160
      }],
      runways: [{
        leLatitude: -0.0045,
        leLongitude: 0,
        heLatitude: 0.0045,
        heLongitude: 0,
        leElevationMSL: 100,
        heElevationMSL: 200,
        widthMeters: 30
      }]
    }]);
    return flattened;
  }

  it("grades the runway along its surveyed endpoint elevations", () => {
    const flattened = provider();
    expect(flattened.getHeightAt(-0.0045, 0)).toBeCloseTo(100, 3);
    expect(flattened.getHeightAt(0, 0)).toBeCloseTo(150, 3);
    expect(flattened.getHeightAt(0.0045, 0)).toBeCloseTo(200, 3);
  });

  it("leaves natural terrain outside the runway cut-and-fill corridor", () => {
    expect(provider().getHeightAt(0.003, 0.003)).toBeCloseTo(1_000, 3);
  });

  it("clears vegetation along a remote runway threshold, not only the airport reference point", () => {
    expect(provider().vegetationAllowedAt(0.004, 0)).toBe(false);
  });

  it("grades a remote terminal plate independently of the airport reference", () => {
    const flattened = provider();
    expect(flattened.getHeightAt(0.01, 0.01)).toBeCloseTo(175, 3);
    expect(flattened.vegetationAllowedAt(0.01, 0.01)).toBe(false);
  });
});
