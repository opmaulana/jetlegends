export interface OceanReflectanceSample {
  /** Remote-sensing reflectance at representative blue/green/red bands. */
  rrs443: number;
  rrs560: number;
  rrs665: number;
  chlorophyllMilligramsPerCubicMeter?: number;
  suspendedMatterGramsPerCubicMeter?: number;
  confidence: number;
  source: "copernicus-marine" | "semantic" | "climatology";
  validTime?: string;
}

export interface OceanAppearanceSample extends OceanReflectanceSample {
  linearRgb: readonly [number, number, number];
  turbidity: number;
}

export type OceanAppearanceSampler = (
  latitude: number,
  longitude: number,
  unixTimeSeconds: number
) => OceanReflectanceSample | null;

/** Copernicus-derived spectral appearance with a stable climatology fallback. */
export class OceanAppearanceField {
  private sampler?: OceanAppearanceSampler;

  setSampler(sampler?: OceanAppearanceSampler): void {
    this.sampler = sampler;
  }

  sampleAt(latitude: number, longitude: number, unixTimeSeconds: number): OceanAppearanceSample {
    const reflectance = this.sampler?.(latitude, longitude, unixTimeSeconds) ?? climatology(latitude);
    const blueGreenRatio = Math.max(0.05, reflectance.rrs443) / Math.max(0.0001, reflectance.rrs560);
    const chlorophyll = reflectance.chlorophyllMilligramsPerCubicMeter
      ?? Math.max(0.03, Math.min(35, 0.25 * Math.pow(blueGreenRatio, -2.1)));
    const suspended = reflectance.suspendedMatterGramsPerCubicMeter
      ?? Math.max(0, reflectance.rrs665 * 420);
    const turbidity = Math.max(0, Math.min(1, suspended / 12 + chlorophyll / 45));
    return {
      ...reflectance,
      chlorophyllMilligramsPerCubicMeter: chlorophyll,
      suspendedMatterGramsPerCubicMeter: suspended,
      linearRgb: reflectanceToLinearRgb(reflectance, turbidity),
      turbidity
    };
  }
}

function reflectanceToLinearRgb(
  sample: OceanReflectanceSample,
  turbidity: number
): readonly [number, number, number] {
  const exposure = 22;
  const red = Math.max(0.012, sample.rrs665 * exposure + turbidity * 0.025);
  const green = Math.max(0.045, sample.rrs560 * exposure + turbidity * 0.07);
  const blue = Math.max(0.07, sample.rrs443 * exposure * (1 - turbidity * 0.55));
  const peak = Math.max(red, green, blue, 1);
  return [red / peak, green / peak, blue / peak];
}

function climatology(latitude: number): OceanReflectanceSample {
  const tropical = 1 - Math.min(1, Math.abs(latitude) / 65);
  return {
    rrs443: 0.007 + tropical * 0.005,
    rrs560: 0.0035 + (1 - tropical) * 0.0015,
    rrs665: 0.0007,
    chlorophyllMilligramsPerCubicMeter: 0.18 + (1 - tropical) * 0.35,
    confidence: 0.22,
    source: "climatology"
  };
}
