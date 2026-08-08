import type { EarthTileProvider, TerrainTileData, TileKey } from "./EarthTileProvider";
import { TileCache } from "./TileCache";

/**
 * Cached Elevation Provider Wrapper
 *
 * Wraps any EarthTileProvider (Procedural, RealDEM, etc.) with a 3-tier cache
 * (Memory -> IndexedDB -> Underlying Provider).
 */
export class CachedElevationProvider implements EarthTileProvider {
  readonly name: string;
  private readonly innerProvider: EarthTileProvider;
  private readonly cache: TileCache;

  constructor(innerProvider: EarthTileProvider, cache?: TileCache) {
    this.innerProvider = innerProvider;
    this.name = `Cached-${innerProvider.name}`;
    this.cache = cache ?? new TileCache();
  }

  getHeightAt(latDeg: number, lonDeg: number): number {
    return this.innerProvider.getHeightAt(latDeg, lonDeg);
  }

  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    const keyString = `${key.zoom}/${key.x}/${key.y}`;

    // 1. Check Memory Cache
    const memData = this.cache.getMemory(keyString);
    if (memData) return memData;

    // 2. Check IndexedDB Cache
    const idbData = await this.cache.getIndexedDB(keyString);
    if (idbData) return idbData;

    // 3. Fetch from Inner Provider
    const tileData = await this.innerProvider.getElevationTile(key);

    // Save to Cache
    this.cache.setMemory(keyString, tileData);
    void this.cache.setIndexedDB(keyString, key, tileData);

    return tileData;
  }
}
