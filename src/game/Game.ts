import * as THREE from "three";
import { Cartographic } from "cesium";
import { Aircraft } from "../aircraft/Aircraft";
import type { FlightConfig, FlightInput } from "../aircraft/FlightDynamics";
import { StuntDetector } from "../aircraft/StuntDetector";
import { GEAR_CONTACT_DROP } from "../aircraft/GearGeometry";
import { getAircraftById } from "../data/aircraft";
import { HUD_UPDATE_INTERVAL } from "../utils/constants";
import { World } from "../world/World";
import { geodeticToECEF, type ECEFCoord } from "../world/GeoCoordinates";
import { computeAltitudeState, type AltitudeState } from "../world/AltitudeAPI";
import { CloudLayer } from "../world/weather/CloudLayer";
import { RainSystem } from "../world/weather/RainSystem";
import { WeatherDirector } from "../world/weather/WeatherDirector";
import { ContrailSystem } from "../effects/ContrailSystem";
import { FireSystem } from "../effects/FireSystem";
import { AirportBuilder, airportFacilityLayout } from "../world/airport/AirportBuilder";
import {
  clearAirports,
  rebaseAirports,
  runwaySurfaceHeightAt,
  runwayGeometryFromThresholds,
  siteRunways,
  type AirportSite
} from "../world/airport/AirportRegistry";
import { planRunwayDeparture } from "../world/airport/RunwayDeparturePlanner";
import {
  catalogAirportToNav,
  loadAirportCatalog,
  type AirportCatalogEntry,
  type CatalogRunway
} from "../data/AirportCatalog";
import { haversineDistance } from "../world/GeoCoordinates";
import { Atmosphere } from "./Atmosphere";
import { AudioManager } from "./AudioManager";
import { CameraController } from "./CameraController";
import {
  FloatingOrigin,
  rebaseRenderPosition,
  renderFrameRotation
} from "./FloatingOrigin";
import { GameLoop } from "./GameLoop";
import { InputManager } from "./InputManager";
import { PerformanceManager } from "./PerformanceManager";
import { AdaptiveQuality } from "./AdaptiveQuality";
import { Renderer } from "./Renderer";
import { RenderPipeline } from "./RenderPipeline";
import { SceneManager } from "./SceneManager";
import { useGameStore, type GameSettings } from "./store";
import { NavigationSystem } from "../ui/NavigationSystem";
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

/**
 * Zen Flight & Planetary Engine.
 */
/** How far ahead of the aircraft terrain is prefetched, in seconds. */
const PREFETCH_SECONDS = 30;
/**
 * Samples along the predicted flight path. The corridor is a polyline, not a
 * single point: at Mach 1.5 the 30 s horizon is ~15 km away, and streaming only
 * its endpoint leaves the ground between here and there unrefined.
 */
const CORRIDOR_SAMPLES = 6;

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, milliseconds));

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
  if (airport.type === "large_airport" && (longest >= 2_200 || airport.runways.length >= 2)) return "large";
  return "medium";
}

/**
 * Nearest catalog airport to a point, or null if none is within `maxMeters`.
 * Entries without runway records are skipped — they cannot drive geometry.
 */
function nearestCatalogAirport(
  airports: readonly AirportCatalogEntry[],
  reference: { latitude: number; longitude: number },
  maxMeters: number
): AirportCatalogEntry | null {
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
/** Within this of the active field, respawn there rather than re-installing one. */
const CRASH_LOCAL_AIRPORT_METERS = 60_000;
/** How far to look for a diversion field when the wreck is far from anywhere. */
const CRASH_DIVERSION_SEARCH_METERS = 400_000;

/** Runway footprint: fully flat inside this, natural terrain beyond the blend. */
const AIRFIELD_FLAT_RADIUS_M = 2000;
const AIRFIELD_BLEND_RADIUS_M = 3600;
export class Game {
  private readonly sceneManager = new SceneManager();
  private readonly renderer: Renderer;
  private readonly atmosphere: Atmosphere;
  private readonly pipeline: RenderPipeline;
  private readonly cameraController: CameraController;
  private readonly input = new InputManager();
  private readonly audio: AudioManager;
  private readonly performance = new PerformanceManager();
  private readonly adaptive = new AdaptiveQuality(1);
  private readonly origin = new FloatingOrigin();
  private readonly navSystem = new NavigationSystem();
  private readonly world: World;
  private readonly weather = new WeatherDirector("fair");
  private readonly clouds: CloudLayer;
  private readonly rain = new RainSystem();
  private readonly contrails = new ContrailSystem();
  private readonly fire = new FireSystem();
  private readonly stunts = new StuntDetector();
  private airport: AirportBuilder;
  /** Invalidates async airfield settling when the player chooses another airport. */
  private airfieldGeneration = 0;
  /** Freezes aircraft integration while a destination is assembled off-screen. */
  private airportTransitioning = false;
  private readonly player: Aircraft;
  private readonly loop: GameLoop;
  /** Seconds since the aircraft was wrecked, for the auto-respawn prompt. */
  private crashTimer = 0;
  private crashHandled = false;
  /** Guards the respawn against re-entry while an airport install is in flight. */
  private respawning = false;
  /** Number of floating-origin rebases so far, for the debug overlay. */
  private rebaseCount = 0;
  /** Development visual-capture mode: stream/render without integrating flight. */
  private debugFrozen = false;

  private settings: GameSettings;
  private unsubscribe: (() => void) | null = null;
  private hudTimer = 0;
  private spawnPoint = new THREE.Vector3();

  /** Cesium globe: terrain, imagery and OSM buildings. Null until it loads. */
  private cesium: CesiumFlightRuntime | null = null;
  private cesiumBridge: CesiumCameraBridge | null = null;
  /** Catalogue record currently represented by the active procedural airport. */
  private activeCatalogAirport: AirportCatalogEntry | null = null;
  /** Set on dispose so a late viewer promise tears itself down. */
  private disposed = false;
  /** Last minute-of-day pushed to Cesium's clock, to avoid per-frame Date churn. */
  private cesiumClockMinute = -1;
  /** Whether Cesium owns rendering; false only in the offline/procedural mode. */
  private readonly usesCesium: boolean;
  /** Resolves once the world, airport and aircraft are all in their final state. */
  readonly ready: Promise<void>;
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
  private readonly scratchFocus = new THREE.Vector3();
  private readonly horizonColor = new THREE.Color();
  private readonly rebaseRotation = new THREE.Quaternion();
  private readonly rebasePoint = new THREE.Vector3();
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
    this.usesCesium = cesiumHost !== undefined;
    this.clouds = new CloudLayer(this.settings.quality);

    this.renderer = new Renderer(canvas, this.settings);
    this.atmosphere = new Atmosphere(this.renderer.renderer, this.sceneManager.scene);
    this.pipeline = new RenderPipeline(this.renderer.renderer, this.settings.quality);
    this.cameraController = new CameraController(this.sceneManager.camera);
    this.audio = new AudioManager(this.settings);
    this.world = new World(this.sceneManager.scene, this.settings.quality, this.origin);
    this.weather.onLightning = (power) => this.atmosphere.strikeLightning(power);

    // A rebase moves the render origin. Every render-local entity must shift
    // by the same delta or they would silently teleport relative to each other.
    // The aircraft included — this is what makes the rebase imperceptible.
    this.origin.onRebase((_delta, oldOrigin, newOrigin) => {
      const frameRotation = renderFrameRotation(oldOrigin, newOrigin, this.rebaseRotation);

      rebaseRenderPosition(this.player.state.position, oldOrigin, newOrigin, this.rebasePoint);
      this.player.state.position.copy(this.rebasePoint);
      this.player.state.velocity.applyQuaternion(frameRotation);
      this.player.state.orientation.premultiply(frameRotation).normalize();

      rebaseRenderPosition(this.sceneManager.camera.position, oldOrigin, newOrigin, this.rebasePoint);
      this.sceneManager.camera.position.copy(this.rebasePoint);
      this.sceneManager.camera.quaternion.premultiply(frameRotation).normalize();
      this.cameraController.rebase(oldOrigin, newOrigin);

      rebaseRenderPosition(this.airport.group.position, oldOrigin, newOrigin, this.rebasePoint);
      this.airport.group.position.copy(this.rebasePoint);
      this.airport.group.quaternion.premultiply(frameRotation).normalize();
      rebaseAirports(oldOrigin, newOrigin);
      this.contrails.rebase(oldOrigin, newOrigin);
      this.rebaseCount += 1;
    });

    this.world.setSeed(this.settings.worldSeed);

    // The airfield must be registered *before* the world builds, because the
    // height field flattens terrain around it and the chunk meshes bake their
    // vertices from that height field once.
    clearAirports();
    this.airport = new AirportBuilder(this.chooseAirportSite(), !this.usesCesium);

    this.sceneManager.scene.add(this.world.build());
    // Fill the terrain ring before the first frame rather than streaming it in.
    this.world.primeAround(this.airport.site.x, this.airport.site.z);
    this.sceneManager.scene.add(this.airport.group);
    this.sceneManager.scene.add(this.clouds.mesh);
    this.sceneManager.scene.add(this.rain.mesh);
    this.sceneManager.scene.add(this.contrails.group);
    this.sceneManager.scene.add(this.fire.points);

    this.spawnPoint = this.findSpawn();
    this.player = new Aircraft(getAircraftById(state.selectedAircraftId), this.spawnPoint);
    // Launch according to user's setting preference (runway takeoff vs airborne cruise).
    this.launchFlight();
    this.sceneManager.scene.add(this.player.group);

    this.atmosphere.timeOfDay = this.settings.timeOfDay;
    this.atmosphere.cycleEnabled = this.settings.dayCycle;
    this.applyWeatherChoice();

    this.pipeline.attach(this.sceneManager.scene, this.sceneManager.camera);
    this.loop = new GameLoop(this.update);

    this.unsubscribe = useGameStore.subscribe((next, previous) => {
      if (next.selectedAircraftId !== previous.selectedAircraftId) {
        this.player.setSpec(getAircraftById(next.selectedAircraftId));
      }
      if (next.settings !== previous.settings) {
        this.applySettings(next.settings, previous.settings);
      }
      if (next.phase === "flying" && previous.phase === "menu") {
        this.launchFlight();
      }
      if (next.airportCommand?.nonce !== previous.airportCommand?.nonce && next.airportCommand) {
        if (next.airportCommand.kind === "destination") {
          this.navSystem.setDestination(catalogAirportToNav(next.airportCommand.airport));
        } else {
          void this.teleportToAirport(next.airportCommand.airport);
        }
      }
    });

    window.addEventListener("resize", this.onResize);
    this.onResize();

    this.ready = this.boot(cesiumHost);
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
    if (cesiumHost) await this.initCesium(cesiumHost).catch(() => undefined);

    // Sequenced, not raced: settling re-registers a circular footprint, so the
    // real airport has to be installed after it or it gets overwritten.
    await this.settleOnRealTerrain().catch(() => undefined);
    await this.adoptHomeAirport().catch(() => undefined);

    // Hold until the destination terrain pyramid is actually drawable, so the
    // first frame the player sees is the world they will fly, not a blur.
    await this.waitForAirportWorldReady(this.airfieldGeneration).catch(() => undefined);

    // Seat the aeroplane on the runway that finally exists.
    this.launchFlight();
    this.cameraController.snapTo(this.player);
  }

  /**
   * Brings up the Cesium globe and hands terrain rendering over to it.
   *
   * Asynchronous because ion's terrain and imagery endpoints are fetched before
   * the viewer can be built. The Three.js scene keeps rendering throughout, so a
   * slow or failed ion response degrades to the procedural globe rather than a
   * black screen.
   */
  private async initCesium(host: HTMLElement): Promise<void> {
    try {
      const runtime = await createCesiumFlightViewer(host);
      if (this.disposed) {
        runtime.destroy();
        return;
      }
      this.cesium = runtime;
      this.cesiumBridge = new CesiumCameraBridge(runtime.viewer);
      void loadAirportCatalog().then((catalog) => {
        if (this.disposed || runtime.viewer.isDestroyed()) return;
        runtime.airports.setCatalog(catalog.airports);
        const observer = this.origin.currentObserverGeodetic;
        runtime.airports.updateNearby(observer.latitude, observer.longitude, true);
      }).catch(() => undefined);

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
      // Keep the procedural world visible and playable rather than failing hard.
      console.error("Cesium globe failed to start; keeping the procedural world.", error);
    }
  }

  start(): void {
    this.loop.start();
  }

  dispose(): void {
    this.disposed = true;
    this.cesium?.destroy();
    this.cesium = null;
    this.cesiumBridge = null;
    this.loop.stop();
    this.unsubscribe?.();
    window.removeEventListener("resize", this.onResize);
    this.input.dispose();
    this.audio.dispose();
    this.pipeline.dispose();
    this.atmosphere.dispose();
    this.clouds.dispose();
    this.rain.dispose();
    this.contrails.dispose();
    this.fire.dispose();
    this.airport.dispose();
    this.world.dispose();
    this.renderer.dispose();
  }

  private applySettings(next: GameSettings, previous: GameSettings): void {
    this.settings = next;
    this.renderer.applySettings(next);
    this.audio.updateSettings(next);
    this.atmosphere.cycleEnabled = next.dayCycle;
    if (!next.dayCycle && next.timeOfDay !== previous.timeOfDay) {
      this.atmosphere.timeOfDay = next.timeOfDay;
    }
    if (next.weather !== previous.weather) this.applyWeatherChoice();
    if (next.quality !== previous.quality) {
      this.pipeline.applyPreset(next.quality);
      this.world.applyPreset(next.quality);
      this.clouds.setQuality(next.quality);
      this.pipeline.attach(this.sceneManager.scene, this.sceneManager.camera);
      // A preset change re-opens the headroom the governor is allowed to use.
      this.adaptive.setCeiling(1);
    }
  }

  private applyWeatherChoice(): void {
    if (this.settings.weather === "auto") return;
    this.weather.setPreset(this.settings.weather);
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

    await this.world.warmTerrain(ref.latitude, ref.longitude);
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
    const state = this.player.state;
    if (state.landed && !state.crashed && state.airspeed < 1) {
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

    const elevations = await this.surveyAirportElevations(home);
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
    const terrainProvider = this.cesium?.viewer.terrainProvider;
    if (!terrainProvider) return null;
    return resolveAirportElevations(terrainProvider, airport);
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
      await withTimeout(this.world.warmTerrain(airport.latitude, airport.longitude), 12_000)
        .catch(() => undefined);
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
        detail: "The runway is usable; unavailable optional scenery will continue loading in flight",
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
    const deadline = performance.now() + 12_000;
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
    elevations: AirportElevationFix | null = null
  ): void {
    this.activeCatalogAirport = airport;
    const navAirport = catalogAirportToNav(airport);
    this.navSystem.setDestination(navAirport);

    const fieldElevation = elevations?.fieldHeight ?? airport.elevationM;
    // Without a terrain sample the two datums are the same number by
    // definition, so the altimeter needs no correction.
    this.geoidSeparation = elevations ? airport.elevationM - elevations.fieldHeight : 0;
    /** Threshold heights in the render datum, preferring sampled terrain. */
    const thresholds = (runway: CatalogRunway): { le: number; he: number } => {
      const fix = elevations?.runways.get(runway.id);
      return fix
        ? { le: fix.leHeight, he: fix.heHeight }
        : { le: runway.leElevationM, he: runway.heElevationM };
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
        leElevation: this.origin.geodeticToRenderLocal({
          latitude: runway.leLat,
          longitude: runway.leLon,
          altitude: height.le
        }).y - centreSurface.y,
        heElevation: this.origin.geodeticToRenderLocal({
          latitude: runway.heLat,
          longitude: runway.heLon,
          altitude: height.he
        }).y - centreSurface.y
      };
    });
    const primary = runwaySites[0];
    const engineeringClass = airportEngineeringClass(airport);
    const facilityLayout = airportFacilityLayout(runwaySites, engineeringClass);
    const facilityGeodetic = this.origin.renderLocalToGeodetic(new THREE.Vector3(
      facilityLayout.x,
      centreSurface.y,
      facilityLayout.z
    ));
    const flatRadius = engineeringClass === "large" ? 360 : engineeringClass === "medium" ? 190 : 65;
    const blendRadius = flatRadius + (engineeringClass === "large" ? 300 : engineeringClass === "medium" ? 220 : 150);

    // Every height handed to the flattener must be in the same datum as the
    // heights it flattens. `fieldElevation` and `thresholds` are already
    // sampled from the rendered terrain, so the plateau lands on the ground
    // instead of hovering a geoid separation above it.
    this.world.setAirfields([{
      latitude: airport.latitude,
      longitude: airport.longitude,
      elevationMSL: fieldElevation,
      flatRadiusMeters: flatRadius,
      blendRadiusMeters: blendRadius,
      facilityPads: [{
        latitude: facilityGeodetic.latitude,
        longitude: facilityGeodetic.longitude,
        elevationMSL: fieldElevation,
        flatRadiusMeters: facilityLayout.radius,
        blendRadiusMeters: facilityLayout.radius + 170
      }],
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
    }]);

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
    this.fire.reset();
    this.launchRunway();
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
    if (this.settings.startOnRunway) {
      this.launchRunway();
    } else {
      this.launchAirborne();
    }
  }

  /**
   * Start sitting on the runway, lined up on the centreline, gear down,
   * engine at idle, ready for full takeoff roll.
   */
  private launchRunway(): void {
    const start = this.runwayStart();
    this.crashTimer = 0;
    this.crashHandled = false;
    this.fire.reset();
    this.contrails.reset();

    const scale = this.player.spec.scale;
    // Same undercarriage drop the model draws and the physics rests on, so the
    // aeroplane spawns with its tyres on the surface rather than 1.7 scale
    // units under it.
    const runwayY = start.position.y + GEAR_CONTACT_DROP * scale;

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
    state.afterburnerLevel = 0.0;
    state.velocity.set(0, 0, 0);
    state.airspeed = 0;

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
    const cruise = this.player.spec.takeoffSpeed * 1.6;
    state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(cruise);

    this.cameraController.snapTo(this.player);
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
      this.cameraController.addShake(0.6 + state.crashSeverity * 0.4);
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

  private readonly onResize = (): void => {
    this.renderer.resize();
    this.adaptive.reset();
    const size = new THREE.Vector2();
    this.renderer.renderer.getSize(size);
    this.sceneManager.resize(size.x, size.y);
    this.pipeline.resize(size.x, size.y);
  };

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
    const globe = this.cesium?.viewer.scene.globe;
    if (globe) {
      Cartographic.fromDegrees(
        longitude,
        latitude,
        0,
        this.cesiumGroundQuery
      );
      const cesiumElevation = globe.getHeight(this.cesiumGroundQuery);
      if (cesiumElevation !== undefined && Number.isFinite(cesiumElevation)) {
        elevation = cesiumElevation;
      }
    }
    return elevation;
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
    this.player.state.velocity.set(0, 0, 1)
      .applyQuaternion(this.player.state.orientation)
      .multiplyScalar(this.player.spec.takeoffSpeed * 1.6);
    this.player.state.landed = false;
    this.player.state.gearDown = false;
    this.player.state.crashed = false;
    this.player.state.throttle = 0.85;

    this.world.resetTerrain();
    this.contrails.reset();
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

  /** Freeze the aircraft while terrain, imagery, weather and rendering continue. */
  setDebugFrozen(frozen: boolean): void {
    this.debugFrozen = frozen;
  }

  /** Deterministic clear daylight for visual terrain comparisons. */
  prepareDebugCapture(): void {
    this.debugFrozen = true;
    this.weather.setPreset("clear");
    this.atmosphere.cycleEnabled = false;
    this.atmosphere.timeOfDay = 0.34;
  }

  setDebugCamera(mode: string): void {
    for (let i = 0; i < 4 && this.cameraController.mode.toLowerCase() !== mode.toLowerCase(); i += 1) {
      this.cameraController.cycle();
    }
    this.cameraController.snapTo(this.player);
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
      provider: this.world.terrainProviderName
    };
  }

  private readonly scratchSurface = new THREE.Vector3();
  private readonly scratchQuery = new THREE.Vector3();
  private readonly cesiumGroundQuery = new Cartographic();
  private readonly scratchPrefetch = new THREE.Vector3();
  private readonly scratchCorridorVel = new THREE.Vector3();
  private readonly scratchCorridorUp = new THREE.Vector3();
  /** Reused so corridor prediction allocates nothing per frame. */
  private readonly corridorECEF: ECEFCoord[] = Array.from(
    { length: CORRIDOR_SAMPLES },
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

  private readonly update = (dt: number, elapsed: number): void => {
    const store = useGameStore.getState();
    const controls = this.input.sample(dt);

    if (controls.pauseToggle && store.phase === "flying") store.togglePause();

    const active = store.phase === "flying" && !store.paused;

    // The world keeps breathing even behind the menu — the main menu renders
    // the live scene as its backdrop, so weather and light must keep moving.
    this.updateAtmosphere(dt, elapsed);

    if (active && !this.debugFrozen && !this.airportTransitioning) {
      this.updateFlight(dt, controls, store);
    } else {
      const geo = this.origin.renderLocalToGeodetic(this.player.position);
      this.altitudeState = computeAltitudeState(
        geo.altitude + this.geoidSeparation,
        this.groundElevationMSLAt(geo.latitude, geo.longitude) + this.geoidSeparation
      );
      // Idle: drift the camera around the parked aircraft for the menu shot.
      this.cameraController.update(this.player, dt, this.groundElevationBelowAircraft());
    }

    this.performance.update(dt);
    // Hold the frame budget by trading resolution for time. Only touched while
    // actually flying: the menu backdrop runs the same scene, but a paused or
    // idle frame is not evidence about the flying load.
    if (active && this.renderer.setRenderScale(this.adaptive.update(dt))) {
      this.onResize();
    }
    this.hudTimer += dt;
    if (this.hudTimer >= HUD_UPDATE_INTERVAL) {
      this.hudTimer = 0;
      this.publishHud();
    }

    // Cesium draws first, underneath: it owns the world and the sky. The
    // Three.js pass then composites the aircraft and effects over it.
    this.renderCesium();
    this.pipeline.render(this.sceneManager.scene, this.sceneManager.camera);
  };

  /** Point the Cesium camera at the Three.js camera's pose, then draw the globe. */
  private renderCesium(): void {
    const cesium = this.cesium;
    const bridge = this.cesiumBridge;
    if (!cesium || !bridge || cesium.viewer.isDestroyed()) return;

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

    // Cesium sizes its drawing buffer from the canvas's CSS box inside
    // `resize()`, which its *default* render loop would normally call. We drive
    // rendering ourselves, so we must call it — without this the buffer stays
    // 0x0 and the globe renders as solid black behind the aircraft. It early-
    // outs when the size is unchanged, so this is cheap per frame.
    cesium.viewer.resize();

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
    cesium.performance.updateFlightState({
      altitudeMeters: this.altitudeState.altitudeAGL,
      speedMetersPerSecond: this.player.state.velocity.length()
    });
    this.world.setRenderBlend(0);
    if (this.activeCatalogAirport) this.airport.group.visible = false;
    const observer = this.origin.currentObserverGeodetic;
    cesium.airports.updateNearby(observer.latitude, observer.longitude);
    cesium.viewer.render();
  }

  private updateFlight(
    dt: number,
    controls: ReturnType<InputManager["sample"]>,
    store: ReturnType<typeof useGameStore.getState>
  ): void {
    if (controls.gearToggle) this.player.gearDown = !this.player.gearDown;
    if (controls.cameraToggle) this.cameraController.cycle();
    if (controls.resetRequest) this.launchFlight();

    const input: FlightInput = {
      pitch: controls.pitch,
      roll: controls.roll,
      yaw: controls.yaw,
      throttle: controls.throttle,
      pitchTrim: controls.pitchTrim,
      brake: controls.brake,
      afterburner: controls.afterburner,
      directLaw: controls.directLaw
    };
    const config: FlightConfig = {
      assist: this.settings.assist,
      autoLevel: this.settings.autoLevel,
      infiniteFuel: this.settings.infiniteFuel,
      crashesEnabled: this.settings.crashesEnabled
    };

    const weather = this.weather.current;
    this.wind.set(
      Math.cos(weather.windDirection) * weather.windSpeed,
      0,
      Math.sin(weather.windDirection) * weather.windSpeed
    );

    // Ground height is a *planetary* query now: render-local → geodetic →
    // provider elevation → back to render-local Y. The old flat getTerrainHeight
    // took raw XZ, which only had meaning in the abandoned flat world.
    const ground = this.groundElevationBelowAircraft();
    const playerGeoBefore = this.origin.renderLocalToGeodetic(this.player.position);
    this.player.update(input, config, this.wind, ground, dt, playerGeoBefore.altitude);
    this.origin.setObserverRenderLocal(this.player.position);

    // Update canonical altitude state for all consumers.
    const playerGeo = this.origin.renderLocalToGeodetic(this.player.position);
    const terrainMSL = this.groundElevationMSLAt(playerGeo.latitude, playerGeo.longitude);
    this.altitudeState = computeAltitudeState(
      playerGeo.altitude + this.geoidSeparation,
      terrainMSL + this.geoidSeparation
    );

    // Turbulence shakes the camera, not the aircraft — buffet you can see is
    // more legible than buffet that fights your inputs.
    const buffet = weather.turbulence * (this.player.state.stalled ? 2.2 : 0.6);
    if (buffet > 0.05) this.cameraController.addShake(buffet * dt * 1.6);

    const stunt = this.stunts.update(this.player.state, dt);
    if (stunt) store.awardStunt(stunt.name, stunt.flavour, stunt.points);

    this.updateCrash(dt);
    this.fire.update(dt);
    this.contrails.update(dt, this.player, this.altitudeState.altitudeAGL);
    // Camera clearance needs render-local ground Y, not MSL.
    this.cameraController.update(this.player, dt, ground);
    this.audio.setEngine(this.player.throttle, this.player.speed);
  }

  /**
   * Advance weather, sky and the ground world, in that order — clouds, rain and
   * water all need this frame's sun direction and fog, so the atmosphere has to
   * resolve before anything samples it.
   */
  private updateAtmosphere(dt: number, elapsed: number): void {
    this.weather.update(dt);
    this.sceneManager.setViewAltitude(this.altitudeState.altitudeAGL);
    // Aim the shadow box a little ahead of the aircraft so its coverage is
    // spent on the ground the player is flying toward.
    this.atmosphere.setShadowFocus(
      this.scratchFocus.copy(this.player.position).addScaledVector(this.player.forwardVector, 500)
    );
    // Use geodetic MSL altitude for atmosphere, not render-local Y.
    this.atmosphere.setViewAltitude(this.altitudeState.altitudeMSL);
    this.atmosphere.update(dt, this.weather.current);

    this.atmosphere.getSunDirection(this.sunDirection);
    this.atmosphere.getHorizonColor(this.horizonColor);
    const fog = this.sceneManager.scene.fog as THREE.FogExp2;
    const cameraPosition = this.sceneManager.camera.position;

    this.clouds.setFog(fog.color, fog.density);
    this.clouds.update(
      dt,
      this.weather.current,
      cameraPosition,
      this.sunDirection,
      this.atmosphere.sun.color,
      this.horizonColor,
      this.atmosphere.dayFactor,
      this.origin.currentRefGeodetic.altitude,
      this.altitudeState.terrainElevationMSL
    );
    this.rain.update(dt, this.weather.current, cameraPosition, this.altitudeState.altitudeAGL);
    this.fire.setWind(this.wind);
    // Stars, Milky Way, moon and sun disc ride with the camera.
    this.atmosphere.updateSky(cameraPosition, this.weather.current.cloudiness, elapsed);
    // Runway lights come up as the sun goes down.
    this.airport.setNightFactor(1 - this.atmosphere.dayFactor);
    this.updateFlightCorridor();

    this.world.update(dt, elapsed, this.player.position, this.sunDirection, this.sceneManager.camera);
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
  private updateFlightCorridor(): void {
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
    }

    this.world.setFlightCorridor(this.corridorECEF);
  }

  /** A short grade for the most recent touchdown, shown while still rolling. */
  private landingReport(state: (typeof this.player)["state"]): string {
    if (state.crashed || state.landingReportTimer <= 0 || state.impactSpeed === 0) return "";
    const where = state.lastTouchdownOnRunway ? "on the runway" : "off-field";
    if (state.lastLandingScore > 0.82) return `Greaser ${where}`;
    if (state.lastLandingScore > 0.5) return `Good landing ${where}`;
    return `Firm landing ${where} · ${state.impactSpeed.toFixed(1)} m/s`;
  }

  private publishHud(): void {
    const state = this.player.state;
    const toDegrees = 180 / Math.PI;
    let heading = (this.player.heading * toDegrees) % 360;
    if (heading < 0) heading += 360;

    const geo = this.origin.renderLocalToGeodetic(state.position);
    const nav = this.navSystem.compute(geo, heading);

    // Use canonical altitude state: geodetic MSL, not render-local Y.
    const alt = this.altitudeState;

    const formatDMS = (deg: number, isLat: boolean): string => {
      const abs = Math.abs(deg);
      const d = Math.floor(abs);
      const m = Math.floor((abs - d) * 60);
      const s = ((abs - d - m / 60) * 3600).toFixed(1);
      const dir = isLat ? (deg >= 0 ? "N" : "S") : (deg >= 0 ? "E" : "W");
      return `${d}°${m}'${s}" ${dir}`;
    };

    useGameStore.getState().updateHud({
      speed: state.airspeed,
      altitude: alt.altitudeMSL,
      radarAltitude: alt.radarAltitude,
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
      gearDown: state.gearDown,
      landed: state.landed,
      boost: state.boost,
      afterburner: state.afterburnerLevel,
      crashed: state.crashed,
      landingReport: this.landingReport(state),
      fps: this.performance.fps,
      terrainZoom: this.world.terrainStats?.deepestVisibleZoom ?? -1,
      terrainTiles: this.world.terrainStats?.visibleTiles ?? 0,
      terrainProvider: this.world.terrainProviderName,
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
      localizerDev: nav.localizerDev,
      glideslopeDev: nav.glideslopeDev
    });
  }
}
