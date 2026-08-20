import type { Cesium3DTileset, Viewer } from "cesium";
import { ProceduralBuildingRenderer } from "./buildings/ProceduralBuildingRenderer";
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
  semanticBuildingTileRadius,
  type BuildingGraphTile,
  type SemanticBuilding,
  type SemanticBuildingPart
} from "../world/buildings";
import { BuildingRepresentationResolver } from "../world/buildings/BuildingRepresentation";
import { ProceduralRoadRenderer, RoadGraphStreamer, type RoadGraphTile } from "../world/roads";
import { NightLightingSystem, type NightLightingQuality } from "../world/night";
import type { CivilizationRenderBudget } from "../game/AdaptiveQuality";
import { RegionalCharacterField } from "../world/character/RegionalCharacterField";
import { RegionalEvidenceStreamer } from "../world/character/RegionalEvidenceStreamer";
import { SemanticHydrologyStreamer } from "../world/hydrology/SemanticHydrologyStreamer";
import { getPlanetaryState } from "../world/PlanetaryState";
import { CesiumHydroRenderer } from "./CesiumHydroRenderer";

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

export interface CivilizationFrameProfile {
  total: number;
  residency: number;
  admission: number;
  generated: number;
  representationScan: number;
  representationApply: number;
  roadRenderer: number;
  buildingBudget: number;
  buildingNight: number;
  visibility: number;
  renderers: number;
}

export interface SemanticCivilizationQueueTelemetry {
  roadTilesPending: number;
  roadRenderBatchesPending: number;
  buildingTilesPending: number;
  buildingChunksPending: number;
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

// Cesium charges a command/model cost per render batch. The old 512 / 4k road
// split turned the 14-tile Manhattan pack into hundreds of commands even after
// every stream queue had settled. These limits remain comfortably bounded for
// asynchronous ground-primitive construction while avoiding that command tax.
const MAX_ROAD_SEGMENTS_PER_RENDER_BATCH = 1_024;
const MAX_ROAD_VERTICES_PER_RENDER_BATCH = 8_000;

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

export function splitRoadRenderTiles(tile: RoadGraphTile): RoadGraphTile[] {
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
      (segments.length >= MAX_ROAD_SEGMENTS_PER_RENDER_BATCH ||
        vertices + segmentVertices > MAX_ROAD_VERTICES_PER_RENDER_BATCH)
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
const splitAdmissionCache = new WeakMap<
  BuildingGraphTile,
  Array<{ baseKey: string; key: string; feature: BuildingGraphTile }>
>();

export function splitBuildingAdmissionsCached(
  baseKey: string,
  feature: BuildingGraphTile,
  featureIndex: number
): Array<{ baseKey: string; key: string; feature: BuildingGraphTile }> {
  const cached = splitAdmissionCache.get(feature);
  if (cached && cached[0]?.baseKey === baseKey) return cached;
  const jobs = splitBuildingAdmissions(baseKey, feature, featureIndex);
  splitAdmissionCache.set(feature, jobs);
  return jobs;
}

export function splitBuildingAdmissions(
  baseKey: string,
  feature: BuildingGraphTile,
  featureIndex: number
): Array<{ baseKey: string; key: string; feature: BuildingGraphTile }> {
  const externalParts = new Map<string, SemanticBuildingPart[]>();
  for (const part of feature.parts) {
    const parts = externalParts.get(part.buildingId) ?? [];
    parts.push(part);
    externalParts.set(part.buildingId, parts);
  }
  const jobs: Array<{ baseKey: string; key: string; feature: BuildingGraphTile }> = [];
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
        parts: feature.parts.filter((part) => parentIds.has(part.buildingId))
      }
    });
    buildings = [];
    identityCount = 0;
  };
  for (const building of feature.buildings) {
    const partCount = building.parts?.length ?? externalParts.get(building.id)?.length ?? 0;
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
  private readonly buildingRenderer: ProceduralBuildingRenderer;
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
  private readonly buildingSpatialIndex = new Map<string, SemanticBuilding[]>();
  private buildingSpatialIndexDirty = true;
  private lastBuildingMutationMs = 0;
  private debugMode: CivilizationDebugMode = "final";
  private streamLatitude = Number.NaN;
  private streamLongitude = Number.NaN;
  private lastResidencyLogSignature = "";
  private readonly profilingEnabled =
    import.meta.env.DEV && new URLSearchParams(window.location.search).has("benchmark");
  private frameProfileValue: CivilizationFrameProfile = {
    total: 0,
    residency: 0,
    admission: 0,
    generated: 0,
    representationScan: 0,
    representationApply: 0,
    roadRenderer: 0,
    buildingBudget: 0,
    buildingNight: 0,
    visibility: 0,
    renderers: 0
  };

  static async create(input: {
    viewer: Viewer;
    manifestUrl: string;
    osmBuildings?: Cesium3DTileset;
    fetchImpl?: typeof fetch;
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
        input.osmBuildings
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
    private readonly osmBuildings?: Cesium3DTileset
  ) {
    this.manifest = manifest;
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
    this.roadRenderer = new ProceduralRoadRenderer(viewer);
    this.buildingRenderer = new ProceduralBuildingRenderer(viewer);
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
            this.roadRenderer.activateTile(
              renderKey,
              renderTile,
              this.night.state.groundMetresPerPixel
            );
            return renderKey;
          });
        });
        this.roadRenderKeys.set(baseKey, keys);
        this.roadFeatureKeys.set(baseKey, featureKeys);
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
          this.buildingRenderer.deactivateTile(`generated:${key}`);
        }
        this.roadRenderKeys.delete(baseKey);
        this.roadFeatureKeys.delete(baseKey);
        this.scheduleGeneratedRefresh();
      },
      coverage
    );
    this.buildings = new BuildingGraphStreamer(
      manifest,
      (tile) => {
        const baseKey = semanticTileKey(tile.address);
        const jobs = tile.features.flatMap((feature, featureIndex) =>
          splitBuildingAdmissions(baseKey, feature, featureIndex)
        );
        this.buildingRenderKeys.set(
          baseKey,
          jobs.map((job) => job.key)
        );
        this.buildingAdmissionQueue.push(...jobs);
        this.lastBuildingMutationMs = performance.now();
        this.buildingSpatialIndexDirty = true;
        this.scheduleGeneratedRefresh();
      },
      (tile) => {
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
            this.representationResolver.forget(building.id);
            for (const part of building.parts ?? []) this.representationResolver.forget(part.id);
          }
          for (const part of feature.parts) this.representationResolver.forget(part.id);
        }
        this.lastBuildingMutationMs = performance.now();
        this.buildingSpatialIndexDirty = true;
        this.scheduleGeneratedRefresh();
      },
      this.regionalCharacter,
      buildingCoverage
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
    if (osmBuildings) this.osmNight = new OsmBuildingsNightShader(osmBuildings);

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

  update(frame: SemanticCivilizationFrame): void {
    if (this.destroyed) return;
    const profile = this.frameProfileValue;
    for (const key of Object.keys(profile) as (keyof CivilizationFrameProfile)[]) profile[key] = 0;
    const frameStartedAt = this.profilingEnabled ? performance.now() : 0;
    this.streamLatitude = frame.latitude;
    this.streamLongitude = frame.longitude;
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
    // Residency is aircraft-centred and circular. Camera/frustum/predicted
    // positions may prioritize refinement, but never define whether the world
    // exists behind or beside the player.
    const radius = semanticBuildingTileRadius();
    let stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    this.roads.update(positions, frame.groundMetresPerPixel, radius);
    this.buildings.update(positions, frame.groundMetresPerPixel, radius);
    this.hydrology.update(positions, frame.groundMetresPerPixel);
    this.regionalEvidence.update(positions, frame.groundMetresPerPixel);
    if (this.profilingEnabled) profile.residency = performance.now() - stageStartedAt;
    if (import.meta.env.DEV) this.logResolvedResidency();
    const nowMs = performance.now();
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    const admission = this.buildingAdmissionQueue.shift();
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
          ) === "premium"
      );
    }
    if (this.profilingEnabled) profile.admission = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (
      this.generatedRefreshDirty &&
      this.buildingAdmissionQueue.length === 0 &&
      nowMs - this.lastBuildingMutationMs >= 300
    ) {
      if (this.buildingSpatialIndexDirty) this.rebuildBuildingSpatialIndex();
      this.generatedRefreshQueue = [...this.roadFeatures.keys()];
      this.generatedRefreshDirty = false;
    }
    const generatedKey = this.generatedRefreshQueue.shift();
    if (generatedKey) this.refreshGeneratedBuildings(generatedKey);
    if (this.profilingEnabled) profile.generated = performance.now() - stageStartedAt;
    const coverageChanged =
      this.osmCoverage !== undefined && this.osmCoverage.revision !== this.osmCoverageRevision;
    const representationTimerDue =
      this.representationResolver.hasPendingTransitions &&
      nowMs - this.lastRepresentationEvaluationMs >= 125;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (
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
            ...splitBuildingAdmissionsCached(baseKey, tile.features[featureIndex], featureIndex)
          );
        }
      }
    }
    if (this.profilingEnabled) profile.representationScan = performance.now() - stageStartedAt;
    const representation = admission ? undefined : this.representationQueue.shift();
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
          ) === "premium"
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
    if (this.debugMode === "no-lighting") renderState.nightFactor = 0;
    const budget = frame.renderBudget;
    const renderersStartedAt = stageStartedAt;
    this.roadRenderer.setRepresentation(
      this.debugMode === "roadgraph"
        ? "semantics"
        : this.debugMode === "metric-roads"
          ? "metric"
          : "surface"
    );
    this.roadRenderer.update(renderState, renderState.regionalEmission, budget);
    if (this.profilingEnabled) profile.roadRenderer = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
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
    if (this.profilingEnabled) profile.buildingBudget = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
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
    if (this.profilingEnabled) profile.buildingNight = performance.now() - stageStartedAt;
    this.osmNight?.update(renderState);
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
    const proceduralVisible = [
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
    const premiumVisible = [
      "final",
      "premium-only",
      "aggregate-only",
      "floors-only",
      "windows-only",
      "local-spill-only",
      "no-lighting"
    ].includes(this.debugMode);
    this.roadRenderer.setVisibility(
      roadsVisible,
      roadLightsVisible,
      roadGlowVisible,
      trafficVisible
    );
    this.buildingRenderer.setVisibility(
      proceduralVisible,
      proceduralVisible,
      ["final", "obstruction-lights-only"].includes(this.debugMode)
    );
    this.buildingRenderer.setTierVisibility({
      massing:
        proceduralVisible && !["building-structural", "building-full"].includes(this.debugMode),
      structural:
        proceduralVisible && !["building-massing", "building-full"].includes(this.debugMode),
      full:
        proceduralVisible && !["building-massing", "building-structural"].includes(this.debugMode)
    });
    if (this.osmBuildings) this.osmBuildings.show = premiumVisible;
    if (this.profilingEnabled) {
      profile.visibility = performance.now() - stageStartedAt;
      profile.renderers = performance.now() - renderersStartedAt;
      profile.total = performance.now() - frameStartedAt;
    }
  }

  get frameProfile(): Readonly<CivilizationFrameProfile> {
    return this.frameProfileValue;
  }

  /** Per-frame queue pressure without the full telemetry snapshot's resident-map scans. */
  get queueTelemetry(): SemanticCivilizationQueueTelemetry {
    return {
      roadTilesPending: this.roads.queueDepth.pending,
      roadRenderBatchesPending: this.roadRenderer.rebuildQueueDepth,
      buildingTilesPending: this.buildings.queueDepth.pending,
      buildingChunksPending: this.buildingRenderer.queueDepth.pendingChunks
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
    this.buildingSpatialIndex.clear();
    this.generatedRefreshQueue.length = 0;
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

  private scheduleGeneratedRefresh(): void {
    this.generatedRefreshDirty = true;
    this.generatedRefreshQueue.length = 0;
  }

  private refreshGeneratedBuildings(key: string): void {
    const roadTile = this.roadFeatures.get(key);
    if (!roadTile) return;
    const bounds = roadTileBounds(roadTile);
    if (!bounds) return;
    const localReal = this.localBuildingsForBounds(bounds);
    const totalReal = this.buildings.graph.buildingCount;
    const roadSupportedPopulation =
      roadTile.segments.length >= 180 ? Math.min(10_000, roadTile.segments.length * 12) : 0;
    const generated = roadAwareFallbackBuildings(roadTile, {
      populationDensity:
        totalReal < 25 ? roadSupportedPopulation : Math.min(25_000, totalReal * 1.5),
      realBuildingCount: localReal.length,
      realBuildings: localReal,
      maximumBuildings: localReal.length === 0 ? 96 : localReal.length < 20 ? 48 : 16,
      // The generator independently rejects bridge/tunnel/indoor corridors and
      // known-footprint cells. Dedicated hydrology/slope/airport masks are not
      // available in the Cesium semantic runtime, so keep the fill deliberately
      // bounded rather than pretending those authorities exist here.
      placementAllowed: () => true
    });
    this.generatedBuildings.set(key, generated);
    this.buildingRenderer.activateTile(
      `generated:${key}`,
      { buildings: generated, parts: [] },
      false
    );
    if (this.generatedRefreshQueue.length === 0) this.lastBuildingMutationMs = performance.now();
  }

  private rebuildBuildingSpatialIndex(): void {
    this.buildingSpatialIndex.clear();
    for (const building of this.buildings.graph.values()) {
      const point = building.footprint.polygons[0]?.outer[0];
      if (!point) continue;
      const cell = `${Math.floor(point.longitude * 100)}:${Math.floor(point.latitude * 100)}`;
      const buildings = this.buildingSpatialIndex.get(cell) ?? [];
      buildings.push(building);
      this.buildingSpatialIndex.set(cell, buildings);
    }
    this.buildingSpatialIndexDirty = false;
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
        for (const building of this.buildingSpatialIndex.get(`${x}:${y}`) ?? []) {
          if (buildingIntersectsBounds(building, bounds)) result.set(building.id, building);
        }
      }
    }
    return [...result.values()];
  }
}
