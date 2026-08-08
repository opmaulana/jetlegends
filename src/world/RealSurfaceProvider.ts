import * as THREE from "three";
import type { TileKey } from "./EarthTileProvider";
import type { TileCache } from "./TileCache";

export interface SurfaceBounds {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export interface RealSurfaceProviderOptions {
  urlTemplate?: string;
  tileCache?: TileCache | null;
  network?: boolean;
  maxZoom?: number;
  textureSize?: number;
  memoryTileLimit?: number;
}

export const REAL_SURFACE_ATTRIBUTION =
  "EOxCloudless by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024)";
export const REAL_SURFACE_ATTRIBUTION_URL = "https://cloudless.eox.at";

const DEFAULT_URL =
  "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg";
const WEB_MERCATOR_LIMIT = 85.05112878;
const TILE_SIZE = 256;
const FAILED_RETRY_MS = 15_000;

interface MercatorPoint {
  x: number;
  y: number;
}

/** Imagery gets one level more detail than its terrain tile, capped at z14. */
export function surfaceImageryZoom(tileZoom: number, maxZoom = 14): number {
  return Math.max(3, Math.min(maxZoom, tileZoom + 1));
}

export function surfaceTileUrl(
  template: string,
  zoom: number,
  x: number,
  y: number
): string {
  return template
    .replace("{z}", String(zoom))
    .replace("{x}", String(x))
    .replace("{y}", String(y));
}

function mercatorPoint(latDeg: number, lonDeg: number, zoom = 0): MercatorPoint {
  const lat = THREE.MathUtils.clamp(latDeg, -WEB_MERCATOR_LIMIT, WEB_MERCATOR_LIMIT);
  const lon = THREE.MathUtils.clamp(lonDeg, -180, 180);
  const world = TILE_SIZE * Math.pow(2, zoom);
  const sinLat = Math.sin(THREE.MathUtils.degToRad(lat));
  return {
    x: ((lon + 180) / 360) * world,
    y: (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * world
  };
}

/**
 * Web-Mercator-aware UVs for a geographic globe tile. This avoids stretching
 * the satellite image north/south as latitude rises.
 */
export function surfaceUvForLatLon(
  bounds: SurfaceBounds,
  latDeg: number,
  lonDeg: number
): { u: number; v: number } {
  const northWest = mercatorPoint(bounds.maxLat, bounds.minLon);
  const southEast = mercatorPoint(bounds.minLat, bounds.maxLon);
  const point = mercatorPoint(latDeg, lonDeg);
  const width = southEast.x - northWest.x;
  const height = southEast.y - northWest.y;
  return {
    u: width > 1e-9 ? THREE.MathUtils.clamp((point.x - northWest.x) / width, 0, 1) : 0.5,
    // Canvas north is at the top; CanvasTexture's normal UV convention puts it at v=1.
    v: height > 1e-9 ? THREE.MathUtils.clamp((southEast.y - point.y) / height, 0, 1) : 0.5
  };
}

/**
 * Streams observed Sentinel-2 surface colour independently of DEM geometry.
 * Raw JPEGs are cached in IndexedDB; the small per-globe-tile texture is owned
 * and disposed by GlobeQuadtree.
 */
export class RealSurfaceProvider {
  readonly name = "EOX-Sentinel2-2024";

  private readonly urlTemplate: string;
  private readonly tileCache: TileCache | null;
  private readonly network: boolean;
  private readonly maxZoom: number;
  private readonly textureSize: number;
  private readonly memoryTileLimit: number;
  private readonly memory = new Map<string, ArrayBuffer>();
  private readonly inflight = new Map<string, Promise<ArrayBuffer | null>>();
  private readonly failedAt = new Map<string, number>();

  constructor(options: RealSurfaceProviderOptions = {}) {
    this.urlTemplate = options.urlTemplate ?? DEFAULT_URL;
    this.tileCache = options.tileCache ?? null;
    this.network = options.network ?? true;
    this.maxZoom = options.maxZoom ?? 14;
    this.textureSize = options.textureSize ?? 256;
    this.memoryTileLimit = options.memoryTileLimit ?? 192;
  }

  async loadTexture(key: TileKey, bounds: SurfaceBounds): Promise<THREE.CanvasTexture | null> {
    if (typeof document === "undefined") return null;

    const zoom = surfaceImageryZoom(key.zoom, this.maxZoom);
    const topLeft = mercatorPoint(bounds.maxLat, bounds.minLon, zoom);
    const bottomRight = mercatorPoint(bounds.minLat, bounds.maxLon, zoom);
    const spanX = bottomRight.x - topLeft.x;
    const spanY = bottomRight.y - topLeft.y;
    if (spanX <= 0 || spanY <= 0) return null;

    const tileCount = Math.pow(2, zoom);
    const minX = Math.max(0, Math.floor(topLeft.x / TILE_SIZE));
    const maxX = Math.min(tileCount - 1, Math.floor((bottomRight.x - 1e-6) / TILE_SIZE));
    const minY = Math.max(0, Math.floor(topLeft.y / TILE_SIZE));
    const maxY = Math.min(tileCount - 1, Math.floor((bottomRight.y - 1e-6) / TILE_SIZE));

    const requests: Array<Promise<{ x: number; y: number; bytes: ArrayBuffer | null }>> = [];
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        requests.push(this.loadRawTile(zoom, x, y).then((bytes) => ({ x, y, bytes })));
      }
    }

    const rawTiles = await Promise.all(requests);
    // Never publish a partly transparent/black composite. One missing JPEG was
    // enough to make the large rectangular "garbage" patches seen in flight.
    if (!rawTiles.every((tile) => tile.bytes !== null)) return null;

    const canvas = document.createElement("canvas");
    canvas.width = this.textureSize;
    canvas.height = this.textureSize;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";

    const decoded = await Promise.all(
      rawTiles.map(async ({ x, y, bytes }) => ({
        x,
        y,
        image: bytes ? await decodeImage(bytes) : null
      }))
    );
    if (!decoded.every((tile) => tile.image !== null)) {
      for (const tile of decoded) {
        if (tile.image && "close" in tile.image && typeof tile.image.close === "function") {
          tile.image.close();
        }
      }
      return null;
    }

    // Draw deterministically after every source image has decoded.
    for (const { x, y, image } of decoded) {
      if (!image) continue;
      const dx = ((x * TILE_SIZE - topLeft.x) / spanX) * this.textureSize;
      const dy = ((y * TILE_SIZE - topLeft.y) / spanY) * this.textureSize;
      const dw = (TILE_SIZE / spanX) * this.textureSize;
      const dh = (TILE_SIZE / spanY) * this.textureSize;
      context.drawImage(image, dx, dy, dw, dh);
      if ("close" in image && typeof image.close === "function") image.close();
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = 8;
    texture.name = `real-surface-${key.zoom}/${key.x}/${key.y}`;
    texture.needsUpdate = true;
    return texture;
  }

  private async loadRawTile(zoom: number, x: number, y: number): Promise<ArrayBuffer | null> {
    // Include the source in the persistent id so an environment URL change can
    // never silently display JPEGs left behind by a different imagery product.
    const id = `${this.urlTemplate}|${zoom}/${x}/${y}`;
    const resident = this.memory.get(id);
    if (resident) {
      this.memory.delete(id);
      this.memory.set(id, resident);
      return resident;
    }

    const pending = this.inflight.get(id);
    if (pending) return pending;
    const failed = this.failedAt.get(id);
    if (failed !== undefined && Date.now() - failed < FAILED_RETRY_MS) return null;

    const promise = this.fetchRawTile(id, zoom, x, y).finally(() => this.inflight.delete(id));
    this.inflight.set(id, promise);
    return promise;
  }

  private async fetchRawTile(
    id: string,
    zoom: number,
    x: number,
    y: number
  ): Promise<ArrayBuffer | null> {
    const persisted = await this.tileCache?.getSurfaceTile(id);
    if (persisted) {
      this.remember(id, persisted);
      return persisted;
    }
    if (!this.network) return null;

    try {
      const response = await fetch(surfaceTileUrl(this.urlTemplate, zoom, x, y));
      if (!response.ok) throw new Error(`surface tile ${response.status}`);
      const bytes = await response.arrayBuffer();
      this.remember(id, bytes);
      void this.tileCache?.setSurfaceTile(id, bytes.slice(0));
      this.failedAt.delete(id);
      return bytes;
    } catch {
      this.failedAt.set(id, Date.now());
      return null;
    }
  }

  private remember(id: string, bytes: ArrayBuffer): void {
    if (this.memory.has(id)) this.memory.delete(id);
    this.memory.set(id, bytes);
    while (this.memory.size > this.memoryTileLimit) {
      const oldest = this.memory.keys().next().value as string | undefined;
      if (!oldest) break;
      this.memory.delete(oldest);
    }
  }

  dispose(): void {
    this.memory.clear();
    this.failedAt.clear();
  }
}

async function decodeImage(bytes: ArrayBuffer): Promise<ImageBitmap | HTMLImageElement | null> {
  const blob = new Blob([bytes], { type: "image/jpeg" });
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Safari/WebKit fallback below.
    }
  }
  if (typeof Image === "undefined") return null;
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement | null>((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
