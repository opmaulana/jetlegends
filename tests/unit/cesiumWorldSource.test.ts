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
    // Asserted as the invariant rather than as an exact object, so adding a
    // world source or a plan field cannot break a test whose subject is
    // "exactly one geometry pipeline runs".
    expect(cesiumWorldLoadPlan("cesium-standard")).toMatchObject({
      standardGeodata: true,
      googleTiles: false
    });
    expect(cesiumWorldLoadPlan("google-photorealistic")).toMatchObject({
      standardGeodata: false,
      googleTiles: true
    });
    for (const source of ["cesium-standard", "hybrid", "google-photorealistic"] as const) {
      const plan = cesiumWorldLoadPlan(source);
      expect(plan.standardGeodata && plan.googleTiles).toBe(false);
      expect(plan.standardGeodata || plan.googleTiles).toBe(true);
    }
  });
});
