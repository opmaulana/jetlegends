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
const f22 = getAircraftById("f-22-raptor");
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
  law: "assisted",
  envelopeProtection: true,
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
  it("stays chocked at idle in a strong crosswind", () => {
    const state = onRunway();
    const start = state.position.clone();
    const attitude = state.orientation.clone();
    const dynamics = new FlightDynamics();
    const crosswind = new THREE.Vector3(25, 0, 8);

    for (let i = 0; i < 10 / DT; i += 1) {
      dynamics.update(state, spec, neutral, flying, crosswind, FIELD_ELEVATION, DT);
    }

    expect(Math.hypot(state.position.x - start.x, state.position.z - start.z)).toBeLessThan(0.05);
    expect(state.velocity.x).toBe(0);
    expect(state.velocity.z).toBe(0);
    expect(state.angularVelocity.length()).toBe(0);
    expect(state.orientation.angleTo(attitude)).toBeLessThan(1e-6);
    expect(state.landed).toBe(true);
  });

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

  it("tracks the centreline during a full-throttle crosswind takeoff roll", () => {
    const state = onRunway();
    const dynamics = new FlightDynamics();
    const crosswind = new THREE.Vector3(15, 0, 0);
    const fullThrottle = { ...neutral, throttle: 1 };

    for (let i = 0; i < 6 / DT; i += 1) {
      dynamics.update(state, spec, fullThrottle, flying, crosswind, FIELD_ELEVATION, DT);
    }

    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(state.orientation);
    const headingError = Math.abs(Math.atan2(-forward.x, forward.z));
    expect(Math.abs(state.position.x)).toBeLessThan(5);
    expect(headingError).toBeLessThan(THREE.MathUtils.degToRad(8));
    expect(state.position.z).toBeGreaterThan(-1000);
    expect(state.crashed).toBe(false);
  });

  it("keeps the default F-22 straight under full power in a 30-knot crosswind", () => {
    const state = createFlightState(f22, new THREE.Vector3(0, 6 * f22.scale, -1100), 0);
    state.landed = true;
    state.gearDown = true;
    state.throttle = 0;
    const startingAttitude = state.orientation.clone();
    const startingX = state.position.x;
    const dynamics = new FlightDynamics();
    const fullThrottle = { ...neutral, throttle: 1 };

    for (let i = 0; i < 6 / DT; i += 1) {
      dynamics.update(
        state,
        f22,
        fullThrottle,
        flying,
        new THREE.Vector3(15, 0, 0),
        FIELD_ELEVATION,
        DT
      );
    }

    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(state.orientation);
    expect(state.position.x).toBe(startingX);
    expect(state.velocity.x).toBe(0);
    expect(state.orientation.angleTo(startingAttitude)).toBeLessThan(1e-8);
    expect(Math.abs(Math.atan2(-forward.x, forward.z))).toBeLessThan(1e-8);
    expect(state.crashed).toBe(false);
  });

  it("releases the exact ground lock only for an explicit attitude control", () => {
    const state = onRunway();
    const dynamics = new FlightDynamics();
    const startingAttitude = state.orientation.clone();

    step(state, { throttle: 1 }, 3, dynamics);
    expect(state.orientation.angleTo(startingAttitude)).toBeLessThan(1e-8);

    step(state, { throttle: 1, yaw: 0.7 }, 2, dynamics);
    expect(state.orientation.angleTo(startingAttitude)).toBeGreaterThan(THREE.MathUtils.degToRad(0.1));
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
  // Deliberate mishandling — a dive at the runway, or arriving with the wheels
  // up — is flown with the assist off, so nothing rescues the aircraft on the
  // way down and the test measures what it says it measures.
  //
  // A normal approach is flown assisted. The load-factor law holds whatever
  // flight path it is given on a centred stick, so an aircraft established on
  // final stays on the glidepath and flares onto the runway. The previous law
  // could not: it fought any descent, so these tests had to switch the assist
  // off to get the aeroplane down at all.
  const manual: FlightConfig = { ...flying, law: "direct", envelopeProtection: false };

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
    step(state, {}, 20, dynamics, flying);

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

/**
 * Taxiing is driving, not flying.
 *
 * A tricycle undercarriage on a surface defines a plane and the aircraft sits in
 * it — three wheels down means the wings are level, whatever the controls are
 * asking for. So A/D on the ground has to look like a car turning: the heading
 * changes and the attitude does not.
 */
describe("taxiing", () => {
  const forward = new THREE.Vector3();
  const up = new THREE.Vector3();
  const right = new THREE.Vector3();

  const bankDegrees = (state: FlightState): number => {
    up.set(0, 1, 0).applyQuaternion(state.orientation);
    right.set(-1, 0, 0).applyQuaternion(state.orientation);
    return (Math.atan2(-right.y, up.y) * 180) / Math.PI;
  };

  const headingDegrees = (state: FlightState): number => {
    forward.set(0, 0, 1).applyQuaternion(state.orientation);
    let degrees = (Math.atan2(-forward.x, forward.z) * 180) / Math.PI;
    while (degrees > 180) degrees -= 360;
    while (degrees < -180) degrees += 360;
    return degrees;
  };

  it("steers on A/D without banking the aircraft", () => {
    const state = onRunway();
    const dynamics = new FlightDynamics();

    let worstBank = 0;
    for (let i = 0; i < Math.round(6 / DT); i += 1) {
      step(state, { throttle: 0.35, turn: 1 }, DT, dynamics);
      worstBank = Math.max(worstBank, Math.abs(bankDegrees(state)));
    }

    // It went somewhere …
    expect(Math.abs(headingDegrees(state))).toBeGreaterThan(3);
    // … on the wheels, wings level the whole way.
    expect(worstBank).toBeLessThan(1);
    expect(state.landed).toBe(true);
  });

  it("mirrors on A", () => {
    const rightTurn = onRunway();
    const leftTurn = onRunway();
    step(rightTurn, { throttle: 0.35, turn: 1 }, 6, new FlightDynamics());
    step(leftTurn, { throttle: 0.35, turn: -1 }, 6, new FlightDynamics());

    expect(headingDegrees(rightTurn)).toBeGreaterThan(3);
    expect(headingDegrees(leftTurn)).toBeLessThan(-3);
  });

  it("still lets the pilot raise the nose for rotation", () => {
    // The levelling must not fight the takeoff: a pitch command owns the
    // aircraft again.
    const state = onRunway();
    const dynamics = new FlightDynamics();
    step(state, { throttle: 1 }, 16, dynamics);
    step(state, { throttle: 1, pitch: 1 }, 8, dynamics);
    expect(state.landed).toBe(false);
  });
});
