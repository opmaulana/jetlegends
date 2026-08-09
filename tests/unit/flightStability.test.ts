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

const spec = getAircraftById("f-14-tomcat");
const NO_WIND = new THREE.Vector3();
const DT = 1 / 60;
const KNOTS = 1.94384;

const neutral: FlightInput = {
  pitch: 0,
  roll: 0,
  yaw: 0,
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

function airborne(speedKt: number, altitude = 3000, bank = 0): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 1;
  if (bank !== 0) {
    state.orientation.multiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -bank)
    );
  }
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speedKt / KNOTS);
  return state;
}

/** Bank angle about the aircraft's own longitudinal axis, radians. */
function bankOf(state: FlightState): number {
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(state.orientation);
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(state.orientation);
  return Math.atan2(-right.y, up.y);
}

describe("hands-off stability", () => {
  /**
   * The flight-path hold used to sit outside every protection in the control
   * law, and its rate budget grows as 1/airspeed. Cruising hands-off, that fed
   * back on itself — alpha up, flat-plate drag up, speed down, budget up — and
   * the aircraft would depart in level flight and never accelerate out of it.
   */
  it("never departs the wing while cruising hands-off", () => {
    const state = airborne(300);
    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1 };

    let worstAlpha = 0;
    for (let i = 0; i < 60 * 120; i += 1) {
      dynamics.update(state, spec, input, config, NO_WIND, 0, DT);
      worstAlpha = Math.max(worstAlpha, Math.abs(state.alpha));
      expect(state.stalled).toBe(false);
    }
    // Comfortably inside the 0.30 rad stall break, with margin to spare.
    expect(worstAlpha).toBeLessThan(0.22);
  });

  /**
   * The regime the runaway actually bites in: slow, descending, and being
   * caught by the hold. The rate budget is (n−1)·g/v, so at 140 kt it is three
   * times what it is at cruise — and with the protection sitting on the pilot's
   * half of the command only, nothing stopped the hold from pulling the wing
   * straight past the stall while trying to arrest the descent.
   */
  it("recovers from a slow descent without departing", () => {
    // Body level, flight path 10° down: alpha starts at a legal 0.17 rad and it
    // is the hold's recovery pull — not the initial condition — that decides
    // whether the wing departs.
    const state = airborne(140, 4000);
    const speed = state.velocity.length();
    state.velocity.set(0, -Math.sin(0.175), Math.cos(0.175)).multiplyScalar(speed);
    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: true };

    let stalledFrames = 0;
    for (let i = 0; i < 60 * 45; i += 1) {
      dynamics.update(state, spec, input, config, NO_WIND, 0, DT);
      if (state.stalled) stalledFrames += 1;
    }
    expect(stalledFrames).toBe(0);
    // And it flies out of it rather than mushing along on the drag curve.
    expect(state.airspeed * KNOTS).toBeGreaterThan(300);
  });

  it("accelerates on full throttle instead of bleeding speed", () => {
    const state = airborne(220);
    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: true };
    const start = state.airspeed;

    for (let i = 0; i < 60 * 60; i += 1) {
      dynamics.update(state, spec, input, config, NO_WIND, 0, DT);
    }
    expect(state.airspeed * KNOTS).toBeGreaterThan(start * KNOTS + 200);
  });

  it("holds a bank the pilot set instead of rolling back to wings level", () => {
    const bank = 0.45; // ~26°, inside the hold band
    const state = airborne(320, 3000, bank);
    const dynamics = new FlightDynamics();

    for (let i = 0; i < 60 * 12; i += 1) {
      dynamics.update(state, spec, neutral, config, NO_WIND, 0, DT);
    }
    // Still turning, not snapped upright.
    expect(Math.abs(bankOf(state))).toBeGreaterThan(0.3);
  });

  it("still recovers from a bank steeper than the hold band", () => {
    const state = airborne(320, 6000, 1.25); // ~72°, well past the limit
    const dynamics = new FlightDynamics();

    for (let i = 0; i < 60 * 20; i += 1) {
      dynamics.update(state, spec, neutral, config, NO_WIND, 0, DT);
    }
    // Eased back to roughly the edge of the hold band (~55°), not left on its
    // side. It must not snap to wings level either — a turn you were left in is
    // a turn you keep.
    expect(Math.abs(bankOf(state))).toBeLessThan(1.05);
    expect(Math.abs(bankOf(state))).toBeGreaterThan(0.6);
  });
});
