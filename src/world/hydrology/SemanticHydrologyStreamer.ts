import {
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileStreamerStats,
  type SemanticWorldManifest
} from "../semantic";
import type { HydroGraph, HydroGraphTile } from "./HydroGraph";
import type {
  SurfaceWaterObservation,
  SurfaceWaterObservationField
} from "./SurfaceWaterObservationField";

export interface SemanticHydrologyStats {
  hydroRivers?: SemanticTileStreamerStats;
  surfaceWater?: SemanticTileStreamerStats;
}

/** Shares semantic z/x/y residency for real river topology and JRC state. */
export class SemanticHydrologyStreamer {
  private readonly riverStreamer?: SemanticTileStreamer<HydroGraphTile>;
  private readonly surfaceStreamer?: SemanticTileStreamer<SurfaceWaterObservation>;

  constructor(
    manifest: SemanticWorldManifest,
    hydroGraph: HydroGraph,
    surfaceWater: SurfaceWaterObservationField
  ) {
    if (manifest.hydroRivers) {
      this.riverStreamer = new SemanticTileStreamer<HydroGraphTile>({
        kind: "hydroRivers",
        endpoint: manifest.hydroRivers,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        indexedAddresses: manifest.tileIndex?.hydroRivers,
        validateFeature: (feature) => Array.isArray(feature.nodes) && Array.isArray(feature.reaches),
        onActivate: (tile) => tile.features.forEach((feature) => hydroGraph.install(feature)),
        onDeactivate: (tile) => tile.features.forEach((feature) => hydroGraph.remove(feature.address))
      });
    }
    if (manifest.surfaceWater) {
      this.surfaceStreamer = new SemanticTileStreamer<SurfaceWaterObservation>({
        kind: "surfaceWater",
        endpoint: manifest.surfaceWater,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        indexedAddresses: manifest.tileIndex?.surfaceWater,
        validateFeature: (feature) => [
          feature.latitude,
          feature.longitude,
          feature.occurrence,
          feature.seasonality
        ].every(Number.isFinite),
        onActivate: (tile) => surfaceWater.installTile(semanticTileKey(tile.address), tile.features),
        onDeactivate: (tile) => surfaceWater.removeTile(semanticTileKey(tile.address))
      });
    }
  }

  update(positions: readonly SemanticStreamPosition[], metresPerPixel: number): void {
    this.riverStreamer?.update(positions, metresPerPixel, 2);
    this.surfaceStreamer?.update(positions, metresPerPixel, 1);
  }

  get stats(): SemanticHydrologyStats {
    return {
      hydroRivers: this.riverStreamer?.stats,
      surfaceWater: this.surfaceStreamer?.stats
    };
  }

  destroy(): void {
    this.riverStreamer?.destroy();
    this.surfaceStreamer?.destroy();
  }
}
