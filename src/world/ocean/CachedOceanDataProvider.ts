import type { OceanAppearanceSampler, OceanReflectanceSample } from "./OceanAppearanceField";
import type { OceanPhysicsObservation, OceanPhysicsSampler } from "./OceanPhysicsField";
import {
  edgeWeight,
  predictGeographicPositions,
  type LiveEnvironmentManifestProvider,
  type LiveOceanRegion
} from "../live/LiveEnvironmentManifest";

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

interface ResidentOceanRegion {
  region: LiveOceanRegion;
  provider: CachedOceanDataProvider;
  lastUsedMilliseconds: number;
  residentBytes: number;
}

interface RegionalSample {
  region: LiveOceanRegion;
  sample: CachedOceanPayload;
  weight: number;
}

const COLOUR_FRESH_HOURS = 72;
const PHYSICS_FRESH_HOURS = 18;
/** Matches the direct point cache's existing retry window. */
const REGION_RETRY_MILLISECONDS = 60_000;

/** Deployment-owned, bounded Copernicus Marine subset/cache adapter. */
export class CachedOceanDataProvider {
  private readonly pointCache = new Map<string, CachedOceanPayload>();
  private grid: GridDescriptor | null = null;
  private gridCells = new Map<string, CachedOceanPayload>();
  private compactGrid: OceanCacheGridV2 | null = null;
  private pending: Promise<void> | null = null;
  private lastAttempt = 0;
  private requests = 0;
  private retries = 0;
  private cacheHits = 0;
  private failures = 0;
  private readonly residentRegions = new Map<string, ResidentOceanRegion>();
  private readonly regionalPending = new Map<string, Promise<void>>();
  private activeRegionIds: string[] = [];
  private nextRegionId: string | null = null;
  private lastManifestWarmMilliseconds = -Infinity;
  private residentBytes = 0;
  private directFailed = false;
  private readonly failedRegionIds = new Set<string>();
  /**
   * Earliest `performance.now()` at which a failed region may be requested
   * again. Without it a region that keeps failing is refetched on every
   * residency update — an unreachable region produced roughly thirty requests a
   * second — while the direct point cache above has always been throttled.
   */
  private readonly regionRetryAfter = new Map<string, number>();

  constructor(
    private readonly endpoint = import.meta.env.VITE_OCEAN_STATE_CACHE_URL?.trim() ||
      "/world/live/copernicus/latest.json",
    private readonly ttlMilliseconds = 6 * 60 * 60 * 1_000,
    private readonly maximumCells = 25_000,
    private readonly manifestProvider?: LiveEnvironmentManifestProvider,
    private readonly maximumResidentRegions = 3
  ) {}

  readonly appearanceSampler: OceanAppearanceSampler = (latitude, longitude) =>
    this.sample(latitude, longitude)?.appearance ?? null;

  readonly physicsSampler: OceanPhysicsSampler = (latitude, longitude) =>
    this.sample(latitude, longitude)?.physics ?? null;

  warm(
    latitude: number,
    longitude: number,
    velocityEastMetersPerSecond = 0,
    velocityNorthMetersPerSecond = 0
  ): void {
    if (this.manifestProvider) {
      const now = performance.now();
      const index = this.manifestProvider.index;
      if (index) {
        if (
          this.warmManifestRegions(
            latitude,
            longitude,
            velocityEastMetersPerSecond,
            velocityNorthMetersPerSecond
          )
        )
          return;
      }
      if (now - this.lastManifestWarmMilliseconds >= 5_000) {
        this.lastManifestWarmMilliseconds = now;
        void this.manifestProvider.load().then((loaded) => {
          if (loaded)
            this.warmManifestRegions(
              latitude,
              longitude,
              velocityEastMetersPerSecond,
              velocityNorthMetersPerSecond
            );
        });
      }
    }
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
    if (this.directFailed) this.retries += 1;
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
        this.directFailed = false;
      })
      .catch((error) => {
        this.failures += 1;
        this.directFailed = true;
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
    const appearanceValidAt = latestTimestamp(
      this.compactGrid?.fields.appearance.validAt,
      ...[...this.residentRegions.values()].map(
        (resident) => resident.provider.compactGrid?.fields.appearance.validAt
      )
    );
    const waveValidAt = latestTimestamp(
      this.compactGrid?.fields.physics.waveValidAt,
      ...[...this.residentRegions.values()].map(
        (resident) => resident.provider.compactGrid?.fields.physics.waveValidAt
      )
    );
    const currentValidAt = latestTimestamp(
      this.compactGrid?.fields.physics.currentValidAt,
      ...[...this.residentRegions.values()].map(
        (resident) => resident.provider.compactGrid?.fields.physics.currentValidAt
      )
    );
    const directGridCellCount = this.compactGrid
      ? this.compactGrid.grid.width * this.compactGrid.grid.height
      : this.gridCells.size;
    const regionalGridCellCount = [...this.residentRegions.values()].reduce(
      (sum, resident) => sum + resident.provider.directGridCellCount,
      0
    );
    const gridCellCount = directGridCellCount + regionalGridCellCount;
    const manifest = this.manifestProvider?.telemetry;
    return {
      configured: Boolean(this.endpoint),
      requests: this.requests,
      retries: this.retries,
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
      products:
        this.grid?.products ??
        this.activeRegionIds
          .map((id) => this.residentRegions.get(id)?.provider.grid?.products)
          .find(Boolean) ??
        null,
      source: gridCellCount ? "copernicus-marine-cache" : "climatology-fallback",
      manifestRevision: manifest?.revision ?? null,
      activeRegions: [...this.activeRegionIds],
      nextRegion: this.nextRegionId,
      residentRegions: [...this.residentRegions.keys()],
      residentRegionCount: this.residentRegions.size,
      residentBytes: this.residentBytes,
      regionalPending: this.regionalPending.size
    } as const;
  }

  private sample(latitude: number, longitude: number): CachedOceanPayload | null {
    const regional = this.sampleRegional(latitude, longitude);
    if (regional) return regional;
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
              Number.isFinite(cell.physics?.meanDirectionRadians)
                ? [[cell.physics!.meanDirectionRadians!, weight] as const]
                : []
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

  private get directGridCellCount(): number {
    return this.compactGrid
      ? this.compactGrid.grid.width * this.compactGrid.grid.height
      : this.gridCells.size;
  }

  private warmManifestRegions(
    latitude: number,
    longitude: number,
    velocityEastMetersPerSecond: number,
    velocityNorthMetersPerSecond: number
  ): boolean {
    const index = this.manifestProvider?.index;
    if (!index) return false;
    const speed = Math.hypot(velocityEastMetersPerSecond, velocityNorthMetersPerSecond);
    const horizons = speed > 180 ? [0, 300, 900, 1_800] : speed > 60 ? [0, 300, 900] : [0, 300];
    const positions = predictGeographicPositions(
      latitude,
      longitude,
      velocityEastMetersPerSecond,
      velocityNorthMetersPerSecond,
      horizons
    );
    const current = index.oceanAt(latitude, longitude);
    const planned = index.alongRoute("ocean", positions, this.maximumResidentRegions);
    this.activeRegionIds = current.map((region) => region.id);
    this.nextRegionId =
      planned.find((region) => !this.activeRegionIds.includes(region.id))?.id ?? null;
    for (const region of planned) this.fetchRegion(region as LiveOceanRegion);
    this.evictRegions(new Set([...this.activeRegionIds, ...planned.map((region) => region.id)]));
    return current.length > 0 || planned.length > 0;
  }

  private fetchRegion(region: LiveOceanRegion): void {
    const resident = this.residentRegions.get(region.id);
    if (resident && resident.region.url === region.url) {
      resident.lastUsedMilliseconds = Date.now();
      this.cacheHits += 1;
      return;
    }
    if (this.regionalPending.has(region.id)) return;
    const retryAfter = this.regionRetryAfter.get(region.id);
    if (retryAfter !== undefined && performance.now() < retryAfter) return;
    if (this.failedRegionIds.has(region.id)) this.retries += 1;
    this.requests += 1;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    const pending = fetch(new URL(region.url, window.location.href), { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return;
        if (!response.ok) throw new Error(`Ocean region ${region.id} cache ${response.status}`);
        const document = (await response.json()) as OceanCacheGrid | OceanCachePayload;
        const provider = new CachedOceanDataProvider("", this.ttlMilliseconds, this.maximumCells);
        provider.installDocument(document);
        const residentBytes =
          region.estimatedBytes ?? (Number(response.headers.get("content-length")) || 0);
        const previous = this.residentRegions.get(region.id);
        if (previous) this.residentBytes -= previous.residentBytes;
        this.residentRegions.set(region.id, {
          region,
          provider,
          lastUsedMilliseconds: Date.now(),
          residentBytes
        });
        this.residentBytes += residentBytes;
        this.failedRegionIds.delete(region.id);
        this.regionRetryAfter.delete(region.id);
        this.evictRegions(new Set(this.activeRegionIds));
      })
      .catch((error) => {
        this.failures += 1;
        this.failedRegionIds.add(region.id);
        this.regionRetryAfter.set(region.id, performance.now() + REGION_RETRY_MILLISECONDS);
        console.warn(`Ocean region ${region.id} unavailable; retaining last valid regions.`, error);
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.regionalPending.delete(region.id);
      });
    this.regionalPending.set(region.id, pending);
  }

  private evictRegions(protectedIds: ReadonlySet<string>): void {
    while (this.residentRegions.size > this.maximumResidentRegions) {
      const candidate = [...this.residentRegions.entries()]
        .filter(([id]) => !protectedIds.has(id))
        .sort((left, right) => left[1].lastUsedMilliseconds - right[1].lastUsedMilliseconds)[0];
      if (!candidate) break;
      this.residentRegions.delete(candidate[0]);
      this.residentBytes = Math.max(0, this.residentBytes - candidate[1].residentBytes);
    }
  }

  private sampleRegional(latitude: number, longitude: number): CachedOceanPayload | null {
    if (!this.residentRegions.size) return null;
    const candidates: RegionalSample[] = [];
    for (const resident of this.residentRegions.values()) {
      const sample = resident.provider.sample(latitude, longitude);
      if (!sample) continue;
      resident.lastUsedMilliseconds = Date.now();
      candidates.push({
        region: resident.region,
        sample,
        weight:
          edgeWeight(
            resident.region.bbox,
            latitude,
            longitude,
            resident.region.featherDegrees ?? 2
          ) * resident.region.confidence
      });
    }
    if (!candidates.length) return null;
    this.activeRegionIds = candidates.map((candidate) => candidate.region.id);

    const appearanceCandidates = compatibleRegionalSamples(
      candidates.filter((candidate) => candidate.sample.appearance),
      (candidate) => candidate.sample.appearance?.validTime,
      48
    );
    const waveCandidates = compatibleRegionalSamples(
      candidates.filter((candidate) => finiteWave(candidate.sample.physics)),
      (candidate) => candidate.sample.physics?.waveValidTime ?? candidate.sample.physics?.validTime,
      6
    );
    const currentCandidates = compatibleRegionalSamples(
      candidates.filter((candidate) => finiteCurrent(candidate.sample.physics)),
      (candidate) => candidate.sample.physics?.currentValidTime,
      12
    );

    const appearance = appearanceCandidates.length
      ? blendAppearance(appearanceCandidates)
      : undefined;
    const physics =
      waveCandidates.length || currentCandidates.length
        ? blendPhysics(waveCandidates, currentCandidates)
        : undefined;
    if (!appearance && !physics) return null;
    const validAt = latestTimestamp(
      appearance?.validTime,
      physics?.waveValidTime,
      physics?.currentValidTime
    );
    return {
      latitude,
      longitude,
      validAt: validAt ?? candidates[0].sample.validAt,
      product: "Copernicus Marine regional cache blend",
      ...(appearance ? { appearance } : {}),
      ...(physics ? { physics } : {}),
      receivedAtMilliseconds: Math.max(
        ...candidates.map((candidate) => candidate.sample.receivedAtMilliseconds)
      )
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
    const waveIndices = weighted.filter(({ index }) =>
      finiteAt(
        index,
        physicsFields.significantWaveHeightMeters,
        physicsFields.meanPeriodSeconds,
        physicsFields.meanDirectionDegrees
      )
    );
    const currentIndices = weighted.filter(({ index }) =>
      finiteAt(
        index,
        physicsFields.currentEastMetersPerSecond,
        physicsFields.currentNorthMetersPerSecond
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
    const physics: OceanPhysicsObservation | undefined =
      waveIndices.length || currentIndices.length
        ? {
            ...(waveIndices.length
              ? {
                  significantWaveHeightMeters: Math.max(
                    0,
                    compactScalar(physicsFields.significantWaveHeightMeters, waveIndices)!
                  ),
                  meanPeriodSeconds: Math.max(
                    1,
                    compactScalar(physicsFields.meanPeriodSeconds, waveIndices)!
                  ),
                  meanDirectionRadians: circularMean(
                    waveIndices.map(({ index, weight }) => [
                      ((physicsFields.meanDirectionDegrees[index] as number) * Math.PI) / 180,
                      weight
                    ])
                  ),
                  windSpeedMetersPerSecond: 0,
                  waveValidTime: physicsFields.waveValidAt
                }
              : {}),
            ...(currentIndices.length
              ? {
                  currentEastMetersPerSecond:
                    compactScalar(physicsFields.currentEastMetersPerSecond, currentIndices) ?? 0,
                  currentNorthMetersPerSecond:
                    compactScalar(physicsFields.currentNorthMetersPerSecond, currentIndices) ?? 0,
                  currentValidTime: physicsFields.currentValidAt
                }
              : {}),
            validTime: latestTimestamp(
              waveIndices.length ? physicsFields.waveValidAt : undefined,
              currentIndices.length ? physicsFields.currentValidAt : undefined
            ),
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

function compatibleRegionalSamples(
  candidates: RegionalSample[],
  timestamp: (candidate: RegionalSample) => string | undefined,
  maximumDifferenceHours: number
): RegionalSample[] {
  const timed = candidates.filter((candidate) => validTimestamp(timestamp(candidate)));
  if (!timed.length) return candidates;
  const newest = Math.max(...timed.map((candidate) => Date.parse(timestamp(candidate)!)));
  const maximumDifference = maximumDifferenceHours * 3_600_000;
  return timed.filter(
    (candidate) => newest - Date.parse(timestamp(candidate)!) <= maximumDifference
  );
}

function blendAppearance(candidates: RegionalSample[]): OceanReflectanceSample {
  const strongest = candidates.reduce((best, candidate) =>
    candidate.weight > best.weight ? candidate : best
  );
  const scalar = (read: (sample: OceanReflectanceSample) => number) =>
    weightedRegionalScalar(
      candidates.map((candidate) => ({
        value: read(candidate.sample.appearance!),
        weight: candidate.weight
      }))
    );
  return {
    ...strongest.sample.appearance!,
    rrs443: Math.max(
      0,
      scalar((sample) => sample.rrs443)
    ),
    rrs560: Math.max(
      0,
      scalar((sample) => sample.rrs560)
    ),
    rrs665: Math.max(
      0,
      scalar((sample) => sample.rrs665)
    ),
    confidence: Math.max(
      0,
      Math.min(
        1,
        scalar((sample) => sample.confidence)
      )
    ),
    source: "copernicus-marine",
    validTime: latestTimestamp(
      ...candidates.map((candidate) => candidate.sample.appearance?.validTime)
    )
  };
}

function blendPhysics(
  waves: RegionalSample[],
  currents: RegionalSample[]
): OceanPhysicsObservation {
  const result: OceanPhysicsObservation = {
    source: "copernicus-marine",
    validTime: latestTimestamp(
      ...waves.map(
        (candidate) =>
          candidate.sample.physics?.waveValidTime ?? candidate.sample.physics?.validTime
      ),
      ...currents.map((candidate) => candidate.sample.physics?.currentValidTime)
    )
  };
  if (waves.length) {
    result.significantWaveHeightMeters = weightedRegionalScalar(
      waves.map((candidate) => ({
        value: candidate.sample.physics?.significantWaveHeightMeters,
        weight: candidate.weight
      }))
    );
    result.meanPeriodSeconds = weightedRegionalScalar(
      waves.map((candidate) => ({
        value: candidate.sample.physics?.meanPeriodSeconds,
        weight: candidate.weight
      }))
    );
    result.meanDirectionRadians = circularMean(
      waves.map((candidate) => [candidate.sample.physics!.meanDirectionRadians!, candidate.weight])
    );
    result.windSpeedMetersPerSecond = weightedRegionalScalar(
      waves.map((candidate) => ({
        value: candidate.sample.physics?.windSpeedMetersPerSecond,
        weight: candidate.weight
      }))
    );
    result.waveValidTime = latestTimestamp(
      ...waves.map(
        (candidate) =>
          candidate.sample.physics?.waveValidTime ?? candidate.sample.physics?.validTime
      )
    );
  }
  if (currents.length) {
    result.currentEastMetersPerSecond = weightedRegionalScalar(
      currents.map((candidate) => ({
        value: candidate.sample.physics?.currentEastMetersPerSecond,
        weight: candidate.weight
      }))
    );
    result.currentNorthMetersPerSecond = weightedRegionalScalar(
      currents.map((candidate) => ({
        value: candidate.sample.physics?.currentNorthMetersPerSecond,
        weight: candidate.weight
      }))
    );
    result.currentValidTime = latestTimestamp(
      ...currents.map((candidate) => candidate.sample.physics?.currentValidTime)
    );
  }
  return result;
}

function weightedRegionalScalar(
  values: Array<{ value: number | undefined; weight: number }>
): number {
  const available = values.filter(
    (entry): entry is { value: number; weight: number } =>
      Number.isFinite(entry.value) && entry.weight > 0
  );
  const total = available.reduce((sum, entry) => sum + entry.weight, 0);
  return total ? available.reduce((sum, entry) => sum + entry.value * entry.weight, 0) / total : 0;
}

function finiteWave(physics: OceanPhysicsObservation | undefined): boolean {
  return Boolean(
    physics &&
    Number.isFinite(physics.significantWaveHeightMeters) &&
    Number.isFinite(physics.meanPeriodSeconds) &&
    Number.isFinite(physics.meanDirectionRadians)
  );
}

function finiteCurrent(physics: OceanPhysicsObservation | undefined): boolean {
  return Boolean(
    physics &&
    Number.isFinite(physics.currentEastMetersPerSecond) &&
    Number.isFinite(physics.currentNorthMetersPerSecond)
  );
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
