/**
 * The building world: semantic building and road streams, the authoritative
 * building graph, road-aware generated fill, premium/procedural representation
 * and render admission.
 *
 * Every step is O(features) — decoding a 5 MB tile, folding it into the graph
 * and spatial index, generating fill, ranking and building chunk geometry —
 * so production runs this inside the building-world worker and the render
 * thread only uploads finished chunks. It is environment-agnostic (no Cesium,
 * no DOM) and is driven entirely by `update`, so tests run it inline.
 *
 * Moved verbatim from the render-thread orchestration it replaces; what
 * changed is where it runs, and that a worker tick may complete several
 * admissions inside its own time budget instead of one per rendered frame.
 */
import {
  buildingActivationLog,
  buildingActivationProfile,
  buildingOwnershipTelemetry
} from "./BuildingGraph";
import type {
  BuildingGraphMutation,
  BuildingGraphTile,
  SemanticBuilding,
  SemanticBuildingPart
} from "./BuildingGraph";
import { BuildingGraphStreamer } from "./BuildingGraphStreamer";
import {
  BuildingAdmissionPlanner,
  type BuildingAdmissionPlannerStats,
  type BuildingRenderOwnership,
  type BuildingRenderSink,
  type ProceduralBuildingLifecycleTelemetry
} from "./BuildingAdmissionPlanner";
import { BuildingRepresentationResolver } from "./BuildingRepresentation";
import { BuildingSpatialIndex } from "./BuildingSpatialIndex";
import { GeneratedRegionScheduler, footprintExtent } from "./GeneratedRegionScheduler";
import { generatedInvalidationArm } from "./GeneratedInvalidationArm";
import { localCountArm } from "./LocalCountArm";
import { OsmCoverageSet, type OsmCoverageDelta } from "./OsmCoverageSet";
import {
  fallbackQueryStats,
  roadAwareFallbackBuildings,
  roadClearancePrepareDistribution
} from "./RoadAwareBuildingFallback";
import { RoadGraphStreamer } from "../roads/RoadGraphStreamer";
import type { RoadGraphTile } from "../roads/RoadGraph";
import type { GroundSource } from "../elevation/GroundSource";
import { semanticTileKey, type SemanticWorldManifest } from "../semantic/SemanticWorld";
import type {
  SemanticStreamPosition,
  SemanticTileStreamerLifecycleTelemetry,
  SemanticTileStreamerStats
} from "../semantic/SemanticTileStreamer";
import type { SemanticGlobalCoverage } from "../semantic/SemanticGlobalCoverage";
import type { WorldTileAvailability } from "../semantic/WorldTileAvailability";
import type { UrbanConfig, UrbanMode } from "../urban/UrbanTypes";

/** Shared empty owner set for keys that carry no ownership state (generated fill, c1 tiles). */
const EMPTY_RENDER_DISOWNED: ReadonlySet<string> = new Set<string>();

/** Wait this long after the last building mutation before generated fill reruns. */
const GENERATED_QUIET_WINDOW_MS = 300;
const REPRESENTATION_INTERVAL_MS = 125;

export type BuildingAdmissionJob = { baseKey: string; key: string; feature: BuildingGraphTile };

// The instanced building GLB supports 8,192 identities. A parent with parts is
// represented by those parts (not by parent + parts), so split by the actual
// expanded render count and leave headroom below the builder's hard limit.
export const MAX_BUILDING_IDENTITIES_PER_ADMISSION = 7_500;

const splitAdmissionCache = new WeakMap<BuildingGraphTile, BuildingAdmissionJob[]>();
const parentOnlySplitAdmissionCache = new WeakMap<BuildingGraphTile, BuildingAdmissionJob[]>();

export function splitBuildingAdmissionsCached(
  baseKey: string,
  feature: BuildingGraphTile,
  featureIndex: number,
  includeParts = true
): BuildingAdmissionJob[] {
  const cache = includeParts ? splitAdmissionCache : parentOnlySplitAdmissionCache;
  const cached = cache.get(feature);
  if (cached?.[0]?.key === `${baseKey}:${featureIndex}:0`) return cached;
  const jobs = splitBuildingAdmissions(baseKey, feature, featureIndex, includeParts);
  if (jobs.length > 0) cache.set(feature, jobs);
  return jobs;
}

export function splitBuildingAdmissions(
  baseKey: string,
  feature: BuildingGraphTile,
  featureIndex: number,
  includeParts = true
): BuildingAdmissionJob[] {
  const externalParts = new Map<string, SemanticBuildingPart[]>();
  if (includeParts) {
    for (const part of feature.parts) {
      const parts = externalParts.get(part.buildingId) ?? [];
      parts.push(part);
      externalParts.set(part.buildingId, parts);
    }
  }
  const jobs: BuildingAdmissionJob[] = [];
  let buildings: SemanticBuilding[] = [];
  let identityCount = 0;
  const flush = () => {
    if (buildings.length === 0) return;
    const parentIds = new Set(buildings.map((building) => building.id));
    jobs.push({
      baseKey,
      key: `${baseKey}:${featureIndex}:${jobs.length}`,
      feature: {
        buildings,
        parts: includeParts ? feature.parts.filter((part) => parentIds.has(part.buildingId)) : [],
        ...(feature.compiledUrban ? { compiledUrban: feature.compiledUrban } : {})
      }
    });
    buildings = [];
    identityCount = 0;
  };
  for (const building of feature.buildings) {
    const partCount = includeParts
      ? (building.parts?.length ?? externalParts.get(building.id)?.length ?? 0)
      : 0;
    const buildingIdentityCount = Math.max(1, partCount);
    if (
      buildings.length > 0 &&
      identityCount + buildingIdentityCount > MAX_BUILDING_IDENTITIES_PER_ADMISSION
    ) {
      flush();
    }
    buildings.push(building);
    identityCount += buildingIdentityCount;
  }
  flush();
  return jobs;
}

interface GeographicBounds {
  minLongitude: number;
  minLatitude: number;
  maxLongitude: number;
  maxLatitude: number;
}

function roadTileBounds(tile: RoadGraphTile): GeographicBounds | undefined {
  let minLongitude = Number.POSITIVE_INFINITY;
  let minLatitude = Number.POSITIVE_INFINITY;
  let maxLongitude = Number.NEGATIVE_INFINITY;
  let maxLatitude = Number.NEGATIVE_INFINITY;
  for (const segment of tile.segments) {
    for (const point of segment.geometry) {
      minLongitude = Math.min(minLongitude, point.longitude);
      minLatitude = Math.min(minLatitude, point.latitude);
      maxLongitude = Math.max(maxLongitude, point.longitude);
      maxLatitude = Math.max(maxLatitude, point.latitude);
    }
  }
  if (!Number.isFinite(minLongitude)) return undefined;
  return { minLongitude, minLatitude, maxLongitude, maxLatitude };
}

function buildingIntersectsBounds(building: SemanticBuilding, bounds: GeographicBounds): boolean {
  return building.footprint.polygons.some((polygon) =>
    polygon.outer.some(
      (point) =>
        point.longitude >= bounds.minLongitude &&
        point.longitude <= bounds.maxLongitude &&
        point.latitude >= bounds.minLatitude &&
        point.latitude <= bounds.maxLatitude
    )
  );
}

/** Diagnostic isolation modes the building world honours (a subset of the page's). */
export interface BuildingPipelineIsolation {
  /** Nothing is admitted or drawn: no-buildings, roads-basic, base. */
  renderingSuppressed: boolean;
  /** Every decision runs; no geometry is produced. */
  drawSuppressed: boolean;
  massingOnly: boolean;
  /** Building tiles are not streamed at all. */
  buildingsUnstreamed: boolean;
  /** The whole semantic lifecycle is off. */
  inert: boolean;
}

export interface BuildingPipelineConfig {
  manifest: SemanticWorldManifest;
  urbanConfig: UrbanConfig;
  isolation: BuildingPipelineIsolation;
  /** A premium OSM tileset exists, so premium matching can hand buildings over. */
  osmTilesetPresent: boolean;
}

export interface BuildingRepresentationCaps {
  maxMassingInstances: number;
  maxStructuralBuildings: number;
  maxFullBuildings: number;
  maxBuildingVertices: number;
}

export interface BuildingPipelineFrame {
  positions: readonly SemanticStreamPosition[];
  groundMetresPerPixel: number;
  radius: number;
  caps: BuildingRepresentationCaps;
  /**
   * Chunks the render thread has received but not uploaded. Admissions wait
   * while it is high, so a fast worker cannot pile megabytes of GLBs onto a
   * render thread that uploads a few per frame.
   */
  uploadBacklog: number;
}

/** The building layer switches; changing any of them rebuilds the render products. */
export interface BuildingLayerState {
  overtureBuildings: boolean;
  buildingMassing: boolean;
  buildingStructural: boolean;
  buildingFull: boolean;
  buildingObstruction: boolean;
}

export interface BuildingPipelineTelemetry {
  roadStream: SemanticTileStreamerStats;
  roadLifecycle: SemanticTileStreamerLifecycleTelemetry;
  activeRoadTileUrls: readonly string[];
  roadSegments: number;
  connectors: number;
  buildingStream: SemanticTileStreamerStats;
  buildingLifecycle: SemanticTileStreamerLifecycleTelemetry;
  activeBuildingTileUrls: readonly string[];
  buildingCount: number;
  partCount: number;
  blueprintCount: number;
  effectiveUrbanMode: UrbanMode;
  admissionQueue: number;
  representationQueue: number;
  deferredAdmissions: number;
  planner: BuildingAdmissionPlannerStats;
  plannerLifecycle: ProceduralBuildingLifecycleTelemetry;
  ownership: typeof buildingOwnershipTelemetry;
  representationCounts: BuildingRepresentationResolver["counts"];
  premiumMatchedIdentities: number;
  lazyMisses: number;
  readyInconsistencies: number;
  generatedFillProfile: Record<string, number>;
  generatedFallbackDistribution: Record<string, number>;
  roadClearancePreparation: Record<string, number>;
  /** Wall time of the last `update`, in the worker. */
  lastTickMs: number;
  maxTickMs: number;
}

export class BuildingPipeline {
  readonly planner: BuildingAdmissionPlanner;
  private readonly roads: RoadGraphStreamer;
  private readonly buildings: BuildingGraphStreamer;
  private readonly osm = new OsmCoverageSet();
  private readonly representationResolver = new BuildingRepresentationResolver();
  private readonly buildingIndex = new BuildingSpatialIndex();
  private readonly generatedScheduler = new GeneratedRegionScheduler();
  private readonly buildingAdmissionQueue: BuildingAdmissionJob[] = [];
  private readonly representationQueue: BuildingAdmissionJob[] = [];
  private readonly buildingRenderKeys = new Map<string, string[]>();
  private readonly roadFeatureKeys = new Map<string, string[]>();
  private readonly roadFeatures = new Map<string, RoadGraphTile>();
  private readonly generatedBuildings = new Map<string, readonly SemanticBuilding[]>();
  private readonly generatedRoadRevisions = new Map<string, number>();
  private generatedRefreshQueue: string[] = [];
  private generatedRefreshDirty = false;
  private generatedWaveActive = false;
  private generatedDirtySinceMs: number | null = null;
  private lastBuildingMutationMs = 0;
  private osmCoverageRevision = 0;
  private lastRepresentationEvaluationMs = 0;
  private lifecycleFrozen = false;
  private layers: BuildingLayerState = {
    overtureBuildings: true,
    buildingMassing: true,
    buildingStructural: true,
    buildingFull: true,
    buildingObstruction: true
  };
  private lazyMisses = 0;
  private readyInconsistencies = 0;
  private lastTickMs = 0;
  private maxTickMs = 0;
  private destroyed = false;
  /** Per-call generator durations; G1 acceptance is this distribution. */
  private readonly fallbackSamples: number[] = [];
  private readonly seenRoadTiles = new WeakSet<object>();
  private readonly roadTileObjectsByKey = new Map<string, number>();
  private uniqueRoadTileObjects = 0;
  /** DEV decomposition of the generated-fill stage; cumulative. */
  private readonly generatedProfile = {
    indexRebuildMs: 0,
    indexRebuilds: 0,
    /** Buildings walked by a *full* rebuild only; incremental work is counted below. */
    indexBuildingsScanned: 0,
    indexFullRebuilds: 0,
    indexFullRebuildBuildingsScanned: 0,
    indexTileAdds: 0,
    indexTileRemoves: 0,
    indexBuildingsAdded: 0,
    indexBuildingsRemoved: 0,
    indexBinsTouchedAdd: 0,
    indexBinsTouchedRemove: 0,
    indexMaintenanceMs: 0,
    localCountQueries: 0,
    localCountCellsVisited: 0,
    localCountInteriorCells: 0,
    localCountBoundaryCells: 0,
    localCountInteriorBuildingsAggregated: 0,
    localCountBoundaryBuildingsInspected: 0,
    localCountMatches: 0,
    localCountMs: 0,
    localCountMismatches: 0,
    roadQueueBuildMs: 0,
    roadQueueBuilds: 0,
    roadFeaturesQueued: 0,
    // Exact local invalidation.
    dependencyKeysDirtied: 0,
    certificateHits: 0,
    resultCacheHits: 0,
    exactRecomputes: 0,
    staleEvaluationRetries: 0,
    referenceArmMismatches: 0,
    localLookupMs: 0,
    fallbackGenerationMs: 0,
    rendererActivationMs: 0,
    refreshes: 0,
    localRealMatched: 0,
    generatedCreated: 0,
    // Wave accounting: a cheap [...keys()] can still author seconds of work.
    queueClears: 0,
    pendingKeysDropped: 0,
    wavesStarted: 0,
    wavesCompleted: 0,
    wavesSuperseded: 0,
    buildingMutations: 0,
    quietWindowEligible: 0,
    dirtyWaitTotalMs: 0
  };

  constructor(
    private readonly config: BuildingPipelineConfig,
    ground: GroundSource,
    sink: BuildingRenderSink,
    availability?: WorldTileAvailability,
    private readonly now: () => number = () => performance.now()
  ) {
    const { manifest, urbanConfig, isolation } = config;
    this.planner = new BuildingAdmissionPlanner(sink, ground, {
      urbanConfig,
      massingOnly: isolation.massingOnly,
      drawSuppressed: isolation.drawSuppressed,
      now
    });
    const coverage = (kind: "roads" | "buildings"): SemanticGlobalCoverage | undefined =>
      availability
        ? {
            tileState: (address) => availability.peek({ kind, address }),
            onLazyMiss: () => {
              this.lazyMisses += 1;
            },
            onReadyInconsistency: (report) => {
              // A READY tile whose object is absent or unusable is a registry/store
              // disagreement, not a cache miss. Invalidate and re-ask rather than
              // silently demoting it to MISSING and retrying forever.
              this.readyInconsistencies += 1;
              void availability.reconcileInconsistency({ kind, address: report.address });
            }
          }
        : undefined;
    this.roads = new RoadGraphStreamer(
      manifest,
      (tile) => {
        // Generated fill places buildings along these roads.
        const baseKey = semanticTileKey(tile.address);
        const featureKeys: string[] = [];
        tile.features.forEach((feature: RoadGraphTile, featureIndex) => {
          const featureKey = `${baseKey}:${featureIndex}`;
          featureKeys.push(featureKey);
          this.roadFeatures.set(featureKey, feature);
        });
        this.roadFeatureKeys.set(baseKey, featureKeys);
        for (const featureKey of featureKeys) this.registerGeneratedRegion(featureKey);
        this.scheduleGeneratedRefresh();
      },
      (tile) => {
        const baseKey = semanticTileKey(tile.address);
        for (const key of this.roadFeatureKeys.get(baseKey) ?? []) {
          this.roadFeatures.delete(key);
          this.generatedBuildings.delete(key);
          this.generatedScheduler.deactivateRegion(key);
          if (!this.config.isolation.renderingSuppressed) {
            this.planner.deactivateTile(`generated:${key}`);
          }
        }
        this.roadFeatureKeys.delete(baseKey);
        this.scheduleGeneratedRefresh();
      },
      coverage("roads")
    );
    this.buildings = new BuildingGraphStreamer(
      manifest,
      (tile, mutation) => {
        const callbackStartedAt = this.now();
        const baseKey = semanticTileKey(tile.address);
        const jobs = this.config.isolation.renderingSuppressed
          ? []
          : tile.features.flatMap((feature, featureIndex) =>
              splitBuildingAdmissionsCached(
                baseKey,
                feature,
                featureIndex,
                this.includeParts(feature)
              )
            );
        this.buildingRenderKeys.set(
          baseKey,
          jobs.map((job) => job.key)
        );
        this.buildingAdmissionQueue.push(...jobs);
        this.lastBuildingMutationMs = this.now();
        // Fold this tile into the persistent index instead of invalidating the
        // whole thing: cost is now this tile's buildings, not every resident one.
        const afterAdmissionPrep = this.now();
        this.buildingIndex.applyMutation(mutation);
        this.invalidateGeneratedForMutation(mutation);
        const afterIndexDelta = this.now();
        this.syncBuildingIndexStats();
        this.scheduleGeneratedRefresh();
        const finishedCallback = this.now();
        buildingActivationProfile.admissionPrepMs += afterAdmissionPrep - callbackStartedAt;
        buildingActivationProfile.indexDeltaMs += afterIndexDelta - afterAdmissionPrep;
        buildingActivationProfile.accountingMs += finishedCallback - afterIndexDelta;
        buildingActivationProfile.admissionJobs += jobs.length;
        buildingActivationProfile.callbackMs += finishedCallback - callbackStartedAt;
        const activationEntry = buildingActivationLog[buildingActivationLog.length - 1];
        if (activationEntry) {
          activationEntry.admissionPrepMs = +(afterAdmissionPrep - callbackStartedAt).toFixed(2);
          activationEntry.indexDeltaMs = +(afterIndexDelta - afterAdmissionPrep).toFixed(2);
          activationEntry.accountingMs = +(finishedCallback - afterIndexDelta).toFixed(2);
          activationEntry.admissionJobs = jobs.length;
        }
      },
      (tile, mutation) => {
        const baseKey = semanticTileKey(tile.address);
        const keys = new Set(this.buildingRenderKeys.get(baseKey) ?? []);
        for (const key of keys) this.planner.deactivateTile(key);
        this.buildingRenderKeys.delete(baseKey);
        for (let index = this.buildingAdmissionQueue.length - 1; index >= 0; index -= 1) {
          if (this.buildingAdmissionQueue[index].baseKey === baseKey) {
            this.buildingAdmissionQueue.splice(index, 1);
          }
        }
        for (let index = this.representationQueue.length - 1; index >= 0; index -= 1) {
          if (this.representationQueue[index].baseKey === baseKey) {
            this.representationQueue.splice(index, 1);
          }
        }
        for (const feature of tile.features) {
          for (const building of feature.buildings) {
            if (!this.buildings.graph.hasBuilding(building.id)) {
              this.representationResolver.forget(building.id);
            }
            for (const part of building.parts ?? []) {
              if (!this.buildings.graph.hasPart(part.id)) {
                this.representationResolver.forget(part.id);
              }
            }
          }
          for (const part of feature.parts) {
            if (!this.buildings.graph.hasPart(part.id)) {
              this.representationResolver.forget(part.id);
            }
          }
        }
        this.lastBuildingMutationMs = this.now();
        this.buildingIndex.applyMutation(mutation);
        this.invalidateGeneratedForMutation(mutation);
        this.syncBuildingIndexStats();
        this.scheduleGeneratedRefresh();
      },
      undefined,
      coverage("buildings"),
      urbanConfig.enabled && urbanConfig.useCompiledTiles ? urbanConfig.mode : "legacy"
    );
  }

  private get buildingLayerOff(): boolean {
    return !this.layers.overtureBuildings;
  }

  private get admitting(): boolean {
    return (
      !this.config.isolation.renderingSuppressed && !this.lifecycleFrozen && !this.buildingLayerOff
    );
  }

  /** Premium OSM coverage changed on the render thread. */
  applyOsmCoverage(delta: OsmCoverageDelta): void {
    this.osm.apply(delta);
  }

  /**
   * Replace the layer switches. Turning a building layer off RELEASES its
   * render products; turning it back on re-admits from the resident semantic
   * tiles, so nothing is re-fetched or re-decoded.
   */
  setLayers(layers: BuildingLayerState): void {
    const previous = this.layers;
    this.layers = { ...layers };
    const changed = (Object.keys(layers) as (keyof BuildingLayerState)[]).some(
      (key) => previous[key] !== layers[key]
    );
    if (!changed) return;
    this.planner.clearAll();
    this.buildingAdmissionQueue.length = 0;
    this.representationQueue.length = 0;
    this.buildingRenderKeys.clear();
    if (layers.overtureBuildings) this.requeueBuildingAdmissions();
  }

  /** Benchmark capture: keep what is admitted, stop every lifecycle mutation. */
  freeze(frozen: boolean): void {
    this.lifecycleFrozen = frozen;
  }

  /**
   * One tick: residency, then admissions, generated fill and representation
   * changes until `budgetMs` of wall time is spent.
   */
  update(frame: BuildingPipelineFrame, budgetMs = 8): void {
    if (this.destroyed || this.config.isolation.inert) return;
    const startedAt = this.now();
    const deadline = startedAt + budgetMs;
    const { positions, groundMetresPerPixel, radius } = frame;
    this.roads.update(positions, groundMetresPerPixel, radius);
    if (!this.config.isolation.buildingsUnstreamed && !this.lifecycleFrozen) {
      this.buildings.update(positions, groundMetresPerPixel, radius);
    }
    if (!this.config.isolation.renderingSuppressed) this.planner.setRepresentationCaps(frame.caps);
    const accepting = () => frame.uploadBacklog < 6 && this.now() < deadline;
    const premiumMatch = (nowMs: number) =>
      this.config.osmTilesetPresent
        ? (building: SemanticBuilding) =>
            this.representationResolver.resolve(building.id, this.osm.matches(building), nowMs) ===
            "premium"
        : (building: SemanticBuilding) =>
            this.representationResolver.resolve(building.id, false, nowMs) === "premium";

    if (this.admitting) {
      while (accepting()) {
        const admission = this.buildingAdmissionQueue.shift();
        if (admission) {
          this.planner.activateTile(
            admission.key,
            admission.feature,
            this.config.osmTilesetPresent,
            premiumMatch(this.now()),
            this.renderOwnershipFor(admission.key)
          );
          continue;
        }
        // A parked admission completes only once the queue is empty.
        if (!this.planner.pumpDeferredAdmissions()) break;
      }
    }

    const nowMs = this.now();
    if (
      this.admitting &&
      this.generatedRefreshDirty &&
      this.buildingAdmissionQueue.length === 0 &&
      nowMs - this.lastBuildingMutationMs >= GENERATED_QUIET_WINDOW_MS
    ) {
      // Every authoritative tile is folded into the index when it activates
      // and released when it deactivates, so the index is always current.
      this.syncBuildingIndexStats();
      this.generatedProfile.quietWindowEligible += 1;
      this.generatedProfile.wavesStarted += 1;
      this.generatedWaveActive = true;
      if (this.generatedDirtySinceMs !== null) {
        this.generatedProfile.dirtyWaitTotalMs += nowMs - this.generatedDirtySinceMs;
        this.generatedDirtySinceMs = null;
      }
      // The old wave (every active key, whatever changed) is retained as the
      // DEV oracle arm so exact invalidation can be A/B'd against it.
      this.generatedRefreshQueue = generatedInvalidationArm.forceGlobalRefresh
        ? [...this.roadFeatures.keys()]
        : [...this.generatedScheduler.dirtyKeys];
      this.generatedProfile.roadQueueBuilds += 1;
      this.generatedProfile.roadFeaturesQueued += this.generatedRefreshQueue.length;
      this.generatedProfile.roadQueueBuildMs += this.now() - nowMs;
      this.generatedRefreshDirty = false;
    }
    while (this.admitting && accepting()) {
      const generatedKey = this.generatedRefreshQueue.shift();
      if (!generatedKey) break;
      this.refreshGeneratedBuildings(generatedKey);
    }

    const coverageChanged = this.osm.revision !== this.osmCoverageRevision;
    const representationTimerDue =
      this.representationResolver.hasPendingTransitions &&
      nowMs - this.lastRepresentationEvaluationMs >= REPRESENTATION_INTERVAL_MS;
    if (
      !this.config.isolation.renderingSuppressed &&
      !this.lifecycleFrozen &&
      this.config.osmTilesetPresent &&
      (coverageChanged || representationTimerDue) &&
      this.representationQueue.length === 0
    ) {
      this.osmCoverageRevision = this.osm.revision;
      this.lastRepresentationEvaluationMs = nowMs;
      for (const tile of this.buildings.activeTiles) {
        const baseKey = semanticTileKey(tile.address);
        for (let featureIndex = 0; featureIndex < tile.features.length; featureIndex += 1) {
          this.representationQueue.push(
            ...splitBuildingAdmissionsCached(
              baseKey,
              tile.features[featureIndex],
              featureIndex,
              this.includeParts(tile.features[featureIndex])
            )
          );
        }
      }
    }
    // Representation refinement yields to first admissions.
    while (this.admitting && this.buildingAdmissionQueue.length === 0 && accepting()) {
      const representation = this.representationQueue.shift();
      if (!representation) break;
      this.planner.activateTile(
        representation.key,
        representation.feature,
        true,
        premiumMatch(this.now()),
        this.renderOwnershipFor(representation.key)
      );
    }
    this.lastTickMs = this.now() - startedAt;
    this.maxTickMs = Math.max(this.maxTickMs, this.lastTickMs);
  }

  /** Total resident buildings: the night ladder's regional emission reads it. */
  get buildingCount(): number {
    return this.buildings.graph.buildingCount;
  }

  get telemetry(): BuildingPipelineTelemetry {
    return {
      roadStream: this.roads.stats,
      roadLifecycle: this.roads.lifecycleTelemetry,
      activeRoadTileUrls: this.roads.activeTileUrls,
      roadSegments: this.roads.graph.segmentCount,
      connectors: this.roads.graph.connectorCount,
      buildingStream: this.buildings.stats,
      buildingLifecycle: this.buildings.lifecycleTelemetry,
      activeBuildingTileUrls: this.buildings.activeTileUrls,
      buildingCount: this.buildings.graph.buildingCount,
      partCount: this.buildings.graph.partCount,
      blueprintCount: this.buildings.graph.blueprintCount,
      effectiveUrbanMode: this.buildings.effectiveUrbanMode,
      admissionQueue: this.buildingAdmissionQueue.length,
      representationQueue: this.representationQueue.length,
      deferredAdmissions: this.planner.deferredAdmissions,
      planner: this.planner.stats,
      plannerLifecycle: this.planner.lifecycleTelemetry,
      ownership: { ...buildingOwnershipTelemetry },
      representationCounts: { ...this.representationResolver.counts },
      premiumMatchedIdentities: this.osm.size,
      lazyMisses: this.lazyMisses,
      readyInconsistencies: this.readyInconsistencies,
      generatedFillProfile: {
        ...this.generatedProfile,
        residentRoadFeatures: this.roadFeatures.size,
        ...fallbackQueryStats
      },
      generatedFallbackDistribution: this.generatedFallbackDistribution(),
      roadClearancePreparation: {
        ...roadClearancePrepareDistribution(),
        uniqueRoadTileObjects: this.uniqueRoadTileObjects,
        uniqueRoadFeatureKeys: this.roadTileObjectsByKey.size,
        repeatedPreparationsForSameFeature:
          this.uniqueRoadTileObjects - this.roadTileObjectsByKey.size
      },
      lastTickMs: this.lastTickMs,
      maxTickMs: this.maxTickMs
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.roads.destroy();
    this.buildings.destroy();
    this.planner.clearAll();
    this.representationResolver.clear();
    this.buildingAdmissionQueue.length = 0;
    this.representationQueue.length = 0;
    this.buildingRenderKeys.clear();
    this.roadFeatureKeys.clear();
    this.roadFeatures.clear();
    this.generatedBuildings.clear();
    this.buildingIndex.clear();
    this.generatedRefreshQueue.length = 0;
    this.generatedScheduler.clear();
    this.generatedRoadRevisions.clear();
  }

  /** U1 transports c2 parts as semantics but deliberately renders the legacy parent set. */
  private includeParts(feature: BuildingGraphTile): boolean {
    return feature.compiledUrban?.compilerVersion !== "u1";
  }

  /**
   * Ordinary-render ownership for one render-admission key.
   *
   * Render keys are `<z>/<x>/<y>:<featureIndex>:<jobIndex>` and graph keys are
   * `<z>/<x>/<y>:<featureIndex>`, so the graph key is the render key without its last segment.
   */
  private renderOwnershipFor(renderKey: string): BuildingRenderOwnership {
    const lastSeparator = renderKey.lastIndexOf(":");
    if (lastSeparator <= 0) return { disowned: EMPTY_RENDER_DISOWNED, revision: 0 };
    return this.buildings.graph.renderOwnership(renderKey.slice(0, lastSeparator));
  }

  private requeueBuildingAdmissions(): void {
    for (const tile of this.buildings.activeTiles) {
      const baseKey = semanticTileKey(tile.address);
      const keys: string[] = [];
      for (let featureIndex = 0; featureIndex < tile.features.length; featureIndex += 1) {
        const jobs = splitBuildingAdmissionsCached(
          baseKey,
          tile.features[featureIndex],
          featureIndex,
          this.includeParts(tile.features[featureIndex])
        );
        for (const job of jobs) keys.push(job.key);
        this.buildingAdmissionQueue.push(...jobs);
      }
      this.buildingRenderKeys.set(baseKey, keys);
    }
  }

  private generatedFallbackDistribution(): Record<string, number> {
    const sorted = [...this.fallbackSamples].sort((left, right) => left - right);
    const at = (fraction: number): number =>
      sorted.length === 0
        ? 0
        : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
    return {
      count: sorted.length,
      totalMs: +sorted.reduce((sum, value) => sum + value, 0).toFixed(3),
      p50: +at(0.5).toFixed(3),
      p95: +at(0.95).toFixed(3),
      p99: +at(0.99).toFixed(3),
      max: sorted.length === 0 ? 0 : +sorted[sorted.length - 1].toFixed(3)
    };
  }

  /**
   * Registers a road feature as a generated region with the dependency
   * scheduler. The road revision is the tile object identity counter: the
   * streamer hands a fresh feature object per activation.
   */
  private registerGeneratedRegion(key: string): void {
    const roadTile = this.roadFeatures.get(key);
    if (!roadTile) return;
    const bounds = roadTileBounds(roadTile);
    if (!bounds) return;
    const revision = (this.generatedRoadRevisions.get(key) ?? 0) + 1;
    this.generatedRoadRevisions.set(key, revision);
    this.generatedScheduler.activateRegion(
      { key, bounds, roadSegmentCount: roadTile.segments.length, roadRevision: revision },
      this.now()
    );
    this.generatedScheduler.applyGlobalBuildingCount(
      this.buildings.graph.buildingCount,
      this.now()
    );
  }

  /**
   * Translates one authoritative building delta into exact generated
   * invalidation. Each op is applied by full footprint extent so a building
   * reaching a region only through the obstacle bins is not missed.
   */
  private invalidateGeneratedForMutation(mutation: BuildingGraphMutation): void {
    const nowMs = this.now();
    for (const op of mutation.ops) {
      const extent = footprintExtent(op.building.footprint.polygons);
      if (!extent) continue;
      this.generatedProfile.dependencyKeysDirtied +=
        this.generatedScheduler.invalidateBuildingExtent(extent, nowMs);
    }
    // The global density term: a no-op unless the count crosses a regime boundary.
    this.generatedProfile.dependencyKeysDirtied += this.generatedScheduler.applyGlobalBuildingCount(
      this.buildings.graph.buildingCount,
      nowMs
    );
  }

  private scheduleGeneratedRefresh(): void {
    this.generatedProfile.buildingMutations += 1;
    if (this.generatedRefreshQueue.length > 0) {
      // Dirty state lives in the scheduler rather than in this array, so
      // clearing it drops nothing: a pending region stays pending.
      this.generatedProfile.queueClears += 1;
      this.generatedProfile.pendingKeysDropped += this.generatedRefreshQueue.length;
      if (this.generatedWaveActive) {
        this.generatedProfile.wavesSuperseded += 1;
        this.generatedWaveActive = false;
      }
    }
    if (this.generatedDirtySinceMs === null) this.generatedDirtySinceMs = this.now();
    this.generatedRefreshDirty = true;
    this.generatedRefreshQueue.length = 0;
  }

  private refreshGeneratedBuildings(key: string): void {
    if (this.config.isolation.renderingSuppressed) return;
    const roadTile = this.roadFeatures.get(key);
    if (!roadTile) return;
    const bounds = roadTileBounds(roadTile);
    if (!bounds) return;
    // Exact reuse: the stored result stays valid while the region is clean,
    // because every input that can alter its output propagates dirt to it.
    if (
      !generatedInvalidationArm.forceGlobalRefresh &&
      this.generatedScheduler.hasValidCertificate(key) &&
      this.generatedBuildings.has(key)
    ) {
      this.generatedScheduler.recordCertificateHit(this.generatedBuildings.get(key)?.length === 0);
      this.generatedProfile.certificateHits += 1;
      if ((this.generatedBuildings.get(key)?.length ?? 0) > 0) {
        this.generatedProfile.resultCacheHits += 1;
      }
      return;
    }
    const evaluation = generatedInvalidationArm.forceGlobalRefresh
      ? undefined
      : this.generatedScheduler.beginEvaluation(key);
    this.generatedProfile.exactRecomputes += 1;
    if (!this.seenRoadTiles.has(roadTile)) {
      this.seenRoadTiles.add(roadTile);
      this.uniqueRoadTileObjects += 1;
      this.roadTileObjectsByKey.set(key, (this.roadTileObjectsByKey.get(key) ?? 0) + 1);
    }
    const localLookupStartedAt = this.now();
    // Broad population signal only; the geometric obstacle set is resolved per candidate.
    const localRealCount = localCountArm.useLegacyQuery
      ? this.localBuildingsForBounds(bounds).length
      : this.countBuildingsForBounds(bounds);
    if (localCountArm.verify) {
      const reference = this.localBuildingsForBounds(bounds).length;
      const candidate = localCountArm.useLegacyQuery
        ? this.countBuildingsForBounds(bounds)
        : localRealCount;
      if (reference !== candidate) this.generatedProfile.localCountMismatches += 1;
    }
    this.generatedProfile.localLookupMs += this.now() - localLookupStartedAt;
    this.generatedProfile.localRealMatched += localRealCount;
    const totalReal = this.buildings.graph.buildingCount;
    const fallbackStartedAt = this.now();
    const roadSupportedPopulation =
      roadTile.segments.length >= 180 ? Math.min(10_000, roadTile.segments.length * 12) : 0;
    const generated = roadAwareFallbackBuildings(roadTile, {
      populationDensity:
        totalReal < 25 ? roadSupportedPopulation : Math.min(25_000, totalReal * 1.5),
      realBuildingCount: localRealCount,
      // Preserve the old candidate universe exactly: the generator may only see
      // authoritative buildings that the previous road-bounds selection would
      // also have included.
      queryRealBuildings: (candidateBounds) =>
        this.queryObstacleCandidates(candidateBounds).filter((building) =>
          buildingIntersectsBounds(building, bounds)
        ),
      maximumBuildings: localRealCount === 0 ? 96 : localRealCount < 20 ? 48 : 16,
      // The generator independently rejects bridge/tunnel/indoor corridors and
      // known-footprint cells; dedicated hydrology/slope/airport masks do not
      // exist in this runtime, so the fill stays deliberately bounded.
      placementAllowed: () => true
    });
    const fallbackElapsed = this.now() - fallbackStartedAt;
    this.generatedProfile.fallbackGenerationMs += fallbackElapsed;
    if (this.fallbackSamples.length < 5_000) this.fallbackSamples.push(fallbackElapsed);
    this.generatedProfile.refreshes += 1;
    this.generatedProfile.generatedCreated += generated.length;
    // Close the evaluation before installing: a dependency that mutated while
    // the generator ran has already requeued the region, so this is stale.
    if (evaluation) {
      const accepted = this.generatedScheduler.completeEvaluation(
        key,
        evaluation.epoch,
        evaluation.density
      );
      if (!accepted) {
        this.generatedProfile.staleEvaluationRetries += 1;
        return;
      }
    }
    this.generatedBuildings.set(key, generated);
    const activationStartedAt = this.now();
    this.planner.activateTile(`generated:${key}`, { buildings: generated, parts: [] }, false);
    this.generatedProfile.rendererActivationMs += this.now() - activationStartedAt;
    if (this.generatedRefreshQueue.length === 0) {
      if (this.generatedWaveActive) {
        this.generatedProfile.wavesCompleted += 1;
        this.generatedWaveActive = false;
      }
      this.lastBuildingMutationMs = this.now();
    }
  }

  private static obstacleCellKeys(bounds: GeographicBounds): string[] {
    const cell = 0.002;
    const keys: string[] = [];
    const minX = Math.floor(bounds.minLongitude / cell);
    const maxX = Math.floor(bounds.maxLongitude / cell);
    const minY = Math.floor(bounds.minLatitude / cell);
    const maxY = Math.floor(bounds.maxLatitude / cell);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) keys.push(`${x}:${y}`);
    }
    return keys;
  }

  /** Complete bbox-overlap candidate set for one generated placement. */
  private queryObstacleCandidates(bounds: GeographicBounds): SemanticBuilding[] {
    const seen = new Set<SemanticBuilding>();
    for (const key of BuildingPipeline.obstacleCellKeys(bounds)) {
      const bucket = this.buildingIndex.obstacleBucket(key);
      if (!bucket) continue;
      for (const building of bucket) seen.add(building);
    }
    return [...seen];
  }

  /** Mirror the index's own counters into the generated profile. */
  private syncBuildingIndexStats(): void {
    const stats = this.buildingIndex.stats;
    this.generatedProfile.indexFullRebuilds = stats.fullRebuilds;
    this.generatedProfile.indexFullRebuildBuildingsScanned = stats.fullRebuildBuildingsScanned;
    this.generatedProfile.indexTileAdds = stats.tileAdds;
    this.generatedProfile.indexTileRemoves = stats.tileRemoves;
    this.generatedProfile.indexBuildingsAdded = stats.buildingsAdded;
    this.generatedProfile.indexBuildingsRemoved = stats.buildingsRemoved;
    this.generatedProfile.indexBinsTouchedAdd = stats.binsTouchedAdd;
    this.generatedProfile.indexBinsTouchedRemove = stats.binsTouchedRemove;
    this.generatedProfile.indexMaintenanceMs = stats.maintenanceMs;
    this.generatedProfile.indexBuildingsScanned = stats.fullRebuildBuildingsScanned;
    this.generatedProfile.indexRebuilds = stats.fullRebuilds;
  }

  /**
   * Exact count of buildings the coarse population query would return,
   * without building the matched array. A coarse cell holds a building because
   * its first footprint vertex falls in that cell, so a cell wholly inside the
   * query bounds contributes its cardinality without per-building work; cells
   * straddling the boundary keep the exact predicate.
   */
  private countBuildingsForBounds(bounds: GeographicBounds): number {
    const startedAt = this.now();
    // A borderline interior call falls through to the exact predicate, which is
    // always correct, so the guard can only cost speed and never correctness.
    const EPSILON = 1e-9;
    let total = 0;
    let cellsVisited = 0;
    let interiorCells = 0;
    let boundaryCells = 0;
    let interiorAggregated = 0;
    let boundaryInspected = 0;
    const maxX = Math.floor(bounds.maxLongitude * 100) + 1;
    const maxY = Math.floor(bounds.maxLatitude * 100) + 1;
    for (let x = Math.floor(bounds.minLongitude * 100) - 1; x <= maxX; x += 1) {
      const cellMinLongitude = x / 100;
      const cellMaxLongitude = (x + 1) / 100;
      const longitudeInterior =
        cellMinLongitude - EPSILON >= bounds.minLongitude &&
        cellMaxLongitude + EPSILON <= bounds.maxLongitude;
      for (let y = Math.floor(bounds.minLatitude * 100) - 1; y <= maxY; y += 1) {
        const cell = `${x}:${y}`;
        const size = this.buildingIndex.localityBucketSize(cell);
        if (size === 0) continue;
        cellsVisited += 1;
        const cellMinLatitude = y / 100;
        const cellMaxLatitude = (y + 1) / 100;
        const interior =
          longitudeInterior &&
          cellMinLatitude - EPSILON >= bounds.minLatitude &&
          cellMaxLatitude + EPSILON <= bounds.maxLatitude;
        if (interior) {
          interiorCells += 1;
          interiorAggregated += size;
          total += size;
          continue;
        }
        boundaryCells += 1;
        for (const building of this.buildingIndex.localityBucket(cell)) {
          boundaryInspected += 1;
          if (buildingIntersectsBounds(building, bounds)) total += 1;
        }
      }
    }
    const profile = this.generatedProfile;
    profile.localCountQueries += 1;
    profile.localCountCellsVisited += cellsVisited;
    profile.localCountInteriorCells += interiorCells;
    profile.localCountBoundaryCells += boundaryCells;
    profile.localCountInteriorBuildingsAggregated += interiorAggregated;
    profile.localCountBoundaryBuildingsInspected += boundaryInspected;
    profile.localCountMatches += total;
    profile.localCountMs += this.now() - startedAt;
    return total;
  }

  private localBuildingsForBounds(bounds: GeographicBounds): SemanticBuilding[] {
    const result = new Map<string, SemanticBuilding>();
    for (
      let x = Math.floor(bounds.minLongitude * 100) - 1;
      x <= Math.floor(bounds.maxLongitude * 100) + 1;
      x += 1
    ) {
      for (
        let y = Math.floor(bounds.minLatitude * 100) - 1;
        y <= Math.floor(bounds.maxLatitude * 100) + 1;
        y += 1
      ) {
        for (const building of this.buildingIndex.localityBucket(`${x}:${y}`)) {
          if (buildingIntersectsBounds(building, bounds)) result.set(building.id, building);
        }
      }
    }
    return [...result.values()];
  }
}
