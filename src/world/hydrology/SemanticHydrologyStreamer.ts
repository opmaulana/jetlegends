import {
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileStreamerStats,
  type SemanticWorldManifest
} from "../semantic";
import type { HydroGraph, HydroGraphTile } from "./HydroGraph";
import type { HydroLakeField, HydroLakeTile } from "./HydroLakeField";
import type { SemanticWaterFeature, SemanticWaterField } from "./SemanticWaterField";
import type {
  SurfaceWaterObservation,
  SurfaceWaterObservationField
} from "./SurfaceWaterObservationField";

export interface SemanticHydrologyStats {
  hydroRivers?: SemanticTileStreamerStats;
  hydroLakes?: SemanticTileStreamerStats;
  water?: SemanticTileStreamerStats;
  surfaceWater?: SemanticTileStreamerStats;
}

/**
 * Shares semantic z/x/y residency for real river topology and JRC state: the
 * data the water simulation samples. Drawing is separate (`HydroSurfaceLayer`
 * paints the same leaves into imagery in the world workers).
 */
export class SemanticHydrologyStreamer {
  private readonly riverStreamer?: SemanticTileStreamer<HydroGraphTile>;
  private readonly lakeStreamer?: SemanticTileStreamer<HydroLakeTile>;
  private readonly waterStreamer?: SemanticTileStreamer<SemanticWaterFeature>;
  private readonly surfaceStreamer?: SemanticTileStreamer<SurfaceWaterObservation>;

  constructor(
    manifest: SemanticWorldManifest,
    hydroGraph: HydroGraph,
    hydroLakes: HydroLakeField,
    semanticWater: SemanticWaterField,
    surfaceWater: SurfaceWaterObservationField
  ) {
    if (manifest.hydroRivers) {
      this.riverStreamer = new SemanticTileStreamer<HydroGraphTile>({
        kind: "hydroRivers",
        endpoint: manifest.hydroRivers,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        indexedAddresses: manifest.tileIndex?.hydroRivers,
        validateFeature: (feature) =>
          Array.isArray(feature.nodes) && Array.isArray(feature.reaches),
        onActivate: (tile) => tile.features.forEach((feature) => hydroGraph.install(feature)),
        onDeactivate: (tile) =>
          tile.features.forEach((feature) => hydroGraph.remove(feature.address))
      });
    }
    if (manifest.hydroLakes) {
      this.lakeStreamer = new SemanticTileStreamer<HydroLakeTile>({
        kind: "hydroLakes",
        endpoint: manifest.hydroLakes,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        indexedAddresses: manifest.tileIndex?.hydroLakes,
        validateFeature: (feature) => Array.isArray(feature.lakes),
        onActivate: (tile) => tile.features.forEach((feature) => hydroLakes.install(feature)),
        onDeactivate: (tile) =>
          tile.features.forEach((feature) => hydroLakes.remove(feature.address))
      });
    }
    if (manifest.water) {
      this.waterStreamer = new SemanticTileStreamer<SemanticWaterFeature>({
        kind: "water",
        endpoint: manifest.water,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        indexedAddresses: manifest.tileIndex?.water,
        validateFeature: (feature) => Boolean(feature.id && feature.geometry),
        onActivate: (tile) => semanticWater.install(tile.address, tile.features),
        onDeactivate: (tile) => semanticWater.remove(tile.address)
      });
    }
    if (manifest.surfaceWater) {
      this.surfaceStreamer = new SemanticTileStreamer<SurfaceWaterObservation>({
        kind: "surfaceWater",
        endpoint: manifest.surfaceWater,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        indexedAddresses: manifest.tileIndex?.surfaceWater,
        validateFeature: (feature) =>
          [feature.latitude, feature.longitude, feature.occurrence, feature.seasonality].every(
            Number.isFinite
          ),
        onActivate: (tile) =>
          surfaceWater.installTile(semanticTileKey(tile.address), tile.features),
        onDeactivate: (tile) => surfaceWater.removeTile(semanticTileKey(tile.address))
      });
    }
  }

  update(positions: readonly SemanticStreamPosition[], metresPerPixel: number): void {
    this.riverStreamer?.update(positions, metresPerPixel, 2);
    this.lakeStreamer?.update(positions, metresPerPixel, 2);
    this.waterStreamer?.update(positions, metresPerPixel, 2);
    this.surfaceStreamer?.update(positions, metresPerPixel, 1);
  }

  get stats(): SemanticHydrologyStats {
    return {
      hydroRivers: this.riverStreamer?.stats,
      hydroLakes: this.lakeStreamer?.stats,
      water: this.waterStreamer?.stats,
      surfaceWater: this.surfaceStreamer?.stats
    };
  }

  destroy(): void {
    this.riverStreamer?.destroy();
    this.lakeStreamer?.destroy();
    this.waterStreamer?.destroy();
    this.surfaceStreamer?.destroy();
  }
}
