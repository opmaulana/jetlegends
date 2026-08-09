/**
 * The aircraft's actual moving parts, and the fact that they take time to move.
 *
 * ## Why the control law's output is not a surface position
 *
 * Everything upstream of here deals in *demands*: the pilot asks for pitch, the
 * law decides how much of it to grant, the allocator works out which surfaces
 * would produce it. None of that is constrained by the physical world. A demand
 * can step from 0 to 1 in a single frame, and until now so could the surface —
 * which meant a keyboard tap produced an instantaneous full-travel deflection,
 * an infinite hinge rate, and a moment impulse no hydraulic actuator could
 * deliver.
 *
 * That matters most in exactly the mode this was built for. Direct Law is meant
 * to feel immediate and dangerous; it is not meant to be able to do impossible
 * things. Rate limiting is what keeps those two apart: the surfaces move as fast
 * as real actuators move, and no faster, so a violent input is answered
 * violently but not instantly. It is also the cheapest available defence against
 * keyboard-induced oscillation, because a step command simply cannot arrive at
 * the airframe as a step.
 *
 * ## Why the physics and the visuals share this
 *
 * The detailed F-22 model already has dynamically rigged stabilators, flaperons
 * and rudders, and the flight model separately had an `elevator`/`aileron`/
 * `rudder` triple that did not correspond to any of them. Two descriptions of
 * the same aircraft, free to disagree. This is the one both now read.
 */

/** Every independently commanded surface on the aircraft. */
export interface EffectorState {
  /** All-moving horizontal tails. Symmetric for pitch, differential for roll. */
  stabilatorLeft: number;
  stabilatorRight: number;
  /** Combined flap/aileron surfaces. Symmetric for lift, differential for roll. */
  flaperonLeft: number;
  flaperonRight: number;
  /** Canted vertical tails. */
  rudderLeft: number;
  rudderRight: number;
  /** Pitch-axis thrust-vectoring nozzle deflection, -1..1 of full travel. */
  nozzlePitch: number;
}

export type EffectorKey = keyof EffectorState;

export const EFFECTOR_KEYS: readonly EffectorKey[] = [
  "stabilatorLeft",
  "stabilatorRight",
  "flaperonLeft",
  "flaperonRight",
  "rudderLeft",
  "rudderRight",
  "nozzlePitch"
];

export function createEffectorState(): EffectorState {
  return {
    stabilatorLeft: 0,
    stabilatorRight: 0,
    flaperonLeft: 0,
    flaperonRight: 0,
    rudderLeft: 0,
    rudderRight: 0,
    nozzlePitch: 0
  };
}

/**
 * Maximum travel rate, in fractions of full deflection per second.
 *
 * A large all-moving tail is heavy and comparatively slow; a flaperon is small
 * and quick; a thrust-vectoring nozzle is a big mechanical assembly carrying the
 * full exhaust load and is the slowest thing on the aircraft. Getting the
 * *ordering* right matters more than the absolute figures: it is what makes roll
 * answer before pitch, and what stops thrust vectoring from being a free
 * instant-response axis at high alpha.
 *
 * Expressed per second of full travel, so 4.0 means the surface can go from hard
 * over one way to hard over the other in half a second.
 */
const EFFECTOR_RATE: Record<EffectorKey, number> = {
  stabilatorLeft: 4.0,
  stabilatorRight: 4.0,
  flaperonLeft: 5.5,
  flaperonRight: 5.5,
  rudderLeft: 4.5,
  rudderRight: 4.5,
  nozzlePitch: 2.6
};

/**
 * Advance the surfaces toward what was commanded, at their real hinge rates.
 *
 * Deliberately a hard rate limit rather than a smoothing filter. A filter never
 * quite arrives and always leaks some of a step through immediately, which is
 * both less accurate and — for the oscillation problem this exists to prevent —
 * less effective. An actuator has a top speed.
 */
export function stepEffectors(
  state: EffectorState,
  command: EffectorState,
  dt: number
): EffectorState {
  for (const key of EFFECTOR_KEYS) {
    const target = clampUnit(command[key]);
    const limit = EFFECTOR_RATE[key] * dt;
    const delta = target - state[key];
    state[key] = Math.abs(delta) <= limit ? target : state[key] + Math.sign(delta) * limit;
  }
  return state;
}

export function resetEffectors(state: EffectorState): void {
  for (const key of EFFECTOR_KEYS) state[key] = 0;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < -1 ? -1 : value > 1 ? 1 : value;
}
