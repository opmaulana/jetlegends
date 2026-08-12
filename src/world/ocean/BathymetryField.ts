export type BathymetrySource = "semantic" | "cesium-world-bathymetry" | "gebco" | "estimated";

export interface BathymetrySample {
  /** Positive depth below mean sea level, metres. */
  depthMeters: number;
  /** Local seabed gradient, rise/run. */
  slope: number;
  /** 0 abyssal, 1 shallow continental shelf/coastal water. */
  shelfFactor: number;
  confidence: number;
  source: BathymetrySource;
}

export type BathymetrySampler = (latitude: number, longitude: number) => BathymetrySample | null;

const PRIORITY: Readonly<Record<BathymetrySource, number>> = {
  semantic: 4,
  "cesium-world-bathymetry": 3,
  gebco: 2,
  estimated: 1
};

/** Synchronous cache-facing field; network sampling belongs to providers. */
export class BathymetryField {
  private readonly samplers = new Map<BathymetrySource, BathymetrySampler>();

  setSampler(source: BathymetrySource, sampler?: BathymetrySampler): void {
    if (sampler) this.samplers.set(source, sampler);
    else this.samplers.delete(source);
  }

  sampleAt(latitude: number, longitude: number): BathymetrySample {
    let selected: BathymetrySample | null = null;
    for (const [source, sampler] of this.samplers) {
      const value = sampler(latitude, longitude);
      if (!value) continue;
      const candidate = sanitize(value, source);
      if (!selected || PRIORITY[source] > PRIORITY[selected.source]) selected = candidate;
    }
    return selected ?? {
      depthMeters: 3_800,
      slope: 0,
      shelfFactor: 0,
      confidence: 0.1,
      source: "estimated"
    };
  }
}

function sanitize(sample: BathymetrySample, source: BathymetrySource): BathymetrySample {
  const clamp = (value: number, min: number, max: number, fallback = min) =>
    Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const depthMeters = clamp(sample.depthMeters, 0, 12_000, 3_800);
  return {
    depthMeters,
    slope: clamp(sample.slope, 0, 10),
    shelfFactor: Number.isFinite(sample.shelfFactor)
      ? clamp(sample.shelfFactor, 0, 1)
      : 1 - smoothstep(depthMeters, 80, 1_200),
    confidence: clamp(sample.confidence, 0, 1),
    source
  };
}

function smoothstep(value: number, edge0: number, edge1: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}
