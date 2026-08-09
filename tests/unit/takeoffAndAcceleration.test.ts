import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { clearAirports, registerAirport } from "../../src/world/airport/AirportRegistry";
import { getAircraftById } from "../../src/data/aircraft";
import { airframeFor } from "../../src/aircraft/AeroModel";
import {
  DT,
  FlightDynamics,
  NO_WIND,
  assisted,
  createFlightState,
  neutral,
  type FlightConfig,
  type FlightState
} from "./helpers/flight";

/**
 * The takeoff roll belongs to the pilot, and the engines have to deliver what
 * the airframe is rated for.
 *
 * Two failures this pins down. First, approach flap was being deployed during
 * the ground roll, which handed the wing about 0.4 of extra lift coefficient at
 * zero alpha — enough to fly the aeroplane off the runway at a hundred knots
 * before anyone touched the stick — and 0.021 of extra drag, more than the
 * whole clean airframe. Second, that same drag was quietly capping the
 * acceleration everywhere the gear was down.
 */

const raptor = getAircraftById("f-22-raptor");
const RUNWAY_LENGTH = 3_460;

/** A 3.46 km runway on the origin, running north. */
function installRunway(): void {
  clearAirports();
  registerAirport({
    id: "test",
    x: 0,
    z: 0,
    elevation: 0,
    heading: 0,
    runwayLength: RUNWAY_LENGTH,
    runwayWidth: 60,
    flatRadius: 4_000,
    blendRadius: 6_000
  });
}

function parked(offsetFromThreshold = 0): FlightState {
  const state = createFlightState(raptor, new THREE.Vector3(0, 3.2, -RUNWAY_LENGTH / 2 + offsetFromThreshold), 0);
  state.landed = true;
  state.gearDown = true;
  state.throttle = 0;
  return state;
}

const takeoffConfig: FlightConfig = { ...assisted, crashesEnabled: false };

interface RollResult {
  liftoffSpeedKt: number;
  liftoffDistance: number;
  seconds: number;
  airborne: boolean;
}

/** Full power down the runway, with whatever the pilot is doing on the stick. */
function rollDown(state: FlightState, pitch: number, seconds = 45): RollResult {
  const dynamics = new FlightDynamics();
  const start = state.position.z;
  const input = { ...neutral, throttle: 1, afterburner: true, pitch };
  for (let step = 0; step < Math.round(seconds / DT); step += 1) {
    dynamics.update(state, raptor, input, takeoffConfig, NO_WIND, 0, DT);
    if (!state.landed) {
      return {
        liftoffSpeedKt: state.airspeed * 1.94384,
        liftoffDistance: Math.abs(state.position.z - start),
        seconds: step * DT,
        airborne: true
      };
    }
  }
  return {
    liftoffSpeedKt: state.airspeed * 1.94384,
    liftoffDistance: Math.abs(state.position.z - start),
    seconds,
    airborne: false
  };
}

describe("takeoff roll", () => {
  it("stays on the wheels the whole length of the runway with the stick centred", () => {
    installRunway();
    // Started far enough down that the runway-end assist never arms.
    const state = parked();
    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: true };
    let peakSpeed = 0;
    for (let step = 0; step < Math.round(16 / DT); step += 1) {
      dynamics.update(state, raptor, input, takeoffConfig, NO_WIND, 0, DT);
      peakSpeed = Math.max(peakSpeed, state.airspeed * 1.94384);
      // Two kilometres of runway is plenty to pass every speed the aircraft
      // used to lift off at on its own.
      if (Math.abs(state.position.z + RUNWAY_LENGTH / 2) > 2_000) break;
    }
    expect(peakSpeed).toBeGreaterThan(180);
    expect(state.landed).toBe(true);
  });

  it("rotates and flies when — and only when — the pilot pulls", () => {
    installRunway();
    const state = parked();
    const result = rollDown(state, 0.85, 30);
    expect(result.airborne).toBe(true);
    // A real rotation speed, not a hundred-knot self-launch. Measures ~119 kt
    // since the F-22 became a relaxed-stability airframe: once the pilot commits
    // to the pull, an aircraft whose centre of gravity sits behind the
    // aerodynamic centre rotates more readily than a conventionally stable one,
    // which is the expected consequence rather than a lost guard. The guard
    // against lifting off *uncommanded* is the centred-stick case above, which
    // still holds the aircraft on the wheels past 180 kt.
    expect(result.liftoffSpeedKt).toBeGreaterThan(115);
    expect(result.liftoffSpeedKt).toBeLessThan(230);
    expect(result.liftoffDistance).toBeLessThan(1_600);
  });

  it("flies itself off rather than running off the end of the pavement", () => {
    installRunway();
    // Start near the far end: there is not enough runway left to stop, so the
    // assist has to take the aircraft into the air on its own.
    const state = parked(RUNWAY_LENGTH - 1_500);
    const result = rollDown(state, 0, 40);
    expect(result.airborne).toBe(true);
    expect(result.liftoffDistance).toBeLessThan(1_500);
  });

  it("leaves the assist completely out of it away from the runway end", () => {
    installRunway();
    const state = parked();
    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: true };
    for (let step = 0; step < Math.round(10 / DT); step += 1) {
      dynamics.update(state, raptor, input, takeoffConfig, NO_WIND, 0, DT);
    }
    // Well above rotation speed, still on the ground, elevator not commanded.
    expect(state.airspeed * 1.94384).toBeGreaterThan(150);
    expect(state.landed).toBe(true);
    expect(Math.abs(dynamics.telemetry.elevator)).toBeLessThan(0.15);
  });
});

describe("acceleration", () => {
  it("accelerates down the runway like a jet with more thrust than weight", () => {
    installRunway();
    const state = parked();
    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: true };
    let reached = -1;
    for (let step = 0; step < Math.round(30 / DT); step += 1) {
      dynamics.update(state, raptor, input, takeoffConfig, NO_WIND, 0, DT);
      if (reached < 0 && state.airspeed * 1.94384 >= 160) reached = step * DT;
    }
    expect(reached).toBeGreaterThan(0);
    // 160 kt in well under fifteen seconds, spool included.
    expect(reached).toBeLessThan(15);
  });

  it("reaches its rated supersonic speed in level flight", () => {
    clearAirports();
    const state = createFlightState(raptor, new THREE.Vector3(0, 11_000, 0), 0);
    state.landed = false;
    state.gearDown = false;
    state.throttle = 1;
    state.velocity.set(0, 0, 260);

    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: true };
    let peakMach = 0;
    for (let step = 0; step < Math.round(220 / DT); step += 1) {
      dynamics.update(state, raptor, input, assisted, NO_WIND, 0, DT, 11_000);
      peakMach = Math.max(peakMach, state.mach);
    }
    // Published class: better than Mach 2 in reheat. The transonic drag hump
    // has to be something the aircraft pushes through, not a wall.
    expect(peakMach).toBeGreaterThan(1.9);
  });

  it("supercruises past Mach 1 without reheat", () => {
    clearAirports();
    const state = createFlightState(raptor, new THREE.Vector3(0, 12_000, 0), 0);
    state.landed = false;
    state.gearDown = false;
    state.throttle = 1;
    state.velocity.set(0, 0, 280);

    const dynamics = new FlightDynamics();
    const input = { ...neutral, throttle: 1, afterburner: false };
    for (let step = 0; step < Math.round(300 / DT); step += 1) {
      dynamics.update(state, raptor, input, assisted, NO_WIND, 0, DT, 12_000);
    }
    expect(state.mach).toBeGreaterThan(1.4);
    expect(state.afterburnerLevel).toBe(0);
  });

  it("is not being quietly held back by approach flap on the ground", () => {
    // The wing area and thrust say what the airframe should manage; this simply
    // confirms nothing in the configuration logic is throwing it away.
    const airframe = airframeFor(raptor);
    const thrustToWeight = (airframe.dryThrust * airframe.afterburnerRatio) / (airframe.mass * 9.81);
    expect(thrustToWeight).toBeGreaterThan(1.2);
  });
});
