import type { RoadClass } from "./RoadGraph";

export type RoadLod = "hidden" | "far" | "mid" | "near";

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
  return Math.max(1, Math.min(24, widthMeters / Math.max(0.25, groundMetresPerPixel)));
}
