import * as THREE from "three";
import type { AirframeModel } from "../AeroModel";

/**
 * How much control the pilot is given, as a function of where the aircraft is
 * flying.
 *
 * ## Why authority has to be scheduled at all
 *
 * A control surface is a lever on dynamic pressure, and dynamic pressure varies
 * by a factor of forty across this aircraft's envelope. Full deflection at 150 kt
 * is a brisk manoeuvre; the *same* deflection at Mach 1.5 is a structural event
 * that no pilot could meter and no airframe would survive. Every real
 * fly-by-wire system therefore commands less surface as q̄ rises, and an aircraft
 * that does not do this feels twitchy at exactly the speeds a real one stiffens
 * up.
 *
 * ## Why Direct Law is scheduled *differently*, not scheduled *less*
 *
 * The tempting reading of "Direct removes the protections" is that it should
 * hand over full travel at every speed. That is not what it means, and building
 * it that way produces a mode nobody can fly: a keyboard is a digital device, and
 * full aileron at Mach 1.5 from a key press is a roll rate that departs the
 * aircraft before the player's finger leaves the key.
 *
 * What Direct actually removes is the *protection* — the G limit, the alpha
 * ceiling, the bank cap, the refusal to let you depart. The scheduling stays,
 * because it is physics rather than paternalism. So Direct keeps meaningfully
 * more surface travel than Normal everywhere, and the difference is largest at
 * low speed, where the high-alpha flying it exists for happens.
 *
 * The net effect is the one worth having: Direct is not uniformly "more
 * surface". At high q̄ it commands *less* travel than at low q̄ — but the forces
 * behind that travel are enormous, so a small input still produces a large
 * rate. The aircraft becomes more dangerous with energy, which is exactly how a
 * real one behaves.
 */

/** Per-axis share of full surface travel the pilot's stick may command. */
export interface AxisAuthority {
  pitch: number;
  roll: number;
  yaw: number;
}

/** Flow state the schedule reads. */
export interface AuthorityFlow {
  airspeed: number;
  mach: number;
  /** Angle of attack, radians. */
  alpha: number;
}

/**
 * Normalised dynamic-pressure proxy, 0..1.
 *
 * Referenced to the airframe's own stall speed rather than an absolute number,
 * so the schedule means the same thing on any aircraft in the catalogue: 0 is
 * "barely flying", 1 is "the top of the envelope". Squared because control
 * *force* goes as V², which is the quantity actually being scheduled against.
 */
export function dynamicPressureRatio(airspeed: number, airframe: AirframeModel): number {
  const ratio = THREE.MathUtils.clamp(
    airspeed / Math.max(40, airframe.stallSpeed * 5),
    0,
    1
  );
  return ratio * ratio;
}

/**
 * Normal Law authority: firm, predictable, and deliberately conservative.
 *
 * Tapers to roughly a third at the top of the envelope. This is the schedule the
 * assisted and realistic laws have always flown behind, and the reason ordinary
 * flight feels precise rather than nervous.
 */
export function normalAuthority(flow: AuthorityFlow, airframe: AirframeModel): AxisAuthority {
  const q = dynamicPressureRatio(flow.airspeed, airframe);
  const common = THREE.MathUtils.lerp(1, 0.36, q);
  return { pitch: common, roll: common, yaw: common };
}

/**
 * Direct Law authority: substantially more travel, on every axis, everywhere.
 *
 * Roll retains the least at high speed of the three — roll rate is the axis a
 * keyboard can most easily run away with, and an unrecoverable snap roll is not
 * an interesting failure. Yaw retains the most, because sideslip is the whole
 * mechanism behind the high-alpha directional flying this mode exists for, and
 * because the rudders are the surfaces that keep working when the wing has
 * stopped.
 */
export function directAuthority(flow: AuthorityFlow, airframe: AirframeModel): AxisAuthority {
  const q = dynamicPressureRatio(flow.airspeed, airframe);

  // Above the critical Mach number the surfaces are working in compressible
  // flow and the airframe is least tolerant of a large input. This is a real
  // stiffening, not a safety feature, so Direct gets it too.
  const compressible = 1 - 0.18 * THREE.MathUtils.smoothstep(flow.mach, airframe.machCritical, 1.6);

  // Deep post-stall the aerodynamic surfaces have progressively less to work
  // with. Commanding them harder is free and slightly helpful, and it is what
  // keeps the aircraft answering at all while thrust vectoring takes over the
  // load. See ControlAllocator.
  const separated = THREE.MathUtils.smoothstep(
    Math.abs(flow.alpha),
    airframe.stallAlpha,
    airframe.stallAlpha + 0.35
  );
  const highAlpha = 1 + 0.15 * separated;

  return {
    pitch: THREE.MathUtils.lerp(1, 0.78, q) * compressible * highAlpha,
    roll: THREE.MathUtils.lerp(1, 0.52, q) * compressible * highAlpha,
    yaw: THREE.MathUtils.lerp(1, 0.68, q) * compressible * highAlpha
  };
}

/** Blend two authority schedules; `t` = 0 gives `a`, 1 gives `b`. */
export function blendAxisAuthority(a: AxisAuthority, b: AxisAuthority, t: number): AxisAuthority {
  const k = THREE.MathUtils.clamp(t, 0, 1);
  return {
    pitch: THREE.MathUtils.lerp(a.pitch, b.pitch, k),
    roll: THREE.MathUtils.lerp(a.roll, b.roll, k),
    yaw: THREE.MathUtils.lerp(a.yaw, b.yaw, k)
  };
}
