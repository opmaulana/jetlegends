/**
 * Paint rivers and lakes into one Web Mercator raster tile.
 *
 * Rivers were GroundPolylinePrimitives and lakes GroundPrimitives: terrain
 * classification volumes drawn without depth test, in two passes, as tall as
 * Cesium's approximate terrain heights. As imagery they cost the globe one
 * texture lookup. The look is kept: the same colours and alphas, rivers at
 * the same widths in pixels (an imagery texel is about a screen pixel), and
 * the same tier thresholds mapped from metres per pixel to zoom. Pure and
 * worker-safe; any 2D context with this surface will do.
 */
import { queryBoundsIndex } from "../roads/RoadLeafPack";
import type { MercatorBounds } from "../roads/RoadLeafAddressing";
import type { PackedLakes, PackedRivers } from "./HydroLeafPack";

export interface HydroCanvas2D {
  lineWidth: number;
  strokeStyle: string;
  fillStyle: string;
  lineCap: string;
  lineJoin: string;
  globalAlpha: number;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  stroke(): void;
  fill(fillRule?: "evenodd" | "nonzero"): void;
}

export interface HydroLayers {
  rivers: boolean;
  lakes: boolean;
}

/**
 * Lowest zoom each tier (major, medium, local) is drawn at. The old renderer
 * showed medium features below 260 m per pixel and local ones below 70; at
 * mid latitudes those are zoom 9 and 11.
 */
export const HYDRO_TIER_MINIMUM_ZOOM: readonly number[] = [0, 9, 11];

const RIVER_STYLE = [
  { color: "#397fa2", alpha: 0.84, width: 3.2 },
  { color: "#39758e", alpha: 0.84, width: 2.2 },
  { color: "#356877", alpha: 0.68, width: 1.35 }
] as const;
const LAKE_ALPHA = 0.78;
const LAKE_COLOR = "#347d99";
const RESERVOIR_COLOR = "#39778c";
/** Vertices nearer than this to the previous one (in pixels) are skipped. */
const MINIMUM_STEP_PIXELS = 0.4;

export interface HydroPaintScratch {
  stamp: Uint32Array;
  mark: number;
  out: number[];
}

export function createHydroPaintScratch(): HydroPaintScratch {
  return { stamp: new Uint32Array(1_024), mark: 0, out: [] };
}

export interface HydroPaintStats {
  empty: boolean;
  rivers: number;
  lakes: number;
}

function query(
  scratch: HydroPaintScratch,
  index: PackedRivers["index"],
  bounds: MercatorBounds,
  pad: number
): number[] {
  if (scratch.stamp.length < index.count) scratch.stamp = new Uint32Array(index.count * 2);
  scratch.mark += 1;
  if (scratch.mark >= 0xffffffff) {
    scratch.stamp.fill(0);
    scratch.mark = 1;
  }
  return queryBoundsIndex(
    index,
    bounds.minX - pad,
    bounds.minY - pad,
    bounds.maxX + pad,
    bounds.maxY + pad,
    scratch.stamp,
    scratch.mark,
    scratch.out
  );
}

export function paintHydroTile(
  context: HydroCanvas2D,
  bounds: MercatorBounds,
  zoom: number,
  size: number,
  rivers: readonly PackedRivers[],
  lakes: readonly PackedLakes[],
  layers: HydroLayers,
  scratch: HydroPaintScratch = createHydroPaintScratch()
): HydroPaintStats {
  const scale = size / (bounds.maxX - bounds.minX);
  const toX = (x: number) => (x - bounds.minX) * scale;
  const toY = (y: number) => (bounds.maxY - y) * scale;
  const pad = 4 / scale;
  const visibleTier = (tier: number) => zoom >= HYDRO_TIER_MINIMUM_ZOOM[tier];
  const stats: HydroPaintStats = { empty: true, rivers: 0, lakes: 0 };
  context.lineCap = "round";
  context.lineJoin = "round";

  if (layers.lakes) {
    for (const packed of lakes) {
      for (const polygon of query(scratch, packed.index, bounds, pad)) {
        if (!visibleTier(packed.tier[polygon])) continue;
        context.beginPath();
        for (
          let ring = packed.ringStart[polygon];
          ring < packed.ringStart[polygon + 1];
          ring += 1
        ) {
          tracePath(
            context,
            packed.points,
            packed.ringPointStart[ring],
            packed.ringPointCount[ring],
            toX,
            toY
          );
          context.closePath();
        }
        context.fillStyle = packed.reservoir[polygon] ? RESERVOIR_COLOR : LAKE_COLOR;
        context.globalAlpha = LAKE_ALPHA;
        context.fill("evenodd");
        stats.lakes += 1;
        stats.empty = false;
      }
    }
  }

  if (layers.rivers) {
    // Local first, so medium and major rivers draw over their tributaries.
    for (let tier = 2; tier >= 0; tier -= 1) {
      if (!visibleTier(tier)) continue;
      const style = RIVER_STYLE[tier];
      let drawn = 0;
      context.beginPath();
      for (const packed of rivers) {
        for (const reach of query(scratch, packed.index, bounds, pad)) {
          if (packed.tier[reach] !== tier) continue;
          tracePath(
            context,
            packed.points,
            packed.start[reach],
            packed.pointCount[reach],
            toX,
            toY
          );
          drawn += 1;
        }
      }
      if (drawn === 0) continue;
      context.strokeStyle = style.color;
      context.globalAlpha = style.alpha;
      context.lineWidth = style.width;
      context.stroke();
      stats.rivers += drawn;
      stats.empty = false;
    }
  }
  context.globalAlpha = 1;
  return stats;
}

function tracePath(
  context: HydroCanvas2D,
  points: Float64Array,
  first: number,
  count: number,
  toX: (x: number) => number,
  toY: (y: number) => number
): void {
  let lastX = toX(points[first * 2]);
  let lastY = toY(points[first * 2 + 1]);
  context.moveTo(lastX, lastY);
  for (let index = 1; index < count; index += 1) {
    const x = toX(points[(first + index) * 2]);
    const y = toY(points[(first + index) * 2 + 1]);
    const last = index === count - 1;
    if (
      !last &&
      Math.abs(x - lastX) < MINIMUM_STEP_PIXELS &&
      Math.abs(y - lastY) < MINIMUM_STEP_PIXELS
    ) {
      continue;
    }
    context.lineTo(x, y);
    lastX = x;
    lastY = y;
  }
}
