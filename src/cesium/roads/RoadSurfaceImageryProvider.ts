/**
 * The Overture road network as a worker-painted imagery layer (see
 * `WorkerRasterImageryProvider` for why imagery replaced the classification
 * volumes roads used to be).
 */
import type { ImageryLayer, Viewer } from "cesium";
import { leafAffinityKey, leafCandidates } from "../../world/roads/RoadLeafAddressing";
import type { RoadLeafSourceConfig } from "../../world/roads/RoadLeafSource";
import type { RoadRasterStyle } from "../../world/roads/RoadRasterPainter";
import type { SemanticTileAddress } from "../../world/semantic/SemanticWorld";
import type { WorldWorkerTransport } from "../../world/worker/WorldWorkerPool";
import {
  RASTER_TILE_SIZE,
  WorkerRasterImageryProvider,
  WorkerRasterLayer,
  type RasterSurfaceStats,
  type RasterTilePlan
} from "../raster/WorkerRasterImageryProvider";

export type RoadLeafState = "ready" | "pending" | "absent";

/** Whether a semantic leaf can be fetched now, may exist later, or never exists. */
export interface RoadLeafAvailability {
  state(address: SemanticTileAddress): RoadLeafState;
}

export type RoadSurfaceStats = RasterSurfaceStats;

export const ROAD_RASTER_MINIMUM_LEVEL = 12;
export const ROAD_RASTER_MAXIMUM_LEVEL = 19;

/**
 * The leaves a tile needs, when all are resolved: "pending" while any is
 * unresolved, "empty" when none exists.
 */
export function readyLeaves(
  tile: SemanticTileAddress,
  availableLevels: readonly number[],
  availability: RoadLeafAvailability
): SemanticTileAddress[] | "pending" | "empty" {
  const ready: SemanticTileAddress[] = [];
  for (const candidate of leafCandidates(tile, availableLevels)) {
    const state = availability.state(candidate);
    if (state === "pending") return "pending";
    if (state === "ready") ready.push(candidate);
  }
  return ready.length > 0 ? ready : "empty";
}

export class RoadSurfaceImageryProvider extends WorkerRasterImageryProvider {
  constructor(
    workers: WorldWorkerTransport,
    availableLevels: readonly number[],
    availability: RoadLeafAvailability,
    style: RoadRasterStyle = "surface",
    maximumInFlight = 24
  ) {
    super(
      workers,
      (tile): RasterTilePlan => {
        const leaves = readyLeaves(tile, availableLevels, availability);
        if (typeof leaves === "string") return leaves;
        return {
          request: { type: "roads:paint", tile, size: RASTER_TILE_SIZE, style, leaves },
          affinity: leafAffinityKey(tile, availableLevels)
        };
      },
      ROAD_RASTER_MINIMUM_LEVEL,
      ROAD_RASTER_MAXIMUM_LEVEL,
      maximumInFlight
    );
  }
}

/**
 * Owns the road imagery layer: configures the workers, keeps it above the
 * photography, repaints on style change and releases it while roads are off.
 */
export class RoadSurfaceLayer {
  private style: RoadRasterStyle = "surface";
  private readonly raster: WorkerRasterLayer;

  constructor(
    viewer: Viewer,
    workers: WorldWorkerTransport,
    config: RoadLeafSourceConfig,
    availability: RoadLeafAvailability
  ) {
    workers.broadcast({ type: "roads:configure", config });
    this.raster = new WorkerRasterLayer(
      viewer,
      () =>
        new RoadSurfaceImageryProvider(workers, config.availableLevels, availability, this.style),
      // Topmost: roads paint over every photographic layer.
      { minimumTerrainLevel: ROAD_RASTER_MINIMUM_LEVEL - 1 }
    );
  }

  /** Lifetime totals across every provider this layer has used. */
  get stats(): RoadSurfaceStats {
    return this.raster.stats;
  }

  get imageryLayer(): ImageryLayer | undefined {
    return this.raster.imageryLayer;
  }

  setVisible(visible: boolean): void {
    this.raster.setVisible(visible);
  }

  /** Debug semantic colouring repaints every tile, so it swaps in a fresh layer. */
  setStyle(style: RoadRasterStyle): void {
    if (style === this.style) return;
    this.style = style;
    this.raster.repaint();
  }

  destroy(): void {
    this.raster.destroy();
  }
}
