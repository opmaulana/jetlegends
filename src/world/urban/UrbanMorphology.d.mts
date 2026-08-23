import type {
  BuildingArchetype,
  BuildingFootprint,
  SemanticBuilding
} from "../buildings/BuildingGraph";
import type { UrbanFootprintMetrics, UrbanMorphology } from "./UrbanTypes";

export interface UrbanMorphologyContext {
  landmark?: boolean;
  localSkylinePercentile?: number;
}

export function urbanPolygons(
  input: BuildingFootprint | SemanticBuilding | { geometry?: unknown }
): Array<{
  outer: Array<{ longitude: number; latitude: number }>;
  holes: Array<Array<{ longitude: number; latitude: number }>>;
}>;
export function measureUrbanFootprint(
  input: BuildingFootprint | SemanticBuilding | { geometry?: unknown }
): UrbanFootprintMetrics;
export function urbanBuildingUseClass(building: Partial<SemanticBuilding>): BuildingArchetype;
export function urbanBuildingHeight(building: Partial<SemanticBuilding>): number;
export function classifyUrbanMorphology(
  building: Partial<SemanticBuilding>,
  metrics?: UrbanFootprintMetrics,
  context?: UrbanMorphologyContext
): UrbanMorphology;
