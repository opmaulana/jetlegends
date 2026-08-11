import type { SemanticBuilding } from "../buildings";

export interface CityLightCluster {
  longitude: number;
  latitude: number;
  intensity: number;
  buildingCount: number;
  stableSeed: number;
}

function hash(value: string): number {
  let result = 0;
  for (const character of value) result = (Math.imul(31, result) + character.charCodeAt(0)) | 0;
  return (result >>> 0) / 0xffffffff;
}

/** One cluster per activation-time grid cell, never one dynamic light per building. */
export function clusterBuildings(
  buildings: readonly SemanticBuilding[],
  cellDegrees = 0.02
): readonly CityLightCluster[] {
  const cells = new Map<
    string,
    { longitude: number; latitude: number; count: number; ids: string[] }
  >();
  for (const building of buildings) {
    const points = building.footprint.polygons.flatMap((polygon) => polygon.outer.slice(0, -1));
    if (points.length === 0) continue;
    const longitude = points.reduce((sum, point) => sum + point.longitude, 0) / points.length;
    const latitude = points.reduce((sum, point) => sum + point.latitude, 0) / points.length;
    const key = `${Math.floor(longitude / cellDegrees)}:${Math.floor(latitude / cellDegrees)}`;
    const cell = cells.get(key) ?? { longitude: 0, latitude: 0, count: 0, ids: [] };
    cell.longitude += longitude;
    cell.latitude += latitude;
    cell.count += 1;
    cell.ids.push(building.id);
    cells.set(key, cell);
  }
  return [...cells.entries()].map(([key, cell]) => ({
    longitude: cell.longitude / cell.count,
    latitude: cell.latitude / cell.count,
    intensity: Math.min(1, Math.log1p(cell.count) / Math.log(81)),
    buildingCount: cell.count,
    stableSeed: hash(`${key}:${cell.ids.sort().join(",")}`)
  }));
}
