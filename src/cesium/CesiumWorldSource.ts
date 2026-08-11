/** World renderer selected before the flight runtime is created. */
export type CesiumWorldSource =
  | "cesium-standard"
  | "hybrid"
  | "google-photorealistic";

/**
 * Cesium's Google Photorealistic helper currently resolves this ion asset.
 * Keeping the id visible in our code makes the external dependency auditable.
 */
export const GOOGLE_PHOTOREALISTIC_ION_ASSET_ID = 2_275_207;

/**
 * Cesium ion's Google Maps 2D satellite imagery asset.
 *
 * This is what makes Hybrid cheap to adopt. Going direct to Google's Map Tiles
 * API means a separate Maps Platform key, a `createSession` handshake, session
 * expiry to manage and separate billing; through ion it is an imagery asset like
 * any other, on the token the app already has.
 */
export const GOOGLE_2D_IMAGERY_ION_ASSET_ID = 3_830_182;

/**
 * What each world source actually is.
 *
 * ```
 *   CESIUM STANDARD          HYBRID                    PHOTOREALISTIC
 *   ───────────────          ──────                    ──────────────
 *   Cesium World Terrain     Cesium World Terrain      Google 3D Tiles
 *     + vertex normals         + vertex normals          (geometry AND
 *     + water mask             + water mask               colour AND
 *   Cesium World Imagery     Google 2D satellite        buildings)
 *   Cesium OSM Buildings     Cesium OSM Buildings      — no OSM buildings
 * ```
 *
 * The middle column is the interesting one. Colour, geometry and buildings are
 * three separable layers, and the only thing photorealistic tiles do better at
 * altitude is colour — so hybrid swaps *only* the raster and keeps Cesium's
 * terrain mesh, its water mask and the OSM building tileset, along with all the
 * building-streaming tuning that already exists for standard mode.
 *
 * ## Why OSM buildings are never added to photorealistic
 *
 * They are both 3D Tiles, so it is technically possible and visually wrong:
 * Google's tiles already contain textured buildings, so you would be drawing
 * two representations of the same city in roughly the same space — z-fighting,
 * mismatched roof heights, doubled GPU cost, and no gain. Photorealistic owns
 * its buildings; hybrid and standard own theirs.
 */
export interface CesiumWorldLoadPlan {
  /** Build Cesium terrain + a raster base layer. */
  standardGeodata: boolean;
  /** Stream Google Photorealistic 3D Tiles. */
  googleTiles: boolean;
  /** Use Google's 2D satellite raster as the base layer instead of ion's. */
  googleImagery: boolean;
  /** Add the Cesium OSM Buildings tileset. */
  osmBuildings: boolean;
  /** Cesium renders its own globe (false only for photorealistic). */
  cesiumGlobe: boolean;
}

export function cesiumWorldLoadPlan(source: CesiumWorldSource): CesiumWorldLoadPlan {
  const photorealistic = source === "google-photorealistic";
  return {
    standardGeodata: !photorealistic,
    googleTiles: photorealistic,
    googleImagery: source === "hybrid",
    // Buildings come from the OSM tileset in both Cesium-globe modes, and from
    // the photogrammetry itself in the third.
    osmBuildings: !photorealistic,
    cesiumGlobe: !photorealistic
  };
}

/**
 * Reduce a requested source to one the current credentials can actually serve.
 *
 * Both Google modes need ion, and only ion: photorealistic streams through ion
 * asset 2275207, and hybrid takes Cesium World Terrain, the OSM Buildings
 * tileset *and* Google's 2D satellite raster (ion asset 3830182) from the same
 * token. A direct Google Maps Platform key is supported as an override but is
 * not required.
 */
export function resolveCesiumWorldSource(
  requested: CesiumWorldSource,
  ionAvailable: boolean,
  googleMapsKeyAvailable = false
): CesiumWorldSource {
  if (requested === "google-photorealistic") {
    return ionAvailable ? "google-photorealistic" : "cesium-standard";
  }
  if (requested === "hybrid") {
    // Google's raster comes through ion, so the ion token is the only hard
    // requirement. A direct Maps Platform key is an optional override for
    // callers who would rather Google billed them directly.
    void googleMapsKeyAvailable;
    return ionAvailable ? "hybrid" : "cesium-standard";
  }
  return "cesium-standard";
}

/** Why a requested source could not be honoured, or null when it could. */
export function worldSourceFallbackReason(
  requested: CesiumWorldSource,
  ionAvailable: boolean,
  googleMapsKeyAvailable: boolean
): string | null {
  if (requested === "google-photorealistic" && !ionAvailable) {
    return "Google Photorealistic 3D Tiles requires a Cesium ion access token.";
  }
  if (requested === "hybrid" && !ionAvailable) {
    void googleMapsKeyAvailable;
    return "Hybrid requires a Cesium ion access token for imagery, terrain and buildings.";
  }
  return null;
}
