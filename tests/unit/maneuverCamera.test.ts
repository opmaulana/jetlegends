import { describe, expect, it } from "vitest";
import {
  createManeuverSnapshot,
  type ManeuverStateSnapshot
} from "../../src/aircraft/ManeuverState";
import { ManeuverCameraDirector } from "../../src/game/ManeuverCameraDirector";

/**
 * The camera watches the aeroplane, never the keyboard.
 *
 * Every case below builds a *measured* state and asks what the shot should be.
 * There is deliberately no way to hand the director an input at all — the type
 * it consumes has no key state in it — so the strongest guarantee here is
 * structural. What these tests add is that the framing actually responds to the
 * measurements, and in the right direction.
 */

const DT = 1 / 60;

/**
 * Hold a snapshot until the framing has arrived at it.
 *
 * The default is generous because the director eases over *seconds* on purpose
 * — see `blend`. A shot that re-frames in a few tenths chases a Direct-law
 * aircraft's swinging state and reads as unstable, so the framing is
 * deliberately slower than the flying it is describing.
 */
function settle(
  director: ManeuverCameraDirector,
  snapshot: ManeuverStateSnapshot,
  seconds = 9
): void {
  for (let i = 0; i < Math.round(seconds / DT); i += 1) director.update(snapshot, DT);
}

function level(): ManeuverStateSnapshot {
  const snapshot = createManeuverSnapshot();
  snapshot.onGround = false;
  snapshot.airspeed = 260;
  snapshot.altitudeAGL = 6000;
  snapshot.altitudeMSL = 6000;
  snapshot.loadFactor = 1;
  snapshot.upright = true;
  return snapshot;
}

describe("ManeuverCameraDirector", () => {
  it("stays out of the way in ordinary level flight", () => {
    const director = new ManeuverCameraDirector();
    settle(director, level());
    const state = director.state;
    expect(state.distanceScale).toBeCloseTo(1, 1);
    expect(state.fovOffset).toBeLessThan(1);
    expect(state.worldStabilisation).toBeLessThan(0.05);
    expect(state.rollFollow).toBeGreaterThan(0.95);
  });

  it("develops look-ahead in the direction of an actual turn", () => {
    const rightTurn = level();
    rightTurn.bank = 0.9;
    rightTurn.loadFactor = 2.6;
    const right = new ManeuverCameraDirector();
    settle(right, rightTurn);
    expect(right.state.turnLead).toBeGreaterThan(0.3);
    // Framed from outside the turn, so the world being turned into is in shot.
    expect(right.state.lateralOffset).toBeLessThan(0);

    const leftTurn = level();
    leftTurn.bank = -0.9;
    leftTurn.loadFactor = 2.6;
    const left = new ManeuverCameraDirector();
    settle(left, leftTurn);
    expect(left.state.turnLead).toBeGreaterThan(0.3);
    expect(left.state.lateralOffset).toBeGreaterThan(0);
  });

  it("does not rigidly mirror a fast roll", () => {
    const rolling = level();
    rolling.rollRate = 4.5;
    const director = new ManeuverCameraDirector();
    settle(director, rolling);
    // The aircraft has to be seen rotating, which means the camera must not.
    expect(director.state.rollFollow).toBeLessThan(0.35);
    expect(director.state.worldStabilisation).toBeGreaterThan(0.3);
  });

  it("frames the divergence between the nose and the flight path at high alpha", () => {
    const cobra = level();
    cobra.alpha = 1.2;
    cobra.flightPathDivergence = 1.2;
    cobra.separation = 1;
    cobra.airspeed = 90;
    const director = new ManeuverCameraDirector();
    settle(director, cobra);

    // Both directions have to be in shot, which means leading the velocity
    // vector and stepping off the centreline.
    expect(director.state.velocityLead).toBeGreaterThan(0.8);
    expect(Math.abs(director.state.lateralOffset)).toBeGreaterThan(0.15);
    expect(director.state.fovOffset).toBeGreaterThan(3);
    expect(director.state.distanceScale).toBeGreaterThan(1.1);
  });

  it("holds the world reference once a spin actually develops — and not before", () => {
    // Every input that could be used to *ask* for a spin, with nothing having
    // happened yet: the aircraft is flying straight and level.
    const asking = level();
    asking.directHeld = true;
    asking.directBlend = 1;
    asking.commandPitch = 1;
    asking.commandYaw = 1;
    asking.brakeHeld = true;
    const notYet = new ManeuverCameraDirector();
    settle(notYet, asking);
    expect(notYet.state.worldStabilisation).toBeLessThan(0.05);
    expect(notYet.state.distanceScale).toBeCloseTo(1, 1);

    // The same inputs, but now the aircraft is genuinely spinning.
    const spinning = { ...asking } as ManeuverStateSnapshot;
    spinning.spinSeverity = 0.9;
    spinning.separation = 1;
    spinning.alpha = 1.0;
    spinning.yawRate = 3.2;
    spinning.rollRate = 1.6;
    spinning.rateMagnitude = 3.6;
    spinning.verticalSpeed = -90;
    const developed = new ManeuverCameraDirector();
    settle(developed, spinning);
    expect(developed.state.worldStabilisation).toBeGreaterThan(0.6);
    expect(developed.state.distanceScale).toBeGreaterThan(1.2);
    expect(developed.state.rollFollow).toBeLessThan(0.25);
  });

  it("widens progressively with the severity of a tumble", () => {
    const mild = level();
    mild.tumbleSeverity = 0.5;
    mild.rateMagnitude = 2.5;
    mild.separation = 1;
    const severe = { ...mild } as ManeuverStateSnapshot;
    severe.tumbleSeverity = 1;
    severe.rateMagnitude = 6;

    const a = new ManeuverCameraDirector();
    const b = new ManeuverCameraDirector();
    settle(a, mild);
    settle(b, severe);
    expect(b.state.distanceScale).toBeGreaterThan(a.state.distanceScale);
    expect(b.state.worldStabilisation).toBeGreaterThan(a.state.worldStabilisation);
  });

  it("returns smoothly rather than snapping when the departure ends", () => {
    const director = new ManeuverCameraDirector();
    const spinning = level();
    spinning.spinSeverity = 1;
    spinning.separation = 1;
    spinning.rateMagnitude = 4;
    spinning.rollRate = 2;
    settle(director, spinning, 9);
    const peak = director.state.worldStabilisation;
    expect(peak).toBeGreaterThan(0.6);

    // The detector's numbers drop to zero on one frame. The camera must not.
    const recovered = level();
    const before = director.state.worldStabilisation;
    director.update(recovered, DT);
    expect(before - director.state.worldStabilisation).toBeLessThan(0.05);

    // And it does get all the way home — in its own time, which is now several
    // seconds rather than one. Arriving slowly is the feature; the assertion is
    // that it arrives at all.
    settle(director, recovered, 12);
    expect(director.state.worldStabilisation).toBeLessThan(0.06);
  });

  it("lets terrain clearance override cinematic widening", () => {
    const highSpin = level();
    highSpin.spinSeverity = 1;
    highSpin.separation = 1;
    highSpin.rateMagnitude = 4;
    highSpin.altitudeAGL = 6000;

    const lowSpin = { ...highSpin } as ManeuverStateSnapshot;
    lowSpin.altitudeAGL = 90;

    const high = new ManeuverCameraDirector();
    const low = new ManeuverCameraDirector();
    settle(high, highSpin);
    settle(low, lowSpin);

    expect(low.state.distanceScale).toBeLessThan(high.state.distanceScale);
    expect(low.state.fovOffset).toBeLessThan(high.state.fovOffset);
    // Close to the ground the shot is essentially the ordinary one.
    expect(low.state.distanceScale).toBeLessThan(1.1);
  });
});
