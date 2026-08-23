/**
 * Exact dependency-scoped invalidation for road-aware generated buildings.
 *
 * The production path used to mark a single global `generatedRefreshDirty` flag
 * and then re-enqueue **every** active road feature key, so one building tile
 * landing anywhere re-evaluated the whole resident world. This module replaces
 * that wave with per-region dependency tracking whose invalidation set is
 * derived from the generator's real inputs.
 *
 * Exactness argument for `refreshGeneratedBuildings(key)` — the complete input
 * set, traced from `roadAwareFallbackBuildings`:
 *
 *  - `tile` (`roadFeatures.get(key)`): segment ids, classes, flags, geometry and
 *    widths. Also the sole input to `footprintClearsRoadGraph`, which iterates
 *    `tile.segments` only. Road influence is therefore strictly intra-region;
 *    there is no cross-tile road clearance term to model.
 *  - `realBuildingCount`: `countBuildingsForBounds(bounds)`, which reads the
 *    *locality* bins over the region's bounds expanded by one cell. Drives the
 *    `maximumBuildings` tier.
 *  - obstacle geometry: `queryRealBuildings(candidateBounds)`, which reads the
 *    *obstacle* bins and admits anything passing
 *    `buildingIntersectsBounds(building, bounds)`. Drives overlap rejection.
 *  - `populationDensity`: derived from the *global* `graph.buildingCount` and
 *    the region's own segment count.
 *  - `placementAllowed`: the constant `() => true` at the call site.
 *
 * The two building bins have deliberately different reach, and invalidation has
 * to respect the wider of them:
 *
 *  - `spatialCellKey` buckets a building by its **first footprint vertex** into
 *    0.01-degree locality cells;
 *  - `obstacleCellsFor` buckets it into **every 0.002-degree cell its full
 *    footprint extent covers**.
 *
 * So a building large enough to span cells can reach a region through the
 * obstacle path while its first vertex lies outside that region's locality
 * envelope. Invalidating on the footprint bounding box covers both paths,
 * because every vertex is inside the bbox by construction.
 *
 * The global density term is handled without a global revision: the density
 * function saturates, so a change in `buildingCount` only matters when it moves
 * the value across a regime boundary. See `densityRegime`.
 */

/** Building spatial-index cell size, in degrees. Mirrors the `* 100` floor. */
const BUILDING_CELL_DEGREES = 0.01;

/**
 * Coarse bucket used to find candidate regions for a mutated cell without
 * scanning every active region. Purely an acceleration structure: membership is
 * always confirmed against the region's exact envelope.
 */
const COARSE_CELL_DEGREES = 0.1;

/** `totalReal * 1.5` reaches the 25_000 clamp here. */
export const DENSITY_SATURATION_COUNT = Math.ceil(25_000 / 1.5);

/** Below this the generator takes the road-supported branch instead. */
export const DENSITY_REAL_COUNT_FLOOR = 25;

export type GeneratedDirtyReason =
  | "FIRST_ACTIVATION"
  | "SEMANTIC_REACTIVATION"
  | "ROAD_SOURCE_CHANGED"
  | "BUILDING_LOCAL_DEPENDENCY_CHANGED"
  | "POPULATION_DENSITY_CHANGED"
  | "CONFIG_CHANGED"
  | "FORCED_GLOBAL_REFERENCE";

export interface GeoBounds {
  readonly minLongitude: number;
  readonly minLatitude: number;
  readonly maxLongitude: number;
  readonly maxLatitude: number;
}

/** The inclusive building-cell rectangle a region's local query actually reads. */
export interface CellEnvelope {
  readonly minCellX: number;
  readonly minCellY: number;
  readonly maxCellX: number;
  readonly maxCellY: number;
}

/**
 * Reproduces the loop bounds of `localBuildingsForBounds`, including its
 * one-cell guard ring on every side.
 */
export function cellEnvelopeForBounds(bounds: GeoBounds): CellEnvelope {
  return {
    minCellX: Math.floor(bounds.minLongitude * 100) - 1,
    maxCellX: Math.floor(bounds.maxLongitude * 100) + 1,
    minCellY: Math.floor(bounds.minLatitude * 100) - 1,
    maxCellY: Math.floor(bounds.maxLatitude * 100) + 1
  };
}

/** The building-index cell key for a point, matching `rebuildBuildingSpatialIndex`. */
export function buildingCellKey(longitude: number, latitude: number): string {
  return `${Math.floor(longitude * 100)}:${Math.floor(latitude * 100)}`;
}

export function cellContainsPoint(envelope: CellEnvelope, longitude: number, latitude: number) {
  const x = Math.floor(longitude * 100);
  const y = Math.floor(latitude * 100);
  return (
    x >= envelope.minCellX &&
    x <= envelope.maxCellX &&
    y >= envelope.minCellY &&
    y <= envelope.maxCellY
  );
}

/**
 * The generator's density term as a function of the global authoritative count
 * and the region's own segment count. Kept byte-identical to the call site in
 * `SemanticCivilizationSystem.refreshGeneratedBuildings` — this is a mirror, not
 * a reinterpretation, and the two must be changed together.
 */
export function populationDensityFor(totalRealBuildings: number, roadSegmentCount: number): number {
  const roadSupportedPopulation =
    roadSegmentCount >= 180 ? Math.min(10_000, roadSegmentCount * 12) : 0;
  return totalRealBuildings < DENSITY_REAL_COUNT_FLOOR
    ? roadSupportedPopulation
    : Math.min(25_000, totalRealBuildings * 1.5);
}

/**
 * Classifies a global building count into the regime that decides whether a
 * change to it can alter *any* region's density.
 *
 *  - `saturated`: `>= DENSITY_SATURATION_COUNT`, density is pinned at 25_000.
 *  - `road-supported`: `< 25`, density ignores the global count entirely.
 *  - `proportional`: in between, density tracks the count and must invalidate.
 *
 * Two counts in the same non-proportional regime yield identical density for
 * every region, so no invalidation is required. This is what keeps a dense
 * route free of global waves without any density heuristic.
 */
export function densityRegime(
  totalRealBuildings: number
): "road-supported" | "proportional" | "saturated" {
  if (totalRealBuildings < DENSITY_REAL_COUNT_FLOOR) return "road-supported";
  if (totalRealBuildings >= DENSITY_SATURATION_COUNT) return "saturated";
  return "proportional";
}

/**
 * True when moving the global count from `previous` to `next` cannot change the
 * density seen by any region, so no region needs invalidating for it.
 */
export function densityChangeIsInert(previous: number, next: number): boolean {
  if (previous === next) return true;
  const before = densityRegime(previous);
  return before === densityRegime(next) && before !== "proportional";
}

export interface GeneratedRegionRegistration {
  readonly key: string;
  readonly bounds: GeoBounds;
  /** `tile.segments.length`, the region's own contribution to density. */
  readonly roadSegmentCount: number;
  /** Changes whenever the region's road tile is replaced with different geometry. */
  readonly roadRevision: number;
}

interface RegionRecord {
  readonly key: string;
  envelope: CellEnvelope;
  roadSegmentCount: number;
  roadRevision: number;
  coarseCells: string[];
  /** Bumped on every invalidation; used to detect mutation during evaluation. */
  dirtyEpoch: number;
  dirty: boolean;
  dirtyReason?: GeneratedDirtyReason;
  dirtiedAtMs: number;
  /** Density the stored result was produced under. */
  resultDensity: number;
  hasResult: boolean;
}

export interface GeneratedSchedulerTelemetry {
  activeRegions: number;
  dirtyRegions: number;
  queueDepth: number;
  dependencySubscriptions: number;
  localInvalidationEvents: number;
  keysDirtied: number;
  certificateHits: number;
  resultCacheHits: number;
  exactRecomputes: number;
  staleEvaluationRetries: number;
  globalInvalidations: number;
  reasonCounts: Record<GeneratedDirtyReason, number>;
}

function emptyReasonCounts(): Record<GeneratedDirtyReason, number> {
  return {
    FIRST_ACTIVATION: 0,
    SEMANTIC_REACTIVATION: 0,
    ROAD_SOURCE_CHANGED: 0,
    BUILDING_LOCAL_DEPENDENCY_CHANGED: 0,
    POPULATION_DENSITY_CHANGED: 0,
    CONFIG_CHANGED: 0,
    FORCED_GLOBAL_REFERENCE: 0
  };
}

/**
 * Tracks which generated regions can be affected by which authoritative
 * mutations, and maintains the deduplicated dirty queue that replaces the old
 * all-active-keys refresh wave.
 *
 * Correctness rule: the scheduler may over-approximate (dirty a region whose
 * output would not actually change) but must never under-approximate. Every
 * widening below is deliberate and noted.
 */
export class GeneratedRegionScheduler {
  private readonly regions = new Map<string, RegionRecord>();
  /** Coarse bucket -> region keys whose envelope overlaps that bucket. */
  private readonly coarseIndex = new Map<string, Set<string>>();
  /** Insertion-ordered pending set; a key appears at most once. */
  private readonly queue = new Set<string>();
  private lastGlobalBuildingCount = 0;
  private configRevision = 0;

  private readonly counters = {
    localInvalidationEvents: 0,
    keysDirtied: 0,
    certificateHits: 0,
    resultCacheHits: 0,
    exactRecomputes: 0,
    staleEvaluationRetries: 0,
    globalInvalidations: 0
  };
  private readonly reasonCounts = emptyReasonCounts();

  get activeRegionCount(): number {
    return this.regions.size;
  }

  get queueDepth(): number {
    return this.queue.size;
  }

  get dirtyKeys(): readonly string[] {
    return [...this.queue];
  }

  hasRegion(key: string): boolean {
    return this.regions.has(key);
  }

  /**
   * Registers or updates a region. A brand new region is dirtied as
   * `FIRST_ACTIVATION`; an existing one is dirtied only if its road geometry
   * actually changed, so re-activation of identical geometry is free.
   */
  activateRegion(registration: GeneratedRegionRegistration, nowMs = 0): void {
    const existing = this.regions.get(registration.key);
    const envelope = cellEnvelopeForBounds(registration.bounds);
    if (!existing) {
      const record: RegionRecord = {
        key: registration.key,
        envelope,
        roadSegmentCount: registration.roadSegmentCount,
        roadRevision: registration.roadRevision,
        coarseCells: [],
        dirtyEpoch: 0,
        dirty: false,
        dirtiedAtMs: nowMs,
        resultDensity: Number.NaN,
        hasResult: false
      };
      this.regions.set(registration.key, record);
      this.indexRegion(record);
      this.markDirty(record, "FIRST_ACTIVATION", nowMs);
      return;
    }
    const geometryChanged =
      existing.roadRevision !== registration.roadRevision ||
      existing.roadSegmentCount !== registration.roadSegmentCount ||
      !sameEnvelope(existing.envelope, envelope);
    if (!geometryChanged) return;
    this.unindexRegion(existing);
    existing.envelope = envelope;
    existing.roadSegmentCount = registration.roadSegmentCount;
    existing.roadRevision = registration.roadRevision;
    this.indexRegion(existing);
    // Road geometry feeds candidate placement *and* clearance, so the cached
    // result cannot survive it.
    existing.hasResult = false;
    this.markDirty(existing, "ROAD_SOURCE_CHANGED", nowMs);
  }

  /** Drops a region and every trace of it: subscriptions, queue entry, cache. */
  deactivateRegion(key: string): void {
    const record = this.regions.get(key);
    if (!record) return;
    this.unindexRegion(record);
    this.regions.delete(key);
    this.queue.delete(key);
  }

  /**
   * Invalidates every region whose generated output could depend on a building
   * occupying `extent` (the building's full footprint bounding box).
   *
   * The bounding box is required rather than a single point because the two
   * production bucketings have different reach:
   *
   *  - the *locality* bin keys on the first footprint vertex only, and feeds
   *    `countBuildingsForBounds` -> `maximumBuildings`;
   *  - the *obstacle* bin keys on every cell the full footprint extent covers,
   *    and feeds overlap rejection, admitted whenever any vertex falls inside
   *    the region's road bounds.
   *
   * A large building can therefore influence a region through the second path
   * while its first vertex sits well outside that region's cell envelope. Every
   * vertex lies inside the footprint bbox by construction, so testing the bbox
   * against the envelope covers both paths with no false negatives.
   */
  invalidateBuildingExtent(extent: GeoBounds, nowMs = 0): number {
    this.counters.localInvalidationEvents += 1;
    const target = cellRangeForExtent(extent);
    let dirtied = 0;
    const visited = new Set<string>();
    for (const cell of coarseCellsForExtent(extent)) {
      const candidates = this.coarseIndex.get(cell);
      if (!candidates) continue;
      for (const key of candidates) {
        if (visited.has(key)) continue;
        visited.add(key);
        const record = this.regions.get(key);
        if (!record) continue;
        if (!cellRangesOverlap(record.envelope, target)) continue;
        if (this.markDirty(record, "BUILDING_LOCAL_DEPENDENCY_CHANGED", nowMs)) dirtied += 1;
      }
    }
    return dirtied;
  }

  /** Convenience wrapper for a point-like mutation. */
  invalidateBuildingAt(longitude: number, latitude: number, nowMs = 0): number {
    return this.invalidateBuildingExtent(
      {
        minLongitude: longitude,
        maxLongitude: longitude,
        minLatitude: latitude,
        maxLatitude: latitude
      },
      nowMs
    );
  }

  /**
   * Applies the global authoritative count. Returns the number of regions
   * dirtied — zero whenever the change cannot move any region's density, which
   * is the common case on a dense route.
   */
  applyGlobalBuildingCount(totalRealBuildings: number, nowMs = 0): number {
    const previous = this.lastGlobalBuildingCount;
    this.lastGlobalBuildingCount = totalRealBuildings;
    if (densityChangeIsInert(previous, totalRealBuildings)) return 0;
    let dirtied = 0;
    for (const record of this.regions.values()) {
      // Only regions whose own density value actually moves are invalidated.
      const before = populationDensityFor(previous, record.roadSegmentCount);
      const after = populationDensityFor(totalRealBuildings, record.roadSegmentCount);
      if (before === after) continue;
      if (this.markDirty(record, "POPULATION_DENSITY_CHANGED", nowMs)) dirtied += 1;
    }
    if (dirtied > 0) this.counters.globalInvalidations += 1;
    return dirtied;
  }

  /**
   * Explicit, labelled global invalidation for generator/config/seed changes.
   * This is the only sanctioned whole-world wave.
   */
  invalidateForConfigChange(nowMs = 0): number {
    this.configRevision += 1;
    let dirtied = 0;
    for (const record of this.regions.values()) {
      record.hasResult = false;
      if (this.markDirty(record, "CONFIG_CHANGED", nowMs)) dirtied += 1;
    }
    if (dirtied > 0) this.counters.globalInvalidations += 1;
    return dirtied;
  }

  /** DEV oracle support: force every active region to recompute. */
  invalidateAllForReference(nowMs = 0): number {
    let dirtied = 0;
    for (const record of this.regions.values()) {
      record.hasResult = false;
      if (this.markDirty(record, "FORCED_GLOBAL_REFERENCE", nowMs)) dirtied += 1;
    }
    return dirtied;
  }

  /** Next key to evaluate, or undefined when nothing is pending. */
  nextDirtyKey(): string | undefined {
    for (const key of this.queue) return key;
    return undefined;
  }

  /**
   * Opens an evaluation. The returned epoch must be handed back to
   * `completeEvaluation` so mutations arriving mid-refresh are detected.
   */
  beginEvaluation(key: string): { epoch: number; density: number } | undefined {
    const record = this.regions.get(key);
    if (!record) return undefined;
    this.queue.delete(key);
    record.dirty = false;
    this.counters.exactRecomputes += 1;
    return {
      epoch: record.dirtyEpoch,
      density: populationDensityFor(this.lastGlobalBuildingCount, record.roadSegmentCount)
    };
  }

  /**
   * Closes an evaluation. Returns false when a dependency mutated during the
   * refresh, in which case the caller must discard the result — the region has
   * already been requeued with its newer state.
   */
  completeEvaluation(key: string, epoch: number, density: number): boolean {
    const record = this.regions.get(key);
    if (!record) return false;
    if (record.dirtyEpoch !== epoch) {
      this.counters.staleEvaluationRetries += 1;
      return false;
    }
    record.resultDensity = density;
    record.hasResult = true;
    return true;
  }

  /**
   * True when the region's stored result is still exactly valid, so the caller
   * may skip the generator entirely. Valid only because the region is clean:
   * every dependency that could alter its output propagates dirt to it.
   */
  hasValidCertificate(key: string): boolean {
    const record = this.regions.get(key);
    if (!record || record.dirty || !record.hasResult) return false;
    const density = populationDensityFor(this.lastGlobalBuildingCount, record.roadSegmentCount);
    // Defensive: density is dirt-propagated, but a mismatch here would mean a
    // missed invalidation, so never serve a certificate through one.
    if (density !== record.resultDensity) return false;
    return true;
  }

  recordCertificateHit(zeroOutput: boolean): void {
    this.counters.certificateHits += 1;
    if (!zeroOutput) this.counters.resultCacheHits += 1;
  }

  oldestDirtyAgeMs(nowMs: number): number {
    let oldest = 0;
    for (const key of this.queue) {
      const record = this.regions.get(key);
      if (!record) continue;
      oldest = Math.max(oldest, nowMs - record.dirtiedAtMs);
    }
    return oldest;
  }

  telemetry(): GeneratedSchedulerTelemetry {
    let subscriptions = 0;
    for (const record of this.regions.values()) subscriptions += record.coarseCells.length;
    let dirty = 0;
    for (const record of this.regions.values()) if (record.dirty) dirty += 1;
    return {
      activeRegions: this.regions.size,
      dirtyRegions: dirty,
      queueDepth: this.queue.size,
      dependencySubscriptions: subscriptions,
      ...this.counters,
      reasonCounts: { ...this.reasonCounts }
    };
  }

  clear(): void {
    this.regions.clear();
    this.coarseIndex.clear();
    this.queue.clear();
    this.lastGlobalBuildingCount = 0;
  }

  private markDirty(record: RegionRecord, reason: GeneratedDirtyReason, nowMs: number): boolean {
    record.dirtyEpoch += 1;
    const alreadyPending = this.queue.has(record.key);
    if (!alreadyPending) {
      record.dirtiedAtMs = nowMs;
      record.dirtyReason = reason;
      this.queue.add(record.key);
    }
    record.dirty = true;
    this.reasonCounts[reason] += 1;
    if (alreadyPending) return false;
    this.counters.keysDirtied += 1;
    return true;
  }

  private indexRegion(record: RegionRecord): void {
    const cells: string[] = [];
    const minX = Math.floor((record.envelope.minCellX * BUILDING_CELL_DEGREES) / COARSE_CELL_DEGREES);
    const maxX = Math.floor((record.envelope.maxCellX * BUILDING_CELL_DEGREES) / COARSE_CELL_DEGREES);
    const minY = Math.floor((record.envelope.minCellY * BUILDING_CELL_DEGREES) / COARSE_CELL_DEGREES);
    const maxY = Math.floor((record.envelope.maxCellY * BUILDING_CELL_DEGREES) / COARSE_CELL_DEGREES);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        const cell = `${x}:${y}`;
        cells.push(cell);
        const bucket = this.coarseIndex.get(cell);
        if (bucket) bucket.add(record.key);
        else this.coarseIndex.set(cell, new Set([record.key]));
      }
    }
    record.coarseCells = cells;
  }

  private unindexRegion(record: RegionRecord): void {
    for (const cell of record.coarseCells) {
      const bucket = this.coarseIndex.get(cell);
      if (!bucket) continue;
      bucket.delete(record.key);
      if (bucket.size === 0) this.coarseIndex.delete(cell);
    }
    record.coarseCells = [];
  }
}

function sameEnvelope(a: CellEnvelope, b: CellEnvelope): boolean {
  return (
    a.minCellX === b.minCellX &&
    a.maxCellX === b.maxCellX &&
    a.minCellY === b.minCellY &&
    a.maxCellY === b.maxCellY
  );
}

function coarseKey(longitude: number, latitude: number): string {
  return `${Math.floor(longitude / COARSE_CELL_DEGREES)}:${Math.floor(latitude / COARSE_CELL_DEGREES)}`;
}

/** Inclusive building-cell rectangle covering a footprint extent. */
function cellRangeForExtent(extent: GeoBounds): CellEnvelope {
  return {
    minCellX: Math.floor(extent.minLongitude * 100),
    maxCellX: Math.floor(extent.maxLongitude * 100),
    minCellY: Math.floor(extent.minLatitude * 100),
    maxCellY: Math.floor(extent.maxLatitude * 100)
  };
}

function cellRangesOverlap(a: CellEnvelope, b: CellEnvelope): boolean {
  return (
    a.minCellX <= b.maxCellX &&
    a.maxCellX >= b.minCellX &&
    a.minCellY <= b.maxCellY &&
    a.maxCellY >= b.minCellY
  );
}

function coarseCellsForExtent(extent: GeoBounds): string[] {
  const minX = Math.floor(extent.minLongitude / COARSE_CELL_DEGREES);
  const maxX = Math.floor(extent.maxLongitude / COARSE_CELL_DEGREES);
  const minY = Math.floor(extent.minLatitude / COARSE_CELL_DEGREES);
  const maxY = Math.floor(extent.maxLatitude / COARSE_CELL_DEGREES);
  const cells: string[] = [];
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) cells.push(`${x}:${y}`);
  }
  return cells;
}

/** Full footprint extent of a building, matching `obstacleCellsFor`. */
export function footprintExtent(polygons: readonly { readonly outer: readonly { readonly longitude: number; readonly latitude: number }[] }[]): GeoBounds | undefined {
  let minLongitude = Infinity;
  let minLatitude = Infinity;
  let maxLongitude = -Infinity;
  let maxLatitude = -Infinity;
  for (const polygon of polygons) {
    for (const vertex of polygon.outer) {
      if (vertex.longitude < minLongitude) minLongitude = vertex.longitude;
      if (vertex.longitude > maxLongitude) maxLongitude = vertex.longitude;
      if (vertex.latitude < minLatitude) minLatitude = vertex.latitude;
      if (vertex.latitude > maxLatitude) maxLatitude = vertex.latitude;
    }
  }
  if (minLongitude === Infinity) return undefined;
  return { minLongitude, minLatitude, maxLongitude, maxLatitude };
}
