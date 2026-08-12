import type { GeoPoint, RoadClass, RoadSegment } from "./RoadGraph";
import { activeRoadFlags, resolveRoadWidth } from "./RoadSemantics";

export type RoadLightFamily =
  | "legacy-amber"
  | "warm-neutral-led"
  | "neutral-led"
  | "highway-neutral"
  | "commercial-mixed"
  | "industrial-high-mast";

export type RoadLightSideLayout = "one-side" | "alternating" | "both-sides" | "median";

export interface RoadLightingProfile {
  stableSeed: number;
  enabled: boolean;
  family: RoadLightFamily;
  spacingMinMeters: number;
  spacingMaxMeters: number;
  sideLayout: RoadLightSideLayout;
  colorCss: string;
  intensity: number;
  outageProbability: number;
}

export interface RoadLightFixture {
  roadSegmentId: string;
  roadClass: RoadClass;
  arcLengthPosition: number;
  side: -1 | 0 | 1;
  fixtureSeed: number;
  point: GeoPoint;
  profile: RoadLightingProfile;
  intensity: number;
  enabled: boolean;
}

const CLASS_PROBABILITY: Record<RoadClass, number> = {
  motorway: 0.82,
  trunk: 0.76,
  primary: 0.7,
  secondary: 0.56,
  tertiary: 0.42,
  residential: 0.3,
  living_street: 0.26,
  unclassified: 0.2,
  service: 0.12,
  pedestrian: 0.08,
  footway: 0,
  steps: 0,
  path: 0,
  track: 0,
  cycleway: 0,
  bridleway: 0,
  unknown: 0.06
};

const CLASS_SPACING: Record<RoadClass, readonly [number, number]> = {
  motorway: [48, 78],
  trunk: [48, 80],
  primary: [40, 70],
  secondary: [50, 90],
  tertiary: [58, 105],
  residential: [68, 120],
  living_street: [72, 130],
  unclassified: [70, 130],
  service: [90, 165],
  pedestrian: [85, 150],
  footway: [120, 180],
  steps: [120, 180],
  path: [140, 220],
  track: [160, 260],
  cycleway: [130, 210],
  bridleway: [160, 260],
  unknown: [90, 160]
};

const FAMILY_COLOR: Record<RoadLightFamily, string> = {
  "legacy-amber": "#ffb24a",
  "warm-neutral-led": "#ffe2a3",
  "neutral-led": "#fff0ce",
  "highway-neutral": "#e9f0ef",
  "commercial-mixed": "#ffd7a0",
  "industrial-high-mast": "#dfeceb"
};

export function roadStableUnit(value: string): number {
  let result = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return (result >>> 0) / 4_294_967_295;
}

function hierarchySeed(segment: RoadSegment): string {
  const point = segment.geometry[0];
  const region = point
    ? `${Math.floor(point.latitude * 2)}:${Math.floor(point.longitude * 2)}`
    : "unknown";
  const district = point
    ? `${Math.floor(point.latitude * 40)}:${Math.floor(point.longitude * 40)}`
    : "unknown";
  return `${region}:${district}:${segment.id}`;
}

export function roadLightingProbability(
  segment: RoadSegment,
  settlementIntensity: number,
  regionalEmission: number
): number {
  const flags = activeRoadFlags(segment);
  if (flags.has("tunnel") || flags.has("indoor") || flags.has("abandoned")) return 0;
  if (CLASS_PROBABILITY[segment.roadClass] === 0) return 0;
  const context = Math.max(0, Math.min(1, settlementIntensity * 0.65 + regionalEmission * 0.35));
  const width = Math.max(2, resolveRoadWidth(segment));
  const widthBoost = Math.min(0.13, Math.max(0, width - 7) * 0.009);
  const bridgeBoost = flags.has("bridge") ? 0.1 : 0;
  return Math.max(
    0,
    Math.min(
      1,
      CLASS_PROBABILITY[segment.roadClass] * Math.max(0, (context - 0.08) * 1.22) +
        widthBoost +
        bridgeBoost
    )
  );
}

function familyFor(segment: RoadSegment, seed: number): RoadLightFamily {
  if (["motorway", "trunk"].includes(segment.roadClass)) return "highway-neutral";
  if (segment.roadClass === "service") return "industrial-high-mast";
  if (["primary", "secondary"].includes(segment.roadClass)) {
    return seed < 0.28 ? "legacy-amber" : seed < 0.78 ? "warm-neutral-led" : "commercial-mixed";
  }
  return seed < 0.42 ? "legacy-amber" : seed < 0.84 ? "warm-neutral-led" : "neutral-led";
}

export function roadLightingProfile(
  segment: RoadSegment,
  settlementIntensity: number,
  regionalEmission: number
): RoadLightingProfile {
  const seedKey = hierarchySeed(segment);
  const stableSeed = roadStableUnit(seedKey);
  const [minimum, maximum] = CLASS_SPACING[segment.roadClass];
  const corridorMultiplier = 0.9 + roadStableUnit(`${seedKey}:spacing`) * 0.24;
  const width = resolveRoadWidth(segment);
  const family = familyFor(segment, roadStableUnit(`${seedKey}:family`));
  const sideLayout: RoadLightSideLayout =
    ["motorway", "trunk"].includes(segment.roadClass)
      ? width >= 12
        ? "both-sides"
        : "median"
      : segment.roadClass === "primary" && width >= 11
        ? "both-sides"
        : ["secondary", "tertiary", "residential", "living_street"].includes(segment.roadClass)
          ? "alternating"
          : "one-side";
  const probability = roadLightingProbability(segment, settlementIntensity, regionalEmission);
  const urbanContext = Math.max(settlementIntensity, regionalEmission);
  const requiredUrbanCorridor =
    urbanContext >= 0.18 &&
    ["motorway", "trunk", "primary"].includes(segment.roadClass) &&
    !activeRoadFlags(segment).has("tunnel");
  return {
    stableSeed,
    // Major urban corridors carry continuous network luminance. Stochastic
    // outages belong to fixtures, not to the existence of the entire RoadGraph
    // rung; otherwise a small streamed tile can deterministically lose every
    // visible major road at once.
    enabled: requiredUrbanCorridor || roadStableUnit(`${seedKey}:enabled`) <= probability,
    family,
    spacingMinMeters: minimum * corridorMultiplier,
    spacingMaxMeters: maximum * corridorMultiplier,
    sideLayout,
    colorCss: FAMILY_COLOR[family],
    intensity:
      (family === "industrial-high-mast" ? 0.86 : family === "highway-neutral" ? 0.78 : 0.7) *
      (0.88 + roadStableUnit(`${seedKey}:intensity`) * 0.2),
    outageProbability: 0.008 + roadStableUnit(`${seedKey}:reliability`) * 0.012
  };
}

function sideOffset(point: GeoPoint, next: GeoPoint, meters: number): GeoPoint {
  const cosLat = Math.cos(((point.latitude + next.latitude) * 0.5 * Math.PI) / 180);
  const dx = (next.longitude - point.longitude) * 111_320 * cosLat;
  const dy = (next.latitude - point.latitude) * 110_540;
  const length = Math.max(0.001, Math.hypot(dx, dy));
  const east = (-dy / length) * meters;
  const north = (dx / length) * meters;
  return {
    longitude: point.longitude + east / Math.max(1, 111_320 * cosLat),
    latitude: point.latitude + north / 110_540,
    elevationMeters: point.elevationMeters
  };
}

function spacingAt(profile: RoadLightingProfile, segmentId: string, sampleIndex: number): number {
  const unit = roadStableUnit(`${segmentId}:fixture:${sampleIndex}:spacing`);
  return profile.spacingMinMeters + (profile.spacingMaxMeters - profile.spacingMinMeters) * unit;
}

export function deterministicRoadLightFixtures(
  segment: RoadSegment,
  settlementIntensity: number,
  regionalEmission: number
): readonly RoadLightFixture[] {
  if (segment.geometry.length < 2) return [];
  const profile = roadLightingProfile(segment, settlementIntensity, regionalEmission);
  if (!profile.enabled) return [];
  const fixtures: RoadLightFixture[] = [];
  const meanSpacing = (profile.spacingMinMeters + profile.spacingMaxMeters) * 0.5;
  let carried = roadStableUnit(`${segment.id}:phase`) * meanSpacing;
  let sampleIndex = 0;
  let totalDistance = 0;
  const halfWidth = resolveRoadWidth(segment) * 0.5 + 0.65;
  for (let index = 1; index < segment.geometry.length; index += 1) {
    const start = segment.geometry[index - 1];
    const end = segment.geometry[index];
    const cosLat = Math.cos(((start.latitude + end.latitude) * 0.5 * Math.PI) / 180);
    const dx = (end.longitude - start.longitude) * 111_320 * cosLat;
    const dy = (end.latitude - start.latitude) * 110_540;
    const length = Math.hypot(dx, dy);
    while (carried <= length) {
      const t = length > 0 ? carried / length : 0;
      const center: GeoPoint = {
        longitude: start.longitude + (end.longitude - start.longitude) * t,
        latitude: start.latitude + (end.latitude - start.latitude) * t,
        elevationMeters:
          start.elevationMeters === undefined && end.elevationMeters === undefined
            ? undefined
            : (start.elevationMeters ?? 0) +
              ((end.elevationMeters ?? 0) - (start.elevationMeters ?? 0)) * t
      };
      const sides: readonly (-1 | 0 | 1)[] =
        profile.sideLayout === "both-sides"
          ? [-1, 1]
          : profile.sideLayout === "median"
            ? [0]
            : profile.sideLayout === "alternating"
              ? [sampleIndex % 2 === 0 ? 1 : -1]
              : [roadStableUnit(`${segment.id}:side`) < 0.5 ? -1 : 1];
      for (const side of sides) {
        const fixtureSeed = roadStableUnit(`${segment.id}:fixture:${sampleIndex}:${side}`);
        fixtures.push({
          roadSegmentId: segment.id,
          roadClass: segment.roadClass,
          arcLengthPosition: totalDistance + carried,
          side,
          fixtureSeed,
          point: side === 0 ? center : sideOffset(center, end, halfWidth * side),
          profile,
          intensity: profile.intensity * (fixtureSeed < 0.08 ? 0.68 : 0.92 + fixtureSeed * 0.14),
          enabled: fixtureSeed >= profile.outageProbability
        });
      }
      carried += spacingAt(profile, segment.id, sampleIndex);
      sampleIndex += 1;
    }
    carried -= length;
    totalDistance += length;
  }
  return fixtures;
}

/** Compatibility projection for geometry/tests that only need final positions. */
export function deterministicRoadLightSamples(
  segment: RoadSegment,
  settlementIntensity: number,
  regionalEmission: number
): readonly GeoPoint[] {
  return deterministicRoadLightFixtures(segment, settlementIntensity, regionalEmission)
    .filter((fixture) => fixture.enabled)
    .map((fixture) => fixture.point);
}
