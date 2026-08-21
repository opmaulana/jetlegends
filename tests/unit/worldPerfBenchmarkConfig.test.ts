import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WORLD_PERF_BENCHMARK_CONFIG,
  WorldPerfBenchmarkConfigError,
  resolveWorldPerfBenchmarkConfigFromUrl,
  validateWorldPerfBenchmarkConfig
} from "../../src/game/WorldPerfBenchmarkConfig";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WorldPerfBenchmarkConfig", () => {
  it("resolves every field and permits a stationary resident-cost run", () => {
    const config = validateWorldPerfBenchmarkConfig({
      speedKts: 0,
      governorFrozen: true
    });

    expect(config).toEqual({
      ...DEFAULT_WORLD_PERF_BENCHMARK_CONFIG,
      speedKts: 0,
      governorFrozen: true,
      governorPressure: 0
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("normalizes enum casing and accepts the supported numeric targets", () => {
    const config = validateWorldPerfBenchmarkConfig({
      route: "EGLL-CHANNEL",
      weather: "CLEAR",
      quality: "Ultra",
      camera: "cockpit",
      isolationMode: "NO-TRAFFIC",
      target: 120,
      governorPressure: 0.35
    });

    expect(config).toMatchObject({
      route: "egll-channel",
      weather: "clear",
      quality: "ultra",
      camera: "Cockpit",
      isolationMode: "no-traffic",
      target: 120,
      governorPressure: 0.35
    });
  });

  it("rejects non-finite, out-of-range, and unknown values before a run", () => {
    expect(() =>
      validateWorldPerfBenchmarkConfig({
        speedKts: Number.NaN,
        altitudeFt: 100,
        routeStartKm: 169,
        timeOfDay: 1,
        quality: "cinema",
        isolationMode: "disable-everything"
      })
    ).toThrow(WorldPerfBenchmarkConfigError);
  });

  it("maps legacy and current URL aliases through the shared validator", () => {
    const config = resolveWorldPerfBenchmarkConfigFromUrl(
      "?benchmark=smoke&perfRoute=egll-channel&perfSpeedKts=750&altitude=914.4" +
        "&perfRouteStartKm=12&perfWarmup=1&perfDuration=4&time=0&weather=clear" +
        "&quality=ultra&perfTarget=unlimited&govFreeze=1&camera=chase" +
        "&worldPerfIsolation=full"
    );

    expect(config).toMatchObject({
      route: "egll-channel",
      speedKts: 750,
      altitudeFt: 3_000,
      routeStartKm: 12,
      warmupSeconds: 1,
      durationSeconds: 4,
      timeOfDay: 0,
      weather: "clear",
      quality: "ultra",
      target: "unlimited",
      governorFrozen: true,
      governorPressure: 0,
      camera: "Chase",
      isolationMode: "full"
    });
    expect(resolveWorldPerfBenchmarkConfigFromUrl("?capture=1")).toBeNull();
  });

  it("gives a fresh staged config one-shot precedence over an old benchmark URL", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("window", {
      location: { search: "?benchmark=old&perfSpeedKts=250" },
      sessionStorage: storage
    });

    const initialModule = await import("../../src/game/WorldPerfBenchmarkConfig");
    initialModule.stageWorldPerfBenchmarkConfig({ speedKts: 750, governorFrozen: true });

    vi.resetModules();
    const reloadedModule = await import("../../src/game/WorldPerfBenchmarkConfig");
    expect(reloadedModule.readResolvedWorldPerfBenchmarkConfig()).toMatchObject({
      speedKts: 750,
      governorFrozen: true,
      governorPressure: 0
    });
    expect(storage.length).toBe(0);

    vi.resetModules();
    const nextReloadModule = await import("../../src/game/WorldPerfBenchmarkConfig");
    expect(nextReloadModule.readResolvedWorldPerfBenchmarkConfig()).toMatchObject({
      speedKts: 250
    });
  });
});
