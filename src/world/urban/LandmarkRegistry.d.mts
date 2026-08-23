import type { SemanticBuilding } from "../buildings/BuildingGraph";
import type { LandmarkDefinition, LandmarkMatchMethod } from "./UrbanTypes";

export interface LandmarkMatch {
  definition: LandmarkDefinition;
  confidence: number;
  matchMethod: LandmarkMatchMethod;
  distanceMeters: number;
}

export const DEFAULT_LANDMARK_DEFINITIONS: readonly LandmarkDefinition[];
export function distanceMeters(
  leftLongitude: number,
  leftLatitude: number,
  rightLongitude: number,
  rightLatitude: number
): number;
export function matchLandmark(
  building: Partial<SemanticBuilding>,
  definitions?: readonly LandmarkDefinition[]
): LandmarkMatch | undefined;

export class LandmarkRegistry {
  readonly definitions: readonly LandmarkDefinition[];
  constructor(definitions?: readonly LandmarkDefinition[]);
  match(building: Partial<SemanticBuilding>): LandmarkMatch | undefined;
  definition(canonicalId: string): LandmarkDefinition | undefined;
  excludesGenericAt(
    longitude: number,
    latitude: number,
    activeCanonicalIds: ReadonlySet<string> | readonly string[],
    candidateCanonicalId?: string
  ): boolean;
}

export const defaultLandmarkRegistry: LandmarkRegistry;
