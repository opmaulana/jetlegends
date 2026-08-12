import type { WaterStateSample } from "./WaterStateField";

export interface SurfaceWaterObservation {
  latitude: number;
  longitude: number;
  /** JRC occurrence, percent of valid observations. */
  occurrence: number;
  /** JRC seasonality, months per year. */
  seasonality: number;
}

export class SurfaceWaterObservationField {
  private readonly tiles = new Map<string, readonly SurfaceWaterObservation[]>();

  installTile(key: string, observations: readonly SurfaceWaterObservation[]): void {
    this.tiles.set(key, observations.filter(valid));
  }

  removeTile(key: string): void {
    this.tiles.delete(key);
  }

  sampleAt(latitude: number, longitude: number): WaterStateSample | null {
    let selected: SurfaceWaterObservation | null = null;
    let distance = Infinity;
    for (const observations of this.tiles.values()) {
      for (const observation of observations) {
        const candidate = approximateDistance(latitude, longitude, observation.latitude, observation.longitude);
        if (candidate < distance) {
          distance = candidate;
          selected = observation;
        }
      }
    }
    // JRC v1.4 is a 30 m product. A preprocessed sample cannot authorize a
    // distant region simply because it is the nearest resident point.
    if (!selected || distance > 48) return null;
    const persistence = Math.max(0, Math.min(1, selected.occurrence / 100));
    const seasonal = selected.seasonality > 0 && selected.seasonality < 11;
    return {
      wet: persistence >= 0.08,
      kind: seasonal ? "seasonal" : "lake",
      surfaceElevationMeters: 0,
      depthMeters: 0.5 + persistence * 1.5,
      widthMeters: 30,
      flowDirectionRadians: 0,
      flowSpeedMetersPerSecond: 0,
      persistence,
      confidence: Math.max(0.35, Math.min(0.92, persistence)),
      source: "jrc-gsw"
    };
  }

  get residentTileCount(): number {
    return this.tiles.size;
  }
}

function valid(value: SurfaceWaterObservation): boolean {
  return [value.latitude, value.longitude, value.occurrence, value.seasonality].every(Number.isFinite);
}

function approximateDistance(aLat: number, aLon: number, bLat: number, bLon: number): number {
  return Math.hypot(
    (aLat - bLat) * 111_132,
    (aLon - bLon) * 111_320 * Math.cos(aLat * Math.PI / 180)
  );
}
