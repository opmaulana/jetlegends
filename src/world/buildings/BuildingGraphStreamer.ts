import {
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileEnvelope,
  type SemanticTileStreamerStats,
  type SemanticWorldManifest
} from "../semantic";
import { BuildingGraph, isSemanticBuilding, type BuildingGraphTile } from "./BuildingGraph";
import type { RegionalCharacterField } from "../character/RegionalCharacterField";

export class BuildingGraphStreamer {
  readonly graph: BuildingGraph;
  private readonly streamer: SemanticTileStreamer<BuildingGraphTile>;
  private readonly graphKeys = new Map<string, string[]>();

  constructor(
    manifest: SemanticWorldManifest,
    onActivate?: (tile: SemanticTileEnvelope<BuildingGraphTile>) => void,
    onDeactivate?: (tile: SemanticTileEnvelope<BuildingGraphTile>) => void,
    regionalCharacter?: RegionalCharacterField
  ) {
    this.graph = new BuildingGraph(regionalCharacter);
    this.streamer = new SemanticTileStreamer<BuildingGraphTile>({
      kind: "buildings",
      endpoint: manifest.buildings,
      overtureRelease: manifest.overtureRelease,
      availableLevels: manifest.availableLevels,
      indexedAddresses: manifest.tileIndex?.buildings,
      validateFeature: (tile) =>
        Array.isArray(tile.buildings) &&
        tile.buildings.every(isSemanticBuilding) &&
        Array.isArray(tile.parts),
      onActivate: (tile) => {
        const baseKey = semanticTileKey(tile.address);
        const keys = tile.features.map((graphTile, featureIndex) => {
          const key = `${baseKey}:${featureIndex}`;
          this.graph.activateTile(key, graphTile);
          return key;
        });
        this.graphKeys.set(baseKey, keys);
        onActivate?.(tile);
      },
      onDeactivate: (tile) => {
        const baseKey = semanticTileKey(tile.address);
        for (const key of this.graphKeys.get(baseKey) ?? []) this.graph.deactivateTile(key);
        this.graphKeys.delete(baseKey);
        onDeactivate?.(tile);
      }
    });
  }
  get stats(): SemanticTileStreamerStats {
    return this.streamer.stats;
  }
  get queueDepth() {
    return this.streamer.queueDepth;
  }
  get activeTiles(): readonly SemanticTileEnvelope<BuildingGraphTile>[] {
    return this.streamer.activeTiles;
  }
  get activeTileUrls(): readonly string[] {
    return this.streamer.activeTileUrls;
  }
  update(positions: readonly SemanticStreamPosition[], mpp: number, radius = 1): void {
    this.streamer.update(positions, mpp, radius);
  }
  destroy(): void {
    this.streamer.destroy();
    this.graphKeys.clear();
  }
}
