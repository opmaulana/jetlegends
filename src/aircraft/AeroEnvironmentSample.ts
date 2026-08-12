import type { AtmosphericState as StandardAtmosphereState } from "../world/AtmosphereModel";

export interface AeroEnvironmentSample {
  windWorld: { x: number; y: number; z: number };
  wakeInducedFlowWorld?: { x: number; y: number; z: number };
  wakeRollRateRadiansPerSecond?: number;
  wakeStrength?: number;
  densityKilogramsPerCubicMeter: number;
  pressurePascals: number;
  temperatureKelvin: number;
  speedOfSoundMetersPerSecond: number;
  relativeHumidity: number;
  turbulence: number;
  precipitation: number;
  icingRisk: number;
  source: "atmospheric-flow" | "standard-atmosphere";
}

export function standardAeroEnvironment(
  atmosphere: StandardAtmosphereState,
  windWorld: { x: number; y: number; z: number }
): AeroEnvironmentSample {
  return {
    windWorld,
    densityKilogramsPerCubicMeter: atmosphere.density,
    pressurePascals: atmosphere.pressure,
    temperatureKelvin: atmosphere.temperature,
    speedOfSoundMetersPerSecond: atmosphere.speedOfSound,
    relativeHumidity: 0.35,
    turbulence: 0,
    precipitation: 0,
    icingRisk: 0,
    source: "standard-atmosphere"
  };
}
