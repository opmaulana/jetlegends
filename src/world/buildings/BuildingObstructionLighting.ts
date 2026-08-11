import type { SemanticBuilding } from "./BuildingGraph";
import { inferBuildingDimensions } from "./BuildingSemantics";

export interface BuildingObstructionProfile {
  eligible: boolean;
  heightMeters: number;
  lightCount: number;
  phaseSeconds: number;
  periodSeconds: number;
  whiteStrobe: boolean;
}

function stableUnit(value: string): number {
  let hash = 2_166_136_261;
  for (const character of value) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) / 4_294_967_295;
}

/** Restrained deterministic approximation; no claim of regulatory compliance. */
export function buildingObstructionProfile(building: SemanticBuilding): BuildingObstructionProfile {
  const heightMeters = inferBuildingDimensions(building).heightMeters;
  const eligible = heightMeters >= 120;
  return {
    eligible,
    heightMeters,
    lightCount: !eligible ? 0 : heightMeters >= 300 ? 3 : heightMeters >= 190 ? 2 : 1,
    phaseSeconds: stableUnit(`${building.id}:obstruction-phase`) * 3.4,
    periodSeconds: 2.4 + stableUnit(`${building.id}:obstruction-period`) * 1.2,
    whiteStrobe: eligible && heightMeters >= 260 && stableUnit(`${building.id}:white-strobe`) > 0.76
  };
}

export function obstructionLightIntensity(
  profile: BuildingObstructionProfile,
  simulationSeconds: number
): number {
  if (!profile.eligible) return 0;
  const phase = ((simulationSeconds + profile.phaseSeconds) % profile.periodSeconds) / profile.periodSeconds;
  const pulse = phase < 0.12 ? 1 - phase / 0.12 : phase < 0.22 ? 0.24 * (1 - (phase - 0.12) / 0.1) : 0.08;
  return Math.max(0, Math.min(1, pulse));
}
