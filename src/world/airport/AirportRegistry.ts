import * as THREE from "three";
import { rebaseRenderPosition } from "../../game/FloatingOrigin";
import {
  headingToRenderYaw,
  renderYawToHeading,
  type ECEFCoord,
  type GeodeticCoord
} from "../GeoCoordinates";

export interface RealAirportSite {
  id: string;
  icao: string;
  iata?: string;
  name: string;
  geodetic: GeodeticCoord;
  headingRad: number; // Runway heading in radians (0 = North, PI/2 = East)
  runwayLengthMeters: number;
  runwayWidthMeters: number;
  runwayName: string;
  ilsFrequencyMHz?: number;
  glideslopeAngleDeg?: number; // Default 3.0°
  flatRadiusMeters: number;
  blendRadiusMeters: number;
}

/** Seed database of major international airports */
export const SEED_AIRPORTS: RealAirportSite[] = [
  {
    id: "kjfk",
    icao: "KJFK",
    iata: "JFK",
    name: "John F. Kennedy Intl Airport",
    geodetic: { latitude: 40.6413, longitude: -73.7781, altitude: 4 },
    headingRad: (130 * Math.PI) / 180,
    runwayLengthMeters: 4423,
    runwayWidthMeters: 60,
    runwayName: "13L",
    ilsFrequencyMHz: 110.9,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2500,
    blendRadiusMeters: 4500
  },
  {
    id: "klax",
    icao: "KLAX",
    iata: "LAX",
    name: "Los Angeles Intl Airport",
    geodetic: { latitude: 33.9425, longitude: -118.4081, altitude: 38 },
    headingRad: (250 * Math.PI) / 180,
    runwayLengthMeters: 3685,
    runwayWidthMeters: 60,
    runwayName: "25L",
    ilsFrequencyMHz: 109.9,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2200,
    blendRadiusMeters: 4000
  },
  {
    id: "ksfo",
    icao: "KSFO",
    iata: "SFO",
    name: "San Francisco Intl Airport",
    geodetic: { latitude: 37.6188, longitude: -122.375, altitude: 4 },
    headingRad: (280 * Math.PI) / 180,
    runwayLengthMeters: 3505,
    runwayWidthMeters: 60,
    runwayName: "28L",
    ilsFrequencyMHz: 109.55,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2000,
    blendRadiusMeters: 3800
  },
  {
    id: "egll",
    icao: "EGLL",
    iata: "LHR",
    name: "London Heathrow Airport",
    geodetic: { latitude: 51.47, longitude: -0.4543, altitude: 25 },
    headingRad: (270 * Math.PI) / 180,
    runwayLengthMeters: 3658,
    runwayWidthMeters: 50,
    runwayName: "27L",
    ilsFrequencyMHz: 109.5,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2200,
    blendRadiusMeters: 4000
  },
  {
    id: "ehrd",
    icao: "EHRD",
    iata: "RTM",
    name: "Rotterdam The Hague Airport",
    geodetic: { latitude: 51.9569, longitude: 4.4372, altitude: -4 },
    headingRad: (57 * Math.PI) / 180,
    runwayLengthMeters: 2200,
    runwayWidthMeters: 45,
    runwayName: "06",
    ilsFrequencyMHz: 110.3,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 1600,
    blendRadiusMeters: 3200
  },
  {
    id: "lfpg",
    icao: "LFPG",
    iata: "CDG",
    name: "Paris Charles de Gaulle Airport",
    geodetic: { latitude: 49.0097, longitude: 2.5479, altitude: 119 },
    headingRad: (268 * Math.PI) / 180,
    runwayLengthMeters: 4200,
    runwayWidthMeters: 60,
    runwayName: "27L",
    ilsFrequencyMHz: 110.3,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2400,
    blendRadiusMeters: 4200
  },
  {
    id: "eddf",
    icao: "EDDF",
    iata: "FRA",
    name: "Frankfurt Airport",
    geodetic: { latitude: 50.0379, longitude: 8.5622, altitude: 111 },
    headingRad: (249 * Math.PI) / 180,
    runwayLengthMeters: 4000,
    runwayWidthMeters: 60,
    runwayName: "25R",
    ilsFrequencyMHz: 109.9,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2300,
    blendRadiusMeters: 4100
  },
  {
    id: "omdb",
    icao: "OMDB",
    iata: "DXB",
    name: "Dubai Intl Airport",
    geodetic: { latitude: 25.2532, longitude: 55.3657, altitude: 19 },
    headingRad: (300 * Math.PI) / 180,
    runwayLengthMeters: 4500,
    runwayWidthMeters: 60,
    runwayName: "30L",
    ilsFrequencyMHz: 110.1,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2500,
    blendRadiusMeters: 4500
  },
  {
    id: "wsss",
    icao: "WSSS",
    iata: "SIN",
    name: "Singapore Changi Airport",
    geodetic: { latitude: 1.3644, longitude: 103.9915, altitude: 7 },
    headingRad: (20 * Math.PI) / 180,
    runwayLengthMeters: 4000,
    runwayWidthMeters: 60,
    runwayName: "02L",
    ilsFrequencyMHz: 109.7,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2300,
    blendRadiusMeters: 4200
  },
  {
    id: "rjtt",
    icao: "RJTT",
    iata: "HND",
    name: "Tokyo Haneda Airport",
    geodetic: { latitude: 35.5494, longitude: 139.7798, altitude: 11 },
    headingRad: (337 * Math.PI) / 180,
    runwayLengthMeters: 3360,
    runwayWidthMeters: 60,
    runwayName: "34L",
    ilsFrequencyMHz: 111.7,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2000,
    blendRadiusMeters: 3800
  },
  {
    id: "yssy",
    icao: "YSSY",
    iata: "SYD",
    name: "Sydney Kingsford Smith Airport",
    geodetic: { latitude: -33.9461, longitude: 151.1772, altitude: 6 },
    headingRad: (335 * Math.PI) / 180,
    runwayLengthMeters: 3962,
    runwayWidthMeters: 45,
    runwayName: "34L",
    ilsFrequencyMHz: 110.1,
    glideslopeAngleDeg: 3.0,
    flatRadiusMeters: 2200,
    blendRadiusMeters: 4000
  }
];

export interface AirportSite {
  id: string;
  x: number;
  z: number;
  elevation: number;
  heading: number;
  runwayLength: number;
  runwayWidth: number;
  flatRadius: number;
  blendRadius: number;
  /** Real runways, positioned in metres east/north of the airport reference. */
  runways?: AirportRunwaySite[];
  name?: string;
  iata?: string;
  airportClass?: "large" | "medium" | "small";
}

export interface AirportRunwaySite {
  id: string;
  x: number;
  z: number;
  heading: number;
  length: number;
  width: number;
  surface: string;
  lighted: boolean;
  /** Endpoint heights relative to AirportSite.elevation, in render metres. */
  leElevation: number;
  heElevation: number;
}

/** A runway threshold in render-local ENU metres (X east, Z north). */
export interface ThresholdPoint {
  x: number;
  z: number;
}

/**
 * Derive a runway slab's centre, length and yaw from its two thresholds.
 *
 * Both must come from the *same* source, because the catalog's fields measure
 * different things:
 *
 * - `lengthM` is the full **pavement** length, including displaced thresholds
 *   and stopways.
 * - `leLat`/`heLat` are the **threshold** positions, which is where the runway
 *   markings actually are.
 *
 * Mixing them — centring on the threshold midpoint but sizing by pavement
 * length — overshoots symmetrically by half the difference. At Dubai (OMDB
 * 12R/30L: 4447 m declared vs 3600 m between thresholds) that put each end
 * 424 m beyond the real runway. Deriving everything from the endpoints keeps
 * the slab on the markings.
 *
 * Yaw uses `atan2(east, north)`, a compass bearing clockwise from north, which
 * is what a Three.js rotation about +Y expects: it sends +Z (north) to
 * (sin a, 0, cos a).
 */
export function runwayGeometryFromThresholds(
  le: ThresholdPoint,
  he: ThresholdPoint,
  fallbackLength: number,
  fallbackHeadingRad: number
): { x: number; z: number; length: number; heading: number } {
  const deltaX = he.x - le.x;
  const deltaZ = he.z - le.z;
  const spanned = Math.hypot(deltaX, deltaZ);

  // Guard against records whose two thresholds are identical or absent; a few
  // hundred entries in the catalog carry placeholder coordinates.
  if (!Number.isFinite(spanned) || spanned < 100) {
    return {
      x: (le.x + he.x) * 0.5,
      z: (le.z + he.z) * 0.5,
      length: fallbackLength,
      heading: fallbackHeadingRad
    };
  }

  return {
    x: (le.x + he.x) * 0.5,
    z: (le.z + he.z) * 0.5,
    length: spanned,
    // A *compass* heading, like the fallback above it. The thresholds are
    // render-local, where +X is west, so the east component is −deltaX. Left as
    // `atan2(deltaX, deltaZ)` this returned a render-frame yaw while the
    // fallback returned a compass bearing — two different angles out of one
    // function, and the spawn was whichever branch happened to run.
    heading: Math.atan2(-deltaX, deltaZ)
  };
}

export function siteRunways(site: AirportSite): AirportRunwaySite[] {
  return site.runways?.length
    ? site.runways
    : [{
        id: "RWY",
        x: 0,
        z: 0,
        heading: site.heading,
        length: site.runwayLength,
        width: site.runwayWidth,
        surface: "asphalt",
        lighted: true,
        leElevation: 0,
        heElevation: 0
      }];
}

const registeredSites: AirportSite[] = [];

export function registerAirport(site: AirportSite): void {
  if (registeredSites.some((existing) => existing.id === site.id)) return;
  registeredSites.push(site);
}

export function getAirports(): readonly AirportSite[] {
  return registeredSites;
}

export function clearAirports(): void {
  registeredSites.length = 0;
}

/**
 * Move the collision/terrain copy of every airport into a new floating-origin
 * frame. Airport meshes already follow the render rebase; without doing the
 * same here, the visible runway and the surface used by tyres silently diverge
 * after a long flight.
 */
export function rebaseAirports(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
  for (const site of registeredSites) {
    const oldSite = new THREE.Vector3(site.x, site.elevation, site.z);
    // Compass headings become render-frame yaw before they lay out geometry.
    const siteYaw = headingToRenderYaw(site.heading);
    const oldHeadingPoint = new THREE.Vector3(
      site.x + Math.sin(siteYaw) * 1000,
      site.elevation,
      site.z + Math.cos(siteYaw) * 1000
    );

    const transformedRunways = siteRunways(site).map((runway) => {
      const runwayYaw = headingToRenderYaw(runway.heading);
      const sin = Math.sin(runwayYaw);
      const cos = Math.cos(runwayYaw);
      const centreX = site.x + runway.x;
      const centreZ = site.z + runway.z;
      const halfLength = runway.length * 0.5;
      const le = rebaseRenderPosition(
        new THREE.Vector3(
          centreX - sin * halfLength,
          site.elevation + runway.leElevation,
          centreZ - cos * halfLength
        ),
        oldOrigin,
        newOrigin
      );
      const he = rebaseRenderPosition(
        new THREE.Vector3(
          centreX + sin * halfLength,
          site.elevation + runway.heElevation,
          centreZ + cos * halfLength
        ),
        oldOrigin,
        newOrigin
      );
      return { runway, le, he };
    });

    const nextSite = rebaseRenderPosition(oldSite, oldOrigin, newOrigin);
    const nextHeadingPoint = rebaseRenderPosition(oldHeadingPoint, oldOrigin, newOrigin);
    site.x = nextSite.x;
    site.z = nextSite.z;
    site.elevation = nextSite.y;
    site.heading = renderYawToHeading(
      Math.atan2(nextHeadingPoint.x - nextSite.x, nextHeadingPoint.z - nextSite.z)
    );

    if (site.runways?.length) {
      for (const { runway, le, he } of transformedRunways) {
        const geometry = runwayGeometryFromThresholds(le, he, runway.length, runway.heading);
        runway.x = geometry.x - site.x;
        runway.z = geometry.z - site.z;
        runway.length = geometry.length;
        runway.heading = geometry.heading;
        runway.leElevation = le.y - site.elevation;
        runway.heElevation = he.y - site.elevation;
      }
    }
  }
}

/** Smootherstep helper */
function smootherstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Flatten terrain elevation toward registered airfield footprints */
export function applyAirportFlattening(x: number, z: number, rawHeight: number): number {
  if (registeredSites.length === 0) return rawHeight;

  let height = rawHeight;
  for (const site of registeredSites) {
    // This runs once per terrain vertex — roughly ten thousand times per chunk,
    // times every registered airfield. Reject on cheap squared distance first;
    // only the handful of samples actually near a runway pay for the sqrt.
    const dx = x - site.x;
    const dz = z - site.z;
    const blendRadius = site.blendRadius;
    if (dx * dx + dz * dz > blendRadius * blendRadius) continue;

    const distance = Math.sqrt(dx * dx + dz * dz);
    const blend = 1 - smootherstep(site.flatRadius, blendRadius, distance);
    height = height + (site.elevation - height) * blend;
  }
  return height;
}

export interface RunwayFix {
  site: AirportSite;
  /** Distance from the low-numbered threshold along the runway centreline, m. */
  alongRunway: number;
  /** Full length of the runway the fix landed on, metres. */
  runwayLength: number;
  lateral: number;
  onRunway: boolean;
  surfaceHeight: number;
  /** Runway heading, radians (0 = North, PI/2 = East), toward the high end. */
  heading: number;
}

export function findRunway(x: number, z: number): RunwayFix | null {
  for (const site of registeredSites) {
    for (const runway of siteRunways(site)) {
      const dx = x - site.x - runway.x;
      const dz = z - site.z - runway.z;
      const cos = Math.cos(runway.heading);
      const sin = Math.sin(runway.heading);
      const along = dx * sin + dz * cos;
      const lateral = dx * cos - dz * sin;

      const halfLength = runway.length / 2;
      const halfWidth = runway.width / 2;
      if (Math.abs(along) <= halfLength && Math.abs(lateral) <= halfWidth) {
        const progress = Math.min(1, Math.max(0, (along + halfLength) / runway.length));
        const surfaceHeight = site.elevation + runway.leElevation +
          (runway.heElevation - runway.leElevation) * progress;
        return {
          site,
          alongRunway: along + halfLength,
          runwayLength: runway.length,
          lateral,
          onRunway: true,
          surfaceHeight,
          heading: runway.heading
        };
      }
    }
  }
  return null;
}

export function runwaySurfaceHeightAt(x: number, z: number): number | null {
  return findRunway(x, z)?.surfaceHeight ?? null;
}
