export class PerlinNoise {
  private p = new Uint8Array(512);

  constructor(seed = 0) {
    // Initialize permutation table with a repeatable sequence
    const permutation = Array.from({ length: 256 }, (_, i) => i);
    // Simple LCG shuffle based on seed
    let s = seed;
    const random = () => {
      s = (s * 9301 + 49297) % 233280;
      return s / 233280;
    };
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      const temp = permutation[i];
      permutation[i] = permutation[j];
      permutation[j] = temp;
    }
    for (let i = 0; i < 256; i++) {
      this.p[i] = this.p[i + 256] = permutation[i];
    }
  }

  /** 2D Perlin noise — delegates to noise3D with z=0 for the same permutation quality. */
  noise2D(x: number, y: number): number {
    return this.noise3D(x, y, 0);
  }

  noise3D(x: number, y: number, z: number): number {
    const X = Math.floor(x) & 255;
    const Y = Math.floor(y) & 255;
    const Z = Math.floor(z) & 255;

    const xf = x - Math.floor(x);
    const yf = y - Math.floor(y);
    const zf = z - Math.floor(z);

    const u = this.fade(xf);
    const v = this.fade(yf);
    const w = this.fade(zf);

    const A  = this.p[X] + Y;
    const AA = this.p[A] + Z;
    const AB = this.p[A + 1] + Z;
    const B  = this.p[X + 1] + Y;
    const BA = this.p[B] + Z;
    const BB = this.p[B + 1] + Z;

    return this.lerp(w,
      this.lerp(v,
        this.lerp(u, this.grad3D(this.p[AA],     xf,     yf,     zf),
                     this.grad3D(this.p[BA],     xf - 1, yf,     zf)),
        this.lerp(u, this.grad3D(this.p[AB],     xf,     yf - 1, zf),
                     this.grad3D(this.p[BB],     xf - 1, yf - 1, zf))
      ),
      this.lerp(v,
        this.lerp(u, this.grad3D(this.p[AA + 1], xf,     yf,     zf - 1),
                     this.grad3D(this.p[BA + 1], xf - 1, yf,     zf - 1)),
        this.lerp(u, this.grad3D(this.p[AB + 1], xf,     yf - 1, zf - 1),
                     this.grad3D(this.p[BB + 1], xf - 1, yf - 1, zf - 1))
      )
    );
  }

  noise4D(x: number, y: number, z: number, w: number): number {
    const X = Math.floor(x) & 255;
    const Y = Math.floor(y) & 255;
    const Z = Math.floor(z) & 255;
    const W = Math.floor(w) & 255;

    const xf = x - Math.floor(x);
    const yf = y - Math.floor(y);
    const zf = z - Math.floor(z);
    const wf = w - Math.floor(w);

    const u = this.fade(xf);
    const v = this.fade(yf);
    const t = this.fade(zf);
    const s = this.fade(wf);

    const A   = this.p[X] + Y;
    const AA  = this.p[A] + Z;
    const AB  = this.p[A + 1] + Z;
    const B   = this.p[X + 1] + Y;
    const BA  = this.p[B] + Z;
    const BB  = this.p[B + 1] + Z;

    const AAA = this.p[AA] + W;
    const AAB = this.p[AA + 1] + W;
    const ABA = this.p[AB] + W;
    const ABB = this.p[AB + 1] + W;
    const BAA = this.p[BA] + W;
    const BAB = this.p[BA + 1] + W;
    const BBA = this.p[BB] + W;
    const BBB = this.p[BB + 1] + W;

    const n0000 = this.grad4D(this.p[AAA],     xf,     yf,     zf,     wf);
    const n1000 = this.grad4D(this.p[BAA],     xf - 1, yf,     zf,     wf);
    const n0100 = this.grad4D(this.p[ABA],     xf,     yf - 1, zf,     wf);
    const n1100 = this.grad4D(this.p[BBA],     xf - 1, yf - 1, zf,     wf);
    const n0010 = this.grad4D(this.p[AAB],     xf,     yf,     zf - 1, wf);
    const n1010 = this.grad4D(this.p[BAB],     xf - 1, yf,     zf - 1, wf);
    const n0110 = this.grad4D(this.p[ABB],     xf,     yf - 1, zf - 1, wf);
    const n1110 = this.grad4D(this.p[BBB],     xf - 1, yf - 1, zf - 1, wf);

    const n0001 = this.grad4D(this.p[AAA + 1], xf,     yf,     zf,     wf - 1);
    const n1001 = this.grad4D(this.p[BAA + 1], xf - 1, yf,     zf,     wf - 1);
    const n0101 = this.grad4D(this.p[ABA + 1], xf,     yf - 1, zf,     wf - 1);
    const n1101 = this.grad4D(this.p[BBA + 1], xf - 1, yf - 1, zf,     wf - 1);
    const n0011 = this.grad4D(this.p[AAB + 1], xf,     yf,     zf - 1, wf - 1);
    const n1011 = this.grad4D(this.p[BAB + 1], xf - 1, yf,     zf - 1, wf - 1);
    const n0111 = this.grad4D(this.p[ABB + 1], xf,     yf - 1, zf - 1, wf - 1);
    const n1111 = this.grad4D(this.p[BBB + 1], xf - 1, yf - 1, zf - 1, wf - 1);

    const interpolateX0 = this.lerp(u, n0000, n1000);
    const interpolateX1 = this.lerp(u, n0100, n1100);
    const interpolateX2 = this.lerp(u, n0010, n1010);
    const interpolateX3 = this.lerp(u, n0110, n1110);
    const interpolateY0 = this.lerp(v, interpolateX0, interpolateX1);
    const interpolateY1 = this.lerp(v, interpolateX2, interpolateX3);
    const interpolateZ0 = this.lerp(t, interpolateY0, interpolateY1);

    const interpolateX4 = this.lerp(u, n0001, n1001);
    const interpolateX5 = this.lerp(u, n0101, n1101);
    const interpolateX6 = this.lerp(u, n0011, n1011);
    const interpolateX7 = this.lerp(u, n0111, n1111);
    const interpolateY2 = this.lerp(v, interpolateX4, interpolateX5);
    const interpolateY3 = this.lerp(v, interpolateX6, interpolateX7);
    const interpolateZ1 = this.lerp(t, interpolateY2, interpolateY3);

    return this.lerp(s, interpolateZ0, interpolateZ1);
  }

  fbm2DTiled(x: number, z: number, periodX: number, periodZ: number, octaves = 4, persistence = 0.5): number {
    let total = 0;
    let frequency = 1;
    let amplitude = 1;
    let maxValue = 0;
    for (let i = 0; i < octaves; i++) {
      const thetaX = (x * frequency * Math.PI * 2) / periodX;
      const thetaZ = (z * frequency * Math.PI * 2) / periodZ;
      const radius = 1.2;
      const nx = Math.cos(thetaX) * radius;
      const ny = Math.sin(thetaX) * radius;
      const nz = Math.cos(thetaZ) * radius;
      const nw = Math.sin(thetaZ) * radius;

      total += this.noise4D(nx, ny, nz, nw) * amplitude;
      maxValue += amplitude;
      amplitude *= persistence;
      frequency *= 2;
    }
    return total / maxValue;
  }

  private fade(t: number): number {
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  private lerp(t: number, a: number, b: number): number {
    return a + t * (b - a);
  }

  private grad3D(hash: number, x: number, y: number, z: number): number {
    const h = hash & 15;
    const u = h < 8 ? x : y;
    const v = h < 4 ? y : h === 12 || h === 14 ? x : z;
    return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
  }

  private grad4D(hash: number, x: number, y: number, z: number, w: number): number {
    const h = hash & 31;
    const u = h < 24 ? x : y;
    const v = h < 16 ? y : z;
    const s = h < 8 ? z : w;
    return ((h & 1) === 0 ? u : -u) +
           ((h & 2) === 0 ? v : -v) +
           ((h & 4) === 0 ? s : -s);
  }
}

import { RUNWAY, WORLD_SIZE } from "./constants";

export function getTerrainHeight(x: number, z: number): number {
  const n = globalNoise.fbm2DTiled(x, -z, WORLD_SIZE, WORLD_SIZE, 5, 0.48);
  const normalizedN = (n + 1) * 0.5;
  const shapedN = Math.pow(normalizedN, 1.8);
  const h = shapedN * 950 - 60;

  const dx = Math.abs(x - RUNWAY.x);
  const dz = Math.abs(z - RUNWAY.z);
  const innerHalfX = 1300;
  const outerHalfX = 2200;
  const innerHalfZ = 2100;
  const outerHalfZ = 3200;

  let factorX = 1;
  if (dx < innerHalfX) {
    factorX = 0;
  } else if (dx < outerHalfX) {
    const t = (dx - innerHalfX) / (outerHalfX - innerHalfX);
    factorX = t * t * (3 - 2 * t);
  }

  let factorZ = 1;
  if (dz < innerHalfZ) {
    factorZ = 0;
  } else if (dz < outerHalfZ) {
    const t = (dz - innerHalfZ) / (outerHalfZ - innerHalfZ);
    factorZ = t * t * (3 - 2 * t);
  }

  const flattenFactor = Math.max(factorX, factorZ);
  return h * flattenFactor;
}

export const globalNoise = new PerlinNoise(42);
