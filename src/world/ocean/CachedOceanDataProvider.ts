import type { OceanAppearanceSampler, OceanReflectanceSample } from "./OceanAppearanceField";
import type { OceanPhysicsObservation, OceanPhysicsSampler } from "./OceanPhysicsField";

interface OceanCachePayload {
  latitude: number;
  longitude: number;
  validAt: string;
  appearance?: OceanReflectanceSample;
  physics?: OceanPhysicsObservation;
}

/** Deployment-owned Copernicus Marine subset/cache adapter. */
export class CachedOceanDataProvider {
  private readonly cache = new Map<string, OceanCachePayload>();
  private pending: Promise<void> | null = null;

  constructor(private readonly endpoint = import.meta.env.VITE_OCEAN_STATE_CACHE_URL?.trim() ?? "") {}

  readonly appearanceSampler: OceanAppearanceSampler = (latitude, longitude) =>
    this.cache.get(key(latitude, longitude))?.appearance ?? null;

  readonly physicsSampler: OceanPhysicsSampler = (latitude, longitude) =>
    this.cache.get(key(latitude, longitude))?.physics ?? null;

  warm(latitude: number, longitude: number): void {
    const cacheKey = key(latitude, longitude);
    if (!this.endpoint || this.cache.has(cacheKey) || this.pending) return;
    const url = new URL(this.endpoint, window.location.href);
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    this.pending = fetch(url)
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return;
        if (!response.ok) throw new Error(`Ocean state cache ${response.status}`);
        const payload = await response.json() as OceanCachePayload;
        if (!Number.isFinite(Date.parse(payload.validAt))) throw new Error("Ocean cache timestamp is invalid.");
        this.cache.set(cacheKey, payload);
      })
      .catch((error) => console.warn("Copernicus ocean cache unavailable; using climatology.", error))
      .finally(() => {
        this.pending = null;
      });
  }
}

function key(latitude: number, longitude: number): string {
  return `${latitude.toFixed(2)}:${(((longitude + 540) % 360) - 180).toFixed(2)}`;
}
