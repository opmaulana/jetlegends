import { PerlinNoise } from "../utils/noise";

export { mercatorMetersPerPixel } from "./GeoCoordinates";

/**
 * Slope-conditioned procedural super-resolution for real DEM data.
 *
 * A DEM level only resolves detail down to its own pixel size. Sampling a
 * coarse level and stopping there gives smooth, rubbery mountains; sampling it
 * and adding unconditioned noise gives lumpy deserts and a runway you cannot
 * land on. The model here adds only the detail the source level provably
 * *cannot* carry, and scales it by the local terrain gradient:
 *
 *   Height = Bilinear(DEM_macro) + Noise(lat, lon) * SlopeFactor(DEM_macro)
 *
 * Two properties make this safe to feed straight into ground collision:
 *
 * 1. **Flat stays flat.** Amplitude is proportional to the measured slope, so
 *    plains, lake beds and airfield aprons receive ~0 m of synthetic relief.
 *    Only ground that is genuinely steep in the real data gets rock detail.
 *
 * 2. **Coarse converges to fine.** The detail field is one fixed function of
 *    (lat, lon). A level with pixel size M can only resolve wavelengths above
 *    the Nyquist limit ~2M, so we synthesise octaves *below* M and no others.
 *    When a finer real tile streams in, M shrinks, the octaves it now resolves
 *    stop being synthesised — and are replaced by real data of comparable
 *    magnitude. The height therefore converges as tiles arrive instead of
 *    jumping, which is what keeps geometry from popping under the aircraft.
 */

const METERS_PER_DEG_LAT = 111_320;

/**
 * Fraction of `slope * wavelength` used as the amplitude of each synthesised
 * octave. Tuned so a 30% grade at zoom 5 (~4.9 km pixels) produces a few
 * hundred metres of ridge structure — visible mountain shape, well under the
 * real sub-pixel relief of the Himalaya, and invisible on flat ground.
 */
const ROUGHNESS = 0.12;

/** Octaves beyond this add sub-metre detail at flight speeds. Not worth the cost. */
const MAX_OCTAVES = 6;

/**
 * Slope at which the detail amplitude saturates. Above ~45° the terrain is
 * cliff-like and the linear slope term would otherwise run away.
 */
const SLOPE_SATURATION = 1.0;

const detailNoise = new PerlinNoise(90_218);

/**
 * Amplitude multiplier for a measured terrain gradient. Zero on the flat,
 * rising linearly and saturating on cliffs.
 */
export function slopeFactor(slope: number): number {
  return Math.min(Math.abs(slope), SLOPE_SATURATION);
}

/**
 * Synthetic relief, metres, for detail the source DEM level cannot resolve.
 *
 * @param latDeg    Sample latitude.
 * @param lonDeg    Sample longitude.
 * @param slope     Terrain gradient measured from the source DEM, m/m.
 * @param sourceMpp Ground pixel size of the DEM level that supplied the macro
 *                  height, metres. Detail is synthesised only *below* this.
 * @param targetMpp Ground pixel size we want to present, metres. Detail stops
 *                  here — finer than this is below what the mesh can show.
 */
export function proceduralDetail(
  latDeg: number,
  lonDeg: number,
  slope: number,
  sourceMpp: number,
  targetMpp: number
): number {
  const factor = slopeFactor(slope);
  if (factor <= 0 || !Number.isFinite(sourceMpp)) return 0;

  // Nothing to add: the source level already resolves everything we want.
  const finest = Math.max(targetMpp, 1);
  if (sourceMpp <= finest) return 0;

  // Isotropic local metres, so octave wavelengths mean the same thing at every
  // latitude. Longitude degrees shrink toward the poles; latitude degrees do not.
  const x = lonDeg * METERS_PER_DEG_LAT * Math.cos((latDeg * Math.PI) / 180);
  const y = latDeg * METERS_PER_DEG_LAT;

  let sum = 0;
  let wavelength = sourceMpp;
  for (let octave = 0; octave < MAX_OCTAVES && wavelength > finest; octave += 1) {
    const amplitude = ROUGHNESS * factor * wavelength;
    sum += amplitude * detailNoise.noise2D(x / wavelength, y / wavelength);
    wavelength *= 0.5;
  }

  return sum;
}
