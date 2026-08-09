import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildAirframe } from "../../src/aircraft/AeroModel";
import { aeroCoefficients, availableThrust, liftCoefficient } from "../../src/aircraft/Aerodynamics";
import { FixedStepClock, integrateStep } from "../../src/aircraft/FlightIntegrator";
import { getAircraftById } from "../../src/data/aircraft";
import { aircraft } from "../../src/data/aircraft";

const fighter = getAircraftById(
  aircraft.find((entry) => entry.category === "Fighter Jets")!.id
);
const airliner = getAircraftById(
  aircraft.find((entry) => entry.tags.includes("airliner"))!.id
);

const neutralControls = {
  elevator: 0,
  aileron: 0,
  rudder: 0,
  airbrake: 0,
  flaps: 0,
  gearDown: false
};

describe("airframe derivation", () => {
  it("gives every catalogue aircraft a physically coherent airframe", () => {
    for (const spec of aircraft) {
      const airframe = buildAirframe(spec);
      expect(airframe.mass).toBeGreaterThan(0);
      expect(airframe.wingArea).toBeGreaterThan(0);
      expect(airframe.inertia.x).toBeGreaterThan(0);
      expect(airframe.inertia.y).toBeGreaterThan(0);
      expect(airframe.inertia.z).toBeGreaterThan(0);
      // Span² / area must reproduce the aspect ratio it was built from.
      expect(airframe.span ** 2 / airframe.wingArea).toBeCloseTo(airframe.aspectRatio, 4);
      expect(Number.isFinite(airframe.stallSpeed)).toBe(true);
      expect(airframe.stallSpeed).toBeGreaterThan(10);
    }
  });

  it("makes an airliner heavier per unit wing than a fighter", () => {
    const jet = buildAirframe(fighter);
    const liner = buildAirframe(airliner);
    expect(liner.mass / liner.wingArea).toBeGreaterThan(jet.mass / jet.wingArea);
    // Higher wing loading has to mean a faster approach.
    expect(liner.stallSpeed).toBeGreaterThan(jet.stallSpeed);
  });

  it("rolls more easily than it yaws", () => {
    const jet = buildAirframe(fighter);
    expect(jet.inertia.z).toBeLessThan(jet.inertia.x);
    expect(jet.inertia.x).toBeLessThan(jet.inertia.y);
  });
});

describe("lift curve", () => {
  const airframe = buildAirframe(fighter);

  it("is linear below the stall", () => {
    const a = liftCoefficient(0.05, airframe, 0);
    const b = liftCoefficient(0.10, airframe, 0);
    const c = liftCoefficient(0.15, airframe, 0);
    expect(b - a).toBeCloseTo(c - b, 6);
  });

  it("breaks rather than growing without limit past the stall", () => {
    const peak = liftCoefficient(airframe.stallAlpha, airframe, 0);
    const beyond = liftCoefficient(airframe.stallAlpha + 0.35, airframe, 0);
    expect(beyond).toBeLessThan(peak);
  });

  it("is symmetric about zero for a symmetric wing", () => {
    const symmetric = { ...airframe, cl0: 0 };
    expect(liftCoefficient(-0.2, symmetric, 0)).toBeCloseTo(-liftCoefficient(0.2, symmetric, 0), 6);
  });

  it("gains lift with flaps deployed", () => {
    expect(liftCoefficient(0.05, airframe, 1)).toBeGreaterThan(liftCoefficient(0.05, airframe, 0));
  });
});

describe("stability derivatives", () => {
  const airframe = buildAirframe(fighter);
  const rates = () => new THREE.Vector3();

  it("pitches nose-down when alpha increases", () => {
    void rates;
    const low = aeroCoefficients(0.05, 0, 0, 0, 0, 0.3, airframe, neutralControls);
    const high = aeroCoefficients(0.15, 0, 0, 0, 0, 0.3, airframe, neutralControls);
    // Statically stable: more alpha must produce a more negative pitch moment.
    expect(high.cpitch).toBeLessThan(low.cpitch);
  });

  it("damps its own pitch rate", () => {
    const still = aeroCoefficients(0.05, 0, 0, 0, 0, 0.3, airframe, neutralControls);
    const pitching = aeroCoefficients(0.05, 0, 0, 0.05, 0, 0.3, airframe, neutralControls);
    expect(pitching.cpitch).toBeLessThan(still.cpitch);
  });

  it("weathercocks into sideslip and rolls away from it", () => {
    const slipping = aeroCoefficients(0.05, 0.1, 0, 0, 0, 0.3, airframe, neutralControls);
    expect(slipping.cyaw).toBeGreaterThan(0);
    expect(slipping.croll).toBeLessThan(0);
    expect(slipping.cy).toBeLessThan(0);
  });

  it("damps roll rate", () => {
    const rolling = aeroCoefficients(0.05, 0, 0.1, 0, 0, 0.3, airframe, neutralControls);
    expect(rolling.croll).toBeLessThan(0);
  });

  it("loses control authority past the stall", () => {
    const commanded = { ...neutralControls, aileron: 1 };
    const attached = aeroCoefficients(0.1, 0, 0, 0, 0, 0.3, airframe, commanded);
    const departed = aeroCoefficients(airframe.stallAlpha + 0.2, 0, 0, 0, 0, 0.3, airframe, commanded);
    expect(Math.abs(departed.croll)).toBeLessThan(Math.abs(attached.croll));
  });
});

describe("drag", () => {
  const airframe = buildAirframe(fighter);

  it("rises with lift, because induced drag scales with CL squared", () => {
    const easy = aeroCoefficients(0.02, 0, 0, 0, 0, 0.3, airframe, neutralControls);
    const loaded = aeroCoefficients(0.2, 0, 0, 0, 0, 0.3, airframe, neutralControls);
    expect(loaded.cd).toBeGreaterThan(easy.cd);
  });

  it("builds a transonic wave-drag rise past the critical Mach number", () => {
    const subsonic = aeroCoefficients(0.05, 0, 0, 0, 0, airframe.machCritical - 0.1, airframe, neutralControls);
    const transonic = aeroCoefficients(0.05, 0, 0, 0, 0, airframe.machCritical + 0.15, airframe, neutralControls);
    expect(transonic.cd).toBeGreaterThan(subsonic.cd);
  });

  it("costs more with the gear and boards out", () => {
    const clean = aeroCoefficients(0.05, 0, 0, 0, 0, 0.3, airframe, neutralControls);
    const dirty = aeroCoefficients(0.05, 0, 0, 0, 0, 0.3, airframe, {
      ...neutralControls,
      gearDown: true,
      airbrake: 1
    });
    expect(dirty.cd).toBeGreaterThan(clean.cd);
  });
});

describe("thrust", () => {
  const airframe = buildAirframe(fighter);

  it("lapses with air density", () => {
    const sea = availableThrust(airframe, 1, 0, 1);
    const altitude = availableThrust(airframe, 1, 0, 0.3);
    expect(altitude).toBeLessThan(sea);
    expect(altitude).toBeGreaterThan(0);
  });

  it("gains with reheat", () => {
    expect(availableThrust(airframe, 1, 1, 1)).toBeGreaterThan(availableThrust(airframe, 1, 0, 1));
  });
});

describe("F-22 published reference envelope", () => {
  const f22 = buildAirframe(getAircraftById("f-22-raptor"));

  it("uses the real airframe dimensions and twin-engine thrust class", () => {
    expect(f22.span).toBeCloseTo(13.6, 1);
    expect(f22.wingArea).toBeCloseTo(78.04, 1);
    expect(f22.mass).toBeCloseTo(19_700, -2);
    expect(availableThrust(f22, 1, 1, 1)).toBeCloseTo(311_380, -2);
  });

  it("includes the F119 integrated pitch-vectoring envelope", () => {
    expect(f22.thrustVectorDegrees).toBe(20);
    expect(f22.ramThrustGain).toBeGreaterThan(0.2);
    expect(f22.waveDragScale).toBeLessThan(0.7);
  });
});

describe("fixed-step clock", () => {
  it("keeps total simulated time in step with wall time", () => {
    const clock = new FixedStepClock();
    let steps = 0;
    // Ten frames of an uneven 60 fps.
    for (let i = 0; i < 10; i += 1) steps += clock.consume(1 / 60);
    // 10/60 s at 240 Hz is 40 steps; the accumulator may bank a partial one.
    expect(steps).toBeGreaterThanOrEqual(39);
    expect(steps).toBeLessThanOrEqual(40);
  });

  it("clamps a catastrophic frame instead of teleporting the aircraft", () => {
    const clock = new FixedStepClock();
    // A five-second stall — a backgrounded tab, or a GC pause.
    const steps = clock.consume(5);
    // Capped at 0.1 s of simulation, not five seconds of it.
    expect(steps).toBeLessThanOrEqual(Math.ceil(0.1 * 240));
  });

  it("ignores non-finite and negative deltas", () => {
    const clock = new FixedStepClock();
    expect(clock.consume(Number.NaN)).toBe(0);
    expect(clock.consume(-1)).toBe(0);
  });
});

describe("rigid-body integration", () => {
  it("conserves a steady angular rate when no torque is applied", () => {
    const state = {
      position: new THREE.Vector3(),
      orientation: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      angularVelocity: new THREE.Vector3(0, 0, 1.5)
    };
    const forces = { force: new THREE.Vector3(), torque: new THREE.Vector3() };
    const inertia = new THREE.Vector3(1000, 1000, 1000);
    for (let i = 0; i < 240; i += 1) integrateStep(state, forces, 1000, inertia, 1 / 240);

    expect(state.angularVelocity.z).toBeCloseTo(1.5, 6);
    // One second at 1.5 rad/s, and the quaternion must stay normalised.
    expect(state.orientation.length()).toBeCloseTo(1, 6);
  });

  it("accelerates under force according to F = ma", () => {
    const state = {
      position: new THREE.Vector3(),
      orientation: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      angularVelocity: new THREE.Vector3()
    };
    const forces = { force: new THREE.Vector3(0, 0, 2000), torque: new THREE.Vector3() };
    const inertia = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < 240; i += 1) integrateStep(state, forces, 1000, inertia, 1 / 240);
    // a = 2 m/s² for one second.
    expect(state.velocity.z).toBeCloseTo(2, 6);
  });

  it("gives a heavier airframe less angular acceleration for the same torque", () => {
    const run = (inertiaValue: number): number => {
      const state = {
        position: new THREE.Vector3(),
        orientation: new THREE.Quaternion(),
        velocity: new THREE.Vector3(),
        angularVelocity: new THREE.Vector3()
      };
      const forces = { force: new THREE.Vector3(), torque: new THREE.Vector3(0, 0, 500) };
      const inertia = new THREE.Vector3(inertiaValue, inertiaValue, inertiaValue);
      for (let i = 0; i < 60; i += 1) integrateStep(state, forces, 1000, inertia, 1 / 240);
      return state.angularVelocity.z;
    };
    expect(run(5000)).toBeLessThan(run(1000));
  });
});
