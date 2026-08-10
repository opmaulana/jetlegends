import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * The same manoeuvre at four frame rates.
 *
 * The physics runs on a 240 Hz fixed step with a carried remainder, so a display
 * frame is only a request to consume some wall time — never a step size. This
 * pins that property against the *new* control path in particular: the turn
 * director, the Tactical Break and the speed-brake actuator all integrate state
 * across frames, and any one of them accidentally scaling with the frame delta
 * would make a break turn at 30 fps a different manoeuvre from the same break
 * turn at 144.
 */

const spec = getAircraftById("f-22-raptor");
const NO_WIND = new THREE.Vector3();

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

const config: FlightConfig = {
  law: "assisted",
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: false
};

function airborne(speed = 280, altitude = 8000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.85;
  state.velocity.set(0, 0, speed);
  return state;
}

const forward = new THREE.Vector3();
const up = new THREE.Vector3();
const right = new THREE.Vector3();

interface Outcome {
  heading: number;
  bank: number;
  altitude: number;
  airspeed: number;
  speedBrake: number;
}

function run(input: Partial<FlightInput>, seconds: number, fps: number): Outcome {
  const state = airborne();
  const dynamics = new FlightDynamics();
  const merged = { ...neutral, ...input };
  const dt = 1 / fps;
  const steps = Math.round(seconds * fps);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, -20_000, dt);
  }
  forward.set(0, 0, 1).applyQuaternion(state.orientation);
  up.set(0, 1, 0).applyQuaternion(state.orientation);
  right.set(-1, 0, 0).applyQuaternion(state.orientation);
  return {
    heading: Math.atan2(-forward.x, forward.z),
    bank: Math.atan2(-right.y, up.y),
    altitude: state.position.y,
    airspeed: state.airspeed,
    speedBrake: state.speedBrake
  };
}

function compare(input: Partial<FlightInput>, seconds: number, label: string): void {
  const rates = [30, 60, 120, 240];
  const results = rates.map((fps) => run(input, seconds, fps));
  const reference = results[1]; // 60 fps

  for (let i = 0; i < rates.length; i += 1) {
    const outcome = results[i];
    const at = `${label} at ${rates[i]} fps`;
    // Broadly equivalent, not bit-identical: a different number of display
    // frames means the fixed-step remainder lands differently, so the two runs
    // are a fraction of a physics step apart from the first frame onward.
    expect(Math.abs(outcome.bank - reference.bank), `${at}: bank`).toBeLessThan(0.12);
    expect(
      Math.abs(angleDelta(outcome.heading, reference.heading)),
      `${at}: heading`
    ).toBeLessThan(0.15);
    expect(
      Math.abs(outcome.altitude - reference.altitude),
      `${at}: altitude`
    ).toBeLessThan(120);
    expect(
      Math.abs(outcome.airspeed - reference.airspeed),
      `${at}: airspeed`
    ).toBeLessThan(12);
    expect(
      Math.abs(outcome.speedBrake - reference.speedBrake),
      `${at}: speed brake`
    ).toBeLessThan(0.06);
  }
}

function angleDelta(a: number, b: number): number {
  let delta = a - b;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}

describe("frame rate does not change the manoeuvre", () => {
  it("flies the same A/D turn at 30, 60, 120 and 240 fps", () => {
    compare({ turn: 1, throttle: 0.3 }, 6, "A/D turn");
  });

  it("flies the same Tactical Break at every frame rate", () => {
    compare({ turn: 1, brake: true, throttle: 0.3 }, 6, "B + D break");
  });

  it("flies the same manual roll and pull at every frame rate", () => {
    compare({ roll: 1, pitch: 0.5, throttle: 0.5 }, 4, "roll and pull");
  });

  it("flies the same rudder input at every frame rate", () => {
    compare({ yaw: 1, throttle: 0.3 }, 4, "rudder");
  });
});
