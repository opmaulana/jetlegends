export interface OceanMaskSample {
  coverage: number;
  confidence: number;
  source: "overture-water" | "cesium-water-mask" | "land-mask" | "none";
}

export type OceanMaskSampler = (latitude: number, longitude: number) => OceanMaskSample | null;

/** Geographic ocean authority. Unknown is dry so a local overlay can never cover land. */
export class OceanMaskField {
  private readonly samplers: OceanMaskSampler[] = [];

  addSampler(sampler: OceanMaskSampler): () => void {
    this.samplers.push(sampler);
    return () => {
      const index = this.samplers.indexOf(sampler);
      if (index >= 0) this.samplers.splice(index, 1);
    };
  }

  sampleAt(latitude: number, longitude: number): OceanMaskSample {
    let selected: OceanMaskSample | null = null;
    for (const sampler of this.samplers) {
      const sample = sampler(latitude, longitude);
      if (!sample || !Number.isFinite(sample.coverage)) continue;
      if (!selected || sample.confidence > selected.confidence) selected = sample;
    }
    return selected
      ? {
          ...selected,
          coverage: Math.max(0, Math.min(1, selected.coverage)),
          confidence: Math.max(0, Math.min(1, selected.confidence))
        }
      : { coverage: 0, confidence: 0, source: "none" };
  }
}
