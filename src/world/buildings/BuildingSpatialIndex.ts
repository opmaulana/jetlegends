import type { BuildingGraphMutation, SemanticBuilding } from "./BuildingGraph";

/**
 * Persistent spatial index over authoritative resident buildings.
 *
 * Previously both bins were cleared and rebuilt from every resident building
 * whenever a single tile activated or deactivated: a dense-London capture
 * measured ~195,000 buildings scanned to produce ~103 generated candidates,
 * ~1,900:1, owning 18 of 52 frames over 100 ms.
 *
 * The index is now maintained from tile lifecycle deltas, so a tile change
 * costs that tile's own population. A full rebuild remains available for cold
 * start and integrity checking, but is not on the moving-flight path.
 *
 * Both cell rules are preserved exactly as they were, because the generated
 * output must not change: this is a search-architecture optimization only.
 */

/** Coarse locality cell, keyed by the building's first footprint point. */
export function spatialCellKey(building: SemanticBuilding): string | undefined {
  const point = building.footprint.polygons[0]?.outer[0];
  if (!point) return undefined;
  return `${Math.floor(point.longitude * 100)}:${Math.floor(point.latitude * 100)}`;
}

export const OBSTACLE_CELL_DEGREES = 0.002;

/** Every obstacle cell the building's full footprint extent intersects. */
export function obstacleCellsFor(building: SemanticBuilding): string[] {
  let minLongitude = Infinity;
  let minLatitude = Infinity;
  let maxLongitude = -Infinity;
  let maxLatitude = -Infinity;
  for (const polygon of building.footprint.polygons) {
    for (const vertex of polygon.outer) {
      if (vertex.longitude < minLongitude) minLongitude = vertex.longitude;
      if (vertex.longitude > maxLongitude) maxLongitude = vertex.longitude;
      if (vertex.latitude < minLatitude) minLatitude = vertex.latitude;
      if (vertex.latitude > maxLatitude) maxLatitude = vertex.latitude;
    }
  }
  if (minLongitude === Infinity) return [];
  return obstacleCellKeys(minLongitude, minLatitude, maxLongitude, maxLatitude);
}

export function obstacleCellKeys(
  minLongitude: number,
  minLatitude: number,
  maxLongitude: number,
  maxLatitude: number
): string[] {
  const keys: string[] = [];
  const minX = Math.floor(minLongitude / OBSTACLE_CELL_DEGREES);
  const maxX = Math.floor(maxLongitude / OBSTACLE_CELL_DEGREES);
  const minY = Math.floor(minLatitude / OBSTACLE_CELL_DEGREES);
  const maxY = Math.floor(maxLatitude / OBSTACLE_CELL_DEGREES);
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) keys.push(`${x}:${y}`);
  }
  return keys;
}

export interface BuildingSpatialIndexStats {
  fullRebuilds: number;
  fullRebuildBuildingsScanned: number;
  tileAdds: number;
  tileRemoves: number;
  buildingsAdded: number;
  buildingsRemoved: number;
  binsTouchedAdd: number;
  binsTouchedRemove: number;
  maintenanceMs: number;
}

/**
 * Diagnostic arm switch for the counterbalanced A/B only.
 *
 * When enabled, every tile lifecycle event triggers a full rescan of the entire
 * resident population, reproducing the pre-optimization behaviour so the two
 * implementations can be measured in interleaved cell positions. Forced off
 * outside DEV so the defect cannot be restored in a shipped build.
 */
export const buildingIndexFullRescanArm = { enabled: false };

export function readBuildingIndexArmFromStorage(): void {
  if (!import.meta.env.DEV) {
    buildingIndexFullRescanArm.enabled = false;
    return;
  }
  try {
    const flag = globalThis.localStorage?.getItem("jla.buildingIndexArm");
    buildingIndexFullRescanArm.enabled = flag === "rescan";
  } catch {
    buildingIndexFullRescanArm.enabled = false;
  }
}

export class BuildingSpatialIndex {
  private readonly locality = new Map<string, Set<SemanticBuilding>>();
  private readonly obstacles = new Map<string, Set<SemanticBuilding>>();
  /** Reverse ownership, so removing one tile never searches every bin. */
  private readonly membership = new Map<string, SemanticBuilding[]>();
  /** Mirrors BuildingGraph's authoritative Map<id, building>. */
  private readonly authoritative = new Map<string, SemanticBuilding>();
  readonly stats: BuildingSpatialIndexStats = {
    fullRebuilds: 0,
    fullRebuildBuildingsScanned: 0,
    tileAdds: 0,
    tileRemoves: 0,
    buildingsAdded: 0,
    buildingsRemoved: 0,
    binsTouchedAdd: 0,
    binsTouchedRemove: 0,
    maintenanceMs: 0
  };

  get indexedTileCount(): number {
    return this.membership.size;
  }

  /** Distinct buildings currently indexed, for integrity assertions. */
  get indexedBuildingCount(): number {
    const seen = new Set<SemanticBuilding>();
    for (const bucket of this.locality.values()) for (const b of bucket) seen.add(b);
    return seen.size;
  }

  private add(building: SemanticBuilding): number {
    let bins = 0;
    const cell = spatialCellKey(building);
    if (cell) {
      const bucket = this.locality.get(cell);
      if (bucket) bucket.add(building);
      else this.locality.set(cell, new Set([building]));
      bins += 1;
    }
    for (const key of obstacleCellsFor(building)) {
      const bucket = this.obstacles.get(key);
      if (bucket) bucket.add(building);
      else this.obstacles.set(key, new Set([building]));
      bins += 1;
    }
    return bins;
  }

  private remove(building: SemanticBuilding): number {
    let bins = 0;
    const cell = spatialCellKey(building);
    if (cell) {
      const bucket = this.locality.get(cell);
      if (bucket) {
        bucket.delete(building);
        if (bucket.size === 0) this.locality.delete(cell);
        bins += 1;
      }
    }
    for (const key of obstacleCellsFor(building)) {
      const bucket = this.obstacles.get(key);
      if (bucket) {
        bucket.delete(building);
        if (bucket.size === 0) this.obstacles.delete(key);
        bins += 1;
      }
    }
    return bins;
  }

  /**
   * Apply one authoritative graph mutation, in order.
   *
   * This is the only production path. Feeding the index from tile feature lists
   * instead let it hold 2,109 duplicate-id objects and 173 buildings the graph
   * had rejected, inflating the population the generator counts by ~0.9%.
   */
  applyMutation(mutation: BuildingGraphMutation): void {
    const startedAt = performance.now();
    let bins = 0;
    let added = 0;
    let removed = 0;
    for (const op of mutation.ops) {
      if (op.kind === "add") {
        const previous = this.authoritative.get(op.building.id);
        if (previous && previous !== op.building) {
          bins += this.remove(previous);
          removed += 1;
        }
        this.authoritative.set(op.building.id, op.building);
        bins += this.add(op.building);
        added += 1;
      } else {
        const current = this.authoritative.get(op.building.id);
        // Only release what the index actually holds for this id.
        if (current === op.building) {
          this.authoritative.delete(op.building.id);
          bins += this.remove(op.building);
          removed += 1;
        }
      }
    }
    this.stats.buildingsAdded += added;
    this.stats.buildingsRemoved += removed;
    this.stats.binsTouchedAdd += bins;
    this.stats.maintenanceMs += performance.now() - startedAt;
    // Legacy arm: reproduce the historical cost of rescanning the whole
    // authoritative population on every lifecycle event. It rebuilds from the
    // same id map the index mirrors, so arm A and arm B index an identical
    // population and only the maintenance strategy differs.
    if (buildingIndexFullRescanArm.enabled) this.rescanAuthoritative();
  }

  /** Full rebuild of every bin from the authoritative population. */
  private rescanAuthoritative(): void {
    const startedAt = performance.now();
    this.locality.clear();
    this.obstacles.clear();
    let scanned = 0;
    for (const building of this.authoritative.values()) {
      scanned += 1;
      this.add(building);
    }
    this.stats.fullRebuilds += 1;
    this.stats.fullRebuildBuildingsScanned += scanned;
    this.stats.maintenanceMs += performance.now() - startedAt;
  }

  /** Authoritative ids the index currently mirrors, for the parity probe. */
  authoritativeIds(): Set<string> {
    return new Set(this.authoritative.keys());
  }

  authoritativeObject(id: string): SemanticBuilding | undefined {
    return this.authoritative.get(id);
  }

  get authoritativeCount(): number {
    return this.authoritative.size;
  }

  /**
   * Index one authoritative tile. A repeated activation of the same key first
   * releases the previous membership, so the index cannot drift or double-count
   * when a tile is re-activated.
   */
  addTile(tileKey: string, buildings: readonly SemanticBuilding[]): void {
    const startedAt = performance.now();
    if (this.membership.has(tileKey)) this.removeTile(tileKey);
    let bins = 0;
    const owned = [...buildings];
    for (const building of owned) bins += this.add(building);
    this.membership.set(tileKey, owned);
    this.stats.tileAdds += 1;
    this.stats.buildingsAdded += owned.length;
    this.stats.binsTouchedAdd += bins;
    this.stats.maintenanceMs += performance.now() - startedAt;
  }

  removeTile(tileKey: string): void {
    const owned = this.membership.get(tileKey);
    if (!owned) return;
    const startedAt = performance.now();
    let bins = 0;
    for (const building of owned) bins += this.remove(building);
    this.membership.delete(tileKey);
    this.stats.tileRemoves += 1;
    this.stats.buildingsRemoved += owned.length;
    this.stats.binsTouchedRemove += bins;
    this.stats.maintenanceMs += performance.now() - startedAt;
  }

  /** Cold start / integrity recovery. Not on the moving-flight path. */
  rebuildFrom(tiles: Iterable<readonly [string, readonly SemanticBuilding[]]>): void {
    const startedAt = performance.now();
    this.locality.clear();
    this.obstacles.clear();
    this.membership.clear();
    let scanned = 0;
    for (const [tileKey, buildings] of tiles) {
      const owned = [...buildings];
      for (const building of owned) {
        scanned += 1;
        this.add(building);
      }
      this.membership.set(tileKey, owned);
    }
    this.stats.fullRebuilds += 1;
    this.stats.fullRebuildBuildingsScanned += scanned;
    this.stats.maintenanceMs += performance.now() - startedAt;
  }

  localityBucket(cell: string): Iterable<SemanticBuilding> {
    return this.locality.get(cell) ?? [];
  }

  /** Population of one coarse cell without materializing its contents. */
  localityBucketSize(cell: string): number {
    return this.locality.get(cell)?.size ?? 0;
  }

  /**
   * True when no authoritative building occupies more than one coarse cell.
   *
   * The interior-cell aggregation counts bucket cardinalities directly, which
   * is only equivalent to the de-duplicated object query if this holds.
   * DEV/test assertion, not a production path.
   */
  eachBuildingInExactlyOneLocalityCell(): boolean {
    const seen = new Set<SemanticBuilding>();
    for (const bucket of this.locality.values()) {
      for (const building of bucket) {
        if (seen.has(building)) return false;
        seen.add(building);
      }
    }
    return true;
  }

  obstacleBucket(cell: string): Iterable<SemanticBuilding> | undefined {
    return this.obstacles.get(cell);
  }

  /** Current tile→buildings ownership, for integrity checks and the A/B arm. */
  snapshotMembership(): [string, SemanticBuilding[]][] {
    return [...this.membership.entries()].map(([key, list]) => [key, [...list]]);
  }

  clear(): void {
    this.locality.clear();
    this.obstacles.clear();
    this.membership.clear();
    this.authoritative.clear();
  }
}
