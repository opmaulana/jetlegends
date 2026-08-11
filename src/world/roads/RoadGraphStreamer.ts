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
      validateFeature: (tile) =>
        Array.isArray(tile.segments) &&
        tile.segments.every(isRoadSegment) &&
        Array.isArray(tile.connectors),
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
