import { wrapLongitudeDeg, clampLatitudeDeg } from "./GeoCoordinates";

export type SurfaceType = "land" | "ocean_deep" | "ocean_shallow" | "coastline";

/**
 * Land/Ocean Mask Provider
 *
 * Deterministically classifies coordinates as land or ocean based on geographic
 * position, island chains, and continental boundaries.
 */
export class LandMaskProvider {
  /**
   * Determine surface classification at (latDeg, lonDeg).
   */
  getSurfaceType(latDeg: number, lonDeg: number): SurfaceType {
    const lat = clampLatitudeDeg(latDeg);
    const lon = wrapLongitudeDeg(lonDeg);

    // Major ocean basins approximation
    const isPacific = lat > -60 && lat < 60 && (lon > 120 || lon < -70);
    const isAtlantic = lat > -50 && lat < 70 && lon > -70 && lon < 20;
    const isIndian = lat > -50 && lat < 30 && lon > 20 && lon < 120;
    const isSouthern = lat <= -60;
    const isArctic = lat >= 75;

    // Coastline buffer check (simplified distance-to-land function)
    const landDistance = this.approximateLandDistance(lat, lon);

    if (landDistance < 0.05) return "coastline";
    if (landDistance < 0.3 && (isPacific || isAtlantic || isIndian)) return "ocean_shallow";
    if (isPacific || isAtlantic || isIndian || isSouthern || isArctic) return "ocean_deep";

    return "land";
  }

  private approximateLandDistance(lat: number, lon: number): number {
    // Distance heuristic based on major continental landmasses (North America, Eurasia, Africa, Australia, South America, Antarctica)
    const continents = [
      { lat: 40, lon: -100, rad: 30 }, // North America
      { lat: -15, lon: -60, rad: 25 }, // South America
      { lat: 50, lon: 60, rad: 45 },  // Eurasia
      { lat: 5, lon: 20, rad: 30 },   // Africa
      { lat: -25, lon: 135, rad: 20 },// Australia
      { lat: -80, lon: 0, rad: 25 }   // Antarctica
    ];

    let minDist = 180;
    for (const c of continents) {
      const d = Math.hypot(lat - c.lat, lon - c.lon) - c.rad;
      if (d < minDist) minDist = d;
    }
    return Math.max(0, minDist);
  }
}
