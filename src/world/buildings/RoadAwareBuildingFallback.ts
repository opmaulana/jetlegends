import {
  activeRoadFlags,
  resolveRoadWidth,
  type GeoPoint,
  type RoadGraphTile,
  type RoadSegment
} from "../roads";
import type { BuildingArchetype, SemanticBuilding } from "./BuildingGraph";

export interface RoadAwareFallbackContext {
  populationDensity: number;
  realBuildingCount: number;
  /** Real local footprints used for cell-level gap suppression. */
  realBuildings?: readonly SemanticBuilding[];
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
 * collinear *disjoint* segments because all four orientations are zero: with
 * A-B at (0,0)-(10,0) and C-D at (20,0)-(30,0) it claimed an intersection.
 * Collinearity is now only an intersection when a point actually lies within
 * the finite extent of the other segment.
 */
export function segmentsIntersect(
  a: LocalPoint,
  b: LocalPoint,
  c: LocalPoint,
  d: LocalPoint
): boolean {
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
export function footprintClearsRoadGraph(
  footprint: readonly GeoPoint[],
  tile: RoadGraphTile
): boolean {
  if (footprint.length < 4) return false;
  const origin = footprint[0];
  const polygon = footprint.map((point) => toLocal(point, origin));
  for (const segment of tile.segments) {
    const flags = activeRoadFlags(segment);
    if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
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
          return false;
        }
      }
    }
  }
  const connectedWidths = new Map<string, number>();
  for (const segment of tile.segments) {
    const flags = activeRoadFlags(segment);
    if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
    for (const reference of segment.connectorRefs) {
      connectedWidths.set(
        reference.connectorId,
        Math.max(connectedWidths.get(reference.connectorId) ?? 0, roadExclusionHalfWidth(segment))
      );
    }
  }
  for (const connector of tile.connectors) {
    const radius = connectedWidths.get(connector.id);
    if (!radius) continue;
    const point = toLocal(connector, origin);
    for (let edge = 1; edge < polygon.length; edge += 1) {
      if (pointSegmentDistance(point, polygon[edge - 1], polygon[edge]) < radius + 2) return false;
    }
  }
  return true;
}

export function pointInPolygon(point: LocalPoint, polygon: readonly LocalPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i];
    const b = polygon[j];
    // The crossing guard already excludes a horizontal edge, so the
    // denominator is non-zero. Clamping it with Math.max replaced any negative
    // denominator with +1e-12, destroying the sign on descending edges.
    if (a.y > point.y !== b.y > point.y) {
      const crossingX = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
      if (point.x < crossingX) inside = !inside;
    }
  }
  return inside;
}

export function polygonsOverlap(
  left: readonly GeoPoint[],
  right: readonly GeoPoint[]
): boolean {
  if (left.length < 4 || right.length < 4) return false;
  // toLocal is a positive affine axis scaling about a shared origin, so
  // disjoint geographic bounds imply disjoint projected polygons. Exact for
  // the non-antimeridian-spanning footprints the semantic tiles supply.
  if (!boundsIntersect(boundsOf(left), boundsOf(right))) return false;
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
  if ((context.realBuildingCount > 0 && !context.realBuildings) || context.populationDensity < 25)
    return [];
  const maximum = context.maximumBuildings ?? 96;
  const buildings: SemanticBuilding[] = [];
  const overlapsKnownFootprint = (footprint: readonly GeoPoint[]): boolean =>
    (context.realBuildings ?? []).some((building) =>
      building.footprint.polygons.some((polygon) => polygonsOverlap(footprint, polygon.outer))
    );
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
          if (hash(seed) > Math.min(0.92, Math.log1p(context.populationDensity) / 10)) continue;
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
          if (
            !footprint.every((point) =>
              context.placementAllowed(point.latitude, point.longitude)
            ) ||
            overlapsKnownFootprint(footprint) ||
            !footprintClearsRoadGraph(footprint, tile)
          )
            continue;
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
        }
      }
    }
  }
  return buildings;
}
