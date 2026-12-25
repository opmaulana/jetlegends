/**
 * HydroRIVERS and HydroLAKES as a worker-painted imagery layer.
 *
 * Rivers were GroundPolylinePrimitives and lakes GroundPrimitives: terrain
 * classification volumes, two extra passes without depth test every frame,
 * built on the main thread per streamed tile. Painted into imagery they cost
 * the globe one texture lookup (see `WorkerRasterImageryProvider`).
 */
import type { ImageryLayer, Viewer } from "cesium";
import type { HydroKindConfig } from "../../world/hydrology/HydroLeafSource";
import type { HydroLayers } from "../../world/hydrology/HydroRasterPainter";
import { leafAffinityKey } from "../../world/roads/RoadLeafAddressing";
import {
  semanticTileKey,
  type SemanticTileAddress,
  type SemanticWorldManifest
} from "../../world/semantic/SemanticWorld";
import type { WorldWorkerTransport } from "../../world/worker/WorldWorkerPool";
import {
  RASTER_TILE_SIZE,
  WorkerRasterImageryProvider,
  WorkerRasterLayer,
  type RasterSurfaceStats,
  type RasterTilePlan
} from "../raster/WorkerRasterImageryProvider";
import { readyLeaves, type RoadLeafAvailability } from "../roads/RoadSurfaceImageryProvider";

/**
 * Finest raster level. Beyond it Cesium magnifies level-14 tiles, so near the
 * ground a river widens with the land instead of staying a hairline.
 */
export const HYDRO_RASTER_MAXIMUM_LEVEL = 14;

/** Where one hydrology kind's leaves are and whether a given one exists. */
export interface HydroKindPlan {
  levels: readonly number[];
  availability: RoadLeafAvailability;
  config: HydroKindConfig;
}

/**
 * The leaf plan for a kind, or undefined when the world has none of it. An
 * exact tile index is authoritative (its levels and membership); without one
 * the manifest's levels are probed and a 404 means absent.
 */
export function hydroKindPlan(
  manifest: SemanticWorldManifest,
  kind: "hydroRivers" | "hydroLakes"
): HydroKindPlan | undefined {
  const endpoint = manifest[kind];
  if (!endpoint) return undefined;
  const index = manifest.tileIndex?.[kind];
  if (!index) {
    return {
      levels: manifest.availableLevels,
      availability: { state: () => "ready" },
      config: { endpoint }
    };
  }
  if (index.length === 0) return undefined;
  const present = new Set(index.map((address) => semanticTileKey(address)));
  return {
    levels: [...new Set(index.map((address) => address.z))].sort((a, b) => a - b),
    availability: {
      state: (address) => (present.has(semanticTileKey(address)) ? "ready" : "absent")
    },
    config: { endpoint, indexedAddresses: index }
  };
}

/**
 * Coarsest raster level: two above the deepest leaf level, so a tile needs at
 * most 16 leaves of a kind (and none are skipped by bounded descent).
 */
export function hydroMinimumLevel(plans: readonly (HydroKindPlan | undefined)[]): number {
  const deepest = Math.max(
    0,
    ...plans.flatMap((plan) => (plan ? [Math.max(...plan.levels)] : []))
  );
  return Math.min(HYDRO_RASTER_MAXIMUM_LEVEL, Math.max(0, deepest - 2));
}

export class HydroSurfaceImageryProvider extends WorkerRasterImageryProvider {
  constructor(
    workers: WorldWorkerTransport,
    rivers: HydroKindPlan | undefined,
    lakes: HydroKindPlan | undefined,
    layers: HydroLayers,
    maximumInFlight = 16
  ) {
    const affinityLevels = rivers?.levels ?? lakes?.levels ?? [];
    super(
      workers,
      (tile): RasterTilePlan => {
        const riverLeaves =
          layers.rivers && rivers ? readyLeaves(tile, rivers.levels, rivers.availability) : "empty";
        const lakeLeaves =
          layers.lakes && lakes ? readyLeaves(tile, lakes.levels, lakes.availability) : "empty";
        if (riverLeaves === "pending" || lakeLeaves === "pending") return "pending";
        if (riverLeaves === "empty" && lakeLeaves === "empty") return "empty";
        const leaves = (value: SemanticTileAddress[] | "empty") => (value === "empty" ? [] : value);
        return {
          request: {
            type: "hydro:paint",
            tile,
            size: RASTER_TILE_SIZE,
            layers,
            rivers: leaves(riverLeaves),
            lakes: leaves(lakeLeaves)
          },
          affinity: leafAffinityKey(tile, affinityLevels)
        };
      },
      hydroMinimumLevel([rivers, lakes]),
      HYDRO_RASTER_MAXIMUM_LEVEL,
      maximumInFlight
    );
  }
}

/**
 * Owns the hydrology imagery layer: configures the workers, keeps it directly
 * below the road surface, repaints when the river or lake switch changes and
 * releases it while both are off.
 */
export class HydroSurfaceLayer {
  private layers: HydroLayers = { rivers: true, lakes: true };
  private readonly raster?: WorkerRasterLayer;

  constructor(
    viewer: Viewer,
    workers: WorldWorkerTransport,
    manifest: SemanticWorldManifest,
    options: { below?: () => ImageryLayer | undefined; suppressed?: boolean } = {}
  ) {
    const rivers = hydroKindPlan(manifest, "hydroRivers");
    const lakes = hydroKindPlan(manifest, "hydroLakes");
    if ((!rivers && !lakes) || options.suppressed) return;
    workers.broadcast({
      type: "hydro:configure",
      config: {
        overtureRelease: manifest.overtureRelease,
        rivers: rivers?.config,
        lakes: lakes?.config
      }
    });
    this.raster = new WorkerRasterLayer(
      viewer,
      () => new HydroSurfaceImageryProvider(workers, rivers, lakes, { ...this.layers }),
      {
        minimumTerrainLevel: Math.max(0, hydroMinimumLevel([rivers, lakes]) - 1),
        below: options.below
      }
    );
  }

  get stats(): RasterSurfaceStats | undefined {
    return this.raster?.stats;
  }

  get imageryLayer(): ImageryLayer | undefined {
    return this.raster?.imageryLayer;
  }

  /** Player layer switches: a change repaints; both off releases the layer outright. */
  setLayerVisibility(input: HydroLayers): void {
    if (input.rivers === this.layers.rivers && input.lakes === this.layers.lakes) return;
    this.layers = { rivers: input.rivers, lakes: input.lakes };
    if (!this.raster) return;
    this.raster.setVisible(false);
    if (!input.rivers && !input.lakes) return;
    this.raster.repaint();
    this.raster.setVisible(true);
  }

  destroy(): void {
    this.raster?.destroy();
  }
}
