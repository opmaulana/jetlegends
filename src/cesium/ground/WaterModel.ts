import { NOISE_PERIOD } from "./GroundNoise";

/**
 * The sea state the water shader draws, from the wind.
 *
 * Seen from an aircraft, the ocean is mostly statistics: individual waves
 * shrink below a pixel within a few kilometres, and what remains is how the
 * slopes are distributed. That distribution is measured: Cox and Munk (1954)
 * found the mean square slope of the sea rises linearly with wind speed, and
 * it sets how wide the sun's glitter path spreads. Monahan and O'Muircheartaigh
 * (1980) found the fraction of the sea covered in whitecaps rises with
 * roughly the cube of it. The shader resolves three octaves of waves where a
 * pixel is small enough to see them, and folds the rest, plus any octave a
 * pixel is too large for, into the microfacet roughness, so the sea keeps the
 * right total slope at every distance without shimmering.
 */

export interface WaveOctave {
  wavelengthMeters: number;
  /** Share of the total mean square slope this octave carries. */
  slopeShare: number;
}

/** Swell, wind sea and chop. The remaining slope variance is sub-pixel roughness. */
export const WAVE_OCTAVES: readonly WaveOctave[] = [
  { wavelengthMeters: 52, slopeShare: 0.3 },
  { wavelengthMeters: 15, slopeShare: 0.2 },
  { wavelengthMeters: 4.4, slopeShare: 0.12 }
];

/** Scale of the noise that breaks whitecaps into patches. */
export const FOAM_WAVELENGTH_METERS = 9;

/**
 * RMS magnitude of the noise gradient within a tangent plane, measured from
 * `GroundNoise.noised` (400,000 samples). Divides it out so an octave's slope
 * is set by its share alone.
 */
export const NOISE_TANGENT_GRADIENT_RMS = 0.7047;

/**
 * Quantiles of the foam crest field `0.55 n(swell) + 0.45 n(foam)`: the
 * threshold above which the given fraction of the sea is covered. Measured
 * from `GroundNoise.noised` (400,000 samples).
 */
export const FOAM_CREST_QUANTILES: readonly (readonly [coverage: number, threshold: number])[] = [
  [0.001, 0.4091],
  [0.003, 0.3658],
  [0.01, 0.3131],
  [0.02, 0.2778],
  [0.04, 0.2379],
  [0.07, 0.2012],
  [0.1, 0.175],
  [0.15, 0.1419],
  [0.2, 0.1155],
  [0.3, 0.0723]
];

const GRAVITY = 9.81;

/** Cox and Munk's clean-surface mean square slope for wind at 12.5 m, m/s. */
export function coxMunkMeanSquareSlope(windSpeed: number): number {
  return 0.003 + 0.00512 * Math.max(0, windSpeed);
}

/** Monahan and O'Muircheartaigh's whitecap coverage, capped for storm seas. */
export function whitecapCoverage(windSpeed: number): number {
  return Math.min(0.2, 3.84e-6 * Math.pow(Math.max(0, windSpeed), 3.41));
}

/** Crest threshold that whitens `coverage` of the sea; 1 means no foam. */
export function foamThreshold(coverage: number): number {
  const table = FOAM_CREST_QUANTILES;
  if (coverage < table[0][0]) return 1;
  if (coverage >= table[table.length - 1][0]) return table[table.length - 1][1];
  for (let index = 1; index < table.length; index += 1) {
    const [c1, t1] = table[index];
    if (coverage <= c1) {
      const [c0, t0] = table[index - 1];
      const t = (Math.log(coverage) - Math.log(c0)) / (Math.log(c1) - Math.log(c0));
      return t0 + (t1 - t0) * t;
    }
  }
  return table[table.length - 1][1];
}

/** Deep-water phase speed of a wave, m/s. */
export function phaseSpeed(wavelengthMeters: number): number {
  return Math.sqrt((GRAVITY * wavelengthMeters) / (2 * Math.PI));
}

export interface SeaState {
  /** Per resolved octave: noise gradient to slope. */
  octaveSlopeScales: [number, number, number];
  /** Mean square slope no octave resolves: the minimum roughness. */
  residualMeanSquareSlope: number;
  /** Extra compression of the noise along the wind; crests run across it. */
  windStretch: number;
  whitecapCoverage: number;
  foamThreshold: number;
}

export function seaState(windSpeed: number): SeaState {
  const meanSquareSlope = coxMunkMeanSquareSlope(windSpeed);
  const scales = WAVE_OCTAVES.map(
    (octave) => Math.sqrt(octave.slopeShare * meanSquareSlope) / NOISE_TANGENT_GRADIENT_RMS
  ) as [number, number, number];
  const resolvedShare = WAVE_OCTAVES.reduce((sum, octave) => sum + octave.slopeShare, 0);
  const coverage = whitecapCoverage(windSpeed);
  const calm = Math.min(1, Math.max(0, (windSpeed - 2) / 8));
  return {
    octaveSlopeScales: scales,
    residualMeanSquareSlope: (1 - resolvedShare) * meanSquareSlope,
    windStretch: 0.8 * calm * calm * (3 - 2 * calm),
    whitecapCoverage: coverage,
    foamThreshold: foamThreshold(coverage)
  };
}

export type Vector3Like = { x: number; y: number; z: number };

/**
 * Where an octave's noise lattice sits for a camera at `camera` (Earth-fixed
 * metres), after the waves have travelled for `seconds`.
 *
 * The shader evaluates `base + S(rel) / wavelength` for a fragment `rel`
 * metres from the camera, with S the stretch along the wind. Forming the
 * absolute part here in double precision, wrapped to the noise period, keeps
 * the lattice exact on the GPU anywhere on Earth: float32 cannot resolve a
 * five-metre wave against a six-million-metre coordinate.
 */
export function octaveBase(
  camera: Vector3Like,
  drift: Vector3Like,
  seconds: number,
  wind: Vector3Like,
  stretch: number,
  wavelengthMeters: number,
  out: Vector3Like
): Vector3Like {
  const x = camera.x - drift.x * seconds;
  const y = camera.y - drift.y * seconds;
  const z = camera.z - drift.z * seconds;
  const along = (x * wind.x + y * wind.y + z * wind.z) * stretch;
  out.x = wrap((x + wind.x * along) / wavelengthMeters);
  out.y = wrap((y + wind.y * along) / wavelengthMeters);
  out.z = wrap((z + wind.z * along) / wavelengthMeters);
  return out;
}

function wrap(value: number): number {
  return value - NOISE_PERIOD * Math.floor(value / NOISE_PERIOD);
}
