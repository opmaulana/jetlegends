// Direct module imports, never the barrel: this runs in the building worker.
import {
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileStreamerLifecycleTelemetry,
  type SemanticTileStreamerStats
} from "../semantic/SemanticTileStreamer";
import {
  resolveCoverageMode,
  semanticTileKey,
  type SemanticTileEnvelope,
  type SemanticWorldManifest
} from "../semantic/SemanticWorld";
import { RoadGraph, isRoadSegment, type RoadGraphTile } from "./RoadGraph";
import { adaptPlanetaryRoadTile } from "../semantic/PlanetaryTileAdapter";
import type { SemanticGlobalCoverage } from "../semantic/SemanticGlobalCoverage";

export class RoadGraphStreamer {
  readonly graph = new RoadGraph();
  private readonly streamer: SemanticTileStreamer<RoadGraphTile>;
  private readonly graphKeys = new Map<string, string[]>();

  constructor(
    manifest: SemanticWorldManifest,
    onActivate?: (tile: SemanticTileEnvelope<RoadGraphTile>) => void,
    onDeactivate?: (tile: SemanticTileEnvelope<RoadGraphTile>) => void,
    coverage?: SemanticGlobalCoverage
  ) {
    this.streamer = new SemanticTileStreamer<RoadGraphTile>({
      kind: "roads",
      endpoint: manifest.roads,
      overtureRelease: manifest.overtureRelease,
      availableLevels: manifest.availableLevels,
      indexedAddresses: manifest.tileIndex?.roads,
      // Coverage mode comes from the manifest, so a pack published before
      // Phase 4.5 keeps indexed-static semantics without being rewritten.
      coverageMode: resolveCoverageMode(manifest),
      // Planetary tiles are far larger than the Phase-4.2 regional packs: a
      // dense-London buildings object is ~4.9 MB and costs ~23 ms to decode and
      // adapt on the main thread. At the default concurrency of 6 those decodes
      // land back-to-back off a fast local origin and stack into 50 ms+ frames.
      // Capping in-flight objects under global coverage spreads them across
      // frames. This bounds the stacking; it does not make a single large tile
      // cheap, which needs an off-thread or packed-binary decode path.
      ...(resolveCoverageMode(manifest) === "global-addressable"
        ? { maximumConcurrentRequests: 3 }
        : {}),
      // The planetary compiler publishes one flat feature per Overture identity;
      // the runtime graph wants segments and connectors together. Regional packs
      // already ship the runtime shape and are passed through untouched.
      adaptEnvelope:
        resolveCoverageMode(manifest) === "global-addressable"
          ? (envelope) => adaptPlanetaryRoadTile(envelope as never)
          : undefined,
      tileState: coverage?.tileState,
      onLazyMiss: coverage?.onLazyMiss,
      onReadyInconsistency: coverage?.onReadyInconsistency,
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
  get lifecycleTelemetry(): SemanticTileStreamerLifecycleTelemetry {
    return this.streamer.lifecycleTelemetry;
  }
  /** Resident road tiles, so a render layer can be re-admitted after being cleared. */
  get activeTiles(): readonly SemanticTileEnvelope<RoadGraphTile>[] {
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
