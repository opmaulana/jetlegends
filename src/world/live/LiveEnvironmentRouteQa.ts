import type { LiveEnvironmentManifestIndex } from "./LiveEnvironmentManifest";

export const PHASE_44_CERTIFICATION_ROUTE = [
  { name: "New York", latitude: 40.7128, longitude: -74.006 },
  { name: "North Atlantic", latitude: 43, longitude: -52 },
  { name: "London", latitude: 51.5072, longitude: -0.1276 },
  { name: "Mediterranean", latitude: 37, longitude: 15 },
  { name: "Dubai", latitude: 25.2048, longitude: 55.2708 },
  { name: "Mumbai", latitude: 19.076, longitude: 72.8777 },
  { name: "Singapore", latitude: 1.3521, longitude: 103.8198 },
  { name: "Tokyo", latitude: 35.6762, longitude: 139.6503 },
  { name: "North Pacific", latitude: 35, longitude: -165 }
] as const;

export interface LiveEnvironmentRouteQaResult {
  revision: string;
  route: readonly {
    name: string;
    latitude: number;
    longitude: number;
    weatherRegions: readonly string[];
    oceanRegions: readonly string[];
    weatherMode: "physical-cache" | "nwp-fallback";
    oceanMode: "regional-cache" | "climatology-fallback";
  }[];
  maximumWeatherOverlap: number;
  maximumOceanOverlap: number;
  bounded: boolean;
}

/** Deterministic, allocation-bounded debug audit; never runs in the frame loop. */
export function auditLiveEnvironmentRoute(
  index: LiveEnvironmentManifestIndex
): LiveEnvironmentRouteQaResult {
  const route = PHASE_44_CERTIFICATION_ROUTE.map((point) => {
    const weatherRegions = index
      .weatherAt(point.latitude, point.longitude)
      .map((region) => region.id);
    const oceanRegions = index.oceanAt(point.latitude, point.longitude).map((region) => region.id);
    return {
      ...point,
      weatherRegions,
      oceanRegions,
      weatherMode: weatherRegions.length ? ("physical-cache" as const) : ("nwp-fallback" as const),
      oceanMode: oceanRegions.length
        ? ("regional-cache" as const)
        : ("climatology-fallback" as const)
    };
  });
  const maximumWeatherOverlap = Math.max(0, ...route.map((point) => point.weatherRegions.length));
  const maximumOceanOverlap = Math.max(0, ...route.map((point) => point.oceanRegions.length));
  return {
    revision: index.revision,
    route,
    maximumWeatherOverlap,
    maximumOceanOverlap,
    bounded: maximumWeatherOverlap <= 3 && maximumOceanOverlap <= 3
  };
}
