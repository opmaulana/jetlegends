import { describe, expect, it } from "vitest";
import {
  AtmosphericFlowField,
  applyConvectiveFlowModifier
} from "../../src/world/weather/AtmosphericFlowField";
import type { WeatherSample } from "../../src/world/weather/WeatherTypes";

const weather: WeatherSample = {
  cloudiness: 0.8,
  rainIntensity: 0.6,
  fogDensity: 0,
  turbidity: 5,
  windSpeed: 12,
  windDirection: 0,
  lightning: 0,
  turbulence: 0.1,
  humidity: 0.8
};

describe("vertically coherent atmospheric flow", () => {
  it("uses log-pressure interpolation and reports shear and canonical gas properties", () => {
    const field = new AtmosphericFlowField();
    field.installColumn({
      latitude: 0,
      longitude: 0,
      source: "gfs",
      validAt: "2026-08-14T12:00Z",
      surface: {
        latitude: 0,
        longitude: 0,
        observedAt: "2026-08-14T12:00Z",
        receivedAt: "2026-08-14T12:01Z",
        source: "gfs",
        horizontalResolutionMeters: 10_000,
        confidence: 0.8,
        ...weather
      },
      levels: [
        {
          altitudeMeters: 0,
          pressurePascals: 100_000,
          temperatureKelvin: 290,
          relativeHumidity: 0.8,
          windEastMetersPerSecond: 5,
          windNorthMetersPerSecond: 0,
          verticalVelocityMetersPerSecond: 0
        },
        {
          altitudeMeters: 10_000,
          pressurePascals: 25_000,
          temperatureKelvin: 220,
          relativeHumidity: 0.2,
          windEastMetersPerSecond: 35,
          windNorthMetersPerSecond: 10,
          verticalVelocityMetersPerSecond: 0.5
        }
      ]
    });
    const flow = field.sampleAt(5_000, weather);
    expect(flow.pressurePascals).toBeCloseTo(50_000, -1);
    expect(flow.verticalWindShearPerSecond).toBeGreaterThan(0.003);
    expect(flow.dynamicViscosityPascalSeconds).toBeGreaterThan(1e-5);
    expect(flow.speedOfSoundMetersPerSecond).toBeGreaterThan(300);
  });

  it("adds bounded updraft and turbulence only inside a convective layer", () => {
    const base = new AtmosphericFlowField().sampleAt(2_000, weather);
    const cloud = {
      lowCoverage: 0.9,
      midCoverage: 0.7,
      highCoverage: 0.2,
      cloudBaseAGL: 1_000,
      cloudTopAGL: 8_000,
      opticalThickness: 25,
      motionEastMetersPerSecond: 10,
      motionNorthMetersPerSecond: 0,
      assimilationWeight: 0.8,
      source: "test",
      phase: "mixed" as const,
      liquidWaterContent: 0.8,
      iceWaterContent: 0.4
    };
    const modified = applyConvectiveFlowModifier(base, cloud, weather, 4_000);
    expect(modified.windUpMetersPerSecond).toBeGreaterThan(base.windUpMetersPerSecond);
    expect(modified.convectiveVerticalCorrectionMetersPerSecond).toBeLessThanOrEqual(14);
    expect(modified.turbulence).toBeGreaterThan(base.turbulence);
  });
});
