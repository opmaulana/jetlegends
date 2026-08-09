import * as THREE from "three";
import type { AirframeModel } from "../AeroModel";
import { directAuthority, type AuthorityFlow } from "./ControlAuthority";
import type { ControlDemand } from "./ControlAllocator";

/**
 * The manoeuvre law: what the stick means when the pilot is holding Shift.
 *
 * ## What it is
 *
 * Stick position is surface command, scheduled for dynamic pressure and nothing
 * else. There is no G command, no bank command, no pitch attitude target, no
 * alpha protection, no automatic trim, no turn coordination and no departure
 * recovery. All three axes are live simultaneously and none of them is aware of
 * the others, so pitch + roll + yaw together is simply all three happening at
 * once — which is where every interesting manoeuvre comes from and why there is
 * no list of stunts anywhere in this file.
 *
 * ## What it is not
 *
 * It is not a raw passthrough. Three things survive from the normal law, and all
 * three are physics rather than assistance:
 *
 *  - **Authority scheduling** — see `ControlAuthority`. Control power falls with
 *    q̄ because that is what control power does.
 *  - **Minimal rate damping** — supplied by `StabilityAugmentation` at
 *    `DIRECT_SAS`, roughly a quarter to a third of normal. Enough that a
 *    commanded rate settles instead of integrating without bound; nowhere near
 *    enough to fly the aeroplane.
 *  - **Actuator rate limits** — see `EffectorDynamics`. Surfaces move fast, not
 *    instantly.
 *
 * Take any of those away and the result is not "more manual", it is numerically
 * absurd: a keyboard step arriving as an infinite hinge rate at Mach 1.5.
 *
 * ## Neutral stick
 *
 * Does nothing. That is the point. Hands off in this law the rates bleed down
 * slowly, the aircraft does not trim itself, small alpha and sideslip errors
 * persist, and on a relaxed-stability airframe the attitude wanders and then
 * diverges. Direct Law is a mode you hold for a manoeuvre, not one you cruise
 * in.
 */

export interface DirectLawInput {
  pitch: number;
  roll: number;
  yaw: number;
  /**
   * Standing pitch bias from the trim axis.
   *
   * The pilot's own trim wheel, not an integrator — this law never trims itself.
   * A pilot who has trimmed the aircraft keeps that trim when they take manual
   * control, which is not the same thing as the computer choosing it for them.
   */
  pitchTrim: number;
}

/**
 * Turn stick into axis demands.
 *
 * Returns *demands*, not surface positions: what happens next is the allocator's
 * job, and keeping the two separate is what allows thrust vectoring to pick up
 * the pitch axis at high alpha without this law knowing anything about it.
 */
export function directManeuverLaw(
  input: DirectLawInput,
  flow: AuthorityFlow,
  airframe: AirframeModel,
  out: ControlDemand
): ControlDemand {
  const authority = directAuthority(flow, airframe);

  out.pitch = THREE.MathUtils.clamp(
    (input.pitch + input.pitchTrim) * authority.pitch,
    -1,
    1
  );
  out.roll = THREE.MathUtils.clamp(input.roll * authority.roll, -1, 1);
  out.yaw = THREE.MathUtils.clamp(input.yaw * authority.yaw, -1, 1);
  return out;
}

/**
 * Seconds for the law to hand over, and to hand back.
 *
 * Engagement is fast enough to feel instantaneous to a hand on a key — under two
 * tenths — but it is not a single frame. Switching controller mathematics
 * discontinuously puts a step into the surface command, and a step into the
 * surface command is a torque impulse: the aircraft twitches at the moment of
 * engagement, which reads as the game glitching rather than the pilot taking
 * control.
 */
const ENGAGE_SECONDS = 0.15;

/**
 * Disengagement is slower, and deliberately depends on how bad things are.
 *
 * Handing a departed aeroplane straight back to a law with an alpha limit of 25°
 * while it sits at 110° produces a violent full-authority nose-down snap — the
 * protections doing exactly what they were told, and destroying the manoeuvre
 * the player just flew. The recovery therefore fades in over a window that grows
 * with the size of the excursion: a tidy roll hands back in about four tenths of
 * a second, a fully departed post-stall recovery takes closer to a second.
 */
const RELEASE_SECONDS_MIN = 0.4;
const RELEASE_SECONDS_MAX = 0.95;

/**
 * How far outside the normal envelope the aircraft currently is, 0..1.
 *
 * Used only to decide how gently the normal law is allowed to re-engage.
 */
export function departureExtent(
  alpha: number,
  beta: number,
  rateMagnitude: number,
  airframe: AirframeModel
): number {
  const alphaExcess = THREE.MathUtils.smoothstep(
    Math.abs(alpha) / Math.max(0.05, airframe.stallAlpha),
    0.9,
    2.2
  );
  const slip = THREE.MathUtils.smoothstep(Math.abs(beta), 0.15, 0.6);
  const spinning = THREE.MathUtils.smoothstep(rateMagnitude, 0.8, 3.0);
  return Math.max(alphaExcess, Math.max(slip, spinning));
}

/**
 * Tracks the 0→1 crossfade between the normal law and the manoeuvre law.
 *
 * A single scalar, because everything that differs between the modes is
 * expressed as something that can be interpolated: augmentation authority,
 * surface authority, and how much of each protection is applied. Nothing
 * switches; there is no frame on which the aircraft is in one mode and not the
 * other.
 */
export class DirectLawBlend {
  private value = 0;
  private releaseRate = 1 / RELEASE_SECONDS_MAX;

  /** 0 = pure normal law, 1 = pure manoeuvre law. */
  get blend(): number {
    return this.value;
  }

  /** True once the manoeuvre law owns enough of the aircraft to say so. */
  get engaged(): boolean {
    return this.value > 0.5;
  }

  reset(): void {
    this.value = 0;
    this.releaseRate = 1 / RELEASE_SECONDS_MAX;
  }

  /**
   * Advance the crossfade.
   *
   * @param held True while the pilot (or an AI with manoeuvre authority) is
   *   asking for Direct Law.
   * @param extent How departed the aircraft is, 0..1 — see `departureExtent`.
   *   Sampled at the moment of release and held, so the recovery window is set
   *   by the state the aircraft was handed back in rather than drifting as it
   *   recovers.
   */
  update(held: boolean, extent: number, dt: number): number {
    if (held) {
      // Recompute the release window continuously while engaged, so the moment
      // the key comes up the rate already reflects what the aircraft is doing.
      const seconds = THREE.MathUtils.lerp(
        RELEASE_SECONDS_MIN,
        RELEASE_SECONDS_MAX,
        THREE.MathUtils.clamp(extent, 0, 1)
      );
      this.releaseRate = 1 / seconds;
      this.value = Math.min(1, this.value + dt / ENGAGE_SECONDS);
    } else {
      this.value = Math.max(0, this.value - dt * this.releaseRate);
    }
    return this.value;
  }
}
