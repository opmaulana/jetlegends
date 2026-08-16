import { describe, expect, it } from "vitest";
import { CloudStateField } from "../../src/world/weather/CloudStateField";
import type { WeatherSample } from "../../src/world/weather/WeatherTypes";

const weather: WeatherSample = {
  cloudiness: 0.2,
  lowCloudiness: 0.1,
  midCloudiness: 0.1,
  highCloudiness: 0.1,
  cloudBaseAGL: 1_200,
  rainIntensity: 0,
  fogDensity: 0,
  turbidity: 2,
  windSpeed: 5,
  windDirection: 0,
  lightning: 0,
  turbulence: 0.05
};

describe("spatial persistent cloud state", () => {
  it("uses observed GOES cloud top, optical depth, and phase directly", () => {
    const now = Date.parse("2026-08-14T14:30:00Z");
    const state = new CloudStateField().sample(
      weather,
      {
        latitude: 40.5,
        longitude: -74,
        observedAt: "2026-08-14T14:20:21.5Z",
        lowCoverage: 0,
        midCoverage: 0,
        highCoverage: 1,
        opticalThickness: 4.3,
        cloudTopHeightMetersMSL: 12_500,
        cloudTopTemperatureKelvin: 222.6,
        cloudTopPressureHectopascals: 205,
        phase: "ice",
        confidence: 0.9,
        source: "noaa-goes19-abi-l2"
      },
      now,
      { latitude: 40.5, longitude: -74, terrainElevationMSL: 100 }
    );
    expect(state.source).toBe("noaa-goes19-abi-l2");
    expect(state.phase).toBe("ice");
    expect(state.highCoverage).toBeGreaterThan(0.75);
    expect(state.cloudTopAGL).toBeGreaterThan(10_000);
    expect(state.topPressureHectopascals).toBe(205);
    expect(state.iceWaterContent).toBeGreaterThan(state.liquidWaterContent);
  });

  it("does not smooth a teleport against the previous region", () => {
    const field = new CloudStateField();
    field.sample(weather, null, 1_000, {
      latitude: 40,
      longitude: -74,
      terrainElevationMSL: 0
    });
    const other = field.sample({ ...weather, cloudiness: 1, lowCloudiness: 1 }, null, 1_001, {
      latitude: -20,
      longitude: 140,
      terrainElevationMSL: 0
    });
    expect(other.lowCoverage).toBe(1);
    expect(field.persistentCellCount).toBe(2);
  });

  it("does not treat a schema placeholder as observed optical depth", () => {
    const now = Date.parse("2026-08-16T18:00:00Z");
    const state = new CloudStateField().sample(
      weather,
      {
        latitude: 0,
        longitude: 0,
        observedAt: "2026-08-16T17:50:00Z",
        lowCoverage: 0.8,
        midCoverage: 0.2,
        highCoverage: 0.1,
        opticalThickness: 0,
        confidence: 0.95,
        source: "physical-mask-and-height",
        observedFields: ["cloud-mask", "cloud-top-height"],
        cloudTopHeightMetersMSL: 6_000
      },
      now,
      { latitude: 0, longitude: 0, terrainElevationMSL: 0 }
    );
    expect(state.opticalThickness).toBeCloseTo(2 + weather.cloudiness * 15);
  });
});
