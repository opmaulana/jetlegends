/**
 * Turns an observation history into a current estimate of where an aircraft is.
 *
 * ## The straight-line problem
 *
 * Dead reckoning along the last reported track is correct for an aeroplane in
 * the cruise and badly wrong for one in a turn — which, near an airport, is
 * most of them. Ten seconds of straight-line prediction applied to an airliner
 * on a base-to-final turn puts it most of a kilometre outside the turn, and the
 * next observation then has to drag it back. The visible result is an aircraft
 * that lurches inward every time the network updates.
 *
 * The history already contains the answer. If the track has been rotating at a
 * steady rate, the aircraft is in a coordinated turn, and its path over the next
 * ten seconds is an arc rather than a line. Integrating the constant-rate turn
 * is exact and closed-form:
 *
 * ```
 *   north(t) = (V/ω)·[ sin(h₀ + ωt) − sin(h₀) ]
 *   east(t)  = (V/ω)·[ cos(h₀) − cos(h₀ + ωt) ]
 * ```
 *
 * with the straight-line case recovered continuously as ω → 0.
 *
 * ## What this deliberately does not do
 *
 * It does not extrapolate the turn indefinitely. An aircraft rolling out of a
 * turn stops turning, and the estimator has no way to know when — so the turn
 * rate is decayed toward zero over a horizon comparable to how long a turn
 * actually lasts. Predicting a full circle from four samples of a 90° turn
 * would be worse than not curving at all.
 *
 * Nor does it extrapolate climb indefinitely. A vertical rate carried forward
 * for a minute flies the aeroplane into orbit; it is decayed on a shorter
 * horizon than the turn, because level-off is both more common and more abrupt.
 */

import type { TrafficStateVector } from "./TrafficProvider";
import type { TrackDerivatives } from "./TrafficTrack";

const METERS_PER_DEGREE_LAT = 111_320;

/**
 * Seconds over which an unobserved turn is assumed to wash out.
 *
 * A typical airliner turn lasts something like half a minute. With no fresh
 * evidence the estimator relaxes toward wings-level over a comparable time
 * rather than carrying the rate forever.
 */
const TURN_DECAY_SECONDS = 25;
/** Vertical rate decays faster: level-off is abrupt and common. */
const CLIMB_DECAY_SECONDS = 20;
/** Acceleration is the least reliable derivative; it washes out quickest. */
const ACCEL_DECAY_SECONDS = 10;

/** The estimator's current belief about a real aircraft's real state. */
export interface PredictedTrafficState {
  latitudeDeg: number;
  longitudeDeg: number;
  altitudeMeters: number;
  /** True track at the predicted moment, degrees. */
  headingDeg: number;
  groundSpeedMps: number;
  verticalRateMps: number;
  /** Turn rate actually applied, radians/second, after decay. */
  turnRateRadPerSec: number;
  onGround: boolean;
}

/** Exponential relaxation toward zero over `tau` seconds. */
function decay(value: number, seconds: number, tau: number): number {
  if (seconds <= 0) return value;
  return value * Math.exp(-seconds / tau);
}

/**
 * Project an observation forward by `seconds` using its derived manoeuvre.
 *
 * @param sample The observation to project from.
 * @param derived What the recent history says the aircraft is doing.
 * @param seconds Real seconds to advance, including the observation's own age.
 */
export function estimateState(
  sample: TrafficStateVector,
  derived: TrackDerivatives,
  seconds: number
): PredictedTrafficState {
  const stationary = sample.onGround || sample.groundSpeedMps <= 0.5;
  if (stationary || seconds <= 0) {
    return {
      latitudeDeg: sample.latitudeDeg,
      longitudeDeg: sample.longitudeDeg,
      altitudeMeters: sample.altitudeMeters,
      headingDeg: sample.headingDeg,
      groundSpeedMps: sample.groundSpeedMps,
      verticalRateMps: sample.onGround ? 0 : sample.verticalRateMps,
      turnRateRadPerSec: 0,
      onGround: sample.onGround
    };
  }

  // Mean turn rate actually applied over the interval, after decay. Using the
  // midpoint value keeps the arc consistent with the heading the aircraft ends
  // up on, rather than over-curving early and under-curving late.
  const turnRate = derived.turnEstablished
    ? decay(derived.turnRateRadPerSec, seconds * 0.5, TURN_DECAY_SECONDS)
    : 0;

  // Speed, with acceleration applied at its own (short) decay and floored so a
  // decelerating track can never predict itself backwards along its heading.
  const meanAccel = decay(derived.accelerationMps2, seconds * 0.5, ACCEL_DECAY_SECONDS);
  const speed = Math.max(0, sample.groundSpeedMps + meanAccel * seconds);
  const meanSpeed = Math.max(0, (sample.groundSpeedMps + speed) * 0.5);

  const h0 = (sample.headingDeg * Math.PI) / 180;
  const sweep = turnRate * seconds;

  let north: number;
  let east: number;
  // Below this the arc formula divides by a vanishing ω and loses precision;
  // the straight-line limit it converges to is used instead. The two agree to
  // well under a metre at the changeover.
  if (Math.abs(turnRate) < 1e-6) {
    north = Math.cos(h0) * meanSpeed * seconds;
    east = Math.sin(h0) * meanSpeed * seconds;
  } else {
    const radius = meanSpeed / turnRate;
    north = radius * (Math.sin(h0 + sweep) - Math.sin(h0));
    east = radius * (Math.cos(h0) - Math.cos(h0 + sweep));
  }

  const latitudeDeg = sample.latitudeDeg + north / METERS_PER_DEGREE_LAT;
  const metersPerDegreeLon =
    METERS_PER_DEGREE_LAT
    * Math.max(0.05, Math.cos((sample.latitudeDeg * Math.PI) / 180));
  const longitudeDeg = sample.longitudeDeg + east / metersPerDegreeLon;

  // Vertical: decayed climb rate, integrated over the interval. Altitude is
  // floored at zero — an aircraft predicted below sea level is always an error.
  const meanVertical = sample.verticalRateReported
    ? decay(sample.verticalRateMps, seconds * 0.5, CLIMB_DECAY_SECONDS)
    : 0;
  const altitudeMeters = Math.max(0, sample.altitudeMeters + meanVertical * seconds);

  let headingDeg = ((sample.headingDeg + (sweep * 180) / Math.PI) % 360 + 360) % 360;
  if (!Number.isFinite(headingDeg)) headingDeg = sample.headingDeg;

  return {
    latitudeDeg,
    longitudeDeg,
    altitudeMeters,
    headingDeg,
    groundSpeedMps: speed,
    verticalRateMps: meanVertical,
    turnRateRadPerSec: turnRate,
    onGround: false
  };
}
