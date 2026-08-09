import { describe, expect, it } from "vitest";
import {
  BUILDING_BASE_SCREEN_SPACE_ERROR,
  configureBuildingStreaming,
  type BuildingStreamingTileset
} from "../../src/cesium/CesiumFlightViewer";

/** Cesium's stationary-map defaults, which produce the checkerboard city. */
function cesiumDefaultTileset(): BuildingStreamingTileset {
  return {
    maximumScreenSpaceError: 16,
    preloadWhenHidden: false,
    cullRequestsWhileMoving: true,
    cullRequestsWhileMovingMultiplier: 60,
    progressiveResolutionHeightFraction: 0.3,
    foveatedScreenSpaceError: true,
    dynamicScreenSpaceError: true,
    dynamicScreenSpaceErrorDensity: 0.00278,
    dynamicScreenSpaceErrorFactor: 4,
    dynamicScreenSpaceErrorHeightFalloff: 0.25
  };
}

describe("regional building streaming policy", () => {
  it("refines the whole field of view together rather than the screen centre first", () => {
    const tileset = cesiumDefaultTileset();
    configureBuildingStreaming(tileset);
    expect(tileset.foveatedScreenSpaceError).toBe(false);
  });

  it("keeps streaming while the aircraft flies fast", () => {
    const tileset = cesiumDefaultTileset();
    configureBuildingStreaming(tileset);
    // Culling stays on so left-behind requests are dropped, but the movement
    // threshold must be far above Cesium's map-pan default or a jet at speed
    // starves the queue and cities only appear after the aircraft arrives.
    expect(tileset.cullRequestsWhileMoving).toBe(true);
    expect(tileset.cullRequestsWhileMovingMultiplier).toBeLessThanOrEqual(15);
  });

  it("loads coarse coverage of the visible region before per-tile detail", () => {
    const tileset = cesiumDefaultTileset();
    configureBuildingStreaming(tileset);
    expect(tileset.progressiveResolutionHeightFraction).toBeGreaterThanOrEqual(0.4);
    expect(tileset.preloadWhenHidden).toBe(true);
  });

  it("simplifies distant city smoothly along the view ray at low altitude", () => {
    const tileset = cesiumDefaultTileset();
    configureBuildingStreaming(tileset);
    expect(tileset.dynamicScreenSpaceError).toBe(true);
    expect(tileset.dynamicScreenSpaceErrorFactor).toBeGreaterThan(4);
    expect(tileset.maximumScreenSpaceError).toBe(BUILDING_BASE_SCREEN_SPACE_ERROR);
  });
});
