import type { FrameRateTarget } from "./AdaptiveQuality";

export const WORLD_PERF_BENCHMARK_PENDING_STORAGE_KEY =
  "jet-legends.world-perf-benchmark.pending.v1";

/**
 * The deterministic browser harness is normally development-only. A dedicated
 * production diagnostic build may opt in explicitly without exposing the
 * harness in a normal shipping build.
 */
export function isWorldPerfHarnessAvailable(): boolean {
  return import.meta.env.DEV || import.meta.env.VITE_SYSTEM_PERF === "1";
}

const STAGED_CONFIG_VERSION = 1;
const STAGED_CONFIG_MAX_AGE_MS = 5 * 60 * 1_000;

export const WORLD_PERFORMANCE_ISOLATIONS = [
  "full",
  "no-lamps",
  "no-traffic",
  "no-glow",
  "no-road-detail",
  "no-building-emission",
  "no-earth-night",
  "no-airport-lights",
  "no-buildings",
  // Overture semantic buildings only: drops the Cesium OSM Buildings tileset
  // while leaving the procedural/semantic city fully intact, so the two
  // building sources can be attributed separately.
  "no-osm-buildings",
  // Orthogonal RENDER-only suppression. The semantic streamer, building graph,
  // admission/ranking and generated-fill machinery all keep running; only the
  // draw is withheld, so these isolate visual composition cost without
  // changing how much semantic CPU work the world performs.
  "osm-render-off",
  "procedural-render-off",
  "both-render-off",
  // Non-building baseline plus per-component road visual suppression. All road
  // semantics (graph streaming, topology, ingestion) keep running; only GPU
  // submission is withheld.
  "nb0-baseline",
  "nb1-no-road-surface",
  "nb2-no-road-glow",
  "nb3-no-traffic",
  "nb4-no-road-lights",
  "nb5-no-road-visuals",
  // Causal split for the building CPU wall: `-frozen` keeps the settled
  // representations rendering but stops all lifecycle mutation; `-pipeline`
  // keeps every residency/LOD/admission decision but draws nothing.
  "building-residency-frozen",
  "massing-only-frozen",
  "building-render-off-pipeline-on",
  "roads-basic",
  "massing-only",
  "base",
  // System-ceiling diagnostics. These immutable page-lifetime arms are never
  // selected by normal production/default startup.
  "system-no-road-visuals",
  "system-no-civilization-visuals",
  "system-base-cesium",
  "system-minimal-cesium"
] as const;

export type WorldPerformanceIsolation = (typeof WORLD_PERFORMANCE_ISOLATIONS)[number];
export type WorldPerfQuality = "low" | "medium" | "high" | "ultra";

/**
 * The complete, resolved input to one deterministic world-performance run.
 *
 * Both URL launches and the DEV page bootstrap resolve to this exact shape.
 * Keeping units in the property names prevents the historical 3,000-foot vs
 * 3,000-metre ambiguity from returning.
 */
export interface WorldPerfBenchmarkConfig {
  readonly route: string;
  readonly speedKts: number;
  readonly altitudeFt: number;
  readonly routeStartKm: number;
  readonly warmupSeconds: number;
  readonly durationSeconds: number;
  readonly timeOfDay: number;
  readonly weather: string;
  readonly quality: WorldPerfQuality;
  readonly target: FrameRateTarget;
  readonly governorFrozen: boolean;
  readonly governorPressure: number | null;
  readonly camera: string;
  readonly isolationMode: WorldPerformanceIsolation;
}

export type WorldPerfBenchmarkConfigInput = Partial<WorldPerfBenchmarkConfig>;

export const DEFAULT_WORLD_PERF_BENCHMARK_CONFIG: WorldPerfBenchmarkConfig = Object.freeze({
  route: "egll-channel",
  speedKts: 750,
  altitudeFt: 3_000,
  routeStartKm: 0,
  warmupSeconds: 3,
  durationSeconds: 30,
  timeOfDay: 0,
  weather: "clear",
  quality: "ultra",
  target: "auto",
  governorFrozen: false,
  governorPressure: null,
  camera: "Chase",
  isolationMode: "full"
});

const ROUTES = ["egll-channel"] as const;
const ROUTE_MAX_START_KM: Readonly<Record<(typeof ROUTES)[number], number>> = {
  // The sampled great-circle route is ~168.827 km. Keep a small margin so an
  // accepted config always starts before Game's route-end clamp.
  "egll-channel": 168.8
};
const WEATHER = ["clear", "fair", "cloudy", "mist", "rain", "storm"] as const;
const QUALITIES = ["low", "medium", "high", "ultra"] as const;
const CAMERAS = ["Chase", "Cinematic", "Cockpit", "Orbit"] as const;
const TARGETS: readonly FrameRateTarget[] = ["auto", 60, 90, 120, 144, "unlimited"];

export class WorldPerfBenchmarkConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid WorldPerfBenchmarkConfig: ${issues.join("; ")}`);
    this.name = "WorldPerfBenchmarkConfigError";
    this.issues = Object.freeze([...issues]);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberInRange(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
  issues: string[]
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issues.push(`${name} must be a finite number`);
    return minimum;
  }
  if (value < minimum || value > maximum) {
    issues.push(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function normalizedEnum<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  issues: string[]
): T {
  if (typeof value !== "string") {
    issues.push(`${name} must be one of: ${allowed.join(", ")}`);
    return allowed[0];
  }
  const normalized = value.trim().toLowerCase();
  const match = allowed.find((candidate) => candidate.toLowerCase() === normalized);
  if (!match) {
    issues.push(`${name} must be one of: ${allowed.join(", ")}`);
    return allowed[0];
  }
  return match;
}

function normalizedTarget(value: unknown, issues: string[]): FrameRateTarget {
  const normalized =
    typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!TARGETS.includes(normalized as FrameRateTarget)) {
    issues.push("target must be auto, unlimited, 60, 90, 120, or 144");
    return "auto";
  }
  return normalized as FrameRateTarget;
}

/** Resolve defaults, normalize enum casing, and reject mislabeled run inputs. */
export function validateWorldPerfBenchmarkConfig(input: unknown): WorldPerfBenchmarkConfig {
  const provided = input === undefined ? {} : input;
  if (!isRecord(provided)) {
    throw new WorldPerfBenchmarkConfigError(["config must be an object"]);
  }

  const merged: Record<keyof WorldPerfBenchmarkConfig, unknown> = {
    ...DEFAULT_WORLD_PERF_BENCHMARK_CONFIG,
    ...provided
  };
  const issues: string[] = [];
  const route = normalizedEnum(merged.route, "route", ROUTES, issues);
  const governorFrozen =
    typeof merged.governorFrozen === "boolean"
      ? merged.governorFrozen
      : (issues.push("governorFrozen must be a boolean"), false);
  let governorPressure: number | null;
  if (merged.governorPressure === null || merged.governorPressure === undefined) {
    // A frozen governor must be pinned to a known pressure. Otherwise it would
    // freeze whatever user/persisted state happened to exist before the run.
    governorPressure = governorFrozen ? 0 : null;
  } else {
    governorPressure = numberInRange(merged.governorPressure, "governorPressure", 0, 1, issues);
  }

  const config: WorldPerfBenchmarkConfig = {
    route,
    speedKts: numberInRange(merged.speedKts, "speedKts", 0, 1_555, issues),
    altitudeFt: numberInRange(merged.altitudeFt, "altitudeFt", 500, 65_600, issues),
    routeStartKm: numberInRange(
      merged.routeStartKm,
      "routeStartKm",
      0,
      ROUTE_MAX_START_KM[route],
      issues
    ),
    warmupSeconds: numberInRange(merged.warmupSeconds, "warmupSeconds", 0, 300, issues),
    durationSeconds: numberInRange(merged.durationSeconds, "durationSeconds", 0.25, 3_600, issues),
    timeOfDay: numberInRange(merged.timeOfDay, "timeOfDay", 0, 0.999_999, issues),
    weather: normalizedEnum(merged.weather, "weather", WEATHER, issues),
    quality: normalizedEnum(merged.quality, "quality", QUALITIES, issues),
    target: normalizedTarget(merged.target, issues),
    governorFrozen,
    governorPressure,
    camera: normalizedEnum(merged.camera, "camera", CAMERAS, issues),
    isolationMode: normalizedEnum(
      merged.isolationMode,
      "isolationMode",
      WORLD_PERFORMANCE_ISOLATIONS,
      issues
    )
  };

  if (issues.length > 0) throw new WorldPerfBenchmarkConfigError(issues);
  return Object.freeze(config);
}

function firstParameter(params: URLSearchParams, ...names: string[]): string | null {
  for (const name of names) {
    if (params.has(name)) return params.get(name);
  }
  return null;
}

function putNumber(
  input: Record<string, unknown>,
  key: keyof WorldPerfBenchmarkConfig,
  value: string | null
): void {
  if (value !== null) input[key] = Number(value);
}

function putBoolean(
  input: Record<string, unknown>,
  key: keyof WorldPerfBenchmarkConfig,
  value: string | null
): void {
  if (value === null) return;
  const normalized = value.trim().toLowerCase();
  input[key] =
    normalized === "1" || normalized === "true"
      ? true
      : normalized === "0" || normalized === "false"
        ? false
        : value;
}

/**
 * Resolve the human query-string entry point through the same validator used
 * by the programmatic bootstrap. A query is active only when `benchmark` is
 * present, so unrelated visual-QA URLs do not accidentally start a flight.
 */
export function resolveWorldPerfBenchmarkConfigFromUrl(
  search = typeof window === "undefined" ? "" : window.location.search
): WorldPerfBenchmarkConfig | null {
  const params = new URLSearchParams(search);
  if (!params.has("benchmark")) return null;

  const input: Record<string, unknown> = {};
  const route = firstParameter(params, "perfRoute", "route");
  if (route !== null) input.route = route;
  putNumber(input, "speedKts", firstParameter(params, "perfSpeedKts", "speedKts"));

  const altitudeFeet = firstParameter(params, "perfAltitudeFt", "altitudeFt");
  if (altitudeFeet !== null) {
    input.altitudeFt = Number(altitudeFeet);
  } else {
    const legacyAltitudeMeters = firstParameter(params, "altitude");
    if (legacyAltitudeMeters !== null) input.altitudeFt = Number(legacyAltitudeMeters) / 0.3048;
  }

  putNumber(input, "routeStartKm", firstParameter(params, "perfRouteStartKm", "routeStartKm"));
  putNumber(input, "warmupSeconds", firstParameter(params, "perfWarmup", "warmupSeconds"));
  putNumber(input, "durationSeconds", firstParameter(params, "perfDuration", "durationSeconds"));
  putNumber(input, "timeOfDay", firstParameter(params, "time", "timeOfDay"));
  putNumber(input, "governorPressure", firstParameter(params, "govPressure", "governorPressure"));
  putBoolean(input, "governorFrozen", firstParameter(params, "govFreeze", "governorFrozen"));
  if (!("governorFrozen" in input) && params.get("govOff") === "1") {
    // Legacy `govOff=1` pinned pressure at zero. The explicit config represents
    // that deterministic state as a frozen governor at pressure zero.
    input.governorFrozen = true;
    if (!("governorPressure" in input)) input.governorPressure = 0;
  }

  const weather = firstParameter(params, "weather");
  if (weather !== null) input.weather = weather;
  const quality = firstParameter(params, "quality");
  if (quality !== null) input.quality = quality;
  const target = firstParameter(params, "perfTarget", "target");
  if (target !== null) input.target = target;
  const camera = firstParameter(params, "camera");
  if (camera !== null) input.camera = camera;
  const isolationMode = firstParameter(
    params,
    "worldPerfIsolation",
    "isolationMode",
    "roadIsolation"
  );
  if (isolationMode !== null) input.isolationMode = isolationMode;

  return validateWorldPerfBenchmarkConfig(input);
}

interface StagedWorldPerfBenchmarkConfig {
  readonly version: typeof STAGED_CONFIG_VERSION;
  readonly stagedAtEpochMs: number;
  readonly config: WorldPerfBenchmarkConfig;
}

function sessionStorageIfAvailable(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function consumeStagedWorldPerfBenchmarkConfig(
  storage: Storage | null,
  nowEpochMs: number
): WorldPerfBenchmarkConfig | null {
  if (!storage) return null;
  let serialized: string | null = null;
  try {
    serialized = storage.getItem(WORLD_PERF_BENCHMARK_PENDING_STORAGE_KEY);
    if (serialized !== null) storage.removeItem(WORLD_PERF_BENCHMARK_PENDING_STORAGE_KEY);
  } catch {
    return null;
  }
  if (serialized === null) return null;

  try {
    const staged = JSON.parse(serialized) as Partial<StagedWorldPerfBenchmarkConfig>;
    if (
      staged.version !== STAGED_CONFIG_VERSION ||
      typeof staged.stagedAtEpochMs !== "number" ||
      nowEpochMs - staged.stagedAtEpochMs < 0 ||
      nowEpochMs - staged.stagedAtEpochMs > STAGED_CONFIG_MAX_AGE_MS
    ) {
      return null;
    }
    return validateWorldPerfBenchmarkConfig(staged.config);
  } catch (error) {
    if (import.meta.env.DEV) console.warn("Ignoring invalid staged world benchmark config", error);
    return null;
  }
}

let resolvedBootConfig: WorldPerfBenchmarkConfig | null | undefined;

/**
 * Read the immutable config for this page lifetime.
 *
 * A freshly staged config wins exactly once, including when the current URL
 * still names an older manual benchmark. It is removed before validation, and
 * a stale/corrupt value falls through to the explicit URL.
 */
export function readResolvedWorldPerfBenchmarkConfig(): WorldPerfBenchmarkConfig | null {
  if (!isWorldPerfHarnessAvailable()) return null;
  if (resolvedBootConfig !== undefined) return resolvedBootConfig;
  const staged = consumeStagedWorldPerfBenchmarkConfig(sessionStorageIfAvailable(), Date.now());
  resolvedBootConfig = staged ?? resolveWorldPerfBenchmarkConfigFromUrl();
  return resolvedBootConfig;
}

/** Validate and queue one config for the next same-origin page boot. */
export function stageWorldPerfBenchmarkConfig(input: unknown): WorldPerfBenchmarkConfig {
  if (!isWorldPerfHarnessAvailable()) {
    throw new Error("World performance benchmark bootstrap is unavailable in this build");
  }
  const config = validateWorldPerfBenchmarkConfig(input);
  const storage = sessionStorageIfAvailable();
  if (!storage) throw new Error("sessionStorage is unavailable; cannot stage benchmark config");
  const staged: StagedWorldPerfBenchmarkConfig = {
    version: STAGED_CONFIG_VERSION,
    stagedAtEpochMs: Date.now(),
    config
  };
  storage.setItem(WORLD_PERF_BENCHMARK_PENDING_STORAGE_KEY, JSON.stringify(staged));
  return config;
}

export function isWorldPerfBenchmarkActiveAtBoot(): boolean {
  return readResolvedWorldPerfBenchmarkConfig() !== null;
}

/** Immutable isolation selected before any Cesium/semantic renderer is built. */
export function getWorldPerfIsolationAtBoot(): WorldPerformanceIsolation {
  if (!isWorldPerfHarnessAvailable()) return "full";
  const config = readResolvedWorldPerfBenchmarkConfig();
  if (config) return config.isolationMode;

  // Preserve standalone renderer diagnostics that pre-date the benchmark API.
  const params = typeof window === "undefined" ? null : new URLSearchParams(window.location.search);
  const requested = params
    ? firstParameter(params, "worldPerfIsolation", "isolationMode", "roadIsolation")
    : null;
  return WORLD_PERFORMANCE_ISOLATIONS.includes(requested as WorldPerformanceIsolation)
    ? (requested as WorldPerformanceIsolation)
    : "full";
}
