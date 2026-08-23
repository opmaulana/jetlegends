import type { SemanticBuilding } from "../buildings/BuildingGraph";
import type { LandmarkRegistry } from "./LandmarkRegistry.mjs";
import type { UrbanBuildingDescriptor } from "./UrbanTypes";

export const URBAN_DESCRIPTOR_VERSION: 1;
export const URBAN_DESCRIPTOR_FLAGS: Readonly<{
  AUTHORITATIVE_FOOTPRINT: number;
  AUTHORITATIVE_HEIGHT: number;
  HAS_PARTS: number;
  EXACT_FOOTPRINT: number;
  LANDMARK: number;
  GENERATED_FALLBACK: number;
  NAMED: number;
  TERRAIN_GROUNDED: number;
}>;

export interface DescribeUrbanBuildingOptions {
  landmarkRegistry?: LandmarkRegistry;
  useLandmarks?: boolean;
  localSkylinePercentile?: number;
}

export function describeUrbanBuilding(
  building: Partial<SemanticBuilding>,
  options?: DescribeUrbanBuildingOptions
): UrbanBuildingDescriptor;
