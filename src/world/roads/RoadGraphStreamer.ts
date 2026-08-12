import {
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileEnvelope,
  type SemanticTileStreamerStats,
  type SemanticWorldManifest
} from "../semantic";
import { RoadGraph, isRoadSegment, type RoadGraphTile } from "./RoadGraph";

export class RoadGraphStreamer {
  readonly graph = new RoadGraph();
  private readonly streamer: SemanticTileStreamer<RoadGraphTile>;
  private readonly graphKeys = new Map<string, string[]>();

  constructor(
    manifest: SemanticWorldManifest,
    onActivate?: (tile: SemanticTileEnvelope<RoadGraphTile>) => void,
    onDeactivate?: (tile: SemanticTileEnvelope<RoadGraphTile>) => void
  ) {
    this.streamer = new SemanticTileStreamer<RoadGraphTile>({
      kind: "roads",
      endpoint: manifest.roads,
      overtureRelease: manifest.overtureRelease,
      availableLevels: manifest.availableLevels,
      indexedAddresses: manifest.tileIndex?.roads,
      validateFeature: (tile) =>
        Array.isArray(tile.segments) &&
        tile.segments.every(isRoadSegment) &&
        Array.isArray(tile.connectors),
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
