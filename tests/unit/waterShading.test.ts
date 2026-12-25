import { Cartesian3, JulianDate, Matrix4, type Viewer } from "cesium";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CesiumGroundShading } from "../../src/cesium/ground/CesiumGroundShading";
import { NOISE_PERIOD, mulberry, noised } from "../../src/cesium/ground/GroundNoise";
import { GROUND_SHADING_GLSL } from "../../src/cesium/ground/GroundShadingShaders";
import {
  FOAM_CREST_QUANTILES,
  NOISE_TANGENT_GRADIENT_RMS,
  WAVE_OCTAVES,
  coxMunkMeanSquareSlope,
  foamThreshold,
  octaveBase,
  seaState,
  whitecapCoverage
} from "../../src/cesium/ground/WaterModel";

describe("sea state from the wind", () => {
  it("follows Cox-Munk slopes and Monahan whitecaps", () => {
    expect(coxMunkMeanSquareSlope(0)).toBeCloseTo(0.003, 6);
    expect(coxMunkMeanSquareSlope(10)).toBeCloseTo(0.0542, 4);
    expect(whitecapCoverage(3)).toBeLessThan(0.0002);
    expect(whitecapCoverage(10)).toBeCloseTo(0.0099, 3);
    expect(whitecapCoverage(40)).toBe(0.2);
  });

  it("splits the measured slope between resolved octaves and roughness, exactly", () => {
    for (const wind of [0, 3, 8, 15, 25]) {
      const state = seaState(wind);
      const resolved = state.octaveSlopeScales.reduce(
        (sum, scale) => sum + scale * scale * NOISE_TANGENT_GRADIENT_RMS ** 2,
        0
      );
      expect(resolved + state.residualMeanSquareSlope).toBeCloseTo(coxMunkMeanSquareSlope(wind), 9);
    }
    expect(seaState(1).windStretch).toBe(0);
    expect(seaState(12).windStretch).toBeCloseTo(0.8, 6);
  });

  it("raises the foam threshold as coverage falls, and leaves a calm sea clean", () => {
    let previous = 1;
    for (let coverage = 0.001; coverage <= 0.3; coverage *= 1.3) {
      const threshold = foamThreshold(coverage);
      expect(threshold).toBeLessThanOrEqual(previous);
      previous = threshold;
    }
    expect(foamThreshold(0.0005)).toBe(1);
    for (const [coverage, threshold] of FOAM_CREST_QUANTILES) {
      expect(foamThreshold(coverage)).toBeCloseTo(threshold, 6);
    }
  });
});

describe("water noise calibration", () => {
  it("matches the noise the shader evaluates", () => {
    const random = mulberry(11);
    const samples = 120_000;
    let gradientSquare = 0;
    const crest: number[] = [];
    for (let index = 0; index < samples; index += 1) {
      const a = noised(random() * 256, random() * 256, random() * 256);
      const b = noised(random() * 256, random() * 256, random() * 256);
      gradientSquare += a[1] * a[1] + a[2] * a[2] + a[3] * a[3];
      crest.push(0.55 * a[0] + 0.45 * b[0]);
    }
    const tangentRms = Math.sqrt(((2 / 3) * gradientSquare) / samples);
    expect(Math.abs(tangentRms - NOISE_TANGENT_GRADIENT_RMS)).toBeLessThan(0.01);
    crest.sort((x, y) => x - y);
    for (const [coverage, threshold] of FOAM_CREST_QUANTILES) {
      if (coverage < 0.01) continue; // too few samples in the far tail
      const measured = crest[Math.floor((1 - coverage) * (crest.length - 1))];
      expect(Math.abs(measured - threshold)).toBeLessThan(0.01);
    }
  });

  it("has a gradient that matches finite differences", () => {
    const random = mulberry(5);
    for (let index = 0; index < 300; index += 1) {
      const [x, y, z] = [random() * 300, random() * 300, random() * 300];
      const h = 1e-5;
      const [, gx, gy, gz] = noised(x, y, z);
      expect(gx).toBeCloseTo((noised(x + h, y, z)[0] - noised(x - h, y, z)[0]) / (2 * h), 5);
      expect(gy).toBeCloseTo((noised(x, y + h, z)[0] - noised(x, y - h, z)[0]) / (2 * h), 5);
      expect(gz).toBeCloseTo((noised(x, y, z + h)[0] - noised(x, y, z - h)[0]) / (2 * h), 5);
    }
  });

  it("shares its constants with the shader", () => {
    expect(GROUND_SHADING_GLSL).toContain(`JL_NOISE_PERIOD = ${NOISE_PERIOD.toFixed(1)};`);
    const square = Number(/scale \* scale \* ([0-9.]+);/.exec(GROUND_SHADING_GLSL)?.[1]);
    expect(square).toBeCloseTo(NOISE_TANGENT_GRADIENT_RMS ** 2, 3);
    for (const constant of ["0.1031", "0.1030", "0.0973", "33.33"]) {
      expect(GROUND_SHADING_GLSL).toContain(constant);
    }
  });
});

describe("wave lattice anchoring", () => {
  it("places the lattice exactly anywhere on Earth, continuous across the wrap", () => {
    const wind = { x: 0.6, y: 0.8, z: 0 };
    const stretch = 0.7;
    const wavelength = WAVE_OCTAVES[2].wavelengthMeters;
    const camera = { x: 4_198_944.123, y: 572_105.456, z: 4_759_172.789 };
    const drift = { x: 2, y: -1, z: 0.5 };
    const base = octaveBase(camera, drift, 3_600 * 5, wind, stretch, wavelength, {
      x: 0,
      y: 0,
      z: 0
    });
    for (const value of [base.x, base.y, base.z]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(NOISE_PERIOD);
    }
    // A fragment r metres away: base + S(r)/wavelength must equal the base of
    // a camera standing there, modulo the period, to well under a millimetre.
    const r = { x: 1234.5, y: -987.25, z: 42.125 };
    const along = (r.x * wind.x + r.y * wind.y + r.z * wind.z) * stretch;
    const moved = octaveBase(
      { x: camera.x + r.x, y: camera.y + r.y, z: camera.z + r.z },
      drift,
      3_600 * 5,
      wind,
      stretch,
      wavelength,
      { x: 0, y: 0, z: 0 }
    );
    const wrapDistance = (a: number, b: number) => {
      const d = Math.abs(a - b) % NOISE_PERIOD;
      return Math.min(d, NOISE_PERIOD - d);
    };
    expect(wrapDistance(moved.x, base.x + (r.x + wind.x * along) / wavelength)).toBeLessThan(1e-6);
    expect(wrapDistance(moved.y, base.y + (r.y + wind.y * along) / wavelength)).toBeLessThan(1e-6);
    expect(wrapDistance(moved.z, base.z + (r.z + wind.z * along) / wavelength)).toBeLessThan(1e-6);
  });
});

function fakeViewer() {
  const globe = {
    material: undefined as unknown,
    showWaterEffect: true,
    lambertDiffuseMultiplier: 0.9,
    vertexShadowDarkness: 0.3,
    lightingFadeOutDistance: 1e7,
    lightingFadeInDistance: 2e7
  };
  const viewer = {
    isDestroyed: () => false,
    scene: {
      globe,
      atmosphere: {
        rayleighCoefficient: new Cartesian3(5.5e-6, 13e-6, 28.4e-6),
        mieCoefficient: new Cartesian3(21e-6, 21e-6, 21e-6),
        mieAnisotropy: 0.9
      }
    },
    camera: {
      positionWC: Cartesian3.fromDegrees(7.6, 45.2, 1200),
      viewMatrix: Matrix4.IDENTITY
    },
    clock: { currentTime: JulianDate.fromIso8601("2026-06-29T22:30:00Z") }
  };
  return { viewer: viewer as unknown as Viewer, globe };
}

describe("Cesium ground shading", () => {
  // Cesium's material type inference tests uniform values against DOM classes.
  beforeAll(() => {
    for (const name of ["HTMLCanvasElement", "HTMLImageElement", "HTMLVideoElement"]) {
      vi.stubGlobal(name, class {});
    }
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("drives the uniforms the shader actually reads", () => {
    const { viewer, globe } = fakeViewer();
    const shading = new CesiumGroundShading(viewer);
    const uniforms = (globe.material as { uniforms: Record<string, { x: number; w: number }> })
      .uniforms;
    shading.update({ timeSeconds: 10, windSpeed: 2, windFromRadians: 0 });
    const calmFoam = uniforms.jlFoam.x;
    const calmSlope = uniforms.jlSlopes.x;
    shading.update({ timeSeconds: 10, windSpeed: 18, windFromRadians: 0 });
    // Cesium deep-copies a fabric's uniforms; these must be the live objects.
    expect(uniforms.jlFoam.x).toBeLessThan(calmFoam);
    expect(uniforms.jlSlopes.x).toBeGreaterThan(calmSlope);
    expect(uniforms.jlFoam.w).toBe(1);
    expect(shading.telemetry.whitecapCoverage).toBeGreaterThan(0.03);
    // Full moon, sun well below the horizon: the moon lays a glitter path.
    expect(shading.telemetry.moonGlitter).toBeGreaterThan(0.3);
  });

  it("lays near-ground detail on the ground itself, only as low as the near field reaches", () => {
    const { viewer, globe } = fakeViewer();
    const shading = new CesiumGroundShading(viewer);
    const uniforms = (
      globe.material as {
        uniforms: Record<string, { x: number; y: number; z: number; w: number } | number>;
      }
    ).uniforms;
    const weather = uniforms.jlWeather as { z: number };
    shading.setInfluence(0);
    expect(weather.z).toBe(0);
    shading.setInfluence(0.6);
    expect(weather.z).toBeCloseTo(0.6);
    expect(uniforms.detailStrength).toBeCloseTo(0.6 * 0.34);
    shading.update({ timeSeconds: 1, windSpeed: 5, windFromRadians: 0 });
    const coarse = { ...(uniforms.jlDetail0 as { x: number; y: number; z: number; w: number }) };
    const fine = uniforms.jlDetail1 as { w: number };
    expect(coarse.w).toBeCloseTo(1 / 23);
    expect(fine.w).toBeCloseTo(1 / 5.5);
    // Fixed to the ground: waves drift with time, the detail does not.
    shading.update({ timeSeconds: 600, windSpeed: 5, windFromRadians: 0 });
    expect(uniforms.jlDetail0).toMatchObject(coarse);
    expect(GROUND_SHADING_GLSL).toContain("jl_groundDetail(materialInput, v, n)");
  });

  it("owns the ocean only while water shading is on, and hands it back", () => {
    const { viewer, globe } = fakeViewer();
    const shading = new CesiumGroundShading(viewer);
    expect(globe.showWaterEffect).toBe(false);
    shading.setWater(false);
    expect(globe.showWaterEffect).toBe(true);
    shading.setWater(true);
    shading.destroy();
    expect(globe.material).toBeUndefined();
    expect(globe.showWaterEffect).toBe(true);
  });
});
