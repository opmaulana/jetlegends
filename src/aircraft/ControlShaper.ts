import { CriticalDamper } from "../utils/smoothing";

/**
 * The layer between a key and a control demand.
 *
 * ## Why this exists
 *
 * A keyboard is a two-state device and a control surface is not. Feeding
 * `keydown = 1, keyup = 0` straight into a flight controller is a step input on
 * every tap, and no amount of tuning downstream can fix a step: the airframe
 * either responds to it (and the aircraft snaps) or it does not (and the
 * aircraft feels dead). Everything the player experiences as "twitchy",
 * "over-sensitive" or "easy to over-control" is that step arriving at a
 * fly-by-wire loop that was designed for an analogue stick.
 *
 * So the raw key becomes a *virtual stick position*:
 *
 * ```
 *   key            raw target          shaped command
 *   ─────          ──────────          ──────────────
 *   tap  (60 ms)   1 for 60 ms    →    ~0.05   small correction
 *   hold (150 ms)  1 for 150 ms   →    ~0.35   confident manoeuvre
 *   hold (400 ms)  1              →    ~0.98   full authority
 * ```
 *
 * Two stages produce that. First a critically damped second-order follower —
 * the closest cheap model of a real spring-centred stick, and the reason a tap
 * is a nudge rather than a jerk. Then an expo curve, which is what buys
 * precision near centre without costing anything at full deflection.
 *
 * ## Why expo comes *after* the filter
 *
 * On a gamepad, expo is conventionally applied to the raw axis. On a keyboard
 * the raw axis only ever holds 0 or ±1, where every curve is the identity — so
 * applied there it would do nothing at all. The intermediate values that make a
 * keyboard flyable are the ones the filter creates, so the curve has to be
 * applied to the filter's output. Doing it in that order also means one code
 * path serves both devices, with the analogue stick simply arriving at the
 * filter already partially deflected.
 */

/**
 * The four shaped axes.
 *
 * `turn` is not a control surface. It is the A/D fighter-steering *intent* — "put
 * the aeroplane into a turn this way" — and it is shaped here for the same reason
 * the others are: a key is a step, and a step in steering intent produces a step
 * in the bank the director asks for. It is deliberately the slowest and most
 * heavily damped of the four, because it represents a decision rather than a
 * hand movement.
 */
export type ControlAxis = "pitch" | "roll" | "yaw" | "turn";

export interface AxisShape {
  /**
   * Natural frequency of the stick follower, rad/s, while deflecting.
   *
   * This is the single number that sets how the axis feels. Roll is fastest
   * because roll authority is most of what makes a fighter feel alive; pitch is
   * a little more progressive because pitch is where over-control hurts; yaw is
   * heavily damped because a snatched bootful of rudder is never what the pilot
   * meant.
   */
  deflect: number;
  /**
   * Frequency while returning toward centre. Higher than `deflect`: a
   * spring-loaded stick snaps back faster than a hand can push it, and a slow
   * centre makes the aircraft feel like it is still flying the last input.
   */
  centre: number;
  /** 0 = linear, 1 = pure cubic. Mixes `x` with `x³`, sign preserved. */
  expo: number;
}

/**
 * Keyboard shaping, per axis.
 *
 * Deliberately not one shared constant: the axes have genuinely different jobs,
 * and giving them the same filter is why "smooth enough for pitch" always meant
 * "sluggish for roll".
 */
export const KEYBOARD_SHAPE: Record<ControlAxis, AxisShape> = {
  roll: { deflect: 13.5, centre: 19, expo: 0.42 },
  pitch: { deflect: 10.5, centre: 15, expo: 0.5 },
  yaw: { deflect: 7.5, centre: 12, expo: 0.55 },
  // Steering intent, not stick position, and close to linear because "how hard
  // do I want to turn" has no reason to be soft near centre the way a surface
  // command does. Quick enough that pressing D reads as a decision the aircraft
  // acts on immediately — the airframe's own roll rate is what actually limits
  // how fast the bank arrives, and it should be the only thing that does.
  turn: { deflect: 9, centre: 12, expo: 0.2 }
};

/**
 * Keyboard shaping while the manoeuvre law is engaged.
 *
 * The stick is the pilot's hand, and in Direct Law the hand is moving fast and
 * decisively. Every axis reaches full authority in roughly 180–250 ms instead of
 * ~400, and the centre expo drops because precision near neutral is not what
 * this mode is for — committing to an input is.
 *
 * Yaw changes the most, proportionally. Under Normal Law it is heavily filtered
 * because a snatched bootful of rudder is almost never what the pilot meant;
 * under Direct Law it very much is, because pointing the aircraft in yaw at high
 * alpha is half of what the mode exists to do.
 *
 * What this is *not* is a passthrough. Even here the raw key never becomes an
 * instantaneous full deflection: a step command at the top of the envelope is a
 * rate no one can meter, and it is the shortest path to keyboard-induced
 * oscillation. Fast is the goal; instantaneous is a bug.
 */
export const DIRECT_KEYBOARD_SHAPE: Record<ControlAxis, AxisShape> = {
  roll: { deflect: 26, centre: 30, expo: 0.22 },
  pitch: { deflect: 21, centre: 26, expo: 0.26 },
  yaw: { deflect: 18, centre: 24, expo: 0.3 },
  // Unchanged by Direct Law. The turn director is a Normal-Law facility; Shift
  // hands the aircraft to the pilot rather than making the avionics keener.
  turn: { deflect: 9, centre: 12, expo: 0.2 }
};

/**
 * Analogue shaping under the manoeuvre law.
 *
 * Barely different from the normal analogue profile, and deliberately so: a
 * stick already carries the pilot's intent as a continuous position, so there is
 * very little filtering left to remove. The gap between Normal and Direct is
 * large on a keyboard because that is where the filter is doing real work.
 */
export const DIRECT_ANALOG_SHAPE: Record<ControlAxis, AxisShape> = {
  roll: { deflect: 40, centre: 44, expo: 0.18 },
  pitch: { deflect: 36, centre: 40, expo: 0.22 },
  yaw: { deflect: 30, centre: 34, expo: 0.24 },
  turn: { deflect: 9, centre: 12, expo: 0.18 }
};

/**
 * Analogue shaping, per axis.
 *
 * A stick already carries the pilot's intent as a continuous position, so the
 * follower is only there to take the edge off sensor noise and a snapped
 * release. Over-filtering an analogue axis is a real and common mistake — it
 * throws away the one advantage the hardware has.
 */
export const ANALOG_SHAPE: Record<ControlAxis, AxisShape> = {
  roll: { deflect: 32, centre: 36, expo: 0.35 },
  pitch: { deflect: 28, centre: 32, expo: 0.4 },
  yaw: { deflect: 22, centre: 26, expo: 0.45 },
  turn: { deflect: 9, centre: 12, expo: 0.18 }
};

/** Below this the stick is centred; above it, the pilot means it. */
export const ANALOG_DEADZONE = 0.13;

/**
 * Apply a stick deadzone and rescale the remainder to the full range.
 *
 * Rescaling matters: clamping to zero inside the deadzone without stretching
 * what is left leaves a step at the edge, so the first millimetre of usable
 * travel commands 13 % deflection.
 */
export function applyDeadzone(value: number, deadzone = ANALOG_DEADZONE): number {
  const magnitude = Math.abs(value);
  if (magnitude <= deadzone) return 0;
  const scaled = (magnitude - deadzone) / (1 - deadzone);
  return Math.sign(value) * Math.min(1, scaled);
}

/**
 * Smooth, monotonic expo blend between linear and cubic response.
 *
 * Monotonic matters as much as smooth: a curve that is not strictly increasing
 * gives two stick positions the same command, which reads to the pilot as the
 * control momentarily sticking.
 */
export function expoCurve(value: number, expo: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  const magnitude = Math.abs(clamped);
  const blend = Math.max(0, Math.min(1, expo));
  const shaped = magnitude * (1 - blend) + magnitude * magnitude * magnitude * blend;
  return Math.sign(clamped) * shaped;
}

/** One axis's raw demand and everything the shaper made of it. */
export interface ShapedAxis {
  /** The demand before any shaping: −1, 0 or +1 from a key, or the stick. */
  raw: number;
  /** Virtual stick position after the second-order follower. */
  filtered: number;
  /** Filtered position through the expo curve — what the control law receives. */
  command: number;
  /** Rate of change of the virtual stick, per second. */
  velocity: number;
}

function emptyAxis(): ShapedAxis {
  return { raw: 0, filtered: 0, command: 0, velocity: 0 };
}

/**
 * Holds the virtual stick between frames for all three attitude axes.
 *
 * State lives here rather than in `InputManager` so the same shaping can be
 * driven from a test, from a replay, or from the touch stick without any of
 * them needing a DOM.
 */
export class ControlShaper {
  private readonly dampers: Record<ControlAxis, CriticalDamper> = {
    pitch: new CriticalDamper(),
    roll: new CriticalDamper(),
    yaw: new CriticalDamper(),
    turn: new CriticalDamper()
  };

  private readonly output: Record<ControlAxis, ShapedAxis> = {
    pitch: emptyAxis(),
    roll: emptyAxis(),
    yaw: emptyAxis(),
    turn: emptyAxis()
  };

  /** Drop the stick to centre — a respawn, a pause, or losing window focus. */
  reset(): void {
    for (const axis of ["pitch", "roll", "yaw", "turn"] as const) {
      this.dampers[axis].reset(0);
      this.output[axis] = emptyAxis();
    }
  }

  /** Last shaped result for an axis, for telemetry and the HUD. */
  read(axis: ControlAxis): ShapedAxis {
    return this.output[axis];
  }

  /**
   * Shape one axis for this frame.
   *
   * @param analog True when the demand came from a stick rather than a key, in
   *   which case the follower barely intervenes.
   */
  update(
    axis: ControlAxis,
    raw: number,
    dt: number,
    analog: boolean,
    directBlend = 0
  ): ShapedAxis {
    const target = Math.max(-1, Math.min(1, Number.isFinite(raw) ? raw : 0));
    // Interpolated rather than switched, for the same reason the control laws
    // are: swapping filter coefficients discontinuously puts a step through the
    // virtual stick, and the whole purpose of this class is that steps never
    // reach the aircraft.
    const blend = Math.max(0, Math.min(1, directBlend));
    const normal = (analog ? ANALOG_SHAPE : KEYBOARD_SHAPE)[axis];
    const direct = (analog ? DIRECT_ANALOG_SHAPE : DIRECT_KEYBOARD_SHAPE)[axis];
    const shape: AxisShape = blend <= 0
      ? normal
      : {
        deflect: normal.deflect + (direct.deflect - normal.deflect) * blend,
        centre: normal.centre + (direct.centre - normal.centre) * blend,
        expo: normal.expo + (direct.expo - normal.expo) * blend
      };
    const damper = this.dampers[axis];

    // Returning is judged against the *filtered* position, not the raw one: a
    // reversal (stick hard over, key released, opposite key pressed) is a
    // deflection in the new direction, not a return to centre, and treating it
    // as a return would make a reversal snap.
    const returning = Math.abs(target) < Math.abs(damper.position);
    const frequency = returning ? shape.centre : shape.deflect;

    const filtered = damper.step(target, frequency, dt);
    // Kill the exponential tail so a released key reaches true zero rather than
    // leaving a permanent hundredth of a unit of aileron in.
    const settled = target === 0 && Math.abs(filtered) < 0.0015 ? 0 : filtered;
    if (settled === 0 && filtered !== 0) damper.reset(0);

    const result = this.output[axis];
    result.raw = target;
    result.filtered = settled;
    result.command = expoCurve(settled, shape.expo);
    result.velocity = damper.rate;
    return result;
  }
}
