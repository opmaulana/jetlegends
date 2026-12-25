import type { Cesium3DTileset, Viewer } from "cesium";
import { BuildingWorldClient, type ProceduralBuildingStats } from "./buildings/BuildingWorldClient";
import { OsmBuildingsNightShader } from "./buildings/OsmBuildingsNightShader";
import { OsmBuildingCoverageIndex } from "./buildings/OsmBuildingCoverageIndex";
import { emptyStreamerLifecycle, emptyStreamerStats } from "../world/semantic/SemanticTileStreamer";
import {
  assertCompatibleManifest,
  computeRouteWarmDemand,
  isGlobalAddressable,
  semanticTileKey,
  WorldDataAttributionRegistry,
  WorldTileAvailability,
  type RouteWarmState,
  type SemanticStreamPosition,
  type SemanticWorldManifest
} from "../world/semantic";
import { semanticBuildingTileRadius } from "../world/buildings/BuildingWorldLod";
import { readRegionalFastPathArmFromStorage } from "../world/character/RegionalCharacterField";
import { defaultRenderLayers, type RenderLayerState } from "../game/RenderLayers";
import { trafficActivityAt } from "../world/roads";
import { TerrainElevationService } from "./elevation/TerrainElevationService";
import { RoadSurfaceLayer, type RoadLeafAvailability } from "./roads/RoadSurfaceImageryProvider";
import { createRoadLeafAvailability } from "./roads/RoadLeafAvailability";
import { CityLightField } from "./lights/CityLightField";
import { CityLightResidency } from "./lights/CityLightResidency";
import {
  headlightIntensity,
  lampIntensity,
  lightExtinction,
  taillightIntensity
} from "../world/lights/NightLightLevels";
import type { NightLightingState } from "../world/night";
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
import { HydroSurfaceLayer } from "./hydrology/HydroSurfaceLayer";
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
  /** Road surface raster painted by the world workers (an imagery layer). */
  roadRasterRequested: number;
  roadRasterPainted: number;
  roadRasterEmpty: number;
  roadRasterInFlight: number;
  roadRasterDeferred: number;
  roadRasterFailed: number;
  roadRasterPaintMsAverage: number;
  /** GPU night light field. */
  lightCells: number;
  lightCellsUploaded: number;
  lightCellsBuilding: number;
  lightUploadsPending: number;
  lightGpuBytes: number;
  lightCommands: number;
  roadLightInstances: number;
  trafficInstances: number;
  /** Terrain height grids every feature is placed on. */
  elevationGrids: number;
  elevationPending: number;
  elevationFallbacks: number;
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
  /** Hydrology imagery tiles painted / discarded empty / failed. */
  hydroRasterPainted: number;
  hydroRasterEmpty: number;
  hydroRasterFailed: number;
  hydroRasterInFlight: number;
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
  /** Posting the building world its frame; the world itself runs in a worker. */
  buildingWorld: number;
  hydrologyResidency: number;
  evidenceResidency: number;
  roadsAndLights: number;
  buildingBudget: number;
  buildingNight: number;
  osmBuildingNight: number;
  visibility: number;
  renderers: number;
}

export interface SemanticCivilizationQueueTelemetry {
  roadTilesPending: number;
  roadActivationsPending: number;
  /** Road raster tiles being painted by the workers. */
  roadRasterInFlight: number;
  buildingTilesPending: number;
  buildingActivationsPending: number;
  buildingAdmissionsPending: number;
  buildingRepresentationsPending: number;
  buildingChunksPending: number;
  /** Admissions parked until their ground heights arrive. */
  buildingGroundDeferred: number;
  lightCellsBuilding: number;
  lightUploadsPending: number;
  /** Terrain tiles queued, requesting, or being rasterised into height grids. */
  elevationPending: number;
}

/**
 * Streaming work the render thread itself pays for: GPU uploads of building
 * chunks and light cells. Semantic streaming, admission and geometry run in
 * workers, so they cannot make the frame governor blame streaming.
 */
export function streamingQueueDepth(queue: SemanticCivilizationQueueTelemetry): number {
  return queue.buildingChunksPending + queue.lightUploadsPending;
}

/**
 * Work behind the streams, off the render thread: semantic tiles and their
 * activation, building admissions and refinement, raster paints, light cell
 * builds, height grids and admissions parked on ground.
 */
export function representationQueueDepth(queue: SemanticCivilizationQueueTelemetry): number {
  return (
    queue.roadTilesPending +
    queue.roadActivationsPending +
    queue.buildingTilesPending +
    queue.buildingActivationsPending +
    queue.buildingAdmissionsPending +
    queue.buildingRepresentationsPending +
    queue.roadRasterInFlight +
    queue.lightCellsBuilding +
    queue.elevationPending +
    queue.buildingGroundDeferred
  );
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
/**
 * Split results memoized on the source feature.
 *
 * The admission queue and the periodic representation scan both split the same
 * resident features. Returning the same job objects for an unchanged source
 * keeps their `feature` identity stable, which is what lets the renderer treat
 * that identity as a content revision key. A replaced feature is a new object
 * and so re-splits; entries release with their source.
 */
export {
  MAX_BUILDING_IDENTITIES_PER_ADMISSION,
  splitBuildingAdmissions,
  splitBuildingAdmissionsCached
} from "../world/buildings/BuildingPipeline";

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

export /** Route warming cadence. Fast enough to stay ahead at jet speed, far slower
 * than the frame loop so availability traffic stays bounded. */
const ROUTE_WARM_INTERVAL_MS = 2_000;

const CIVILIZATION_DEBUG_MODES = [
  "final",
  "imagery-only",
  "roadgraph",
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
  /**
   * Building and road semantics, generated fill and admission, in their own
   * worker; this thread only uploads the chunks it builds.
   */
  private readonly buildingWorld: BuildingWorldClient;
  private readonly hydrology: SemanticHydrologyStreamer;
  private readonly hydroSurface: HydroSurfaceLayer;
  private readonly regionalEvidence: RegionalEvidenceStreamer;
  /** Road surface: worker-painted imagery draped by the globe. */
  private readonly roadSurface: RoadSurfaceLayer;
  /** Lamps and traffic: one GPU primitive fed by worker-built cells. */
  private readonly lightField: CityLightField;
  private readonly lightResidency: CityLightResidency;
  private readonly leafAvailability: RoadLeafAvailability;
  private readonly lightClockOriginMs = performance.now();
  private lightsReleased = false;
  /** Off-thread world work: terrain rasterisation, tile decoding, painting, light fields. */
  private readonly workers: WorldWorkerTransport;
  /** Ground heights for every placed feature; never `globe.getHeight`. */
  readonly elevation: TerrainElevationService;
  private readonly night = new NightLightingSystem();
  private readonly osmNight?: OsmBuildingsNightShader;
  private readonly osmCoverage?: OsmBuildingCoverageIndex;
  private readonly attributionElement: HTMLDivElement;
  private destroyed = false;
  private readonly regionalFastPathArmInit = (readRegionalFastPathArmFromStorage(), true);

  /** Generated-fill decomposition, cumulative, from the building world. */
  get generatedFillProfile(): Readonly<Record<string, number>> {
    return this.buildingWorld.telemetry?.pipeline.generatedFillProfile ?? {};
  }

  /**
   * Distribution over individual generator invocations. Not routed through the
   * churn counters: a percentile cannot be differenced per window.
   */
  get generatedFallbackDistribution(): Readonly<Record<string, number>> {
    return this.buildingWorld.telemetry?.pipeline.generatedFallbackDistribution ?? {};
  }

  /** Whether the prepared-clearance cache sees stable road tile identities. */
  get roadClearancePreparation(): Readonly<Record<string, number>> {
    return this.buildingWorld.telemetry?.pipeline.roadClearancePreparation ?? {};
  }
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

    // Any building-layer change rebuilds the city's render products: the
    // building world releases every chunk and re-admits from resident tiles.
    this.buildingWorld.setLayers({
      overtureBuildings: layers.overtureBuildings,
      buildingMassing: layers.buildingMassing,
      buildingStructural: layers.buildingStructural,
      buildingFull: layers.buildingFull,
      buildingObstruction: layers.buildingObstruction
    });

    // Roads and lights read the layer switches every frame; switching off
    // releases the imagery layer and the light cells outright.

    if (previous.osmBuildings && !layers.osmBuildings && this.osmBuildings) {
      // `show = false` alone keeps every selected tile resident on the GPU. Trimming releases
      // the ones the tileset is no longer drawing.
      this.osmBuildings.trimLoadedTiles();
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
    buildingWorld: 0,
    hydrologyResidency: 0,
    evidenceResidency: 0,
    roadsAndLights: 0,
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
    this.workers =
      typeof Worker === "undefined" ? new InlineWorldWorker() : WorldWorkerPool.create();
    this.elevation = new TerrainElevationService(viewer.terrainProvider, this.workers);
    this.leafAvailability = createRoadLeafAvailability(manifest, this.availability);
    this.roadSurface = new RoadSurfaceLayer(
      viewer,
      this.workers,
      {
        endpoint: manifest.roads,
        overtureRelease: manifest.overtureRelease,
        availableLevels: manifest.availableLevels,
        globalAddressable: isGlobalAddressable(manifest),
        indexedAddresses: isGlobalAddressable(manifest) ? undefined : manifest.tileIndex?.roads
      },
      this.leafAvailability
    );
    this.lightField = new CityLightField();
    viewer.scene.primitives.add(this.lightField);
    this.lightResidency = new CityLightResidency({
      workers: this.workers,
      elevation: this.elevation,
      availability: this.leafAvailability,
      availableLevels: manifest.availableLevels,
      field: this.lightField
    });
    if (
      osmBuildings &&
      (this.buildingRenderingSuppressed ||
        ["massing-only", "massing-only-frozen"].includes(this.worldPerformanceIsolation))
    ) {
      osmBuildings.preloadWhenHidden = false;
    }
    if (osmBuildings) this.osmCoverage = new OsmBuildingCoverageIndex(osmBuildings);
    const iso = this.worldPerformanceIsolation;
    this.buildingWorld = new BuildingWorldClient(
      viewer,
      this.elevation,
      {
        manifest,
        urbanConfig: this.urbanConfig,
        osmTilesetPresent: osmBuildings !== undefined,
        isolation: {
          renderingSuppressed: this.buildingRenderingSuppressed,
          drawSuppressed: this.buildingDrawSuppressed,
          massingOnly: ["massing-only", "massing-only-frozen"].includes(iso),
          buildingsUnstreamed: iso === "roads-basic",
          inert: iso === "base"
        }
      },
      undefined,
      this.osmCoverage
    );
    this.hydroSurface = new HydroSurfaceLayer(viewer, this.workers, manifest, {
      below: () => this.roadSurface.imageryLayer,
      suppressed: this.worldPerformanceIsolation === "system-no-civilization-visuals"
    });
    this.hydrology = new SemanticHydrologyStreamer(
      manifest,
      this.planetaryState.water.hydroGraph,
      this.planetaryState.hydroLakes,
      this.planetaryState.semanticWater,
      this.planetaryState.surfaceWaterObservations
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
    this.buildingWorld.freeze(frozen);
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
      this.roadSurface.setVisible(false);
      this.lightField.show = false;
      this.buildingWorld.setVisibility(false, false, false);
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
        Math.log1p(this.buildingWorld.telemetry?.pipeline.buildingCount ?? 0) / Math.log(5_001)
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
    // Building and road residency, admission, generated fill and premium
    // refinement all run in the building world; this is one postMessage.
    const budget = frame.renderBudget;
    this.buildingWorld.update({
      positions,
      groundMetresPerPixel: frame.groundMetresPerPixel,
      radius,
      caps: {
        maxMassingInstances: budget?.maxMassingInstances ?? 40_000,
        maxStructuralBuildings: budget?.maxStructuralBuildings ?? 4_000,
        maxFullBuildings: budget?.maxFullBuildings ?? 1_000,
        maxBuildingVertices: budget?.maxBuildingVertices ?? 3_000_000
      }
    });
    if (this.profilingEnabled) profile.buildingWorld = performance.now() - stageStartedAt;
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
      majorRoadGlowWeight: isolate("majorRoadGlowWeight", "road-lights-only"),
      localRoadGlowWeight: isolate("localRoadGlowWeight", "road-lights-only"),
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
    if (!layers.roadLamps) renderState.streetLampWeight = 0;
    if (!layers.roadTraffic) renderState.trafficWeight = 0;
    if (this.worldPerformanceIsolation === "no-building-emission") {
      renderState.buildingProxyWeight = 0;
      renderState.buildingAggregateWeight = 0;
      renderState.floorWeight = 0;
      renderState.windowWeight = 0;
    }
    if (this.debugMode === "no-lighting") renderState.nightFactor = 0;
    const renderersStartedAt = stageStartedAt;
    const uploader = this.buildingWorld.uploader;
    if (!this.buildingRenderingSuppressed) {
      uploader.setUploadBudget(budget?.maxGpuUploadsPerFrame ?? 1);
      uploader.setDetailBudget(budget?.buildingDetail ?? 1);
      uploader.setRepresentationRadii({
        massingRadius: budget?.buildingMassingRadius ?? 140_000,
        structuralRadius: budget?.buildingStructuralRadius ?? 48_000,
        fullGeometryRadius: budget?.buildingFullGeometryRadius ?? 8_000
      });
    }
    if (this.profilingEnabled) profile.buildingBudget = performance.now() - stageStartedAt;
    stageStartedAt = this.profilingEnabled ? performance.now() : 0;
    if (!this.buildingRenderingSuppressed) {
      uploader.setNightState({
        ...renderState,
        // The frame budget may thin *detail*, but it must not be able to darken
        // the city: the proxy and aggregate terms below the detail tiers are what
        // the budget falls back onto, so they are left at full ladder strength.
        buildingProxyWeight: renderState.buildingProxyWeight,
        buildingAggregateWeight: renderState.buildingAggregateWeight,
        floorWeight: renderState.floorWeight * (budget?.buildingDetail ?? 1),
        windowWeight: renderState.windowWeight * (budget?.windowDetail ?? 1)
      });
      this.buildingWorld.setObstructionNight(
        renderState.localTimeHours * 3_600,
        renderState.nightFactor,
        budget?.obstructionLightRadius ?? 70_000
      );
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
      // Ground spill lands on the carriageway, so the surface has to be there
      // to see it.
      "local-spill-only",
      "no-lighting"
    ].includes(this.debugMode);
    const roadLightsVisible = ["final", "road-lights-only", "streetlamps-only"].includes(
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
    const roadStartedAt = this.profilingEnabled ? performance.now() : 0;
    this.roadSurface.setVisible(
      roadsVisible && layers.overtureRoads && !(noRoadAll || iso === "nb1-no-road-surface")
    );
    this.roadSurface.setStyle(this.debugMode === "roadgraph" ? "semantic" : "surface");
    this.updateLights(
      frame,
      renderState,
      budget,
      nowMs,
      roadLightsVisible && layers.roadLamps && !(noRoadAll || iso === "nb4-no-road-lights"),
      trafficVisible && layers.roadTraffic && !(noRoadAll || iso === "nb3-no-traffic")
    );
    if (this.profilingEnabled) profile.roadsAndLights = performance.now() - roadStartedAt;
    // Render-only isolation: the semantic streamer, admission, ranking and
    // generated-fill work all continue; only the draw is withheld.
    const suppressAllCustomCivilizationVisuals = iso === "system-no-civilization-visuals";
    const drawProcedural =
      proceduralVisible &&
      layers.overtureBuildings &&
      !proceduralRenderOff &&
      !suppressAllCustomCivilizationVisuals;
    this.buildingWorld.setVisibility(
      drawProcedural,
      drawProcedural,
      drawProcedural &&
        layers.buildingObstruction &&
        ["final", "obstruction-lights-only"].includes(this.debugMode) &&
        this.worldPerformanceIsolation !== "massing-only"
    );
    uploader.setTierVisibility({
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
    this.hydroSurface.setLayerVisibility({
      rivers: layers.hydroRivers,
      lakes: layers.hydroLakes
    });
    if (this.profilingEnabled) {
      profile.visibility = performance.now() - stageStartedAt;
      profile.renderers = performance.now() - renderersStartedAt;
      profile.total = performance.now() - frameStartedAt;
    }
  }

  /**
   * Per-frame light-field inputs: a handful of uniforms, plus residency on a
   * quarter-second cadence. No per-light work happens here.
   */
  private updateLights(
    frame: SemanticCivilizationFrame,
    renderState: NightLightingState,
    budget: SemanticCivilizationFrame["renderBudget"],
    nowMs: number,
    lampsVisible: boolean,
    trafficVisible: boolean
  ): void {
    const field = this.lightField;
    const state = field.state;
    state.timeSeconds = (nowMs - this.lightClockOriginMs) / 1000;
    state.lampIntensity = lampIntensity(renderState);
    state.lampDensity = Math.min(1, Math.max(0.3, budget?.roadLightDensity ?? 1));
    state.headlightIntensity = headlightIntensity(
      renderState.nightFactor,
      renderState.trafficWeight
    );
    state.taillightIntensity = taillightIntensity(
      renderState.nightFactor,
      renderState.trafficWeight
    );
    state.trafficActivity = trafficActivityAt(renderState.localTimeHours);
    state.trafficBudget = budget?.trafficFlowDensity ?? 1;
    state.trafficMaxDistance = Math.min(
      12_000,
      Math.max(2_000, budget?.trafficIndividualRadius ?? 9_000)
    );
    state.extinction = lightExtinction(renderState.atmosphericScatter);
    field.lampsVisible = lampsVisible;
    field.trafficVisible = trafficVisible;
    field.show = lampsVisible || trafficVisible;
    // Pools read the terrain depth Cesium copies after drawing the globe; the
    // photorealistic-tiles world has no globe. They cost fill near the ground,
    // so a saturated GPU declines them before the lamps themselves.
    field.poolsVisible =
      this.viewer.scene.globe?.show === true && (budget?.qualityPressure ?? 0) < 0.7;
    if (!field.show) {
      if (!this.lightsReleased) {
        this.lightResidency.clear();
        this.lightsReleased = true;
      }
      return;
    }
    this.lightsReleased = false;
    this.lightResidency.update({
      latitude: frame.latitude,
      longitude: frame.longitude,
      altitudeMeters: frame.altitudeMeters ?? 0,
      // Build ahead of full darkness so dusk never shows an empty city.
      building: renderState.nightFactor > 0.02,
      regionalEmission: renderState.regionalEmission,
      settlementIntensity: renderState.regionalEmission,
      nowMs
    });
  }

  get frameProfile(): Readonly<CivilizationFrameProfile> {
    return this.frameProfileValue;
  }

  /** O(1) lifecycle attribution snapshots for moving benchmark capture. */
  get attributionTelemetry() {
    const pipeline = this.buildingWorld.telemetry?.pipeline;
    return {
      isolationMode: this.worldPerformanceIsolation,
      roadStream: pipeline?.roadLifecycle ?? emptyStreamerLifecycle(),
      buildingStream: pipeline?.buildingLifecycle ?? emptyStreamerLifecycle(),
      roadSurface: this.roadSurface.stats,
      lights: { field: this.lightField.stats, residency: this.lightResidency.stats },
      elevation: this.elevation.telemetry,
      buildingRenderer: this.buildingWorld.lifecycleTelemetry,
      buildingChunks: this.buildingWorld.uploader.lifecycleTelemetry,
      buildingWorker: this.buildingWorld.workerTick
    };
  }

  /**
   * Per-frame queue pressure without the full telemetry snapshot's scans.
   * Building-world counts come from its latest snapshot (at most 0.5 s old).
   */
  get queueTelemetry(): SemanticCivilizationQueueTelemetry {
    const elevation = this.elevation.telemetry;
    const lights = this.lightField.stats;
    const pipeline = this.buildingWorld.telemetry?.pipeline;
    return {
      roadTilesPending: pipeline?.roadStream.pending ?? 0,
      roadActivationsPending: pipeline?.roadStream.activationPending ?? 0,
      roadRasterInFlight: this.roadSurface.stats.inFlight,
      buildingTilesPending: pipeline?.buildingStream.pending ?? 0,
      buildingActivationsPending: pipeline?.buildingStream.activationPending ?? 0,
      buildingAdmissionsPending: pipeline?.admissionQueue ?? 0,
      buildingRepresentationsPending: pipeline?.representationQueue ?? 0,
      buildingChunksPending: this.buildingWorld.uploader.queueDepth.pendingChunks,
      buildingGroundDeferred: pipeline?.deferredAdmissions ?? 0,
      lightCellsBuilding: this.lightResidency.stats.building,
      lightUploadsPending: lights.pendingUploads,
      elevationPending:
        elevation.queued + elevation.inFlight + elevation.rasterizing + elevation.sampling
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
    const world = this.buildingWorld.telemetry;
    const pipeline = world?.pipeline;
    const roadStream = pipeline?.roadStream ?? emptyStreamerStats();
    const buildingStream = pipeline?.buildingStream ?? emptyStreamerStats();
    const roadSurface = this.roadSurface.stats;
    const lights = this.lightField.stats;
    const lightResidency = this.lightResidency.stats;
    const elevation = this.elevation.telemetry;
    const buildingRender = this.buildingWorld.stats;
    const representationCounts = pipeline?.representationCounts;
    const ownership = pipeline?.ownership;
    const premium = tilesetRenderStatistics(this.osmBuildings);
    const frameState = this.viewer.scene as unknown as {
      frameState?: { commandList?: unknown[] };
    };
    const availabilityStats = this.availability?.stats;
    return {
      worldPerformanceIsolation: this.worldPerformanceIsolation,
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
        readyInconsistencies: pipeline?.readyInconsistencies ?? 0
      },
      routeWarm: this.availability && {
        demanded: this.routeWarm.demanded,
        ready: this.routeWarm.ready,
        pending: this.routeWarm.pending,
        aheadReadyMeters: this.routeWarm.aheadReadyMeters,
        byTier: this.routeWarm.byTier
      },
      lazyMisses: pipeline?.lazyMisses ?? 0,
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
      activeRoadTileUrls: pipeline?.activeRoadTileUrls ?? [],
      roadActivationPending: roadStream.activationPending,
      roadFetchMaxMs: roadStream.fetchMaxMs,
      roadDecodeMaxMs: roadStream.decodeMaxMs,
      roadActivationMaxMs: roadStream.activationMaxMs,
      roadSegments: pipeline?.roadSegments ?? 0,
      connectors: pipeline?.connectors ?? 0,
      roadRasterRequested: roadSurface.requested,
      roadRasterPainted: roadSurface.painted,
      roadRasterEmpty: roadSurface.empty,
      roadRasterInFlight: roadSurface.inFlight,
      roadRasterDeferred: roadSurface.deferredUnresolved + roadSurface.deferredBusy,
      roadRasterFailed: roadSurface.failed,
      roadRasterPaintMsAverage:
        roadSurface.painted + roadSurface.empty > 0
          ? roadSurface.paintMsTotal / (roadSurface.painted + roadSurface.empty)
          : 0,
      lightCells: lights.residentCells,
      lightCellsUploaded: lights.uploadedCells,
      lightCellsBuilding: lightResidency.building,
      lightUploadsPending: lights.pendingUploads,
      lightGpuBytes: lights.gpuBytes,
      lightCommands: lights.commands,
      roadLightInstances: lights.lamps,
      trafficInstances: lights.vehicleLights,
      elevationGrids: elevation.residentGrids,
      elevationPending:
        elevation.queued + elevation.inFlight + elevation.rasterizing + elevation.sampling,
      elevationFallbacks: elevation.fallbacks,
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
      activeBuildingTileUrls: pipeline?.activeBuildingTileUrls ?? [],
      buildingActivationPending:
        buildingStream.activationPending +
        (pipeline?.admissionQueue ?? 0) +
        (pipeline?.representationQueue ?? 0),
      buildingFetchMaxMs: buildingStream.fetchMaxMs,
      buildingDecodeMaxMs: buildingStream.decodeMaxMs,
      buildingActivationMaxMs: buildingStream.activationMaxMs,
      buildings: pipeline?.buildingCount ?? 0,
      buildingParts: pipeline?.partCount ?? 0,
      proceduralBuildings: buildingRender.buildings,
      irregularBuildings: buildingRender.irregularBuildings,
      generatedBuildings: buildingRender.generatedBuildings,
      buildingBlueprints: pipeline?.blueprintCount ?? 0,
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
      ...effectiveUrbanTelemetry(pipeline?.effectiveUrbanMode ?? "legacy", buildingRender),
      semanticIdentities: ownership?.semanticIdentities ?? 0,
      renderOwnedIdentities: ownership?.renderOwned ?? 0,
      authorityOwnedIdentities: ownership?.authorityOwned ?? 0,
      coverageFallbackOwnedIdentities: ownership?.coverageFallbackOwned ?? 0,
      preventedDuplicateAdmissions: ownership?.preventedDuplicateAdmissions ?? 0,
      ownerHandoffs: ownership?.ownerHandoffs ?? 0,
      authorityToCoverageTransitions: ownership?.authorityToCoverage ?? 0,
      coverageToAuthorityTransitions: ownership?.coverageToAuthority ?? 0,
      premium3dActive: this.osmNight !== undefined,
      osmNightActive: this.osmNight?.active ?? false,
      premiumMatchedIdentities: this.osmCoverage?.matchedIdentityCount ?? 0,
      premiumPendingRepresentations: representationCounts?.["premium-pending"] ?? 0,
      proceduralRecoveryRepresentations: representationCounts?.["procedural-recovery"] ?? 0,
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
      hydroRasterPainted: this.hydroSurface.stats?.painted ?? 0,
      hydroRasterEmpty: this.hydroSurface.stats?.empty ?? 0,
      hydroRasterFailed: this.hydroSurface.stats?.failed ?? 0,
      hydroRasterInFlight: this.hydroSurface.stats?.inFlight ?? 0,
      surfaceWaterTiles: this.hydrology.stats.surfaceWater?.loaded ?? 0
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.buildingWorld.destroy();
    this.hydrology.destroy();
    this.hydroSurface.destroy();
    this.regionalEvidence.destroy();
    this.roadSurface.destroy();
    this.lightResidency.destroy();
    if (!this.viewer.isDestroyed()) this.viewer.scene.primitives.remove(this.lightField);
    this.elevation.destroy();
    this.workers.destroy();
    this.osmNight?.destroy();
    this.osmCoverage?.destroy();
    this.attributionElement.remove();
  }

  private logResolvedResidency(): void {
    const pipeline = this.buildingWorld.telemetry?.pipeline;
    if (!pipeline) return;
    const roadStats = pipeline.roadStream;
    const buildingStats = pipeline.buildingStream;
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
        activeTileUrls: pipeline.activeRoadTileUrls
      },
      buildings: {
        expected: buildingStats.expectedTiles,
        resolved: buildingStats.resolvedTiles,
        missing: buildingStats.missingTiles,
        negativeCached: buildingStats.negativeCachedTiles,
        activeTileUrls: pipeline.activeBuildingTileUrls
      }
    });
  }
}
