import { describe, expect, it } from "vitest";
import { nwpColumnFromOpenMeteoGfs } from "../../src/world/weather/NwpProvider";

describe("live GFS pressure-column normalization", () => {
  it("preserves geopotential altitude and converts meteorological wind to ENU", () => {
    const hourly: Record<string, (number | string)[]> = { time: ["2026-08-13T13:00Z"] };
    for (const level of [1000, 925, 850, 700, 500, 300, 200]) {
      hourly[`temperature_${level}hPa`] = [15 - (1000 - level) * 0.05];
      hourly[`relative_humidity_${level}hPa`] = [70];
      hourly[`wind_speed_${level}hPa`] = [10];
      hourly[`wind_direction_${level}hPa`] = [270];
      hourly[`vertical_velocity_${level}hPa`] = [0.2];
      hourly[`geopotential_height_${level}hPa`] = [(1000 - level) * 12 + 100];
    }
    const column = nwpColumnFromOpenMeteoGfs({
      latitude: 40.71,
      longitude: -74,
      current: {
        time: "2026-08-13T13:15Z",
        temperature_2m: 24,
        relative_humidity_2m: 75,
        precipitation: 0,
        cloud_cover: 40,
        cloud_cover_low: 20,
        cloud_cover_mid: 10,
        cloud_cover_high: 15,
        wind_speed_10m: 5,
        wind_direction_10m: 270,
        wind_gusts_10m: 8
      },
      hourly
    });
    expect(column.source).toBe("gfs");
    expect(column.levels).toHaveLength(7);
    expect(column.levels[0].altitudeMeters).toBe(100);
    expect(column.levels[0].windEastMetersPerSecond).toBeCloseTo(10, 5);
    expect(column.levels[0].windNorthMetersPerSecond).toBeCloseTo(0, 5);
    expect(column.levels[0].verticalVelocityMetersPerSecond).toBe(0.2);
    expect(column.modelRunAt).toBeUndefined();
  });
});
