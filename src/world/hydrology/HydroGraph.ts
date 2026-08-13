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
  lengthKilometers?: number;
  endorheic?: boolean;
  flowOrder?: number;
  classOrder?: number;
  widthMeters?: number;
  sourceRecordId?: string;
  sourceConfidence?: number;
}

export interface HydroBasin {
  id: number;
  residentReachCount: number;
  totalLengthKilometers: number;
  maximumStreamOrder: number;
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
  private static readonly SPATIAL_CELL_DEGREES = 0.25;
  private readonly tiles = new Map<string, HydroGraphTile>();
  private readonly nodes = new Map<string, HydroNode>();
  private readonly reaches = new Map<string, HydroReach>();
  private readonly ownership = new Map<string, Set<string>>();
  private readonly spatial = new Map<string, Set<string>>();
  private readonly reachCells = new Map<string, Set<string>>();
  private readonly upstream = new Map<string, Set<string>>();
  private revisionValue = 0;

  install(tile: HydroGraphTile): void {
    const key = semanticTileKey(tile.address);
    this.remove(tile.address);
    this.tiles.set(key, tile);
    for (const node of tile.nodes) this.nodes.set(node.id, node);
    for (const reach of tile.reaches) {
      const alreadyResident = this.reaches.has(reach.id);
      this.reaches.set(reach.id, reach);
      const owners = this.ownership.get(reach.id) ?? new Set<string>();
      owners.add(key);
      this.ownership.set(reach.id, owners);
      if (!alreadyResident) this.indexReach(reach);
    }
    this.revisionValue += 1;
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
        this.unindexReach(reach);
      }
    }
    const residentNodeIds = new Set(
      [...this.tiles.values()].flatMap((resident) => resident.nodes.map((node) => node.id))
    );
    for (const node of tile.nodes) if (!residentNodeIds.has(node.id)) this.nodes.delete(node.id);
    this.revisionValue += 1;
  }

  nearest(latitude: number, longitude: number, radiusMeters = 2_000): HydroGraphSample | null {
    let result: HydroGraphSample | null = null;
    const candidates = this.candidates(latitude, longitude, radiusMeters);
    for (const reach of candidates) {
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

  get revision(): number {
    return this.revisionValue;
  }

  values(): IterableIterator<HydroReach> {
    return this.reaches.values();
  }

  reach(id: string): HydroReach | undefined {
    return this.reaches.get(id);
  }

  downstreamOf(id: string): HydroReach | undefined {
    const downstream = this.reaches.get(id)?.downstreamReachId;
    return downstream ? this.reaches.get(downstream) : undefined;
  }

  upstreamOf(id: string): readonly HydroReach[] {
    return [...(this.upstream.get(id) ?? [])]
      .map((reachId) => this.reaches.get(reachId))
      .filter((reach): reach is HydroReach => reach !== undefined);
  }

  basins(): readonly HydroBasin[] {
    const basins = new Map<number, HydroBasin>();
    for (const reach of this.reaches.values()) {
      if (reach.basinId == null) continue;
      const basin = basins.get(reach.basinId) ?? {
        id: reach.basinId,
        residentReachCount: 0,
        totalLengthKilometers: 0,
        maximumStreamOrder: 0
      };
      basin.residentReachCount += 1;
      basin.totalLengthKilometers += reach.lengthKilometers ?? 0;
      basin.maximumStreamOrder = Math.max(basin.maximumStreamOrder, reach.streamOrder ?? 0);
      basins.set(reach.basinId, basin);
    }
    return [...basins.values()];
  }

  clear(): void {
    this.tiles.clear();
    this.nodes.clear();
    this.reaches.clear();
    this.ownership.clear();
    this.spatial.clear();
    this.reachCells.clear();
    this.upstream.clear();
    this.revisionValue += 1;
  }

  private indexReach(reach: HydroReach): void {
    const cells = new Set<string>();
    for (let index = 1; index < reach.coordinates.length; index += 1) {
      const a = reach.coordinates[index - 1];
      const b = reach.coordinates[index];
      const minX = Math.floor(Math.min(a.longitude, b.longitude) / HydroGraph.SPATIAL_CELL_DEGREES);
      const maxX = Math.floor(Math.max(a.longitude, b.longitude) / HydroGraph.SPATIAL_CELL_DEGREES);
      const minY = Math.floor(Math.min(a.latitude, b.latitude) / HydroGraph.SPATIAL_CELL_DEGREES);
      const maxY = Math.floor(Math.max(a.latitude, b.latitude) / HydroGraph.SPATIAL_CELL_DEGREES);
      for (let x = minX; x <= maxX; x += 1)
        for (let y = minY; y <= maxY; y += 1) cells.add(`${x}:${y}`);
    }
    for (const cell of cells) {
      const ids = this.spatial.get(cell) ?? new Set<string>();
      ids.add(reach.id);
      this.spatial.set(cell, ids);
    }
    this.reachCells.set(reach.id, cells);
    if (reach.downstreamReachId) {
      const upstream = this.upstream.get(reach.downstreamReachId) ?? new Set<string>();
      upstream.add(reach.id);
      this.upstream.set(reach.downstreamReachId, upstream);
    }
  }

  private unindexReach(reach: HydroReach): void {
    for (const cell of this.reachCells.get(reach.id) ?? []) {
      const ids = this.spatial.get(cell);
      ids?.delete(reach.id);
      if (!ids?.size) this.spatial.delete(cell);
    }
    this.reachCells.delete(reach.id);
    if (reach.downstreamReachId) {
      const upstream = this.upstream.get(reach.downstreamReachId);
      upstream?.delete(reach.id);
      if (!upstream?.size) this.upstream.delete(reach.downstreamReachId);
    }
  }

  private candidates(latitude: number, longitude: number, radiusMeters: number): HydroReach[] {
    const latitudeRadius = radiusMeters / 111_132;
    const longitudeRadius = radiusMeters / (111_320 * Math.max(0.05, Math.cos(latitude * Math.PI / 180)));
    const minX = Math.floor((longitude - longitudeRadius) / HydroGraph.SPATIAL_CELL_DEGREES);
    const maxX = Math.floor((longitude + longitudeRadius) / HydroGraph.SPATIAL_CELL_DEGREES);
    const minY = Math.floor((latitude - latitudeRadius) / HydroGraph.SPATIAL_CELL_DEGREES);
    const maxY = Math.floor((latitude + latitudeRadius) / HydroGraph.SPATIAL_CELL_DEGREES);
    const ids = new Set<string>();
    for (let x = minX; x <= maxX; x += 1)
      for (let y = minY; y <= maxY; y += 1)
        for (const id of this.spatial.get(`${x}:${y}`) ?? []) ids.add(id);
    return [...ids]
      .map((id) => this.reaches.get(id))
      .filter((reach): reach is HydroReach => reach !== undefined);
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
