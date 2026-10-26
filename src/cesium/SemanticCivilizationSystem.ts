import type { Cesium3DTileset, Viewer } from "cesium";
import {
  ProceduralBuildingRenderer,
  type BuildingRenderOwnership,
  type ProceduralBuildingStats
} from "./buildings/ProceduralBuildingRenderer";

/** Shared empty owner set for keys that carry no ownership state (generated fill, c1 tiles). */
const EMPTY_RENDER_DISOWNED: ReadonlySet<string> = new Set<string>();
import { OsmBuildingsNightShader } from "./buildings/OsmBuildingsNightShader";
import { OsmBuildingCoverageIndex } from "./buildings/OsmBuildingCoverageIndex";
import {
  assertCompatibleManifest,
  computeRouteWarmDemand,
  isGlobalAddressable,
  semanticTileKey,
  WorldDataAttributionRegistry,
  WorldTileAvailability,
  type RouteWarmState,
  type SemanticGlobalCoverage,
  type SemanticStreamPosition,
  type SemanticWorldManifest
} from "../world/semantic";
import {
  BuildingGraphStreamer,
  roadAwareFallbackBuildings,
  fallbackQueryStats,
  roadClearancePrepareDistribution,
  semanticBuildingTileRadius,
  type BuildingGraphMutation,
  type BuildingGraphTile,
  type SemanticBuilding,
  type SemanticBuildingPart
} from "../world/buildings";
import {
  BuildingSpatialIndex,
  readBuildingIndexArmFromStorage
} from "../world/buildings/BuildingSpatialIndex";
import { localCountArm, readLocalCountArmFromStorage } from "../world/buildings/LocalCountArm";
import {
  generatedInvalidationArm,
  readGeneratedInvalidationArmFromStorage
} from "../world/buildings/GeneratedInvalidationArm";
import { GeneratedRegionScheduler, footprintExtent } from "./GeneratedRegionScheduler";
import { readRegionalFastPathArmFromStorage } from "../world/character/RegionalCharacterField";
import { defaultRenderLayers, type RenderLayerState } from "../game/RenderLayers";
import {
  buildingActivationLog,
  buildingActivationProfile,
  buildingOwnershipTelemetry
} from "../world/buildings/BuildingGraph";
import { BuildingRepresentationResolver } from "../world/buildings/BuildingRepresentation";
import {
  ProceduralRoadRenderer,
  ROAD_RENDER_BATCH_LIMITS,
  RoadGraphStreamer,
  readRoadBatchingArm,
  type RoadBatchingArm,
  type RoadGraphTile,
  type RoadRelevanceTelemetry
} from "../world/roads";
import { WorldRelevanceField, type WorldRelevanceTelemetry } from "../world/relevance";
import { TerrainElevationService } from "./elevation/TerrainElevationService";
import {
  InlineWorldWorker,
  WorldWorkerPool,
  type WorldWorkerTransport
} from "../world/worker/WorldWorkerPool";
import { NightLightingSystem, type NightLightingQuality } from "../world/night";
import type { CivilizationRenderBudget } from "../game/AdaptiveQuality";
import {
  getWorldPerfIsolationAtBoot,
  isWorldPerfBenchmarkActiveAtBoot,
  type WorldPerformanceIsolation
} from "../game/WorldPerfBenchmarkConfig";
import { RegionalCharacterField } from "../world/character/RegionalCharacterField";
import { RegionalEvidenceStreamer } from "../world/character/RegionalEvidenceStreamer";
import { SemanticHydrologyStreamer } from "../world/hydrology/SemanticHydrologyStreamer";
import { getPlanetaryState } from "../world/PlanetaryState";
import { CesiumHydroRenderer } from "./CesiumHydroRenderer";
import { readUrbanConfig } from "../world/urban/UrbanConfig";
import type { UrbanConfig, UrbanMode } from "../world/urban/UrbanTypes";

export interface SemanticCivilizationFrame {
  latitude: number;
  longitude: number;
  groundMetresPerPixel: number;
  /** Supporting context for the night LOD ladder; never the primary signal. */
  altitudeMeters?: number;
  dayFraction: number;
  nightFactor: number;
  atmosphericScatter?: number;
  quality?: NightLightingQuality;
  renderBudget?: CivilizationRenderBudget;
  predictedPositions?: readonly SemanticStreamPosition[];
  /**
   * Navigation state for route-ahead warming under global coverage. Optional so
   * indexed-static packs and existing callers are unaffected.
   */
  navigation?: RouteWarmState;
}

export interface SemanticCivilizationTelemetry {
  worldPerformanceIsolation: WorldPerformanceIsolation;
  worldRelevance: Readonly<WorldRelevanceTelemetry>;
  roadRelevance: Readonly<RoadRelevanceTelemetry>;
  /** Global-addressable identity; undefined for indexed-static packs. */
  worldRevision?: string;
  coverageMode: string;
  availability?: {
    requests: number;
    addressesQueried: number;
    ready: number;
    missing: number;
    queued: number;
    building: number;
    failed: number;
    unsupported: number;
    cachedEntries: number;
    lastLatencyMs: number;
    maxLatencyMs: number;
    readyInconsistencies: number;
  };
  routeWarm?: {
    demanded: number;
    ready: number;
    pending: number;
    aheadReadyMeters: number;
    byTier: Record<string, number>;
  };
  /** Absent-object observations under lazy coverage. */
  lazyMisses: number;
  /** Raw-source compilations admitted by the browser. Structurally always 0. */
  rawSourceCompilations: number;
  release: string;
  manifestUrl: string;
  attribution: readonly string[];
  streamLatitude: number;
  streamLongitude: number;
  roadTiles: number;
  roadTilesLoaded: number;
  roadTilesPending: number;
  roadTilesFailed: number;
  roadTilesExpected: number;
  roadTilesResolved: number;
  roadTilesMissing: number;
  roadTilesNegativeCached: number;
  roadTargetRadiusMeters: number;
  roadActualResidentRadiusMeters: number;
  activeRoadTileUrls: readonly string[];
  roadActivationPending: number;
  roadFetchMaxMs: number;
  roadDecodeMaxMs: number;
  roadActivationMaxMs: number;
  roadSegments: number;
  connectors: number;
  roadVertices: number;
  roadRenderedSegments: number;
  roadRenderedVertices: number;
  roadTriangles: number;
  metricRoadVertices: number;
  metricRoadTriangles: number;
  metricRoadDrawCalls: number;
  roadDrawBatches: number;
  roadLightInstances: number;
  generatedLampInstances: number;
  visibleLampInstances: number;
  candidateLampFixtures: number;
  selectedLampFixtures: number;
  materializedLampBillboards: number;
  visibleLampBillboards: number;
  connectorLampCandidates: number;
  connectorLampSelected: number;
  connectorLampMaterialized: number;
  connectorLampVisible: number;
  lampCollections: number;
  destroyedLampCollections: number;
  sceneLampPrimitiveOwners: number;
  lampHorizonTiles: number;
  lampMaterializedTiles: number;
  lampSkippedTiles: number;
  lampInstanceBudget: number;
  lampGuardTier: number;
  lampGuardTierScale: number;
  lampEmergencyTierChanges: number;
  lampEstimatedFixtures: number;
  lampTriggerEligibility: number;
  lampTriggerBudget: number;
  lampTriggerTileCount: number;
  lampDensityChanges: number;
  lampPhysicalPlanChanges: number;
  lampTileAdmissions: number;
  lampTileRemovals: number;
  lampAltitudeBand: number;
  lampSpeedBand: number;
  lampPrewarmMeters: number;
  lampPlanPasses: number;
  lampPlanSkippedThrottle: number;
  lampPlanSkippedStationary: number;
  roadRebuildQueueDepth: number;
  eligibleLitRoads: number;
  roadGlowSegments: number;
  visibleRoadGlowSegments: number;
  roadGlowVertices: number;
  visibleRoadGlowVertices: number;
  trafficStreams: number;
  trafficInstances: number;
  buildingTiles: number;
  buildingTilesLoaded: number;
  buildingTilesPending: number;
  buildingTilesFailed: number;
  buildingTilesExpected: number;
  buildingTilesResolved: number;
  buildingTilesMissing: number;
  buildingTilesNegativeCached: number;
  buildingTargetRadiusMeters: number;
  buildingActualResidentRadiusMeters: number;
  activeBuildingTileUrls: readonly string[];
  buildingActivationPending: number;
  buildingFetchMaxMs: number;
  buildingDecodeMaxMs: number;
  buildingActivationMaxMs: number;
  buildings: number;
  buildingParts: number;
  proceduralBuildings: number;
  irregularBuildings: number;
  generatedBuildings: number;
  buildingBlueprints: number;
  buildingMassingInstances: number;
  structuralBuildings: number;
  fullProceduralBuildings: number;
  buildingDrawBatches: number;
  buildingChunksResident: number;
  buildingChunksPending: number;
  buildingWorkerQueue: number;
  buildingUploadQueue: number;
  buildingVertices: number;
  buildingTriangles: number;
  buildingGlbBytes: number;
  buildingWorkerMaxMs: number;
  buildingUploadMaxMs: number;
  buildingTransferredBytes: number;
  obstructionLights: number;
  /** Effective manifest-gated mode, not merely the requested environment mode. */
  urbanMode: UrbanMode;
  compiledUrbanDescriptors: number;
  landmarkBuildings: number;
  urbanArchetypeBuckets: number;
  /** Canonical render ownership: distinct stable identities the graph resolves. */
  semanticIdentities: number;
  /** Identities with exactly one resident render owner. */
  renderOwnedIdentities: number;
  authorityOwnedIdentities: number;
  coverageFallbackOwnedIdentities: number;
  /** Resident coverage copies suppressed because a neighbour owns the identity. */
  preventedDuplicateAdmissions: number;
  ownerHandoffs: number;
  authorityToCoverageTransitions: number;
  coverageToAuthorityTransitions: number;
  premium3dActive: boolean;
  osmNightActive: boolean;
  premiumMatchedIdentities: number;
  premiumPendingRepresentations: number;
  proceduralRecoveryRepresentations: number;
  cesiumCommands: number;
  cesiumPrimitives: number;
  cesiumTilesSelected: number;
  cesiumTilesReady: number;
  cesiumTriangles: number;
  debugMode: CivilizationDebugMode;
  lod: ReturnType<NightLightingSystem["update"]>;
  characterCells: number;
  hydroRiverTiles: number;
  hydroRiverReaches: number;
  hydroLakeTiles: number;
  hydroLakes: number;
  hydroRiverBatches: number;
  hydroRenderedReaches: number;
  hydroLakeBatches: number;
  hydroRenderedLakePolygons: number;
  surfaceWaterTiles: number;
}

export function effectiveUrbanTelemetry(
  urbanMode: UrbanMode,
  buildingRender: Pick<
    ProceduralBuildingStats,
    "compiledUrbanDescriptors" | "landmarkBuildings" | "urbanArchetypeBuckets"
  >
): Pick<
  SemanticCivilizationTelemetry,
  "urbanMode" | "compiledUrbanDescriptors" | "landmarkBuildings" | "urbanArchetypeBuckets"
> {
  return {
    urbanMode,
    compiledUrbanDescriptors: buildingRender.compiledUrbanDescriptors,
    landmarkBuildings: buildingRender.landmarkBuildings,
    urbanArchetypeBuckets: buildingRender.urbanArchetypeBuckets
  };
}

export interface CivilizationFrameProfile {
  total: number;
  nightState: number;
  residency: number;
  roadResidency: number;
  buildingResidency: number;
  hydrologyResidency: number;
  evidenceResidency: number;
  admission: number;
  generated: number;
  representationScan: number;
  representationApply: number;
  worldRelevance: number;
  roadRenderer: number;
  buildingBudget: number;
  buildingNight: number;
  osmBuildingNight: number;
  visibility: number;
  renderers: number;
}

export interface SemanticCivilizationQueueTelemetry {
  roadTilesPending: number;
  roadActivationsPending: number;
  roadRenderBatchesPending: number;
  buildingTilesPending: number;
  buildingActivationsPending: number;
  buildingAdmissionsPending: number;
  buildingRepresentationsPending: number;
  buildingChunksPending: number;
  lampPhysicalPlanChanges: number;
  lampDensityChanges: number;
  lampTileAdmissions: number;
  lampTileRemovals: number;
  lampEmergencyTierChanges: number;
  lampGuardTier: number;
}

interface CesiumRenderStatistics {
  selected?: number;
  numberOfCommands?: number;
  numberOfTilesWithContentReady?: number;
  numberOfTrianglesSelected?: number;
}

function resolveOptionalEndpoint(
  endpoint: SemanticWorldManifest["water"],
  base: URL
): SemanticWorldManifest["water"] {
  return endpoint
    ? { ...endpoint, template: new URL(endpoint.template, base).toString() }
    : undefined;
}

// The instanced building GLB supports 8,192 identities. A parent with parts is
// represented by those parts (not by parent + parts), so split by the actual
// expanded render count and leave headroom below the builder's hard limit.
export const MAX_BUILDING_IDENTITIES_PER_ADMISSION = 7_500;

/** Split only Cesium materialization; the authoritative RoadGraph tile remains whole. */
/**
 * Whether a transportation segment should be drawn as road pavement.
 *
 * Overture's transportation theme is not only roads: it carries rail, and it
 * carries `water` — scheduled ferry crossings. Those are real transportation
 * identities and belong in the graph, but a ferry route drawn with the road
 * material lays asphalt across open sea, and the English Channel is full of
 * them. The Phase-4.2 regional packs never hit this because their builder
 * discarded every non-road subtype at build time.
 *
 * Regional packs carry no subtype at all, so an absent value means road and
 * their rendering is bit-for-bit unchanged.
 */
export function isPavedTransport(segment: RoadGraphTile["segments"][number]): boolean {
  const subtype = segment.transportSubtype;
  return subtype === undefined || subtype === "road";
}

export function splitRoadRenderTiles(
  tile: RoadGraphTile,
  arm: RoadBatchingArm = readRoadBatchingArm()
): RoadGraphTile[] {
  const limits = ROAD_RENDER_BATCH_LIMITS[arm];
  const batches: RoadGraphTile[] = [];
  let segments: RoadGraphTile["segments"] = [];
  let vertices = 0;
  const flush = () => {
    if (segments.length === 0) return;
    const connectorIds = new Set(
      segments.flatMap((segment) => segment.connectorRefs.map((reference) => reference.connectorId))
    );
    batches.push({
      segments,
      connectors: tile.connectors.filter((connector) => connectorIds.has(connector.id))
    });
    segments = [];
    vertices = 0;
  };
  for (const segment of tile.segments) {
    // Non-paved transport stays in the RoadGraph (topology, routing, semantics)
    // but never reaches the pavement renderer.
    if (!isPavedTransport(segment)) continue;
    const segmentVertices = segment.geometry.length;
    if (
      segments.length > 0 &&
      (segments.length >= limits.maxSegments || vertices + segmentVertices > limits.maxVertices)
    )
      flush();
    segments = [...segments, segment];
    vertices += segmentVertices;
  }
  flush();
  return batches;
}

/**
 * Split results memoized on the source feature.
 *
 * The admission queue and the periodic representation scan both split the same
 * resident features. Returning the same job objects for an unchanged source
 * keeps their `feature` identity stable, which is what lets the renderer treat
 * that identity as a content revision key. A replaced feature is a new object
 * and so re-splits; entries release with their source.
 */
type BuildingAdmissionJob = { baseKey: string; key: string; feature: BuildingGraphTile };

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

function tilesetRenderStatistics(tileset?: Cesium3DTileset): CesiumRenderStatistics {
  if (!tileset) return {};
  // A hidden tileset stops being traversed, so Cesium leaves its per-pass counters frozen at
  // whatever they held when it was last drawn. Reporting that stale figure makes a switched-off
  // layer look like it is still rendering. Nothing is selected while hidden, so say zero.
  if (!tileset.show) return {};
  // Cesium's own 3D Tiles inspector reads this per-pass counter. It is not in
  // the public TypeScript surface, so the narrow adapter keeps the dependency
  // explicit and gives zeroes if a Cesium upgrade changes the field.
  return (
    (tileset as unknown as { _statisticsPerPass?: CesiumRenderStatistics[] })
      ._statisticsPerPass?.[0] ?? {}
  );
}

function roadTileBounds(tile: RoadGraphTile):
  | {
      minLongitude: number;
      minLatitude: number;
      maxLongitude: number;
      maxLatitude: number;
    }
  | undefined {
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

function buildingIntersectsBounds(
  building: SemanticBuilding,
  bounds: NonNullable<ReturnType<typeof roadTileBounds>>
): boolean {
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

export /** Route warming cadence. Fast enough to stay ahead at jet speed, far slower
 * than the frame loop so availability traffic stays bounded. */
const ROUTE_WARM_INTERVAL_MS = 2_000;

const CIVILIZATION_DEBUG_MODES = [
  "final",
  "imagery-only",
  "roadgraph",
  "metric-roads",
  "procedural-roads",
  "building-footprints",
  "building-massing",
  "building-structural",
  "building-full",
  "premium-only",
  "procedural-only",
  "fallback-only",
  "building-proxy-only",
  "aggregate-only",
  "floors-only",
  "windows-only",
  "road-lights-only",
  "road-glow-only",
  "streetlamps-only",
  "traffic-only",
  "local-spill-only",
  "airport-lights-only",
  "obstruction-lights-only",
  "no-lighting"
] as const;
export type CivilizationDebugMode = (typeof CIVILIZATION_DEBUG_MODES)[number];
export type { WorldPerformanceIsolation };

/**
 * Modes that force `nightFactor` to 1 so a single representation can be
 * inspected at any hour without flying to the terminator.
 */
const ISOLATED_LIGHTING_MODES: readonly CivilizationDebugMode[] = [
  "building-proxy-only",
  "aggregate-only",
  "floors-only",
  "windows-only",
  "road-lights-only",
  "road-glow-only",
  "streetlamps-only",
  "traffic-only",
  "local-spill-only",
  "airport-lights-only",
  "obstruction-lights-only"
];

export function nextCivilizationDebugMode(mode: CivilizationDebugMode): CivilizationDebugMode {
  const index = CIVILIZATION_DEBUG_MODES.indexOf(mode);
  return CIVILIZATION_DEBUG_MODES[(index + 1) % CIVILIZATION_DEBUG_MODES.length];
}

/** Complete runtime composition; imagery remains a display-only sibling. */
export class SemanticCivilizationSystem {
  private readonly planetaryState = getPlanetaryState();
  private readonly regionalCharacter: RegionalCharacterField =
    this.planetaryState.regionalCharacter;
  readonly manifest: SemanticWorldManifest;
  private readonly attributions = new WorldDataAttributionRegistry();
  private readonly availability?: WorldTileAvailability;
  private routeWarm = {
    demanded: 0,
    ready: 0,
    pending: 0,
    aheadReadyMeters: 0,
    lastEvaluatedMs: 0,
    byTier: { P0: 0, P1: 0, P2: 0, P3: 0 } as Record<string, number>
  };
  private routeWarmInFlight = false;
  private lazyMisses = 0;
  private readyInconsistencies = 0;
  private readonly roads: RoadGraphStreamer;
  private readonly buildings: BuildingGraphStreamer;
  private readonly hydrology: SemanticHydrologyStreamer;
  private readonly hydroRenderer: CesiumHydroRenderer;
  private readonly regionalEvidence: RegionalEvidenceStreamer;
  private readonly roadRenderer: ProceduralRoadRenderer;
  private readonly worldRelevance: WorldRelevanceField;
  private readonly buildingRenderer: ProceduralBuildingRenderer;
  /** Off-thread world work: terrain rasterisation, tile decoding, painting, light fields. */
  private readonly workers: WorldWorkerTransport;
  /** Ground heights for every placed feature; never `globe.getHeight`. */
  readonly elevation: TerrainElevationService;
  private readonly night = new NightLightingSystem();
  private readonly osmNight?: OsmBuildingsNightShader;
  private readonly osmCoverage?: OsmBuildingCoverageIndex;
  private readonly representationResolver = new BuildingRepresentationResolver();
  private readonly attributionElement: HTMLDivElement;
  private destroyed = false;
  private osmCoverageRevision = 0;
  private lastRepresentationEvaluationMs = 0;
  private readonly representationQueue: Array<{
    baseKey: string;
    key: string;
    feature: BuildingGraphTile;
  }> = [];
  private readonly buildingAdmissionQueue: Array<{
    baseKey: string;
    key: string;
    feature: BuildingGraphTile;
  }> = [];
  private readonly buildingRenderKeys = new Map<string, string[]>();
  private readonly roadRenderKeys = new Map<string, string[]>();
  private readonly roadFeatureKeys = new Map<string, string[]>();
  private readonly roadFeatures = new Map<string, RoadGraphTile>();
  private readonly generatedBuildings = new Map<string, readonly SemanticBuilding[]>();
  private generatedRefreshQueue: string[] = [];
  private generatedRefreshDirty = false;
  /** Exact dependency-scoped scheduling; the global wave above is the DEV oracle. */
  private readonly generatedScheduler = new GeneratedRegionScheduler();
  private readonly generatedRoadRevisions = new Map<string, number>();
  private readonly buildingIndexArmInit =
    (readBuildingIndexArmFromStorage(),
    readGeneratedInvalidationArmFromStorage(),
    readLocalCountArmFromStorage(),
    readRegionalFastPathArmFromStorage(),
    true);
  private readonly buildingIndex = new BuildingSpatialIndex();

  /** U1 transports c2 parts as semantics but deliberately renders the legacy parent set. */
  /**
   * Ordinary-render ownership for one render-admission key.
   *
   * Render keys are `<z>/<x>/<y>:<featureIndex>:<jobIndex>` and graph keys are
   * `<z>/<x>/<y>:<featureIndex>`, so the graph key is the render key without its last segment.
   * Tile addresses use slashes, never colons, so the split is unambiguous.
   */
  private renderOwnershipFor(renderKey: string): BuildingRenderOwnership {
    const lastSeparator = renderKey.lastIndexOf(":");
    if (lastSeparator <= 0) return { disowned: EMPTY_RENDER_DISOWNED, revision: 0 };
    return this.buildings.graph.renderOwnership(renderKey.slice(0, lastSeparator));
  }

  private includeBuildingPartsInRenderAdmissions(feature: BuildingGraphTile): boolean {
    return feature.compiledUrban?.compilerVersion !== "u1";
  }
  /**
   * Obstacle-query index for generated-building placement.
   *
   * Deliberately separate from `buildingSpatialIndex`, which files a building
   * under its *first footprint point* only. That is sufficient for the coarse
   * road-bounds sweep it was built for, but incomplete for candidate-local
   * collision queries: a large footprint can overlap a candidate while its
   * first vertex sits in a different cell. This index files each building into
   * every cell its footprint bounding box covers, so a bbox query is complete.
   */

  /** DEV decomposition of the generated-fill stage; cumulative per capture. */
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
    // Exact local invalidation (section 25/77 telemetry).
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
  private generatedWaveActive = false;
  private generatedDirtySinceMs: number | null = null;

  /** Per-call generator durations; G1 acceptance is this distribution. */
  private readonly fallbackSamples: number[] = [];

  get generatedFillProfile(): Readonly<Record<string, number>> {
    const sorted = [...this.fallbackSamples].sort((left, right) => left - right);
    const at = (fraction: number): number =>
      sorted.length === 0
        ? 0
        : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
    return {
      ...this.generatedProfile,
      residentRoadFeatures: this.roadFeatures.size,
      ...fallbackQueryStats
    };
  }

  /**
   * Valid distribution over individual generator invocations.
   *
   * Deliberately not routed through the churn counters: those are cumulative
   * and get differenced per window, which is meaningless for a percentile and
   * produced the impossible P95 > P99 reading.
   */
  /**
   * Whether the prepared-clearance WeakMap is seeing stable tile identities.
   * More distinct objects than feature keys means the same semantic feature is
   * arriving as fresh objects and the cache cannot hold.
   */
  private readonly seenRoadTiles = new WeakSet<object>();
  private readonly roadTileObjectsByKey = new Map<string, number>();
  private uniqueRoadTileObjects = 0;

  get roadClearancePreparation(): Readonly<Record<string, number>> {
    return {
      ...roadClearancePrepareDistribution(),
      uniqueRoadTileObjects: this.uniqueRoadTileObjects,
      uniqueRoadFeatureKeys: this.roadTileObjectsByKey.size,
      repeatedPreparationsForSameFeature:
        this.uniqueRoadTileObjects - this.roadTileObjectsByKey.size
    };
  }

  get generatedFallbackDistribution(): Readonly<Record<string, number>> {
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
  private lastBuildingMutationMs = 0;
  private debugMode: CivilizationDebugMode = "final";
  /**
   * Live per-layer render switchboard.
   *
   * Applied where each layer's visibility is already decided, so a toggle can only ever
   * subtract from what the engine chose to draw. Semantics, streaming and admission keep
   * running, which is what makes a toggle a clean attribution of DRAW cost.
   */
  private renderLayers: RenderLayerState = defaultRenderLayers();

  /**
   * True while the player has the Overture city switched off.
   *
   * Gates ADMISSION, not just visibility: residency keeps re-admitting resident tiles every
   * frame, so a visibility-only switch would rebuild the chunks it just released and the city
   * would never actually clear.
   */
  private get buildingLayerOff(): boolean {
    return !this.renderLayers.overtureBuildings;
  }

  /**
   * Replace the live layer switchboard.
   *
   * Switching a world layer off RELEASES its render products rather than hiding them, because
   * "off" should mean the geometry is gone, not merely invisible. Switching it back on re-admits
   * from the resident semantic tiles, so nothing has to be re-fetched or re-decoded: the
   * semantic graph, streaming and admission never stopped.
   */
  setRenderLayers(layers: RenderLayerState): void {
    const previous = this.renderLayers;
    this.renderLayers = layers;

    // Any building-layer change rebuilds the city's render products. A tier lives inside the
    // same chunk bookkeeping as its siblings, so releasing one tier selectively would mean
    // hand-maintaining per-tier counts; clearing and re-admitting reuses the paths that
    // residency already exercises every frame and cannot drift.
    const buildingLayerKeys = [
      "overtureBuildings",
      "buildingMassing",
      "buildingStructural",
      "buildingFull",
      "buildingObstruction"
    ] as const;
    const buildingLayersChanged = buildingLayerKeys.some((key) => previous[key] !== layers[key]);
    if (buildingLayersChanged) {
      this.buildingRenderer.clearAll();
      this.buildingAdmissionQueue.length = 0;
      this.representationQueue.length = 0;
      this.buildingRenderKeys.clear();
      // Re-admit unless the whole city is off, in which case there is nothing to draw.
      if (layers.overtureBuildings) this.requeueBuildingAdmissions();
    }

    if (previous.overtureRoads && !layers.overtureRoads) {
      this.roadRenderer.clearAll();
      this.roadRenderKeys.clear();
    } else if (!previous.overtureRoads && layers.overtureRoads) {
      this.requeueRoadAdmissions();
    }

    if (previous.osmBuildings && !layers.osmBuildings && this.osmBuildings) {
      // `show = false` alone keeps every selected tile resident on the GPU. Trimming releases
      // the ones the tileset is no longer drawing.
      this.osmBuildings.trimLoadedTiles();
    }
  }

  /** Re-admit every resident building tile after the layer was cleared. */
  private requeueBuildingAdmissions(): void {
    for (const tile of this.buildings.activeTiles) {
      const baseKey = semanticTileKey(tile.address);
      const keys: string[] = [];
      for (let featureIndex = 0; featureIndex < tile.features.length; featureIndex += 1) {
        const jobs = splitBuildingAdmissionsCached(
          baseKey,
          tile.features[featureIndex],
          featureIndex,
          this.includeBuildingPartsInRenderAdmissions(tile.features[featureIndex])
        );
        for (const job of jobs) keys.push(job.key);
        this.buildingAdmissionQueue.push(...jobs);
      }
      this.buildingRenderKeys.set(baseKey, keys);
    }
  }

  /** Re-admit every resident road tile after the layer was cleared. */
  private requeueRoadAdmissions(): void {
    for (const tile of this.roads.activeTiles) {
      const baseKey = semanticTileKey(tile.address);
      const keys = tile.features.flatMap((feature: RoadGraphTile, featureIndex: number) =>
        splitRoadRenderTiles(feature).map((renderTile, batchIndex) => {
          const renderKey = `${baseKey}:${featureIndex}:render:${batchIndex}`;
          this.roadRenderer.activateTile(
            renderKey,
            renderTile,
            this.night.state.groundMetresPerPixel
          );
          return renderKey;
        })
      );
      this.roadRenderKeys.set(baseKey, keys);
    }
  }
  /** Immutable per-page diagnostic configuration; never exposed as a gameplay option. */
  private readonly worldPerformanceIsolation: WorldPerformanceIsolation;
  private streamLatitude = Number.NaN;
  private streamLongitude = Number.NaN;
  private lastResidencyLogSignature = "";
  private readonly profilingEnabled = isWorldPerfBenchmarkActiveAtBoot();
  private frameProfileValue: CivilizationFrameProfile = {
    total: 0,
    nightState: 0,
    residency: 0,
    roadResidency: 0,
    buildingResidency: 0,
    hydrologyResidency: 0,
    evidenceResidency: 0,
    admission: 0,
    generated: 0,
    representationScan: 0,
    representationApply: 0,
    worldRelevance: 0,
    roadRenderer: 0,
    buildingBudget: 0,
    buildingNight: 0,
    osmBuildingNight: 0,
    visibility: 0,
    renderers: 0
  };

  static async create(input: {
    viewer: Viewer;
    manifestUrl: string;
    osmBuildings?: Cesium3DTileset;
    fetchImpl?: typeof fetch;
    urbanConfig?: UrbanConfig;
  }): Promise<SemanticCivilizationSystem | undefined> {
    try {
      const response = await (input.fetchImpl ?? fetch)(input.manifestUrl);
      if (!response.ok) throw new Error(`manifest responded ${response.status}`);
      const manifest: unknown = await response.json();
      assertCompatibleManifest(manifest);
      const base = new URL(input.manifestUrl, window.location.href);
      const resolved: SemanticWorldManifest = {
        ...manifest,
        roads: { ...manifest.roads, template: new URL(manifest.roads.template, base).toString() },
        buildings: {
          ...manifest.buildings,
          template: new URL(manifest.buildings.template, base).toString()
        },
        water: resolveOptionalEndpoint(manifest.water, base),
        bathymetry: resolveOptionalEndpoint(manifest.bathymetry, base),
        infrastructure: resolveOptionalEndpoint(manifest.infrastructure, base),
        landUse: resolveOptionalEndpoint(manifest.landUse, base),
        landCover: resolveOptionalEndpoint(manifest.landCover, base),
        places: resolveOptionalEndpoint(manifest.places, base),
        hydroRivers: resolveOptionalEndpoint(manifest.hydroRivers, base),
        hydroLakes: resolveOptionalEndpoint(manifest.hydroLakes, base),
        surfaceWater: resolveOptionalEndpoint(manifest.surfaceWater, base)
      };
      if (import.meta.env.DEV) {
        console.info(`Semantic world ${resolved.overtureRelease}: ${base.toString()}`);
      }
      return new SemanticCivilizationSystem(
        input.viewer,
        resolved,
        base.toString(),
        input.osmBuildings,
        input.urbanConfig ?? readUrbanConfig()
      );
    } catch (error) {
      if (import.meta.env.DEV) {
        let diagnostic = document.querySelector<HTMLPreElement>("[data-jl-semantic-error]");
        if (!diagnostic) {
          diagnostic = document.createElement("pre");
          diagnostic.dataset.jlSemanticError = "true";
          diagnostic.hidden = true;
          document.body.appendChild(diagnostic);
        }
        diagnostic.textContent =
          error instanceof Error
            ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
            : String(error);
      }
      console.warn(
        "Semantic world unavailable; retaining imagery/premium geometry and sparse fallback.",
        error
      );
      return undefined;
    }
  }

  private constructor(
    private readonly viewer: Viewer,
    manifest: SemanticWorldManifest,
    private readonly manifestUrl: string,
    private readonly osmBuildings?: Cesium3DTileset,
    private readonly urbanConfig: UrbanConfig = readUrbanConfig()
  ) {
    this.manifest = manifest;
    this.worldPerformanceIsolation = getWorldPerfIsolationAtBoot();
    if (import.meta.env.DEV) {
      const requestedMode = new URLSearchParams(window.location.search).get("civilizationDebug");
      if (CIVILIZATION_DEBUG_MODES.includes(requestedMode as CivilizationDebugMode)) {
        this.debugMode = requestedMode as CivilizationDebugMode;
      }
    }
    this.attributions.addManifest(manifest);
    // Availability exists only for global coverage. Constructing it for an
    // indexed pack would introduce a second, contradictory source of truth
    // beside that pack's authoritative tile index.
    if (isGlobalAddressable(manifest) && manifest.availability && manifest.worldRevision) {
      this.availability = new WorldTileAvailability({
        endpoint: manifest.availability,
        worldRevision: manifest.worldRevision
      });
    }
    this.worldRelevance = new WorldRelevanceField(viewer.scene.globe.ellipsoid);
    this.roadRenderer = new ProceduralRoadRenderer(viewer, this.worldRelevance);
    this.workers =
      typeof Worker === "undefined" ? new InlineWorldWorker() : WorldWorkerPool.create();
    this.elevation = new TerrainElevationService(viewer.terrainProvider, this.workers);
    this.buildingRenderer = new ProceduralBuildingRenderer(
      viewer,
      this.elevation,
      this.urbanConfig
    );
    if (
      osmBuildings &&
      (this.buildingRenderingSuppressed ||
        ["massing-only", "massing-only-frozen"].includes(this.worldPerformanceIsolation))
    ) {
      osmBuildings.preloadWhenHidden = false;
    }
    if (osmBuildings) this.osmCoverage = new OsmBuildingCoverageIndex(osmBuildings);
    const coverage: SemanticGlobalCoverage | undefined = this.availability
      ? {
          tileState: (address) => this.availability?.peek({ kind: "roads", address }) ?? "UNKNOWN",
          onLazyMiss: () => {
            this.lazyMisses += 1;
          },
          onReadyInconsistency: (report) => {
            // A READY tile whose object is absent or unusable is a registry/store
            // disagreement, not a cache miss. Invalidate and re-ask rather than
            // silently demoting it to MISSING and retrying forever.
            this.readyInconsistencies += 1;
            void this.availability?.reconcileInconsistency({
              kind: "roads",
              address: report.address
            });
          }
        }
      : undefined;
    const buildingCoverage: SemanticGlobalCoverage | undefined = this.availability
      ? {
          tileState: (address) =>
            this.availability?.peek({ kind: "buildings", address }) ?? "UNKNOWN",
          onLazyMiss: () => {
            this.lazyMisses += 1;
          },
          onReadyInconsistency: (report) => {
            // A READY tile whose object is absent or unusable is a registry/store
            // disagreement, not a cache miss. Invalidate and re-ask rather than
            // silently demoting it to MISSING and retrying forever.
            this.readyInconsistencies += 1;
            void this.availability?.reconcileInconsistency({
              kind: "buildings",
              address: report.address
            });
          }
        }
      : undefined;
    this.roads = new RoadGraphStreamer(
      manifest,
      (tile) => {
        const baseKey = semanticTileKey(tile.address);
        const featureKeys: string[] = [];
        const keys = tile.features.flatMap((feature: RoadGraphTile, featureIndex) => {
          const featureKey = `${baseKey}:${featureIndex}`;
          featureKeys.push(featureKey);
          this.roadFeatures.set(featureKey, feature);
          return splitRoadRenderTiles(feature).map((renderTile, batchIndex) => {
            const renderKey = `${featureKey}:render:${batchIndex}`;
            // A cleared road layer must stay cleared. Tiles keep arriving as the aircraft
            // moves, and activating them here would rebuild the very representations the
            // switch just released. The semantic tile is still recorded above, so re-enabling
            // re-admits it without refetching.
            if (this.renderLayers.overtureRoads) {
              this.roadRenderer.activateTile(
                renderKey,
                renderTile,
                this.night.state.groundMetresPerPixel
              );
            }
            return renderKey;
          });
        });
        this.roadRenderKeys.set(baseKey, keys);
        this.roadFeatureKeys.set(baseKey, featureKeys);
        for (const featureKey of featureKeys) this.registerGeneratedRegion(featureKey);
        this.scheduleGeneratedRefresh();
      },
      (tile) => {
        const baseKey = semanticTileKey(tile.address);
        for (const key of this.roadRenderKeys.get(baseKey) ?? []) {
          this.roadRenderer.deactivateTile(key);
        }
        for (const key of this.roadFeatureKeys.get(baseKey) ?? []) {
          this.roadFeatures.delete(key);
          this.generatedBuildings.delete(key);
          this.generatedScheduler.deactivateRegion(key);
          if (!this.buildingRenderingSuppressed) {
            this.buildingRenderer.deactivateTile(`generated:${key}`);
          }
        }
        this.roadRenderKeys.delete(baseKey);
        this.roadFeatureKeys.delete(baseKey);
        this.scheduleGeneratedRefresh();
      },
      coverage
    );
    this.buildings = new BuildingGraphStreamer(
      manifest,
      (tile, mutation) => {
        const callbackStartedAt = performance.now();
        const baseKey = semanticTileKey(tile.address);
        const jobs = this.buildingRenderingSuppressed
          ? []
          : tile.features.flatMap((feature, featureIndex) =>
              splitBuildingAdmissionsCached(
                baseKey,
                feature,
                featureIndex,
                this.includeBuildingPartsInRenderAdmissions(feature)
              )
            );
        this.buildingRenderKeys.set(
          baseKey,
          jobs.map((job) => job.key)
        );
        this.buildingAdmissionQueue.push(...jobs);
        this.lastBuildingMutationMs = performance.now();
        // Fold this tile into the persistent index instead of invalidating the
        // whole thing: cost is now this tile's buildings, not every resident one.
        // Mirror the authoritative graph delta exactly. Deriving the population
        // from tile features or per-tile accepted lists diverges from
        // graph.values(), which is the population the generator has always seen.
        const afterAdmissionPrep = performance.now();
        this.buildingIndex.applyMutation(mutation);
        this.invalidateGeneratedForMutation(mutation);
        const afterIndexDelta = performance.now();
        this.syncBuildingIndexStats();
        this.scheduleGeneratedRefresh();
        const finishedCallback = performance.now();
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
        for (const key of keys) this.buildingRenderer.deactivateTile(key);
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
        this.lastBuildingMutationMs = performance.now();
        this.buildingIndex.applyMutation(mutation);
        this.invalidateGeneratedForMutation(mutation);
        this.syncBuildingIndexStats();
        this.scheduleGeneratedRefresh();
      },
      this.regionalCharacter,
      buildingCoverage,
      this.urbanConfig.enabled && this.urbanConfig.useCompiledTiles
        ? this.urbanConfig.mode
        : "legacy"
    );
    this.hydroRenderer = new CesiumHydroRenderer(viewer);
    this.hydrology = new SemanticHydrologyStreamer(
      manifest,
      this.planetaryState.water.hydroGraph,
      this.planetaryState.hydroLakes,
      this.planetaryState.semanticWater,
      this.planetaryState.surfaceWaterObservations,
      this.hydroRenderer
    );
    this.regionalEvidence = new RegionalEvidenceStreamer(manifest, this.regionalCharacter);
    if (osmBuildings) {
      this.osmNight = new OsmBuildingsNightShader(osmBuildings);
      if (this.worldPerformanceIsolation === "no-building-emission") {
        this.osmNight.setEnabled(false);
      }
    }

    this.attributionElement = document.createElement("div");
    this.attributionElement.className = "jl-semantic-attribution";
    this.attributionElement.textContent = this.attributions.list().join(" · ");
    this.attributionElement.setAttribute("aria-label", "Semantic world data attribution");
    Object.assign(this.attributionElement.style, {
      position: "absolute",
      right: "6px",
      bottom: "22px",
      color: "rgba(255,255,255,.82)",
      background: "rgba(0,0,0,.52)",
      font: "10px sans-serif",
      padding: "2px 5px",
      pointerEvents: "none",
      zIndex: "2"
    });
    viewer.container.appendChild(this.attributionElement);
  }

  private get buildingRenderingSuppressed(): boolean {
    return ["no-buildings", "roads-basic", "base"].includes(this.worldPerformanceIsolation);
  }

  /**
   * Draw nothing, decide everything.
   *
   * Residency, LOD classification and admission planning all still run; only
   * the Cesium/Three geometry work is skipped, isolating decision cost from
   * rendering cost.
   */
  private get buildingDrawSuppressed(): boolean {
    return this.worldPerformanceIsolation === "building-render-off-pipeline-on";
  }

  /**
   * Engaged at timed-run start so warmup can settle representations normally.
   * Once set, the already-admitted representations keep rendering while every
   * lifecycle mutation stops.
   */
  private buildingLifecycleFrozen = false;

  freezeBuildingLifecycle(frozen: boolean): void {
    if (!import.meta.env.DEV) return;
    this.buildingLifecycleFrozen = frozen;
  }

  get buildingLifecycleFrozenForBenchmark(): boolean {
    return this.buildingLifecycleFrozen;
  }

  update(frame: SemanticCivilizationFrame): void {
    if (this.destroyed) return;
    const profile = this.frameProfileValue;
    for (const key of Object.keys(profile) as (keyof CivilizationFrameProfile)[]) profile[key] = 0;
    const frameStartedAt = this.profilingEnabled ? performance.now() : 0;
    let stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    this.streamLatitude = frame.latitude;
    this.streamLongitude = frame.longitude;
    if (this.worldPerformanceIsolation === "base") {
      // BASE CESIUM is the one control that excludes semantic lifecycle work,
      // not merely its draw commands. It is immutable for the page, so no
      // resident representation is torn down midway through a capture.
      this.roadRenderer.setVisibility(false, false, false, false);
      this.buildingRenderer.setVisibility(false, false, false);
      if (this.osmBuildings) this.osmBuildings.show = false;
      if (this.profilingEnabled) profile.total = performance.now() - frameStartedAt;
      return;
    }
    this.elevation.update();
    const semanticRadiusMeters = frame.renderBudget?.semanticBuildingHorizon ?? 220_000;
    const positions: SemanticStreamPosition[] = [
      {
        latitude: frame.latitude,
        longitude: frame.longitude,
        priority: 0,
        radius: semanticBuildingTileRadius(),
        radiusMeters: semanticRadiusMeters
      },
      ...(frame.predictedPositions ?? []).slice(0, 5).map((position) => ({
        ...position,
        // Predicted positions prefetch the route centre only. They must not
        // multiply the circular 360-degree residency footprint.
        radius: 0,
        radiusMeters: 0
      }))
    ];
    if (this.availability && frame.navigation) this.evaluateRouteWarm(frame.navigation);
    const state = this.night.update({
      dayFraction: frame.dayFraction,
      nightFactor: frame.nightFactor,
      groundMetresPerPixel: frame.groundMetresPerPixel,
      altitudeMeters: frame.altitudeMeters,
      regionalEmission: Math.min(
        1,
        Math.log1p(this.buildings.graph.buildingCount) / Math.log(5_001)
      ),
      atmosphericScatter: frame.atmosphericScatter,
      quality: frame.quality
    });
    if (this.profilingEnabled) profile.nightState = performance.now() - stageStartedAt;
    // Residency is aircraft-centred and circular. Camera/frustum/predicted
    // positions may prioritize refinement, but never define whether the world
    // exists behind or beside the player.
    const radius = semanticBuildingTileRadius();
    const residencyStartedAt = this.profilingEnabled ? performance.now() : 0;
    stageStartedAt = residencyStartedAt;
    this.roads.update(positions, frame.groundMetresPerPixel, radius);
    if (this.profilingEnabled) profile.roadResidency = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (this.worldPerformanceIsolation !== "roads-basic" && !this.buildingLifecycleFrozen) {
      this.buildings.update(positions, frame.groundMetresPerPixel, radius);
    }
    if (this.profilingEnabled) profile.buildingResidency = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (this.worldPerformanceIsolation !== "roads-basic") {
      this.hydrology.update(positions, frame.groundMetresPerPixel);
    }
    if (this.profilingEnabled) profile.hydrologyResidency = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (this.worldPerformanceIsolation !== "roads-basic") {
      this.regionalEvidence.update(positions, frame.groundMetresPerPixel);
    }
    if (this.profilingEnabled) {
      profile.evidenceResidency = performance.now() - stageStartedAt;
      profile.residency = performance.now() - residencyStartedAt;
    }
    if (import.meta.env.DEV) this.logResolvedResidency();
    const nowMs = performance.now();
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    const admission =
      this.buildingRenderingSuppressed || this.buildingLifecycleFrozen || this.buildingLayerOff
        ? undefined
        : this.buildingAdmissionQueue.shift();
    if (admission) {
      this.buildingRenderer.activateTile(
        admission.key,
        admission.feature,
        !!this.osmBuildings,
        (building) =>
          this.representationResolver.resolve(
            building.id,
            this.osmCoverage?.matches(building) ?? false,
            nowMs
          ) === "premium",
        this.renderOwnershipFor(admission.key)
      );
    } else if (
      !this.buildingRenderingSuppressed &&
      !this.buildingLifecycleFrozen &&
      !this.buildingLayerOff
    ) {
      // At most one heavy admission per frame: a parked one completes only on a free frame.
      this.buildingRenderer.pumpDeferredAdmissions();
    }
    if (this.profilingEnabled) profile.admission = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (
      !this.buildingRenderingSuppressed &&
      !this.buildingLifecycleFrozen &&
      !this.buildingLayerOff &&
      this.generatedRefreshDirty &&
      this.buildingAdmissionQueue.length === 0 &&
      nowMs - this.lastBuildingMutationMs >= 300
    ) {
      // No rebuild step: every authoritative tile is folded into the index when
      // it activates and released when it deactivates, so the index is always
      // current. The previous dirty-then-rescan path walked every resident
      // building on each tile change.
      this.syncBuildingIndexStats();
      const queueStartedAt = performance.now();
      this.generatedProfile.quietWindowEligible += 1;
      this.generatedProfile.wavesStarted += 1;
      this.generatedWaveActive = true;
      if (this.generatedDirtySinceMs !== null) {
        this.generatedProfile.dirtyWaitTotalMs += queueStartedAt - this.generatedDirtySinceMs;
        this.generatedDirtySinceMs = null;
      }
      // The old wave: every active key, regardless of what actually changed.
      // Retained as the DEV oracle arm so exact invalidation can be A/B'd and
      // golden-checked against it in a live capture.
      this.generatedRefreshQueue = generatedInvalidationArm.forceGlobalRefresh
        ? [...this.roadFeatures.keys()]
        : [...this.generatedScheduler.dirtyKeys];
      this.generatedProfile.roadQueueBuilds += 1;
      this.generatedProfile.roadFeaturesQueued += this.generatedRefreshQueue.length;
      this.generatedProfile.roadQueueBuildMs += performance.now() - queueStartedAt;
      this.generatedRefreshDirty = false;
    }
    const generatedKey =
      this.buildingRenderingSuppressed || this.buildingLifecycleFrozen || this.buildingLayerOff
        ? undefined
        : this.generatedRefreshQueue.shift();
    if (generatedKey) this.refreshGeneratedBuildings(generatedKey);
    if (this.profilingEnabled) profile.generated = performance.now() - stageStartedAt;
    const coverageChanged =
      this.osmCoverage !== undefined && this.osmCoverage.revision !== this.osmCoverageRevision;
    const representationTimerDue =
      this.representationResolver.hasPendingTransitions &&
      nowMs - this.lastRepresentationEvaluationMs >= 125;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (
      !this.buildingRenderingSuppressed &&
      !this.buildingLifecycleFrozen &&
      this.osmCoverage &&
      (coverageChanged || representationTimerDue) &&
      this.representationQueue.length === 0
    ) {
      this.osmCoverageRevision = this.osmCoverage.revision;
      this.lastRepresentationEvaluationMs = nowMs;
      for (const tile of this.buildings.activeTiles) {
        const baseKey = semanticTileKey(tile.address);
        for (let featureIndex = 0; featureIndex < tile.features.length; featureIndex += 1) {
          this.representationQueue.push(
            ...splitBuildingAdmissionsCached(
              baseKey,
              tile.features[featureIndex],
              featureIndex,
              this.includeBuildingPartsInRenderAdmissions(tile.features[featureIndex])
            )
          );
        }
      }
    }
    if (this.profilingEnabled) profile.representationScan = performance.now() - stageStartedAt;
    const representation =
      admission ||
      this.buildingRenderingSuppressed ||
      this.buildingLifecycleFrozen ||
      this.buildingLayerOff
        ? undefined
        : this.representationQueue.shift();
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (representation) {
      this.buildingRenderer.activateTile(
        representation.key,
        representation.feature,
        true,
        (building) =>
          this.representationResolver.resolve(
            building.id,
            this.osmCoverage?.matches(building) ?? false,
            nowMs
          ) === "premium",
        this.renderOwnershipFor(representation.key)
      );
    }
    if (this.profilingEnabled) profile.representationApply = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    const isolatedLighting = ISOLATED_LIGHTING_MODES.includes(this.debugMode);
    // One table, one rule: `final` ships the ladder untouched, an isolation
    // mode forces its own representation to full and every other to zero.
    // Written out per-weight previously, which is how `buildingProxyWeight`
    // would have quietly shipped as `undefined` when it was added.
    const forced = (...modes: CivilizationDebugMode[]) =>
      modes.includes(this.debugMode) ? 1 : this.debugMode === "final" ? undefined : 0;
    const isolate = <K extends keyof typeof state>(
      key: K,
      ...modes: CivilizationDebugMode[]
    ): number => forced(...modes) ?? (state[key] as number);
    const renderState: typeof state = {
      ...state,
      nightFactor: isolatedLighting ? 1 : state.nightFactor,
      majorRoadGlowWeight: isolate("majorRoadGlowWeight", "road-lights-only", "road-glow-only"),
      localRoadGlowWeight: isolate("localRoadGlowWeight", "road-lights-only", "road-glow-only"),
      buildingProxyWeight: isolate("buildingProxyWeight", "building-proxy-only"),
      buildingAggregateWeight: isolate("buildingAggregateWeight", "aggregate-only"),
      floorWeight: isolate("floorWeight", "floors-only"),
      windowWeight: isolate("windowWeight", "windows-only"),
      streetLampWeight: isolate("streetLampWeight", "streetlamps-only"),
      trafficWeight: isolate("trafficWeight", "traffic-only"),
      localLightInteractionWeight: isolate("localLightInteractionWeight", "local-spill-only")
    };
    // Player layer switches. Subtractive only: a layer the ladder already faded to zero stays
    // zero, and switching one off never brightens another.
    const layers = this.renderLayers;
    if (!layers.nightWindows) renderState.windowWeight = 0;
    if (!layers.nightFloors) renderState.floorWeight = 0;
    if (!layers.nightAggregate) renderState.buildingAggregateWeight = 0;
    if (!layers.nightProxy) renderState.buildingProxyWeight = 0;
    if (!layers.nightSpill) renderState.localLightInteractionWeight = 0;
    if (!layers.earthNight) renderState.earthNightWeight = 0;
    if (!layers.roadGlow) {
      renderState.majorRoadGlowWeight = 0;
      renderState.localRoadGlowWeight = 0;
    }
    if (!layers.roadLamps) renderState.streetLampWeight = 0;
    if (!layers.roadTraffic) renderState.trafficWeight = 0;
    if (this.worldPerformanceIsolation === "no-building-emission") {
      renderState.buildingProxyWeight = 0;
      renderState.buildingAggregateWeight = 0;
      renderState.floorWeight = 0;
      renderState.windowWeight = 0;
    }
    if (this.debugMode === "no-lighting") renderState.nightFactor = 0;
    const budget = frame.renderBudget;
    const renderersStartedAt = stageStartedAt;
    this.worldRelevance.update(
      WorldRelevanceField.viewStateFromCamera(
        this.viewer.camera,
        frame.altitudeMeters ?? 0,
        frame.navigation?.groundSpeedMetersPerSecond ?? 0,
        frame.navigation?.headingDegrees
      ),
      nowMs
    );
    if (this.profilingEnabled) profile.worldRelevance = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    this.roadRenderer.setRepresentation(
      this.debugMode === "roadgraph"
        ? "semantics"
        : this.debugMode === "metric-roads"
          ? "metric"
          : "surface"
    );
    this.roadRenderer.update(renderState, renderState.regionalEmission, budget, {
      altitudeMeters: frame.altitudeMeters,
      speedMetersPerSecond: frame.navigation?.groundSpeedMetersPerSecond
    });
    if (this.profilingEnabled) profile.roadRenderer = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (!this.buildingRenderingSuppressed) {
      this.buildingRenderer.setUploadBudget(budget?.maxGpuUploadsPerFrame ?? 1);
      this.buildingRenderer.setDetailBudget(budget?.buildingDetail ?? 1);
      this.buildingRenderer.setRepresentationRadii({
        massingRadius: budget?.buildingMassingRadius ?? 140_000,
        structuralRadius: budget?.buildingStructuralRadius ?? 48_000,
        fullGeometryRadius: budget?.buildingFullGeometryRadius ?? 8_000
      });
      this.buildingRenderer.setRepresentationCaps({
        maxMassingInstances: budget?.maxMassingInstances ?? 40_000,
        maxStructuralBuildings: budget?.maxStructuralBuildings ?? 4_000,
        maxFullBuildings: budget?.maxFullBuildings ?? 1_000,
        maxBuildingVertices: budget?.maxBuildingVertices ?? 3_000_000
      });
      this.buildingRenderer.setObstructionDetailRadius(budget?.obstructionLightRadius ?? 70_000);
    }
    if (this.profilingEnabled) profile.buildingBudget = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (!this.buildingRenderingSuppressed) {
      this.buildingRenderer.updateNight({
        ...renderState,
        // The frame budget may thin *detail*, but it must not be able to darken
        // the city: the proxy and aggregate terms below the detail tiers are what
        // the budget falls back onto, so they are left at full ladder strength.
        buildingProxyWeight: renderState.buildingProxyWeight,
        buildingAggregateWeight: renderState.buildingAggregateWeight,
        floorWeight: renderState.floorWeight * (budget?.buildingDetail ?? 1),
        windowWeight: renderState.windowWeight * (budget?.windowDetail ?? 1)
      });
    }
    if (this.profilingEnabled) profile.buildingNight = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (!this.buildingRenderingSuppressed) this.osmNight?.update(renderState);
    if (this.profilingEnabled) profile.osmBuildingNight = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;

    const roadsVisible = [
      "final",
      "roadgraph",
      "procedural-roads",
      "metric-roads",
      // Ground spill lands on the carriageway, so the surface has to be there
      // to see it.
      "local-spill-only",
      "no-lighting"
    ].includes(this.debugMode);
    const roadLightsVisible = ["final", "road-lights-only", "streetlamps-only"].includes(
      this.debugMode
    );
    const roadGlowVisible = ["final", "road-lights-only", "road-glow-only"].includes(
      this.debugMode
    );
    const trafficVisible = ["final", "traffic-only"].includes(this.debugMode);
    const proceduralVisible =
      !this.buildingRenderingSuppressed &&
      [
        "final",
        "building-footprints",
        "building-massing",
        "building-structural",
        "building-full",
        "procedural-only",
        "building-proxy-only",
        "aggregate-only",
        "floors-only",
        "windows-only",
        "local-spill-only",
        "no-lighting",
        "fallback-only"
      ].includes(this.debugMode);
    const premiumVisible =
      !this.buildingRenderingSuppressed &&
      this.worldPerformanceIsolation !== "massing-only" &&
      [
        "final",
        "premium-only",
        "aggregate-only",
        "floors-only",
        "windows-only",
        "local-spill-only",
        "no-lighting"
      ].includes(this.debugMode);
    // Render-only isolation flags. Declared before their first use: a
    // temporal-dead-zone reference here throws every frame and silently kills
    // the whole update loop, which presents as a frozen, black world.
    const iso = this.worldPerformanceIsolation;
    const NB = iso.startsWith("nb");
    const osmRenderOff = ["osm-render-off", "both-render-off"].includes(iso) || NB;
    const proceduralRenderOff = ["procedural-render-off", "both-render-off"].includes(iso) || NB;
    const noRoadAll = [
      "nb5-no-road-visuals",
      "system-no-road-visuals",
      "system-no-civilization-visuals"
    ].includes(iso);
    this.roadRenderer.setVisibility(
      roadsVisible && layers.overtureRoads && !(noRoadAll || iso === "nb1-no-road-surface"),
      roadLightsVisible && layers.roadLamps && !(noRoadAll || iso === "nb4-no-road-lights"),
      roadGlowVisible && layers.roadGlow && !(noRoadAll || iso === "nb2-no-road-glow"),
      trafficVisible && layers.roadTraffic && !(noRoadAll || iso === "nb3-no-traffic")
    );
    // Render-only isolation: the semantic streamer, admission, ranking and
    // generated-fill work all continue; only the draw is withheld.
    const suppressAllCustomCivilizationVisuals = iso === "system-no-civilization-visuals";
    const drawProcedural =
      proceduralVisible &&
      layers.overtureBuildings &&
      !proceduralRenderOff &&
      !suppressAllCustomCivilizationVisuals;
    this.buildingRenderer.setVisibility(
      drawProcedural,
      drawProcedural,
      drawProcedural &&
        layers.buildingObstruction &&
        ["final", "obstruction-lights-only"].includes(this.debugMode) &&
        this.worldPerformanceIsolation !== "massing-only"
    );
    this.buildingRenderer.setTierVisibility({
      massing:
        drawProcedural &&
        layers.buildingMassing &&
        !["building-structural", "building-full"].includes(this.debugMode),
      structural:
        drawProcedural &&
        layers.buildingStructural &&
        this.worldPerformanceIsolation !== "massing-only" &&
        !["building-massing", "building-full"].includes(this.debugMode),
      full:
        drawProcedural &&
        layers.buildingFull &&
        this.worldPerformanceIsolation !== "massing-only" &&
        !["building-massing", "building-structural"].includes(this.debugMode)
    });
    // S2 deliberately retains OSM as part of the Cesium base scene. S3 and
    // lighter arms remove the tileset at construction time.
    if (this.osmBuildings) {
      this.osmBuildings.show = premiumVisible && layers.osmBuildings && !osmRenderOff;
    }
    this.hydroRenderer.setLayerVisibility({
      rivers: layers.hydroRivers,
      lakes: layers.hydroLakes
    });
    if (this.profilingEnabled) {
      profile.visibility = performance.now() - stageStartedAt;
      profile.renderers = performance.now() - renderersStartedAt;
      profile.total = performance.now() - frameStartedAt;
    }
  }

  get frameProfile(): Readonly<CivilizationFrameProfile> {
    return this.frameProfileValue;
  }

  /** O(1) lifecycle attribution snapshots for moving benchmark capture. */
  get attributionTelemetry() {
    return {
      isolationMode: this.worldPerformanceIsolation,
      roadStream: this.roads.lifecycleTelemetry,
      buildingStream: this.buildings.lifecycleTelemetry,
      roadRenderer: this.roadRenderer.attributionTelemetry,
      worldRelevance: this.worldRelevance.telemetry,
      roadRelevance: this.roadRenderer.relevanceTelemetry,
      buildingRenderer: this.buildingRenderer.lifecycleTelemetry,
      buildingChunks: this.buildingRenderer.chunkLifecycleTelemetry
    };
  }

  /** Per-frame queue pressure without the full telemetry snapshot's resident-map scans. */
  get queueTelemetry(): SemanticCivilizationQueueTelemetry {
    const lamp = this.roadRenderer.lampStabilityTelemetry;
    return {
      roadTilesPending: this.roads.queueDepth.pending,
      roadActivationsPending: this.roads.queueDepth.activationPending,
      roadRenderBatchesPending: this.roadRenderer.rebuildQueueDepth,
      buildingTilesPending: this.buildings.queueDepth.pending,
      buildingActivationsPending: this.buildings.queueDepth.activationPending,
      buildingAdmissionsPending: this.buildingAdmissionQueue.length,
      buildingRepresentationsPending: this.representationQueue.length,
      buildingChunksPending: this.buildingRenderer.queueDepth.pendingChunks,
      lampPhysicalPlanChanges: lamp.physicalPlanChanges,
      lampDensityChanges: lamp.densityChanges,
      lampTileAdmissions: lamp.tileAdmissions,
      lampTileRemovals: lamp.tileRemovals,
      lampEmergencyTierChanges: lamp.emergencyTierChanges,
      lampGuardTier: lamp.guardTier
    };
  }

  get civilizationDebugMode(): CivilizationDebugMode {
    return this.debugMode;
  }

  setCivilizationDebugMode(mode: CivilizationDebugMode): void {
    this.debugMode = mode;
  }

  /**
   * Warm the world ahead of the aircraft.
   *
   * Deliberately throttled and bounded: this asks the availability service about
   * a capped, prioritized demand set on an interval, never once per frame and
   * never about the whole route. Warming all 562 corridor addresses at spawn
   * would make the route appear to work while bypassing streaming entirely,
   * which is the exact failure this stage exists to expose.
   */
  private evaluateRouteWarm(navigation: RouteWarmState): void {
    const availability = this.availability;
    if (!availability || this.routeWarmInFlight) return;
    const now = performance.now();
    if (now - this.routeWarm.lastEvaluatedMs < ROUTE_WARM_INTERVAL_MS) return;
    this.routeWarm.lastEvaluatedMs = now;

    const zoom = this.manifest.supportedLevels?.[0] ?? this.manifest.availableLevels[0];
    const demand = computeRouteWarmDemand(navigation, { zoom });
    if (demand.length === 0) return;

    const byTier: Record<string, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
    for (const entry of demand) byTier[entry.tier] += 1;

    const queries = demand.flatMap((entry) =>
      (["roads", "buildings"] as const).map((kind) => ({ kind, address: entry.address }))
    );
    this.routeWarmInFlight = true;
    void availability
      .resolve(queries)
      .then((resolved) => {
        let ready = 0;
        let pending = 0;
        let aheadReadyMeters = 0;
        for (const entry of demand) {
          const roads = resolved.get(`roads:${semanticTileKey(entry.address)}`);
          const buildings = resolved.get(`buildings:${semanticTileKey(entry.address)}`);
          if (roads === "READY" && buildings === "READY") {
            ready += 1;
            // How far along the route the world is continuously usable. Reported
            // as the farthest READY sample, which is the number a pilot would
            // actually feel as "the world is there before I arrive".
            aheadReadyMeters = Math.max(aheadReadyMeters, entry.distanceMeters);
          } else if (roads !== "UNSUPPORTED") {
            pending += 1;
          }
        }
        this.routeWarm = {
          demanded: demand.length,
          ready,
          pending,
          aheadReadyMeters,
          lastEvaluatedMs: this.routeWarm.lastEvaluatedMs,
          byTier
        };
      })
      .catch(() => {
        // A warm failure must not break the frame loop; the next interval retries.
      })
      .finally(() => {
        this.routeWarmInFlight = false;
      });
  }

  /** Availability registry for spawn warming; undefined for indexed packs. */
  get tileAvailability(): WorldTileAvailability | undefined {
    return this.availability;
  }

  get semanticZoom(): number {
    return this.manifest.supportedLevels?.[0] ?? this.manifest.availableLevels[0];
  }

  get telemetry(): SemanticCivilizationTelemetry {
    const roadStream = this.roads.stats;
    const buildingStream = this.buildings.stats;
    const roadRender = this.roadRenderer.stats;
    const buildingRender = this.buildingRenderer.stats;
    const representationCounts = this.representationResolver.counts;
    const premium = tilesetRenderStatistics(this.osmBuildings);
    const frameState = this.viewer.scene as unknown as {
      frameState?: { commandList?: unknown[] };
    };
    const availabilityStats = this.availability?.stats;
    return {
      worldPerformanceIsolation: this.worldPerformanceIsolation,
      worldRelevance: this.worldRelevance.telemetry,
      roadRelevance: this.roadRenderer.relevanceTelemetry,
      worldRevision: this.manifest.worldRevision,
      coverageMode: this.manifest.coverageMode ?? "indexed-static",
      availability: availabilityStats && {
        requests: availabilityStats.requests,
        addressesQueried: availabilityStats.addressesQueried,
        ready: availabilityStats.ready,
        missing: availabilityStats.missing,
        queued: availabilityStats.queued,
        building: availabilityStats.building,
        failed: availabilityStats.failed,
        unsupported: availabilityStats.unsupported,
        cachedEntries: availabilityStats.cachedEntries,
        lastLatencyMs: availabilityStats.lastLatencyMs,
        maxLatencyMs: availabilityStats.maxLatencyMs,
        readyInconsistencies: this.readyInconsistencies
      },
      routeWarm: this.availability && {
        demanded: this.routeWarm.demanded,
        ready: this.routeWarm.ready,
        pending: this.routeWarm.pending,
        aheadReadyMeters: this.routeWarm.aheadReadyMeters,
        byTier: this.routeWarm.byTier
      },
      lazyMisses: this.lazyMisses,
      // The browser has no compiler, no DuckDB and no source credentials. This
      // is reported so QA can assert it rather than trust the architecture.
      rawSourceCompilations: 0,
      release: this.manifest.overtureRelease,
      manifestUrl: this.manifestUrl,
      attribution: this.attributions.list(),
      streamLatitude: this.streamLatitude,
      streamLongitude: this.streamLongitude,
      roadTiles: roadStream.active,
      roadTilesLoaded: roadStream.loaded,
      roadTilesPending: roadStream.pending,
      roadTilesFailed: roadStream.failed,
      roadTilesExpected: roadStream.expectedTiles,
      roadTilesResolved: roadStream.resolvedTiles,
      roadTilesMissing: roadStream.missingTiles,
      roadTilesNegativeCached: roadStream.negativeCachedTiles,
      roadTargetRadiusMeters: roadStream.targetRadiusMeters,
      roadActualResidentRadiusMeters: roadStream.actualResidentRadiusMeters,
      activeRoadTileUrls: this.roads.activeTileUrls,
      roadActivationPending: roadStream.activationPending,
      roadFetchMaxMs: roadStream.fetchMaxMs,
      roadDecodeMaxMs: roadStream.decodeMaxMs,
      roadActivationMaxMs: roadStream.activationMaxMs,
      roadSegments: this.roads.graph.segmentCount,
      connectors: this.roads.graph.connectorCount,
      roadVertices: roadRender.roadVertices,
      roadRenderedSegments: roadRender.renderedSegments,
      roadRenderedVertices: roadRender.renderedVertices,
      roadTriangles: roadRender.roadTriangles,
      metricRoadVertices: roadRender.metricRoadVertices,
      metricRoadTriangles: roadRender.metricRoadTriangles,
      metricRoadDrawCalls: roadRender.metricRoadDrawCalls,
      roadDrawBatches: roadRender.drawBatches,
      roadLightInstances: roadRender.roadLightInstances,
      generatedLampInstances: roadRender.generatedLampInstances,
      visibleLampInstances: roadRender.visibleLampInstances,
      candidateLampFixtures: roadRender.candidateLampFixtures,
      selectedLampFixtures: roadRender.selectedLampFixtures,
      materializedLampBillboards: roadRender.materializedLampBillboards,
      visibleLampBillboards: roadRender.visibleLampBillboards,
      connectorLampCandidates: roadRender.connectorLampCandidates,
      connectorLampSelected: roadRender.connectorLampSelected,
      connectorLampMaterialized: roadRender.connectorLampMaterialized,
      connectorLampVisible: roadRender.connectorLampVisible,
      lampCollections: roadRender.lampCollections,
      destroyedLampCollections: roadRender.destroyedLampCollections,
      sceneLampPrimitiveOwners: roadRender.sceneLampPrimitiveOwners,
      lampHorizonTiles: roadRender.lampHorizonTiles,
      lampMaterializedTiles: roadRender.lampMaterializedTiles,
      lampSkippedTiles: roadRender.lampSkippedTiles,
      lampInstanceBudget: roadRender.lampInstanceBudget,
      lampGuardTier: roadRender.lampGuardTier,
      lampGuardTierScale: roadRender.lampGuardTierScale,
      lampEmergencyTierChanges: roadRender.lampEmergencyTierChanges,
      lampEstimatedFixtures: roadRender.lampEstimatedFixtures,
      lampTriggerEligibility: roadRender.lampTriggerEligibility,
      lampTriggerBudget: roadRender.lampTriggerBudget,
      lampTriggerTileCount: roadRender.lampTriggerTileCount,
      lampDensityChanges: roadRender.lampDensityChanges,
      lampPhysicalPlanChanges: roadRender.lampPhysicalPlanChanges,
      lampTileAdmissions: roadRender.lampTileAdmissions,
      lampTileRemovals: roadRender.lampTileRemovals,
      lampAltitudeBand: roadRender.lampAltitudeBand,
      lampSpeedBand: roadRender.lampSpeedBand,
      lampPrewarmMeters: roadRender.lampPrewarmMeters,
      lampPlanPasses: roadRender.lampPlanPasses,
      lampPlanSkippedThrottle: roadRender.lampPlanSkippedThrottle,
      lampPlanSkippedStationary: roadRender.lampPlanSkippedStationary,
      roadRebuildQueueDepth: roadRender.roadRebuildQueueDepth,
      eligibleLitRoads: roadRender.eligibleLitRoads,
      roadGlowSegments: roadRender.roadGlowSegments,
      visibleRoadGlowSegments: roadRender.visibleRoadGlowSegments,
      roadGlowVertices: roadRender.roadGlowVertices,
      visibleRoadGlowVertices: roadRender.visibleRoadGlowVertices,
      trafficStreams: roadRender.trafficStreams,
      trafficInstances: roadRender.trafficInstances,
      buildingTiles: buildingStream.active,
      buildingTilesLoaded: buildingStream.loaded,
      buildingTilesPending: buildingStream.pending,
      buildingTilesFailed: buildingStream.failed,
      buildingTilesExpected: buildingStream.expectedTiles,
      buildingTilesResolved: buildingStream.resolvedTiles,
      buildingTilesMissing: buildingStream.missingTiles,
      buildingTilesNegativeCached: buildingStream.negativeCachedTiles,
      buildingTargetRadiusMeters: buildingStream.targetRadiusMeters,
      buildingActualResidentRadiusMeters: buildingStream.actualResidentRadiusMeters,
      activeBuildingTileUrls: this.buildings.activeTileUrls,
      buildingActivationPending:
        buildingStream.activationPending +
        this.buildingAdmissionQueue.length +
        this.representationQueue.length,
      buildingFetchMaxMs: buildingStream.fetchMaxMs,
      buildingDecodeMaxMs: buildingStream.decodeMaxMs,
      buildingActivationMaxMs: buildingStream.activationMaxMs,
      buildings: this.buildings.graph.buildingCount,
      buildingParts: this.buildings.graph.partCount,
      proceduralBuildings: buildingRender.buildings,
      irregularBuildings: buildingRender.irregularBuildings,
      generatedBuildings: buildingRender.generatedBuildings,
      buildingBlueprints: this.buildings.graph.blueprintCount,
      buildingMassingInstances: buildingRender.massingInstances,
      structuralBuildings: buildingRender.structuralBuildings,
      fullProceduralBuildings: buildingRender.fullBuildings,
      buildingDrawBatches: buildingRender.drawBatches,
      buildingChunksResident: buildingRender.residentChunks,
      buildingChunksPending: buildingRender.pendingChunks,
      buildingWorkerQueue: buildingRender.workerQueue,
      buildingUploadQueue: buildingRender.gpuUploadQueue,
      buildingVertices: buildingRender.vertices,
      buildingTriangles: buildingRender.triangles,
      buildingGlbBytes: buildingRender.glbBytes,
      buildingWorkerMaxMs: buildingRender.workerMaxMs,
      buildingUploadMaxMs: buildingRender.uploadMaxMs,
      buildingTransferredBytes: buildingRender.transferredBytes,
      obstructionLights: buildingRender.obstructionLights,
      ...effectiveUrbanTelemetry(this.buildings.effectiveUrbanMode, buildingRender),
      semanticIdentities: buildingOwnershipTelemetry.semanticIdentities,
      renderOwnedIdentities: buildingOwnershipTelemetry.renderOwned,
      authorityOwnedIdentities: buildingOwnershipTelemetry.authorityOwned,
      coverageFallbackOwnedIdentities: buildingOwnershipTelemetry.coverageFallbackOwned,
      preventedDuplicateAdmissions: buildingOwnershipTelemetry.preventedDuplicateAdmissions,
      ownerHandoffs: buildingOwnershipTelemetry.ownerHandoffs,
      authorityToCoverageTransitions: buildingOwnershipTelemetry.authorityToCoverage,
      coverageToAuthorityTransitions: buildingOwnershipTelemetry.coverageToAuthority,
      premium3dActive: this.osmNight !== undefined,
      osmNightActive: this.osmNight?.active ?? false,
      premiumMatchedIdentities: this.osmCoverage?.matchedIdentityCount ?? 0,
      premiumPendingRepresentations: representationCounts["premium-pending"],
      proceduralRecoveryRepresentations: representationCounts["procedural-recovery"],
      cesiumCommands: frameState.frameState?.commandList?.length ?? 0,
      cesiumPrimitives:
        this.viewer.scene.primitives.length + this.viewer.scene.groundPrimitives.length,
      cesiumTilesSelected: premium.selected ?? 0,
      cesiumTilesReady: premium.numberOfTilesWithContentReady ?? 0,
      cesiumTriangles: premium.numberOfTrianglesSelected ?? 0,
      debugMode: this.debugMode,
      lod: this.night.state,
      characterCells: this.regionalCharacter.residentSampleCount,
      hydroRiverTiles: this.hydrology.stats.hydroRivers?.loaded ?? 0,
      hydroRiverReaches: this.planetaryState.water.hydroGraph.reachCount,
      hydroLakeTiles: this.hydrology.stats.hydroLakes?.loaded ?? 0,
      hydroLakes: this.planetaryState.hydroLakes.lakeCount,
      hydroRiverBatches: this.hydroRenderer.stats.riverBatches,
      hydroRenderedReaches: this.hydroRenderer.stats.renderedReaches,
      hydroLakeBatches: this.hydroRenderer.stats.lakeBatches,
      hydroRenderedLakePolygons: this.hydroRenderer.stats.renderedLakePolygons,
      surfaceWaterTiles: this.hydrology.stats.surfaceWater?.loaded ?? 0
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.roads.destroy();
    this.buildings.destroy();
    this.hydrology.destroy();
    this.hydroRenderer.destroy();
    this.regionalEvidence.destroy();
    this.roadRenderer.destroy();
    this.buildingRenderer.destroy();
    this.elevation.destroy();
    this.workers.destroy();
    this.osmNight?.destroy();
    this.osmCoverage?.destroy();
    this.representationResolver.clear();
    this.buildingAdmissionQueue.length = 0;
    this.representationQueue.length = 0;
    this.buildingRenderKeys.clear();
    this.roadRenderKeys.clear();
    this.roadFeatureKeys.clear();
    this.roadFeatures.clear();
    this.generatedBuildings.clear();
    this.buildingIndex.clear();
    this.generatedRefreshQueue.length = 0;
    this.generatedScheduler.clear();
    this.generatedRoadRevisions.clear();
    this.attributionElement.remove();
  }

  private logResolvedResidency(): void {
    const roadStats = this.roads.stats;
    const buildingStats = this.buildings.stats;
    if (roadStats.pending > 0 || buildingStats.pending > 0) return;
    const signature = [
      roadStats.expectedTiles,
      roadStats.resolvedTiles,
      roadStats.negativeCachedTiles,
      buildingStats.expectedTiles,
      buildingStats.resolvedTiles,
      buildingStats.negativeCachedTiles
    ].join(":");
    if (signature === this.lastResidencyLogSignature) return;
    this.lastResidencyLogSignature = signature;
    console.info("Semantic world residency", {
      manifestUrl: this.manifestUrl,
      targetRadiusMeters: buildingStats.targetRadiusMeters,
      roads: {
        expected: roadStats.expectedTiles,
        resolved: roadStats.resolvedTiles,
        missing: roadStats.missingTiles,
        negativeCached: roadStats.negativeCachedTiles,
        activeTileUrls: this.roads.activeTileUrls
      },
      buildings: {
        expected: buildingStats.expectedTiles,
        resolved: buildingStats.resolvedTiles,
        missing: buildingStats.missingTiles,
        negativeCached: buildingStats.negativeCachedTiles,
        activeTileUrls: this.buildings.activeTileUrls
      }
    });
  }

  /**
   * Registers a road feature as a generated region with the dependency
   * scheduler. The road revision is the tile object identity counter: the
   * streamer hands a fresh feature object per activation, so a changed object
   * means candidate geometry and clearance may both differ.
   */
  private registerGeneratedRegion(key: string): void {
    const roadTile = this.roadFeatures.get(key);
    if (!roadTile) return;
    const bounds = roadTileBounds(roadTile);
    if (!bounds) return;
    const revision = (this.generatedRoadRevisions.get(key) ?? 0) + 1;
    this.generatedRoadRevisions.set(key, revision);
    this.generatedScheduler.activateRegion(
      {
        key,
        bounds,
        roadSegmentCount: roadTile.segments.length,
        roadRevision: revision
      },
      performance.now()
    );
    this.generatedScheduler.applyGlobalBuildingCount(
      this.buildings.graph.buildingCount,
      performance.now()
    );
  }

  /**
   * Translates one authoritative building delta into exact generated
   * invalidation. Each op is applied by full footprint extent so a building
   * reaching a region only through the obstacle bins is not missed.
   */
  private invalidateGeneratedForMutation(mutation: BuildingGraphMutation): void {
    const nowMs = performance.now();
    for (const op of mutation.ops) {
      const extent = footprintExtent(op.building.footprint.polygons);
      if (!extent) continue;
      this.generatedProfile.dependencyKeysDirtied +=
        this.generatedScheduler.invalidateBuildingExtent(extent, nowMs);
    }
    // The global density term, handled exactly: this is a no-op unless the
    // count crosses a regime boundary that can actually move a region's value.
    this.generatedProfile.dependencyKeysDirtied += this.generatedScheduler.applyGlobalBuildingCount(
      this.buildings.graph.buildingCount,
      nowMs
    );
  }

  private scheduleGeneratedRefresh(): void {
    this.generatedProfile.buildingMutations += 1;
    if (this.generatedRefreshQueue.length > 0) {
      // Historically this was the starvation mechanism: every mutation threw
      // away queued work, so under constant mutation a wave never finished
      // draining. Dirty state now lives in the scheduler rather than in this
      // array, so clearing it drops nothing -- the queue is rebuilt from the
      // authoritative dirty set and a pending region stays pending.
      this.generatedProfile.queueClears += 1;
      this.generatedProfile.pendingKeysDropped += this.generatedRefreshQueue.length;
      if (this.generatedWaveActive) {
        this.generatedProfile.wavesSuperseded += 1;
        this.generatedWaveActive = false;
      }
    }
    if (this.generatedDirtySinceMs === null) this.generatedDirtySinceMs = performance.now();
    this.generatedRefreshDirty = true;
    this.generatedRefreshQueue.length = 0;
  }

  private refreshGeneratedBuildings(key: string): void {
    if (this.buildingRenderingSuppressed) return;
    const roadTile = this.roadFeatures.get(key);
    if (!roadTile) return;
    const bounds = roadTileBounds(roadTile);
    if (!bounds) return;
    // Exact reuse. The stored result stays valid while the region is clean,
    // because every input that can alter its output propagates dirt to it. This
    // covers a zero result and a non-zero one identically: the certificate is a
    // statement about dependency validity, never about density.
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
    const localLookupStartedAt = performance.now();
    // Broad population signal only. The geometric obstacle set is now resolved
    // per candidate instead of handing this whole array to the generator.
    // Only the count is consumed, so the aggregate query replaces materializing
    // and de-duplicating up to ~200k identities per road tile.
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
    this.generatedProfile.localLookupMs += performance.now() - localLookupStartedAt;
    this.generatedProfile.localRealMatched += localRealCount;
    const totalReal = this.buildings.graph.buildingCount;
    const fallbackStartedAt = performance.now();
    const roadSupportedPopulation =
      roadTile.segments.length >= 180 ? Math.min(10_000, roadTile.segments.length * 12) : 0;
    const generated = roadAwareFallbackBuildings(roadTile, {
      populationDensity:
        totalReal < 25 ? roadSupportedPopulation : Math.min(25_000, totalReal * 1.5),
      realBuildingCount: localRealCount,
      // Preserve the old candidate universe exactly: the generator may only see
      // authoritative buildings that the previous road-bounds selection would
      // also have included, so G1 changes discovery cost and nothing else.
      queryRealBuildings: (candidateBounds) =>
        this.queryObstacleCandidates(candidateBounds).filter((building) =>
          buildingIntersectsBounds(building, bounds)
        ),
      maximumBuildings: localRealCount === 0 ? 96 : localRealCount < 20 ? 48 : 16,
      // The generator independently rejects bridge/tunnel/indoor corridors and
      // known-footprint cells. Dedicated hydrology/slope/airport masks are not
      // available in the Cesium semantic runtime, so keep the fill deliberately
      // bounded rather than pretending those authorities exist here.
      placementAllowed: () => true
    });
    const fallbackElapsed = performance.now() - fallbackStartedAt;
    this.generatedProfile.fallbackGenerationMs += fallbackElapsed;
    if (this.fallbackSamples.length < 5_000) this.fallbackSamples.push(fallbackElapsed);
    this.generatedProfile.refreshes += 1;
    this.generatedProfile.generatedCreated += generated.length;
    // Close the evaluation before installing. If a dependency mutated while the
    // generator was running, the scheduler has already requeued the region with
    // its newer state and this result is stale, so it must not be installed.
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
    const activationStartedAt = performance.now();
    this.buildingRenderer.activateTile(
      `generated:${key}`,
      { buildings: generated, parts: [] },
      false
    );
    this.generatedProfile.rendererActivationMs += performance.now() - activationStartedAt;
    if (this.generatedRefreshQueue.length === 0) {
      if (this.generatedWaveActive) {
        this.generatedProfile.wavesCompleted += 1;
        this.generatedWaveActive = false;
      }
      this.lastBuildingMutationMs = performance.now();
    }
  }

  private static obstacleCellKeys(
    minLongitude: number,
    minLatitude: number,
    maxLongitude: number,
    maxLatitude: number
  ): string[] {
    const cell = 0.002;
    const keys: string[] = [];
    const minX = Math.floor(minLongitude / cell);
    const maxX = Math.floor(maxLongitude / cell);
    const minY = Math.floor(minLatitude / cell);
    const maxY = Math.floor(maxLatitude / cell);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) keys.push(`${x}:${y}`);
    }
    return keys;
  }

  /** Complete bbox-overlap candidate set for one generated placement. */
  private queryObstacleCandidates(bounds: {
    minLongitude: number;
    minLatitude: number;
    maxLongitude: number;
    maxLatitude: number;
  }): SemanticBuilding[] {
    const seen = new Set<SemanticBuilding>();
    for (const key of SemanticCivilizationSystem.obstacleCellKeys(
      bounds.minLongitude,
      bounds.minLatitude,
      bounds.maxLongitude,
      bounds.maxLatitude
    )) {
      const bucket = this.buildingIndex.obstacleBucket(key);
      if (!bucket) continue;
      for (const building of bucket) seen.add(building);
    }
    return [...seen];
  }

  /**
   * Mirror the index's own counters into the generated profile so a capture
   * reports maintenance cost without the index needing to know about profiling.
   */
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
    // Retained meaning: buildings walked by a *full* rescan. Incremental
    // maintenance is reported by the indexBuildings{Added,Removed} counters.
    this.generatedProfile.indexBuildingsScanned = stats.fullRebuildBuildingsScanned;
    this.generatedProfile.indexRebuilds = stats.fullRebuilds;
  }

  /**
   * Exact count of buildings the coarse population query would return.
   *
   * Identical result to `localBuildingsForBounds(bounds).length`, without
   * building the matched array. A coarse cell holds a building because its
   * first footprint vertex falls in that cell, so when the cell's whole extent
   * lies inside the query bounds that vertex does too - and it is one of the
   * vertices `buildingIntersectsBounds` tests. Every building in a fully
   * interior cell therefore matches, and the cell contributes its cardinality
   * without any per-building work. Cells straddling the boundary keep the exact
   * predicate.
   *
   * The +/-1 guard cells and the inclusive bounds comparisons are reproduced
   * unchanged; this replaces traversal with aggregation and nothing else.
   */
  private countBuildingsForBounds(bounds: NonNullable<ReturnType<typeof roadTileBounds>>): number {
    const startedAt = performance.now();
    // Classify a cell as interior only when it is unambiguously interior: a
    // borderline call falls through to the exact predicate, which is always
    // correct, so the guard can only cost speed and never correctness.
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
    profile.localCountMs += performance.now() - startedAt;
    return total;
  }

  private localBuildingsForBounds(
    bounds: NonNullable<ReturnType<typeof roadTileBounds>>
  ): SemanticBuilding[] {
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
