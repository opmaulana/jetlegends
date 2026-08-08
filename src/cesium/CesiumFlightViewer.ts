import {
  Cartesian3,
  Cesium3DTileset,
  CesiumTerrainProvider,
  Credit,
  DynamicAtmosphereLightingType,
  ImageryLayer,
  Ion,
  JulianDate,
  Math as CesiumMath,
  OpenStreetMapImageryProvider,
  ShadowMode,
  TerrainProvider,
  UrlTemplateImageryProvider,
  Viewer,
  WebMercatorTilingScheme,
  createOsmBuildingsAsync,
  createWorldImageryAsync,
  createWorldTerrainAsync
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import type { CesiumFlightConfig } from "./CesiumFlightConfig";
import { readCesiumFlightConfig } from "./CesiumFlightConfig";
import { CesiumAirportLayer } from "./CesiumAirportLayer";
import { proceduralWorldOpacityForAltitude } from "./CesiumWorldBlend";
import { CesiumProceduralTerrainLayer } from "./CesiumProceduralTerrainLayer";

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

export interface FlightFrameState {
  altitudeMeters: number;
  speedMetersPerSecond: number;
}

export interface CesiumFlightRuntime {
  viewer: Viewer;
  performance: CesiumFlightPerformanceController;
  /** Earth-fixed catalogue runways, clamped in Cesium's terrain depth pass. */
  airports: CesiumAirportLayer;
  /** Procedural classification shaded directly on Cesium World Terrain. */
  terrainDetails: CesiumProceduralTerrainLayer;
  /** Undefined when ion is not configured or the tileset failed to load. */
  osmBuildings?: Cesium3DTileset;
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
async function createGeodataSources(config: CesiumFlightConfig): Promise<{
  baseLayer: ImageryLayer;
  terrainProvider: TerrainProvider;
}> {
  if (config.useIon) {
    // Must be set before any ion-backed asset is requested, including the
    // imagery and terrain calls immediately below.
    Ion.defaultAccessToken = config.ionToken;
    const [imageryProvider, terrainProvider] = await Promise.all([
      createWorldImageryAsync(),
      // Vertex normals give the globe real shading instead of a flat-lit
      // heightmap look.
      //
      // The water mask is now requested too. It marks which parts of a tile are
      // ocean, lake or river, and Cesium shades those with an animated,
      // sun-specular water surface instead of painting them as flat imagery —
      // the difference between the Atlantic off JFK reading as a sheet of teal
      // card and reading as water. It costs one extra byte-array per terrain
      // tile, which the 60 fps headroom now covers.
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
function configureAtmosphere(viewer: Viewer): void {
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
}

/**
 * Creates the Cesium globe that owns terrain, imagery and ground structures.
 * The aircraft and airborne effects stay in the Three.js layer above it.
 */
export async function createCesiumFlightViewer(
  container: Element | string,
  config: CesiumFlightConfig = readCesiumFlightConfig()
): Promise<CesiumFlightRuntime> {
  const { baseLayer, terrainProvider } = await createGeodataSources(config);

  const viewer = new Viewer(container, {
    animation: false,
    baseLayerPicker: false,
    fullscreenButton: false,
    geocoder: false,
    homeButton: false,
    infoBox: false,
    navigationHelpButton: false,
    sceneModePicker: false,
    selectionIndicator: false,
    timeline: false,
    baseLayer,
    terrainProvider,
    scene3DOnly: true,
    requestRenderMode: false,
    targetFrameRate: config.targetFrameRate,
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

  const { globe } = viewer.scene;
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

  configureAtmosphere(viewer);
  viewer.scene.highDynamicRange = viewer.scene.highDynamicRangeSupported;
  viewer.scene.postProcessStages.fxaa.enabled = config.msaaSamples <= 1;
  viewer.scene.globe.baseColor.alpha = 1;
  viewer.resolutionScale = config.maximumResolutionScale;
  viewer.scene.screenSpaceCameraController.minimumZoomDistance = 2;
  viewer.scene.screenSpaceCameraController.maximumZoomDistance = 80_000_000;

  // Start with a physically useful far view instead of Cesium's generic home.
  viewer.camera.frustum.near = 0.5;
  viewer.camera.frustum.far = 100_000_000;

  // The aircraft drives the camera; Cesium's own mouse navigation would fight
  // it and lets the player drift away from the aeroplane.
  viewer.scene.screenSpaceCameraController.enableInputs = false;

  // Real OpenStreetMap building footprints. This is what replaces the
  // procedural grey-box cityscape, and at airports it supplies genuine terminal,
  // hangar and tower outlines. Coverage is uneven — sparse or absent at small
  // fields like Lukla — so AirportAssetKit stays as the fallback.
  let osmBuildings: Cesium3DTileset | undefined;
  if (config.useIon && config.osmBuildings) {
    try {
      osmBuildings = await createOsmBuildingsAsync();
      viewer.scene.primitives.add(osmBuildings);
    } catch (error) {
      // A missing OSM Buildings entitlement must not take the globe down with
      // it; terrain and imagery are the load-bearing part.
      console.warn("Cesium OSM Buildings unavailable; using procedural fallback.", error);
    }
  }

  // Cartography is a reference overlay, not a replacement base map: keeping it
  // faint preserves satellite colour while making the real road network useful
  // to procedural settlements and airport approaches.
  let roadLayer: ImageryLayer | undefined;
  if (config.roadOverlay && config.roadOverlayAlpha > 0) {
    try {
      roadLayer = viewer.imageryLayers.addImageryProvider(
        new OpenStreetMapImageryProvider({
          url: "https://tile.openstreetmap.org/",
          maximumLevel: 19,
          credit: "© OpenStreetMap contributors"
        })
      );
      roadLayer.alpha = config.roadOverlayAlpha;
      roadLayer.brightness = 1.05;
      roadLayer.contrast = 1.08;
    } catch (error) {
      console.warn("OSM road reference overlay unavailable.", error);
    }
  }

  const airports = new CesiumAirportLayer(viewer);
  const terrainDetails = new CesiumProceduralTerrainLayer(viewer);
  const performance = new CesiumFlightPerformanceController(
    viewer,
    config,
    roadLayer,
    terrainDetails
  );
  performance.start();

  return {
    viewer,
    performance,
    airports,
    terrainDetails,
    osmBuildings,
    destroy() {
      performance.destroy();
      airports.destroy();
      terrainDetails.destroy();
      if (!viewer.isDestroyed()) viewer.destroy();
    }
  };
}

/**
 * Keeps tile detail and render scale inside a frame budget. The aircraft owns
 * its physics; this controller only adjusts visual quality and never mutates
 * aircraft position, altitude, velocity, or attitude.
 */
export class CesiumFlightPerformanceController {
  private frameState: FlightFrameState = { altitudeMeters: 0, speedMetersPerSecond: 0 };
  private frameTimeEmaMs = 1000 / 60;
  private previousFrameTimeMs = 0;
  private lastAdjustmentMs = 0;
  private removePostRender?: () => void;
  private proceduralOpacity = 1;

  constructor(
    private readonly viewer: Viewer,
    private readonly config: CesiumFlightConfig,
    private readonly roadLayer?: ImageryLayer,
    private readonly terrainDetails?: CesiumProceduralTerrainLayer
  ) {}

  /** Current near-field contribution for the Three.js procedural world. */
  get proceduralWorldOpacity(): number {
    return this.proceduralOpacity;
  }

  start(): void {
    if (this.removePostRender) return;
    this.previousFrameTimeMs = performance.now();
    this.removePostRender = this.viewer.scene.postRender.addEventListener(() => this.onPostRender());
  }

  updateFlightState(state: FlightFrameState): void {
    this.frameState = {
      altitudeMeters: Math.max(0, state.altitudeMeters),
      speedMetersPerSecond: Math.max(0, state.speedMetersPerSecond)
    };
    this.proceduralOpacity = proceduralWorldOpacityForAltitude(
      this.frameState.altitudeMeters,
      this.config.proceduralTransitionStartMeters,
      this.config.proceduralTransitionEndMeters
    );
    this.terrainDetails?.setInfluence(this.proceduralOpacity);
    if (this.roadLayer) {
      // Keep roads legible in the handoff without letting map paint overwhelm
      // the clean aerial view at cruise altitude.
      this.roadLayer.alpha = this.config.roadOverlayAlpha
        * CesiumMath.lerp(0.2, 1, this.proceduralOpacity);
    }
  }

  destroy(): void {
    this.removePostRender?.();
    this.removePostRender = undefined;
  }

  private onPostRender(): void {
    const now = performance.now();
    const deltaMs = now - this.previousFrameTimeMs;
    this.previousFrameTimeMs = now;
    if (deltaMs <= 0 || deltaMs > 250) return;

    this.frameTimeEmaMs += (deltaMs - this.frameTimeEmaMs) * 0.08;
    if (now - this.lastAdjustmentMs < 500) return;
    this.lastAdjustmentMs = now;

    const targetFrameMs = 1000 / this.config.targetFrameRate;
    const pressure = CesiumMath.clamp(this.frameTimeEmaMs / targetFrameMs - 1, 0, 1.5);
    const speedPressure = CesiumMath.clamp(this.frameState.speedMetersPerSecond / 340, 0, 1);
    const altitudePressure = CesiumMath.clamp(this.frameState.altitudeMeters / 16_000, 0, 1);
    const travelPressure = Math.max(speedPressure, altitudePressure * 0.65);

    const desiredSse = CesiumMath.clamp(
      this.config.maximumScreenSpaceError + travelPressure * 2 + pressure * 3,
      this.config.maximumScreenSpaceError,
      10
    );
    const desiredScale = CesiumMath.clamp(
      this.config.maximumResolutionScale - pressure * 0.24 - travelPressure * 0.08,
      this.config.minimumResolutionScale,
      this.config.maximumResolutionScale
    );

    const globe = this.viewer.scene.globe;
    globe.maximumScreenSpaceError += (desiredSse - globe.maximumScreenSpaceError) * 0.25;
    this.viewer.resolutionScale += (desiredScale - this.viewer.resolutionScale) * 0.2;
  }
}
