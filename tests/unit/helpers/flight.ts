import * as THREE from "three";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../../src/aircraft/FlightDynamics";
import { getAircraftById } from "../../../src/data/aircraft";

/**
 * Shared harness for the flight-model tests.
 *
 * Six test files had each grown their own near-identical copy of this preamble
 * — the same `neutral` input, the same configs, the same stepping loop — which
 * meant any change to `FlightDynamics.update`'s signature had to be made in six
 * places, and the copies had already drifted (some pass `groundHeight`, some do
 * not; some default to `crashesEnabled`, some do not). One copy, imported.
 */

export const spec = getAircraftById("f-14-tomcat");
export const NO_WIND = new THREE.Vector3();
export const DT = 1 / 60;
export const KNOTS = 1.94384;

export const neutral: FlightInput = {
  pitch: 0,
  roll: 0,
  yaw: 0,
  throttle: 0,
  pitchTrim: 0,
  brake: false,
  afterburner: false,
  directLaw: false
};

/** Assisted law with the steep-bank roll-out on — the default player setup. */
export const assisted: FlightConfig = {
  law: "assisted",
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: false
};

/** Assisted, but the steep-bank roll-out off so any commanded bank persists. */
export const turning: FlightConfig = { ...assisted, envelopeProtection: false };

/** Modern fly-by-wire without the gameplay assistance. */
export const realistic: FlightConfig = { ...assisted, law: "realistic", envelopeProtection: false };

/** Fully manual: direct law, no protections. */
export const manual: FlightConfig = { ...assisted, law: "direct", envelopeProtection: false };

/**
 * Advance the model.
 *
 * `groundHeight` and `geodeticAltitudeMSL` are exposed because they are the two
 * arguments `Game.ts` supplies in the real application and that no test
 * exercised — which is precisely where an in-flight failure can hide while the
 * whole suite stays green.
 */
export interface StepOptions {
  config?: FlightConfig;
  wind?: THREE.Vector3;
  groundHeight?: number;
  /** Supplied by Game.ts in the real app; omitted, the model falls back to position.y. */
  geodeticAltitudeMSL?: number;
  dt?: number;
  /** Called after every step, for sampling peaks mid-run. */
  onStep?: (state: FlightState, index: number) => void;
}

export function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  dynamics: FlightDynamics = new FlightDynamics(),
  options: StepOptions = {}
): void {
  const merged = { ...neutral, ...input };
  const {
    config = assisted,
    wind = NO_WIND,
    groundHeight = 0,
    geodeticAltitudeMSL,
    dt = DT,
    onStep
  } = options;

  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, wind, groundHeight, dt, geodeticAltitudeMSL);
    onStep?.(state, i);
  }
}

// ── State factories ──────────────────────────────────────────────────────────

/** Straight and level at cruise. */
export function cruising(altitude = 2000, speed = 240): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.65;
  state.velocity.set(0, 0, speed);
  return state;
}

/** Airborne at a given indicated speed in knots, optionally already banked. */
export function airborne(speedKt: number, altitude = 3000, bank = 0): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 1;
  if (bank !== 0) {
    state.orientation.multiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), bank)
    );
  }
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speedKt / KNOTS);
  return state;
}

/** Parked on a runway threshold at `elevation`, engines idle. */
export function onRunway(elevation = 0, z = -1100): FlightState {
  const state = createFlightState(
    spec,
    new THREE.Vector3(0, elevation + 6 * spec.scale, z),
    0
  );
  state.landed = true;
  state.gearDown = true;
  state.throttle = 0;
  return state;
}

// ── Attitude readouts ────────────────────────────────────────────────────────

const scratchUp = new THREE.Vector3();
const scratchRight = new THREE.Vector3();
const scratchForward = new THREE.Vector3();

/** Bank angle about the longitudinal axis, radians, positive right-wing-down. */
export function bankOf(state: FlightState): number {
  scratchUp.set(0, 1, 0).applyQuaternion(state.orientation);
  scratchRight.set(-1, 0, 0).applyQuaternion(state.orientation);
  return Math.atan2(-scratchRight.y, scratchUp.y);
}

export function bankDegrees(state: FlightState): number {
  return (bankOf(state) * 180) / Math.PI;
}

/** Compass heading, radians, from the nose vector. */
export function headingOf(state: FlightState): number {
  scratchForward.set(0, 0, 1).applyQuaternion(state.orientation);
  return Math.atan2(-scratchForward.x, scratchForward.z);
}

/** Signed shortest angular difference, radians — for accumulating a turn. */
export function angleDelta(from: number, to: number): number {
  let delta = to - from;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}

export { FlightDynamics, createFlightState };
export type { FlightConfig, FlightInput, FlightState };
