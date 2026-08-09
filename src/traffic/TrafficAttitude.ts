/**
 * The attitude a live aircraft is flying at, inferred from its reported track.
 *
 * ## Why this has to be inferred
 *
 * A state vector gives position, altitude, true track, ground speed and
 * vertical rate. It does not give pitch or bank, because the surveillance
 * downlink was never designed to. So the renderer had only heading to work
 * with, and every aircraft in the sky flew perfectly flat: level in the climb,
 * level in the descent, and level through a 180° turn onto final. Nothing looks
 * more obviously fake than an airliner carving a turn with its wings level.
 *
 * All three angles are recoverable from what *is* reported, because they are not
 * independent of the flight path:
 *
 *  - **Pitch** follows from climb gradient. An aircraft climbing at 12 m/s over
 *    a ground speed of 130 m/s is on a 5.3° flight path, and its nose sits a few
 *    degrees above that at its cruise angle of attack.
 *  - **Bank** follows from turn rate. A coordinated turn is the *only* way a
 *    transport aircraft changes heading, and the geometry is exact:
 *    `tan φ = V·ω / g`. Watch how fast the track is rotating and the bank angle
 *    is not a guess.
 *
 * ## Why it is smoothed
 *
 * Reported track is quantised and arrives every few seconds, so differentiating
 * it raw produces a bank angle that snaps between values several degrees apart
 * and reads as a twitch rather than a turn. The heading rate is therefore
 * low-passed before it becomes an angle. The lag this introduces is worth far
 * more than it costs: a smooth turn that starts a moment late is convincing,
 * and a jittery one never is.
 */

/** Attitude in radians, in the usual aviation senses. */
export interface TrafficAttitude {
  /** Nose above the horizon. */
  pitch: number;
  /** Right-wing-down. */
  bank: number;
}

const GRAVITY = 9.81;
/** Degrees per second of turn below which an aircraft counts as tracking straight. */
const TURN_DEADBAND = 0.05;
/** Nobody in the traffic feed is doing aerobatics. */
const MAX_BANK = 0.61; // 35°
const MAX_PITCH = 0.35; // 20°
/**
 * Typical transport cruise angle of attack.
 *
 * The nose sits a little above the flight path even in level flight, which is
 * why an airliner on the ILS looks nose-up rather than nose-down.
 */
const BODY_INCIDENCE = 0.035;

/**
 * Smooths a reported heading into a usable turn rate.
 *
 * Stateful because a rate is a difference between frames, and the wrap at 360°
 * has to be handled or every pass through north produces a full-deflection roll
 * in the wrong direction.
 */
export class HeadingRateTracker {
  private previous: number | null = null;
  private rate = 0;

  /** Current smoothed turn rate, radians per second, positive turning right. */
  get turnRate(): number {
    return this.rate;
  }

  reset(): void {
    this.previous = null;
    this.rate = 0;
  }

  /**
   * @param headingDeg Reported true track.
   * @param dt Seconds since the last update.
   * @param smoothing Time constant, seconds.
   */
  update(headingDeg: number, dt: number, smoothing = 2.5): number {
    const heading = (headingDeg * Math.PI) / 180;
    if (this.previous === null || dt <= 0) {
      this.previous = heading;
      return this.rate;
    }
    // Shortest way round, so crossing north is a small change rather than a
    // 2π one. Without this an aircraft tracking 359°→001° reads as having spun
    // almost the whole way round in a single frame.
    let delta = heading - this.previous;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    this.previous = heading;

    const instantaneous = delta / dt;
    const alpha = 1 - Math.exp(-dt / Math.max(0.05, smoothing));
    this.rate += (instantaneous - this.rate) * alpha;
    return this.rate;
  }
}

/**
 * Recover pitch and bank from the reported flight path.
 *
 * @param groundSpeedMps Ground speed.
 * @param verticalRateMps Positive climbing.
 * @param turnRateRadPerSec Smoothed heading rate — see `HeadingRateTracker`.
 * @param onGround True while taxiing, where none of this applies.
 */
export function trafficAttitude(
  groundSpeedMps: number,
  verticalRateMps: number,
  turnRateRadPerSec: number,
  onGround: boolean
): TrafficAttitude {
  // On the ground an aircraft sits on its gear. Its "turn rate" while taxiing a
  // curved taxiway is real but has nothing to do with bank, and applying the
  // coordinated-turn relation there would roll parked traffic onto a wingtip.
  if (onGround) return { pitch: 0, bank: 0 };

  const speed = Math.max(1, groundSpeedMps);

  // Flight-path angle, plus the incidence the body carries above it.
  const pathAngle = Math.atan2(verticalRateMps, speed);
  const pitch = clamp(pathAngle + BODY_INCIDENCE, -MAX_PITCH, MAX_PITCH);

  // Coordinated turn: tan φ = V·ω / g. Exact for the only way a transport
  // aircraft ever changes heading.
  const rate = Math.abs(turnRateRadPerSec) < (TURN_DEADBAND * Math.PI) / 180
    ? 0
    : turnRateRadPerSec;
  const bank = clamp(Math.atan((speed * rate) / GRAVITY), -MAX_BANK, MAX_BANK);

  return { pitch, bank };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < min ? min : value > max ? max : value;
}
