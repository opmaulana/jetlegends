import * as THREE from "three";

/**
 * How much soot an engine is making right now.
 *
 * Separate from any renderer on purpose. This is a statement about combustion —
 * how rich the fuel schedule is running and how much air there is to burn — and
 * it stayed true when the particle renderer underneath it was replaced. It is
 * also the one piece of the old `EngineSmoke` worth keeping, so it lives here
 * rather than inside the field that happens to consume it.
 *
 * Steady-state output is small for anything modern; the visible smoke from a jet
 * is overwhelmingly a *transient* — a slam acceleration or the burner lighting,
 * where the schedule briefly runs rich. Air density gates the whole thing, so
 * the same throttle movement at 40,000 ft produces almost nothing.
 */
export function sootEmission(
  tendency: number,
  throttle: number,
  throttleRate: number,
  reheatRate: number,
  densityRatio: number
): number {
  const transient = THREE.MathUtils.clamp(
    Math.abs(throttleRate) * 1.1 + Math.abs(reheatRate) * 0.85,
    0,
    1
  );
  // Steady output is *quadratic* in tendency, not linear.
  //
  // Linear made the difference between a smokeless engine and a dirty one a
  // matter of degree, and the F-22 sat at a low-but-permanently-visible 0.06.
  // Squaring separates the cases instead of scaling them: 0.06 becomes 0.006 and
  // disappears, while a classic turbojet at 0.5 stays at 0.4 and still smokes.
  const steady = tendency * tendency * 1.6 * THREE.MathUtils.smoothstep(throttle, 0.22, 0.95);
  // The transient stays linear. A slam acceleration briefly running the fuel
  // schedule rich is real on a clean engine too — it is the brevity that makes
  // it read as an event rather than as a trail.
  const puff = tendency * 4 * transient;
  return THREE.MathUtils.clamp((steady + puff) * THREE.MathUtils.clamp(densityRatio, 0, 1), 0, 1);
}

/**
 * How strongly a healthy engine disturbs the air behind it.
 *
 * The clean wake exists whether or not there is any soot: a high-power engine
 * does not visually end at the bright core. Driven by power and reheat, gated by
 * air density — thin air carries little to disturb — and deliberately unrelated
 * to `sootEmission`, because a smokeless engine at full reheat has a strong wake
 * and no particulate whatsoever.
 */
export function wakeEmission(
  throttle: number,
  afterburner: number,
  mach: number,
  densityRatio: number
): number {
  const power = THREE.MathUtils.smoothstep(throttle, 0.35, 1) + afterburner * 0.85;
  // Faster flight sweeps more air through the shear layer.
  const flow = 0.65 + THREE.MathUtils.clamp(mach, 0, 2) * 0.35;
  return THREE.MathUtils.clamp(
    power * flow * THREE.MathUtils.clamp(densityRatio, 0, 1),
    0,
    1
  );
}
