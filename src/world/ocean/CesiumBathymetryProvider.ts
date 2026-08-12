import {
  Cartographic,
  CesiumTerrainProvider,
  Math as CesiumMath,
  sampleTerrainMostDetailed
} from "cesium";
import type { BathymetryField, BathymetrySample } from "./BathymetryField";

export const CESIUM_WORLD_BATHYMETRY_ASSET_ID = 2_426_648;

interface CachedDepth extends BathymetrySample {
  sampledAt: number;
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
  private pending: Promise<void> | null = null;

  constructor(private readonly maximumCells = 512) {}

  attach(field: BathymetryField): void {
    field.setSampler("cesium-world-bathymetry", (latitude, longitude) =>
      this.cache.get(cellKey(latitude, longitude)) ?? null
    );
  }

  warm(latitude: number, longitude: number): void {
    const key = cellKey(latitude, longitude);
    if (this.cache.has(key) || this.pending) return;
    this.pending = this.loadTerrain()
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
          depthMeters,
          slope,
          shelfFactor: 1 - smoothstep(depthMeters, 80, 1_200),
          confidence: depthMeters > 0 ? 0.82 : 0.2,
          source: "cesium-world-bathymetry",
          sampledAt: Date.now()
        });
        while (this.cache.size > this.maximumCells) this.cache.delete(this.cache.keys().next().value!);
      })
      .catch((error) => {
        if (import.meta.env.DEV) console.warn("Cesium World Bathymetry sample unavailable.", error);
      })
      .finally(() => {
        this.pending = null;
      });
  }

  private loadTerrain(): Promise<CesiumTerrainProvider | null> {
    if (this.terrain) return Promise.resolve(this.terrain);
    this.terrainPromise ??= CesiumTerrainProvider.fromIonAssetId(
      CESIUM_WORLD_BATHYMETRY_ASSET_ID,
      { requestVertexNormals: true, requestWaterMask: true }
    ).then((terrain) => (this.terrain = terrain));
    return this.terrainPromise;
  }

  get cachedCellCount(): number {
    return this.cache.size;
  }
}

function cellKey(latitude: number, longitude: number): string {
  return `${CesiumMath.clamp(latitude, -90, 90).toFixed(2)}:${(((longitude + 540) % 360) - 180).toFixed(2)}`;
}

function smoothstep(value: number, edge0: number, edge1: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}
