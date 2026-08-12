import { geodesicDistanceMeters, semanticTileKey, type SemanticTileAddress } from "../semantic";

export interface HydroNode {
  id: string;
  latitude: number;
  longitude: number;
  elevationMeters?: number;
}

export interface HydroReach {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  downstreamReachId?: string;
  coordinates: readonly { latitude: number; longitude: number }[];
  streamOrder?: number;
  dischargeCubicMetersPerSecond?: number;
  upstreamAreaSquareKilometers?: number;
  catchmentAreaSquareKilometers?: number;
  basinId?: number;
  distanceToOutletKilometers?: number;
  distanceToHeadwaterKilometers?: number;
  mainRiverId?: string;
  widthMeters?: number;
  sourceRecordId?: string;
}

export interface HydroGraphTile {
  address: SemanticTileAddress;
  nodes: readonly HydroNode[];
  reaches: readonly HydroReach[];
  source: "HydroRIVERS" | "Overture" | "fixture";
  generatedAt: string;
}

export interface HydroGraphSample {
  reach: HydroReach;
  distanceMeters: number;
  flowDirectionRadians: number;
}

/**
 * Compact, tile-resident river topology. Node/reach identity is global, so two
 * adjacent leaves reconnect simply by publishing the same boundary node id.
 */
export class HydroGraph {
  private readonly tiles = new Map<string, HydroGraphTile>();
  private readonly nodes = new Map<string, HydroNode>();
  private readonly reaches = new Map<string, HydroReach>();
  private readonly ownership = new Map<string, Set<string>>();

  install(tile: HydroGraphTile): void {
    const key = semanticTileKey(tile.address);
    this.remove(tile.address);
    this.tiles.set(key, tile);
    for (const node of tile.nodes) this.nodes.set(node.id, node);
    for (const reach of tile.reaches) {
      this.reaches.set(reach.id, reach);
      const owners = this.ownership.get(reach.id) ?? new Set<string>();
      owners.add(key);
      this.ownership.set(reach.id, owners);
    }
  }

  remove(address: SemanticTileAddress): void {
    const key = semanticTileKey(address);
    const tile = this.tiles.get(key);
    if (!tile) return;
    this.tiles.delete(key);
    for (const reach of tile.reaches) {
      const owners = this.ownership.get(reach.id);
      owners?.delete(key);
      if (!owners?.size) {
        this.ownership.delete(reach.id);
        this.reaches.delete(reach.id);
      }
    }
    const residentNodeIds = new Set(
      [...this.tiles.values()].flatMap((resident) => resident.nodes.map((node) => node.id))
    );
    for (const node of tile.nodes) if (!residentNodeIds.has(node.id)) this.nodes.delete(node.id);
  }

  nearest(latitude: number, longitude: number, radiusMeters = 2_000): HydroGraphSample | null {
    let result: HydroGraphSample | null = null;
    for (const reach of this.reaches.values()) {
      const coordinates = reach.coordinates;
      for (let index = 1; index < coordinates.length; index += 1) {
        const start = coordinates[index - 1];
        const end = coordinates[index];
        const sample = nearestPointOnLocalSegment(latitude, longitude, start, end);
        if (
          sample.distanceMeters > radiusMeters ||
          (result && sample.distanceMeters >= result.distanceMeters)
        ) {
          continue;
        }
        result = { reach, ...sample };
      }
    }
    return result;
  }

  get residentTileCount(): number {
    return this.tiles.size;
  }

  get reachCount(): number {
    return this.reaches.size;
  }

  clear(): void {
    this.tiles.clear();
    this.nodes.clear();
    this.reaches.clear();
    this.ownership.clear();
  }
}

function nearestPointOnLocalSegment(
  latitude: number,
  longitude: number,
  start: { latitude: number; longitude: number },
  end: { latitude: number; longitude: number }
): { distanceMeters: number; flowDirectionRadians: number } {
  const radians = Math.PI / 180;
  const metersPerLatitude = 111_132;
  const metersPerLongitude = 111_320 * Math.max(0.01, Math.cos(latitude * radians));
  const wrap = (value: number) => ((value + 540) % 360) - 180;
  const ax = wrap(start.longitude - longitude) * metersPerLongitude;
  const ay = (start.latitude - latitude) * metersPerLatitude;
  const bx = wrap(end.longitude - longitude) * metersPerLongitude;
  const by = (end.latitude - latitude) * metersPerLatitude;
  const dx = bx - ax;
  const dy = by - ay;
  const denominator = dx * dx + dy * dy;
  const t = denominator > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / denominator)) : 0;
  const nearestLatitude = start.latitude + (end.latitude - start.latitude) * t;
  const nearestLongitude = start.longitude + wrap(end.longitude - start.longitude) * t;
  return {
    distanceMeters: geodesicDistanceMeters(latitude, longitude, nearestLatitude, nearestLongitude),
    flowDirectionRadians: Math.atan2(dx, dy)
  };
}
