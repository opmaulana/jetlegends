import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  BODY_FORWARD,
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * B composes with everything, in every law.
 *
 * There is no combination table anywhere in this codebase, and that is the
 * design: B is a modifier on whatever the pilot is already asking for, so
 * `B + ↑`, `B + D`, `B + D + ↑`, `Shift + B + D + ↑` are each simply the sum of
 * their parts evaluated against the state the aircraft is in. The failure this
 * guards against is one input silently swallowing another — which is exactly
 * how a "combo" would look from the outside, and exactly what would force a
 * table to exist.
 *
 * Measured on the rotation of the *velocity vector*, because that is what the
 * pilot is actually buying, and on energy, because that is what it costs.
 */

const spec = getAircraftById("f-22-raptor");
const NO_WIND = new THREE.Vector3();
const DT = 1 / 60;

const neutral: FlightInput = {
  pitch: 0,
  roll: 0,
  yaw: 0,
  turn: 0,
  throttle: 0,
  pitchTrim: 0,
  brake: false,
  afterburner: false,
  directLaw: false
};

function airborne(speed = 320, altitude = 8_000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.9;
  state.pilotThrottle = 0.9;
  state.velocity.copy(BODY_FORWARD).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

interface Result {
  /** Total rotation of the flight path, degrees — what the manoeuvre bought. */
  pathRotation: number;
  peakLoad: number;
  peakBoards: number;
  speedLost: number;
}

function fly(
  law: FlightConfig["law"],
  input: Partial<FlightInput>,
  seconds = 6
): Result {
  const state = airborne();
  const dynamics = new FlightDynamics();
  const config: FlightConfig = {
    law,
    envelopeProtection: true,
    infiniteFuel: true,
    crashesEnabled: false
  };
  const merged = { ...neutral, ...input };
  const startSpeed = state.velocity.length();

  const previous = state.velocity.clone().normalize();
  const current = new THREE.Vector3();
  const result: Result = { pathRotation: 0, peakLoad: 0, peakBoards: 0, speedLost: 0 };

  for (let i = 0; i < Math.round(seconds / DT); i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, -10_000, DT);
    current.copy(state.velocity).normalize();
    result.pathRotation += Math.acos(
      THREE.MathUtils.clamp(previous.dot(current), -1, 1)
    );
    previous.copy(current);
    result.peakLoad = Math.max(result.peakLoad, state.gForce);
    result.peakBoards = Math.max(result.peakBoards, state.speedBrake);
  }

  result.pathRotation = (result.pathRotation * 180) / Math.PI;
  result.speedLost = startSpeed - state.velocity.length();
  return result;
}

describe("B composes with the pitch axis", () => {
  it("makes a held pull into a harder one", () => {
    const pull = fly("assisted", { pitch: 1 });
    const broken = fly("assisted", { pitch: 1, brake: true });

    expect(broken.pathRotation).toBeGreaterThan(pull.pathRotation * 1.2);
    expect(broken.peakLoad).toBeGreaterThan(pull.peakLoad);
    expect(broken.peakBoards).toBeGreaterThan(0.9);
    // And charges for it.
    expect(broken.speedLost).toBeGreaterThan(pull.speedLost + 40);
  });

  it("works nose-down too, where the cost is energy rather than curvature", () => {
    // A bunt is bounded by the law's negative-g limit long before the Break's
    // demand is, so `B + ↓` bends the path only a little harder than ↓ alone —
    // that is the protection working, not the combination failing. What B
    // unambiguously buys downhill is energy.
    const push = fly("assisted", { pitch: -1 });
    const broken = fly("assisted", { pitch: -1, brake: true });

    expect(broken.peakBoards).toBeGreaterThan(0.9);
    expect(broken.pathRotation).toBeGreaterThan(push.pathRotation);
    expect(broken.speedLost).toBeGreaterThan(push.speedLost + 40);
  });
});

describe("B composes with steering and with the pilot's own axes", () => {
  it("stacks A/D, the pitch axis and B without any of them swallowing another", () => {
    const steer = fly("assisted", { turn: 1 });
    const steerPull = fly("assisted", { turn: 1, pitch: 1 });
    const broken = fly("assisted", { turn: 1, pitch: 1, brake: true });

    // Adding the pilot's pull to the steering demand does more than steering …
    expect(steerPull.pathRotation).toBeGreaterThan(steer.pathRotation * 1.3);
    // … and adding B does more again.
    expect(broken.pathRotation).toBeGreaterThan(steerPull.pathRotation);
    expect(broken.peakBoards).toBeGreaterThan(0.9);
  });

  it("mirrors on A", () => {
    const right = fly("assisted", { turn: 1, pitch: 1, brake: true });
    const left = fly("assisted", { turn: -1, pitch: 1, brake: true });
    expect(Math.abs(left.pathRotation - right.pathRotation)).toBeLessThan(
      right.pathRotation * 0.25
    );
  });
});

describe("B under Direct Law", () => {
  it("still dumps energy, with the manual axes owning the manoeuvre", () => {
    // Shift removes the protected schedule by design — there is no protection
    // left for a Break to lift, because Direct has already removed it. What B
    // still does, and must, is open the boards.
    const direct = fly("realistic", { turn: 1, pitch: 1, directLaw: true });
    const broken = fly("realistic", { turn: 1, pitch: 1, brake: true, directLaw: true });

    expect(broken.peakBoards).toBeGreaterThan(0.9);
    expect(direct.peakBoards).toBeLessThan(0.1);
    expect(broken.speedLost).toBeGreaterThan(direct.speedLost);
    // And it is not a third, larger, scripted behaviour: the manoeuvre itself
    // stays the pilot's.
    expect(broken.pathRotation).toBeGreaterThan(direct.pathRotation * 0.8);
    expect(broken.pathRotation).toBeLessThan(direct.pathRotation * 1.25);
  });

  it("composes with the manual roll axis exactly as it does with A/D", () => {
    const flown = fly("realistic", { roll: 1, pitch: 1, directLaw: true });
    const broken = fly("realistic", { roll: 1, pitch: 1, brake: true, directLaw: true });

    expect(broken.peakBoards).toBeGreaterThan(0.9);
    expect(broken.speedLost).toBeGreaterThan(flown.speedLost);
  });
});
