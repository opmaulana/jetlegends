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
}

export interface CloudMacroPatch {
  revision: number;
  size: number;
  radiusMeters: number;
  latitude: number;
  longitude: number;
  /** Interleaved low/mid/high coverage bytes. */
  coverage: Uint8Array;
}

/** Bounded observations plus one compact, regular satellite analysis grid. */
export class CloudObservationField {
  private readonly samples = new Map<string, CloudObservation>();
  private grid: CloudObservationGrid | null = null;
  private gridCells = new Map<string, CloudObservation>();
  private revisionValue = 0;
  private patchCache?: { key: string; patch: CloudMacroPatch };

  constructor(
    readonly maximumObservations = 256,
    readonly maximumGridCells = 20_000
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
    this.grid = { ...grid, cells: [] };
    this.gridCells = cells;
    this.revisionValue += 1;
    this.patchCache = undefined;
  }

  remove(key: string): void {
    if (this.samples.delete(key)) this.revisionValue += 1;
  }

  sampleAt(latitude: number, longitude: number, now = Date.now()): CloudObservation | null {
    const gridded = this.sampleGrid(latitude, longitude);
    if (gridded) return gridded;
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

  /** Backward-compatible local query. */
  nearest(latitude: number, longitude: number, now = Date.now()): CloudObservation | null {
    return this.sampleAt(latitude, longitude, now);
  }

  macroPatchAt(
    latitude: number,
    longitude: number,
    radiusMeters: number,
    size = 32
  ): CloudMacroPatch | null {
    if (!this.grid || !this.gridCells.size) return null;
    const boundedSize = Math.max(8, Math.min(64, Math.round(size)));
    const boundedRadius = Math.max(25_000, Math.min(3_200_000, radiusMeters));
    const key = `${this.revisionValue}:${latitude.toFixed(2)}:${longitude.toFixed(2)}:${Math.round(boundedRadius / 25_000)}:${boundedSize}`;
    if (this.patchCache?.key === key) return this.patchCache.patch;
    const coverage = new Uint8Array(boundedSize * boundedSize * 3);
    const latitudeRadius = boundedRadius / 111_132;
    const longitudeRadius =
      boundedRadius / Math.max(20_000, 111_320 * Math.cos((latitude * Math.PI) / 180));
    for (let y = 0; y < boundedSize; y += 1) {
      for (let x = 0; x < boundedSize; x += 1) {
        const sample = this.sampleGrid(
          // PlaneGeometry rotates local +Y toward world -Z; row zero must be
          // geographic north so the macro mask is not mirrored north/south.
          latitude - (((y + 0.5) / boundedSize) * 2 - 1) * latitudeRadius,
          longitude + (((x + 0.5) / boundedSize) * 2 - 1) * longitudeRadius
        );
        const offset = (y * boundedSize + x) * 3;
        coverage[offset] = Math.round((sample?.lowCoverage ?? 0) * 255);
        coverage[offset + 1] = Math.round((sample?.midCoverage ?? 0) * 255);
        coverage[offset + 2] = Math.round((sample?.highCoverage ?? 0) * 255);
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
    return this.samples.size + this.gridCells.size;
  }

  get gridCellCount(): number {
    return this.gridCells.size;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get metadata() {
    return this.grid
      ? {
          provider: this.grid.provider,
          observedAt: this.grid.observedAt,
          generatedAt: this.grid.generatedAt,
          coverage: this.grid.coverage,
          gridStepDegrees: this.grid.gridStepDegrees,
          products: this.grid.products ?? null
        }
      : null;
  }

  private sampleGrid(latitude: number, longitude: number): CloudObservation | null {
    const grid = this.grid;
    if (!grid) return null;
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
      const cell = this.gridCells.get(gridKey(south + row * step, west + column * step, step));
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
