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
import { ManeuverObserver, type ManeuverStateSnapshot } from "../../src/aircraft/ManeuverState";
import { getAircraftById } from "../../src/data/aircraft";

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

const config: FlightConfig = { law: "assisted", envelopeProtection: false, infiniteFuel: true, crashesEnabled: false };

function cruising(speed = 260): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, 4000, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.8;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

/**
 * Build the shared manoeuvre snapshot, exactly as the game loop does.
 *
 * The detector reads nothing else — no flight state, no keyboard — so a test
 * that wants to exercise it has to go through the same observer the runtime
 * uses. That is the point: there is no back door through which a test could
 * hand the detector a manoeuvre the simulation did not produce.
 */
function observe(
  observer: ManeuverObserver,
  dynamics: FlightDynamics,
  state: FlightState,
  input: FlightInput,
  detector: StuntDetector,
  dt: number
): Readonly<ManeuverStateSnapshot> {
  return observer.update(
    state,
    spec,
    dynamics.telemetry,
    {
      command: { pitch: input.pitch, roll: input.roll, yaw: input.yaw, turn: input.turn ?? 0 },
      brakeHeld: input.brake,
      directHeld: input.directLaw,
      altitudeMSL: state.position.y,
      altitudeAGL: state.position.y,
      source: "player",
      sessionActive: detector.scoring,
      sessionId: detector.maneuverAuthority.sessionId
    },
    dt
  );
}

/** Fly the given input for `seconds`, collecting every stunt recognised. */
function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  detector: StuntDetector,
  dynamics: FlightDynamics,
  observer = new ManeuverObserver()
): StuntEvent[] {
  const merged = { ...neutral, ...input };
  const events: StuntEvent[] = [];
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, -10_000, DT);
    const snapshot = observe(observer, dynamics, state, merged, detector, DT);
    // Manoeuvre authority follows the same input that engages the manoeuvre
    // law, exactly as it does in the game loop: a stunt is only scored inside a
    // session the pilot deliberately claimed.
    detector.setAuthority(merged.directLaw, "player", snapshot);
    const event = detector.update(snapshot, DT);
    if (event) events.push(event);
  }
  return events;
}

describe("StuntDetector", () => {
  it("recognises a full aileron roll", () => {
    const state = cruising();
    const events = fly(
      state,
      { roll: 1, directLaw: true },
      6,
      new StuntDetector(),
      new FlightDynamics()
    );
    const ids = events.map((event) => event.id);
    expect(ids.some((id) => id === "roll" || id === "multi-roll")).toBe(true);
  });

  it("recognises a loop from a sustained, metered pull", () => {
    const state = cruising(400);
    // Direct law so the alpha protection doesn't cap the pitch rate mid-loop.
    //
    // A *metered* pull, not full deflection. Against the relaxed-stability
    // airframe full aft stick with the augmentation switched down is not a loop
    // at all: the airframe is helping the pull rather than resisting it, so
    // alpha reaches 70° in about a second and the aircraft mushes there, burning
    // its energy at a standstill instead of rotating the flight path. That is
    // the correct behaviour for an unaugmented divergent fighter, and it is the
    // reason Direct Law is worth having. Flying a loop means flying it — pulling
    // to the buffet and holding it, which is what this commands.
    const events = fly(
      state,
      { pitch: 0.45, directLaw: true, throttle: 1, afterburner: true },
      18,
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
    const observer = new ManeuverObserver();
    const pull = { ...neutral, pitch: 1, directLaw: true, brake: true };
    for (let i = 0; i < Math.round(0.85 / DT); i += 1) {
      dynamics.update(state, spec, pull, config, NO_WIND, -10_000, DT);
      const snapshot = observe(observer, dynamics, state, pull, detector, DT);
      detector.setAuthority(true, "player", snapshot);
      detector.update(snapshot, DT);
      peakAlpha = Math.max(peakAlpha, Math.abs(state.alpha));
    }
    expect(peakAlpha).toBeGreaterThan(1.15);

    // Release and push the nose back down; the cobra is scored on recovery.
    const recovery = fly(state, { pitch: -0.5, throttle: 1 }, 3, detector, dynamics, observer);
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
    fly(state, { roll: 1, directLaw: true }, 6, detector, new FlightDynamics());
    expect(detector.totalPoints).toBeGreaterThan(0);
  });
});

/**
 * The gate, stated as the pair of cases that define it.
 *
 * This is the single most important behavioural guarantee in the stunt system:
 * the *same* stick input scores or does not score purely on whether the pilot
 * claimed the manoeuvre. Without it, holding a control down during ordinary
 * flight eventually produces a Cobra by accident, and the whole scoring system
 * stops meaning anything.
 */
describe("manoeuvre authority gates scoring", () => {
  it("scores nothing at all without a claimed session", () => {
    const detector = new StuntDetector();
    const state = cruising();
    // Full roll input, held long enough for several complete rotations — but no
    // Shift, so no session was ever opened.
    const events = fly(state, { roll: 1 }, 10, detector, new FlightDynamics());
    expect(events).toHaveLength(0);
    expect(detector.totalPoints).toBe(0);
  });

  it("scores the very same manoeuvre once the session is claimed", () => {
    const detector = new StuntDetector();
    const state = cruising();
    const events = fly(state, { roll: 1, directLaw: true }, 10, detector, new FlightDynamics());
    expect(events.length).toBeGreaterThan(0);
    expect(detector.totalPoints).toBeGreaterThan(0);
  });

  it("lets an AI instructor claim authority the player never held", () => {
    // Zen and the flight school demonstrate manoeuvres the player is watching
    // rather than flying, so they claim the session explicitly.
    const detector = new StuntDetector();
    const dynamics = new FlightDynamics();
    const state = cruising();
    const observer = new ManeuverObserver();
    const input = { ...neutral, roll: 1, directLaw: true };
    const events: StuntEvent[] = [];
    for (let i = 0; i < Math.round(10 / DT); i += 1) {
      dynamics.update(state, spec, input, config, NO_WIND, -10_000, DT);
      const snapshot = observe(observer, dynamics, state, input, detector, DT);
      detector.setAuthority(true, "zen", snapshot);
      const event = detector.update(snapshot, DT);
      if (event) events.push(event);
    }
    expect(events.length).toBeGreaterThan(0);
    expect(detector.maneuverAuthority.source).toBe("zen");
  });

  it("keeps the session alive briefly after release, so a cobra can finish", () => {
    const detector = new StuntDetector();
    const dynamics = new FlightDynamics();
    const observer = new ManeuverObserver();
    const state = cruising();
    const snapshot = observe(observer, dynamics, state, neutral, detector, DT);
    detector.setAuthority(true, "player", snapshot);
    expect(detector.scoring).toBe(true);

    detector.setAuthority(false, "player", snapshot);
    // Still scoring the instant the key comes up …
    expect(detector.scoring).toBe(true);
    // … through the recovery …
    for (let i = 0; i < Math.round(1.2 / DT); i += 1) detector.update(snapshot, DT);
    expect(detector.scoring).toBe(true);
    // … and closed once the grace has run out.
    for (let i = 0; i < Math.round(1.2 / DT); i += 1) detector.update(snapshot, DT);
    expect(detector.scoring).toBe(false);
  });

  it("starts each session from zero rather than inheriting earlier rotation", () => {
    const detector = new StuntDetector();
    const dynamics = new FlightDynamics();
    const state = cruising();
    //.. most of a roll flown unclaimed, which must not count toward the next
    // session's arc.
    fly(state, { roll: 1 }, 1.2, detector, new FlightDynamics());
    const observer = new ManeuverObserver();
    const events: StuntEvent[] = [];
    const input = { ...neutral, roll: 0 };
    for (let i = 0; i < Math.round(0.5 / DT); i += 1) {
      dynamics.update(state, spec, input, config, NO_WIND, -10_000, DT);
      const snapshot = observe(observer, dynamics, state, input, detector, DT);
      detector.setAuthority(true, "player", snapshot);
      const event = detector.update(snapshot, DT);
      if (event) events.push(event);
    }
    expect(events).toHaveLength(0);
  });
});
