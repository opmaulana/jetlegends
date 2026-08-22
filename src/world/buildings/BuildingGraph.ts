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

/**
 * Exact authoritative population change produced by one graph mutation.
 *
 * Ordered rather than grouped: a tile activation can remove an id and re-add it
 * under a new object in the same call, and a replacement is precisely
 * remove(previous) then add(current). An {added, removed} grouping would lose
 * that ordering and let a consumer apply them in the wrong sequence.
 *
 * Produced by the same operation that mutates `buildings`, so a consumer index
 * cannot drift from the authority it mirrors.
 */
export interface BuildingGraphMutation {
  ops: { kind: "add" | "remove"; building: SemanticBuilding }[];
}

/**
 * Capture-local decomposition of one synchronous tile activation.
 *
 * Coarse phase timers only - no per-building performance.now(). A dense tile
 * activation was measured at 80-160 ms with the activation budget already at
 * one tile per frame, so the cost is inside a single tile and this is where it
 * has to be located.
 */
export const buildingActivationProfile = {
  activations: 0,
  selfClearMs: 0,
  partGroupingMs: 0,
  filterTransformMs: 0,
  mapMutationMs: 0,
  blueprintMs: 0,
  totalMs: 0,
  sourceBuildings: 0,
  sourceParts: 0,
  footprintValidParts: 0,
  byParentGroups: 0,
  accepted: 0,
  rejected: 0,
  transformedObjects: 0,
  replacements: 0,
  freshAdds: 0,
  selfClearRemovals: 0,
  opAdds: 0,
  opRemoves: 0,
  footprintVertices: 0,
  admissionPrepMs: 0,
  indexDeltaMs: 0,
  accountingMs: 0,
  callbackMs: 0,
  admissionJobs: 0,
  lazyBlueprintBuilds: 0,
  centroidMs: 0,
  characterSampleMs: 0,
  blueprintBuildMs: 0
};

/** Bounded log of the most recent activations, newest last. */
export const buildingActivationLog: Record<string, number | string>[] = [];

// DEV probe handle. A dynamic import from the console yields a separate module
// instance whose counters are always zero, so the live objects are published.
if (import.meta.env.DEV && typeof globalThis !== "undefined") {
  (globalThis as { __JL_ACTIVATION__?: unknown }).__JL_ACTIVATION__ = {
    profile: buildingActivationProfile,
    log: buildingActivationLog
  };
}

export class BuildingGraph {
  private readonly tiles = new Map<string, readonly SemanticBuilding[]>();
  private readonly buildings = new Map<string, SemanticBuilding>();
  private readonly blueprints = new Map<string, BuildingBlueprint>();
  private readonly parts = new Map<string, SemanticBuildingPart>();

  constructor(private readonly regionalCharacter?: RegionalCharacterField) {}

  activateTile(key: string, tile: BuildingGraphTile): BuildingGraphMutation {
    const profile = buildingActivationProfile;
    const startedAt = performance.now();
    const mutation = this.deactivateTile(key);
    const selfClearRemovals = mutation.ops.length;
    const afterSelfClear = performance.now();
    const byParent = new Map<string, SemanticBuildingPart[]>();
    let footprintValidParts = 0;
    for (const part of tile.parts) {
      if (!isBuildingFootprint(part.footprint)) continue;
      footprintValidParts += 1;
      this.parts.set(part.id, part);
      const collection = byParent.get(part.buildingId) ?? [];
      collection.push(part);
      byParent.set(part.buildingId, collection);
    }
    const afterGrouping = performance.now();
    const accepted = tile.buildings.filter(isSemanticBuilding).map((building) => ({
      ...building,
      parts: building.parts ?? byParent.get(building.id)
    }));
    const afterTransform = performance.now();
    this.tiles.set(key, accepted);
    let replacements = 0;
    const vertices = 0;
    // Pass 1: authoritative map mutation and delta construction only.
    for (const building of accepted) {
      // `set` replaces any existing object under this id. The index must see
      // that as remove(previous) + add(current), because the two objects can
      // differ in footprint, resolved parts and archetype even though the
      // authoritative cardinality is unchanged.
      const previous = this.buildings.get(building.id);
      if (previous) {
        mutation.ops.push({ kind: "remove", building: previous });
        replacements += 1;
      }
      this.buildings.set(building.id, building);
      mutation.ops.push({ kind: "add", building });
    }
    const afterMapMutation = performance.now();
    // Blueprints are no longer built here. Activation constructed one per
    // accepted building - ~700,000 per 20 s dense-London capture, ~87% of
    // synchronous graph activation - and nothing consumed the result:
    // blueprintFor() and blueprintValues() had no callers, and the only
    // observable use was a count identical to buildingCount by construction.
    // They are built on demand instead, so a future consumer pays for exactly
    // what it asks for. The per-building centroid walk and the regional
    // character sample existed solely to feed this and are gone with it.
    const blueprintMs = performance.now() - afterMapMutation;
    const finished = performance.now();
    profile.activations += 1;
    profile.selfClearMs += afterSelfClear - startedAt;
    profile.partGroupingMs += afterGrouping - afterSelfClear;
    profile.filterTransformMs += afterTransform - afterGrouping;
    profile.blueprintMs += blueprintMs;
    // Map mutation is the remainder of the per-building loop once blueprint
    // construction is subtracted, plus tiles.set.
    profile.mapMutationMs += afterMapMutation - afterTransform;
    profile.totalMs += finished - startedAt;
    profile.sourceBuildings += tile.buildings.length;
    profile.sourceParts += tile.parts.length;
    profile.footprintValidParts += footprintValidParts;
    profile.byParentGroups += byParent.size;
    profile.accepted += accepted.length;
    profile.rejected += tile.buildings.length - accepted.length;
    profile.transformedObjects += accepted.length;
    profile.replacements += replacements;
    profile.freshAdds += accepted.length - replacements;
    profile.selfClearRemovals += selfClearRemovals;
    profile.opAdds += accepted.length;
    profile.opRemoves += selfClearRemovals + replacements;
    profile.footprintVertices += vertices;
    buildingActivationLog.push({
      key,
      totalMs: +(finished - startedAt).toFixed(2),
      selfClearMs: +(afterSelfClear - startedAt).toFixed(2),
      partGroupingMs: +(afterGrouping - afterSelfClear).toFixed(2),
      filterTransformMs: +(afterTransform - afterGrouping).toFixed(2),
      blueprintMs: +blueprintMs.toFixed(2),
      mapMutationMs: +(finished - afterTransform - blueprintMs).toFixed(2),
      sourceBuildings: tile.buildings.length,
      accepted: accepted.length,
      parts: tile.parts.length,
      vertices,
      replacements,
      ops: mutation.ops.length
    });
    if (buildingActivationLog.length > 400) buildingActivationLog.splice(0, 100);
    return mutation;
  }

  /**
   * Buildings this tile actually contributed, after validity filtering and part
   * resolution. The generated fallback's spatial index must be fed from this,
   * not from raw tile features: the graph dedupes ids across overlapping tiles
   * and drops entries failing isSemanticBuilding, so raw features would inflate
   * the authoritative population the generator sees.
   */
  tileBuildings(key: string): readonly SemanticBuilding[] {
    return this.tiles.get(key) ?? [];
  }

  deactivateTile(key: string): BuildingGraphMutation {
    const ops: BuildingGraphMutation["ops"] = [];
    for (const building of this.tiles.get(key) ?? []) {
      // Report the object the authoritative map actually held, which may be a
      // different instance if another tile replaced this id. Deleting by id
      // regardless of which tile currently owns it is existing behaviour and is
      // deliberately mirrored, not corrected, here.
      const authoritative = this.buildings.get(building.id);
      if (authoritative && this.buildings.delete(building.id)) {
        ops.push({ kind: "remove", building: authoritative });
      }
      this.blueprints.delete(building.id);
      for (const part of building.parts ?? []) this.parts.delete(part.id);
    }
    this.tiles.delete(key);
    return { ops };
  }

  get buildingCount(): number {
    return this.buildings.size;
  }
  get partCount(): number {
    return this.parts.size;
  }
  /**
   * Buildings that have a blueprint available.
   *
   * Reports the authoritative population rather than the memo size: every
   * resident building can produce a blueprint on request, and this is the value
   * the counter always carried, since the two maps were written and deleted
   * under identical keys.
   */
  get blueprintCount(): number {
    return this.buildings.size;
  }

  /** Blueprints actually materialized so far, for diagnostics. */
  get materializedBlueprintCount(): number {
    return this.blueprints.size;
  }
  values(): readonly SemanticBuilding[] {
    return [...this.buildings.values()];
  }
  /**
   * Blueprints for every resident building.
   *
   * Materializes any not yet built, so this is O(resident buildings) on first
   * call and should not be used on a frame path. Retained because it describes
   * the whole authoritative population; callers wanting one building should use
   * blueprintFor().
   */
  blueprintValues(): readonly BuildingBlueprint[] {
    for (const id of this.buildings.keys()) this.blueprintFor(id);
    return [...this.blueprints.values()];
  }

  /**
   * Blueprint for one building, built on first request and memoised.
   *
   * Everything needed is already owned here - the authoritative building and
   * the regional character field - so laziness costs no extra coupling. The
   * memo is dropped with the building in deactivateTile(), which keeps the
   * lifetime exactly as it was.
   */
  blueprintFor(buildingId: string): BuildingBlueprint | undefined {
    const memoised = this.blueprints.get(buildingId);
    if (memoised) return memoised;
    const building = this.buildings.get(buildingId);
    if (!building) return undefined;
    const points = building.footprint.polygons.flatMap((polygon) => polygon.outer.slice(0, -1));
    const longitude =
      points.reduce((sum, point) => sum + point.longitude, 0) / Math.max(1, points.length);
    const latitude =
      points.reduce((sum, point) => sum + point.latitude, 0) / Math.max(1, points.length);
    const blueprint = buildingBlueprint(
      building,
      this.regionalCharacter?.sampleAt(latitude, longitude)
    );
    this.blueprints.set(buildingId, blueprint);
    buildingActivationProfile.lazyBlueprintBuilds += 1;
    return blueprint;
  }
}
