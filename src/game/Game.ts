import * as THREE from "three";
import type { SpawnWorldResult } from "../world/semantic";
import { Cartographic } from "cesium";
import { Aircraft } from "../aircraft/Aircraft";
import type { FlightConfig, FlightInput } from "../aircraft/FlightDynamics";
import { StuntDetector } from "../aircraft/StuntDetector";
import { createScreenPoint, projectDirection } from "./ScreenProjection";
import { publishFlightPathMarker } from "./HudMarkerChannel";
import { ManeuverObserver, type ManeuverSource } from "../aircraft/ManeuverState";
import { ManeuverCameraDirector } from "./ManeuverCameraDirector";
import { gearLayoutFor, gearRestHeight } from "../aircraft/GearGeometry";
import { airframeFor } from "../aircraft/AeroModel";
import { getAircraftById } from "../data/aircraft";
import { HUD_UPDATE_INTERVAL } from "../utils/constants";
import { World } from "../world/World";
import { ecefToGeodetic, geodeticToECEF, type ECEFCoord } from "../world/GeoCoordinates";
import {
  altitudeAboveContact,
  computeAltitudeState,
  type AltitudeState
} from "../world/AltitudeAPI";
import { CloudLayer } from "../world/weather/CloudLayer";
import { RainSystem } from "../world/weather/RainSystem";
import { WeatherDirector } from "../world/weather/WeatherDirector";
import { RealWeatherProvider } from "../world/weather/RealWeatherProvider";
import { WeatherObservationField } from "../world/weather/WeatherObservationField";
import {
  AtmosphericFlowField,
  applyConvectiveFlowModifier,
  type TerrainFlowContext
} from "../world/weather/AtmosphericFlowField";
import { configuredNwpProvider } from "../world/weather/NwpProvider";
import { CloudObservationField } from "../world/weather/CloudObservationField";
import { CloudStateField, type CloudStateSample } from "../world/weather/CloudStateField";
import {
  deriveIcingEnvironment,
  type IcingEnvironmentState
} from "../world/weather/IcingEnvironmentState";
import { WakeVortexField } from "../aircraft/WakeVortexField";
import { getPlanetaryState } from "../world/PlanetaryState";
import {
  auditLiveEnvironmentRoute,
  PHASE_44_CERTIFICATION_ROUTE
} from "../world/live/LiveEnvironmentRouteQa";
import { CachedCloudObservationProvider } from "../world/weather/CachedCloudObservationProvider";
import { SatelliteProviderRegistry } from "../world/weather/SatelliteProviderRegistry";
import {
  SatelliteCloudAuthorityRouter,
  type CloudAuthoritySelection
} from "../world/weather/SatelliteCloudAuthorityRouter";
import { PlanetaryDebugController } from "../world/PlanetaryDebug";
import { nextImageryDebugMode } from "../cesium/PlanetImagery";
import {
  nextCivilizationDebugMode,
  type SemanticCivilizationTelemetry
} from "../cesium/SemanticCivilizationSystem";
import { deriveAtmosphericState, type AtmosphericState } from "../world/weather/AtmosphericState";
import { WEATHER_PRESETS } from "../world/weather/WeatherDirector";
import { ContrailSystem } from "../effects/ContrailSystem";
import { FireSystem } from "../effects/FireSystem";
import { AircraftGroundShadow } from "../effects/AircraftGroundShadow";
import { SonicBoomEffect } from "../effects/SonicBoomEffect";
import type { ExhaustDrive, ExhaustSystem, ExhaustTuning } from "../effects/ExhaustSystem";
import { getAtmosphericState } from "../world/AtmosphereModel";
import { AirportBuilder, airportFacilityLayout } from "../world/airport/AirportBuilder";
import {
  clearAirports,
  rebaseAirports,
  runwaySurfaceHeightAt,
  runwayGeometryFromThresholds,
  siteRunways,
  SEED_AIRPORTS,
  type AirportSite
} from "../world/airport/AirportRegistry";
import { planRunwayDeparture } from "../world/airport/RunwayDeparturePlanner";
import {
  catalogAirportToNav,
  countryDisplayName,
  loadAirportCatalog,
  nearestCatalogPlace,
  type AirportCatalogEntry,
  type CatalogRunway
} from "../data/AirportCatalog";
import { haversineDistance } from "../world/GeoCoordinates";
import { Atmosphere } from "./Atmosphere";
import { cesiumFogDensityForAltitude } from "./CustomFog";
import { AudioManager } from "./AudioManager";
import { CameraController } from "./CameraController";
import { FloatingOrigin, rebaseRenderPosition, renderFrameRotation } from "./FloatingOrigin";
import { GameLoop } from "./GameLoop";
import { InputManager } from "./InputManager";
import { PerformanceManager } from "./PerformanceManager";
import { concurrentGpuPressureMs, FrameBudgetGovernor } from "./AdaptiveQuality";
import { Renderer } from "./Renderer";
import { RenderPipeline } from "./RenderPipeline";
import { WebGlGpuTimer } from "./WebGlGpuTimer";
import {
  summarizePerformanceBenchmark,
  type PerformanceBenchmarkFrame,
  type PerformanceCpuStage
} from "./PerformanceBenchmark";
import type { FrameGovernorDebugOverride, FrameRateTarget } from "./AdaptiveQuality";
import {
  getWorldPerfIsolationAtBoot,
  isWorldPerfHarnessAvailable,
  type WorldPerfBenchmarkConfig
} from "./WorldPerfBenchmarkConfig";
import { SceneManager } from "./SceneManager";
import { HangarPresentation } from "./HangarPresentation";
import {
  effectiveControlLaw,
  useGameStore,
  type DevTelemetry,
  type GameSettings,
  type ZenTarget
} from "./store";
import { NavigationSystem } from "../ui/NavigationSystem";
import { ZenAutopilot } from "./ZenAutopilot";
import { TrainingDirector, type TrainingUpdate } from "./TrainingDirector";
import { OpenSkyTrafficProvider } from "../traffic/TrafficProvider";
import { TrafficSystem, type RunwayCorridor } from "../traffic/TrafficSystem";
import { TrafficLayer } from "../traffic/TrafficLayer";
import { TrafficAircraftLayer } from "../traffic/TrafficAircraftLayer";
import { TrafficMetadataResolver } from "../traffic/TrafficMetadataResolver";
import type { TrafficEntityView } from "../traffic/TrafficSystem";
import type { MiniMapTraffic } from "./store";
import { TELEPORT_PRESETS } from "./TeleportPresets";
import {
  createCesiumFlightViewer,
  setCesiumLocalTime,
  type CesiumFlightRuntime
} from "../cesium/CesiumFlightViewer";
import { CesiumCameraBridge } from "../cesium/CesiumCameraBridge";
import {
  resolveAirportElevations,
  type AirportElevationFix
} from "../cesium/CesiumRunwayElevations";
import type { RenderLocalCameraState } from "../cesium/CesiumCameraMath";
import {
  readCesiumFlightConfig,
  resolveDevelopmentSemanticManifestUrl
} from "../cesium/CesiumFlightConfig";
import {
  buildRegionalTerrainSnapshot,
  buildRegionalTerrainSnapshotFromElevations,
  greatCircleRoute,
  regionalTerrainSamplePoints,
  type MapPoint,
  type RegionalTerrainSnapshot
} from "../ui/RegionalTerrainMap";

/**
 * Zen Flight & Planetary Engine.
 */
/** How far ahead of the aircraft terrain is prefetched, in seconds. */
const PREFETCH_SECONDS = 75;
/**
 * Samples along the predicted flight path. The corridor is a polyline, not a
 * single point: at Mach 1.5 the 75 s horizon is ~38 km away, and streaming only
 * its endpoint leaves the ground between here and there unrefined.
 */
const CORRIDOR_SAMPLES = 10;
/** Sparse Earth-fixed samples along a known Zen route. */
const ZEN_ROUTE_SAMPLES = 24;
/** Only keep the next route section hot; retaining the whole world route wastes cache. */
const ZEN_CORRIDOR_AHEAD = 8;
/** Surface sampling is deliberately sparse and asynchronous so it cannot stall a frame. */
const SURFACE_PREWARM_INTERVAL = 3.5;
/** Startup must always reach playable controls even when a provider stalls. */
const CESIUM_BOOT_TIMEOUT_MS = 5_000;
const TERRAIN_BOOT_TIMEOUT_MS = 2_500;
const AIRPORT_SURVEY_TIMEOUT_MS = 1_800;
const AIRPORT_DRAWABLE_TIMEOUT_MS = 3_000;

/**
 * DEV-only certification corridor. The bends are intentional: a single EGLL →
 * Channel geodesic misses both central/east London and the dense Thames
 * transition that prompted this benchmark.
 */
const PERFORMANCE_FLIGHT_ROUTES = {
  "egll-channel": [
    { latitude: 51.4775, longitude: -0.4614 },
    { latitude: 51.5074, longitude: -0.1278 },
    { latitude: 51.507, longitude: 0.1 },
    { latitude: 51.455, longitude: 0.62 },
    { latitude: 51.23, longitude: 1.08 },
    { latitude: 51.08, longitude: 1.43 },
    { latitude: 50.91, longitude: 1.62 }
  ]
} as const;

type PerformanceFlightRoute = keyof typeof PERFORMANCE_FLIGHT_ROUTES;

interface DebugPerformanceFlight {
  route: PerformanceFlightRoute;
  points: MapPoint[];
  cumulativeMeters: number[];
  totalMeters: number;
  distanceMeters: number;
  speedMetersPerSecond: number;
  altitudeMeters: number;
}

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, milliseconds));

/** Schedule cache warming only when the main thread has breathing room. */
const waitForStreamingIdle = (): Promise<void> =>
  new Promise((resolve) => {
    window.requestIdleCallback(() => resolve(), { timeout: 650 });
  });

async function withTimeout(task: Promise<void>, milliseconds: number): Promise<void> {
  await Promise.race([task, wait(milliseconds)]);
}

/**
 * Like `withTimeout`, but keeps the task's value. A slow terrain survey must
 * not hold the loading screen open indefinitely; falling back leaves the
 * catalogue elevations in play rather than stalling the teleport.
 */
async function withResult<T>(task: Promise<T>, milliseconds: number, fallback: T): Promise<T> {
  return Promise.race([task.catch(() => fallback), wait(milliseconds).then(() => fallback)]);
}

function airportEngineeringClass(airport: AirportCatalogEntry): "large" | "medium" | "small" {
  const longest = airport.runways.reduce((value, runway) => Math.max(value, runway.lengthM), 0);
  // Source labels are broad (Lukla is tagged medium). Physical runway length
  // and runway count give the procedural builder the scale a pilot perceives.
  if (longest < 1_000 || airport.type === "small_airport") return "small";
  if (airport.type === "large_airport" && (longest >= 2_200 || airport.runways.length >= 2))
    return "large";
  return "medium";
}

/** A geodetic point that can safely be measured against the catalogue. */
export function isSearchableGeodetic(point: { latitude: number; longitude: number }): boolean {
  return (
    Number.isFinite(point.latitude) &&
    Number.isFinite(point.longitude) &&
    Math.abs(point.latitude) <= 90 &&
    Math.abs(point.longitude) <= 180
  );
}

/**
 * Nearest catalog airport to a point, or null if none is within `maxMeters`.
 * Entries without runway records are skipped — they cannot drive geometry.
 *
 * A point that is not a real position returns null rather than a "nearest"
 * airport. A NaN or out-of-range coordinate compares false against every
 * distance, so the search would otherwise return whatever entry happened to be
 * examined first — which is how a wreck with a corrupt transform could relocate
 * the player to an unrelated airfield on another continent. Callers already
 * treat null as "stay at the active field".
 */
function nearestCatalogAirport(
  airports: readonly AirportCatalogEntry[],
  reference: { latitude: number; longitude: number },
  maxMeters: number
): AirportCatalogEntry | null {
  if (!isSearchableGeodetic(reference)) return null;
  let best: AirportCatalogEntry | null = null;
  let bestDistance = maxMeters;
  for (const airport of airports) {
    if (!airport.runways?.length) continue;
    const metres = haversineDistance(
      { latitude: reference.latitude, longitude: reference.longitude, altitude: 0 },
      { latitude: airport.latitude, longitude: airport.longitude, altitude: 0 }
    );
    if (metres < bestDistance) {
      bestDistance = metres;
      best = airport;
    }
  }
  return best;
}

/** How long the wreck burns before the player is put back on a threshold. */
const CRASH_RESPAWN_SECONDS = 3;

/**
 * Bounds on a believable terrain elevation, metres relative to the ellipsoid.
 *
 * The lowest dry land on Earth is the Dead Sea shore at about −430 m and the
 * highest is Everest at 8849 m, and the geoid never sits more than ~110 m from
 * the ellipsoid. Anything outside this band is not terrain — it is a bad sample.
 *
 * `globe.getHeight()` answers from whichever tile happens to be resident, and
 * while a field's tiles are still streaming it will happily return tens of
 * kilometres. That value was fed straight into the flight model as the ground:
 * measured in flight it put the surface 47 km below an aircraft at 559 m, which
 * silently disables the undercarriage and ground effect, and would fire the
 * crash check the moment a sample came back on the other side.
 */
const MIN_TERRAIN_ELEVATION = -600;
const MAX_TERRAIN_ELEVATION = 9200;

function isPlausibleElevation(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isFinite(value) &&
    value >= MIN_TERRAIN_ELEVATION &&
    value <= MAX_TERRAIN_ELEVATION
  );
}

/** Climbing away above this height above ground, the gear comes up on its own. */
const GEAR_RETRACT_AGL = 75;
/** Descending below this height above ground, it comes back down for the flare. */
const GEAR_EXTEND_AGL = 450;
/** How long the automatic gear stands down after the pilot works the lever. */
const GEAR_MANUAL_OVERRIDE_SECONDS = 12;
/** Blips the minimap will show at once. Beyond this it stops being readable. */
const MINIMAP_TRAFFIC_LIMIT = 8;
/** Within this of the active field, respawn there rather than re-installing one. */
const CRASH_LOCAL_AIRPORT_METERS = 60_000;
/** How far to look for a diversion field when the wreck is far from anywhere. */
const CRASH_DIVERSION_SEARCH_METERS = 400_000;

/** Runway footprint: fully flat inside this, natural terrain beyond the blend. */
const AIRFIELD_FLAT_RADIUS_M = 2000;
const AIRFIELD_BLEND_RADIUS_M = 3600;
const SONIC_REARM_MACH = 0.94;
const SHOCKWAVE_COOLDOWN_SECONDS = 1.4;
export class Game {
  private readonly sceneManager = new SceneManager();
  private readonly renderer: Renderer;
  private readonly atmosphere: Atmosphere;
  private readonly pipeline: RenderPipeline;
  private readonly cameraController: CameraController;
  private readonly input: InputManager;
  private readonly audio: AudioManager;
  private readonly performance = new PerformanceManager();
  private readonly frameGovernor: FrameBudgetGovernor;
  private readonly threeGpuTimer?: WebGlGpuTimer;
  private cesiumGpuTimer?: WebGlGpuTimer;
  private frameCpuEmaMs = 0;
  private cesiumCpuEmaMs = 0;
  private threeCpuEmaMs = 0;
  private benchmarkVisibilityListener?: () => void;

  private benchmarkCapture?: {
    benchmark: string;
    quality: GameSettings["quality"];
    target: FrameRateTarget;
    warmupSecondsRemaining: number;
    sampleSecondsRemaining: number;
    frames: PerformanceBenchmarkFrame[];
    civilizationSnapshot?: SemanticCivilizationTelemetry;
    civilizationSnapshotCaptured: boolean;
    settledQueueSeconds: number;
    requireSettledQueues: boolean;
    completeAtRouteEnd: boolean;
    resolvedConfig?: WorldPerfBenchmarkConfig;
    /** Cumulative counters at the exact warmup/sample boundary. */
    churnBaseline: Record<string, number>;
    /** Route stays at its exact requested start until warmup has completed. */
    routeReleased: boolean;
    longTasks: Array<{ startTime: number; duration: number }>;
    longTaskObserver?: PerformanceObserver;
    sampleStartedAtMs?: number;
    /**
     * A completed callback whose display interval is supplied by the next rAF.
     * The first callback after arming and the last callback after completion are
     * deliberately unmatched and therefore never enter the sample.
     */
    pendingFrame?: {
      frame: PerformanceBenchmarkFrame;
      routeComplete: boolean;
    };
  };
  private readonly origin = new FloatingOrigin();
  private readonly navSystem = new NavigationSystem();
  private readonly zenAutopilot = new ZenAutopilot();
  private readonly trainingDirector = new TrainingDirector();
  /** Last published training snapshot key, to avoid per-frame store churn. */
  private trainingPublishedKey = "";
  private readonly world: World;
  private readonly weather = new WeatherDirector("fair");
  private readonly realWeather = new RealWeatherProvider();
  private readonly planetaryState = getPlanetaryState();
  private readonly weatherObservations: WeatherObservationField;
  private readonly atmosphericFlow: AtmosphericFlowField;
  private readonly nwpProvider = configuredNwpProvider();
  private readonly cloudObservations: CloudObservationField;
  private readonly cloudObservationProvider = new CachedCloudObservationProvider(
    undefined,
    this.planetaryState.liveEnvironment
  );
  private readonly cloudAuthorityRouter = new SatelliteCloudAuthorityRouter(
    this.planetaryState.liveEnvironment
  );
  private cloudAuthoritySelection: CloudAuthoritySelection;
  private readonly satelliteProviders = SatelliteProviderRegistry.defaults();
  private readonly planetaryDebug = new PlanetaryDebugController();
  private readonly cloudStateField: CloudStateField;
  private cloudState: CloudStateSample;
  private readonly clouds: CloudLayer;
  private readonly rain = new RainSystem();
  private readonly contrails = new ContrailSystem();
  private readonly wakeVortices = new WakeVortexField();
  private readonly aeroWind = new THREE.Vector3();
  private readonly wakeFlow = new THREE.Vector3();
  private wakeEncounterStrength = 0;
  private readonly trafficWakePosition = new THREE.Vector3();
  private readonly trafficWakeOrientation = new THREE.Quaternion();
  private readonly trafficWakeEuler = new THREE.Euler(0, 0, 0, "YXZ");
  private icingEnvironment: IcingEnvironmentState = deriveIcingEnvironment({
    temperatureKelvin: 288.15,
    relativeHumidity: 0.5,
    precipitation: 0,
    insideCloud: false
  });
  /** Live real-world air traffic: provider-fed entities and their fleet mesh. */
  private readonly traffic = new TrafficSystem(new OpenSkyTrafficProvider(), {
    // Real fields, so phase classification reasons about actual proximity
    // rather than degrading to the non-terminal labels. Note this supplies
    // *geometry* only: no route is claimed anywhere from it, because a state
    // vector does not carry one. See `TrafficRouteIntent`.
    airports: SEED_AIRPORTS.map((site) => ({
      icao: site.icao,
      latitudeDeg: site.geodetic.latitude,
      longitudeDeg: site.geodetic.longitude,
      elevationMeters: site.geodetic.altitude
    }))
  });
  private readonly trafficLayer = new TrafficLayer();
  /**
   * Registry lookups for live traffic.
   *
   * No public registry is wired in by default: without one every aircraft
   * resolves to the private jet, which is a sane, quiet fallback rather than a
   * broken one. Supplying a real lookup here is all that is needed to get
   * Boeings and Airbuses appearing correctly.
   */
  private readonly trafficMetadata = new TrafficMetadataResolver(async () => null);
  private readonly trafficAircraft = new TrafficAircraftLayer(this.trafficMetadata);
  /** Aircraft too far away to be worth a model; drawn by the instanced layer. */
  private readonly distantTraffic: TrafficEntityView[] = [];
  private readonly trafficViews: TrafficEntityView[] = [];
  private readonly fire = new FireSystem();
  private readonly groundShadow = new AircraftGroundShadow();
  private readonly sonicBoom = new SonicBoomEffect();
  private readonly stunts = new StuntDetector();
  /**
   * The single derived reading of what the aircraft is doing.
   *
   * Built once per frame from the authoritative flight state and control-law
   * telemetry, then handed to the detector, the camera director and the
   * telemetry panel. None of them looks at the keyboard, which is what makes a
   * key combination incapable of selecting a manoeuvre, a shot or a score.
   */
  private readonly maneuverObserver = new ManeuverObserver();
  private readonly maneuverCamera = new ManeuverCameraDirector();
  /** Scratch for the camera's velocity-direction feed; no per-frame allocation. */
  private readonly velocityDirection = new THREE.Vector3();
  /** Where the velocity vector lands on screen, for the flight path marker. */
  private readonly flightPathPoint = createScreenPoint();
  /**
   * Measured rotation of the ground track, rad/s, lightly smoothed.
   *
   * The other half of the steering telemetry pair: `steeringDemand` is what A/D
   * asked the flight path to do, and this is what the flight path actually did.
   */
  private trackRate = 0;
  private lastTrackHeading: number | null = null;
  /**
   * Reused HUD fragment, so the periodic publish allocates one small object.
   *
   * Position and visibility are deliberately *not* here any more — they moved
   * to `HudMarkerChannel`, which drives them every rendered frame. What is left
   * is the divergence angle, which is a number on a caption and is perfectly
   * well served at HUD rate.
   */
  private readonly hudFlightPath = {
    fpmDivergence: 0
  };
  /** Viewport in CSS pixels, cached by `onResize`; see `publishFlightPathMarker`. */
  private hudViewportWidth = 1;
  private hudViewportHeight = 1;
  private supersonicLatched = false;
  private shockwaveCooldown = 0;
  private airport: AirportBuilder;
  /** Invalidates async airfield settling when the player chooses another airport. */
  private airfieldGeneration = 0;
  /** Freezes aircraft integration while a destination is assembled off-screen. */
  private airportTransitioning = false;
  private readonly player: Aircraft;

  private readonly hangar: HangarPresentation;

  /** Nozzles, plume, shock cells, heat haze and soot — owned by the aircraft. */
  private get exhaust(): ExhaustSystem {
    return this.player.exhaust;
  }
  private readonly loop: GameLoop;
  /** Seconds since the aircraft was wrecked, for the auto-respawn prompt. */
  private crashTimer = 0;
  /** Counts down after a manual gear selection, suppressing the automation. */
  private gearOverrideTimer = 0;
  private crashHandled = false;
  /** Guards the respawn against re-entry while an airport install is in flight. */
  private respawning = false;
  /** Number of floating-origin rebases so far, for the debug overlay. */
  private rebaseCount = 0;
  /** Development visual-capture mode: stream/render without integrating flight. */
  private debugFrozen = false;
  private debugAfterburnerPreview = false;
  private readonly worldPerformanceIsolation = getWorldPerfIsolationAtBoot();
  /** System-ceiling controls that retain only the Cesium scheduler/camera path. */
  private readonly systemCesiumFloor = [
    "system-base-cesium",
    "system-minimal-cesium"
  ].includes(this.worldPerformanceIsolation);
  /** Deterministic pose driver used only by config-driven DEV certification. */
  private debugPerformanceFlight?: DebugPerformanceFlight;
  /** Drops the first rAF interval after a hidden-page pause. */
  private benchmarkVisibilityInterrupted = document.visibilityState !== "visible";

  private readonly onBenchmarkVisibilityChange = (): void => {
    if (document.visibilityState === "visible") return;
    this.benchmarkVisibilityInterrupted = true;
    // The next rAF interval straddles hidden time and cannot be attributed to
    // the completed callback. Keep the callback boundary honest by dropping it.
    if (this.benchmarkCapture) this.benchmarkCapture.pendingFrame = undefined;
  };

  private settings: GameSettings;
  private unsubscribe: (() => void) | null = null;
  private hudTimer = 0;
  private spawnPoint = new THREE.Vector3();
  private zenTarget: ZenTarget | null = null;
  private zenRouteStart = { latitude: 40.6413, longitude: -73.7781 };
  private zenApproachPrepared = false;
  private zenApproachPreparing = false;
  private zenLastPhase = "idle";
  /** Heading of the runway the aircraft was last seated on, degrees. */
  private departureHeadingDeg: number | undefined;
  private zenProgress = 0;
  private zenMessage = "";
  /** Great-circle route retained in Earth-fixed space, unaffected by rebasing. */
  private zenRoutePoints: MapPoint[] = [];
  private zenRouteECEF: ECEFCoord[] = [];
  /** Cancels an older asynchronous route warm-up when a new route is selected. */
  private surfacePrewarmGeneration = 0;
  private surfacePrewarmTimer = 0;
  private surfacePrewarmPending = false;
  private catalogAirports: readonly AirportCatalogEntry[] = [];
  private locationLabel = "New York, United States";
  private locationAnchor = { latitude: Number.NaN, longitude: Number.NaN };
  private weatherAnchor = { latitude: Number.NaN, longitude: Number.NaN };
  private weatherRefreshTimer = 0;
  private terrainFlowRefreshTimer = 0;
  private terrainFlowContext: TerrainFlowContext = {
    terrainElevationMeters: 0,
    slopeEast: 0,
    slopeNorth: 0,
    roughness: 0.18,
    distanceToCoastMeters: 100_000,
    urbanFraction: 0
  };
  /** Deterministic visual-capture weather; never enabled by production UI. */
  private debugWeatherLocked = false;
  private regionalMapTimer = 0;
  private regionalMapPending = false;
  private regionalMapAnchor = { latitude: Number.NaN, longitude: Number.NaN };
  private regionalMap: RegionalTerrainSnapshot = {
    contours: [],
    radiusMeters: 32_000,
    minElevation: 0,
    maxElevation: 0
  };

  /** Cesium globe: terrain, imagery and OSM buildings. Null until it loads. */
  private cesium: CesiumFlightRuntime | null = null;
  private cesiumBridge: CesiumCameraBridge | null = null;
  /** Stable host retained for world-only renderer swaps from the menu. */
  private readonly cesiumHost?: HTMLElement;
  /** Invalidates a slower viewer when the source is changed again. */
  private worldSourceGeneration = 0;
  /** Launch preparation waits for an in-progress source change. */
  private worldSourceReady: Promise<void> = Promise.resolve();
  /** Catalogue record currently represented by the active procedural airport. */
  private activeCatalogAirport: AirportCatalogEntry | null = null;
  /** Set on dispose so a late viewer promise tears itself down. */
  private disposed = false;
  /** Reject a viewer that arrives after startup has already selected fallback. */
  private acceptCesiumRuntime = true;
  /** Render the final runway view under the opaque React launch transition. */
  private launchPreparing = false;
  private launchPreparation: Promise<void> | null = null;
  /** Last minute-of-day pushed to Cesium's clock, to avoid per-frame Date churn. */
  private cesiumClockMinute = -1;
  /** Whether Cesium owns rendering; false only in the offline/procedural mode. */
  private readonly usesCesium: boolean;
  /** Resolves once the world, airport and aircraft are all in their final state. */
  readonly ready: Promise<void>;
  /** Resolves after the final hangar, Raptor and Connor are present. */
  readonly menuReady: Promise<void>;
  /**
   * Metres to add to a rendered height to express it above mean sea level.
   *
   * Geometry, terrain and the aircraft all live in Cesium's ellipsoidal datum,
   * because that is the surface actually drawn — mixing in MSL is what left the
   * jet hovering over Lukla. Altimeters, however, read MSL, and the two differ
   * by the local geoid undulation: roughly 33 m at JFK, 45 m in the Khumbu.
   *
   * The catalogue already publishes each field's MSL elevation, so the
   * separation falls out of comparing it against the sampled ellipsoidal height
   * at the same point. It is a local constant — the geoid varies over hundreds
   * of kilometres, not over a single flight's airfield — so it is captured per
   * airport and applied only where a human reads the number.
   */
  private geoidSeparation = 0;

  // Scratch objects reused every frame.
  private readonly wind = new THREE.Vector3();
  private readonly sunDirection = new THREE.Vector3();
  /** Reused engine-state block; the exhaust runs every frame. */
  private readonly exhaustDrive: ExhaustDrive = {
    throttle: 0,
    afterburner: 0,
    mach: 0,
    densityRatio: 1,
    nozzlePitch: 0,
    velocity: new THREE.Vector3(),
    wind: new THREE.Vector3(),
    daylight: 1,
    shutdown: false
  };
  private readonly scratchFocus = new THREE.Vector3();
  private readonly horizonColor = new THREE.Color();
  /**
   * The canonical atmosphere for this frame. See `AtmosphericState`.
   *
   * Refreshed in the render update before any consumer reads it; seeded here so
   * a consumer that runs before the first refresh gets a coherent calm sky
   * rather than undefined.
   */
  private atmosphericState: AtmosphericState = deriveAtmosphericState({
    weather: WEATHER_PRESETS[0],
    sunDirection: new THREE.Vector3(0, 1, 0),
    sunColor: new THREE.Color(0xffffff),
    dayFactor: 1,
    altitudeAGL: 0,
    altitudeMSL: 0,
    terrainElevationMSL: 0
  });
  private readonly rebaseRotation = new THREE.Quaternion();
  private readonly rebasePoint = new THREE.Vector3();
  private readonly performanceFlightAhead = new THREE.Vector3();
  private readonly performanceFlightForward = new THREE.Vector3();
  private readonly performanceFlightOrientation = new THREE.Quaternion();
  private readonly performanceFlightOrientationDelta = new THREE.Quaternion();
  private readonly cesiumForward = new THREE.Vector3();
  private readonly cesiumUp = new THREE.Vector3();
  private readonly cesiumPose: RenderLocalCameraState = {
    position: { x: 0, y: 0, z: 0 },
    forward: { x: 0, y: 0, z: -1 },
    up: { x: 0, y: 1, z: 0 },
    fovYRadians: 0,
    aspect: 1
  };

  constructor(canvas: HTMLCanvasElement, cesiumHost?: HTMLElement) {
    const state = useGameStore.getState();
    this.settings = state.settings;
    this.weatherObservations = this.planetaryState.weatherObservations;
    this.atmosphericFlow = this.planetaryState.atmosphericFlow;
    this.cloudObservations = this.planetaryState.cloudObservations;
    this.cloudStateField = this.planetaryState.cloudState;
    this.cloudAuthoritySelection = this.cloudAuthorityRouter.telemetry;
    this.cloudState = this.cloudStateField.sample(WEATHER_PRESETS[0], null);
    this.frameGovernor = new FrameBudgetGovernor({
      quality: this.settings.quality,
      target: this.settings.frameRateTarget ?? "auto"
    });
    this.cesiumHost = cesiumHost;
    this.usesCesium = cesiumHost !== undefined;
    this.clouds = new CloudLayer(this.settings.quality);

    this.input = new InputManager(canvas);
    this.renderer = new Renderer(canvas, this.settings);
    const threeContext = this.renderer.renderer.getContext();
    if ("beginQuery" in threeContext) {
      this.threeGpuTimer = new WebGlGpuTimer(threeContext as WebGL2RenderingContext);
    }
    this.atmosphere = new Atmosphere(this.renderer.renderer, this.sceneManager.scene);
    this.pipeline = new RenderPipeline(this.renderer.renderer, this.settings.quality);
    this.cameraController = new CameraController(this.sceneManager.camera);
    this.audio = new AudioManager(this.settings);
    this.world = new World(this.sceneManager.scene, this.settings.quality, this.origin);
    if (isWorldPerfHarnessAvailable()) {
      (window as unknown as Record<string, unknown>).__JL_PLANETARY__ = {
        state: this.planetaryState,
        debug: this.planetaryDebug,
        telemetry: () => ({
          world: this.world.planetaryTelemetry,
          liveEnvironment: this.planetaryState.liveEnvironment.telemetry,
          weatherObservations: this.weatherObservations.count,
          cloudObservations: this.cloudObservations.count,
          cloudCache: this.cloudObservationProvider.telemetry,
          cloudAuthority: this.cloudAuthoritySelection,
          observer: { ...this.origin.currentObserverGeodetic },
          // Spawn-gate evidence: which coordinates were warmed and what the
          // availability service answered there.
          spawnWorld: this.spawnWorldResult,
          liveRouteQa: () => {
            const index = this.planetaryState.liveEnvironment.index;
            return index ? auditLiveEnvironmentRoute(index) : null;
          },
          runLongRouteQa: (dwellMilliseconds = 500) =>
            this.runLiveEnvironmentRouteQa(dwellMilliseconds),
          cloudState: this.cloudState,
          flow: this.atmosphericState.flowSource,
          icing: this.icingEnvironment,
          wakeVortices: this.wakeVortices.activeCount,
          satelliteProvider: this.cloudAuthoritySelection.sources[0]?.satellite ?? "none",
          debugMode: this.planetaryDebug.mode
        })
      };
    }
    this.weather.onLightning = (power) => this.atmosphere.strikeLightning(power);

    // A rebase moves the render origin. Every render-local entity must shift
    // by the same delta or they would silently teleport relative to each other.
    // The aircraft included — this is what makes the rebase imperceptible.
    this.origin.onRebase((_delta, oldOrigin, newOrigin) => {
      const frameRotation = renderFrameRotation(oldOrigin, newOrigin, this.rebaseRotation);

      rebaseRenderPosition(this.player.state.position, oldOrigin, newOrigin, this.rebasePoint);
      this.player.rebaseFrame(this.rebasePoint, frameRotation);

      rebaseRenderPosition(
        this.sceneManager.camera.position,
        oldOrigin,
        newOrigin,
        this.rebasePoint
      );
      this.sceneManager.camera.position.copy(this.rebasePoint);
      this.sceneManager.camera.quaternion.premultiply(frameRotation).normalize();
      this.cameraController.rebase(oldOrigin, newOrigin);

      rebaseRenderPosition(this.airport.group.position, oldOrigin, newOrigin, this.rebasePoint);
      this.airport.group.position.copy(this.rebasePoint);
      this.airport.group.quaternion.premultiply(frameRotation).normalize();
      rebaseAirports(oldOrigin, newOrigin);
      this.contrails.rebase(oldOrigin, newOrigin);
      this.exhaust.rebase(oldOrigin, newOrigin);
      this.sonicBoom.rebase(oldOrigin, newOrigin);
      this.rebaseCount += 1;
    });

    this.world.setSeed(this.settings.worldSeed);

    // The airfield must be registered *before* the world builds, because the
    // height field flattens terrain around it and the chunk meshes bake their
    // vertices from that height field once.
    clearAirports();
    this.airport = new AirportBuilder(this.chooseAirportSite(), !this.usesCesium);

    this.sceneManager.scene.add(this.world.build());
    this.sceneManager.scene.add(this.world.overlayGroup);
    // Fill the terrain ring before the first frame rather than streaming it in.
    this.world.primeAround(this.airport.site.x, this.airport.site.z);
    this.sceneManager.scene.add(this.airport.group);
    this.sceneManager.scene.add(this.clouds.mesh);
    this.sceneManager.scene.add(this.rain.mesh);
    this.sceneManager.scene.add(this.contrails.group);
    this.sceneManager.scene.add(this.trafficLayer.group);
    this.sceneManager.scene.add(this.trafficAircraft.group);
    if (this.worldPerformanceIsolation === "system-no-civilization-visuals") {
      // S2 retains traffic authority/update work but withholds both Three
      // presentation tiers.
      this.trafficLayer.group.visible = false;
      this.trafficAircraft.group.visible = false;
    }
    // Grounded traffic is seated on the rendered terrain rather than on the
    // altitude the feed reports — which for an aircraft on the ground is
    // normally no altitude at all. See TrafficAircraftLayer.altitudeFor.
    this.trafficAircraft.setGroundSampler((latitude, longitude) =>
      this.world.groundElevationAt(latitude, longitude)
    );
    this.sceneManager.scene.add(this.sonicBoom.group);
    this.sceneManager.scene.add(this.fire.points);

    this.spawnPoint = this.findSpawn();
    this.player = new Aircraft(
      getAircraftById("f-22-raptor"),
      this.spawnPoint,
      Math.PI,
      this.settings.quality
    );
    // Launch according to user's setting preference (runway takeoff vs airborne cruise).
    this.launchFlight();
    this.sceneManager.scene.add(this.player.group);
    // Soot belongs to the world, not to the aeroplane: once emitted it has to
    // be left behind rather than dragged round the sky by the airframe.
    this.sceneManager.scene.add(this.exhaust.smokeGroup);
    this.sceneManager.scene.add(this.groundShadow.mesh);
    this.hangar = new HangarPresentation(this.player, this.renderer.renderer);
    this.hangar.setActive(state.phase === "menu");
    this.menuReady = this.hangar.ready;

    this.atmosphere.timeOfDay = this.settings.timeOfDay;
    this.atmosphere.cycleEnabled = this.settings.dayCycle;
    this.applyWeatherChoice();

    void loadAirportCatalog()
      .then((catalog) => {
        this.catalogAirports = catalog.airports;
      })
      .catch(() => undefined);

    this.pipeline.attach(this.sceneManager.scene, this.sceneManager.camera);
    this.loop = new GameLoop(this.update);

    this.unsubscribe = useGameStore.subscribe((next, previous) => {
      if (next.settings !== previous.settings) {
        this.applySettings(next.settings, previous.settings);
      }
      if (next.phase === "flying" && previous.phase === "menu") {
        this.hangar.setActive(false);
        if (!this.launchPreparing) this.launchFlight();
        this.launchPreparing = false;
        this.launchPreparation = null;
      } else if (next.phase === "menu" && previous.phase === "flying") {
        this.input.releasePointer();
        this.audio.enterMenu();
        this.launchPreparing = false;
        this.launchPreparation = null;
        this.hangar.setActive(true);
      }
      if (next.airportCommand?.nonce !== previous.airportCommand?.nonce && next.airportCommand) {
        if (next.airportCommand.kind === "destination") {
          this.navSystem.setDestination(catalogAirportToNav(next.airportCommand.airport));
        } else {
          void this.teleportToAirport(next.airportCommand.airport);
        }
      }
      if (next.zenCommand?.nonce !== previous.zenCommand?.nonce && next.zenCommand) {
        // Zen and training both command the stick; only one may be active.
        if (next.training.active) useGameStore.getState().stopTraining();
        this.beginZenFlight(next.zenCommand.target);
      }
      if (previous.zenFlight.active && !next.zenFlight.active) {
        this.zenAutopilot.stop();
        this.zenTarget = null;
        this.surfacePrewarmGeneration += 1;
        this.zenRoutePoints = [];
        this.zenRouteECEF = [];
        // Leaving Zen used to drop the player wherever the autopilot had flown
        // to — mid-route, inverted, or parked at a distant airport — so manual
        // flight began tangled up in the Zen state. Re-launch fresh on the
        // runway instead: a clean, fully reset takeoff, no mingling between the
        // two modes. launchRunway() respawns the aircraft, clears held input and
        // snaps the camera.
        this.launchRunway();
      }
      if (next.trainingCommand?.nonce !== previous.trainingCommand?.nonce && next.trainingCommand) {
        if (next.zenFlight.active) useGameStore.getState().stopZenFlight();
        this.trainingDirector.begin(next.trainingCommand.lesson);
        this.trainingPublishedKey = "";
      }
      if (previous.training.active && !next.training.active) {
        this.trainingDirector.stop();
      }
    });

    window.addEventListener("resize", this.onResize);
    window.addEventListener("jla-exhaust-tuning", this.onExhaustTuning as EventListener);
    window.addEventListener("jla-imagery-debug", this.onImageryDebug as EventListener);
    window.addEventListener("jla-civilization-debug", this.onCivilizationDebug as EventListener);
    window.addEventListener("jla-benchmark-start", this.onBenchmarkStart as EventListener);
    window.addEventListener("jla-governor-debug", this.onGovernorDebug as EventListener);
    document.addEventListener("visibilitychange", this.onBenchmarkVisibilityChange);
    this.onResize();

    const bootReady = this.boot(cesiumHost);
    this.worldSourceReady = bootReady;
    this.ready = Promise.all([bootReady, this.menuReady, this.player.visualReady]).then(() => {
      if (useGameStore.getState().phase === "menu") this.hangar.restageAircraft();
    });
  }

  /**
   * Bring the world up in dependency order and only then report readiness.
   *
   * Every step here used to run detached, so the menu was interactive while the
   * world was still assembling behind it. The player watched a provisional
   * runway get built, replaced by real terrain, replaced again by the catalogue
   * airport — and pressing Take Off midway seated the aeroplane on whichever
   * airfield happened to exist at that instant, which is why departure could
   * begin somewhere other than where the camera was pointing.
   *
   * Awaiting the chain fixes that by construction: nothing is shown until the
   * airport the player will roll down is the one already installed. Each step
   * is individually fault-tolerant, because a failure anywhere still has to
   * leave a flyable world rather than a permanent loading screen.
   */
  private async boot(cesiumHost?: HTMLElement): Promise<void> {
    // The globe first: it defines the render datum every later step measures
    // against, and `adoptHomeAirport` can only survey thresholds once it exists.
    if (cesiumHost) {
      const bootTimeout =
        import.meta.env.DEV && new URLSearchParams(window.location.search).get("liveQa") === "1"
          ? 30_000
          : CESIUM_BOOT_TIMEOUT_MS;
      const cesiumSettled = await withResult(
        this.initCesium(cesiumHost).then(() => true),
        bootTimeout,
        false
      );
      if (!cesiumSettled) {
        // The timeout bounds how long boot *waits*, not whether the globe is
        // allowed to exist. Rejecting the runtime here stranded the session in
        // the procedural world: the in-flight initCesium kept running, then
        // destroyed its own viewer on arrival because acceptCesiumRuntime had
        // been cleared, and only a manual world-source switch (which sets the
        // flag back to true) could recover it. A cold viewer routinely needs
        // longer than this budget, so adopt it whenever it lands; the
        // generation check still discards genuinely superseded attempts.
        useGameStore.getState().setWorldSourceStatus({
          requested: this.settings.worldSource,
          active: "cesium-standard",
          state: "loading",
          detail: "Online world still preparing · procedural flight world is ready"
        });
      }
    }

    // Sequenced, not raced: settling re-registers a circular footprint, so the
    // real airport has to be installed after it or it gets overwritten.
    await this.settleOnRealTerrain().catch(() => undefined);
    await this.adoptHomeAirport().catch(() => undefined);

    // Airport terminals and runway-side models are part of launch readiness;
    // never reveal the flight while they can still pop into the scene.
    await this.airport.ready.catch(() => undefined);

    // Hold until the destination terrain pyramid is actually drawable, so the
    // first frame the player sees is the world they will fly, not a blur.
    await this.waitForAirportWorldReady(this.airfieldGeneration).catch(() => undefined);

    // Seat the aeroplane on the runway that finally exists.
    this.launchFlight();
    this.cameraController.snapTo(this.player);

    // Only now is there an authoritative answer to "where does this flight
    // begin", so only now can the semantic near-field be warmed. See
    // `warmSpawnSemanticWorld` for why the order matters.
    await this.warmSpawnSemanticWorld();
    const liveState = useGameStore.getState();
    if (liveState.zenFlight.active && liveState.zenCommand) {
      this.beginZenFlight(liveState.zenCommand.target);
    }
  }

  /**
   * Bounded semantic near-field warm for the point the aircraft actually spawns
   * at. Never route-wide.
   *
   * Must run *after* the aeroplane has been seated, and that ordering is the
   * whole subtlety. The floating origin is constructed over JFK and the observer
   * only converges on the airframe once flight frames are running, so warming
   * before `launchFlight`/`installAirport` asked the availability service about
   * New York — which is genuinely outside the compiled corridor — and then
   * reported the certified London world `degraded`. The seated aircraft
   * transform is the only authoritative answer to where the flight begins.
   *
   * Deliberately airport-agnostic: no departure field is named here, so this
   * holds for any airport the player picks, not just the certified corridor.
   */
  private async warmSpawnSemanticWorld(): Promise<void> {
    const cesium = this.cesium;
    if (!cesium) return;
    const spawn = this.origin.renderLocalToGeodetic(this.player.position);
    try {
      const result = await cesium.warmSemanticSpawn(spawn.latitude, spawn.longitude);
      if (!result) return;
      this.spawnWorldResult = result;
      if (import.meta.env.DEV) {
        console.info(
          `[world] spawn near-field ${result.outcome} at ` +
            `${result.latitude.toFixed(4)}, ${result.longitude.toFixed(4)}: ` +
            `${result.ready}/${result.requested} READY in ${result.elapsedMs}ms` +
            `${result.reason ? ` (${result.reason})` : ""}`
        );
      }
    } catch {
      // Spawn must never fail because the world service did.
    }
  }

  /**
   * Brings up the Cesium globe and hands terrain rendering over to it.
   *
   * Asynchronous because ion's terrain and imagery endpoints are fetched before
   * the viewer can be built. The Three.js scene keeps rendering throughout, so a
   * slow or failed ion response degrades to the procedural globe rather than a
   * black screen.
   */
  private async initCesium(
    host: HTMLElement,
    generation = this.worldSourceGeneration,
    worldSource: GameSettings["worldSource"] = this.settings.worldSource
  ): Promise<void> {
    try {
      const baseConfig = readCesiumFlightConfig();
      const semanticWorldManifestUrl = isWorldPerfHarnessAvailable()
        ? await resolveDevelopmentSemanticManifestUrl(
            baseConfig.semanticWorldManifestUrl,
            new URLSearchParams(window.location.search).get("semanticManifest")
          )
        : baseConfig.semanticWorldManifestUrl;
      const runtime = await createCesiumFlightViewer(host, {
        ...baseConfig,
        semanticWorldManifestUrl,
        worldSource
      });
      if (this.disposed || !this.acceptCesiumRuntime || generation !== this.worldSourceGeneration) {
        runtime.destroy();
        return;
      }
      useGameStore.getState().setWorldSourceStatus({
        requested: runtime.requestedWorldSource,
        active: runtime.worldSource,
        state: runtime.fallbackReason ? "fallback" : "ready",
        detail: runtime.fallbackReason
          ? `${runtime.fallbackReason} Standard Cesium world is active.`
          : runtime.worldSource === "google-photorealistic"
            ? "Google Photorealistic 3D Tiles · ion asset 2275207"
            : "Cesium World Terrain + aerial imagery"
      });
      this.cesium = runtime;
      // A rebuilt world starts from the shipping visual, so re-apply the player's layer
      // switches; otherwise a world-source change would silently turn hidden layers back on.
      runtime.setRenderLayers(this.settings.renderLayers);
      this.cesiumBridge = new CesiumCameraBridge(runtime.viewer);
      // The exhaust's heat refraction distorts the *world* render, which lives
      // in Cesium's context, so its post-process stage has to be re-attached
      // every time the world renderer is rebuilt.
      this.exhaust.attachHeat(runtime.viewer);
      this.regionalMapTimer = 0;
      this.regionalMapAnchor = { latitude: Number.NaN, longitude: Number.NaN };
      void loadAirportCatalog()
        .then((catalog) => {
          if (this.disposed || runtime.viewer.isDestroyed()) return;
          runtime.airports.setCatalog(catalog.airports);
          const observer = this.origin.currentObserverGeodetic;
          runtime.airports.updateNearby(observer.latitude, observer.longitude, true);
        })
        .catch(() => undefined);

      // One render loop, not two. Cesium's own rAF loop would run independently
      // of GameLoop, so the globe and the aircraft would be sampled at
      // different instants and the aircraft would visibly swim against the
      // terrain. `update` drives `viewer.render()` explicitly instead.
      runtime.viewer.useDefaultRenderLoop = false;

      // Cesium is the only visible height surface. Procedural classification is
      // evaluated inside Cesium's globe material on the actual World Terrain
      // DEM; the Three globe remains only as an offline/physics fallback.
      this.world.setRenderBlend(0);
      if (this.activeCatalogAirport) {
        runtime.airports.showAirport(this.activeCatalogAirport);
        this.airport.group.visible = false;
      }
      this.atmosphere.setExternalSky(true);
      // This layer now composites over Cesium instead of owning the frame.
      this.pipeline.setCompositing(true, this.sceneManager.scene, this.sceneManager.camera);
    } catch (error) {
      if (this.disposed || generation !== this.worldSourceGeneration) return;
      // Keep the procedural world visible and playable rather than failing hard.
      console.error("Cesium globe failed to start; keeping the procedural world.", error);
      useGameStore.getState().setWorldSourceStatus({
        requested: worldSource,
        active: "cesium-standard",
        state: "fallback",
        detail: "Online world unavailable · procedural flight world is active"
      });
    }
  }

  start(): void {
    this.loop.start();
  }

  /**
   * Render the final flight world behind the opaque launch screen until the
   * fixed runway camera, detailed aircraft and selected Cesium tiles are stable.
   */
  prepareLaunchView(): Promise<void> {
    this.launchPreparation ??= this.prepareLaunchViewInternal();
    return this.launchPreparation;
  }

  private async prepareLaunchViewInternal(): Promise<void> {
    // A menu world-source selection affects the flight globe only. Keep the
    // opaque launch screen up until that selected runtime has finished its
    // network setup, then begin sampling final runway frames.
    await this.worldSourceReady;
    if (this.disposed) return;
    this.launchPreparing = true;
    this.hangar.setActive(false);
    this.launchFlight();
    this.cameraController.snapTo(this.player);

    const deadline = performance.now() + 30_000;
    let stableSamples = 0;
    while (!this.disposed && performance.now() < deadline) {
      await wait(100);
      const cesiumReady = this.cesium?.isInitialViewReady() ?? true;
      const terrain = this.world.terrainStats;
      const proceduralReady =
        this.cesium !== null ||
        terrain === null ||
        (terrain.deepestVisibleZoom >= 12 && terrain.building <= 1);
      stableSamples = cesiumReady && proceduralReady ? stableSamples + 1 : 0;
      if (stableSamples >= 4) return;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.player.exhaust.dispose();
    this.cesium?.destroy();
    this.cesium = null;
    this.cesiumBridge = null;
    this.loop.stop();
    this.unsubscribe?.();
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("jla-exhaust-tuning", this.onExhaustTuning as EventListener);
    window.removeEventListener("jla-imagery-debug", this.onImageryDebug as EventListener);
    window.removeEventListener("jla-civilization-debug", this.onCivilizationDebug as EventListener);
    window.removeEventListener("jla-benchmark-start", this.onBenchmarkStart as EventListener);
    window.removeEventListener("jla-governor-debug", this.onGovernorDebug as EventListener);
    document.removeEventListener("visibilitychange", this.onBenchmarkVisibilityChange);
    this.input.dispose();
    this.audio.dispose();
    this.pipeline.dispose();
    this.atmosphere.dispose();
    this.clouds.dispose();
    this.rain.dispose();
    this.contrails.dispose();
    this.traffic.dispose();
    this.trafficLayer.dispose();
    this.trafficAircraft.dispose();
    this.sonicBoom.dispose();
    this.fire.dispose();
    this.groundShadow.dispose();
    this.hangar.dispose();
    this.airport.dispose();
    this.world.dispose();
    this.threeGpuTimer?.destroy();
    this.cesiumGpuTimer?.destroy();
    this.renderer.dispose();
  }

  private applySettings(next: GameSettings, previous: GameSettings): void {
    this.settings = next;
    this.renderer.applySettings(next);
    this.audio.updateSettings(next);
    if (
      !next.devTelemetry &&
      !next.renderLayersPanel &&
      (previous.devTelemetry || previous.renderLayersPanel)
    ) {
      useGameStore.getState().setTelemetry(null);
    }
    if (next.renderLayers !== previous.renderLayers) {
      this.cesium?.setRenderLayers(next.renderLayers);
    }
    this.atmosphere.cycleEnabled = next.dayCycle;
    if (!next.dayCycle && next.timeOfDay !== previous.timeOfDay) {
      this.atmosphere.timeOfDay = next.timeOfDay;
    }
    if (next.quality !== previous.quality) {
      this.pipeline.applyPreset(next.quality);
      this.world.applyPreset(next.quality);
      this.clouds.setQuality(next.quality);
      this.exhaust.setQuality(next.quality);
      this.pipeline.attach(this.sceneManager.scene, this.sceneManager.camera);
      this.frameGovernor.setQuality(next.quality);
    }
    if (next.frameRateTarget !== previous.frameRateTarget) {
      this.frameGovernor.setTarget(next.frameRateTarget ?? "auto");
    }
    if (next.worldSource !== previous.worldSource && this.cesiumHost) {
      const generation = ++this.worldSourceGeneration;
      const previousWorldReady = this.worldSourceReady;
      this.worldSourceReady = previousWorldReady
        .catch(() => undefined)
        .then(() => this.switchWorldSource(next.worldSource, generation));
    }
  }

  /**
   * Replace only the flight-world renderer. The Three.js renderer, hangar
   * scene, Raptor and Connor remain alive, so choosing Google/Cesium in the
   * menu cannot flash or regenerate the presentation scene.
   */
  private async switchWorldSource(
    worldSource: GameSettings["worldSource"],
    generation: number
  ): Promise<void> {
    const host = this.cesiumHost;
    if (!host || this.disposed || generation !== this.worldSourceGeneration) return;

    this.acceptCesiumRuntime = true;
    useGameStore.getState().setWorldSourceStatus({
      requested: worldSource,
      state: "loading",
      detail:
        worldSource === "google-photorealistic"
          ? "Connecting to Google Photorealistic 3D Tiles · asset 2275207"
          : "Preparing Cesium World Terrain"
    });

    this.exhaust.detachHeat();
    this.cesium?.destroy();
    this.cesium = null;
    this.cesiumBridge = null;
    this.cesiumClockMinute = -1;
    host.replaceChildren();

    // Restore the procedural surface during the off-screen handover. In the
    // menu this is never rendered; during launch it stays behind the fully
    // opaque preparation screen until the new viewer is stable.
    this.world.setRenderBlend(1);
    this.airport.group.visible = true;
    this.atmosphere.setExternalSky(false);
    this.pipeline.setCompositing(false, this.sceneManager.scene, this.sceneManager.camera);

    await this.initCesium(host, generation, worldSource);
  }

  private applyWeatherChoice(): void {
    this.weatherRefreshTimer = 0;
  }

  /** Refresh the open weather model after five minutes or 25 km of travel. */
  private updateRealWeather(dt: number): void {
    if (this.debugWeatherLocked) return;
    this.weatherRefreshTimer -= dt;
    const geo = this.origin.renderLocalToGeodetic(this.player.position);
    const moved =
      Number.isNaN(this.weatherAnchor.latitude) ||
      haversineDistance(
        { ...this.weatherAnchor, altitude: 0 },
        { latitude: geo.latitude, longitude: geo.longitude, altitude: 0 }
      ) >= 25_000;
    if (!moved && this.weatherRefreshTimer > 0) return;

    this.weatherAnchor = { latitude: geo.latitude, longitude: geo.longitude };
    this.weatherRefreshTimer = 5 * 60;
    void this.realWeather.load(geo.latitude, geo.longitude).then((observation) => {
      if (!observation || this.disposed || this.debugWeatherLocked) return;
      this.weatherObservations.install(
        `open-meteo:${observation.latitude.toFixed(2)}:${observation.longitude.toFixed(2)}`,
        observation
      );
      this.weather.setObservation(observation);
    });
    void this.cloudObservationProvider
      .load(
        geo.latitude,
        geo.longitude,
        -this.player.state.velocity.x,
        this.player.state.velocity.z
      )
      .then((documents) => {
        if (this.disposed) return;
        for (const document of documents) {
          if ("cells" in document) {
            this.cloudObservations.installGrid(document);
            continue;
          }
          this.cloudObservations.install(
            `${document.source}:${document.latitude.toFixed(2)}:${document.longitude.toFixed(2)}`,
            document
          );
        }
      });
    const nwpRequest = this.nwpProvider?.loadColumn(geo.latitude, geo.longitude);
    if (nwpRequest) {
      void nwpRequest
        .then((column) => {
          if (!this.disposed && column) this.atmosphericFlow.installColumn(column);
        })
        .catch((error) =>
          console.warn("NWP column unavailable; using surface weather flow.", error)
        );
    }
  }

  /**
   * Pick a home for the airfield: the flattest, most moderate ground near the
   * origin. Flattening is smooth but not free — dropping a runway on a mountain
   * would leave a visible plateau carved out of the peak.
   */
  private chooseAirportSite() {
    // The floating origin is anchored at a real geodetic reference (e.g. KJFK),
    // so render-local (0,0) IS the airfield. We flatten the globe toward the
    // natural ground elevation there and place the runway mesh on that exact
    // surface — no more searching a disconnected flat-noise field for a "flat"
    // spot that the visible globe never agreed with.
    this.registerHomeAirfield();

    // With flattening registered, the surface Y under the origin is now the
    // flattened runway height in render-local space.
    const elevation = this.groundSurfaceRenderYAt(0, 0);

    return {
      id: "home",
      x: 0,
      z: 0,
      elevation,
      heading: Math.PI * 0.25,
      runwayLength: AIRFIELD_FLAT_RADIUS_M * 1.3,
      runwayWidth: 60,
      flatRadius: AIRFIELD_FLAT_RADIUS_M,
      blendRadius: AIRFIELD_BLEND_RADIUS_M
    };
  }

  /**
   * Flatten the globe toward the natural ground elevation under the origin.
   * Separate from `chooseAirportSite` because it has to run twice: once
   * synchronously at startup (against whatever elevation source is warm) and
   * again once real DEM has streamed in — see `settleOnRealTerrain`.
   */
  private registerHomeAirfield(): number {
    const ref = this.origin.currentRefGeodetic;
    const groundMSL = this.world.rawGroundElevationAt(ref.latitude, ref.longitude);

    this.world.setAirfields([
      {
        latitude: ref.latitude,
        longitude: ref.longitude,
        elevationMSL: groundMSL,
        flatRadiusMeters: AIRFIELD_FLAT_RADIUS_M,
        blendRadiusMeters: AIRFIELD_BLEND_RADIUS_M
      }
    ]);

    return groundMSL;
  }

  /**
   * Warm the DEM caches, then re-seat the airfield on the real ground.
   *
   * At construction time no DEM tile has downloaded yet, so the runway is
   * flattened toward a *procedural* elevation. Once the real terrain around the
   * origin arrives, that number can be off by hundreds of metres — leaving the
   * runway on a pillar or in a pit relative to the surrounding real hills, which
   * is exactly the seam this whole pipeline exists to avoid. So the airfield is
   * re-registered against real data and the terrain is rebuilt against it.
   */
  private async settleOnRealTerrain(): Promise<void> {
    const generation = this.airfieldGeneration;
    const ref = this.origin.currentRefGeodetic;
    const provisional = this.world.rawGroundElevationAt(ref.latitude, ref.longitude);

    await withTimeout(this.world.warmTerrain(ref.latitude, ref.longitude), TERRAIN_BOOT_TIMEOUT_MS);
    if (generation !== this.airfieldGeneration) return;

    const settled = this.registerHomeAirfield();
    // Sub-metre agreement means the provisional guess was already the real
    // ground (or the network is down and we are still on the fallback) —
    // rebuilding the whole globe for that would be a visible hitch for nothing.
    if (Math.abs(settled - provisional) < 1) return;

    const elevation = this.groundSurfaceRenderYAt(0, 0);
    this.airport.site.elevation = elevation;
    this.airport.group.position.y = elevation;
    this.world.resetTerrain();

    // Put a parked aircraft back on the corrected runway. One that is already
    // flying is left alone — it is airborne, and moving it would be a teleport.
    //
    // The gate is *ground* speed, not airspeed: airspeed includes the wind, so
    // on a gusty day a jet standing still on the runway reports several m/s of
    // airspeed and this re-seat was skipped — leaving the aircraft hanging where
    // the old runway surface used to be after the elevation jumped underneath
    // it, which then dropped it onto the new runway and wrecked it. Ground speed
    // is ~0 for a parked aircraft whatever the wind is doing.
    const state = this.player.state;
    const groundSpeed = Math.hypot(state.velocity.x, state.velocity.z);
    if (state.landed && !state.crashed && groundSpeed < 1) {
      this.launchFlight();
    }
  }

  /**
   * Replace the fabricated startup airfield with the real airport under the spawn.
   *
   * `chooseAirportSite` must return synchronously, before the 4 MB catalog has
   * loaded, so it invents a single strip: a hardcoded 45 degree bearing and a
   * length derived from the flatten radius. At KJFK the real 04L/22R runs
   * 30.7 degrees, so the runway sat 14 degrees off the satellite imagery and
   * 860 m short. Once the catalog arrives we install the genuine airport through
   * the same path a menu selection uses, so published thresholds drive the
   * geometry here too.
   *
   * Runs after `settleOnRealTerrain` rather than beside it: that method
   * re-registers a plain circular footprint via `registerHomeAirfield`, which
   * would otherwise overwrite the per-runway flattening installed here.
   */
  private async adoptHomeAirport(): Promise<void> {
    const generation = this.airfieldGeneration;
    let airports: readonly AirportCatalogEntry[];
    try {
      airports = (await loadAirportCatalog()).airports;
    } catch {
      // Offline, or the catalog failed to parse. The provisional strip is not
      // accurate but it is landable, so the world stays playable.
      return;
    }
    // The player picked a destination while the catalog was in flight; that
    // airport is already installed and must not be replaced by the spawn one.
    if (generation !== this.airfieldGeneration) return;

    const ref = this.origin.currentRefGeodetic;
    const home = nearestCatalogAirport(airports, ref, 12_000);
    if (!home) return;

    const elevations = await withResult(
      this.surveyAirportElevations(home),
      AIRPORT_SURVEY_TIMEOUT_MS,
      null as AirportElevationFix | null
    );
    if (generation !== this.airfieldGeneration) return;

    // Claim the generation so any still-pending `settleOnRealTerrain` bails out
    // instead of stamping a generic footprint over the real runways.
    this.airfieldGeneration += 1;
    this.installAirport(home, elevations);
  }

  /**
   * Threshold heights taken from the terrain Cesium draws, or null when the
   * globe is not up yet. See `resolveAirportElevations` for why the catalogue's
   * own MSL figures cannot be used against a rendered ellipsoidal surface.
   */
  private async surveyAirportElevations(
    airport: AirportCatalogEntry
  ): Promise<AirportElevationFix | null> {
    const surface = this.cesium?.surface;
    if (!surface) return null;
    return resolveAirportElevations(surface, airport);
  }

  /** Position and heading for a runway start, lined up on the centreline. */
  private runwayStart(): { position: THREE.Vector3; heading: number } {
    const site = this.airport.site;
    const plan = planRunwayDeparture(siteRunways(site), (runwayX, runwayZ) =>
      this.groundSurfaceRenderYAt(site.x + runwayX, site.z + runwayZ)
    );
    const x = site.x + plan.startX;
    const z = site.z + plan.startZ;
    // Sample the flattened runway surface at the actual threshold, not just the
    // airfield centre, so the wheels sit exactly on the ground.
    return {
      position: new THREE.Vector3(x, this.groundSurfaceRenderYAt(x, z), z),
      heading: plan.heading
    };
  }

  /**
   * Assemble a destination behind the loading screen, then reveal it as one
   * coherent world. The DEM fetch happens before the floating-origin jump;
   * runway geometry, terminal assets and destination terrain tiles settle
   * before flight controls are returned to the player.
   */
  private async teleportToAirport(airport: AirportCatalogEntry): Promise<void> {
    const generation = ++this.airfieldGeneration;
    const startedAt = performance.now();
    const store = useGameStore.getState();
    this.airportTransitioning = true;

    try {
      store.updateAirportLoading({
        stage: "Loading real terrain",
        detail: `Prefetching DEM and water data at ${airport.latitude.toFixed(4)}°, ${airport.longitude.toFixed(4)}°`,
        progress: 0.16
      });
      await withTimeout(this.world.warmTerrain(airport.latitude, airport.longitude), 12_000).catch(
        () => undefined
      );
      if (generation !== this.airfieldGeneration) return;

      store.updateAirportLoading({
        stage: "Engineering runways",
        detail: `Placing ${airport.runways.length} published runway${airport.runways.length === 1 ? "" : "s"} at surveyed endpoints`,
        progress: 0.5
      });
      const elevations = await withResult(
        this.surveyAirportElevations(airport),
        8_000,
        null as AirportElevationFix | null
      );
      if (generation !== this.airfieldGeneration) return;
      this.installAirport(airport, elevations);

      store.updateAirportLoading({
        stage: "Building airport facilities",
        detail: "Adding class-scaled aprons, taxiways, terminal, tower and ground equipment",
        progress: 0.73
      });
      await withTimeout(this.airport.ready, 8_000);
      if (generation !== this.airfieldGeneration) return;

      store.updateAirportLoading({
        stage: "Final terrain pass",
        detail: "Holding the view until the destination terrain pyramid is drawable",
        progress: 0.86
      });
      await this.waitForAirportWorldReady(generation);
      if (generation !== this.airfieldGeneration) return;

      // The same semantic near-field gate `boot` applies, on the path a chosen
      // departure actually takes. `installAirport` has already seated the
      // aeroplane on this field's threshold, so the aircraft transform now
      // answers for the spawn. Without this the only warm that ever ran was
      // boot's, against the default origin on another continent, and picking a
      // departure airport streamed its city in around the player instead.
      store.updateAirportLoading({
        stage: "Loading the world around the field",
        detail: "Holding for the semantic tiles directly beneath the aircraft",
        progress: 0.93
      });
      await this.warmSpawnSemanticWorld();
      if (generation !== this.airfieldGeneration) return;

      // Avoid a one-frame flash even when every asset is already cached.
      const remaining = Math.max(0, 1_500 - (performance.now() - startedAt));
      if (remaining > 0) await wait(remaining);
      store.updateAirportLoading({
        stage: "Ready for takeoff",
        detail: `${airport.iata} runway environment loaded`,
        progress: 1
      });
      await wait(240);
      if (generation !== this.airfieldGeneration) return;
      store.startFlight();
      store.setPaused(false);
      store.finishAirportLoading();
    } catch (error) {
      if (generation !== this.airfieldGeneration) return;
      console.warn("Airport transition completed with fallback assets", error);
      store.updateAirportLoading({
        stage: "Ready with fallback detail",
        detail:
          "The runway is usable; unavailable optional scenery will continue loading in flight",
        progress: 1
      });
      await wait(450);
      store.startFlight();
      store.setPaused(false);
      store.finishAirportLoading();
    } finally {
      if (generation === this.airfieldGeneration) this.airportTransitioning = false;
    }
  }

  private async waitForAirportWorldReady(generation: number): Promise<void> {
    const deadline = performance.now() + AIRPORT_DRAWABLE_TIMEOUT_MS;
    while (performance.now() < deadline && generation === this.airfieldGeneration) {
      const stats = this.world.terrainStats;
      if (stats) {
        const depth = Math.max(0, stats.deepestVisibleZoom);
        const depthProgress = Math.min(1, depth / 12);
        useGameStore.getState().updateAirportLoading({
          detail: `Terrain LOD z${depth} · ${stats.visibleTiles} visible tiles · ${stats.building} building`,
          progress: 0.86 + depthProgress * 0.12
        });
        if (depth >= 12 && stats.visibleTiles >= 8 && stats.building <= 2) return;
      }
      await wait(120);
    }
  }

  /**
   * Swap the active world only while the opaque airport loader is visible.
   *
   * `elevations` carries threshold heights sampled from Cesium's own terrain.
   * When present they replace the catalogue's MSL figures throughout, so the
   * runway the physics uses is defined in the same datum as the runway the
   * player sees. When absent (terrain fetch failed, or an early boot before the
   * globe exists) the catalogue values are used unchanged.
   */
  private installAirport(
    airport: AirportCatalogEntry,
    elevations: AirportElevationFix | null = null,
    launchOnRunway = true
  ): void {
    this.activeCatalogAirport = airport;
    // Installing an airport is a *world* operation: it builds runways, terrain
    // and facilities. It deliberately does not touch navigation intent, which
    // only an explicit destination choice (or Zen, where choosing the
    // destination is the command) may change. While the two were coupled,
    // picking a departure field silently overwrote the destination the player
    // had already chosen.

    const fieldElevation = elevations?.fieldHeight ?? airport.elevationM;
    // Derive the altimeter correction from the elevation the field is *actually*
    // placed at, not from the survey that may or may not have supplied it.
    //
    // Reading it off `elevations` instead meant the two could come from
    // different install passes: a pass without a survey would lay the runway out
    // at catalogue MSL while the correction still held the 34 m geoid offset
    // from an earlier surveyed pass, and the altimeter then read 131 ft for an
    // aeroplane parked on a field that is 13 ft above the sea. Taking the
    // difference against `fieldElevation` makes the altimeter agree with the
    // surface the wheels are on however the field was built.
    this.geoidSeparation = airport.elevationM - fieldElevation;
    /** Threshold heights in the render datum, preferring sampled terrain. */
    const thresholds = (runway: CatalogRunway): { le: number; he: number } => {
      const fix = elevations?.runways.get(runway.id);
      if (fix) return { le: fix.leHeight, he: fix.heHeight };
      // No survey for *this* runway, so the only heights available are the
      // catalogue's, which are MSL — while the render frame is referenced to
      // the ellipsoid. Dropping them in raw laid the pavement a whole geoid
      // separation above the terrain Cesium draws: at KJFK the strip sat 33 m
      // in the air, the altimeter read 131 ft on a field 13 ft above the sea,
      // and the wheels touched nothing. A survey can cover the field but miss
      // individual runways, so this is reachable even when `elevations` exists.
      return {
        le: runway.leElevationM - this.geoidSeparation,
        he: runway.heElevationM - this.geoidSeparation
      };
    };

    // Re-anchor at field elevation. The existing airport participates in this
    // exact frame transform, then is removed only after the origin is stable.
    this.origin.setObserverGeodetic({
      latitude: airport.latitude,
      longitude: airport.longitude,
      altitude: fieldElevation + 8
    });

    this.sceneManager.scene.remove(this.airport.group);
    this.airport.dispose();
    clearAirports();

    const centreSurface = this.origin.geodeticToRenderLocal({
      latitude: airport.latitude,
      longitude: airport.longitude,
      altitude: fieldElevation
    });
    const runwaySites = airport.runways.map((runway) => {
      // Geometry comes from the thresholds alone. `lengthM` is pavement length
      // including displaced thresholds, so combining it with the threshold
      // midpoint overshoots the real runway — 424 m per end at Dubai.
      const height = thresholds(runway);
      const leLocal = this.origin.geodeticToRenderLocal({
        latitude: runway.leLat,
        longitude: runway.leLon,
        altitude: fieldElevation
      });
      const heLocal = this.origin.geodeticToRenderLocal({
        latitude: runway.heLat,
        longitude: runway.heLon,
        altitude: fieldElevation
      });
      const geometry = runwayGeometryFromThresholds(
        { x: leLocal.x, z: leLocal.z },
        { x: heLocal.x, z: heLocal.z },
        runway.lengthM,
        THREE.MathUtils.degToRad(runway.heading)
      );
      return {
        id: runway.id,
        x: geometry.x,
        z: geometry.z,
        heading: geometry.heading,
        length: geometry.length,
        width: runway.widthM,
        surface: runway.surface,
        lighted: runway.lighted,
        leElevation:
          this.origin.geodeticToRenderLocal({
            latitude: runway.leLat,
            longitude: runway.leLon,
            altitude: height.le
          }).y - centreSurface.y,
        heElevation:
          this.origin.geodeticToRenderLocal({
            latitude: runway.heLat,
            longitude: runway.heLon,
            altitude: height.he
          }).y - centreSurface.y
      };
    });
    const primary = runwaySites[0];
    const engineeringClass = airportEngineeringClass(airport);
    const facilityLayout = airportFacilityLayout(runwaySites, engineeringClass);
    const facilityGeodetic = this.origin.renderLocalToGeodetic(
      new THREE.Vector3(facilityLayout.x, centreSurface.y, facilityLayout.z)
    );
    const flatRadius =
      engineeringClass === "large" ? 360 : engineeringClass === "medium" ? 190 : 65;
    const blendRadius =
      flatRadius + (engineeringClass === "large" ? 300 : engineeringClass === "medium" ? 220 : 150);

    // Every height handed to the flattener must be in the same datum as the
    // heights it flattens. `fieldElevation` and `thresholds` are already
    // sampled from the rendered terrain, so the plateau lands on the ground
    // instead of hovering a geoid separation above it.
    this.world.setAirfields([
      {
        latitude: airport.latitude,
        longitude: airport.longitude,
        elevationMSL: fieldElevation,
        flatRadiusMeters: flatRadius,
        blendRadiusMeters: blendRadius,
        facilityPads: [
          {
            latitude: facilityGeodetic.latitude,
            longitude: facilityGeodetic.longitude,
            elevationMSL: fieldElevation,
            flatRadiusMeters: facilityLayout.radius,
            blendRadiusMeters: facilityLayout.radius + 170
          }
        ],
        runways: airport.runways.map((runway) => {
          const height = thresholds(runway);
          return {
            leLatitude: runway.leLat,
            leLongitude: runway.leLon,
            heLatitude: runway.heLat,
            heLongitude: runway.heLon,
            leElevationMSL: height.le,
            heElevationMSL: height.he,
            widthMeters: runway.widthM
          };
        })
      }
    ]);

    const site: AirportSite = {
      id: airport.id,
      name: airport.name,
      iata: airport.iata,
      x: 0,
      z: 0,
      elevation: centreSurface.y,
      heading: primary.heading,
      runwayLength: primary.length,
      runwayWidth: primary.width,
      flatRadius,
      blendRadius,
      airportClass: engineeringClass,
      runways: runwaySites
    };
    this.airport = new AirportBuilder(site, !this.usesCesium);
    this.sceneManager.scene.add(this.airport.group);
    if (this.cesium) {
      // Cesium pavement shares the same terrain depth buffer and is stored in
      // geodetic coordinates, so it cannot drift with the aircraft or float in
      // front of buildings. The matching Three airport remains registered as
      // the collision source but is not drawn over the Cesium depth pass.
      this.cesium.airports.showAirport(airport, elevations);
      this.airport.group.visible = false;
    }

    this.world.resetTerrain();
    this.contrails.reset();
    this.resetSonicBoom();
    this.fire.reset();
    if (launchOnRunway) this.launchRunway();
    this.origin.setObserverRenderLocal(this.player.position);
    this.cameraController.snapTo(this.player);
  }

  /**
   * Find somewhere pleasant to begin: land, not underwater, not on top of a
   * mountain. Spirals outward from the origin until the terrain looks friendly.
   */
  private findSpawn(): THREE.Vector3 {
    // Airborne default: sit above the airfield surface. launchFlight overrides
    // this for the actual runway/cruise spawn, so it only needs to be sane.
    const surfaceY = this.groundSurfaceRenderYAt(0, 0);
    return new THREE.Vector3(0, surfaceY + 520, 0);
  }

  /**
   * Launch flight according to settings preference (runway start vs airborne).
   */
  private launchFlight(): void {
    // Pay the audio context and one-shot waveform build here rather than on
    // the frame the aircraft first goes supersonic.
    this.audio.prewarm();
    if (this.settings.startOnRunway) {
      this.launchRunway();
    } else {
      this.launchAirborne();
    }
  }

  /** Begin a hands-off route while leaving camera look and zoom untouched. */
  private beginZenFlight(target: ZenTarget): void {
    this.zenTarget = target;
    this.zenApproachPrepared = false;
    this.zenApproachPreparing = false;
    this.zenLastPhase = "idle";

    if (target.airport) {
      this.navSystem.setDestination(catalogAirportToNav(target.airport));
    } else {
      this.navSystem.setDestination({
        id: `zen-${target.latitude.toFixed(4)}-${target.longitude.toFixed(4)}`,
        icao: "ZEN",
        name: target.name,
        geodetic: { latitude: target.latitude, longitude: target.longitude, altitude: 0 },
        headingRad: 0,
        runwayLengthMeters: 0,
        runwayWidthMeters: 0,
        runwayName: "OVERFLY",
        glideslopeAngleDeg: 3,
        flatRadiusMeters: 0,
        blendRadiusMeters: 0
      });
    }

    // Zen routes always demonstrate the complete sequence, regardless of the
    // player's manual-start preference.
    this.launchRunway();
    this.cameraController.clearShake();
    this.cameraController.snapTo(this.player);
    const start = this.origin.renderLocalToGeodetic(this.player.position);
    this.zenRouteStart = { latitude: start.latitude, longitude: start.longitude };
    const distance = haversineDistance(
      { ...start, altitude: 0 },
      { latitude: target.latitude, longitude: target.longitude, altitude: 0 }
    );
    this.zenAutopilot.begin(distance, target.latitude, target.longitude);
    this.zenRoutePoints = greatCircleRoute(
      this.zenRouteStart,
      { latitude: target.latitude, longitude: target.longitude },
      ZEN_ROUTE_SAMPLES
    ).flat();
    this.zenRouteECEF = this.zenRoutePoints.map((point) =>
      geodeticToECEF({
        latitude: point.latitude,
        longitude: point.longitude,
        altitude: 10_000
      })
    );
    const generation = ++this.surfacePrewarmGeneration;
    void this.prewarmZenRoute(this.zenRoutePoints, generation);
    void this.world.warmTerrain(target.latitude, target.longitude).catch(() => undefined);
  }

  /**
   * Warm the selected renderer's terrain samples along a deterministic route.
   * The three-point batches yield between requests; this primes caches without
   * creating an off-screen viewer or a second globe that would consume GPU time.
   */
  private async prewarmZenRoute(points: readonly MapPoint[], generation: number): Promise<void> {
    const surface = this.cesium?.surface;
    if (!surface || points.length < 2) return;

    for (let start = 1; start < points.length; start += 2) {
      if (this.disposed || generation !== this.surfacePrewarmGeneration) return;
      const batch = points
        .slice(start, start + 2)
        .map((point) => Cartographic.fromDegrees(point.longitude, point.latitude));
      this.surfacePrewarmPending = true;
      await surface.sampleMostDetailed(batch).catch(() => batch);
      this.surfacePrewarmPending = false;
      await waitForStreamingIdle();
    }
  }

  /** Install the real destination runway before the final approach reaches it. */
  private prepareZenDestination(): void {
    const airport = this.zenTarget?.airport;
    if (!airport || this.zenApproachPrepared || this.zenApproachPreparing) return;
    this.zenApproachPreparing = true;
    void (async () => {
      await this.world.warmTerrain(airport.latitude, airport.longitude).catch(() => undefined);
      const elevations = await this.surveyAirportElevations(airport).catch(() => null);
      if (!this.zenTarget || this.zenTarget.airport?.id !== airport.id) return;
      // Re-anchor and build the landing environment while preserving the
      // aircraft's airborne state and velocity in the rotated local frame.
      this.installAirport(airport, elevations, false);
      this.zenApproachPrepared = true;
    })().finally(() => {
      this.zenApproachPreparing = false;
    });
  }

  /**
   * Start sitting on the runway, lined up on the centreline, gear down,
   * engine at idle, ready for full takeoff roll.
   */
  private launchRunway(): void {
    const start = this.runwayStart();
    // The heading the aircraft is actually lined up on. Zen's ground roll
    // tracks *this* — it used to be handed the destination airport's runway
    // heading, which is a different airport on another continent, so the
    // "centreline hold" was steering toward an arbitrary bearing.
    this.departureHeadingDeg = normalizeDegrees((start.heading * 180) / Math.PI);
    this.crashTimer = 0;
    this.crashHandled = false;
    this.fire.reset();
    this.contrails.reset();
    this.resetSonicBoom();

    // Same undercarriage drop the model draws and the physics rests on, so the
    // aeroplane spawns with its tyres on the surface rather than hovering above
    // it or buried beneath it.
    const runwayY = start.position.y + gearLayoutFor(airframeFor(this.player.spec)).contactDrop;

    this.player.respawn(
      new THREE.Vector3(start.position.x, runwayY, start.position.z),
      start.heading
    );
    // respawn() replaces the FlightState object. Read it only afterwards; the
    // previous code configured a detached, discarded state and left the actual
    // aircraft with defaults.
    const state = this.player.state;
    state.landed = true;
    state.gearDown = true;
    state.throttle = 0.0;
    state.pilotThrottle = 0.0;
    state.afterburnerLevel = 0.0;
    state.velocity.set(0, 0, 0);
    state.airspeed = 0;

    // Clear any residual throttle demand from a previous flight so the takeoff
    // roll does not begin with left-over input commanding power on its own.
    this.input.reset();

    this.cameraController.snapTo(this.player);
  }

  /**
   * Start a fresh flight — airborne and trimmed out at cruise.
   */
  private launchAirborne(): void {
    this.crashTimer = 0;
    this.crashHandled = false;
    this.fire.reset();
    this.contrails.reset();
    this.resetSonicBoom();

    // Spawn geographically. The floating origin is anchored at a real lat/lon,
    // so render-local (0,0,0) IS that point on the ellipsoid.
    const ref = this.origin.currentRefGeodetic;
    const groundMSL = this.groundElevationMSLAt(ref.latitude, ref.longitude);
    const surface = this.origin.geodeticToRenderLocal(
      { latitude: ref.latitude, longitude: ref.longitude, altitude: groundMSL },
      this.scratchSurface
    );

    this.player.respawn(new THREE.Vector3(0, surface.y + 900, 0), Math.PI * 0.25);
    const state = this.player.state;
    state.landed = false;
    state.gearDown = false;
    state.throttle = 0.75;
    state.pilotThrottle = 0.75;
    const cruise = this.player.spec.takeoffSpeed * 1.6;
    state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(cruise);

    this.cameraController.snapTo(this.player);
  }

  /**
   * Raise and lower the undercarriage on the aircraft's behalf.
   *
   * Leaving the gear down is the single most common way to ruin a climb — it is
   * worth a fifth of the airframe's parasite drag — and remembering to lower it
   * again is not the interesting part of an approach. Both are gated on vertical
   * speed as well as height so that levelling off at pattern altitude, or a
   * low pass, does not cycle the gear back and forth.
   *
   * The `G` key always wins: a manual selection suppresses this for a while, so
   * a deliberate gear-up pass or a gear-down descent is never overridden.
   */
  private updateAutomaticGear(dt: number): void {
    this.gearOverrideTimer = Math.max(0, this.gearOverrideTimer - dt);
    const state = this.player.state;
    if (state.crashed || state.landed || this.gearOverrideTimer > 0) return;

    const agl = this.altitudeState.altitudeAGL;
    if (state.gearDown && agl > GEAR_RETRACT_AGL && state.verticalSpeed > 1) {
      this.player.gearDown = false;
    } else if (!state.gearDown && agl < GEAR_EXTEND_AGL && state.verticalSpeed < -1) {
      this.player.gearDown = true;
    }
  }

  /**
   * React to the frame the aircraft is wrecked on: fireball, camera kick, and a
   * countdown to an automatic respawn so the player is never stuck.
   */
  private updateCrash(dt: number): void {
    const state = this.player.state;
    if (!state.crashed) return;

    if (!this.crashHandled) {
      this.crashHandled = true;
      this.fire.burst(state.position, state.crashSeverity, state.velocity);
      // The wreck keeps burning where it came to rest.
      this.fire.ignite(state.position, state.crashSeverity);
      // No camera shake, not even for a crash. The explosion, the fire and the
      // sound carry the impact; throwing the viewport around on top of them
      // only makes the moment harder to see. See `CameraController.addShake`.
      this.atmosphere.strikeLightning(state.crashSeverity * 0.35);
    }

    this.crashTimer += dt;
    if (this.crashTimer > CRASH_RESPAWN_SECONDS && !this.respawning) {
      this.respawning = true;
      void this.respawnAtNearestAirport().finally(() => {
        this.respawning = false;
      });
    }
  }

  /**
   * Put the player back on a runway threshold after a wreck.
   *
   * Always a runway, never `launchFlight` — that honours the "start airborne"
   * preference, which is the wrong reading of a crash: the player asked to
   * *begin sessions* in the air, not to be dropped back into cruise every time
   * they bend the aeroplane.
   *
   * The active field is used whenever the wreck is anywhere near it, because
   * that path is instant. Only a crash genuinely far away — a diversion gone
   * wrong, a mountain on a long leg — is worth the cost of installing a
   * different airport, and then the nearest catalogue field wins.
   */
  private async respawnAtNearestAirport(): Promise<void> {
    const wreck = this.origin.renderLocalToGeodetic(this.player.position);
    const active = this.activeCatalogAirport;
    const distanceToActive = active
      ? haversineDistance(
          { latitude: wreck.latitude, longitude: wreck.longitude, altitude: 0 },
          { latitude: active.latitude, longitude: active.longitude, altitude: 0 }
        )
      : Number.POSITIVE_INFINITY;

    if (distanceToActive <= CRASH_LOCAL_AIRPORT_METERS) {
      this.launchRunway();
      return;
    }

    try {
      const { airports } = await loadAirportCatalog();
      const nearest = nearestCatalogAirport(airports, wreck, CRASH_DIVERSION_SEARCH_METERS);
      // Nothing within range — mid-ocean, or the catalogue never loaded. The
      // active field is still a runway, which beats leaving a burning wreck.
      if (!nearest || nearest.id === active?.id) {
        this.launchRunway();
        return;
      }
      await this.teleportToAirport(nearest);
    } catch {
      this.launchRunway();
    }
  }

  /**
   * Live exhaust tuning from the development panel.
   *
   * An event rather than a direct call: the overlay is a React component with
   * no handle on the running Game, and giving it one would wire a debug tool
   * into the engine's lifetime for the sake of nine sliders.
   */
  /**
   * Cycle the imagery isolation mode.
   *
   * Routed as a window event for the same reason the exhaust tuning is: the
   * dev panel is a React component with no handle on the Cesium runtime, and
   * giving it one would couple the UI to the world renderer for a debug key.
   */
  private readonly onImageryDebug = (): void => {
    const performance = this.cesium?.performance;
    if (!performance) return;
    performance.setImageryDebug(nextImageryDebugMode(performance.imageryDebug));
  };

  private readonly onCivilizationDebug = (): void => {
    const performance = this.cesium?.performance;
    if (!performance) return;
    // Cycles through `CIVILIZATION_DEBUG_MODES` itself rather than a copy of
    // it: this list had already drifted once, and a mode the hotkey cannot
    // reach is a debug mode that effectively does not exist.
    performance.setCivilizationDebug(nextCivilizationDebugMode(performance.civilizationDebug));
  };

  /** DEV benchmark entry point; completion is returned as `jla-benchmark-complete`. */
  private readonly onBenchmarkStart = (
    event: CustomEvent<{
      benchmark: string;
      target?: FrameRateTarget;
      warmupSeconds?: number;
      durationSeconds?: number;
      requireSettledQueues?: boolean;
      completeAtRouteEnd?: boolean;
      resolvedConfig?: WorldPerfBenchmarkConfig;
    }>
  ): void => {
    this.startPerformanceBenchmark(event.detail);
  };

  startPerformanceBenchmark(detail: {
    benchmark: string;
    target?: FrameRateTarget;
    warmupSeconds?: number;
    durationSeconds?: number;
    requireSettledQueues?: boolean;
    completeAtRouteEnd?: boolean;
    resolvedConfig?: WorldPerfBenchmarkConfig;
  }): void {
    if (!isWorldPerfHarnessAvailable()) return;
    // A timed capture is advanced by rendered-frame deltas. A hidden document
    // suspends rAF, so the run would never terminate and any numbers it did
    // produce would not describe real rendering. Refuse instead of hanging.
    if (typeof document !== "undefined" && document.hidden) {
      this.abortBenchmarkCapture(
        detail.benchmark,
        "Benchmark requires a visible, rendering document; the page is hidden so frame capture is suspended.",
        detail.resolvedConfig
      );
      return;
    }
    // A world-performance run exists to attribute cost across the Cesium
    // civilization stack. Without that globe the scene is the procedural
    // fallback, whose numbers describe an empty world and would be recorded
    // under a label claiming otherwise.
    if (detail.resolvedConfig && !this.cesium) {
      this.abortBenchmarkCapture(
        detail.benchmark,
        "Cesium globe is not active (procedural fallback world). World-performance numbers would not describe the world under test.",
        detail.resolvedConfig
      );
      return;
    }
    const target = detail.target ?? this.settings.frameRateTarget ?? "auto";
    const completeAtRouteEnd = detail.completeAtRouteEnd ?? false;
    const requestedSampleSeconds = Math.max(0.25, detail.durationSeconds ?? 10);
    const route = this.debugPerformanceFlightTelemetry;
    const routeWatchdogSeconds =
      completeAtRouteEnd && route
        ? Math.max(
            requestedSampleSeconds,
            ((route.totalMeters - route.distanceMeters) / route.speedMetersPerSecond) * 1.5 + 60
          )
        : requestedSampleSeconds;
    useGameStore.getState().updateSettings({ frameRateTarget: target });
    // Updating the target runs the settings subscriber, which restores the
    // persisted day-cycle flag. Re-pin benchmark time after that synchronous
    // update so a labelled DAY/NIGHT run cannot drift during capture.
    if (detail.resolvedConfig) this.setDebugTime(detail.resolvedConfig.timeOfDay);
    this.benchmarkCapture = {
      benchmark: detail.benchmark,
      quality: this.settings.quality,
      target,
      warmupSecondsRemaining: Math.max(0, detail.warmupSeconds ?? 3),
      // In route-completion mode this is a watchdog, not the nominal sample
      // duration. A normal completion is owned exclusively by the route end.
      sampleSecondsRemaining: routeWatchdogSeconds,
      frames: [],
      civilizationSnapshotCaptured: false,
      settledQueueSeconds: 0,
      requireSettledQueues: detail.requireSettledQueues ?? true,
      completeAtRouteEnd,
      ...(detail.resolvedConfig ? { resolvedConfig: { ...detail.resolvedConfig } } : {}),
      churnBaseline: { ...this.benchmarkWorldAttribution().churnCounters },
      routeReleased: false,
      longTasks: []
    };
    const activeCapture = this.benchmarkCapture;
    if (
      typeof PerformanceObserver !== "undefined" &&
      PerformanceObserver.supportedEntryTypes.includes("longtask")
    ) {
      activeCapture.longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          activeCapture.longTasks.push({ startTime: entry.startTime, duration: entry.duration });
        }
      });
      activeCapture.longTaskObserver.observe({ entryTypes: ["longtask"] });
    }
    // Losing visibility mid-capture starves the frame loop and contaminates
    // any partial sample, so the run is abandoned rather than reported.
    this.benchmarkVisibilityListener = (): void => {
      if (!document.hidden || !this.benchmarkCapture) return;
      const active = this.benchmarkCapture;
      this.abortBenchmarkCapture(
        active.benchmark,
        "Document was hidden during capture; the frame loop stalled and the sample was discarded.",
        active.resolvedConfig
      );
    };
    document.addEventListener("visibilitychange", this.benchmarkVisibilityListener);
    let status = document.querySelector<HTMLPreElement>("[data-jl-benchmark-status]");
    if (!status) {
      status = document.createElement("pre");
      status.dataset.jlBenchmarkStatus = "true";
      status.hidden = true;
      document.body.appendChild(status);
    }
    status.textContent = JSON.stringify({
      status: "running",
      benchmark: detail.benchmark,
      warmupSeconds: this.benchmarkCapture.warmupSecondsRemaining,
      sampleSeconds: this.benchmarkCapture.sampleSecondsRemaining,
      completionMode: completeAtRouteEnd ? "route-end" : "duration",
      worldPerfBenchmarkConfig: this.benchmarkCapture.resolvedConfig ?? null,
      capturedFrames: 0
    });
  }

  private readonly onGovernorDebug = (event: CustomEvent<FrameGovernorDebugOverride>): void => {
    this.setGovernorDebug(event.detail);
  };

  setGovernorDebug(override: FrameGovernorDebugOverride): void {
    if (!isWorldPerfHarnessAvailable()) return;
    this.frameGovernor.setDebugOverride(override);
    if (override.forceTarget === null) {
      this.frameGovernor.setTarget(this.settings.frameRateTarget ?? "auto");
    }
  }

  /**
   * Flatten only cumulative O(1) lifecycle values. Current populations stay
   * separate because they may legitimately fall and must not be interpreted as
   * reset monotonic counters by the churn recorder.
   */
  private benchmarkWorldAttribution(): {
    churnCounters: Record<string, number>;
    stages: Record<string, number>;
    roadCurrent?: {
      lampBillboards: number;
      lampCollections: number;
      farSurfacePrimitives: number;
      nearSurfacePrimitives: number;
      shoulderPrimitives: number;
      markingPrimitives: number;
      bridgeCollections: number;
      glowPrimitives: number;
      cheapCorridorCollections: number;
      glowSegments: number;
      glowVertices: number;
      connectorJunctions: number;
      trafficStreams: number;
      trafficCollections: number;
      trafficBillboards: number;
    };
    buildingCurrent?: {
      activeTiles: number;
      activeBuildings: number;
      massing: { chunks: number; buildings: number };
      structural: { chunks: number; buildings: number };
      full: { chunks: number; buildings: number };
    };
  } {
    const attribution = this.cesium?.performance.civilizationAttributionTelemetry;
    const cesiumStreaming = this.cesium?.performance.cesiumStreamingTelemetry;
    const churnCounters: Record<string, number> = {};
    const stages: Record<string, number> = {};
    const addPhase = (
      prefix: string,
      phase: { count: number; totalMs: number } | undefined
    ): void => {
      if (!phase) return;
      churnCounters[`${prefix}.count`] = phase.count;
      churnCounters[`${prefix}.totalMs`] = phase.totalMs;
    };
    const addNumbers = (prefix: string, values: Record<string, number> | undefined): void => {
      for (const [key, value] of Object.entries(values ?? {})) {
        if (Number.isFinite(value)) churnCounters[`${prefix}.${key}`] = value;
      }
    };

    if (attribution) {
      for (const [kind, stream] of [
        ["road", attribution.roadStream],
        ["building", attribution.buildingStream]
      ] as const) {
        addPhase(`semantic.${kind}.fetch`, stream.fetch);
        addPhase(`semantic.${kind}.decode`, stream.decode);
        addPhase(`semantic.${kind}.adapt`, stream.adapt);
        addPhase(`semantic.${kind}.activation`, stream.activation);
        addPhase(`semantic.${kind}.deactivation`, stream.deactivation);
      }

      const road = attribution.roadRenderer;
      const relevance = attribution.roadRelevance;
      const field = attribution.worldRelevance;
      churnCounters["road.tileAdmissions"] = road.cumulative.tileAdmissions;
      churnCounters["road.tileRemovals"] = road.cumulative.tileRemovals;
      churnCounters["road.connectorAdmissions"] = road.cumulative.connectorAdmissions;
      churnCounters["road.connectorRemovals"] = road.cumulative.connectorRemovals;
      churnCounters["road.rebuilds"] = road.cumulative.rebuilds;
      churnCounters["road.trafficSystemUpdates"] = road.cumulative.trafficSystemUpdates;
      churnCounters["road.trafficVisualUpdates"] = road.cumulative.trafficVisualUpdates;
      churnCounters["road.connectorReferencesTraversed"] =
        road.cumulative.connectorReferencesTraversed;
      addNumbers("road.built", road.cumulative.built);
      addNumbers("road.removed", road.cumulative.removed);
      addNumbers("road.traffic", road.cumulative.traffic);
      churnCounters["road.timing.rebuildMs"] = road.timingTotals.rebuildMs;
      churnCounters["road.timing.trafficVisualUpdateMs"] = road.timingTotals.trafficVisualUpdateMs;
      churnCounters["road.timing.trafficSystemUpdateMs"] = road.timingTotals.trafficSystemUpdateMs;
      churnCounters["road.timing.tileActivationMs"] = road.timingTotals.tileActivationMs;
      churnCounters["road.timing.tileRemovalMs"] = road.timingTotals.tileRemovalMs;
      churnCounters["road.timing.roadUpdateMs"] = road.timingTotals.roadUpdateMs;
      churnCounters["relevance.fieldUpdates"] = field.fieldUpdates;
      churnCounters["relevance.fieldUpdateMs"] = field.fieldUpdateMs;
      churnCounters["relevance.promotions"] = relevance.promotions;
      churnCounters["relevance.demotions"] = relevance.demotions;
      churnCounters["relevance.promotionMs"] = relevance.promotionMs;
      churnCounters["relevance.demotionMs"] = relevance.demotionMs;
      churnCounters["relevance.transitionMs"] = relevance.transitionMs;
      addNumbers(
        "road.fullPreparation",
        relevance.fullPreparation as unknown as Record<string, number>
      );
      addNumbers("road.timing.rebuild", road.timingTotals.rebuildPhases);
      for (const [roadClass, built] of Object.entries(road.classes.built)) {
        addNumbers(`road.class.${roadClass}.built`, built);
      }
      for (const [roadClass, removed] of Object.entries(road.classes.removed)) {
        addNumbers(`road.class.${roadClass}.removed`, removed);
      }

      stages.roadAttributionUpdate = road.frame.roadUpdateMs;
      stages.roadTrafficSystem = road.frame.trafficSystemUpdateMs;
      stages.roadTrafficVisual = road.frame.trafficVisualUpdateMs;
      stages.roadRebuild = road.frame.rebuildMs;
      for (const [key, value] of Object.entries(road.frame.rebuildPhases)) {
        stages[`roadRebuild.${key}`] = value;
      }

      const building = attribution.buildingRenderer;
      churnCounters["building.renderer.admissionAttempts"] = building.admissionAttempts;
      churnCounters["building.renderer.admissions"] = building.admissions;
      churnCounters["building.renderer.removalAttempts"] = building.removalAttempts;
      churnCounters["building.renderer.removals"] = building.removals;
      churnCounters["building.renderer.admissionTotalMs"] = building.admission.totalMs;
      churnCounters["building.renderer.removalTotalMs"] = building.removal.totalMs;
      for (const [tier, changes] of Object.entries(building.tierChanges)) {
        churnCounters[`building.${tier}.admissions`] = changes.admissions;
        churnCounters[`building.${tier}.removals`] = changes.removals;
      }
      // Decision-pipeline decomposition. `identitiesConstructed` is the walked
      // set and `identitiesClassified` the LOD-evaluated subset, so neither can
      // be confused with total semantic residency.
      for (const [phase, timing] of Object.entries(building.phases)) {
        churnCounters[`building.phase.${phase}.totalMs`] = timing.totalMs;
        churnCounters[`building.phase.${phase}.count`] = timing.count;
        churnCounters[`building.phase.${phase}.maxMs`] = timing.maxMs;
      }
      churnCounters["building.identitiesConstructed"] = building.identitiesConstructed;
      churnCounters["building.identitiesClassified"] = building.identitiesClassified;
      churnCounters["building.ranking.sort1Input"] = building.rankingSort1Input;
      churnCounters["building.ranking.sort1Retained"] = building.rankingSort1Retained;
      churnCounters["building.ranking.sort2Input"] = building.rankingSort2Input;
      churnCounters["building.ranking.sort2Retained"] = building.rankingSort2Retained;
      churnCounters["building.cache.identityHits"] = building.identityCacheHits;
      churnCounters["building.cache.identityMisses"] = building.identityCacheMisses;
      churnCounters["building.cache.rankHits"] = building.rankCacheHits;
      churnCounters["building.cache.rankMisses"] = building.rankCacheMisses;
      churnCounters["building.cache.rankBuilds"] = building.rankBuilds;
      churnCounters["building.structural.available"] = building.structuralAvailable;
      churnCounters["building.structural.inspected"] = building.structuralInspected;
      churnCounters["building.structural.representationCalls"] = building.representationCalls;
      const generatedFill = this.cesium?.performance.generatedFillProfile;
      if (generatedFill) {
        for (const [name, value] of Object.entries(generatedFill)) {
          churnCounters[`generated.${name}`] = value;
        }
      }

      const chunks = attribution.buildingChunks;
      churnCounters["building.chunk.loadRequests"] = chunks.loadRequests;
      churnCounters["building.chunk.staleResults"] = chunks.staleResults;
      churnCounters["building.chunk.unloads"] = chunks.unloads;
      churnCounters["building.chunk.lruEvictions"] = chunks.lruEvictions;
      for (const [tier, lifecycle] of Object.entries(chunks.tiers)) {
        churnCounters[`building.chunk.${tier}.loads`] = lifecycle.loads;
        churnCounters[`building.chunk.${tier}.unloads`] = lifecycle.unloads;
      }
      for (const [work, lifecycle] of [
        ["worker", chunks.worker],
        ["upload", chunks.upload],
        ["uploadWait", chunks.uploadWait]
      ] as const) {
        churnCounters[`building.chunk.${work}.completions`] = lifecycle.completions;
        churnCounters[`building.chunk.${work}.failures`] = lifecycle.failures;
        churnCounters[`building.chunk.${work}.totalMs`] = lifecycle.totalMs;
      }
      churnCounters["building.chunk.unloadTotalMs"] = chunks.unload.totalMs;
    }

    if (cesiumStreaming) {
      churnCounters["cesium.surface.queued"] = cesiumStreaming.surfaceTilesQueued;
      churnCounters["cesium.surface.settled"] = cesiumStreaming.surfaceTilesSettled;
      churnCounters["cesium.surface.progressEvents"] = cesiumStreaming.surfaceProgressEvents;
      churnCounters["cesium.google.loaded"] = cesiumStreaming.googleTilesLoaded;
      churnCounters["cesium.google.unloaded"] = cesiumStreaming.googleTilesUnloaded;
      churnCounters["cesium.osm.loaded"] = cesiumStreaming.osmTilesLoaded;
      churnCounters["cesium.osm.unloaded"] = cesiumStreaming.osmTilesUnloaded;
    }

    return {
      churnCounters,
      stages,
      roadCurrent: attribution?.roadRenderer.current,
      buildingCurrent: attribution?.buildingRenderer.current
    };
  }

  /**
   * Snapshot work performed by the callback that just completed. Its display
   * interval is not known until the next rAF timestamp, so the record remains
   * pending until `finalizePendingBenchmarkFrame` runs.
   */
  private queueBenchmarkFrame(
    cpuMs: number,
    cpuStages?: Partial<Record<PerformanceCpuStage, number>>,
    heapAtFrameStart: number | null = null
  ): void {
    const capture = this.benchmarkCapture;
    if (!capture) return;
    const civilization = capture.civilizationSnapshot;
    const civilizationQueue = this.cesium?.performance.civilizationQueueTelemetry;
    const civilizationStages = this.cesium?.performance.civilizationFrameProfile;
    const worldAttribution = this.benchmarkWorldAttribution();
    const route = this.debugPerformanceFlightTelemetry;
    const capturedCivilizationStages = {
      ...(civilizationStages ?? {}),
      ...worldAttribution.stages
    };
    const cesiumBudget = this.cesium?.performance.adaptiveRenderTelemetry;
    const cesiumScene = this.cesium?.viewer.scene;
    const liveCesiumCommands =
      (
        cesiumScene as unknown as {
          frameState?: { commandList?: unknown[] };
        }
      )?.frameState?.commandList?.length ??
      civilization?.cesiumCommands ??
      0;
    const liveCesiumPrimitives = cesiumScene
      ? cesiumScene.primitives.length + cesiumScene.groundPrimitives.length
      : (civilization?.cesiumPrimitives ?? 0);
    const heapAtFrameEnd = this.currentJsHeapBytes();
    capture.pendingFrame = {
      routeComplete:
        capture.completeAtRouteEnd &&
        route !== undefined &&
        route.distanceMeters >= route.totalMeters - 1,
      frame: {
        // Replaced with the following rAF interval when this pending record is finalized.
        frameMs: 0,
        completedAtMs: performance.now(),
        frameIndex: capture.frames.length,
        ...(route ? { routeDistanceMeters: route.distanceMeters, routeRegion: route.region } : {}),
        churnCounters: worldAttribution.churnCounters,
        cpuMs,
        ...(cpuStages ? { cpuStages: { ...cpuStages } } : {}),
        ...(Object.keys(capturedCivilizationStages).length > 0
          ? { civilizationStages: capturedCivilizationStages }
          : {}),
        cesiumGpuMs: this.cesiumGpuTimer?.milliseconds ?? null,
        threeGpuMs: this.threeGpuTimer?.milliseconds ?? null,
        gpuMs: concurrentGpuPressureMs(
          this.cesiumGpuTimer?.milliseconds,
          this.threeGpuTimer?.milliseconds
        ),
        drawCalls: this.renderer.renderer.info.render.calls + liveCesiumCommands,
        triangles:
          this.renderer.renderer.info.render.triangles + (civilization?.cesiumTriangles ?? 0),
        roadVertices: civilization?.roadRenderedVertices ?? 0,
        roadTriangles: civilization?.roadTriangles ?? 0,
        roadLightInstances:
          worldAttribution.roadCurrent?.lampBillboards ?? civilization?.roadLightInstances ?? 0,
        cesiumCommands: liveCesiumCommands,
        cesiumPrimitives: liveCesiumPrimitives,
        candidateLampFixtures: civilization?.candidateLampFixtures ?? 0,
        selectedLampFixtures: civilization?.selectedLampFixtures ?? 0,
        materializedLampBillboards:
          worldAttribution.roadCurrent?.lampBillboards ??
          civilization?.materializedLampBillboards ??
          0,
        visibleLampBillboards: civilization?.visibleLampBillboards ?? 0,
        connectorLampCandidates: civilization?.connectorLampCandidates ?? 0,
        connectorLampSelected: civilization?.connectorLampSelected ?? 0,
        connectorLampMaterialized: civilization?.connectorLampMaterialized ?? 0,
        lampCollections:
          worldAttribution.roadCurrent?.lampCollections ?? civilization?.lampCollections ?? 0,
        destroyedLampCollections: civilization?.destroyedLampCollections ?? 0,
        sceneLampPrimitiveOwners: civilization?.sceneLampPrimitiveOwners ?? 0,
        materializedLampTiles: civilization?.lampMaterializedTiles ?? 0,
        visibleRoadGlowSegments:
          worldAttribution.roadCurrent?.glowSegments ?? civilization?.visibleRoadGlowSegments ?? 0,
        roadGlowVertices:
          worldAttribution.roadCurrent?.glowVertices ?? civilization?.roadGlowVertices ?? 0,
        roadGlowPrimitives: worldAttribution.roadCurrent?.glowPrimitives ?? 0,
        roadCheapCorridorCollections: worldAttribution.roadCurrent?.cheapCorridorCollections ?? 0,
        roadSurfacePrimitives:
          (worldAttribution.roadCurrent?.farSurfacePrimitives ?? 0) +
          (worldAttribution.roadCurrent?.nearSurfacePrimitives ?? 0),
        roadShoulderPrimitives: worldAttribution.roadCurrent?.shoulderPrimitives ?? 0,
        roadMarkingPrimitives: worldAttribution.roadCurrent?.markingPrimitives ?? 0,
        roadBridgeCollections: worldAttribution.roadCurrent?.bridgeCollections ?? 0,
        roadConnectorJunctions: worldAttribution.roadCurrent?.connectorJunctions ?? 0,
        trafficStreams: worldAttribution.roadCurrent?.trafficStreams ?? 0,
        trafficCollections: worldAttribution.roadCurrent?.trafficCollections ?? 0,
        trafficInstances:
          worldAttribution.roadCurrent?.trafficBillboards ?? civilization?.trafficInstances ?? 0,
        buildingActiveTiles: worldAttribution.buildingCurrent?.activeTiles ?? 0,
        buildingActiveBuildings: worldAttribution.buildingCurrent?.activeBuildings ?? 0,
        buildingMassingChunks: worldAttribution.buildingCurrent?.massing.chunks ?? 0,
        buildingMassingBuildings: worldAttribution.buildingCurrent?.massing.buildings ?? 0,
        buildingStructuralChunks: worldAttribution.buildingCurrent?.structural.chunks ?? 0,
        buildingStructuralBuildings: worldAttribution.buildingCurrent?.structural.buildings ?? 0,
        buildingFullChunks: worldAttribution.buildingCurrent?.full.chunks ?? 0,
        buildingFullBuildings: worldAttribution.buildingCurrent?.full.buildings ?? 0,
        obstructionLights: civilization?.obstructionLights ?? 0,
        roadFetchMaxMs: civilization?.roadFetchMaxMs ?? 0,
        roadDecodeMaxMs: civilization?.roadDecodeMaxMs ?? 0,
        roadActivationMaxMs: civilization?.roadActivationMaxMs ?? 0,
        buildingFetchMaxMs: civilization?.buildingFetchMaxMs ?? 0,
        buildingDecodeMaxMs: civilization?.buildingDecodeMaxMs ?? 0,
        buildingActivationMaxMs: civilization?.buildingActivationMaxMs ?? 0,
        buildingWorkerMaxMs: civilization?.buildingWorkerMaxMs ?? 0,
        buildingUploadMaxMs: civilization?.buildingUploadMaxMs ?? 0,
        buildingVertices: civilization?.buildingVertices ?? 0,
        streamingQueue:
          (civilizationQueue?.roadTilesPending ?? 0) +
          (civilizationQueue?.roadActivationsPending ?? 0) +
          (civilizationQueue?.roadRenderBatchesPending ?? 0) +
          (civilizationQueue?.buildingTilesPending ?? 0) +
          (civilizationQueue?.buildingActivationsPending ?? 0) +
          (civilizationQueue?.buildingAdmissionsPending ?? 0) +
          (civilizationQueue?.buildingRepresentationsPending ?? 0) +
          (civilizationQueue?.buildingChunksPending ?? 0),
        roadRebuildQueue: civilizationQueue?.roadRenderBatchesPending ?? 0,
        lampPhysicalPlanChanges: civilizationQueue?.lampPhysicalPlanChanges ?? 0,
        lampDensityChanges: civilizationQueue?.lampDensityChanges ?? 0,
        lampTileAdmissions: civilizationQueue?.lampTileAdmissions ?? 0,
        lampTileRemovals: civilizationQueue?.lampTileRemovals ?? 0,
        lampEmergencyTierChanges: civilizationQueue?.lampEmergencyTierChanges ?? 0,
        lampGuardTier: civilizationQueue?.lampGuardTier ?? 0,
        jsHeapBytes: heapAtFrameEnd,
        jsHeapDeltaBytes:
          heapAtFrameStart != null && heapAtFrameEnd != null
            ? heapAtFrameEnd - heapAtFrameStart
            : null,
        terrainSse: cesiumBudget?.terrainSse ?? 0,
        osmBuildingSse: cesiumBudget?.osmBuildingSse ?? 0,
        proceduralBuildings: civilization?.proceduralBuildings ?? 0,
        irregularBuildings: civilization?.irregularBuildings ?? 0,
        premiumMatchedIdentities: civilization?.premiumMatchedIdentities ?? 0,
        premiumPendingRepresentations: civilization?.premiumPendingRepresentations ?? 0,
        proceduralRecoveryRepresentations: civilization?.proceduralRecoveryRepresentations ?? 0,
        frameBudget: {
          ...this.frameGovernor.state,
          budget: { ...this.frameGovernor.state.budget }
        }
      }
    };
  }

  /** Pair the previous completed callback with the interval reported by this rAF. */
  private finalizePendingBenchmarkFrame(frameMs: number): void {
    const capture = this.benchmarkCapture;
    if (!capture) return;
    const pending = capture.pendingFrame;
    capture.pendingFrame = undefined;
    // The interval on the first callback after arming began before the benchmark.
    if (!pending) return;
    // Query options are wall-clock seconds, not target-frame counts. Hidden
    // intervals are discarded at the rAF boundary, so a visible 1 s hitch must
    // remain a real 1 s sample and advance the route by the same wall time.
    const frameSeconds = Math.max(0, frameMs / 1000);
    if (capture.warmupSecondsRemaining > 0) {
      capture.warmupSecondsRemaining = Math.max(0, capture.warmupSecondsRemaining - frameSeconds);
      const warmupQueue = this.cesium?.performance.civilizationQueueTelemetry;
      const warmupCesium = this.cesium?.performance.cesiumStreamingTelemetry;
      const warmupQueueDepth =
        (warmupQueue?.roadTilesPending ?? 0) +
        (warmupQueue?.roadActivationsPending ?? 0) +
        (warmupQueue?.roadRenderBatchesPending ?? 0) +
        (warmupQueue?.buildingTilesPending ?? 0) +
        (warmupQueue?.buildingActivationsPending ?? 0) +
        (warmupQueue?.buildingAdmissionsPending ?? 0) +
        (warmupQueue?.buildingRepresentationsPending ?? 0) +
        (warmupQueue?.buildingChunksPending ?? 0) +
        (warmupCesium?.surfaceTilesPending ?? 0);
      if (
        capture.requireSettledQueues &&
        capture.warmupSecondsRemaining === 0 &&
        warmupQueueDepth > 0
      ) {
        // A benchmark labelled "settled" must not sample a half-materialized
        // world. The requested warm-up is a minimum; bounded queues own the
        // actual readiness gate.
        capture.settledQueueSeconds = 0;
        capture.warmupSecondsRemaining = Math.max(frameSeconds, 0.001);
      } else if (
        capture.requireSettledQueues &&
        capture.warmupSecondsRemaining === 0 &&
        capture.settledQueueSeconds < 2
      ) {
        // Avoid a transient zero between async batches. Require two continuous
        // seconds with every queue empty before taking the deep snapshot.
        capture.settledQueueSeconds += frameSeconds;
        capture.warmupSecondsRemaining = Math.max(frameSeconds, 0.001);
      }
      if (capture.warmupSecondsRemaining === 0 && !capture.civilizationSnapshotCaptured) {
        capture.civilizationSnapshotCaptured = true;
        // Warmup streamed and refined normally; the timed window measures those
        // settled representations with every lifecycle mutation switched off.
        if (
          capture.resolvedConfig?.isolationMode === "building-residency-frozen" ||
          capture.resolvedConfig?.isolationMode === "massing-only-frozen"
        ) {
          this.cesium?.performance.freezeBuildingLifecycle(true);
        }
        if (capture.requireSettledQueues) {
          // Stationary captures retain the deep resident snapshot. Moving
          // captures use only O(1) lifecycle telemetry: scanning every resident
          // map here both freezes the counts and injects allocation into motion.
          capture.civilizationSnapshot = this.cesium?.performance.civilizationTelemetry;
          capture.warmupSecondsRemaining = 0.5;
        }
      }
      if (capture.warmupSecondsRemaining === 0) {
        capture.churnBaseline = { ...(pending.frame.churnCounters ?? {}) };
      }
      const status = document.querySelector<HTMLPreElement>("[data-jl-benchmark-status]");
      if (status) {
        status.textContent = JSON.stringify({
          status: "warming",
          benchmark: capture.benchmark,
          warmupSecondsRemaining: capture.warmupSecondsRemaining,
          sampleSecondsRemaining: capture.sampleSecondsRemaining,
          worldPerfBenchmarkConfig: capture.resolvedConfig ?? null,
          capturedFrames: 0
        });
      }
      return;
    }
    if (!capture.civilizationSnapshotCaptured) {
      capture.civilizationSnapshotCaptured = true;
      if (capture.requireSettledQueues) {
        capture.civilizationSnapshot = this.cesium?.performance.civilizationTelemetry;
        capture.warmupSecondsRemaining = 0.5;
        return;
      }
    }
    if (capture.sampleStartedAtMs === undefined) {
      capture.sampleStartedAtMs = performance.now();
      capture.longTasks.length = 0;
    }
    capture.frames.push({ ...pending.frame, frameMs });
    capture.sampleSecondsRemaining = Math.max(0, capture.sampleSecondsRemaining - frameSeconds);
    if (capture.frames.length % 30 === 0) {
      const status = document.querySelector<HTMLPreElement>("[data-jl-benchmark-status]");
      if (status) {
        status.textContent = JSON.stringify({
          status: "running",
          benchmark: capture.benchmark,
          warmupSecondsRemaining: 0,
          sampleSecondsRemaining: capture.sampleSecondsRemaining,
          worldPerfBenchmarkConfig: capture.resolvedConfig ?? null,
          capturedFrames: capture.frames.length
        });
      }
    }
    const watchdogExpired = capture.sampleSecondsRemaining === 0;
    if (capture.completeAtRouteEnd) {
      if (!pending.routeComplete && !watchdogExpired) return;
    } else if (!watchdogExpired) {
      return;
    }
    const completionReason = pending.routeComplete
      ? "route-end"
      : capture.completeAtRouteEnd
        ? "route-watchdog"
        : "duration";
    const summary = summarizePerformanceBenchmark(
      capture.benchmark,
      capture.quality,
      capture.target,
      capture.frames,
      capture.churnBaseline
    );
    for (const entry of capture.longTaskObserver?.takeRecords() ?? []) {
      capture.longTasks.push({ startTime: entry.startTime, duration: entry.duration });
    }
    // Deep resident counts and bounded rebuild samples are useful context, but
    // collecting them during motion would perturb the benchmark. Snapshot them
    // once only after the timed interval has ended.
    const result = {
      ...summary,
      systemFrameSamples: capture.frames.map((frame) => ({
        frameIndex: frame.frameIndex ?? 0,
        completedAtMs: frame.completedAtMs ?? 0,
        frameMs: frame.frameMs,
        cpuMs: frame.cpuMs,
        cpuStages: frame.cpuStages ?? {},
        civilizationStages: frame.civilizationStages ?? {},
        cesiumGpuMs: frame.cesiumGpuMs ?? null,
        threeGpuMs: frame.threeGpuMs ?? null,
        cesiumCommands: frame.cesiumCommands ?? 0,
        cesiumPrimitives: frame.cesiumPrimitives ?? 0,
        streamingQueue: frame.streamingQueue,
        jsHeapBytes: frame.jsHeapBytes,
        routeDistanceMeters: frame.routeDistanceMeters ?? null,
        routeRegion: frame.routeRegion ?? null
      })),
      longTasks: {
        supported:
          typeof PerformanceObserver !== "undefined" &&
          PerformanceObserver.supportedEntryTypes.includes("longtask"),
        sampleStartedAtMs: capture.sampleStartedAtMs ?? null,
        entries: capture.longTasks.filter(
          (entry) => entry.startTime + entry.duration >= (capture.sampleStartedAtMs ?? 0)
        )
      },
      completionReason,
      routeCompleted: pending.routeComplete,
      route: this.debugPerformanceFlightTelemetry ?? null,
      worldPerfBenchmarkConfig: capture.resolvedConfig ?? null,
      actualTimeOfDay: this.atmosphere.timeOfDay,
      actualDayCycleEnabled: this.atmosphere.cycleEnabled,
      worldPerformanceIsolation: this.worldPerformanceIsolation,
      finalCivilization: this.cesium?.performance.civilizationTelemetry ?? null,
      finalWorldAttribution: this.cesium?.performance.civilizationAttributionTelemetry ?? null,
      finalCesiumStreaming: this.cesium?.performance.cesiumStreamingTelemetry ?? null
    };
    capture.longTaskObserver?.disconnect();
    this.benchmarkCapture = undefined;
    if (this.benchmarkVisibilityListener) {
      document.removeEventListener("visibilitychange", this.benchmarkVisibilityListener);
      this.benchmarkVisibilityListener = undefined;
    }
    if (isWorldPerfHarnessAvailable()) {
      let output = document.querySelector<HTMLPreElement>("[data-jl-benchmark-result]");
      if (!output) {
        output = document.createElement("pre");
        output.dataset.jlBenchmarkResult = "true";
        output.hidden = true;
        document.body.appendChild(output);
      }
      output.textContent = JSON.stringify(result);
      const status = document.querySelector<HTMLPreElement>("[data-jl-benchmark-status]");
      if (status) {
        status.textContent = JSON.stringify({
          status: "complete",
          benchmark: result.benchmark,
          sampleFrames: result.sampleFrames,
          worldPerfBenchmarkConfig: result.worldPerfBenchmarkConfig,
          capturedFrames: result.sampleFrames
        });
      }
    }
    window.dispatchEvent(new CustomEvent("jla-benchmark-complete", { detail: result }));
  }

  /**
   * Publish a terminal failure for the active (or refused) capture.
   *
   * A timed run is advanced by frame deltas, so a document that never renders
   * would otherwise leave the benchmark pending forever. Callers get the same
   * `jla-benchmark-complete` contract as a successful run.
   */
  private abortBenchmarkCapture(
    benchmark: string,
    reason: string,
    resolvedConfig?: WorldPerfBenchmarkConfig
  ): void {
    this.benchmarkCapture?.longTaskObserver?.disconnect();
    this.benchmarkCapture = undefined;
    if (this.benchmarkVisibilityListener) {
      document.removeEventListener("visibilitychange", this.benchmarkVisibilityListener);
      this.benchmarkVisibilityListener = undefined;
    }
    const result = {
      status: "error" as const,
      benchmark,
      error: reason,
      ...(resolvedConfig ? { worldPerfBenchmarkConfig: resolvedConfig } : {})
    };
    if (isWorldPerfHarnessAvailable()) {
      for (const attribute of ["status", "result"] as const) {
        const selector = `[data-jl-benchmark-${attribute}]`;
        let output = document.querySelector<HTMLPreElement>(selector);
        if (!output) {
          output = document.createElement("pre");
          if (attribute === "status") output.dataset.jlBenchmarkStatus = "true";
          else output.dataset.jlBenchmarkResult = "true";
          output.hidden = true;
          document.body.appendChild(output);
        }
        output.textContent = JSON.stringify(result);
      }
    }
    window.dispatchEvent(new CustomEvent("jla-benchmark-complete", { detail: result }));
  }

  private currentJsHeapBytes(): number | null {
    return (
      (
        performance as Performance & {
          memory?: { usedJSHeapSize?: number };
        }
      ).memory?.usedJSHeapSize ?? null
    );
  }

  private readonly onExhaustTuning = (event: CustomEvent<Partial<ExhaustTuning>>): void => {
    this.exhaust.setTuning(event.detail);
  };

  private readonly onResize = (): void => {
    this.renderer.resize();
    this.frameGovernor.reset();
    const size = new THREE.Vector2();
    this.renderer.renderer.getSize(size);
    this.sceneManager.resize(size.x, size.y);
    this.hangar.resize(size.x, size.y);
    this.pipeline.resize(size.x, size.y);
    // The HUD lives in CSS pixels, and the drawing buffer above does not: the
    // adaptive quality manager scales it under load. Cached here rather than
    // read per frame, because `clientWidth` is a layout read and the marker
    // path writes styles — alternating the two every frame is how a cheap
    // update turns into a forced synchronous reflow.
    const canvas = this.renderer.renderer.domElement;
    this.hudViewportWidth = canvas.clientWidth || window.innerWidth;
    this.hudViewportHeight = canvas.clientHeight || window.innerHeight;
  };

  /**
   * Project the velocity vector and drive the flight path marker directly.
   *
   * Runs every *rendered* frame, unlike the rest of the HUD. The camera pose is
   * already final by the time this is called, so the marker lands on the same
   * frame it describes rather than on the one after it.
   */
  private publishFlightPathMarker(): void {
    const velocity = this.player.state.velocity;
    if (!(velocity.lengthSq() > 4)) {
      publishFlightPathMarker(0, 0, false);
      return;
    }
    projectDirection(velocity, this.sceneManager.camera, this.flightPathPoint);
    // Off the edge of the frame it is not information, it is a symbol stuck to
    // the bezel. The visibility flag also covers "behind the camera", where the
    // projection is mathematically valid and completely wrong to draw.
    const visible =
      this.flightPathPoint.visible &&
      Math.abs(this.flightPathPoint.x) < 0.97 &&
      Math.abs(this.flightPathPoint.y) < 0.97;
    // NDC runs −1..1 across the full viewport, and its Y is up while the
    // screen's is down.
    publishFlightPathMarker(
      this.flightPathPoint.x * this.hudViewportWidth * 0.5,
      -this.flightPathPoint.y * this.hudViewportHeight * 0.5,
      visible
    );
  }

  /**
   * Render-local Y of the terrain surface directly beneath the aircraft.
   * Converting through geodetic keeps this correct anywhere on the planet.
   */
  private groundElevationBelowAircraft(): number {
    return this.groundSurfaceRenderYAt(this.player.position.x, this.player.position.z);
  }

  /**
   * Render-local Y of the terrain surface directly beneath a render-local
   * (x, z) point. This is THE terrain query — airport placement, spawn, camera
   * clearance and ground collision all go through it, so they can never
   * disagree about where the ground is. It converts render-local → geodetic →
   * the globe elevation provider → back to render-local Y, which is the only
   * coordinate space the visible globe tiles actually live in.
   */
  private groundSurfaceRenderYAt(x: number, z: number): number {
    const runwayHeight = runwaySurfaceHeightAt(x, z);
    if (runwayHeight !== null) return runwayHeight;
    const geo = this.origin.renderLocalToGeodetic(this.scratchQuery.set(x, 0, z));
    const elevation = this.groundElevationMSLAt(geo.latitude, geo.longitude);
    const surface = this.origin.geodeticToRenderLocal(
      { latitude: geo.latitude, longitude: geo.longitude, altitude: elevation },
      this.scratchSurface
    );
    return surface.y;
  }

  /** Prefer the height from the Cesium tile actually being drawn. */
  private groundElevationMSLAt(latitude: number, longitude: number): number {
    let elevation = this.world.groundElevationAt(latitude, longitude);
    const surface = this.cesium?.surface;
    if (surface) {
      Cartographic.fromDegrees(longitude, latitude, 0, this.cesiumGroundQuery);
      const cesiumElevation = surface.getHeight(this.cesiumGroundQuery);
      if (isPlausibleElevation(cesiumElevation)) elevation = cesiumElevation;
    }
    // The procedural provider can be wrong too — a partially built region, or a
    // NaN that has propagated — so the result is bounded either way rather than
    // trusted.
    return isPlausibleElevation(elevation)
      ? elevation
      : THREE.MathUtils.clamp(elevation || 0, MIN_TERRAIN_ELEVATION, MAX_TERRAIN_ELEVATION);
  }

  /**
   * Teleport anywhere on Earth. Development tool, but it exercises the exact
   * path a long flight would: re-anchor the origin, drop stale terrain, and let
   * streaming refill around the new position.
   */
  teleportTo(latitude: number, longitude: number, altitudeMetres = 3000): void {
    this.origin.rebase(geodeticToECEF({ latitude, longitude, altitude: altitudeMetres }));
    this.origin.setObserverGeodetic({ latitude, longitude, altitude: altitudeMetres });

    // The new origin *is* the aircraft position, so render-local is the origin.
    this.player.state.position.set(0, 0, 0);
    this.player.state.velocity
      .set(0, 0, 1)
      .applyQuaternion(this.player.state.orientation)
      .multiplyScalar(this.player.spec.takeoffSpeed * 1.6);
    this.player.state.landed = false;
    this.player.state.gearDown = false;
    this.player.state.crashed = false;
    this.player.state.throttle = 0.85;
    this.player.state.pilotThrottle = 0.85;

    this.world.resetTerrain();
    this.contrails.reset();
    this.resetSonicBoom();
    this.fire.reset();
    this.cameraController.snapTo(this.player);

    // Pull the destination's high-resolution DEM in immediately. Without this a
    // teleport to Everest arrives over coarse base-pyramid terrain and sharpens
    // only as the corridor streamer catches up.
    void this.world.warmTerrain(latitude, longitude);
  }

  /** Teleport by the stable ids in TeleportPresets (handy for visual QA). */
  teleportPreset(id: string, altitudeOverride?: number): boolean {
    const preset = TELEPORT_PRESETS.find((candidate) => candidate.id === id);
    if (!preset) return false;
    this.teleportTo(
      preset.coord.latitude,
      preset.coord.longitude,
      altitudeOverride ?? preset.coord.altitude
    );
    return true;
  }

  /** DEV/QA entry point that uses the full airport-installation path by code. */
  async teleportToAirportCode(code: string, altitudeMeters?: number): Promise<boolean> {
    if (!isWorldPerfHarnessAvailable()) return false;
    const normalized = code.trim().toUpperCase();
    if (!normalized) return false;
    const airports = this.catalogAirports.length
      ? this.catalogAirports
      : (await loadAirportCatalog()).airports;
    const airport = airports.find(
      (candidate) =>
        candidate.icao.toUpperCase() === normalized ||
        candidate.iata.toUpperCase() === normalized ||
        candidate.id.toUpperCase() === normalized
    );
    if (!airport) return false;
    await this.teleportToAirport(airport);
    if (altitudeMeters != null && Number.isFinite(altitudeMeters) && altitudeMeters > 0) {
      this.teleportTo(airport.latitude, airport.longitude, altitudeMeters);
    }
    return true;
  }

  /**
   * Start a reproducible DEV pose flight without changing the production flight
   * model. Each call rebuilds and rewinds the same Earth-fixed corridor, which
   * lets independent URL configurations compare identical motion.
   */
  startDebugPerformanceFlight(input: {
    route?: string;
    speedKnots: number;
    altitudeMeters: number;
    startDistanceKm?: number;
  }): boolean {
    if (!isWorldPerfHarnessAvailable()) return false;
    const route = (input.route ?? "egll-channel") as PerformanceFlightRoute;
    const waypoints = PERFORMANCE_FLIGHT_ROUTES[route];
    if (
      !waypoints ||
      !Number.isFinite(input.speedKnots) ||
      !Number.isFinite(input.altitudeMeters)
    ) {
      return false;
    }

    const points: MapPoint[] = [];
    for (let index = 0; index < waypoints.length - 1; index += 1) {
      const segment = greatCircleRoute(waypoints[index], waypoints[index + 1], 24).flat();
      points.push(...(index === 0 ? segment : segment.slice(1)));
    }
    if (points.length < 2) return false;

    const cumulativeMeters = [0];
    for (let index = 1; index < points.length; index += 1) {
      cumulativeMeters.push(
        cumulativeMeters[index - 1] +
          haversineDistance(
            { ...points[index - 1], altitude: 0 },
            { ...points[index], altitude: 0 }
          )
      );
    }
    const totalMeters = cumulativeMeters[cumulativeMeters.length - 1];
    const altitudeMeters = THREE.MathUtils.clamp(input.altitudeMeters, 150, 20_000);
    const debugFlight: DebugPerformanceFlight = {
      route,
      points,
      cumulativeMeters,
      totalMeters,
      distanceMeters: THREE.MathUtils.clamp((input.startDistanceKm ?? 0) * 1_000, 0, totalMeters),
      speedMetersPerSecond: THREE.MathUtils.clamp(input.speedKnots * 0.514444, 0, 800),
      altitudeMeters
    };
    this.debugPerformanceFlight = debugFlight;
    const start = this.performanceFlightPointAt(debugFlight.distanceMeters);
    this.teleportTo(start.latitude, start.longitude, altitudeMeters);
    this.debugFrozen = false;
    this.updateDebugPerformanceFlight(0);
    return true;
  }

  stopDebugPerformanceFlight(): void {
    this.debugPerformanceFlight = undefined;
  }

  /** Constant-time route state captured alongside each moving benchmark frame. */
  get debugPerformanceFlightTelemetry():
    | {
        route: PerformanceFlightRoute;
        distanceMeters: number;
        totalMeters: number;
        speedMetersPerSecond: number;
        altitudeMeters: number;
        region: "heathrow" | "london" | "east-london" | "coast" | "channel";
      }
    | undefined {
    const flight = this.debugPerformanceFlight;
    if (!flight) return undefined;
    const point = this.performanceFlightPointAt(flight.distanceMeters);
    const region =
      point.longitude >= 1.4 || point.latitude < 51.04
        ? "channel"
        : point.longitude >= 1.02
          ? "coast"
          : point.longitude >= 0.05
            ? "east-london"
            : point.longitude >= -0.2
              ? "london"
              : "heathrow";
    return {
      route: flight.route,
      distanceMeters: flight.distanceMeters,
      totalMeters: flight.totalMeters,
      speedMetersPerSecond: flight.speedMetersPerSecond,
      altitudeMeters: flight.altitudeMeters,
      region
    };
  }

  private performanceFlightPointAt(distanceMeters: number): MapPoint {
    const flight = this.debugPerformanceFlight;
    if (!flight) return { latitude: 51.4775, longitude: -0.4614 };
    const distance = THREE.MathUtils.clamp(distanceMeters, 0, flight.totalMeters);
    let low = 1;
    let high = flight.cumulativeMeters.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (flight.cumulativeMeters[middle] < distance) low = middle + 1;
      else high = middle;
    }
    const right = Math.max(1, low);
    const left = right - 1;
    const span = Math.max(1e-6, flight.cumulativeMeters[right] - flight.cumulativeMeters[left]);
    const blend = (distance - flight.cumulativeMeters[left]) / span;
    return {
      latitude: THREE.MathUtils.lerp(
        flight.points[left].latitude,
        flight.points[right].latitude,
        blend
      ),
      longitude: THREE.MathUtils.lerp(
        flight.points[left].longitude,
        flight.points[right].longitude,
        blend
      )
    };
  }

  private updateDebugPerformanceFlight(dt: number): void {
    const flight = this.debugPerformanceFlight;
    if (!flight) return;
    flight.distanceMeters = Math.min(
      flight.totalMeters,
      flight.distanceMeters + Math.max(0, dt) * flight.speedMetersPerSecond
    );
    const point = this.performanceFlightPointAt(flight.distanceMeters);
    const ahead = this.performanceFlightPointAt(
      Math.min(
        flight.totalMeters,
        flight.distanceMeters + Math.max(80, flight.speedMetersPerSecond)
      )
    );
    const position = this.origin.geodeticToRenderLocal(
      {
        ...point,
        altitude: flight.altitudeMeters
      },
      this.rebasePoint
    );
    this.origin.geodeticToRenderLocal(
      { ...ahead, altitude: flight.altitudeMeters },
      this.performanceFlightAhead
    );
    this.performanceFlightForward.subVectors(this.performanceFlightAhead, position);
    if (this.performanceFlightForward.lengthSq() < 1) {
      this.performanceFlightForward.copy(this.player.forwardVector);
    } else {
      this.performanceFlightForward.normalize();
    }
    const yaw = Math.atan2(this.performanceFlightForward.x, this.performanceFlightForward.z);
    this.performanceFlightOrientation.setFromAxisAngle(
      this.performanceFlightAhead.set(0, 1, 0),
      yaw
    );
    this.performanceFlightOrientationDelta
      .copy(this.performanceFlightOrientation)
      .multiply(this.rebaseRotation.copy(this.player.orientation).invert());
    this.player.rebaseFrame(position, this.performanceFlightOrientationDelta);

    const state = this.player.state;
    state.velocity.copy(this.performanceFlightForward).multiplyScalar(flight.speedMetersPerSecond);
    state.angularVelocity.set(0, 0, 0);
    state.airspeed = flight.speedMetersPerSecond;
    state.mach =
      flight.speedMetersPerSecond / Math.max(1, this.atmosphericState.speedOfSoundMetersPerSecond);
    state.verticalSpeed = 0;
    state.alpha = 0;
    state.beta = 0;
    state.gForce = 1;
    state.stalled = false;
    state.landed = false;
    state.gearDown = false;
    state.crashed = false;

    this.origin.setObserverRenderLocal(this.player.position);
    const groundMsl = this.groundElevationMSLAt(point.latitude, point.longitude);
    this.altitudeState = computeAltitudeState(
      flight.altitudeMeters + this.geoidSeparation,
      groundMsl + this.geoidSeparation
    );
    this.cameraController.setVelocityDirection(this.performanceFlightForward);
    this.cameraController.update(this.player, dt, this.groundElevationBelowAircraft());
  }

  /** Freeze the aircraft while terrain, imagery, weather and rendering continue. */
  setDebugFrozen(frozen: boolean): void {
    this.debugFrozen = frozen;
  }

  /** Pin a visual-QA time without enabling the broader capture preset. */
  setDebugTime(timeOfDay: number): void {
    if (!Number.isFinite(timeOfDay)) return;
    this.atmosphere.cycleEnabled = false;
    this.atmosphere.timeOfDay = ((timeOfDay % 1) + 1) % 1;
  }

  /** Deterministic clear daylight for visual terrain comparisons. */
  prepareDebugCapture(): void {
    this.debugFrozen = true;
    this.weather.setPreset("clear");
    this.atmosphere.cycleEnabled = false;
    this.atmosphere.timeOfDay = 0.34;
  }

  /** Development-only visual QA override applied from the capture query. */
  setDebugWeather(preset: string): void {
    this.debugWeatherLocked = true;
    this.weather.setPreset(preset);
  }

  /** Deterministic low/mid/high decks used only by visual-regression captures. */
  setDebugCloudProfile(profile: string): void {
    const layers: Record<string, { low: number; mid: number; high: number; label: string }> = {
      low: { low: 0.96, mid: 0.02, high: 0.01, label: "Low cumulus" },
      mid: { low: 0.03, mid: 0.94, high: 0.03, label: "Mid altostratus" },
      high: { low: 0.01, mid: 0.04, high: 0.96, label: "High cirrus" },
      mixed: { low: 0.78, mid: 0.58, high: 0.46, label: "Mixed cloud layers" }
    };
    const selected = layers[profile];
    if (!selected) return;
    this.debugWeatherLocked = true;
    this.weather.setObservation({
      label: `Cloud QA · ${selected.label}`,
      cloudiness: Math.max(selected.low, selected.mid, selected.high),
      lowCloudiness: selected.low,
      midCloudiness: selected.mid,
      highCloudiness: selected.high,
      cloudBaseAGL: profile === "low" ? 900 : 1_500,
      rainIntensity: 0,
      fogDensity: 0,
      turbidity: 4.2,
      windSpeed: 12,
      windDirection: 1.35,
      windGust: 15,
      lightning: 0,
      turbulence: 0.08
    });
    // Complete the diagnostic transition immediately; normal live observations
    // retain their 12-second meteorological crossfade.
    this.weather.update(60);
  }

  /** Cold, humid upper air for a deterministic persistent-contrail QA row. */
  prepareDebugContrailEnvironment(): void {
    this.debugWeatherLocked = true;
    this.weather.setObservation({
      label: "Persistent contrail QA",
      cloudiness: 0.18,
      lowCloudiness: 0.02,
      midCloudiness: 0.04,
      highCloudiness: 0.18,
      cloudBaseAGL: 8_500,
      rainIntensity: 0,
      fogDensity: 0,
      turbidity: 2.8,
      windSpeed: 22,
      windDirection: 1.1,
      windGust: 24,
      humidity: 0.94,
      lightning: 0,
      turbulence: 0.05
    });
    this.weather.update(60);
  }

  /** Seed one non-player wake close enough to exercise induced-flow physics. */
  prepareDebugWakeEncounter(): void {
    const airframe = airframeFor(this.player.spec);
    const emitterPosition = this.player.position
      .clone()
      .add(new THREE.Vector3(airframe.span * 0.32, 2, 0));
    this.wakeVortices.emit(
      {
        id: "qa-wake",
        position: emitterPosition,
        spanMeters: airframe.span,
        massKilograms: airframe.mass,
        airspeedMetersPerSecond: Math.max(90, this.player.state.airspeed),
        densityKilogramsPerCubicMeter: this.atmosphericState.densityKilogramsPerCubicMeter,
        loadFactor: 1,
        wind: this.atmosphericState.wind,
        turbulence: this.atmosphericState.turbulence,
        shearPerSecond: this.atmosphericState.verticalWindShearPerSecond
      },
      this.player.orientation,
      1
    );
  }

  /** Hold full reheat for deterministic exhaust visual-regression shots. */
  prepareDebugAfterburner(): void {
    this.debugFrozen = true;
    this.debugAfterburnerPreview = true;
    this.player.previewAfterburner(1);
  }

  setDebugCamera(mode: string): void {
    for (
      let i = 0;
      i < 4 && this.cameraController.mode.toLowerCase() !== mode.toLowerCase();
      i += 1
    ) {
      this.cameraController.cycle();
    }
    this.cameraController.snapTo(this.player);
  }

  setDebugCameraLook(yawDegrees: number, pitchDegrees: number): void {
    this.cameraController.snapTo(this.player);
    this.cameraController.setLookAngles(
      THREE.MathUtils.degToRad(Number.isFinite(yawDegrees) ? yawDegrees : 0),
      THREE.MathUtils.degToRad(Number.isFinite(pitchDegrees) ? pitchDegrees : 0)
    );
  }

  setDebugAircraftVisibility(visible: boolean): void {
    this.player.group.visible = visible;
  }

  /** Read-only environment snapshot for the explicit system-performance build. */
  getSystemRuntimeTruth() {
    const describeContext = (canvas: HTMLCanvasElement, role: "cesium" | "three") => {
      const context =
        (canvas.getContext("webgl2") as WebGL2RenderingContext | null) ??
        (canvas.getContext("webgl") as WebGLRenderingContext | null);
      if (!context) return { role, available: false };
      const debug = context.getExtension("WEBGL_debug_renderer_info");
      return {
        role,
        available: true,
        cssWidth: canvas.clientWidth,
        cssHeight: canvas.clientHeight,
        bufferWidth: canvas.width,
        bufferHeight: canvas.height,
        version: context.getParameter(context.VERSION) as string,
        shadingLanguageVersion: context.getParameter(context.SHADING_LANGUAGE_VERSION) as string,
        vendor: context.getParameter(context.VENDOR) as string,
        renderer: context.getParameter(context.RENDERER) as string,
        unmaskedVendor: debug
          ? (context.getParameter(debug.UNMASKED_VENDOR_WEBGL) as string)
          : null,
        unmaskedRenderer: debug
          ? (context.getParameter(debug.UNMASKED_RENDERER_WEBGL) as string)
          : null,
        attributes: context.getContextAttributes()
      };
    };
    const cesium = this.cesium;
    const cesiumCanvas = cesium?.viewer.canvas;
    const threeCanvas = this.renderer.renderer.domElement;
    return {
      userAgent: navigator.userAgent,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory:
        (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
      devicePixelRatio: window.devicePixelRatio,
      visibilityState: document.visibilityState,
      screen: {
        width: window.screen.width,
        height: window.screen.height,
        availWidth: window.screen.availWidth,
        availHeight: window.screen.availHeight,
        colorDepth: window.screen.colorDepth,
        pixelDepth: window.screen.pixelDepth
      },
      viewport: {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        approximateZoom: window.innerWidth > 0 ? window.outerWidth / window.innerWidth : null
      },
      cesium: cesium
        ? {
            useDefaultRenderLoop: cesium.viewer.useDefaultRenderLoop,
            targetFrameRate: cesium.viewer.targetFrameRate,
            resolutionScale: cesium.viewer.resolutionScale,
            drawingBufferWidth: cesium.viewer.scene.drawingBufferWidth,
            drawingBufferHeight: cesium.viewer.scene.drawingBufferHeight
          }
        : null,
      contexts: [
        ...(cesiumCanvas ? [describeContext(cesiumCanvas, "cesium")] : []),
        describeContext(threeCanvas, "three")
      ]
    };
  }

  /** Live planetary telemetry for the debug overlay. */
  getPlanetaryDebug() {
    const geo = this.origin.renderLocalToGeodetic(this.player.position);
    const ecef = this.origin.currentObserverECEF;
    return {
      latitude: geo.latitude,
      longitude: geo.longitude,
      altitudeMSL: geo.altitude,
      ecef: { x: ecef.x, y: ecef.y, z: ecef.z },
      renderLocal: this.player.position.toArray(),
      originECEF: this.origin.currentOriginECEF,
      rebases: this.rebaseCount,
      terrain: this.world.terrainStats,
      provider: this.world.terrainProviderName,
      liveEnvironment: this.planetaryState.liveEnvironment.telemetry,
      cloudCache: this.cloudObservationProvider.telemetry,
      cloudAuthority: this.cloudAuthoritySelection,
      oceanCache: this.world.planetaryTelemetry.ocean.oceanDataProvider
    };
  }

  /** DEV-only sequential teleport audit of provider/cache lifecycle. */
  async runLiveEnvironmentRouteQa(dwellMilliseconds = 500) {
    if (!import.meta.env.DEV) return null;
    const results = [];
    const boundedDwell = THREE.MathUtils.clamp(dwellMilliseconds, 100, 5_000);
    for (const point of PHASE_44_CERTIFICATION_ROUTE) {
      if (this.disposed) break;
      this.teleportTo(point.latitude, point.longitude, 11_582);
      this.weatherRefreshTimer = 0;
      const started = performance.now();
      const minimumDwellDeadline = started + boundedDwell;
      const deadline = started + Math.max(4_000, boundedDwell);
      do {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
        const liveEnvironment = this.planetaryState.liveEnvironment.telemetry;
        const cloudPending = this.cloudObservationProvider.telemetry.pending;
        const oceanPending = this.world.planetaryTelemetry.ocean.oceanDataProvider.regionalPending;
        if (
          performance.now() >= deadline ||
          (performance.now() >= minimumDwellDeadline &&
            liveEnvironment.revision !== null &&
            liveEnvironment.pending + cloudPending + oceanPending === 0)
        )
          break;
      } while (!this.disposed);
      const cloud = this.cloudAuthoritySelection;
      const ocean = this.world.planetaryTelemetry.ocean;
      results.push({
        name: point.name,
        latitude: point.latitude,
        longitude: point.longitude,
        cloud: {
          mode: cloud.mode,
          sources: cloud.sources,
          fallbackReason: cloud.fallbackReason,
          stateSource: this.cloudState.source
        },
        ocean: {
          source: ocean.oceanDataProvider.source,
          activeRegions: ocean.oceanDataProvider.activeRegions,
          nextRegion: ocean.oceanDataProvider.nextRegion,
          residentRegions: ocean.oceanDataProvider.residentRegions,
          appearanceValidAt: ocean.oceanDataProvider.appearanceValidAt,
          waveValidAt: ocean.oceanDataProvider.waveValidAt,
          currentValidAt: ocean.oceanDataProvider.currentValidAt,
          residentBytes: ocean.oceanDataProvider.residentBytes
        },
        atmosphere: {
          source: this.atmosphericState.flowSource,
          validAt: this.atmosphericState.flowValidAt,
          temperatureKelvin: this.atmosphericState.temperatureKelvin,
          pressurePascals: this.atmosphericState.pressurePascals
        },
        canvases: document.querySelectorAll("canvas").length
      });
    }
    return {
      revision: this.planetaryState.liveEnvironment.telemetry.revision,
      results,
      cloudCache: this.cloudObservationProvider.telemetry,
      oceanCache: this.world.planetaryTelemetry.ocean.oceanDataProvider
    };
  }

  private readonly scratchSurface = new THREE.Vector3();
  private readonly scratchQuery = new THREE.Vector3();
  /** Separate from `scratchQuery`, which is live inside the ground query itself. */
  private readonly scratchGroundPoint = new THREE.Vector3();
  private readonly cesiumGroundQuery = new Cartographic();
  private readonly scratchPrefetch = new THREE.Vector3();
  private readonly scratchCorridorVel = new THREE.Vector3();
  private readonly scratchCorridorUp = new THREE.Vector3();
  /** Reused so corridor prediction allocates nothing per frame. */
  /** Latest resolved destination/heading, fed to semantic route warming. */
  /** Most recent spawn near-field warm outcome, surfaced in DEV telemetry. */
  private spawnWorldResult?: SpawnWorldResult;

  private readonly semanticNavigation: {
    destinationLatitude?: number;
    destinationLongitude?: number;
    headingDegrees?: number;
  } = {};

  private readonly corridorECEF: ECEFCoord[] = Array.from({ length: CORRIDOR_SAMPLES }, () => ({
    x: 0,
    y: 0,
    z: 0
  }));
  /** Near-flight prediction followed by the next samples of a known Zen route. */
  private readonly streamingCorridorECEF: ECEFCoord[] = Array.from(
    { length: CORRIDOR_SAMPLES + ZEN_CORRIDOR_AHEAD },
    () => ({ x: 0, y: 0, z: 0 })
  );

  /**
   * Cached canonical altitude state, recomputed each flight frame.
   * All systems that need altitude must read from here.
   */
  private altitudeState: AltitudeState = {
    altitudeMSL: 0,
    terrainElevationMSL: 0,
    altitudeAGL: 0,
    radarAltitude: 0
  };

  private readonly update = (dt: number, elapsed: number, rawDt: number): void => {
    if (isWorldPerfHarnessAvailable()) {
      // Keep the live-QA handle authoritative across React StrictMode/HMR
      // cleanup races. Browser acceptance uses it to pose the camera and pulse
      // a deterministic turn; production never exposes the instance.
      (window as unknown as Record<string, unknown>).__JL = this;
    }
    // rAF supplies the display interval for the callback that completed just
    // before this one. A hidden-page interval has no usable display cadence;
    // drop that boundary and hold the deterministic route until the next one.
    const benchmarkIntervalVisible = document.visibilityState === "visible";
    const validBenchmarkInterval = benchmarkIntervalVisible && !this.benchmarkVisibilityInterrupted;
    if (validBenchmarkInterval) this.finalizePendingBenchmarkFrame(rawDt * 1000);
    else if (this.benchmarkCapture) this.benchmarkCapture.pendingFrame = undefined;
    if (benchmarkIntervalVisible && this.benchmarkVisibilityInterrupted) {
      this.benchmarkVisibilityInterrupted = false;
    }
    const frameStartedAt = performance.now();
    const cpuStages: Partial<Record<PerformanceCpuStage, number>> | undefined = this
      .benchmarkCapture
      ? {}
      : undefined;
    const heapAtFrameStart = cpuStages ? this.currentJsHeapBytes() : null;
    let stageStartedAt = frameStartedAt;
    this.frameGovernor.observeDisplayFrame(rawDt * 1000);
    const store = useGameStore.getState();
    const controls = this.input.sample(dt);

    if (controls.pauseToggle && store.phase === "flying") {
      // Hand the cursor back so the pause menu is clickable. Esc already breaks
      // the pointer lock itself, but pausing from the gamepad or a touch button
      // would otherwise leave the pointer captured behind the menu.
      this.input.releasePointer();
      store.togglePause();
    }

    const active = store.phase === "flying" && !store.paused;
    if (cpuStages) cpuStages.input = performance.now() - stageStartedAt;

    if (store.phase === "menu" && !this.launchPreparing) {
      // One deliberate interior shot owns the menu. The globe, weather,
      // terrain, clouds and flight post-processing are neither advanced nor
      // drawn behind this opaque scene.
      this.hangar.update(elapsed);
      // The menu is where the theme is stated in full, and the score is
      // scheduled a bar ahead from whichever loop is running — so it needs
      // pumping here too, not only in flight. Skipping it left the sustained
      // layers droning under a hangar with no melody over them.
      this.audio.updateMenu();
      this.performance.update(dt);
      this.renderer.scheduleShadowUpdate(dt, true);
      this.renderer.renderer.render(this.hangar.scene, this.hangar.camera);
      return;
    }

    stageStartedAt = performance.now();
    if (!this.systemCesiumFloor) this.updateAtmosphere(dt, elapsed);
    if (cpuStages) cpuStages.atmosphere = performance.now() - stageStartedAt;

    stageStartedAt = performance.now();
    if (active && !this.debugFrozen && !this.airportTransitioning) {
      // The certification pose must cover wall-clock distance even on the long
      // frames it is measuring. Production physics keeps the loop's clamped
      // `dt`; only this DEV driver uses raw visible display time.
      if (this.debugPerformanceFlight) {
        const capture = this.benchmarkCapture;
        let routeDt = 0;
        if (validBenchmarkInterval) {
          if (!capture) routeDt = Math.max(0, rawDt);
          else if (capture.warmupSecondsRemaining <= 0) {
            // The first sampled callback is rendered at the exact requested
            // route start. Its own display interval advances the next pose.
            if (capture.routeReleased) routeDt = Math.max(0, rawDt);
            else capture.routeReleased = true;
          }
        }
        this.updateDebugPerformanceFlight(routeDt);
      } else {
        this.updateFlight(dt, controls, store);
      }
    } else {
      if (this.debugAfterburnerPreview) this.player.previewAfterburner(1);
      const geo = this.origin.renderLocalToGeodetic(this.player.position);
      this.altitudeState = computeAltitudeState(
        geo.altitude + this.geoidSeparation,
        this.groundElevationMSLAt(geo.latitude, geo.longitude) + this.geoidSeparation
      );
      // Idle: drift the camera around the parked aircraft for the menu shot.
      this.cameraController.update(this.player, dt, this.groundElevationBelowAircraft());
    }
    if (cpuStages) cpuStages.flight = performance.now() - stageStartedAt;

    stageStartedAt = performance.now();
    this.performance.update(dt);
    // The governor controls visual admission only. Fixed-step flight physics
    // remains owned by GameLoop and is intentionally untouched.
    const civilizationQueue = this.cesium?.performance.civilizationQueueTelemetry;
    if (cpuStages) cpuStages.governorInputs = performance.now() - stageStartedAt;
    stageStartedAt = performance.now();
    const renderBudget = active
      ? this.frameGovernor.update({
          frameMs: rawDt * 1000,
          cpuMs: this.frameCpuEmaMs,
          gpuMs: concurrentGpuPressureMs(
            this.cesiumGpuTimer?.milliseconds,
            this.threeGpuTimer?.milliseconds
          ),
          streamingQueue:
            (civilizationQueue?.roadTilesPending ?? 0) +
            (civilizationQueue?.roadActivationsPending ?? 0) +
            (civilizationQueue?.roadRenderBatchesPending ?? 0) +
            (civilizationQueue?.buildingTilesPending ?? 0) +
            (civilizationQueue?.buildingActivationsPending ?? 0) +
            (civilizationQueue?.buildingAdmissionsPending ?? 0) +
            (civilizationQueue?.buildingRepresentationsPending ?? 0) +
            (civilizationQueue?.buildingChunksPending ?? 0),
          memoryPressure: (() => {
            const memory = (
              performance as Performance & {
                memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number };
              }
            ).memory;
            return memory?.usedJSHeapSize && memory.jsHeapSizeLimit
              ? memory.usedJSHeapSize / memory.jsHeapSizeLimit
              : 0;
          })()
        })
      : this.frameGovernor.state.budget;
    if (cpuStages) cpuStages.governor = performance.now() - stageStartedAt;
    stageStartedAt = performance.now();
    if (active && this.renderer.setRenderScale(renderBudget.resolutionScale)) {
      // The CSS viewport and cameras did not change. Refresh only the
      // pixel-ratio-dependent post targets; a full resize would also reset the
      // governor that just requested this scale.
      const size = new THREE.Vector2();
      this.renderer.renderer.getSize(size);
      this.pipeline.resize(size.x, size.y);
    }
    if (cpuStages) cpuStages.renderScale = performance.now() - stageStartedAt;
    stageStartedAt = performance.now();
    this.hudTimer += dt;
    if (!this.systemCesiumFloor && this.hudTimer >= HUD_UPDATE_INTERVAL) {
      // Pass the real elapsed interval, not the nominal one: the track-rate
      // derivative inside is per-second, and a slow frame stretching the
      // publish gap must not read as the flight path turning slower.
      this.publishHud(this.hudTimer);
      this.hudTimer = 0;
    }
    // …and the one symbol that must not wait for that timer. Every rendered
    // frame, straight at the DOM node, no React reconciliation. See
    // `HudMarkerChannel` for why the flight path marker is the exception and
    // why the rest of the HUD is emphatically not.
    if (!this.systemCesiumFloor) this.publishFlightPathMarker();
    if (cpuStages) cpuStages.hud = performance.now() - stageStartedAt;

    // Cesium draws first, underneath: it owns the world and the sky. The
    // Three.js pass then composites the aircraft and effects over it.
    this.renderCesium(cpuStages);
    // World diagnostics remain live while visual-QA poses pause flight
    // integration; streaming and rendering are intentionally still running.
    const threeStartedAt = performance.now();
    if (!this.systemCesiumFloor) {
      this.threeGpuTimer?.begin();
      this.pipeline.render(this.sceneManager.scene, this.sceneManager.camera);
      this.threeGpuTimer?.end();
    }
    const threeCpuMs = performance.now() - threeStartedAt;
    this.threeCpuEmaMs = this.ema(this.threeCpuEmaMs, threeCpuMs);
    if (cpuStages) cpuStages.threeRender = threeCpuMs;
    stageStartedAt = performance.now();
    // The render-layer panel reads command/primitive/triangle counts to attribute a layer's
    // draw cost, so it needs the same telemetry the dev panel does.
    if (
      !this.systemCesiumFloor &&
      (this.settings.devTelemetry || this.settings.renderLayersPanel)
    ) {
      this.publishTelemetry(controls, store);
    }
    if (cpuStages) cpuStages.telemetry = performance.now() - stageStartedAt;
    const frameCpuMs = performance.now() - frameStartedAt;
    this.frameCpuEmaMs = this.ema(this.frameCpuEmaMs, frameCpuMs);
    this.queueBenchmarkFrame(frameCpuMs, cpuStages, heapAtFrameStart);
  };

  /** Point the Cesium camera at the Three.js camera's pose, then draw the globe. */
  private renderCesium(cpuStages?: Partial<Record<PerformanceCpuStage, number>>): void {
    const cesium = this.cesium;
    const bridge = this.cesiumBridge;
    if (!cesium || !bridge || cesium.viewer.isDestroyed()) return;
    const prepareStartedAt = performance.now();

    const camera = this.sceneManager.camera;
    camera.updateMatrixWorld();
    // Three's camera looks down its local -Z, with +Y up.
    this.cesiumForward.set(0, 0, -1).applyQuaternion(camera.quaternion);
    this.cesiumUp.set(0, 1, 0).applyQuaternion(camera.quaternion);

    const pose = this.cesiumPose;
    pose.position.x = camera.position.x;
    pose.position.y = camera.position.y;
    pose.position.z = camera.position.z;
    pose.forward.x = this.cesiumForward.x;
    pose.forward.y = this.cesiumForward.y;
    pose.forward.z = this.cesiumForward.z;
    pose.up.x = this.cesiumUp.x;
    pose.up.y = this.cesiumUp.y;
    pose.up.z = this.cesiumUp.z;
    pose.fovYRadians = THREE.MathUtils.degToRad(camera.fov);
    pose.aspect = camera.aspect;

    // Browser hosts can temporarily collapse an inactive canvas to 0×0 while
    // the game loop is still alive. Cesium's globe-depth framebuffer rejects a
    // zero-sized texture, so wait for the next drawable frame instead of
    // turning a normal tab/pane transition into a persistent render failure.
    const cesiumCanvas = cesium.viewer.canvas;
    if (cesiumCanvas.clientWidth <= 0 || cesiumCanvas.clientHeight <= 0) return;

    // Cesium sizes its drawing buffer from the canvas's CSS box inside
    // `resize()`, which its *default* render loop would normally call. We drive
    // rendering ourselves, so we must call it — without this the buffer stays
    // 0x0 and the globe renders as solid black behind the aircraft. It early-
    // outs when the size is unchanged, so this is cheap per frame.
    cesium.viewer.resize();
    if (
      cesiumCanvas.width <= 0 ||
      cesiumCanvas.height <= 0 ||
      cesium.viewer.scene.drawingBufferWidth <= 0 ||
      cesium.viewer.scene.drawingBufferHeight <= 0
    )
      return;

    // Keep Cesium's sun on the simulation's clock, not the wall clock. Rebuilt
    // only when the minute changes: it allocates a Date, and the sun does not
    // move perceptibly faster than that.
    const minuteOfDay = Math.floor(this.atmosphere.timeOfDay * 1440);
    if (minuteOfDay !== this.cesiumClockMinute) {
      this.cesiumClockMinute = minuteOfDay;
      setCesiumLocalTime(
        cesium.viewer,
        this.atmosphere.timeOfDay,
        this.origin.currentRefGeodetic.longitude
      );
    }

    bridge.sync(pose, this.origin.currentOriginECEF, this.origin.currentRefGeodetic);
    const semanticPrefetch = [3, 6, CORRIDOR_SAMPLES - 1].map((index, priority) => {
      const point = ecefToGeodetic(this.corridorECEF[index]);
      return { latitude: point.latitude, longitude: point.longitude, priority: priority + 1 };
    });
    const performanceRouteEnd = this.debugPerformanceFlight?.points.at(-1);
    const semanticNavigation = performanceRouteEnd
      ? {
          destinationLatitude: performanceRouteEnd.latitude,
          destinationLongitude: performanceRouteEnd.longitude,
          headingDegrees: ((this.player.heading * 180) / Math.PI + 360) % 360
        }
      : this.semanticNavigation;
    cesium.performance.updateFlightState({
      altitudeMeters: this.altitudeState.altitudeAGL,
      speedMetersPerSecond: this.player.state.velocity.length(),
      dayFraction: this.atmosphere.timeOfDay,
      nightFactor: 1 - this.atmosphericState.dayFactor,
      atmosphericScatter: Math.max(
        this.atmosphericState.atmosphericDensity,
        this.atmosphericState.cloudCoverage * 0.55,
        this.atmosphericState.precipitation * 0.8
      ),
      quality: this.settings.quality,
      renderBudget: this.frameGovernor.state.budget,
      predictedPositions: semanticPrefetch,
      // Route-ahead semantic warming reads the destination the player already
      // chose. No flight plan is synthesised: when they deviate, the next
      // evaluation simply re-derives the corridor from where they now are.
      navigation: semanticNavigation
    });
    // Share the example-inspired height/noise fog with Cesium's world pass.
    // Cesium uses a different density scale, hence the bounded conversion.
    cesium.viewer.scene.fog.density = THREE.MathUtils.clamp(
      cesiumFogDensityForAltitude(this.atmosphere.getFogDensity(), this.altitudeState.altitudeAGL),
      0.0000001,
      0.003
    );
    this.world.setRenderBlend(0);
    if (this.activeCatalogAirport) this.airport.group.visible = false;
    const observer = this.origin.currentObserverGeodetic;
    cesium.airports.updateNearby(observer.latitude, observer.longitude);
    cesium.airports.setNightState(
      1 - this.atmosphericState.dayFactor,
      this.frameGovernor.state.budget.airportLightDetailRadius,
      Math.max(
        this.atmosphericState.atmosphericDensity,
        this.atmosphericState.cloudCoverage * 0.55,
        this.atmosphericState.precipitation * 0.8
      ),
      cesium.performance.imageryTelemetry.groundMetresPerPixel
    );
    cesium.airports.setLightVisibility(
      ["final", "airport-lights-only"].includes(cesium.performance.civilizationDebug) &&
        ![
          "base",
          "roads-basic",
          "no-airport-lights",
          "system-no-civilization-visuals",
          "system-base-cesium",
          "system-minimal-cesium"
        ].includes(this.worldPerformanceIsolation)
    );
    if (!this.cesiumGpuTimer) {
      const context = cesium.viewer.scene.canvas.getContext("webgl2");
      if (context) this.cesiumGpuTimer = new WebGlGpuTimer(context);
    }
    const cesiumStartedAt = performance.now();
    if (cpuStages) cpuStages.cesiumPrepare = cesiumStartedAt - prepareStartedAt;
    this.cesiumGpuTimer?.begin();
    cesium.viewer.render();
    this.cesiumGpuTimer?.end();
    const cesiumCpuMs = performance.now() - cesiumStartedAt;
    if (cpuStages) cpuStages.cesiumRender = cesiumCpuMs;
    this.cesiumCpuEmaMs = this.ema(this.cesiumCpuEmaMs, cesiumCpuMs);
  }

  private ema(previous: number, sample: number): number {
    return previous > 0 ? previous + (sample - previous) * 0.12 : sample;
  }

  private updateFlight(
    dt: number,
    controls: ReturnType<InputManager["sample"]>,
    store: ReturnType<typeof useGameStore.getState>
  ): void {
    const zenActive = store.zenFlight.active && this.zenTarget !== null;
    if (!zenActive && controls.gearToggle) {
      this.player.gearDown = !this.player.gearDown;
      this.gearOverrideTimer = GEAR_MANUAL_OVERRIDE_SECONDS;
    }
    if (controls.cameraToggle) this.cameraController.cycle();
    if (controls.lawCycle) {
      // L switches between the two laws it makes sense to fly in. It no longer
      // reaches Direct: that is Shift, it is momentary, and a key that could
      // leave the aircraft permanently in it would undo the whole point of
      // making it a mode you hold.
      store.updateSettings({
        controlLaw: effectiveControlLaw(this.settings) === "assisted" ? "realistic" : "assisted",
        // Clear the development pin if it is set, so the key always does what
        // it says rather than silently doing nothing.
        flyByWire: true
      });
    }
    // Free-look and zoom are deltas drained from the pointer-lock stream.
    this.cameraController.look(controls.lookX, controls.lookY);
    this.cameraController.zoomBy(controls.zoom);
    if (!zenActive && controls.resetRequest) this.launchFlight();

    // The touch stick's horizontal axis follows the active law: trajectory
    // steering in Assisted, roll in Realistic (and under a held Shift, whose
    // law is Direct in all but name). Same visual stick, different control law
    // underneath — which is the entire difference between the three mobile
    // control systems. Decided here because the law is the Game's knowledge,
    // not the input layer's.
    this.input.setTouchStickMode(
      effectiveControlLaw(this.settings) === "assisted" && !controls.directLaw
        ? "trajectory"
        : "attitude"
    );

    let input: FlightInput;
    if (zenActive && this.zenTarget) {
      const geo = this.origin.renderLocalToGeodetic(this.player.position);
      let heading = ((this.player.heading * 180) / Math.PI) % 360;
      if (heading < 0) heading += 360;
      const nav = this.navSystem.compute(geo, heading);
      if (this.zenTarget.mode === "airport" && nav.distanceMetres < 90_000) {
        this.prepareZenDestination();
      }
      const command = this.zenAutopilot.update({
        mode: this.zenTarget.mode,
        dt,
        speed: this.player.state.airspeed,
        takeoffSpeed: this.player.spec.takeoffSpeed,
        throttle: this.player.state.throttle,
        landed: this.player.state.landed,
        altitudeAGL: this.altitudeState.altitudeAGL,
        verticalSpeed: this.player.state.verticalSpeed,
        headingDeg: heading,
        bearingDeg: nav.bearingDeg,
        // Departure runway while the aircraft is still leaving, arrival runway
        // once it is inbound. One field, two different airports, and handing
        // over the wrong one is a centreline hold pointed at another continent.
        runwayHeadingDeg:
          this.zenAutopilot.currentPhase === "takeoff" || this.zenAutopilot.currentPhase === "climb"
            ? this.departureHeadingDeg
            : this.zenTarget.airport?.runways[0]?.heading,
        distanceMeters: nav.distanceMetres,
        rollDeg: (this.player.roll * 180) / Math.PI,
        mach: this.player.state.mach
      });
      input = command.input;
      this.player.gearDown = command.gearDown;
      this.zenProgress = command.progress;
      this.zenMessage = command.message;
      if (command.phase !== this.zenLastPhase) {
        this.zenLastPhase = command.phase;
        // Zen's opener is a low, fast pass on the burner, watched from outside
        // the aeroplane. That is the one moment in the game where the player
        // hears their own aircraft go past rather than sitting inside it, so
        // it gets the recorded pass instead of the cockpit engine alone.
        if (command.phase === "flyby") this.audio.playFlyby(true);
        store.updateZenFlight({
          phase: command.phase,
          progress: command.progress,
          message: command.message
        });
      }
    } else {
      input = {
        pitch: controls.pitch,
        roll: controls.roll,
        yaw: controls.yaw,
        turn: controls.turn,
        throttle: controls.throttle,
        pitchTrim: controls.pitchTrim,
        brake: controls.brake,
        afterburner: controls.afterburner,
        directLaw: controls.directLaw
      };
    }

    // Flight school: the director observes every practice frame, and during a
    // demonstration it owns the stick through the same FlightInput contract
    // the player and the Zen autopilot use. No transform is ever written.
    let trainingDemo = false;
    if (!zenActive && this.trainingDirector.active) {
      const geo = this.origin.renderLocalToGeodetic(this.player.position);
      let heading = ((this.player.heading * 180) / Math.PI) % 360;
      if (heading < 0) heading += 360;
      const nav = this.navSystem.compute(geo, heading);
      const trainingUpdate = this.trainingDirector.update({
        dt,
        speed: this.player.state.airspeed,
        altitudeAGL: this.altitudeState.altitudeAGL,
        verticalSpeed: this.player.state.verticalSpeed,
        pitchDeg: (this.player.pitch * 180) / Math.PI,
        rollDeg: (this.player.roll * 180) / Math.PI,
        headingDeg: heading,
        gForce: this.player.state.gForce,
        alphaDeg: (this.player.state.alpha * 180) / Math.PI,
        stalled: this.player.state.stalled,
        landed: this.player.state.landed,
        throttle: this.player.state.throttle,
        gearDown: this.player.gearDown,
        directLaw: effectiveControlLaw(this.settings) === "direct" || input.directLaw,
        takeoffSpeed: this.player.spec.takeoffSpeed,
        runwayHeadingDeg: this.activeCatalogAirport?.runways[0]?.heading,
        localizerDev: nav.localizerDev,
        glideslopeDev: nav.glideslopeDev
      });
      if (trainingUpdate) {
        if (trainingUpdate.input) {
          input = trainingUpdate.input;
          trainingDemo = true;
        }
        this.publishTraining(trainingUpdate, store);
      }
    }

    const config: FlightConfig = {
      law: effectiveControlLaw(this.settings),
      envelopeProtection: this.settings.envelopeProtection,
      infiniteFuel: this.settings.infiniteFuel,
      crashesEnabled: this.settings.crashesEnabled,
      routeAutopilot: zenActive || trainingDemo
    };

    const weather = this.weather.current;
    // Zen is a presentation-quality ride. Real weather remains visible, but
    // gusts do not force the autopilot into continuous corrective oscillation.
    const flightWindScale = zenActive ? 0 : 1;
    // One sampled 3D flow for physics and effects. The flight model subtracts
    // this vector exactly once to obtain air-relative velocity.
    this.wind.copy(this.atmosphericState.wind).multiplyScalar(flightWindScale);
    const airframe = airframeFor(this.player.spec);
    const wakeEncounter = this.wakeVortices.sampleEncounter(
      this.player.position,
      airframe.span,
      "player"
    );
    this.wakeEncounterStrength = wakeEncounter.strength;
    this.wakeFlow.set(0, wakeEncounter.verticalVelocityMetersPerSecond, 0);
    this.aeroWind.copy(this.wind).add(this.wakeFlow);

    // Ground height is a *planetary* query now: render-local → geodetic →
    // provider elevation → back to render-local Y. The old flat getTerrainHeight
    // took raw XZ, which only had meaning in the abandoned flat world.
    let ground = this.groundElevationBelowAircraft();
    const playerGeoBefore = this.origin.renderLocalToGeodetic(this.player.position);
    this.player.update(input, config, this.aeroWind, ground, dt, playerGeoBefore.altitude, {
      windWorld: this.aeroWind,
      wakeInducedFlowWorld: this.wakeFlow,
      wakeRollRateRadiansPerSecond: wakeEncounter.rollRateRadiansPerSecond,
      wakeStrength: wakeEncounter.strength,
      densityKilogramsPerCubicMeter: this.atmosphericState.densityKilogramsPerCubicMeter,
      pressurePascals: this.atmosphericState.pressurePascals,
      temperatureKelvin: this.atmosphericState.temperatureKelvin,
      speedOfSoundMetersPerSecond: this.atmosphericState.speedOfSoundMetersPerSecond,
      relativeHumidity: this.atmosphericState.humidity,
      turbulence: this.atmosphericState.turbulence,
      precipitation: this.atmosphericState.precipitation,
      icingRisk: this.atmosphericState.icingRisk,
      source: "atmospheric-flow"
    });
    if (this.origin.setObserverRenderLocal(this.player.position)) {
      // The old value was a Y coordinate in the previous tangent frame. Using
      // it after a rebase corrupts AGL and camera clearance for one frame,
      // producing a visible vertical kick even when every object was rebased.
      ground = this.groundElevationBelowAircraft();
    }

    // Update canonical altitude state for all consumers.
    //
    // Terrain comes from the same render-local ground the physics just rested
    // the aircraft on, converted back to geodetic — *not* from a second,
    // independent `groundElevationMSLAt` sample. Those two disagreed badly:
    // `globe.getHeight()` answers from whichever tile happens to be resident,
    // so while the field's tiles were still streaming it returned −255 m at
    // KJFK and the HUD reported 227 ft AGL for an aeroplane parked on the
    // runway. Everything downstream — the gear automation, contrails, cloud
    // and camera clearance — believed it.
    const playerGeo = this.origin.renderLocalToGeodetic(this.player.position);
    const groundGeo = this.origin.renderLocalToGeodetic(
      this.scratchGroundPoint.set(this.player.position.x, ground, this.player.position.z)
    );
    this.altitudeState = computeAltitudeState(
      playerGeo.altitude + this.geoidSeparation,
      groundGeo.altitude + this.geoidSeparation
    );

    if (!zenActive) this.updateAutomaticGear(dt);

    // ── Buffet ───────────────────────────────────────────────────────────────
    // Turbulence shakes the camera, not the aircraft — buffet you can see is
    // more legible than buffet that fights your inputs.
    //
    // The stall multiplier is faded out under the manoeuvre law, and that is a
    // deliberate distinction rather than a fudge. An *unexpected* stall is
    // information the player needs and the shudder is how they get it. A Cobra
    // is not an unexpected stall: it is a deliberate excursion deep past the
    // stall, held for a second or more, and applying the surprise cue to it
    // meant the camera shook hardest during exactly the manoeuvres that most
    // need to stay readable. Ordinary turbulence still comes through.
    const maneuverBlend = this.player.dynamics.telemetry.directBlend;
    const stallBuffet = THREE.MathUtils.lerp(2.2, 0.6, maneuverBlend);
    const buffet = weather.turbulence * (this.player.state.stalled ? stallBuffet : 0.6);
    // Turbulence is not shown by shaking the camera. It was worth a continuous
    // impulse every frame the weather was rough, which is the same sustained
    // positional noise the manoeuvre buffet was, and it is the other half of what
    // read as the image juddering. The aircraft still gets pushed around by the
    // wind — that is in the flight model, where it belongs and where the player
    // feels it through the controls.
    void buffet;
    this.cameraController.setManeuverBlend(zenActive ? 0 : maneuverBlend);

    // ── Manoeuvre authority ──────────────────────────────────────────────────
    // A stunt is only scored inside a session somebody claimed. For the player
    // that claim is Shift — the same key that engages the manoeuvre law — so
    // holding a control forever in Normal Law can never produce a stunt, and
    // every score is something the pilot deliberately went and got. The AI
    // claims it explicitly while demonstrating, which is why Zen and the flight
    // school can still fly a Cobra without handing the player a free one.
    const maneuverSource: ManeuverSource = zenActive ? "zen" : trainingDemo ? "training" : "player";

    // ── The one derived reading everything downstream shares ─────────────────
    // Built here, once, from the flight state and the control law's own
    // telemetry. The detector classifies from it, the camera frames from it and
    // the telemetry panel prints it — so there is exactly one answer to "what is
    // the aircraft doing", and none of the three can disagree with the others.
    const telemetry = this.player.dynamics.telemetry;
    const snapshot = this.maneuverObserver.update(
      this.player.state,
      this.player.spec,
      telemetry,
      {
        command: {
          pitch: input.pitch,
          roll: input.roll,
          yaw: input.yaw,
          turn: input.turn ?? 0
        },
        brakeHeld: input.brake,
        directHeld: input.directLaw,
        altitudeMSL: this.altitudeState.altitudeMSL,
        altitudeAGL: this.altitudeState.altitudeAGL,
        source: maneuverSource,
        sessionActive: this.stunts.scoring,
        sessionId: this.stunts.maneuverAuthority.sessionId
      },
      dt
    );

    // ── Who claimed this manoeuvre ───────────────────────────────────────────
    // Three ways in, and the third is new.
    //
    // Shift is the player's explicit claim, and a genuine Tactical Break is the
    // second. Requiring one of those two meant a physically completed roll,
    // loop, inverted pass or high-g turn — flown properly, in Realistic, with
    // nothing but the pilot's own hands — could not be recognised at all. That
    // made Direct Law the *definition* of aerobatics rather than the hardest
    // way to do them, and left two-thirds of the aircraft's repertoire worth
    // nothing.
    //
    // So the third claim is the aircraft itself: measured, deliberate
    // manoeuvring, taken from the snapshot rather than from any key. Ordinary
    // flight and turbulence cannot reach it — it wants real rotation, real
    // load, real bank or a real departure — and the regime multiplier still
    // pays a Direct-law manoeuvre far more than an assisted one. The detector
    // continues to observe; nothing here creates a manoeuvre.
    const manoeuvring =
      snapshot.rateMagnitude > 1.1 ||
      snapshot.loadFactor > 3.5 ||
      Math.abs(snapshot.bank) > 1.2 ||
      !snapshot.upright ||
      snapshot.departureSeverity > 0.3;
    this.stunts.setAuthority(
      input.directLaw || telemetry.breakDemand > 0.2 || manoeuvring,
      maneuverSource,
      snapshot
    );
    // The claim was decided *from* the snapshot, so the snapshot's own record of
    // it can only be written afterwards. Refreshing it here is what keeps the
    // detector, the camera and the telemetry panel reading one canonical answer
    // for the frame instead of the detector seeing this frame and everyone else
    // seeing the last one.
    this.maneuverObserver.applySession(
      this.stunts.scoring,
      this.stunts.maneuverAuthority.sessionId
    );

    const stunt = this.stunts.update(snapshot, dt);
    if (stunt) store.awardStunt(stunt.name, stunt.flavour, stunt.points);

    // ── The camera watches the trajectory, never the keys ────────────────────
    this.maneuverCamera.update(snapshot, zenActive ? 0 : dt);
    this.cameraController.setManeuverCamera(this.maneuverCamera.state);
    if (this.player.state.velocity.lengthSq() > 1) {
      this.cameraController.setVelocityDirection(
        this.velocityDirection.copy(this.player.state.velocity)
      );
    }

    this.updateCrash(dt);
    this.fire.update(dt);
    this.wakeVortices.emit(
      {
        id: "player",
        position: this.player.position,
        spanMeters: airframe.span,
        massKilograms: airframe.mass,
        airspeedMetersPerSecond: this.player.state.airspeed,
        densityKilogramsPerCubicMeter: this.atmosphericState.densityKilogramsPerCubicMeter,
        loadFactor: this.player.state.gForce,
        wind: this.wind,
        turbulence: this.atmosphericState.turbulence,
        shearPerSecond: this.atmosphericState.verticalWindShearPerSecond
      },
      this.player.orientation,
      dt
    );
    this.wakeVortices.update(
      dt,
      this.wind,
      this.atmosphericState.turbulence,
      this.atmosphericState.verticalWindShearPerSecond,
      this.frameGovernor.state.budget.wakeVortexCount
    );
    this.contrails.update(dt, this.player, this.altitudeState.altitudeAGL, this.wind, {
      windWorld: this.wind,
      densityKilogramsPerCubicMeter: this.atmosphericState.densityKilogramsPerCubicMeter,
      pressurePascals: this.atmosphericState.pressurePascals,
      temperatureKelvin: this.atmosphericState.temperatureKelvin,
      speedOfSoundMetersPerSecond: this.atmosphericState.speedOfSoundMetersPerSecond,
      relativeHumidity: this.atmosphericState.humidity,
      turbulence: this.atmosphericState.turbulence,
      precipitation: this.atmosphericState.precipitation,
      icingRisk: this.atmosphericState.icingRisk,
      source: "atmospheric-flow"
    });
    this.updateTraffic(dt);
    this.updateExhaust(dt);
    this.updateSonicBoom(dt, controls.shockwaveTrigger && !zenActive, zenActive);
    this.sonicBoom.update(dt);
    // Camera clearance needs render-local ground Y, not MSL. In Zen the camera
    // also goes cinematic — a slow moving arc rather than a static chase.
    this.cameraController.update(this.player, dt, ground, zenActive, zenActive);
    this.updateAudio();
  }

  /**
   * Hand the mixer one snapshot of the flight.
   *
   * Deliberately a single call rather than the engine, the score and the cues
   * being driven from wherever in the frame each of them happens to be
   * convenient: they all have to agree about the same aeroplane, and the
   * cheapest way to guarantee that is to read the state once.
   */
  private updateAudio(): void {
    const state = this.player.state;
    this.audio.updateFlight({
      inFlight: true,
      crashed: state.crashed,
      stalled: state.stalled,
      landed: state.landed,
      gearDown: state.gearDown,
      speed: this.player.speed,
      mach: state.mach,
      throttle: this.player.throttle,
      afterburner: state.afterburnerLevel,
      radarAltitude: this.altitudeState.altitudeAGL,
      verticalSpeed: state.verticalSpeed
    });
  }

  /**
   * Live traffic: poll around the player, keep remote aircraft smooth, and
   * hold the active runway sterile while the player is using it.
   */
  private updateTraffic(dt: number): void {
    if (!this.settings.liveTraffic) {
      this.trafficLayer.update([], (geo, target) => target.set(0, 0, 0));
      this.trafficAircraft.update(
        [],
        (geo, target) => target.set(0, 0, 0),
        this.sceneManager.camera.position,
        this.distantTraffic
      );
      return;
    }
    const observer = this.origin.currentObserverGeodetic;
    // The runway-exclusivity rule engages only while the player is genuinely
    // operating at their airport: on the ground, or below circuit height.
    let corridor: RunwayCorridor | null = null;
    const runway = this.activeCatalogAirport?.runways[0];
    if (runway && (this.player.state.landed || this.altitudeState.altitudeAGL < 450)) {
      corridor = {
        latitudeDeg: runway.leLat,
        longitudeDeg: runway.leLon,
        headingDeg: runway.heading,
        lengthMeters: runway.lengthM,
        elevationMeters: runway.leElevationM
      };
    }
    this.traffic.update(dt, observer.latitude, observer.longitude, corridor);
    const project = (
      geo: { latitude: number; longitude: number; altitude: number },
      target: THREE.Vector3
    ): THREE.Vector3 =>
      this.origin.geodeticToRenderLocal(
        { latitude: geo.latitude, longitude: geo.longitude, altitude: geo.altitude },
        target
      );
    // Near aircraft get a real model; everything beyond the far LOD band, and
    // anything whose model has not finished loading, falls through to the
    // instanced impostor layer — one draw call for the whole distant sky.
    const nearby = this.traffic.collect(this.trafficViews);
    const wakeCandidates = nearby
      .filter((entity) => !entity.suppressed && !entity.onGround && entity.confidence > 0.35)
      .sort((left, right) => right.groundSpeedMps - left.groundSpeedMps)
      .slice(0, this.frameGovernor.state.budget.trafficWakeCount);
    for (const entity of wakeCandidates) {
      project(
        {
          latitude: entity.latitudeDeg,
          longitude: entity.longitudeDeg,
          altitude: entity.altitudeMeters
        },
        this.trafficWakePosition
      );
      // The same projection the wake needs answers "did that one go past us",
      // so the pass-overhead cue rides along on it rather than repeating the
      // geodetic transform for every aircraft in the sky. The mixer applies
      // its own distance, speed and cooldown rules.
      this.audio.notifyTrafficProximity(
        this.trafficWakePosition.distanceTo(this.player.position),
        entity.groundSpeedMps
      );
      const category = this.trafficMetadata.resolve(entity.id).category;
      const dimensions =
        category === "boeing"
          ? { span: 60, mass: 250_000 }
          : category === "airbus"
            ? { span: 36, mass: 72_000 }
            : { span: 18, mass: 8_000 };
      this.trafficWakeEuler.set(
        -entity.pitchRad,
        THREE.MathUtils.degToRad(entity.headingDeg),
        -entity.bankRad
      );
      this.trafficWakeOrientation.setFromEuler(this.trafficWakeEuler);
      this.wakeVortices.emit(
        {
          id: `traffic:${entity.id}`,
          position: this.trafficWakePosition,
          spanMeters: dimensions.span,
          massKilograms: dimensions.mass,
          airspeedMetersPerSecond: Math.max(0, entity.groundSpeedMps),
          densityKilogramsPerCubicMeter: this.atmosphericState.densityKilogramsPerCubicMeter,
          loadFactor: 1,
          wind: this.wind,
          turbulence: this.atmosphericState.turbulence,
          shearPerSecond: this.atmosphericState.verticalWindShearPerSecond
        },
        this.trafficWakeOrientation,
        dt
      );
    }
    this.trafficAircraft.update(
      nearby,
      project,
      this.sceneManager.camera.position,
      this.distantTraffic
    );
    this.trafficLayer.update(this.distantTraffic, project);
  }

  /**
   * The closest live aircraft, flattened for the minimap.
   *
   * Bounded hard: a busy terminal area can hold dozens of aircraft, and a
   * minimap with forty labelled blips on it is less readable than one with
   * none. Suppressed traffic — the runway-exclusivity rule — is omitted here
   * too, so the map agrees with what is actually drawn in the world.
   */
  private nearbyTraffic(latitude: number, longitude: number): MiniMapTraffic[] {
    if (!this.settings.liveTraffic) return [];
    const cosLat = Math.max(0.05, Math.cos((latitude * Math.PI) / 180));
    return this.traffic
      .collect(this.trafficViews)
      .filter((entity) => !entity.suppressed)
      .map((entity) => ({
        entity,
        distanceSq:
          (entity.latitudeDeg - latitude) ** 2 + ((entity.longitudeDeg - longitude) * cosLat) ** 2
      }))
      .sort((a, b) => a.distanceSq - b.distanceSq)
      .slice(0, MINIMAP_TRAFFIC_LIMIT)
      .map(({ entity }) => ({
        id: entity.id,
        callsign: entity.callsign,
        latitude: entity.latitudeDeg,
        longitude: entity.longitudeDeg,
        headingDeg: entity.headingDeg,
        altitudeMeters: entity.altitudeMeters,
        onGround: entity.onGround,
        // Copied, not referenced: the traffic system keeps mutating its own
        // array, and React state must not alias something the game loop owns.
        track: entity.track.map((point) => [point[0], point[1]])
      }));
  }

  /**
   * Mirror the training director's state into the store, but only when it
   * meaningfully changed — the HUD banner re-renders on every published field.
   */
  private publishTraining(
    update: TrainingUpdate,
    store: ReturnType<typeof useGameStore.getState>
  ): void {
    const key = [
      update.phase,
      update.stepIndex,
      update.instruction,
      update.hint,
      update.progress.toFixed(2),
      update.score
    ].join("|");
    if (key === this.trainingPublishedKey) return;
    this.trainingPublishedKey = key;
    store.updateTraining({
      phase: update.phase,
      stepIndex: update.stepIndex,
      stepCount: update.stepCount,
      instruction: update.instruction,
      hint: update.hint,
      progress: update.progress,
      passed: update.passed,
      score: update.score
    });
  }

  /**
   * The nearest live contact, flattened for the development panel.
   *
   * Enough to tell in one glance why an aeroplane is not moving: whether the
   * feed reported a speed for it, how old the observation is, and whether the
   * system still has confidence in the prediction.
   */
  private nearestTrafficTelemetry(): DevTelemetry["traffic"] {
    if (!this.settings.liveTraffic) return null;
    const observer = this.origin.currentObserverGeodetic;
    const cosLat = Math.max(0.05, Math.cos((observer.latitude * Math.PI) / 180));
    let nearest: TrafficEntityView | null = null;
    let nearestSq = Infinity;
    for (const entity of this.traffic.collect(this.trafficViews)) {
      const distanceSq =
        (entity.latitudeDeg - observer.latitude) ** 2 +
        ((entity.longitudeDeg - observer.longitude) * cosLat) ** 2;
      if (distanceSq < nearestSq) {
        nearestSq = distanceSq;
        nearest = entity;
      }
    }
    if (!nearest) return null;
    return {
      id: nearest.id,
      callsign: nearest.callsign,
      sampleAge: nearest.sampleAgeSeconds,
      confidence: nearest.confidence,
      speed: nearest.groundSpeedMps,
      heading: nearest.headingDeg,
      latitude: nearest.latitudeDeg,
      longitude: nearest.longitudeDeg,
      altitude: nearest.altitudeMeters,
      onGround: nearest.onGround
    };
  }

  /**
   * Push the whole control chain — raw input, filtered stick, fly-by-wire
   * demand, surface command, aircraft response, camera lag — into the store for
   * the development panel.
   *
   * Only while the panel is open. This is a fresh object every frame and a
   * React re-render with it; running it unconditionally would cost the frame
   * budget something real for a readout nobody is looking at.
   */
  private publishTelemetry(
    controls: ReturnType<InputManager["sample"]>,
    store: ReturnType<typeof useGameStore.getState>
  ): void {
    const control = this.player.dynamics.telemetry;
    const state = this.player.state;
    // The manoeuvre reading and the camera framing are shown from the *same*
    // snapshot the detector and the camera consumed this frame, not recomputed
    // here. A telemetry panel that derives its own answer is a panel that can
    // disagree with the game it is meant to be explaining.
    const maneuver = this.maneuverObserver.state;
    const camera = this.maneuverCamera.state;
    const civilization = this.cesium?.performance.civilizationTelemetry;
    const worldTelemetry = this.world.planetaryTelemetry;
    const observer = this.origin.currentObserverGeodetic;
    const cloudObservation = this.cloudAuthoritySelection.observation;
    const satelliteProvider = this.satelliteProviders.select(observer.latitude, observer.longitude);
    const cloudMetadata = this.cloudObservations.metadata;
    const liveManifest = this.planetaryState.liveEnvironment.telemetry;
    const cloudCache = this.cloudObservationProvider.telemetry;
    const oceanCache = worldTelemetry.ocean.oceanDataProvider;
    const cloudObservedAtMilliseconds = cloudObservation?.observedAt
      ? Date.parse(cloudObservation.observedAt)
      : Number.NaN;
    const telemetryAirframe = airframeFor(this.player.spec);
    const reynoldsNumber =
      (this.atmosphericState.densityKilogramsPerCubicMeter *
        Math.max(0, maneuver.airspeed) *
        telemetryAirframe.chord) /
      Math.max(1e-9, this.atmosphericState.dynamicViscosityPascalSeconds);
    store.setTelemetry({
      raw: controls.raw,
      filtered: controls.filtered,
      command: {
        pitch: controls.pitch,
        roll: controls.roll,
        yaw: controls.yaw,
        turn: controls.turn
      },
      brakeHeld: controls.brake,
      directHeld: controls.directLaw,
      law: control.law,
      turnIntensity: control.turnIntensity,
      turnBankTarget: control.turnBankTarget,
      breakDemand: control.breakDemand,
      speedBrake: control.speedBrake,
      throttleLimit: control.throttleLimit,
      pilotThrottle: state.pilotThrottle,
      suppressAfterburner: control.suppressAfterburner,
      energySurplus: control.energySurplus,
      commandedExtraLoad: control.commandedExtraLoad,
      rollRateCommand: control.rollRateCommand,
      rollRate: control.rollRate,
      bankReference: control.bankReference,
      bank: control.bank,
      pitchDemand: control.pitchDemand,
      cStar: control.cStar,
      loadFactor: control.loadFactor,
      pitchRate: control.pitchRate,
      alpha: control.alpha,
      beta: control.beta,
      elevator: control.elevator,
      aileron: control.aileron,
      rudder: control.rudder,
      autoTrim: control.autoTrim,
      sasPitch: control.sasPitch,
      sasRoll: control.sasRoll,
      sasYaw: control.sasYaw,
      directBlend: control.directBlend,
      thrustVectorShare: control.thrustVectorShare,
      effectors: control.effectors,
      alphaProtection: control.alphaProtection,
      gProtection: control.gProtection,
      bankProtection: control.bankProtection,
      departure: control.departure,
      airspeed: maneuver.airspeed,
      mach: maneuver.mach,
      dynamicPressure: maneuver.dynamicPressure,
      surfaceEffectiveness: maneuver.surfaces,
      yawRate: maneuver.yawRate,
      specificEnergy: maneuver.specificEnergy,
      energyTrend: maneuver.energyTrend,
      speedTrend: maneuver.speedTrend,
      altitudeTrend: maneuver.altitudeTrend,
      flightPathDivergence: maneuver.flightPathDivergence,
      steeringDemand: control.steeringDemand,
      trackRate: this.trackRate,
      noseHeading: maneuver.heading,
      trackHeading: Math.atan2(-state.velocity.x, state.velocity.z),
      flightPathAngle: maneuver.flightPathAngle,
      regime: maneuver.context.regime,
      maneuverSource: maneuver.context.source,
      departureState: maneuver.departure,
      departureSeverity: maneuver.departureSeverity,
      spinSeverity: maneuver.spinSeverity,
      spinDirection: maneuver.spinDirection,
      tumbleSeverity: maneuver.tumbleSeverity,
      recovery: maneuver.recovery,
      sessionId: this.stunts.maneuverAuthority.sessionId,
      cameraLookYaw: this.cameraController.lookAngles.yaw,
      cameraLookPitch: this.cameraController.lookAngles.pitch,
      // Zero by construction, and printed precisely because it is: it is the
      // live proof that no amount of camera movement has touched the aircraft.
      cameraPoseMatch: this.player.group.quaternion.angleTo(state.orientation),
      cameraLagDegrees: this.cameraController.lagDegrees,
      cameraDistanceScale: camera.distanceScale,
      cameraFovOffset: camera.fovOffset,
      cameraVelocityLead: camera.velocityLead,
      cameraTurnLead: camera.turnLead,
      cameraWorldStabilisation: camera.worldStabilisation,
      cameraRollFollow: camera.rollFollow,
      throttle: state.throttle,
      afterburner: state.afterburnerLevel,
      // Planet imagery: which Earth layers are live and what covers what, so
      // "which map is loading at what height" is observable rather than guessed.
      ...(() => {
        const imagery = this.cesium?.performance.imageryTelemetry;
        return {
          imageryGroundMpp: imagery?.groundMetresPerPixel ?? Number.POSITIVE_INFINITY,
          imageryDetailBlend: imagery?.detailBlend ?? 0,
          imageryDetailActive: imagery?.detailActive ?? false,
          imageryNightReady: imagery?.earthAtNightReady ?? false,
          imageryNightAlpha: imagery?.earthAtNightNightAlpha ?? 0,
          imageryNightFactor: 1 - this.atmosphericState.dayFactor,
          imageryDebugMode: imagery?.debugMode ?? "composite",
          imageryLayers: imagery?.layers ?? []
        };
      })(),
      civilization:
        civilization && this.cesium
          ? {
              ...civilization,
              airportLights: this.cesium.airports.lightCount,
              airportLightTelemetry: this.cesium.airports.telemetry,
              airportSurfaceDeltaMeters: this.cesium.airports.surfaceFixtureMaxDeltaMeters
            }
          : null,
      environment: {
        flowSource: this.atmosphericState.flowSource,
        ...(this.atmosphericState.flowValidAt
          ? { flowValidAt: this.atmosphericState.flowValidAt }
          : {}),
        ...(this.atmosphericState.flowModelRunAt
          ? { flowModelRunAt: this.atmosphericState.flowModelRunAt }
          : {}),
        flowVerticalShearPerSecond: this.atmosphericState.verticalWindShearPerSecond,
        flowTerrainCorrectionMetersPerSecond:
          this.atmosphericState.terrainVerticalCorrectionMetersPerSecond,
        flowConvectiveCorrectionMetersPerSecond:
          this.atmosphericState.convectiveVerticalCorrectionMetersPerSecond,
        flowTemperatureKelvin: this.atmosphericState.temperatureKelvin,
        flowPressurePascals: this.atmosphericState.pressurePascals,
        flowRelativeHumidity: this.atmosphericState.humidity,
        flowDensityKilogramsPerCubicMeter: this.atmosphericState.densityKilogramsPerCubicMeter,
        flowDynamicViscosityPascalSeconds: this.atmosphericState.dynamicViscosityPascalSeconds,
        flowSpeedOfSoundMetersPerSecond: this.atmosphericState.speedOfSoundMetersPerSecond,
        flowWindEastMetersPerSecond: -this.atmosphericState.wind.x,
        flowWindNorthMetersPerSecond: this.atmosphericState.wind.z,
        flowWindUpMetersPerSecond: this.atmosphericState.wind.y,
        flowTurbulence: this.atmosphericState.turbulence,
        satelliteProvider:
          this.cloudAuthoritySelection.sources[0]?.satellite ?? satelliteProvider?.id ?? "none",
        satelliteProducts: cloudMetadata?.products
          ? Object.values(cloudMetadata.products).flatMap((entry) => {
              if (!entry || typeof entry !== "object" || !("product" in entry)) return [];
              return [String(entry.product)];
            })
          : [],
        cloudObservationCount: this.cloudObservations.count,
        cloudObservationGridCells: this.cloudObservations.gridCellCount,
        ...(cloudObservation?.observedAt
          ? { cloudObservationTimestamp: cloudObservation.observedAt }
          : {}),
        cloudObservationAgeHours: Number.isFinite(cloudObservedAtMilliseconds)
          ? Math.max(0, Date.now() - cloudObservedAtMilliseconds) / 3_600_000
          : null,
        cloudObservationConfidence: cloudObservation?.confidence ?? 0,
        cloudObservationSource: this.cloudState.source,
        cloudAuthorityMode: this.cloudAuthoritySelection.mode,
        cloudTransitionWeight: this.cloudAuthoritySelection.transitionWeight,
        cloudFallbackReason: this.cloudAuthoritySelection.fallbackReason,
        cloudAuthoritySources: this.cloudAuthoritySelection.sources,
        liveManifestRevision: liveManifest.revision,
        liveManifestGeneratedAt: liveManifest.generatedAt,
        liveManifestWeatherRegions: liveManifest.weatherRegions,
        liveManifestOceanRegions: liveManifest.oceanRegions,
        liveManifestRequests: liveManifest.requests,
        liveManifestCacheHits: liveManifest.cacheHits,
        liveManifestPending: liveManifest.pending,
        liveManifestFailures: liveManifest.failures,
        liveManifestRetries: liveManifest.retries,
        liveManifestResidentBytes: liveManifest.residentBytes,
        cloudCacheRequests: cloudCache.requests,
        cloudCacheHits: cloudCache.cacheHits,
        cloudCacheRetries: cloudCache.retries,
        cloudCacheFailures: cloudCache.failures,
        cloudCachePending: cloudCache.pending,
        cloudCacheResidentRegions: cloudCache.residentRegions,
        cloudCacheNextRegion: cloudCache.nextRegion,
        cloudCacheResidentBytes: cloudCache.residentBytes,
        cloudAssimilationWeight: this.cloudState.assimilationWeight,
        cloudPhase: this.cloudState.phase,
        cloudBaseAGL: this.cloudState.cloudBaseAGL,
        cloudBaseSource: cloudObservation
          ? cloudObservation.cloudBaseHeightMetersMSL !== undefined
            ? (cloudObservation.cloudBaseSource ?? "observed")
            : "temperature-lapse-inferred"
          : "weather-model",
        cloudTopAGL: this.cloudState.cloudTopAGL,
        ...(this.cloudState.topTemperatureKelvin !== undefined
          ? { cloudTopTemperatureKelvin: this.cloudState.topTemperatureKelvin }
          : {}),
        ...(this.cloudState.topPressureHectopascals !== undefined
          ? { cloudTopPressureHectopascals: this.cloudState.topPressureHectopascals }
          : {}),
        cloudOpticalThickness: this.cloudState.opticalThickness,
        bathymetrySource: worldTelemetry.ocean.bathymetrySource,
        bathymetryDepthMeters: worldTelemetry.ocean.bathymetryDepthMeters,
        bathymetryRequests: worldTelemetry.ocean.bathymetryProvider.requests,
        bathymetryCacheHits: worldTelemetry.ocean.bathymetryProvider.cacheHits,
        bathymetryPending: worldTelemetry.ocean.bathymetryProvider.pending,
        bathymetryFailed: worldTelemetry.ocean.bathymetryProvider.failed,
        oceanMaskSource: worldTelemetry.ocean.maskSource,
        oceanMaskCoverage: worldTelemetry.ocean.maskCoverage,
        oceanDataSource: worldTelemetry.ocean.oceanDataProvider.source,
        oceanDataConfigured: worldTelemetry.ocean.oceanDataProvider.configured,
        oceanDataGridCells: worldTelemetry.ocean.oceanDataProvider.gridCells,
        oceanDataSchemaVersion: worldTelemetry.ocean.oceanDataProvider.schemaVersion,
        oceanDataRequests: oceanCache.requests,
        oceanDataCacheHits: oceanCache.cacheHits,
        oceanDataRetries: oceanCache.retries,
        oceanDataFailures: oceanCache.failed,
        oceanDataPending: oceanCache.pending + oceanCache.regionalPending,
        oceanDataActiveRegions: oceanCache.activeRegions,
        oceanDataResidentRegions: oceanCache.residentRegions,
        oceanDataNextRegion: oceanCache.nextRegion,
        oceanDataResidentBytes: oceanCache.residentBytes,
        oceanColourSource: worldTelemetry.ocean.oceanColourSource,
        ...(worldTelemetry.ocean.oceanColourValidTime
          ? { oceanColourValidTime: worldTelemetry.ocean.oceanColourValidTime }
          : {}),
        oceanColourFreshness: worldTelemetry.ocean.oceanColourFreshness,
        oceanRrs443: worldTelemetry.ocean.oceanReflectance.rrs443,
        oceanRrs560: worldTelemetry.ocean.oceanReflectance.rrs560,
        oceanRrs665: worldTelemetry.ocean.oceanReflectance.rrs665,
        waveSource: worldTelemetry.ocean.waveSource,
        ...(worldTelemetry.ocean.waveValidTime
          ? { waveValidTime: worldTelemetry.ocean.waveValidTime }
          : {}),
        waveFreshness: worldTelemetry.ocean.waveFreshness,
        significantWaveHeightMeters: worldTelemetry.ocean.significantWaveHeightMeters,
        meanWavePeriodSeconds: worldTelemetry.ocean.meanWavePeriodSeconds,
        meanWaveDirectionRadians: worldTelemetry.ocean.meanWaveDirectionRadians,
        ...(worldTelemetry.ocean.currentValidTime
          ? { currentValidTime: worldTelemetry.ocean.currentValidTime }
          : {}),
        currentFreshness: worldTelemetry.ocean.currentFreshness,
        currentEastMetersPerSecond: worldTelemetry.ocean.currentEastMetersPerSecond,
        currentNorthMetersPerSecond: worldTelemetry.ocean.currentNorthMetersPerSecond,
        wakeInducedVerticalMetersPerSecond: this.wakeFlow.y,
        wakeEncounterStrength: this.wakeEncounterStrength,
        wakeVortexCount: this.wakeVortices.activeCount,
        contrailNodes: this.contrails.activeNodeCount,
        contrailProbability: this.atmosphericState.contrailProbability,
        insideCloud: this.atmosphericState.insideCloud,
        icingPotential: this.icingEnvironment.icingPotential,
        icingPhase: this.icingEnvironment.phase,
        reynoldsNumber,
        aeroSource: "canonical-atmospheric-flow"
      },
      renderProfile: {
        frameCpuMs: this.frameCpuEmaMs,
        cesiumCpuMs: this.cesiumCpuEmaMs,
        threeCpuMs: this.threeCpuEmaMs,
        cesiumGpuMs: this.cesiumGpuTimer?.milliseconds ?? null,
        threeGpuMs: this.threeGpuTimer?.milliseconds ?? null,
        threeDrawCalls: this.renderer.renderer.info.render.calls,
        threeTriangles: this.renderer.renderer.info.render.triangles,
        renderScale: this.renderer.effectivePixelRatio,
        cesiumResolutionScale: this.cesium?.viewer.resolutionScale ?? 0,
        terrainSse: this.cesium?.performance.adaptiveRenderTelemetry.terrainSse ?? 0,
        osmBuildingSse: this.cesium?.performance.adaptiveRenderTelemetry.osmBuildingSse ?? 0,
        devicePixelRatio: window.devicePixelRatio || 1,
        cssViewportWidth: this.renderer.renderer.domElement.clientWidth,
        cssViewportHeight: this.renderer.renderer.domElement.clientHeight,
        threeDrawingBufferWidth: this.renderer.renderer.domElement.width,
        threeDrawingBufferHeight: this.renderer.renderer.domElement.height,
        cesiumDrawingBufferWidth: this.cesium?.viewer.canvas.width ?? 0,
        cesiumDrawingBufferHeight: this.cesium?.viewer.canvas.height ?? 0,
        cloudRaymarchSteps: this.clouds.telemetry.raymarchSteps,
        cloudVisibleVolumes: this.clouds.telemetry.visibleVolumes,
        cloudResolutionScale: this.clouds.telemetry.resolutionScale,
        frameBudget: this.frameGovernor.state
      },
      plumeLength: this.exhaust.plumeLength,
      smokeParticles: this.exhaust.activeSmokeParticles,
      heatIntensity: this.exhaust.heatIntensity,
      traffic: this.nearestTrafficTelemetry()
    });
  }

  /**
   * Drive the propulsion visuals from the engine the physics is actually
   * running.
   *
   * Every input here is a quantity the flight model already produces — spool
   * state, throttle, Mach, local air density, world velocity — rather than a
   * key press. That is what makes the plume grow with the thrust instead of
   * with the keyboard, and what makes it behave differently at 40,000 ft.
   */
  private updateExhaust(dt: number): void {
    const state = this.player.state;
    const geo = this.origin.renderLocalToGeodetic(this.player.position);
    const atmosphere = getAtmosphericState(geo.altitude + this.geoidSeparation);
    // Sun elevation, so a night burner can carry a halo and a daylight one
    // relies on structure and refraction instead.
    const daylight = THREE.MathUtils.clamp(this.sunDirection.y * 1.6 + 0.12, 0, 1);

    this.exhaustDrive.throttle = state.throttle;
    this.exhaustDrive.afterburner = state.afterburnerLevel;
    this.exhaustDrive.mach = state.mach;
    this.exhaustDrive.densityRatio = THREE.MathUtils.clamp(atmosphere.density / 1.225, 0, 1);
    this.exhaustDrive.velocity.copy(state.velocity);
    this.exhaustDrive.wind.copy(this.wind);
    this.exhaustDrive.daylight = daylight;
    this.exhaustDrive.shutdown = state.crashed;
    // The authoritative mechanical nozzle position, straight from the effector
    // the physics integrates. The exhaust follows the real nozzle rather than a
    // parallel visual animation, so the plume, heat haze, soot and wake all
    // bend with the moment the aircraft is actually feeling.
    this.exhaustDrive.nozzlePitch = this.player.dynamics.telemetry.effectors.nozzlePitch;

    // Light the exhaust fields from the canonical atmosphere. Smoke is a medium
    // rather than a colour: the same particulate is near-black against a bright
    // noon sky and warm grey lit from behind at sunset, and the old renderer's
    // single hard-coded hex is why it read as a decal in every condition but
    // one. See `AtmosphericState` and `ExhaustSmokeParticleField`.
    this.exhaust.setLighting(
      this.atmosphericState.sunColor,
      this.horizonColor,
      this.atmosphericState.directSunlight
    );

    this.exhaust.update(
      dt,
      performance.now() * 0.001,
      this.exhaustDrive,
      this.player.position,
      this.player.orientation,
      this.sceneManager.camera
    );
  }

  private resetSonicBoom(): void {
    this.sonicBoom.reset();
    this.supersonicLatched = false;
    this.shockwaveCooldown = 0;
  }

  /** Trigger automatically on Mach 1, or manually with X as an air-pocket pulse. */
  private updateSonicBoom(dt: number, manualTrigger: boolean, stableRide: boolean): void {
    const mach = this.player.state.mach;
    this.shockwaveCooldown = Math.max(0, this.shockwaveCooldown - dt);

    // The condensation cone rides with the airframe whenever the air is moist
    // enough and the aircraft is in the transonic band — independently of the
    // boom, which is a one-off event. Humidity comes from the live
    // observation, carried up through the moisture profile: near the cloud
    // base the air is close to saturated and a cone forms readily, while high
    // above the deck there is nothing left to condense.
    // Moisture comes from the canonical atmosphere, not from a second
    // derivation here. Specifically the condensation-readiness figure rather
    // than raw humidity: a vapour cone needs air that is primed to condense,
    // which is why they are photographed near the cloud base and not in the
    // equally-humid-by-the-numbers upper air. See `AtmosphericState`.
    this.sonicBoom.setVapour(
      mach,
      this.atmosphericState.moistureAvailableForCondensation,
      this.player.position,
      this.player.orientation,
      this.player.visualSpan,
      dt
    );

    let intensity = 0;
    if (!this.supersonicLatched && mach >= 1) {
      this.supersonicLatched = true;
      intensity = THREE.MathUtils.clamp(0.82 + (mach - 1) * 0.7, 0.82, 1.15);
    } else if (this.supersonicLatched && mach < SONIC_REARM_MACH) {
      this.supersonicLatched = false;
    }

    if (manualTrigger && this.shockwaveCooldown <= 0) {
      intensity = Math.max(intensity, THREE.MathUtils.clamp(0.38 + mach * 0.48, 0.38, 1));
    }
    if (intensity <= 0) return;

    this.shockwaveCooldown = SHOCKWAVE_COOLDOWN_SECONDS;
    this.sonicBoom.trigger(
      this.player.position,
      this.player.orientation,
      this.player.visualSpan,
      intensity
    );
    this.audio.playSonicBoom(intensity);
    // Zen remains optically stabilized; manual flight gets one intentional,
    // short pressure impulse rather than continuous random shake.
    // The shock wave is drawn, not felt: the camera stays still through it.
    void stableRide;
    void intensity;
  }

  /**
   * Advance weather, sky and the ground world, in that order — clouds, rain and
   * water all need this frame's sun direction and fog, so the atmosphere has to
   * resolve before anything samples it.
   */
  private updateAtmosphere(dt: number, elapsed: number): void {
    this.updateRealWeather(dt);
    this.updateRegionalTerrainMap(dt);
    this.weather.update(dt);
    this.sceneManager.setViewAltitude(this.altitudeState.altitudeAGL);
    // Aim the shadow box a little ahead of the aircraft so its coverage is
    // spent on the ground the player is flying toward.
    this.atmosphere.setShadowFocus(
      this.scratchFocus
        .copy(this.player.position)
        .addScaledVector(this.player.forwardVector, this.usesCesium ? 0 : 500)
    );
    // Use geodetic MSL altitude for atmosphere, not render-local Y.
    this.atmosphere.setViewAltitude(this.altitudeState.altitudeMSL);
    const observer = this.origin.currentObserverGeodetic;
    this.atmosphere.setFogLocation(
      this.altitudeState.terrainElevationMSL,
      observer.latitude,
      observer.longitude
    );
    this.atmosphere.update(dt, this.weather.current);
    this.cesium?.setSkyModel(this.atmosphere.getSkyModel());

    this.atmosphere.getSunDirection(this.sunDirection);
    this.atmosphere.getHorizonColor(this.horizonColor);

    // DEM gradients and regional morphology change much more slowly than the
    // render frame. Refresh them at 1 Hz so terrain flow follows the actual
    // planetary fields without turning four height queries into frame work.
    this.terrainFlowRefreshTimer -= dt;
    if (this.terrainFlowRefreshTimer <= 0) {
      this.terrainFlowRefreshTimer = 1;
      const latitudeStep = 250 / 111_132;
      const longitudeStep =
        250 / (111_320 * Math.max(0.05, Math.cos((observer.latitude * Math.PI) / 180)));
      const west = this.world.rawGroundElevationAt(
        observer.latitude,
        observer.longitude - longitudeStep
      );
      const east = this.world.rawGroundElevationAt(
        observer.latitude,
        observer.longitude + longitudeStep
      );
      const south = this.world.rawGroundElevationAt(
        observer.latitude - latitudeStep,
        observer.longitude
      );
      const north = this.world.rawGroundElevationAt(
        observer.latitude + latitudeStep,
        observer.longitude
      );
      const character = this.planetaryState.regionalCharacter.sampleAt(
        observer.latitude,
        observer.longitude
      );
      this.terrainFlowContext = {
        terrainElevationMeters: this.altitudeState.terrainElevationMSL,
        slopeEast: (east - west) / 500,
        slopeNorth: (north - south) / 500,
        roughness: THREE.MathUtils.clamp(0.12 + character.density * 0.7, 0.08, 0.9),
        distanceToCoastMeters: 100_000,
        urbanFraction: character.density
      };
    } else {
      this.terrainFlowContext.terrainElevationMeters = this.altitudeState.terrainElevationMSL;
    }

    // The one atmosphere, derived once per frame. Everything that needs a
    // derived quantity — moisture available to condense, cloud base and top,
    // how much direct sun survives the deck, how much medium there is to
    // scatter in — reads it from here rather than recomputing its own. See
    // `AtmosphericState`.
    const baseFlow = this.atmosphericFlow.sampleAt(
      this.altitudeState.altitudeMSL,
      this.weather.current,
      this.terrainFlowContext
    );
    this.cloudAuthoritySelection = this.cloudAuthorityRouter.route(
      this.cloudObservations,
      observer.latitude,
      observer.longitude
    );
    this.cloudState = this.cloudStateField.sample(
      this.weather.current,
      this.cloudAuthoritySelection.observation,
      Date.now(),
      {
        latitude: observer.latitude,
        longitude: observer.longitude,
        terrainElevationMSL: this.altitudeState.terrainElevationMSL,
        flow: baseFlow
      }
    );
    const flow = applyConvectiveFlowModifier(
      baseFlow,
      this.cloudState,
      this.weather.current,
      this.altitudeState.altitudeAGL
    );
    this.atmosphericState = deriveAtmosphericState({
      weather: this.weather.current,
      sunDirection: this.sunDirection,
      sunColor: this.atmosphere.sun.color,
      dayFactor: this.atmosphere.dayFactor,
      altitudeAGL: this.altitudeState.altitudeAGL,
      altitudeMSL: this.altitudeState.altitudeMSL,
      terrainElevationMSL: this.altitudeState.terrainElevationMSL,
      flow,
      cloudState: this.cloudState
    });
    this.icingEnvironment = deriveIcingEnvironment({
      temperatureKelvin: this.atmosphericState.temperatureKelvin,
      relativeHumidity: this.atmosphericState.humidity,
      precipitation: this.atmosphericState.precipitation,
      insideCloud: this.atmosphericState.insideCloud,
      cloudPhase: this.cloudState.phase,
      cloudLiquidWaterContent: this.cloudState.liquidWaterContent
    });
    const shadowActive = this.groundShadow.update(
      this.player.position,
      this.groundElevationBelowAircraft(),
      this.altitudeState.altitudeAGL,
      this.player.visualSpan,
      this.atmosphere.dayFactor,
      this.weather.current.cloudiness,
      this.settings.shadows && this.cesium !== null,
      dt
    );
    this.renderer.scheduleShadowUpdate(dt, this.usesCesium ? shadowActive : this.settings.shadows);
    const fog = this.sceneManager.scene.fog as THREE.FogExp2;
    const cameraPosition = this.sceneManager.camera.position;

    this.clouds.setFog(fog.color, fog.density);
    this.clouds.setRenderBudget(this.frameGovernor.state.budget);
    this.clouds.update(
      dt,
      this.weather.current,
      cameraPosition,
      this.sunDirection,
      this.atmosphere.sun.color,
      this.horizonColor,
      this.atmosphere.dayFactor,
      this.origin.currentRefGeodetic.altitude,
      this.altitudeState.terrainElevationMSL,
      this.altitudeState.altitudeMSL,
      this.atmosphere.getFogBandTopMSL(),
      observer.latitude,
      observer.longitude,
      this.cloudState,
      this.cloudObservations.macroPatchAt(
        observer.latitude,
        observer.longitude,
        Math.max(
          100_000,
          Math.min(
            3_200_000,
            Math.sqrt(
              Math.max(0, this.altitudeState.altitudeMSL - this.altitudeState.terrainElevationMSL) *
                2 *
                6_378_137
            ) * 1.08
          )
        ),
        undefined,
        (sampleLatitude, sampleLongitude) =>
          this.cloudAuthorityRouter.sample(this.cloudObservations, sampleLatitude, sampleLongitude)
      )
    );
    this.rain.update(dt, this.weather.current, cameraPosition, this.altitudeState.altitudeAGL);
    this.fire.setWind(this.wind);
    // Stars, Milky Way, moon and sun disc ride with the camera.
    this.atmosphere.updateSky(cameraPosition, this.weather.current.cloudiness, elapsed);
    // Runway lights come up as the sun goes down.
    this.airport.setNightFactor(1 - this.atmosphere.dayFactor);
    this.updateFlightCorridor(dt);

    this.world.update(
      dt,
      elapsed,
      this.player.position,
      this.sunDirection,
      this.horizonColor,
      this.atmosphere.dayFactor,
      this.sceneManager.camera
    );
  }

  /**
   * Project the aircraft's trajectory forward and hand the terrain the whole
   * path, so high-resolution DEM streams along the corridor the aircraft will
   * actually fly rather than only around where it is now.
   *
   * The path is integrated rather than extrapolated in a straight line: in a
   * sustained turn a linear projection points at ground the aircraft will never
   * reach, so the tiles it pre-loads are wasted and the ones it needs are still
   * cold on rollout. Yawing the velocity vector about the aircraft's own up axis
   * each step tracks the turn.
   */
  private updateFlightCorridor(dt: number): void {
    const state = this.player.state;
    const step = PREFETCH_SECONDS / CORRIDOR_SAMPLES;
    const yawRate = state.angularVelocity.y;

    // Turn axis is the aircraft's up, not world up — in a banked turn those
    // differ by the bank angle, which is exactly when prediction matters most.
    this.scratchCorridorUp.set(0, 1, 0).applyQuaternion(state.orientation);
    this.scratchPrefetch.copy(this.player.position);
    this.scratchCorridorVel.copy(state.velocity);

    for (let i = 0; i < CORRIDOR_SAMPLES; i += 1) {
      if (yawRate !== 0) {
        this.scratchCorridorVel.applyAxisAngle(this.scratchCorridorUp, yawRate * step);
      }
      this.scratchPrefetch.addScaledVector(this.scratchCorridorVel, step);
      const ecef = this.origin.renderLocalToECEF(this.scratchPrefetch);
      this.corridorECEF[i].x = ecef.x;
      this.corridorECEF[i].y = ecef.y;
      this.corridorECEF[i].z = ecef.z;
      this.streamingCorridorECEF[i].x = ecef.x;
      this.streamingCorridorECEF[i].y = ecef.y;
      this.streamingCorridorECEF[i].z = ecef.z;
    }

    if (this.zenTarget && this.zenRouteECEF.length > 0) {
      const routeIndex = Math.min(
        this.zenRouteECEF.length - 1,
        Math.floor(this.zenProgress * (this.zenRouteECEF.length - 1))
      );
      for (let i = 0; i < ZEN_CORRIDOR_AHEAD; i += 1) {
        const source = this.zenRouteECEF[Math.min(routeIndex + i, this.zenRouteECEF.length - 1)];
        const destination = this.streamingCorridorECEF[CORRIDOR_SAMPLES + i];
        destination.x = source.x;
        destination.y = source.y;
        destination.z = source.z;
      }
      this.world.setFlightCorridor(this.streamingCorridorECEF);
    } else {
      this.world.setFlightCorridor(this.corridorECEF);
    }

    this.surfacePrewarmTimer -= dt;
    if (this.surfacePrewarmTimer <= 0 && !this.surfacePrewarmPending && !this.zenTarget) {
      this.surfacePrewarmTimer = SURFACE_PREWARM_INTERVAL;
      this.prewarmPredictedSurface();
    }
  }

  /** Prime three representative terrain samples ahead of live manual flight. */
  private prewarmPredictedSurface(): void {
    const surface = this.cesium?.surface;
    if (!surface) return;
    const indices = [3, 6, CORRIDOR_SAMPLES - 1];
    const samples = indices.map((index) => {
      const point = ecefToGeodetic(this.corridorECEF[index]);
      return Cartographic.fromDegrees(point.longitude, point.latitude);
    });
    this.surfacePrewarmPending = true;
    void surface
      .sampleMostDetailed(samples)
      .catch(() => samples)
      .finally(() => {
        this.surfacePrewarmPending = false;
      });
  }

  /** A short grade for the most recent touchdown, shown while still rolling. */
  private landingReport(state: (typeof this.player)["state"]): string {
    if (state.crashed || state.landingReportTimer <= 0 || state.impactSpeed === 0) return "";
    const where = state.lastTouchdownOnRunway ? "on the runway" : "off-field";
    if (state.lastLandingScore > 0.82) return `Greaser ${where}`;
    if (state.lastLandingScore > 0.5) return `Good landing ${where}`;
    return `Firm landing ${where} · ${state.impactSpeed.toFixed(1)} m/s`;
  }

  private updateLocationLabel(latitude: number, longitude: number): void {
    const moved =
      Number.isNaN(this.locationAnchor.latitude) ||
      haversineDistance(
        { ...this.locationAnchor, altitude: 0 },
        { latitude, longitude, altitude: 0 }
      ) > 20_000;
    if (!moved || this.catalogAirports.length === 0) return;

    this.locationAnchor = { latitude, longitude };
    const nearest = nearestCatalogPlace(this.catalogAirports, latitude, longitude);
    if (!nearest.airport) return;
    const place = nearest.airport.municipality || nearest.airport.name;
    const country = countryDisplayName(
      nearest.airport.country || nearest.airport.region || "Unknown region"
    );
    this.locationLabel =
      nearest.distanceMeters > 450_000
        ? `International airspace · nearest ${place}, ${country}`
        : `${place}, ${country}`;
  }

  /**
   * Vectorise a sparse terrain scan from the selected world renderer. It uses
   * that source's own most-detailed height sampler rather than another Cesium
   * viewer or map-tile pipeline, so the HUD adds no second globe/GPU render.
   */
  private updateRegionalTerrainMap(dt: number): void {
    this.regionalMapTimer -= dt;
    const geo = this.origin.currentObserverGeodetic;
    const moved =
      Number.isNaN(this.regionalMapAnchor.latitude) ||
      haversineDistance(
        { ...this.regionalMapAnchor, altitude: 0 },
        { latitude: geo.latitude, longitude: geo.longitude, altitude: 0 }
      ) >
        this.regionalMap.radiusMeters * 0.24;
    if ((!moved && this.regionalMapTimer > 0) || this.regionalMapPending) return;
    this.regionalMapTimer = 12;
    const speed = this.player.state.velocity.length();
    const radius = THREE.MathUtils.clamp(22_000 + speed * 45, 24_000, 46_000);
    const gridSize = 7;
    const surface = this.cesium?.surface;
    if (!surface) {
      this.regionalMap = buildRegionalTerrainSnapshot(
        geo.latitude,
        geo.longitude,
        (latitude, longitude) => this.groundElevationMSLAt(latitude, longitude),
        radius,
        gridSize
      );
      this.regionalMapAnchor = { latitude: geo.latitude, longitude: geo.longitude };
      return;
    }

    const points = regionalTerrainSamplePoints(geo.latitude, geo.longitude, radius, gridSize);
    const cartographics = points.map((point) =>
      Cartographic.fromDegrees(point.longitude, point.latitude)
    );
    this.regionalMapPending = true;
    void surface
      .sampleMostDetailed(cartographics)
      .then((samples) => {
        if (this.disposed) return;
        const current = this.origin.currentObserverGeodetic;
        const requestIsStillLocal =
          haversineDistance(
            { latitude: geo.latitude, longitude: geo.longitude, altitude: 0 },
            { latitude: current.latitude, longitude: current.longitude, altitude: 0 }
          ) <=
          radius * 0.4;
        if (!requestIsStillLocal) {
          this.regionalMapTimer = 0;
          return;
        }
        const elevations = samples.map((sample, index) =>
          isPlausibleElevation(sample.height)
            ? sample.height
            : this.world.groundElevationAt(points[index].latitude, points[index].longitude)
        );
        this.regionalMap = buildRegionalTerrainSnapshotFromElevations(elevations, radius, gridSize);
        this.regionalMapAnchor = { latitude: geo.latitude, longitude: geo.longitude };
      })
      .catch(() => {
        this.regionalMapTimer = 0;
      })
      .finally(() => {
        this.regionalMapPending = false;
      });
  }

  private publishHud(dt: number): void {
    const store = useGameStore.getState();
    const state = this.player.state;
    const toDegrees = 180 / Math.PI;
    let heading = (this.player.heading * toDegrees) % 360;
    if (heading < 0) heading += 360;

    const geo = this.origin.renderLocalToGeodetic(state.position);
    const nav = this.navSystem.compute(geo, heading);
    this.updateLocationLabel(geo.latitude, geo.longitude);
    const destination = nav.activeDestination?.geodetic ?? geo;
    // Captured here rather than re-read from the store in the render loop: this
    // is the point where destination and heading are already resolved together.
    this.semanticNavigation.destinationLatitude = destination.latitude;
    this.semanticNavigation.destinationLongitude = destination.longitude;
    this.semanticNavigation.headingDegrees = heading;

    // Use canonical altitude state: geodetic MSL, not render-local Y.
    const alt = this.altitudeState;
    const contactOffset = state.gearDown
      ? gearRestHeight(gearLayoutFor(airframeFor(this.player.spec)), state.orientation)
      : 0;
    const displayedAltitude = altitudeAboveContact(alt.altitudeAGL, contactOffset);
    const groundSpeedSq = state.velocity.x * state.velocity.x + state.velocity.z * state.velocity.z;
    const parked = state.landed && state.throttle <= 0.02 && groundSpeedSq < 1.5 * 1.5;

    const formatDMS = (deg: number, isLat: boolean): string => {
      const abs = Math.abs(deg);
      const d = Math.floor(abs);
      const m = Math.floor((abs - d) * 60);
      const s = ((abs - d - m / 60) * 3600).toFixed(1);
      const dir = isLat ? (deg >= 0 ? "N" : "S") : deg >= 0 ? "E" : "W";
      return `${d}°${m}'${s}" ${dir}`;
    };

    // ── Measured track rate, for the steering telemetry ──────────────────────
    const stateVelocity = this.player.state.velocity;
    if (stateVelocity.x * stateVelocity.x + stateVelocity.z * stateVelocity.z > 4) {
      const trackHeading = Math.atan2(-stateVelocity.x, stateVelocity.z);
      if (this.lastTrackHeading !== null && dt > 0) {
        let delta = trackHeading - this.lastTrackHeading;
        if (delta > Math.PI) delta -= Math.PI * 2;
        else if (delta < -Math.PI) delta += Math.PI * 2;
        // Smoothed on ~0.3 s so the panel reads a trend, not frame noise.
        this.trackRate += (delta / dt - this.trackRate) * Math.min(1, dt / 0.3);
      }
      this.lastTrackHeading = trackHeading;
    } else {
      this.trackRate = 0;
      this.lastTrackHeading = null;
    }

    // ── Flight path marker ───────────────────────────────────────────────────
    // Only the *divergence* is published here. Where the marker is drawn goes
    // out every rendered frame through `publishFlightPathMarker`, because a
    // symbol pinned to a place in the world cannot be updated on a wall-clock
    // timer without beating against the frame rate. The angle between the nose
    // and the flight path is a number on a caption, and 12.5 Hz is plenty.
    const velocity = this.player.state.velocity;
    this.hudFlightPath.fpmDivergence =
      velocity.lengthSq() > 4 ? this.maneuverObserver.state.flightPathDivergence * toDegrees : 0;

    store.updateHud({
      ...this.hudFlightPath,
      // A parked jet reads zero even in a headwind. Once the pilot releases the
      // virtual chocks with throttle, the normal aerodynamic airspeed returns.
      speed: parked ? 0 : state.airspeed,
      // The flight HUD is runway-relative: zero means the tyres are on the
      // surface. MSL remains canonical internally for the atmosphere and nav.
      altitude: displayedAltitude,
      radarAltitude: displayedAltitude,
      throttle: state.throttle,
      fuel: (state.fuel / this.player.spec.fuel) * 100,
      heading,
      pitch: this.player.pitch * toDegrees,
      roll: this.player.roll * toDegrees,
      verticalSpeed: state.verticalSpeed,
      // Clamped for display only. A single bad frame (or a teleport) can spike
      // the raw load factor into the hundreds, and a HUD showing 783 G is worse
      // than one that saturates.
      gForce: THREE.MathUtils.clamp(state.gForce, -12, 16),
      alpha: state.alpha * toDegrees,
      stalled: state.stalled,
      directLaw: state.directLaw,
      controlLaw: state.controlLaw,
      gearDown: state.gearDown,
      landed: state.landed,
      boost: state.boost,
      afterburner: state.afterburnerLevel,
      crashed: state.crashed,
      landingReport: this.landingReport(state),
      fps: this.performance.fps,
      fpsTarget: this.frameGovernor.state.targetFps,
      terrainZoom: this.world.terrainStats?.deepestVisibleZoom ?? -1,
      terrainTiles: this.world.terrainStats?.visibleTiles ?? 0,
      terrainProvider: this.world.terrainProviderName,
      // Which imagery is actually on the ground right now. Published every
      // frame — unlike the dev telemetry panel, this is not gated behind a
      // second keypress, because "which map am I looking at" is a question
      // that comes up mid-flight.
      ...(() => {
        const imagery = this.cesium?.performance.imageryTelemetry;
        if (!imagery) return { imageryMode: "composite", imageryLayerLabel: "" };
        const blend = imagery.detailBlend;
        const night = imagery.earthAtNightNightAlpha;
        const label =
          imagery.debugMode !== "composite"
            ? `ISOLATED ${imagery.debugMode.toUpperCase()}`
            : blend >= 0.999
              ? "DETAIL"
              : blend > 0.001
                ? `SENTINEL+DETAIL ${(blend * 100).toFixed(0)}%`
                : "SENTINEL 3954";
        return {
          imageryMode: imagery.debugMode,
          imageryLayerLabel:
            `${label} · ${
              imagery.groundMetresPerPixel < 1e6
                ? `${imagery.groundMetresPerPixel.toFixed(1)} m/px`
                : "—"
            }` + ` · night ${night.toFixed(3)}`
        };
      })(),
      terrainSurfaceReady: this.world.terrainStats?.surfaceReady ?? 0,
      terrainSurfaceLoading: this.world.terrainStats?.surfaceLoading ?? 0,
      terrainQueued: this.world.terrainStats?.queued ?? 0,
      terrainBuilding: this.world.terrainStats?.building ?? 0,
      clock: this.atmosphere.getClockLabel(),
      weatherLabel: this.weather.label,
      windLabel: this.weather.windLabel,
      aircraftName: this.player.spec.displayName,
      cameraMode: this.cameraController.mode,
      latFormatted: formatDMS(geo.latitude, true),
      lonFormatted: formatDMS(geo.longitude, false),
      mach: state.mach,
      atmosphericRegime: state.atmosphericRegime,
      rcsActive: state.rcsActive,
      reentryGlow: state.reentryGlow,
      navDestination: nav.activeDestination?.icao ?? "KJFK",
      navDistanceNM: nav.distanceMetres / 1852,
      navBearing: nav.bearingDeg,
      localizerDev: nav.localizerDev,
      glideslopeDev: nav.glideslopeDev,
      locationLabel: this.locationLabel,
      latitude: geo.latitude,
      longitude: geo.longitude,
      destinationLatitude: destination.latitude,
      destinationLongitude: destination.longitude,
      routeStartLatitude: this.zenRouteStart.latitude,
      routeStartLongitude: this.zenRouteStart.longitude,
      mapTerrainContours: this.regionalMap.contours,
      mapRadiusMeters: this.regionalMap.radiusMeters,
      mapElevationMin: this.regionalMap.minElevation,
      mapElevationMax: this.regionalMap.maxElevation,
      mapSourceLabel:
        this.cesium?.worldSource === "google-photorealistic"
          ? "Google 3D terrain"
          : "Cesium terrain",
      zenActive: store.zenFlight.active,
      zenPhase: this.zenAutopilot.currentPhase,
      zenProgress: this.zenProgress,
      zenMessage: this.zenMessage,
      traffic: this.nearbyTraffic(geo.latitude, geo.longitude)
    });
  }
}

/** Wrap a bearing into 0..360. */
function normalizeDegrees(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}
