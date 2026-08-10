import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  createScreenPoint,
  ndcToPercent,
  projectDirection
} from "../../src/game/ScreenProjection";

/**
 * The flight path marker's arithmetic.
 *
 * The properties that matter are all about what it is a function *of*: world
 * velocity and the camera's pose, in that order. The camera decides where on the
 * glass a direction lands and has no say in what the direction is — which is why
 * dragging the view must slide the marker across the screen (the window moved)
 * while the aircraft carries on exactly as before.
 */

function camera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(60, 16 / 9, 1, 20_000);
  cam.position.set(0, 1_000, 0);
  cam.updateMatrixWorld();
  return cam;
}

/** Point the camera along a world direction, the way a chase shot would. */
function aim(cam: THREE.PerspectiveCamera, target: THREE.Vector3): void {
  cam.lookAt(cam.position.clone().add(target));
  cam.updateMatrixWorld();
}

describe("world-to-screen projection", () => {
  it("puts the direction of travel dead centre when the camera looks along it", () => {
    const cam = camera();
    const velocity = new THREE.Vector3(0, 0, 240);
    aim(cam, velocity);

    const point = projectDirection(velocity, cam);
    expect(point.visible).toBe(true);
    expect(point.x).toBeCloseTo(0, 5);
    expect(point.y).toBeCloseTo(0, 5);
    expect(point.angle).toBeCloseTo(0, 5);

    const { left, top } = ndcToPercent(point);
    expect(left).toBeCloseTo(50, 4);
    expect(top).toBeCloseTo(50, 4);
  });

  it("separates the marker from centre when the aircraft is not going where it points", () => {
    // The high-alpha case: the camera is looking along the nose, and the
    // aircraft is travelling well below it. The marker must drop, because that
    // gap is the only visual evidence of what is happening.
    const cam = camera();
    aim(cam, new THREE.Vector3(0, 0, 1));

    const mushing = new THREE.Vector3(0, -60, 200);
    const point = projectDirection(mushing, cam);

    expect(point.visible).toBe(true);
    // Below the boresight, and by a visible amount.
    expect(point.y).toBeLessThan(-0.1);
    expect(ndcToPercent(point).top).toBeGreaterThan(55);
  });

  it("moves the marker when the camera moves, and only then", () => {
    // Both halves of the invariant in one test. The projected position is a
    // function of the view — that is what makes it a marker rather than a
    // decoration — while the direction being projected is untouched by it.
    const velocity = new THREE.Vector3(0, 0, 240);

    const straight = camera();
    aim(straight, velocity);
    const centred = projectDirection(velocity, straight, createScreenPoint());

    const turned = camera();
    aim(turned, new THREE.Vector3(0.35, 0, 1));
    const offset = projectDirection(velocity, turned, createScreenPoint());

    // The view moved, so the symbol moved on the glass.
    expect(offset.x).not.toBeCloseTo(centred.x, 3);
    // And the aircraft's velocity is exactly the vector it always was — the
    // projection never writes back into what it was handed.
    expect(velocity.x).toBe(0);
    expect(velocity.y).toBe(0);
    expect(velocity.z).toBe(240);
  });

  it("refuses to draw a flight path that is behind the viewer", () => {
    // Projecting a point behind the camera is mathematically fine and visually a
    // lie: it lands mirrored on the far side of the screen, so an aircraft
    // flying away from the camera would show a marker confidently ahead of it.
    const cam = camera();
    aim(cam, new THREE.Vector3(0, 0, 1));

    expect(projectDirection(new THREE.Vector3(0, 0, -240), cam).visible).toBe(false);
    expect(projectDirection(new THREE.Vector3(0, 0, 240), cam).visible).toBe(true);
  });

  it("reports how far off the view axis the flight path is", () => {
    const cam = camera();
    aim(cam, new THREE.Vector3(0, 0, 1));

    const square = projectDirection(new THREE.Vector3(240, 0, 0), cam);
    expect(square.angle).toBeCloseTo(Math.PI / 2, 4);
    expect(square.visible).toBe(false);
  });

  it("says nothing at all when there is no direction of travel", () => {
    const cam = camera();
    const point = projectDirection(new THREE.Vector3(0, 0, 0), cam);
    expect(point.visible).toBe(false);
  });

  it("is scale invariant, because the marker sits at infinity", () => {
    // A marker placed at a fixed range would drift across the screen as the
    // aircraft accelerated, for no reason a pilot could account for.
    const cam = camera();
    aim(cam, new THREE.Vector3(0.2, -0.1, 1));

    const slow = projectDirection(new THREE.Vector3(20, -10, 100), cam, createScreenPoint());
    const fast = projectDirection(new THREE.Vector3(120, -60, 600), cam, createScreenPoint());

    expect(fast.x).toBeCloseTo(slow.x, 6);
    expect(fast.y).toBeCloseTo(slow.y, 6);
  });
});
