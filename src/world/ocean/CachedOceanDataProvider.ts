import type { OceanAppearanceSampler, OceanReflectanceSample } from "./OceanAppearanceField";
import type { OceanPhysicsObservation, OceanPhysicsSampler } from "./OceanPhysicsField";

interface OceanCachePayload {
  latitude: number;
  longitude: number;
  validAt: string;
  appearance?: OceanReflectanceSample;
  physics?: OceanPhysicsObservation;
  product?: string;
}

interface CachedOceanPayload extends OceanCachePayload {
  receivedAtMilliseconds: number;
}

/** Deployment-owned Copernicus Marine subset/cache adapter. */
export class CachedOceanDataProvider {
  private readonly cache = new Map<string, CachedOceanPayload>();
  private readonly pending = new Map<string, Promise<void>>();
  private requests = 0;
  private cacheHits = 0;
  private failures = 0;

  constructor(
    private readonly endpoint = import.meta.env.VITE_OCEAN_STATE_CACHE_URL?.trim() ?? "",
    private readonly ttlMilliseconds = 6 * 60 * 60 * 1_000,
    private readonly maximumCells = 512
  ) {}

  readonly appearanceSampler: OceanAppearanceSampler = (latitude, longitude) =>
    this.cache.get(key(latitude, longitude))?.appearance ?? null;

  readonly physicsSampler: OceanPhysicsSampler = (latitude, longitude) =>
    this.cache.get(key(latitude, longitude))?.physics ?? null;

  warm(latitude: number, longitude: number): void {
    const cacheKey = key(latitude, longitude);
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.receivedAtMilliseconds <= this.ttlMilliseconds) {
      this.cacheHits += 1;
      return;
    }
    if (!this.endpoint || this.pending.has(cacheKey)) return;
    this.requests += 1;
    const url = new URL(this.endpoint, window.location.href);
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    const request = fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return;
        if (!response.ok) throw new Error(`Ocean state cache ${response.status}`);
        const payload = (await response.json()) as OceanCachePayload;
        if (!Number.isFinite(Date.parse(payload.validAt)))
          throw new Error("Ocean cache timestamp is invalid.");
        this.cache.set(cacheKey, { ...payload, receivedAtMilliseconds: Date.now() });
        while (this.cache.size > this.maximumCells)
          this.cache.delete(this.cache.keys().next().value!);
      })
      .catch((error) => {
        this.failures += 1;
        console.warn(
          "Copernicus ocean cache unavailable; retaining stale-valid/climatology state.",
          error
        );
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.pending.delete(cacheKey);
      });
    this.pending.set(cacheKey, request);
  }

  get telemetry() {
    return {
      configured: Boolean(this.endpoint),
      requests: this.requests,
      cacheHits: this.cacheHits,
      pending: this.pending.size,
      failed: this.failures,
      cachedCells: this.cache.size,
      source: this.endpoint ? "copernicus-marine-cache" : "climatology-fallback"
    } as const;
  }
}

function key(latitude: number, longitude: number): string {
  return `${latitude.toFixed(2)}:${(((longitude + 540) % 360) - 180).toFixed(2)}`;
}
