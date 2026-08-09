/** World renderer selected before the flight runtime is created. */
export type CesiumWorldSource = "cesium-standard" | "google-photorealistic";

/**
 * Cesium's Google Photorealistic helper currently resolves this ion asset.
 * Keeping the id visible in our code makes the external dependency auditable.
 */
export const GOOGLE_PHOTOREALISTIC_ION_ASSET_ID = 2_275_207;

export function resolveCesiumWorldSource(
  requested: CesiumWorldSource,
  ionAvailable: boolean
): CesiumWorldSource {
  return requested === "google-photorealistic" && ionAvailable
    ? "google-photorealistic"
    : "cesium-standard";
}

export function cesiumWorldLoadPlan(source: CesiumWorldSource): {
  standardGeodata: boolean;
  googleTiles: boolean;
} {
  return {
    standardGeodata: source === "cesium-standard",
    googleTiles: source === "google-photorealistic"
  };
}
