import type { CloudObservation, CloudObservationGrid } from "./CloudObservationField";

export type CachedCloudObservation = CloudObservation | CloudObservationGrid;

/** Browser adapter for a server/offline-derived satellite cloud analysis cache. */
export class CachedCloudObservationProvider {
  private pending: Promise<CachedCloudObservation | null> | null = null;
  private cached: CachedCloudObservation | null = null;
  private lastAttempt = 0;

  constructor(
    private readonly endpoint = import.meta.env.VITE_CLOUD_OBSERVATION_CACHE_URL?.trim() ||
      "/world/live/goes19/latest.json"
  ) {}

  load(latitude: number, longitude: number): Promise<CachedCloudObservation | null> {
    if (!this.endpoint) return Promise.resolve(null);
    if (this.pending) return this.pending;
    // The regular grid covers a continent and is several MiB. Keep it resident
    // instead of downloading it on every five-minute weather refresh.
    if (this.cached && performance.now() - this.lastAttempt < 10 * 60_000) {
      return Promise.resolve(this.cached);
    }
    const url = new URL(this.endpoint, window.location.href);
    // A cell endpoint may use these. Static grid caches simply ignore them.
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    this.lastAttempt = performance.now();
    this.pending = fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return this.cached;
        if (!response.ok) throw new Error(`Cloud observation cache ${response.status}`);
        const document = (await response.json()) as CachedCloudObservation;
        validate(document);
        this.cached = document;
        return document;
      })
      .catch((error) => {
        console.warn(
          "Satellite cloud analysis unavailable; retaining last valid cloud state.",
          error
        );
        return this.cached;
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.pending = null;
      });
    return this.pending;
  }
}

function validate(document: CachedCloudObservation): void {
  if (!Number.isFinite(Date.parse(document.observedAt))) {
    throw new Error("Cloud observation timestamp is invalid.");
  }
  if ("cells" in document) {
    if (
      document.schemaVersion !== 1 ||
      !Array.isArray(document.cells) ||
      document.cells.length > 20_000 ||
      document.coverage.length !== 4 ||
      !(document.gridStepDegrees > 0)
    ) {
      throw new Error("Cloud observation grid is invalid or exceeds its resident budget.");
    }
  }
}
