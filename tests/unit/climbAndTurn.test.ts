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

const config: FlightConfig = {
  law: "assisted",
  envelopeProtection: true,
  infiniteFuel: true,
  crashesEnabled: false
};

function cruising(): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, 2000, 0), 0);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.8;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(250);
  return state;
}

function fly(
  state: FlightState,
  input: Partial<FlightInput>,
  seconds: number,
  dynamics: FlightDynamics
): void {
  const merged = { ...neutral, ...input };
  for (let i = 0; i < Math.round(seconds / DT); i += 1) {
    dynamics.update(state, spec, merged, config, NO_WIND, 0, DT);
  }
}

describe("climbing", () => {
  it("climbs while back stick is held", () => {
    const state = cruising();
    const start = state.position.y;
    fly(state, { pitch: 0.6, throttle: 1 }, 8, new FlightDynamics());
    expect(state.position.y).toBeGreaterThan(start + 500);
  });

  it("holds the new altitude after the stick is released", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    fly(state, { pitch: 0.6, throttle: 1 }, 8, dynamics);
    const afterClimb = state.position.y;

    // Releasing the stick should level off and *hold*, not sink back down.
    fly(state, { throttle: 1 }, 20, dynamics);
    expect(state.position.y).toBeGreaterThan(afterClimb - 250);
  });

  it("holds a steady climb hands-off with nose-up trim", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    const start = state.position.y;

    // Trim is the answer to "I want to keep climbing without holding the stick".
    fly(state, { pitchTrim: 1, throttle: 1 }, 20, dynamics);
    expect(state.position.y).toBeGreaterThan(start + 800);
  });
});

describe("rudder", () => {
  /**
   * The rudder slips the aircraft; A/D turns it.
   *
   * This test used to assert the opposite — that a held rudder "should sweep the
   * nose a long way round" — and that was right when Q/E and A/D were the same
   * control and the rudder was the only lateral axis besides roll. It is wrong
   * now, and it was wrong in a way a player could feel: full pedal settled into a
   * 20° skid that swung the nose faster than a properly banked turn did, so the
   * fastest way round the sky was to fly the aeroplane sideways.
   *
   * A rudder is a rudder. It yaws, it slips, and the heading drifts as a
   * consequence of the slip rather than as a commanded turn.
   */
  function sweep(
    input: Partial<FlightInput>,
    seconds: number
  ): { swept: number; tracked: number; beta: number } {
    const state = cruising();
    const dynamics = new FlightDynamics();
    const headingOf = (): number => {
      const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(state.orientation);
      return Math.atan2(-forward.x, forward.z);
    };
    // Where the aircraft is actually *going*, which is a different question and
    // the one that decides whether a control turns the aeroplane. Nose heading
    // alone cannot answer it: a bootful of rudder swings the nose a long way
    // while the aircraft carries on down its original track, sideways.
    const trackOf = (): number => Math.atan2(-state.velocity.x, state.velocity.z);

    let previous = headingOf();
    let previousTrack = trackOf();
    let totalSwept = 0;
    let totalTracked = 0;
    let peakBeta = 0;
    const wrap = (value: number): number => {
      let delta = value;
      if (delta > Math.PI) delta -= Math.PI * 2;
      if (delta < -Math.PI) delta += Math.PI * 2;
      return delta;
    };
    for (let i = 0; i < Math.round(60 * seconds); i += 1) {
      dynamics.update(state, spec, { ...neutral, ...input }, config, NO_WIND, 0, DT);
      const now = headingOf();
      totalSwept += wrap(now - previous);
      previous = now;
      const nowTrack = trackOf();
      totalTracked += wrap(nowTrack - previousTrack);
      previousTrack = nowTrack;
      peakBeta = Math.max(peakBeta, Math.abs(state.beta));
    }
    return {
      swept: (totalSwept * 180) / Math.PI,
      tracked: (totalTracked * 180) / Math.PI,
      beta: (peakBeta * 180) / Math.PI
    };
  }

  it("yaws and slips rather than commanding a turn", () => {
    const pedal = sweep({ yaw: 1, throttle: 1 }, 6);
    // It does something, and what it does is put the aircraft out of balance.
    expect(Math.abs(pedal.swept)).toBeGreaterThan(5);
    expect(pedal.beta).toBeGreaterThan(3);
  });

  it("never out-turns the control whose job is turning", () => {
    const pedal = sweep({ yaw: 1, throttle: 1 }, 6);
    const commanded = sweep({ turn: 1, throttle: 1 }, 6);

    // The whole point of splitting A/D from Q/E: the turn command has to be the
    // better way to *go somewhere*, or the player learns to skid everywhere.
    //
    // Judged on track, not on nose heading. Full pedal at speed swings the nose
    // a long way round — that is what a skid is — while the aircraft keeps
    // flying very nearly where it was already pointed. Comparing fuselage
    // headings therefore scores the rudder for the one thing it is not doing,
    // and would quietly demand that A/D be made a maximum-performance break in
    // order to beat it.
    expect(Math.abs(commanded.tracked)).toBeGreaterThan(Math.abs(pedal.tracked) * 1.3);
    // And it does it in balance, which the rudder deliberately does not.
    expect(commanded.beta).toBeLessThan(pedal.beta);
  });

  it("returns the yaw-induced bank to level without an altitude jump after D is released", () => {
    const state = cruising();
    const dynamics = new FlightDynamics();
    fly(state, { yaw: 1, throttle: 1 }, 2.5, dynamics);
    const releaseAltitude = state.position.y;

    fly(state, { throttle: 1 }, 5, dynamics);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(state.orientation);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(state.orientation);
    const bank = Math.abs(Math.atan2(-right.y, up.y));

    expect(THREE.MathUtils.radToDeg(bank)).toBeLessThan(4);
    expect(Math.abs(state.position.y - releaseAltitude)).toBeLessThan(180);
  });
});

describe("flight-path stability with the stick centred", () => {
  /** Nose elevation above the horizon, degrees. */
  function pitchDegrees(state: FlightState): number {
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(state.orientation);
    return THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(forward.y, -1, 1)));
  }

  it("holds an established climb instead of steepening it on its own", () => {
    // A load-factor law that commands a flat 1 g with the stick centred leaves
    // a standing lift excess of W(1 - cos gamma) in any climb. That curves the
    // trajectory upward, which increases gamma, which increases the excess: the
    // aircraft flies itself to the tropopause with the pilot commanding
    // nothing. Observed before the fix: 29 to 38 degrees of pitch and 26 000 ft
    // in under a minute, hands off.
    const state = cruising();
    const dynamics = new FlightDynamics();

    // Establish a climb, then let go completely.
    fly(state, { pitch: 0.6, throttle: 1 }, 3, dynamics);
    const established = pitchDegrees(state);
    expect(established).toBeGreaterThan(8);

    fly(state, { throttle: 1 }, 45, dynamics);
    // The climb is held, not abandoned and not steepened.
    expect(Math.abs(pitchDegrees(state) - established)).toBeLessThan(6);
    expect(state.verticalSpeed).toBeGreaterThan(0);
  });

  it("still holds level flight level", () => {
    // The compensation must not cost the thing it is built on: at gamma = 0 the
    // hold is cos(0) = 1, exactly as before.
    const state = cruising();
    const dynamics = new FlightDynamics();
    const startAltitude = state.position.y;
    fly(state, { throttle: 0.8 }, 30, dynamics);
    expect(Math.abs(pitchDegrees(state))).toBeLessThan(8);
    expect(Math.abs(state.position.y - startAltitude)).toBeLessThan(600);
  });
});
