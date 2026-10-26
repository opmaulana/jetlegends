/**
 * Paints packed road leaves into one Web Mercator raster tile.
 *
 * The road surface is imagery: Cesium drapes it over terrain in the globe's
 * own pass, with exact LOD and no extra geometry, so a road costs nothing per
 * frame once its tile is painted. Widths are true metres at the tile's
 * latitude, so roads thin correctly with distance.
 *
 * Draw order is all casings, then all fills, then markings, each in class
 * order, which gives clean junctions without junction geometry. Every
 * (pass, style) group is a single stroke. Pure: draws through a minimal 2D
 * context interface, so it runs in a worker's OffscreenCanvas or a test's
 * recording context.
 */
import type { MercatorBounds } from "./RoadLeafAddressing";
import {
  ROAD_CLASS_CODES,
  ROAD_FLAG_BRIDGE,
  ROAD_FLAG_CONSTRUCTION,
  ROAD_FLAG_NON_ROAD,
  ROAD_FLAG_TUNNEL,
  ROAD_FLAG_TWO_WAY,
  SURFACE_CODES,
  latitudeFromMercatorY,
  querySegments,
  type PackedRoadLeaf
} from "./RoadLeafPack";

export interface RoadCanvas2D {
  lineWidth: number;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  globalAlpha: number;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  setLineDash(segments: number[]): void;
}

export type RoadRasterStyle = "surface" | "semantic";

export interface RoadPaintStats {
  segments: number;
  strokes: number;
  empty: boolean;
}

type Tier = "motorway" | "arterial" | "local" | "service" | "track" | "path";

const TIER_BY_CLASS: Record<string, Tier> = {
  motorway: "motorway",
  trunk: "motorway",
  primary: "arterial",
  secondary: "arterial",
  tertiary: "local",
  residential: "local",
  living_street: "local",
  unclassified: "local",
  unknown: "local",
  service: "service",
  track: "track",
  footway: "path",
  steps: "path",
  path: "path",
  cycleway: "path",
  bridleway: "path",
  pedestrian: "path"
};

const TIER_FILL: Record<Tier, string> = {
  motorway: "#56585c",
  arterial: "#5e6064",
  local: "#67696c",
  service: "#6e7073",
  track: "#7b6c52",
  path: "#a29c90"
};

const TIER_CASING: Record<Tier, string | undefined> = {
  motorway: "#26272a",
  arterial: "#2c2d30",
  local: "#34353a",
  service: "#3b3c40",
  track: undefined,
  path: undefined
};

const SURFACE_FILL: Partial<Record<string, string>> = {
  concrete: "#7a7b7c",
  paving_stones: "#83807a",
  gravel: "#7d6e55",
  dirt: "#7d6e55",
  metal: "#6b6f73"
};

const SEMANTIC_FILL: Record<Tier, string> = {
  motorway: "#ff3d52",
  arterial: "#ffd640",
  local: "#38e8ff",
  service: "#9c7cff",
  track: "#9c7cff",
  path: "#9c7cff"
};

/** Below this many pixels a road is not drawn at all. */
const MINIMUM_PIXELS: Record<Tier, number> = {
  motorway: 0.2,
  arterial: 0.25,
  local: 0.3,
  service: 0.4,
  track: 0.5,
  path: 0.7
};

const FILL_ALPHA = 0.94;
const CASING_ALPHA = 0.6;
const MARKING_MINIMUM_ZOOM = 17;

interface StrokeGroup {
  order: number;
  color: string;
  alpha: number;
  widthPx: number;
  dash?: number[];
  segments: number[];
  leaf: PackedRoadLeaf;
}

export interface RoadPaintScratch {
  stamps: WeakMap<PackedRoadLeaf, Uint32Array>;
  mark: number;
  selected: number[];
}

export function createRoadPaintScratch(): RoadPaintScratch {
  return { stamps: new WeakMap(), mark: 0, selected: [] };
}

export function paintRoadTile(
  context: RoadCanvas2D,
  bounds: MercatorBounds,
  zoom: number,
  size: number,
  leaves: readonly PackedRoadLeaf[],
  style: RoadRasterStyle = "surface",
  scratch: RoadPaintScratch = createRoadPaintScratch()
): RoadPaintStats {
  const span = bounds.maxX - bounds.minX;
  const scale = size / span;
  const latitude = latitudeFromMercatorY((bounds.minY + bounds.maxY) / 2);
  const groundMetresPerPixel = (span / size) * Math.cos((latitude * Math.PI) / 180);
  // Mercator metres per ground metre at this latitude.
  const stretch = 1 / Math.cos((latitude * Math.PI) / 180);
  const groups = new Map<string, StrokeGroup>();
  let segments = 0;

  const group = (
    key: string,
    leaf: PackedRoadLeaf,
    order: number,
    color: string,
    alpha: number,
    widthPx: number,
    dash?: number[]
  ): StrokeGroup => {
    const fullKey = `${key}|${leafIdentity(leaf)}`;
    let entry = groups.get(fullKey);
    if (!entry) {
      entry = { order, color, alpha, widthPx, dash, segments: [], leaf };
      groups.set(fullKey, entry);
    }
    return entry;
  };

  for (const leaf of leaves) {
    let stamp = scratch.stamps.get(leaf);
    if (!stamp || stamp.length < leaf.segmentCount) {
      stamp = new Uint32Array(Math.max(1, leaf.segmentCount));
      scratch.stamps.set(leaf, stamp);
    }
    scratch.mark = (scratch.mark + 1) >>> 0 || 1;
    // A road can overhang the tile by its half width; 40 m covers motorways.
    const margin = 40 * stretch;
    const selected = querySegments(
      leaf,
      bounds.minX - margin,
      bounds.minY - margin,
      bounds.maxX + margin,
      bounds.maxY + margin,
      stamp,
      scratch.mark,
      scratch.selected
    );
    for (const segment of selected) {
      const flags = leaf.flags[segment];
      if (flags & (ROAD_FLAG_TUNNEL | ROAD_FLAG_NON_ROAD)) continue;
      if (leaf.count[segment] < 2) continue;
      const classCode = leaf.classCode[segment];
      const roadClass = ROAD_CLASS_CODES[classCode];
      const tier = TIER_BY_CLASS[roadClass] ?? "local";
      const widthPx = leaf.widthMeters[segment] / groundMetresPerPixel;
      if (widthPx < MINIMUM_PIXELS[tier]) continue;
      if (tier === "path" && zoom < 16) continue;
      segments += 1;
      const coverage = Math.min(1, widthPx);
      const drawWidth = Math.max(1, quantize(widthPx));
      if (style === "semantic") {
        group(
          `f|${classCode}|${drawWidth}`,
          leaf,
          1_000 + classCode,
          SEMANTIC_FILL[tier],
          coverage,
          drawWidth
        ).segments.push(segment);
        continue;
      }
      const surface = SURFACE_CODES[leaf.surfaceCode[segment]];
      const bridge = (flags & ROAD_FLAG_BRIDGE) !== 0;
      const casing = TIER_CASING[tier];
      if (casing && widthPx >= 2.5) {
        const casingPx = Math.min(3, Math.max(0.6, widthPx * 0.12)) * (bridge ? 2 : 1);
        group(
          `c|${classCode}|${bridge}|${drawWidth}`,
          leaf,
          classCode,
          bridge ? "#1c1d20" : casing,
          CASING_ALPHA,
          quantize(widthPx + casingPx * 2)
        ).segments.push(segment);
      }
      const fill =
        flags & ROAD_FLAG_CONSTRUCTION ? "#7d6a48" : (SURFACE_FILL[surface] ?? TIER_FILL[tier]);
      const fillAlpha = (tier === "path" ? 0.6 : FILL_ALPHA) * coverage;
      group(
        `f|${classCode}|${fill}|${drawWidth}|${coverage.toFixed(2)}`,
        leaf,
        1_000 + classCode,
        fill,
        fillAlpha,
        drawWidth
      ).segments.push(segment);
      if (
        zoom >= MARKING_MINIMUM_ZOOM &&
        widthPx >= 9 &&
        (tier === "motorway" || tier === "arterial" || roadClass === "tertiary") &&
        surface !== "gravel" &&
        surface !== "dirt"
      ) {
        const twoWay = (flags & ROAD_FLAG_TWO_WAY) !== 0;
        const markPx = Math.max(1, 0.15 / groundMetresPerPixel);
        group(
          `m|${twoWay}|${quantize(markPx)}`,
          leaf,
          2_000 + classCode,
          twoWay ? "#d6b65a" : "#e9e9e6",
          0.85,
          quantize(markPx),
          [3 / groundMetresPerPixel, 6 / groundMetresPerPixel]
        ).segments.push(segment);
      }
    }
  }

  const ordered = [...groups.values()].sort((a, b) => a.order - b.order);
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const entry of ordered) {
    context.strokeStyle = entry.color;
    context.globalAlpha = entry.alpha;
    context.lineWidth = entry.widthPx;
    context.setLineDash(entry.dash ?? []);
    context.beginPath();
    const { points, start, count } = entry.leaf;
    for (const segment of entry.segments) {
      const first = start[segment];
      const last = first + count[segment];
      context.moveTo(
        (points[first * 2] - bounds.minX) * scale,
        (bounds.maxY - points[first * 2 + 1]) * scale
      );
      for (let vertex = first + 1; vertex < last; vertex += 1) {
        context.lineTo(
          (points[vertex * 2] - bounds.minX) * scale,
          (bounds.maxY - points[vertex * 2 + 1]) * scale
        );
      }
    }
    context.stroke();
  }
  context.setLineDash([]);
  context.globalAlpha = 1;
  return { segments, strokes: ordered.length, empty: segments === 0 };
}

/** Half-pixel width steps: fewer distinct groups, no visible banding. */
function quantize(widthPx: number): number {
  return Math.max(0.5, Math.round(widthPx * 2) / 2);
}

const leafIds = new WeakMap<PackedRoadLeaf, number>();
let nextLeafId = 1;
function leafIdentity(leaf: PackedRoadLeaf): number {
  let id = leafIds.get(leaf);
  if (id === undefined) {
    id = nextLeafId++;
    leafIds.set(leaf, id);
  }
  return id;
}
