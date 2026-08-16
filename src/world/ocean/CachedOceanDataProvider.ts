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

/** Legacy point-object cache, retained for deployment compatibility. */
export interface OceanCacheGridV1 {
  schemaVersion: 1;
  provider: string;
  generatedAt: string;
  coverage: readonly [number, number, number, number];
  gridStepDegrees: number;
  products?: Record<string, unknown>;
  cells: OceanCachePayload[];
}

export interface OceanCacheProductMetadata {
  dataset: string;
  variables: string[];
  validAt: string;
  requestedTimeRange?: readonly [string, string];
  nativeResolutionDegrees?: { latitude: number; longitude: number };
  normalizedResolutionDegrees?: number;
  rawBytes?: number;
  fetchSeconds?: number;
  normalizationSeconds?: number;
  missingFraction?: number;
}

type CompactValues = Array<number | null>;

export interface OceanCacheGridV2 {
  schemaVersion: 2;
  provider: string;
  generatedAt: string;
  coverage: readonly [number, number, number, number];
  grid: {
    west: number;
    south: number;
    east: number;
    north: number;
    stepDegrees: number;
    width: number;
    height: number;
    order: string;
  };
  products: Record<"colour" | "waves" | "currents", OceanCacheProductMetadata>;
  fields: {
    appearance: {
      validAt: string;
      sourceBandsNanometers?: Record<string, number>;
      rrs443: CompactValues;
      rrs560: CompactValues;
      rrs665: CompactValues;
    };
    physics: {
      waveValidAt: string;
      currentValidAt: string;
      significantWaveHeightMeters: CompactValues;
      meanPeriodSeconds: CompactValues;
      meanDirectionDegrees: CompactValues;
      currentEastMetersPerSecond: CompactValues;
      currentNorthMetersPerSecond: CompactValues;
    };
  };
}

export type OceanCacheGrid = OceanCacheGridV1 | OceanCacheGridV2;
export type OceanDataFreshness = "fresh" | "stale" | "expired" | "unavailable";

interface CachedOceanPayload extends OceanCachePayload {
  receivedAtMilliseconds: number;
}

interface GridDescriptor {
  schemaVersion: 1 | 2;
  provider: string;
  generatedAt: string;
  coverage: readonly [number, number, number, number];
  stepDegrees: number;
  width?: number;
  height?: number;
  products?: Record<string, unknown>;
}

interface WeightedIndex {
  index: number;
  weight: number;
}

const COLOUR_FRESH_HOURS = 72;
const PHYSICS_FRESH_HOURS = 18;

/** Deployment-owned, bounded Copernicus Marine subset/cache adapter. */
export class CachedOceanDataProvider {
  private readonly pointCache = new Map<string, CachedOceanPayload>();
  private grid: GridDescriptor | null = null;
  private gridCells = new Map<string, CachedOceanPayload>();
  private compactGrid: OceanCacheGridV2 | null = null;
  private pending: Promise<void> | null = null;
  private lastAttempt = 0;
  private requests = 0;
  private cacheHits = 0;
  private failures = 0;

  constructor(
    private readonly endpoint = import.meta.env.VITE_OCEAN_STATE_CACHE_URL?.trim() ||
      "/world/live/copernicus/latest.json",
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
    if (
      !this.endpoint ||
      this.pending ||
      (this.lastAttempt > 0 && performance.now() - this.lastAttempt < 60_000)
    )
      return;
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
    if ("schemaVersion" in document && document.schemaVersion === 2) {
      validateCompactGrid(document, this.maximumCells);
      this.compactGrid = document;
      this.gridCells.clear();
      this.grid = {
        schemaVersion: 2,
        provider: document.provider,
        generatedAt: document.generatedAt,
        coverage: document.coverage,
        stepDegrees: document.grid.stepDegrees,
        width: document.grid.width,
        height: document.grid.height,
        products: document.products
      };
      return;
    }
    if ("cells" in document) {
      validateLegacyGrid(document, this.maximumCells);
      const receivedAtMilliseconds = Date.now();
      const cells = new Map<string, CachedOceanPayload>();
      for (const cell of document.cells) {
        validateCell(cell);
        cells.set(gridKey(cell.latitude, cell.longitude, document.gridStepDegrees), {
          ...cell,
          receivedAtMilliseconds
        });
      }
      this.compactGrid = null;
      this.grid = {
        schemaVersion: 1,
        provider: document.provider,
        generatedAt: document.generatedAt,
        coverage: document.coverage,
        stepDegrees: document.gridStepDegrees,
        products: document.products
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
    const appearanceValidAt = this.compactGrid?.fields.appearance.validAt;
    const waveValidAt = this.compactGrid?.fields.physics.waveValidAt;
    const currentValidAt = this.compactGrid?.fields.physics.currentValidAt;
    const gridCellCount = this.compactGrid
      ? this.compactGrid.grid.width * this.compactGrid.grid.height
      : this.gridCells.size;
    return {
      configured: Boolean(this.endpoint),
      requests: this.requests,
      cacheHits: this.cacheHits,
      pending: this.pending ? 1 : 0,
      failed: this.failures,
      cachedCells: this.pointCache.size + gridCellCount,
      gridCells: gridCellCount,
      schemaVersion: this.grid?.schemaVersion ?? null,
      validAt:
        latestTimestamp(appearanceValidAt, waveValidAt, currentValidAt) ??
        this.gridCells.values().next().value?.validAt,
      appearanceValidAt,
      waveValidAt,
      currentValidAt,
      appearanceFreshness: freshness(appearanceValidAt, COLOUR_FRESH_HOURS),
      waveFreshness: freshness(waveValidAt, PHYSICS_FRESH_HOURS),
      currentFreshness: freshness(currentValidAt, PHYSICS_FRESH_HOURS),
      products: this.grid?.products ?? null,
      source: gridCellCount ? "copernicus-marine-cache" : "climatology-fallback"
    } as const;
  }

  private sample(latitude: number, longitude: number): CachedOceanPayload | null {
    const point = this.pointCache.get(pointKey(latitude, longitude));
    if (point) return point;
    if (this.compactGrid) return this.sampleCompact(latitude, longitude);
    if (!this.grid) return null;
    const weighted = this.weightedLegacyCells(latitude, longitude);
    if (!weighted.length) return null;
    const strongest = weighted.reduce((best, entry) => (entry.weight > best.weight ? entry : best));
    const scalar = (read: (cell: CachedOceanPayload) => number | undefined) =>
      weightedScalar(weighted.map(({ cell, weight }) => ({ value: read(cell), weight })));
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

  private sampleCompact(latitude: number, longitude: number): CachedOceanPayload | null {
    const document = this.compactGrid!;
    const weighted = compactIndices(document, latitude, longitude);
    if (!weighted.length) return null;
    const appearanceFields = document.fields.appearance;
    const physicsFields = document.fields.physics;
    const appearanceIndices = weighted.filter(({ index }) =>
      finiteAt(index, appearanceFields.rrs443, appearanceFields.rrs560, appearanceFields.rrs665)
    );
    const physicsIndices = weighted.filter(({ index }) =>
      finiteAt(
        index,
        physicsFields.significantWaveHeightMeters,
        physicsFields.meanPeriodSeconds,
        physicsFields.meanDirectionDegrees
      )
    );
    const compactScalar = (values: CompactValues, indices: WeightedIndex[]) =>
      weightedScalar(indices.map(({ index, weight }) => ({ value: values[index], weight })));
    const appearance: OceanReflectanceSample | undefined = appearanceIndices.length
      ? {
          rrs443: Math.max(0, compactScalar(appearanceFields.rrs443, appearanceIndices)!),
          rrs560: Math.max(0, compactScalar(appearanceFields.rrs560, appearanceIndices)!),
          rrs665: Math.max(0, compactScalar(appearanceFields.rrs665, appearanceIndices)!),
          confidence: 0.88,
          source: "copernicus-marine",
          validTime: appearanceFields.validAt
        }
      : undefined;
    const physics: OceanPhysicsObservation | undefined = physicsIndices.length
      ? {
          significantWaveHeightMeters: Math.max(
            0,
            compactScalar(physicsFields.significantWaveHeightMeters, physicsIndices)!
          ),
          meanPeriodSeconds: Math.max(
            1,
            compactScalar(physicsFields.meanPeriodSeconds, physicsIndices)!
          ),
          meanDirectionRadians: circularMean(
            physicsIndices.map(({ index, weight }) => [
              ((physicsFields.meanDirectionDegrees[index] as number) * Math.PI) / 180,
              weight
            ])
          ),
          windSpeedMetersPerSecond: 0,
          currentEastMetersPerSecond:
            compactScalar(physicsFields.currentEastMetersPerSecond, weighted) ?? 0,
          currentNorthMetersPerSecond:
            compactScalar(physicsFields.currentNorthMetersPerSecond, weighted) ?? 0,
          validTime: physicsFields.waveValidAt,
          waveValidTime: physicsFields.waveValidAt,
          currentValidTime: physicsFields.currentValidAt,
          source: "copernicus-marine"
        }
      : undefined;
    if (!appearance && !physics) return null;
    return {
      latitude,
      longitude,
      validAt: latestTimestamp(
        appearance?.validTime,
        physics?.waveValidTime,
        physics?.currentValidTime
      )!,
      product: "Copernicus Marine ocean colour + waves + currents",
      ...(appearance ? { appearance } : {}),
      ...(physics ? { physics } : {}),
      receivedAtMilliseconds: Date.now()
    };
  }

  private weightedLegacyCells(
    latitude: number,
    longitude: number
  ): Array<{ cell: CachedOceanPayload; weight: number }> {
    const grid = this.grid!;
    const [west, south, east, north] = grid.coverage;
    if (longitude < west || longitude > east || latitude < south || latitude > north) return [];
    const step = grid.stepDegrees;
    const x = (longitude - west) / step;
    const y = (latitude - south) / step;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    return bilinearWeights(x, y, x0, y0).flatMap(({ column, row, weight }) => {
      const cell = this.gridCells.get(gridKey(south + row * step, west + column * step, step));
      return cell && weight > 0 ? [{ cell, weight }] : [];
    });
  }
}

function validateLegacyGrid(document: OceanCacheGridV1, maximumCells: number): void {
  if (
    document.schemaVersion !== 1 ||
    document.cells.length > maximumCells ||
    !(document.gridStepDegrees > 0) ||
    document.coverage.length !== 4
  ) {
    throw new Error("Ocean grid is invalid or exceeds its resident budget.");
  }
}

function validateCompactGrid(document: OceanCacheGridV2, maximumCells: number): void {
  const { grid, fields } = document;
  const count = grid.width * grid.height;
  const arrays = [
    fields.appearance.rrs443,
    fields.appearance.rrs560,
    fields.appearance.rrs665,
    fields.physics.significantWaveHeightMeters,
    fields.physics.meanPeriodSeconds,
    fields.physics.meanDirectionDegrees,
    fields.physics.currentEastMetersPerSecond,
    fields.physics.currentNorthMetersPerSecond
  ];
  if (
    document.schemaVersion !== 2 ||
    document.coverage.length !== 4 ||
    !(grid.stepDegrees > 0) ||
    !Number.isInteger(grid.width) ||
    !Number.isInteger(grid.height) ||
    count <= 0 ||
    count > maximumCells ||
    grid.west !== document.coverage[0] ||
    grid.south !== document.coverage[1] ||
    grid.east !== document.coverage[2] ||
    grid.north !== document.coverage[3] ||
    arrays.some(
      (values) =>
        values.length !== count || values.some((value) => value !== null && !Number.isFinite(value))
    ) ||
    !validTimestamp(document.generatedAt) ||
    !validTimestamp(fields.appearance.validAt) ||
    !validTimestamp(fields.physics.waveValidAt) ||
    !validTimestamp(fields.physics.currentValidAt)
  ) {
    throw new Error("Compact ocean grid is invalid or exceeds its resident budget.");
  }
}

function validateCell(payload: OceanCachePayload): void {
  if (!validTimestamp(payload.validAt)) throw new Error("Ocean cache timestamp is invalid.");
}

function compactIndices(
  document: OceanCacheGridV2,
  latitude: number,
  longitude: number
): WeightedIndex[] {
  const { west, south, east, north, stepDegrees, width, height } = document.grid;
  if (longitude < west || longitude > east || latitude < south || latitude > north) return [];
  const x = (longitude - west) / stepDegrees;
  const y = (latitude - south) / stepDegrees;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  return bilinearWeights(x, y, x0, y0).flatMap(({ column, row, weight }) =>
    weight > 0 && column >= 0 && column < width && row >= 0 && row < height
      ? [{ index: row * width + column, weight }]
      : []
  );
}

function bilinearWeights(x: number, y: number, x0: number, y0: number) {
  return [
    { column: x0, row: y0, weight: (1 - (x - x0)) * (1 - (y - y0)) },
    { column: x0 + 1, row: y0, weight: (x - x0) * (1 - (y - y0)) },
    { column: x0, row: y0 + 1, weight: (1 - (x - x0)) * (y - y0) },
    { column: x0 + 1, row: y0 + 1, weight: (x - x0) * (y - y0) }
  ];
}

function finiteAt(index: number, ...fields: CompactValues[]): boolean {
  return fields.every((field) => Number.isFinite(field[index]));
}

function weightedScalar(
  values: Array<{ value: number | null | undefined; weight: number }>
): number | undefined {
  const available = values.filter((entry): entry is { value: number; weight: number } =>
    Number.isFinite(entry.value)
  );
  const total = available.reduce((sum, entry) => sum + entry.weight, 0);
  return total
    ? available.reduce((sum, entry) => sum + entry.value * entry.weight, 0) / total
    : undefined;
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

function validTimestamp(value: string | undefined): value is string {
  return Boolean(value && Number.isFinite(Date.parse(value)));
}

function latestTimestamp(...values: Array<string | undefined>): string | undefined {
  return values.filter(validTimestamp).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function freshness(validAt: string | undefined, freshHours: number): OceanDataFreshness {
  if (!validTimestamp(validAt)) return "unavailable";
  const ageHours = Math.max(0, (Date.now() - Date.parse(validAt)) / 3_600_000);
  if (ageHours <= freshHours) return "fresh";
  if (ageHours <= freshHours * 4) return "stale";
  return "expired";
}
