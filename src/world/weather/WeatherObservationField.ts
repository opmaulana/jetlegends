import type { WeatherSample } from "./WeatherTypes";

export type WeatherObservationSource =
  | "surface-observation"
  | "open-meteo"
  | "gfs"
  | "ecmwf"
  | "satellite"
  | "preset";

export interface WeatherObservation extends WeatherSample {
  latitude: number;
  longitude: number;
  observedAt: string;
  receivedAt: string;
  source: WeatherObservationSource;
  horizontalResolutionMeters?: number;
  confidence: number;
}

export interface WeatherObservationSample {
  observation: WeatherObservation;
  ageSeconds: number;
  distanceMeters: number;
  weight: number;
}

/** Sparse, bounded observation cache with distance/age-weighted selection. */
export class WeatherObservationField {
  private readonly observations = new Map<string, WeatherObservation>();

  constructor(readonly maximumObservations = 192) {}

  install(key: string, observation: WeatherObservation): void {
    const timestamp = Date.parse(observation.observedAt);
    if (!Number.isFinite(timestamp)) throw new Error(`Observation ${key} has an invalid observedAt.`);
    this.observations.set(key, {
      ...observation,
      confidence: clamp01(observation.confidence)
    });
    if (this.observations.size > this.maximumObservations) {
      const oldest = [...this.observations.entries()].sort(
        ([, left], [, right]) => Date.parse(left.observedAt) - Date.parse(right.observedAt)
      )[0]?.[0];
      if (oldest) this.observations.delete(oldest);
    }
  }

  sampleAt(
    latitude: number,
    longitude: number,
    unixTimeMilliseconds = Date.now()
  ): WeatherObservationSample | null {
    let selected: WeatherObservationSample | null = null;
    for (const observation of this.observations.values()) {
      const ageSeconds = Math.max(0, (unixTimeMilliseconds - Date.parse(observation.observedAt)) / 1_000);
      const distanceMeters = approximateDistanceMeters(
        latitude,
        longitude,
        observation.latitude,
        observation.longitude
      );
      const spatialScale = Math.max(15_000, observation.horizontalResolutionMeters ?? 80_000);
      const ageScale = observation.source === "satellite" ? 90 * 60 : 6 * 60 * 60;
      const weight = observation.confidence
        * Math.exp(-distanceMeters / spatialScale)
        * Math.exp(-ageSeconds / ageScale);
      if (!selected || weight > selected.weight) {
        selected = { observation, ageSeconds, distanceMeters, weight };
      }
    }
    return selected;
  }

  get count(): number {
    return this.observations.size;
  }

  clear(): void {
    this.observations.clear();
  }
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function approximateDistanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const latitude = (aLat + bLat) * 0.5 * Math.PI / 180;
  const deltaLongitude = ((aLon - bLon + 540) % 360) - 180;
  return Math.hypot((aLat - bLat) * 111_132, deltaLongitude * 111_320 * Math.cos(latitude));
}
