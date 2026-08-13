import type { NwpColumn, NwpLevelSample } from "./NwpProvider";
import type { WeatherSample } from "./WeatherTypes";

export interface AtmosphericFlowSample {
  windEastMetersPerSecond: number;
  windNorthMetersPerSecond: number;
  windUpMetersPerSecond: number;
  temperatureKelvin: number;
  pressurePascals: number;
  densityKilogramsPerCubicMeter: number;
  relativeHumidity: number;
  turbulence: number;
  source: "nwp" | "weather-fallback";
  validAt?: string;
  modelRunAt?: string;
}

export interface TerrainFlowContext {
  terrainElevationMeters: number;
  slopeEast: number;
  slopeNorth: number;
  roughness: number;
  distanceToCoastMeters?: number;
  urbanFraction?: number;
}

export class AtmosphericFlowField {
  private column: NwpColumn | null = null;

  installColumn(column: NwpColumn | null): void {
    this.column = column;
  }

  sampleAt(
    altitudeMSL: number,
    weather: WeatherSample,
    terrain?: TerrainFlowContext
  ): AtmosphericFlowSample {
    const base = this.column
      ? interpolateColumn(this.column, altitudeMSL)
      : fallbackFlow(altitudeMSL, weather);
    return terrain ? applyTerrainFlowModifier(base, altitudeMSL, terrain) : base;
  }
}

export function applyTerrainFlowModifier(
  flow: AtmosphericFlowSample,
  altitudeMSL: number,
  terrain: TerrainFlowContext
): AtmosphericFlowSample {
  const altitudeAGL = Math.max(0, altitudeMSL - terrain.terrainElevationMeters);
  const boundaryWeight = Math.exp(-altitudeAGL / 1_500);
  const speed = Math.hypot(flow.windEastMetersPerSecond, flow.windNorthMetersPerSecond);
  const terrainLift = Math.max(
    -12,
    Math.min(
      12,
      (flow.windEastMetersPerSecond * terrain.slopeEast +
        flow.windNorthMetersPerSecond * terrain.slopeNorth) *
        boundaryWeight
    )
  );
  const friction = 1 - Math.max(0, Math.min(0.7, terrain.roughness * boundaryWeight * 0.5));
  const urban = Math.max(0, Math.min(1, terrain.urbanFraction ?? 0));
  const coastal =
    terrain.distanceToCoastMeters === undefined
      ? 0
      : Math.exp(-Math.max(0, terrain.distanceToCoastMeters) / 15_000) * boundaryWeight;
  return {
    ...flow,
    windEastMetersPerSecond: flow.windEastMetersPerSecond * friction,
    windNorthMetersPerSecond: flow.windNorthMetersPerSecond * friction,
    windUpMetersPerSecond: flow.windUpMetersPerSecond + terrainLift,
    turbulence: Math.max(
      0,
      Math.min(
        1,
        flow.turbulence +
          terrain.roughness * boundaryWeight * Math.min(1, speed / 20) * 0.35 +
          urban * boundaryWeight * 0.18 +
          coastal * 0.08
      )
    )
  };
}

function interpolateColumn(column: NwpColumn, altitude: number): AtmosphericFlowSample {
  const levels = [...column.levels].sort((a, b) => a.altitudeMeters - b.altitudeMeters);
  const upperIndex = levels.findIndex((level) => level.altitudeMeters >= altitude);
  const upper = upperIndex < 0 ? levels.at(-1)! : levels[upperIndex];
  const lower = upperIndex <= 0 ? levels[0] : levels[upperIndex - 1];
  const t =
    upper.altitudeMeters === lower.altitudeMeters
      ? 0
      : Math.max(
          0,
          Math.min(
            1,
            (altitude - lower.altitudeMeters) / (upper.altitudeMeters - lower.altitudeMeters)
          )
        );
  const value = (key: keyof NwpLevelSample) =>
    Number(lower[key]) + (Number(upper[key]) - Number(lower[key])) * t;
  const temperatureKelvin = value("temperatureKelvin");
  const pressurePascals = value("pressurePascals");
  const windEast = value("windEastMetersPerSecond");
  const windNorth = value("windNorthMetersPerSecond");
  return {
    windEastMetersPerSecond: windEast,
    windNorthMetersPerSecond: windNorth,
    windUpMetersPerSecond: value("verticalVelocityMetersPerSecond"),
    temperatureKelvin,
    pressurePascals,
    densityKilogramsPerCubicMeter: pressurePascals / (287.05 * Math.max(150, temperatureKelvin)),
    relativeHumidity: Math.max(0, Math.min(1, value("relativeHumidity"))),
    turbulence: Math.max(0, Math.min(1, Math.hypot(windEast, windNorth) / 80)),
    source: "nwp",
    validAt: column.validAt,
    ...(column.modelRunAt ? { modelRunAt: column.modelRunAt } : {})
  };
}

function fallbackFlow(altitude: number, weather: WeatherSample): AtmosphericFlowSample {
  const temperatureKelvin = Math.max(216.65, 288.15 - Math.max(0, altitude) * 0.0065);
  const pressurePascals = 101_325 * Math.pow(Math.max(0.01, temperatureKelvin / 288.15), 5.25588);
  const veer = Math.max(0, Math.min(1, altitude / 10_000)) * 0.28;
  const speed = weather.windSpeed * (1 + Math.max(0, Math.min(1, altitude / 5_000)) * 0.45);
  return {
    // Preserve Jet Legends' established heading convention: zero points east,
    // increasing angle rotates toward north.
    windEastMetersPerSecond: Math.cos(weather.windDirection + veer) * speed,
    windNorthMetersPerSecond: Math.sin(weather.windDirection + veer) * speed,
    windUpMetersPerSecond: 0,
    temperatureKelvin,
    pressurePascals,
    densityKilogramsPerCubicMeter: pressurePascals / (287.05 * temperatureKelvin),
    relativeHumidity: weather.humidity ?? 0.55,
    turbulence: weather.turbulence,
    source: "weather-fallback"
  };
}
