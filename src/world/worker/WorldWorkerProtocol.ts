/**
 * Messages between the main thread and the world workers.
 *
 * The workers own every O(features) job the frame must never pay for:
 * terrain rasterisation, semantic tile decoding, road and hydrology raster
 * painting and light-field construction. The main thread only orchestrates and uploads.
 */
import type {
  DegreesRectangle,
  ElevationGrid,
  QuantizedMeshPayload,
  TileAddress
} from "../elevation/ElevationGrid";
import type { HydroLeafSourceConfig, HydroLeafSourceTelemetry } from "../hydrology/HydroLeafSource";
import type { HydroLayers } from "../hydrology/HydroRasterPainter";
import type { LightFieldCell } from "../lights/LightFieldBuilder";
import type { RoadLeafSourceConfig, RoadLeafSourceTelemetry } from "../roads/RoadLeafSource";
import type { RoadRasterStyle } from "../roads/RoadRasterPainter";
import type { SemanticTileAddress } from "../semantic/SemanticWorld";

export interface ElevationRasterizeRequest {
  type: "elevation:rasterize";
  tile: TileAddress;
  rectangle: DegreesRectangle;
  posts: number;
  payload: QuantizedMeshPayload;
}

export interface ElevationPutRequest {
  type: "elevation:put";
  grids: readonly ElevationGrid[];
}

export interface ElevationDropRequest {
  type: "elevation:drop";
  tiles: readonly TileAddress[];
}

export interface RoadsConfigureRequest {
  type: "roads:configure";
  config: RoadLeafSourceConfig;
}

export interface RoadsPaintRequest {
  type: "roads:paint";
  tile: SemanticTileAddress;
  size: number;
  style: RoadRasterStyle;
  /** Leaves that may hold data for the tile; absent ones are skipped. */
  leaves: readonly SemanticTileAddress[];
}

export interface RoadsPaintResult {
  /** Undefined when nothing was drawn (or no canvas exists, as in tests). */
  bitmap?: ImageBitmap;
  empty: boolean;
  segments: number;
  strokes: number;
  paintMs: number;
}

export interface HydroConfigureRequest {
  type: "hydro:configure";
  config: HydroLeafSourceConfig;
}

export interface HydroPaintRequest {
  type: "hydro:paint";
  tile: SemanticTileAddress;
  size: number;
  layers: HydroLayers;
  /** River and lake leaves that may hold data for the tile; absent ones are skipped. */
  rivers: readonly SemanticTileAddress[];
  lakes: readonly SemanticTileAddress[];
}

export interface HydroPaintResult {
  /** Undefined when nothing was drawn (or no canvas exists, as in tests). */
  bitmap?: ImageBitmap;
  empty: boolean;
  rivers: number;
  lakes: number;
  paintMs: number;
}

export interface LightsBuildRequest {
  type: "lights:build";
  cell: SemanticTileAddress;
  leaves: readonly SemanticTileAddress[];
  settlementIntensity: number;
  regionalEmission: number;
  traffic: boolean;
}

export interface WorkerTelemetryRequest {
  type: "telemetry";
}

export interface WorldWorkerTelemetry {
  elevationGrids: number;
  roads?: RoadLeafSourceTelemetry;
  hydro?: HydroLeafSourceTelemetry;
  rastersPainted: number;
  cellsBuilt: number;
}

/** Requests answered by a worker; the result type is keyed by `type`. */
export type WorldWorkerRequest =
  | ElevationRasterizeRequest
  | ElevationPutRequest
  | ElevationDropRequest
  | RoadsConfigureRequest
  | RoadsPaintRequest
  | HydroConfigureRequest
  | HydroPaintRequest
  | LightsBuildRequest
  | WorkerTelemetryRequest;

export interface WorldWorkerResults {
  "elevation:rasterize": ElevationGrid;
  "elevation:put": void;
  "elevation:drop": void;
  "roads:configure": void;
  "roads:paint": RoadsPaintResult;
  "hydro:configure": void;
  "hydro:paint": HydroPaintResult;
  "lights:build": LightFieldCell;
  telemetry: WorldWorkerTelemetry;
}

export interface WorldWorkerEnvelope {
  /** 0 for fire-and-forget broadcasts. */
  id: number;
  request: WorldWorkerRequest;
}

export type WorldWorkerReply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** Transferable buffers and bitmaps inside a result, so replies move instead of copy. */
export function transferablesOf(value: unknown): Transferable[] {
  const transferables = new Set<Transferable>();
  const visit = (item: unknown, depth: number) => {
    if (!item || typeof item !== "object" || depth > 4) return;
    if (ArrayBuffer.isView(item)) {
      if (item.buffer instanceof ArrayBuffer) transferables.add(item.buffer);
      return;
    }
    if (item instanceof ArrayBuffer) {
      transferables.add(item);
      return;
    }
    if (typeof ImageBitmap !== "undefined" && item instanceof ImageBitmap) {
      transferables.add(item);
      return;
    }
    for (const child of Array.isArray(item) ? item : Object.values(item)) visit(child, depth + 1);
  };
  visit(value, 0);
  return [...transferables];
}
