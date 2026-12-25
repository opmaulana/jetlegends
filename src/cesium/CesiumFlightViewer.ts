import {
  Cartesian3,
  Cartographic,
  Cesium3DTileset,
  CesiumTerrainProvider,
  Credit,
  DynamicAtmosphereLightingType,
  ImageryLayer,
  type ImageryProvider,
  Ion,
  IonGeocodeProviderType,
  PerspectiveFrustum,
  JulianDate,
  Math as CesiumMath,
  ShadowMode,
  SkyAtmosphere,
  TerrainProvider,
  UrlTemplateImageryProvider,
  Viewer,
  WebMercatorTilingScheme,
  createGooglePhotorealistic3DTileset,
  createOsmBuildingsAsync,
  createWorldImageryAsync,
  createWorldTerrainAsync,
  sampleTerrainMostDetailed
} from "cesium";
import type { SkyModelState } from "../game/SkyModel";
import type { RenderLayerState } from "../game/RenderLayers";
import { civilizationLodWeights, type NightLightingQuality } from "../world/night";
import type { CivilizationRenderBudget } from "../game/AdaptiveQuality";
import { getWorldPerfIsolationAtBoot } from "../game/WorldPerfBenchmarkConfig";
import { warmSpawnWorld, type SpawnWorldResult } from "../world/semantic";
import "cesium/Build/Cesium/Widgets/widgets.css";
import type { CesiumFlightConfig } from "./CesiumFlightConfig";
import { readCesiumFlightConfig } from "./CesiumFlightConfig";
import { AircraftGroundProbe } from "./elevation/AircraftGroundProbe";
import { CesiumAirportLayer } from "./CesiumAirportLayer";
import {
  detailBlendFor,
  enforceImageryLayerOrder,
  imageryDebugTargets,
  nightImageryTone,
  type ImageryDebugMode,
  groundMetresPerPixel,
  createEarthAtNightLayer,
  createSentinelLayer,
  planetImageryPlan
} from "./PlanetImagery";
import {
  createGoogleTileSession,
  fetchIonGoogleImageryEndpoint,
  googleImageryProvider,
  ionGoogleImageryProvider
} from "./GoogleImagery";
import { proceduralWorldOpacityForAltitude } from "./CesiumWorldBlend";
import { CesiumGroundShading, type CloudShadowCaster } from "./ground/CesiumGroundShading";
import { CesiumImagePipeline, type ImagePipelineTelemetry } from "./post/CesiumImagePipeline";
import type { Look } from "../game/postfx/LookGrade";
import {
  SemanticCivilizationSystem,
  type CivilizationDebugMode
} from "./SemanticCivilizationSystem";
import type { CesiumSurfaceSampler } from "./CesiumRunwayElevations";
import {
  GOOGLE_PHOTOREALISTIC_ION_ASSET_ID,
  cesiumWorldLoadPlan,
  resolveCesiumWorldSource,
  worldSourceFallbackReason,
  type CesiumWorldSource
} from "./CesiumWorldSource";

/**
 * Point Cesium's sun at the game's time of day.
 *
 * Cesium lights the globe from `viewer.clock`, which otherwise sits at the real
 * wall-clock time and has nothing to do with the simulation's own day/night
 * cycle. The two then contradict each other: the HUD reads 07:41 while Cesium
 * renders the night side, and terrain, fog and atmosphere all go black.
 *
 * `dayFraction` is `Atmosphere.timeOfDay` (0..1 of a *local* day). Converting to
 * UTC needs the observer's longitude, at the nominal 15 degrees per hour.
 * Returns the UTC hour it set, for tests and debugging.
 */
export function setCesiumLocalTime(
  viewer: Viewer,
  dayFraction: number,
  longitudeDeg: number
): number {
  const localHours = (((dayFraction % 1) + 1) % 1) * 24;
  const utcHours = localHours - longitudeDeg / 15;
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  viewer.clock.currentTime = JulianDate.fromDate(
    new Date(midnight.getTime() + utcHours * 3_600_000)
  );
  return utcHours;
}

/**
 * Keeps Cesium's clock on the simulation's local time of day; the only writer
 * of it. The clock does not animate here, so the time holds between writes.
 * It is rewritten only when the local minute changes or the observer moves a
 * quarter degree of longitude (one minute of solar time): the sun cannot move
 * visibly faster, and every write allocates.
 */
export class CesiumSunClock {
  private minute = -1;
  private longitude = Number.NaN;

  /** Returns whether Cesium's clock was rewritten. */
  sync(viewer: Viewer, dayFraction: number, longitudeDegrees: number): boolean {
    const minute = Math.floor((((dayFraction % 1) + 1) % 1) * 1440);
    if (minute === this.minute && Math.abs(longitudeDegrees - this.longitude) < 0.25) return false;
    this.minute = minute;
    this.longitude = longitudeDegrees;
    setCesiumLocalTime(viewer, dayFraction, longitudeDegrees);
    return true;
  }
}

export interface FlightFrameState {
  altitudeMeters: number;
  speedMetersPerSecond: number;
  dayFraction?: number;
  nightFactor?: number;
  atmosphericScatter?: number;
  quality?: NightLightingQuality;
  /** Grade and bloom for this frame, from the sun and the weather. */
  look?: Look;
  /** Surface wind: speed in m/s, and where it blows from (radians clockwise from north). */
  wind?: { speed: number; fromRadians: number };
  /** 0..1 how wet the ground is. */
  wetness?: number;
  /** Cumulus volumes shading the ground, nearest first. */
  cloudShadows?: readonly CloudShadowCaster[];
  renderBudget?: CivilizationRenderBudget;
  predictedPositions?: readonly { latitude: number; longitude: number; priority?: number }[];
  /**
   * Destination and heading for route-ahead semantic warming. Supplied from the
   * existing destination model; there is no flight-plan subsystem behind it.
   */
  navigation?: {
    destinationLatitude?: number;
    destinationLongitude?: number;
    headingDegrees?: number;
  };
}

/**
 * The subset of `Cesium3DTileset` streaming knobs that decide whether a city
 * loads as one coherent region or as a checkerboard of finished tiles.
 * Structural, so tests can verify the policy without booting a real tileset.
 */
export interface BuildingStreamingTileset {
  maximumScreenSpaceError: number;
  preloadWhenHidden: boolean;
  cullRequestsWhileMoving: boolean;
  cullRequestsWhileMovingMultiplier: number;
  progressiveResolutionHeightFraction: number;
  foveatedScreenSpaceError: boolean;
  dynamicScreenSpaceError: boolean;
  dynamicScreenSpaceErrorDensity: number;
  dynamicScreenSpaceErrorFactor: number;
  dynamicScreenSpaceErrorHeightFalloff: number;
}

/** Baseline building refinement error; the performance controller floats above it. */
// Semantic massing guarantees that the whole city already exists, so the
// premium tileset is a refinement layer rather than the sole representation.
// A map-view default of 16 over-refines thousands of individual OSM meshes in
// a fast flight viewport (roughly 1,600 Cesium commands over Manhattan). Keep
// the premium silhouette, but spend detail where projected size warrants it.
export const BUILDING_BASE_SCREEN_SPACE_ERROR = 36;

/**
 * Make city streaming a *regional* decision instead of per-tile pop-in.
 *
 * Cesium's defaults optimise for a mostly stationary map camera, and each one
 * works against a fast, low aircraft in its own way:
 *
 *  - Foveated deferral refines the screen centre first, so one patch of a city
 *    gets full skyscrapers while its neighbours in the same view stay flat.
 *    Off: every tile at the same screen-space error refines together.
 *  - Request culling while moving cancels loads whenever the camera moves
 *    faster than a map pan — which for a jet is always. Tiles then only stream
 *    once the aircraft arrives on top of them, which is exactly "buildings
 *    appear as the aircraft approaches". The multiplier is lowered so flight
 *    speed no longer starves streaming; culling stays on so genuinely
 *    left-behind requests are still dropped.
 *  - The progressive-resolution pass loads a coarse full-coverage
 *    representation of the visible region *first* and refines afterwards:
 *    coverage before detail, which is the regional-handoff behaviour.
 *  - Dynamic screen-space error relaxes refinement for tiles far down the
 *    view ray when the camera is low, so the horizon simplifies smoothly with
 *    distance instead of alternating between full detail and nothing.
 */
export function configureBuildingStreaming(tileset: BuildingStreamingTileset): void {
  tileset.maximumScreenSpaceError = BUILDING_BASE_SCREEN_SPACE_ERROR;
  tileset.preloadWhenHidden = true;
  tileset.cullRequestsWhileMoving = true;
  tileset.cullRequestsWhileMovingMultiplier = 8;
  tileset.progressiveResolutionHeightFraction = 0.5;
  tileset.foveatedScreenSpaceError = false;
  tileset.dynamicScreenSpaceError = true;
  tileset.dynamicScreenSpaceErrorDensity = 0.0006;
  tileset.dynamicScreenSpaceErrorFactor = 8;
  tileset.dynamicScreenSpaceErrorHeightFalloff = 0.35;
}

export interface CesiumFlightRuntime {
  viewer: Viewer;
  /** The source actually on screen; may be standard after a safe fallback. */
  worldSource: CesiumWorldSource;
  requestedWorldSource: CesiumWorldSource;
  fallbackReason?: string;
  performance: CesiumFlightPerformanceController;
  /** Earth-fixed catalogue runways, clamped in Cesium's terrain depth pass. */
  airports: CesiumAirportLayer;
  /** Procedural classification shaded directly on Cesium World Terrain. */
  terrainDetails?: CesiumGroundShading;
  /** Height queries against the one world source that is actually selected. */
  surface: CesiumSurfaceSampler;
  /** Apply the same Three.js SkyMesh scattering contract to Cesium's sky. */
  setSkyModel(state: Readonly<SkyModelState>): void;
  /** Live per-layer render switchboard, for in-game attribution of draw cost. */
  setRenderLayers(layers: RenderLayerState): void;
  /** Undefined when ion is not configured or the tileset failed to load. */
  osmBuildings?: Cesium3DTileset;
  /** Google Photorealistic 3D Tiles, ion asset 2275207. */
  googlePhotorealistic?: Cesium3DTileset;
  /** Overture-derived semantic roads/buildings and shared night activity. */
  semanticCivilization?: SemanticCivilizationSystem;
  /**
   * Hold for the minimum semantic near-field under a spawn point.
   *
   * Resolves `undefined` when this world has no availability service, i.e. every
   * indexed-static regional pack, so the spawn path is unchanged for them.
   */
  warmSemanticSpawn(
    latitude: number,
    longitude: number,
    timeoutMs?: number
  ): Promise<SpawnWorldResult | undefined>;
  /** True once the currently framed terrain/tilesets have no pending tiles. */
  isInitialViewReady(): boolean;
  destroy(): void;
}

/**
 * Builds the base imagery layer and terrain provider.
 *
 * Two sourcing modes share one viewer: Cesium ion (World Terrain + World
 * Imagery, requires a token) and the self-hosted Sentinel-2/Copernicus
 * endpoints produced by scripts/geodata. ion is preferred when a token exists
 * because it also unlocks the OSM Buildings tileset.
 */
/**
 * Google's 2D satellite raster for Hybrid mode.
 *
 * Two routes, in order of preference:
 *
 *  1. **Cesium ion asset 3830182**, which is Google Maps 2D imagery served as an
 *     ordinary ion imagery asset. No second credential, no session handshake, no
 *     expiry to manage, and it bills through the ion token the app already has.
 *     This is the default.
 *  2. **Google's Map Tiles API directly**, used only when a Maps Platform key is
 *     configured — for callers who would rather Google billed them. This is the
 *     path that needs `createSession`, because CesiumJS has no Google 2D imagery
 *     provider to do it for you.
 *
 * Either way a failure degrades to Cesium World Imagery rather than refusing to
 * boot: a Hybrid flight with Cesium's raster is still a working globe. The
 * fallback is logged rather than silent, because "why does Hybrid look like
 * standard" needs an answer.
 */
async function createGoogleBaseImagery(config: CesiumFlightConfig): Promise<ImageryProvider> {
  if (config.useGoogleMaps) {
    try {
      const session = await createGoogleTileSession(config.googleMapsApiKey, config.googleMapType);
      return googleImageryProvider(config.googleMapsApiKey, session);
    } catch (error) {
      console.warn("Google Map Tiles session failed; falling back to the ion-hosted asset.", error);
    }
  }
  try {
    // Deliberately not `IonImageryProvider.fromAssetId`: ion publishes this
    // asset as externalType GOOGLE_2D_MAPS, which CesiumJS 1.129 rejects with
    // "Unrecognized Cesium ion imagery type". The asset is fine — only the
    // client's type switch is behind. See `fetchIonGoogleImageryEndpoint`.
    const resolve = () =>
      fetchIonGoogleImageryEndpoint(config.googleImageryIonAssetId, config.ionToken);
    return ionGoogleImageryProvider(await resolve(), resolve);
  } catch (error) {
    console.warn(
      `ion asset ${config.googleImageryIonAssetId} unavailable; ` +
        "Hybrid is using Cesium World Imagery.",
      error
    );
    return createWorldImageryAsync();
  }
}

async function createGeodataSources(
  config: CesiumFlightConfig,
  useGoogleImagery = false
): Promise<{
  baseLayer: ImageryLayer;
  terrainProvider: TerrainProvider;
}> {
  if (config.useIon) {
    // Must be set before any ion-backed asset is requested, including the
    // imagery and terrain calls immediately below.
    Ion.defaultAccessToken = config.ionToken;
    // Hybrid swaps *only* the raster. Terrain — including the vertex normals and
    // the water mask below — stays Cesium's, because Google's 2D tiles are
    // colour and nothing else. Everything downstream of geometry (water
    // shading, OSM buildings, our own overlays) is therefore unaffected by the
    // choice of imagery, which is the whole point of the mode.
    // ── Layer zero is Sentinel-2, always ────────────────────────────────
    // Not Cesium World Imagery, and emphatically not a night basemap: there is
    // one Earth, and Sentinel is it. What changes after sunset is the lighting
    // on this dataset, not the dataset. See `PlanetImagery`.
    //
    // Google 2D, when selected, is a *local detail* provider layered above —
    // it is not a replacement planet.
    const imageryPromise = createSentinelLayer(config.sentinelAssetId).then(
      (layer) => layer.imageryProvider
    );
    void useGoogleImagery;
    const [imageryProvider, terrainProvider] = await Promise.all([
      imageryPromise,
      // Vertex normals give the globe real shading instead of a flat-lit
      // heightmap look.
      //
      // The water mask is now requested too. It marks which parts of a tile are
      // ocean, lake or river, and Cesium shades those with an animated,
      // sun-specular water surface instead of painting them as flat imagery —
      // the difference between the Atlantic off JFK reading as a sheet of teal
      // card and reading as water. It costs one extra byte-array per terrain
      // tile; the frame-budget governor can still trade resolution under load.
      createWorldTerrainAsync({ requestVertexNormals: true, requestWaterMask: true })
    ]);
    return { baseLayer: new ImageryLayer(imageryProvider), terrainProvider };
  }

  const imageryProvider = new UrlTemplateImageryProvider({
    url: config.imageryUrl,
    tilingScheme: new WebMercatorTilingScheme(),
    minimumLevel: 0,
    maximumLevel: config.imageryMaximumLevel,
    tileWidth: 256,
    tileHeight: 256,
    enablePickFeatures: false,
    hasAlphaChannel: false,
    credit: new Credit(config.imageryCredit)
  });

  const terrainProvider = await CesiumTerrainProvider.fromUrl(config.terrainUrl, {
    requestVertexNormals: true,
    requestWaterMask: false,
    credit: config.terrainCredit
  });

  return { baseLayer: new ImageryLayer(imageryProvider), terrainProvider };
}

/**
 * Physically-motivated atmospheric scattering for the whole scene.
 *
 * Cesium ships a real Rayleigh/Mie model and then leaves most of it at generic
 * defaults, which is why the sky read as a flat gradient regardless of sun
 * angle. Everything set here is the same small set of parameters a physical
 * sky model takes, so the result stays coherent as the sun moves rather than
 * being a look tuned for one time of day.
 */
function configureAtmosphere(viewer: Viewer): (state: Readonly<SkyModelState>) => void {
  const { scene } = viewer;

  // Drive both the sky dome and the ground haze from the sun's actual
  // direction. Without this the terminator is a fixed screen-space gradient:
  // the globe stayed lit the same way at 18:00 as at noon, so sunsets never
  // reddened the terrain, only the sky.
  scene.atmosphere.dynamicLighting = DynamicAtmosphereLightingType.SUNLIGHT;

  // Rayleigh scattering is strongly wavelength-dependent — this ratio is why
  // the sky is blue overhead and why the low sun turns orange after the blue
  // has been scattered out of the line of sight. Mie is near-grey: it is the
  // aerosol term that produces haze and the bright disc around the sun.
  const rayleigh = new Cartesian3(5.5e-6, 13.0e-6, 28.4e-6);
  const mie = new Cartesian3(21e-6, 21e-6, 21e-6);
  const liveRayleigh = new Cartesian3();
  const liveMie = new Cartesian3();

  scene.atmosphere.rayleighCoefficient = rayleigh;
  scene.atmosphere.mieCoefficient = mie;
  // Scale heights: how quickly each population thins with altitude. Air is
  // well mixed to ~10 km, aerosols sit much lower, which is what keeps haze in
  // the valleys while the upper sky stays clear.
  scene.atmosphere.rayleighScaleHeight = 10_000;
  scene.atmosphere.mieScaleHeight = 3_200;
  // Forward-scattering bias. Real aerosols scatter strongly forward, giving the
  // glow around a low sun instead of a uniform wash.
  scene.atmosphere.mieAnisotropy = 0.9;
  scene.atmosphere.lightIntensity = 10;

  if (scene.skyAtmosphere) {
    // Per-fragment evaluation. The default per-vertex path bands visibly across
    // the sky dome's coarse triangles, especially near the terminator.
    scene.skyAtmosphere.perFragmentAtmosphere = true;
    scene.skyAtmosphere.atmosphereRayleighCoefficient = rayleigh;
    scene.skyAtmosphere.atmosphereMieCoefficient = mie;
    scene.skyAtmosphere.atmosphereRayleighScaleHeight = 10_000;
    scene.skyAtmosphere.atmosphereMieScaleHeight = 3_200;
    scene.skyAtmosphere.atmosphereMieAnisotropy = 0.9;
    scene.skyAtmosphere.atmosphereLightIntensity = 50;
  }

  // Aerial perspective: distant terrain fading into the sky colour is most of
  // what sells scale from altitude. Cesium's default is tuned for a mapping
  // camera looking down, and reads as too thick from a cockpit.
  scene.fog.enabled = true;
  scene.fog.density = 0.0002;
  scene.fog.minimumBrightness = 0.03;

  return (state: Readonly<SkyModelState>) => {
    Cartesian3.multiplyByScalar(rayleigh, state.rayleigh / 3, liveRayleigh);
    Cartesian3.multiplyByScalar(mie, state.mieCoefficient / 0.005, liveMie);
    scene.atmosphere.rayleighCoefficient = liveRayleigh;
    scene.atmosphere.mieCoefficient = liveMie;
    scene.atmosphere.mieAnisotropy = state.mieDirectionalG;
    scene.atmosphere.lightIntensity = state.showSunDisc ? 10 : 6.5;
    if (scene.skyAtmosphere) {
      scene.skyAtmosphere.atmosphereRayleighCoefficient = liveRayleigh;
      scene.skyAtmosphere.atmosphereMieCoefficient = liveMie;
      scene.skyAtmosphere.atmosphereMieAnisotropy = state.mieDirectionalG;
      scene.skyAtmosphere.atmosphereLightIntensity = state.showSunDisc ? 50 : 32;
    }
  };
}

/**
 * Creates exactly one selected Earth renderer. Standard mode owns terrain and
 * imagery through a Cesium globe; Google mode owns a globe-less photorealistic
 * tileset. The aircraft and airborne effects stay in the Three.js layer above.
 */
export async function createCesiumFlightViewer(
  container: Element | string,
  config: CesiumFlightConfig = readCesiumFlightConfig()
): Promise<CesiumFlightRuntime> {
  const worldPerformanceIsolation = getWorldPerfIsolationAtBoot();
  const systemMinimal = worldPerformanceIsolation === "system-minimal-cesium";
  const suppressSemanticCivilization = [
    "base",
    "system-base-cesium",
    "system-minimal-cesium"
  ].includes(worldPerformanceIsolation);
  const suppressBuildingTileset = [
    "base",
    "roads-basic",
    "no-buildings",
    "massing-only",
    "no-osm-buildings",
    "system-base-cesium",
    "system-minimal-cesium"
  ].includes(worldPerformanceIsolation);
  const requestedWorldSource = config.worldSource;
  const configuredWorldSource = resolveCesiumWorldSource(
    requestedWorldSource,
    config.useIon,
    config.useGoogleMaps
  );
  const googleRequested = configuredWorldSource === "google-photorealistic";

  let googlePhotorealistic: Cesium3DTileset | undefined;
  const declinedReason = worldSourceFallbackReason(
    requestedWorldSource,
    config.useIon,
    config.useGoogleMaps
  );
  let fallbackReason: string | undefined = declinedReason ?? undefined;
  if (declinedReason) {
    console.warn(`${declinedReason} Using the standard Cesium world.`);
  }

  let worldSource: CesiumWorldSource = configuredWorldSource;
  // ion backs terrain and buildings in both Cesium-globe modes and the
  // photorealistic tileset in the third, so the token is set for all of them.
  if (config.useIon) Ion.defaultAccessToken = config.ionToken;
  // This branch is the load boundary: photorealistic never constructs imagery
  // or a terrain provider, and neither Cesium-globe mode requests the Google
  // tileset. Hybrid differs from standard by exactly one thing — which raster
  // `createGeodataSources` builds.
  const loadPlan = cesiumWorldLoadPlan(worldSource);
  let standardSources: Awaited<ReturnType<typeof createGeodataSources>> | undefined =
    loadPlan.standardGeodata && !systemMinimal
      ? await createGeodataSources(config, loadPlan.googleImagery)
      : undefined;

  const instantiateViewer = (
    googleMode: boolean,
    sources?: Awaited<ReturnType<typeof createGeodataSources>>
  ): Viewer =>
    new Viewer(container, {
      animation: false,
      baseLayerPicker: false,
      fullscreenButton: false,
      // Google Photorealistic Tiles may only be paired with Google's geocoder.
      // The toolbar remains hidden in this flight UI, but the provider is still
      // configured correctly for any future search surface.
      geocoder: googleMode ? IonGeocodeProviderType.GOOGLE : false,
      homeButton: false,
      infoBox: false,
      navigationHelpButton: false,
      sceneModePicker: false,
      selectionIndicator: false,
      timeline: false,
      ...(sources
        ? {
            baseLayer: sources.baseLayer,
            terrainProvider: sources.terrainProvider
          }
        : {
            baseLayer: false as const,
            globe: false as const
          }),
      scene3DOnly: true,
      // A globe-less Google viewer otherwise suppresses Cesium's sky dome. The
      // flight compositor delegates its sky to Cesium, so provide it explicitly.
      skyAtmosphere: googleMode ? new SkyAtmosphere() : undefined,
      requestRenderMode: false,
      useBrowserRecommendedResolution: false,
      msaaSamples: config.msaaSamples,
      orderIndependentTranslucency: false,
      shadows: false,
      terrainShadows: ShadowMode.RECEIVE_ONLY,
      contextOptions: {
        requestWebgl1: false,
        allowTextureFilterAnisotropic: true,
        webgl: {
          alpha: false,
          antialias: false,
          depth: true,
          failIfMajorPerformanceCaveat: false,
          powerPreference: "high-performance",
          premultipliedAlpha: false,
          preserveDrawingBuffer: false,
          stencil: false
        }
      }
    });

  // Until the runtime object is returned, this function owns the viewer. Any
  // later async setup failure must destroy that context here; the caller cannot
  // clean up a viewer it never received.
  let ownedViewer: Viewer | undefined;
  try {
    let viewer = instantiateViewer(systemMinimal ? false : googleRequested, standardSources);
    ownedViewer = viewer;
    if (googleRequested && !systemMinimal) {
      try {
        // The viewer's WebGL context initializes Cesium's GPU limits before a
        // tileset constructs its environment maps. This shell contains no globe,
        // imagery or terrain, so it still loads only the selected Google source.
        googlePhotorealistic = await createGooglePhotorealistic3DTileset(
          { onlyUsingWithGoogleGeocoder: true },
          {
            maximumScreenSpaceError: config.googleMaximumScreenSpaceError,
            cacheBytes: config.googleCacheMegabytes * 1024 * 1024,
            maximumCacheOverflowBytes: config.googleCacheOverflowMegabytes * 1024 * 1024,
            cullRequestsWhileMoving: true,
            cullRequestsWhileMovingMultiplier: 80,
            dynamicScreenSpaceError: true,
            dynamicScreenSpaceErrorFactor: 28,
            foveatedScreenSpaceError: true,
            progressiveResolutionHeightFraction: 0.25,
            enableCollision: true,
            showCreditsOnScreen: true
          }
        );
      } catch (error) {
        fallbackReason = "Google tiles could not be opened with this token or network connection.";
        console.warn(`${fallbackReason} Using the standard Cesium world.`, error);
        viewer.destroy();
        ownedViewer = undefined;
        worldSource = "cesium-standard";
        standardSources = await createGeodataSources(config);
        viewer = instantiateViewer(false, standardSources);
        ownedViewer = viewer;
      }
    }

    const globe = cesiumWorldLoadPlan(worldSource).cesiumGlobe ? viewer.scene.globe : undefined;
    if (globe) {
      globe.maximumScreenSpaceError = config.maximumScreenSpaceError;
      globe.tileCacheSize = config.tileCacheSize;
      globe.loadingDescendantLimit = 20;
      globe.preloadAncestors = true;
      globe.preloadSiblings = false;
      globe.depthTestAgainstTerrain = true;
      globe.showSkirts = true;
      globe.enableLighting = true;
      globe.dynamicAtmosphereLighting = true;
      globe.dynamicAtmosphereLightingFromSun = true;
      globe.baseColor.alpha = 1;
    }

    const setSkyModel = configureAtmosphere(viewer);
    if (systemMinimal) {
      if (viewer.scene.skyBox) viewer.scene.skyBox.show = false;
      if (viewer.scene.skyAtmosphere) viewer.scene.skyAtmosphere.show = false;
      viewer.scene.sun.show = false;
      viewer.scene.moon.show = false;
    }
    viewer.scene.highDynamicRange = viewer.scene.highDynamicRangeSupported;
    viewer.scene.postProcessStages.fxaa.enabled = config.msaaSamples <= 1;
    viewer.resolutionScale = config.maximumResolutionScale;
    viewer.scene.screenSpaceCameraController.minimumZoomDistance = 2;
    viewer.scene.screenSpaceCameraController.maximumZoomDistance = 80_000_000;

    // Start with a physically useful far view instead of Cesium's generic home.
    viewer.camera.frustum.near = 0.5;
    viewer.camera.frustum.far = 100_000_000;

    // The aircraft drives the camera; Cesium's own mouse navigation would fight
    // it and lets the player drift away from the aeroplane.
    viewer.scene.screenSpaceCameraController.enableInputs = false;

    if (googlePhotorealistic) {
      viewer.scene.primitives.add(googlePhotorealistic);
      console.info(
        `Google Photorealistic 3D Tiles active (Cesium ion asset ${GOOGLE_PHOTOREALISTIC_ION_ASSET_ID}).`
      );
    }

    // Set once the semantic world (and with it the terrain elevation service) exists.
    let groundProbe: AircraftGroundProbe | undefined;
    // `scene.sampleHeight` renders a pick pass: answer repeat asks within a
    // frame (physics, camera, shadow) from one pass.
    let photorealisticFrame = 0;
    if (googlePhotorealistic) {
      viewer.scene.preRender.addEventListener(() => {
        photorealisticFrame += 1;
      });
    }
    const photorealisticAsk = {
      frame: -1,
      longitude: 0,
      latitude: 0,
      height: undefined as number | undefined
    };
    const surface: CesiumSurfaceSampler = googlePhotorealistic
      ? {
          key: `google-photorealistic-${GOOGLE_PHOTOREALISTIC_ION_ASSET_ID}`,
          sampleMostDetailed: (positions: Cartographic[]) =>
            viewer.scene.sampleHeightMostDetailed(positions, [], 0.2),
          getHeight: (position: Cartographic) => {
            if (!viewer.scene.sampleHeightSupported) return undefined;
            const frame = photorealisticFrame;
            if (
              photorealisticAsk.frame === frame &&
              // ~3 m: one frame of travel at 360 m/s.
              Math.abs(photorealisticAsk.longitude - position.longitude) < 5e-7 &&
              Math.abs(photorealisticAsk.latitude - position.latitude) < 5e-7
            ) {
              return photorealisticAsk.height;
            }
            let height: number | undefined;
            try {
              height = viewer.scene.sampleHeight(position, [], 0.2);
            } catch {
              height = undefined;
            }
            Object.assign(photorealisticAsk, {
              frame,
              longitude: position.longitude,
              latitude: position.latitude,
              height
            });
            return height;
          }
        }
      : {
          key: config.useIon ? "cesium-world-terrain" : `terrain-${config.terrainUrl}`,
          sampleMostDetailed: (positions: Cartographic[]) =>
            sampleTerrainMostDetailed(viewer.terrainProvider, positions),
          // Worker grids in O(1); Cesium's per-triangle pick only before the
          // first grid lands, or without a semantic world.
          getHeight: (position: Cartographic) =>
            groundProbe ? groundProbe.getHeight(position) : globe?.getHeight(position)
        };

    // ── Imagery stack, built bottom-up ────────────────────────────────────────
    // Sentinel is already the base (index 0). Everything else is *appended*, so
    // the stack order is whatever order these blocks run in.
    //
    // Deliberately not `add(layer, a fixed index)`: Cesium's absolute index has
    // to be within the collection's current length, so adding the night layer at
    // index 2 when only Sentinel exists throws — and because this runs during
    // viewer construction, that failure took the whole world down and dropped the
    // player into the procedural fallback. Appending cannot be out of range.

    // Local detail: above Sentinel and Earth at Night. Starts fully transparent and is
    // blended in by ground resolution — see `detailBlendFor`.
    let detailLayer: ImageryLayer | undefined;
    if (!systemMinimal && planetImageryPlan(worldSource).localDetail && config.useIon) {
      try {
        // Hybrid details with Google 2D; standard details with Cesium World
        // Imagery. Either way this is what carries the ground below Sentinel's
        // ~19 m/px limit — without it the world is white from about 3,000 ft down.
        detailLayer = new ImageryLayer(
          cesiumWorldLoadPlan(worldSource).googleImagery
            ? await createGoogleBaseImagery(config)
            : await createWorldImageryAsync()
        );
        detailLayer.alpha = 0;
        detailLayer.show = false;
        viewer.imageryLayers.add(detailLayer);
      } catch (error) {
        // Sentinel carries the world without it.
        console.warn("Local detail imagery unavailable; global imagery only.", error);
      }
    }

    // Earth at Night: a far-scale emission tier above Sentinel and below local
    // detail. It contributes nothing on the
    // sunlit side (dayAlpha = 0), so one orbital frame can show daylight, the
    // terminator and city lights at once — Cesium masks it by real illumination
    // geometry rather than by a global "is it night for the player" flag, which
    // would be wrong for any camera seeing more than one time zone. Its LOD alpha
    // reaches zero before local magnification; see `earthAtNightAlphaFor`.
    const suppressEarthAtNight = worldPerformanceIsolation === "no-earth-night" || systemMinimal;
    let earthAtNight: ImageryLayer | undefined;
    if (planetImageryPlan(worldSource).earthAtNight && config.useIon && !suppressEarthAtNight) {
      const layer = await createEarthAtNightLayer(config.earthAtNight, (error) => {
        // Once, not per frame. Losing city lights costs a flourish; Cesium's globe
        // lighting still darkens Sentinel, so the night side stays night.
        console.warn("Earth at Night unavailable; night keeps physical shading only.", error);
      });
      if (layer) {
        earthAtNight = layer;
        viewer.imageryLayers.add(layer);
      }
    }

    // Provider promises resolve independently, so insertion order is not
    // something the code above can guarantee. Force the architectural stack and
    // keep the operation silent: correction is an expected consequence of async
    // provider completion, while the final order is asserted by unit tests.
    {
      enforceImageryLayerOrder(
        viewer.imageryLayers,
        standardSources?.baseLayer,
        earthAtNight,
        detailLayer ? [detailLayer] : []
      );
    }

    // Real OpenStreetMap building footprints. This is what replaces the
    // procedural grey-box cityscape, and at airports it supplies genuine terminal,
    // hangar and tower outlines. Coverage is uneven — sparse or absent at small
    // fields like Lukla — so AirportAssetKit stays as the fallback.
    let osmBuildings: Cesium3DTileset | undefined;
    if (
      cesiumWorldLoadPlan(worldSource).osmBuildings &&
      config.useIon &&
      config.osmBuildings &&
      !suppressBuildingTileset
    ) {
      try {
        osmBuildings = await createOsmBuildingsAsync();
        configureBuildingStreaming(osmBuildings);
        viewer.scene.primitives.add(osmBuildings);
      } catch (error) {
        // A missing OSM Buildings entitlement must not take the globe down with
        // it; terrain and imagery are the load-bearing part.
        console.warn("Cesium OSM Buildings unavailable; using procedural fallback.", error);
      }
    }

    // Photography answers what the ground looks like. Overture-derived semantic
    // tiles answer where roads and buildings exist; no cartographic raster is
    // permitted in either globe mode.
    const semanticCivilization =
      globe && config.semanticWorld && !suppressSemanticCivilization
        ? await SemanticCivilizationSystem.create({
            viewer,
            manifestUrl: config.semanticWorldManifestUrl,
            osmBuildings,
            urbanConfig: config.urban
          })
        : undefined;

    if (semanticCivilization && globe) {
      groundProbe = new AircraftGroundProbe(
        semanticCivilization.elevation,
        (position) => globe.getHeight(position),
        () => viewer.camera.positionCartographic.height
      );
    }
    const airports = new CesiumAirportLayer(viewer, semanticCivilization?.elevation);
    const terrainDetails = globe ? new CesiumGroundShading(viewer) : undefined;
    const performance = new CesiumFlightPerformanceController(
      viewer,
      config,
      terrainDetails,
      googlePhotorealistic,
      osmBuildings,
      detailLayer,
      earthAtNight,
      standardSources?.baseLayer,
      semanticCivilization
    );
    performance.start();

    let runtimeDestroyed = false;
    const runtime: CesiumFlightRuntime = {
      viewer,
      worldSource,
      requestedWorldSource,
      fallbackReason,
      performance,
      airports,
      terrainDetails,
      surface,
      setSkyModel,
      osmBuildings,
      googlePhotorealistic,
      semanticCivilization,
      setRenderLayers(layers) {
        performance.setRenderLayers(layers);
      },
      warmSemanticSpawn(latitude, longitude, timeoutMs) {
        return performance.warmSemanticSpawn(latitude, longitude, timeoutMs);
      },
      isInitialViewReady() {
        const terrainReady = globe?.tilesLoaded ?? true;
        const googleReady = googlePhotorealistic?.tilesLoaded ?? true;
        const buildingsReady = osmBuildings?.tilesLoaded ?? true;
        return terrainReady && googleReady && buildingsReady;
      },
      destroy() {
        if (runtimeDestroyed) return;
        runtimeDestroyed = true;
        performance.destroy();
        semanticCivilization?.destroy();
        airports.destroy();
        terrainDetails?.destroy();
        if (!viewer.isDestroyed()) viewer.destroy();
      }
    };
    ownedViewer = undefined;
    return runtime;
  } catch (error) {
    if (ownedViewer && !ownedViewer.isDestroyed()) ownedViewer.destroy();
    throw error;
  }
}

/**
 * Keeps tile detail and render scale inside a frame budget. The aircraft owns
 * its physics; this controller only adjusts visual quality and never mutates
 * aircraft position, altitude, velocity, or attitude.
 */
export class CesiumFlightPerformanceController {
  private frameState: FlightFrameState = { altitudeMeters: 0, speedMetersPerSecond: 0 };
  /** Current local-detail coverage, 0..1. Held for hysteresis and telemetry. */
  private detailBlend = 0;
  /** Ground resolution driving the detail blend, metres per screen pixel. */
  private groundMpp = Number.POSITIVE_INFINITY;
  /** Imagery isolation mode. `composite` is the shipping behaviour. */
  private imageryDebugMode: ImageryDebugMode = "composite";
  private previousFrameTimeMs = 0;
  private lastAdjustmentMs = 0;
  private lastResolutionScaleChangeMs = Number.NEGATIVE_INFINITY;
  private readonly sunClock = new CesiumSunClock();
  /** HDR bloom, tone curve and grade in place of Cesium's own tone stage. */
  private readonly image: CesiumImagePipeline;
  /** Wave animation clock. */
  private readonly startedAtMs = performance.now();
  private removePostRender?: () => void;
  private removeSurfaceProgress?: () => void;
  private readonly removeTilesetEvents: Array<() => void> = [];
  private proceduralOpacity = 1;
  private surfaceTilesPending = 0;
  private surfaceTilesQueued = 0;
  private surfaceTilesSettled = 0;
  private surfaceProgressEvents = 0;
  private googleTilesLoaded = 0;
  private googleTilesUnloaded = 0;
  private osmTilesLoaded = 0;
  private osmTilesUnloaded = 0;

  constructor(
    private readonly viewer: Viewer,
    private readonly config: CesiumFlightConfig,
    private readonly terrainDetails?: CesiumGroundShading,
    private readonly googlePhotorealistic?: Cesium3DTileset,
    private readonly osmBuildings?: Cesium3DTileset,
    /** Local high-resolution imagery, blended in by ground resolution. */
    private readonly detailLayer?: ImageryLayer,
    /** Earth-at-Night overlay, held for telemetry and live tuning. */
    private readonly earthAtNight?: ImageryLayer,
    /** Sentinel base, held so the inspector can name index 0 truthfully. */
    private readonly sentinelLayer?: ImageryLayer,
    private readonly semanticCivilization?: SemanticCivilizationSystem
  ) {
    this.image = new CesiumImagePipeline(viewer.scene, { bloom: true });
  }

  /** What the world's image pipeline is doing this frame. */
  get imagePipelineTelemetry(): Readonly<ImagePipelineTelemetry> {
    return this.image.telemetry;
  }

  /** Current near-field contribution for the Three.js procedural world. */
  get proceduralWorldOpacity(): number {
    return this.proceduralOpacity;
  }

  start(): void {
    if (this.removePostRender) return;
    this.previousFrameTimeMs = performance.now();
    this.removePostRender = this.viewer.scene.postRender.addEventListener(() =>
      this.onPostRender()
    );
    const globe = this.viewer.scene.globe;
    if (globe) {
      this.removeSurfaceProgress = globe.tileLoadProgressEvent.addEventListener(
        (pending: number) => {
          const next = Math.max(0, pending);
          if (next > this.surfaceTilesPending)
            this.surfaceTilesQueued += next - this.surfaceTilesPending;
          else this.surfaceTilesSettled += this.surfaceTilesPending - next;
          this.surfaceTilesPending = next;
          this.surfaceProgressEvents += 1;
        }
      );
    }
    if (this.googlePhotorealistic) {
      this.removeTilesetEvents.push(
        this.googlePhotorealistic.tileLoad.addEventListener(() => {
          this.googleTilesLoaded += 1;
        }),
        this.googlePhotorealistic.tileUnload.addEventListener(() => {
          this.googleTilesUnloaded += 1;
        })
      );
    }
    if (this.osmBuildings) {
      this.removeTilesetEvents.push(
        this.osmBuildings.tileLoad.addEventListener(() => {
          this.osmTilesLoaded += 1;
        }),
        this.osmBuildings.tileUnload.addEventListener(() => {
          this.osmTilesUnloaded += 1;
        })
      );
    }
  }

  /** Constant-time lifecycle counters for terrain/imagery and premium tiles. */
  get cesiumStreamingTelemetry(): {
    surfaceTilesPending: number;
    surfaceTilesQueued: number;
    surfaceTilesSettled: number;
    surfaceProgressEvents: number;
    googleTilesLoaded: number;
    googleTilesUnloaded: number;
    osmTilesLoaded: number;
    osmTilesUnloaded: number;
  } {
    return {
      surfaceTilesPending: this.surfaceTilesPending,
      surfaceTilesQueued: this.surfaceTilesQueued,
      surfaceTilesSettled: this.surfaceTilesSettled,
      surfaceProgressEvents: this.surfaceProgressEvents,
      googleTilesLoaded: this.googleTilesLoaded,
      googleTilesUnloaded: this.googleTilesUnloaded,
      osmTilesLoaded: this.osmTilesLoaded,
      osmTilesUnloaded: this.osmTilesUnloaded
    };
  }

  /** Planet-imagery telemetry for the development panel. */
  /**
   * Live listing of the imagery stack.
   *
   * Built because two separate compositing faults — a night overlay above the
   * detail layer, and a layer alpha left at its default 1.0 — both reached
   * runtime looking like "the map is broken", with no way to tell which layer
   * was painting. Naming each layer and reporting its real index, alpha and
   * masks makes an ordering or opacity bug obvious in one glance instead of
   * three round trips.
   */
  get imageryTelemetry(): {
    groundMetresPerPixel: number;
    detailBlend: number;
    detailActive: boolean;
    earthAtNightReady: boolean;
    earthAtNightNightAlpha: number;
    debugMode: ImageryDebugMode;
    layerCount: number;
    layers: {
      index: number;
      name: string;
      show: boolean;
      ready: boolean;
      alpha: number;
      dayAlpha: number;
      nightAlpha: number;
    }[];
  } {
    const collection = this.viewer.imageryLayers;
    if (!collection) {
      return {
        groundMetresPerPixel: this.groundMpp,
        detailBlend: 0,
        detailActive: false,
        earthAtNightReady: false,
        earthAtNightNightAlpha: 0,
        debugMode: this.imageryDebugMode,
        layerCount: 0,
        layers: []
      };
    }
    // Identity match against the handles we own, so names are truthful rather
    // than guessed from provider internals.
    const named = new Map<ImageryLayer, string>();
    if (this.sentinelLayer) named.set(this.sentinelLayer, "SENTINEL 3954");
    if (this.earthAtNight) named.set(this.earthAtNight, "EARTH NIGHT 3812");
    if (this.detailLayer) named.set(this.detailLayer, "LOCAL DETAIL");

    const layers: {
      index: number;
      name: string;
      show: boolean;
      ready: boolean;
      alpha: number;
      dayAlpha: number;
      nightAlpha: number;
    }[] = [];
    for (let index = 0; index < collection.length; index += 1) {
      const layer = collection.get(index);
      layers.push({
        index,
        name: named.get(layer) ?? "unknown",
        show: layer.show,
        ready: layer.ready ?? !!layer.imageryProvider,
        alpha: typeof layer.alpha === "number" ? layer.alpha : 1,
        dayAlpha: typeof layer.dayAlpha === "number" ? layer.dayAlpha : 1,
        nightAlpha: typeof layer.nightAlpha === "number" ? layer.nightAlpha : 1
      });
    }

    return {
      groundMetresPerPixel: this.groundMpp,
      detailBlend: this.detailBlend,
      detailActive: (this.detailLayer?.show ?? false) && this.detailBlend > 0,
      earthAtNightReady: this.earthAtNight !== undefined,
      earthAtNightNightAlpha: this.earthAtNight?.alpha ?? 0,
      debugMode: this.imageryDebugMode,
      layerCount: collection.length,
      layers
    };
  }

  /** Current imagery isolation mode. */
  get imageryDebug(): ImageryDebugMode {
    return this.imageryDebugMode;
  }

  /**
   * Isolate one layer of the imagery stack, or return to the composite.
   *
   * Takes effect on the next frame update rather than writing layer state here,
   * so there is exactly one place that decides alphas.
   */
  setImageryDebug(mode: ImageryDebugMode): void {
    this.imageryDebugMode = mode;
  }

  updateFlightState(state: FlightFrameState): void {
    this.frameState = {
      altitudeMeters: Math.max(0, state.altitudeMeters),
      speedMetersPerSecond: Math.max(0, state.speedMetersPerSecond),
      dayFraction: state.dayFraction,
      nightFactor: state.nightFactor,
      atmosphericScatter: state.atmosphericScatter,
      quality: state.quality,
      renderBudget: state.renderBudget,
      predictedPositions: state.predictedPositions,
      navigation: state.navigation
    };
    if (state.look) this.image.setLook(state.look);
    // The bloom chain is one half-resolution pass and four small ones; only the
    // lowest quality declines it, as does a GPU the governor reports saturated.
    this.image.setBloom(
      state.quality !== "low" && (state.renderBudget?.qualityPressure ?? 0) < 0.85
    );
    this.proceduralOpacity = proceduralWorldOpacityForAltitude(
      this.frameState.altitudeMeters,
      this.config.proceduralTransitionStartMeters,
      this.config.proceduralTransitionEndMeters
    );
    this.terrainDetails?.setInfluence(this.proceduralOpacity);
    if (this.terrainDetails) {
      this.terrainDetails.setWater(state.quality !== "low");
      this.terrainDetails.update({
        timeSeconds: (performance.now() - this.startedAtMs) / 1000,
        windSpeed: state.wind?.speed ?? 4,
        windFromRadians: state.wind?.fromRadians ?? 0,
        wetness: state.wetness,
        cloudShadows: state.cloudShadows
      });
    }

    // Blend local detail by what the player can actually resolve, not by
    // altitude alone. Hysteresis is carried in `detailBlend` so cruising on a
    // threshold does not fade the layer in and out once a second.
    {
      const camera = this.viewer.camera;
      this.groundMpp = groundMetresPerPixel(
        this.frameState.altitudeMeters,
        (camera.frustum instanceof PerspectiveFrustum ? camera.frustum.fovy : undefined) ??
          Math.PI / 3,
        this.viewer.canvas.clientHeight
      );
      this.detailBlend = this.detailLayer ? detailBlendFor(this.groundMpp, this.detailBlend) : 0;
    }
    // One place decides every layer's alpha, so the shipping path and the
    // isolation modes cannot drift apart. See `imageryDebugTargets`.
    const imageryLod = civilizationLodWeights(this.groundMpp, {
      altitudeMeters: this.frameState.altitudeMeters
    });
    const basemapTone = nightImageryTone(state.nightFactor ?? 0);
    const targets = imageryDebugTargets(
      this.imageryDebugMode,
      this.detailBlend,
      this.config.earthAtNight,
      imageryLod.earthNightWeight
    );

    if (this.sentinelLayer) {
      this.sentinelLayer.alpha = targets.sentinelAlpha;
      this.sentinelLayer.brightness = basemapTone.brightness;
      this.sentinelLayer.contrast = basemapTone.contrast;
      this.sentinelLayer.gamma = basemapTone.gamma;
      this.sentinelLayer.saturation = basemapTone.saturation;
    }
    if (this.detailLayer) {
      this.detailLayer.alpha = targets.detailAlpha;
      this.detailLayer.brightness = basemapTone.brightness;
      this.detailLayer.contrast = basemapTone.contrast;
      this.detailLayer.gamma = basemapTone.gamma;
      this.detailLayer.saturation = basemapTone.saturation;
      // Nothing to draw at zero: skip the layer entirely rather than
      // compositing a fully transparent globe-sized texture every frame.
      this.detailLayer.show = targets.detailShow;
    }

    // Earth at Night belongs to the global imagery tier, so its strength is the
    // inverse of how far the local-detail provider has taken over. Driven
    // through `alpha`; `nightAlpha` stays at 1 and is Cesium's night-side mask.
    //
    // Night *darkness* is not this layer's job — globe lighting darkens whatever
    // imagery is on the surface. Turning this off leaves night still night.
    if (this.earthAtNight) {
      this.earthAtNight.alpha = targets.nightAlpha;
      this.earthAtNight.dayAlpha = targets.nightDayAlpha;
      this.earthAtNight.show = targets.nightShow;
    }
    const position = this.viewer.camera.positionCartographic;
    // Globe lighting is what makes Sentinel/Google photography nocturnal.
    // Keep Cesium's sun synchronized with the simulation clock; layer alpha
    // remains 1 because darkness comes from illumination, not transparency.
    if (position && state.dayFraction !== undefined) {
      this.sunClock.sync(this.viewer, state.dayFraction, CesiumMath.toDegrees(position.longitude));
    }
    if (position && this.semanticCivilization) {
      this.semanticCivilization.update({
        latitude: CesiumMath.toDegrees(position.latitude),
        longitude: CesiumMath.toDegrees(position.longitude),
        groundMetresPerPixel: this.groundMpp,
        altitudeMeters: this.frameState.altitudeMeters,
        dayFraction: state.dayFraction ?? 0.5,
        nightFactor: state.nightFactor ?? 0,
        atmosphericScatter: state.atmosphericScatter,
        quality: state.quality,
        renderBudget: state.renderBudget,
        predictedPositions: state.predictedPositions,
        navigation: {
          latitude: CesiumMath.toDegrees(position.latitude),
          longitude: CesiumMath.toDegrees(position.longitude),
          groundSpeedMetersPerSecond: this.frameState.speedMetersPerSecond,
          headingDegrees: state.navigation?.headingDegrees,
          destinationLatitude: state.navigation?.destinationLatitude,
          destinationLongitude: state.navigation?.destinationLongitude
        }
      });
    }
  }

  /**
   * Wait for the minimum semantic near-field under a spawn point.
   *
   * Bounded by construction: one tile ring, not the route. Returns a degraded
   * result rather than throwing, because the globe, terrain and airport are all
   * already live and a slow world service must never hold the player on a
   * loading screen indefinitely.
   */
  async warmSemanticSpawn(
    latitude: number,
    longitude: number,
    timeoutMs?: number
  ): Promise<SpawnWorldResult | undefined> {
    const civilization = this.semanticCivilization;
    const availability = civilization?.tileAvailability;
    if (!civilization || !availability) return undefined;
    return warmSpawnWorld({
      latitude,
      longitude,
      zoom: civilization.semanticZoom,
      availability,
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    });
  }

  get civilizationTelemetry() {
    return this.semanticCivilization?.telemetry;
  }

  get civilizationQueueTelemetry() {
    return this.semanticCivilization?.queueTelemetry;
  }

  get civilizationFrameProfile() {
    return this.semanticCivilization?.frameProfile;
  }

  get civilizationAttributionTelemetry() {
    return this.semanticCivilization?.attributionTelemetry;
  }

  get adaptiveRenderTelemetry(): { terrainSse: number; osmBuildingSse: number } {
    return {
      terrainSse: this.viewer.scene.globe?.maximumScreenSpaceError ?? 0,
      osmBuildingSse: this.osmBuildings?.maximumScreenSpaceError ?? 0
    };
  }

  get generatedFillProfile(): Readonly<Record<string, number>> | undefined {
    return this.semanticCivilization?.generatedFillProfile;
  }

  get generatedFallbackDistribution(): Readonly<Record<string, number>> | undefined {
    return this.semanticCivilization?.generatedFallbackDistribution;
  }

  get roadClearancePreparation(): Readonly<Record<string, number>> | undefined {
    return this.semanticCivilization?.roadClearancePreparation;
  }

  /** DEV causal experiment: stop building lifecycle mutation mid-benchmark. */
  freezeBuildingLifecycle(frozen: boolean): void {
    this.semanticCivilization?.freezeBuildingLifecycle(frozen);
  }

  get civilizationDebug(): CivilizationDebugMode {
    return this.semanticCivilization?.civilizationDebugMode ?? "final";
  }

  setCivilizationDebug(mode: CivilizationDebugMode): void {
    this.semanticCivilization?.setCivilizationDebugMode(mode);
  }

  /**
   * Apply the live per-layer render switchboard.
   *
   * Base-map layers are owned here because the globe and its imagery belong to the viewer, not
   * to the civilization system; everything civilization-shaped is delegated. Purely subtractive:
   * a layer that is already off for range, quality or world-source reasons stays off.
   */
  setRenderLayers(layers: RenderLayerState): void {
    const globe = this.viewer.scene.globe;
    if (globe) globe.show = layers.baseTerrain;
    for (const layer of [this.sentinelLayer, this.detailLayer]) {
      if (layer) layer.show = layers.baseImagery;
    }
    this.semanticCivilization?.setRenderLayers(layers);
  }

  destroy(): void {
    this.image.destroy();
    this.removePostRender?.();
    this.removePostRender = undefined;
    this.removeSurfaceProgress?.();
    this.removeSurfaceProgress = undefined;
    for (const remove of this.removeTilesetEvents.splice(0)) remove();
  }

  private onPostRender(): void {
    const now = performance.now();
    const deltaMs = now - this.previousFrameTimeMs;
    this.previousFrameTimeMs = now;
    if (deltaMs <= 0 || deltaMs > 250) return;

    if (now - this.lastAdjustmentMs < 250) return;
    this.lastAdjustmentMs = now;

    const budget = this.frameState.renderBudget;
    const pressure = budget?.qualityPressure ?? 0;
    const speedPressure = CesiumMath.clamp(this.frameState.speedMetersPerSecond / 340, 0, 1);
    const altitudePressure = CesiumMath.clamp(this.frameState.altitudeMeters / 16_000, 0, 1);
    const travelPressure = Math.max(speedPressure, altitudePressure * 0.65);

    const desiredSse = CesiumMath.clamp(
      this.config.maximumScreenSpaceError * (budget?.terrainSseMultiplier ?? 1) +
        travelPressure * 2,
      this.config.maximumScreenSpaceError,
      14
    );
    const desiredScale = CesiumMath.clamp(
      this.config.maximumResolutionScale * (budget?.cesiumResolutionScale ?? 1) -
        travelPressure * 0.08,
      this.config.minimumResolutionScale,
      this.config.maximumResolutionScale
    );

    // FXAA is a full-screen pass. Keep it when the selected budget is healthy,
    // but shed it before reducing geometry or lighting when frames are late.
    if (this.config.msaaSamples <= 1) {
      const fxaa = this.viewer.scene.postProcessStages.fxaa;
      if (pressure > 0.15) fxaa.enabled = false;
      else if (pressure < 0.05) fxaa.enabled = true;
    }

    const globe = this.googlePhotorealistic ? undefined : this.viewer.scene.globe;
    if (globe) {
      globe.maximumScreenSpaceError += (desiredSse - globe.maximumScreenSpaceError) * 0.35;
    }
    if (this.googlePhotorealistic) {
      const googleDesiredSse = CesiumMath.clamp(
        this.config.googleMaximumScreenSpaceError + travelPressure * 4 + pressure * 10,
        this.config.googleMaximumScreenSpaceError,
        30
      );
      this.googlePhotorealistic.maximumScreenSpaceError +=
        (googleDesiredSse - this.googlePhotorealistic.maximumScreenSpaceError) * 0.35;
    }
    if (this.osmBuildings) {
      // Late frames degrade the whole visible city uniformly — a higher error
      // for every building tile at once — rather than starving the request
      // queue and leaving detailed islands beside empty blocks.
      const buildingDesiredSse = CesiumMath.clamp(
        BUILDING_BASE_SCREEN_SPACE_ERROR * (budget?.premiumBuildingSseMultiplier ?? 1) +
          travelPressure * 4,
        BUILDING_BASE_SCREEN_SPACE_ERROR,
        96
      );
      this.osmBuildings.maximumScreenSpaceError +=
        (buildingDesiredSse - this.osmBuildings.maximumScreenSpaceError) * 0.35;
    }
    const quantizedScale = Math.round(desiredScale * 20) / 20;
    if (
      Math.abs(quantizedScale - this.viewer.resolutionScale) >= 0.025 &&
      now - this.lastResolutionScaleChangeMs >= 2_000
    ) {
      // Cesium reallocates its drawing buffer when this changes. Converging by
      // a fractional write every 250 ms turned one quality decision into a
      // repeating series of 50-100 ms main-thread stalls.
      this.viewer.resolutionScale = quantizedScale;
      this.lastResolutionScaleChangeMs = now;
    }
  }
}
