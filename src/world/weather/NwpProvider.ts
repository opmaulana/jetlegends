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
  modelRunAt?: string;
  source: "gfs" | "ecmwf";
  levels: readonly NwpLevelSample[];
  surface: WeatherObservation;
}

interface OpenMeteoGfsResponse {
  latitude: number;
  longitude: number;
  current?: Record<string, number | string>;
  hourly?: Record<string, readonly (number | string | null)[]>;
}

const GFS_PRESSURE_LEVELS = [1000, 925, 850, 700, 500, 300, 200] as const;

export interface NwpProvider {
  readonly id: string;
  loadColumn(latitude: number, longitude: number, signal?: AbortSignal): Promise<NwpColumn | null>;
}

/**
 * Browser adapter for a deployment-owned GFS/ECMWF subset cache. Raw GRIB is
 * deliberately not downloaded or decoded on the render thread.
 */
export class CachedNwpProvider implements NwpProvider {
  constructor(
    readonly id: string,
    private readonly endpoint: string
  ) {}

  async loadColumn(
    latitude: number,
    longitude: number,
    signal?: AbortSignal
  ): Promise<NwpColumn | null> {
    if (!this.endpoint) return null;
    const url = new URL(this.endpoint, window.location.href);
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    const response = await fetch(url, { signal });
    if (response.status === 404 || response.status === 204) return null;
    if (!response.ok) throw new Error(`${this.id} NWP cache ${response.status}`);
    const column = (await response.json()) as NwpColumn;
    validateColumn(column);
    return column;
  }
}

/** Compact, keyless GFS pressure columns; Open-Meteo brokers the NOAA model fields. */
export class OpenMeteoGfsProvider implements NwpProvider {
  readonly id = "open-meteo-gfs";
  private readonly cache = new Map<string, { loadedAt: number; column: NwpColumn }>();
  private readonly pending = new Map<string, Promise<NwpColumn | null>>();

  constructor(
    private readonly endpoint = "https://api.open-meteo.com/v1/gfs",
    private readonly ttlMilliseconds = 15 * 60 * 1_000
  ) {}

  loadColumn(latitude: number, longitude: number, signal?: AbortSignal): Promise<NwpColumn | null> {
    const key = `${latitude.toFixed(2)}:${longitude.toFixed(2)}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.loadedAt <= this.ttlMilliseconds) {
      return Promise.resolve(cached.column);
    }
    const existing = this.pending.get(key);
    if (existing) return existing;
    const pressureVariables = GFS_PRESSURE_LEVELS.flatMap((level) => [
      `temperature_${level}hPa`,
      `relative_humidity_${level}hPa`,
      `wind_speed_${level}hPa`,
      `wind_direction_${level}hPa`,
      `vertical_velocity_${level}hPa`,
      `geopotential_height_${level}hPa`
    ]);
    const url = new URL(this.endpoint);
    url.search = new URLSearchParams({
      latitude: latitude.toFixed(4),
      longitude: longitude.toFixed(4),
      models: "gfs_seamless",
      forecast_hours: "1",
      wind_speed_unit: "ms",
      hourly: pressureVariables.join(","),
      current: [
        "temperature_2m",
        "relative_humidity_2m",
        "precipitation",
        "cloud_cover",
        "cloud_cover_low",
        "cloud_cover_mid",
        "cloud_cover_high",
        "wind_speed_10m",
        "wind_direction_10m",
        "wind_gusts_10m"
      ].join(",")
    }).toString();
    const request = fetch(url, { signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Open-Meteo GFS ${response.status}`);
        const column = nwpColumnFromOpenMeteoGfs((await response.json()) as OpenMeteoGfsResponse);
        this.cache.set(key, { loadedAt: Date.now(), column });
        while (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!);
        return column;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, request);
    return request;
  }
}

export function configuredNwpProvider(): NwpProvider | null {
  const ecmwf = import.meta.env.VITE_ECMWF_NWP_CACHE_URL?.trim();
  if (ecmwf) return new CachedNwpProvider("ecmwf-cache", ecmwf);
  const gfs = import.meta.env.VITE_GFS_NWP_CACHE_URL?.trim();
  return gfs ? new CachedNwpProvider("gfs-cache", gfs) : new OpenMeteoGfsProvider();
}

export function nwpColumnFromOpenMeteoGfs(response: OpenMeteoGfsResponse): NwpColumn {
  const hourly = response.hourly ?? {};
  const current = response.current ?? {};
  const first = (name: string) => Number(hourly[name]?.[0]);
  const finite = (value: unknown, fallback = 0) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const levels = GFS_PRESSURE_LEVELS.map((pressureHectopascals) => {
    const direction = (first(`wind_direction_${pressureHectopascals}hPa`) * Math.PI) / 180;
    const speed = first(`wind_speed_${pressureHectopascals}hPa`);
    return {
      altitudeMeters: first(`geopotential_height_${pressureHectopascals}hPa`),
      pressurePascals: pressureHectopascals * 100,
      temperatureKelvin: first(`temperature_${pressureHectopascals}hPa`) + 273.15,
      relativeHumidity: first(`relative_humidity_${pressureHectopascals}hPa`) / 100,
      // Meteorological direction is where wind comes from.
      windEastMetersPerSecond: -Math.sin(direction) * speed,
      windNorthMetersPerSecond: -Math.cos(direction) * speed,
      verticalVelocityMetersPerSecond: first(`vertical_velocity_${pressureHectopascals}hPa`)
    };
  }).filter((level) => Object.values(level).every(Number.isFinite));
  const validAt = String(hourly.time?.[0] ?? current.time ?? "");
  const windSpeed = finite(current.wind_speed_10m);
  const windDirection = (finite(current.wind_direction_10m) * Math.PI) / 180;
  const cloudiness = finite(current.cloud_cover) / 100;
  const precipitation = finite(current.precipitation);
  const observedAt = String(current.time ?? validAt);
  const column: NwpColumn = {
    latitude: response.latitude,
    longitude: response.longitude,
    validAt,
    source: "gfs",
    levels,
    surface: {
      latitude: response.latitude,
      longitude: response.longitude,
      observedAt,
      receivedAt: new Date().toISOString(),
      source: "gfs",
      horizontalResolutionMeters: 11_000,
      confidence: 0.84,
      cloudiness,
      lowCloudiness: finite(current.cloud_cover_low) / 100,
      midCloudiness: finite(current.cloud_cover_mid) / 100,
      highCloudiness: finite(current.cloud_cover_high) / 100,
      rainIntensity: Math.max(0, Math.min(1, precipitation / 7)),
      fogDensity: 0,
      turbidity: 2.4 + cloudiness * 5,
      windSpeed,
      windDirection,
      windGust: finite(current.wind_gusts_10m, windSpeed),
      humidity: finite(current.relative_humidity_2m, 55) / 100,
      lightning: 0,
      turbulence: Math.max(
        0.03,
        Math.min(1, (finite(current.wind_gusts_10m, windSpeed) - windSpeed) / 22)
      )
    }
  };
  validateColumn(column);
  return column;
}

function validateColumn(column: NwpColumn): void {
  if (!Array.isArray(column.levels) || !column.levels.length) {
    throw new Error("NWP column has no atmospheric levels.");
  }
  if (
    !Number.isFinite(Date.parse(column.validAt)) ||
    (column.modelRunAt != null && !Number.isFinite(Date.parse(column.modelRunAt)))
  ) {
    throw new Error("NWP column timestamps are invalid.");
  }
  for (const level of column.levels) {
    if (!Object.values(level).every(Number.isFinite))
      throw new Error("NWP column contains non-finite data.");
  }
}
