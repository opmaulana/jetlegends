import { describe, expect, it } from "vitest";
import {
  aboveWeatherDeckOpacity,
  cloudBaseRenderY,
  cloudFieldRadiusForAltitude
} from "../../src/world/weather/CloudLayer";
import { rainAltitudeFactor } from "../../src/world/weather/RainSystem";

describe("cloud altitude across floating-origin rebases", () => {
  it("keeps the cloud deck at one MSL altitude while the origin climbs", () => {
    const terrainMSL = 420;
    const cloudMSL = terrainMSL + 1_500;
    for (const originMSL of [0, 1_000, 3_000, 12_000]) {
      expect(originMSL + cloudBaseRenderY(terrainMSL, originMSL)).toBe(cloudMSL);
    }
  });

  it("places the deck below an aircraft that has climbed above it", () => {
    expect(cloudBaseRenderY(0, 8_000)).toBeLessThan(0);
  });

  it("removes rain above the low weather layer using AGL", () => {
    expect(rainAltitudeFactor(500)).toBe(1);
    expect(rainAltitudeFactor(3_500)).toBeCloseTo(0.5);
    expect(rainAltitudeFactor(5_000)).toBe(0);
  });

  it("expands the high-altitude footprint and retains the deck below the camera", () => {
    expect(cloudFieldRadiusForAltitude(2_000, 3_000)).toBe(16_000);
    expect(cloudFieldRadiusForAltitude(100_000, 3_000)).toBeGreaterThan(150_000);
    expect(aboveWeatherDeckOpacity(2_900, 3_000, 0.8)).toBe(0);
    expect(aboveWeatherDeckOpacity(8_000, 3_000, 0.8)).toBeCloseTo(0.8);
  });
});
