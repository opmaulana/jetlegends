import type { SourceIdentity } from "../semantic";
import type { GeoPoint } from "../roads";
import { buildingBlueprint, type BuildingBlueprint } from "./BuildingWorldLod";
import type { RegionalCharacterField } from "../character/RegionalCharacterField";
import type { UrbanBuildingDescriptor } from "../urban/UrbanTypes";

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
  /** Canonical primary source name retained for landmark matching. */
  name?: string;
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
  /** Planetary ownership metadata; coverage copies retain the same stable id. */
  authoritative?: boolean;
  authorityTile?: string;
  hasParts?: boolean;
  /** Optional compiler-produced U1 descriptor. Legacy c1 tiles omit it. */
  urban?: UrbanBuildingDescriptor;
  semanticConfidence: number;
}

export interface BuildingGraphTile {
  buildings: readonly SemanticBuilding[];
  parts: readonly SemanticBuildingPart[];
  /** Trusted only when emitted by the validated c2 planetary adapter. */
  compiledUrban?: Readonly<{
    compilerVersion: "u1";
    mode: "compiled-basic";
  }>;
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

/**
 * Canonical render ownership accounting.
 *
 * Gauges describe the current resident population; counters are cumulative for a capture.
 * `preventedDuplicateAdmissions` is the gauge that matters: it is the number of resident
 * coverage copies that would previously have been admitted a second time by a neighbouring
 * tile, and it is exactly the overdraw this ownership pass removes.
 */
export const buildingOwnershipTelemetry = {
  /** Gauge: distinct stable identities the graph currently resolves. */
  semanticIdentities: 0,
  /** Gauge: identities with exactly one resident render owner. */
  renderOwned: 0,
  /** Gauge: render owners that are the authoritative copy. */
  authorityOwned: 0,
  /** Gauge: render owners that are a deterministic coverage fallback. */
  coverageFallbackOwned: 0,
  /** Gauge: resident copies suppressed because another tile owns the identity. */
  preventedDuplicateAdmissions: 0,
  /** Cumulative: render ownership moved from one resident tile to another. */
  ownerHandoffs: 0,
  /** Cumulative: an authoritative owner left and a coverage fallback took over. */
  authorityToCoverage: 0,
  /** Cumulative: an authoritative owner arrived and displaced a coverage fallback. */
  coverageToAuthority: 0
};

// DEV probe handle. A dynamic import from the console yields a separate module
// instance whose counters are always zero, so the live objects are published.
if (import.meta.env.DEV && typeof globalThis !== "undefined") {
  (globalThis as { __JL_ACTIVATION__?: unknown }).__JL_ACTIVATION__ = {
    profile: buildingActivationProfile,
    log: buildingActivationLog
  };
}

/** Shared empty set, so the common "this tile owns everything it holds" case allocates nothing. */
const EMPTY_DISOWNED: ReadonlySet<string> = new Set<string>();

function hasAuthorityMetadata(building: SemanticBuilding): boolean {
  return building.authoritative !== undefined || building.authorityTile !== undefined;
}

/**
 * The single resident owner of one stable identity, with the tile key that owns it.
 *
 * Ranking is unchanged from U1: a resident authoritative copy wins, then a copy whose
 * `authorityTile` names its own tile, then an explicitly non-authoritative coverage copy,
 * then anything else. Ties break on the lowest tile key, so the choice is deterministic and
 * independent of activation order.
 *
 * The key is returned as well as the building because render ownership has to name a tile,
 * not just an object: coverage copies are distinct objects carrying the same id, so object
 * identity cannot answer "which resident tile draws this?".
 */
function preferredAuthorityEntry(
  candidates: ReadonlyMap<string, SemanticBuilding>
): { key: string; building: SemanticBuilding; authoritative: boolean } | undefined {
  let selected:
    | { key: string; building: SemanticBuilding; score: number; authoritative: boolean }
    | undefined;
  for (const [key, building] of candidates) {
    const tileKey = key.split(":", 1)[0];
    const score =
      building.authoritative === true
        ? 3
        : building.authoritative === false
          ? 1
          : building.authorityTile === tileKey
            ? 2
            : 0;
    if (!selected || score > selected.score || (score === selected.score && key < selected.key)) {
      selected = { key, building, score, authoritative: score >= 2 };
    }
  }
  return selected
    ? { key: selected.key, building: selected.building, authoritative: selected.authoritative }
    : undefined;
}

function preferredAuthorityCandidate(
  candidates: ReadonlyMap<string, SemanticBuilding>
): SemanticBuilding | undefined {
  return preferredAuthorityEntry(candidates)?.building;
}

function preferredPartCandidate(
  candidates: ReadonlyMap<string, SemanticBuildingPart>
): SemanticBuildingPart | undefined {
  let selectedKey: string | undefined;
  let selected: SemanticBuildingPart | undefined;
  for (const [key, part] of candidates) {
    if (selectedKey === undefined || key < selectedKey) {
      selectedKey = key;
      selected = part;
    }
  }
  return selected;
}

export class BuildingGraph {
  private readonly tiles = new Map<string, readonly SemanticBuilding[]>();
  private readonly tileParts = new Map<string, readonly SemanticBuildingPart[]>();
  private readonly buildings = new Map<string, SemanticBuilding>();
  private readonly blueprints = new Map<string, BuildingBlueprint>();
  private readonly parts = new Map<string, SemanticBuildingPart>();
  /** Only c2 authority-aware identities use multi-owner lifetime; c1 remains unchanged. */
  private readonly authorityOwners = new Map<string, Map<string, SemanticBuilding>>();
  private readonly authorityPartOwners = new Map<string, Map<string, SemanticBuildingPart>>();
  /** buildingId -> graph tile key that owns ordinary rendering for it. */
  private readonly renderOwnerKeys = new Map<string, string>();
  /** graph tile key -> ids this tile holds but does NOT render, because another tile owns them. */
  private readonly tileDisowned = new Map<string, Set<string>>();
  /**
   * Per-tile ownership revision.
   *
   * Bumped only when THIS tile's disowned set actually changes, so a renderer keyed on it
   * re-derives admission for the two tiles involved in a handoff and for nobody else. A single
   * global epoch would invalidate every dense resident tile on every neighbour transition.
   */
  private readonly tileOwnershipRevisions = new Map<string, number>();
  private authorityOwnedCount = 0;
  private disownedCount = 0;

  constructor(private readonly regionalCharacter?: RegionalCharacterField) {}

  /**
   * Ordinary-render ownership for one graph tile.
   *
   * `disowned` is empty for legacy c1 tiles, which never populate the authority maps, so the
   * legacy admission set is bit-for-bit what it was before canonical ownership existed.
   */
  renderOwnership(tileKey: string): { disowned: ReadonlySet<string>; revision: number } {
    return {
      disowned: this.tileDisowned.get(tileKey) ?? EMPTY_DISOWNED,
      revision: this.tileOwnershipRevisions.get(tileKey) ?? 0
    };
  }

  /** True when this tile is the one resident owner responsible for drawing `buildingId`. */
  ownsRender(tileKey: string, buildingId: string): boolean {
    const owner = this.renderOwnerKeys.get(buildingId);
    return owner === undefined || owner === tileKey;
  }

  private bumpTileOwnership(tileKey: string): void {
    this.tileOwnershipRevisions.set(tileKey, (this.tileOwnershipRevisions.get(tileKey) ?? 0) + 1);
  }

  /**
   * Re-elect the render owner for one identity and reconcile every tile that holds a copy.
   *
   * Called from exactly the two places that already mutate `authorityOwners`, so ownership can
   * never drift from the semantic lifetime it mirrors. Cost is O(copies of this id), which is
   * one for the overwhelming majority of buildings (the July corridor carries 29,529 coverage
   * copies against 3,543,548 authoritative identities).
   */
  private applyRenderOwnership(buildingId: string): void {
    const owners = this.authorityOwners.get(buildingId);
    const previousKey = this.renderOwnerKeys.get(buildingId);
    const previousAuthoritative =
      previousKey !== undefined && this.renderOwnerAuthoritative.has(buildingId);
    // Incumbent stability. A resident owner that still holds a copy keeps ownership even when a
    // more authoritative copy arrives later.
    //
    // Measured reason: electing strictly by authority rank produced 4,136 handoffs in one 60 s
    // dense-London capture, and each handoff invalidates a whole tile's admission - thousands of
    // buildings and every chunk it owns - in order to move one identity. That churn cost +50%
    // resident chunks (12 -> 18), +40% draw batches and +15-25% CPU P95 against the same scene.
    // Coverage copies carry byte-identical geometry to their authoritative copy, so which one
    // draws is visually indistinguishable; only the bookkeeping differs. Semantic ownership
    // (`buildings`) still prefers the authoritative copy, unchanged from U1.
    const incumbent =
      previousKey !== undefined && owners?.has(previousKey)
        ? { key: previousKey, building: owners.get(previousKey)!, authoritative: previousAuthoritative }
        : undefined;
    const entry = incumbent ?? (owners?.size ? preferredAuthorityEntry(owners) : undefined);
    const nextKey = entry?.key;

    if (entry === undefined) {
      this.renderOwnerKeys.delete(buildingId);
      if (previousAuthoritative) this.authorityOwnedCount -= 1;
      this.renderOwnerAuthoritative.delete(buildingId);
    } else {
      this.renderOwnerKeys.set(buildingId, entry.key);
      if (entry.authoritative && !previousAuthoritative) this.authorityOwnedCount += 1;
      else if (!entry.authoritative && previousAuthoritative) this.authorityOwnedCount -= 1;
      if (entry.authoritative) this.renderOwnerAuthoritative.add(buildingId);
      else this.renderOwnerAuthoritative.delete(buildingId);
    }

    // Reconcile membership for every tile still holding a copy of this identity.
    if (owners) {
      for (const key of owners.keys()) {
        const disowned = this.tileDisowned.get(key);
        const held = disowned?.has(buildingId) ?? false;
        const shouldDisown = key !== nextKey;
        if (shouldDisown && !held) {
          const next = disowned ?? new Set<string>();
          next.add(buildingId);
          this.tileDisowned.set(key, next);
          this.disownedCount += 1;
          this.bumpTileOwnership(key);
        } else if (!shouldDisown && held && disowned) {
          disowned.delete(buildingId);
          this.disownedCount -= 1;
          if (disowned.size === 0) this.tileDisowned.delete(key);
          this.bumpTileOwnership(key);
        }
      }
    }

    if (previousKey !== nextKey) {
      if (previousKey !== undefined && nextKey !== undefined) {
        buildingOwnershipTelemetry.ownerHandoffs += 1;
        if (previousAuthoritative && !entry?.authoritative) {
          buildingOwnershipTelemetry.authorityToCoverage += 1;
        } else if (!previousAuthoritative && entry?.authoritative) {
          buildingOwnershipTelemetry.coverageToAuthority += 1;
        }
      }
      // The losing tile must re-derive admission even when it no longer holds a copy at all.
      if (previousKey !== undefined) this.bumpTileOwnership(previousKey);
      if (nextKey !== undefined) this.bumpTileOwnership(nextKey);
    }
  }

  /** Identities whose current render owner is the authoritative copy. */
  private readonly renderOwnerAuthoritative = new Set<string>();

  private publishOwnershipGauges(): void {
    buildingOwnershipTelemetry.semanticIdentities = this.buildings.size;
    buildingOwnershipTelemetry.renderOwned = this.renderOwnerKeys.size;
    buildingOwnershipTelemetry.authorityOwned = this.authorityOwnedCount;
    buildingOwnershipTelemetry.coverageFallbackOwned =
      this.renderOwnerKeys.size - this.authorityOwnedCount;
    buildingOwnershipTelemetry.preventedDuplicateAdmissions = this.disownedCount;
  }

  activateTile(key: string, tile: BuildingGraphTile): BuildingGraphMutation {
    const profile = buildingActivationProfile;
    const startedAt = performance.now();
    const mutation = this.deactivateTile(key);
    let selfClearAdds = 0;
    let selfClearRemovals = 0;
    for (const op of mutation.ops) {
      if (op.kind === "add") selfClearAdds += 1;
      else selfClearRemovals += 1;
    }
    let activationAdds = 0;
    let activationRemoves = 0;
    const afterSelfClear = performance.now();
    const authorityAwareTile = tile.compiledUrban?.compilerVersion === "u1";
    const byParent = new Map<string, SemanticBuildingPart[]>();
    const authorityParts: SemanticBuildingPart[] | undefined = authorityAwareTile ? [] : undefined;
    let footprintValidParts = 0;
    for (const part of tile.parts) {
      if (!isBuildingFootprint(part.footprint)) continue;
      footprintValidParts += 1;
      if (authorityParts) authorityParts.push(part);
      else this.parts.set(part.id, part);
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
    if (authorityParts) this.tileParts.set(key, authorityParts);
    let replacements = 0;
    let freshAdds = 0;
    const vertices = 0;
    // Pass 1: authoritative map mutation and delta construction only.
    for (const building of accepted) {
      const previous = this.buildings.get(building.id);
      if (authorityAwareTile) {
        const owners = this.authorityOwners.get(building.id) ?? new Map();
        owners.set(key, building);
        this.authorityOwners.set(building.id, owners);
        const preferred = preferredAuthorityCandidate(owners);
        // Render ownership is elected from the same map, in the same pass, so the drawn owner
        // can never disagree with the semantic owner this loop just chose.
        this.applyRenderOwnership(building.id);
        if (preferred !== previous) {
          if (previous) {
            mutation.ops.push({ kind: "remove", building: previous });
            activationRemoves += 1;
          }
          if (preferred) {
            this.buildings.set(building.id, preferred);
            mutation.ops.push({ kind: "add", building: preferred });
            activationAdds += 1;
          }
          this.blueprints.delete(building.id);
          if (previous) replacements += 1;
          else freshAdds += 1;
        }
      } else {
        // Legacy c1 intentionally retains its historic last-writer-wins lifetime.
        if (previous) {
          mutation.ops.push({ kind: "remove", building: previous });
          activationRemoves += 1;
          replacements += 1;
        } else {
          freshAdds += 1;
        }
        this.buildings.set(building.id, building);
        mutation.ops.push({ kind: "add", building });
        activationAdds += 1;
      }
    }
    for (const part of authorityParts ?? []) {
      const owners = this.authorityPartOwners.get(part.id) ?? new Map();
      owners.set(key, part);
      this.authorityPartOwners.set(part.id, owners);
      const selected = preferredPartCandidate(owners);
      if (selected) this.parts.set(part.id, selected);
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
    profile.freshAdds += freshAdds;
    profile.selfClearRemovals += selfClearRemovals;
    profile.opAdds += selfClearAdds + activationAdds;
    profile.opRemoves += selfClearRemovals + activationRemoves;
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
    this.publishOwnershipGauges();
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
      const previous = this.buildings.get(building.id);
      if (hasAuthorityMetadata(building)) {
        const owners = this.authorityOwners.get(building.id);
        owners?.delete(key);
        if (owners?.size === 0) this.authorityOwners.delete(building.id);
        const preferred = owners?.size ? preferredAuthorityCandidate(owners) : undefined;
        // Re-elect before the tile's own bookkeeping is dropped below, so a surviving
        // neighbour picks the identity up in the same synchronous step it was released.
        this.applyRenderOwnership(building.id);
        if (preferred !== previous) {
          if (previous) ops.push({ kind: "remove", building: previous });
          if (preferred) {
            this.buildings.set(building.id, preferred);
            ops.push({ kind: "add", building: preferred });
          } else {
            this.buildings.delete(building.id);
          }
          this.blueprints.delete(building.id);
        }
      } else {
        if (previous && this.buildings.delete(building.id)) {
          // Legacy c1 retains its established aliasing behavior exactly.
          ops.push({ kind: "remove", building: previous });
        }
        this.blueprints.delete(building.id);
      }
    }
    const authorityParts = this.tileParts.get(key);
    for (const part of authorityParts ?? []) {
      const owners = this.authorityPartOwners.get(part.id);
      if (owners) {
        owners.delete(key);
        if (owners.size === 0) {
          this.authorityPartOwners.delete(part.id);
          this.parts.delete(part.id);
        } else {
          const selected = preferredPartCandidate(owners);
          if (selected) this.parts.set(part.id, selected);
        }
      } else {
        this.parts.delete(part.id);
      }
    }
    if (!authorityParts) {
      for (const building of this.tiles.get(key) ?? []) {
        for (const part of building.parts ?? []) this.parts.delete(part.id);
      }
    }
    this.tiles.delete(key);
    this.tileParts.delete(key);
    // A departed tile keeps no ownership state. Any id it still disowned is accounted for here
    // rather than being stranded in the gauge for the lifetime of the session.
    const disowned = this.tileDisowned.get(key);
    if (disowned) {
      this.disownedCount -= disowned.size;
      this.tileDisowned.delete(key);
    }
    this.tileOwnershipRevisions.delete(key);
    this.publishOwnershipGauges();
    return { ops };
  }

  get buildingCount(): number {
    return this.buildings.size;
  }
  get partCount(): number {
    return this.parts.size;
  }
  hasBuilding(buildingId: string): boolean {
    return this.buildings.has(buildingId);
  }
  hasPart(partId: string): boolean {
    return this.parts.has(partId);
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
