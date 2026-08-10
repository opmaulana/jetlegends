import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { CameraController } from "../../src/game/CameraController";
import { ManeuverCameraDirector } from "../../src/game/ManeuverCameraDirector";
import { ManeuverObserver } from "../../src/aircraft/ManeuverState";
import { accumulateAerodynamics } from "../../src/aircraft/FlightIntegrator";
import { airframeFor } from "../../src/aircraft/AeroModel";
import { getAircraftById } from "../../src/data/aircraft";
import type { Aircraft } from "../../src/aircraft/Aircraft";

/**
 * The one invariant the whole simulation rests on.
 *
 * ```
 *                 PHYSICS
 *                    |
 *          authoritative aircraft state
 *                    |
 *              ManeuverState
 *                    |
 *            +-------+-------+
 *            |               |
 *           HUD           CAMERA
 * ```
 *
 * Everything flows downward. The camera is a consumer of aircraft state and is
 * never, under any circumstance, an input to it — because the moment it is, a
 * player dragging the view to see where they are going changes where the
 * aeroplane is going, and no amount of tuning anywhere else can fix that.
 *
 * The player-facing symptom this guards against is specific: *"I drag to look
 * around and the aircraft rotates with the camera, and alpha changes."* Alpha is
 * an aerodynamic state — the angle between the airframe and the air actually
 * flowing over it — so it can only move when the aircraft or the air moves. A
 * view that changes it is not a camera; it is a hidden flight control.
 *
 * These tests are deliberately brutal about it. Rather than checking that some
 * particular function does not read the camera, they run the same flight twice
 * with violently different camera activity and demand the two aircraft be
 * bit-for-bit identical. That catches contamination through any route at all,
 * including ones nobody has thought of yet.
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

function airborne(): FlightState {
  const state = createFlightState(spec, new THREE.Vector3(0, 6_000, 0), 0.4);
  state.landed = false;
  state.gearDown = false;
  state.throttle = 0.85;
  state.pilotThrottle = 0.85;
  state.velocity.set(0, 0, 1).applyQuaternion(state.orientation).multiplyScalar(240);
  return state;
}

/**
 * A minimal aircraft façade over a live `FlightState`.
 *
 * The camera only ever reads, so a read-only view of the real state is exactly
 * the right stand-in — and if the camera ever started writing, this is where it
 * would show up as the physics diverging.
 */
function aircraftView(state: FlightState): Aircraft {
  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const view = {
    visualSpan: 13.6,
    get position() {
      return state.position;
    },
    get orientation() {
      return state.orientation;
    },
    get forwardVector() {
      return forward.set(0, 0, 1).applyQuaternion(state.orientation);
    },
    get rightVector() {
      return right.set(-1, 0, 0).applyQuaternion(state.orientation);
    },
    get upVector() {
      return up.set(0, 1, 0).applyQuaternion(state.orientation);
    },
    state
  };
  return view as unknown as Aircraft;
}

/** Every number that describes what the aeroplane is doing. */
interface Trace {
  position: [number, number, number];
  velocity: [number, number, number];
  orientation: [number, number, number, number];
  angularVelocity: [number, number, number];
  alpha: number;
  beta: number;
  airspeed: number;
  gForce: number;
  mach: number;
  dynamicPressure: number;
  throttle: number;
  speedBrake: number;
  stalled: boolean;
}

function trace(state: FlightState): Trace {
  return {
    position: [state.position.x, state.position.y, state.position.z],
    velocity: [state.velocity.x, state.velocity.y, state.velocity.z],
    orientation: [
      state.orientation.x,
      state.orientation.y,
      state.orientation.z,
      state.orientation.w
    ],
    angularVelocity: [
      state.angularVelocity.x,
      state.angularVelocity.y,
      state.angularVelocity.z
    ],
    alpha: state.alpha,
    beta: state.beta,
    airspeed: state.airspeed,
    gForce: state.gForce,
    mach: state.mach,
    dynamicPressure: state.dynamicPressure,
    throttle: state.throttle,
    speedBrake: state.speedBrake,
    stalled: state.stalled
  };
}

/** A pilot doing something interesting enough that contamination would show. */
function pilotInput(frame: number): FlightInput {
  const t = frame * DT;
  return {
    ...neutral,
    turn: t > 1 && t < 5 ? 1 : 0,
    pitch: t > 3 ? 0.45 : 0,
    roll: t > 6 ? -0.6 : 0,
    yaw: t > 7 ? 0.5 : 0,
    throttle: 0.4,
    brake: t > 8,
    directLaw: t > 9
  };
}

/**
 * Fly ten seconds, optionally with somebody wrenching the camera around.
 *
 * The camera work is deliberately unreasonable: full-rate look on both axes
 * every frame, zooming in and out, and cycling the mode — Chase, Cinematic,
 * Orbit, Cockpit — several times a second. If any of it could reach the
 * aircraft, ten seconds of this would move it a very long way.
 */
function fly(withCamera: boolean): Trace[] {
  const state = airborne();
  const dynamics = new FlightDynamics();
  const observer = new ManeuverObserver();
  const maneuverCamera = new ManeuverCameraDirector();
  const controller = new CameraController(new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000));
  const view = aircraftView(state);
  const velocity = new THREE.Vector3();
  const traces: Trace[] = [];
  controller.snapTo(view);

  for (let frame = 0; frame < 600; frame += 1) {
    const input = pilotInput(frame);

    if (withCamera) {
      // Look, before the physics step — the ordering a real frame uses, and the
      // one where a leak would have the best chance of being read this tick.
      controller.look(Math.sin(frame * 0.7) * 240, Math.cos(frame * 0.31) * 180);
      controller.zoomBy(Math.sin(frame * 0.13) * 90);
      if (frame % 37 === 0) controller.cycle();
      if (frame % 149 === 0) controller.snapTo(view);
      if (frame % 71 === 0) controller.addShake(0.8);
    }

    dynamics.update(state, spec, input, assisted, NO_WIND, -10_000, DT);

    const snapshot = observer.update(
      state,
      spec,
      dynamics.telemetry,
      {
        command: { pitch: input.pitch, roll: input.roll, yaw: input.yaw, turn: input.turn ?? 0 },
        brakeHeld: input.brake,
        directHeld: input.directLaw,
        altitudeMSL: state.position.y,
        altitudeAGL: state.position.y + 10_000,
        source: "player",
        sessionActive: false,
        sessionId: 0
      },
      DT
    );

    if (withCamera) {
      maneuverCamera.update(snapshot, DT);
      controller.setManeuverCamera(maneuverCamera.state);
      controller.setManeuverBlend(dynamics.telemetry.directBlend);
      if (state.velocity.lengthSq() > 1) {
        controller.setVelocityDirection(velocity.copy(state.velocity));
      }
      controller.update(view, DT, -10_000);
    }

    traces.push(trace(state));
  }

  return traces;
}

describe("camera movement can never change aircraft physics", () => {
  it("flies an identical aeroplane with and without violent camera activity", () => {
    const still = fly(false);
    const thrashed = fly(true);

    expect(thrashed).toHaveLength(still.length);

    // Exact equality, not a tolerance. Both runs execute the same arithmetic in
    // the same order on the same inputs; anything the camera contributed would
    // have to be a *different* number, and there is no reason for one to appear
    // at the twelfth decimal place rather than the first. A tolerance here would
    // quietly permit a small leak, and a small leak is still a leak.
    for (let frame = 0; frame < still.length; frame += 1) {
      expect(thrashed[frame], `frame ${frame}`).toEqual(still[frame]);
    }
  });

  it("leaves alpha and beta untouched, which is the reading players notice", () => {
    const still = fly(false);
    const thrashed = fly(true);

    // Called out separately from the deep equality above because this is the
    // specific symptom the pass was opened for, and a failure here should say so
    // in the test name rather than in a diff of forty numbers.
    for (let frame = 0; frame < still.length; frame += 1) {
      expect(thrashed[frame].alpha).toBe(still[frame].alpha);
      expect(thrashed[frame].beta).toBe(still[frame].beta);
    }

    // And the flight was actually interesting, so the equality above means
    // something. A pair of runs that both sat still would pass trivially.
    const alphaRange = still.map((t) => t.alpha);
    expect(Math.max(...alphaRange) - Math.min(...alphaRange)).toBeGreaterThan(0.05);
  });
});

describe("alpha is the angle between the airframe and the air", () => {
  /**
   * Flow angles straight from the aerodynamic core.
   *
   * `accumulateAerodynamics` takes the relative wind already expressed in body
   * axes, which is the entire definition: rotate the air into the aeroplane's
   * frame and read the angle. Nothing else is, or can be, involved.
   */
  function flowAngles(orientation: THREE.Quaternion, velocity: THREE.Vector3) {
    const bodyAir = velocity.clone().applyQuaternion(orientation.clone().invert());
    return accumulateAerodynamics(
      bodyAir,
      orientation,
      new THREE.Vector3(),
      velocity.length(),
      1.0,
      0.7,
      airframe,
      { elevator: 0, aileron: 0, rudder: 0, flaps: 0, airbrake: 0, gearDown: false },
      { force: new THREE.Vector3(), torque: new THREE.Vector3() },
      { lift: new THREE.Vector3(), drag: new THREE.Vector3(), side: new THREE.Vector3() }
    );
  }

  it("changes when the flight path changes under a fixed attitude", () => {
    // Same nose, different air. This is the whole distinction between attitude
    // and alpha, and it is the one a beginner gets wrong: 30° of pitch climbing
    // steadily is a few degrees of alpha, while 30° of pitch going nowhere much
    // is most of the way to the stall.
    const pitchUp = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      -0.52
    );

    const alongTheNose = flowAngles(
      pitchUp,
      new THREE.Vector3(0, 0, 1).applyQuaternion(pitchUp).multiplyScalar(200)
    );
    // Travelling nearly level while still pointed 30° up: the air arrives from
    // well below the chord line and alpha is large.
    const mushing = flowAngles(pitchUp, new THREE.Vector3(0, 8, 199));

    expect(Math.abs(alongTheNose.alpha)).toBeLessThan(0.01);
    expect(mushing.alpha).toBeGreaterThan(0.35);
  });

  it("is identical for the same airframe and airflow however the view is pointed", () => {
    // The camera does not appear in this calculation, and cannot: the only two
    // arguments that matter are the aircraft's orientation and the air. Driving
    // a real `CameraController` all over the sky between two evaluations of the
    // same aerodynamic state has to leave the answer bit-identical.
    const orientation = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.3)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -0.8));
    const velocity = new THREE.Vector3(12, -9, 230);

    const before = flowAngles(orientation, velocity);

    const controller = new CameraController(
      new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000)
    );
    for (let i = 0; i < 400; i += 1) {
      controller.look(320, -260);
      controller.zoomBy(140);
      if (i % 11 === 0) controller.cycle();
    }

    const after = flowAngles(orientation, velocity);

    expect(after.alpha).toBe(before.alpha);
    expect(after.beta).toBe(before.beta);
    // And the state under test was a genuinely interesting one, not zero.
    expect(Math.abs(before.alpha)).toBeGreaterThan(0.01);
    expect(Math.abs(before.beta)).toBeGreaterThan(0.01);
  });
});
