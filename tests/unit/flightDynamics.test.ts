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

const config: FlightConfig = { law: "assisted", envelopeProtection: true, infiniteFuel: true, crashesEnabled: false };

/** Put the aircraft in trimmed, level cruise at altitude. */
function cruising(): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, 2000, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.65;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(240);
  return state;
}

function run(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  dynamics = new FlightDynamics()
): void {
  const merged = { ...neutral, ...input };
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, 0, DT);
  }
}

describe("FlightDynamics", () => {
  it("stays numerically stable over a long flight", () => {
    const state = cruising();
    run(state, {}, 60);

    expect(Number.isFinite(state.position.x)).toBe(true);
    expect(Number.isFinite(state.position.y)).toBe(true);
    expect(Number.isFinite(state.position.z)).toBe(true);
    expect(Number.isFinite(state.airspeed)).toBe(true);
    // Speed must stay in a plausible band, not run away to infinity.
    expect(state.airspeed).toBeGreaterThan(40);
    expect(state.airspeed).toBeLessThan(spec.speed * 1.7);
  });

  it("holds roughly 1 G in hands-off level cruise", () => {
    const state = cruising();
    run(state, {}, 12);
    expect(state.gForce).toBeGreaterThan(0.5);
    expect(state.gForce).toBeLessThan(1.8);
  });

  it("does not fall out of the sky when trimmed", () => {
    const state = cruising();
    const startAltitude = state.position.y;
    run(state, {}, 20);
    // Some drift is fine; a collapse is not.
    expect(Math.abs(state.position.y - startAltitude)).toBeLessThan(1200);
    expect(state.position.y).toBeGreaterThan(200);
  });

  it("keeps alpha inside the envelope under normal law", () => {
    const state = cruising();
    // Full back stick with the protections on should never depart the wing.
    run(state, { pitch: 1 }, 6);
    expect(Math.abs(state.alpha)).toBeLessThan(0.45);
  });

  it("reaches cobra alpha in direct law and bleeds speed doing it", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    // `airspeed` is a derived field only written inside update(), so read the
    // entry speed from the velocity vector instead of the not-yet-filled field.
    const entrySpeed = state.velocity.length();

    let peakAlpha = 0;
    const merged: FlightInput = { ...neutral, pitch: 1, directLaw: true, brake: true };
    for (let i = 0; i < Math.round(2.5 / DT); i += 1) {
      dynamics.update(state, spec, merged, config, NO_WIND, 0, DT);
      peakAlpha = Math.max(peakAlpha, Math.abs(state.alpha));
    }

    // Past ~66° of alpha is what the stunt detector calls a Cobra.
    expect(peakAlpha).toBeGreaterThan(1.15);
    // The separated wing should scrub a lot of energy.
    expect(state.airspeed).toBeLessThan(entrySpeed);
  });

  it("uses persistent direct law when flight assist is switched off", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    const manualConfig: FlightConfig = { ...config, law: "direct", envelopeProtection: false };
    const pull: FlightInput = { ...neutral, pitch: 1 };
    let peakAlpha = 0;

    for (let i = 0; i < Math.round(2.5 / DT); i += 1) {
      dynamics.update(state, spec, pull, manualConfig, NO_WIND, 0, DT);
      peakAlpha = Math.max(peakAlpha, Math.abs(state.alpha));
    }

    expect(state.directLaw).toBe(true);
    expect(peakAlpha).toBeGreaterThan(1.15);
  });

  it("holds altitude through a sustained banked turn", () => {
    // Auto-level off so the bank persists — this is the case that used to lose
    // over a kilometre of altitude in fifteen seconds.
    const turnConfig: FlightConfig = { law: "assisted", envelopeProtection: false, infiniteFuel: true, crashesEnabled: false };
    const state = cruising();
    const dynamics = new FlightDynamics();

    const bankDegrees = () => {
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(state.orientation);
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(state.orientation);
      return Math.abs((Math.atan2(-right.y, up.y) * 180) / Math.PI);
    };

    const rollIn = { ...neutral, roll: 1 };
    for (let i = 0; i < 60 * 4 && bankDegrees() < 45; i += 1) {
      dynamics.update(state, spec, rollIn, turnConfig, NO_WIND, 0, DT);
    }
    expect(bankDegrees()).toBeGreaterThan(40);

    const startAltitude = state.position.y;
    for (let i = 0; i < 60 * 15; i += 1) {
      dynamics.update(state, spec, neutral, turnConfig, NO_WIND, 0, DT);
    }

    expect(Math.abs(state.position.y - startAltitude)).toBeLessThan(120);
    // The bank must actually persist; if it washes out the test proves nothing.
    expect(bankDegrees()).toBeGreaterThan(35);
  });

  it("keeps sideslip near zero through a turn", () => {
    const turnConfig: FlightConfig = { law: "assisted", envelopeProtection: false, infiniteFuel: true, crashesEnabled: false };
    const state = cruising();
    const dynamics = new FlightDynamics();

    let peakSideslip = 0;
    const rollIn = { ...neutral, roll: 1 };
    for (let i = 0; i < 60; i += 1) {
      dynamics.update(state, spec, rollIn, turnConfig, NO_WIND, 0, DT);
      peakSideslip = Math.max(peakSideslip, Math.abs(state.beta));
    }
    for (let i = 0; i < 60 * 10; i += 1) {
      dynamics.update(state, spec, neutral, turnConfig, NO_WIND, 0, DT);
      peakSideslip = Math.max(peakSideslip, Math.abs(state.beta));
    }

    // Weathercock stability must pull the nose into the airflow. With the sign
    // inverted this ran away past 80° and the aircraft flew sideways.
    expect((peakSideslip * 180) / Math.PI).toBeLessThan(12);
  });

  it("rolls at a fighter-like rate, not a twitchy one", () => {
    // Auto-level off releases the bank protection, so this measures the
    // airframe's roll authority rather than how fast the limiter lets it reach
    // 67° and stop. With the protection on, a held stick is a bank *command*
    // and the rate necessarily washes out — that is covered in flightRegression.
    const rollConfig: FlightConfig = { ...config, envelopeProtection: false };
    const state = cruising();
    const dynamics = new FlightDynamics();
    let peakRate = 0;
    for (let i = 0; i < 60 * 3; i += 1) {
      dynamics.update(state, spec, { ...neutral, roll: 1 }, rollConfig, NO_WIND, 0, DT);
      peakRate = Math.max(peakRate, Math.abs(state.angularVelocity.z));
    }
    const degreesPerSecond = (peakRate * 180) / Math.PI;
    expect(degreesPerSecond).toBeGreaterThan(170);
    expect(degreesPerSecond).toBeLessThan(280);
  });

  it("spools the afterburner up and down rather than switching it", () => {
    const state = cruising();
    state.throttle = 1;
    const dynamics = new FlightDynamics();

    // Half a second in, the burner should be lit but not yet at full reheat.
    run(state, { afterburner: true, throttle: 1 }, 0.4, dynamics);
    expect(state.afterburnerLevel).toBeGreaterThan(0.1);
    expect(state.afterburnerLevel).toBeLessThan(1);

    run(state, { afterburner: true, throttle: 1 }, 2, dynamics);
    expect(state.afterburnerLevel).toBeCloseTo(1, 1);

    // Cutting it snuffs out faster than it lit.
    run(state, { throttle: 1 }, 0.8, dynamics);
    expect(state.afterburnerLevel).toBe(0);
  });

  it("accelerates harder and faster on reheat", () => {
    const dry = cruising();
    dry.throttle = 1;
    run(dry, { throttle: 1 }, 25, new FlightDynamics());

    const wet = cruising();
    wet.throttle = 1;
    run(wet, { throttle: 1, afterburner: true }, 25, new FlightDynamics());

    expect(wet.airspeed).toBeGreaterThan(dry.airspeed + 20);
  });

  it("will not light the burner at idle throttle", () => {
    const state = cruising();
    state.throttle = 0.2;
    run(state, { afterburner: true, throttle: -1 }, 2);
    expect(state.afterburnerLevel).toBe(0);
  });

  it("answers full rudder with real yaw and real sideslip", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    const headingOf = () => {
      const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(state.orientation);
      return Math.atan2(-forward.x, forward.z);
    };

    const start = headingOf();
    // Rudder is a pedal, not a turn command. It used to be asserted here that a
    // held rudder swings the nose more than 60° in five seconds — which it did,
    // by settling into a 20° flat skid that out-turned a properly banked turn.
    // What a rudder actually owes the pilot is yaw and sideslip: slips,
    // crosswind correction, nose alignment, knife-edge and departure entry.
    // Turning is A/D's job.
    let peakBeta = 0;
    for (let i = 0; i < 60 * 5; i += 1) {
      dynamics.update(state, spec, { ...neutral, yaw: 1 }, config, NO_WIND, 0, DT);
      peakBeta = Math.max(peakBeta, Math.abs(state.beta));
    }

    let swept = Math.abs(headingOf() - start) % (Math.PI * 2);
    if (swept > Math.PI) swept = Math.PI * 2 - swept;
    expect((swept * 180) / Math.PI).toBeGreaterThan(8);
    expect((peakBeta * 180) / Math.PI).toBeGreaterThan(3);
  });

  it("rolls when commanded and stops when centred", () => {
    // Protection released, so the stick commands a sustained roll rate rather
    // than a bank angle that the aircraft reaches and then holds.
    const rollConfig: FlightConfig = { ...config, envelopeProtection: false };
    const state = cruising();
    const dynamics = new FlightDynamics();
    for (let i = 0; i < Math.round(1.5 / DT); i += 1) {
      dynamics.update(state, spec, { ...neutral, roll: 1 }, rollConfig, NO_WIND, 0, DT);
    }
    expect(Math.abs(state.angularVelocity.z)).toBeGreaterThan(0.4);

    for (let i = 0; i < Math.round(3 / DT); i += 1) {
      dynamics.update(state, spec, neutral, rollConfig, NO_WIND, 0, DT);
    }
    expect(Math.abs(state.angularVelocity.z)).toBeLessThan(0.5);
  });
});
