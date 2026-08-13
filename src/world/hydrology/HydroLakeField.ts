import { semanticTileKey, type SemanticTileAddress } from "../semantic";
import type { WaterStateSample } from "./WaterStateField";

export interface HydroLakeRingPoint {
  latitude: number;
  longitude: number;
}

export interface HydroLake {
  id: string;
  polygons: readonly {
    outer: readonly HydroLakeRingPoint[];
    holes?: readonly (readonly HydroLakeRingPoint[])[];
  }[];
  areaSquareKilometers?: number;
  elevationMeters?: number;
  averageDepthMeters?: number;
  volumeCubicKilometers?: number;
  shorelineKilometers?: number;
  name?: string;
  lakeTypeCode?: number;
  averageDischargeCubicMetersPerSecond?: number;
  reservoir?: boolean;
  /** Identifier in the independent Global Reservoir and Dam (GRanD) database. */
  grandDatabaseId?: number;
  residenceTimeDays?: number;
  watershedAreaSquareKilometers?: number;
  pourPoint?: { latitude: number; longitude: number };
  country?: string;
  continent?: string;
  polygonSource?: string;
  sourceRecordId: string;
}

export interface HydroLakeTile {
  address: SemanticTileAddress;
  lakes: readonly HydroLake[];
  source: "HydroLAKES" | "fixture";
  generatedAt: string;
}

/** Tile-resident real lake polygons with stable identity and no invented data. */
export class HydroLakeField {
  private readonly tiles = new Map<string, HydroLakeTile>();
  private readonly lakes = new Map<string, HydroLake>();
  private readonly owners = new Map<string, Set<string>>();

  install(tile: HydroLakeTile): void {
    const key = semanticTileKey(tile.address);
    this.remove(tile.address);
    this.tiles.set(key, tile);
    for (const lake of tile.lakes) {
      this.lakes.set(lake.id, lake);
      const owners = this.owners.get(lake.id) ?? new Set<string>();
      owners.add(key);
      this.owners.set(lake.id, owners);
    }
  }

  remove(address: SemanticTileAddress): void {
    const key = semanticTileKey(address);
    const tile = this.tiles.get(key);
    if (!tile) return;
    this.tiles.delete(key);
    for (const lake of tile.lakes) {
      const owners = this.owners.get(lake.id);
      owners?.delete(key);
      if (!owners?.size) {
        this.owners.delete(lake.id);
        this.lakes.delete(lake.id);
      }
    }
  }

  sampleAt(latitude: number, longitude: number): WaterStateSample | null {
    for (const lake of this.lakes.values()) {
      if (!lake.polygons.some((polygon) => containsPolygon(latitude, longitude, polygon))) continue;
      return {
        wet: true,
        kind: lake.reservoir ? "reservoir" : "lake",
        surfaceElevationMeters: lake.elevationMeters ?? 0,
        depthMeters: Math.max(0, lake.averageDepthMeters ?? 0),
        widthMeters: Math.max(0, Math.sqrt((lake.areaSquareKilometers ?? 0) * 1_000_000)),
        flowDirectionRadians: 0,
        flowSpeedMetersPerSecond: 0,
        persistence: 1,
        confidence: 0.96,
        source: "hydrolakes",
        waterIdentity: lake.id,
        lakeId: lake.id,
        saltFreshContext: "fresh"
      };
    }
    return null;
  }

  get residentTileCount(): number {
    return this.tiles.size;
  }

  get lakeCount(): number {
    return this.lakes.size;
  }
}

function containsPolygon(
  latitude: number,
  longitude: number,
  polygon: HydroLake["polygons"][number]
): boolean {
  if (!containsRing(latitude, longitude, polygon.outer)) return false;
  return !(polygon.holes ?? []).some((ring) => containsRing(latitude, longitude, ring));
}

function containsRing(
  latitude: number,
  longitude: number,
  ring: readonly HydroLakeRingPoint[]
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    const crosses =
      a.latitude > latitude !== b.latitude > latitude &&
      longitude <
        ((b.longitude - a.longitude) * (latitude - a.latitude)) / (b.latitude - a.latitude) +
          a.longitude;
    if (crosses) inside = !inside;
  }
  return inside;
}
