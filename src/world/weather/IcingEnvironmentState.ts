export interface IcingEnvironmentState {
  temperatureKelvin: number;
  relativeHumidity: number;
  liquidWaterContentProxy: number;
  precipitation: number;
  icingPotential: number;
  phase: "liquid" | "supercooled-liquid" | "mixed" | "ice" | "none";
}

export function deriveIcingEnvironment(input: {
  temperatureKelvin: number;
  relativeHumidity: number;
  precipitation: number;
  insideCloud: boolean;
  cloudPhase?: "liquid" | "supercooled-liquid" | "mixed" | "ice";
  cloudLiquidWaterContent?: number;
}): IcingEnvironmentState {
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const supercooled =
    clamp((273.15 - input.temperatureKelvin) / 20) * clamp((input.temperatureKelvin - 245.15) / 8);
  const liquidWaterContentProxy = clamp(
    Math.max(
      input.cloudLiquidWaterContent ?? 0,
      input.relativeHumidity * (input.insideCloud ? 0.8 : 0.18) + input.precipitation * 0.35
    )
  );
  const icingPotential = clamp(supercooled * liquidWaterContentProxy);
  const phase =
    !input.insideCloud && input.precipitation < 0.05
      ? "none"
      : (input.cloudPhase ??
        (input.temperatureKelvin > 273.15
          ? "liquid"
          : input.temperatureKelvin < 253.15
            ? "ice"
            : "mixed"));
  return {
    temperatureKelvin: input.temperatureKelvin,
    relativeHumidity: clamp(input.relativeHumidity),
    liquidWaterContentProxy,
    precipitation: clamp(input.precipitation),
    icingPotential,
    phase
  };
}
