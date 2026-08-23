import {
  BillboardCollection,
  BoundingSphere,
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  ComponentDatatype,
  DistanceDisplayCondition,
  DistanceDisplayConditionGeometryInstanceAttribute,
  Geometry,
  GeometryAttribute,
  GeometryAttributes,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  HeightReference,
  Material,
  PerInstanceColorAppearance,
  PolylineCollection,
  PolylineColorAppearance,
  Primitive,
  PrimitiveType,
  type Viewer
} from "cesium";
import type { NightLightingState } from "../night";
import {
  WORLD_RELEVANCE_BANDS,
  type WorldRelevanceBand,
  type WorldRelevanceField
} from "../relevance";
import type { CivilizationRenderBudget } from "../../game/AdaptiveQuality";
import {
  getWorldPerfIsolationAtBoot,
  isWorldPerfBenchmarkActiveAtBoot
} from "../../game/WorldPerfBenchmarkConfig";
import { activeRoadFlags, resolveRoadWidth, roadSurfaceAt } from "./RoadSemantics";
import {
  ROAD_SURFACE_BIAS_METERS,
  roadLodFor,
  roadPixelWidth,
  roadSurfaceEnabledAt
} from "./RoadLod";
import { buildMetricRoadRibbon } from "./MetricRoadGeometry";
import { roadLightingProfile, roadStableUnit } from "./RoadNightLighting";
import {
  LAMP_EMERGENCY_TIERS,
  LAMP_GUARD_ENTER_RATIO,
  LAMP_GUARD_EXIT_RATIO,
  LAMP_NORMAL_DENSITY_SCALE,
  connectorLampFixtureSelected,
  countSelectedLampFixtures,
  lampAltitudeBandFor,
  lampAltitudeProfile,
  lampBandDensity,
  lampBandForRatio,
  lampDensityBand,
  lampHorizonState,
  lampSemanticBand,
  lampSpeedBandFor,
  lampSpeedProfile,
  nextLampGuardTier,
  roadLampFixtureMetadata,
  roadLampFixtureSelected,
  type RoadLampFixtureMetadata
} from "./RoadLampLod";
import {
  distanceToTileMeters,
  roadNearDetailState,
  roadTrafficDetailState,
  roadNearDetailBand,
  readRoadArmFromStorage
} from "./RoadVisualBand";
import {
  createRoadTrafficStreams,
  RoadTrafficSystem,
  type RoadTrafficStream
} from "./RoadTrafficSystem";
import type { RoadClass, RoadGraphTile, RoadSegment, RoadSurface } from "./RoadGraph";
import {
  readWorldRelevanceRoadArm,
  roadSegmentVisibleInPolicy,
  roadVisualPolicyForBand,
  type WorldRelevanceRoadArm
} from "./RoadRelevancePolicy";
import {
  ROAD_REPRESENTATION_TIERS,
  canReuseRoadRepresentationTier,
  readRoadBatchingArm,
  type RoadBatchingArm,
  type RoadRepresentationTier,
  type RoadVisualBatchKind
} from "./RoadVisualBatch";
import {
  DeferredRetirementQueue,
  RoadRepresentationLifecycle,
  emptyRoadLifecycleCounters,
  type RoadLifecycleCounters,
  type RoadTransitionRequest
} from "./RoadRepresentationLifecycle";
import {
  IncrementalRoadMetricPreparation,
  PreparedRoadMetricGeometryCache,
  emptyPreparedRoadMetricCacheTelemetry,
  preparedRoadMetricGeometryKey,
  preparedRoadMetricPayloadKey,
  type PreparedRoadMetricGeometry,
  type PreparedRoadMetricGeometryKeyInput,
  type PreparedRoadMetricPayload
} from "./PreparedRoadMetricGeometry";

export {
  LAMP_ALTITUDE_PROFILES,
  LAMP_ALTITUDE_HYSTERESIS_METERS,
  LAMP_DENSITY_BANDS,
  LAMP_EMERGENCY_TIERS,
  LAMP_GUARD_DWELL,
  LAMP_GUARD_ENTER_RATIO,
  LAMP_GUARD_EXIT_RATIO,
  LAMP_GUARD_RECOVER_DWELL,
  LAMP_HORIZON_EXIT_RATIO,
  LAMP_NORMAL_DENSITY_SCALE,
  LAMP_SPEED_PROFILES,
  LAMP_SPEED_HYSTERESIS_METERS_PER_SECOND,
  connectorLampFixtureSelected,
  countSelectedLampFixtures,
  lampAltitudeBandFor,
  lampAltitudeProfile,
  lampBandDensity,
  lampBandForRatio,
  lampClassRank,
  lampDensityBand,
  lampHorizonState,
  lampPrioritisedSegments,
  lampRoadDensityThreshold,
  lampSemanticBand,
  lampSpeedBandFor,
  lampSpeedProfile,
  nextLampGuardTier,
  roadLampFixtureMetadata,
  roadLampFixtureSelected
} from "./RoadLampLod";

/** Tile centroid in ECEF. Cheap average of segment vertices; computed once. */
/** Worst-case distance from a tile's centroid to any of its vertices. */
export function roadTileRadiusMeters(tile: RoadGraphTile): number {
  let latitude = 0;
  let longitude = 0;
  let count = 0;
  for (const segment of tile.segments) {
    for (const point of segment.geometry) {
      latitude += point.latitude;
      longitude += point.longitude;
      count += 1;
    }
  }
  if (count === 0) return 0;
  const centreLatitude = latitude / count;
  const centreLongitude = longitude / count;
  const cosLatitude = Math.cos((centreLatitude * Math.PI) / 180);
  let radius = 0;
  for (const segment of tile.segments) {
    for (const point of segment.geometry) {
      const dy = (point.latitude - centreLatitude) * 110_540;
      const dx = (point.longitude - centreLongitude) * 111_320 * cosLatitude;
      radius = Math.max(radius, Math.hypot(dx, dy));
    }
  }
  return radius;
}

export function roadTileCenterECEF(tile: RoadGraphTile): Cartesian3 {
  let latitude = 0;
  let longitude = 0;
  let count = 0;
  for (const segment of tile.segments) {
    for (const point of segment.geometry) {
      latitude += point.latitude;
      longitude += point.longitude;
      count += 1;
    }
  }
  if (count === 0) return Cartesian3.fromDegrees(0, 0, 0);
  return Cartesian3.fromDegrees(longitude / count, latitude / count, 0);
}

/**
 * Whether the scene is dark enough for individual fixtures to exist at all.
 *
 * Shared by the allocation pass and the build so the two can never disagree:
 * allocating on a stricter test than the builder uses silently extinguishes
 * street lighting rather than moving it to the aggregate representation.
 */
export function individualLampsEligible(state: NightLightingState): boolean {
  return (
    state.nightFactor > 0.2 &&
    state.majorRoadGlowWeight + state.localRoadGlowWeight > 0.05 &&
    state.streetLampWeight > 0.01
  );
}

/** Lamp planner cadence. Far slower than the frame loop, fast enough to lead a jet. */
export const LAMP_PLAN_INTERVAL_MS = 500;
/** Camera movement below this never re-plans: taxiing must not reshuffle the city. */
export const LAMP_PLAN_MOVE_METERS = 400;
/** A jump this large is a teleport/rebase and re-plans immediately, throttle or not. */
export const LAMP_PLAN_REBASE_METERS = 20_000;
/** Small visual-only materialization budget; semantic readiness never waits on it. */
export const ROAD_VISUAL_PROMOTION_BUDGET_MS = 2;
export const ROAD_FULL_PREPARATION_BUDGET_MS = 1.5;
export const ROAD_FULL_PREPARED_CACHE_MAX_BYTES = 80 * 1024 * 1024;

function usesPersistentRoadOwnership(arm: RoadBatchingArm): boolean {
  return arm === "persistent" || arm === "incremental";
}

function readFullPreparationBudgetMs(): number {
  if (!import.meta.env.DEV || typeof window === "undefined") {
    return ROAD_FULL_PREPARATION_BUDGET_MS;
  }
  const value = Number(new URLSearchParams(window.location.search).get("fullPreparationBudgetMs"));
  return Number.isFinite(value)
    ? Math.max(0.1, Math.min(4, value))
    : ROAD_FULL_PREPARATION_BUDGET_MS;
}

interface RenderedRoadTile {
  key: string;
  data: RoadGraphTile;
  dataVertices: number;
  surface?: GroundPolylinePrimitive;
  shoulders?: Primitive;
  nearSurface?: Primitive;
  markings?: Primitive;
  bridges?: PolylineCollection;
  lights?: BillboardCollection;
  glow?: GroundPolylinePrimitive;
  /** One cheap scene owner for MID/PREDICTIVE/BACKGROUND network continuity. */
  cheapCorridor?: PolylineCollection;
  /** Exact hierarchy carried by the retained cheap corridor owner. */
  cheapCorridorTier?: "CORRIDOR" | "MAJOR_NETWORK";
  traffic?: BillboardCollection;
  semantics?: GroundPolylinePrimitive;
  trafficStreams: readonly RoadTrafficStream[];
  lastMpp: number;
  lastNightBand: number;
  lastLampBand: number;
  lastEmissionBand: number;
  lastQuality: NightLightingState["quality"];
  renderedSegments: number;
  renderedVertices: number;
  renderedTriangles: number;
  metricVertices: number;
  metricTriangles: number;
  eligibleLitRoads: number;
  glowSegments: number;
  glowVertices: number;
  cheapCorridorSegments: number;
  glowAnchors: Cartesian3[];
  /** Tile centroid in ECEF, for lamp-horizon distance. Computed once. */
  centerECEF: Cartesian3;
  /** Visual-representation bands; see RoadVisualBand. */
  tileRadiusMeters: number;
  nearDetail: boolean;
  trafficDetail: boolean;
  relevanceBand: WorldRelevanceBand;
  materializedRelevanceBand: WorldRelevanceBand;
  materializedRepresentationTier: RoadRepresentationTier;
  /** Static tiers prepared for visibility-only reuse across band transitions. */
  retainedFullMetric: boolean;
  retainedSurface: boolean;
  /** Semantic activation generation; camera relevance never changes it. */
  semanticRevision: number;
  lifecycle: RoadRepresentationLifecycle;
  retainedFullMetrics?: PersistentRoadMetrics;
  pendingFullCandidate?: PendingFullRoadCandidate;
  lastTierTransitionMs: number;
  lastTransitionReason: string;
  /** Reasons accumulated since this tile was last rebuilt. */
  pendingRebuildReasons: number;
  /** How many times this tile has been rebuilt, for repeat-rate analysis. */
  rebuildCount: number;
  /** True once a full geometry build has completed for this tile. */
  geometryBuilt: boolean;
  /** What the current geometry was actually built for. */
  materializedNearDetail: boolean;
  materializedTrafficDetail: boolean;
  /** Fixture density this tile currently materialises, 0 = none. */
  lampDensity: number;
  /** Quantised `lampDensity`, so small drift never rebuilds. */
  lastLampDensityBand: number;
  /** Spatial band index, retained for hysteresis across re-plans. */
  lampBandIndex: number;
  /** Exact deterministic fixture yield; no Cesium objects, regenerated only on semantic change. */
  lampFixtures?: RoadLampFixtureMetadata;
  /** Target selected population under the current physical plan. */
  selectedLampFixtures: number;
  selectedConnectorLamps: number;
  /** Actually resident billboard populations (may lag target while the queue drains). */
  materializedLampFixtures: number;
  materializedConnectorLamps: number;
  materializedLampSemanticBand: number;
  /** Maximum cheap-display distance baked into this tile's current collection. */
  lampDisplayRadius: number;
  /** Whether the tile is currently inside the lamp horizon (hysteresis state). */
  lampsInHorizon: boolean;
  farSurfaceSegments: number;
  nearSurfaceSegments: number;
  shoulderSegments: number;
  markingSegments: number;
  bridgeSegments: number;
  semanticSegments: number;
  connectorJunctions: number;
  connectorJunctionTriangles: number;
  classCounts: RoadClassAttributionTelemetry;
}

interface PersistentRoadMetrics {
  readonly renderedSegments: number;
  readonly renderedVertices: number;
  readonly renderedTriangles: number;
  readonly metricVertices: number;
  readonly metricTriangles: number;
  readonly eligibleLitRoads: number;
  readonly glowSegments: number;
  readonly glowVertices: number;
  readonly glowAnchors: Cartesian3[];
  readonly trafficStreams: readonly RoadTrafficStream[];
  readonly farSurfaceSegments: number;
  readonly nearSurfaceSegments: number;
  readonly shoulderSegments: number;
  readonly markingSegments: number;
  readonly bridgeSegments: number;
  readonly semanticSegments: number;
  readonly connectorJunctions: number;
  readonly connectorJunctionTriangles: number;
  readonly materializedLampFixtures: number;
  readonly materializedConnectorLamps: number;
}

interface FullMetricPreparationJob {
  request: RoadTransitionRequest;
  readonly cacheKey: string;
  readonly styleRevision: string;
  readonly mpp: number;
  readonly task: IncrementalRoadMetricPreparation<number>;
  readonly contextBytes: () => number;
  paused: boolean;
}

interface PendingFullRoadCandidate {
  readonly request: RoadTransitionRequest;
  readonly desiredBand: WorldRelevanceBand;
  readonly metrics: PersistentRoadMetrics;
  readonly classCounts: RoadClassAttributionTelemetry;
  readonly admittedAtMs: number;
}

interface PreparedMetricSegmentContext {
  readonly origin: RoadSegment["geometry"][number];
  readonly cosLatitude: number;
  readonly centerline: readonly { xMeters: number; yMeters: number }[];
  readonly surfaceHeights: readonly number[];
}

interface RoadPrimitiveCollection<T extends object> {
  destroyPrimitives: boolean;
  add(primitive: T): unknown;
  contains(primitive: T): boolean;
  remove(primitive: T): boolean;
}

type RoadRetirablePrimitive =
  | GroundPolylinePrimitive
  | Primitive
  | PolylineCollection
  | BillboardCollection;

export interface ProceduralRoadStats {
  tiles: number;
  segments: number;
  roadVertices: number;
  renderedSegments: number;
  renderedVertices: number;
  roadTriangles: number;
  metricRoadVertices: number;
  metricRoadTriangles: number;
  metricRoadDrawCalls: number;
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
  /** Lamp collections removed and destroyed during this renderer lifetime. */
  destroyedLampCollections: number;
  /** Live tile-owned lamp collections still present in scene.primitives. */
  sceneLampPrimitiveOwners: number;
  /** Road tiles inside the individual-fixture horizon. */
  lampHorizonTiles: number;
  /** Road tiles that own a billboard collection. */
  lampMaterializedTiles: number;
  /** Resident road tiles deliberately carrying no individual fixtures. */
  lampSkippedTiles: number;
  /** Scene-wide fixture ceiling currently in force. */
  lampInstanceBudget: number;
  /** Emergency guard tier index, 0 = guard not engaged. */
  lampGuardTier: number;
  lampGuardTierScale: number;
  lampEmergencyTierChanges: number;
  /** Planner's estimate of fixture population from cached tile yields. */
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
  /** Planner passes that actually recomputed. */
  lampPlanPasses: number;
  /** Planner calls skipped by the cadence throttle. */
  lampPlanSkippedThrottle: number;
  /** Planner calls skipped because nothing material moved. */
  lampPlanSkippedStationary: number;
  /** Road tiles awaiting an expensive rebuild. */
  roadRebuildQueueDepth: number;
  eligibleLitRoads: number;
  roadGlowSegments: number;
  visibleRoadGlowSegments: number;
  roadGlowVertices: number;
  visibleRoadGlowVertices: number;
  trafficStreams: number;
  trafficInstances: number;
  drawBatches: number;
}

export interface LampStabilityTelemetry {
  physicalPlanChanges: number;
  densityChanges: number;
  tileAdmissions: number;
  tileRemovals: number;
  emergencyTierChanges: number;
  guardTier: number;
}

export type RoadPerformanceIsolationMode =
  | "full"
  | "no-lamps"
  | "no-traffic"
  | "no-glow"
  | "no-road-detail"
  | "roads-basic"
  | "base";

export interface RoadPerformanceIsolationConfig {
  surfaces: boolean;
  shoulders: boolean;
  markings: boolean;
  bridges: boolean;
  connectors: boolean;
  lamps: boolean;
  glow: boolean;
  traffic: boolean;
}

export interface RoadRepresentationTelemetry extends Record<string, number> {
  farSurfacePrimitives: number;
  nearSurfacePrimitives: number;
  shoulderPrimitives: number;
  markingPrimitives: number;
  bridgeCollections: number;
  semanticPrimitives: number;
  glowPrimitives: number;
  cheapCorridorCollections: number;
  lampCollections: number;
  trafficCollections: number;
  farSurfaceSegments: number;
  nearSurfaceSegments: number;
  shoulderSegments: number;
  markingSegments: number;
  bridgeSegments: number;
  semanticSegments: number;
  glowSegments: number;
  glowVertices: number;
  cheapCorridorSegments: number;
  connectorJunctions: number;
  connectorJunctionTriangles: number;
  lampBillboards: number;
  trafficStreams: number;
  trafficHeadlights: number;
  trafficTaillights: number;
  trafficBillboards: number;
}

export interface RoadRelevanceTelemetry {
  readonly arm: WorldRelevanceRoadArm;
  readonly batchingArm: RoadBatchingArm;
  batchesByBand: Record<WorldRelevanceBand, number>;
  primitiveOwnersByBand: Record<WorldRelevanceBand, number>;
  expensivePrimitiveOwnersByBand: Record<WorldRelevanceBand, number>;
  cheapPrimitiveOwnersByBand: Record<WorldRelevanceBand, number>;
  visualUnitsByBand: Record<WorldRelevanceBand, number>;
  promotions: number;
  demotions: number;
  promotionQueueDepth: number;
  promotionQueuePeak: number;
  promotionMs: number;
  demotionMs: number;
  transitionMs: number;
  tierTransitionCounts: Record<string, number>;
  batchesByTier: Record<RoadRepresentationTier, number>;
  primitiveOwnersByTier: Record<RoadRepresentationTier, number>;
  visualUnitsByTier: Record<RoadRepresentationTier, number>;
  instancesByTier: Record<RoadRepresentationTier, number>;
  verticesByTier: Record<RoadRepresentationTier, number>;
  estimatedCommandsByTier: Record<RoadRepresentationTier, number>;
  rebuildsByTier: Record<RoadRepresentationTier, number>;
  ownersByType: Record<RoadVisualBatchKind, number>;
  retainedTierSwaps: number;
  lifecycle: RoadLifecycleCounters & {
    retainedResources: number;
    retirementQueueDepth: number;
    retirementQueuePeak: number;
    transitionFrameLastMs: number;
    transitionFrameP50Ms: number;
    transitionFrameP95Ms: number;
    transitionFrameP99Ms: number;
    transitionFrameMaxMs: number;
    transitionBudgetOverruns: number;
    transitionBudgetOverrunMaxMs: number;
    sceneRemoveMs: number;
    destroyMs: number;
    preparationMs: number;
    swapMs: number;
  };
  fullPreparation: ReturnType<typeof emptyPreparedRoadMetricCacheTelemetry> & {
    budgetMs: number;
    queueDepth: number;
    queuePeak: number;
    candidateQueueDepth: number;
    candidateQueuePeak: number;
    frameSamples: number;
    frameP50Ms: number;
    frameP95Ms: number;
    frameP99Ms: number;
    frameMaxMs: number;
    budgetOverruns: number;
    budgetOverrunMaxMs: number;
    worstMicroBatchMs: number;
    cacheCpuSavedMs: number;
    readySwaps: number;
    waitReadyTotalMs: number;
    waitReadyMaxMs: number;
    staleCandidateInstalls: number;
    fullBuilds: number;
    geometryHydrationMs: number;
    connectorsMs: number;
    primitiveConstructorMs: number;
    primitiveConstructorP50Ms: number;
    primitiveConstructorP95Ms: number;
    primitiveConstructorMaxMs: number;
    groundConstructorMs: number;
    groundConstructorP50Ms: number;
    groundConstructorP95Ms: number;
    groundConstructorMaxMs: number;
    sceneAddMs: number;
    physicalPrimitiveChunks: number;
    instancesBuilt: number;
    verticesBuilt: number;
  };
}

export interface RoadTrafficWorkTelemetry extends Record<string, number> {
  buildSamples: number;
  visualSamples: number;
  buildCartesianConversions: number;
  visualCartesianConversions: number;
  buildSurfaceLookups: number;
  visualSurfaceLookups: number;
  surfaceLookupHits: number;
  surfaceLookupMisses: number;
}

export interface RoadRebuildPhaseTelemetry extends Record<string, number> {
  teardownMs: number;
  roadGeometryMs: number;
  connectorsMs: number;
  primitiveAdmissionMs: number;
  lampsMs: number;
  trafficMs: number;
}

export interface RoadTimingTelemetry {
  tileActivationMs: number;
  tileRemovalMs: number;
  roadUpdateMs: number;
  trafficSystemUpdateMs: number;
  trafficVisualUpdateMs: number;
  rebuildMs: number;
  rebuildPhases: RoadRebuildPhaseTelemetry;
}

export interface RoadRebuildTimingSample {
  totalMs: number;
  sourceTile: string;
  sourceSegments: number;
  sourceConnectors: number;
  phases: RoadRebuildPhaseTelemetry;
}

export type RoadAttributionClass =
  | "motorway"
  | "trunk"
  | "primary"
  | "secondary"
  | "tertiary"
  | "residential-local";

export interface RoadClassTelemetry extends Record<string, number> {
  residentSegments: number;
  renderedSegments: number;
  surfaceSegments: number;
  glowSegments: number;
  trafficSegments: number;
  markingSegments: number;
}

export type RoadClassAttributionTelemetry = Record<RoadAttributionClass, RoadClassTelemetry>;

export interface RoadAttributionTelemetry {
  readonly schemaVersion: 1;
  readonly isolationMode: RoadPerformanceIsolationMode;
  readonly isolation: Readonly<RoadPerformanceIsolationConfig>;
  current: RoadRepresentationTelemetry & {
    residentTiles: number;
    residentConnectors: number;
    rebuildQueueDepth: number;
  };
  cumulative: {
    tileAdmissions: number;
    tileRemovals: number;
    connectorAdmissions: number;
    connectorRemovals: number;
    rebuilds: number;
    trafficSystemUpdates: number;
    trafficVisualUpdates: number;
    connectorReferencesTraversed: number;
    built: RoadRepresentationTelemetry;
    removed: RoadRepresentationTelemetry;
    traffic: RoadTrafficWorkTelemetry;
  };
  frame: {
    roadUpdateMs: number;
    trafficSystemUpdateMs: number;
    trafficVisualUpdateMs: number;
    rebuildMs: number;
    rebuildPhases: RoadRebuildPhaseTelemetry;
    traffic: RoadTrafficWorkTelemetry;
  };
  timingTotals: RoadTimingTelemetry;
  timingMax: RoadTimingTelemetry;
  rebuildSamples: {
    readonly capacity: 512;
    totalRecorded: number;
    nextIndex: number;
    values: RoadRebuildTimingSample[];
  };
  classes: {
    current: RoadClassAttributionTelemetry;
    built: RoadClassAttributionTelemetry;
    removed: RoadClassAttributionTelemetry;
  };
}

const ROAD_PERFORMANCE_ISOLATIONS: Record<
  RoadPerformanceIsolationMode,
  Readonly<RoadPerformanceIsolationConfig>
> = {
  full: {
    surfaces: true,
    shoulders: true,
    markings: true,
    bridges: true,
    connectors: true,
    lamps: true,
    glow: true,
    traffic: true
  },
  "no-lamps": {
    surfaces: true,
    shoulders: true,
    markings: true,
    bridges: true,
    connectors: true,
    lamps: false,
    glow: true,
    traffic: true
  },
  "no-traffic": {
    surfaces: true,
    shoulders: true,
    markings: true,
    bridges: true,
    connectors: true,
    lamps: true,
    glow: true,
    traffic: false
  },
  "no-glow": {
    surfaces: true,
    shoulders: true,
    markings: true,
    bridges: true,
    connectors: true,
    lamps: true,
    glow: false,
    traffic: true
  },
  "no-road-detail": {
    surfaces: true,
    shoulders: false,
    markings: false,
    bridges: false,
    connectors: false,
    lamps: true,
    glow: true,
    traffic: true
  },
  "roads-basic": {
    surfaces: true,
    shoulders: false,
    markings: false,
    bridges: false,
    connectors: false,
    lamps: false,
    glow: false,
    traffic: false
  },
  base: {
    surfaces: false,
    shoulders: false,
    markings: false,
    bridges: false,
    connectors: false,
    lamps: false,
    glow: false,
    traffic: false
  }
};

const ROAD_ATTRIBUTION_CLASSES = [
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "residential-local"
] as const satisfies readonly RoadAttributionClass[];

const WORLD_RELEVANCE_RANK = Object.fromEntries(
  WORLD_RELEVANCE_BANDS.map((band, index) => [band, index])
) as Record<WorldRelevanceBand, number>;

function roadAttributionClass(roadClass: RoadClass): RoadAttributionClass {
  switch (roadClass) {
    case "motorway":
    case "trunk":
    case "primary":
    case "secondary":
    case "tertiary":
      return roadClass;
    default:
      return "residential-local";
  }
}

function emptyRoadClassTelemetry(): RoadClassTelemetry {
  return {
    residentSegments: 0,
    renderedSegments: 0,
    surfaceSegments: 0,
    glowSegments: 0,
    trafficSegments: 0,
    markingSegments: 0
  };
}

function emptyRoadClassAttribution(): RoadClassAttributionTelemetry {
  return {
    motorway: emptyRoadClassTelemetry(),
    trunk: emptyRoadClassTelemetry(),
    primary: emptyRoadClassTelemetry(),
    secondary: emptyRoadClassTelemetry(),
    tertiary: emptyRoadClassTelemetry(),
    "residential-local": emptyRoadClassTelemetry()
  };
}

function cloneRoadClassAttribution(
  source: RoadClassAttributionTelemetry
): RoadClassAttributionTelemetry {
  const clone = emptyRoadClassAttribution();
  for (const roadClass of ROAD_ATTRIBUTION_CLASSES) {
    Object.assign(clone[roadClass], source[roadClass]);
  }
  return clone;
}

function emptyBandCounts(): Record<WorldRelevanceBand, number> {
  return Object.fromEntries(WORLD_RELEVANCE_BANDS.map((band) => [band, 0])) as Record<
    WorldRelevanceBand,
    number
  >;
}

const ROAD_VISUAL_BATCH_KINDS: readonly RoadVisualBatchKind[] = [
  "surface-ground",
  "near-surface-metric",
  "shoulder-metric",
  "marking-metric",
  "connector-metric",
  "bridge-elevated",
  "glow-ground",
  "corridor-ellipsoid",
  "lamp-billboard",
  "traffic-billboard"
];

function emptyTierCounts(): Record<RoadRepresentationTier, number> {
  return Object.fromEntries(ROAD_REPRESENTATION_TIERS.map((tier) => [tier, 0])) as Record<
    RoadRepresentationTier,
    number
  >;
}

function emptyOwnerTypeCounts(): Record<RoadVisualBatchKind, number> {
  return Object.fromEntries(ROAD_VISUAL_BATCH_KINDS.map((kind) => [kind, 0])) as Record<
    RoadVisualBatchKind,
    number
  >;
}

function residentRoadClassAttribution(tile: RoadGraphTile): RoadClassAttributionTelemetry {
  const telemetry = emptyRoadClassAttribution();
  for (const segment of tile.segments) {
    telemetry[roadAttributionClass(segment.roadClass)].residentSegments += 1;
  }
  return telemetry;
}

/** Parse the immutable DEV road diagnostic mode; unknown values are shipping-equivalent. */
export function parseRoadPerformanceIsolation(
  value: string | null | undefined
): RoadPerformanceIsolationMode {
  return value && Object.prototype.hasOwnProperty.call(ROAD_PERFORMANCE_ISOLATIONS, value)
    ? (value as RoadPerformanceIsolationMode)
    : "full";
}

function emptyRepresentationTelemetry(): RoadRepresentationTelemetry {
  return {
    farSurfacePrimitives: 0,
    nearSurfacePrimitives: 0,
    shoulderPrimitives: 0,
    markingPrimitives: 0,
    bridgeCollections: 0,
    semanticPrimitives: 0,
    glowPrimitives: 0,
    cheapCorridorCollections: 0,
    lampCollections: 0,
    trafficCollections: 0,
    farSurfaceSegments: 0,
    nearSurfaceSegments: 0,
    shoulderSegments: 0,
    markingSegments: 0,
    bridgeSegments: 0,
    semanticSegments: 0,
    glowSegments: 0,
    glowVertices: 0,
    cheapCorridorSegments: 0,
    connectorJunctions: 0,
    connectorJunctionTriangles: 0,
    lampBillboards: 0,
    trafficStreams: 0,
    trafficHeadlights: 0,
    trafficTaillights: 0,
    trafficBillboards: 0
  };
}

function emptyTrafficWorkTelemetry(): RoadTrafficWorkTelemetry {
  return {
    buildSamples: 0,
    visualSamples: 0,
    buildCartesianConversions: 0,
    visualCartesianConversions: 0,
    buildSurfaceLookups: 0,
    visualSurfaceLookups: 0,
    surfaceLookupHits: 0,
    surfaceLookupMisses: 0
  };
}

function emptyRebuildPhases(): RoadRebuildPhaseTelemetry {
  return {
    teardownMs: 0,
    roadGeometryMs: 0,
    connectorsMs: 0,
    primitiveAdmissionMs: 0,
    lampsMs: 0,
    trafficMs: 0
  };
}

function emptyTimingTelemetry(): RoadTimingTelemetry {
  return {
    tileActivationMs: 0,
    tileRemovalMs: 0,
    roadUpdateMs: 0,
    trafficSystemUpdateMs: 0,
    trafficVisualUpdateMs: 0,
    rebuildMs: 0,
    rebuildPhases: emptyRebuildPhases()
  };
}

function createRoadAttributionTelemetry(
  isolationMode: RoadPerformanceIsolationMode,
  isolation: Readonly<RoadPerformanceIsolationConfig>
): RoadAttributionTelemetry {
  return {
    schemaVersion: 1,
    isolationMode,
    isolation,
    current: {
      ...emptyRepresentationTelemetry(),
      residentTiles: 0,
      residentConnectors: 0,
      rebuildQueueDepth: 0
    },
    cumulative: {
      tileAdmissions: 0,
      tileRemovals: 0,
      connectorAdmissions: 0,
      connectorRemovals: 0,
      rebuilds: 0,
      trafficSystemUpdates: 0,
      trafficVisualUpdates: 0,
      connectorReferencesTraversed: 0,
      built: emptyRepresentationTelemetry(),
      removed: emptyRepresentationTelemetry(),
      traffic: emptyTrafficWorkTelemetry()
    },
    frame: {
      roadUpdateMs: 0,
      trafficSystemUpdateMs: 0,
      trafficVisualUpdateMs: 0,
      rebuildMs: 0,
      rebuildPhases: emptyRebuildPhases(),
      traffic: emptyTrafficWorkTelemetry()
    },
    timingTotals: emptyTimingTelemetry(),
    timingMax: emptyTimingTelemetry(),
    rebuildSamples: {
      capacity: 512,
      totalRecorded: 0,
      nextIndex: 0,
      values: []
    },
    classes: {
      current: emptyRoadClassAttribution(),
      built: emptyRoadClassAttribution(),
      removed: emptyRoadClassAttribution()
    }
  };
}

const ROAD_REPRESENTATION_KEYS = [
  "farSurfacePrimitives",
  "nearSurfacePrimitives",
  "shoulderPrimitives",
  "markingPrimitives",
  "bridgeCollections",
  "semanticPrimitives",
  "glowPrimitives",
  "cheapCorridorCollections",
  "lampCollections",
  "trafficCollections",
  "farSurfaceSegments",
  "nearSurfaceSegments",
  "shoulderSegments",
  "markingSegments",
  "bridgeSegments",
  "semanticSegments",
  "glowSegments",
  "glowVertices",
  "cheapCorridorSegments",
  "connectorJunctions",
  "connectorJunctionTriangles",
  "lampBillboards",
  "trafficStreams",
  "trafficHeadlights",
  "trafficTaillights",
  "trafficBillboards"
] as const satisfies readonly (keyof RoadRepresentationTelemetry)[];

const ROAD_CLASS_REPRESENTATION_KEYS = [
  "renderedSegments",
  "surfaceSegments",
  "glowSegments",
  "trafficSegments",
  "markingSegments"
] as const satisfies readonly (keyof RoadClassTelemetry)[];

type RoadTimingScalarKey = Exclude<keyof RoadTimingTelemetry, "rebuildPhases">;
type RoadRebuildPhaseKey =
  | "teardownMs"
  | "roadGeometryMs"
  | "connectorsMs"
  | "primitiveAdmissionMs"
  | "lampsMs"
  | "trafficMs";
type RoadTrafficWorkKey =
  | "buildSamples"
  | "visualSamples"
  | "buildCartesianConversions"
  | "visualCartesianConversions"
  | "buildSurfaceLookups"
  | "visualSurfaceLookups"
  | "surfaceLookupHits"
  | "surfaceLookupMisses";
type RoadTrafficWorkPhase = "build" | "visual";

const SURFACE_COLORS: Record<RoadSurface, Color> = {
  asphalt: Color.fromCssColorString("#34373a"),
  concrete: Color.fromCssColorString("#77766f"),
  paved: Color.fromCssColorString("#55585a"),
  gravel: Color.fromCssColorString("#756c5a"),
  dirt: Color.fromCssColorString("#795b3b"),
  paving_stones: Color.fromCssColorString("#77736b"),
  metal: Color.fromCssColorString("#646b70"),
  unknown: Color.fromCssColorString("#4b4d4e")
};

function destroyPrimitive<T extends { isDestroyed(): boolean; destroy(): unknown }>(
  primitive?: T
): void {
  if (primitive && !primitive.isDestroyed()) primitive.destroy();
}

function samplePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * percentile))] ?? 0;
}

export function surfaceAnchoredHeight(
  semanticHeight: number | undefined,
  sampledHeight: number | undefined,
  biasMeters = ROAD_SURFACE_BIAS_METERS
): number {
  return (sampledHeight ?? semanticHeight ?? 0) + biasMeters;
}

let lightSprite: HTMLCanvasElement | undefined;
function roadLightSprite(): HTMLCanvasElement {
  if (lightSprite) return lightSprite;
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(8, 8, 0, 8, 8, 8);
  gradient.addColorStop(0, "rgba(255,241,190,1)");
  gradient.addColorStop(0.25, "rgba(255,196,94,.8)");
  gradient.addColorStop(1, "rgba(255,160,50,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 16, 16);
  lightSprite = canvas;
  return canvas;
}

/**
 * Vehicle light strength for a night factor and the traffic LOD weight.
 *
 * The floor is what makes this a crossfade instead of a switch: at cruise the
 * corridor still carries *moving* light, it is just not resolved into
 * individual vehicles. Descent resolves them rather than introducing them.
 */
/**
 * Fixed reporting bands for traffic population. Deliberately independent of the
 * admission radii: if the ruler moved with the policy, a reduction could not be
 * told apart from a re-labelling.
 */
/**
 * Why a tile was admitted to the rebuild queue. A bitmask because several
 * triggers routinely fire on the same frame, and knowing that a rebuild was
 * caused by *both* an MPP step and a night-band step is what distinguishes
 * "many independent causes" from "one cause we could stabilise".
 */
export const REBUILD_REASON = {
  NEW_TILE: 1,
  MPP_RATIO: 2,
  NIGHT_BAND: 4,
  LAMP_BAND: 8,
  EMISSION_BAND: 16,
  QUALITY_CHANGE: 32,
  BUDGET_BAND: 64,
  ROAD_VISUAL_BAND: 128
} as const;

export const REBUILD_REASON_NAMES = Object.keys(REBUILD_REASON) as (keyof typeof REBUILD_REASON)[];

const TRAFFIC_DISTANCE_BANDS = [
  { label: "0-4km", maxMeters: 4_000 },
  { label: "4-6km", maxMeters: 6_000 },
  { label: "6-8km", maxMeters: 8_000 },
  { label: "8km+", maxMeters: Number.POSITIVE_INFINITY }
] as const;

function trafficBandIndex(distanceMeters: number): number {
  for (let index = 0; index < TRAFFIC_DISTANCE_BANDS.length; index += 1) {
    if (distanceMeters < TRAFFIC_DISTANCE_BANDS[index].maxMeters) return index;
  }
  return TRAFFIC_DISTANCE_BANDS.length - 1;
}

/** Geometry is rebuilt once apparent scale drifts past this ratio. */
export const MPP_REBUILD_RATIO = 1.55;

/**
 * Apparent-scale drift between the MPP geometry was built at and the current
 * MPP. Exported so the marker discipline is testable: a lighting refresh must
 * not adopt the current MPP, or this ratio is reset and never fires.
 */
export function mppDriftRatio(lastMpp: number, currentMpp: number): number {
  return Math.max(lastMpp, currentMpp) / Math.max(0.1, Math.min(lastMpp, currentMpp));
}

/** Lighting reasons that cannot alter road topology or LOD. */
export const LIGHTING_ONLY_REASONS =
  REBUILD_REASON.NIGHT_BAND | REBUILD_REASON.LAMP_BAND | REBUILD_REASON.EMISSION_BAND;

/**
 * Whether a queued tile may take the lighting-only path.
 *
 * Legal iff a valid geometry core already exists AND every active reason is a
 * lighting reason. A mixed mask always takes the full path — there is no
 * partial shortcut. Bridges force the full path because their colour lives in a
 * PolylineCollection material with no per-instance attribute to update.
 */
export const lightingSplitEnabled = { enabled: true };

/**
 * Stage 1C is the production default and cannot be disabled outside DEV.
 *
 * The switch exists so a future performance pass can re-run the counterbalanced
 * A/B that certified this change; letting a build ship where a stray
 * localStorage key restores the monolithic rebuild would turn a benchmark
 * control into user-facing policy.
 */
export function readLightingSplitFromStorage(): void {
  if (!import.meta.env.DEV) {
    lightingSplitEnabled.enabled = true;
    return;
  }
  try {
    const flag = globalThis.localStorage?.getItem("jla.lightingSplit");
    if (flag === "off") lightingSplitEnabled.enabled = false;
    else if (flag === "on") lightingSplitEnabled.enabled = true;
  } catch {
    // Storage is unavailable in tests and workers; the default stands.
  }
}

export function selectRebuildMode(
  reasons: number,
  geometryBuilt: boolean,
  hasBridgeSegments: boolean
): "full" | "lighting" {
  // Arm switch for the counterbalanced A/B only. Disabling it reproduces the
  // Stage 1 monolithic rebuild exactly: every queued tile takes the full path.
  if (!lightingSplitEnabled.enabled) return "full";
  if (!geometryBuilt) return "full";
  if (hasBridgeSegments) return "full";
  if (reasons === 0) return "full";
  if ((reasons & ~LIGHTING_ONLY_REASONS) !== 0) return "full";
  return "lighting";
}

/**
 * Baked pavement colour, including the night light-spill term.
 *
 * Shared verbatim by the full build and the in-place refresh so the two cannot
 * drift: a refresh reproduces the exact RGBA a rebuild would have produced.
 */
export function pavementColour(
  representation: "surface" | "semantics" | "metric",
  isConstruction: boolean,
  surface: RoadSurface,
  spill: number
): Color {
  return (
    representation === "metric"
      ? Color.fromCssColorString("#00d9ff")
      : isConstruction
        ? Color.fromCssColorString("#8b6d39")
        : SURFACE_COLORS[surface]
  )
    .brighten(spill, new Color())
    .withAlpha(representation === "surface" ? 0.82 : 0.96);
}

/** Night light spill baked into pavement colour. */
export function pavementSpill(nightFactor: number, localLightInteractionWeight: number): number {
  return nightFactor * localLightInteractionWeight * 0.3;
}

function clampRoadAlpha(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function headlightAlpha(nightFactor: number, trafficWeight: number): number {
  return (nightFactor > 0.2 ? 0.9 : 0.22) * (0.28 + 0.72 * Math.min(1, Math.max(0, trafficWeight)));
}

export function taillightAlpha(nightFactor: number, trafficWeight: number): number {
  return (
    (nightFactor > 0.2 ? 0.82 : 0.12) * (0.24 + 0.76 * Math.min(1, Math.max(0, trafficWeight)))
  );
}

/** Coarse pressure bands keep bottleneck-attribution changes shader-only. */
export function roadMaterializationBand(qualityPressure: number): number {
  const bounded = Math.min(1, Math.max(0, qualityPressure));
  if (bounded > 0.8) return 1;
  if (bounded > 0.5) return 2;
  if (bounded > 0.2) return 3;
  return 4;
}

/** Tile-batched semantic road surfaces, connector patches, bridges and lights. */
export class ProceduralRoadRenderer {
  private readonly tiles = new Map<string, RenderedRoadTile>();
  private readonly isolationMode: RoadPerformanceIsolationMode;
  private readonly isolation: Readonly<RoadPerformanceIsolationConfig>;
  private readonly attributionEnabled: boolean;
  private readonly attribution: RoadAttributionTelemetry;
  private readonly worldRelevanceArm: WorldRelevanceRoadArm;
  private readonly batchingArm: RoadBatchingArm;
  private readonly fullPreparationBudgetMs: number;
  readonly relevanceTelemetry: RoadRelevanceTelemetry;
  /** Resident road tiles currently inside the individual-fixture horizon. */
  private lampHorizonTiles = 0;
  /** Resident road tiles deliberately materialising no individual fixtures. */
  private lampSkippedTiles = 0;
  private lampGuardTier = 0;
  private lampGuardTighten = 0;
  private lampGuardRelax = 0;
  private lampEstimatedFixtures = 0;
  private lampTriggerEligibility = 0;
  private lampTriggerBudget = 0;
  private lampTriggerTileCount = 0;
  private lampDensityChanges = 0;
  private lampPhysicalPlanChanges = 0;
  private lampTileAdmissions = 0;
  private lampTileRemovals = 0;
  private destroyedLampCollections = 0;
  private lampEmergencyTierChanges = 0;
  private lampPlanPasses = 0;
  private lampPlanSkippedThrottle = 0;
  private lampPlanSkippedStationary = 0;
  private lastLampPlanMs = 0;
  private lastLampPlanEligible = false;
  private lastLampPlanTileCount = -1;
  private lastLampAltitudeBand = -1;
  private lastLampSpeedBand = -1;
  private lampPrewarmMeters = 0;
  private readonly lastLampPlanPosition = new Cartesian3();
  private readonly lampPlanPosition = new Cartesian3();
  private readonly visualBandPosition = new Cartesian3();
  /** Band transition accounting, to detect a rebuild storm early. */
  readonly visualBandStats = {
    nearDetailAdmissions: 0,
    nearDetailRemovals: 0,
    trafficAdmissions: 0,
    trafficRemovals: 0,
    bandTransitions: 0
  };
  /**
   * Per-distance-band traffic population, refreshed each frame in the band
   * sweep. Bands are fixed at 0-4 / 4-6 / 6-8 / 8+ km so an A/B across
   * different admission radii is still compared on the same ruler.
   *
   * `activeStreams` and `billboards` are non-zero only where a tile is
   * materialized; `segments` is the road population carrying semantic traffic
   * authority whether or not vehicles are drawn, which is what shows the
   * network itself was not reduced.
   */
  readonly trafficBandPopulation = TRAFFIC_DISTANCE_BANDS.map((band) => ({
    label: band.label,
    tiles: 0,
    segments: 0,
    activeStreams: 0,
    billboards: 0
  }));
  /**
   * Structural work performed inside rebuild(). Monotonic; the benchmark reads
   * it as a delta across the timed window rather than as a session total, so
   * warmups, probes and earlier cells cannot contaminate a capture.
   */
  readonly rebuildWork = {
    connectorTopologyMs: 0,
    junctionGeometryMs: 0,
    topologySegmentsScanned: 0,
    geometrySegmentsScanned: 0,
    connectorsVisited: 0
  };
  /**
   * One entry per completed rebuild: when it happened, how long it took, which
   * tile, and why it was queued. Capture-local distributions (P50/P95/P99, per
   * tile repeat counts, reason histograms) are all derived from this by
   * filtering on the timestamp window, so no reset handshake is needed.
   */
  readonly rebuildLog: {
    t: number;
    ms: number;
    key: string;
    reasons: number;
    geometryMs: number;
    repeat: number;
    lighting: number;
  }[] = [];
  /**
   * Periodic snapshot of every cumulative road counter, sampled from update()
   * itself rather than from an external poller.
   *
   * A browser-side interval cannot win the race: the benchmark reloads the page
   * and the timed capture begins ~16 s later, which is inside the round-trip
   * latency of installing a poller from outside. Sampling here means the ring
   * always spans the whole capture, so a window can be reconstructed after the
   * fact by timestamp and the deltas are genuinely capture-local.
   */
  readonly telemetryRing: Record<string, number>[] = [];
  private lastRingSampleMs = 0;
  readonly rebuildReasonTriggers = REBUILD_REASON_NAMES.map(() => 0);
  rebuildQueueAdmissions = 0;
  readonly lightingRefreshStats = {
    geometryBuildCount: 0,
    lightingRefreshCount: 0,
    geometryBuildMs: 0,
    lightingRefreshMs: 0,
    lightingEventsAvoidedGeometryRebuild: 0,
    geometryObjectsReused: 0,
    colourRefreshFailures: 0,
    lightingRefreshAttempts: 0,
    lightingRefreshFailures: 0,
    geometryBuildFailures: 0
  };
  private readonly rebuildQueue = new Set<string>();
  private readonly persistentTransitionQueue = new Set<string>();
  private readonly lifecycleCounters = emptyRoadLifecycleCounters();
  private readonly retirementQueue = new DeferredRetirementQueue<RoadRetirablePrimitive>();
  private readonly transitionFrameSamples: number[] = [];
  private readonly fullPreparationFrameSamples: number[] = [];
  private readonly fullPrimitiveConstructionSamples: number[] = [];
  private readonly fullGroundConstructionSamples: number[] = [];
  private readonly fullMetricCacheTelemetry = emptyPreparedRoadMetricCacheTelemetry();
  private readonly fullMetricCache = new PreparedRoadMetricGeometryCache(
    ROAD_FULL_PREPARED_CACHE_MAX_BYTES,
    this.fullMetricCacheTelemetry
  );
  private readonly fullMetricCacheConsumers = new Set<string>();
  private readonly fullMetricPreparations = new Map<string, FullMetricPreparationJob>();
  private readonly fullMetricPreparationQueue = new Set<string>();
  private readonly fullMetricCandidateQueue = new Set<string>();
  private nextSemanticRevision = 1;
  private state?: NightLightingState;
  private budget?: CivilizationRenderBudget;
  private settlementIntensity = 0;
  private currentAltitudeMeters = 0;
  private readonly armInitialised =
    (readRoadArmFromStorage(), readLightingSplitFromStorage(), true);
  private readonly trafficSystem = new RoadTrafficSystem();
  private lastTrafficUpdateMs = performance.now();
  private lastTrafficVisualUpdateMs = 0;
  private trafficVisible = true;
  private roadsVisible = true;
  private lightsVisible = true;
  private glowVisible = true;
  private representation: "surface" | "semantics" | "metric" = "surface";
  private readonly surfaceHeights = new Map<string, number>();
  private readonly trafficSurfaceHeights = new Map<string, number>();
  private readonly visibilityOffset = new Cartesian3();
  private lastVisibilityStatsMs = Number.NEGATIVE_INFINITY;
  private cachedVisibleLampInstances = 0;
  private cachedVisibleRoadLampFixtures = 0;
  private cachedVisibleConnectorLamps = 0;
  private cachedVisibleGlowSegments = 0;
  private cachedVisibleGlowVertices = 0;
  private readonly forceNightVisibility =
    import.meta.env.DEV &&
    new URLSearchParams(window.location.search).get("forceRoadNightVisibility") === "1";

  constructor(
    private readonly viewer: Viewer,
    private readonly worldRelevance?: WorldRelevanceField
  ) {
    const params =
      import.meta.env.DEV && typeof window !== "undefined"
        ? new URLSearchParams(window.location.search)
        : undefined;
    this.isolationMode = import.meta.env.DEV
      ? parseRoadPerformanceIsolation(getWorldPerfIsolationAtBoot())
      : "full";
    this.isolation = Object.freeze({ ...ROAD_PERFORMANCE_ISOLATIONS[this.isolationMode] });
    this.attributionEnabled =
      import.meta.env.DEV &&
      !!(
        isWorldPerfBenchmarkActiveAtBoot() ||
        params?.has("worldPerfIsolation") ||
        params?.has("roadIsolation") ||
        params?.get("roadAttribution") === "1"
      );
    this.attribution = createRoadAttributionTelemetry(this.isolationMode, this.isolation);
    this.worldRelevanceArm = readWorldRelevanceRoadArm();
    this.batchingArm = readRoadBatchingArm();
    this.fullPreparationBudgetMs = readFullPreparationBudgetMs();
    this.relevanceTelemetry = {
      arm: this.worldRelevanceArm,
      batchingArm: this.batchingArm,
      batchesByBand: emptyBandCounts(),
      primitiveOwnersByBand: emptyBandCounts(),
      expensivePrimitiveOwnersByBand: emptyBandCounts(),
      cheapPrimitiveOwnersByBand: emptyBandCounts(),
      visualUnitsByBand: emptyBandCounts(),
      promotions: 0,
      demotions: 0,
      promotionQueueDepth: 0,
      promotionQueuePeak: 0,
      promotionMs: 0,
      demotionMs: 0,
      transitionMs: 0,
      tierTransitionCounts: {},
      batchesByTier: emptyTierCounts(),
      primitiveOwnersByTier: emptyTierCounts(),
      visualUnitsByTier: emptyTierCounts(),
      instancesByTier: emptyTierCounts(),
      verticesByTier: emptyTierCounts(),
      estimatedCommandsByTier: emptyTierCounts(),
      rebuildsByTier: emptyTierCounts(),
      ownersByType: emptyOwnerTypeCounts(),
      retainedTierSwaps: 0,
      lifecycle: Object.assign(this.lifecycleCounters, {
        retainedResources: 0,
        retirementQueueDepth: 0,
        retirementQueuePeak: 0,
        transitionFrameLastMs: 0,
        transitionFrameP50Ms: 0,
        transitionFrameP95Ms: 0,
        transitionFrameP99Ms: 0,
        transitionFrameMaxMs: 0,
        transitionBudgetOverruns: 0,
        transitionBudgetOverrunMaxMs: 0,
        sceneRemoveMs: 0,
        destroyMs: 0,
        preparationMs: 0,
        swapMs: 0
      }),
      fullPreparation: Object.assign(this.fullMetricCacheTelemetry, {
        budgetMs: this.fullPreparationBudgetMs,
        queueDepth: 0,
        queuePeak: 0,
        candidateQueueDepth: 0,
        candidateQueuePeak: 0,
        frameSamples: 0,
        frameP50Ms: 0,
        frameP95Ms: 0,
        frameP99Ms: 0,
        frameMaxMs: 0,
        budgetOverruns: 0,
        budgetOverrunMaxMs: 0,
        worstMicroBatchMs: 0,
        cacheCpuSavedMs: 0,
        readySwaps: 0,
        waitReadyTotalMs: 0,
        waitReadyMaxMs: 0,
        staleCandidateInstalls: 0,
        fullBuilds: 0,
        geometryHydrationMs: 0,
        connectorsMs: 0,
        primitiveConstructorMs: 0,
        primitiveConstructorP50Ms: 0,
        primitiveConstructorP95Ms: 0,
        primitiveConstructorMaxMs: 0,
        groundConstructorMs: 0,
        groundConstructorP50Ms: 0,
        groundConstructorP95Ms: 0,
        groundConstructorMaxMs: 0,
        sceneAddMs: 0,
        physicalPrimitiveChunks: 0,
        instancesBuilt: 0,
        verticesBuilt: 0
      })
    };
  }

  get rebuildQueueDepth(): number {
    return (
      this.rebuildQueue.size +
      this.persistentTransitionQueue.size +
      this.fullMetricPreparationQueue.size +
      this.fullMetricCandidateQueue.size
    );
  }

  /** O(1) diagnostic snapshot; the same object is updated incrementally in DEV. */
  get attributionTelemetry(): Readonly<RoadAttributionTelemetry> {
    this.attribution.current.residentTiles = this.tiles.size;
    this.attribution.current.rebuildQueueDepth = this.rebuildQueueDepth;
    const lifecycle = this.relevanceTelemetry.lifecycle;
    lifecycle.retirementQueueDepth = this.retirementQueue.size;
    lifecycle.retirementQueuePeak = this.retirementQueue.peak;
    lifecycle.transitionFrameP50Ms = samplePercentile(this.transitionFrameSamples, 0.5);
    lifecycle.transitionFrameP95Ms = samplePercentile(this.transitionFrameSamples, 0.95);
    lifecycle.transitionFrameP99Ms = samplePercentile(this.transitionFrameSamples, 0.99);
    const preparation = this.relevanceTelemetry.fullPreparation;
    preparation.queueDepth = this.fullMetricPreparationQueue.size;
    preparation.candidateQueueDepth = this.fullMetricCandidateQueue.size;
    preparation.frameP50Ms = samplePercentile(this.fullPreparationFrameSamples, 0.5);
    preparation.frameP95Ms = samplePercentile(this.fullPreparationFrameSamples, 0.95);
    preparation.frameP99Ms = samplePercentile(this.fullPreparationFrameSamples, 0.99);
    preparation.primitiveConstructorP50Ms = samplePercentile(
      this.fullPrimitiveConstructionSamples,
      0.5
    );
    preparation.primitiveConstructorP95Ms = samplePercentile(
      this.fullPrimitiveConstructionSamples,
      0.95
    );
    preparation.groundConstructorP50Ms = samplePercentile(this.fullGroundConstructionSamples, 0.5);
    preparation.groundConstructorP95Ms = samplePercentile(this.fullGroundConstructionSamples, 0.95);
    return this.attribution;
  }

  /** Constant-time counters for settled-scene benchmark sampling. */
  get lampStabilityTelemetry(): LampStabilityTelemetry {
    return {
      physicalPlanChanges: this.lampPhysicalPlanChanges,
      densityChanges: this.lampDensityChanges,
      tileAdmissions: this.lampTileAdmissions,
      tileRemovals: this.lampTileRemovals,
      emergencyTierChanges: this.lampEmergencyTierChanges,
      guardTier: this.lampGuardTier
    };
  }

  private attributionNow(): number {
    return this.attributionEnabled ? performance.now() : 0;
  }

  private recordTiming(key: RoadTimingScalarKey, elapsedMs: number): void {
    if (!this.attributionEnabled) return;
    this.attribution.timingTotals[key] += elapsedMs;
    this.attribution.timingMax[key] = Math.max(this.attribution.timingMax[key], elapsedMs);
    if (key === "roadUpdateMs") this.attribution.frame.roadUpdateMs += elapsedMs;
    else if (key === "trafficSystemUpdateMs") {
      this.attribution.frame.trafficSystemUpdateMs += elapsedMs;
    } else if (key === "trafficVisualUpdateMs") {
      this.attribution.frame.trafficVisualUpdateMs += elapsedMs;
    } else if (key === "rebuildMs") {
      this.attribution.frame.rebuildMs += elapsedMs;
    }
  }

  private recordRebuildPhase(key: RoadRebuildPhaseKey, elapsedMs: number): void {
    if (!this.attributionEnabled) return;
    this.attribution.frame.rebuildPhases[key] += elapsedMs;
    this.attribution.timingTotals.rebuildPhases[key] += elapsedMs;
    this.attribution.timingMax.rebuildPhases[key] = Math.max(
      this.attribution.timingMax.rebuildPhases[key],
      elapsedMs
    );
  }

  private recordRebuildSample(
    tile: RenderedRoadTile,
    totalMs: number,
    phases: RoadRebuildPhaseTelemetry
  ): void {
    if (!this.attributionEnabled) return;
    const ring = this.attribution.rebuildSamples;
    const sample: RoadRebuildTimingSample = {
      totalMs,
      sourceTile: tile.key,
      sourceSegments: tile.data.segments.length,
      sourceConnectors: tile.data.connectors.length,
      phases: { ...phases }
    };
    if (ring.values.length < ring.capacity) ring.values.push(sample);
    else ring.values[ring.nextIndex] = sample;
    ring.nextIndex = (ring.nextIndex + 1) % ring.capacity;
    ring.totalRecorded += 1;
  }

  private resetFrameAttribution(): void {
    if (!this.attributionEnabled) return;
    const frame = this.attribution.frame;
    frame.roadUpdateMs = 0;
    frame.trafficSystemUpdateMs = 0;
    frame.trafficVisualUpdateMs = 0;
    frame.rebuildMs = 0;
    for (const key of Object.keys(frame.rebuildPhases) as RoadRebuildPhaseKey[]) {
      frame.rebuildPhases[key] = 0;
    }
    for (const key of Object.keys(frame.traffic) as RoadTrafficWorkKey[]) {
      frame.traffic[key] = 0;
    }
  }

  private recordTrafficWork(key: RoadTrafficWorkKey): void {
    if (!this.attributionEnabled) return;
    this.attribution.cumulative.traffic[key] += 1;
    this.attribution.frame.traffic[key] += 1;
  }

  private tileRepresentationTelemetry(tile: RenderedRoadTile): RoadRepresentationTelemetry {
    return {
      farSurfacePrimitives: Number(!!tile.surface),
      nearSurfacePrimitives: Number(!!tile.nearSurface),
      shoulderPrimitives: Number(!!tile.shoulders),
      markingPrimitives: Number(!!tile.markings),
      bridgeCollections: Number(!!tile.bridges),
      semanticPrimitives: Number(!!tile.semantics),
      glowPrimitives: Number(!!tile.glow),
      cheapCorridorCollections: Number(!!tile.cheapCorridor),
      lampCollections: Number(!!tile.lights),
      trafficCollections: Number(!!tile.traffic),
      farSurfaceSegments: tile.farSurfaceSegments,
      nearSurfaceSegments: tile.nearSurfaceSegments,
      shoulderSegments: tile.shoulderSegments,
      markingSegments: tile.markingSegments,
      bridgeSegments: tile.bridgeSegments,
      semanticSegments: tile.semanticSegments,
      glowSegments: tile.glowSegments,
      glowVertices: tile.glowVertices,
      cheapCorridorSegments: tile.cheapCorridorSegments,
      connectorJunctions: tile.connectorJunctions,
      connectorJunctionTriangles: tile.connectorJunctionTriangles,
      lampBillboards: tile.materializedLampFixtures + tile.materializedConnectorLamps,
      trafficStreams: tile.trafficStreams.length,
      trafficHeadlights: tile.trafficStreams.length,
      trafficTaillights: tile.trafficStreams.length,
      trafficBillboards: tile.traffic?.length ?? 0
    };
  }

  private recordRepresentations(tile: RenderedRoadTile, event: "built" | "removed"): void {
    if (!this.attributionEnabled) return;
    const snapshot = this.tileRepresentationTelemetry(tile);
    const cumulative = this.attribution.cumulative[event];
    const direction = event === "built" ? 1 : -1;
    for (const key of ROAD_REPRESENTATION_KEYS) {
      cumulative[key] += snapshot[key];
      this.attribution.current[key] = Math.max(
        0,
        this.attribution.current[key] + snapshot[key] * direction
      );
    }
    this.recordRoadClassRepresentations(tile, event);
  }

  private recordResidentRoadClasses(tile: RenderedRoadTile, event: "built" | "removed"): void {
    if (!this.attributionEnabled) return;
    const direction = event === "built" ? 1 : -1;
    for (const roadClass of ROAD_ATTRIBUTION_CLASSES) {
      const count = tile.classCounts[roadClass].residentSegments;
      this.attribution.classes[event][roadClass].residentSegments += count;
      this.attribution.classes.current[roadClass].residentSegments = Math.max(
        0,
        this.attribution.classes.current[roadClass].residentSegments + count * direction
      );
    }
  }

  private recordRoadClassRepresentations(tile: RenderedRoadTile, event: "built" | "removed"): void {
    const direction = event === "built" ? 1 : -1;
    for (const roadClass of ROAD_ATTRIBUTION_CLASSES) {
      const tileClass = tile.classCounts[roadClass];
      const current = this.attribution.classes.current[roadClass];
      const cumulative = this.attribution.classes[event][roadClass];
      for (const key of ROAD_CLASS_REPRESENTATION_KEYS) {
        cumulative[key] += tileClass[key];
        current[key] = Math.max(0, current[key] + tileClass[key] * direction);
      }
    }
  }

  /**
   * Tear down tile representations.
   *
   * `scope: "lighting"` keeps the geometry core — pavement, shoulders,
   * markings, junction pavement and bridges — because a night, emission or
   * lamp band change cannot alter road topology or LOD. Only the lighting
   * representations are released. Measurement: lighting-only repeats
   * reconstructed 1,783 ms of identical geometry per 20 s capture, 57% of all
   * road geometry work, at 53.9 ms per rebuild against 8.3 ms for a genuine
   * first materialization.
   */
  /**
   * Update a segment's baked pavement colour without touching its vertices.
   *
   * Pavement colour carries a night-light spill term, so a night or emission
   * change genuinely alters it — freezing it would leave pavement at stale
   * brightness. Cesium exposes per-instance attributes by id after a primitive
   * is ready, which lets the colour change while the geometry is reused.
   * Primitives still preparing asynchronously throw on lookup, so failures are
   * swallowed: the tile is redrawn with correct colour when it next builds.
   */
  private refreshSegmentPavementColour(
    tile: RenderedRoadTile,
    segment: RoadSegment,
    colour: Color
  ): void {
    const value = ColorGeometryInstanceAttribute.toValue(colour);
    // Only the two pavement primitives bake the night spill term and key their
    // instances by the bare segment id. Shoulders (#696967) and markings
    // (yellow/white) are fixed colours under `:shoulder` / `:centerline` ids, so
    // they neither need refreshing nor would match this lookup.
    for (const primitive of [tile.nearSurface, tile.surface]) {
      if (!primitive || !primitive.ready) continue;
      try {
        const attributes = primitive.getGeometryInstanceAttributes(segment.id);
        if (attributes?.color) {
          attributes.color = value;
          this.lightingRefreshStats.geometryObjectsReused += 1;
        }
      } catch {
        // Never silent: a swallowed failure here would leave pavement frozen at
        // stale brightness, which is the exact defect this path must avoid.
        this.lightingRefreshStats.colourRefreshFailures += 1;
      }
    }
  }

  private removeTileRepresentations(
    tile: RenderedRoadTile,
    scope: "all" | "lighting" = "all",
    deferred = false,
    preserveCorridor = false
  ): void {
    if (!preserveCorridor) this.recordRepresentations(tile, "removed");
    const geometryCore = scope === "all";
    const removeScene = <T extends { isDestroyed(): boolean; destroy(): unknown }>(
      primitive: T | undefined
    ) => {
      if (!primitive) return;
      const removed = this.viewer.scene.primitives.remove(primitive);
      if (!removed && usesPersistentRoadOwnership(this.batchingArm) && !deferred)
        destroyPrimitive(primitive);
    };
    const removeGround = (primitive: GroundPolylinePrimitive | undefined) => {
      if (!primitive) return;
      const removed = this.viewer.scene.groundPrimitives.remove(primitive);
      if (!removed && usesPersistentRoadOwnership(this.batchingArm) && !deferred)
        destroyPrimitive(primitive);
    };
    if (geometryCore) {
      removeGround(tile.surface);
      removeScene(tile.shoulders);
      removeScene(tile.nearSurface);
      removeScene(tile.markings);
      removeScene(tile.bridges);
      if (!preserveCorridor) removeScene(tile.cheapCorridor);
    }
    if (tile.lights) {
      removeScene(tile.lights);
      this.destroyedLampCollections += 1;
    }
    removeGround(tile.glow);
    removeScene(tile.traffic);
    if (geometryCore && tile.semantics) {
      removeGround(tile.semantics);
    }
    if (geometryCore) {
      tile.surface = undefined;
      tile.shoulders = undefined;
      tile.nearSurface = undefined;
      tile.markings = undefined;
      tile.bridges = undefined;
      if (!preserveCorridor) {
        tile.cheapCorridor = undefined;
        tile.cheapCorridorTier = undefined;
      }
      tile.semantics = undefined;
      tile.retainedFullMetric = false;
      tile.retainedSurface = false;
      tile.farSurfaceSegments = 0;
      tile.nearSurfaceSegments = 0;
      tile.shoulderSegments = 0;
      tile.markingSegments = 0;
      tile.bridgeSegments = 0;
      tile.cheapCorridorSegments = 0;
    }
    tile.lights = undefined;
    tile.glow = undefined;
    tile.traffic = undefined;
    tile.trafficStreams = [];
    tile.materializedLampFixtures = 0;
    tile.materializedConnectorLamps = 0;
    // Geometry-owned: junction pavement and semantic lines survive a lighting
    // refresh, so zeroing them here would leave them zero permanently — the
    // end-of-rebuild restore is itself guarded to the full path.
    if (geometryCore) {
      tile.semanticSegments = 0;
      tile.connectorJunctions = 0;
      tile.connectorJunctionTriangles = 0;
    }
    tile.glowSegments = 0;
    tile.glowVertices = 0;
    tile.glowAnchors = [];
    for (const roadClass of ROAD_ATTRIBUTION_CLASSES) {
      const telemetry = tile.classCounts[roadClass];
      for (const key of ROAD_CLASS_REPRESENTATION_KEYS) telemetry[key] = 0;
    }
  }

  setVisibility(
    roads: boolean,
    lights: boolean,
    glow = lights,
    traffic = lights,
    force = false
  ): void {
    roads = roads && this.isolation.surfaces;
    lights = lights && this.isolation.lamps;
    glow = glow && this.isolation.glow;
    traffic = traffic && this.isolation.traffic;
    if (
      !force &&
      roads === this.roadsVisible &&
      lights === this.lightsVisible &&
      glow === this.glowVisible &&
      traffic === this.trafficVisible
    )
      return;
    this.roadsVisible = roads;
    this.lightsVisible = lights;
    this.glowVisible = glow;
    this.trafficVisible = traffic;
    for (const tile of this.tiles.values()) {
      this.applyTileRepresentationVisibility(tile);
    }
  }

  private detachPersistentPrimitive<
    T extends { show: boolean; isDestroyed(): boolean; destroy(): unknown }
  >(collection: RoadPrimitiveCollection<T>, primitive?: T): boolean {
    if (!primitive || primitive.isDestroyed() || !collection.contains(primitive)) return false;
    primitive.show = false;
    const startedMs = this.attributionNow();
    const destroyPrimitives = collection.destroyPrimitives;
    collection.destroyPrimitives = false;
    let removed = false;
    try {
      removed = collection.remove(primitive);
    } finally {
      collection.destroyPrimitives = destroyPrimitives;
    }
    this.relevanceTelemetry.lifecycle.sceneRemoveMs += this.attributionNow() - startedMs;
    if (removed) this.relevanceTelemetry.lifecycle.retainedResources += 1;
    return removed;
  }

  private attachPersistentPrimitive<
    T extends { show: boolean; isDestroyed(): boolean; destroy(): unknown }
  >(collection: RoadPrimitiveCollection<T>, primitive?: T): boolean {
    if (!primitive || primitive.isDestroyed() || collection.contains(primitive)) return false;
    collection.add(primitive);
    this.relevanceTelemetry.lifecycle.retainedResources = Math.max(
      0,
      this.relevanceTelemetry.lifecycle.retainedResources - 1
    );
    return true;
  }

  private queuePrimitiveRetirement<T extends RoadRetirablePrimitive>(
    collection: RoadPrimitiveCollection<T>,
    primitive?: T
  ): void {
    if (!primitive || primitive.isDestroyed()) return;
    this.detachPersistentPrimitive(collection, primitive);
    if (
      this.retirementQueue.enqueue(primitive, (retired) => {
        const startedMs = this.attributionNow();
        destroyPrimitive(retired);
        this.relevanceTelemetry.lifecycle.destroyMs += this.attributionNow() - startedMs;
        this.lifecycleCounters.destroyedRepresentations += 1;
      })
    ) {
      this.lifecycleCounters.deferredDestroys += 1;
      this.relevanceTelemetry.lifecycle.retainedResources = Math.max(
        0,
        this.relevanceTelemetry.lifecycle.retainedResources - 1
      );
    }
  }

  private setPersistentResourceAttachment(
    tile: RenderedRoadTile,
    tier: RoadRepresentationTier
  ): void {
    const scene = this.viewer.scene.primitives as unknown as RoadPrimitiveCollection<
      Primitive | PolylineCollection | BillboardCollection
    >;
    const ground = this.viewer.scene
      .groundPrimitives as unknown as RoadPrimitiveCollection<GroundPolylinePrimitive>;
    const full = tier === "FULL_METRIC";
    const surface = full || tier === "SURFACE";
    const corridor = tier === "CORRIDOR" || tier === "MAJOR_NETWORK";
    const set = <T extends { show: boolean; isDestroyed(): boolean; destroy(): unknown }>(
      collection: RoadPrimitiveCollection<T>,
      primitive: T | undefined,
      attached: boolean
    ) => {
      if (attached) this.attachPersistentPrimitive(collection, primitive);
      else this.detachPersistentPrimitive(collection, primitive);
    };
    set(ground, tile.surface, surface);
    set(scene, tile.nearSurface, surface);
    set(scene, tile.bridges, surface);
    set(ground, tile.glow, surface);
    set(ground, tile.semantics, surface);
    set(scene, tile.shoulders, full);
    set(scene, tile.markings, full);
    set(scene, tile.lights, full);
    set(scene, tile.traffic, full);
    set(scene, tile.cheapCorridor, corridor);
  }

  private assertPersistentOwnership(tile: RenderedRoadTile): void {
    if (!import.meta.env.DEV || !usesPersistentRoadOwnership(this.batchingArm)) return;
    const expensiveVisible = [
      tile.surface,
      tile.nearSurface,
      tile.shoulders,
      tile.markings,
      tile.bridges,
      tile.glow,
      tile.lights,
      tile.traffic
    ].some((primitive) => primitive?.show);
    const corridorVisible = !!tile.cheapCorridor?.show;
    if (expensiveVisible && corridorVisible) {
      throw new Error(`Road batch ${tile.key} exposes old and new representations simultaneously`);
    }
    if (
      (tile.materializedRepresentationTier === "CORRIDOR" ||
        tile.materializedRepresentationTier === "MAJOR_NETWORK") &&
      !tile.cheapCorridor
    ) {
      throw new Error(`Road batch ${tile.key} is missing its valid corridor fallback`);
    }
  }

  private capturePersistentMetrics(tile: RenderedRoadTile): PersistentRoadMetrics {
    return {
      renderedSegments: tile.renderedSegments,
      renderedVertices: tile.renderedVertices,
      renderedTriangles: tile.renderedTriangles,
      metricVertices: tile.metricVertices,
      metricTriangles: tile.metricTriangles,
      eligibleLitRoads: tile.eligibleLitRoads,
      glowSegments: tile.glowSegments,
      glowVertices: tile.glowVertices,
      glowAnchors: tile.glowAnchors,
      trafficStreams: tile.trafficStreams,
      farSurfaceSegments: tile.farSurfaceSegments,
      nearSurfaceSegments: tile.nearSurfaceSegments,
      shoulderSegments: tile.shoulderSegments,
      markingSegments: tile.markingSegments,
      bridgeSegments: tile.bridgeSegments,
      semanticSegments: tile.semanticSegments,
      connectorJunctions: tile.connectorJunctions,
      connectorJunctionTriangles: tile.connectorJunctionTriangles,
      materializedLampFixtures: tile.materializedLampFixtures,
      materializedConnectorLamps: tile.materializedConnectorLamps
    };
  }

  private restorePersistentMetrics(tile: RenderedRoadTile, metrics: PersistentRoadMetrics): void {
    Object.assign(tile, metrics);
  }

  private prepareCheapCorridor(
    tile: RenderedRoadTile,
    tier: "CORRIDOR" | "MAJOR_NETWORK",
    mpp: number
  ): { primitive: PolylineCollection; segments: number; vertices: number; bridges: number } {
    const policy = roadVisualPolicyForBand(
      tier === "CORRIDOR" ? "MID_GUARD" : "BACKGROUND",
      this.currentAltitudeMeters
    );
    const primitive = new PolylineCollection();
    const quality = this.state?.quality ?? "high";
    const nightStrength =
      (this.forceNightVisibility ? 1 : (this.state?.nightFactor ?? 0)) *
      ((this.state?.majorRoadGlowWeight ?? 0) + (this.state?.localRoadGlowWeight ?? 0));
    const color =
      nightStrength > 0.04
        ? Color.fromCssColorString("#ffc06b").withAlpha(clampRoadAlpha(0.3 + nightStrength * 0.48))
        : Color.fromCssColorString("#55585a").withAlpha(0.82);
    let segments = 0;
    let vertices = 0;
    let bridges = 0;
    try {
      for (const segment of tile.data.segments) {
        const width = resolveRoadWidth(segment);
        const rawLod = roadLodFor(segment.roadClass, width, mpp);
        if (rawLod === "hidden") continue;
        if (this.representation === "metric" && rawLod !== "near") continue;
        if (
          !roadSurfaceEnabledAt(segment.roadClass, mpp, quality, this.budget?.roadDetail ?? 1) ||
          !roadSegmentVisibleInPolicy(segment, policy)
        )
          continue;
        const flags = activeRoadFlags(segment);
        if (flags.has("tunnel") || flags.has("indoor")) continue;
        const bridge = flags.has("bridge");
        const level = segment.levelRules?.[0]?.value ?? 1;
        primitive.add({
          positions: this.surfaceLinePositions(segment, bridge ? Math.max(1, level) * 3.5 : 0),
          width: 1.5,
          material: Material.fromType(Material.ColorType, { color })
        });
        segments += 1;
        vertices += segment.geometry.length;
        if (bridge) bridges += 1;
      }
      primitive.show = false;
      return { primitive, segments, vertices, bridges };
    } catch (error) {
      destroyPrimitive(primitive);
      throw error;
    }
  }

  private applyTileRepresentationVisibility(tile: RenderedRoadTile): void {
    const tier = tile.materializedRepresentationTier;
    const policy = roadVisualPolicyForBand(
      tile.materializedRelevanceBand,
      this.currentAltitudeMeters
    );
    const full = tier === "FULL_METRIC";
    const surface = full || tier === "SURFACE";
    const corridor = tier === "CORRIDOR" || tier === "MAJOR_NETWORK";
    if (tile.surface) tile.surface.show = surface && this.roadsVisible;
    if (tile.nearSurface) tile.nearSurface.show = surface && this.roadsVisible;
    if (tile.shoulders) tile.shoulders.show = full && this.roadsVisible;
    if (tile.markings) tile.markings.show = full && this.roadsVisible;
    if (tile.bridges) tile.bridges.show = surface && this.roadsVisible;
    if (tile.glow) tile.glow.show = surface && this.glowVisible;
    if (tile.cheapCorridor) {
      tile.cheapCorridor.show =
        corridor && tile.cheapCorridorTier === tier && (this.roadsVisible || this.glowVisible);
    }
    if (tile.lights) tile.lights.show = full && policy.lamps && this.lightsVisible;
    if (tile.traffic) tile.traffic.show = full && policy.traffic && this.trafficVisible;
    if (tile.semantics) {
      tile.semantics.show = surface && this.roadsVisible && this.representation === "semantics";
    }
  }

  private fullMetricStyleRevision(): string {
    const quality = this.state?.quality ?? "high";
    const budget = this.budget;
    // Camera position, heading, relevance band and FPS are intentionally absent.
    // These values are the actual visual-semantic/config inputs that decide
    // whether a metric component exists.
    return [
      "full-metric-v1",
      this.representation,
      quality,
      budget?.roadDetail ?? 1,
      budget?.roadShoulderDetail ?? 1,
      budget?.roadMarkingDetail ?? 1,
      Number(this.isolation.surfaces),
      Number(this.isolation.shoulders),
      Number(this.isolation.markings),
      Number(this.isolation.bridges)
    ].join("|");
  }

  private fullMetricCacheKeyInput(tile: RenderedRoadTile): PreparedRoadMetricGeometryKeyInput {
    return {
      batchId: tile.key,
      semanticRevision: tile.semanticRevision,
      tier: "FULL_METRIC",
      styleRevision: this.fullMetricStyleRevision()
    };
  }

  private metricRibbonPayload(
    id: string,
    component: PreparedRoadMetricPayload["component"],
    segment: RoadSegment,
    widthMeters: number,
    extraHeightMeters = 0,
    preparedContext?: PreparedMetricSegmentContext
  ): PreparedRoadMetricPayload | undefined {
    const origin = segment.geometry[0];
    if (!origin || segment.geometry.length < 2) return undefined;
    const context = preparedContext ?? this.prepareMetricSegmentContext(segment);
    const cosLatitude = context.cosLatitude;
    const centerline = context.centerline;
    const ribbon = buildMetricRoadRibbon(centerline, widthMeters);
    if (ribbon.vertices.length < 4 || ribbon.indices.length < 6) return undefined;

    const values = new Float64Array(ribbon.vertices.length * 3);
    for (let index = 0; index < ribbon.vertices.length; index += 1) {
      const vertex = ribbon.vertices[index];
      const position = Cartesian3.fromDegrees(
        origin.longitude + vertex.xMeters / (111_320 * cosLatitude),
        origin.latitude + vertex.yMeters / 110_540,
        context.surfaceHeights[vertex.centerlineIndex] +
          ROAD_SURFACE_BIAS_METERS +
          extraHeightMeters
      );
      values[index * 3] = position.x;
      values[index * 3 + 1] = position.y;
      values[index * 3 + 2] = position.z;
    }
    const indices =
      ribbon.vertices.length > 65_535
        ? new Uint32Array(ribbon.indices)
        : new Uint16Array(ribbon.indices);
    // Cesium's runtime accepts any indexed numeric array here; its declaration
    // unnecessarily narrows the input to mutable number[]. Avoid materialising
    // a second JS number array beside the cache's typed payload.
    const sphere = BoundingSphere.fromVertices(values as unknown as number[]);
    return {
      id,
      component,
      values,
      indices,
      boundingCenter: [sphere.center.x, sphere.center.y, sphere.center.z],
      boundingRadius: sphere.radius,
      vertices: ribbon.vertices.length,
      triangles: ribbon.indices.length / 3
    };
  }

  private prepareMetricSegmentContext(segment: RoadSegment): PreparedMetricSegmentContext {
    const origin = segment.geometry[0];
    const cosLatitude = Math.max(0.05, Math.cos((origin.latitude * Math.PI) / 180));
    return {
      origin,
      cosLatitude,
      centerline: segment.geometry.map((point) => ({
        xMeters: (point.longitude - origin.longitude) * 111_320 * cosLatitude,
        yMeters: (point.latitude - origin.latitude) * 110_540
      })),
      surfaceHeights: segment.geometry.map((point) => this.surfaceHeightAt(point))
    };
  }

  private prepareFullMetricSegment(
    tile: RenderedRoadTile,
    segment: RoadSegment,
    mpp: number,
    componentIndex: number,
    contexts: Map<string, PreparedMetricSegmentContext>
  ): readonly PreparedRoadMetricPayload[] {
    if (!this.isolation.surfaces) return [];
    const width = resolveRoadWidth(segment);
    if (roadLodFor(segment.roadClass, width, mpp) !== "near" || !tile.nearDetail) return [];
    if (
      !roadSurfaceEnabledAt(
        segment.roadClass,
        mpp,
        this.state?.quality ?? "high",
        this.budget?.roadDetail ?? 1
      )
    )
      return [];
    const flags = activeRoadFlags(segment);
    if (flags.has("tunnel") || flags.has("indoor")) return [];
    const fullPolicy = roadVisualPolicyForBand("CORE", this.currentAltitudeMeters);
    if (!roadSegmentVisibleInPolicy(segment, fullPolicy)) return [];

    const payloads: PreparedRoadMetricPayload[] = [];
    let context = contexts.get(segment.id);
    if (!context) {
      context = this.prepareMetricSegmentContext(segment);
      contexts.set(segment.id, context);
    }
    const surface = roadSurfaceAt(segment);
    const bridgeHeight = flags.has("bridge")
      ? Math.max(1, segment.levelRules?.[0]?.value ?? 1) * 3.5
      : 0;
    if (componentIndex === 0) {
      const pavement = this.metricRibbonPayload(
        segment.id,
        "pavement",
        segment,
        width,
        bridgeHeight,
        context
      );
      if (pavement) payloads.push(pavement);
      return payloads;
    }
    if (
      componentIndex === 1 &&
      !flags.has("bridge") &&
      this.isolation.shoulders &&
      (this.state?.quality ?? "high") === "ultra" &&
      (this.budget?.roadShoulderDetail ?? 1) > 0.62 &&
      ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass)
    ) {
      const shoulder = this.metricRibbonPayload(
        `${segment.id}:shoulder`,
        "shoulder",
        segment,
        width + (segment.roadClass === "motorway" ? 3 : 1.6),
        -0.015,
        context
      );
      if (shoulder) payloads.push(shoulder);
      return payloads;
    }
    if (
      componentIndex === 2 &&
      !flags.has("bridge") &&
      this.isolation.markings &&
      (this.budget?.roadMarkingDetail ?? 1) > 0.42 &&
      width >= 6 &&
      ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass) &&
      surface !== "dirt" &&
      surface !== "gravel"
    ) {
      const marking = this.metricRibbonPayload(
        `${segment.id}:centerline`,
        "marking",
        segment,
        segment.direction === "both" ? 0.16 : 0.11,
        0.015,
        context
      );
      if (marking) payloads.push(marking);
    }
    return payloads;
  }

  private ensureFullMetricPreparation(
    tile: RenderedRoadTile,
    request: RoadTransitionRequest
  ): boolean {
    const keyInput = this.fullMetricCacheKeyInput(tile);
    const cacheKey = preparedRoadMetricGeometryKey(keyInput);
    const existing = this.fullMetricPreparations.get(tile.key);
    if (existing?.cacheKey === cacheKey) {
      if (existing.request.revision !== request.revision) {
        if (!tile.lifecycle.beginPreparation(request)) return true;
        existing.request = request;
        existing.paused = false;
        this.fullMetricCacheTelemetry.partialHits += 1;
        this.fullMetricCacheTelemetry.resumedPreparations += 1;
      }
      this.fullMetricPreparationQueue.add(tile.key);
      return true;
    }
    const cacheConsumer = `${cacheKey}|request:${request.revision}`;
    const alreadyConsumed = this.fullMetricCacheConsumers.has(cacheConsumer);
    const cached = alreadyConsumed
      ? this.fullMetricCache.peek(cacheKey)
      : this.fullMetricCache.get(cacheKey);
    if (cached) {
      if (!alreadyConsumed) {
        this.fullMetricCacheConsumers.add(cacheConsumer);
        this.relevanceTelemetry.fullPreparation.cacheCpuSavedMs += cached.prepareCpuMs;
      }
      return false;
    }
    if (existing) {
      this.fullMetricPreparations.delete(tile.key);
      this.fullMetricPreparationQueue.delete(tile.key);
      this.fullMetricCacheTelemetry.cancelledPreparations += 1;
    }
    if (!tile.lifecycle.beginPreparation(request)) return true;
    const mpp = this.state?.groundMetresPerPixel ?? tile.lastMpp;
    const sourceUnits = Array.from({ length: tile.data.segments.length * 3 }, (_, index) => index);
    const contexts = new Map<string, PreparedMetricSegmentContext>();
    const contextAccounting = { bytes: 0 };
    const task = new IncrementalRoadMetricPreparation({
      key: keyInput,
      sources: sourceUnits,
      prepare: (unit) => {
        const segment = tile.data.segments[Math.floor(unit / 3)];
        const hadContext = contexts.has(segment.id);
        const payloads = this.prepareFullMetricSegment(tile, segment, mpp, unit % 3, contexts);
        if (!hadContext && contexts.has(segment.id)) {
          contextAccounting.bytes += segment.geometry.length * 24 + 64;
        }
        return payloads;
      }
    });
    this.fullMetricPreparations.set(tile.key, {
      request,
      cacheKey,
      styleRevision: keyInput.styleRevision,
      mpp,
      task,
      contextBytes: () => contextAccounting.bytes,
      paused: false
    });
    this.fullMetricPreparationQueue.add(tile.key);
    this.relevanceTelemetry.fullPreparation.queuePeak = Math.max(
      this.relevanceTelemetry.fullPreparation.queuePeak,
      this.fullMetricPreparationQueue.size
    );
    return true;
  }

  private processFullMetricPreparations(budgetMs = this.fullPreparationBudgetMs): void {
    if (
      budgetMs <= 0 ||
      this.batchingArm !== "incremental" ||
      this.fullMetricPreparationQueue.size === 0
    ) {
      this.fullMetricCacheTelemetry.partialPreparationBytes = [
        ...this.fullMetricPreparations.values()
      ].reduce((sum, job) => sum + job.task.partialBytes + job.contextBytes(), 0);
      return;
    }
    const frameStarted = performance.now();
    let remainingBudget = budgetMs;
    while (remainingBudget > 0) {
      const key = this.nextRebuildKey(this.fullMetricPreparationQueue);
      if (!key) break;
      const tile = this.tiles.get(key);
      const job = this.fullMetricPreparations.get(key);
      if (!tile || !job || tile.semanticRevision !== job.request.semanticRevision) {
        this.fullMetricPreparationQueue.delete(key);
        this.fullMetricPreparations.delete(key);
        this.fullMetricCacheTelemetry.cancelledPreparations += 1;
        continue;
      }
      if (tile.lifecycle.desiredTier !== "FULL_METRIC") {
        job.paused = true;
        this.fullMetricPreparationQueue.delete(key);
        continue;
      }
      const result = job.task.step({
        budgetMs: remainingBudget,
        maxSources: 192,
        now: () => performance.now()
      });
      this.relevanceTelemetry.lifecycle.preparationMs += result.elapsedMs;
      this.relevanceTelemetry.promotionMs += result.elapsedMs;
      this.relevanceTelemetry.fullPreparation.worstMicroBatchMs = Math.max(
        this.relevanceTelemetry.fullPreparation.worstMicroBatchMs,
        result.worstMicroBatchMs
      );
      if (result.overrunMs > 0) {
        this.relevanceTelemetry.fullPreparation.budgetOverruns += 1;
        this.relevanceTelemetry.fullPreparation.budgetOverrunMaxMs = Math.max(
          this.relevanceTelemetry.fullPreparation.budgetOverrunMaxMs,
          result.overrunMs
        );
      }
      if (result.completed) {
        this.fullMetricCache.set(job.task.finish());
        this.fullMetricPreparationQueue.delete(key);
        this.fullMetricPreparations.delete(key);
        // Re-enter the normal persistent transition path. It will consume the
        // prepared payload and construct the Cesium owner exactly once.
        this.persistentTransitionQueue.add(key);
      }
      remainingBudget = Math.max(0, budgetMs - (performance.now() - frameStarted));
      if (!result.completed) break;
    }
    const frameMs = performance.now() - frameStarted;
    this.fullPreparationFrameSamples.push(frameMs);
    if (this.fullPreparationFrameSamples.length > 512) this.fullPreparationFrameSamples.shift();
    const telemetry = this.relevanceTelemetry.fullPreparation;
    telemetry.frameSamples += 1;
    telemetry.frameMaxMs = Math.max(telemetry.frameMaxMs, frameMs);
    telemetry.queueDepth = this.fullMetricPreparationQueue.size;
    this.fullMetricCacheTelemetry.partialPreparationBytes = [
      ...this.fullMetricPreparations.values()
    ].reduce((sum, job) => sum + job.task.partialBytes + job.contextBytes(), 0);
  }

  private retirePendingFullCandidate(tile: RenderedRoadTile, stale = false, force = false): void {
    if (!tile.pendingFullCandidate && !force) return;
    const scene = this.viewer.scene.primitives as unknown as RoadPrimitiveCollection<
      Primitive | PolylineCollection | BillboardCollection
    >;
    const ground = this.viewer.scene
      .groundPrimitives as unknown as RoadPrimitiveCollection<GroundPolylinePrimitive>;
    this.queuePrimitiveRetirement(ground, tile.surface);
    this.queuePrimitiveRetirement(scene, tile.shoulders);
    this.queuePrimitiveRetirement(scene, tile.nearSurface);
    this.queuePrimitiveRetirement(scene, tile.markings);
    this.queuePrimitiveRetirement(scene, tile.bridges);
    this.queuePrimitiveRetirement(scene, tile.lights);
    this.queuePrimitiveRetirement(ground, tile.glow);
    this.queuePrimitiveRetirement(scene, tile.traffic);
    this.queuePrimitiveRetirement(ground, tile.semantics);
    tile.surface = undefined;
    tile.shoulders = undefined;
    tile.nearSurface = undefined;
    tile.markings = undefined;
    tile.bridges = undefined;
    tile.lights = undefined;
    tile.glow = undefined;
    tile.traffic = undefined;
    tile.semantics = undefined;
    tile.pendingFullCandidate = undefined;
    this.fullMetricCandidateQueue.delete(tile.key);
    if (stale) this.relevanceTelemetry.fullPreparation.staleCandidateInstalls += 1;
  }

  private fullCandidateReady(tile: RenderedRoadTile): boolean {
    return [
      tile.surface,
      tile.shoulders,
      tile.nearSurface,
      tile.markings,
      tile.glow,
      tile.semantics
    ].every((primitive) => !primitive || primitive.ready);
  }

  private processFullMetricCandidateReadiness(): void {
    if (this.batchingArm !== "incremental" || this.fullMetricCandidateQueue.size === 0) return;
    for (const key of [...this.fullMetricCandidateQueue]) {
      const tile = this.tiles.get(key);
      const candidate = tile?.pendingFullCandidate;
      if (!tile || !candidate) {
        this.fullMetricCandidateQueue.delete(key);
        continue;
      }
      if (
        tile.semanticRevision !== candidate.request.semanticRevision ||
        tile.lifecycle.desiredRevision !== candidate.request.revision ||
        tile.lifecycle.desiredTier !== "FULL_METRIC"
      ) {
        this.retirePendingFullCandidate(tile, true);
        continue;
      }
      if (!this.fullCandidateReady(tile)) continue;
      if (!tile.lifecycle.markReady(candidate.request)) {
        this.retirePendingFullCandidate(tile, true);
        continue;
      }
      const previousBand = tile.materializedRelevanceBand;
      const previousTier = tile.materializedRepresentationTier;
      const swapStarted = this.attributionNow();
      this.recordRepresentations(tile, "removed");
      this.restorePersistentMetrics(tile, candidate.metrics);
      tile.classCounts = candidate.classCounts;
      tile.materializedNearDetail = tile.nearDetail;
      tile.materializedTrafficDetail = tile.trafficDetail;
      tile.materializedRelevanceBand = candidate.desiredBand;
      tile.materializedRepresentationTier = "FULL_METRIC";
      tile.retainedFullMetric = true;
      tile.retainedSurface = true;
      tile.retainedFullMetrics = undefined;
      tile.geometryBuilt = true;
      this.setPersistentResourceAttachment(tile, "FULL_METRIC");
      this.applyTileRepresentationVisibility(tile);
      this.assertPersistentOwnership(tile);
      tile.lifecycle.retain(previousTier);
      tile.lifecycle.completeSwap(candidate.request, false);
      tile.pendingFullCandidate = undefined;
      this.fullMetricCandidateQueue.delete(key);
      this.relevanceTelemetry.rebuildsByTier.FULL_METRIC += 1;
      this.recordRepresentations(tile, "built");
      const swapMs = this.attributionNow() - swapStarted;
      this.relevanceTelemetry.lifecycle.swapMs += swapMs;
      this.relevanceTelemetry.transitionMs += swapMs;
      if (WORLD_RELEVANCE_RANK[candidate.desiredBand] < WORLD_RELEVANCE_RANK[previousBand]) {
        this.relevanceTelemetry.promotionMs += swapMs;
      }
      const readyLatency = performance.now() - candidate.admittedAtMs;
      const telemetry = this.relevanceTelemetry.fullPreparation;
      telemetry.readySwaps += 1;
      telemetry.waitReadyTotalMs += readyLatency;
      telemetry.waitReadyMaxMs = Math.max(telemetry.waitReadyMaxMs, readyLatency);
      if (tile.pendingRebuildReasons !== 0) this.rebuildQueue.add(tile.key);
    }
  }

  private installIncrementalFullFallback(tile: RenderedRoadTile, mpp: number): boolean {
    if (tile.materializedRepresentationTier !== "NONE" || tile.cheapCorridor) return true;
    let prepared:
      | { primitive: PolylineCollection; segments: number; vertices: number; bridges: number }
      | undefined;
    try {
      prepared = this.prepareCheapCorridor(tile, "CORRIDOR", mpp);
    } catch {
      return false;
    }
    tile.cheapCorridor = prepared.primitive;
    tile.cheapCorridorTier = "CORRIDOR";
    tile.cheapCorridorSegments = prepared.segments;
    tile.renderedSegments = prepared.segments;
    tile.renderedVertices = prepared.vertices;
    tile.renderedTriangles = Math.max(0, prepared.vertices - prepared.segments) * 2;
    tile.metricVertices = 0;
    tile.metricTriangles = 0;
    tile.farSurfaceSegments = prepared.segments;
    tile.nearSurfaceSegments = 0;
    tile.shoulderSegments = 0;
    tile.markingSegments = 0;
    tile.bridgeSegments = prepared.bridges;
    tile.materializedRepresentationTier = "CORRIDOR";
    tile.lifecycle.currentTier = "CORRIDOR";
    tile.lifecycle.desiredTier = "CORRIDOR";
    tile.lifecycle.state = "STABLE";
    this.attachPersistentPrimitive(
      this.viewer.scene.primitives as unknown as RoadPrimitiveCollection<PolylineCollection>,
      prepared.primitive
    );
    this.applyTileRepresentationVisibility(tile);
    this.recordRepresentations(tile, "built");
    this.relevanceTelemetry.rebuildsByTier.CORRIDOR += 1;
    return true;
  }

  /** Routes every first-time D FULL build around the destructive monolith. */
  private deferIncrementalFullRebuild(tile: RenderedRoadTile, mpp: number): boolean {
    if (
      this.batchingArm !== "incremental" ||
      tile.pendingFullCandidate ||
      tile.materializedRepresentationTier === "FULL_METRIC"
    )
      return false;
    const desiredTier = roadVisualPolicyForBand(
      tile.relevanceBand,
      this.currentAltitudeMeters
    ).tier;
    if (desiredTier !== "FULL_METRIC") return false;
    if (!this.installIncrementalFullFallback(tile, mpp)) return false;
    const request = tile.lifecycle.request("FULL_METRIC", tile.semanticRevision);
    return this.ensureFullMetricPreparation(tile, request);
  }

  private reusePersistentRepresentation(tile: RenderedRoadTile): boolean {
    const desiredBand = tile.relevanceBand;
    const desiredTier = roadVisualPolicyForBand(desiredBand, this.currentAltitudeMeters).tier;
    if (desiredTier === tile.materializedRepresentationTier) {
      if (tile.pendingFullCandidate) this.retirePendingFullCandidate(tile, true);
      tile.materializedRelevanceBand = desiredBand;
      tile.lifecycle.currentTier = desiredTier;
      tile.lifecycle.desiredTier = desiredTier;
      return true;
    }
    if (desiredTier === "FULL_METRIC" && tile.pendingFullCandidate) return true;
    const request = tile.lifecycle.request(desiredTier, tile.semanticRevision);
    const previousBand = tile.materializedRelevanceBand;
    const previousTier = tile.materializedRepresentationTier;
    const reusable = canReuseRoadRepresentationTier(
      {
        fullMetric: tile.retainedFullMetric,
        surface: tile.retainedSurface,
        corridor: tile.cheapCorridorTier === "CORRIDOR" && !!tile.cheapCorridor,
        majorNetwork: tile.cheapCorridorTier === "MAJOR_NETWORK" && !!tile.cheapCorridor
      },
      desiredTier
    );
    let prepared:
      | { primitive: PolylineCollection; segments: number; vertices: number; bridges: number }
      | undefined;
    let reused = reusable;
    if (!reusable) {
      if (tile.lifecycle.state === "PREPARE_REQUESTED") {
        this.lifecycleCounters.retainedTierMisses += 1;
      }
      if (this.batchingArm === "incremental" && desiredTier === "FULL_METRIC") {
        return this.ensureFullMetricPreparation(tile, request);
      }
      if (desiredTier !== "CORRIDOR" && desiredTier !== "MAJOR_NETWORK") return false;
      if (!tile.lifecycle.beginPreparation(request)) return true;
      const preparationStartedMs = this.attributionNow();
      try {
        prepared = this.prepareCheapCorridor(
          tile,
          desiredTier,
          this.state?.groundMetresPerPixel ?? tile.lastMpp
        );
      } catch {
        tile.lifecycle.fail(request);
        return true;
      } finally {
        this.relevanceTelemetry.lifecycle.preparationMs +=
          this.attributionNow() - preparationStartedMs;
      }
      if (!tile.lifecycle.markReady(request)) {
        this.queuePrimitiveRetirement(
          this.viewer.scene.primitives as unknown as RoadPrimitiveCollection<PolylineCollection>,
          prepared.primitive
        );
        return true;
      }
    } else {
      this.lifecycleCounters.retainedTierHits += 1;
    }

    const transitionStartedMs = this.attributionNow();
    if (
      (previousTier === "FULL_METRIC" || previousTier === "SURFACE") &&
      (desiredTier === "CORRIDOR" || desiredTier === "MAJOR_NETWORK") &&
      !tile.retainedFullMetrics
    ) {
      tile.retainedFullMetrics = this.capturePersistentMetrics(tile);
    }
    if (prepared) {
      if (tile.cheapCorridor && tile.cheapCorridor !== prepared.primitive) {
        this.queuePrimitiveRetirement(
          this.viewer.scene.primitives as unknown as RoadPrimitiveCollection<PolylineCollection>,
          tile.cheapCorridor
        );
      }
      tile.cheapCorridor = prepared.primitive;
      tile.cheapCorridorTier = desiredTier as "CORRIDOR" | "MAJOR_NETWORK";
      tile.cheapCorridorSegments = prepared.segments;
      tile.renderedSegments = prepared.segments;
      tile.renderedVertices = prepared.vertices;
      tile.renderedTriangles = Math.max(0, prepared.vertices - prepared.segments) * 2;
      tile.metricVertices = 0;
      tile.metricTriangles = 0;
      tile.farSurfaceSegments = prepared.segments;
      tile.nearSurfaceSegments = 0;
      tile.shoulderSegments = 0;
      tile.markingSegments = 0;
      tile.bridgeSegments = prepared.bridges;
      tile.semanticSegments = 0;
      tile.connectorJunctions = 0;
      tile.connectorJunctionTriangles = 0;
      tile.eligibleLitRoads = 0;
      tile.glowSegments = 0;
      tile.glowVertices = 0;
      tile.glowAnchors = [];
      tile.trafficStreams = [];
      tile.materializedLampFixtures = 0;
      tile.materializedConnectorLamps = 0;
    } else if (
      (desiredTier === "FULL_METRIC" || desiredTier === "SURFACE") &&
      tile.retainedFullMetrics
    ) {
      this.restorePersistentMetrics(tile, tile.retainedFullMetrics);
    }

    tile.materializedRelevanceBand = desiredBand;
    tile.materializedRepresentationTier = desiredTier;
    tile.materializedNearDetail = tile.nearDetail;
    tile.materializedTrafficDetail = tile.trafficDetail;
    const swapStartedMs = this.attributionNow();
    this.setPersistentResourceAttachment(tile, desiredTier);
    this.applyTileRepresentationVisibility(tile);
    this.assertPersistentOwnership(tile);
    this.relevanceTelemetry.lifecycle.swapMs += this.attributionNow() - swapStartedMs;
    tile.lifecycle.retain(previousTier);
    if (reused) tile.lifecycle.completeRetainedSwap(request);
    else tile.lifecycle.completeSwap(request, false);
    const elapsedMs = this.attributionNow() - transitionStartedMs;
    this.relevanceTelemetry.retainedTierSwaps += 1;
    this.relevanceTelemetry.transitionMs += elapsedMs;
    if (WORLD_RELEVANCE_RANK[desiredBand] < WORLD_RELEVANCE_RANK[previousBand]) {
      this.relevanceTelemetry.promotionMs += elapsedMs;
    } else {
      this.relevanceTelemetry.demotionMs += elapsedMs;
    }
    return true;
  }

  private reuseRetainedRepresentation(tile: RenderedRoadTile): boolean {
    if (this.batchingArm === "wr1") return false;
    if (usesPersistentRoadOwnership(this.batchingArm))
      return this.reusePersistentRepresentation(tile);
    const desiredBand = tile.relevanceBand;
    const desiredTier = roadVisualPolicyForBand(desiredBand, this.currentAltitudeMeters).tier;
    if (desiredTier === tile.materializedRepresentationTier) {
      tile.materializedRelevanceBand = desiredBand;
      return true;
    }
    const reusable = canReuseRoadRepresentationTier(
      {
        fullMetric: tile.retainedFullMetric,
        surface: tile.retainedSurface,
        corridor: tile.cheapCorridorTier === "CORRIDOR" && !!tile.cheapCorridor,
        majorNetwork: tile.cheapCorridorTier === "MAJOR_NETWORK" && !!tile.cheapCorridor
      },
      desiredTier
    );
    if (!reusable) return false;
    const startedMs = performance.now();
    const previousBand = tile.materializedRelevanceBand;
    tile.materializedRelevanceBand = desiredBand;
    tile.materializedRepresentationTier = desiredTier;
    tile.materializedNearDetail = tile.nearDetail;
    tile.materializedTrafficDetail = tile.trafficDetail;
    this.applyTileRepresentationVisibility(tile);
    // A retained static promotion may need fresh dynamic lighting, but never
    // reconstructs its pavement/metric geometry.
    if (desiredTier === "FULL_METRIC" || desiredTier === "SURFACE") {
      tile.pendingRebuildReasons |= REBUILD_REASON.EMISSION_BAND;
      this.rebuildQueue.add(tile.key);
    }
    const elapsedMs = performance.now() - startedMs;
    this.relevanceTelemetry.retainedTierSwaps += 1;
    this.relevanceTelemetry.transitionMs += elapsedMs;
    if (WORLD_RELEVANCE_RANK[desiredBand] < WORLD_RELEVANCE_RANK[previousBand]) {
      this.relevanceTelemetry.promotionMs += elapsedMs;
    } else {
      this.relevanceTelemetry.demotionMs += elapsedMs;
    }
    return true;
  }

  setRepresentation(representation: "surface" | "semantics" | "metric"): void {
    if (representation === this.representation) return;
    this.representation = representation;
    for (const key of this.tiles.keys()) this.rebuildQueue.add(key);
  }

  activateTile(key: string, tile: RoadGraphTile, groundMpp: number): void {
    const startedMs = this.attributionNow();
    this.deactivateTile(key);
    const semanticRevision = this.nextSemanticRevision++;
    const rendered: RenderedRoadTile = {
      key,
      data: tile,
      dataVertices: tile.segments.reduce((sum, segment) => sum + segment.geometry.length, 0),
      lastMpp: groundMpp,
      lastNightBand: -1,
      lastLampBand: -1,
      lastEmissionBand: -1,
      lastQuality: this.state?.quality ?? "high",
      renderedSegments: 0,
      renderedVertices: 0,
      renderedTriangles: 0,
      metricVertices: 0,
      metricTriangles: 0,
      eligibleLitRoads: 0,
      glowSegments: 0,
      glowVertices: 0,
      cheapCorridorSegments: 0,
      glowAnchors: [],
      trafficStreams: [],
      centerECEF: roadTileCenterECEF(tile),
      tileRadiusMeters: roadTileRadiusMeters(tile),
      // A newly admitted tile starts outside both bands and is promoted by the
      // first band evaluation, so it never materializes far detail on arrival.
      nearDetail: false,
      trafficDetail: false,
      relevanceBand: "OUTSIDE",
      materializedRelevanceBand: "OUTSIDE",
      materializedRepresentationTier: "NONE",
      retainedFullMetric: false,
      retainedSurface: false,
      semanticRevision,
      lifecycle: new RoadRepresentationLifecycle("NONE", semanticRevision, this.lifecycleCounters),
      lastTierTransitionMs: 0,
      lastTransitionReason: "new-tile",
      pendingRebuildReasons: 0,
      rebuildCount: 0,
      geometryBuilt: false,
      materializedNearDetail: false,
      materializedTrafficDetail: false,
      lampDensity: 0,
      lastLampDensityBand: -1,
      lampBandIndex: -1,
      selectedLampFixtures: 0,
      selectedConnectorLamps: 0,
      materializedLampFixtures: 0,
      materializedConnectorLamps: 0,
      materializedLampSemanticBand: -1,
      lampDisplayRadius: 0,
      lampsInHorizon: false,
      farSurfaceSegments: 0,
      nearSurfaceSegments: 0,
      shoulderSegments: 0,
      markingSegments: 0,
      bridgeSegments: 0,
      semanticSegments: 0,
      connectorJunctions: 0,
      connectorJunctionTriangles: 0,
      classCounts: this.attributionEnabled
        ? residentRoadClassAttribution(tile)
        : emptyRoadClassAttribution()
    };
    this.tiles.set(key, rendered);
    this.recordResidentRoadClasses(rendered, "built");
    this.lampTileAdmissions += 1;
    if (this.attributionEnabled) {
      this.attribution.cumulative.tileAdmissions += 1;
      this.attribution.cumulative.connectorAdmissions += tile.connectors.length;
      this.attribution.current.residentTiles = this.tiles.size;
      this.attribution.current.residentConnectors += tile.connectors.length;
    }
    // Fetch/decode may complete between rendered frames. Defer Cesium geometry
    // construction to the frame-budgeted update instead of materializing a
    // whole dense tile inside the promise continuation.
    this.rebuildQueue.add(key);
    this.recordTiming("tileActivationMs", this.attributionNow() - startedMs);
  }

  private retirePersistentTileRepresentations(tile: RenderedRoadTile): void {
    const scene = this.viewer.scene.primitives as unknown as RoadPrimitiveCollection<
      Primitive | PolylineCollection | BillboardCollection
    >;
    const ground = this.viewer.scene
      .groundPrimitives as unknown as RoadPrimitiveCollection<GroundPolylinePrimitive>;
    this.queuePrimitiveRetirement(ground, tile.surface);
    this.queuePrimitiveRetirement(scene, tile.shoulders);
    this.queuePrimitiveRetirement(scene, tile.nearSurface);
    this.queuePrimitiveRetirement(scene, tile.markings);
    this.queuePrimitiveRetirement(scene, tile.bridges);
    this.queuePrimitiveRetirement(scene, tile.cheapCorridor);
    this.queuePrimitiveRetirement(scene, tile.lights);
    this.queuePrimitiveRetirement(ground, tile.glow);
    this.queuePrimitiveRetirement(scene, tile.traffic);
    this.queuePrimitiveRetirement(ground, tile.semantics);
    tile.lifecycle.invalidateSemantic(this.nextSemanticRevision++);
    this.removeTileRepresentations(tile, "all", true);
  }

  deactivateTile(key: string): void {
    const tile = this.tiles.get(key);
    if (!tile) return;
    const startedMs = this.attributionNow();
    if (this.fullMetricPreparations.delete(key)) {
      this.fullMetricCacheTelemetry.cancelledPreparations += 1;
    }
    this.fullMetricPreparationQueue.delete(key);
    this.fullMetricCandidateQueue.delete(key);
    this.fullMetricCache.deleteBatch(key, true);
    for (const consumer of [...this.fullMetricCacheConsumers]) {
      if (consumer.startsWith(`${key}|`)) this.fullMetricCacheConsumers.delete(consumer);
    }
    if (usesPersistentRoadOwnership(this.batchingArm))
      this.retirePersistentTileRepresentations(tile);
    else this.removeTileRepresentations(tile);
    this.recordResidentRoadClasses(tile, "removed");
    this.rebuildQueue.delete(key);
    this.persistentTransitionQueue.delete(key);
    this.worldRelevance?.release(key);
    this.tiles.delete(key);
    this.lampTileRemovals += 1;
    if (this.attributionEnabled) {
      this.attribution.cumulative.tileRemovals += 1;
      this.attribution.cumulative.connectorRemovals += tile.data.connectors.length;
      this.attribution.current.residentTiles = this.tiles.size;
      this.attribution.current.residentConnectors = Math.max(
        0,
        this.attribution.current.residentConnectors - tile.data.connectors.length
      );
      this.attribution.current.rebuildQueueDepth = this.rebuildQueueDepth;
    }
    this.recordTiming("tileRemovalMs", this.attributionNow() - startedMs);
  }

  private evaluateVisualRelevance(nowMs: number): void {
    const bandEllipsoid = this.viewer.scene.globe.ellipsoid;
    const bandCartographic = Cartographic.fromCartesian(
      this.viewer.camera.positionWC,
      bandEllipsoid
    );
    Cartesian3.fromRadians(
      bandCartographic.longitude,
      bandCartographic.latitude,
      0,
      bandEllipsoid,
      this.visualBandPosition
    );
    for (const bucket of this.trafficBandPopulation) {
      bucket.tiles = 0;
      bucket.segments = 0;
      bucket.activeStreams = 0;
      bucket.billboards = 0;
    }
    for (const band of WORLD_RELEVANCE_BANDS) {
      this.relevanceTelemetry.batchesByBand[band] = 0;
      this.relevanceTelemetry.primitiveOwnersByBand[band] = 0;
      this.relevanceTelemetry.expensivePrimitiveOwnersByBand[band] = 0;
      this.relevanceTelemetry.cheapPrimitiveOwnersByBand[band] = 0;
      this.relevanceTelemetry.visualUnitsByBand[band] = 0;
    }
    for (const tier of ROAD_REPRESENTATION_TIERS) {
      this.relevanceTelemetry.batchesByTier[tier] = 0;
      this.relevanceTelemetry.primitiveOwnersByTier[tier] = 0;
      this.relevanceTelemetry.visualUnitsByTier[tier] = 0;
      this.relevanceTelemetry.instancesByTier[tier] = 0;
      this.relevanceTelemetry.verticesByTier[tier] = 0;
      this.relevanceTelemetry.estimatedCommandsByTier[tier] = 0;
    }
    for (const kind of ROAD_VISUAL_BATCH_KINDS) {
      this.relevanceTelemetry.ownersByType[kind] = 0;
    }
    let promotionQueueDepth = 0;
    for (const tile of this.tiles.values()) {
      Cartesian3.subtract(tile.centerECEF, this.visualBandPosition, this.visibilityOffset);
      const distanceToTile = distanceToTileMeters(
        Cartesian3.magnitude(this.visibilityOffset),
        tile.tileRadiusMeters
      );
      const bucket = this.trafficBandPopulation[trafficBandIndex(distanceToTile)];
      bucket.tiles += 1;
      bucket.segments += tile.data.segments.length;
      bucket.activeStreams += tile.trafficStreams.length;
      bucket.billboards += tile.traffic?.length ?? 0;

      const previousBand = tile.relevanceBand;
      const relevanceBand =
        this.worldRelevanceArm === "relevance" && this.worldRelevance
          ? this.worldRelevance.stableBandFor(
              tile.key,
              { center: tile.centerECEF, radiusMeters: tile.tileRadiusMeters },
              nowMs
            )
          : "CORE";
      if (relevanceBand !== previousBand) {
        const promotion = WORLD_RELEVANCE_RANK[relevanceBand] < WORLD_RELEVANCE_RANK[previousBand];
        if (promotion) this.relevanceTelemetry.promotions += 1;
        else this.relevanceTelemetry.demotions += 1;
        const transition = `${previousBand}->${relevanceBand}`;
        this.relevanceTelemetry.tierTransitionCounts[transition] =
          (this.relevanceTelemetry.tierTransitionCounts[transition] ?? 0) + 1;
        tile.relevanceBand = relevanceBand;
        tile.lastTierTransitionMs = nowMs;
        tile.lastTransitionReason = promotion ? "view-promotion" : "view-demotion";
      }

      const policy = roadVisualPolicyForBand(relevanceBand, this.currentAltitudeMeters);
      const near =
        this.worldRelevanceArm === "relevance"
          ? policy.tier === "FULL_METRIC" && roadNearDetailState(distanceToTile, tile.nearDetail)
          : roadNearDetailBand.enabled
            ? roadNearDetailState(distanceToTile, tile.nearDetail)
            : true;
      const traffic =
        roadTrafficDetailState(distanceToTile, tile.trafficDetail) &&
        (this.worldRelevanceArm === "legacy" || policy.traffic);
      if (near !== tile.nearDetail) {
        this.visualBandStats.bandTransitions += 1;
        if (near) this.visualBandStats.nearDetailAdmissions += 1;
        else this.visualBandStats.nearDetailRemovals += 1;
        tile.nearDetail = near;
      }
      if (traffic !== tile.trafficDetail) {
        this.visualBandStats.bandTransitions += 1;
        if (traffic) this.visualBandStats.trafficAdmissions += 1;
        else this.visualBandStats.trafficRemovals += 1;
        tile.trafficDetail = traffic;
      }

      this.relevanceTelemetry.batchesByBand[relevanceBand] += 1;
      const materializedBand = tile.materializedRelevanceBand;
      const surfaceOwner = Number(!!tile.surface?.show);
      const nearSurfaceOwner = Number(!!tile.nearSurface?.show);
      const shoulderOwner = Number(!!tile.shoulders?.show);
      const markingOwner = Number(!!tile.markings?.show);
      const bridgeOwner = Number(!!tile.bridges?.show);
      const glowOwner = Number(!!tile.glow?.show);
      const cheapOwners = Number(!!tile.cheapCorridor?.show);
      const lampOwner = Number(!!tile.lights?.show);
      const trafficOwner = Number(!!tile.traffic?.show);
      this.relevanceTelemetry.ownersByType["surface-ground"] += surfaceOwner;
      this.relevanceTelemetry.ownersByType["near-surface-metric"] += nearSurfaceOwner;
      this.relevanceTelemetry.ownersByType["shoulder-metric"] += shoulderOwner;
      this.relevanceTelemetry.ownersByType["marking-metric"] += markingOwner;
      this.relevanceTelemetry.ownersByType["bridge-elevated"] += bridgeOwner;
      this.relevanceTelemetry.ownersByType["glow-ground"] += glowOwner;
      this.relevanceTelemetry.ownersByType["corridor-ellipsoid"] += cheapOwners;
      this.relevanceTelemetry.ownersByType["lamp-billboard"] += lampOwner;
      this.relevanceTelemetry.ownersByType["traffic-billboard"] += trafficOwner;
      const expensiveOwners =
        surfaceOwner +
        nearSurfaceOwner +
        shoulderOwner +
        markingOwner +
        bridgeOwner +
        glowOwner +
        lampOwner +
        trafficOwner +
        Number(!!tile.semantics?.show);
      this.relevanceTelemetry.expensivePrimitiveOwnersByBand[materializedBand] += expensiveOwners;
      this.relevanceTelemetry.cheapPrimitiveOwnersByBand[materializedBand] += cheapOwners;
      this.relevanceTelemetry.primitiveOwnersByBand[materializedBand] +=
        expensiveOwners + cheapOwners;
      this.relevanceTelemetry.visualUnitsByBand[materializedBand] += tile.renderedSegments;
      const materializedTier = tile.materializedRepresentationTier;
      const owners = expensiveOwners + cheapOwners;
      this.relevanceTelemetry.batchesByTier[materializedTier] += 1;
      this.relevanceTelemetry.primitiveOwnersByTier[materializedTier] += owners;
      this.relevanceTelemetry.visualUnitsByTier[materializedTier] += tile.renderedSegments;
      this.relevanceTelemetry.instancesByTier[materializedTier] +=
        tile.renderedSegments + tile.materializedLampFixtures + tile.trafficStreams.length * 2;
      this.relevanceTelemetry.verticesByTier[materializedTier] += tile.renderedVertices;
      this.relevanceTelemetry.estimatedCommandsByTier[materializedTier] += owners;
      if (
        (this.rebuildQueue.has(tile.key) || this.persistentTransitionQueue.has(tile.key)) &&
        WORLD_RELEVANCE_RANK[relevanceBand] < WORLD_RELEVANCE_RANK[materializedBand]
      ) {
        promotionQueueDepth += 1;
      }
    }
    this.relevanceTelemetry.promotionQueueDepth = promotionQueueDepth;
    this.relevanceTelemetry.promotionQueuePeak = Math.max(
      this.relevanceTelemetry.promotionQueuePeak,
      promotionQueueDepth
    );
  }

  private nextRebuildKey(queue: ReadonlySet<string> = this.rebuildQueue): string | undefined {
    if (this.worldRelevanceArm !== "relevance" || !this.worldRelevance) {
      return queue.values().next().value as string | undefined;
    }
    let nextKey: string | undefined;
    let bestPriority = Number.POSITIVE_INFINITY;
    for (const key of queue) {
      const tile = this.tiles.get(key);
      if (!tile) continue;
      // Current-view holes first, then guard continuity, then predictive/far.
      // Any missing visual batch outranks refinement of geometry that is already
      // present, so repeated lamp/emission refreshes cannot starve the cheap
      // continuity frontier. Semantic preparation remains fully independent.
      const priority =
        (WORLD_RELEVANCE_RANK[tile.relevanceBand] + (tile.geometryBuilt ? 10 : 0)) * 1_000_000_000 +
        this.worldRelevance.scoreFor({
          center: tile.centerECEF,
          radiusMeters: tile.tileRadiusMeters
        });
      if (priority < bestPriority) {
        bestPriority = priority;
        nextKey = key;
      }
    }
    return nextKey;
  }

  update(
    state: NightLightingState,
    settlementIntensity: number,
    budget?: CivilizationRenderBudget,
    physicalState?: {
      altitudeMeters?: number;
      speedMetersPerSecond?: number;
    }
  ): void {
    this.resetFrameAttribution();
    const updateStartedMs = this.attributionNow();
    this.state = state;
    this.budget = budget;
    this.settlementIntensity = Math.max(0, Math.min(1, settlementIntensity));
    this.currentAltitudeMeters = Math.max(0, physicalState?.altitudeMeters ?? 0);
    const nowMs = performance.now();
    if (this.isolation.traffic) {
      const trafficSystemStartedMs = this.attributionNow();
      this.trafficSystem.update((nowMs - this.lastTrafficUpdateMs) / 1000);
      if (this.attributionEnabled) this.attribution.cumulative.trafficSystemUpdates += 1;
      this.recordTiming("trafficSystemUpdateMs", this.attributionNow() - trafficSystemStartedMs);
    }
    this.lastTrafficUpdateMs = nowMs;
    const nightBand =
      this.forceNightVisibility ||
      (state.nightFactor > 0.2 && state.majorRoadGlowWeight + state.localRoadGlowWeight > 0.05)
        ? 1
        : 0;
    // Lamp existence is a discrete decision baked into a rebuilt billboard
    // batch, so it needs its own rebuild trigger. Without it the fixtures could
    // sit at whatever strength the last mpp-ratio rebuild happened to bake,
    // which is exactly the kind of stale representation that shows up as a
    // brightness step.
    const emissionBand = Math.round(
      Math.min(1, Math.max(this.settlementIntensity, state.regionalEmission)) * 5
    );
    this.evaluateVisualRelevance(nowMs);
    // Decide which tiles may own individual fixtures before deciding what needs
    // rebuilding, so a tile that just crossed the horizon is queued this frame.
    // Must be the *same* predicate the fixture build uses. An allocation gate
    // that is even slightly stricter starves tiles the builder would have lit,
    // and the city goes dark instead of switching representation.
    this.planLampDetail(
      state,
      budget,
      individualLampsEligible(state),
      physicalState?.altitudeMeters ?? 0,
      physicalState?.speedMetersPerSecond ?? 0,
      nowMs
    );
    const lampBand = this.forceNightVisibility ? 0 : this.lastLampAltitudeBand;
    const surfaceRefresh = this.isolation.surfaces;
    const nightRefresh = this.isolation.surfaces || this.isolation.glow;
    const emissionRefresh = this.isolation.glow || this.isolation.lamps || this.isolation.traffic;
    for (const [key, tile] of this.tiles) {
      const ratio = mppDriftRatio(tile.lastMpp, state.groundMetresPerPixel);
      let persistentTransitionHandled = false;
      if (tile.relevanceBand !== tile.materializedRelevanceBand) {
        if (usesPersistentRoadOwnership(this.batchingArm)) {
          if (!this.rebuildQueue.has(key)) this.persistentTransitionQueue.add(key);
          persistentTransitionHandled = true;
        } else {
          persistentTransitionHandled = this.reuseRetainedRepresentation(tile);
        }
      }
      const visualBandChanged =
        (surfaceRefresh && tile.nearDetail !== tile.materializedNearDetail) ||
        (this.isolation.traffic && tile.trafficDetail !== tile.materializedTrafficDetail) ||
        (this.worldRelevanceArm === "relevance" &&
          tile.relevanceBand !== tile.materializedRelevanceBand);
      // Classify every trigger that fires, not just the first: a rebuild caused
      // by three simultaneous causes is a different problem from three rebuilds.
      let reasons = 0;
      if (
        visualBandChanged &&
        !(usesPersistentRoadOwnership(this.batchingArm) && persistentTransitionHandled)
      )
        reasons |= REBUILD_REASON.ROAD_VISUAL_BAND;
      if (surfaceRefresh && ratio > MPP_REBUILD_RATIO) reasons |= REBUILD_REASON.MPP_RATIO;
      if (nightRefresh && nightBand !== tile.lastNightBand) reasons |= REBUILD_REASON.NIGHT_BAND;
      if (emissionRefresh && emissionBand !== tile.lastEmissionBand) {
        reasons |= REBUILD_REASON.EMISSION_BAND;
      }
      if (surfaceRefresh && state.quality !== tile.lastQuality) {
        reasons |= REBUILD_REASON.QUALITY_CHANGE;
      }
      if (
        this.isolation.lamps &&
        (lampBand !== tile.lastLampBand ||
          lampDensityBand(tile.lampDensity) !== tile.lastLampDensityBand ||
          tile.selectedLampFixtures !== tile.materializedLampFixtures ||
          tile.selectedConnectorLamps !== tile.materializedConnectorLamps ||
          (tile.lampFixtures?.semanticBand ?? -1) !== tile.materializedLampSemanticBand)
      ) {
        reasons |= REBUILD_REASON.LAMP_BAND;
      }
      if (reasons !== 0) {
        for (let bit = 0; bit < REBUILD_REASON_NAMES.length; bit += 1) {
          if (reasons & (1 << bit)) this.rebuildReasonTriggers[bit] += 1;
        }
        // One queue admission however many triggers fired, and only counted
        // when the tile was not already waiting.
        if (!this.rebuildQueue.has(key)) this.rebuildQueueAdmissions += 1;
        tile.pendingRebuildReasons |= reasons;
        this.rebuildQueue.add(key);
      }
    }
    const transitionBudgetStartedMs = performance.now();
    if (usesPersistentRoadOwnership(this.batchingArm)) {
      if (this.batchingArm === "incremental") this.processFullMetricCandidateReadiness();
      for (let completed = 0; completed < 8; completed += 1) {
        const nextKey = this.nextRebuildKey(this.persistentTransitionQueue);
        if (!nextKey) break;
        this.persistentTransitionQueue.delete(nextKey);
        const tile = this.tiles.get(nextKey);
        if (tile && !this.reusePersistentRepresentation(tile)) {
          tile.pendingRebuildReasons |= REBUILD_REASON.ROAD_VISUAL_BAND;
          this.rebuildQueue.add(nextKey);
        }
        if (performance.now() - transitionBudgetStartedMs >= 1.5) break;
      }
      if (this.batchingArm === "incremental") {
        this.processFullMetricPreparations(
          Math.max(
            0,
            this.fullPreparationBudgetMs - (performance.now() - transitionBudgetStartedMs)
          )
        );
      }
      if (
        performance.now() - transitionBudgetStartedMs < ROAD_VISUAL_PROMOTION_BUDGET_MS &&
        this.retirementQueue.size > 0
      ) {
        const retirement = this.retirementQueue.drain({
          budgetMs: Math.max(
            0,
            ROAD_VISUAL_PROMOTION_BUDGET_MS - (performance.now() - transitionBudgetStartedMs)
          ),
          maxOperations: 1,
          now: () => performance.now()
        });
        if (retirement.overrunMs > 0) {
          this.relevanceTelemetry.lifecycle.transitionBudgetOverruns += 1;
          this.relevanceTelemetry.lifecycle.transitionBudgetOverrunMaxMs = Math.max(
            this.relevanceTelemetry.lifecycle.transitionBudgetOverrunMaxMs,
            retirement.overrunMs
          );
        }
      }
    }
    const persistentLifecycleFrameMs = performance.now() - transitionBudgetStartedMs;
    // Always complete the highest-priority hole. Cheap corridor work may then
    // continue while the small time budget remains; expensive CORE promotion
    // naturally consumes the frame's allowance by itself.
    const promotionStartedMs =
      this.batchingArm === "incremental"
        ? performance.now()
        : usesPersistentRoadOwnership(this.batchingArm)
          ? transitionBudgetStartedMs
          : performance.now();
    for (let completed = 0; completed < 8; completed += 1) {
      if (
        usesPersistentRoadOwnership(this.batchingArm) &&
        performance.now() - promotionStartedMs >= ROAD_VISUAL_PROMOTION_BUDGET_MS
      )
        break;
      const nextKey = this.nextRebuildKey();
      if (!nextKey) break;
      this.rebuildQueue.delete(nextKey);
      const tile = this.tiles.get(nextKey);
      if (tile) {
        if (tile.pendingFullCandidate) continue;
        // Lighting-only when every pending reason is a lighting band AND the
        // tile already has geometry. Any other reason — first materialization,
        // visual band, MPP, quality, budget — still reconstructs geometry (§10).
        const lightingOnly =
          selectRebuildMode(
            tile.pendingRebuildReasons,
            tile.geometryBuilt,
            tile.bridgeSegments > 0 || !!tile.cheapCorridor
          ) === "lighting";
        if (!lightingOnly && this.deferIncrementalFullRebuild(tile, state.groundMetresPerPixel)) {
          continue;
        }
        if (lightingOnly) this.lightingRefreshStats.lightingRefreshAttempts += 1;
        const startedMs = this.attributionNow();
        const stagedAttempt =
          this.batchingArm === "incremental" &&
          !lightingOnly &&
          tile.lifecycle.desiredTier === "FULL_METRIC" &&
          (tile.materializedRepresentationTier === "CORRIDOR" ||
            tile.materializedRepresentationTier === "MAJOR_NETWORK") &&
          !!tile.cheapCorridor;
        const rollbackMetrics = stagedAttempt ? this.capturePersistentMetrics(tile) : undefined;
        const rollbackClassCounts = stagedAttempt
          ? cloneRoadClassAttribution(tile.classCounts)
          : undefined;
        try {
          this.rebuild(tile, state.groundMetresPerPixel, lightingOnly ? "lighting" : "full");
        } catch (error) {
          // Fail closed. A thrown refresh previously advanced the success
          // counters and left the tile stripped, which read as a 41% win.
          if (lightingOnly) this.lightingRefreshStats.lightingRefreshFailures += 1;
          else this.lightingRefreshStats.geometryBuildFailures += 1;
          if (stagedAttempt && rollbackMetrics && rollbackClassCounts) {
            this.retirePendingFullCandidate(tile, false, true);
            this.restorePersistentMetrics(tile, rollbackMetrics);
            tile.classCounts = rollbackClassCounts;
            if (tile.lifecycle.prepared) tile.lifecycle.fail(tile.lifecycle.prepared);
            this.applyTileRepresentationVisibility(tile);
            continue;
          }
          throw error;
        }
        // Success counters describe completed work only.
        const elapsed = this.attributionNow() - startedMs;
        if (lightingOnly) {
          this.lightingRefreshStats.lightingRefreshCount += 1;
          this.lightingRefreshStats.lightingEventsAvoidedGeometryRebuild += 1;
          this.lightingRefreshStats.lightingRefreshMs += elapsed;
        } else {
          this.lightingRefreshStats.geometryBuildCount += 1;
          this.lightingRefreshStats.geometryBuildMs += elapsed;
        }
      }
      if (performance.now() - promotionStartedMs >= ROAD_VISUAL_PROMOTION_BUDGET_MS) break;
    }
    if (usesPersistentRoadOwnership(this.batchingArm)) {
      const transitionFrameMs = persistentLifecycleFrameMs;
      this.transitionFrameSamples.push(transitionFrameMs);
      if (this.transitionFrameSamples.length > 512) this.transitionFrameSamples.shift();
      this.relevanceTelemetry.lifecycle.transitionFrameLastMs = transitionFrameMs;
      this.relevanceTelemetry.lifecycle.transitionFrameMaxMs = Math.max(
        this.relevanceTelemetry.lifecycle.transitionFrameMaxMs,
        transitionFrameMs
      );
      if (transitionFrameMs > ROAD_VISUAL_PROMOTION_BUDGET_MS) {
        this.relevanceTelemetry.lifecycle.transitionBudgetOverruns += 1;
        this.relevanceTelemetry.lifecycle.transitionBudgetOverrunMaxMs = Math.max(
          this.relevanceTelemetry.lifecycle.transitionBudgetOverrunMaxMs,
          transitionFrameMs - ROAD_VISUAL_PROMOTION_BUDGET_MS
        );
      }
    }
    if (this.isolation.traffic && nowMs - this.lastTrafficVisualUpdateMs >= 100) {
      this.lastTrafficVisualUpdateMs = nowMs;
      const trafficVisualStartedMs = this.attributionNow();
      this.updateTrafficPositions(state);
      if (this.attributionEnabled) this.attribution.cumulative.trafficVisualUpdates += 1;
      this.recordTiming("trafficVisualUpdateMs", this.attributionNow() - trafficVisualStartedMs);
    }
    if (this.attributionEnabled) {
      this.attribution.current.rebuildQueueDepth = this.rebuildQueueDepth;
    }
    this.recordTiming("roadUpdateMs", this.attributionNow() - updateStartedMs);
    this.sampleTelemetryRing(nowMs);
  }

  /** ~4 Hz snapshot of cumulative counters; bounded so it cannot grow without limit. */
  private sampleTelemetryRing(nowMs: number): void {
    if (nowMs - this.lastRingSampleMs < 250) return;
    this.lastRingSampleMs = nowMs;
    const timing = this.attribution.timingTotals as unknown as Record<string, number>;
    const sample: Record<string, number> = {
      t: performance.now(),
      rebuilds: this.attribution.cumulative.rebuilds,
      queueAdmissions: this.rebuildQueueAdmissions,
      connectorReferencesTraversed: this.attribution.cumulative.connectorReferencesTraversed,
      // The benchmark publishes its result at capture end. Recording that
      // transition here is what anchors the window: the result carries a
      // duration but no timestamps, so without this the span cannot be placed.
      benchmarkResultPresent: (globalThis as { __worldPerfBenchmarkResult?: unknown })
        .__worldPerfBenchmarkResult
        ? 1
        : 0
    };
    for (const key of Object.keys(timing)) {
      if (typeof timing[key] === "number") sample[key] = timing[key];
    }
    // rebuildPhases is nested under timingTotals, so the numeric-key copy above
    // misses it; without these the decomposition stops at "rebuild is 85%".
    const phases = this.attribution.timingTotals.rebuildPhases as Record<string, number>;
    for (const key of Object.keys(phases)) sample[`phase_${key}`] = phases[key];
    for (const [key, value] of Object.entries(this.rebuildWork)) sample[key] = value;
    for (const [key, value] of Object.entries(this.lightingRefreshStats)) sample[key] = value;
    for (let i = 0; i < this.rebuildReasonTriggers.length; i += 1) {
      sample[`reason_${REBUILD_REASON_NAMES[i]}`] = this.rebuildReasonTriggers[i];
    }
    this.telemetryRing.push(sample);
    if (this.telemetryRing.length > 800) this.telemetryRing.shift();
  }

  get stats(): ProceduralRoadStats {
    this.refreshVisibilityStats();
    let segments = 0;
    let vertices = 0;
    let lights = 0;
    let materializedLampTiles = 0;
    let sceneLampPrimitiveOwners = 0;
    let batches = 0;
    let renderedSegments = 0;
    let renderedVertices = 0;
    let renderedTriangles = 0;
    let metricVertices = 0;
    let metricTriangles = 0;
    let metricDrawCalls = 0;
    let glowVertices = 0;
    let glowSegments = 0;
    let eligibleLitRoads = 0;
    let trafficStreams = 0;
    let trafficInstances = 0;
    let candidateLampFixtures = 0;
    let selectedLampFixtures = 0;
    let materializedLampBillboards = 0;
    let connectorLampCandidates = 0;
    let connectorLampSelected = 0;
    let connectorLampMaterialized = 0;
    for (const tile of this.tiles.values()) {
      segments += tile.data.segments.length;
      vertices += tile.dataVertices;
      lights += tile.lights?.length ?? 0;
      if (tile.lights) {
        materializedLampTiles += 1;
        if (this.viewer.scene.primitives.contains(tile.lights)) sceneLampPrimitiveOwners += 1;
      }
      candidateLampFixtures += tile.lampFixtures?.road.length ?? 0;
      selectedLampFixtures += tile.selectedLampFixtures;
      materializedLampBillboards += tile.materializedLampFixtures;
      connectorLampCandidates += tile.lampFixtures?.connectors.length ?? 0;
      connectorLampSelected += tile.selectedConnectorLamps;
      connectorLampMaterialized += tile.materializedConnectorLamps;
      eligibleLitRoads += tile.eligibleLitRoads;
      glowSegments += tile.glowSegments;
      glowVertices += tile.glowVertices;
      trafficStreams += tile.trafficStreams.length;
      trafficInstances += tile.traffic?.length ?? 0;
      renderedSegments += tile.renderedSegments;
      renderedVertices += tile.renderedVertices;
      renderedTriangles += tile.renderedTriangles;
      metricVertices += tile.metricVertices;
      metricTriangles += tile.metricTriangles;
      metricDrawCalls +=
        Number(!!tile.nearSurface) + Number(!!tile.shoulders) + Number(!!tile.markings);
      batches +=
        Number(!!tile.surface) +
        Number(!!tile.shoulders) +
        Number(!!tile.nearSurface) +
        Number(!!tile.markings) +
        Number(!!tile.bridges) +
        Number(!!tile.lights) +
        Number(!!tile.glow) +
        Number(!!tile.traffic) +
        Number(!!tile.cheapCorridor) +
        Number(!!tile.semantics);
    }
    return {
      tiles: this.tiles.size,
      segments,
      roadVertices: vertices,
      renderedSegments,
      renderedVertices,
      roadTriangles: renderedTriangles,
      metricRoadVertices: metricVertices,
      metricRoadTriangles: metricTriangles,
      metricRoadDrawCalls: metricDrawCalls,
      lampHorizonTiles: this.lampHorizonTiles,
      lampMaterializedTiles: materializedLampTiles,
      destroyedLampCollections: this.destroyedLampCollections,
      sceneLampPrimitiveOwners,
      lampSkippedTiles: this.lampSkippedTiles,
      lampInstanceBudget: this.budget?.maxStreetLampInstances ?? 0,
      lampGuardTier: this.lampGuardTier,
      lampGuardTierScale: LAMP_EMERGENCY_TIERS[this.lampGuardTier] ?? 1,
      lampEmergencyTierChanges: this.lampEmergencyTierChanges,
      lampEstimatedFixtures: this.lampEstimatedFixtures,
      lampTriggerEligibility: this.lampTriggerEligibility,
      lampTriggerBudget: this.lampTriggerBudget,
      lampTriggerTileCount: this.lampTriggerTileCount,
      lampDensityChanges: this.lampDensityChanges,
      lampPhysicalPlanChanges: this.lampPhysicalPlanChanges,
      lampTileAdmissions: this.lampTileAdmissions,
      lampTileRemovals: this.lampTileRemovals,
      lampAltitudeBand: this.lastLampAltitudeBand,
      lampSpeedBand: this.lastLampSpeedBand,
      lampPrewarmMeters: this.lampPrewarmMeters,
      lampPlanPasses: this.lampPlanPasses,
      lampPlanSkippedThrottle: this.lampPlanSkippedThrottle,
      lampPlanSkippedStationary: this.lampPlanSkippedStationary,
      roadRebuildQueueDepth: this.rebuildQueueDepth,
      roadLightInstances: lights,
      generatedLampInstances: lights,
      visibleLampInstances: this.cachedVisibleLampInstances,
      candidateLampFixtures,
      selectedLampFixtures,
      materializedLampBillboards,
      visibleLampBillboards: this.cachedVisibleRoadLampFixtures,
      connectorLampCandidates,
      connectorLampSelected,
      connectorLampMaterialized,
      connectorLampVisible: this.cachedVisibleConnectorLamps,
      lampCollections: materializedLampTiles,
      eligibleLitRoads,
      roadGlowSegments: glowSegments,
      visibleRoadGlowSegments: this.cachedVisibleGlowSegments,
      roadGlowVertices: glowVertices,
      visibleRoadGlowVertices: this.cachedVisibleGlowVertices,
      trafficStreams,
      trafficInstances,
      drawBatches: batches
    };
  }

  /** Release every rendered road representation, keeping the renderer alive for re-admission. */
  clearAll(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
    if (usesPersistentRoadOwnership(this.batchingArm)) this.retirementQueue.drainAll();
  }

  destroy(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
    if (usesPersistentRoadOwnership(this.batchingArm)) this.retirementQueue.drainAll();
    this.fullMetricCache.clear();
    this.fullMetricCacheConsumers.clear();
  }

  /**
   * @param mode "lighting" keeps the geometry core and refreshes only the
   * lighting representations. It is selected solely from the reason bitmask, so
   * any reason that can change geometry still takes the full path (§10).
   */
  private rebuild(tile: RenderedRoadTile, mpp: number, mode: "full" | "lighting" = "full"): void {
    // Bridge polylines bake the same night spill into a PolylineCollection
    // material, which has no per-instance attribute to update. Rather than let
    // them freeze at stale brightness, a tile carrying bridges takes the full
    // path. Dense London measured zero bridge collections, so this costs
    // nothing there while staying correct where bridges exist.
    const lightingOnly = mode === "lighting";
    const desiredRelevanceBand = tile.relevanceBand ?? "CORE";
    const relevancePolicy = roadVisualPolicyForBand(
      desiredRelevanceBand,
      this.currentAltitudeMeters
    );
    const stagedFullPromotion =
      this.batchingArm === "incremental" &&
      !lightingOnly &&
      relevancePolicy.tier === "FULL_METRIC" &&
      (tile.materializedRepresentationTier === "CORRIDOR" ||
        tile.materializedRepresentationTier === "MAJOR_NETWORK") &&
      !!tile.cheapCorridor &&
      !!tile.lifecycle.prepared;
    const previousMetrics = stagedFullPromotion ? this.capturePersistentMetrics(tile) : undefined;
    const previousClassCounts = stagedFullPromotion
      ? cloneRoadClassAttribution(tile.classCounts)
      : undefined;
    const rebuildStartedMs = this.attributionNow();
    const rebuildPhases = this.attributionEnabled ? emptyRebuildPhases() : undefined;
    const teardownStartedMs = this.attributionNow();
    this.removeTileRepresentations(
      tile,
      lightingOnly ? "lighting" : "all",
      false,
      stagedFullPromotion
    );
    const teardownMs = this.attributionNow() - teardownStartedMs;
    if (rebuildPhases) rebuildPhases.teardownMs = teardownMs;
    this.recordRebuildPhase("teardownMs", teardownMs);
    if (this.attributionEnabled) this.attribution.cumulative.rebuilds += 1;

    const roadGeometryStartedMs = this.attributionNow();
    const surfaces: GeometryInstance[] = [];
    const shoulders: GeometryInstance[] = [];
    const nearSurfaces: GeometryInstance[] = [];
    const markings: GeometryInstance[] = [];
    const semanticLines: GeometryInstance[] = [];
    const glowInstances: GeometryInstance[] = [];
    const glowColors = new Map<string, Color>();
    const bridges = this.isolation.bridges ? new PolylineCollection() : undefined;
    const preparedFullMetric =
      this.batchingArm === "incremental" && !lightingOnly && relevancePolicy.tier === "FULL_METRIC"
        ? this.fullMetricCache.peek(
            preparedRoadMetricGeometryKey(this.fullMetricCacheKeyInput(tile))
          )
        : undefined;
    const relevanceDriven = this.worldRelevanceArm === "relevance";
    const previousMaterializedBand = tile.materializedRelevanceBand ?? "CORE";
    const activeCorridorTier =
      relevancePolicy.tier === "CORRIDOR" || relevancePolicy.tier === "MAJOR_NETWORK"
        ? relevancePolicy.tier
        : undefined;
    // Corridor owners are retained only when they are the active tier. Eagerly
    // preparing one beside every CORE owner reduced later transition CPU but
    // added ~210 MB on the EGLL smoke route. FULL<->SURFACE and same-tier band
    // changes still reuse their existing static owners without duplicate
    // geometry; a future governor can explicitly opt into more retention if a
    // measured memory budget permits it.
    const retainedCorridorTier = !lightingOnly ? activeCorridorTier : undefined;
    const retainedCorridorPolicy = retainedCorridorTier
      ? roadVisualPolicyForBand(
          retainedCorridorTier === "CORRIDOR" ? "MID_GUARD" : "BACKGROUND",
          this.currentAltitudeMeters
        )
      : undefined;
    const cheapCorridor =
      relevanceDriven && retainedCorridorPolicy ? new PolylineCollection() : undefined;
    const cheapCorridorNightStrength =
      (this.forceNightVisibility ? 1 : (this.state?.nightFactor ?? 0)) *
      ((this.state?.majorRoadGlowWeight ?? 0) + (this.state?.localRoadGlowWeight ?? 0));
    // Cesium batches equal material uniforms into one command, but each
    // Polyline must own its Material: sharing one instance makes collection
    // teardown destroy it repeatedly. A single exact colour keeps the material
    // ids equal without violating that ownership contract.
    const cheapCorridorColor =
      cheapCorridorNightStrength > 0.04
        ? Color.fromCssColorString("#ffc06b").withAlpha(
            clampRoadAlpha(0.3 + cheapCorridorNightStrength * 0.48)
          )
        : Color.fromCssColorString("#55585a").withAlpha(0.82);
    const visible = new Set<string>();
    const quality = this.state?.quality ?? "high";
    const budget = this.budget;
    const ultraRoadDetail = quality === "ultra";
    let renderedVertices = 0;
    let renderedTriangles = 0;
    let metricVertices = 0;
    let metricTriangles = 0;
    let eligibleLitRoads = 0;
    let glowSegments = 0;
    let glowVertices = 0;
    let cheapCorridorSegments = 0;
    let farSurfaceSegments = 0;
    let nearSurfaceSegments = 0;
    let shoulderSegments = 0;
    let markingSegments = 0;
    let bridgeSegments = 0;
    let semanticSegments = 0;
    let connectorJunctions = 0;
    let connectorJunctionTriangles = 0;
    const glowAnchors: Cartesian3[] = [];
    const addMetricRibbon = (
      target: GeometryInstance[],
      id: string,
      segment: RoadSegment,
      widthMeters: number,
      color: Color,
      extraHeightMeters = 0
    ): boolean => {
      // The whole point of lighting mode: no metric vertex reconstruction.
      if (lightingOnly) return false;
      const component: PreparedRoadMetricPayload["component"] = id.endsWith(":shoulder")
        ? "shoulder"
        : id.endsWith(":centerline")
          ? "marking"
          : "pavement";
      const preparedPayload = preparedFullMetric?.payloads.get(
        preparedRoadMetricPayloadKey(component, id)
      );
      const geometry = preparedPayload
        ? this.metricGeometryFromPreparedPayload(preparedPayload)
        : this.metricRibbonGeometry(segment, widthMeters, extraHeightMeters);
      if (!geometry) return false;
      target.push(
        new GeometryInstance({
          id,
          geometry,
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) }
        })
      );
      metricVertices += (geometry.attributes.position?.values.length ?? 0) / 3;
      metricTriangles += geometry.indices ? geometry.indices.length / 3 : 0;
      return true;
    };
    if (this.isolation.surfaces || this.isolation.glow) {
      for (const segment of tile.data.segments) {
        this.rebuildWork.geometrySegmentsScanned += 1;
        const width = resolveRoadWidth(segment);
        // Apparent detail from ground MPP still describes the class hierarchy,
        // but a tile outside the near band must not build metric ribbons,
        // shoulders or markings for it. Demoting to the cheap ground-polyline
        // branch keeps the road visible without the per-segment geometry.
        const rawLod = roadLodFor(segment.roadClass, width, mpp);
        const lod = rawLod === "near" && !tile.nearDetail ? "mid" : rawLod;
        if (lod === "hidden") continue;
        if (this.representation === "metric" && rawLod !== "near") continue;
        if (!roadSurfaceEnabledAt(segment.roadClass, mpp, quality, budget?.roadDetail ?? 1))
          continue;
        const flags = activeRoadFlags(segment);
        if (flags.has("tunnel") || flags.has("indoor")) continue;
        const activePolicyVisible =
          !relevanceDriven || roadSegmentVisibleInPolicy(segment, relevancePolicy);
        const retainedCorridorVisible =
          !!retainedCorridorPolicy && roadSegmentVisibleInPolicy(segment, retainedCorridorPolicy);
        if (!activePolicyVisible && !retainedCorridorVisible) continue;
        const classTelemetry = this.attributionEnabled
          ? tile.classCounts[roadAttributionClass(segment.roadClass)]
          : undefined;
        const ribbonTriangles = Math.max(0, segment.geometry.length - 1) * 2;
        // Local light interaction: at very low altitude the carriageway is not
        // dark ground with lamps floating over it — it is a surface *lit by*
        // those lamps. This is the only place the basemap-adjacent geometry
        // brightens at night, and it is bounded so the ground stays darker than
        // the fixtures that light it (§12).
        const spill = pavementSpill(
          this.state?.nightFactor ?? 0,
          this.state?.localLightInteractionWeight ?? 0
        );

        const color = pavementColour(
          this.representation,
          flags.has("construction"),
          roadSurfaceAt(segment),
          spill
        );
        if (cheapCorridor && retainedCorridorVisible) {
          const isBridge = flags.has("bridge");
          const level = segment.levelRules?.[0]?.value ?? 1;
          const height = isBridge ? Math.max(1, level) * 3.5 : 0;
          cheapCorridor.add({
            positions: this.surfaceLinePositions(segment, height),
            width: 1.5,
            material: Material.fromType(Material.ColorType, { color: cheapCorridorColor })
          });
          cheapCorridorSegments += 1;
          if (activeCorridorTier) {
            farSurfaceSegments += 1;
            if (isBridge) bridgeSegments += 1;
            if (classTelemetry) {
              classTelemetry.surfaceSegments += 1;
              if (cheapCorridorNightStrength > 0.04) classTelemetry.glowSegments += 1;
            }
          }
        }
        if (!activePolicyVisible) continue;
        if (classTelemetry) classTelemetry.renderedSegments += 1;
        visible.add(segment.id);
        renderedVertices += segment.geometry.length;
        if (activeCorridorTier) {
          renderedTriangles += ribbonTriangles;
          continue;
        }
        // Must follow `color`: reading it above is a temporal dead zone that
        // throws on every lighting refresh, aborting rebuild() after teardown
        // and stripping the tile. Execution still falls through, because
        // segments that take no pavement branch reach the night-dependent glow
        // branch below.
        if (lightingOnly) this.refreshSegmentPavementColour(tile, segment, color);
        if (this.representation === "semantics" && this.isolation.surfaces) {
          const semanticColor = Color.fromCssColorString(
            ["motorway", "trunk"].includes(segment.roadClass)
              ? "#ff3d52"
              : ["primary", "secondary"].includes(segment.roadClass)
                ? "#ffd640"
                : ["tertiary", "residential", "living_street"].includes(segment.roadClass)
                  ? "#38e8ff"
                  : "#9c7cff"
          );
          semanticLines.push(
            new GeometryInstance({
              id: `${segment.id}:semantic`,
              geometry: new GroundPolylineGeometry({
                positions: segment.geometry.map((point) =>
                  Cartesian3.fromDegrees(point.longitude, point.latitude)
                ),
                width: ["motorway", "trunk", "primary"].includes(segment.roadClass) ? 5 : 3,
                granularity: 100
              }),
              attributes: {
                color: ColorGeometryInstanceAttribute.fromColor(semanticColor.withAlpha(0.98))
              }
            })
          );
          semanticSegments += 1;
          if (classTelemetry) classTelemetry.surfaceSegments += 1;
          renderedTriangles += ribbonTriangles;
          continue;
        }
        if (
          this.isolation.glow &&
          this.state &&
          (this.forceNightVisibility ||
            (this.state.nightFactor > 0 &&
              this.state.majorRoadGlowWeight + this.state.localRoadGlowWeight > 0.04)) &&
          ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass) &&
          !flags.has("tunnel") &&
          (["motorway", "trunk", "primary"].includes(segment.roadClass) ||
            roadStableUnit(`${segment.id}:glow`) <= (budget?.roadGlowDensity ?? 1))
        ) {
          const hierarchy = ["motorway", "trunk", "primary"].includes(segment.roadClass) ? 1 : 0.62;
          const profile = roadLightingProfile(
            segment,
            this.settlementIntensity,
            this.state.regionalEmission
          );
          // The major-corridor RoadGraph is a network representation, not a
          // stochastic sample of individual fixtures. Dense urban motorways,
          // trunks and primaries therefore always carry corridor luminance even
          // when their fixture profile happens to sample dark.
          if (profile.enabled || ["motorway", "trunk", "primary"].includes(segment.roadClass)) {
            eligibleLitRoads += 1;
            let glowColor = glowColors.get(profile.family);
            if (!glowColor) {
              glowColor = Color.fromCssColorString(profile.colorCss).withAlpha(
                (this.forceNightVisibility ? 1 : this.state.nightFactor) *
                  (this.forceNightVisibility
                    ? 1
                    : this.state.majorRoadGlowWeight + this.state.localRoadGlowWeight) *
                  (0.58 + this.state.atmosphericScatter * 0.14) *
                  (relevanceDriven && relevancePolicy.tier === "SURFACE" ? 0.7 : 1)
              );
              glowColors.set(profile.family, glowColor);
            }
            glowInstances.push(
              new GeometryInstance({
                id: `${segment.id}:glow`,
                geometry: new GroundPolylineGeometry({
                  positions: segment.geometry.map((point) =>
                    Cartesian3.fromDegrees(point.longitude, point.latitude)
                  ),
                  width: Math.max(1, Math.min(3, roadPixelWidth(width * 0.42 * hierarchy, mpp))),
                  granularity: 250
                }),
                attributes: {
                  color: ColorGeometryInstanceAttribute.fromColor(glowColor),
                  distanceDisplayCondition:
                    DistanceDisplayConditionGeometryInstanceAttribute.fromDistanceDisplayCondition(
                      new DistanceDisplayCondition(0, budget?.roadGlowRadius ?? 150_000)
                    )
                }
              })
            );
            glowSegments += 1;
            glowVertices += segment.geometry.length;
            if (classTelemetry) classTelemetry.glowSegments += 1;
            const anchor = segment.geometry[Math.floor(segment.geometry.length * 0.5)];
            if (anchor) glowAnchors.push(Cartesian3.fromDegrees(anchor.longitude, anchor.latitude));
          }
        }
        if (!this.isolation.surfaces) continue;
        if (flags.has("bridge") && this.isolation.bridges) {
          const level = segment.levelRules?.[0]?.value ?? 1;
          const bridgeHeight = Math.max(1, level) * 3.5;
          if (lod === "near") {
            if (addMetricRibbon(nearSurfaces, segment.id, segment, width, color, bridgeHeight)) {
              nearSurfaceSegments += 1;
              bridgeSegments += 1;
              if (classTelemetry) classTelemetry.surfaceSegments += 1;
              renderedTriangles += ribbonTriangles;
            }
          } else {
            renderedTriangles += ribbonTriangles;
            bridges!.add({
              positions: this.surfaceLinePositions(segment, bridgeHeight),
              width: Math.max(1, roadPixelWidth(width, mpp)),
              material: Material.fromType(Material.ColorType, { color })
            });
            bridgeSegments += 1;
            if (classTelemetry) classTelemetry.surfaceSegments += 1;
          }
        } else if (lod === "near") {
          const surface = roadSurfaceAt(segment);
          if (
            this.isolation.shoulders &&
            (!relevanceDriven || relevancePolicy.shoulders) &&
            ultraRoadDetail &&
            (budget?.roadShoulderDetail ?? 1) > 0.62 &&
            ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass)
          ) {
            if (
              addMetricRibbon(
                shoulders,
                `${segment.id}:shoulder`,
                segment,
                width + (segment.roadClass === "motorway" ? 3 : 1.6),
                (surface === "dirt" || surface === "gravel"
                  ? Color.fromCssColorString("#665b49")
                  : Color.fromCssColorString("#696967")
                ).withAlpha(1),
                -0.015
              )
            ) {
              shoulderSegments += 1;
            }
            renderedTriangles += ribbonTriangles;
          }
          if (addMetricRibbon(nearSurfaces, segment.id, segment, width, color)) {
            nearSurfaceSegments += 1;
            if (classTelemetry) classTelemetry.surfaceSegments += 1;
          }
          renderedTriangles += ribbonTriangles;
          if (
            this.isolation.markings &&
            (!relevanceDriven || relevancePolicy.markings) &&
            (budget?.roadMarkingDetail ?? 1) > 0.42 &&
            width >= 6 &&
            ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass) &&
            surface !== "dirt" &&
            surface !== "gravel"
          ) {
            if (
              addMetricRibbon(
                markings,
                `${segment.id}:centerline`,
                segment,
                segment.direction === "both" ? 0.16 : 0.11,
                (segment.direction === "both" ? Color.YELLOW : Color.WHITE).withAlpha(0.78),
                0.015
              )
            ) {
              markingSegments += 1;
              if (classTelemetry) classTelemetry.markingSegments += 1;
            }
            renderedTriangles += ribbonTriangles;
          }
        } else if (!lightingOnly) {
          renderedTriangles += ribbonTriangles;
          surfaces.push(
            new GeometryInstance({
              id: segment.id,
              geometry: new GroundPolylineGeometry({
                positions: segment.geometry.map((point) =>
                  Cartesian3.fromDegrees(point.longitude, point.latitude)
                ),
                width: roadPixelWidth(width, mpp),
                granularity: 250
              }),
              attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) }
            })
          );
          farSurfaceSegments += 1;
          if (classTelemetry) classTelemetry.surfaceSegments += 1;
        }
      }
    }
    const roadGeometryMs = this.attributionNow() - roadGeometryStartedMs;
    if (rebuildPhases) rebuildPhases.roadGeometryMs = roadGeometryMs;
    this.recordRebuildPhase("roadGeometryMs", roadGeometryMs);
    const connectorsStartedMs = this.attributionNow();
    let connectorTopologyMs = 0;
    let junctionGeometryMs = 0;
    // Junction pavement is geometry core; a lighting change cannot alter it.
    if (
      this.isolation.connectors &&
      this.isolation.surfaces &&
      (!relevanceDriven || relevancePolicy.connectors) &&
      !lightingOnly
    ) {
      const topologyStartedMs = this.attributionNow();
      // Junction pavement comes only from explicit RoadGraph connectors. A
      // geometric crossing with no connector remains two independent levels.
      const byConnector = new Map<string, RoadSegment[]>();
      for (const segment of tile.data.segments) {
        this.rebuildWork.topologySegmentsScanned += 1;
        const flags = activeRoadFlags(segment);
        if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
        const level = segment.levelRules?.[0]?.value ?? 0;
        if (
          level !== 0 ||
          roadLodFor(segment.roadClass, resolveRoadWidth(segment), mpp) !== "near"
        ) {
          continue;
        }
        for (const reference of segment.connectorRefs) {
          const connected = byConnector.get(reference.connectorId) ?? [];
          connected.push(segment);
          byConnector.set(reference.connectorId, connected);
          if (this.attributionEnabled) {
            this.attribution.cumulative.connectorReferencesTraversed += 1;
          }
        }
      }
      connectorTopologyMs = this.attributionNow() - topologyStartedMs;
      const junctionStartedMs = this.attributionNow();
      for (const connector of tile.data.connectors) {
        const connected = byConnector.get(connector.id) ?? [];
        this.rebuildWork.connectorsVisited += 1;
        if (connected.length < 2) continue;
        const radius = Math.max(...connected.map((segment) => resolveRoadWidth(segment) * 0.5));
        const geometry = this.metricJunctionGeometry(
          connector.longitude,
          connector.latitude,
          radius
        );
        nearSurfaces.push(
          new GeometryInstance({
            id: `${connector.id}:junction`,
            geometry,
            attributes: {
              color: ColorGeometryInstanceAttribute.fromColor(
                SURFACE_COLORS.asphalt.withAlpha(this.representation === "surface" ? 0.82 : 1)
              )
            }
          })
        );
        connectorJunctions += 1;
        metricVertices += geometry.attributes.position?.values.length
          ? geometry.attributes.position.values.length / 3
          : 0;
        metricTriangles += geometry.indices ? geometry.indices.length / 3 : 0;
        connectorJunctionTriangles += geometry.indices ? geometry.indices.length / 3 : 0;
      }
      junctionGeometryMs = this.attributionNow() - junctionStartedMs;
    }
    this.rebuildWork.connectorTopologyMs += connectorTopologyMs;
    this.rebuildWork.junctionGeometryMs += junctionGeometryMs;
    const connectorsMs = this.attributionNow() - connectorsStartedMs;
    if (rebuildPhases) rebuildPhases.connectorsMs = connectorsMs;
    this.recordRebuildPhase("connectorsMs", connectorsMs);

    const primitiveAdmissionStartedMs = this.attributionNow();
    let primitiveConstructorMs = 0;
    let groundConstructorMs = 0;
    let sceneAddMs = 0;
    const recordGroundConstructor = (startedMs: number): void => {
      const elapsedMs = performance.now() - startedMs;
      groundConstructorMs += elapsedMs;
      if (preparedFullMetric) {
        this.fullGroundConstructionSamples.push(elapsedMs);
        if (this.fullGroundConstructionSamples.length > 512) {
          this.fullGroundConstructionSamples.shift();
        }
      }
    };
    const recordSceneAdd = (startedMs: number): void => {
      sceneAddMs += performance.now() - startedMs;
    };
    if (semanticLines.length > 0 && !lightingOnly) {
      const constructorStartedMs = performance.now();
      tile.semantics = new GroundPolylinePrimitive({
        geometryInstances: semanticLines,
        appearance: new PolylineColorAppearance(),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: !stagedFullPromotion && this.roadsVisible
      });
      recordGroundConstructor(constructorStartedMs);
      const addStartedMs = performance.now();
      this.viewer.scene.groundPrimitives.add(tile.semantics);
      recordSceneAdd(addStartedMs);
    }
    if (surfaces.length > 0 && !lightingOnly) {
      const constructorStartedMs = performance.now();
      tile.surface = new GroundPolylinePrimitive({
        geometryInstances: surfaces,
        appearance: new PolylineColorAppearance(),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: !stagedFullPromotion
      });
      recordGroundConstructor(constructorStartedMs);
      const addStartedMs = performance.now();
      this.viewer.scene.groundPrimitives.add(tile.surface);
      recordSceneAdd(addStartedMs);
    }
    const createMetricBatch = (instances: GeometryInstance[]): Primitive | undefined => {
      if (instances.length === 0) return undefined;
      const constructorStartedMs = performance.now();
      const primitive = new Primitive({
        geometryInstances: instances,
        appearance: new PerInstanceColorAppearance({
          flat: true,
          translucent: true,
          closed: false
        }),
        // The metric mesh is already built and admitted one tile per frame.
        // Custom Geometry has no Cesium worker packer, so asking Primitive to
        // serialize it to a worker throws before the first render.
        asynchronous: false,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: !stagedFullPromotion
      });
      const constructorElapsedMs = performance.now() - constructorStartedMs;
      primitiveConstructorMs += constructorElapsedMs;
      if (preparedFullMetric) {
        this.fullPrimitiveConstructionSamples.push(constructorElapsedMs);
        if (this.fullPrimitiveConstructionSamples.length > 512) {
          this.fullPrimitiveConstructionSamples.shift();
        }
      }
      const addStartedMs = performance.now();
      this.viewer.scene.primitives.add(primitive);
      recordSceneAdd(addStartedMs);
      return primitive;
    };
    // Geometry-owned handles. In lighting mode these arrays are intentionally
    // empty, so assigning would replace live primitives with undefined —
    // orphaning them in the scene and collapsing the structural counters.
    if (!lightingOnly) {
      tile.shoulders = createMetricBatch(shoulders);
      tile.nearSurface = createMetricBatch(nearSurfaces);
      tile.markings = createMetricBatch(markings);
    }
    if (glowInstances.length > 0) {
      const constructorStartedMs = performance.now();
      tile.glow = new GroundPolylinePrimitive({
        geometryInstances: glowInstances,
        appearance: new PolylineColorAppearance({ translucent: true }),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: !stagedFullPromotion && this.glowVisible
      });
      recordGroundConstructor(constructorStartedMs);
      const addStartedMs = performance.now();
      this.viewer.scene.groundPrimitives.add(tile.glow);
      recordSceneAdd(addStartedMs);
    }
    if (bridges && bridges.length > 0 && !lightingOnly) {
      tile.bridges = bridges;
      if (stagedFullPromotion) bridges.show = false;
      const addStartedMs = performance.now();
      this.viewer.scene.primitives.add(bridges);
      recordSceneAdd(addStartedMs);
    } else destroyPrimitive(bridges);
    if (cheapCorridor && cheapCorridor.length > 0 && !lightingOnly) {
      tile.cheapCorridor = cheapCorridor;
      tile.cheapCorridorTier = retainedCorridorTier;
      cheapCorridor.show = !!activeCorridorTier && (this.roadsVisible || this.glowVisible);
      const addStartedMs = performance.now();
      this.viewer.scene.primitives.add(cheapCorridor);
      recordSceneAdd(addStartedMs);
    } else destroyPrimitive(cheapCorridor);
    const primitiveAdmissionMs = this.attributionNow() - primitiveAdmissionStartedMs;
    if (rebuildPhases) rebuildPhases.primitiveAdmissionMs = primitiveAdmissionMs;
    this.recordRebuildPhase("primitiveAdmissionMs", primitiveAdmissionMs);
    if (preparedFullMetric) {
      const telemetry = this.relevanceTelemetry.fullPreparation;
      telemetry.fullBuilds += 1;
      telemetry.geometryHydrationMs += roadGeometryMs;
      telemetry.connectorsMs += connectorsMs;
      telemetry.primitiveConstructorMs += primitiveConstructorMs;
      telemetry.primitiveConstructorMaxMs = Math.max(
        telemetry.primitiveConstructorMaxMs,
        ...this.fullPrimitiveConstructionSamples.slice(-3)
      );
      telemetry.groundConstructorMs += groundConstructorMs;
      telemetry.groundConstructorMaxMs = Math.max(
        telemetry.groundConstructorMaxMs,
        ...this.fullGroundConstructionSamples.slice(-3)
      );
      telemetry.sceneAddMs += sceneAddMs;
      telemetry.physicalPrimitiveChunks +=
        Number(semanticLines.length > 0) +
        Number(surfaces.length > 0) +
        Number(shoulders.length > 0) +
        Number(nearSurfaces.length > 0) +
        Number(markings.length > 0) +
        Number(glowInstances.length > 0) +
        Number(!!tile.bridges);
      telemetry.instancesBuilt +=
        semanticLines.length +
        surfaces.length +
        shoulders.length +
        nearSurfaces.length +
        markings.length +
        glowInstances.length;
      telemetry.verticesBuilt += metricVertices + glowVertices + renderedVertices;
    }

    const lampsStartedMs = this.attributionNow();
    const state = this.state;
    // Individual fixtures are the *street lamp* representation, so they are
    // gated on `streetLampWeight` rather than on road glow. Above that band the
    // corridor polylines carry the network's luminance instead, which is what
    // makes the handoff a crossfade rather than a pop: glow is already at full
    // strength everywhere lamps have not begun.
    if (
      this.isolation.lamps &&
      (!relevanceDriven || relevancePolicy.lamps) &&
      state &&
      (this.forceNightVisibility || individualLampsEligible(state))
    ) {
      const lights = new BillboardCollection({ scene: this.viewer.scene });
      const lampDensity = Math.max(0, tile.lampDensity);
      const metadata = tile.lampFixtures;
      const emergencyScale =
        (this.forceNightVisibility ? 1 : (LAMP_EMERGENCY_TIERS[this.lampGuardTier] ?? 1)) *
        LAMP_NORMAL_DENSITY_SCALE;
      let materializedRoad = 0;
      let materializedConnectors = 0;
      for (const candidate of metadata?.road ?? []) {
        if (!roadLampFixtureSelected(candidate, lampDensity, emergencyScale)) continue;
        const fixture = candidate.fixture;
        const point = fixture.point;
        lights.add({
          position: Cartesian3.fromDegrees(point.longitude, point.latitude, 0.12),
          image: roadLightSprite(),
          width:
            (2 + (this.forceNightVisibility ? 1 : state.streetLampWeight)) *
            (1 + state.atmosphericScatter * 0.3),
          height:
            (2 + (this.forceNightVisibility ? 1 : state.streetLampWeight)) *
            (1 + state.atmosphericScatter * 0.3),
          color: Color.fromCssColorString(fixture.profile.colorCss).withAlpha(
            (this.forceNightVisibility ? 1 : state.nightFactor * state.streetLampWeight) *
              fixture.intensity
          ),
          heightReference: HeightReference.RELATIVE_TO_GROUND,
          disableDepthTestDistance: 8_000,
          distanceDisplayCondition: new DistanceDisplayCondition(0, tile.lampDisplayRadius)
        });
        materializedRoad += 1;
      }
      for (const connector of metadata?.connectors ?? []) {
        if (!connectorLampFixtureSelected(connector, lampDensity, emergencyScale)) continue;
        lights.add({
          position: Cartesian3.fromDegrees(connector.longitude, connector.latitude, 0.1),
          image: roadLightSprite(),
          width: connector.importantRoads >= 3 ? 3.5 : 2.5,
          height: connector.importantRoads >= 3 ? 3.5 : 2.5,
          color: Color.fromCssColorString("#fff0c3").withAlpha(
            (this.forceNightVisibility ? 1 : state.nightFactor * state.streetLampWeight) * 0.52
          ),
          heightReference: HeightReference.RELATIVE_TO_GROUND,
          disableDepthTestDistance: 8_000,
          distanceDisplayCondition: new DistanceDisplayCondition(0, tile.lampDisplayRadius)
        });
        materializedConnectors += 1;
      }
      tile.materializedLampFixtures = materializedRoad;
      tile.materializedConnectorLamps = materializedConnectors;
      tile.materializedLampSemanticBand = metadata?.semanticBand ?? -1;
      if (lights.length > 0) {
        tile.lights = lights;
        if (stagedFullPromotion) lights.show = false;
        this.viewer.scene.primitives.add(lights);
      } else destroyPrimitive(lights);
    } else {
      tile.materializedLampFixtures = 0;
      tile.materializedConnectorLamps = 0;
      tile.materializedLampSemanticBand = tile.lampFixtures?.semanticBand ?? -1;
    }
    const lampsMs = this.attributionNow() - lampsStartedMs;
    if (rebuildPhases) rebuildPhases.lampsMs = lampsMs;
    this.recordRebuildPhase("lampsMs", lampsMs);

    const trafficStartedMs = this.attributionNow();
    // Individual vehicles are bounded to their own band. Outside it the tile
    // owns no billboard collection and no streams, so updateTrafficPositions
    // has nothing to sample or mutate for it. Stream identity is deterministic
    // from tile data and the shared simulation clock, so re-entry resumes at
    // the correct phase rather than restarting at segment origins.
    if (
      this.isolation.traffic &&
      state &&
      tile.trafficDetail &&
      (!relevanceDriven || relevancePolicy.traffic)
    ) {
      const maximum = Math.max(
        0,
        Math.floor((budget?.maxTrafficInstances ?? 1_200) / Math.max(1, this.tiles.size))
      );
      tile.trafficStreams = createRoadTrafficStreams(
        tile.data,
        state.localTimeHours,
        Math.max(this.settlementIntensity, state.regionalEmission),
        budget?.trafficFlowDensity ?? 1,
        maximum
      );
      if (this.attributionEnabled) {
        for (const stream of tile.trafficStreams) {
          tile.classCounts[roadAttributionClass(stream.roadClass)].trafficSegments += 1;
        }
      }
      if (tile.trafficStreams.length > 0) {
        const traffic = new BillboardCollection({ scene: this.viewer.scene });
        for (const stream of tile.trafficStreams) {
          const point = this.sampleTraffic(stream, "build");
          traffic.add({
            position: this.trafficCartesian(
              point,
              this.trafficSurfaceHeightAt(point, "build") + 0.45,
              "build"
            ),
            image: roadLightSprite(),
            width: 2 + state.trafficWeight,
            height: 2 + state.trafficWeight,
            color: Color.fromCssColorString("#fff1cb").withAlpha(
              headlightAlpha(state.nightFactor, state.trafficWeight)
            ),
            heightReference: HeightReference.NONE,
            disableDepthTestDistance: 6_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.trafficIndividualRadius ?? 40_000
            )
          });
          const tail = this.sampleTraffic(stream, "build", -0.16);
          traffic.add({
            position: this.trafficCartesian(
              tail,
              this.trafficSurfaceHeightAt(tail, "build") + 0.42,
              "build"
            ),
            image: roadLightSprite(),
            width: 1.5 + state.trafficWeight,
            height: 1.5 + state.trafficWeight,
            color: Color.fromCssColorString("#ff382f").withAlpha(
              taillightAlpha(state.nightFactor, state.trafficWeight)
            ),
            heightReference: HeightReference.NONE,
            disableDepthTestDistance: 6_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.trafficIndividualRadius ?? 40_000
            )
          });
        }
        tile.traffic = traffic;
        if (stagedFullPromotion) traffic.show = false;
        this.viewer.scene.primitives.add(traffic);
      }
    }
    const trafficMs = this.attributionNow() - trafficStartedMs;
    if (rebuildPhases) rebuildPhases.trafficMs = trafficMs;
    this.recordRebuildPhase("trafficMs", trafficMs);
    // Geometry-owned marker. A lighting refresh must not adopt the current MPP:
    // doing so resets accumulated drift from the MPP the geometry was actually
    // built at, so the ratio threshold could be reset indefinitely by unrelated
    // night/lamp events and the geometry rebuild would never fire.
    if (!lightingOnly) tile.lastMpp = mpp;
    tile.lastNightBand =
      this.forceNightVisibility ||
      ((state?.nightFactor ?? 0) > 0.2 &&
        (state?.majorRoadGlowWeight ?? 0) + (state?.localRoadGlowWeight ?? 0) > 0.05)
        ? 1
        : 0;
    tile.lastLampBand = this.forceNightVisibility ? 0 : this.lastLampAltitudeBand;
    tile.lastEmissionBand = Math.round(
      Math.min(1, Math.max(this.settlementIntensity, state?.regionalEmission ?? 0)) * 5
    );
    // Also geometry-owned: quality selects geometry detail.
    if (!lightingOnly) tile.lastQuality = state?.quality ?? "high";
    // Lamp density is lighting-owned and its representation was just refreshed.
    tile.lastLampDensityBand = lampDensityBand(tile.lampDensity);
    // Glow is rebuilt in both modes, so its counters are always current.
    tile.eligibleLitRoads = eligibleLitRoads;
    tile.glowSegments = glowSegments;
    tile.glowVertices = glowVertices;
    tile.cheapCorridorSegments = cheapCorridorSegments;
    tile.glowAnchors = glowAnchors;
    // Geometry-core counters describe primitives that a lighting refresh did
    // not touch. Overwriting them with this pass's zeros would under-report the
    // resident world and, worse, zero `bridgeSegments` — which the lighting-mode
    // guard reads — silently letting bridges freeze at stale brightness later.
    if (!lightingOnly) {
      tile.renderedSegments = visible.size;
      tile.renderedVertices = renderedVertices;
      tile.renderedTriangles = renderedTriangles;
      tile.metricVertices = metricVertices;
      tile.metricTriangles = metricTriangles;
      tile.farSurfaceSegments = farSurfaceSegments;
      tile.nearSurfaceSegments = nearSurfaceSegments;
      tile.shoulderSegments = shoulderSegments;
      tile.markingSegments = markingSegments;
      tile.bridgeSegments = bridgeSegments;
      tile.semanticSegments = semanticSegments;
      tile.connectorJunctions = connectorJunctions;
      tile.connectorJunctionTriangles = connectorJunctionTriangles;
    }
    // Record the bands this geometry was built for so the next frame can tell
    // a genuine band crossing from an unchanged tile.
    // Geometry-owned; lighting-only implies ROAD_VISUAL_BAND never fired, so
    // these are already equal, but the guard keeps ownership explicit.
    if (!lightingOnly) {
      if (
        stagedFullPromotion &&
        previousMetrics &&
        previousClassCounts &&
        tile.lifecycle.prepared
      ) {
        tile.pendingFullCandidate = {
          request: tile.lifecycle.prepared,
          desiredBand: desiredRelevanceBand,
          metrics: this.capturePersistentMetrics(tile),
          classCounts: cloneRoadClassAttribution(tile.classCounts),
          admittedAtMs: performance.now()
        };
        this.fullMetricCandidateQueue.add(tile.key);
        this.relevanceTelemetry.fullPreparation.candidateQueuePeak = Math.max(
          this.relevanceTelemetry.fullPreparation.candidateQueuePeak,
          this.fullMetricCandidateQueue.size
        );
        this.restorePersistentMetrics(tile, previousMetrics);
        tile.classCounts = previousClassCounts;
      } else {
        tile.materializedNearDetail = tile.nearDetail;
        tile.materializedRelevanceBand = desiredRelevanceBand;
        tile.materializedRepresentationTier = relevancePolicy.tier;
        tile.retainedFullMetric = relevancePolicy.tier === "FULL_METRIC";
        tile.retainedSurface =
          relevancePolicy.tier === "FULL_METRIC" || relevancePolicy.tier === "SURFACE";
        tile.retainedFullMetrics = undefined;
        tile.lifecycle.currentTier = relevancePolicy.tier;
        tile.lifecycle.desiredTier = relevancePolicy.tier;
        tile.lifecycle.prepared = undefined;
        tile.lifecycle.state = "STABLE";
        if (usesPersistentRoadOwnership(this.batchingArm)) {
          this.lifecycleCounters.newlyConstructedRepresentations += 1;
        }
        tile.geometryBuilt = true;
        this.relevanceTelemetry.rebuildsByTier[relevancePolicy.tier] += 1;
      }
    }
    if (!stagedFullPromotion) tile.materializedTrafficDetail = tile.trafficDetail;
    this.setVisibility(
      this.roadsVisible,
      this.lightsVisible,
      this.glowVisible,
      this.trafficVisible,
      true
    );
    const rebuildMs = this.attributionNow() - rebuildStartedMs;
    if (!lightingOnly && desiredRelevanceBand !== previousMaterializedBand) {
      this.relevanceTelemetry.transitionMs += rebuildMs;
      if (
        WORLD_RELEVANCE_RANK[desiredRelevanceBand] < WORLD_RELEVANCE_RANK[previousMaterializedBand]
      ) {
        this.relevanceTelemetry.promotionMs += rebuildMs;
      } else {
        this.relevanceTelemetry.demotionMs += rebuildMs;
      }
    }
    // A tile that has never been built is a first materialization however it
    // reached the queue; that distinction is the whole R-C1 vs R-C2 question.
    const loggedReasons =
      tile.rebuildCount === 0
        ? tile.pendingRebuildReasons | REBUILD_REASON.NEW_TILE
        : tile.pendingRebuildReasons;
    tile.rebuildCount += 1;
    tile.pendingRebuildReasons = 0;
    this.rebuildLog.push({
      t: performance.now(),
      ms: rebuildMs,
      key: tile.key,
      reasons: loggedReasons,
      // Per-rebuild geometry cost, so redundant-geometry ms can be summed over
      // an exact reason class instead of pro-rated from a repeat-count ratio.
      geometryMs: rebuildPhases?.roadGeometryMs ?? 0,
      repeat: tile.rebuildCount > 1 ? 1 : 0,
      lighting: lightingOnly ? 1 : 0
    });
    if (this.rebuildLog.length > 8_000) this.rebuildLog.splice(0, 2_000);
    this.recordTiming("rebuildMs", rebuildMs);
    if (rebuildPhases) this.recordRebuildSample(tile, rebuildMs, rebuildPhases);
    if (!stagedFullPromotion) this.recordRepresentations(tile, "built");
  }

  /**
   * Plan which tiles carry individual fixtures, and at what density.
   *
   * Runs on a throttle and only when something material changed: a tile came or
   * went, the aircraft moved far enough to cross a spatial band, a coarse
   * altitude/speed band changed, or night eligibility flipped. Governor values
   * are intentionally absent. The cap is inspected separately and can only
   * select a rare discrete emergency tier after sustained evidence.
   */
  private planLampDetail(
    state: NightLightingState,
    budget: CivilizationRenderBudget | undefined,
    lampsEligible: boolean,
    altitudeMeters: number,
    speedMetersPerSecond: number,
    nowMs: number
  ): void {
    if (!this.isolation.lamps) {
      this.lampHorizonTiles = 0;
      this.lampSkippedTiles = this.tiles.size;
      this.lampEstimatedFixtures = 0;
      return;
    }
    const eligible = lampsEligible || this.forceNightVisibility;
    const altitudeBand = lampAltitudeBandFor(altitudeMeters, this.lastLampAltitudeBand);
    const speedBand = lampSpeedBandFor(speedMetersPerSecond, this.lastLampSpeedBand);
    const altitudeProfile = lampAltitudeProfile(altitudeBand);
    const speedProfile = lampSpeedProfile(speedBand);
    const cap = Math.max(0, budget?.maxStreetLampInstances ?? 6_000);
    const ellipsoid = this.viewer.scene.globe.ellipsoid;
    const cameraCartographic = Cartographic.fromCartesian(this.viewer.camera.positionWC, ellipsoid);
    Cartesian3.fromRadians(
      cameraCartographic.longitude,
      cameraCartographic.latitude,
      0,
      ellipsoid,
      this.lampPlanPosition
    );
    Cartesian3.subtract(this.lampPlanPosition, this.lastLampPlanPosition, this.visibilityOffset);
    const moved = Cartesian3.magnitude(this.visibilityOffset);
    const eligibilityChanged = eligible !== this.lastLampPlanEligible;
    const tileCountChanged = this.tiles.size !== this.lastLampPlanTileCount;
    const altitudeChanged = altitudeBand !== this.lastLampAltitudeBand;
    const speedChanged = speedBand !== this.lastLampSpeedBand;
    const semanticBand = lampSemanticBand(this.settlementIntensity, state.regionalEmission);
    const semanticChanged = [...this.tiles.values()].some(
      (tile) => tile.lampFixtures?.semanticBand !== semanticBand
    );
    if (eligibilityChanged) this.lampTriggerEligibility += 1;
    if (tileCountChanged) this.lampTriggerTileCount += 1;
    const structural =
      eligibilityChanged || tileCountChanged || altitudeChanged || speedChanged || semanticChanged;
    const teleported = moved > LAMP_PLAN_REBASE_METERS;
    const throttled = nowMs - this.lastLampPlanMs < LAMP_PLAN_INTERVAL_MS;
    if (!structural && !teleported && throttled) {
      if (throttled) this.lampPlanSkippedThrottle += 1;
      return;
    }
    if (!structural && !teleported && moved < LAMP_PLAN_MOVE_METERS) {
      this.lastLampPlanMs = nowMs;
      this.lampPlanSkippedStationary += 1;
      // Loading/admission is not sustained overload evidence. Inspect only
      // after the current physical plan has completely materialized; otherwise
      // a dense city can ratchet through every tier while its first queue drains.
      if (eligible && this.rebuildQueueDepth === 0) this.evaluateLampGuard(cap);
      return;
    }

    this.lastLampPlanMs = nowMs;
    Cartesian3.clone(this.lampPlanPosition, this.lastLampPlanPosition);
    this.lastLampPlanEligible = eligible;
    this.lastLampPlanTileCount = this.tiles.size;
    this.lastLampAltitudeBand = altitudeBand;
    this.lastLampSpeedBand = speedBand;
    this.lampPrewarmMeters = speedProfile.prewarmMeters;
    this.lampPlanPasses += 1;

    for (const tile of this.tiles.values()) {
      if (tile.lampFixtures?.semanticBand === semanticBand) continue;
      tile.lampFixtures = roadLampFixtureMetadata(
        tile.data,
        this.settlementIntensity,
        state.regionalEmission
      );
    }

    let changed = false;
    if (!eligible) {
      for (const tile of this.tiles.values()) {
        if (tile.lampsInHorizon || tile.lampDensity > 0 || tile.selectedLampFixtures > 0) {
          changed = true;
        }
        tile.lampsInHorizon = false;
        tile.lampBandIndex = -1;
        tile.lampDensity = 0;
        tile.selectedLampFixtures = 0;
        tile.selectedConnectorLamps = 0;
        tile.lampDisplayRadius = 0;
      }
      this.lampHorizonTiles = 0;
      this.lampSkippedTiles = this.tiles.size;
      this.lampEstimatedFixtures = 0;
      if (changed) this.lampPhysicalPlanChanges += 1;
      return;
    }

    let horizon = 0;
    let skipped = 0;
    let selected = 0;
    const emergencyScale =
      (LAMP_EMERGENCY_TIERS[this.lampGuardTier] ?? 1) * LAMP_NORMAL_DENSITY_SCALE;
    const normalRadius = altitudeProfile.outerRadiusMeters;
    const admissionRadius = normalRadius + speedProfile.prewarmMeters;
    for (const tile of this.tiles.values()) {
      const previousDensity = tile.lampDensity;
      const previousRoad = tile.selectedLampFixtures;
      const previousConnectors = tile.selectedConnectorLamps;
      const previousHorizon = tile.lampsInHorizon;
      if (
        this.worldRelevanceArm === "relevance" &&
        !roadVisualPolicyForBand(tile.relevanceBand, this.currentAltitudeMeters).lamps
      ) {
        tile.lampsInHorizon = false;
        tile.lampBandIndex = -1;
        tile.lampDensity = 0;
        tile.selectedLampFixtures = 0;
        tile.selectedConnectorLamps = 0;
        tile.lampDisplayRadius = 0;
        skipped += 1;
        if (previousHorizon || previousDensity > 0 || previousRoad > 0 || previousConnectors > 0) {
          changed = true;
        }
        continue;
      }
      Cartesian3.subtract(tile.centerECEF, this.lampPlanPosition, this.visibilityOffset);
      const distance = Cartesian3.magnitude(this.visibilityOffset);
      const within = lampHorizonState(distance, admissionRadius, tile.lampsInHorizon);
      tile.lampsInHorizon = within;
      tile.lampDisplayRadius = admissionRadius * 1.2;
      if (!within) {
        tile.lampBandIndex = -1;
        tile.lampDensity = 0;
        tile.selectedLampFixtures = 0;
        tile.selectedConnectorLamps = 0;
        skipped += 1;
      } else {
        horizon += 1;
        const band =
          distance > normalRadius
            ? 3
            : lampBandForRatio(normalRadius > 0 ? distance / normalRadius : 1, tile.lampBandIndex);
        tile.lampBandIndex = band;
        tile.lampDensity = lampBandDensity(band);
        const counts = countSelectedLampFixtures(
          tile.lampFixtures!,
          tile.lampDensity,
          emergencyScale
        );
        tile.selectedLampFixtures = counts.road;
        tile.selectedConnectorLamps = counts.connectors;
        selected += counts.road + counts.connectors;
      }
      if (lampDensityBand(previousDensity) !== lampDensityBand(tile.lampDensity)) {
        this.lampDensityChanges += 1;
      }
      if (
        previousHorizon !== tile.lampsInHorizon ||
        previousRoad !== tile.selectedLampFixtures ||
        previousConnectors !== tile.selectedConnectorLamps
      ) {
        changed = true;
      }
    }
    this.lampEstimatedFixtures = selected;
    this.lampHorizonTiles = horizon;
    this.lampSkippedTiles = skipped;
    if (changed) this.lampPhysicalPlanChanges += 1;
  }

  /** Inspect the exact selected population; only a tier transition mutates the plan. */
  private evaluateLampGuard(cap: number): void {
    const selected = [...this.tiles.values()].reduce(
      (sum, tile) => sum + tile.selectedLampFixtures + tile.selectedConnectorLamps,
      0
    );
    this.lampEstimatedFixtures = selected;
    if (selected > cap * LAMP_GUARD_ENTER_RATIO) this.lampGuardTighten += 1;
    else this.lampGuardTighten = 0;
    if (this.lampGuardTier > 0 && selected < cap * LAMP_GUARD_EXIT_RATIO) {
      this.lampGuardRelax += 1;
    } else {
      this.lampGuardRelax = 0;
    }
    const nextTier = nextLampGuardTier(
      this.lampGuardTier,
      selected,
      cap,
      this.lampGuardTighten,
      this.lampGuardRelax
    );
    if (nextTier === this.lampGuardTier) return;
    this.lampGuardTier = nextTier;
    this.lampEmergencyTierChanges += 1;
    this.lampGuardTighten = 0;
    this.lampGuardRelax = 0;
    const emergencyScale = (LAMP_EMERGENCY_TIERS[nextTier] ?? 1) * LAMP_NORMAL_DENSITY_SCALE;
    let guardedSelected = 0;
    for (const tile of this.tiles.values()) {
      if (!tile.lampsInHorizon || !tile.lampFixtures) continue;
      const counts = countSelectedLampFixtures(tile.lampFixtures, tile.lampDensity, emergencyScale);
      tile.selectedLampFixtures = counts.road;
      tile.selectedConnectorLamps = counts.connectors;
      guardedSelected += counts.road + counts.connectors;
    }
    this.lampEstimatedFixtures = guardedSelected;
  }

  private pointVisible(position: Cartesian3, maximumDistance: number): boolean {
    Cartesian3.subtract(position, this.viewer.camera.positionWC, this.visibilityOffset);
    const distanceSquared = Cartesian3.magnitudeSquared(this.visibilityOffset);
    if (distanceSquared > maximumDistance * maximumDistance || distanceSquared < 1) return false;
    Cartesian3.normalize(this.visibilityOffset, this.visibilityOffset);
    // A conservative cone around the camera direction. Cesium remains the
    // authority for precise frustum/horizon culling; telemetry only needs a
    // cheap generated-vs-visible signal and must never become frame work.
    return Cartesian3.dot(this.visibilityOffset, this.viewer.camera.directionWC) > 0.28;
  }

  private refreshVisibilityStats(): void {
    const nowMs = performance.now();
    if (nowMs - this.lastVisibilityStatsMs < 250) return;
    this.lastVisibilityStatsMs = nowMs;
    let visibleLights = 0;
    let visibleRoadLights = 0;
    let visibleConnectorLights = 0;
    let visibleGlowSegments = 0;
    let visibleGlowVertices = 0;
    for (const tile of this.tiles.values()) {
      if (tile.glow?.show && this.glowVisible) {
        for (const anchor of tile.glowAnchors) {
          if (!this.pointVisible(anchor, this.budget?.roadGlowRadius ?? 150_000)) continue;
          visibleGlowSegments += 1;
          visibleGlowVertices += tile.glowSegments > 0 ? tile.glowVertices / tile.glowSegments : 0;
        }
      }
      if (!tile.lights?.show || !this.lightsVisible) continue;
      for (let index = 0; index < tile.lights.length; index += 1) {
        const billboard = tile.lights.get(index);
        if (billboard.show && this.pointVisible(billboard.position, tile.lampDisplayRadius)) {
          visibleLights += 1;
          if (index < tile.materializedLampFixtures) visibleRoadLights += 1;
          else visibleConnectorLights += 1;
        }
      }
    }
    this.cachedVisibleLampInstances = visibleLights;
    this.cachedVisibleRoadLampFixtures = visibleRoadLights;
    this.cachedVisibleConnectorLamps = visibleConnectorLights;
    this.cachedVisibleGlowSegments = visibleGlowSegments;
    this.cachedVisibleGlowVertices = Math.round(visibleGlowVertices);
  }

  private updateTrafficPositions(state: NightLightingState): void {
    if (!this.isolation.traffic || !this.trafficVisible) return;
    const headlightColor = Color.fromCssColorString("#fff1cb").withAlpha(
      headlightAlpha(state.nightFactor, state.trafficWeight)
    );
    const taillightColor = Color.fromCssColorString("#ff382f").withAlpha(
      taillightAlpha(state.nightFactor, state.trafficWeight)
    );
    for (const tile of this.tiles.values()) {
      if (!tile.traffic || tile.materializedRepresentationTier !== "FULL_METRIC") continue;
      for (let index = 0; index < tile.trafficStreams.length; index += 1) {
        const point = this.sampleTraffic(tile.trafficStreams[index], "visual");
        const headlight = tile.traffic.get(index * 2);
        headlight.position = this.trafficCartesian(
          point,
          this.trafficSurfaceHeightAt(point, "visual") + 0.45,
          "visual"
        );
        headlight.color = headlightColor;
        const stream = tile.trafficStreams[index];
        const tail = this.sampleTraffic(stream, "visual", -0.16);
        const taillight = tile.traffic.get(index * 2 + 1);
        taillight.position = this.trafficCartesian(
          tail,
          this.trafficSurfaceHeightAt(tail, "visual") + 0.42,
          "visual"
        );
        taillight.color = taillightColor;
      }
    }
  }

  private sampleTraffic(
    stream: RoadTrafficStream,
    phase: RoadTrafficWorkPhase,
    offsetSeconds = 0
  ): RoadSegment["geometry"][number] {
    this.recordTrafficWork(phase === "build" ? "buildSamples" : "visualSamples");
    return this.trafficSystem.sample(stream, offsetSeconds);
  }

  private trafficCartesian(
    point: RoadSegment["geometry"][number],
    heightMeters: number,
    phase: RoadTrafficWorkPhase
  ): Cartesian3 {
    this.recordTrafficWork(
      phase === "build" ? "buildCartesianConversions" : "visualCartesianConversions"
    );
    return Cartesian3.fromDegrees(point.longitude, point.latitude, heightMeters);
  }

  /**
   * Convert the exact semantic centerline into a constant-width ECEF mesh.
   * MPP, viewport size, FOV and DPR are intentionally absent from this method:
   * perspective is the only thing allowed to change its apparent width.
   */
  private metricGeometryFromPreparedPayload(payload: PreparedRoadMetricPayload): Geometry {
    const attributes = new GeometryAttributes();
    attributes.position = new GeometryAttribute({
      componentDatatype: ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      // Primitive's synchronous pipeline is allowed to mutate its input. The
      // cache remains immutable authority and is therefore copied at this
      // explicit Cesium ownership boundary.
      values: payload.values.slice()
    });
    return new Geometry({
      attributes,
      indices: payload.indices.slice(),
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: new BoundingSphere(
        new Cartesian3(...payload.boundingCenter),
        payload.boundingRadius
      )
    });
  }

  private metricRibbonGeometry(
    segment: RoadSegment,
    widthMeters: number,
    extraHeightMeters: number
  ): Geometry | undefined {
    const origin = segment.geometry[0];
    if (!origin || segment.geometry.length < 2) return undefined;
    const cosLatitude = Math.max(0.05, Math.cos((origin.latitude * Math.PI) / 180));
    const centerline = segment.geometry.map((point) => ({
      xMeters: (point.longitude - origin.longitude) * 111_320 * cosLatitude,
      yMeters: (point.latitude - origin.latitude) * 110_540
    }));
    const ribbon = buildMetricRoadRibbon(centerline, widthMeters);
    if (ribbon.vertices.length < 4 || ribbon.indices.length < 6) return undefined;

    const points: Cartesian3[] = [];
    const values = new Float64Array(ribbon.vertices.length * 3);
    for (let index = 0; index < ribbon.vertices.length; index += 1) {
      const vertex = ribbon.vertices[index];
      const source = segment.geometry[vertex.centerlineIndex];
      const longitude = origin.longitude + vertex.xMeters / (111_320 * cosLatitude);
      const latitude = origin.latitude + vertex.yMeters / 110_540;
      const position = Cartesian3.fromDegrees(
        longitude,
        latitude,
        this.surfaceHeightAt(source) + ROAD_SURFACE_BIAS_METERS + extraHeightMeters
      );
      points.push(position);
      values[index * 3] = position.x;
      values[index * 3 + 1] = position.y;
      values[index * 3 + 2] = position.z;
    }
    const indices =
      ribbon.vertices.length > 65_535
        ? new Uint32Array(ribbon.indices)
        : new Uint16Array(ribbon.indices);
    const attributes = new GeometryAttributes();
    attributes.position = new GeometryAttribute({
      componentDatatype: ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values
    });
    return new Geometry({
      attributes,
      indices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromPoints(points)
    });
  }

  private metricJunctionGeometry(
    longitude: number,
    latitude: number,
    radiusMeters: number
  ): Geometry {
    const sides = 12;
    const height = this.surfaceHeightAt({ longitude, latitude }) + ROAD_SURFACE_BIAS_METERS + 0.004;
    const cosLatitude = Math.max(0.05, Math.cos((latitude * Math.PI) / 180));
    const points: Cartesian3[] = [Cartesian3.fromDegrees(longitude, latitude, height)];
    for (let side = 0; side < sides; side += 1) {
      const angle = (side / sides) * Math.PI * 2;
      points.push(
        Cartesian3.fromDegrees(
          longitude + (Math.cos(angle) * radiusMeters) / (111_320 * cosLatitude),
          latitude + (Math.sin(angle) * radiusMeters) / 110_540,
          height
        )
      );
    }
    const values = new Float64Array(points.length * 3);
    points.forEach((point, index) => {
      values[index * 3] = point.x;
      values[index * 3 + 1] = point.y;
      values[index * 3 + 2] = point.z;
    });
    const indices = new Uint16Array(sides * 3);
    for (let side = 0; side < sides; side += 1) {
      indices[side * 3] = 0;
      indices[side * 3 + 1] = side + 1;
      indices[side * 3 + 2] = ((side + 1) % sides) + 1;
    }
    const attributes = new GeometryAttributes();
    attributes.position = new GeometryAttribute({
      componentDatatype: ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values
    });
    return new Geometry({
      attributes,
      indices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromPoints(points)
    });
  }

  private surfaceHeightAt(point: RoadSegment["geometry"][number]): number {
    const key = `${point.longitude.toFixed(6)}:${point.latitude.toFixed(6)}`;
    let sampled = this.surfaceHeights.get(key);
    if (sampled === undefined) {
      sampled = this.viewer.scene.globe.getHeight(
        Cartographic.fromDegrees(point.longitude, point.latitude)
      );
      if (sampled !== undefined) {
        if (this.surfaceHeights.size > 30_000) this.surfaceHeights.clear();
        this.surfaceHeights.set(key, sampled);
      }
    }
    return sampled ?? point.elevationMeters ?? 0;
  }

  private trafficSurfaceHeightAt(
    point: RoadSegment["geometry"][number],
    phase: RoadTrafficWorkPhase
  ): number {
    // Moving billboards cannot use RELATIVE_TO_GROUND: changing thousands of
    // clamped positions makes Cesium resubscribe every vehicle to terrain on
    // every visual tick. Cache a ~10 m surface sample and submit ordinary ECEF
    // positions instead. The road-relative 42–45 cm offset remains unchanged.
    const key = `${point.longitude.toFixed(4)}:${point.latitude.toFixed(4)}`;
    let sampled = this.trafficSurfaceHeights.get(key);
    this.recordTrafficWork(phase === "build" ? "buildSurfaceLookups" : "visualSurfaceLookups");
    if (sampled === undefined) {
      this.recordTrafficWork("surfaceLookupMisses");
      sampled = this.viewer.scene.globe.getHeight(
        Cartographic.fromDegrees(point.longitude, point.latitude)
      );
      if (sampled !== undefined) {
        if (this.trafficSurfaceHeights.size > 30_000) this.trafficSurfaceHeights.clear();
        this.trafficSurfaceHeights.set(key, sampled);
      }
    } else {
      this.recordTrafficWork("surfaceLookupHits");
    }
    return sampled ?? point.elevationMeters ?? 0;
  }

  private surfaceLinePositions(segment: RoadSegment, extraHeightMeters: number): Cartesian3[] {
    return segment.geometry.map((point) => {
      return Cartesian3.fromDegrees(
        point.longitude,
        point.latitude,
        this.surfaceHeightAt(point) + ROAD_SURFACE_BIAS_METERS + extraHeightMeters
      );
    });
  }
}
