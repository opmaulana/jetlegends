import type { BuildingArchetype, BuildingScale, SemanticBuilding } from "../buildings";
import { buildingScale, inferBuildingDimensions } from "../buildings";

export type NightLightingQuality = "low" | "medium" | "high" | "ultra";

export interface NightLightingState {
  nightFactor: number;
  twilightFactor: number;
  localTimeHours: number;
  dayFraction: number;
  groundMetresPerPixel: number;
  regionalEmission: number;
  atmosphericScatter: number;
  blackMarbleWeight: number;
  cityClusterWeight: number;
  roadAggregateWeight: number;
  roadDetailWeight: number;
  buildingAggregateWeight: number;
  floorWeight: number;
  windowWeight: number;
  quality: NightLightingQuality;
}

export interface BuildingNightProfile {
  stableSeed: number;
  usage: BuildingArchetype;
  scale: BuildingScale;
  scheduleOffset: number;
  occupancyBias: number;
  lateNightBias: number;
  permanentLightFraction: number;
  floorCorrelation: number;
  windowCorrelation: number;
  warmProbability: number;
  neutralProbability: number;
  coolProbability: number;
  lobbyLighting: number;
  crownLighting: number;
  exteriorLighting: number;
  obstructionLights: number;
  darkBuildingProbability: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
function smoothstep(value: number, minimum: number, maximum: number): number {
  const t = clamp01((value - minimum) / Math.max(1e-9, maximum - minimum));
  return t * t * (3 - 2 * t);
}

export function civilizationLodWeights(
  mpp: number
): Pick<
  NightLightingState,
  | "blackMarbleWeight"
  | "cityClusterWeight"
  | "roadAggregateWeight"
  | "roadDetailWeight"
  | "buildingAggregateWeight"
  | "floorWeight"
  | "windowWeight"
> {
  const finiteMpp = Number.isFinite(mpp) ? Math.max(0, mpp) : 1_000_000;
  const cityClusterWeight =
    smoothstep(finiteMpp, 5, 45) * (1 - smoothstep(finiteMpp, 130, 240));
  const rawBuildingAggregateWeight =
    smoothstep(finiteMpp, 1, 8) * (1 - smoothstep(finiteMpp, 70, 140));
  // Cluster/mass light is the proxy for the same semantic building energy,
  // not an additive second city. Normalize the handoff so descent cannot make
  // the city briefly twice as bright while real facade geometry resolves.
  const buildingEnergy = Math.max(1, cityClusterWeight + rawBuildingAggregateWeight);
  return {
    blackMarbleWeight: smoothstep(finiteMpp, 90, 200),
    cityClusterWeight: cityClusterWeight / buildingEnergy,
    roadAggregateWeight: smoothstep(finiteMpp, 8, 45) * (1 - smoothstep(finiteMpp, 100, 180)),
    roadDetailWeight: 1 - smoothstep(finiteMpp, 18, 55),
    buildingAggregateWeight: rawBuildingAggregateWeight / buildingEnergy,
    floorWeight: smoothstep(finiteMpp, 3, 20) * (1 - smoothstep(finiteMpp, 38, 75)),
    windowWeight: 1 - smoothstep(finiteMpp, 5, 28)
  };
}

export function deriveNightLightingState(input: {
  dayFraction: number;
  nightFactor: number;
  twilightFactor?: number;
  groundMetresPerPixel: number;
  regionalEmission?: number;
  atmosphericScatter?: number;
  quality?: NightLightingQuality;
}): NightLightingState {
  const dayFraction = ((input.dayFraction % 1) + 1) % 1;
  return {
    nightFactor: clamp01(input.nightFactor),
    twilightFactor: clamp01(input.twilightFactor ?? 1 - Math.abs(input.nightFactor - 0.5) * 2),
    localTimeHours: dayFraction * 24,
    dayFraction,
    groundMetresPerPixel: Math.max(0, input.groundMetresPerPixel),
    regionalEmission: clamp01(input.regionalEmission ?? 0),
    atmosphericScatter: clamp01(input.atmosphericScatter ?? 0),
    ...civilizationLodWeights(input.groundMetresPerPixel),
    quality: input.quality ?? "high"
  };
}

function hash(value: string): number {
  let result = 0x811c9dc5;
  for (const character of value) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 0x01000193);
  }
  return (result >>> 0) / 0xffffffff;
}

const PERMANENT: Record<BuildingArchetype, number> = {
  residential: 0.025,
  office: 0.018,
  "mixed-use": 0.035,
  hotel: 0.12,
  retail: 0.018,
  industrial: 0.06,
  warehouse: 0.018,
  civic: 0.035,
  hospital: 0.2,
  education: 0.018,
  transport: 0.13,
  agricultural: 0.012,
  religious: 0.025,
  utility: 0.11,
  unknown: 0.025
};

export function buildingNightProfile(building: SemanticBuilding): BuildingNightProfile {
  const seed = hash(building.id);
  const { heightMeters } = inferBuildingDimensions(building);
  const scale = buildingScale(heightMeters);
  return {
    stableSeed: seed,
    usage: building.archetype,
    scale,
    scheduleOffset: (hash(`${building.id}:schedule`) - 0.5) * 1.8,
    occupancyBias: 0.72 + hash(`${building.id}:occupancy`) * 0.55,
    lateNightBias: 0.65 + hash(`${building.id}:late`) * 0.7,
    permanentLightFraction: PERMANENT[building.archetype],
    floorCorrelation:
      building.archetype === "office" ? 0.82 : building.archetype === "hotel" ? 0.45 : 0.28,
    windowCorrelation: building.archetype === "residential" ? 0.2 : 0.55,
    warmProbability:
      building.archetype === "residential" || building.archetype === "hotel" ? 0.7 : 0.35,
    neutralProbability: 0.38,
    coolProbability:
      building.archetype === "office" || building.archetype === "hospital" ? 0.62 : 0.18,
    lobbyLighting: ["office", "hotel", "mixed-use", "hospital"].includes(building.archetype)
      ? 0.7
      : 0.15,
    crownLighting: scale === "supertall" ? 0.42 : scale === "high-rise" ? 0.12 : 0,
    exteriorLighting: ["hotel", "retail", "civic", "religious"].includes(building.archetype)
      ? 0.42
      : 0.08,
    obstructionLights: scale === "supertall" ? 0.9 : scale === "high-rise" ? 0.35 : 0,
    darkBuildingProbability:
      building.archetype === "warehouse" ? 0.52 : scale === "small" ? 0.38 : 0.12
  };
}

const CURVES: Record<BuildingArchetype, readonly [number, number][]> = {
  residential: [
    [0, 0.34],
    [3.5, 0.12],
    [6, 0.16],
    [12, 0.12],
    [17, 0.35],
    [21.5, 0.82],
    [24, 0.34]
  ],
  office: [
    [0, 0.08],
    [4, 0.03],
    [7, 0.18],
    [9, 0.86],
    [18.5, 0.78],
    [21.5, 0.32],
    [24, 0.08]
  ],
  "mixed-use": [
    [0, 0.26],
    [4, 0.1],
    [8, 0.45],
    [18, 0.78],
    [22, 0.62],
    [24, 0.26]
  ],
  hotel: [
    [0, 0.52],
    [4, 0.36],
    [8, 0.42],
    [18, 0.55],
    [22, 0.72],
    [24, 0.52]
  ],
  retail: [
    [0, 0.05],
    [5, 0.02],
    [9, 0.35],
    [18, 0.82],
    [21.5, 0.62],
    [23, 0.14],
    [24, 0.05]
  ],
  industrial: [
    [0, 0.22],
    [4, 0.18],
    [8, 0.42],
    [18, 0.38],
    [22, 0.28],
    [24, 0.22]
  ],
  warehouse: [
    [0, 0.08],
    [6, 0.04],
    [12, 0.1],
    [20, 0.12],
    [24, 0.08]
  ],
  civic: [
    [0, 0.06],
    [6, 0.03],
    [9, 0.52],
    [18, 0.42],
    [22, 0.12],
    [24, 0.06]
  ],
  hospital: [
    [0, 0.58],
    [6, 0.54],
    [12, 0.66],
    [18, 0.68],
    [24, 0.58]
  ],
  education: [
    [0, 0.03],
    [6, 0.02],
    [9, 0.48],
    [16, 0.42],
    [20, 0.08],
    [24, 0.03]
  ],
  transport: [
    [0, 0.48],
    [6, 0.4],
    [12, 0.55],
    [20, 0.68],
    [24, 0.48]
  ],
  agricultural: [
    [0, 0.02],
    [5, 0.08],
    [12, 0.03],
    [20, 0.05],
    [24, 0.02]
  ],
  religious: [
    [0, 0.04],
    [6, 0.03],
    [12, 0.08],
    [20, 0.16],
    [24, 0.04]
  ],
  utility: [
    [0, 0.36],
    [6, 0.34],
    [12, 0.4],
    [18, 0.42],
    [24, 0.36]
  ],
  unknown: [
    [0, 0.12],
    [4, 0.05],
    [8, 0.22],
    [18, 0.38],
    [22, 0.3],
    [24, 0.12]
  ]
};

function curveAt(curve: readonly [number, number][], time: number): number {
  const hour = ((time % 24) + 24) % 24;
  for (let index = 1; index < curve.length; index += 1) {
    if (hour > curve[index][0]) continue;
    const [leftHour, leftValue] = curve[index - 1];
    const [rightHour, rightValue] = curve[index];
    const t = smoothstep(hour, leftHour, rightHour);
    return leftValue + (rightValue - leftValue) * t;
  }
  return curve.at(-1)![1];
}

export function buildingOccupancy(profile: BuildingNightProfile, localTimeHours: number): number {
  const scheduled = curveAt(CURVES[profile.usage], localTimeHours + profile.scheduleOffset);
  const late = localTimeHours < 6 || localTimeHours > 23 ? profile.lateNightBias : 1;
  return clamp01(
    Math.max(profile.permanentLightFraction, scheduled * profile.occupancyBias * late)
  );
}

export function buildingIsDark(profile: BuildingNightProfile): boolean {
  return hash(`${profile.stableSeed}:dark`) < profile.darkBuildingProbability;
}

export function windowIsLit(
  profile: BuildingNightProfile,
  localTimeHours: number,
  floor: number,
  facade: number,
  window: number
): boolean {
  if (buildingIsDark(profile)) return false;
  const occupancy = buildingOccupancy(profile, localTimeHours);
  const floorRoll = hash(`${profile.stableSeed}:floor:${floor}`);
  const paneRoll = hash(`${profile.stableSeed}:${floor}:${facade}:${window}`);
  const correlated =
    floorRoll * profile.floorCorrelation + paneRoll * (1 - profile.floorCorrelation);
  return correlated < occupancy;
}

export class NightLightingSystem {
  private current: NightLightingState = deriveNightLightingState({
    dayFraction: 0.5,
    nightFactor: 0,
    groundMetresPerPixel: Number.POSITIVE_INFINITY
  });

  update(input: Parameters<typeof deriveNightLightingState>[0]): NightLightingState {
    this.current = deriveNightLightingState(input);
    return this.current;
  }

  get state(): NightLightingState {
    return this.current;
  }
}
