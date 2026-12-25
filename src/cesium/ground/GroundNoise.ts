/**
 * The ground shader's gradient noise, mirrored on the CPU.
 *
 * The GLSL in `GroundShadingShaders` evaluates exactly this function per
 * pixel; this copy exists so the constants that scale it (how steep its
 * gradient is on average, how its values are distributed) are measured from
 * the same function rather than guessed. Float64 here and float32 on the GPU
 * give different individual values from the hash, but the same statistics.
 *
 * Lattice coordinates are taken modulo {@link NOISE_PERIOD}, so the noise
 * tiles with that period and a shader can wrap its domain without a seam.
 */

export const NOISE_PERIOD = 256;

function fract(value: number): number {
  return value - Math.floor(value);
}

function mod(value: number, period: number): number {
  return value - period * Math.floor(value / period);
}

/** Dave Hoskins' hash33, returning a gradient in [-1, 1]^3. */
export function hash33(x: number, y: number, z: number): [number, number, number] {
  x = mod(x, NOISE_PERIOD);
  y = mod(y, NOISE_PERIOD);
  z = mod(z, NOISE_PERIOD);
  let px = fract(x * 0.1031);
  let py = fract(y * 0.103);
  let pz = fract(z * 0.0973);
  const d = px * (py + 33.33) + py * (px + 33.33) + pz * (pz + 33.33);
  px += d;
  py += d;
  pz += d;
  return [
    fract((px + py) * pz) * 2 - 1,
    fract((px + px) * py) * 2 - 1,
    fract((py + px) * px) * 2 - 1
  ];
}

/** Quintic gradient noise and its gradient (Quilez): [value, dx, dy, dz]. */
export function noised(x: number, y: number, z: number): [number, number, number, number] {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const dux = 30 * fx * fx * (fx * (fx - 2) + 1);
  const duy = 30 * fy * fy * (fy * (fy - 2) + 1);
  const duz = 30 * fz * fz * (fz * (fz - 2) + 1);
  const g = (cx: number, cy: number, cz: number) => hash33(ix + cx, iy + cy, iz + cz);
  const ga = g(0, 0, 0);
  const gb = g(1, 0, 0);
  const gc = g(0, 1, 0);
  const gd = g(1, 1, 0);
  const ge = g(0, 0, 1);
  const gf = g(1, 0, 1);
  const gg = g(0, 1, 1);
  const gh = g(1, 1, 1);
  const dot = (gr: number[], ox: number, oy: number, oz: number) =>
    gr[0] * (fx - ox) + gr[1] * (fy - oy) + gr[2] * (fz - oz);
  const va = dot(ga, 0, 0, 0);
  const vb = dot(gb, 1, 0, 0);
  const vc = dot(gc, 0, 1, 0);
  const vd = dot(gd, 1, 1, 0);
  const ve = dot(ge, 0, 0, 1);
  const vf = dot(gf, 1, 0, 1);
  const vg = dot(gg, 0, 1, 1);
  const vh = dot(gh, 1, 1, 1);
  const k = -va + vb + vc - vd + ve - vf - vg + vh;
  const value =
    va +
    ux * (vb - va) +
    uy * (vc - va) +
    uz * (ve - va) +
    ux * uy * (va - vb - vc + vd) +
    uy * uz * (va - vc - ve + vg) +
    uz * ux * (va - vb - ve + vf) +
    k * ux * uy * uz;
  const gradient = [0, 1, 2].map(
    (axis) =>
      ga[axis] +
      ux * (gb[axis] - ga[axis]) +
      uy * (gc[axis] - ga[axis]) +
      uz * (ge[axis] - ga[axis]) +
      ux * uy * (ga[axis] - gb[axis] - gc[axis] + gd[axis]) +
      uy * uz * (ga[axis] - gc[axis] - ge[axis] + gg[axis]) +
      uz * ux * (ga[axis] - gb[axis] - ge[axis] + gf[axis]) +
      (-ga[axis] + gb[axis] + gc[axis] - gd[axis] + ge[axis] - gf[axis] - gg[axis] + gh[axis]) *
        ux *
        uy *
        uz
  );
  // Derivative of the interpolant weights (the `du` terms).
  gradient[0] +=
    dux * (vb - va + uy * (va - vb - vc + vd) + uz * (va - vb - ve + vf) + uy * uz * k);
  gradient[1] +=
    duy * (vc - va + uz * (va - vc - ve + vg) + ux * (va - vb - vc + vd) + uz * ux * k);
  gradient[2] +=
    duz * (ve - va + ux * (va - vb - ve + vf) + uy * (va - vc - ve + vg) + ux * uy * k);
  return [value, gradient[0], gradient[1], gradient[2]];
}

/** Cheap deterministic generator for sampling statistics. */
export function mulberry(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
