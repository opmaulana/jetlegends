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
  maximumDrawDistanceMeters?: number;
}

export interface BuildingChunkWorkerRequest {
  requestId: number;
  chunkId: string;
  buildings: BuildingInstance[];
}

export interface BuildingChunkWorkerSuccess {
  requestId: number;
  chunkId: string;
  glb: ArrayBuffer;
}

export interface BuildingChunkWorkerFailure {
  requestId: number;
  chunkId: string;
  error: string;
}

export type BuildingChunkWorkerResponse = BuildingChunkWorkerSuccess | BuildingChunkWorkerFailure;
