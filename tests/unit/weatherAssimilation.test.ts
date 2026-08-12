import { describe, expect, it } from "vitest";
import { AtmosphericFlowField, applyTerrainFlowModifier } from "../../src/world/weather/AtmosphericFlowField";
import { CloudStateField } from "../../src/world/weather/CloudStateField";
import { WeatherObservationField, type WeatherObservation } from "../../src/world/weather/WeatherObservationField";
import type { WeatherSample } from "../../src/world/weather/WeatherTypes";

const weather: WeatherSample = {
  cloudiness: 0.25, rainIntensity: 0, fogDensity: 0, turbidity: 3,
  windSpeed: 10, windDirection: 0, lightning: 0, turbulence: 0.1, humidity: 0.6
};

describe("weather assimilation and flow", () => {
  it("weights observations by age and distance", () => {
    const field = new WeatherObservationField();
    const now = Date.parse("2026-08-12T12:00:00.000Z");
    const base: WeatherObservation = {
      ...weather,
      latitude: 0,
      longitude: 0,
      observedAt: "2026-08-12T11:55:00.000Z",
      receivedAt: "2026-08-12T11:56:00.000Z",
      source: "gfs",
      confidence: 0.8
    };
    field.install("near", base);
    field.install("far", { ...base, longitude: 10, confidence: 1 });
    expect(field.sampleAt(0, 0, now)?.observation).toEqual(base);
    expect(field.sampleAt(0, 0, now)?.ageSeconds).toBe(300);
  });

  it("assimilates new cloud observations gradually and preserves macro state", () => {
    const field = new CloudStateField();
    field.sample(weather, null, 1_000);
    const observed = field.sample(weather, {
      latitude: 0,
      longitude: 0,
      observedAt: new Date(2_000).toISOString(),
      lowCoverage: 0.95,
      midCoverage: 0.8,
      highCoverage: 0.6,
      opticalThickness: 28,
      cloudTopTemperatureKelvin: 235,
      confidence: 1,
      source: "satellite-fixture"
    }, 2_000);
    expect(observed.lowCoverage).toBeGreaterThan(0.25);
    expect(observed.lowCoverage).toBeLessThan(0.95);
    expect(observed.phase).toBe("ice");
    expect(observed.source).toBe("satellite-fixture");
  });

  it("creates bounded orographic lift and low-level roughness turbulence", () => {
    const flow = new AtmosphericFlowField().sampleAt(1_000, weather);
    const terrain = applyTerrainFlowModifier(flow, 1_100, {
      terrainElevationMeters: 1_000,
      slopeEast: 0.25,
      slopeNorth: 0,
      roughness: 0.8,
      urbanFraction: 0.7,
      distanceToCoastMeters: 2_000
    });
    expect(terrain.windUpMetersPerSecond).toBeGreaterThan(0);
    expect(terrain.windUpMetersPerSecond).toBeLessThanOrEqual(12);
    expect(terrain.turbulence).toBeGreaterThan(flow.turbulence);
  });
});
