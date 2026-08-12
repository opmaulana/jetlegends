import type { WeatherObservation } from "./WeatherObservationField";

export interface NwpLevelSample {
  altitudeMeters: number;
  pressurePascals: number;
  temperatureKelvin: number;
  relativeHumidity: number;
  windEastMetersPerSecond: number;
  windNorthMetersPerSecond: number;
  verticalVelocityMetersPerSecond: number;
}

export interface NwpColumn {
  latitude: number;
  longitude: number;
  validAt: string;
  modelRunAt: string;
  source: "gfs" | "ecmwf";
  levels: readonly NwpLevelSample[];
  surface: WeatherObservation;
}

export interface NwpProvider {
  readonly id: string;
  loadColumn(latitude: number, longitude: number, signal?: AbortSignal): Promise<NwpColumn | null>;
}

/**
 * Browser adapter for a deployment-owned GFS/ECMWF subset cache. Raw GRIB is
 * deliberately not downloaded or decoded on the render thread.
 */
export class CachedNwpProvider implements NwpProvider {
  constructor(readonly id: string, private readonly endpoint: string) {}

  async loadColumn(latitude: number, longitude: number, signal?: AbortSignal): Promise<NwpColumn | null> {
    if (!this.endpoint) return null;
    const url = new URL(this.endpoint, window.location.href);
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    const response = await fetch(url, { signal });
    if (response.status === 404 || response.status === 204) return null;
    if (!response.ok) throw new Error(`${this.id} NWP cache ${response.status}`);
    const column = await response.json() as NwpColumn;
    validateColumn(column);
    return column;
  }
}

export function configuredNwpProvider(): NwpProvider | null {
  const ecmwf = import.meta.env.VITE_ECMWF_NWP_CACHE_URL?.trim();
  if (ecmwf) return new CachedNwpProvider("ecmwf-cache", ecmwf);
  const gfs = import.meta.env.VITE_GFS_NWP_CACHE_URL?.trim();
  return gfs ? new CachedNwpProvider("gfs-cache", gfs) : null;
}

function validateColumn(column: NwpColumn): void {
  if (!Array.isArray(column.levels) || !column.levels.length) {
    throw new Error("NWP column has no atmospheric levels.");
  }
  if (!Number.isFinite(Date.parse(column.validAt)) || !Number.isFinite(Date.parse(column.modelRunAt))) {
    throw new Error("NWP column timestamps are invalid.");
  }
  for (const level of column.levels) {
    if (!Object.values(level).every(Number.isFinite)) throw new Error("NWP column contains non-finite data.");
  }
}
