import type { SemanticBuilding } from "../buildings/BuildingGraph";
import type {
  UrbanBuildingDescriptor,
  UrbanFootprintMetrics,
  UrbanGeometryArchetype,
  UrbanMorphology
} from "./UrbanTypes";
import type { LandmarkMatch } from "./LandmarkRegistry.mjs";

export const URBAN_GEOMETRY_ARCHETYPE_CODES: Readonly<Record<UrbanGeometryArchetype, number>>;
export function selectUrbanGeometryArchetype(
  building: Partial<SemanticBuilding>,
  morphology: UrbanMorphology,
  metrics: UrbanFootprintMetrics,
  landmark?: LandmarkMatch
): UrbanGeometryArchetype;
export function capUrbanArchetypeBuckets<T extends UrbanBuildingDescriptor>(
  descriptors: readonly T[],
  maximumBuckets?: number
): T[];
