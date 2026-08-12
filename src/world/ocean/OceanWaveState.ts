export interface OceanWaveComponent {
  directionRadians: number;
  wavelengthMeters: number;
  amplitudeMeters: number;
  phaseRadians: number;
  steepness: number;
}

export interface OceanWaveObservation {
  significantWaveHeightMeters: number;
  meanPeriodSeconds: number;
  meanDirectionRadians: number;
  windSpeedMetersPerSecond: number;
}

/** Deterministic compact spectrum suitable for CPU physics and GPU uniforms. */
export class OceanWaveState {
  readonly components: readonly OceanWaveComponent[];

  constructor(observation: OceanWaveObservation, seed = 0) {
    const height = Math.max(0.05, Math.min(18, observation.significantWaveHeightMeters));
    const period = Math.max(1.5, Math.min(24, observation.meanPeriodSeconds));
    const baseWavelength = 9.81 * period * period / (Math.PI * 2);
    const fractions = [0.34, 0.25, 0.18, 0.13, 0.1];
    this.components = fractions.map((fraction, index) => {
      const jitter = hash(seed + index * 17.31) - 0.5;
      const wavelengthMeters = baseWavelength * (0.45 + index * 0.31 + jitter * 0.12);
      const amplitudeMeters = height * 0.25 * fraction;
      return {
        directionRadians: observation.meanDirectionRadians + jitter * 0.55,
        wavelengthMeters,
        amplitudeMeters,
        phaseRadians: hash(seed + index * 91.7) * Math.PI * 2,
        steepness: Math.min(0.75, amplitudeMeters * Math.PI * 2 / Math.max(1, wavelengthMeters))
      };
    });
  }

  heightAt(eastMeters: number, northMeters: number, timeSeconds: number): number {
    let height = 0;
    for (const wave of this.components) {
      const k = Math.PI * 2 / wave.wavelengthMeters;
      const omega = Math.sqrt(9.81 * k);
      const along = Math.sin(wave.directionRadians) * eastMeters
        + Math.cos(wave.directionRadians) * northMeters;
      height += wave.amplitudeMeters * Math.sin(k * along - omega * timeSeconds + wave.phaseRadians);
    }
    return height;
  }
}

function hash(value: number): number {
  const sine = Math.sin(value * 12.9898) * 43_758.5453;
  return sine - Math.floor(sine);
}
