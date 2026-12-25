/**
 * HydroRIVERS and HydroLAKES leaves packed for raster painting.
 *
 * A z8 hydrology leaf spans ~120 km; a raster tile near the aircraft is a
 * few hundred metres. Packing converts a leaf once into flat Web Mercator
 * arrays plus a bucket grid per feature kind, so painting a tile visits only
 * the reaches and lakes near it. Pure and worker-safe.
 */
import { buildBoundsIndex, mercatorX, mercatorY, type BoundsIndex } from "../roads/RoadLeafPack";
import type { HydroGraphTile, HydroReach } from "./HydroGraph";
import type { HydroLake, HydroLakeTile } from "./HydroLakeField";

/** 0 major, 1 medium, 2 local: the visibility tiers rivers and lakes are drawn in. */
export type HydroTierCode = 0 | 1 | 2;

export function riverTierCode(reach: HydroReach): HydroTierCode {
  if ((reach.streamOrder ?? 0) >= 6 || (reach.dischargeCubicMetersPerSecond ?? 0) >= 1_000)
    return 0;
  if ((reach.streamOrder ?? 0) >= 4 || (reach.dischargeCubicMetersPerSecond ?? 0) >= 80) return 1;
  return 2;
}

export function lakeTierCode(lake: HydroLake): HydroTierCode {
  const area = lake.areaSquareKilometers ?? 0;
  return area >= 250 ? 0 : area >= 5 ? 1 : 2;
}

export interface PackedRivers {
  /** Mercator x/y of every vertex, interleaved. */
  points: Float64Array;
  start: Uint32Array;
  pointCount: Uint32Array;
  tier: Uint8Array;
  index: BoundsIndex;
  byteLength: number;
}

export interface PackedLakes {
  points: Float64Array;
  /** Rings of polygon p: `ringStart[p] .. ringStart[p + 1]` (outer ring first, then holes). */
  ringStart: Uint32Array;
  ringPointStart: Uint32Array;
  ringPointCount: Uint32Array;
  tier: Uint8Array;
  reservoir: Uint8Array;
  index: BoundsIndex;
  byteLength: number;
}

interface Extent {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function indexBytes(index: BoundsIndex): number {
  return index.bounds.byteLength + index.bucketStart.byteLength + index.bucketItems.byteLength;
}

function emptyExtent(): Extent {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

function finish(extent: Extent): Extent {
  return Number.isFinite(extent.minX) ? extent : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

export function packRivers(tiles: readonly HydroGraphTile[]): PackedRivers {
  const reaches = tiles.flatMap((tile) =>
    tile.reaches.filter((reach) => reach.coordinates.length >= 2)
  );
  let total = 0;
  for (const reach of reaches) total += reach.coordinates.length;
  const points = new Float64Array(total * 2);
  const start = new Uint32Array(reaches.length);
  const pointCount = new Uint32Array(reaches.length);
  const tier = new Uint8Array(reaches.length);
  const bounds = new Float64Array(reaches.length * 4);
  const extent = emptyExtent();
  let cursor = 0;
  reaches.forEach((reach, index) => {
    start[index] = cursor;
    pointCount[index] = reach.coordinates.length;
    tier[index] = riverTierCode(reach);
    const box = emptyExtent();
    for (const point of reach.coordinates) {
      const x = mercatorX(point.longitude);
      const y = mercatorY(point.latitude);
      points[cursor * 2] = x;
      points[cursor * 2 + 1] = y;
      cursor += 1;
      box.minX = Math.min(box.minX, x);
      box.minY = Math.min(box.minY, y);
      box.maxX = Math.max(box.maxX, x);
      box.maxY = Math.max(box.maxY, y);
    }
    bounds.set([box.minX, box.minY, box.maxX, box.maxY], index * 4);
    extent.minX = Math.min(extent.minX, box.minX);
    extent.minY = Math.min(extent.minY, box.minY);
    extent.maxX = Math.max(extent.maxX, box.maxX);
    extent.maxY = Math.max(extent.maxY, box.maxY);
  });
  const { minX, minY, maxX, maxY } = finish(extent);
  const index = buildBoundsIndex(bounds, reaches.length, minX, minY, maxX, maxY);
  return {
    points,
    start,
    pointCount,
    tier,
    index,
    byteLength:
      points.byteLength +
      start.byteLength +
      pointCount.byteLength +
      tier.byteLength +
      indexBytes(index)
  };
}

export function packLakes(tiles: readonly HydroLakeTile[]): PackedLakes {
  const polygons: {
    lake: HydroLake;
    rings: readonly (readonly { latitude: number; longitude: number }[])[];
  }[] = [];
  for (const tile of tiles) {
    for (const lake of tile.lakes) {
      for (const polygon of lake.polygons) {
        if (polygon.outer.length < 4) continue;
        polygons.push({
          lake,
          rings: [polygon.outer, ...(polygon.holes ?? []).filter((hole) => hole.length >= 4)]
        });
      }
    }
  }
  let ringTotal = 0;
  let pointTotal = 0;
  for (const polygon of polygons) {
    ringTotal += polygon.rings.length;
    for (const ring of polygon.rings) pointTotal += ring.length;
  }
  const points = new Float64Array(pointTotal * 2);
  const ringStart = new Uint32Array(polygons.length + 1);
  const ringPointStart = new Uint32Array(ringTotal);
  const ringPointCount = new Uint32Array(ringTotal);
  const tier = new Uint8Array(polygons.length);
  const reservoir = new Uint8Array(polygons.length);
  const bounds = new Float64Array(polygons.length * 4);
  const extent = emptyExtent();
  let ring = 0;
  let cursor = 0;
  polygons.forEach((polygon, index) => {
    ringStart[index] = ring;
    tier[index] = lakeTierCode(polygon.lake);
    reservoir[index] = polygon.lake.reservoir ? 1 : 0;
    const box = emptyExtent();
    for (const ringPoints of polygon.rings) {
      ringPointStart[ring] = cursor;
      ringPointCount[ring] = ringPoints.length;
      ring += 1;
      for (const point of ringPoints) {
        const x = mercatorX(point.longitude);
        const y = mercatorY(point.latitude);
        points[cursor * 2] = x;
        points[cursor * 2 + 1] = y;
        cursor += 1;
        box.minX = Math.min(box.minX, x);
        box.minY = Math.min(box.minY, y);
        box.maxX = Math.max(box.maxX, x);
        box.maxY = Math.max(box.maxY, y);
      }
    }
    bounds.set([box.minX, box.minY, box.maxX, box.maxY], index * 4);
    extent.minX = Math.min(extent.minX, box.minX);
    extent.minY = Math.min(extent.minY, box.minY);
    extent.maxX = Math.max(extent.maxX, box.maxX);
    extent.maxY = Math.max(extent.maxY, box.maxY);
  });
  ringStart[polygons.length] = ring;
  const { minX, minY, maxX, maxY } = finish(extent);
  const index = buildBoundsIndex(bounds, polygons.length, minX, minY, maxX, maxY);
  return {
    points,
    ringStart,
    ringPointStart,
    ringPointCount,
    tier,
    reservoir,
    index,
    byteLength:
      points.byteLength +
      ringStart.byteLength +
      ringPointStart.byteLength +
      ringPointCount.byteLength +
      tier.byteLength +
      reservoir.byteLength +
      indexBytes(index)
  };
}
