/**
 * Messages between the render thread and the building-world worker.
 *
 * The render thread sends inputs — residency positions, budgets, layer
 * switches, premium coverage deltas, terrain grids — and receives finished
 * products: chunk GLBs ready to upload, obstruction lights, and telemetry.
 * Events from one worker tick arrive as one batch, buffers transferred.
 */
import type { ElevationGrid, TileAddress } from "../elevation/ElevationGrid";
import type { ObstructionLightSet } from "./BuildingAdmissionPlanner";
import type {
  BuildingLayerState,
  BuildingPipelineConfig,
  BuildingPipelineFrame,
  BuildingPipelineTelemetry
} from "./BuildingPipeline";
import type { BuildingChunkDescriptor, BuildingChunkMetrics } from "./BuildingRenderTypes";
import type { OsmCoverageDelta } from "./OsmCoverageSet";
import type { WorldTileAvailabilityStats } from "../semantic/WorldTileAvailability";

export type BuildingTier = NonNullable<BuildingChunkDescriptor["representationTier"]>;

/** A chunk built in the worker: placement, draw range and its GLB. */
export interface BuiltBuildingChunk {
  id: string;
  tier: BuildingTier;
  longitudeDegrees: number;
  latitudeDegrees: number;
  originHeightMeters: number;
  minimumDrawDistanceMeters?: number;
  maximumDrawDistanceMeters?: number;
  generatedMassing: boolean;
  /** Real footprints (facade shader for arbitrary polygons) rather than instanced boxes. */
  irregular: boolean;
  glb: ArrayBuffer;
  metrics: BuildingChunkMetrics;
  buildMs: number;
}

export interface BuildingWorldTelemetry {
  pipeline: BuildingPipelineTelemetry;
  availability?: WorldTileAvailabilityStats;
  chunksBuilt: number;
  chunkBuildMs: number;
  chunkBuildMaxMs: number;
  chunkBytes: number;
  groundRequests: number;
}

export type BuildingWorldCommand =
  | {
      type: "configure";
      config: BuildingPipelineConfig;
      /** Read-only snapshot of the DEV A/B flags the building modules read from storage. */
      storage: Record<string, string | null>;
    }
  /** One worker tick. The next is sent only after `tick` comes back, so ticks never queue. */
  | { type: "frame"; tick: number; frame: BuildingPipelineFrame; budgetMs: number }
  | { type: "layers"; layers: BuildingLayerState }
  | { type: "freeze"; frozen: boolean }
  | { type: "osm"; delta: OsmCoverageDelta }
  | { type: "elevation:put"; grids: readonly ElevationGrid[] }
  | { type: "elevation:drop"; tiles: readonly TileAddress[] }
  /** Ground for these tiles is final on the render thread; their grids were sent first. */
  | { type: "ground:settled"; tiles: readonly TileAddress[] }
  | { type: "destroy" };

export type BuildingWorldEvent =
  | { type: "chunk"; chunk: BuiltBuildingChunk }
  | { type: "unload"; id: string }
  | { type: "obstruction"; key: string; lights?: ObstructionLightSet }
  | { type: "ground:ensure"; tiles: readonly TileAddress[] }
  | { type: "telemetry"; telemetry: BuildingWorldTelemetry }
  | { type: "tick"; tick: number; tickMs: number }
  | { type: "error"; message: string };

export interface BuildingWorldBatch {
  events: BuildingWorldEvent[];
}

/** DEV flags read through `globalThis.localStorage` by the building modules. */
export const BUILDING_WORLD_STORAGE_KEYS = [
  "jla.buildingIndexArm",
  "jla.generatedInvalidationArm",
  "jla.generatedInvalidationVerify",
  "jla.localCountArm",
  "jla.localCountVerify",
  "jla.regionalFastPath"
] as const;
