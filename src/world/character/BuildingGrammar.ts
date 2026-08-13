import type { BuildingRoofShape, SemanticBuilding } from "../buildings/BuildingGraph";
import type { RegionalCharacterProfile, RegionalMaterial } from "./RegionalCharacterField";

export interface BuildingGrammarSample {
  material: RegionalMaterial;
  roofShape: BuildingRoofShape;
  facadeHueOffset: number;
  glazingFraction: number;
  greeneryFraction: number;
  signageIntensity: number;
  floodAdaptation: number;
  regionalProfileId: string;
  confidence: number;
  districtType: RegionalCharacterProfile["primaryDistrict"];
  industrialModuleProbability: number;
  tankGroupProbability: number;
  hangarProbability: number;
  civicSymmetry: number;
  resortBalconyProbability: number;
}

/** Stable semantic-first selection; the profile only fills missing attributes. */
export function buildingGrammar(
  building: SemanticBuilding,
  profile: RegionalCharacterProfile
): BuildingGrammarSample {
  const seed = stableBuildingSeed(`${building.id}:regional-grammar`);
  const unit = seed / 0xffffffff;
  const material = isRegionalMaterial(building.facadeMaterial)
    ? building.facadeMaterial
    : weightedChoice(profile.materialWeights, unit);
  const roofShape =
    building.roof?.shape ?? weightedChoice(profile.roofWeights, fract(unit * 7.137 + 0.23));
  return {
    material,
    roofShape,
    facadeHueOffset: (fract(unit * 13.71) - 0.5) * profile.facadeSaturation * 0.16,
    glazingFraction: profile.glazingFraction,
    greeneryFraction: profile.greeneryFraction,
    signageIntensity: profile.signageIntensity,
    floodAdaptation: profile.floodAdaptation,
    regionalProfileId: profile.id,
    confidence: Math.max(building.semanticConfidence, profile.confidence * 0.8),
    districtType: profile.primaryDistrict,
    industrialModuleProbability: profile.districtScores.manufacturing,
    tankGroupProbability: profile.districtScores["tank-storage"],
    hangarProbability: profile.districtScores.airport,
    civicSymmetry: profile.districtScores.civic,
    resortBalconyProbability: profile.districtScores.resort
  };
}

function weightedChoice<T extends string>(weights: Readonly<Record<T, number>>, unit: number): T {
  let cursor = Math.max(0, Math.min(0.999999, unit));
  const entries = Object.entries<number>(weights) as [T, number][];
  for (const [key, weight] of entries) {
    cursor -= weight;
    if (cursor <= 0) return key;
  }
  return entries.at(-1)![0];
}

function isRegionalMaterial(value?: string): value is RegionalMaterial {
  return ["brick", "stucco", "concrete", "stone", "timber", "metal", "glass"].includes(value ?? "");
}

function fract(value: number): number {
  return value - Math.floor(value);
}

function stableBuildingSeed(value: string): number {
  let result = 2_166_136_261;
  for (const character of value) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 16_777_619);
  }
  return result >>> 0;
}
