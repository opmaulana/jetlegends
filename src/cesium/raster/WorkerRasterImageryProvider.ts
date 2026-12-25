/**
 * Imagery painted by the world workers from immutable semantic leaves.
 *
 * Roads, rivers and lakes used to be terrain-classification volumes: walls
 * spanning Cesium's approximate terrain heights, drawn without depth test in
 * extra passes every frame. Imagery is draped by the globe in its own pass,
 * LOD and mipmapping included, so a painted surface costs nothing per frame
 * beyond the textures Cesium already streams for every terrain tile.
 *
 * Painted tiles never go stale (their leaves are immutable for a release), so
 * nothing here depends on where the aircraft is. `requestImage` returns
 * undefined (Cesium retries next frame) only while a leaf's availability is
 * still unresolved or the paint queue is full.
 */
import {
  DiscardEmptyTileImagePolicy,
  Event,
  ImageryLayer,
  WebMercatorTilingScheme,
  type Viewer
} from "cesium";
import type { SemanticTileAddress } from "../../world/semantic/SemanticWorld";
import type { WorldWorkerTransport } from "../../world/worker/WorldWorkerPool";
import type {
  HydroPaintRequest,
  RoadsPaintRequest
} from "../../world/worker/WorldWorkerProtocol";

export type RasterPaintRequest = RoadsPaintRequest | HydroPaintRequest;

/** What to paint for a tile: a worker job, nothing ("empty"), or not yet knowable ("pending"). */
export type RasterTilePlan =
  | { request: RasterPaintRequest; affinity?: string }
  | "empty"
  | "pending";

export interface RasterSurfaceStats {
  requested: number;
  painted: number;
  empty: number;
  deferredUnresolved: number;
  deferredBusy: number;
  failed: number;
  inFlight: number;
  paintMsTotal: number;
}

export function emptyRasterSurfaceStats(): RasterSurfaceStats {
  return {
    requested: 0,
    painted: 0,
    empty: 0,
    deferredUnresolved: 0,
    deferredBusy: 0,
    failed: 0,
    inFlight: 0,
    paintMsTotal: 0
  };
}

export const RASTER_TILE_SIZE = 256;

export class WorkerRasterImageryProvider {
  readonly tilingScheme = new WebMercatorTilingScheme();
  readonly rectangle = this.tilingScheme.rectangle;
  readonly tileWidth = RASTER_TILE_SIZE;
  readonly tileHeight = RASTER_TILE_SIZE;
  readonly errorEvent = new Event();
  readonly hasAlphaChannel = true;
  /** Empty tiles are discarded: no texture, and Cesium falls back to the ancestor. */
  readonly tileDiscardPolicy = new DiscardEmptyTileImagePolicy();
  readonly proxy = undefined;
  readonly credit = undefined;
  readonly stats = emptyRasterSurfaceStats();

  constructor(
    private readonly workers: WorldWorkerTransport,
    private readonly plan: (tile: SemanticTileAddress) => RasterTilePlan,
    readonly minimumLevel: number,
    readonly maximumLevel: number,
    private readonly maximumInFlight = 24
  ) {}

  getTileCredits(): undefined {
    return undefined;
  }

  pickFeatures(): undefined {
    return undefined;
  }

  requestImage(
    x: number,
    y: number,
    level: number
  ): Promise<ImageBitmap | HTMLImageElement> | undefined {
    const plan = this.plan({ z: level, x, y });
    if (plan === "pending") {
      this.stats.deferredUnresolved += 1;
      return undefined;
    }
    if (plan === "empty") {
      this.stats.requested += 1;
      this.stats.empty += 1;
      return Promise.resolve(DiscardEmptyTileImagePolicy.EMPTY_IMAGE);
    }
    if (this.stats.inFlight >= this.maximumInFlight) {
      this.stats.deferredBusy += 1;
      return undefined;
    }
    this.stats.requested += 1;
    this.stats.inFlight += 1;
    const job: Promise<{ bitmap?: ImageBitmap; paintMs: number }> = this.workers.request(
      plan.request,
      { affinity: plan.affinity }
    );
    return job
      .then(
        (result) => {
          this.stats.paintMsTotal += result.paintMs;
          if (!result.bitmap) {
            this.stats.empty += 1;
            return DiscardEmptyTileImagePolicy.EMPTY_IMAGE;
          }
          this.stats.painted += 1;
          return result.bitmap;
        },
        (error: unknown) => {
          this.stats.failed += 1;
          throw error;
        }
      )
      .finally(() => {
        this.stats.inFlight -= 1;
      });
  }
}

/**
 * Owns one worker-painted imagery layer on a viewer: places it, swaps in a
 * fresh provider when what it paints changes (a new style repaints every
 * tile), and releases it entirely (textures included) while hidden.
 */
export class WorkerRasterLayer {
  private provider: WorkerRasterImageryProvider;
  private layer?: ImageryLayer;
  private visible: boolean;
  private readonly retired = emptyRasterSurfaceStats();

  constructor(
    private readonly viewer: Viewer,
    private readonly createProvider: () => WorkerRasterImageryProvider,
    private readonly options: {
      /** Coarser terrain tiles skip the layer (see `createLayer`). */
      minimumTerrainLevel: number;
      /** The layer goes directly below this one when it exists, else on top. */
      below?: () => ImageryLayer | undefined;
      visible?: boolean;
    }
  ) {
    this.provider = createProvider();
    this.visible = options.visible ?? true;
    if (this.visible) this.layer = this.createLayer();
  }

  /** Lifetime totals across every provider this layer has used. */
  get stats(): RasterSurfaceStats {
    const live = this.provider.stats;
    return {
      requested: this.retired.requested + live.requested,
      painted: this.retired.painted + live.painted,
      empty: this.retired.empty + live.empty,
      deferredUnresolved: this.retired.deferredUnresolved + live.deferredUnresolved,
      deferredBusy: this.retired.deferredBusy + live.deferredBusy,
      failed: this.retired.failed + live.failed,
      inFlight: live.inFlight,
      paintMsTotal: this.retired.paintMsTotal + live.paintMsTotal
    };
  }

  get imageryLayer(): ImageryLayer | undefined {
    return this.layer;
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    if (visible) this.layer = this.createLayer();
    else this.removeLayer();
  }

  /** Discard every painted tile and paint afresh with the provider factory's current inputs. */
  repaint(): void {
    this.removeLayer();
    const live = this.provider.stats;
    this.retired.requested += live.requested;
    this.retired.painted += live.painted;
    this.retired.empty += live.empty;
    this.retired.deferredUnresolved += live.deferredUnresolved;
    this.retired.deferredBusy += live.deferredBusy;
    this.retired.failed += live.failed;
    this.retired.paintMsTotal += live.paintMsTotal;
    this.provider = this.createProvider();
    if (this.visible) this.layer = this.createLayer();
  }

  destroy(): void {
    this.removeLayer();
  }

  private removeLayer(): void {
    const layer = this.layer;
    this.layer = undefined;
    if (!layer || this.viewer.isDestroyed()) return;
    if (this.viewer.imageryLayers.contains(layer)) this.viewer.imageryLayers.remove(layer, true);
  }

  private createLayer(): ImageryLayer {
    const layer = new ImageryLayer(this.provider as never, {
      // One geographic terrain level spans about two Web Mercator levels at
      // mid latitudes; never ask a coarse terrain tile for hundreds of rasters.
      minimumTerrainLevel: this.options.minimumTerrainLevel
    });
    const below = this.options.below?.();
    const layers = this.viewer.imageryLayers;
    if (below && layers.contains(below)) layers.add(layer, layers.indexOf(below));
    else layers.add(layer);
    return layer;
  }
}
