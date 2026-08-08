import * as THREE from "three";
import { BiomeSystem } from "./biome/BiomeSystem";
import { getHeight as getProceduralHeight } from "./biome/heightField";
import { wrapLongitudeDeg, clampLatitudeDeg } from "./GeoCoordinates";

export interface TileKey {
  zoom: number;
  x: number;
  y: number;
}

export interface TerrainTileData {
  key: TileKey;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  width: number;
  height: number;
  elevations: Float32Array; // Row-major height values in metres MSL
}

export interface EarthTileProvider {
  /** Name of the active provider */
  readonly name: string;
  /** Fetch or generate elevation data for a given tile key */
  getElevationTile(key: TileKey): Promise<TerrainTileData>;
  /** Get terrain height at specific lat/lon in metres MSL */
  getHeightAt(latDeg: number, lonDeg: number): number;
  /** Optional exclusion used by near-field vegetation (airfields, clearings). */
  vegetationAllowedAt?(latDeg: number, lonDeg: number): boolean;
}

/**
 * Vertex density for one geographic terrain tile.
 *
 * The old near-field renderer used roughly 21 m between vertices. Keeping every
 * globe tile at 65x65 meant descending toward a mountain never revealed more
 * geometry: around the Alps a zoom-13 tile still had ~50 m spacing. The final
 * two LODs now converge on the old near-field density while high altitude tiles
 * remain cheap.
 */
export function terrainGridResolution(zoom: number): number {
  if (zoom <= 3) return 17;
  if (zoom <= 6) return 33;
  if (zoom <= 9) return 65;
  if (zoom <= 12) return 97;
  return 129;
}

import { LandMaskProvider } from "./LandMaskProvider";

/**
 * Offline / Procedural Earth Provider
 *
 * Maps deterministic BiomeSystem terrain heights onto the WGS84 ellipsoid.
 * Operates with zero network dependencies and respects LandMaskProvider for
 * continent/ocean separation.
 */
/**
 * A runway footprint defined in geodetic space. The globe samples elevation by
 * latitude/longitude, so airfield flattening has to be expressed the same way —
 * flattening in render-local metres (as the old flat world did) never touched
 * the globe tiles at all, which is why runways floated over the terrain.
 */
/**
 * A runway footprint defined in geodetic space. The globe samples elevation by
 * latitude/longitude, so airfield flattening has to be expressed the same way —
 * flattening in render-local metres (as the old flat world did) never touched
 * the globe tiles at all, which is why runways floated over the terrain.
 */
export interface GeodeticAirfield {
  latitude: number;
  longitude: number;
  /** Elevation the footprint is flattened toward, metres MSL. */
  elevationMSL: number;
  /** Fully flat within this radius, metres. */
  flatRadiusMeters: number;
  /** Blends back to natural terrain by this radius, metres. */
  blendRadiusMeters: number;
  /** Surveyed runway corridors; each is graded independently along its slope. */
  runways?: GeodeticRunwayCorridor[];
  /** Engineered terminal/apron plates that may sit far from the airport reference. */
  facilityPads?: GeodeticFacilityPad[];
}

export interface GeodeticFacilityPad {
  latitude: number;
  longitude: number;
  elevationMSL: number;
  flatRadiusMeters: number;
  blendRadiusMeters: number;
}

export interface GeodeticRunwayCorridor {
  leLatitude: number;
  leLongitude: number;
  heLatitude: number;
  heLongitude: number;
  leElevationMSL: number;
  heElevationMSL: number;
  widthMeters: number;
}

export class ProceduralEarthProvider implements EarthTileProvider {
  readonly name = "Procedural-WGS84";
  private readonly biomeSys: BiomeSystem;
  private readonly seed: number;
  private readonly landMask = new LandMaskProvider();

  constructor(seed = 42_007) {
    this.seed = seed;
    this.biomeSys = new BiomeSystem(seed);
  }

  getHeightAt(latDeg: number, lonDeg: number): number {
    const lat = clampLatitudeDeg(latDeg);
    const lon = wrapLongitudeDeg(lonDeg);

    const surface = this.landMask.getSurfaceType(lat, lon);

    const metersPerDegLat = 111320;
    const metersPerDegLon = metersPerDegLat * Math.cos(THREE.MathUtils.degToRad(lat));
    const wx = lon * metersPerDegLon;
    const wz = lat * metersPerDegLat;

    const rawHeight = getProceduralHeight(wx, wz, this.biomeSys, this.seed);

    if (surface === "land" || surface === "coastline") {
      // Guaranteed land above sea level.
      return Math.max(8, Math.abs(rawHeight) + 12);
    }
    if (surface === "ocean_shallow") {
      return -35 + Math.min(0, rawHeight * 0.1);
    }
    return -180 + Math.min(0, rawHeight * 0.1);
  }

  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    const resolution = terrainGridResolution(key.zoom);
    const count = resolution * resolution;
    const elevations = new Float32Array(count);

    // Tile bounding box in degrees. Longitude spans 360°, latitude 180° — the
    // same split GlobeQuadtree.tileBoundsForKey uses. Using 360° for latitude
    // (as this did) made every tile twice as tall as its own center expected,
    // which stacked tiles on top of each other.
    const tiles = Math.pow(2, key.zoom);
    const lonStep = 360 / tiles;
    const latStep = 180 / tiles;
    const minLon = -180 + key.x * lonStep;
    const maxLon = minLon + lonStep;
    const maxLat = 90 - key.y * latStep;
    const minLat = maxLat - latStep;

    let idx = 0;
    for (let r = 0; r < resolution; r += 1) {
      const v = r / (resolution - 1);
      const lat = maxLat - v * (maxLat - minLat);
      for (let c = 0; c < resolution; c += 1) {
        const u = c / (resolution - 1);
        const lon = minLon + u * (maxLon - minLon);
        elevations[idx] = this.getHeightAt(lat, lon);
        idx += 1;
      }
    }

    return {
      key,
      bounds: { minLat, maxLat, minLon, maxLon },
      width: resolution,
      height: resolution,
      elevations
    };
  }
}
