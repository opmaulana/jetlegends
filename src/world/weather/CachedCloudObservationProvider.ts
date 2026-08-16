import type { CloudObservation, CloudObservationGrid } from "./CloudObservationField";
import {
  predictGeographicPositions,
  type LiveEnvironmentManifestProvider,
  type LiveWeatherRegion
} from "../live/LiveEnvironmentManifest";

export type CachedCloudObservation = CloudObservation | CloudObservationGrid;

/** Browser adapter for a server/offline-derived satellite cloud analysis cache. */
export class CachedCloudObservationProvider {
  private pending: Promise<CachedCloudObservation | null> | null = null;
  private cached: CachedCloudObservation | null = null;
  private lastAttempt = 0;
  private readonly resident = new Map<
    string,
    {
      document: CachedCloudObservation;
      url: string;
      validTime: string;
      lastUsedMilliseconds: number;
      residentBytes: number;
    }
  >();
  private readonly regionalPending = new Map<string, Promise<CachedCloudObservation | null>>();
  private requests = 0;
  private retries = 0;
  private cacheHits = 0;
  private failures = 0;
  private residentBytes = 0;
  private nextRegionId: string | null = null;
  private legacyFailed = false;
  private readonly failedRegionIds = new Set<string>();

  constructor(
    private readonly endpoint = import.meta.env.VITE_CLOUD_OBSERVATION_CACHE_URL?.trim() ||
      "/world/live/goes19/latest.json",
    private readonly manifestProvider?: LiveEnvironmentManifestProvider,
    private readonly maximumResidentRegions = 3
  ) {}

  async load(
    latitude: number,
    longitude: number,
    velocityEastMetersPerSecond = 0,
    velocityNorthMetersPerSecond = 0
  ): Promise<readonly CachedCloudObservation[]> {
    const manifest = await this.manifestProvider?.load();
    if (manifest) {
      const speed = Math.hypot(velocityEastMetersPerSecond, velocityNorthMetersPerSecond);
      const horizons = speed > 180 ? [0, 300, 900, 1_800] : speed > 60 ? [0, 300, 900] : [0, 300];
      const positions = predictGeographicPositions(
        latitude,
        longitude,
        velocityEastMetersPerSecond,
        velocityNorthMetersPerSecond,
        horizons
      );
      const current = manifest.weatherAt(latitude, longitude);
      const planned = manifest.alongRoute("weather", positions, this.maximumResidentRegions);
      this.nextRegionId =
        planned.find((region) => !current.some((entry) => entry.id === region.id))?.id ?? null;
      if (planned.length) {
        const loaded = await Promise.all(
          planned.map((region) => this.loadRegion(region as LiveWeatherRegion))
        );
        this.evict(
          new Set([...current.map((region) => region.id), ...planned.map((region) => region.id)])
        );
        return loaded.filter((document): document is CachedCloudObservation => document !== null);
      }
    }
    const legacy = await this.loadLegacy(latitude, longitude);
    return legacy ? [legacy] : [];
  }

  get telemetry() {
    return {
      requests: this.requests,
      retries: this.retries,
      cacheHits: this.cacheHits,
      failures: this.failures,
      pending: this.regionalPending.size + (this.pending ? 1 : 0),
      residentRegions: [...this.resident.keys()],
      residentRegionCount: this.resident.size,
      residentBytes: this.residentBytes,
      nextRegion: this.nextRegionId,
      manifestRevision: this.manifestProvider?.telemetry.revision ?? null
    } as const;
  }

  private loadLegacy(latitude: number, longitude: number): Promise<CachedCloudObservation | null> {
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
    if (this.legacyFailed) this.retries += 1;
    this.requests += 1;
    this.pending = fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return this.cached;
        if (!response.ok) throw new Error(`Cloud observation cache ${response.status}`);
        const document = (await response.json()) as CachedCloudObservation;
        validate(document);
        this.cached = document;
        this.legacyFailed = false;
        return document;
      })
      .catch((error) => {
        this.failures += 1;
        this.legacyFailed = true;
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

  private loadRegion(region: LiveWeatherRegion): Promise<CachedCloudObservation | null> {
    const cached = this.resident.get(region.id);
    if (cached && cached.url === region.url && cached.validTime === region.validTime) {
      cached.lastUsedMilliseconds = Date.now();
      this.cacheHits += 1;
      return Promise.resolve(cached.document);
    }
    const pending = this.regionalPending.get(region.id);
    if (pending) return pending;
    if (this.failedRegionIds.has(region.id)) this.retries += 1;
    this.requests += 1;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    const request = fetch(new URL(region.url, window.location.href), { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return null;
        if (!response.ok) throw new Error(`Cloud region ${region.id} cache ${response.status}`);
        const raw = (await response.json()) as CachedCloudObservation;
        validate(raw);
        const document =
          "cells" in raw
            ? {
                ...raw,
                regionId: region.id,
                provider: raw.provider || region.provider,
                cells: raw.cells.map((cell) => ({
                  ...cell,
                  provider: cell.provider ?? region.provider,
                  satellite: cell.satellite ?? region.satellite,
                  observedFields: cell.observedFields ?? region.physicalFields
                }))
              }
            : {
                ...raw,
                provider: raw.provider ?? region.provider,
                satellite: raw.satellite ?? region.satellite,
                observedFields: raw.observedFields ?? region.physicalFields
              };
        const residentBytes =
          region.estimatedBytes ?? (Number(response.headers.get("content-length")) || 0);
        const previous = this.resident.get(region.id);
        if (previous) this.residentBytes -= previous.residentBytes;
        this.resident.set(region.id, {
          document,
          url: region.url,
          validTime: region.validTime,
          lastUsedMilliseconds: Date.now(),
          residentBytes
        });
        this.residentBytes += residentBytes;
        this.failedRegionIds.delete(region.id);
        this.evict(new Set([region.id]));
        return document;
      })
      .catch((error) => {
        this.failures += 1;
        this.failedRegionIds.add(region.id);
        console.warn(`Physical cloud region ${region.id} unavailable; retaining fallback.`, error);
        return this.resident.get(region.id)?.document ?? null;
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.regionalPending.delete(region.id);
      });
    this.regionalPending.set(region.id, request);
    return request;
  }

  private evict(protectedIds: ReadonlySet<string>): void {
    while (this.resident.size > this.maximumResidentRegions) {
      const candidate = [...this.resident.entries()]
        .filter(([id]) => !protectedIds.has(id))
        .sort((left, right) => left[1].lastUsedMilliseconds - right[1].lastUsedMilliseconds)[0];
      if (!candidate) break;
      this.resident.delete(candidate[0]);
      this.residentBytes = Math.max(0, this.residentBytes - candidate[1].residentBytes);
    }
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
