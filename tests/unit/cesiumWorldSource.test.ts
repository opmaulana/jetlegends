import { describe, expect, it } from "vitest";
import {
  GOOGLE_PHOTOREALISTIC_ION_ASSET_ID,
  cesiumWorldLoadPlan,
  resolveCesiumWorldSource
} from "../../src/cesium/CesiumWorldSource";
import { readCesiumFlightConfig } from "../../src/cesium/CesiumFlightConfig";

describe("Cesium world-source selection", () => {
  it("keeps ion asset 2275207 explicit and auditable", () => {
    expect(GOOGLE_PHOTOREALISTIC_ION_ASSET_ID).toBe(2_275_207);
  });

  it("allows Google Photorealistic only when ion is configured", () => {
    expect(resolveCesiumWorldSource("google-photorealistic", true))
      .toBe("google-photorealistic");
    expect(resolveCesiumWorldSource("google-photorealistic", false))
      .toBe("cesium-standard");
  });

  it("uses bounded Google tile caches and detail by default", () => {
    const config = readCesiumFlightConfig({} as ImportMetaEnv);
    expect(config.googleMaximumScreenSpaceError).toBe(10);
    expect(config.googleCacheMegabytes).toBe(256);
    expect(config.googleCacheOverflowMegabytes).toBe(128);
  });

  it("never plans both world pipelines at once", () => {
    expect(cesiumWorldLoadPlan("cesium-standard")).toEqual({
      standardGeodata: true,
      googleTiles: false
    });
    expect(cesiumWorldLoadPlan("google-photorealistic")).toEqual({
      standardGeodata: false,
      googleTiles: true
    });
  });
});
