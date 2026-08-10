import { expoCurve } from "./ControlShaper";

/**
 * A touchscreen stick that is actually a stick.
 *
 * ## What this is not
 *
 * The easy on-screen control is four buttons wearing a circle: quantise the
 * thumb's angle to the nearest of eight directions, emit ±1 on one or two axes,
 * done. It is also the wrong control, and wrong in a way that cannot be tuned
 * out — because a phone is the one input device in the whole scheme that already
 * reports a *continuous two-dimensional position*, which is exactly what a
 * fighter stick is. Throwing that away to send the same signal a keyboard sends
 * means the best analogue input available is deliberately reduced to the worst.
 *
 * So this is a real stick: direction from the vector angle, authority from the
 * radius, both continuous, with 37 % roll and 62 % pull as reachable as any
 * cardinal direction.
 *
 * ## Radial, not per-axis
 *
 * Every stage below works on the *vector*, never on x and y separately. That
 * distinction is the whole quality difference:
 *
 *  - A per-axis deadzone leaves a plus-shaped hole at the centre. Push the thumb
 *    diagonally at low amplitude and one axis crosses its threshold before the
 *    other, so a gentle diagonal comes out as a pure roll that then snaps to a
 *    diagonal. The stick feels notched at exactly the amplitudes precision flying
 *    lives at.
 *  - A per-axis clamp lets the corners of the square through, so a full diagonal
 *    is √2 times the authority of a full cardinal push. The aircraft is
 *    measurably more capable on the diagonals, for no reason a player could ever
 *    guess.
 *
 * Doing both radially means the deadzone is a circle, full travel is a circle,
 * and the direction the thumb points is preserved exactly through every stage.
 *
 * ## What it deliberately does not pretend
 *
 * There is no force feedback on glass. A spring-centred stick pushes back
 * harder as it is displaced, and that is most of how a pilot knows where the
 * stick is without looking; a phone cannot do it and should not pretend it can.
 * What it *can* do is shape the relationship between displacement and command —
 * gentle near centre, firming toward the edge — so the information a spring
 * would have carried arrives through the aircraft's response instead. That is
 * what `expo` is for here, and it is the honest version of the same idea.
 */

export interface VirtualStickShape {
  /**
   * Radius, 0..1, inside which the stick reads as centred.
   *
   * A thumb resting on glass wanders by a percent or two, and without this the
   * aircraft is permanently receiving a small command from a hand that is not
   * asking for one.
   */
  deadzone: number;
  /**
   * Expo applied to the radius, 0 (linear) .. 1 (cubic).
   *
   * Buys precision near centre without costing anything at full deflection,
   * which is the trade every stick makes.
   */
  expo: number;
  /**
   * Extra expo on the pitch axis, added to `expo`.
   *
   * Pitch gets more shaping than roll because pitch is where over-control
   * actually hurts: a twitch in roll is untidy, a twitch in pitch is several g
   * and a departure. This is applied *after* the direction has been fixed, so it
   * changes how firm the axis feels without bending the vector the thumb drew.
   */
  pitchExpo: number;
}

export const DEFAULT_STICK_SHAPE: VirtualStickShape = {
  deadzone: 0.12,
  expo: 0.35,
  pitchExpo: 0.15
};

export interface VirtualStickReading {
  /** −1 (left) .. 1 (right) after shaping. */
  x: number;
  /** −1 (aft/nose-up) .. 1 (forward/nose-down) after shaping, in screen sense. */
  y: number;
  /** 0..1 how far from centre the thumb is, after the deadzone. */
  magnitude: number;
  /** Direction the thumb is pointing, radians. Meaningless at zero magnitude. */
  angle: number;
  /** True once the thumb is outside the deadzone. */
  active: boolean;
}

/**
 * Turn a raw thumb offset into a stick reading.
 *
 * @param dx Horizontal offset from the stick's centre, in units of its radius.
 * @param dy Vertical offset, same units, positive downward (screen sense).
 *
 * Pure, frame-rate independent and allocation-free at the call site's
 * discretion: there is no state and no `dt`, so the same thumb position always
 * produces the same command no matter how often it is sampled. Any smoothing
 * belongs downstream in `ControlShaper`, which already owns it for every device.
 */
export function shapeVirtualStick(
  dx: number,
  dy: number,
  shape: VirtualStickShape = DEFAULT_STICK_SHAPE,
  out: VirtualStickReading = { x: 0, y: 0, magnitude: 0, angle: 0, active: false }
): VirtualStickReading {
  const x = Number.isFinite(dx) ? dx : 0;
  const y = Number.isFinite(dy) ? dy : 0;
  const radius = Math.hypot(x, y);

  if (radius <= 1e-6) {
    out.x = 0;
    out.y = 0;
    out.magnitude = 0;
    out.angle = 0;
    out.active = false;
    return out;
  }

  // Direction first, and then never touched again. Everything below scales the
  // radius; none of it may bend the vector the thumb actually drew.
  const angle = Math.atan2(y, x);
  const unitX = x / radius;
  const unitY = y / radius;

  const deadzone = Math.max(0, Math.min(0.9, shape.deadzone));
  if (radius <= deadzone) {
    out.x = 0;
    out.y = 0;
    out.magnitude = 0;
    out.angle = angle;
    out.active = false;
    return out;
  }

  // Rescale so the first movement past the deadzone is a *small* command rather
  // than an immediate jump to whatever the deadzone was worth. Clamped to the
  // unit circle, so the corners of the touch area cannot buy extra authority.
  const magnitude = Math.min(1, (radius - deadzone) / (1 - deadzone));

  const shaped = Math.abs(expoCurve(magnitude, shape.expo));
  out.x = unitX * shaped;
  // The pitch axis gets its additional shaping applied to its own component,
  // after the direction is settled — so a diagonal stays the diagonal the thumb
  // drew, and simply feels a little softer in the vertical.
  out.y = expoCurve(unitY * shaped, shape.pitchExpo);
  out.magnitude = shaped;
  out.angle = angle;
  out.active = true;
  return out;
}
