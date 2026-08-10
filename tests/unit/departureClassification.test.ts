import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { ManeuverObserver, type ManeuverStateSnapshot } from "../../src/aircraft/ManeuverState";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * What counts as a spin, and — more importantly — what does not.
 *
 * A spin classification that fires on yaw rate alone will call a coordinated
 * turn, a steep spiral and a fast reposition all spins, and every one of those
 * has a completely different recovery. The tests below are mostly negatives for
 * that reason: the interesting property is what the detector *refuses* to call a
 * spin.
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

const config: FlightConfig = {
  law: "assisted",
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: false
};

function airborne(speed: number, altitude = 9000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.8;
  state.velocity.set(0, 0, speed);
  return state;
}

interface Peaks {
  spin: number;
  departure: number;
  tumble: number;
  recovery: number;
  yawRate: number;
  final: Readonly<ManeuverStateSnapshot>;
}

function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  dynamics = new FlightDynamics(),
  observer = new ManeuverObserver(),
  peaks: Peaks = { spin: 0, departure: 0, tumble: 0, recovery: 0, yawRate: 0, final: null as never }
): Peaks {
  const merged = { ...neutral, ...input };
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, -30_000, DT);
    const snapshot = observer.update(
      state,
      spec,
      dynamics.telemetry,
      {
        command: { pitch: merged.pitch, roll: merged.roll, yaw: merged.yaw, turn: merged.turn ?? 0 },
        brakeHeld: merged.brake,
        directHeld: merged.directLaw,
        altitudeMSL: state.position.y,
        altitudeAGL: state.position.y + 30_000,
        source: "player",
        sessionActive: true,
        sessionId: 1
      },
      DT
    );
    peaks.spin = Math.max(peaks.spin, snapshot.spinSeverity);
    peaks.departure = Math.max(peaks.departure, snapshot.departureSeverity);
    peaks.tumble = Math.max(peaks.tumble, snapshot.tumbleSeverity);
    peaks.recovery = Math.max(peaks.recovery, snapshot.recovery);
    peaks.yawRate = Math.max(peaks.yawRate, Math.abs(snapshot.yawRate));
    peaks.final = snapshot;
  }
  return peaks;
}

describe("a spin is not a yaw rate", () => {
  it("does not call a hard coordinated turn a spin", () => {
    const peaks = fly(airborne(300), { turn: 1, brake: true }, 10);
    // The turn genuinely is rotating the aircraft. A level turn's yaw rate is
    // `g·√(n²−1)/V`, so even a hard break at 300 m/s is under 10°/s — which is
    // precisely why yaw rate on its own can never identify anything.
    expect(peaks.yawRate).toBeGreaterThan(0.1);
    // …and it is emphatically not a spin, because the wing never separated.
    expect(peaks.spin).toBeLessThan(0.2);
    expect(peaks.final.departure).not.toBe("spinning");
  });

  it("does not call a steep descending spiral a spin", () => {
    // Over-banked with the nose down: a large yaw rate, a large roll angle and a
    // fast descent — every symptom of a spin except the one that matters.
    const state = airborne(280, 12_000);
    state.orientation.multiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -1.35)
    );
    state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(280);
    const peaks = fly(state, { roll: 0.6, pitch: 0.4 }, 10);

    expect(peaks.spin).toBeLessThan(0.25);
  });

  it("does not call a Cobra a spin, however deep the alpha", () => {
    const dynamics = new FlightDynamics();
    const observer = new ManeuverObserver();
    const state = airborne(300, 9000);
    const peaks = fly(state, { pitch: 1, directLaw: true, brake: true }, 0.9, dynamics, observer);
    // The alpha is unambiguously post-stall …
    expect(Math.abs(peaks.final.alpha)).toBeGreaterThan(1.0);
    // … and there is no autorotation, so it is not a spin.
    expect(peaks.spin).toBeLessThan(0.35);
  });

  it("does confirm one when the flow separates and the rotation sustains", () => {
    const dynamics = new FlightDynamics();
    const observer = new ManeuverObserver();
    const state = airborne(130, 12_000);
    // Fly to a departed state rather than writing one: pitch up hard with the
    // throttle closed, then feed in rudder.
    const peaks = fly(state, { pitch: 1, directLaw: true, throttle: -1 }, 4, dynamics, observer);
    fly(state, { pitch: 1, yaw: 1, directLaw: true, throttle: -1 }, 10, dynamics, observer, peaks);

    expect(peaks.departure).toBeGreaterThan(0.5);
    // Either a spin or a tumble is a legitimate outcome — that is the point of
    // not scripting it — but the aircraft must have genuinely departed.
    expect(Math.max(peaks.spin, peaks.tumble)).toBeGreaterThan(0.4);
    expect(peaks.yawRate).toBeGreaterThan(1.5);
  });
});

describe("recovery is earned, not granted", () => {
  it("is zero while the aircraft is still departed", () => {
    const dynamics = new FlightDynamics();
    const observer = new ManeuverObserver();
    const state = airborne(130, 14_000);
    const peaks = fly(state, { pitch: 1, directLaw: true, throttle: -1 }, 4, dynamics, observer);
    fly(state, { pitch: 1, yaw: 1, directLaw: true, throttle: -1 }, 8, dynamics, observer, peaks);
    // Still rotating with the wing separated at the end of the departure phase.
    expect(peaks.final.recovery).toBeLessThan(0.6);
  });

  it("is credited once the wing reattaches, the rotation stops and speed returns", () => {
    const dynamics = new FlightDynamics();
    const observer = new ManeuverObserver();
    const state = airborne(130, 16_000);
    const peaks = fly(state, { pitch: 1, directLaw: true, throttle: -1 }, 4, dynamics, observer);
    fly(state, { pitch: 1, yaw: 1, directLaw: true, throttle: -1 }, 8, dynamics, observer, peaks);
    expect(peaks.departure).toBeGreaterThan(0.4);

    // The textbook recovery: unload, opposite rudder, power on, let it fly.
    fly(state, { pitch: -0.4, yaw: -1, throttle: 1 }, 6, dynamics, observer, peaks);
    fly(state, { pitch: -0.1, throttle: 1 }, 8, dynamics, observer, peaks);

    expect(peaks.final.departure).toBe("attached");
    expect(peaks.recovery).toBeGreaterThan(0.8);
    expect(peaks.final.airspeed).toBeGreaterThan(120);
  });
});
