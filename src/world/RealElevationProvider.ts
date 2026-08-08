import {
  EarthTileProvider,
  ProceduralEarthProvider,
  TerrainTileData,
  TileKey,
  terrainGridResolution
} from "./EarthTileProvider";
import { TileCache } from "./TileCache";
import { proceduralDetail } from "./TerrainDetail";
import {
  MERCATOR_TILE_PIXELS as TILE_PIXELS,
  mercatorGlobalPixel,
  mercatorMetersPerPixel,
  mercatorTileSample
} from "./GeoCoordinates";

export type TerrainRgbEncoding = "mapbox" | "terrarium";

export interface RealElevationProviderOptions {
  /** URL template, e.g. "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png" */
  urlTemplate?: string;
  encoding?: TerrainRgbEncoding;
  fallbackProvider?: EarthTileProvider;
  /** Deepest Web-Mercator zoom to request. Terrarium data goes to 15. */
  maxMercatorZoom?: number;
  /**
   * Zoom levels at or below this are pinned in memory and never evicted, so
   * every point on Earth always has *some* real elevation. Cost is
   * `(4^0 + ... + 4^pin)` tiles at 128 KB each — zoom 4 is 341 tiles, ~44 MB.
   */
  pinnedZoom?: number;
  /** Fine tiles held in the evictable LRU tier, at 128 KB each. */
  memoryTileLimit?: number;
  /** Persistent PNG store. Omit to run memory-only. */
  tileCache?: TileCache | null;
  /**
   * Set false to never touch the network: the provider then serves only tiles
   * already persisted or seeded, and falls back to procedural terrain elsewhere.
   * Used for offline play and to keep tests off the wire.
   */
  network?: boolean;
}

/**
 * Anything below this is a decode artefact or a "no data" pixel, not bathymetry
 * — the Challenger Deep is -10 994 m. Terrarium encodes no-data as 0x000000,
 * which decodes to -32 768 and would otherwise punch an abyss through the world.
 */
const ELEVATION_FLOOR = -12_000;

/**
 * Decoded DEM grid for one Web-Mercator tile, metres MSL, or null = failed.
 *
 * Int16 rather than Float32 halves the resident cost of the global base pyramid
 * (128 KB vs 256 KB per tile). The 0.5 m quantisation this introduces is well
 * below the accuracy of the source data, and bilinear sampling interpolates
 * between samples anyway, so the surface stays continuous rather than terraced.
 */
type MercTile = Int16Array | null;

/** Failed loads are retried, but not hammered every frame while a tile is visible. */
const FAILED_TILE_RETRY_MS = 10_000;

interface DemSample {
  /** Bilinear macro height from real DEM, metres MSL. */
  height: number;
  /** Terrain gradient measured at the sampled level, m/m. */
  slope: number;
  /** Ground pixel size of the level that supplied the height, metres. */
  metersPerPixel: number;
  /** The Mercator zoom the sample came from. */
  zoom: number;
}

/** Progress of a pre-warm pass, for loading UI. */
export interface PrewarmProgress {
  completed: number;
  total: number;
}

/**
 * Real-World Elevation Provider — AWS Terrarium open DEM.
 *
 * The globe quadtree tiles the planet in an equirectangular (geographic) grid,
 * but real DEM tiles are Web-Mercator. So rather than fetch "the same z/x/y"
 * (which would place data at the wrong latitude), this samples the correct
 * Mercator tile+pixel for every vertex latitude/longitude the quadtree asks for.
 *
 * -- Height resolution order --
 * `getHeightAt` walks from the deepest zoom down to zoom 0 and uses the finest
 * level actually resident, then adds slope-conditioned procedural detail for the
 * resolution that level is missing (see TerrainDetail). Levels at or below
 * `pinnedZoom` are pre-warmed globally and never evicted, so once the base
 * pyramid is warm the aircraft is always colliding with the real mountain —
 * coarser than the final surface while high-res tiles stream, but never
 * invented. Generic procedural terrain is used only before the base pyramid
 * lands, or if the network is unavailable entirely.
 *
 * -- One surface --
 * `getElevationTile` (what you see) and `getHeightAt` (what you hit) resolve
 * through the same sampler, so the visible mesh and the collision height cannot
 * disagree.
 */
export class RealElevationProvider implements EarthTileProvider {
  readonly name = "RealDEM-Terrarium";
  private readonly urlTemplate: string;
  private readonly encoding: TerrainRgbEncoding;
  private readonly fallback: EarthTileProvider;
  private readonly maxMercatorZoom: number;
  private readonly pinnedZoom: number;
  private readonly tileCache: TileCache | null;
  private readonly network: boolean;

  /** Coarse global base pyramid. Never evicted. */
  private readonly pinned = new Map<string, MercTile>();
  /** Fine streamed tiles, evicted least-recently-used first. */
  private readonly cache = new Map<string, MercTile>();
  private readonly inflight = new Map<string, Promise<MercTile>>();
  /** Failure timestamps live outside the resident maps: null is never a cache hit. */
  private readonly failedAt = new Map<string, number>();
  private readonly lru: string[] = [];
  private readonly cacheLimit: number;
  /** How many real tiles have decoded successfully — lets callers see REAL vs fallback. */
  private realTiles = 0;
  private basePyramidReady = false;

  constructor(options: RealElevationProviderOptions = {}) {
    this.urlTemplate =
      options.urlTemplate ??
      "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png";
    this.encoding = options.encoding ?? "terrarium";
    this.fallback = options.fallbackProvider ?? new ProceduralEarthProvider();
    this.maxMercatorZoom = options.maxMercatorZoom ?? 14;
    this.pinnedZoom = options.pinnedZoom ?? 4;
    this.cacheLimit = options.memoryTileLimit ?? 1024;
    this.tileCache = options.tileCache === undefined ? new TileCache() : options.tileCache;
    this.network = options.network ?? true;
  }

  /** Whether at least one real DEM tile has been decoded this session. */
  get hasRealData(): boolean {
    return this.realTiles > 0;
  }

  /** Whether the global base pyramid is resident, i.e. no point falls back to noise. */
  get hasGlobalBase(): boolean {
    return this.basePyramidReady;
  }

  get statistics() {
    return {
      pinnedTiles: this.pinned.size,
      streamedTiles: this.cache.size,
      inflight: this.inflight.size,
      realTiles: this.realTiles,
      basePyramidReady: this.basePyramidReady
    };
  }

  // ── Height sampling ──────────────────────────────────────────────────────

  /**
   * Synchronous height, for ground collision. Real DEM at the finest resident
   * level plus slope-conditioned detail; generic procedural only if nothing
   * real covers the point at any zoom.
   */
  getHeightAt(latDeg: number, lonDeg: number): number {
    const sample = this.sampleDem(latDeg, lonDeg, this.maxMercatorZoom);
    if (!sample) return this.fallback.getHeightAt(latDeg, lonDeg);
    return this.applyDetail(sample, latDeg, lonDeg, this.maxMercatorZoom);
  }

  /**
   * Walk from `fromZoom` down to zoom 0 and return the finest resident level
   * covering this point, or null if none is.
   */
  private sampleDem(latDeg: number, lonDeg: number, fromZoom: number): DemSample | null {
    for (let z = Math.min(fromZoom, this.maxMercatorZoom); z >= 0; z -= 1) {
      const height = this.sampleLevel(latDeg, lonDeg, z);
      if (height === null) continue;
      return {
        height,
        slope: this.slopeAt(latDeg, lonDeg, z),
        metersPerPixel: mercatorMetersPerPixel(z, latDeg),
        zoom: z
      };
    }
    return null;
  }

  /** Macro height plus the detail the sampled level cannot resolve. */
  private applyDetail(
    sample: DemSample,
    latDeg: number,
    lonDeg: number,
    targetZoom: number
  ): number {
    const targetMpp = mercatorMetersPerPixel(targetZoom, latDeg);
    return (
      sample.height +
      proceduralDetail(latDeg, lonDeg, sample.slope, sample.metersPerPixel, targetMpp)
    );
  }

  /**
   * Bilinear height at one zoom level, or null if the covering tile is not
   * resident. Corner samples that fall in a non-resident neighbouring tile
   * degrade to the covering tile's own value rather than failing the sample —
   * a seam one pixel wide is preferable to a hole.
   */
  private sampleLevel(latDeg: number, lonDeg: number, z: number): number | null {
    const covering = this.gridFor(latDeg, lonDeg, z);
    // Zero metres is a valid and extremely common DEM value. Testing truthiness
    // here used to turn coastlines and all-zero test tiles into missing data.
    if (covering === null) return null;

    const { gx, gy } = mercatorGlobalPixel(latDeg, lonDeg, z);
    // Pixel centres sit at +0.5, so shift before flooring to find the four
    // samples surrounding the point.
    const sx = gx - 0.5;
    const sy = gy - 0.5;
    const x0 = Math.floor(sx);
    const y0 = Math.floor(sy);
    const fx = sx - x0;
    const fy = sy - y0;

    const h00 = this.pixelAt(z, x0, y0) ?? covering;
    const h10 = this.pixelAt(z, x0 + 1, y0) ?? h00;
    const h01 = this.pixelAt(z, x0, y0 + 1) ?? h00;
    const h11 = this.pixelAt(z, x0 + 1, y0 + 1) ?? h10;

    const top = h00 + (h10 - h00) * fx;
    const bottom = h01 + (h11 - h01) * fx;
    return top + (bottom - top) * fy;
  }

  /** Terrain gradient at a level, by central difference over one pixel each way. */
  private slopeAt(latDeg: number, lonDeg: number, z: number): number {
    const { gx, gy } = mercatorGlobalPixel(latDeg, lonDeg, z);
    const x = Math.floor(gx);
    const y = Math.floor(gy);
    const centre = this.pixelAt(z, x, y);
    if (centre === null) return 0;

    const left = this.pixelAt(z, x - 1, y) ?? centre;
    const right = this.pixelAt(z, x + 1, y) ?? centre;
    const up = this.pixelAt(z, x, y - 1) ?? centre;
    const down = this.pixelAt(z, x, y + 1) ?? centre;

    const mpp = Math.max(1, mercatorMetersPerPixel(z, latDeg));
    const dzdx = (right - left) / (2 * mpp);
    const dzdy = (down - up) / (2 * mpp);
    return Math.hypot(dzdx, dzdy);
  }

  /**
   * One DEM pixel by global Mercator pixel coordinate, or null if its tile is
   * not resident. Longitude wraps; latitude clamps at the Mercator limit.
   */
  private pixelAt(z: number, gx: number, gy: number): number | null {
    const worldPixels = Math.pow(2, z) * TILE_PIXELS;
    const px = ((gx % worldPixels) + worldPixels) % worldPixels;
    const py = Math.max(0, Math.min(worldPixels - 1, gy));
    const tx = Math.floor(px / TILE_PIXELS);
    const ty = Math.floor(py / TILE_PIXELS);
    const grid = this.lookup(`${z}/${tx}/${ty}`);
    if (!grid) return null;
    return grid[(py - ty * TILE_PIXELS) * TILE_PIXELS + (px - tx * TILE_PIXELS)];
  }

  /** Nearest-pixel value of the tile covering this point, or null. */
  private gridFor(latDeg: number, lonDeg: number, z: number): number | null {
    const s = mercatorTileSample(latDeg, lonDeg, z);
    const grid = this.lookup(s.id);
    if (!grid) return null;
    return grid[s.py * TILE_PIXELS + s.px];
  }

  /** Resident grid for a tile id, checking the pinned tier before the LRU. */
  private lookup(id: string): MercTile {
    const p = this.pinned.get(id);
    if (p !== undefined) return p;
    return this.cache.get(id) ?? null;
  }

  // ── Tile generation ──────────────────────────────────────────────────────

  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    const resolution = terrainGridResolution(key.zoom);
    const bounds = this.boundsForKey(key);

    // Mercator zoom is chosen so pixel density roughly matches vertex density.
    const mercZoom = Math.max(2, Math.min(this.maxMercatorZoom, key.zoom + 1));

    // Fetch every Mercator tile this quadtree tile overlaps, then sample. The
    // sampler reads the shared cache, so this is the same code path — and
    // therefore the same surface — that ground collision uses.
    const needed = new Set<string>();
    for (let r = 0; r < resolution; r += 1) {
      const v = r / (resolution - 1);
      const lat = bounds.maxLat - v * (bounds.maxLat - bounds.minLat);
      for (let c = 0; c < resolution; c += 1) {
        const u = c / (resolution - 1);
        const lon = bounds.minLon + u * (bounds.maxLon - bounds.minLon);
        needed.add(mercatorTileSample(lat, lon, mercZoom).id);
      }
    }

    const grids = await Promise.all([...needed].map((id) => this.loadMercTile(id)));
    // If nothing at this zoom resolved, coarser levels may still cover the tile
    // from the pre-warmed base pyramid — only give up on real data entirely if
    // the hierarchy has nothing either.
    const anyReal = grids.some((g) => g !== null);

    const elevations = new Float32Array(resolution * resolution);
    let idx = 0;
    let realSamples = 0;
    for (let r = 0; r < resolution; r += 1) {
      const v = r / (resolution - 1);
      const lat = bounds.maxLat - v * (bounds.maxLat - bounds.minLat);
      for (let c = 0; c < resolution; c += 1) {
        const u = c / (resolution - 1);
        const lon = bounds.minLon + u * (bounds.maxLon - bounds.minLon);
        const sample = this.sampleDem(lat, lon, mercZoom);
        if (sample) {
          elevations[idx] = this.applyDetail(sample, lat, lon, mercZoom);
          realSamples += 1;
        } else {
          // Patch the hole procedurally rather than leaving a spike.
          elevations[idx] = this.fallback.getHeightAt(lat, lon);
        }
        idx += 1;
      }
    }

    if (!anyReal && realSamples === 0) {
      return this.fallback.getElevationTile(key);
    }

    return { key, bounds, width: resolution, height: resolution, elevations };
  }

  // ── Pre-warming ──────────────────────────────────────────────────────────

  /**
   * Load the global base pyramid so every mountain range on Earth has true
   * geography before high-resolution tiles stream.
   *
   * Levels at or below `pinnedZoom` are decoded and pinned in memory — that is
   * what `getHeightAt` falls back to, and it is what makes "you always hit the
   * real mountain" true rather than aspirational. Levels above it are fetched
   * and persisted to IndexedDB *without* decoding: they exist so the region you
   * fly into resolves from disk instead of the network, and decoding 1 024 of
   * them up front would cost ~130 MB of heap for data the sampler would evict
   * immediately.
   *
   * Runs in the background; awaiting it is optional.
   */
  async prewarmGlobalBase(
    maxZoom = 5,
    onProgress?: (progress: PrewarmProgress) => void
  ): Promise<void> {
    const decode: string[] = [];
    const persist: string[] = [];
    const top = Math.min(maxZoom, this.maxMercatorZoom);

    for (let z = 0; z <= top; z += 1) {
      const n = Math.pow(2, z);
      for (let x = 0; x < n; x += 1) {
        for (let y = 0; y < n; y += 1) {
          (z <= this.pinnedZoom ? decode : persist).push(`${z}/${x}/${y}`);
        }
      }
    }

    const total = decode.length + persist.length;
    let completed = 0;
    const tick = () => {
      completed += 1;
      onProgress?.({ completed, total });
    };

    // Coarsest first, and decoded before persisted, so the guarantee that every
    // point resolves to real DEM is established as early as possible.
    await this.runPool(decode, async (id) => {
      await this.loadMercTile(id, true);
      tick();
    });
    this.basePyramidReady = true;

    await this.runPool(persist, async (id) => {
      await this.persistOnly(id);
      tick();
    });
  }

  /**
   * Decode a deep pyramid around one point into memory — used at spawn and
   * after a teleport, so the ground you are actually standing on is at full
   * detail immediately rather than sharpening over the first few seconds.
   */
  async prewarmRegion(
    latDeg: number,
    lonDeg: number,
    radiusMeters: number,
    maxZoom = 12
  ): Promise<void> {
    const ids: string[] = [];
    const top = Math.min(maxZoom, this.maxMercatorZoom);

    for (let z = this.pinnedZoom + 1; z <= top; z += 1) {
      const mpp = mercatorMetersPerPixel(z, latDeg);
      const tileMeters = Math.max(1, mpp * TILE_PIXELS);
      // Tile radius shrinks with zoom, so the deep levels stay a tight ring
      // around the aircraft instead of exploding combinatorially.
      const ring = Math.min(3, Math.max(1, Math.round(radiusMeters / tileMeters)));
      const centre = mercatorTileSample(latDeg, lonDeg, z);
      const [, cxs, cys] = centre.id.split("/");
      const cx = Number(cxs);
      const cy = Number(cys);
      const n = Math.pow(2, z);

      for (let dx = -ring; dx <= ring; dx += 1) {
        for (let dy = -ring; dy <= ring; dy += 1) {
          const tx = ((((cx + dx) % n) + n) % n);
          const ty = cy + dy;
          if (ty < 0 || ty >= n) continue;
          ids.push(`${z}/${tx}/${ty}`);
        }
      }
    }

    await this.runPool(ids, async (id) => {
      await this.loadMercTile(id);
    });
  }

  /** Run `task` over `ids` with bounded concurrency. */
  private async runPool(
    ids: string[],
    task: (id: string) => Promise<void>,
    concurrency = 8
  ): Promise<void> {
    let next = 0;
    const workers = new Array(Math.min(concurrency, ids.length)).fill(0).map(async () => {
      while (next < ids.length) {
        const id = ids[next];
        next += 1;
        try {
          await task(id);
        } catch {
          // A missing or corrupt tile must not abort the whole pass.
        }
      }
    });
    await Promise.all(workers);
  }

  /** Fetch bytes into the persistent store without decoding or holding them. */
  private async persistOnly(id: string): Promise<void> {
    if (!this.tileCache) return;
    if (this.lookup(id)) return;
    if (await this.tileCache.getDemTile(id)) return;
    const bytes = await this.fetchBytes(id);
    if (bytes) await this.tileCache.setDemTile(id, bytes);
  }

  // ── Mercator helpers ────────────────────────────────────────────────────

  private boundsForKey(key: TileKey) {
    const tiles = Math.pow(2, key.zoom);
    const lonStep = 360 / tiles;
    const latStep = 180 / tiles;
    const minLon = -180 + key.x * lonStep;
    const maxLat = 90 - key.y * latStep;
    return { minLon, maxLon: minLon + lonStep, minLat: maxLat - latStep, maxLat };
  }

  // ── Loading ─────────────────────────────────────────────────────────────

  private loadMercTile(id: string, pin = false): Promise<MercTile> {
    const resident = this.pinned.get(id) ?? this.cache.get(id);
    if (resident !== undefined && resident !== null) {
      // A tile already streamed into the LRU can still be promoted to pinned.
      if (pin && !this.pinned.has(id)) this.pinned.set(id, resident);
      return Promise.resolve(resident);
    }
    const existing = this.inflight.get(id);
    if (existing) return existing;

    const failedAt = this.failedAt.get(id);
    if (failedAt !== undefined && Date.now() - failedAt < FAILED_TILE_RETRY_MS) {
      return Promise.resolve(null);
    }

    const promise = this.fetchAndDecode(id)
      .then((grid) => {
        if (grid) {
          this.failedAt.delete(id);
          this.remember(id, grid, pin);
          this.realTiles += 1;
        } else {
          this.failedAt.set(id, Date.now());
        }
        this.inflight.delete(id);
        return grid;
      })
      .catch(() => {
        this.failedAt.set(id, Date.now());
        this.inflight.delete(id);
        return null;
      });
    this.inflight.set(id, promise);
    return promise;
  }

  private remember(id: string, grid: MercTile, pin: boolean): void {
    // A failed fetch is transient state, not resident terrain. In particular it
    // must never be promoted into the pinned base pyramid.
    if (grid === null) return;
    if (pin) {
      this.pinned.set(id, grid);
      return;
    }
    this.cache.set(id, grid);
    this.lru.push(id);
    while (this.lru.length > this.cacheLimit) {
      const evict = this.lru.shift();
      if (evict && evict !== id) this.cache.delete(evict);
    }
  }

  /** Persistent store first, then network. Decoded either way. */
  private async fetchAndDecode(id: string): Promise<MercTile> {
    const stored = this.tileCache ? await this.tileCache.getDemTile(id) : null;
    if (stored) {
      const grid = await this.decodeBytes(stored);
      if (grid) return grid;
    }

    const bytes = await this.fetchBytes(id);
    if (!bytes) return null;
    const grid = await this.decodeBytes(bytes);
    if (grid && this.tileCache) void this.tileCache.setDemTile(id, bytes);
    return grid;
  }

  private async fetchBytes(id: string): Promise<ArrayBuffer | null> {
    if (!this.network || typeof fetch === "undefined") return null;
    const [z, x, y] = id.split("/");
    const url = this.urlTemplate.replace("{z}", z).replace("{x}", x).replace("{y}", y);

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 15_000) : null;
    try {
      const response = await fetch(url, {
        signal: controller?.signal,
        mode: "cors"
      });
      if (!response.ok) return null;
      return await response.arrayBuffer();
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async decodeBytes(bytes: ArrayBuffer): Promise<MercTile> {
    const bitmap = await this.toBitmap(bytes);
    if (!bitmap) return null;
    try {
      return this.decode(bitmap);
    } finally {
      if ("close" in bitmap) bitmap.close();
    }
  }

  private async toBitmap(bytes: ArrayBuffer): Promise<ImageBitmap | HTMLImageElement | null> {
    const blob = typeof Blob !== "undefined" ? new Blob([bytes], { type: "image/png" }) : null;
    if (!blob) return null;

    if (typeof createImageBitmap === "function") {
      try {
        return await createImageBitmap(blob);
      } catch {
        return null;
      }
    }

    if (typeof Image === "undefined" || typeof URL?.createObjectURL !== "function") {
      return null;
    }
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise<HTMLImageElement | null>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private decode(source: CanvasImageSource): Int16Array {
    const ctx = this.drawingContext();
    ctx.clearRect(0, 0, TILE_PIXELS, TILE_PIXELS);
    ctx.drawImage(source, 0, 0, TILE_PIXELS, TILE_PIXELS);
    const pixels = ctx.getImageData(0, 0, TILE_PIXELS, TILE_PIXELS).data;

    const out = new Int16Array(TILE_PIXELS * TILE_PIXELS);
    for (let i = 0; i < out.length; i += 1) {
      const r = pixels[i * 4];
      const g = pixels[i * 4 + 1];
      const b = pixels[i * 4 + 2];
      const metres =
        this.encoding === "mapbox"
          ? -10000 + (r * 65536 + g * 256 + b) * 0.1
          : r * 256 + g + b / 256 - 32768;
      out[i] = Math.round(Math.max(ELEVATION_FLOOR, Math.min(32_767, metres)));
    }
    return out;
  }

  /** One reused 256x256 scratch canvas — allocating per tile thrashed the GC. */
  private scratchCtx:
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null = null;

  private drawingContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
    if (this.scratchCtx) return this.scratchCtx;
    if (typeof OffscreenCanvas === "function") {
      const canvas = new OffscreenCanvas(TILE_PIXELS, TILE_PIXELS);
      this.scratchCtx = canvas.getContext("2d", {
        willReadFrequently: true
      }) as OffscreenCanvasRenderingContext2D;
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = TILE_PIXELS;
      canvas.height = TILE_PIXELS;
      this.scratchCtx = canvas.getContext("2d", { willReadFrequently: true })!;
    }
    return this.scratchCtx;
  }

  /**
   * Install a decoded DEM grid directly, bypassing the network. Used by tests
   * and by any pre-baked base pyramid shipped with the build.
   */
  seedTile(id: string, elevations: Int16Array, pin = true): void {
    if (elevations.length !== TILE_PIXELS * TILE_PIXELS) {
      throw new Error(`DEM tile ${id} must be ${TILE_PIXELS}x${TILE_PIXELS}`);
    }
    this.remember(id, elevations, pin);
    this.realTiles += 1;
  }

  /**
   * Return an owned copy of one decoded Mercator tile for a batch analysis pass.
   * Hydrology copies rows into its scratch arena and then drops this reference,
   * so its working set cannot pin or mutate the quadtree's shared LRU entries.
   */
  async copyMercatorTile(id: string): Promise<Int16Array | null> {
    const grid = await this.loadMercTile(id);
    return grid ? grid.slice() : null;
  }
}
