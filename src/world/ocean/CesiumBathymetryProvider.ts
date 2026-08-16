import {
  Cartographic,
  CesiumTerrainProvider,
  Math as CesiumMath,
  sampleTerrainMostDetailed
} from "cesium";
import type { BathymetryField, BathymetrySample } from "./BathymetryField";
import type { OceanMaskField } from "./OceanMaskField";

export const CESIUM_WORLD_BATHYMETRY_ASSET_ID = 2_426_648;

interface CachedDepth extends BathymetrySample {
  latitude: number;
  longitude: number;
  sampledAt: number;
}

interface CachedWaterMask {
  west: number;
  south: number;
  east: number;
  north: number;
  pixels: Uint8Array;
}

/**
 * Sparse asynchronous sampler for Cesium ion World Bathymetry. It warms a
 * quantized coordinate cell only when the observer moves; `BathymetryField`
 * remains synchronous and never performs network work during a render sample.
 */
export class CesiumBathymetryProvider {
  private readonly cache = new Map<string, CachedDepth>();
  private terrain?: CesiumTerrainProvider;
  private terrainPromise?: Promise<CesiumTerrainProvider | null>;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly waterMasks = new Map<string, CachedWaterMask>();
  private readonly maskPending = new Map<string, Promise<void>>();
  private oceanMask?: OceanMaskField;
  private requests = 0;
  private cacheHits = 0;
  private failures = 0;

  constructor(private readonly maximumCells = 512) {}

  attach(field: BathymetryField, oceanMask?: OceanMaskField): void {
    field.setSampler(
      "cesium-world-bathymetry",
      (latitude, longitude) => this.cache.get(cellKey(latitude, longitude)) ?? null
    );
    this.oceanMask = oceanMask;
    oceanMask?.addSampler((latitude, longitude) => {
      const mask = this.waterMasks.get(cesiumWaterMaskKey(latitude, longitude));
      if (!mask) return null;
      return {
        coverage: sampleCesiumWaterMask(mask, latitude, longitude),
        confidence: 0.8,
        source: "cesium-water-mask"
      };
    });
    oceanMask?.addSampler((latitude, longitude) => {
      const sample = nearestDeepOceanSample(this.cache.values(), latitude, longitude);
      return sample
        ? {
            coverage: 1,
            confidence: 0.64,
            source: "cesium-bathymetry"
          }
        : null;
    });
  }

  warm(latitude: number, longitude: number): void {
    this.warmWaterMasks(latitude, longitude);
    const key = cellKey(latitude, longitude);
    if (this.cache.has(key)) {
      this.cacheHits += 1;
      return;
    }
    if (this.pending.has(key)) return;
    this.requests += 1;
    const request = this.loadTerrain()
      .then(async (terrain) => {
        if (!terrain) return;
        const points = [
          [latitude, longitude],
          [latitude, longitude + 0.02],
          [latitude + 0.02, longitude]
        ].map(([lat, lon]) => Cartographic.fromDegrees(lon, lat));
        const sampled = await sampleTerrainMostDetailed(terrain, points, false);
        const depthMeters = Math.max(0, -(sampled[0].height ?? 0));
        const eastDepth = Math.max(0, -(sampled[1].height ?? 0));
        const northDepth = Math.max(0, -(sampled[2].height ?? 0));
        const slope = Math.hypot(eastDepth - depthMeters, northDepth - depthMeters) / 2_200;
        this.cache.set(key, {
          latitude,
          longitude,
          depthMeters,
          slope,
          shelfFactor: 1 - smoothstep(depthMeters, 80, 1_200),
          confidence: depthMeters > 0 ? 0.82 : 0.2,
          source: "cesium-world-bathymetry",
          sampledAt: Date.now()
        });
        this.oceanMask?.invalidate();
        while (this.cache.size > this.maximumCells)
          this.cache.delete(this.cache.keys().next().value!);
      })
      .catch((error) => {
        this.failures += 1;
        if (import.meta.env.DEV) console.warn("Cesium World Bathymetry sample unavailable.", error);
      })
      .finally(() => {
        this.pending.delete(key);
      });
    this.pending.set(key, request);
  }

  private warmWaterMasks(latitude: number, longitude: number): void {
    void this.loadTerrain().then((terrain) => {
      if (!terrain) return;
      const level = 8;
      const centre = terrain.tilingScheme.positionToTileXY(
        Cartographic.fromDegrees(longitude, latitude),
        level
      );
      if (!centre) return;
      const xTiles = terrain.tilingScheme.getNumberOfXTilesAtLevel(level);
      const yTiles = terrain.tilingScheme.getNumberOfYTilesAtLevel(level);
      for (let yOffset = -1; yOffset <= 1; yOffset += 1) {
        const y = centre.y + yOffset;
        if (y < 0 || y >= yTiles) continue;
        for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
          const x = (centre.x + xOffset + xTiles) % xTiles;
          const key = `${level}/${x}/${y}`;
          if (this.waterMasks.has(key) || this.maskPending.has(key)) continue;
          const requested = terrain.requestTileGeometry(x, y, level);
          if (!requested) continue;
          const pending = requested
            .then((tile) => {
              const pixels = (tile as unknown as { waterMask?: Uint8Array }).waterMask;
              if (!(pixels instanceof Uint8Array) || pixels.length === 0) return;
              const rectangle = terrain.tilingScheme.tileXYToRectangle(x, y, level);
              this.waterMasks.set(key, {
                west: rectangle.west,
                south: rectangle.south,
                east: rectangle.east,
                north: rectangle.north,
                pixels
              });
              while (this.waterMasks.size > 36) {
                this.waterMasks.delete(this.waterMasks.keys().next().value!);
              }
              this.oceanMask?.invalidate();
            })
            .catch(() => undefined)
            .finally(() => this.maskPending.delete(key));
          this.maskPending.set(key, pending);
        }
      }
    });
  }

  private loadTerrain(): Promise<CesiumTerrainProvider | null> {
    if (this.terrain) return Promise.resolve(this.terrain);
    this.terrainPromise ??= CesiumTerrainProvider.fromIonAssetId(CESIUM_WORLD_BATHYMETRY_ASSET_ID, {
      requestVertexNormals: true,
      requestWaterMask: true
    }).then((terrain) => (this.terrain = terrain));
    return this.terrainPromise;
  }

  get cachedCellCount(): number {
    return this.cache.size;
  }

  get telemetry() {
    return {
      requests: this.requests,
      cacheHits: this.cacheHits,
      pending: this.pending.size,
      failed: this.failures,
      cachedCells: this.cache.size,
      waterMaskTiles: this.waterMasks.size,
      waterMaskPending: this.maskPending.size,
      source: "cesium-world-bathymetry"
    } as const;
  }
}

function nearestDeepOceanSample(
  samples: Iterable<CachedDepth>,
  latitude: number,
  longitude: number
): CachedDepth | null {
  const longitudeScale = 111_320 * Math.max(0.05, Math.cos(CesiumMath.toRadians(latitude)));
  let nearest: CachedDepth | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    if (sample.depthMeters < 1_200 || sample.confidence < 0.75) continue;
    const distance = Math.hypot(
      (sample.latitude - latitude) * 111_132,
      (sample.longitude - longitude) * longitudeScale
    );
    if (distance < nearestDistance) {
      nearest = sample;
      nearestDistance = distance;
    }
  }
  return nearestDistance <= 30_000 ? nearest : null;
}

export function cesiumWaterMaskKey(latitude: number, longitude: number): string {
  const level = 8;
  const xTiles = 2 ** (level + 1);
  const yTiles = 2 ** level;
  const x = Math.floor((((((longitude + 180) % 360) + 360) % 360) / 360) * xTiles);
  const latitudeRadians = CesiumMath.toRadians(Math.max(-89.999, Math.min(89.999, latitude)));
  const y = Math.floor((0.5 - latitudeRadians / Math.PI) * yTiles);
  return `${level}/${Math.max(0, Math.min(xTiles - 1, x))}/${Math.max(0, Math.min(yTiles - 1, y))}`;
}

export function sampleCesiumWaterMask(
  mask: CachedWaterMask,
  latitude: number,
  longitude: number
): number {
  if (mask.pixels.length === 1) return mask.pixels[0] / 255;
  const size = Math.round(Math.sqrt(mask.pixels.length));
  if (size * size !== mask.pixels.length) return 0;
  const longitudeRadians = CesiumMath.toRadians(longitude);
  const latitudeRadians = CesiumMath.toRadians(latitude);
  const u = Math.max(
    0,
    Math.min(0.999999, (longitudeRadians - mask.west) / (mask.east - mask.west))
  );
  const v = Math.max(
    0,
    Math.min(0.999999, (latitudeRadians - mask.south) / (mask.north - mask.south))
  );
  return mask.pixels[Math.floor(v * size) * size + Math.floor(u * size)] / 255;
}

function cellKey(latitude: number, longitude: number): string {
  return `${CesiumMath.clamp(latitude, -90, 90).toFixed(2)}:${(((longitude + 540) % 360) - 180).toFixed(2)}`;
}

function smoothstep(value: number, edge0: number, edge1: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}
