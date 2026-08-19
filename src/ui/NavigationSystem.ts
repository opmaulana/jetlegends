import {
  haversineDistance,
  initialBearing,
  type GeodeticCoord
} from "../world/GeoCoordinates";
import { SEED_AIRPORTS, type RealAirportSite } from "../world/airport/AirportRegistry";

export interface NavState {
  nearestAirport: RealAirportSite | null;
  activeDestination: RealAirportSite | null;
  distanceMetres: number;
  bearingDeg: number;
  localizerDev: number; // -1 (left of beam) .. +1 (right of beam)
  glideslopeDev: number; // -1 (below beam) .. +1 (above beam)
}

/**
 * Geodetic Navigation & ILS Deviation Computer
 */
export class NavigationSystem {
  private activeDestination: RealAirportSite | null = null;

  constructor() {
    // No destination until something explicitly selects one. `compute` falls
    // back to the nearest airport, so the NAV readout still reads sensibly at
    // the departure field — whereas seeding a fixed airport meant a player who
    // never chose a destination was navigating to JFK from anywhere on Earth.
    this.activeDestination = null;
  }

  setDestination(airport: RealAirportSite | null): void {
    this.activeDestination = airport;
  }

  getDestination(): RealAirportSite | null {
    return this.activeDestination;
  }

  /** Compute navigation telemetry given current aircraft geodetic position & heading */
  compute(currentGeo: GeodeticCoord, currentHeadingDeg: number): NavState {
    void currentHeadingDeg;
    const nearest = this.findNearestAirport(currentGeo);
    const dest = this.activeDestination ?? nearest;

    if (!dest) {
      return {
        nearestAirport: null,
        activeDestination: null,
        distanceMetres: 0,
        bearingDeg: 0,
        localizerDev: 0,
        glideslopeDev: 0
      };
    }

    const distanceMetres = haversineDistance(currentGeo, dest.geodetic);
    const bearingDeg = initialBearing(currentGeo, dest.geodetic);

    // Compute Localizer Deviation: difference between runway heading and aircraft bearing to threshold
    const rwyHeadingDeg = (dest.headingRad * 180) / Math.PI;
    const angleDiff = (bearingDeg - rwyHeadingDeg + 540) % 360 - 180;
    // Localizer full-scale deflection is typically +/- 2.5 degrees
    const localizerDev = Math.max(-1, Math.min(1, angleDiff / 2.5));

    // Compute Glideslope Deviation: target glide angle = 3.0 degrees
    const targetAngleRad = ((dest.glideslopeAngleDeg ?? 3.0) * Math.PI) / 180;
    const altitudeAboveRwy = Math.max(0, currentGeo.altitude - dest.geodetic.altitude);
    const actualAngleRad = Math.atan2(altitudeAboveRwy, Math.max(1, distanceMetres));

    const slopeDiffDeg = ((actualAngleRad - targetAngleRad) * 180) / Math.PI;
    // Glideslope full-scale deflection is typically +/- 0.7 degrees
    const glideslopeDev = Math.max(-1, Math.min(1, slopeDiffDeg / 0.7));

    return {
      nearestAirport: nearest,
      activeDestination: dest,
      distanceMetres,
      bearingDeg,
      localizerDev,
      glideslopeDev
    };
  }

  findNearestAirport(currentGeo: GeodeticCoord): RealAirportSite | null {
    let best: RealAirportSite | null = null;
    let bestDist = Infinity;

    for (const airport of SEED_AIRPORTS) {
      const dist = haversineDistance(currentGeo, airport.geodetic);
      if (dist < bestDist) {
        bestDist = dist;
        best = airport;
      }
    }
    return best;
  }
}
