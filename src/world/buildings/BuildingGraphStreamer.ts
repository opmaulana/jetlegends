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
  supportsCompiledUrbanTiles,
  type SemanticTileEnvelope,
  type SemanticWorldManifest
} from "../semantic/SemanticWorld";
import {
  BuildingGraph,
  isSemanticBuilding,
  type BuildingGraphMutation,
  type BuildingGraphTile,
  type SemanticBuilding
} from "./BuildingGraph";
import { adaptPlanetaryBuildingTile } from "../semantic/PlanetaryTileAdapter";
import type { RegionalCharacterField } from "../character/RegionalCharacterField";
import type { SemanticGlobalCoverage } from "../semantic/SemanticGlobalCoverage";
import type { UrbanMode } from "../urban/UrbanTypes";

export class BuildingGraphStreamer {
  readonly graph: BuildingGraph;
  readonly effectiveUrbanMode: UrbanMode;
  private readonly streamer: SemanticTileStreamer<BuildingGraphTile>;
  private readonly graphKeys = new Map<string, string[]>();

  constructor(
    manifest: SemanticWorldManifest,
    onActivate?: (
      tile: SemanticTileEnvelope<BuildingGraphTile>,
      mutation: BuildingGraphMutation
    ) => void,
    onDeactivate?: (
      tile: SemanticTileEnvelope<BuildingGraphTile>,
      mutation: BuildingGraphMutation
    ) => void,
    regionalCharacter?: RegionalCharacterField,
    coverage?: SemanticGlobalCoverage,
    urbanMode: UrbanMode = "legacy"
  ) {
    this.graph = new BuildingGraph(regionalCharacter);
    this.effectiveUrbanMode =
      urbanMode !== "legacy" && supportsCompiledUrbanTiles(manifest) ? urbanMode : "legacy";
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
          ? (envelope) =>
              adaptPlanetaryBuildingTile(envelope as never, {
                urbanMode: this.effectiveUrbanMode
              })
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
        // Collect the authoritative deltas so a consumer index mirrors exactly
        // what the graph's id map did, rather than re-deriving it from features.
        const ops: BuildingGraphMutation["ops"] = [];
        const keys = tile.features.map((graphTile, featureIndex) => {
          const key = `${baseKey}:${featureIndex}`;
          ops.push(...this.graph.activateTile(key, graphTile).ops);
          return key;
        });
        this.graphKeys.set(baseKey, keys);
        onActivate?.(tile, { ops });
      },
      onDeactivate: (tile) => {
        const baseKey = semanticTileKey(tile.address);
        const ops: BuildingGraphMutation["ops"] = [];
        for (const key of this.graphKeys.get(baseKey) ?? []) {
          ops.push(...this.graph.deactivateTile(key).ops);
        }
        this.graphKeys.delete(baseKey);
        onDeactivate?.(tile, { ops });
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
  /** Graph-accepted buildings for an activated tile, in graph tile order. */
  acceptedBuildingsFor(baseKey: string): SemanticBuilding[] {
    const out: SemanticBuilding[] = [];
    for (const key of this.graphKeys.get(baseKey) ?? []) {
      for (const building of this.graph.tileBuildings(key)) out.push(building);
    }
    return out;
  }

  update(positions: readonly SemanticStreamPosition[], mpp: number, radius = 1): void {
    this.streamer.update(positions, mpp, radius);
  }
  destroy(): void {
    this.streamer.destroy();
    this.graphKeys.clear();
  }
}
