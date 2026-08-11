import {
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileEnvelope,
  type SemanticTileStreamerStats,
  type SemanticWorldManifest
} from "../semantic";
import { BuildingGraph, isSemanticBuilding, type BuildingGraphTile } from "./BuildingGraph";

export class BuildingGraphStreamer {
  readonly graph = new BuildingGraph();
  private readonly streamer: SemanticTileStreamer<BuildingGraphTile>;

  constructor(
    manifest: SemanticWorldManifest,
    onActivate?: (tile: SemanticTileEnvelope<BuildingGraphTile>) => void,
    onDeactivate?: (tile: SemanticTileEnvelope<BuildingGraphTile>) => void
  ) {
    this.streamer = new SemanticTileStreamer<BuildingGraphTile>({
      kind: "buildings",
      endpoint: manifest.buildings,
      overtureRelease: manifest.overtureRelease,
      availableLevels: manifest.availableLevels,
      validateFeature: (tile) =>
        Array.isArray(tile.buildings) &&
        tile.buildings.every(isSemanticBuilding) &&
        Array.isArray(tile.parts),
      onActivate: (tile) => {
        const key = semanticTileKey(tile.address);
        for (const graphTile of tile.features) this.graph.activateTile(key, graphTile);
        onActivate?.(tile);
      },
      onDeactivate: (tile) => {
        this.graph.deactivateTile(semanticTileKey(tile.address));
        onDeactivate?.(tile);
      }
    });
  }
  get stats(): SemanticTileStreamerStats {
    return this.streamer.stats;
  }
  update(positions: readonly SemanticStreamPosition[], mpp: number, radius = 1): void {
    this.streamer.update(positions, mpp, radius);
  }
  destroy(): void {
    this.streamer.destroy();
  }
}
