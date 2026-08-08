import {
  EarthTileProvider,
  GeodeticAirfield,
  TerrainTileData,
  TileKey
} from "./EarthTileProvider";

const METERS_PER_DEG_LAT = 111320;
const RUNWAY_SHOULDER_METERS = 14;
const RUNWAY_GRADE_BLEND_METERS = 85;

function smootherstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Wraps any elevation provider and flattens airfield footprints into it, in
 * geodetic space. Applying this on top of the provider (real DEM or procedural)
 * means the runway you see (a globe tile) and the runway you land on (the
 * collision height) come out of the same function and can never disagree.
 *
 * `rawHeightAt` exposes the natural, un-flattened terrain — used to choose the
 * elevation an airfield should flatten toward, so a runway sits at the local
 * ground level instead of stamping a plateau.
 */
export class FlattenedElevationProvider implements EarthTileProvider {
  readonly name: string;
  private airfields: GeodeticAirfield[] = [];

  constructor(private readonly inner: EarthTileProvider) {
    this.name = inner.name;
  }

  setAirfields(fields: GeodeticAirfield[]): void {
    this.airfields = fields;
  }

  rawHeightAt(latDeg: number, lonDeg: number): number {
    return this.inner.getHeightAt(latDeg, lonDeg);
  }

  getHeightAt(latDeg: number, lonDeg: number): number {
    return this.flatten(latDeg, lonDeg, this.inner.getHeightAt(latDeg, lonDeg));
  }

  vegetationAllowedAt(latDeg: number, lonDeg: number): boolean {
    for (const field of this.airfields) {
      const { north: dLat, east: dLon } = this.localMeters(field, latDeg, lonDeg);
      if (Math.hypot(dLat, dLon) <= field.blendRadiusMeters) return false;
      for (const pad of field.facilityPads ?? []) {
        const dLatPad = (latDeg - pad.latitude) * METERS_PER_DEG_LAT;
        const dLonPad = (lonDeg - pad.longitude) * METERS_PER_DEG_LAT
          * Math.cos((pad.latitude * Math.PI) / 180);
        if (Math.hypot(dLatPad, dLonPad) <= pad.blendRadiusMeters) return false;
      }
      for (const runway of field.runways ?? []) {
        const corridor = this.runwaySample(field, runway, dLon, dLat);
        if (corridor.distance <= runway.widthMeters / 2 + RUNWAY_GRADE_BLEND_METERS) return false;
      }
    }
    return this.inner.vegetationAllowedAt?.(latDeg, lonDeg) ?? true;
  }

  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    const tile = await this.inner.getElevationTile(key);
    if (this.airfields.length === 0) return tile;

    const { bounds, width, height } = tile;
    // Flatten into a copy. The inner provider may hand back an array it still
    // owns — a cache returns the same object on every hit — and flattening in
    // place would then re-apply the runway plateau to the same data on each
    // request, dragging the surrounding terrain toward the airfield elevation a
    // little more every time the tile is rebuilt.
    const elevations = new Float32Array(tile.elevations);
    let index = 0;
    for (let r = 0; r < height; r += 1) {
      const v = r / (height - 1);
      const lat = bounds.maxLat - v * (bounds.maxLat - bounds.minLat);
      for (let c = 0; c < width; c += 1) {
        const u = c / (width - 1);
        const lon = bounds.minLon + u * (bounds.maxLon - bounds.minLon);
        elevations[index] = this.flatten(lat, lon, elevations[index]);
        index += 1;
      }
    }
    return { ...tile, elevations };
  }

  private flatten(lat: number, lon: number, height: number): number {
    let out = height;
    for (const field of this.airfields) {
      const { north: dLat, east: dLon } = this.localMeters(field, lat, lon);
      const distance = Math.hypot(dLat, dLon);
      if (distance <= field.blendRadiusMeters) {
        const blend = 1 - smootherstep(field.flatRadiusMeters, field.blendRadiusMeters, distance);
        out = out + (field.elevationMSL - out) * blend;
      }

      for (const pad of field.facilityPads ?? []) {
        const dLatPad = (lat - pad.latitude) * METERS_PER_DEG_LAT;
        const dLonPad = (lon - pad.longitude) * METERS_PER_DEG_LAT
          * Math.cos((pad.latitude * Math.PI) / 180);
        const padDistance = Math.hypot(dLatPad, dLonPad);
        if (padDistance > pad.blendRadiusMeters) continue;
        const blend = 1 - smootherstep(pad.flatRadiusMeters, pad.blendRadiusMeters, padDistance);
        out += (pad.elevationMSL - out) * blend;
      }

      // Grade the actual runway rectangle, not one generic circular plateau.
      // This preserves Lukla's sloped strip and supports separated/crossing
      // runways at large airports without bulldozing all terrain between them.
      for (const runway of field.runways ?? []) {
        const sample = this.runwaySample(field, runway, dLon, dLat);
        const flatEdge = runway.widthMeters / 2 + RUNWAY_SHOULDER_METERS;
        const blendEdge = runway.widthMeters / 2 + RUNWAY_GRADE_BLEND_METERS;
        if (sample.distance > blendEdge) continue;
        const blend = 1 - smootherstep(flatEdge, blendEdge, sample.distance);
        const elevation = runway.leElevationMSL
          + (runway.heElevationMSL - runway.leElevationMSL) * sample.along;
        out += (elevation - out) * blend;
      }
    }
    return out;
  }

  private localMeters(
    field: GeodeticAirfield,
    latitude: number,
    longitude: number
  ): { east: number; north: number } {
    const latitudeRadians = (field.latitude * Math.PI) / 180;
    return {
      east: (longitude - field.longitude) * METERS_PER_DEG_LAT * Math.cos(latitudeRadians),
      north: (latitude - field.latitude) * METERS_PER_DEG_LAT
    };
  }

  private runwaySample(
    field: GeodeticAirfield,
    runway: NonNullable<GeodeticAirfield["runways"]>[number],
    east: number,
    north: number
  ): { distance: number; along: number } {
    const le = this.localMeters(field, runway.leLatitude, runway.leLongitude);
    const he = this.localMeters(field, runway.heLatitude, runway.heLongitude);
    const dx = he.east - le.east;
    const dz = he.north - le.north;
    const lengthSquared = Math.max(1, dx * dx + dz * dz);
    const along = Math.min(1, Math.max(0, ((east - le.east) * dx + (north - le.north) * dz) / lengthSquared));
    const closestEast = le.east + dx * along;
    const closestNorth = le.north + dz * along;
    return { distance: Math.hypot(east - closestEast, north - closestNorth), along };
  }
}
