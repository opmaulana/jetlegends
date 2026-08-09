import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  FlightDynamics,
  airborne,
  angleDelta,
  assisted,
  bankDegrees,
  cruising,
  fly,
  headingOf,
  manual,
  turning
} from "./helpers/flight";

/**
 * Regression tests for the "uncontrollable once airborne" report.
 *
 * The whole suite was green when this was written, including a 120-second
 * stability run, so the failure could not be numerical divergence in the
 * airframe. These cover the two things nothing else did: what a *held keyboard
 * key* does to the control law, and the two arguments `Game.ts` passes that no
 * test supplied (`wind` and `geodeticAltitudeMSL`).
 */

describe("held roll input", () => {
  /**
   * A key is binary. Under a rate-demand roll law a held key commands the
   * demanded rate for as long as it is down, so two seconds of "bank right"
   * is a full 390° roll — the aircraft passes through inverted and keeps
   * going. Normal law exists precisely to make that impossible.
   */
  it("keeps a brief roll tap inside the bank limit", () => {
    const state = airborne(400);
    const dynamics = new FlightDynamics();
    let inverted = false;
    let peakBank = 0;

    // A tap is shorter than the hold threshold that unlocks a full roll, so the
    // protection still catches it: roll in briefly, release, and the bank is
    // held well short of inverted rather than continuing round.
    fly(state, { roll: 1 }, 0.25, dynamics, { config: assisted });
    fly(state, {}, 2.5, dynamics, {
      config: assisted,
      onStep: (s) => {
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation);
        if (up.y <= 0) inverted = true;
        peakBank = Math.max(peakBank, Math.abs(bankDegrees(s)));
      }
    });

    expect(inverted).toBe(false);
    expect(peakBank).toBeLessThan(75);
  });

  it("does NOT roll all the way round on a sustained full-stick hold", () => {
    const state = airborne(400);
    const dynamics = new FlightDynamics();
    let inverted = false;

    // The assisted law used to lift its bank cap after about a second of held
    // stick, so that aerobatics were reachable without leaving it. That made
    // sense when Normal Law was the only law a player could get to; it does not
    // now. Shift is the single entrance to the full envelope, and a protected
    // law that quietly stops protecting you if you lean on the key long enough
    // is the worst of both worlds — no safety for a beginner, no honesty for
    // anyone else. Hold the key here and the aircraft banks and stays banked.
    fly(state, { roll: 1 }, 3, dynamics, {
      config: assisted,
      onStep: (s) => {
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation);
        if (up.y <= 0) inverted = true;
      }
    });

    expect(inverted).toBe(false);
  });

  it("rolls all the way round once Shift is held as well", () => {
    const state = airborne(400);
    const dynamics = new FlightDynamics();
    let inverted = false;

    // The same input, with the manoeuvre law claimed. This pair is the whole
    // contract: identical stick, and the difference is entirely whether the
    // pilot asked for the envelope.
    fly(state, { roll: 1, directLaw: true }, 3, dynamics, {
      config: assisted,
      onStep: (s) => {
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation);
        if (up.y <= 0) inverted = true;
      }
    });

    expect(inverted).toBe(true);
  });

  it("still rolls at a fighter-like rate on the way there", () => {
    const state = airborne(400);
    const dynamics = new FlightDynamics();
    let peakRate = 0;
    fly(state, { roll: 1 }, 3, dynamics, {
      config: assisted,
      onStep: (s) => {
        peakRate = Math.max(peakRate, Math.abs(s.angularVelocity.z));
      }
    });
    expect((peakRate * 180) / Math.PI).toBeGreaterThan(120);
  });

  it("rolls without limit in direct law, where the pilot owns the envelope", () => {
    const state = airborne(400);
    const dynamics = new FlightDynamics();
    let inverted = false;
    fly(state, { roll: 1 }, 3, dynamics, {
      config: manual,
      onStep: (s) => {
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation);
        if (up.y <= 0) inverted = true;
      }
    });
    // Direct law must still permit a barrel roll.
    expect(inverted).toBe(true);
  });
});

describe("bank produces a turn", () => {
  /**
   * "It rolls but doesn't even rotate." Banking tilts the lift vector; the
   * horizontal component is what turns the aircraft. If the pitch loop does not
   * hold the load factor up in the bank, the nose never tracks around.
   */
  it("changes heading while the bank is held", () => {
    const state = cruising(3000, 260);
    const dynamics = new FlightDynamics();

    // A partial, sustained roll sits below the full-stick threshold that unlocks
    // an aerobatic roll, so the protection pegs the bank at the limit and holds
    // a steady turn — which is what this measures.
    fly(state, { roll: 0.7 }, 1.5, dynamics, { config: assisted });
    expect(Math.abs(bankDegrees(state))).toBeGreaterThan(50);

    let swept = 0;
    let previous = headingOf(state);
    fly(state, { roll: 0.7 }, 12, dynamics, {
      config: assisted,
      onStep: (s) => {
        const now = headingOf(s);
        swept += angleDelta(previous, now);
        previous = now;
      }
    });

    // ω = g·tan φ / V. At 67° and 260 m/s that is ~5°/s, so twelve seconds is
    // roughly a sixth of a turn circle. Before the fix this was ~0: the
    // aircraft rolled without the nose ever tracking round.
    expect(Math.abs((swept * 180) / Math.PI)).toBeGreaterThan(40);
    // And it must still be banked, not have rolled through and levelled out.
    expect(Math.abs(bankDegrees(state))).toBeGreaterThan(50);
  });
});

describe("rudder", () => {
  /**
   * Q/E are the rudder, not a heading knob. The pedals yaw the aeroplane; the
   * roll axis keeps holding whatever bank the pilot left it in, exactly as real
   * fly-by-wire does. That separation is what makes a deliberate slip, a
   * crosswind landing and a flat-plate yaw all possible on the same axis.
   */
  it("yaws the nose without being turned into a bank command", () => {
    const state = cruising(3000, 260);
    const dynamics = new FlightDynamics();
    const initialHeading = headingOf(state);

    fly(state, { yaw: 1 }, 6, dynamics, { config: assisted });

    expect(Math.abs(angleDelta(initialHeading, headingOf(state))) * 180 / Math.PI)
      .toBeGreaterThan(8);
    // Dihedral effect gives a little bank; the roll loop must reject the rest.
    expect(Math.abs(bankDegrees(state))).toBeLessThan(20);
  });
});

describe("rudder does not fight a commanded bank", () => {
  /**
   * A/D set a wings-level recovery flag, which then overrode the roll axis and
   * forced the aircraft flat while the pedal was down. Rudder should yaw the
   * aeroplane, not undo the turn the pilot just rolled into.
   */
  it("holds bank through a rudder input", () => {
    const state = cruising(3000, 260);
    const dynamics = new FlightDynamics();

    // Auto-level off so the bank the pilot sets is the one that is held, with
    // no roll-out toward the band edge muddying what this is measuring.
    fly(state, { roll: 1 }, 0.4, dynamics, { config: turning });
    fly(state, {}, 1, dynamics, { config: turning });
    const banked = Math.abs(bankDegrees(state));
    expect(banked).toBeGreaterThan(15);

    // Rudder used to set a wings-level recovery flag that overrode the roll
    // axis, so A/D flattened the aircraft into a skid and undid the turn.
    fly(state, { yaw: 1 }, 2, dynamics, { config: turning });
    expect(Math.abs(bankDegrees(state))).toBeGreaterThan(banked * 0.6);
  });
});

describe("arguments Game.ts supplies that tests did not", () => {
  it("stays stable at a high-elevation field, where MSL and position.y diverge", () => {
    // The origin sits at 2500 m, so render-local y is ~0 while true altitude is
    // 2500 m. Gravity and atmosphere read the geodetic value; gear and ground
    // effect read position.y. They must not disagree into an instability.
    const state = cruising(2500, 240);
    const dynamics = new FlightDynamics();
    let worstAlpha = 0;

    fly(state, {}, 40, dynamics, {
      config: assisted,
      groundHeight: 2400,
      geodeticAltitudeMSL: 2500,
      onStep: (s) => {
        worstAlpha = Math.max(worstAlpha, Math.abs(s.alpha));
      }
    });

    expect(Number.isFinite(state.position.y)).toBe(true);
    expect(worstAlpha).toBeLessThan(0.4);
    expect(state.stalled).toBe(false);
  });

  it("stays stable in a strong steady wind", () => {
    const state = cruising(3000, 260);
    const dynamics = new FlightDynamics();
    const wind = new THREE.Vector3(28, 0, -14);
    let worstAlpha = 0;

    fly(state, {}, 40, dynamics, {
      config: assisted,
      wind,
      onStep: (s) => {
        worstAlpha = Math.max(worstAlpha, Math.abs(s.alpha));
      }
    });

    expect(Number.isFinite(state.position.y)).toBe(true);
    expect(worstAlpha).toBeLessThan(0.4);
    expect(state.stalled).toBe(false);
  });

  it("ignores a stale ground height far below a cruising aircraft", () => {
    // Cesium's globe.getHeight returns whatever tile is currently resident, so
    // this value can jump by tens of metres between frames. At altitude none of
    // it should reach the aircraft.
    const state = cruising(6000, 260);
    const dynamics = new FlightDynamics();
    const startAltitude = state.position.y;

    fly(state, {}, 20, dynamics, {
      config: assisted,
      groundHeight: 0,
      geodeticAltitudeMSL: 6000
    });

    expect(state.crashed).toBe(false);
    expect(Math.abs(state.position.y - startAltitude)).toBeLessThan(1500);
  });

  it("does not fire the gear springs while airborne with the gear down", () => {
    // Suspension is solved whenever height < span. With the gear left down after
    // takeoff, a bad ground height puts stiff struts in the middle of a flight.
    const state = cruising(3000, 240);
    state.gearDown = true;
    const dynamics = new FlightDynamics();
    let peakRate = 0;

    fly(state, {}, 20, dynamics, {
      config: assisted,
      groundHeight: 0,
      geodeticAltitudeMSL: 3000,
      onStep: (s) => {
        peakRate = Math.max(peakRate, s.angularVelocity.length());
      }
    });

    expect(state.crashed).toBe(false);
    expect(peakRate).toBeLessThan(1);
  });
});

describe("frame-rate independence", () => {
  it("produces the same trajectory at 30 fps and 144 fps", () => {
    const slow = cruising(3000, 260);
    const fast = cruising(3000, 260);
    fly(slow, { pitch: 0.3 }, 10, new FlightDynamics(), { dt: 1 / 30 });
    fly(fast, { pitch: 0.3 }, 10, new FlightDynamics(), { dt: 1 / 144 });

    // The fixed-step integrator carries a remainder, so allow a small drift.
    expect(Math.abs(slow.position.y - fast.position.y)).toBeLessThan(60);
  });
});
