/**
 * Regular height grids over Cesium's geographic terrain tiles.
 *
 * World features (buildings, lamps, traffic) need the ground height under
 * tens of thousands of points. Asking Cesium per point (`globe.getHeight`)
 * ray-tests every triangle of a loaded tile on the main thread. Instead, each
 * terrain tile is rasterised once into a small grid of posts and every query
 * becomes an O(1) bilinear lookup. The source is the very TerrainData the
 * globe renders, so the grid and the drawn surface agree to the tile's own
 * geometric error.
 *
 * Everything here is pure and worker-safe: no Cesium imports, no DOM.
 */

/** Geographic tiling (Cesium's GeographicTilingScheme): 2 x 1 tiles at level 0. */
export function geographicTileCount(level: number): { columns: number; rows: number } {
  return { columns: 2 ** (level + 1), rows: 2 ** level };
}

export interface TileAddress {
  level: number;
  x: number;
  /** Row from the north edge, as Cesium numbers geographic tiles. */
  y: number;
}

export interface DegreesRectangle {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * Numeric tile key: exact in a double up to level 25, and allocation-free on
 * the sampling hot path (a string key would allocate per query).
 */
export function elevationTileKey(tile: TileAddress): number {
  return (tile.level * 2 ** 21 + tile.y) * 2 ** 22 + tile.x;
}

function keyAt(longitude: number, latitude: number, level: number): number {
  const columns = 2 ** (level + 1);
  const rows = 2 ** level;
  const x = Math.min(columns - 1, Math.max(0, Math.floor(((longitude + 180) / 360) * columns)));
  const y = Math.min(rows - 1, Math.max(0, Math.floor(((90 - latitude) / 180) * rows)));
  return (level * 2 ** 21 + y) * 2 ** 22 + x;
}

export function geographicTileFor(longitude: number, latitude: number, level: number): TileAddress {
  const { columns, rows } = geographicTileCount(level);
  const x = Math.min(columns - 1, Math.max(0, Math.floor(((longitude + 180) / 360) * columns)));
  const y = Math.min(rows - 1, Math.max(0, Math.floor(((90 - latitude) / 180) * rows)));
  return { level, x, y };
}

export function geographicTileRectangle(tile: TileAddress): DegreesRectangle {
  const { columns, rows } = geographicTileCount(tile.level);
  const width = 360 / columns;
  const height = 180 / rows;
  const west = -180 + tile.x * width;
  const north = 90 - tile.y * height;
  return { west, south: north - height, east: west + width, north };
}

/** Every geographic tile at `level` that intersects `rectangle`. */
export function geographicTilesCovering(rectangle: DegreesRectangle, level: number): TileAddress[] {
  const southWest = geographicTileFor(rectangle.west, rectangle.south, level);
  const northEast = geographicTileFor(rectangle.east, rectangle.north, level);
  const tiles: TileAddress[] = [];
  for (let y = northEast.y; y <= southWest.y; y += 1) {
    for (let x = southWest.x; x <= northEast.x; x += 1) tiles.push({ level, x, y });
  }
  return tiles;
}

export interface ElevationGrid {
  tile: TileAddress;
  rectangle: DegreesRectangle;
  /** Posts per side; post (0, 0) is the south-west corner. */
  posts: number;
  /** Row-major, south to north, west to east. */
  heights: Float32Array;
  minimumHeight: number;
  maximumHeight: number;
}

/** Bilinear height at a point inside the grid's rectangle (clamped to its edge). */
export function sampleElevationGrid(
  grid: ElevationGrid,
  longitude: number,
  latitude: number
): number {
  const { rectangle, posts, heights } = grid;
  const span = posts - 1;
  const gx = Math.min(
    span,
    Math.max(0, ((longitude - rectangle.west) / (rectangle.east - rectangle.west)) * span)
  );
  const gy = Math.min(
    span,
    Math.max(0, ((latitude - rectangle.south) / (rectangle.north - rectangle.south)) * span)
  );
  const x0 = Math.min(span - 1, Math.floor(gx));
  const y0 = Math.min(span - 1, Math.floor(gy));
  const fx = gx - x0;
  const fy = gy - y0;
  const row0 = y0 * posts;
  const row1 = row0 + posts;
  const h00 = heights[row0 + x0];
  const h10 = heights[row0 + x0 + 1];
  const h01 = heights[row1 + x0];
  const h11 = heights[row1 + x0 + 1];
  return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
}

/** The raw arrays of a Cesium QuantizedMeshTerrainData (u, v, h in 0..32767). */
export interface QuantizedMeshPayload {
  kind: "quantized-mesh";
  u: Uint16Array;
  v: Uint16Array;
  h: Uint16Array;
  indices: Uint16Array | Uint32Array;
  minimumHeight: number;
  maximumHeight: number;
}

const QUANTIZED_MAX = 32767;

/**
 * Rasterise a quantized-mesh tile into `posts` x `posts` heights by exact
 * barycentric interpolation of the triangle that covers each post. Posts no
 * triangle covers (numerical seams) take their nearest covered neighbour.
 */
export function rasterizeQuantizedMesh(payload: QuantizedMeshPayload, posts: number): Float32Array {
  const { u, v, h, indices, minimumHeight, maximumHeight } = payload;
  const heights = new Float32Array(posts * posts);
  const filled = new Uint8Array(posts * posts);
  const span = posts - 1;
  const scale = span / QUANTIZED_MAX;
  const heightScale = (maximumHeight - minimumHeight) / QUANTIZED_MAX;
  const epsilon = 1e-7;
  for (let index = 0; index + 2 < indices.length; index += 3) {
    const a = indices[index];
    const b = indices[index + 1];
    const c = indices[index + 2];
    const ax = u[a] * scale;
    const ay = v[a] * scale;
    const bx = u[b] * scale;
    const by = v[b] * scale;
    const cx = u[c] * scale;
    const cy = v[c] * scale;
    const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denominator) < 1e-12) continue;
    const minX = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - epsilon));
    const maxX = Math.min(span, Math.floor(Math.max(ax, bx, cx) + epsilon));
    const minY = Math.max(0, Math.ceil(Math.min(ay, by, cy) - epsilon));
    const maxY = Math.min(span, Math.floor(Math.max(ay, by, cy) + epsilon));
    if (minX > maxX || minY > maxY) continue;
    const ha = minimumHeight + h[a] * heightScale;
    const hb = minimumHeight + h[b] * heightScale;
    const hc = minimumHeight + h[c] * heightScale;
    const inverse = 1 / denominator;
    for (let gy = minY; gy <= maxY; gy += 1) {
      for (let gx = minX; gx <= maxX; gx += 1) {
        const wa = ((by - cy) * (gx - cx) + (cx - bx) * (gy - cy)) * inverse;
        const wb = ((cy - ay) * (gx - cx) + (ax - cx) * (gy - cy)) * inverse;
        const wc = 1 - wa - wb;
        if (wa < -epsilon || wb < -epsilon || wc < -epsilon) continue;
        const cell = gy * posts + gx;
        heights[cell] = wa * ha + wb * hb + wc * hc;
        filled[cell] = 1;
      }
    }
  }
  fillUncovered(heights, filled, posts, (minimumHeight + maximumHeight) / 2);
  return heights;
}

/** Breadth-first fill of uncovered posts from covered neighbours. */
function fillUncovered(
  heights: Float32Array,
  filled: Uint8Array,
  posts: number,
  fallback: number
): void {
  const queue: number[] = [];
  for (let cell = 0; cell < filled.length; cell += 1) if (filled[cell]) queue.push(cell);
  if (queue.length === 0) {
    heights.fill(fallback);
    return;
  }
  if (queue.length === filled.length) return;
  for (let head = 0; head < queue.length; head += 1) {
    const cell = queue[head];
    const x = cell % posts;
    const y = (cell - x) / posts;
    const neighbours = [
      x > 0 ? cell - 1 : -1,
      x < posts - 1 ? cell + 1 : -1,
      y > 0 ? cell - posts : -1,
      y < posts - 1 ? cell + posts : -1
    ];
    for (const next of neighbours) {
      if (next < 0 || filled[next]) continue;
      heights[next] = heights[cell];
      filled[next] = 1;
      queue.push(next);
    }
  }
}

export function gridExtremes(heights: Float32Array): {
  minimumHeight: number;
  maximumHeight: number;
} {
  let minimumHeight = Number.POSITIVE_INFINITY;
  let maximumHeight = Number.NEGATIVE_INFINITY;
  for (const value of heights) {
    if (value < minimumHeight) minimumHeight = value;
    if (value > maximumHeight) maximumHeight = value;
  }
  return { minimumHeight, maximumHeight };
}

/**
 * Resident grids at any mix of levels. A query answers from the finest grid
 * that contains the point, so a coarse far-field grid and a fine near-field
 * grid can coexist and the best one always wins.
 */
export class ElevationStore {
  private readonly grids = new Map<number, ElevationGrid>();
  /** Resident grids per level, so a drop never scans the store. */
  private readonly levelCounts = new Map<number, number>();
  /** Levels with at least one resident grid, finest first. */
  private levels: number[] = [];

  get size(): number {
    return this.grids.size;
  }

  has(tile: TileAddress): boolean {
    return this.grids.has(elevationTileKey(tile));
  }

  get(tile: TileAddress): ElevationGrid | undefined {
    return this.grids.get(elevationTileKey(tile));
  }

  put(grid: ElevationGrid): void {
    const key = elevationTileKey(grid.tile);
    const level = grid.tile.level;
    if (!this.grids.has(key)) {
      const count = this.levelCounts.get(level) ?? 0;
      this.levelCounts.set(level, count + 1);
      if (count === 0) this.levels = [...this.levels, level].sort((a, b) => b - a);
    }
    this.grids.set(key, grid);
  }

  drop(tile: TileAddress): void {
    if (!this.grids.delete(elevationTileKey(tile))) return;
    const level = tile.level;
    const count = (this.levelCounts.get(level) ?? 1) - 1;
    if (count > 0) {
      this.levelCounts.set(level, count);
      return;
    }
    this.levelCounts.delete(level);
    this.levels = this.levels.filter((value) => value !== level);
  }

  /** Every resident grid, e.g. to seed a mirror that starts late. */
  values(): IterableIterator<ElevationGrid> {
    return this.grids.values();
  }

  clear(): void {
    this.grids.clear();
    this.levelCounts.clear();
    this.levels = [];
  }

  /** Height at a point from the finest resident grid, or undefined if none covers it. */
  sample(longitude: number, latitude: number): number | undefined {
    for (const level of this.levels) {
      const grid = this.grids.get(keyAt(longitude, latitude, level));
      if (grid) return sampleElevationGrid(grid, longitude, latitude);
    }
    return undefined;
  }

  /** Level of the finest resident grid covering a point, or -1. */
  levelAt(longitude: number, latitude: number): number {
    for (const level of this.levels) {
      if (this.grids.has(keyAt(longitude, latitude, level))) return level;
    }
    return -1;
  }
}
