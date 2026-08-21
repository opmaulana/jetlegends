import {
  activeRoadFlags,
  resolveRoadWidth,
  type GeoPoint,
  type RoadGraphTile,
  type RoadSegment
} from "../roads";
import type { BuildingArchetype, SemanticBuilding } from "./BuildingGraph";

/** Axis-aligned geographic query window. */
export interface GeoBounds {
  minLongitude: number;
  minLatitude: number;
  maxLongitude: number;
  maxLatitude: number;
}

export interface RoadAwareFallbackContext {
  populationDensity: number;
  /**
   * Broad authoritative population signal for density decisions. Never derived
   * from the candidate-local obstacle query, which answers a different
   * question at a different granularity.
   */
  realBuildingCount: number;
  /** Real local footprints used for cell-level gap suppression. */
  realBuildings?: readonly SemanticBuilding[];
  /**
   * Candidate-local obstacle discovery. When supplied it replaces scanning the
   * whole authoritative population per candidate; the returned set must be a
   * superset of every footprint whose bounds overlap `bounds`, because the
   * exact overlap predicate is still applied to whatever comes back.
   */
  queryRealBuildings?: (bounds: GeoBounds) => readonly SemanticBuilding[];
  /** Mandatory combined water/slope/runway/airport/road-pavement mask. */
  placementAllowed(latitude: number, longitude: number): boolean;
  maximumBuildings?: number;
}

function hash(value: string): number {
  let result = 0x811c9dc5;
  for (const character of value) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 0x01000193);
  }
  return (result >>> 0) / 0xffffffff;
}

function archetypeFor(segment: RoadSegment): BuildingArchetype {
  if (segment.roadClass === "primary" || segment.roadClass === "secondary") {
    return hash(`${segment.id}:use`) < 0.55 ? "retail" : "mixed-use";
  }
  if (segment.roadClass === "service") return "warehouse";
  return "residential";
}

function rectangle(
  center: GeoPoint,
  heading: number,
  widthMeters: number,
  depthMeters: number
): GeoPoint[] {
  const cosLat = Math.max(0.1, Math.cos((center.latitude * Math.PI) / 180));
  const alongX = Math.cos(heading);
  const alongY = Math.sin(heading);
  const acrossX = -alongY;
  const acrossY = alongX;
  return [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
    [-1, -1]
  ].map(([a, b]) => ({
    longitude:
      center.longitude +
      (alongX * a * widthMeters * 0.5 + acrossX * b * depthMeters * 0.5) / (111_320 * cosLat),
    latitude:
      center.latitude + (alongY * a * widthMeters * 0.5 + acrossY * b * depthMeters * 0.5) / 110_540
  }));
}

interface LocalPoint {
  x: number;
  y: number;
}

function toLocal(point: GeoPoint, origin: GeoPoint): LocalPoint {
  const cosLatitude = Math.max(0.05, Math.cos((origin.latitude * Math.PI) / 180));
  return {
    x: (point.longitude - origin.longitude) * 111_320 * cosLatitude,
    y: (point.latitude - origin.latitude) * 110_540
  };
}

function pointSegmentDistance(point: LocalPoint, start: LocalPoint, end: LocalPoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1e-9) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared)
  );
  return Math.hypot(point.x - (start.x + dx * t), point.y - (start.y + dy * t));
}

function orientation(a: LocalPoint, b: LocalPoint, c: LocalPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** Local coordinates are metres, so this is a sub-micrometre tolerance. */
const ORIENTATION_EPSILON = 1e-9;

function orientationSign(a: LocalPoint, b: LocalPoint, c: LocalPoint): number {
  const value = orientation(a, b, c);
  if (Math.abs(value) <= ORIENTATION_EPSILON) return 0;
  return value > 0 ? 1 : -1;
}

/** Whether a collinear point lies within the finite extent of `a`-`b`. */
function onSegment(a: LocalPoint, point: LocalPoint, b: LocalPoint): boolean {
  return (
    point.x >= Math.min(a.x, b.x) - ORIENTATION_EPSILON &&
    point.x <= Math.max(a.x, b.x) + ORIENTATION_EPSILON &&
    point.y >= Math.min(a.y, b.y) - ORIENTATION_EPSILON &&
    point.y <= Math.max(a.y, b.y) + ORIENTATION_EPSILON
  );
}

/**
 * Robust finite-segment intersection.
 *
 * The previous form tested `orientation products <= 0`, which reports true for
 * collinear *disjoint* segments because all four orientations are zero. That
 * false positive made separated footprints appear to overlap. Collinearity is
 * now only an intersection when a point actually lies on the other segment.
 */
export function segmentsIntersect(a: LocalPoint, b: LocalPoint, c: LocalPoint, d: LocalPoint): boolean {
  const o1 = orientationSign(a, b, c);
  const o2 = orientationSign(a, b, d);
  const o3 = orientationSign(c, d, a);
  const o4 = orientationSign(c, d, b);
  if (o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0 && o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(a, c, b)) return true;
  if (o2 === 0 && onSegment(a, d, b)) return true;
  if (o3 === 0 && onSegment(c, a, d)) return true;
  if (o4 === 0 && onSegment(c, b, d)) return true;
  return false;
}

function segmentDistance(a: LocalPoint, b: LocalPoint, c: LocalPoint, d: LocalPoint): number {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(
    pointSegmentDistance(a, c, d),
    pointSegmentDistance(b, c, d),
    pointSegmentDistance(c, a, b),
    pointSegmentDistance(d, a, b)
  );
}

/** Pavement plus the verge/sidewalk zone that generated footprints must clear. */
export function roadExclusionHalfWidth(segment: RoadSegment): number {
  const margin = ["primary", "secondary", "tertiary"].includes(segment.roadClass)
    ? 3.5
    : segment.roadClass === "service"
      ? 2
      : 2.5;
  return resolveRoadWidth(segment) * 0.5 + margin;
}

/**
 * Polygon-level road clearance. It tests every footprint edge against every
 * eligible road corridor and connector clear zone; a safe centroid alone is
 * deliberately insufficient.
 */
/**
 * Per-tile road clearance data that does not vary between candidates.
 *
 * `activeRoadFlags`, `roadExclusionHalfWidth` and the connector width map were
 * previously recomputed for every candidate; they depend only on the immutable
 * tile. Segment and connector bounds are cached alongside so candidates can be
 * matched against a small local subset instead of the whole feature.
 */
interface PreparedSegment {
  readonly segment: RoadSegment;
  readonly halfWidth: number;
  readonly bounds: FootprintBounds;
}

interface PreparedConnector {
  readonly connector: GeoPoint & { readonly id: string };
  readonly radius: number;
}

interface PreparedRoadClearance {
  readonly segments: readonly PreparedSegment[];
  readonly connectors: readonly PreparedConnector[];
  readonly maxHalfWidth: number;
  readonly maxConnectorRadius: number;
  readonly segmentCells: Map<string, PreparedSegment[]>;
  readonly connectorCells: Map<string, PreparedConnector[]>;
}

const CLEARANCE_CELL_DEGREES = 0.002;

/** Conservative metres to degrees, deliberately over-expanding. */
function latitudeDegreesFor(metres: number): number {
  return metres / 110_000;
}

function longitudeDegreesFor(metres: number, maxAbsoluteLatitude: number): number {
  // Use the smallest cosine over the band so the window can only grow.
  const cosLatitude = Math.max(0.01, Math.cos((Math.min(89.9, maxAbsoluteLatitude) * Math.PI) / 180));
  return metres / (111_320 * cosLatitude);
}

function clearanceCellKeys(bounds: FootprintBounds): string[] {
  const keys: string[] = [];
  const minX = Math.floor(bounds.minLongitude / CLEARANCE_CELL_DEGREES);
  const maxX = Math.floor(bounds.maxLongitude / CLEARANCE_CELL_DEGREES);
  const minY = Math.floor(bounds.minLatitude / CLEARANCE_CELL_DEGREES);
  const maxY = Math.floor(bounds.maxLatitude / CLEARANCE_CELL_DEGREES);
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) keys.push(`${x}:${y}`);
  }
  return keys;
}

const preparedClearanceCache = new WeakMap<RoadGraphTile, PreparedRoadClearance>();

export const roadClearancePrepareStats = { hits: 0, misses: 0, prepareMs: 0 };
const preparedSamples: number[] = [];

export function roadClearancePrepareDistribution(): Readonly<Record<string, number>> {
  const sorted = [...preparedSamples].sort((left, right) => left - right);
  const at = (fraction: number): number =>
    sorted.length === 0
      ? 0
      : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
  return {
    builds: sorted.length,
    hits: roadClearancePrepareStats.hits,
    misses: roadClearancePrepareStats.misses,
    totalMs: +roadClearancePrepareStats.prepareMs.toFixed(3),
    p50: +at(0.5).toFixed(3),
    p95: +at(0.95).toFixed(3),
    p99: +at(0.99).toFixed(3),
    max: sorted.length === 0 ? 0 : +sorted[sorted.length - 1].toFixed(3)
  };
}

export function prepareRoadClearance(tile: RoadGraphTile): PreparedRoadClearance {
  const cached = preparedClearanceCache.get(tile);
  if (cached) {
    roadClearancePrepareStats.hits += 1;
    return cached;
  }
  roadClearancePrepareStats.misses += 1;
  const startedAt = performance.now();

  const segments: PreparedSegment[] = [];
  const connectedWidths = new Map<string, number>();
  let maxHalfWidth = 0;
  for (const segment of tile.segments) {
    const flags = activeRoadFlags(segment);
    if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
    const halfWidth = roadExclusionHalfWidth(segment);
    maxHalfWidth = Math.max(maxHalfWidth, halfWidth);
    segments.push({ segment, halfWidth, bounds: boundsOf(segment.geometry) });
    for (const reference of segment.connectorRefs) {
      connectedWidths.set(
        reference.connectorId,
        Math.max(connectedWidths.get(reference.connectorId) ?? 0, halfWidth)
      );
    }
  }

  const connectors: PreparedConnector[] = [];
  let maxConnectorRadius = 0;
  for (const connector of tile.connectors) {
    const radius = connectedWidths.get(connector.id);
    if (!radius) continue;
    maxConnectorRadius = Math.max(maxConnectorRadius, radius);
    connectors.push({ connector, radius });
  }

  const segmentCells = new Map<string, PreparedSegment[]>();
  for (const entry of segments) {
    for (const key of clearanceCellKeys(entry.bounds)) {
      const bucket = segmentCells.get(key);
      if (bucket) bucket.push(entry);
      else segmentCells.set(key, [entry]);
    }
  }
  const connectorCells = new Map<string, PreparedConnector[]>();
  for (const entry of connectors) {
    const point = { latitude: entry.connector.latitude, longitude: entry.connector.longitude };
    for (const key of clearanceCellKeys(boundsOf([point, point]))) {
      const bucket = connectorCells.get(key);
      if (bucket) bucket.push(entry);
      else connectorCells.set(key, [entry]);
    }
  }

  const prepared: PreparedRoadClearance = {
    segments,
    connectors,
    maxHalfWidth,
    maxConnectorRadius,
    segmentCells,
    connectorCells
  };
  preparedClearanceCache.set(tile, prepared);
  const prepareElapsed = performance.now() - startedAt;
  roadClearancePrepareStats.prepareMs += prepareElapsed;
  if (preparedSamples.length < 5_000) preparedSamples.push(prepareElapsed);
  return prepared;
}

function expand(bounds: FootprintBounds, metres: number): FootprintBounds {
  const maxAbsoluteLatitude = Math.max(
    Math.abs(bounds.minLatitude),
    Math.abs(bounds.maxLatitude)
  );
  const latitudePad = latitudeDegreesFor(metres);
  const longitudePad = longitudeDegreesFor(metres, maxAbsoluteLatitude + latitudePad);
  return {
    minLatitude: bounds.minLatitude - latitudePad,
    maxLatitude: bounds.maxLatitude + latitudePad,
    minLongitude: bounds.minLongitude - longitudePad,
    maxLongitude: bounds.maxLongitude + longitudePad
  };
}

/** Unaccelerated authority; retained as the equivalence reference. */
export function footprintClearsRoadGraphReference(
  footprint: readonly GeoPoint[],
  tile: RoadGraphTile
): boolean {
  if (footprint.length < 4) return false;
  const origin = footprint[0];
  const polygon = footprint.map((point) => toLocal(point, origin));
  fallbackQueryStats.roadClearanceCalls += 1;
  const segmentPhaseStartedAt = performance.now();
  for (const segment of tile.segments) {
    const flags = activeRoadFlags(segment);
    if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
    fallbackQueryStats.roadSegmentsVisited += 1;
    const corridor = roadExclusionHalfWidth(segment);
    const line = segment.geometry.map((point) => toLocal(point, origin));
    for (let roadEdge = 1; roadEdge < line.length; roadEdge += 1) {
      for (let buildingEdge = 1; buildingEdge < polygon.length; buildingEdge += 1) {
        if (
          segmentDistance(
            polygon[buildingEdge - 1],
            polygon[buildingEdge],
            line[roadEdge - 1],
            line[roadEdge]
          ) <
          corridor - 0.01
        ) {
          fallbackQueryStats.segmentDistanceCalls += 1;
          fallbackQueryStats.roadClearanceSegmentMs += performance.now() - segmentPhaseStartedAt;
          return false;
        }
        fallbackQueryStats.segmentDistanceCalls += 1;
      }
    }
  }
  fallbackQueryStats.roadClearanceSegmentMs += performance.now() - segmentPhaseStartedAt;
  const connectorPhaseStartedAt = performance.now();
  fallbackQueryStats.connectorWidthMapsBuilt += 1;
  const connectedWidths = new Map<string, number>();
  for (const segment of tile.segments) {
    const flags = activeRoadFlags(segment);
    if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
    for (const reference of segment.connectorRefs) {
      fallbackQueryStats.connectorRefsVisited += 1;
      connectedWidths.set(
        reference.connectorId,
        Math.max(connectedWidths.get(reference.connectorId) ?? 0, roadExclusionHalfWidth(segment))
      );
    }
  }
  for (const connector of tile.connectors) {
    const radius = connectedWidths.get(connector.id);
    if (!radius) continue;
    fallbackQueryStats.connectorsTested += 1;
    const point = toLocal(connector, origin);
    for (let edge = 1; edge < polygon.length; edge += 1) {
      if (pointSegmentDistance(point, polygon[edge - 1], polygon[edge]) < radius + 2) {
        fallbackQueryStats.roadClearanceConnectorMs += performance.now() - connectorPhaseStartedAt;
        return false;
      }
    }
  }
  fallbackQueryStats.roadClearanceConnectorMs += performance.now() - connectorPhaseStartedAt;
  return true;
}

export function pointInPolygon(point: LocalPoint, polygon: readonly LocalPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i];
    const b = polygon[j];
    // The crossing guard already excludes a horizontal edge, so the
    // denominator is non-zero. Clamping it with Math.max destroyed the sign on
    // descending edges and mis-classified containment.
    if (a.y > point.y !== b.y > point.y) {
      const crossingX = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
      if (point.x < crossingX) inside = !inside;
    }
  }
  return inside;
}

export function polygonsOverlap(left: readonly GeoPoint[], right: readonly GeoPoint[]): boolean {
  if (left.length < 4 || right.length < 4) return false;
  // toLocal is a positive affine axis scaling about a shared origin, so
  // disjoint geographic bounds imply disjoint projected polygons. Exact, and
  // it avoids projecting rings that cannot possibly touch.
  const leftBounds = boundsOf(left);
  const rightBounds = boundsOf(right);
  if (!boundsIntersect(leftBounds, rightBounds)) return false;
  const origin = left[0];
  const a = left.map((point) => toLocal(point, origin));
  const b = right.map((point) => toLocal(point, origin));
  for (let ai = 1; ai < a.length; ai += 1) {
    for (let bi = 1; bi < b.length; bi += 1) {
      if (segmentsIntersect(a[ai - 1], a[ai], b[bi - 1], b[bi])) return true;
    }
  }
  return pointInPolygon(a[0], b) || pointInPolygon(b[0], a);
}

interface FootprintBounds {
  minLatitude: number;
  maxLatitude: number;
  minLongitude: number;
  maxLongitude: number;
}

function boundsOf(points: readonly GeoPoint[]): FootprintBounds {
  let minLatitude = Infinity;
  let maxLatitude = -Infinity;
  let minLongitude = Infinity;
  let maxLongitude = -Infinity;
  for (const point of points) {
    if (point.latitude < minLatitude) minLatitude = point.latitude;
    if (point.latitude > maxLatitude) maxLatitude = point.latitude;
    if (point.longitude < minLongitude) minLongitude = point.longitude;
    if (point.longitude > maxLongitude) maxLongitude = point.longitude;
  }
  return { minLatitude, maxLatitude, minLongitude, maxLongitude };
}

function boundsIntersect(left: FootprintBounds, right: FootprintBounds): boolean {
  return (
    left.minLatitude <= right.maxLatitude &&
    left.maxLatitude >= right.minLatitude &&
    left.minLongitude <= right.maxLongitude &&
    left.maxLongitude >= right.minLongitude
  );
}

// ~222 m at the equator. Candidate frontage rectangles are at most ~45 m wide,
// so a candidate touches very few cells while real footprints stay compact.
const OBSTACLE_CELL_DEGREES = 0.002;

interface IndexedObstacle {
  readonly bounds: FootprintBounds;
  readonly polygons: readonly (readonly GeoPoint[])[];
}

/**
 * Cell index over the authoritative footprints a candidate could collide with.
 *
 * Built once per generator call instead of rescanning the whole authoritative
 * population for every candidate placement. Two footprints can only overlap if
 * their bounding boxes overlap, so restricting the exact predicate to
 * bbox-overlapping candidates returns the identical boolean while examining a
 * small fraction of the population. Authoritative buildings are never dropped
 * or sampled — only located.
 */
/**
 * Footprint bounds and polygon rings are invariant per authoritative building,
 * so they are derived once and reused across every generated refresh instead of
 * being recomputed for each call.
 */
const obstacleMetadata = new WeakMap<SemanticBuilding, IndexedObstacle | null>();

function obstacleFor(building: SemanticBuilding): IndexedObstacle | null {
  const cached = obstacleMetadata.get(building);
  if (cached !== undefined) return cached;
  const polygons = building.footprint.polygons.map((polygon) => polygon.outer);
  let entry: IndexedObstacle | null = null;
  if (polygons.length > 0) {
    let minLatitude = Infinity;
    let maxLatitude = -Infinity;
    let minLongitude = Infinity;
    let maxLongitude = -Infinity;
    let points = 0;
    for (const polygon of polygons) {
      for (const point of polygon) {
        points += 1;
        if (point.latitude < minLatitude) minLatitude = point.latitude;
        if (point.latitude > maxLatitude) maxLatitude = point.latitude;
        if (point.longitude < minLongitude) minLongitude = point.longitude;
        if (point.longitude > maxLongitude) maxLongitude = point.longitude;
      }
    }
    if (points > 0) {
      entry = { bounds: { minLatitude, maxLatitude, minLongitude, maxLongitude }, polygons };
    }
  }
  obstacleMetadata.set(building, entry);
  return entry;
}

/** DEV attribution for discovery volume; reset by the caller when sampling. */
export const fallbackQueryStats = {
  placementCandidatesChecked: 0,
  obstacleQueryCalls: 0,
  obstacleCandidatesReturned: 0,
  bboxTests: 0,
  polygonsOverlapCalls: 0,
  // Coarse inner-phase attribution.
  candidateSetupMs: 0,
  placementAllowedMs: 0,
  obstacleMs: 0,
  roadClearanceSegmentMs: 0,
  roadClearanceConnectorMs: 0,
  emitMs: 0,
  // Candidate funnel.
  candidateSlotsConsidered: 0,
  hashDensityRejected: 0,
  candidatesConstructed: 0,
  placementAllowedRejected: 0,
  obstacleRejected: 0,
  roadClearanceRejected: 0,
  generatedAccepted: 0,
  // Road clearance internals.
  roadClearanceCalls: 0,
  roadSegmentsVisited: 0,
  segmentDistanceCalls: 0,
  connectorWidthMapsBuilt: 0,
  connectorRefsVisited: 0,
  connectorsTested: 0
};

export function resetFallbackQueryStats(): void {
  for (const key of Object.keys(fallbackQueryStats) as (keyof typeof fallbackQueryStats)[]) {
    fallbackQueryStats[key] = 0;
  }
  return;
  // eslint-disable-next-line no-unreachable

  fallbackQueryStats.placementCandidatesChecked = 0;
  fallbackQueryStats.obstacleQueryCalls = 0;
  fallbackQueryStats.obstacleCandidatesReturned = 0;
  fallbackQueryStats.bboxTests = 0;
  fallbackQueryStats.polygonsOverlapCalls = 0;
}

class ObstacleIndex {
  private readonly cells = new Map<string, IndexedObstacle[]>();
  /** DEV attribution: exact-predicate evaluations actually performed. */
  obstacleTests = 0;
  readonly indexedFootprints: number;

  constructor(realBuildings: readonly SemanticBuilding[]) {
    let indexed = 0;
    for (const building of realBuildings) {
      const entry = obstacleFor(building);
      if (!entry) continue;
      const bounds = entry.bounds;
      indexed += 1;
      for (const key of this.cellKeys(bounds)) {
        const bucket = this.cells.get(key);
        if (bucket) bucket.push(entry);
        else this.cells.set(key, [entry]);
      }
    }
    this.indexedFootprints = indexed;
  }

  private *cellKeys(bounds: FootprintBounds): Generator<string> {
    const minX = Math.floor(bounds.minLongitude / OBSTACLE_CELL_DEGREES);
    const maxX = Math.floor(bounds.maxLongitude / OBSTACLE_CELL_DEGREES);
    const minY = Math.floor(bounds.minLatitude / OBSTACLE_CELL_DEGREES);
    const maxY = Math.floor(bounds.maxLatitude / OBSTACLE_CELL_DEGREES);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) yield `${x}:${y}`;
    }
  }

  overlaps(footprint: readonly GeoPoint[]): boolean {
    const bounds = boundsOf(footprint);
    const seen = new Set<IndexedObstacle>();
    for (const key of this.cellKeys(bounds)) {
      const bucket = this.cells.get(key);
      if (!bucket) continue;
      for (const entry of bucket) {
        if (seen.has(entry)) continue;
        seen.add(entry);
        if (!boundsIntersect(bounds, entry.bounds)) continue;
        for (const polygon of entry.polygons) {
          this.obstacleTests += 1;
          if (polygonsOverlap(footprint, polygon)) return true;
        }
      }
    }
    return false;
  }
}

/**
 * Clearance against only the road entities whose exclusion corridor can reach
 * the candidate.
 *
 * Discovery is conservative: the candidate window is expanded by the tile's
 * largest corridor before querying, so a segment can never be missed. Every
 * surviving entity runs the identical metre-space predicate against the same
 * candidate-relative projection the reference uses, so the boolean is
 * unchanged.
 */
export function footprintClearsRoadGraph(
  footprint: readonly GeoPoint[],
  tile: RoadGraphTile
): boolean {
  if (footprint.length < 4) return false;
  const prepared = prepareRoadClearance(tile);
  const origin = footprint[0];
  const polygon = footprint.map((point) => toLocal(point, origin));
  const footprintBounds = boundsOf(footprint);

  fallbackQueryStats.roadClearanceCalls += 1;
  const segmentPhaseStartedAt = performance.now();
  const segmentWindow = expand(footprintBounds, prepared.maxHalfWidth + 1);
  const seenSegments = new Set<PreparedSegment>();
  for (const key of clearanceCellKeys(segmentWindow)) {
    const bucket = prepared.segmentCells.get(key);
    if (!bucket) continue;
    for (const entry of bucket) {
      if (seenSegments.has(entry)) continue;
      seenSegments.add(entry);
      if (!boundsIntersect(segmentWindow, entry.bounds)) continue;
      fallbackQueryStats.roadSegmentsVisited += 1;
      const corridor = entry.halfWidth;
      const line = entry.segment.geometry.map((point) => toLocal(point, origin));
      for (let roadEdge = 1; roadEdge < line.length; roadEdge += 1) {
        for (let buildingEdge = 1; buildingEdge < polygon.length; buildingEdge += 1) {
          fallbackQueryStats.segmentDistanceCalls += 1;
          if (
            segmentDistance(
              polygon[buildingEdge - 1],
              polygon[buildingEdge],
              line[roadEdge - 1],
              line[roadEdge]
            ) <
            corridor - 0.01
          ) {
            fallbackQueryStats.roadClearanceSegmentMs += performance.now() - segmentPhaseStartedAt;
            return false;
          }
        }
      }
    }
  }
  fallbackQueryStats.roadClearanceSegmentMs += performance.now() - segmentPhaseStartedAt;

  const connectorPhaseStartedAt = performance.now();
  const connectorWindow = expand(footprintBounds, prepared.maxConnectorRadius + 3);
  const seenConnectors = new Set<PreparedConnector>();
  for (const key of clearanceCellKeys(connectorWindow)) {
    const bucket = prepared.connectorCells.get(key);
    if (!bucket) continue;
    for (const entry of bucket) {
      if (seenConnectors.has(entry)) continue;
      seenConnectors.add(entry);
      fallbackQueryStats.connectorsTested += 1;
      const point = toLocal(entry.connector, origin);
      for (let edge = 1; edge < polygon.length; edge += 1) {
        if (pointSegmentDistance(point, polygon[edge - 1], polygon[edge]) < entry.radius + 2) {
          fallbackQueryStats.roadClearanceConnectorMs +=
            performance.now() - connectorPhaseStartedAt;
          return false;
        }
      }
    }
  }
  fallbackQueryStats.roadClearanceConnectorMs += performance.now() - connectorPhaseStartedAt;
  return true;
}

/**
 * Deterministic last-resort frontage strips. It refuses to run through a tile
 * with real footprints and cannot run without the caller's combined exclusion
 * mask, so water/airport/slope safety is never guessed inside this heuristic.
 */
export function roadAwareFallbackBuildings(
  tile: RoadGraphTile,
  context: RoadAwareFallbackContext
): readonly SemanticBuilding[] {
  // A count without geometry cannot prove where a gap is, so retain the old
  // conservative all-or-nothing behavior. Callers that provide actual local
  // footprints opt into bounded, cell-level gap filling.
  // A count without geometry cannot prove where a gap is. A candidate-local
  // query supplies that geometry on demand, so it satisfies the same
  // requirement the eager array did.
  if (
    (context.realBuildingCount > 0 && !context.realBuildings && !context.queryRealBuildings) ||
    context.populationDensity < 25
  ) {
    return [];
  }
  const maximum = context.maximumBuildings ?? 96;
  const buildings: SemanticBuilding[] = [];
  const query = context.queryRealBuildings;
  // Legacy array path stays intact for tests and non-runtime callers; only the
  // runtime opts into candidate-local discovery.
  const legacyBuildings = context.realBuildings ?? [];
  const overlapsKnownFootprint = (footprint: readonly GeoPoint[]): boolean => {
    if (!query) {
      // Original linear behaviour, retained verbatim for legacy callers.
      return legacyBuildings.some((building) =>
        building.footprint.polygons.some((polygon) => polygonsOverlap(footprint, polygon.outer))
      );
    }
    const bounds = boundsOf(footprint);
    fallbackQueryStats.obstacleQueryCalls += 1;
    const nearby = query({
      minLongitude: bounds.minLongitude,
      minLatitude: bounds.minLatitude,
      maxLongitude: bounds.maxLongitude,
      maxLatitude: bounds.maxLatitude
    });
    fallbackQueryStats.obstacleCandidatesReturned += nearby.length;
    for (const building of nearby) {
      const entry = obstacleFor(building);
      if (!entry) continue;
      fallbackQueryStats.bboxTests += 1;
      if (!boundsIntersect(bounds, entry.bounds)) continue;
      for (const polygon of entry.polygons) {
        fallbackQueryStats.polygonsOverlapCalls += 1;
        if (polygonsOverlap(footprint, polygon)) return true;
      }
    }
    return false;
  };
  const allowedRoads = new Set([
    "primary",
    "secondary",
    "tertiary",
    "residential",
    "living_street",
    "unclassified",
    "service"
  ]);
  for (const segment of tile.segments) {
    if (!allowedRoads.has(segment.roadClass)) continue;
    const flags = activeRoadFlags(segment);
    if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
    for (let edge = 1; edge < segment.geometry.length && buildings.length < maximum; edge += 1) {
      const start = segment.geometry[edge - 1];
      const end = segment.geometry[edge];
      const cosLat = Math.cos(((start.latitude + end.latitude) * 0.5 * Math.PI) / 180);
      const dx = (end.longitude - start.longitude) * 111_320 * cosLat;
      const dy = (end.latitude - start.latitude) * 110_540;
      const length = Math.hypot(dx, dy);
      const heading = Math.atan2(dy, dx);
      const spacing =
        segment.roadClass === "residential" ? 32 : segment.roadClass === "service" ? 65 : 48;
      for (
        let distance = 60;
        distance < length - 60 && buildings.length < maximum;
        distance += spacing
      ) {
        const t = distance / length;
        for (const side of [-1, 1]) {
          if (buildings.length >= maximum) break;
          const seed = `${segment.id}:${edge}:${Math.round(distance)}:${side}`;
          fallbackQueryStats.candidateSlotsConsidered += 1;
          if (hash(seed) > Math.min(0.92, Math.log1p(context.populationDensity) / 10)) {
            fallbackQueryStats.hashDensityRejected += 1;
            continue;
          }
          const candidateSetupStartedAt = performance.now();
          const width = 10 + hash(`${seed}:width`) * (segment.roadClass === "service" ? 35 : 12);
          const depth = 9 + hash(`${seed}:depth`) * (segment.roadClass === "service" ? 24 : 10);
          const verge = ["primary", "secondary", "tertiary"].includes(segment.roadClass)
            ? 4
            : segment.roadClass === "service"
              ? 2
              : 2.5;
          const frontageSetback = segment.roadClass === "primary" ? 6 : 3;
          const setback = resolveRoadWidth(segment) * 0.5 + verge + depth * 0.5 + frontageSetback;
          const center = {
            longitude:
              start.longitude +
              (end.longitude - start.longitude) * t +
              (-Math.sin(heading) * setback * side) / (111_320 * cosLat),
            latitude:
              start.latitude +
              (end.latitude - start.latitude) * t +
              (Math.cos(heading) * setback * side) / 110_540
          };
          const footprint = rectangle(center, heading, width, depth);
          fallbackQueryStats.candidateSetupMs += performance.now() - candidateSetupStartedAt;
          fallbackQueryStats.placementCandidatesChecked += 1;
          fallbackQueryStats.candidatesConstructed += 1;

          // Identical short-circuit order to the original single expression;
          // only split so each stage can be attributed.
          const placementStartedAt = performance.now();
          const placementOk = footprint.every((point) =>
            context.placementAllowed(point.latitude, point.longitude)
          );
          fallbackQueryStats.placementAllowedMs += performance.now() - placementStartedAt;
          if (!placementOk) {
            fallbackQueryStats.placementAllowedRejected += 1;
            continue;
          }

          const obstacleStartedAt = performance.now();
          const blocked = overlapsKnownFootprint(footprint);
          fallbackQueryStats.obstacleMs += performance.now() - obstacleStartedAt;
          if (blocked) {
            fallbackQueryStats.obstacleRejected += 1;
            continue;
          }

          if (!footprintClearsRoadGraph(footprint, tile)) {
            fallbackQueryStats.roadClearanceRejected += 1;
            continue;
          }
          const emitStartedAt = performance.now();
          const usage = archetypeFor(segment);
          const floors =
            usage === "residential"
              ? 1 + Math.floor(hash(`${seed}:floors`) * 4)
              : 1 + Math.floor(hash(`${seed}:floors`) * 3);
          buildings.push({
            id: `jl:fallback:${seed}`,
            footprint: {
              type: "Polygon",
              polygons: [{ outer: footprint }]
            },
            sources: [{ dataset: "Jet Legends road-aware synthetic fallback", confidence: 0.25 }],
            archetype: usage,
            numFloors: floors,
            semanticConfidence: 0.25,
            facadeMaterial:
              hash(`${seed}:style`) < 0.45
                ? "brick"
                : hash(`${seed}:style`) < 0.8
                  ? "stucco"
                  : "concrete",
            roof: { shape: usage === "warehouse" ? "flat" : "gabled", inferred: true }
          });
          fallbackQueryStats.generatedAccepted += 1;
          fallbackQueryStats.emitMs += performance.now() - emitStartedAt;
        }
      }
    }
  }
  return buildings;
}
