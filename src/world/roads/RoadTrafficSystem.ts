import { activeRoadFlags } from "./RoadSemantics";
import { roadStableUnit } from "./RoadNightLighting";
import type { GeoPoint, RoadClass, RoadGraphTile, RoadSegment } from "./RoadGraph";

export interface RoadTrafficStream {
  id: string;
  /** Source corridor class, retained for O(1) renderer attribution. */
  roadClass: RoadClass;
  segmentIds: readonly string[];
  points: readonly GeoPoint[];
  cumulativeMeters: readonly number[];
  lengthMeters: number;
  phaseMeters: number;
  speedMetersPerSecond: number;
}

const CLASS_DENSITY: Record<RoadClass, number> = {
  motorway: 1,
  trunk: 0.82,
  primary: 0.72,
  secondary: 0.54,
  tertiary: 0.38,
  residential: 0.2,
  living_street: 0.12,
  unclassified: 0.16,
  service: 0.08,
  pedestrian: 0,
  footway: 0,
  steps: 0,
  path: 0,
  track: 0.015,
  cycleway: 0,
  bridleway: 0,
  unknown: 0.06
};

const CLASS_SPEED: Record<RoadClass, number> = {
  motorway: 29,
  trunk: 25,
  primary: 20,
  secondary: 16,
  tertiary: 13,
  residential: 9,
  living_street: 5,
  unclassified: 10,
  service: 6,
  pedestrian: 0,
  footway: 0,
  steps: 0,
  path: 0,
  track: 5,
  cycleway: 0,
  bridleway: 0,
  unknown: 8
};

function smoothstep(value: number, start: number, end: number): number {
  const t = Math.max(0, Math.min(1, (value - start) / Math.max(1e-6, end - start)));
  return t * t * (3 - 2 * t);
}

/** Smooth regional traffic curve; transport corridors never fall completely silent. */
export function trafficActivityAt(localTimeHours: number): number {
  const hour = ((localTimeHours % 24) + 24) % 24;
  const morning = smoothstep(hour, 5, 8) * (1 - smoothstep(hour, 9.5, 12));
  const evening = smoothstep(hour, 15, 18) * (1 - smoothstep(hour, 20, 23));
  const daytime = smoothstep(hour, 6, 10) * (1 - smoothstep(hour, 18, 23));
  return Math.max(0.12, Math.min(1, 0.16 + morning * 0.62 + evening * 0.78 + daytime * 0.36));
}

function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const cosLat = Math.cos(((a.latitude + b.latitude) * 0.5 * Math.PI) / 180);
  return Math.hypot(
    (b.longitude - a.longitude) * 111_320 * cosLat,
    (b.latitude - a.latitude) * 110_540
  );
}

function cumulative(points: readonly GeoPoint[]): { distances: number[]; length: number } {
  const distances = [0];
  for (let index = 1; index < points.length; index += 1) {
    distances.push(distances[index - 1] + distanceMeters(points[index - 1], points[index]));
  }
  return { distances, length: distances.at(-1) ?? 0 };
}

function directionFor(segment: RoadSegment, seed: string): "forward" | "backward" {
  if (segment.direction === "forward") return "forward";
  if (segment.direction === "backward") return "backward";
  return roadStableUnit(seed) < 0.5 ? "forward" : "backward";
}

function orientedGeometry(segment: RoadSegment, direction: "forward" | "backward"): GeoPoint[] {
  return direction === "forward" ? [...segment.geometry] : [...segment.geometry].reverse();
}

function exitConnector(
  segment: RoadSegment,
  direction: "forward" | "backward"
): string | undefined {
  const refs = [...segment.connectorRefs].sort((left, right) => left.at - right.at);
  return (direction === "forward" ? refs.at(-1) : refs[0])?.connectorId;
}

function entryDirection(
  segment: RoadSegment,
  connectorId: string
): "forward" | "backward" | undefined {
  const reference = segment.connectorRefs.find((item) => item.connectorId === connectorId);
  if (!reference) return undefined;
  const entersForward = reference.at <= 0.5;
  if (entersForward && segment.direction !== "backward") return "forward";
  if (!entersForward && segment.direction !== "forward") return "backward";
  return undefined;
}

/** Deterministic hierarchy-aware continuation that never violates explicit one-way direction. */
export function chooseTrafficContinuation(
  current: RoadSegment,
  direction: "forward" | "backward",
  tile: RoadGraphTile,
  seed: string
): { segment: RoadSegment; direction: "forward" | "backward" } | undefined {
  const connectorId = exitConnector(current, direction);
  if (!connectorId) return undefined;
  return chooseTrafficContinuationCandidates(current, connectorId, tile.segments, seed);
}

function chooseTrafficContinuationCandidates(
  current: RoadSegment,
  connectorId: string,
  candidatesAtConnector: readonly RoadSegment[],
  seed: string
): { segment: RoadSegment; direction: "forward" | "backward" } | undefined {
  const rank = (roadClass: RoadClass) =>
    ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "service"].indexOf(
      roadClass
    );
  const candidates = candidatesAtConnector
    .filter((segment) => segment.id !== current.id)
    .map((segment) => ({ segment, direction: entryDirection(segment, connectorId) }))
    .filter(
      (candidate): candidate is { segment: RoadSegment; direction: "forward" | "backward" } =>
        candidate.direction !== undefined && !activeRoadFlags(candidate.segment).has("tunnel")
    )
    .sort((left, right) => {
      const hierarchy =
        Math.abs(rank(left.segment.roadClass) - rank(current.roadClass)) -
        Math.abs(rank(right.segment.roadClass) - rank(current.roadClass));
      return (
        hierarchy ||
        roadStableUnit(`${seed}:${left.segment.id}`) - roadStableUnit(`${seed}:${right.segment.id}`)
      );
    });
  return candidates[0];
}

/**
 * A potential stream with everything needed to decide, at any time of day,
 * whether it runs. Selection is a pure function of activity and budget, so a
 * GPU field can bake every candidate once and select per frame in a shader.
 */
export interface TrafficStreamCandidate extends RoadTrafficStream {
  /** Stable unit compared against the stream density. */
  selectUnit: number;
  /** Class density x settlement context: density at full activity and budget. */
  contextDensity: number;
  /** Activity never drops below this on major corridors. */
  corridorFloor: number;
  /** Urban motorway/trunk/primary corridors always carry traffic. */
  required: boolean;
}

export function trafficStreamDensity(
  candidate: Pick<TrafficStreamCandidate, "contextDensity" | "corridorFloor">,
  activity: number,
  densityBudget: number
): number {
  return candidate.contextDensity * Math.max(activity, candidate.corridorFloor) * densityBudget;
}

export function trafficStreamSelected(
  candidate: TrafficStreamCandidate,
  activity: number,
  densityBudget: number
): boolean {
  const density = trafficStreamDensity(candidate, activity, densityBudget);
  return density > 0 && (candidate.required || candidate.selectUnit <= density);
}

/** Every stream the tile could carry, in stable order. */
export function trafficStreamCandidates(
  tile: RoadGraphTile,
  settlementIntensity: number
): TrafficStreamCandidate[] {
  const context = Math.max(0, Math.min(1, settlementIntensity));
  const candidates: TrafficStreamCandidate[] = [];
  const segmentsByConnector = new Map<string, RoadSegment[]>();
  for (const segment of tile.segments) {
    for (const reference of segment.connectorRefs) {
      const connected = segmentsByConnector.get(reference.connectorId) ?? [];
      connected.push(segment);
      segmentsByConnector.set(reference.connectorId, connected);
    }
  }
  const ordered = [...tile.segments].sort(
    (left, right) => roadStableUnit(left.id) - roadStableUnit(right.id)
  );
  for (const segment of ordered) {
    if (CLASS_DENSITY[segment.roadClass] <= 0) continue;
    const flags = activeRoadFlags(segment);
    if (flags.has("tunnel") || flags.has("indoor") || flags.has("abandoned")) continue;
    const corridorFloor =
      segment.roadClass === "motorway"
        ? 0.55
        : segment.roadClass === "trunk"
          ? 0.42
          : segment.roadClass === "primary"
            ? 0.28
            : 0;
    const direction = directionFor(segment, `${segment.id}:direction`);
    const points = orientedGeometry(segment, direction);
    const connectorId = exitConnector(segment, direction);
    const continuation = connectorId
      ? chooseTrafficContinuationCandidates(
          segment,
          connectorId,
          segmentsByConnector.get(connectorId) ?? [],
          `${segment.id}:turn`
        )
      : undefined;
    if (continuation) {
      const extra = orientedGeometry(continuation.segment, continuation.direction);
      if (extra.length > 1) points.push(...extra.slice(1));
    }
    const measured = cumulative(points);
    if (measured.length < 20) continue;
    const speed =
      CLASS_SPEED[segment.roadClass] * (0.82 + roadStableUnit(`${segment.id}:speed`) * 0.32);
    candidates.push({
      id: `${segment.id}:${direction}`,
      roadClass: segment.roadClass,
      segmentIds: continuation ? [segment.id, continuation.segment.id] : [segment.id],
      points,
      cumulativeMeters: measured.distances,
      lengthMeters: measured.length,
      phaseMeters: roadStableUnit(`${segment.id}:phase`) * measured.length,
      speedMetersPerSecond: speed,
      selectUnit: roadStableUnit(`${segment.id}:traffic`),
      contextDensity: CLASS_DENSITY[segment.roadClass] * (0.18 + context * 0.82),
      corridorFloor,
      required: context >= 0.18 && ["motorway", "trunk", "primary"].includes(segment.roadClass)
    });
  }
  return candidates;
}

export function createRoadTrafficStreams(
  tile: RoadGraphTile,
  localTimeHours: number,
  settlementIntensity: number,
  densityBudget: number,
  maximumStreams: number
): readonly RoadTrafficStream[] {
  const activity = trafficActivityAt(localTimeHours);
  const streams: RoadTrafficStream[] = [];
  for (const candidate of trafficStreamCandidates(tile, settlementIntensity)) {
    if (streams.length >= maximumStreams) break;
    if (trafficStreamSelected(candidate, activity, densityBudget)) streams.push(candidate);
  }
  return streams;
}

export function sampleTrafficStream(
  stream: RoadTrafficStream,
  simulationSeconds: number
): GeoPoint {
  const distance =
    (((stream.phaseMeters + simulationSeconds * stream.speedMetersPerSecond) %
      stream.lengthMeters) +
      stream.lengthMeters) %
    stream.lengthMeters;
  let index = 1;
  while (index < stream.cumulativeMeters.length && stream.cumulativeMeters[index] < distance)
    index += 1;
  const right = Math.min(stream.points.length - 1, index);
  const left = Math.max(0, right - 1);
  const startDistance = stream.cumulativeMeters[left];
  const endDistance = stream.cumulativeMeters[right];
  const t = (distance - startDistance) / Math.max(1e-6, endDistance - startDistance);
  const start = stream.points[left];
  const end = stream.points[right];
  return {
    longitude: start.longitude + (end.longitude - start.longitude) * t,
    latitude: start.latitude + (end.latitude - start.latitude) * t,
    elevationMeters:
      (start.elevationMeters ?? 0) + ((end.elevationMeters ?? 0) - (start.elevationMeters ?? 0)) * t
  };
}
