import type { CloudObservation } from "./CloudObservationField";

/** Browser adapter for a server-derived satellite cloud analysis cell. */
export class CachedCloudObservationProvider {
  private pending: Promise<CloudObservation | null> | null = null;

  constructor(
    private readonly endpoint = import.meta.env.VITE_CLOUD_OBSERVATION_CACHE_URL?.trim() ?? ""
  ) {}

  load(latitude: number, longitude: number): Promise<CloudObservation | null> {
    if (!this.endpoint) return Promise.resolve(null);
    if (this.pending) return this.pending;
    const url = new URL(this.endpoint, window.location.href);
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    this.pending = fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return null;
        if (!response.ok) throw new Error(`Cloud observation cache ${response.status}`);
        const observation = await response.json() as CloudObservation;
        if (!Number.isFinite(Date.parse(observation.observedAt))) {
          throw new Error("Cloud observation timestamp is invalid.");
        }
        return observation;
      })
      .catch((error) => {
        console.warn("Satellite cloud analysis unavailable; retaining model cloud state.", error);
        return null;
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.pending = null;
      });
    return this.pending;
  }
}
