import type { CesiumWorldSource } from "./CesiumWorldSource";
import {
  DEFAULT_EARTH_AT_NIGHT,
  SENTINEL2_ION_ASSET_ID,
  type EarthAtNightSettings
} from "./PlanetImagery";
import { readUrbanConfig } from "../world/urban/UrbanConfig";
import type { UrbanConfig } from "../world/urban/UrbanTypes";

/**
 * The corridor materialized by Stage 3A. Development only: production resolves
 * a revision through configuration, never a hard-coded one.
 */
export const DEVELOPMENT_GLOBAL_SEMANTIC_MANIFEST_URL =
  "/world/global/jl-overture-2026-07-22.0-c1/manifest.json";

export const DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL = "/world/v1/2026-06-17.0/nyc/manifest.json";

const DEFAULTS = {
  ionToken: "",
  googleMapsApiKey: "",
  googleMapType: "satellite",
  googleImageryIonAssetId: 3_830_182,
  sentinelAssetId: SENTINEL2_ION_ASSET_ID,
  osmBuildings: true,
  imageryUrl: "/geodata/imagery/{z}/{x}/{y}.jpg",
  terrainUrl: "/geodata/terrain/",
  imageryCredit: "Contains modified Copernicus Sentinel data 2024",
  terrainCredit:
    "Copernicus DEM GLO-30 © DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018; provided under COPERNICUS by the European Union and ESA; all rights reserved.",
  imageryMaximumLevel: 14,
  tileCacheSize: 320,
  // Terrain detail. Lower means Cesium subdivides further before it stops, so
  // ridgelines and runway surrounds resolve rather than reading as smooth
  // shells. 2 is Cesium's own recommendation for a detailed scene; the frame
  // budget freed by dropping the runway ground primitives and the composer
  // passes is what pays for it, and the adaptive governor still raises this
  // under load.
  maximumScreenSpaceError: 2.5,
  minimumResolutionScale: 0.5,
  maximumResolutionScale: 1,
  // One sample plus Cesium's FXAA is substantially cheaper than multisampling
  // the full globe canvas and leaves budget for the detailed aircraft shadow.
  msaaSamples: 1,
  proceduralTransitionStartMeters: 12_000,
  proceduralTransitionEndMeters: 26_000,
  semanticWorld: true,
  semanticWorldManifestUrl: "/data/semantic/manifest.json",
  googleMaximumScreenSpaceError: 10,
  googleCacheMegabytes: 256,
  googleCacheOverflowMegabytes: 128
} as const;

export interface CesiumFlightConfig {
  /** Selected visual world. Google mode still retains terrain for flight physics. */
  worldSource: CesiumWorldSource;
  /**
   * Cesium ion access token. Empty means ion is unavailable and the viewer
   * falls back to the self-hosted endpoints below.
   *
   * This is the *default* (public) ion token — it ships in the client bundle by
   * design, exactly like a Maps API key. Do not put a token with asset-write
   * scopes here.
   */
  ionToken: string;
  /** Whether ion providers should be used. Derived: true when a token exists. */
  useIon: boolean;
  /**
   * Google Maps Platform key with the Map Tiles API enabled.
   *
   * Only Hybrid mode uses it, and only for the 2D satellite raster. Blank is the
   * normal "not configured" state and simply makes Hybrid unavailable — it never
   * degrades into serving ion imagery under the Hybrid name. Billed per session
   * and per tile, which is why it is opt-in.
   */
  googleMapsApiKey: string;
  /** Derived: true when a Google Maps key exists. */
  useGoogleMaps: boolean;
  /** Hybrid is photography only; cartographic Google map types are forbidden. */
  googleMapType: "satellite";
  /**
   * ion asset holding Google Maps 2D imagery. Hybrid's default raster route.
   *
   * Overridable because ion asset ids are external identifiers that can change,
   * and hard-coding one with no escape hatch means a broken build the day it
   * does.
   */
  googleImageryIonAssetId: number;
  /**
   * Sentinel-2 ion asset — the global Earth imagery base.
   *
   * Overridable, but never to Natural Earth II (3813): that asset is explicitly
   * excluded from this design and must not appear as a base, a fallback or a
   * night layer.
   */
  sentinelAssetId: number;
  /** Earth-at-Night appearance. Development tuning, not player-facing. */
  earthAtNight: EarthAtNightSettings;
  /** Load the Cesium OSM Buildings tileset (ion only). */
  osmBuildings: boolean;
  imageryUrl: string;
  terrainUrl: string;
  imageryCredit: string;
  terrainCredit: string;
  imageryMaximumLevel: number;
  tileCacheSize: number;
  maximumScreenSpaceError: number;
  minimumResolutionScale: number;
  maximumResolutionScale: number;
  msaaSamples: number;
  /** AGL band over which near procedural detail hands the globe to Cesium. */
  proceduralTransitionStartMeters: number;
  proceduralTransitionEndMeters: number;
  /** Overture-derived RoadGraph and BuildingGraph static world data. */
  semanticWorld: boolean;
  semanticWorldManifestUrl: string;
  /** Product-facing urban pipeline gates. Defaults to the byte/visual-compatible legacy path. */
  urban: UrbanConfig;
  /** Base visual-detail budget for Google Photorealistic 3D Tiles. */
  googleMaximumScreenSpaceError: number;
  /** Resident and overflow tile-cache budgets, in MiB. */
  googleCacheMegabytes: number;
  googleCacheOverflowMegabytes: number;
}

function readNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return value.trim().toLowerCase() !== "false";
}

/**
 * Runtime endpoints and conservative defaults for a fast-moving camera.
 * Override these with the VITE_CESIUM_* variables documented in .env.example.
 */
export function readCesiumFlightConfig(
  environment: ImportMetaEnv = import.meta.env
): CesiumFlightConfig {
  const minimumResolutionScale = clamp(
    readNumber(environment.VITE_CESIUM_MIN_RESOLUTION_SCALE, DEFAULTS.minimumResolutionScale),
    0.5,
    1
  );

  const ionToken = (environment.VITE_CESIUM_ION_TOKEN || DEFAULTS.ionToken).trim();
  const googleMapsApiKey = (
    environment.VITE_GOOGLE_MAPS_API_KEY || DEFAULTS.googleMapsApiKey
  ).trim();
  const proceduralTransitionStartMeters = clamp(
    readNumber(
      environment.VITE_CESIUM_PROCEDURAL_TRANSITION_START_M,
      DEFAULTS.proceduralTransitionStartMeters
    ),
    1_000,
    100_000
  );

  return {
    worldSource: "cesium-standard",
    ionToken,
    // A blank token is the normal "not configured yet" state, not an error: the
    // viewer degrades to the self-hosted endpoints rather than failing to boot.
    useIon: ionToken.length > 0,
    googleMapsApiKey,
    useGoogleMaps: googleMapsApiKey.length > 0,
    googleMapType: "satellite",
    sentinelAssetId: Math.round(
      readNumber(environment.VITE_CESIUM_SENTINEL_ASSET_ID, DEFAULTS.sentinelAssetId)
    ),
    earthAtNight: {
      ...DEFAULT_EARTH_AT_NIGHT,
      enabled: readBoolean(environment.VITE_EARTH_AT_NIGHT, DEFAULT_EARTH_AT_NIGHT.enabled),
      nightAlpha: clamp(
        readNumber(environment.VITE_EARTH_AT_NIGHT_ALPHA, DEFAULT_EARTH_AT_NIGHT.nightAlpha),
        0,
        1
      ),
      colorKeyThreshold: clamp(
        readNumber(
          environment.VITE_EARTH_AT_NIGHT_COLOR_KEY,
          DEFAULT_EARTH_AT_NIGHT.colorKeyThreshold
        ),
        0,
        0.5
      )
    },
    googleImageryIonAssetId: Math.round(
      readNumber(environment.VITE_GOOGLE_IMAGERY_ION_ASSET_ID, DEFAULTS.googleImageryIonAssetId)
    ),
    osmBuildings: readBoolean(environment.VITE_CESIUM_OSM_BUILDINGS, DEFAULTS.osmBuildings),
    imageryUrl: environment.VITE_CESIUM_IMAGERY_URL || DEFAULTS.imageryUrl,
    terrainUrl: environment.VITE_CESIUM_TERRAIN_URL || DEFAULTS.terrainUrl,
    imageryCredit: environment.VITE_CESIUM_IMAGERY_CREDIT || DEFAULTS.imageryCredit,
    terrainCredit: environment.VITE_CESIUM_TERRAIN_CREDIT || DEFAULTS.terrainCredit,
    imageryMaximumLevel: Math.round(
      clamp(
        readNumber(environment.VITE_CESIUM_IMAGERY_MAX_LEVEL, DEFAULTS.imageryMaximumLevel),
        0,
        22
      )
    ),
    tileCacheSize: Math.round(
      clamp(readNumber(environment.VITE_CESIUM_TILE_CACHE_SIZE, DEFAULTS.tileCacheSize), 100, 2_000)
    ),
    maximumScreenSpaceError: clamp(
      readNumber(environment.VITE_CESIUM_MAXIMUM_SSE, DEFAULTS.maximumScreenSpaceError),
      1,
      16
    ),
    minimumResolutionScale,
    maximumResolutionScale: clamp(
      readNumber(environment.VITE_CESIUM_MAX_RESOLUTION_SCALE, DEFAULTS.maximumResolutionScale),
      minimumResolutionScale,
      1.25
    ),
    msaaSamples: Math.round(
      clamp(readNumber(environment.VITE_CESIUM_MSAA_SAMPLES, DEFAULTS.msaaSamples), 1, 4)
    ),
    proceduralTransitionStartMeters,
    proceduralTransitionEndMeters: clamp(
      readNumber(
        environment.VITE_CESIUM_PROCEDURAL_TRANSITION_END_M,
        DEFAULTS.proceduralTransitionEndMeters
      ),
      proceduralTransitionStartMeters + 1_000,
      160_000
    ),
    semanticWorld: readBoolean(environment.VITE_SEMANTIC_WORLD, DEFAULTS.semanticWorld),
    semanticWorldManifestUrl:
      environment.VITE_SEMANTIC_WORLD_MANIFEST_URL?.trim() || DEFAULTS.semanticWorldManifestUrl,
    urban: readUrbanConfig(environment),
    googleMaximumScreenSpaceError: clamp(
      readNumber(
        environment.VITE_CESIUM_GOOGLE_MAXIMUM_SSE,
        DEFAULTS.googleMaximumScreenSpaceError
      ),
      4,
      32
    ),
    googleCacheMegabytes: Math.round(
      clamp(
        readNumber(environment.VITE_CESIUM_GOOGLE_CACHE_MB, DEFAULTS.googleCacheMegabytes),
        128,
        1_536
      )
    ),
    googleCacheOverflowMegabytes: Math.round(
      clamp(
        readNumber(
          environment.VITE_CESIUM_GOOGLE_CACHE_OVERFLOW_MB,
          DEFAULTS.googleCacheOverflowMegabytes
        ),
        64,
        1_024
      )
    )
  };
}

/**
 * Development builds prefer the Phase-4.5 global-addressable world when the
 * local world service is serving it, then the checked-out Manhattan pack, then
 * the tiny fixture. A query override or configured endpoint remains
 * authoritative throughout, which is how the indexed-static compatibility
 * control is selected.
 */
export async function resolveDevelopmentSemanticManifestUrl(
  configuredUrl: string,
  queryOverride: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  if (queryOverride?.trim()) return queryOverride.trim();
  if (configuredUrl !== DEFAULTS.semanticWorldManifestUrl) return configuredUrl;
  // Prefer the Phase-4.5 global-addressable world when the local world service
  // is actually serving it. The indexed-static packs stay reachable through the
  // `semanticManifest` override, which is how the compatibility control runs.
  try {
    const response = await fetchImpl(DEVELOPMENT_GLOBAL_SEMANTIC_MANIFEST_URL, {
      method: "GET",
      cache: "no-store"
    });
    if (response.ok) return DEVELOPMENT_GLOBAL_SEMANTIC_MANIFEST_URL;
  } catch {
    // No local world service; fall through to the regional packs.
  }
  try {
    const response = await fetchImpl(DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL, {
      method: "HEAD",
      cache: "no-store"
    });
    if (response.ok) return DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL;
  } catch {
    // The fixture is intentionally retained for tests and lightweight clones.
  }
  return configuredUrl;
}
