import { describe, expect, it } from "vitest";
import { evaluateSkyModel } from "../../src/game/SkyModel";
import { WEATHER_PRESETS } from "../../src/world/weather/WeatherDirector";

describe("Three.js SkyMesh-compatible sky model", () => {
  const fair = WEATHER_PRESETS.find((preset) => preset.id === "fair")!;
  const stormWeather = WEATHER_PRESETS.find((preset) => preset.id === "storm")!;

  it("clears aerosol haze as the aircraft climbs", () => {
    const low = evaluateSkyModel(fair, 500, 0.7);
    const high = evaluateSkyModel(fair, 18_000, 0.7);
    expect(high.turbidity).toBeLessThan(low.turbidity);
    expect(high.mieCoefficient).toBeLessThan(low.mieCoefficient);
  });

  it("maps live overcast into cloud and sun-disc parameters", () => {
    const storm = evaluateSkyModel(stormWeather, 500, 0.4);
    expect(storm.cloudCoverage).toBeGreaterThan(0.8);
    expect(storm.cloudDensity).toBeGreaterThan(0.8);
    expect(storm.showSunDisc).toBe(false);
  });
});
