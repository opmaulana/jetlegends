import {
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileEnvelope,
  type SemanticTileStreamerLifecycleTelemetry,
  type SemanticTileStreamerStats,
  type SemanticWorldManifest,
  resolveCoverageMode
} from "../semantic";
import { BuildingGraph, isSemanticBuilding, type BuildingGraphTile } from "./BuildingGraph";
import { adaptPlanetaryBuildingTile } from "../semantic/PlanetaryTileAdapter";
import type { RegionalCharacterField } from "../character/RegionalCharacterField";
import type { SemanticGlobalCoverage } from "../semantic/SemanticGlobalCoverage";

export class BuildingGraphStreamer {
  readonly graph: BuildingGraph;
  private readonly streamer: SemanticTileStreamer<BuildingGraphTile>;
  private readonly graphKeys = new Map<string, string[]>();

  constructor(
    manifest: SemanticWorldManifest,
    onActivate?: (tile: SemanticTileEnvelope<BuildingGraphTile>) => void,
    onDeactivate?: (tile: SemanticTileEnvelope<BuildingGraphTile>) => void,
    regionalCharacter?: RegionalCharacterField,
    coverage?: SemanticGlobalCoverage
  ) {
    this.graph = new BuildingGraph(regionalCharacter);
    this.streamer = new SemanticTileStreamer<BuildingGraphTile>({
      kind: "buildings",
      endpoint: manifest.buildings,
      overtureRelease: manifest.overtureRelease,
      availableLevels: manifest.availableLevels,
      indexedAddresses: manifest.tileIndex?.buildings,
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
        ? { maximumConcurrentRequests: 2 }
        : {}),
      adaptEnvelope:
        resolveCoverageMode(manifest) === "global-addressable"
          ? (envelope) => adaptPlanetaryBuildingTile(envelope as never)
          : undefined,
      tileState: coverage?.tileState,
      onLazyMiss: coverage?.onLazyMiss,
      onReadyInconsistency: coverage?.onReadyInconsistency,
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
  get lifecycleTelemetry(): SemanticTileStreamerLifecycleTelemetry {
    return this.streamer.lifecycleTelemetry;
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
