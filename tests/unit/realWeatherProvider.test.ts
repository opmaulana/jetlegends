import { describe, expect, it } from "vitest";
import {
  estimatedCloudBaseAGL,
  weatherObservationFromOpenMeteo
} from "../../src/world/weather/RealWeatherProvider";

describe("Open-Meteo current weather mapping", () => {
  it("maps observed cloud layers, precipitation and wind without randomization", () => {
    const observation = weatherObservationFromOpenMeteo({
      latitude: 40.64,
      longitude: -73.78,
      current: {
        time: "2026-08-09T06:00",
        weather_code: 61,
        cloud_cover: 84,
        cloud_cover_low: 72,
        cloud_cover_mid: 41,
        cloud_cover_high: 18,
        temperature_2m: 22,
        dew_point_2m: 18,
        precipitation: 2.1,
        visibility: 7_500,
        cape: 300,
        wind_speed_10m: 11,
        wind_direction_10m: 270,
        wind_gusts_10m: 19
      }
    });

    expect(observation.label).toBe("Live · Rain");
    expect(observation.cloudiness).toBeCloseTo(0.84);
    expect(observation.lowCloudiness).toBeCloseTo(0.72);
    expect(observation.midCloudiness).toBeCloseTo(0.41);
    expect(observation.highCloudiness).toBeCloseTo(0.18);
    expect(observation.cloudBaseAGL).toBe(500);
    expect(observation.windSpeed).toBe(11);
    expect(observation.windGust).toBe(19);
    expect(observation.windDirection).toBeCloseTo(Math.PI * 1.5);
    expect(observation.rainIntensity).toBeGreaterThan(0.4);
  });

  it("lowers the condensation layer to the surface during observed fog", () => {
    expect(estimatedCloudBaseAGL(12, 11.8, true)).toBe(80);
    expect(estimatedCloudBaseAGL(22, 14, false)).toBe(1_000);
  });
});
