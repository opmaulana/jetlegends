/**
 * The Overture road network as a Cesium imagery layer.
 *
 * Roads used to be thousands of terrain-classification volumes: every vertex
 * pair a wall spanning Cesium's approximate terrain heights (-4.6 km to
 * +1.2 km over Manhattan), drawn without depth test, twice. Imagery is draped
 * by the globe in its own pass, LOD and mipmapping included, so the road
 * surface now costs nothing per frame beyond the textures Cesium already
 * streams for every terrain tile.
 *
 * Tiles are painted by the world workers from immutable semantic leaves the
 * workers fetch themselves, so a painted tile is never stale and nothing here
 * depends on where the aircraft is. `requestImage` returns undefined (Cesium
 * retries next frame) only while a leaf's availability is still unresolved or
 * the paint queue is full.
 */
import {
  DiscardEmptyTileImagePolicy,
  Event,
  ImageryLayer,
  WebMercatorTilingScheme,
  type Viewer
} from "cesium";
import { leafAffinityKey, leafCandidates } from "../../world/roads/RoadLeafAddressing";
import type { RoadLeafSourceConfig } from "../../world/roads/RoadLeafSource";
import type { RoadRasterStyle } from "../../world/roads/RoadRasterPainter";
import type { SemanticTileAddress } from "../../world/semantic/SemanticWorld";
import type { WorldWorkerTransport } from "../../world/worker/WorldWorkerPool";

export type RoadLeafState = "ready" | "pending" | "absent";

/** Whether a semantic leaf can be fetched now, may exist later, or never exists. */
export interface RoadLeafAvailability {
  state(address: SemanticTileAddress): RoadLeafState;
}

export interface RoadSurfaceStats {
  requested: number;
  painted: number;
  empty: number;
  deferredUnresolved: number;
  deferredBusy: number;
  failed: number;
  inFlight: number;
  paintMsTotal: number;
}

export const ROAD_RASTER_MINIMUM_LEVEL = 12;
export const ROAD_RASTER_MAXIMUM_LEVEL = 19;
const TILE_SIZE = 256;

export class RoadSurfaceImageryProvider {
  readonly tilingScheme = new WebMercatorTilingScheme();
  readonly rectangle = this.tilingScheme.rectangle;
  readonly tileWidth = TILE_SIZE;
  readonly tileHeight = TILE_SIZE;
  readonly minimumLevel = ROAD_RASTER_MINIMUM_LEVEL;
  readonly maximumLevel = ROAD_RASTER_MAXIMUM_LEVEL;
  readonly errorEvent = new Event();
  readonly hasAlphaChannel = true;
  /** Empty tiles are discarded: no texture, and Cesium falls back to the ancestor. */
  readonly tileDiscardPolicy = new DiscardEmptyTileImagePolicy();
  readonly proxy = undefined;
  readonly credit = undefined;
  readonly stats: RoadSurfaceStats = {
    requested: 0,
    painted: 0,
    empty: 0,
    deferredUnresolved: 0,
    deferredBusy: 0,
    failed: 0,
    inFlight: 0,
    paintMsTotal: 0
  };

  constructor(
    private readonly workers: WorldWorkerTransport,
    private readonly availableLevels: readonly number[],
    private readonly availability: RoadLeafAvailability,
    private readonly style: RoadRasterStyle = "surface",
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
    const tile = { z: level, x, y };
    const ready: SemanticTileAddress[] = [];
    for (const candidate of leafCandidates(tile, this.availableLevels)) {
      const state = this.availability.state(candidate);
      if (state === "pending") {
        this.stats.deferredUnresolved += 1;
        return undefined;
      }
      if (state === "ready") ready.push(candidate);
    }
    this.stats.requested += 1;
    if (ready.length === 0) {
      this.stats.empty += 1;
      return Promise.resolve(DiscardEmptyTileImagePolicy.EMPTY_IMAGE);
    }
    if (this.stats.inFlight >= this.maximumInFlight) {
      this.stats.requested -= 1;
      this.stats.deferredBusy += 1;
      return undefined;
    }
    this.stats.inFlight += 1;
    return this.workers
      .request(
        { type: "roads:paint", tile, size: TILE_SIZE, style: this.style, leaves: ready },
        { affinity: leafAffinityKey(tile, this.availableLevels) }
      )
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
 * Owns the road imagery layer on a viewer: configures the workers, keeps the
 * layer above the photography, recreates it on style change, and releases it
 * entirely (textures included) while roads are switched off.
 */
export class RoadSurfaceLayer {
  private provider: RoadSurfaceImageryProvider;
  private layer?: ImageryLayer;
  private visible = true;
  private style: RoadRasterStyle = "surface";
  private readonly retired: RoadSurfaceStats = {
    requested: 0,
    painted: 0,
    empty: 0,
    deferredUnresolved: 0,
    deferredBusy: 0,
    failed: 0,
    inFlight: 0,
    paintMsTotal: 0
  };

  constructor(
    private readonly viewer: Viewer,
    private readonly workers: WorldWorkerTransport,
    private readonly config: RoadLeafSourceConfig,
    private readonly availability: RoadLeafAvailability
  ) {
    workers.broadcast({ type: "roads:configure", config });
    this.provider = this.createProvider();
    this.layer = this.createLayer();
  }

  /** Lifetime totals across every provider this layer has used. */
  get stats(): RoadSurfaceStats {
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

  /** Debug semantic colouring repaints every tile, so it swaps in a fresh layer. */
  setStyle(style: RoadRasterStyle): void {
    if (style === this.style) return;
    this.style = style;
    const wasVisible = this.visible;
    this.removeLayer();
    this.retire();
    this.provider = this.createProvider();
    if (wasVisible) this.layer = this.createLayer();
  }

  destroy(): void {
    this.removeLayer();
  }

  private retire(): void {
    const live = this.provider.stats;
    this.retired.requested += live.requested;
    this.retired.painted += live.painted;
    this.retired.empty += live.empty;
    this.retired.deferredUnresolved += live.deferredUnresolved;
    this.retired.deferredBusy += live.deferredBusy;
    this.retired.failed += live.failed;
    this.retired.paintMsTotal += live.paintMsTotal;
  }

  private removeLayer(): void {
    const layer = this.layer;
    this.layer = undefined;
    if (!layer || this.viewer.isDestroyed()) return;
    if (this.viewer.imageryLayers.contains(layer)) this.viewer.imageryLayers.remove(layer, true);
  }

  private createProvider(): RoadSurfaceImageryProvider {
    return new RoadSurfaceImageryProvider(
      this.workers,
      this.config.availableLevels,
      this.availability,
      this.style
    );
  }

  private createLayer(): ImageryLayer {
    const layer = new ImageryLayer(this.provider as never, {
      // One geographic terrain level spans about two Web Mercator levels at
      // mid latitudes; never ask a coarse terrain tile for hundreds of rasters.
      minimumTerrainLevel: ROAD_RASTER_MINIMUM_LEVEL - 1
    });
    // Topmost: roads paint over every photographic layer.
    this.viewer.imageryLayers.add(layer);
    return layer;
  }
}
