import { wrapLongitudeDeg, clampLatitudeDeg } from "./GeoCoordinates";

export type LandCoverType =
  | "forest"
  | "grassland"
  | "desert"
  | "snow"
  | "urban"
  | "water"
  | "rock";

/**
 * Global Land Cover Provider
 *
 * Provides land cover classification (Forest, Grassland, Desert, Snow, Urban, Rock, Water)
 * based on latitude, altitude, and biome regions.
 */
export class LandCoverProvider {
  getLandCover(latDeg: number, lonDeg: number, altitudeMSL: number): LandCoverType {
    const lat = Math.abs(clampLatitudeDeg(latDeg));
    const lon = wrapLongitudeDeg(lonDeg);

    if (altitudeMSL < 0) return "water";
    if (altitudeMSL > 3000 || lat > 70) return "snow";
    if (altitudeMSL > 2000) return "rock";

    // Equatorial/desert belts
    if (lat > 15 && lat < 35 && ((lon > -15 && lon < 50) || (lon > 40 && lon < 70))) {
      return "desert"; // Sahara / Arabian desert belt
    }

    if (lat < 15) return "forest"; // Tropical forest belt
    if (lat > 50) return "forest"; // Boreal forest belt

    return "grassland";
  }
}
