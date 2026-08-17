export type CloudPhase = "liquid" | "supercooled-liquid" | "mixed" | "ice";

export interface CloudObservation {
  latitude: number;
  longitude: number;
  observedAt: string;
  lowCoverage: number;
  midCoverage: number;
  highCoverage: number;
  opticalThickness: number;
  cloudTopHeightMetersMSL?: number;
  cloudTopPressureHectopascals?: number;
  cloudTopTemperatureKelvin?: number;
  cloudBaseHeightMetersMSL?: number;
  cloudBaseSource?: "observed" | "nwp-inferred" | "weather-inferred";
  phase?: CloudPhase;
  particleRadiusMicrometers?: number;
  motionEastMetersPerSecond?: number;
  motionNorthMetersPerSecond?: number;
  horizontalResolutionMeters?: number;
  confidence: number;
  source: string;
  product?: string;
  provider?: string;
  satellite?: string;
  observedFields?: readonly string[];
  inferredFields?: readonly string[];
}

export interface CloudObservationGrid {
  schemaVersion: number;
  provider: string;
  source: string;
  observedAt: string;
  generatedAt: string;
  coverage: readonly [west: number, south: number, east: number, north: number];
  gridStepDegrees: number;
  products?: Record<string, unknown>;
  cells: CloudObservation[];
  regionId?: string;
}

export interface CloudMacroPatch {
  revision: number;
  size: number;
  radiusMeters: number;
  latitude: number;
  longitude: number;
  /**
   * Interleaved low/mid/high coverage bytes plus an opaque alpha. The alpha is
   * carried only because RGBA is the layout WebGL2 can actually allocate for a
   * data texture; the shader still reads coverage from `.rgb`.
   */
  coverage: Uint8Array;
}

interface ResidentCloudGrid {
  id: string;
  grid: Omit<CloudObservationGrid, "cells">;
  cells: Map<string, CloudObservation>;
  lastUsedMilliseconds: number;
}

/** Bounded observations plus one compact, regular satellite analysis grid. */
export class CloudObservationField {
  private readonly samples = new Map<string, CloudObservation>();
  private readonly grids = new Map<string, ResidentCloudGrid>();
  private revisionValue = 0;
  private patchCache?: { key: string; patch: CloudMacroPatch };

  constructor(
    readonly maximumObservations = 256,
    readonly maximumGridCells = 20_000,
    readonly maximumResidentGrids = 4
  ) {}

  install(key: string, observation: CloudObservation): void {
    this.samples.delete(key);
    this.samples.set(key, sanitize(observation));
    while (this.samples.size > this.maximumObservations) {
      this.samples.delete(this.samples.keys().next().value!);
    }
    this.revisionValue += 1;
    this.patchCache = undefined;
  }

  installGrid(grid: CloudObservationGrid): void {
    if (!Number.isFinite(Date.parse(grid.observedAt)))
      throw new Error("Cloud grid timestamp is invalid.");
    if (!(grid.gridStepDegrees > 0) || grid.cells.length > this.maximumGridCells)
      throw new Error("Cloud observation grid is invalid or exceeds its resident-cell budget.");
    const cells = new Map<string, CloudObservation>();
    for (const cell of grid.cells) {
      const sanitized = sanitize(cell);
      cells.set(gridKey(sanitized.latitude, sanitized.longitude, grid.gridStepDegrees), sanitized);
    }
    const id = grid.regionId?.trim() || `${grid.provider}:${grid.source}`;
    const { cells: _unusedCells, ...descriptor } = grid;
    void _unusedCells;
    this.grids.delete(id);
    this.grids.set(id, {
      id,
      grid: descriptor,
      cells,
      lastUsedMilliseconds: Date.now()
    });
    while (this.grids.size > this.maximumResidentGrids) {
      const oldest = [...this.grids.values()].sort(
        (left, right) => left.lastUsedMilliseconds - right.lastUsedMilliseconds
      )[0];
      if (!oldest) break;
      this.grids.delete(oldest.id);
    }
    this.revisionValue += 1;
    this.patchCache = undefined;
  }

  remove(key: string): void {
    if (this.samples.delete(key)) this.revisionValue += 1;
  }

  sampleAt(latitude: number, longitude: number, now = Date.now()): CloudObservation | null {
    const gridded = this.sampleCandidatesAt(latitude, longitude, now);
    if (gridded.length) return gridded[0];
    let selected: CloudObservation | null = null;
    let score = -Infinity;
    for (const sample of this.samples.values()) {
      const distance = approximateDistance(latitude, longitude, sample.latitude, sample.longitude);
      const age = Math.max(0, now - Date.parse(sample.observedAt)) / 1_000;
      const candidate = sample.confidence * Math.exp(-distance / 120_000) * Math.exp(-age / 7_200);
      if (candidate > score) {
        score = candidate;
        selected = sample;
      }
    }
    return selected;
  }

  /** All physical candidates at a point, ranked without choosing provider policy. */
  sampleCandidatesAt(
    latitude: number,
    longitude: number,
    now = Date.now()
  ): readonly CloudObservation[] {
    const candidates: Array<{ observation: CloudObservation; score: number }> = [];
    for (const resident of this.grids.values()) {
      const observation = this.sampleGrid(resident, latitude, longitude);
      if (!observation) continue;
      resident.lastUsedMilliseconds = now;
      const ageSeconds = Math.max(0, now - Date.parse(observation.observedAt)) / 1_000;
      const completeness = observationCompleteness(observation);
      candidates.push({
        observation,
        score: observation.confidence * completeness * Math.exp(-ageSeconds / 10_800)
      });
    }
    return candidates
      .sort((left, right) => right.score - left.score)
      .map((candidate) => candidate.observation);
  }

  /** Backward-compatible local query. */
  nearest(latitude: number, longitude: number, now = Date.now()): CloudObservation | null {
    return this.sampleAt(latitude, longitude, now);
  }

  macroPatchAt(
    latitude: number,
    longitude: number,
    radiusMeters: number,
    size = 32,
    sampler: (latitude: number, longitude: number) => CloudObservation | null = (
      sampleLatitude,
      sampleLongitude
    ) => this.sampleAt(sampleLatitude, sampleLongitude)
  ): CloudMacroPatch | null {
    if (!this.grids.size) return null;
    const boundedSize = Math.max(8, Math.min(64, Math.round(size)));
    const boundedRadius = Math.max(25_000, Math.min(3_200_000, radiusMeters));
    const key = `${this.revisionValue}:${latitude.toFixed(2)}:${longitude.toFixed(2)}:${Math.round(boundedRadius / 25_000)}:${boundedSize}`;
    if (this.patchCache?.key === key) return this.patchCache.patch;
    const coverage = new Uint8Array(boundedSize * boundedSize * 4);
    const latitudeRadius = boundedRadius / 111_132;
    const longitudeRadius =
      boundedRadius / Math.max(20_000, 111_320 * Math.cos((latitude * Math.PI) / 180));
    for (let y = 0; y < boundedSize; y += 1) {
      for (let x = 0; x < boundedSize; x += 1) {
        const sample = sampler(
          // PlaneGeometry rotates local +Y toward world -Z; row zero must be
          // geographic north so the macro mask is not mirrored north/south.
          latitude - (((y + 0.5) / boundedSize) * 2 - 1) * latitudeRadius,
          longitude + (((x + 0.5) / boundedSize) * 2 - 1) * longitudeRadius
        );
        const offset = (y * boundedSize + x) * 4;
        coverage[offset] = Math.round((sample?.lowCoverage ?? 0) * 255);
        coverage[offset + 1] = Math.round((sample?.midCoverage ?? 0) * 255);
        coverage[offset + 2] = Math.round((sample?.highCoverage ?? 0) * 255);
        coverage[offset + 3] = 255;
      }
    }
    const patch = {
      revision: this.revisionValue,
      size: boundedSize,
      radiusMeters: boundedRadius,
      latitude,
      longitude,
      coverage
    };
    this.patchCache = { key, patch };
    return patch;
  }

  get count(): number {
    return this.samples.size + this.gridCellCount;
  }

  get gridCellCount(): number {
    return [...this.grids.values()].reduce((sum, resident) => sum + resident.cells.size, 0);
  }

  get residentGridCount(): number {
    return this.grids.size;
  }

  get residentGridIds(): readonly string[] {
    return [...this.grids.keys()];
  }

  get revision(): number {
    return this.revisionValue;
  }

  get metadata() {
    const resident = [...this.grids.values()].at(-1);
    return resident
      ? {
          provider: resident.grid.provider,
          observedAt: resident.grid.observedAt,
          generatedAt: resident.grid.generatedAt,
          coverage: resident.grid.coverage,
          gridStepDegrees: resident.grid.gridStepDegrees,
          products: resident.grid.products ?? null,
          regionId: resident.id
        }
      : null;
  }

  metadataFor(source: string) {
    const resident = [...this.grids.values()].find(
      (entry) =>
        entry.grid.provider === source || entry.id === source || entry.grid.source === source
    );
    return resident
      ? {
          provider: resident.grid.provider,
          observedAt: resident.grid.observedAt,
          generatedAt: resident.grid.generatedAt,
          coverage: resident.grid.coverage,
          gridStepDegrees: resident.grid.gridStepDegrees,
          products: resident.grid.products ?? null,
          regionId: resident.id
        }
      : null;
  }

  removeGrid(id: string): void {
    if (this.grids.delete(id)) {
      this.revisionValue += 1;
      this.patchCache = undefined;
    }
  }

  private sampleGrid(
    resident: ResidentCloudGrid,
    latitude: number,
    longitude: number
  ): CloudObservation | null {
    const grid = resident.grid;
    const [west, south, east, north] = grid.coverage;
    if (latitude < south || latitude > north || longitude < west || longitude > east) return null;
    const step = grid.gridStepDegrees;
    const x = (longitude - west) / step;
    const y = (latitude - south) / step;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.min(Math.round((east - west) / step), x0 + 1);
    const y1 = Math.min(Math.round((north - south) / step), y0 + 1);
    const candidates = [
      [x0, y0, (1 - (x - x0)) * (1 - (y - y0))],
      [x1, y0, (x - x0) * (1 - (y - y0))],
      [x0, y1, (1 - (x - x0)) * (y - y0)],
      [x1, y1, (x - x0) * (y - y0)]
    ] as const;
    const weighted = candidates.flatMap(([column, row, weight]) => {
      const cell = resident.cells.get(gridKey(south + row * step, west + column * step, step));
      return cell && weight > 0 ? [{ cell, weight }] : [];
    });
    if (!weighted.length) return null;
    const total = weighted.reduce((sum, entry) => sum + entry.weight, 0);
    const number = (property: keyof CloudObservation) => {
      const available = weighted.filter(({ cell }) => Number.isFinite(cell[property]));
      const divisor = available.reduce((sum, entry) => sum + entry.weight, 0);
      return divisor
        ? available.reduce((sum, entry) => sum + Number(entry.cell[property]) * entry.weight, 0) /
            divisor
        : undefined;
    };
    const strongest = weighted.reduce((best, entry) => (entry.weight > best.weight ? entry : best));
    const result: CloudObservation = {
      ...strongest.cell,
      latitude,
      longitude,
      provider: strongest.cell.provider ?? grid.provider,
      satellite: strongest.cell.satellite ?? grid.provider,
      lowCoverage: number("lowCoverage") ?? 0,
      midCoverage: number("midCoverage") ?? 0,
      highCoverage: number("highCoverage") ?? 0,
      opticalThickness: number("opticalThickness") ?? 0,
      confidence: Math.max(0, Math.min(1, (number("confidence") ?? 0) * Math.min(1, total))),
      phase: weighted
        .filter(({ cell }) => cell.phase)
        .sort((left, right) => right.weight - left.weight)[0]?.cell.phase
    };
    for (const property of [
      "cloudTopHeightMetersMSL",
      "cloudTopPressureHectopascals",
      "cloudTopTemperatureKelvin",
      "cloudBaseHeightMetersMSL",
      "particleRadiusMicrometers",
      "motionEastMetersPerSecond",
      "motionNorthMetersPerSecond",
      "horizontalResolutionMeters"
    ] as const) {
      const value = number(property);
      if (value !== undefined) result[property] = value;
      else delete result[property];
    }
    return result;
  }
}

function sanitize(sample: CloudObservation): CloudObservation {
  const clamp = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0);
  return {
    ...sample,
    lowCoverage: clamp(sample.lowCoverage),
    midCoverage: clamp(sample.midCoverage),
    highCoverage: clamp(sample.highCoverage),
    opticalThickness: Math.max(
      0,
      Number.isFinite(sample.opticalThickness) ? sample.opticalThickness : 0
    ),
    confidence: clamp(sample.confidence)
  };
}

function observationCompleteness(sample: CloudObservation): number {
  if (sample.observedFields?.length) {
    const physical = [
      "cloud-mask",
      "cloud-top-height",
      "cloud-top-temperature",
      "cloud-top-pressure",
      "cloud-phase",
      "cloud-optical-depth"
    ];
    const observed = physical.filter((field) => sample.observedFields!.includes(field)).length;
    return 0.55 + (observed / physical.length) * 0.45;
  }
  const optional = [
    sample.cloudTopHeightMetersMSL,
    sample.cloudTopTemperatureKelvin,
    sample.cloudTopPressureHectopascals,
    sample.phase,
    sample.opticalThickness
  ];
  return 0.55 + (optional.filter((value) => value !== undefined).length / optional.length) * 0.45;
}

function gridKey(latitude: number, longitude: number, step: number): string {
  return `${Math.round(latitude / step)}:${Math.round(longitude / step)}`;
}

function approximateDistance(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const latitude = ((aLat + bLat) * 0.5 * Math.PI) / 180;
  return Math.hypot(
    (aLat - bLat) * 111_132,
    (((aLon - bLon + 540) % 360) - 180) * 111_320 * Math.cos(latitude)
  );
}
