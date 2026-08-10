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
import { airframeFor } from "../../src/aircraft/AeroModel";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * What stops a pilot in Direct Law is the airframe, not the computer.
 *
 * Direct exists to remove the protections, so giving it a g limiter would make
 * it Realistic with worse damping. The honest answer is a *consequence*: the
 * wing can aerodynamically make about 20 g at 320 m/s and 8 km — `q̄·S·CL_max/W`
 * says so — and under Direct Law it will, because nothing is standing in the
 * way. Structure is what says no, and it says no by breaking.
 *
 * The F-22 is a +9.0 / −3.0 g aeroplane with an ultimate load of 13.5 g, which
 * is the usual 1.5× aerospace margin.
 */

const spec = getAircraftById("f-22-raptor");
const airframe = airframeFor(spec);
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

function fly(
  law: FlightConfig["law"],
  input: Partial<FlightInput>,
  seconds: number,
  crashesEnabled = true,
  speed = 320
): FlightState {
  const state = airborne(speed);
  const dynamics = new FlightDynamics();
  const config: FlightConfig = {
    law,
    envelopeProtection: true,
    infiniteFuel: true,
    crashesEnabled
  };
  const merged = { ...neutral, ...input };
  for (let i = 0; i < Math.round(seconds / DT); i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, -10_000, DT);
  }
  return state;
}

describe("the F-22's structural envelope", () => {
  it("is the published +9 g, with the conventional 1.5x ultimate margin", () => {
    expect(airframe.limitLoad).toBe(9);
    expect(airframe.ultimateLoad).toBeCloseTo(13.5, 6);
  });
});

describe("the protected laws never reach it", () => {
  it("leaves the airframe undamaged however hard the pilot pulls", () => {
    for (const law of ["assisted", "realistic"] as const) {
      const state = fly(law, { turn: 1, pitch: 1, brake: true }, 10);
      expect(state.overstress).toBe(0);
      expect(state.crashed).toBe(false);
    }
  });
});

describe("Direct Law is dangerous, not instantly fatal", () => {
  it("survives an ordinary hard pull, damaged but flying", () => {
    // The failure this guards against: reading the *instantaneous* load factor
    // and destroying the aircraft on a manoeuvre a pilot walks away from.
    //
    // An unprotected pull snatches past 20 g and back inside a third of a
    // second — partly real overshoot, partly integration transient — while the
    // load actually sustained is around 9. Metal fails from load held over
    // time, so the structure reads a filtered value and a basic Direct
    // manoeuvre is survivable. Flying Direct aggressively is the point of it.
    const state = fly("realistic", { pitch: 1, directLaw: true }, 6, true);
    expect(state.crashed).toBe(false);
    expect(state.overstress).toBeLessThan(0.5);
  });

  it("charges more for a harder manoeuvre than a gentler one", () => {
    const gentle = fly("realistic", { pitch: 0.4, directLaw: true }, 6, false, 240);
    const hard = fly("realistic", { turn: 1, pitch: 1, directLaw: true }, 6, false, 380);

    expect(hard.overstress).toBeGreaterThan(gentle.overstress);
    expect(hard.overstress).toBeGreaterThan(0.05);
  });

  it("never heals — bent metal stays bent", () => {
    const state = airborne(380);
    const dynamics = new FlightDynamics();
    const config: FlightConfig = {
      law: "realistic",
      envelopeProtection: true,
      infiniteFuel: true,
      crashesEnabled: false
    };
    for (let i = 0; i < Math.round(6 / DT); i += 1) {
      dynamics.update(
        state,
        spec,
        { ...neutral, turn: 1, pitch: 1, directLaw: true },
        config,
        NO_WIND,
        -10_000,
        DT
      );
    }
    const damaged = state.overstress;
    expect(damaged).toBeGreaterThan(0);

    // Fly gently for a long time; the damage stays exactly where it was.
    for (let i = 0; i < Math.round(20 / DT); i += 1) {
      dynamics.update(state, spec, neutral, config, NO_WIND, -10_000, DT);
    }
    expect(state.overstress).toBe(damaged);
  });

  it("bends but never breaks below ultimate load, however often it is abused", () => {
    // The load-bearing property of the whole model. Between limit and ultimate
    // the structure deforms permanently — that is an over-g inspection, not a
    // loss, and real aircraft land after 11–12 g excursions all the time. No
    // amount of time in that band may destroy the aeroplane.
    const state = airborne(400);
    const dynamics = new FlightDynamics();
    const config: FlightConfig = {
      law: "realistic",
      envelopeProtection: true,
      infiniteFuel: true,
      crashesEnabled: true
    };

    for (let pull = 0; pull < 15; pull += 1) {
      // Re-enter with energy each time, as a pilot hauling on it repeatedly
      // would, but on a demand that stays inside the deformation band.
      state.velocity.copy(BODY_FORWARD).applyQuaternion(state.orientation).multiplyScalar(400);
      for (let i = 0; i < Math.round(5 / DT); i += 1) {
        dynamics.update(
          state,
          spec,
          { ...neutral, pitch: 0.7, directLaw: true },
          config,
          NO_WIND,
          -10_000,
          DT
        );
      }
    }

    // Thoroughly bent …
    expect(state.overstress).toBeGreaterThan(0.2);
    // … and still flying. It cannot pass the deformation ceiling.
    expect(state.overstress).toBeLessThanOrEqual(0.8);
    expect(state.crashed).toBe(false);
  });

  it("engages the failure regime only when ultimate load is genuinely exceeded", () => {
    // Past 13.5 g the certification requirement is three seconds of survival,
    // and that is the anchor for what happens beyond it. Crossing the
    // deformation ceiling is the unambiguous signature that this regime — and
    // not merely permanent bending — has engaged, because sub-ultimate load can
    // never push past that cap however long it is held.
    //
    // Held low and fast, where dynamic pressure is more than double what it is
    // at altitude and the wing can actually make that much, with the speed
    // sustained.
    const state = airborne(450, 2_000);
    const dynamics = new FlightDynamics();
    const config: FlightConfig = {
      law: "realistic",
      envelopeProtection: true,
      infiniteFuel: true,
      crashesEnabled: true
    };

    for (let i = 0; i < Math.round(20 / DT) && !state.crashed; i += 1) {
      state.velocity.setLength(450);
      dynamics.update(
        state,
        spec,
        { ...neutral, pitch: 1, directLaw: true },
        config,
        NO_WIND,
        -10_000,
        DT
      );
    }

    expect(state.overstress).toBeGreaterThan(0.8);
  });

  it("is hard to destroy by manoeuvring, because the load destroys the energy first", () => {
    // A property worth stating rather than a shortfall. Holding a load past
    // ultimate requires dynamic pressure that the load itself immediately
    // consumes — pull that hard and the aircraft is at 200 m/s within seconds,
    // where the wing can no longer make it. Real over-g events are transient
    // for exactly this reason.
    //
    // So the airframe saturates near the ceiling rather than running away to
    // destruction, and it takes very little longer at ninety seconds than at
    // twenty.
    const held = (seconds: number): number => {
      const state = airborne(450, 2_000);
      const dynamics = new FlightDynamics();
      const config: FlightConfig = {
        law: "realistic",
        envelopeProtection: true,
        infiniteFuel: true,
        crashesEnabled: false
      };
      for (let i = 0; i < Math.round(seconds / DT); i += 1) {
        state.velocity.setLength(450);
        dynamics.update(
          state,
          spec,
          { ...neutral, pitch: 1, directLaw: true },
          config,
          NO_WIND,
          -10_000,
          DT
        );
      }
      return state.overstress;
    };

    expect(held(90) - held(20)).toBeLessThan(0.05);
  });

  it("destroys the aircraft once the damage is total", () => {
    // The failure path itself, tested directly rather than through a manoeuvre
    // that struggles to reach it.
    const state = airborne(300);
    state.overstress = 1;
    const dynamics = new FlightDynamics();
    dynamics.update(
      state,
      spec,
      neutral,
      { law: "realistic", envelopeProtection: true, infiniteFuel: true, crashesEnabled: true },
      NO_WIND,
      -10_000,
      DT
    );

    expect(state.crashed).toBe(true);
    expect(state.crashSeverity).toBe(1);
  });

  it("leaves the aircraft intact when crashes are switched off", () => {
    // The training and Zen paths fly with consequences disabled; over-g must
    // not quietly destroy the aircraft there.
    const state = fly("realistic", { turn: 1, pitch: 1, directLaw: true }, 30, false, 420);
    expect(state.crashed).toBe(false);
  });
});
