import * as THREE from "three";
import { beforeAll, describe, expect, it } from "vitest";
import { CameraController } from "../../src/game/CameraController";
import { Aircraft } from "../../src/aircraft/Aircraft";
import { getAircraftById } from "../../src/data/aircraft";
import type { FlightConfig, FlightInput } from "../../src/aircraft/FlightDynamics";

/**
 * The aircraft's RENDER POSE must be camera-independent.
 *
 * This is paired with `cameraPhysicsIsolation.test` which proves
 * camera ≠ physics. Here we prove camera ≠ visual transforms.
 *
 * We use a mock aircraft facade that gives the camera full read access
 * to aircraft state but contains no DOM dependencies, so we can verify
 * that the camera never writes to aircraft transforms.
 */

describe("Aircraft render pose is camera-invariant", () => {
  interface MockAircraft {
    visualSpan: number;
    position: THREE.Vector3;
    orientation: THREE.Quaternion;
    forwardVector: THREE.Vector3;
    rightVector: THREE.Vector3;
    upVector: THREE.Vector3;
    state: { airspeed: number; gForce: number; afterburnerLevel: number };
  }

  function mockAircraft(): MockAircraft {
    const orientation = new THREE.Quaternion();
    const position = new THREE.Vector3(1000, 5000, -800);
    const forward = new THREE.Vector3();
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();

    return {
      visualSpan: 13.6,
      position,
      orientation,
      get forwardVector() {
        return forward.set(0, 0, 1).applyQuaternion(orientation);
      },
      get rightVector() {
        return right.set(-1, 0, 0).applyQuaternion(orientation);
      },
      get upVector() {
        return up.set(0, 1, 0).applyQuaternion(orientation);
      },
      state: { airspeed: 250, gForce: 1, afterburnerLevel: 0 }
    };
  }

  const asAircraft = (aircraft: MockAircraft): Aircraft => aircraft as unknown as Aircraft;

  it("freezes aircraft visual pose while camera looks around", () => {
    const aircraft = mockAircraft();

    // Establish baseline pose.
    const positionSnapshot = aircraft.position.clone();
    const orientationSnapshot = aircraft.orientation.clone();

    // Create a camera and subject it to violent interaction.
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    const controller = new CameraController(camera);

    // Snap to aircraft (initial look setup).
    controller.snapTo(asAircraft(aircraft));

    // Perform every kind of camera interaction.
    for (let i = 0; i < 10; i += 1) {
      controller.look(Math.sin(i * 0.7) * 300, Math.cos(i * 0.3) * 250);
    }

    controller.zoomBy(500);
    controller.zoomBy(-300);
    controller.zoomBy(200);

    // Cycle through every camera mode several times.
    for (let mode = 0; mode < 5; mode += 1) {
      controller.cycle();
    }

    // More violent look.
    for (let i = 0; i < 20; i += 1) {
      controller.look(Math.cos(i * 0.9) * 350, Math.sin(i * 0.5) * 400);
      controller.addShake(0.5);
    }

    // Restore shake at maximum after that.
    controller.addShake(2);

    // Update camera (as would happen in a render frame).
    controller.update(asAircraft(aircraft), 1 / 60, -5000, false, false);

    // Assert aircraft render pose is EXACTLY unchanged.
    expect(aircraft.position).toEqual(positionSnapshot);
    expect(aircraft.orientation).toEqual(orientationSnapshot);
  });

  it("moves camera independently in screen space", () => {
    // Proof that the camera WAS actually working, not frozen.
    const aircraft = mockAircraft();
    const originalPosition = aircraft.position.clone();

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    const controller = new CameraController(camera);

    controller.snapTo(asAircraft(aircraft));
    const p0 = camera.position.clone();

    // Move camera.
    controller.look(100, 100);
    controller.update(asAircraft(aircraft), 1 / 60, -5000, false, false);
    const p1 = camera.position.clone();

    expect(p0.distanceTo(p1)).toBeGreaterThan(1);
    // Camera moved, but aircraft didn't.
    expect(aircraft.position).toEqual(originalPosition);
  });

  it("remains fixed under all camera modes", () => {
    const aircraft = mockAircraft();
    const originalPosition = aircraft.position.clone();
    const originalOrientation = aircraft.orientation.clone();

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    const controller = new CameraController(camera);
    controller.snapTo(asAircraft(aircraft));

    // Sample aircraft pose in each camera mode.
    for (let mode = 0; mode < 4; mode += 1) {
      controller.cycle();
      controller.update(asAircraft(aircraft), 1 / 60, -8000, false, false);
      // All updates must leave aircraft pose unchanged.
      expect(aircraft.position).toEqual(originalPosition);
      expect(aircraft.orientation).toEqual(originalOrientation);
    }
  });
});

/**
 * The same invariant, on the real `Aircraft` and its real scene graph.
 *
 * `cameraPhysicsIsolation` proves `camera ≠ FlightDynamics`. That is necessary
 * and not sufficient: it says nothing about the *render* pose, and the defect
 * the player reported was a visual one — free-look appeared to rotate the
 * aircraft model and orbit it about a point, on a jet that was parked and
 * aligned with a runway.
 *
 * There are three separate poses in the system, and only the first two are
 * allowed to be related:
 *
 * ```
 *   FlightState  ──►  Aircraft.group  (syncVisual)
 *   CameraController ──►  camera
 * ```
 *
 * So this drives a real `Aircraft` through real physics twice, identically,
 * with a camera that is left alone in one run and thrown around violently in
 * the other, and compares `aircraft.group` — the transform the renderer
 * actually draws from.
 */
describe("the drawn aircraft is camera-invariant too", () => {
  // `AircraftVisuals` paints its panel-line texture on a 2D canvas, which the
  // node test environment does not have. The drawing is irrelevant here — this
  // is about transforms — so the smallest possible canvas stands in for it
  // rather than pulling a DOM implementation into the suite for one texture.
  beforeAll(() => {
    if (typeof document !== "undefined") return;
    const context2d = new Proxy(
      {},
      {
        get: (_target, key) => (key === "canvas" ? undefined : () => undefined),
        set: () => true
      }
    );
    (globalThis as { document?: unknown }).document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => context2d
      })
    };
  });

  const spec = getAircraftById("f-22-raptor");
  const NO_WIND = new THREE.Vector3();
  const DT = 1 / 60;

  const config: FlightConfig = {
    law: "assisted",
    envelopeProtection: true,
    infiniteFuel: true,
    crashesEnabled: false
  };

  const input: FlightInput = {
    pitch: 0.2,
    roll: 0.4,
    yaw: 0.1,
    turn: 0.6,
    throttle: 0.5,
    pitchTrim: 0,
    brake: false,
    afterburner: false,
    directLaw: false
  };

  function flown(disturbCamera: boolean): { position: THREE.Vector3; quaternion: THREE.Quaternion } {
    const aircraft = new Aircraft(spec, new THREE.Vector3(0, 6_000, 0), 0, "low");
    aircraft.state.landed = false;
    aircraft.state.gearDown = false;
    aircraft.state.throttle = 0.8;
    aircraft.state.pilotThrottle = 0.8;
    aircraft.state.velocity.set(0, 0, 260);

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    const controller = new CameraController(camera);
    controller.snapTo(aircraft);

    for (let i = 0; i < 300; i += 1) {
      aircraft.update(input, config, NO_WIND, -10_000, DT);
      if (disturbCamera) {
        // Everything a player can do to the view, as hard as they can do it.
        controller.look(Math.sin(i * 0.37) * 900, Math.cos(i * 0.19) * 700);
        controller.zoomBy(Math.sin(i * 0.11) * 400);
        if (i % 40 === 0) controller.cycle();
        if (i % 17 === 0) controller.addShake(1);
        if (i % 90 === 0) controller.recentre();
      }
      controller.update(aircraft, DT, -10_000, false, false);
    }

    return {
      position: aircraft.group.position.clone(),
      quaternion: aircraft.group.quaternion.clone()
    };
  }

  it("draws the aircraft in exactly the same place whatever the camera did", () => {
    const still = flown(false);
    const thrashed = flown(true);

    // Bit-for-bit, not "within a tolerance". There is no mechanism by which the
    // camera could legitimately move the model by a small amount, so any
    // difference at all is a coupling that should not exist.
    expect(thrashed.position.x).toBe(still.position.x);
    expect(thrashed.position.y).toBe(still.position.y);
    expect(thrashed.position.z).toBe(still.position.z);
    expect(thrashed.quaternion.x).toBe(still.quaternion.x);
    expect(thrashed.quaternion.y).toBe(still.quaternion.y);
    expect(thrashed.quaternion.z).toBe(still.quaternion.z);
    expect(thrashed.quaternion.w).toBe(still.quaternion.w);
  });

  it("keeps a parked aircraft's world heading fixed under free-look", () => {
    // The reported case, exactly: aligned down a runway, stationary, mouse
    // dragged left and right. The camera viewpoint may orbit; the aeroplane's
    // world pose may not move by so much as a milliradian.
    const aircraft = new Aircraft(spec, new THREE.Vector3(0, 0, 0), Math.PI * 0.25, "low");
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    const controller = new CameraController(camera);
    controller.snapTo(aircraft);
    controller.update(aircraft, DT, 0, false, false);

    const heading = aircraft.heading;
    const position = aircraft.group.position.clone();
    const quaternion = aircraft.group.quaternion.clone();
    const cameraStart = camera.position.clone();

    for (const delta of [1_000, -2_000, 1_000, 0]) {
      controller.look(delta, 700);
      controller.update(aircraft, DT, 0, false, false);
    }

    expect(aircraft.heading).toBe(heading);
    expect(aircraft.group.position.equals(position)).toBe(true);
    expect(aircraft.group.quaternion.equals(quaternion)).toBe(true);
    // …and the camera really did move, so this is not passing by doing nothing.
    expect(camera.position.distanceTo(cameraStart)).toBeGreaterThan(1);
  });
});
