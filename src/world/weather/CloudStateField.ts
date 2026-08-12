import type { WeatherSample } from "./WeatherTypes";
import type { CloudObservation } from "./CloudObservationField";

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
  phase: "liquid" | "mixed" | "ice";
}

/** Observation-constrained cloud state with gradual confidence/age blending. */
export class CloudStateField {
  private previous: CloudStateSample | null = null;
  private previousTime = 0;

  sample(
    weather: WeatherSample,
    observation: CloudObservation | null,
    now = Date.now()
  ): CloudStateSample {
    const ageSeconds = observation ? Math.max(0, now - Date.parse(observation.observedAt)) / 1_000 : Infinity;
    const assimilationWeight = observation
      ? clamp01(observation.confidence * Math.exp(-ageSeconds / 5_400))
      : 0;
    const low = lerp(weather.lowCloudiness ?? weather.cloudiness, observation?.lowCoverage ?? 0, assimilationWeight);
    const mid = lerp(weather.midCloudiness ?? weather.cloudiness * 0.45, observation?.midCoverage ?? 0, assimilationWeight);
    const high = lerp(weather.highCloudiness ?? weather.cloudiness * 0.3, observation?.highCoverage ?? 0, assimilationWeight);
    const cloudBaseAGL = weather.cloudBaseAGL ?? 1_500;
    const storm = clamp01(Math.max(low, mid) * 0.7 + weather.rainIntensity * 0.3);
    const target: CloudStateSample = {
      lowCoverage: low,
      midCoverage: mid,
      highCoverage: high,
      cloudBaseAGL,
      cloudTopAGL: cloudBaseAGL + lerp(900, 6_500, storm),
      opticalThickness: lerp(2 + weather.cloudiness * 15, observation?.opticalThickness ?? 0, assimilationWeight),
      motionEastMetersPerSecond: lerp(
        Math.cos(weather.windDirection) * weather.windSpeed,
        observation?.motionEastMetersPerSecond ?? 0,
        assimilationWeight
      ),
      motionNorthMetersPerSecond: lerp(
        Math.sin(weather.windDirection) * weather.windSpeed,
        observation?.motionNorthMetersPerSecond ?? 0,
        assimilationWeight
      ),
      assimilationWeight,
      source: observation && assimilationWeight > 0.05 ? observation.source : "weather-model",
      phase: phaseFor(observation?.cloudTopTemperatureKelvin)
    };
    if (!this.previous) {
      this.previous = target;
      this.previousTime = now;
      return target;
    }
    const dt = Math.max(0, Math.min(60, (now - this.previousTime) / 1_000));
    const blend = 1 - Math.exp(-dt / (observation ? 45 : 180));
    const smoothed: CloudStateSample = {
      ...target,
      lowCoverage: lerp(this.previous.lowCoverage, target.lowCoverage, blend),
      midCoverage: lerp(this.previous.midCoverage, target.midCoverage, blend),
      highCoverage: lerp(this.previous.highCoverage, target.highCoverage, blend),
      cloudBaseAGL: lerp(this.previous.cloudBaseAGL, target.cloudBaseAGL, blend),
      cloudTopAGL: lerp(this.previous.cloudTopAGL, target.cloudTopAGL, blend),
      opticalThickness: lerp(this.previous.opticalThickness, target.opticalThickness, blend),
      motionEastMetersPerSecond: lerp(
        this.previous.motionEastMetersPerSecond,
        target.motionEastMetersPerSecond,
        blend
      ),
      motionNorthMetersPerSecond: lerp(
        this.previous.motionNorthMetersPerSecond,
        target.motionNorthMetersPerSecond,
        blend
      )
    };
    this.previous = smoothed;
    this.previousTime = now;
    return smoothed;
  }
}

function phaseFor(temperature?: number): CloudStateSample["phase"] {
  if (!Number.isFinite(temperature)) return "mixed";
  if (temperature! > 268.15) return "liquid";
  if (temperature! < 248.15) return "ice";
  return "mixed";
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
