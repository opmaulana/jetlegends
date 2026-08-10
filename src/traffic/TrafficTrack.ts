/**
 * Recent observation history for one aircraft identity, and what it implies.
 *
 * ## Why history is kept at all
 *
 * A single state vector is a snapshot: position, track, speed, vertical rate.
 * Prediction from one snapshot can only ever be a straight line, and a straight
 * line is wrong in exactly the situation where being wrong is most visible — an
 * aircraft in a turn. Four consecutive observations reading 081°, 085°, 090°,
 * 095° are not four independent facts about a straight-flying aeroplane. They
 * are one fact: it is turning right at about one degree per second, and it will
 * still be turning right when the next snapshot arrives ten seconds from now.
 *
 * So the estimator needs a short memory. This class is that memory, plus the
 * derivatives that fall out of it: turn rate, longitudinal acceleration, and a
 * measure of how much any of it can be trusted.
 *
 * ## Provider time, not arrival time
 *
 * Every rate here is differentiated against the *provider's* timestamps, never
 * against frame time or arrival time. A snapshot that spent eight seconds in
 * transit still describes an eight-second-old moment, and dividing a heading
 * change by the wrong interval produces a turn rate that is wrong by whatever
 * the network latency happened to be that minute.
 *
 * ## Confidence
 *
 * A contact is not simply "live" or "gone". It ages through states, and the
 * renderer is told which one it is in rather than being left to present a
 * minute-old extrapolation as though it were an observation. See
 * `TrafficConfidence`.
 */

import type { TrafficStateVector } from "./TrafficProvider";

/**
 * How much the current estimate still deserves to be believed.
 *
 * ```
 *   FRESH      observed within the provider's own update interval
 *   PREDICTED  dead reckoning, which is what dead reckoning is for
 *   DEGRADED   prediction is now mostly guess; the renderer should show it
 *   STALE      retained only so it can fade out rather than pop
 *   REMOVE     drop it
 * ```
 *
 * The important property is that a provider gap means PREDICTED, not frozen.
 * A temporary outage is the normal case, not an error.
 */
export type TrafficConfidence =
  | "fresh"
  | "predicted"
  | "degraded"
  | "stale"
  | "remove";

/** Seconds since last observation at which each state begins. */
export const CONFIDENCE_THRESHOLDS = {
  predicted: 12,
  degraded: 25,
  stale: 45,
  remove: 60
} as const;

export function confidenceFor(ageSeconds: number): TrafficConfidence {
  if (ageSeconds >= CONFIDENCE_THRESHOLDS.remove) return "remove";
  if (ageSeconds >= CONFIDENCE_THRESHOLDS.stale) return "stale";
  if (ageSeconds >= CONFIDENCE_THRESHOLDS.degraded) return "degraded";
  if (ageSeconds >= CONFIDENCE_THRESHOLDS.predicted) return "predicted";
  return "fresh";
}

/** What the recent history says about how the aircraft is manoeuvring. */
export interface TrackDerivatives {
  /** Radians per second, positive turning right. Zero when not established. */
  turnRateRadPerSec: number;
  /**
   * Whether the turn is consistent enough across the history to steer with.
   *
   * One pair of observations disagreeing with the next is noise in a quantised
   * track field, not a reversal. Prediction only curves when the evidence
   * actually holds together, because a confidently wrong curve is worse than a
   * straight line.
   */
  turnEstablished: boolean;
  /** Along-track acceleration, m/s². */
  accelerationMps2: number;
  /** Observations contributing to these figures. */
  samples: number;
  /** Seconds spanned by the contributing observations. */
  spanSeconds: number;
}

const EMPTY_DERIVATIVES: TrackDerivatives = {
  turnRateRadPerSec: 0,
  turnEstablished: false,
  accelerationMps2: 0,
  samples: 0,
  spanSeconds: 0
};

/** Observations kept. Enough to see a turn develop, few enough to stay cheap. */
const MAX_HISTORY = 8;
/**
 * Shortest interval between observations that may be differentiated, seconds.
 *
 * Two samples a tenth of a second apart carry no more information than one, but
 * dividing a quantised heading change by 0.1 manufactures an enormous turn
 * rate. Pairs closer together than this are skipped rather than trusted.
 */
const MIN_DIFFERENTIATION_DT = 1.5;
/** Beyond this an older observation says nothing about the current turn. */
const MAX_DIFFERENTIATION_DT = 30;
/** Turn rates below this are indistinguishable from track quantisation noise. */
const TURN_NOISE_FLOOR = (0.15 * Math.PI) / 180;
/** Airliners do not out-turn this; anything faster is a bad pair of samples. */
const MAX_CREDIBLE_TURN_RATE = (6 * Math.PI) / 180;

/** Shortest signed angular difference, radians. */
export function wrapAngle(radians: number): number {
  let value = radians;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

/**
 * A bounded ring of observations for one ICAO identity.
 *
 * Only observations that actually carried the field in question take part in
 * deriving that field's rate: a snapshot with no track is not evidence that the
 * aircraft stopped turning.
 */
export class TrafficTrack {
  private readonly history: TrafficStateVector[] = [];

  /** Most recent observation, or null before the first one arrives. */
  get latest(): TrafficStateVector | null {
    return this.history.length > 0 ? this.history[this.history.length - 1] : null;
  }

  get length(): number {
    return this.history.length;
  }

  /** Observations, oldest first. Exposed for telemetry and tests. */
  get observations(): readonly TrafficStateVector[] {
    return this.history;
  }

  push(sample: TrafficStateVector): void {
    const last = this.latest;
    // A repeated snapshot is common when polling faster than the provider
    // updates. It is not a new observation and must not enter the history,
    // where it would contribute a zero-length interval to every derivative.
    if (last && sample.timestamp <= last.timestamp) {
      // Still take the newer payload if it carries fields the old one lacked,
      // but do not lengthen the history with a duplicate moment.
      if (sample.timestamp === last.timestamp) {
        this.history[this.history.length - 1] = sample;
      }
      return;
    }
    this.history.push(sample);
    if (this.history.length > MAX_HISTORY) this.history.shift();
  }

  clear(): void {
    this.history.length = 0;
  }

  /**
   * Derive turn rate and acceleration from the retained observations.
   *
   * Turn rate is the dt-weighted mean of the pairwise rates, which lets a long
   * clean interval outweigh a short noisy one. It is only reported as
   * established when the pairwise rates agree in sign and the total heading
   * change over the window is larger than the field's own quantisation.
   */
  derive(): TrackDerivatives {
    const usable = this.history.filter((s) => s.headingReported && s.velocityReported);
    if (usable.length < 2) return EMPTY_DERIVATIVES;

    let weightedRate = 0;
    let totalWeight = 0;
    let positive = 0;
    let negative = 0;
    let pairs = 0;

    for (let i = 1; i < usable.length; i += 1) {
      const previous = usable[i - 1];
      const current = usable[i];
      const dt = current.timestamp - previous.timestamp;
      if (dt < MIN_DIFFERENTIATION_DT || dt > MAX_DIFFERENTIATION_DT) continue;

      const delta = wrapAngle(
        ((current.headingDeg - previous.headingDeg) * Math.PI) / 180
      );
      const rate = delta / dt;
      // A pair implying an impossible turn is a corrupt sample or a wrapped
      // identity, not a manoeuvre. Discard the pair, keep the track.
      if (Math.abs(rate) > MAX_CREDIBLE_TURN_RATE) continue;

      weightedRate += rate * dt;
      totalWeight += dt;
      pairs += 1;
      if (rate > TURN_NOISE_FLOOR) positive += 1;
      else if (rate < -TURN_NOISE_FLOOR) negative += 1;
    }

    if (totalWeight <= 0) return EMPTY_DERIVATIVES;

    const turnRateRadPerSec = weightedRate / totalWeight;
    const spanSeconds = usable[usable.length - 1].timestamp - usable[0].timestamp;

    // Established when the rate clears the noise floor and the pairs do not
    // contradict each other. A single pair can establish a turn — it is all
    // that exists early in a track's life — but two pairs pointing opposite
    // ways cannot.
    const consistent = positive === 0 || negative === 0;
    const turnEstablished =
      Math.abs(turnRateRadPerSec) > TURN_NOISE_FLOOR && consistent && pairs >= 1;

    const first = usable[0];
    const last = usable[usable.length - 1];
    const accelerationMps2 =
      spanSeconds >= MIN_DIFFERENTIATION_DT
        ? (last.groundSpeedMps - first.groundSpeedMps) / spanSeconds
        : 0;

    return {
      turnRateRadPerSec,
      turnEstablished,
      accelerationMps2,
      samples: usable.length,
      spanSeconds
    };
  }
}
