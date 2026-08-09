import { describe, expect, it } from "vitest";
import { readCesiumFlightConfig } from "../../src/cesium/CesiumFlightConfig";
import { TARGET_FPS } from "../../src/utils/constants";

describe("120 Hz rendering defaults", () => {
  it("targets 120 fps and keeps expensive globe MSAA off by default", () => {
    const config = readCesiumFlightConfig({} as ImportMetaEnv);
    expect(TARGET_FPS).toBe(120);
    expect(config.targetFrameRate).toBe(120);
    expect(config.msaaSamples).toBe(1);
    expect(config.minimumResolutionScale).toBe(0.5);
  });

  it("allows an environment override without exceeding the 120 fps ceiling", () => {
    const config = readCesiumFlightConfig({
      VITE_CESIUM_TARGET_FPS: "240"
    } as unknown as ImportMetaEnv);
    expect(config.targetFrameRate).toBe(120);
  });
});
