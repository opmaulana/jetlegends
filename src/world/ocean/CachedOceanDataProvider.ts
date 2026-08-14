import type { OceanAppearanceSampler, OceanReflectanceSample } from "./OceanAppearanceField";
import type { OceanPhysicsObservation, OceanPhysicsSampler } from "./OceanPhysicsField";

export interface OceanCachePayload {
  latitude: number;
  longitude: number;
  validAt: string;
  appearance?: OceanReflectanceSample;
  physics?: OceanPhysicsObservation;
  product?: string;
}

export interface OceanCacheGrid {
  schemaVersion: 1;
  provider: string;
  generatedAt: string;
  coverage: readonly [number, number, number, number];
  gridStepDegrees: number;
  products?: Record<string, unknown>;
  cells: OceanCachePayload[];
}

interface CachedOceanPayload extends OceanCachePayload {
  receivedAtMilliseconds: number;
}

/** Deployment-owned, bounded Copernicus Marine subset/cache adapter. */
export class CachedOceanDataProvider {
  private readonly pointCache = new Map<string, CachedOceanPayload>();
  private grid: Omit<OceanCacheGrid, "cells"> | null = null;
  private gridCells = new Map<string, CachedOceanPayload>();
  private pending: Promise<void> | null = null;
  private lastAttempt = 0;
  private requests = 0;
  private cacheHits = 0;
  private failures = 0;

  constructor(
    private readonly endpoint = import.meta.env.VITE_OCEAN_STATE_CACHE_URL?.trim() ?? "",
    private readonly ttlMilliseconds = 6 * 60 * 60 * 1_000,
    private readonly maximumCells = 25_000
  ) {}

  readonly appearanceSampler: OceanAppearanceSampler = (latitude, longitude) =>
    this.sample(latitude, longitude)?.appearance ?? null;

  readonly physicsSampler: OceanPhysicsSampler = (latitude, longitude) =>
    this.sample(latitude, longitude)?.physics ?? null;

  warm(latitude: number, longitude: number): void {
    const cached = this.sample(latitude, longitude);
    if (cached && Date.now() - cached.receivedAtMilliseconds <= this.ttlMilliseconds) {
      this.cacheHits += 1;
      return;
    }
    if (!this.endpoint || this.pending || performance.now() - this.lastAttempt < 60_000) return;
    this.requests += 1;
    this.lastAttempt = performance.now();
    const url = new URL(this.endpoint, window.location.href);
    url.searchParams.set("latitude", latitude.toFixed(4));
    url.searchParams.set("longitude", longitude.toFixed(4));
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    this.pending = fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return;
        if (!response.ok) throw new Error(`Ocean state cache ${response.status}`);
        this.installDocument((await response.json()) as OceanCacheGrid | OceanCachePayload);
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
        this.pending = null;
      });
  }

  installDocument(document: OceanCacheGrid | OceanCachePayload): void {
    if ("cells" in document) {
      validateGrid(document, this.maximumCells);
      const receivedAtMilliseconds = Date.now();
      const cells = new Map<string, CachedOceanPayload>();
      for (const cell of document.cells) {
        validateCell(cell);
        cells.set(gridKey(cell.latitude, cell.longitude, document.gridStepDegrees), {
          ...cell,
          receivedAtMilliseconds
        });
      }
      this.grid = {
        schemaVersion: document.schemaVersion,
        provider: document.provider,
        generatedAt: document.generatedAt,
        coverage: document.coverage,
        gridStepDegrees: document.gridStepDegrees,
        ...(document.products ? { products: document.products } : {})
      };
      this.gridCells = cells;
      return;
    }
    validateCell(document);
    this.pointCache.set(pointKey(document.latitude, document.longitude), {
      ...document,
      receivedAtMilliseconds: Date.now()
    });
    while (this.pointCache.size > Math.min(512, this.maximumCells)) {
      this.pointCache.delete(this.pointCache.keys().next().value!);
    }
  }

  get telemetry() {
    return {
      configured: Boolean(this.endpoint),
      requests: this.requests,
      cacheHits: this.cacheHits,
      pending: this.pending ? 1 : 0,
      failed: this.failures,
      cachedCells: this.pointCache.size + this.gridCells.size,
      gridCells: this.gridCells.size,
      validAt: this.gridCells.values().next().value?.validAt as string | undefined,
      products: this.grid?.products ?? null,
      source: this.gridCells.size ? "copernicus-marine-cache" : "climatology-fallback"
    } as const;
  }

  private sample(latitude: number, longitude: number): CachedOceanPayload | null {
    const point = this.pointCache.get(pointKey(latitude, longitude));
    if (point) return point;
    if (!this.grid) return null;
    const [west, south, east, north] = this.grid.coverage;
    if (longitude < west || longitude > east || latitude < south || latitude > north) return null;
    const step = this.grid.gridStepDegrees;
    const x = (longitude - west) / step;
    const y = (latitude - south) / step;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const weighted = [
      [x0, y0, (1 - (x - x0)) * (1 - (y - y0))],
      [x0 + 1, y0, (x - x0) * (1 - (y - y0))],
      [x0, y0 + 1, (1 - (x - x0)) * (y - y0)],
      [x0 + 1, y0 + 1, (x - x0) * (y - y0)]
    ].flatMap(([column, row, weight]) => {
      const cell = this.gridCells.get(gridKey(south + row * step, west + column * step, step));
      return cell && weight > 0 ? [{ cell, weight }] : [];
    });
    if (!weighted.length) return null;
    const strongest = weighted.reduce((best, entry) => (entry.weight > best.weight ? entry : best));
    const scalar = (read: (cell: CachedOceanPayload) => number | undefined) => {
      const available = weighted.filter(({ cell }) => Number.isFinite(read(cell)));
      const total = available.reduce((sum, entry) => sum + entry.weight, 0);
      return total
        ? available.reduce((sum, entry) => sum + read(entry.cell)! * entry.weight, 0) / total
        : undefined;
    };
    const appearance = strongest.cell.appearance
      ? {
          ...strongest.cell.appearance,
          rrs443: scalar((cell) => cell.appearance?.rrs443)!,
          rrs560: scalar((cell) => cell.appearance?.rrs560)!,
          rrs665: scalar((cell) => cell.appearance?.rrs665)!,
          confidence: scalar((cell) => cell.appearance?.confidence) ?? 0
        }
      : undefined;
    const physics = strongest.cell.physics
      ? {
          ...strongest.cell.physics,
          significantWaveHeightMeters: scalar((cell) => cell.physics?.significantWaveHeightMeters)!,
          meanPeriodSeconds: scalar((cell) => cell.physics?.meanPeriodSeconds)!,
          meanDirectionRadians: circularMean(
            weighted.flatMap(({ cell, weight }) =>
              cell.physics ? [[cell.physics.meanDirectionRadians, weight] as const] : []
            )
          ),
          windSpeedMetersPerSecond: scalar((cell) => cell.physics?.windSpeedMetersPerSecond) ?? 0,
          currentEastMetersPerSecond:
            scalar((cell) => cell.physics?.currentEastMetersPerSecond) ?? 0,
          currentNorthMetersPerSecond:
            scalar((cell) => cell.physics?.currentNorthMetersPerSecond) ?? 0
        }
      : undefined;
    return {
      ...strongest.cell,
      latitude,
      longitude,
      ...(appearance ? { appearance } : {}),
      ...(physics ? { physics } : {})
    };
  }
}

function validateGrid(document: OceanCacheGrid, maximumCells: number): void {
  if (
    document.schemaVersion !== 1 ||
    document.cells.length > maximumCells ||
    !(document.gridStepDegrees > 0) ||
    document.coverage.length !== 4
  ) {
    throw new Error("Ocean grid is invalid or exceeds its resident budget.");
  }
}

function validateCell(payload: OceanCachePayload): void {
  if (!Number.isFinite(Date.parse(payload.validAt)))
    throw new Error("Ocean cache timestamp is invalid.");
}

function pointKey(latitude: number, longitude: number): string {
  return `${latitude.toFixed(2)}:${normalizedLongitude(longitude).toFixed(2)}`;
}

function gridKey(latitude: number, longitude: number, step: number): string {
  return `${Math.round(latitude / step)}:${Math.round(normalizedLongitude(longitude) / step)}`;
}

function normalizedLongitude(longitude: number): number {
  return ((longitude + 540) % 360) - 180;
}

function circularMean(values: readonly (readonly [number, number])[]): number {
  if (!values.length) return 0;
  return Math.atan2(
    values.reduce((sum, [value, weight]) => sum + Math.sin(value) * weight, 0),
    values.reduce((sum, [value, weight]) => sum + Math.cos(value) * weight, 0)
  );
}
