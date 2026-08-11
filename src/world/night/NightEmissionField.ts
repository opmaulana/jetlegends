export interface NightEmissionSample {
  intensity: number;
  source: "radiance" | "building-density" | "population" | "none";
}

export interface NightEmissionField {
  sample(latitude: number, longitude: number): Promise<NightEmissionSample>;
}

/** Numerical fallback only; it never reads rendered imagery or Google pixels. */
export class SemanticNightEmissionField implements NightEmissionField {
  constructor(
    private readonly buildingDensity: (latitude: number, longitude: number) => number,
    private readonly populationDensity: (latitude: number, longitude: number) => Promise<number>
  ) {}

  async sample(latitude: number, longitude: number): Promise<NightEmissionSample> {
    const buildings = Math.max(0, this.buildingDensity(latitude, longitude));
    if (buildings > 0) {
      return {
        intensity: Math.min(1, Math.log1p(buildings) / Math.log(501)),
        source: "building-density"
      };
    }
    const population = await this.populationDensity(latitude, longitude);
    if (population > 0) {
      return {
        intensity: Math.min(1, Math.log1p(population) / Math.log(20_001)),
        source: "population"
      };
    }
    return { intensity: 0, source: "none" };
  }
}
