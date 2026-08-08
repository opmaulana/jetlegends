import type { TerrainTileData, TileKey } from "./EarthTileProvider";

/**
 * Three-Tier Tile Cache System (Memory LRU + IndexedDB + Network)
 */

const DB_NAME = "JetLegends2_TileCache";
const STORE_NAME = "elevation_tiles";
/**
 * Raw Web-Mercator DEM tiles, stored as the *compressed PNG bytes* rather than
 * the decoded Float32 grid. A decoded 256x256 grid is 256 KB; the PNG it came
 * from is 20-60 KB. Persisting a global zoom 0-5 pyramid costs ~50 MB this way
 * versus ~350 MB decoded, and decoding a cached tile back is ~1 ms. Previously
 * flown terrain is therefore fully offline at whatever detail it streamed at.
 */
const DEM_STORE_NAME = "dem_tiles";
/** Compressed Sentinel/imagery JPEG tiles, separate from elevation PNGs. */
const SURFACE_STORE_NAME = "surface_tiles";
const DB_VERSION = 3;

export interface CachedTileEntry {
  keyString: string;
  zoom: number;
  x: number;
  y: number;
  width: number;
  height: number;
  elevations: Float32Array;
  bounds: { minLon: number; maxLon: number; minLat: number; maxLat: number };
  timestamp: number;
}

/** One raw Web-Mercator DEM tile, kept compressed. */
export interface DemTileEntry {
  /** Mercator tile id, `"z/x/y"`. */
  id: string;
  /** The original PNG bytes, decoded on demand. */
  bytes: ArrayBuffer;
  timestamp: number;
}

export interface SurfaceTileEntry {
  id: string;
  bytes: ArrayBuffer;
  timestamp: number;
}

export class TileCache {
  private readonly memoryCache = new Map<string, TerrainTileData>();
  private readonly maxMemoryTiles: number;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(maxMemoryTiles = 200) {
    this.maxMemoryTiles = maxMemoryTiles;
    this.initIDB();
  }

  private initIDB(): void {
    if (typeof indexedDB === "undefined") return;
    this.dbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "keyString" });
          }
          if (!db.objectStoreNames.contains(DEM_STORE_NAME)) {
            db.createObjectStore(DEM_STORE_NAME, { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains(SURFACE_STORE_NAME)) {
            db.createObjectStore(SURFACE_STORE_NAME, { keyPath: "id" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  getMemory(keyString: string): TerrainTileData | undefined {
    const data = this.memoryCache.get(keyString);
    if (data) {
      // LRU refresh
      this.memoryCache.delete(keyString);
      this.memoryCache.set(keyString, data);
    }
    return data;
  }

  setMemory(keyString: string, data: TerrainTileData): void {
    if (this.memoryCache.size >= this.maxMemoryTiles) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey) this.memoryCache.delete(oldestKey);
    }
    this.memoryCache.set(keyString, data);
  }

  async getIndexedDB(keyString: string): Promise<TerrainTileData | null> {
    if (!this.dbPromise) return null;
    const db = await this.dbPromise;
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(keyString);
        req.onsuccess = () => {
          const entry = req.result as CachedTileEntry | undefined;
          if (entry) {
            const tileData: TerrainTileData = {
              key: { zoom: entry.zoom, x: entry.x, y: entry.y },
              width: entry.width,
              height: entry.height,
              elevations: new Float32Array(entry.elevations),
              bounds: entry.bounds
            };
            this.setMemory(keyString, tileData);
            resolve(tileData);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async setIndexedDB(keyString: string, key: TileKey, data: TerrainTileData): Promise<void> {
    if (!this.dbPromise) return;
    const db = await this.dbPromise;
    if (!db) return;

    const entry: CachedTileEntry = {
      keyString,
      zoom: key.zoom,
      x: key.x,
      y: key.y,
      width: data.width,
      height: data.height,
      elevations: data.elevations,
      bounds: data.bounds,
      timestamp: Date.now()
    };

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        store.put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  // ── Raw Mercator DEM tiles (compressed PNG bytes) ────────────────────────

  /**
   * Compressed bytes of a previously fetched DEM tile, or null.
   * `id` is the `"z/x/y"` Mercator tile id.
   */
  async getDemTile(id: string): Promise<ArrayBuffer | null> {
    const db = await this.database();
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(DEM_STORE_NAME, "readonly");
        const req = tx.objectStore(DEM_STORE_NAME).get(id);
        req.onsuccess = () => {
          const entry = req.result as DemTileEntry | undefined;
          resolve(entry ? entry.bytes : null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  /** Persist the compressed bytes of a DEM tile for offline reuse. */
  async setDemTile(id: string, bytes: ArrayBuffer): Promise<void> {
    const db = await this.database();
    if (!db) return;

    const entry: DemTileEntry = { id, bytes, timestamp: Date.now() };
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(DEM_STORE_NAME, "readwrite");
        tx.objectStore(DEM_STORE_NAME).put(entry);
        tx.oncomplete = () => resolve();
        // A quota overrun must not break streaming — the tile is already in
        // memory, it simply will not survive a reload.
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  /** Which of `ids` are already persisted. Used to skip pre-warm work. */
  async hasDemTiles(ids: string[]): Promise<Set<string>> {
    const present = new Set<string>();
    const db = await this.database();
    if (!db) return present;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(DEM_STORE_NAME, "readonly");
        const store = tx.objectStore(DEM_STORE_NAME);
        for (const id of ids) {
          const req = store.getKey(id);
          req.onsuccess = () => {
            if (req.result !== undefined) present.add(id);
          };
        }
        tx.oncomplete = () => resolve(present);
        tx.onerror = () => resolve(present);
      } catch {
        resolve(present);
      }
    });
  }

  // ── Raw real-surface imagery tiles (compressed JPEG bytes) ─────────────

  async getSurfaceTile(id: string): Promise<ArrayBuffer | null> {
    const db = await this.database();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(SURFACE_STORE_NAME, "readonly");
        const req = tx.objectStore(SURFACE_STORE_NAME).get(id);
        req.onsuccess = () => {
          const entry = req.result as SurfaceTileEntry | undefined;
          resolve(entry ? entry.bytes : null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async setSurfaceTile(id: string, bytes: ArrayBuffer): Promise<void> {
    const db = await this.database();
    if (!db) return;
    const entry: SurfaceTileEntry = { id, bytes, timestamp: Date.now() };
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(SURFACE_STORE_NAME, "readwrite");
        tx.objectStore(SURFACE_STORE_NAME).put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  private database(): Promise<IDBDatabase | null> {
    return this.dbPromise ?? Promise.resolve(null);
  }

  clearMemory(): void {
    this.memoryCache.clear();
  }
}
