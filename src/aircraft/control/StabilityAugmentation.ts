import * as THREE from "three";
import type { AirframeModel } from "../AeroModel";

/**
 * The inner loop that makes a relaxed-stability airframe flyable.
 *
 * ## Why this is its own layer
 *
 * `FlyByWire` had grown to hold seven jobs at once — rate command, bank
 * reference, g control, alpha protection, auto-trim, departure recovery and
 * direct surface mapping — and the first six are all *envelope protection*:
 * opinions about where the pilot should be allowed to fly. Stability
 * augmentation is a different kind of thing entirely. It is not protecting
 * anyone; it is manufacturing the restoring moments the airframe does not
 * physically have, because the F-22 carries its centre of gravity behind the
 * aerodynamic centre and would otherwise diverge whatever the pilot did.
 *
 * Keeping them fused made the interesting mode impossible to express. Removing
 * the protections is meant to hand the pilot the whole envelope; removing the
 * *stability* is meant to hand them an aeroplane that no longer wants to fly
 * straight. Direct Law wants almost all of the first and only some of the
 * second, and there is no single dial that does that.
 *
 * So: protections live in the control law, augmentation lives here, and the two
 * are scaled independently.
 *
 * ## Why the gains are model-based rather than tuned constants
 *
 * Every term below is expressed as a *coefficient* the augmentation is
 * synthesising — an extra `Cm_α`, an extra `Cm_q` — and then converted into the
 * surface deflection that produces it, through the airframe's own control
 * derivatives. Two things fall out of that for free.
 *
 * First, the resulting moment scales with dynamic pressure automatically,
 * because the moment *is* `q̄·S·c·Cm`. A tuned constant would be right at one
 * speed and wrong everywhere else, which is the usual reason a flight model
 * feels correct at cruise and unflyable on approach.
 *
 * Second, the augmentation target is stated as a number that means something:
 * `cmAlphaAugmented` is the static stability the aircraft *appears* to have with
 * the computer in the loop. Setting it to the conventional −0.62 means full
 * augmentation reproduces a conventionally stable fighter exactly, and every
 * reduction in authority is a measurable step back toward the bare airframe.
 */

/** Flow and rate state the augmentation closes its loops on. */
export interface SasSense {
  /** Angle of attack, radians. */
  alpha: number;
  /** Sideslip, radians, positive with the relative wind from the right. */
  beta: number;
  /**
   * Body rates in the *pilot's* sense, rad/s — positive pitch is nose-up,
   * positive roll is right-wing-down, positive yaw is nose-right.
   *
   * The engine's body frame reads the opposite way round on pitch and roll.
   * Closing a damper on the raw values inverts the sign of the feedback, which
   * turns damping into positive feedback and diverges the axis it was meant to
   * settle. Convert at the call site; see `FlyByWireSense`.
   */
  pitchRate: number;
  rollRate: number;
  yawRate: number;
  /** True airspeed, m/s. */
  airspeed: number;
}

/**
 * How much of each augmentation loop is switched in, 0..1.
 *
 * Split per-term rather than one master gain because the axes are not equally
 * dangerous to leave unaugmented. Pitch stability is the term holding a
 * divergent airframe together, and taking *all* of it away gives an aeroplane
 * that departs before the player can do anything interesting with it. Yaw
 * damping is the term that keeps Dutch roll from turning a rudder input into a
 * fishtail, and losing most of it is exactly the character Direct Law wants.
 */
export interface SasAuthority {
  /** Share of the synthetic static stability retained. */
  pitchStability: number;
  /** Share of the synthetic pitch, roll and yaw rate damping retained. */
  pitchDamping: number;
  rollDamping: number;
  yawDamping: number;
  /** Share of the sideslip damper retained. */
  betaDamping: number;
}

/**
 * Full augmentation: the aircraft handles like a conventionally stable fighter.
 *
 * This is what Normal Law flies behind. The pilot never meets the relaxed
 * airframe here — that is the point of the mode, and the reason normal flight
 * can stay precise and predictable while the airframe underneath it is not.
 */
export const NORMAL_SAS: SasAuthority = {
  pitchStability: 1,
  pitchDamping: 1,
  rollDamping: 1,
  yawDamping: 1,
  betaDamping: 1
};

/**
 * Minimal augmentation: enough to keep the numbers finite, not enough to fly.
 *
 * These sit at the low end of the design envelope. Rates still bleed off rather
 * than accelerating without bound, so a commanded roll settles at a rate instead
 * of winding up forever, but nothing here trims the aeroplane, holds an
 * attitude, or arrests a divergence. Hands off in Direct Law the nose wanders
 * and then goes — which is the whole reason it is a mode you hold rather than a
 * mode you cruise in.
 */
export const DIRECT_SAS: SasAuthority = {
  pitchStability: 0.2,
  pitchDamping: 0.3,
  rollDamping: 0.32,
  yawDamping: 0.28,
  betaDamping: 0.22
};

/** Blend between two authority profiles; `t` = 0 gives `a`, 1 gives `b`. */
export function blendAuthority(a: SasAuthority, b: SasAuthority, t: number): SasAuthority {
  const k = THREE.MathUtils.clamp(t, 0, 1);
  return {
    pitchStability: THREE.MathUtils.lerp(a.pitchStability, b.pitchStability, k),
    pitchDamping: THREE.MathUtils.lerp(a.pitchDamping, b.pitchDamping, k),
    rollDamping: THREE.MathUtils.lerp(a.rollDamping, b.rollDamping, k),
    yawDamping: THREE.MathUtils.lerp(a.yawDamping, b.yawDamping, k),
    betaDamping: THREE.MathUtils.lerp(a.betaDamping, b.betaDamping, k)
  };
}

/** Surface corrections the augmentation is adding, each -1..1 of full travel. */
export interface SasOutput {
  pitch: number;
  roll: number;
  yaw: number;
}

/**
 * Per-axis ceiling on the augmentation's share of the surfaces.
 *
 * The pilot has to keep authority even when the augmentation is working hard;
 * an inner loop allowed to saturate a surface is an inner loop that can quietly
 * become the pilot's input. It also bounds the low-speed case, where the
 * non-dimensionalising `chord/2V` grows without limit as airspeed falls.
 */
const SAS_LIMIT = 0.6;

/**
 * Turns airframe state into the small continuous corrections that hold a
 * relaxed-stability aircraft together.
 *
 * Stateless between frames by design: every term is proportional feedback on a
 * measured quantity, with no integrator. An integrator here would be a standing
 * command with no owner — it would fight the control law's own auto-trim, and on
 * release it would hand back a kick nobody asked for.
 */
export class StabilityAugmentation {
  private readonly output: SasOutput = { pitch: 0, roll: 0, yaw: 0 };

  /** Last computed corrections, for telemetry and tests. */
  get telemetry(): Readonly<SasOutput> {
    return this.output;
  }

  compute(
    sense: SasSense,
    airframe: AirframeModel,
    authority: SasAuthority
  ): Readonly<SasOutput> {
    // Non-dimensionalising divisor. Floored well above zero: the terms below all
    // carry a 1/V, and a stationary aeroplane would otherwise be handed infinite
    // augmentation on the runway.
    const twoV = 2 * Math.max(35, sense.airspeed);

    // ── Synthetic static stability ────────────────────────────────────────────
    // The moment the tail volume does not provide. `cmAlphaAugmented` is where
    // the aircraft should *appear* to sit; `cmAlpha` is where it actually sits.
    // The difference is what the computer has to manufacture, and on a stable
    // airframe it is identically zero, so nothing here touches the rest of the
    // catalogue.
    const cmDeficit = airframe.cmAlphaAugmented - airframe.cmAlpha;
    const stability = (cmDeficit * sense.alpha) / Math.max(0.01, airframe.cmElevator);

    // ── Synthetic rate damping ────────────────────────────────────────────────
    // Same deficit form as the stability term: the extra derivative the airframe
    // is missing, converted to surface travel through its own control power. An
    // aeroplane whose augmented targets equal its real derivatives gets exactly
    // zero from every line below, which is what keeps this layer invisible to
    // the rest of the catalogue.
    const pitchDamp =
      ((airframe.cmQAugmented - airframe.cmQ) * ((sense.pitchRate * airframe.chord) / twoV))
      / Math.max(0.01, airframe.cmElevator);
    const rollDamp =
      ((airframe.clPAugmented - airframe.clP) * ((sense.rollRate * airframe.span) / twoV))
      / Math.max(0.01, airframe.clAileron);
    const yawDamp =
      ((airframe.cnRAugmented - airframe.cnR) * ((sense.yawRate * airframe.span) / twoV))
      / Math.max(0.01, airframe.cnRudder);

    // Sideslip damper. Positive beta is wind-from-the-right, i.e. the nose is
    // left of the velocity vector, so the correction is right rudder — the same
    // sign as beta. Reversed, this drives the slip it exists to remove.
    const betaDamp =
      ((airframe.cnBetaAugmented - airframe.cnBeta) * sense.beta)
      / Math.max(0.01, airframe.cnRudder);

    this.output.pitch = clampSas(
      stability * authority.pitchStability + pitchDamp * authority.pitchDamping
    );
    this.output.roll = clampSas(rollDamp * authority.rollDamping);
    this.output.yaw = clampSas(
      yawDamp * authority.yawDamping + betaDamp * authority.betaDamping
    );
    return this.output;
  }

  reset(): void {
    this.output.pitch = 0;
    this.output.roll = 0;
    this.output.yaw = 0;
  }
}

function clampSas(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return THREE.MathUtils.clamp(value, -SAS_LIMIT, SAS_LIMIT);
}
