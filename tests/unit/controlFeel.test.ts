import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  ANALOG_DEADZONE,
  ControlShaper,
  applyDeadzone,
  expoCurve
} from "../../src/aircraft/ControlShaper";
import { CriticalDamper } from "../../src/utils/smoothing";
import {
  DT,
  FlightDynamics,
  assisted,
  bankDegrees,
  cruising,
  fly,
  manual,
  realistic,
  turning
} from "./helpers/flight";

/**
 * What "easy to fly" actually means, expressed as numbers.
 *
 * Every case here is one of the sentences a player would use about the
 * aircraft — "a tap should be a nudge", "letting go should stop the roll",
 * "holding the key shouldn't put me inverted" — turned into something that can
 * fail. Feel is subjective; these are not.
 */

/** Shape a held key for `seconds` and return the command each frame. */
function holdKey(
  axis: "pitch" | "roll" | "yaw",
  level: number,
  seconds: number,
  dt = 1 / 60,
  shaper = new ControlShaper()
): number[] {
  const samples: number[] = [];
  for (let index = 0; index < Math.round(seconds / dt); index += 1) {
    samples.push(shaper.update(axis, level, dt, false).command);
  }
  return samples;
}

describe("keyboard command shaping", () => {
  it("ramps a held key in progressively rather than as a step", () => {
    const ramp = holdKey("roll", 1, 0.6);
    const at = (t: number): number => ramp[Math.round(t * 60) - 1];

    // A tap is a nudge…
    expect(at(0.05)).toBeLessThan(0.15);
    // …a short hold is a real manoeuvre…
    expect(at(0.15)).toBeGreaterThan(0.1);
    expect(at(0.15)).toBeLessThan(0.6);
    // …and holding on reaches full authority quickly enough to feel direct.
    expect(at(0.4)).toBeGreaterThan(0.9);
    // Monotonic the whole way: no overshoot, so no bounce at the top.
    for (let index = 1; index < ramp.length; index += 1) {
      expect(ramp[index]).toBeGreaterThanOrEqual(ramp[index - 1] - 1e-9);
    }
    expect(Math.max(...ramp)).toBeLessThanOrEqual(1 + 1e-9);
  });

  it("springs back to a true zero when the key is released", () => {
    const shaper = new ControlShaper();
    holdKey("roll", 1, 0.5, 1 / 60, shaper);
    const release = holdKey("roll", 0, 0.7, 1 / 60, shaper);
    // Faster out than in — a spring-loaded stick snaps back.
    expect(release[Math.round(0.15 * 60)]).toBeLessThan(0.25);
    // And the exponential tail is cut, so a released key leaves no standing
    // fraction of a degree of aileron in.
    expect(release.at(-1)).toBe(0);
  });

  it("gives the roll axis a quicker hand than pitch, and yaw the slowest", () => {
    const at = (axis: "pitch" | "roll" | "yaw"): number => holdKey(axis, 1, 0.16).at(-1)!;
    expect(at("roll")).toBeGreaterThan(at("pitch"));
    expect(at("pitch")).toBeGreaterThan(at("yaw"));
  });

  it("keeps small inputs precise and full inputs powerful", () => {
    // The expo curve has to be gentle near centre without costing authority at
    // the stops, and strictly increasing in between or the control would appear
    // to stick.
    expect(expoCurve(0.2, 0.45)).toBeLessThan(0.2);
    expect(expoCurve(1, 0.45)).toBeCloseTo(1, 6);
    expect(expoCurve(-1, 0.45)).toBeCloseTo(-1, 6);
    expect(expoCurve(0, 0.45)).toBe(0);
    let previous = -1.0001;
    for (let x = -1; x <= 1.0001; x += 0.05) {
      const value = expoCurve(x, 0.5);
      expect(value).toBeGreaterThan(previous);
      previous = value;
    }
  });

  it("rescales an analogue axis past its deadzone instead of stepping", () => {
    expect(applyDeadzone(0.05)).toBe(0);
    expect(applyDeadzone(ANALOG_DEADZONE + 0.0001)).toBeLessThan(0.01);
    expect(applyDeadzone(1)).toBeCloseTo(1, 6);
    expect(applyDeadzone(-1)).toBeCloseTo(-1, 6);
  });

  it("barely filters a real stick, because a stick is already analogue", () => {
    const keyboard = new ControlShaper();
    const analogue = new ControlShaper();
    for (let index = 0; index < 6; index += 1) {
      keyboard.update("roll", 1, 1 / 60, false);
      analogue.update("roll", 1, 1 / 60, true);
    }
    expect(analogue.read("roll").filtered).toBeGreaterThan(
      keyboard.read("roll").filtered * 2
    );
  });

  it("produces the same command at 30, 60 and 120 fps", () => {
    // 0.3 s divides evenly at all three rates, so this compares the same
    // instant rather than three slightly different ones.
    const settled = [30, 60, 120].map((fps) => holdKey("roll", 1, 0.3, 1 / fps).at(-1)!);
    for (const value of settled) expect(value).toBeCloseTo(settled[1], 2);
  });
});

describe("critically damped follower", () => {
  it("never overshoots, however long the frame", () => {
    for (const dt of [1 / 240, 1 / 60, 1 / 8, 0.25]) {
      const damper = new CriticalDamper();
      let peak = 0;
      for (let index = 0; index < Math.round(3 / dt); index += 1) {
        peak = Math.max(peak, damper.step(1, 12, dt));
      }
      expect(peak).toBeLessThanOrEqual(1 + 1e-9);
      expect(damper.position).toBeCloseTo(1, 4);
    }
  });
});

describe("roll: rate command with a bank memory", () => {
  it("commands a roll rate proportional to the stick", () => {
    const peaks = [0.25, 0.5, 1].map((level) => {
      const state = cruising(4000, 260);
      const dynamics = new FlightDynamics();
      let peak = 0;
      fly(state, { roll: level }, 1.2, dynamics, {
        config: assisted,
        onStep: (s) => {
          peak = Math.max(peak, Math.abs(s.angularVelocity.z));
        }
      });
      return (peak * 180) / Math.PI;
    });

    // Progressive and predictable, and a fighter at the top end.
    expect(peaks[0]).toBeGreaterThan(25);
    expect(peaks[1]).toBeGreaterThan(peaks[0] * 1.6);
    expect(peaks[2]).toBeGreaterThan(peaks[1] * 1.6);
    expect(peaks[2]).toBeGreaterThan(150);
  });

  it("reaches the commanded rate quickly and does not oscillate around it", () => {
    const state = cruising(4000, 260);
    const dynamics = new FlightDynamics();
    let riseTime = -1;
    let elapsed = 0;
    fly(state, { roll: 0.5 }, 1, dynamics, {
      config: turning,
      onStep: (s) => {
        elapsed += DT;
        const rate = Math.abs(-s.angularVelocity.z);
        const command = Math.abs(dynamics.telemetry.rollRateCommand);
        if (riseTime < 0 && command > 0.2 && rate > command * 0.9) riseTime = elapsed;
      }
    });
    expect(riseTime).toBeGreaterThan(0);
    expect(riseTime).toBeLessThan(0.35);

    // Steady state tracks the demand rather than hunting around it.
    const command = Math.abs(dynamics.telemetry.rollRateCommand);
    const actual = Math.abs(dynamics.telemetry.rollRate);
    expect(actual).toBeGreaterThan(command * 0.8);
    expect(actual).toBeLessThan(command * 1.25);
  });

  it("holds the bank it was left in instead of levelling out", () => {
    const state = cruising(4000, 260);
    const dynamics = new FlightDynamics();

    // Roll to about 35°, the case the whole law is built around.
    fly(state, { roll: 1 }, 0.3, dynamics, { config: assisted });
    fly(state, {}, 0.6, dynamics, { config: assisted });
    const held = bankDegrees(state);
    expect(Math.abs(held)).toBeGreaterThan(20);
    expect(Math.abs(held)).toBeLessThan(55);

    fly(state, {}, 8, dynamics, { config: assisted });
    // Still there eight seconds later, within a couple of degrees.
    expect(Math.abs(bankDegrees(state) - held)).toBeLessThan(4);
  });

  it("stops the roll when the stick is released", () => {
    const state = cruising(4000, 260);
    const dynamics = new FlightDynamics();
    fly(state, { roll: 1 }, 0.35, dynamics, { config: assisted });
    const rolling = Math.abs(state.angularVelocity.z);
    expect(rolling).toBeGreaterThan(1.5);

    let peakAfter = 0;
    fly(state, {}, 1.5, dynamics, {
      config: assisted,
      onStep: (s) => {
        peakAfter = Math.max(peakAfter, Math.abs(s.angularVelocity.z));
      }
    });
    // The rate never grows after release, and is essentially gone by the end.
    expect(peakAfter).toBeLessThanOrEqual(rolling + 1e-6);
    expect(Math.abs(state.angularVelocity.z)).toBeLessThan(0.25);
  });

  it("resists steep bank progressively rather than with a hard stop", () => {
    const state = cruising(4000, 260);
    const dynamics = new FlightDynamics();
    const commands: number[] = [];
    fly(state, { roll: 1 }, 2, dynamics, {
      config: assisted,
      onStep: () => commands.push(Math.abs(dynamics.telemetry.rollRateCommand))
    });
    // The commanded rate is faded out, not switched off.
    const tail = commands.slice(-30);
    expect(Math.max(...tail)).toBeLessThan(0.4);
    expect(Math.abs(bankDegrees(state))).toBeLessThan(75);
    // …and no single frame drops it by more than a fraction of the peak.
    let biggestStep = 0;
    for (let index = 1; index < commands.length; index += 1) {
      biggestStep = Math.max(biggestStep, Math.abs(commands[index] - commands[index - 1]));
    }
    expect(biggestStep).toBeLessThan(0.5);
  });
});

describe("pitch: blended load-factor command", () => {
  it("delivers a load factor proportional to the stick", () => {
    const peaks = [0.25, 0.5, 1].map((level) => {
      const state = cruising(6000, 300);
      const dynamics = new FlightDynamics();
      let peak = 0;
      fly(state, { pitch: level }, 2.5, dynamics, {
        config: assisted,
        onStep: (s) => {
          peak = Math.max(peak, s.gForce);
        }
      });
      return peak;
    });
    expect(peaks[0]).toBeGreaterThan(1.4);
    expect(peaks[1]).toBeGreaterThan(peaks[0] + 0.6);
    expect(peaks[2]).toBeGreaterThan(peaks[1] + 1);
    // A fighter pull, and still inside the structural limit.
    expect(peaks[2]).toBeGreaterThan(4.5);
    expect(peaks[2]).toBeLessThan(8.5);
  });

  it("answers immediately without runaway looping from a long hold", () => {
    const state = cruising(6000, 320);
    const dynamics = new FlightDynamics();
    let quickest = 0;
    fly(state, { pitch: 1 }, 0.4, dynamics, {
      config: assisted,
      onStep: (s) => {
        quickest = Math.max(quickest, Math.abs(-s.angularVelocity.x));
      }
    });
    // The nose is already moving within the first half-second.
    expect((quickest * 180) / Math.PI).toBeGreaterThan(6);

    // …and it keeps answering. A held pull is a sustained request to bend the
    // flight path upward, and with room underneath the aircraft that is a loop.
    //
    // This assertion used to be `loops === 0`, enforced by a hard pitch-attitude
    // limit that applied everywhere. It did stop the runaway — by stopping the
    // axis: at altitude the nose walked up to about 62° and stuck there
    // permanently, load factor decaying toward half a g, with no way to
    // continue over the top. A vertical axis that cannot pass the vertical is
    // not a protected axis, it is a broken one, and it made a loop unreachable
    // in the law most players never leave. The protection is now scheduled on
    // height above terrain, which is the thing it was actually protecting
    // against — see `FlyByWire.pitchCommand`.
    let inverted = false;
    fly(state, { pitch: 1 }, 20, dynamics, {
      config: assisted,
      onStep: (s) => {
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation).y;
        if (up < 0) inverted = true;
      }
    });
    expect(inverted).toBe(true);
    // Still under control at the end of it: over the top and coming round, not
    // departed, tumbling or stalled into the sea.
    expect(state.airspeed).toBeGreaterThan(60);
    expect(Number.isFinite(state.position.y)).toBe(true);
  });

  it("still refuses to fly a beginner into the ground on a held pull", () => {
    // The other half of the same protection. Low down there is no room for a
    // loop, and a first-time player leaning on ↑ off the runway must not be
    // taken over the top into the terrain.
    const state = cruising(220, 260);
    const dynamics = new FlightDynamics();
    let steepest = 0;
    let invertedLow = false;
    fly(state, { pitch: 1 }, 12, dynamics, {
      config: assisted,
      groundHeight: 0,
      onStep: (s) => {
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(s.orientation);
        steepest = Math.max(steepest, Math.asin(Math.max(-1, Math.min(1, forward.y))));
        const upright = new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation).y > 0;
        if (!upright && s.position.y < 1_000) invertedLow = true;
      }
    });
    // It climbs hard, and it does not take the player over the top while there
    // is no room underneath them to come back down. Once the aircraft has
    // genuinely climbed away the protection lets go, which is the point — the
    // limit is about the ground, not about the geometry.
    expect(invertedLow).toBe(false);
    expect((steepest * 180) / Math.PI).toBeGreaterThan(30);
  });

  it("settles rather than kicking the nose down on release", () => {
    const state = cruising(6000, 320);
    const dynamics = new FlightDynamics();
    fly(state, { pitch: 1 }, 2, dynamics, { config: assisted });

    let minimumG = Infinity;
    fly(state, {}, 3, dynamics, {
      config: assisted,
      onStep: (s) => {
        minimumG = Math.min(minimumG, s.gForce);
      }
    });
    // No bunt: the load factor comes back to 1 g without going negative.
    expect(minimumG).toBeGreaterThan(0.4);
    expect(state.gForce).toBeGreaterThan(0.85);
    expect(state.gForce).toBeLessThan(1.2);
  });

  it("protects alpha continuously as the wing runs out of margin", () => {
    // Slow and heavy, where a full pull would otherwise stall the wing.
    const state = cruising(3000, 130);
    const dynamics = new FlightDynamics();
    let peakAlpha = 0;
    let sawProtection = false;
    fly(state, { pitch: 1 }, 8, dynamics, {
      config: assisted,
      onStep: (s) => {
        peakAlpha = Math.max(peakAlpha, s.alpha);
        if (dynamics.telemetry.alphaProtection > 0.4) sawProtection = true;
      }
    });
    expect(sawProtection).toBe(true);
    // Held below the stall break, without the elevator simply being zeroed.
    expect(peakAlpha).toBeLessThan(0.42);
    expect(state.crashed).toBe(false);
  });

  it("lets Direct law take the aircraft past every one of those limits", () => {
    const state = cruising(6000, 320);
    const dynamics = new FlightDynamics();
    let peakAlpha = 0;
    fly(state, { pitch: 1 }, 3, dynamics, {
      config: manual,
      onStep: (s) => {
        peakAlpha = Math.max(peakAlpha, s.alpha);
      }
    });
    expect(peakAlpha).toBeGreaterThan(1);
    expect(state.directLaw).toBe(true);
  });

  it("gives Realistic law more authority than Assisted and less than Direct", () => {
    const peak = (config: typeof assisted): number => {
      const state = cruising(6000, 320);
      const dynamics = new FlightDynamics();
      let value = 0;
      fly(state, { pitch: 1 }, 2.5, dynamics, {
        config,
        onStep: (s) => {
          value = Math.max(value, s.alpha);
        }
      });
      return value;
    };
    const assistedAlpha = peak(assisted);
    const realisticAlpha = peak(realistic);
    const directAlpha = peak(manual);
    expect(realisticAlpha).toBeGreaterThan(assistedAlpha);
    expect(directAlpha).toBeGreaterThan(realisticAlpha);
  });
});

describe("auto-trim", () => {
  it("holds the flight path hands-off without accumulating a kick", () => {
    const state = cruising(5000, 280);
    const dynamics = new FlightDynamics();
    fly(state, {}, 45, dynamics, { config: assisted });

    expect(Math.abs(dynamics.telemetry.autoTrim)).toBeLessThan(0.35);
    expect(Math.abs(state.position.y - 5000)).toBeLessThan(120);
    expect(state.gForce).toBeGreaterThan(0.9);
    expect(state.gForce).toBeLessThan(1.15);
  });

  it("stops integrating while the pilot is manoeuvring", () => {
    const state = cruising(5000, 280);
    const dynamics = new FlightDynamics();
    fly(state, {}, 12, dynamics, { config: assisted });
    const trimmed = dynamics.telemetry.autoTrim;
    fly(state, { pitch: 1 }, 3, dynamics, { config: assisted });
    // The integrator is frozen during the pull, so it comes out where it went in.
    expect(Math.abs(dynamics.telemetry.autoTrim - trimmed)).toBeLessThan(0.02);
  });

  it("is switched off entirely in Realistic and Direct law", () => {
    for (const config of [realistic, manual]) {
      const state = cruising(5000, 280);
      const dynamics = new FlightDynamics();
      fly(state, {}, 20, dynamics, { config });
      expect(dynamics.telemetry.autoTrim).toBe(0);
    }
  });
});

describe("neutral controls are safe", () => {
  it("does not roll off, diverge or develop sideslip over a full minute", () => {
    const state = cruising(5000, 280);
    const dynamics = new FlightDynamics();
    let peakRate = 0;
    let peakBank = 0;
    let peakBeta = 0;
    fly(state, {}, 60, dynamics, {
      config: assisted,
      onStep: (s) => {
        peakRate = Math.max(peakRate, s.angularVelocity.length());
        peakBank = Math.max(peakBank, Math.abs(bankDegrees(s)));
        peakBeta = Math.max(peakBeta, Math.abs(s.beta));
      }
    });
    expect((peakRate * 180) / Math.PI).toBeLessThan(6);
    expect(peakBank).toBeLessThan(3);
    expect((peakBeta * 180) / Math.PI).toBeLessThan(3);
    expect(state.stalled).toBe(false);
  });

  it("keeps an established turn predictable with the stick centred", () => {
    const state = cruising(5000, 280);
    const dynamics = new FlightDynamics();
    fly(state, { roll: 1 }, 0.35, dynamics, { config: assisted });
    fly(state, {}, 20, dynamics, {
      config: assisted,
      onStep: (s) => {
        expect(Math.abs(s.beta)).toBeLessThan(0.12);
      }
    });
    expect(Math.abs(state.position.y - 5000)).toBeLessThan(300);
  });
});

describe("switching law mid-flight", () => {
  it("hands the aircraft over without a jolt in either direction", () => {
    const state = cruising(5000, 280);
    const dynamics = new FlightDynamics();
    fly(state, { roll: 1 }, 0.3, dynamics, { config: assisted });
    fly(state, {}, 1, dynamics, { config: assisted });
    const banked = bankDegrees(state);

    // Assisted → Direct: the reference follows the aircraft, so nothing moves.
    let peakRate = 0;
    fly(state, {}, 0.5, dynamics, {
      config: manual,
      onStep: (s) => {
        peakRate = Math.max(peakRate, s.angularVelocity.length());
      }
    });
    expect((peakRate * 180) / Math.PI).toBeLessThan(25);

    // Direct → Assisted: it holds the attitude it was handed, not a stale one.
    fly(state, {}, 1.5, dynamics, { config: assisted });
    expect(Math.abs(bankDegrees(state) - banked)).toBeLessThan(18);
  });
});

describe("terrain-proximity manoeuvring", () => {
  /**
   * The situation from the gameplay reference: fast, low, hard turns in both
   * directions, then hands off. A first-time player has to come out of this
   * alive using nothing but W/S/A/D.
   */
  it("survives a fast low-level reversal on basic controls alone", () => {
    const state = cruising(900, 240);
    const dynamics = new FlightDynamics();
    let peakAlpha = 0;
    let departed = false;
    const watch = (s: (typeof state)): void => {
      peakAlpha = Math.max(peakAlpha, Math.abs(s.alpha));
      if (Math.abs(s.beta) > 0.5 && s.angularVelocity.length() > 2.5) departed = true;
    };

    fly(state, { roll: -1 }, 0.5, dynamics, { config: assisted, groundHeight: 0, onStep: watch });
    fly(state, { roll: -0.3, pitch: 0.6 }, 2.5, dynamics, {
      config: assisted,
      groundHeight: 0,
      onStep: watch
    });
    fly(state, { roll: 1 }, 1, dynamics, { config: assisted, groundHeight: 0, onStep: watch });
    fly(state, { roll: 0.3, pitch: 0.7 }, 2.5, dynamics, {
      config: assisted,
      groundHeight: 0,
      onStep: watch
    });
    fly(state, {}, 4, dynamics, { config: assisted, groundHeight: 0, onStep: watch });

    expect(departed).toBe(false);
    expect(state.crashed).toBe(false);
    expect(state.stalled).toBe(false);
    expect(peakAlpha).toBeLessThan(0.5);
    // Hands off at the end, the aircraft is calm.
    expect(state.angularVelocity.length()).toBeLessThan(0.35);
  });
});
