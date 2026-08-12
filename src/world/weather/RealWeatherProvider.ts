import * as THREE from "three";
import type { WeatherSample } from "./WeatherTypes";

const OPEN_METEO_URL = import.meta.env.VITE_OPEN_METEO_URL
  || "https://api.open-meteo.com/v1/forecast";
const CACHE_PREFIX = "jet-legends-real-weather:";
const CACHE_TTL_MS = 15 * 60 * 1000;

export interface RealWeatherObservation extends WeatherSample {
  label: string;
  observedAt: string;
  latitude: number;
  longitude: number;
  receivedAt: string;
  source: "open-meteo";
  horizontalResolutionMeters: number;
  confidence: number;
}

interface OpenMeteoResponse {
  latitude: number;
  longitude: number;
  current?: Record<string, number | string>;
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function fraction(value: unknown, fallback = 0): number {
  return THREE.MathUtils.clamp(finite(value, fallback) / 100, 0, 1);
}

function weatherLabel(code: number, cloudiness: number): string {
  if (code >= 95) return "Live · Thunderstorm";
  if (code >= 80) return "Live · Rain showers";
  if (code >= 71) return "Live · Snow";
  if (code >= 51) return "Live · Rain";
  if (code >= 45) return "Live · Fog";
  if (cloudiness >= 0.82) return "Live · Overcast";
  if (cloudiness >= 0.55) return "Live · Broken cloud";
  if (cloudiness >= 0.2) return "Live · Scattered cloud";
  return "Live · Clear";
}

/**
 * Approximate the lifting-condensation level from the observed temperature /
 * dew-point spread. The standard near-surface rule is about 125 m per °C;
 * fog observations override it because their cloud base is the surface.
 */
export function estimatedCloudBaseAGL(
  temperatureC: number,
  dewPointC: number,
  foggy: boolean
): number {
  if (foggy) return 80;
  return THREE.MathUtils.clamp((temperatureC - dewPointC) * 125, 120, 3_200);
}

/**
 * Relative humidity from temperature and dew point, 0..1.
 *
 * The Magnus–Tetens approximation, which is accurate to a fraction of a
 * percent across every temperature aviation weather actually reports. Used as
 * the fallback when the model does not return humidity directly, since
 * temperature and dew point are already fetched for the cloud base.
 */
export function relativeHumidity(temperatureC: number, dewPointC: number): number {
  const magnus = (t: number) => Math.exp((17.625 * t) / (243.04 + t));
  return THREE.MathUtils.clamp(magnus(dewPointC) / magnus(temperatureC), 0, 1);
}

/** Convert Open-Meteo's current model fields into the simulator's atmosphere. */
export function weatherObservationFromOpenMeteo(
  response: OpenMeteoResponse
): RealWeatherObservation {
  const current = response.current ?? {};
  const weatherCode = Math.round(finite(current.weather_code));
  const cloudiness = fraction(current.cloud_cover);
  const precipitation = finite(current.precipitation);
  const visibility = Math.max(100, finite(current.visibility, 24_000));
  const cape = Math.max(0, finite(current.cape));
  const windSpeed = Math.max(0, finite(current.wind_speed_10m));
  const windGust = Math.max(windSpeed, finite(current.wind_gusts_10m, windSpeed));
  const rainy = weatherCode >= 51;
  const convective = weatherCode >= 95 || (cape > 1_000 && rainy && cloudiness > 0.7);
  const foggy = weatherCode === 45 || weatherCode === 48 || visibility < 3_000;
  const temperature = finite(current.temperature_2m, 15);
  const dewPoint = finite(current.dew_point_2m, temperature - 12);

  return {
    label: weatherLabel(weatherCode, cloudiness),
    observedAt: String(current.time ?? new Date().toISOString()),
    latitude: response.latitude,
    longitude: response.longitude,
    receivedAt: new Date().toISOString(),
    source: "open-meteo",
    horizontalResolutionMeters: 11_000,
    confidence: 0.78,
    cloudiness,
    lowCloudiness: fraction(current.cloud_cover_low, cloudiness * 100),
    midCloudiness: fraction(current.cloud_cover_mid, cloudiness * 45),
    highCloudiness: fraction(current.cloud_cover_high, cloudiness * 30),
    cloudBaseAGL: estimatedCloudBaseAGL(temperature, dewPoint, foggy),
    // Prefer the model's own humidity; fall back to the dew-point spread,
    // which is the same physics and is already on hand.
    humidity: current.relative_humidity_2m === undefined
      ? relativeHumidity(temperature, dewPoint)
      : fraction(current.relative_humidity_2m),
    rainIntensity: THREE.MathUtils.clamp(
      precipitation / 7 + (rainy ? 0.18 : 0),
      0,
      1
    ),
    fogDensity: foggy
      ? THREE.MathUtils.lerp(0.00012, 0.00048, 1 - THREE.MathUtils.clamp(visibility / 3_000, 0, 1))
      : THREE.MathUtils.lerp(0, 0.00008, cloudiness),
    turbidity: THREE.MathUtils.clamp(2.4 + cloudiness * 5.5 + (foggy ? 3 : 0), 2, 12),
    windSpeed,
    // Open-Meteo returns meteorological degrees. Preserve that exact heading
    // for the HUD and convert only to radians for the simulation.
    windDirection: THREE.MathUtils.degToRad(finite(current.wind_direction_10m)),
    windGust,
    lightning: convective ? THREE.MathUtils.clamp(0.45 + cape / 4_000, 0, 1) : 0,
    turbulence: THREE.MathUtils.clamp(
      (windGust - windSpeed) / 22 + cape / 5_000,
      0.03,
      0.9
    ),
    weatherCode
  };
}

function cacheKey(latitude: number, longitude: number): string {
  return `${CACHE_PREFIX}${latitude.toFixed(1)},${longitude.toFixed(1)}`;
}

function readCache(latitude: number, longitude: number): RealWeatherObservation | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(cacheKey(latitude, longitude));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt: number; observation: RealWeatherObservation };
    return Date.now() - parsed.savedAt <= CACHE_TTL_MS ? parsed.observation : null;
  } catch {
    return null;
  }
}

function writeCache(observation: RealWeatherObservation): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      cacheKey(observation.latitude, observation.longitude),
      JSON.stringify({ savedAt: Date.now(), observation })
    );
  } catch {
    // Storage can be unavailable in private browsing; weather still works.
  }
}

/** Keyless, rate-conscious current weather with a short local cache. */
export class RealWeatherProvider {
  private pending: Promise<RealWeatherObservation | null> | null = null;

  load(latitude: number, longitude: number): Promise<RealWeatherObservation | null> {
    const cached = readCache(latitude, longitude);
    if (cached) return Promise.resolve(cached);
    if (this.pending) return this.pending;

    const query = new URLSearchParams({
      latitude: latitude.toFixed(4),
      longitude: longitude.toFixed(4),
      current: [
        "precipitation",
        "weather_code",
        "cloud_cover",
        "cloud_cover_low",
        "cloud_cover_mid",
        "cloud_cover_high",
        "temperature_2m",
        "dew_point_2m",
        "relative_humidity_2m",
        "visibility",
        "cape",
        "wind_speed_10m",
        "wind_direction_10m",
        "wind_gusts_10m"
      ].join(","),
      wind_speed_unit: "ms",
      forecast_days: "1"
    });
    const apiKey = import.meta.env.VITE_OPEN_METEO_API_KEY?.trim();
    if (apiKey) query.set("apikey", apiKey);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    this.pending = fetch(`${OPEN_METEO_URL}?${query}`, { signal: controller.signal })
      .then(async (result) => {
        if (!result.ok) throw new Error(`Open-Meteo ${result.status}`);
        const observation = weatherObservationFromOpenMeteo(
          await result.json() as OpenMeteoResponse
        );
        writeCache(observation);
        return observation;
      })
      .catch((error) => {
        console.warn("Real-time weather unavailable; retaining the last stable conditions.", error);
        return null;
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.pending = null;
      });
    return this.pending;
  }
}
