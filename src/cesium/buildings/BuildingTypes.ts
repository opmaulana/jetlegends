export interface BuildingInstance {
  /** Easting in meters from the chunk's local ENU origin. */
  eastMeters: number;
  /** Northing in meters from the chunk's local ENU origin. */
  northMeters: number;
  /** Terrain-sampled base height relative to the chunk origin. */
  baseHeightMeters: number;
  widthMeters: number;
  depthMeters: number;
  heightMeters: number;
  /** Counter-clockwise footprint orientation from local east, in radians. */
  headingRadians: number;
  /** Stable semantic seed, not regenerated when the chunk streams back in. */
  stableSeed?: number;
  /** Compact BuildingArchetype code used by the facade shader. */
  archetypeCode?: number;
  numFloors?: number;
  /** Compact facade/material family code. */
  styleCode?: number;
}

export interface BuildingChunkDescriptor {
  id: string;
  longitudeDegrees: number;
  latitudeDegrees: number;
  /** Ellipsoid height of the local ENU origin. */
  originHeightMeters: number;
  buildings: BuildingInstance[];
  /** Arbitrary real footprints generated into one worker-built mesh. */
  irregularBuildings?: IrregularBuildingInstance[];
  maximumDrawDistanceMeters?: number;
  minimumDrawDistanceMeters?: number;
  representationTier?: "massing" | "structural" | "full";
  /** Persistent low-cost generated city massing, protected ahead of facade detail. */
  generatedMassing?: boolean;
}

export interface IrregularBuildingInstance {
  building: SemanticBuilding;
  /** Terrain-sampled base relative to the chunk ENU origin. */
  baseHeightMeters: number;
  stableSeed: number;
  archetypeCode: number;
  styleCode: number;
}

export interface BuildingChunkWorkerRequest {
  requestId: number;
  chunkId: string;
  buildings: BuildingInstance[];
  irregularBuildings?: IrregularBuildingInstance[];
  longitudeDegrees: number;
  latitudeDegrees: number;
}

export interface BuildingChunkMetrics {
  /** Logical vertices submitted after GPU instancing is expanded. */
  vertices: number;
  triangles: number;
  instances: number;
  glbBytes: number;
}

export interface BuildingChunkWorkerSuccess {
  requestId: number;
  chunkId: string;
  glb: ArrayBuffer;
  metrics: BuildingChunkMetrics;
}

export interface BuildingChunkWorkerFailure {
  requestId: number;
  chunkId: string;
  error: string;
}

export type BuildingChunkWorkerResponse = BuildingChunkWorkerSuccess | BuildingChunkWorkerFailure;
import type { SemanticBuilding } from "../../world/buildings";
