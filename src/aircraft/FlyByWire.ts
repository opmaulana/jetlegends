import * as THREE from "three";
import type { AirframeModel } from "./AeroModel";
import type { ControlDeflection } from "./Aerodynamics";

/**
 * The assist layer between the player's stick and the control surfaces.
 *
 * Underneath is now a real airframe that will happily depart, spin and mush
 * into the ground if mishandled — which is the point. But a raw airframe on a
 * keyboard is unflyable: a key is fully deflected or not at all, with none of
 * the fine modulation a stick gives. So normal law converts the stick into a
 * *demand* and closes a loop around it, exactly as a real fly-by-wire aircraft
 * does, while direct law hands the surfaces straight to the player.
 *
 *  - **Normal law** — pitch commands a load factor, roll commands a rate, and
 *    the protections hold alpha and bank inside the envelope. Hands off, the
 *    aircraft holds its attitude.
 *  - **Direct law** — surface deflection is the stick position. Departures,
 *    spins and the Cobra are all available, and all your problem.
 */

export interface FlyByWireInput {
  pitch: number;
  /** -1..1 pitch trim: the flight path normal law holds hands-off. */
  pitchTrim: number;
  roll: number;
  yaw: number;
  /** True to bypass the protections entirely. */
  directLaw: boolean;
  /** Auto-level the wings when the stick is centred. */
  autoLevel: boolean;
  /** Finish levelling after a rudder-only turn. */
  recoverBank: boolean;
}

export interface FlyByWireSense {
  alpha: number;
  /**
   * Rates in the *pilot's* sense, rad/s, converted at the call site.
   *
   * The engine's body frame reads the opposite way round on two axes (a
   * positive x rate pitches the nose down, a positive z rate lifts the right
   * wing). Closing a control loop against the raw values inverts the damping
   * term, which turns every correction into positive feedback — the aeroplane
   * then diverges in pitch and rolls off on its own.
   */
  pitchRate: number;
  rollRate: number;
  /** Yaw rate in the pilot's sense, positive nose-right, rad/s. */
  yawRate: number;
  /** Current load factor, g. */
  loadFactor: number;
  /** Bank angle, radians, positive right-wing-down. */
  bank: number;
  /** Sideslip angle, radians, positive with the relative wind from the right. */
  beta: number;
  airspeed: number;
  /** True while any wheel is on the ground. */
  onGround: boolean;
}

/** Alpha the protection will not let the aircraft exceed, as a fraction of stall. */
const ALPHA_PROTECTION = 0.92;
/** Positive load-factor limit under normal law. */
const G_LIMIT = 8.5;
/** Bank the protection rolls back from, radians (~67°). */
const BANK_LIMIT = 1.17;
/** Bank the aircraft will simply hold with the stick centred, radians (~33°). */
const BANK_HOLD_LIMIT = 0.58;

export class FlyByWire {
  /** Integrated pitch trim, so the aircraft holds an attitude hands-off. */
  private pitchTrim = 0;

  reset(): void {
    this.pitchTrim = 0;
  }

  /**
   * Turn stick into surface deflections.
   *
   * Control authority is scaled by dynamic pressure so the surfaces do less at
   * high speed — without it, full deflection at Mach 1 commands a rate no
   * airframe or pilot would survive, and the aircraft feels twitchy exactly
   * where a real one stiffens up.
   */
  compute(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    controls: ControlDeflection,
    dt: number
  ): void {
    const speedRatio = THREE.MathUtils.clamp(sense.airspeed / Math.max(40, airframe.stallSpeed * 5), 0, 1);
    // Gain schedule: full authority at low speed where it is needed to rotate,
    // tapering to about a third at the top of the envelope.
    const authority = THREE.MathUtils.lerp(1, 0.34, speedRatio * speedRatio);

    if (input.directLaw) {
      // No gain schedule in direct law — the whole point is unmediated
      // authority, and scaling it back put the Cobra out of reach.
      controls.elevator = input.pitch;
      controls.aileron = input.roll;
      controls.rudder = input.yaw;
      // Trim decays back to neutral so returning to normal law is not a jolt.
      this.pitchTrim *= 1 - Math.min(1, dt * 2);
      return;
    }

    // ── Pitch: load-factor demand with alpha and g protection ───────────────
    const alphaLimit = airframe.stallAlpha * ALPHA_PROTECTION;
    // How much of the alpha budget is already spent. As this approaches 1 the
    // protection washes out nose-up authority entirely, so the stick simply
    // stops producing more alpha rather than stalling the wing.
    const alphaMargin = THREE.MathUtils.clamp(1 - sense.alpha / alphaLimit, 0, 1);
    const gMargin = THREE.MathUtils.clamp(1 - sense.loadFactor / G_LIMIT, 0, 1);
    const noseUpAllowed = Math.min(alphaMargin, gMargin);

    // Pilot trim biases the demand, so a trimmed climb is held hands-off.
    const stick = THREE.MathUtils.clamp(input.pitch + input.pitchTrim, -1, 1);
    let pitchCommand = stick >= 0 ? stick * noseUpAllowed : stick;

    // Hands off, hold the current attitude: integrate the residual pitch rate
    // into trim so the aeroplane stops drifting nose-up or nose-down.
    if (Math.abs(input.pitch) < 0.05 && !sense.onGround) {
      // Integral of the rate *error* (target zero), so a nose that is dropping
      // winds in nose-up trim. Reinforcing the rate instead of opposing it is
      // positive feedback, and pitches the aircraft straight into the ground.
      this.pitchTrim -= sense.pitchRate * dt * 1.6;
      this.pitchTrim = THREE.MathUtils.clamp(this.pitchTrim, -0.6, 0.6);
    } else {
      this.pitchTrim *= 1 - Math.min(1, dt * 0.8);
    }
    pitchCommand += this.pitchTrim;

    // Load-factor demand — the heart of the system.
    //
    // Lift acts perpendicular to the wings, so in a bank only cos(φ) of it
    // opposes gravity: holding altitude needs n = 1/cos(φ). This closes the
    // loop on the *measured* load factor rather than feeding forward from bank
    // angle, so it self-corrects instead of guessing — a pure feed-forward term
    // either under-pulls and descends or over-pulls and balloons, depending
    // entirely on speed.
    if (!sense.onGround && Math.abs(input.pitch) < 0.05) {
      const cosBank = Math.max(0.25, Math.cos(sense.bank));
      const demand = Math.min(1 / cosBank, 4);
      pitchCommand += THREE.MathUtils.clamp((demand - sense.loadFactor) * 2.4, -0.6, 2.0);
    }

    // Rate damping. This is the term that removes the wallowing oscillation:
    // it opposes whatever pitch rate the airframe has that the pilot did not
    // ask for.
    const pitchRateError = pitchCommand * 1.7 - sense.pitchRate;
    controls.elevator = THREE.MathUtils.clamp(pitchRateError * 0.55 * authority, -1, 1);

    // ── Roll: rate demand with bank protection ──────────────────────────────
    let rollCommand = input.roll;
    if (Math.abs(input.roll) < 0.05) {
      const overBank = Math.abs(sense.bank) - BANK_LIMIT;
      if (input.recoverBank) {
        // A/D is a rudder-axis command, not an invitation for dihedral effect to
        // roll the aircraft into a knife edge. Hold wings level while the pedal
        // is down and complete the rollout after release. A deliberate bank from
        // the roll axis still takes priority because this branch only runs with
        // the stick centred.
        rollCommand = THREE.MathUtils.clamp(-sense.bank * 1.35, -1, 1);
      } else if (overBank > 0) {
        // Past the limit, roll back toward it.
        rollCommand = -Math.sign(sense.bank) * THREE.MathUtils.clamp(overBank * 1.4, 0, 1);
      } else if (input.autoLevel && !sense.onGround && Math.abs(sense.bank) > BANK_HOLD_LIMIT) {
        // Only roll back from a *steep* bank. Snapping to wings-level on every
        // release means the aircraft cannot be left in a turn at all — you have
        // to hold the stick for the whole circle. Real fly-by-wire holds any
        // bank inside this band and only recovers from beyond it.
        rollCommand = -Math.sign(sense.bank) * Math.min(1, (Math.abs(sense.bank) - BANK_HOLD_LIMIT) * 1.8);
      }
    }
    const rollRateError = rollCommand * 3.4 - sense.rollRate;
    controls.aileron = THREE.MathUtils.clamp(rollRateError * 0.42, -1, 1);

    // ── Yaw: pilot rudder plus turn coordination ────────────────────────────
    // A banked turn needs rudder to stay balanced; without it the nose slides
    // out of the turn and the aircraft skids. Real fly-by-wire does this
    // silently, and it is most of why an assisted turn feels clean.
    // A yaw damper closing the loop on measured sideslip, which is what a real
    // turn coordinator does. Feeding forward from bank angle or roll rate only
    // guesses at the slip the turn will produce; driving the measured value to
    // zero handles adverse yaw, the established turn and a gust identically.
    // Positive beta means the relative wind is from the right, i.e. the nose
    // is left of the velocity vector — so the correction is right rudder, the
    // same sign as beta. Getting this backwards drove the slip it was meant to
    // remove, and with too much gain on top it diverged into a flat spin.
    // The damper stands down while the pilot is on the pedals: a deliberate
    // slip, a crosswind landing or a flat-plate yaw all need the sideslip the
    // damper exists to remove, and fighting the pilot for it made full rudder
    // barely move the nose.
    const pedal = Math.abs(input.yaw) > 0.05;
    if (sense.onGround) {
      // On the runway the same axis is direct nose-wheel/rudder steering.
      controls.rudder = input.yaw;
    } else if (pedal) {
      // Normal law commands a yaw *rate*, not unlimited rudder deflection. Raw
      // rudder at speed drove the lightly damped Dutch-roll mode past 600°/s,
      // which looked like a random teleport/roll rather than a turn.
      const targetYawRate = input.yaw * 0.7;
      controls.rudder = THREE.MathUtils.clamp((targetYawRate - sense.yawRate) * 0.9, -1, 1);
    } else {
      // With the pedals released, damp both yaw rate and sideslip. Positive beta
      // needs positive rudder to weathercock the nose into the relative wind.
      controls.rudder = THREE.MathUtils.clamp(
        sense.beta * 0.9 - sense.yawRate * 0.58,
        -0.75,
        0.75
      );
    }
  }
}
