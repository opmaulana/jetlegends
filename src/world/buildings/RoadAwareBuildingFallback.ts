import type { GeoPoint, RoadGraphTile, RoadSegment } from "../roads";
import type { BuildingArchetype, SemanticBuilding } from "./BuildingGraph";

export interface RoadAwareFallbackContext {
  populationDensity: number;
  realBuildingCount: number;
  /** Mandatory combined water/slope/runway/airport/road-pavement mask. */
  placementAllowed(latitude: number, longitude: number): boolean;
  maximumBuildings?: number;
}

function hash(value: string): number {
  let result = 0x811c9dc5;
  for (const character of value) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 0x01000193);
  }
  return (result >>> 0) / 0xffffffff;
}

function archetypeFor(segment: RoadSegment): BuildingArchetype {
  if (segment.roadClass === "primary" || segment.roadClass === "secondary") {
    return hash(`${segment.id}:use`) < 0.55 ? "retail" : "mixed-use";
  }
  if (segment.roadClass === "service") return "warehouse";
  return "residential";
}

function rectangle(
  center: GeoPoint,
  heading: number,
  widthMeters: number,
  depthMeters: number
): GeoPoint[] {
  const cosLat = Math.max(0.1, Math.cos((center.latitude * Math.PI) / 180));
  const alongX = Math.cos(heading);
  const alongY = Math.sin(heading);
  const acrossX = -alongY;
  const acrossY = alongX;
  return [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
    [-1, -1]
  ].map(([a, b]) => ({
    longitude:
      center.longitude +
      (alongX * a * widthMeters * 0.5 + acrossX * b * depthMeters * 0.5) / (111_320 * cosLat),
    latitude:
      center.latitude + (alongY * a * widthMeters * 0.5 + acrossY * b * depthMeters * 0.5) / 110_540
  }));
}

/**
 * Deterministic last-resort frontage strips. It refuses to run through a tile
 * with real footprints and cannot run without the caller's combined exclusion
 * mask, so water/airport/slope safety is never guessed inside this heuristic.
 */
export function roadAwareFallbackBuildings(
  tile: RoadGraphTile,
  context: RoadAwareFallbackContext
): readonly SemanticBuilding[] {
  if (context.realBuildingCount > 0 || context.populationDensity < 25) return [];
  const maximum = context.maximumBuildings ?? 96;
  const buildings: SemanticBuilding[] = [];
  const allowedRoads = new Set([
    "primary",
    "secondary",
    "tertiary",
    "residential",
    "living_street",
    "unclassified",
    "service"
  ]);
  for (const segment of tile.segments) {
    if (!allowedRoads.has(segment.roadClass)) continue;
    for (let edge = 1; edge < segment.geometry.length && buildings.length < maximum; edge += 1) {
      const start = segment.geometry[edge - 1];
      const end = segment.geometry[edge];
      const cosLat = Math.cos(((start.latitude + end.latitude) * 0.5 * Math.PI) / 180);
      const dx = (end.longitude - start.longitude) * 111_320 * cosLat;
      const dy = (end.latitude - start.latitude) * 110_540;
      const length = Math.hypot(dx, dy);
      const heading = Math.atan2(dy, dx);
      const spacing =
        segment.roadClass === "residential" ? 32 : segment.roadClass === "service" ? 65 : 48;
      for (
        let distance = 60;
        distance < length - 60 && buildings.length < maximum;
        distance += spacing
      ) {
        const t = distance / length;
        for (const side of [-1, 1]) {
          if (buildings.length >= maximum) break;
          const seed = `${segment.id}:${edge}:${Math.round(distance)}:${side}`;
          if (hash(seed) > Math.min(0.92, Math.log1p(context.populationDensity) / 10)) continue;
          const setback =
            segment.roadClass === "primary" ? 28 : segment.roadClass === "service" ? 18 : 13;
          const center = {
            longitude:
              start.longitude +
              (end.longitude - start.longitude) * t +
              (-Math.sin(heading) * setback * side) / (111_320 * cosLat),
            latitude:
              start.latitude +
              (end.latitude - start.latitude) * t +
              (Math.cos(heading) * setback * side) / 110_540
          };
          if (!context.placementAllowed(center.latitude, center.longitude)) continue;
          const width = 10 + hash(`${seed}:width`) * (segment.roadClass === "service" ? 35 : 12);
          const depth = 9 + hash(`${seed}:depth`) * (segment.roadClass === "service" ? 24 : 10);
          const usage = archetypeFor(segment);
          const floors =
            usage === "residential"
              ? 1 + Math.floor(hash(`${seed}:floors`) * 4)
              : 1 + Math.floor(hash(`${seed}:floors`) * 3);
          buildings.push({
            id: `jl:fallback:${seed}`,
            footprint: {
              type: "Polygon",
              polygons: [{ outer: rectangle(center, heading, width, depth) }]
            },
            sources: [{ dataset: "Jet Legends road-aware synthetic fallback", confidence: 0.25 }],
            archetype: usage,
            numFloors: floors,
            semanticConfidence: 0.25,
            roof: { shape: usage === "warehouse" ? "flat" : "gabled", inferred: true }
          });
        }
      }
    }
  }
  return buildings;
}
