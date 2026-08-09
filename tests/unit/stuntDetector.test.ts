import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { StuntDetector, type StuntEvent } from "../../src/aircraft/StuntDetector";
import { getAircraftById } from "../../src/data/aircraft";

const spec = getAircraftById("f-22-raptor");
const NO_WIND = new THREE.Vector3();
const DT = 1 / 60;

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

const config: FlightConfig = { law: "assisted", envelopeProtection: false, infiniteFuel: true, crashesEnabled: false };

function cruising(speed = 260): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, 4000, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.8;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

/** Fly the given input for `seconds`, collecting every stunt recognised. */
function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  detector: StuntDetector,
  dynamics: FlightDynamics
): StuntEvent[] {
  const merged = { ...neutral, ...input };
  const events: StuntEvent[] = [];
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, 0, DT);
    const event = detector.update(state, DT);
    if (event) events.push(event);
  }
  return events;
}

describe("StuntDetector", () => {
  it("recognises a full aileron roll", () => {
    const state = cruising();
    const events = fly(state, { roll: 1 }, 6, new StuntDetector(), new FlightDynamics());
    const ids = events.map((event) => event.id);
    expect(ids.some((id) => id === "roll" || id === "multi-roll")).toBe(true);
  });

  it("recognises a loop from sustained back stick", () => {
    const state = cruising(300);
    // Direct law so the alpha protection doesn't cap the pitch rate mid-loop.
    const events = fly(
      state,
      { pitch: 1, directLaw: true, throttle: 1 },
      14,
      new StuntDetector(),
      new FlightDynamics()
    );
    expect(events.some((event) => event.id === "loop")).toBe(true);
  });

  it("recognises a cobra: a short hard pull, held, then released", () => {
    const detector = new StuntDetector();
    const dynamics = new FlightDynamics();
    const state = cruising(300);

    // A cobra is a *brief* pull — hold it longer and it becomes a loop.
    let peakAlpha = 0;
    const pull = { ...neutral, pitch: 1, directLaw: true, brake: true };
    for (let i = 0; i < Math.round(0.85 / DT); i += 1) {
      dynamics.update(state, spec, pull, config, NO_WIND, 0, DT);
      detector.update(state, DT);
      peakAlpha = Math.max(peakAlpha, Math.abs(state.alpha));
    }
    expect(peakAlpha).toBeGreaterThan(1.15);

    // Release and push the nose back down; the cobra is scored on recovery.
    const recovery = fly(state, { pitch: -0.5, throttle: 1 }, 3, detector, dynamics);
    expect(recovery.some((event) => event.id === "cobra")).toBe(true);
  });

  it("stays quiet during ordinary level flight", () => {
    const state = cruising();
    const events = fly(state, {}, 20, new StuntDetector(), new FlightDynamics());
    expect(events).toHaveLength(0);
  });

  it("accumulates style points across maneuvers", () => {
    const detector = new StuntDetector();
    const state = cruising();
    fly(state, { roll: 1 }, 6, detector, new FlightDynamics());
    expect(detector.totalPoints).toBeGreaterThan(0);
  });
});
