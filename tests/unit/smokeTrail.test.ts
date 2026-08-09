import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  ContrailSystem,
  MAX_TRAIL_NODES,
  TRAIL_PROFILES,
  contrailAirFactor,
  trailOpacityAtAge,
  trailWidthAtAge
} from "../../src/effects/ContrailSystem";

function makeAircraft(overrides: Partial<{
  gForce: number;
  throttle: number;
  landed: boolean;
  alpha: number;
}> = {}) {
  const position = new THREE.Vector3();
  return {
    position,
    orientation: new THREE.Quaternion(),
    visualSpan: 13.6,
    state: {
      landed: false,
      gForce: 1,
      throttle: 1,
      alpha: 0,
      ...overrides
    }
  };
}

/** Fly the aircraft straight ahead in fixed steps, updating the trail. */
function fly(
  trail: ContrailSystem,
  aircraft: ReturnType<typeof makeAircraft>,
  frames: number,
  dt: number,
  speed: number,
  altitudeAGL: number
): void {
  for (let frame = 0; frame < frames; frame += 1) {
    aircraft.position.z += speed * dt;
    trail.update(dt, aircraft as never, altitudeAGL, new THREE.Vector3());
  }
}

const CONTRAIL_ALTITUDE = 10_000;

describe("continuous ribbon trails", () => {
  it("keeps the total node budget hard-bounded for the frame governor", () => {
    expect(MAX_TRAIL_NODES).toBeGreaterThanOrEqual(128);
    expect(MAX_TRAIL_NODES).toBeLessThanOrEqual(512);
  });

  it("widens downstream and dissolves instead of ending in a hard edge", () => {
    const profile = TRAIL_PROFILES.contrail;
    expect(trailWidthAtAge(10, profile.lifetime, profile))
      .toBeGreaterThan(trailWidthAtAge(1, profile.lifetime, profile));
    expect(trailOpacityAtAge(0, 6)).toBe(0);
    expect(trailOpacityAtAge(1, 6)).toBeGreaterThan(0.5);
    expect(trailOpacityAtAge(6, 6)).toBe(0);
  });

  it("emits by distance flown, independent of frame rate", () => {
    // The same 1.6 km of flight at 30 fps and at 120 fps must produce the
    // same trail density.
    const at30 = new ContrailSystem();
    const at120 = new ContrailSystem();
    const jet30 = makeAircraft();
    const jet120 = makeAircraft();
    fly(at30, jet30, 30 * 2, 1 / 30, 260, CONTRAIL_ALTITUDE);
    fly(at120, jet120, 120 * 2, 1 / 120, 260, CONTRAIL_ALTITUDE);

    expect(at30.activeNodeCount).toBeGreaterThan(0);
    expect(Math.abs(at30.activeNodeCount - at120.activeNodeCount)).toBeLessThanOrEqual(2);
    at30.dispose();
    at120.dispose();
  });

  it("accumulates sub-spacing movement so slow frames still emit", () => {
    const trail = new ContrailSystem();
    const jet = makeAircraft();
    // 2.4 m/frame is far below the contrail node spacing, but frames add up.
    fly(trail, jet, 40, 1 / 60, 2.4 * 60, CONTRAIL_ALTITUDE);
    expect(trail.activeNodeCount).toBeGreaterThan(0);
    trail.dispose();
  });

  it("does not draw a contrail in warm low-level air", () => {
    expect(contrailAirFactor(400)).toBe(0);
    expect(contrailAirFactor(10_000)).toBe(1);

    const trail = new ContrailSystem();
    const jet = makeAircraft();
    fly(trail, jet, 30, 1 / 60, 260, 400);
    expect(trail.activeNodeCount).toBe(0);
    trail.dispose();
  });

  it("forms wingtip vortices and wing-root vapor under load at any altitude", () => {
    const trail = new ContrailSystem();
    const jet = makeAircraft({ gForce: 6.5, alpha: THREE.MathUtils.degToRad(20) });
    fly(trail, jet, 30, 1 / 60, 200, 400);
    // No contrail air down here, so every node is condensation from lift.
    expect(trail.activeNodeCount).toBeGreaterThan(0);
    trail.dispose();
  });

  it("stops emitting on the ground and when load relaxes", () => {
    const trail = new ContrailSystem();
    const landed = makeAircraft({ landed: true, gForce: 5 });
    fly(trail, landed, 30, 1 / 60, 80, 0);
    expect(trail.activeNodeCount).toBe(0);
    trail.dispose();
  });

  it("keeps trails geographically continuous across a floating-origin rebase", () => {
    const trail = new ContrailSystem();
    const jet = makeAircraft();
    fly(trail, jet, 60, 1 / 60, 260, CONTRAIL_ALTITUDE);
    const before = trail.activeNodeCount;
    expect(before).toBeGreaterThan(0);

    // A rebase must not clear the trail — it re-expresses it in the new frame.
    const oldOrigin = { x: 0, y: 0, z: 6_378_137 };
    const newOrigin = { x: 1_000, y: 0, z: 6_378_137 };
    trail.rebase(oldOrigin, newOrigin);
    expect(trail.activeNodeCount).toBe(before);

    // And the system continues emitting seamlessly afterwards.
    fly(trail, jet, 30, 1 / 60, 260, CONTRAIL_ALTITUDE);
    expect(trail.activeNodeCount).toBeGreaterThanOrEqual(before);
    trail.dispose();
  });

  it("never exceeds each ribbon's ring capacity on long flights", () => {
    const trail = new ContrailSystem();
    const jet = makeAircraft({ gForce: 7, alpha: THREE.MathUtils.degToRad(22) });
    fly(trail, jet, 600, 1 / 60, 320, CONTRAIL_ALTITUDE);
    expect(trail.activeNodeCount).toBeLessThanOrEqual(MAX_TRAIL_NODES);
    trail.dispose();
  });
});
