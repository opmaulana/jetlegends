import type { SemanticBuilding } from "./BuildingGraph";

export type BuildingRepresentation = "premium" | "procedural" | "suppressed";

export interface BuildingRepresentationContext {
  osmTilesetHealthy: boolean;
  proceduralEnabled: boolean;
}

export function hasOpenStreetMapProvenance(building: SemanticBuilding): boolean {
  return building.sources.some(
    (source) =>
      source.dataset.toLowerCase().includes("openstreetmap") ||
      source.dataset.toLowerCase() === "osm"
  );
}

/** Region-level v1 policy; feature-level loaded-coverage matching remains future work. */
export function representationForBuilding(
  building: SemanticBuilding,
  context: BuildingRepresentationContext
): BuildingRepresentation {
  if (context.osmTilesetHealthy && hasOpenStreetMapProvenance(building)) return "premium";
  if (context.proceduralEnabled) return "procedural";
  return "suppressed";
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function bounds(building: SemanticBuilding): Bounds {
  const points = building.footprint.polygons.flatMap((polygon) => polygon.outer);
  return {
    minX: Math.min(...points.map((point) => point.longitude)),
    minY: Math.min(...points.map((point) => point.latitude)),
    maxX: Math.max(...points.map((point) => point.longitude)),
    maxY: Math.max(...points.map((point) => point.latitude))
  };
}

/** Activation-time fallback for records whose provenance cannot establish identity. */
export function approximateBuildingOverlap(
  left: SemanticBuilding,
  right: SemanticBuilding
): number {
  const a = bounds(left);
  const b = bounds(right);
  const overlap =
    Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX)) *
    Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY));
  const areaA = Math.max(1e-15, (a.maxX - a.minX) * (a.maxY - a.minY));
  const areaB = Math.max(1e-15, (b.maxX - b.minX) * (b.maxY - b.minY));
  return overlap / Math.min(areaA, areaB);
}
