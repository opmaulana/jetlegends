import { create } from "zustand";
import { persist } from "zustand/middleware";
import { getAircraftById } from "../data/aircraft";
import { SAVE_KEY } from "../utils/constants";
import type { AirportCatalogEntry } from "../data/AirportCatalog";
import type { CesiumWorldSource } from "../cesium/CesiumWorldSource";
import type { ControlLawMode } from "../aircraft/FlyByWire";
import type { TerrainContour } from "../ui/RegionalTerrainMap";
import type { TrainingLessonId, TrainingPhase } from "./TrainingDirector";
import {
  defaultRenderLayers,
  normalizeRenderLayers,
  type RenderLayerState
} from "./RenderLayers";

export type QualityPreset = "low" | "medium" | "high" | "ultra";
export type UiPanel = "none" | "airports" | "settings" | "controls" | "zen" | "training";
export type GamePhase = "menu" | "flying";

export type ZenFlightMode = "airport" | "overfly";
export type ZenFlightPhase =
  | "idle"
  | "takeoff"
  /** The opener: a low, fast pass through the departure city on the burner. */
  | "flyby"
  | "climb"
  | "cruise"
  | "showcase"
  | "approach"
  | "landing"
  | "sightseeing"
  | "parked";

export interface ZenTarget {
  mode: ZenFlightMode;
  name: string;
  country: string;
  latitude: number;
  longitude: number;
  airport?: AirportCatalogEntry;
}

export interface ZenFlightState {
  active: boolean;
  phase: ZenFlightPhase;
  target: ZenTarget | null;
  progress: number;
  message: string;
}

/**
 * The law that is actually flying, from the master switch and the selector.
 *
 * One place, so the flight model, the HUD chip and the telemetry panel can
 * never disagree about which law is live. The master switch wins: Direct is
 * Direct however the selector happens to be set.
 */
export function effectiveControlLaw(
  settings: Pick<GameSettings, "flyByWire" | "controlLaw">
): ControlLawMode {
  // Direct Law is no longer reachable from any player-facing setting. It is a
  // *momentary* mode held on Shift, and leaving the aircraft parked in it — no
  // trim, no protections, a divergent airframe — reads as the game being broken
  // rather than as a choice the player made. A save from before this, or the
  // development pin, still resolves here; everything else is clamped to the two
  // laws that make sense to sit in.
  //
  // `flyByWire` survives as the development pin rather than as a player switch:
  // off means "give me the manoeuvre law permanently", which is exactly what it
  // used to mean, but nothing in the UI sets it any more.
  if (!settings.flyByWire) return "direct";
  return settings.controlLaw === "direct" ? "realistic" : settings.controlLaw;
}

/**
 * One nearby real aircraft, as the minimap needs it.
 *
 * A flattened copy rather than the live traffic entity: the store is React
 * state, and handing it objects the game loop keeps mutating would render
 * whatever the values happened to be at paint time.
 */
export interface MiniMapTraffic {
  id: string;
  callsign: string;
  latitude: number;
  longitude: number;
  headingDeg: number;
  altitudeMeters: number;
  onGround: boolean;
  /** Recent ground track as [lat, lon] pairs — drawn on the map, never in 3D. */
  track: number[][];
}

/** Live flight-school state mirrored from the TrainingDirector for the HUD. */
export interface TrainingUiState {
  active: boolean;
  lesson: TrainingLessonId | null;
  phase: TrainingPhase;
  stepIndex: number;
  stepCount: number;
  instruction: string;
  hint: string;
  progress: number;
  passed: boolean | null;
  score: number;
}

/** Weather always follows the current observation at the aircraft. */
export type WeatherChoice = "auto";

export interface GameSettings {
  /** Visual Earth source selected on the launch screen. */
  worldSource: CesiumWorldSource;
  quality: QualityPreset;
  /** Visual frame budget. Independent of the graphics quality preset. */
  frameRateTarget: import("./AdaptiveQuality").FrameRateTarget;
  volume: number;
  muted: boolean;
  /**
   * The master assist switch.
   *
   * On, the fly-by-wire interprets the stick and the protections are live.
   * Off, the stick goes to the control surfaces essentially raw — full manual,
   * the whole envelope and every way out of it. This is the choice most
   * players actually want to make; `controlLaw` below only picks *which* law
   * runs while it is on.
   */
  flyByWire: boolean;
  /**
   * Which fly-by-wire law interprets the stick while `flyByWire` is on. One
   * flight model underneath; see `FlyByWire` for what actually differs.
   * Ignored when the master switch is off — that is always Direct.
   */
  controlLaw: ControlLawMode;
  /** Fly the aircraft with the mouse as a virtual stick instead of free-look. */
  /**
   * Dead setting, retained only so existing saves keep loading.
   *
   * Mouse flight is gone. The same drag both looked around and steered, so a
   * player panning the camera was flying the aeroplane without meaning to and
   * could not tell the two apart. The pointer now moves the camera and nothing
   * else, in every mode. Nothing reads this.
   *
   * @deprecated
   */
  mouseFlight: boolean;
  /** Show the development control/exhaust telemetry panel. */
  devTelemetry: boolean;
  /**
   * Per-layer render switchboard.
   *
   * Live and unrestricted, so a layer's frame cost can be attributed during ordinary play.
   * Independent of `WorldPerformanceIsolation`, which stays immutable for a whole capture.
   */
  renderLayers: RenderLayerState;
  /** Show the live render-layer switchboard during flight. */
  renderLayersPanel: boolean;
  /**
   * Envelope protection on the roll axis: hold the aircraft inside its bank
   * limit and ease a steep bank back to the hold band when the stick is centred.
   */
  envelopeProtection: boolean;
  infiniteFuel: boolean;
  /** When off, a bad arrival bounces instead of wrecking the aircraft. */
  crashesEnabled: boolean;
  /** Stream real-world aircraft from the live traffic provider. */
  liveTraffic: boolean;
  /** Start each flight on the runway rather than already airborne. */
  startOnRunway: boolean;
  shadows: boolean;
  pixelRatioCap: number;
  /** Advance the day/night cycle automatically. */
  dayCycle: boolean;
  /** Time of day used when the cycle is paused, 0..1. */
  timeOfDay: number;
  weather: WeatherChoice;
  worldSeed: number;
}

/** Everything the in-flight HUD renders. Updated on a fixed interval. */
export interface HudSnapshot {
  /** m/s */
  speed: number;
  altitude: number;
  /** Height above the terrain directly below. */
  radarAltitude: number;
  throttle: number;
  fuel: number;
  /** Compass heading in degrees, 0..360. */
  heading: number;
  /** Degrees. */
  pitch: number;
  /** Degrees. */
  roll: number;
  verticalSpeed: number;
  gForce: number;
  /** Angle of attack, degrees. */
  alpha: number;
  stalled: boolean;
  directLaw: boolean;
  /** Which law is flying right now, including a momentary Shift override. */
  controlLaw: ControlLawMode;
  gearDown: boolean;
  landed: boolean;
  boost: boolean;
  /** 0..1 afterburner spool state. */
  afterburner: number;
  crashed: boolean;
  /** Set briefly after a touchdown so the HUD can grade it. */
  landingReport: string;
  fps: number;
  fpsTarget: number;
  clock: string;
  weatherLabel: string;
  /** Prevailing wind, e.g. "270° / 18 kt". */
  windLabel: string;
  aircraftName: string;
  cameraMode: string;

  // ── Flight path marker ────────────────────────────────────────────────────
  /**
   * Only the divergence angle lives here.
   *
   * The marker's *position* deliberately does not: it is a symbol pinned to a
   * place in the world, so it has to be refreshed on every rendered frame, and
   * pushing it through React state would re-render the whole HUD tree at the
   * frame rate to move one `<div>`. It goes down a separate imperative path
   * instead — see `HudMarkerChannel`. This field is a number on a caption and
   * belongs on the ordinary HUD cadence.
   */
  /**
   * Angle between the nose and the velocity vector, degrees.
   *
   * The number the marker exists to make visible: at low alpha it is nearly
   * zero and the two symbols overlap, and in a high-alpha pass it is most of a
   * right angle. Used by the HUD to label the marker only when the distinction
   * is actually saying something.
   */
  fpmDivergence: number;
  /** Deepest terrain zoom being drawn, and the elevation source feeding it. */
  terrainZoom: number;
  terrainTiles: number;
  terrainProvider: string;
  /**
   * Which imagery layer is actually painting the ground, for the HUD.
   *
   * Deliberately on the HUD rather than inside the dev telemetry panel: the
   * question "which map am I looking at" comes up while flying, and gating it
   * behind a second keypress is how two compositing faults went undiagnosed.
   */
  imageryMode: string;
  imageryLayerLabel: string;
  terrainSurfaceReady: number;
  terrainSurfaceLoading: number;
  terrainQueued: number;
  terrainBuilding: number;

  // ── Geospatial, Space & Navigation Telemetry ──────────────────────────────
  latFormatted: string;
  lonFormatted: string;
  mach: number;
  atmosphericRegime: string;
  rcsActive: boolean;
  reentryGlow: number;
  navDestination: string;
  navDistanceNM: number;
  navBearing: number;
  localizerDev: number;
  glideslopeDev: number;
  /** Human-readable nearest real place and country. */
  locationLabel: string;
  latitude: number;
  longitude: number;
  destinationLatitude: number;
  destinationLongitude: number;
  routeStartLatitude: number;
  routeStartLongitude: number;
  /** Vector contours sampled from the active Cesium/Google terrain surface. */
  mapTerrainContours: TerrainContour[];
  mapRadiusMeters: number;
  mapElevationMin: number;
  mapElevationMax: number;
  mapSourceLabel: string;
  zenActive: boolean;
  zenPhase: ZenFlightPhase;
  zenProgress: number;
  zenMessage: string;
  /** Nearby live traffic, nearest first, already bounded for readability. */
  traffic: MiniMapTraffic[];
}

/**
 * Everything the development telemetry panel shows.
 *
 * Published only while the panel is open: it is a per-frame snapshot of the
 * whole control chain, and pushing it through a React store when nobody is
 * looking at it would be a pointless re-render every frame.
 */
export interface DevTelemetry {
  raw: { pitch: number; roll: number; yaw: number; turn: number };
  filtered: { pitch: number; roll: number; yaw: number; turn: number };
  command: { pitch: number; roll: number; yaw: number; turn: number };
  /** True while B and Shift are held — the two modifiers. */
  brakeHeld: boolean;
  directHeld: boolean;
  law: ControlLawMode;

  // ── Fighter steering, Tactical Break and energy ───────────────────────────
  /** 0..1 how much of the aircraft the A/D turn director is asking for. */
  turnIntensity: number;
  /** Bank the turn director is commanding, radians. */
  turnBankTarget: number;
  /** 0..1 measured Break demand — B *with* a manoeuvre, not B on its own. */
  breakDemand: number;
  /** Where the speed brake actually is, after actuator rate limiting. */
  speedBrake: number;
  /** Ceiling the energy manager is putting on the throttle, 0..1. */
  throttleLimit: number;
  /**
   * Where the pilot's lever is, against where the engine actually is.
   *
   * The pair that makes the throttle-ownership split visible: `pilotThrottle`
   * may not move while B is held, `throttle` may. If they ever diverge with the
   * ceiling at 1, something other than W/S is writing the lever.
   */
  pilotThrottle: number;
  /** True while the energy manager is standing the burner down. */
  suppressAfterburner: boolean;
  /** 0..1 energy carried above what the airframe can convert into turn. */
  energySurplus: number;
  /** Load factor the directors are asking for above the level-turn hold, g. */
  commandedExtraLoad: number;
  rollRateCommand: number;
  rollRate: number;
  bankReference: number;
  bank: number;
  pitchDemand: number;
  cStar: number;
  loadFactor: number;
  pitchRate: number;
  alpha: number;
  beta: number;
  elevator: number;
  aileron: number;
  rudder: number;
  autoTrim: number;
  /** Surface travel the stability augmentation is contributing, per axis. */
  sasPitch: number;
  sasRoll: number;
  sasYaw: number;
  /** 0 = pure normal law, 1 = pure manoeuvre law. */
  directBlend: number;
  /** Share of the pitch axis currently carried by the nozzles. */
  thrustVectorShare: number;
  /** Where the surfaces actually are, after actuator rate limiting. */
  effectors: {
    stabilatorLeft: number;
    stabilatorRight: number;
    flaperonLeft: number;
    flaperonRight: number;
    rudderLeft: number;
    rudderRight: number;
    nozzlePitch: number;
  };
  alphaProtection: number;
  gProtection: number;
  /** How much of the commanded roll rate the bank limiter is holding back. */
  bankProtection: number;
  departure: number;

  // ── Flow, energy and the manoeuvre reading ────────────────────────────────
  airspeed: number;
  mach: number;
  /** Dynamic pressure, Pa. */
  dynamicPressure: number;
  /** Per-surface-group control effectiveness, 0..1. */
  surfaceEffectiveness: { flaperon: number; stabilator: number; rudder: number };
  yawRate: number;
  /** Specific energy in metres, and its trend in m/s. */
  specificEnergy: number;
  energyTrend: number;
  speedTrend: number;
  altitudeTrend: number;
  /** Angle between the nose and the flight path, radians. */
  flightPathDivergence: number;

  // ── Trajectory steering ───────────────────────────────────────────────────
  /**
   * What A/D asked the flight path to do, against what it is doing, rad/s.
   *
   * The pair that answers "is the steering control working?" without anyone
   * having to interpret a bank angle. `steeringDemand` is the requested
   * flight-path turn rate; `trackRate` is the measured rotation of the velocity
   * vector. They should agree wherever the aircraft has the energy to comply.
   */
  steeringDemand: number;
  trackRate: number;
  /** Compass heading of the nose, and of the actual ground track, radians. */
  noseHeading: number;
  trackHeading: number;
  /** Flight-path angle, radians — where the aircraft is going, not pointing. */
  flightPathAngle: number;
  /** What the shared snapshot says the aircraft is doing. */
  regime: string;
  maneuverSource: string;
  departureState: string;
  departureSeverity: number;
  spinSeverity: number;
  spinDirection: number;
  tumbleSeverity: number;
  recovery: number;
  sessionId: number;

  // ── Camera ────────────────────────────────────────────────────────────────
  /**
   * Free-look angles, and proof that they are not flying the aeroplane.
   *
   * `cameraPoseMatch` is the angle between the aircraft's *physics* orientation
   * and the quaternion the renderer is actually drawing it with. It is zero,
   * always, by construction — `Aircraft.syncVisual` copies one to the other and
   * nothing else writes either. It is printed anyway, next to the camera's own
   * angles, because the defect it rules out is one a player can see and cannot
   * otherwise diagnose: swing the view as far as you like and watch this stay
   * at 0.000 while the camera angles run.
   */
  cameraLookYaw: number;
  cameraLookPitch: number;
  cameraPoseMatch: number;
  /** Degrees the chase camera's frame is currently lagging the airframe. */
  cameraLagDegrees: number;
  cameraDistanceScale: number;
  cameraFovOffset: number;
  cameraVelocityLead: number;
  cameraTurnLead: number;
  cameraWorldStabilisation: number;
  cameraRollFollow: number;
  /** Exhaust state, so plume tuning can be judged against real engine numbers. */
  throttle: number;
  afterburner: number;
  plumeLength: number;
  smokeParticles: number;
  heatIntensity: number;

  // ── Planet imagery ────────────────────────────────────────────────────────
  /**
   * Which Earth layers are live, and what is actually covering what.
   *
   * Without this the imagery stack is unobservable: at 30,000 ft you cannot
   * tell whether you are looking at Sentinel, local detail, or a blend of both,
   * and "which map is loading at what height" becomes guesswork.
   */
  imageryGroundMpp: number;
  imageryDetailBlend: number;
  imageryDetailActive: boolean;
  imageryNightReady: boolean;
  imageryNightAlpha: number;
  /** 0 fully sunlit, 1 fully dark, at the player's position. */
  imageryNightFactor: number;
  /**
   * The live imagery stack, bottom to top.
   *
   * Ordering and opacity faults in this stack have twice reached runtime
   * looking simply like "the map is broken". Listing every layer with its real
   * index, alpha and day/night masks turns that into a one-glance diagnosis.
   */
  /** Active imagery isolation mode; "composite" is normal rendering. */
  imageryDebugMode: string;
  imageryLayers: {
    index: number;
    name: string;
    show: boolean;
    ready: boolean;
    alpha: number;
    dayAlpha: number;
    nightAlpha: number;
  }[];

  renderProfile: {
    /** Whole game update + both render passes, exponentially smoothed. */
    frameCpuMs: number;
    cesiumCpuMs: number;
    threeCpuMs: number;
    /** Null when EXT_disjoint_timer_query_webgl2 is unavailable. */
    cesiumGpuMs: number | null;
    threeGpuMs: number | null;
    threeDrawCalls: number;
    threeTriangles: number;
    renderScale: number;
    cesiumResolutionScale: number;
    terrainSse: number;
    osmBuildingSse: number;
    devicePixelRatio: number;
    cssViewportWidth: number;
    cssViewportHeight: number;
    threeDrawingBufferWidth: number;
    threeDrawingBufferHeight: number;
    cesiumDrawingBufferWidth: number;
    cesiumDrawingBufferHeight: number;
    cloudRaymarchSteps: number;
    cloudVisibleVolumes: number;
    cloudResolutionScale: number;
    frameBudget: import("./AdaptiveQuality").FrameBudgetState;
  };

  environment: {
    flowSource: string;
    flowValidAt?: string;
    flowModelRunAt?: string;
    flowVerticalShearPerSecond: number;
    flowTerrainCorrectionMetersPerSecond: number;
    flowConvectiveCorrectionMetersPerSecond: number;
    flowTemperatureKelvin: number;
    flowPressurePascals: number;
    flowRelativeHumidity: number;
    flowDensityKilogramsPerCubicMeter: number;
    flowDynamicViscosityPascalSeconds: number;
    flowSpeedOfSoundMetersPerSecond: number;
    flowWindEastMetersPerSecond: number;
    flowWindNorthMetersPerSecond: number;
    flowWindUpMetersPerSecond: number;
    flowTurbulence: number;
    satelliteProvider: string;
    satelliteProducts: string[];
    cloudObservationCount: number;
    cloudObservationGridCells: number;
    cloudObservationTimestamp?: string;
    cloudObservationAgeHours: number | null;
    cloudObservationConfidence: number;
    cloudObservationSource: string;
    cloudAuthorityMode: string;
    cloudTransitionWeight: number;
    cloudFallbackReason: string | null;
    cloudAuthoritySources: readonly {
      source: string;
      provider: string;
      satellite: string;
      validTime: string;
      ageHours: number;
      confidence: number;
      weight: number;
    }[];
    liveManifestRevision: string | null;
    liveManifestGeneratedAt: string | null;
    liveManifestWeatherRegions: number;
    liveManifestOceanRegions: number;
    liveManifestRequests: number;
    liveManifestCacheHits: number;
    liveManifestPending: number;
    liveManifestFailures: number;
    liveManifestRetries: number;
    liveManifestResidentBytes: number;
    cloudCacheRequests: number;
    cloudCacheHits: number;
    cloudCacheRetries: number;
    cloudCacheFailures: number;
    cloudCachePending: number;
    cloudCacheResidentRegions: readonly string[];
    cloudCacheNextRegion: string | null;
    cloudCacheResidentBytes: number;
    cloudAssimilationWeight: number;
    cloudPhase: string;
    cloudBaseAGL: number;
    cloudBaseSource: string;
    cloudTopAGL: number;
    cloudTopTemperatureKelvin?: number;
    cloudTopPressureHectopascals?: number;
    cloudOpticalThickness: number;
    bathymetrySource: string;
    bathymetryDepthMeters: number;
    bathymetryRequests: number;
    bathymetryCacheHits: number;
    bathymetryPending: number;
    bathymetryFailed: number;
    oceanMaskSource: string;
    oceanMaskCoverage: number;
    oceanDataSource: string;
    oceanDataConfigured: boolean;
    oceanDataGridCells: number;
    oceanDataSchemaVersion: number | null;
    oceanDataRequests: number;
    oceanDataCacheHits: number;
    oceanDataRetries: number;
    oceanDataFailures: number;
    oceanDataPending: number;
    oceanDataActiveRegions: readonly string[];
    oceanDataResidentRegions: readonly string[];
    oceanDataNextRegion: string | null;
    oceanDataResidentBytes: number;
    oceanColourSource: string;
    oceanColourValidTime?: string;
    oceanColourFreshness: string;
    oceanRrs443: number;
    oceanRrs560: number;
    oceanRrs665: number;
    waveSource: string;
    waveValidTime?: string;
    waveFreshness: string;
    significantWaveHeightMeters: number;
    meanWavePeriodSeconds: number;
    meanWaveDirectionRadians: number;
    currentValidTime?: string;
    currentFreshness: string;
    currentEastMetersPerSecond: number;
    currentNorthMetersPerSecond: number;
    wakeInducedVerticalMetersPerSecond: number;
    wakeEncounterStrength: number;
    wakeVortexCount: number;
    contrailNodes: number;
    contrailProbability: number;
    insideCloud: boolean;
    icingPotential: number;
    icingPhase: string;
    reynoldsNumber: number;
    aeroSource: string;
  };

  // ── Semantic civilization ────────────────────────────────────────────────
  civilization: {
    release: string;
    manifestUrl: string;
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
    airportLights: number;
    airportLightTelemetry: import("../cesium/CesiumAirportLayer").AirportLightTelemetry;
    airportSurfaceDeltaMeters: number;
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
    debugMode: string;
    lod: {
      localTimeHours: number;
      nightFactor: number;
      regionalEmission: number;
      earthNightWeight: number;
      majorRoadGlowWeight: number;
      localRoadGlowWeight: number;
      buildingProxyWeight: number;
      buildingAggregateWeight: number;
      floorWeight: number;
      windowWeight: number;
      streetLampWeight: number;
      trafficWeight: number;
      localLightInteractionWeight: number;
      perceivedCivilizationEnergy: number;
    };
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
  } | null;

  // ── Nearest live traffic ──────────────────────────────────────────────────
  /**
   * Everything needed to diagnose a frozen aeroplane at a glance.
   *
   * `sampleAge` is how old the provider's observation is; `speed` and `heading`
   * are what the feed reported; `confidence` says whether this is observed or
   * extrapolated. A contact that is not moving is then immediately one of: no
   * reported speed, a stale sample, or a genuine zero — rather than a mystery.
   */
  traffic: {
    id: string;
    callsign: string;
    sampleAge: number;
    confidence: number;
    speed: number;
    heading: number;
    latitude: number;
    longitude: number;
    altitude: number;
    onGround: boolean;
  } | null;
}

export interface StuntToast {
  id: number;
  name: string;
  flavour: string;
  points: number;
}

export interface AirportLoadingState {
  active: boolean;
  iata: string;
  name: string;
  stage: string;
  detail: string;
  progress: number;
}

interface GameState {
  phase: GamePhase;
  paused: boolean;
  panel: UiPanel;
  hud: HudSnapshot;
  settings: GameSettings;
  worldSourceStatus: {
    requested: CesiumWorldSource;
    active: CesiumWorldSource;
    state: "loading" | "ready" | "fallback";
    detail: string;
  };
  telemetry: DevTelemetry | null;
  /**
   * Flights started, ever. The onboarding legend and the coaching hints use it
   * to stop for good once the player is no longer a first-time pilot.
   */
  flightsFlown: number;
  stunt: StuntToast | null;
  stuntPoints: number;
  /** Names of stunts pulled off at least once, for the flight journal. */
  stuntsLogged: string[];
  airportCommand: {
    nonce: number;
    kind: "takeoff" | "destination";
    airport: AirportCatalogEntry;
  } | null;
  airportLoading: AirportLoadingState;
  zenFlight: ZenFlightState;
  zenCommand: { nonce: number; target: ZenTarget } | null;
  training: TrainingUiState;
  trainingCommand: { nonce: number; lesson: TrainingLessonId } | null;

  startFlight: () => void;
  returnToMenu: () => void;
  setPaused: (paused: boolean) => void;
  togglePause: () => void;
  setPanel: (panel: UiPanel) => void;
  updateHud: (hud: Partial<HudSnapshot>) => void;
  setTelemetry: (telemetry: DevTelemetry | null) => void;
  updateSettings: (settings: Partial<GameSettings>) => void;
  setWorldSourceStatus: (status: Partial<GameState["worldSourceStatus"]>) => void;
  awardStunt: (name: string, flavour: string, points: number) => void;
  clearStunt: () => void;
  resetProgress: () => void;
  requestAirportAction: (kind: "takeoff" | "destination", airport: AirportCatalogEntry) => void;
  updateAirportLoading: (loading: Partial<AirportLoadingState>) => void;
  finishAirportLoading: () => void;
  startZenFlight: (target: ZenTarget) => void;
  updateZenFlight: (state: Partial<ZenFlightState>) => void;
  stopZenFlight: () => void;
  startTraining: (lesson: TrainingLessonId) => void;
  updateTraining: (state: Partial<TrainingUiState>) => void;
  stopTraining: () => void;
}

const defaultHud: HudSnapshot = {
  speed: 0,
  altitude: 0,
  radarAltitude: 0,
  throttle: 0,
  fuel: 100,
  heading: 180,
  pitch: 0,
  roll: 0,
  verticalSpeed: 0,
  gForce: 1,
  alpha: 0,
  stalled: false,
  directLaw: false,
  controlLaw: "assisted",
  gearDown: true,
  landed: true,
  boost: false,
  afterburner: 0,
  crashed: false,
  landingReport: "",
  fps: 0,
  fpsTarget: 120,
  terrainZoom: -1,
  terrainTiles: 0,
  terrainProvider: "",
  imageryMode: "composite",
  imageryLayerLabel: "",
  terrainSurfaceReady: 0,
  terrainSurfaceLoading: 0,
  terrainQueued: 0,
  terrainBuilding: 0,
  clock: "07:40",
  weatherLabel: "Clear",
  windLabel: "000° / 0 kt",
  aircraftName: getAircraftById("f-22-raptor").displayName,
  cameraMode: "Chase",
  fpmDivergence: 0,
  latFormatted: "40°38'28.7\" N",
  lonFormatted: "73°46'41.2\" W",
  mach: 0,
  atmosphericRegime: "TROPOSPHERE",
  rcsActive: false,
  reentryGlow: 0,
  navDestination: "KJFK",
  navDistanceNM: 0,
  navBearing: 0,
  localizerDev: 0,
  glideslopeDev: 0,
  locationLabel: "New York, United States",
  latitude: 40.6413,
  longitude: -73.7781,
  destinationLatitude: 40.6413,
  destinationLongitude: -73.7781,
  routeStartLatitude: 40.6413,
  routeStartLongitude: -73.7781,
  mapTerrainContours: [],
  mapRadiusMeters: 32_000,
  mapElevationMin: 0,
  mapElevationMax: 0,
  mapSourceLabel: "Terrain scan",
  zenActive: false,
  zenPhase: "idle",
  zenProgress: 0,
  zenMessage: "",
  traffic: []
};

const defaultSettings: GameSettings = {
  worldSource: "cesium-standard",
  quality: "high",
  frameRateTarget: "auto",
  volume: 0.7,
  muted: false,
  flyByWire: true,
  controlLaw: "assisted",
  // Off by default: with it on, moving a trackpad steers the aeroplane, and a
  // player who only meant to look around finds the nose has followed the
  // pointer. Camera-only is what an unconfigured pointer should do.
  mouseFlight: false,
  devTelemetry: false,
  renderLayers: defaultRenderLayers(),
  renderLayersPanel: false,
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: true,
  liveTraffic: true,
  startOnRunway: true,
  shadows: true,
  pixelRatioCap: 2,
  dayCycle: true,
  timeOfDay: 0.32,
  weather: "auto",
  worldSeed: 42_007
};

/** Exactly what `partialize` writes to localStorage. */
type PersistedState = Pick<GameState, "settings" | "stuntPoints" | "stuntsLogged" | "flightsFlown">;

const defaultTraining: TrainingUiState = {
  active: false,
  lesson: null,
  phase: "briefing",
  stepIndex: 0,
  stepCount: 0,
  instruction: "",
  hint: "",
  progress: 0,
  passed: null,
  score: 0
};

let stuntCounter = 0;
let airportCommandCounter = 0;
let zenCommandCounter = 0;
let trainingCommandCounter = 0;

export const useGameStore = create<GameState>()(
  persist(
    (set) => ({
      phase: "menu",
      paused: false,
      panel: "none",
      hud: defaultHud,
      telemetry: null,
      flightsFlown: 0,
      settings: defaultSettings,
      worldSourceStatus: {
        requested: defaultSettings.worldSource,
        active: defaultSettings.worldSource,
        state: "loading",
        detail: "Preparing Cesium World Terrain"
      },
      stunt: null,
      stuntPoints: 0,
      stuntsLogged: [],
      airportCommand: null,
      airportLoading: {
        active: false,
        iata: "",
        name: "",
        stage: "",
        detail: "",
        progress: 0
      },
      zenFlight: {
        active: false,
        phase: "idle",
        target: null,
        progress: 0,
        message: ""
      },
      zenCommand: null,
      training: defaultTraining,
      trainingCommand: null,

      startFlight: () =>
        set((state) => ({
          phase: "flying",
          panel: "none",
          paused: false,
          flightsFlown: state.flightsFlown + 1
        })),
      returnToMenu: () => set({ phase: "menu", panel: "none", paused: false }),
      setPaused: (paused) => set({ paused }),
      togglePause: () => set((state) => ({ paused: !state.paused })),
      setPanel: (panel) => set({ panel }),
      updateHud: (hud) => set((state) => ({ hud: { ...state.hud, ...hud } })),
      setTelemetry: (telemetry) => set({ telemetry }),
      updateSettings: (settings) =>
        set((state) => ({ settings: { ...state.settings, ...settings } })),
      setWorldSourceStatus: (status) =>
        set((state) => ({
          worldSourceStatus: { ...state.worldSourceStatus, ...status }
        })),
      awardStunt: (name, flavour, points) =>
        set((state) => {
          stuntCounter += 1;
          return {
            stunt: { id: stuntCounter, name, flavour, points },
            stuntPoints: state.stuntPoints + points,
            stuntsLogged: state.stuntsLogged.includes(name)
              ? state.stuntsLogged
              : [...state.stuntsLogged, name]
          };
        }),
      clearStunt: () => set({ stunt: null }),
      resetProgress: () =>
        set({ stuntPoints: 0, stuntsLogged: [], flightsFlown: 0, settings: defaultSettings }),
      requestAirportAction: (kind, airport) => {
        airportCommandCounter += 1;
        set({
          airportCommand: { nonce: airportCommandCounter, kind, airport },
          airportLoading:
            kind === "takeoff"
              ? {
                  active: true,
                  iata: airport.iata || airport.icao,
                  name: airport.name,
                  stage: "Preparing destination",
                  detail: "Reading airport and runway engineering data",
                  progress: 0.03
                }
              : {
                  active: false,
                  iata: "",
                  name: "",
                  stage: "",
                  detail: "",
                  progress: 0
                }
        });
      },
      updateAirportLoading: (loading) =>
        set((state) => ({ airportLoading: { ...state.airportLoading, ...loading } })),
      finishAirportLoading: () =>
        set((state) => ({
          airportLoading: { ...state.airportLoading, active: false, progress: 1 }
        })),
      startZenFlight: (target) => {
        zenCommandCounter += 1;
        set({
          phase: "flying",
          panel: "none",
          paused: false,
          zenCommand: { nonce: zenCommandCounter, target },
          zenFlight: {
            active: true,
            phase: "takeoff",
            target,
            progress: 0,
            message: "ATC clearance received · preparing departure"
          }
        });
      },
      updateZenFlight: (state) =>
        set((current) => ({ zenFlight: { ...current.zenFlight, ...state } })),
      stopZenFlight: () =>
        set({
          zenFlight: {
            active: false,
            phase: "idle",
            target: null,
            progress: 0,
            message: ""
          }
        }),
      startTraining: (lesson) => {
        trainingCommandCounter += 1;
        set({
          phase: "flying",
          panel: "none",
          paused: false,
          trainingCommand: { nonce: trainingCommandCounter, lesson },
          training: {
            ...defaultTraining,
            active: true,
            lesson,
            instruction: "Instructor on frequency · lesson starting"
          }
        });
      },
      updateTraining: (state) =>
        set((current) => ({ training: { ...current.training, ...state } })),
      stopTraining: () => set({ training: defaultTraining, trainingCommand: null })
    }),
    {
      name: SAVE_KEY,
      // Bump whenever the persisted shape changes. Discard stale cached states.
      // Version 8 exists to *re-run* the migration below, not to change the
      // shape of anything. Version 7 could leave `flyByWire: false` persisted,
      // which `effectiveControlLaw` reads as "permanently in the manoeuvre law"
      // — every protection off and the DIRECT LAW chip lit, with nothing in the
      // interface able to explain or undo it. Fixing the migration was not
      // enough on its own: a store already at 7 never runs it again, so the
      // aircraft stayed pinned. Bumping the version is what actually reaches
      // the players who have it.
      version: 8,
      migrate: (persisted, version): PersistedState => {
        const saved = (persisted ?? {}) as Partial<PersistedState>;
        // Older saves may contain a manual weather preset or an airborne-start
        // flag from before runway starts became the standard. Preserve normal
        // preferences and progress, while guaranteeing current live weather.
        //
        // Version 6 replaced the `assist` boolean with a three-way control law,
        // and a save that had turned assist off was migrated to Direct.
        //
        // That is no longer a place an aircraft may be left. Direct is
        // *momentary* — held on Shift — and sitting in it means no trim, no
        // protections and a divergent airframe, which reads as the game being
        // broken rather than as a setting. A player who inherited it had the
        // DIRECT LAW pill lit permanently, every protection off, and nothing in
        // the interface that could explain or undo it. Realistic is what "I want
        // to fly it myself" now means, so that is where such a save lands.
        const legacyAssist = (saved.settings as { assist?: boolean } | undefined)?.assist;
        const preferredLaw: ControlLawMode =
          version < 6 && legacyAssist === false
            ? "realistic"
            : (saved.settings?.controlLaw ?? "assisted");
        const migratedLaw: ControlLawMode = preferredLaw === "direct" ? "realistic" : preferredLaw;
        return {
          settings: {
            ...defaultSettings,
            ...(saved.settings ?? {}),
            controlLaw: migratedLaw,
            // Version 7 split the assist master switch out of the law picker,
            // and turned mouse-flight off by default. A save from before that
            // has neither field, and its stored `mouseFlight: true` is not a
            // preference anyone expressed — it was the old default, and it is
            // what made a trackpad steer the aeroplane. Both are reset.
            // The development pin, which `effectiveControlLaw` reads as "give me
            // the manoeuvre law permanently". No UI sets it, so a stored `false`
            // is always inherited rather than chosen — and inheriting it is what
            // pinned Direct Law on. Saves are brought back to the protected
            // default; the pin stays available to development builds.
            flyByWire: true,
            mouseFlight: version < 7 ? false : (saved.settings?.mouseFlight ?? false),
            startOnRunway: version < 4 ? true : (saved.settings?.startOnRunway ?? true),
            weather: "auto"
          },
          stuntPoints: saved.stuntPoints ?? 0,
          stuntsLogged: saved.stuntsLogged ?? [],
          flightsFlown: saved.flightsFlown ?? 0
        };
      },
      // Only durable preferences and progress are persisted — never the live
      // phase/HUD, or a reload would drop the player straight into a stale
      // flight with a frozen HUD.
      partialize: (state) => ({
        settings: { ...state.settings, weather: "auto" as const },
        stuntPoints: state.stuntPoints,
        stuntsLogged: state.stuntsLogged,
        flightsFlown: state.flightsFlown
      }),
      // Guard against a partial or hand-edited save: always fill gaps in
      // `settings` from the defaults rather than trusting what was stored.
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<GameState>;
        return {
          ...current,
          ...saved,
          settings: {
            ...defaultSettings,
            ...(saved.settings ?? {}),
            weather: "auto",
            // A save written before a layer existed must not leave it undefined,
            // which would read as "off" and silently hide a layer.
            renderLayers: normalizeRenderLayers(saved.settings?.renderLayers)
          }
        };
      }
    }
  )
);
