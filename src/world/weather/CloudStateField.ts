import type { AtmosphericFlowSample } from "./AtmosphericFlowField";
import type { CloudObservation, CloudPhase } from "./CloudObservationField";
import type { WeatherSample } from "./WeatherTypes";

export interface CloudStateSample {
  lowCoverage: number;
  midCoverage: number;
  highCoverage: number;
  cloudBaseAGL: number;
  cloudTopAGL: number;
  opticalThickness: number;
  motionEastMetersPerSecond: number;
  motionNorthMetersPerSecond: number;
  assimilationWeight: number;
  source: string;
  phase: CloudPhase;
  topTemperatureKelvin?: number;
  topPressureHectopascals?: number;
  liquidWaterContent: number;
  iceWaterContent: number;
}

export interface CloudStateContext {
  latitude: number;
  longitude: number;
  terrainElevationMSL: number;
  flow?: AtmosphericFlowSample;
}

interface PersistedState {
  state: CloudStateSample;
  time: number;
}

/** Spatial, persistent cloud state constrained by physical satellite products. */
export class CloudStateField {
  private readonly persisted = new Map<string, PersistedState>();

  constructor(private readonly maximumPersistentCells = 128) {}

  sample(
    weather: WeatherSample,
    observation: CloudObservation | null,
    now = Date.now(),
    context?: CloudStateContext
  ): CloudStateSample {
    const ageSeconds = observation
      ? Math.max(0, now - Date.parse(observation.observedAt)) / 1_000
      : Infinity;
    // GOES Full Disk retrievals are freshest near acquisition and then hand
    // authority smoothly back to the forecast instead of popping off.
    const assimilationWeight = observation
      ? clamp01(observation.confidence * Math.exp(-ageSeconds / (2.5 * 3_600)))
      : 0;
    const terrainMSL = context?.terrainElevationMSL ?? 0;
    const low = lerp(
      weather.lowCloudiness ?? weather.cloudiness,
      observation?.lowCoverage ?? 0,
      assimilationWeight
    );
    const mid = lerp(
      weather.midCloudiness ?? weather.cloudiness * 0.45,
      observation?.midCoverage ?? 0,
      assimilationWeight
    );
    const high = lerp(
      weather.highCloudiness ?? weather.cloudiness * 0.3,
      observation?.highCoverage ?? 0,
      assimilationWeight
    );
    const weatherBase = weather.cloudBaseAGL ?? 1_500;
    const inferredObservedBase = observation
      ? Math.max(
          80,
          (observation.cloudBaseHeightMetersMSL ??
            inferCloudBaseMSL(observation, terrainMSL, weatherBase)) - terrainMSL
        )
      : weatherBase;
    const cloudBaseAGL = lerp(weatherBase, inferredObservedBase, assimilationWeight);
    const storm = clamp01(Math.max(low, mid) * 0.7 + weather.rainIntensity * 0.3);
    const modelTop = cloudBaseAGL + lerp(900, 6_500, storm);
    const observedTop = observation?.cloudTopHeightMetersMSL;
    const cloudTopAGL = Math.max(
      cloudBaseAGL + 120,
      lerp(
        modelTop,
        Math.max(cloudBaseAGL + 120, (observedTop ?? modelTop) - terrainMSL),
        assimilationWeight
      )
    );
    const modelEast = Math.cos(weather.windDirection) * weather.windSpeed;
    const modelNorth = Math.sin(weather.windDirection) * weather.windSpeed;
    const modelOpticalThickness = 2 + weather.cloudiness * 15;
    const opticalObserved = observation
      ? observation.observedFields
        ? observation.observedFields.includes("cloud-optical-depth")
        : Number.isFinite(observation.opticalThickness)
      : false;
    const opticalThickness = Math.max(
      0,
      lerp(
        modelOpticalThickness,
        opticalObserved ? observation!.opticalThickness : modelOpticalThickness,
        assimilationWeight
      )
    );
    const phase = physicalPhase(observation, context?.flow?.temperatureKelvin);
    const waterPath = clamp01(opticalThickness / 35) * clamp01(Math.max(low, mid, high));
    const target: CloudStateSample = {
      lowCoverage: low,
      midCoverage: mid,
      highCoverage: high,
      cloudBaseAGL,
      cloudTopAGL,
      opticalThickness,
      motionEastMetersPerSecond: lerp(
        context?.flow?.windEastMetersPerSecond ?? modelEast,
        observation?.motionEastMetersPerSecond ?? modelEast,
        assimilationWeight
      ),
      motionNorthMetersPerSecond: lerp(
        context?.flow?.windNorthMetersPerSecond ?? modelNorth,
        observation?.motionNorthMetersPerSecond ?? modelNorth,
        assimilationWeight
      ),
      assimilationWeight,
      source: observation && assimilationWeight > 0.05 ? observation.source : "weather-model",
      phase,
      ...(observation?.cloudTopTemperatureKelvin !== undefined
        ? { topTemperatureKelvin: observation.cloudTopTemperatureKelvin }
        : {}),
      ...(observation?.cloudTopPressureHectopascals !== undefined
        ? { topPressureHectopascals: observation.cloudTopPressureHectopascals }
        : {}),
      liquidWaterContent: waterPath * (phase === "ice" ? 0.08 : phase === "mixed" ? 0.5 : 1),
      iceWaterContent: waterPath * (phase === "ice" ? 1 : phase === "mixed" ? 0.5 : 0.04)
    };

    const key = spatialKey(context, observation);
    const previous = this.persisted.get(key);
    if (!previous) {
      this.remember(key, target, now);
      return target;
    }
    const dt = Math.max(0, Math.min(120, (now - previous.time) / 1_000));
    const blend = 1 - Math.exp(-dt / (observation ? 45 : 180));
    const smoothed = smoothState(previous.state, target, blend);
    this.remember(key, smoothed, now);
    return smoothed;
  }

  get persistentCellCount(): number {
    return this.persisted.size;
  }

  private remember(key: string, state: CloudStateSample, time: number): void {
    this.persisted.delete(key);
    this.persisted.set(key, { state, time });
    while (this.persisted.size > this.maximumPersistentCells) {
      this.persisted.delete(this.persisted.keys().next().value!);
    }
  }
}

function spatialKey(context?: CloudStateContext, observation?: CloudObservation | null): string {
  const latitude = context?.latitude ?? observation?.latitude ?? 0;
  const longitude = context?.longitude ?? observation?.longitude ?? 0;
  return `${Math.round(latitude * 2)}:${Math.round(longitude * 2)}`;
}

function inferCloudBaseMSL(
  observation: CloudObservation,
  terrainMSL: number,
  weatherBaseAGL: number
): number {
  const top = observation.cloudTopHeightMetersMSL;
  const temperature = observation.cloudTopTemperatureKelvin;
  if (top !== undefined && temperature !== undefined) {
    // A bounded environmental lapse-rate estimate; explicitly identified as
    // inferred because ABI supplies cloud top, not cloud base, in this pass.
    const estimatedThickness = Math.max(250, Math.min(7_000, (288.15 - temperature) / 0.0065));
    return Math.max(terrainMSL + 80, top - estimatedThickness);
  }
  return terrainMSL + weatherBaseAGL;
}

function physicalPhase(observation: CloudObservation | null, flowTemperature?: number): CloudPhase {
  if (observation?.phase) return observation.phase;
  const temperature = observation?.cloudTopTemperatureKelvin ?? flowTemperature;
  if (!Number.isFinite(temperature)) return "mixed";
  if (temperature! > 273.15) return "liquid";
  if (temperature! > 263.15) return "supercooled-liquid";
  if (temperature! < 248.15) return "ice";
  return "mixed";
}

function smoothState(
  previous: CloudStateSample,
  target: CloudStateSample,
  blend: number
): CloudStateSample {
  return {
    ...target,
    lowCoverage: lerp(previous.lowCoverage, target.lowCoverage, blend),
    midCoverage: lerp(previous.midCoverage, target.midCoverage, blend),
    highCoverage: lerp(previous.highCoverage, target.highCoverage, blend),
    cloudBaseAGL: lerp(previous.cloudBaseAGL, target.cloudBaseAGL, blend),
    cloudTopAGL: lerp(previous.cloudTopAGL, target.cloudTopAGL, blend),
    opticalThickness: lerp(previous.opticalThickness, target.opticalThickness, blend),
    motionEastMetersPerSecond: lerp(
      previous.motionEastMetersPerSecond,
      target.motionEastMetersPerSecond,
      blend
    ),
    motionNorthMetersPerSecond: lerp(
      previous.motionNorthMetersPerSecond,
      target.motionNorthMetersPerSecond,
      blend
    ),
    liquidWaterContent: lerp(previous.liquidWaterContent, target.liquidWaterContent, blend),
    iceWaterContent: lerp(previous.iceWaterContent, target.iceWaterContent, blend)
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
