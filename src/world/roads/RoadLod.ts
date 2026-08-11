import type { RoadClass } from "./RoadGraph";

export type RoadLod = "hidden" | "far" | "mid" | "near";

export const ROAD_SURFACE_BIAS_METERS = 0.06;

const LOCAL_DRIVABLE = new Set<RoadClass>([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "residential",
  "living_street",
  "unclassified",
  "service"
]);

const VISIBILITY_MULTIPLIER: Record<RoadClass, number> = {
  motorway: 2.4,
  trunk: 2.1,
  primary: 1.8,
  secondary: 1.5,
  tertiary: 1.25,
  residential: 1,
  living_street: 0.85,
  unclassified: 0.85,
  service: 0.7,
  pedestrian: 0.55,
  footway: 0.45,
  steps: 0.35,
  path: 0.4,
  track: 0.65,
  cycleway: 0.5,
  bridleway: 0.4,
  unknown: 0.65
};

export function roadLodFor(
  roadClass: RoadClass,
  widthMeters: number,
  groundMetresPerPixel: number
): RoadLod {
  if (!Number.isFinite(groundMetresPerPixel) || groundMetresPerPixel <= 0) return "hidden";
  const projectedPixels = (widthMeters / groundMetresPerPixel) * VISIBILITY_MULTIPLIER[roadClass];
  if (projectedPixels < 0.2) return "hidden";
  if (projectedPixels < 0.65) return "far";
  if (projectedPixels < 2.5) return "mid";
  return "near";
}

export function roadPixelWidth(widthMeters: number, groundMetresPerPixel: number): number {
  // GroundPolylineGeometry consumes screen pixels. The old 24 px ceiling made
  // a 16 m motorway, an 11 m arterial and a 6 m residential street converge at
  // the 0.2 m/px regression pose. Preserve class width hierarchy locally while
  // retaining a hard fill-rate bound.
  return Math.max(1, Math.min(64, widthMeters / Math.max(0.2, groundMetresPerPixel)));
}

/**
 * A high-refresh target may remove micro detail, but it may not make a road
 * cease to exist when the camera can resolve its pavement. This predicate is
 * deliberately independent from lamps, shoulders and markings.
 */
export function roadSurfaceEnabledAt(
  roadClass: RoadClass,
  groundMetresPerPixel: number,
  quality: "low" | "medium" | "high" | "ultra",
  roadDetail: number
): boolean {
  if (groundMetresPerPixel <= 0.75 && LOCAL_DRIVABLE.has(roadClass)) return true;
  if (roadDetail < 0.52) {
    return ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(roadClass);
  }
  if (quality === "ultra") {
    return !["footway", "steps", "path", "cycleway", "bridleway"].includes(roadClass);
  }
  if (quality === "high") {
    return ![
      "service",
      "pedestrian",
      "footway",
      "steps",
      "path",
      "track",
      "cycleway",
      "bridleway"
    ].includes(roadClass);
  }
  if (quality === "medium") {
    return ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "unclassified"].includes(roadClass) && roadDetail >= 0.5;
  }
  return ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(roadClass);
}
