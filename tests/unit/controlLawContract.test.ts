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
 * What each law promises, stated as things that can fail.
 *
 * The three laws are not three aircraft. They are three amounts of help flying
 * one aircraft:
 *
 * ```
 *   Assisted    "I want to go there."
 *   Realistic   "I fly the aeroplane."
 *   Direct      "Let me outside the protected envelope."
 * ```
 *
 * So the properties worth pinning down are the ones that would break that idea:
 * that Shift changes the *law* and never the meaning of a key, that no
 * combination of keys selects a named manoeuvre, that the same input from
 * different states produces different flying, and that the pilot's throttle
 * lever belongs to the pilot.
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

function airborne(speed = 240, altitude = 6_000): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.85;
  state.pilotThrottle = 0.85;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

const forward = new THREE.Vector3();
const up = new THREE.Vector3();
const right = new THREE.Vector3();

function headingOf(state: FlightState): number {
  forward.set(0, 0, 1).applyQuaternion(state.orientation);
  return Math.atan2(-forward.x, forward.z);
}

function trackOf(state: FlightState): number {
  return Math.atan2(-state.velocity.x, state.velocity.z);
}

function bankOf(state: FlightState): number {
  up.set(0, 1, 0).applyQuaternion(state.orientation);
  right.set(-1, 0, 0).applyQuaternion(state.orientation);
  return Math.atan2(-right.y, up.y);
}

function wrap(delta: number): number {
  let value = delta;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

interface Result {
  state: FlightState;
  headingChange: number;
  trackChange: number;
  peakBank: number;
  peakLoad: number;
  peakAlpha: number;
  peakBeta: number;
  peakYawRate: number;
  altitudeChange: number;
  speedChange: number;
}

function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  law: FlightConfig["law"] = "assisted",
  dynamics = new FlightDynamics()
): Result {
  const merged = { ...neutral, ...input };
  const cfg = config(law);
  const startAltitude = state.position.y;
  const startSpeed = state.velocity.length();
  let heading = headingOf(state);
  let track = trackOf(state);
  let headingChange = 0;
  let trackChange = 0;
  const result: Result = {
    state,
    headingChange: 0,
    trackChange: 0,
    peakBank: 0,
    peakLoad: 0,
    peakAlpha: 0,
    peakBeta: 0,
    peakYawRate: 0,
    altitudeChange: 0,
    speedChange: 0
  };

  for (let i = 0; i < Math.round(seconds / DT); i += 1) {
    dynamics.update(state, spec, merged, cfg, NO_WIND, -10_000, DT);
    const nextHeading = headingOf(state);
    headingChange += wrap(nextHeading - heading);
    heading = nextHeading;
    const nextTrack = trackOf(state);
    trackChange += wrap(nextTrack - track);
    track = nextTrack;

    const bank = bankOf(state);
    if (Math.abs(bank) > Math.abs(result.peakBank)) result.peakBank = bank;
    result.peakLoad = Math.max(result.peakLoad, state.gForce);
    result.peakAlpha = Math.max(result.peakAlpha, Math.abs(state.alpha));
    result.peakBeta = Math.max(result.peakBeta, Math.abs(state.beta));
    result.peakYawRate = Math.max(result.peakYawRate, Math.abs(state.angularVelocity.y));
  }

  result.headingChange = headingChange;
  result.trackChange = trackChange;
  result.altitudeChange = state.position.y - startAltitude;
  result.speedChange = state.velocity.length() - startSpeed;
  return result;
}

const degrees = (radians: number): number => (radians * 180) / Math.PI;

describe("Realistic: the pilot flies the aeroplane", () => {
  it("turns on a manual bank and pull, with no steering director involved", () => {
    // The defining Realistic manoeuvre, flown the way a pilot flies it: roll
    // *into* the bank, release the roll axis, then hold the pull.
    //
    // Holding full aileron for the whole manoeuvre would not be a turn at all —
    // Realistic limits roll rate rather than bank angle, so a held stick rolls
    // the aircraft continuously and the nose goes nowhere. That is correct, and
    // it is exactly the lesson the flight school's `manual-turn` teaches: bank
    // sets the direction of the turn, the pull sets its rate, and they are two
    // separate actions.
    const state = airborne(260);
    const dynamics = new FlightDynamics();
    const rollIn = fly(state, { roll: 1, pitch: 0.2 }, 0.7, "realistic", dynamics);
    const pull = fly(state, { pitch: 0.55 }, 5, "realistic", dynamics);

    expect(degrees(Math.abs(rollIn.peakBank))).toBeGreaterThan(40);
    expect(pull.peakLoad).toBeGreaterThan(2.5);
    // The nose comes round, and so does the flight path — with `turn` never
    // touched, so nothing but the pilot's own axes produced this.
    expect(Math.abs(degrees(pull.headingChange))).toBeGreaterThan(25);
    expect(Math.abs(degrees(pull.trackChange))).toBeGreaterThan(20);
  });

  it("punishes an insufficient pull with altitude, which Assisted would have held", () => {
    // Bank without enough pull is a descending turn. That consequence is the
    // whole reason Realistic exists — the law no longer flies it for you.
    const lazy = fly(airborne(260), { roll: 1, pitch: 0.05 }, 6, "realistic");
    const committed = fly(airborne(260), { roll: 1, pitch: 0.55 }, 6, "realistic");

    expect(lazy.altitudeChange).toBeLessThan(committed.altitudeChange);
    expect(lazy.altitudeChange).toBeLessThan(-100);
  });

  it("charges for an over-aggressive pull in speed and alpha", () => {
    const gentle = fly(airborne(260), { roll: 0.8, pitch: 0.3 }, 6, "realistic");
    const hard = fly(airborne(260), { roll: 0.8, pitch: 1 }, 6, "realistic");

    expect(hard.peakAlpha).toBeGreaterThan(gentle.peakAlpha);
    expect(hard.speedChange).toBeLessThan(gentle.speedChange);
  });

  it("keeps A/D available as a keyboard convenience, with more consequence", () => {
    // Binary keys are a poor stand-in for an analogue stick, so steering stays
    // reachable in Realistic — but with less of the law's help holding the
    // flight path level.
    const assisted = fly(airborne(240), { turn: 1 }, 8, "assisted");
    const realistic = fly(airborne(240), { turn: 1 }, 8, "realistic");

    expect(Math.abs(degrees(realistic.trackChange))).toBeGreaterThan(5);
    // Realistic is willing to spend more of the aeroplane on the same key.
    expect(Math.abs(realistic.peakBank)).toBeGreaterThanOrEqual(
      Math.abs(assisted.peakBank) * 0.9
    );
  });
});

describe("Q/E stay a rudder, in every law", () => {
  it("yaws and slips without becoming a coordinated turn", () => {
    for (const law of ["assisted", "realistic"] as const) {
      const pedal = fly(airborne(240), { yaw: 1 }, 5, law);
      // It yaws …
      expect(pedal.peakYawRate).toBeGreaterThan(0.03);
      // … it slips, which a commanded turn does not …
      expect(degrees(pedal.peakBeta)).toBeGreaterThan(2);
      // … and it does not quietly roll the aircraft into a bank the way the
      // steering director would.
      expect(Math.abs(degrees(pedal.peakBank))).toBeLessThan(30);
    }
  });

  it("composes with the other axes rather than replacing them", () => {
    // `→ + ↑ + E` is roll, pull and right rudder at once. None of the three is
    // allowed to swallow another.
    const combined = fly(airborne(250), { roll: 1, pitch: 0.5, yaw: 1 }, 4, "realistic");
    expect(Math.abs(degrees(combined.peakBank))).toBeGreaterThan(30);
    expect(combined.peakLoad).toBeGreaterThan(1.8);
    expect(degrees(combined.peakBeta)).toBeGreaterThan(1);
  });
});

describe("Direct: same controls, less protection", () => {
  it("fades the steering assistance out continuously rather than at a threshold", () => {
    // Sampled across the whole blend. A discontinuity would show up as one step
    // being wildly out of line with its neighbours — which is exactly what the
    // old `directAuthority < 0.5` switch produced, mid-manoeuvre, for no reason
    // the pilot could perceive.
    const banks: number[] = [];
    for (let held = 0; held <= 1.0001; held += 0.125) {
      // `directLaw` is a held demand and the law crossfades over ~0.15 s, so
      // holding it for a proportional slice of a fixed window samples the blend.
      const state = airborne(300);
      const dynamics = new FlightDynamics();
      const seconds = 3;
      const directSeconds = seconds * held;
      let elapsed = 0;
      for (let i = 0; i < Math.round(seconds / DT); i += 1) {
        dynamics.update(
          state,
          spec,
          { ...neutral, turn: 1, directLaw: elapsed < directSeconds },
          config("assisted"),
          NO_WIND,
          -10_000,
          DT
        );
        elapsed += DT;
      }
      banks.push(Math.abs(bankOf(state)));
    }

    // No neighbouring pair may jump by more than a large fraction of the total
    // spread. A cliff would blow straight through this; a smooth fade cannot.
    const spread = Math.max(...banks) - Math.min(...banks);
    for (let i = 1; i < banks.length; i += 1) {
      expect(Math.abs(banks[i] - banks[i - 1])).toBeLessThan(Math.max(0.25, spread * 0.75));
    }
  });

  it("hands the aircraft to the pilot's own axes as authority rises", () => {
    // Under Direct the steering director stands down. A/D survives as an
    // accessibility channel — see `FlyByWire.directSteering` — but it is
    // deliberately the weakest way to turn in the whole aircraft, and a pilot
    // flying the manoeuvre themselves must comfortably beat it.
    //
    // Flown the way a pilot actually flies it: roll *into* the bank, release
    // the roll axis, then hold the pull. Holding full aileron for the whole
    // manoeuvre is not a turn at all — Direct limits nothing, so a held stick
    // rolls the aircraft continuously and the nose goes nowhere.
    const steered = fly(airborne(280), { turn: 1, directLaw: true }, 5, "realistic");

    const state = airborne(280);
    const dynamics = new FlightDynamics();
    fly(state, { roll: 1, pitch: 0.2, directLaw: true }, 0.8, "realistic", dynamics);
    const flown = fly(state, { pitch: 0.6, directLaw: true }, 4.2, "realistic", dynamics);

    expect(Math.abs(flown.peakBank)).toBeGreaterThan(Math.abs(steered.peakBank));
    expect(Math.abs(degrees(flown.trackChange))).toBeGreaterThan(
      Math.abs(degrees(steered.trackChange))
    );
  });

  it("keeps A/D alive rather than letting it go dead", () => {
    // The failure mode this rules out is a key that works in two laws and
    // silently stops existing in the third. `turn * (1 - directBlend)` is
    // exactly zero at full Direct, and a control that does nothing at all is a
    // worse answer than one that does something less helpful.
    const direct = fly(airborne(280), { turn: 1, directLaw: true }, 5, "realistic");
    const still = fly(airborne(280), {  }, 5, "realistic");

    expect(Math.abs(degrees(direct.trackChange))).toBeGreaterThan(8);
    expect(Math.abs(degrees(direct.peakBank))).toBeGreaterThan(25);
    expect(Math.abs(direct.trackChange)).toBeGreaterThan(
      Math.abs(still.trackChange) * 4
    );
  });

  it("allows an alpha excursion the protected law refuses", () => {
    const protectedPull = fly(airborne(150), { pitch: 1 }, 4, "assisted");
    const directPull = fly(airborne(150), { pitch: 1, directLaw: true }, 4, "realistic");

    expect(directPull.peakAlpha).toBeGreaterThan(protectedPull.peakAlpha);
  });

  it("returns to normal law without snapping the aircraft anywhere", () => {
    const state = airborne(260);
    const dynamics = new FlightDynamics();

    fly(state, { roll: 1, pitch: 0.7, directLaw: true }, 3, "realistic", dynamics);
    const releaseHeading = headingOf(state);
    const releaseBank = bankOf(state);
    const releaseAltitude = state.position.y;
    // The aircraft is rotating hard at the moment Shift is released, so "no
    // snap" cannot mean "nothing changes" — it means the aircraft carries on
    // doing what it was already doing. The expected one-frame change is
    // therefore the rate it currently has, and the test is that reality stays
    // close to that rather than jumping to some reset attitude.
    const rollRate = state.angularVelocity.z;
    const expectedBankStep = rollRate * DT;

    dynamics.update(state, spec, neutral, config("realistic"), NO_WIND, -10_000, DT);

    const bankStep = bankOf(state) - releaseBank;
    // The tolerance covers one frame of roll *acceleration*, which is real: the
    // aircraft is decelerating out of a hard roll and the rate is not constant
    // across the step. It is an order of magnitude below anything that could be
    // called a snap — a reset to level from this attitude would be over a
    // radian, and returning to a stored heading larger still.
    expect(Math.abs(bankStep - expectedBankStep)).toBeLessThan(0.03);
    // Heading and altitude are continuous too: no attitude reset, no heading
    // reset, no hidden recovery teleport.
    expect(Math.abs(wrap(headingOf(state) - releaseHeading))).toBeLessThan(0.05);
    expect(Math.abs(state.position.y - releaseAltitude)).toBeLessThan(20);
  });
});

describe("no key combination is a manoeuvre", () => {
  it("makes Shift + D nothing more than D with the protections faded", () => {
    // The property the whole design rests on. If `Shift + D` selected a named
    // manoeuvre it would produce the *same* result from any starting state, and
    // a wildly different one from plain D at the same state.
    const plain = fly(airborne(300), { turn: 1 }, 4, "realistic");
    const shifted = fly(airborne(300), { turn: 1, directLaw: true }, 4, "realistic");

    // Same direction, same kind of thing — one is simply less assisted.
    expect(Math.sign(shifted.trackChange)).toBe(Math.sign(plain.trackChange));
    // And it is not some third, larger, scripted behaviour: with the director
    // faded out, Shift + D achieves *less*, not more.
    expect(Math.abs(shifted.trackChange)).toBeLessThanOrEqual(Math.abs(plain.trackChange) * 1.2);
  });

  it("produces a different aeroplane from the same keys at a different state", () => {
    // A scripted manoeuvre would look the same from anywhere. Physics does not.
    const fast = fly(airborne(420), { turn: 1, brake: true }, 5);
    const slow = fly(airborne(120), { turn: 1, brake: true }, 5);
    const inverted = (() => {
      const state = airborne(300);
      state.orientation.multiply(
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI)
      );
      state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(300);
      return fly(state, { turn: 1, brake: true }, 5);
    })();

    expect(fast.peakLoad).toBeGreaterThan(slow.peakLoad * 1.5);
    expect(Math.abs(fast.trackChange)).not.toBeCloseTo(Math.abs(slow.trackChange), 1);
    expect(Math.abs(inverted.trackChange)).not.toBeCloseTo(Math.abs(fast.trackChange), 1);
  });
});

describe("the throttle lever belongs to the pilot", () => {
  it("gives the power back when the Break is released, without touching W", () => {
    // The exact reported sequence: select high power, take the hand off the
    // throttle keys, hold B through a break, release B — and find the aircraft
    // still at the setting that was chosen, with no further input.
    const state = airborne(420);
    const dynamics = new FlightDynamics();

    // 1. Pilot firewalls the throttle.
    fly(state, { throttle: 1 }, 3, "assisted", dynamics);
    expect(state.pilotThrottle).toBeGreaterThan(0.95);
    const selected = state.pilotThrottle;

    // 2. Hands off the throttle keys, holds B with a turn — a real break.
    fly(state, { turn: 1, brake: true }, 4, "assisted", dynamics);

    // 3. The energy manager has taken power away …
    expect(state.throttle).toBeLessThan(selected - 0.15);
    // … but the lever has not moved. This is the whole fix: the limiter is a
    // ceiling over the pilot's selection, not a command that overwrites it.
    expect(state.pilotThrottle).toBeCloseTo(selected, 5);

    // 4. Release B, still with no throttle input at all.
    fly(state, {}, 3, "assisted", dynamics);

    // 5. The engine returns to what was selected, unprompted.
    expect(state.pilotThrottle).toBeCloseTo(selected, 5);
    expect(state.throttle).toBeGreaterThan(selected - 0.05);
  });

  it("never lets the ceiling raise power, only lower it", () => {
    const state = airborne(300);
    const dynamics = new FlightDynamics();
    // Lever at idle, and a break asking for drag. The effective throttle must
    // follow the lever down, not the ceiling up.
    state.pilotThrottle = 0;
    state.throttle = 0;
    fly(state, { turn: 1, brake: true }, 3, "assisted", dynamics);

    expect(state.throttle).toBeLessThanOrEqual(0.001);
  });
});
