import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { getAircraftById } from "../../src/data/aircraft";
import {
  clearAirports,
  findRunway,
  registerAirport
} from "../../src/world/airport/AirportRegistry";

const spec = getAircraftById("f-14-tomcat");
const NO_WIND = new THREE.Vector3();
const DT = 1 / 60;
/** The airfield sits at this elevation; ground height is constant in these tests. */
const FIELD_ELEVATION = 0;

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

const flying: FlightConfig = {
  assist: true,
  autoLevel: true,
  infiniteFuel: true,
  crashesEnabled: true
};

beforeEach(() => {
  clearAirports();
  registerAirport({
    id: "test",
    x: 0,
    z: 0,
    elevation: FIELD_ELEVATION,
    heading: 0,
    runwayLength: 2600,
    runwayWidth: 60,
    flatRadius: 1500,
    blendRadius: 3000
  });
});

afterEach(() => clearAirports());

describe("mapped runway coordinates", () => {
  it("matches a non-north runway and interpolates its published slope", () => {
    clearAirports();
    const heading = THREE.MathUtils.degToRad(60);
    registerAirport({
      id: "lukla",
      x: 20,
      z: -30,
      elevation: 2800,
      heading,
      runwayLength: 527,
      runwayWidth: 30,
      flatRadius: 120,
      blendRadius: 380,
      runways: [{
        id: "06/24",
        x: 40,
        z: 70,
        heading,
        length: 527,
        width: 30,
        surface: "asphalt",
        lighted: false,
        leElevation: -16,
        heElevation: 45
      }]
    });

    const back = 180;
    const x = 20 + 40 - Math.sin(heading) * back;
    const z = -30 + 70 - Math.cos(heading) * back;
    const fix = findRunway(x, z);
    expect(fix?.onRunway).toBe(true);
    expect(fix?.surfaceHeight).toBeGreaterThan(2784);
    expect(fix?.surfaceHeight).toBeLessThan(2845);
  });
});

/** Aircraft parked on the runway threshold, engines idle. */
function onRunway(): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, FIELD_ELEVATION + 6 * spec.scale, -1100), 0);
  state.landed = true;
  state.gearDown = true;
  state.throttle = 0;
  return state;
}

function step(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  dynamics: FlightDynamics,
  config: FlightConfig = flying
): void {
  const merged = { ...neutral, ...input };
  for (let i = 0; i < Math.round(seconds / DT); i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, FIELD_ELEVATION, DT);
  }
}

describe("takeoff", () => {
  it("accelerates down the runway and rotates into the air", () => {
    const state = onRunway();
    const dynamics = new FlightDynamics();

    // Full throttle, stick neutral: the aircraft must build speed on the ground.
    step(state, { throttle: 1 }, 4, dynamics);
    expect(state.landed).toBe(true);
    expect(state.velocity.length()).toBeGreaterThan(20);

    // Keep rolling, then rotate.
    step(state, { throttle: 1 }, 14, dynamics);
    expect(state.velocity.length()).toBeGreaterThan(spec.takeoffSpeed * 0.9);

    step(state, { throttle: 1, pitch: 0.6 }, 3, dynamics);
    expect(state.landed).toBe(false);

    // And it should climb away rather than sink back on.
    step(state, { throttle: 1, pitch: 0.3 }, 6, dynamics);
    expect(state.position.y).toBeGreaterThan(FIELD_ELEVATION + 60);
    expect(state.crashed).toBe(false);
  });

  it("will not rotate below rotation speed", () => {
    const state = onRunway();
    const dynamics = new FlightDynamics();
    // Hauling back on the stick at taxi speed must not levitate the aircraft.
    step(state, { throttle: 0, pitch: 1 }, 3, dynamics);
    expect(state.landed).toBe(true);
  });

  it("brakes to a stop", () => {
    const state = onRunway();
    const dynamics = new FlightDynamics();
    step(state, { throttle: 1 }, 8, dynamics);
    const rollingSpeed = state.velocity.length();
    expect(rollingSpeed).toBeGreaterThan(30);

    // Throttle and brakes are independent axes, so stopping means closing the
    // throttle *and* braking — brakes alone just fight the engine.
    step(state, { throttle: -1, brake: true }, 12, dynamics);
    expect(state.velocity.length()).toBeLessThan(rollingSpeed * 0.5);
  });
});

describe("landing", () => {
  // Approaches are flown with the assist off. With it on, the flight-path hold
  // deliberately refuses to descend on a centred stick — correct behaviour for
  // an FPA-hold autopilot, but it means a hands-off aircraft simply floats.
  const manual: FlightConfig = { ...flying, assist: false, autoLevel: false };

  /** An aircraft established on final, low over the runway. */
  function onApproach(descentRate: number, gearDown = true): FlightState {
    const state = createFlightState(spec, new THREE.Vector3(0, FIELD_ELEVATION + 30, -600), 0);
    state.landed = false;
    state.gearDown = gearDown;
    state.throttle = 0.35;
    state.velocity.set(0, -descentRate, spec.takeoffSpeed * 1.05);
    return state;
  }

  it("accepts a gentle touchdown on the runway", () => {
    const state = onApproach(3);
    const dynamics = new FlightDynamics();
    step(state, {}, 20, dynamics, manual);

    expect(state.crashed).toBe(false);
    expect(state.landed).toBe(true);
    expect(state.lastTouchdownOnRunway).toBe(true);
    expect(state.lastLandingScore).toBeGreaterThan(0);
  });

  it("wrecks the aircraft when it is flown into the ground hard", () => {
    const state = createFlightState(spec, new THREE.Vector3(0, FIELD_ELEVATION + 300, -600), 0);
    state.landed = false;
    state.gearDown = true;
    state.throttle = 1;
    // Steep, fast dive straight at the runway, stick held forward so nothing
    // rescues it on the way down.
    state.velocity.set(0, -160, 120);

    const dynamics = new FlightDynamics();
    step(state, { pitch: -0.5 }, 6, dynamics, manual);

    expect(state.crashed).toBe(true);
    expect(state.crashSeverity).toBeGreaterThan(0);
  });

  it("wrecks the aircraft on a gear-up landing", () => {
    const state = onApproach(3, false);
    const dynamics = new FlightDynamics();
    step(state, {}, 20, dynamics, manual);
    expect(state.crashed).toBe(true);
  });

  it("bounces instead of crashing when crash damage is disabled", () => {
    const state = onApproach(3, false);
    const dynamics = new FlightDynamics();
    step(state, {}, 20, dynamics, { ...manual, crashesEnabled: false });
    expect(state.crashed).toBe(false);
  });
});
