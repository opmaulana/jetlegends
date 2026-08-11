import type { GeoPoint, RoadClass, RoadSegment } from "./RoadGraph";

const CLASS_PROBABILITY: Record<RoadClass, number> = {
  motorway: 0.72,
  trunk: 0.62,
  primary: 0.58,
  secondary: 0.45,
  tertiary: 0.34,
  residential: 0.27,
  living_street: 0.3,
  unclassified: 0.18,
  service: 0.15,
  pedestrian: 0.16,
  footway: 0.05,
  steps: 0.04,
  path: 0,
  track: 0,
  cycleway: 0.02,
  bridleway: 0,
  unknown: 0.08
};

function hash(value: string): number {
  let result = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return (result >>> 0) / 4_294_967_295;
}

export function roadLightingProbability(
  segment: RoadSegment,
  settlementIntensity: number,
  regionalEmission: number
): number {
  const context = Math.max(0, Math.min(1, settlementIntensity * 0.65 + regionalEmission * 0.35));
  return Math.max(0, Math.min(1, CLASS_PROBABILITY[segment.roadClass] * (0.1 + context * 1.2)));
}

export function deterministicRoadLightSamples(
  segment: RoadSegment,
  settlementIntensity: number,
  regionalEmission: number,
  spacingMeters = segment.roadClass === "motorway" ? 55 : 38
): readonly GeoPoint[] {
  if (segment.geometry.length < 2) return [];
  if (hash(segment.id) > roadLightingProbability(segment, settlementIntensity, regionalEmission))
    return [];
  const samples: GeoPoint[] = [];
  let carried = hash(`${segment.id}:offset`) * spacingMeters;
  for (let index = 1; index < segment.geometry.length; index += 1) {
    const start = segment.geometry[index - 1];
    const end = segment.geometry[index];
    const cosLat = Math.cos(((start.latitude + end.latitude) * 0.5 * Math.PI) / 180);
    const dx = (end.longitude - start.longitude) * 111_320 * cosLat;
    const dy = (end.latitude - start.latitude) * 110_540;
    const length = Math.hypot(dx, dy);
    while (carried <= length) {
      const t = length > 0 ? carried / length : 0;
      samples.push({
        longitude: start.longitude + (end.longitude - start.longitude) * t,
        latitude: start.latitude + (end.latitude - start.latitude) * t
      });
      carried += spacingMeters;
    }
    carried -= length;
  }
  return samples;
}
