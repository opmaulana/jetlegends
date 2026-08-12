import { describe, expect, it } from "vitest";
import { readCesiumFlightConfig } from "../../src/cesium/CesiumFlightConfig";
import { DEFAULT_TARGET_FPS } from "../../src/utils/constants";
import { PerformanceManager } from "../../src/game/PerformanceManager";
import { roadMaterializationBand } from "../../src/world/roads/ProceduralRoadRenderer";

describe("refresh-aware rendering defaults", () => {
  it("uses 120 only as the pre-detection fallback and keeps expensive globe MSAA off", () => {
    const config = readCesiumFlightConfig({} as ImportMetaEnv);
    expect(DEFAULT_TARGET_FPS).toBe(120);
    expect(config.msaaSamples).toBe(1);
    expect(config.minimumResolutionScale).toBe(0.5);
  });

  it("keeps graphics presets independent from the selected frame target", () => {
    expect(PerformanceManager.settingsForPreset("low")).not.toHaveProperty("frameRateTarget");
    expect(PerformanceManager.settingsForPreset("ultra")).not.toHaveProperty("frameRateTarget");
  });

  it("does not rematerialize roads for small governor oscillations at the pressure floor", () => {
    expect(roadMaterializationBand(1)).toBe(1);
    expect(roadMaterializationBand(0.81)).toBe(1);
    expect(roadMaterializationBand(0.79)).toBe(2);
  });
});
