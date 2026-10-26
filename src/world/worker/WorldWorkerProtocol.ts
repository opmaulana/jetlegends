/**
 * Messages between the main thread and the world workers.
 *
 * The workers own every O(features) job the frame must never pay for:
 * terrain rasterisation, semantic tile decoding, road raster painting and
 * light-field construction. The main thread only orchestrates and uploads.
 */
import type {
  DegreesRectangle,
  ElevationGrid,
  QuantizedMeshPayload,
  TileAddress
} from "../elevation/ElevationGrid";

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

/** Requests answered by a worker; the result type is keyed by `type`. */
export type WorldWorkerRequest =
  | ElevationRasterizeRequest
  | ElevationPutRequest
  | ElevationDropRequest;

export interface WorldWorkerResults {
  "elevation:rasterize": ElevationGrid;
  "elevation:put": void;
  "elevation:drop": void;
}

export interface WorldWorkerEnvelope {
  /** 0 for fire-and-forget broadcasts. */
  id: number;
  request: WorldWorkerRequest;
}

export type WorldWorkerReply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** Transferable buffers inside a result, so replies move instead of copy. */
export function transferablesOf(value: unknown): Transferable[] {
  const buffers = new Set<ArrayBuffer>();
  const visit = (item: unknown, depth: number) => {
    if (!item || typeof item !== "object" || depth > 4) return;
    if (ArrayBuffer.isView(item)) {
      if (item.buffer instanceof ArrayBuffer) buffers.add(item.buffer);
      return;
    }
    if (item instanceof ArrayBuffer) {
      buffers.add(item);
      return;
    }
    if (typeof ImageBitmap !== "undefined" && item instanceof ImageBitmap) return;
    for (const child of Array.isArray(item) ? item : Object.values(item)) visit(child, depth + 1);
  };
  visit(value, 0);
  return [...buffers];
}
