import type { UrbanConfig, UrbanMode } from "./UrbanTypes";

type UrbanEnvironment = Record<string, string | boolean | undefined>;

const MODES = new Set<UrbanMode>(["legacy", "compiled-basic", "archetypes", "full"]);

function booleanValue(value: string | boolean | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return !["false", "0", "off", "no"].includes(value.trim().toLowerCase());
}

/** Product-facing urban gates. Benchmark/debug isolation arms are intentionally separate. */
export function readUrbanConfig(environment: UrbanEnvironment = import.meta.env): UrbanConfig {
  const requested = String(environment.VITE_URBAN_MODE ?? "legacy").trim() as UrbanMode;
  const mode = MODES.has(requested) ? requested : "legacy";
  const defaults = {
    enabled: mode !== "legacy",
    useCompiledTiles: mode !== "legacy",
    useArchetypes: mode === "archetypes" || mode === "full",
    useExactFootprints: mode === "archetypes" || mode === "full",
    useRooftopDetails: mode === "full",
    useNightFacades: mode === "full",
    useSigns: mode === "full",
    useLandmarks: mode !== "legacy",
    useRegionalProfiles: mode === "archetypes" || mode === "full"
  };
  // Mode is the authoritative upward gate. Individual switches below can turn
  // layers off for isolation, but cannot reinterpret legacy data as compiled.
  if (mode === "legacy") {
    return {
      mode,
      enabled: false,
      useCompiledTiles: false,
      useArchetypes: false,
      useExactFootprints: false,
      useRooftopDetails: false,
      useNightFacades: false,
      useSigns: false,
      useLandmarks: false,
      useRegionalProfiles: false
    };
  }
  const config: UrbanConfig = {
    mode,
    enabled: booleanValue(environment.VITE_URBAN_ENABLED, defaults.enabled),
    useCompiledTiles: booleanValue(
      environment.VITE_URBAN_USE_COMPILED_TILES,
      defaults.useCompiledTiles
    ),
    useArchetypes: booleanValue(environment.VITE_URBAN_USE_ARCHETYPES, defaults.useArchetypes),
    useExactFootprints: booleanValue(
      environment.VITE_URBAN_USE_EXACT_FOOTPRINTS,
      defaults.useExactFootprints
    ),
    useRooftopDetails: booleanValue(
      environment.VITE_URBAN_USE_ROOFTOP_DETAILS,
      defaults.useRooftopDetails
    ),
    useNightFacades: booleanValue(
      environment.VITE_URBAN_USE_NIGHT_FACADES,
      defaults.useNightFacades
    ),
    useSigns: booleanValue(environment.VITE_URBAN_USE_SIGNS, defaults.useSigns),
    useLandmarks: booleanValue(environment.VITE_URBAN_USE_LANDMARKS, defaults.useLandmarks),
    useRegionalProfiles: booleanValue(
      environment.VITE_URBAN_USE_REGIONAL_PROFILES,
      defaults.useRegionalProfiles
    )
  };
  // Generic silhouette replacement is never permitted without landmark protection.
  if (config.useArchetypes) config.useLandmarks = true;
  if (!config.enabled) {
    return {
      mode,
      enabled: false,
      useCompiledTiles: false,
      useArchetypes: false,
      useExactFootprints: false,
      useRooftopDetails: false,
      useNightFacades: false,
      useSigns: false,
      useLandmarks: false,
      useRegionalProfiles: false
    };
  }
  return config;
}
