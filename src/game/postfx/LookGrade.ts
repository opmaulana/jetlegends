/**
 * The game's look: how the final image is graded and how much bright light
 * blooms, as a pure function of the conditions. Both renderers read it, the
 * Cesium world through its post chain and the overlay clouds through their
 * composite, so the sky, the ground and the weather share one grade.
 *
 * The grade works on display-linear colour (after the tone curve), where a
 * look is authored: saturation, an S-curve of contrast that keeps black and
 * white fixed, and the Purkinje shift (in the dark, rod vision takes over and
 * dim tones lose colour toward a cool blue-grey while lights keep theirs).
 * Bloom works before the tone curve, on scene radiance, so only light brighter
 * than the threshold spreads.
 *
 * Neutral values (saturation 1, contrast 1, Purkinje 0, bloom 0) leave the
 * image exactly as the tone curve made it.
 */

export interface LookConditions {
  /** Sun elevation above the observer's horizon, degrees. */
  sunElevationDegrees: number;
  /** 0..1 cloud cover overhead. */
  overcast: number;
  /** 0..1 precipitation intensity. */
  precipitation: number;
  /** 0..1 how far the look departs from neutral; 1 is the authored look. */
  strength?: number;
}

export interface LookGrade {
  saturation: number;
  /** Slope of the S-curve at mid-grey; 1 is linear. */
  contrast: number;
  /** 0..1 how strongly dark tones shift toward rod vision. */
  purkinje: number;
}

export interface LookBloom {
  /** Share of the blurred bright light added back to the scene. */
  intensity: number;
  /** Scene radiance where blooming starts (1 is display white). */
  threshold: number;
  /** Width of the soft knee around the threshold. */
  knee: number;
}

export interface Look {
  grade: LookGrade;
  bloom: LookBloom;
}

export const NEUTRAL_LOOK: Look = Object.freeze({
  grade: Object.freeze({ saturation: 1, contrast: 1, purkinje: 0 }),
  bloom: Object.freeze({ intensity: 0, threshold: 1, knee: 0.5 })
});

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * The authored look for these conditions. Every term is a smooth function of
 * its inputs, so the look never steps as the sun or the weather moves.
 */
export function lookFor(conditions: LookConditions): Look {
  const sun = Number.isFinite(conditions.sunElevationDegrees) ? conditions.sunElevationDegrees : 45;
  const overcast = clamp01(conditions.overcast);
  const precipitation = clamp01(conditions.precipitation);
  const strength = clamp01(conditions.strength ?? 1);

  // Night once the sun is past civil twilight, full day from 20 degrees up,
  // and a golden band while the sun sits just above the horizon.
  const night = 1 - smoothstep(-12, -4, sun);
  const day = smoothstep(4, 20, sun);
  const golden = smoothstep(-3, 2, sun) * (1 - smoothstep(6, 16, sun)) * (1 - overcast * 0.7);

  let saturation = mix(1.04, 0.88, night) + golden * 0.08;
  saturation *= 1 - overcast * 0.12 * (1 - night) - precipitation * 0.1;
  let contrast = mix(mix(1.02, 1.05, day), 1.08, night);
  contrast -= overcast * 0.04 + precipitation * 0.03;
  const purkinje = 0.7 * night;

  // At night the eye is adapted to the dark, so lights halo more; wet air
  // scatters them further.
  let bloomIntensity = mix(0.035, 0.14, night) + precipitation * 0.04;
  const threshold = mix(1.25, 0.75, night);

  saturation = 1 + (saturation - 1) * strength;
  contrast = 1 + (contrast - 1) * strength;
  bloomIntensity *= strength;
  return {
    grade: { saturation, contrast, purkinje: purkinje * strength },
    bloom: { intensity: bloomIntensity, threshold, knee: 0.6 }
  };
}

/**
 * `vec3 jl_grade(vec3 displayLinear, vec3 grade)`, grade = (saturation,
 * contrast, purkinje). Each step is skipped at its neutral value, so a neutral
 * grade returns its input bit for bit.
 */
export const LOOK_GRADE_GLSL = /* glsl */ `
  const vec3 JL_LUMA = vec3(0.2126, 0.7152, 0.0722);
  // Rods peak near 507 nm: a dim scene loses colour toward a cool blue-grey.
  const vec3 JL_ROD_TINT = vec3(0.78, 0.94, 1.32);

  vec3 jl_grade(vec3 color, vec3 grade) {
    if (grade.z > 0.0) {
      float luma = dot(color, JL_LUMA);
      float rod = grade.z * (1.0 - smoothstep(0.002, 0.06, luma));
      color = mix(color, luma * JL_ROD_TINT, rod);
    }
    if (grade.x != 1.0) {
      float luma = dot(color, JL_LUMA);
      color = max(mix(vec3(luma), color, grade.x), 0.0);
    }
    if (grade.y != 1.0) {
      // S-curve in perceptual space around mid-grey: black and white stay
      // fixed and nothing clips, unlike a linear contrast stretch.
      vec3 x = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));
      vec3 a = pow(x, vec3(grade.y));
      vec3 b = pow(1.0 - x, vec3(grade.y));
      color = pow(a / max(a + b, vec3(1e-6)), vec3(2.2));
    }
    return color;
  }
`;

/** The grade as the `vec3` uniform `jl_grade` takes. */
export function gradeVector(grade: LookGrade): [number, number, number] {
  return [grade.saturation, grade.contrast, grade.purkinje];
}

/**
 * The same grade evaluated on the CPU, for tests and telemetry. Mirrors
 * `LOOK_GRADE_GLSL` step for step.
 */
export function gradeDisplayLinear(
  color: readonly [number, number, number],
  grade: LookGrade
): [number, number, number] {
  let [r, g, b] = color;
  const luma = (x: number, y: number, z: number) => 0.2126 * x + 0.7152 * y + 0.0722 * z;
  if (grade.purkinje > 0) {
    const l = luma(r, g, b);
    const rod = grade.purkinje * (1 - smoothstep(0.002, 0.06, l));
    r = mix(r, l * 0.78, rod);
    g = mix(g, l * 0.94, rod);
    b = mix(b, l * 1.32, rod);
  }
  if (grade.saturation !== 1) {
    const l = luma(r, g, b);
    r = Math.max(0, mix(l, r, grade.saturation));
    g = Math.max(0, mix(l, g, grade.saturation));
    b = Math.max(0, mix(l, b, grade.saturation));
  }
  if (grade.contrast !== 1) {
    const curve = (value: number) => {
      const x = Math.pow(clamp01(value), 1 / 2.2);
      const a = Math.pow(x, grade.contrast);
      const c = Math.pow(1 - x, grade.contrast);
      return Math.pow(a / Math.max(a + c, 1e-6), 2.2);
    };
    r = curve(r);
    g = curve(g);
    b = curve(b);
  }
  return [r, g, b];
}
