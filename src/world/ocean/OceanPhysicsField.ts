import type { BathymetrySample } from "./BathymetryField";
import { OceanWaveState, type OceanWaveObservation } from "./OceanWaveState";

export interface OceanPhysicsObservation extends Partial<OceanWaveObservation> {
  currentEastMetersPerSecond?: number;
  currentNorthMetersPerSecond?: number;
  seaSurfaceTemperatureCelsius?: number;
  /** Legacy combined time; new caches expose wave/current times separately. */
  validTime?: string;
  waveValidTime?: string;
  currentValidTime?: string;
  source: "copernicus-marine" | "nwp" | "weather-fallback";
}

export interface OceanPhysicsSample extends OceanPhysicsObservation {
  significantWaveHeightMeters: number;
  meanPeriodSeconds: number;
  meanDirectionRadians: number;
  windSpeedMetersPerSecond: number;
  currentEastMetersPerSecond: number;
  currentNorthMetersPerSecond: number;
  waves: OceanWaveState;
  shoalingFactor: number;
}

export type OceanPhysicsSampler = (
  latitude: number,
  longitude: number,
  unixTimeSeconds: number
) => OceanPhysicsObservation | null;

type ResolvedOceanPhysicsObservation = OceanPhysicsObservation &
  OceanWaveObservation & {
    currentEastMetersPerSecond: number;
    currentNorthMetersPerSecond: number;
  };

export class OceanPhysicsField {
  private sampler?: OceanPhysicsSampler;

  setSampler(sampler?: OceanPhysicsSampler): void {
    this.sampler = sampler;
  }

  sampleAt(
    latitude: number,
    longitude: number,
    unixTimeSeconds: number,
    bathymetry: BathymetrySample,
    fallbackWindSpeed = 6,
    fallbackWindDirection = 0
  ): OceanPhysicsSample {
    const fallback: ResolvedOceanPhysicsObservation = {
      significantWaveHeightMeters: Math.max(0.15, Math.min(5, fallbackWindSpeed * 0.095)),
      meanPeriodSeconds: Math.max(3, Math.min(12, 3.2 + fallbackWindSpeed * 0.34)),
      meanDirectionRadians: fallbackWindDirection,
      windSpeedMetersPerSecond: fallbackWindSpeed,
      currentEastMetersPerSecond: 0,
      currentNorthMetersPerSecond: 0,
      source: "weather-fallback" as const
    };
    const observed = this.sampler?.(latitude, longitude, unixTimeSeconds);
    const observation: ResolvedOceanPhysicsObservation = observed
      ? {
          ...fallback,
          ...observed,
          significantWaveHeightMeters:
            observed.significantWaveHeightMeters ?? fallback.significantWaveHeightMeters,
          meanPeriodSeconds: observed.meanPeriodSeconds ?? fallback.meanPeriodSeconds,
          meanDirectionRadians: observed.meanDirectionRadians ?? fallback.meanDirectionRadians,
          windSpeedMetersPerSecond:
            observed.windSpeedMetersPerSecond ?? fallback.windSpeedMetersPerSecond,
          currentEastMetersPerSecond:
            observed.currentEastMetersPerSecond ?? fallback.currentEastMetersPerSecond,
          currentNorthMetersPerSecond:
            observed.currentNorthMetersPerSecond ?? fallback.currentNorthMetersPerSecond
        }
      : fallback;
    const shoalingFactor = Math.max(
      1,
      Math.min(2.2, Math.sqrt(120 / Math.max(25, bathymetry.depthMeters)))
    );
    const adjusted = {
      ...observation,
      significantWaveHeightMeters: observation.significantWaveHeightMeters * shoalingFactor
    };
    return {
      ...adjusted,
      waves: new OceanWaveState(adjusted, coordinateSeed(latitude, longitude)),
      shoalingFactor
    };
  }
}

function coordinateSeed(latitude: number, longitude: number): number {
  return Math.round((latitude + 90) * 100) * 65_537 + Math.round((longitude + 180) * 100);
}
