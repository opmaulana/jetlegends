/**
 * Canonical Altitude API
 *
 * Single source of truth for all altitude-related values. Every system that
 * needs altitude (HUD, flight dynamics, atmosphere, landing logic, camera,
 * debug) must read from this API rather than deriving altitude from render-local
 * Y coordinates.
 *
 * Altitude is defined relative to the WGS84 ellipsoid (approximation of MSL).
 * AGL is computed as the difference between geodetic altitude and terrain
 * elevation at the aircraft's geographic position.
 */

export interface AltitudeState {
  /** Geodetic altitude above WGS84 ellipsoid, metres. This is MSL. */
  altitudeMSL: number;
  /** Terrain elevation at the aircraft's lat/lon, metres MSL. */
  terrainElevationMSL: number;
  /** Altitude above ground level = altitudeMSL - terrainElevationMSL. */
  altitudeAGL: number;
  /** Same as AGL for now; could be raycast-derived in the future. */
  radarAltitude: number;
}

/**
 * Compute canonical altitude state from the aircraft's geodetic position and
 * a terrain elevation query.
 *
 * @param geoAltitude - Aircraft geodetic altitude from ecefToGeodetic(), metres.
 * @param terrainMSL - Terrain elevation at aircraft lat/lon from the provider, metres.
 */
export function computeAltitudeState(
  geoAltitude: number,
  terrainMSL: number
): AltitudeState {
  const altitudeMSL = geoAltitude;
  const terrainElevationMSL = terrainMSL;
  const altitudeAGL = Math.max(0, altitudeMSL - terrainElevationMSL);
  return {
    altitudeMSL,
    terrainElevationMSL,
    altitudeAGL,
    radarAltitude: altitudeAGL
  };
}
