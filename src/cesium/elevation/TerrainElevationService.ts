/**
 * Ground height for world features, from the terrain Cesium actually renders.
 *
 * Callers `ensure` a rectangle at a level before placing features there, then
 * `sample` in O(1). Each covering terrain tile is requested once from the
 * active TerrainProvider and rasterised into a height grid by a world worker;
 * every worker and the main thread hold the grid, so feature placement can
 * run wherever it is cheapest. Where a level has no data, the deepest
 * ancestor that does is used instead, so `ensure` always settles.
 *
 * This replaces per-feature `globe.getHeight`, which ray-tests every triangle
 * of a loaded tile on the main thread and answers from whatever LOD happens
 * to be resident.
 */
import {
  GeographicTilingScheme,
  HeightmapEncoding,
  HeightmapTerrainData,
  QuantizedMeshTerrainData,
  Rectangle,
  type TerrainData,
  type TerrainProvider
} from "cesium";
import {
  ElevationStore,
  elevationTileKey,
  geographicTileRectangle,
  geographicTilesCovering,
  gridExtremes,
  rasterizeQuantizedMesh,
  type DegreesRectangle,
  type ElevationGrid,
  type QuantizedMeshPayload,
  type TileAddress
} from "../../world/elevation/ElevationGrid";
import type { GroundSource } from "../../world/elevation/GroundSource";
import type { WorldWorkerTransport } from "../../world/worker/WorldWorkerPool";

/** Grid posts per terrain tile: ~19 m spacing at level 15, never coarser than the source. */
export function elevationPostsForLevel(level: number): number {
  return level >= 15 ? 33 : 65;
}

/** The level whose tiles are fine enough to ground features within `distanceMeters` of the eye. */
export function elevationLevelForDistance(distanceMeters: number): number {
  if (distanceMeters <= 12_000) return 15;
  if (distanceMeters <= 30_000) return 14;
  return 13;
}

type RecordState =
  | "queued"
  | "requesting"
  | "rasterizing"
  | "sampling"
  | "ready"
  | "fallback"
  | "failed";

interface TileRecord {
  tile: TileAddress;
  key: number;
  state: RecordState;
  waiters: (() => void)[];
  lastTouchedMs: number;
  /** Ancestor whose data stands in for this tile. */
  fallbackKey?: number;
  attempts: number;
}

interface SamplingJob {
  record: TileRecord;
  data: TerrainData;
  rectangle: Rectangle;
  posts: number;
  heights: Float32Array;
  next: number;
}

/** A consumer of grid changes outside the world worker pool. */
export interface ElevationMirror {
  put(grids: readonly ElevationGrid[]): void;
  drop(tiles: readonly TileAddress[]): void;
}

export interface TerrainElevationTelemetry {
  residentGrids: number;
  queued: number;
  inFlight: number;
  rasterizing: number;
  sampling: number;
  ready: number;
  fallbacks: number;
  failed: number;
  gridsLoaded: number;
  gridsEvicted: number;
  residentBytes: number;
}

export interface TerrainElevationOptions {
  maximumGrids?: number;
  maximumConcurrentRequests?: number;
  /** Grids younger than this are never evicted, so an `ensure` cannot race its own eviction. */
  minimumResidencyMs?: number;
  now?: () => number;
}

const MINIMUM_LEVEL = 0;
const MAXIMUM_TILES_PER_ENSURE = 4_096;

export class TerrainElevationService implements GroundSource {
  /** Main-thread copy of every resident grid. */
  readonly store = new ElevationStore();
  private readonly records = new Map<number, TileRecord>();
  /** Records per state, kept on every transition so telemetry never scans the map. */
  private readonly stateCounts: Record<RecordState, number> = {
    queued: 0,
    requesting: 0,
    rasterizing: 0,
    sampling: 0,
    ready: 0,
    fallback: 0,
    failed: 0
  };
  private readonly fallbackChildren = new Map<number, Set<number>>();
  private readonly queue: TileRecord[] = [];
  private readonly sampling: SamplingJob[] = [];
  private readonly pendingBroadcast: ElevationGrid[] = [];
  private readonly mirrors = new Set<ElevationMirror>();
  private readonly maximumGrids: number;
  private readonly maximumConcurrent: number;
  private readonly minimumResidencyMs: number;
  private readonly now: () => number;
  private inFlight = 0;
  private gridsLoaded = 0;
  private gridsEvicted = 0;
  private residentBytes = 0;
  private destroyed = false;
  readonly supported: boolean;

  constructor(
    private readonly provider: TerrainProvider,
    private readonly transport: WorldWorkerTransport,
    options: TerrainElevationOptions = {}
  ) {
    this.maximumGrids = options.maximumGrids ?? 2_400;
    this.maximumConcurrent = options.maximumConcurrentRequests ?? 6;
    this.minimumResidencyMs = options.minimumResidencyMs ?? 15_000;
    this.now = options.now ?? (() => performance.now());
    this.supported = provider.tilingScheme instanceof GeographicTilingScheme;
    if (!this.supported) {
      console.warn(
        "Terrain elevation service needs a geographic terrain tiling scheme; heights unavailable."
      );
    }
  }

  /** O(1) ground height (metres above the ellipsoid) from the finest resident grid. */
  sample(longitude: number, latitude: number): number | undefined {
    return this.store.sample(longitude, latitude);
  }

  /** Whether every tile covering `rectangle` at `level` has settled. */
  isReady(rectangle: DegreesRectangle, level: number): boolean {
    if (!this.supported) return true;
    return geographicTilesCovering(rectangle, this.clampLevel(rectangle, level)).every((tile) =>
      this.settled(this.records.get(elevationTileKey(tile)))
    );
  }

  /**
   * Resolve once every terrain tile covering `rectangle` at `level` is resident
   * (or provably unavailable, in which case its ancestor's grid answers).
   */
  ensure(rectangle: DegreesRectangle, level: number): Promise<void> {
    if (!this.supported || this.destroyed) return Promise.resolve();
    return this.ensureTiles(geographicTilesCovering(rectangle, this.clampLevel(rectangle, level)));
  }

  /** `ensure` for an explicit tile set, e.g. only the tiles that actually hold features. */
  ensureTiles(tiles: readonly TileAddress[]): Promise<void> {
    if (!this.supported || this.destroyed) return Promise.resolve();
    const nowMs = this.now();
    const waits: Promise<void>[] = [];
    for (const tile of tiles) {
      const record = this.recordFor(tile, nowMs);
      if (this.settled(record)) continue;
      waits.push(new Promise((resolve) => record.waiters.push(resolve)));
    }
    return waits.length === 0 ? Promise.resolve() : Promise.all(waits).then(() => undefined);
  }

  /**
   * Request tiles without waiting for them, and keep them resident: each call
   * counts as a use, so a consumer that re-prefetches periodically is never
   * evicted from under.
   */
  prefetch(tiles: readonly TileAddress[]): void {
    if (!this.supported || this.destroyed) return;
    const nowMs = this.now();
    for (const tile of tiles) this.recordFor(tile, nowMs);
  }

  areTilesReady(tiles: readonly TileAddress[]): boolean {
    if (!this.supported) return true;
    return tiles.every((tile) => this.settled(this.records.get(elevationTileKey(tile))));
  }

  /** Per-frame pump: start requests, advance main-thread sampling, flush grid broadcasts. */
  update(budgetMs = 0.75): void {
    if (this.destroyed) return;
    const startedAt = this.now();
    while (this.inFlight < this.maximumConcurrent && this.queue.length > 0) {
      const record = this.queue.shift()!;
      if (record.state === "queued") this.start(record);
    }
    while (this.sampling.length > 0 && this.now() - startedAt < budgetMs) {
      this.advanceSampling(this.sampling[0], startedAt, budgetMs);
      if (this.sampling[0].next >= this.sampling[0].heights.length) {
        const job = this.sampling.shift()!;
        this.completeGrid(job.record, job.heights, job.posts);
      }
    }
    this.flushBroadcast();
    this.evict();
  }

  /**
   * Also send every grid change to `mirror` (a consumer outside the worker
   * pool), starting with every grid already resident. Returns a detach.
   */
  addMirror(mirror: ElevationMirror): () => void {
    this.mirrors.add(mirror);
    const resident = [...this.store.values()];
    if (resident.length > 0) mirror.put(resident);
    return () => this.mirrors.delete(mirror);
  }

  /** Send grids completed since the last frame now, before anything that depends on them. */
  flushBroadcast(): void {
    if (this.pendingBroadcast.length === 0) return;
    const grids = this.pendingBroadcast.splice(0);
    this.transport.broadcast({ type: "elevation:put", grids });
    for (const mirror of this.mirrors) mirror.put(grids);
  }

  get telemetry(): TerrainElevationTelemetry {
    const counts = this.stateCounts;
    return {
      residentGrids: this.store.size,
      queued: this.queue.length,
      inFlight: this.inFlight,
      rasterizing: counts.rasterizing,
      sampling: this.sampling.length,
      ready: counts.ready,
      fallbacks: counts.fallback,
      failed: counts.failed,
      gridsLoaded: this.gridsLoaded,
      gridsEvicted: this.gridsEvicted,
      residentBytes: this.residentBytes
    };
  }

  destroy(): void {
    this.destroyed = true;
    for (const record of this.records.values()) this.release(record);
    this.records.clear();
    this.queue.length = 0;
    this.sampling.length = 0;
    this.store.clear();
  }

  /** Never fan one call out past MAXIMUM_TILES_PER_ENSURE tiles: coarsen instead. */
  private clampLevel(rectangle: DegreesRectangle, level: number): number {
    let clamped = level;
    const area = (rectangle.east - rectangle.west) * (rectangle.north - rectangle.south);
    while (clamped > MINIMUM_LEVEL) {
      const tileArea = (360 / 2 ** (clamped + 1)) * (180 / 2 ** clamped);
      if (area / tileArea <= MAXIMUM_TILES_PER_ENSURE) break;
      clamped -= 1;
    }
    return clamped;
  }

  private settled(record: TileRecord | undefined): boolean {
    if (!record) return false;
    if (record.state === "ready" || record.state === "failed") return true;
    if (record.state !== "fallback" || record.fallbackKey === undefined) return false;
    return this.settled(this.records.get(record.fallbackKey));
  }

  private recordFor(tile: TileAddress, nowMs: number): TileRecord {
    const key = elevationTileKey(tile);
    let record = this.records.get(key);
    if (!record) {
      record = { tile, key, state: "queued", waiters: [], lastTouchedMs: nowMs, attempts: 0 };
      this.records.set(key, record);
      this.stateCounts.queued += 1;
      this.queue.push(record);
    }
    record.lastTouchedMs = nowMs;
    // Touch the ancestor that actually holds the data, so it is not evicted under us.
    let fallback = record.fallbackKey;
    while (fallback !== undefined) {
      const parent = this.records.get(fallback);
      if (!parent) break;
      parent.lastTouchedMs = nowMs;
      fallback = parent.fallbackKey;
    }
    return record;
  }

  private start(record: TileRecord): void {
    const { x, y, level } = record.tile;
    if (this.provider.getTileDataAvailable(x, y, level) === false) {
      this.fallBack(record);
      return;
    }
    let request: Promise<TerrainData> | undefined;
    try {
      request = this.provider.requestTileGeometry(x, y, level);
    } catch {
      request = undefined;
    }
    if (!request) {
      // Throttled by the provider: try again on a later frame.
      record.attempts += 1;
      if (record.attempts > 120) this.fallBack(record);
      else this.queue.push(record);
      return;
    }
    this.transition(record, "requesting");
    this.inFlight += 1;
    request.then(
      (data) => {
        this.inFlight -= 1;
        if (this.destroyed || this.records.get(record.key) !== record) return;
        this.accept(record, data);
      },
      () => {
        this.inFlight -= 1;
        if (this.destroyed || this.records.get(record.key) !== record) return;
        this.fallBack(record);
      }
    );
  }

  private accept(record: TileRecord, data: TerrainData): void {
    const posts = elevationPostsForLevel(record.tile.level);
    const payload = quantizedMeshPayload(data);
    if (payload) {
      this.transition(record, "rasterizing");
      const rectangle = geographicTileRectangle(record.tile);
      this.transport
        .request(
          { type: "elevation:rasterize", tile: record.tile, rectangle, posts, payload },
          {
            transfer: [payload.u.buffer, payload.v.buffer, payload.h.buffer, payload.indices.buffer]
          }
        )
        .then(
          (grid) => {
            if (this.destroyed || this.records.get(record.key) !== record) return;
            this.storeGrid(record, grid);
          },
          () => {
            if (this.destroyed || this.records.get(record.key) !== record) return;
            // A worker failure must not strand the tile: rasterise here once.
            this.completeGrid(
              record,
              rasterizeQuantizedMesh(quantizedMeshPayload(data)!, posts),
              posts
            );
          }
        );
      return;
    }
    // Heightmaps (and any other TerrainData) answer interpolateHeight cheaply;
    // sample them on the main thread in bounded slices.
    void this.prepareSampling(record, data, posts);
  }

  private async prepareSampling(
    record: TileRecord,
    data: TerrainData,
    posts: number
  ): Promise<void> {
    const { x, y, level } = record.tile;
    this.transition(record, "sampling");
    if (needsMeshBeforeInterpolation(data)) {
      // createMesh answers undefined while Cesium's decoder is saturated; retry, then give up.
      for (let attempt = 0; attempt < 50; attempt += 1) {
        let mesh: Promise<unknown> | undefined;
        try {
          mesh = (data as unknown as MeshCreatingTerrainData).createMesh({
            tilingScheme: this.provider.tilingScheme,
            x,
            y,
            level
          });
        } catch {
          mesh = undefined;
        }
        if (mesh) {
          try {
            await mesh;
          } catch {
            this.fallBack(record);
            return;
          }
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (this.destroyed) return;
      }
      if (needsMeshBeforeInterpolation(data)) {
        this.fallBack(record);
        return;
      }
    }
    if (this.destroyed || this.records.get(record.key) !== record) return;
    this.sampling.push({
      record,
      data,
      rectangle: this.provider.tilingScheme.tileXYToRectangle(x, y, level),
      posts,
      heights: new Float32Array(posts * posts),
      next: 0
    });
  }

  private advanceSampling(job: SamplingJob, startedAt: number, budgetMs: number): void {
    const { rectangle, posts, heights, data } = job;
    const span = posts - 1;
    while (job.next < heights.length) {
      const column = job.next % posts;
      const row = (job.next - column) / posts;
      const longitude = rectangle.west + (rectangle.width * column) / span;
      const latitude = rectangle.south + (rectangle.height * row) / span;
      heights[job.next] = data.interpolateHeight(rectangle, longitude, latitude) ?? 0;
      job.next += 1;
      if ((job.next & 63) === 0 && this.now() - startedAt >= budgetMs) return;
    }
  }

  private completeGrid(record: TileRecord, heights: Float32Array, posts: number): void {
    this.storeGrid(record, {
      tile: record.tile,
      rectangle: geographicTileRectangle(record.tile),
      posts,
      heights,
      ...gridExtremes(heights)
    });
  }

  private storeGrid(record: TileRecord, grid: ElevationGrid): void {
    this.store.put(grid);
    this.pendingBroadcast.push(grid);
    this.residentBytes += grid.heights.byteLength;
    this.gridsLoaded += 1;
    this.transition(record, "ready");
    this.resolve(record);
  }

  private fallBack(record: TileRecord): void {
    const { x, y, level } = record.tile;
    if (level <= MINIMUM_LEVEL) {
      this.transition(record, "failed");
      this.resolve(record);
      return;
    }
    const parent = this.recordFor({ level: level - 1, x: x >> 1, y: y >> 1 }, this.now());
    this.transition(record, "fallback");
    record.fallbackKey = parent.key;
    let children = this.fallbackChildren.get(parent.key);
    if (!children) {
      children = new Set();
      this.fallbackChildren.set(parent.key, children);
    }
    children.add(record.key);
    if (this.settled(parent)) this.resolve(record);
    else parent.waiters.push(() => this.resolve(record));
  }

  private transition(record: TileRecord, state: RecordState): void {
    this.stateCounts[record.state] -= 1;
    this.stateCounts[state] += 1;
    record.state = state;
  }

  private resolve(record: TileRecord): void {
    const waiters = record.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private evict(): void {
    const nowMs = this.now();
    if (this.records.size > this.maximumGrids * 2) this.forgetStaleUnresolved(nowMs);
    if (this.store.size <= this.maximumGrids) return;
    // Evict down to 90% so the sort below runs once per overflow, not every frame.
    let excess = this.store.size - Math.floor(this.maximumGrids * 0.9);
    const candidates = [...this.records.values()]
      .filter(
        (record) =>
          record.state === "ready" && nowMs - record.lastTouchedMs >= this.minimumResidencyMs
      )
      .sort((a, b) => a.lastTouchedMs - b.lastTouchedMs);
    const dropped: TileAddress[] = [];
    for (const record of candidates) {
      if (excess <= 0) break;
      dropped.push(...this.release(record));
      excess -= 1;
    }
    if (dropped.length > 0) {
      this.transport.broadcast({ type: "elevation:drop", tiles: dropped });
      for (const mirror of this.mirrors) mirror.drop(dropped);
    }
  }

  /** Failed tiles hold no data; forget old ones so a long flight cannot accumulate them. */
  private forgetStaleUnresolved(nowMs: number): void {
    for (const record of [...this.records.values()]) {
      if (record.state !== "failed") continue;
      if (nowMs - record.lastTouchedMs < this.minimumResidencyMs) continue;
      this.release(record);
    }
  }

  /** Forget a record and every fallback record that pointed at it. */
  private release(record: TileRecord): TileAddress[] {
    const released: TileAddress[] = [];
    if (this.records.get(record.key) === record) {
      this.records.delete(record.key);
      this.stateCounts[record.state] -= 1;
    }
    const grid = this.store.get(record.tile);
    if (grid) {
      this.residentBytes -= grid.heights.byteLength;
      this.store.drop(record.tile);
      this.gridsEvicted += 1;
      released.push(record.tile);
    }
    for (const childKey of this.fallbackChildren.get(record.key) ?? []) {
      const child = this.records.get(childKey);
      if (child) released.push(...this.release(child));
    }
    this.fallbackChildren.delete(record.key);
    return released;
  }
}

/** Copies of a quantized-mesh tile's arrays, ready to transfer to a worker. */
export function quantizedMeshPayload(data: TerrainData): QuantizedMeshPayload | undefined {
  if (!(data instanceof QuantizedMeshTerrainData)) return undefined;
  const internals = data as unknown as {
    _uValues: Uint16Array;
    _vValues: Uint16Array;
    _heightValues: Uint16Array;
    _indices: Uint16Array | Uint32Array;
    _minimumHeight: number;
    _maximumHeight: number;
  };
  return {
    kind: "quantized-mesh",
    u: internals._uValues.slice(),
    v: internals._vValues.slice(),
    h: internals._heightValues.slice(),
    indices: internals._indices.slice(),
    minimumHeight: internals._minimumHeight,
    maximumHeight: internals._maximumHeight
  };
}

/** `createMesh` is public at runtime but omitted from Cesium's typings. */
interface MeshCreatingTerrainData {
  createMesh(options: {
    tilingScheme: TerrainProvider["tilingScheme"];
    x: number;
    y: number;
    level: number;
  }): Promise<unknown> | undefined;
}

/** LERC heightmaps cannot be interpolated until Cesium has decoded them into a mesh. */
function needsMeshBeforeInterpolation(data: TerrainData): boolean {
  if (!(data instanceof HeightmapTerrainData)) return false;
  const internals = data as unknown as { _encoding?: number; _mesh?: unknown };
  return internals._encoding === HeightmapEncoding.LERC && internals._mesh === undefined;
}
