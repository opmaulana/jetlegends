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
import { getAtmosphericState } from "../../src/world/AtmosphereModel";

const spec = getAircraftById("f-22-raptor");
const NO_WIND = new THREE.Vector3();
const DT = 1 / 60;
const KNOTS = 1.94384;
const FEET = 3.28084;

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

function airborne(speedMs: number, altitude = 1000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 1;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speedMs);
  return state;
}

/** Seconds to accelerate from `fromKt` to `toKt` in level flight. */
function timeToAccelerate(fromKt: number, toKt: number, afterburner: boolean): number {
  const state = airborne(fromKt / KNOTS);
  const dynamics = new FlightDynamics();
  const input = { ...neutral, throttle: 1, afterburner };
  for (let i = 0; i < 60 * 300; i += 1) {
    dynamics.update(state, spec, input, config, NO_WIND, 0, DT);
    if (state.airspeed * KNOTS >= toKt) return i * DT;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Seconds to climb from 1000 ft to `targetFeet` at full reheat.
 *
 * Flown the way the control law asks to be flown: pull until the flight path
 * reaches the climb angle wanted, then *release*. In the assisted law a held
 * pull is a sustained request to keep bending the trajectory upward — which,
 * with room underneath, is a loop rather than a climb — and centred stick holds
 * whatever path the aircraft has been left on. So "climb to 30 000 ft" is pull,
 * release, and let the flight-path hold do the rest; holding the key for two
 * minutes measures how fast the aircraft loops, not how fast it climbs.
 */
function timeToAltitude(targetFeet: number): number {
  const state = airborne(250, 1000 / FEET);
  const dynamics = new FlightDynamics();
  const input = { ...neutral, throttle: 1, afterburner: true, pitch: 0.55 };
  const CLIMB_ANGLE = 0.61; // ~35°, a fighter departure profile.
  for (let i = 0; i < 60 * 600; i += 1) {
    const speed = Math.max(1, state.velocity.length());
    const pathAngle = Math.asin(Math.max(-1, Math.min(1, state.velocity.y / speed)));
    input.pitch = pathAngle >= CLIMB_ANGLE ? 0 : 0.55;
    dynamics.update(state, spec, input, config, NO_WIND, 0, DT);
    if (state.position.y * FEET >= targetFeet) return i * DT;
  }
  return Number.POSITIVE_INFINITY;
}

/** Best sustained climb rate in feet/min over a full-reheat zoom climb. */
function peakClimbRate(): number {
  const state = airborne(300, 2000);
  const dynamics = new FlightDynamics();
  const input = { ...neutral, throttle: 1, afterburner: true, pitch: 0.5 };
  let peak = 0;
  for (let i = 0; i < 60 * 60; i += 1) {
    dynamics.update(state, spec, input, config, NO_WIND, 0, DT);
    peak = Math.max(peak, state.velocity.y * FEET * 60);
  }
  return peak;
}

/** Installed-performance acceleration through the high-altitude Mach envelope. */
function timeToMach(fromMach: number, toMach: number): number {
  const altitude = 10_668; // 35,000 ft
  const atmosphere = getAtmosphericState(altitude);
  const state = airborne(fromMach * atmosphere.speedOfSound, altitude);
  const dynamics = new FlightDynamics();
  const input = { ...neutral, throttle: 1, afterburner: true };
  for (let index = 0; index < 60 * 180; index += 1) {
    dynamics.update(state, spec, input, config, NO_WIND, 0, DT, altitude);
    if (state.mach >= toMach) return index * DT;
  }
  return Number.POSITIVE_INFINITY;
}

describe("fighter performance", () => {
  it("reports the performance envelope", () => {
    const results = {
      "0→300 kt dry (s)": timeToAccelerate(0, 300, false).toFixed(1),
      "0→300 kt reheat (s)": timeToAccelerate(0, 300, true).toFixed(1),
      "300→600 kt reheat (s)": timeToAccelerate(300, 600, true).toFixed(1),
      "Mach 0.8→1.8 at 35k ft (s)": timeToMach(0.8, 1.8).toFixed(1),
      "1k→10k ft (s)": timeToAltitude(10000).toFixed(1),
      "1k→30k ft (s)": timeToAltitude(30000).toFixed(1),
      "peak climb (ft/min)": Math.round(peakClimbRate())
    };
    // eslint-disable-next-line no-console
    console.log("FIGHTER ENVELOPE:", JSON.stringify(results, null, 1));
    expect(results).toBeTruthy();
  });

  it("accelerates like a fighter, not an airliner", () => {
    // A modern fighter should reach 300 kt from a standing start in well under
    // half a minute on reheat.
    expect(timeToAccelerate(0, 300, true)).toBeLessThan(25);
  });

  it("makes afterburner clearly worth using", () => {
    const dry = timeToAccelerate(200, 500, false);
    const wet = timeToAccelerate(200, 500, true);
    // Reheat must be a decisive advantage, not a rounding difference.
    expect(wet).toBeLessThan(dry * 0.75);
  });

  it("pushes through the transonic drag rise into the Mach-two-class envelope", () => {
    expect(timeToMach(0.8, 1.8)).toBeLessThan(70);
  });

  it("climbs at a fighter-like rate", () => {
    // Real fighters exceed 30,000 ft/min initial climb; ask for a meaningful
    // fraction of that.
    expect(peakClimbRate()).toBeGreaterThan(15000);
  });

  it("reaches 30,000 ft quickly", () => {
    expect(timeToAltitude(30000)).toBeLessThan(120);
  });
});

describe("position integrity under rotation and strafe", () => {
  it("never drifts back toward the spawn point", () => {
    const state = airborne(240);
    const dynamics = new FlightDynamics();
    const spawn = state.position.clone();

    const step = (input: Partial<FlightInput>, seconds: number) => {
      const merged = { ...neutral, throttle: 1, ...input };
      for (let i = 0; i < Math.round(seconds / DT); i += 1) {
        dynamics.update(state, spec, merged, config, NO_WIND, 0, DT);
      }
    };

    // Fly out, then repeatedly rotate and strafe, exactly as a player would.
    step({}, 6);
    let lastDistance = state.position.distanceTo(spawn);

    for (let cycle = 0; cycle < 4; cycle += 1) {
      step({ yaw: 1 }, 2.5); // strafe/rotate right
      step({}, 2);
      step({ yaw: -1 }, 2.5); // and back left
      step({}, 2);

      const distance = state.position.distanceTo(spawn);
      // The aircraft is under power the whole time: it must keep making ground
      // away from where it started, never snap back toward it.
      expect(distance).toBeGreaterThan(lastDistance);
      lastDistance = distance;
    }

    expect(Number.isFinite(state.position.x)).toBe(true);
    expect(lastDistance).toBeGreaterThan(3000);
  });
});
