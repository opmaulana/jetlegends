import type { NwpColumn, NwpLevelSample } from "./NwpProvider";
import type { WeatherSample } from "./WeatherTypes";
import type { CloudStateSample } from "./CloudStateField";

export interface AtmosphericFlowSample {
  windEastMetersPerSecond: number;
  windNorthMetersPerSecond: number;
  windUpMetersPerSecond: number;
  temperatureKelvin: number;
  pressurePascals: number;
  densityKilogramsPerCubicMeter: number;
  dynamicViscosityPascalSeconds: number;
  speedOfSoundMetersPerSecond: number;
  relativeHumidity: number;
  verticalWindShearPerSecond: number;
  turbulence: number;
  terrainVerticalCorrectionMetersPerSecond: number;
  convectiveVerticalCorrectionMetersPerSecond: number;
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
    terrainVerticalCorrectionMetersPerSecond:
      flow.terrainVerticalCorrectionMetersPerSecond + terrainLift,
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

/** Couple satellite cloud water and forecast instability back into the flow. */
export function applyConvectiveFlowModifier(
  flow: AtmosphericFlowSample,
  cloud: CloudStateSample,
  weather: WeatherSample,
  altitudeAGL: number
): AtmosphericFlowSample {
  const insideLayer =
    altitudeAGL >= cloud.cloudBaseAGL - 500 && altitudeAGL <= cloud.cloudTopAGL + 800;
  const depth = Math.max(200, cloud.cloudTopAGL - cloud.cloudBaseAGL);
  const normalizedHeight = (altitudeAGL - cloud.cloudBaseAGL) / depth;
  const layerEnvelope = insideLayer
    ? Math.max(0, Math.sin(Math.max(0, Math.min(1, normalizedHeight)) * Math.PI))
    : 0;
  const convectiveAuthority = Math.max(
    0,
    Math.min(
      1,
      cloud.liquidWaterContent * 0.5 + cloud.iceWaterContent * 0.25 + weather.rainIntensity * 0.45
    )
  );
  const correction = Math.min(14, layerEnvelope * convectiveAuthority * 10);
  return {
    ...flow,
    windUpMetersPerSecond: flow.windUpMetersPerSecond + correction,
    convectiveVerticalCorrectionMetersPerSecond: correction,
    turbulence: Math.min(
      1,
      flow.turbulence +
        convectiveAuthority * layerEnvelope * 0.38 +
        flow.verticalWindShearPerSecond * 8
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
  const pressurePascals = Math.exp(
    Math.log(lower.pressurePascals) +
      (Math.log(upper.pressurePascals) - Math.log(lower.pressurePascals)) * t
  );
  const windEast = value("windEastMetersPerSecond");
  const windNorth = value("windNorthMetersPerSecond");
  const relativeHumidity = Math.max(0, Math.min(1, value("relativeHumidity")));
  const density = moistAirDensity(pressurePascals, temperatureKelvin, relativeHumidity);
  const levelDepth = Math.max(1, upper.altitudeMeters - lower.altitudeMeters);
  const shear =
    Math.hypot(
      upper.windEastMetersPerSecond - lower.windEastMetersPerSecond,
      upper.windNorthMetersPerSecond - lower.windNorthMetersPerSecond
    ) / levelDepth;
  return {
    windEastMetersPerSecond: windEast,
    windNorthMetersPerSecond: windNorth,
    windUpMetersPerSecond: value("verticalVelocityMetersPerSecond"),
    temperatureKelvin,
    pressurePascals,
    densityKilogramsPerCubicMeter: density,
    dynamicViscosityPascalSeconds: dynamicViscosity(temperatureKelvin),
    speedOfSoundMetersPerSecond: Math.sqrt(1.4 * 287.05 * temperatureKelvin),
    relativeHumidity,
    verticalWindShearPerSecond: shear,
    turbulence: Math.max(0, Math.min(1, Math.hypot(windEast, windNorth) / 80 + shear * 10)),
    terrainVerticalCorrectionMetersPerSecond: 0,
    convectiveVerticalCorrectionMetersPerSecond: 0,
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
  const relativeHumidity = weather.humidity ?? 0.55;
  return {
    // Preserve Jet Legends' established heading convention: zero points east,
    // increasing angle rotates toward north.
    windEastMetersPerSecond: Math.cos(weather.windDirection + veer) * speed,
    windNorthMetersPerSecond: Math.sin(weather.windDirection + veer) * speed,
    windUpMetersPerSecond: 0,
    temperatureKelvin,
    pressurePascals,
    densityKilogramsPerCubicMeter: moistAirDensity(
      pressurePascals,
      temperatureKelvin,
      relativeHumidity
    ),
    dynamicViscosityPascalSeconds: dynamicViscosity(temperatureKelvin),
    speedOfSoundMetersPerSecond: Math.sqrt(1.4 * 287.05 * temperatureKelvin),
    relativeHumidity,
    verticalWindShearPerSecond: (weather.windSpeed * 0.45) / 5_000,
    turbulence: weather.turbulence,
    terrainVerticalCorrectionMetersPerSecond: 0,
    convectiveVerticalCorrectionMetersPerSecond: 0,
    source: "weather-fallback"
  };
}

function dynamicViscosity(temperatureKelvin: number): number {
  // Sutherland's law for air.
  return (
    1.716e-5 *
    Math.pow(Math.max(150, temperatureKelvin) / 273.15, 1.5) *
    ((273.15 + 110.4) / (Math.max(150, temperatureKelvin) + 110.4))
  );
}

function moistAirDensity(
  pressurePascals: number,
  temperatureKelvin: number,
  relativeHumidity: number
): number {
  const celsius = temperatureKelvin - 273.15;
  const saturationVaporPressure =
    610.94 * Math.exp((17.625 * celsius) / Math.max(1, celsius + 243.04));
  const vaporPressure = Math.min(pressurePascals * 0.2, saturationVaporPressure * relativeHumidity);
  const dryPressure = pressurePascals - vaporPressure;
  return dryPressure / (287.05 * temperatureKelvin) + vaporPressure / (461.495 * temperatureKelvin);
}
