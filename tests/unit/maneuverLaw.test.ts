import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { airframeFor } from "../../src/aircraft/AeroModel";
import {
  allocate,
  deflectionFromEffectors,
  thrustVectorShare
} from "../../src/aircraft/control/ControlAllocator";
import { createEffectorState, stepEffectors } from "../../src/aircraft/control/EffectorDynamics";
import { DirectLawBlend } from "../../src/aircraft/control/DirectManeuverLaw";
import {
  directAuthority,
  normalAuthority
} from "../../src/aircraft/control/ControlAuthority";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * Acceptance tests for the manoeuvre law.
 *
 * These are written against *behaviour a pilot could describe* rather than
 * against the numbers that happen to produce it, so that retuning the control
 * system is free but changing what it feels like is not.
 */

const spec = getAircraftById("f-22-raptor");
const airframe = airframeFor(spec);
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

const assisted: FlightConfig = {
  law: "assisted",
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: false
};

function cruising(speed = 260, altitude = 4000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.85;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

interface FlightSample {
  peakAlpha: number;
  rollArc: number;
  pitchArc: number;
  peakRateStep: number;
  maxRate: number;
  finite: boolean;
}

function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  dynamics = new FlightDynamics(),
  config: FlightConfig = assisted,
  dt = DT
): FlightSample {
  const merged = { ...neutral, ...input };
  let peakAlpha = 0;
  let rollArc = 0;
  let pitchArc = 0;
  let peakRateStep = 0;
  let maxRate = 0;
  let previousRate = 0;
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, 0, dt);
    peakAlpha = Math.max(peakAlpha, Math.abs(state.alpha));
    rollArc += -state.angularVelocity.z * dt;
    pitchArc += -state.angularVelocity.x * dt;
    const rate = state.angularVelocity.length();
    maxRate = Math.max(maxRate, rate);
    peakRateStep = Math.max(peakRateStep, Math.abs(rate - previousRate));
    previousRate = rate;
  }
  return {
    peakAlpha,
    rollArc,
    pitchArc,
    peakRateStep,
    maxRate,
    finite:
      Number.isFinite(state.position.length())
      && Number.isFinite(state.velocity.length())
      && Number.isFinite(state.angularVelocity.length())
  };
}

describe("normal law stays inside the envelope", () => {
  it("holds a stable attitude hands-off for a minute", () => {
    const state = cruising();
    fly(state, { throttle: 0.85 }, 60);
    // No divergence: the augmentation is flying the relaxed airframe for the
    // pilot, which is the entire premise of Normal Law.
    expect(Math.abs(state.alpha)).toBeLessThan(airframe.stallAlpha);
    expect(state.position.y).toBeGreaterThan(1_000);
  });

  it("does not fly a loop on a held pitch input", () => {
    const state = cruising();
    const run = fly(state, { pitch: 1, throttle: 1 }, 25);
    // A first-time player leaning on the stick must not end up inverted.
    expect(Math.abs(run.pitchArc)).toBeLessThan(Math.PI * 2);
  });

  it("does not roll all the way round on a held roll input", () => {
    const state = cruising();
    const run = fly(state, { roll: 1, throttle: 0.85 }, 12);
    expect(Math.abs(run.rollArc)).toBeLessThan(Math.PI * 2);
  });

  it("protects alpha on a sustained full pull", () => {
    const state = cruising(200);
    const run = fly(state, { pitch: 1, throttle: 1 }, 12);
    // Comfortably short of the post-stall regime the manoeuvre law exists for.
    expect(run.peakAlpha).toBeLessThan(1.15);
  });
});

describe("direct law opens the envelope", () => {
  it("engages without an impulse", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    // Settle first, so the measurement is of the engagement and nothing else.
    fly(state, { throttle: 0.85 }, 2, dynamics);
    const before = fly(state, { throttle: 0.85 }, 1, dynamics);
    const engaging = fly(state, { throttle: 0.85, directLaw: true }, 1, dynamics);
    // Switching laws must not put a step into the surfaces: the frame-to-frame
    // change in body rate stays the same order as ordinary flight.
    expect(engaging.peakRateStep).toBeLessThan(Math.max(0.02, before.peakRateStep * 6));
  });

  it("releases without a snap, even from a departed attitude", () => {
    const state = cruising(200);
    const dynamics = new FlightDynamics();
    fly(state, { pitch: 1, directLaw: true, throttle: 1 }, 1.1, dynamics);
    expect(Math.abs(state.alpha)).toBeGreaterThan(0.9);

    // Hand it back to Normal Law while thoroughly outside the envelope. The
    // protections must arrive gradually rather than immediately demanding 25°.
    //
    // Measured as the handback being no more violent than the departure it is
    // catching — comparing the first fifth of a second after release against the
    // manoeuvre that preceded it. An absolute threshold would be measuring the
    // aerodynamics of a departed aircraft, which are legitimately energetic and
    // are not what this test is about. What must not happen is a *step*: the
    // protections snapping to full authority on one frame.
    const during = fly(state, { pitch: 1, directLaw: true, throttle: 1 }, 0.4, dynamics);
    const handback = fly(state, { throttle: 1 }, 0.2, dynamics);
    const settle = fly(state, { throttle: 1 }, 2.5, dynamics);

    expect(settle.finite).toBe(true);
    expect(handback.peakRateStep).toBeLessThan(Math.max(0.05, during.peakRateStep * 1.5));
  });

  it("reaches post-stall alpha a protected law refuses", () => {
    const protectedRun = fly(cruising(200), { pitch: 1, throttle: 1 }, 3);
    const directRun = fly(cruising(200), { pitch: 1, directLaw: true, throttle: 1 }, 3);
    expect(directRun.peakAlpha).toBeGreaterThan(protectedRun.peakAlpha);
    expect(directRun.peakAlpha).toBeGreaterThan(1.15);
  });

  it("rolls all the way round, and keeps rolling", () => {
    const run = fly(cruising(), { roll: 1, directLaw: true, throttle: 0.9 }, 10);
    expect(Math.abs(run.rollArc)).toBeGreaterThan(Math.PI * 2);
  });

  it("generates real sideslip on rudder", () => {
    const state = cruising(200);
    let peakBeta = 0;
    const dynamics = new FlightDynamics();
    const input = { ...neutral, yaw: 1, directLaw: true, throttle: 0.9 };
    for (let i = 0; i < Math.round(4 / DT); i += 1) {
      dynamics.update(state, spec, input, assisted, NO_WIND, 0, DT);
      peakBeta = Math.max(peakBeta, Math.abs(state.beta));
    }
    expect(peakBeta).toBeGreaterThan(0.1);
  });

  it("keeps every axis available simultaneously", () => {
    // The point of the mode: no mutually exclusive stunt states, no axis
    // disabling another. Pitch + roll + yaw together simply happens.
    const run = fly(
      cruising(220),
      { pitch: 0.8, roll: 0.8, yaw: 0.8, directLaw: true, throttle: 1 },
      8
    );
    expect(run.finite).toBe(true);
    expect(Math.abs(run.rollArc)).toBeGreaterThan(0.5);
    expect(run.peakAlpha).toBeGreaterThan(0.2);
    // Finite, not merely non-NaN: a combined input must not integrate into an
    // absurd rotation rate.
    expect(run.maxRate).toBeLessThan(20);
  });

  for (const [name, axes] of [
    ["pitch+roll", { pitch: 0.9, roll: 0.9 }],
    ["pitch+yaw", { pitch: 0.9, yaw: 0.9 }],
    ["roll+yaw", { roll: 0.9, yaw: 0.9 }],
    ["all three", { pitch: 0.9, roll: 0.9, yaw: 0.9 }]
  ] as Array<[string, Partial<FlightInput>]>) {
    it(`stays finite with ${name} held`, () => {
      const run = fly(cruising(250), { ...axes, directLaw: true, throttle: 1 }, 10);
      expect(run.finite).toBe(true);
      expect(run.maxRate).toBeLessThan(25);
    });
  }

  it("does not trim itself: neutral stick is genuinely neutral", () => {
    const dynamics = new FlightDynamics();
    const state = cruising();
    fly(state, { throttle: 0.85, directLaw: true }, 6, dynamics);
    // With minimal augmentation and no auto-trim, a relaxed airframe left alone
    // will not hold its attitude. This is the behaviour that makes Direct Law a
    // mode you hold rather than one you cruise in.
    const drift = Math.abs(state.alpha);
    expect(drift).toBeGreaterThan(0.002);
  });
});

describe("frame-rate independence", () => {
  it("flies approximately the same manoeuvre at 30, 60 and 240 Hz", () => {
    const arcs = [1 / 30, 1 / 60, 1 / 240].map((dt) => {
      const run = fly(
        cruising(300),
        { roll: 1, directLaw: true, throttle: 0.9 },
        6,
        new FlightDynamics(),
        assisted,
        dt
      );
      return run.rollArc;
    });
    const spread = Math.max(...arcs) - Math.min(...arcs);
    // A tenth of a turn across an eightfold change in step size.
    expect(Math.abs(spread)).toBeLessThan(Math.PI * 0.2);
  });
});

describe("authority scheduling", () => {
  it("gives Direct more of every axis than Normal, at every speed", () => {
    for (const airspeed of [80, 160, 240, 400]) {
      const flow = { airspeed, mach: airspeed / 300, alpha: 0.1 };
      const normal = normalAuthority(flow, airframe);
      const direct = directAuthority(flow, airframe);
      expect(direct.pitch).toBeGreaterThan(normal.pitch);
      expect(direct.roll).toBeGreaterThan(normal.roll);
      expect(direct.yaw).toBeGreaterThan(normal.yaw);
    }
  });

  it("commands less surface travel as dynamic pressure rises", () => {
    const slow = directAuthority({ airspeed: 90, mach: 0.3, alpha: 0.1 }, airframe);
    const fast = directAuthority({ airspeed: 420, mach: 1.3, alpha: 0.1 }, airframe);
    expect(fast.roll).toBeLessThan(slow.roll);
    expect(fast.pitch).toBeLessThan(slow.pitch);
  });
});

describe("control allocation", () => {
  const flowAt = (alpha: number, q: number) => ({ alpha, dynamicPressureRatio: q });

  it("does not cost the aircraft authority it used to have", () => {
    const effectors = createEffectorState();
    allocate({ pitch: 1, roll: 0, yaw: 0 }, flowAt(0.05, 0.6), airframe, effectors);
    const deflection = deflectionFromEffectors(effectors);
    // Full demand in, full deflection out: the allocator decides *who* moves,
    // not how much control power the aeroplane has.
    expect(deflection.elevator).toBeCloseTo(1, 2);
  });

  it("rolls with differential surfaces, not with the rudders", () => {
    const effectors = createEffectorState();
    allocate({ pitch: 0, roll: 1, yaw: 0 }, flowAt(0.05, 0.6), airframe, effectors);
    expect(effectors.stabilatorLeft).toBeGreaterThan(effectors.stabilatorRight);
    expect(effectors.flaperonLeft).toBeGreaterThan(effectors.flaperonRight);
    expect(effectors.rudderLeft).toBeCloseTo(0, 6);
  });

  it("hands the pitch axis to the nozzles as the air stops working", () => {
    const fast = thrustVectorShare(flowAt(0.05, 0.8), airframe);
    const slow = thrustVectorShare(flowAt(0.05, 0.01), airframe);
    const stalled = thrustVectorShare(flowAt(1.2, 0.8), airframe);

    expect(fast).toBeLessThan(0.1);
    expect(slow).toBeGreaterThan(0.5);
    // High alpha at high speed: dynamic pressure is fine but the tails are in
    // the wake of a stalled wing, so the nozzles still take over.
    expect(stalled).toBeGreaterThan(0.5);
  });

  it("vectors in pitch only — never yaw or roll", () => {
    const effectors = createEffectorState();
    allocate({ pitch: 0, roll: 1, yaw: 1 }, flowAt(1.2, 0.05), airframe, effectors);
    // The F119 installation is two-dimensional. Roll and yaw at high alpha have
    // to come from differential tails, rudders and sideslip, which is what makes
    // post-stall flying worth doing.
    expect(effectors.nozzlePitch).toBeCloseTo(0, 6);
  });

  it("gives an aircraft without vectoring nozzles none of it", () => {
    const tomcat = airframeFor(getAircraftById("f-14-tomcat"));
    expect(thrustVectorShare(flowAt(1.2, 0.01), tomcat)).toBe(0);
  });
});

describe("actuator dynamics", () => {
  it("refuses to move a surface instantaneously", () => {
    const state = createEffectorState();
    const command = createEffectorState();
    command.stabilatorLeft = 1;
    // One 60 Hz frame of a hard-over command.
    stepEffectors(state, command, DT);
    expect(state.stabilatorLeft).toBeGreaterThan(0);
    expect(state.stabilatorLeft).toBeLessThan(0.2);
  });

  it("does arrive, and then stops exactly on the command", () => {
    const state = createEffectorState();
    const command = createEffectorState();
    command.flaperonLeft = 1;
    for (let i = 0; i < 60; i += 1) stepEffectors(state, command, DT);
    expect(state.flaperonLeft).toBe(1);
  });

  it("moves the nozzles more slowly than the flaperons", () => {
    const state = createEffectorState();
    const command = createEffectorState();
    command.flaperonLeft = 1;
    command.nozzlePitch = 1;
    for (let i = 0; i < 6; i += 1) stepEffectors(state, command, DT);
    expect(state.nozzlePitch).toBeLessThan(state.flaperonLeft);
  });
});

describe("law crossfade", () => {
  it("engages fast but never in a single frame", () => {
    const blend = new DirectLawBlend();
    expect(blend.update(true, 0, DT)).toBeLessThan(1);
    let elapsed = DT;
    while (blend.blend < 1 && elapsed < 1) {
      blend.update(true, 0, DT);
      elapsed += DT;
    }
    expect(elapsed).toBeLessThan(0.25);
  });

  it("takes longer to hand back a departed aircraft than a tidy one", () => {
    const tidy = new DirectLawBlend();
    const departed = new DirectLawBlend();
    for (let i = 0; i < 30; i += 1) {
      tidy.update(true, 0, DT);
      departed.update(true, 1, DT);
    }
    let tidySteps = 0;
    while (tidy.blend > 0 && tidySteps < 600) {
      tidy.update(false, 0, DT);
      tidySteps += 1;
    }
    let departedSteps = 0;
    while (departed.blend > 0 && departedSteps < 600) {
      departed.update(false, 1, DT);
      departedSteps += 1;
    }
    expect(departedSteps).toBeGreaterThan(tidySteps);
  });
});
