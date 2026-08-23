import { fitSimpleBuilding } from "./ProceduralBuildingGenerator";
import { inferBuildingDimensions } from "./BuildingSemantics";
import type { BuildingArchetype, SemanticBuilding } from "./BuildingGraph";
import { buildingGrammar, type BuildingGrammarSample } from "../character/BuildingGrammar";
import {
  RegionalCharacterField,
  type RegionalCharacterProfile
} from "../character/RegionalCharacterField";
import type { UrbanBuildingDescriptor } from "../urban/UrbanTypes";

export type BuildingVisualTier =
  | "settlement"
  | "cluster"
  | "massing"
  | "structural"
  | "full"
  | "facade";

export interface BuildingBlueprint {
  id: string;
  longitude: number;
  latitude: number;
  headingRadians: number;
  widthMeters: number;
  depthMeters: number;
  heightMeters: number;
  floors: number;
  archetype: BuildingArchetype;
  styleSeed: number;
  roofSeed: number;
  nightProfileSeed: number;
  authoritative: boolean;
  grammar: BuildingGrammarSample;
  urban?: UrbanBuildingDescriptor;
}

export interface BuildingWorldRadii {
  semanticHorizon: number;
  blueprintHorizon: number;
  clusterRadius: number;
  massingRadius: number;
  structuralRadius: number;
  fullGeometryRadius: number;
  facadeRadius: number;
  windowRadius: number;
}

export const DEFAULT_BUILDING_WORLD_RADII: BuildingWorldRadii = {
  semanticHorizon: 220_000,
  blueprintHorizon: 200_000,
  clusterRadius: 180_000,
  massingRadius: 140_000,
  structuralRadius: 48_000,
  fullGeometryRadius: 8_000,
  facadeRadius: 3_500,
  windowRadius: 1_500
};

export function stableBuildingSeed(value: string): number {
  let result = 2_166_136_261;
  for (const character of value) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 16_777_619);
  }
  return result >>> 0;
}

/** Compact, deterministic identity that exists independently of rendered GLBs. */
export function buildingBlueprint(
  building: SemanticBuilding,
  regionalCharacter?: RegionalCharacterProfile
): BuildingBlueprint {
  const points = building.footprint.polygons.flatMap((polygon) => polygon.outer.slice(0, -1));
  const longitude =
    points.reduce((sum, point) => sum + point.longitude, 0) / Math.max(1, points.length);
  const latitude =
    points.reduce((sum, point) => sum + point.latitude, 0) / Math.max(1, points.length);
  const fit = fitSimpleBuilding(building);
  const dimensions = inferBuildingDimensions(building);
  const seed = stableBuildingSeed(building.id);
  const character = regionalCharacter ?? new RegionalCharacterField().sampleAt(latitude, longitude);
  return {
    id: building.id,
    longitude,
    latitude,
    headingRadians: fit.headingRadians,
    widthMeters: fit.widthMeters,
    depthMeters: fit.depthMeters,
    heightMeters: dimensions.heightMeters,
    floors: dimensions.numFloors,
    archetype: building.archetype,
    styleSeed: stableBuildingSeed(`${building.id}:style`),
    roofSeed: stableBuildingSeed(`${building.id}:roof`),
    nightProfileSeed: seed,
    authoritative: !building.sources.some((source) =>
      source.dataset.includes("synthetic fallback")
    ),
    grammar: buildingGrammar(building, character),
    ...(building.urban ? { urban: building.urban } : {})
  };
}

interface TierThreshold {
  enter: number;
  exit: number;
  tier: BuildingVisualTier;
}

const PROJECTED_HEIGHT_TIERS: readonly TierThreshold[] = [
  { tier: "facade", enter: 85, exit: 68 },
  { tier: "full", enter: 32, exit: 24 },
  { tier: "structural", enter: 10, exit: 7 },
  { tier: "massing", enter: 1.2, exit: 0.8 },
  { tier: "cluster", enter: 0.18, exit: 0.1 }
];

const TIER_ORDER: readonly BuildingVisualTier[] = [
  "settlement",
  "cluster",
  "massing",
  "structural",
  "full",
  "facade"
];

/** Screen-space classification with asymmetric enter/exit thresholds. */
export function buildingVisualTier(
  projectedHeightPixels: number,
  previous: BuildingVisualTier = "settlement"
): BuildingVisualTier {
  const projected = Math.max(0, Number.isFinite(projectedHeightPixels) ? projectedHeightPixels : 0);
  const previousIndex = TIER_ORDER.indexOf(previous);
  for (const threshold of PROJECTED_HEIGHT_TIERS) {
    const candidateIndex = TIER_ORDER.indexOf(threshold.tier);
    const cutoff = candidateIndex > previousIndex ? threshold.enter : threshold.exit;
    if (projected >= cutoff) return threshold.tier;
  }
  return "settlement";
}

export interface BuildingResidencyDecision {
  resident: boolean;
  drawEligible: boolean;
  refineEligible: boolean;
}

/** Camera visibility affects draw/refinement, never semantic residency. */
export function buildingResidencyDecision(
  distanceMeters: number,
  visibleToCamera: boolean,
  radii: BuildingWorldRadii = DEFAULT_BUILDING_WORLD_RADII
): BuildingResidencyDecision {
  const distance = Math.max(0, distanceMeters);
  return {
    resident: distance <= radii.semanticHorizon,
    drawEligible: visibleToCamera && distance <= radii.massingRadius,
    refineEligible: visibleToCamera && distance <= radii.structuralRadius
  };
}

/**
 * z10 semantic tiles are roughly 25–39 km wide in inhabited latitudes. A 5×5
 * ring provides broad 360° identity while keeping requests and resident memory
 * bounded; forward predicted positions add detail priority without defining
 * existence.
 */
export function semanticBuildingTileRadius(): number {
  return 2;
}
