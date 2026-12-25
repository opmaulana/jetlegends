/**
 * A semantic road leaf packed for off-thread work.
 *
 * Painting a 256 px raster tile or seeding a light field must not walk every
 * segment object of a dense leaf. Packing converts the leaf once into flat
 * typed arrays in EPSG:3857 metres plus a bucket grid, so a tile query visits
 * only the segments near it. Pure and worker-safe.
 */
import type { RoadClass, RoadGraphTile, RoadSegment, RoadSurface } from "./RoadGraph";
import {
  activeRoadFlags,
  isPavedTransport,
  resolveRoadWidth,
  roadSurfaceAt
} from "./RoadSemantics";

export const EARTH_RADIUS_METERS = 6_378_137;
export const MERCATOR_EXTENT = Math.PI * EARTH_RADIUS_METERS;
const MAXIMUM_MERCATOR_LATITUDE = 85.05112878;

export function mercatorX(longitude: number): number {
  return (longitude * Math.PI * EARTH_RADIUS_METERS) / 180;
}

export function mercatorY(latitude: number): number {
  const clamped = Math.max(
    -MAXIMUM_MERCATOR_LATITUDE,
    Math.min(MAXIMUM_MERCATOR_LATITUDE, latitude)
  );
  return EARTH_RADIUS_METERS * Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360));
}

export function latitudeFromMercatorY(y: number): number {
  return ((2 * Math.atan(Math.exp(y / EARTH_RADIUS_METERS)) - Math.PI / 2) * 180) / Math.PI;
}

/** Road classes in draw order: lower ranks are painted first, so majors cover minors. */
export const ROAD_CLASS_CODES: readonly RoadClass[] = [
  "footway",
  "steps",
  "path",
  "cycleway",
  "bridleway",
  "pedestrian",
  "track",
  "service",
  "unknown",
  "unclassified",
  "living_street",
  "residential",
  "tertiary",
  "secondary",
  "primary",
  "trunk",
  "motorway"
];
const CLASS_CODE = new Map(ROAD_CLASS_CODES.map((roadClass, index) => [roadClass, index]));

export const SURFACE_CODES: readonly RoadSurface[] = [
  "asphalt",
  "concrete",
  "paved",
  "gravel",
  "dirt",
  "paving_stones",
  "metal",
  "unknown"
];
const SURFACE_CODE = new Map(SURFACE_CODES.map((surface, index) => [surface, index]));

export const ROAD_FLAG_BRIDGE = 1;
export const ROAD_FLAG_TUNNEL = 2;
export const ROAD_FLAG_CONSTRUCTION = 4;
export const ROAD_FLAG_TWO_WAY = 8;
export const ROAD_FLAG_NON_ROAD = 16;

export const BUCKETS_PER_SIDE = 32;

export interface PackedRoadLeaf {
  segmentCount: number;
  /** Mercator x/y of every vertex, interleaved. */
  points: Float64Array;
  /** First vertex (index into points / 2) and vertex count of each segment. */
  start: Uint32Array;
  count: Uint32Array;
  classCode: Uint8Array;
  surfaceCode: Uint8Array;
  flags: Uint8Array;
  widthMeters: Float32Array;
  /** minX, minY, maxX, maxY per segment. */
  bounds: Float64Array;
  /** Leaf extent in mercator metres. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** CSR bucket index: segments of bucket b are bucketItems[bucketStart[b] .. bucketStart[b + 1]). */
  bucketStart: Uint32Array;
  bucketItems: Uint32Array;
  byteLength: number;
}

/** Pack every road segment of a leaf's features. Non-road transport is kept but flagged. */
export function packRoadLeaf(features: readonly RoadGraphTile[]): PackedRoadLeaf {
  const segments: RoadSegment[] = [];
  for (const feature of features) for (const segment of feature.segments) segments.push(segment);
  let vertexTotal = 0;
  for (const segment of segments) vertexTotal += segment.geometry.length;
  const points = new Float64Array(vertexTotal * 2);
  const start = new Uint32Array(segments.length);
  const count = new Uint32Array(segments.length);
  const classCode = new Uint8Array(segments.length);
  const surfaceCode = new Uint8Array(segments.length);
  const flags = new Uint8Array(segments.length);
  const widthMeters = new Float32Array(segments.length);
  const bounds = new Float64Array(segments.length * 4);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let cursor = 0;
  segments.forEach((segment, index) => {
    start[index] = cursor;
    count[index] = segment.geometry.length;
    classCode[index] = CLASS_CODE.get(segment.roadClass) ?? CLASS_CODE.get("unknown")!;
    surfaceCode[index] = SURFACE_CODE.get(roadSurfaceAt(segment)) ?? SURFACE_CODES.length - 1;
    widthMeters[index] = resolveRoadWidth(segment);
    const active = activeRoadFlags(segment);
    flags[index] =
      (active.has("bridge") ? ROAD_FLAG_BRIDGE : 0) |
      (active.has("tunnel") || active.has("indoor") ? ROAD_FLAG_TUNNEL : 0) |
      (active.has("construction") ? ROAD_FLAG_CONSTRUCTION : 0) |
      (segment.direction === "both" || segment.direction === undefined ? ROAD_FLAG_TWO_WAY : 0) |
      (isPavedTransport(segment) ? 0 : ROAD_FLAG_NON_ROAD);
    let sMinX = Infinity;
    let sMinY = Infinity;
    let sMaxX = -Infinity;
    let sMaxY = -Infinity;
    for (const point of segment.geometry) {
      const x = mercatorX(point.longitude);
      const y = mercatorY(point.latitude);
      points[cursor * 2] = x;
      points[cursor * 2 + 1] = y;
      cursor += 1;
      if (x < sMinX) sMinX = x;
      if (y < sMinY) sMinY = y;
      if (x > sMaxX) sMaxX = x;
      if (y > sMaxY) sMaxY = y;
    }
    bounds.set([sMinX, sMinY, sMaxX, sMaxY], index * 4);
    minX = Math.min(minX, sMinX);
    minY = Math.min(minY, sMinY);
    maxX = Math.max(maxX, sMaxX);
    maxY = Math.max(maxY, sMaxY);
  });
  if (segments.length === 0) {
    minX = minY = maxX = maxY = 0;
  }
  const { bucketStart, bucketItems } = buildBuckets(
    bounds,
    segments.length,
    minX,
    minY,
    maxX,
    maxY
  );
  const byteLength =
    points.byteLength +
    start.byteLength +
    count.byteLength +
    classCode.byteLength * 3 +
    widthMeters.byteLength +
    bounds.byteLength +
    bucketStart.byteLength +
    bucketItems.byteLength;
  return {
    segmentCount: segments.length,
    points,
    start,
    count,
    classCode,
    surfaceCode,
    flags,
    widthMeters,
    bounds,
    minX,
    minY,
    maxX,
    maxY,
    bucketStart,
    bucketItems,
    byteLength
  };
}

function bucketRange(
  low: number,
  high: number,
  origin: number,
  span: number
): readonly [number, number] {
  const scale = BUCKETS_PER_SIDE / Math.max(span, 1e-6);
  const first = Math.max(0, Math.min(BUCKETS_PER_SIDE - 1, Math.floor((low - origin) * scale)));
  const last = Math.max(0, Math.min(BUCKETS_PER_SIDE - 1, Math.floor((high - origin) * scale)));
  return [first, last];
}

/**
 * A CSR bucket grid over `count` axis-aligned boxes (`bounds` holds minX,
 * minY, maxX, maxY per item) inside the extent: items of bucket b are
 * `bucketItems[bucketStart[b] .. bucketStart[b + 1])`.
 */
export interface BoundsIndex {
  count: number;
  bounds: Float64Array;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  bucketStart: Uint32Array;
  bucketItems: Uint32Array;
}

export function buildBoundsIndex(
  bounds: Float64Array,
  count: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): BoundsIndex {
  return {
    count,
    bounds,
    minX,
    minY,
    maxX,
    maxY,
    ...buildBuckets(bounds, count, minX, minY, maxX, maxY)
  };
}

function buildBuckets(
  bounds: Float64Array,
  segmentCount: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): { bucketStart: Uint32Array; bucketItems: Uint32Array } {
  const bucketCount = BUCKETS_PER_SIDE * BUCKETS_PER_SIDE;
  const counts = new Uint32Array(bucketCount + 1);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const visit = (segment: number, apply: (bucket: number) => void) => {
    const [x0, x1] = bucketRange(bounds[segment * 4], bounds[segment * 4 + 2], minX, spanX);
    const [y0, y1] = bucketRange(bounds[segment * 4 + 1], bounds[segment * 4 + 3], minY, spanY);
    for (let y = y0; y <= y1; y += 1)
      for (let x = x0; x <= x1; x += 1) apply(y * BUCKETS_PER_SIDE + x);
  };
  for (let segment = 0; segment < segmentCount; segment += 1)
    visit(segment, (bucket) => (counts[bucket + 1] += 1));
  for (let bucket = 0; bucket < bucketCount; bucket += 1) counts[bucket + 1] += counts[bucket];
  const bucketItems = new Uint32Array(counts[bucketCount]);
  const fill = counts.slice(0, bucketCount);
  for (let segment = 0; segment < segmentCount; segment += 1) {
    visit(segment, (bucket) => {
      bucketItems[fill[bucket]] = segment;
      fill[bucket] += 1;
    });
  }
  return { bucketStart: counts, bucketItems };
}

/**
 * Segments whose bounds intersect the rectangle, each once. `stamp` is a
 * caller-owned scratch array (length >= segmentCount) and `mark` a value not
 * used in it yet, so repeated queries need no allocation or clearing.
 */
export function querySegments(
  leaf: PackedRoadLeaf,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  stamp: Uint32Array,
  mark: number,
  out: number[]
): number[] {
  return queryBoundsIndex(
    {
      count: leaf.segmentCount,
      bounds: leaf.bounds,
      minX: leaf.minX,
      minY: leaf.minY,
      maxX: leaf.maxX,
      maxY: leaf.maxY,
      bucketStart: leaf.bucketStart,
      bucketItems: leaf.bucketItems
    },
    minX,
    minY,
    maxX,
    maxY,
    stamp,
    mark,
    out
  );
}

/** Items of `index` whose boxes intersect the rectangle, each once (see `querySegments`). */
export function queryBoundsIndex(
  index: BoundsIndex,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  stamp: Uint32Array,
  mark: number,
  out: number[]
): number[] {
  out.length = 0;
  if (
    index.count === 0 ||
    maxX < index.minX ||
    minX > index.maxX ||
    maxY < index.minY ||
    minY > index.maxY
  ) {
    return out;
  }
  const [x0, x1] = bucketRange(minX, maxX, index.minX, index.maxX - index.minX);
  const [y0, y1] = bucketRange(minY, maxY, index.minY, index.maxY - index.minY);
  const { bucketStart, bucketItems, bounds } = index;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const bucket = y * BUCKETS_PER_SIDE + x;
      for (let item = bucketStart[bucket]; item < bucketStart[bucket + 1]; item += 1) {
        const segment = bucketItems[item];
        if (stamp[segment] === mark) continue;
        stamp[segment] = mark;
        if (
          bounds[segment * 4 + 2] < minX ||
          bounds[segment * 4] > maxX ||
          bounds[segment * 4 + 3] < minY ||
          bounds[segment * 4 + 1] > maxY
        )
          continue;
        out.push(segment);
      }
    }
  }
  return out;
}
