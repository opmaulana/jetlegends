/**
 * Frame-rate-independent smoothing primitives.
 *
 * Every follower in the game — the stick filter, the camera springs, the
 * exhaust spool — has to behave identically at 30, 60 and 144 fps. The naive
 * `value += (target - value) * 0.1` does not: it converges three times faster
 * on a 144 Hz display than on a 48 Hz one, so the aircraft literally handles
 * differently on different monitors. Everything here takes `dt` and uses a
 * closed-form solution, so a single long frame produces exactly the result the
 * equivalent run of short frames would.
 */

/**
 * Exponential approach: the fraction of the remaining gap to close in `dt`.
 *
 * `rate` is in units of "e-folds per second" — a rate of 5 removes ~99 % of the
 * error in a second. Unlike a fixed per-frame lerp this is exact for any `dt`.
 */
export function approachFactor(rate: number, dt: number): number {
  if (!(dt > 0) || !(rate > 0)) return 0;
  return 1 - Math.exp(-rate * dt);
}

/** Move `current` toward `target` at an exponential `rate`, dt-correct. */
export function approach(current: number, target: number, rate: number, dt: number): number {
  return current + (target - current) * approachFactor(rate, dt);
}

/**
 * A critically damped second-order follower.
 *
 * A first-order lag reaches 63 % of a step in one time constant and then crawls,
 * which on a control axis reads as "mushy then late". A critically damped
 * second-order system starts at zero velocity, accelerates, and arrives with no
 * overshoot at all — the response a spring-centred stick actually has, and the
 * only one that turns a binary key into something a pilot can modulate.
 *
 * The step below is the analytic solution of `ẍ = ω²(target − x) − 2ω ẋ`, so it
 * is unconditionally stable: even a 250 ms frame cannot make it ring or
 * diverge, which a Euler-integrated spring absolutely would.
 */
export class CriticalDamper {
  private value: number;
  private velocity = 0;

  constructor(initial = 0) {
    this.value = initial;
  }

  get position(): number {
    return this.value;
  }

  get rate(): number {
    return this.velocity;
  }

  /** Jump straight to a value, clearing the stored velocity. */
  reset(value = 0): void {
    this.value = value;
    this.velocity = 0;
  }

  /**
   * Advance one frame toward `target`.
   *
   * @param frequency Undamped natural frequency in rad/s. Roughly, the response
   *   reaches 26 % of a step in `1/ω`, 59 % in `2/ω` and 80 % in `3/ω`.
   */
  step(target: number, frequency: number, dt: number): number {
    if (!(dt > 0) || !Number.isFinite(target)) return this.value;
    const omega = Math.max(0.0001, frequency);
    const decay = Math.exp(-omega * dt);
    const error = this.value - target;
    const scaled = (this.velocity + omega * error) * dt;
    this.value = target + (error + scaled) * decay;
    this.velocity = (this.velocity - omega * scaled) * decay;
    return this.value;
  }
}

/**
 * Blend two unit-magnitude quantities the same way, for vectors and
 * quaternions: the caller supplies the interpolation, this supplies the amount.
 */
export function slerpFactor(rate: number, dt: number): number {
  return approachFactor(rate, dt);
}
