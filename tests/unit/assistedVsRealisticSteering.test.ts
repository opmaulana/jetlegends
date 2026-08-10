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

/**
 * Three control systems, not three labels over one controller.
 *
 * This file previously asserted the opposite — that Assisted and Realistic must
 * produce bank angles within 20 % of each other and turn rates within 30 %. That
 * was written while chasing a report of A/D being unresponsive, and it encoded
 * the bug's *symptom* as the specification: if the two laws have to agree to
 * within a fifth of a bank angle, there is no meaningful difference between
 * them and the control-law selector is decoration.
 *
 * What actually has to hold:
 *
 * ```
 *   Assisted    "I want to go there."   — a firm, coordinated navigation turn
 *   Realistic   "I fly the aeroplane."  — more of the aircraft spent, and charged for
 *   Direct      "Less protection."      — still responsive, least helped
 * ```
 *
 * Every one of the three must visibly answer the key. None of the three may be
 * a copy of another. And the ordering between them has to be the one a player
 * would predict from the names.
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

function config(law: FlightConfig["law"]): FlightConfig {
  return { law, envelopeProtection: true, infiniteFuel: true, crashesEnabled: false };
}

function airborne(speed = 260, altitude = 6_000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.85;
  state.pilotThrottle = 0.85;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

const scratchUp = new THREE.Vector3();
const scratchRight = new THREE.Vector3();

function bankOf(state: FlightState): number {
  scratchUp.set(0, 1, 0).applyQuaternion(state.orientation);
  scratchRight.set(-1, 0, 0).applyQuaternion(state.orientation);
  return Math.atan2(-scratchRight.y, scratchUp.y);
}

/** Where the aircraft is actually going. Nose heading is not the same question. */
function trackOf(state: FlightState): number {
  return Math.atan2(-state.velocity.x, state.velocity.z);
}

function wrap(delta: number): number {
  let value = delta;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

interface Turn {
  /** Total rotation of the *flight path*, degrees, signed. */
  trackChange: number;
  /** Peak bank, degrees, signed. */
  peakBank: number;
  peakLoad: number;
  peakAlpha: number;
  altitudeChange: number;
  speedChange: number;
  /** Degrees of track turned in the first second — how fast it answers. */
  firstSecond: number;
  /** Peak bank reached in the first second, degrees. */
  firstSecondBank: number;
}

function steer(
  law: FlightConfig["law"],
  extra: Partial<FlightInput>,
  seconds = 8,
  speed = 260
): Turn {
  const state = airborne(speed);
  const dynamics = new FlightDynamics();
  const cfg = config(law);
  const input = { ...neutral, turn: 1, ...extra };
  const startAltitude = state.position.y;
  const startSpeed = state.velocity.length();

  let track = trackOf(state);
  let trackChange = 0;
  const result: Turn = {
    trackChange: 0,
    peakBank: 0,
    peakLoad: 0,
    peakAlpha: 0,
    altitudeChange: 0,
    speedChange: 0,
    firstSecond: 0,
    firstSecondBank: 0
  };

  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, input, cfg, NO_WIND, -10_000, DT);
    const next = trackOf(state);
    trackChange += wrap(next - track);
    track = next;

    const bank = bankOf(state);
    if (Math.abs(bank) > Math.abs(result.peakBank)) result.peakBank = bank;
    result.peakLoad = Math.max(result.peakLoad, state.gForce);
    result.peakAlpha = Math.max(result.peakAlpha, Math.abs(state.alpha));
    if (i * DT <= 1) {
      result.firstSecond = (Math.abs(trackChange) * 180) / Math.PI;
      result.firstSecondBank = Math.max(
        result.firstSecondBank,
        (Math.abs(bank) * 180) / Math.PI
      );
    }
  }

  result.trackChange = (trackChange * 180) / Math.PI;
  result.peakBank = (result.peakBank * 180) / Math.PI;
  result.altitudeChange = state.position.y - startAltitude;
  result.speedChange = state.velocity.length() - startSpeed;
  return result;
}

describe("A/D answers in every control law", () => {
  it("bends the flight path right in all three, and never does nothing", () => {
    // The failure this rules out is the one the player actually reported: a key
    // that appears to do nothing. Each law is allowed — required — to answer
    // differently, but none of them is allowed to be silent.
    for (const law of ["assisted", "realistic"] as const) {
      const turn = steer(law, {});
      expect(turn.trackChange).toBeGreaterThan(10);
      expect(turn.peakBank).toBeGreaterThan(30);
    }

    const direct = steer("realistic", { directLaw: true });
    expect(direct.trackChange).toBeGreaterThan(8);
    expect(direct.peakBank).toBeGreaterThan(25);
  });

  it("mirrors on A", () => {
    for (const law of ["assisted", "realistic"] as const) {
      const right = steer(law, {});
      const left = steer(law, { turn: -1 });
      expect(left.trackChange).toBeLessThan(0);
      expect(left.peakBank).toBeLessThan(0);
      expect(Math.abs(left.trackChange + right.trackChange)).toBeLessThan(
        Math.abs(right.trackChange) * 0.25
      );
    }
  });

  it("starts banking straight away rather than after a pause", () => {
    // "Press D" has to mean "turn right" within about a second, or the control
    // reads as broken however good the steady state is. Response speed and peak
    // performance are separately tuned — see `LawGains.steeringRate`.
    for (const law of ["assisted", "realistic"] as const) {
      const turn = steer(law, {});
      expect(turn.firstSecondBank).toBeGreaterThan(20);
    }
  });
});

describe("the three laws are genuinely different", () => {
  it("spends more of the aeroplane in Realistic than in Assisted", () => {
    const assisted = steer("assisted", {});
    const realistic = steer("realistic", {});

    // More turn, more bank, more g …
    expect(Math.abs(realistic.trackChange)).toBeGreaterThan(
      Math.abs(assisted.trackChange) * 1.2
    );
    expect(Math.abs(realistic.peakBank)).toBeGreaterThan(Math.abs(assisted.peakBank));
    expect(realistic.peakLoad).toBeGreaterThan(assisted.peakLoad * 1.3);
    // … and it charges for it, which is the part that makes it Realistic.
    expect(realistic.speedChange).toBeLessThan(assisted.speedChange);
  });

  it("makes Direct the least helped, not the most powerful", () => {
    // Shift is a removal of protection, not a performance bonus attached to a
    // key. If Direct out-turned the protected laws, `Shift + D` would be a
    // scripted manoeuvre in all but name.
    const realistic = steer("realistic", {});
    const direct = steer("realistic", { directLaw: true });

    expect(Math.sign(direct.trackChange)).toBe(Math.sign(realistic.trackChange));
    expect(Math.abs(direct.trackChange)).toBeLessThan(Math.abs(realistic.trackChange));
  });

  it("keeps Assisted's flight path where Realistic lets it sag", () => {
    // Assisted holds the trajectory for you; Realistic hands you the
    // consequences of the bank you asked for.
    const assisted = steer("assisted", {});
    const realistic = steer("realistic", {});
    expect(Math.abs(assisted.altitudeChange)).toBeLessThan(
      Math.abs(realistic.altitudeChange)
    );
  });

  it("lets B buy back the performance the navigation turn holds in reserve", () => {
    // Ordinary A/D is deliberately short of what the airframe can do. B is the
    // pilot saying "spend it", and the difference has to be unmistakable.
    const cruise = steer("assisted", {});
    const broken = steer("assisted", { brake: true });

    expect(Math.abs(broken.trackChange)).toBeGreaterThan(Math.abs(cruise.trackChange) * 1.5);
    expect(broken.peakLoad).toBeGreaterThan(cruise.peakLoad * 1.5);
    expect(Math.abs(broken.peakBank)).toBeGreaterThan(Math.abs(cruise.peakBank));
    // Energy is what pays for it.
    expect(broken.speedChange).toBeLessThan(cruise.speedChange);
  });
});
