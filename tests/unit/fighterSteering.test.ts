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
import { availableLoadFactor, createTurnCommand, turnDirector } from "../../src/aircraft/control/TurnDirector";
import { speedBrakeSchedule, type BreakSense } from "../../src/aircraft/control/TacticalBreak";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * Acceptance tests for the four-control scheme.
 *
 * Written against what a pilot would *describe* rather than against the numbers
 * that produce it: "hold D and the fighter turns right" is the specification,
 * and the gains are free to move underneath it. The one thing these are strict
 * about is the property the whole design rests on — that a key combination is
 * not a manoeuvre, and the same input from a different state produces a
 * different aeroplane.
 */

const spec = getAircraftById("f-22-raptor");
const airframe = airframeFor(spec);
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

const assisted: FlightConfig = {
  law: "assisted",
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: false
};

function airborne(speed: number, altitude = 5000, bank = 0): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, altitude, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.9;
  if (bank !== 0) {
    state.orientation.multiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), bank)
    );
  }
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(speed);
  return state;
}

interface FlightSample {
  peakBank: number;
  peakLoad: number;
  peakBeta: number;
  peakAlpha: number;
  peakRollRate: number;
  peakYawRate: number;
  peakRateMagnitude: number;
  headingChange: number;
  altitudeChange: number;
  speedChange: number;
  rollRevolutions: number;
}

function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  config: FlightConfig = assisted,
  dynamics = new FlightDynamics()
): FlightSample {
  const merged = { ...neutral, ...input };
  const startAltitude = state.position.y;
  const startSpeed = state.airspeed || state.velocity.length();
  const startHeading = headingOf(state);
  let heading = startHeading;
  let unwrapped = 0;
  let rollArc = 0;
  const sample: FlightSample = {
    peakBank: 0,
    peakLoad: 0,
    peakBeta: 0,
    peakAlpha: 0,
    peakRollRate: 0,
    peakYawRate: 0,
    peakRateMagnitude: 0,
    headingChange: 0,
    altitudeChange: 0,
    speedChange: 0,
    rollRevolutions: 0
  };

  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, -10_000, DT);
    const next = headingOf(state);
    unwrapped += angleDelta(heading, next);
    heading = next;
    rollArc += -state.angularVelocity.z * DT;
    const bank = bankOf(state);
    if (Math.abs(bank) > Math.abs(sample.peakBank)) sample.peakBank = bank;
    sample.peakLoad = Math.max(sample.peakLoad, state.gForce);
    sample.peakBeta = Math.max(sample.peakBeta, Math.abs(state.beta));
    sample.peakAlpha = Math.max(sample.peakAlpha, Math.abs(state.alpha));
    sample.peakRollRate = Math.max(sample.peakRollRate, Math.abs(state.angularVelocity.z));
    sample.peakYawRate = Math.max(sample.peakYawRate, Math.abs(state.angularVelocity.y));
    sample.peakRateMagnitude = Math.max(
      sample.peakRateMagnitude,
      state.angularVelocity.length()
    );
  }

  sample.headingChange = unwrapped;
  sample.altitudeChange = state.position.y - startAltitude;
  sample.speedChange = state.airspeed - startSpeed;
  sample.rollRevolutions = Math.abs(rollArc) / (Math.PI * 2);
  return sample;
}

const up = new THREE.Vector3();
const right = new THREE.Vector3();
const forward = new THREE.Vector3();

function bankOf(state: FlightState): number {
  up.set(0, 1, 0).applyQuaternion(state.orientation);
  right.set(-1, 0, 0).applyQuaternion(state.orientation);
  return Math.atan2(-right.y, up.y);
}

function headingOf(state: FlightState): number {
  forward.set(0, 0, 1).applyQuaternion(state.orientation);
  return Math.atan2(-forward.x, forward.z);
}

function angleDelta(from: number, to: number): number {
  let delta = to - from;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}

const degrees = (radians: number): number => (radians * 180) / Math.PI;

describe("A/D fighter steering", () => {
  it("turns the aircraft right on D: bank, positive g, and the nose actually comes round", () => {
    const state = airborne(240);
    const sample = fly(state, { turn: 1, throttle: 0.2 }, 8);

    // The four things a player looks for, in the order they notice them.
    expect(degrees(sample.peakBank)).toBeGreaterThan(35);
    expect(sample.peakLoad).toBeGreaterThan(1.5);
    // The complaint this control exists to fix: bank without heading change.
    //
    // The floor used to be a quarter turn in eight seconds, which A/D cleared
    // by flying a 6.6 g maximum-performance break — from the one control a
    // first-time player reaches for. That is the wrong product: this is the
    // *navigation* control, and it is now held to a navigation-grade load (see
    // `LawGains.steeringLoad`). What still has to be true is that the nose
    // genuinely comes round, unmistakably and continuously, rather than the
    // aircraft banking and flying straight ahead on its side. B is what buys
    // the performance envelope back.
    expect(degrees(sample.headingChange)).toBeGreaterThan(15);

    // Coordinated: the ball stays roughly centred rather than the nose sliding
    // out of the turn.
    expect(degrees(sample.peakBeta)).toBeLessThan(12);
    // And it settles into a turn rather than continuing to roll. A rate command
    // with no bank reference would be several revolutions in by now.
    expect(sample.rollRevolutions).toBeLessThan(0.5);
    // Altitude is reasonably held: this is a turn, not a spiral dive.
    expect(Math.abs(sample.altitudeChange)).toBeLessThan(1200);
  });

  it("is navigation, and B is what makes it combat", () => {
    // The ordering that makes the control scheme make sense.
    //
    // It has now been wrong twice, in opposite directions. First the pitch law
    // capped the level-turn compensation at 4 g, so A/D rolled to 78° of bank,
    // refused to pull the g that bank needs and *mushed* — the easy way to turn
    // was the worst way to turn. Fixing that overshot: A/D became a 6.6 g
    // maximum-performance break that out-turned every manual technique, which
    // made the navigation control the best combat control in the aircraft and
    // left nothing for the pilot's own hands to be better at.
    //
    // The ordering that is actually wanted: A/D is a firm, coordinated,
    // *navigation* turn; a committed hand-flown bank-and-pull beats it, because
    // the pilot chose to spend the aeroplane; and B beats them both, because
    // that is what B is for.
    const commanded = fly(airborne(250), { turn: 1 }, 6);
    const manual = fly(airborne(250), { roll: 1, pitch: 0.5 }, 6);
    const pedal = fly(airborne(250), { yaw: 1 }, 6);
    const broken = fly(airborne(250), { turn: 1, brake: true }, 6);

    // It is unmistakably a turn …
    expect(degrees(Math.abs(commanded.headingChange))).toBeGreaterThan(12);
    // … it comfortably beats the rudder, which is not a turn control at all …
    // Measured on nose heading here, which flatters the rudder: a skid swings
    // the fuselage a long way without taking the aircraft anywhere. Even so,
    // the control whose job is turning has to be ahead. `climbAndTurn` makes the
    // same comparison on track, where the margin is wider and more meaningful.
    expect(Math.abs(commanded.headingChange)).toBeGreaterThan(
      Math.abs(pedal.headingChange) * 1.4
    );
    // … a committed manual turn beats it …
    expect(Math.abs(manual.headingChange)).toBeGreaterThan(
      Math.abs(commanded.headingChange)
    );
    // … and the Break beats that, spending energy to do it.
    expect(Math.abs(broken.headingChange)).toBeGreaterThan(
      Math.abs(commanded.headingChange) * 1.5
    );

    // And it gets there in balance. A skid is not a turn.
    expect(commanded.peakBeta).toBeLessThan(pedal.peakBeta);
  });

  it("actually pulls the load factor the commanded bank requires", () => {
    // The specific defect: bank without g is a bank, not a turn. A level turn at
    // bank φ needs n = 1/cos φ, and the aircraft has to genuinely produce it.
    // That relation has to hold at whatever bank the director asked for, which
    // is now a navigation bank rather than a maximum-performance one.
    const sample = fly(airborne(300), { turn: 1 }, 6);
    const required = 1 / Math.cos(Math.min(1.4, Math.abs(sample.peakBank)));
    expect(sample.peakLoad).toBeGreaterThan(required * 0.8);

    // And under B, where the performance envelope is unlocked, it is a
    // genuinely hard turn.
    const broken = fly(airborne(300), { turn: 1, brake: true }, 6);
    const brokenRequired = 1 / Math.cos(Math.min(1.4, Math.abs(broken.peakBank)));
    expect(broken.peakLoad).toBeGreaterThan(brokenRequired * 0.8);
    expect(broken.peakLoad).toBeGreaterThan(5);
  });

  it("keeps a Break short of the vertical", () => {
    // At 90° of bank the lift vector is horizontal and a level turn does not
    // exist. A break that reaches it has become a descending spiral.
    const broken = fly(airborne(250), { turn: 1, brake: true }, 6);
    expect(Math.abs(degrees(broken.peakBank))).toBeLessThan(89);
    expect(Math.abs(degrees(broken.peakBank))).toBeGreaterThan(78);
  });

  it("mirrors exactly on A", () => {
    const rightTurn = fly(airborne(240), { turn: 1, throttle: 0.2 }, 8);
    const leftTurn = fly(airborne(240), { turn: -1, throttle: 0.2 }, 8);

    expect(leftTurn.peakBank).toBeLessThan(0);
    expect(leftTurn.headingChange).toBeLessThan(0);
    expect(degrees(Math.abs(leftTurn.headingChange))).toBeGreaterThan(15);
    // Symmetric to within the asymmetries the airframe genuinely has.
    expect(Math.abs(leftTurn.headingChange + rightTurn.headingChange)).toBeLessThan(
      0.25 * Math.abs(rightTurn.headingChange)
    );
  });

  it("asks for a different turn at every point in the envelope", () => {
    // The bank target is derived from the load factor the wing can make, so it
    // is a function of dynamic pressure — not a constant per stick position.
    const command = createTurnCommand();
    const base = {
      alpha: 0.05,
      beta: 0,
      bank: 0,
      pitchAttitude: 0,
      loadFactor: 1,
      onGround: false
    };

    // Just above the stall — 1.5× Vs, where the wing has barely more than 2 g
    // in it and there is genuinely no hard turn available.
    const slow = turnDirector(
      1,
      { ...base, airspeed: 60, dynamicPressure: 0.5 * 1.0 * 60 * 60 },
      airframe,
      0.12,
      8.5,
      { ...command }
    );
    const mid = turnDirector(
      1,
      { ...base, airspeed: 140, dynamicPressure: 0.5 * 1.0 * 140 * 140 },
      airframe,
      0.12,
      8.5,
      { ...command }
    );
    const fast = turnDirector(
      1,
      { ...base, airspeed: 400, dynamicPressure: 0.5 * 1.0 * 400 * 400 },
      airframe,
      0.12,
      8.5,
      { ...command }
    );

    expect(Math.abs(slow.bankTarget)).toBeLessThan(Math.abs(mid.bankTarget));
    expect(Math.abs(mid.bankTarget)).toBeLessThanOrEqual(Math.abs(fast.bankTarget));
    // At the top of the envelope the structural limit binds, not the wing.
    expect(degrees(fast.bankTarget)).toBeGreaterThan(70);
    // At the bottom the aircraft simply cannot turn hard, and does not pretend to.
    expect(degrees(slow.bankTarget)).toBeLessThan(60);
  });

  it("stands down at high alpha instead of commanding a bank the wing cannot support", () => {
    const command = createTurnCommand();
    const sense = {
      airspeed: 160,
      dynamicPressure: 0.5 * 1.0 * 160 * 160,
      beta: 0,
      bank: 0,
      pitchAttitude: 0,
      loadFactor: 1,
      onGround: false
    };

    const attached = turnDirector(1, { ...sense, alpha: 0.06 }, airframe, 0.12, 8.5, { ...command });
    const departed = turnDirector(
      1,
      { ...sense, alpha: airframe.stallAlpha * 1.3 },
      airframe,
      0.12,
      8.5,
      { ...command }
    );

    expect(attached.intensity).toBeGreaterThan(0.8);
    expect(departed.intensity).toBeLessThan(0.05);
    expect(Math.abs(departed.bankTarget)).toBeLessThan(0.05);
  });

  it("does nothing at all on the ground", () => {
    const command = turnDirector(
      1,
      {
        airspeed: 40,
        dynamicPressure: 1000,
        alpha: 0,
        beta: 0,
        bank: 0,
        pitchAttitude: 0,
        loadFactor: 1,
        onGround: true
      },
      airframe,
      0.12,
      8.5,
      createTurnCommand()
    );
    expect(command.intensity).toBe(0);
    expect(command.bankTarget).toBe(0);
  });
});

describe("Q/E rudder", () => {
  it("yaws and slips, and never quietly becomes a coordinated turn", () => {
    const pedal = fly(airborne(220), { yaw: 1, throttle: 0.2 }, 6);
    const commanded = fly(airborne(220), { turn: 1, throttle: 0.2 }, 6);

    // The rudder does what a rudder does.
    expect(pedal.peakYawRate).toBeGreaterThan(0.05);
    expect(degrees(pedal.peakBeta)).toBeGreaterThan(2);

    // The distinction that matters is *not* "does the heading change" — a
    // sustained bootful of rudder yaws the aeroplane and the dihedral effect
    // rolls it, so of course the heading moves. That is the rudder working, not
    // a hidden turn command.
    //
    // What separates the two controls is coordination. A commanded turn holds
    // the ball centred and banks the aircraft; a rudder input does the opposite
    // — it deliberately puts the aircraft out of balance and produces very
    // little bank of its own.
    expect(pedal.peakBeta).toBeGreaterThan(commanded.peakBeta * 2);
    expect(Math.abs(pedal.peakBank)).toBeLessThan(Math.abs(commanded.peakBank) * 0.6);
    expect(Math.abs(commanded.peakBank)).toBeGreaterThan(0.55);
  });

  it("keeps left and right rudder opposite and independent of A/D", () => {
    const rightPedal = fly(airborne(220), { yaw: 1, throttle: 0.2 }, 3);
    const leftPedal = fly(airborne(220), { yaw: -1, throttle: 0.2 }, 3);
    expect(Math.sign(rightPedal.headingChange)).toBe(1);
    expect(Math.sign(leftPedal.headingChange)).toBe(-1);
  });

  it("composes with the arrows rather than replacing them", () => {
    // Right + Up + E: roll, pull and right rudder, all live at once.
    const combined = fly(
      airborne(260),
      { roll: 1, pitch: 0.6, yaw: 1, throttle: 0.4 },
      3
    );
    expect(combined.peakRollRate).toBeGreaterThan(0.4);
    expect(combined.peakLoad).toBeGreaterThan(1.5);
    expect(degrees(combined.peakBeta)).toBeGreaterThan(1);
  });
});

describe("B — Tactical Break", () => {
  it("repositions the nose faster and costs more energy than an ordinary turn", () => {
    const plain = fly(airborne(300), { turn: 1, throttle: 0.5 }, 6);
    const broken = fly(airborne(300), { turn: 1, brake: true, throttle: 0.5 }, 6);

    expect(Math.abs(broken.headingChange)).toBeGreaterThan(Math.abs(plain.headingChange));
    expect(broken.peakLoad).toBeGreaterThan(plain.peakLoad);
    // A break spends energy: either speed or height, and normally both.
    const plainCost = -plain.speedChange - plain.altitudeChange * 0.02;
    const brokenCost = -broken.speedChange - broken.altitudeChange * 0.02;
    expect(brokenCost).toBeGreaterThan(plainCost);
  });

  it("retracts the boards at low energy instead of holding them out", () => {
    const sense = (speed: number): BreakSense => ({
      airspeed: speed,
      dynamicPressure: 0.5 * 1.0 * speed * speed,
      alpha: 0.08,
      beta: 0,
      bank: 0.9,
      pitchAttitude: 0,
      loadFactor: 4,
      onGround: false,
      verticalSpeed: 0,
      altitudeAGL: 6000,
      mach: speed / 330
    });
    const demand = { held: true, turn: 1, pitch: 0, roll: 0, yaw: 0 };

    // The corner for this airframe — where the wing can just make the g limit —
    // sits near 140 m/s, and the schedule is written against that rather than
    // against a speed picked by hand.
    const fast = speedBrakeSchedule(demand, sense(420), airframe, 8.5, 1);
    const corner = speedBrakeSchedule(demand, sense(150), airframe, 8.5, 1);
    const slow = speedBrakeSchedule(demand, sense(105), airframe, 8.5, 1);

    expect(fast.speedBrake).toBeGreaterThan(0.6);
    expect(corner.speedBrake).toBeLessThan(fast.speedBrake);
    // The requirement that matters: it does not remain deployed at the bottom.
    expect(slow.speedBrake).toBeLessThan(0.1);
  });

  it("stops scheduling and gives the pilot the boards under Direct Law", () => {
    const sense: BreakSense = {
      airspeed: 120,
      dynamicPressure: 0.5 * 1.0 * 120 * 120,
      alpha: 0.5,
      beta: 0,
      bank: 0,
      pitchAttitude: 0.5,
      loadFactor: 1,
      onGround: false,
      verticalSpeed: 0,
      altitudeAGL: 9000,
      mach: 0.36
    };
    const demand = { held: true, turn: 0, pitch: 1, roll: 0, yaw: 0 };

    // Managed, this is exactly the state the schedule protects: slow, deep
    // alpha, nothing to spare.
    expect(speedBrakeSchedule(demand, sense, airframe, 8.5, 1).speedBrake).toBeLessThan(0.1);
    // Shift + B is a manual dump and the consequences are the pilot's.
    expect(speedBrakeSchedule(demand, sense, airframe, 8.5, 0).speedBrake).toBe(1);
  });

  it("actually slows the aircraft down whatever the throttle is doing", () => {
    // The defect a player hits within a minute of finding the key: the boards
    // are worth about 207 kN of drag and reheat is worth 302 kN, so B deployed
    // fully used to leave the aircraft *accelerating*. Reheat latches on a
    // single press, so one tap on the runway meant the speed brake did nothing
    // visible for the rest of the flight.
    const decelerated = (input: Partial<FlightInput>): number => {
      const state = airborne(280, 3000);
      state.throttle = 0.6;
      return fly(state, { brake: true, ...input }, 12).speedChange;
    };

    const idle = decelerated({ throttle: -1 });
    const military = decelerated({ throttle: 1 });
    const reheat = decelerated({ throttle: 1, afterburner: true });

    // All three genuinely slow down, and none of them accelerates.
    expect(idle).toBeLessThan(-60);
    expect(military).toBeLessThan(-40);
    expect(reheat).toBeLessThan(-40);

    // Holding full power costs something, but it can no longer defeat the
    // brake outright — the energy manager closes the throttle with the boards.
    expect(reheat).toBeLessThan(idle * 0.4);
  });

  it("gives the engine straight back when the boards come in", () => {
    // The throttle ceiling is tied to the *scheduled* brake, so as soon as the
    // schedule decides the aircraft is down to useful manoeuvring energy the
    // power is the pilot's again. Getting this wrong would leave a break turn
    // stuck at idle exactly when it needs thrust to sustain.
    const slow = airborne(120, 6000);
    slow.throttle = 1;
    const sample = fly(slow, { turn: 1, brake: true, throttle: 1, afterburner: true }, 8);
    // It did not simply keep bleeding to a standstill.
    expect(sample.speedChange).toBeGreaterThan(-45);
  });

  it("schedules the boards when the pilot is on the rudder, without calling it a break", () => {
    // `B + E` at low speed used to hold full boards while the pilot was trying
    // to point the nose in yaw — dumping exactly the energy that high-alpha
    // control depends on — because the schedule only looked at turn, pitch and
    // roll. `B + D` in the same state correctly retracted to almost nothing.
    const slow: BreakSense = {
      airspeed: 120,
      dynamicPressure: 0.5 * 1.0 * 120 * 120,
      alpha: 0.12,
      beta: 0.2,
      bank: 0,
      pitchAttitude: 0,
      loadFactor: 1,
      onGround: false,
      verticalSpeed: 0,
      altitudeAGL: 8000,
      mach: 0.36
    };

    const onPedals = speedBrakeSchedule(
      { held: true, turn: 0, pitch: 0, roll: 0, yaw: 1 },
      slow,
      airframe,
      8.5,
      1
    );
    // Managed, and therefore retracted — there is no surplus at 120 m/s.
    expect(onPedals.speedBrake).toBeLessThan(0.3);

    // B on its own is still a plain speed-brake request: the pilot asked for
    // the boards and nothing is competing for the energy.
    const idle = speedBrakeSchedule(
      { held: true, turn: 0, pitch: 0, roll: 0, yaw: 0 },
      slow,
      airframe,
      8.5,
      1
    );
    expect(idle.speedBrake).toBe(1);
  });

  it("treats B alone as a plain speed-brake request rather than a break", () => {
    const sense: BreakSense = {
      airspeed: 380,
      dynamicPressure: 0.5 * 1.0 * 380 * 380,
      alpha: 0.05,
      beta: 0,
      bank: 0,
      pitchAttitude: 0,
      loadFactor: 1,
      onGround: false,
      verticalSpeed: 0,
      altitudeAGL: 9000,
      mach: 1.1
    };
    const idle = speedBrakeSchedule(
      { held: true, turn: 0, pitch: 0, roll: 0, yaw: 0 },
      sense,
      airframe,
      8.5,
      1
    );
    expect(idle.speedBrake).toBe(1);
  });

  it("produces a different break from different energy states", () => {
    const high = fly(airborne(420, 8000), { turn: 1, brake: true }, 6);
    const mid = fly(airborne(260, 8000), { turn: 1, brake: true }, 6);
    const low = fly(airborne(130, 8000), { turn: 1, brake: true }, 6);

    // Load falls with energy, because load factor is lift and lift is q̄.
    expect(high.peakLoad).toBeGreaterThan(low.peakLoad);
    expect(mid.peakLoad).toBeGreaterThan(low.peakLoad);

    // And the wing is worked correspondingly harder at the bottom: the same two
    // keys are a comfortable slice at 420 m/s and a scrape along the edge of the
    // stall at 130.
    expect(low.peakAlpha).toBeGreaterThan(high.peakAlpha);
    expect(mid.peakAlpha).toBeGreaterThan(high.peakAlpha);

    // Note what is deliberately *not* asserted: that the fast break changes
    // heading fastest. It does not, and it should not — turn rate is
    // `g·√(n²−1)/V`, so past the corner speed more energy buys a larger radius,
    // not a faster turn. The high-energy break spends its surplus instead,
    // which is exactly what the energy manager is for.
    expect(-high.speedChange).toBeGreaterThan(-low.speedChange);
  });
});

describe("the load factor a turn can use is a property of the state", () => {
  it("rises with the square of speed, and is barely above 1 g near the stall", () => {
    const slow = availableLoadFactor(0.5 * 1.0 * 50 * 50, airframe);
    const fast = availableLoadFactor(0.5 * 1.0 * 350 * 350, airframe);
    // n ∝ V², so a sevenfold speed increase is a fortyfold increase in g.
    expect(fast / slow).toBeGreaterThan(40);
    expect(slow).toBeLessThan(2);
  });
});

describe("the same input from different states is a different manoeuvre", () => {
  /**
   * The strongest regression test in the suite.
   *
   * `Shift + ↑ + E` is Direct Law, pitch up and right rudder. It is not a spin,
   * a Cobra or a post-stall reversal, and nothing anywhere in the control path
   * is allowed to decide that it is. The proof is that running the identical
   * input from four different initial conditions produces four different
   * trajectories.
   */
  const shiftUpRight: Partial<FlightInput> = { pitch: 1, yaw: 1, directLaw: true };

  it("produces materially different trajectories from four different states", () => {
    const fastLowAlpha = fly(airborne(400, 9000), shiftUpRight, 5);

    const slowHighAlpha = (() => {
      const state = airborne(120, 9000);
      // Arrive at the high-alpha state by flying there, not by writing alpha.
      const dynamics = new FlightDynamics();
      fly(state, { pitch: 1, directLaw: true, throttle: -1 }, 1.5, assisted, dynamics);
      return fly(state, shiftUpRight, 5, assisted, dynamics);
    })();

    const alreadyRotatingLeft = (() => {
      const state = airborne(200, 9000);
      state.angularVelocity.set(0, -1.1, 0);
      return fly(state, shiftUpRight, 5);
    })();

    const inverted = (() => {
      const state = airborne(300, 9000, Math.PI);
      return fly(state, shiftUpRight, 5);
    })();

    const results = [fastLowAlpha, slowHighAlpha, alreadyRotatingLeft, inverted];

    // Every pair differs somewhere that matters. "Differs" is deliberately
    // measured across several channels: a preprogrammed stunt would land on the
    // same peak alpha, the same rate magnitude and the same heading change
    // regardless of where it started.
    for (let i = 0; i < results.length; i += 1) {
      for (let j = i + 1; j < results.length; j += 1) {
        const a = results[i];
        const b = results[j];
        const differs =
          Math.abs(a.peakAlpha - b.peakAlpha) > 0.08
          || Math.abs(a.peakRateMagnitude - b.peakRateMagnitude) > 0.25
          || Math.abs(a.headingChange - b.headingChange) > 0.35
          || Math.abs(a.altitudeChange - b.altitudeChange) > 150;
        expect(differs, `states ${i} and ${j} produced the same manoeuvre`).toBe(true);
      }
    }
  });

  it("lets existing rotation change what right rudder does", () => {
    // Right rudder is right rudder. Whether it reinforces a rotation, arrests
    // one or starts one depends entirely on the angular momentum the aircraft
    // already has — which is the difference between a physical departure and a
    // key that means "spin right".
    const withRotation = (() => {
      const state = airborne(150, 9000);
      state.angularVelocity.set(0, 1.4, 0);
      return fly(state, shiftUpRight, 4);
    })();
    const againstRotation = (() => {
      const state = airborne(150, 9000);
      state.angularVelocity.set(0, -1.4, 0);
      return fly(state, shiftUpRight, 4);
    })();
    expect(Math.abs(withRotation.headingChange - againstRotation.headingChange))
      .toBeGreaterThan(0.5);
  });
});
