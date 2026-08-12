export interface CloudObservation {
  latitude: number;
  longitude: number;
  observedAt: string;
  lowCoverage: number;
  midCoverage: number;
  highCoverage: number;
  opticalThickness: number;
  cloudTopTemperatureKelvin?: number;
  motionEastMetersPerSecond?: number;
  motionNorthMetersPerSecond?: number;
  confidence: number;
  source: string;
}

/** Small resident set of satellite/model cloud analyses. */
export class CloudObservationField {
  private readonly samples = new Map<string, CloudObservation>();

  install(key: string, observation: CloudObservation): void {
    this.samples.set(key, sanitize(observation));
  }

  remove(key: string): void {
    this.samples.delete(key);
  }

  nearest(latitude: number, longitude: number, now = Date.now()): CloudObservation | null {
    let selected: CloudObservation | null = null;
    let score = -Infinity;
    for (const sample of this.samples.values()) {
      const distance = Math.hypot(
        (sample.latitude - latitude) * 111_132,
        (sample.longitude - longitude) * 111_320 * Math.cos(latitude * Math.PI / 180)
      );
      const age = Math.max(0, now - Date.parse(sample.observedAt)) / 1_000;
      const candidate = sample.confidence * Math.exp(-distance / 120_000) * Math.exp(-age / 7_200);
      if (candidate > score) {
        score = candidate;
        selected = sample;
      }
    }
    return selected;
  }

  get count(): number {
    return this.samples.size;
  }
}

function sanitize(sample: CloudObservation): CloudObservation {
  const clamp = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  return {
    ...sample,
    lowCoverage: clamp(sample.lowCoverage),
    midCoverage: clamp(sample.midCoverage),
    highCoverage: clamp(sample.highCoverage),
    opticalThickness: Math.max(0, Number.isFinite(sample.opticalThickness) ? sample.opticalThickness : 0),
    confidence: clamp(sample.confidence)
  };
}
