import { describe, expect, it } from "vitest";
import { cloudBaseRenderY } from "../../src/world/weather/CloudLayer";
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
});
