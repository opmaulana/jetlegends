import type { SourceIdentity } from "../semantic";
import type { GeoPoint } from "../roads";
import { buildingBlueprint, type BuildingBlueprint } from "./BuildingWorldLod";
import type { RegionalCharacterField } from "../character/RegionalCharacterField";

export interface BuildingPolygon {
  outer: readonly GeoPoint[];
  holes?: readonly (readonly GeoPoint[])[];
}

export interface BuildingFootprint {
  type: "Polygon" | "MultiPolygon";
  polygons: readonly BuildingPolygon[];
}

export type BuildingArchetype =
  | "residential"
  | "office"
  | "mixed-use"
  | "hotel"
  | "retail"
  | "industrial"
  | "warehouse"
  | "civic"
  | "hospital"
  | "education"
  | "transport"
  | "agricultural"
  | "religious"
  | "utility"
  | "unknown";

export type BuildingScale = "small" | "low-rise" | "mid-rise" | "high-rise" | "supertall";
export type BuildingRoofShape = "flat" | "gabled" | "hipped" | "pyramidal" | "skillion";

export interface BuildingRoofDescriptor {
  shape: BuildingRoofShape;
  heightMeters?: number;
  directionDegrees?: number;
  orientation?: "along" | "across";
  material?: string;
  color?: string;
  inferred?: boolean;
}

export interface SemanticBuildingPart {
  id: string;
  buildingId: string;
  footprint: BuildingFootprint;
  heightMeters?: number;
  numFloors?: number;
  minHeightMeters?: number;
  minFloor?: number;
  facadeMaterial?: string;
  facadeColor?: string;
  roof?: BuildingRoofDescriptor;
  sources: readonly SourceIdentity[];
}

export interface SemanticBuilding {
  id: string;
  footprint: BuildingFootprint;
  parts?: readonly SemanticBuildingPart[];
  sources: readonly SourceIdentity[];
  subtype?: string;
  buildingClass?: string;
  archetype: BuildingArchetype;
  rawClass?: string;
  heightMeters?: number;
  numFloors?: number;
  minHeightMeters?: number;
  minFloor?: number;
  facadeMaterial?: string;
  facadeColor?: string;
  roof?: BuildingRoofDescriptor;
  semanticConfidence: number;
}

export interface BuildingGraphTile {
  buildings: readonly SemanticBuilding[];
  parts: readonly SemanticBuildingPart[];
}

export function isBuildingFootprint(footprint: BuildingFootprint): boolean {
  return (
    (footprint.type === "Polygon" || footprint.type === "MultiPolygon") &&
    footprint.polygons.length > 0 &&
    footprint.polygons.every((polygon) => polygon.outer.length >= 4)
  );
}

export function isSemanticBuilding(building: SemanticBuilding): boolean {
  return (
    building.id.length > 0 &&
    isBuildingFootprint(building.footprint) &&
    building.semanticConfidence >= 0 &&
    building.semanticConfidence <= 1 &&
    (building.heightMeters === undefined || building.heightMeters >= 0) &&
    (building.numFloors === undefined || building.numFloors > 0)
  );
}

export class BuildingGraph {
  private readonly tiles = new Map<string, readonly SemanticBuilding[]>();
  private readonly buildings = new Map<string, SemanticBuilding>();
  private readonly blueprints = new Map<string, BuildingBlueprint>();
  private readonly parts = new Map<string, SemanticBuildingPart>();

  constructor(private readonly regionalCharacter?: RegionalCharacterField) {}

  activateTile(key: string, tile: BuildingGraphTile): void {
    this.deactivateTile(key);
    const byParent = new Map<string, SemanticBuildingPart[]>();
    for (const part of tile.parts) {
      if (!isBuildingFootprint(part.footprint)) continue;
      this.parts.set(part.id, part);
      const collection = byParent.get(part.buildingId) ?? [];
      collection.push(part);
      byParent.set(part.buildingId, collection);
    }
    const accepted = tile.buildings.filter(isSemanticBuilding).map((building) => ({
      ...building,
      parts: building.parts ?? byParent.get(building.id)
    }));
    this.tiles.set(key, accepted);
    for (const building of accepted) {
      this.buildings.set(building.id, building);
      const points = building.footprint.polygons.flatMap((polygon) => polygon.outer.slice(0, -1));
      const longitude = points.reduce((sum, point) => sum + point.longitude, 0) / Math.max(1, points.length);
      const latitude = points.reduce((sum, point) => sum + point.latitude, 0) / Math.max(1, points.length);
      this.blueprints.set(
        building.id,
        buildingBlueprint(building, this.regionalCharacter?.sampleAt(latitude, longitude))
      );
    }
  }

  deactivateTile(key: string): void {
    for (const building of this.tiles.get(key) ?? []) {
      this.buildings.delete(building.id);
      this.blueprints.delete(building.id);
      for (const part of building.parts ?? []) this.parts.delete(part.id);
    }
    this.tiles.delete(key);
  }

  get buildingCount(): number {
    return this.buildings.size;
  }
  get partCount(): number {
    return this.parts.size;
  }
  get blueprintCount(): number {
    return this.blueprints.size;
  }
  values(): readonly SemanticBuilding[] {
    return [...this.buildings.values()];
  }
  blueprintValues(): readonly BuildingBlueprint[] {
    return [...this.blueprints.values()];
  }
  blueprintFor(buildingId: string): BuildingBlueprint | undefined {
    return this.blueprints.get(buildingId);
  }
}
